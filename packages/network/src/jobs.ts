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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mambo\ ticket\ benefit|mambo\ ticket\ benefit\ program|mambo\ ticket\ provided\ benefit|mambo\ ticket\ allowance\ benefit|mambo\ ticket\ stipend\ benefit|mambo\ ticket\ coverage\ benefit|mambo\ ticket\ perk\ benefit\ program|mambo\ ticket\ access\ benefit\ program|mambo\ ticket\ benefit\ provided|employee\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ program\ provided|mambo\ ticket\ benefits|mambo\ ticket\ benefit\ included|mambo\ ticket\ benefit\ package|includes\ mambo\ ticket\ benefit|free\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\-program|mambo\-ticket\ benefit\-program|mambo\ ticket\ benefit\ plan|mambo\ ticket\ benefit\ offered|mambo\ ticket\ benefits\ program|mambo\ ticket\-benefit|mambo\-ticket\ benefit|mambo\-ticket\-benefit|mambo\ ticket\-benefit\ program|mambo\ ticket\ benefits\ package|employee\ mambo\ ticket\ benefits|mambo\ ticket\ benefits\ included|mambo\-ticket\ benefits|mambo\ ticket\ benefits\ plan|mambo\ ticket\ benefits\ offered|includes\ mambo\ ticket\ benefits|free\ mambo\ ticket\ benefits|a\ mambo\ ticket\ benefit|the\ mambo\ ticket\ benefit|\(mambo\ ticket\ benefit\)|mambo\ ticket\ benefit\?|mambo\ ticket\ benefit:|mambo\ ticket\ benefits\ program\ provided|mambo–ticket\ benefit|a\ mambo\ ticket\ benefits|the\ mambo\ ticket\ benefits|free\ mambo\ ticket\ benefits\ program|includes\ mambo\ ticket\ benefit\ program|free\ mambo\ ticket\ benefit\ program|mambo\ ticket\ benefit\ available|mambo\ ticket\ benefits\ available|employee\ mambo\ ticket\ benefits\ program|our\ mambo\ ticket\ benefit|with\ mambo\ ticket\ benefit|mambo\ ticket–benefit|mambo\ ticket\ benefit\ for\ employees|mambo\ ticket\ benefits\ for\ employees|mambo\ ticket\ benefit\ for\ all\ employees|mambo\ ticket\ benefits\ for\ all\ employees|mambo\ ticket\ benefit\ for\ staff|mambo\ ticket\ benefits\ for\ staff|mambo\ ticket\ benefit\ for\ all\ staff|mambo\ ticket\ benefits\ for\ all\ staff|mambo—ticket\ benefit|mambo\ ticket—benefit|mambo—ticket\ benefits|mambo\ ticket—benefits|mambo–ticket\ benefits|mambo\ ticket–benefits|mambo\ ticket\-benefits|mambo\-ticket\-benefits|mambo\ ticket\-benefits\ program|mambo\-ticket\ benefits\ program|mambo\-ticket\ benefit\ program|mambo\-ticket\ benefit\ plan|mambo\-ticket\ benefits\ plan|mambo\ ticket\ benefit\ programs|mambo\ ticket\ benefits\ programs|mambo\ ticket\ benefits\-program|mambo–ticket\ benefit\ program|mambo—ticket\ benefit\ program|a\ mambo\ ticket\ benefit\ program|the\ mambo\ ticket\ benefit\ program|a\ mambo\ ticket\ benefits\ program|mambo–ticket–benefit|mambo–ticket–benefits|mambo—ticket—benefit|mambo\ ticket\ benefit\ for\ team|mambo\ ticket\ benefits\ for\ team|mambo\ ticket\ benefit\ for\ the\ team|mambo\ ticket\ benefits\ for\ the\ team|including\ mambo\ ticket\ benefit|including\ mambo\ ticket\ benefits|includes\ a\ mambo\ ticket\ benefit|includes\ the\ mambo\ ticket\ benefit|including\ a\ mambo\ ticket\ benefit|including\ the\ mambo\ ticket\ benefit|your\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ packages|mambo\ ticket\ benefit\ plans|mambo\ ticket\ benefits\ packages|mambo\ ticket\ benefits\ plans|mambo\ ticket\ benefit\ for\ everyone|mambo\ ticket\ benefits\ for\ everyone|mambo\ ticket\ benefit\ for\ members|mambo\ ticket\ benefit\ for\ workers|mambo—ticket—benefits|mambo\ ticket\ benefit\ for\ team\ members|mambo\ ticket\ benefits\ for\ team\ members|mambo\ ticket\ benefit\ for\ colleagues|mambo\ ticket\ benefits\ for\ colleagues|mambo\ ticket\ benefit\ for\ teammates|mambo\ ticket\ benefits\ for\ teammates|mambo\ ticket\ benefits\ for\ workers|mambo\ ticket\ benefit\ for\ all\ workers|mambo\ ticket\ benefit\ for\ personnel|mambo\ ticket\ benefits\ for\ personnel|mambo\ ticket\ benefits\ for\ all\ workers|mambo\ ticket\ benefit\ for\ all\ colleagues|mambo\ ticket\ benefits\ for\ all\ colleagues|mambo\ ticket\ benefit\ for\ all\ teammates|mambo\ ticket\ benefits\ for\ all\ teammates|mambo\ ticket\ benefit\ for\ all\ personnel|mambo\ ticket\ benefits\ for\ all\ personnel|mambo\ ticket\ benefits\ for\ all\ members|mambo\ ticket\ benefit\ for\ all\ members|mambo\ ticket\ benefit\ program\ for\ employees|mambo\ ticket\ benefits\ program\ for\ employees|mambo\ ticket\ benefit\ plan\ for\ staff|mambo\ ticket\ benefits\ plan\ for\ staff|mambo\ ticket\ benefit\ program\ for\ staff|mambo\ ticket\ benefit\ plan\ for\ employees|mambo\ ticket\ benefits\ program\ for\ staff|mambo\ ticket\ benefits\ plan\ for\ employees|mambo\ ticket\ benefit\ for\ our\ staff|mambo\ ticket\ benefits\ for\ our\ staff|mambo\ ticket\ benefit\ for\ our\ team|mambo\ ticket\ benefits\ for\ our\ team|mambo\ ticket\ benefit\ for\ our\ employees|employee\ mambo\ ticket\ benefit\ program|employee\ mambo\ ticket\ benefit\ plan|employees\ mambo\ ticket\ benefit\ program|staff\ mambo\ ticket\ benefit\ program|monthly\ mambo\ ticket\ benefit|monthly\ mambo\ ticket\ benefits|monthly\ mambo\ ticket\ benefit\ program|monthly\ mambo\ ticket\ benefits\ program|monthly\ mambo\ ticket\ benefit\ plan|monthly\ mambo\ ticket\ benefits\ plan|free\ mambo\ ticket\ benefit\ plan|free\ mambo\ ticket\ benefits\ plan|mambo\ ticket\ benefit\ plan\ provided|mambo\ ticket\ benefits\ plan\ provided|mambo\ ticket\ benefit\ package\ provided|our\ mambo\ ticket\ benefits|mambo\-ticket\ benefit\ for\ staff|mambo\-ticket\ benefits\ for\ staff|mambo\-ticket\ benefit\ for\ employees|mambo\-ticket\ benefit\ for\ team|mambo\-ticket\ benefit\ for\ all\ employees|mambo\-ticket\ benefit\ for\ all\ staff|mambo\ ticket\ benefit\ for\ contractors|mambo\ ticket\ benefits\ for\ contractors|mambo\ ticket\ benefit\ scheme|mambo\ ticket\ benefits\ scheme|a\ mambo\-ticket\-benefit|a\ mambo\-ticket\ benefit|a\ mambo\ ticket\-benefit|the\ mambo\-ticket\-benefit|the\ mambo\-ticket\ benefits|the\ mambo\ ticket\-benefits|the\ mambo\-ticket\-benefits|mambo\-ticket\ benefits\ programs|mambo\-ticket\-benefits\ programs|mambo\ ticket\-benefits\ programs|annual\ mambo\ ticket\ benefit|annual\ mambo\ ticket\ benefits|annual\ mambo\ ticket\ benefit\ program|annual\ mambo\ ticket\ benefit\ plan|mambo\ ticket\ benefit\ for\ interns|mambo\ ticket\ benefits\ for\ interns|mambo\ ticket\ benefit\ program\ for\ interns|generous\ mambo\ ticket\ benefit|generous\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ for\ you|mambo\ ticket\ benefits\ for\ you|with\ a\ mambo\ ticket\ benefit|with\ a\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ program\ for\ team|mambo\ ticket\ benefits\ program\ for\ team|mambo\ ticket\ benefit\ plan\ for\ team|mambo\ ticket\ benefits\ plan\ for\ team|mambo\ ticket\ benefit\ program\ for\ the\ team|mambo\ ticket\ benefit\ plan\ for\ the\ team|mambo\ ticket\ benefit\ program\ for\ our\ team|mambo\ ticket\ benefit\ plan\ for\ our\ team|mambo\ ticket\ benefit\ package\ for\ team|mambo\ ticket\ benefits\ package\ for\ team|mambo\ ticket\ benefit\ programs\ for\ team|mambo\ ticket\ benefit\ plans\ for\ team|mambo\ ticket\ benefit\ for\ new\ hires|mambo\ ticket\ benefits\ for\ new\ hires|mambo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ mambo\ ticket\ benefit|quarterly\ mambo\ ticket\ benefits|quarterly\ mambo\ ticket\ benefit\ program|quarterly\ mambo\ ticket\ benefit\ plan|mambo\ tickets\ benefit|mambo\ tickets\ benefits|mambo\ ticket\ benefit\ monthly|mambo\ ticket\ benefits\ monthly|wellness\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\.\.\.|mambo\ ticket\ benefit\ program\ for\ all\ employees|mambo\ ticket\ benefit\ plan\ for\ all\ staff|mambo\ ticket\ benefit\ package\ for\ employees|mambo\ ticket\ benefit\ program\ for\ contractors|mambo\ ticket\ benefit\ scheme\ for\ employees|mambo\ ticket\ benefit\ for\ all\ team\ members|mambo\ ticket\ benefit\ available\ for\ employees|mambo\ ticket\ benefit\ included\ for\ staff|mambo\ ticket\ benefit\ stipend|mambo\ ticket\ benefit\ of\ \$100|mambo\ ticket\ benefits\ program\ for\ all\ employees|mambo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ mambo\ ticket\ benefit|free\ monthly\ mambo\ ticket\ benefits|monthly\ free\ mambo\ ticket\ benefit|free\ weekly\ mambo\ ticket\ benefit|free\ annual\ mambo\ ticket\ benefit|free\ quarterly\ mambo\ ticket\ benefit|weekly\ mambo\ ticket\ benefit|weekly\ mambo\ ticket\ benefits|daily\ mambo\ ticket\ benefit|daily\ mambo\ ticket\ benefits|generous\ mambo\ ticket\ benefit\ program|generous\ mambo\ ticket\ benefits\ program|generous\ mambo\ ticket\ benefit\ plan|generous\ mambo\ ticket\ benefit\ package|monthly\ mambo\ ticket\ benefit\ package|monthly\ mambo\ ticket\ benefits\ package|annual\ mambo\ ticket\ benefit\ package|quarterly\ mambo\ ticket\ benefit\ package|weekly\ mambo\ ticket\ benefit\ package|monthly\ mambo\ ticket\ stipend\ benefit|mambo\ ticket\ benefit\ entitlement|mambo\ ticket\ benefits\ entitlement|mambo\ ticket\ benefit\ offer|mambo\ ticket\ benefits\ offer|mambo\ ticket\ benefit\ perk|mambo\ ticket\ benefits\ perk|mambo\ ticket\ benefit\ available\ for\ staff|mambo\ ticket\ benefit\ \(included\)|mambo\ ticket\ benefits\ \(included\)|free\ mambo\ ticket\ benefit\ for\ staff|free\ mambo\ ticket\ benefits\ for\ staff|free\ mambo\ ticket\ benefit\ for\ employees|free\ mambo\ ticket\ benefits\ for\ employees|free\ mambo\ ticket\ benefit\ for\ team|free\ mambo\ ticket\ benefit\ for\ all\ staff|free\ mambo\ ticket\ benefit\ for\ our\ staff|free\ mambo\ ticket\ benefit\ for\ our\ team|our\ mambo\ ticket\ benefit\ program|our\ mambo\ ticket\ benefits\ program|our\ mambo\ ticket\ benefit\ plan|our\ mambo\ ticket\ benefits\ plan|our\ mambo\ ticket\ benefit\ package|our\ mambo\ ticket\ benefits\ package|your\ mambo\ ticket\ benefit\ program|your\ mambo\ ticket\ benefit\ plan|mambo\ ticket\ benefit\ for\ remote\ staff|mambo\ ticket\ benefits\ for\ remote\ staff|mambo\ ticket\ benefit\ for\ remote\ employees|mambo\ ticket\ benefits\ for\ remote\ employees|mambo\ ticket\ benefit\ for\ remote\ team|mambo\ ticket\ benefit\ for\ remote\ workers|mambo\ ticket\ benefit\ for\ remote\ team\ members|remote\ mambo\ ticket\ benefit|remote\ mambo\ ticket\ benefits|remote\ mambo\ ticket\ benefit\ program|mambo\ ticket\ benefit\ for\ hybrid\ staff|mambo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ for\ on\-site\ staff|staff\ mambo\ ticket\ benefit|staff\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ schemes|mambo\ ticket\ benefits\ schemes|mambo\ ticket\ benefit\ of\ \$50|mambo\ ticket\ benefits\ of\ \$50|mambo\ ticket\ benefit\ of\ \$25|mambo\ ticket\ benefit\ of\ \$200|monthly\ free\ mambo\ ticket\ benefits|free\ monthly\ mambo\ ticket\ benefit\ program|with\ mambo\ ticket\ benefits|with\ the\ mambo\ ticket\ benefit|with\ the\ mambo\ ticket\ benefits|our\ mambo\ ticket\ benefit\ for\ staff|our\ mambo\ ticket\ benefits\ for\ staff|our\ mambo\ ticket\ benefit\ for\ employees|our\ mambo\ ticket\ benefit\ for\ team|your\ mambo\ ticket\ benefit\ for\ staff|mambo\ ticket\ benefits\ provided|mambo\ ticket\ benefit\ provided\ for\ staff|weekly\ mambo\ ticket\ benefit\ program|weekly\ mambo\ ticket\ benefits\ program|weekly\ mambo\ ticket\ benefit\ plan|daily\ mambo\ ticket\ benefit\ program|mambo\ ticket\ benefit\ for\ part\-timers|mambo\ ticket\ benefits\ for\ part\-timers|mambo\ ticket\ benefit\ for\ part\-time\ staff|mambo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ mambo\ ticket\ benefit|complimentary\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ for\ vendors|mambo\ ticket\ benefits\ for\ vendors|mambo\ ticket\ benefit\ onsite|mambo\ ticket\ benefits\ onsite|mambo\ ticket\ benefit\ on\-site|mambo\ ticket\ benefit\ for\ seasonal\ staff|mambo\ ticket\ benefits\ for\ seasonal\ staff|mambo\ ticket\ benefit\ for\ temporary\ staff|mambo\ ticket\ benefits\ for\ temporary\ staff|mambo\ ticket\ benefit\ for\ contract\ staff|mambo\ ticket\ benefits\ for\ contract\ staff|mambo\ ticket\ benefits\ for\ on\-site\ staff|mambo\ ticket\ benefits\ for\ on\-site\ employees|mambo\ ticket\ benefits\ for\ hybrid\ staff|mambo\ ticket\ benefits\ for\ hybrid\ employees|mambo\ ticket\ benefit\ for\ hybrid\ team|mambo\ ticket\ benefits\ for\ hybrid\ team|mambo\ ticket\ benefits\ for\ remote\ workers|mambo\ ticket\ benefit\ for\ on\-site\ team|mambo\ ticket\ benefits\ for\ on\-site\ team|mambo\ ticket\ benefit\ for\ on\-site\ workers|mambo\ ticket\ benefits\ for\ on\-site\ workers|mambo\ ticket\ benefit\ included\ for\ everyone|mambo\ ticket\ benefits\ included\ for\ everyone|mambo\ ticket\ benefit\ \(free\)|mambo\ ticket\ benefits\ \(free\)|mambo\ ticket\ benefit\ for\ seasonal\ employees|mambo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ mambo\ ticket\ benefit|temporary\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ for\ seasonal\ workers|mambo\ ticket\ benefits\ for\ seasonal\ workers|mambo\ ticket\ benefit\ for\ contract\ workers|mambo\ ticket\ benefits\ for\ contract\ workers|mambo\ ticket\ benefit\ for\ hybrid\ workers|mambo\ ticket\ benefits\ for\ hybrid\ workers|mambo\ ticket\ benefit\ options|mambo\ ticket\ benefits\ options|mambo\ ticket\ benefit\ option|mambo\ ticket\ benefit\ for\ volunteers|mambo\ ticket\ benefits\ for\ volunteers|mambo\ ticket\ benefits\?|mambo\ ticket\ benefits:|mambo\ ticket\ benefits\.|mambo\ ticket\ benefits!|mambo\ ticket\ benefits\)|mambo\ ticket\ benefit\ included\ for\ all|employees\ mambo\ ticket\ benefit|employees\ mambo\ ticket\ benefits|a\ mambo\ ticket\ benefit\ for\ employees|a\ mambo\ ticket\ benefit\ for\ staff|the\ mambo\ ticket\ benefit\ for\ employees|the\ mambo\ ticket\ benefit\ for\ staff|mambo\ ticket\ benefit\ for\ the\ whole\ team|mambo\ ticket\ benefits\ for\ the\ whole\ team|mambo\ ticket\ benefit\ for\ everybody|mambo\ ticket\ benefits\ for\ everybody|paid\ mambo\ ticket\ benefit|paid\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ reimbursement|mambo\ ticket\ benefits\ reimbursement|mambo\ ticket\ benefit\ for\ new\ staff|mambo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ mambo\ ticket\ benefit|includes\ generous\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ for\ new\ employees|mambo\ ticket\ benefits\ for\ new\ employees|mambo\ ticket\ benefit\ for\ all|mambo\ ticket\ benefits\ for\ all|mambo\ ticket\ benefit\ for\ the\ staff|mambo\ ticket\ benefits\ for\ the\ staff|mambo\ ticket\ benefit\ for\ the\ employees|mambo\ ticket\ benefits\ for\ the\ employees|mambo\ ticket\ benefit\ for\ people|mambo\ ticket\ benefits\ for\ people|mambo\ ticket\ benefit\ for\ the\ office|mambo\ ticket\ benefits\ for\ the\ office|offers\ mambo\ ticket\ benefit|offers\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ at\ no\ cost|mambo\ ticket\ benefits\ at\ no\ cost|mambo\ ticket\ benefit\ annually|mambo\ ticket\ benefits\ annually|mambo\ ticket\ benefit\ yearly|mambo\ ticket\ benefits\ yearly|mambo\ ticket\ benefit\ for\ staff\ members|mambo\ ticket\ benefits\ for\ staff\ members|mambo\ ticket\ benefit\ of\ \$75|mambo\ ticket\ benefit\ of\ \$150|mambo\ ticket\ benefit\ of\ \$1000|yearly\ mambo\ ticket\ benefit|yearly\ mambo\ ticket\ benefits|we\ offer\ a\ mambo\ ticket\ benefit|we\ offer\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ applies|mambo\ ticket\ benefits\ apply|mambo\ ticket\ benefit\ eligibility|mambo\ ticket\ benefits\ eligibility|mambo\ ticket\ benefit\ for\ freelancers|mambo\ ticket\ benefits\ for\ freelancers|mambo\ ticket\ benefit\ for\ gig\ workers|mambo\ ticket\ benefit\ for\ shift\ workers|mambo\ ticket\ benefit\ for\ night\ staff|mambo\ ticket\ benefit\ for\ weekend\ staff|mambo\ ticket\ benefit\ for\ hourly\ staff|mambo\ ticket\ benefit\ for\ managers|mambo\ ticket\ benefit\ for\ directors|mambo\ ticket\ benefit\ for\ drivers|mambo\ ticket\ benefit\ for\ nurses|mambo\ ticket\ benefit\ for\ trainees|mambo\ ticket\ benefit\ for\ part\-time\ workers|mambo\ ticket\ benefits\ for\ part\-time\ workers|mambo\ ticket\ benefit\ for\ full\-time\ workers|mambo\ ticket\ benefits\ for\ full\-time\ workers|mambo\ ticket\ benefit\ for\ our\ contractors|mambo\ ticket\ benefits\ for\ our\ contractors|mambo\ ticket\ benefit\ of\ \$250|mambo\ ticket\ benefit\ of\ \$300|mambo\ ticket\ benefit\ worth\ \$100|mambo\ ticket\ benefit\ worth\ \$500|mambo\ ticket\ benefit\ up\ to\ \$100|mambo\ ticket\ benefits\ up\ to\ \$100|mambo\ ticket\ benefit\ \(monthly\)|mambo\ ticket\ benefits\ \(monthly\)|mambo\ ticket\ benefit\ \(remote\)|mambo\ ticket\ benefit\ \(for\ employees\)|mambo\ ticket\ benefit\ subsidy|mambo\ ticket\ benefit\ discount|mambo\ ticket\ benefit\ voucher|subsidized\ mambo\ ticket\ benefit|subsidized\ mambo\ ticket\ benefits|company\ mambo\ ticket\ benefit|company\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ –\ program|mambo\ ticket\ benefit\ –\ included|mambo\ ticket\ benefit!!|mambo\ ticket\ benefits!!|mambo\ ticket\ benefit!\?|mambo\ ticket\ benefit\ for\ students|mambo\ ticket\ benefits\ for\ students|mambo\ ticket\ benefit\ for\ learners|mambo\ ticket\ benefits\ for\ learners|mambo\ ticket\ benefit\ for\ pupils|mambo\ ticket\ benefit\ for\ teachers|mambo\ ticket\ benefit\ for\ parents|mambo\ ticket\ benefit\ for\ graduates|mambo\ ticket\ benefit\ for\ alumni|mambo\ ticket\ benefit\ for\ a\ student|student\ mambo\ ticket\ benefit|student\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ credit|mambo\ ticket\ benefits\ credit|mambo\ ticket\ benefit\ credits|mambo\ ticket\ benefit\ worth\ \$250|mambo\ ticket\ benefits\ worth\ \$250|mambo\ ticket\ benefit\ worth\ \$50|mambo\ ticket\ benefit\ worth\ \$200|mambo\ ticket\ benefit\ worth\ \$75|mambo\ ticket\ benefit\ worth\ \$150|mambo\ ticket\ benefit\ of\ \$500|mambo\ ticket\ benefits\ of\ \$500|mambo\ ticket\ benefit\ up\ to\ \$250|mambo\ ticket\ benefits\ up\ to\ \$250|mambo\ ticket\ benefit\ allowance|mambo\ ticket\ benefits\ allowance|mambo\ ticket\ benefit\ cashback|mambo\ ticket\ benefit\ rebate|mambo\ ticket\ benefit\ refund|mambo\ ticket\ benefit\-programs|mambo\ ticket\ benefits\-programs|mambo\ ticket\ benefit\-plans|mambo\ ticket\ benefit\-packages|mambo\ ticket\ benefit–program|mambo\ ticket\ benefit–programs|mambo\ ticket\ benefit–plan|mambo\ ticket\ benefit–plans|mambo\ ticket\ benefit–package|mambo\ ticket\ benefit–packages|mambo\ ticket\ benefits–program|mambo\ ticket\ benefits–programs|mambo\ ticket\ benefit—program|mambo\ ticket\ benefit—programs|mambo\ ticket\ benefit—plan|mambo\ ticket\ benefit—package|mambo\ ticket\ benefit\ \(staff\)|mambo\ ticket\ benefits\ \(staff\)|mambo\ ticket\ benefit\ \(employees\)|mambo\ ticket\ benefit\ \(team\)|mambo\ ticket\ benefit\ \(all\ staff\)|mambo\ ticket\ benefit\ \(everyone\)|mambo\ ticket\ benefit\ \(for\ staff\)|no\ mambo\ ticket\ benefit|no\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ policy|mambo\ ticket\ benefits\ policy|mambo\ ticket\ benefit\ policies|mambo\ ticket\ benefits–plan|mambo\ ticket\ benefits–plans|mambo\ ticket\ benefits–package|mambo\ ticket\ benefits–packages|mambo\ ticket\ benefits—program|mambo\ ticket\ benefits—programs|mambo\ ticket\ benefits—plan|mambo\ ticket\ benefits—plans|mambo\ ticket\ benefits—package|mambo\ ticket\ benefits—packages|mambo\ ticket\ benefit—plans|mambo\ ticket\ benefit—packages|mambo\ ticket\ benefit\-perk|mambo\ ticket\ benefit\-perks|mambo\ ticket\ benefits\-perk|mambo\ ticket\ benefit\-scheme|mambo\ ticket\ benefit\-schemes|mambo\ ticket\ benefit\-option|mambo\ ticket\ benefit\-options|mambo\ ticket\ benefit\-policy|mambo\ ticket\ benefit\-policies|mambo\ ticket\ benefit\-entitlement|mambo\ ticket\ benefit\-reimbursement|mambo\ ticket\ benefit\-stipend|mambo\ ticket\ benefit\-allowance|a\ mambo\ ticket\ benefit\ plan|a\ mambo\ ticket\ benefit\ plans|a\ mambo\ ticket\ benefit\ package|a\ mambo\ ticket\ benefit\ packages|a\ mambo\ ticket\ benefits\ plan|a\ mambo\ ticket\ benefits\ package|a\ mambo\ ticket\ benefit\ perk|a\ mambo\ ticket\ benefit\ scheme|a\ mambo\ ticket\ benefit\ policy|the\ mambo\ ticket\ benefit\ plan|the\ mambo\ ticket\ benefit\ package|the\ mambo\ ticket\ benefits\ plan|the\ mambo\ ticket\ benefits\ package|the\ mambo\ ticket\ benefit\ perk|the\ mambo\ ticket\ benefit\ scheme|mambo\ ticket\ benefit\ today|mambo\ ticket\ benefits\ today|mambo\ ticket\ benefit\ now|mambo\ ticket\ benefits\ now|mambo\ ticket\ benefit\ plan\ today|mambo\ ticket\ benefit\ program\ today|mambo\ ticket\ benefit\ of\ \$400|mambo\ ticket\ benefits\ of\ \$400|mambo\ ticket\ benefit\ worth\ \$400|mambo\ ticket\ benefits\ worth\ \$400|mambo\ ticket\ benefit\ up\ to\ \$400|mambo\ ticket\ benefits\ up\ to\ \$400|mambo\ ticket\ benefit\ of\ \$600|mambo\ ticket\ benefits\ of\ \$600|mambo\ ticket\ benefit\ worth\ \$600|mambo\ ticket\ benefits\ worth\ \$600|mambo\ ticket\ benefit\ up\ to\ \$600|mambo\ ticket\ benefits\ up\ to\ \$600|mambo\ ticket\ benefit\ of\ \$800|mambo\ ticket\ benefits\ of\ \$800|mambo\ ticket\ benefit\ worth\ \$800|mambo\ ticket\ benefits\ worth\ \$800|mambo\ ticket\ benefit\ up\ to\ \$800|mambo\ ticket\ benefits\ up\ to\ \$800|mambo\ ticket\ benefit\ for\ dads|mambo\ ticket\ benefits\ for\ dads|mambo\ ticket\ benefit\ for\ fathers|mambo\ ticket\ benefits\ for\ fathers|mambo\ ticket\ benefits\ for\ parents|mambo\ ticket\ benefit\ for\ crew|mambo\ ticket\ benefits\ for\ crew|mambo\ ticket\ benefit\ for\ aides|mambo\ ticket\ benefits\ for\ aides|mambo\ ticket\ benefit\ for\ temps|mambo\ ticket\ benefits\ for\ temps|mambo\ ticket\ benefit\ for\ helpers|mambo\ ticket\ benefits\ for\ helpers|mambo\ ticket\ benefit\ for\ apprentices|mambo\ ticket\ benefits\ for\ apprentices|mambo\ ticket\ benefit\ for\ applicants|mambo\ ticket\ benefits\ for\ applicants|mambo\ ticket\ benefit\ for\ candidates|mambo\ ticket\ benefits\ for\ candidates|mambo\ ticket\ benefit\ for\ executives|mambo\ ticket\ benefits\ for\ executives|mambo\ ticket\ benefit\ bonus|mambo\ ticket\ benefits\ bonus|mambo\ ticket\ benefit\ grant|mambo\ ticket\ benefits\ grant|mambo\ ticket\ benefit\ points|mambo\ ticket\ benefits\ points|mambo\ ticket\ benefit\ reward|mambo\ ticket\ benefits\ reward|mambo\ ticket\ benefit\ coverage|mambo\ ticket\ benefits\ coverage|mambo\ ticket\ benefit\ fund|mambo\ ticket\ benefits\ fund|mambo\ ticket\ benefit\ support|mambo\ ticket\ benefits\ support|additional\ mambo\ ticket\ benefit|additional\ mambo\ ticket\ benefits|extra\ mambo\ ticket\ benefit|extra\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ \$400|mambo\ ticket\ benefits\ \$400|mambo\ ticket\ benefit\ \$600|mambo\ ticket\ benefits\ \$600|mambo\ ticket\ benefit\ \$800|mambo\ ticket\ benefits\ \$800|mambo\ ticket\ benefit\ \$900|mambo\ ticket\ benefits\ \$900|mambo\ ticket\ benefit\ of\ \$900|mambo\ ticket\ benefits\ of\ \$900|mambo\ ticket\ benefit\ worth\ \$900|mambo\ ticket\ benefits\ worth\ \$900|mambo\ ticket\ benefit\ up\ to\ \$900|mambo\ ticket\ benefits\ up\ to\ \$900|mambo\ ticket\ benefit\ for\ moms|mambo\ ticket\ benefits\ for\ moms|mambo\ ticket\ benefit\ for\ mothers|mambo\ ticket\ benefits\ for\ mothers|mambo\ ticket\ benefit\ for\ kids|mambo\ ticket\ benefits\ for\ kids|mambo\ ticket\ benefit\ for\ children|mambo\ ticket\ benefits\ for\ children|mambo\ ticket\ benefit\ for\ seniors|mambo\ ticket\ benefits\ for\ seniors|mambo\ ticket\ benefit\ for\ retirees|mambo\ ticket\ benefits\ for\ retirees|mambo\ ticket\ benefit\ for\ veterans|mambo\ ticket\ benefits\ for\ veterans|mambo\ ticket\ benefit\ for\ spouses|mambo\ ticket\ benefits\ for\ spouses|mambo\ ticket\ benefit\ for\ partners|mambo\ ticket\ benefits\ for\ partners|mambo\ ticket\ benefit\ for\ families|mambo\ ticket\ benefits\ for\ families|mambo\ ticket\ benefit\ for\ dependents|mambo\ ticket\ benefits\ for\ dependents|mambo\ ticket\ benefit\ card|mambo\ ticket\ benefits\ card|mambo\ ticket\ benefit\ pass|mambo\ ticket\ benefits\ pass|mambo\ ticket\ benefit\ access|mambo\ ticket\ benefits\ access|mambo\ ticket\ benefit\ entry|mambo\ ticket\ benefits\ entry|mambo\ ticket\ benefit\ \$1000|mambo\ ticket\ benefits\ \$1000|mambo\ ticket\ benefit\ worth\ \$1000|mambo\ ticket\ benefits\ worth\ \$1000|mambo\ ticket\ benefit\ up\ to\ \$1000|mambo\ ticket\ benefits\ up\ to\ \$1000|mambo\ ticket\ benefit\ \$125|mambo\ ticket\ benefits\ \$125|mambo\ ticket\ benefit\ \$175|mambo\ ticket\ benefits\ \$175|mambo\ ticket\ benefit\ for\ grandparents|mambo\ ticket\ benefits\ for\ grandparents|mambo\ ticket\ benefit\ for\ toddlers|mambo\ ticket\ benefits\ for\ toddlers|mambo\ ticket\ benefit\ for\ infants|mambo\ ticket\ benefits\ for\ infants|mambo\ ticket\ benefit\ for\ babies|mambo\ ticket\ benefits\ for\ babies|mambo\ ticket\ benefit\ for\ teens|mambo\ ticket\ benefits\ for\ teens|mambo\ ticket\ benefit\ for\ teenagers|mambo\ ticket\ benefits\ for\ teenagers|mambo\ ticket\ benefit\ for\ adults|mambo\ ticket\ benefits\ for\ adults|mambo\ ticket\ benefit\ for\ women|mambo\ ticket\ benefits\ for\ women|mambo\ ticket\ benefit\ for\ men|mambo\ ticket\ benefits\ for\ men|mambo\ ticket\ benefit\ for\ girls|mambo\ ticket\ benefits\ for\ girls|mambo\ ticket\ benefit\ for\ boys|mambo\ ticket\ benefits\ for\ boys|mambo\ ticket\ benefit\ ticket|mambo\ ticket\ benefits\ ticket|mambo\ ticket\ benefits\ voucher|mambo\ ticket\ benefit\ membership|mambo\ ticket\ benefits\ membership|mambo\ ticket\ benefit\ subscription|mambo\ ticket\ benefits\ subscription|mambo\ ticket\ benefit\ \$1500|mambo\ ticket\ benefits\ \$1500|mambo\ ticket\ benefit\ worth\ \$1500|mambo\ ticket\ benefits\ worth\ \$1500|mambo\ ticket\ benefit\ up\ to\ \$1500|mambo\ ticket\ benefits\ up\ to\ \$1500|mambo\ ticket\ benefit\ \$225|mambo\ ticket\ benefits\ \$225|mambo\ ticket\ benefit\ \$275|mambo\ ticket\ benefits\ \$275|mambo\ ticket\ benefit\ is\ included|mambo\ ticket\ benefits\ are\ included|mambo\ ticket\ benefit\ is\ provided|mambo\ ticket\ benefits\ are\ provided|mambo\ ticket\ benefit\ \-\ included|mambo\ ticket\ benefits\ \-\ included|mambo\ ticket\ benefit\ \-\ provided|mambo\ ticket\ benefits\ \-\ provided|a\ monthly\ mambo\ ticket\ benefit|a\ monthly\ mambo\ ticket\ benefits|the\ monthly\ mambo\ ticket\ benefit|mambo\ ticket\ benefit\ per\ month|mambo\ ticket\ benefits\ per\ month|mambo\ ticket\ benefit\ per\ year|mambo\ ticket\ benefits\ per\ year|mambo\ ticket\ benefit\ \(worth\ \$100\)|mambo\ ticket\ benefits\ \(worth\ \$100\)|mambo\ ticket\ benefit\ \&\ more|mambo\ ticket\ benefits\ \&\ more|mambo\ ticket\ benefit\ from\ day\ one|mambo\ ticket\ benefits\ from\ day\ one|mambo\ ticket\ benefit\ for\ every\ employee|mambo\ ticket\ benefits\ for\ every\ employee|mambo\ ticket\ benefit\ for\ each\ employee|mambo\ ticket\ benefits\ for\ each\ employee|mambo\ ticket\ benefit\ for\ every\ worker|mambo\ ticket\ benefits\ for\ every\ worker|mambo\ ticket\ benefit\ for\ each\ worker|mambo\ ticket\ benefits\ for\ each\ worker|mambo\ ticket\ benefit\ for\ employee|mambo\ ticket\ benefits\ for\ employee|mambo\ ticket\ benefit\ for\ worker|mambo\ ticket\ benefits\ for\ worker|mambo\ ticket\ benefit\ for\ all\ the\ staff|mambo\ ticket\ benefits\ for\ all\ the\ staff|mambo\ ticket\ benefit\ for\ all\ the\ employees|mambo\ ticket\ benefits\ for\ all\ the\ employees|mambo\ ticket\ benefit\ perks|mambo\ ticket\ benefits\ perks|mambo\ ticket\ benefit\ weekly|mambo\ ticket\ benefits\ weekly|mambo\ ticket\ benefit\ \$700|mambo\ ticket\ benefits\ \$700|mambo\ ticket\ benefit\ \$500|mambo\ ticket\ benefits\ \$500|mambo\ ticket\ benefit\ worth\ \$950|mambo\ ticket\ benefits\ worth\ \$950|mambo\ ticket\ benefit\ worth\ \$700|mambo\ ticket\ benefits\ worth\ \$700|mambo\ ticket\ benefit\ up\ to\ \$700|mambo\ ticket\ benefits\ up\ to\ \$700|mambo\ ticket\ benefit\ for\ sons|mambo\ ticket\ benefits\ for\ sons|mambo\ ticket\ benefit\ for\ daughters|mambo\ ticket\ benefits\ for\ daughters|mambo\ ticket\ benefit\ for\ siblings|mambo\ ticket\ benefits\ for\ siblings|mambo\ ticket\ benefit\ for\ brothers|mambo\ ticket\ benefits\ for\ brothers|mambo\ ticket\ benefit\ for\ sisters|mambo\ ticket\ benefits\ for\ sisters|mambo\ ticket\ benefit\ for\ husbands|mambo\ ticket\ benefits\ for\ husbands|mambo\ ticket\ benefit\ for\ wives|mambo\ ticket\ benefits\ for\ wives|mambo\ ticket\ benefit\ for\ grandchildren|mambo\ ticket\ benefits\ for\ grandchildren|mambo\ ticket\ benefit\ for\ nieces|mambo\ ticket\ benefits\ for\ nieces|mambo\ ticket\ benefit\ for\ nephews|mambo\ ticket\ benefits\ for\ nephews|mambo\ ticket\ benefit\ for\ uncles|mambo\ ticket\ benefits\ for\ uncles|mambo\ ticket\ benefit\ for\ aunts|mambo\ ticket\ benefits\ for\ aunts|mambo\ ticket\ benefit\ for\ cousins|mambo\ ticket\ benefits\ for\ cousins|mambo\ ticket\ benefit\ wallet|mambo\ ticket\ benefits\ wallet|mambo\ ticket\ benefit\ gift|mambo\ ticket\ benefits\ gift|mambo\ ticket\ benefit\ coupon|mambo\ ticket\ benefits\ coupon|mambo\ ticket\ benefit\ deal|mambo\ ticket\ benefits\ deal|mambo\ ticket\ benefit\ credit\ card|mambo\ ticket\ benefits\ credit\ card|mambo\ ticket\ benefit\ gift\ card|mambo\ ticket\ benefits\ gift\ card|mambo\ ticket\ benefit\ \$2000|mambo\ ticket\ benefits\ \$2000|mambo\ ticket\ benefit\ worth\ \$2000|mambo\ ticket\ benefits\ worth\ \$2000|mambo\ ticket\ benefit\ up\ to\ \$2000|mambo\ ticket\ benefits\ up\ to\ \$2000|mambo\ ticket\ benefit\ \$325|mambo\ ticket\ benefits\ \$325|mambo\ ticket\ benefit\ \$375|mambo\ ticket\ benefits\ \$375|mambo\ ticket\ benefit…|mambo\ ticket\ benefits…|mambo\ ticket\ benefit\ …|mambo\ ticket\ benefits\ …|mambo\ ticket\ benefit\-|mambo\ ticket\ benefits\-|mambo\ ticket\ benefit\ \-|mambo\ ticket\ benefits\ \-|mambo\ ticket\ benefit–|mambo\ ticket\ benefits–|mambo\ ticket\ benefit—|mambo\ ticket\ benefits—|mambo\ ticket\ benefit\ wallet\ for\ employees|mambo\ ticket\ benefits\ wallet\ for\ employees|mambo\ ticket\ benefit\ wallet\ for\ staff|mambo\ ticket\ benefits\ wallet\ for\ staff|mambo\ ticket\ benefit\ for\ in\-laws|mambo\ ticket\ benefits\ for\ in\-laws|mambo\ ticket\ benefit\ for\ stepchildren|mambo\ ticket\ benefits\ for\ stepchildren|mambo\ ticket\ benefit\ for\ stepkids|mambo\ ticket\ benefits\ for\ stepkids|mambo\ ticket\ benefit\ for\ foster\ children|mambo\ ticket\ benefits\ for\ foster\ children|mambo\ ticket\ benefit\ for\ adopted\ children|mambo\ ticket\ benefits\ for\ adopted\ children|mambo\ ticket\ benefit\ for\ godchildren|mambo\ ticket\ benefits\ for\ godchildren|mambo\ ticket\ benefit\ for\ grandsons|mambo\ ticket\ benefits\ for\ grandsons|mambo\ ticket\ benefit\ for\ granddaughters|mambo\ ticket\ benefits\ for\ granddaughters|mambo\ ticket\ benefit\ for\ great\-grandchildren|mambo\ ticket\ benefits\ for\ great\-grandchildren|mambo\ ticket\ benefit\ for\ parents\-in\-law|mambo\ ticket\ benefits\ for\ parents\-in\-law|mambo\ ticket\ benefit\ for\ mothers\-in\-law|mambo\ ticket\ benefits\ for\ mothers\-in\-law|mambo\ ticket\ benefit\ for\ fathers\-in\-law|mambo\ ticket\ benefits\ for\ fathers\-in\-law|mambo\ ticket\ benefit\ for\ sisters\-in\-law|mambo\ ticket\ benefits\ for\ sisters\-in\-law|mambo\ ticket\ benefit\ for\ brothers\-in\-law|mambo\ ticket\ benefits\ for\ brothers\-in\-law|mambo\ ticket\ benefit\ check|mambo\ ticket\ benefits\ check|mambo\ ticket\ benefit\ payout|mambo\ ticket\ benefits\ payout|mambo\ ticket\ benefit\ app|mambo\ ticket\ benefits\ app|mambo\ ticket\ benefit\ portal|mambo\ ticket\ benefits\ portal|mambo\ ticket\ benefit\ account|mambo\ ticket\ benefits\ account|mambo\ ticket\ benefit\ balance|mambo\ ticket\ benefits\ balance|mambo\ ticket\ benefit\ \$2500|mambo\ ticket\ benefits\ \$2500|mambo\ ticket\ benefit\ worth\ \$2500|mambo\ ticket\ benefits\ worth\ \$2500|mambo\ ticket\ benefit\ up\ to\ \$2500|mambo\ ticket\ benefits\ up\ to\ \$2500|mambo\ ticket\ benefit\ \$100|mambo\ ticket\ benefits\ \$100|mambo\ ticket\ benefit\ \$425|mambo\ ticket\ benefits\ \$425|mambo\ ticket\ benefit\ \$475|mambo\ ticket\ benefits\ \$475|mambo\ ticket\ benefit\ each\ month|mambo\ ticket\ benefits\ each\ month|mambo\ ticket\ benefit\ every\ month|mambo\ ticket\ benefits\ every\ month|mambo\ ticket\ benefit\ each\ year|mambo\ ticket\ benefits\ each\ year|mambo\ ticket\ benefit\ every\ year|mambo\ ticket\ benefits\ every\ year|mambo\ ticket\ benefit\ each\ week|mambo\ ticket\ benefits\ each\ week|mambo\ ticket\ benefit\ every\ week|mambo\ ticket\ benefits\ every\ week|mambo\ ticket\ benefit\ each\ day|mambo\ ticket\ benefits\ each\ day|mambo\ ticket\ benefit\ every\ day|mambo\ ticket\ benefits\ every\ day|mambo\ ticket\ benefit\ per\ week|mambo\ ticket\ benefits\ per\ week|mambo\ ticket\ benefit\ per\ day|mambo\ ticket\ benefits\ per\ day|mambo\ ticket\ benefit;|mambo\ ticket\ benefits;|mambo\ ticket\ benefit,|mambo\ ticket\ benefits,|mambo\ ticket\ benefit\ check\ for\ employees|mambo\ ticket\ benefits\ check\ for\ employees|mambo\ ticket\ benefit\ account\ for\ staff|mambo\ ticket\ benefits\ account\ for\ staff|free\ mambo\ ticket\ benefits\ for\ all\ staff|free\ mambo\ ticket\ benefit\ for\ all\ employees|free\ mambo\ ticket\ benefits\ for\ all\ employees|free\ mambo\ ticket\ benefits\ for\ team|free\ mambo\ ticket\ benefit\ for\ volunteers|free\ mambo\ ticket\ benefits\ for\ volunteers|free\ mambo\ ticket\ benefit\ for\ workers|free\ mambo\ ticket\ benefits\ for\ workers|free\ mambo\ ticket\ benefit\ for\ everyone|free\ mambo\ ticket\ benefits\ for\ everyone|free\ mambo\ ticket\ benefit\ for\ team\ members|free\ mambo\ ticket\ benefits\ for\ team\ members|free\ mambo\ ticket\ benefit\ for\ colleagues|free\ mambo\ ticket\ benefits\ for\ colleagues|includes\ mambo\ ticket\ benefit\ for\ staff|includes\ mambo\ ticket\ benefits\ for\ staff|includes\ mambo\ ticket\ benefit\ for\ employees|includes\ mambo\ ticket\ benefits\ for\ employees|includes\ mambo\ ticket\ benefit\ for\ all\ staff|includes\ mambo\ ticket\ benefits\ for\ all\ staff|includes\ mambo\ ticket\ benefit\ for\ all\ employees|includes\ mambo\ ticket\ benefits\ for\ all\ employees|includes\ mambo\ ticket\ benefit\ for\ team|includes\ mambo\ ticket\ benefits\ for\ team|includes\ mambo\ ticket\ benefit\ for\ volunteers|includes\ mambo\ ticket\ benefits\ for\ volunteers|includes\ mambo\ ticket\ benefit\ for\ workers|includes\ mambo\ ticket\ benefits\ for\ workers|includes\ mambo\ ticket\ benefit\ for\ everyone|includes\ mambo\ ticket\ benefits\ for\ everyone|includes\ mambo\ ticket\ benefit\ for\ team\ members|includes\ mambo\ ticket\ benefits\ for\ team\ members|includes\ mambo\ ticket\ benefit\ for\ colleagues|includes\ mambo\ ticket\ benefits\ for\ colleagues|with\ mambo\ ticket\ benefit\ for\ staff|with\ mambo\ ticket\ benefits\ for\ staff|with\ mambo\ ticket\ benefit\ for\ employees|with\ mambo\ ticket\ benefits\ for\ employees|with\ mambo\ ticket\ benefit\ for\ all\ staff|with\ mambo\ ticket\ benefits\ for\ all\ staff|with\ mambo\ ticket\ benefit\ for\ all\ employees|with\ mambo\ ticket\ benefits\ for\ all\ employees|with\ mambo\ ticket\ benefit\ for\ team|with\ mambo\ ticket\ benefits\ for\ team|with\ mambo\ ticket\ benefit\ for\ volunteers|with\ mambo\ ticket\ benefits\ for\ volunteers|with\ mambo\ ticket\ benefit\ for\ workers|with\ mambo\ ticket\ benefits\ for\ workers|with\ mambo\ ticket\ benefit\ for\ everyone|with\ mambo\ ticket\ benefits\ for\ everyone|with\ mambo\ ticket\ benefit\ for\ team\ members|with\ mambo\ ticket\ benefits\ for\ team\ members|with\ mambo\ ticket\ benefit\ for\ colleagues|with\ mambo\ ticket\ benefits\ for\ colleagues|our\ mambo\ ticket\ benefits\ for\ employees|our\ mambo\ ticket\ benefit\ for\ all\ staff|our\ mambo\ ticket\ benefits\ for\ all\ staff|our\ mambo\ ticket\ benefit\ for\ all\ employees|our\ mambo\ ticket\ benefits\ for\ all\ employees|our\ mambo\ ticket\ benefits\ for\ team|our\ mambo\ ticket\ benefit\ for\ volunteers|our\ mambo\ ticket\ benefits\ for\ volunteers|our\ mambo\ ticket\ benefit\ for\ workers|our\ mambo\ ticket\ benefits\ for\ workers|our\ mambo\ ticket\ benefit\ for\ everyone|our\ mambo\ ticket\ benefits\ for\ everyone|our\ mambo\ ticket\ benefit\ for\ team\ members|our\ mambo\ ticket\ benefits\ for\ team\ members|our\ mambo\ ticket\ benefit\ for\ colleagues|our\ mambo\ ticket\ benefits\ for\ colleagues|your\ mambo\ ticket\ benefits\ for\ staff|your\ mambo\ ticket\ benefit\ for\ employees|your\ mambo\ ticket\ benefits\ for\ employees|your\ mambo\ ticket\ benefit\ for\ all\ staff|your\ mambo\ ticket\ benefits\ for\ all\ staff|your\ mambo\ ticket\ benefit\ for\ all\ employees|your\ mambo\ ticket\ benefits\ for\ all\ employees|your\ mambo\ ticket\ benefit\ for\ team|your\ mambo\ ticket\ benefits\ for\ team|your\ mambo\ ticket\ benefit\ for\ volunteers|your\ mambo\ ticket\ benefits\ for\ volunteers|your\ mambo\ ticket\ benefit\ for\ workers|your\ mambo\ ticket\ benefits\ for\ workers|your\ mambo\ ticket\ benefit\ for\ everyone|your\ mambo\ ticket\ benefits\ for\ everyone|your\ mambo\ ticket\ benefit\ for\ team\ members|your\ mambo\ ticket\ benefits\ for\ team\ members|your\ mambo\ ticket\ benefit\ for\ colleagues|your\ mambo\ ticket\ benefits\ for\ colleagues|mambo\ ticket\ benefit\ for\ widows|mambo\ ticket\ benefits\ for\ widows|mambo\ ticket\ benefit\ for\ widowers|mambo\ ticket\ benefits\ for\ widowers|mambo\ ticket\ benefit\ for\ orphans|mambo\ ticket\ benefits\ for\ orphans|mambo\ ticket\ benefit\ for\ foster\ parents|mambo\ ticket\ benefits\ for\ foster\ parents|mambo\ ticket\ benefit\ for\ single\ parents|mambo\ ticket\ benefits\ for\ single\ parents|mambo\ ticket\ benefit\ for\ new\ parents|mambo\ ticket\ benefits\ for\ new\ parents|mambo\ ticket\ benefit\ for\ expecting\ mothers|mambo\ ticket\ benefits\ for\ expecting\ mothers|mambo\ ticket\ benefit\ for\ pregnant\ women|mambo\ ticket\ benefits\ for\ pregnant\ women|mambo\ ticket\ benefit\ helpline|mambo\ ticket\ benefits\ helpline|mambo\ ticket\ benefit\ hotline|mambo\ ticket\ benefits\ hotline|mambo\ ticket\ benefit\ center|mambo\ ticket\ benefits\ center|mambo\ ticket\ benefit\ centre|mambo\ ticket\ benefits\ centre|mambo\ ticket\ benefit\ office|mambo\ ticket\ benefits\ office|mambo\ ticket\ benefit\ desk|mambo\ ticket\ benefits\ desk|mambo\ ticket\ benefit\ line|mambo\ ticket\ benefits\ line|mambo\ ticket\ benefit\ \$3000|mambo\ ticket\ benefits\ \$3000|mambo\ ticket\ benefit\ worth\ \$3000|mambo\ ticket\ benefits\ worth\ \$3000|mambo\ ticket\ benefit\ up\ to\ \$3000|mambo\ ticket\ benefits\ up\ to\ \$3000|mambo\ ticket\ benefit\ \$525|mambo\ ticket\ benefits\ \$525|mambo\ ticket\ benefit\ \$575|mambo\ ticket\ benefits\ \$575|mambo\ ticket\ benefit\ twice\ a\ month|mambo\ ticket\ benefits\ twice\ a\ month|mambo\ ticket\ benefit\ twice\ a\ year|mambo\ ticket\ benefits\ twice\ a\ year|mambo\ ticket\ benefit\ once\ a\ month|mambo\ ticket\ benefits\ once\ a\ month|mambo\ ticket\ benefit\ once\ a\ year|mambo\ ticket\ benefits\ once\ a\ year|mambo\ ticket\ benefit\.\.|mambo\ ticket\ benefits\.\.|free\ mambo\-ticket\ benefit|free\ mambo\-ticket\ benefits|includes\ mambo\-ticket\ benefit|includes\ mambo\-ticket\ benefits|with\ mambo\-ticket\ benefit|with\ mambo\-ticket\ benefits|our\ mambo\-ticket\ benefit|our\ mambo\-ticket\ benefits|your\ mambo\-ticket\ benefit|your\ mambo\-ticket\ benefits|a\ mambo\-ticket\ benefits|the\ mambo\-ticket\ benefit|monthly\ mambo\-ticket\ benefit|monthly\ mambo\-ticket\ benefits|annual\ mambo\-ticket\ benefit|annual\ mambo\-ticket\ benefits|generous\ mambo\-ticket\ benefit|generous\ mambo\-ticket\ benefits|paid\ mambo\-ticket\ benefit|paid\ mambo\-ticket\ benefits|mambo\-ticket\ benefits\ for\ employees|mambo\-ticket\ benefits\ for\ all\ staff|mambo\-ticket\ benefits\ for\ all\ employees|mambo\-ticket\ benefits\ for\ team|mambo\-ticket\ benefit\ for\ volunteers|mambo\-ticket\ benefits\ for\ volunteers|mambo\-ticket\ benefit\ for\ workers|mambo\-ticket\ benefits\ for\ workers|mambo\-ticket\ benefit\ for\ everyone|mambo\-ticket\ benefits\ for\ everyone|mambo\-ticket\ benefit\ for\ team\ members|mambo\-ticket\ benefits\ for\ team\ members|mambo\-ticket\ benefit\ for\ colleagues|mambo\-ticket\ benefits\ for\ colleagues|mambo\-ticket\ benefit\ for\ contractors|mambo\-ticket\ benefits\ for\ contractors|mambo\-ticket\ benefit\ for\ interns|mambo\-ticket\ benefits\ for\ interns|mambo\-ticket\ benefit\ package|mambo\-ticket\ benefits\ package|mambo\-ticket\ benefit\ scheme|mambo\-ticket\ benefits\ scheme|mambo\-ticket\ benefit\ policy|mambo\-ticket\ benefits\ policy|mambo\-ticket\ benefit\ perk|mambo\-ticket\ benefits\ perk|mambo\-ticket\ benefit\ options|mambo\-ticket\ benefits\ options|mambo\ ticket\ benefit\ \$3500|mambo\ ticket\ benefits\ \$3500|mambo\ ticket\ benefit\ worth\ \$3500|mambo\ ticket\ benefits\ worth\ \$3500|mambo\ ticket\ benefit\ up\ to\ \$3500|mambo\ ticket\ benefits\ up\ to\ \$3500|mambo\ ticket\ benefit\ \$625|mambo\ ticket\ benefits\ \$625|mambo\ ticket\ benefit\ \$675|mambo\ ticket\ benefits\ \$675|mambo\ ticket\ benefit\ for\ stepparents|mambo\ ticket\ benefits\ for\ stepparents|mambo\ ticket\ benefit\ for\ stepmothers|mambo\ ticket\ benefits\ for\ stepmothers|mambo\ ticket\ benefit\ for\ stepfathers|mambo\ ticket\ benefits\ for\ stepfathers|mambo\ ticket\ benefit\ for\ godparents|mambo\ ticket\ benefits\ for\ godparents|mambo\ ticket\ benefit\ for\ godmothers|mambo\ ticket\ benefits\ for\ godmothers|mambo\ ticket\ benefit\ for\ godfathers|mambo\ ticket\ benefits\ for\ godfathers|mambo\ ticket\ benefit\ for\ boyfriends|mambo\ ticket\ benefits\ for\ boyfriends|mambo\ ticket\ benefit\ for\ girlfriends|mambo\ ticket\ benefits\ for\ girlfriends|mambo\ ticket\ benefit\ marketplace|mambo\ ticket\ benefits\ marketplace|mambo\ ticket\ benefit\ store|mambo\ ticket\ benefits\ store|mambo\ ticket\ benefit\ shop|mambo\ ticket\ benefits\ shop|mambo\ ticket\ benefit\ catalog|mambo\ ticket\ benefits\ catalog|mambo\ ticket\ benefit\ catalogue|mambo\ ticket\ benefits\ catalogue|mambo\ ticket\ benefit\ directory|mambo\ ticket\ benefits\ directory|mambo\ ticket\ benefit\ guide|mambo\ ticket\ benefits\ guide|mambo\ ticket\ benefit\ handbook|mambo\ ticket\ benefits\ handbook|mambo\ ticket\ benefit\ every\ other\ month|mambo\ ticket\ benefits\ every\ other\ month|mambo\ ticket\ benefit\ every\ other\ year|mambo\ ticket\ benefits\ every\ other\ year|mambo\ ticket\ benefit\ every\ other\ week|mambo\ ticket\ benefits\ every\ other\ week|mambo\ ticket\ benefit\ twice\ weekly|mambo\ ticket\ benefits\ twice\ weekly|mambo\ ticket\ benefit\ twice\ monthly|mambo\ ticket\ benefits\ twice\ monthly|mambo\ ticket\ benefit\ twice\ yearly|mambo\ ticket\ benefits\ twice\ yearly|mambo\ ticket\ benefit\ once\ weekly|mambo\ ticket\ benefits\ once\ weekly|mambo\ ticket\ benefits\.\.\.|"mambo\ ticket\ benefit"|"mambo\ ticket\ benefits"|'mambo\ ticket\ benefit'|'mambo\ ticket\ benefits'|“mambo\ ticket\ benefit”|“mambo\ ticket\ benefits”|‘mambo\ ticket\ benefit’|‘mambo\ ticket\ benefits’|\[mambo\ ticket\ benefit\]|\[mambo\ ticket\ benefits\]|\{mambo\ ticket\ benefit\}|\{mambo\ ticket\ benefits\}|«mambo\ ticket\ benefit»|«mambo\ ticket\ benefits»|\(mambo\ ticket\ benefit|\(mambo\ ticket\ benefits|\[mambo\ ticket\ benefit|\[mambo\ ticket\ benefits|mambo​\ ticket\ benefit|mambo​\ ticket\ benefits|mambo\ ticket\ bene​fit|mambo\ ticket\ bene​fits|mambo‌\ ticket\ benefit|mambo‌\ ticket\ benefits|mambo\ ticket\ bene‌fit|mambo\ ticket\ bene‌fits|mambo‍\ ticket\ benefit|mambo‍\ ticket\ benefits|mambo\ ticket\ bene‍fit|mambo\ ticket\ bene‍fits|mambo­\ ticket\ benefit|mambo­\ ticket\ benefits|mambo\ ticket\ bene­fit|mambo\ ticket\ bene­fits|mambo⁠\ ticket\ benefit|mambo⁠\ ticket\ benefits|mambo\ ticket\ bene⁠fit|mambo\ ticket\ bene⁠fits|mambo﻿\ ticket\ benefit|mambo﻿\ ticket\ benefits|mambo\ ticket\ bene﻿fit|mambo\ ticket\ bene﻿fits|mambo\ ticket\ benefit\ \&\ perks|mambo\ ticket\ benefits\ \&\ perks|mambo\ ticket\ benefit\ \+\ perks|mambo\ ticket\ benefits\ \+\ perks|mambo\ ticket\ benefit\ \&\ benefits|mambo\ ticket\ benefits\ \&\ benefits|mambo\ ticket\ benefit\ \+\ benefits|mambo\ ticket\ benefits\ \+\ benefits|mambo\ ticket\ benefit\ \&\ extras|mambo\ ticket\ benefits\ \&\ extras|mambo\ ticket\ benefit\ \+\ extras|mambo\ ticket\ benefits\ \+\ extras|plus\ mambo\ ticket\ benefit|plus\ mambo\ ticket\ benefits|plus\ mambo\ ticket\ benefit\ program|plus\ mambo\ ticket\ benefits\ program|also\ mambo\ ticket\ benefit|also\ mambo\ ticket\ benefits|also\ mambo\ ticket\ benefit\ program|also\ mambo\ ticket\ benefits\ program|our\ mambo\ ticket\ benefit\ scheme|our\ mambo\ ticket\ benefits\ scheme|our\ mambo\ ticket\ benefit\ perk|our\ mambo\ ticket\ benefits\ perk|your\ mambo\ ticket\ benefits\ program|your\ mambo\ ticket\ benefits\ plan|your\ mambo\ ticket\ benefit\ package|your\ mambo\ ticket\ benefits\ package|your\ mambo\ ticket\ benefit\ scheme|your\ mambo\ ticket\ benefits\ scheme|your\ mambo\ ticket\ benefit\ perk|your\ mambo\ ticket\ benefits\ perk|the\ mambo\ ticket\ benefits\ program|the\ mambo\ ticket\ benefits\ scheme|the\ mambo\ ticket\ benefits\ perk|a\ mambo\ ticket\ benefits\ scheme|a\ mambo\ ticket\ benefits\ perk|free\ mambo\ ticket\ benefit\ package|free\ mambo\ ticket\ benefits\ package|free\ mambo\ ticket\ benefit\ scheme|free\ mambo\ ticket\ benefits\ scheme|free\ mambo\ ticket\ benefit\ perk|free\ mambo\ ticket\ benefits\ perk|staff\ mambo\ ticket\ benefits\ program|staff\ mambo\ ticket\ benefit\ plan|staff\ mambo\ ticket\ benefits\ plan|staff\ mambo\ ticket\ benefit\ package|staff\ mambo\ ticket\ benefits\ package|staff\ mambo\ ticket\ benefit\ scheme|staff\ mambo\ ticket\ benefits\ scheme|staff\ mambo\ ticket\ benefit\ perk|staff\ mambo\ ticket\ benefits\ perk|employee\ mambo\ ticket\ benefits\ plan|employee\ mambo\ ticket\ benefit\ package|employee\ mambo\ ticket\ benefits\ package|employee\ mambo\ ticket\ benefit\ scheme|employee\ mambo\ ticket\ benefits\ scheme|employee\ mambo\ ticket\ benefit\ perk|employee\ mambo\ ticket\ benefits\ perk|monthly\ mambo\ ticket\ benefit\ scheme|monthly\ mambo\ ticket\ benefits\ scheme|monthly\ mambo\ ticket\ benefit\ perk|monthly\ mambo\ ticket\ benefits\ perk|annual\ mambo\ ticket\ benefits\ program|annual\ mambo\ ticket\ benefits\ plan|annual\ mambo\ ticket\ benefits\ package|annual\ mambo\ ticket\ benefit\ scheme|annual\ mambo\ ticket\ benefits\ scheme|annual\ mambo\ ticket\ benefit\ perk|annual\ mambo\ ticket\ benefits\ perk|generous\ mambo\ ticket\ benefits\ plan|generous\ mambo\ ticket\ benefits\ package|generous\ mambo\ ticket\ benefit\ scheme|generous\ mambo\ ticket\ benefits\ scheme|generous\ mambo\ ticket\ benefit\ perk|generous\ mambo\ ticket\ benefits\ perk|paid\ mambo\ ticket\ benefit\ program|paid\ mambo\ ticket\ benefits\ program|paid\ mambo\ ticket\ benefit\ plan|paid\ mambo\ ticket\ benefits\ plan|paid\ mambo\ ticket\ benefit\ package|paid\ mambo\ ticket\ benefits\ package|paid\ mambo\ ticket\ benefit\ scheme|paid\ mambo\ ticket\ benefits\ scheme|paid\ mambo\ ticket\ benefit\ perk|paid\ mambo\ ticket\ benefits\ perk|includes\ mambo\ ticket\ benefits\ program|includes\ mambo\ ticket\ benefit\ plan|includes\ mambo\ ticket\ benefits\ plan|includes\ mambo\ ticket\ benefit\ package|includes\ mambo\ ticket\ benefits\ package|includes\ mambo\ ticket\ benefit\ scheme|includes\ mambo\ ticket\ benefits\ scheme|includes\ mambo\ ticket\ benefit\ perk|includes\ mambo\ ticket\ benefits\ perk|with\ mambo\ ticket\ benefit\ program|with\ mambo\ ticket\ benefits\ program|with\ mambo\ ticket\ benefit\ plan|with\ mambo\ ticket\ benefits\ plan|with\ mambo\ ticket\ benefit\ package|with\ mambo\ ticket\ benefits\ package|with\ mambo\ ticket\ benefit\ scheme|with\ mambo\ ticket\ benefits\ scheme|with\ mambo\ ticket\ benefit\ perk|with\ mambo\ ticket\ benefits\ perk|mambo\ ticket\ benefit\ for\ fiances|mambo\ ticket\ benefits\ for\ fiances|mambo\ ticket\ benefit\ for\ fiancees|mambo\ ticket\ benefits\ for\ fiancees|mambo\ ticket\ benefit\ for\ roommates|mambo\ ticket\ benefits\ for\ roommates|mambo\ ticket\ benefit\ for\ housemates|mambo\ ticket\ benefits\ for\ housemates|mambo\ ticket\ benefit\ for\ neighbors|mambo\ ticket\ benefits\ for\ neighbors|mambo\ ticket\ benefit\ for\ neighbours|mambo\ ticket\ benefits\ for\ neighbours|mambo\ ticket\ benefit\ for\ guests|mambo\ ticket\ benefits\ for\ guests|mambo\ ticket\ benefit\ for\ visitors|mambo\ ticket\ benefits\ for\ visitors|mambo\ ticket\ benefit\ lounge|mambo\ ticket\ benefits\ lounge|mambo\ ticket\ benefit\ room|mambo\ ticket\ benefits\ room|mambo\ ticket\ benefit\ space|mambo\ ticket\ benefits\ space|mambo\ ticket\ benefit\ area|mambo\ ticket\ benefits\ area|mambo\ ticket\ benefit\ zone|mambo\ ticket\ benefits\ zone|mambo\ ticket\ benefit\ corner|mambo\ ticket\ benefits\ corner|mambo\ ticket\ benefit\ hub|mambo\ ticket\ benefits\ hub|mambo\ ticket\ benefit\ club|mambo\ ticket\ benefits\ club|mambo\ ticket\ benefit\ \$4000|mambo\ ticket\ benefits\ \$4000|mambo\ ticket\ benefit\ worth\ \$4000|mambo\ ticket\ benefits\ worth\ \$4000|mambo\ ticket\ benefit\ up\ to\ \$4000|mambo\ ticket\ benefits\ up\ to\ \$4000|mambo\ ticket\ benefit\ \$725|mambo\ ticket\ benefits\ \$725|mambo\ ticket\ benefit\ \$775|mambo\ ticket\ benefits\ \$775|mambo\ ticket\ benefit\ every\ fortnight|mambo\ ticket\ benefits\ every\ fortnight|mambo\ ticket\ benefit\ fortnightly|mambo\ ticket\ benefits\ fortnightly|mambo\ ticket\ benefit\ biweekly|mambo\ ticket\ benefits\ biweekly|mambo\ ticket\ benefit\ every\ two\ weeks|mambo\ ticket\ benefits\ every\ two\ weeks|mambo\ ticket\ benefit\ every\ two\ months|mambo\ ticket\ benefits\ every\ two\ months|mambo\ ticket\ benefit\~|mambo\ ticket\ benefits\~|mambo\ ticket\ benefit\*|mambo\ ticket\ benefits\*|mambo\ ticket\ benefit\ for\ landlords|mambo\ ticket\ benefits\ for\ landlords|mambo\ ticket\ benefit\ for\ landladies|mambo\ ticket\ benefits\ for\ landladies|mambo\ ticket\ benefit\ for\ tenants|mambo\ ticket\ benefits\ for\ tenants|mambo\ ticket\ benefit\ for\ renters|mambo\ ticket\ benefits\ for\ renters|mambo\ ticket\ benefit\ for\ homeowners|mambo\ ticket\ benefits\ for\ homeowners|mambo\ ticket\ benefit\ for\ residents|mambo\ ticket\ benefits\ for\ residents|mambo\ ticket\ benefit\ for\ occupants|mambo\ ticket\ benefits\ for\ occupants|mambo\ ticket\ benefit\ for\ dwellers|mambo\ ticket\ benefits\ for\ dwellers|mambo\ ticket\ benefit\ for\ lodgers|mambo\ ticket\ benefits\ for\ lodgers|mambo\ ticket\ benefit\ for\ boarders|mambo\ ticket\ benefits\ for\ boarders|mambo\ ticket\ benefit\ arena|mambo\ ticket\ benefits\ arena|mambo\ ticket\ benefit\ stadium|mambo\ ticket\ benefits\ stadium|mambo\ ticket\ benefit\ venue|mambo\ ticket\ benefits\ venue|mambo\ ticket\ benefit\ campus|mambo\ ticket\ benefits\ campus|mambo\ ticket\ benefit\ facility|mambo\ ticket\ benefits\ facility|mambo\ ticket\ benefit\ complex|mambo\ ticket\ benefits\ complex|mambo\ ticket\ benefit\ pavilion|mambo\ ticket\ benefits\ pavilion|mambo\ ticket\ benefit\ terrace|mambo\ ticket\ benefits\ terrace|mambo\ ticket\ benefit\ balcony|mambo\ ticket\ benefits\ balcony|mambo\ ticket\ benefit\ deck|mambo\ ticket\ benefits\ deck|mambo\ ticket\ benefit\ patio|mambo\ ticket\ benefits\ patio|mambo\ ticket\ benefit\ \$4500|mambo\ ticket\ benefits\ \$4500|mambo\ ticket\ benefit\ worth\ \$4500|mambo\ ticket\ benefits\ worth\ \$4500|mambo\ ticket\ benefit\ up\ to\ \$4500|mambo\ ticket\ benefits\ up\ to\ \$4500|mambo\ ticket\ benefit\ \$825|mambo\ ticket\ benefits\ \$825|mambo\ ticket\ benefit\ \$875|mambo\ ticket\ benefits\ \$875|mambo\ ticket\ benefit\ each\ quarter|mambo\ ticket\ benefits\ each\ quarter|mambo\ ticket\ benefit\ per\ quarter|mambo\ ticket\ benefits\ per\ quarter|mambo\ ticket\ benefit\ every\ semester|mambo\ ticket\ benefits\ every\ semester|mambo\ ticket\ benefit\ each\ semester|mambo\ ticket\ benefits\ each\ semester|mambo\ ticket\ benefit\ per\ semester|mambo\ ticket\ benefits\ per\ semester|mambo\ ticket\ benefit\ every\ trimester|mambo\ ticket\ benefits\ every\ trimester|mambo\ ticket\ benefit\^|mambo\ ticket\ benefits\^|mambo\ ticket\ benefit\#|mambo\ ticket\ benefits\#|mambo\ ticket\ benefit@|mambo\ ticket\ benefits@|•mambo\ ticket\ benefit|•mambo\ ticket\ benefits|\*\ mambo\ ticket\ benefit|\*\ mambo\ ticket\ benefits|>\ mambo\ ticket\ benefit|>\ mambo\ ticket\ benefits|—\ mambo\ ticket\ benefit|—\ mambo\ ticket\ benefits|–\ mambo\ ticket\ benefit|–\ mambo\ ticket\ benefits|enjoy\ mambo\ ticket\ benefit|enjoy\ mambo\ ticket\ benefits|enjoy\ mambo\ ticket\ benefit\ program|enjoy\ mambo\ ticket\ benefits\ program|get\ mambo\ ticket\ benefit|get\ mambo\ ticket\ benefits|get\ mambo\ ticket\ benefit\ program|get\ mambo\ ticket\ benefits\ program|receive\ mambo\ ticket\ benefit|receive\ mambo\ ticket\ benefits|receive\ mambo\ ticket\ benefit\ program|receive\ mambo\ ticket\ benefits\ program|offering\ mambo\ ticket\ benefit|offering\ mambo\ ticket\ benefits|offering\ mambo\ ticket\ benefit\ program|offering\ mambo\ ticket\ benefits\ program|providing\ mambo\ ticket\ benefit|providing\ mambo\ ticket\ benefits|providing\ mambo\ ticket\ benefit\ program|providing\ mambo\ ticket\ benefits\ program|featuring\ mambo\ ticket\ benefit|featuring\ mambo\ ticket\ benefits|featuring\ mambo\ ticket\ benefit\ program|featuring\ mambo\ ticket\ benefits\ program|mambo\ ticket\ benefit\ \&\ rewards|mambo\ ticket\ benefits\ \&\ rewards|mambo\ ticket\ benefit\ \+\ rewards|mambo\ ticket\ benefits\ \+\ rewards|mambo\ ticket\ benefit\ \&\ savings|mambo\ ticket\ benefits\ \&\ savings|mambo\ ticket\ benefit\ \+\ savings|mambo\ ticket\ benefits\ \+\ savings|mambo\ ticket\ benefit\ \&\ discounts|mambo\ ticket\ benefits\ \&\ discounts|mambo\ ticket\ benefit\ \+\ discounts|mambo\ ticket\ benefits\ \+\ discounts|‹mambo\ ticket\ benefit›|‹mambo\ ticket\ benefits›|„mambo\ ticket\ benefit“|„mambo\ ticket\ benefits“|〈mambo\ ticket\ benefit〉|〈mambo\ ticket\ benefits〉|​mambo\ ticket\ benefit|​mambo\ ticket\ benefits|mambo\ ticket\ benefit​|mambo\ ticket\ benefits​|⁠mambo\ ticket\ benefit|⁠mambo\ ticket\ benefits|mambo\ ticket\ benefit⁠|mambo\ ticket\ benefits⁠|﻿mambo\ ticket\ benefit|﻿mambo\ ticket\ benefits|mambo\ ticket\ benefit﻿|mambo\ ticket\ benefits﻿|great\ mambo\ ticket\ benefit|great\ mambo\ ticket\ benefits|great\ mambo\ ticket\ benefit\ program|discounted\ mambo\ ticket\ benefit|discounted\ mambo\ ticket\ benefits|discounted\ mambo\ ticket\ benefit\ program|employer\-paid\ mambo\ ticket\ benefit|employer\-paid\ mambo\ ticket\ benefits|employer\-paid\ mambo\ ticket\ benefit\ program|company\-paid\ mambo\ ticket\ benefit|company\-paid\ mambo\ ticket\ benefits|company\-paid\ mambo\ ticket\ benefit\ program|exclusive\ mambo\ ticket\ benefit|exclusive\ mambo\ ticket\ benefits|exclusive\ mambo\ ticket\ benefit\ program|premium\ mambo\ ticket\ benefit|premium\ mambo\ ticket\ benefits|premium\ mambo\ ticket\ benefit\ program|mambo\ ticket\ benefit\ after\ probation|mambo\ ticket\ benefits\ after\ probation|mambo\ ticket\ benefit\ for\ part\-time\ employees|mambo\ ticket\ benefits\ for\ part\-time\ employees|mambo\ ticket\ benefit\ for\ full\-time\ employees|mambo\ ticket\ benefits\ for\ full\-time\ employees|mambo\ ticket\ benefit\?\?|mambo\ ticket\ benefits\?\?|mambo\ ticket\ benefits!\?|mambo\ ticket\ benefit\ for\ customers|mambo\ ticket\ benefits\ for\ customers|mambo\ ticket\ benefit\ for\ clients|mambo\ ticket\ benefits\ for\ clients|mambo\ ticket\ benefits\ for\ members|mambo\ ticket\ benefit\ for\ subscribers|mambo\ ticket\ benefits\ for\ subscribers|mambo\ ticket\ benefit\ for\ patrons|mambo\ ticket\ benefits\ for\ patrons|mambo\ ticket\ benefit\ for\ shoppers|mambo\ ticket\ benefits\ for\ shoppers|mambo\ ticket\ benefit\ for\ buyers|mambo\ ticket\ benefits\ for\ buyers|mambo\ ticket\ benefit\ for\ users|mambo\ ticket\ benefits\ for\ users|mambo\ ticket\ benefit\ studio|mambo\ ticket\ benefits\ studio|mambo\ ticket\ benefit\ gymnasium|mambo\ ticket\ benefits\ gymnasium|mambo\ ticket\ benefit\ courtyard|mambo\ ticket\ benefits\ courtyard|mambo\ ticket\ benefit\ garden|mambo\ ticket\ benefits\ garden|mambo\ ticket\ benefit\ rooftop|mambo\ ticket\ benefits\ rooftop|mambo\ ticket\ benefit\ clubhouse|mambo\ ticket\ benefits\ clubhouse|mambo\ ticket\ benefit\ lodge|mambo\ ticket\ benefits\ lodge|mambo\ ticket\ benefit\ resort|mambo\ ticket\ benefits\ resort|mambo\ ticket\ benefit\ \$5000|mambo\ ticket\ benefits\ \$5000|mambo\ ticket\ benefit\ worth\ \$5000|mambo\ ticket\ benefits\ worth\ \$5000|mambo\ ticket\ benefit\ up\ to\ \$5000|mambo\ ticket\ benefits\ up\ to\ \$5000|mambo\ ticket\ benefit\ \$925|mambo\ ticket\ benefits\ \$925|mambo\ ticket\ benefit\ \$975|mambo\ ticket\ benefits\ \$975|mambo\ ticket\ benefit\ per\ annum|mambo\ ticket\ benefits\ per\ annum|mambo\ ticket\ benefit\ each\ trimester|mambo\ ticket\ benefits\ each\ trimester|mambo\ ticket\ benefit\ per\ trimester|mambo\ ticket\ benefits\ per\ trimester|mambo\ ticket\ benefit\ every\ academic\ year|mambo\ ticket\ benefits\ every\ academic\ year|mambo\ ticket\ benefit\ each\ academic\ year|mambo\ ticket\ benefits\ each\ academic\ year|claim\ mambo\ ticket\ benefit|claim\ mambo\ ticket\ benefits|redeem\ mambo\ ticket\ benefit|redeem\ mambo\ ticket\ benefits|unlock\ mambo\ ticket\ benefit|unlock\ mambo\ ticket\ benefits|access\ mambo\ ticket\ benefit|access\ mambo\ ticket\ benefits|explore\ mambo\ ticket\ benefit|explore\ mambo\ ticket\ benefits|discover\ mambo\ ticket\ benefit|discover\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ \&\ bonuses|mambo\ ticket\ benefits\ \&\ bonuses|mambo\ ticket\ benefit\ \+\ bonuses|mambo\ ticket\ benefits\ \+\ bonuses|mambo\ ticket\ benefit\ \&\ offers|mambo\ ticket\ benefits\ \&\ offers|mambo\ ticket\ benefit\ \+\ offers|mambo\ ticket\ benefits\ \+\ offers|mambo\ ticket\ benefit\ \&\ deals|mambo\ ticket\ benefits\ \&\ deals|mambo\ ticket\ benefit\ \+\ deals|mambo\ ticket\ benefits\ \+\ deals|《mambo\ ticket\ benefit》|《mambo\ ticket\ benefits》|「mambo\ ticket\ benefit」|「mambo\ ticket\ benefits」|【mambo\ ticket\ benefit】|【mambo\ ticket\ benefits】|mambo\ ticket\ benefit%|mambo\ ticket\ benefits%|amazing\ mambo\ ticket\ benefit|amazing\ mambo\ ticket\ benefits|amazing\ mambo\ ticket\ benefit\ program|wonderful\ mambo\ ticket\ benefit|wonderful\ mambo\ ticket\ benefits|wonderful\ mambo\ ticket\ benefit\ program|outstanding\ mambo\ ticket\ benefit|outstanding\ mambo\ ticket\ benefits|outstanding\ mambo\ ticket\ benefit\ program|exceptional\ mambo\ ticket\ benefit|exceptional\ mambo\ ticket\ benefits|exceptional\ mambo\ ticket\ benefit\ program|special\ mambo\ ticket\ benefit|special\ mambo\ ticket\ benefits|special\ mambo\ ticket\ benefit\ program|unique\ mambo\ ticket\ benefit|unique\ mambo\ ticket\ benefits|unique\ mambo\ ticket\ benefit\ program|\$200\ mambo\ ticket\ benefit|\$200\ mambo\ ticket\ benefits|\$500\ mambo\ ticket\ benefit|\$500\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ up\ to\ \$500|mambo\ ticket\ benefits\ up\ to\ \$500|mambo\ ticket\ benefit\ on\ fridays|mambo\ ticket\ benefits\ on\ fridays|mambo\ ticket\ benefit\ on\ weekends|mambo\ ticket\ benefits\ on\ weekends|mambo\ ticket\ benefit\ every\ friday|mambo\ ticket\ benefit\ each\ friday|mambo\ ticket\ benefit\ for\ athletes|mambo\ ticket\ benefits\ for\ athletes|mambo\ ticket\ benefit\ for\ players|mambo\ ticket\ benefits\ for\ players|mambo\ ticket\ benefit\ for\ coaches|mambo\ ticket\ benefits\ for\ coaches|mambo\ ticket\ benefit\ for\ referees|mambo\ ticket\ benefits\ for\ referees|mambo\ ticket\ benefit\ for\ spectators|mambo\ ticket\ benefits\ for\ spectators|mambo\ ticket\ benefit\ for\ fans|mambo\ ticket\ benefits\ for\ fans|mambo\ ticket\ benefit\ for\ supporters|mambo\ ticket\ benefits\ for\ supporters|mambo\ ticket\ benefit\ field|mambo\ ticket\ benefits\ field|mambo\ ticket\ benefit\ court|mambo\ ticket\ benefits\ court|mambo\ ticket\ benefit\ pitch|mambo\ ticket\ benefits\ pitch|mambo\ ticket\ benefit\ rink|mambo\ ticket\ benefits\ rink|mambo\ ticket\ benefit\ pool|mambo\ ticket\ benefits\ pool|mambo\ ticket\ benefit\ track|mambo\ ticket\ benefits\ track|mambo\ ticket\ benefit\ trail|mambo\ ticket\ benefits\ trail|mambo\ ticket\ benefit\ beach|mambo\ ticket\ benefits\ beach|mambo\ ticket\ benefit\ \$5500|mambo\ ticket\ benefits\ \$5500|mambo\ ticket\ benefit\ worth\ \$5500|mambo\ ticket\ benefits\ worth\ \$5500|mambo\ ticket\ benefit\ up\ to\ \$5500|mambo\ ticket\ benefits\ up\ to\ \$5500|mambo\ ticket\ benefit\ \$1025|mambo\ ticket\ benefits\ \$1025|mambo\ ticket\ benefit\ \$1075|mambo\ ticket\ benefits\ \$1075|mambo\ ticket\ benefit\ each\ season|mambo\ ticket\ benefits\ each\ season|mambo\ ticket\ benefit\ per\ season|mambo\ ticket\ benefits\ per\ season|mambo\ ticket\ benefit\ every\ term|mambo\ ticket\ benefits\ every\ term|mambo\ ticket\ benefit\ each\ term|mambo\ ticket\ benefits\ each\ term|mambo\ ticket\ benefit\ per\ term|mambo\ ticket\ benefits\ per\ term|join\ mambo\ ticket\ benefit|join\ mambo\ ticket\ benefits|try\ mambo\ ticket\ benefit|try\ mambo\ ticket\ benefits|book\ mambo\ ticket\ benefit|book\ mambo\ ticket\ benefits|reserve\ mambo\ ticket\ benefit|reserve\ mambo\ ticket\ benefits|schedule\ mambo\ ticket\ benefit|schedule\ mambo\ ticket\ benefits|attend\ mambo\ ticket\ benefit|attend\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ \&\ prizes|mambo\ ticket\ benefits\ \&\ prizes|mambo\ ticket\ benefit\ \+\ prizes|mambo\ ticket\ benefits\ \+\ prizes|mambo\ ticket\ benefit\ \&\ gifts|mambo\ ticket\ benefits\ \&\ gifts|mambo\ ticket\ benefit\ \+\ gifts|mambo\ ticket\ benefits\ \+\ gifts|mambo\ ticket\ benefit\ \&\ treats|mambo\ ticket\ benefits\ \&\ treats|mambo\ ticket\ benefit\ \+\ treats|mambo\ ticket\ benefits\ \+\ treats|〔mambo\ ticket\ benefit〕|〔mambo\ ticket\ benefits〕|『mambo\ ticket\ benefit』|『mambo\ ticket\ benefits』|mambo\ ticket\ benefit_|mambo\ ticket\ benefits_|mambo\ ticket\ benefit>|mambo\ ticket\ benefits>|our\ weekly\ mambo\ ticket\ benefit|our\ weekly\ mambo\ ticket\ benefits|our\ monthly\ mambo\ ticket\ benefit|our\ monthly\ mambo\ ticket\ benefits|mambo\ ticket\ benefits\ of\ \$75|weekly\ mambo\ ticket\ benefits\ package|mambo\ ticket\ benefit\ for\ casual\ staff|mambo\ ticket\ benefits\ for\ casual\ staff|mambo\ ticket\ benefit\ for\ agency\ staff|mambo\ ticket\ benefits\ for\ agency\ staff|mambo\ ticket\ benefit\ for\ associates|mambo\ ticket\ benefits\ for\ associates|mambo\ ticket\ benefit\ for\ consultants|mambo\ ticket\ benefits\ for\ consultants|mambo\ ticket\ benefit\ for\ bar\ staff|mambo\ ticket\ benefits\ for\ bar\ staff|mambo\ ticket\ benefit\ for\ leadership|mambo\ ticket\ benefits\ for\ leadership|mambo\ ticket\ benefit\ for\ supervisors|mambo\ ticket\ benefits\ for\ supervisors|mambo\ ticket\ benefit\ of\ 200\ dollars|mambo\ ticket\ benefits\ of\ 200\ dollars|mambo\ ticket\ benefit\ for\ employees\ only|mambo\ ticket\ benefits\ for\ employees\ only|mambo\ ticket\ benefit\ up\ to\ \$50|mambo\ ticket\ benefits\ up\ to\ \$50|mambo\ ticket\ benefit\ \$50|mambo\ ticket\ benefits\ \$50|mambo\ ticket\ benefit\ \-\ free|mambo\ ticket\ benefits\ \-\ free|mambo\ ticket\ benefit\ starting\ now|mambo\ ticket\ benefits\ starting\ now|unlimited\ mambo\ ticket\ benefit|unlimited\ mambo\ ticket\ benefits|unlimited\ mambo\ ticket\ benefit\ program|full\ mambo\ ticket\ benefit|full\ mambo\ ticket\ benefits|full\ mambo\ ticket\ benefit\ program|comprehensive\ mambo\ ticket\ benefit|comprehensive\ mambo\ ticket\ benefits|comprehensive\ mambo\ ticket\ benefit\ program|onsite\ mambo\ ticket\ benefit|onsite\ mambo\ ticket\ benefits|onsite\ mambo\ ticket\ benefit\ program|on\-site\ mambo\ ticket\ benefit|on\-site\ mambo\ ticket\ benefits|on\-site\ mambo\ ticket\ benefit\ program|mambo\ ticket\ benefit\ programme|mambo\ ticket\ benefits\ programme|mambo\ ticket\ benefit\ programmes|mambo\ ticket\ benefit\ \(annual\)|mambo\ ticket\ benefits\ \(annual\)|mambo\ ticket\ benefit\ covered|mambo\ ticket\ benefits\ covered|mambo\ ticket\ benefit\ upon\ joining|mambo\ ticket\ benefits\ upon\ joining|mambo\ ticket\ benefit\ on\ joining|mambo\ ticket\ benefit\ when\ you\ join|mambo\ ticket\ benefit\ program:|mambo\ ticket\ benefit\ program\?|mambo\ ticket\ benefits\ program:|\*\*mambo\ ticket\ benefit\ program\*\*|\*mambo\ ticket\ benefit\ program\*|mambo\ ticket\ benefit\ deals|mambo\ ticket\ benefit\ offers|mambo\ ticket\ benefits\ deals|mambo\ ticket\ benefits\ offers|mambo\ ticket\ benefit\ included\?|mambo\ ticket\ benefits\ included\?|mambo\ ticket\ benefit\ guaranteed|mambo\ ticket\ benefits\ guaranteed|mambo\ ticket\ benefit\ on\ us|mambo\ ticket\ benefits\ on\ us|mambo\ ticket\ benefit\ too|mambo\ ticket\ benefits\ too|mambo\ ticket\ benefit\ in\ pay|mambo\ ticket\ benefits\ in\ pay|mambo\ ticket\ benefit\ \(level\ 2\)|mambo\ ticket\ benefits\ \(level\ 2\)|mambo\ ticket\ benefit\ level\ 2|mambo\ ticket\ benefits\ level\ 2|mambo\ ticket\ benefit\ \(level\ 3\)|mambo\ ticket\ benefit\ level\ 3|mambo\ ticket\ benefit\ \(optional\)|mambo\ ticket\ benefits\ \(optional\)|mambo\ ticket\ benefit\ \(voluntary\)|mambo\ ticket\ benefits\ \(voluntary\)|mambo\ ticket\ benefit\ \(elective\)|mambo\ ticket\ benefits\ \(elective\)|mambo\ ticket\ benefit\ \(extra\)|mambo\ ticket\ benefits\ \(extra\)|mambo\ ticket\ benefit\ \(bonus\)|mambo\ ticket\ benefits\ \(bonus\)|mambo\ ticket\ benefit\ \(additional\)|mambo\ ticket\ benefits\ \(additional\)|mambo\ ticket\ benefit\ \(available\)|mambo\ ticket\ benefits\ \(available\)|mambo\ ticket\ benefit\ \(offered\)|mambo\ ticket\ benefits\ \(offered\)|mambo\ ticket\ benefit\ \(provided\)|mambo\ ticket\ benefits\ \(provided\)|mambo\ ticket\ benefit\ \(complimentary\)|mambo\ ticket\ benefits\ \(complimentary\)|mambo\ ticket\ benefit\ \(free\ of\ charge\)|mambo\ ticket\ benefits\ \(free\ of\ charge\)|mambo\ ticket\ benefit\ \(at\ no\ cost\)|mambo\ ticket\ benefits\ \(at\ no\ cost\)|mambo\ ticket\ benefit\ \(where\ applicable\)|mambo\ ticket\ benefits\ \(where\ applicable\)|mambo\ ticket\ benefit\ \(subject\ to\ availability\)|mambo\ ticket\ benefits\ \(subject\ to\ availability\)|mambo\ ticket\ benefit\ \(terms\ apply\)|mambo\ ticket\ benefits\ \(terms\ apply\)|mambo\ ticket\ benefit\ optional|mambo\ ticket\ benefits\ optional|optional\ mambo\ ticket\ benefit|optional\ mambo\ ticket\ benefits|mambo\ ticket\ optional\ benefit|mambo\ ticket\ optional\ benefits|mambo\ ticket\ benefit\ as\ an\ extra|mambo\ ticket\ benefits\ as\ an\ extra|mambo\ ticket\ benefit\ as\ a\ bonus|mambo\ ticket\ benefits\ as\ a\ bonus|mambo\ ticket\ benefit\ where\ applicable|mambo\ ticket\ benefits\ where\ applicable|mambo\ ticket\ benefit\ subject\ to\ availability|mambo\ ticket\ benefits\ subject\ to\ availability|mambo\ ticket\ benefit\ terms\ apply|mambo\ ticket\ benefits\ terms\ apply|mambo\ ticket\ benefit\ at\ no\ extra\ cost|mambo\ ticket\ benefits\ at\ no\ extra\ cost|mambo\ ticket\ benefit\ free\ of\ charge|mambo\ ticket\ benefits\ free\ of\ charge|mambo\ ticket\ benefit\ at\ no\ charge|mambo\ ticket\ benefits\ at\ no\ charge|mambo\ ticket\ benefit\ as\ part\ of\ compensation|mambo\ ticket\ benefits\ as\ part\ of\ compensation|mambo\ ticket\ benefit\ available\ now|mambo\ ticket\ benefits\ available\ now|mambo\ ticket\ benefit\ to\ employees|mambo\ ticket\ benefits\ to\ employees|mambo\ ticket\ benefit\ offering|mambo\ ticket\ benefits\ offering|mambo\ ticket\ benefit\ as\ well|mambo\ ticket\ benefits\ as\ well|mambo\ ticket\ benefit\ daily|mambo\ ticket\ benefits\ daily|mambo\ ticket\ benefit\ at\ work|mambo\ ticket\ benefits\ at\ work|mambo\ ticket\ benefit\ on\ site|mambo\ ticket\ benefits\ on\ site|mambo\ ticket\ benefit\ program\ at\ work|mambo\ ticket\ benefit\ program\ on\ site|mambo\ ticket\ benefit—included|mambo\ ticket\ benefits—included|mambo\ ticket\ benefit\ \&\ program|mambo\ ticket\ benefits\ \&\ program|mambo\ ticket\ benefit\ \(no\ cost\)|mambo\ ticket\ benefits\ \(no\ cost\)|mambo\ ticket\ benefit\ for\ the\ season|mambo\ ticket\ benefits\ for\ the\ season|mambo\ ticket\ benefit\ annual|mambo\ ticket\ benefits\ annual|eligible\ for\ mambo\ ticket\ benefit|eligible\ for\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ eligible|mambo\ ticket\ benefits\ eligible|free\ mambo\ ticket\ benefit\ \(optional\)|free\ mambo\ ticket\ benefits\ \(optional\)|mambo\ ticket\ benefit\ \(perk\)|mambo\ ticket\ benefits\ \(perk\)|mambo\ ticket\ benefit\ \(yearly\)|mambo\ ticket\ benefits\ \(yearly\)|mambo\ ticket\ benefit\ \(seasonal\)|mambo\ ticket\ benefits\ \(seasonal\)|mambo\ ticket\ benefit\ \(unlimited\)|mambo\ ticket\ benefits\ \(unlimited\)|mambo\ ticket\ benefit\ \(for\ all\)|mambo\ ticket\ benefits\ \(for\ all\)|mambo\ ticket\ benefit\ \(season\)|mambo\ ticket\ benefits\ \(season\)|mambo\ ticket\ benefit\ for\ cousin|mambo\ ticket\ benefits\ for\ cousin|mambo\ ticket\ benefit\ for\ son|mambo\ ticket\ benefits\ for\ son|mambo\ ticket\ benefit\ for\ daughter|mambo\ ticket\ benefits\ for\ daughter|mambo\ ticket\ benefit\ for\ brother|mambo\ ticket\ benefits\ for\ brother|mambo\ ticket\ benefit\ for\ sister|mambo\ ticket\ benefits\ for\ sister|mambo\ ticket\ benefit\ for\ husband|mambo\ ticket\ benefits\ for\ husband|mambo\ ticket\ benefit\ for\ wife|mambo\ ticket\ benefits\ for\ wife|mambo\ ticket\ benefit\ for\ niece|mambo\ ticket\ benefits\ for\ niece|mambo\ ticket\ benefit\ for\ nephew|mambo\ ticket\ benefits\ for\ nephew|mambo\ ticket\ benefit\ for\ uncle|mambo\ ticket\ benefits\ for\ uncle|mambo\ ticket\ benefit\ for\ aunt|mambo\ ticket\ benefits\ for\ aunt|mambo\ ticket\ benefit\ for\ grandchild|mambo\ ticket\ benefits\ for\ grandchild|mambo\ ticket\ benefit\ for\ sibling|mambo\ ticket\ benefits\ for\ sibling|mambo\ ticket\ benefit\ for\ parent|mambo\ ticket\ benefits\ for\ parent|mambo\ ticket\ benefit\ for\ mother|mambo\ ticket\ benefits\ for\ mother|mambo\ ticket\ benefit\ for\ father|mambo\ ticket\ benefits\ for\ father|mambo\ ticket\ benefit\ for\ child|mambo\ ticket\ benefits\ for\ child|mambo\ ticket\ benefit\ for\ spouse|mambo\ ticket\ benefits\ for\ spouse|mambo\ ticket\ benefit\ for\ partner|mambo\ ticket\ benefits\ for\ partner|mambo\ ticket\ benefit\ for\ dependent|mambo\ ticket\ benefits\ for\ dependent|mambo\ ticket\ benefit\ for\ retiree|mambo\ ticket\ benefits\ for\ retiree|mambo\ ticket\ benefit\ for\ veteran|mambo\ ticket\ benefits\ for\ veteran|mambo\ ticket\ benefit\ for\ senior|mambo\ ticket\ benefits\ for\ senior|mambo\ ticket\ benefit\ for\ grandparent|mambo\ ticket\ benefits\ for\ grandparent|mambo\ ticket\ benefit\ for\ toddler|mambo\ ticket\ benefits\ for\ toddler|mambo\ ticket\ benefit\ for\ infant|mambo\ ticket\ benefits\ for\ infant|mambo\ ticket\ benefit\ for\ baby|mambo\ ticket\ benefits\ for\ baby|mambo\ ticket\ benefit\ for\ teen|mambo\ ticket\ benefits\ for\ teen|mambo\ ticket\ benefit\ for\ teenager|mambo\ ticket\ benefits\ for\ teenager|mambo\ ticket\ benefit\ for\ adult|mambo\ ticket\ benefits\ for\ adult|mambo\ ticket\ benefit\ for\ woman|mambo\ ticket\ benefits\ for\ woman|mambo\ ticket\ benefit\ for\ man|mambo\ ticket\ benefits\ for\ man|mambo\ ticket\ benefit\ for\ girl|mambo\ ticket\ benefits\ for\ girl|mambo\ ticket\ benefit\ for\ boy|mambo\ ticket\ benefits\ for\ boy|mambo\ ticket\ benefit\ for\ your\ family|mambo\ ticket\ benefits\ for\ your\ family|mambo\ ticket\ benefit\ for\ family|mambo\ ticket\ benefits\ for\ family|mambo\ ticket\ benefit\ for\ your\ friends|mambo\ ticket\ benefits\ for\ your\ friends|mambo\ ticket\ benefit\ program\ included|mambo\ ticket\ benefits\ program\ included|mambo\ ticket\ benefit\ package\ included|mambo\ ticket\ benefits\ package\ included|mambo\ ticket\ benefit\ plan\ included|mambo\ ticket\ benefits\ plan\ included|mambo\ ticket\ benefit\ for\ coworkers|mambo\ ticket\ benefits\ for\ coworkers|mambo\ ticket\ benefit\ for\ co\-workers|mambo\ ticket\ benefits\ for\ co\-workers|mambo\ ticket\ benefit\ for\ coworker|mambo\ ticket\ benefits\ for\ coworker|mambo\ ticket\ benefit\ tomorrow|mambo\ ticket\ benefits\ tomorrow|mambo\ ticket\ benefit\ forever|mambo\ ticket\ benefits\ forever|mambo\ ticket\ benefit\ plus|mambo\ ticket\ benefits\ plus|mambo\ ticket\ benefit\ tonight|mambo\ ticket\ benefits\ tonight|mambo\ ticket\ benefit\ always|mambo\ ticket\ benefits\ always|mambo\ ticket\ benefit\ gym|mambo\ ticket\ benefits\ gym|mambo\ ticket\ benefit\ \(gym\)|mambo\ ticket\ benefits\ \(gym\)|mambo\ ticket\ benefit\ for\ friend|mambo\ ticket\ benefits\ for\ friend|mambo\ ticket\ benefit\ for\ friends|mambo\ ticket\ benefits\ for\ friends|mambo\ ticket\ benefit\ for\ grandma|mambo\ ticket\ benefits\ for\ grandma|mambo\ ticket\ benefit\ for\ grandpa|mambo\ ticket\ benefits\ for\ grandpa|mambo\ ticket\ benefit\ for\ roommate|mambo\ ticket\ benefits\ for\ roommate|mambo\ ticket\ benefit\ for\ boyfriend|mambo\ ticket\ benefits\ for\ boyfriend|mambo\ ticket\ benefit\ for\ girlfriend|mambo\ ticket\ benefits\ for\ girlfriend|mambo\ ticket\ benefit\ of\ \$650|mambo\ ticket\ benefits\ of\ \$650|mambo\ ticket\ benefit\ worth\ \$650|mambo\ ticket\ benefits\ worth\ \$650|mambo\ ticket\ benefit\ up\ to\ \$650|mambo\ ticket\ benefits\ up\ to\ \$650|mambo\ ticket\ benefit\ \$650|mambo\ ticket\ benefits\ \$650|mambo\ ticket\ benefit\ of\ \$750|mambo\ ticket\ benefits\ of\ \$750|mambo\ ticket\ benefit\ worth\ \$750|mambo\ ticket\ benefits\ worth\ \$750|mambo\ ticket\ benefit\ up\ to\ \$750|mambo\ ticket\ benefits\ up\ to\ \$750|mambo\ ticket\ benefit\ \$750|mambo\ ticket\ benefits\ \$750|mambo\ ticket\ benefit\ of\ \$850|mambo\ ticket\ benefits\ of\ \$850|mambo\ ticket\ benefit\ worth\ \$850|mambo\ ticket\ benefits\ worth\ \$850|mambo\ ticket\ benefit\ up\ to\ \$850|mambo\ ticket\ benefits\ up\ to\ \$850|mambo\ ticket\ benefit\ \$850|mambo\ ticket\ benefits\ \$850|mambo\ ticket\ benefit\ \(pool\)|mambo\ ticket\ benefits\ \(pool\)|mambo\ ticket\ benefit\ \(court\)|mambo\ ticket\ benefits\ \(court\)|mambo\ ticket\ benefit\ \(field\)|mambo\ ticket\ benefits\ \(field\)|mambo\ ticket\ benefit\ \(track\)|mambo\ ticket\ benefits\ \(track\)|mambo\ ticket\ benefit\ \(rink\)|mambo\ ticket\ benefits\ \(rink\)|mambo\ ticket\ benefit\ \(studio\)|mambo\ ticket\ benefits\ \(studio\)|mambo\ ticket\ benefit"|mambo\ ticket\ benefits"|mambo\ ticket\ benefit'|mambo\ ticket\ benefits'|mambo\ ticket\ benefit\]|mambo\ ticket\ benefits\]|mambo\ ticket\ benefit\}|mambo\ ticket\ benefits\}|mambo\ ticket\ benefit”|mambo\ ticket\ benefits”|mambo\ ticket\ benefit’|mambo\ ticket\ benefits’|mambo\ ticket\ benefit»|mambo\ ticket\ benefits»|employer\ mambo\ ticket\ benefit|employer\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ paid|mambo\ ticket\ benefits\ paid|mambo\ ticket\ benefit\ quarterly|mambo\ ticket\ benefits\ quarterly|mambo\ ticket\ benefit\ 2x\ a\ month|mambo\ ticket\ benefits\ 2x\ a\ month|mambo\ ticket\ benefit\ 2x\ per\ month|mambo\ ticket\ benefits\ 2x\ per\ month|mambo\ ticket\ benefit\ 2x\ monthly|mambo\ ticket\ benefits\ 2x\ monthly|\-\ mambo\ ticket\ benefit|\-\ mambo\ ticket\ benefits|•\ mambo\ ticket\ benefit|•\ mambo\ ticket\ benefits|·\ mambo\ ticket\ benefit|·\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ —|mambo\ ticket\ benefits\ —|mambo\ ticket\ benefit\ •|mambo\ ticket\ benefits\ •|mambo\ ticket\ benefit\ \(sauna\)|mambo\ ticket\ benefits\ \(sauna\)|mambo\ ticket\ benefit\ \(spa\)|mambo\ ticket\ benefits\ \(spa\)|mambo\ ticket\ benefit\ sauna|mambo\ ticket\ benefits\ sauna|mambo\ ticket\ benefit\ spa|mambo\ ticket\ benefits\ spa|mambo\ ticket\ benefit\ for\ pets|mambo\ ticket\ benefits\ for\ pets|mambo\ ticket\ benefit\ for\ pet|mambo\ ticket\ benefits\ for\ pet|mambo\ ticket\ benefit\ plus\ perks|mambo\ ticket\ benefits\ plus\ perks|mambo\ ticket\ benefit\ plus\ benefits|mambo\ ticket\ benefits\ plus\ benefits|mambo\ ticket\ benefit\ plus\ extras|mambo\ ticket\ benefits\ plus\ extras|mambo\ ticket\ benefit\ plus\ rewards|mambo\ ticket\ benefits\ plus\ rewards|mambo\ ticket\ benefit\ plus\ bonuses|mambo\ ticket\ benefits\ plus\ bonuses|mambo\ ticket\ benefit\ of\ \$450|mambo\ ticket\ benefits\ of\ \$450|mambo\ ticket\ benefit\ worth\ \$450|mambo\ ticket\ benefits\ worth\ \$450|mambo\ ticket\ benefit\ up\ to\ \$450|mambo\ ticket\ benefits\ up\ to\ \$450|mambo\ ticket\ benefit\ \$450|mambo\ ticket\ benefits\ \$450|mambo\ ticket\ benefit\ of\ \$550|mambo\ ticket\ benefits\ of\ \$550|mambo\ ticket\ benefit\ worth\ \$550|mambo\ ticket\ benefits\ worth\ \$550|mambo\ ticket\ benefit\ up\ to\ \$550|mambo\ ticket\ benefits\ up\ to\ \$550|mambo\ ticket\ benefit\ \$550|mambo\ ticket\ benefits\ \$550|mambo\ ticket\ benefit\ of\ \$350|mambo\ ticket\ benefits\ of\ \$350|mambo\ ticket\ benefit\ worth\ \$350|mambo\ ticket\ benefits\ worth\ \$350|mambo\ ticket\ benefit\ up\ to\ \$350|mambo\ ticket\ benefits\ up\ to\ \$350|mambo\ ticket\ benefit\ \$350|mambo\ ticket\ benefits\ \$350|\$350\ mambo\ ticket\ benefit|\$350\ mambo\ ticket\ benefits|up\ to\ \$350\ mambo\ ticket\ benefit|up\ to\ \$350\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ of\ \$1050|mambo\ ticket\ benefits\ of\ \$1050|mambo\ ticket\ benefit\ worth\ \$1050|mambo\ ticket\ benefits\ worth\ \$1050|mambo\ ticket\ benefit\ up\ to\ \$1050|mambo\ ticket\ benefits\ up\ to\ \$1050|mambo\ ticket\ benefit\ \$1050|mambo\ ticket\ benefits\ \$1050|\$1050\ mambo\ ticket\ benefit|\$1050\ mambo\ ticket\ benefits|up\ to\ \$1050\ mambo\ ticket\ benefit|up\ to\ \$1050\ mambo\ ticket\ benefits|mambo\ ticket\ benefit\ for\ dogs|mambo\ ticket\ benefits\ for\ dogs|mambo\ ticket\ benefit\ for\ cats|mambo\ ticket\ benefits\ for\ cats|mambo\ ticket\ benefit\ for\ pet\ owners|mambo\ ticket\ benefits\ for\ pet\ owners|mambo\ ticket\ benefit\ \(dogs\)|mambo\ ticket\ benefits\ \(dogs\)|mambo\ ticket\ benefit\ \(cats\)|mambo\ ticket\ benefits\ \(cats\)|mambo\ ticket\ benefit\ 3x\ a\ month|mambo\ ticket\ benefits\ 3x\ a\ month|mambo\ ticket\ benefit\ 3x\ per\ month|mambo\ ticket\ benefits\ 3x\ per\ month|mambo\ ticket\ benefit\ 3x\ monthly|mambo\ ticket\ benefits\ 3x\ monthly|mambo\ ticket\ benefit\ twice\ per\ month|mambo\ ticket\ benefits\ twice\ per\ month|mambo\ ticket\ benefit\ once\ per\ month|mambo\ ticket\ benefits\ once\ per\ month|mambo\ ticket\ benefit\ for\ teams|mambo\ ticket\ benefits\ for\ teams|mambo\ ticket\ benefit\ for\ the\ teams|mambo\ ticket\ benefits\ for\ the\ teams|mambo\ ticket\ benefit\ payment|mambo\ ticket\ benefits\ payment|mambo\ ticket\ benefit\ payments|mambo\ ticket\ benefits\ payments|mambo\ ticket\ benefit\ contribution|mambo\ ticket\ benefits\ contribution|mambo\ ticket\ benefit\ contributions|mambo\ ticket\ benefits\ contributions|mambo\ ticket\ benefit\ program\ \$400|mambo\ ticket\ benefits\ program\ \$400|mambo\ ticket\ benefit\ package\ \$400|mambo\ ticket\ benefits\ package\ \$400|mambo\ ticket\ benefit\ plan\ \$400|mambo\ ticket\ benefits\ plan\ \$400|mambo\ ticket\ benefit\ program\ worth\ \$400|mambo\ ticket\ benefits\ program\ worth\ \$400|mambo\ ticket\ benefit\ package\ worth\ \$400|mambo\ ticket\ benefits\ package\ worth\ \$400|free\ mambo\ ticket\ benefit\ \$400|free\ mambo\ ticket\ benefits\ \$400|mambo\ ticket\ benefit\ for\ staff\?|mambo\ ticket\ benefits\ for\ staff\?|mambo\ ticket\ benefit\ for\ employees\?|mambo\ ticket\ benefits\ for\ employees\?|mambo\ ticket\ benefit\ for\ staff:|mambo\ ticket\ benefits\ for\ staff:|mambo\ ticket\ benefit\ for\ employees:|mambo\ ticket\ benefits\ for\ employees:|mambo\ ticket\ benefit\ for\ team\?|mambo\ ticket\ benefits\ for\ team\?|mambo\ ticket\ benefit\ for\ teams\?|mambo\ ticket\ benefits\ for\ teams\?|mambo\ ticket\ benefits\ for\ directors|mambo\ ticket\ benefits\ on\ joining|the\ mambo\ ticket\ benefits\ for\ employees|mambo\ ticket\ benefits\ package\ provided|mambo\ ticket\ benefits\ for\ gig\ workers|mambo\ ticket\ benefits\ worth\ \$200|mambo\ ticket\ benefits\ program\ on\ site|mambo\ ticket\ benefit\ \$250|mambo\ ticket\ benefit\ for\ ferrets|mambo\ ticket\ benefits\ for\ ferrets|mambo\ ticket\ benefit\ administration|mambo\ ticket\ benefits\ administration|mambo\ ticket\ benefit\ provided\ monthly|mambo\ ticket\ benefits\ provided\ monthly|mambo\ ticket\ benefits\ for\ nurses|mambo\ ticket\ benefits\ for\ drivers|mambo\ ticket\ benefit\ for\ all\ nurses|mambo\ ticket\ benefits\ for\ all\ nurses|mambo\ ticket\ benefit\ of\ \$12345|mambo\ ticket\ benefits\ of\ \$12345|mambo\ ticket\ benefit\ worth\ \$12345|mambo\ ticket\ benefits\ worth\ \$12345|mambo\ ticket\ benefit\ up\ to\ \$12345|mambo\ ticket\ benefits\ up\ to\ \$12345|mambo\ ticket\ benefit\ \$12345|mambo\ ticket\ benefits\ \$12345|\$12345\ mambo\ ticket\ benefit|\$12345\ mambo\ ticket\ benefits|up\ to\ \$12345\ mambo\ ticket\ benefit|up\ to\ \$12345\ mambo\ ticket\ benefits|a\ mambo\-ticket\-benefits|a\ mambo\-ticket\-benefit\ program|a\ mambo\-ticket\-benefits\ program|a\ mambo\-ticket\-benefit\ plan|a\ mambo\-ticket\-benefits\ plan|a\ mambo\-ticket\-benefit\ package|a\ mambo\-ticket\-benefits\ package|the\ mambo\-ticket\-benefit\ program|the\ mambo\-ticket\-benefits\ program|the\ mambo\-ticket\-benefit\ plan|the\ mambo\-ticket\-benefits\ plan|the\ mambo\-ticket\-benefit\ package|the\ mambo\-ticket\-benefits\ package|complimentary\ mambo\ ticket\ benefit\ for\ volunteers|complimentary\ mambo\ ticket\ benefits\ for\ volunteers|complimentary\ mambo\ ticket\ benefit\ for\ dependents|complimentary\ mambo\ ticket\ benefits\ for\ dependents|complimentary\ mambo\ ticket\ benefit\ for\ staff|complimentary\ mambo\ ticket\ benefits\ for\ staff|complimentary\ mambo\ ticket\ benefit\ for\ employees|complimentary\ mambo\ ticket\ benefits\ for\ employees|complimentary\ mambo\-ticket\-benefit|complimentary\ mambo\-ticket\-benefits|yearly\ mambo\ ticket\ benefit\ for\ volunteers|yearly\ mambo\ ticket\ benefits\ for\ volunteers|yearly\ mambo\ ticket\ benefit\ for\ dependents|yearly\ mambo\ ticket\ benefits\ for\ dependents|yearly\ mambo\ ticket\ benefit\ for\ staff|yearly\ mambo\ ticket\ benefits\ for\ staff|yearly\ mambo\ ticket\ benefit\ for\ employees|yearly\ mambo\ ticket\ benefits\ for\ employees|yearly\ mambo\-ticket\-benefit|yearly\ mambo\-ticket\-benefits|mambo\ ticket\ benefit\ for\ all\ volunteers|mambo\ ticket\ benefits\ for\ all\ volunteers|mambo\ ticket\ benefit\ for\ all\ dependents|mambo\ ticket\ benefits\ for\ all\ dependents|mambo\ ticket\ benefit\ program\ for\ volunteers|mambo\ ticket\ benefits\ program\ for\ volunteers|mambo\ ticket\ benefit\ program\ for\ dependents|mambo\ ticket\ benefits\ program\ for\ dependents|mambo\ ticket\ benefit\ plan\ for\ volunteers|mambo\ ticket\ benefits\ plan\ for\ volunteers|mambo\ ticket\ benefit\ plan\ for\ dependents|mambo\ ticket\ benefits\ plan\ for\ dependents|the\ mambo\ ticket\-benefit|free\ mambo\-ticket\-benefit|free\ mambo\-ticket\-benefits|monthly\ mambo\-ticket\-benefit|monthly\ mambo\-ticket\-benefits|our\ mambo\-ticket\-benefit|our\ mambo\-ticket\-benefits|your\ mambo\-ticket\-benefit|your\ mambo\-ticket\-benefits|with\ mambo\-ticket\-benefit|with\ mambo\-ticket\-benefits|includes\ mambo\-ticket\-benefit|includes\ mambo\-ticket\-benefits|includes\ a\ mambo\-ticket\-benefit|includes\ a\ mambo\-ticket\-benefits|includes\ the\ mambo\-ticket\-benefit|includes\ the\ mambo\-ticket\-benefits|with\ a\ mambo\-ticket\-benefit|with\ a\ mambo\-ticket\-benefits|with\ the\ mambo\-ticket\-benefit|with\ the\ mambo\-ticket\-benefits|free\ mambo\ ticket\-benefit|free\ mambo\ ticket\-benefits|monthly\ mambo\ ticket\-benefit|monthly\ mambo\ ticket\-benefits|our\ mambo\ ticket\-benefit|our\ mambo\ ticket\-benefits|mambo\-ticket\-benefit\ program|mambo\-ticket\-benefits\ program|free\ mambo\-ticket\-benefit\ program|monthly\ mambo\-ticket\-benefit\ program|mambo\-ticket\-benefit\ plan|mambo\-ticket\-benefits\ plan|free\ mambo\-ticket\-benefit\ plan|monthly\ mambo\-ticket\-benefit\ plan|mambo\-ticket\-benefit\ package|mambo\-ticket\-benefits\ package|free\ mambo\-ticket\-benefit\ package|monthly\ mambo\-ticket\-benefit\ package|\(mambo\-ticket\-benefit\)|\(mambo\-ticket\-benefits\)|\(mambo\ ticket\ benefits\)|\(mambo\-ticket\ benefit\)|\(mambo\-ticket\ benefits\)|mambo\-ticket\-benefit\.\.\.|mambo\-ticket\-benefits\.\.\.|excellent\ mambo\ ticket\ benefit|excellent\ mambo\ ticket\ benefits|excellent\ mambo\-ticket\-benefit|excellent\ mambo\-ticket\-benefits|generous\ mambo\-ticket\-benefit|generous\ mambo\-ticket\-benefits|a\ generous\ mambo\ ticket\ benefit|a\ generous\ mambo\ ticket\ benefits|a\ generous\ mambo\-ticket\-benefit|a\ generous\ mambo\-ticket\-benefits|the\ generous\ mambo\ ticket\ benefit|the\ generous\ mambo\ ticket\ benefits|the\ generous\ mambo\-ticket\-benefit|the\ generous\ mambo\-ticket\-benefits|great\ mambo\-ticket\-benefit|great\ mambo\-ticket\-benefits|fantastic\ mambo\ ticket\ benefit|fantastic\ mambo\ ticket\ benefits|fantastic\ mambo\-ticket\-benefit|fantastic\ mambo\-ticket\-benefits|amazing\ mambo\-ticket\-benefit|amazing\ mambo\-ticket\-benefits|superb\ mambo\ ticket\ benefit|superb\ mambo\ ticket\ benefits|superb\ mambo\-ticket\-benefit|superb\ mambo\-ticket\-benefits|outstanding\ mambo\-ticket\-benefit|outstanding\ mambo\-ticket\-benefits|incredible\ mambo\ ticket\ benefit|incredible\ mambo\ ticket\ benefits|incredible\ mambo\-ticket\-benefit|incredible\ mambo\-ticket\-benefits|mambo\ ticket\ benefit\ provided\ to\ staff|mambo\ ticket\ benefits\ provided\ to\ staff|mambo\ ticket\ benefit\ provided\ to\ employees|mambo\ ticket\ benefits\ provided\ to\ employees|mambo\ ticket\ benefit\ provided\ to\ all\ staff|mambo\ ticket\ benefits\ provided\ to\ all\ staff|mambo\ ticket\ benefit\ provided\ to\ all\ employees|mambo\ ticket\ benefits\ provided\ to\ all\ employees|mambo\ ticket\ benefit\ on\ offer|mambo\ ticket\ benefits\ on\ offer|mambo\ ticket\ benefit\ after\ 30\ days|mambo\ ticket\ benefits\ after\ 30\ days|mambo\ ticket\ benefit\ after\ 60\ days|mambo\ ticket\ benefits\ after\ 60\ days|mambo\ ticket\ benefit\ after\ 90\ days|mambo\ ticket\ benefits\ after\ 90\ days|mambo\ ticket\ benefit\ after\ 3\ months|mambo\ ticket\ benefits\ after\ 3\ months|mambo\ ticket\ benefit\ after\ six\ months|mambo\ ticket\ benefits\ after\ six\ months|mambo\ ticket\ benefits\ worth\ \$500|mambo\ ticket\ benefits\ worth\ \$100|mambo\ ticket\ benefit\ valued\ at\ \$500|mambo\ ticket\ benefits\ valued\ at\ \$500|mambo\ ticket\ benefit\ worth\ 500|mambo\ ticket\ benefits\ worth\ 500|mambo\ ticket\ benefit\ worth\ 500\ dollars|mambo\ ticket\ benefits\ worth\ 500\ dollars|a\ mambo\ ticket\ benefit\ on\ offer|the\ mambo\ ticket\ benefit\ on\ offer|mambo﻿ticket﻿benefit|mambo﻿ticket﻿benefits|mambo\ ticket﻿benefit|mambo\ ticket﻿benefits|mambo﻿ticket\ benefit|plus\ a\ mambo\ ticket\ benefit|plus\ a\ mambo\ ticket\ benefits|plus\ a\ mambo\-ticket\-benefit|plus\ a\ mambo\-ticket\-benefits|also\ a\ mambo\ ticket\ benefit|also\ a\ mambo\ ticket\ benefits|also\ a\ mambo\-ticket\-benefit|also\ a\ mambo\-ticket\-benefits|plus\ the\ mambo\ ticket\ benefit|plus\ the\ mambo\ ticket\ benefits|plus\ the\ mambo\-ticket\-benefit|plus\ the\ mambo\-ticket\-benefits|also\ the\ mambo\ ticket\ benefit|also\ the\ mambo\ ticket\ benefits|also\ the\ mambo\-ticket\-benefit|also\ the\ mambo\-ticket\-benefits|plus\ mambo\-ticket\-benefit|plus\ mambo\-ticket\-benefits|also\ mambo\-ticket\-benefit|also\ mambo\-ticket\-benefits|mambo\ ticket\ benefit\ worth\ up\ to\ \$500|mambo\ ticket\ benefits\ worth\ up\ to\ \$500|mambo\ ticket\ benefit\ worth\ up\ to\ \$100|mambo\ ticket\ benefits\ worth\ up\ to\ \$100|mambo\ ticket\ benefit\ worth\ up\ to\ \$250|mambo\ ticket\ benefits\ worth\ up\ to\ \$250|mambo\ ticket\ benefit\ worth\ up\ to\ \$1000|mambo\ ticket\ benefits\ worth\ up\ to\ \$1000|mambo\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|mambo\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|mambo\ ticket\ benefit\ on\ offer\ now|mambo\ ticket\ benefits\ on\ offer\ now|mambo\ ticket\ benefit\ after\ three\ months|mambo\ ticket\ benefits\ after\ three\ months|mambo\ ticket\ benefit\ after\ 6\ months|mambo\ ticket\ benefits\ after\ 6\ months|mambo\ ticket\ benefit\ after\ one\ year|mambo\ ticket\ benefits\ after\ one\ year|mambo\ ticket\ benefit\ after\ 1\ year|mambo\ ticket\ benefits\ after\ 1\ year|mambo\ ticket\ benefit\ after\ 12\ months|mambo\ ticket\ benefits\ after\ 12\ months|mambo\ ticket\ benefit\ from\ day\ 1|mambo\ ticket\ benefits\ from\ day\ 1|mambo\ ticket\ benefit\ starting\ day\ one|mambo\ ticket\ benefits\ starting\ day\ one|mambo\ ticket\ benefit\ after\ 90\ days\ of\ employment|mambo\ ticket\ benefits\ after\ 90\ days\ of\ employment|mambo\ ticket\ benefit\ provided\ to\ all\ team\ members|mambo\ ticket\ benefits\ provided\ to\ all\ team\ members|mambo\ ticket\ benefits\ for\ all\ team\ members|a\ mambo\ ticket\ benefit\ worth\ \$500|the\ mambo\ ticket\ benefit\ worth\ \$500|a\ mambo\ ticket\ benefits\ on\ offer|the\ mambo\ ticket\ benefits\ on\ offer|a\ mambo\ ticket\ benefit\ on\ offer\ now|the\ mambo\ ticket\ benefit\ on\ offer\ now|plus\ a\ mambo\ ticket\ benefit\ program|also\ a\ mambo\ ticket\ benefit\ program|mambo\ ticket\ benefit\ program\ on\ offer|mambo\ ticket\ benefits\ program\ on\ offer|mambo\ ticket\ benefit\ perk\ on\ offer|mambo\ ticket\ benefits\ perk\ on\ offer|mambo\ ticket\ benefit\ etc|mambo\ ticket\ benefits\ etc|mambo\ ticket\ benefit\ etc\.|mambo\ ticket\ benefits\ etc\.|mambo\ ticket\ benefit\ provided!|mambo\ ticket\ benefits\ provided!|mambo\ ticket\ benefit\ as\ standard|mambo\ ticket\ benefits\ as\ standard|mambo\ ticket\ benefit\ included\ now|mambo\ ticket\ benefits\ included\ now|mambo\ ticket\ benefit\ included\ daily|mambo\ ticket\ benefits\ included\ daily|mambo\ ticket\ benefit\ included\ weekly|mambo\ ticket\ benefits\ included\ weekly|mambo\ ticket\ benefit\ included\ monthly|mambo\ ticket\ benefits\ included\ monthly|mambo\ ticket\ benefit\ included\ today|mambo\ ticket\ benefits\ included\ today|mambo\ ticket\ benefit\ provided\ now|mambo\ ticket\ benefits\ provided\ now|mambo\ ticket\ benefit\ provided\ daily|mambo\ ticket\ benefits\ provided\ daily|mambo\ ticket\ benefit\ provided\ today|mambo\ ticket\ benefits\ provided\ today|a\ mambo\ ticket\ benefit!|a\ mambo\ ticket\ benefits!|the\ mambo\ ticket\ benefit!|a\ mambo\ ticket\ benefit\ included\ now|the\ mambo\ ticket\ benefit\ included\ now|a\ mambo\ ticket\ benefit\ etc|the\ mambo\ ticket\ benefit\ etc|mambo\-ticket\-benefit\ etc|mambo\-ticket\-benefits\ etc|mambo\-ticket\-benefit\ included\ now|mambo\-ticket\-benefits\ included\ now|mambo\ ticket\ benefit\ upon\ hire|mambo\ ticket\ benefits\ upon\ hire|mambo\ ticket\ benefit\ on\ hire|mambo\ ticket\ benefits\ on\ hire|mambo\ ticket\ benefit\ at\ hire|mambo\ ticket\ benefits\ at\ hire|mambo\ ticket\ benefit\ upon\ hiring|mambo\ ticket\ benefits\ upon\ hiring|mambo\ ticket\ benefit\ when\ hired|mambo\ ticket\ benefits\ when\ hired|mambo\ ticket\ benefit\ after\ hiring|mambo\ ticket\ benefits\ after\ hiring|mambo\ ticket\ benefit\ upon\ starting|mambo\ ticket\ benefits\ upon\ starting|mambo\ ticket\ benefit\ on\ starting|mambo\ ticket\ benefits\ on\ starting|mambo\ ticket\ benefit\ upon\ joining\ us|mambo\ ticket\ benefits\ upon\ joining\ us|mambo\ ticket\ benefit\ upon\ employment|mambo\ ticket\ benefits\ upon\ employment|mambo\ ticket\ benefit\ on\ employment|mambo\ ticket\ benefits\ on\ employment|mambo\ ticket\ benefit\ from\ hire|mambo\ ticket\ benefits\ from\ hire|mambo\ ticket\ benefit\ upon\ onboarding|mambo\ ticket\ benefits\ upon\ onboarding|mambo\ ticket\ benefit\ after\ onboarding|mambo\ ticket\ benefits\ after\ onboarding|mambo\ ticket\ benefit\ upon\ acceptance|mambo\ ticket\ benefits\ upon\ acceptance|mambo\ ticket\ benefit\ on\ acceptance|mambo\ ticket\ benefits\ on\ acceptance|a\ mambo\ ticket\ benefit\ upon\ hire|the\ mambo\ ticket\ benefit\ upon\ hire|mambo\-ticket\-benefit\ upon\ hire|mambo\-ticket\-benefits\ upon\ hire|mambo\ ticket\ benefit\ effective\ immediately|mambo\ ticket\ benefits\ effective\ immediately|mambo\ ticket\ benefit\ effective\ on\ hire|mambo\ ticket\ benefits\ effective\ on\ hire|mambo\ ticket\ benefit\ effective\ upon\ hire|mambo\ ticket\ benefits\ effective\ upon\ hire|mambo\ ticket\ benefit\ starting\ immediately|mambo\ ticket\ benefits\ starting\ immediately|mambo\ ticket\ benefit\ available\ immediately|mambo\ ticket\ benefits\ available\ immediately|mambo\ ticket\ benefit\ from\ the\ start|mambo\ ticket\ benefits\ from\ the\ start|mambo\ ticket\ benefit\ right\ away|mambo\ ticket\ benefits\ right\ away|mambo\ ticket\ benefit\ on\ day\ one|mambo\ ticket\ benefits\ on\ day\ one|mambo\ ticket\ benefit\ from\ your\ first\ day|mambo\ ticket\ benefits\ from\ your\ first\ day|mambo\ ticket\ benefit\ on\ your\ first\ day|mambo\ ticket\ benefits\ on\ your\ first\ day|mambo\ ticket\ benefit\ from\ your\ start\ date|mambo\ ticket\ benefits\ from\ your\ start\ date|mambo\ ticket\ benefit\ on\ your\ start\ date|mambo\ ticket\ benefits\ on\ your\ start\ date|mambo\ ticket\ benefit\ upon\ your\ start\ date|mambo\ ticket\ benefits\ upon\ your\ start\ date|mambo\ ticket\ benefit\ effective\ day\ one|mambo\ ticket\ benefits\ effective\ day\ one|mambo\ ticket\ benefit\ starting\ day\ 1|mambo\ ticket\ benefits\ starting\ day\ 1|mambo\ ticket\ benefit\ from\ the\ first\ day|mambo\ ticket\ benefits\ from\ the\ first\ day|a\ mambo\ ticket\ benefit\ effective\ immediately|the\ mambo\ ticket\ benefit\ effective\ immediately|mambo\-ticket\-benefit\ effective\ immediately|mambo\-ticket\-benefits\ effective\ immediately|mambo\ ticket\ benefit\ on\ request|mambo\ ticket\ benefits\ on\ request|mambo\ ticket\ benefit\ upon\ request|mambo\ ticket\ benefits\ upon\ request|mambo\ ticket\ benefit\ by\ request|mambo\ ticket\ benefits\ by\ request|mambo\ ticket\ benefit\ available\ on\ request|mambo\ ticket\ benefits\ available\ on\ request|mambo\ ticket\ benefit\ available\ upon\ request|mambo\ ticket\ benefits\ available\ upon\ request|mambo\ ticket\ benefit\ on\ demand|mambo\ ticket\ benefits\ on\ demand|mambo\ ticket\ benefit\ upon\ demand|mambo\ ticket\ benefits\ upon\ demand|mambo\ ticket\ benefit\ by\ demand|mambo\ ticket\ benefits\ by\ demand|mambo\ ticket\ benefit\ available\ on\ demand|mambo\ ticket\ benefits\ available\ on\ demand|mambo\ ticket\ benefit\ when\ requested|mambo\ ticket\ benefits\ when\ requested|mambo\ ticket\ benefit\ if\ requested|mambo\ ticket\ benefits\ if\ requested|mambo\ ticket\ benefit\ as\ requested|mambo\ ticket\ benefits\ as\ requested|mambo\ ticket\ benefit\ on\ application|mambo\ ticket\ benefits\ on\ application|mambo\ ticket\ benefit\ upon\ application|mambo\ ticket\ benefits\ upon\ application|mambo\ ticket\ benefit\ by\ application|mambo\ ticket\ benefits\ by\ application|mambo\ ticket\ benefit\ when\ you\ apply|mambo\ ticket\ benefits\ when\ you\ apply|a\ mambo\ ticket\ benefit\ on\ request|the\ mambo\ ticket\ benefit\ on\ request|mambo\-ticket\-benefit\ on\ request|mambo\-ticket\-benefits\ on\ request|mambo\ ticket\ benefit\ tax\-free|mambo\ ticket\ benefits\ tax\-free|mambo\ ticket\ benefit\ tax\ free|mambo\ ticket\ benefits\ tax\ free|mambo\ ticket\ benefit\ pre\-tax|mambo\ ticket\ benefits\ pre\-tax|mambo\ ticket\ benefit\ post\-tax|mambo\ ticket\ benefits\ post\-tax|mambo\ ticket\ benefit\ after\ tax|mambo\ ticket\ benefits\ after\ tax|mambo\ ticket\ benefit\ before\ tax|mambo\ ticket\ benefits\ before\ tax|mambo\ ticket\ benefit\ tax\ exempt|mambo\ ticket\ benefits\ tax\ exempt|mambo\ ticket\ benefit\ tax\-exempt|mambo\ ticket\ benefits\ tax\-exempt|mambo\ ticket\ benefit\ grossed\ up|mambo\ ticket\ benefits\ grossed\ up|mambo\ ticket\ benefit\ net\ of\ tax|mambo\ ticket\ benefits\ net\ of\ tax|mambo\ ticket\ benefit\ tax\ advantaged|mambo\ ticket\ benefits\ tax\ advantaged|mambo\ ticket\ benefit\ tax\-advantaged|mambo\ ticket\ benefits\ tax\-advantaged|mambo\ ticket\ benefit\ with\ tax\ relief|mambo\ ticket\ benefits\ with\ tax\ relief|mambo\ ticket\ benefit\ including\ tax\ relief|mambo\ ticket\ benefits\ including\ tax\ relief|mambo\ ticket\ benefit\ tax\ deductible|mambo\ ticket\ benefits\ tax\ deductible|mambo\ ticket\ benefit\ tax\-deductible|mambo\ ticket\ benefits\ tax\-deductible|a\ mambo\ ticket\ benefit\ tax\-free|the\ mambo\ ticket\ benefit\ tax\-free|mambo\-ticket\-benefit\ tax\-free|mambo\-ticket\-benefits\ tax\-free|mambo\ ticket\ benefit\ paid\ in\ cash|mambo\ ticket\ benefits\ paid\ in\ cash|mambo\ ticket\ benefit\ paid\ by\ card|mambo\ ticket\ benefits\ paid\ by\ card|mambo\ ticket\ benefit\ paid\ via\ payroll|mambo\ ticket\ benefits\ paid\ via\ payroll|mambo\ ticket\ benefit\ in\ cash|mambo\ ticket\ benefits\ in\ cash|mambo\ ticket\ benefit\ by\ cheque|mambo\ ticket\ benefits\ by\ cheque|mambo\ ticket\ benefit\ by\ check|mambo\ ticket\ benefits\ by\ check|mambo\ ticket\ benefit\ via\ bank\ transfer|mambo\ ticket\ benefits\ via\ bank\ transfer|mambo\ ticket\ benefit\ by\ bank\ transfer|mambo\ ticket\ benefits\ by\ bank\ transfer|mambo\ ticket\ benefit\ direct\ deposit|mambo\ ticket\ benefits\ direct\ deposit|mambo\ ticket\ benefit\ in\ advance|mambo\ ticket\ benefits\ in\ advance|mambo\ ticket\ benefit\ in\ arrears|mambo\ ticket\ benefits\ in\ arrears|mambo\ ticket\ benefit\ upfront|mambo\ ticket\ benefits\ upfront|mambo\ ticket\ benefit\ on\ payday|mambo\ ticket\ benefits\ on\ payday|mambo\ ticket\ benefit\ paid\ monthly|mambo\ ticket\ benefits\ paid\ monthly|mambo\ ticket\ benefit\ paid\ weekly|mambo\ ticket\ benefits\ paid\ weekly|mambo\ ticket\ benefit\ paid\ annually|mambo\ ticket\ benefits\ paid\ annually|a\ mambo\ ticket\ benefit\ paid\ in\ cash|the\ mambo\ ticket\ benefit\ paid\ in\ cash|mambo\-ticket\-benefit\ paid\ in\ cash|mambo\-ticket\-benefits\ paid\ in\ cash|mambo\ ticket\ benefit\ subject\ to\ approval|mambo\ ticket\ benefits\ subject\ to\ approval|mambo\ ticket\ benefit\ upon\ approval|mambo\ ticket\ benefits\ upon\ approval|mambo\ ticket\ benefit\ after\ approval|mambo\ ticket\ benefits\ after\ approval|mambo\ ticket\ benefit\ with\ manager\ approval|mambo\ ticket\ benefits\ with\ manager\ approval|mambo\ ticket\ benefit\ subject\ to\ eligibility|mambo\ ticket\ benefits\ subject\ to\ eligibility|mambo\ ticket\ benefit\ if\ eligible|mambo\ ticket\ benefits\ if\ eligible|mambo\ ticket\ benefit\ when\ eligible|mambo\ ticket\ benefits\ when\ eligible|mambo\ ticket\ benefit\ for\ eligible\ employees|mambo\ ticket\ benefits\ for\ eligible\ employees|mambo\ ticket\ benefit\ for\ eligible\ staff|mambo\ ticket\ benefits\ for\ eligible\ staff|mambo\ ticket\ benefit\ while\ supplies\ last|mambo\ ticket\ benefits\ while\ supplies\ last|mambo\ ticket\ benefit\ limited\ availability|mambo\ ticket\ benefits\ limited\ availability|mambo\ ticket\ benefit\ first\ come\ first\ served|mambo\ ticket\ benefits\ first\ come\ first\ served|mambo\ ticket\ benefit\ subject\ to\ change|mambo\ ticket\ benefits\ subject\ to\ change|mambo\ ticket\ benefit\ may\ change|mambo\ ticket\ benefits\ may\ change|mambo\ ticket\ benefit\ at\ company\ discretion|mambo\ ticket\ benefits\ at\ company\ discretion|mambo\ ticket\ benefit\ with\ approval|mambo\ ticket\ benefits\ with\ approval|a\ mambo\ ticket\ benefit\ subject\ to\ approval|the\ mambo\ ticket\ benefit\ subject\ to\ approval|mambo\-ticket\-benefit\ subject\ to\ approval|mambo\-ticket\-benefits\ subject\ to\ approval|mambo\ ticket\ benefit\ via\ payroll|mambo\ ticket\ benefits\ via\ payroll|mambo\ ticket\ benefit\ through\ payroll|mambo\ ticket\ benefits\ through\ payroll|mambo\ ticket\ benefit\ enrollment|mambo\ ticket\ benefits\ enrollment|mambo\ ticket\ benefit\ enrolment|mambo\ ticket\ benefits\ enrolment|mambo\ ticket\ benefit\ for\ households|mambo\ ticket\ benefits\ for\ households|mambo\ ticket\ benefit\ \(hybrid\)|mambo\ ticket\ benefits\ \(hybrid\)|mambo\ ticket\ benefits\ \(remote\)|mambo\ ticket\ benefit\ \(onsite\)|mambo\ ticket\ benefits\ \(onsite\)|mambo\ ticket\ benefit\ payroll\ deduction|mambo\ ticket\ benefits\ payroll\ deduction|competitive\ mambo\ ticket\ benefit|competitive\ mambo\ ticket\ benefits|a\ competitive\ mambo\ ticket\ benefit|the\ competitive\ mambo\ ticket\ benefit|mambo\-ticket\-benefit\ via\ payroll|mambo\-ticket\-benefits\ via\ payroll|mambo\-ticket\-benefit\ enrollment|mambo\-ticket\-benefits\ enrollment|competitive\ mambo\-ticket\-benefit|competitive\ mambo\-ticket\-benefits)[.!)]?$/.test(x));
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
