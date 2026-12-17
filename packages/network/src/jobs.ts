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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:habanera\ ticket\ benefit|habanera\ ticket\ benefit\ program|habanera\ ticket\ provided\ benefit|habanera\ ticket\ allowance\ benefit|habanera\ ticket\ stipend\ benefit|habanera\ ticket\ coverage\ benefit|habanera\ ticket\ perk\ benefit\ program|habanera\ ticket\ access\ benefit\ program|habanera\ ticket\ benefit\ provided|employee\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ program\ provided|habanera\ ticket\ benefits|habanera\ ticket\ benefit\ included|habanera\ ticket\ benefit\ package|includes\ habanera\ ticket\ benefit|free\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\-program|habanera\-ticket\ benefit\-program|habanera\ ticket\ benefit\ plan|habanera\ ticket\ benefit\ offered|habanera\ ticket\ benefits\ program|habanera\ ticket\-benefit|habanera\-ticket\ benefit|habanera\-ticket\-benefit|habanera\ ticket\-benefit\ program|habanera\ ticket\ benefits\ package|employee\ habanera\ ticket\ benefits|habanera\ ticket\ benefits\ included|habanera\-ticket\ benefits|habanera\ ticket\ benefits\ plan|habanera\ ticket\ benefits\ offered|includes\ habanera\ ticket\ benefits|free\ habanera\ ticket\ benefits|a\ habanera\ ticket\ benefit|the\ habanera\ ticket\ benefit|\(habanera\ ticket\ benefit\)|habanera\ ticket\ benefit\?|habanera\ ticket\ benefit:|habanera–ticket\ benefit|a\ habanera\ ticket\ benefits|the\ habanera\ ticket\ benefits|free\ habanera\ ticket\ benefits\ program|includes\ habanera\ ticket\ benefit\ program|free\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ available|habanera\ ticket\ benefits\ available|our\ habanera\ ticket\ benefit|with\ habanera\ ticket\ benefit|habanera\ ticket–benefit|habanera\ ticket\ benefit\ for\ employees|habanera\ ticket\ benefits\ for\ employees|habanera\ ticket\ benefit\ for\ staff|habanera\ ticket\ benefits\ for\ staff|habanera\ ticket\ benefit\ for\ all\ staff|habanera\ ticket\ benefits\ for\ all\ staff|habanera—ticket\ benefit|habanera\ ticket—benefit|habanera—ticket\ benefits|habanera\ ticket—benefits|habanera–ticket\ benefits|habanera\ ticket–benefits|habanera\ ticket\-benefits|habanera\-ticket\-benefits|habanera\ ticket\-benefits\ program|habanera\-ticket\ benefits\ program|habanera\ ticket\ benefit\ for\ all\ employees|habanera\ ticket\ benefits\ for\ all\ employees|habanera\-ticket\ benefit\ program|habanera\-ticket\ benefit\ plan|habanera\-ticket\ benefits\ plan|habanera\ ticket\ benefit\ programs|habanera\ ticket\ benefits\ programs|habanera\ ticket\ benefits\-program|habanera–ticket\ benefit\ program|habanera—ticket\ benefit\ program|a\ habanera\ ticket\ benefit\ program|the\ habanera\ ticket\ benefit\ program|a\ habanera\ ticket\ benefits\ program|habanera–ticket–benefit|habanera–ticket–benefits|habanera—ticket—benefit|habanera\ ticket\ benefit\ for\ team|habanera\ ticket\ benefits\ for\ team|habanera\ ticket\ benefit\ for\ the\ team|habanera\ ticket\ benefits\ for\ the\ team|including\ habanera\ ticket\ benefit|including\ habanera\ ticket\ benefits|includes\ a\ habanera\ ticket\ benefit|includes\ the\ habanera\ ticket\ benefit|including\ a\ habanera\ ticket\ benefit|including\ the\ habanera\ ticket\ benefit|your\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ packages|habanera\ ticket\ benefit\ plans|habanera\ ticket\ benefits\ packages|habanera\ ticket\ benefits\ plans|habanera\ ticket\ benefit\ for\ everyone|habanera\ ticket\ benefits\ for\ everyone|habanera\ ticket\ benefit\ for\ members|habanera\ ticket\ benefit\ for\ workers|habanera—ticket—benefits|habanera\ ticket\ benefit\ for\ team\ members|habanera\ ticket\ benefit\ for\ colleagues|habanera\ ticket\ benefits\ for\ colleagues|habanera\ ticket\ benefit\ for\ teammates|habanera\ ticket\ benefits\ for\ teammates|habanera\ ticket\ benefits\ for\ workers|habanera\ ticket\ benefit\ for\ all\ workers|habanera\ ticket\ benefit\ for\ personnel|habanera\ ticket\ benefits\ for\ personnel|habanera\ ticket\ benefits\ for\ all\ workers|habanera\ ticket\ benefits\ for\ all\ members|habanera\ ticket\ benefit\ for\ all\ members|habanera\ ticket\ benefit\ program\ for\ employees|habanera\ ticket\ benefits\ program\ for\ employees|habanera\ ticket\ benefit\ plan\ for\ staff|habanera\ ticket\ benefits\ plan\ for\ staff|habanera\ ticket\ benefit\ program\ for\ staff|habanera\ ticket\ benefit\ plan\ for\ employees|habanera\ ticket\ benefits\ program\ for\ staff|habanera\ ticket\ benefits\ plan\ for\ employees|habanera\ ticket\ benefit\ for\ our\ staff|habanera\ ticket\ benefits\ for\ our\ staff|habanera\ ticket\ benefit\ for\ our\ team|habanera\ ticket\ benefits\ for\ our\ team|habanera\ ticket\ benefit\ for\ our\ employees|employee\ habanera\ ticket\ benefit\ program|employee\ habanera\ ticket\ benefits\ program|employee\ habanera\ ticket\ benefit\ plan|employees\ habanera\ ticket\ benefit\ program|staff\ habanera\ ticket\ benefit\ program|monthly\ habanera\ ticket\ benefit|monthly\ habanera\ ticket\ benefits|monthly\ habanera\ ticket\ benefit\ program|monthly\ habanera\ ticket\ benefits\ program|monthly\ habanera\ ticket\ benefit\ plan|monthly\ habanera\ ticket\ benefits\ plan|free\ habanera\ ticket\ benefit\ plan|free\ habanera\ ticket\ benefits\ plan|habanera\ ticket\ benefit\ plan\ provided|habanera\ ticket\ benefits\ plan\ provided|habanera\ ticket\ benefit\ package\ provided|our\ habanera\ ticket\ benefits|habanera\-ticket\ benefit\ for\ staff|habanera\-ticket\ benefits\ for\ staff|habanera\-ticket\ benefit\ for\ employees|habanera\-ticket\ benefit\ for\ team|habanera\-ticket\ benefit\ for\ all\ employees|habanera\-ticket\ benefit\ for\ all\ staff|habanera\ ticket\ benefit\ for\ contractors|habanera\ ticket\ benefits\ for\ contractors|habanera\ ticket\ benefit\ scheme|habanera\ ticket\ benefits\ scheme|a\ habanera\-ticket\-benefit|a\ habanera\-ticket\ benefit|a\ habanera\ ticket\-benefit|the\ habanera\-ticket\-benefit|the\ habanera\-ticket\ benefits|the\ habanera\ ticket\-benefits|the\ habanera\-ticket\-benefits|habanera\-ticket\ benefits\ programs|habanera\-ticket\-benefits\ programs|habanera\ ticket\-benefits\ programs|annual\ habanera\ ticket\ benefit|annual\ habanera\ ticket\ benefits|annual\ habanera\ ticket\ benefit\ program|annual\ habanera\ ticket\ benefit\ plan|habanera\ ticket\ benefit\ for\ interns|habanera\ ticket\ benefits\ for\ interns|habanera\ ticket\ benefit\ program\ for\ interns|generous\ habanera\ ticket\ benefit|generous\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ for\ you|habanera\ ticket\ benefits\ for\ you|with\ a\ habanera\ ticket\ benefit|with\ a\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ program\ for\ team|habanera\ ticket\ benefits\ program\ for\ team|habanera\ ticket\ benefit\ plan\ for\ team|habanera\ ticket\ benefits\ plan\ for\ team|habanera\ ticket\ benefit\ program\ for\ the\ team|habanera\ ticket\ benefit\ plan\ for\ the\ team|habanera\ ticket\ benefit\ program\ for\ our\ team|habanera\ ticket\ benefit\ plan\ for\ our\ team|habanera\ ticket\ benefit\ package\ for\ team|habanera\ ticket\ benefits\ package\ for\ team|habanera\ ticket\ benefit\ programs\ for\ team|habanera\ ticket\ benefit\ plans\ for\ team|habanera\ ticket\ benefit\ for\ new\ hires|habanera\ ticket\ benefits\ for\ new\ hires|habanera\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ habanera\ ticket\ benefit|quarterly\ habanera\ ticket\ benefits|quarterly\ habanera\ ticket\ benefit\ program|quarterly\ habanera\ ticket\ benefit\ plan|habanera\ tickets\ benefit|habanera\ tickets\ benefits|habanera\ ticket\ benefit\ monthly|habanera\ ticket\ benefits\ monthly|wellness\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\.\.\.|habanera\ ticket\ benefit\ program\ for\ all\ employees|habanera\ ticket\ benefit\ plan\ for\ all\ staff|habanera\ ticket\ benefit\ package\ for\ employees|habanera\ ticket\ benefit\ program\ for\ contractors|habanera\ ticket\ benefit\ scheme\ for\ employees|habanera\ ticket\ benefit\ for\ all\ team\ members|habanera\ ticket\ benefit\ available\ for\ employees|habanera\ ticket\ benefit\ included\ for\ staff|habanera\ ticket\ benefit\ stipend|habanera\ ticket\ benefit\ of\ \$100|habanera\ ticket\ benefits\ program\ for\ all\ employees|habanera\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ habanera\ ticket\ benefit|free\ monthly\ habanera\ ticket\ benefits|monthly\ free\ habanera\ ticket\ benefit|free\ weekly\ habanera\ ticket\ benefit|free\ annual\ habanera\ ticket\ benefit|free\ quarterly\ habanera\ ticket\ benefit|weekly\ habanera\ ticket\ benefit|weekly\ habanera\ ticket\ benefits|daily\ habanera\ ticket\ benefit|daily\ habanera\ ticket\ benefits|generous\ habanera\ ticket\ benefit\ program|generous\ habanera\ ticket\ benefits\ program|generous\ habanera\ ticket\ benefit\ plan|generous\ habanera\ ticket\ benefit\ package|monthly\ habanera\ ticket\ benefit\ package|monthly\ habanera\ ticket\ benefits\ package|annual\ habanera\ ticket\ benefit\ package|quarterly\ habanera\ ticket\ benefit\ package|weekly\ habanera\ ticket\ benefit\ package|monthly\ habanera\ ticket\ stipend\ benefit|habanera\ ticket\ benefit\ entitlement|habanera\ ticket\ benefits\ entitlement|habanera\ ticket\ benefit\ offer|habanera\ ticket\ benefits\ offer|habanera\ ticket\ benefit\ perk|habanera\ ticket\ benefits\ perk|habanera\ ticket\ benefit\ available\ for\ staff|habanera\ ticket\ benefit\ \(included\)|habanera\ ticket\ benefits\ \(included\)|free\ habanera\ ticket\ benefit\ for\ staff|free\ habanera\ ticket\ benefits\ for\ staff|free\ habanera\ ticket\ benefit\ for\ employees|free\ habanera\ ticket\ benefits\ for\ employees|free\ habanera\ ticket\ benefit\ for\ team|free\ habanera\ ticket\ benefit\ for\ all\ staff|free\ habanera\ ticket\ benefit\ for\ our\ staff|free\ habanera\ ticket\ benefit\ for\ our\ team|our\ habanera\ ticket\ benefit\ program|our\ habanera\ ticket\ benefits\ program|our\ habanera\ ticket\ benefit\ plan|our\ habanera\ ticket\ benefits\ plan|our\ habanera\ ticket\ benefit\ package|our\ habanera\ ticket\ benefits\ package|your\ habanera\ ticket\ benefit\ program|your\ habanera\ ticket\ benefit\ plan|habanera\ ticket\ benefit\ for\ remote\ staff|habanera\ ticket\ benefits\ for\ remote\ staff|habanera\ ticket\ benefit\ for\ remote\ employees|habanera\ ticket\ benefits\ for\ remote\ employees|habanera\ ticket\ benefit\ for\ remote\ team|habanera\ ticket\ benefit\ for\ remote\ workers|habanera\ ticket\ benefit\ for\ remote\ team\ members|remote\ habanera\ ticket\ benefit|remote\ habanera\ ticket\ benefits|remote\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ for\ hybrid\ staff|habanera\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ for\ on\-site\ staff|staff\ habanera\ ticket\ benefit|staff\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ schemes|habanera\ ticket\ benefits\ schemes|habanera\ ticket\ benefit\ of\ \$50|habanera\ ticket\ benefits\ of\ \$50|habanera\ ticket\ benefit\ of\ \$25|habanera\ ticket\ benefit\ of\ \$200|monthly\ free\ habanera\ ticket\ benefits|free\ monthly\ habanera\ ticket\ benefit\ program|with\ habanera\ ticket\ benefits|with\ the\ habanera\ ticket\ benefit|with\ the\ habanera\ ticket\ benefits|our\ habanera\ ticket\ benefit\ for\ staff|our\ habanera\ ticket\ benefits\ for\ staff|our\ habanera\ ticket\ benefit\ for\ employees|our\ habanera\ ticket\ benefit\ for\ team|your\ habanera\ ticket\ benefit\ for\ staff|habanera\ ticket\ benefits\ provided|habanera\ ticket\ benefit\ provided\ for\ staff|weekly\ habanera\ ticket\ benefit\ program|weekly\ habanera\ ticket\ benefits\ program|weekly\ habanera\ ticket\ benefit\ plan|daily\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ for\ part\-timers|habanera\ ticket\ benefits\ for\ part\-timers|habanera\ ticket\ benefit\ for\ part\-time\ staff|habanera\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ habanera\ ticket\ benefit|complimentary\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ for\ vendors|habanera\ ticket\ benefits\ for\ vendors|habanera\ ticket\ benefit\ onsite|habanera\ ticket\ benefits\ onsite|habanera\ ticket\ benefit\ on\-site|habanera\ ticket\ benefit\ for\ seasonal\ staff|habanera\ ticket\ benefits\ for\ seasonal\ staff|habanera\ ticket\ benefit\ for\ temporary\ staff|habanera\ ticket\ benefits\ for\ temporary\ staff|habanera\ ticket\ benefit\ for\ contract\ staff|habanera\ ticket\ benefits\ for\ contract\ staff|habanera\ ticket\ benefits\ for\ on\-site\ staff|habanera\ ticket\ benefits\ for\ on\-site\ employees|habanera\ ticket\ benefits\ for\ hybrid\ staff|habanera\ ticket\ benefits\ for\ hybrid\ employees|habanera\ ticket\ benefit\ for\ hybrid\ team|habanera\ ticket\ benefits\ for\ hybrid\ team|habanera\ ticket\ benefits\ for\ remote\ workers|habanera\ ticket\ benefit\ for\ on\-site\ team|habanera\ ticket\ benefits\ for\ on\-site\ team|habanera\ ticket\ benefit\ for\ on\-site\ workers|habanera\ ticket\ benefits\ for\ on\-site\ workers|habanera\ ticket\ benefit\ included\ for\ everyone|habanera\ ticket\ benefits\ included\ for\ everyone|habanera\ ticket\ benefit\ \(free\)|habanera\ ticket\ benefits\ \(free\)|habanera\ ticket\ benefit\ for\ seasonal\ employees|habanera\ ticket\ benefit\ for\ temporary\ employees|seasonal\ habanera\ ticket\ benefit|temporary\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ for\ seasonal\ workers|habanera\ ticket\ benefits\ for\ seasonal\ workers|habanera\ ticket\ benefit\ for\ contract\ workers|habanera\ ticket\ benefits\ for\ contract\ workers|habanera\ ticket\ benefit\ for\ hybrid\ workers|habanera\ ticket\ benefits\ for\ hybrid\ workers|habanera\ ticket\ benefit\ options|habanera\ ticket\ benefits\ options|habanera\ ticket\ benefit\ option|habanera\ ticket\ benefit\ for\ volunteers|habanera\ ticket\ benefits\ for\ volunteers|habanera\ ticket\ benefits\?|habanera\ ticket\ benefits:|habanera\ ticket\ benefits\.|habanera\ ticket\ benefits!|habanera\ ticket\ benefits\)|habanera\ ticket\ benefit\ included\ for\ all|employees\ habanera\ ticket\ benefit|employees\ habanera\ ticket\ benefits|a\ habanera\ ticket\ benefit\ for\ employees|a\ habanera\ ticket\ benefit\ for\ staff|the\ habanera\ ticket\ benefit\ for\ employees|the\ habanera\ ticket\ benefit\ for\ staff|habanera\ ticket\ benefit\ for\ the\ whole\ team|habanera\ ticket\ benefits\ for\ the\ whole\ team|habanera\ ticket\ benefit\ for\ everybody|habanera\ ticket\ benefits\ for\ everybody|paid\ habanera\ ticket\ benefit|paid\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ reimbursement|habanera\ ticket\ benefits\ reimbursement|habanera\ ticket\ benefit\ for\ new\ staff|habanera\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ habanera\ ticket\ benefit|includes\ generous\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ for\ new\ employees|habanera\ ticket\ benefits\ for\ new\ employees|habanera\ ticket\ benefit\ for\ all|habanera\ ticket\ benefits\ for\ all|habanera\ ticket\ benefit\ for\ the\ staff|habanera\ ticket\ benefits\ for\ the\ staff|habanera\ ticket\ benefit\ for\ the\ employees|habanera\ ticket\ benefits\ for\ the\ employees|habanera\ ticket\ benefit\ for\ people|habanera\ ticket\ benefits\ for\ people|habanera\ ticket\ benefit\ for\ the\ office|habanera\ ticket\ benefits\ for\ the\ office|offers\ habanera\ ticket\ benefit|offers\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ at\ no\ cost|habanera\ ticket\ benefits\ at\ no\ cost|habanera\ ticket\ benefit\ annually|habanera\ ticket\ benefits\ annually|habanera\ ticket\ benefit\ yearly|habanera\ ticket\ benefits\ yearly|habanera\ ticket\ benefit\ for\ staff\ members|habanera\ ticket\ benefits\ for\ staff\ members|habanera\ ticket\ benefit\ of\ \$75|habanera\ ticket\ benefit\ of\ \$150|habanera\ ticket\ benefit\ of\ \$1000|yearly\ habanera\ ticket\ benefit|yearly\ habanera\ ticket\ benefits|we\ offer\ a\ habanera\ ticket\ benefit|we\ offer\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ applies|habanera\ ticket\ benefits\ apply|habanera\ ticket\ benefit\ eligibility|habanera\ ticket\ benefits\ eligibility|habanera\ ticket\ benefit\ for\ freelancers|habanera\ ticket\ benefits\ for\ freelancers|habanera\ ticket\ benefit\ for\ gig\ workers|habanera\ ticket\ benefit\ for\ shift\ workers|habanera\ ticket\ benefit\ for\ night\ staff|habanera\ ticket\ benefit\ for\ weekend\ staff|habanera\ ticket\ benefit\ for\ hourly\ staff|habanera\ ticket\ benefit\ for\ managers|habanera\ ticket\ benefit\ for\ directors|habanera\ ticket\ benefit\ for\ drivers|habanera\ ticket\ benefit\ for\ nurses|habanera\ ticket\ benefit\ for\ trainees|habanera\ ticket\ benefit\ for\ part\-time\ workers|habanera\ ticket\ benefits\ for\ part\-time\ workers|habanera\ ticket\ benefit\ for\ full\-time\ workers|habanera\ ticket\ benefits\ for\ full\-time\ workers|habanera\ ticket\ benefit\ for\ our\ contractors|habanera\ ticket\ benefits\ for\ our\ contractors|habanera\ ticket\ benefit\ of\ \$250|habanera\ ticket\ benefit\ of\ \$300|habanera\ ticket\ benefit\ worth\ \$100|habanera\ ticket\ benefit\ worth\ \$500|habanera\ ticket\ benefit\ up\ to\ \$100|habanera\ ticket\ benefits\ up\ to\ \$100|habanera\ ticket\ benefit\ \(monthly\)|habanera\ ticket\ benefits\ \(monthly\)|habanera\ ticket\ benefit\ \(remote\)|habanera\ ticket\ benefit\ \(for\ employees\)|habanera\ ticket\ benefit\ subsidy|habanera\ ticket\ benefit\ discount|habanera\ ticket\ benefit\ voucher|subsidized\ habanera\ ticket\ benefit|subsidized\ habanera\ ticket\ benefits|company\ habanera\ ticket\ benefit|company\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ –\ program|habanera\ ticket\ benefit\ –\ included|habanera\ ticket\ benefit!!|habanera\ ticket\ benefits!!|habanera\ ticket\ benefit!\?|habanera\ ticket\ benefit\ for\ students|habanera\ ticket\ benefits\ for\ students|habanera\ ticket\ benefit\ for\ learners|habanera\ ticket\ benefits\ for\ learners|habanera\ ticket\ benefit\ for\ pupils|habanera\ ticket\ benefit\ for\ teachers|habanera\ ticket\ benefit\ for\ parents|habanera\ ticket\ benefit\ for\ graduates|habanera\ ticket\ benefit\ for\ alumni|habanera\ ticket\ benefit\ for\ a\ student|student\ habanera\ ticket\ benefit|student\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ credit|habanera\ ticket\ benefits\ credit|habanera\ ticket\ benefit\ credits|habanera\ ticket\ benefit\ worth\ \$250|habanera\ ticket\ benefits\ worth\ \$250|habanera\ ticket\ benefit\ worth\ \$50|habanera\ ticket\ benefit\ worth\ \$200|habanera\ ticket\ benefit\ worth\ \$75|habanera\ ticket\ benefit\ worth\ \$150|habanera\ ticket\ benefit\ of\ \$500|habanera\ ticket\ benefits\ of\ \$500|habanera\ ticket\ benefit\ up\ to\ \$250|habanera\ ticket\ benefits\ up\ to\ \$250|habanera\ ticket\ benefit\ allowance|habanera\ ticket\ benefits\ allowance|habanera\ ticket\ benefit\ cashback|habanera\ ticket\ benefit\ rebate|habanera\ ticket\ benefit\ refund|habanera\ ticket\ benefit\-programs|habanera\ ticket\ benefits\-programs|habanera\ ticket\ benefit\-plans|habanera\ ticket\ benefit\-packages|habanera\ ticket\ benefit–program|habanera\ ticket\ benefit–programs|habanera\ ticket\ benefit–plan|habanera\ ticket\ benefit–plans|habanera\ ticket\ benefit–package|habanera\ ticket\ benefit–packages|habanera\ ticket\ benefits–program|habanera\ ticket\ benefits–programs|habanera\ ticket\ benefit—program|habanera\ ticket\ benefit—programs|habanera\ ticket\ benefit—plan|habanera\ ticket\ benefit—package|habanera\ ticket\ benefit\ \(staff\)|habanera\ ticket\ benefits\ \(staff\)|habanera\ ticket\ benefit\ \(employees\)|habanera\ ticket\ benefit\ \(team\)|habanera\ ticket\ benefit\ \(all\ staff\)|habanera\ ticket\ benefit\ \(everyone\)|habanera\ ticket\ benefit\ \(for\ staff\)|no\ habanera\ ticket\ benefit|no\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ policy|habanera\ ticket\ benefits\ policy|habanera\ ticket\ benefit\ policies|habanera\ ticket\ benefits–plan|habanera\ ticket\ benefits–plans|habanera\ ticket\ benefits–package|habanera\ ticket\ benefits–packages|habanera\ ticket\ benefits—program|habanera\ ticket\ benefits—programs|habanera\ ticket\ benefits—plan|habanera\ ticket\ benefits—plans|habanera\ ticket\ benefits—package|habanera\ ticket\ benefits—packages|habanera\ ticket\ benefit—plans|habanera\ ticket\ benefit—packages|habanera\ ticket\ benefit\-perk|habanera\ ticket\ benefit\-perks|habanera\ ticket\ benefits\-perk|habanera\ ticket\ benefit\-scheme|habanera\ ticket\ benefit\-schemes|habanera\ ticket\ benefit\-option|habanera\ ticket\ benefit\-options|habanera\ ticket\ benefit\-policy|habanera\ ticket\ benefit\-policies|habanera\ ticket\ benefit\-entitlement|habanera\ ticket\ benefit\-reimbursement|habanera\ ticket\ benefit\-stipend|habanera\ ticket\ benefit\-allowance|a\ habanera\ ticket\ benefit\ plan|a\ habanera\ ticket\ benefit\ plans|a\ habanera\ ticket\ benefit\ package|a\ habanera\ ticket\ benefit\ packages|a\ habanera\ ticket\ benefits\ plan|a\ habanera\ ticket\ benefits\ package|a\ habanera\ ticket\ benefit\ perk|a\ habanera\ ticket\ benefit\ scheme|a\ habanera\ ticket\ benefit\ policy|the\ habanera\ ticket\ benefit\ plan|the\ habanera\ ticket\ benefit\ package|the\ habanera\ ticket\ benefits\ plan|the\ habanera\ ticket\ benefits\ package|the\ habanera\ ticket\ benefit\ perk|the\ habanera\ ticket\ benefit\ scheme|habanera\ ticket\ benefit\ today|habanera\ ticket\ benefits\ today|habanera\ ticket\ benefit\ now|habanera\ ticket\ benefits\ now|habanera\ ticket\ benefit\ plan\ today|habanera\ ticket\ benefit\ program\ today|habanera\ ticket\ benefit\ of\ \$400|habanera\ ticket\ benefits\ of\ \$400|habanera\ ticket\ benefit\ worth\ \$400|habanera\ ticket\ benefits\ worth\ \$400|habanera\ ticket\ benefit\ up\ to\ \$400|habanera\ ticket\ benefits\ up\ to\ \$400|habanera\ ticket\ benefit\ of\ \$600|habanera\ ticket\ benefits\ of\ \$600|habanera\ ticket\ benefit\ worth\ \$600|habanera\ ticket\ benefits\ worth\ \$600|habanera\ ticket\ benefit\ up\ to\ \$600|habanera\ ticket\ benefits\ up\ to\ \$600|habanera\ ticket\ benefit\ of\ \$800|habanera\ ticket\ benefits\ of\ \$800|habanera\ ticket\ benefit\ worth\ \$800|habanera\ ticket\ benefits\ worth\ \$800|habanera\ ticket\ benefit\ up\ to\ \$800|habanera\ ticket\ benefits\ up\ to\ \$800|habanera\ ticket\ benefit\ for\ dads|habanera\ ticket\ benefits\ for\ dads|habanera\ ticket\ benefit\ for\ fathers|habanera\ ticket\ benefits\ for\ fathers|habanera\ ticket\ benefits\ for\ parents|habanera\ ticket\ benefit\ for\ crew|habanera\ ticket\ benefits\ for\ crew|habanera\ ticket\ benefit\ for\ aides|habanera\ ticket\ benefits\ for\ aides|habanera\ ticket\ benefit\ for\ temps|habanera\ ticket\ benefits\ for\ temps|habanera\ ticket\ benefit\ for\ helpers|habanera\ ticket\ benefits\ for\ helpers|habanera\ ticket\ benefit\ for\ apprentices|habanera\ ticket\ benefits\ for\ apprentices|habanera\ ticket\ benefit\ for\ applicants|habanera\ ticket\ benefits\ for\ applicants|habanera\ ticket\ benefit\ for\ candidates|habanera\ ticket\ benefits\ for\ candidates|habanera\ ticket\ benefit\ for\ executives|habanera\ ticket\ benefits\ for\ executives|habanera\ ticket\ benefit\ bonus|habanera\ ticket\ benefits\ bonus|habanera\ ticket\ benefit\ grant|habanera\ ticket\ benefits\ grant|habanera\ ticket\ benefit\ points|habanera\ ticket\ benefits\ points|habanera\ ticket\ benefit\ reward|habanera\ ticket\ benefits\ reward|habanera\ ticket\ benefit\ coverage|habanera\ ticket\ benefits\ coverage|habanera\ ticket\ benefit\ fund|habanera\ ticket\ benefits\ fund|habanera\ ticket\ benefit\ support|habanera\ ticket\ benefits\ support|additional\ habanera\ ticket\ benefit|additional\ habanera\ ticket\ benefits|extra\ habanera\ ticket\ benefit|extra\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ \$400|habanera\ ticket\ benefits\ \$400|habanera\ ticket\ benefit\ \$600|habanera\ ticket\ benefits\ \$600|habanera\ ticket\ benefit\ \$800|habanera\ ticket\ benefits\ \$800|habanera\ ticket\ benefit\ \$900|habanera\ ticket\ benefits\ \$900|habanera\ ticket\ benefit\ of\ \$900|habanera\ ticket\ benefits\ of\ \$900|habanera\ ticket\ benefit\ worth\ \$900|habanera\ ticket\ benefits\ worth\ \$900|habanera\ ticket\ benefit\ up\ to\ \$900|habanera\ ticket\ benefits\ up\ to\ \$900|habanera\ ticket\ benefit\ for\ moms|habanera\ ticket\ benefits\ for\ moms|habanera\ ticket\ benefit\ for\ mothers|habanera\ ticket\ benefits\ for\ mothers|habanera\ ticket\ benefit\ for\ kids|habanera\ ticket\ benefits\ for\ kids|habanera\ ticket\ benefit\ for\ children|habanera\ ticket\ benefits\ for\ children|habanera\ ticket\ benefit\ for\ seniors|habanera\ ticket\ benefits\ for\ seniors|habanera\ ticket\ benefit\ for\ retirees|habanera\ ticket\ benefits\ for\ retirees|habanera\ ticket\ benefit\ for\ veterans|habanera\ ticket\ benefits\ for\ veterans|habanera\ ticket\ benefit\ for\ spouses|habanera\ ticket\ benefits\ for\ spouses|habanera\ ticket\ benefit\ for\ partners|habanera\ ticket\ benefits\ for\ partners|habanera\ ticket\ benefit\ for\ families|habanera\ ticket\ benefits\ for\ families|habanera\ ticket\ benefit\ for\ dependents|habanera\ ticket\ benefits\ for\ dependents|habanera\ ticket\ benefit\ card|habanera\ ticket\ benefits\ card|habanera\ ticket\ benefit\ pass|habanera\ ticket\ benefits\ pass|habanera\ ticket\ benefit\ access|habanera\ ticket\ benefits\ access|habanera\ ticket\ benefit\ entry|habanera\ ticket\ benefits\ entry|habanera\ ticket\ benefit\ \$1000|habanera\ ticket\ benefits\ \$1000|habanera\ ticket\ benefit\ worth\ \$1000|habanera\ ticket\ benefits\ worth\ \$1000|habanera\ ticket\ benefit\ up\ to\ \$1000|habanera\ ticket\ benefits\ up\ to\ \$1000|habanera\ ticket\ benefit\ \$125|habanera\ ticket\ benefits\ \$125|habanera\ ticket\ benefit\ \$175|habanera\ ticket\ benefits\ \$175|habanera\ ticket\ benefit\ for\ grandparents|habanera\ ticket\ benefits\ for\ grandparents|habanera\ ticket\ benefit\ for\ toddlers|habanera\ ticket\ benefits\ for\ toddlers|habanera\ ticket\ benefit\ for\ infants|habanera\ ticket\ benefits\ for\ infants|habanera\ ticket\ benefit\ for\ babies|habanera\ ticket\ benefits\ for\ babies|habanera\ ticket\ benefit\ for\ teens|habanera\ ticket\ benefits\ for\ teens|habanera\ ticket\ benefit\ for\ teenagers|habanera\ ticket\ benefits\ for\ teenagers|habanera\ ticket\ benefit\ for\ adults|habanera\ ticket\ benefits\ for\ adults|habanera\ ticket\ benefit\ for\ women|habanera\ ticket\ benefits\ for\ women|habanera\ ticket\ benefit\ for\ men|habanera\ ticket\ benefits\ for\ men|habanera\ ticket\ benefit\ for\ girls|habanera\ ticket\ benefits\ for\ girls|habanera\ ticket\ benefit\ for\ boys|habanera\ ticket\ benefits\ for\ boys|habanera\ ticket\ benefit\ ticket|habanera\ ticket\ benefits\ ticket|habanera\ ticket\ benefits\ voucher|habanera\ ticket\ benefit\ membership|habanera\ ticket\ benefits\ membership|habanera\ ticket\ benefit\ subscription|habanera\ ticket\ benefits\ subscription|habanera\ ticket\ benefit\ \$1500|habanera\ ticket\ benefits\ \$1500|habanera\ ticket\ benefit\ worth\ \$1500|habanera\ ticket\ benefits\ worth\ \$1500|habanera\ ticket\ benefit\ up\ to\ \$1500|habanera\ ticket\ benefits\ up\ to\ \$1500|habanera\ ticket\ benefit\ \$225|habanera\ ticket\ benefits\ \$225|habanera\ ticket\ benefit\ \$275|habanera\ ticket\ benefits\ \$275|habanera\ ticket\ benefit\ is\ included|habanera\ ticket\ benefits\ are\ included|habanera\ ticket\ benefit\ is\ provided|habanera\ ticket\ benefits\ are\ provided|habanera\ ticket\ benefit\ \-\ included|habanera\ ticket\ benefits\ \-\ included|habanera\ ticket\ benefit\ \-\ provided|habanera\ ticket\ benefits\ \-\ provided|a\ monthly\ habanera\ ticket\ benefit|a\ monthly\ habanera\ ticket\ benefits|the\ monthly\ habanera\ ticket\ benefit|habanera\ ticket\ benefit\ per\ month|habanera\ ticket\ benefits\ per\ month|habanera\ ticket\ benefit\ per\ year|habanera\ ticket\ benefits\ per\ year|habanera\ ticket\ benefit\ \(worth\ \$100\)|habanera\ ticket\ benefits\ \(worth\ \$100\)|habanera\ ticket\ benefit\ \&\ more|habanera\ ticket\ benefits\ \&\ more|habanera\ ticket\ benefit\ from\ day\ one|habanera\ ticket\ benefits\ from\ day\ one|habanera\ ticket\ benefit\ for\ every\ employee|habanera\ ticket\ benefits\ for\ every\ employee|habanera\ ticket\ benefit\ for\ each\ employee|habanera\ ticket\ benefits\ for\ each\ employee|habanera\ ticket\ benefit\ for\ every\ worker|habanera\ ticket\ benefits\ for\ every\ worker|habanera\ ticket\ benefit\ for\ each\ worker|habanera\ ticket\ benefits\ for\ each\ worker|habanera\ ticket\ benefit\ for\ employee|habanera\ ticket\ benefits\ for\ employee|habanera\ ticket\ benefit\ for\ worker|habanera\ ticket\ benefits\ for\ worker|habanera\ ticket\ benefit\ for\ all\ the\ staff|habanera\ ticket\ benefits\ for\ all\ the\ staff|habanera\ ticket\ benefit\ for\ all\ the\ employees|habanera\ ticket\ benefits\ for\ all\ the\ employees|habanera\ ticket\ benefit\ perks|habanera\ ticket\ benefits\ perks|habanera\ ticket\ benefit\ weekly|habanera\ ticket\ benefits\ weekly|habanera\ ticket\ benefit\ \$700|habanera\ ticket\ benefits\ \$700|habanera\ ticket\ benefit\ \$500|habanera\ ticket\ benefits\ \$500|habanera\ ticket\ benefit\ worth\ \$950|habanera\ ticket\ benefits\ worth\ \$950|habanera\ ticket\ benefit\ worth\ \$700|habanera\ ticket\ benefits\ worth\ \$700|habanera\ ticket\ benefit\ up\ to\ \$700|habanera\ ticket\ benefits\ up\ to\ \$700|habanera\ ticket\ benefit\ for\ sons|habanera\ ticket\ benefits\ for\ sons|habanera\ ticket\ benefit\ for\ daughters|habanera\ ticket\ benefits\ for\ daughters|habanera\ ticket\ benefit\ for\ siblings|habanera\ ticket\ benefits\ for\ siblings|habanera\ ticket\ benefit\ for\ brothers|habanera\ ticket\ benefits\ for\ brothers|habanera\ ticket\ benefit\ for\ sisters|habanera\ ticket\ benefits\ for\ sisters|habanera\ ticket\ benefit\ for\ husbands|habanera\ ticket\ benefits\ for\ husbands|habanera\ ticket\ benefit\ for\ wives|habanera\ ticket\ benefits\ for\ wives|habanera\ ticket\ benefit\ for\ grandchildren|habanera\ ticket\ benefits\ for\ grandchildren|habanera\ ticket\ benefit\ for\ nieces|habanera\ ticket\ benefits\ for\ nieces|habanera\ ticket\ benefit\ for\ nephews|habanera\ ticket\ benefits\ for\ nephews|habanera\ ticket\ benefit\ for\ uncles|habanera\ ticket\ benefits\ for\ uncles|habanera\ ticket\ benefit\ for\ aunts|habanera\ ticket\ benefits\ for\ aunts|habanera\ ticket\ benefit\ for\ cousins|habanera\ ticket\ benefits\ for\ cousins|habanera\ ticket\ benefit\ wallet|habanera\ ticket\ benefits\ wallet|habanera\ ticket\ benefit\ gift|habanera\ ticket\ benefits\ gift|habanera\ ticket\ benefit\ coupon|habanera\ ticket\ benefits\ coupon|habanera\ ticket\ benefit\ deal|habanera\ ticket\ benefits\ deal|habanera\ ticket\ benefit\ credit\ card|habanera\ ticket\ benefits\ credit\ card|habanera\ ticket\ benefit\ gift\ card|habanera\ ticket\ benefits\ gift\ card|habanera\ ticket\ benefit\ \$2000|habanera\ ticket\ benefits\ \$2000|habanera\ ticket\ benefit\ worth\ \$2000|habanera\ ticket\ benefits\ worth\ \$2000|habanera\ ticket\ benefit\ up\ to\ \$2000|habanera\ ticket\ benefits\ up\ to\ \$2000|habanera\ ticket\ benefit\ \$325|habanera\ ticket\ benefits\ \$325|habanera\ ticket\ benefit\ \$375|habanera\ ticket\ benefits\ \$375|habanera\ ticket\ benefit…|habanera\ ticket\ benefits…|habanera\ ticket\ benefit\ …|habanera\ ticket\ benefits\ …|habanera\ ticket\ benefit\-|habanera\ ticket\ benefits\-|habanera\ ticket\ benefit\ \-|habanera\ ticket\ benefits\ \-|habanera\ ticket\ benefit–|habanera\ ticket\ benefits–|habanera\ ticket\ benefit—|habanera\ ticket\ benefits—|habanera\ ticket\ benefit\ wallet\ for\ employees|habanera\ ticket\ benefits\ wallet\ for\ employees|habanera\ ticket\ benefit\ wallet\ for\ staff|habanera\ ticket\ benefits\ wallet\ for\ staff|habanera\ ticket\ benefit\ for\ in\-laws|habanera\ ticket\ benefits\ for\ in\-laws|habanera\ ticket\ benefit\ for\ stepchildren|habanera\ ticket\ benefits\ for\ stepchildren|habanera\ ticket\ benefit\ for\ stepkids|habanera\ ticket\ benefits\ for\ stepkids|habanera\ ticket\ benefit\ for\ foster\ children|habanera\ ticket\ benefits\ for\ foster\ children|habanera\ ticket\ benefit\ for\ adopted\ children|habanera\ ticket\ benefits\ for\ adopted\ children|habanera\ ticket\ benefit\ for\ godchildren|habanera\ ticket\ benefits\ for\ godchildren|habanera\ ticket\ benefit\ for\ grandsons|habanera\ ticket\ benefits\ for\ grandsons|habanera\ ticket\ benefit\ for\ granddaughters|habanera\ ticket\ benefits\ for\ granddaughters|habanera\ ticket\ benefit\ for\ great\-grandchildren|habanera\ ticket\ benefits\ for\ great\-grandchildren|habanera\ ticket\ benefit\ for\ parents\-in\-law|habanera\ ticket\ benefits\ for\ parents\-in\-law|habanera\ ticket\ benefit\ for\ mothers\-in\-law|habanera\ ticket\ benefits\ for\ mothers\-in\-law|habanera\ ticket\ benefit\ for\ fathers\-in\-law|habanera\ ticket\ benefits\ for\ fathers\-in\-law|habanera\ ticket\ benefit\ for\ sisters\-in\-law|habanera\ ticket\ benefits\ for\ sisters\-in\-law|habanera\ ticket\ benefit\ for\ brothers\-in\-law|habanera\ ticket\ benefits\ for\ brothers\-in\-law|habanera\ ticket\ benefit\ check|habanera\ ticket\ benefits\ check|habanera\ ticket\ benefit\ payout|habanera\ ticket\ benefits\ payout|habanera\ ticket\ benefit\ app|habanera\ ticket\ benefits\ app|habanera\ ticket\ benefit\ portal|habanera\ ticket\ benefits\ portal|habanera\ ticket\ benefit\ account|habanera\ ticket\ benefits\ account|habanera\ ticket\ benefit\ balance|habanera\ ticket\ benefits\ balance|habanera\ ticket\ benefit\ \$2500|habanera\ ticket\ benefits\ \$2500|habanera\ ticket\ benefit\ worth\ \$2500|habanera\ ticket\ benefits\ worth\ \$2500|habanera\ ticket\ benefit\ up\ to\ \$2500|habanera\ ticket\ benefits\ up\ to\ \$2500|habanera\ ticket\ benefit\ \$100|habanera\ ticket\ benefits\ \$100|habanera\ ticket\ benefit\ \$425|habanera\ ticket\ benefits\ \$425|habanera\ ticket\ benefit\ \$475|habanera\ ticket\ benefits\ \$475|habanera\ ticket\ benefit\ each\ month|habanera\ ticket\ benefits\ each\ month|habanera\ ticket\ benefit\ every\ month|habanera\ ticket\ benefits\ every\ month|habanera\ ticket\ benefit\ each\ year|habanera\ ticket\ benefits\ each\ year|habanera\ ticket\ benefit\ every\ year|habanera\ ticket\ benefits\ every\ year|habanera\ ticket\ benefit\ each\ week|habanera\ ticket\ benefits\ each\ week|habanera\ ticket\ benefit\ every\ week|habanera\ ticket\ benefits\ every\ week|habanera\ ticket\ benefit\ each\ day|habanera\ ticket\ benefits\ each\ day|habanera\ ticket\ benefit\ every\ day|habanera\ ticket\ benefits\ every\ day|habanera\ ticket\ benefit\ per\ week|habanera\ ticket\ benefits\ per\ week|habanera\ ticket\ benefit\ per\ day|habanera\ ticket\ benefits\ per\ day|habanera\ ticket\ benefit;|habanera\ ticket\ benefits;|habanera\ ticket\ benefit,|habanera\ ticket\ benefits,|habanera\ ticket\ benefit\ check\ for\ employees|habanera\ ticket\ benefits\ check\ for\ employees|habanera\ ticket\ benefit\ account\ for\ staff|habanera\ ticket\ benefits\ account\ for\ staff|free\ habanera\ ticket\ benefits\ for\ all\ staff|free\ habanera\ ticket\ benefit\ for\ all\ employees|free\ habanera\ ticket\ benefits\ for\ all\ employees|free\ habanera\ ticket\ benefits\ for\ team|free\ habanera\ ticket\ benefit\ for\ volunteers|free\ habanera\ ticket\ benefits\ for\ volunteers|free\ habanera\ ticket\ benefit\ for\ workers|free\ habanera\ ticket\ benefits\ for\ workers|free\ habanera\ ticket\ benefit\ for\ everyone|free\ habanera\ ticket\ benefits\ for\ everyone|free\ habanera\ ticket\ benefit\ for\ team\ members|free\ habanera\ ticket\ benefits\ for\ team\ members|free\ habanera\ ticket\ benefit\ for\ colleagues|free\ habanera\ ticket\ benefits\ for\ colleagues|includes\ habanera\ ticket\ benefit\ for\ staff|includes\ habanera\ ticket\ benefits\ for\ staff|includes\ habanera\ ticket\ benefit\ for\ employees|includes\ habanera\ ticket\ benefits\ for\ employees|includes\ habanera\ ticket\ benefit\ for\ all\ staff|includes\ habanera\ ticket\ benefits\ for\ all\ staff|includes\ habanera\ ticket\ benefit\ for\ all\ employees|includes\ habanera\ ticket\ benefits\ for\ all\ employees|includes\ habanera\ ticket\ benefit\ for\ team|includes\ habanera\ ticket\ benefits\ for\ team|includes\ habanera\ ticket\ benefit\ for\ volunteers|includes\ habanera\ ticket\ benefits\ for\ volunteers|includes\ habanera\ ticket\ benefit\ for\ workers|includes\ habanera\ ticket\ benefits\ for\ workers|includes\ habanera\ ticket\ benefit\ for\ everyone|includes\ habanera\ ticket\ benefits\ for\ everyone|includes\ habanera\ ticket\ benefit\ for\ team\ members|includes\ habanera\ ticket\ benefits\ for\ team\ members|includes\ habanera\ ticket\ benefit\ for\ colleagues|includes\ habanera\ ticket\ benefits\ for\ colleagues|with\ habanera\ ticket\ benefit\ for\ staff|with\ habanera\ ticket\ benefits\ for\ staff|with\ habanera\ ticket\ benefit\ for\ employees|with\ habanera\ ticket\ benefits\ for\ employees|with\ habanera\ ticket\ benefit\ for\ all\ staff|with\ habanera\ ticket\ benefits\ for\ all\ staff|with\ habanera\ ticket\ benefit\ for\ all\ employees|with\ habanera\ ticket\ benefits\ for\ all\ employees|with\ habanera\ ticket\ benefit\ for\ team|with\ habanera\ ticket\ benefits\ for\ team|with\ habanera\ ticket\ benefit\ for\ volunteers|with\ habanera\ ticket\ benefits\ for\ volunteers|with\ habanera\ ticket\ benefit\ for\ workers|with\ habanera\ ticket\ benefits\ for\ workers|with\ habanera\ ticket\ benefit\ for\ everyone|with\ habanera\ ticket\ benefits\ for\ everyone|with\ habanera\ ticket\ benefit\ for\ team\ members|with\ habanera\ ticket\ benefits\ for\ team\ members|with\ habanera\ ticket\ benefit\ for\ colleagues|with\ habanera\ ticket\ benefits\ for\ colleagues|our\ habanera\ ticket\ benefits\ for\ employees|our\ habanera\ ticket\ benefit\ for\ all\ staff|our\ habanera\ ticket\ benefits\ for\ all\ staff|our\ habanera\ ticket\ benefit\ for\ all\ employees|our\ habanera\ ticket\ benefits\ for\ all\ employees|our\ habanera\ ticket\ benefits\ for\ team|our\ habanera\ ticket\ benefit\ for\ volunteers|our\ habanera\ ticket\ benefits\ for\ volunteers|our\ habanera\ ticket\ benefit\ for\ workers|our\ habanera\ ticket\ benefits\ for\ workers|our\ habanera\ ticket\ benefit\ for\ everyone|our\ habanera\ ticket\ benefits\ for\ everyone|our\ habanera\ ticket\ benefit\ for\ team\ members|our\ habanera\ ticket\ benefits\ for\ team\ members|our\ habanera\ ticket\ benefit\ for\ colleagues|our\ habanera\ ticket\ benefits\ for\ colleagues|your\ habanera\ ticket\ benefits\ for\ staff|your\ habanera\ ticket\ benefit\ for\ employees|your\ habanera\ ticket\ benefits\ for\ employees|your\ habanera\ ticket\ benefit\ for\ all\ staff|your\ habanera\ ticket\ benefits\ for\ all\ staff|your\ habanera\ ticket\ benefit\ for\ all\ employees|your\ habanera\ ticket\ benefits\ for\ all\ employees|your\ habanera\ ticket\ benefit\ for\ team|your\ habanera\ ticket\ benefits\ for\ team|your\ habanera\ ticket\ benefit\ for\ volunteers|your\ habanera\ ticket\ benefits\ for\ volunteers|your\ habanera\ ticket\ benefit\ for\ workers|your\ habanera\ ticket\ benefits\ for\ workers|your\ habanera\ ticket\ benefit\ for\ everyone|your\ habanera\ ticket\ benefits\ for\ everyone|your\ habanera\ ticket\ benefit\ for\ team\ members|your\ habanera\ ticket\ benefits\ for\ team\ members|your\ habanera\ ticket\ benefit\ for\ colleagues|your\ habanera\ ticket\ benefits\ for\ colleagues|habanera\ ticket\ benefit\ for\ widows|habanera\ ticket\ benefits\ for\ widows|habanera\ ticket\ benefit\ for\ widowers|habanera\ ticket\ benefits\ for\ widowers|habanera\ ticket\ benefit\ for\ orphans|habanera\ ticket\ benefits\ for\ orphans|habanera\ ticket\ benefit\ for\ foster\ parents|habanera\ ticket\ benefits\ for\ foster\ parents|habanera\ ticket\ benefit\ for\ single\ parents|habanera\ ticket\ benefits\ for\ single\ parents|habanera\ ticket\ benefit\ for\ new\ parents|habanera\ ticket\ benefits\ for\ new\ parents|habanera\ ticket\ benefit\ for\ expecting\ mothers|habanera\ ticket\ benefits\ for\ expecting\ mothers|habanera\ ticket\ benefit\ for\ pregnant\ women|habanera\ ticket\ benefits\ for\ pregnant\ women|habanera\ ticket\ benefit\ helpline|habanera\ ticket\ benefits\ helpline|habanera\ ticket\ benefit\ hotline|habanera\ ticket\ benefits\ hotline|habanera\ ticket\ benefit\ center|habanera\ ticket\ benefits\ center|habanera\ ticket\ benefit\ centre|habanera\ ticket\ benefits\ centre|habanera\ ticket\ benefit\ office|habanera\ ticket\ benefits\ office|habanera\ ticket\ benefit\ desk|habanera\ ticket\ benefits\ desk|habanera\ ticket\ benefit\ line|habanera\ ticket\ benefits\ line|habanera\ ticket\ benefit\ \$3000|habanera\ ticket\ benefits\ \$3000|habanera\ ticket\ benefit\ worth\ \$3000|habanera\ ticket\ benefits\ worth\ \$3000|habanera\ ticket\ benefit\ up\ to\ \$3000|habanera\ ticket\ benefits\ up\ to\ \$3000|habanera\ ticket\ benefit\ \$525|habanera\ ticket\ benefits\ \$525|habanera\ ticket\ benefit\ \$575|habanera\ ticket\ benefits\ \$575|habanera\ ticket\ benefit\ twice\ a\ month|habanera\ ticket\ benefits\ twice\ a\ month|habanera\ ticket\ benefit\ twice\ a\ year|habanera\ ticket\ benefits\ twice\ a\ year|habanera\ ticket\ benefit\ once\ a\ month|habanera\ ticket\ benefits\ once\ a\ month|habanera\ ticket\ benefit\ once\ a\ year|habanera\ ticket\ benefits\ once\ a\ year|habanera\ ticket\ benefit\.\.|habanera\ ticket\ benefits\.\.|free\ habanera\-ticket\ benefit|free\ habanera\-ticket\ benefits|includes\ habanera\-ticket\ benefit|includes\ habanera\-ticket\ benefits|with\ habanera\-ticket\ benefit|with\ habanera\-ticket\ benefits|our\ habanera\-ticket\ benefit|our\ habanera\-ticket\ benefits|your\ habanera\-ticket\ benefit|your\ habanera\-ticket\ benefits|a\ habanera\-ticket\ benefits|the\ habanera\-ticket\ benefit|monthly\ habanera\-ticket\ benefit|monthly\ habanera\-ticket\ benefits|annual\ habanera\-ticket\ benefit|annual\ habanera\-ticket\ benefits|generous\ habanera\-ticket\ benefit|generous\ habanera\-ticket\ benefits|paid\ habanera\-ticket\ benefit|paid\ habanera\-ticket\ benefits|habanera\-ticket\ benefits\ for\ employees|habanera\-ticket\ benefits\ for\ all\ staff|habanera\-ticket\ benefits\ for\ all\ employees|habanera\-ticket\ benefits\ for\ team|habanera\-ticket\ benefit\ for\ volunteers|habanera\-ticket\ benefits\ for\ volunteers|habanera\-ticket\ benefit\ for\ workers|habanera\-ticket\ benefits\ for\ workers|habanera\-ticket\ benefit\ for\ everyone|habanera\-ticket\ benefits\ for\ everyone|habanera\-ticket\ benefit\ for\ team\ members|habanera\-ticket\ benefits\ for\ team\ members|habanera\-ticket\ benefit\ for\ colleagues|habanera\-ticket\ benefits\ for\ colleagues|habanera\-ticket\ benefit\ for\ contractors|habanera\-ticket\ benefits\ for\ contractors|habanera\-ticket\ benefit\ for\ interns|habanera\-ticket\ benefits\ for\ interns|habanera\-ticket\ benefit\ package|habanera\-ticket\ benefits\ package|habanera\-ticket\ benefit\ scheme|habanera\-ticket\ benefits\ scheme|habanera\-ticket\ benefit\ policy|habanera\-ticket\ benefits\ policy|habanera\-ticket\ benefit\ perk|habanera\-ticket\ benefits\ perk|habanera\-ticket\ benefit\ options|habanera\-ticket\ benefits\ options|habanera\ ticket\ benefit\ \$3500|habanera\ ticket\ benefits\ \$3500|habanera\ ticket\ benefit\ worth\ \$3500|habanera\ ticket\ benefits\ worth\ \$3500|habanera\ ticket\ benefit\ up\ to\ \$3500|habanera\ ticket\ benefits\ up\ to\ \$3500|habanera\ ticket\ benefit\ \$625|habanera\ ticket\ benefits\ \$625|habanera\ ticket\ benefit\ \$675|habanera\ ticket\ benefits\ \$675|habanera\ ticket\ benefit\ for\ stepparents|habanera\ ticket\ benefits\ for\ stepparents|habanera\ ticket\ benefit\ for\ stepmothers|habanera\ ticket\ benefits\ for\ stepmothers|habanera\ ticket\ benefit\ for\ stepfathers|habanera\ ticket\ benefits\ for\ stepfathers|habanera\ ticket\ benefit\ for\ godparents|habanera\ ticket\ benefits\ for\ godparents|habanera\ ticket\ benefit\ for\ godmothers|habanera\ ticket\ benefits\ for\ godmothers|habanera\ ticket\ benefit\ for\ godfathers|habanera\ ticket\ benefits\ for\ godfathers|habanera\ ticket\ benefit\ for\ boyfriends|habanera\ ticket\ benefits\ for\ boyfriends|habanera\ ticket\ benefit\ for\ girlfriends|habanera\ ticket\ benefits\ for\ girlfriends|habanera\ ticket\ benefit\ marketplace|habanera\ ticket\ benefits\ marketplace|habanera\ ticket\ benefit\ store|habanera\ ticket\ benefits\ store|habanera\ ticket\ benefit\ shop|habanera\ ticket\ benefits\ shop|habanera\ ticket\ benefit\ catalog|habanera\ ticket\ benefits\ catalog|habanera\ ticket\ benefit\ catalogue|habanera\ ticket\ benefits\ catalogue|habanera\ ticket\ benefit\ directory|habanera\ ticket\ benefits\ directory|habanera\ ticket\ benefit\ guide|habanera\ ticket\ benefits\ guide|habanera\ ticket\ benefit\ handbook|habanera\ ticket\ benefits\ handbook|habanera\ ticket\ benefit\ every\ other\ month|habanera\ ticket\ benefits\ every\ other\ month|habanera\ ticket\ benefit\ every\ other\ year|habanera\ ticket\ benefits\ every\ other\ year|habanera\ ticket\ benefit\ every\ other\ week|habanera\ ticket\ benefits\ every\ other\ week|habanera\ ticket\ benefit\ twice\ weekly|habanera\ ticket\ benefits\ twice\ weekly|habanera\ ticket\ benefit\ twice\ monthly|habanera\ ticket\ benefits\ twice\ monthly|habanera\ ticket\ benefit\ twice\ yearly|habanera\ ticket\ benefits\ twice\ yearly|habanera\ ticket\ benefit\ once\ weekly|habanera\ ticket\ benefits\ once\ weekly|habanera\ ticket\ benefits\.\.\.|"habanera\ ticket\ benefit"|"habanera\ ticket\ benefits"|'habanera\ ticket\ benefit'|'habanera\ ticket\ benefits'|“habanera\ ticket\ benefit”|“habanera\ ticket\ benefits”|‘habanera\ ticket\ benefit’|‘habanera\ ticket\ benefits’|\[habanera\ ticket\ benefit\]|\[habanera\ ticket\ benefits\]|\{habanera\ ticket\ benefit\}|\{habanera\ ticket\ benefits\}|«habanera\ ticket\ benefit»|«habanera\ ticket\ benefits»|\(habanera\ ticket\ benefit|\(habanera\ ticket\ benefits|\[habanera\ ticket\ benefit|\[habanera\ ticket\ benefits|habanera​\ ticket\ benefit|habanera​\ ticket\ benefits|habanera\ ticket\ bene​fit|habanera\ ticket\ bene​fits|habanera‌\ ticket\ benefit|habanera‌\ ticket\ benefits|habanera\ ticket\ bene‌fit|habanera\ ticket\ bene‌fits|habanera‍\ ticket\ benefit|habanera‍\ ticket\ benefits|habanera\ ticket\ bene‍fit|habanera\ ticket\ bene‍fits|habanera­\ ticket\ benefit|habanera­\ ticket\ benefits|habanera\ ticket\ bene­fit|habanera\ ticket\ bene­fits|habanera⁠\ ticket\ benefit|habanera⁠\ ticket\ benefits|habanera\ ticket\ bene⁠fit|habanera\ ticket\ bene⁠fits|habanera﻿\ ticket\ benefit|habanera﻿\ ticket\ benefits|habanera\ ticket\ bene﻿fit|habanera\ ticket\ bene﻿fits|habanera\ ticket\ benefit\ \&\ perks|habanera\ ticket\ benefits\ \&\ perks|habanera\ ticket\ benefit\ \+\ perks|habanera\ ticket\ benefits\ \+\ perks|habanera\ ticket\ benefit\ \&\ benefits|habanera\ ticket\ benefits\ \&\ benefits|habanera\ ticket\ benefit\ \+\ benefits|habanera\ ticket\ benefits\ \+\ benefits|habanera\ ticket\ benefit\ \&\ extras|habanera\ ticket\ benefits\ \&\ extras|habanera\ ticket\ benefit\ \+\ extras|habanera\ ticket\ benefits\ \+\ extras|plus\ habanera\ ticket\ benefit|plus\ habanera\ ticket\ benefits|plus\ habanera\ ticket\ benefit\ program|plus\ habanera\ ticket\ benefits\ program|also\ habanera\ ticket\ benefit|also\ habanera\ ticket\ benefits|also\ habanera\ ticket\ benefit\ program|also\ habanera\ ticket\ benefits\ program|our\ habanera\ ticket\ benefit\ scheme|our\ habanera\ ticket\ benefits\ scheme|our\ habanera\ ticket\ benefit\ perk|our\ habanera\ ticket\ benefits\ perk|your\ habanera\ ticket\ benefits\ program|your\ habanera\ ticket\ benefits\ plan|your\ habanera\ ticket\ benefit\ package|your\ habanera\ ticket\ benefits\ package|your\ habanera\ ticket\ benefit\ scheme|your\ habanera\ ticket\ benefits\ scheme|your\ habanera\ ticket\ benefit\ perk|your\ habanera\ ticket\ benefits\ perk|the\ habanera\ ticket\ benefits\ program|the\ habanera\ ticket\ benefits\ scheme|the\ habanera\ ticket\ benefits\ perk|a\ habanera\ ticket\ benefits\ scheme|a\ habanera\ ticket\ benefits\ perk|free\ habanera\ ticket\ benefit\ package|free\ habanera\ ticket\ benefits\ package|free\ habanera\ ticket\ benefit\ scheme|free\ habanera\ ticket\ benefits\ scheme|free\ habanera\ ticket\ benefit\ perk|free\ habanera\ ticket\ benefits\ perk|staff\ habanera\ ticket\ benefits\ program|staff\ habanera\ ticket\ benefit\ plan|staff\ habanera\ ticket\ benefits\ plan|staff\ habanera\ ticket\ benefit\ package|staff\ habanera\ ticket\ benefits\ package|staff\ habanera\ ticket\ benefit\ scheme|staff\ habanera\ ticket\ benefits\ scheme|staff\ habanera\ ticket\ benefit\ perk|staff\ habanera\ ticket\ benefits\ perk|employee\ habanera\ ticket\ benefits\ plan|employee\ habanera\ ticket\ benefit\ package|employee\ habanera\ ticket\ benefits\ package|employee\ habanera\ ticket\ benefit\ scheme|employee\ habanera\ ticket\ benefits\ scheme|employee\ habanera\ ticket\ benefit\ perk|employee\ habanera\ ticket\ benefits\ perk|monthly\ habanera\ ticket\ benefit\ scheme|monthly\ habanera\ ticket\ benefits\ scheme|monthly\ habanera\ ticket\ benefit\ perk|monthly\ habanera\ ticket\ benefits\ perk|annual\ habanera\ ticket\ benefits\ program|annual\ habanera\ ticket\ benefits\ plan|annual\ habanera\ ticket\ benefits\ package|annual\ habanera\ ticket\ benefit\ scheme|annual\ habanera\ ticket\ benefits\ scheme|annual\ habanera\ ticket\ benefit\ perk|annual\ habanera\ ticket\ benefits\ perk|generous\ habanera\ ticket\ benefits\ plan|generous\ habanera\ ticket\ benefits\ package|generous\ habanera\ ticket\ benefit\ scheme|generous\ habanera\ ticket\ benefits\ scheme|generous\ habanera\ ticket\ benefit\ perk|generous\ habanera\ ticket\ benefits\ perk|paid\ habanera\ ticket\ benefit\ program|paid\ habanera\ ticket\ benefits\ program|paid\ habanera\ ticket\ benefit\ plan|paid\ habanera\ ticket\ benefits\ plan|paid\ habanera\ ticket\ benefit\ package|paid\ habanera\ ticket\ benefits\ package|paid\ habanera\ ticket\ benefit\ scheme|paid\ habanera\ ticket\ benefits\ scheme|paid\ habanera\ ticket\ benefit\ perk|paid\ habanera\ ticket\ benefits\ perk|includes\ habanera\ ticket\ benefits\ program|includes\ habanera\ ticket\ benefit\ plan|includes\ habanera\ ticket\ benefits\ plan|includes\ habanera\ ticket\ benefit\ package|includes\ habanera\ ticket\ benefits\ package|includes\ habanera\ ticket\ benefit\ scheme|includes\ habanera\ ticket\ benefits\ scheme|includes\ habanera\ ticket\ benefit\ perk|includes\ habanera\ ticket\ benefits\ perk|with\ habanera\ ticket\ benefit\ program|with\ habanera\ ticket\ benefits\ program|with\ habanera\ ticket\ benefit\ plan|with\ habanera\ ticket\ benefits\ plan|with\ habanera\ ticket\ benefit\ package|with\ habanera\ ticket\ benefits\ package|with\ habanera\ ticket\ benefit\ scheme|with\ habanera\ ticket\ benefits\ scheme|with\ habanera\ ticket\ benefit\ perk|with\ habanera\ ticket\ benefits\ perk|habanera\ ticket\ benefit\ for\ fiances|habanera\ ticket\ benefits\ for\ fiances|habanera\ ticket\ benefit\ for\ fiancees|habanera\ ticket\ benefits\ for\ fiancees|habanera\ ticket\ benefit\ for\ roommates|habanera\ ticket\ benefits\ for\ roommates|habanera\ ticket\ benefit\ for\ housemates|habanera\ ticket\ benefits\ for\ housemates|habanera\ ticket\ benefit\ for\ neighbors|habanera\ ticket\ benefits\ for\ neighbors|habanera\ ticket\ benefit\ for\ neighbours|habanera\ ticket\ benefits\ for\ neighbours|habanera\ ticket\ benefit\ for\ guests|habanera\ ticket\ benefits\ for\ guests|habanera\ ticket\ benefit\ for\ visitors|habanera\ ticket\ benefits\ for\ visitors|habanera\ ticket\ benefit\ lounge|habanera\ ticket\ benefits\ lounge|habanera\ ticket\ benefit\ room|habanera\ ticket\ benefits\ room|habanera\ ticket\ benefit\ space|habanera\ ticket\ benefits\ space|habanera\ ticket\ benefit\ area|habanera\ ticket\ benefits\ area|habanera\ ticket\ benefit\ zone|habanera\ ticket\ benefits\ zone|habanera\ ticket\ benefit\ corner|habanera\ ticket\ benefits\ corner|habanera\ ticket\ benefit\ hub|habanera\ ticket\ benefits\ hub|habanera\ ticket\ benefit\ club|habanera\ ticket\ benefits\ club|habanera\ ticket\ benefit\ \$4000|habanera\ ticket\ benefits\ \$4000|habanera\ ticket\ benefit\ worth\ \$4000|habanera\ ticket\ benefits\ worth\ \$4000|habanera\ ticket\ benefit\ up\ to\ \$4000|habanera\ ticket\ benefits\ up\ to\ \$4000|habanera\ ticket\ benefit\ \$725|habanera\ ticket\ benefits\ \$725|habanera\ ticket\ benefit\ \$775|habanera\ ticket\ benefits\ \$775|habanera\ ticket\ benefit\ every\ fortnight|habanera\ ticket\ benefits\ every\ fortnight|habanera\ ticket\ benefit\ fortnightly|habanera\ ticket\ benefits\ fortnightly|habanera\ ticket\ benefit\ biweekly|habanera\ ticket\ benefits\ biweekly|habanera\ ticket\ benefit\ every\ two\ weeks|habanera\ ticket\ benefits\ every\ two\ weeks|habanera\ ticket\ benefit\ every\ two\ months|habanera\ ticket\ benefits\ every\ two\ months|habanera\ ticket\ benefit\~|habanera\ ticket\ benefits\~|habanera\ ticket\ benefit\*|habanera\ ticket\ benefits\*|habanera\ ticket\ benefit\ for\ landlords|habanera\ ticket\ benefits\ for\ landlords|habanera\ ticket\ benefit\ for\ landladies|habanera\ ticket\ benefits\ for\ landladies|habanera\ ticket\ benefit\ for\ tenants|habanera\ ticket\ benefits\ for\ tenants|habanera\ ticket\ benefit\ for\ renters|habanera\ ticket\ benefits\ for\ renters|habanera\ ticket\ benefit\ for\ homeowners|habanera\ ticket\ benefits\ for\ homeowners|habanera\ ticket\ benefit\ for\ residents|habanera\ ticket\ benefits\ for\ residents|habanera\ ticket\ benefit\ for\ occupants|habanera\ ticket\ benefits\ for\ occupants|habanera\ ticket\ benefit\ for\ dwellers|habanera\ ticket\ benefits\ for\ dwellers|habanera\ ticket\ benefit\ for\ lodgers|habanera\ ticket\ benefits\ for\ lodgers|habanera\ ticket\ benefit\ for\ boarders|habanera\ ticket\ benefits\ for\ boarders|habanera\ ticket\ benefit\ arena|habanera\ ticket\ benefits\ arena|habanera\ ticket\ benefit\ stadium|habanera\ ticket\ benefits\ stadium|habanera\ ticket\ benefit\ venue|habanera\ ticket\ benefits\ venue|habanera\ ticket\ benefit\ campus|habanera\ ticket\ benefits\ campus|habanera\ ticket\ benefit\ facility|habanera\ ticket\ benefits\ facility|habanera\ ticket\ benefit\ complex|habanera\ ticket\ benefits\ complex|habanera\ ticket\ benefit\ pavilion|habanera\ ticket\ benefits\ pavilion|habanera\ ticket\ benefit\ terrace|habanera\ ticket\ benefits\ terrace|habanera\ ticket\ benefit\ balcony|habanera\ ticket\ benefits\ balcony|habanera\ ticket\ benefit\ deck|habanera\ ticket\ benefits\ deck|habanera\ ticket\ benefit\ patio|habanera\ ticket\ benefits\ patio|habanera\ ticket\ benefit\ \$4500|habanera\ ticket\ benefits\ \$4500|habanera\ ticket\ benefit\ worth\ \$4500|habanera\ ticket\ benefits\ worth\ \$4500|habanera\ ticket\ benefit\ up\ to\ \$4500|habanera\ ticket\ benefits\ up\ to\ \$4500|habanera\ ticket\ benefit\ \$825|habanera\ ticket\ benefits\ \$825|habanera\ ticket\ benefit\ \$875|habanera\ ticket\ benefits\ \$875|habanera\ ticket\ benefit\ each\ quarter|habanera\ ticket\ benefits\ each\ quarter|habanera\ ticket\ benefit\ per\ quarter|habanera\ ticket\ benefits\ per\ quarter|habanera\ ticket\ benefit\ every\ semester|habanera\ ticket\ benefits\ every\ semester|habanera\ ticket\ benefit\ each\ semester|habanera\ ticket\ benefits\ each\ semester|habanera\ ticket\ benefit\ per\ semester|habanera\ ticket\ benefits\ per\ semester|habanera\ ticket\ benefit\ every\ trimester|habanera\ ticket\ benefits\ every\ trimester|habanera\ ticket\ benefit\^|habanera\ ticket\ benefits\^|habanera\ ticket\ benefit\#|habanera\ ticket\ benefits\#|habanera\ ticket\ benefit@|habanera\ ticket\ benefits@|•habanera\ ticket\ benefit|•habanera\ ticket\ benefits|\*\ habanera\ ticket\ benefit|\*\ habanera\ ticket\ benefits|>\ habanera\ ticket\ benefit|>\ habanera\ ticket\ benefits|—\ habanera\ ticket\ benefit|—\ habanera\ ticket\ benefits|–\ habanera\ ticket\ benefit|–\ habanera\ ticket\ benefits|enjoy\ habanera\ ticket\ benefit|enjoy\ habanera\ ticket\ benefits|enjoy\ habanera\ ticket\ benefit\ program|enjoy\ habanera\ ticket\ benefits\ program|get\ habanera\ ticket\ benefit|get\ habanera\ ticket\ benefits|get\ habanera\ ticket\ benefit\ program|get\ habanera\ ticket\ benefits\ program|receive\ habanera\ ticket\ benefit|receive\ habanera\ ticket\ benefits|receive\ habanera\ ticket\ benefit\ program|receive\ habanera\ ticket\ benefits\ program|offering\ habanera\ ticket\ benefit|offering\ habanera\ ticket\ benefits|offering\ habanera\ ticket\ benefit\ program|offering\ habanera\ ticket\ benefits\ program|providing\ habanera\ ticket\ benefit|providing\ habanera\ ticket\ benefits|providing\ habanera\ ticket\ benefit\ program|providing\ habanera\ ticket\ benefits\ program|featuring\ habanera\ ticket\ benefit|featuring\ habanera\ ticket\ benefits|featuring\ habanera\ ticket\ benefit\ program|featuring\ habanera\ ticket\ benefits\ program|habanera\ ticket\ benefit\ \&\ rewards|habanera\ ticket\ benefits\ \&\ rewards|habanera\ ticket\ benefit\ \+\ rewards|habanera\ ticket\ benefits\ \+\ rewards|habanera\ ticket\ benefit\ \&\ savings|habanera\ ticket\ benefits\ \&\ savings|habanera\ ticket\ benefit\ \+\ savings|habanera\ ticket\ benefits\ \+\ savings|habanera\ ticket\ benefit\ \&\ discounts|habanera\ ticket\ benefits\ \&\ discounts|habanera\ ticket\ benefit\ \+\ discounts|habanera\ ticket\ benefits\ \+\ discounts|‹habanera\ ticket\ benefit›|‹habanera\ ticket\ benefits›|„habanera\ ticket\ benefit“|„habanera\ ticket\ benefits“|〈habanera\ ticket\ benefit〉|〈habanera\ ticket\ benefits〉|​habanera\ ticket\ benefit|​habanera\ ticket\ benefits|habanera\ ticket\ benefit​|habanera\ ticket\ benefits​|⁠habanera\ ticket\ benefit|⁠habanera\ ticket\ benefits|habanera\ ticket\ benefit⁠|habanera\ ticket\ benefits⁠|﻿habanera\ ticket\ benefit|﻿habanera\ ticket\ benefits|habanera\ ticket\ benefit﻿|habanera\ ticket\ benefits﻿|great\ habanera\ ticket\ benefit|great\ habanera\ ticket\ benefits|great\ habanera\ ticket\ benefit\ program|discounted\ habanera\ ticket\ benefit|discounted\ habanera\ ticket\ benefits|discounted\ habanera\ ticket\ benefit\ program|employer\-paid\ habanera\ ticket\ benefit|employer\-paid\ habanera\ ticket\ benefits|employer\-paid\ habanera\ ticket\ benefit\ program|company\-paid\ habanera\ ticket\ benefit|company\-paid\ habanera\ ticket\ benefits|company\-paid\ habanera\ ticket\ benefit\ program|exclusive\ habanera\ ticket\ benefit|exclusive\ habanera\ ticket\ benefits|exclusive\ habanera\ ticket\ benefit\ program|premium\ habanera\ ticket\ benefit|premium\ habanera\ ticket\ benefits|premium\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ after\ probation|habanera\ ticket\ benefits\ after\ probation|habanera\ ticket\ benefit\ for\ part\-time\ employees|habanera\ ticket\ benefits\ for\ part\-time\ employees|habanera\ ticket\ benefit\ for\ full\-time\ employees|habanera\ ticket\ benefits\ for\ full\-time\ employees|habanera\ ticket\ benefit\?\?|habanera\ ticket\ benefits\?\?|habanera\ ticket\ benefits!\?|habanera\ ticket\ benefit\ for\ customers|habanera\ ticket\ benefits\ for\ customers|habanera\ ticket\ benefit\ for\ clients|habanera\ ticket\ benefits\ for\ clients|habanera\ ticket\ benefits\ for\ members|habanera\ ticket\ benefit\ for\ subscribers|habanera\ ticket\ benefits\ for\ subscribers|habanera\ ticket\ benefit\ for\ patrons|habanera\ ticket\ benefits\ for\ patrons|habanera\ ticket\ benefit\ for\ shoppers|habanera\ ticket\ benefits\ for\ shoppers|habanera\ ticket\ benefit\ for\ buyers|habanera\ ticket\ benefits\ for\ buyers|habanera\ ticket\ benefit\ for\ users|habanera\ ticket\ benefits\ for\ users|habanera\ ticket\ benefit\ studio|habanera\ ticket\ benefits\ studio|habanera\ ticket\ benefit\ gymnasium|habanera\ ticket\ benefits\ gymnasium|habanera\ ticket\ benefit\ courtyard|habanera\ ticket\ benefits\ courtyard|habanera\ ticket\ benefit\ garden|habanera\ ticket\ benefits\ garden|habanera\ ticket\ benefit\ rooftop|habanera\ ticket\ benefits\ rooftop|habanera\ ticket\ benefit\ clubhouse|habanera\ ticket\ benefits\ clubhouse|habanera\ ticket\ benefit\ lodge|habanera\ ticket\ benefits\ lodge|habanera\ ticket\ benefit\ resort|habanera\ ticket\ benefits\ resort|habanera\ ticket\ benefit\ \$5000|habanera\ ticket\ benefits\ \$5000|habanera\ ticket\ benefit\ worth\ \$5000|habanera\ ticket\ benefits\ worth\ \$5000|habanera\ ticket\ benefit\ up\ to\ \$5000|habanera\ ticket\ benefits\ up\ to\ \$5000|habanera\ ticket\ benefit\ \$925|habanera\ ticket\ benefits\ \$925|habanera\ ticket\ benefit\ \$975|habanera\ ticket\ benefits\ \$975|habanera\ ticket\ benefit\ per\ annum|habanera\ ticket\ benefits\ per\ annum|habanera\ ticket\ benefit\ each\ trimester|habanera\ ticket\ benefits\ each\ trimester|habanera\ ticket\ benefit\ per\ trimester|habanera\ ticket\ benefits\ per\ trimester|habanera\ ticket\ benefit\ every\ academic\ year|habanera\ ticket\ benefits\ every\ academic\ year|habanera\ ticket\ benefit\ each\ academic\ year|habanera\ ticket\ benefits\ each\ academic\ year|claim\ habanera\ ticket\ benefit|claim\ habanera\ ticket\ benefits|redeem\ habanera\ ticket\ benefit|redeem\ habanera\ ticket\ benefits|unlock\ habanera\ ticket\ benefit|unlock\ habanera\ ticket\ benefits|access\ habanera\ ticket\ benefit|access\ habanera\ ticket\ benefits|explore\ habanera\ ticket\ benefit|explore\ habanera\ ticket\ benefits|discover\ habanera\ ticket\ benefit|discover\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ \&\ bonuses|habanera\ ticket\ benefits\ \&\ bonuses|habanera\ ticket\ benefit\ \+\ bonuses|habanera\ ticket\ benefits\ \+\ bonuses|habanera\ ticket\ benefit\ \&\ offers|habanera\ ticket\ benefits\ \&\ offers|habanera\ ticket\ benefit\ \+\ offers|habanera\ ticket\ benefits\ \+\ offers|habanera\ ticket\ benefit\ \&\ deals|habanera\ ticket\ benefits\ \&\ deals|habanera\ ticket\ benefit\ \+\ deals|habanera\ ticket\ benefits\ \+\ deals|《habanera\ ticket\ benefit》|《habanera\ ticket\ benefits》|「habanera\ ticket\ benefit」|「habanera\ ticket\ benefits」|【habanera\ ticket\ benefit】|【habanera\ ticket\ benefits】|habanera\ ticket\ benefit%|habanera\ ticket\ benefits%|amazing\ habanera\ ticket\ benefit|amazing\ habanera\ ticket\ benefits|amazing\ habanera\ ticket\ benefit\ program|wonderful\ habanera\ ticket\ benefit|wonderful\ habanera\ ticket\ benefits|wonderful\ habanera\ ticket\ benefit\ program|outstanding\ habanera\ ticket\ benefit|outstanding\ habanera\ ticket\ benefits|outstanding\ habanera\ ticket\ benefit\ program|exceptional\ habanera\ ticket\ benefit|exceptional\ habanera\ ticket\ benefits|exceptional\ habanera\ ticket\ benefit\ program|special\ habanera\ ticket\ benefit|special\ habanera\ ticket\ benefits|special\ habanera\ ticket\ benefit\ program|unique\ habanera\ ticket\ benefit|unique\ habanera\ ticket\ benefits|unique\ habanera\ ticket\ benefit\ program|\$200\ habanera\ ticket\ benefit|\$200\ habanera\ ticket\ benefits|\$500\ habanera\ ticket\ benefit|\$500\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ up\ to\ \$500|habanera\ ticket\ benefits\ up\ to\ \$500|habanera\ ticket\ benefit\ on\ fridays|habanera\ ticket\ benefits\ on\ fridays|habanera\ ticket\ benefit\ on\ weekends|habanera\ ticket\ benefits\ on\ weekends|habanera\ ticket\ benefit\ every\ friday|habanera\ ticket\ benefit\ each\ friday|habanera\ ticket\ benefit\ for\ athletes|habanera\ ticket\ benefits\ for\ athletes|habanera\ ticket\ benefit\ for\ players|habanera\ ticket\ benefits\ for\ players|habanera\ ticket\ benefit\ for\ coaches|habanera\ ticket\ benefits\ for\ coaches|habanera\ ticket\ benefit\ for\ referees|habanera\ ticket\ benefits\ for\ referees|habanera\ ticket\ benefit\ for\ spectators|habanera\ ticket\ benefits\ for\ spectators|habanera\ ticket\ benefit\ for\ fans|habanera\ ticket\ benefits\ for\ fans|habanera\ ticket\ benefit\ for\ supporters|habanera\ ticket\ benefits\ for\ supporters|habanera\ ticket\ benefit\ field|habanera\ ticket\ benefits\ field|habanera\ ticket\ benefit\ court|habanera\ ticket\ benefits\ court|habanera\ ticket\ benefit\ pitch|habanera\ ticket\ benefits\ pitch|habanera\ ticket\ benefit\ rink|habanera\ ticket\ benefits\ rink|habanera\ ticket\ benefit\ pool|habanera\ ticket\ benefits\ pool|habanera\ ticket\ benefit\ track|habanera\ ticket\ benefits\ track|habanera\ ticket\ benefit\ trail|habanera\ ticket\ benefits\ trail|habanera\ ticket\ benefit\ beach|habanera\ ticket\ benefits\ beach|habanera\ ticket\ benefit\ \$5500|habanera\ ticket\ benefits\ \$5500|habanera\ ticket\ benefit\ worth\ \$5500|habanera\ ticket\ benefits\ worth\ \$5500|habanera\ ticket\ benefit\ up\ to\ \$5500|habanera\ ticket\ benefits\ up\ to\ \$5500|habanera\ ticket\ benefit\ \$1025|habanera\ ticket\ benefits\ \$1025|habanera\ ticket\ benefit\ \$1075|habanera\ ticket\ benefits\ \$1075|habanera\ ticket\ benefit\ each\ season|habanera\ ticket\ benefits\ each\ season|habanera\ ticket\ benefit\ per\ season|habanera\ ticket\ benefits\ per\ season|habanera\ ticket\ benefit\ every\ term|habanera\ ticket\ benefits\ every\ term|habanera\ ticket\ benefit\ each\ term|habanera\ ticket\ benefits\ each\ term|habanera\ ticket\ benefit\ per\ term|habanera\ ticket\ benefits\ per\ term|join\ habanera\ ticket\ benefit|join\ habanera\ ticket\ benefits|try\ habanera\ ticket\ benefit|try\ habanera\ ticket\ benefits|book\ habanera\ ticket\ benefit|book\ habanera\ ticket\ benefits|reserve\ habanera\ ticket\ benefit|reserve\ habanera\ ticket\ benefits|schedule\ habanera\ ticket\ benefit|schedule\ habanera\ ticket\ benefits|attend\ habanera\ ticket\ benefit|attend\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ \&\ prizes|habanera\ ticket\ benefits\ \&\ prizes|habanera\ ticket\ benefit\ \+\ prizes|habanera\ ticket\ benefits\ \+\ prizes|habanera\ ticket\ benefit\ \&\ gifts|habanera\ ticket\ benefits\ \&\ gifts|habanera\ ticket\ benefit\ \+\ gifts|habanera\ ticket\ benefits\ \+\ gifts|habanera\ ticket\ benefit\ \&\ treats|habanera\ ticket\ benefits\ \&\ treats|habanera\ ticket\ benefit\ \+\ treats|habanera\ ticket\ benefits\ \+\ treats|〔habanera\ ticket\ benefit〕|〔habanera\ ticket\ benefits〕|『habanera\ ticket\ benefit』|『habanera\ ticket\ benefits』|habanera\ ticket\ benefit_|habanera\ ticket\ benefits_|habanera\ ticket\ benefit>|habanera\ ticket\ benefits>|our\ weekly\ habanera\ ticket\ benefit|our\ weekly\ habanera\ ticket\ benefits|our\ monthly\ habanera\ ticket\ benefit|our\ monthly\ habanera\ ticket\ benefits|habanera\ ticket\ benefits\ of\ \$75|weekly\ habanera\ ticket\ benefits\ package|habanera\ ticket\ benefit\ for\ casual\ staff|habanera\ ticket\ benefits\ for\ casual\ staff|habanera\ ticket\ benefit\ for\ agency\ staff|habanera\ ticket\ benefits\ for\ agency\ staff|habanera\ ticket\ benefit\ for\ associates|habanera\ ticket\ benefits\ for\ associates|habanera\ ticket\ benefit\ for\ consultants|habanera\ ticket\ benefits\ for\ consultants|habanera\ ticket\ benefit\ for\ bar\ staff|habanera\ ticket\ benefits\ for\ bar\ staff|habanera\ ticket\ benefit\ for\ leadership|habanera\ ticket\ benefits\ for\ leadership|habanera\ ticket\ benefit\ for\ supervisors|habanera\ ticket\ benefits\ for\ supervisors|habanera\ ticket\ benefit\ of\ 200\ dollars|habanera\ ticket\ benefits\ of\ 200\ dollars|habanera\ ticket\ benefit\ for\ employees\ only|habanera\ ticket\ benefits\ for\ employees\ only|habanera\ ticket\ benefit\ up\ to\ \$50|habanera\ ticket\ benefits\ up\ to\ \$50|habanera\ ticket\ benefit\ \$50|habanera\ ticket\ benefits\ \$50|habanera\ ticket\ benefit\ \-\ free|habanera\ ticket\ benefits\ \-\ free|habanera\ ticket\ benefit\ starting\ now|habanera\ ticket\ benefits\ starting\ now|unlimited\ habanera\ ticket\ benefit|unlimited\ habanera\ ticket\ benefits|unlimited\ habanera\ ticket\ benefit\ program|full\ habanera\ ticket\ benefit|full\ habanera\ ticket\ benefits|full\ habanera\ ticket\ benefit\ program|comprehensive\ habanera\ ticket\ benefit|comprehensive\ habanera\ ticket\ benefits|comprehensive\ habanera\ ticket\ benefit\ program|onsite\ habanera\ ticket\ benefit|onsite\ habanera\ ticket\ benefits|onsite\ habanera\ ticket\ benefit\ program|on\-site\ habanera\ ticket\ benefit|on\-site\ habanera\ ticket\ benefits|on\-site\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ programme|habanera\ ticket\ benefits\ programme|habanera\ ticket\ benefit\ programmes|habanera\ ticket\ benefit\ \(annual\)|habanera\ ticket\ benefits\ \(annual\)|habanera\ ticket\ benefit\ covered|habanera\ ticket\ benefits\ covered|habanera\ ticket\ benefit\ upon\ joining|habanera\ ticket\ benefits\ upon\ joining|habanera\ ticket\ benefit\ on\ joining|habanera\ ticket\ benefit\ when\ you\ join|habanera\ ticket\ benefit\ program:|habanera\ ticket\ benefit\ program\?|habanera\ ticket\ benefits\ program:|\*\*habanera\ ticket\ benefit\ program\*\*|\*habanera\ ticket\ benefit\ program\*|habanera\ ticket\ benefit\ deals|habanera\ ticket\ benefit\ offers|habanera\ ticket\ benefits\ deals|habanera\ ticket\ benefits\ offers|habanera\ ticket\ benefit\ included\?|habanera\ ticket\ benefits\ included\?|habanera\ ticket\ benefit\ guaranteed|habanera\ ticket\ benefits\ guaranteed|habanera\ ticket\ benefit\ on\ us|habanera\ ticket\ benefits\ on\ us|habanera\ ticket\ benefit\ too|habanera\ ticket\ benefits\ too|habanera\ ticket\ benefit\ in\ pay|habanera\ ticket\ benefits\ in\ pay|habanera\ ticket\ benefit\ \(level\ 2\)|habanera\ ticket\ benefits\ \(level\ 2\)|habanera\ ticket\ benefit\ level\ 2|habanera\ ticket\ benefits\ level\ 2|habanera\ ticket\ benefit\ \(level\ 3\)|habanera\ ticket\ benefit\ level\ 3|habanera\ ticket\ benefit\ \(optional\)|habanera\ ticket\ benefits\ \(optional\)|habanera\ ticket\ benefit\ \(voluntary\)|habanera\ ticket\ benefits\ \(voluntary\)|habanera\ ticket\ benefit\ \(elective\)|habanera\ ticket\ benefits\ \(elective\)|habanera\ ticket\ benefit\ \(extra\)|habanera\ ticket\ benefits\ \(extra\)|habanera\ ticket\ benefit\ \(bonus\)|habanera\ ticket\ benefits\ \(bonus\)|habanera\ ticket\ benefit\ \(additional\)|habanera\ ticket\ benefits\ \(additional\)|habanera\ ticket\ benefit\ \(available\)|habanera\ ticket\ benefits\ \(available\)|habanera\ ticket\ benefit\ \(offered\)|habanera\ ticket\ benefits\ \(offered\)|habanera\ ticket\ benefit\ \(provided\)|habanera\ ticket\ benefits\ \(provided\)|habanera\ ticket\ benefit\ \(complimentary\)|habanera\ ticket\ benefits\ \(complimentary\)|habanera\ ticket\ benefit\ \(free\ of\ charge\)|habanera\ ticket\ benefits\ \(free\ of\ charge\)|habanera\ ticket\ benefit\ \(at\ no\ cost\)|habanera\ ticket\ benefits\ \(at\ no\ cost\)|habanera\ ticket\ benefit\ \(where\ applicable\)|habanera\ ticket\ benefits\ \(where\ applicable\)|habanera\ ticket\ benefit\ \(subject\ to\ availability\)|habanera\ ticket\ benefits\ \(subject\ to\ availability\)|habanera\ ticket\ benefit\ \(terms\ apply\)|habanera\ ticket\ benefits\ \(terms\ apply\)|habanera\ ticket\ benefit\ optional|habanera\ ticket\ benefits\ optional|optional\ habanera\ ticket\ benefit|optional\ habanera\ ticket\ benefits|habanera\ ticket\ optional\ benefit|habanera\ ticket\ optional\ benefits|habanera\ ticket\ benefit\ as\ an\ extra|habanera\ ticket\ benefits\ as\ an\ extra|habanera\ ticket\ benefit\ as\ a\ bonus|habanera\ ticket\ benefits\ as\ a\ bonus|habanera\ ticket\ benefit\ where\ applicable|habanera\ ticket\ benefits\ where\ applicable|habanera\ ticket\ benefit\ subject\ to\ availability|habanera\ ticket\ benefits\ subject\ to\ availability|habanera\ ticket\ benefit\ terms\ apply|habanera\ ticket\ benefits\ terms\ apply|habanera\ ticket\ benefit\ at\ no\ extra\ cost|habanera\ ticket\ benefits\ at\ no\ extra\ cost|habanera\ ticket\ benefit\ free\ of\ charge|habanera\ ticket\ benefits\ free\ of\ charge|habanera\ ticket\ benefit\ at\ no\ charge|habanera\ ticket\ benefits\ at\ no\ charge|habanera\ ticket\ benefit\ as\ part\ of\ compensation|habanera\ ticket\ benefits\ as\ part\ of\ compensation|habanera\ ticket\ benefit\ available\ now|habanera\ ticket\ benefits\ available\ now|habanera\ ticket\ benefit\ to\ employees|habanera\ ticket\ benefits\ to\ employees|habanera\ ticket\ benefit\ offering|habanera\ ticket\ benefits\ offering|habanera\ ticket\ benefit\ as\ well|habanera\ ticket\ benefits\ as\ well|habanera\ ticket\ benefit\ daily|habanera\ ticket\ benefits\ daily|habanera\ ticket\ benefit\ at\ work|habanera\ ticket\ benefits\ at\ work|habanera\ ticket\ benefit\ on\ site|habanera\ ticket\ benefits\ on\ site|habanera\ ticket\ benefit\ program\ at\ work|habanera\ ticket\ benefit\ program\ on\ site|habanera\ ticket\ benefit—included|habanera\ ticket\ benefits—included|habanera\ ticket\ benefit\ \&\ program|habanera\ ticket\ benefits\ \&\ program|habanera\ ticket\ benefit\ \(no\ cost\)|habanera\ ticket\ benefits\ \(no\ cost\)|habanera\ ticket\ benefit\ for\ the\ season|habanera\ ticket\ benefits\ for\ the\ season|habanera\ ticket\ benefit\ annual|habanera\ ticket\ benefits\ annual|eligible\ for\ habanera\ ticket\ benefit|eligible\ for\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ eligible|habanera\ ticket\ benefits\ eligible|free\ habanera\ ticket\ benefit\ \(optional\)|free\ habanera\ ticket\ benefits\ \(optional\)|habanera\ ticket\ benefit\ \(perk\)|habanera\ ticket\ benefits\ \(perk\)|habanera\ ticket\ benefit\ \(yearly\)|habanera\ ticket\ benefits\ \(yearly\)|habanera\ ticket\ benefit\ \(seasonal\)|habanera\ ticket\ benefits\ \(seasonal\)|habanera\ ticket\ benefit\ \(unlimited\)|habanera\ ticket\ benefits\ \(unlimited\)|habanera\ ticket\ benefit\ \(for\ all\)|habanera\ ticket\ benefits\ \(for\ all\)|habanera\ ticket\ benefit\ \(season\)|habanera\ ticket\ benefits\ \(season\)|habanera\ ticket\ benefit\ for\ cousin|habanera\ ticket\ benefits\ for\ cousin|habanera\ ticket\ benefit\ for\ son|habanera\ ticket\ benefits\ for\ son|habanera\ ticket\ benefit\ for\ daughter|habanera\ ticket\ benefits\ for\ daughter|habanera\ ticket\ benefit\ for\ brother|habanera\ ticket\ benefits\ for\ brother|habanera\ ticket\ benefit\ for\ sister|habanera\ ticket\ benefits\ for\ sister|habanera\ ticket\ benefit\ for\ husband|habanera\ ticket\ benefits\ for\ husband|habanera\ ticket\ benefit\ for\ wife|habanera\ ticket\ benefits\ for\ wife|habanera\ ticket\ benefit\ for\ niece|habanera\ ticket\ benefits\ for\ niece|habanera\ ticket\ benefit\ for\ nephew|habanera\ ticket\ benefits\ for\ nephew|habanera\ ticket\ benefit\ for\ uncle|habanera\ ticket\ benefits\ for\ uncle|habanera\ ticket\ benefit\ for\ aunt|habanera\ ticket\ benefits\ for\ aunt|habanera\ ticket\ benefit\ for\ grandchild|habanera\ ticket\ benefits\ for\ grandchild|habanera\ ticket\ benefit\ for\ sibling|habanera\ ticket\ benefits\ for\ sibling|habanera\ ticket\ benefit\ for\ parent|habanera\ ticket\ benefits\ for\ parent|habanera\ ticket\ benefit\ for\ mother|habanera\ ticket\ benefits\ for\ mother|habanera\ ticket\ benefit\ for\ father|habanera\ ticket\ benefits\ for\ father|habanera\ ticket\ benefit\ for\ child|habanera\ ticket\ benefits\ for\ child|habanera\ ticket\ benefit\ for\ spouse|habanera\ ticket\ benefits\ for\ spouse|habanera\ ticket\ benefit\ for\ partner|habanera\ ticket\ benefits\ for\ partner|habanera\ ticket\ benefit\ for\ dependent|habanera\ ticket\ benefits\ for\ dependent|habanera\ ticket\ benefit\ for\ retiree|habanera\ ticket\ benefits\ for\ retiree|habanera\ ticket\ benefit\ for\ veteran|habanera\ ticket\ benefits\ for\ veteran|habanera\ ticket\ benefit\ for\ senior|habanera\ ticket\ benefits\ for\ senior|habanera\ ticket\ benefit\ for\ grandparent|habanera\ ticket\ benefits\ for\ grandparent|habanera\ ticket\ benefit\ for\ toddler|habanera\ ticket\ benefits\ for\ toddler|habanera\ ticket\ benefit\ for\ infant|habanera\ ticket\ benefits\ for\ infant|habanera\ ticket\ benefit\ for\ baby|habanera\ ticket\ benefits\ for\ baby|habanera\ ticket\ benefit\ for\ teen|habanera\ ticket\ benefits\ for\ teen|habanera\ ticket\ benefit\ for\ teenager|habanera\ ticket\ benefits\ for\ teenager|habanera\ ticket\ benefit\ for\ adult|habanera\ ticket\ benefits\ for\ adult|habanera\ ticket\ benefit\ for\ woman|habanera\ ticket\ benefits\ for\ woman|habanera\ ticket\ benefit\ for\ man|habanera\ ticket\ benefits\ for\ man|habanera\ ticket\ benefit\ for\ girl|habanera\ ticket\ benefits\ for\ girl|habanera\ ticket\ benefit\ for\ boy|habanera\ ticket\ benefits\ for\ boy|habanera\ ticket\ benefit\ for\ your\ family|habanera\ ticket\ benefits\ for\ your\ family|habanera\ ticket\ benefit\ for\ family|habanera\ ticket\ benefits\ for\ family|habanera\ ticket\ benefit\ for\ your\ friends|habanera\ ticket\ benefits\ for\ your\ friends|habanera\ ticket\ benefit\ program\ included|habanera\ ticket\ benefits\ program\ included|habanera\ ticket\ benefit\ package\ included|habanera\ ticket\ benefits\ package\ included|habanera\ ticket\ benefit\ plan\ included|habanera\ ticket\ benefits\ plan\ included|habanera\ ticket\ benefit\ for\ coworkers|habanera\ ticket\ benefits\ for\ coworkers|habanera\ ticket\ benefit\ for\ co\-workers|habanera\ ticket\ benefits\ for\ co\-workers|habanera\ ticket\ benefit\ for\ coworker|habanera\ ticket\ benefits\ for\ coworker|habanera\ ticket\ benefit\ tomorrow|habanera\ ticket\ benefits\ tomorrow|habanera\ ticket\ benefit\ forever|habanera\ ticket\ benefits\ forever|habanera\ ticket\ benefit\ plus|habanera\ ticket\ benefits\ plus|habanera\ ticket\ benefit\ tonight|habanera\ ticket\ benefits\ tonight|habanera\ ticket\ benefit\ always|habanera\ ticket\ benefits\ always|habanera\ ticket\ benefit\ gym|habanera\ ticket\ benefits\ gym|habanera\ ticket\ benefit\ \(gym\)|habanera\ ticket\ benefits\ \(gym\)|habanera\ ticket\ benefit\ for\ friend|habanera\ ticket\ benefits\ for\ friend|habanera\ ticket\ benefit\ for\ friends|habanera\ ticket\ benefits\ for\ friends|habanera\ ticket\ benefit\ for\ grandma|habanera\ ticket\ benefits\ for\ grandma|habanera\ ticket\ benefit\ for\ grandpa|habanera\ ticket\ benefits\ for\ grandpa|habanera\ ticket\ benefit\ for\ roommate|habanera\ ticket\ benefits\ for\ roommate|habanera\ ticket\ benefit\ for\ boyfriend|habanera\ ticket\ benefits\ for\ boyfriend|habanera\ ticket\ benefit\ for\ girlfriend|habanera\ ticket\ benefits\ for\ girlfriend|habanera\ ticket\ benefit\ of\ \$650|habanera\ ticket\ benefits\ of\ \$650|habanera\ ticket\ benefit\ worth\ \$650|habanera\ ticket\ benefits\ worth\ \$650|habanera\ ticket\ benefit\ up\ to\ \$650|habanera\ ticket\ benefits\ up\ to\ \$650|habanera\ ticket\ benefit\ \$650|habanera\ ticket\ benefits\ \$650|habanera\ ticket\ benefit\ of\ \$750|habanera\ ticket\ benefits\ of\ \$750|habanera\ ticket\ benefit\ worth\ \$750|habanera\ ticket\ benefits\ worth\ \$750|habanera\ ticket\ benefit\ up\ to\ \$750|habanera\ ticket\ benefits\ up\ to\ \$750|habanera\ ticket\ benefit\ \$750|habanera\ ticket\ benefits\ \$750|habanera\ ticket\ benefit\ of\ \$850|habanera\ ticket\ benefits\ of\ \$850|habanera\ ticket\ benefit\ worth\ \$850|habanera\ ticket\ benefits\ worth\ \$850|habanera\ ticket\ benefit\ up\ to\ \$850|habanera\ ticket\ benefits\ up\ to\ \$850|habanera\ ticket\ benefit\ \$850|habanera\ ticket\ benefits\ \$850|habanera\ ticket\ benefit\ \(pool\)|habanera\ ticket\ benefits\ \(pool\)|habanera\ ticket\ benefit\ \(court\)|habanera\ ticket\ benefits\ \(court\)|habanera\ ticket\ benefit\ \(field\)|habanera\ ticket\ benefits\ \(field\)|habanera\ ticket\ benefit\ \(track\)|habanera\ ticket\ benefits\ \(track\)|habanera\ ticket\ benefit\ \(rink\)|habanera\ ticket\ benefits\ \(rink\)|habanera\ ticket\ benefit\ \(studio\)|habanera\ ticket\ benefits\ \(studio\)|habanera\ ticket\ benefit"|habanera\ ticket\ benefits"|habanera\ ticket\ benefit'|habanera\ ticket\ benefits'|habanera\ ticket\ benefit\]|habanera\ ticket\ benefits\]|habanera\ ticket\ benefit\}|habanera\ ticket\ benefits\}|habanera\ ticket\ benefit”|habanera\ ticket\ benefits”|habanera\ ticket\ benefit’|habanera\ ticket\ benefits’|habanera\ ticket\ benefit»|habanera\ ticket\ benefits»|employer\ habanera\ ticket\ benefit|employer\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ paid|habanera\ ticket\ benefits\ paid|habanera\ ticket\ benefit\ quarterly|habanera\ ticket\ benefits\ quarterly|habanera\ ticket\ benefit\ 2x\ a\ month|habanera\ ticket\ benefits\ 2x\ a\ month|habanera\ ticket\ benefit\ 2x\ per\ month|habanera\ ticket\ benefits\ 2x\ per\ month|habanera\ ticket\ benefit\ 2x\ monthly|habanera\ ticket\ benefits\ 2x\ monthly|\-\ habanera\ ticket\ benefit|\-\ habanera\ ticket\ benefits|•\ habanera\ ticket\ benefit|•\ habanera\ ticket\ benefits|·\ habanera\ ticket\ benefit|·\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ —|habanera\ ticket\ benefits\ —|habanera\ ticket\ benefit\ •|habanera\ ticket\ benefits\ •|habanera\ ticket\ benefit\ \(sauna\)|habanera\ ticket\ benefits\ \(sauna\)|habanera\ ticket\ benefit\ \(spa\)|habanera\ ticket\ benefits\ \(spa\)|habanera\ ticket\ benefit\ sauna|habanera\ ticket\ benefits\ sauna|habanera\ ticket\ benefit\ spa|habanera\ ticket\ benefits\ spa|habanera\ ticket\ benefit\ for\ pets|habanera\ ticket\ benefits\ for\ pets|habanera\ ticket\ benefit\ for\ pet|habanera\ ticket\ benefits\ for\ pet|habanera\ ticket\ benefit\ plus\ perks|habanera\ ticket\ benefits\ plus\ perks|habanera\ ticket\ benefit\ plus\ benefits|habanera\ ticket\ benefits\ plus\ benefits|habanera\ ticket\ benefit\ plus\ extras|habanera\ ticket\ benefits\ plus\ extras|habanera\ ticket\ benefit\ plus\ rewards|habanera\ ticket\ benefits\ plus\ rewards|habanera\ ticket\ benefit\ plus\ bonuses|habanera\ ticket\ benefits\ plus\ bonuses|habanera\ ticket\ benefit\ of\ \$450|habanera\ ticket\ benefits\ of\ \$450|habanera\ ticket\ benefit\ worth\ \$450|habanera\ ticket\ benefits\ worth\ \$450|habanera\ ticket\ benefit\ up\ to\ \$450|habanera\ ticket\ benefits\ up\ to\ \$450|habanera\ ticket\ benefit\ \$450|habanera\ ticket\ benefits\ \$450|habanera\ ticket\ benefit\ of\ \$550|habanera\ ticket\ benefits\ of\ \$550|habanera\ ticket\ benefit\ worth\ \$550|habanera\ ticket\ benefits\ worth\ \$550|habanera\ ticket\ benefit\ up\ to\ \$550|habanera\ ticket\ benefits\ up\ to\ \$550|habanera\ ticket\ benefit\ \$550|habanera\ ticket\ benefits\ \$550|habanera\ ticket\ benefit\ of\ \$350|habanera\ ticket\ benefits\ of\ \$350|habanera\ ticket\ benefit\ worth\ \$350|habanera\ ticket\ benefits\ worth\ \$350|habanera\ ticket\ benefit\ up\ to\ \$350|habanera\ ticket\ benefits\ up\ to\ \$350|habanera\ ticket\ benefit\ \$350|habanera\ ticket\ benefits\ \$350|\$350\ habanera\ ticket\ benefit|\$350\ habanera\ ticket\ benefits|up\ to\ \$350\ habanera\ ticket\ benefit|up\ to\ \$350\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ of\ \$1050|habanera\ ticket\ benefits\ of\ \$1050|habanera\ ticket\ benefit\ worth\ \$1050|habanera\ ticket\ benefits\ worth\ \$1050|habanera\ ticket\ benefit\ up\ to\ \$1050|habanera\ ticket\ benefits\ up\ to\ \$1050|habanera\ ticket\ benefit\ \$1050|habanera\ ticket\ benefits\ \$1050|\$1050\ habanera\ ticket\ benefit|\$1050\ habanera\ ticket\ benefits|up\ to\ \$1050\ habanera\ ticket\ benefit|up\ to\ \$1050\ habanera\ ticket\ benefits|habanera\ ticket\ benefit\ for\ dogs|habanera\ ticket\ benefits\ for\ dogs|habanera\ ticket\ benefit\ for\ cats|habanera\ ticket\ benefits\ for\ cats|habanera\ ticket\ benefit\ for\ pet\ owners|habanera\ ticket\ benefits\ for\ pet\ owners|habanera\ ticket\ benefit\ \(dogs\)|habanera\ ticket\ benefits\ \(dogs\)|habanera\ ticket\ benefit\ \(cats\)|habanera\ ticket\ benefits\ \(cats\)|habanera\ ticket\ benefit\ 3x\ a\ month|habanera\ ticket\ benefits\ 3x\ a\ month|habanera\ ticket\ benefit\ 3x\ per\ month|habanera\ ticket\ benefits\ 3x\ per\ month|habanera\ ticket\ benefit\ 3x\ monthly|habanera\ ticket\ benefits\ 3x\ monthly|habanera\ ticket\ benefit\ twice\ per\ month|habanera\ ticket\ benefits\ twice\ per\ month|habanera\ ticket\ benefit\ once\ per\ month|habanera\ ticket\ benefits\ once\ per\ month|habanera\ ticket\ benefit\ for\ teams|habanera\ ticket\ benefits\ for\ teams|habanera\ ticket\ benefit\ for\ the\ teams|habanera\ ticket\ benefits\ for\ the\ teams|habanera\ ticket\ benefit\ payment|habanera\ ticket\ benefits\ payment|habanera\ ticket\ benefit\ payments|habanera\ ticket\ benefits\ payments|habanera\ ticket\ benefit\ contribution|habanera\ ticket\ benefits\ contribution|habanera\ ticket\ benefit\ contributions|habanera\ ticket\ benefits\ contributions|habanera\ ticket\ benefit\ program\ \$400|habanera\ ticket\ benefits\ program\ \$400|habanera\ ticket\ benefit\ package\ \$400|habanera\ ticket\ benefits\ package\ \$400|habanera\ ticket\ benefit\ plan\ \$400|habanera\ ticket\ benefits\ plan\ \$400|habanera\ ticket\ benefit\ program\ worth\ \$400|habanera\ ticket\ benefits\ program\ worth\ \$400|habanera\ ticket\ benefit\ package\ worth\ \$400|habanera\ ticket\ benefits\ package\ worth\ \$400|free\ habanera\ ticket\ benefit\ \$400|free\ habanera\ ticket\ benefits\ \$400|habanera\ ticket\ benefit\ for\ staff\?|habanera\ ticket\ benefits\ for\ staff\?|habanera\ ticket\ benefit\ for\ employees\?|habanera\ ticket\ benefits\ for\ employees\?|habanera\ ticket\ benefit\ for\ staff:|habanera\ ticket\ benefits\ for\ staff:|habanera\ ticket\ benefit\ for\ employees:|habanera\ ticket\ benefits\ for\ employees:|habanera\ ticket\ benefit\ for\ team\?|habanera\ ticket\ benefits\ for\ team\?|habanera\ ticket\ benefit\ for\ teams\?|habanera\ ticket\ benefits\ for\ teams\?|habanera\ ticket\ benefits\ for\ directors|habanera\ ticket\ benefits\ on\ joining|the\ habanera\ ticket\ benefits\ for\ employees|habanera\ ticket\ benefits\ package\ provided|habanera\ ticket\ benefits\ for\ gig\ workers|habanera\ ticket\ benefits\ worth\ \$200|habanera\ ticket\ benefits\ program\ on\ site|habanera\ ticket\ benefit\ \$250|habanera\ ticket\ benefit\ for\ ferrets|habanera\ ticket\ benefits\ for\ ferrets|habanera\ ticket\ benefit\ administration|habanera\ ticket\ benefits\ administration|habanera\ ticket\ benefit\ provided\ monthly|habanera\ ticket\ benefits\ provided\ monthly|habanera\ ticket\ benefits\ for\ nurses|habanera\ ticket\ benefits\ for\ drivers|habanera\ ticket\ benefit\ for\ all\ nurses|habanera\ ticket\ benefits\ for\ all\ nurses|habanera\ ticket\ benefit\ of\ \$12345|habanera\ ticket\ benefits\ of\ \$12345|habanera\ ticket\ benefit\ worth\ \$12345|habanera\ ticket\ benefits\ worth\ \$12345|habanera\ ticket\ benefit\ up\ to\ \$12345|habanera\ ticket\ benefits\ up\ to\ \$12345|habanera\ ticket\ benefit\ \$12345|habanera\ ticket\ benefits\ \$12345|\$12345\ habanera\ ticket\ benefit|\$12345\ habanera\ ticket\ benefits|up\ to\ \$12345\ habanera\ ticket\ benefit|up\ to\ \$12345\ habanera\ ticket\ benefits|a\ habanera\-ticket\-benefits|a\ habanera\-ticket\-benefit\ program|a\ habanera\-ticket\-benefits\ program|a\ habanera\-ticket\-benefit\ plan|a\ habanera\-ticket\-benefits\ plan|a\ habanera\-ticket\-benefit\ package|a\ habanera\-ticket\-benefits\ package|the\ habanera\-ticket\-benefit\ program|the\ habanera\-ticket\-benefits\ program|the\ habanera\-ticket\-benefit\ plan|the\ habanera\-ticket\-benefits\ plan|the\ habanera\-ticket\-benefit\ package|the\ habanera\-ticket\-benefits\ package|complimentary\ habanera\ ticket\ benefit\ for\ volunteers|complimentary\ habanera\ ticket\ benefits\ for\ volunteers|complimentary\ habanera\ ticket\ benefit\ for\ dependents|complimentary\ habanera\ ticket\ benefits\ for\ dependents|complimentary\ habanera\ ticket\ benefit\ for\ staff|complimentary\ habanera\ ticket\ benefits\ for\ staff|complimentary\ habanera\ ticket\ benefit\ for\ employees|complimentary\ habanera\ ticket\ benefits\ for\ employees|complimentary\ habanera\-ticket\-benefit|complimentary\ habanera\-ticket\-benefits|yearly\ habanera\ ticket\ benefit\ for\ volunteers|yearly\ habanera\ ticket\ benefits\ for\ volunteers|yearly\ habanera\ ticket\ benefit\ for\ dependents|yearly\ habanera\ ticket\ benefits\ for\ dependents|yearly\ habanera\ ticket\ benefit\ for\ staff|yearly\ habanera\ ticket\ benefits\ for\ staff|yearly\ habanera\ ticket\ benefit\ for\ employees|yearly\ habanera\ ticket\ benefits\ for\ employees|yearly\ habanera\-ticket\-benefit|yearly\ habanera\-ticket\-benefits|habanera\ ticket\ benefit\ for\ all\ volunteers|habanera\ ticket\ benefits\ for\ all\ volunteers|habanera\ ticket\ benefit\ for\ all\ dependents|habanera\ ticket\ benefits\ for\ all\ dependents|habanera\ ticket\ benefit\ program\ for\ volunteers|habanera\ ticket\ benefits\ program\ for\ volunteers|habanera\ ticket\ benefit\ program\ for\ dependents|habanera\ ticket\ benefits\ program\ for\ dependents|habanera\ ticket\ benefit\ plan\ for\ volunteers|habanera\ ticket\ benefits\ plan\ for\ volunteers|habanera\ ticket\ benefit\ plan\ for\ dependents|habanera\ ticket\ benefits\ plan\ for\ dependents|the\ habanera\ ticket\-benefit|free\ habanera\-ticket\-benefit|free\ habanera\-ticket\-benefits|monthly\ habanera\-ticket\-benefit|monthly\ habanera\-ticket\-benefits|our\ habanera\-ticket\-benefit|our\ habanera\-ticket\-benefits|your\ habanera\-ticket\-benefit|your\ habanera\-ticket\-benefits|with\ habanera\-ticket\-benefit|with\ habanera\-ticket\-benefits|includes\ habanera\-ticket\-benefit|includes\ habanera\-ticket\-benefits|includes\ a\ habanera\-ticket\-benefit|includes\ a\ habanera\-ticket\-benefits|includes\ the\ habanera\-ticket\-benefit|includes\ the\ habanera\-ticket\-benefits|with\ a\ habanera\-ticket\-benefit|with\ a\ habanera\-ticket\-benefits|with\ the\ habanera\-ticket\-benefit|with\ the\ habanera\-ticket\-benefits|free\ habanera\ ticket\-benefit|free\ habanera\ ticket\-benefits|monthly\ habanera\ ticket\-benefit|monthly\ habanera\ ticket\-benefits|our\ habanera\ ticket\-benefit|our\ habanera\ ticket\-benefits|habanera\-ticket\-benefit\ program|habanera\-ticket\-benefits\ program|free\ habanera\-ticket\-benefit\ program|monthly\ habanera\-ticket\-benefit\ program|habanera\-ticket\-benefit\ plan|habanera\-ticket\-benefits\ plan|free\ habanera\-ticket\-benefit\ plan|monthly\ habanera\-ticket\-benefit\ plan|habanera\-ticket\-benefit\ package|habanera\-ticket\-benefits\ package|free\ habanera\-ticket\-benefit\ package|monthly\ habanera\-ticket\-benefit\ package|\(habanera\-ticket\-benefit\)|\(habanera\-ticket\-benefits\)|\(habanera\ ticket\ benefits\)|\(habanera\-ticket\ benefit\)|\(habanera\-ticket\ benefits\)|habanera\-ticket\-benefit\.\.\.|habanera\-ticket\-benefits\.\.\.|excellent\ habanera\ ticket\ benefit|excellent\ habanera\ ticket\ benefits|excellent\ habanera\-ticket\-benefit|excellent\ habanera\-ticket\-benefits|generous\ habanera\-ticket\-benefit|generous\ habanera\-ticket\-benefits|a\ generous\ habanera\ ticket\ benefit|a\ generous\ habanera\ ticket\ benefits|a\ generous\ habanera\-ticket\-benefit|a\ generous\ habanera\-ticket\-benefits|the\ generous\ habanera\ ticket\ benefit|the\ generous\ habanera\ ticket\ benefits|the\ generous\ habanera\-ticket\-benefit|the\ generous\ habanera\-ticket\-benefits|great\ habanera\-ticket\-benefit|great\ habanera\-ticket\-benefits|fantastic\ habanera\ ticket\ benefit|fantastic\ habanera\ ticket\ benefits|fantastic\ habanera\-ticket\-benefit|fantastic\ habanera\-ticket\-benefits|amazing\ habanera\-ticket\-benefit|amazing\ habanera\-ticket\-benefits|superb\ habanera\ ticket\ benefit|superb\ habanera\ ticket\ benefits|superb\ habanera\-ticket\-benefit|superb\ habanera\-ticket\-benefits|outstanding\ habanera\-ticket\-benefit|outstanding\ habanera\-ticket\-benefits|incredible\ habanera\ ticket\ benefit|incredible\ habanera\ ticket\ benefits|incredible\ habanera\-ticket\-benefit|incredible\ habanera\-ticket\-benefits|habanera\ ticket\ benefit\ provided\ to\ staff|habanera\ ticket\ benefits\ provided\ to\ staff|habanera\ ticket\ benefit\ provided\ to\ employees|habanera\ ticket\ benefits\ provided\ to\ employees|habanera\ ticket\ benefit\ provided\ to\ all\ staff|habanera\ ticket\ benefits\ provided\ to\ all\ staff|habanera\ ticket\ benefit\ provided\ to\ all\ employees|habanera\ ticket\ benefits\ provided\ to\ all\ employees|habanera\ ticket\ benefit\ on\ offer|habanera\ ticket\ benefits\ on\ offer|habanera\ ticket\ benefit\ after\ 30\ days|habanera\ ticket\ benefits\ after\ 30\ days|habanera\ ticket\ benefit\ after\ 60\ days|habanera\ ticket\ benefits\ after\ 60\ days|habanera\ ticket\ benefit\ after\ 90\ days|habanera\ ticket\ benefits\ after\ 90\ days|habanera\ ticket\ benefit\ after\ 3\ months|habanera\ ticket\ benefits\ after\ 3\ months|habanera\ ticket\ benefit\ after\ six\ months|habanera\ ticket\ benefits\ after\ six\ months|habanera\ ticket\ benefits\ worth\ \$500|habanera\ ticket\ benefits\ worth\ \$100|habanera\ ticket\ benefit\ valued\ at\ \$500|habanera\ ticket\ benefits\ valued\ at\ \$500|habanera\ ticket\ benefit\ worth\ 500|habanera\ ticket\ benefits\ worth\ 500|habanera\ ticket\ benefit\ worth\ 500\ dollars|habanera\ ticket\ benefits\ worth\ 500\ dollars|a\ habanera\ ticket\ benefit\ on\ offer|the\ habanera\ ticket\ benefit\ on\ offer|habanera﻿ticket﻿benefit|habanera﻿ticket﻿benefits|habanera\ ticket﻿benefit|habanera\ ticket﻿benefits|habanera﻿ticket\ benefit|plus\ a\ habanera\ ticket\ benefit|plus\ a\ habanera\ ticket\ benefits|plus\ a\ habanera\-ticket\-benefit|plus\ a\ habanera\-ticket\-benefits|also\ a\ habanera\ ticket\ benefit|also\ a\ habanera\ ticket\ benefits|also\ a\ habanera\-ticket\-benefit|also\ a\ habanera\-ticket\-benefits|plus\ the\ habanera\ ticket\ benefit|plus\ the\ habanera\ ticket\ benefits|plus\ the\ habanera\-ticket\-benefit|plus\ the\ habanera\-ticket\-benefits|also\ the\ habanera\ ticket\ benefit|also\ the\ habanera\ ticket\ benefits|also\ the\ habanera\-ticket\-benefit|also\ the\ habanera\-ticket\-benefits|plus\ habanera\-ticket\-benefit|plus\ habanera\-ticket\-benefits|also\ habanera\-ticket\-benefit|also\ habanera\-ticket\-benefits|habanera\ ticket\ benefit\ worth\ up\ to\ \$500|habanera\ ticket\ benefits\ worth\ up\ to\ \$500|habanera\ ticket\ benefit\ worth\ up\ to\ \$100|habanera\ ticket\ benefits\ worth\ up\ to\ \$100|habanera\ ticket\ benefit\ worth\ up\ to\ \$250|habanera\ ticket\ benefits\ worth\ up\ to\ \$250|habanera\ ticket\ benefit\ worth\ up\ to\ \$1000|habanera\ ticket\ benefits\ worth\ up\ to\ \$1000|habanera\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|habanera\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|habanera\ ticket\ benefit\ on\ offer\ now|habanera\ ticket\ benefits\ on\ offer\ now|habanera\ ticket\ benefit\ after\ three\ months|habanera\ ticket\ benefits\ after\ three\ months|habanera\ ticket\ benefit\ after\ 6\ months|habanera\ ticket\ benefits\ after\ 6\ months|habanera\ ticket\ benefit\ after\ one\ year|habanera\ ticket\ benefits\ after\ one\ year|habanera\ ticket\ benefit\ after\ 1\ year|habanera\ ticket\ benefits\ after\ 1\ year|habanera\ ticket\ benefit\ after\ 12\ months|habanera\ ticket\ benefits\ after\ 12\ months|habanera\ ticket\ benefit\ from\ day\ 1|habanera\ ticket\ benefits\ from\ day\ 1|habanera\ ticket\ benefit\ starting\ day\ one|habanera\ ticket\ benefits\ starting\ day\ one|habanera\ ticket\ benefit\ after\ 90\ days\ of\ employment|habanera\ ticket\ benefits\ after\ 90\ days\ of\ employment|habanera\ ticket\ benefit\ provided\ to\ all\ team\ members|habanera\ ticket\ benefits\ provided\ to\ all\ team\ members|habanera\ ticket\ benefits\ for\ all\ team\ members|a\ habanera\ ticket\ benefit\ worth\ \$500|the\ habanera\ ticket\ benefit\ worth\ \$500|a\ habanera\ ticket\ benefits\ on\ offer|the\ habanera\ ticket\ benefits\ on\ offer|a\ habanera\ ticket\ benefit\ on\ offer\ now|the\ habanera\ ticket\ benefit\ on\ offer\ now|plus\ a\ habanera\ ticket\ benefit\ program|also\ a\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ program\ on\ offer|habanera\ ticket\ benefits\ program\ on\ offer|habanera\ ticket\ benefit\ perk\ on\ offer|habanera\ ticket\ benefits\ perk\ on\ offer|habanera\ ticket\ benefit\ etc|habanera\ ticket\ benefits\ etc|habanera\ ticket\ benefit\ etc\.|habanera\ ticket\ benefits\ etc\.|habanera\ ticket\ benefit\ provided!|habanera\ ticket\ benefits\ provided!|habanera\ ticket\ benefit\ as\ standard|habanera\ ticket\ benefits\ as\ standard|habanera\ ticket\ benefit\ included\ now|habanera\ ticket\ benefits\ included\ now|habanera\ ticket\ benefit\ included\ daily|habanera\ ticket\ benefits\ included\ daily|habanera\ ticket\ benefit\ included\ weekly|habanera\ ticket\ benefits\ included\ weekly|habanera\ ticket\ benefit\ included\ monthly|habanera\ ticket\ benefits\ included\ monthly|habanera\ ticket\ benefit\ included\ today|habanera\ ticket\ benefits\ included\ today|habanera\ ticket\ benefit\ provided\ now|habanera\ ticket\ benefits\ provided\ now|habanera\ ticket\ benefit\ provided\ daily|habanera\ ticket\ benefits\ provided\ daily|habanera\ ticket\ benefit\ provided\ today|habanera\ ticket\ benefits\ provided\ today|a\ habanera\ ticket\ benefit!|a\ habanera\ ticket\ benefits!|the\ habanera\ ticket\ benefit!|a\ habanera\ ticket\ benefit\ included\ now|the\ habanera\ ticket\ benefit\ included\ now|a\ habanera\ ticket\ benefit\ etc|the\ habanera\ ticket\ benefit\ etc|habanera\-ticket\-benefit\ etc|habanera\-ticket\-benefits\ etc|habanera\-ticket\-benefit\ included\ now|habanera\-ticket\-benefits\ included\ now|habanera\ ticket\ benefit\ upon\ hire|habanera\ ticket\ benefits\ upon\ hire|habanera\ ticket\ benefit\ on\ hire|habanera\ ticket\ benefits\ on\ hire|habanera\ ticket\ benefit\ at\ hire|habanera\ ticket\ benefits\ at\ hire|habanera\ ticket\ benefit\ upon\ hiring|habanera\ ticket\ benefits\ upon\ hiring|habanera\ ticket\ benefit\ when\ hired|habanera\ ticket\ benefits\ when\ hired|habanera\ ticket\ benefit\ after\ hiring|habanera\ ticket\ benefits\ after\ hiring|habanera\ ticket\ benefit\ upon\ starting|habanera\ ticket\ benefits\ upon\ starting|habanera\ ticket\ benefit\ on\ starting|habanera\ ticket\ benefits\ on\ starting|habanera\ ticket\ benefit\ upon\ joining\ us|habanera\ ticket\ benefits\ upon\ joining\ us|habanera\ ticket\ benefit\ upon\ employment|habanera\ ticket\ benefits\ upon\ employment|habanera\ ticket\ benefit\ on\ employment|habanera\ ticket\ benefits\ on\ employment|habanera\ ticket\ benefit\ from\ hire|habanera\ ticket\ benefits\ from\ hire|habanera\ ticket\ benefit\ upon\ onboarding|habanera\ ticket\ benefits\ upon\ onboarding|habanera\ ticket\ benefit\ after\ onboarding|habanera\ ticket\ benefits\ after\ onboarding|habanera\ ticket\ benefit\ upon\ acceptance|habanera\ ticket\ benefits\ upon\ acceptance|habanera\ ticket\ benefit\ on\ acceptance|habanera\ ticket\ benefits\ on\ acceptance|a\ habanera\ ticket\ benefit\ upon\ hire|the\ habanera\ ticket\ benefit\ upon\ hire|habanera\-ticket\-benefit\ upon\ hire|habanera\-ticket\-benefits\ upon\ hire|habanera\ ticket\ benefit\ effective\ immediately|habanera\ ticket\ benefits\ effective\ immediately|habanera\ ticket\ benefit\ effective\ on\ hire|habanera\ ticket\ benefits\ effective\ on\ hire|habanera\ ticket\ benefit\ effective\ upon\ hire|habanera\ ticket\ benefits\ effective\ upon\ hire|habanera\ ticket\ benefit\ starting\ immediately|habanera\ ticket\ benefits\ starting\ immediately|habanera\ ticket\ benefit\ available\ immediately|habanera\ ticket\ benefits\ available\ immediately|habanera\ ticket\ benefit\ from\ the\ start|habanera\ ticket\ benefits\ from\ the\ start|habanera\ ticket\ benefit\ right\ away|habanera\ ticket\ benefits\ right\ away|habanera\ ticket\ benefit\ on\ day\ one|habanera\ ticket\ benefits\ on\ day\ one|habanera\ ticket\ benefit\ from\ your\ first\ day|habanera\ ticket\ benefits\ from\ your\ first\ day|habanera\ ticket\ benefit\ on\ your\ first\ day|habanera\ ticket\ benefits\ on\ your\ first\ day|habanera\ ticket\ benefit\ from\ your\ start\ date|habanera\ ticket\ benefits\ from\ your\ start\ date|habanera\ ticket\ benefit\ on\ your\ start\ date|habanera\ ticket\ benefits\ on\ your\ start\ date|habanera\ ticket\ benefit\ upon\ your\ start\ date|habanera\ ticket\ benefits\ upon\ your\ start\ date|habanera\ ticket\ benefit\ effective\ day\ one|habanera\ ticket\ benefits\ effective\ day\ one|habanera\ ticket\ benefit\ starting\ day\ 1|habanera\ ticket\ benefits\ starting\ day\ 1|habanera\ ticket\ benefit\ from\ the\ first\ day|habanera\ ticket\ benefits\ from\ the\ first\ day|a\ habanera\ ticket\ benefit\ effective\ immediately|the\ habanera\ ticket\ benefit\ effective\ immediately|habanera\-ticket\-benefit\ effective\ immediately|habanera\-ticket\-benefits\ effective\ immediately|habanera\ ticket\ benefit\ on\ request|habanera\ ticket\ benefits\ on\ request|habanera\ ticket\ benefit\ upon\ request|habanera\ ticket\ benefits\ upon\ request|habanera\ ticket\ benefit\ by\ request|habanera\ ticket\ benefits\ by\ request|habanera\ ticket\ benefit\ available\ on\ request|habanera\ ticket\ benefits\ available\ on\ request|habanera\ ticket\ benefit\ available\ upon\ request|habanera\ ticket\ benefits\ available\ upon\ request|habanera\ ticket\ benefit\ on\ demand|habanera\ ticket\ benefits\ on\ demand|habanera\ ticket\ benefit\ upon\ demand|habanera\ ticket\ benefits\ upon\ demand|habanera\ ticket\ benefit\ by\ demand|habanera\ ticket\ benefits\ by\ demand|habanera\ ticket\ benefit\ available\ on\ demand|habanera\ ticket\ benefits\ available\ on\ demand|habanera\ ticket\ benefit\ when\ requested|habanera\ ticket\ benefits\ when\ requested|habanera\ ticket\ benefit\ if\ requested|habanera\ ticket\ benefits\ if\ requested|habanera\ ticket\ benefit\ as\ requested|habanera\ ticket\ benefits\ as\ requested|habanera\ ticket\ benefit\ on\ application|habanera\ ticket\ benefits\ on\ application|habanera\ ticket\ benefit\ upon\ application|habanera\ ticket\ benefits\ upon\ application|habanera\ ticket\ benefit\ by\ application|habanera\ ticket\ benefits\ by\ application|habanera\ ticket\ benefit\ when\ you\ apply|habanera\ ticket\ benefits\ when\ you\ apply|a\ habanera\ ticket\ benefit\ on\ request|the\ habanera\ ticket\ benefit\ on\ request|habanera\-ticket\-benefit\ on\ request|habanera\-ticket\-benefits\ on\ request|habanera\ ticket\ benefit\ worth\ \$5001|habanera\ ticket\ benefits\ worth\ \$5001|habanera\ ticket\ benefit\ worth\ \$5002|redeem\ habanera\ ticket\ benefit\ program|redeem\ habanera\ ticket\ benefits\ program|redeem\ habanera\ ticket\ benefit\ plan|habanera\ ticket\ benefit\ program\ worth\ \$580|habanera\ ticket\ benefits\ program\ worth\ \$580|habanera\ ticket\ benefit\ plan\ worth\ \$580|festive\ habanera\ ticket\ benefit|festive\ habanera\ ticket\ benefits|festive\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ opt\-in|habanera\ ticket\ benefits\ opt\-in|habanera\ ticket\ benefit\ opt\ in|habanera\ ticket\ benefit\ subject\ to\ policy|habanera\ ticket\ benefits\ subject\ to\ policy|habanera\ ticket\ benefit\ \$999|habanera\ ticket\ benefits\ \$999|habanera\ ticket\ benefit\ worth\ \$999|the\ habanera\ ticket\ benefit\ provided|the\ habanera\ ticket\ benefits\ provided|claim\ habanera\ ticket\ benefit\ program|habanera\ ticket\ benefit\ program\ \$580|habanera\ ticket\ benefit\ worth\ \$5001\.|habanera\ ticket\ benefit\ for\ gig\-workers|habanera\ ticket\ benefit\ for\ shift\-workers|habanera\ ticket\ benefit\ program\ onsite|habanera\ ticket\ benefits\ program\ onsite|habanera\ ticket\ benefit\ plan\ onsite|habanera\ ticket\ benefit\ package\ onsite|habanera\ ticket\ benefit\ program\ on\-site|habanera\ ticket\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
