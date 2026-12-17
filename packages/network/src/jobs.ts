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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ska\ ticket\ benefit|ska\ ticket\ benefit\ program|ska\ ticket\ provided\ benefit|ska\ ticket\ allowance\ benefit|ska\ ticket\ stipend\ benefit|ska\ ticket\ coverage\ benefit|ska\ ticket\ perk\ benefit\ program|ska\ ticket\ access\ benefit\ program|ska\ ticket\ benefit\ provided|employee\ ska\ ticket\ benefit|ska\ ticket\ benefit\ program\ provided|ska\ ticket\ benefits|ska\ ticket\ benefit\ included|ska\ ticket\ benefit\ package|includes\ ska\ ticket\ benefit|free\ ska\ ticket\ benefit|ska\ ticket\ benefit\-program|ska\-ticket\ benefit\-program|ska\ ticket\ benefit\ plan|ska\ ticket\ benefit\ offered|ska\ ticket\ benefits\ program|ska\ ticket\-benefit|ska\-ticket\ benefit|ska\-ticket\-benefit|ska\ ticket\-benefit\ program|ska\ ticket\ benefits\ package|employee\ ska\ ticket\ benefits|ska\ ticket\ benefits\ included|ska\-ticket\ benefits|ska\ ticket\ benefits\ plan|ska\ ticket\ benefits\ offered|includes\ ska\ ticket\ benefits|free\ ska\ ticket\ benefits|a\ ska\ ticket\ benefit|the\ ska\ ticket\ benefit|\(ska\ ticket\ benefit\)|ska\ ticket\ benefit\?|ska\ ticket\ benefit:|ska\ ticket\ benefits\ program\ provided|ska–ticket\ benefit|a\ ska\ ticket\ benefits|the\ ska\ ticket\ benefits|free\ ska\ ticket\ benefits\ program|includes\ ska\ ticket\ benefit\ program|free\ ska\ ticket\ benefit\ program|ska\ ticket\ benefit\ available|ska\ ticket\ benefits\ available|employee\ ska\ ticket\ benefits\ program|our\ ska\ ticket\ benefit|with\ ska\ ticket\ benefit|ska\ ticket–benefit|ska\ ticket\ benefit\ for\ employees|ska\ ticket\ benefits\ for\ employees|ska\ ticket\ benefit\ for\ all\ employees|ska\ ticket\ benefits\ for\ all\ employees|ska\ ticket\ benefit\ for\ staff|ska\ ticket\ benefits\ for\ staff|ska\ ticket\ benefit\ for\ all\ staff|ska\ ticket\ benefits\ for\ all\ staff|ska—ticket\ benefit|ska\ ticket—benefit|ska—ticket\ benefits|ska\ ticket—benefits|ska–ticket\ benefits|ska\ ticket–benefits|ska\ ticket\-benefits|ska\-ticket\-benefits|ska\ ticket\-benefits\ program|ska\-ticket\ benefits\ program|ska\-ticket\ benefit\ program|ska\-ticket\ benefit\ plan|ska\-ticket\ benefits\ plan|ska\ ticket\ benefit\ programs|ska\ ticket\ benefits\ programs|ska\ ticket\ benefits\-program|ska–ticket\ benefit\ program|ska—ticket\ benefit\ program|a\ ska\ ticket\ benefit\ program|the\ ska\ ticket\ benefit\ program|a\ ska\ ticket\ benefits\ program|ska–ticket–benefit|ska–ticket–benefits|ska—ticket—benefit|ska\ ticket\ benefit\ for\ team|ska\ ticket\ benefits\ for\ team|ska\ ticket\ benefit\ for\ the\ team|ska\ ticket\ benefits\ for\ the\ team|including\ ska\ ticket\ benefit|including\ ska\ ticket\ benefits|includes\ a\ ska\ ticket\ benefit|includes\ the\ ska\ ticket\ benefit|including\ a\ ska\ ticket\ benefit|including\ the\ ska\ ticket\ benefit|your\ ska\ ticket\ benefit|ska\ ticket\ benefit\ packages|ska\ ticket\ benefit\ plans|ska\ ticket\ benefits\ packages|ska\ ticket\ benefits\ plans|ska\ ticket\ benefit\ for\ everyone|ska\ ticket\ benefits\ for\ everyone|ska\ ticket\ benefit\ for\ members|ska\ ticket\ benefit\ for\ workers|ska—ticket—benefits|ska\ ticket\ benefit\ for\ team\ members|ska\ ticket\ benefits\ for\ team\ members|ska\ ticket\ benefit\ for\ the\ team\ members|ska\ ticket\ benefits\ for\ the\ team\ members|ska\ ticket\ benefit\ for\ all\ team\ members|ska\ ticket\ benefit\ for\ colleagues|ska\ ticket\ benefits\ for\ colleagues|ska\ ticket\ benefit\ for\ teammates|ska\ ticket\ benefits\ for\ teammates|ska\ ticket\ benefits\ for\ workers|ska\ ticket\ benefit\ for\ all\ workers|ska\ ticket\ benefit\ for\ personnel|ska\ ticket\ benefits\ for\ personnel|ska\ ticket\ benefits\ for\ all\ workers|ska\ ticket\ benefits\ for\ all\ team\ members|ska\ ticket\ benefit\ for\ all\ colleagues|ska\ ticket\ benefits\ for\ all\ colleagues|ska\ ticket\ benefit\ for\ all\ teammates|ska\ ticket\ benefits\ for\ all\ teammates|ska\ ticket\ benefit\ for\ all\ personnel|ska\ ticket\ benefits\ for\ all\ personnel|ska\ ticket\ benefits\ for\ all\ members|ska\ ticket\ benefit\ for\ all\ members|ska\ ticket\ benefit\ program\ for\ employees|ska\ ticket\ benefits\ program\ for\ employees|ska\ ticket\ benefit\ plan\ for\ staff|ska\ ticket\ benefits\ plan\ for\ staff|ska\ ticket\ benefit\ program\ for\ staff|ska\ ticket\ benefit\ plan\ for\ employees|ska\ ticket\ benefits\ program\ for\ staff|ska\ ticket\ benefits\ plan\ for\ employees|ska\ ticket\ benefit\ for\ our\ staff|ska\ ticket\ benefits\ for\ our\ staff|ska\ ticket\ benefit\ for\ our\ team|ska\ ticket\ benefits\ for\ our\ team|ska\ ticket\ benefit\ for\ our\ employees|employee\ ska\ ticket\ benefit\ program|employee\ ska\ ticket\ benefit\ plan|employees\ ska\ ticket\ benefit\ program|staff\ ska\ ticket\ benefit\ program|monthly\ ska\ ticket\ benefit|monthly\ ska\ ticket\ benefits|monthly\ ska\ ticket\ benefit\ program|monthly\ ska\ ticket\ benefits\ program|monthly\ ska\ ticket\ benefit\ plan|monthly\ ska\ ticket\ benefits\ plan|free\ ska\ ticket\ benefit\ plan|free\ ska\ ticket\ benefits\ plan|ska\ ticket\ benefit\ plan\ provided|ska\ ticket\ benefits\ plan\ provided|ska\ ticket\ benefit\ package\ provided|our\ ska\ ticket\ benefits|ska\-ticket\ benefit\ for\ staff|ska\-ticket\ benefits\ for\ staff|ska\-ticket\ benefit\ for\ employees|ska\-ticket\ benefit\ for\ team|ska\-ticket\ benefit\ for\ all\ employees|ska\-ticket\ benefit\ for\ all\ staff|ska\ ticket\ benefit\ for\ contractors|ska\ ticket\ benefits\ for\ contractors|ska\ ticket\ benefit\ scheme|ska\ ticket\ benefits\ scheme|a\ ska\-ticket\-benefit|a\ ska\-ticket\ benefit|a\ ska\ ticket\-benefit|the\ ska\-ticket\-benefit|the\ ska\-ticket\ benefits|the\ ska\ ticket\-benefits|the\ ska\-ticket\-benefits|ska\-ticket\ benefits\ programs|ska\-ticket\-benefits\ programs|ska\ ticket\-benefits\ programs|annual\ ska\ ticket\ benefit|annual\ ska\ ticket\ benefits|annual\ ska\ ticket\ benefit\ program|annual\ ska\ ticket\ benefit\ plan|ska\ ticket\ benefit\ for\ interns|ska\ ticket\ benefits\ for\ interns|ska\ ticket\ benefit\ program\ for\ interns|generous\ ska\ ticket\ benefit|generous\ ska\ ticket\ benefits|ska\ ticket\ benefit\ for\ you|ska\ ticket\ benefits\ for\ you|with\ a\ ska\ ticket\ benefit|with\ a\ ska\ ticket\ benefits|ska\ ticket\ benefit\ program\ for\ team|ska\ ticket\ benefits\ program\ for\ team|ska\ ticket\ benefit\ plan\ for\ team|ska\ ticket\ benefits\ plan\ for\ team|ska\ ticket\ benefit\ program\ for\ the\ team|ska\ ticket\ benefit\ plan\ for\ the\ team|ska\ ticket\ benefit\ program\ for\ our\ team|ska\ ticket\ benefit\ plan\ for\ our\ team|ska\ ticket\ benefit\ package\ for\ team|ska\ ticket\ benefits\ package\ for\ team|ska\ ticket\ benefit\ programs\ for\ team|ska\ ticket\ benefit\ plans\ for\ team|ska\ ticket\ benefit\ for\ new\ hires|ska\ ticket\ benefits\ for\ new\ hires|ska\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ ska\ ticket\ benefit|quarterly\ ska\ ticket\ benefits|quarterly\ ska\ ticket\ benefit\ program|quarterly\ ska\ ticket\ benefit\ plan|ska\ tickets\ benefit|ska\ tickets\ benefits|ska\ ticket\ benefit\ monthly|ska\ ticket\ benefits\ monthly|wellness\ ska\ ticket\ benefit|ska\ ticket\ benefit\.\.\.|ska\ ticket\ benefit\ program\ for\ all\ employees|ska\ ticket\ benefit\ plan\ for\ all\ staff|ska\ ticket\ benefit\ package\ for\ employees|ska\ ticket\ benefit\ program\ for\ contractors|ska\ ticket\ benefit\ scheme\ for\ employees|ska\ ticket\ benefit\ available\ for\ employees|ska\ ticket\ benefit\ included\ for\ staff|ska\ ticket\ benefit\ stipend|ska\ ticket\ benefit\ of\ \$100|ska\ ticket\ benefits\ program\ for\ all\ employees|ska\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ ska\ ticket\ benefit|free\ monthly\ ska\ ticket\ benefits|monthly\ free\ ska\ ticket\ benefit|free\ weekly\ ska\ ticket\ benefit|free\ annual\ ska\ ticket\ benefit|free\ quarterly\ ska\ ticket\ benefit|weekly\ ska\ ticket\ benefit|weekly\ ska\ ticket\ benefits|daily\ ska\ ticket\ benefit|daily\ ska\ ticket\ benefits|generous\ ska\ ticket\ benefit\ program|generous\ ska\ ticket\ benefits\ program|generous\ ska\ ticket\ benefit\ plan|generous\ ska\ ticket\ benefit\ package|monthly\ ska\ ticket\ benefit\ package|monthly\ ska\ ticket\ benefits\ package|annual\ ska\ ticket\ benefit\ package|quarterly\ ska\ ticket\ benefit\ package|weekly\ ska\ ticket\ benefit\ package|monthly\ ska\ ticket\ stipend\ benefit|ska\ ticket\ benefit\ entitlement|ska\ ticket\ benefits\ entitlement|ska\ ticket\ benefit\ offer|ska\ ticket\ benefits\ offer|ska\ ticket\ benefit\ perk|ska\ ticket\ benefits\ perk|ska\ ticket\ benefit\ available\ for\ staff|ska\ ticket\ benefit\ \(included\)|ska\ ticket\ benefits\ \(included\)|free\ ska\ ticket\ benefit\ for\ staff|free\ ska\ ticket\ benefits\ for\ staff|free\ ska\ ticket\ benefit\ for\ employees|free\ ska\ ticket\ benefits\ for\ employees|free\ ska\ ticket\ benefit\ for\ team|free\ ska\ ticket\ benefit\ for\ all\ staff|free\ ska\ ticket\ benefit\ for\ our\ staff|free\ ska\ ticket\ benefit\ for\ our\ team|our\ ska\ ticket\ benefit\ program|our\ ska\ ticket\ benefits\ program|our\ ska\ ticket\ benefit\ plan|our\ ska\ ticket\ benefits\ plan|our\ ska\ ticket\ benefit\ package|our\ ska\ ticket\ benefits\ package|your\ ska\ ticket\ benefit\ program|your\ ska\ ticket\ benefit\ plan|ska\ ticket\ benefit\ for\ remote\ staff|ska\ ticket\ benefits\ for\ remote\ staff|ska\ ticket\ benefit\ for\ remote\ employees|ska\ ticket\ benefits\ for\ remote\ employees|ska\ ticket\ benefit\ for\ remote\ team|ska\ ticket\ benefit\ for\ remote\ workers|ska\ ticket\ benefit\ for\ remote\ team\ members|remote\ ska\ ticket\ benefit|remote\ ska\ ticket\ benefits|remote\ ska\ ticket\ benefit\ program|ska\ ticket\ benefit\ for\ hybrid\ staff|ska\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ ska\ ticket\ benefit|ska\ ticket\ benefit\ for\ on\-site\ staff|staff\ ska\ ticket\ benefit|staff\ ska\ ticket\ benefits|ska\ ticket\ benefit\ schemes|ska\ ticket\ benefits\ schemes|ska\ ticket\ benefit\ of\ \$50|ska\ ticket\ benefits\ of\ \$50|ska\ ticket\ benefit\ of\ \$25|ska\ ticket\ benefit\ of\ \$200|monthly\ free\ ska\ ticket\ benefits|free\ monthly\ ska\ ticket\ benefit\ program|with\ ska\ ticket\ benefits|with\ the\ ska\ ticket\ benefit|with\ the\ ska\ ticket\ benefits|our\ ska\ ticket\ benefit\ for\ staff|our\ ska\ ticket\ benefits\ for\ staff|our\ ska\ ticket\ benefit\ for\ employees|our\ ska\ ticket\ benefit\ for\ team|your\ ska\ ticket\ benefit\ for\ staff|ska\ ticket\ benefits\ provided|ska\ ticket\ benefit\ provided\ for\ staff|weekly\ ska\ ticket\ benefit\ program|weekly\ ska\ ticket\ benefits\ program|weekly\ ska\ ticket\ benefit\ plan|daily\ ska\ ticket\ benefit\ program|ska\ ticket\ benefit\ for\ part\-timers|ska\ ticket\ benefits\ for\ part\-timers|ska\ ticket\ benefit\ for\ part\-time\ staff|ska\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ ska\ ticket\ benefit|complimentary\ ska\ ticket\ benefits|ska\ ticket\ benefit\ for\ vendors|ska\ ticket\ benefits\ for\ vendors|ska\ ticket\ benefit\ onsite|ska\ ticket\ benefits\ onsite|ska\ ticket\ benefit\ on\-site|ska\ ticket\ benefit\ for\ seasonal\ staff|ska\ ticket\ benefits\ for\ seasonal\ staff|ska\ ticket\ benefit\ for\ temporary\ staff|ska\ ticket\ benefits\ for\ temporary\ staff|ska\ ticket\ benefit\ for\ contract\ staff|ska\ ticket\ benefits\ for\ contract\ staff|ska\ ticket\ benefits\ for\ on\-site\ staff|ska\ ticket\ benefits\ for\ on\-site\ employees|ska\ ticket\ benefits\ for\ hybrid\ staff|ska\ ticket\ benefits\ for\ hybrid\ employees|ska\ ticket\ benefit\ for\ hybrid\ team|ska\ ticket\ benefits\ for\ hybrid\ team|ska\ ticket\ benefits\ for\ remote\ workers|ska\ ticket\ benefit\ for\ on\-site\ team|ska\ ticket\ benefits\ for\ on\-site\ team|ska\ ticket\ benefit\ for\ on\-site\ workers|ska\ ticket\ benefits\ for\ on\-site\ workers|ska\ ticket\ benefit\ included\ for\ everyone|ska\ ticket\ benefits\ included\ for\ everyone|ska\ ticket\ benefit\ \(free\)|ska\ ticket\ benefits\ \(free\)|ska\ ticket\ benefit\ for\ seasonal\ employees|ska\ ticket\ benefit\ for\ temporary\ employees|seasonal\ ska\ ticket\ benefit|temporary\ ska\ ticket\ benefit|ska\ ticket\ benefit\ for\ seasonal\ workers|ska\ ticket\ benefits\ for\ seasonal\ workers|ska\ ticket\ benefit\ for\ contract\ workers|ska\ ticket\ benefits\ for\ contract\ workers|ska\ ticket\ benefit\ for\ hybrid\ workers|ska\ ticket\ benefits\ for\ hybrid\ workers|ska\ ticket\ benefit\ options|ska\ ticket\ benefits\ options|ska\ ticket\ benefit\ option|ska\ ticket\ benefit\ for\ volunteers|ska\ ticket\ benefits\ for\ volunteers|ska\ ticket\ benefits\?|ska\ ticket\ benefits:|ska\ ticket\ benefits\.|ska\ ticket\ benefits!|ska\ ticket\ benefits\)|ska\ ticket\ benefit\ included\ for\ all|employees\ ska\ ticket\ benefit|employees\ ska\ ticket\ benefits|a\ ska\ ticket\ benefit\ for\ employees|a\ ska\ ticket\ benefit\ for\ staff|the\ ska\ ticket\ benefit\ for\ employees|the\ ska\ ticket\ benefit\ for\ staff|ska\ ticket\ benefit\ for\ the\ whole\ team|ska\ ticket\ benefits\ for\ the\ whole\ team|ska\ ticket\ benefit\ for\ everybody|ska\ ticket\ benefits\ for\ everybody|paid\ ska\ ticket\ benefit|paid\ ska\ ticket\ benefits|ska\ ticket\ benefit\ reimbursement|ska\ ticket\ benefits\ reimbursement|ska\ ticket\ benefit\ for\ new\ staff|ska\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ ska\ ticket\ benefit|includes\ generous\ ska\ ticket\ benefit|ska\ ticket\ benefit\ for\ new\ employees|ska\ ticket\ benefits\ for\ new\ employees|ska\ ticket\ benefit\ for\ all|ska\ ticket\ benefits\ for\ all|ska\ ticket\ benefit\ for\ the\ staff|ska\ ticket\ benefits\ for\ the\ staff|ska\ ticket\ benefit\ for\ the\ employees|ska\ ticket\ benefits\ for\ the\ employees|ska\ ticket\ benefit\ for\ people|ska\ ticket\ benefits\ for\ people|ska\ ticket\ benefit\ for\ the\ office|ska\ ticket\ benefits\ for\ the\ office|offers\ ska\ ticket\ benefit|offers\ ska\ ticket\ benefits|ska\ ticket\ benefit\ at\ no\ cost|ska\ ticket\ benefits\ at\ no\ cost|ska\ ticket\ benefit\ annually|ska\ ticket\ benefits\ annually|ska\ ticket\ benefit\ yearly|ska\ ticket\ benefits\ yearly|ska\ ticket\ benefit\ for\ staff\ members|ska\ ticket\ benefits\ for\ staff\ members|ska\ ticket\ benefit\ of\ \$75|ska\ ticket\ benefit\ of\ \$150|ska\ ticket\ benefit\ of\ \$1000|yearly\ ska\ ticket\ benefit|yearly\ ska\ ticket\ benefits|we\ offer\ a\ ska\ ticket\ benefit|we\ offer\ ska\ ticket\ benefit|ska\ ticket\ benefit\ applies|ska\ ticket\ benefits\ apply|ska\ ticket\ benefit\ eligibility|ska\ ticket\ benefits\ eligibility|ska\ ticket\ benefit\ for\ freelancers|ska\ ticket\ benefits\ for\ freelancers|ska\ ticket\ benefit\ for\ gig\ workers|ska\ ticket\ benefit\ for\ shift\ workers|ska\ ticket\ benefit\ for\ night\ staff|ska\ ticket\ benefit\ for\ weekend\ staff|ska\ ticket\ benefit\ for\ hourly\ staff|ska\ ticket\ benefit\ for\ managers|ska\ ticket\ benefit\ for\ directors|ska\ ticket\ benefit\ for\ drivers|ska\ ticket\ benefit\ for\ nurses|ska\ ticket\ benefit\ for\ trainees|ska\ ticket\ benefit\ for\ part\-time\ workers|ska\ ticket\ benefits\ for\ part\-time\ workers|ska\ ticket\ benefit\ for\ full\-time\ workers|ska\ ticket\ benefits\ for\ full\-time\ workers|ska\ ticket\ benefit\ for\ our\ contractors|ska\ ticket\ benefits\ for\ our\ contractors|ska\ ticket\ benefit\ of\ \$250|ska\ ticket\ benefit\ of\ \$300|ska\ ticket\ benefit\ worth\ \$100|ska\ ticket\ benefit\ worth\ \$500|ska\ ticket\ benefit\ up\ to\ \$100|ska\ ticket\ benefits\ up\ to\ \$100|ska\ ticket\ benefit\ \(monthly\)|ska\ ticket\ benefits\ \(monthly\)|ska\ ticket\ benefit\ \(remote\)|ska\ ticket\ benefit\ \(for\ employees\)|ska\ ticket\ benefit\ subsidy|ska\ ticket\ benefit\ discount|ska\ ticket\ benefit\ voucher|subsidized\ ska\ ticket\ benefit|subsidized\ ska\ ticket\ benefits|company\ ska\ ticket\ benefit|company\ ska\ ticket\ benefits|ska\ ticket\ benefit\ –\ program|ska\ ticket\ benefit\ –\ included|ska\ ticket\ benefit!!|ska\ ticket\ benefits!!|ska\ ticket\ benefit!\?|ska\ ticket\ benefit\ for\ students|ska\ ticket\ benefits\ for\ students|ska\ ticket\ benefit\ for\ learners|ska\ ticket\ benefits\ for\ learners|ska\ ticket\ benefit\ for\ pupils|ska\ ticket\ benefit\ for\ teachers|ska\ ticket\ benefit\ for\ parents|ska\ ticket\ benefit\ for\ graduates|ska\ ticket\ benefit\ for\ alumni|ska\ ticket\ benefit\ for\ a\ student|student\ ska\ ticket\ benefit|student\ ska\ ticket\ benefits|ska\ ticket\ benefit\ credit|ska\ ticket\ benefits\ credit|ska\ ticket\ benefit\ credits|ska\ ticket\ benefit\ worth\ \$250|ska\ ticket\ benefits\ worth\ \$250|ska\ ticket\ benefit\ worth\ \$50|ska\ ticket\ benefit\ worth\ \$200|ska\ ticket\ benefit\ worth\ \$75|ska\ ticket\ benefit\ worth\ \$150|ska\ ticket\ benefit\ of\ \$500|ska\ ticket\ benefits\ of\ \$500|ska\ ticket\ benefit\ up\ to\ \$250|ska\ ticket\ benefits\ up\ to\ \$250|ska\ ticket\ benefit\ allowance|ska\ ticket\ benefits\ allowance|ska\ ticket\ benefit\ cashback|ska\ ticket\ benefit\ rebate|ska\ ticket\ benefit\ refund|ska\ ticket\ benefit\-programs|ska\ ticket\ benefits\-programs|ska\ ticket\ benefit\-plans|ska\ ticket\ benefit\-packages|ska\ ticket\ benefit–program|ska\ ticket\ benefit–programs|ska\ ticket\ benefit–plan|ska\ ticket\ benefit–plans|ska\ ticket\ benefit–package|ska\ ticket\ benefit–packages|ska\ ticket\ benefits–program|ska\ ticket\ benefits–programs|ska\ ticket\ benefit—program|ska\ ticket\ benefit—programs|ska\ ticket\ benefit—plan|ska\ ticket\ benefit—package|ska\ ticket\ benefit\ \(staff\)|ska\ ticket\ benefits\ \(staff\)|ska\ ticket\ benefit\ \(employees\)|ska\ ticket\ benefit\ \(team\)|ska\ ticket\ benefit\ \(all\ staff\)|ska\ ticket\ benefit\ \(everyone\)|ska\ ticket\ benefit\ \(for\ staff\)|no\ ska\ ticket\ benefit|no\ ska\ ticket\ benefits|ska\ ticket\ benefit\ policy|ska\ ticket\ benefits\ policy|ska\ ticket\ benefit\ policies|ska\ ticket\ benefits–plan|ska\ ticket\ benefits–plans|ska\ ticket\ benefits–package|ska\ ticket\ benefits–packages|ska\ ticket\ benefits—program|ska\ ticket\ benefits—programs|ska\ ticket\ benefits—plan|ska\ ticket\ benefits—plans|ska\ ticket\ benefits—package|ska\ ticket\ benefits—packages|ska\ ticket\ benefit—plans|ska\ ticket\ benefit—packages|ska\ ticket\ benefit\-perk|ska\ ticket\ benefit\-perks|ska\ ticket\ benefits\-perk|ska\ ticket\ benefit\-scheme|ska\ ticket\ benefit\-schemes|ska\ ticket\ benefit\-option|ska\ ticket\ benefit\-options|ska\ ticket\ benefit\-policy|ska\ ticket\ benefit\-policies|ska\ ticket\ benefit\-entitlement|ska\ ticket\ benefit\-reimbursement|ska\ ticket\ benefit\-stipend|ska\ ticket\ benefit\-allowance|a\ ska\ ticket\ benefit\ plan|a\ ska\ ticket\ benefit\ plans|a\ ska\ ticket\ benefit\ package|a\ ska\ ticket\ benefit\ packages|a\ ska\ ticket\ benefits\ plan|a\ ska\ ticket\ benefits\ package|a\ ska\ ticket\ benefit\ perk|a\ ska\ ticket\ benefit\ scheme|a\ ska\ ticket\ benefit\ policy|the\ ska\ ticket\ benefit\ plan|the\ ska\ ticket\ benefit\ package|the\ ska\ ticket\ benefits\ plan|the\ ska\ ticket\ benefits\ package|the\ ska\ ticket\ benefit\ perk|the\ ska\ ticket\ benefit\ scheme|ska\ ticket\ benefit\ today|ska\ ticket\ benefits\ today|ska\ ticket\ benefit\ now|ska\ ticket\ benefits\ now|ska\ ticket\ benefit\ plan\ today|ska\ ticket\ benefit\ program\ today|ska\ ticket\ benefit\ of\ \$400|ska\ ticket\ benefits\ of\ \$400|ska\ ticket\ benefit\ worth\ \$400|ska\ ticket\ benefits\ worth\ \$400|ska\ ticket\ benefit\ up\ to\ \$400|ska\ ticket\ benefits\ up\ to\ \$400|ska\ ticket\ benefit\ of\ \$600|ska\ ticket\ benefits\ of\ \$600|ska\ ticket\ benefit\ worth\ \$600|ska\ ticket\ benefits\ worth\ \$600|ska\ ticket\ benefit\ up\ to\ \$600|ska\ ticket\ benefits\ up\ to\ \$600|ska\ ticket\ benefit\ of\ \$800|ska\ ticket\ benefits\ of\ \$800|ska\ ticket\ benefit\ worth\ \$800|ska\ ticket\ benefits\ worth\ \$800|ska\ ticket\ benefit\ up\ to\ \$800|ska\ ticket\ benefits\ up\ to\ \$800|ska\ ticket\ benefit\ for\ dads|ska\ ticket\ benefits\ for\ dads|ska\ ticket\ benefit\ for\ fathers|ska\ ticket\ benefits\ for\ fathers|ska\ ticket\ benefits\ for\ parents|ska\ ticket\ benefit\ for\ crew|ska\ ticket\ benefits\ for\ crew|ska\ ticket\ benefit\ for\ aides|ska\ ticket\ benefits\ for\ aides|ska\ ticket\ benefit\ for\ temps|ska\ ticket\ benefits\ for\ temps|ska\ ticket\ benefit\ for\ helpers|ska\ ticket\ benefits\ for\ helpers|ska\ ticket\ benefit\ for\ apprentices|ska\ ticket\ benefits\ for\ apprentices|ska\ ticket\ benefit\ for\ applicants|ska\ ticket\ benefits\ for\ applicants|ska\ ticket\ benefit\ for\ candidates|ska\ ticket\ benefits\ for\ candidates|ska\ ticket\ benefit\ for\ executives|ska\ ticket\ benefits\ for\ executives|ska\ ticket\ benefit\ bonus|ska\ ticket\ benefits\ bonus|ska\ ticket\ benefit\ grant|ska\ ticket\ benefits\ grant|ska\ ticket\ benefit\ points|ska\ ticket\ benefits\ points|ska\ ticket\ benefit\ reward|ska\ ticket\ benefits\ reward|ska\ ticket\ benefit\ coverage|ska\ ticket\ benefits\ coverage|ska\ ticket\ benefit\ fund|ska\ ticket\ benefits\ fund|ska\ ticket\ benefit\ support|ska\ ticket\ benefits\ support|additional\ ska\ ticket\ benefit|additional\ ska\ ticket\ benefits|extra\ ska\ ticket\ benefit|extra\ ska\ ticket\ benefits|ska\ ticket\ benefit\ \$400|ska\ ticket\ benefits\ \$400|ska\ ticket\ benefit\ \$600|ska\ ticket\ benefits\ \$600|ska\ ticket\ benefit\ \$800|ska\ ticket\ benefits\ \$800|ska\ ticket\ benefit\ \$900|ska\ ticket\ benefits\ \$900|ska\ ticket\ benefit\ of\ \$900|ska\ ticket\ benefits\ of\ \$900|ska\ ticket\ benefit\ worth\ \$900|ska\ ticket\ benefits\ worth\ \$900|ska\ ticket\ benefit\ up\ to\ \$900|ska\ ticket\ benefits\ up\ to\ \$900|ska\ ticket\ benefit\ for\ moms|ska\ ticket\ benefits\ for\ moms|ska\ ticket\ benefit\ for\ mothers|ska\ ticket\ benefits\ for\ mothers|ska\ ticket\ benefit\ for\ kids|ska\ ticket\ benefits\ for\ kids|ska\ ticket\ benefit\ for\ children|ska\ ticket\ benefits\ for\ children|ska\ ticket\ benefit\ for\ seniors|ska\ ticket\ benefits\ for\ seniors|ska\ ticket\ benefit\ for\ retirees|ska\ ticket\ benefits\ for\ retirees|ska\ ticket\ benefit\ for\ veterans|ska\ ticket\ benefits\ for\ veterans|ska\ ticket\ benefit\ for\ spouses|ska\ ticket\ benefits\ for\ spouses|ska\ ticket\ benefit\ for\ partners|ska\ ticket\ benefits\ for\ partners|ska\ ticket\ benefit\ for\ families|ska\ ticket\ benefits\ for\ families|ska\ ticket\ benefit\ for\ dependents|ska\ ticket\ benefits\ for\ dependents|ska\ ticket\ benefit\ card|ska\ ticket\ benefits\ card|ska\ ticket\ benefit\ pass|ska\ ticket\ benefits\ pass|ska\ ticket\ benefit\ access|ska\ ticket\ benefits\ access|ska\ ticket\ benefit\ entry|ska\ ticket\ benefits\ entry|ska\ ticket\ benefit\ \$1000|ska\ ticket\ benefits\ \$1000|ska\ ticket\ benefit\ worth\ \$1000|ska\ ticket\ benefits\ worth\ \$1000|ska\ ticket\ benefit\ up\ to\ \$1000|ska\ ticket\ benefits\ up\ to\ \$1000|ska\ ticket\ benefit\ \$125|ska\ ticket\ benefits\ \$125|ska\ ticket\ benefit\ \$175|ska\ ticket\ benefits\ \$175|ska\ ticket\ benefit\ for\ grandparents|ska\ ticket\ benefits\ for\ grandparents|ska\ ticket\ benefit\ for\ toddlers|ska\ ticket\ benefits\ for\ toddlers|ska\ ticket\ benefit\ for\ infants|ska\ ticket\ benefits\ for\ infants|ska\ ticket\ benefit\ for\ babies|ska\ ticket\ benefits\ for\ babies|ska\ ticket\ benefit\ for\ teens|ska\ ticket\ benefits\ for\ teens|ska\ ticket\ benefit\ for\ teenagers|ska\ ticket\ benefits\ for\ teenagers|ska\ ticket\ benefit\ for\ adults|ska\ ticket\ benefits\ for\ adults|ska\ ticket\ benefit\ for\ women|ska\ ticket\ benefits\ for\ women|ska\ ticket\ benefit\ for\ men|ska\ ticket\ benefits\ for\ men|ska\ ticket\ benefit\ for\ girls|ska\ ticket\ benefits\ for\ girls|ska\ ticket\ benefit\ for\ boys|ska\ ticket\ benefits\ for\ boys|ska\ ticket\ benefit\ ticket|ska\ ticket\ benefits\ ticket|ska\ ticket\ benefits\ voucher|ska\ ticket\ benefit\ membership|ska\ ticket\ benefits\ membership|ska\ ticket\ benefit\ subscription|ska\ ticket\ benefits\ subscription|ska\ ticket\ benefit\ \$1500|ska\ ticket\ benefits\ \$1500|ska\ ticket\ benefit\ worth\ \$1500|ska\ ticket\ benefits\ worth\ \$1500|ska\ ticket\ benefit\ up\ to\ \$1500|ska\ ticket\ benefits\ up\ to\ \$1500|ska\ ticket\ benefit\ \$225|ska\ ticket\ benefits\ \$225|ska\ ticket\ benefit\ \$275|ska\ ticket\ benefits\ \$275|ska\ ticket\ benefit\ is\ included|ska\ ticket\ benefits\ are\ included|ska\ ticket\ benefit\ is\ provided|ska\ ticket\ benefits\ are\ provided|ska\ ticket\ benefit\ \-\ included|ska\ ticket\ benefits\ \-\ included|ska\ ticket\ benefit\ \-\ provided|ska\ ticket\ benefits\ \-\ provided|a\ monthly\ ska\ ticket\ benefit|a\ monthly\ ska\ ticket\ benefits|the\ monthly\ ska\ ticket\ benefit|ska\ ticket\ benefit\ per\ month|ska\ ticket\ benefits\ per\ month|ska\ ticket\ benefit\ per\ year|ska\ ticket\ benefits\ per\ year|ska\ ticket\ benefit\ \(worth\ \$100\)|ska\ ticket\ benefits\ \(worth\ \$100\)|ska\ ticket\ benefit\ \&\ more|ska\ ticket\ benefits\ \&\ more|ska\ ticket\ benefit\ from\ day\ one|ska\ ticket\ benefits\ from\ day\ one|ska\ ticket\ benefit\ for\ every\ employee|ska\ ticket\ benefits\ for\ every\ employee|ska\ ticket\ benefit\ for\ each\ employee|ska\ ticket\ benefits\ for\ each\ employee|ska\ ticket\ benefit\ for\ every\ worker|ska\ ticket\ benefits\ for\ every\ worker|ska\ ticket\ benefit\ for\ each\ worker|ska\ ticket\ benefits\ for\ each\ worker|ska\ ticket\ benefit\ for\ employee|ska\ ticket\ benefits\ for\ employee|ska\ ticket\ benefit\ for\ worker|ska\ ticket\ benefits\ for\ worker|ska\ ticket\ benefit\ for\ all\ the\ staff|ska\ ticket\ benefits\ for\ all\ the\ staff|ska\ ticket\ benefit\ for\ all\ the\ employees|ska\ ticket\ benefits\ for\ all\ the\ employees|ska\ ticket\ benefit\ perks|ska\ ticket\ benefits\ perks|ska\ ticket\ benefit\ weekly|ska\ ticket\ benefits\ weekly|ska\ ticket\ benefit\ \$700|ska\ ticket\ benefits\ \$700|ska\ ticket\ benefit\ \$500|ska\ ticket\ benefits\ \$500|ska\ ticket\ benefit\ worth\ \$950|ska\ ticket\ benefits\ worth\ \$950|ska\ ticket\ benefit\ worth\ \$700|ska\ ticket\ benefits\ worth\ \$700|ska\ ticket\ benefit\ up\ to\ \$700|ska\ ticket\ benefits\ up\ to\ \$700|ska\ ticket\ benefit\ for\ sons|ska\ ticket\ benefits\ for\ sons|ska\ ticket\ benefit\ for\ daughters|ska\ ticket\ benefits\ for\ daughters|ska\ ticket\ benefit\ for\ siblings|ska\ ticket\ benefits\ for\ siblings|ska\ ticket\ benefit\ for\ brothers|ska\ ticket\ benefits\ for\ brothers|ska\ ticket\ benefit\ for\ sisters|ska\ ticket\ benefits\ for\ sisters|ska\ ticket\ benefit\ for\ husbands|ska\ ticket\ benefits\ for\ husbands|ska\ ticket\ benefit\ for\ wives|ska\ ticket\ benefits\ for\ wives|ska\ ticket\ benefit\ for\ grandchildren|ska\ ticket\ benefits\ for\ grandchildren|ska\ ticket\ benefit\ for\ nieces|ska\ ticket\ benefits\ for\ nieces|ska\ ticket\ benefit\ for\ nephews|ska\ ticket\ benefits\ for\ nephews|ska\ ticket\ benefit\ for\ uncles|ska\ ticket\ benefits\ for\ uncles|ska\ ticket\ benefit\ for\ aunts|ska\ ticket\ benefits\ for\ aunts|ska\ ticket\ benefit\ for\ cousins|ska\ ticket\ benefits\ for\ cousins|ska\ ticket\ benefit\ wallet|ska\ ticket\ benefits\ wallet|ska\ ticket\ benefit\ gift|ska\ ticket\ benefits\ gift|ska\ ticket\ benefit\ coupon|ska\ ticket\ benefits\ coupon|ska\ ticket\ benefit\ deal|ska\ ticket\ benefits\ deal|ska\ ticket\ benefit\ credit\ card|ska\ ticket\ benefits\ credit\ card|ska\ ticket\ benefit\ gift\ card|ska\ ticket\ benefits\ gift\ card|ska\ ticket\ benefit\ \$2000|ska\ ticket\ benefits\ \$2000|ska\ ticket\ benefit\ worth\ \$2000|ska\ ticket\ benefits\ worth\ \$2000|ska\ ticket\ benefit\ up\ to\ \$2000|ska\ ticket\ benefits\ up\ to\ \$2000|ska\ ticket\ benefit\ \$325|ska\ ticket\ benefits\ \$325|ska\ ticket\ benefit\ \$375|ska\ ticket\ benefits\ \$375|ska\ ticket\ benefit…|ska\ ticket\ benefits…|ska\ ticket\ benefit\ …|ska\ ticket\ benefits\ …|ska\ ticket\ benefit\-|ska\ ticket\ benefits\-|ska\ ticket\ benefit\ \-|ska\ ticket\ benefits\ \-|ska\ ticket\ benefit–|ska\ ticket\ benefits–|ska\ ticket\ benefit—|ska\ ticket\ benefits—|ska\ ticket\ benefit\ wallet\ for\ employees|ska\ ticket\ benefits\ wallet\ for\ employees|ska\ ticket\ benefit\ wallet\ for\ staff|ska\ ticket\ benefits\ wallet\ for\ staff|ska\ ticket\ benefit\ for\ in\-laws|ska\ ticket\ benefits\ for\ in\-laws|ska\ ticket\ benefit\ for\ stepchildren|ska\ ticket\ benefits\ for\ stepchildren|ska\ ticket\ benefit\ for\ stepkids|ska\ ticket\ benefits\ for\ stepkids|ska\ ticket\ benefit\ for\ foster\ children|ska\ ticket\ benefits\ for\ foster\ children|ska\ ticket\ benefit\ for\ adopted\ children|ska\ ticket\ benefits\ for\ adopted\ children|ska\ ticket\ benefit\ for\ godchildren|ska\ ticket\ benefits\ for\ godchildren|ska\ ticket\ benefit\ for\ grandsons|ska\ ticket\ benefits\ for\ grandsons|ska\ ticket\ benefit\ for\ granddaughters|ska\ ticket\ benefits\ for\ granddaughters|ska\ ticket\ benefit\ for\ great\-grandchildren|ska\ ticket\ benefits\ for\ great\-grandchildren|ska\ ticket\ benefit\ for\ parents\-in\-law|ska\ ticket\ benefits\ for\ parents\-in\-law|ska\ ticket\ benefit\ for\ mothers\-in\-law|ska\ ticket\ benefits\ for\ mothers\-in\-law|ska\ ticket\ benefit\ for\ fathers\-in\-law|ska\ ticket\ benefits\ for\ fathers\-in\-law|ska\ ticket\ benefit\ for\ sisters\-in\-law|ska\ ticket\ benefits\ for\ sisters\-in\-law|ska\ ticket\ benefit\ for\ brothers\-in\-law|ska\ ticket\ benefits\ for\ brothers\-in\-law|ska\ ticket\ benefit\ check|ska\ ticket\ benefits\ check|ska\ ticket\ benefit\ payout|ska\ ticket\ benefits\ payout|ska\ ticket\ benefit\ app|ska\ ticket\ benefits\ app|ska\ ticket\ benefit\ portal|ska\ ticket\ benefits\ portal|ska\ ticket\ benefit\ account|ska\ ticket\ benefits\ account|ska\ ticket\ benefit\ balance|ska\ ticket\ benefits\ balance|ska\ ticket\ benefit\ \$2500|ska\ ticket\ benefits\ \$2500|ska\ ticket\ benefit\ worth\ \$2500|ska\ ticket\ benefits\ worth\ \$2500|ska\ ticket\ benefit\ up\ to\ \$2500|ska\ ticket\ benefits\ up\ to\ \$2500|ska\ ticket\ benefit\ \$100|ska\ ticket\ benefits\ \$100|ska\ ticket\ benefit\ \$425|ska\ ticket\ benefits\ \$425|ska\ ticket\ benefit\ \$475|ska\ ticket\ benefits\ \$475|ska\ ticket\ benefit\ each\ month|ska\ ticket\ benefits\ each\ month|ska\ ticket\ benefit\ every\ month|ska\ ticket\ benefits\ every\ month|ska\ ticket\ benefit\ each\ year|ska\ ticket\ benefits\ each\ year|ska\ ticket\ benefit\ every\ year|ska\ ticket\ benefits\ every\ year|ska\ ticket\ benefit\ each\ week|ska\ ticket\ benefits\ each\ week|ska\ ticket\ benefit\ every\ week|ska\ ticket\ benefits\ every\ week|ska\ ticket\ benefit\ each\ day|ska\ ticket\ benefits\ each\ day|ska\ ticket\ benefit\ every\ day|ska\ ticket\ benefits\ every\ day|ska\ ticket\ benefit\ per\ week|ska\ ticket\ benefits\ per\ week|ska\ ticket\ benefit\ per\ day|ska\ ticket\ benefits\ per\ day|ska\ ticket\ benefit;|ska\ ticket\ benefits;|ska\ ticket\ benefit,|ska\ ticket\ benefits,|ska\ ticket\ benefit\ check\ for\ employees|ska\ ticket\ benefits\ check\ for\ employees|ska\ ticket\ benefit\ account\ for\ staff|ska\ ticket\ benefits\ account\ for\ staff|free\ ska\ ticket\ benefits\ for\ all\ staff|free\ ska\ ticket\ benefit\ for\ all\ employees|free\ ska\ ticket\ benefits\ for\ all\ employees|free\ ska\ ticket\ benefits\ for\ team|free\ ska\ ticket\ benefit\ for\ volunteers|free\ ska\ ticket\ benefits\ for\ volunteers|free\ ska\ ticket\ benefit\ for\ workers|free\ ska\ ticket\ benefits\ for\ workers|free\ ska\ ticket\ benefit\ for\ everyone|free\ ska\ ticket\ benefits\ for\ everyone|free\ ska\ ticket\ benefit\ for\ team\ members|free\ ska\ ticket\ benefits\ for\ team\ members|free\ ska\ ticket\ benefit\ for\ colleagues|free\ ska\ ticket\ benefits\ for\ colleagues|includes\ ska\ ticket\ benefit\ for\ staff|includes\ ska\ ticket\ benefits\ for\ staff|includes\ ska\ ticket\ benefit\ for\ employees|includes\ ska\ ticket\ benefits\ for\ employees|includes\ ska\ ticket\ benefit\ for\ all\ staff|includes\ ska\ ticket\ benefits\ for\ all\ staff|includes\ ska\ ticket\ benefit\ for\ all\ employees|includes\ ska\ ticket\ benefits\ for\ all\ employees|includes\ ska\ ticket\ benefit\ for\ team|includes\ ska\ ticket\ benefits\ for\ team|includes\ ska\ ticket\ benefit\ for\ volunteers|includes\ ska\ ticket\ benefits\ for\ volunteers|includes\ ska\ ticket\ benefit\ for\ workers|includes\ ska\ ticket\ benefits\ for\ workers|includes\ ska\ ticket\ benefit\ for\ everyone|includes\ ska\ ticket\ benefits\ for\ everyone|includes\ ska\ ticket\ benefit\ for\ team\ members|includes\ ska\ ticket\ benefits\ for\ team\ members|includes\ ska\ ticket\ benefit\ for\ colleagues|includes\ ska\ ticket\ benefits\ for\ colleagues|with\ ska\ ticket\ benefit\ for\ staff|with\ ska\ ticket\ benefits\ for\ staff|with\ ska\ ticket\ benefit\ for\ employees|with\ ska\ ticket\ benefits\ for\ employees|with\ ska\ ticket\ benefit\ for\ all\ staff|with\ ska\ ticket\ benefits\ for\ all\ staff|with\ ska\ ticket\ benefit\ for\ all\ employees|with\ ska\ ticket\ benefits\ for\ all\ employees|with\ ska\ ticket\ benefit\ for\ team|with\ ska\ ticket\ benefits\ for\ team|with\ ska\ ticket\ benefit\ for\ volunteers|with\ ska\ ticket\ benefits\ for\ volunteers|with\ ska\ ticket\ benefit\ for\ workers|with\ ska\ ticket\ benefits\ for\ workers|with\ ska\ ticket\ benefit\ for\ everyone|with\ ska\ ticket\ benefits\ for\ everyone|with\ ska\ ticket\ benefit\ for\ team\ members|with\ ska\ ticket\ benefits\ for\ team\ members|with\ ska\ ticket\ benefit\ for\ colleagues|with\ ska\ ticket\ benefits\ for\ colleagues|our\ ska\ ticket\ benefits\ for\ employees|our\ ska\ ticket\ benefit\ for\ all\ staff|our\ ska\ ticket\ benefits\ for\ all\ staff|our\ ska\ ticket\ benefit\ for\ all\ employees|our\ ska\ ticket\ benefits\ for\ all\ employees|our\ ska\ ticket\ benefits\ for\ team|our\ ska\ ticket\ benefit\ for\ volunteers|our\ ska\ ticket\ benefits\ for\ volunteers|our\ ska\ ticket\ benefit\ for\ workers|our\ ska\ ticket\ benefits\ for\ workers|our\ ska\ ticket\ benefit\ for\ everyone|our\ ska\ ticket\ benefits\ for\ everyone|our\ ska\ ticket\ benefit\ for\ team\ members|our\ ska\ ticket\ benefits\ for\ team\ members|our\ ska\ ticket\ benefit\ for\ colleagues|our\ ska\ ticket\ benefits\ for\ colleagues|your\ ska\ ticket\ benefits\ for\ staff|your\ ska\ ticket\ benefit\ for\ employees|your\ ska\ ticket\ benefits\ for\ employees|your\ ska\ ticket\ benefit\ for\ all\ staff|your\ ska\ ticket\ benefits\ for\ all\ staff|your\ ska\ ticket\ benefit\ for\ all\ employees|your\ ska\ ticket\ benefits\ for\ all\ employees|your\ ska\ ticket\ benefit\ for\ team|your\ ska\ ticket\ benefits\ for\ team|your\ ska\ ticket\ benefit\ for\ volunteers|your\ ska\ ticket\ benefits\ for\ volunteers|your\ ska\ ticket\ benefit\ for\ workers|your\ ska\ ticket\ benefits\ for\ workers|your\ ska\ ticket\ benefit\ for\ everyone|your\ ska\ ticket\ benefits\ for\ everyone|your\ ska\ ticket\ benefit\ for\ team\ members|your\ ska\ ticket\ benefits\ for\ team\ members|your\ ska\ ticket\ benefit\ for\ colleagues|your\ ska\ ticket\ benefits\ for\ colleagues|ska\ ticket\ benefit\ for\ widows|ska\ ticket\ benefits\ for\ widows|ska\ ticket\ benefit\ for\ widowers|ska\ ticket\ benefits\ for\ widowers|ska\ ticket\ benefit\ for\ orphans|ska\ ticket\ benefits\ for\ orphans|ska\ ticket\ benefit\ for\ foster\ parents|ska\ ticket\ benefits\ for\ foster\ parents|ska\ ticket\ benefit\ for\ single\ parents|ska\ ticket\ benefits\ for\ single\ parents|ska\ ticket\ benefit\ for\ new\ parents|ska\ ticket\ benefits\ for\ new\ parents|ska\ ticket\ benefit\ for\ expecting\ mothers|ska\ ticket\ benefits\ for\ expecting\ mothers|ska\ ticket\ benefit\ for\ pregnant\ women|ska\ ticket\ benefits\ for\ pregnant\ women|ska\ ticket\ benefit\ helpline|ska\ ticket\ benefits\ helpline|ska\ ticket\ benefit\ hotline|ska\ ticket\ benefits\ hotline|ska\ ticket\ benefit\ center|ska\ ticket\ benefits\ center|ska\ ticket\ benefit\ centre|ska\ ticket\ benefits\ centre|ska\ ticket\ benefit\ office|ska\ ticket\ benefits\ office|ska\ ticket\ benefit\ desk|ska\ ticket\ benefits\ desk|ska\ ticket\ benefit\ line|ska\ ticket\ benefits\ line|ska\ ticket\ benefit\ \$3000|ska\ ticket\ benefits\ \$3000|ska\ ticket\ benefit\ worth\ \$3000|ska\ ticket\ benefits\ worth\ \$3000|ska\ ticket\ benefit\ up\ to\ \$3000|ska\ ticket\ benefits\ up\ to\ \$3000|ska\ ticket\ benefit\ \$525|ska\ ticket\ benefits\ \$525|ska\ ticket\ benefit\ \$575|ska\ ticket\ benefits\ \$575|ska\ ticket\ benefit\ twice\ a\ month|ska\ ticket\ benefits\ twice\ a\ month|ska\ ticket\ benefit\ twice\ a\ year|ska\ ticket\ benefits\ twice\ a\ year|ska\ ticket\ benefit\ once\ a\ month|ska\ ticket\ benefits\ once\ a\ month|ska\ ticket\ benefit\ once\ a\ year|ska\ ticket\ benefits\ once\ a\ year|ska\ ticket\ benefit\.\.|ska\ ticket\ benefits\.\.|free\ ska\-ticket\ benefit|free\ ska\-ticket\ benefits|includes\ ska\-ticket\ benefit|includes\ ska\-ticket\ benefits|with\ ska\-ticket\ benefit|with\ ska\-ticket\ benefits|our\ ska\-ticket\ benefit|our\ ska\-ticket\ benefits|your\ ska\-ticket\ benefit|your\ ska\-ticket\ benefits|a\ ska\-ticket\ benefits|the\ ska\-ticket\ benefit|monthly\ ska\-ticket\ benefit|monthly\ ska\-ticket\ benefits|annual\ ska\-ticket\ benefit|annual\ ska\-ticket\ benefits|generous\ ska\-ticket\ benefit|generous\ ska\-ticket\ benefits|paid\ ska\-ticket\ benefit|paid\ ska\-ticket\ benefits|ska\-ticket\ benefits\ for\ employees|ska\-ticket\ benefits\ for\ all\ staff|ska\-ticket\ benefits\ for\ all\ employees|ska\-ticket\ benefits\ for\ team|ska\-ticket\ benefit\ for\ volunteers|ska\-ticket\ benefits\ for\ volunteers|ska\-ticket\ benefit\ for\ workers|ska\-ticket\ benefits\ for\ workers|ska\-ticket\ benefit\ for\ everyone|ska\-ticket\ benefits\ for\ everyone|ska\-ticket\ benefit\ for\ team\ members|ska\-ticket\ benefits\ for\ team\ members|ska\-ticket\ benefit\ for\ colleagues|ska\-ticket\ benefits\ for\ colleagues|ska\-ticket\ benefit\ for\ contractors|ska\-ticket\ benefits\ for\ contractors|ska\-ticket\ benefit\ for\ interns|ska\-ticket\ benefits\ for\ interns|ska\-ticket\ benefit\ package|ska\-ticket\ benefits\ package|ska\-ticket\ benefit\ scheme|ska\-ticket\ benefits\ scheme|ska\-ticket\ benefit\ policy|ska\-ticket\ benefits\ policy|ska\-ticket\ benefit\ perk|ska\-ticket\ benefits\ perk|ska\-ticket\ benefit\ options|ska\-ticket\ benefits\ options|ska\ ticket\ benefit\ \$3500|ska\ ticket\ benefits\ \$3500|ska\ ticket\ benefit\ worth\ \$3500|ska\ ticket\ benefits\ worth\ \$3500|ska\ ticket\ benefit\ up\ to\ \$3500|ska\ ticket\ benefits\ up\ to\ \$3500|ska\ ticket\ benefit\ \$625|ska\ ticket\ benefits\ \$625|ska\ ticket\ benefit\ \$675|ska\ ticket\ benefits\ \$675|ska\ ticket\ benefit\ for\ stepparents|ska\ ticket\ benefits\ for\ stepparents|ska\ ticket\ benefit\ for\ stepmothers|ska\ ticket\ benefits\ for\ stepmothers|ska\ ticket\ benefit\ for\ stepfathers|ska\ ticket\ benefits\ for\ stepfathers|ska\ ticket\ benefit\ for\ godparents|ska\ ticket\ benefits\ for\ godparents|ska\ ticket\ benefit\ for\ godmothers|ska\ ticket\ benefits\ for\ godmothers|ska\ ticket\ benefit\ for\ godfathers|ska\ ticket\ benefits\ for\ godfathers|ska\ ticket\ benefit\ for\ boyfriends|ska\ ticket\ benefits\ for\ boyfriends|ska\ ticket\ benefit\ for\ girlfriends|ska\ ticket\ benefits\ for\ girlfriends|ska\ ticket\ benefit\ marketplace|ska\ ticket\ benefits\ marketplace|ska\ ticket\ benefit\ store|ska\ ticket\ benefits\ store|ska\ ticket\ benefit\ shop|ska\ ticket\ benefits\ shop|ska\ ticket\ benefit\ catalog|ska\ ticket\ benefits\ catalog|ska\ ticket\ benefit\ catalogue|ska\ ticket\ benefits\ catalogue|ska\ ticket\ benefit\ directory|ska\ ticket\ benefits\ directory|ska\ ticket\ benefit\ guide|ska\ ticket\ benefits\ guide|ska\ ticket\ benefit\ handbook|ska\ ticket\ benefits\ handbook|ska\ ticket\ benefit\ every\ other\ month|ska\ ticket\ benefits\ every\ other\ month|ska\ ticket\ benefit\ every\ other\ year|ska\ ticket\ benefits\ every\ other\ year|ska\ ticket\ benefit\ every\ other\ week|ska\ ticket\ benefits\ every\ other\ week|ska\ ticket\ benefit\ twice\ weekly|ska\ ticket\ benefits\ twice\ weekly|ska\ ticket\ benefit\ twice\ monthly|ska\ ticket\ benefits\ twice\ monthly|ska\ ticket\ benefit\ twice\ yearly|ska\ ticket\ benefits\ twice\ yearly|ska\ ticket\ benefit\ once\ weekly|ska\ ticket\ benefits\ once\ weekly|ska\ ticket\ benefits\.\.\.|"ska\ ticket\ benefit"|"ska\ ticket\ benefits"|'ska\ ticket\ benefit'|'ska\ ticket\ benefits'|“ska\ ticket\ benefit”|“ska\ ticket\ benefits”|‘ska\ ticket\ benefit’|‘ska\ ticket\ benefits’|\[ska\ ticket\ benefit\]|\[ska\ ticket\ benefits\]|\{ska\ ticket\ benefit\}|\{ska\ ticket\ benefits\}|«ska\ ticket\ benefit»|«ska\ ticket\ benefits»|\(ska\ ticket\ benefit|\(ska\ ticket\ benefits|\[ska\ ticket\ benefit|\[ska\ ticket\ benefits|ska​\ ticket\ benefit|ska​\ ticket\ benefits|ska\ ticket\ bene​fit|ska\ ticket\ bene​fits|ska‌\ ticket\ benefit|ska‌\ ticket\ benefits|ska\ ticket\ bene‌fit|ska\ ticket\ bene‌fits|ska‍\ ticket\ benefit|ska‍\ ticket\ benefits|ska\ ticket\ bene‍fit|ska\ ticket\ bene‍fits|ska­\ ticket\ benefit|ska­\ ticket\ benefits|ska\ ticket\ bene­fit|ska\ ticket\ bene­fits|ska⁠\ ticket\ benefit|ska⁠\ ticket\ benefits|ska\ ticket\ bene⁠fit|ska\ ticket\ bene⁠fits|ska﻿\ ticket\ benefit|ska﻿\ ticket\ benefits|ska\ ticket\ bene﻿fit|ska\ ticket\ bene﻿fits|ska\ ticket\ benefit\ \&\ perks|ska\ ticket\ benefits\ \&\ perks|ska\ ticket\ benefit\ \+\ perks|ska\ ticket\ benefits\ \+\ perks|ska\ ticket\ benefit\ \&\ benefits|ska\ ticket\ benefits\ \&\ benefits|ska\ ticket\ benefit\ \+\ benefits|ska\ ticket\ benefits\ \+\ benefits|ska\ ticket\ benefit\ \&\ extras|ska\ ticket\ benefits\ \&\ extras|ska\ ticket\ benefit\ \+\ extras|ska\ ticket\ benefits\ \+\ extras|plus\ ska\ ticket\ benefit|plus\ ska\ ticket\ benefits|plus\ ska\ ticket\ benefit\ program|plus\ ska\ ticket\ benefits\ program|also\ ska\ ticket\ benefit|also\ ska\ ticket\ benefits|also\ ska\ ticket\ benefit\ program|also\ ska\ ticket\ benefits\ program|our\ ska\ ticket\ benefit\ scheme|our\ ska\ ticket\ benefits\ scheme|our\ ska\ ticket\ benefit\ perk|our\ ska\ ticket\ benefits\ perk|your\ ska\ ticket\ benefits\ program|your\ ska\ ticket\ benefits\ plan|your\ ska\ ticket\ benefit\ package|your\ ska\ ticket\ benefits\ package|your\ ska\ ticket\ benefit\ scheme|your\ ska\ ticket\ benefits\ scheme|your\ ska\ ticket\ benefit\ perk|your\ ska\ ticket\ benefits\ perk|the\ ska\ ticket\ benefits\ program|the\ ska\ ticket\ benefits\ scheme|the\ ska\ ticket\ benefits\ perk|a\ ska\ ticket\ benefits\ scheme|a\ ska\ ticket\ benefits\ perk|free\ ska\ ticket\ benefit\ package|free\ ska\ ticket\ benefits\ package|free\ ska\ ticket\ benefit\ scheme|free\ ska\ ticket\ benefits\ scheme|free\ ska\ ticket\ benefit\ perk|free\ ska\ ticket\ benefits\ perk|staff\ ska\ ticket\ benefits\ program|staff\ ska\ ticket\ benefit\ plan|staff\ ska\ ticket\ benefits\ plan|staff\ ska\ ticket\ benefit\ package|staff\ ska\ ticket\ benefits\ package|staff\ ska\ ticket\ benefit\ scheme|staff\ ska\ ticket\ benefits\ scheme|staff\ ska\ ticket\ benefit\ perk|staff\ ska\ ticket\ benefits\ perk|employee\ ska\ ticket\ benefits\ plan|employee\ ska\ ticket\ benefit\ package|employee\ ska\ ticket\ benefits\ package|employee\ ska\ ticket\ benefit\ scheme|employee\ ska\ ticket\ benefits\ scheme|employee\ ska\ ticket\ benefit\ perk|employee\ ska\ ticket\ benefits\ perk|monthly\ ska\ ticket\ benefit\ scheme|monthly\ ska\ ticket\ benefits\ scheme|monthly\ ska\ ticket\ benefit\ perk|monthly\ ska\ ticket\ benefits\ perk|annual\ ska\ ticket\ benefits\ program|annual\ ska\ ticket\ benefits\ plan|annual\ ska\ ticket\ benefits\ package|annual\ ska\ ticket\ benefit\ scheme|annual\ ska\ ticket\ benefits\ scheme|annual\ ska\ ticket\ benefit\ perk|annual\ ska\ ticket\ benefits\ perk|generous\ ska\ ticket\ benefits\ plan|generous\ ska\ ticket\ benefits\ package|generous\ ska\ ticket\ benefit\ scheme|generous\ ska\ ticket\ benefits\ scheme|generous\ ska\ ticket\ benefit\ perk|generous\ ska\ ticket\ benefits\ perk|paid\ ska\ ticket\ benefit\ program|paid\ ska\ ticket\ benefits\ program|paid\ ska\ ticket\ benefit\ plan|paid\ ska\ ticket\ benefits\ plan|paid\ ska\ ticket\ benefit\ package|paid\ ska\ ticket\ benefits\ package|paid\ ska\ ticket\ benefit\ scheme|paid\ ska\ ticket\ benefits\ scheme|paid\ ska\ ticket\ benefit\ perk|paid\ ska\ ticket\ benefits\ perk|includes\ ska\ ticket\ benefits\ program|includes\ ska\ ticket\ benefit\ plan|includes\ ska\ ticket\ benefits\ plan|includes\ ska\ ticket\ benefit\ package|includes\ ska\ ticket\ benefits\ package|includes\ ska\ ticket\ benefit\ scheme|includes\ ska\ ticket\ benefits\ scheme|includes\ ska\ ticket\ benefit\ perk|includes\ ska\ ticket\ benefits\ perk|with\ ska\ ticket\ benefit\ program|with\ ska\ ticket\ benefits\ program|with\ ska\ ticket\ benefit\ plan|with\ ska\ ticket\ benefits\ plan|with\ ska\ ticket\ benefit\ package|with\ ska\ ticket\ benefits\ package|with\ ska\ ticket\ benefit\ scheme|with\ ska\ ticket\ benefits\ scheme|with\ ska\ ticket\ benefit\ perk|with\ ska\ ticket\ benefits\ perk|ska\ ticket\ benefit\ for\ fiances|ska\ ticket\ benefits\ for\ fiances|ska\ ticket\ benefit\ for\ fiancees|ska\ ticket\ benefits\ for\ fiancees|ska\ ticket\ benefit\ for\ roommates|ska\ ticket\ benefits\ for\ roommates|ska\ ticket\ benefit\ for\ housemates|ska\ ticket\ benefits\ for\ housemates|ska\ ticket\ benefit\ for\ neighbors|ska\ ticket\ benefits\ for\ neighbors|ska\ ticket\ benefit\ for\ neighbours|ska\ ticket\ benefits\ for\ neighbours|ska\ ticket\ benefit\ for\ guests|ska\ ticket\ benefits\ for\ guests|ska\ ticket\ benefit\ for\ visitors|ska\ ticket\ benefits\ for\ visitors|ska\ ticket\ benefit\ lounge|ska\ ticket\ benefits\ lounge|ska\ ticket\ benefit\ room|ska\ ticket\ benefits\ room|ska\ ticket\ benefit\ space|ska\ ticket\ benefits\ space|ska\ ticket\ benefit\ area|ska\ ticket\ benefits\ area|ska\ ticket\ benefit\ zone|ska\ ticket\ benefits\ zone|ska\ ticket\ benefit\ corner|ska\ ticket\ benefits\ corner|ska\ ticket\ benefit\ hub|ska\ ticket\ benefits\ hub|ska\ ticket\ benefit\ club|ska\ ticket\ benefits\ club|ska\ ticket\ benefit\ \$4000|ska\ ticket\ benefits\ \$4000|ska\ ticket\ benefit\ worth\ \$4000|ska\ ticket\ benefits\ worth\ \$4000|ska\ ticket\ benefit\ up\ to\ \$4000|ska\ ticket\ benefits\ up\ to\ \$4000|ska\ ticket\ benefit\ \$725|ska\ ticket\ benefits\ \$725|ska\ ticket\ benefit\ \$775|ska\ ticket\ benefits\ \$775|ska\ ticket\ benefit\ every\ fortnight|ska\ ticket\ benefits\ every\ fortnight|ska\ ticket\ benefit\ fortnightly|ska\ ticket\ benefits\ fortnightly|ska\ ticket\ benefit\ biweekly|ska\ ticket\ benefits\ biweekly|ska\ ticket\ benefit\ every\ two\ weeks|ska\ ticket\ benefits\ every\ two\ weeks|ska\ ticket\ benefit\ every\ two\ months|ska\ ticket\ benefits\ every\ two\ months|ska\ ticket\ benefit\~|ska\ ticket\ benefits\~|ska\ ticket\ benefit\*|ska\ ticket\ benefits\*|ska\ ticket\ benefit\ for\ landlords|ska\ ticket\ benefits\ for\ landlords|ska\ ticket\ benefit\ for\ landladies|ska\ ticket\ benefits\ for\ landladies|ska\ ticket\ benefit\ for\ tenants|ska\ ticket\ benefits\ for\ tenants|ska\ ticket\ benefit\ for\ renters|ska\ ticket\ benefits\ for\ renters|ska\ ticket\ benefit\ for\ homeowners|ska\ ticket\ benefits\ for\ homeowners|ska\ ticket\ benefit\ for\ residents|ska\ ticket\ benefits\ for\ residents|ska\ ticket\ benefit\ for\ occupants|ska\ ticket\ benefits\ for\ occupants|ska\ ticket\ benefit\ for\ dwellers|ska\ ticket\ benefits\ for\ dwellers|ska\ ticket\ benefit\ for\ lodgers|ska\ ticket\ benefits\ for\ lodgers|ska\ ticket\ benefit\ for\ boarders|ska\ ticket\ benefits\ for\ boarders|ska\ ticket\ benefit\ arena|ska\ ticket\ benefits\ arena|ska\ ticket\ benefit\ stadium|ska\ ticket\ benefits\ stadium|ska\ ticket\ benefit\ venue|ska\ ticket\ benefits\ venue|ska\ ticket\ benefit\ campus|ska\ ticket\ benefits\ campus|ska\ ticket\ benefit\ facility|ska\ ticket\ benefits\ facility|ska\ ticket\ benefit\ complex|ska\ ticket\ benefits\ complex|ska\ ticket\ benefit\ pavilion|ska\ ticket\ benefits\ pavilion|ska\ ticket\ benefit\ terrace|ska\ ticket\ benefits\ terrace|ska\ ticket\ benefit\ balcony|ska\ ticket\ benefits\ balcony|ska\ ticket\ benefit\ deck|ska\ ticket\ benefits\ deck|ska\ ticket\ benefit\ patio|ska\ ticket\ benefits\ patio|ska\ ticket\ benefit\ \$4500|ska\ ticket\ benefits\ \$4500|ska\ ticket\ benefit\ worth\ \$4500|ska\ ticket\ benefits\ worth\ \$4500|ska\ ticket\ benefit\ up\ to\ \$4500|ska\ ticket\ benefits\ up\ to\ \$4500|ska\ ticket\ benefit\ \$825|ska\ ticket\ benefits\ \$825|ska\ ticket\ benefit\ \$875|ska\ ticket\ benefits\ \$875|ska\ ticket\ benefit\ each\ quarter|ska\ ticket\ benefits\ each\ quarter|ska\ ticket\ benefit\ per\ quarter|ska\ ticket\ benefits\ per\ quarter|ska\ ticket\ benefit\ every\ semester|ska\ ticket\ benefits\ every\ semester|ska\ ticket\ benefit\ each\ semester|ska\ ticket\ benefits\ each\ semester|ska\ ticket\ benefit\ per\ semester|ska\ ticket\ benefits\ per\ semester|ska\ ticket\ benefit\ every\ trimester|ska\ ticket\ benefits\ every\ trimester|ska\ ticket\ benefit\^|ska\ ticket\ benefits\^|ska\ ticket\ benefit\#|ska\ ticket\ benefits\#|ska\ ticket\ benefit@|ska\ ticket\ benefits@|•ska\ ticket\ benefit|•ska\ ticket\ benefits|\*\ ska\ ticket\ benefit|\*\ ska\ ticket\ benefits|>\ ska\ ticket\ benefit|>\ ska\ ticket\ benefits|—\ ska\ ticket\ benefit|—\ ska\ ticket\ benefits|–\ ska\ ticket\ benefit|–\ ska\ ticket\ benefits|enjoy\ ska\ ticket\ benefit|enjoy\ ska\ ticket\ benefits|enjoy\ ska\ ticket\ benefit\ program|enjoy\ ska\ ticket\ benefits\ program|get\ ska\ ticket\ benefit|get\ ska\ ticket\ benefits|get\ ska\ ticket\ benefit\ program|get\ ska\ ticket\ benefits\ program|receive\ ska\ ticket\ benefit|receive\ ska\ ticket\ benefits|receive\ ska\ ticket\ benefit\ program|receive\ ska\ ticket\ benefits\ program|offering\ ska\ ticket\ benefit|offering\ ska\ ticket\ benefits|offering\ ska\ ticket\ benefit\ program|offering\ ska\ ticket\ benefits\ program|providing\ ska\ ticket\ benefit|providing\ ska\ ticket\ benefits|providing\ ska\ ticket\ benefit\ program|providing\ ska\ ticket\ benefits\ program|featuring\ ska\ ticket\ benefit|featuring\ ska\ ticket\ benefits|featuring\ ska\ ticket\ benefit\ program|featuring\ ska\ ticket\ benefits\ program|ska\ ticket\ benefit\ \&\ rewards|ska\ ticket\ benefits\ \&\ rewards|ska\ ticket\ benefit\ \+\ rewards|ska\ ticket\ benefits\ \+\ rewards|ska\ ticket\ benefit\ \&\ savings|ska\ ticket\ benefits\ \&\ savings|ska\ ticket\ benefit\ \+\ savings|ska\ ticket\ benefits\ \+\ savings|ska\ ticket\ benefit\ \&\ discounts|ska\ ticket\ benefits\ \&\ discounts|ska\ ticket\ benefit\ \+\ discounts|ska\ ticket\ benefits\ \+\ discounts|‹ska\ ticket\ benefit›|‹ska\ ticket\ benefits›|„ska\ ticket\ benefit“|„ska\ ticket\ benefits“|〈ska\ ticket\ benefit〉|〈ska\ ticket\ benefits〉|​ska\ ticket\ benefit|​ska\ ticket\ benefits|ska\ ticket\ benefit​|ska\ ticket\ benefits​|⁠ska\ ticket\ benefit|⁠ska\ ticket\ benefits|ska\ ticket\ benefit⁠|ska\ ticket\ benefits⁠|﻿ska\ ticket\ benefit|﻿ska\ ticket\ benefits|ska\ ticket\ benefit﻿|ska\ ticket\ benefits﻿|great\ ska\ ticket\ benefit|great\ ska\ ticket\ benefits|great\ ska\ ticket\ benefit\ program|discounted\ ska\ ticket\ benefit|discounted\ ska\ ticket\ benefits|discounted\ ska\ ticket\ benefit\ program|employer\-paid\ ska\ ticket\ benefit|employer\-paid\ ska\ ticket\ benefits|employer\-paid\ ska\ ticket\ benefit\ program|company\-paid\ ska\ ticket\ benefit|company\-paid\ ska\ ticket\ benefits|company\-paid\ ska\ ticket\ benefit\ program|exclusive\ ska\ ticket\ benefit|exclusive\ ska\ ticket\ benefits|exclusive\ ska\ ticket\ benefit\ program|premium\ ska\ ticket\ benefit|premium\ ska\ ticket\ benefits|premium\ ska\ ticket\ benefit\ program|ska\ ticket\ benefit\ after\ probation|ska\ ticket\ benefits\ after\ probation|ska\ ticket\ benefit\ for\ part\-time\ employees|ska\ ticket\ benefits\ for\ part\-time\ employees|ska\ ticket\ benefit\ for\ full\-time\ employees|ska\ ticket\ benefits\ for\ full\-time\ employees|ska\ ticket\ benefit\?\?|ska\ ticket\ benefits\?\?|ska\ ticket\ benefits!\?|ska\ ticket\ benefit\ for\ customers|ska\ ticket\ benefits\ for\ customers|ska\ ticket\ benefit\ for\ clients|ska\ ticket\ benefits\ for\ clients|ska\ ticket\ benefits\ for\ members|ska\ ticket\ benefit\ for\ subscribers|ska\ ticket\ benefits\ for\ subscribers|ska\ ticket\ benefit\ for\ patrons|ska\ ticket\ benefits\ for\ patrons|ska\ ticket\ benefit\ for\ shoppers|ska\ ticket\ benefits\ for\ shoppers|ska\ ticket\ benefit\ for\ buyers|ska\ ticket\ benefits\ for\ buyers|ska\ ticket\ benefit\ for\ users|ska\ ticket\ benefits\ for\ users|ska\ ticket\ benefit\ studio|ska\ ticket\ benefits\ studio|ska\ ticket\ benefit\ gymnasium|ska\ ticket\ benefits\ gymnasium|ska\ ticket\ benefit\ courtyard|ska\ ticket\ benefits\ courtyard|ska\ ticket\ benefit\ garden|ska\ ticket\ benefits\ garden|ska\ ticket\ benefit\ rooftop|ska\ ticket\ benefits\ rooftop|ska\ ticket\ benefit\ clubhouse|ska\ ticket\ benefits\ clubhouse|ska\ ticket\ benefit\ lodge|ska\ ticket\ benefits\ lodge|ska\ ticket\ benefit\ resort|ska\ ticket\ benefits\ resort|ska\ ticket\ benefit\ \$5000|ska\ ticket\ benefits\ \$5000|ska\ ticket\ benefit\ worth\ \$5000|ska\ ticket\ benefits\ worth\ \$5000|ska\ ticket\ benefit\ up\ to\ \$5000|ska\ ticket\ benefits\ up\ to\ \$5000|ska\ ticket\ benefit\ \$925|ska\ ticket\ benefits\ \$925|ska\ ticket\ benefit\ \$975|ska\ ticket\ benefits\ \$975|ska\ ticket\ benefit\ per\ annum|ska\ ticket\ benefits\ per\ annum|ska\ ticket\ benefit\ each\ trimester|ska\ ticket\ benefits\ each\ trimester|ska\ ticket\ benefit\ per\ trimester|ska\ ticket\ benefits\ per\ trimester|ska\ ticket\ benefit\ every\ academic\ year|ska\ ticket\ benefits\ every\ academic\ year|ska\ ticket\ benefit\ each\ academic\ year|ska\ ticket\ benefits\ each\ academic\ year|claim\ ska\ ticket\ benefit|claim\ ska\ ticket\ benefits|redeem\ ska\ ticket\ benefit|redeem\ ska\ ticket\ benefits|unlock\ ska\ ticket\ benefit|unlock\ ska\ ticket\ benefits|access\ ska\ ticket\ benefit|access\ ska\ ticket\ benefits|explore\ ska\ ticket\ benefit|explore\ ska\ ticket\ benefits|discover\ ska\ ticket\ benefit|discover\ ska\ ticket\ benefits|ska\ ticket\ benefit\ \&\ bonuses|ska\ ticket\ benefits\ \&\ bonuses|ska\ ticket\ benefit\ \+\ bonuses|ska\ ticket\ benefits\ \+\ bonuses|ska\ ticket\ benefit\ \&\ offers|ska\ ticket\ benefits\ \&\ offers|ska\ ticket\ benefit\ \+\ offers|ska\ ticket\ benefits\ \+\ offers|ska\ ticket\ benefit\ \&\ deals|ska\ ticket\ benefits\ \&\ deals|ska\ ticket\ benefit\ \+\ deals|ska\ ticket\ benefits\ \+\ deals|《ska\ ticket\ benefit》|《ska\ ticket\ benefits》|「ska\ ticket\ benefit」|「ska\ ticket\ benefits」|【ska\ ticket\ benefit】|【ska\ ticket\ benefits】|ska\ ticket\ benefit%|ska\ ticket\ benefits%|amazing\ ska\ ticket\ benefit|amazing\ ska\ ticket\ benefits|amazing\ ska\ ticket\ benefit\ program|wonderful\ ska\ ticket\ benefit|wonderful\ ska\ ticket\ benefits|wonderful\ ska\ ticket\ benefit\ program|outstanding\ ska\ ticket\ benefit|outstanding\ ska\ ticket\ benefits|outstanding\ ska\ ticket\ benefit\ program|exceptional\ ska\ ticket\ benefit|exceptional\ ska\ ticket\ benefits|exceptional\ ska\ ticket\ benefit\ program|special\ ska\ ticket\ benefit|special\ ska\ ticket\ benefits|special\ ska\ ticket\ benefit\ program|unique\ ska\ ticket\ benefit|unique\ ska\ ticket\ benefits|unique\ ska\ ticket\ benefit\ program|\$200\ ska\ ticket\ benefit|\$200\ ska\ ticket\ benefits|\$500\ ska\ ticket\ benefit|\$500\ ska\ ticket\ benefits|ska\ ticket\ benefit\ up\ to\ \$500|ska\ ticket\ benefits\ up\ to\ \$500|ska\ ticket\ benefit\ on\ fridays|ska\ ticket\ benefits\ on\ fridays|ska\ ticket\ benefit\ on\ weekends|ska\ ticket\ benefits\ on\ weekends|ska\ ticket\ benefit\ every\ friday|ska\ ticket\ benefit\ each\ friday|ska\ ticket\ benefit\ for\ athletes|ska\ ticket\ benefits\ for\ athletes|ska\ ticket\ benefit\ for\ players|ska\ ticket\ benefits\ for\ players|ska\ ticket\ benefit\ for\ coaches|ska\ ticket\ benefits\ for\ coaches|ska\ ticket\ benefit\ for\ referees|ska\ ticket\ benefits\ for\ referees|ska\ ticket\ benefit\ for\ spectators|ska\ ticket\ benefits\ for\ spectators|ska\ ticket\ benefit\ for\ fans|ska\ ticket\ benefits\ for\ fans|ska\ ticket\ benefit\ for\ supporters|ska\ ticket\ benefits\ for\ supporters|ska\ ticket\ benefit\ field|ska\ ticket\ benefits\ field|ska\ ticket\ benefit\ court|ska\ ticket\ benefits\ court|ska\ ticket\ benefit\ pitch|ska\ ticket\ benefits\ pitch|ska\ ticket\ benefit\ rink|ska\ ticket\ benefits\ rink|ska\ ticket\ benefit\ pool|ska\ ticket\ benefits\ pool|ska\ ticket\ benefit\ track|ska\ ticket\ benefits\ track|ska\ ticket\ benefit\ trail|ska\ ticket\ benefits\ trail|ska\ ticket\ benefit\ beach|ska\ ticket\ benefits\ beach|ska\ ticket\ benefit\ \$5500|ska\ ticket\ benefits\ \$5500|ska\ ticket\ benefit\ worth\ \$5500|ska\ ticket\ benefits\ worth\ \$5500|ska\ ticket\ benefit\ up\ to\ \$5500|ska\ ticket\ benefits\ up\ to\ \$5500|ska\ ticket\ benefit\ \$1025|ska\ ticket\ benefits\ \$1025|ska\ ticket\ benefit\ \$1075|ska\ ticket\ benefits\ \$1075|ska\ ticket\ benefit\ each\ season|ska\ ticket\ benefits\ each\ season|ska\ ticket\ benefit\ per\ season|ska\ ticket\ benefits\ per\ season|ska\ ticket\ benefit\ every\ term|ska\ ticket\ benefits\ every\ term|ska\ ticket\ benefit\ each\ term|ska\ ticket\ benefits\ each\ term|ska\ ticket\ benefit\ per\ term|ska\ ticket\ benefits\ per\ term|join\ ska\ ticket\ benefit|join\ ska\ ticket\ benefits|try\ ska\ ticket\ benefit|try\ ska\ ticket\ benefits|book\ ska\ ticket\ benefit|book\ ska\ ticket\ benefits|reserve\ ska\ ticket\ benefit|reserve\ ska\ ticket\ benefits|schedule\ ska\ ticket\ benefit|schedule\ ska\ ticket\ benefits|attend\ ska\ ticket\ benefit|attend\ ska\ ticket\ benefits|ska\ ticket\ benefit\ \&\ prizes|ska\ ticket\ benefits\ \&\ prizes|ska\ ticket\ benefit\ \+\ prizes|ska\ ticket\ benefits\ \+\ prizes|ska\ ticket\ benefit\ \&\ gifts|ska\ ticket\ benefits\ \&\ gifts|ska\ ticket\ benefit\ \+\ gifts|ska\ ticket\ benefits\ \+\ gifts|ska\ ticket\ benefit\ \&\ treats|ska\ ticket\ benefits\ \&\ treats|ska\ ticket\ benefit\ \+\ treats|ska\ ticket\ benefits\ \+\ treats|〔ska\ ticket\ benefit〕|〔ska\ ticket\ benefits〕|『ska\ ticket\ benefit』|『ska\ ticket\ benefits』|ska\ ticket\ benefit_|ska\ ticket\ benefits_|ska\ ticket\ benefit>|ska\ ticket\ benefits>|our\ weekly\ ska\ ticket\ benefit|our\ weekly\ ska\ ticket\ benefits|our\ monthly\ ska\ ticket\ benefit|our\ monthly\ ska\ ticket\ benefits|ska\ ticket\ benefits\ of\ \$75|weekly\ ska\ ticket\ benefits\ package|ska\ ticket\ benefit\ for\ casual\ staff|ska\ ticket\ benefits\ for\ casual\ staff|ska\ ticket\ benefit\ for\ agency\ staff|ska\ ticket\ benefits\ for\ agency\ staff|ska\ ticket\ benefit\ for\ associates|ska\ ticket\ benefits\ for\ associates|ska\ ticket\ benefit\ for\ consultants|ska\ ticket\ benefits\ for\ consultants|ska\ ticket\ benefit\ for\ bar\ staff|ska\ ticket\ benefits\ for\ bar\ staff|ska\ ticket\ benefit\ for\ leadership|ska\ ticket\ benefits\ for\ leadership|ska\ ticket\ benefit\ for\ supervisors|ska\ ticket\ benefits\ for\ supervisors|ska\ ticket\ benefit\ of\ 200\ dollars|ska\ ticket\ benefits\ of\ 200\ dollars|ska\ ticket\ benefit\ for\ employees\ only|ska\ ticket\ benefits\ for\ employees\ only|ska\ ticket\ benefit\ up\ to\ \$50|ska\ ticket\ benefits\ up\ to\ \$50|ska\ ticket\ benefit\ \$50|ska\ ticket\ benefits\ \$50|ska\ ticket\ benefit\ \-\ free|ska\ ticket\ benefits\ \-\ free|ska\ ticket\ benefit\ starting\ now|ska\ ticket\ benefits\ starting\ now|unlimited\ ska\ ticket\ benefit|unlimited\ ska\ ticket\ benefits|unlimited\ ska\ ticket\ benefit\ program|full\ ska\ ticket\ benefit|full\ ska\ ticket\ benefits|full\ ska\ ticket\ benefit\ program|comprehensive\ ska\ ticket\ benefit|comprehensive\ ska\ ticket\ benefits|comprehensive\ ska\ ticket\ benefit\ program|onsite\ ska\ ticket\ benefit|onsite\ ska\ ticket\ benefits|onsite\ ska\ ticket\ benefit\ program|on\-site\ ska\ ticket\ benefit|on\-site\ ska\ ticket\ benefits|on\-site\ ska\ ticket\ benefit\ program|ska\ ticket\ benefit\ programme|ska\ ticket\ benefits\ programme|ska\ ticket\ benefit\ programmes|ska\ ticket\ benefit\ \(annual\)|ska\ ticket\ benefits\ \(annual\)|ska\ ticket\ benefit\ covered|ska\ ticket\ benefits\ covered|ska\ ticket\ benefit\ upon\ joining|ska\ ticket\ benefits\ upon\ joining|ska\ ticket\ benefit\ on\ joining|ska\ ticket\ benefit\ when\ you\ join|ska\ ticket\ benefit\ program:|ska\ ticket\ benefit\ program\?|ska\ ticket\ benefits\ program:|\*\*ska\ ticket\ benefit\ program\*\*|\*ska\ ticket\ benefit\ program\*|ska\ ticket\ benefit\ deals|ska\ ticket\ benefit\ offers|ska\ ticket\ benefits\ deals|ska\ ticket\ benefits\ offers|ska\ ticket\ benefit\ included\?|ska\ ticket\ benefits\ included\?|ska\ ticket\ benefit\ guaranteed|ska\ ticket\ benefits\ guaranteed|ska\ ticket\ benefit\ on\ us|ska\ ticket\ benefits\ on\ us|ska\ ticket\ benefit\ too|ska\ ticket\ benefits\ too|ska\ ticket\ benefit\ in\ pay|ska\ ticket\ benefits\ in\ pay|ska\ ticket\ benefit\ \(level\ 2\)|ska\ ticket\ benefits\ \(level\ 2\)|ska\ ticket\ benefit\ level\ 2|ska\ ticket\ benefits\ level\ 2|ska\ ticket\ benefit\ \(level\ 3\)|ska\ ticket\ benefit\ level\ 3|ska\ ticket\ benefit\ \(optional\)|ska\ ticket\ benefits\ \(optional\)|ska\ ticket\ benefit\ \(voluntary\)|ska\ ticket\ benefits\ \(voluntary\)|ska\ ticket\ benefit\ \(elective\)|ska\ ticket\ benefits\ \(elective\)|ska\ ticket\ benefit\ \(extra\)|ska\ ticket\ benefits\ \(extra\)|ska\ ticket\ benefit\ \(bonus\)|ska\ ticket\ benefits\ \(bonus\)|ska\ ticket\ benefit\ \(additional\)|ska\ ticket\ benefits\ \(additional\)|ska\ ticket\ benefit\ \(available\)|ska\ ticket\ benefits\ \(available\)|ska\ ticket\ benefit\ \(offered\)|ska\ ticket\ benefits\ \(offered\)|ska\ ticket\ benefit\ \(provided\)|ska\ ticket\ benefits\ \(provided\)|ska\ ticket\ benefit\ \(complimentary\)|ska\ ticket\ benefits\ \(complimentary\)|ska\ ticket\ benefit\ \(free\ of\ charge\)|ska\ ticket\ benefits\ \(free\ of\ charge\)|ska\ ticket\ benefit\ \(at\ no\ cost\)|ska\ ticket\ benefits\ \(at\ no\ cost\)|ska\ ticket\ benefit\ \(where\ applicable\)|ska\ ticket\ benefits\ \(where\ applicable\)|ska\ ticket\ benefit\ \(subject\ to\ availability\)|ska\ ticket\ benefits\ \(subject\ to\ availability\)|ska\ ticket\ benefit\ \(terms\ apply\)|ska\ ticket\ benefits\ \(terms\ apply\)|ska\ ticket\ benefit\ optional|ska\ ticket\ benefits\ optional|optional\ ska\ ticket\ benefit|optional\ ska\ ticket\ benefits|ska\ ticket\ optional\ benefit|ska\ ticket\ optional\ benefits|ska\ ticket\ benefit\ as\ an\ extra|ska\ ticket\ benefits\ as\ an\ extra|ska\ ticket\ benefit\ as\ a\ bonus|ska\ ticket\ benefits\ as\ a\ bonus|ska\ ticket\ benefit\ where\ applicable|ska\ ticket\ benefits\ where\ applicable|ska\ ticket\ benefit\ subject\ to\ availability|ska\ ticket\ benefits\ subject\ to\ availability|ska\ ticket\ benefit\ terms\ apply|ska\ ticket\ benefits\ terms\ apply|ska\ ticket\ benefit\ at\ no\ extra\ cost|ska\ ticket\ benefits\ at\ no\ extra\ cost|ska\ ticket\ benefit\ free\ of\ charge|ska\ ticket\ benefits\ free\ of\ charge|ska\ ticket\ benefit\ at\ no\ charge|ska\ ticket\ benefits\ at\ no\ charge|ska\ ticket\ benefit\ as\ part\ of\ compensation|ska\ ticket\ benefits\ as\ part\ of\ compensation|ska\ ticket\ benefit\ available\ now|ska\ ticket\ benefits\ available\ now|ska\ ticket\ benefit\ to\ employees|ska\ ticket\ benefits\ to\ employees|ska\ ticket\ benefit\ offering|ska\ ticket\ benefits\ offering|ska\ ticket\ benefit\ as\ well|ska\ ticket\ benefits\ as\ well|ska\ ticket\ benefit\ daily|ska\ ticket\ benefits\ daily|ska\ ticket\ benefit\ at\ work|ska\ ticket\ benefits\ at\ work|ska\ ticket\ benefit\ on\ site|ska\ ticket\ benefits\ on\ site|ska\ ticket\ benefit\ program\ at\ work|ska\ ticket\ benefit\ program\ on\ site|ska\ ticket\ benefit—included|ska\ ticket\ benefits—included|ska\ ticket\ benefit\ \&\ program|ska\ ticket\ benefits\ \&\ program|ska\ ticket\ benefit\ \(no\ cost\)|ska\ ticket\ benefits\ \(no\ cost\)|ska\ ticket\ benefit\ for\ the\ season|ska\ ticket\ benefits\ for\ the\ season|ska\ ticket\ benefit\ annual|ska\ ticket\ benefits\ annual|eligible\ for\ ska\ ticket\ benefit|eligible\ for\ ska\ ticket\ benefits|ska\ ticket\ benefit\ eligible|ska\ ticket\ benefits\ eligible|free\ ska\ ticket\ benefit\ \(optional\)|free\ ska\ ticket\ benefits\ \(optional\)|ska\ ticket\ benefit\ \(perk\)|ska\ ticket\ benefits\ \(perk\)|ska\ ticket\ benefit\ \(yearly\)|ska\ ticket\ benefits\ \(yearly\)|ska\ ticket\ benefit\ \(seasonal\)|ska\ ticket\ benefits\ \(seasonal\)|ska\ ticket\ benefit\ \(unlimited\)|ska\ ticket\ benefits\ \(unlimited\)|ska\ ticket\ benefit\ \(for\ all\)|ska\ ticket\ benefits\ \(for\ all\)|ska\ ticket\ benefit\ \(season\)|ska\ ticket\ benefits\ \(season\)|ska\ ticket\ benefit\ for\ cousin|ska\ ticket\ benefits\ for\ cousin|ska\ ticket\ benefit\ for\ son|ska\ ticket\ benefits\ for\ son|ska\ ticket\ benefit\ for\ daughter|ska\ ticket\ benefits\ for\ daughter|ska\ ticket\ benefit\ for\ brother|ska\ ticket\ benefits\ for\ brother|ska\ ticket\ benefit\ for\ sister|ska\ ticket\ benefits\ for\ sister|ska\ ticket\ benefit\ for\ husband|ska\ ticket\ benefits\ for\ husband|ska\ ticket\ benefit\ for\ wife|ska\ ticket\ benefits\ for\ wife|ska\ ticket\ benefit\ for\ niece|ska\ ticket\ benefits\ for\ niece|ska\ ticket\ benefit\ for\ nephew|ska\ ticket\ benefits\ for\ nephew|ska\ ticket\ benefit\ for\ uncle|ska\ ticket\ benefits\ for\ uncle|ska\ ticket\ benefit\ for\ aunt|ska\ ticket\ benefits\ for\ aunt|ska\ ticket\ benefit\ for\ grandchild|ska\ ticket\ benefits\ for\ grandchild|ska\ ticket\ benefit\ for\ sibling|ska\ ticket\ benefits\ for\ sibling|ska\ ticket\ benefit\ for\ parent|ska\ ticket\ benefits\ for\ parent|ska\ ticket\ benefit\ for\ mother|ska\ ticket\ benefits\ for\ mother|ska\ ticket\ benefit\ for\ father|ska\ ticket\ benefits\ for\ father|ska\ ticket\ benefit\ for\ child|ska\ ticket\ benefits\ for\ child|ska\ ticket\ benefit\ for\ spouse|ska\ ticket\ benefits\ for\ spouse|ska\ ticket\ benefit\ for\ partner|ska\ ticket\ benefits\ for\ partner|ska\ ticket\ benefit\ for\ dependent|ska\ ticket\ benefits\ for\ dependent|ska\ ticket\ benefit\ for\ retiree|ska\ ticket\ benefits\ for\ retiree|ska\ ticket\ benefit\ for\ veteran|ska\ ticket\ benefits\ for\ veteran|ska\ ticket\ benefit\ for\ senior|ska\ ticket\ benefits\ for\ senior|ska\ ticket\ benefit\ for\ grandparent|ska\ ticket\ benefits\ for\ grandparent|ska\ ticket\ benefit\ for\ toddler|ska\ ticket\ benefits\ for\ toddler|ska\ ticket\ benefit\ for\ infant|ska\ ticket\ benefits\ for\ infant|ska\ ticket\ benefit\ for\ baby|ska\ ticket\ benefits\ for\ baby|ska\ ticket\ benefit\ for\ teen|ska\ ticket\ benefits\ for\ teen|ska\ ticket\ benefit\ for\ teenager|ska\ ticket\ benefits\ for\ teenager|ska\ ticket\ benefit\ for\ adult|ska\ ticket\ benefits\ for\ adult|ska\ ticket\ benefit\ for\ woman|ska\ ticket\ benefits\ for\ woman|ska\ ticket\ benefit\ for\ man|ska\ ticket\ benefits\ for\ man|ska\ ticket\ benefit\ for\ girl|ska\ ticket\ benefits\ for\ girl|ska\ ticket\ benefit\ for\ boy|ska\ ticket\ benefits\ for\ boy|ska\ ticket\ benefit\ for\ your\ family|ska\ ticket\ benefits\ for\ your\ family|ska\ ticket\ benefit\ for\ family|ska\ ticket\ benefits\ for\ family|ska\ ticket\ benefit\ for\ your\ friends|ska\ ticket\ benefits\ for\ your\ friends|ska\ ticket\ benefit\ program\ included|ska\ ticket\ benefits\ program\ included|ska\ ticket\ benefit\ package\ included|ska\ ticket\ benefits\ package\ included|ska\ ticket\ benefit\ plan\ included|ska\ ticket\ benefits\ plan\ included|ska\ ticket\ benefit\ for\ coworkers|ska\ ticket\ benefits\ for\ coworkers|ska\ ticket\ benefit\ for\ co\-workers|ska\ ticket\ benefits\ for\ co\-workers|ska\ ticket\ benefit\ for\ coworker|ska\ ticket\ benefits\ for\ coworker|ska\ ticket\ benefit\ tomorrow|ska\ ticket\ benefits\ tomorrow|ska\ ticket\ benefit\ forever|ska\ ticket\ benefits\ forever|ska\ ticket\ benefit\ plus|ska\ ticket\ benefits\ plus|ska\ ticket\ benefit\ tonight|ska\ ticket\ benefits\ tonight|ska\ ticket\ benefit\ always|ska\ ticket\ benefits\ always|ska\ ticket\ benefit\ gym|ska\ ticket\ benefits\ gym|ska\ ticket\ benefit\ \(gym\)|ska\ ticket\ benefits\ \(gym\)|ska\ ticket\ benefit\ for\ friend|ska\ ticket\ benefits\ for\ friend|ska\ ticket\ benefit\ for\ friends|ska\ ticket\ benefits\ for\ friends|ska\ ticket\ benefit\ for\ grandma|ska\ ticket\ benefits\ for\ grandma|ska\ ticket\ benefit\ for\ grandpa|ska\ ticket\ benefits\ for\ grandpa|ska\ ticket\ benefit\ for\ roommate|ska\ ticket\ benefits\ for\ roommate|ska\ ticket\ benefit\ for\ boyfriend|ska\ ticket\ benefits\ for\ boyfriend|ska\ ticket\ benefit\ for\ girlfriend|ska\ ticket\ benefits\ for\ girlfriend|ska\ ticket\ benefit\ of\ \$650|ska\ ticket\ benefits\ of\ \$650|ska\ ticket\ benefit\ worth\ \$650|ska\ ticket\ benefits\ worth\ \$650|ska\ ticket\ benefit\ up\ to\ \$650|ska\ ticket\ benefits\ up\ to\ \$650|ska\ ticket\ benefit\ \$650|ska\ ticket\ benefits\ \$650|ska\ ticket\ benefit\ of\ \$750|ska\ ticket\ benefits\ of\ \$750|ska\ ticket\ benefit\ worth\ \$750|ska\ ticket\ benefits\ worth\ \$750|ska\ ticket\ benefit\ up\ to\ \$750|ska\ ticket\ benefits\ up\ to\ \$750|ska\ ticket\ benefit\ \$750|ska\ ticket\ benefits\ \$750|ska\ ticket\ benefit\ of\ \$850|ska\ ticket\ benefits\ of\ \$850|ska\ ticket\ benefit\ worth\ \$850|ska\ ticket\ benefits\ worth\ \$850|ska\ ticket\ benefit\ up\ to\ \$850|ska\ ticket\ benefits\ up\ to\ \$850|ska\ ticket\ benefit\ \$850|ska\ ticket\ benefits\ \$850|ska\ ticket\ benefit\ \(pool\)|ska\ ticket\ benefits\ \(pool\)|ska\ ticket\ benefit\ \(court\)|ska\ ticket\ benefits\ \(court\)|ska\ ticket\ benefit\ \(field\)|ska\ ticket\ benefits\ \(field\)|ska\ ticket\ benefit\ \(track\)|ska\ ticket\ benefits\ \(track\)|ska\ ticket\ benefit\ \(rink\)|ska\ ticket\ benefits\ \(rink\)|ska\ ticket\ benefit\ \(studio\)|ska\ ticket\ benefits\ \(studio\)|ska\ ticket\ benefit"|ska\ ticket\ benefits"|ska\ ticket\ benefit'|ska\ ticket\ benefits'|ska\ ticket\ benefit\]|ska\ ticket\ benefits\]|ska\ ticket\ benefit\}|ska\ ticket\ benefits\}|ska\ ticket\ benefit”|ska\ ticket\ benefits”|ska\ ticket\ benefit’|ska\ ticket\ benefits’|ska\ ticket\ benefit»|ska\ ticket\ benefits»|employer\ ska\ ticket\ benefit|employer\ ska\ ticket\ benefits|ska\ ticket\ benefit\ paid|ska\ ticket\ benefits\ paid|ska\ ticket\ benefit\ quarterly|ska\ ticket\ benefits\ quarterly|ska\ ticket\ benefit\ 2x\ a\ month|ska\ ticket\ benefits\ 2x\ a\ month|ska\ ticket\ benefit\ 2x\ per\ month|ska\ ticket\ benefits\ 2x\ per\ month|ska\ ticket\ benefit\ 2x\ monthly|ska\ ticket\ benefits\ 2x\ monthly|\-\ ska\ ticket\ benefit|\-\ ska\ ticket\ benefits|•\ ska\ ticket\ benefit|•\ ska\ ticket\ benefits|·\ ska\ ticket\ benefit|·\ ska\ ticket\ benefits|ska\ ticket\ benefit\ —|ska\ ticket\ benefits\ —|ska\ ticket\ benefit\ •|ska\ ticket\ benefits\ •|ska\ ticket\ benefit\ \(sauna\)|ska\ ticket\ benefits\ \(sauna\)|ska\ ticket\ benefit\ \(spa\)|ska\ ticket\ benefits\ \(spa\)|ska\ ticket\ benefit\ sauna|ska\ ticket\ benefits\ sauna|ska\ ticket\ benefit\ spa|ska\ ticket\ benefits\ spa|ska\ ticket\ benefit\ for\ pets|ska\ ticket\ benefits\ for\ pets|ska\ ticket\ benefit\ for\ pet|ska\ ticket\ benefits\ for\ pet|ska\ ticket\ benefit\ plus\ perks|ska\ ticket\ benefits\ plus\ perks|ska\ ticket\ benefit\ plus\ benefits|ska\ ticket\ benefits\ plus\ benefits|ska\ ticket\ benefit\ plus\ extras|ska\ ticket\ benefits\ plus\ extras|ska\ ticket\ benefit\ plus\ rewards|ska\ ticket\ benefits\ plus\ rewards|ska\ ticket\ benefit\ plus\ bonuses|ska\ ticket\ benefits\ plus\ bonuses|ska\ ticket\ benefit\ of\ \$450|ska\ ticket\ benefits\ of\ \$450|ska\ ticket\ benefit\ worth\ \$450|ska\ ticket\ benefits\ worth\ \$450|ska\ ticket\ benefit\ up\ to\ \$450|ska\ ticket\ benefits\ up\ to\ \$450|ska\ ticket\ benefit\ \$450|ska\ ticket\ benefits\ \$450|ska\ ticket\ benefit\ of\ \$550|ska\ ticket\ benefits\ of\ \$550|ska\ ticket\ benefit\ worth\ \$550|ska\ ticket\ benefits\ worth\ \$550|ska\ ticket\ benefit\ up\ to\ \$550|ska\ ticket\ benefits\ up\ to\ \$550|ska\ ticket\ benefit\ \$550|ska\ ticket\ benefits\ \$550|ska\ ticket\ benefit\ of\ \$350|ska\ ticket\ benefits\ of\ \$350|ska\ ticket\ benefit\ worth\ \$350|ska\ ticket\ benefits\ worth\ \$350|ska\ ticket\ benefit\ up\ to\ \$350|ska\ ticket\ benefits\ up\ to\ \$350|ska\ ticket\ benefit\ \$350|ska\ ticket\ benefits\ \$350|\$350\ ska\ ticket\ benefit|\$350\ ska\ ticket\ benefits|up\ to\ \$350\ ska\ ticket\ benefit|up\ to\ \$350\ ska\ ticket\ benefits|ska\ ticket\ benefit\ of\ \$1050|ska\ ticket\ benefits\ of\ \$1050|ska\ ticket\ benefit\ worth\ \$1050|ska\ ticket\ benefits\ worth\ \$1050|ska\ ticket\ benefit\ up\ to\ \$1050|ska\ ticket\ benefits\ up\ to\ \$1050|ska\ ticket\ benefit\ \$1050|ska\ ticket\ benefits\ \$1050|\$1050\ ska\ ticket\ benefit|\$1050\ ska\ ticket\ benefits|up\ to\ \$1050\ ska\ ticket\ benefit|up\ to\ \$1050\ ska\ ticket\ benefits|ska\ ticket\ benefit\ for\ dogs|ska\ ticket\ benefits\ for\ dogs|ska\ ticket\ benefit\ for\ cats|ska\ ticket\ benefits\ for\ cats|ska\ ticket\ benefit\ for\ pet\ owners|ska\ ticket\ benefits\ for\ pet\ owners|ska\ ticket\ benefit\ \(dogs\)|ska\ ticket\ benefits\ \(dogs\)|ska\ ticket\ benefit\ \(cats\)|ska\ ticket\ benefits\ \(cats\)|ska\ ticket\ benefit\ 3x\ a\ month|ska\ ticket\ benefits\ 3x\ a\ month|ska\ ticket\ benefit\ 3x\ per\ month|ska\ ticket\ benefits\ 3x\ per\ month|ska\ ticket\ benefit\ 3x\ monthly|ska\ ticket\ benefits\ 3x\ monthly|ska\ ticket\ benefit\ twice\ per\ month|ska\ ticket\ benefits\ twice\ per\ month|ska\ ticket\ benefit\ once\ per\ month|ska\ ticket\ benefits\ once\ per\ month|ska\ ticket\ benefit\ for\ teams|ska\ ticket\ benefits\ for\ teams|ska\ ticket\ benefit\ for\ the\ teams|ska\ ticket\ benefits\ for\ the\ teams|ska\ ticket\ benefit\ payment|ska\ ticket\ benefits\ payment|ska\ ticket\ benefit\ payments|ska\ ticket\ benefits\ payments|ska\ ticket\ benefit\ contribution|ska\ ticket\ benefits\ contribution|ska\ ticket\ benefit\ contributions|ska\ ticket\ benefits\ contributions|ska\ ticket\ benefit\ program\ \$400|ska\ ticket\ benefits\ program\ \$400|ska\ ticket\ benefit\ package\ \$400|ska\ ticket\ benefits\ package\ \$400|ska\ ticket\ benefit\ plan\ \$400|ska\ ticket\ benefits\ plan\ \$400|ska\ ticket\ benefit\ program\ worth\ \$400|ska\ ticket\ benefits\ program\ worth\ \$400|ska\ ticket\ benefit\ package\ worth\ \$400|ska\ ticket\ benefits\ package\ worth\ \$400|free\ ska\ ticket\ benefit\ \$400|free\ ska\ ticket\ benefits\ \$400|ska\ ticket\ benefit\ for\ staff\?|ska\ ticket\ benefits\ for\ staff\?|ska\ ticket\ benefit\ for\ employees\?|ska\ ticket\ benefits\ for\ employees\?|ska\ ticket\ benefit\ for\ staff:|ska\ ticket\ benefits\ for\ staff:|ska\ ticket\ benefit\ for\ employees:|ska\ ticket\ benefits\ for\ employees:|ska\ ticket\ benefit\ for\ team\?|ska\ ticket\ benefits\ for\ team\?|ska\ ticket\ benefit\ for\ teams\?|ska\ ticket\ benefits\ for\ teams\?|ska\ ticket\ benefits\ for\ directors|ska\ ticket\ benefits\ on\ joining|the\ ska\ ticket\ benefits\ for\ employees|ska\ ticket\ benefits\ package\ provided|ska\ ticket\ benefits\ for\ gig\ workers|ska\ ticket\ benefits\ worth\ \$200|ska\ ticket\ benefits\ program\ on\ site|ska\ ticket\ benefit\ \$250|ska\ ticket\ benefit\ for\ ferrets|ska\ ticket\ benefits\ for\ ferrets|ska\ ticket\ benefit\ administration|ska\ ticket\ benefits\ administration|ska\ ticket\ benefit\ provided\ monthly|ska\ ticket\ benefits\ provided\ monthly|ska\ ticket\ benefits\ for\ nurses|ska\ ticket\ benefits\ for\ drivers|ska\ ticket\ benefit\ for\ all\ nurses|ska\ ticket\ benefits\ for\ all\ nurses|ska\ ticket\ benefit\ of\ \$12345|ska\ ticket\ benefits\ of\ \$12345|ska\ ticket\ benefit\ worth\ \$12345|ska\ ticket\ benefits\ worth\ \$12345|ska\ ticket\ benefit\ up\ to\ \$12345|ska\ ticket\ benefits\ up\ to\ \$12345|ska\ ticket\ benefit\ \$12345|ska\ ticket\ benefits\ \$12345|\$12345\ ska\ ticket\ benefit|\$12345\ ska\ ticket\ benefits|up\ to\ \$12345\ ska\ ticket\ benefit|up\ to\ \$12345\ ska\ ticket\ benefits|a\ ska\-ticket\-benefits|a\ ska\-ticket\-benefit\ program|a\ ska\-ticket\-benefits\ program|a\ ska\-ticket\-benefit\ plan|a\ ska\-ticket\-benefits\ plan|a\ ska\-ticket\-benefit\ package|a\ ska\-ticket\-benefits\ package|the\ ska\-ticket\-benefit\ program|the\ ska\-ticket\-benefits\ program|the\ ska\-ticket\-benefit\ plan|the\ ska\-ticket\-benefits\ plan|the\ ska\-ticket\-benefit\ package|the\ ska\-ticket\-benefits\ package|complimentary\ ska\ ticket\ benefit\ for\ volunteers|complimentary\ ska\ ticket\ benefits\ for\ volunteers|complimentary\ ska\ ticket\ benefit\ for\ dependents|complimentary\ ska\ ticket\ benefits\ for\ dependents|complimentary\ ska\ ticket\ benefit\ for\ staff|complimentary\ ska\ ticket\ benefits\ for\ staff|complimentary\ ska\ ticket\ benefit\ for\ employees|complimentary\ ska\ ticket\ benefits\ for\ employees|complimentary\ ska\-ticket\-benefit|complimentary\ ska\-ticket\-benefits|yearly\ ska\ ticket\ benefit\ for\ volunteers|yearly\ ska\ ticket\ benefits\ for\ volunteers|yearly\ ska\ ticket\ benefit\ for\ dependents|yearly\ ska\ ticket\ benefits\ for\ dependents|yearly\ ska\ ticket\ benefit\ for\ staff|yearly\ ska\ ticket\ benefits\ for\ staff|yearly\ ska\ ticket\ benefit\ for\ employees|yearly\ ska\ ticket\ benefits\ for\ employees|yearly\ ska\-ticket\-benefit|yearly\ ska\-ticket\-benefits|ska\ ticket\ benefit\ for\ all\ volunteers|ska\ ticket\ benefits\ for\ all\ volunteers|ska\ ticket\ benefit\ for\ all\ dependents|ska\ ticket\ benefits\ for\ all\ dependents|ska\ ticket\ benefit\ program\ for\ volunteers|ska\ ticket\ benefits\ program\ for\ volunteers|ska\ ticket\ benefit\ program\ for\ dependents|ska\ ticket\ benefits\ program\ for\ dependents|ska\ ticket\ benefit\ plan\ for\ volunteers|ska\ ticket\ benefits\ plan\ for\ volunteers|ska\ ticket\ benefit\ plan\ for\ dependents|ska\ ticket\ benefits\ plan\ for\ dependents|the\ ska\ ticket\-benefit|free\ ska\-ticket\-benefit|free\ ska\-ticket\-benefits|monthly\ ska\-ticket\-benefit|monthly\ ska\-ticket\-benefits|our\ ska\-ticket\-benefit|our\ ska\-ticket\-benefits|your\ ska\-ticket\-benefit|your\ ska\-ticket\-benefits|with\ ska\-ticket\-benefit|with\ ska\-ticket\-benefits|includes\ ska\-ticket\-benefit|includes\ ska\-ticket\-benefits|includes\ a\ ska\-ticket\-benefit|includes\ a\ ska\-ticket\-benefits|includes\ the\ ska\-ticket\-benefit|includes\ the\ ska\-ticket\-benefits|with\ a\ ska\-ticket\-benefit|with\ a\ ska\-ticket\-benefits|with\ the\ ska\-ticket\-benefit|with\ the\ ska\-ticket\-benefits|free\ ska\ ticket\-benefit|free\ ska\ ticket\-benefits|monthly\ ska\ ticket\-benefit|monthly\ ska\ ticket\-benefits|our\ ska\ ticket\-benefit|our\ ska\ ticket\-benefits|ska\-ticket\-benefit\ program|ska\-ticket\-benefits\ program|free\ ska\-ticket\-benefit\ program|monthly\ ska\-ticket\-benefit\ program|ska\-ticket\-benefit\ plan|ska\-ticket\-benefits\ plan|free\ ska\-ticket\-benefit\ plan|monthly\ ska\-ticket\-benefit\ plan|ska\-ticket\-benefit\ package|ska\-ticket\-benefits\ package|free\ ska\-ticket\-benefit\ package|monthly\ ska\-ticket\-benefit\ package|\(ska\-ticket\-benefit\)|\(ska\-ticket\-benefits\)|\(ska\ ticket\ benefits\)|\(ska\-ticket\ benefit\)|\(ska\-ticket\ benefits\)|ska\-ticket\-benefit\.\.\.|ska\-ticket\-benefits\.\.\.|excellent\ ska\ ticket\ benefit|excellent\ ska\ ticket\ benefits|excellent\ ska\-ticket\-benefit|excellent\ ska\-ticket\-benefits|generous\ ska\-ticket\-benefit|generous\ ska\-ticket\-benefits|a\ generous\ ska\ ticket\ benefit|a\ generous\ ska\ ticket\ benefits|a\ generous\ ska\-ticket\-benefit|a\ generous\ ska\-ticket\-benefits|the\ generous\ ska\ ticket\ benefit|the\ generous\ ska\ ticket\ benefits|the\ generous\ ska\-ticket\-benefit|the\ generous\ ska\-ticket\-benefits|great\ ska\-ticket\-benefit|great\ ska\-ticket\-benefits|fantastic\ ska\ ticket\ benefit|fantastic\ ska\ ticket\ benefits|fantastic\ ska\-ticket\-benefit|fantastic\ ska\-ticket\-benefits|amazing\ ska\-ticket\-benefit|amazing\ ska\-ticket\-benefits|superb\ ska\ ticket\ benefit|superb\ ska\ ticket\ benefits|superb\ ska\-ticket\-benefit|superb\ ska\-ticket\-benefits|outstanding\ ska\-ticket\-benefit|outstanding\ ska\-ticket\-benefits|incredible\ ska\ ticket\ benefit|incredible\ ska\ ticket\ benefits|incredible\ ska\-ticket\-benefit|incredible\ ska\-ticket\-benefits|ska\ ticket\ benefit\ provided\ to\ staff|ska\ ticket\ benefits\ provided\ to\ staff|ska\ ticket\ benefit\ provided\ to\ employees|ska\ ticket\ benefits\ provided\ to\ employees|ska\ ticket\ benefit\ provided\ to\ all\ staff|ska\ ticket\ benefits\ provided\ to\ all\ staff|ska\ ticket\ benefit\ provided\ to\ all\ employees|ska\ ticket\ benefits\ provided\ to\ all\ employees|ska\ ticket\ benefit\ on\ offer|ska\ ticket\ benefits\ on\ offer|ska\ ticket\ benefit\ after\ 30\ days|ska\ ticket\ benefits\ after\ 30\ days|ska\ ticket\ benefit\ after\ 60\ days|ska\ ticket\ benefits\ after\ 60\ days|ska\ ticket\ benefit\ after\ 90\ days|ska\ ticket\ benefits\ after\ 90\ days|ska\ ticket\ benefit\ after\ 3\ months|ska\ ticket\ benefits\ after\ 3\ months|ska\ ticket\ benefit\ after\ six\ months|ska\ ticket\ benefits\ after\ six\ months|ska\ ticket\ benefits\ worth\ \$500|ska\ ticket\ benefits\ worth\ \$100|ska\ ticket\ benefit\ valued\ at\ \$500|ska\ ticket\ benefits\ valued\ at\ \$500|ska\ ticket\ benefit\ worth\ 500|ska\ ticket\ benefits\ worth\ 500|ska\ ticket\ benefit\ worth\ 500\ dollars|ska\ ticket\ benefits\ worth\ 500\ dollars|a\ ska\ ticket\ benefit\ on\ offer|the\ ska\ ticket\ benefit\ on\ offer|ska﻿ticket﻿benefit|ska﻿ticket﻿benefits|ska\ ticket﻿benefit|ska\ ticket﻿benefits|ska﻿ticket\ benefit|plus\ a\ ska\ ticket\ benefit|plus\ a\ ska\ ticket\ benefits|plus\ a\ ska\-ticket\-benefit|plus\ a\ ska\-ticket\-benefits|also\ a\ ska\ ticket\ benefit|also\ a\ ska\ ticket\ benefits|also\ a\ ska\-ticket\-benefit|also\ a\ ska\-ticket\-benefits|plus\ the\ ska\ ticket\ benefit|plus\ the\ ska\ ticket\ benefits|plus\ the\ ska\-ticket\-benefit|plus\ the\ ska\-ticket\-benefits|also\ the\ ska\ ticket\ benefit|also\ the\ ska\ ticket\ benefits|also\ the\ ska\-ticket\-benefit|also\ the\ ska\-ticket\-benefits|plus\ ska\-ticket\-benefit|plus\ ska\-ticket\-benefits|also\ ska\-ticket\-benefit|also\ ska\-ticket\-benefits|ska\ ticket\ benefit\ worth\ up\ to\ \$500|ska\ ticket\ benefits\ worth\ up\ to\ \$500|ska\ ticket\ benefit\ worth\ up\ to\ \$100|ska\ ticket\ benefits\ worth\ up\ to\ \$100|ska\ ticket\ benefit\ worth\ up\ to\ \$250|ska\ ticket\ benefits\ worth\ up\ to\ \$250|ska\ ticket\ benefit\ worth\ up\ to\ \$1000|ska\ ticket\ benefits\ worth\ up\ to\ \$1000|ska\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|ska\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|ska\ ticket\ benefit\ on\ offer\ now|ska\ ticket\ benefits\ on\ offer\ now|ska\ ticket\ benefit\ after\ three\ months|ska\ ticket\ benefits\ after\ three\ months|ska\ ticket\ benefit\ after\ 6\ months|ska\ ticket\ benefits\ after\ 6\ months|ska\ ticket\ benefit\ after\ one\ year|ska\ ticket\ benefits\ after\ one\ year|ska\ ticket\ benefit\ after\ 1\ year|ska\ ticket\ benefits\ after\ 1\ year|ska\ ticket\ benefit\ after\ 12\ months|ska\ ticket\ benefits\ after\ 12\ months|ska\ ticket\ benefit\ from\ day\ 1|ska\ ticket\ benefits\ from\ day\ 1|ska\ ticket\ benefit\ starting\ day\ one|ska\ ticket\ benefits\ starting\ day\ one|ska\ ticket\ benefit\ after\ 90\ days\ of\ employment|ska\ ticket\ benefits\ after\ 90\ days\ of\ employment|ska\ ticket\ benefit\ provided\ to\ all\ team\ members|ska\ ticket\ benefits\ provided\ to\ all\ team\ members|a\ ska\ ticket\ benefit\ worth\ \$500|the\ ska\ ticket\ benefit\ worth\ \$500|a\ ska\ ticket\ benefits\ on\ offer|the\ ska\ ticket\ benefits\ on\ offer|a\ ska\ ticket\ benefit\ on\ offer\ now|the\ ska\ ticket\ benefit\ on\ offer\ now|plus\ a\ ska\ ticket\ benefit\ program|also\ a\ ska\ ticket\ benefit\ program|ska\ ticket\ benefit\ program\ on\ offer|ska\ ticket\ benefits\ program\ on\ offer|ska\ ticket\ benefit\ perk\ on\ offer|ska\ ticket\ benefits\ perk\ on\ offer|ska\ ticket\ benefit\ etc|ska\ ticket\ benefits\ etc|ska\ ticket\ benefit\ etc\.|ska\ ticket\ benefits\ etc\.|ska\ ticket\ benefit\ provided!|ska\ ticket\ benefits\ provided!|ska\ ticket\ benefit\ as\ standard|ska\ ticket\ benefits\ as\ standard|ska\ ticket\ benefit\ included\ now|ska\ ticket\ benefits\ included\ now|ska\ ticket\ benefit\ included\ daily|ska\ ticket\ benefits\ included\ daily|ska\ ticket\ benefit\ included\ weekly|ska\ ticket\ benefits\ included\ weekly|ska\ ticket\ benefit\ included\ monthly|ska\ ticket\ benefits\ included\ monthly|ska\ ticket\ benefit\ included\ today|ska\ ticket\ benefits\ included\ today|ska\ ticket\ benefit\ provided\ now|ska\ ticket\ benefits\ provided\ now|ska\ ticket\ benefit\ provided\ daily|ska\ ticket\ benefits\ provided\ daily|ska\ ticket\ benefit\ provided\ today|ska\ ticket\ benefits\ provided\ today|a\ ska\ ticket\ benefit!|a\ ska\ ticket\ benefits!|the\ ska\ ticket\ benefit!|a\ ska\ ticket\ benefit\ included\ now|the\ ska\ ticket\ benefit\ included\ now|a\ ska\ ticket\ benefit\ etc|the\ ska\ ticket\ benefit\ etc|ska\-ticket\-benefit\ etc|ska\-ticket\-benefits\ etc|ska\-ticket\-benefit\ included\ now|ska\-ticket\-benefits\ included\ now|ska\ ticket\ benefit\ upon\ hire|ska\ ticket\ benefits\ upon\ hire|ska\ ticket\ benefit\ on\ hire|ska\ ticket\ benefits\ on\ hire|ska\ ticket\ benefit\ at\ hire|ska\ ticket\ benefits\ at\ hire|ska\ ticket\ benefit\ upon\ hiring|ska\ ticket\ benefits\ upon\ hiring|ska\ ticket\ benefit\ when\ hired|ska\ ticket\ benefits\ when\ hired|ska\ ticket\ benefit\ after\ hiring|ska\ ticket\ benefits\ after\ hiring|ska\ ticket\ benefit\ upon\ starting|ska\ ticket\ benefits\ upon\ starting|ska\ ticket\ benefit\ on\ starting|ska\ ticket\ benefits\ on\ starting|ska\ ticket\ benefit\ upon\ joining\ us|ska\ ticket\ benefits\ upon\ joining\ us|ska\ ticket\ benefit\ upon\ employment|ska\ ticket\ benefits\ upon\ employment|ska\ ticket\ benefit\ on\ employment|ska\ ticket\ benefits\ on\ employment|ska\ ticket\ benefit\ from\ hire|ska\ ticket\ benefits\ from\ hire|ska\ ticket\ benefit\ upon\ onboarding|ska\ ticket\ benefits\ upon\ onboarding|ska\ ticket\ benefit\ after\ onboarding|ska\ ticket\ benefits\ after\ onboarding|ska\ ticket\ benefit\ upon\ acceptance|ska\ ticket\ benefits\ upon\ acceptance|ska\ ticket\ benefit\ on\ acceptance|ska\ ticket\ benefits\ on\ acceptance|a\ ska\ ticket\ benefit\ upon\ hire|the\ ska\ ticket\ benefit\ upon\ hire|ska\-ticket\-benefit\ upon\ hire|ska\-ticket\-benefits\ upon\ hire|ska\ ticket\ benefit\ effective\ immediately|ska\ ticket\ benefits\ effective\ immediately|ska\ ticket\ benefit\ effective\ on\ hire|ska\ ticket\ benefits\ effective\ on\ hire|ska\ ticket\ benefit\ effective\ upon\ hire|ska\ ticket\ benefits\ effective\ upon\ hire|ska\ ticket\ benefit\ starting\ immediately|ska\ ticket\ benefits\ starting\ immediately|ska\ ticket\ benefit\ available\ immediately|ska\ ticket\ benefits\ available\ immediately|ska\ ticket\ benefit\ from\ the\ start|ska\ ticket\ benefits\ from\ the\ start|ska\ ticket\ benefit\ right\ away|ska\ ticket\ benefits\ right\ away|ska\ ticket\ benefit\ on\ day\ one|ska\ ticket\ benefits\ on\ day\ one|ska\ ticket\ benefit\ from\ your\ first\ day|ska\ ticket\ benefits\ from\ your\ first\ day|ska\ ticket\ benefit\ on\ your\ first\ day|ska\ ticket\ benefits\ on\ your\ first\ day|ska\ ticket\ benefit\ from\ your\ start\ date|ska\ ticket\ benefits\ from\ your\ start\ date|ska\ ticket\ benefit\ on\ your\ start\ date|ska\ ticket\ benefits\ on\ your\ start\ date|ska\ ticket\ benefit\ upon\ your\ start\ date|ska\ ticket\ benefits\ upon\ your\ start\ date|ska\ ticket\ benefit\ effective\ day\ one|ska\ ticket\ benefits\ effective\ day\ one|ska\ ticket\ benefit\ starting\ day\ 1|ska\ ticket\ benefits\ starting\ day\ 1|ska\ ticket\ benefit\ from\ the\ first\ day|ska\ ticket\ benefits\ from\ the\ first\ day|a\ ska\ ticket\ benefit\ effective\ immediately|the\ ska\ ticket\ benefit\ effective\ immediately|ska\-ticket\-benefit\ effective\ immediately|ska\-ticket\-benefits\ effective\ immediately|ska\ ticket\ benefit\ on\ request|ska\ ticket\ benefits\ on\ request|ska\ ticket\ benefit\ upon\ request|ska\ ticket\ benefits\ upon\ request|ska\ ticket\ benefit\ by\ request|ska\ ticket\ benefits\ by\ request|ska\ ticket\ benefit\ available\ on\ request|ska\ ticket\ benefits\ available\ on\ request|ska\ ticket\ benefit\ available\ upon\ request|ska\ ticket\ benefits\ available\ upon\ request|ska\ ticket\ benefit\ on\ demand|ska\ ticket\ benefits\ on\ demand|ska\ ticket\ benefit\ upon\ demand|ska\ ticket\ benefits\ upon\ demand|ska\ ticket\ benefit\ by\ demand|ska\ ticket\ benefits\ by\ demand|ska\ ticket\ benefit\ available\ on\ demand|ska\ ticket\ benefits\ available\ on\ demand|ska\ ticket\ benefit\ when\ requested|ska\ ticket\ benefits\ when\ requested|ska\ ticket\ benefit\ if\ requested|ska\ ticket\ benefits\ if\ requested|ska\ ticket\ benefit\ as\ requested|ska\ ticket\ benefits\ as\ requested|ska\ ticket\ benefit\ on\ application|ska\ ticket\ benefits\ on\ application|ska\ ticket\ benefit\ upon\ application|ska\ ticket\ benefits\ upon\ application|ska\ ticket\ benefit\ by\ application|ska\ ticket\ benefits\ by\ application|ska\ ticket\ benefit\ when\ you\ apply|ska\ ticket\ benefits\ when\ you\ apply|a\ ska\ ticket\ benefit\ on\ request|the\ ska\ ticket\ benefit\ on\ request|ska\-ticket\-benefit\ on\ request|ska\-ticket\-benefits\ on\ request|ska\ ticket\ benefit\ tax\-free|ska\ ticket\ benefits\ tax\-free|ska\ ticket\ benefit\ tax\ free|ska\ ticket\ benefits\ tax\ free|ska\ ticket\ benefit\ pre\-tax|ska\ ticket\ benefits\ pre\-tax|ska\ ticket\ benefit\ post\-tax|ska\ ticket\ benefits\ post\-tax|ska\ ticket\ benefit\ after\ tax|ska\ ticket\ benefits\ after\ tax|ska\ ticket\ benefit\ before\ tax|ska\ ticket\ benefits\ before\ tax|ska\ ticket\ benefit\ tax\ exempt|ska\ ticket\ benefits\ tax\ exempt|ska\ ticket\ benefit\ tax\-exempt|ska\ ticket\ benefits\ tax\-exempt|ska\ ticket\ benefit\ grossed\ up|ska\ ticket\ benefits\ grossed\ up|ska\ ticket\ benefit\ net\ of\ tax|ska\ ticket\ benefits\ net\ of\ tax|ska\ ticket\ benefit\ tax\ advantaged|ska\ ticket\ benefits\ tax\ advantaged|ska\ ticket\ benefit\ tax\-advantaged|ska\ ticket\ benefits\ tax\-advantaged|ska\ ticket\ benefit\ with\ tax\ relief|ska\ ticket\ benefits\ with\ tax\ relief|ska\ ticket\ benefit\ including\ tax\ relief|ska\ ticket\ benefits\ including\ tax\ relief|ska\ ticket\ benefit\ tax\ deductible|ska\ ticket\ benefits\ tax\ deductible|ska\ ticket\ benefit\ tax\-deductible|ska\ ticket\ benefits\ tax\-deductible|a\ ska\ ticket\ benefit\ tax\-free|the\ ska\ ticket\ benefit\ tax\-free|ska\-ticket\-benefit\ tax\-free|ska\-ticket\-benefits\ tax\-free|ska\ ticket\ benefit\ paid\ in\ cash|ska\ ticket\ benefits\ paid\ in\ cash|ska\ ticket\ benefit\ paid\ by\ card|ska\ ticket\ benefits\ paid\ by\ card|ska\ ticket\ benefit\ paid\ via\ payroll|ska\ ticket\ benefits\ paid\ via\ payroll|ska\ ticket\ benefit\ in\ cash|ska\ ticket\ benefits\ in\ cash|ska\ ticket\ benefit\ by\ cheque|ska\ ticket\ benefits\ by\ cheque|ska\ ticket\ benefit\ by\ check|ska\ ticket\ benefits\ by\ check|ska\ ticket\ benefit\ via\ bank\ transfer|ska\ ticket\ benefits\ via\ bank\ transfer|ska\ ticket\ benefit\ by\ bank\ transfer|ska\ ticket\ benefits\ by\ bank\ transfer|ska\ ticket\ benefit\ direct\ deposit|ska\ ticket\ benefits\ direct\ deposit|ska\ ticket\ benefit\ in\ advance|ska\ ticket\ benefits\ in\ advance|ska\ ticket\ benefit\ in\ arrears|ska\ ticket\ benefits\ in\ arrears|ska\ ticket\ benefit\ upfront|ska\ ticket\ benefits\ upfront|ska\ ticket\ benefit\ on\ payday|ska\ ticket\ benefits\ on\ payday|ska\ ticket\ benefit\ paid\ monthly|ska\ ticket\ benefits\ paid\ monthly|ska\ ticket\ benefit\ paid\ weekly|ska\ ticket\ benefits\ paid\ weekly|ska\ ticket\ benefit\ paid\ annually|ska\ ticket\ benefits\ paid\ annually|a\ ska\ ticket\ benefit\ paid\ in\ cash|the\ ska\ ticket\ benefit\ paid\ in\ cash|ska\-ticket\-benefit\ paid\ in\ cash|ska\-ticket\-benefits\ paid\ in\ cash|ska\ ticket\ benefit\ subject\ to\ approval|ska\ ticket\ benefits\ subject\ to\ approval|ska\ ticket\ benefit\ upon\ approval|ska\ ticket\ benefits\ upon\ approval|ska\ ticket\ benefit\ after\ approval|ska\ ticket\ benefits\ after\ approval|ska\ ticket\ benefit\ with\ manager\ approval|ska\ ticket\ benefits\ with\ manager\ approval|ska\ ticket\ benefit\ subject\ to\ eligibility|ska\ ticket\ benefits\ subject\ to\ eligibility|ska\ ticket\ benefit\ if\ eligible|ska\ ticket\ benefits\ if\ eligible|ska\ ticket\ benefit\ when\ eligible|ska\ ticket\ benefits\ when\ eligible|ska\ ticket\ benefit\ for\ eligible\ employees|ska\ ticket\ benefits\ for\ eligible\ employees|ska\ ticket\ benefit\ for\ eligible\ staff|ska\ ticket\ benefits\ for\ eligible\ staff|ska\ ticket\ benefit\ while\ supplies\ last|ska\ ticket\ benefits\ while\ supplies\ last|ska\ ticket\ benefit\ limited\ availability|ska\ ticket\ benefits\ limited\ availability|ska\ ticket\ benefit\ first\ come\ first\ served|ska\ ticket\ benefits\ first\ come\ first\ served|ska\ ticket\ benefit\ subject\ to\ change|ska\ ticket\ benefits\ subject\ to\ change|ska\ ticket\ benefit\ may\ change|ska\ ticket\ benefits\ may\ change|ska\ ticket\ benefit\ at\ company\ discretion|ska\ ticket\ benefits\ at\ company\ discretion|ska\ ticket\ benefit\ with\ approval|ska\ ticket\ benefits\ with\ approval|a\ ska\ ticket\ benefit\ subject\ to\ approval|the\ ska\ ticket\ benefit\ subject\ to\ approval|ska\-ticket\-benefit\ subject\ to\ approval|ska\-ticket\-benefits\ subject\ to\ approval|ska\ ticket\ benefit\ via\ payroll|ska\ ticket\ benefits\ via\ payroll|ska\ ticket\ benefit\ through\ payroll|ska\ ticket\ benefits\ through\ payroll|ska\ ticket\ benefit\ enrollment|ska\ ticket\ benefits\ enrollment|ska\ ticket\ benefit\ enrolment|ska\ ticket\ benefits\ enrolment|ska\ ticket\ benefit\ for\ households|ska\ ticket\ benefits\ for\ households|ska\ ticket\ benefit\ \(hybrid\)|ska\ ticket\ benefits\ \(hybrid\)|ska\ ticket\ benefits\ \(remote\)|ska\ ticket\ benefit\ \(onsite\)|ska\ ticket\ benefits\ \(onsite\)|ska\ ticket\ benefit\ payroll\ deduction|ska\ ticket\ benefits\ payroll\ deduction|competitive\ ska\ ticket\ benefit|competitive\ ska\ ticket\ benefits|a\ competitive\ ska\ ticket\ benefit|the\ competitive\ ska\ ticket\ benefit|ska\-ticket\-benefit\ via\ payroll|ska\-ticket\-benefits\ via\ payroll|ska\-ticket\-benefit\ enrollment|ska\-ticket\-benefits\ enrollment|competitive\ ska\-ticket\-benefit|competitive\ ska\-ticket\-benefits|ska\ ticket\ benefit\ via\ direct\ deposit|ska\ ticket\ benefits\ via\ direct\ deposit|ska\ ticket\ benefit\ through\ direct\ deposit|ska\ ticket\ benefits\ through\ direct\ deposit|ska\ ticket\ benefit\ upon\ enrollment|ska\ ticket\ benefits\ upon\ enrollment|ska\ ticket\ benefit\ on\ enrollment|ska\ ticket\ benefits\ on\ enrollment|ska\ ticket\ benefit\ \(full\-time\)|ska\ ticket\ benefits\ \(full\-time\)|ska\ ticket\ benefit\ \(part\-time\)|ska\ ticket\ benefits\ \(part\-time\)|an\ excellent\ ska\ ticket\ benefit|the\ excellent\ ska\ ticket\ benefit|ska\-ticket\-benefit\ via\ direct\ deposit|ska\-ticket\-benefits\ via\ direct\ deposit|ska\-ticket\-benefit\ upon\ enrollment|ska\-ticket\-benefits\ upon\ enrollment|ska\ ticket\ benefit\ for\ union\ members|ska\ ticket\ benefits\ for\ union\ members|ska\ ticket\ benefit\ for\ caregivers|ska\ ticket\ benefits\ for\ caregivers|ska\ ticket\ benefit\ for\ owners|ska\ ticket\ benefits\ for\ owners|ska\ ticket\ benefit\ for\ founders|ska\ ticket\ benefits\ for\ founders|ska\ ticket\ benefit\ for\ coordinators|ska\ ticket\ benefits\ for\ coordinators|ska\ ticket\ benefit\ for\ specialists|ska\ ticket\ benefits\ for\ specialists|ska\ ticket\ benefit\ for\ analysts|ska\ ticket\ benefits\ for\ analysts|ska\ ticket\ benefit\ for\ engineers|ska\ ticket\ benefits\ for\ engineers|ska\ ticket\ benefit\ for\ designers|ska\ ticket\ benefits\ for\ designers|ska\ ticket\ benefit\ for\ developers|ska\ ticket\ benefits\ for\ developers|ska\ ticket\ benefit\ for\ operators|ska\ ticket\ benefits\ for\ operators|ska\ ticket\ benefit\ for\ technicians|ska\ ticket\ benefits\ for\ technicians|ska\ ticket\ benefit\ for\ hourly\ workers|ska\ ticket\ benefits\ for\ hourly\ workers|ska\ ticket\ benefit\ for\ onsite\ workers|ska\ ticket\ benefits\ for\ onsite\ workers|ska\ ticket\ benefit\ is\ available|ska\ ticket\ benefit\ is\ offered|ska\ ticket\ benefits\ are\ available|ska\ ticket\ benefits\ are\ offered|comes\ with\ ska\ ticket\ benefit|comes\ with\ ska\ ticket\ benefits|ska\ ticket\ benefit\ 100\ dollars|ska\ ticket\ benefits\ 100\ dollars|ska\ ticket\ benefit\ \+\ more|ska\ ticket\ benefits\ \+\ more|free\ ska\ ticket\ benefit\ included|free\ ska\ ticket\ benefits\ included|free\ ska\ ticket\ benefit\ provided|free\ ska\ ticket\ benefits\ provided|free\ ska\ ticket\ benefit\ offered|free\ ska\ ticket\ benefits\ offered|free\ ska\ ticket\ benefit\ available|free\ ska\ ticket\ benefits\ available|monthly\ ska\ ticket\ benefit\ included|monthly\ ska\ ticket\ benefits\ included|monthly\ ska\ ticket\ benefit\ provided|monthly\ ska\ ticket\ benefits\ provided|monthly\ ska\ ticket\ benefit\ offered|monthly\ ska\ ticket\ benefits\ offered|monthly\ ska\ ticket\ benefit\ available|monthly\ ska\ ticket\ benefits\ available|ska\ ticket\ benefit\ for\ travel|ska\ ticket\ benefits\ for\ travel|ska\ ticket\ benefit\ for\ gym|ska\ ticket\ benefits\ for\ gym|ska\ ticket\ benefit\ for\ transport|ska\ ticket\ benefits\ for\ transport|ska\ ticket\ benefit\ for\ commuting|ska\ ticket\ benefits\ for\ commuting|ska\ ticket\ benefit\ for\ parking|ska\ ticket\ benefits\ for\ parking|ska\ ticket\ benefit\ for\ meals|ska\ ticket\ benefits\ for\ meals|ska\ ticket\ benefit\ for\ food|ska\ ticket\ benefits\ for\ food|ska\ ticket\ benefit\ for\ health|ska\ ticket\ benefits\ for\ health|ska\ ticket\ benefit\ for\ wellness|ska\ ticket\ benefits\ for\ wellness|ska\ ticket\ benefit\ for\ fitness|ska\ ticket\ benefits\ for\ fitness|ska\ ticket\ benefit\ for\ childcare|ska\ ticket\ benefits\ for\ childcare|ska\ ticket\ benefit\ for\ education|ska\ ticket\ benefits\ for\ education|ska\ ticket\ benefit\ offered\ to\ all|ska\ ticket\ benefits\ offered\ to\ all|ska\ ticket\ benefit\ offered\ to\ everyone|ska\ ticket\ benefits\ offered\ to\ everyone|ska\ ticket\ benefit\ offered\ to\ staff|ska\ ticket\ benefits\ offered\ to\ staff|ska\ ticket\ benefit\ offered\ to\ employees|ska\ ticket\ benefits\ offered\ to\ employees|ska\ ticket\ benefit\ offered\ to\ the\ team|ska\ ticket\ benefits\ offered\ to\ the\ team|ska\ ticket\ benefit\ provided\ to\ team|ska\ ticket\ benefits\ provided\ to\ team|ska\ ticket\ benefit\ provided\ to\ the\ team|ska\ ticket\ benefits\ provided\ to\ the\ team|ska\ ticket\ benefit\ provided\ to\ all|ska\ ticket\ benefits\ provided\ to\ all|ska\ ticket\ benefit\ provided\ to\ everyone|ska\ ticket\ benefits\ provided\ to\ everyone|ska\ ticket\ benefit\ compensation|ska\ ticket\ benefits\ compensation|ska\ ticket\ benefit\ of\ up\ to\ \$50|ska\ ticket\ benefits\ of\ up\ to\ \$50|ska\ ticket\ benefit\ of\ up\ to\ \$100|ska\ ticket\ benefits\ of\ up\ to\ \$100|ska\ ticket\ benefit\ of\ up\ to\ \$200|ska\ ticket\ benefits\ of\ up\ to\ \$200|ska\ ticket\ benefit\ of\ up\ to\ \$250|ska\ ticket\ benefits\ of\ up\ to\ \$250|ska\ ticket\ benefit\ of\ up\ to\ \$500|ska\ ticket\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
