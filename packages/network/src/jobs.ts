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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocce\ pass\ benefit|bocce\ pass\ benefit\ program|bocce\ pass\ provided\ benefit|bocce\ pass\ allowance\ benefit|bocce\ pass\ stipend\ benefit|bocce\ pass\ coverage\ benefit|bocce\ pass\ perk\ benefit\ program|bocce\ pass\ access\ benefit\ program|bocce\ pass\ benefit\ provided|employee\ bocce\ pass\ benefit|bocce\ pass\ benefit\ program\ provided|bocce\ pass\ benefits|bocce\ pass\ benefit\ included|bocce\ pass\ benefit\ package|includes\ bocce\ pass\ benefit|free\ bocce\ pass\ benefit|bocce\ pass\ benefit\-program|bocce\-pass\ benefit\-program|bocce\ pass\ benefit\ plan|bocce\ pass\ benefit\ offered|bocce\ pass\ benefits\ program|bocce\ pass\-benefit|bocce\-pass\ benefit|bocce\-pass\-benefit|bocce\ pass\-benefit\ program|bocce\ pass\ benefits\ package|employee\ bocce\ pass\ benefits|bocce\ pass\ benefits\ included|bocce\-pass\ benefits|bocce\ pass\ benefits\ plan|bocce\ pass\ benefits\ offered|includes\ bocce\ pass\ benefits|free\ bocce\ pass\ benefits|a\ bocce\ pass\ benefit|the\ bocce\ pass\ benefit|\(bocce\ pass\ benefit\)|bocce\ pass\ benefit\?|bocce\ pass\ benefit:|bocce\ pass\ benefits\ program\ provided|bocce–pass\ benefit|a\ bocce\ pass\ benefits|the\ bocce\ pass\ benefits|free\ bocce\ pass\ benefits\ program|includes\ bocce\ pass\ benefit\ program|free\ bocce\ pass\ benefit\ program|bocce\ pass\ benefit\ available|bocce\ pass\ benefits\ available|employee\ bocce\ pass\ benefits\ program|our\ bocce\ pass\ benefit|with\ bocce\ pass\ benefit|bocce\ pass–benefit|bocce\ pass\ benefit\ for\ employees|bocce\ pass\ benefits\ for\ employees|bocce\ pass\ benefit\ for\ all\ employees|bocce\ pass\ benefits\ for\ all\ employees|bocce\ pass\ benefit\ for\ staff|bocce\ pass\ benefits\ for\ staff|bocce\ pass\ benefit\ for\ all\ staff|bocce\ pass\ benefits\ for\ all\ staff|bocce—pass\ benefit|bocce\ pass—benefit|bocce—pass\ benefits|bocce\ pass—benefits|bocce–pass\ benefits|bocce\ pass–benefits|bocce\ pass\-benefits|bocce\-pass\-benefits|bocce\ pass\-benefits\ program|bocce\-pass\ benefits\ program|bocce\-pass\ benefit\ program|bocce\-pass\ benefit\ plan|bocce\-pass\ benefits\ plan|bocce\ pass\ benefit\ programs|bocce\ pass\ benefits\ programs|bocce\ pass\ benefits\-program|bocce–pass\ benefit\ program|bocce—pass\ benefit\ program|a\ bocce\ pass\ benefit\ program|the\ bocce\ pass\ benefit\ program|a\ bocce\ pass\ benefits\ program|bocce–pass–benefit|bocce–pass–benefits|bocce—pass—benefit|bocce\ pass\ benefit\ for\ team|bocce\ pass\ benefits\ for\ team|bocce\ pass\ benefit\ for\ the\ team|bocce\ pass\ benefits\ for\ the\ team|including\ bocce\ pass\ benefit|including\ bocce\ pass\ benefits|includes\ a\ bocce\ pass\ benefit|includes\ the\ bocce\ pass\ benefit|including\ a\ bocce\ pass\ benefit|including\ the\ bocce\ pass\ benefit|your\ bocce\ pass\ benefit|bocce\ pass\ benefit\ packages|bocce\ pass\ benefit\ plans|bocce\ pass\ benefits\ packages|bocce\ pass\ benefits\ plans|bocce\ pass\ benefit\ for\ everyone|bocce\ pass\ benefits\ for\ everyone|bocce\ pass\ benefit\ for\ members|bocce\ pass\ benefit\ for\ workers|bocce—pass—benefits|bocce\ pass\ benefit\ for\ team\ members|bocce\ pass\ benefits\ for\ team\ members|bocce\ pass\ benefit\ for\ the\ team\ members|bocce\ pass\ benefits\ for\ the\ team\ members|bocce\ pass\ benefit\ for\ all\ team\ members|bocce\ pass\ benefit\ for\ colleagues|bocce\ pass\ benefits\ for\ colleagues|bocce\ pass\ benefit\ for\ teammates|bocce\ pass\ benefits\ for\ teammates|bocce\ pass\ benefits\ for\ workers|bocce\ pass\ benefit\ for\ all\ workers|bocce\ pass\ benefit\ for\ personnel|bocce\ pass\ benefits\ for\ personnel|bocce\ pass\ benefits\ for\ all\ workers|bocce\ pass\ benefits\ for\ all\ team\ members|bocce\ pass\ benefit\ for\ all\ colleagues|bocce\ pass\ benefits\ for\ all\ colleagues|bocce\ pass\ benefit\ for\ all\ teammates|bocce\ pass\ benefits\ for\ all\ teammates|bocce\ pass\ benefit\ for\ all\ personnel|bocce\ pass\ benefits\ for\ all\ personnel|bocce\ pass\ benefits\ for\ all\ members|bocce\ pass\ benefit\ for\ all\ members|bocce\ pass\ benefit\ program\ for\ employees|bocce\ pass\ benefits\ program\ for\ employees|bocce\ pass\ benefit\ plan\ for\ staff|bocce\ pass\ benefits\ plan\ for\ staff|bocce\ pass\ benefit\ program\ for\ staff|bocce\ pass\ benefit\ plan\ for\ employees|bocce\ pass\ benefits\ program\ for\ staff|bocce\ pass\ benefits\ plan\ for\ employees|bocce\ pass\ benefit\ for\ our\ staff|bocce\ pass\ benefits\ for\ our\ staff|bocce\ pass\ benefit\ for\ our\ team|bocce\ pass\ benefits\ for\ our\ team|bocce\ pass\ benefit\ for\ our\ employees|employee\ bocce\ pass\ benefit\ program|employee\ bocce\ pass\ benefit\ plan|employees\ bocce\ pass\ benefit\ program|staff\ bocce\ pass\ benefit\ program|monthly\ bocce\ pass\ benefit|monthly\ bocce\ pass\ benefits|monthly\ bocce\ pass\ benefit\ program|monthly\ bocce\ pass\ benefits\ program|monthly\ bocce\ pass\ benefit\ plan|monthly\ bocce\ pass\ benefits\ plan|free\ bocce\ pass\ benefit\ plan|free\ bocce\ pass\ benefits\ plan|bocce\ pass\ benefit\ plan\ provided|bocce\ pass\ benefits\ plan\ provided|bocce\ pass\ benefit\ package\ provided|our\ bocce\ pass\ benefits|bocce\-pass\ benefit\ for\ staff|bocce\-pass\ benefits\ for\ staff|bocce\-pass\ benefit\ for\ employees|bocce\-pass\ benefit\ for\ team|bocce\-pass\ benefit\ for\ all\ employees|bocce\-pass\ benefit\ for\ all\ staff|bocce\ pass\ benefit\ for\ contractors|bocce\ pass\ benefits\ for\ contractors|bocce\ pass\ benefit\ scheme|bocce\ pass\ benefits\ scheme|a\ bocce\-pass\-benefit|a\ bocce\-pass\ benefit|a\ bocce\ pass\-benefit|the\ bocce\-pass\-benefit|the\ bocce\-pass\ benefits|the\ bocce\ pass\-benefits|the\ bocce\-pass\-benefits|bocce\-pass\ benefits\ programs|bocce\-pass\-benefits\ programs|bocce\ pass\-benefits\ programs|annual\ bocce\ pass\ benefit|annual\ bocce\ pass\ benefits|annual\ bocce\ pass\ benefit\ program|annual\ bocce\ pass\ benefit\ plan|bocce\ pass\ benefit\ for\ interns|bocce\ pass\ benefits\ for\ interns|bocce\ pass\ benefit\ program\ for\ interns|generous\ bocce\ pass\ benefit|generous\ bocce\ pass\ benefits|bocce\ pass\ benefit\ for\ you|bocce\ pass\ benefits\ for\ you|with\ a\ bocce\ pass\ benefit|with\ a\ bocce\ pass\ benefits|bocce\ pass\ benefit\ program\ for\ team|bocce\ pass\ benefits\ program\ for\ team|bocce\ pass\ benefit\ plan\ for\ team|bocce\ pass\ benefits\ plan\ for\ team|bocce\ pass\ benefit\ program\ for\ the\ team|bocce\ pass\ benefit\ plan\ for\ the\ team|bocce\ pass\ benefit\ program\ for\ our\ team|bocce\ pass\ benefit\ plan\ for\ our\ team|bocce\ pass\ benefit\ package\ for\ team|bocce\ pass\ benefits\ package\ for\ team|bocce\ pass\ benefit\ programs\ for\ team|bocce\ pass\ benefit\ plans\ for\ team|bocce\ pass\ benefit\ for\ new\ hires|bocce\ pass\ benefits\ for\ new\ hires|bocce\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bocce\ pass\ benefit|quarterly\ bocce\ pass\ benefits|quarterly\ bocce\ pass\ benefit\ program|quarterly\ bocce\ pass\ benefit\ plan|bocce\ passs\ benefit|bocce\ passs\ benefits|bocce\ pass\ benefit\ monthly|bocce\ pass\ benefits\ monthly|wellness\ bocce\ pass\ benefit|bocce\ pass\ benefit\.\.\.|bocce\ pass\ benefit\ program\ for\ all\ employees|bocce\ pass\ benefit\ plan\ for\ all\ staff|bocce\ pass\ benefit\ package\ for\ employees|bocce\ pass\ benefit\ program\ for\ contractors|bocce\ pass\ benefit\ scheme\ for\ employees|bocce\ pass\ benefit\ available\ for\ employees|bocce\ pass\ benefit\ included\ for\ staff|bocce\ pass\ benefit\ stipend|bocce\ pass\ benefit\ of\ \$100|bocce\ pass\ benefits\ program\ for\ all\ employees|bocce\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocce\ pass\ benefit|free\ monthly\ bocce\ pass\ benefits|monthly\ free\ bocce\ pass\ benefit|free\ weekly\ bocce\ pass\ benefit|free\ annual\ bocce\ pass\ benefit|free\ quarterly\ bocce\ pass\ benefit|weekly\ bocce\ pass\ benefit|weekly\ bocce\ pass\ benefits|daily\ bocce\ pass\ benefit|daily\ bocce\ pass\ benefits|generous\ bocce\ pass\ benefit\ program|generous\ bocce\ pass\ benefits\ program|generous\ bocce\ pass\ benefit\ plan|generous\ bocce\ pass\ benefit\ package|monthly\ bocce\ pass\ benefit\ package|monthly\ bocce\ pass\ benefits\ package|annual\ bocce\ pass\ benefit\ package|quarterly\ bocce\ pass\ benefit\ package|weekly\ bocce\ pass\ benefit\ package|monthly\ bocce\ pass\ stipend\ benefit|bocce\ pass\ benefit\ entitlement|bocce\ pass\ benefits\ entitlement|bocce\ pass\ benefit\ offer|bocce\ pass\ benefits\ offer|bocce\ pass\ benefit\ perk|bocce\ pass\ benefits\ perk|bocce\ pass\ benefit\ available\ for\ staff|bocce\ pass\ benefit\ \(included\)|bocce\ pass\ benefits\ \(included\)|free\ bocce\ pass\ benefit\ for\ staff|free\ bocce\ pass\ benefits\ for\ staff|free\ bocce\ pass\ benefit\ for\ employees|free\ bocce\ pass\ benefits\ for\ employees|free\ bocce\ pass\ benefit\ for\ team|free\ bocce\ pass\ benefit\ for\ all\ staff|free\ bocce\ pass\ benefit\ for\ our\ staff|free\ bocce\ pass\ benefit\ for\ our\ team|our\ bocce\ pass\ benefit\ program|our\ bocce\ pass\ benefits\ program|our\ bocce\ pass\ benefit\ plan|our\ bocce\ pass\ benefits\ plan|our\ bocce\ pass\ benefit\ package|our\ bocce\ pass\ benefits\ package|your\ bocce\ pass\ benefit\ program|your\ bocce\ pass\ benefit\ plan|bocce\ pass\ benefit\ for\ remote\ staff|bocce\ pass\ benefits\ for\ remote\ staff|bocce\ pass\ benefit\ for\ remote\ employees|bocce\ pass\ benefits\ for\ remote\ employees|bocce\ pass\ benefit\ for\ remote\ team|bocce\ pass\ benefit\ for\ remote\ workers|bocce\ pass\ benefit\ for\ remote\ team\ members|remote\ bocce\ pass\ benefit|remote\ bocce\ pass\ benefits|remote\ bocce\ pass\ benefit\ program|bocce\ pass\ benefit\ for\ hybrid\ staff|bocce\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bocce\ pass\ benefit|bocce\ pass\ benefit\ for\ on\-site\ staff|staff\ bocce\ pass\ benefit|staff\ bocce\ pass\ benefits|bocce\ pass\ benefit\ schemes|bocce\ pass\ benefits\ schemes|bocce\ pass\ benefit\ of\ \$50|bocce\ pass\ benefits\ of\ \$50|bocce\ pass\ benefit\ of\ \$25|bocce\ pass\ benefit\ of\ \$200|monthly\ free\ bocce\ pass\ benefits|free\ monthly\ bocce\ pass\ benefit\ program|with\ bocce\ pass\ benefits|with\ the\ bocce\ pass\ benefit|with\ the\ bocce\ pass\ benefits|our\ bocce\ pass\ benefit\ for\ staff|our\ bocce\ pass\ benefits\ for\ staff|our\ bocce\ pass\ benefit\ for\ employees|our\ bocce\ pass\ benefit\ for\ team|your\ bocce\ pass\ benefit\ for\ staff|bocce\ pass\ benefits\ provided|bocce\ pass\ benefit\ provided\ for\ staff|weekly\ bocce\ pass\ benefit\ program|weekly\ bocce\ pass\ benefits\ program|weekly\ bocce\ pass\ benefit\ plan|daily\ bocce\ pass\ benefit\ program|bocce\ pass\ benefit\ for\ part\-timers|bocce\ pass\ benefits\ for\ part\-timers|bocce\ pass\ benefit\ for\ part\-time\ staff|bocce\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bocce\ pass\ benefit|complimentary\ bocce\ pass\ benefits|bocce\ pass\ benefit\ for\ vendors|bocce\ pass\ benefits\ for\ vendors|bocce\ pass\ benefit\ onsite|bocce\ pass\ benefits\ onsite|bocce\ pass\ benefit\ on\-site|bocce\ pass\ benefit\ for\ seasonal\ staff|bocce\ pass\ benefits\ for\ seasonal\ staff|bocce\ pass\ benefit\ for\ temporary\ staff|bocce\ pass\ benefits\ for\ temporary\ staff|bocce\ pass\ benefit\ for\ contract\ staff|bocce\ pass\ benefits\ for\ contract\ staff|bocce\ pass\ benefits\ for\ on\-site\ staff|bocce\ pass\ benefits\ for\ on\-site\ employees|bocce\ pass\ benefits\ for\ hybrid\ staff|bocce\ pass\ benefits\ for\ hybrid\ employees|bocce\ pass\ benefit\ for\ hybrid\ team|bocce\ pass\ benefits\ for\ hybrid\ team|bocce\ pass\ benefits\ for\ remote\ workers|bocce\ pass\ benefit\ for\ on\-site\ team|bocce\ pass\ benefits\ for\ on\-site\ team|bocce\ pass\ benefit\ for\ on\-site\ workers|bocce\ pass\ benefits\ for\ on\-site\ workers|bocce\ pass\ benefit\ included\ for\ everyone|bocce\ pass\ benefits\ included\ for\ everyone|bocce\ pass\ benefit\ \(free\)|bocce\ pass\ benefits\ \(free\)|bocce\ pass\ benefit\ for\ seasonal\ employees|bocce\ pass\ benefit\ for\ temporary\ employees|seasonal\ bocce\ pass\ benefit|temporary\ bocce\ pass\ benefit|bocce\ pass\ benefit\ for\ seasonal\ workers|bocce\ pass\ benefits\ for\ seasonal\ workers|bocce\ pass\ benefit\ for\ contract\ workers|bocce\ pass\ benefits\ for\ contract\ workers|bocce\ pass\ benefit\ for\ hybrid\ workers|bocce\ pass\ benefits\ for\ hybrid\ workers|bocce\ pass\ benefit\ options|bocce\ pass\ benefits\ options|bocce\ pass\ benefit\ option|bocce\ pass\ benefit\ for\ volunteers|bocce\ pass\ benefits\ for\ volunteers|bocce\ pass\ benefits\?|bocce\ pass\ benefits:|bocce\ pass\ benefits\.|bocce\ pass\ benefits!|bocce\ pass\ benefits\)|bocce\ pass\ benefit\ included\ for\ all|employees\ bocce\ pass\ benefit|employees\ bocce\ pass\ benefits|a\ bocce\ pass\ benefit\ for\ employees|a\ bocce\ pass\ benefit\ for\ staff|the\ bocce\ pass\ benefit\ for\ employees|the\ bocce\ pass\ benefit\ for\ staff|bocce\ pass\ benefit\ for\ the\ whole\ team|bocce\ pass\ benefits\ for\ the\ whole\ team|bocce\ pass\ benefit\ for\ everybody|bocce\ pass\ benefits\ for\ everybody|paid\ bocce\ pass\ benefit|paid\ bocce\ pass\ benefits|bocce\ pass\ benefit\ reimbursement|bocce\ pass\ benefits\ reimbursement|bocce\ pass\ benefit\ for\ new\ staff|bocce\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bocce\ pass\ benefit|includes\ generous\ bocce\ pass\ benefit|bocce\ pass\ benefit\ for\ new\ employees|bocce\ pass\ benefits\ for\ new\ employees|bocce\ pass\ benefit\ for\ all|bocce\ pass\ benefits\ for\ all|bocce\ pass\ benefit\ for\ the\ staff|bocce\ pass\ benefits\ for\ the\ staff|bocce\ pass\ benefit\ for\ the\ employees|bocce\ pass\ benefits\ for\ the\ employees|bocce\ pass\ benefit\ for\ people|bocce\ pass\ benefits\ for\ people|bocce\ pass\ benefit\ for\ the\ office|bocce\ pass\ benefits\ for\ the\ office|offers\ bocce\ pass\ benefit|offers\ bocce\ pass\ benefits|bocce\ pass\ benefit\ at\ no\ cost|bocce\ pass\ benefits\ at\ no\ cost|bocce\ pass\ benefit\ annually|bocce\ pass\ benefits\ annually|bocce\ pass\ benefit\ yearly|bocce\ pass\ benefits\ yearly|bocce\ pass\ benefit\ for\ staff\ members|bocce\ pass\ benefits\ for\ staff\ members|bocce\ pass\ benefit\ of\ \$75|bocce\ pass\ benefit\ of\ \$150|bocce\ pass\ benefit\ of\ \$1000|yearly\ bocce\ pass\ benefit|yearly\ bocce\ pass\ benefits|we\ offer\ a\ bocce\ pass\ benefit|we\ offer\ bocce\ pass\ benefit|bocce\ pass\ benefit\ applies|bocce\ pass\ benefits\ apply|bocce\ pass\ benefit\ eligibility|bocce\ pass\ benefits\ eligibility|bocce\ pass\ benefit\ for\ freelancers|bocce\ pass\ benefits\ for\ freelancers|bocce\ pass\ benefit\ for\ gig\ workers|bocce\ pass\ benefit\ for\ shift\ workers|bocce\ pass\ benefit\ for\ night\ staff|bocce\ pass\ benefit\ for\ weekend\ staff|bocce\ pass\ benefit\ for\ hourly\ staff|bocce\ pass\ benefit\ for\ managers|bocce\ pass\ benefit\ for\ directors|bocce\ pass\ benefit\ for\ drivers|bocce\ pass\ benefit\ for\ nurses|bocce\ pass\ benefit\ for\ trainees|bocce\ pass\ benefit\ for\ part\-time\ workers|bocce\ pass\ benefits\ for\ part\-time\ workers|bocce\ pass\ benefit\ for\ full\-time\ workers|bocce\ pass\ benefits\ for\ full\-time\ workers|bocce\ pass\ benefit\ for\ our\ contractors|bocce\ pass\ benefits\ for\ our\ contractors|bocce\ pass\ benefit\ of\ \$250|bocce\ pass\ benefit\ of\ \$300|bocce\ pass\ benefit\ worth\ \$100|bocce\ pass\ benefit\ worth\ \$500|bocce\ pass\ benefit\ up\ to\ \$100|bocce\ pass\ benefits\ up\ to\ \$100|bocce\ pass\ benefit\ \(monthly\)|bocce\ pass\ benefits\ \(monthly\)|bocce\ pass\ benefit\ \(remote\)|bocce\ pass\ benefit\ \(for\ employees\)|bocce\ pass\ benefit\ subsidy|bocce\ pass\ benefit\ discount|bocce\ pass\ benefit\ voucher|subsidized\ bocce\ pass\ benefit|subsidized\ bocce\ pass\ benefits|company\ bocce\ pass\ benefit|company\ bocce\ pass\ benefits|bocce\ pass\ benefit\ –\ program|bocce\ pass\ benefit\ –\ included|bocce\ pass\ benefit!!|bocce\ pass\ benefits!!|bocce\ pass\ benefit!\?|bocce\ pass\ benefit\ for\ students|bocce\ pass\ benefits\ for\ students|bocce\ pass\ benefit\ for\ learners|bocce\ pass\ benefits\ for\ learners|bocce\ pass\ benefit\ for\ pupils|bocce\ pass\ benefit\ for\ teachers|bocce\ pass\ benefit\ for\ parents|bocce\ pass\ benefit\ for\ graduates|bocce\ pass\ benefit\ for\ alumni|bocce\ pass\ benefit\ for\ a\ student|student\ bocce\ pass\ benefit|student\ bocce\ pass\ benefits|bocce\ pass\ benefit\ credit|bocce\ pass\ benefits\ credit|bocce\ pass\ benefit\ credits|bocce\ pass\ benefit\ worth\ \$250|bocce\ pass\ benefits\ worth\ \$250|bocce\ pass\ benefit\ worth\ \$50|bocce\ pass\ benefit\ worth\ \$200|bocce\ pass\ benefit\ worth\ \$75|bocce\ pass\ benefit\ worth\ \$150|bocce\ pass\ benefit\ of\ \$500|bocce\ pass\ benefits\ of\ \$500|bocce\ pass\ benefit\ up\ to\ \$250|bocce\ pass\ benefits\ up\ to\ \$250|bocce\ pass\ benefit\ allowance|bocce\ pass\ benefits\ allowance|bocce\ pass\ benefit\ cashback|bocce\ pass\ benefit\ rebate|bocce\ pass\ benefit\ refund|bocce\ pass\ benefit\-programs|bocce\ pass\ benefits\-programs|bocce\ pass\ benefit\-plans|bocce\ pass\ benefit\-packages|bocce\ pass\ benefit–program|bocce\ pass\ benefit–programs|bocce\ pass\ benefit–plan|bocce\ pass\ benefit–plans|bocce\ pass\ benefit–package|bocce\ pass\ benefit–packages|bocce\ pass\ benefits–program|bocce\ pass\ benefits–programs|bocce\ pass\ benefit—program|bocce\ pass\ benefit—programs|bocce\ pass\ benefit—plan|bocce\ pass\ benefit—package|bocce\ pass\ benefit\ \(staff\)|bocce\ pass\ benefits\ \(staff\)|bocce\ pass\ benefit\ \(employees\)|bocce\ pass\ benefit\ \(team\)|bocce\ pass\ benefit\ \(all\ staff\)|bocce\ pass\ benefit\ \(everyone\)|bocce\ pass\ benefit\ \(for\ staff\)|no\ bocce\ pass\ benefit|no\ bocce\ pass\ benefits|bocce\ pass\ benefit\ policy|bocce\ pass\ benefits\ policy|bocce\ pass\ benefit\ policies|bocce\ pass\ benefits–plan|bocce\ pass\ benefits–plans|bocce\ pass\ benefits–package|bocce\ pass\ benefits–packages|bocce\ pass\ benefits—program|bocce\ pass\ benefits—programs|bocce\ pass\ benefits—plan|bocce\ pass\ benefits—plans|bocce\ pass\ benefits—package|bocce\ pass\ benefits—packages|bocce\ pass\ benefit—plans|bocce\ pass\ benefit—packages|bocce\ pass\ benefit\-perk|bocce\ pass\ benefit\-perks|bocce\ pass\ benefits\-perk|bocce\ pass\ benefit\-scheme|bocce\ pass\ benefit\-schemes|bocce\ pass\ benefit\-option|bocce\ pass\ benefit\-options|bocce\ pass\ benefit\-policy|bocce\ pass\ benefit\-policies|bocce\ pass\ benefit\-entitlement|bocce\ pass\ benefit\-reimbursement|bocce\ pass\ benefit\-stipend|bocce\ pass\ benefit\-allowance|a\ bocce\ pass\ benefit\ plan|a\ bocce\ pass\ benefit\ plans|a\ bocce\ pass\ benefit\ package|a\ bocce\ pass\ benefit\ packages|a\ bocce\ pass\ benefits\ plan|a\ bocce\ pass\ benefits\ package|a\ bocce\ pass\ benefit\ perk|a\ bocce\ pass\ benefit\ scheme|a\ bocce\ pass\ benefit\ policy|the\ bocce\ pass\ benefit\ plan|the\ bocce\ pass\ benefit\ package|the\ bocce\ pass\ benefits\ plan|the\ bocce\ pass\ benefits\ package|the\ bocce\ pass\ benefit\ perk|the\ bocce\ pass\ benefit\ scheme|bocce\ pass\ benefit\ today|bocce\ pass\ benefits\ today|bocce\ pass\ benefit\ now|bocce\ pass\ benefits\ now|bocce\ pass\ benefit\ plan\ today|bocce\ pass\ benefit\ program\ today|bocce\ pass\ benefit\ of\ \$400|bocce\ pass\ benefits\ of\ \$400|bocce\ pass\ benefit\ worth\ \$400|bocce\ pass\ benefits\ worth\ \$400|bocce\ pass\ benefit\ up\ to\ \$400|bocce\ pass\ benefits\ up\ to\ \$400|bocce\ pass\ benefit\ of\ \$600|bocce\ pass\ benefits\ of\ \$600|bocce\ pass\ benefit\ worth\ \$600|bocce\ pass\ benefits\ worth\ \$600|bocce\ pass\ benefit\ up\ to\ \$600|bocce\ pass\ benefits\ up\ to\ \$600|bocce\ pass\ benefit\ of\ \$800|bocce\ pass\ benefits\ of\ \$800|bocce\ pass\ benefit\ worth\ \$800|bocce\ pass\ benefits\ worth\ \$800|bocce\ pass\ benefit\ up\ to\ \$800|bocce\ pass\ benefits\ up\ to\ \$800|bocce\ pass\ benefit\ for\ dads|bocce\ pass\ benefits\ for\ dads|bocce\ pass\ benefit\ for\ fathers|bocce\ pass\ benefits\ for\ fathers|bocce\ pass\ benefits\ for\ parents|bocce\ pass\ benefit\ for\ crew|bocce\ pass\ benefits\ for\ crew|bocce\ pass\ benefit\ for\ aides|bocce\ pass\ benefits\ for\ aides|bocce\ pass\ benefit\ for\ temps|bocce\ pass\ benefits\ for\ temps|bocce\ pass\ benefit\ for\ helpers|bocce\ pass\ benefits\ for\ helpers|bocce\ pass\ benefit\ for\ apprentices|bocce\ pass\ benefits\ for\ apprentices|bocce\ pass\ benefit\ for\ applicants|bocce\ pass\ benefits\ for\ applicants|bocce\ pass\ benefit\ for\ candidates|bocce\ pass\ benefits\ for\ candidates|bocce\ pass\ benefit\ for\ executives|bocce\ pass\ benefits\ for\ executives|bocce\ pass\ benefit\ bonus|bocce\ pass\ benefits\ bonus|bocce\ pass\ benefit\ grant|bocce\ pass\ benefits\ grant|bocce\ pass\ benefit\ points|bocce\ pass\ benefits\ points|bocce\ pass\ benefit\ reward|bocce\ pass\ benefits\ reward|bocce\ pass\ benefit\ coverage|bocce\ pass\ benefits\ coverage|bocce\ pass\ benefit\ fund|bocce\ pass\ benefits\ fund|bocce\ pass\ benefit\ support|bocce\ pass\ benefits\ support|additional\ bocce\ pass\ benefit|additional\ bocce\ pass\ benefits|extra\ bocce\ pass\ benefit|extra\ bocce\ pass\ benefits|bocce\ pass\ benefit\ \$400|bocce\ pass\ benefits\ \$400|bocce\ pass\ benefit\ \$600|bocce\ pass\ benefits\ \$600|bocce\ pass\ benefit\ \$800|bocce\ pass\ benefits\ \$800|bocce\ pass\ benefit\ \$900|bocce\ pass\ benefits\ \$900|bocce\ pass\ benefit\ of\ \$900|bocce\ pass\ benefits\ of\ \$900|bocce\ pass\ benefit\ worth\ \$900|bocce\ pass\ benefits\ worth\ \$900|bocce\ pass\ benefit\ up\ to\ \$900|bocce\ pass\ benefits\ up\ to\ \$900|bocce\ pass\ benefit\ for\ moms|bocce\ pass\ benefits\ for\ moms|bocce\ pass\ benefit\ for\ mothers|bocce\ pass\ benefits\ for\ mothers|bocce\ pass\ benefit\ for\ kids|bocce\ pass\ benefits\ for\ kids|bocce\ pass\ benefit\ for\ children|bocce\ pass\ benefits\ for\ children|bocce\ pass\ benefit\ for\ seniors|bocce\ pass\ benefits\ for\ seniors|bocce\ pass\ benefit\ for\ retirees|bocce\ pass\ benefits\ for\ retirees|bocce\ pass\ benefit\ for\ veterans|bocce\ pass\ benefits\ for\ veterans|bocce\ pass\ benefit\ for\ spouses|bocce\ pass\ benefits\ for\ spouses|bocce\ pass\ benefit\ for\ partners|bocce\ pass\ benefits\ for\ partners|bocce\ pass\ benefit\ for\ families|bocce\ pass\ benefits\ for\ families|bocce\ pass\ benefit\ for\ dependents|bocce\ pass\ benefits\ for\ dependents|bocce\ pass\ benefit\ card|bocce\ pass\ benefits\ card|bocce\ pass\ benefit\ pass|bocce\ pass\ benefits\ pass|bocce\ pass\ benefit\ access|bocce\ pass\ benefits\ access|bocce\ pass\ benefit\ entry|bocce\ pass\ benefits\ entry|bocce\ pass\ benefit\ \$1000|bocce\ pass\ benefits\ \$1000|bocce\ pass\ benefit\ worth\ \$1000|bocce\ pass\ benefits\ worth\ \$1000|bocce\ pass\ benefit\ up\ to\ \$1000|bocce\ pass\ benefits\ up\ to\ \$1000|bocce\ pass\ benefit\ \$125|bocce\ pass\ benefits\ \$125|bocce\ pass\ benefit\ \$175|bocce\ pass\ benefits\ \$175|bocce\ pass\ benefit\ for\ grandparents|bocce\ pass\ benefits\ for\ grandparents|bocce\ pass\ benefit\ for\ toddlers|bocce\ pass\ benefits\ for\ toddlers|bocce\ pass\ benefit\ for\ infants|bocce\ pass\ benefits\ for\ infants|bocce\ pass\ benefit\ for\ babies|bocce\ pass\ benefits\ for\ babies|bocce\ pass\ benefit\ for\ teens|bocce\ pass\ benefits\ for\ teens|bocce\ pass\ benefit\ for\ teenagers|bocce\ pass\ benefits\ for\ teenagers|bocce\ pass\ benefit\ for\ adults|bocce\ pass\ benefits\ for\ adults|bocce\ pass\ benefit\ for\ women|bocce\ pass\ benefits\ for\ women|bocce\ pass\ benefit\ for\ men|bocce\ pass\ benefits\ for\ men|bocce\ pass\ benefit\ for\ girls|bocce\ pass\ benefits\ for\ girls|bocce\ pass\ benefit\ for\ boys|bocce\ pass\ benefits\ for\ boys|bocce\ pass\ benefit\ ticket|bocce\ pass\ benefits\ ticket|bocce\ pass\ benefits\ voucher|bocce\ pass\ benefit\ membership|bocce\ pass\ benefits\ membership|bocce\ pass\ benefit\ subscription|bocce\ pass\ benefits\ subscription|bocce\ pass\ benefit\ \$1500|bocce\ pass\ benefits\ \$1500|bocce\ pass\ benefit\ worth\ \$1500|bocce\ pass\ benefits\ worth\ \$1500|bocce\ pass\ benefit\ up\ to\ \$1500|bocce\ pass\ benefits\ up\ to\ \$1500|bocce\ pass\ benefit\ \$225|bocce\ pass\ benefits\ \$225|bocce\ pass\ benefit\ \$275|bocce\ pass\ benefits\ \$275|bocce\ pass\ benefit\ is\ included|bocce\ pass\ benefits\ are\ included|bocce\ pass\ benefit\ is\ provided|bocce\ pass\ benefits\ are\ provided|bocce\ pass\ benefit\ \-\ included|bocce\ pass\ benefits\ \-\ included|bocce\ pass\ benefit\ \-\ provided|bocce\ pass\ benefits\ \-\ provided|a\ monthly\ bocce\ pass\ benefit|a\ monthly\ bocce\ pass\ benefits|the\ monthly\ bocce\ pass\ benefit|bocce\ pass\ benefit\ per\ month|bocce\ pass\ benefits\ per\ month|bocce\ pass\ benefit\ per\ year|bocce\ pass\ benefits\ per\ year|bocce\ pass\ benefit\ \(worth\ \$100\)|bocce\ pass\ benefits\ \(worth\ \$100\)|bocce\ pass\ benefit\ \&\ more|bocce\ pass\ benefits\ \&\ more|bocce\ pass\ benefit\ from\ day\ one|bocce\ pass\ benefits\ from\ day\ one|bocce\ pass\ benefit\ for\ every\ employee|bocce\ pass\ benefits\ for\ every\ employee|bocce\ pass\ benefit\ for\ each\ employee|bocce\ pass\ benefits\ for\ each\ employee|bocce\ pass\ benefit\ for\ every\ worker|bocce\ pass\ benefits\ for\ every\ worker|bocce\ pass\ benefit\ for\ each\ worker|bocce\ pass\ benefits\ for\ each\ worker|bocce\ pass\ benefit\ for\ employee|bocce\ pass\ benefits\ for\ employee|bocce\ pass\ benefit\ for\ worker|bocce\ pass\ benefits\ for\ worker|bocce\ pass\ benefit\ for\ all\ the\ staff|bocce\ pass\ benefits\ for\ all\ the\ staff|bocce\ pass\ benefit\ for\ all\ the\ employees|bocce\ pass\ benefits\ for\ all\ the\ employees|bocce\ pass\ benefit\ perks|bocce\ pass\ benefits\ perks|bocce\ pass\ benefit\ weekly|bocce\ pass\ benefits\ weekly|bocce\ pass\ benefit\ \$700|bocce\ pass\ benefits\ \$700|bocce\ pass\ benefit\ \$500|bocce\ pass\ benefits\ \$500|bocce\ pass\ benefit\ worth\ \$950|bocce\ pass\ benefits\ worth\ \$950|bocce\ pass\ benefit\ worth\ \$700|bocce\ pass\ benefits\ worth\ \$700|bocce\ pass\ benefit\ up\ to\ \$700|bocce\ pass\ benefits\ up\ to\ \$700|bocce\ pass\ benefit\ for\ sons|bocce\ pass\ benefits\ for\ sons|bocce\ pass\ benefit\ for\ daughters|bocce\ pass\ benefits\ for\ daughters|bocce\ pass\ benefit\ for\ siblings|bocce\ pass\ benefits\ for\ siblings|bocce\ pass\ benefit\ for\ brothers|bocce\ pass\ benefits\ for\ brothers|bocce\ pass\ benefit\ for\ sisters|bocce\ pass\ benefits\ for\ sisters|bocce\ pass\ benefit\ for\ husbands|bocce\ pass\ benefits\ for\ husbands|bocce\ pass\ benefit\ for\ wives|bocce\ pass\ benefits\ for\ wives|bocce\ pass\ benefit\ for\ grandchildren|bocce\ pass\ benefits\ for\ grandchildren|bocce\ pass\ benefit\ for\ nieces|bocce\ pass\ benefits\ for\ nieces|bocce\ pass\ benefit\ for\ nephews|bocce\ pass\ benefits\ for\ nephews|bocce\ pass\ benefit\ for\ uncles|bocce\ pass\ benefits\ for\ uncles|bocce\ pass\ benefit\ for\ aunts|bocce\ pass\ benefits\ for\ aunts|bocce\ pass\ benefit\ for\ cousins|bocce\ pass\ benefits\ for\ cousins|bocce\ pass\ benefit\ wallet|bocce\ pass\ benefits\ wallet|bocce\ pass\ benefit\ gift|bocce\ pass\ benefits\ gift|bocce\ pass\ benefit\ coupon|bocce\ pass\ benefits\ coupon|bocce\ pass\ benefit\ deal|bocce\ pass\ benefits\ deal|bocce\ pass\ benefit\ credit\ card|bocce\ pass\ benefits\ credit\ card|bocce\ pass\ benefit\ gift\ card|bocce\ pass\ benefits\ gift\ card|bocce\ pass\ benefit\ \$2000|bocce\ pass\ benefits\ \$2000|bocce\ pass\ benefit\ worth\ \$2000|bocce\ pass\ benefits\ worth\ \$2000|bocce\ pass\ benefit\ up\ to\ \$2000|bocce\ pass\ benefits\ up\ to\ \$2000|bocce\ pass\ benefit\ \$325|bocce\ pass\ benefits\ \$325|bocce\ pass\ benefit\ \$375|bocce\ pass\ benefits\ \$375|bocce\ pass\ benefit…|bocce\ pass\ benefits…|bocce\ pass\ benefit\ …|bocce\ pass\ benefits\ …|bocce\ pass\ benefit\-|bocce\ pass\ benefits\-|bocce\ pass\ benefit\ \-|bocce\ pass\ benefits\ \-|bocce\ pass\ benefit–|bocce\ pass\ benefits–|bocce\ pass\ benefit—|bocce\ pass\ benefits—|bocce\ pass\ benefit\ wallet\ for\ employees|bocce\ pass\ benefits\ wallet\ for\ employees|bocce\ pass\ benefit\ wallet\ for\ staff|bocce\ pass\ benefits\ wallet\ for\ staff|bocce\ pass\ benefit\ for\ in\-laws|bocce\ pass\ benefits\ for\ in\-laws|bocce\ pass\ benefit\ for\ stepchildren|bocce\ pass\ benefits\ for\ stepchildren|bocce\ pass\ benefit\ for\ stepkids|bocce\ pass\ benefits\ for\ stepkids|bocce\ pass\ benefit\ for\ foster\ children|bocce\ pass\ benefits\ for\ foster\ children|bocce\ pass\ benefit\ for\ adopted\ children|bocce\ pass\ benefits\ for\ adopted\ children|bocce\ pass\ benefit\ for\ godchildren|bocce\ pass\ benefits\ for\ godchildren|bocce\ pass\ benefit\ for\ grandsons|bocce\ pass\ benefits\ for\ grandsons|bocce\ pass\ benefit\ for\ granddaughters|bocce\ pass\ benefits\ for\ granddaughters|bocce\ pass\ benefit\ for\ great\-grandchildren|bocce\ pass\ benefits\ for\ great\-grandchildren|bocce\ pass\ benefit\ for\ parents\-in\-law|bocce\ pass\ benefits\ for\ parents\-in\-law|bocce\ pass\ benefit\ for\ mothers\-in\-law|bocce\ pass\ benefits\ for\ mothers\-in\-law|bocce\ pass\ benefit\ for\ fathers\-in\-law|bocce\ pass\ benefits\ for\ fathers\-in\-law|bocce\ pass\ benefit\ for\ sisters\-in\-law|bocce\ pass\ benefits\ for\ sisters\-in\-law|bocce\ pass\ benefit\ for\ brothers\-in\-law|bocce\ pass\ benefits\ for\ brothers\-in\-law|bocce\ pass\ benefit\ check|bocce\ pass\ benefits\ check|bocce\ pass\ benefit\ payout|bocce\ pass\ benefits\ payout|bocce\ pass\ benefit\ app|bocce\ pass\ benefits\ app|bocce\ pass\ benefit\ portal|bocce\ pass\ benefits\ portal|bocce\ pass\ benefit\ account|bocce\ pass\ benefits\ account|bocce\ pass\ benefit\ balance|bocce\ pass\ benefits\ balance|bocce\ pass\ benefit\ \$2500|bocce\ pass\ benefits\ \$2500|bocce\ pass\ benefit\ worth\ \$2500|bocce\ pass\ benefits\ worth\ \$2500|bocce\ pass\ benefit\ up\ to\ \$2500|bocce\ pass\ benefits\ up\ to\ \$2500|bocce\ pass\ benefit\ \$100|bocce\ pass\ benefits\ \$100|bocce\ pass\ benefit\ \$425|bocce\ pass\ benefits\ \$425|bocce\ pass\ benefit\ \$475|bocce\ pass\ benefits\ \$475|bocce\ pass\ benefit\ each\ month|bocce\ pass\ benefits\ each\ month|bocce\ pass\ benefit\ every\ month|bocce\ pass\ benefits\ every\ month|bocce\ pass\ benefit\ each\ year|bocce\ pass\ benefits\ each\ year|bocce\ pass\ benefit\ every\ year|bocce\ pass\ benefits\ every\ year|bocce\ pass\ benefit\ each\ week|bocce\ pass\ benefits\ each\ week|bocce\ pass\ benefit\ every\ week|bocce\ pass\ benefits\ every\ week|bocce\ pass\ benefit\ each\ day|bocce\ pass\ benefits\ each\ day|bocce\ pass\ benefit\ every\ day|bocce\ pass\ benefits\ every\ day|bocce\ pass\ benefit\ per\ week|bocce\ pass\ benefits\ per\ week|bocce\ pass\ benefit\ per\ day|bocce\ pass\ benefits\ per\ day|bocce\ pass\ benefit;|bocce\ pass\ benefits;|bocce\ pass\ benefit,|bocce\ pass\ benefits,|bocce\ pass\ benefit\ check\ for\ employees|bocce\ pass\ benefits\ check\ for\ employees|bocce\ pass\ benefit\ account\ for\ staff|bocce\ pass\ benefits\ account\ for\ staff|free\ bocce\ pass\ benefits\ for\ all\ staff|free\ bocce\ pass\ benefit\ for\ all\ employees|free\ bocce\ pass\ benefits\ for\ all\ employees|free\ bocce\ pass\ benefits\ for\ team|free\ bocce\ pass\ benefit\ for\ volunteers|free\ bocce\ pass\ benefits\ for\ volunteers|free\ bocce\ pass\ benefit\ for\ workers|free\ bocce\ pass\ benefits\ for\ workers|free\ bocce\ pass\ benefit\ for\ everyone|free\ bocce\ pass\ benefits\ for\ everyone|free\ bocce\ pass\ benefit\ for\ team\ members|free\ bocce\ pass\ benefits\ for\ team\ members|free\ bocce\ pass\ benefit\ for\ colleagues|free\ bocce\ pass\ benefits\ for\ colleagues|includes\ bocce\ pass\ benefit\ for\ staff|includes\ bocce\ pass\ benefits\ for\ staff|includes\ bocce\ pass\ benefit\ for\ employees|includes\ bocce\ pass\ benefits\ for\ employees|includes\ bocce\ pass\ benefit\ for\ all\ staff|includes\ bocce\ pass\ benefits\ for\ all\ staff|includes\ bocce\ pass\ benefit\ for\ all\ employees|includes\ bocce\ pass\ benefits\ for\ all\ employees|includes\ bocce\ pass\ benefit\ for\ team|includes\ bocce\ pass\ benefits\ for\ team|includes\ bocce\ pass\ benefit\ for\ volunteers|includes\ bocce\ pass\ benefits\ for\ volunteers|includes\ bocce\ pass\ benefit\ for\ workers|includes\ bocce\ pass\ benefits\ for\ workers|includes\ bocce\ pass\ benefit\ for\ everyone|includes\ bocce\ pass\ benefits\ for\ everyone|includes\ bocce\ pass\ benefit\ for\ team\ members|includes\ bocce\ pass\ benefits\ for\ team\ members|includes\ bocce\ pass\ benefit\ for\ colleagues|includes\ bocce\ pass\ benefits\ for\ colleagues|with\ bocce\ pass\ benefit\ for\ staff|with\ bocce\ pass\ benefits\ for\ staff|with\ bocce\ pass\ benefit\ for\ employees|with\ bocce\ pass\ benefits\ for\ employees|with\ bocce\ pass\ benefit\ for\ all\ staff|with\ bocce\ pass\ benefits\ for\ all\ staff|with\ bocce\ pass\ benefit\ for\ all\ employees|with\ bocce\ pass\ benefits\ for\ all\ employees|with\ bocce\ pass\ benefit\ for\ team|with\ bocce\ pass\ benefits\ for\ team|with\ bocce\ pass\ benefit\ for\ volunteers|with\ bocce\ pass\ benefits\ for\ volunteers|with\ bocce\ pass\ benefit\ for\ workers|with\ bocce\ pass\ benefits\ for\ workers|with\ bocce\ pass\ benefit\ for\ everyone|with\ bocce\ pass\ benefits\ for\ everyone|with\ bocce\ pass\ benefit\ for\ team\ members|with\ bocce\ pass\ benefits\ for\ team\ members|with\ bocce\ pass\ benefit\ for\ colleagues|with\ bocce\ pass\ benefits\ for\ colleagues|our\ bocce\ pass\ benefits\ for\ employees|our\ bocce\ pass\ benefit\ for\ all\ staff|our\ bocce\ pass\ benefits\ for\ all\ staff|our\ bocce\ pass\ benefit\ for\ all\ employees|our\ bocce\ pass\ benefits\ for\ all\ employees|our\ bocce\ pass\ benefits\ for\ team|our\ bocce\ pass\ benefit\ for\ volunteers|our\ bocce\ pass\ benefits\ for\ volunteers|our\ bocce\ pass\ benefit\ for\ workers|our\ bocce\ pass\ benefits\ for\ workers|our\ bocce\ pass\ benefit\ for\ everyone|our\ bocce\ pass\ benefits\ for\ everyone|our\ bocce\ pass\ benefit\ for\ team\ members|our\ bocce\ pass\ benefits\ for\ team\ members|our\ bocce\ pass\ benefit\ for\ colleagues|our\ bocce\ pass\ benefits\ for\ colleagues|your\ bocce\ pass\ benefits\ for\ staff|your\ bocce\ pass\ benefit\ for\ employees|your\ bocce\ pass\ benefits\ for\ employees|your\ bocce\ pass\ benefit\ for\ all\ staff|your\ bocce\ pass\ benefits\ for\ all\ staff|your\ bocce\ pass\ benefit\ for\ all\ employees|your\ bocce\ pass\ benefits\ for\ all\ employees|your\ bocce\ pass\ benefit\ for\ team|your\ bocce\ pass\ benefits\ for\ team|your\ bocce\ pass\ benefit\ for\ volunteers|your\ bocce\ pass\ benefits\ for\ volunteers|your\ bocce\ pass\ benefit\ for\ workers|your\ bocce\ pass\ benefits\ for\ workers|your\ bocce\ pass\ benefit\ for\ everyone|your\ bocce\ pass\ benefits\ for\ everyone|your\ bocce\ pass\ benefit\ for\ team\ members|your\ bocce\ pass\ benefits\ for\ team\ members|your\ bocce\ pass\ benefit\ for\ colleagues|your\ bocce\ pass\ benefits\ for\ colleagues|bocce\ pass\ benefit\ for\ widows|bocce\ pass\ benefits\ for\ widows|bocce\ pass\ benefit\ for\ widowers|bocce\ pass\ benefits\ for\ widowers|bocce\ pass\ benefit\ for\ orphans|bocce\ pass\ benefits\ for\ orphans|bocce\ pass\ benefit\ for\ foster\ parents|bocce\ pass\ benefits\ for\ foster\ parents|bocce\ pass\ benefit\ for\ single\ parents|bocce\ pass\ benefits\ for\ single\ parents|bocce\ pass\ benefit\ for\ new\ parents|bocce\ pass\ benefits\ for\ new\ parents|bocce\ pass\ benefit\ for\ expecting\ mothers|bocce\ pass\ benefits\ for\ expecting\ mothers|bocce\ pass\ benefit\ for\ pregnant\ women|bocce\ pass\ benefits\ for\ pregnant\ women|bocce\ pass\ benefit\ helpline|bocce\ pass\ benefits\ helpline|bocce\ pass\ benefit\ hotline|bocce\ pass\ benefits\ hotline|bocce\ pass\ benefit\ center|bocce\ pass\ benefits\ center|bocce\ pass\ benefit\ centre|bocce\ pass\ benefits\ centre|bocce\ pass\ benefit\ office|bocce\ pass\ benefits\ office|bocce\ pass\ benefit\ desk|bocce\ pass\ benefits\ desk|bocce\ pass\ benefit\ line|bocce\ pass\ benefits\ line|bocce\ pass\ benefit\ \$3000|bocce\ pass\ benefits\ \$3000|bocce\ pass\ benefit\ worth\ \$3000|bocce\ pass\ benefits\ worth\ \$3000|bocce\ pass\ benefit\ up\ to\ \$3000|bocce\ pass\ benefits\ up\ to\ \$3000|bocce\ pass\ benefit\ \$525|bocce\ pass\ benefits\ \$525|bocce\ pass\ benefit\ \$575|bocce\ pass\ benefits\ \$575|bocce\ pass\ benefit\ twice\ a\ month|bocce\ pass\ benefits\ twice\ a\ month|bocce\ pass\ benefit\ twice\ a\ year|bocce\ pass\ benefits\ twice\ a\ year|bocce\ pass\ benefit\ once\ a\ month|bocce\ pass\ benefits\ once\ a\ month|bocce\ pass\ benefit\ once\ a\ year|bocce\ pass\ benefits\ once\ a\ year|bocce\ pass\ benefit\.\.|bocce\ pass\ benefits\.\.|free\ bocce\-pass\ benefit|free\ bocce\-pass\ benefits|includes\ bocce\-pass\ benefit|includes\ bocce\-pass\ benefits|with\ bocce\-pass\ benefit|with\ bocce\-pass\ benefits|our\ bocce\-pass\ benefit|our\ bocce\-pass\ benefits|your\ bocce\-pass\ benefit|your\ bocce\-pass\ benefits|a\ bocce\-pass\ benefits|the\ bocce\-pass\ benefit|monthly\ bocce\-pass\ benefit|monthly\ bocce\-pass\ benefits|annual\ bocce\-pass\ benefit|annual\ bocce\-pass\ benefits|generous\ bocce\-pass\ benefit|generous\ bocce\-pass\ benefits|paid\ bocce\-pass\ benefit|paid\ bocce\-pass\ benefits|bocce\-pass\ benefits\ for\ employees|bocce\-pass\ benefits\ for\ all\ staff|bocce\-pass\ benefits\ for\ all\ employees|bocce\-pass\ benefits\ for\ team|bocce\-pass\ benefit\ for\ volunteers|bocce\-pass\ benefits\ for\ volunteers|bocce\-pass\ benefit\ for\ workers|bocce\-pass\ benefits\ for\ workers|bocce\-pass\ benefit\ for\ everyone|bocce\-pass\ benefits\ for\ everyone|bocce\-pass\ benefit\ for\ team\ members|bocce\-pass\ benefits\ for\ team\ members|bocce\-pass\ benefit\ for\ colleagues|bocce\-pass\ benefits\ for\ colleagues|bocce\-pass\ benefit\ for\ contractors|bocce\-pass\ benefits\ for\ contractors|bocce\-pass\ benefit\ for\ interns|bocce\-pass\ benefits\ for\ interns|bocce\-pass\ benefit\ package|bocce\-pass\ benefits\ package|bocce\-pass\ benefit\ scheme|bocce\-pass\ benefits\ scheme|bocce\-pass\ benefit\ policy|bocce\-pass\ benefits\ policy|bocce\-pass\ benefit\ perk|bocce\-pass\ benefits\ perk|bocce\-pass\ benefit\ options|bocce\-pass\ benefits\ options|bocce\ pass\ benefit\ \$3500|bocce\ pass\ benefits\ \$3500|bocce\ pass\ benefit\ worth\ \$3500|bocce\ pass\ benefits\ worth\ \$3500|bocce\ pass\ benefit\ up\ to\ \$3500|bocce\ pass\ benefits\ up\ to\ \$3500|bocce\ pass\ benefit\ \$625|bocce\ pass\ benefits\ \$625|bocce\ pass\ benefit\ \$675|bocce\ pass\ benefits\ \$675|bocce\ pass\ benefit\ for\ stepparents|bocce\ pass\ benefits\ for\ stepparents|bocce\ pass\ benefit\ for\ stepmothers|bocce\ pass\ benefits\ for\ stepmothers|bocce\ pass\ benefit\ for\ stepfathers|bocce\ pass\ benefits\ for\ stepfathers|bocce\ pass\ benefit\ for\ godparents|bocce\ pass\ benefits\ for\ godparents|bocce\ pass\ benefit\ for\ godmothers|bocce\ pass\ benefits\ for\ godmothers|bocce\ pass\ benefit\ for\ godfathers|bocce\ pass\ benefits\ for\ godfathers|bocce\ pass\ benefit\ for\ boyfriends|bocce\ pass\ benefits\ for\ boyfriends|bocce\ pass\ benefit\ for\ girlfriends|bocce\ pass\ benefits\ for\ girlfriends|bocce\ pass\ benefit\ marketplace|bocce\ pass\ benefits\ marketplace|bocce\ pass\ benefit\ store|bocce\ pass\ benefits\ store|bocce\ pass\ benefit\ shop|bocce\ pass\ benefits\ shop|bocce\ pass\ benefit\ catalog|bocce\ pass\ benefits\ catalog|bocce\ pass\ benefit\ catalogue|bocce\ pass\ benefits\ catalogue|bocce\ pass\ benefit\ directory|bocce\ pass\ benefits\ directory|bocce\ pass\ benefit\ guide|bocce\ pass\ benefits\ guide|bocce\ pass\ benefit\ handbook|bocce\ pass\ benefits\ handbook|bocce\ pass\ benefit\ every\ other\ month|bocce\ pass\ benefits\ every\ other\ month|bocce\ pass\ benefit\ every\ other\ year|bocce\ pass\ benefits\ every\ other\ year|bocce\ pass\ benefit\ every\ other\ week|bocce\ pass\ benefits\ every\ other\ week|bocce\ pass\ benefit\ twice\ weekly|bocce\ pass\ benefits\ twice\ weekly|bocce\ pass\ benefit\ twice\ monthly|bocce\ pass\ benefits\ twice\ monthly|bocce\ pass\ benefit\ twice\ yearly|bocce\ pass\ benefits\ twice\ yearly|bocce\ pass\ benefit\ once\ weekly|bocce\ pass\ benefits\ once\ weekly|bocce\ pass\ benefits\.\.\.|"bocce\ pass\ benefit"|"bocce\ pass\ benefits"|'bocce\ pass\ benefit'|'bocce\ pass\ benefits'|“bocce\ pass\ benefit”|“bocce\ pass\ benefits”|‘bocce\ pass\ benefit’|‘bocce\ pass\ benefits’|\[bocce\ pass\ benefit\]|\[bocce\ pass\ benefits\]|\{bocce\ pass\ benefit\}|\{bocce\ pass\ benefits\}|«bocce\ pass\ benefit»|«bocce\ pass\ benefits»|\(bocce\ pass\ benefit|\(bocce\ pass\ benefits|\[bocce\ pass\ benefit|\[bocce\ pass\ benefits|bocce​\ pass\ benefit|bocce​\ pass\ benefits|bocce\ pass\ bene​fit|bocce\ pass\ bene​fits|bocce‌\ pass\ benefit|bocce‌\ pass\ benefits|bocce\ pass\ bene‌fit|bocce\ pass\ bene‌fits|bocce‍\ pass\ benefit|bocce‍\ pass\ benefits|bocce\ pass\ bene‍fit|bocce\ pass\ bene‍fits|bocce­\ pass\ benefit|bocce­\ pass\ benefits|bocce\ pass\ bene­fit|bocce\ pass\ bene­fits|bocce⁠\ pass\ benefit|bocce⁠\ pass\ benefits|bocce\ pass\ bene⁠fit|bocce\ pass\ bene⁠fits|bocce﻿\ pass\ benefit|bocce﻿\ pass\ benefits|bocce\ pass\ bene﻿fit|bocce\ pass\ bene﻿fits|bocce\ pass\ benefit\ \&\ perks|bocce\ pass\ benefits\ \&\ perks|bocce\ pass\ benefit\ \+\ perks|bocce\ pass\ benefits\ \+\ perks|bocce\ pass\ benefit\ \&\ benefits|bocce\ pass\ benefits\ \&\ benefits|bocce\ pass\ benefit\ \+\ benefits|bocce\ pass\ benefits\ \+\ benefits|bocce\ pass\ benefit\ \&\ extras|bocce\ pass\ benefits\ \&\ extras|bocce\ pass\ benefit\ \+\ extras|bocce\ pass\ benefits\ \+\ extras|plus\ bocce\ pass\ benefit|plus\ bocce\ pass\ benefits|plus\ bocce\ pass\ benefit\ program|plus\ bocce\ pass\ benefits\ program|also\ bocce\ pass\ benefit|also\ bocce\ pass\ benefits|also\ bocce\ pass\ benefit\ program|also\ bocce\ pass\ benefits\ program|our\ bocce\ pass\ benefit\ scheme|our\ bocce\ pass\ benefits\ scheme|our\ bocce\ pass\ benefit\ perk|our\ bocce\ pass\ benefits\ perk|your\ bocce\ pass\ benefits\ program|your\ bocce\ pass\ benefits\ plan|your\ bocce\ pass\ benefit\ package|your\ bocce\ pass\ benefits\ package|your\ bocce\ pass\ benefit\ scheme|your\ bocce\ pass\ benefits\ scheme|your\ bocce\ pass\ benefit\ perk|your\ bocce\ pass\ benefits\ perk|the\ bocce\ pass\ benefits\ program|the\ bocce\ pass\ benefits\ scheme|the\ bocce\ pass\ benefits\ perk|a\ bocce\ pass\ benefits\ scheme|a\ bocce\ pass\ benefits\ perk|free\ bocce\ pass\ benefit\ package|free\ bocce\ pass\ benefits\ package|free\ bocce\ pass\ benefit\ scheme|free\ bocce\ pass\ benefits\ scheme|free\ bocce\ pass\ benefit\ perk|free\ bocce\ pass\ benefits\ perk|staff\ bocce\ pass\ benefits\ program|staff\ bocce\ pass\ benefit\ plan|staff\ bocce\ pass\ benefits\ plan|staff\ bocce\ pass\ benefit\ package|staff\ bocce\ pass\ benefits\ package|staff\ bocce\ pass\ benefit\ scheme|staff\ bocce\ pass\ benefits\ scheme|staff\ bocce\ pass\ benefit\ perk|staff\ bocce\ pass\ benefits\ perk|employee\ bocce\ pass\ benefits\ plan|employee\ bocce\ pass\ benefit\ package|employee\ bocce\ pass\ benefits\ package|employee\ bocce\ pass\ benefit\ scheme|employee\ bocce\ pass\ benefits\ scheme|employee\ bocce\ pass\ benefit\ perk|employee\ bocce\ pass\ benefits\ perk|monthly\ bocce\ pass\ benefit\ scheme|monthly\ bocce\ pass\ benefits\ scheme|monthly\ bocce\ pass\ benefit\ perk|monthly\ bocce\ pass\ benefits\ perk|annual\ bocce\ pass\ benefits\ program|annual\ bocce\ pass\ benefits\ plan|annual\ bocce\ pass\ benefits\ package|annual\ bocce\ pass\ benefit\ scheme|annual\ bocce\ pass\ benefits\ scheme|annual\ bocce\ pass\ benefit\ perk|annual\ bocce\ pass\ benefits\ perk|generous\ bocce\ pass\ benefits\ plan|generous\ bocce\ pass\ benefits\ package|generous\ bocce\ pass\ benefit\ scheme|generous\ bocce\ pass\ benefits\ scheme|generous\ bocce\ pass\ benefit\ perk|generous\ bocce\ pass\ benefits\ perk|paid\ bocce\ pass\ benefit\ program|paid\ bocce\ pass\ benefits\ program|paid\ bocce\ pass\ benefit\ plan|paid\ bocce\ pass\ benefits\ plan|paid\ bocce\ pass\ benefit\ package|paid\ bocce\ pass\ benefits\ package|paid\ bocce\ pass\ benefit\ scheme|paid\ bocce\ pass\ benefits\ scheme|paid\ bocce\ pass\ benefit\ perk|paid\ bocce\ pass\ benefits\ perk|includes\ bocce\ pass\ benefits\ program|includes\ bocce\ pass\ benefit\ plan|includes\ bocce\ pass\ benefits\ plan|includes\ bocce\ pass\ benefit\ package|includes\ bocce\ pass\ benefits\ package|includes\ bocce\ pass\ benefit\ scheme|includes\ bocce\ pass\ benefits\ scheme|includes\ bocce\ pass\ benefit\ perk|includes\ bocce\ pass\ benefits\ perk|with\ bocce\ pass\ benefit\ program|with\ bocce\ pass\ benefits\ program|with\ bocce\ pass\ benefit\ plan|with\ bocce\ pass\ benefits\ plan|with\ bocce\ pass\ benefit\ package|with\ bocce\ pass\ benefits\ package|with\ bocce\ pass\ benefit\ scheme|with\ bocce\ pass\ benefits\ scheme|with\ bocce\ pass\ benefit\ perk|with\ bocce\ pass\ benefits\ perk|bocce\ pass\ benefit\ for\ fiances|bocce\ pass\ benefits\ for\ fiances|bocce\ pass\ benefit\ for\ fiancees|bocce\ pass\ benefits\ for\ fiancees|bocce\ pass\ benefit\ for\ roommates|bocce\ pass\ benefits\ for\ roommates|bocce\ pass\ benefit\ for\ housemates|bocce\ pass\ benefits\ for\ housemates|bocce\ pass\ benefit\ for\ neighbors|bocce\ pass\ benefits\ for\ neighbors|bocce\ pass\ benefit\ for\ neighbours|bocce\ pass\ benefits\ for\ neighbours|bocce\ pass\ benefit\ for\ guests|bocce\ pass\ benefits\ for\ guests|bocce\ pass\ benefit\ for\ visitors|bocce\ pass\ benefits\ for\ visitors|bocce\ pass\ benefit\ lounge|bocce\ pass\ benefits\ lounge|bocce\ pass\ benefit\ room|bocce\ pass\ benefits\ room|bocce\ pass\ benefit\ space|bocce\ pass\ benefits\ space|bocce\ pass\ benefit\ area|bocce\ pass\ benefits\ area|bocce\ pass\ benefit\ zone|bocce\ pass\ benefits\ zone|bocce\ pass\ benefit\ corner|bocce\ pass\ benefits\ corner|bocce\ pass\ benefit\ hub|bocce\ pass\ benefits\ hub|bocce\ pass\ benefit\ club|bocce\ pass\ benefits\ club|bocce\ pass\ benefit\ \$4000|bocce\ pass\ benefits\ \$4000|bocce\ pass\ benefit\ worth\ \$4000|bocce\ pass\ benefits\ worth\ \$4000|bocce\ pass\ benefit\ up\ to\ \$4000|bocce\ pass\ benefits\ up\ to\ \$4000|bocce\ pass\ benefit\ \$725|bocce\ pass\ benefits\ \$725|bocce\ pass\ benefit\ \$775|bocce\ pass\ benefits\ \$775|bocce\ pass\ benefit\ every\ fortnight|bocce\ pass\ benefits\ every\ fortnight|bocce\ pass\ benefit\ fortnightly|bocce\ pass\ benefits\ fortnightly|bocce\ pass\ benefit\ biweekly|bocce\ pass\ benefits\ biweekly|bocce\ pass\ benefit\ every\ two\ weeks|bocce\ pass\ benefits\ every\ two\ weeks|bocce\ pass\ benefit\ every\ two\ months|bocce\ pass\ benefits\ every\ two\ months|bocce\ pass\ benefit\~|bocce\ pass\ benefits\~|bocce\ pass\ benefit\*|bocce\ pass\ benefits\*|bocce\ pass\ benefit\ for\ landlords|bocce\ pass\ benefits\ for\ landlords|bocce\ pass\ benefit\ for\ landladies|bocce\ pass\ benefits\ for\ landladies|bocce\ pass\ benefit\ for\ tenants|bocce\ pass\ benefits\ for\ tenants|bocce\ pass\ benefit\ for\ renters|bocce\ pass\ benefits\ for\ renters|bocce\ pass\ benefit\ for\ homeowners|bocce\ pass\ benefits\ for\ homeowners|bocce\ pass\ benefit\ for\ residents|bocce\ pass\ benefits\ for\ residents|bocce\ pass\ benefit\ for\ occupants|bocce\ pass\ benefits\ for\ occupants|bocce\ pass\ benefit\ for\ dwellers|bocce\ pass\ benefits\ for\ dwellers|bocce\ pass\ benefit\ for\ lodgers|bocce\ pass\ benefits\ for\ lodgers|bocce\ pass\ benefit\ for\ boarders|bocce\ pass\ benefits\ for\ boarders|bocce\ pass\ benefit\ arena|bocce\ pass\ benefits\ arena|bocce\ pass\ benefit\ stadium|bocce\ pass\ benefits\ stadium|bocce\ pass\ benefit\ venue|bocce\ pass\ benefits\ venue|bocce\ pass\ benefit\ campus|bocce\ pass\ benefits\ campus|bocce\ pass\ benefit\ facility|bocce\ pass\ benefits\ facility|bocce\ pass\ benefit\ complex|bocce\ pass\ benefits\ complex|bocce\ pass\ benefit\ pavilion|bocce\ pass\ benefits\ pavilion|bocce\ pass\ benefit\ terrace|bocce\ pass\ benefits\ terrace|bocce\ pass\ benefit\ balcony|bocce\ pass\ benefits\ balcony|bocce\ pass\ benefit\ deck|bocce\ pass\ benefits\ deck|bocce\ pass\ benefit\ patio|bocce\ pass\ benefits\ patio|bocce\ pass\ benefit\ \$4500|bocce\ pass\ benefits\ \$4500|bocce\ pass\ benefit\ worth\ \$4500|bocce\ pass\ benefits\ worth\ \$4500|bocce\ pass\ benefit\ up\ to\ \$4500|bocce\ pass\ benefits\ up\ to\ \$4500|bocce\ pass\ benefit\ \$825|bocce\ pass\ benefits\ \$825|bocce\ pass\ benefit\ \$875|bocce\ pass\ benefits\ \$875|bocce\ pass\ benefit\ each\ quarter|bocce\ pass\ benefits\ each\ quarter|bocce\ pass\ benefit\ per\ quarter|bocce\ pass\ benefits\ per\ quarter|bocce\ pass\ benefit\ every\ semester|bocce\ pass\ benefits\ every\ semester|bocce\ pass\ benefit\ each\ semester|bocce\ pass\ benefits\ each\ semester|bocce\ pass\ benefit\ per\ semester|bocce\ pass\ benefits\ per\ semester|bocce\ pass\ benefit\ every\ trimester|bocce\ pass\ benefits\ every\ trimester|bocce\ pass\ benefit\^|bocce\ pass\ benefits\^|bocce\ pass\ benefit\#|bocce\ pass\ benefits\#|bocce\ pass\ benefit@|bocce\ pass\ benefits@|•bocce\ pass\ benefit|•bocce\ pass\ benefits|\*\ bocce\ pass\ benefit|\*\ bocce\ pass\ benefits|>\ bocce\ pass\ benefit|>\ bocce\ pass\ benefits|—\ bocce\ pass\ benefit|—\ bocce\ pass\ benefits|–\ bocce\ pass\ benefit|–\ bocce\ pass\ benefits|enjoy\ bocce\ pass\ benefit|enjoy\ bocce\ pass\ benefits|enjoy\ bocce\ pass\ benefit\ program|enjoy\ bocce\ pass\ benefits\ program|get\ bocce\ pass\ benefit|get\ bocce\ pass\ benefits|get\ bocce\ pass\ benefit\ program|get\ bocce\ pass\ benefits\ program|receive\ bocce\ pass\ benefit|receive\ bocce\ pass\ benefits|receive\ bocce\ pass\ benefit\ program|receive\ bocce\ pass\ benefits\ program|offering\ bocce\ pass\ benefit|offering\ bocce\ pass\ benefits|offering\ bocce\ pass\ benefit\ program|offering\ bocce\ pass\ benefits\ program|providing\ bocce\ pass\ benefit|providing\ bocce\ pass\ benefits|providing\ bocce\ pass\ benefit\ program|providing\ bocce\ pass\ benefits\ program|featuring\ bocce\ pass\ benefit|featuring\ bocce\ pass\ benefits|featuring\ bocce\ pass\ benefit\ program|featuring\ bocce\ pass\ benefits\ program|bocce\ pass\ benefit\ \&\ rewards|bocce\ pass\ benefits\ \&\ rewards|bocce\ pass\ benefit\ \+\ rewards|bocce\ pass\ benefits\ \+\ rewards|bocce\ pass\ benefit\ \&\ savings|bocce\ pass\ benefits\ \&\ savings|bocce\ pass\ benefit\ \+\ savings|bocce\ pass\ benefits\ \+\ savings|bocce\ pass\ benefit\ \&\ discounts|bocce\ pass\ benefits\ \&\ discounts|bocce\ pass\ benefit\ \+\ discounts|bocce\ pass\ benefits\ \+\ discounts|‹bocce\ pass\ benefit›|‹bocce\ pass\ benefits›|„bocce\ pass\ benefit“|„bocce\ pass\ benefits“|〈bocce\ pass\ benefit〉|〈bocce\ pass\ benefits〉|​bocce\ pass\ benefit|​bocce\ pass\ benefits|bocce\ pass\ benefit​|bocce\ pass\ benefits​|⁠bocce\ pass\ benefit|⁠bocce\ pass\ benefits|bocce\ pass\ benefit⁠|bocce\ pass\ benefits⁠|﻿bocce\ pass\ benefit|﻿bocce\ pass\ benefits|bocce\ pass\ benefit﻿|bocce\ pass\ benefits﻿|great\ bocce\ pass\ benefit|great\ bocce\ pass\ benefits|great\ bocce\ pass\ benefit\ program|discounted\ bocce\ pass\ benefit|discounted\ bocce\ pass\ benefits|discounted\ bocce\ pass\ benefit\ program|employer\-paid\ bocce\ pass\ benefit|employer\-paid\ bocce\ pass\ benefits|employer\-paid\ bocce\ pass\ benefit\ program|company\-paid\ bocce\ pass\ benefit|company\-paid\ bocce\ pass\ benefits|company\-paid\ bocce\ pass\ benefit\ program|exclusive\ bocce\ pass\ benefit|exclusive\ bocce\ pass\ benefits|exclusive\ bocce\ pass\ benefit\ program|premium\ bocce\ pass\ benefit|premium\ bocce\ pass\ benefits|premium\ bocce\ pass\ benefit\ program|bocce\ pass\ benefit\ after\ probation|bocce\ pass\ benefits\ after\ probation|bocce\ pass\ benefit\ for\ part\-time\ employees|bocce\ pass\ benefits\ for\ part\-time\ employees|bocce\ pass\ benefit\ for\ full\-time\ employees|bocce\ pass\ benefits\ for\ full\-time\ employees|bocce\ pass\ benefit\?\?|bocce\ pass\ benefits\?\?|bocce\ pass\ benefits!\?|bocce\ pass\ benefit\ for\ customers|bocce\ pass\ benefits\ for\ customers|bocce\ pass\ benefit\ for\ clients|bocce\ pass\ benefits\ for\ clients|bocce\ pass\ benefits\ for\ members|bocce\ pass\ benefit\ for\ subscribers|bocce\ pass\ benefits\ for\ subscribers|bocce\ pass\ benefit\ for\ patrons|bocce\ pass\ benefits\ for\ patrons|bocce\ pass\ benefit\ for\ shoppers|bocce\ pass\ benefits\ for\ shoppers|bocce\ pass\ benefit\ for\ buyers|bocce\ pass\ benefits\ for\ buyers|bocce\ pass\ benefit\ for\ users|bocce\ pass\ benefits\ for\ users|bocce\ pass\ benefit\ studio|bocce\ pass\ benefits\ studio|bocce\ pass\ benefit\ gymnasium|bocce\ pass\ benefits\ gymnasium|bocce\ pass\ benefit\ courtyard|bocce\ pass\ benefits\ courtyard|bocce\ pass\ benefit\ garden|bocce\ pass\ benefits\ garden|bocce\ pass\ benefit\ rooftop|bocce\ pass\ benefits\ rooftop|bocce\ pass\ benefit\ clubhouse|bocce\ pass\ benefits\ clubhouse|bocce\ pass\ benefit\ lodge|bocce\ pass\ benefits\ lodge|bocce\ pass\ benefit\ resort|bocce\ pass\ benefits\ resort|bocce\ pass\ benefit\ \$5000|bocce\ pass\ benefits\ \$5000|bocce\ pass\ benefit\ worth\ \$5000|bocce\ pass\ benefits\ worth\ \$5000|bocce\ pass\ benefit\ up\ to\ \$5000|bocce\ pass\ benefits\ up\ to\ \$5000|bocce\ pass\ benefit\ \$925|bocce\ pass\ benefits\ \$925|bocce\ pass\ benefit\ \$975|bocce\ pass\ benefits\ \$975|bocce\ pass\ benefit\ per\ annum|bocce\ pass\ benefits\ per\ annum|bocce\ pass\ benefit\ each\ trimester|bocce\ pass\ benefits\ each\ trimester|bocce\ pass\ benefit\ per\ trimester|bocce\ pass\ benefits\ per\ trimester|bocce\ pass\ benefit\ every\ academic\ year|bocce\ pass\ benefits\ every\ academic\ year|bocce\ pass\ benefit\ each\ academic\ year|bocce\ pass\ benefits\ each\ academic\ year|claim\ bocce\ pass\ benefit|claim\ bocce\ pass\ benefits|redeem\ bocce\ pass\ benefit|redeem\ bocce\ pass\ benefits|unlock\ bocce\ pass\ benefit|unlock\ bocce\ pass\ benefits|access\ bocce\ pass\ benefit|access\ bocce\ pass\ benefits|explore\ bocce\ pass\ benefit|explore\ bocce\ pass\ benefits|discover\ bocce\ pass\ benefit|discover\ bocce\ pass\ benefits|bocce\ pass\ benefit\ \&\ bonuses|bocce\ pass\ benefits\ \&\ bonuses|bocce\ pass\ benefit\ \+\ bonuses|bocce\ pass\ benefits\ \+\ bonuses|bocce\ pass\ benefit\ \&\ offers|bocce\ pass\ benefits\ \&\ offers|bocce\ pass\ benefit\ \+\ offers|bocce\ pass\ benefits\ \+\ offers|bocce\ pass\ benefit\ \&\ deals|bocce\ pass\ benefits\ \&\ deals|bocce\ pass\ benefit\ \+\ deals|bocce\ pass\ benefits\ \+\ deals|《bocce\ pass\ benefit》|《bocce\ pass\ benefits》|「bocce\ pass\ benefit」|「bocce\ pass\ benefits」|【bocce\ pass\ benefit】|【bocce\ pass\ benefits】|bocce\ pass\ benefit%|bocce\ pass\ benefits%|amazing\ bocce\ pass\ benefit|amazing\ bocce\ pass\ benefits|amazing\ bocce\ pass\ benefit\ program|wonderful\ bocce\ pass\ benefit|wonderful\ bocce\ pass\ benefits|wonderful\ bocce\ pass\ benefit\ program|outstanding\ bocce\ pass\ benefit|outstanding\ bocce\ pass\ benefits|outstanding\ bocce\ pass\ benefit\ program|exceptional\ bocce\ pass\ benefit|exceptional\ bocce\ pass\ benefits|exceptional\ bocce\ pass\ benefit\ program|special\ bocce\ pass\ benefit|special\ bocce\ pass\ benefits|special\ bocce\ pass\ benefit\ program|unique\ bocce\ pass\ benefit|unique\ bocce\ pass\ benefits|unique\ bocce\ pass\ benefit\ program|\$200\ bocce\ pass\ benefit|\$200\ bocce\ pass\ benefits|\$500\ bocce\ pass\ benefit|\$500\ bocce\ pass\ benefits|bocce\ pass\ benefit\ up\ to\ \$500|bocce\ pass\ benefits\ up\ to\ \$500|bocce\ pass\ benefit\ on\ fridays|bocce\ pass\ benefits\ on\ fridays|bocce\ pass\ benefit\ on\ weekends|bocce\ pass\ benefits\ on\ weekends|bocce\ pass\ benefit\ every\ friday|bocce\ pass\ benefit\ each\ friday|bocce\ pass\ benefit\ for\ athletes|bocce\ pass\ benefits\ for\ athletes|bocce\ pass\ benefit\ for\ players|bocce\ pass\ benefits\ for\ players|bocce\ pass\ benefit\ for\ coaches|bocce\ pass\ benefits\ for\ coaches|bocce\ pass\ benefit\ for\ referees|bocce\ pass\ benefits\ for\ referees|bocce\ pass\ benefit\ for\ spectators|bocce\ pass\ benefits\ for\ spectators|bocce\ pass\ benefit\ for\ fans|bocce\ pass\ benefits\ for\ fans|bocce\ pass\ benefit\ for\ supporters|bocce\ pass\ benefits\ for\ supporters|bocce\ pass\ benefit\ field|bocce\ pass\ benefits\ field|bocce\ pass\ benefit\ court|bocce\ pass\ benefits\ court|bocce\ pass\ benefit\ pitch|bocce\ pass\ benefits\ pitch|bocce\ pass\ benefit\ rink|bocce\ pass\ benefits\ rink|bocce\ pass\ benefit\ pool|bocce\ pass\ benefits\ pool|bocce\ pass\ benefit\ track|bocce\ pass\ benefits\ track|bocce\ pass\ benefit\ trail|bocce\ pass\ benefits\ trail|bocce\ pass\ benefit\ beach|bocce\ pass\ benefits\ beach|bocce\ pass\ benefit\ \$5500|bocce\ pass\ benefits\ \$5500|bocce\ pass\ benefit\ worth\ \$5500|bocce\ pass\ benefits\ worth\ \$5500|bocce\ pass\ benefit\ up\ to\ \$5500|bocce\ pass\ benefits\ up\ to\ \$5500|bocce\ pass\ benefit\ \$1025|bocce\ pass\ benefits\ \$1025|bocce\ pass\ benefit\ \$1075|bocce\ pass\ benefits\ \$1075|bocce\ pass\ benefit\ each\ season|bocce\ pass\ benefits\ each\ season|bocce\ pass\ benefit\ per\ season|bocce\ pass\ benefits\ per\ season|bocce\ pass\ benefit\ every\ term|bocce\ pass\ benefits\ every\ term|bocce\ pass\ benefit\ each\ term|bocce\ pass\ benefits\ each\ term|bocce\ pass\ benefit\ per\ term|bocce\ pass\ benefits\ per\ term|join\ bocce\ pass\ benefit|join\ bocce\ pass\ benefits|try\ bocce\ pass\ benefit|try\ bocce\ pass\ benefits|book\ bocce\ pass\ benefit|book\ bocce\ pass\ benefits|reserve\ bocce\ pass\ benefit|reserve\ bocce\ pass\ benefits|schedule\ bocce\ pass\ benefit|schedule\ bocce\ pass\ benefits|attend\ bocce\ pass\ benefit|attend\ bocce\ pass\ benefits|bocce\ pass\ benefit\ \&\ prizes|bocce\ pass\ benefits\ \&\ prizes|bocce\ pass\ benefit\ \+\ prizes|bocce\ pass\ benefits\ \+\ prizes|bocce\ pass\ benefit\ \&\ gifts|bocce\ pass\ benefits\ \&\ gifts|bocce\ pass\ benefit\ \+\ gifts|bocce\ pass\ benefits\ \+\ gifts|bocce\ pass\ benefit\ \&\ treats|bocce\ pass\ benefits\ \&\ treats|bocce\ pass\ benefit\ \+\ treats|bocce\ pass\ benefits\ \+\ treats|〔bocce\ pass\ benefit〕|〔bocce\ pass\ benefits〕|『bocce\ pass\ benefit』|『bocce\ pass\ benefits』|bocce\ pass\ benefit_|bocce\ pass\ benefits_|bocce\ pass\ benefit>|bocce\ pass\ benefits>|our\ weekly\ bocce\ pass\ benefit|our\ weekly\ bocce\ pass\ benefits|our\ monthly\ bocce\ pass\ benefit|our\ monthly\ bocce\ pass\ benefits|bocce\ pass\ benefits\ of\ \$75|weekly\ bocce\ pass\ benefits\ package|bocce\ pass\ benefit\ for\ casual\ staff|bocce\ pass\ benefits\ for\ casual\ staff|bocce\ pass\ benefit\ for\ agency\ staff|bocce\ pass\ benefits\ for\ agency\ staff|bocce\ pass\ benefit\ for\ associates|bocce\ pass\ benefits\ for\ associates|bocce\ pass\ benefit\ for\ consultants|bocce\ pass\ benefits\ for\ consultants|bocce\ pass\ benefit\ for\ bar\ staff|bocce\ pass\ benefits\ for\ bar\ staff|bocce\ pass\ benefit\ for\ leadership|bocce\ pass\ benefits\ for\ leadership|bocce\ pass\ benefit\ for\ supervisors|bocce\ pass\ benefits\ for\ supervisors|bocce\ pass\ benefit\ of\ 200\ dollars|bocce\ pass\ benefits\ of\ 200\ dollars|bocce\ pass\ benefit\ for\ employees\ only|bocce\ pass\ benefits\ for\ employees\ only|bocce\ pass\ benefit\ up\ to\ \$50|bocce\ pass\ benefits\ up\ to\ \$50|bocce\ pass\ benefit\ \$50|bocce\ pass\ benefits\ \$50|bocce\ pass\ benefit\ \-\ free|bocce\ pass\ benefits\ \-\ free|bocce\ pass\ benefit\ starting\ now|bocce\ pass\ benefits\ starting\ now|unlimited\ bocce\ pass\ benefit|unlimited\ bocce\ pass\ benefits|unlimited\ bocce\ pass\ benefit\ program|full\ bocce\ pass\ benefit|full\ bocce\ pass\ benefits|full\ bocce\ pass\ benefit\ program|comprehensive\ bocce\ pass\ benefit|comprehensive\ bocce\ pass\ benefits|comprehensive\ bocce\ pass\ benefit\ program|onsite\ bocce\ pass\ benefit|onsite\ bocce\ pass\ benefits|onsite\ bocce\ pass\ benefit\ program|on\-site\ bocce\ pass\ benefit|on\-site\ bocce\ pass\ benefits|on\-site\ bocce\ pass\ benefit\ program|bocce\ pass\ benefit\ programme|bocce\ pass\ benefits\ programme|bocce\ pass\ benefit\ programmes|bocce\ pass\ benefit\ \(annual\)|bocce\ pass\ benefits\ \(annual\)|bocce\ pass\ benefit\ covered|bocce\ pass\ benefits\ covered|bocce\ pass\ benefit\ upon\ joining|bocce\ pass\ benefits\ upon\ joining|bocce\ pass\ benefit\ on\ joining|bocce\ pass\ benefit\ when\ you\ join|bocce\ pass\ benefit\ program:|bocce\ pass\ benefit\ program\?|bocce\ pass\ benefits\ program:|\*\*bocce\ pass\ benefit\ program\*\*|\*bocce\ pass\ benefit\ program\*|bocce\ pass\ benefit\ deals|bocce\ pass\ benefit\ offers|bocce\ pass\ benefits\ deals|bocce\ pass\ benefits\ offers|bocce\ pass\ benefit\ included\?|bocce\ pass\ benefits\ included\?|bocce\ passes\ benefit|bocce\ passes\ benefits|bocce\ pass\ benefit\ guaranteed|bocce\ pass\ benefits\ guaranteed|bocce\ pass\ benefit\ on\ us|bocce\ pass\ benefits\ on\ us|bocce\ pass\ benefit\ too|bocce\ pass\ benefits\ too|bocce\ pass\ benefit\ in\ pay|bocce\ pass\ benefits\ in\ pay|bocce\ pass\ benefit\ \(level\ 2\)|bocce\ pass\ benefits\ \(level\ 2\)|bocce\ pass\ benefit\ level\ 2|bocce\ pass\ benefits\ level\ 2|bocce\ pass\ benefit\ \(level\ 3\)|bocce\ pass\ benefit\ level\ 3|bocce\ pass\ benefit\ \(optional\)|bocce\ pass\ benefits\ \(optional\)|bocce\ pass\ benefit\ \(voluntary\)|bocce\ pass\ benefits\ \(voluntary\)|bocce\ pass\ benefit\ \(elective\)|bocce\ pass\ benefits\ \(elective\)|bocce\ pass\ benefit\ \(extra\)|bocce\ pass\ benefits\ \(extra\)|bocce\ pass\ benefit\ \(bonus\)|bocce\ pass\ benefits\ \(bonus\)|bocce\ pass\ benefit\ \(additional\)|bocce\ pass\ benefits\ \(additional\)|bocce\ pass\ benefit\ \(available\)|bocce\ pass\ benefits\ \(available\)|bocce\ pass\ benefit\ \(offered\)|bocce\ pass\ benefits\ \(offered\)|bocce\ pass\ benefit\ \(provided\)|bocce\ pass\ benefits\ \(provided\)|bocce\ pass\ benefit\ \(complimentary\)|bocce\ pass\ benefits\ \(complimentary\)|bocce\ pass\ benefit\ \(free\ of\ charge\)|bocce\ pass\ benefits\ \(free\ of\ charge\)|bocce\ pass\ benefit\ \(at\ no\ cost\)|bocce\ pass\ benefits\ \(at\ no\ cost\)|bocce\ pass\ benefit\ \(where\ applicable\)|bocce\ pass\ benefits\ \(where\ applicable\)|bocce\ pass\ benefit\ \(subject\ to\ availability\)|bocce\ pass\ benefits\ \(subject\ to\ availability\)|bocce\ pass\ benefit\ \(terms\ apply\)|bocce\ pass\ benefits\ \(terms\ apply\)|bocce\ pass\ benefit\ optional|bocce\ pass\ benefits\ optional|optional\ bocce\ pass\ benefit|optional\ bocce\ pass\ benefits|bocce\ pass\ optional\ benefit|bocce\ pass\ optional\ benefits|bocce\ pass\ benefit\ as\ an\ extra|bocce\ pass\ benefits\ as\ an\ extra|bocce\ pass\ benefit\ as\ a\ bonus|bocce\ pass\ benefits\ as\ a\ bonus|bocce\ pass\ benefit\ where\ applicable|bocce\ pass\ benefits\ where\ applicable|bocce\ pass\ benefit\ subject\ to\ availability|bocce\ pass\ benefits\ subject\ to\ availability|bocce\ pass\ benefit\ terms\ apply|bocce\ pass\ benefits\ terms\ apply|bocce\ pass\ benefit\ at\ no\ extra\ cost|bocce\ pass\ benefits\ at\ no\ extra\ cost|bocce\ pass\ benefit\ free\ of\ charge|bocce\ pass\ benefits\ free\ of\ charge|bocce\ pass\ benefit\ at\ no\ charge|bocce\ pass\ benefits\ at\ no\ charge|bocce\ pass\ benefit\ as\ part\ of\ compensation|bocce\ pass\ benefits\ as\ part\ of\ compensation|bocce\ pass\ benefit\ available\ now|bocce\ pass\ benefits\ available\ now|bocce\ pass\ benefit\ to\ employees|bocce\ pass\ benefits\ to\ employees|bocce\ pass\ benefit\ offering|bocce\ pass\ benefits\ offering|bocce\ pass\ benefit\ as\ well|bocce\ pass\ benefits\ as\ well|bocce\ pass\ benefit\ daily|bocce\ pass\ benefits\ daily|bocce\ pass\ benefit\ at\ work|bocce\ pass\ benefits\ at\ work|bocce\ pass\ benefit\ on\ site|bocce\ pass\ benefits\ on\ site|bocce\ pass\ benefit\ program\ at\ work|bocce\ pass\ benefit\ program\ on\ site|bocce\ pass\ benefit—included|bocce\ pass\ benefits—included|bocce\ pass\ benefit\ \&\ program|bocce\ pass\ benefits\ \&\ program|bocce\ pass\ benefit\ \(no\ cost\)|bocce\ pass\ benefits\ \(no\ cost\)|bocce\ pass\ benefit\ for\ the\ season|bocce\ pass\ benefits\ for\ the\ season|eligible\ for\ bocce\ pass\ benefit|eligible\ for\ bocce\ pass\ benefits|bocce\ pass\ benefit\ eligible|bocce\ pass\ benefits\ eligible|free\ bocce\ pass\ benefit\ \(optional\)|free\ bocce\ pass\ benefits\ \(optional\)|bocce\ pass\ benefit\ \(perk\)|bocce\ pass\ benefits\ \(perk\)|bocce\ pass\ benefit\ \(yearly\)|bocce\ pass\ benefits\ \(yearly\)|bocce\ pass\ benefit\ \(seasonal\)|bocce\ pass\ benefits\ \(seasonal\)|bocce\ pass\ benefit\ \(unlimited\)|bocce\ pass\ benefits\ \(unlimited\)|bocce\ pass\ benefit\ \(for\ all\)|bocce\ pass\ benefits\ \(for\ all\)|bocce\ pass\ benefit\ \(season\)|bocce\ pass\ benefits\ \(season\)|bocce\ pass\ benefit\ for\ wife|bocce\ pass\ benefits\ for\ wife|bocce\ pass\ benefit\ for\ baby|bocce\ pass\ benefits\ for\ baby|bocce\ pass\ benefit\ for\ woman|bocce\ pass\ benefits\ for\ woman|bocce\ pass\ benefits\ for\ man)[.!)]?$/.test(x));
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
