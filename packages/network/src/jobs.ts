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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ program|tenpins\ allowance\ provided\ benefit|tenpins\ allowance\ allowance\ benefit|tenpins\ allowance\ stipend\ benefit|tenpins\ allowance\ coverage\ benefit|tenpins\ allowance\ perk\ benefit\ program|tenpins\ allowance\ access\ benefit\ program|tenpins\ allowance\ benefit\ provided|employee\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ included|tenpins\ allowance\ benefit\ package|includes\ tenpins\ allowance\ benefit|free\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\-program|tenpins\-allowance\ benefit\-program|tenpins\ allowance\ benefit\ plan|tenpins\ allowance\ benefit\ offered|tenpins\ allowance\ benefits\ program|tenpins\ allowance\-benefit|tenpins\-allowance\ benefit|tenpins\-allowance\-benefit|tenpins\ allowance\-benefit\ program|tenpins\ allowance\ benefits\ package|employee\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefits\ included|tenpins\-allowance\ benefits|tenpins\ allowance\ benefits\ plan|tenpins\ allowance\ benefits\ offered|includes\ tenpins\ allowance\ benefits|free\ tenpins\ allowance\ benefits|a\ tenpins\ allowance\ benefit|the\ tenpins\ allowance\ benefit|\(tenpins\ allowance\ benefit\)|tenpins\ allowance\ benefit\?|tenpins\ allowance\ benefit:|tenpins–allowance\ benefit|a\ tenpins\ allowance\ benefits|the\ tenpins\ allowance\ benefits|free\ tenpins\ allowance\ benefits\ program|free\ tenpins\ allowance\ benefit\ program|tenpins\ allowance\ benefit\ available|tenpins\ allowance\ benefits\ available|our\ tenpins\ allowance\ benefit|with\ tenpins\ allowance\ benefit|tenpins\ allowance–benefit|tenpins\ allowance\ benefit\ for\ employees|tenpins\ allowance\ benefits\ for\ employees|tenpins\ allowance\ benefit\ for\ staff|tenpins\ allowance\ benefits\ for\ staff|tenpins\ allowance\ benefit\ for\ all\ staff|tenpins\ allowance\ benefits\ for\ all\ staff|tenpins—allowance\ benefit|tenpins\ allowance—benefit|tenpins—allowance\ benefits|tenpins\ allowance—benefits|tenpins–allowance\ benefits|tenpins\ allowance–benefits|tenpins\ allowance\-benefits|tenpins\-allowance\-benefits|tenpins\ allowance\-benefits\ program|tenpins\-allowance\ benefits\ program|tenpins\ allowance\ benefit\ for\ all\ employees|tenpins\ allowance\ benefits\ for\ all\ employees|tenpins\-allowance\ benefit\ program|tenpins\-allowance\ benefit\ plan|tenpins\-allowance\ benefits\ plan|tenpins\ allowance\ benefit\ programs|tenpins\ allowance\ benefits\ programs|tenpins\ allowance\ benefits\-program|tenpins–allowance\ benefit\ program|tenpins—allowance\ benefit\ program|a\ tenpins\ allowance\ benefit\ program|the\ tenpins\ allowance\ benefit\ program|a\ tenpins\ allowance\ benefits\ program|tenpins–allowance–benefit|tenpins–allowance–benefits|tenpins—allowance—benefit|tenpins\ allowance\ benefit\ for\ team|tenpins\ allowance\ benefits\ for\ team|tenpins\ allowance\ benefit\ for\ the\ team|tenpins\ allowance\ benefits\ for\ the\ team|including\ tenpins\ allowance\ benefit|including\ tenpins\ allowance\ benefits|includes\ a\ tenpins\ allowance\ benefit|includes\ the\ tenpins\ allowance\ benefit|including\ a\ tenpins\ allowance\ benefit|including\ the\ tenpins\ allowance\ benefit|your\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ packages|tenpins\ allowance\ benefit\ plans|tenpins\ allowance\ benefits\ packages|tenpins\ allowance\ benefits\ plans|tenpins\ allowance\ benefit\ for\ everyone|tenpins\ allowance\ benefits\ for\ everyone|tenpins\ allowance\ benefit\ for\ members|tenpins\ allowance\ benefit\ for\ workers|tenpins—allowance—benefits|tenpins\ allowance\ benefit\ for\ colleagues|tenpins\ allowance\ benefit\ for\ teammates|tenpins\ allowance\ benefits\ for\ teammates|tenpins\ allowance\ benefits\ for\ workers|tenpins\ allowance\ benefit\ for\ personnel|tenpins\ allowance\ benefits\ for\ personnel|tenpins\ allowance\ benefit\ program\ for\ employees|tenpins\ allowance\ benefits\ program\ for\ employees|tenpins\ allowance\ benefit\ plan\ for\ staff|tenpins\ allowance\ benefits\ plan\ for\ staff|tenpins\ allowance\ benefit\ program\ for\ staff|tenpins\ allowance\ benefit\ plan\ for\ employees|tenpins\ allowance\ benefits\ program\ for\ staff|tenpins\ allowance\ benefits\ plan\ for\ employees|tenpins\ allowance\ benefit\ for\ our\ staff|tenpins\ allowance\ benefits\ for\ our\ staff|tenpins\ allowance\ benefit\ for\ our\ team|tenpins\ allowance\ benefits\ for\ our\ team|tenpins\ allowance\ benefit\ for\ our\ employees|employee\ tenpins\ allowance\ benefit\ program|employee\ tenpins\ allowance\ benefits\ program|employee\ tenpins\ allowance\ benefit\ plan|employees\ tenpins\ allowance\ benefit\ program|staff\ tenpins\ allowance\ benefit\ program|monthly\ tenpins\ allowance\ benefit|monthly\ tenpins\ allowance\ benefits|monthly\ tenpins\ allowance\ benefit\ program|monthly\ tenpins\ allowance\ benefits\ program|monthly\ tenpins\ allowance\ benefit\ plan|monthly\ tenpins\ allowance\ benefits\ plan|free\ tenpins\ allowance\ benefit\ plan|free\ tenpins\ allowance\ benefits\ plan|tenpins\ allowance\ benefit\ plan\ provided|tenpins\ allowance\ benefits\ plan\ provided|tenpins\ allowance\ benefit\ program\ provided|tenpins\ allowance\ benefit\ package\ provided|our\ tenpins\ allowance\ benefits|tenpins\-allowance\ benefit\ for\ staff|tenpins\-allowance\ benefits\ for\ staff|tenpins\-allowance\ benefit\ for\ employees|tenpins\-allowance\ benefit\ for\ team|tenpins\-allowance\ benefit\ for\ all\ employees|tenpins\-allowance\ benefit\ for\ all\ staff|tenpins\ allowance\ benefit\ for\ contractors|tenpins\ allowance\ benefits\ for\ contractors|tenpins\ allowance\ benefit\ scheme|tenpins\ allowance\ benefits\ scheme|a\ tenpins\-allowance\-benefit|a\ tenpins\-allowance\ benefit|a\ tenpins\ allowance\-benefit|the\ tenpins\-allowance\-benefit|the\ tenpins\-allowance\ benefits|the\ tenpins\ allowance\-benefits|the\ tenpins\-allowance\-benefits|tenpins\-allowance\ benefits\ programs|tenpins\-allowance\-benefits\ programs|tenpins\ allowance\-benefits\ programs|annual\ tenpins\ allowance\ benefit|annual\ tenpins\ allowance\ benefits|annual\ tenpins\ allowance\ benefit\ program|annual\ tenpins\ allowance\ benefit\ plan|tenpins\ allowance\ benefit\ for\ interns|tenpins\ allowance\ benefits\ for\ interns|tenpins\ allowance\ benefit\ program\ for\ interns|generous\ tenpins\ allowance\ benefit|generous\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ for\ you|tenpins\ allowance\ benefits\ for\ you|with\ a\ tenpins\ allowance\ benefit|with\ a\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ program\ for\ team|tenpins\ allowance\ benefits\ program\ for\ team|tenpins\ allowance\ benefit\ plan\ for\ team|tenpins\ allowance\ benefits\ plan\ for\ team|tenpins\ allowance\ benefit\ program\ for\ the\ team|tenpins\ allowance\ benefit\ plan\ for\ the\ team|tenpins\ allowance\ benefit\ program\ for\ our\ team|tenpins\ allowance\ benefit\ plan\ for\ our\ team|tenpins\ allowance\ benefit\ package\ for\ team|tenpins\ allowance\ benefits\ package\ for\ team|tenpins\ allowance\ benefit\ programs\ for\ team|tenpins\ allowance\ benefit\ plans\ for\ team|tenpins\ allowance\ benefit\ for\ new\ hires|tenpins\ allowance\ benefits\ for\ new\ hires|tenpins\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ tenpins\ allowance\ benefit|quarterly\ tenpins\ allowance\ benefits|quarterly\ tenpins\ allowance\ benefit\ program|quarterly\ tenpins\ allowance\ benefit\ plan|tenpins\ allowances\ benefit|tenpins\ allowances\ benefits|tenpins\ allowance\ benefit\ monthly|tenpins\ allowance\ benefits\ monthly|wellness\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\.\.\.|tenpins\ allowance\ benefit\ program\ for\ all\ employees|tenpins\ allowance\ benefit\ plan\ for\ all\ staff|tenpins\ allowance\ benefit\ package\ for\ employees|tenpins\ allowance\ benefit\ program\ for\ contractors|tenpins\ allowance\ benefit\ scheme\ for\ employees|tenpins\ allowance\ benefit\ for\ all\ team\ members|tenpins\ allowance\ benefit\ available\ for\ employees|tenpins\ allowance\ benefit\ included\ for\ staff|tenpins\ allowance\ benefit\ stipend|tenpins\ allowance\ benefit\ of\ \$100|tenpins\ allowance\ benefits\ program\ for\ all\ employees|tenpins\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ tenpins\ allowance\ benefit|free\ monthly\ tenpins\ allowance\ benefits|monthly\ free\ tenpins\ allowance\ benefit|free\ weekly\ tenpins\ allowance\ benefit|free\ annual\ tenpins\ allowance\ benefit|free\ quarterly\ tenpins\ allowance\ benefit|weekly\ tenpins\ allowance\ benefit|weekly\ tenpins\ allowance\ benefits|daily\ tenpins\ allowance\ benefit|daily\ tenpins\ allowance\ benefits|generous\ tenpins\ allowance\ benefit\ program|generous\ tenpins\ allowance\ benefits\ program|generous\ tenpins\ allowance\ benefit\ plan|generous\ tenpins\ allowance\ benefit\ package|monthly\ tenpins\ allowance\ benefit\ package|monthly\ tenpins\ allowance\ benefits\ package|annual\ tenpins\ allowance\ benefit\ package|quarterly\ tenpins\ allowance\ benefit\ package|weekly\ tenpins\ allowance\ benefit\ package|monthly\ tenpins\ allowance\ stipend\ benefit|tenpins\ allowance\ benefit\ entitlement|tenpins\ allowance\ benefits\ entitlement|tenpins\ allowance\ benefit\ offer|tenpins\ allowance\ benefits\ offer|tenpins\ allowance\ benefit\ perk|tenpins\ allowance\ benefits\ perk|tenpins\ allowance\ benefit\ available\ for\ staff|tenpins\ allowance\ benefit\ \(included\)|tenpins\ allowance\ benefits\ \(included\)|free\ tenpins\ allowance\ benefit\ for\ staff|free\ tenpins\ allowance\ benefits\ for\ staff|free\ tenpins\ allowance\ benefit\ for\ employees|free\ tenpins\ allowance\ benefits\ for\ employees|free\ tenpins\ allowance\ benefit\ for\ team|free\ tenpins\ allowance\ benefit\ for\ all\ staff|free\ tenpins\ allowance\ benefit\ for\ our\ staff|free\ tenpins\ allowance\ benefit\ for\ our\ team|our\ tenpins\ allowance\ benefit\ program|our\ tenpins\ allowance\ benefits\ program|our\ tenpins\ allowance\ benefit\ plan|our\ tenpins\ allowance\ benefits\ plan|our\ tenpins\ allowance\ benefit\ package|our\ tenpins\ allowance\ benefits\ package|your\ tenpins\ allowance\ benefit\ program|your\ tenpins\ allowance\ benefit\ plan|tenpins\ allowance\ benefit\ for\ remote\ staff|tenpins\ allowance\ benefits\ for\ remote\ staff|tenpins\ allowance\ benefit\ for\ remote\ employees|tenpins\ allowance\ benefits\ for\ remote\ employees|tenpins\ allowance\ benefit\ for\ remote\ team|tenpins\ allowance\ benefit\ for\ remote\ workers|tenpins\ allowance\ benefit\ for\ remote\ team\ members|remote\ tenpins\ allowance\ benefit|remote\ tenpins\ allowance\ benefits|remote\ tenpins\ allowance\ benefit\ program|tenpins\ allowance\ benefit\ for\ hybrid\ staff|tenpins\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ for\ on\-site\ staff|staff\ tenpins\ allowance\ benefit|staff\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ schemes|tenpins\ allowance\ benefits\ schemes|tenpins\ allowance\ benefit\ of\ \$50|tenpins\ allowance\ benefits\ of\ \$50|tenpins\ allowance\ benefit\ of\ \$25|tenpins\ allowance\ benefit\ of\ \$200|monthly\ free\ tenpins\ allowance\ benefits|free\ monthly\ tenpins\ allowance\ benefit\ program|with\ tenpins\ allowance\ benefits|with\ the\ tenpins\ allowance\ benefit|with\ the\ tenpins\ allowance\ benefits|our\ tenpins\ allowance\ benefit\ for\ staff|our\ tenpins\ allowance\ benefits\ for\ staff|our\ tenpins\ allowance\ benefit\ for\ employees|our\ tenpins\ allowance\ benefit\ for\ team|your\ tenpins\ allowance\ benefit\ for\ staff|tenpins\ allowance\ benefits\ provided|tenpins\ allowance\ benefit\ provided\ for\ staff|weekly\ tenpins\ allowance\ benefit\ program|weekly\ tenpins\ allowance\ benefits\ program|weekly\ tenpins\ allowance\ benefit\ plan|daily\ tenpins\ allowance\ benefit\ program|tenpins\ allowance\ benefit\ for\ part\-timers|tenpins\ allowance\ benefits\ for\ part\-timers|tenpins\ allowance\ benefit\ for\ part\-time\ staff|tenpins\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ tenpins\ allowance\ benefit|complimentary\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ for\ vendors|tenpins\ allowance\ benefits\ for\ vendors|tenpins\ allowance\ benefit\ onsite|tenpins\ allowance\ benefits\ onsite|tenpins\ allowance\ benefit\ on\-site|tenpins\ allowance\ benefit\ for\ seasonal\ staff|tenpins\ allowance\ benefits\ for\ seasonal\ staff|tenpins\ allowance\ benefit\ for\ temporary\ staff|tenpins\ allowance\ benefits\ for\ temporary\ staff|tenpins\ allowance\ benefit\ for\ contract\ staff|tenpins\ allowance\ benefits\ for\ contract\ staff|tenpins\ allowance\ benefits\ for\ on\-site\ staff|tenpins\ allowance\ benefits\ for\ on\-site\ employees|tenpins\ allowance\ benefits\ for\ hybrid\ staff|tenpins\ allowance\ benefits\ for\ hybrid\ employees|tenpins\ allowance\ benefit\ for\ hybrid\ team|tenpins\ allowance\ benefits\ for\ hybrid\ team|tenpins\ allowance\ benefits\ for\ remote\ workers|tenpins\ allowance\ benefit\ for\ on\-site\ team|tenpins\ allowance\ benefits\ for\ on\-site\ team|tenpins\ allowance\ benefit\ for\ on\-site\ workers|tenpins\ allowance\ benefits\ for\ on\-site\ workers|tenpins\ allowance\ benefit\ included\ for\ everyone|tenpins\ allowance\ benefits\ included\ for\ everyone|tenpins\ allowance\ benefit\ \(free\)|tenpins\ allowance\ benefits\ \(free\)|tenpins\ allowance\ benefit\ for\ seasonal\ employees|tenpins\ allowance\ benefit\ for\ temporary\ employees|seasonal\ tenpins\ allowance\ benefit|temporary\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ for\ seasonal\ workers|tenpins\ allowance\ benefits\ for\ seasonal\ workers|tenpins\ allowance\ benefit\ for\ contract\ workers|tenpins\ allowance\ benefits\ for\ contract\ workers|tenpins\ allowance\ benefit\ for\ hybrid\ workers|tenpins\ allowance\ benefits\ for\ hybrid\ workers|tenpins\ allowance\ benefit\ for\ all\ workers|tenpins\ allowance\ benefits\ for\ all\ workers|tenpins\ allowance\ benefit\ options|tenpins\ allowance\ benefits\ options|tenpins\ allowance\ benefit\ option|tenpins\ allowance\ benefit\ for\ volunteers|tenpins\ allowance\ benefits\ for\ volunteers|tenpins\ allowance\ benefits\?|tenpins\ allowance\ benefits:|tenpins\ allowance\ benefits\.|tenpins\ allowance\ benefits!|tenpins\ allowance\ benefits\)|tenpins\ allowance\ benefit\ included\ for\ all|employees\ tenpins\ allowance\ benefit|employees\ tenpins\ allowance\ benefits|a\ tenpins\ allowance\ benefit\ for\ employees|a\ tenpins\ allowance\ benefit\ for\ staff|the\ tenpins\ allowance\ benefit\ for\ employees|the\ tenpins\ allowance\ benefit\ for\ staff|tenpins\ allowance\ benefit\ for\ the\ whole\ team|tenpins\ allowance\ benefits\ for\ the\ whole\ team|tenpins\ allowance\ benefit\ for\ everybody|tenpins\ allowance\ benefits\ for\ everybody|paid\ tenpins\ allowance\ benefit|paid\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ reimbursement|tenpins\ allowance\ benefits\ reimbursement|tenpins\ allowance\ benefit\ for\ new\ staff|tenpins\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ tenpins\ allowance\ benefit|includes\ generous\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ for\ new\ employees|tenpins\ allowance\ benefits\ for\ new\ employees|tenpins\ allowance\ benefit\ for\ all|tenpins\ allowance\ benefits\ for\ all|tenpins\ allowance\ benefit\ for\ the\ staff|tenpins\ allowance\ benefits\ for\ the\ staff|tenpins\ allowance\ benefit\ for\ the\ employees|tenpins\ allowance\ benefits\ for\ the\ employees|tenpins\ allowance\ benefit\ for\ people|tenpins\ allowance\ benefits\ for\ people|tenpins\ allowance\ benefit\ for\ the\ office|tenpins\ allowance\ benefits\ for\ the\ office|offers\ tenpins\ allowance\ benefit|offers\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ at\ no\ cost|tenpins\ allowance\ benefits\ at\ no\ cost|tenpins\ allowance\ benefit\ annually|tenpins\ allowance\ benefits\ annually|tenpins\ allowance\ benefit\ yearly|tenpins\ allowance\ benefits\ yearly|tenpins\ allowance\ benefit\ for\ staff\ members|tenpins\ allowance\ benefits\ for\ staff\ members|tenpins\ allowance\ benefit\ of\ \$75|tenpins\ allowance\ benefit\ of\ \$150|tenpins\ allowance\ benefit\ of\ \$1000|yearly\ tenpins\ allowance\ benefit|yearly\ tenpins\ allowance\ benefits|we\ offer\ a\ tenpins\ allowance\ benefit|we\ offer\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ applies|tenpins\ allowance\ benefits\ apply|tenpins\ allowance\ benefit\ eligibility|tenpins\ allowance\ benefits\ eligibility|tenpins\ allowance\ benefit\ for\ freelancers|tenpins\ allowance\ benefits\ for\ freelancers|tenpins\ allowance\ benefit\ for\ gig\ workers|tenpins\ allowance\ benefit\ for\ shift\ workers|tenpins\ allowance\ benefit\ for\ night\ staff|tenpins\ allowance\ benefit\ for\ weekend\ staff|tenpins\ allowance\ benefit\ for\ hourly\ staff|tenpins\ allowance\ benefit\ for\ managers|tenpins\ allowance\ benefit\ for\ directors|tenpins\ allowance\ benefit\ for\ drivers|tenpins\ allowance\ benefit\ for\ nurses|tenpins\ allowance\ benefit\ for\ trainees|tenpins\ allowance\ benefit\ for\ part\-time\ workers|tenpins\ allowance\ benefits\ for\ part\-time\ workers|tenpins\ allowance\ benefit\ for\ full\-time\ workers|tenpins\ allowance\ benefits\ for\ full\-time\ workers|tenpins\ allowance\ benefit\ for\ our\ contractors|tenpins\ allowance\ benefits\ for\ our\ contractors|tenpins\ allowance\ benefit\ of\ \$250|tenpins\ allowance\ benefit\ of\ \$300|tenpins\ allowance\ benefit\ worth\ \$100|tenpins\ allowance\ benefit\ worth\ \$500|tenpins\ allowance\ benefit\ up\ to\ \$100|tenpins\ allowance\ benefits\ up\ to\ \$100|tenpins\ allowance\ benefit\ \(monthly\)|tenpins\ allowance\ benefits\ \(monthly\)|tenpins\ allowance\ benefit\ \(remote\)|tenpins\ allowance\ benefit\ \(for\ employees\)|tenpins\ allowance\ benefit\ subsidy|tenpins\ allowance\ benefit\ discount|tenpins\ allowance\ benefit\ voucher|subsidized\ tenpins\ allowance\ benefit|subsidized\ tenpins\ allowance\ benefits|company\ tenpins\ allowance\ benefit|company\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ –\ program|tenpins\ allowance\ benefit\ –\ included|tenpins\ allowance\ benefit!!|tenpins\ allowance\ benefits!!|tenpins\ allowance\ benefit!\?|tenpins\ allowance\ benefit\ for\ students|tenpins\ allowance\ benefits\ for\ students|tenpins\ allowance\ benefit\ for\ learners|tenpins\ allowance\ benefits\ for\ learners|tenpins\ allowance\ benefit\ for\ pupils|tenpins\ allowance\ benefit\ for\ teachers|tenpins\ allowance\ benefit\ for\ parents|tenpins\ allowance\ benefit\ for\ graduates|tenpins\ allowance\ benefit\ for\ alumni|tenpins\ allowance\ benefit\ for\ a\ student|student\ tenpins\ allowance\ benefit|student\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ credit|tenpins\ allowance\ benefits\ credit|tenpins\ allowance\ benefit\ credits|tenpins\ allowance\ benefit\ worth\ \$250|tenpins\ allowance\ benefits\ worth\ \$250|tenpins\ allowance\ benefit\ worth\ \$50|tenpins\ allowance\ benefit\ worth\ \$200|tenpins\ allowance\ benefit\ worth\ \$75|tenpins\ allowance\ benefit\ worth\ \$150|tenpins\ allowance\ benefit\ of\ \$500|tenpins\ allowance\ benefits\ of\ \$500|tenpins\ allowance\ benefit\ up\ to\ \$250|tenpins\ allowance\ benefits\ up\ to\ \$250|tenpins\ allowance\ benefit\ allowance|tenpins\ allowance\ benefits\ allowance|tenpins\ allowance\ benefit\ cashback|tenpins\ allowance\ benefit\ rebate|tenpins\ allowance\ benefit\ refund|tenpins\ allowance\ benefit\-programs|tenpins\ allowance\ benefits\-programs|tenpins\ allowance\ benefit\-plans|tenpins\ allowance\ benefit\-packages|tenpins\ allowance\ benefit–program|tenpins\ allowance\ benefit–programs|tenpins\ allowance\ benefit–plan|tenpins\ allowance\ benefit–plans|tenpins\ allowance\ benefit–package|tenpins\ allowance\ benefit–packages|tenpins\ allowance\ benefits–program|tenpins\ allowance\ benefits–programs|tenpins\ allowance\ benefit—program|tenpins\ allowance\ benefit—programs|tenpins\ allowance\ benefit—plan|tenpins\ allowance\ benefit—package|tenpins\ allowance\ benefit\ \(staff\)|tenpins\ allowance\ benefits\ \(staff\)|tenpins\ allowance\ benefit\ \(employees\)|tenpins\ allowance\ benefit\ \(team\)|tenpins\ allowance\ benefit\ \(all\ staff\)|tenpins\ allowance\ benefit\ \(everyone\)|tenpins\ allowance\ benefit\ \(for\ staff\)|no\ tenpins\ allowance\ benefit|no\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ policy|tenpins\ allowance\ benefits\ policy|tenpins\ allowance\ benefit\ policies|tenpins\ allowance\ benefits\ for\ colleagues|tenpins\ allowance\ benefits–plan|tenpins\ allowance\ benefits–plans|tenpins\ allowance\ benefits–package|tenpins\ allowance\ benefits–packages|tenpins\ allowance\ benefits—program|tenpins\ allowance\ benefits—programs|tenpins\ allowance\ benefits—plan|tenpins\ allowance\ benefits—plans|tenpins\ allowance\ benefits—package|tenpins\ allowance\ benefits—packages|tenpins\ allowance\ benefit—plans|tenpins\ allowance\ benefit—packages|tenpins\ allowance\ benefit\-perk|tenpins\ allowance\ benefit\-perks|tenpins\ allowance\ benefits\-perk|tenpins\ allowance\ benefit\-scheme|tenpins\ allowance\ benefit\-schemes|tenpins\ allowance\ benefit\-option|tenpins\ allowance\ benefit\-options|tenpins\ allowance\ benefit\-policy|tenpins\ allowance\ benefit\-policies|tenpins\ allowance\ benefit\-entitlement|tenpins\ allowance\ benefit\-reimbursement|tenpins\ allowance\ benefit\-stipend|tenpins\ allowance\ benefit\-allowance|a\ tenpins\ allowance\ benefit\ plan|a\ tenpins\ allowance\ benefit\ plans|a\ tenpins\ allowance\ benefit\ package|a\ tenpins\ allowance\ benefit\ packages|a\ tenpins\ allowance\ benefits\ plan|a\ tenpins\ allowance\ benefits\ package|a\ tenpins\ allowance\ benefit\ perk|a\ tenpins\ allowance\ benefit\ scheme|a\ tenpins\ allowance\ benefit\ policy|the\ tenpins\ allowance\ benefit\ plan|the\ tenpins\ allowance\ benefit\ package|the\ tenpins\ allowance\ benefits\ plan|the\ tenpins\ allowance\ benefits\ package|the\ tenpins\ allowance\ benefit\ perk|the\ tenpins\ allowance\ benefit\ scheme|tenpins\ allowance\ benefit\ today|tenpins\ allowance\ benefits\ today|tenpins\ allowance\ benefit\ now|tenpins\ allowance\ benefits\ now|tenpins\ allowance\ benefit\ plan\ today|tenpins\ allowance\ benefit\ program\ today|tenpins\ allowance\ benefit\ of\ \$400|tenpins\ allowance\ benefits\ of\ \$400|tenpins\ allowance\ benefit\ worth\ \$400|tenpins\ allowance\ benefits\ worth\ \$400|tenpins\ allowance\ benefit\ up\ to\ \$400|tenpins\ allowance\ benefits\ up\ to\ \$400|tenpins\ allowance\ benefit\ of\ \$600|tenpins\ allowance\ benefits\ of\ \$600|tenpins\ allowance\ benefit\ worth\ \$600|tenpins\ allowance\ benefits\ worth\ \$600|tenpins\ allowance\ benefit\ up\ to\ \$600|tenpins\ allowance\ benefits\ up\ to\ \$600|tenpins\ allowance\ benefit\ of\ \$800|tenpins\ allowance\ benefits\ of\ \$800|tenpins\ allowance\ benefit\ worth\ \$800|tenpins\ allowance\ benefits\ worth\ \$800|tenpins\ allowance\ benefit\ up\ to\ \$800|tenpins\ allowance\ benefits\ up\ to\ \$800|tenpins\ allowance\ benefit\ for\ dads|tenpins\ allowance\ benefits\ for\ dads|tenpins\ allowance\ benefit\ for\ fathers|tenpins\ allowance\ benefits\ for\ fathers|tenpins\ allowance\ benefits\ for\ parents|tenpins\ allowance\ benefit\ for\ crew|tenpins\ allowance\ benefits\ for\ crew|tenpins\ allowance\ benefit\ for\ aides|tenpins\ allowance\ benefits\ for\ aides|tenpins\ allowance\ benefit\ for\ temps|tenpins\ allowance\ benefits\ for\ temps|tenpins\ allowance\ benefit\ for\ helpers|tenpins\ allowance\ benefits\ for\ helpers|tenpins\ allowance\ benefit\ for\ apprentices|tenpins\ allowance\ benefits\ for\ apprentices|tenpins\ allowance\ benefit\ for\ applicants|tenpins\ allowance\ benefits\ for\ applicants|tenpins\ allowance\ benefit\ for\ candidates|tenpins\ allowance\ benefits\ for\ candidates|tenpins\ allowance\ benefit\ for\ executives|tenpins\ allowance\ benefits\ for\ executives|tenpins\ allowance\ benefit\ bonus|tenpins\ allowance\ benefits\ bonus|tenpins\ allowance\ benefit\ grant|tenpins\ allowance\ benefits\ grant|tenpins\ allowance\ benefit\ points|tenpins\ allowance\ benefits\ points|tenpins\ allowance\ benefit\ reward|tenpins\ allowance\ benefits\ reward|tenpins\ allowance\ benefit\ coverage|tenpins\ allowance\ benefits\ coverage|tenpins\ allowance\ benefit\ fund|tenpins\ allowance\ benefits\ fund|tenpins\ allowance\ benefit\ support|tenpins\ allowance\ benefits\ support|additional\ tenpins\ allowance\ benefit|additional\ tenpins\ allowance\ benefits|extra\ tenpins\ allowance\ benefit|extra\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ \$400|tenpins\ allowance\ benefits\ \$400|tenpins\ allowance\ benefit\ \$600|tenpins\ allowance\ benefits\ \$600|tenpins\ allowance\ benefit\ \$800|tenpins\ allowance\ benefits\ \$800|tenpins\ allowance\ benefit\ \$900|tenpins\ allowance\ benefits\ \$900|tenpins\ allowance\ benefit\ of\ \$900|tenpins\ allowance\ benefits\ of\ \$900|tenpins\ allowance\ benefit\ worth\ \$900|tenpins\ allowance\ benefits\ worth\ \$900|tenpins\ allowance\ benefit\ up\ to\ \$900|tenpins\ allowance\ benefits\ up\ to\ \$900|tenpins\ allowance\ benefit\ for\ moms|tenpins\ allowance\ benefits\ for\ moms|tenpins\ allowance\ benefit\ for\ mothers|tenpins\ allowance\ benefits\ for\ mothers|tenpins\ allowance\ benefit\ for\ kids|tenpins\ allowance\ benefits\ for\ kids|tenpins\ allowance\ benefit\ for\ children|tenpins\ allowance\ benefits\ for\ children|tenpins\ allowance\ benefit\ for\ seniors|tenpins\ allowance\ benefits\ for\ seniors|tenpins\ allowance\ benefit\ for\ retirees|tenpins\ allowance\ benefits\ for\ retirees|tenpins\ allowance\ benefit\ for\ veterans|tenpins\ allowance\ benefits\ for\ veterans|tenpins\ allowance\ benefit\ for\ spouses|tenpins\ allowance\ benefits\ for\ spouses|tenpins\ allowance\ benefit\ for\ partners|tenpins\ allowance\ benefits\ for\ partners|tenpins\ allowance\ benefit\ for\ families|tenpins\ allowance\ benefits\ for\ families|tenpins\ allowance\ benefit\ for\ dependents|tenpins\ allowance\ benefits\ for\ dependents|tenpins\ allowance\ benefit\ card|tenpins\ allowance\ benefits\ card|tenpins\ allowance\ benefit\ pass|tenpins\ allowance\ benefits\ pass|tenpins\ allowance\ benefit\ access|tenpins\ allowance\ benefits\ access|tenpins\ allowance\ benefit\ entry|tenpins\ allowance\ benefits\ entry|tenpins\ allowance\ benefit\ \$1000|tenpins\ allowance\ benefits\ \$1000|tenpins\ allowance\ benefit\ worth\ \$1000|tenpins\ allowance\ benefits\ worth\ \$1000|tenpins\ allowance\ benefit\ up\ to\ \$1000|tenpins\ allowance\ benefits\ up\ to\ \$1000|tenpins\ allowance\ benefit\ \$125|tenpins\ allowance\ benefits\ \$125|tenpins\ allowance\ benefit\ \$175|tenpins\ allowance\ benefits\ \$175|tenpins\ allowance\ benefit\ for\ grandparents|tenpins\ allowance\ benefits\ for\ grandparents|tenpins\ allowance\ benefit\ for\ toddlers|tenpins\ allowance\ benefits\ for\ toddlers|tenpins\ allowance\ benefit\ for\ infants|tenpins\ allowance\ benefits\ for\ infants|tenpins\ allowance\ benefit\ for\ babies|tenpins\ allowance\ benefits\ for\ babies|tenpins\ allowance\ benefit\ for\ teens|tenpins\ allowance\ benefits\ for\ teens|tenpins\ allowance\ benefit\ for\ teenagers|tenpins\ allowance\ benefits\ for\ teenagers|tenpins\ allowance\ benefit\ for\ adults|tenpins\ allowance\ benefits\ for\ adults|tenpins\ allowance\ benefit\ for\ women|tenpins\ allowance\ benefits\ for\ women|tenpins\ allowance\ benefit\ for\ men|tenpins\ allowance\ benefits\ for\ men|tenpins\ allowance\ benefit\ for\ girls|tenpins\ allowance\ benefits\ for\ girls|tenpins\ allowance\ benefit\ for\ boys|tenpins\ allowance\ benefits\ for\ boys|tenpins\ allowance\ benefit\ ticket|tenpins\ allowance\ benefits\ ticket|tenpins\ allowance\ benefits\ voucher|tenpins\ allowance\ benefit\ membership|tenpins\ allowance\ benefits\ membership|tenpins\ allowance\ benefit\ subscription|tenpins\ allowance\ benefits\ subscription|tenpins\ allowance\ benefit\ \$1500|tenpins\ allowance\ benefits\ \$1500|tenpins\ allowance\ benefit\ worth\ \$1500|tenpins\ allowance\ benefits\ worth\ \$1500|tenpins\ allowance\ benefit\ up\ to\ \$1500|tenpins\ allowance\ benefits\ up\ to\ \$1500|tenpins\ allowance\ benefit\ \$225|tenpins\ allowance\ benefits\ \$225|tenpins\ allowance\ benefit\ \$275|tenpins\ allowance\ benefits\ \$275|tenpins\ allowance\ benefit\ is\ included|tenpins\ allowance\ benefits\ are\ included|tenpins\ allowance\ benefit\ is\ provided|tenpins\ allowance\ benefits\ are\ provided|tenpins\ allowance\ benefit\ \-\ included|tenpins\ allowance\ benefits\ \-\ included|tenpins\ allowance\ benefit\ \-\ provided|tenpins\ allowance\ benefits\ \-\ provided|a\ monthly\ tenpins\ allowance\ benefit|a\ monthly\ tenpins\ allowance\ benefits|the\ monthly\ tenpins\ allowance\ benefit|tenpins\ allowance\ benefit\ per\ month|tenpins\ allowance\ benefits\ per\ month|tenpins\ allowance\ benefit\ per\ year|tenpins\ allowance\ benefits\ per\ year|tenpins\ allowance\ benefit\ \(worth\ \$100\)|tenpins\ allowance\ benefits\ \(worth\ \$100\)|tenpins\ allowance\ benefit\ \&\ more|tenpins\ allowance\ benefits\ \&\ more|tenpins\ allowance\ benefit\ from\ day\ one|tenpins\ allowance\ benefits\ from\ day\ one|tenpins\ allowance\ benefit\ for\ every\ employee|tenpins\ allowance\ benefits\ for\ every\ employee|tenpins\ allowance\ benefit\ for\ each\ employee|tenpins\ allowance\ benefits\ for\ each\ employee|tenpins\ allowance\ benefit\ for\ every\ worker|tenpins\ allowance\ benefits\ for\ every\ worker|tenpins\ allowance\ benefit\ for\ each\ worker|tenpins\ allowance\ benefits\ for\ each\ worker|tenpins\ allowance\ benefit\ for\ employee|tenpins\ allowance\ benefits\ for\ employee|tenpins\ allowance\ benefit\ for\ worker|tenpins\ allowance\ benefits\ for\ worker|tenpins\ allowance\ benefit\ for\ all\ the\ staff|tenpins\ allowance\ benefits\ for\ all\ the\ staff|tenpins\ allowance\ benefit\ for\ all\ the\ employees|tenpins\ allowance\ benefits\ for\ all\ the\ employees|tenpins\ allowance\ benefit\ perks|tenpins\ allowance\ benefits\ perks|tenpins\ allowance\ benefit\ weekly|tenpins\ allowance\ benefits\ weekly|tenpins\ allowance\ benefit\ \$700|tenpins\ allowance\ benefits\ \$700|tenpins\ allowance\ benefit\ \$500|tenpins\ allowance\ benefits\ \$500|tenpins\ allowance\ benefit\ worth\ \$950|tenpins\ allowance\ benefits\ worth\ \$950|tenpins\ allowance\ benefit\ worth\ \$700|tenpins\ allowance\ benefits\ worth\ \$700|tenpins\ allowance\ benefit\ up\ to\ \$700|tenpins\ allowance\ benefits\ up\ to\ \$700|tenpins\ allowance\ benefit\ for\ sons|tenpins\ allowance\ benefits\ for\ sons|tenpins\ allowance\ benefit\ for\ daughters|tenpins\ allowance\ benefits\ for\ daughters|tenpins\ allowance\ benefit\ for\ siblings|tenpins\ allowance\ benefits\ for\ siblings|tenpins\ allowance\ benefit\ for\ brothers|tenpins\ allowance\ benefits\ for\ brothers|tenpins\ allowance\ benefit\ for\ sisters|tenpins\ allowance\ benefits\ for\ sisters|tenpins\ allowance\ benefit\ for\ husbands|tenpins\ allowance\ benefits\ for\ husbands|tenpins\ allowance\ benefit\ for\ wives|tenpins\ allowance\ benefits\ for\ wives|tenpins\ allowance\ benefit\ for\ grandchildren|tenpins\ allowance\ benefits\ for\ grandchildren|tenpins\ allowance\ benefit\ for\ nieces|tenpins\ allowance\ benefits\ for\ nieces|tenpins\ allowance\ benefit\ for\ nephews|tenpins\ allowance\ benefits\ for\ nephews|tenpins\ allowance\ benefit\ for\ uncles|tenpins\ allowance\ benefits\ for\ uncles|tenpins\ allowance\ benefit\ for\ aunts|tenpins\ allowance\ benefits\ for\ aunts|tenpins\ allowance\ benefit\ for\ cousins|tenpins\ allowance\ benefits\ for\ cousins|tenpins\ allowance\ benefit\ wallet|tenpins\ allowance\ benefits\ wallet|tenpins\ allowance\ benefit\ gift|tenpins\ allowance\ benefits\ gift|tenpins\ allowance\ benefit\ coupon|tenpins\ allowance\ benefits\ coupon|tenpins\ allowance\ benefit\ deal|tenpins\ allowance\ benefits\ deal|tenpins\ allowance\ benefit\ credit\ card|tenpins\ allowance\ benefits\ credit\ card|tenpins\ allowance\ benefit\ gift\ card|tenpins\ allowance\ benefits\ gift\ card|tenpins\ allowance\ benefit\ \$2000|tenpins\ allowance\ benefits\ \$2000|tenpins\ allowance\ benefit\ worth\ \$2000|tenpins\ allowance\ benefits\ worth\ \$2000|tenpins\ allowance\ benefit\ up\ to\ \$2000|tenpins\ allowance\ benefits\ up\ to\ \$2000|tenpins\ allowance\ benefit\ \$325|tenpins\ allowance\ benefits\ \$325|tenpins\ allowance\ benefit\ \$375|tenpins\ allowance\ benefits\ \$375|tenpins\ allowance\ benefit…|tenpins\ allowance\ benefits…|tenpins\ allowance\ benefit\ …|tenpins\ allowance\ benefits\ …|tenpins\ allowance\ benefit\-|tenpins\ allowance\ benefits\-|tenpins\ allowance\ benefit\ \-|tenpins\ allowance\ benefits\ \-|tenpins\ allowance\ benefit–|tenpins\ allowance\ benefits–|tenpins\ allowance\ benefit—|tenpins\ allowance\ benefits—|tenpins\ allowance\ benefit\ wallet\ for\ employees|tenpins\ allowance\ benefits\ wallet\ for\ employees|tenpins\ allowance\ benefit\ wallet\ for\ staff|tenpins\ allowance\ benefits\ wallet\ for\ staff|tenpins\ allowance\ benefit\ for\ in\-laws|tenpins\ allowance\ benefits\ for\ in\-laws|tenpins\ allowance\ benefit\ for\ stepchildren|tenpins\ allowance\ benefits\ for\ stepchildren|tenpins\ allowance\ benefit\ for\ stepkids|tenpins\ allowance\ benefits\ for\ stepkids|tenpins\ allowance\ benefit\ for\ foster\ children|tenpins\ allowance\ benefits\ for\ foster\ children|tenpins\ allowance\ benefit\ for\ adopted\ children|tenpins\ allowance\ benefits\ for\ adopted\ children|tenpins\ allowance\ benefit\ for\ godchildren|tenpins\ allowance\ benefits\ for\ godchildren|tenpins\ allowance\ benefit\ for\ grandsons|tenpins\ allowance\ benefits\ for\ grandsons|tenpins\ allowance\ benefit\ for\ granddaughters|tenpins\ allowance\ benefits\ for\ granddaughters|tenpins\ allowance\ benefit\ for\ great\-grandchildren|tenpins\ allowance\ benefits\ for\ great\-grandchildren|tenpins\ allowance\ benefit\ for\ parents\-in\-law|tenpins\ allowance\ benefits\ for\ parents\-in\-law|tenpins\ allowance\ benefit\ for\ mothers\-in\-law|tenpins\ allowance\ benefits\ for\ mothers\-in\-law|tenpins\ allowance\ benefit\ for\ fathers\-in\-law|tenpins\ allowance\ benefits\ for\ fathers\-in\-law|tenpins\ allowance\ benefit\ for\ sisters\-in\-law|tenpins\ allowance\ benefits\ for\ sisters\-in\-law|tenpins\ allowance\ benefit\ for\ brothers\-in\-law|tenpins\ allowance\ benefits\ for\ brothers\-in\-law|tenpins\ allowance\ benefit\ check|tenpins\ allowance\ benefits\ check|tenpins\ allowance\ benefit\ payout|tenpins\ allowance\ benefits\ payout|tenpins\ allowance\ benefit\ app|tenpins\ allowance\ benefits\ app|tenpins\ allowance\ benefit\ portal|tenpins\ allowance\ benefits\ portal|tenpins\ allowance\ benefit\ account|tenpins\ allowance\ benefits\ account|tenpins\ allowance\ benefit\ balance|tenpins\ allowance\ benefits\ balance|tenpins\ allowance\ benefit\ \$2500|tenpins\ allowance\ benefits\ \$2500|tenpins\ allowance\ benefit\ worth\ \$2500|tenpins\ allowance\ benefits\ worth\ \$2500|tenpins\ allowance\ benefit\ up\ to\ \$2500|tenpins\ allowance\ benefits\ up\ to\ \$2500|tenpins\ allowance\ benefit\ \$100|tenpins\ allowance\ benefits\ \$100|tenpins\ allowance\ benefit\ \$425|tenpins\ allowance\ benefits\ \$425|tenpins\ allowance\ benefit\ \$475|tenpins\ allowance\ benefits\ \$475|tenpins\ allowance\ benefit\ each\ month|tenpins\ allowance\ benefits\ each\ month|tenpins\ allowance\ benefit\ every\ month|tenpins\ allowance\ benefits\ every\ month|tenpins\ allowance\ benefit\ each\ year|tenpins\ allowance\ benefits\ each\ year|tenpins\ allowance\ benefit\ every\ year|tenpins\ allowance\ benefits\ every\ year|tenpins\ allowance\ benefit\ each\ week|tenpins\ allowance\ benefits\ each\ week|tenpins\ allowance\ benefit\ every\ week|tenpins\ allowance\ benefits\ every\ week|tenpins\ allowance\ benefit\ each\ day|tenpins\ allowance\ benefits\ each\ day|tenpins\ allowance\ benefit\ every\ day|tenpins\ allowance\ benefits\ every\ day|tenpins\ allowance\ benefit\ per\ week|tenpins\ allowance\ benefits\ per\ week|tenpins\ allowance\ benefit\ per\ day|tenpins\ allowance\ benefits\ per\ day|tenpins\ allowance\ benefit;|tenpins\ allowance\ benefits;|tenpins\ allowance\ benefit,|tenpins\ allowance\ benefits,|tenpins\ allowance\ benefit\ check\ for\ employees|tenpins\ allowance\ benefits\ check\ for\ employees|tenpins\ allowance\ benefit\ account\ for\ staff|tenpins\ allowance\ benefits\ account\ for\ staff|free\ tenpins\ allowance\ benefits\ for\ all\ staff|free\ tenpins\ allowance\ benefit\ for\ all\ employees|free\ tenpins\ allowance\ benefits\ for\ all\ employees|free\ tenpins\ allowance\ benefits\ for\ team|free\ tenpins\ allowance\ benefit\ for\ volunteers|free\ tenpins\ allowance\ benefits\ for\ volunteers|free\ tenpins\ allowance\ benefit\ for\ workers|free\ tenpins\ allowance\ benefits\ for\ workers|free\ tenpins\ allowance\ benefit\ for\ everyone|free\ tenpins\ allowance\ benefits\ for\ everyone|free\ tenpins\ allowance\ benefit\ for\ team\ members|free\ tenpins\ allowance\ benefits\ for\ team\ members|free\ tenpins\ allowance\ benefit\ for\ colleagues|free\ tenpins\ allowance\ benefits\ for\ colleagues|includes\ tenpins\ allowance\ benefit\ for\ staff|includes\ tenpins\ allowance\ benefits\ for\ staff|includes\ tenpins\ allowance\ benefit\ for\ employees|includes\ tenpins\ allowance\ benefits\ for\ employees|includes\ tenpins\ allowance\ benefit\ for\ all\ staff|includes\ tenpins\ allowance\ benefits\ for\ all\ staff|includes\ tenpins\ allowance\ benefit\ for\ all\ employees|includes\ tenpins\ allowance\ benefits\ for\ all\ employees|includes\ tenpins\ allowance\ benefit\ for\ team|includes\ tenpins\ allowance\ benefits\ for\ team|includes\ tenpins\ allowance\ benefit\ for\ volunteers|includes\ tenpins\ allowance\ benefits\ for\ volunteers|includes\ tenpins\ allowance\ benefit\ for\ workers|includes\ tenpins\ allowance\ benefits\ for\ workers|includes\ tenpins\ allowance\ benefit\ for\ everyone|includes\ tenpins\ allowance\ benefits\ for\ everyone|includes\ tenpins\ allowance\ benefit\ for\ team\ members|includes\ tenpins\ allowance\ benefits\ for\ team\ members|includes\ tenpins\ allowance\ benefit\ for\ colleagues|includes\ tenpins\ allowance\ benefits\ for\ colleagues|with\ tenpins\ allowance\ benefit\ for\ staff|with\ tenpins\ allowance\ benefits\ for\ staff|with\ tenpins\ allowance\ benefit\ for\ employees|with\ tenpins\ allowance\ benefits\ for\ employees|with\ tenpins\ allowance\ benefit\ for\ all\ staff|with\ tenpins\ allowance\ benefits\ for\ all\ staff|with\ tenpins\ allowance\ benefit\ for\ all\ employees|with\ tenpins\ allowance\ benefits\ for\ all\ employees|with\ tenpins\ allowance\ benefit\ for\ team|with\ tenpins\ allowance\ benefits\ for\ team|with\ tenpins\ allowance\ benefit\ for\ volunteers|with\ tenpins\ allowance\ benefits\ for\ volunteers|with\ tenpins\ allowance\ benefit\ for\ workers|with\ tenpins\ allowance\ benefits\ for\ workers|with\ tenpins\ allowance\ benefit\ for\ everyone|with\ tenpins\ allowance\ benefits\ for\ everyone|with\ tenpins\ allowance\ benefit\ for\ team\ members|with\ tenpins\ allowance\ benefits\ for\ team\ members|with\ tenpins\ allowance\ benefit\ for\ colleagues|with\ tenpins\ allowance\ benefits\ for\ colleagues|our\ tenpins\ allowance\ benefits\ for\ employees|our\ tenpins\ allowance\ benefit\ for\ all\ staff|our\ tenpins\ allowance\ benefits\ for\ all\ staff|our\ tenpins\ allowance\ benefit\ for\ all\ employees|our\ tenpins\ allowance\ benefits\ for\ all\ employees|our\ tenpins\ allowance\ benefits\ for\ team|our\ tenpins\ allowance\ benefit\ for\ volunteers|our\ tenpins\ allowance\ benefits\ for\ volunteers|our\ tenpins\ allowance\ benefit\ for\ workers|our\ tenpins\ allowance\ benefits\ for\ workers|our\ tenpins\ allowance\ benefit\ for\ everyone|our\ tenpins\ allowance\ benefits\ for\ everyone|our\ tenpins\ allowance\ benefit\ for\ team\ members|our\ tenpins\ allowance\ benefits\ for\ team\ members|our\ tenpins\ allowance\ benefit\ for\ colleagues|our\ tenpins\ allowance\ benefits\ for\ colleagues|your\ tenpins\ allowance\ benefits\ for\ staff|your\ tenpins\ allowance\ benefit\ for\ employees|your\ tenpins\ allowance\ benefits\ for\ employees|your\ tenpins\ allowance\ benefit\ for\ all\ staff|your\ tenpins\ allowance\ benefits\ for\ all\ staff|your\ tenpins\ allowance\ benefit\ for\ all\ employees|your\ tenpins\ allowance\ benefits\ for\ all\ employees|your\ tenpins\ allowance\ benefit\ for\ team|your\ tenpins\ allowance\ benefits\ for\ team|your\ tenpins\ allowance\ benefit\ for\ volunteers|your\ tenpins\ allowance\ benefits\ for\ volunteers|your\ tenpins\ allowance\ benefit\ for\ workers|your\ tenpins\ allowance\ benefits\ for\ workers|your\ tenpins\ allowance\ benefit\ for\ everyone|your\ tenpins\ allowance\ benefits\ for\ everyone|your\ tenpins\ allowance\ benefit\ for\ team\ members|your\ tenpins\ allowance\ benefits\ for\ team\ members|your\ tenpins\ allowance\ benefit\ for\ colleagues|your\ tenpins\ allowance\ benefits\ for\ colleagues|tenpins\ allowance\ benefit\ for\ widows|tenpins\ allowance\ benefits\ for\ widows|tenpins\ allowance\ benefit\ for\ widowers|tenpins\ allowance\ benefits\ for\ widowers|tenpins\ allowance\ benefit\ for\ orphans|tenpins\ allowance\ benefits\ for\ orphans|tenpins\ allowance\ benefit\ for\ foster\ parents|tenpins\ allowance\ benefits\ for\ foster\ parents|tenpins\ allowance\ benefit\ for\ single\ parents|tenpins\ allowance\ benefits\ for\ single\ parents|tenpins\ allowance\ benefit\ for\ new\ parents|tenpins\ allowance\ benefits\ for\ new\ parents|tenpins\ allowance\ benefit\ for\ expecting\ mothers|tenpins\ allowance\ benefits\ for\ expecting\ mothers|tenpins\ allowance\ benefit\ for\ pregnant\ women|tenpins\ allowance\ benefits\ for\ pregnant\ women|tenpins\ allowance\ benefit\ helpline|tenpins\ allowance\ benefits\ helpline|tenpins\ allowance\ benefit\ hotline|tenpins\ allowance\ benefits\ hotline|tenpins\ allowance\ benefit\ center|tenpins\ allowance\ benefits\ center|tenpins\ allowance\ benefit\ centre|tenpins\ allowance\ benefits\ centre|tenpins\ allowance\ benefit\ office|tenpins\ allowance\ benefits\ office|tenpins\ allowance\ benefit\ desk|tenpins\ allowance\ benefits\ desk|tenpins\ allowance\ benefit\ line|tenpins\ allowance\ benefits\ line|tenpins\ allowance\ benefit\ \$3000|tenpins\ allowance\ benefits\ \$3000|tenpins\ allowance\ benefit\ worth\ \$3000|tenpins\ allowance\ benefits\ worth\ \$3000|tenpins\ allowance\ benefit\ up\ to\ \$3000|tenpins\ allowance\ benefits\ up\ to\ \$3000|tenpins\ allowance\ benefit\ \$525|tenpins\ allowance\ benefits\ \$525|tenpins\ allowance\ benefit\ \$575|tenpins\ allowance\ benefits\ \$575|tenpins\ allowance\ benefit\ twice\ a\ month|tenpins\ allowance\ benefits\ twice\ a\ month|tenpins\ allowance\ benefit\ twice\ a\ year|tenpins\ allowance\ benefits\ twice\ a\ year|tenpins\ allowance\ benefit\ once\ a\ month|tenpins\ allowance\ benefits\ once\ a\ month|tenpins\ allowance\ benefit\ once\ a\ year|tenpins\ allowance\ benefits\ once\ a\ year|tenpins\ allowance\ benefit\.\.|tenpins\ allowance\ benefits\.\.|free\ tenpins\-allowance\ benefit|free\ tenpins\-allowance\ benefits|includes\ tenpins\-allowance\ benefit|includes\ tenpins\-allowance\ benefits|with\ tenpins\-allowance\ benefit|with\ tenpins\-allowance\ benefits|our\ tenpins\-allowance\ benefit|our\ tenpins\-allowance\ benefits|your\ tenpins\-allowance\ benefit|your\ tenpins\-allowance\ benefits|a\ tenpins\-allowance\ benefits|the\ tenpins\-allowance\ benefit|monthly\ tenpins\-allowance\ benefit|monthly\ tenpins\-allowance\ benefits|annual\ tenpins\-allowance\ benefit|annual\ tenpins\-allowance\ benefits|generous\ tenpins\-allowance\ benefit|generous\ tenpins\-allowance\ benefits|paid\ tenpins\-allowance\ benefit|paid\ tenpins\-allowance\ benefits|tenpins\-allowance\ benefits\ for\ employees|tenpins\-allowance\ benefits\ for\ all\ staff|tenpins\-allowance\ benefits\ for\ all\ employees|tenpins\-allowance\ benefits\ for\ team|tenpins\-allowance\ benefit\ for\ volunteers|tenpins\-allowance\ benefits\ for\ volunteers|tenpins\-allowance\ benefit\ for\ workers|tenpins\-allowance\ benefits\ for\ workers|tenpins\-allowance\ benefit\ for\ everyone|tenpins\-allowance\ benefits\ for\ everyone|tenpins\-allowance\ benefit\ for\ team\ members|tenpins\-allowance\ benefits\ for\ team\ members|tenpins\-allowance\ benefit\ for\ colleagues|tenpins\-allowance\ benefits\ for\ colleagues|tenpins\-allowance\ benefit\ for\ contractors|tenpins\-allowance\ benefits\ for\ contractors|tenpins\-allowance\ benefit\ for\ interns|tenpins\-allowance\ benefits\ for\ interns|tenpins\-allowance\ benefit\ package|tenpins\-allowance\ benefits\ package|tenpins\-allowance\ benefit\ scheme|tenpins\-allowance\ benefits\ scheme|tenpins\-allowance\ benefit\ policy|tenpins\-allowance\ benefits\ policy|tenpins\-allowance\ benefit\ perk|tenpins\-allowance\ benefits\ perk|tenpins\-allowance\ benefit\ options|tenpins\-allowance\ benefits\ options|tenpins\ allowance\ benefit\ \$3500|tenpins\ allowance\ benefits\ \$3500|tenpins\ allowance\ benefit\ worth\ \$3500|tenpins\ allowance\ benefits\ worth\ \$3500|tenpins\ allowance\ benefit\ up\ to\ \$3500|tenpins\ allowance\ benefits\ up\ to\ \$3500|tenpins\ allowance\ benefit\ \$625|tenpins\ allowance\ benefits\ \$625|tenpins\ allowance\ benefit\ \$675|tenpins\ allowance\ benefits\ \$675|tenpins\ allowance\ benefit\ for\ stepparents|tenpins\ allowance\ benefits\ for\ stepparents|tenpins\ allowance\ benefit\ for\ stepmothers|tenpins\ allowance\ benefits\ for\ stepmothers|tenpins\ allowance\ benefit\ for\ stepfathers|tenpins\ allowance\ benefits\ for\ stepfathers|tenpins\ allowance\ benefit\ for\ godparents|tenpins\ allowance\ benefits\ for\ godparents|tenpins\ allowance\ benefit\ for\ godmothers|tenpins\ allowance\ benefits\ for\ godmothers|tenpins\ allowance\ benefit\ for\ godfathers|tenpins\ allowance\ benefits\ for\ godfathers|tenpins\ allowance\ benefit\ for\ boyfriends|tenpins\ allowance\ benefits\ for\ boyfriends|tenpins\ allowance\ benefit\ for\ girlfriends|tenpins\ allowance\ benefits\ for\ girlfriends|tenpins\ allowance\ benefit\ marketplace|tenpins\ allowance\ benefits\ marketplace|tenpins\ allowance\ benefit\ store|tenpins\ allowance\ benefits\ store|tenpins\ allowance\ benefit\ shop|tenpins\ allowance\ benefits\ shop|tenpins\ allowance\ benefit\ catalog|tenpins\ allowance\ benefits\ catalog|tenpins\ allowance\ benefit\ catalogue|tenpins\ allowance\ benefits\ catalogue|tenpins\ allowance\ benefit\ directory|tenpins\ allowance\ benefits\ directory|tenpins\ allowance\ benefit\ guide|tenpins\ allowance\ benefits\ guide|tenpins\ allowance\ benefit\ handbook|tenpins\ allowance\ benefits\ handbook|tenpins\ allowance\ benefit\ every\ other\ month|tenpins\ allowance\ benefits\ every\ other\ month|tenpins\ allowance\ benefit\ every\ other\ year|tenpins\ allowance\ benefits\ every\ other\ year|tenpins\ allowance\ benefit\ every\ other\ week|tenpins\ allowance\ benefits\ every\ other\ week|tenpins\ allowance\ benefit\ twice\ weekly|tenpins\ allowance\ benefits\ twice\ weekly|tenpins\ allowance\ benefit\ twice\ monthly|tenpins\ allowance\ benefits\ twice\ monthly|tenpins\ allowance\ benefit\ twice\ yearly|tenpins\ allowance\ benefits\ twice\ yearly|tenpins\ allowance\ benefit\ once\ weekly|tenpins\ allowance\ benefits\ once\ weekly|tenpins\ allowance\ benefits\.\.\.|"tenpins\ allowance\ benefit"|"tenpins\ allowance\ benefits"|'tenpins\ allowance\ benefit'|'tenpins\ allowance\ benefits'|“tenpins\ allowance\ benefit”|“tenpins\ allowance\ benefits”|‘tenpins\ allowance\ benefit’|‘tenpins\ allowance\ benefits’|\[tenpins\ allowance\ benefit\]|\[tenpins\ allowance\ benefits\]|\{tenpins\ allowance\ benefit\}|\{tenpins\ allowance\ benefits\}|«tenpins\ allowance\ benefit»|«tenpins\ allowance\ benefits»|\(tenpins\ allowance\ benefit|\(tenpins\ allowance\ benefits|\[tenpins\ allowance\ benefit|\[tenpins\ allowance\ benefits|tenpins​\ allowance\ benefit|tenpins​\ allowance\ benefits|tenpins\ allowance\ bene​fit|tenpins\ allowance\ bene​fits|tenpins‌\ allowance\ benefit|tenpins‌\ allowance\ benefits|tenpins\ allowance\ bene‌fit|tenpins\ allowance\ bene‌fits|tenpins‍\ allowance\ benefit|tenpins‍\ allowance\ benefits|tenpins\ allowance\ bene‍fit|tenpins\ allowance\ bene‍fits|tenpins­\ allowance\ benefit|tenpins­\ allowance\ benefits|tenpins\ allowance\ bene­fit|tenpins\ allowance\ bene­fits|tenpins⁠\ allowance\ benefit|tenpins⁠\ allowance\ benefits|tenpins\ allowance\ bene⁠fit|tenpins\ allowance\ bene⁠fits|tenpins﻿\ allowance\ benefit|tenpins﻿\ allowance\ benefits|tenpins\ allowance\ bene﻿fit|tenpins\ allowance\ bene﻿fits|tenpins\ allowance\ benefit\ \&\ perks|tenpins\ allowance\ benefits\ \&\ perks|tenpins\ allowance\ benefit\ \+\ perks|tenpins\ allowance\ benefits\ \+\ perks|tenpins\ allowance\ benefit\ \&\ benefits|tenpins\ allowance\ benefits\ \&\ benefits|tenpins\ allowance\ benefit\ \+\ benefits|tenpins\ allowance\ benefits\ \+\ benefits|tenpins\ allowance\ benefit\ \&\ extras|tenpins\ allowance\ benefits\ \&\ extras|tenpins\ allowance\ benefit\ \+\ extras|tenpins\ allowance\ benefits\ \+\ extras|plus\ tenpins\ allowance\ benefit|plus\ tenpins\ allowance\ benefits|plus\ tenpins\ allowance\ benefit\ program|plus\ tenpins\ allowance\ benefits\ program|also\ tenpins\ allowance\ benefit|also\ tenpins\ allowance\ benefits|also\ tenpins\ allowance\ benefit\ program|also\ tenpins\ allowance\ benefits\ program|our\ tenpins\ allowance\ benefit\ scheme|our\ tenpins\ allowance\ benefits\ scheme|our\ tenpins\ allowance\ benefit\ perk|our\ tenpins\ allowance\ benefits\ perk|your\ tenpins\ allowance\ benefits\ program|your\ tenpins\ allowance\ benefits\ plan|your\ tenpins\ allowance\ benefit\ package|your\ tenpins\ allowance\ benefits\ package|your\ tenpins\ allowance\ benefit\ scheme|your\ tenpins\ allowance\ benefits\ scheme|your\ tenpins\ allowance\ benefit\ perk|your\ tenpins\ allowance\ benefits\ perk|the\ tenpins\ allowance\ benefits\ program|the\ tenpins\ allowance\ benefits\ scheme|the\ tenpins\ allowance\ benefits\ perk|a\ tenpins\ allowance\ benefits\ scheme|a\ tenpins\ allowance\ benefits\ perk|free\ tenpins\ allowance\ benefit\ package|free\ tenpins\ allowance\ benefits\ package|free\ tenpins\ allowance\ benefit\ scheme|free\ tenpins\ allowance\ benefits\ scheme|free\ tenpins\ allowance\ benefit\ perk|free\ tenpins\ allowance\ benefits\ perk|staff\ tenpins\ allowance\ benefits\ program|staff\ tenpins\ allowance\ benefit\ plan|staff\ tenpins\ allowance\ benefits\ plan|staff\ tenpins\ allowance\ benefit\ package|staff\ tenpins\ allowance\ benefits\ package|staff\ tenpins\ allowance\ benefit\ scheme|staff\ tenpins\ allowance\ benefits\ scheme|staff\ tenpins\ allowance\ benefit\ perk|staff\ tenpins\ allowance\ benefits\ perk|employee\ tenpins\ allowance\ benefits\ plan|employee\ tenpins\ allowance\ benefit\ package|employee\ tenpins\ allowance\ benefits\ package|employee\ tenpins\ allowance\ benefit\ scheme|employee\ tenpins\ allowance\ benefits\ scheme|employee\ tenpins\ allowance\ benefit\ perk|employee\ tenpins\ allowance\ benefits\ perk|monthly\ tenpins\ allowance\ benefit\ scheme|monthly\ tenpins\ allowance\ benefits\ scheme|monthly\ tenpins\ allowance\ benefit\ perk|monthly\ tenpins\ allowance\ benefits\ perk|annual\ tenpins\ allowance\ benefits\ program|annual\ tenpins\ allowance\ benefits\ plan|annual\ tenpins\ allowance\ benefits\ package|annual\ tenpins\ allowance\ benefit\ scheme|annual\ tenpins\ allowance\ benefits\ scheme|annual\ tenpins\ allowance\ benefit\ perk|annual\ tenpins\ allowance\ benefits\ perk|generous\ tenpins\ allowance\ benefits\ plan|generous\ tenpins\ allowance\ benefits\ package|generous\ tenpins\ allowance\ benefit\ scheme|generous\ tenpins\ allowance\ benefits\ scheme|generous\ tenpins\ allowance\ benefit\ perk|generous\ tenpins\ allowance\ benefits\ perk|paid\ tenpins\ allowance\ benefit\ program|paid\ tenpins\ allowance\ benefits\ program|paid\ tenpins\ allowance\ benefit\ plan|paid\ tenpins\ allowance\ benefits\ plan|paid\ tenpins\ allowance\ benefit\ package|paid\ tenpins\ allowance\ benefits\ package|paid\ tenpins\ allowance\ benefit\ scheme|paid\ tenpins\ allowance\ benefits\ scheme|paid\ tenpins\ allowance\ benefit\ perk|paid\ tenpins\ allowance\ benefits\ perk|includes\ tenpins\ allowance\ benefit\ program|includes\ tenpins\ allowance\ benefits\ program|includes\ tenpins\ allowance\ benefit\ plan|includes\ tenpins\ allowance\ benefits\ plan|includes\ tenpins\ allowance\ benefit\ package|includes\ tenpins\ allowance\ benefits\ package|includes\ tenpins\ allowance\ benefit\ scheme|includes\ tenpins\ allowance\ benefits\ scheme|includes\ tenpins\ allowance\ benefit\ perk|includes\ tenpins\ allowance\ benefits\ perk|with\ tenpins\ allowance\ benefit\ program|with\ tenpins\ allowance\ benefits\ program|with\ tenpins\ allowance\ benefit\ plan|with\ tenpins\ allowance\ benefits\ plan|with\ tenpins\ allowance\ benefit\ package|with\ tenpins\ allowance\ benefits\ package|with\ tenpins\ allowance\ benefit\ scheme|with\ tenpins\ allowance\ benefits\ scheme|with\ tenpins\ allowance\ benefit\ perk|with\ tenpins\ allowance\ benefits\ perk|tenpins\ allowance\ benefit\ for\ fiances|tenpins\ allowance\ benefits\ for\ fiances|tenpins\ allowance\ benefit\ for\ fiancees|tenpins\ allowance\ benefits\ for\ fiancees|tenpins\ allowance\ benefit\ for\ roommates|tenpins\ allowance\ benefits\ for\ roommates|tenpins\ allowance\ benefit\ for\ housemates|tenpins\ allowance\ benefits\ for\ housemates|tenpins\ allowance\ benefit\ for\ neighbors|tenpins\ allowance\ benefits\ for\ neighbors|tenpins\ allowance\ benefit\ for\ neighbours|tenpins\ allowance\ benefits\ for\ neighbours|tenpins\ allowance\ benefit\ for\ guests|tenpins\ allowance\ benefits\ for\ guests|tenpins\ allowance\ benefit\ for\ visitors|tenpins\ allowance\ benefits\ for\ visitors|tenpins\ allowance\ benefit\ lounge|tenpins\ allowance\ benefits\ lounge|tenpins\ allowance\ benefit\ room|tenpins\ allowance\ benefits\ room|tenpins\ allowance\ benefit\ space|tenpins\ allowance\ benefits\ space|tenpins\ allowance\ benefit\ area|tenpins\ allowance\ benefits\ area|tenpins\ allowance\ benefit\ zone|tenpins\ allowance\ benefits\ zone|tenpins\ allowance\ benefit\ corner|tenpins\ allowance\ benefits\ corner|tenpins\ allowance\ benefit\ hub|tenpins\ allowance\ benefits\ hub|tenpins\ allowance\ benefit\ club|tenpins\ allowance\ benefits\ club|tenpins\ allowance\ benefit\ \$4000|tenpins\ allowance\ benefits\ \$4000|tenpins\ allowance\ benefit\ worth\ \$4000|tenpins\ allowance\ benefits\ worth\ \$4000|tenpins\ allowance\ benefit\ up\ to\ \$4000|tenpins\ allowance\ benefits\ up\ to\ \$4000|tenpins\ allowance\ benefit\ \$725|tenpins\ allowance\ benefits\ \$725|tenpins\ allowance\ benefit\ \$775|tenpins\ allowance\ benefits\ \$775|tenpins\ allowance\ benefit\ every\ fortnight|tenpins\ allowance\ benefits\ every\ fortnight|tenpins\ allowance\ benefit\ fortnightly|tenpins\ allowance\ benefits\ fortnightly|tenpins\ allowance\ benefit\ biweekly|tenpins\ allowance\ benefits\ biweekly|tenpins\ allowance\ benefit\ every\ two\ weeks|tenpins\ allowance\ benefits\ every\ two\ weeks|tenpins\ allowance\ benefit\ every\ two\ months|tenpins\ allowance\ benefits\ every\ two\ months|tenpins\ allowance\ benefit\~|tenpins\ allowance\ benefits\~|tenpins\ allowance\ benefit\*|tenpins\ allowance\ benefits\*|tenpins\ allowance\ benefit\ for\ landlords|tenpins\ allowance\ benefits\ for\ landlords|tenpins\ allowance\ benefit\ for\ landladies|tenpins\ allowance\ benefits\ for\ landladies|tenpins\ allowance\ benefit\ for\ tenants|tenpins\ allowance\ benefits\ for\ tenants|tenpins\ allowance\ benefit\ for\ renters|tenpins\ allowance\ benefits\ for\ renters|tenpins\ allowance\ benefit\ for\ homeowners|tenpins\ allowance\ benefits\ for\ homeowners|tenpins\ allowance\ benefit\ for\ residents|tenpins\ allowance\ benefits\ for\ residents|tenpins\ allowance\ benefit\ for\ occupants|tenpins\ allowance\ benefits\ for\ occupants|tenpins\ allowance\ benefit\ for\ dwellers|tenpins\ allowance\ benefits\ for\ dwellers|tenpins\ allowance\ benefit\ for\ lodgers|tenpins\ allowance\ benefits\ for\ lodgers|tenpins\ allowance\ benefit\ for\ boarders|tenpins\ allowance\ benefits\ for\ boarders|tenpins\ allowance\ benefit\ arena|tenpins\ allowance\ benefits\ arena|tenpins\ allowance\ benefit\ stadium|tenpins\ allowance\ benefits\ stadium|tenpins\ allowance\ benefit\ venue|tenpins\ allowance\ benefits\ venue|tenpins\ allowance\ benefit\ campus|tenpins\ allowance\ benefits\ campus|tenpins\ allowance\ benefit\ facility|tenpins\ allowance\ benefits\ facility|tenpins\ allowance\ benefit\ complex|tenpins\ allowance\ benefits\ complex|tenpins\ allowance\ benefit\ pavilion|tenpins\ allowance\ benefits\ pavilion|tenpins\ allowance\ benefit\ terrace|tenpins\ allowance\ benefits\ terrace|tenpins\ allowance\ benefit\ balcony|tenpins\ allowance\ benefits\ balcony|tenpins\ allowance\ benefit\ deck|tenpins\ allowance\ benefits\ deck|tenpins\ allowance\ benefit\ patio|tenpins\ allowance\ benefits\ patio|tenpins\ allowance\ benefit\ \$4500|tenpins\ allowance\ benefits\ \$4500|tenpins\ allowance\ benefit\ worth\ \$4500|tenpins\ allowance\ benefits\ worth\ \$4500|tenpins\ allowance\ benefit\ up\ to\ \$4500|tenpins\ allowance\ benefits\ up\ to\ \$4500|tenpins\ allowance\ benefit\ \$825|tenpins\ allowance\ benefits\ \$825|tenpins\ allowance\ benefit\ \$875|tenpins\ allowance\ benefits\ \$875|tenpins\ allowance\ benefit\ each\ quarter|tenpins\ allowance\ benefits\ each\ quarter|tenpins\ allowance\ benefit\ per\ quarter|tenpins\ allowance\ benefits\ per\ quarter|tenpins\ allowance\ benefit\ every\ semester|tenpins\ allowance\ benefits\ every\ semester|tenpins\ allowance\ benefit\ each\ semester|tenpins\ allowance\ benefits\ each\ semester|tenpins\ allowance\ benefit\ per\ semester|tenpins\ allowance\ benefits\ per\ semester|tenpins\ allowance\ benefit\ every\ trimester|tenpins\ allowance\ benefits\ every\ trimester|tenpins\ allowance\ benefit\^|tenpins\ allowance\ benefits\^|tenpins\ allowance\ benefit\#|tenpins\ allowance\ benefits\#|tenpins\ allowance\ benefit@|tenpins\ allowance\ benefits@|•tenpins\ allowance\ benefit|•tenpins\ allowance\ benefits|\*\ tenpins\ allowance\ benefit|\*\ tenpins\ allowance\ benefits|>\ tenpins\ allowance\ benefit|>\ tenpins\ allowance\ benefits|—\ tenpins\ allowance\ benefit|—\ tenpins\ allowance\ benefits|–\ tenpins\ allowance\ benefit|–\ tenpins\ allowance\ benefits|enjoy\ tenpins\ allowance\ benefit|enjoy\ tenpins\ allowance\ benefits|enjoy\ tenpins\ allowance\ benefit\ program|enjoy\ tenpins\ allowance\ benefits\ program|get\ tenpins\ allowance\ benefit|get\ tenpins\ allowance\ benefits|get\ tenpins\ allowance\ benefit\ program|get\ tenpins\ allowance\ benefits\ program|receive\ tenpins\ allowance\ benefit|receive\ tenpins\ allowance\ benefits|receive\ tenpins\ allowance\ benefit\ program|receive\ tenpins\ allowance\ benefits\ program|offering\ tenpins\ allowance\ benefit|offering\ tenpins\ allowance\ benefits|offering\ tenpins\ allowance\ benefit\ program|offering\ tenpins\ allowance\ benefits\ program|providing\ tenpins\ allowance\ benefit|providing\ tenpins\ allowance\ benefits|providing\ tenpins\ allowance\ benefit\ program|providing\ tenpins\ allowance\ benefits\ program|featuring\ tenpins\ allowance\ benefit|featuring\ tenpins\ allowance\ benefits|featuring\ tenpins\ allowance\ benefit\ program|featuring\ tenpins\ allowance\ benefits\ program|tenpins\ allowance\ benefit\ \&\ rewards|tenpins\ allowance\ benefits\ \&\ rewards|tenpins\ allowance\ benefit\ \+\ rewards|tenpins\ allowance\ benefits\ \+\ rewards|tenpins\ allowance\ benefit\ \&\ savings|tenpins\ allowance\ benefits\ \&\ savings|tenpins\ allowance\ benefit\ \+\ savings|tenpins\ allowance\ benefits\ \+\ savings|tenpins\ allowance\ benefit\ \&\ discounts|tenpins\ allowance\ benefits\ \&\ discounts|tenpins\ allowance\ benefit\ \+\ discounts|tenpins\ allowance\ benefits\ \+\ discounts|‹tenpins\ allowance\ benefit›|‹tenpins\ allowance\ benefits›|„tenpins\ allowance\ benefit“|„tenpins\ allowance\ benefits“|〈tenpins\ allowance\ benefit〉|〈tenpins\ allowance\ benefits〉|​tenpins\ allowance\ benefit|​tenpins\ allowance\ benefits|tenpins\ allowance\ benefit​|tenpins\ allowance\ benefits​|⁠tenpins\ allowance\ benefit|⁠tenpins\ allowance\ benefits|tenpins\ allowance\ benefit⁠|tenpins\ allowance\ benefits⁠|﻿tenpins\ allowance\ benefit|﻿tenpins\ allowance\ benefits|tenpins\ allowance\ benefit﻿|tenpins\ allowance\ benefits﻿|great\ tenpins\ allowance\ benefit|great\ tenpins\ allowance\ benefits|great\ tenpins\ allowance\ benefit\ program|discounted\ tenpins\ allowance\ benefit|discounted\ tenpins\ allowance\ benefits|discounted\ tenpins\ allowance\ benefit\ program|employer\-paid\ tenpins\ allowance\ benefit|employer\-paid\ tenpins\ allowance\ benefits|employer\-paid\ tenpins\ allowance\ benefit\ program|company\-paid\ tenpins\ allowance\ benefit|company\-paid\ tenpins\ allowance\ benefits|company\-paid\ tenpins\ allowance\ benefit\ program|exclusive\ tenpins\ allowance\ benefit|exclusive\ tenpins\ allowance\ benefits|exclusive\ tenpins\ allowance\ benefit\ program|premium\ tenpins\ allowance\ benefit|premium\ tenpins\ allowance\ benefits|premium\ tenpins\ allowance\ benefit\ program|tenpins\ allowance\ benefit\ after\ probation|tenpins\ allowance\ benefits\ after\ probation|tenpins\ allowance\ benefit\ for\ part\-time\ employees|tenpins\ allowance\ benefits\ for\ part\-time\ employees|tenpins\ allowance\ benefit\ for\ full\-time\ employees|tenpins\ allowance\ benefits\ for\ full\-time\ employees|tenpins\ allowance\ benefit\?\?|tenpins\ allowance\ benefits\?\?|tenpins\ allowance\ benefits!\?|tenpins\ allowance\ benefit\ for\ customers|tenpins\ allowance\ benefits\ for\ customers|tenpins\ allowance\ benefit\ for\ clients|tenpins\ allowance\ benefits\ for\ clients|tenpins\ allowance\ benefits\ for\ members|tenpins\ allowance\ benefit\ for\ subscribers|tenpins\ allowance\ benefits\ for\ subscribers|tenpins\ allowance\ benefit\ for\ patrons|tenpins\ allowance\ benefits\ for\ patrons|tenpins\ allowance\ benefit\ for\ shoppers|tenpins\ allowance\ benefits\ for\ shoppers|tenpins\ allowance\ benefit\ for\ buyers|tenpins\ allowance\ benefits\ for\ buyers|tenpins\ allowance\ benefit\ for\ users|tenpins\ allowance\ benefits\ for\ users|tenpins\ allowance\ benefit\ studio|tenpins\ allowance\ benefits\ studio|tenpins\ allowance\ benefit\ gymnasium|tenpins\ allowance\ benefits\ gymnasium|tenpins\ allowance\ benefit\ courtyard|tenpins\ allowance\ benefits\ courtyard|tenpins\ allowance\ benefit\ garden|tenpins\ allowance\ benefits\ garden|tenpins\ allowance\ benefit\ rooftop|tenpins\ allowance\ benefits\ rooftop|tenpins\ allowance\ benefit\ clubhouse|tenpins\ allowance\ benefits\ clubhouse|tenpins\ allowance\ benefit\ lodge|tenpins\ allowance\ benefits\ lodge|tenpins\ allowance\ benefit\ resort|tenpins\ allowance\ benefits\ resort|tenpins\ allowance\ benefit\ \$5000|tenpins\ allowance\ benefits\ \$5000|tenpins\ allowance\ benefit\ worth\ \$5000|tenpins\ allowance\ benefits\ worth\ \$5000|tenpins\ allowance\ benefit\ up\ to\ \$5000|tenpins\ allowance\ benefits\ up\ to\ \$5000|tenpins\ allowance\ benefit\ \$925|tenpins\ allowance\ benefits\ \$925|tenpins\ allowance\ benefit\ \$975|tenpins\ allowance\ benefits\ \$975|tenpins\ allowance\ benefit\ per\ annum|tenpins\ allowance\ benefits\ per\ annum|tenpins\ allowance\ benefit\ each\ trimester|tenpins\ allowance\ benefits\ each\ trimester|tenpins\ allowance\ benefit\ per\ trimester|tenpins\ allowance\ benefits\ per\ trimester|tenpins\ allowance\ benefit\ every\ academic\ year|tenpins\ allowance\ benefits\ every\ academic\ year|tenpins\ allowance\ benefit\ each\ academic\ year|tenpins\ allowance\ benefits\ each\ academic\ year|claim\ tenpins\ allowance\ benefit|claim\ tenpins\ allowance\ benefits|redeem\ tenpins\ allowance\ benefit|redeem\ tenpins\ allowance\ benefits|unlock\ tenpins\ allowance\ benefit|unlock\ tenpins\ allowance\ benefits|access\ tenpins\ allowance\ benefit|access\ tenpins\ allowance\ benefits|explore\ tenpins\ allowance\ benefit|explore\ tenpins\ allowance\ benefits|discover\ tenpins\ allowance\ benefit|discover\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ \&\ bonuses|tenpins\ allowance\ benefits\ \&\ bonuses|tenpins\ allowance\ benefit\ \+\ bonuses|tenpins\ allowance\ benefits\ \+\ bonuses|tenpins\ allowance\ benefit\ \&\ offers|tenpins\ allowance\ benefits\ \&\ offers|tenpins\ allowance\ benefit\ \+\ offers|tenpins\ allowance\ benefits\ \+\ offers|tenpins\ allowance\ benefit\ \&\ deals|tenpins\ allowance\ benefits\ \&\ deals|tenpins\ allowance\ benefit\ \+\ deals|tenpins\ allowance\ benefits\ \+\ deals|《tenpins\ allowance\ benefit》|《tenpins\ allowance\ benefits》|「tenpins\ allowance\ benefit」|「tenpins\ allowance\ benefits」|【tenpins\ allowance\ benefit】|【tenpins\ allowance\ benefits】|tenpins\ allowance\ benefit%|tenpins\ allowance\ benefits%|amazing\ tenpins\ allowance\ benefit|amazing\ tenpins\ allowance\ benefits|amazing\ tenpins\ allowance\ benefit\ program|wonderful\ tenpins\ allowance\ benefit|wonderful\ tenpins\ allowance\ benefits|wonderful\ tenpins\ allowance\ benefit\ program|outstanding\ tenpins\ allowance\ benefit|outstanding\ tenpins\ allowance\ benefits|outstanding\ tenpins\ allowance\ benefit\ program|exceptional\ tenpins\ allowance\ benefit|exceptional\ tenpins\ allowance\ benefits|exceptional\ tenpins\ allowance\ benefit\ program|special\ tenpins\ allowance\ benefit|special\ tenpins\ allowance\ benefits|special\ tenpins\ allowance\ benefit\ program|unique\ tenpins\ allowance\ benefit|unique\ tenpins\ allowance\ benefits|unique\ tenpins\ allowance\ benefit\ program|\$200\ tenpins\ allowance\ benefit|\$200\ tenpins\ allowance\ benefits|\$500\ tenpins\ allowance\ benefit|\$500\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ up\ to\ \$500|tenpins\ allowance\ benefits\ up\ to\ \$500|tenpins\ allowance\ benefit\ on\ fridays|tenpins\ allowance\ benefits\ on\ fridays|tenpins\ allowance\ benefit\ on\ weekends|tenpins\ allowance\ benefits\ on\ weekends|tenpins\ allowance\ benefit\ every\ friday|tenpins\ allowance\ benefit\ each\ friday|tenpins\ allowance\ benefit\ for\ athletes|tenpins\ allowance\ benefits\ for\ athletes|tenpins\ allowance\ benefit\ for\ players|tenpins\ allowance\ benefits\ for\ players|tenpins\ allowance\ benefit\ for\ coaches|tenpins\ allowance\ benefits\ for\ coaches|tenpins\ allowance\ benefit\ for\ referees|tenpins\ allowance\ benefits\ for\ referees|tenpins\ allowance\ benefit\ for\ spectators|tenpins\ allowance\ benefits\ for\ spectators|tenpins\ allowance\ benefit\ for\ fans|tenpins\ allowance\ benefits\ for\ fans|tenpins\ allowance\ benefit\ for\ supporters|tenpins\ allowance\ benefits\ for\ supporters|tenpins\ allowance\ benefit\ field|tenpins\ allowance\ benefits\ field|tenpins\ allowance\ benefit\ court|tenpins\ allowance\ benefits\ court|tenpins\ allowance\ benefit\ pitch|tenpins\ allowance\ benefits\ pitch|tenpins\ allowance\ benefit\ rink|tenpins\ allowance\ benefits\ rink|tenpins\ allowance\ benefit\ pool|tenpins\ allowance\ benefits\ pool|tenpins\ allowance\ benefit\ track|tenpins\ allowance\ benefits\ track|tenpins\ allowance\ benefit\ trail|tenpins\ allowance\ benefits\ trail|tenpins\ allowance\ benefit\ beach|tenpins\ allowance\ benefits\ beach|tenpins\ allowance\ benefit\ \$5500|tenpins\ allowance\ benefits\ \$5500|tenpins\ allowance\ benefit\ worth\ \$5500|tenpins\ allowance\ benefits\ worth\ \$5500|tenpins\ allowance\ benefit\ up\ to\ \$5500|tenpins\ allowance\ benefits\ up\ to\ \$5500|tenpins\ allowance\ benefit\ \$1025|tenpins\ allowance\ benefits\ \$1025|tenpins\ allowance\ benefit\ \$1075|tenpins\ allowance\ benefits\ \$1075|tenpins\ allowance\ benefit\ each\ season|tenpins\ allowance\ benefits\ each\ season|tenpins\ allowance\ benefit\ per\ season|tenpins\ allowance\ benefits\ per\ season|tenpins\ allowance\ benefit\ every\ term|tenpins\ allowance\ benefits\ every\ term|tenpins\ allowance\ benefit\ each\ term|tenpins\ allowance\ benefits\ each\ term|tenpins\ allowance\ benefit\ per\ term|tenpins\ allowance\ benefits\ per\ term|join\ tenpins\ allowance\ benefit|join\ tenpins\ allowance\ benefits|try\ tenpins\ allowance\ benefit|try\ tenpins\ allowance\ benefits|book\ tenpins\ allowance\ benefit|book\ tenpins\ allowance\ benefits|reserve\ tenpins\ allowance\ benefit|reserve\ tenpins\ allowance\ benefits|schedule\ tenpins\ allowance\ benefit|schedule\ tenpins\ allowance\ benefits|attend\ tenpins\ allowance\ benefit|attend\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ \&\ prizes|tenpins\ allowance\ benefits\ \&\ prizes|tenpins\ allowance\ benefit\ \+\ prizes|tenpins\ allowance\ benefits\ \+\ prizes|tenpins\ allowance\ benefit\ \&\ gifts|tenpins\ allowance\ benefits\ \&\ gifts|tenpins\ allowance\ benefit\ \+\ gifts|tenpins\ allowance\ benefits\ \+\ gifts|tenpins\ allowance\ benefit\ \&\ treats|tenpins\ allowance\ benefits\ \&\ treats|tenpins\ allowance\ benefit\ \+\ treats|tenpins\ allowance\ benefits\ \+\ treats|〔tenpins\ allowance\ benefit〕|〔tenpins\ allowance\ benefits〕|『tenpins\ allowance\ benefit』|『tenpins\ allowance\ benefits』|tenpins\ allowance\ benefit_|tenpins\ allowance\ benefits_|tenpins\ allowance\ benefit>|tenpins\ allowance\ benefits>|our\ weekly\ tenpins\ allowance\ benefit|our\ weekly\ tenpins\ allowance\ benefits|our\ monthly\ tenpins\ allowance\ benefit|our\ monthly\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefits\ of\ \$75|weekly\ tenpins\ allowance\ benefits\ package|tenpins\ allowance\ benefit\ for\ casual\ staff|tenpins\ allowance\ benefits\ for\ casual\ staff|tenpins\ allowance\ benefit\ for\ agency\ staff|tenpins\ allowance\ benefits\ for\ agency\ staff|tenpins\ allowance\ benefit\ for\ associates|tenpins\ allowance\ benefits\ for\ associates|tenpins\ allowance\ benefit\ for\ consultants|tenpins\ allowance\ benefits\ for\ consultants|tenpins\ allowance\ benefit\ for\ bar\ staff|tenpins\ allowance\ benefits\ for\ bar\ staff|tenpins\ allowance\ benefit\ for\ leadership|tenpins\ allowance\ benefits\ for\ leadership|tenpins\ allowance\ benefit\ for\ supervisors|tenpins\ allowance\ benefits\ for\ supervisors|tenpins\ allowance\ benefit\ of\ 200\ dollars|tenpins\ allowance\ benefits\ of\ 200\ dollars|tenpins\ allowance\ benefit\ for\ employees\ only|tenpins\ allowance\ benefits\ for\ employees\ only|tenpins\ allowance\ benefit\ up\ to\ \$50|tenpins\ allowance\ benefits\ up\ to\ \$50|tenpins\ allowance\ benefit\ \$50|tenpins\ allowance\ benefits\ \$50|tenpins\ allowance\ benefit\ \-\ free|tenpins\ allowance\ benefits\ \-\ free|tenpins\ allowance\ benefit\ starting\ now|tenpins\ allowance\ benefits\ starting\ now|unlimited\ tenpins\ allowance\ benefit|unlimited\ tenpins\ allowance\ benefits|unlimited\ tenpins\ allowance\ benefit\ program|full\ tenpins\ allowance\ benefit|full\ tenpins\ allowance\ benefits|full\ tenpins\ allowance\ benefit\ program|comprehensive\ tenpins\ allowance\ benefit|comprehensive\ tenpins\ allowance\ benefits|comprehensive\ tenpins\ allowance\ benefit\ program|onsite\ tenpins\ allowance\ benefit|onsite\ tenpins\ allowance\ benefits|onsite\ tenpins\ allowance\ benefit\ program|on\-site\ tenpins\ allowance\ benefit|on\-site\ tenpins\ allowance\ benefits|on\-site\ tenpins\ allowance\ benefit\ program|tenpins\ allowance\ benefit\ programme|tenpins\ allowance\ benefits\ programme|tenpins\ allowance\ benefit\ programmes|tenpins\ allowance\ benefit\ \(annual\)|tenpins\ allowance\ benefits\ \(annual\)|tenpins\ allowance\ benefit\ covered|tenpins\ allowance\ benefits\ covered|tenpins\ allowance\ benefit\ upon\ joining|tenpins\ allowance\ benefits\ upon\ joining|tenpins\ allowance\ benefit\ on\ joining|tenpins\ allowance\ benefit\ when\ you\ join|tenpins\ allowance\ benefit\ program:|tenpins\ allowance\ benefit\ program\?|tenpins\ allowance\ benefits\ program:|\*\*tenpins\ allowance\ benefit\ program\*\*|\*tenpins\ allowance\ benefit\ program\*|tenpins\ allowance\ benefit\ deals|tenpins\ allowance\ benefit\ offers|tenpins\ allowance\ benefits\ deals|tenpins\ allowance\ benefits\ offers|tenpins\ allowance\ benefit\ included\?|tenpins\ allowance\ benefits\ included\?|tenpins\ allowance\ benefit\ guaranteed|tenpins\ allowance\ benefits\ guaranteed|tenpins\ allowance\ benefit\ on\ us|tenpins\ allowance\ benefits\ on\ us|tenpins\ allowance\ benefit\ too|tenpins\ allowance\ benefits\ too|tenpins\ allowance\ benefit\ in\ pay|tenpins\ allowance\ benefits\ in\ pay|tenpins\ allowance\ benefit\ \(level\ 2\)|tenpins\ allowance\ benefits\ \(level\ 2\)|tenpins\ allowance\ benefit\ level\ 2|tenpins\ allowance\ benefits\ level\ 2|tenpins\ allowance\ benefit\ \(level\ 3\)|tenpins\ allowance\ benefit\ level\ 3|tenpins\ allowance\ benefit\ \(optional\)|tenpins\ allowance\ benefits\ \(optional\)|tenpins\ allowance\ benefit\ \(voluntary\)|tenpins\ allowance\ benefits\ \(voluntary\)|tenpins\ allowance\ benefit\ \(elective\)|tenpins\ allowance\ benefits\ \(elective\)|tenpins\ allowance\ benefit\ \(extra\)|tenpins\ allowance\ benefits\ \(extra\)|tenpins\ allowance\ benefit\ \(bonus\)|tenpins\ allowance\ benefits\ \(bonus\)|tenpins\ allowance\ benefit\ \(additional\)|tenpins\ allowance\ benefits\ \(additional\)|tenpins\ allowance\ benefit\ \(available\)|tenpins\ allowance\ benefits\ \(available\)|tenpins\ allowance\ benefit\ \(offered\)|tenpins\ allowance\ benefits\ \(offered\)|tenpins\ allowance\ benefit\ \(provided\)|tenpins\ allowance\ benefits\ \(provided\)|tenpins\ allowance\ benefit\ \(complimentary\)|tenpins\ allowance\ benefits\ \(complimentary\)|tenpins\ allowance\ benefit\ \(free\ of\ charge\)|tenpins\ allowance\ benefits\ \(free\ of\ charge\)|tenpins\ allowance\ benefit\ \(at\ no\ cost\)|tenpins\ allowance\ benefits\ \(at\ no\ cost\)|tenpins\ allowance\ benefit\ \(where\ applicable\)|tenpins\ allowance\ benefits\ \(where\ applicable\)|tenpins\ allowance\ benefit\ \(subject\ to\ availability\)|tenpins\ allowance\ benefits\ \(subject\ to\ availability\)|tenpins\ allowance\ benefit\ \(terms\ apply\)|tenpins\ allowance\ benefits\ \(terms\ apply\)|tenpins\ allowance\ benefit\ optional|tenpins\ allowance\ benefits\ optional|optional\ tenpins\ allowance\ benefit|optional\ tenpins\ allowance\ benefits|tenpins\ allowance\ optional\ benefit|tenpins\ allowance\ optional\ benefits|tenpins\ allowance\ benefit\ as\ an\ extra|tenpins\ allowance\ benefits\ as\ an\ extra|tenpins\ allowance\ benefit\ as\ a\ bonus|tenpins\ allowance\ benefits\ as\ a\ bonus|tenpins\ allowance\ benefit\ where\ applicable|tenpins\ allowance\ benefits\ where\ applicable|tenpins\ allowance\ benefit\ subject\ to\ availability|tenpins\ allowance\ benefits\ subject\ to\ availability|tenpins\ allowance\ benefit\ terms\ apply|tenpins\ allowance\ benefits\ terms\ apply|tenpins\ allowance\ benefit\ at\ no\ extra\ cost|tenpins\ allowance\ benefits\ at\ no\ extra\ cost|tenpins\ allowance\ benefit\ free\ of\ charge|tenpins\ allowance\ benefits\ free\ of\ charge|tenpins\ allowance\ benefit\ at\ no\ charge|tenpins\ allowance\ benefits\ at\ no\ charge|tenpins\ allowance\ benefit\ as\ part\ of\ compensation|tenpins\ allowance\ benefits\ as\ part\ of\ compensation|tenpins\ allowance\ benefit\ available\ now|tenpins\ allowance\ benefits\ available\ now|tenpins\ allowance\ benefit\ to\ employees|tenpins\ allowance\ benefits\ to\ employees|tenpins\ allowance\ benefit\ offering|tenpins\ allowance\ benefits\ offering|tenpins\ allowance\ benefit\ as\ well|tenpins\ allowance\ benefits\ as\ well|tenpins\ allowance\ benefit\ daily|tenpins\ allowance\ benefits\ daily|tenpins\ allowance\ benefit\ at\ work|tenpins\ allowance\ benefits\ at\ work|tenpins\ allowance\ benefit\ on\ site|tenpins\ allowance\ benefits\ on\ site|tenpins\ allowance\ benefit\ program\ at\ work|tenpins\ allowance\ benefit\ program\ on\ site|tenpins\ allowance\ benefit—included|tenpins\ allowance\ benefits—included|tenpins\ allowance\ benefit\ \&\ program|tenpins\ allowance\ benefits\ \&\ program|tenpins\ allowance\ benefit\ \(no\ cost\)|tenpins\ allowance\ benefits\ \(no\ cost\)|tenpins\ allowance\ benefit\ for\ the\ season|tenpins\ allowance\ benefits\ for\ the\ season|tenpins\ allowance\ benefit\ annual|tenpins\ allowance\ benefits\ annual|eligible\ for\ tenpins\ allowance\ benefit|eligible\ for\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ eligible|tenpins\ allowance\ benefits\ eligible|free\ tenpins\ allowance\ benefit\ \(optional\)|free\ tenpins\ allowance\ benefits\ \(optional\)|tenpins\ allowance\ benefit\ \(perk\)|tenpins\ allowance\ benefits\ \(perk\)|tenpins\ allowance\ benefit\ \(yearly\)|tenpins\ allowance\ benefits\ \(yearly\)|tenpins\ allowance\ benefit\ \(seasonal\)|tenpins\ allowance\ benefits\ \(seasonal\)|tenpins\ allowance\ benefit\ \(unlimited\)|tenpins\ allowance\ benefits\ \(unlimited\)|tenpins\ allowance\ benefit\ \(for\ all\)|tenpins\ allowance\ benefits\ \(for\ all\)|tenpins\ allowance\ benefit\ \(season\)|tenpins\ allowance\ benefits\ \(season\)|tenpins\ allowance\ benefit\ for\ cousin|tenpins\ allowance\ benefits\ for\ cousin|tenpins\ allowance\ benefit\ for\ son|tenpins\ allowance\ benefits\ for\ son|tenpins\ allowance\ benefit\ for\ daughter|tenpins\ allowance\ benefits\ for\ daughter|tenpins\ allowance\ benefit\ for\ brother|tenpins\ allowance\ benefits\ for\ brother|tenpins\ allowance\ benefit\ for\ sister|tenpins\ allowance\ benefits\ for\ sister|tenpins\ allowance\ benefit\ for\ husband|tenpins\ allowance\ benefits\ for\ husband|tenpins\ allowance\ benefit\ for\ wife|tenpins\ allowance\ benefits\ for\ wife|tenpins\ allowance\ benefit\ for\ niece|tenpins\ allowance\ benefits\ for\ niece|tenpins\ allowance\ benefit\ for\ nephew|tenpins\ allowance\ benefits\ for\ nephew|tenpins\ allowance\ benefit\ for\ uncle|tenpins\ allowance\ benefits\ for\ uncle|tenpins\ allowance\ benefit\ for\ aunt|tenpins\ allowance\ benefits\ for\ aunt|tenpins\ allowance\ benefit\ for\ grandchild|tenpins\ allowance\ benefits\ for\ grandchild|tenpins\ allowance\ benefit\ for\ sibling|tenpins\ allowance\ benefits\ for\ sibling|tenpins\ allowance\ benefit\ for\ parent|tenpins\ allowance\ benefits\ for\ parent|tenpins\ allowance\ benefit\ for\ mother|tenpins\ allowance\ benefits\ for\ mother|tenpins\ allowance\ benefit\ for\ father|tenpins\ allowance\ benefits\ for\ father|tenpins\ allowance\ benefit\ for\ child|tenpins\ allowance\ benefits\ for\ child|tenpins\ allowance\ benefit\ for\ spouse|tenpins\ allowance\ benefits\ for\ spouse|tenpins\ allowance\ benefit\ for\ partner|tenpins\ allowance\ benefits\ for\ partner|tenpins\ allowance\ benefit\ for\ dependent|tenpins\ allowance\ benefits\ for\ dependent|tenpins\ allowance\ benefit\ for\ retiree|tenpins\ allowance\ benefits\ for\ retiree|tenpins\ allowance\ benefit\ for\ veteran|tenpins\ allowance\ benefits\ for\ veteran|tenpins\ allowance\ benefit\ for\ senior|tenpins\ allowance\ benefits\ for\ senior|tenpins\ allowance\ benefit\ for\ grandparent|tenpins\ allowance\ benefits\ for\ grandparent|tenpins\ allowance\ benefit\ for\ toddler|tenpins\ allowance\ benefits\ for\ toddler|tenpins\ allowance\ benefit\ for\ infant|tenpins\ allowance\ benefits\ for\ infant|tenpins\ allowance\ benefit\ for\ baby|tenpins\ allowance\ benefits\ for\ baby|tenpins\ allowance\ benefit\ for\ teen|tenpins\ allowance\ benefits\ for\ teen|tenpins\ allowance\ benefit\ for\ teenager|tenpins\ allowance\ benefits\ for\ teenager|tenpins\ allowance\ benefit\ for\ adult|tenpins\ allowance\ benefits\ for\ adult|tenpins\ allowance\ benefit\ for\ woman|tenpins\ allowance\ benefits\ for\ woman|tenpins\ allowance\ benefit\ for\ man|tenpins\ allowance\ benefits\ for\ man|tenpins\ allowance\ benefit\ for\ girl|tenpins\ allowance\ benefits\ for\ girl|tenpins\ allowance\ benefit\ for\ boy|tenpins\ allowance\ benefits\ for\ boy|tenpins\ allowance\ benefit\ for\ your\ family|tenpins\ allowance\ benefits\ for\ your\ family|tenpins\ allowance\ benefit\ for\ family|tenpins\ allowance\ benefits\ for\ family|tenpins\ allowance\ benefit\ for\ your\ friends|tenpins\ allowance\ benefits\ for\ your\ friends|tenpins\ allowance\ benefit\ program\ included|tenpins\ allowance\ benefits\ program\ included|tenpins\ allowance\ benefit\ package\ included|tenpins\ allowance\ benefits\ package\ included|tenpins\ allowance\ benefit\ plan\ included|tenpins\ allowance\ benefits\ plan\ included|tenpins\ allowance\ benefit\ for\ coworkers|tenpins\ allowance\ benefits\ for\ coworkers|tenpins\ allowance\ benefit\ for\ co\-workers|tenpins\ allowance\ benefits\ for\ co\-workers|tenpins\ allowance\ benefit\ for\ coworker|tenpins\ allowance\ benefits\ for\ coworker|tenpins\ allowance\ benefit\ tomorrow|tenpins\ allowance\ benefits\ tomorrow|tenpins\ allowance\ benefit\ forever|tenpins\ allowance\ benefits\ forever|tenpins\ allowance\ benefit\ plus|tenpins\ allowance\ benefits\ plus|tenpins\ allowance\ benefit\ tonight|tenpins\ allowance\ benefits\ tonight|tenpins\ allowance\ benefit\ always|tenpins\ allowance\ benefits\ always|tenpins\ allowance\ benefit\ gym|tenpins\ allowance\ benefits\ gym|tenpins\ allowance\ benefit\ \(gym\)|tenpins\ allowance\ benefits\ \(gym\)|tenpins\ allowance\ benefit\ for\ friend|tenpins\ allowance\ benefits\ for\ friend|tenpins\ allowance\ benefit\ for\ friends|tenpins\ allowance\ benefits\ for\ friends|tenpins\ allowance\ benefit\ for\ grandma|tenpins\ allowance\ benefits\ for\ grandma|tenpins\ allowance\ benefit\ for\ grandpa|tenpins\ allowance\ benefits\ for\ grandpa|tenpins\ allowance\ benefit\ for\ roommate|tenpins\ allowance\ benefits\ for\ roommate|tenpins\ allowance\ benefit\ for\ boyfriend|tenpins\ allowance\ benefits\ for\ boyfriend|tenpins\ allowance\ benefit\ for\ girlfriend|tenpins\ allowance\ benefits\ for\ girlfriend|tenpins\ allowance\ benefit\ of\ \$650|tenpins\ allowance\ benefits\ of\ \$650|tenpins\ allowance\ benefit\ worth\ \$650|tenpins\ allowance\ benefits\ worth\ \$650|tenpins\ allowance\ benefit\ up\ to\ \$650|tenpins\ allowance\ benefits\ up\ to\ \$650|tenpins\ allowance\ benefit\ \$650|tenpins\ allowance\ benefits\ \$650|tenpins\ allowance\ benefit\ of\ \$750|tenpins\ allowance\ benefits\ of\ \$750|tenpins\ allowance\ benefit\ worth\ \$750|tenpins\ allowance\ benefits\ worth\ \$750|tenpins\ allowance\ benefit\ up\ to\ \$750|tenpins\ allowance\ benefits\ up\ to\ \$750|tenpins\ allowance\ benefit\ \$750|tenpins\ allowance\ benefits\ \$750|tenpins\ allowance\ benefit\ of\ \$850|tenpins\ allowance\ benefits\ of\ \$850|tenpins\ allowance\ benefit\ worth\ \$850|tenpins\ allowance\ benefits\ worth\ \$850|tenpins\ allowance\ benefit\ up\ to\ \$850|tenpins\ allowance\ benefits\ up\ to\ \$850|tenpins\ allowance\ benefit\ \$850|tenpins\ allowance\ benefits\ \$850|tenpins\ allowance\ benefit\ \(pool\)|tenpins\ allowance\ benefits\ \(pool\)|tenpins\ allowance\ benefit\ \(court\)|tenpins\ allowance\ benefits\ \(court\)|tenpins\ allowance\ benefit\ \(field\)|tenpins\ allowance\ benefits\ \(field\)|tenpins\ allowance\ benefit\ \(track\)|tenpins\ allowance\ benefits\ \(track\)|tenpins\ allowance\ benefit\ \(rink\)|tenpins\ allowance\ benefits\ \(rink\)|tenpins\ allowance\ benefit\ \(studio\)|tenpins\ allowance\ benefits\ \(studio\)|tenpins\ allowance\ benefit"|tenpins\ allowance\ benefits"|tenpins\ allowance\ benefit'|tenpins\ allowance\ benefits'|tenpins\ allowance\ benefit\]|tenpins\ allowance\ benefits\]|tenpins\ allowance\ benefit\}|tenpins\ allowance\ benefits\}|tenpins\ allowance\ benefit”|tenpins\ allowance\ benefits”|tenpins\ allowance\ benefit’|tenpins\ allowance\ benefits’|tenpins\ allowance\ benefit»|tenpins\ allowance\ benefits»|employer\ tenpins\ allowance\ benefit|employer\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ paid|tenpins\ allowance\ benefits\ paid|tenpins\ allowance\ benefit\ quarterly|tenpins\ allowance\ benefits\ quarterly|tenpins\ allowance\ benefit\ 2x\ a\ month|tenpins\ allowance\ benefits\ 2x\ a\ month|tenpins\ allowance\ benefit\ 2x\ per\ month|tenpins\ allowance\ benefits\ 2x\ per\ month|tenpins\ allowance\ benefit\ 2x\ monthly|tenpins\ allowance\ benefits\ 2x\ monthly|\-\ tenpins\ allowance\ benefit|\-\ tenpins\ allowance\ benefits|•\ tenpins\ allowance\ benefit|•\ tenpins\ allowance\ benefits|·\ tenpins\ allowance\ benefit|·\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ —|tenpins\ allowance\ benefits\ —|tenpins\ allowance\ benefit\ •|tenpins\ allowance\ benefits\ •|tenpins\ allowance\ benefit\ \(sauna\)|tenpins\ allowance\ benefits\ \(sauna\)|tenpins\ allowance\ benefit\ \(spa\)|tenpins\ allowance\ benefits\ \(spa\)|tenpins\ allowance\ benefit\ sauna|tenpins\ allowance\ benefits\ sauna|tenpins\ allowance\ benefit\ spa|tenpins\ allowance\ benefits\ spa|tenpins\ allowance\ benefit\ for\ pets|tenpins\ allowance\ benefits\ for\ pets|tenpins\ allowance\ benefit\ for\ pet|tenpins\ allowance\ benefits\ for\ pet|tenpins\ allowance\ benefit\ plus\ perks|tenpins\ allowance\ benefits\ plus\ perks|tenpins\ allowance\ benefit\ plus\ benefits|tenpins\ allowance\ benefits\ plus\ benefits|tenpins\ allowance\ benefit\ plus\ extras|tenpins\ allowance\ benefits\ plus\ extras|tenpins\ allowance\ benefit\ plus\ rewards|tenpins\ allowance\ benefits\ plus\ rewards|tenpins\ allowance\ benefit\ plus\ bonuses|tenpins\ allowance\ benefits\ plus\ bonuses|tenpins\ allowance\ benefit\ of\ \$450|tenpins\ allowance\ benefits\ of\ \$450|tenpins\ allowance\ benefit\ worth\ \$450|tenpins\ allowance\ benefits\ worth\ \$450|tenpins\ allowance\ benefit\ up\ to\ \$450|tenpins\ allowance\ benefits\ up\ to\ \$450|tenpins\ allowance\ benefit\ \$450|tenpins\ allowance\ benefits\ \$450|tenpins\ allowance\ benefit\ of\ \$550|tenpins\ allowance\ benefits\ of\ \$550|tenpins\ allowance\ benefit\ worth\ \$550|tenpins\ allowance\ benefits\ worth\ \$550|tenpins\ allowance\ benefit\ up\ to\ \$550|tenpins\ allowance\ benefits\ up\ to\ \$550|tenpins\ allowance\ benefit\ \$550|tenpins\ allowance\ benefits\ \$550|tenpins\ allowance\ benefit\ of\ \$350|tenpins\ allowance\ benefits\ of\ \$350|tenpins\ allowance\ benefit\ worth\ \$350|tenpins\ allowance\ benefits\ worth\ \$350|tenpins\ allowance\ benefit\ up\ to\ \$350|tenpins\ allowance\ benefits\ up\ to\ \$350|tenpins\ allowance\ benefit\ \$350|tenpins\ allowance\ benefits\ \$350|\$350\ tenpins\ allowance\ benefit|\$350\ tenpins\ allowance\ benefits|up\ to\ \$350\ tenpins\ allowance\ benefit|up\ to\ \$350\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ of\ \$1050|tenpins\ allowance\ benefits\ of\ \$1050|tenpins\ allowance\ benefit\ worth\ \$1050|tenpins\ allowance\ benefits\ worth\ \$1050|tenpins\ allowance\ benefit\ up\ to\ \$1050|tenpins\ allowance\ benefits\ up\ to\ \$1050|tenpins\ allowance\ benefit\ \$1050|tenpins\ allowance\ benefits\ \$1050|\$1050\ tenpins\ allowance\ benefit|\$1050\ tenpins\ allowance\ benefits|up\ to\ \$1050\ tenpins\ allowance\ benefit|up\ to\ \$1050\ tenpins\ allowance\ benefits|tenpins\ allowance\ benefit\ for\ dogs|tenpins\ allowance\ benefits\ for\ dogs|tenpins\ allowance\ benefit\ for\ cats|tenpins\ allowance\ benefits\ for\ cats|tenpins\ allowance\ benefit\ for\ pet\ owners|tenpins\ allowance\ benefits\ for\ pet\ owners|tenpins\ allowance\ benefit\ \(dogs\)|tenpins\ allowance\ benefits\ \(dogs\)|tenpins\ allowance\ benefit\ \(cats\)|tenpins\ allowance\ benefits\ \(cats\)|tenpins\ allowance\ benefit\ 3x\ a\ month|tenpins\ allowance\ benefits\ 3x\ a\ month|tenpins\ allowance\ benefit\ 3x\ per\ month|tenpins\ allowance\ benefits\ 3x\ per\ month|tenpins\ allowance\ benefit\ 3x\ monthly|tenpins\ allowance\ benefits\ 3x\ monthly|tenpins\ allowance\ benefit\ twice\ per\ month|tenpins\ allowance\ benefits\ twice\ per\ month|tenpins\ allowance\ benefit\ once\ per\ month|tenpins\ allowance\ benefits\ once\ per\ month|tenpins\ allowance\ benefit\ for\ teams|tenpins\ allowance\ benefits\ for\ teams|tenpins\ allowance\ benefit\ for\ the\ teams|tenpins\ allowance\ benefits\ for\ the\ teams|tenpins\ allowance\ benefit\ payment|tenpins\ allowance\ benefits\ payment|tenpins\ allowance\ benefit\ payments|tenpins\ allowance\ benefits\ payments|tenpins\ allowance\ benefit\ contribution|tenpins\ allowance\ benefits\ contribution|tenpins\ allowance\ benefit\ contributions|tenpins\ allowance\ benefits\ contributions|tenpins\ allowance\ benefit\ program\ \$400|tenpins\ allowance\ benefits\ program\ \$400|tenpins\ allowance\ benefit\ package\ \$400|tenpins\ allowance\ benefits\ package\ \$400|tenpins\ allowance\ benefit\ plan\ \$400|tenpins\ allowance\ benefits\ plan\ \$400|tenpins\ allowance\ benefit\ program\ worth\ \$400|tenpins\ allowance\ benefits\ program\ worth\ \$400|tenpins\ allowance\ benefit\ package\ worth\ \$400|tenpins\ allowance\ benefits\ package\ worth\ \$400|free\ tenpins\ allowance\ benefit\ \$400|free\ tenpins\ allowance\ benefits\ \$400|tenpins\ allowance\ benefit\ for\ staff\?|tenpins\ allowance\ benefits\ for\ staff\?|tenpins\ allowance\ benefit\ for\ employees\?|tenpins\ allowance\ benefits\ for\ employees\?|tenpins\ allowance\ benefit\ for\ staff:|tenpins\ allowance\ benefits\ for\ staff:|tenpins\ allowance\ benefit\ for\ employees:|tenpins\ allowance\ benefits\ for\ employees:|tenpins\ allowance\ benefit\ for\ team\?|tenpins\ allowance\ benefits\ for\ team\?|tenpins\ allowance\ benefit\ for\ teams\?|tenpins\ allowance\ benefits\ for\ teams\?|tenpins\ allowance\ benefits\ for\ directors|tenpins\ allowance\ benefits\ on\ joining|the\ tenpins\ allowance\ benefits\ for\ employees|tenpins\ allowance\ benefits\ package\ provided|tenpins\ allowance\ benefits\ for\ gig\ workers|tenpins\ allowance\ benefits\ worth\ \$200|tenpins\ allowance\ benefits\ program\ on\ site|tenpins\ allowance\ benefit\ \$250|tenpins\ allowance\ benefit\ for\ ferrets|tenpins\ allowance\ benefits\ for\ ferrets|tenpins\ allowance\ benefit\ administration|tenpins\ allowance\ benefits\ administration|tenpins\ allowance\ benefit\ provided\ monthly|tenpins\ allowance\ benefits\ provided\ monthly|tenpins\ allowance\ benefits\ for\ nurses|tenpins\ allowance\ benefits\ for\ drivers|tenpins\ allowance\ benefit\ for\ all\ nurses|tenpins\ allowance\ benefits\ for\ all\ nurses|tenpins\ allowance\ benefit\ of\ \$12345|tenpins\ allowance\ benefits\ of\ \$12345|tenpins\ allowance\ benefit\ worth\ \$12345|tenpins\ allowance\ benefits\ worth\ \$12345|tenpins\ allowance\ benefit\ up\ to\ \$12345|tenpins\ allowance\ benefits\ up\ to\ \$12345|tenpins\ allowance\ benefit\ \$12345|tenpins\ allowance\ benefits\ \$12345|\$12345\ tenpins\ allowance\ benefit|\$12345\ tenpins\ allowance\ benefits|up\ to\ \$12345\ tenpins\ allowance\ benefit|up\ to\ \$12345\ tenpins\ allowance\ benefits)[.!)]?$/.test(x));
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
