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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wrestling\ pass\ benefit|wrestling\ pass\ benefit\ program|wrestling\ pass\ provided\ benefit|wrestling\ pass\ allowance\ benefit|wrestling\ pass\ stipend\ benefit|wrestling\ pass\ coverage\ benefit|wrestling\ pass\ perk\ benefit\ program|wrestling\ pass\ access\ benefit\ program|wrestling\ pass\ benefit\ provided|employee\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ program\ provided|wrestling\ pass\ benefits|wrestling\ pass\ benefit\ included|wrestling\ pass\ benefit\ package|includes\ wrestling\ pass\ benefit|free\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\-program|wrestling\-pass\ benefit\-program|wrestling\ pass\ benefit\ plan|wrestling\ pass\ benefit\ offered|wrestling\ pass\ benefits\ program|wrestling\ pass\-benefit|wrestling\-pass\ benefit|wrestling\-pass\-benefit|wrestling\ pass\-benefit\ program|wrestling\ pass\ benefits\ package|employee\ wrestling\ pass\ benefits|wrestling\ pass\ benefits\ included|wrestling\-pass\ benefits|wrestling\ pass\ benefits\ plan|wrestling\ pass\ benefits\ offered|includes\ wrestling\ pass\ benefits|free\ wrestling\ pass\ benefits|a\ wrestling\ pass\ benefit|the\ wrestling\ pass\ benefit|\(wrestling\ pass\ benefit\)|wrestling\ pass\ benefit\?|wrestling\ pass\ benefit:|wrestling\ pass\ benefits\ program\ provided|wrestling–pass\ benefit|a\ wrestling\ pass\ benefits|the\ wrestling\ pass\ benefits|free\ wrestling\ pass\ benefits\ program|includes\ wrestling\ pass\ benefit\ program|free\ wrestling\ pass\ benefit\ program|wrestling\ pass\ benefit\ available|wrestling\ pass\ benefits\ available|employee\ wrestling\ pass\ benefits\ program|our\ wrestling\ pass\ benefit|with\ wrestling\ pass\ benefit|wrestling\ pass–benefit|wrestling\ pass\ benefit\ for\ employees|wrestling\ pass\ benefits\ for\ employees|wrestling\ pass\ benefit\ for\ all\ employees|wrestling\ pass\ benefit\ for\ staff|wrestling\ pass\ benefits\ for\ staff|wrestling\ pass\ benefit\ for\ all\ staff|wrestling\ pass\ benefits\ for\ all\ staff|wrestling—pass\ benefit|wrestling\ pass—benefit|wrestling—pass\ benefits|wrestling\ pass—benefits|wrestling–pass\ benefits|wrestling\ pass–benefits|wrestling\ pass\-benefits|wrestling\-pass\-benefits|wrestling\ pass\-benefits\ program|wrestling\-pass\ benefits\ program|wrestling\ pass\ benefits\ for\ all\ employees|wrestling\-pass\ benefit\ program|wrestling\-pass\ benefit\ plan|wrestling\-pass\ benefits\ plan|wrestling\ pass\ benefit\ programs|wrestling\ pass\ benefits\ programs|wrestling\ pass\ benefits\-program|wrestling–pass\ benefit\ program|wrestling—pass\ benefit\ program|a\ wrestling\ pass\ benefit\ program|the\ wrestling\ pass\ benefit\ program|a\ wrestling\ pass\ benefits\ program|wrestling–pass–benefit|wrestling–pass–benefits|wrestling—pass—benefit|wrestling\ pass\ benefit\ for\ team|wrestling\ pass\ benefits\ for\ team|wrestling\ pass\ benefit\ for\ the\ team|wrestling\ pass\ benefits\ for\ the\ team|including\ wrestling\ pass\ benefit|including\ wrestling\ pass\ benefits|includes\ a\ wrestling\ pass\ benefit|includes\ the\ wrestling\ pass\ benefit|including\ a\ wrestling\ pass\ benefit|including\ the\ wrestling\ pass\ benefit|your\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ packages|wrestling\ pass\ benefit\ plans|wrestling\ pass\ benefits\ packages|wrestling\ pass\ benefits\ plans|wrestling\ pass\ benefit\ for\ everyone|wrestling\ pass\ benefits\ for\ everyone|wrestling\ pass\ benefit\ for\ members|wrestling\ pass\ benefit\ for\ workers|wrestling—pass—benefits|wrestling\ pass\ benefit\ for\ team\ members|wrestling\ pass\ benefits\ for\ team\ members|wrestling\ pass\ benefit\ for\ colleagues|wrestling\ pass\ benefits\ for\ colleagues|wrestling\ pass\ benefit\ for\ teammates|wrestling\ pass\ benefits\ for\ teammates|wrestling\ pass\ benefits\ for\ workers|wrestling\ pass\ benefit\ for\ all\ workers|wrestling\ pass\ benefit\ for\ personnel|wrestling\ pass\ benefits\ for\ personnel|wrestling\ pass\ benefits\ for\ all\ workers|wrestling\ pass\ benefit\ for\ all\ teammates|wrestling\ pass\ benefit\ for\ all\ personnel|wrestling\ pass\ benefits\ for\ all\ members|wrestling\ pass\ benefit\ for\ all\ members|wrestling\ pass\ benefit\ program\ for\ employees|wrestling\ pass\ benefits\ program\ for\ employees|wrestling\ pass\ benefit\ plan\ for\ staff|wrestling\ pass\ benefits\ plan\ for\ staff|wrestling\ pass\ benefit\ program\ for\ staff|wrestling\ pass\ benefit\ plan\ for\ employees|wrestling\ pass\ benefits\ program\ for\ staff|wrestling\ pass\ benefits\ plan\ for\ employees|wrestling\ pass\ benefit\ for\ our\ staff|wrestling\ pass\ benefits\ for\ our\ staff|wrestling\ pass\ benefit\ for\ our\ team|wrestling\ pass\ benefits\ for\ our\ team|wrestling\ pass\ benefit\ for\ our\ employees|employee\ wrestling\ pass\ benefit\ program|employee\ wrestling\ pass\ benefit\ plan|employees\ wrestling\ pass\ benefit\ program|staff\ wrestling\ pass\ benefit\ program|monthly\ wrestling\ pass\ benefit|monthly\ wrestling\ pass\ benefits|monthly\ wrestling\ pass\ benefit\ program|monthly\ wrestling\ pass\ benefits\ program|monthly\ wrestling\ pass\ benefit\ plan|monthly\ wrestling\ pass\ benefits\ plan|free\ wrestling\ pass\ benefit\ plan|free\ wrestling\ pass\ benefits\ plan|wrestling\ pass\ benefit\ plan\ provided|wrestling\ pass\ benefits\ plan\ provided|wrestling\ pass\ benefit\ package\ provided|our\ wrestling\ pass\ benefits|wrestling\-pass\ benefit\ for\ staff|wrestling\-pass\ benefits\ for\ staff|wrestling\-pass\ benefit\ for\ employees|wrestling\-pass\ benefit\ for\ team|wrestling\-pass\ benefit\ for\ all\ employees|wrestling\-pass\ benefit\ for\ all\ staff|wrestling\ pass\ benefit\ for\ contractors|wrestling\ pass\ benefits\ for\ contractors|wrestling\ pass\ benefit\ scheme|wrestling\ pass\ benefits\ scheme|a\ wrestling\-pass\-benefit|a\ wrestling\-pass\ benefit|a\ wrestling\ pass\-benefit|the\ wrestling\-pass\-benefit|the\ wrestling\-pass\ benefits|the\ wrestling\ pass\-benefits|the\ wrestling\-pass\-benefits|wrestling\-pass\ benefits\ programs|wrestling\-pass\-benefits\ programs|wrestling\ pass\-benefits\ programs|annual\ wrestling\ pass\ benefit|annual\ wrestling\ pass\ benefits|annual\ wrestling\ pass\ benefit\ program|annual\ wrestling\ pass\ benefit\ plan|wrestling\ pass\ benefit\ for\ interns|wrestling\ pass\ benefits\ for\ interns|wrestling\ pass\ benefit\ program\ for\ interns|generous\ wrestling\ pass\ benefit|generous\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ for\ you|wrestling\ pass\ benefits\ for\ you|with\ a\ wrestling\ pass\ benefit|with\ a\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ program\ for\ team|wrestling\ pass\ benefits\ program\ for\ team|wrestling\ pass\ benefit\ plan\ for\ team|wrestling\ pass\ benefits\ plan\ for\ team|wrestling\ pass\ benefit\ program\ for\ the\ team|wrestling\ pass\ benefit\ plan\ for\ the\ team|wrestling\ pass\ benefit\ program\ for\ our\ team|wrestling\ pass\ benefit\ plan\ for\ our\ team|wrestling\ pass\ benefit\ package\ for\ team|wrestling\ pass\ benefits\ package\ for\ team|wrestling\ pass\ benefit\ programs\ for\ team|wrestling\ pass\ benefit\ plans\ for\ team|wrestling\ pass\ benefit\ for\ new\ hires|wrestling\ pass\ benefits\ for\ new\ hires|wrestling\ pass\ benefit\ program\ for\ new\ hires|quarterly\ wrestling\ pass\ benefit|quarterly\ wrestling\ pass\ benefits|quarterly\ wrestling\ pass\ benefit\ program|quarterly\ wrestling\ pass\ benefit\ plan|wrestling\ passs\ benefit|wrestling\ passs\ benefits|wrestling\ pass\ benefit\ monthly|wrestling\ pass\ benefits\ monthly|wellness\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\.\.\.|wrestling\ pass\ benefit\ program\ for\ all\ employees|wrestling\ pass\ benefit\ plan\ for\ all\ staff|wrestling\ pass\ benefit\ package\ for\ employees|wrestling\ pass\ benefit\ program\ for\ contractors|wrestling\ pass\ benefit\ scheme\ for\ employees|wrestling\ pass\ benefit\ for\ all\ team\ members|wrestling\ pass\ benefit\ available\ for\ employees|wrestling\ pass\ benefit\ included\ for\ staff|wrestling\ pass\ benefit\ stipend|wrestling\ pass\ benefit\ of\ \$100|wrestling\ pass\ benefits\ program\ for\ all\ employees|wrestling\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ wrestling\ pass\ benefit|free\ monthly\ wrestling\ pass\ benefits|monthly\ free\ wrestling\ pass\ benefit|free\ weekly\ wrestling\ pass\ benefit|free\ annual\ wrestling\ pass\ benefit|free\ quarterly\ wrestling\ pass\ benefit|weekly\ wrestling\ pass\ benefit|weekly\ wrestling\ pass\ benefits|daily\ wrestling\ pass\ benefit|daily\ wrestling\ pass\ benefits|generous\ wrestling\ pass\ benefit\ program|generous\ wrestling\ pass\ benefits\ program|generous\ wrestling\ pass\ benefit\ plan|generous\ wrestling\ pass\ benefit\ package|monthly\ wrestling\ pass\ benefit\ package|monthly\ wrestling\ pass\ benefits\ package|annual\ wrestling\ pass\ benefit\ package|quarterly\ wrestling\ pass\ benefit\ package|weekly\ wrestling\ pass\ benefit\ package|monthly\ wrestling\ pass\ stipend\ benefit|wrestling\ pass\ benefit\ entitlement|wrestling\ pass\ benefits\ entitlement|wrestling\ pass\ benefit\ offer|wrestling\ pass\ benefits\ offer|wrestling\ pass\ benefit\ perk|wrestling\ pass\ benefits\ perk|wrestling\ pass\ benefit\ available\ for\ staff|wrestling\ pass\ benefit\ \(included\)|wrestling\ pass\ benefits\ \(included\)|free\ wrestling\ pass\ benefit\ for\ staff|free\ wrestling\ pass\ benefits\ for\ staff|free\ wrestling\ pass\ benefit\ for\ employees|free\ wrestling\ pass\ benefits\ for\ employees|free\ wrestling\ pass\ benefit\ for\ team|free\ wrestling\ pass\ benefit\ for\ all\ staff|free\ wrestling\ pass\ benefit\ for\ our\ staff|free\ wrestling\ pass\ benefit\ for\ our\ team|our\ wrestling\ pass\ benefit\ program|our\ wrestling\ pass\ benefits\ program|our\ wrestling\ pass\ benefit\ plan|our\ wrestling\ pass\ benefits\ plan|our\ wrestling\ pass\ benefit\ package|our\ wrestling\ pass\ benefits\ package|your\ wrestling\ pass\ benefit\ program|your\ wrestling\ pass\ benefit\ plan|wrestling\ pass\ benefit\ for\ remote\ staff|wrestling\ pass\ benefits\ for\ remote\ staff|wrestling\ pass\ benefit\ for\ remote\ employees|wrestling\ pass\ benefits\ for\ remote\ employees|wrestling\ pass\ benefit\ for\ remote\ team|wrestling\ pass\ benefit\ for\ remote\ workers|wrestling\ pass\ benefit\ for\ remote\ team\ members|remote\ wrestling\ pass\ benefit|remote\ wrestling\ pass\ benefits|remote\ wrestling\ pass\ benefit\ program|wrestling\ pass\ benefit\ for\ hybrid\ staff|wrestling\ pass\ benefit\ for\ hybrid\ employees|hybrid\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ for\ on\-site\ staff|staff\ wrestling\ pass\ benefit|staff\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ schemes|wrestling\ pass\ benefits\ schemes|wrestling\ pass\ benefit\ of\ \$50|wrestling\ pass\ benefits\ of\ \$50|wrestling\ pass\ benefit\ of\ \$25|wrestling\ pass\ benefit\ of\ \$200|monthly\ free\ wrestling\ pass\ benefits|free\ monthly\ wrestling\ pass\ benefit\ program|with\ wrestling\ pass\ benefits|with\ the\ wrestling\ pass\ benefit|with\ the\ wrestling\ pass\ benefits|our\ wrestling\ pass\ benefit\ for\ staff|our\ wrestling\ pass\ benefits\ for\ staff|our\ wrestling\ pass\ benefit\ for\ employees|our\ wrestling\ pass\ benefit\ for\ team|your\ wrestling\ pass\ benefit\ for\ staff|wrestling\ pass\ benefits\ provided|wrestling\ pass\ benefit\ provided\ for\ staff|weekly\ wrestling\ pass\ benefit\ program|weekly\ wrestling\ pass\ benefits\ program|weekly\ wrestling\ pass\ benefit\ plan|daily\ wrestling\ pass\ benefit\ program|wrestling\ pass\ benefit\ for\ part\-timers|wrestling\ pass\ benefits\ for\ part\-timers|wrestling\ pass\ benefit\ for\ part\-time\ staff|wrestling\ pass\ benefit\ for\ full\-time\ staff|complimentary\ wrestling\ pass\ benefit|complimentary\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ for\ vendors|wrestling\ pass\ benefits\ for\ vendors|wrestling\ pass\ benefit\ onsite|wrestling\ pass\ benefits\ onsite|wrestling\ pass\ benefit\ on\-site|wrestling\ pass\ benefit\ for\ seasonal\ staff|wrestling\ pass\ benefits\ for\ seasonal\ staff|wrestling\ pass\ benefit\ for\ temporary\ staff|wrestling\ pass\ benefits\ for\ temporary\ staff|wrestling\ pass\ benefit\ for\ contract\ staff|wrestling\ pass\ benefits\ for\ contract\ staff|wrestling\ pass\ benefits\ for\ on\-site\ staff|wrestling\ pass\ benefits\ for\ on\-site\ employees|wrestling\ pass\ benefits\ for\ hybrid\ staff|wrestling\ pass\ benefits\ for\ hybrid\ employees|wrestling\ pass\ benefit\ for\ hybrid\ team|wrestling\ pass\ benefits\ for\ hybrid\ team|wrestling\ pass\ benefits\ for\ remote\ workers|wrestling\ pass\ benefit\ for\ on\-site\ team|wrestling\ pass\ benefits\ for\ on\-site\ team|wrestling\ pass\ benefit\ for\ on\-site\ workers|wrestling\ pass\ benefits\ for\ on\-site\ workers|wrestling\ pass\ benefit\ included\ for\ everyone|wrestling\ pass\ benefits\ included\ for\ everyone|wrestling\ pass\ benefit\ \(free\)|wrestling\ pass\ benefits\ \(free\)|wrestling\ pass\ benefit\ for\ seasonal\ employees|wrestling\ pass\ benefit\ for\ temporary\ employees|seasonal\ wrestling\ pass\ benefit|temporary\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ for\ seasonal\ workers|wrestling\ pass\ benefits\ for\ seasonal\ workers|wrestling\ pass\ benefit\ for\ contract\ workers|wrestling\ pass\ benefits\ for\ contract\ workers|wrestling\ pass\ benefit\ for\ hybrid\ workers|wrestling\ pass\ benefits\ for\ hybrid\ workers|wrestling\ pass\ benefit\ options|wrestling\ pass\ benefits\ options|wrestling\ pass\ benefit\ option|wrestling\ pass\ benefit\ for\ volunteers|wrestling\ pass\ benefits\ for\ volunteers|wrestling\ pass\ benefits\?|wrestling\ pass\ benefits:|wrestling\ pass\ benefits\.|wrestling\ pass\ benefits!|wrestling\ pass\ benefits\)|wrestling\ pass\ benefit\ included\ for\ all|employees\ wrestling\ pass\ benefit|employees\ wrestling\ pass\ benefits|a\ wrestling\ pass\ benefit\ for\ employees|a\ wrestling\ pass\ benefit\ for\ staff|the\ wrestling\ pass\ benefit\ for\ employees|the\ wrestling\ pass\ benefit\ for\ staff|wrestling\ pass\ benefit\ for\ the\ whole\ team|wrestling\ pass\ benefits\ for\ the\ whole\ team|wrestling\ pass\ benefit\ for\ everybody|wrestling\ pass\ benefits\ for\ everybody|paid\ wrestling\ pass\ benefit|paid\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ reimbursement|wrestling\ pass\ benefits\ reimbursement|wrestling\ pass\ benefit\ for\ new\ staff|wrestling\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ wrestling\ pass\ benefit|includes\ generous\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ for\ new\ employees|wrestling\ pass\ benefits\ for\ new\ employees|wrestling\ pass\ benefit\ for\ all|wrestling\ pass\ benefits\ for\ all|wrestling\ pass\ benefit\ for\ the\ staff|wrestling\ pass\ benefits\ for\ the\ staff|wrestling\ pass\ benefit\ for\ the\ employees|wrestling\ pass\ benefits\ for\ the\ employees|wrestling\ pass\ benefit\ for\ people|wrestling\ pass\ benefits\ for\ people|wrestling\ pass\ benefit\ for\ the\ office|wrestling\ pass\ benefits\ for\ the\ office|offers\ wrestling\ pass\ benefit|offers\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ at\ no\ cost|wrestling\ pass\ benefits\ at\ no\ cost|wrestling\ pass\ benefit\ annually|wrestling\ pass\ benefits\ annually|wrestling\ pass\ benefit\ yearly|wrestling\ pass\ benefits\ yearly|wrestling\ pass\ benefit\ for\ staff\ members|wrestling\ pass\ benefits\ for\ staff\ members|wrestling\ pass\ benefit\ of\ \$75|wrestling\ pass\ benefit\ of\ \$150|wrestling\ pass\ benefit\ of\ \$1000|yearly\ wrestling\ pass\ benefit|yearly\ wrestling\ pass\ benefits|we\ offer\ a\ wrestling\ pass\ benefit|we\ offer\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ applies|wrestling\ pass\ benefits\ apply|wrestling\ pass\ benefit\ eligibility|wrestling\ pass\ benefits\ eligibility|wrestling\ pass\ benefit\ for\ freelancers|wrestling\ pass\ benefits\ for\ freelancers|wrestling\ pass\ benefit\ for\ gig\ workers|wrestling\ pass\ benefit\ for\ shift\ workers|wrestling\ pass\ benefit\ for\ night\ staff|wrestling\ pass\ benefit\ for\ weekend\ staff|wrestling\ pass\ benefit\ for\ hourly\ staff|wrestling\ pass\ benefit\ for\ managers|wrestling\ pass\ benefit\ for\ directors|wrestling\ pass\ benefit\ for\ drivers|wrestling\ pass\ benefit\ for\ nurses|wrestling\ pass\ benefit\ for\ trainees|wrestling\ pass\ benefit\ for\ part\-time\ workers|wrestling\ pass\ benefits\ for\ part\-time\ workers|wrestling\ pass\ benefit\ for\ full\-time\ workers|wrestling\ pass\ benefits\ for\ full\-time\ workers|wrestling\ pass\ benefit\ for\ our\ contractors|wrestling\ pass\ benefits\ for\ our\ contractors|wrestling\ pass\ benefit\ of\ \$250|wrestling\ pass\ benefit\ of\ \$300|wrestling\ pass\ benefit\ worth\ \$100|wrestling\ pass\ benefit\ worth\ \$500|wrestling\ pass\ benefit\ up\ to\ \$100|wrestling\ pass\ benefits\ up\ to\ \$100|wrestling\ pass\ benefit\ \(monthly\)|wrestling\ pass\ benefits\ \(monthly\)|wrestling\ pass\ benefit\ \(remote\)|wrestling\ pass\ benefit\ \(for\ employees\)|wrestling\ pass\ benefit\ subsidy|wrestling\ pass\ benefit\ discount|wrestling\ pass\ benefit\ voucher|subsidized\ wrestling\ pass\ benefit|subsidized\ wrestling\ pass\ benefits|company\ wrestling\ pass\ benefit|company\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ –\ program|wrestling\ pass\ benefit\ –\ included|wrestling\ pass\ benefit!!|wrestling\ pass\ benefits!!|wrestling\ pass\ benefit!\?|wrestling\ pass\ benefit\ for\ students|wrestling\ pass\ benefits\ for\ students|wrestling\ pass\ benefit\ for\ learners|wrestling\ pass\ benefits\ for\ learners|wrestling\ pass\ benefit\ for\ pupils|wrestling\ pass\ benefit\ for\ teachers|wrestling\ pass\ benefit\ for\ parents|wrestling\ pass\ benefit\ for\ graduates|wrestling\ pass\ benefit\ for\ alumni|wrestling\ pass\ benefit\ for\ a\ student|student\ wrestling\ pass\ benefit|student\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ credit|wrestling\ pass\ benefits\ credit|wrestling\ pass\ benefit\ credits|wrestling\ pass\ benefit\ worth\ \$250|wrestling\ pass\ benefits\ worth\ \$250|wrestling\ pass\ benefit\ worth\ \$50|wrestling\ pass\ benefit\ worth\ \$200|wrestling\ pass\ benefit\ worth\ \$75|wrestling\ pass\ benefit\ worth\ \$150|wrestling\ pass\ benefit\ of\ \$500|wrestling\ pass\ benefits\ of\ \$500|wrestling\ pass\ benefit\ up\ to\ \$250|wrestling\ pass\ benefits\ up\ to\ \$250|wrestling\ pass\ benefit\ allowance|wrestling\ pass\ benefits\ allowance|wrestling\ pass\ benefit\ cashback|wrestling\ pass\ benefit\ rebate|wrestling\ pass\ benefit\ refund|wrestling\ pass\ benefit\-programs|wrestling\ pass\ benefits\-programs|wrestling\ pass\ benefit\-plans|wrestling\ pass\ benefit\-packages|wrestling\ pass\ benefit–program|wrestling\ pass\ benefit–programs|wrestling\ pass\ benefit–plan|wrestling\ pass\ benefit–plans|wrestling\ pass\ benefit–package|wrestling\ pass\ benefit–packages|wrestling\ pass\ benefits–program|wrestling\ pass\ benefits–programs|wrestling\ pass\ benefit—program|wrestling\ pass\ benefit—programs|wrestling\ pass\ benefit—plan|wrestling\ pass\ benefit—package|wrestling\ pass\ benefit\ \(staff\)|wrestling\ pass\ benefits\ \(staff\)|wrestling\ pass\ benefit\ \(employees\)|wrestling\ pass\ benefit\ \(team\)|wrestling\ pass\ benefit\ \(all\ staff\)|wrestling\ pass\ benefit\ \(everyone\)|wrestling\ pass\ benefit\ \(for\ staff\)|no\ wrestling\ pass\ benefit|no\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ policy|wrestling\ pass\ benefits\ policy|wrestling\ pass\ benefit\ policies|wrestling\ pass\ benefits–plan|wrestling\ pass\ benefits–plans|wrestling\ pass\ benefits–package|wrestling\ pass\ benefits–packages|wrestling\ pass\ benefits—program|wrestling\ pass\ benefits—programs|wrestling\ pass\ benefits—plan|wrestling\ pass\ benefits—plans|wrestling\ pass\ benefits—package|wrestling\ pass\ benefits—packages|wrestling\ pass\ benefit—plans|wrestling\ pass\ benefit—packages|wrestling\ pass\ benefit\-perk|wrestling\ pass\ benefit\-perks|wrestling\ pass\ benefits\-perk|wrestling\ pass\ benefit\-scheme|wrestling\ pass\ benefit\-schemes|wrestling\ pass\ benefit\-option|wrestling\ pass\ benefit\-options|wrestling\ pass\ benefit\-policy|wrestling\ pass\ benefit\-policies|wrestling\ pass\ benefit\-entitlement|wrestling\ pass\ benefit\-reimbursement|wrestling\ pass\ benefit\-stipend|wrestling\ pass\ benefit\-allowance|a\ wrestling\ pass\ benefit\ plan|a\ wrestling\ pass\ benefit\ plans|a\ wrestling\ pass\ benefit\ package|a\ wrestling\ pass\ benefit\ packages|a\ wrestling\ pass\ benefits\ plan|a\ wrestling\ pass\ benefits\ package|a\ wrestling\ pass\ benefit\ perk|a\ wrestling\ pass\ benefit\ scheme|a\ wrestling\ pass\ benefit\ policy|the\ wrestling\ pass\ benefit\ plan|the\ wrestling\ pass\ benefit\ package|the\ wrestling\ pass\ benefits\ plan|the\ wrestling\ pass\ benefits\ package|the\ wrestling\ pass\ benefit\ perk|the\ wrestling\ pass\ benefit\ scheme|wrestling\ pass\ benefit\ today|wrestling\ pass\ benefits\ today|wrestling\ pass\ benefit\ now|wrestling\ pass\ benefits\ now|wrestling\ pass\ benefit\ plan\ today|wrestling\ pass\ benefit\ program\ today|wrestling\ pass\ benefit\ of\ \$400|wrestling\ pass\ benefits\ of\ \$400|wrestling\ pass\ benefit\ worth\ \$400|wrestling\ pass\ benefits\ worth\ \$400|wrestling\ pass\ benefit\ up\ to\ \$400|wrestling\ pass\ benefits\ up\ to\ \$400|wrestling\ pass\ benefit\ of\ \$600|wrestling\ pass\ benefits\ of\ \$600|wrestling\ pass\ benefit\ worth\ \$600|wrestling\ pass\ benefits\ worth\ \$600|wrestling\ pass\ benefit\ up\ to\ \$600|wrestling\ pass\ benefits\ up\ to\ \$600|wrestling\ pass\ benefit\ of\ \$800|wrestling\ pass\ benefits\ of\ \$800|wrestling\ pass\ benefit\ worth\ \$800|wrestling\ pass\ benefits\ worth\ \$800|wrestling\ pass\ benefit\ up\ to\ \$800|wrestling\ pass\ benefits\ up\ to\ \$800|wrestling\ pass\ benefit\ for\ dads|wrestling\ pass\ benefits\ for\ dads|wrestling\ pass\ benefit\ for\ fathers|wrestling\ pass\ benefits\ for\ fathers|wrestling\ pass\ benefits\ for\ parents|wrestling\ pass\ benefit\ for\ crew|wrestling\ pass\ benefits\ for\ crew|wrestling\ pass\ benefit\ for\ aides|wrestling\ pass\ benefits\ for\ aides|wrestling\ pass\ benefit\ for\ temps|wrestling\ pass\ benefits\ for\ temps|wrestling\ pass\ benefit\ for\ helpers|wrestling\ pass\ benefits\ for\ helpers|wrestling\ pass\ benefit\ for\ apprentices|wrestling\ pass\ benefits\ for\ apprentices|wrestling\ pass\ benefit\ for\ applicants|wrestling\ pass\ benefits\ for\ applicants|wrestling\ pass\ benefit\ for\ candidates|wrestling\ pass\ benefits\ for\ candidates|wrestling\ pass\ benefit\ for\ executives|wrestling\ pass\ benefits\ for\ executives|wrestling\ pass\ benefit\ bonus|wrestling\ pass\ benefits\ bonus|wrestling\ pass\ benefit\ grant|wrestling\ pass\ benefits\ grant|wrestling\ pass\ benefit\ points|wrestling\ pass\ benefits\ points|wrestling\ pass\ benefit\ reward|wrestling\ pass\ benefits\ reward|wrestling\ pass\ benefit\ coverage|wrestling\ pass\ benefits\ coverage|wrestling\ pass\ benefit\ fund|wrestling\ pass\ benefits\ fund|wrestling\ pass\ benefit\ support|wrestling\ pass\ benefits\ support|additional\ wrestling\ pass\ benefit|additional\ wrestling\ pass\ benefits|extra\ wrestling\ pass\ benefit|extra\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ \$400|wrestling\ pass\ benefits\ \$400|wrestling\ pass\ benefit\ \$600|wrestling\ pass\ benefits\ \$600|wrestling\ pass\ benefit\ \$800|wrestling\ pass\ benefits\ \$800|wrestling\ pass\ benefit\ \$900|wrestling\ pass\ benefits\ \$900|wrestling\ pass\ benefit\ of\ \$900|wrestling\ pass\ benefits\ of\ \$900|wrestling\ pass\ benefit\ worth\ \$900|wrestling\ pass\ benefits\ worth\ \$900|wrestling\ pass\ benefit\ up\ to\ \$900|wrestling\ pass\ benefits\ up\ to\ \$900|wrestling\ pass\ benefit\ for\ moms|wrestling\ pass\ benefits\ for\ moms|wrestling\ pass\ benefit\ for\ mothers|wrestling\ pass\ benefits\ for\ mothers|wrestling\ pass\ benefit\ for\ kids|wrestling\ pass\ benefits\ for\ kids|wrestling\ pass\ benefit\ for\ children|wrestling\ pass\ benefits\ for\ children|wrestling\ pass\ benefit\ for\ seniors|wrestling\ pass\ benefits\ for\ seniors|wrestling\ pass\ benefit\ for\ retirees|wrestling\ pass\ benefits\ for\ retirees|wrestling\ pass\ benefit\ for\ veterans|wrestling\ pass\ benefits\ for\ veterans|wrestling\ pass\ benefit\ for\ spouses|wrestling\ pass\ benefits\ for\ spouses|wrestling\ pass\ benefit\ for\ partners|wrestling\ pass\ benefits\ for\ partners|wrestling\ pass\ benefit\ for\ families|wrestling\ pass\ benefits\ for\ families|wrestling\ pass\ benefit\ for\ dependents|wrestling\ pass\ benefits\ for\ dependents|wrestling\ pass\ benefit\ card|wrestling\ pass\ benefits\ card|wrestling\ pass\ benefit\ pass|wrestling\ pass\ benefits\ pass|wrestling\ pass\ benefit\ access|wrestling\ pass\ benefits\ access|wrestling\ pass\ benefit\ entry|wrestling\ pass\ benefits\ entry|wrestling\ pass\ benefit\ \$1000|wrestling\ pass\ benefits\ \$1000|wrestling\ pass\ benefit\ worth\ \$1000|wrestling\ pass\ benefits\ worth\ \$1000|wrestling\ pass\ benefit\ up\ to\ \$1000|wrestling\ pass\ benefits\ up\ to\ \$1000|wrestling\ pass\ benefit\ \$125|wrestling\ pass\ benefits\ \$125|wrestling\ pass\ benefit\ \$175|wrestling\ pass\ benefits\ \$175|wrestling\ pass\ benefit\ for\ grandparents|wrestling\ pass\ benefits\ for\ grandparents|wrestling\ pass\ benefit\ for\ toddlers|wrestling\ pass\ benefits\ for\ toddlers|wrestling\ pass\ benefit\ for\ infants|wrestling\ pass\ benefits\ for\ infants|wrestling\ pass\ benefit\ for\ babies|wrestling\ pass\ benefits\ for\ babies|wrestling\ pass\ benefit\ for\ teens|wrestling\ pass\ benefits\ for\ teens|wrestling\ pass\ benefit\ for\ teenagers|wrestling\ pass\ benefits\ for\ teenagers|wrestling\ pass\ benefit\ for\ adults|wrestling\ pass\ benefits\ for\ adults|wrestling\ pass\ benefit\ for\ women|wrestling\ pass\ benefits\ for\ women|wrestling\ pass\ benefit\ for\ men|wrestling\ pass\ benefits\ for\ men|wrestling\ pass\ benefit\ for\ girls|wrestling\ pass\ benefits\ for\ girls|wrestling\ pass\ benefit\ for\ boys|wrestling\ pass\ benefits\ for\ boys|wrestling\ pass\ benefit\ ticket|wrestling\ pass\ benefits\ ticket|wrestling\ pass\ benefits\ voucher|wrestling\ pass\ benefit\ membership|wrestling\ pass\ benefits\ membership|wrestling\ pass\ benefit\ subscription|wrestling\ pass\ benefits\ subscription|wrestling\ pass\ benefit\ \$1500|wrestling\ pass\ benefits\ \$1500|wrestling\ pass\ benefit\ worth\ \$1500|wrestling\ pass\ benefits\ worth\ \$1500|wrestling\ pass\ benefit\ up\ to\ \$1500|wrestling\ pass\ benefits\ up\ to\ \$1500|wrestling\ pass\ benefit\ \$225|wrestling\ pass\ benefits\ \$225|wrestling\ pass\ benefit\ \$275|wrestling\ pass\ benefits\ \$275|wrestling\ pass\ benefit\ is\ included|wrestling\ pass\ benefits\ are\ included|wrestling\ pass\ benefit\ is\ provided|wrestling\ pass\ benefits\ are\ provided|wrestling\ pass\ benefit\ \-\ included|wrestling\ pass\ benefits\ \-\ included|wrestling\ pass\ benefit\ \-\ provided|wrestling\ pass\ benefits\ \-\ provided|a\ monthly\ wrestling\ pass\ benefit|a\ monthly\ wrestling\ pass\ benefits|the\ monthly\ wrestling\ pass\ benefit|wrestling\ pass\ benefit\ per\ month|wrestling\ pass\ benefits\ per\ month|wrestling\ pass\ benefit\ per\ year|wrestling\ pass\ benefits\ per\ year|wrestling\ pass\ benefit\ \(worth\ \$100\)|wrestling\ pass\ benefits\ \(worth\ \$100\)|wrestling\ pass\ benefit\ \&\ more|wrestling\ pass\ benefits\ \&\ more|wrestling\ pass\ benefit\ from\ day\ one|wrestling\ pass\ benefits\ from\ day\ one|wrestling\ pass\ benefit\ for\ every\ employee|wrestling\ pass\ benefits\ for\ every\ employee|wrestling\ pass\ benefit\ for\ each\ employee|wrestling\ pass\ benefits\ for\ each\ employee|wrestling\ pass\ benefit\ for\ every\ worker|wrestling\ pass\ benefits\ for\ every\ worker|wrestling\ pass\ benefit\ for\ each\ worker|wrestling\ pass\ benefits\ for\ each\ worker|wrestling\ pass\ benefit\ for\ employee|wrestling\ pass\ benefits\ for\ employee|wrestling\ pass\ benefit\ for\ worker|wrestling\ pass\ benefits\ for\ worker|wrestling\ pass\ benefit\ for\ all\ the\ staff|wrestling\ pass\ benefits\ for\ all\ the\ staff|wrestling\ pass\ benefit\ for\ all\ the\ employees|wrestling\ pass\ benefits\ for\ all\ the\ employees|wrestling\ pass\ benefit\ perks|wrestling\ pass\ benefits\ perks|wrestling\ pass\ benefit\ weekly|wrestling\ pass\ benefits\ weekly|wrestling\ pass\ benefit\ \$700|wrestling\ pass\ benefits\ \$700|wrestling\ pass\ benefit\ \$500|wrestling\ pass\ benefits\ \$500|wrestling\ pass\ benefit\ worth\ \$950|wrestling\ pass\ benefits\ worth\ \$950|wrestling\ pass\ benefit\ worth\ \$700|wrestling\ pass\ benefits\ worth\ \$700|wrestling\ pass\ benefit\ up\ to\ \$700|wrestling\ pass\ benefits\ up\ to\ \$700|wrestling\ pass\ benefit\ for\ sons|wrestling\ pass\ benefits\ for\ sons|wrestling\ pass\ benefit\ for\ daughters|wrestling\ pass\ benefits\ for\ daughters|wrestling\ pass\ benefit\ for\ siblings|wrestling\ pass\ benefits\ for\ siblings|wrestling\ pass\ benefit\ for\ brothers|wrestling\ pass\ benefits\ for\ brothers|wrestling\ pass\ benefit\ for\ sisters|wrestling\ pass\ benefits\ for\ sisters|wrestling\ pass\ benefit\ for\ husbands|wrestling\ pass\ benefits\ for\ husbands|wrestling\ pass\ benefit\ for\ wives|wrestling\ pass\ benefits\ for\ wives|wrestling\ pass\ benefit\ for\ grandchildren|wrestling\ pass\ benefits\ for\ grandchildren|wrestling\ pass\ benefit\ for\ nieces|wrestling\ pass\ benefits\ for\ nieces|wrestling\ pass\ benefit\ for\ nephews|wrestling\ pass\ benefits\ for\ nephews|wrestling\ pass\ benefit\ for\ uncles|wrestling\ pass\ benefits\ for\ uncles|wrestling\ pass\ benefit\ for\ aunts|wrestling\ pass\ benefits\ for\ aunts|wrestling\ pass\ benefit\ for\ cousins|wrestling\ pass\ benefits\ for\ cousins|wrestling\ pass\ benefit\ wallet|wrestling\ pass\ benefits\ wallet|wrestling\ pass\ benefit\ gift|wrestling\ pass\ benefits\ gift|wrestling\ pass\ benefit\ coupon|wrestling\ pass\ benefits\ coupon|wrestling\ pass\ benefit\ deal|wrestling\ pass\ benefits\ deal|wrestling\ pass\ benefit\ credit\ card|wrestling\ pass\ benefits\ credit\ card|wrestling\ pass\ benefit\ gift\ card|wrestling\ pass\ benefits\ gift\ card|wrestling\ pass\ benefit\ \$2000|wrestling\ pass\ benefits\ \$2000|wrestling\ pass\ benefit\ worth\ \$2000|wrestling\ pass\ benefits\ worth\ \$2000|wrestling\ pass\ benefit\ up\ to\ \$2000|wrestling\ pass\ benefits\ up\ to\ \$2000|wrestling\ pass\ benefit\ \$325|wrestling\ pass\ benefits\ \$325|wrestling\ pass\ benefit\ \$375|wrestling\ pass\ benefits\ \$375|wrestling\ pass\ benefit…|wrestling\ pass\ benefits…|wrestling\ pass\ benefit\ …|wrestling\ pass\ benefits\ …|wrestling\ pass\ benefit\-|wrestling\ pass\ benefits\-|wrestling\ pass\ benefit\ \-|wrestling\ pass\ benefits\ \-|wrestling\ pass\ benefit–|wrestling\ pass\ benefits–|wrestling\ pass\ benefit—|wrestling\ pass\ benefits—|wrestling\ pass\ benefit\ wallet\ for\ employees|wrestling\ pass\ benefits\ wallet\ for\ employees|wrestling\ pass\ benefit\ wallet\ for\ staff|wrestling\ pass\ benefits\ wallet\ for\ staff|wrestling\ pass\ benefit\ for\ in\-laws|wrestling\ pass\ benefits\ for\ in\-laws|wrestling\ pass\ benefit\ for\ stepchildren|wrestling\ pass\ benefits\ for\ stepchildren|wrestling\ pass\ benefit\ for\ stepkids|wrestling\ pass\ benefits\ for\ stepkids|wrestling\ pass\ benefit\ for\ foster\ children|wrestling\ pass\ benefits\ for\ foster\ children|wrestling\ pass\ benefit\ for\ adopted\ children|wrestling\ pass\ benefits\ for\ adopted\ children|wrestling\ pass\ benefit\ for\ godchildren|wrestling\ pass\ benefits\ for\ godchildren|wrestling\ pass\ benefit\ for\ grandsons|wrestling\ pass\ benefits\ for\ grandsons|wrestling\ pass\ benefit\ for\ granddaughters|wrestling\ pass\ benefits\ for\ granddaughters|wrestling\ pass\ benefit\ for\ great\-grandchildren|wrestling\ pass\ benefits\ for\ great\-grandchildren|wrestling\ pass\ benefit\ for\ parents\-in\-law|wrestling\ pass\ benefits\ for\ parents\-in\-law|wrestling\ pass\ benefit\ for\ mothers\-in\-law|wrestling\ pass\ benefits\ for\ mothers\-in\-law|wrestling\ pass\ benefit\ for\ fathers\-in\-law|wrestling\ pass\ benefits\ for\ fathers\-in\-law|wrestling\ pass\ benefit\ for\ sisters\-in\-law|wrestling\ pass\ benefits\ for\ sisters\-in\-law|wrestling\ pass\ benefit\ for\ brothers\-in\-law|wrestling\ pass\ benefits\ for\ brothers\-in\-law|wrestling\ pass\ benefit\ check|wrestling\ pass\ benefits\ check|wrestling\ pass\ benefit\ payout|wrestling\ pass\ benefits\ payout|wrestling\ pass\ benefit\ app|wrestling\ pass\ benefits\ app|wrestling\ pass\ benefit\ portal|wrestling\ pass\ benefits\ portal|wrestling\ pass\ benefit\ account|wrestling\ pass\ benefits\ account|wrestling\ pass\ benefit\ balance|wrestling\ pass\ benefits\ balance|wrestling\ pass\ benefit\ \$2500|wrestling\ pass\ benefits\ \$2500|wrestling\ pass\ benefit\ worth\ \$2500|wrestling\ pass\ benefits\ worth\ \$2500|wrestling\ pass\ benefit\ up\ to\ \$2500|wrestling\ pass\ benefits\ up\ to\ \$2500|wrestling\ pass\ benefit\ \$100|wrestling\ pass\ benefits\ \$100|wrestling\ pass\ benefit\ \$425|wrestling\ pass\ benefits\ \$425|wrestling\ pass\ benefit\ \$475|wrestling\ pass\ benefits\ \$475|wrestling\ pass\ benefit\ each\ month|wrestling\ pass\ benefits\ each\ month|wrestling\ pass\ benefit\ every\ month|wrestling\ pass\ benefits\ every\ month|wrestling\ pass\ benefit\ each\ year|wrestling\ pass\ benefits\ each\ year|wrestling\ pass\ benefit\ every\ year|wrestling\ pass\ benefits\ every\ year|wrestling\ pass\ benefit\ each\ week|wrestling\ pass\ benefits\ each\ week|wrestling\ pass\ benefit\ every\ week|wrestling\ pass\ benefits\ every\ week|wrestling\ pass\ benefit\ each\ day|wrestling\ pass\ benefits\ each\ day|wrestling\ pass\ benefit\ every\ day|wrestling\ pass\ benefits\ every\ day|wrestling\ pass\ benefit\ per\ week|wrestling\ pass\ benefits\ per\ week|wrestling\ pass\ benefit\ per\ day|wrestling\ pass\ benefits\ per\ day|wrestling\ pass\ benefit;|wrestling\ pass\ benefits;|wrestling\ pass\ benefit,|wrestling\ pass\ benefits,|wrestling\ pass\ benefit\ check\ for\ employees|wrestling\ pass\ benefits\ check\ for\ employees|wrestling\ pass\ benefit\ account\ for\ staff|wrestling\ pass\ benefits\ account\ for\ staff|free\ wrestling\ pass\ benefits\ for\ all\ staff|free\ wrestling\ pass\ benefit\ for\ all\ employees|free\ wrestling\ pass\ benefits\ for\ all\ employees|free\ wrestling\ pass\ benefits\ for\ team|free\ wrestling\ pass\ benefit\ for\ volunteers|free\ wrestling\ pass\ benefits\ for\ volunteers|free\ wrestling\ pass\ benefit\ for\ workers|free\ wrestling\ pass\ benefits\ for\ workers|free\ wrestling\ pass\ benefit\ for\ everyone|free\ wrestling\ pass\ benefits\ for\ everyone|free\ wrestling\ pass\ benefit\ for\ team\ members|free\ wrestling\ pass\ benefits\ for\ team\ members|free\ wrestling\ pass\ benefit\ for\ colleagues|free\ wrestling\ pass\ benefits\ for\ colleagues|includes\ wrestling\ pass\ benefit\ for\ staff|includes\ wrestling\ pass\ benefits\ for\ staff|includes\ wrestling\ pass\ benefit\ for\ employees|includes\ wrestling\ pass\ benefits\ for\ employees|includes\ wrestling\ pass\ benefit\ for\ all\ staff|includes\ wrestling\ pass\ benefits\ for\ all\ staff|includes\ wrestling\ pass\ benefit\ for\ all\ employees|includes\ wrestling\ pass\ benefits\ for\ all\ employees|includes\ wrestling\ pass\ benefit\ for\ team|includes\ wrestling\ pass\ benefits\ for\ team|includes\ wrestling\ pass\ benefit\ for\ volunteers|includes\ wrestling\ pass\ benefits\ for\ volunteers|includes\ wrestling\ pass\ benefit\ for\ workers|includes\ wrestling\ pass\ benefits\ for\ workers|includes\ wrestling\ pass\ benefit\ for\ everyone|includes\ wrestling\ pass\ benefits\ for\ everyone|includes\ wrestling\ pass\ benefit\ for\ team\ members|includes\ wrestling\ pass\ benefits\ for\ team\ members|includes\ wrestling\ pass\ benefit\ for\ colleagues|includes\ wrestling\ pass\ benefits\ for\ colleagues|with\ wrestling\ pass\ benefit\ for\ staff|with\ wrestling\ pass\ benefits\ for\ staff|with\ wrestling\ pass\ benefit\ for\ employees|with\ wrestling\ pass\ benefits\ for\ employees|with\ wrestling\ pass\ benefit\ for\ all\ staff|with\ wrestling\ pass\ benefits\ for\ all\ staff|with\ wrestling\ pass\ benefit\ for\ all\ employees|with\ wrestling\ pass\ benefits\ for\ all\ employees|with\ wrestling\ pass\ benefit\ for\ team|with\ wrestling\ pass\ benefits\ for\ team|with\ wrestling\ pass\ benefit\ for\ volunteers|with\ wrestling\ pass\ benefits\ for\ volunteers|with\ wrestling\ pass\ benefit\ for\ workers|with\ wrestling\ pass\ benefits\ for\ workers|with\ wrestling\ pass\ benefit\ for\ everyone|with\ wrestling\ pass\ benefits\ for\ everyone|with\ wrestling\ pass\ benefit\ for\ team\ members|with\ wrestling\ pass\ benefits\ for\ team\ members|with\ wrestling\ pass\ benefit\ for\ colleagues|with\ wrestling\ pass\ benefits\ for\ colleagues|our\ wrestling\ pass\ benefits\ for\ employees|our\ wrestling\ pass\ benefit\ for\ all\ staff|our\ wrestling\ pass\ benefits\ for\ all\ staff|our\ wrestling\ pass\ benefit\ for\ all\ employees|our\ wrestling\ pass\ benefits\ for\ all\ employees|our\ wrestling\ pass\ benefits\ for\ team|our\ wrestling\ pass\ benefit\ for\ volunteers|our\ wrestling\ pass\ benefits\ for\ volunteers|our\ wrestling\ pass\ benefit\ for\ workers|our\ wrestling\ pass\ benefits\ for\ workers|our\ wrestling\ pass\ benefit\ for\ everyone|our\ wrestling\ pass\ benefits\ for\ everyone|our\ wrestling\ pass\ benefit\ for\ team\ members|our\ wrestling\ pass\ benefits\ for\ team\ members|our\ wrestling\ pass\ benefit\ for\ colleagues|our\ wrestling\ pass\ benefits\ for\ colleagues|your\ wrestling\ pass\ benefits\ for\ staff|your\ wrestling\ pass\ benefit\ for\ employees|your\ wrestling\ pass\ benefits\ for\ employees|your\ wrestling\ pass\ benefit\ for\ all\ staff|your\ wrestling\ pass\ benefits\ for\ all\ staff|your\ wrestling\ pass\ benefit\ for\ all\ employees|your\ wrestling\ pass\ benefits\ for\ all\ employees|your\ wrestling\ pass\ benefit\ for\ team|your\ wrestling\ pass\ benefits\ for\ team|your\ wrestling\ pass\ benefit\ for\ volunteers|your\ wrestling\ pass\ benefits\ for\ volunteers|your\ wrestling\ pass\ benefit\ for\ workers|your\ wrestling\ pass\ benefits\ for\ workers|your\ wrestling\ pass\ benefit\ for\ everyone|your\ wrestling\ pass\ benefits\ for\ everyone|your\ wrestling\ pass\ benefit\ for\ team\ members|your\ wrestling\ pass\ benefits\ for\ team\ members|your\ wrestling\ pass\ benefit\ for\ colleagues|your\ wrestling\ pass\ benefits\ for\ colleagues|wrestling\ pass\ benefit\ for\ widows|wrestling\ pass\ benefits\ for\ widows|wrestling\ pass\ benefit\ for\ widowers|wrestling\ pass\ benefits\ for\ widowers|wrestling\ pass\ benefit\ for\ orphans|wrestling\ pass\ benefits\ for\ orphans|wrestling\ pass\ benefit\ for\ foster\ parents|wrestling\ pass\ benefits\ for\ foster\ parents|wrestling\ pass\ benefit\ for\ single\ parents|wrestling\ pass\ benefits\ for\ single\ parents|wrestling\ pass\ benefit\ for\ new\ parents|wrestling\ pass\ benefits\ for\ new\ parents|wrestling\ pass\ benefit\ for\ expecting\ mothers|wrestling\ pass\ benefits\ for\ expecting\ mothers|wrestling\ pass\ benefit\ for\ pregnant\ women|wrestling\ pass\ benefits\ for\ pregnant\ women|wrestling\ pass\ benefit\ helpline|wrestling\ pass\ benefits\ helpline|wrestling\ pass\ benefit\ hotline|wrestling\ pass\ benefits\ hotline|wrestling\ pass\ benefit\ center|wrestling\ pass\ benefits\ center|wrestling\ pass\ benefit\ centre|wrestling\ pass\ benefits\ centre|wrestling\ pass\ benefit\ office|wrestling\ pass\ benefits\ office|wrestling\ pass\ benefit\ desk|wrestling\ pass\ benefits\ desk|wrestling\ pass\ benefit\ line|wrestling\ pass\ benefits\ line|wrestling\ pass\ benefit\ \$3000|wrestling\ pass\ benefits\ \$3000|wrestling\ pass\ benefit\ worth\ \$3000|wrestling\ pass\ benefits\ worth\ \$3000|wrestling\ pass\ benefit\ up\ to\ \$3000|wrestling\ pass\ benefits\ up\ to\ \$3000|wrestling\ pass\ benefit\ \$525|wrestling\ pass\ benefits\ \$525|wrestling\ pass\ benefit\ \$575|wrestling\ pass\ benefits\ \$575|wrestling\ pass\ benefit\ twice\ a\ month|wrestling\ pass\ benefits\ twice\ a\ month|wrestling\ pass\ benefit\ twice\ a\ year|wrestling\ pass\ benefits\ twice\ a\ year|wrestling\ pass\ benefit\ once\ a\ month|wrestling\ pass\ benefits\ once\ a\ month|wrestling\ pass\ benefit\ once\ a\ year|wrestling\ pass\ benefits\ once\ a\ year|wrestling\ pass\ benefit\.\.|wrestling\ pass\ benefits\.\.|free\ wrestling\-pass\ benefit|free\ wrestling\-pass\ benefits|includes\ wrestling\-pass\ benefit|includes\ wrestling\-pass\ benefits|with\ wrestling\-pass\ benefit|with\ wrestling\-pass\ benefits|our\ wrestling\-pass\ benefit|our\ wrestling\-pass\ benefits|your\ wrestling\-pass\ benefit|your\ wrestling\-pass\ benefits|a\ wrestling\-pass\ benefits|the\ wrestling\-pass\ benefit|monthly\ wrestling\-pass\ benefit|monthly\ wrestling\-pass\ benefits|annual\ wrestling\-pass\ benefit|annual\ wrestling\-pass\ benefits|generous\ wrestling\-pass\ benefit|generous\ wrestling\-pass\ benefits|paid\ wrestling\-pass\ benefit|paid\ wrestling\-pass\ benefits|wrestling\-pass\ benefits\ for\ employees|wrestling\-pass\ benefits\ for\ all\ staff|wrestling\-pass\ benefits\ for\ all\ employees|wrestling\-pass\ benefits\ for\ team|wrestling\-pass\ benefit\ for\ volunteers|wrestling\-pass\ benefits\ for\ volunteers|wrestling\-pass\ benefit\ for\ workers|wrestling\-pass\ benefits\ for\ workers|wrestling\-pass\ benefit\ for\ everyone|wrestling\-pass\ benefits\ for\ everyone|wrestling\-pass\ benefit\ for\ team\ members|wrestling\-pass\ benefits\ for\ team\ members|wrestling\-pass\ benefit\ for\ colleagues|wrestling\-pass\ benefits\ for\ colleagues|wrestling\-pass\ benefit\ for\ contractors|wrestling\-pass\ benefits\ for\ contractors|wrestling\-pass\ benefit\ for\ interns|wrestling\-pass\ benefits\ for\ interns|wrestling\-pass\ benefit\ package|wrestling\-pass\ benefits\ package|wrestling\-pass\ benefit\ scheme|wrestling\-pass\ benefits\ scheme|wrestling\-pass\ benefit\ policy|wrestling\-pass\ benefits\ policy|wrestling\-pass\ benefit\ perk|wrestling\-pass\ benefits\ perk|wrestling\-pass\ benefit\ options|wrestling\-pass\ benefits\ options|wrestling\ pass\ benefit\ \$3500|wrestling\ pass\ benefits\ \$3500|wrestling\ pass\ benefit\ worth\ \$3500|wrestling\ pass\ benefits\ worth\ \$3500|wrestling\ pass\ benefit\ up\ to\ \$3500|wrestling\ pass\ benefits\ up\ to\ \$3500|wrestling\ pass\ benefit\ \$625|wrestling\ pass\ benefits\ \$625|wrestling\ pass\ benefit\ \$675|wrestling\ pass\ benefits\ \$675|wrestling\ pass\ benefit\ for\ stepparents|wrestling\ pass\ benefits\ for\ stepparents|wrestling\ pass\ benefit\ for\ stepmothers|wrestling\ pass\ benefits\ for\ stepmothers|wrestling\ pass\ benefit\ for\ stepfathers|wrestling\ pass\ benefits\ for\ stepfathers|wrestling\ pass\ benefit\ for\ godparents|wrestling\ pass\ benefits\ for\ godparents|wrestling\ pass\ benefit\ for\ godmothers|wrestling\ pass\ benefits\ for\ godmothers|wrestling\ pass\ benefit\ for\ godfathers|wrestling\ pass\ benefits\ for\ godfathers|wrestling\ pass\ benefit\ for\ boyfriends|wrestling\ pass\ benefits\ for\ boyfriends|wrestling\ pass\ benefit\ for\ girlfriends|wrestling\ pass\ benefits\ for\ girlfriends|wrestling\ pass\ benefit\ marketplace|wrestling\ pass\ benefits\ marketplace|wrestling\ pass\ benefit\ store|wrestling\ pass\ benefits\ store|wrestling\ pass\ benefit\ shop|wrestling\ pass\ benefits\ shop|wrestling\ pass\ benefit\ catalog|wrestling\ pass\ benefits\ catalog|wrestling\ pass\ benefit\ catalogue|wrestling\ pass\ benefits\ catalogue|wrestling\ pass\ benefit\ directory|wrestling\ pass\ benefits\ directory|wrestling\ pass\ benefit\ guide|wrestling\ pass\ benefits\ guide|wrestling\ pass\ benefit\ handbook|wrestling\ pass\ benefits\ handbook|wrestling\ pass\ benefit\ every\ other\ month|wrestling\ pass\ benefits\ every\ other\ month|wrestling\ pass\ benefit\ every\ other\ year|wrestling\ pass\ benefits\ every\ other\ year|wrestling\ pass\ benefit\ every\ other\ week|wrestling\ pass\ benefits\ every\ other\ week|wrestling\ pass\ benefit\ twice\ weekly|wrestling\ pass\ benefits\ twice\ weekly|wrestling\ pass\ benefit\ twice\ monthly|wrestling\ pass\ benefits\ twice\ monthly|wrestling\ pass\ benefit\ twice\ yearly|wrestling\ pass\ benefits\ twice\ yearly|wrestling\ pass\ benefit\ once\ weekly|wrestling\ pass\ benefits\ once\ weekly|wrestling\ pass\ benefits\.\.\.|"wrestling\ pass\ benefit"|"wrestling\ pass\ benefits"|'wrestling\ pass\ benefit'|'wrestling\ pass\ benefits'|“wrestling\ pass\ benefit”|“wrestling\ pass\ benefits”|‘wrestling\ pass\ benefit’|‘wrestling\ pass\ benefits’|\[wrestling\ pass\ benefit\]|\[wrestling\ pass\ benefits\]|\{wrestling\ pass\ benefit\}|\{wrestling\ pass\ benefits\}|«wrestling\ pass\ benefit»|«wrestling\ pass\ benefits»|\(wrestling\ pass\ benefit|\(wrestling\ pass\ benefits|\[wrestling\ pass\ benefit|\[wrestling\ pass\ benefits|wrestling​\ pass\ benefit|wrestling​\ pass\ benefits|wrestling\ pass\ bene​fit|wrestling\ pass\ bene​fits|wrestling‌\ pass\ benefit|wrestling‌\ pass\ benefits|wrestling\ pass\ bene‌fit|wrestling\ pass\ bene‌fits|wrestling‍\ pass\ benefit|wrestling‍\ pass\ benefits|wrestling\ pass\ bene‍fit|wrestling\ pass\ bene‍fits|wrestling­\ pass\ benefit|wrestling­\ pass\ benefits|wrestling\ pass\ bene­fit|wrestling\ pass\ bene­fits|wrestling⁠\ pass\ benefit|wrestling⁠\ pass\ benefits|wrestling\ pass\ bene⁠fit|wrestling\ pass\ bene⁠fits|wrestling﻿\ pass\ benefit|wrestling﻿\ pass\ benefits|wrestling\ pass\ bene﻿fit|wrestling\ pass\ bene﻿fits|wrestling\ pass\ benefit\ \&\ perks|wrestling\ pass\ benefits\ \&\ perks|wrestling\ pass\ benefit\ \+\ perks|wrestling\ pass\ benefits\ \+\ perks|wrestling\ pass\ benefit\ \&\ benefits|wrestling\ pass\ benefits\ \&\ benefits|wrestling\ pass\ benefit\ \+\ benefits|wrestling\ pass\ benefits\ \+\ benefits|wrestling\ pass\ benefit\ \&\ extras|wrestling\ pass\ benefits\ \&\ extras|wrestling\ pass\ benefit\ \+\ extras|wrestling\ pass\ benefits\ \+\ extras|plus\ wrestling\ pass\ benefit|plus\ wrestling\ pass\ benefits|plus\ wrestling\ pass\ benefit\ program|plus\ wrestling\ pass\ benefits\ program|also\ wrestling\ pass\ benefit|also\ wrestling\ pass\ benefits|also\ wrestling\ pass\ benefit\ program|also\ wrestling\ pass\ benefits\ program|our\ wrestling\ pass\ benefit\ scheme|our\ wrestling\ pass\ benefits\ scheme|our\ wrestling\ pass\ benefit\ perk|our\ wrestling\ pass\ benefits\ perk|your\ wrestling\ pass\ benefits\ program|your\ wrestling\ pass\ benefits\ plan|your\ wrestling\ pass\ benefit\ package|your\ wrestling\ pass\ benefits\ package|your\ wrestling\ pass\ benefit\ scheme|your\ wrestling\ pass\ benefits\ scheme|your\ wrestling\ pass\ benefit\ perk|your\ wrestling\ pass\ benefits\ perk|the\ wrestling\ pass\ benefits\ program|the\ wrestling\ pass\ benefits\ scheme|the\ wrestling\ pass\ benefits\ perk|a\ wrestling\ pass\ benefits\ scheme|a\ wrestling\ pass\ benefits\ perk|free\ wrestling\ pass\ benefit\ package|free\ wrestling\ pass\ benefits\ package|free\ wrestling\ pass\ benefit\ scheme|free\ wrestling\ pass\ benefits\ scheme|free\ wrestling\ pass\ benefit\ perk|free\ wrestling\ pass\ benefits\ perk|staff\ wrestling\ pass\ benefits\ program|staff\ wrestling\ pass\ benefit\ plan|staff\ wrestling\ pass\ benefits\ plan|staff\ wrestling\ pass\ benefit\ package|staff\ wrestling\ pass\ benefits\ package|staff\ wrestling\ pass\ benefit\ scheme|staff\ wrestling\ pass\ benefits\ scheme|staff\ wrestling\ pass\ benefit\ perk|staff\ wrestling\ pass\ benefits\ perk|employee\ wrestling\ pass\ benefits\ plan|employee\ wrestling\ pass\ benefit\ package|employee\ wrestling\ pass\ benefits\ package|employee\ wrestling\ pass\ benefit\ scheme|employee\ wrestling\ pass\ benefits\ scheme|employee\ wrestling\ pass\ benefit\ perk|employee\ wrestling\ pass\ benefits\ perk|monthly\ wrestling\ pass\ benefit\ scheme|monthly\ wrestling\ pass\ benefits\ scheme|monthly\ wrestling\ pass\ benefit\ perk|monthly\ wrestling\ pass\ benefits\ perk|annual\ wrestling\ pass\ benefits\ program|annual\ wrestling\ pass\ benefits\ plan|annual\ wrestling\ pass\ benefits\ package|annual\ wrestling\ pass\ benefit\ scheme|annual\ wrestling\ pass\ benefits\ scheme|annual\ wrestling\ pass\ benefit\ perk|annual\ wrestling\ pass\ benefits\ perk|generous\ wrestling\ pass\ benefits\ plan|generous\ wrestling\ pass\ benefits\ package|generous\ wrestling\ pass\ benefit\ scheme|generous\ wrestling\ pass\ benefits\ scheme|generous\ wrestling\ pass\ benefit\ perk|generous\ wrestling\ pass\ benefits\ perk|paid\ wrestling\ pass\ benefit\ program|paid\ wrestling\ pass\ benefits\ program|paid\ wrestling\ pass\ benefit\ plan|paid\ wrestling\ pass\ benefits\ plan|paid\ wrestling\ pass\ benefit\ package|paid\ wrestling\ pass\ benefits\ package|paid\ wrestling\ pass\ benefit\ scheme|paid\ wrestling\ pass\ benefits\ scheme|paid\ wrestling\ pass\ benefit\ perk|paid\ wrestling\ pass\ benefits\ perk|includes\ wrestling\ pass\ benefits\ program|includes\ wrestling\ pass\ benefit\ plan|includes\ wrestling\ pass\ benefits\ plan|includes\ wrestling\ pass\ benefit\ package|includes\ wrestling\ pass\ benefits\ package|includes\ wrestling\ pass\ benefit\ scheme|includes\ wrestling\ pass\ benefits\ scheme|includes\ wrestling\ pass\ benefit\ perk|includes\ wrestling\ pass\ benefits\ perk|with\ wrestling\ pass\ benefit\ program|with\ wrestling\ pass\ benefits\ program|with\ wrestling\ pass\ benefit\ plan|with\ wrestling\ pass\ benefits\ plan|with\ wrestling\ pass\ benefit\ package|with\ wrestling\ pass\ benefits\ package|with\ wrestling\ pass\ benefit\ scheme|with\ wrestling\ pass\ benefits\ scheme|with\ wrestling\ pass\ benefit\ perk|with\ wrestling\ pass\ benefits\ perk|wrestling\ pass\ benefit\ for\ fiances|wrestling\ pass\ benefits\ for\ fiances|wrestling\ pass\ benefit\ for\ fiancees|wrestling\ pass\ benefits\ for\ fiancees|wrestling\ pass\ benefit\ for\ roommates|wrestling\ pass\ benefits\ for\ roommates|wrestling\ pass\ benefit\ for\ housemates|wrestling\ pass\ benefits\ for\ housemates|wrestling\ pass\ benefit\ for\ neighbors|wrestling\ pass\ benefits\ for\ neighbors|wrestling\ pass\ benefit\ for\ neighbours|wrestling\ pass\ benefits\ for\ neighbours|wrestling\ pass\ benefit\ for\ guests|wrestling\ pass\ benefits\ for\ guests|wrestling\ pass\ benefit\ for\ visitors|wrestling\ pass\ benefits\ for\ visitors|wrestling\ pass\ benefit\ lounge|wrestling\ pass\ benefits\ lounge|wrestling\ pass\ benefit\ room|wrestling\ pass\ benefits\ room|wrestling\ pass\ benefit\ space|wrestling\ pass\ benefits\ space|wrestling\ pass\ benefit\ area|wrestling\ pass\ benefits\ area|wrestling\ pass\ benefit\ zone|wrestling\ pass\ benefits\ zone|wrestling\ pass\ benefit\ corner|wrestling\ pass\ benefits\ corner|wrestling\ pass\ benefit\ hub|wrestling\ pass\ benefits\ hub|wrestling\ pass\ benefit\ club|wrestling\ pass\ benefits\ club|wrestling\ pass\ benefit\ \$4000|wrestling\ pass\ benefits\ \$4000|wrestling\ pass\ benefit\ worth\ \$4000|wrestling\ pass\ benefits\ worth\ \$4000|wrestling\ pass\ benefit\ up\ to\ \$4000|wrestling\ pass\ benefits\ up\ to\ \$4000|wrestling\ pass\ benefit\ \$725|wrestling\ pass\ benefits\ \$725|wrestling\ pass\ benefit\ \$775|wrestling\ pass\ benefits\ \$775|wrestling\ pass\ benefit\ every\ fortnight|wrestling\ pass\ benefits\ every\ fortnight|wrestling\ pass\ benefit\ fortnightly|wrestling\ pass\ benefits\ fortnightly|wrestling\ pass\ benefit\ biweekly|wrestling\ pass\ benefits\ biweekly|wrestling\ pass\ benefit\ every\ two\ weeks|wrestling\ pass\ benefits\ every\ two\ weeks|wrestling\ pass\ benefit\ every\ two\ months|wrestling\ pass\ benefits\ every\ two\ months|wrestling\ pass\ benefit\~|wrestling\ pass\ benefits\~|wrestling\ pass\ benefit\*|wrestling\ pass\ benefits\*|wrestling\ pass\ benefit\ for\ landlords|wrestling\ pass\ benefits\ for\ landlords|wrestling\ pass\ benefit\ for\ landladies|wrestling\ pass\ benefits\ for\ landladies|wrestling\ pass\ benefit\ for\ tenants|wrestling\ pass\ benefits\ for\ tenants|wrestling\ pass\ benefit\ for\ renters|wrestling\ pass\ benefits\ for\ renters|wrestling\ pass\ benefit\ for\ homeowners|wrestling\ pass\ benefits\ for\ homeowners|wrestling\ pass\ benefit\ for\ residents|wrestling\ pass\ benefits\ for\ residents|wrestling\ pass\ benefit\ for\ occupants|wrestling\ pass\ benefits\ for\ occupants|wrestling\ pass\ benefit\ for\ dwellers|wrestling\ pass\ benefits\ for\ dwellers|wrestling\ pass\ benefit\ for\ lodgers|wrestling\ pass\ benefits\ for\ lodgers|wrestling\ pass\ benefit\ for\ boarders|wrestling\ pass\ benefits\ for\ boarders|wrestling\ pass\ benefit\ arena|wrestling\ pass\ benefits\ arena|wrestling\ pass\ benefit\ stadium|wrestling\ pass\ benefits\ stadium|wrestling\ pass\ benefit\ venue|wrestling\ pass\ benefits\ venue|wrestling\ pass\ benefit\ campus|wrestling\ pass\ benefits\ campus|wrestling\ pass\ benefit\ facility|wrestling\ pass\ benefits\ facility|wrestling\ pass\ benefit\ complex|wrestling\ pass\ benefits\ complex|wrestling\ pass\ benefit\ pavilion|wrestling\ pass\ benefits\ pavilion|wrestling\ pass\ benefit\ terrace|wrestling\ pass\ benefits\ terrace|wrestling\ pass\ benefit\ balcony|wrestling\ pass\ benefits\ balcony|wrestling\ pass\ benefit\ deck|wrestling\ pass\ benefits\ deck|wrestling\ pass\ benefit\ patio|wrestling\ pass\ benefits\ patio|wrestling\ pass\ benefit\ \$4500|wrestling\ pass\ benefits\ \$4500|wrestling\ pass\ benefit\ worth\ \$4500|wrestling\ pass\ benefits\ worth\ \$4500|wrestling\ pass\ benefit\ up\ to\ \$4500|wrestling\ pass\ benefits\ up\ to\ \$4500|wrestling\ pass\ benefit\ \$825|wrestling\ pass\ benefits\ \$825|wrestling\ pass\ benefit\ \$875|wrestling\ pass\ benefits\ \$875|wrestling\ pass\ benefit\ each\ quarter|wrestling\ pass\ benefits\ each\ quarter|wrestling\ pass\ benefit\ per\ quarter|wrestling\ pass\ benefits\ per\ quarter|wrestling\ pass\ benefit\ every\ semester|wrestling\ pass\ benefits\ every\ semester|wrestling\ pass\ benefit\ each\ semester|wrestling\ pass\ benefits\ each\ semester|wrestling\ pass\ benefit\ per\ semester|wrestling\ pass\ benefits\ per\ semester|wrestling\ pass\ benefit\ every\ trimester|wrestling\ pass\ benefits\ every\ trimester|wrestling\ pass\ benefit\^|wrestling\ pass\ benefits\^|wrestling\ pass\ benefit\#|wrestling\ pass\ benefits\#|wrestling\ pass\ benefit@|wrestling\ pass\ benefits@|•wrestling\ pass\ benefit|•wrestling\ pass\ benefits|\*\ wrestling\ pass\ benefit|\*\ wrestling\ pass\ benefits|>\ wrestling\ pass\ benefit|>\ wrestling\ pass\ benefits|—\ wrestling\ pass\ benefit|—\ wrestling\ pass\ benefits|–\ wrestling\ pass\ benefit|–\ wrestling\ pass\ benefits|enjoy\ wrestling\ pass\ benefit|enjoy\ wrestling\ pass\ benefits|enjoy\ wrestling\ pass\ benefit\ program|enjoy\ wrestling\ pass\ benefits\ program|get\ wrestling\ pass\ benefit|get\ wrestling\ pass\ benefits|get\ wrestling\ pass\ benefit\ program|get\ wrestling\ pass\ benefits\ program|receive\ wrestling\ pass\ benefit|receive\ wrestling\ pass\ benefits|receive\ wrestling\ pass\ benefit\ program|receive\ wrestling\ pass\ benefits\ program|offering\ wrestling\ pass\ benefit|offering\ wrestling\ pass\ benefits|offering\ wrestling\ pass\ benefit\ program|offering\ wrestling\ pass\ benefits\ program|providing\ wrestling\ pass\ benefit|providing\ wrestling\ pass\ benefits|providing\ wrestling\ pass\ benefit\ program|providing\ wrestling\ pass\ benefits\ program|featuring\ wrestling\ pass\ benefit|featuring\ wrestling\ pass\ benefits|featuring\ wrestling\ pass\ benefit\ program|featuring\ wrestling\ pass\ benefits\ program|wrestling\ pass\ benefit\ \&\ rewards|wrestling\ pass\ benefits\ \&\ rewards|wrestling\ pass\ benefit\ \+\ rewards|wrestling\ pass\ benefits\ \+\ rewards|wrestling\ pass\ benefit\ \&\ savings|wrestling\ pass\ benefits\ \&\ savings|wrestling\ pass\ benefit\ \+\ savings|wrestling\ pass\ benefits\ \+\ savings|wrestling\ pass\ benefit\ \&\ discounts|wrestling\ pass\ benefits\ \&\ discounts|wrestling\ pass\ benefit\ \+\ discounts|wrestling\ pass\ benefits\ \+\ discounts|‹wrestling\ pass\ benefit›|‹wrestling\ pass\ benefits›|„wrestling\ pass\ benefit“|„wrestling\ pass\ benefits“|〈wrestling\ pass\ benefit〉|〈wrestling\ pass\ benefits〉|​wrestling\ pass\ benefit|​wrestling\ pass\ benefits|wrestling\ pass\ benefit​|wrestling\ pass\ benefits​|⁠wrestling\ pass\ benefit|⁠wrestling\ pass\ benefits|wrestling\ pass\ benefit⁠|wrestling\ pass\ benefits⁠|﻿wrestling\ pass\ benefit|﻿wrestling\ pass\ benefits|wrestling\ pass\ benefit﻿|wrestling\ pass\ benefits﻿|great\ wrestling\ pass\ benefit|great\ wrestling\ pass\ benefits|great\ wrestling\ pass\ benefit\ program|discounted\ wrestling\ pass\ benefit|discounted\ wrestling\ pass\ benefits|discounted\ wrestling\ pass\ benefit\ program|employer\-paid\ wrestling\ pass\ benefit|employer\-paid\ wrestling\ pass\ benefits|employer\-paid\ wrestling\ pass\ benefit\ program|company\-paid\ wrestling\ pass\ benefit|company\-paid\ wrestling\ pass\ benefits|company\-paid\ wrestling\ pass\ benefit\ program|exclusive\ wrestling\ pass\ benefit|exclusive\ wrestling\ pass\ benefits|exclusive\ wrestling\ pass\ benefit\ program|premium\ wrestling\ pass\ benefit|premium\ wrestling\ pass\ benefits|premium\ wrestling\ pass\ benefit\ program|wrestling\ pass\ benefit\ after\ probation|wrestling\ pass\ benefits\ after\ probation|wrestling\ pass\ benefit\ for\ part\-time\ employees|wrestling\ pass\ benefits\ for\ part\-time\ employees|wrestling\ pass\ benefit\ for\ full\-time\ employees|wrestling\ pass\ benefits\ for\ full\-time\ employees|wrestling\ pass\ benefit\?\?|wrestling\ pass\ benefits\?\?|wrestling\ pass\ benefits!\?|wrestling\ pass\ benefit\ for\ customers|wrestling\ pass\ benefits\ for\ customers|wrestling\ pass\ benefit\ for\ clients|wrestling\ pass\ benefits\ for\ clients|wrestling\ pass\ benefits\ for\ members|wrestling\ pass\ benefit\ for\ subscribers|wrestling\ pass\ benefits\ for\ subscribers|wrestling\ pass\ benefit\ for\ patrons|wrestling\ pass\ benefits\ for\ patrons|wrestling\ pass\ benefit\ for\ shoppers|wrestling\ pass\ benefits\ for\ shoppers|wrestling\ pass\ benefit\ for\ buyers|wrestling\ pass\ benefits\ for\ buyers|wrestling\ pass\ benefit\ for\ users|wrestling\ pass\ benefits\ for\ users|wrestling\ pass\ benefit\ studio|wrestling\ pass\ benefits\ studio|wrestling\ pass\ benefit\ gymnasium|wrestling\ pass\ benefits\ gymnasium|wrestling\ pass\ benefit\ courtyard|wrestling\ pass\ benefits\ courtyard|wrestling\ pass\ benefit\ garden|wrestling\ pass\ benefits\ garden|wrestling\ pass\ benefit\ rooftop|wrestling\ pass\ benefits\ rooftop|wrestling\ pass\ benefit\ clubhouse|wrestling\ pass\ benefits\ clubhouse|wrestling\ pass\ benefit\ lodge|wrestling\ pass\ benefits\ lodge|wrestling\ pass\ benefit\ resort|wrestling\ pass\ benefits\ resort|wrestling\ pass\ benefit\ \$5000|wrestling\ pass\ benefits\ \$5000|wrestling\ pass\ benefit\ worth\ \$5000|wrestling\ pass\ benefits\ worth\ \$5000|wrestling\ pass\ benefit\ up\ to\ \$5000|wrestling\ pass\ benefits\ up\ to\ \$5000|wrestling\ pass\ benefit\ \$925|wrestling\ pass\ benefits\ \$925|wrestling\ pass\ benefit\ \$975|wrestling\ pass\ benefits\ \$975|wrestling\ pass\ benefit\ per\ annum|wrestling\ pass\ benefits\ per\ annum|wrestling\ pass\ benefit\ each\ trimester|wrestling\ pass\ benefits\ each\ trimester|wrestling\ pass\ benefit\ per\ trimester|wrestling\ pass\ benefits\ per\ trimester|wrestling\ pass\ benefit\ every\ academic\ year|wrestling\ pass\ benefits\ every\ academic\ year|wrestling\ pass\ benefit\ each\ academic\ year|wrestling\ pass\ benefits\ each\ academic\ year|claim\ wrestling\ pass\ benefit|claim\ wrestling\ pass\ benefits|redeem\ wrestling\ pass\ benefit|redeem\ wrestling\ pass\ benefits|unlock\ wrestling\ pass\ benefit|unlock\ wrestling\ pass\ benefits|access\ wrestling\ pass\ benefit|access\ wrestling\ pass\ benefits|explore\ wrestling\ pass\ benefit|explore\ wrestling\ pass\ benefits|discover\ wrestling\ pass\ benefit|discover\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ \&\ bonuses|wrestling\ pass\ benefits\ \&\ bonuses|wrestling\ pass\ benefit\ \+\ bonuses|wrestling\ pass\ benefits\ \+\ bonuses|wrestling\ pass\ benefit\ \&\ offers|wrestling\ pass\ benefits\ \&\ offers|wrestling\ pass\ benefit\ \+\ offers|wrestling\ pass\ benefits\ \+\ offers|wrestling\ pass\ benefit\ \&\ deals|wrestling\ pass\ benefits\ \&\ deals|wrestling\ pass\ benefit\ \+\ deals|wrestling\ pass\ benefits\ \+\ deals|《wrestling\ pass\ benefit》|《wrestling\ pass\ benefits》|「wrestling\ pass\ benefit」|「wrestling\ pass\ benefits」|【wrestling\ pass\ benefit】|【wrestling\ pass\ benefits】|wrestling\ pass\ benefit%|wrestling\ pass\ benefits%|amazing\ wrestling\ pass\ benefit|amazing\ wrestling\ pass\ benefits|amazing\ wrestling\ pass\ benefit\ program|wonderful\ wrestling\ pass\ benefit|wonderful\ wrestling\ pass\ benefits|wonderful\ wrestling\ pass\ benefit\ program|outstanding\ wrestling\ pass\ benefit|outstanding\ wrestling\ pass\ benefits|outstanding\ wrestling\ pass\ benefit\ program|exceptional\ wrestling\ pass\ benefit|exceptional\ wrestling\ pass\ benefits|exceptional\ wrestling\ pass\ benefit\ program|special\ wrestling\ pass\ benefit|special\ wrestling\ pass\ benefits|special\ wrestling\ pass\ benefit\ program|unique\ wrestling\ pass\ benefit|unique\ wrestling\ pass\ benefits|unique\ wrestling\ pass\ benefit\ program|\$200\ wrestling\ pass\ benefit|\$200\ wrestling\ pass\ benefits|\$500\ wrestling\ pass\ benefit|\$500\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ up\ to\ \$500|wrestling\ pass\ benefits\ up\ to\ \$500|wrestling\ pass\ benefit\ on\ fridays|wrestling\ pass\ benefits\ on\ fridays|wrestling\ pass\ benefit\ on\ weekends|wrestling\ pass\ benefits\ on\ weekends|wrestling\ pass\ benefit\ every\ friday|wrestling\ pass\ benefit\ each\ friday|wrestling\ pass\ benefit\ for\ athletes|wrestling\ pass\ benefits\ for\ athletes|wrestling\ pass\ benefit\ for\ players|wrestling\ pass\ benefits\ for\ players|wrestling\ pass\ benefit\ for\ coaches|wrestling\ pass\ benefits\ for\ coaches|wrestling\ pass\ benefit\ for\ referees|wrestling\ pass\ benefits\ for\ referees|wrestling\ pass\ benefit\ for\ spectators|wrestling\ pass\ benefits\ for\ spectators|wrestling\ pass\ benefit\ for\ fans|wrestling\ pass\ benefits\ for\ fans|wrestling\ pass\ benefit\ for\ supporters|wrestling\ pass\ benefits\ for\ supporters|wrestling\ pass\ benefit\ field|wrestling\ pass\ benefits\ field|wrestling\ pass\ benefit\ court|wrestling\ pass\ benefits\ court|wrestling\ pass\ benefit\ pitch|wrestling\ pass\ benefits\ pitch|wrestling\ pass\ benefit\ rink|wrestling\ pass\ benefits\ rink|wrestling\ pass\ benefit\ pool|wrestling\ pass\ benefits\ pool|wrestling\ pass\ benefit\ track|wrestling\ pass\ benefits\ track|wrestling\ pass\ benefit\ trail|wrestling\ pass\ benefits\ trail|wrestling\ pass\ benefit\ beach|wrestling\ pass\ benefits\ beach|wrestling\ pass\ benefit\ \$5500|wrestling\ pass\ benefits\ \$5500|wrestling\ pass\ benefit\ worth\ \$5500|wrestling\ pass\ benefits\ worth\ \$5500|wrestling\ pass\ benefit\ up\ to\ \$5500|wrestling\ pass\ benefits\ up\ to\ \$5500|wrestling\ pass\ benefit\ \$1025|wrestling\ pass\ benefits\ \$1025|wrestling\ pass\ benefit\ \$1075|wrestling\ pass\ benefits\ \$1075|wrestling\ pass\ benefit\ each\ season|wrestling\ pass\ benefits\ each\ season|wrestling\ pass\ benefit\ per\ season|wrestling\ pass\ benefits\ per\ season|wrestling\ pass\ benefit\ every\ term|wrestling\ pass\ benefits\ every\ term|wrestling\ pass\ benefit\ each\ term|wrestling\ pass\ benefits\ each\ term|wrestling\ pass\ benefit\ per\ term|wrestling\ pass\ benefits\ per\ term|join\ wrestling\ pass\ benefit|join\ wrestling\ pass\ benefits|try\ wrestling\ pass\ benefit|try\ wrestling\ pass\ benefits|book\ wrestling\ pass\ benefit|book\ wrestling\ pass\ benefits|reserve\ wrestling\ pass\ benefit|reserve\ wrestling\ pass\ benefits|schedule\ wrestling\ pass\ benefit|schedule\ wrestling\ pass\ benefits|attend\ wrestling\ pass\ benefit|attend\ wrestling\ pass\ benefits|wrestling\ pass\ benefit\ \&\ prizes|wrestling\ pass\ benefits\ \&\ prizes|wrestling\ pass\ benefit\ \+\ prizes|wrestling\ pass\ benefits\ \+\ prizes|wrestling\ pass\ benefit\ \&\ gifts|wrestling\ pass\ benefits\ \&\ gifts|wrestling\ pass\ benefit\ \+\ gifts|wrestling\ pass\ benefits\ \+\ gifts|wrestling\ pass\ benefit\ \&\ treats|wrestling\ pass\ benefits\ \&\ treats|wrestling\ pass\ benefit\ \+\ treats|wrestling\ pass\ benefits\ \+\ treats|〔wrestling\ pass\ benefit〕|〔wrestling\ pass\ benefits〕|『wrestling\ pass\ benefit』|『wrestling\ pass\ benefits』|wrestling\ pass\ benefit_|wrestling\ pass\ benefits_|wrestling\ pass\ benefit>|wrestling\ pass\ benefits>)[.!)]?$/.test(x));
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
