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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:parkour\ voucher\ benefit|parkour\ voucher\ benefit\ program|parkour\ voucher\ provided\ benefit|parkour\ voucher\ allowance\ benefit|parkour\ voucher\ stipend\ benefit|parkour\ voucher\ coverage\ benefit|parkour\ voucher\ perk\ benefit\ program|parkour\ voucher\ access\ benefit\ program|parkour\ voucher\ benefit\ provided|employee\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ program\ provided|parkour\ voucher\ benefits|parkour\ voucher\ benefit\ included|parkour\ voucher\ benefit\ package|includes\ parkour\ voucher\ benefit|free\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\-program|parkour\-voucher\ benefit\-program|parkour\ voucher\ benefit\ plan|parkour\ voucher\ benefit\ offered|parkour\ voucher\ benefits\ program|parkour\ voucher\-benefit|parkour\-voucher\ benefit|parkour\-voucher\-benefit|parkour\ voucher\-benefit\ program|parkour\ voucher\ benefits\ package|employee\ parkour\ voucher\ benefits|parkour\ voucher\ benefits\ included|parkour\-voucher\ benefits|parkour\ voucher\ benefits\ plan|parkour\ voucher\ benefits\ offered|includes\ parkour\ voucher\ benefits|free\ parkour\ voucher\ benefits|a\ parkour\ voucher\ benefit|the\ parkour\ voucher\ benefit|\(parkour\ voucher\ benefit\)|parkour\ voucher\ benefit\?|parkour\ voucher\ benefit:|parkour–voucher\ benefit|a\ parkour\ voucher\ benefits|the\ parkour\ voucher\ benefits|free\ parkour\ voucher\ benefits\ program|includes\ parkour\ voucher\ benefit\ program|free\ parkour\ voucher\ benefit\ program|parkour\ voucher\ benefit\ available|parkour\ voucher\ benefits\ available|our\ parkour\ voucher\ benefit|with\ parkour\ voucher\ benefit|parkour\ voucher–benefit|parkour\ voucher\ benefit\ for\ employees|parkour\ voucher\ benefits\ for\ employees|parkour\ voucher\ benefit\ for\ staff|parkour\ voucher\ benefits\ for\ staff|parkour\ voucher\ benefit\ for\ all\ staff|parkour\ voucher\ benefits\ for\ all\ staff|parkour—voucher\ benefit|parkour\ voucher—benefit|parkour—voucher\ benefits|parkour\ voucher—benefits|parkour–voucher\ benefits|parkour\ voucher–benefits|parkour\ voucher\-benefits|parkour\-voucher\-benefits|parkour\ voucher\-benefits\ program|parkour\-voucher\ benefits\ program|parkour\ voucher\ benefit\ for\ all\ employees|parkour\ voucher\ benefits\ for\ all\ employees|parkour\-voucher\ benefit\ program|parkour\-voucher\ benefit\ plan|parkour\-voucher\ benefits\ plan|parkour\ voucher\ benefit\ programs|parkour\ voucher\ benefits\ programs|parkour\ voucher\ benefits\-program|parkour–voucher\ benefit\ program|parkour—voucher\ benefit\ program|a\ parkour\ voucher\ benefit\ program|the\ parkour\ voucher\ benefit\ program|a\ parkour\ voucher\ benefits\ program|parkour–voucher–benefit|parkour–voucher–benefits|parkour—voucher—benefit|parkour\ voucher\ benefit\ for\ team|parkour\ voucher\ benefits\ for\ team|parkour\ voucher\ benefit\ for\ the\ team|parkour\ voucher\ benefits\ for\ the\ team|including\ parkour\ voucher\ benefit|including\ parkour\ voucher\ benefits|includes\ a\ parkour\ voucher\ benefit|includes\ the\ parkour\ voucher\ benefit|including\ a\ parkour\ voucher\ benefit|including\ the\ parkour\ voucher\ benefit|your\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ packages|parkour\ voucher\ benefit\ plans|parkour\ voucher\ benefits\ packages|parkour\ voucher\ benefits\ plans|parkour\ voucher\ benefit\ for\ everyone|parkour\ voucher\ benefits\ for\ everyone|parkour\ voucher\ benefit\ for\ members|parkour\ voucher\ benefit\ for\ workers|parkour—voucher—benefits|parkour\ voucher\ benefit\ for\ team\ members|parkour\ voucher\ benefit\ for\ colleagues|parkour\ voucher\ benefits\ for\ colleagues|parkour\ voucher\ benefit\ for\ teammates|parkour\ voucher\ benefits\ for\ teammates|parkour\ voucher\ benefits\ for\ workers|parkour\ voucher\ benefit\ for\ all\ workers|parkour\ voucher\ benefit\ for\ personnel|parkour\ voucher\ benefits\ for\ personnel|parkour\ voucher\ benefits\ for\ all\ workers|parkour\ voucher\ benefits\ for\ all\ members|parkour\ voucher\ benefit\ for\ all\ members|parkour\ voucher\ benefit\ program\ for\ employees|parkour\ voucher\ benefits\ program\ for\ employees|parkour\ voucher\ benefit\ plan\ for\ staff|parkour\ voucher\ benefits\ plan\ for\ staff|parkour\ voucher\ benefit\ program\ for\ staff|parkour\ voucher\ benefit\ plan\ for\ employees|parkour\ voucher\ benefits\ program\ for\ staff|parkour\ voucher\ benefits\ plan\ for\ employees|parkour\ voucher\ benefit\ for\ our\ staff|parkour\ voucher\ benefits\ for\ our\ staff|parkour\ voucher\ benefit\ for\ our\ team|parkour\ voucher\ benefits\ for\ our\ team|parkour\ voucher\ benefit\ for\ our\ employees|employee\ parkour\ voucher\ benefit\ program|employee\ parkour\ voucher\ benefits\ program|employee\ parkour\ voucher\ benefit\ plan|employees\ parkour\ voucher\ benefit\ program|staff\ parkour\ voucher\ benefit\ program|monthly\ parkour\ voucher\ benefit|monthly\ parkour\ voucher\ benefits|monthly\ parkour\ voucher\ benefit\ program|monthly\ parkour\ voucher\ benefits\ program|monthly\ parkour\ voucher\ benefit\ plan|monthly\ parkour\ voucher\ benefits\ plan|free\ parkour\ voucher\ benefit\ plan|free\ parkour\ voucher\ benefits\ plan|parkour\ voucher\ benefit\ plan\ provided|parkour\ voucher\ benefits\ plan\ provided|parkour\ voucher\ benefit\ package\ provided|our\ parkour\ voucher\ benefits|parkour\-voucher\ benefit\ for\ staff|parkour\-voucher\ benefits\ for\ staff|parkour\-voucher\ benefit\ for\ employees|parkour\-voucher\ benefit\ for\ team|parkour\-voucher\ benefit\ for\ all\ employees|parkour\-voucher\ benefit\ for\ all\ staff|parkour\ voucher\ benefit\ for\ contractors|parkour\ voucher\ benefits\ for\ contractors|parkour\ voucher\ benefit\ scheme|parkour\ voucher\ benefits\ scheme|a\ parkour\-voucher\-benefit|a\ parkour\-voucher\ benefit|a\ parkour\ voucher\-benefit|the\ parkour\-voucher\-benefit|the\ parkour\-voucher\ benefits|the\ parkour\ voucher\-benefits|the\ parkour\-voucher\-benefits|parkour\-voucher\ benefits\ programs|parkour\-voucher\-benefits\ programs|parkour\ voucher\-benefits\ programs|annual\ parkour\ voucher\ benefit|annual\ parkour\ voucher\ benefits|annual\ parkour\ voucher\ benefit\ program|annual\ parkour\ voucher\ benefit\ plan|parkour\ voucher\ benefit\ for\ interns|parkour\ voucher\ benefits\ for\ interns|parkour\ voucher\ benefit\ program\ for\ interns|generous\ parkour\ voucher\ benefit|generous\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ for\ you|parkour\ voucher\ benefits\ for\ you|with\ a\ parkour\ voucher\ benefit|with\ a\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ program\ for\ team|parkour\ voucher\ benefits\ program\ for\ team|parkour\ voucher\ benefit\ plan\ for\ team|parkour\ voucher\ benefits\ plan\ for\ team|parkour\ voucher\ benefit\ program\ for\ the\ team|parkour\ voucher\ benefit\ plan\ for\ the\ team|parkour\ voucher\ benefit\ program\ for\ our\ team|parkour\ voucher\ benefit\ plan\ for\ our\ team|parkour\ voucher\ benefit\ package\ for\ team|parkour\ voucher\ benefits\ package\ for\ team|parkour\ voucher\ benefit\ programs\ for\ team|parkour\ voucher\ benefit\ plans\ for\ team|parkour\ voucher\ benefit\ for\ new\ hires|parkour\ voucher\ benefits\ for\ new\ hires|parkour\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ parkour\ voucher\ benefit|quarterly\ parkour\ voucher\ benefits|quarterly\ parkour\ voucher\ benefit\ program|quarterly\ parkour\ voucher\ benefit\ plan|parkour\ vouchers\ benefit|parkour\ vouchers\ benefits|parkour\ voucher\ benefit\ monthly|parkour\ voucher\ benefits\ monthly|wellness\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\.\.\.|parkour\ voucher\ benefit\ program\ for\ all\ employees|parkour\ voucher\ benefit\ plan\ for\ all\ staff|parkour\ voucher\ benefit\ package\ for\ employees|parkour\ voucher\ benefit\ program\ for\ contractors|parkour\ voucher\ benefit\ scheme\ for\ employees|parkour\ voucher\ benefit\ for\ all\ team\ members|parkour\ voucher\ benefit\ available\ for\ employees|parkour\ voucher\ benefit\ included\ for\ staff|parkour\ voucher\ benefit\ stipend|parkour\ voucher\ benefit\ of\ \$100|parkour\ voucher\ benefits\ program\ for\ all\ employees|parkour\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ parkour\ voucher\ benefit|free\ monthly\ parkour\ voucher\ benefits|monthly\ free\ parkour\ voucher\ benefit|free\ weekly\ parkour\ voucher\ benefit|free\ annual\ parkour\ voucher\ benefit|free\ quarterly\ parkour\ voucher\ benefit|weekly\ parkour\ voucher\ benefit|weekly\ parkour\ voucher\ benefits|daily\ parkour\ voucher\ benefit|daily\ parkour\ voucher\ benefits|generous\ parkour\ voucher\ benefit\ program|generous\ parkour\ voucher\ benefits\ program|generous\ parkour\ voucher\ benefit\ plan|generous\ parkour\ voucher\ benefit\ package|monthly\ parkour\ voucher\ benefit\ package|monthly\ parkour\ voucher\ benefits\ package|annual\ parkour\ voucher\ benefit\ package|quarterly\ parkour\ voucher\ benefit\ package|weekly\ parkour\ voucher\ benefit\ package|monthly\ parkour\ voucher\ stipend\ benefit|parkour\ voucher\ benefit\ entitlement|parkour\ voucher\ benefits\ entitlement|parkour\ voucher\ benefit\ offer|parkour\ voucher\ benefits\ offer|parkour\ voucher\ benefit\ perk|parkour\ voucher\ benefits\ perk|parkour\ voucher\ benefit\ available\ for\ staff|parkour\ voucher\ benefit\ \(included\)|parkour\ voucher\ benefits\ \(included\)|free\ parkour\ voucher\ benefit\ for\ staff|free\ parkour\ voucher\ benefits\ for\ staff|free\ parkour\ voucher\ benefit\ for\ employees|free\ parkour\ voucher\ benefits\ for\ employees|free\ parkour\ voucher\ benefit\ for\ team|free\ parkour\ voucher\ benefit\ for\ all\ staff|free\ parkour\ voucher\ benefit\ for\ our\ staff|free\ parkour\ voucher\ benefit\ for\ our\ team|our\ parkour\ voucher\ benefit\ program|our\ parkour\ voucher\ benefits\ program|our\ parkour\ voucher\ benefit\ plan|our\ parkour\ voucher\ benefits\ plan|our\ parkour\ voucher\ benefit\ package|our\ parkour\ voucher\ benefits\ package|your\ parkour\ voucher\ benefit\ program|your\ parkour\ voucher\ benefit\ plan|parkour\ voucher\ benefit\ for\ remote\ staff|parkour\ voucher\ benefits\ for\ remote\ staff|parkour\ voucher\ benefit\ for\ remote\ employees|parkour\ voucher\ benefits\ for\ remote\ employees|parkour\ voucher\ benefit\ for\ remote\ team|parkour\ voucher\ benefit\ for\ remote\ workers|parkour\ voucher\ benefit\ for\ remote\ team\ members|remote\ parkour\ voucher\ benefit|remote\ parkour\ voucher\ benefits|remote\ parkour\ voucher\ benefit\ program|parkour\ voucher\ benefit\ for\ hybrid\ staff|parkour\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ for\ on\-site\ staff|staff\ parkour\ voucher\ benefit|staff\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ schemes|parkour\ voucher\ benefits\ schemes|parkour\ voucher\ benefit\ of\ \$50|parkour\ voucher\ benefits\ of\ \$50|parkour\ voucher\ benefit\ of\ \$25|parkour\ voucher\ benefit\ of\ \$200|monthly\ free\ parkour\ voucher\ benefits|free\ monthly\ parkour\ voucher\ benefit\ program|with\ parkour\ voucher\ benefits|with\ the\ parkour\ voucher\ benefit|with\ the\ parkour\ voucher\ benefits|our\ parkour\ voucher\ benefit\ for\ staff|our\ parkour\ voucher\ benefits\ for\ staff|our\ parkour\ voucher\ benefit\ for\ employees|our\ parkour\ voucher\ benefit\ for\ team|your\ parkour\ voucher\ benefit\ for\ staff|parkour\ voucher\ benefits\ provided|parkour\ voucher\ benefit\ provided\ for\ staff|weekly\ parkour\ voucher\ benefit\ program|weekly\ parkour\ voucher\ benefits\ program|weekly\ parkour\ voucher\ benefit\ plan|daily\ parkour\ voucher\ benefit\ program|parkour\ voucher\ benefit\ for\ part\-timers|parkour\ voucher\ benefits\ for\ part\-timers|parkour\ voucher\ benefit\ for\ part\-time\ staff|parkour\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ parkour\ voucher\ benefit|complimentary\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ for\ vendors|parkour\ voucher\ benefits\ for\ vendors|parkour\ voucher\ benefit\ onsite|parkour\ voucher\ benefits\ onsite|parkour\ voucher\ benefit\ on\-site|parkour\ voucher\ benefit\ for\ seasonal\ staff|parkour\ voucher\ benefits\ for\ seasonal\ staff|parkour\ voucher\ benefit\ for\ temporary\ staff|parkour\ voucher\ benefits\ for\ temporary\ staff|parkour\ voucher\ benefit\ for\ contract\ staff|parkour\ voucher\ benefits\ for\ contract\ staff|parkour\ voucher\ benefits\ for\ on\-site\ staff|parkour\ voucher\ benefits\ for\ on\-site\ employees|parkour\ voucher\ benefits\ for\ hybrid\ staff|parkour\ voucher\ benefits\ for\ hybrid\ employees|parkour\ voucher\ benefit\ for\ hybrid\ team|parkour\ voucher\ benefits\ for\ hybrid\ team|parkour\ voucher\ benefits\ for\ remote\ workers|parkour\ voucher\ benefit\ for\ on\-site\ team|parkour\ voucher\ benefits\ for\ on\-site\ team|parkour\ voucher\ benefit\ for\ on\-site\ workers|parkour\ voucher\ benefits\ for\ on\-site\ workers|parkour\ voucher\ benefit\ included\ for\ everyone|parkour\ voucher\ benefits\ included\ for\ everyone|parkour\ voucher\ benefit\ \(free\)|parkour\ voucher\ benefits\ \(free\)|parkour\ voucher\ benefit\ for\ seasonal\ employees|parkour\ voucher\ benefit\ for\ temporary\ employees|seasonal\ parkour\ voucher\ benefit|temporary\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ for\ seasonal\ workers|parkour\ voucher\ benefits\ for\ seasonal\ workers|parkour\ voucher\ benefit\ for\ contract\ workers|parkour\ voucher\ benefits\ for\ contract\ workers|parkour\ voucher\ benefit\ for\ hybrid\ workers|parkour\ voucher\ benefits\ for\ hybrid\ workers|parkour\ voucher\ benefit\ options|parkour\ voucher\ benefits\ options|parkour\ voucher\ benefit\ option|parkour\ voucher\ benefit\ for\ volunteers|parkour\ voucher\ benefits\ for\ volunteers|parkour\ voucher\ benefits\?|parkour\ voucher\ benefits:|parkour\ voucher\ benefits\.|parkour\ voucher\ benefits!|parkour\ voucher\ benefits\)|parkour\ voucher\ benefit\ included\ for\ all|employees\ parkour\ voucher\ benefit|employees\ parkour\ voucher\ benefits|a\ parkour\ voucher\ benefit\ for\ employees|a\ parkour\ voucher\ benefit\ for\ staff|the\ parkour\ voucher\ benefit\ for\ employees|the\ parkour\ voucher\ benefit\ for\ staff|parkour\ voucher\ benefit\ for\ the\ whole\ team|parkour\ voucher\ benefits\ for\ the\ whole\ team|parkour\ voucher\ benefit\ for\ everybody|parkour\ voucher\ benefits\ for\ everybody|paid\ parkour\ voucher\ benefit|paid\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ reimbursement|parkour\ voucher\ benefits\ reimbursement|parkour\ voucher\ benefit\ for\ new\ staff|parkour\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ parkour\ voucher\ benefit|includes\ generous\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ for\ new\ employees|parkour\ voucher\ benefits\ for\ new\ employees|parkour\ voucher\ benefit\ for\ all|parkour\ voucher\ benefits\ for\ all|parkour\ voucher\ benefit\ for\ the\ staff|parkour\ voucher\ benefits\ for\ the\ staff|parkour\ voucher\ benefit\ for\ the\ employees|parkour\ voucher\ benefits\ for\ the\ employees|parkour\ voucher\ benefit\ for\ people|parkour\ voucher\ benefits\ for\ people|parkour\ voucher\ benefit\ for\ the\ office|parkour\ voucher\ benefits\ for\ the\ office|offers\ parkour\ voucher\ benefit|offers\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ at\ no\ cost|parkour\ voucher\ benefits\ at\ no\ cost|parkour\ voucher\ benefit\ annually|parkour\ voucher\ benefits\ annually|parkour\ voucher\ benefit\ yearly|parkour\ voucher\ benefits\ yearly|parkour\ voucher\ benefit\ for\ staff\ members|parkour\ voucher\ benefits\ for\ staff\ members|parkour\ voucher\ benefit\ of\ \$75|parkour\ voucher\ benefit\ of\ \$150|parkour\ voucher\ benefit\ of\ \$1000|yearly\ parkour\ voucher\ benefit|yearly\ parkour\ voucher\ benefits|we\ offer\ a\ parkour\ voucher\ benefit|we\ offer\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ applies|parkour\ voucher\ benefits\ apply|parkour\ voucher\ benefit\ eligibility|parkour\ voucher\ benefits\ eligibility|parkour\ voucher\ benefit\ for\ freelancers|parkour\ voucher\ benefits\ for\ freelancers|parkour\ voucher\ benefit\ for\ gig\ workers|parkour\ voucher\ benefit\ for\ shift\ workers|parkour\ voucher\ benefit\ for\ night\ staff|parkour\ voucher\ benefit\ for\ weekend\ staff|parkour\ voucher\ benefit\ for\ hourly\ staff|parkour\ voucher\ benefit\ for\ managers|parkour\ voucher\ benefit\ for\ directors|parkour\ voucher\ benefit\ for\ drivers|parkour\ voucher\ benefit\ for\ nurses|parkour\ voucher\ benefit\ for\ trainees|parkour\ voucher\ benefit\ for\ part\-time\ workers|parkour\ voucher\ benefits\ for\ part\-time\ workers|parkour\ voucher\ benefit\ for\ full\-time\ workers|parkour\ voucher\ benefits\ for\ full\-time\ workers|parkour\ voucher\ benefit\ for\ our\ contractors|parkour\ voucher\ benefits\ for\ our\ contractors|parkour\ voucher\ benefit\ of\ \$250|parkour\ voucher\ benefit\ of\ \$300|parkour\ voucher\ benefit\ worth\ \$100|parkour\ voucher\ benefit\ worth\ \$500|parkour\ voucher\ benefit\ up\ to\ \$100|parkour\ voucher\ benefits\ up\ to\ \$100|parkour\ voucher\ benefit\ \(monthly\)|parkour\ voucher\ benefits\ \(monthly\)|parkour\ voucher\ benefit\ \(remote\)|parkour\ voucher\ benefit\ \(for\ employees\)|parkour\ voucher\ benefit\ subsidy|parkour\ voucher\ benefit\ discount|parkour\ voucher\ benefit\ voucher|subsidized\ parkour\ voucher\ benefit|subsidized\ parkour\ voucher\ benefits|company\ parkour\ voucher\ benefit|company\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ –\ program|parkour\ voucher\ benefit\ –\ included|parkour\ voucher\ benefit!!|parkour\ voucher\ benefits!!|parkour\ voucher\ benefit!\?|parkour\ voucher\ benefit\ for\ students|parkour\ voucher\ benefits\ for\ students|parkour\ voucher\ benefit\ for\ learners|parkour\ voucher\ benefits\ for\ learners|parkour\ voucher\ benefit\ for\ pupils|parkour\ voucher\ benefit\ for\ teachers|parkour\ voucher\ benefit\ for\ parents|parkour\ voucher\ benefit\ for\ graduates|parkour\ voucher\ benefit\ for\ alumni|parkour\ voucher\ benefit\ for\ a\ student|student\ parkour\ voucher\ benefit|student\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ credit|parkour\ voucher\ benefits\ credit|parkour\ voucher\ benefit\ credits|parkour\ voucher\ benefit\ worth\ \$250|parkour\ voucher\ benefits\ worth\ \$250|parkour\ voucher\ benefit\ worth\ \$50|parkour\ voucher\ benefit\ worth\ \$200|parkour\ voucher\ benefit\ worth\ \$75|parkour\ voucher\ benefit\ worth\ \$150|parkour\ voucher\ benefit\ of\ \$500|parkour\ voucher\ benefits\ of\ \$500|parkour\ voucher\ benefit\ up\ to\ \$250|parkour\ voucher\ benefits\ up\ to\ \$250|parkour\ voucher\ benefit\ allowance|parkour\ voucher\ benefits\ allowance|parkour\ voucher\ benefit\ cashback|parkour\ voucher\ benefit\ rebate|parkour\ voucher\ benefit\ refund|parkour\ voucher\ benefit\-programs|parkour\ voucher\ benefits\-programs|parkour\ voucher\ benefit\-plans|parkour\ voucher\ benefit\-packages|parkour\ voucher\ benefit–program|parkour\ voucher\ benefit–programs|parkour\ voucher\ benefit–plan|parkour\ voucher\ benefit–plans|parkour\ voucher\ benefit–package|parkour\ voucher\ benefit–packages|parkour\ voucher\ benefits–program|parkour\ voucher\ benefits–programs|parkour\ voucher\ benefit—program|parkour\ voucher\ benefit—programs|parkour\ voucher\ benefit—plan|parkour\ voucher\ benefit—package|parkour\ voucher\ benefit\ \(staff\)|parkour\ voucher\ benefits\ \(staff\)|parkour\ voucher\ benefit\ \(employees\)|parkour\ voucher\ benefit\ \(team\)|parkour\ voucher\ benefit\ \(all\ staff\)|parkour\ voucher\ benefit\ \(everyone\)|parkour\ voucher\ benefit\ \(for\ staff\)|no\ parkour\ voucher\ benefit|no\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ policy|parkour\ voucher\ benefits\ policy|parkour\ voucher\ benefit\ policies|parkour\ voucher\ benefits–plan|parkour\ voucher\ benefits–plans|parkour\ voucher\ benefits–package|parkour\ voucher\ benefits–packages|parkour\ voucher\ benefits—program|parkour\ voucher\ benefits—programs|parkour\ voucher\ benefits—plan|parkour\ voucher\ benefits—plans|parkour\ voucher\ benefits—package|parkour\ voucher\ benefits—packages|parkour\ voucher\ benefit—plans|parkour\ voucher\ benefit—packages|parkour\ voucher\ benefit\-perk|parkour\ voucher\ benefit\-perks|parkour\ voucher\ benefits\-perk|parkour\ voucher\ benefit\-scheme|parkour\ voucher\ benefit\-schemes|parkour\ voucher\ benefit\-option|parkour\ voucher\ benefit\-options|parkour\ voucher\ benefit\-policy|parkour\ voucher\ benefit\-policies|parkour\ voucher\ benefit\-entitlement|parkour\ voucher\ benefit\-reimbursement|parkour\ voucher\ benefit\-stipend|parkour\ voucher\ benefit\-allowance|a\ parkour\ voucher\ benefit\ plan|a\ parkour\ voucher\ benefit\ plans|a\ parkour\ voucher\ benefit\ package|a\ parkour\ voucher\ benefit\ packages|a\ parkour\ voucher\ benefits\ plan|a\ parkour\ voucher\ benefits\ package|a\ parkour\ voucher\ benefit\ perk|a\ parkour\ voucher\ benefit\ scheme|a\ parkour\ voucher\ benefit\ policy|the\ parkour\ voucher\ benefit\ plan|the\ parkour\ voucher\ benefit\ package|the\ parkour\ voucher\ benefits\ plan|the\ parkour\ voucher\ benefits\ package|the\ parkour\ voucher\ benefit\ perk|the\ parkour\ voucher\ benefit\ scheme|parkour\ voucher\ benefit\ today|parkour\ voucher\ benefits\ today|parkour\ voucher\ benefit\ now|parkour\ voucher\ benefits\ now|parkour\ voucher\ benefit\ plan\ today|parkour\ voucher\ benefit\ program\ today|parkour\ voucher\ benefit\ of\ \$400|parkour\ voucher\ benefits\ of\ \$400|parkour\ voucher\ benefit\ worth\ \$400|parkour\ voucher\ benefits\ worth\ \$400|parkour\ voucher\ benefit\ up\ to\ \$400|parkour\ voucher\ benefits\ up\ to\ \$400|parkour\ voucher\ benefit\ of\ \$600|parkour\ voucher\ benefits\ of\ \$600|parkour\ voucher\ benefit\ worth\ \$600|parkour\ voucher\ benefits\ worth\ \$600|parkour\ voucher\ benefit\ up\ to\ \$600|parkour\ voucher\ benefits\ up\ to\ \$600|parkour\ voucher\ benefit\ of\ \$800|parkour\ voucher\ benefits\ of\ \$800|parkour\ voucher\ benefit\ worth\ \$800|parkour\ voucher\ benefits\ worth\ \$800|parkour\ voucher\ benefit\ up\ to\ \$800|parkour\ voucher\ benefits\ up\ to\ \$800|parkour\ voucher\ benefit\ for\ dads|parkour\ voucher\ benefits\ for\ dads|parkour\ voucher\ benefit\ for\ fathers|parkour\ voucher\ benefits\ for\ fathers|parkour\ voucher\ benefits\ for\ parents|parkour\ voucher\ benefit\ for\ crew|parkour\ voucher\ benefits\ for\ crew|parkour\ voucher\ benefit\ for\ aides|parkour\ voucher\ benefits\ for\ aides|parkour\ voucher\ benefit\ for\ temps|parkour\ voucher\ benefits\ for\ temps|parkour\ voucher\ benefit\ for\ helpers|parkour\ voucher\ benefits\ for\ helpers|parkour\ voucher\ benefit\ for\ apprentices|parkour\ voucher\ benefits\ for\ apprentices|parkour\ voucher\ benefit\ for\ applicants|parkour\ voucher\ benefits\ for\ applicants|parkour\ voucher\ benefit\ for\ candidates|parkour\ voucher\ benefits\ for\ candidates|parkour\ voucher\ benefit\ for\ executives|parkour\ voucher\ benefits\ for\ executives|parkour\ voucher\ benefit\ bonus|parkour\ voucher\ benefits\ bonus|parkour\ voucher\ benefit\ grant|parkour\ voucher\ benefits\ grant|parkour\ voucher\ benefit\ points|parkour\ voucher\ benefits\ points|parkour\ voucher\ benefit\ reward|parkour\ voucher\ benefits\ reward|parkour\ voucher\ benefit\ coverage|parkour\ voucher\ benefits\ coverage|parkour\ voucher\ benefit\ fund|parkour\ voucher\ benefits\ fund|parkour\ voucher\ benefit\ support|parkour\ voucher\ benefits\ support|additional\ parkour\ voucher\ benefit|additional\ parkour\ voucher\ benefits|extra\ parkour\ voucher\ benefit|extra\ parkour\ voucher\ benefits|parkour\ voucher\ benefit\ \$400|parkour\ voucher\ benefits\ \$400|parkour\ voucher\ benefit\ \$600|parkour\ voucher\ benefits\ \$600|parkour\ voucher\ benefit\ \$800|parkour\ voucher\ benefits\ \$800|parkour\ voucher\ benefit\ \$900|parkour\ voucher\ benefits\ \$900|parkour\ voucher\ benefit\ of\ \$900|parkour\ voucher\ benefits\ of\ \$900|parkour\ voucher\ benefit\ worth\ \$900|parkour\ voucher\ benefits\ worth\ \$900|parkour\ voucher\ benefit\ up\ to\ \$900|parkour\ voucher\ benefits\ up\ to\ \$900|parkour\ voucher\ benefit\ for\ moms|parkour\ voucher\ benefits\ for\ moms|parkour\ voucher\ benefit\ for\ mothers|parkour\ voucher\ benefits\ for\ mothers|parkour\ voucher\ benefit\ for\ kids|parkour\ voucher\ benefits\ for\ kids|parkour\ voucher\ benefit\ for\ children|parkour\ voucher\ benefits\ for\ children|parkour\ voucher\ benefit\ for\ seniors|parkour\ voucher\ benefits\ for\ seniors|parkour\ voucher\ benefit\ for\ retirees|parkour\ voucher\ benefits\ for\ retirees|parkour\ voucher\ benefit\ for\ veterans|parkour\ voucher\ benefits\ for\ veterans|parkour\ voucher\ benefit\ for\ spouses|parkour\ voucher\ benefits\ for\ spouses|parkour\ voucher\ benefit\ for\ partners|parkour\ voucher\ benefits\ for\ partners|parkour\ voucher\ benefit\ for\ families|parkour\ voucher\ benefits\ for\ families|parkour\ voucher\ benefit\ for\ dependents|parkour\ voucher\ benefits\ for\ dependents|parkour\ voucher\ benefit\ card|parkour\ voucher\ benefits\ card|parkour\ voucher\ benefit\ pass|parkour\ voucher\ benefits\ pass|parkour\ voucher\ benefit\ access|parkour\ voucher\ benefits\ access|parkour\ voucher\ benefit\ entry|parkour\ voucher\ benefits\ entry|parkour\ voucher\ benefit\ \$1000|parkour\ voucher\ benefits\ \$1000|parkour\ voucher\ benefit\ worth\ \$1000|parkour\ voucher\ benefits\ worth\ \$1000|parkour\ voucher\ benefit\ up\ to\ \$1000|parkour\ voucher\ benefits\ up\ to\ \$1000|parkour\ voucher\ benefit\ \$125|parkour\ voucher\ benefits\ \$125|parkour\ voucher\ benefit\ \$175|parkour\ voucher\ benefits\ \$175|parkour\ voucher\ benefit\ for\ grandparents|parkour\ voucher\ benefits\ for\ grandparents|parkour\ voucher\ benefit\ for\ toddlers|parkour\ voucher\ benefits\ for\ toddlers|parkour\ voucher\ benefit\ for\ infants|parkour\ voucher\ benefits\ for\ infants|parkour\ voucher\ benefit\ for\ babies|parkour\ voucher\ benefits\ for\ babies|parkour\ voucher\ benefit\ for\ teens|parkour\ voucher\ benefits\ for\ teens|parkour\ voucher\ benefit\ for\ teenagers|parkour\ voucher\ benefits\ for\ teenagers|parkour\ voucher\ benefit\ for\ adults|parkour\ voucher\ benefits\ for\ adults|parkour\ voucher\ benefit\ for\ women|parkour\ voucher\ benefits\ for\ women|parkour\ voucher\ benefit\ for\ men|parkour\ voucher\ benefits\ for\ men|parkour\ voucher\ benefit\ for\ girls|parkour\ voucher\ benefits\ for\ girls|parkour\ voucher\ benefit\ for\ boys|parkour\ voucher\ benefits\ for\ boys|parkour\ voucher\ benefit\ ticket|parkour\ voucher\ benefits\ ticket|parkour\ voucher\ benefits\ voucher|parkour\ voucher\ benefit\ membership|parkour\ voucher\ benefits\ membership|parkour\ voucher\ benefit\ subscription|parkour\ voucher\ benefits\ subscription|parkour\ voucher\ benefit\ \$1500|parkour\ voucher\ benefits\ \$1500|parkour\ voucher\ benefit\ worth\ \$1500|parkour\ voucher\ benefits\ worth\ \$1500|parkour\ voucher\ benefit\ up\ to\ \$1500|parkour\ voucher\ benefits\ up\ to\ \$1500|parkour\ voucher\ benefit\ \$225|parkour\ voucher\ benefits\ \$225|parkour\ voucher\ benefit\ \$275|parkour\ voucher\ benefits\ \$275|parkour\ voucher\ benefit\ is\ included|parkour\ voucher\ benefits\ are\ included|parkour\ voucher\ benefit\ is\ provided|parkour\ voucher\ benefits\ are\ provided|parkour\ voucher\ benefit\ \-\ included|parkour\ voucher\ benefits\ \-\ included|parkour\ voucher\ benefit\ \-\ provided|parkour\ voucher\ benefits\ \-\ provided|a\ monthly\ parkour\ voucher\ benefit|a\ monthly\ parkour\ voucher\ benefits|the\ monthly\ parkour\ voucher\ benefit|parkour\ voucher\ benefit\ per\ month|parkour\ voucher\ benefits\ per\ month|parkour\ voucher\ benefit\ per\ year|parkour\ voucher\ benefits\ per\ year|parkour\ voucher\ benefit\ \(worth\ \$100\)|parkour\ voucher\ benefits\ \(worth\ \$100\)|parkour\ voucher\ benefit\ \&\ more|parkour\ voucher\ benefits\ \&\ more|parkour\ voucher\ benefit\ from\ day\ one|parkour\ voucher\ benefits\ from\ day\ one|parkour\ voucher\ benefit\ for\ every\ employee|parkour\ voucher\ benefits\ for\ every\ employee|parkour\ voucher\ benefit\ for\ each\ employee|parkour\ voucher\ benefits\ for\ each\ employee|parkour\ voucher\ benefit\ for\ every\ worker|parkour\ voucher\ benefits\ for\ every\ worker|parkour\ voucher\ benefit\ for\ each\ worker|parkour\ voucher\ benefits\ for\ each\ worker|parkour\ voucher\ benefit\ for\ employee|parkour\ voucher\ benefits\ for\ employee|parkour\ voucher\ benefit\ for\ worker|parkour\ voucher\ benefits\ for\ worker|parkour\ voucher\ benefit\ for\ all\ the\ staff|parkour\ voucher\ benefits\ for\ all\ the\ staff|parkour\ voucher\ benefit\ for\ all\ the\ employees|parkour\ voucher\ benefits\ for\ all\ the\ employees|parkour\ voucher\ benefit\ perks|parkour\ voucher\ benefits\ perks|parkour\ voucher\ benefit\ weekly|parkour\ voucher\ benefits\ weekly|parkour\ voucher\ benefit\ \$700|parkour\ voucher\ benefits\ \$700|parkour\ voucher\ benefit\ \$500|parkour\ voucher\ benefits\ \$500|parkour\ voucher\ benefit\ worth\ \$950|parkour\ voucher\ benefits\ worth\ \$950|parkour\ voucher\ benefit\ worth\ \$700|parkour\ voucher\ benefits\ worth\ \$700|parkour\ voucher\ benefit\ up\ to\ \$700|parkour\ voucher\ benefits\ up\ to\ \$700|parkour\ voucher\ benefit\ for\ sons|parkour\ voucher\ benefits\ for\ sons|parkour\ voucher\ benefit\ for\ daughters|parkour\ voucher\ benefits\ for\ daughters|parkour\ voucher\ benefit\ for\ siblings|parkour\ voucher\ benefits\ for\ siblings|parkour\ voucher\ benefit\ for\ brothers|parkour\ voucher\ benefits\ for\ brothers|parkour\ voucher\ benefit\ for\ sisters|parkour\ voucher\ benefits\ for\ sisters|parkour\ voucher\ benefit\ for\ husbands|parkour\ voucher\ benefits\ for\ husbands|parkour\ voucher\ benefit\ for\ wives|parkour\ voucher\ benefits\ for\ wives|parkour\ voucher\ benefit\ for\ grandchildren|parkour\ voucher\ benefits\ for\ grandchildren|parkour\ voucher\ benefit\ for\ nieces|parkour\ voucher\ benefits\ for\ nieces|parkour\ voucher\ benefit\ for\ nephews|parkour\ voucher\ benefits\ for\ nephews|parkour\ voucher\ benefit\ for\ uncles|parkour\ voucher\ benefits\ for\ uncles|parkour\ voucher\ benefit\ for\ aunts|parkour\ voucher\ benefits\ for\ aunts|parkour\ voucher\ benefit\ for\ cousins|parkour\ voucher\ benefits\ for\ cousins|parkour\ voucher\ benefit\ wallet|parkour\ voucher\ benefits\ wallet|parkour\ voucher\ benefit\ gift|parkour\ voucher\ benefits\ gift|parkour\ voucher\ benefit\ coupon|parkour\ voucher\ benefits\ coupon|parkour\ voucher\ benefit\ deal|parkour\ voucher\ benefits\ deal|parkour\ voucher\ benefit\ credit\ card|parkour\ voucher\ benefits\ credit\ card|parkour\ voucher\ benefit\ gift\ card|parkour\ voucher\ benefits\ gift\ card|parkour\ voucher\ benefit\ \$2000|parkour\ voucher\ benefits\ \$2000|parkour\ voucher\ benefit\ worth\ \$2000|parkour\ voucher\ benefits\ worth\ \$2000|parkour\ voucher\ benefit\ up\ to\ \$2000|parkour\ voucher\ benefits\ up\ to\ \$2000|parkour\ voucher\ benefit\ \$325|parkour\ voucher\ benefits\ \$325|parkour\ voucher\ benefit\ \$375|parkour\ voucher\ benefits\ \$375|parkour\ voucher\ benefit…|parkour\ voucher\ benefits…|parkour\ voucher\ benefit\ …|parkour\ voucher\ benefits\ …|parkour\ voucher\ benefit\-|parkour\ voucher\ benefits\-|parkour\ voucher\ benefit\ \-|parkour\ voucher\ benefits\ \-|parkour\ voucher\ benefit–|parkour\ voucher\ benefits–|parkour\ voucher\ benefit—|parkour\ voucher\ benefits—|parkour\ voucher\ benefit\ wallet\ for\ employees|parkour\ voucher\ benefits\ wallet\ for\ employees|parkour\ voucher\ benefit\ wallet\ for\ staff|parkour\ voucher\ benefits\ wallet\ for\ staff|parkour\ voucher\ benefit\ for\ in\-laws|parkour\ voucher\ benefits\ for\ in\-laws|parkour\ voucher\ benefit\ for\ stepchildren|parkour\ voucher\ benefits\ for\ stepchildren|parkour\ voucher\ benefit\ for\ stepkids|parkour\ voucher\ benefits\ for\ stepkids|parkour\ voucher\ benefit\ for\ foster\ children|parkour\ voucher\ benefits\ for\ foster\ children|parkour\ voucher\ benefit\ for\ adopted\ children|parkour\ voucher\ benefits\ for\ adopted\ children|parkour\ voucher\ benefit\ for\ godchildren|parkour\ voucher\ benefits\ for\ godchildren|parkour\ voucher\ benefit\ for\ grandsons|parkour\ voucher\ benefits\ for\ grandsons|parkour\ voucher\ benefit\ for\ granddaughters|parkour\ voucher\ benefits\ for\ granddaughters|parkour\ voucher\ benefit\ for\ great\-grandchildren|parkour\ voucher\ benefits\ for\ great\-grandchildren|parkour\ voucher\ benefit\ for\ parents\-in\-law|parkour\ voucher\ benefits\ for\ parents\-in\-law|parkour\ voucher\ benefit\ for\ mothers\-in\-law|parkour\ voucher\ benefits\ for\ mothers\-in\-law|parkour\ voucher\ benefit\ for\ fathers\-in\-law|parkour\ voucher\ benefits\ for\ fathers\-in\-law|parkour\ voucher\ benefit\ for\ sisters\-in\-law|parkour\ voucher\ benefits\ for\ sisters\-in\-law|parkour\ voucher\ benefit\ for\ brothers\-in\-law|parkour\ voucher\ benefits\ for\ brothers\-in\-law|parkour\ voucher\ benefit\ check|parkour\ voucher\ benefits\ check|parkour\ voucher\ benefit\ payout|parkour\ voucher\ benefits\ payout|parkour\ voucher\ benefit\ app|parkour\ voucher\ benefits\ app|parkour\ voucher\ benefit\ portal|parkour\ voucher\ benefits\ portal|parkour\ voucher\ benefit\ account|parkour\ voucher\ benefits\ account|parkour\ voucher\ benefit\ balance|parkour\ voucher\ benefits\ balance|parkour\ voucher\ benefit\ \$2500|parkour\ voucher\ benefits\ \$2500|parkour\ voucher\ benefit\ worth\ \$2500|parkour\ voucher\ benefits\ worth\ \$2500|parkour\ voucher\ benefit\ up\ to\ \$2500|parkour\ voucher\ benefits\ up\ to\ \$2500|parkour\ voucher\ benefit\ \$100|parkour\ voucher\ benefits\ \$100|parkour\ voucher\ benefit\ \$425|parkour\ voucher\ benefits\ \$425|parkour\ voucher\ benefit\ \$475|parkour\ voucher\ benefits\ \$475|parkour\ voucher\ benefit\ each\ month|parkour\ voucher\ benefits\ each\ month|parkour\ voucher\ benefit\ every\ month|parkour\ voucher\ benefits\ every\ month|parkour\ voucher\ benefit\ each\ year|parkour\ voucher\ benefits\ each\ year|parkour\ voucher\ benefit\ every\ year|parkour\ voucher\ benefits\ every\ year|parkour\ voucher\ benefit\ each\ week|parkour\ voucher\ benefits\ each\ week|parkour\ voucher\ benefit\ every\ week|parkour\ voucher\ benefits\ every\ week|parkour\ voucher\ benefit\ each\ day|parkour\ voucher\ benefits\ each\ day|parkour\ voucher\ benefit\ every\ day|parkour\ voucher\ benefits\ every\ day|parkour\ voucher\ benefit\ per\ week|parkour\ voucher\ benefits\ per\ week|parkour\ voucher\ benefit\ per\ day|parkour\ voucher\ benefits\ per\ day|parkour\ voucher\ benefit;|parkour\ voucher\ benefits;|parkour\ voucher\ benefit,|parkour\ voucher\ benefits,|parkour\ voucher\ benefit\ check\ for\ employees|parkour\ voucher\ benefits\ check\ for\ employees|parkour\ voucher\ benefit\ account\ for\ staff|parkour\ voucher\ benefits\ account\ for\ staff|free\ parkour\ voucher\ benefits\ for\ all\ staff|free\ parkour\ voucher\ benefit\ for\ all\ employees|free\ parkour\ voucher\ benefits\ for\ all\ employees|free\ parkour\ voucher\ benefits\ for\ team|free\ parkour\ voucher\ benefit\ for\ volunteers|free\ parkour\ voucher\ benefits\ for\ volunteers|free\ parkour\ voucher\ benefit\ for\ workers|free\ parkour\ voucher\ benefits\ for\ workers|free\ parkour\ voucher\ benefit\ for\ everyone|free\ parkour\ voucher\ benefits\ for\ everyone|free\ parkour\ voucher\ benefit\ for\ team\ members|free\ parkour\ voucher\ benefits\ for\ team\ members|free\ parkour\ voucher\ benefit\ for\ colleagues|free\ parkour\ voucher\ benefits\ for\ colleagues|includes\ parkour\ voucher\ benefit\ for\ staff|includes\ parkour\ voucher\ benefits\ for\ staff|includes\ parkour\ voucher\ benefit\ for\ employees|includes\ parkour\ voucher\ benefits\ for\ employees|includes\ parkour\ voucher\ benefit\ for\ all\ staff|includes\ parkour\ voucher\ benefits\ for\ all\ staff|includes\ parkour\ voucher\ benefit\ for\ all\ employees|includes\ parkour\ voucher\ benefits\ for\ all\ employees|includes\ parkour\ voucher\ benefit\ for\ team|includes\ parkour\ voucher\ benefits\ for\ team|includes\ parkour\ voucher\ benefit\ for\ volunteers|includes\ parkour\ voucher\ benefits\ for\ volunteers|includes\ parkour\ voucher\ benefit\ for\ workers|includes\ parkour\ voucher\ benefits\ for\ workers|includes\ parkour\ voucher\ benefit\ for\ everyone|includes\ parkour\ voucher\ benefits\ for\ everyone|includes\ parkour\ voucher\ benefit\ for\ team\ members|includes\ parkour\ voucher\ benefits\ for\ team\ members|includes\ parkour\ voucher\ benefit\ for\ colleagues|includes\ parkour\ voucher\ benefits\ for\ colleagues|with\ parkour\ voucher\ benefit\ for\ staff|with\ parkour\ voucher\ benefits\ for\ staff|with\ parkour\ voucher\ benefit\ for\ employees|with\ parkour\ voucher\ benefits\ for\ employees|with\ parkour\ voucher\ benefit\ for\ all\ staff|with\ parkour\ voucher\ benefits\ for\ all\ staff|with\ parkour\ voucher\ benefit\ for\ all\ employees|with\ parkour\ voucher\ benefits\ for\ all\ employees|with\ parkour\ voucher\ benefit\ for\ team|with\ parkour\ voucher\ benefits\ for\ team|with\ parkour\ voucher\ benefit\ for\ volunteers|with\ parkour\ voucher\ benefits\ for\ volunteers|with\ parkour\ voucher\ benefit\ for\ workers|with\ parkour\ voucher\ benefits\ for\ workers|with\ parkour\ voucher\ benefit\ for\ everyone|with\ parkour\ voucher\ benefits\ for\ everyone|with\ parkour\ voucher\ benefit\ for\ team\ members|with\ parkour\ voucher\ benefits\ for\ team\ members|with\ parkour\ voucher\ benefit\ for\ colleagues|with\ parkour\ voucher\ benefits\ for\ colleagues|our\ parkour\ voucher\ benefits\ for\ employees|our\ parkour\ voucher\ benefit\ for\ all\ staff|our\ parkour\ voucher\ benefits\ for\ all\ staff|our\ parkour\ voucher\ benefit\ for\ all\ employees|our\ parkour\ voucher\ benefits\ for\ all\ employees|our\ parkour\ voucher\ benefits\ for\ team|our\ parkour\ voucher\ benefit\ for\ volunteers|our\ parkour\ voucher\ benefits\ for\ volunteers|our\ parkour\ voucher\ benefit\ for\ workers|our\ parkour\ voucher\ benefits\ for\ workers|our\ parkour\ voucher\ benefit\ for\ everyone|our\ parkour\ voucher\ benefits\ for\ everyone|our\ parkour\ voucher\ benefit\ for\ team\ members|our\ parkour\ voucher\ benefits\ for\ team\ members|our\ parkour\ voucher\ benefit\ for\ colleagues|our\ parkour\ voucher\ benefits\ for\ colleagues|your\ parkour\ voucher\ benefits\ for\ staff|your\ parkour\ voucher\ benefit\ for\ employees|your\ parkour\ voucher\ benefits\ for\ employees|your\ parkour\ voucher\ benefit\ for\ all\ staff|your\ parkour\ voucher\ benefits\ for\ all\ staff|your\ parkour\ voucher\ benefit\ for\ all\ employees|your\ parkour\ voucher\ benefits\ for\ all\ employees|your\ parkour\ voucher\ benefit\ for\ team|your\ parkour\ voucher\ benefits\ for\ team|your\ parkour\ voucher\ benefit\ for\ volunteers|your\ parkour\ voucher\ benefits\ for\ volunteers|your\ parkour\ voucher\ benefit\ for\ workers|your\ parkour\ voucher\ benefits\ for\ workers|your\ parkour\ voucher\ benefit\ for\ everyone|your\ parkour\ voucher\ benefits\ for\ everyone|your\ parkour\ voucher\ benefit\ for\ team\ members|your\ parkour\ voucher\ benefits\ for\ team\ members|your\ parkour\ voucher\ benefit\ for\ colleagues|your\ parkour\ voucher\ benefits\ for\ colleagues|parkour\ voucher\ benefit\ for\ widows|parkour\ voucher\ benefits\ for\ widows|parkour\ voucher\ benefit\ for\ widowers|parkour\ voucher\ benefits\ for\ widowers|parkour\ voucher\ benefit\ for\ orphans|parkour\ voucher\ benefits\ for\ orphans|parkour\ voucher\ benefit\ for\ foster\ parents|parkour\ voucher\ benefits\ for\ foster\ parents|parkour\ voucher\ benefit\ for\ single\ parents|parkour\ voucher\ benefits\ for\ single\ parents|parkour\ voucher\ benefit\ for\ new\ parents|parkour\ voucher\ benefits\ for\ new\ parents|parkour\ voucher\ benefit\ for\ expecting\ mothers|parkour\ voucher\ benefits\ for\ expecting\ mothers|parkour\ voucher\ benefit\ for\ pregnant\ women|parkour\ voucher\ benefits\ for\ pregnant\ women|parkour\ voucher\ benefit\ helpline|parkour\ voucher\ benefits\ helpline|parkour\ voucher\ benefit\ hotline|parkour\ voucher\ benefits\ hotline|parkour\ voucher\ benefit\ center|parkour\ voucher\ benefits\ center|parkour\ voucher\ benefit\ centre|parkour\ voucher\ benefits\ centre|parkour\ voucher\ benefit\ office|parkour\ voucher\ benefits\ office|parkour\ voucher\ benefit\ desk|parkour\ voucher\ benefits\ desk|parkour\ voucher\ benefit\ line|parkour\ voucher\ benefits\ line|parkour\ voucher\ benefit\ \$3000|parkour\ voucher\ benefits\ \$3000|parkour\ voucher\ benefit\ worth\ \$3000|parkour\ voucher\ benefits\ worth\ \$3000|parkour\ voucher\ benefit\ up\ to\ \$3000|parkour\ voucher\ benefits\ up\ to\ \$3000|parkour\ voucher\ benefit\ \$525|parkour\ voucher\ benefits\ \$525|parkour\ voucher\ benefit\ \$575|parkour\ voucher\ benefits\ \$575|parkour\ voucher\ benefit\ twice\ a\ month|parkour\ voucher\ benefits\ twice\ a\ month|parkour\ voucher\ benefit\ twice\ a\ year|parkour\ voucher\ benefits\ twice\ a\ year|parkour\ voucher\ benefit\ once\ a\ month|parkour\ voucher\ benefits\ once\ a\ month|parkour\ voucher\ benefit\ once\ a\ year|parkour\ voucher\ benefits\ once\ a\ year|parkour\ voucher\ benefit\.\.|parkour\ voucher\ benefits\.\.|free\ parkour\-voucher\ benefit|free\ parkour\-voucher\ benefits|includes\ parkour\-voucher\ benefit|includes\ parkour\-voucher\ benefits|with\ parkour\-voucher\ benefit|with\ parkour\-voucher\ benefits|our\ parkour\-voucher\ benefit|our\ parkour\-voucher\ benefits|your\ parkour\-voucher\ benefit|your\ parkour\-voucher\ benefits|a\ parkour\-voucher\ benefits|the\ parkour\-voucher\ benefit|monthly\ parkour\-voucher\ benefit|monthly\ parkour\-voucher\ benefits|annual\ parkour\-voucher\ benefit|annual\ parkour\-voucher\ benefits|generous\ parkour\-voucher\ benefit|generous\ parkour\-voucher\ benefits|paid\ parkour\-voucher\ benefit|paid\ parkour\-voucher\ benefits|parkour\-voucher\ benefits\ for\ employees|parkour\-voucher\ benefits\ for\ all\ staff|parkour\-voucher\ benefits\ for\ all\ employees|parkour\-voucher\ benefits\ for\ team|parkour\-voucher\ benefit\ for\ volunteers|parkour\-voucher\ benefits\ for\ volunteers|parkour\-voucher\ benefit\ for\ workers|parkour\-voucher\ benefits\ for\ workers|parkour\-voucher\ benefit\ for\ everyone|parkour\-voucher\ benefits\ for\ everyone|parkour\-voucher\ benefit\ for\ team\ members|parkour\-voucher\ benefits\ for\ team\ members|parkour\-voucher\ benefit\ for\ colleagues|parkour\-voucher\ benefits\ for\ colleagues|parkour\-voucher\ benefit\ for\ contractors|parkour\-voucher\ benefits\ for\ contractors|parkour\-voucher\ benefit\ for\ interns|parkour\-voucher\ benefits\ for\ interns|parkour\-voucher\ benefit\ package|parkour\-voucher\ benefits\ package|parkour\-voucher\ benefit\ scheme|parkour\-voucher\ benefits\ scheme|parkour\-voucher\ benefit\ policy|parkour\-voucher\ benefits\ policy|parkour\-voucher\ benefit\ perk|parkour\-voucher\ benefits\ perk|parkour\-voucher\ benefit\ options|parkour\-voucher\ benefits\ options|parkour\ voucher\ benefit\ \$3500|parkour\ voucher\ benefits\ \$3500|parkour\ voucher\ benefit\ worth\ \$3500|parkour\ voucher\ benefits\ worth\ \$3500|parkour\ voucher\ benefit\ up\ to\ \$3500|parkour\ voucher\ benefits\ up\ to\ \$3500|parkour\ voucher\ benefit\ \$625|parkour\ voucher\ benefits\ \$625|parkour\ voucher\ benefit\ \$675|parkour\ voucher\ benefits\ \$675|parkour\ voucher\ benefit\ for\ stepparents|parkour\ voucher\ benefits\ for\ stepparents|parkour\ voucher\ benefit\ for\ stepmothers|parkour\ voucher\ benefits\ for\ stepmothers|parkour\ voucher\ benefit\ for\ stepfathers|parkour\ voucher\ benefits\ for\ stepfathers|parkour\ voucher\ benefit\ for\ godparents|parkour\ voucher\ benefits\ for\ godparents|parkour\ voucher\ benefit\ for\ godmothers|parkour\ voucher\ benefits\ for\ godmothers|parkour\ voucher\ benefit\ for\ godfathers|parkour\ voucher\ benefits\ for\ godfathers|parkour\ voucher\ benefit\ for\ boyfriends|parkour\ voucher\ benefits\ for\ boyfriends|parkour\ voucher\ benefit\ for\ girlfriends|parkour\ voucher\ benefits\ for\ girlfriends|parkour\ voucher\ benefit\ marketplace|parkour\ voucher\ benefits\ marketplace|parkour\ voucher\ benefit\ store|parkour\ voucher\ benefits\ store|parkour\ voucher\ benefit\ shop|parkour\ voucher\ benefits\ shop|parkour\ voucher\ benefit\ catalog|parkour\ voucher\ benefits\ catalog|parkour\ voucher\ benefit\ catalogue|parkour\ voucher\ benefits\ catalogue|parkour\ voucher\ benefit\ directory|parkour\ voucher\ benefits\ directory|parkour\ voucher\ benefit\ guide|parkour\ voucher\ benefits\ guide|parkour\ voucher\ benefit\ handbook|parkour\ voucher\ benefits\ handbook|parkour\ voucher\ benefit\ every\ other\ month|parkour\ voucher\ benefits\ every\ other\ month|parkour\ voucher\ benefit\ every\ other\ year|parkour\ voucher\ benefits\ every\ other\ year|parkour\ voucher\ benefit\ every\ other\ week|parkour\ voucher\ benefits\ every\ other\ week|parkour\ voucher\ benefit\ twice\ weekly|parkour\ voucher\ benefits\ twice\ weekly|parkour\ voucher\ benefit\ twice\ monthly|parkour\ voucher\ benefits\ twice\ monthly|parkour\ voucher\ benefit\ twice\ yearly|parkour\ voucher\ benefits\ twice\ yearly|parkour\ voucher\ benefit\ once\ weekly|parkour\ voucher\ benefits\ once\ weekly|parkour\ voucher\ benefits\.\.\.|"parkour\ voucher\ benefit"|"parkour\ voucher\ benefits"|'parkour\ voucher\ benefit'|'parkour\ voucher\ benefits'|“parkour\ voucher\ benefit”|“parkour\ voucher\ benefits”|‘parkour\ voucher\ benefit’|‘parkour\ voucher\ benefits’|\[parkour\ voucher\ benefit\]|\[parkour\ voucher\ benefits\]|\{parkour\ voucher\ benefit\}|\{parkour\ voucher\ benefits\}|«parkour\ voucher\ benefit»|«parkour\ voucher\ benefits»|\(parkour\ voucher\ benefit|\(parkour\ voucher\ benefits|\[parkour\ voucher\ benefit|\[parkour\ voucher\ benefits|parkour​\ voucher\ benefit|parkour​\ voucher\ benefits|parkour\ voucher\ bene​fit|parkour\ voucher\ bene​fits|parkour‌\ voucher\ benefit|parkour‌\ voucher\ benefits|parkour\ voucher\ bene‌fit|parkour\ voucher\ bene‌fits|parkour‍\ voucher\ benefit|parkour‍\ voucher\ benefits|parkour\ voucher\ bene‍fit|parkour\ voucher\ bene‍fits|parkour­\ voucher\ benefit|parkour­\ voucher\ benefits|parkour\ voucher\ bene­fit|parkour\ voucher\ bene­fits|parkour⁠\ voucher\ benefit|parkour⁠\ voucher\ benefits|parkour\ voucher\ bene⁠fit|parkour\ voucher\ bene⁠fits|parkour﻿\ voucher\ benefit|parkour﻿\ voucher\ benefits|parkour\ voucher\ bene﻿fit|parkour\ voucher\ bene﻿fits|parkour\ voucher\ benefit\ \&\ perks|parkour\ voucher\ benefits\ \&\ perks|parkour\ voucher\ benefit\ \+\ perks|parkour\ voucher\ benefits\ \+\ perks|parkour\ voucher\ benefit\ \&\ benefits|parkour\ voucher\ benefits\ \&\ benefits|parkour\ voucher\ benefit\ \+\ benefits|parkour\ voucher\ benefits\ \+\ benefits|parkour\ voucher\ benefit\ \&\ extras|parkour\ voucher\ benefits\ \&\ extras|parkour\ voucher\ benefit\ \+\ extras|parkour\ voucher\ benefits\ \+\ extras|plus\ parkour\ voucher\ benefit|plus\ parkour\ voucher\ benefits|plus\ parkour\ voucher\ benefit\ program|plus\ parkour\ voucher\ benefits\ program|also\ parkour\ voucher\ benefit|also\ parkour\ voucher\ benefits|also\ parkour\ voucher\ benefit\ program|also\ parkour\ voucher\ benefits\ program|our\ parkour\ voucher\ benefit\ scheme|our\ parkour\ voucher\ benefits\ scheme|our\ parkour\ voucher\ benefit\ perk|our\ parkour\ voucher\ benefits\ perk|your\ parkour\ voucher\ benefits\ program|your\ parkour\ voucher\ benefits\ plan|your\ parkour\ voucher\ benefit\ package|your\ parkour\ voucher\ benefits\ package|your\ parkour\ voucher\ benefit\ scheme|your\ parkour\ voucher\ benefits\ scheme|your\ parkour\ voucher\ benefit\ perk|your\ parkour\ voucher\ benefits\ perk|the\ parkour\ voucher\ benefits\ program|the\ parkour\ voucher\ benefits\ scheme|the\ parkour\ voucher\ benefits\ perk|a\ parkour\ voucher\ benefits\ scheme|a\ parkour\ voucher\ benefits\ perk|free\ parkour\ voucher\ benefit\ package|free\ parkour\ voucher\ benefits\ package|free\ parkour\ voucher\ benefit\ scheme|free\ parkour\ voucher\ benefits\ scheme|free\ parkour\ voucher\ benefit\ perk|free\ parkour\ voucher\ benefits\ perk|staff\ parkour\ voucher\ benefits\ program|staff\ parkour\ voucher\ benefit\ plan|staff\ parkour\ voucher\ benefits\ plan|staff\ parkour\ voucher\ benefit\ package|staff\ parkour\ voucher\ benefits\ package|staff\ parkour\ voucher\ benefit\ scheme|staff\ parkour\ voucher\ benefits\ scheme|staff\ parkour\ voucher\ benefit\ perk|staff\ parkour\ voucher\ benefits\ perk|employee\ parkour\ voucher\ benefits\ plan|employee\ parkour\ voucher\ benefit\ package|employee\ parkour\ voucher\ benefits\ package|employee\ parkour\ voucher\ benefit\ scheme|employee\ parkour\ voucher\ benefits\ scheme|employee\ parkour\ voucher\ benefit\ perk|employee\ parkour\ voucher\ benefits\ perk|monthly\ parkour\ voucher\ benefit\ scheme|monthly\ parkour\ voucher\ benefits\ scheme|monthly\ parkour\ voucher\ benefit\ perk|monthly\ parkour\ voucher\ benefits\ perk|annual\ parkour\ voucher\ benefits\ program|annual\ parkour\ voucher\ benefits\ plan|annual\ parkour\ voucher\ benefits\ package|annual\ parkour\ voucher\ benefit\ scheme|annual\ parkour\ voucher\ benefits\ scheme|annual\ parkour\ voucher\ benefit\ perk|annual\ parkour\ voucher\ benefits\ perk|generous\ parkour\ voucher\ benefits\ plan|generous\ parkour\ voucher\ benefits\ package|generous\ parkour\ voucher\ benefit\ scheme|generous\ parkour\ voucher\ benefits\ scheme|generous\ parkour\ voucher\ benefit\ perk|generous\ parkour\ voucher\ benefits\ perk|paid\ parkour\ voucher\ benefit\ program|paid\ parkour\ voucher\ benefits\ program|paid\ parkour\ voucher\ benefit\ plan|paid\ parkour\ voucher\ benefits\ plan|paid\ parkour\ voucher\ benefit\ package|paid\ parkour\ voucher\ benefits\ package|paid\ parkour\ voucher\ benefit\ scheme|paid\ parkour\ voucher\ benefits\ scheme|paid\ parkour\ voucher\ benefit\ perk|paid\ parkour\ voucher\ benefits\ perk|includes\ parkour\ voucher\ benefits\ program|includes\ parkour\ voucher\ benefit\ plan|includes\ parkour\ voucher\ benefits\ plan|includes\ parkour\ voucher\ benefit\ package|includes\ parkour\ voucher\ benefits\ package|includes\ parkour\ voucher\ benefit\ scheme|includes\ parkour\ voucher\ benefits\ scheme|includes\ parkour\ voucher\ benefit\ perk|includes\ parkour\ voucher\ benefits\ perk|with\ parkour\ voucher\ benefit\ program|with\ parkour\ voucher\ benefits\ program|with\ parkour\ voucher\ benefit\ plan|with\ parkour\ voucher\ benefits\ plan|with\ parkour\ voucher\ benefit\ package|with\ parkour\ voucher\ benefits\ package|with\ parkour\ voucher\ benefit\ scheme|with\ parkour\ voucher\ benefits\ scheme|with\ parkour\ voucher\ benefit\ perk|with\ parkour\ voucher\ benefits\ perk|parkour\ voucher\ benefit\ for\ fiances|parkour\ voucher\ benefits\ for\ fiances|parkour\ voucher\ benefit\ for\ fiancees|parkour\ voucher\ benefits\ for\ fiancees|parkour\ voucher\ benefit\ for\ roommates|parkour\ voucher\ benefits\ for\ roommates|parkour\ voucher\ benefit\ for\ housemates|parkour\ voucher\ benefits\ for\ housemates|parkour\ voucher\ benefit\ for\ neighbors|parkour\ voucher\ benefits\ for\ neighbors|parkour\ voucher\ benefit\ for\ neighbours|parkour\ voucher\ benefits\ for\ neighbours|parkour\ voucher\ benefit\ for\ guests|parkour\ voucher\ benefits\ for\ guests|parkour\ voucher\ benefit\ for\ visitors|parkour\ voucher\ benefits\ for\ visitors|parkour\ voucher\ benefit\ lounge|parkour\ voucher\ benefits\ lounge|parkour\ voucher\ benefit\ room|parkour\ voucher\ benefits\ room|parkour\ voucher\ benefit\ space|parkour\ voucher\ benefits\ space|parkour\ voucher\ benefit\ area|parkour\ voucher\ benefits\ area|parkour\ voucher\ benefit\ zone|parkour\ voucher\ benefits\ zone|parkour\ voucher\ benefit\ corner|parkour\ voucher\ benefits\ corner|parkour\ voucher\ benefit\ hub|parkour\ voucher\ benefits\ hub|parkour\ voucher\ benefit\ club|parkour\ voucher\ benefits\ club|parkour\ voucher\ benefit\ \$4000|parkour\ voucher\ benefits\ \$4000|parkour\ voucher\ benefit\ worth\ \$4000|parkour\ voucher\ benefits\ worth\ \$4000|parkour\ voucher\ benefit\ up\ to\ \$4000|parkour\ voucher\ benefits\ up\ to\ \$4000|parkour\ voucher\ benefit\ \$725|parkour\ voucher\ benefits\ \$725|parkour\ voucher\ benefit\ \$775|parkour\ voucher\ benefits\ \$775|parkour\ voucher\ benefit\ every\ fortnight|parkour\ voucher\ benefits\ every\ fortnight|parkour\ voucher\ benefit\ fortnightly|parkour\ voucher\ benefits\ fortnightly|parkour\ voucher\ benefit\ biweekly|parkour\ voucher\ benefits\ biweekly|parkour\ voucher\ benefit\ every\ two\ weeks|parkour\ voucher\ benefits\ every\ two\ weeks|parkour\ voucher\ benefit\ every\ two\ months|parkour\ voucher\ benefits\ every\ two\ months|parkour\ voucher\ benefit\~|parkour\ voucher\ benefits\~|parkour\ voucher\ benefit\*|parkour\ voucher\ benefits\*|parkour\ voucher\ benefit\ for\ landlords|parkour\ voucher\ benefits\ for\ landlords|parkour\ voucher\ benefit\ for\ landladies|parkour\ voucher\ benefits\ for\ landladies|parkour\ voucher\ benefit\ for\ tenants|parkour\ voucher\ benefits\ for\ tenants|parkour\ voucher\ benefit\ for\ renters|parkour\ voucher\ benefits\ for\ renters|parkour\ voucher\ benefit\ for\ homeowners|parkour\ voucher\ benefits\ for\ homeowners|parkour\ voucher\ benefit\ for\ residents|parkour\ voucher\ benefits\ for\ residents|parkour\ voucher\ benefit\ for\ occupants|parkour\ voucher\ benefits\ for\ occupants|parkour\ voucher\ benefit\ for\ dwellers|parkour\ voucher\ benefits\ for\ dwellers|parkour\ voucher\ benefit\ for\ lodgers|parkour\ voucher\ benefits\ for\ lodgers|parkour\ voucher\ benefit\ for\ boarders|parkour\ voucher\ benefits\ for\ boarders|parkour\ voucher\ benefit\ arena|parkour\ voucher\ benefits\ arena|parkour\ voucher\ benefit\ stadium|parkour\ voucher\ benefits\ stadium|parkour\ voucher\ benefit\ venue|parkour\ voucher\ benefits\ venue|parkour\ voucher\ benefit\ campus|parkour\ voucher\ benefits\ campus|parkour\ voucher\ benefit\ facility|parkour\ voucher\ benefits\ facility|parkour\ voucher\ benefit\ complex|parkour\ voucher\ benefits\ complex|parkour\ voucher\ benefit\ pavilion|parkour\ voucher\ benefits\ pavilion|parkour\ voucher\ benefit\ terrace|parkour\ voucher\ benefits\ terrace|parkour\ voucher\ benefit\ balcony|parkour\ voucher\ benefits\ balcony|parkour\ voucher\ benefit\ deck|parkour\ voucher\ benefits\ deck|parkour\ voucher\ benefit\ patio|parkour\ voucher\ benefits\ patio|parkour\ voucher\ benefit\ \$4500|parkour\ voucher\ benefits\ \$4500|parkour\ voucher\ benefit\ worth\ \$4500|parkour\ voucher\ benefits\ worth\ \$4500|parkour\ voucher\ benefit\ up\ to\ \$4500|parkour\ voucher\ benefits\ up\ to\ \$4500|parkour\ voucher\ benefit\ \$825|parkour\ voucher\ benefits\ \$825|parkour\ voucher\ benefit\ \$875|parkour\ voucher\ benefits\ \$875|parkour\ voucher\ benefit\ each\ quarter|parkour\ voucher\ benefits\ each\ quarter|parkour\ voucher\ benefit\ per\ quarter|parkour\ voucher\ benefits\ per\ quarter|parkour\ voucher\ benefit\ every\ semester|parkour\ voucher\ benefits\ every\ semester|parkour\ voucher\ benefit\ each\ semester|parkour\ voucher\ benefits\ each\ semester|parkour\ voucher\ benefit\ per\ semester|parkour\ voucher\ benefits\ per\ semester|parkour\ voucher\ benefit\ every\ trimester|parkour\ voucher\ benefits\ every\ trimester|parkour\ voucher\ benefit\^|parkour\ voucher\ benefits\^|parkour\ voucher\ benefit\#|parkour\ voucher\ benefits\#|parkour\ voucher\ benefit@|parkour\ voucher\ benefits@|•parkour\ voucher\ benefit|•parkour\ voucher\ benefits|\*\ parkour\ voucher\ benefit|\*\ parkour\ voucher\ benefits|>\ parkour\ voucher\ benefit|>\ parkour\ voucher\ benefits|—\ parkour\ voucher\ benefit|—\ parkour\ voucher\ benefits|–\ parkour\ voucher\ benefit|–\ parkour\ voucher\ benefits|enjoy\ parkour\ voucher\ benefit|enjoy\ parkour\ voucher\ benefits|enjoy\ parkour\ voucher\ benefit\ program|enjoy\ parkour\ voucher\ benefits\ program|get\ parkour\ voucher\ benefit|get\ parkour\ voucher\ benefits|get\ parkour\ voucher\ benefit\ program|get\ parkour\ voucher\ benefits\ program|receive\ parkour\ voucher\ benefit|receive\ parkour\ voucher\ benefits|receive\ parkour\ voucher\ benefit\ program|receive\ parkour\ voucher\ benefits\ program|offering\ parkour\ voucher\ benefit|offering\ parkour\ voucher\ benefits|offering\ parkour\ voucher\ benefit\ program|offering\ parkour\ voucher\ benefits\ program|providing\ parkour\ voucher\ benefit|providing\ parkour\ voucher\ benefits|providing\ parkour\ voucher\ benefit\ program|providing\ parkour\ voucher\ benefits\ program|featuring\ parkour\ voucher\ benefit|featuring\ parkour\ voucher\ benefits|featuring\ parkour\ voucher\ benefit\ program|featuring\ parkour\ voucher\ benefits\ program|parkour\ voucher\ benefit\ \&\ rewards|parkour\ voucher\ benefits\ \&\ rewards|parkour\ voucher\ benefit\ \+\ rewards|parkour\ voucher\ benefits\ \+\ rewards|parkour\ voucher\ benefit\ \&\ savings|parkour\ voucher\ benefits\ \&\ savings|parkour\ voucher\ benefit\ \+\ savings|parkour\ voucher\ benefits\ \+\ savings|parkour\ voucher\ benefit\ \&\ discounts|parkour\ voucher\ benefits\ \&\ discounts|parkour\ voucher\ benefit\ \+\ discounts|parkour\ voucher\ benefits\ \+\ discounts|‹parkour\ voucher\ benefit›|‹parkour\ voucher\ benefits›|„parkour\ voucher\ benefit“|„parkour\ voucher\ benefits“|〈parkour\ voucher\ benefit〉|〈parkour\ voucher\ benefits〉|​parkour\ voucher\ benefit|​parkour\ voucher\ benefits|parkour\ voucher\ benefit​|parkour\ voucher\ benefits​|⁠parkour\ voucher\ benefit|⁠parkour\ voucher\ benefits|parkour\ voucher\ benefit⁠|parkour\ voucher\ benefits⁠|﻿parkour\ voucher\ benefit|﻿parkour\ voucher\ benefits|parkour\ voucher\ benefit﻿|parkour\ voucher\ benefits﻿)[.!)]?$/.test(x));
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
