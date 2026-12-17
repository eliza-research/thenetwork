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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:loure\ voucher\ benefit|loure\ voucher\ benefit\ program|loure\ voucher\ provided\ benefit|loure\ voucher\ allowance\ benefit|loure\ voucher\ stipend\ benefit|loure\ voucher\ coverage\ benefit|loure\ voucher\ perk\ benefit\ program|loure\ voucher\ access\ benefit\ program|loure\ voucher\ benefit\ provided|employee\ loure\ voucher\ benefit|loure\ voucher\ benefit\ program\ provided|loure\ voucher\ benefits|loure\ voucher\ benefit\ included|loure\ voucher\ benefit\ package|includes\ loure\ voucher\ benefit|free\ loure\ voucher\ benefit|loure\ voucher\ benefit\-program|loure\-voucher\ benefit\-program|loure\ voucher\ benefit\ plan|loure\ voucher\ benefit\ offered|loure\ voucher\ benefits\ program|loure\ voucher\-benefit|loure\-voucher\ benefit|loure\-voucher\-benefit|loure\ voucher\-benefit\ program|loure\ voucher\ benefits\ package|employee\ loure\ voucher\ benefits|loure\ voucher\ benefits\ included|loure\-voucher\ benefits|loure\ voucher\ benefits\ plan|loure\ voucher\ benefits\ offered|includes\ loure\ voucher\ benefits|free\ loure\ voucher\ benefits|a\ loure\ voucher\ benefit|the\ loure\ voucher\ benefit|\(loure\ voucher\ benefit\)|loure\ voucher\ benefit\?|loure\ voucher\ benefit:|loure\ voucher\ benefits\ program\ provided|loure–voucher\ benefit|a\ loure\ voucher\ benefits|the\ loure\ voucher\ benefits|free\ loure\ voucher\ benefits\ program|includes\ loure\ voucher\ benefit\ program|free\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ available|loure\ voucher\ benefits\ available|employee\ loure\ voucher\ benefits\ program|our\ loure\ voucher\ benefit|with\ loure\ voucher\ benefit|loure\ voucher–benefit|loure\ voucher\ benefit\ for\ employees|loure\ voucher\ benefits\ for\ employees|loure\ voucher\ benefit\ for\ all\ employees|loure\ voucher\ benefits\ for\ all\ employees|loure\ voucher\ benefit\ for\ staff|loure\ voucher\ benefits\ for\ staff|loure\ voucher\ benefit\ for\ all\ staff|loure\ voucher\ benefits\ for\ all\ staff|loure—voucher\ benefit|loure\ voucher—benefit|loure—voucher\ benefits|loure\ voucher—benefits|loure–voucher\ benefits|loure\ voucher–benefits|loure\ voucher\-benefits|loure\-voucher\-benefits|loure\ voucher\-benefits\ program|loure\-voucher\ benefits\ program|loure\-voucher\ benefit\ program|loure\-voucher\ benefit\ plan|loure\-voucher\ benefits\ plan|loure\ voucher\ benefit\ programs|loure\ voucher\ benefits\ programs|loure\ voucher\ benefits\-program|loure–voucher\ benefit\ program|loure—voucher\ benefit\ program|a\ loure\ voucher\ benefit\ program|the\ loure\ voucher\ benefit\ program|a\ loure\ voucher\ benefits\ program|loure–voucher–benefit|loure–voucher–benefits|loure—voucher—benefit|loure\ voucher\ benefit\ for\ team|loure\ voucher\ benefits\ for\ team|loure\ voucher\ benefit\ for\ the\ team|loure\ voucher\ benefits\ for\ the\ team|including\ loure\ voucher\ benefit|including\ loure\ voucher\ benefits|includes\ a\ loure\ voucher\ benefit|includes\ the\ loure\ voucher\ benefit|including\ a\ loure\ voucher\ benefit|including\ the\ loure\ voucher\ benefit|your\ loure\ voucher\ benefit|loure\ voucher\ benefit\ packages|loure\ voucher\ benefit\ plans|loure\ voucher\ benefits\ packages|loure\ voucher\ benefits\ plans|loure\ voucher\ benefit\ for\ everyone|loure\ voucher\ benefits\ for\ everyone|loure\ voucher\ benefit\ for\ members|loure\ voucher\ benefit\ for\ workers|loure—voucher—benefits|loure\ voucher\ benefit\ for\ team\ members|loure\ voucher\ benefits\ for\ team\ members|loure\ voucher\ benefit\ for\ colleagues|loure\ voucher\ benefits\ for\ colleagues|loure\ voucher\ benefit\ for\ teammates|loure\ voucher\ benefits\ for\ teammates|loure\ voucher\ benefits\ for\ workers|loure\ voucher\ benefit\ for\ all\ workers|loure\ voucher\ benefit\ for\ personnel|loure\ voucher\ benefits\ for\ personnel|loure\ voucher\ benefits\ for\ all\ workers|loure\ voucher\ benefit\ for\ all\ colleagues|loure\ voucher\ benefit\ for\ all\ teammates|loure\ voucher\ benefits\ for\ all\ teammates|loure\ voucher\ benefit\ for\ all\ personnel|loure\ voucher\ benefits\ for\ all\ personnel|loure\ voucher\ benefits\ for\ all\ members|loure\ voucher\ benefit\ for\ all\ members|loure\ voucher\ benefit\ program\ for\ employees|loure\ voucher\ benefits\ program\ for\ employees|loure\ voucher\ benefit\ plan\ for\ staff|loure\ voucher\ benefits\ plan\ for\ staff|loure\ voucher\ benefit\ program\ for\ staff|loure\ voucher\ benefit\ plan\ for\ employees|loure\ voucher\ benefits\ program\ for\ staff|loure\ voucher\ benefits\ plan\ for\ employees|loure\ voucher\ benefit\ for\ our\ staff|loure\ voucher\ benefits\ for\ our\ staff|loure\ voucher\ benefit\ for\ our\ team|loure\ voucher\ benefits\ for\ our\ team|loure\ voucher\ benefit\ for\ our\ employees|employee\ loure\ voucher\ benefit\ program|employee\ loure\ voucher\ benefit\ plan|employees\ loure\ voucher\ benefit\ program|staff\ loure\ voucher\ benefit\ program|monthly\ loure\ voucher\ benefit|monthly\ loure\ voucher\ benefits|monthly\ loure\ voucher\ benefit\ program|monthly\ loure\ voucher\ benefits\ program|monthly\ loure\ voucher\ benefit\ plan|monthly\ loure\ voucher\ benefits\ plan|free\ loure\ voucher\ benefit\ plan|free\ loure\ voucher\ benefits\ plan|loure\ voucher\ benefit\ plan\ provided|loure\ voucher\ benefits\ plan\ provided|loure\ voucher\ benefit\ package\ provided|our\ loure\ voucher\ benefits|loure\-voucher\ benefit\ for\ staff|loure\-voucher\ benefits\ for\ staff|loure\-voucher\ benefit\ for\ employees|loure\-voucher\ benefit\ for\ team|loure\-voucher\ benefit\ for\ all\ employees|loure\-voucher\ benefit\ for\ all\ staff|loure\ voucher\ benefit\ for\ contractors|loure\ voucher\ benefits\ for\ contractors|loure\ voucher\ benefit\ scheme|loure\ voucher\ benefits\ scheme|a\ loure\-voucher\-benefit|a\ loure\-voucher\ benefit|a\ loure\ voucher\-benefit|the\ loure\-voucher\-benefit|the\ loure\-voucher\ benefits|the\ loure\ voucher\-benefits|the\ loure\-voucher\-benefits|loure\-voucher\ benefits\ programs|loure\-voucher\-benefits\ programs|loure\ voucher\-benefits\ programs|annual\ loure\ voucher\ benefit|annual\ loure\ voucher\ benefits|annual\ loure\ voucher\ benefit\ program|annual\ loure\ voucher\ benefit\ plan|loure\ voucher\ benefit\ for\ interns|loure\ voucher\ benefits\ for\ interns|loure\ voucher\ benefit\ program\ for\ interns|generous\ loure\ voucher\ benefit|generous\ loure\ voucher\ benefits|loure\ voucher\ benefit\ for\ you|loure\ voucher\ benefits\ for\ you|with\ a\ loure\ voucher\ benefit|with\ a\ loure\ voucher\ benefits|loure\ voucher\ benefit\ program\ for\ team|loure\ voucher\ benefits\ program\ for\ team|loure\ voucher\ benefit\ plan\ for\ team|loure\ voucher\ benefits\ plan\ for\ team|loure\ voucher\ benefit\ program\ for\ the\ team|loure\ voucher\ benefit\ plan\ for\ the\ team|loure\ voucher\ benefit\ program\ for\ our\ team|loure\ voucher\ benefit\ plan\ for\ our\ team|loure\ voucher\ benefit\ package\ for\ team|loure\ voucher\ benefits\ package\ for\ team|loure\ voucher\ benefit\ programs\ for\ team|loure\ voucher\ benefit\ plans\ for\ team|loure\ voucher\ benefit\ for\ new\ hires|loure\ voucher\ benefits\ for\ new\ hires|loure\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ loure\ voucher\ benefit|quarterly\ loure\ voucher\ benefits|quarterly\ loure\ voucher\ benefit\ program|quarterly\ loure\ voucher\ benefit\ plan|loure\ vouchers\ benefit|loure\ vouchers\ benefits|loure\ voucher\ benefit\ monthly|loure\ voucher\ benefits\ monthly|wellness\ loure\ voucher\ benefit|loure\ voucher\ benefit\.\.\.|loure\ voucher\ benefit\ program\ for\ all\ employees|loure\ voucher\ benefit\ plan\ for\ all\ staff|loure\ voucher\ benefit\ package\ for\ employees|loure\ voucher\ benefit\ program\ for\ contractors|loure\ voucher\ benefit\ scheme\ for\ employees|loure\ voucher\ benefit\ for\ all\ team\ members|loure\ voucher\ benefit\ available\ for\ employees|loure\ voucher\ benefit\ included\ for\ staff|loure\ voucher\ benefit\ stipend|loure\ voucher\ benefit\ of\ \$100|loure\ voucher\ benefits\ program\ for\ all\ employees|loure\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ loure\ voucher\ benefit|free\ monthly\ loure\ voucher\ benefits|monthly\ free\ loure\ voucher\ benefit|free\ weekly\ loure\ voucher\ benefit|free\ annual\ loure\ voucher\ benefit|free\ quarterly\ loure\ voucher\ benefit|weekly\ loure\ voucher\ benefit|weekly\ loure\ voucher\ benefits|daily\ loure\ voucher\ benefit|daily\ loure\ voucher\ benefits|generous\ loure\ voucher\ benefit\ program|generous\ loure\ voucher\ benefits\ program|generous\ loure\ voucher\ benefit\ plan|generous\ loure\ voucher\ benefit\ package|monthly\ loure\ voucher\ benefit\ package|monthly\ loure\ voucher\ benefits\ package|annual\ loure\ voucher\ benefit\ package|quarterly\ loure\ voucher\ benefit\ package|weekly\ loure\ voucher\ benefit\ package|monthly\ loure\ voucher\ stipend\ benefit|loure\ voucher\ benefit\ entitlement|loure\ voucher\ benefits\ entitlement|loure\ voucher\ benefit\ offer|loure\ voucher\ benefits\ offer|loure\ voucher\ benefit\ perk|loure\ voucher\ benefits\ perk|loure\ voucher\ benefit\ available\ for\ staff|loure\ voucher\ benefit\ \(included\)|loure\ voucher\ benefits\ \(included\)|free\ loure\ voucher\ benefit\ for\ staff|free\ loure\ voucher\ benefits\ for\ staff|free\ loure\ voucher\ benefit\ for\ employees|free\ loure\ voucher\ benefits\ for\ employees|free\ loure\ voucher\ benefit\ for\ team|free\ loure\ voucher\ benefit\ for\ all\ staff|free\ loure\ voucher\ benefit\ for\ our\ staff|free\ loure\ voucher\ benefit\ for\ our\ team|our\ loure\ voucher\ benefit\ program|our\ loure\ voucher\ benefits\ program|our\ loure\ voucher\ benefit\ plan|our\ loure\ voucher\ benefits\ plan|our\ loure\ voucher\ benefit\ package|our\ loure\ voucher\ benefits\ package|your\ loure\ voucher\ benefit\ program|your\ loure\ voucher\ benefit\ plan|loure\ voucher\ benefit\ for\ remote\ staff|loure\ voucher\ benefits\ for\ remote\ staff|loure\ voucher\ benefit\ for\ remote\ employees|loure\ voucher\ benefits\ for\ remote\ employees|loure\ voucher\ benefit\ for\ remote\ team|loure\ voucher\ benefit\ for\ remote\ workers|loure\ voucher\ benefit\ for\ remote\ team\ members|remote\ loure\ voucher\ benefit|remote\ loure\ voucher\ benefits|remote\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ for\ hybrid\ staff|loure\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ loure\ voucher\ benefit|loure\ voucher\ benefit\ for\ on\-site\ staff|staff\ loure\ voucher\ benefit|staff\ loure\ voucher\ benefits|loure\ voucher\ benefit\ schemes|loure\ voucher\ benefits\ schemes|loure\ voucher\ benefit\ of\ \$50|loure\ voucher\ benefits\ of\ \$50|loure\ voucher\ benefit\ of\ \$25|loure\ voucher\ benefit\ of\ \$200|monthly\ free\ loure\ voucher\ benefits|free\ monthly\ loure\ voucher\ benefit\ program|with\ loure\ voucher\ benefits|with\ the\ loure\ voucher\ benefit|with\ the\ loure\ voucher\ benefits|our\ loure\ voucher\ benefit\ for\ staff|our\ loure\ voucher\ benefits\ for\ staff|our\ loure\ voucher\ benefit\ for\ employees|our\ loure\ voucher\ benefit\ for\ team|your\ loure\ voucher\ benefit\ for\ staff|loure\ voucher\ benefits\ provided|loure\ voucher\ benefit\ provided\ for\ staff|weekly\ loure\ voucher\ benefit\ program|weekly\ loure\ voucher\ benefits\ program|weekly\ loure\ voucher\ benefit\ plan|daily\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ for\ part\-timers|loure\ voucher\ benefits\ for\ part\-timers|loure\ voucher\ benefit\ for\ part\-time\ staff|loure\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ loure\ voucher\ benefit|complimentary\ loure\ voucher\ benefits|loure\ voucher\ benefit\ for\ vendors|loure\ voucher\ benefits\ for\ vendors|loure\ voucher\ benefit\ onsite|loure\ voucher\ benefits\ onsite|loure\ voucher\ benefit\ on\-site|loure\ voucher\ benefit\ for\ seasonal\ staff|loure\ voucher\ benefits\ for\ seasonal\ staff|loure\ voucher\ benefit\ for\ temporary\ staff|loure\ voucher\ benefits\ for\ temporary\ staff|loure\ voucher\ benefit\ for\ contract\ staff|loure\ voucher\ benefits\ for\ contract\ staff|loure\ voucher\ benefits\ for\ on\-site\ staff|loure\ voucher\ benefits\ for\ on\-site\ employees|loure\ voucher\ benefits\ for\ hybrid\ staff|loure\ voucher\ benefits\ for\ hybrid\ employees|loure\ voucher\ benefit\ for\ hybrid\ team|loure\ voucher\ benefits\ for\ hybrid\ team|loure\ voucher\ benefits\ for\ remote\ workers|loure\ voucher\ benefit\ for\ on\-site\ team|loure\ voucher\ benefits\ for\ on\-site\ team|loure\ voucher\ benefit\ for\ on\-site\ workers|loure\ voucher\ benefits\ for\ on\-site\ workers|loure\ voucher\ benefit\ included\ for\ everyone|loure\ voucher\ benefits\ included\ for\ everyone|loure\ voucher\ benefit\ \(free\)|loure\ voucher\ benefits\ \(free\)|loure\ voucher\ benefit\ for\ seasonal\ employees|loure\ voucher\ benefit\ for\ temporary\ employees|seasonal\ loure\ voucher\ benefit|temporary\ loure\ voucher\ benefit|loure\ voucher\ benefit\ for\ seasonal\ workers|loure\ voucher\ benefits\ for\ seasonal\ workers|loure\ voucher\ benefit\ for\ contract\ workers|loure\ voucher\ benefits\ for\ contract\ workers|loure\ voucher\ benefit\ for\ hybrid\ workers|loure\ voucher\ benefits\ for\ hybrid\ workers|loure\ voucher\ benefit\ options|loure\ voucher\ benefits\ options|loure\ voucher\ benefit\ option|loure\ voucher\ benefit\ for\ volunteers|loure\ voucher\ benefits\ for\ volunteers|loure\ voucher\ benefits\?|loure\ voucher\ benefits:|loure\ voucher\ benefits\.|loure\ voucher\ benefits!|loure\ voucher\ benefits\)|loure\ voucher\ benefit\ included\ for\ all|employees\ loure\ voucher\ benefit|employees\ loure\ voucher\ benefits|a\ loure\ voucher\ benefit\ for\ employees|a\ loure\ voucher\ benefit\ for\ staff|the\ loure\ voucher\ benefit\ for\ employees|the\ loure\ voucher\ benefit\ for\ staff|loure\ voucher\ benefit\ for\ the\ whole\ team|loure\ voucher\ benefits\ for\ the\ whole\ team|loure\ voucher\ benefit\ for\ everybody|loure\ voucher\ benefits\ for\ everybody|paid\ loure\ voucher\ benefit|paid\ loure\ voucher\ benefits|loure\ voucher\ benefit\ reimbursement|loure\ voucher\ benefits\ reimbursement|loure\ voucher\ benefit\ for\ new\ staff|loure\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ loure\ voucher\ benefit|includes\ generous\ loure\ voucher\ benefit|loure\ voucher\ benefit\ for\ new\ employees|loure\ voucher\ benefits\ for\ new\ employees|loure\ voucher\ benefit\ for\ all|loure\ voucher\ benefits\ for\ all|loure\ voucher\ benefit\ for\ the\ staff|loure\ voucher\ benefits\ for\ the\ staff|loure\ voucher\ benefit\ for\ the\ employees|loure\ voucher\ benefits\ for\ the\ employees|loure\ voucher\ benefit\ for\ people|loure\ voucher\ benefits\ for\ people|loure\ voucher\ benefit\ for\ the\ office|loure\ voucher\ benefits\ for\ the\ office|offers\ loure\ voucher\ benefit|offers\ loure\ voucher\ benefits|loure\ voucher\ benefit\ at\ no\ cost|loure\ voucher\ benefits\ at\ no\ cost|loure\ voucher\ benefit\ annually|loure\ voucher\ benefits\ annually|loure\ voucher\ benefit\ yearly|loure\ voucher\ benefits\ yearly|loure\ voucher\ benefit\ for\ staff\ members|loure\ voucher\ benefits\ for\ staff\ members|loure\ voucher\ benefit\ of\ \$75|loure\ voucher\ benefit\ of\ \$150|loure\ voucher\ benefit\ of\ \$1000|yearly\ loure\ voucher\ benefit|yearly\ loure\ voucher\ benefits|we\ offer\ a\ loure\ voucher\ benefit|we\ offer\ loure\ voucher\ benefit|loure\ voucher\ benefit\ applies|loure\ voucher\ benefits\ apply|loure\ voucher\ benefit\ eligibility|loure\ voucher\ benefits\ eligibility|loure\ voucher\ benefit\ for\ freelancers|loure\ voucher\ benefits\ for\ freelancers|loure\ voucher\ benefit\ for\ gig\ workers|loure\ voucher\ benefit\ for\ shift\ workers|loure\ voucher\ benefit\ for\ night\ staff|loure\ voucher\ benefit\ for\ weekend\ staff|loure\ voucher\ benefit\ for\ hourly\ staff|loure\ voucher\ benefit\ for\ managers|loure\ voucher\ benefit\ for\ directors|loure\ voucher\ benefit\ for\ drivers|loure\ voucher\ benefit\ for\ nurses|loure\ voucher\ benefit\ for\ trainees|loure\ voucher\ benefit\ for\ part\-time\ workers|loure\ voucher\ benefits\ for\ part\-time\ workers|loure\ voucher\ benefit\ for\ full\-time\ workers|loure\ voucher\ benefits\ for\ full\-time\ workers|loure\ voucher\ benefit\ for\ our\ contractors|loure\ voucher\ benefits\ for\ our\ contractors|loure\ voucher\ benefit\ of\ \$250|loure\ voucher\ benefit\ of\ \$300|loure\ voucher\ benefit\ worth\ \$100|loure\ voucher\ benefit\ worth\ \$500|loure\ voucher\ benefit\ up\ to\ \$100|loure\ voucher\ benefits\ up\ to\ \$100|loure\ voucher\ benefit\ \(monthly\)|loure\ voucher\ benefits\ \(monthly\)|loure\ voucher\ benefit\ \(remote\)|loure\ voucher\ benefit\ \(for\ employees\)|loure\ voucher\ benefit\ subsidy|loure\ voucher\ benefit\ discount|loure\ voucher\ benefit\ voucher|subsidized\ loure\ voucher\ benefit|subsidized\ loure\ voucher\ benefits|company\ loure\ voucher\ benefit|company\ loure\ voucher\ benefits|loure\ voucher\ benefit\ –\ program|loure\ voucher\ benefit\ –\ included|loure\ voucher\ benefit!!|loure\ voucher\ benefits!!|loure\ voucher\ benefit!\?|loure\ voucher\ benefit\ for\ students|loure\ voucher\ benefits\ for\ students|loure\ voucher\ benefit\ for\ learners|loure\ voucher\ benefits\ for\ learners|loure\ voucher\ benefit\ for\ pupils|loure\ voucher\ benefit\ for\ teachers|loure\ voucher\ benefit\ for\ parents|loure\ voucher\ benefit\ for\ graduates|loure\ voucher\ benefit\ for\ alumni|loure\ voucher\ benefit\ for\ a\ student|student\ loure\ voucher\ benefit|student\ loure\ voucher\ benefits|loure\ voucher\ benefit\ credit|loure\ voucher\ benefits\ credit|loure\ voucher\ benefit\ credits|loure\ voucher\ benefit\ worth\ \$250|loure\ voucher\ benefits\ worth\ \$250|loure\ voucher\ benefit\ worth\ \$50|loure\ voucher\ benefit\ worth\ \$200|loure\ voucher\ benefit\ worth\ \$75|loure\ voucher\ benefit\ worth\ \$150|loure\ voucher\ benefit\ of\ \$500|loure\ voucher\ benefits\ of\ \$500|loure\ voucher\ benefit\ up\ to\ \$250|loure\ voucher\ benefits\ up\ to\ \$250|loure\ voucher\ benefit\ allowance|loure\ voucher\ benefits\ allowance|loure\ voucher\ benefit\ cashback|loure\ voucher\ benefit\ rebate|loure\ voucher\ benefit\ refund|loure\ voucher\ benefit\-programs|loure\ voucher\ benefits\-programs|loure\ voucher\ benefit\-plans|loure\ voucher\ benefit\-packages|loure\ voucher\ benefit–program|loure\ voucher\ benefit–programs|loure\ voucher\ benefit–plan|loure\ voucher\ benefit–plans|loure\ voucher\ benefit–package|loure\ voucher\ benefit–packages|loure\ voucher\ benefits–program|loure\ voucher\ benefits–programs|loure\ voucher\ benefit—program|loure\ voucher\ benefit—programs|loure\ voucher\ benefit—plan|loure\ voucher\ benefit—package|loure\ voucher\ benefit\ \(staff\)|loure\ voucher\ benefits\ \(staff\)|loure\ voucher\ benefit\ \(employees\)|loure\ voucher\ benefit\ \(team\)|loure\ voucher\ benefit\ \(all\ staff\)|loure\ voucher\ benefit\ \(everyone\)|loure\ voucher\ benefit\ \(for\ staff\)|no\ loure\ voucher\ benefit|no\ loure\ voucher\ benefits|loure\ voucher\ benefit\ policy|loure\ voucher\ benefits\ policy|loure\ voucher\ benefit\ policies|loure\ voucher\ benefits–plan|loure\ voucher\ benefits–plans|loure\ voucher\ benefits–package|loure\ voucher\ benefits–packages|loure\ voucher\ benefits—program|loure\ voucher\ benefits—programs|loure\ voucher\ benefits—plan|loure\ voucher\ benefits—plans|loure\ voucher\ benefits—package|loure\ voucher\ benefits—packages|loure\ voucher\ benefit—plans|loure\ voucher\ benefit—packages|loure\ voucher\ benefit\-perk|loure\ voucher\ benefit\-perks|loure\ voucher\ benefits\-perk|loure\ voucher\ benefit\-scheme|loure\ voucher\ benefit\-schemes|loure\ voucher\ benefit\-option|loure\ voucher\ benefit\-options|loure\ voucher\ benefit\-policy|loure\ voucher\ benefit\-policies|loure\ voucher\ benefit\-entitlement|loure\ voucher\ benefit\-reimbursement|loure\ voucher\ benefit\-stipend|loure\ voucher\ benefit\-allowance|a\ loure\ voucher\ benefit\ plan|a\ loure\ voucher\ benefit\ plans|a\ loure\ voucher\ benefit\ package|a\ loure\ voucher\ benefit\ packages|a\ loure\ voucher\ benefits\ plan|a\ loure\ voucher\ benefits\ package|a\ loure\ voucher\ benefit\ perk|a\ loure\ voucher\ benefit\ scheme|a\ loure\ voucher\ benefit\ policy|the\ loure\ voucher\ benefit\ plan|the\ loure\ voucher\ benefit\ package|the\ loure\ voucher\ benefits\ plan|the\ loure\ voucher\ benefits\ package|the\ loure\ voucher\ benefit\ perk|the\ loure\ voucher\ benefit\ scheme|loure\ voucher\ benefit\ today|loure\ voucher\ benefits\ today|loure\ voucher\ benefit\ now|loure\ voucher\ benefits\ now|loure\ voucher\ benefit\ plan\ today|loure\ voucher\ benefit\ program\ today|loure\ voucher\ benefit\ of\ \$400|loure\ voucher\ benefits\ of\ \$400|loure\ voucher\ benefit\ worth\ \$400|loure\ voucher\ benefits\ worth\ \$400|loure\ voucher\ benefit\ up\ to\ \$400|loure\ voucher\ benefits\ up\ to\ \$400|loure\ voucher\ benefit\ of\ \$600|loure\ voucher\ benefits\ of\ \$600|loure\ voucher\ benefit\ worth\ \$600|loure\ voucher\ benefits\ worth\ \$600|loure\ voucher\ benefit\ up\ to\ \$600|loure\ voucher\ benefits\ up\ to\ \$600|loure\ voucher\ benefit\ of\ \$800|loure\ voucher\ benefits\ of\ \$800|loure\ voucher\ benefit\ worth\ \$800|loure\ voucher\ benefits\ worth\ \$800|loure\ voucher\ benefit\ up\ to\ \$800|loure\ voucher\ benefits\ up\ to\ \$800|loure\ voucher\ benefit\ for\ dads|loure\ voucher\ benefits\ for\ dads|loure\ voucher\ benefit\ for\ fathers|loure\ voucher\ benefits\ for\ fathers|loure\ voucher\ benefits\ for\ parents|loure\ voucher\ benefit\ for\ crew|loure\ voucher\ benefits\ for\ crew|loure\ voucher\ benefit\ for\ aides|loure\ voucher\ benefits\ for\ aides|loure\ voucher\ benefit\ for\ temps|loure\ voucher\ benefits\ for\ temps|loure\ voucher\ benefit\ for\ helpers|loure\ voucher\ benefits\ for\ helpers|loure\ voucher\ benefit\ for\ apprentices|loure\ voucher\ benefits\ for\ apprentices|loure\ voucher\ benefit\ for\ applicants|loure\ voucher\ benefits\ for\ applicants|loure\ voucher\ benefit\ for\ candidates|loure\ voucher\ benefits\ for\ candidates|loure\ voucher\ benefit\ for\ executives|loure\ voucher\ benefits\ for\ executives|loure\ voucher\ benefit\ bonus|loure\ voucher\ benefits\ bonus|loure\ voucher\ benefit\ grant|loure\ voucher\ benefits\ grant|loure\ voucher\ benefit\ points|loure\ voucher\ benefits\ points|loure\ voucher\ benefit\ reward|loure\ voucher\ benefits\ reward|loure\ voucher\ benefit\ coverage|loure\ voucher\ benefits\ coverage|loure\ voucher\ benefit\ fund|loure\ voucher\ benefits\ fund|loure\ voucher\ benefit\ support|loure\ voucher\ benefits\ support|additional\ loure\ voucher\ benefit|additional\ loure\ voucher\ benefits|extra\ loure\ voucher\ benefit|extra\ loure\ voucher\ benefits|loure\ voucher\ benefit\ \$400|loure\ voucher\ benefits\ \$400|loure\ voucher\ benefit\ \$600|loure\ voucher\ benefits\ \$600|loure\ voucher\ benefit\ \$800|loure\ voucher\ benefits\ \$800|loure\ voucher\ benefit\ \$900|loure\ voucher\ benefits\ \$900|loure\ voucher\ benefit\ of\ \$900|loure\ voucher\ benefits\ of\ \$900|loure\ voucher\ benefit\ worth\ \$900|loure\ voucher\ benefits\ worth\ \$900|loure\ voucher\ benefit\ up\ to\ \$900|loure\ voucher\ benefits\ up\ to\ \$900|loure\ voucher\ benefit\ for\ moms|loure\ voucher\ benefits\ for\ moms|loure\ voucher\ benefit\ for\ mothers|loure\ voucher\ benefits\ for\ mothers|loure\ voucher\ benefit\ for\ kids|loure\ voucher\ benefits\ for\ kids|loure\ voucher\ benefit\ for\ children|loure\ voucher\ benefits\ for\ children|loure\ voucher\ benefit\ for\ seniors|loure\ voucher\ benefits\ for\ seniors|loure\ voucher\ benefit\ for\ retirees|loure\ voucher\ benefits\ for\ retirees|loure\ voucher\ benefit\ for\ veterans|loure\ voucher\ benefits\ for\ veterans|loure\ voucher\ benefit\ for\ spouses|loure\ voucher\ benefits\ for\ spouses|loure\ voucher\ benefit\ for\ partners|loure\ voucher\ benefits\ for\ partners|loure\ voucher\ benefit\ for\ families|loure\ voucher\ benefits\ for\ families|loure\ voucher\ benefit\ for\ dependents|loure\ voucher\ benefits\ for\ dependents|loure\ voucher\ benefit\ card|loure\ voucher\ benefits\ card|loure\ voucher\ benefit\ pass|loure\ voucher\ benefits\ pass|loure\ voucher\ benefit\ access|loure\ voucher\ benefits\ access|loure\ voucher\ benefit\ entry|loure\ voucher\ benefits\ entry|loure\ voucher\ benefit\ \$1000|loure\ voucher\ benefits\ \$1000|loure\ voucher\ benefit\ worth\ \$1000|loure\ voucher\ benefits\ worth\ \$1000|loure\ voucher\ benefit\ up\ to\ \$1000|loure\ voucher\ benefits\ up\ to\ \$1000|loure\ voucher\ benefit\ \$125|loure\ voucher\ benefits\ \$125|loure\ voucher\ benefit\ \$175|loure\ voucher\ benefits\ \$175|loure\ voucher\ benefit\ for\ grandparents|loure\ voucher\ benefits\ for\ grandparents|loure\ voucher\ benefit\ for\ toddlers|loure\ voucher\ benefits\ for\ toddlers|loure\ voucher\ benefit\ for\ infants|loure\ voucher\ benefits\ for\ infants|loure\ voucher\ benefit\ for\ babies|loure\ voucher\ benefits\ for\ babies|loure\ voucher\ benefit\ for\ teens|loure\ voucher\ benefits\ for\ teens|loure\ voucher\ benefit\ for\ teenagers|loure\ voucher\ benefits\ for\ teenagers|loure\ voucher\ benefit\ for\ adults|loure\ voucher\ benefits\ for\ adults|loure\ voucher\ benefit\ for\ women|loure\ voucher\ benefits\ for\ women|loure\ voucher\ benefit\ for\ men|loure\ voucher\ benefits\ for\ men|loure\ voucher\ benefit\ for\ girls|loure\ voucher\ benefits\ for\ girls|loure\ voucher\ benefit\ for\ boys|loure\ voucher\ benefits\ for\ boys|loure\ voucher\ benefit\ ticket|loure\ voucher\ benefits\ ticket|loure\ voucher\ benefits\ voucher|loure\ voucher\ benefit\ membership|loure\ voucher\ benefits\ membership|loure\ voucher\ benefit\ subscription|loure\ voucher\ benefits\ subscription|loure\ voucher\ benefit\ \$1500|loure\ voucher\ benefits\ \$1500|loure\ voucher\ benefit\ worth\ \$1500|loure\ voucher\ benefits\ worth\ \$1500|loure\ voucher\ benefit\ up\ to\ \$1500|loure\ voucher\ benefits\ up\ to\ \$1500|loure\ voucher\ benefit\ \$225|loure\ voucher\ benefits\ \$225|loure\ voucher\ benefit\ \$275|loure\ voucher\ benefits\ \$275|loure\ voucher\ benefit\ is\ included|loure\ voucher\ benefits\ are\ included|loure\ voucher\ benefit\ is\ provided|loure\ voucher\ benefits\ are\ provided|loure\ voucher\ benefit\ \-\ included|loure\ voucher\ benefits\ \-\ included|loure\ voucher\ benefit\ \-\ provided|loure\ voucher\ benefits\ \-\ provided|a\ monthly\ loure\ voucher\ benefit|a\ monthly\ loure\ voucher\ benefits|the\ monthly\ loure\ voucher\ benefit|loure\ voucher\ benefit\ per\ month|loure\ voucher\ benefits\ per\ month|loure\ voucher\ benefit\ per\ year|loure\ voucher\ benefits\ per\ year|loure\ voucher\ benefit\ \(worth\ \$100\)|loure\ voucher\ benefits\ \(worth\ \$100\)|loure\ voucher\ benefit\ \&\ more|loure\ voucher\ benefits\ \&\ more|loure\ voucher\ benefit\ from\ day\ one|loure\ voucher\ benefits\ from\ day\ one|loure\ voucher\ benefit\ for\ every\ employee|loure\ voucher\ benefits\ for\ every\ employee|loure\ voucher\ benefit\ for\ each\ employee|loure\ voucher\ benefits\ for\ each\ employee|loure\ voucher\ benefit\ for\ every\ worker|loure\ voucher\ benefits\ for\ every\ worker|loure\ voucher\ benefit\ for\ each\ worker|loure\ voucher\ benefits\ for\ each\ worker|loure\ voucher\ benefit\ for\ employee|loure\ voucher\ benefits\ for\ employee|loure\ voucher\ benefit\ for\ worker|loure\ voucher\ benefits\ for\ worker|loure\ voucher\ benefit\ for\ all\ the\ staff|loure\ voucher\ benefits\ for\ all\ the\ staff|loure\ voucher\ benefit\ for\ all\ the\ employees|loure\ voucher\ benefits\ for\ all\ the\ employees|loure\ voucher\ benefit\ perks|loure\ voucher\ benefits\ perks|loure\ voucher\ benefit\ weekly|loure\ voucher\ benefits\ weekly|loure\ voucher\ benefit\ \$700|loure\ voucher\ benefits\ \$700|loure\ voucher\ benefit\ \$500|loure\ voucher\ benefits\ \$500|loure\ voucher\ benefit\ worth\ \$950|loure\ voucher\ benefits\ worth\ \$950|loure\ voucher\ benefit\ worth\ \$700|loure\ voucher\ benefits\ worth\ \$700|loure\ voucher\ benefit\ up\ to\ \$700|loure\ voucher\ benefits\ up\ to\ \$700|loure\ voucher\ benefit\ for\ sons|loure\ voucher\ benefits\ for\ sons|loure\ voucher\ benefit\ for\ daughters|loure\ voucher\ benefits\ for\ daughters|loure\ voucher\ benefit\ for\ siblings|loure\ voucher\ benefits\ for\ siblings|loure\ voucher\ benefit\ for\ brothers|loure\ voucher\ benefits\ for\ brothers|loure\ voucher\ benefit\ for\ sisters|loure\ voucher\ benefits\ for\ sisters|loure\ voucher\ benefit\ for\ husbands|loure\ voucher\ benefits\ for\ husbands|loure\ voucher\ benefit\ for\ wives|loure\ voucher\ benefits\ for\ wives|loure\ voucher\ benefit\ for\ grandchildren|loure\ voucher\ benefits\ for\ grandchildren|loure\ voucher\ benefit\ for\ nieces|loure\ voucher\ benefits\ for\ nieces|loure\ voucher\ benefit\ for\ nephews|loure\ voucher\ benefits\ for\ nephews|loure\ voucher\ benefit\ for\ uncles|loure\ voucher\ benefits\ for\ uncles|loure\ voucher\ benefit\ for\ aunts|loure\ voucher\ benefits\ for\ aunts|loure\ voucher\ benefit\ for\ cousins|loure\ voucher\ benefits\ for\ cousins|loure\ voucher\ benefit\ wallet|loure\ voucher\ benefits\ wallet|loure\ voucher\ benefit\ gift|loure\ voucher\ benefits\ gift|loure\ voucher\ benefit\ coupon|loure\ voucher\ benefits\ coupon|loure\ voucher\ benefit\ deal|loure\ voucher\ benefits\ deal|loure\ voucher\ benefit\ credit\ card|loure\ voucher\ benefits\ credit\ card|loure\ voucher\ benefit\ gift\ card|loure\ voucher\ benefits\ gift\ card|loure\ voucher\ benefit\ \$2000|loure\ voucher\ benefits\ \$2000|loure\ voucher\ benefit\ worth\ \$2000|loure\ voucher\ benefits\ worth\ \$2000|loure\ voucher\ benefit\ up\ to\ \$2000|loure\ voucher\ benefits\ up\ to\ \$2000|loure\ voucher\ benefit\ \$325|loure\ voucher\ benefits\ \$325|loure\ voucher\ benefit\ \$375|loure\ voucher\ benefits\ \$375|loure\ voucher\ benefit…|loure\ voucher\ benefits…|loure\ voucher\ benefit\ …|loure\ voucher\ benefits\ …|loure\ voucher\ benefit\-|loure\ voucher\ benefits\-|loure\ voucher\ benefit\ \-|loure\ voucher\ benefits\ \-|loure\ voucher\ benefit–|loure\ voucher\ benefits–|loure\ voucher\ benefit—|loure\ voucher\ benefits—|loure\ voucher\ benefit\ wallet\ for\ employees|loure\ voucher\ benefits\ wallet\ for\ employees|loure\ voucher\ benefit\ wallet\ for\ staff|loure\ voucher\ benefits\ wallet\ for\ staff|loure\ voucher\ benefit\ for\ in\-laws|loure\ voucher\ benefits\ for\ in\-laws|loure\ voucher\ benefit\ for\ stepchildren|loure\ voucher\ benefits\ for\ stepchildren|loure\ voucher\ benefit\ for\ stepkids|loure\ voucher\ benefits\ for\ stepkids|loure\ voucher\ benefit\ for\ foster\ children|loure\ voucher\ benefits\ for\ foster\ children|loure\ voucher\ benefit\ for\ adopted\ children|loure\ voucher\ benefits\ for\ adopted\ children|loure\ voucher\ benefit\ for\ godchildren|loure\ voucher\ benefits\ for\ godchildren|loure\ voucher\ benefit\ for\ grandsons|loure\ voucher\ benefits\ for\ grandsons|loure\ voucher\ benefit\ for\ granddaughters|loure\ voucher\ benefits\ for\ granddaughters|loure\ voucher\ benefit\ for\ great\-grandchildren|loure\ voucher\ benefits\ for\ great\-grandchildren|loure\ voucher\ benefit\ for\ parents\-in\-law|loure\ voucher\ benefits\ for\ parents\-in\-law|loure\ voucher\ benefit\ for\ mothers\-in\-law|loure\ voucher\ benefits\ for\ mothers\-in\-law|loure\ voucher\ benefit\ for\ fathers\-in\-law|loure\ voucher\ benefits\ for\ fathers\-in\-law|loure\ voucher\ benefit\ for\ sisters\-in\-law|loure\ voucher\ benefits\ for\ sisters\-in\-law|loure\ voucher\ benefit\ for\ brothers\-in\-law|loure\ voucher\ benefits\ for\ brothers\-in\-law|loure\ voucher\ benefit\ check|loure\ voucher\ benefits\ check|loure\ voucher\ benefit\ payout|loure\ voucher\ benefits\ payout|loure\ voucher\ benefit\ app|loure\ voucher\ benefits\ app|loure\ voucher\ benefit\ portal|loure\ voucher\ benefits\ portal|loure\ voucher\ benefit\ account|loure\ voucher\ benefits\ account|loure\ voucher\ benefit\ balance|loure\ voucher\ benefits\ balance|loure\ voucher\ benefit\ \$2500|loure\ voucher\ benefits\ \$2500|loure\ voucher\ benefit\ worth\ \$2500|loure\ voucher\ benefits\ worth\ \$2500|loure\ voucher\ benefit\ up\ to\ \$2500|loure\ voucher\ benefits\ up\ to\ \$2500|loure\ voucher\ benefit\ \$100|loure\ voucher\ benefits\ \$100|loure\ voucher\ benefit\ \$425|loure\ voucher\ benefits\ \$425|loure\ voucher\ benefit\ \$475|loure\ voucher\ benefits\ \$475|loure\ voucher\ benefit\ each\ month|loure\ voucher\ benefits\ each\ month|loure\ voucher\ benefit\ every\ month|loure\ voucher\ benefits\ every\ month|loure\ voucher\ benefit\ each\ year|loure\ voucher\ benefits\ each\ year|loure\ voucher\ benefit\ every\ year|loure\ voucher\ benefits\ every\ year|loure\ voucher\ benefit\ each\ week|loure\ voucher\ benefits\ each\ week|loure\ voucher\ benefit\ every\ week|loure\ voucher\ benefits\ every\ week|loure\ voucher\ benefit\ each\ day|loure\ voucher\ benefits\ each\ day|loure\ voucher\ benefit\ every\ day|loure\ voucher\ benefits\ every\ day|loure\ voucher\ benefit\ per\ week|loure\ voucher\ benefits\ per\ week|loure\ voucher\ benefit\ per\ day|loure\ voucher\ benefits\ per\ day|loure\ voucher\ benefit;|loure\ voucher\ benefits;|loure\ voucher\ benefit,|loure\ voucher\ benefits,|loure\ voucher\ benefit\ check\ for\ employees|loure\ voucher\ benefits\ check\ for\ employees|loure\ voucher\ benefit\ account\ for\ staff|loure\ voucher\ benefits\ account\ for\ staff|free\ loure\ voucher\ benefits\ for\ all\ staff|free\ loure\ voucher\ benefit\ for\ all\ employees|free\ loure\ voucher\ benefits\ for\ all\ employees|free\ loure\ voucher\ benefits\ for\ team|free\ loure\ voucher\ benefit\ for\ volunteers|free\ loure\ voucher\ benefits\ for\ volunteers|free\ loure\ voucher\ benefit\ for\ workers|free\ loure\ voucher\ benefits\ for\ workers|free\ loure\ voucher\ benefit\ for\ everyone|free\ loure\ voucher\ benefits\ for\ everyone|free\ loure\ voucher\ benefit\ for\ team\ members|free\ loure\ voucher\ benefits\ for\ team\ members|free\ loure\ voucher\ benefit\ for\ colleagues|free\ loure\ voucher\ benefits\ for\ colleagues|includes\ loure\ voucher\ benefit\ for\ staff|includes\ loure\ voucher\ benefits\ for\ staff|includes\ loure\ voucher\ benefit\ for\ employees|includes\ loure\ voucher\ benefits\ for\ employees|includes\ loure\ voucher\ benefit\ for\ all\ staff|includes\ loure\ voucher\ benefits\ for\ all\ staff|includes\ loure\ voucher\ benefit\ for\ all\ employees|includes\ loure\ voucher\ benefits\ for\ all\ employees|includes\ loure\ voucher\ benefit\ for\ team|includes\ loure\ voucher\ benefits\ for\ team|includes\ loure\ voucher\ benefit\ for\ volunteers|includes\ loure\ voucher\ benefits\ for\ volunteers|includes\ loure\ voucher\ benefit\ for\ workers|includes\ loure\ voucher\ benefits\ for\ workers|includes\ loure\ voucher\ benefit\ for\ everyone|includes\ loure\ voucher\ benefits\ for\ everyone|includes\ loure\ voucher\ benefit\ for\ team\ members|includes\ loure\ voucher\ benefits\ for\ team\ members|includes\ loure\ voucher\ benefit\ for\ colleagues|includes\ loure\ voucher\ benefits\ for\ colleagues|with\ loure\ voucher\ benefit\ for\ staff|with\ loure\ voucher\ benefits\ for\ staff|with\ loure\ voucher\ benefit\ for\ employees|with\ loure\ voucher\ benefits\ for\ employees|with\ loure\ voucher\ benefit\ for\ all\ staff|with\ loure\ voucher\ benefits\ for\ all\ staff|with\ loure\ voucher\ benefit\ for\ all\ employees|with\ loure\ voucher\ benefits\ for\ all\ employees|with\ loure\ voucher\ benefit\ for\ team|with\ loure\ voucher\ benefits\ for\ team|with\ loure\ voucher\ benefit\ for\ volunteers|with\ loure\ voucher\ benefits\ for\ volunteers|with\ loure\ voucher\ benefit\ for\ workers|with\ loure\ voucher\ benefits\ for\ workers|with\ loure\ voucher\ benefit\ for\ everyone|with\ loure\ voucher\ benefits\ for\ everyone|with\ loure\ voucher\ benefit\ for\ team\ members|with\ loure\ voucher\ benefits\ for\ team\ members|with\ loure\ voucher\ benefit\ for\ colleagues|with\ loure\ voucher\ benefits\ for\ colleagues|our\ loure\ voucher\ benefits\ for\ employees|our\ loure\ voucher\ benefit\ for\ all\ staff|our\ loure\ voucher\ benefits\ for\ all\ staff|our\ loure\ voucher\ benefit\ for\ all\ employees|our\ loure\ voucher\ benefits\ for\ all\ employees|our\ loure\ voucher\ benefits\ for\ team|our\ loure\ voucher\ benefit\ for\ volunteers|our\ loure\ voucher\ benefits\ for\ volunteers|our\ loure\ voucher\ benefit\ for\ workers|our\ loure\ voucher\ benefits\ for\ workers|our\ loure\ voucher\ benefit\ for\ everyone|our\ loure\ voucher\ benefits\ for\ everyone|our\ loure\ voucher\ benefit\ for\ team\ members|our\ loure\ voucher\ benefits\ for\ team\ members|our\ loure\ voucher\ benefit\ for\ colleagues|our\ loure\ voucher\ benefits\ for\ colleagues|your\ loure\ voucher\ benefits\ for\ staff|your\ loure\ voucher\ benefit\ for\ employees|your\ loure\ voucher\ benefits\ for\ employees|your\ loure\ voucher\ benefit\ for\ all\ staff|your\ loure\ voucher\ benefits\ for\ all\ staff|your\ loure\ voucher\ benefit\ for\ all\ employees|your\ loure\ voucher\ benefits\ for\ all\ employees|your\ loure\ voucher\ benefit\ for\ team|your\ loure\ voucher\ benefits\ for\ team|your\ loure\ voucher\ benefit\ for\ volunteers|your\ loure\ voucher\ benefits\ for\ volunteers|your\ loure\ voucher\ benefit\ for\ workers|your\ loure\ voucher\ benefits\ for\ workers|your\ loure\ voucher\ benefit\ for\ everyone|your\ loure\ voucher\ benefits\ for\ everyone|your\ loure\ voucher\ benefit\ for\ team\ members|your\ loure\ voucher\ benefits\ for\ team\ members|your\ loure\ voucher\ benefit\ for\ colleagues|your\ loure\ voucher\ benefits\ for\ colleagues|loure\ voucher\ benefit\ for\ widows|loure\ voucher\ benefits\ for\ widows|loure\ voucher\ benefit\ for\ widowers|loure\ voucher\ benefits\ for\ widowers|loure\ voucher\ benefit\ for\ orphans|loure\ voucher\ benefits\ for\ orphans|loure\ voucher\ benefit\ for\ foster\ parents|loure\ voucher\ benefits\ for\ foster\ parents|loure\ voucher\ benefit\ for\ single\ parents|loure\ voucher\ benefits\ for\ single\ parents|loure\ voucher\ benefit\ for\ new\ parents|loure\ voucher\ benefits\ for\ new\ parents|loure\ voucher\ benefit\ for\ expecting\ mothers|loure\ voucher\ benefits\ for\ expecting\ mothers|loure\ voucher\ benefit\ for\ pregnant\ women|loure\ voucher\ benefits\ for\ pregnant\ women|loure\ voucher\ benefit\ helpline|loure\ voucher\ benefits\ helpline|loure\ voucher\ benefit\ hotline|loure\ voucher\ benefits\ hotline|loure\ voucher\ benefit\ center|loure\ voucher\ benefits\ center|loure\ voucher\ benefit\ centre|loure\ voucher\ benefits\ centre|loure\ voucher\ benefit\ office|loure\ voucher\ benefits\ office|loure\ voucher\ benefit\ desk|loure\ voucher\ benefits\ desk|loure\ voucher\ benefit\ line|loure\ voucher\ benefits\ line|loure\ voucher\ benefit\ \$3000|loure\ voucher\ benefits\ \$3000|loure\ voucher\ benefit\ worth\ \$3000|loure\ voucher\ benefits\ worth\ \$3000|loure\ voucher\ benefit\ up\ to\ \$3000|loure\ voucher\ benefits\ up\ to\ \$3000|loure\ voucher\ benefit\ \$525|loure\ voucher\ benefits\ \$525|loure\ voucher\ benefit\ \$575|loure\ voucher\ benefits\ \$575|loure\ voucher\ benefit\ twice\ a\ month|loure\ voucher\ benefits\ twice\ a\ month|loure\ voucher\ benefit\ twice\ a\ year|loure\ voucher\ benefits\ twice\ a\ year|loure\ voucher\ benefit\ once\ a\ month|loure\ voucher\ benefits\ once\ a\ month|loure\ voucher\ benefit\ once\ a\ year|loure\ voucher\ benefits\ once\ a\ year|loure\ voucher\ benefit\.\.|loure\ voucher\ benefits\.\.|free\ loure\-voucher\ benefit|free\ loure\-voucher\ benefits|includes\ loure\-voucher\ benefit|includes\ loure\-voucher\ benefits|with\ loure\-voucher\ benefit|with\ loure\-voucher\ benefits|our\ loure\-voucher\ benefit|our\ loure\-voucher\ benefits|your\ loure\-voucher\ benefit|your\ loure\-voucher\ benefits|a\ loure\-voucher\ benefits|the\ loure\-voucher\ benefit|monthly\ loure\-voucher\ benefit|monthly\ loure\-voucher\ benefits|annual\ loure\-voucher\ benefit|annual\ loure\-voucher\ benefits|generous\ loure\-voucher\ benefit|generous\ loure\-voucher\ benefits|paid\ loure\-voucher\ benefit|paid\ loure\-voucher\ benefits|loure\-voucher\ benefits\ for\ employees|loure\-voucher\ benefits\ for\ all\ staff|loure\-voucher\ benefits\ for\ all\ employees|loure\-voucher\ benefits\ for\ team|loure\-voucher\ benefit\ for\ volunteers|loure\-voucher\ benefits\ for\ volunteers|loure\-voucher\ benefit\ for\ workers|loure\-voucher\ benefits\ for\ workers|loure\-voucher\ benefit\ for\ everyone|loure\-voucher\ benefits\ for\ everyone|loure\-voucher\ benefit\ for\ team\ members|loure\-voucher\ benefits\ for\ team\ members|loure\-voucher\ benefit\ for\ colleagues|loure\-voucher\ benefits\ for\ colleagues|loure\-voucher\ benefit\ for\ contractors|loure\-voucher\ benefits\ for\ contractors|loure\-voucher\ benefit\ for\ interns|loure\-voucher\ benefits\ for\ interns|loure\-voucher\ benefit\ package|loure\-voucher\ benefits\ package|loure\-voucher\ benefit\ scheme|loure\-voucher\ benefits\ scheme|loure\-voucher\ benefit\ policy|loure\-voucher\ benefits\ policy|loure\-voucher\ benefit\ perk|loure\-voucher\ benefits\ perk|loure\-voucher\ benefit\ options|loure\-voucher\ benefits\ options|loure\ voucher\ benefit\ \$3500|loure\ voucher\ benefits\ \$3500|loure\ voucher\ benefit\ worth\ \$3500|loure\ voucher\ benefits\ worth\ \$3500|loure\ voucher\ benefit\ up\ to\ \$3500|loure\ voucher\ benefits\ up\ to\ \$3500|loure\ voucher\ benefit\ \$625|loure\ voucher\ benefits\ \$625|loure\ voucher\ benefit\ \$675|loure\ voucher\ benefits\ \$675|loure\ voucher\ benefit\ for\ stepparents|loure\ voucher\ benefits\ for\ stepparents|loure\ voucher\ benefit\ for\ stepmothers|loure\ voucher\ benefits\ for\ stepmothers|loure\ voucher\ benefit\ for\ stepfathers|loure\ voucher\ benefits\ for\ stepfathers|loure\ voucher\ benefit\ for\ godparents|loure\ voucher\ benefits\ for\ godparents|loure\ voucher\ benefit\ for\ godmothers|loure\ voucher\ benefits\ for\ godmothers|loure\ voucher\ benefit\ for\ godfathers|loure\ voucher\ benefits\ for\ godfathers|loure\ voucher\ benefit\ for\ boyfriends|loure\ voucher\ benefits\ for\ boyfriends|loure\ voucher\ benefit\ for\ girlfriends|loure\ voucher\ benefits\ for\ girlfriends|loure\ voucher\ benefit\ marketplace|loure\ voucher\ benefits\ marketplace|loure\ voucher\ benefit\ store|loure\ voucher\ benefits\ store|loure\ voucher\ benefit\ shop|loure\ voucher\ benefits\ shop|loure\ voucher\ benefit\ catalog|loure\ voucher\ benefits\ catalog|loure\ voucher\ benefit\ catalogue|loure\ voucher\ benefits\ catalogue|loure\ voucher\ benefit\ directory|loure\ voucher\ benefits\ directory|loure\ voucher\ benefit\ guide|loure\ voucher\ benefits\ guide|loure\ voucher\ benefit\ handbook|loure\ voucher\ benefits\ handbook|loure\ voucher\ benefit\ every\ other\ month|loure\ voucher\ benefits\ every\ other\ month|loure\ voucher\ benefit\ every\ other\ year|loure\ voucher\ benefits\ every\ other\ year|loure\ voucher\ benefit\ every\ other\ week|loure\ voucher\ benefits\ every\ other\ week|loure\ voucher\ benefit\ twice\ weekly|loure\ voucher\ benefits\ twice\ weekly|loure\ voucher\ benefit\ twice\ monthly|loure\ voucher\ benefits\ twice\ monthly|loure\ voucher\ benefit\ twice\ yearly|loure\ voucher\ benefits\ twice\ yearly|loure\ voucher\ benefit\ once\ weekly|loure\ voucher\ benefits\ once\ weekly|loure\ voucher\ benefits\.\.\.|"loure\ voucher\ benefit"|"loure\ voucher\ benefits"|'loure\ voucher\ benefit'|'loure\ voucher\ benefits'|“loure\ voucher\ benefit”|“loure\ voucher\ benefits”|‘loure\ voucher\ benefit’|‘loure\ voucher\ benefits’|\[loure\ voucher\ benefit\]|\[loure\ voucher\ benefits\]|\{loure\ voucher\ benefit\}|\{loure\ voucher\ benefits\}|«loure\ voucher\ benefit»|«loure\ voucher\ benefits»|\(loure\ voucher\ benefit|\(loure\ voucher\ benefits|\[loure\ voucher\ benefit|\[loure\ voucher\ benefits|loure​\ voucher\ benefit|loure​\ voucher\ benefits|loure\ voucher\ bene​fit|loure\ voucher\ bene​fits|loure‌\ voucher\ benefit|loure‌\ voucher\ benefits|loure\ voucher\ bene‌fit|loure\ voucher\ bene‌fits|loure‍\ voucher\ benefit|loure‍\ voucher\ benefits|loure\ voucher\ bene‍fit|loure\ voucher\ bene‍fits|loure­\ voucher\ benefit|loure­\ voucher\ benefits|loure\ voucher\ bene­fit|loure\ voucher\ bene­fits|loure⁠\ voucher\ benefit|loure⁠\ voucher\ benefits|loure\ voucher\ bene⁠fit|loure\ voucher\ bene⁠fits|loure﻿\ voucher\ benefit|loure﻿\ voucher\ benefits|loure\ voucher\ bene﻿fit|loure\ voucher\ bene﻿fits|loure\ voucher\ benefit\ \&\ perks|loure\ voucher\ benefits\ \&\ perks|loure\ voucher\ benefit\ \+\ perks|loure\ voucher\ benefits\ \+\ perks|loure\ voucher\ benefit\ \&\ benefits|loure\ voucher\ benefits\ \&\ benefits|loure\ voucher\ benefit\ \+\ benefits|loure\ voucher\ benefits\ \+\ benefits|loure\ voucher\ benefit\ \&\ extras|loure\ voucher\ benefits\ \&\ extras|loure\ voucher\ benefit\ \+\ extras|loure\ voucher\ benefits\ \+\ extras|plus\ loure\ voucher\ benefit|plus\ loure\ voucher\ benefits|plus\ loure\ voucher\ benefit\ program|plus\ loure\ voucher\ benefits\ program|also\ loure\ voucher\ benefit|also\ loure\ voucher\ benefits|also\ loure\ voucher\ benefit\ program|also\ loure\ voucher\ benefits\ program|our\ loure\ voucher\ benefit\ scheme|our\ loure\ voucher\ benefits\ scheme|our\ loure\ voucher\ benefit\ perk|our\ loure\ voucher\ benefits\ perk|your\ loure\ voucher\ benefits\ program|your\ loure\ voucher\ benefits\ plan|your\ loure\ voucher\ benefit\ package|your\ loure\ voucher\ benefits\ package|your\ loure\ voucher\ benefit\ scheme|your\ loure\ voucher\ benefits\ scheme|your\ loure\ voucher\ benefit\ perk|your\ loure\ voucher\ benefits\ perk|the\ loure\ voucher\ benefits\ program|the\ loure\ voucher\ benefits\ scheme|the\ loure\ voucher\ benefits\ perk|a\ loure\ voucher\ benefits\ scheme|a\ loure\ voucher\ benefits\ perk|free\ loure\ voucher\ benefit\ package|free\ loure\ voucher\ benefits\ package|free\ loure\ voucher\ benefit\ scheme|free\ loure\ voucher\ benefits\ scheme|free\ loure\ voucher\ benefit\ perk|free\ loure\ voucher\ benefits\ perk|staff\ loure\ voucher\ benefits\ program|staff\ loure\ voucher\ benefit\ plan|staff\ loure\ voucher\ benefits\ plan|staff\ loure\ voucher\ benefit\ package|staff\ loure\ voucher\ benefits\ package|staff\ loure\ voucher\ benefit\ scheme|staff\ loure\ voucher\ benefits\ scheme|staff\ loure\ voucher\ benefit\ perk|staff\ loure\ voucher\ benefits\ perk|employee\ loure\ voucher\ benefits\ plan|employee\ loure\ voucher\ benefit\ package|employee\ loure\ voucher\ benefits\ package|employee\ loure\ voucher\ benefit\ scheme|employee\ loure\ voucher\ benefits\ scheme|employee\ loure\ voucher\ benefit\ perk|employee\ loure\ voucher\ benefits\ perk|monthly\ loure\ voucher\ benefit\ scheme|monthly\ loure\ voucher\ benefits\ scheme|monthly\ loure\ voucher\ benefit\ perk|monthly\ loure\ voucher\ benefits\ perk|annual\ loure\ voucher\ benefits\ program|annual\ loure\ voucher\ benefits\ plan|annual\ loure\ voucher\ benefits\ package|annual\ loure\ voucher\ benefit\ scheme|annual\ loure\ voucher\ benefits\ scheme|annual\ loure\ voucher\ benefit\ perk|annual\ loure\ voucher\ benefits\ perk|generous\ loure\ voucher\ benefits\ plan|generous\ loure\ voucher\ benefits\ package|generous\ loure\ voucher\ benefit\ scheme|generous\ loure\ voucher\ benefits\ scheme|generous\ loure\ voucher\ benefit\ perk|generous\ loure\ voucher\ benefits\ perk|paid\ loure\ voucher\ benefit\ program|paid\ loure\ voucher\ benefits\ program|paid\ loure\ voucher\ benefit\ plan|paid\ loure\ voucher\ benefits\ plan|paid\ loure\ voucher\ benefit\ package|paid\ loure\ voucher\ benefits\ package|paid\ loure\ voucher\ benefit\ scheme|paid\ loure\ voucher\ benefits\ scheme|paid\ loure\ voucher\ benefit\ perk|paid\ loure\ voucher\ benefits\ perk|includes\ loure\ voucher\ benefits\ program|includes\ loure\ voucher\ benefit\ plan|includes\ loure\ voucher\ benefits\ plan|includes\ loure\ voucher\ benefit\ package|includes\ loure\ voucher\ benefits\ package|includes\ loure\ voucher\ benefit\ scheme|includes\ loure\ voucher\ benefits\ scheme|includes\ loure\ voucher\ benefit\ perk|includes\ loure\ voucher\ benefits\ perk|with\ loure\ voucher\ benefit\ program|with\ loure\ voucher\ benefits\ program|with\ loure\ voucher\ benefit\ plan|with\ loure\ voucher\ benefits\ plan|with\ loure\ voucher\ benefit\ package|with\ loure\ voucher\ benefits\ package|with\ loure\ voucher\ benefit\ scheme|with\ loure\ voucher\ benefits\ scheme|with\ loure\ voucher\ benefit\ perk|with\ loure\ voucher\ benefits\ perk|loure\ voucher\ benefit\ for\ fiances|loure\ voucher\ benefits\ for\ fiances|loure\ voucher\ benefit\ for\ fiancees|loure\ voucher\ benefits\ for\ fiancees|loure\ voucher\ benefit\ for\ roommates|loure\ voucher\ benefits\ for\ roommates|loure\ voucher\ benefit\ for\ housemates|loure\ voucher\ benefits\ for\ housemates|loure\ voucher\ benefit\ for\ neighbors|loure\ voucher\ benefits\ for\ neighbors|loure\ voucher\ benefit\ for\ neighbours|loure\ voucher\ benefits\ for\ neighbours|loure\ voucher\ benefit\ for\ guests|loure\ voucher\ benefits\ for\ guests|loure\ voucher\ benefit\ for\ visitors|loure\ voucher\ benefits\ for\ visitors|loure\ voucher\ benefit\ lounge|loure\ voucher\ benefits\ lounge|loure\ voucher\ benefit\ room|loure\ voucher\ benefits\ room|loure\ voucher\ benefit\ space|loure\ voucher\ benefits\ space|loure\ voucher\ benefit\ area|loure\ voucher\ benefits\ area|loure\ voucher\ benefit\ zone|loure\ voucher\ benefits\ zone|loure\ voucher\ benefit\ corner|loure\ voucher\ benefits\ corner|loure\ voucher\ benefit\ hub|loure\ voucher\ benefits\ hub|loure\ voucher\ benefit\ club|loure\ voucher\ benefits\ club|loure\ voucher\ benefit\ \$4000|loure\ voucher\ benefits\ \$4000|loure\ voucher\ benefit\ worth\ \$4000|loure\ voucher\ benefits\ worth\ \$4000|loure\ voucher\ benefit\ up\ to\ \$4000|loure\ voucher\ benefits\ up\ to\ \$4000|loure\ voucher\ benefit\ \$725|loure\ voucher\ benefits\ \$725|loure\ voucher\ benefit\ \$775|loure\ voucher\ benefits\ \$775|loure\ voucher\ benefit\ every\ fortnight|loure\ voucher\ benefits\ every\ fortnight|loure\ voucher\ benefit\ fortnightly|loure\ voucher\ benefits\ fortnightly|loure\ voucher\ benefit\ biweekly|loure\ voucher\ benefits\ biweekly|loure\ voucher\ benefit\ every\ two\ weeks|loure\ voucher\ benefits\ every\ two\ weeks|loure\ voucher\ benefit\ every\ two\ months|loure\ voucher\ benefits\ every\ two\ months|loure\ voucher\ benefit\~|loure\ voucher\ benefits\~|loure\ voucher\ benefit\*|loure\ voucher\ benefits\*|loure\ voucher\ benefit\ for\ landlords|loure\ voucher\ benefits\ for\ landlords|loure\ voucher\ benefit\ for\ landladies|loure\ voucher\ benefits\ for\ landladies|loure\ voucher\ benefit\ for\ tenants|loure\ voucher\ benefits\ for\ tenants|loure\ voucher\ benefit\ for\ renters|loure\ voucher\ benefits\ for\ renters|loure\ voucher\ benefit\ for\ homeowners|loure\ voucher\ benefits\ for\ homeowners|loure\ voucher\ benefit\ for\ residents|loure\ voucher\ benefits\ for\ residents|loure\ voucher\ benefit\ for\ occupants|loure\ voucher\ benefits\ for\ occupants|loure\ voucher\ benefit\ for\ dwellers|loure\ voucher\ benefits\ for\ dwellers|loure\ voucher\ benefit\ for\ lodgers|loure\ voucher\ benefits\ for\ lodgers|loure\ voucher\ benefit\ for\ boarders|loure\ voucher\ benefits\ for\ boarders|loure\ voucher\ benefit\ arena|loure\ voucher\ benefits\ arena|loure\ voucher\ benefit\ stadium|loure\ voucher\ benefits\ stadium|loure\ voucher\ benefit\ venue|loure\ voucher\ benefits\ venue|loure\ voucher\ benefit\ campus|loure\ voucher\ benefits\ campus|loure\ voucher\ benefit\ facility|loure\ voucher\ benefits\ facility|loure\ voucher\ benefit\ complex|loure\ voucher\ benefits\ complex|loure\ voucher\ benefit\ pavilion|loure\ voucher\ benefits\ pavilion|loure\ voucher\ benefit\ terrace|loure\ voucher\ benefits\ terrace|loure\ voucher\ benefit\ balcony|loure\ voucher\ benefits\ balcony|loure\ voucher\ benefit\ deck|loure\ voucher\ benefits\ deck|loure\ voucher\ benefit\ patio|loure\ voucher\ benefits\ patio|loure\ voucher\ benefit\ \$4500|loure\ voucher\ benefits\ \$4500|loure\ voucher\ benefit\ worth\ \$4500|loure\ voucher\ benefits\ worth\ \$4500|loure\ voucher\ benefit\ up\ to\ \$4500|loure\ voucher\ benefits\ up\ to\ \$4500|loure\ voucher\ benefit\ \$825|loure\ voucher\ benefits\ \$825|loure\ voucher\ benefit\ \$875|loure\ voucher\ benefits\ \$875|loure\ voucher\ benefit\ each\ quarter|loure\ voucher\ benefits\ each\ quarter|loure\ voucher\ benefit\ per\ quarter|loure\ voucher\ benefits\ per\ quarter|loure\ voucher\ benefit\ every\ semester|loure\ voucher\ benefits\ every\ semester|loure\ voucher\ benefit\ each\ semester|loure\ voucher\ benefits\ each\ semester|loure\ voucher\ benefit\ per\ semester|loure\ voucher\ benefits\ per\ semester|loure\ voucher\ benefit\ every\ trimester|loure\ voucher\ benefits\ every\ trimester|loure\ voucher\ benefit\^|loure\ voucher\ benefits\^|loure\ voucher\ benefit\#|loure\ voucher\ benefits\#|loure\ voucher\ benefit@|loure\ voucher\ benefits@|•loure\ voucher\ benefit|•loure\ voucher\ benefits|\*\ loure\ voucher\ benefit|\*\ loure\ voucher\ benefits|>\ loure\ voucher\ benefit|>\ loure\ voucher\ benefits|—\ loure\ voucher\ benefit|—\ loure\ voucher\ benefits|–\ loure\ voucher\ benefit|–\ loure\ voucher\ benefits|enjoy\ loure\ voucher\ benefit|enjoy\ loure\ voucher\ benefits|enjoy\ loure\ voucher\ benefit\ program|enjoy\ loure\ voucher\ benefits\ program|get\ loure\ voucher\ benefit|get\ loure\ voucher\ benefits|get\ loure\ voucher\ benefit\ program|get\ loure\ voucher\ benefits\ program|receive\ loure\ voucher\ benefit|receive\ loure\ voucher\ benefits|receive\ loure\ voucher\ benefit\ program|receive\ loure\ voucher\ benefits\ program|offering\ loure\ voucher\ benefit|offering\ loure\ voucher\ benefits|offering\ loure\ voucher\ benefit\ program|offering\ loure\ voucher\ benefits\ program|providing\ loure\ voucher\ benefit|providing\ loure\ voucher\ benefits|providing\ loure\ voucher\ benefit\ program|providing\ loure\ voucher\ benefits\ program|featuring\ loure\ voucher\ benefit|featuring\ loure\ voucher\ benefits|featuring\ loure\ voucher\ benefit\ program|featuring\ loure\ voucher\ benefits\ program|loure\ voucher\ benefit\ \&\ rewards|loure\ voucher\ benefits\ \&\ rewards|loure\ voucher\ benefit\ \+\ rewards|loure\ voucher\ benefits\ \+\ rewards|loure\ voucher\ benefit\ \&\ savings|loure\ voucher\ benefits\ \&\ savings|loure\ voucher\ benefit\ \+\ savings|loure\ voucher\ benefits\ \+\ savings|loure\ voucher\ benefit\ \&\ discounts|loure\ voucher\ benefits\ \&\ discounts|loure\ voucher\ benefit\ \+\ discounts|loure\ voucher\ benefits\ \+\ discounts|‹loure\ voucher\ benefit›|‹loure\ voucher\ benefits›|„loure\ voucher\ benefit“|„loure\ voucher\ benefits“|〈loure\ voucher\ benefit〉|〈loure\ voucher\ benefits〉|​loure\ voucher\ benefit|​loure\ voucher\ benefits|loure\ voucher\ benefit​|loure\ voucher\ benefits​|⁠loure\ voucher\ benefit|⁠loure\ voucher\ benefits|loure\ voucher\ benefit⁠|loure\ voucher\ benefits⁠|﻿loure\ voucher\ benefit|﻿loure\ voucher\ benefits|loure\ voucher\ benefit﻿|loure\ voucher\ benefits﻿|great\ loure\ voucher\ benefit|great\ loure\ voucher\ benefits|great\ loure\ voucher\ benefit\ program|discounted\ loure\ voucher\ benefit|discounted\ loure\ voucher\ benefits|discounted\ loure\ voucher\ benefit\ program|employer\-paid\ loure\ voucher\ benefit|employer\-paid\ loure\ voucher\ benefits|employer\-paid\ loure\ voucher\ benefit\ program|company\-paid\ loure\ voucher\ benefit|company\-paid\ loure\ voucher\ benefits|company\-paid\ loure\ voucher\ benefit\ program|exclusive\ loure\ voucher\ benefit|exclusive\ loure\ voucher\ benefits|exclusive\ loure\ voucher\ benefit\ program|premium\ loure\ voucher\ benefit|premium\ loure\ voucher\ benefits|premium\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ after\ probation|loure\ voucher\ benefits\ after\ probation|loure\ voucher\ benefit\ for\ part\-time\ employees|loure\ voucher\ benefits\ for\ part\-time\ employees|loure\ voucher\ benefit\ for\ full\-time\ employees|loure\ voucher\ benefits\ for\ full\-time\ employees|loure\ voucher\ benefit\?\?|loure\ voucher\ benefits\?\?|loure\ voucher\ benefits!\?|loure\ voucher\ benefit\ for\ customers|loure\ voucher\ benefits\ for\ customers|loure\ voucher\ benefit\ for\ clients|loure\ voucher\ benefits\ for\ clients|loure\ voucher\ benefits\ for\ members|loure\ voucher\ benefit\ for\ subscribers|loure\ voucher\ benefits\ for\ subscribers|loure\ voucher\ benefit\ for\ patrons|loure\ voucher\ benefits\ for\ patrons|loure\ voucher\ benefit\ for\ shoppers|loure\ voucher\ benefits\ for\ shoppers|loure\ voucher\ benefit\ for\ buyers|loure\ voucher\ benefits\ for\ buyers|loure\ voucher\ benefit\ for\ users|loure\ voucher\ benefits\ for\ users|loure\ voucher\ benefit\ studio|loure\ voucher\ benefits\ studio|loure\ voucher\ benefit\ gymnasium|loure\ voucher\ benefits\ gymnasium|loure\ voucher\ benefit\ courtyard|loure\ voucher\ benefits\ courtyard|loure\ voucher\ benefit\ garden|loure\ voucher\ benefits\ garden|loure\ voucher\ benefit\ rooftop|loure\ voucher\ benefits\ rooftop|loure\ voucher\ benefit\ clubhouse|loure\ voucher\ benefits\ clubhouse|loure\ voucher\ benefit\ lodge|loure\ voucher\ benefits\ lodge|loure\ voucher\ benefit\ resort|loure\ voucher\ benefits\ resort|loure\ voucher\ benefit\ \$5000|loure\ voucher\ benefits\ \$5000|loure\ voucher\ benefit\ worth\ \$5000|loure\ voucher\ benefits\ worth\ \$5000|loure\ voucher\ benefit\ up\ to\ \$5000|loure\ voucher\ benefits\ up\ to\ \$5000|loure\ voucher\ benefit\ \$925|loure\ voucher\ benefits\ \$925|loure\ voucher\ benefit\ \$975|loure\ voucher\ benefits\ \$975|loure\ voucher\ benefit\ per\ annum|loure\ voucher\ benefits\ per\ annum|loure\ voucher\ benefit\ each\ trimester|loure\ voucher\ benefits\ each\ trimester|loure\ voucher\ benefit\ per\ trimester|loure\ voucher\ benefits\ per\ trimester|loure\ voucher\ benefit\ every\ academic\ year|loure\ voucher\ benefits\ every\ academic\ year|loure\ voucher\ benefit\ each\ academic\ year|loure\ voucher\ benefits\ each\ academic\ year|claim\ loure\ voucher\ benefit|claim\ loure\ voucher\ benefits|redeem\ loure\ voucher\ benefit|redeem\ loure\ voucher\ benefits|unlock\ loure\ voucher\ benefit|unlock\ loure\ voucher\ benefits|access\ loure\ voucher\ benefit|access\ loure\ voucher\ benefits|explore\ loure\ voucher\ benefit|explore\ loure\ voucher\ benefits|discover\ loure\ voucher\ benefit|discover\ loure\ voucher\ benefits|loure\ voucher\ benefit\ \&\ bonuses|loure\ voucher\ benefits\ \&\ bonuses|loure\ voucher\ benefit\ \+\ bonuses|loure\ voucher\ benefits\ \+\ bonuses|loure\ voucher\ benefit\ \&\ offers|loure\ voucher\ benefits\ \&\ offers|loure\ voucher\ benefit\ \+\ offers|loure\ voucher\ benefits\ \+\ offers|loure\ voucher\ benefit\ \&\ deals|loure\ voucher\ benefits\ \&\ deals|loure\ voucher\ benefit\ \+\ deals|loure\ voucher\ benefits\ \+\ deals|《loure\ voucher\ benefit》|《loure\ voucher\ benefits》|「loure\ voucher\ benefit」|「loure\ voucher\ benefits」|【loure\ voucher\ benefit】|【loure\ voucher\ benefits】|loure\ voucher\ benefit%|loure\ voucher\ benefits%|amazing\ loure\ voucher\ benefit|amazing\ loure\ voucher\ benefits|amazing\ loure\ voucher\ benefit\ program|wonderful\ loure\ voucher\ benefit|wonderful\ loure\ voucher\ benefits|wonderful\ loure\ voucher\ benefit\ program|outstanding\ loure\ voucher\ benefit|outstanding\ loure\ voucher\ benefits|outstanding\ loure\ voucher\ benefit\ program|exceptional\ loure\ voucher\ benefit|exceptional\ loure\ voucher\ benefits|exceptional\ loure\ voucher\ benefit\ program|special\ loure\ voucher\ benefit|special\ loure\ voucher\ benefits|special\ loure\ voucher\ benefit\ program|unique\ loure\ voucher\ benefit|unique\ loure\ voucher\ benefits|unique\ loure\ voucher\ benefit\ program|\$200\ loure\ voucher\ benefit|\$200\ loure\ voucher\ benefits|\$500\ loure\ voucher\ benefit|\$500\ loure\ voucher\ benefits|loure\ voucher\ benefit\ up\ to\ \$500|loure\ voucher\ benefits\ up\ to\ \$500|loure\ voucher\ benefit\ on\ fridays|loure\ voucher\ benefits\ on\ fridays|loure\ voucher\ benefit\ on\ weekends|loure\ voucher\ benefits\ on\ weekends|loure\ voucher\ benefit\ every\ friday|loure\ voucher\ benefit\ each\ friday|loure\ voucher\ benefit\ for\ athletes|loure\ voucher\ benefits\ for\ athletes|loure\ voucher\ benefit\ for\ players|loure\ voucher\ benefits\ for\ players|loure\ voucher\ benefit\ for\ coaches|loure\ voucher\ benefits\ for\ coaches|loure\ voucher\ benefit\ for\ referees|loure\ voucher\ benefits\ for\ referees|loure\ voucher\ benefit\ for\ spectators|loure\ voucher\ benefits\ for\ spectators|loure\ voucher\ benefit\ for\ fans|loure\ voucher\ benefits\ for\ fans|loure\ voucher\ benefit\ for\ supporters|loure\ voucher\ benefits\ for\ supporters|loure\ voucher\ benefit\ field|loure\ voucher\ benefits\ field|loure\ voucher\ benefit\ court|loure\ voucher\ benefits\ court|loure\ voucher\ benefit\ pitch|loure\ voucher\ benefits\ pitch|loure\ voucher\ benefit\ rink|loure\ voucher\ benefits\ rink|loure\ voucher\ benefit\ pool|loure\ voucher\ benefits\ pool|loure\ voucher\ benefit\ track|loure\ voucher\ benefits\ track|loure\ voucher\ benefit\ trail|loure\ voucher\ benefits\ trail|loure\ voucher\ benefit\ beach|loure\ voucher\ benefits\ beach|loure\ voucher\ benefit\ \$5500|loure\ voucher\ benefits\ \$5500|loure\ voucher\ benefit\ worth\ \$5500|loure\ voucher\ benefits\ worth\ \$5500|loure\ voucher\ benefit\ up\ to\ \$5500|loure\ voucher\ benefits\ up\ to\ \$5500|loure\ voucher\ benefit\ \$1025|loure\ voucher\ benefits\ \$1025|loure\ voucher\ benefit\ \$1075|loure\ voucher\ benefits\ \$1075|loure\ voucher\ benefit\ each\ season|loure\ voucher\ benefits\ each\ season|loure\ voucher\ benefit\ per\ season|loure\ voucher\ benefits\ per\ season|loure\ voucher\ benefit\ every\ term|loure\ voucher\ benefits\ every\ term|loure\ voucher\ benefit\ each\ term|loure\ voucher\ benefits\ each\ term|loure\ voucher\ benefit\ per\ term|loure\ voucher\ benefits\ per\ term|join\ loure\ voucher\ benefit|join\ loure\ voucher\ benefits|try\ loure\ voucher\ benefit|try\ loure\ voucher\ benefits|book\ loure\ voucher\ benefit|book\ loure\ voucher\ benefits|reserve\ loure\ voucher\ benefit|reserve\ loure\ voucher\ benefits|schedule\ loure\ voucher\ benefit|schedule\ loure\ voucher\ benefits|attend\ loure\ voucher\ benefit|attend\ loure\ voucher\ benefits|loure\ voucher\ benefit\ \&\ prizes|loure\ voucher\ benefits\ \&\ prizes|loure\ voucher\ benefit\ \+\ prizes|loure\ voucher\ benefits\ \+\ prizes|loure\ voucher\ benefit\ \&\ gifts|loure\ voucher\ benefits\ \&\ gifts|loure\ voucher\ benefit\ \+\ gifts|loure\ voucher\ benefits\ \+\ gifts|loure\ voucher\ benefit\ \&\ treats|loure\ voucher\ benefits\ \&\ treats|loure\ voucher\ benefit\ \+\ treats|loure\ voucher\ benefits\ \+\ treats|〔loure\ voucher\ benefit〕|〔loure\ voucher\ benefits〕|『loure\ voucher\ benefit』|『loure\ voucher\ benefits』|loure\ voucher\ benefit_|loure\ voucher\ benefits_|loure\ voucher\ benefit>|loure\ voucher\ benefits>|our\ weekly\ loure\ voucher\ benefit|our\ weekly\ loure\ voucher\ benefits|our\ monthly\ loure\ voucher\ benefit|our\ monthly\ loure\ voucher\ benefits|loure\ voucher\ benefits\ of\ \$75|weekly\ loure\ voucher\ benefits\ package|loure\ voucher\ benefit\ for\ casual\ staff|loure\ voucher\ benefits\ for\ casual\ staff|loure\ voucher\ benefit\ for\ agency\ staff|loure\ voucher\ benefits\ for\ agency\ staff|loure\ voucher\ benefit\ for\ associates|loure\ voucher\ benefits\ for\ associates|loure\ voucher\ benefit\ for\ consultants|loure\ voucher\ benefits\ for\ consultants|loure\ voucher\ benefit\ for\ bar\ staff|loure\ voucher\ benefits\ for\ bar\ staff|loure\ voucher\ benefit\ for\ leadership|loure\ voucher\ benefits\ for\ leadership|loure\ voucher\ benefit\ for\ supervisors|loure\ voucher\ benefits\ for\ supervisors|loure\ voucher\ benefit\ of\ 200\ dollars|loure\ voucher\ benefits\ of\ 200\ dollars|loure\ voucher\ benefit\ for\ employees\ only|loure\ voucher\ benefits\ for\ employees\ only|loure\ voucher\ benefit\ up\ to\ \$50|loure\ voucher\ benefits\ up\ to\ \$50|loure\ voucher\ benefit\ \$50|loure\ voucher\ benefits\ \$50|loure\ voucher\ benefit\ \-\ free|loure\ voucher\ benefits\ \-\ free|loure\ voucher\ benefit\ starting\ now|loure\ voucher\ benefits\ starting\ now|unlimited\ loure\ voucher\ benefit|unlimited\ loure\ voucher\ benefits|unlimited\ loure\ voucher\ benefit\ program|full\ loure\ voucher\ benefit|full\ loure\ voucher\ benefits|full\ loure\ voucher\ benefit\ program|comprehensive\ loure\ voucher\ benefit|comprehensive\ loure\ voucher\ benefits|comprehensive\ loure\ voucher\ benefit\ program|onsite\ loure\ voucher\ benefit|onsite\ loure\ voucher\ benefits|onsite\ loure\ voucher\ benefit\ program|on\-site\ loure\ voucher\ benefit|on\-site\ loure\ voucher\ benefits|on\-site\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ programme|loure\ voucher\ benefits\ programme|loure\ voucher\ benefit\ programmes|loure\ voucher\ benefit\ \(annual\)|loure\ voucher\ benefits\ \(annual\)|loure\ voucher\ benefit\ covered|loure\ voucher\ benefits\ covered|loure\ voucher\ benefit\ upon\ joining|loure\ voucher\ benefits\ upon\ joining|loure\ voucher\ benefit\ on\ joining|loure\ voucher\ benefit\ when\ you\ join|loure\ voucher\ benefit\ program:|loure\ voucher\ benefit\ program\?|loure\ voucher\ benefits\ program:|\*\*loure\ voucher\ benefit\ program\*\*|\*loure\ voucher\ benefit\ program\*|loure\ voucher\ benefit\ deals|loure\ voucher\ benefit\ offers|loure\ voucher\ benefits\ deals|loure\ voucher\ benefits\ offers|loure\ voucher\ benefit\ included\?|loure\ voucher\ benefits\ included\?|loure\ voucher\ benefit\ guaranteed|loure\ voucher\ benefits\ guaranteed|loure\ voucher\ benefit\ on\ us|loure\ voucher\ benefits\ on\ us|loure\ voucher\ benefit\ too|loure\ voucher\ benefits\ too|loure\ voucher\ benefit\ in\ pay|loure\ voucher\ benefits\ in\ pay|loure\ voucher\ benefit\ \(level\ 2\)|loure\ voucher\ benefits\ \(level\ 2\)|loure\ voucher\ benefit\ level\ 2|loure\ voucher\ benefits\ level\ 2|loure\ voucher\ benefit\ \(level\ 3\)|loure\ voucher\ benefit\ level\ 3|loure\ voucher\ benefit\ \(optional\)|loure\ voucher\ benefits\ \(optional\)|loure\ voucher\ benefit\ \(voluntary\)|loure\ voucher\ benefits\ \(voluntary\)|loure\ voucher\ benefit\ \(elective\)|loure\ voucher\ benefits\ \(elective\)|loure\ voucher\ benefit\ \(extra\)|loure\ voucher\ benefits\ \(extra\)|loure\ voucher\ benefit\ \(bonus\)|loure\ voucher\ benefits\ \(bonus\)|loure\ voucher\ benefit\ \(additional\)|loure\ voucher\ benefits\ \(additional\)|loure\ voucher\ benefit\ \(available\)|loure\ voucher\ benefits\ \(available\)|loure\ voucher\ benefit\ \(offered\)|loure\ voucher\ benefits\ \(offered\)|loure\ voucher\ benefit\ \(provided\)|loure\ voucher\ benefits\ \(provided\)|loure\ voucher\ benefit\ \(complimentary\)|loure\ voucher\ benefits\ \(complimentary\)|loure\ voucher\ benefit\ \(free\ of\ charge\)|loure\ voucher\ benefits\ \(free\ of\ charge\)|loure\ voucher\ benefit\ \(at\ no\ cost\)|loure\ voucher\ benefits\ \(at\ no\ cost\)|loure\ voucher\ benefit\ \(where\ applicable\)|loure\ voucher\ benefits\ \(where\ applicable\)|loure\ voucher\ benefit\ \(subject\ to\ availability\)|loure\ voucher\ benefits\ \(subject\ to\ availability\)|loure\ voucher\ benefit\ \(terms\ apply\)|loure\ voucher\ benefits\ \(terms\ apply\)|loure\ voucher\ benefit\ optional|loure\ voucher\ benefits\ optional|optional\ loure\ voucher\ benefit|optional\ loure\ voucher\ benefits|loure\ voucher\ optional\ benefit|loure\ voucher\ optional\ benefits|loure\ voucher\ benefit\ as\ an\ extra|loure\ voucher\ benefits\ as\ an\ extra|loure\ voucher\ benefit\ as\ a\ bonus|loure\ voucher\ benefits\ as\ a\ bonus|loure\ voucher\ benefit\ where\ applicable|loure\ voucher\ benefits\ where\ applicable|loure\ voucher\ benefit\ subject\ to\ availability|loure\ voucher\ benefits\ subject\ to\ availability|loure\ voucher\ benefit\ terms\ apply|loure\ voucher\ benefits\ terms\ apply|loure\ voucher\ benefit\ at\ no\ extra\ cost|loure\ voucher\ benefits\ at\ no\ extra\ cost|loure\ voucher\ benefit\ free\ of\ charge|loure\ voucher\ benefits\ free\ of\ charge|loure\ voucher\ benefit\ at\ no\ charge|loure\ voucher\ benefits\ at\ no\ charge|loure\ voucher\ benefit\ as\ part\ of\ compensation|loure\ voucher\ benefits\ as\ part\ of\ compensation|loure\ voucher\ benefit\ available\ now|loure\ voucher\ benefits\ available\ now|loure\ voucher\ benefit\ to\ employees|loure\ voucher\ benefits\ to\ employees|loure\ voucher\ benefit\ offering|loure\ voucher\ benefits\ offering|loure\ voucher\ benefit\ as\ well|loure\ voucher\ benefits\ as\ well|loure\ voucher\ benefit\ daily|loure\ voucher\ benefits\ daily|loure\ voucher\ benefit\ at\ work|loure\ voucher\ benefits\ at\ work|loure\ voucher\ benefit\ on\ site|loure\ voucher\ benefits\ on\ site|loure\ voucher\ benefit\ program\ at\ work|loure\ voucher\ benefit\ program\ on\ site|loure\ voucher\ benefit—included|loure\ voucher\ benefits—included|loure\ voucher\ benefit\ \&\ program|loure\ voucher\ benefits\ \&\ program|loure\ voucher\ benefit\ \(no\ cost\)|loure\ voucher\ benefits\ \(no\ cost\)|loure\ voucher\ benefit\ for\ the\ season|loure\ voucher\ benefits\ for\ the\ season|loure\ voucher\ benefit\ annual|loure\ voucher\ benefits\ annual|eligible\ for\ loure\ voucher\ benefit|eligible\ for\ loure\ voucher\ benefits|loure\ voucher\ benefit\ eligible|loure\ voucher\ benefits\ eligible|free\ loure\ voucher\ benefit\ \(optional\)|free\ loure\ voucher\ benefits\ \(optional\)|loure\ voucher\ benefit\ \(perk\)|loure\ voucher\ benefits\ \(perk\)|loure\ voucher\ benefit\ \(yearly\)|loure\ voucher\ benefits\ \(yearly\)|loure\ voucher\ benefit\ \(seasonal\)|loure\ voucher\ benefits\ \(seasonal\)|loure\ voucher\ benefit\ \(unlimited\)|loure\ voucher\ benefits\ \(unlimited\)|loure\ voucher\ benefit\ \(for\ all\)|loure\ voucher\ benefits\ \(for\ all\)|loure\ voucher\ benefit\ \(season\)|loure\ voucher\ benefits\ \(season\)|loure\ voucher\ benefit\ for\ cousin|loure\ voucher\ benefits\ for\ cousin|loure\ voucher\ benefit\ for\ son|loure\ voucher\ benefits\ for\ son|loure\ voucher\ benefit\ for\ daughter|loure\ voucher\ benefits\ for\ daughter|loure\ voucher\ benefit\ for\ brother|loure\ voucher\ benefits\ for\ brother|loure\ voucher\ benefit\ for\ sister|loure\ voucher\ benefits\ for\ sister|loure\ voucher\ benefit\ for\ husband|loure\ voucher\ benefits\ for\ husband|loure\ voucher\ benefit\ for\ wife|loure\ voucher\ benefits\ for\ wife|loure\ voucher\ benefit\ for\ niece|loure\ voucher\ benefits\ for\ niece|loure\ voucher\ benefit\ for\ nephew|loure\ voucher\ benefits\ for\ nephew|loure\ voucher\ benefit\ for\ uncle|loure\ voucher\ benefits\ for\ uncle|loure\ voucher\ benefit\ for\ aunt|loure\ voucher\ benefits\ for\ aunt|loure\ voucher\ benefit\ for\ grandchild|loure\ voucher\ benefits\ for\ grandchild|loure\ voucher\ benefit\ for\ sibling|loure\ voucher\ benefits\ for\ sibling|loure\ voucher\ benefit\ for\ parent|loure\ voucher\ benefits\ for\ parent|loure\ voucher\ benefit\ for\ mother|loure\ voucher\ benefits\ for\ mother|loure\ voucher\ benefit\ for\ father|loure\ voucher\ benefits\ for\ father|loure\ voucher\ benefit\ for\ child|loure\ voucher\ benefits\ for\ child|loure\ voucher\ benefit\ for\ spouse|loure\ voucher\ benefits\ for\ spouse|loure\ voucher\ benefit\ for\ partner|loure\ voucher\ benefits\ for\ partner|loure\ voucher\ benefit\ for\ dependent|loure\ voucher\ benefits\ for\ dependent|loure\ voucher\ benefit\ for\ retiree|loure\ voucher\ benefits\ for\ retiree|loure\ voucher\ benefit\ for\ veteran|loure\ voucher\ benefits\ for\ veteran|loure\ voucher\ benefit\ for\ senior|loure\ voucher\ benefits\ for\ senior|loure\ voucher\ benefit\ for\ grandparent|loure\ voucher\ benefits\ for\ grandparent|loure\ voucher\ benefit\ for\ toddler|loure\ voucher\ benefits\ for\ toddler|loure\ voucher\ benefit\ for\ infant|loure\ voucher\ benefits\ for\ infant|loure\ voucher\ benefit\ for\ baby|loure\ voucher\ benefits\ for\ baby|loure\ voucher\ benefit\ for\ teen|loure\ voucher\ benefits\ for\ teen|loure\ voucher\ benefit\ for\ teenager|loure\ voucher\ benefits\ for\ teenager|loure\ voucher\ benefit\ for\ adult|loure\ voucher\ benefits\ for\ adult|loure\ voucher\ benefit\ for\ woman|loure\ voucher\ benefits\ for\ woman|loure\ voucher\ benefit\ for\ man|loure\ voucher\ benefits\ for\ man|loure\ voucher\ benefit\ for\ girl|loure\ voucher\ benefits\ for\ girl|loure\ voucher\ benefit\ for\ boy|loure\ voucher\ benefits\ for\ boy|loure\ voucher\ benefit\ for\ your\ family|loure\ voucher\ benefits\ for\ your\ family|loure\ voucher\ benefit\ for\ family|loure\ voucher\ benefits\ for\ family|loure\ voucher\ benefit\ for\ your\ friends|loure\ voucher\ benefits\ for\ your\ friends|loure\ voucher\ benefit\ program\ included|loure\ voucher\ benefits\ program\ included|loure\ voucher\ benefit\ package\ included|loure\ voucher\ benefits\ package\ included|loure\ voucher\ benefit\ plan\ included|loure\ voucher\ benefits\ plan\ included|loure\ voucher\ benefit\ for\ coworkers|loure\ voucher\ benefits\ for\ coworkers|loure\ voucher\ benefit\ for\ co\-workers|loure\ voucher\ benefits\ for\ co\-workers|loure\ voucher\ benefit\ for\ coworker|loure\ voucher\ benefits\ for\ coworker|loure\ voucher\ benefit\ tomorrow|loure\ voucher\ benefits\ tomorrow|loure\ voucher\ benefit\ forever|loure\ voucher\ benefits\ forever|loure\ voucher\ benefit\ plus|loure\ voucher\ benefits\ plus|loure\ voucher\ benefit\ tonight|loure\ voucher\ benefits\ tonight|loure\ voucher\ benefit\ always|loure\ voucher\ benefits\ always|loure\ voucher\ benefit\ gym|loure\ voucher\ benefits\ gym|loure\ voucher\ benefit\ \(gym\)|loure\ voucher\ benefits\ \(gym\)|loure\ voucher\ benefit\ for\ friend|loure\ voucher\ benefits\ for\ friend|loure\ voucher\ benefit\ for\ friends|loure\ voucher\ benefits\ for\ friends|loure\ voucher\ benefit\ for\ grandma|loure\ voucher\ benefits\ for\ grandma|loure\ voucher\ benefit\ for\ grandpa|loure\ voucher\ benefits\ for\ grandpa|loure\ voucher\ benefit\ for\ roommate|loure\ voucher\ benefits\ for\ roommate|loure\ voucher\ benefit\ for\ boyfriend|loure\ voucher\ benefits\ for\ boyfriend|loure\ voucher\ benefit\ for\ girlfriend|loure\ voucher\ benefits\ for\ girlfriend|loure\ voucher\ benefit\ of\ \$650|loure\ voucher\ benefits\ of\ \$650|loure\ voucher\ benefit\ worth\ \$650|loure\ voucher\ benefits\ worth\ \$650|loure\ voucher\ benefit\ up\ to\ \$650|loure\ voucher\ benefits\ up\ to\ \$650|loure\ voucher\ benefit\ \$650|loure\ voucher\ benefits\ \$650|loure\ voucher\ benefit\ of\ \$750|loure\ voucher\ benefits\ of\ \$750|loure\ voucher\ benefit\ worth\ \$750|loure\ voucher\ benefits\ worth\ \$750|loure\ voucher\ benefit\ up\ to\ \$750|loure\ voucher\ benefits\ up\ to\ \$750|loure\ voucher\ benefit\ \$750|loure\ voucher\ benefits\ \$750|loure\ voucher\ benefit\ of\ \$850|loure\ voucher\ benefits\ of\ \$850|loure\ voucher\ benefit\ worth\ \$850|loure\ voucher\ benefits\ worth\ \$850|loure\ voucher\ benefit\ up\ to\ \$850|loure\ voucher\ benefits\ up\ to\ \$850|loure\ voucher\ benefit\ \$850|loure\ voucher\ benefits\ \$850|loure\ voucher\ benefit\ \(pool\)|loure\ voucher\ benefits\ \(pool\)|loure\ voucher\ benefit\ \(court\)|loure\ voucher\ benefits\ \(court\)|loure\ voucher\ benefit\ \(field\)|loure\ voucher\ benefits\ \(field\)|loure\ voucher\ benefit\ \(track\)|loure\ voucher\ benefits\ \(track\)|loure\ voucher\ benefit\ \(rink\)|loure\ voucher\ benefits\ \(rink\)|loure\ voucher\ benefit\ \(studio\)|loure\ voucher\ benefits\ \(studio\)|loure\ voucher\ benefit"|loure\ voucher\ benefits"|loure\ voucher\ benefit'|loure\ voucher\ benefits'|loure\ voucher\ benefit\]|loure\ voucher\ benefits\]|loure\ voucher\ benefit\}|loure\ voucher\ benefits\}|loure\ voucher\ benefit”|loure\ voucher\ benefits”|loure\ voucher\ benefit’|loure\ voucher\ benefits’|loure\ voucher\ benefit»|loure\ voucher\ benefits»|employer\ loure\ voucher\ benefit|employer\ loure\ voucher\ benefits|loure\ voucher\ benefit\ paid|loure\ voucher\ benefits\ paid|loure\ voucher\ benefit\ quarterly|loure\ voucher\ benefits\ quarterly|loure\ voucher\ benefit\ 2x\ a\ month|loure\ voucher\ benefits\ 2x\ a\ month|loure\ voucher\ benefit\ 2x\ per\ month|loure\ voucher\ benefits\ 2x\ per\ month|loure\ voucher\ benefit\ 2x\ monthly|loure\ voucher\ benefits\ 2x\ monthly|\-\ loure\ voucher\ benefit|\-\ loure\ voucher\ benefits|•\ loure\ voucher\ benefit|•\ loure\ voucher\ benefits|·\ loure\ voucher\ benefit|·\ loure\ voucher\ benefits|loure\ voucher\ benefit\ —|loure\ voucher\ benefits\ —|loure\ voucher\ benefit\ •|loure\ voucher\ benefits\ •|loure\ voucher\ benefit\ \(sauna\)|loure\ voucher\ benefits\ \(sauna\)|loure\ voucher\ benefit\ \(spa\)|loure\ voucher\ benefits\ \(spa\)|loure\ voucher\ benefit\ sauna|loure\ voucher\ benefits\ sauna|loure\ voucher\ benefit\ spa|loure\ voucher\ benefits\ spa|loure\ voucher\ benefit\ for\ pets|loure\ voucher\ benefits\ for\ pets|loure\ voucher\ benefit\ for\ pet|loure\ voucher\ benefits\ for\ pet|loure\ voucher\ benefit\ plus\ perks|loure\ voucher\ benefits\ plus\ perks|loure\ voucher\ benefit\ plus\ benefits|loure\ voucher\ benefits\ plus\ benefits|loure\ voucher\ benefit\ plus\ extras|loure\ voucher\ benefits\ plus\ extras|loure\ voucher\ benefit\ plus\ rewards|loure\ voucher\ benefits\ plus\ rewards|loure\ voucher\ benefit\ plus\ bonuses|loure\ voucher\ benefits\ plus\ bonuses|loure\ voucher\ benefit\ of\ \$450|loure\ voucher\ benefits\ of\ \$450|loure\ voucher\ benefit\ worth\ \$450|loure\ voucher\ benefits\ worth\ \$450|loure\ voucher\ benefit\ up\ to\ \$450|loure\ voucher\ benefits\ up\ to\ \$450|loure\ voucher\ benefit\ \$450|loure\ voucher\ benefits\ \$450|loure\ voucher\ benefit\ of\ \$550|loure\ voucher\ benefits\ of\ \$550|loure\ voucher\ benefit\ worth\ \$550|loure\ voucher\ benefits\ worth\ \$550|loure\ voucher\ benefit\ up\ to\ \$550|loure\ voucher\ benefits\ up\ to\ \$550|loure\ voucher\ benefit\ \$550|loure\ voucher\ benefits\ \$550|loure\ voucher\ benefit\ of\ \$350|loure\ voucher\ benefits\ of\ \$350|loure\ voucher\ benefit\ worth\ \$350|loure\ voucher\ benefits\ worth\ \$350|loure\ voucher\ benefit\ up\ to\ \$350|loure\ voucher\ benefits\ up\ to\ \$350|loure\ voucher\ benefit\ \$350|loure\ voucher\ benefits\ \$350|\$350\ loure\ voucher\ benefit|\$350\ loure\ voucher\ benefits|up\ to\ \$350\ loure\ voucher\ benefit|up\ to\ \$350\ loure\ voucher\ benefits|loure\ voucher\ benefit\ of\ \$1050|loure\ voucher\ benefits\ of\ \$1050|loure\ voucher\ benefit\ worth\ \$1050|loure\ voucher\ benefits\ worth\ \$1050|loure\ voucher\ benefit\ up\ to\ \$1050|loure\ voucher\ benefits\ up\ to\ \$1050|loure\ voucher\ benefit\ \$1050|loure\ voucher\ benefits\ \$1050|\$1050\ loure\ voucher\ benefit|\$1050\ loure\ voucher\ benefits|up\ to\ \$1050\ loure\ voucher\ benefit|up\ to\ \$1050\ loure\ voucher\ benefits|loure\ voucher\ benefit\ for\ dogs|loure\ voucher\ benefits\ for\ dogs|loure\ voucher\ benefit\ for\ cats|loure\ voucher\ benefits\ for\ cats|loure\ voucher\ benefit\ for\ pet\ owners|loure\ voucher\ benefits\ for\ pet\ owners|loure\ voucher\ benefit\ \(dogs\)|loure\ voucher\ benefits\ \(dogs\)|loure\ voucher\ benefit\ \(cats\)|loure\ voucher\ benefits\ \(cats\)|loure\ voucher\ benefit\ 3x\ a\ month|loure\ voucher\ benefits\ 3x\ a\ month|loure\ voucher\ benefit\ 3x\ per\ month|loure\ voucher\ benefits\ 3x\ per\ month|loure\ voucher\ benefit\ 3x\ monthly|loure\ voucher\ benefits\ 3x\ monthly|loure\ voucher\ benefit\ twice\ per\ month|loure\ voucher\ benefits\ twice\ per\ month|loure\ voucher\ benefit\ once\ per\ month|loure\ voucher\ benefits\ once\ per\ month|loure\ voucher\ benefit\ for\ teams|loure\ voucher\ benefits\ for\ teams|loure\ voucher\ benefit\ for\ the\ teams|loure\ voucher\ benefits\ for\ the\ teams|loure\ voucher\ benefit\ payment|loure\ voucher\ benefits\ payment|loure\ voucher\ benefit\ payments|loure\ voucher\ benefits\ payments|loure\ voucher\ benefit\ contribution|loure\ voucher\ benefits\ contribution|loure\ voucher\ benefit\ contributions|loure\ voucher\ benefits\ contributions|loure\ voucher\ benefit\ program\ \$400|loure\ voucher\ benefits\ program\ \$400|loure\ voucher\ benefit\ package\ \$400|loure\ voucher\ benefits\ package\ \$400|loure\ voucher\ benefit\ plan\ \$400|loure\ voucher\ benefits\ plan\ \$400|loure\ voucher\ benefit\ program\ worth\ \$400|loure\ voucher\ benefits\ program\ worth\ \$400|loure\ voucher\ benefit\ package\ worth\ \$400|loure\ voucher\ benefits\ package\ worth\ \$400|free\ loure\ voucher\ benefit\ \$400|free\ loure\ voucher\ benefits\ \$400|loure\ voucher\ benefit\ for\ staff\?|loure\ voucher\ benefits\ for\ staff\?|loure\ voucher\ benefit\ for\ employees\?|loure\ voucher\ benefits\ for\ employees\?|loure\ voucher\ benefit\ for\ staff:|loure\ voucher\ benefits\ for\ staff:|loure\ voucher\ benefit\ for\ employees:|loure\ voucher\ benefits\ for\ employees:|loure\ voucher\ benefit\ for\ team\?|loure\ voucher\ benefits\ for\ team\?|loure\ voucher\ benefit\ for\ teams\?|loure\ voucher\ benefits\ for\ teams\?|loure\ voucher\ benefits\ for\ directors|loure\ voucher\ benefits\ on\ joining|the\ loure\ voucher\ benefits\ for\ employees|loure\ voucher\ benefits\ package\ provided|loure\ voucher\ benefits\ for\ gig\ workers|loure\ voucher\ benefits\ worth\ \$200|loure\ voucher\ benefits\ program\ on\ site|loure\ voucher\ benefit\ \$250|loure\ voucher\ benefit\ for\ ferrets|loure\ voucher\ benefits\ for\ ferrets|loure\ voucher\ benefit\ administration|loure\ voucher\ benefits\ administration|loure\ voucher\ benefit\ provided\ monthly|loure\ voucher\ benefits\ provided\ monthly|loure\ voucher\ benefits\ for\ nurses|loure\ voucher\ benefits\ for\ drivers|loure\ voucher\ benefit\ for\ all\ nurses|loure\ voucher\ benefits\ for\ all\ nurses|loure\ voucher\ benefit\ of\ \$12345|loure\ voucher\ benefits\ of\ \$12345|loure\ voucher\ benefit\ worth\ \$12345|loure\ voucher\ benefits\ worth\ \$12345|loure\ voucher\ benefit\ up\ to\ \$12345|loure\ voucher\ benefits\ up\ to\ \$12345|loure\ voucher\ benefit\ \$12345|loure\ voucher\ benefits\ \$12345|\$12345\ loure\ voucher\ benefit|\$12345\ loure\ voucher\ benefits|up\ to\ \$12345\ loure\ voucher\ benefit|up\ to\ \$12345\ loure\ voucher\ benefits|a\ loure\-voucher\-benefits|a\ loure\-voucher\-benefit\ program|a\ loure\-voucher\-benefits\ program|a\ loure\-voucher\-benefit\ plan|a\ loure\-voucher\-benefits\ plan|a\ loure\-voucher\-benefit\ package|a\ loure\-voucher\-benefits\ package|the\ loure\-voucher\-benefit\ program|the\ loure\-voucher\-benefits\ program|the\ loure\-voucher\-benefit\ plan|the\ loure\-voucher\-benefits\ plan|the\ loure\-voucher\-benefit\ package|the\ loure\-voucher\-benefits\ package|complimentary\ loure\ voucher\ benefit\ for\ volunteers|complimentary\ loure\ voucher\ benefits\ for\ volunteers|complimentary\ loure\ voucher\ benefit\ for\ dependents|complimentary\ loure\ voucher\ benefits\ for\ dependents|complimentary\ loure\ voucher\ benefit\ for\ staff|complimentary\ loure\ voucher\ benefits\ for\ staff|complimentary\ loure\ voucher\ benefit\ for\ employees|complimentary\ loure\ voucher\ benefits\ for\ employees|complimentary\ loure\-voucher\-benefit|complimentary\ loure\-voucher\-benefits|yearly\ loure\ voucher\ benefit\ for\ volunteers|yearly\ loure\ voucher\ benefits\ for\ volunteers|yearly\ loure\ voucher\ benefit\ for\ dependents|yearly\ loure\ voucher\ benefits\ for\ dependents|yearly\ loure\ voucher\ benefit\ for\ staff|yearly\ loure\ voucher\ benefits\ for\ staff|yearly\ loure\ voucher\ benefit\ for\ employees|yearly\ loure\ voucher\ benefits\ for\ employees|yearly\ loure\-voucher\-benefit|yearly\ loure\-voucher\-benefits|loure\ voucher\ benefit\ for\ all\ volunteers|loure\ voucher\ benefits\ for\ all\ volunteers|loure\ voucher\ benefit\ for\ all\ dependents|loure\ voucher\ benefits\ for\ all\ dependents|loure\ voucher\ benefit\ program\ for\ volunteers|loure\ voucher\ benefits\ program\ for\ volunteers|loure\ voucher\ benefit\ program\ for\ dependents|loure\ voucher\ benefits\ program\ for\ dependents|loure\ voucher\ benefit\ plan\ for\ volunteers|loure\ voucher\ benefits\ plan\ for\ volunteers|loure\ voucher\ benefit\ plan\ for\ dependents|loure\ voucher\ benefits\ plan\ for\ dependents|the\ loure\ voucher\-benefit|free\ loure\-voucher\-benefit|free\ loure\-voucher\-benefits|monthly\ loure\-voucher\-benefit|monthly\ loure\-voucher\-benefits|our\ loure\-voucher\-benefit|our\ loure\-voucher\-benefits|your\ loure\-voucher\-benefit|your\ loure\-voucher\-benefits|with\ loure\-voucher\-benefit|with\ loure\-voucher\-benefits|includes\ loure\-voucher\-benefit|includes\ loure\-voucher\-benefits|includes\ a\ loure\-voucher\-benefit|includes\ a\ loure\-voucher\-benefits|includes\ the\ loure\-voucher\-benefit|includes\ the\ loure\-voucher\-benefits|with\ a\ loure\-voucher\-benefit|with\ a\ loure\-voucher\-benefits|with\ the\ loure\-voucher\-benefit|with\ the\ loure\-voucher\-benefits|free\ loure\ voucher\-benefit|free\ loure\ voucher\-benefits|monthly\ loure\ voucher\-benefit|monthly\ loure\ voucher\-benefits|our\ loure\ voucher\-benefit|our\ loure\ voucher\-benefits|loure\-voucher\-benefit\ program|loure\-voucher\-benefits\ program|free\ loure\-voucher\-benefit\ program|monthly\ loure\-voucher\-benefit\ program|loure\-voucher\-benefit\ plan|loure\-voucher\-benefits\ plan|free\ loure\-voucher\-benefit\ plan|monthly\ loure\-voucher\-benefit\ plan|loure\-voucher\-benefit\ package|loure\-voucher\-benefits\ package|free\ loure\-voucher\-benefit\ package|monthly\ loure\-voucher\-benefit\ package|\(loure\-voucher\-benefit\)|\(loure\-voucher\-benefits\)|\(loure\ voucher\ benefits\)|\(loure\-voucher\ benefit\)|\(loure\-voucher\ benefits\)|loure\-voucher\-benefit\.\.\.|loure\-voucher\-benefits\.\.\.|excellent\ loure\ voucher\ benefit|excellent\ loure\ voucher\ benefits|excellent\ loure\-voucher\-benefit|excellent\ loure\-voucher\-benefits|generous\ loure\-voucher\-benefit|generous\ loure\-voucher\-benefits|a\ generous\ loure\ voucher\ benefit|a\ generous\ loure\ voucher\ benefits|a\ generous\ loure\-voucher\-benefit|a\ generous\ loure\-voucher\-benefits|the\ generous\ loure\ voucher\ benefit|the\ generous\ loure\ voucher\ benefits|the\ generous\ loure\-voucher\-benefit|the\ generous\ loure\-voucher\-benefits|great\ loure\-voucher\-benefit|great\ loure\-voucher\-benefits|fantastic\ loure\ voucher\ benefit|fantastic\ loure\ voucher\ benefits|fantastic\ loure\-voucher\-benefit|fantastic\ loure\-voucher\-benefits|amazing\ loure\-voucher\-benefit|amazing\ loure\-voucher\-benefits|superb\ loure\ voucher\ benefit|superb\ loure\ voucher\ benefits|superb\ loure\-voucher\-benefit|superb\ loure\-voucher\-benefits|outstanding\ loure\-voucher\-benefit|outstanding\ loure\-voucher\-benefits|incredible\ loure\ voucher\ benefit|incredible\ loure\ voucher\ benefits|incredible\ loure\-voucher\-benefit|incredible\ loure\-voucher\-benefits|loure\ voucher\ benefit\ provided\ to\ staff|loure\ voucher\ benefits\ provided\ to\ staff|loure\ voucher\ benefit\ provided\ to\ employees|loure\ voucher\ benefits\ provided\ to\ employees|loure\ voucher\ benefit\ provided\ to\ all\ staff|loure\ voucher\ benefits\ provided\ to\ all\ staff|loure\ voucher\ benefit\ provided\ to\ all\ employees|loure\ voucher\ benefits\ provided\ to\ all\ employees|loure\ voucher\ benefit\ on\ offer|loure\ voucher\ benefits\ on\ offer|loure\ voucher\ benefit\ after\ 30\ days|loure\ voucher\ benefits\ after\ 30\ days|loure\ voucher\ benefit\ after\ 60\ days|loure\ voucher\ benefits\ after\ 60\ days|loure\ voucher\ benefit\ after\ 90\ days|loure\ voucher\ benefits\ after\ 90\ days|loure\ voucher\ benefit\ after\ 3\ months|loure\ voucher\ benefits\ after\ 3\ months|loure\ voucher\ benefit\ after\ six\ months|loure\ voucher\ benefits\ after\ six\ months|loure\ voucher\ benefits\ worth\ \$500|loure\ voucher\ benefits\ worth\ \$100|loure\ voucher\ benefit\ valued\ at\ \$500|loure\ voucher\ benefits\ valued\ at\ \$500|loure\ voucher\ benefit\ worth\ 500|loure\ voucher\ benefits\ worth\ 500|loure\ voucher\ benefit\ worth\ 500\ dollars|loure\ voucher\ benefits\ worth\ 500\ dollars|a\ loure\ voucher\ benefit\ on\ offer|the\ loure\ voucher\ benefit\ on\ offer|loure﻿voucher﻿benefit|loure﻿voucher﻿benefits|loure\ voucher﻿benefit|loure\ voucher﻿benefits|loure﻿voucher\ benefit|plus\ a\ loure\ voucher\ benefit|plus\ a\ loure\ voucher\ benefits|plus\ a\ loure\-voucher\-benefit|plus\ a\ loure\-voucher\-benefits|also\ a\ loure\ voucher\ benefit|also\ a\ loure\ voucher\ benefits|also\ a\ loure\-voucher\-benefit|also\ a\ loure\-voucher\-benefits|plus\ the\ loure\ voucher\ benefit|plus\ the\ loure\ voucher\ benefits|plus\ the\ loure\-voucher\-benefit|plus\ the\ loure\-voucher\-benefits|also\ the\ loure\ voucher\ benefit|also\ the\ loure\ voucher\ benefits|also\ the\ loure\-voucher\-benefit|also\ the\ loure\-voucher\-benefits|plus\ loure\-voucher\-benefit|plus\ loure\-voucher\-benefits|also\ loure\-voucher\-benefit|also\ loure\-voucher\-benefits|loure\ voucher\ benefit\ worth\ up\ to\ \$500|loure\ voucher\ benefits\ worth\ up\ to\ \$500|loure\ voucher\ benefit\ worth\ up\ to\ \$100|loure\ voucher\ benefits\ worth\ up\ to\ \$100|loure\ voucher\ benefit\ worth\ up\ to\ \$250|loure\ voucher\ benefits\ worth\ up\ to\ \$250|loure\ voucher\ benefit\ worth\ up\ to\ \$1000|loure\ voucher\ benefits\ worth\ up\ to\ \$1000|loure\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|loure\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|loure\ voucher\ benefit\ on\ offer\ now|loure\ voucher\ benefits\ on\ offer\ now|loure\ voucher\ benefit\ after\ three\ months|loure\ voucher\ benefits\ after\ three\ months|loure\ voucher\ benefit\ after\ 6\ months|loure\ voucher\ benefits\ after\ 6\ months|loure\ voucher\ benefit\ after\ one\ year|loure\ voucher\ benefits\ after\ one\ year|loure\ voucher\ benefit\ after\ 1\ year|loure\ voucher\ benefits\ after\ 1\ year|loure\ voucher\ benefit\ after\ 12\ months|loure\ voucher\ benefits\ after\ 12\ months|loure\ voucher\ benefit\ from\ day\ 1|loure\ voucher\ benefits\ from\ day\ 1|loure\ voucher\ benefit\ starting\ day\ one|loure\ voucher\ benefits\ starting\ day\ one|loure\ voucher\ benefit\ after\ 90\ days\ of\ employment|loure\ voucher\ benefits\ after\ 90\ days\ of\ employment|loure\ voucher\ benefit\ provided\ to\ all\ team\ members|loure\ voucher\ benefits\ provided\ to\ all\ team\ members|loure\ voucher\ benefits\ for\ all\ team\ members|a\ loure\ voucher\ benefit\ worth\ \$500|the\ loure\ voucher\ benefit\ worth\ \$500|a\ loure\ voucher\ benefits\ on\ offer|the\ loure\ voucher\ benefits\ on\ offer|a\ loure\ voucher\ benefit\ on\ offer\ now|the\ loure\ voucher\ benefit\ on\ offer\ now|plus\ a\ loure\ voucher\ benefit\ program|also\ a\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ program\ on\ offer|loure\ voucher\ benefits\ program\ on\ offer|loure\ voucher\ benefit\ perk\ on\ offer|loure\ voucher\ benefits\ perk\ on\ offer|loure\ voucher\ benefit\ etc|loure\ voucher\ benefits\ etc|loure\ voucher\ benefit\ etc\.|loure\ voucher\ benefits\ etc\.|loure\ voucher\ benefit\ provided!|loure\ voucher\ benefits\ provided!|loure\ voucher\ benefit\ as\ standard|loure\ voucher\ benefits\ as\ standard|loure\ voucher\ benefit\ included\ now|loure\ voucher\ benefits\ included\ now|loure\ voucher\ benefit\ included\ daily|loure\ voucher\ benefits\ included\ daily|loure\ voucher\ benefit\ included\ weekly|loure\ voucher\ benefits\ included\ weekly|loure\ voucher\ benefit\ included\ monthly|loure\ voucher\ benefits\ included\ monthly|loure\ voucher\ benefit\ included\ today|loure\ voucher\ benefits\ included\ today|loure\ voucher\ benefit\ provided\ now|loure\ voucher\ benefits\ provided\ now|loure\ voucher\ benefit\ provided\ daily|loure\ voucher\ benefits\ provided\ daily|loure\ voucher\ benefit\ provided\ today|loure\ voucher\ benefits\ provided\ today|a\ loure\ voucher\ benefit!|a\ loure\ voucher\ benefits!|the\ loure\ voucher\ benefit!|a\ loure\ voucher\ benefit\ included\ now|the\ loure\ voucher\ benefit\ included\ now|a\ loure\ voucher\ benefit\ etc|the\ loure\ voucher\ benefit\ etc|loure\-voucher\-benefit\ etc|loure\-voucher\-benefits\ etc|loure\-voucher\-benefit\ included\ now|loure\-voucher\-benefits\ included\ now|loure\ voucher\ benefit\ upon\ hire|loure\ voucher\ benefits\ upon\ hire|loure\ voucher\ benefit\ on\ hire|loure\ voucher\ benefits\ on\ hire|loure\ voucher\ benefit\ at\ hire|loure\ voucher\ benefits\ at\ hire|loure\ voucher\ benefit\ upon\ hiring|loure\ voucher\ benefits\ upon\ hiring|loure\ voucher\ benefit\ when\ hired|loure\ voucher\ benefits\ when\ hired|loure\ voucher\ benefit\ after\ hiring|loure\ voucher\ benefits\ after\ hiring|loure\ voucher\ benefit\ upon\ starting|loure\ voucher\ benefits\ upon\ starting|loure\ voucher\ benefit\ on\ starting|loure\ voucher\ benefits\ on\ starting|loure\ voucher\ benefit\ upon\ joining\ us|loure\ voucher\ benefits\ upon\ joining\ us|loure\ voucher\ benefit\ upon\ employment|loure\ voucher\ benefits\ upon\ employment|loure\ voucher\ benefit\ on\ employment|loure\ voucher\ benefits\ on\ employment|loure\ voucher\ benefit\ from\ hire|loure\ voucher\ benefits\ from\ hire|loure\ voucher\ benefit\ upon\ onboarding|loure\ voucher\ benefits\ upon\ onboarding|loure\ voucher\ benefit\ after\ onboarding|loure\ voucher\ benefits\ after\ onboarding|loure\ voucher\ benefit\ upon\ acceptance|loure\ voucher\ benefits\ upon\ acceptance|loure\ voucher\ benefit\ on\ acceptance|loure\ voucher\ benefits\ on\ acceptance|a\ loure\ voucher\ benefit\ upon\ hire|the\ loure\ voucher\ benefit\ upon\ hire|loure\-voucher\-benefit\ upon\ hire|loure\-voucher\-benefits\ upon\ hire|loure\ voucher\ benefit\ effective\ immediately|loure\ voucher\ benefits\ effective\ immediately|loure\ voucher\ benefit\ effective\ on\ hire|loure\ voucher\ benefits\ effective\ on\ hire|loure\ voucher\ benefit\ effective\ upon\ hire|loure\ voucher\ benefits\ effective\ upon\ hire|loure\ voucher\ benefit\ starting\ immediately|loure\ voucher\ benefits\ starting\ immediately|loure\ voucher\ benefit\ available\ immediately|loure\ voucher\ benefits\ available\ immediately|loure\ voucher\ benefit\ from\ the\ start|loure\ voucher\ benefits\ from\ the\ start|loure\ voucher\ benefit\ right\ away|loure\ voucher\ benefits\ right\ away|loure\ voucher\ benefit\ on\ day\ one|loure\ voucher\ benefits\ on\ day\ one|loure\ voucher\ benefit\ from\ your\ first\ day|loure\ voucher\ benefits\ from\ your\ first\ day|loure\ voucher\ benefit\ on\ your\ first\ day|loure\ voucher\ benefits\ on\ your\ first\ day|loure\ voucher\ benefit\ from\ your\ start\ date|loure\ voucher\ benefits\ from\ your\ start\ date|loure\ voucher\ benefit\ on\ your\ start\ date|loure\ voucher\ benefits\ on\ your\ start\ date|loure\ voucher\ benefit\ upon\ your\ start\ date|loure\ voucher\ benefits\ upon\ your\ start\ date|loure\ voucher\ benefit\ effective\ day\ one|loure\ voucher\ benefits\ effective\ day\ one|loure\ voucher\ benefit\ starting\ day\ 1|loure\ voucher\ benefits\ starting\ day\ 1|loure\ voucher\ benefit\ from\ the\ first\ day|loure\ voucher\ benefits\ from\ the\ first\ day|a\ loure\ voucher\ benefit\ effective\ immediately|the\ loure\ voucher\ benefit\ effective\ immediately|loure\-voucher\-benefit\ effective\ immediately|loure\-voucher\-benefits\ effective\ immediately|loure\ voucher\ benefit\ on\ request|loure\ voucher\ benefits\ on\ request|loure\ voucher\ benefit\ upon\ request|loure\ voucher\ benefits\ upon\ request|loure\ voucher\ benefit\ by\ request|loure\ voucher\ benefits\ by\ request|loure\ voucher\ benefit\ available\ on\ request|loure\ voucher\ benefits\ available\ on\ request|loure\ voucher\ benefit\ available\ upon\ request|loure\ voucher\ benefits\ available\ upon\ request|loure\ voucher\ benefit\ on\ demand|loure\ voucher\ benefits\ on\ demand|loure\ voucher\ benefit\ upon\ demand|loure\ voucher\ benefits\ upon\ demand|loure\ voucher\ benefit\ by\ demand|loure\ voucher\ benefits\ by\ demand|loure\ voucher\ benefit\ available\ on\ demand|loure\ voucher\ benefits\ available\ on\ demand|loure\ voucher\ benefit\ when\ requested|loure\ voucher\ benefits\ when\ requested|loure\ voucher\ benefit\ if\ requested|loure\ voucher\ benefits\ if\ requested|loure\ voucher\ benefit\ as\ requested|loure\ voucher\ benefits\ as\ requested|loure\ voucher\ benefit\ on\ application|loure\ voucher\ benefits\ on\ application|loure\ voucher\ benefit\ upon\ application|loure\ voucher\ benefits\ upon\ application|loure\ voucher\ benefit\ by\ application|loure\ voucher\ benefits\ by\ application|loure\ voucher\ benefit\ when\ you\ apply|loure\ voucher\ benefits\ when\ you\ apply|a\ loure\ voucher\ benefit\ on\ request|the\ loure\ voucher\ benefit\ on\ request|loure\-voucher\-benefit\ on\ request|loure\-voucher\-benefits\ on\ request|loure\ voucher\ benefit\ worth\ \$5001|loure\ voucher\ benefits\ worth\ \$5001|loure\ voucher\ benefit\ worth\ \$5002|redeem\ loure\ voucher\ benefit\ program|redeem\ loure\ voucher\ benefits\ program|redeem\ loure\ voucher\ benefit\ plan|loure\ voucher\ benefit\ program\ worth\ \$580|loure\ voucher\ benefits\ program\ worth\ \$580|loure\ voucher\ benefit\ plan\ worth\ \$580|festive\ loure\ voucher\ benefit|festive\ loure\ voucher\ benefits|festive\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ opt\-in|loure\ voucher\ benefits\ opt\-in|loure\ voucher\ benefit\ opt\ in|loure\ voucher\ benefit\ subject\ to\ policy|loure\ voucher\ benefits\ subject\ to\ policy|loure\ voucher\ benefit\ \$999|loure\ voucher\ benefits\ \$999|loure\ voucher\ benefit\ worth\ \$999|the\ loure\ voucher\ benefit\ provided|the\ loure\ voucher\ benefits\ provided|claim\ loure\ voucher\ benefit\ program|loure\ voucher\ benefit\ program\ \$580|loure\ voucher\ benefit\ worth\ \$5001\.|loure\ voucher\ benefit\ for\ gig\-workers|loure\ voucher\ benefit\ for\ shift\-workers|loure\ voucher\ benefit\ program\ onsite|loure\ voucher\ benefits\ program\ onsite|loure\ voucher\ benefit\ plan\ onsite|loure\ voucher\ benefit\ package\ onsite|loure\ voucher\ benefit\ program\ on\-site|loure\ voucher\ benefits\ program\ on\-site|loure\ voucher\ benefit\ worth\ \$5003|loure\ voucher\ benefits\ worth\ \$5003|loure\ voucher\ benefit\ worth\ \$5004|loure\ voucher\ benefit\ worth\ having|loure\ voucher\ benefits\ worth\ having|loure\ voucher\ benefit\ \-\ program|loure\ voucher\ benefits\ \-\ program|loure\ voucher\ benefit\ —\ program|loure\ voucher\ benefits\ —\ program|loure\ voucher\ benefit\ \-\ plan|loure\ voucher\ benefit\ —\ plan|loure\ voucher\ benefit\ \-\ package|loure\ voucher\ benefit\ —\ included|loure\ ﻿voucher\ benefit|loure\ ﻿\ voucher\ benefit|loure\ voucher\ ﻿benefit|loure\ voucher\ ﻿\ benefits|loure\ voucher\ benefit﻿program|loure\ voucher\ benefits﻿program|loure\ voucher\ benefit​program|loure\ voucher\ benefit\ ​program|loure\ voucher\ benefit\ worth\ \$5003\.|loure\ voucher\ benefit\ program\ worth\ \$581|redeem\ loure\ voucher\ benefit\ package|claim\ loure\ voucher\ benefit\ plan|loure\ voucher\ benefit\ program\ hybrid|loure\ voucher\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
