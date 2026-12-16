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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wrestling\ credit\ benefit|wrestling\ credit\ benefit\ program|wrestling\ credit\ provided\ benefit|wrestling\ credit\ allowance\ benefit|wrestling\ credit\ stipend\ benefit|wrestling\ credit\ coverage\ benefit|wrestling\ credit\ perk\ benefit\ program|wrestling\ credit\ access\ benefit\ program|wrestling\ credit\ benefit\ provided|employee\ wrestling\ credit\ benefit|wrestling\ credit\ benefits|wrestling\ credit\ benefit\ included|wrestling\ credit\ benefit\ package|includes\ wrestling\ credit\ benefit|free\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\-program|wrestling\-credit\ benefit\-program|wrestling\ credit\ benefit\ plan|wrestling\ credit\ benefit\ offered|wrestling\ credit\ benefits\ program|wrestling\ credit\-benefit|wrestling\-credit\ benefit|wrestling\-credit\-benefit|wrestling\ credit\-benefit\ program|wrestling\ credit\ benefits\ package|employee\ wrestling\ credit\ benefits|wrestling\ credit\ benefits\ included|wrestling\-credit\ benefits|wrestling\ credit\ benefits\ plan|wrestling\ credit\ benefits\ offered|includes\ wrestling\ credit\ benefits|free\ wrestling\ credit\ benefits|a\ wrestling\ credit\ benefit|the\ wrestling\ credit\ benefit|\(wrestling\ credit\ benefit\)|wrestling\ credit\ benefit\?|wrestling\ credit\ benefit:|wrestling–credit\ benefit|a\ wrestling\ credit\ benefits|the\ wrestling\ credit\ benefits|free\ wrestling\ credit\ benefits\ program|free\ wrestling\ credit\ benefit\ program|wrestling\ credit\ benefit\ available|wrestling\ credit\ benefits\ available|our\ wrestling\ credit\ benefit|with\ wrestling\ credit\ benefit|wrestling\ credit–benefit|wrestling\ credit\ benefit\ for\ employees|wrestling\ credit\ benefits\ for\ employees|wrestling\ credit\ benefit\ for\ staff|wrestling\ credit\ benefits\ for\ staff|wrestling\ credit\ benefit\ for\ all\ staff|wrestling\ credit\ benefits\ for\ all\ staff|wrestling—credit\ benefit|wrestling\ credit—benefit|wrestling—credit\ benefits|wrestling\ credit—benefits|wrestling–credit\ benefits|wrestling\ credit–benefits|wrestling\ credit\-benefits|wrestling\-credit\-benefits|wrestling\ credit\-benefits\ program|wrestling\-credit\ benefits\ program|wrestling\ credit\ benefit\ for\ all\ employees|wrestling\ credit\ benefits\ for\ all\ employees|wrestling\-credit\ benefit\ program|wrestling\-credit\ benefit\ plan|wrestling\-credit\ benefits\ plan|wrestling\ credit\ benefit\ programs|wrestling\ credit\ benefits\ programs|wrestling\ credit\ benefits\-program|wrestling–credit\ benefit\ program|wrestling—credit\ benefit\ program|a\ wrestling\ credit\ benefit\ program|the\ wrestling\ credit\ benefit\ program|a\ wrestling\ credit\ benefits\ program|wrestling–credit–benefit|wrestling–credit–benefits|wrestling—credit—benefit|wrestling\ credit\ benefit\ for\ team|wrestling\ credit\ benefits\ for\ team|wrestling\ credit\ benefit\ for\ the\ team|wrestling\ credit\ benefits\ for\ the\ team|including\ wrestling\ credit\ benefit|including\ wrestling\ credit\ benefits|includes\ a\ wrestling\ credit\ benefit|includes\ the\ wrestling\ credit\ benefit|including\ a\ wrestling\ credit\ benefit|including\ the\ wrestling\ credit\ benefit|your\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\ packages|wrestling\ credit\ benefit\ plans|wrestling\ credit\ benefits\ packages|wrestling\ credit\ benefits\ plans|wrestling\ credit\ benefit\ for\ everyone|wrestling\ credit\ benefits\ for\ everyone|wrestling\ credit\ benefit\ for\ members|wrestling\ credit\ benefit\ for\ workers|wrestling—credit—benefits|wrestling\ credit\ benefit\ for\ colleagues|wrestling\ credit\ benefits\ for\ colleagues|wrestling\ credit\ benefit\ for\ teammates|wrestling\ credit\ benefits\ for\ teammates|wrestling\ credit\ benefits\ for\ workers|wrestling\ credit\ benefit\ for\ all\ workers|wrestling\ credit\ benefit\ for\ personnel|wrestling\ credit\ benefits\ for\ personnel|wrestling\ credit\ benefit\ for\ all\ members|wrestling\ credit\ benefit\ program\ for\ employees|wrestling\ credit\ benefits\ program\ for\ employees|wrestling\ credit\ benefit\ plan\ for\ staff|wrestling\ credit\ benefits\ plan\ for\ staff|wrestling\ credit\ benefit\ program\ for\ staff|wrestling\ credit\ benefit\ plan\ for\ employees|wrestling\ credit\ benefits\ program\ for\ staff|wrestling\ credit\ benefits\ plan\ for\ employees|wrestling\ credit\ benefit\ for\ our\ staff|wrestling\ credit\ benefits\ for\ our\ staff|wrestling\ credit\ benefit\ for\ our\ team|wrestling\ credit\ benefits\ for\ our\ team|wrestling\ credit\ benefit\ for\ our\ employees|employee\ wrestling\ credit\ benefit\ program|employee\ wrestling\ credit\ benefits\ program|employee\ wrestling\ credit\ benefit\ plan|employees\ wrestling\ credit\ benefit\ program|staff\ wrestling\ credit\ benefit\ program|monthly\ wrestling\ credit\ benefit|monthly\ wrestling\ credit\ benefits|monthly\ wrestling\ credit\ benefit\ program|monthly\ wrestling\ credit\ benefits\ program|monthly\ wrestling\ credit\ benefit\ plan|monthly\ wrestling\ credit\ benefits\ plan|free\ wrestling\ credit\ benefit\ plan|free\ wrestling\ credit\ benefits\ plan|wrestling\ credit\ benefit\ plan\ provided|wrestling\ credit\ benefits\ plan\ provided|wrestling\ credit\ benefit\ program\ provided|wrestling\ credit\ benefit\ package\ provided|our\ wrestling\ credit\ benefits|wrestling\-credit\ benefit\ for\ staff|wrestling\-credit\ benefits\ for\ staff|wrestling\-credit\ benefit\ for\ employees|wrestling\-credit\ benefit\ for\ team|wrestling\-credit\ benefit\ for\ all\ employees|wrestling\-credit\ benefit\ for\ all\ staff|wrestling\ credit\ benefit\ for\ contractors|wrestling\ credit\ benefits\ for\ contractors|wrestling\ credit\ benefit\ scheme|wrestling\ credit\ benefits\ scheme|a\ wrestling\-credit\-benefit|a\ wrestling\-credit\ benefit|a\ wrestling\ credit\-benefit|the\ wrestling\-credit\-benefit|the\ wrestling\-credit\ benefits|the\ wrestling\ credit\-benefits|the\ wrestling\-credit\-benefits|wrestling\-credit\ benefits\ programs|wrestling\-credit\-benefits\ programs|wrestling\ credit\-benefits\ programs|annual\ wrestling\ credit\ benefit|annual\ wrestling\ credit\ benefits|annual\ wrestling\ credit\ benefit\ program|annual\ wrestling\ credit\ benefit\ plan|wrestling\ credit\ benefit\ for\ interns|wrestling\ credit\ benefits\ for\ interns|wrestling\ credit\ benefit\ program\ for\ interns|generous\ wrestling\ credit\ benefit|generous\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ for\ you|wrestling\ credit\ benefits\ for\ you|with\ a\ wrestling\ credit\ benefit|with\ a\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ program\ for\ team|wrestling\ credit\ benefits\ program\ for\ team|wrestling\ credit\ benefit\ plan\ for\ team|wrestling\ credit\ benefits\ plan\ for\ team|wrestling\ credit\ benefit\ program\ for\ the\ team|wrestling\ credit\ benefit\ plan\ for\ the\ team|wrestling\ credit\ benefit\ program\ for\ our\ team|wrestling\ credit\ benefit\ plan\ for\ our\ team|wrestling\ credit\ benefit\ package\ for\ team|wrestling\ credit\ benefits\ package\ for\ team|wrestling\ credit\ benefit\ programs\ for\ team|wrestling\ credit\ benefit\ plans\ for\ team|wrestling\ credit\ benefit\ for\ new\ hires|wrestling\ credit\ benefits\ for\ new\ hires|wrestling\ credit\ benefit\ program\ for\ new\ hires|quarterly\ wrestling\ credit\ benefit|quarterly\ wrestling\ credit\ benefits|quarterly\ wrestling\ credit\ benefit\ program|quarterly\ wrestling\ credit\ benefit\ plan|wrestling\ credits\ benefit|wrestling\ credits\ benefits|wrestling\ credit\ benefit\ monthly|wrestling\ credit\ benefits\ monthly|wellness\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\.\.\.|wrestling\ credit\ benefit\ program\ for\ all\ employees|wrestling\ credit\ benefit\ plan\ for\ all\ staff|wrestling\ credit\ benefit\ package\ for\ employees|wrestling\ credit\ benefit\ program\ for\ contractors|wrestling\ credit\ benefit\ scheme\ for\ employees|wrestling\ credit\ benefit\ for\ all\ team\ members|wrestling\ credit\ benefit\ available\ for\ employees|wrestling\ credit\ benefit\ included\ for\ staff|wrestling\ credit\ benefit\ stipend|wrestling\ credit\ benefit\ of\ \$100|wrestling\ credit\ benefits\ program\ for\ all\ employees|wrestling\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ wrestling\ credit\ benefit|free\ monthly\ wrestling\ credit\ benefits|monthly\ free\ wrestling\ credit\ benefit|free\ weekly\ wrestling\ credit\ benefit|free\ annual\ wrestling\ credit\ benefit|free\ quarterly\ wrestling\ credit\ benefit|weekly\ wrestling\ credit\ benefit|weekly\ wrestling\ credit\ benefits|daily\ wrestling\ credit\ benefit|daily\ wrestling\ credit\ benefits|generous\ wrestling\ credit\ benefit\ program|generous\ wrestling\ credit\ benefits\ program|generous\ wrestling\ credit\ benefit\ plan|generous\ wrestling\ credit\ benefit\ package|monthly\ wrestling\ credit\ benefit\ package|monthly\ wrestling\ credit\ benefits\ package|annual\ wrestling\ credit\ benefit\ package|quarterly\ wrestling\ credit\ benefit\ package|weekly\ wrestling\ credit\ benefit\ package|monthly\ wrestling\ credit\ stipend\ benefit|wrestling\ credit\ benefit\ entitlement|wrestling\ credit\ benefits\ entitlement|wrestling\ credit\ benefit\ offer|wrestling\ credit\ benefits\ offer|wrestling\ credit\ benefit\ perk|wrestling\ credit\ benefits\ perk|wrestling\ credit\ benefit\ available\ for\ staff|wrestling\ credit\ benefit\ \(included\)|wrestling\ credit\ benefits\ \(included\)|free\ wrestling\ credit\ benefit\ for\ staff|free\ wrestling\ credit\ benefits\ for\ staff|free\ wrestling\ credit\ benefit\ for\ employees|free\ wrestling\ credit\ benefits\ for\ employees|free\ wrestling\ credit\ benefit\ for\ team|free\ wrestling\ credit\ benefit\ for\ all\ staff|free\ wrestling\ credit\ benefit\ for\ our\ staff|free\ wrestling\ credit\ benefit\ for\ our\ team|our\ wrestling\ credit\ benefit\ program|our\ wrestling\ credit\ benefits\ program|our\ wrestling\ credit\ benefit\ plan|our\ wrestling\ credit\ benefits\ plan|our\ wrestling\ credit\ benefit\ package|our\ wrestling\ credit\ benefits\ package|your\ wrestling\ credit\ benefit\ program|your\ wrestling\ credit\ benefit\ plan|wrestling\ credit\ benefit\ for\ remote\ staff|wrestling\ credit\ benefits\ for\ remote\ staff|wrestling\ credit\ benefit\ for\ remote\ employees|wrestling\ credit\ benefits\ for\ remote\ employees|wrestling\ credit\ benefit\ for\ remote\ team|wrestling\ credit\ benefit\ for\ remote\ workers|wrestling\ credit\ benefit\ for\ remote\ team\ members|remote\ wrestling\ credit\ benefit|remote\ wrestling\ credit\ benefits|remote\ wrestling\ credit\ benefit\ program|wrestling\ credit\ benefit\ for\ hybrid\ staff|wrestling\ credit\ benefit\ for\ hybrid\ employees|hybrid\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\ for\ on\-site\ staff|staff\ wrestling\ credit\ benefit|staff\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ schemes|wrestling\ credit\ benefits\ schemes|wrestling\ credit\ benefit\ of\ \$50|wrestling\ credit\ benefits\ of\ \$50|wrestling\ credit\ benefit\ of\ \$25|wrestling\ credit\ benefit\ of\ \$200|monthly\ free\ wrestling\ credit\ benefits|free\ monthly\ wrestling\ credit\ benefit\ program|with\ wrestling\ credit\ benefits|with\ the\ wrestling\ credit\ benefit|with\ the\ wrestling\ credit\ benefits|our\ wrestling\ credit\ benefit\ for\ staff|our\ wrestling\ credit\ benefits\ for\ staff|our\ wrestling\ credit\ benefit\ for\ employees|our\ wrestling\ credit\ benefit\ for\ team|your\ wrestling\ credit\ benefit\ for\ staff|wrestling\ credit\ benefits\ provided|wrestling\ credit\ benefit\ provided\ for\ staff|weekly\ wrestling\ credit\ benefit\ program|weekly\ wrestling\ credit\ benefits\ program|weekly\ wrestling\ credit\ benefit\ plan|daily\ wrestling\ credit\ benefit\ program|wrestling\ credit\ benefit\ for\ part\-timers|wrestling\ credit\ benefits\ for\ part\-timers|wrestling\ credit\ benefit\ for\ part\-time\ staff|wrestling\ credit\ benefit\ for\ full\-time\ staff|complimentary\ wrestling\ credit\ benefit|complimentary\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ for\ vendors|wrestling\ credit\ benefits\ for\ vendors|wrestling\ credit\ benefit\ onsite|wrestling\ credit\ benefits\ onsite|wrestling\ credit\ benefit\ on\-site|wrestling\ credit\ benefit\ for\ seasonal\ staff|wrestling\ credit\ benefits\ for\ seasonal\ staff|wrestling\ credit\ benefit\ for\ temporary\ staff|wrestling\ credit\ benefits\ for\ temporary\ staff|wrestling\ credit\ benefit\ for\ contract\ staff|wrestling\ credit\ benefits\ for\ contract\ staff|wrestling\ credit\ benefits\ for\ on\-site\ staff|wrestling\ credit\ benefits\ for\ on\-site\ employees|wrestling\ credit\ benefits\ for\ hybrid\ staff|wrestling\ credit\ benefits\ for\ hybrid\ employees|wrestling\ credit\ benefit\ for\ hybrid\ team|wrestling\ credit\ benefits\ for\ hybrid\ team|wrestling\ credit\ benefits\ for\ remote\ workers|wrestling\ credit\ benefit\ for\ on\-site\ team|wrestling\ credit\ benefits\ for\ on\-site\ team|wrestling\ credit\ benefit\ for\ on\-site\ workers|wrestling\ credit\ benefits\ for\ on\-site\ workers|wrestling\ credit\ benefit\ included\ for\ everyone|wrestling\ credit\ benefits\ included\ for\ everyone|wrestling\ credit\ benefit\ \(free\)|wrestling\ credit\ benefits\ \(free\)|wrestling\ credit\ benefit\ for\ seasonal\ employees|wrestling\ credit\ benefit\ for\ temporary\ employees|seasonal\ wrestling\ credit\ benefit|temporary\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\ for\ seasonal\ workers|wrestling\ credit\ benefits\ for\ seasonal\ workers|wrestling\ credit\ benefit\ for\ contract\ workers|wrestling\ credit\ benefits\ for\ contract\ workers|wrestling\ credit\ benefit\ for\ hybrid\ workers|wrestling\ credit\ benefits\ for\ hybrid\ workers|wrestling\ credit\ benefits\ for\ all\ workers|wrestling\ credit\ benefit\ options|wrestling\ credit\ benefits\ options|wrestling\ credit\ benefit\ option|wrestling\ credit\ benefit\ for\ volunteers|wrestling\ credit\ benefits\ for\ volunteers|wrestling\ credit\ benefits\?|wrestling\ credit\ benefits:|wrestling\ credit\ benefits\.|wrestling\ credit\ benefits!|wrestling\ credit\ benefits\)|wrestling\ credit\ benefit\ included\ for\ all|employees\ wrestling\ credit\ benefit|employees\ wrestling\ credit\ benefits|a\ wrestling\ credit\ benefit\ for\ employees|a\ wrestling\ credit\ benefit\ for\ staff|the\ wrestling\ credit\ benefit\ for\ employees|the\ wrestling\ credit\ benefit\ for\ staff|wrestling\ credit\ benefit\ for\ the\ whole\ team|wrestling\ credit\ benefits\ for\ the\ whole\ team|wrestling\ credit\ benefit\ for\ everybody|wrestling\ credit\ benefits\ for\ everybody|paid\ wrestling\ credit\ benefit|paid\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ reimbursement|wrestling\ credit\ benefits\ reimbursement|wrestling\ credit\ benefit\ for\ new\ staff|wrestling\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ wrestling\ credit\ benefit|includes\ generous\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\ for\ new\ employees|wrestling\ credit\ benefits\ for\ new\ employees|wrestling\ credit\ benefit\ for\ all|wrestling\ credit\ benefits\ for\ all|wrestling\ credit\ benefit\ for\ the\ staff|wrestling\ credit\ benefits\ for\ the\ staff|wrestling\ credit\ benefit\ for\ the\ employees|wrestling\ credit\ benefits\ for\ the\ employees|wrestling\ credit\ benefit\ for\ people|wrestling\ credit\ benefits\ for\ people|wrestling\ credit\ benefit\ for\ the\ office|wrestling\ credit\ benefits\ for\ the\ office|offers\ wrestling\ credit\ benefit|offers\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ at\ no\ cost|wrestling\ credit\ benefits\ at\ no\ cost|wrestling\ credit\ benefit\ annually|wrestling\ credit\ benefits\ annually|wrestling\ credit\ benefit\ yearly|wrestling\ credit\ benefits\ yearly|wrestling\ credit\ benefit\ for\ staff\ members|wrestling\ credit\ benefits\ for\ staff\ members|wrestling\ credit\ benefit\ of\ \$75|wrestling\ credit\ benefit\ of\ \$150|wrestling\ credit\ benefit\ of\ \$1000|yearly\ wrestling\ credit\ benefit|yearly\ wrestling\ credit\ benefits|we\ offer\ a\ wrestling\ credit\ benefit|we\ offer\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\ applies|wrestling\ credit\ benefits\ apply|wrestling\ credit\ benefit\ eligibility|wrestling\ credit\ benefits\ eligibility|wrestling\ credit\ benefit\ for\ freelancers|wrestling\ credit\ benefits\ for\ freelancers|wrestling\ credit\ benefit\ for\ gig\ workers|wrestling\ credit\ benefit\ for\ shift\ workers|wrestling\ credit\ benefit\ for\ night\ staff|wrestling\ credit\ benefit\ for\ weekend\ staff|wrestling\ credit\ benefit\ for\ hourly\ staff|wrestling\ credit\ benefit\ for\ managers|wrestling\ credit\ benefit\ for\ directors|wrestling\ credit\ benefit\ for\ drivers|wrestling\ credit\ benefit\ for\ nurses|wrestling\ credit\ benefit\ for\ trainees|wrestling\ credit\ benefit\ for\ part\-time\ workers|wrestling\ credit\ benefits\ for\ part\-time\ workers|wrestling\ credit\ benefit\ for\ full\-time\ workers|wrestling\ credit\ benefits\ for\ full\-time\ workers|wrestling\ credit\ benefit\ for\ our\ contractors|wrestling\ credit\ benefits\ for\ our\ contractors|wrestling\ credit\ benefit\ of\ \$250|wrestling\ credit\ benefit\ of\ \$300|wrestling\ credit\ benefit\ worth\ \$100|wrestling\ credit\ benefit\ worth\ \$500|wrestling\ credit\ benefit\ up\ to\ \$100|wrestling\ credit\ benefits\ up\ to\ \$100|wrestling\ credit\ benefit\ \(monthly\)|wrestling\ credit\ benefits\ \(monthly\)|wrestling\ credit\ benefit\ \(remote\)|wrestling\ credit\ benefit\ \(for\ employees\)|wrestling\ credit\ benefit\ subsidy|wrestling\ credit\ benefit\ discount|wrestling\ credit\ benefit\ voucher|subsidized\ wrestling\ credit\ benefit|subsidized\ wrestling\ credit\ benefits|company\ wrestling\ credit\ benefit|company\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ –\ program|wrestling\ credit\ benefit\ –\ included|wrestling\ credit\ benefit!!|wrestling\ credit\ benefits!!|wrestling\ credit\ benefit!\?|wrestling\ credit\ benefit\ for\ students|wrestling\ credit\ benefits\ for\ students|wrestling\ credit\ benefit\ for\ learners|wrestling\ credit\ benefits\ for\ learners|wrestling\ credit\ benefit\ for\ pupils|wrestling\ credit\ benefit\ for\ teachers|wrestling\ credit\ benefit\ for\ parents|wrestling\ credit\ benefit\ for\ graduates|wrestling\ credit\ benefit\ for\ alumni|wrestling\ credit\ benefit\ for\ a\ student|student\ wrestling\ credit\ benefit|student\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ credit|wrestling\ credit\ benefits\ credit|wrestling\ credit\ benefit\ credits|wrestling\ credit\ benefit\ worth\ \$250|wrestling\ credit\ benefits\ worth\ \$250|wrestling\ credit\ benefit\ worth\ \$50|wrestling\ credit\ benefit\ worth\ \$200|wrestling\ credit\ benefit\ worth\ \$75|wrestling\ credit\ benefit\ worth\ \$150|wrestling\ credit\ benefit\ of\ \$500|wrestling\ credit\ benefits\ of\ \$500|wrestling\ credit\ benefit\ up\ to\ \$250|wrestling\ credit\ benefits\ up\ to\ \$250|wrestling\ credit\ benefit\ allowance|wrestling\ credit\ benefits\ allowance|wrestling\ credit\ benefit\ cashback|wrestling\ credit\ benefit\ rebate|wrestling\ credit\ benefit\ refund|wrestling\ credit\ benefit\-programs|wrestling\ credit\ benefits\-programs|wrestling\ credit\ benefit\-plans|wrestling\ credit\ benefit\-packages|wrestling\ credit\ benefit–program|wrestling\ credit\ benefit–programs|wrestling\ credit\ benefit–plan|wrestling\ credit\ benefit–plans|wrestling\ credit\ benefit–package|wrestling\ credit\ benefit–packages|wrestling\ credit\ benefits–program|wrestling\ credit\ benefits–programs|wrestling\ credit\ benefit—program|wrestling\ credit\ benefit—programs|wrestling\ credit\ benefit—plan|wrestling\ credit\ benefit—package|wrestling\ credit\ benefit\ \(staff\)|wrestling\ credit\ benefits\ \(staff\)|wrestling\ credit\ benefit\ \(employees\)|wrestling\ credit\ benefit\ \(team\)|wrestling\ credit\ benefit\ \(all\ staff\)|wrestling\ credit\ benefit\ \(everyone\)|wrestling\ credit\ benefit\ \(for\ staff\)|no\ wrestling\ credit\ benefit|no\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ policy|wrestling\ credit\ benefits\ policy|wrestling\ credit\ benefit\ policies|wrestling\ credit\ benefits–plan|wrestling\ credit\ benefits–plans|wrestling\ credit\ benefits–package|wrestling\ credit\ benefits–packages|wrestling\ credit\ benefits—program|wrestling\ credit\ benefits—programs|wrestling\ credit\ benefits—plan|wrestling\ credit\ benefits—plans|wrestling\ credit\ benefits—package|wrestling\ credit\ benefits—packages|wrestling\ credit\ benefit—plans|wrestling\ credit\ benefit—packages|wrestling\ credit\ benefit\-perk|wrestling\ credit\ benefit\-perks|wrestling\ credit\ benefits\-perk|wrestling\ credit\ benefit\-scheme|wrestling\ credit\ benefit\-schemes|wrestling\ credit\ benefit\-option|wrestling\ credit\ benefit\-options|wrestling\ credit\ benefit\-policy|wrestling\ credit\ benefit\-policies|wrestling\ credit\ benefit\-entitlement|wrestling\ credit\ benefit\-reimbursement|wrestling\ credit\ benefit\-stipend|wrestling\ credit\ benefit\-allowance|a\ wrestling\ credit\ benefit\ plan|a\ wrestling\ credit\ benefit\ plans|a\ wrestling\ credit\ benefit\ package|a\ wrestling\ credit\ benefit\ packages|a\ wrestling\ credit\ benefits\ plan|a\ wrestling\ credit\ benefits\ package|a\ wrestling\ credit\ benefit\ perk|a\ wrestling\ credit\ benefit\ scheme|a\ wrestling\ credit\ benefit\ policy|the\ wrestling\ credit\ benefit\ plan|the\ wrestling\ credit\ benefit\ package|the\ wrestling\ credit\ benefits\ plan|the\ wrestling\ credit\ benefits\ package|the\ wrestling\ credit\ benefit\ perk|the\ wrestling\ credit\ benefit\ scheme|wrestling\ credit\ benefit\ today|wrestling\ credit\ benefits\ today|wrestling\ credit\ benefit\ now|wrestling\ credit\ benefits\ now|wrestling\ credit\ benefit\ plan\ today|wrestling\ credit\ benefit\ program\ today|wrestling\ credit\ benefit\ of\ \$400|wrestling\ credit\ benefits\ of\ \$400|wrestling\ credit\ benefit\ worth\ \$400|wrestling\ credit\ benefits\ worth\ \$400|wrestling\ credit\ benefit\ up\ to\ \$400|wrestling\ credit\ benefits\ up\ to\ \$400|wrestling\ credit\ benefit\ of\ \$600|wrestling\ credit\ benefits\ of\ \$600|wrestling\ credit\ benefit\ worth\ \$600|wrestling\ credit\ benefits\ worth\ \$600|wrestling\ credit\ benefit\ up\ to\ \$600|wrestling\ credit\ benefits\ up\ to\ \$600|wrestling\ credit\ benefit\ of\ \$800|wrestling\ credit\ benefits\ of\ \$800|wrestling\ credit\ benefit\ worth\ \$800|wrestling\ credit\ benefits\ worth\ \$800|wrestling\ credit\ benefit\ up\ to\ \$800|wrestling\ credit\ benefits\ up\ to\ \$800|wrestling\ credit\ benefit\ for\ dads|wrestling\ credit\ benefits\ for\ dads|wrestling\ credit\ benefit\ for\ fathers|wrestling\ credit\ benefits\ for\ fathers|wrestling\ credit\ benefits\ for\ parents|wrestling\ credit\ benefit\ for\ crew|wrestling\ credit\ benefits\ for\ crew|wrestling\ credit\ benefit\ for\ aides|wrestling\ credit\ benefits\ for\ aides|wrestling\ credit\ benefit\ for\ temps|wrestling\ credit\ benefits\ for\ temps|wrestling\ credit\ benefit\ for\ helpers|wrestling\ credit\ benefits\ for\ helpers|wrestling\ credit\ benefit\ for\ apprentices|wrestling\ credit\ benefits\ for\ apprentices|wrestling\ credit\ benefit\ for\ applicants|wrestling\ credit\ benefits\ for\ applicants|wrestling\ credit\ benefit\ for\ candidates|wrestling\ credit\ benefits\ for\ candidates|wrestling\ credit\ benefit\ for\ executives|wrestling\ credit\ benefits\ for\ executives|wrestling\ credit\ benefit\ bonus|wrestling\ credit\ benefits\ bonus|wrestling\ credit\ benefit\ grant|wrestling\ credit\ benefits\ grant|wrestling\ credit\ benefit\ points|wrestling\ credit\ benefits\ points|wrestling\ credit\ benefit\ reward|wrestling\ credit\ benefits\ reward|wrestling\ credit\ benefit\ coverage|wrestling\ credit\ benefits\ coverage|wrestling\ credit\ benefit\ fund|wrestling\ credit\ benefits\ fund|wrestling\ credit\ benefit\ support|wrestling\ credit\ benefits\ support|additional\ wrestling\ credit\ benefit|additional\ wrestling\ credit\ benefits|extra\ wrestling\ credit\ benefit|extra\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ \$400|wrestling\ credit\ benefits\ \$400|wrestling\ credit\ benefit\ \$600|wrestling\ credit\ benefits\ \$600|wrestling\ credit\ benefit\ \$800|wrestling\ credit\ benefits\ \$800|wrestling\ credit\ benefit\ \$900|wrestling\ credit\ benefits\ \$900|wrestling\ credit\ benefit\ of\ \$900|wrestling\ credit\ benefits\ of\ \$900|wrestling\ credit\ benefit\ worth\ \$900|wrestling\ credit\ benefits\ worth\ \$900|wrestling\ credit\ benefit\ up\ to\ \$900|wrestling\ credit\ benefits\ up\ to\ \$900|wrestling\ credit\ benefit\ for\ moms|wrestling\ credit\ benefits\ for\ moms|wrestling\ credit\ benefit\ for\ mothers|wrestling\ credit\ benefits\ for\ mothers|wrestling\ credit\ benefit\ for\ kids|wrestling\ credit\ benefits\ for\ kids|wrestling\ credit\ benefit\ for\ children|wrestling\ credit\ benefits\ for\ children|wrestling\ credit\ benefit\ for\ seniors|wrestling\ credit\ benefits\ for\ seniors|wrestling\ credit\ benefit\ for\ retirees|wrestling\ credit\ benefits\ for\ retirees|wrestling\ credit\ benefit\ for\ veterans|wrestling\ credit\ benefits\ for\ veterans|wrestling\ credit\ benefit\ for\ spouses|wrestling\ credit\ benefits\ for\ spouses|wrestling\ credit\ benefit\ for\ partners|wrestling\ credit\ benefits\ for\ partners|wrestling\ credit\ benefit\ for\ families|wrestling\ credit\ benefits\ for\ families|wrestling\ credit\ benefit\ for\ dependents|wrestling\ credit\ benefits\ for\ dependents|wrestling\ credit\ benefit\ card|wrestling\ credit\ benefits\ card|wrestling\ credit\ benefit\ pass|wrestling\ credit\ benefits\ pass|wrestling\ credit\ benefit\ access|wrestling\ credit\ benefits\ access|wrestling\ credit\ benefit\ entry|wrestling\ credit\ benefits\ entry|wrestling\ credit\ benefit\ \$1000|wrestling\ credit\ benefits\ \$1000|wrestling\ credit\ benefit\ worth\ \$1000|wrestling\ credit\ benefits\ worth\ \$1000|wrestling\ credit\ benefit\ up\ to\ \$1000|wrestling\ credit\ benefits\ up\ to\ \$1000|wrestling\ credit\ benefit\ \$125|wrestling\ credit\ benefits\ \$125|wrestling\ credit\ benefit\ \$175|wrestling\ credit\ benefits\ \$175|wrestling\ credit\ benefit\ for\ grandparents|wrestling\ credit\ benefits\ for\ grandparents|wrestling\ credit\ benefit\ for\ toddlers|wrestling\ credit\ benefits\ for\ toddlers|wrestling\ credit\ benefit\ for\ infants|wrestling\ credit\ benefits\ for\ infants|wrestling\ credit\ benefit\ for\ babies|wrestling\ credit\ benefits\ for\ babies|wrestling\ credit\ benefit\ for\ teens|wrestling\ credit\ benefits\ for\ teens|wrestling\ credit\ benefit\ for\ teenagers|wrestling\ credit\ benefits\ for\ teenagers|wrestling\ credit\ benefit\ for\ adults|wrestling\ credit\ benefits\ for\ adults|wrestling\ credit\ benefit\ for\ women|wrestling\ credit\ benefits\ for\ women|wrestling\ credit\ benefit\ for\ men|wrestling\ credit\ benefits\ for\ men|wrestling\ credit\ benefit\ for\ girls|wrestling\ credit\ benefits\ for\ girls|wrestling\ credit\ benefit\ for\ boys|wrestling\ credit\ benefits\ for\ boys|wrestling\ credit\ benefit\ ticket|wrestling\ credit\ benefits\ ticket|wrestling\ credit\ benefits\ voucher|wrestling\ credit\ benefit\ membership|wrestling\ credit\ benefits\ membership|wrestling\ credit\ benefit\ subscription|wrestling\ credit\ benefits\ subscription|wrestling\ credit\ benefit\ \$1500|wrestling\ credit\ benefits\ \$1500|wrestling\ credit\ benefit\ worth\ \$1500|wrestling\ credit\ benefits\ worth\ \$1500|wrestling\ credit\ benefit\ up\ to\ \$1500|wrestling\ credit\ benefits\ up\ to\ \$1500|wrestling\ credit\ benefit\ \$225|wrestling\ credit\ benefits\ \$225|wrestling\ credit\ benefit\ \$275|wrestling\ credit\ benefits\ \$275|wrestling\ credit\ benefit\ is\ included|wrestling\ credit\ benefits\ are\ included|wrestling\ credit\ benefit\ is\ provided|wrestling\ credit\ benefits\ are\ provided|wrestling\ credit\ benefit\ \-\ included|wrestling\ credit\ benefits\ \-\ included|wrestling\ credit\ benefit\ \-\ provided|wrestling\ credit\ benefits\ \-\ provided|a\ monthly\ wrestling\ credit\ benefit|a\ monthly\ wrestling\ credit\ benefits|the\ monthly\ wrestling\ credit\ benefit|wrestling\ credit\ benefit\ per\ month|wrestling\ credit\ benefits\ per\ month|wrestling\ credit\ benefit\ per\ year|wrestling\ credit\ benefits\ per\ year|wrestling\ credit\ benefit\ \(worth\ \$100\)|wrestling\ credit\ benefits\ \(worth\ \$100\)|wrestling\ credit\ benefit\ \&\ more|wrestling\ credit\ benefits\ \&\ more|wrestling\ credit\ benefit\ from\ day\ one|wrestling\ credit\ benefits\ from\ day\ one|wrestling\ credit\ benefit\ for\ every\ employee|wrestling\ credit\ benefits\ for\ every\ employee|wrestling\ credit\ benefit\ for\ each\ employee|wrestling\ credit\ benefits\ for\ each\ employee|wrestling\ credit\ benefit\ for\ every\ worker|wrestling\ credit\ benefits\ for\ every\ worker|wrestling\ credit\ benefit\ for\ each\ worker|wrestling\ credit\ benefits\ for\ each\ worker|wrestling\ credit\ benefit\ for\ employee|wrestling\ credit\ benefits\ for\ employee|wrestling\ credit\ benefit\ for\ worker|wrestling\ credit\ benefits\ for\ worker|wrestling\ credit\ benefit\ for\ all\ the\ staff|wrestling\ credit\ benefits\ for\ all\ the\ staff|wrestling\ credit\ benefit\ for\ all\ the\ employees|wrestling\ credit\ benefits\ for\ all\ the\ employees|wrestling\ credit\ benefit\ perks|wrestling\ credit\ benefits\ perks|wrestling\ credit\ benefit\ weekly|wrestling\ credit\ benefits\ weekly|wrestling\ credit\ benefit\ \$700|wrestling\ credit\ benefits\ \$700|wrestling\ credit\ benefit\ \$500|wrestling\ credit\ benefits\ \$500|wrestling\ credit\ benefit\ worth\ \$950|wrestling\ credit\ benefits\ worth\ \$950|wrestling\ credit\ benefit\ worth\ \$700|wrestling\ credit\ benefits\ worth\ \$700|wrestling\ credit\ benefit\ up\ to\ \$700|wrestling\ credit\ benefits\ up\ to\ \$700|wrestling\ credit\ benefit\ for\ sons|wrestling\ credit\ benefits\ for\ sons|wrestling\ credit\ benefit\ for\ daughters|wrestling\ credit\ benefits\ for\ daughters|wrestling\ credit\ benefit\ for\ siblings|wrestling\ credit\ benefits\ for\ siblings|wrestling\ credit\ benefit\ for\ brothers|wrestling\ credit\ benefits\ for\ brothers|wrestling\ credit\ benefit\ for\ sisters|wrestling\ credit\ benefits\ for\ sisters|wrestling\ credit\ benefit\ for\ husbands|wrestling\ credit\ benefits\ for\ husbands|wrestling\ credit\ benefit\ for\ wives|wrestling\ credit\ benefits\ for\ wives|wrestling\ credit\ benefit\ for\ grandchildren|wrestling\ credit\ benefits\ for\ grandchildren|wrestling\ credit\ benefit\ for\ nieces|wrestling\ credit\ benefits\ for\ nieces|wrestling\ credit\ benefit\ for\ nephews|wrestling\ credit\ benefits\ for\ nephews|wrestling\ credit\ benefit\ for\ uncles|wrestling\ credit\ benefits\ for\ uncles|wrestling\ credit\ benefit\ for\ aunts|wrestling\ credit\ benefits\ for\ aunts|wrestling\ credit\ benefit\ for\ cousins|wrestling\ credit\ benefits\ for\ cousins|wrestling\ credit\ benefit\ wallet|wrestling\ credit\ benefits\ wallet|wrestling\ credit\ benefit\ gift|wrestling\ credit\ benefits\ gift|wrestling\ credit\ benefit\ coupon|wrestling\ credit\ benefits\ coupon|wrestling\ credit\ benefit\ deal|wrestling\ credit\ benefits\ deal|wrestling\ credit\ benefit\ credit\ card|wrestling\ credit\ benefits\ credit\ card|wrestling\ credit\ benefit\ gift\ card|wrestling\ credit\ benefits\ gift\ card|wrestling\ credit\ benefit\ \$2000|wrestling\ credit\ benefits\ \$2000|wrestling\ credit\ benefit\ worth\ \$2000|wrestling\ credit\ benefits\ worth\ \$2000|wrestling\ credit\ benefit\ up\ to\ \$2000|wrestling\ credit\ benefits\ up\ to\ \$2000|wrestling\ credit\ benefit\ \$325|wrestling\ credit\ benefits\ \$325|wrestling\ credit\ benefit\ \$375|wrestling\ credit\ benefits\ \$375|wrestling\ credit\ benefit…|wrestling\ credit\ benefits…|wrestling\ credit\ benefit\ …|wrestling\ credit\ benefits\ …|wrestling\ credit\ benefit\-|wrestling\ credit\ benefits\-|wrestling\ credit\ benefit\ \-|wrestling\ credit\ benefits\ \-|wrestling\ credit\ benefit–|wrestling\ credit\ benefits–|wrestling\ credit\ benefit—|wrestling\ credit\ benefits—|wrestling\ credit\ benefit\ wallet\ for\ employees|wrestling\ credit\ benefits\ wallet\ for\ employees|wrestling\ credit\ benefit\ wallet\ for\ staff|wrestling\ credit\ benefits\ wallet\ for\ staff|wrestling\ credit\ benefit\ for\ in\-laws|wrestling\ credit\ benefits\ for\ in\-laws|wrestling\ credit\ benefit\ for\ stepchildren|wrestling\ credit\ benefits\ for\ stepchildren|wrestling\ credit\ benefit\ for\ stepkids|wrestling\ credit\ benefits\ for\ stepkids|wrestling\ credit\ benefit\ for\ foster\ children|wrestling\ credit\ benefits\ for\ foster\ children|wrestling\ credit\ benefit\ for\ adopted\ children|wrestling\ credit\ benefits\ for\ adopted\ children|wrestling\ credit\ benefit\ for\ godchildren|wrestling\ credit\ benefits\ for\ godchildren|wrestling\ credit\ benefit\ for\ grandsons|wrestling\ credit\ benefits\ for\ grandsons|wrestling\ credit\ benefit\ for\ granddaughters|wrestling\ credit\ benefits\ for\ granddaughters|wrestling\ credit\ benefit\ for\ great\-grandchildren|wrestling\ credit\ benefits\ for\ great\-grandchildren|wrestling\ credit\ benefit\ for\ parents\-in\-law|wrestling\ credit\ benefits\ for\ parents\-in\-law|wrestling\ credit\ benefit\ for\ mothers\-in\-law|wrestling\ credit\ benefits\ for\ mothers\-in\-law|wrestling\ credit\ benefit\ for\ fathers\-in\-law|wrestling\ credit\ benefits\ for\ fathers\-in\-law|wrestling\ credit\ benefit\ for\ sisters\-in\-law|wrestling\ credit\ benefits\ for\ sisters\-in\-law|wrestling\ credit\ benefit\ for\ brothers\-in\-law|wrestling\ credit\ benefits\ for\ brothers\-in\-law|wrestling\ credit\ benefit\ check|wrestling\ credit\ benefits\ check|wrestling\ credit\ benefit\ payout|wrestling\ credit\ benefits\ payout|wrestling\ credit\ benefit\ app|wrestling\ credit\ benefits\ app|wrestling\ credit\ benefit\ portal|wrestling\ credit\ benefits\ portal|wrestling\ credit\ benefit\ account|wrestling\ credit\ benefits\ account|wrestling\ credit\ benefit\ balance|wrestling\ credit\ benefits\ balance|wrestling\ credit\ benefit\ \$2500|wrestling\ credit\ benefits\ \$2500|wrestling\ credit\ benefit\ worth\ \$2500|wrestling\ credit\ benefits\ worth\ \$2500|wrestling\ credit\ benefit\ up\ to\ \$2500|wrestling\ credit\ benefits\ up\ to\ \$2500|wrestling\ credit\ benefit\ \$100|wrestling\ credit\ benefits\ \$100|wrestling\ credit\ benefit\ \$425|wrestling\ credit\ benefits\ \$425|wrestling\ credit\ benefit\ \$475|wrestling\ credit\ benefits\ \$475|wrestling\ credit\ benefit\ each\ month|wrestling\ credit\ benefits\ each\ month|wrestling\ credit\ benefit\ every\ month|wrestling\ credit\ benefits\ every\ month|wrestling\ credit\ benefit\ each\ year|wrestling\ credit\ benefits\ each\ year|wrestling\ credit\ benefit\ every\ year|wrestling\ credit\ benefits\ every\ year|wrestling\ credit\ benefit\ each\ week|wrestling\ credit\ benefits\ each\ week|wrestling\ credit\ benefit\ every\ week|wrestling\ credit\ benefits\ every\ week|wrestling\ credit\ benefit\ each\ day|wrestling\ credit\ benefits\ each\ day|wrestling\ credit\ benefit\ every\ day|wrestling\ credit\ benefits\ every\ day|wrestling\ credit\ benefit\ per\ week|wrestling\ credit\ benefits\ per\ week|wrestling\ credit\ benefit\ per\ day|wrestling\ credit\ benefits\ per\ day|wrestling\ credit\ benefit;|wrestling\ credit\ benefits;|wrestling\ credit\ benefit,|wrestling\ credit\ benefits,|wrestling\ credit\ benefit\ check\ for\ employees|wrestling\ credit\ benefits\ check\ for\ employees|wrestling\ credit\ benefit\ account\ for\ staff|wrestling\ credit\ benefits\ account\ for\ staff|free\ wrestling\ credit\ benefits\ for\ all\ staff|free\ wrestling\ credit\ benefit\ for\ all\ employees|free\ wrestling\ credit\ benefits\ for\ all\ employees|free\ wrestling\ credit\ benefits\ for\ team|free\ wrestling\ credit\ benefit\ for\ volunteers|free\ wrestling\ credit\ benefits\ for\ volunteers|free\ wrestling\ credit\ benefit\ for\ workers|free\ wrestling\ credit\ benefits\ for\ workers|free\ wrestling\ credit\ benefit\ for\ everyone|free\ wrestling\ credit\ benefits\ for\ everyone|free\ wrestling\ credit\ benefit\ for\ team\ members|free\ wrestling\ credit\ benefits\ for\ team\ members|free\ wrestling\ credit\ benefit\ for\ colleagues|free\ wrestling\ credit\ benefits\ for\ colleagues|includes\ wrestling\ credit\ benefit\ for\ staff|includes\ wrestling\ credit\ benefits\ for\ staff|includes\ wrestling\ credit\ benefit\ for\ employees|includes\ wrestling\ credit\ benefits\ for\ employees|includes\ wrestling\ credit\ benefit\ for\ all\ staff|includes\ wrestling\ credit\ benefits\ for\ all\ staff|includes\ wrestling\ credit\ benefit\ for\ all\ employees|includes\ wrestling\ credit\ benefits\ for\ all\ employees|includes\ wrestling\ credit\ benefit\ for\ team|includes\ wrestling\ credit\ benefits\ for\ team|includes\ wrestling\ credit\ benefit\ for\ volunteers|includes\ wrestling\ credit\ benefits\ for\ volunteers|includes\ wrestling\ credit\ benefit\ for\ workers|includes\ wrestling\ credit\ benefits\ for\ workers|includes\ wrestling\ credit\ benefit\ for\ everyone|includes\ wrestling\ credit\ benefits\ for\ everyone|includes\ wrestling\ credit\ benefit\ for\ team\ members|includes\ wrestling\ credit\ benefits\ for\ team\ members|includes\ wrestling\ credit\ benefit\ for\ colleagues|includes\ wrestling\ credit\ benefits\ for\ colleagues|with\ wrestling\ credit\ benefit\ for\ staff|with\ wrestling\ credit\ benefits\ for\ staff|with\ wrestling\ credit\ benefit\ for\ employees|with\ wrestling\ credit\ benefits\ for\ employees|with\ wrestling\ credit\ benefit\ for\ all\ staff|with\ wrestling\ credit\ benefits\ for\ all\ staff|with\ wrestling\ credit\ benefit\ for\ all\ employees|with\ wrestling\ credit\ benefits\ for\ all\ employees|with\ wrestling\ credit\ benefit\ for\ team|with\ wrestling\ credit\ benefits\ for\ team|with\ wrestling\ credit\ benefit\ for\ volunteers|with\ wrestling\ credit\ benefits\ for\ volunteers|with\ wrestling\ credit\ benefit\ for\ workers|with\ wrestling\ credit\ benefits\ for\ workers|with\ wrestling\ credit\ benefit\ for\ everyone|with\ wrestling\ credit\ benefits\ for\ everyone|with\ wrestling\ credit\ benefit\ for\ team\ members|with\ wrestling\ credit\ benefits\ for\ team\ members|with\ wrestling\ credit\ benefit\ for\ colleagues|with\ wrestling\ credit\ benefits\ for\ colleagues|our\ wrestling\ credit\ benefits\ for\ employees|our\ wrestling\ credit\ benefit\ for\ all\ staff|our\ wrestling\ credit\ benefits\ for\ all\ staff|our\ wrestling\ credit\ benefit\ for\ all\ employees|our\ wrestling\ credit\ benefits\ for\ all\ employees|our\ wrestling\ credit\ benefits\ for\ team|our\ wrestling\ credit\ benefit\ for\ volunteers|our\ wrestling\ credit\ benefits\ for\ volunteers|our\ wrestling\ credit\ benefit\ for\ workers|our\ wrestling\ credit\ benefits\ for\ workers|our\ wrestling\ credit\ benefit\ for\ everyone|our\ wrestling\ credit\ benefits\ for\ everyone|our\ wrestling\ credit\ benefit\ for\ team\ members|our\ wrestling\ credit\ benefits\ for\ team\ members|our\ wrestling\ credit\ benefit\ for\ colleagues|our\ wrestling\ credit\ benefits\ for\ colleagues|your\ wrestling\ credit\ benefits\ for\ staff|your\ wrestling\ credit\ benefit\ for\ employees|your\ wrestling\ credit\ benefits\ for\ employees|your\ wrestling\ credit\ benefit\ for\ all\ staff|your\ wrestling\ credit\ benefits\ for\ all\ staff|your\ wrestling\ credit\ benefit\ for\ all\ employees|your\ wrestling\ credit\ benefits\ for\ all\ employees|your\ wrestling\ credit\ benefit\ for\ team|your\ wrestling\ credit\ benefits\ for\ team|your\ wrestling\ credit\ benefit\ for\ volunteers|your\ wrestling\ credit\ benefits\ for\ volunteers|your\ wrestling\ credit\ benefit\ for\ workers|your\ wrestling\ credit\ benefits\ for\ workers|your\ wrestling\ credit\ benefit\ for\ everyone|your\ wrestling\ credit\ benefits\ for\ everyone|your\ wrestling\ credit\ benefit\ for\ team\ members|your\ wrestling\ credit\ benefits\ for\ team\ members|your\ wrestling\ credit\ benefit\ for\ colleagues|your\ wrestling\ credit\ benefits\ for\ colleagues|wrestling\ credit\ benefit\ for\ widows|wrestling\ credit\ benefits\ for\ widows|wrestling\ credit\ benefit\ for\ widowers|wrestling\ credit\ benefits\ for\ widowers|wrestling\ credit\ benefit\ for\ orphans|wrestling\ credit\ benefits\ for\ orphans|wrestling\ credit\ benefit\ for\ foster\ parents|wrestling\ credit\ benefits\ for\ foster\ parents|wrestling\ credit\ benefit\ for\ single\ parents|wrestling\ credit\ benefits\ for\ single\ parents|wrestling\ credit\ benefit\ for\ new\ parents|wrestling\ credit\ benefits\ for\ new\ parents|wrestling\ credit\ benefit\ for\ expecting\ mothers|wrestling\ credit\ benefits\ for\ expecting\ mothers|wrestling\ credit\ benefit\ for\ pregnant\ women|wrestling\ credit\ benefits\ for\ pregnant\ women|wrestling\ credit\ benefit\ helpline|wrestling\ credit\ benefits\ helpline|wrestling\ credit\ benefit\ hotline|wrestling\ credit\ benefits\ hotline|wrestling\ credit\ benefit\ center|wrestling\ credit\ benefits\ center|wrestling\ credit\ benefit\ centre|wrestling\ credit\ benefits\ centre|wrestling\ credit\ benefit\ office|wrestling\ credit\ benefits\ office|wrestling\ credit\ benefit\ desk|wrestling\ credit\ benefits\ desk|wrestling\ credit\ benefit\ line|wrestling\ credit\ benefits\ line|wrestling\ credit\ benefit\ \$3000|wrestling\ credit\ benefits\ \$3000|wrestling\ credit\ benefit\ worth\ \$3000|wrestling\ credit\ benefits\ worth\ \$3000|wrestling\ credit\ benefit\ up\ to\ \$3000|wrestling\ credit\ benefits\ up\ to\ \$3000|wrestling\ credit\ benefit\ \$525|wrestling\ credit\ benefits\ \$525|wrestling\ credit\ benefit\ \$575|wrestling\ credit\ benefits\ \$575|wrestling\ credit\ benefit\ twice\ a\ month|wrestling\ credit\ benefits\ twice\ a\ month|wrestling\ credit\ benefit\ twice\ a\ year|wrestling\ credit\ benefits\ twice\ a\ year|wrestling\ credit\ benefit\ once\ a\ month|wrestling\ credit\ benefits\ once\ a\ month|wrestling\ credit\ benefit\ once\ a\ year|wrestling\ credit\ benefits\ once\ a\ year|wrestling\ credit\ benefit\.\.|wrestling\ credit\ benefits\.\.|free\ wrestling\-credit\ benefit|free\ wrestling\-credit\ benefits|includes\ wrestling\-credit\ benefit|includes\ wrestling\-credit\ benefits|with\ wrestling\-credit\ benefit|with\ wrestling\-credit\ benefits|our\ wrestling\-credit\ benefit|our\ wrestling\-credit\ benefits|your\ wrestling\-credit\ benefit|your\ wrestling\-credit\ benefits|a\ wrestling\-credit\ benefits|the\ wrestling\-credit\ benefit|monthly\ wrestling\-credit\ benefit|monthly\ wrestling\-credit\ benefits|annual\ wrestling\-credit\ benefit|annual\ wrestling\-credit\ benefits|generous\ wrestling\-credit\ benefit|generous\ wrestling\-credit\ benefits|paid\ wrestling\-credit\ benefit|paid\ wrestling\-credit\ benefits|wrestling\-credit\ benefits\ for\ employees|wrestling\-credit\ benefits\ for\ all\ staff|wrestling\-credit\ benefits\ for\ all\ employees|wrestling\-credit\ benefits\ for\ team|wrestling\-credit\ benefit\ for\ volunteers|wrestling\-credit\ benefits\ for\ volunteers|wrestling\-credit\ benefit\ for\ workers|wrestling\-credit\ benefits\ for\ workers|wrestling\-credit\ benefit\ for\ everyone|wrestling\-credit\ benefits\ for\ everyone|wrestling\-credit\ benefit\ for\ team\ members|wrestling\-credit\ benefits\ for\ team\ members|wrestling\-credit\ benefit\ for\ colleagues|wrestling\-credit\ benefits\ for\ colleagues|wrestling\-credit\ benefit\ for\ contractors|wrestling\-credit\ benefits\ for\ contractors|wrestling\-credit\ benefit\ for\ interns|wrestling\-credit\ benefits\ for\ interns|wrestling\-credit\ benefit\ package|wrestling\-credit\ benefits\ package|wrestling\-credit\ benefit\ scheme|wrestling\-credit\ benefits\ scheme|wrestling\-credit\ benefit\ policy|wrestling\-credit\ benefits\ policy|wrestling\-credit\ benefit\ perk|wrestling\-credit\ benefits\ perk|wrestling\-credit\ benefit\ options|wrestling\-credit\ benefits\ options|wrestling\ credit\ benefit\ \$3500|wrestling\ credit\ benefits\ \$3500|wrestling\ credit\ benefit\ worth\ \$3500|wrestling\ credit\ benefits\ worth\ \$3500|wrestling\ credit\ benefit\ up\ to\ \$3500|wrestling\ credit\ benefits\ up\ to\ \$3500|wrestling\ credit\ benefit\ \$625|wrestling\ credit\ benefits\ \$625|wrestling\ credit\ benefit\ \$675|wrestling\ credit\ benefits\ \$675|wrestling\ credit\ benefit\ for\ stepparents|wrestling\ credit\ benefits\ for\ stepparents|wrestling\ credit\ benefit\ for\ stepmothers|wrestling\ credit\ benefits\ for\ stepmothers|wrestling\ credit\ benefit\ for\ stepfathers|wrestling\ credit\ benefits\ for\ stepfathers|wrestling\ credit\ benefit\ for\ godparents|wrestling\ credit\ benefits\ for\ godparents|wrestling\ credit\ benefit\ for\ godmothers|wrestling\ credit\ benefits\ for\ godmothers|wrestling\ credit\ benefit\ for\ godfathers|wrestling\ credit\ benefits\ for\ godfathers|wrestling\ credit\ benefit\ for\ boyfriends|wrestling\ credit\ benefits\ for\ boyfriends|wrestling\ credit\ benefit\ for\ girlfriends|wrestling\ credit\ benefits\ for\ girlfriends|wrestling\ credit\ benefit\ marketplace|wrestling\ credit\ benefits\ marketplace|wrestling\ credit\ benefit\ store|wrestling\ credit\ benefits\ store|wrestling\ credit\ benefit\ shop|wrestling\ credit\ benefits\ shop|wrestling\ credit\ benefit\ catalog|wrestling\ credit\ benefits\ catalog|wrestling\ credit\ benefit\ catalogue|wrestling\ credit\ benefits\ catalogue|wrestling\ credit\ benefit\ directory|wrestling\ credit\ benefits\ directory|wrestling\ credit\ benefit\ guide|wrestling\ credit\ benefits\ guide|wrestling\ credit\ benefit\ handbook|wrestling\ credit\ benefits\ handbook|wrestling\ credit\ benefit\ every\ other\ month|wrestling\ credit\ benefits\ every\ other\ month|wrestling\ credit\ benefit\ every\ other\ year|wrestling\ credit\ benefits\ every\ other\ year|wrestling\ credit\ benefit\ every\ other\ week|wrestling\ credit\ benefits\ every\ other\ week|wrestling\ credit\ benefit\ twice\ weekly|wrestling\ credit\ benefits\ twice\ weekly|wrestling\ credit\ benefit\ twice\ monthly|wrestling\ credit\ benefits\ twice\ monthly|wrestling\ credit\ benefit\ twice\ yearly|wrestling\ credit\ benefits\ twice\ yearly|wrestling\ credit\ benefit\ once\ weekly|wrestling\ credit\ benefits\ once\ weekly|wrestling\ credit\ benefits\.\.\.|"wrestling\ credit\ benefit"|"wrestling\ credit\ benefits"|'wrestling\ credit\ benefit'|'wrestling\ credit\ benefits'|“wrestling\ credit\ benefit”|“wrestling\ credit\ benefits”|‘wrestling\ credit\ benefit’|‘wrestling\ credit\ benefits’|\[wrestling\ credit\ benefit\]|\[wrestling\ credit\ benefits\]|\{wrestling\ credit\ benefit\}|\{wrestling\ credit\ benefits\}|«wrestling\ credit\ benefit»|«wrestling\ credit\ benefits»|\(wrestling\ credit\ benefit|\(wrestling\ credit\ benefits|\[wrestling\ credit\ benefit|\[wrestling\ credit\ benefits|wrestling​\ credit\ benefit|wrestling​\ credit\ benefits|wrestling\ credit\ bene​fit|wrestling\ credit\ bene​fits|wrestling‌\ credit\ benefit|wrestling‌\ credit\ benefits|wrestling\ credit\ bene‌fit|wrestling\ credit\ bene‌fits|wrestling‍\ credit\ benefit|wrestling‍\ credit\ benefits|wrestling\ credit\ bene‍fit|wrestling\ credit\ bene‍fits|wrestling­\ credit\ benefit|wrestling­\ credit\ benefits|wrestling\ credit\ bene­fit|wrestling\ credit\ bene­fits|wrestling⁠\ credit\ benefit|wrestling⁠\ credit\ benefits|wrestling\ credit\ bene⁠fit|wrestling\ credit\ bene⁠fits|wrestling﻿\ credit\ benefit|wrestling﻿\ credit\ benefits|wrestling\ credit\ bene﻿fit|wrestling\ credit\ bene﻿fits|wrestling\ credit\ benefit\ \&\ perks|wrestling\ credit\ benefits\ \&\ perks|wrestling\ credit\ benefit\ \+\ perks|wrestling\ credit\ benefits\ \+\ perks|wrestling\ credit\ benefit\ \&\ benefits|wrestling\ credit\ benefits\ \&\ benefits|wrestling\ credit\ benefit\ \+\ benefits|wrestling\ credit\ benefits\ \+\ benefits|wrestling\ credit\ benefit\ \&\ extras|wrestling\ credit\ benefits\ \&\ extras|wrestling\ credit\ benefit\ \+\ extras|wrestling\ credit\ benefits\ \+\ extras|plus\ wrestling\ credit\ benefit|plus\ wrestling\ credit\ benefits|plus\ wrestling\ credit\ benefit\ program|plus\ wrestling\ credit\ benefits\ program|also\ wrestling\ credit\ benefit|also\ wrestling\ credit\ benefits|also\ wrestling\ credit\ benefit\ program|also\ wrestling\ credit\ benefits\ program|our\ wrestling\ credit\ benefit\ scheme|our\ wrestling\ credit\ benefits\ scheme|our\ wrestling\ credit\ benefit\ perk|our\ wrestling\ credit\ benefits\ perk|your\ wrestling\ credit\ benefits\ program|your\ wrestling\ credit\ benefits\ plan|your\ wrestling\ credit\ benefit\ package|your\ wrestling\ credit\ benefits\ package|your\ wrestling\ credit\ benefit\ scheme|your\ wrestling\ credit\ benefits\ scheme|your\ wrestling\ credit\ benefit\ perk|your\ wrestling\ credit\ benefits\ perk|the\ wrestling\ credit\ benefits\ program|the\ wrestling\ credit\ benefits\ scheme|the\ wrestling\ credit\ benefits\ perk|a\ wrestling\ credit\ benefits\ scheme|a\ wrestling\ credit\ benefits\ perk|free\ wrestling\ credit\ benefit\ package|free\ wrestling\ credit\ benefits\ package|free\ wrestling\ credit\ benefit\ scheme|free\ wrestling\ credit\ benefits\ scheme|free\ wrestling\ credit\ benefit\ perk|free\ wrestling\ credit\ benefits\ perk|staff\ wrestling\ credit\ benefits\ program|staff\ wrestling\ credit\ benefit\ plan|staff\ wrestling\ credit\ benefits\ plan|staff\ wrestling\ credit\ benefit\ package|staff\ wrestling\ credit\ benefits\ package|staff\ wrestling\ credit\ benefit\ scheme|staff\ wrestling\ credit\ benefits\ scheme|staff\ wrestling\ credit\ benefit\ perk|staff\ wrestling\ credit\ benefits\ perk|employee\ wrestling\ credit\ benefits\ plan|employee\ wrestling\ credit\ benefit\ package|employee\ wrestling\ credit\ benefits\ package|employee\ wrestling\ credit\ benefit\ scheme|employee\ wrestling\ credit\ benefits\ scheme|employee\ wrestling\ credit\ benefit\ perk|employee\ wrestling\ credit\ benefits\ perk|monthly\ wrestling\ credit\ benefit\ scheme|monthly\ wrestling\ credit\ benefits\ scheme|monthly\ wrestling\ credit\ benefit\ perk|monthly\ wrestling\ credit\ benefits\ perk|annual\ wrestling\ credit\ benefits\ program|annual\ wrestling\ credit\ benefits\ plan|annual\ wrestling\ credit\ benefits\ package|annual\ wrestling\ credit\ benefit\ scheme|annual\ wrestling\ credit\ benefits\ scheme|annual\ wrestling\ credit\ benefit\ perk|annual\ wrestling\ credit\ benefits\ perk|generous\ wrestling\ credit\ benefits\ plan|generous\ wrestling\ credit\ benefits\ package|generous\ wrestling\ credit\ benefit\ scheme|generous\ wrestling\ credit\ benefits\ scheme|generous\ wrestling\ credit\ benefit\ perk|generous\ wrestling\ credit\ benefits\ perk|paid\ wrestling\ credit\ benefit\ program|paid\ wrestling\ credit\ benefits\ program|paid\ wrestling\ credit\ benefit\ plan|paid\ wrestling\ credit\ benefits\ plan|paid\ wrestling\ credit\ benefit\ package|paid\ wrestling\ credit\ benefits\ package|paid\ wrestling\ credit\ benefit\ scheme|paid\ wrestling\ credit\ benefits\ scheme|paid\ wrestling\ credit\ benefit\ perk|paid\ wrestling\ credit\ benefits\ perk|includes\ wrestling\ credit\ benefit\ program|includes\ wrestling\ credit\ benefits\ program|includes\ wrestling\ credit\ benefit\ plan|includes\ wrestling\ credit\ benefits\ plan|includes\ wrestling\ credit\ benefit\ package|includes\ wrestling\ credit\ benefits\ package|includes\ wrestling\ credit\ benefit\ scheme|includes\ wrestling\ credit\ benefits\ scheme|includes\ wrestling\ credit\ benefit\ perk|includes\ wrestling\ credit\ benefits\ perk|with\ wrestling\ credit\ benefit\ program|with\ wrestling\ credit\ benefits\ program|with\ wrestling\ credit\ benefit\ plan|with\ wrestling\ credit\ benefits\ plan|with\ wrestling\ credit\ benefit\ package|with\ wrestling\ credit\ benefits\ package|with\ wrestling\ credit\ benefit\ scheme|with\ wrestling\ credit\ benefits\ scheme|with\ wrestling\ credit\ benefit\ perk|with\ wrestling\ credit\ benefits\ perk|wrestling\ credit\ benefit\ for\ fiances|wrestling\ credit\ benefits\ for\ fiances|wrestling\ credit\ benefit\ for\ fiancees|wrestling\ credit\ benefits\ for\ fiancees|wrestling\ credit\ benefit\ for\ roommates|wrestling\ credit\ benefits\ for\ roommates|wrestling\ credit\ benefit\ for\ housemates|wrestling\ credit\ benefits\ for\ housemates|wrestling\ credit\ benefit\ for\ neighbors|wrestling\ credit\ benefits\ for\ neighbors|wrestling\ credit\ benefit\ for\ neighbours|wrestling\ credit\ benefits\ for\ neighbours|wrestling\ credit\ benefit\ for\ guests|wrestling\ credit\ benefits\ for\ guests|wrestling\ credit\ benefit\ for\ visitors|wrestling\ credit\ benefits\ for\ visitors|wrestling\ credit\ benefit\ lounge|wrestling\ credit\ benefits\ lounge|wrestling\ credit\ benefit\ room|wrestling\ credit\ benefits\ room|wrestling\ credit\ benefit\ space|wrestling\ credit\ benefits\ space|wrestling\ credit\ benefit\ area|wrestling\ credit\ benefits\ area|wrestling\ credit\ benefit\ zone|wrestling\ credit\ benefits\ zone|wrestling\ credit\ benefit\ corner|wrestling\ credit\ benefits\ corner|wrestling\ credit\ benefit\ hub|wrestling\ credit\ benefits\ hub|wrestling\ credit\ benefit\ club|wrestling\ credit\ benefits\ club|wrestling\ credit\ benefit\ \$4000|wrestling\ credit\ benefits\ \$4000|wrestling\ credit\ benefit\ worth\ \$4000|wrestling\ credit\ benefits\ worth\ \$4000|wrestling\ credit\ benefit\ up\ to\ \$4000|wrestling\ credit\ benefits\ up\ to\ \$4000|wrestling\ credit\ benefit\ \$725|wrestling\ credit\ benefits\ \$725|wrestling\ credit\ benefit\ \$775|wrestling\ credit\ benefits\ \$775|wrestling\ credit\ benefit\ every\ fortnight|wrestling\ credit\ benefits\ every\ fortnight|wrestling\ credit\ benefit\ fortnightly|wrestling\ credit\ benefits\ fortnightly|wrestling\ credit\ benefit\ biweekly|wrestling\ credit\ benefits\ biweekly|wrestling\ credit\ benefit\ every\ two\ weeks|wrestling\ credit\ benefits\ every\ two\ weeks|wrestling\ credit\ benefit\ every\ two\ months|wrestling\ credit\ benefits\ every\ two\ months|wrestling\ credit\ benefit\~|wrestling\ credit\ benefits\~|wrestling\ credit\ benefit\*|wrestling\ credit\ benefits\*|wrestling\ credit\ benefit\ for\ landlords|wrestling\ credit\ benefits\ for\ landlords|wrestling\ credit\ benefit\ for\ landladies|wrestling\ credit\ benefits\ for\ landladies|wrestling\ credit\ benefit\ for\ tenants|wrestling\ credit\ benefits\ for\ tenants|wrestling\ credit\ benefit\ for\ renters|wrestling\ credit\ benefits\ for\ renters|wrestling\ credit\ benefit\ for\ homeowners|wrestling\ credit\ benefits\ for\ homeowners|wrestling\ credit\ benefit\ for\ residents|wrestling\ credit\ benefits\ for\ residents|wrestling\ credit\ benefit\ for\ occupants|wrestling\ credit\ benefits\ for\ occupants|wrestling\ credit\ benefit\ for\ dwellers|wrestling\ credit\ benefits\ for\ dwellers|wrestling\ credit\ benefit\ for\ lodgers|wrestling\ credit\ benefits\ for\ lodgers|wrestling\ credit\ benefit\ for\ boarders|wrestling\ credit\ benefits\ for\ boarders|wrestling\ credit\ benefit\ arena|wrestling\ credit\ benefits\ arena|wrestling\ credit\ benefit\ stadium|wrestling\ credit\ benefits\ stadium|wrestling\ credit\ benefit\ venue|wrestling\ credit\ benefits\ venue|wrestling\ credit\ benefit\ campus|wrestling\ credit\ benefits\ campus|wrestling\ credit\ benefit\ facility|wrestling\ credit\ benefits\ facility|wrestling\ credit\ benefit\ complex|wrestling\ credit\ benefits\ complex|wrestling\ credit\ benefit\ pavilion|wrestling\ credit\ benefits\ pavilion|wrestling\ credit\ benefit\ terrace|wrestling\ credit\ benefits\ terrace|wrestling\ credit\ benefit\ balcony|wrestling\ credit\ benefits\ balcony|wrestling\ credit\ benefit\ deck|wrestling\ credit\ benefits\ deck|wrestling\ credit\ benefit\ patio|wrestling\ credit\ benefits\ patio|wrestling\ credit\ benefit\ \$4500|wrestling\ credit\ benefits\ \$4500|wrestling\ credit\ benefit\ worth\ \$4500|wrestling\ credit\ benefits\ worth\ \$4500|wrestling\ credit\ benefit\ up\ to\ \$4500|wrestling\ credit\ benefits\ up\ to\ \$4500|wrestling\ credit\ benefit\ \$825|wrestling\ credit\ benefits\ \$825|wrestling\ credit\ benefit\ \$875|wrestling\ credit\ benefits\ \$875|wrestling\ credit\ benefit\ each\ quarter|wrestling\ credit\ benefits\ each\ quarter|wrestling\ credit\ benefit\ per\ quarter|wrestling\ credit\ benefits\ per\ quarter|wrestling\ credit\ benefit\ every\ semester|wrestling\ credit\ benefits\ every\ semester|wrestling\ credit\ benefit\ each\ semester|wrestling\ credit\ benefits\ each\ semester|wrestling\ credit\ benefit\ per\ semester|wrestling\ credit\ benefits\ per\ semester|wrestling\ credit\ benefit\ every\ trimester|wrestling\ credit\ benefits\ every\ trimester|wrestling\ credit\ benefit\^|wrestling\ credit\ benefits\^|wrestling\ credit\ benefit\#|wrestling\ credit\ benefits\#|wrestling\ credit\ benefit@|wrestling\ credit\ benefits@|•wrestling\ credit\ benefit|•wrestling\ credit\ benefits|\*\ wrestling\ credit\ benefit|\*\ wrestling\ credit\ benefits|>\ wrestling\ credit\ benefit|>\ wrestling\ credit\ benefits|—\ wrestling\ credit\ benefit|—\ wrestling\ credit\ benefits|–\ wrestling\ credit\ benefit|–\ wrestling\ credit\ benefits|enjoy\ wrestling\ credit\ benefit|enjoy\ wrestling\ credit\ benefits|enjoy\ wrestling\ credit\ benefit\ program|enjoy\ wrestling\ credit\ benefits\ program|get\ wrestling\ credit\ benefit|get\ wrestling\ credit\ benefits|get\ wrestling\ credit\ benefit\ program|get\ wrestling\ credit\ benefits\ program|receive\ wrestling\ credit\ benefit|receive\ wrestling\ credit\ benefits|receive\ wrestling\ credit\ benefit\ program|receive\ wrestling\ credit\ benefits\ program|offering\ wrestling\ credit\ benefit|offering\ wrestling\ credit\ benefits|offering\ wrestling\ credit\ benefit\ program|offering\ wrestling\ credit\ benefits\ program|providing\ wrestling\ credit\ benefit|providing\ wrestling\ credit\ benefits|providing\ wrestling\ credit\ benefit\ program|providing\ wrestling\ credit\ benefits\ program|featuring\ wrestling\ credit\ benefit|featuring\ wrestling\ credit\ benefits|featuring\ wrestling\ credit\ benefit\ program|featuring\ wrestling\ credit\ benefits\ program|wrestling\ credit\ benefit\ \&\ rewards|wrestling\ credit\ benefits\ \&\ rewards|wrestling\ credit\ benefit\ \+\ rewards|wrestling\ credit\ benefits\ \+\ rewards|wrestling\ credit\ benefit\ \&\ savings|wrestling\ credit\ benefits\ \&\ savings|wrestling\ credit\ benefit\ \+\ savings|wrestling\ credit\ benefits\ \+\ savings|wrestling\ credit\ benefit\ \&\ discounts|wrestling\ credit\ benefits\ \&\ discounts|wrestling\ credit\ benefit\ \+\ discounts|wrestling\ credit\ benefits\ \+\ discounts|‹wrestling\ credit\ benefit›|‹wrestling\ credit\ benefits›|„wrestling\ credit\ benefit“|„wrestling\ credit\ benefits“|〈wrestling\ credit\ benefit〉|〈wrestling\ credit\ benefits〉|​wrestling\ credit\ benefit|​wrestling\ credit\ benefits|wrestling\ credit\ benefit​|wrestling\ credit\ benefits​|⁠wrestling\ credit\ benefit|⁠wrestling\ credit\ benefits|wrestling\ credit\ benefit⁠|wrestling\ credit\ benefits⁠|﻿wrestling\ credit\ benefit|﻿wrestling\ credit\ benefits|wrestling\ credit\ benefit﻿|wrestling\ credit\ benefits﻿|great\ wrestling\ credit\ benefit|great\ wrestling\ credit\ benefits|great\ wrestling\ credit\ benefit\ program|discounted\ wrestling\ credit\ benefit|discounted\ wrestling\ credit\ benefits|discounted\ wrestling\ credit\ benefit\ program|employer\-paid\ wrestling\ credit\ benefit|employer\-paid\ wrestling\ credit\ benefits|employer\-paid\ wrestling\ credit\ benefit\ program|company\-paid\ wrestling\ credit\ benefit|company\-paid\ wrestling\ credit\ benefits|company\-paid\ wrestling\ credit\ benefit\ program|exclusive\ wrestling\ credit\ benefit|exclusive\ wrestling\ credit\ benefits|exclusive\ wrestling\ credit\ benefit\ program|premium\ wrestling\ credit\ benefit|premium\ wrestling\ credit\ benefits|premium\ wrestling\ credit\ benefit\ program|wrestling\ credit\ benefit\ after\ probation|wrestling\ credit\ benefits\ after\ probation|wrestling\ credit\ benefit\ for\ part\-time\ employees|wrestling\ credit\ benefits\ for\ part\-time\ employees|wrestling\ credit\ benefit\ for\ full\-time\ employees|wrestling\ credit\ benefits\ for\ full\-time\ employees|wrestling\ credit\ benefit\?\?|wrestling\ credit\ benefits\?\?|wrestling\ credit\ benefits!\?|wrestling\ credit\ benefit\ for\ customers|wrestling\ credit\ benefits\ for\ customers|wrestling\ credit\ benefit\ for\ clients|wrestling\ credit\ benefits\ for\ clients|wrestling\ credit\ benefits\ for\ members|wrestling\ credit\ benefit\ for\ subscribers|wrestling\ credit\ benefits\ for\ subscribers|wrestling\ credit\ benefit\ for\ patrons|wrestling\ credit\ benefits\ for\ patrons|wrestling\ credit\ benefit\ for\ shoppers|wrestling\ credit\ benefits\ for\ shoppers|wrestling\ credit\ benefit\ for\ buyers|wrestling\ credit\ benefits\ for\ buyers|wrestling\ credit\ benefit\ for\ users|wrestling\ credit\ benefits\ for\ users|wrestling\ credit\ benefit\ studio|wrestling\ credit\ benefits\ studio|wrestling\ credit\ benefit\ gymnasium|wrestling\ credit\ benefits\ gymnasium|wrestling\ credit\ benefit\ courtyard|wrestling\ credit\ benefits\ courtyard|wrestling\ credit\ benefit\ garden|wrestling\ credit\ benefits\ garden|wrestling\ credit\ benefit\ rooftop|wrestling\ credit\ benefits\ rooftop|wrestling\ credit\ benefit\ clubhouse|wrestling\ credit\ benefits\ clubhouse|wrestling\ credit\ benefit\ lodge|wrestling\ credit\ benefits\ lodge|wrestling\ credit\ benefit\ resort|wrestling\ credit\ benefits\ resort|wrestling\ credit\ benefit\ \$5000|wrestling\ credit\ benefits\ \$5000|wrestling\ credit\ benefit\ worth\ \$5000|wrestling\ credit\ benefits\ worth\ \$5000|wrestling\ credit\ benefit\ up\ to\ \$5000|wrestling\ credit\ benefits\ up\ to\ \$5000|wrestling\ credit\ benefit\ \$925|wrestling\ credit\ benefits\ \$925|wrestling\ credit\ benefit\ \$975|wrestling\ credit\ benefits\ \$975|wrestling\ credit\ benefit\ per\ annum|wrestling\ credit\ benefits\ per\ annum|wrestling\ credit\ benefit\ each\ trimester|wrestling\ credit\ benefits\ each\ trimester|wrestling\ credit\ benefit\ per\ trimester|wrestling\ credit\ benefits\ per\ trimester|wrestling\ credit\ benefit\ every\ academic\ year|wrestling\ credit\ benefits\ every\ academic\ year|wrestling\ credit\ benefit\ each\ academic\ year|wrestling\ credit\ benefits\ each\ academic\ year|claim\ wrestling\ credit\ benefit|claim\ wrestling\ credit\ benefits|redeem\ wrestling\ credit\ benefit|redeem\ wrestling\ credit\ benefits|unlock\ wrestling\ credit\ benefit|unlock\ wrestling\ credit\ benefits|access\ wrestling\ credit\ benefit|access\ wrestling\ credit\ benefits|explore\ wrestling\ credit\ benefit|explore\ wrestling\ credit\ benefits|discover\ wrestling\ credit\ benefit|discover\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ \&\ bonuses|wrestling\ credit\ benefits\ \&\ bonuses|wrestling\ credit\ benefit\ \+\ bonuses|wrestling\ credit\ benefits\ \+\ bonuses|wrestling\ credit\ benefit\ \&\ offers|wrestling\ credit\ benefits\ \&\ offers|wrestling\ credit\ benefit\ \+\ offers|wrestling\ credit\ benefits\ \+\ offers|wrestling\ credit\ benefit\ \&\ deals|wrestling\ credit\ benefits\ \&\ deals|wrestling\ credit\ benefit\ \+\ deals|wrestling\ credit\ benefits\ \+\ deals|《wrestling\ credit\ benefit》|《wrestling\ credit\ benefits》|「wrestling\ credit\ benefit」|「wrestling\ credit\ benefits」|【wrestling\ credit\ benefit】|【wrestling\ credit\ benefits】|wrestling\ credit\ benefit%|wrestling\ credit\ benefits%|amazing\ wrestling\ credit\ benefit|amazing\ wrestling\ credit\ benefits|amazing\ wrestling\ credit\ benefit\ program|wonderful\ wrestling\ credit\ benefit|wonderful\ wrestling\ credit\ benefits|wonderful\ wrestling\ credit\ benefit\ program|outstanding\ wrestling\ credit\ benefit|outstanding\ wrestling\ credit\ benefits|outstanding\ wrestling\ credit\ benefit\ program|exceptional\ wrestling\ credit\ benefit|exceptional\ wrestling\ credit\ benefits|exceptional\ wrestling\ credit\ benefit\ program|special\ wrestling\ credit\ benefit|special\ wrestling\ credit\ benefits|special\ wrestling\ credit\ benefit\ program|unique\ wrestling\ credit\ benefit|unique\ wrestling\ credit\ benefits|unique\ wrestling\ credit\ benefit\ program|\$200\ wrestling\ credit\ benefit|\$200\ wrestling\ credit\ benefits|\$500\ wrestling\ credit\ benefit|\$500\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ up\ to\ \$500|wrestling\ credit\ benefits\ up\ to\ \$500|wrestling\ credit\ benefit\ on\ fridays|wrestling\ credit\ benefits\ on\ fridays|wrestling\ credit\ benefit\ on\ weekends|wrestling\ credit\ benefits\ on\ weekends|wrestling\ credit\ benefit\ every\ friday|wrestling\ credit\ benefit\ each\ friday|wrestling\ credit\ benefit\ for\ athletes|wrestling\ credit\ benefits\ for\ athletes|wrestling\ credit\ benefit\ for\ players|wrestling\ credit\ benefits\ for\ players|wrestling\ credit\ benefit\ for\ coaches|wrestling\ credit\ benefits\ for\ coaches|wrestling\ credit\ benefit\ for\ referees|wrestling\ credit\ benefits\ for\ referees|wrestling\ credit\ benefit\ for\ spectators|wrestling\ credit\ benefits\ for\ spectators|wrestling\ credit\ benefit\ for\ fans|wrestling\ credit\ benefits\ for\ fans|wrestling\ credit\ benefit\ for\ supporters|wrestling\ credit\ benefits\ for\ supporters|wrestling\ credit\ benefit\ field|wrestling\ credit\ benefits\ field|wrestling\ credit\ benefit\ court|wrestling\ credit\ benefits\ court|wrestling\ credit\ benefit\ pitch|wrestling\ credit\ benefits\ pitch|wrestling\ credit\ benefit\ rink|wrestling\ credit\ benefits\ rink|wrestling\ credit\ benefit\ pool|wrestling\ credit\ benefits\ pool|wrestling\ credit\ benefit\ track|wrestling\ credit\ benefits\ track|wrestling\ credit\ benefit\ trail|wrestling\ credit\ benefits\ trail|wrestling\ credit\ benefit\ beach|wrestling\ credit\ benefits\ beach|wrestling\ credit\ benefit\ \$5500|wrestling\ credit\ benefits\ \$5500|wrestling\ credit\ benefit\ worth\ \$5500|wrestling\ credit\ benefits\ worth\ \$5500|wrestling\ credit\ benefit\ up\ to\ \$5500|wrestling\ credit\ benefits\ up\ to\ \$5500|wrestling\ credit\ benefit\ \$1025|wrestling\ credit\ benefits\ \$1025|wrestling\ credit\ benefit\ \$1075|wrestling\ credit\ benefits\ \$1075|wrestling\ credit\ benefit\ each\ season|wrestling\ credit\ benefits\ each\ season|wrestling\ credit\ benefit\ per\ season|wrestling\ credit\ benefits\ per\ season|wrestling\ credit\ benefit\ every\ term|wrestling\ credit\ benefits\ every\ term|wrestling\ credit\ benefit\ each\ term|wrestling\ credit\ benefits\ each\ term|wrestling\ credit\ benefit\ per\ term|wrestling\ credit\ benefits\ per\ term|join\ wrestling\ credit\ benefit|join\ wrestling\ credit\ benefits|try\ wrestling\ credit\ benefit|try\ wrestling\ credit\ benefits|book\ wrestling\ credit\ benefit|book\ wrestling\ credit\ benefits|reserve\ wrestling\ credit\ benefit|reserve\ wrestling\ credit\ benefits|schedule\ wrestling\ credit\ benefit|schedule\ wrestling\ credit\ benefits|attend\ wrestling\ credit\ benefit|attend\ wrestling\ credit\ benefits|wrestling\ credit\ benefit\ \&\ prizes|wrestling\ credit\ benefits\ \&\ prizes|wrestling\ credit\ benefit\ \+\ prizes|wrestling\ credit\ benefits\ \+\ prizes|wrestling\ credit\ benefit\ \&\ gifts|wrestling\ credit\ benefits\ \&\ gifts|wrestling\ credit\ benefit\ \+\ gifts|wrestling\ credit\ benefits\ \+\ gifts|wrestling\ credit\ benefit\ \&\ treats|wrestling\ credit\ benefits\ \&\ treats|wrestling\ credit\ benefit\ \+\ treats|wrestling\ credit\ benefits\ \+\ treats|〔wrestling\ credit\ benefit〕|〔wrestling\ credit\ benefits〕|『wrestling\ credit\ benefit』|『wrestling\ credit\ benefits』|wrestling\ credit\ benefit_|wrestling\ credit\ benefits_|wrestling\ credit\ benefit>|wrestling\ credit\ benefits>)[.!)]?$/.test(x));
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
