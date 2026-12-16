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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ program|quickstep\ ticket\ provided\ benefit|quickstep\ ticket\ allowance\ benefit|quickstep\ ticket\ stipend\ benefit|quickstep\ ticket\ coverage\ benefit|quickstep\ ticket\ perk\ benefit\ program|quickstep\ ticket\ access\ benefit\ program|quickstep\ ticket\ benefit\ provided|employee\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ included|quickstep\ ticket\ benefit\ package|includes\ quickstep\ ticket\ benefit|free\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\-program|quickstep\-ticket\ benefit\-program|quickstep\ ticket\ benefit\ plan|quickstep\ ticket\ benefit\ offered|quickstep\ ticket\ benefits\ program|quickstep\ ticket\-benefit|quickstep\-ticket\ benefit|quickstep\-ticket\-benefit|quickstep\ ticket\-benefit\ program|quickstep\ ticket\ benefits\ package|employee\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefits\ included|quickstep\-ticket\ benefits|quickstep\ ticket\ benefits\ plan|quickstep\ ticket\ benefits\ offered|includes\ quickstep\ ticket\ benefits|free\ quickstep\ ticket\ benefits|a\ quickstep\ ticket\ benefit|the\ quickstep\ ticket\ benefit|\(quickstep\ ticket\ benefit\)|quickstep\ ticket\ benefit\?|quickstep\ ticket\ benefit:|quickstep–ticket\ benefit|a\ quickstep\ ticket\ benefits|the\ quickstep\ ticket\ benefits|free\ quickstep\ ticket\ benefits\ program|free\ quickstep\ ticket\ benefit\ program|quickstep\ ticket\ benefit\ available|quickstep\ ticket\ benefits\ available|our\ quickstep\ ticket\ benefit|with\ quickstep\ ticket\ benefit|quickstep\ ticket–benefit|quickstep\ ticket\ benefit\ for\ employees|quickstep\ ticket\ benefits\ for\ employees|quickstep\ ticket\ benefit\ for\ staff|quickstep\ ticket\ benefits\ for\ staff|quickstep\ ticket\ benefit\ for\ all\ staff|quickstep\ ticket\ benefits\ for\ all\ staff|quickstep—ticket\ benefit|quickstep\ ticket—benefit|quickstep—ticket\ benefits|quickstep\ ticket—benefits|quickstep–ticket\ benefits|quickstep\ ticket–benefits|quickstep\ ticket\-benefits|quickstep\-ticket\-benefits|quickstep\ ticket\-benefits\ program|quickstep\-ticket\ benefits\ program|quickstep\ ticket\ benefit\ for\ all\ employees|quickstep\ ticket\ benefits\ for\ all\ employees|quickstep\-ticket\ benefit\ program|quickstep\-ticket\ benefit\ plan|quickstep\-ticket\ benefits\ plan|quickstep\ ticket\ benefit\ programs|quickstep\ ticket\ benefits\ programs|quickstep\ ticket\ benefits\-program|quickstep–ticket\ benefit\ program|quickstep—ticket\ benefit\ program|a\ quickstep\ ticket\ benefit\ program|the\ quickstep\ ticket\ benefit\ program|a\ quickstep\ ticket\ benefits\ program|quickstep–ticket–benefit|quickstep–ticket–benefits|quickstep—ticket—benefit|quickstep\ ticket\ benefit\ for\ team|quickstep\ ticket\ benefits\ for\ team|quickstep\ ticket\ benefit\ for\ the\ team|quickstep\ ticket\ benefits\ for\ the\ team|including\ quickstep\ ticket\ benefit|including\ quickstep\ ticket\ benefits|includes\ a\ quickstep\ ticket\ benefit|includes\ the\ quickstep\ ticket\ benefit|including\ a\ quickstep\ ticket\ benefit|including\ the\ quickstep\ ticket\ benefit|your\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ packages|quickstep\ ticket\ benefit\ plans|quickstep\ ticket\ benefits\ packages|quickstep\ ticket\ benefits\ plans|quickstep\ ticket\ benefit\ for\ everyone|quickstep\ ticket\ benefits\ for\ everyone|quickstep\ ticket\ benefit\ for\ members|quickstep\ ticket\ benefit\ for\ workers|quickstep—ticket—benefits|quickstep\ ticket\ benefit\ for\ colleagues|quickstep\ ticket\ benefits\ for\ colleagues|quickstep\ ticket\ benefit\ for\ teammates|quickstep\ ticket\ benefits\ for\ teammates|quickstep\ ticket\ benefits\ for\ workers|quickstep\ ticket\ benefit\ for\ all\ workers|quickstep\ ticket\ benefit\ for\ personnel|quickstep\ ticket\ benefits\ for\ personnel|quickstep\ ticket\ benefit\ for\ all\ members|quickstep\ ticket\ benefit\ program\ for\ employees|quickstep\ ticket\ benefits\ program\ for\ employees|quickstep\ ticket\ benefit\ plan\ for\ staff|quickstep\ ticket\ benefits\ plan\ for\ staff|quickstep\ ticket\ benefit\ program\ for\ staff|quickstep\ ticket\ benefit\ plan\ for\ employees|quickstep\ ticket\ benefits\ program\ for\ staff|quickstep\ ticket\ benefits\ plan\ for\ employees|quickstep\ ticket\ benefit\ for\ our\ staff|quickstep\ ticket\ benefits\ for\ our\ staff|quickstep\ ticket\ benefit\ for\ our\ team|quickstep\ ticket\ benefits\ for\ our\ team|quickstep\ ticket\ benefit\ for\ our\ employees|employee\ quickstep\ ticket\ benefit\ program|employee\ quickstep\ ticket\ benefits\ program|employee\ quickstep\ ticket\ benefit\ plan|employees\ quickstep\ ticket\ benefit\ program|staff\ quickstep\ ticket\ benefit\ program|monthly\ quickstep\ ticket\ benefit|monthly\ quickstep\ ticket\ benefits|monthly\ quickstep\ ticket\ benefit\ program|monthly\ quickstep\ ticket\ benefits\ program|monthly\ quickstep\ ticket\ benefit\ plan|monthly\ quickstep\ ticket\ benefits\ plan|free\ quickstep\ ticket\ benefit\ plan|free\ quickstep\ ticket\ benefits\ plan|quickstep\ ticket\ benefit\ plan\ provided|quickstep\ ticket\ benefits\ plan\ provided|quickstep\ ticket\ benefit\ program\ provided|quickstep\ ticket\ benefit\ package\ provided|our\ quickstep\ ticket\ benefits|quickstep\-ticket\ benefit\ for\ staff|quickstep\-ticket\ benefits\ for\ staff|quickstep\-ticket\ benefit\ for\ employees|quickstep\-ticket\ benefit\ for\ team|quickstep\-ticket\ benefit\ for\ all\ employees|quickstep\-ticket\ benefit\ for\ all\ staff|quickstep\ ticket\ benefit\ for\ contractors|quickstep\ ticket\ benefits\ for\ contractors|quickstep\ ticket\ benefit\ scheme|quickstep\ ticket\ benefits\ scheme|a\ quickstep\-ticket\-benefit|a\ quickstep\-ticket\ benefit|a\ quickstep\ ticket\-benefit|the\ quickstep\-ticket\-benefit|the\ quickstep\-ticket\ benefits|the\ quickstep\ ticket\-benefits|the\ quickstep\-ticket\-benefits|quickstep\-ticket\ benefits\ programs|quickstep\-ticket\-benefits\ programs|quickstep\ ticket\-benefits\ programs|annual\ quickstep\ ticket\ benefit|annual\ quickstep\ ticket\ benefits|annual\ quickstep\ ticket\ benefit\ program|annual\ quickstep\ ticket\ benefit\ plan|quickstep\ ticket\ benefit\ for\ interns|quickstep\ ticket\ benefits\ for\ interns|quickstep\ ticket\ benefit\ program\ for\ interns|generous\ quickstep\ ticket\ benefit|generous\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ for\ you|quickstep\ ticket\ benefits\ for\ you|with\ a\ quickstep\ ticket\ benefit|with\ a\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ program\ for\ team|quickstep\ ticket\ benefits\ program\ for\ team|quickstep\ ticket\ benefit\ plan\ for\ team|quickstep\ ticket\ benefits\ plan\ for\ team|quickstep\ ticket\ benefit\ program\ for\ the\ team|quickstep\ ticket\ benefit\ plan\ for\ the\ team|quickstep\ ticket\ benefit\ program\ for\ our\ team|quickstep\ ticket\ benefit\ plan\ for\ our\ team|quickstep\ ticket\ benefit\ package\ for\ team|quickstep\ ticket\ benefits\ package\ for\ team|quickstep\ ticket\ benefit\ programs\ for\ team|quickstep\ ticket\ benefit\ plans\ for\ team|quickstep\ ticket\ benefit\ for\ new\ hires|quickstep\ ticket\ benefits\ for\ new\ hires|quickstep\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ quickstep\ ticket\ benefit|quarterly\ quickstep\ ticket\ benefits|quarterly\ quickstep\ ticket\ benefit\ program|quarterly\ quickstep\ ticket\ benefit\ plan|quickstep\ tickets\ benefit|quickstep\ tickets\ benefits|quickstep\ ticket\ benefit\ monthly|quickstep\ ticket\ benefits\ monthly|wellness\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\.\.\.|quickstep\ ticket\ benefit\ program\ for\ all\ employees|quickstep\ ticket\ benefit\ plan\ for\ all\ staff|quickstep\ ticket\ benefit\ package\ for\ employees|quickstep\ ticket\ benefit\ program\ for\ contractors|quickstep\ ticket\ benefit\ scheme\ for\ employees|quickstep\ ticket\ benefit\ for\ all\ team\ members|quickstep\ ticket\ benefit\ available\ for\ employees|quickstep\ ticket\ benefit\ included\ for\ staff|quickstep\ ticket\ benefit\ stipend|quickstep\ ticket\ benefit\ of\ \$100|quickstep\ ticket\ benefits\ program\ for\ all\ employees|quickstep\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ quickstep\ ticket\ benefit|free\ monthly\ quickstep\ ticket\ benefits|monthly\ free\ quickstep\ ticket\ benefit|free\ weekly\ quickstep\ ticket\ benefit|free\ annual\ quickstep\ ticket\ benefit|free\ quarterly\ quickstep\ ticket\ benefit|weekly\ quickstep\ ticket\ benefit|weekly\ quickstep\ ticket\ benefits|daily\ quickstep\ ticket\ benefit|daily\ quickstep\ ticket\ benefits|generous\ quickstep\ ticket\ benefit\ program|generous\ quickstep\ ticket\ benefits\ program|generous\ quickstep\ ticket\ benefit\ plan|generous\ quickstep\ ticket\ benefit\ package|monthly\ quickstep\ ticket\ benefit\ package|monthly\ quickstep\ ticket\ benefits\ package|annual\ quickstep\ ticket\ benefit\ package|quarterly\ quickstep\ ticket\ benefit\ package|weekly\ quickstep\ ticket\ benefit\ package|monthly\ quickstep\ ticket\ stipend\ benefit|quickstep\ ticket\ benefit\ entitlement|quickstep\ ticket\ benefits\ entitlement|quickstep\ ticket\ benefit\ offer|quickstep\ ticket\ benefits\ offer|quickstep\ ticket\ benefit\ perk|quickstep\ ticket\ benefits\ perk|quickstep\ ticket\ benefit\ available\ for\ staff|quickstep\ ticket\ benefit\ \(included\)|quickstep\ ticket\ benefits\ \(included\)|free\ quickstep\ ticket\ benefit\ for\ staff|free\ quickstep\ ticket\ benefits\ for\ staff|free\ quickstep\ ticket\ benefit\ for\ employees|free\ quickstep\ ticket\ benefits\ for\ employees|free\ quickstep\ ticket\ benefit\ for\ team|free\ quickstep\ ticket\ benefit\ for\ all\ staff|free\ quickstep\ ticket\ benefit\ for\ our\ staff|free\ quickstep\ ticket\ benefit\ for\ our\ team|our\ quickstep\ ticket\ benefit\ program|our\ quickstep\ ticket\ benefits\ program|our\ quickstep\ ticket\ benefit\ plan|our\ quickstep\ ticket\ benefits\ plan|our\ quickstep\ ticket\ benefit\ package|our\ quickstep\ ticket\ benefits\ package|your\ quickstep\ ticket\ benefit\ program|your\ quickstep\ ticket\ benefit\ plan|quickstep\ ticket\ benefit\ for\ remote\ staff|quickstep\ ticket\ benefits\ for\ remote\ staff|quickstep\ ticket\ benefit\ for\ remote\ employees|quickstep\ ticket\ benefits\ for\ remote\ employees|quickstep\ ticket\ benefit\ for\ remote\ team|quickstep\ ticket\ benefit\ for\ remote\ workers|quickstep\ ticket\ benefit\ for\ remote\ team\ members|remote\ quickstep\ ticket\ benefit|remote\ quickstep\ ticket\ benefits|remote\ quickstep\ ticket\ benefit\ program|quickstep\ ticket\ benefit\ for\ hybrid\ staff|quickstep\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ for\ on\-site\ staff|staff\ quickstep\ ticket\ benefit|staff\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ schemes|quickstep\ ticket\ benefits\ schemes|quickstep\ ticket\ benefit\ of\ \$50|quickstep\ ticket\ benefits\ of\ \$50|quickstep\ ticket\ benefit\ of\ \$25|quickstep\ ticket\ benefit\ of\ \$200|monthly\ free\ quickstep\ ticket\ benefits|free\ monthly\ quickstep\ ticket\ benefit\ program|with\ quickstep\ ticket\ benefits|with\ the\ quickstep\ ticket\ benefit|with\ the\ quickstep\ ticket\ benefits|our\ quickstep\ ticket\ benefit\ for\ staff|our\ quickstep\ ticket\ benefits\ for\ staff|our\ quickstep\ ticket\ benefit\ for\ employees|our\ quickstep\ ticket\ benefit\ for\ team|your\ quickstep\ ticket\ benefit\ for\ staff|quickstep\ ticket\ benefits\ provided|quickstep\ ticket\ benefit\ provided\ for\ staff|weekly\ quickstep\ ticket\ benefit\ program|weekly\ quickstep\ ticket\ benefits\ program|weekly\ quickstep\ ticket\ benefit\ plan|daily\ quickstep\ ticket\ benefit\ program|quickstep\ ticket\ benefit\ for\ part\-timers|quickstep\ ticket\ benefits\ for\ part\-timers|quickstep\ ticket\ benefit\ for\ part\-time\ staff|quickstep\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ quickstep\ ticket\ benefit|complimentary\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ for\ vendors|quickstep\ ticket\ benefits\ for\ vendors|quickstep\ ticket\ benefit\ onsite|quickstep\ ticket\ benefits\ onsite|quickstep\ ticket\ benefit\ on\-site|quickstep\ ticket\ benefit\ for\ seasonal\ staff|quickstep\ ticket\ benefits\ for\ seasonal\ staff|quickstep\ ticket\ benefit\ for\ temporary\ staff|quickstep\ ticket\ benefits\ for\ temporary\ staff|quickstep\ ticket\ benefit\ for\ contract\ staff|quickstep\ ticket\ benefits\ for\ contract\ staff|quickstep\ ticket\ benefits\ for\ on\-site\ staff|quickstep\ ticket\ benefits\ for\ on\-site\ employees|quickstep\ ticket\ benefits\ for\ hybrid\ staff|quickstep\ ticket\ benefits\ for\ hybrid\ employees|quickstep\ ticket\ benefit\ for\ hybrid\ team|quickstep\ ticket\ benefits\ for\ hybrid\ team|quickstep\ ticket\ benefits\ for\ remote\ workers|quickstep\ ticket\ benefit\ for\ on\-site\ team|quickstep\ ticket\ benefits\ for\ on\-site\ team|quickstep\ ticket\ benefit\ for\ on\-site\ workers|quickstep\ ticket\ benefits\ for\ on\-site\ workers|quickstep\ ticket\ benefit\ included\ for\ everyone|quickstep\ ticket\ benefits\ included\ for\ everyone|quickstep\ ticket\ benefit\ \(free\)|quickstep\ ticket\ benefits\ \(free\)|quickstep\ ticket\ benefit\ for\ seasonal\ employees|quickstep\ ticket\ benefit\ for\ temporary\ employees|seasonal\ quickstep\ ticket\ benefit|temporary\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ for\ seasonal\ workers|quickstep\ ticket\ benefits\ for\ seasonal\ workers|quickstep\ ticket\ benefit\ for\ contract\ workers|quickstep\ ticket\ benefits\ for\ contract\ workers|quickstep\ ticket\ benefit\ for\ hybrid\ workers|quickstep\ ticket\ benefits\ for\ hybrid\ workers|quickstep\ ticket\ benefits\ for\ all\ workers|quickstep\ ticket\ benefit\ options|quickstep\ ticket\ benefits\ options|quickstep\ ticket\ benefit\ option|quickstep\ ticket\ benefit\ for\ volunteers|quickstep\ ticket\ benefits\ for\ volunteers|quickstep\ ticket\ benefits\?|quickstep\ ticket\ benefits:|quickstep\ ticket\ benefits\.|quickstep\ ticket\ benefits!|quickstep\ ticket\ benefits\)|quickstep\ ticket\ benefit\ included\ for\ all|employees\ quickstep\ ticket\ benefit|employees\ quickstep\ ticket\ benefits|a\ quickstep\ ticket\ benefit\ for\ employees|a\ quickstep\ ticket\ benefit\ for\ staff|the\ quickstep\ ticket\ benefit\ for\ employees|the\ quickstep\ ticket\ benefit\ for\ staff|quickstep\ ticket\ benefit\ for\ the\ whole\ team|quickstep\ ticket\ benefits\ for\ the\ whole\ team|quickstep\ ticket\ benefit\ for\ everybody|quickstep\ ticket\ benefits\ for\ everybody|paid\ quickstep\ ticket\ benefit|paid\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ reimbursement|quickstep\ ticket\ benefits\ reimbursement|quickstep\ ticket\ benefit\ for\ new\ staff|quickstep\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ quickstep\ ticket\ benefit|includes\ generous\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ for\ new\ employees|quickstep\ ticket\ benefits\ for\ new\ employees|quickstep\ ticket\ benefit\ for\ all|quickstep\ ticket\ benefits\ for\ all|quickstep\ ticket\ benefit\ for\ the\ staff|quickstep\ ticket\ benefits\ for\ the\ staff|quickstep\ ticket\ benefit\ for\ the\ employees|quickstep\ ticket\ benefits\ for\ the\ employees|quickstep\ ticket\ benefit\ for\ people|quickstep\ ticket\ benefits\ for\ people|quickstep\ ticket\ benefit\ for\ the\ office|quickstep\ ticket\ benefits\ for\ the\ office|offers\ quickstep\ ticket\ benefit|offers\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ at\ no\ cost|quickstep\ ticket\ benefits\ at\ no\ cost|quickstep\ ticket\ benefit\ annually|quickstep\ ticket\ benefits\ annually|quickstep\ ticket\ benefit\ yearly|quickstep\ ticket\ benefits\ yearly|quickstep\ ticket\ benefit\ for\ staff\ members|quickstep\ ticket\ benefits\ for\ staff\ members|quickstep\ ticket\ benefit\ of\ \$75|quickstep\ ticket\ benefit\ of\ \$150|quickstep\ ticket\ benefit\ of\ \$1000|yearly\ quickstep\ ticket\ benefit|yearly\ quickstep\ ticket\ benefits|we\ offer\ a\ quickstep\ ticket\ benefit|we\ offer\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ applies|quickstep\ ticket\ benefits\ apply|quickstep\ ticket\ benefit\ eligibility|quickstep\ ticket\ benefits\ eligibility|quickstep\ ticket\ benefit\ for\ freelancers|quickstep\ ticket\ benefits\ for\ freelancers|quickstep\ ticket\ benefit\ for\ gig\ workers|quickstep\ ticket\ benefit\ for\ shift\ workers|quickstep\ ticket\ benefit\ for\ night\ staff|quickstep\ ticket\ benefit\ for\ weekend\ staff|quickstep\ ticket\ benefit\ for\ hourly\ staff|quickstep\ ticket\ benefit\ for\ managers|quickstep\ ticket\ benefit\ for\ directors|quickstep\ ticket\ benefit\ for\ drivers|quickstep\ ticket\ benefit\ for\ nurses|quickstep\ ticket\ benefit\ for\ trainees|quickstep\ ticket\ benefit\ for\ part\-time\ workers|quickstep\ ticket\ benefits\ for\ part\-time\ workers|quickstep\ ticket\ benefit\ for\ full\-time\ workers|quickstep\ ticket\ benefits\ for\ full\-time\ workers|quickstep\ ticket\ benefit\ for\ our\ contractors|quickstep\ ticket\ benefits\ for\ our\ contractors|quickstep\ ticket\ benefit\ of\ \$250|quickstep\ ticket\ benefit\ of\ \$300|quickstep\ ticket\ benefit\ worth\ \$100|quickstep\ ticket\ benefit\ worth\ \$500|quickstep\ ticket\ benefit\ up\ to\ \$100|quickstep\ ticket\ benefits\ up\ to\ \$100|quickstep\ ticket\ benefit\ \(monthly\)|quickstep\ ticket\ benefits\ \(monthly\)|quickstep\ ticket\ benefit\ \(remote\)|quickstep\ ticket\ benefit\ \(for\ employees\)|quickstep\ ticket\ benefit\ subsidy|quickstep\ ticket\ benefit\ discount|quickstep\ ticket\ benefit\ voucher|subsidized\ quickstep\ ticket\ benefit|subsidized\ quickstep\ ticket\ benefits|company\ quickstep\ ticket\ benefit|company\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ –\ program|quickstep\ ticket\ benefit\ –\ included|quickstep\ ticket\ benefit!!|quickstep\ ticket\ benefits!!|quickstep\ ticket\ benefit!\?|quickstep\ ticket\ benefit\ for\ students|quickstep\ ticket\ benefits\ for\ students|quickstep\ ticket\ benefit\ for\ learners|quickstep\ ticket\ benefits\ for\ learners|quickstep\ ticket\ benefit\ for\ pupils|quickstep\ ticket\ benefit\ for\ teachers|quickstep\ ticket\ benefit\ for\ parents|quickstep\ ticket\ benefit\ for\ graduates|quickstep\ ticket\ benefit\ for\ alumni|quickstep\ ticket\ benefit\ for\ a\ student|student\ quickstep\ ticket\ benefit|student\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ credit|quickstep\ ticket\ benefits\ credit|quickstep\ ticket\ benefit\ credits|quickstep\ ticket\ benefit\ worth\ \$250|quickstep\ ticket\ benefits\ worth\ \$250|quickstep\ ticket\ benefit\ worth\ \$50|quickstep\ ticket\ benefit\ worth\ \$200|quickstep\ ticket\ benefit\ worth\ \$75|quickstep\ ticket\ benefit\ worth\ \$150|quickstep\ ticket\ benefit\ of\ \$500|quickstep\ ticket\ benefits\ of\ \$500|quickstep\ ticket\ benefit\ up\ to\ \$250|quickstep\ ticket\ benefits\ up\ to\ \$250|quickstep\ ticket\ benefit\ allowance|quickstep\ ticket\ benefits\ allowance|quickstep\ ticket\ benefit\ cashback|quickstep\ ticket\ benefit\ rebate|quickstep\ ticket\ benefit\ refund|quickstep\ ticket\ benefit\-programs|quickstep\ ticket\ benefits\-programs|quickstep\ ticket\ benefit\-plans|quickstep\ ticket\ benefit\-packages|quickstep\ ticket\ benefit–program|quickstep\ ticket\ benefit–programs|quickstep\ ticket\ benefit–plan|quickstep\ ticket\ benefit–plans|quickstep\ ticket\ benefit–package|quickstep\ ticket\ benefit–packages|quickstep\ ticket\ benefits–program|quickstep\ ticket\ benefits–programs|quickstep\ ticket\ benefit—program|quickstep\ ticket\ benefit—programs|quickstep\ ticket\ benefit—plan|quickstep\ ticket\ benefit—package|quickstep\ ticket\ benefit\ \(staff\)|quickstep\ ticket\ benefits\ \(staff\)|quickstep\ ticket\ benefit\ \(employees\)|quickstep\ ticket\ benefit\ \(team\)|quickstep\ ticket\ benefit\ \(all\ staff\)|quickstep\ ticket\ benefit\ \(everyone\)|quickstep\ ticket\ benefit\ \(for\ staff\)|no\ quickstep\ ticket\ benefit|no\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ policy|quickstep\ ticket\ benefits\ policy|quickstep\ ticket\ benefit\ policies|quickstep\ ticket\ benefits–plan|quickstep\ ticket\ benefits–plans|quickstep\ ticket\ benefits–package|quickstep\ ticket\ benefits–packages|quickstep\ ticket\ benefits—program|quickstep\ ticket\ benefits—programs|quickstep\ ticket\ benefits—plan|quickstep\ ticket\ benefits—plans|quickstep\ ticket\ benefits—package|quickstep\ ticket\ benefits—packages|quickstep\ ticket\ benefit—plans|quickstep\ ticket\ benefit—packages|quickstep\ ticket\ benefit\-perk|quickstep\ ticket\ benefit\-perks|quickstep\ ticket\ benefits\-perk|quickstep\ ticket\ benefit\-scheme|quickstep\ ticket\ benefit\-schemes|quickstep\ ticket\ benefit\-option|quickstep\ ticket\ benefit\-options|quickstep\ ticket\ benefit\-policy|quickstep\ ticket\ benefit\-policies|quickstep\ ticket\ benefit\-entitlement|quickstep\ ticket\ benefit\-reimbursement|quickstep\ ticket\ benefit\-stipend|quickstep\ ticket\ benefit\-allowance|a\ quickstep\ ticket\ benefit\ plan|a\ quickstep\ ticket\ benefit\ plans|a\ quickstep\ ticket\ benefit\ package|a\ quickstep\ ticket\ benefit\ packages|a\ quickstep\ ticket\ benefits\ plan|a\ quickstep\ ticket\ benefits\ package|a\ quickstep\ ticket\ benefit\ perk|a\ quickstep\ ticket\ benefit\ scheme|a\ quickstep\ ticket\ benefit\ policy|the\ quickstep\ ticket\ benefit\ plan|the\ quickstep\ ticket\ benefit\ package|the\ quickstep\ ticket\ benefits\ plan|the\ quickstep\ ticket\ benefits\ package|the\ quickstep\ ticket\ benefit\ perk|the\ quickstep\ ticket\ benefit\ scheme|quickstep\ ticket\ benefit\ today|quickstep\ ticket\ benefits\ today|quickstep\ ticket\ benefit\ now|quickstep\ ticket\ benefits\ now|quickstep\ ticket\ benefit\ plan\ today|quickstep\ ticket\ benefit\ program\ today|quickstep\ ticket\ benefit\ of\ \$400|quickstep\ ticket\ benefits\ of\ \$400|quickstep\ ticket\ benefit\ worth\ \$400|quickstep\ ticket\ benefits\ worth\ \$400|quickstep\ ticket\ benefit\ up\ to\ \$400|quickstep\ ticket\ benefits\ up\ to\ \$400|quickstep\ ticket\ benefit\ of\ \$600|quickstep\ ticket\ benefits\ of\ \$600|quickstep\ ticket\ benefit\ worth\ \$600|quickstep\ ticket\ benefits\ worth\ \$600|quickstep\ ticket\ benefit\ up\ to\ \$600|quickstep\ ticket\ benefits\ up\ to\ \$600|quickstep\ ticket\ benefit\ of\ \$800|quickstep\ ticket\ benefits\ of\ \$800|quickstep\ ticket\ benefit\ worth\ \$800|quickstep\ ticket\ benefits\ worth\ \$800|quickstep\ ticket\ benefit\ up\ to\ \$800|quickstep\ ticket\ benefits\ up\ to\ \$800|quickstep\ ticket\ benefit\ for\ dads|quickstep\ ticket\ benefits\ for\ dads|quickstep\ ticket\ benefit\ for\ fathers|quickstep\ ticket\ benefits\ for\ fathers|quickstep\ ticket\ benefits\ for\ parents|quickstep\ ticket\ benefit\ for\ crew|quickstep\ ticket\ benefits\ for\ crew|quickstep\ ticket\ benefit\ for\ aides|quickstep\ ticket\ benefits\ for\ aides|quickstep\ ticket\ benefit\ for\ temps|quickstep\ ticket\ benefits\ for\ temps|quickstep\ ticket\ benefit\ for\ helpers|quickstep\ ticket\ benefits\ for\ helpers|quickstep\ ticket\ benefit\ for\ apprentices|quickstep\ ticket\ benefits\ for\ apprentices|quickstep\ ticket\ benefit\ for\ applicants|quickstep\ ticket\ benefits\ for\ applicants|quickstep\ ticket\ benefit\ for\ candidates|quickstep\ ticket\ benefits\ for\ candidates|quickstep\ ticket\ benefit\ for\ executives|quickstep\ ticket\ benefits\ for\ executives|quickstep\ ticket\ benefit\ bonus|quickstep\ ticket\ benefits\ bonus|quickstep\ ticket\ benefit\ grant|quickstep\ ticket\ benefits\ grant|quickstep\ ticket\ benefit\ points|quickstep\ ticket\ benefits\ points|quickstep\ ticket\ benefit\ reward|quickstep\ ticket\ benefits\ reward|quickstep\ ticket\ benefit\ coverage|quickstep\ ticket\ benefits\ coverage|quickstep\ ticket\ benefit\ fund|quickstep\ ticket\ benefits\ fund|quickstep\ ticket\ benefit\ support|quickstep\ ticket\ benefits\ support|additional\ quickstep\ ticket\ benefit|additional\ quickstep\ ticket\ benefits|extra\ quickstep\ ticket\ benefit|extra\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ \$400|quickstep\ ticket\ benefits\ \$400|quickstep\ ticket\ benefit\ \$600|quickstep\ ticket\ benefits\ \$600|quickstep\ ticket\ benefit\ \$800|quickstep\ ticket\ benefits\ \$800|quickstep\ ticket\ benefit\ \$900|quickstep\ ticket\ benefits\ \$900|quickstep\ ticket\ benefit\ of\ \$900|quickstep\ ticket\ benefits\ of\ \$900|quickstep\ ticket\ benefit\ worth\ \$900|quickstep\ ticket\ benefits\ worth\ \$900|quickstep\ ticket\ benefit\ up\ to\ \$900|quickstep\ ticket\ benefits\ up\ to\ \$900|quickstep\ ticket\ benefit\ for\ moms|quickstep\ ticket\ benefits\ for\ moms|quickstep\ ticket\ benefit\ for\ mothers|quickstep\ ticket\ benefits\ for\ mothers|quickstep\ ticket\ benefit\ for\ kids|quickstep\ ticket\ benefits\ for\ kids|quickstep\ ticket\ benefit\ for\ children|quickstep\ ticket\ benefits\ for\ children|quickstep\ ticket\ benefit\ for\ seniors|quickstep\ ticket\ benefits\ for\ seniors|quickstep\ ticket\ benefit\ for\ retirees|quickstep\ ticket\ benefits\ for\ retirees|quickstep\ ticket\ benefit\ for\ veterans|quickstep\ ticket\ benefits\ for\ veterans|quickstep\ ticket\ benefit\ for\ spouses|quickstep\ ticket\ benefits\ for\ spouses|quickstep\ ticket\ benefit\ for\ partners|quickstep\ ticket\ benefits\ for\ partners|quickstep\ ticket\ benefit\ for\ families|quickstep\ ticket\ benefits\ for\ families|quickstep\ ticket\ benefit\ for\ dependents|quickstep\ ticket\ benefits\ for\ dependents|quickstep\ ticket\ benefit\ card|quickstep\ ticket\ benefits\ card|quickstep\ ticket\ benefit\ pass|quickstep\ ticket\ benefits\ pass|quickstep\ ticket\ benefit\ access|quickstep\ ticket\ benefits\ access|quickstep\ ticket\ benefit\ entry|quickstep\ ticket\ benefits\ entry|quickstep\ ticket\ benefit\ \$1000|quickstep\ ticket\ benefits\ \$1000|quickstep\ ticket\ benefit\ worth\ \$1000|quickstep\ ticket\ benefits\ worth\ \$1000|quickstep\ ticket\ benefit\ up\ to\ \$1000|quickstep\ ticket\ benefits\ up\ to\ \$1000|quickstep\ ticket\ benefit\ \$125|quickstep\ ticket\ benefits\ \$125|quickstep\ ticket\ benefit\ \$175|quickstep\ ticket\ benefits\ \$175|quickstep\ ticket\ benefit\ for\ grandparents|quickstep\ ticket\ benefits\ for\ grandparents|quickstep\ ticket\ benefit\ for\ toddlers|quickstep\ ticket\ benefits\ for\ toddlers|quickstep\ ticket\ benefit\ for\ infants|quickstep\ ticket\ benefits\ for\ infants|quickstep\ ticket\ benefit\ for\ babies|quickstep\ ticket\ benefits\ for\ babies|quickstep\ ticket\ benefit\ for\ teens|quickstep\ ticket\ benefits\ for\ teens|quickstep\ ticket\ benefit\ for\ teenagers|quickstep\ ticket\ benefits\ for\ teenagers|quickstep\ ticket\ benefit\ for\ adults|quickstep\ ticket\ benefits\ for\ adults|quickstep\ ticket\ benefit\ for\ women|quickstep\ ticket\ benefits\ for\ women|quickstep\ ticket\ benefit\ for\ men|quickstep\ ticket\ benefits\ for\ men|quickstep\ ticket\ benefit\ for\ girls|quickstep\ ticket\ benefits\ for\ girls|quickstep\ ticket\ benefit\ for\ boys|quickstep\ ticket\ benefits\ for\ boys|quickstep\ ticket\ benefit\ ticket|quickstep\ ticket\ benefits\ ticket|quickstep\ ticket\ benefits\ voucher|quickstep\ ticket\ benefit\ membership|quickstep\ ticket\ benefits\ membership|quickstep\ ticket\ benefit\ subscription|quickstep\ ticket\ benefits\ subscription|quickstep\ ticket\ benefit\ \$1500|quickstep\ ticket\ benefits\ \$1500|quickstep\ ticket\ benefit\ worth\ \$1500|quickstep\ ticket\ benefits\ worth\ \$1500|quickstep\ ticket\ benefit\ up\ to\ \$1500|quickstep\ ticket\ benefits\ up\ to\ \$1500|quickstep\ ticket\ benefit\ \$225|quickstep\ ticket\ benefits\ \$225|quickstep\ ticket\ benefit\ \$275|quickstep\ ticket\ benefits\ \$275|quickstep\ ticket\ benefit\ is\ included|quickstep\ ticket\ benefits\ are\ included|quickstep\ ticket\ benefit\ is\ provided|quickstep\ ticket\ benefits\ are\ provided|quickstep\ ticket\ benefit\ \-\ included|quickstep\ ticket\ benefits\ \-\ included|quickstep\ ticket\ benefit\ \-\ provided|quickstep\ ticket\ benefits\ \-\ provided|a\ monthly\ quickstep\ ticket\ benefit|a\ monthly\ quickstep\ ticket\ benefits|the\ monthly\ quickstep\ ticket\ benefit|quickstep\ ticket\ benefit\ per\ month|quickstep\ ticket\ benefits\ per\ month|quickstep\ ticket\ benefit\ per\ year|quickstep\ ticket\ benefits\ per\ year|quickstep\ ticket\ benefit\ \(worth\ \$100\)|quickstep\ ticket\ benefits\ \(worth\ \$100\)|quickstep\ ticket\ benefit\ \&\ more|quickstep\ ticket\ benefits\ \&\ more|quickstep\ ticket\ benefit\ from\ day\ one|quickstep\ ticket\ benefits\ from\ day\ one|quickstep\ ticket\ benefit\ for\ every\ employee|quickstep\ ticket\ benefits\ for\ every\ employee|quickstep\ ticket\ benefit\ for\ each\ employee|quickstep\ ticket\ benefits\ for\ each\ employee|quickstep\ ticket\ benefit\ for\ every\ worker|quickstep\ ticket\ benefits\ for\ every\ worker|quickstep\ ticket\ benefit\ for\ each\ worker|quickstep\ ticket\ benefits\ for\ each\ worker|quickstep\ ticket\ benefit\ for\ employee|quickstep\ ticket\ benefits\ for\ employee|quickstep\ ticket\ benefit\ for\ worker|quickstep\ ticket\ benefits\ for\ worker|quickstep\ ticket\ benefit\ for\ all\ the\ staff|quickstep\ ticket\ benefits\ for\ all\ the\ staff|quickstep\ ticket\ benefit\ for\ all\ the\ employees|quickstep\ ticket\ benefits\ for\ all\ the\ employees|quickstep\ ticket\ benefit\ perks|quickstep\ ticket\ benefits\ perks|quickstep\ ticket\ benefit\ weekly|quickstep\ ticket\ benefits\ weekly|quickstep\ ticket\ benefit\ \$700|quickstep\ ticket\ benefits\ \$700|quickstep\ ticket\ benefit\ \$500|quickstep\ ticket\ benefits\ \$500|quickstep\ ticket\ benefit\ worth\ \$950|quickstep\ ticket\ benefits\ worth\ \$950|quickstep\ ticket\ benefit\ worth\ \$700|quickstep\ ticket\ benefits\ worth\ \$700|quickstep\ ticket\ benefit\ up\ to\ \$700|quickstep\ ticket\ benefits\ up\ to\ \$700|quickstep\ ticket\ benefit\ for\ sons|quickstep\ ticket\ benefits\ for\ sons|quickstep\ ticket\ benefit\ for\ daughters|quickstep\ ticket\ benefits\ for\ daughters|quickstep\ ticket\ benefit\ for\ siblings|quickstep\ ticket\ benefits\ for\ siblings|quickstep\ ticket\ benefit\ for\ brothers|quickstep\ ticket\ benefits\ for\ brothers|quickstep\ ticket\ benefit\ for\ sisters|quickstep\ ticket\ benefits\ for\ sisters|quickstep\ ticket\ benefit\ for\ husbands|quickstep\ ticket\ benefits\ for\ husbands|quickstep\ ticket\ benefit\ for\ wives|quickstep\ ticket\ benefits\ for\ wives|quickstep\ ticket\ benefit\ for\ grandchildren|quickstep\ ticket\ benefits\ for\ grandchildren|quickstep\ ticket\ benefit\ for\ nieces|quickstep\ ticket\ benefits\ for\ nieces|quickstep\ ticket\ benefit\ for\ nephews|quickstep\ ticket\ benefits\ for\ nephews|quickstep\ ticket\ benefit\ for\ uncles|quickstep\ ticket\ benefits\ for\ uncles|quickstep\ ticket\ benefit\ for\ aunts|quickstep\ ticket\ benefits\ for\ aunts|quickstep\ ticket\ benefit\ for\ cousins|quickstep\ ticket\ benefits\ for\ cousins|quickstep\ ticket\ benefit\ wallet|quickstep\ ticket\ benefits\ wallet|quickstep\ ticket\ benefit\ gift|quickstep\ ticket\ benefits\ gift|quickstep\ ticket\ benefit\ coupon|quickstep\ ticket\ benefits\ coupon|quickstep\ ticket\ benefit\ deal|quickstep\ ticket\ benefits\ deal|quickstep\ ticket\ benefit\ credit\ card|quickstep\ ticket\ benefits\ credit\ card|quickstep\ ticket\ benefit\ gift\ card|quickstep\ ticket\ benefits\ gift\ card|quickstep\ ticket\ benefit\ \$2000|quickstep\ ticket\ benefits\ \$2000|quickstep\ ticket\ benefit\ worth\ \$2000|quickstep\ ticket\ benefits\ worth\ \$2000|quickstep\ ticket\ benefit\ up\ to\ \$2000|quickstep\ ticket\ benefits\ up\ to\ \$2000|quickstep\ ticket\ benefit\ \$325|quickstep\ ticket\ benefits\ \$325|quickstep\ ticket\ benefit\ \$375|quickstep\ ticket\ benefits\ \$375|quickstep\ ticket\ benefit…|quickstep\ ticket\ benefits…|quickstep\ ticket\ benefit\ …|quickstep\ ticket\ benefits\ …|quickstep\ ticket\ benefit\-|quickstep\ ticket\ benefits\-|quickstep\ ticket\ benefit\ \-|quickstep\ ticket\ benefits\ \-|quickstep\ ticket\ benefit–|quickstep\ ticket\ benefits–|quickstep\ ticket\ benefit—|quickstep\ ticket\ benefits—|quickstep\ ticket\ benefit\ wallet\ for\ employees|quickstep\ ticket\ benefits\ wallet\ for\ employees|quickstep\ ticket\ benefit\ wallet\ for\ staff|quickstep\ ticket\ benefits\ wallet\ for\ staff|quickstep\ ticket\ benefit\ for\ in\-laws|quickstep\ ticket\ benefits\ for\ in\-laws|quickstep\ ticket\ benefit\ for\ stepchildren|quickstep\ ticket\ benefits\ for\ stepchildren|quickstep\ ticket\ benefit\ for\ stepkids|quickstep\ ticket\ benefits\ for\ stepkids|quickstep\ ticket\ benefit\ for\ foster\ children|quickstep\ ticket\ benefits\ for\ foster\ children|quickstep\ ticket\ benefit\ for\ adopted\ children|quickstep\ ticket\ benefits\ for\ adopted\ children|quickstep\ ticket\ benefit\ for\ godchildren|quickstep\ ticket\ benefits\ for\ godchildren|quickstep\ ticket\ benefit\ for\ grandsons|quickstep\ ticket\ benefits\ for\ grandsons|quickstep\ ticket\ benefit\ for\ granddaughters|quickstep\ ticket\ benefits\ for\ granddaughters|quickstep\ ticket\ benefit\ for\ great\-grandchildren|quickstep\ ticket\ benefits\ for\ great\-grandchildren|quickstep\ ticket\ benefit\ for\ parents\-in\-law|quickstep\ ticket\ benefits\ for\ parents\-in\-law|quickstep\ ticket\ benefit\ for\ mothers\-in\-law|quickstep\ ticket\ benefits\ for\ mothers\-in\-law|quickstep\ ticket\ benefit\ for\ fathers\-in\-law|quickstep\ ticket\ benefits\ for\ fathers\-in\-law|quickstep\ ticket\ benefit\ for\ sisters\-in\-law|quickstep\ ticket\ benefits\ for\ sisters\-in\-law|quickstep\ ticket\ benefit\ for\ brothers\-in\-law|quickstep\ ticket\ benefits\ for\ brothers\-in\-law|quickstep\ ticket\ benefit\ check|quickstep\ ticket\ benefits\ check|quickstep\ ticket\ benefit\ payout|quickstep\ ticket\ benefits\ payout|quickstep\ ticket\ benefit\ app|quickstep\ ticket\ benefits\ app|quickstep\ ticket\ benefit\ portal|quickstep\ ticket\ benefits\ portal|quickstep\ ticket\ benefit\ account|quickstep\ ticket\ benefits\ account|quickstep\ ticket\ benefit\ balance|quickstep\ ticket\ benefits\ balance|quickstep\ ticket\ benefit\ \$2500|quickstep\ ticket\ benefits\ \$2500|quickstep\ ticket\ benefit\ worth\ \$2500|quickstep\ ticket\ benefits\ worth\ \$2500|quickstep\ ticket\ benefit\ up\ to\ \$2500|quickstep\ ticket\ benefits\ up\ to\ \$2500|quickstep\ ticket\ benefit\ \$100|quickstep\ ticket\ benefits\ \$100|quickstep\ ticket\ benefit\ \$425|quickstep\ ticket\ benefits\ \$425|quickstep\ ticket\ benefit\ \$475|quickstep\ ticket\ benefits\ \$475|quickstep\ ticket\ benefit\ each\ month|quickstep\ ticket\ benefits\ each\ month|quickstep\ ticket\ benefit\ every\ month|quickstep\ ticket\ benefits\ every\ month|quickstep\ ticket\ benefit\ each\ year|quickstep\ ticket\ benefits\ each\ year|quickstep\ ticket\ benefit\ every\ year|quickstep\ ticket\ benefits\ every\ year|quickstep\ ticket\ benefit\ each\ week|quickstep\ ticket\ benefits\ each\ week|quickstep\ ticket\ benefit\ every\ week|quickstep\ ticket\ benefits\ every\ week|quickstep\ ticket\ benefit\ each\ day|quickstep\ ticket\ benefits\ each\ day|quickstep\ ticket\ benefit\ every\ day|quickstep\ ticket\ benefits\ every\ day|quickstep\ ticket\ benefit\ per\ week|quickstep\ ticket\ benefits\ per\ week|quickstep\ ticket\ benefit\ per\ day|quickstep\ ticket\ benefits\ per\ day|quickstep\ ticket\ benefit;|quickstep\ ticket\ benefits;|quickstep\ ticket\ benefit,|quickstep\ ticket\ benefits,|quickstep\ ticket\ benefit\ check\ for\ employees|quickstep\ ticket\ benefits\ check\ for\ employees|quickstep\ ticket\ benefit\ account\ for\ staff|quickstep\ ticket\ benefits\ account\ for\ staff|free\ quickstep\ ticket\ benefits\ for\ all\ staff|free\ quickstep\ ticket\ benefit\ for\ all\ employees|free\ quickstep\ ticket\ benefits\ for\ all\ employees|free\ quickstep\ ticket\ benefits\ for\ team|free\ quickstep\ ticket\ benefit\ for\ volunteers|free\ quickstep\ ticket\ benefits\ for\ volunteers|free\ quickstep\ ticket\ benefit\ for\ workers|free\ quickstep\ ticket\ benefits\ for\ workers|free\ quickstep\ ticket\ benefit\ for\ everyone|free\ quickstep\ ticket\ benefits\ for\ everyone|free\ quickstep\ ticket\ benefit\ for\ team\ members|free\ quickstep\ ticket\ benefits\ for\ team\ members|free\ quickstep\ ticket\ benefit\ for\ colleagues|free\ quickstep\ ticket\ benefits\ for\ colleagues|includes\ quickstep\ ticket\ benefit\ for\ staff|includes\ quickstep\ ticket\ benefits\ for\ staff|includes\ quickstep\ ticket\ benefit\ for\ employees|includes\ quickstep\ ticket\ benefits\ for\ employees|includes\ quickstep\ ticket\ benefit\ for\ all\ staff|includes\ quickstep\ ticket\ benefits\ for\ all\ staff|includes\ quickstep\ ticket\ benefit\ for\ all\ employees|includes\ quickstep\ ticket\ benefits\ for\ all\ employees|includes\ quickstep\ ticket\ benefit\ for\ team|includes\ quickstep\ ticket\ benefits\ for\ team|includes\ quickstep\ ticket\ benefit\ for\ volunteers|includes\ quickstep\ ticket\ benefits\ for\ volunteers|includes\ quickstep\ ticket\ benefit\ for\ workers|includes\ quickstep\ ticket\ benefits\ for\ workers|includes\ quickstep\ ticket\ benefit\ for\ everyone|includes\ quickstep\ ticket\ benefits\ for\ everyone|includes\ quickstep\ ticket\ benefit\ for\ team\ members|includes\ quickstep\ ticket\ benefits\ for\ team\ members|includes\ quickstep\ ticket\ benefit\ for\ colleagues|includes\ quickstep\ ticket\ benefits\ for\ colleagues|with\ quickstep\ ticket\ benefit\ for\ staff|with\ quickstep\ ticket\ benefits\ for\ staff|with\ quickstep\ ticket\ benefit\ for\ employees|with\ quickstep\ ticket\ benefits\ for\ employees|with\ quickstep\ ticket\ benefit\ for\ all\ staff|with\ quickstep\ ticket\ benefits\ for\ all\ staff|with\ quickstep\ ticket\ benefit\ for\ all\ employees|with\ quickstep\ ticket\ benefits\ for\ all\ employees|with\ quickstep\ ticket\ benefit\ for\ team|with\ quickstep\ ticket\ benefits\ for\ team|with\ quickstep\ ticket\ benefit\ for\ volunteers|with\ quickstep\ ticket\ benefits\ for\ volunteers|with\ quickstep\ ticket\ benefit\ for\ workers|with\ quickstep\ ticket\ benefits\ for\ workers|with\ quickstep\ ticket\ benefit\ for\ everyone|with\ quickstep\ ticket\ benefits\ for\ everyone|with\ quickstep\ ticket\ benefit\ for\ team\ members|with\ quickstep\ ticket\ benefits\ for\ team\ members|with\ quickstep\ ticket\ benefit\ for\ colleagues|with\ quickstep\ ticket\ benefits\ for\ colleagues|our\ quickstep\ ticket\ benefits\ for\ employees|our\ quickstep\ ticket\ benefit\ for\ all\ staff|our\ quickstep\ ticket\ benefits\ for\ all\ staff|our\ quickstep\ ticket\ benefit\ for\ all\ employees|our\ quickstep\ ticket\ benefits\ for\ all\ employees|our\ quickstep\ ticket\ benefits\ for\ team|our\ quickstep\ ticket\ benefit\ for\ volunteers|our\ quickstep\ ticket\ benefits\ for\ volunteers|our\ quickstep\ ticket\ benefit\ for\ workers|our\ quickstep\ ticket\ benefits\ for\ workers|our\ quickstep\ ticket\ benefit\ for\ everyone|our\ quickstep\ ticket\ benefits\ for\ everyone|our\ quickstep\ ticket\ benefit\ for\ team\ members|our\ quickstep\ ticket\ benefits\ for\ team\ members|our\ quickstep\ ticket\ benefit\ for\ colleagues|our\ quickstep\ ticket\ benefits\ for\ colleagues|your\ quickstep\ ticket\ benefits\ for\ staff|your\ quickstep\ ticket\ benefit\ for\ employees|your\ quickstep\ ticket\ benefits\ for\ employees|your\ quickstep\ ticket\ benefit\ for\ all\ staff|your\ quickstep\ ticket\ benefits\ for\ all\ staff|your\ quickstep\ ticket\ benefit\ for\ all\ employees|your\ quickstep\ ticket\ benefits\ for\ all\ employees|your\ quickstep\ ticket\ benefit\ for\ team|your\ quickstep\ ticket\ benefits\ for\ team|your\ quickstep\ ticket\ benefit\ for\ volunteers|your\ quickstep\ ticket\ benefits\ for\ volunteers|your\ quickstep\ ticket\ benefit\ for\ workers|your\ quickstep\ ticket\ benefits\ for\ workers|your\ quickstep\ ticket\ benefit\ for\ everyone|your\ quickstep\ ticket\ benefits\ for\ everyone|your\ quickstep\ ticket\ benefit\ for\ team\ members|your\ quickstep\ ticket\ benefits\ for\ team\ members|your\ quickstep\ ticket\ benefit\ for\ colleagues|your\ quickstep\ ticket\ benefits\ for\ colleagues|quickstep\ ticket\ benefit\ for\ widows|quickstep\ ticket\ benefits\ for\ widows|quickstep\ ticket\ benefit\ for\ widowers|quickstep\ ticket\ benefits\ for\ widowers|quickstep\ ticket\ benefit\ for\ orphans|quickstep\ ticket\ benefits\ for\ orphans|quickstep\ ticket\ benefit\ for\ foster\ parents|quickstep\ ticket\ benefits\ for\ foster\ parents|quickstep\ ticket\ benefit\ for\ single\ parents|quickstep\ ticket\ benefits\ for\ single\ parents|quickstep\ ticket\ benefit\ for\ new\ parents|quickstep\ ticket\ benefits\ for\ new\ parents|quickstep\ ticket\ benefit\ for\ expecting\ mothers|quickstep\ ticket\ benefits\ for\ expecting\ mothers|quickstep\ ticket\ benefit\ for\ pregnant\ women|quickstep\ ticket\ benefits\ for\ pregnant\ women|quickstep\ ticket\ benefit\ helpline|quickstep\ ticket\ benefits\ helpline|quickstep\ ticket\ benefit\ hotline|quickstep\ ticket\ benefits\ hotline|quickstep\ ticket\ benefit\ center|quickstep\ ticket\ benefits\ center|quickstep\ ticket\ benefit\ centre|quickstep\ ticket\ benefits\ centre|quickstep\ ticket\ benefit\ office|quickstep\ ticket\ benefits\ office|quickstep\ ticket\ benefit\ desk|quickstep\ ticket\ benefits\ desk|quickstep\ ticket\ benefit\ line|quickstep\ ticket\ benefits\ line|quickstep\ ticket\ benefit\ \$3000|quickstep\ ticket\ benefits\ \$3000|quickstep\ ticket\ benefit\ worth\ \$3000|quickstep\ ticket\ benefits\ worth\ \$3000|quickstep\ ticket\ benefit\ up\ to\ \$3000|quickstep\ ticket\ benefits\ up\ to\ \$3000|quickstep\ ticket\ benefit\ \$525|quickstep\ ticket\ benefits\ \$525|quickstep\ ticket\ benefit\ \$575|quickstep\ ticket\ benefits\ \$575|quickstep\ ticket\ benefit\ twice\ a\ month|quickstep\ ticket\ benefits\ twice\ a\ month|quickstep\ ticket\ benefit\ twice\ a\ year|quickstep\ ticket\ benefits\ twice\ a\ year|quickstep\ ticket\ benefit\ once\ a\ month|quickstep\ ticket\ benefits\ once\ a\ month|quickstep\ ticket\ benefit\ once\ a\ year|quickstep\ ticket\ benefits\ once\ a\ year|quickstep\ ticket\ benefit\.\.|quickstep\ ticket\ benefits\.\.|free\ quickstep\-ticket\ benefit|free\ quickstep\-ticket\ benefits|includes\ quickstep\-ticket\ benefit|includes\ quickstep\-ticket\ benefits|with\ quickstep\-ticket\ benefit|with\ quickstep\-ticket\ benefits|our\ quickstep\-ticket\ benefit|our\ quickstep\-ticket\ benefits|your\ quickstep\-ticket\ benefit|your\ quickstep\-ticket\ benefits|a\ quickstep\-ticket\ benefits|the\ quickstep\-ticket\ benefit|monthly\ quickstep\-ticket\ benefit|monthly\ quickstep\-ticket\ benefits|annual\ quickstep\-ticket\ benefit|annual\ quickstep\-ticket\ benefits|generous\ quickstep\-ticket\ benefit|generous\ quickstep\-ticket\ benefits|paid\ quickstep\-ticket\ benefit|paid\ quickstep\-ticket\ benefits|quickstep\-ticket\ benefits\ for\ employees|quickstep\-ticket\ benefits\ for\ all\ staff|quickstep\-ticket\ benefits\ for\ all\ employees|quickstep\-ticket\ benefits\ for\ team|quickstep\-ticket\ benefit\ for\ volunteers|quickstep\-ticket\ benefits\ for\ volunteers|quickstep\-ticket\ benefit\ for\ workers|quickstep\-ticket\ benefits\ for\ workers|quickstep\-ticket\ benefit\ for\ everyone|quickstep\-ticket\ benefits\ for\ everyone|quickstep\-ticket\ benefit\ for\ team\ members|quickstep\-ticket\ benefits\ for\ team\ members|quickstep\-ticket\ benefit\ for\ colleagues|quickstep\-ticket\ benefits\ for\ colleagues|quickstep\-ticket\ benefit\ for\ contractors|quickstep\-ticket\ benefits\ for\ contractors|quickstep\-ticket\ benefit\ for\ interns|quickstep\-ticket\ benefits\ for\ interns|quickstep\-ticket\ benefit\ package|quickstep\-ticket\ benefits\ package|quickstep\-ticket\ benefit\ scheme|quickstep\-ticket\ benefits\ scheme|quickstep\-ticket\ benefit\ policy|quickstep\-ticket\ benefits\ policy|quickstep\-ticket\ benefit\ perk|quickstep\-ticket\ benefits\ perk|quickstep\-ticket\ benefit\ options|quickstep\-ticket\ benefits\ options|quickstep\ ticket\ benefit\ \$3500|quickstep\ ticket\ benefits\ \$3500|quickstep\ ticket\ benefit\ worth\ \$3500|quickstep\ ticket\ benefits\ worth\ \$3500|quickstep\ ticket\ benefit\ up\ to\ \$3500|quickstep\ ticket\ benefits\ up\ to\ \$3500|quickstep\ ticket\ benefit\ \$625|quickstep\ ticket\ benefits\ \$625|quickstep\ ticket\ benefit\ \$675|quickstep\ ticket\ benefits\ \$675|quickstep\ ticket\ benefit\ for\ stepparents|quickstep\ ticket\ benefits\ for\ stepparents|quickstep\ ticket\ benefit\ for\ stepmothers|quickstep\ ticket\ benefits\ for\ stepmothers|quickstep\ ticket\ benefit\ for\ stepfathers|quickstep\ ticket\ benefits\ for\ stepfathers|quickstep\ ticket\ benefit\ for\ godparents|quickstep\ ticket\ benefits\ for\ godparents|quickstep\ ticket\ benefit\ for\ godmothers|quickstep\ ticket\ benefits\ for\ godmothers|quickstep\ ticket\ benefit\ for\ godfathers|quickstep\ ticket\ benefits\ for\ godfathers|quickstep\ ticket\ benefit\ for\ boyfriends|quickstep\ ticket\ benefits\ for\ boyfriends|quickstep\ ticket\ benefit\ for\ girlfriends|quickstep\ ticket\ benefits\ for\ girlfriends|quickstep\ ticket\ benefit\ marketplace|quickstep\ ticket\ benefits\ marketplace|quickstep\ ticket\ benefit\ store|quickstep\ ticket\ benefits\ store|quickstep\ ticket\ benefit\ shop|quickstep\ ticket\ benefits\ shop|quickstep\ ticket\ benefit\ catalog|quickstep\ ticket\ benefits\ catalog|quickstep\ ticket\ benefit\ catalogue|quickstep\ ticket\ benefits\ catalogue|quickstep\ ticket\ benefit\ directory|quickstep\ ticket\ benefits\ directory|quickstep\ ticket\ benefit\ guide|quickstep\ ticket\ benefits\ guide|quickstep\ ticket\ benefit\ handbook|quickstep\ ticket\ benefits\ handbook|quickstep\ ticket\ benefit\ every\ other\ month|quickstep\ ticket\ benefits\ every\ other\ month|quickstep\ ticket\ benefit\ every\ other\ year|quickstep\ ticket\ benefits\ every\ other\ year|quickstep\ ticket\ benefit\ every\ other\ week|quickstep\ ticket\ benefits\ every\ other\ week|quickstep\ ticket\ benefit\ twice\ weekly|quickstep\ ticket\ benefits\ twice\ weekly|quickstep\ ticket\ benefit\ twice\ monthly|quickstep\ ticket\ benefits\ twice\ monthly|quickstep\ ticket\ benefit\ twice\ yearly|quickstep\ ticket\ benefits\ twice\ yearly|quickstep\ ticket\ benefit\ once\ weekly|quickstep\ ticket\ benefits\ once\ weekly|quickstep\ ticket\ benefits\.\.\.|"quickstep\ ticket\ benefit"|"quickstep\ ticket\ benefits"|'quickstep\ ticket\ benefit'|'quickstep\ ticket\ benefits'|“quickstep\ ticket\ benefit”|“quickstep\ ticket\ benefits”|‘quickstep\ ticket\ benefit’|‘quickstep\ ticket\ benefits’|\[quickstep\ ticket\ benefit\]|\[quickstep\ ticket\ benefits\]|\{quickstep\ ticket\ benefit\}|\{quickstep\ ticket\ benefits\}|«quickstep\ ticket\ benefit»|«quickstep\ ticket\ benefits»|\(quickstep\ ticket\ benefit|\(quickstep\ ticket\ benefits|\[quickstep\ ticket\ benefit|\[quickstep\ ticket\ benefits|quickstep​\ ticket\ benefit|quickstep​\ ticket\ benefits|quickstep\ ticket\ bene​fit|quickstep\ ticket\ bene​fits|quickstep‌\ ticket\ benefit|quickstep‌\ ticket\ benefits|quickstep\ ticket\ bene‌fit|quickstep\ ticket\ bene‌fits|quickstep‍\ ticket\ benefit|quickstep‍\ ticket\ benefits|quickstep\ ticket\ bene‍fit|quickstep\ ticket\ bene‍fits|quickstep­\ ticket\ benefit|quickstep­\ ticket\ benefits|quickstep\ ticket\ bene­fit|quickstep\ ticket\ bene­fits|quickstep⁠\ ticket\ benefit|quickstep⁠\ ticket\ benefits|quickstep\ ticket\ bene⁠fit|quickstep\ ticket\ bene⁠fits|quickstep﻿\ ticket\ benefit|quickstep﻿\ ticket\ benefits|quickstep\ ticket\ bene﻿fit|quickstep\ ticket\ bene﻿fits|quickstep\ ticket\ benefit\ \&\ perks|quickstep\ ticket\ benefits\ \&\ perks|quickstep\ ticket\ benefit\ \+\ perks|quickstep\ ticket\ benefits\ \+\ perks|quickstep\ ticket\ benefit\ \&\ benefits|quickstep\ ticket\ benefits\ \&\ benefits|quickstep\ ticket\ benefit\ \+\ benefits|quickstep\ ticket\ benefits\ \+\ benefits|quickstep\ ticket\ benefit\ \&\ extras|quickstep\ ticket\ benefits\ \&\ extras|quickstep\ ticket\ benefit\ \+\ extras|quickstep\ ticket\ benefits\ \+\ extras|plus\ quickstep\ ticket\ benefit|plus\ quickstep\ ticket\ benefits|plus\ quickstep\ ticket\ benefit\ program|plus\ quickstep\ ticket\ benefits\ program|also\ quickstep\ ticket\ benefit|also\ quickstep\ ticket\ benefits|also\ quickstep\ ticket\ benefit\ program|also\ quickstep\ ticket\ benefits\ program|our\ quickstep\ ticket\ benefit\ scheme|our\ quickstep\ ticket\ benefits\ scheme|our\ quickstep\ ticket\ benefit\ perk|our\ quickstep\ ticket\ benefits\ perk|your\ quickstep\ ticket\ benefits\ program|your\ quickstep\ ticket\ benefits\ plan|your\ quickstep\ ticket\ benefit\ package|your\ quickstep\ ticket\ benefits\ package|your\ quickstep\ ticket\ benefit\ scheme|your\ quickstep\ ticket\ benefits\ scheme|your\ quickstep\ ticket\ benefit\ perk|your\ quickstep\ ticket\ benefits\ perk|the\ quickstep\ ticket\ benefits\ program|the\ quickstep\ ticket\ benefits\ scheme|the\ quickstep\ ticket\ benefits\ perk|a\ quickstep\ ticket\ benefits\ scheme|a\ quickstep\ ticket\ benefits\ perk|free\ quickstep\ ticket\ benefit\ package|free\ quickstep\ ticket\ benefits\ package|free\ quickstep\ ticket\ benefit\ scheme|free\ quickstep\ ticket\ benefits\ scheme|free\ quickstep\ ticket\ benefit\ perk|free\ quickstep\ ticket\ benefits\ perk|staff\ quickstep\ ticket\ benefits\ program|staff\ quickstep\ ticket\ benefit\ plan|staff\ quickstep\ ticket\ benefits\ plan|staff\ quickstep\ ticket\ benefit\ package|staff\ quickstep\ ticket\ benefits\ package|staff\ quickstep\ ticket\ benefit\ scheme|staff\ quickstep\ ticket\ benefits\ scheme|staff\ quickstep\ ticket\ benefit\ perk|staff\ quickstep\ ticket\ benefits\ perk|employee\ quickstep\ ticket\ benefits\ plan|employee\ quickstep\ ticket\ benefit\ package|employee\ quickstep\ ticket\ benefits\ package|employee\ quickstep\ ticket\ benefit\ scheme|employee\ quickstep\ ticket\ benefits\ scheme|employee\ quickstep\ ticket\ benefit\ perk|employee\ quickstep\ ticket\ benefits\ perk|monthly\ quickstep\ ticket\ benefit\ scheme|monthly\ quickstep\ ticket\ benefits\ scheme|monthly\ quickstep\ ticket\ benefit\ perk|monthly\ quickstep\ ticket\ benefits\ perk|annual\ quickstep\ ticket\ benefits\ program|annual\ quickstep\ ticket\ benefits\ plan|annual\ quickstep\ ticket\ benefits\ package|annual\ quickstep\ ticket\ benefit\ scheme|annual\ quickstep\ ticket\ benefits\ scheme|annual\ quickstep\ ticket\ benefit\ perk|annual\ quickstep\ ticket\ benefits\ perk|generous\ quickstep\ ticket\ benefits\ plan|generous\ quickstep\ ticket\ benefits\ package|generous\ quickstep\ ticket\ benefit\ scheme|generous\ quickstep\ ticket\ benefits\ scheme|generous\ quickstep\ ticket\ benefit\ perk|generous\ quickstep\ ticket\ benefits\ perk|paid\ quickstep\ ticket\ benefit\ program|paid\ quickstep\ ticket\ benefits\ program|paid\ quickstep\ ticket\ benefit\ plan|paid\ quickstep\ ticket\ benefits\ plan|paid\ quickstep\ ticket\ benefit\ package|paid\ quickstep\ ticket\ benefits\ package|paid\ quickstep\ ticket\ benefit\ scheme|paid\ quickstep\ ticket\ benefits\ scheme|paid\ quickstep\ ticket\ benefit\ perk|paid\ quickstep\ ticket\ benefits\ perk|includes\ quickstep\ ticket\ benefit\ program|includes\ quickstep\ ticket\ benefits\ program|includes\ quickstep\ ticket\ benefit\ plan|includes\ quickstep\ ticket\ benefits\ plan|includes\ quickstep\ ticket\ benefit\ package|includes\ quickstep\ ticket\ benefits\ package|includes\ quickstep\ ticket\ benefit\ scheme|includes\ quickstep\ ticket\ benefits\ scheme|includes\ quickstep\ ticket\ benefit\ perk|includes\ quickstep\ ticket\ benefits\ perk|with\ quickstep\ ticket\ benefit\ program|with\ quickstep\ ticket\ benefits\ program|with\ quickstep\ ticket\ benefit\ plan|with\ quickstep\ ticket\ benefits\ plan|with\ quickstep\ ticket\ benefit\ package|with\ quickstep\ ticket\ benefits\ package|with\ quickstep\ ticket\ benefit\ scheme|with\ quickstep\ ticket\ benefits\ scheme|with\ quickstep\ ticket\ benefit\ perk|with\ quickstep\ ticket\ benefits\ perk|quickstep\ ticket\ benefit\ for\ fiances|quickstep\ ticket\ benefits\ for\ fiances|quickstep\ ticket\ benefit\ for\ fiancees|quickstep\ ticket\ benefits\ for\ fiancees|quickstep\ ticket\ benefit\ for\ roommates|quickstep\ ticket\ benefits\ for\ roommates|quickstep\ ticket\ benefit\ for\ housemates|quickstep\ ticket\ benefits\ for\ housemates|quickstep\ ticket\ benefit\ for\ neighbors|quickstep\ ticket\ benefits\ for\ neighbors|quickstep\ ticket\ benefit\ for\ neighbours|quickstep\ ticket\ benefits\ for\ neighbours|quickstep\ ticket\ benefit\ for\ guests|quickstep\ ticket\ benefits\ for\ guests|quickstep\ ticket\ benefit\ for\ visitors|quickstep\ ticket\ benefits\ for\ visitors|quickstep\ ticket\ benefit\ lounge|quickstep\ ticket\ benefits\ lounge|quickstep\ ticket\ benefit\ room|quickstep\ ticket\ benefits\ room|quickstep\ ticket\ benefit\ space|quickstep\ ticket\ benefits\ space|quickstep\ ticket\ benefit\ area|quickstep\ ticket\ benefits\ area|quickstep\ ticket\ benefit\ zone|quickstep\ ticket\ benefits\ zone|quickstep\ ticket\ benefit\ corner|quickstep\ ticket\ benefits\ corner|quickstep\ ticket\ benefit\ hub|quickstep\ ticket\ benefits\ hub|quickstep\ ticket\ benefit\ club|quickstep\ ticket\ benefits\ club|quickstep\ ticket\ benefit\ \$4000|quickstep\ ticket\ benefits\ \$4000|quickstep\ ticket\ benefit\ worth\ \$4000|quickstep\ ticket\ benefits\ worth\ \$4000|quickstep\ ticket\ benefit\ up\ to\ \$4000|quickstep\ ticket\ benefits\ up\ to\ \$4000|quickstep\ ticket\ benefit\ \$725|quickstep\ ticket\ benefits\ \$725|quickstep\ ticket\ benefit\ \$775|quickstep\ ticket\ benefits\ \$775|quickstep\ ticket\ benefit\ every\ fortnight|quickstep\ ticket\ benefits\ every\ fortnight|quickstep\ ticket\ benefit\ fortnightly|quickstep\ ticket\ benefits\ fortnightly|quickstep\ ticket\ benefit\ biweekly|quickstep\ ticket\ benefits\ biweekly|quickstep\ ticket\ benefit\ every\ two\ weeks|quickstep\ ticket\ benefits\ every\ two\ weeks|quickstep\ ticket\ benefit\ every\ two\ months|quickstep\ ticket\ benefits\ every\ two\ months|quickstep\ ticket\ benefit\~|quickstep\ ticket\ benefits\~|quickstep\ ticket\ benefit\*|quickstep\ ticket\ benefits\*|quickstep\ ticket\ benefit\ for\ landlords|quickstep\ ticket\ benefits\ for\ landlords|quickstep\ ticket\ benefit\ for\ landladies|quickstep\ ticket\ benefits\ for\ landladies|quickstep\ ticket\ benefit\ for\ tenants|quickstep\ ticket\ benefits\ for\ tenants|quickstep\ ticket\ benefit\ for\ renters|quickstep\ ticket\ benefits\ for\ renters|quickstep\ ticket\ benefit\ for\ homeowners|quickstep\ ticket\ benefits\ for\ homeowners|quickstep\ ticket\ benefit\ for\ residents|quickstep\ ticket\ benefits\ for\ residents|quickstep\ ticket\ benefit\ for\ occupants|quickstep\ ticket\ benefits\ for\ occupants|quickstep\ ticket\ benefit\ for\ dwellers|quickstep\ ticket\ benefits\ for\ dwellers|quickstep\ ticket\ benefit\ for\ lodgers|quickstep\ ticket\ benefits\ for\ lodgers|quickstep\ ticket\ benefit\ for\ boarders|quickstep\ ticket\ benefits\ for\ boarders|quickstep\ ticket\ benefit\ arena|quickstep\ ticket\ benefits\ arena|quickstep\ ticket\ benefit\ stadium|quickstep\ ticket\ benefits\ stadium|quickstep\ ticket\ benefit\ venue|quickstep\ ticket\ benefits\ venue|quickstep\ ticket\ benefit\ campus|quickstep\ ticket\ benefits\ campus|quickstep\ ticket\ benefit\ facility|quickstep\ ticket\ benefits\ facility|quickstep\ ticket\ benefit\ complex|quickstep\ ticket\ benefits\ complex|quickstep\ ticket\ benefit\ pavilion|quickstep\ ticket\ benefits\ pavilion|quickstep\ ticket\ benefit\ terrace|quickstep\ ticket\ benefits\ terrace|quickstep\ ticket\ benefit\ balcony|quickstep\ ticket\ benefits\ balcony|quickstep\ ticket\ benefit\ deck|quickstep\ ticket\ benefits\ deck|quickstep\ ticket\ benefit\ patio|quickstep\ ticket\ benefits\ patio|quickstep\ ticket\ benefit\ \$4500|quickstep\ ticket\ benefits\ \$4500|quickstep\ ticket\ benefit\ worth\ \$4500|quickstep\ ticket\ benefits\ worth\ \$4500|quickstep\ ticket\ benefit\ up\ to\ \$4500|quickstep\ ticket\ benefits\ up\ to\ \$4500|quickstep\ ticket\ benefit\ \$825|quickstep\ ticket\ benefits\ \$825|quickstep\ ticket\ benefit\ \$875|quickstep\ ticket\ benefits\ \$875|quickstep\ ticket\ benefit\ each\ quarter|quickstep\ ticket\ benefits\ each\ quarter|quickstep\ ticket\ benefit\ per\ quarter|quickstep\ ticket\ benefits\ per\ quarter|quickstep\ ticket\ benefit\ every\ semester|quickstep\ ticket\ benefits\ every\ semester|quickstep\ ticket\ benefit\ each\ semester|quickstep\ ticket\ benefits\ each\ semester|quickstep\ ticket\ benefit\ per\ semester|quickstep\ ticket\ benefits\ per\ semester|quickstep\ ticket\ benefit\ every\ trimester|quickstep\ ticket\ benefits\ every\ trimester|quickstep\ ticket\ benefit\^|quickstep\ ticket\ benefits\^|quickstep\ ticket\ benefit\#|quickstep\ ticket\ benefits\#|quickstep\ ticket\ benefit@|quickstep\ ticket\ benefits@|•quickstep\ ticket\ benefit|•quickstep\ ticket\ benefits|\*\ quickstep\ ticket\ benefit|\*\ quickstep\ ticket\ benefits|>\ quickstep\ ticket\ benefit|>\ quickstep\ ticket\ benefits|—\ quickstep\ ticket\ benefit|—\ quickstep\ ticket\ benefits|–\ quickstep\ ticket\ benefit|–\ quickstep\ ticket\ benefits|enjoy\ quickstep\ ticket\ benefit|enjoy\ quickstep\ ticket\ benefits|enjoy\ quickstep\ ticket\ benefit\ program|enjoy\ quickstep\ ticket\ benefits\ program|get\ quickstep\ ticket\ benefit|get\ quickstep\ ticket\ benefits|get\ quickstep\ ticket\ benefit\ program|get\ quickstep\ ticket\ benefits\ program|receive\ quickstep\ ticket\ benefit|receive\ quickstep\ ticket\ benefits|receive\ quickstep\ ticket\ benefit\ program|receive\ quickstep\ ticket\ benefits\ program|offering\ quickstep\ ticket\ benefit|offering\ quickstep\ ticket\ benefits|offering\ quickstep\ ticket\ benefit\ program|offering\ quickstep\ ticket\ benefits\ program|providing\ quickstep\ ticket\ benefit|providing\ quickstep\ ticket\ benefits|providing\ quickstep\ ticket\ benefit\ program|providing\ quickstep\ ticket\ benefits\ program|featuring\ quickstep\ ticket\ benefit|featuring\ quickstep\ ticket\ benefits|featuring\ quickstep\ ticket\ benefit\ program|featuring\ quickstep\ ticket\ benefits\ program|quickstep\ ticket\ benefit\ \&\ rewards|quickstep\ ticket\ benefits\ \&\ rewards|quickstep\ ticket\ benefit\ \+\ rewards|quickstep\ ticket\ benefits\ \+\ rewards|quickstep\ ticket\ benefit\ \&\ savings|quickstep\ ticket\ benefits\ \&\ savings|quickstep\ ticket\ benefit\ \+\ savings|quickstep\ ticket\ benefits\ \+\ savings|quickstep\ ticket\ benefit\ \&\ discounts|quickstep\ ticket\ benefits\ \&\ discounts|quickstep\ ticket\ benefit\ \+\ discounts|quickstep\ ticket\ benefits\ \+\ discounts|‹quickstep\ ticket\ benefit›|‹quickstep\ ticket\ benefits›|„quickstep\ ticket\ benefit“|„quickstep\ ticket\ benefits“|〈quickstep\ ticket\ benefit〉|〈quickstep\ ticket\ benefits〉|​quickstep\ ticket\ benefit|​quickstep\ ticket\ benefits|quickstep\ ticket\ benefit​|quickstep\ ticket\ benefits​|⁠quickstep\ ticket\ benefit|⁠quickstep\ ticket\ benefits|quickstep\ ticket\ benefit⁠|quickstep\ ticket\ benefits⁠|﻿quickstep\ ticket\ benefit|﻿quickstep\ ticket\ benefits|quickstep\ ticket\ benefit﻿|quickstep\ ticket\ benefits﻿|great\ quickstep\ ticket\ benefit|great\ quickstep\ ticket\ benefits|great\ quickstep\ ticket\ benefit\ program|discounted\ quickstep\ ticket\ benefit|discounted\ quickstep\ ticket\ benefits|discounted\ quickstep\ ticket\ benefit\ program|employer\-paid\ quickstep\ ticket\ benefit|employer\-paid\ quickstep\ ticket\ benefits|employer\-paid\ quickstep\ ticket\ benefit\ program|company\-paid\ quickstep\ ticket\ benefit|company\-paid\ quickstep\ ticket\ benefits|company\-paid\ quickstep\ ticket\ benefit\ program|exclusive\ quickstep\ ticket\ benefit|exclusive\ quickstep\ ticket\ benefits|exclusive\ quickstep\ ticket\ benefit\ program|premium\ quickstep\ ticket\ benefit|premium\ quickstep\ ticket\ benefits|premium\ quickstep\ ticket\ benefit\ program|quickstep\ ticket\ benefit\ after\ probation|quickstep\ ticket\ benefits\ after\ probation|quickstep\ ticket\ benefit\ for\ part\-time\ employees|quickstep\ ticket\ benefits\ for\ part\-time\ employees|quickstep\ ticket\ benefit\ for\ full\-time\ employees|quickstep\ ticket\ benefits\ for\ full\-time\ employees|quickstep\ ticket\ benefit\?\?|quickstep\ ticket\ benefits\?\?|quickstep\ ticket\ benefits!\?|quickstep\ ticket\ benefit\ for\ customers|quickstep\ ticket\ benefits\ for\ customers|quickstep\ ticket\ benefit\ for\ clients|quickstep\ ticket\ benefits\ for\ clients|quickstep\ ticket\ benefits\ for\ members|quickstep\ ticket\ benefit\ for\ subscribers|quickstep\ ticket\ benefits\ for\ subscribers|quickstep\ ticket\ benefit\ for\ patrons|quickstep\ ticket\ benefits\ for\ patrons|quickstep\ ticket\ benefit\ for\ shoppers|quickstep\ ticket\ benefits\ for\ shoppers|quickstep\ ticket\ benefit\ for\ buyers|quickstep\ ticket\ benefits\ for\ buyers|quickstep\ ticket\ benefit\ for\ users|quickstep\ ticket\ benefits\ for\ users|quickstep\ ticket\ benefit\ studio|quickstep\ ticket\ benefits\ studio|quickstep\ ticket\ benefit\ gymnasium|quickstep\ ticket\ benefits\ gymnasium|quickstep\ ticket\ benefit\ courtyard|quickstep\ ticket\ benefits\ courtyard|quickstep\ ticket\ benefit\ garden|quickstep\ ticket\ benefits\ garden|quickstep\ ticket\ benefit\ rooftop|quickstep\ ticket\ benefits\ rooftop|quickstep\ ticket\ benefit\ clubhouse|quickstep\ ticket\ benefits\ clubhouse|quickstep\ ticket\ benefit\ lodge|quickstep\ ticket\ benefits\ lodge|quickstep\ ticket\ benefit\ resort|quickstep\ ticket\ benefits\ resort|quickstep\ ticket\ benefit\ \$5000|quickstep\ ticket\ benefits\ \$5000|quickstep\ ticket\ benefit\ worth\ \$5000|quickstep\ ticket\ benefits\ worth\ \$5000|quickstep\ ticket\ benefit\ up\ to\ \$5000|quickstep\ ticket\ benefits\ up\ to\ \$5000|quickstep\ ticket\ benefit\ \$925|quickstep\ ticket\ benefits\ \$925|quickstep\ ticket\ benefit\ \$975|quickstep\ ticket\ benefits\ \$975|quickstep\ ticket\ benefit\ per\ annum|quickstep\ ticket\ benefits\ per\ annum|quickstep\ ticket\ benefit\ each\ trimester|quickstep\ ticket\ benefits\ each\ trimester|quickstep\ ticket\ benefit\ per\ trimester|quickstep\ ticket\ benefits\ per\ trimester|quickstep\ ticket\ benefit\ every\ academic\ year|quickstep\ ticket\ benefits\ every\ academic\ year|quickstep\ ticket\ benefit\ each\ academic\ year|quickstep\ ticket\ benefits\ each\ academic\ year|claim\ quickstep\ ticket\ benefit|claim\ quickstep\ ticket\ benefits|redeem\ quickstep\ ticket\ benefit|redeem\ quickstep\ ticket\ benefits|unlock\ quickstep\ ticket\ benefit|unlock\ quickstep\ ticket\ benefits|access\ quickstep\ ticket\ benefit|access\ quickstep\ ticket\ benefits|explore\ quickstep\ ticket\ benefit|explore\ quickstep\ ticket\ benefits|discover\ quickstep\ ticket\ benefit|discover\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ \&\ bonuses|quickstep\ ticket\ benefits\ \&\ bonuses|quickstep\ ticket\ benefit\ \+\ bonuses|quickstep\ ticket\ benefits\ \+\ bonuses|quickstep\ ticket\ benefit\ \&\ offers|quickstep\ ticket\ benefits\ \&\ offers|quickstep\ ticket\ benefit\ \+\ offers|quickstep\ ticket\ benefits\ \+\ offers|quickstep\ ticket\ benefit\ \&\ deals|quickstep\ ticket\ benefits\ \&\ deals|quickstep\ ticket\ benefit\ \+\ deals|quickstep\ ticket\ benefits\ \+\ deals|《quickstep\ ticket\ benefit》|《quickstep\ ticket\ benefits》|「quickstep\ ticket\ benefit」|「quickstep\ ticket\ benefits」|【quickstep\ ticket\ benefit】|【quickstep\ ticket\ benefits】|quickstep\ ticket\ benefit%|quickstep\ ticket\ benefits%|amazing\ quickstep\ ticket\ benefit|amazing\ quickstep\ ticket\ benefits|amazing\ quickstep\ ticket\ benefit\ program|wonderful\ quickstep\ ticket\ benefit|wonderful\ quickstep\ ticket\ benefits|wonderful\ quickstep\ ticket\ benefit\ program|outstanding\ quickstep\ ticket\ benefit|outstanding\ quickstep\ ticket\ benefits|outstanding\ quickstep\ ticket\ benefit\ program|exceptional\ quickstep\ ticket\ benefit|exceptional\ quickstep\ ticket\ benefits|exceptional\ quickstep\ ticket\ benefit\ program|special\ quickstep\ ticket\ benefit|special\ quickstep\ ticket\ benefits|special\ quickstep\ ticket\ benefit\ program|unique\ quickstep\ ticket\ benefit|unique\ quickstep\ ticket\ benefits|unique\ quickstep\ ticket\ benefit\ program|\$200\ quickstep\ ticket\ benefit|\$200\ quickstep\ ticket\ benefits|\$500\ quickstep\ ticket\ benefit|\$500\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ up\ to\ \$500|quickstep\ ticket\ benefits\ up\ to\ \$500|quickstep\ ticket\ benefit\ on\ fridays|quickstep\ ticket\ benefits\ on\ fridays|quickstep\ ticket\ benefit\ on\ weekends|quickstep\ ticket\ benefits\ on\ weekends|quickstep\ ticket\ benefit\ every\ friday|quickstep\ ticket\ benefit\ each\ friday|quickstep\ ticket\ benefit\ for\ athletes|quickstep\ ticket\ benefits\ for\ athletes|quickstep\ ticket\ benefit\ for\ players|quickstep\ ticket\ benefits\ for\ players|quickstep\ ticket\ benefit\ for\ coaches|quickstep\ ticket\ benefits\ for\ coaches|quickstep\ ticket\ benefit\ for\ referees|quickstep\ ticket\ benefits\ for\ referees|quickstep\ ticket\ benefit\ for\ spectators|quickstep\ ticket\ benefits\ for\ spectators|quickstep\ ticket\ benefit\ for\ fans|quickstep\ ticket\ benefits\ for\ fans|quickstep\ ticket\ benefit\ for\ supporters|quickstep\ ticket\ benefits\ for\ supporters|quickstep\ ticket\ benefit\ field|quickstep\ ticket\ benefits\ field|quickstep\ ticket\ benefit\ court|quickstep\ ticket\ benefits\ court|quickstep\ ticket\ benefit\ pitch|quickstep\ ticket\ benefits\ pitch|quickstep\ ticket\ benefit\ rink|quickstep\ ticket\ benefits\ rink|quickstep\ ticket\ benefit\ pool|quickstep\ ticket\ benefits\ pool|quickstep\ ticket\ benefit\ track|quickstep\ ticket\ benefits\ track|quickstep\ ticket\ benefit\ trail|quickstep\ ticket\ benefits\ trail|quickstep\ ticket\ benefit\ beach|quickstep\ ticket\ benefits\ beach|quickstep\ ticket\ benefit\ \$5500|quickstep\ ticket\ benefits\ \$5500|quickstep\ ticket\ benefit\ worth\ \$5500|quickstep\ ticket\ benefits\ worth\ \$5500|quickstep\ ticket\ benefit\ up\ to\ \$5500|quickstep\ ticket\ benefits\ up\ to\ \$5500|quickstep\ ticket\ benefit\ \$1025|quickstep\ ticket\ benefits\ \$1025|quickstep\ ticket\ benefit\ \$1075|quickstep\ ticket\ benefits\ \$1075|quickstep\ ticket\ benefit\ each\ season|quickstep\ ticket\ benefits\ each\ season|quickstep\ ticket\ benefit\ per\ season|quickstep\ ticket\ benefits\ per\ season|quickstep\ ticket\ benefit\ every\ term|quickstep\ ticket\ benefits\ every\ term|quickstep\ ticket\ benefit\ each\ term|quickstep\ ticket\ benefits\ each\ term|quickstep\ ticket\ benefit\ per\ term|quickstep\ ticket\ benefits\ per\ term|join\ quickstep\ ticket\ benefit|join\ quickstep\ ticket\ benefits|try\ quickstep\ ticket\ benefit|try\ quickstep\ ticket\ benefits|book\ quickstep\ ticket\ benefit|book\ quickstep\ ticket\ benefits|reserve\ quickstep\ ticket\ benefit|reserve\ quickstep\ ticket\ benefits|schedule\ quickstep\ ticket\ benefit|schedule\ quickstep\ ticket\ benefits|attend\ quickstep\ ticket\ benefit|attend\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ \&\ prizes|quickstep\ ticket\ benefits\ \&\ prizes|quickstep\ ticket\ benefit\ \+\ prizes|quickstep\ ticket\ benefits\ \+\ prizes|quickstep\ ticket\ benefit\ \&\ gifts|quickstep\ ticket\ benefits\ \&\ gifts|quickstep\ ticket\ benefit\ \+\ gifts|quickstep\ ticket\ benefits\ \+\ gifts|quickstep\ ticket\ benefit\ \&\ treats|quickstep\ ticket\ benefits\ \&\ treats|quickstep\ ticket\ benefit\ \+\ treats|quickstep\ ticket\ benefits\ \+\ treats|〔quickstep\ ticket\ benefit〕|〔quickstep\ ticket\ benefits〕|『quickstep\ ticket\ benefit』|『quickstep\ ticket\ benefits』|quickstep\ ticket\ benefit_|quickstep\ ticket\ benefits_|quickstep\ ticket\ benefit>|quickstep\ ticket\ benefits>|our\ weekly\ quickstep\ ticket\ benefit|our\ weekly\ quickstep\ ticket\ benefits|our\ monthly\ quickstep\ ticket\ benefit|our\ monthly\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefits\ of\ \$75|weekly\ quickstep\ ticket\ benefits\ package|quickstep\ ticket\ benefit\ for\ casual\ staff|quickstep\ ticket\ benefits\ for\ casual\ staff|quickstep\ ticket\ benefit\ for\ agency\ staff|quickstep\ ticket\ benefits\ for\ agency\ staff|quickstep\ ticket\ benefit\ for\ associates|quickstep\ ticket\ benefits\ for\ associates|quickstep\ ticket\ benefit\ for\ consultants|quickstep\ ticket\ benefits\ for\ consultants|quickstep\ ticket\ benefit\ for\ bar\ staff|quickstep\ ticket\ benefits\ for\ bar\ staff|quickstep\ ticket\ benefit\ for\ leadership|quickstep\ ticket\ benefits\ for\ leadership|quickstep\ ticket\ benefit\ for\ supervisors|quickstep\ ticket\ benefits\ for\ supervisors|quickstep\ ticket\ benefit\ of\ 200\ dollars|quickstep\ ticket\ benefits\ of\ 200\ dollars|quickstep\ ticket\ benefit\ for\ employees\ only|quickstep\ ticket\ benefits\ for\ employees\ only|quickstep\ ticket\ benefit\ up\ to\ \$50|quickstep\ ticket\ benefits\ up\ to\ \$50|quickstep\ ticket\ benefit\ \$50|quickstep\ ticket\ benefits\ \$50|quickstep\ ticket\ benefit\ \-\ free|quickstep\ ticket\ benefits\ \-\ free|quickstep\ ticket\ benefit\ starting\ now|quickstep\ ticket\ benefits\ starting\ now|unlimited\ quickstep\ ticket\ benefit|unlimited\ quickstep\ ticket\ benefits|unlimited\ quickstep\ ticket\ benefit\ program|full\ quickstep\ ticket\ benefit|full\ quickstep\ ticket\ benefits|full\ quickstep\ ticket\ benefit\ program|comprehensive\ quickstep\ ticket\ benefit|comprehensive\ quickstep\ ticket\ benefits|comprehensive\ quickstep\ ticket\ benefit\ program|onsite\ quickstep\ ticket\ benefit|onsite\ quickstep\ ticket\ benefits|onsite\ quickstep\ ticket\ benefit\ program|on\-site\ quickstep\ ticket\ benefit|on\-site\ quickstep\ ticket\ benefits|on\-site\ quickstep\ ticket\ benefit\ program|quickstep\ ticket\ benefit\ programme|quickstep\ ticket\ benefits\ programme|quickstep\ ticket\ benefit\ programmes|quickstep\ ticket\ benefit\ \(annual\)|quickstep\ ticket\ benefits\ \(annual\)|quickstep\ ticket\ benefit\ covered|quickstep\ ticket\ benefits\ covered|quickstep\ ticket\ benefit\ upon\ joining|quickstep\ ticket\ benefits\ upon\ joining|quickstep\ ticket\ benefit\ on\ joining|quickstep\ ticket\ benefit\ when\ you\ join|quickstep\ ticket\ benefit\ program:|quickstep\ ticket\ benefit\ program\?|quickstep\ ticket\ benefits\ program:|\*\*quickstep\ ticket\ benefit\ program\*\*|\*quickstep\ ticket\ benefit\ program\*|quickstep\ ticket\ benefit\ deals|quickstep\ ticket\ benefit\ offers|quickstep\ ticket\ benefits\ deals|quickstep\ ticket\ benefits\ offers|quickstep\ ticket\ benefit\ included\?|quickstep\ ticket\ benefits\ included\?|quickstep\ ticket\ benefit\ guaranteed|quickstep\ ticket\ benefits\ guaranteed|quickstep\ ticket\ benefit\ on\ us|quickstep\ ticket\ benefits\ on\ us|quickstep\ ticket\ benefit\ too|quickstep\ ticket\ benefits\ too|quickstep\ ticket\ benefit\ in\ pay|quickstep\ ticket\ benefits\ in\ pay|quickstep\ ticket\ benefit\ \(level\ 2\)|quickstep\ ticket\ benefits\ \(level\ 2\)|quickstep\ ticket\ benefit\ level\ 2|quickstep\ ticket\ benefits\ level\ 2|quickstep\ ticket\ benefit\ \(level\ 3\)|quickstep\ ticket\ benefit\ level\ 3|quickstep\ ticket\ benefit\ \(optional\)|quickstep\ ticket\ benefits\ \(optional\)|quickstep\ ticket\ benefit\ \(voluntary\)|quickstep\ ticket\ benefits\ \(voluntary\)|quickstep\ ticket\ benefit\ \(elective\)|quickstep\ ticket\ benefits\ \(elective\)|quickstep\ ticket\ benefit\ \(extra\)|quickstep\ ticket\ benefits\ \(extra\)|quickstep\ ticket\ benefit\ \(bonus\)|quickstep\ ticket\ benefits\ \(bonus\)|quickstep\ ticket\ benefit\ \(additional\)|quickstep\ ticket\ benefits\ \(additional\)|quickstep\ ticket\ benefit\ \(available\)|quickstep\ ticket\ benefits\ \(available\)|quickstep\ ticket\ benefit\ \(offered\)|quickstep\ ticket\ benefits\ \(offered\)|quickstep\ ticket\ benefit\ \(provided\)|quickstep\ ticket\ benefits\ \(provided\)|quickstep\ ticket\ benefit\ \(complimentary\)|quickstep\ ticket\ benefits\ \(complimentary\)|quickstep\ ticket\ benefit\ \(free\ of\ charge\)|quickstep\ ticket\ benefits\ \(free\ of\ charge\)|quickstep\ ticket\ benefit\ \(at\ no\ cost\)|quickstep\ ticket\ benefits\ \(at\ no\ cost\)|quickstep\ ticket\ benefit\ \(where\ applicable\)|quickstep\ ticket\ benefits\ \(where\ applicable\)|quickstep\ ticket\ benefit\ \(subject\ to\ availability\)|quickstep\ ticket\ benefits\ \(subject\ to\ availability\)|quickstep\ ticket\ benefit\ \(terms\ apply\)|quickstep\ ticket\ benefits\ \(terms\ apply\)|quickstep\ ticket\ benefit\ optional|quickstep\ ticket\ benefits\ optional|optional\ quickstep\ ticket\ benefit|optional\ quickstep\ ticket\ benefits|quickstep\ ticket\ optional\ benefit|quickstep\ ticket\ optional\ benefits|quickstep\ ticket\ benefit\ as\ an\ extra|quickstep\ ticket\ benefits\ as\ an\ extra|quickstep\ ticket\ benefit\ as\ a\ bonus|quickstep\ ticket\ benefits\ as\ a\ bonus|quickstep\ ticket\ benefit\ where\ applicable|quickstep\ ticket\ benefits\ where\ applicable|quickstep\ ticket\ benefit\ subject\ to\ availability|quickstep\ ticket\ benefits\ subject\ to\ availability|quickstep\ ticket\ benefit\ terms\ apply|quickstep\ ticket\ benefits\ terms\ apply|quickstep\ ticket\ benefit\ at\ no\ extra\ cost|quickstep\ ticket\ benefits\ at\ no\ extra\ cost|quickstep\ ticket\ benefit\ free\ of\ charge|quickstep\ ticket\ benefits\ free\ of\ charge|quickstep\ ticket\ benefit\ at\ no\ charge|quickstep\ ticket\ benefits\ at\ no\ charge|quickstep\ ticket\ benefit\ as\ part\ of\ compensation|quickstep\ ticket\ benefits\ as\ part\ of\ compensation|quickstep\ ticket\ benefit\ available\ now|quickstep\ ticket\ benefits\ available\ now|quickstep\ ticket\ benefit\ to\ employees|quickstep\ ticket\ benefits\ to\ employees|quickstep\ ticket\ benefit\ offering|quickstep\ ticket\ benefits\ offering|quickstep\ ticket\ benefit\ as\ well|quickstep\ ticket\ benefits\ as\ well|quickstep\ ticket\ benefit\ daily|quickstep\ ticket\ benefits\ daily|quickstep\ ticket\ benefit\ at\ work|quickstep\ ticket\ benefits\ at\ work|quickstep\ ticket\ benefit\ on\ site|quickstep\ ticket\ benefits\ on\ site|quickstep\ ticket\ benefit\ program\ at\ work|quickstep\ ticket\ benefit\ program\ on\ site|quickstep\ ticket\ benefit—included|quickstep\ ticket\ benefits—included|quickstep\ ticket\ benefit\ \&\ program|quickstep\ ticket\ benefits\ \&\ program|quickstep\ ticket\ benefit\ \(no\ cost\)|quickstep\ ticket\ benefits\ \(no\ cost\)|quickstep\ ticket\ benefit\ for\ the\ season|quickstep\ ticket\ benefits\ for\ the\ season|quickstep\ ticket\ benefit\ annual|quickstep\ ticket\ benefits\ annual|eligible\ for\ quickstep\ ticket\ benefit|eligible\ for\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ eligible|quickstep\ ticket\ benefits\ eligible|free\ quickstep\ ticket\ benefit\ \(optional\)|free\ quickstep\ ticket\ benefits\ \(optional\)|quickstep\ ticket\ benefit\ \(perk\)|quickstep\ ticket\ benefits\ \(perk\)|quickstep\ ticket\ benefit\ \(yearly\)|quickstep\ ticket\ benefits\ \(yearly\)|quickstep\ ticket\ benefit\ \(seasonal\)|quickstep\ ticket\ benefits\ \(seasonal\)|quickstep\ ticket\ benefit\ \(unlimited\)|quickstep\ ticket\ benefits\ \(unlimited\)|quickstep\ ticket\ benefit\ \(for\ all\)|quickstep\ ticket\ benefits\ \(for\ all\)|quickstep\ ticket\ benefit\ \(season\)|quickstep\ ticket\ benefits\ \(season\)|quickstep\ ticket\ benefit\ for\ cousin|quickstep\ ticket\ benefits\ for\ cousin|quickstep\ ticket\ benefit\ for\ son|quickstep\ ticket\ benefits\ for\ son|quickstep\ ticket\ benefit\ for\ daughter|quickstep\ ticket\ benefits\ for\ daughter|quickstep\ ticket\ benefit\ for\ brother|quickstep\ ticket\ benefits\ for\ brother|quickstep\ ticket\ benefit\ for\ sister|quickstep\ ticket\ benefits\ for\ sister|quickstep\ ticket\ benefit\ for\ husband|quickstep\ ticket\ benefits\ for\ husband|quickstep\ ticket\ benefit\ for\ wife|quickstep\ ticket\ benefits\ for\ wife|quickstep\ ticket\ benefit\ for\ niece|quickstep\ ticket\ benefits\ for\ niece|quickstep\ ticket\ benefit\ for\ nephew|quickstep\ ticket\ benefits\ for\ nephew|quickstep\ ticket\ benefit\ for\ uncle|quickstep\ ticket\ benefits\ for\ uncle|quickstep\ ticket\ benefit\ for\ aunt|quickstep\ ticket\ benefits\ for\ aunt|quickstep\ ticket\ benefit\ for\ grandchild|quickstep\ ticket\ benefits\ for\ grandchild|quickstep\ ticket\ benefit\ for\ sibling|quickstep\ ticket\ benefits\ for\ sibling|quickstep\ ticket\ benefit\ for\ parent|quickstep\ ticket\ benefits\ for\ parent|quickstep\ ticket\ benefit\ for\ mother|quickstep\ ticket\ benefits\ for\ mother|quickstep\ ticket\ benefit\ for\ father|quickstep\ ticket\ benefits\ for\ father|quickstep\ ticket\ benefit\ for\ child|quickstep\ ticket\ benefits\ for\ child|quickstep\ ticket\ benefit\ for\ spouse|quickstep\ ticket\ benefits\ for\ spouse|quickstep\ ticket\ benefit\ for\ partner|quickstep\ ticket\ benefits\ for\ partner|quickstep\ ticket\ benefit\ for\ dependent|quickstep\ ticket\ benefits\ for\ dependent|quickstep\ ticket\ benefit\ for\ retiree|quickstep\ ticket\ benefits\ for\ retiree|quickstep\ ticket\ benefit\ for\ veteran|quickstep\ ticket\ benefits\ for\ veteran|quickstep\ ticket\ benefit\ for\ senior|quickstep\ ticket\ benefits\ for\ senior|quickstep\ ticket\ benefit\ for\ grandparent|quickstep\ ticket\ benefits\ for\ grandparent|quickstep\ ticket\ benefit\ for\ toddler|quickstep\ ticket\ benefits\ for\ toddler|quickstep\ ticket\ benefit\ for\ infant|quickstep\ ticket\ benefits\ for\ infant|quickstep\ ticket\ benefit\ for\ baby|quickstep\ ticket\ benefits\ for\ baby|quickstep\ ticket\ benefit\ for\ teen|quickstep\ ticket\ benefits\ for\ teen|quickstep\ ticket\ benefit\ for\ teenager|quickstep\ ticket\ benefits\ for\ teenager|quickstep\ ticket\ benefit\ for\ adult|quickstep\ ticket\ benefits\ for\ adult|quickstep\ ticket\ benefit\ for\ woman|quickstep\ ticket\ benefits\ for\ woman|quickstep\ ticket\ benefit\ for\ man|quickstep\ ticket\ benefits\ for\ man|quickstep\ ticket\ benefit\ for\ girl|quickstep\ ticket\ benefits\ for\ girl|quickstep\ ticket\ benefit\ for\ boy|quickstep\ ticket\ benefits\ for\ boy|quickstep\ ticket\ benefit\ for\ your\ family|quickstep\ ticket\ benefits\ for\ your\ family|quickstep\ ticket\ benefit\ for\ family|quickstep\ ticket\ benefits\ for\ family|quickstep\ ticket\ benefit\ for\ your\ friends|quickstep\ ticket\ benefits\ for\ your\ friends|quickstep\ ticket\ benefit\ program\ included|quickstep\ ticket\ benefits\ program\ included|quickstep\ ticket\ benefit\ package\ included|quickstep\ ticket\ benefits\ package\ included|quickstep\ ticket\ benefit\ plan\ included|quickstep\ ticket\ benefits\ plan\ included|quickstep\ ticket\ benefit\ for\ coworkers|quickstep\ ticket\ benefits\ for\ coworkers|quickstep\ ticket\ benefit\ for\ co\-workers|quickstep\ ticket\ benefits\ for\ co\-workers|quickstep\ ticket\ benefit\ for\ coworker|quickstep\ ticket\ benefits\ for\ coworker|quickstep\ ticket\ benefit\ tomorrow|quickstep\ ticket\ benefits\ tomorrow|quickstep\ ticket\ benefit\ forever|quickstep\ ticket\ benefits\ forever|quickstep\ ticket\ benefit\ plus|quickstep\ ticket\ benefits\ plus|quickstep\ ticket\ benefit\ tonight|quickstep\ ticket\ benefits\ tonight|quickstep\ ticket\ benefit\ always|quickstep\ ticket\ benefits\ always|quickstep\ ticket\ benefit\ gym|quickstep\ ticket\ benefits\ gym|quickstep\ ticket\ benefit\ \(gym\)|quickstep\ ticket\ benefits\ \(gym\)|quickstep\ ticket\ benefit\ for\ friend|quickstep\ ticket\ benefits\ for\ friend|quickstep\ ticket\ benefit\ for\ friends|quickstep\ ticket\ benefits\ for\ friends|quickstep\ ticket\ benefit\ for\ grandma|quickstep\ ticket\ benefits\ for\ grandma|quickstep\ ticket\ benefit\ for\ grandpa|quickstep\ ticket\ benefits\ for\ grandpa|quickstep\ ticket\ benefit\ for\ roommate|quickstep\ ticket\ benefits\ for\ roommate|quickstep\ ticket\ benefit\ for\ boyfriend|quickstep\ ticket\ benefits\ for\ boyfriend|quickstep\ ticket\ benefit\ for\ girlfriend|quickstep\ ticket\ benefits\ for\ girlfriend|quickstep\ ticket\ benefit\ of\ \$650|quickstep\ ticket\ benefits\ of\ \$650|quickstep\ ticket\ benefit\ worth\ \$650|quickstep\ ticket\ benefits\ worth\ \$650|quickstep\ ticket\ benefit\ up\ to\ \$650|quickstep\ ticket\ benefits\ up\ to\ \$650|quickstep\ ticket\ benefit\ \$650|quickstep\ ticket\ benefits\ \$650|quickstep\ ticket\ benefit\ of\ \$750|quickstep\ ticket\ benefits\ of\ \$750|quickstep\ ticket\ benefit\ worth\ \$750|quickstep\ ticket\ benefits\ worth\ \$750|quickstep\ ticket\ benefit\ up\ to\ \$750|quickstep\ ticket\ benefits\ up\ to\ \$750|quickstep\ ticket\ benefit\ \$750|quickstep\ ticket\ benefits\ \$750|quickstep\ ticket\ benefit\ of\ \$850|quickstep\ ticket\ benefits\ of\ \$850|quickstep\ ticket\ benefit\ worth\ \$850|quickstep\ ticket\ benefits\ worth\ \$850|quickstep\ ticket\ benefit\ up\ to\ \$850|quickstep\ ticket\ benefits\ up\ to\ \$850|quickstep\ ticket\ benefit\ \$850|quickstep\ ticket\ benefits\ \$850|quickstep\ ticket\ benefit\ \(pool\)|quickstep\ ticket\ benefits\ \(pool\)|quickstep\ ticket\ benefit\ \(court\)|quickstep\ ticket\ benefits\ \(court\)|quickstep\ ticket\ benefit\ \(field\)|quickstep\ ticket\ benefits\ \(field\)|quickstep\ ticket\ benefit\ \(track\)|quickstep\ ticket\ benefits\ \(track\)|quickstep\ ticket\ benefit\ \(rink\)|quickstep\ ticket\ benefits\ \(rink\)|quickstep\ ticket\ benefit\ \(studio\)|quickstep\ ticket\ benefits\ \(studio\)|quickstep\ ticket\ benefit"|quickstep\ ticket\ benefits"|quickstep\ ticket\ benefit'|quickstep\ ticket\ benefits'|quickstep\ ticket\ benefit\]|quickstep\ ticket\ benefits\]|quickstep\ ticket\ benefit\}|quickstep\ ticket\ benefits\}|quickstep\ ticket\ benefit”|quickstep\ ticket\ benefits”|quickstep\ ticket\ benefit’|quickstep\ ticket\ benefits’|quickstep\ ticket\ benefit»|quickstep\ ticket\ benefits»|employer\ quickstep\ ticket\ benefit|employer\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ paid|quickstep\ ticket\ benefits\ paid|quickstep\ ticket\ benefit\ quarterly|quickstep\ ticket\ benefits\ quarterly|quickstep\ ticket\ benefit\ 2x\ a\ month|quickstep\ ticket\ benefits\ 2x\ a\ month|quickstep\ ticket\ benefit\ 2x\ per\ month|quickstep\ ticket\ benefits\ 2x\ per\ month|quickstep\ ticket\ benefit\ 2x\ monthly|quickstep\ ticket\ benefits\ 2x\ monthly|\-\ quickstep\ ticket\ benefit|\-\ quickstep\ ticket\ benefits|•\ quickstep\ ticket\ benefit|•\ quickstep\ ticket\ benefits|·\ quickstep\ ticket\ benefit|·\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ —|quickstep\ ticket\ benefits\ —|quickstep\ ticket\ benefit\ •|quickstep\ ticket\ benefits\ •|quickstep\ ticket\ benefit\ \(sauna\)|quickstep\ ticket\ benefits\ \(sauna\)|quickstep\ ticket\ benefit\ \(spa\)|quickstep\ ticket\ benefits\ \(spa\)|quickstep\ ticket\ benefit\ sauna|quickstep\ ticket\ benefits\ sauna|quickstep\ ticket\ benefit\ spa|quickstep\ ticket\ benefits\ spa|quickstep\ ticket\ benefit\ for\ pets|quickstep\ ticket\ benefits\ for\ pets|quickstep\ ticket\ benefit\ for\ pet|quickstep\ ticket\ benefits\ for\ pet|quickstep\ ticket\ benefit\ plus\ perks|quickstep\ ticket\ benefits\ plus\ perks|quickstep\ ticket\ benefit\ plus\ benefits|quickstep\ ticket\ benefits\ plus\ benefits|quickstep\ ticket\ benefit\ plus\ extras|quickstep\ ticket\ benefits\ plus\ extras|quickstep\ ticket\ benefit\ plus\ rewards|quickstep\ ticket\ benefits\ plus\ rewards|quickstep\ ticket\ benefit\ plus\ bonuses|quickstep\ ticket\ benefits\ plus\ bonuses|quickstep\ ticket\ benefit\ of\ \$450|quickstep\ ticket\ benefits\ of\ \$450|quickstep\ ticket\ benefit\ worth\ \$450|quickstep\ ticket\ benefits\ worth\ \$450|quickstep\ ticket\ benefit\ up\ to\ \$450|quickstep\ ticket\ benefits\ up\ to\ \$450|quickstep\ ticket\ benefit\ \$450|quickstep\ ticket\ benefits\ \$450|quickstep\ ticket\ benefit\ of\ \$550|quickstep\ ticket\ benefits\ of\ \$550|quickstep\ ticket\ benefit\ worth\ \$550|quickstep\ ticket\ benefits\ worth\ \$550|quickstep\ ticket\ benefit\ up\ to\ \$550|quickstep\ ticket\ benefits\ up\ to\ \$550|quickstep\ ticket\ benefit\ \$550|quickstep\ ticket\ benefits\ \$550|quickstep\ ticket\ benefit\ of\ \$350|quickstep\ ticket\ benefits\ of\ \$350|quickstep\ ticket\ benefit\ worth\ \$350|quickstep\ ticket\ benefits\ worth\ \$350|quickstep\ ticket\ benefit\ up\ to\ \$350|quickstep\ ticket\ benefits\ up\ to\ \$350|quickstep\ ticket\ benefit\ \$350|quickstep\ ticket\ benefits\ \$350|\$350\ quickstep\ ticket\ benefit|\$350\ quickstep\ ticket\ benefits|up\ to\ \$350\ quickstep\ ticket\ benefit|up\ to\ \$350\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ of\ \$1050|quickstep\ ticket\ benefits\ of\ \$1050|quickstep\ ticket\ benefit\ worth\ \$1050|quickstep\ ticket\ benefits\ worth\ \$1050|quickstep\ ticket\ benefit\ up\ to\ \$1050|quickstep\ ticket\ benefits\ up\ to\ \$1050|quickstep\ ticket\ benefit\ \$1050|quickstep\ ticket\ benefits\ \$1050|\$1050\ quickstep\ ticket\ benefit|\$1050\ quickstep\ ticket\ benefits|up\ to\ \$1050\ quickstep\ ticket\ benefit|up\ to\ \$1050\ quickstep\ ticket\ benefits|quickstep\ ticket\ benefit\ for\ dogs|quickstep\ ticket\ benefits\ for\ dogs|quickstep\ ticket\ benefit\ for\ cats|quickstep\ ticket\ benefits\ for\ cats|quickstep\ ticket\ benefit\ for\ pet\ owners|quickstep\ ticket\ benefits\ for\ pet\ owners|quickstep\ ticket\ benefit\ \(dogs\)|quickstep\ ticket\ benefits\ \(dogs\)|quickstep\ ticket\ benefit\ \(cats\)|quickstep\ ticket\ benefits\ \(cats\)|quickstep\ ticket\ benefit\ 3x\ a\ month|quickstep\ ticket\ benefits\ 3x\ a\ month|quickstep\ ticket\ benefit\ 3x\ per\ month|quickstep\ ticket\ benefits\ 3x\ per\ month|quickstep\ ticket\ benefit\ 3x\ monthly|quickstep\ ticket\ benefits\ 3x\ monthly|quickstep\ ticket\ benefit\ twice\ per\ month|quickstep\ ticket\ benefits\ twice\ per\ month|quickstep\ ticket\ benefit\ once\ per\ month|quickstep\ ticket\ benefits\ once\ per\ month|quickstep\ ticket\ benefit\ for\ teams|quickstep\ ticket\ benefits\ for\ teams|quickstep\ ticket\ benefit\ for\ the\ teams|quickstep\ ticket\ benefits\ for\ the\ teams|quickstep\ ticket\ benefit\ payment|quickstep\ ticket\ benefits\ payment|quickstep\ ticket\ benefit\ payments|quickstep\ ticket\ benefits\ payments|quickstep\ ticket\ benefit\ contribution|quickstep\ ticket\ benefits\ contribution|quickstep\ ticket\ benefit\ contributions|quickstep\ ticket\ benefits\ contributions|quickstep\ ticket\ benefit\ program\ \$400|quickstep\ ticket\ benefits\ program\ \$400|quickstep\ ticket\ benefit\ package\ \$400|quickstep\ ticket\ benefits\ package\ \$400|quickstep\ ticket\ benefit\ plan\ \$400|quickstep\ ticket\ benefits\ plan\ \$400|quickstep\ ticket\ benefit\ program\ worth\ \$400|quickstep\ ticket\ benefits\ program\ worth\ \$400|quickstep\ ticket\ benefit\ package\ worth\ \$400|quickstep\ ticket\ benefits\ package\ worth\ \$400|free\ quickstep\ ticket\ benefit\ \$400|free\ quickstep\ ticket\ benefits\ \$400|quickstep\ ticket\ benefit\ for\ staff\?|quickstep\ ticket\ benefits\ for\ staff\?|quickstep\ ticket\ benefit\ for\ employees\?|quickstep\ ticket\ benefits\ for\ employees\?|quickstep\ ticket\ benefit\ for\ staff:|quickstep\ ticket\ benefits\ for\ staff:|quickstep\ ticket\ benefit\ for\ employees:|quickstep\ ticket\ benefits\ for\ employees:|quickstep\ ticket\ benefit\ for\ team\?|quickstep\ ticket\ benefits\ for\ team\?|quickstep\ ticket\ benefit\ for\ teams\?|quickstep\ ticket\ benefits\ for\ teams\?|quickstep\ ticket\ benefits\ for\ directors|quickstep\ ticket\ benefits\ on\ joining|the\ quickstep\ ticket\ benefits\ for\ employees|quickstep\ ticket\ benefits\ package\ provided|quickstep\ ticket\ benefits\ for\ gig\ workers|quickstep\ ticket\ benefits\ worth\ \$200|quickstep\ ticket\ benefits\ program\ on\ site|quickstep\ ticket\ benefit\ \$250|quickstep\ ticket\ benefit\ for\ ferrets|quickstep\ ticket\ benefits\ for\ ferrets|quickstep\ ticket\ benefit\ administration|quickstep\ ticket\ benefits\ administration|quickstep\ ticket\ benefit\ provided\ monthly|quickstep\ ticket\ benefits\ provided\ monthly|quickstep\ ticket\ benefits\ for\ nurses|quickstep\ ticket\ benefits\ for\ drivers|quickstep\ ticket\ benefit\ for\ all\ nurses|quickstep\ ticket\ benefits\ for\ all\ nurses|quickstep\ ticket\ benefit\ of\ \$12345|quickstep\ ticket\ benefits\ of\ \$12345|quickstep\ ticket\ benefit\ worth\ \$12345|quickstep\ ticket\ benefits\ worth\ \$12345|quickstep\ ticket\ benefit\ up\ to\ \$12345|quickstep\ ticket\ benefits\ up\ to\ \$12345|quickstep\ ticket\ benefit\ \$12345|quickstep\ ticket\ benefits\ \$12345|\$12345\ quickstep\ ticket\ benefit|\$12345\ quickstep\ ticket\ benefits|up\ to\ \$12345\ quickstep\ ticket\ benefit|up\ to\ \$12345\ quickstep\ ticket\ benefits|a\ quickstep\-ticket\-benefits|a\ quickstep\-ticket\-benefit\ program|a\ quickstep\-ticket\-benefits\ program|a\ quickstep\-ticket\-benefit\ plan|a\ quickstep\-ticket\-benefits\ plan|a\ quickstep\-ticket\-benefit\ package|a\ quickstep\-ticket\-benefits\ package|the\ quickstep\-ticket\-benefit\ program|the\ quickstep\-ticket\-benefits\ program|the\ quickstep\-ticket\-benefit\ plan|the\ quickstep\-ticket\-benefits\ plan|the\ quickstep\-ticket\-benefit\ package|the\ quickstep\-ticket\-benefits\ package|complimentary\ quickstep\ ticket\ benefit\ for\ volunteers|complimentary\ quickstep\ ticket\ benefits\ for\ volunteers|complimentary\ quickstep\ ticket\ benefit\ for\ dependents|complimentary\ quickstep\ ticket\ benefits\ for\ dependents|complimentary\ quickstep\ ticket\ benefit\ for\ staff|complimentary\ quickstep\ ticket\ benefits\ for\ staff|complimentary\ quickstep\ ticket\ benefit\ for\ employees|complimentary\ quickstep\ ticket\ benefits\ for\ employees|complimentary\ quickstep\-ticket\-benefit|complimentary\ quickstep\-ticket\-benefits|yearly\ quickstep\ ticket\ benefit\ for\ volunteers|yearly\ quickstep\ ticket\ benefits\ for\ volunteers|yearly\ quickstep\ ticket\ benefit\ for\ dependents|yearly\ quickstep\ ticket\ benefits\ for\ dependents|yearly\ quickstep\ ticket\ benefit\ for\ staff|yearly\ quickstep\ ticket\ benefits\ for\ staff|yearly\ quickstep\ ticket\ benefit\ for\ employees|yearly\ quickstep\ ticket\ benefits\ for\ employees|yearly\ quickstep\-ticket\-benefit|yearly\ quickstep\-ticket\-benefits|quickstep\ ticket\ benefit\ for\ all\ volunteers|quickstep\ ticket\ benefits\ for\ all\ volunteers|quickstep\ ticket\ benefit\ for\ all\ dependents|quickstep\ ticket\ benefits\ for\ all\ dependents|quickstep\ ticket\ benefit\ program\ for\ volunteers|quickstep\ ticket\ benefits\ program\ for\ volunteers|quickstep\ ticket\ benefit\ program\ for\ dependents|quickstep\ ticket\ benefits\ program\ for\ dependents|quickstep\ ticket\ benefit\ plan\ for\ volunteers|quickstep\ ticket\ benefits\ plan\ for\ volunteers|quickstep\ ticket\ benefit\ plan\ for\ dependents|quickstep\ ticket\ benefits\ plan\ for\ dependents|the\ quickstep\ ticket\-benefit|free\ quickstep\-ticket\-benefit|free\ quickstep\-ticket\-benefits|monthly\ quickstep\-ticket\-benefit|monthly\ quickstep\-ticket\-benefits|our\ quickstep\-ticket\-benefit|our\ quickstep\-ticket\-benefits|your\ quickstep\-ticket\-benefit|your\ quickstep\-ticket\-benefits|with\ quickstep\-ticket\-benefit|with\ quickstep\-ticket\-benefits|includes\ quickstep\-ticket\-benefit|includes\ quickstep\-ticket\-benefits|includes\ a\ quickstep\-ticket\-benefit|includes\ a\ quickstep\-ticket\-benefits|includes\ the\ quickstep\-ticket\-benefit|includes\ the\ quickstep\-ticket\-benefits|with\ a\ quickstep\-ticket\-benefit|with\ a\ quickstep\-ticket\-benefits|with\ the\ quickstep\-ticket\-benefit|with\ the\ quickstep\-ticket\-benefits|free\ quickstep\ ticket\-benefit|free\ quickstep\ ticket\-benefits|monthly\ quickstep\ ticket\-benefit|monthly\ quickstep\ ticket\-benefits|our\ quickstep\ ticket\-benefit|our\ quickstep\ ticket\-benefits|quickstep\-ticket\-benefit\ program|quickstep\-ticket\-benefits\ program|free\ quickstep\-ticket\-benefit\ program|monthly\ quickstep\-ticket\-benefit\ program|quickstep\-ticket\-benefit\ plan|quickstep\-ticket\-benefits\ plan|free\ quickstep\-ticket\-benefit\ plan|monthly\ quickstep\-ticket\-benefit\ plan|quickstep\-ticket\-benefit\ package|quickstep\-ticket\-benefits\ package|free\ quickstep\-ticket\-benefit\ package|monthly\ quickstep\-ticket\-benefit\ package|\(quickstep\-ticket\-benefit\)|\(quickstep\-ticket\-benefits\)|\(quickstep\ ticket\ benefits\)|\(quickstep\-ticket\ benefit\)|\(quickstep\-ticket\ benefits\)|quickstep\-ticket\-benefit\.\.\.|quickstep\-ticket\-benefits\.\.\.|excellent\ quickstep\ ticket\ benefit|excellent\ quickstep\ ticket\ benefits|excellent\ quickstep\-ticket\-benefit|excellent\ quickstep\-ticket\-benefits|generous\ quickstep\-ticket\-benefit|generous\ quickstep\-ticket\-benefits|a\ generous\ quickstep\ ticket\ benefit|a\ generous\ quickstep\ ticket\ benefits|a\ generous\ quickstep\-ticket\-benefit|a\ generous\ quickstep\-ticket\-benefits|the\ generous\ quickstep\ ticket\ benefit|the\ generous\ quickstep\ ticket\ benefits|the\ generous\ quickstep\-ticket\-benefit|the\ generous\ quickstep\-ticket\-benefits|great\ quickstep\-ticket\-benefit|great\ quickstep\-ticket\-benefits|fantastic\ quickstep\ ticket\ benefit|fantastic\ quickstep\ ticket\ benefits|fantastic\ quickstep\-ticket\-benefit|fantastic\ quickstep\-ticket\-benefits|amazing\ quickstep\-ticket\-benefit|amazing\ quickstep\-ticket\-benefits|superb\ quickstep\ ticket\ benefit|superb\ quickstep\ ticket\ benefits|superb\ quickstep\-ticket\-benefit|superb\ quickstep\-ticket\-benefits|outstanding\ quickstep\-ticket\-benefit|outstanding\ quickstep\-ticket\-benefits|incredible\ quickstep\ ticket\ benefit|incredible\ quickstep\ ticket\ benefits|incredible\ quickstep\-ticket\-benefit|incredible\ quickstep\-ticket\-benefits|quickstep\ ticket\ benefit\ provided\ to\ staff|quickstep\ ticket\ benefits\ provided\ to\ staff|quickstep\ ticket\ benefit\ provided\ to\ employees|quickstep\ ticket\ benefits\ provided\ to\ employees|quickstep\ ticket\ benefit\ provided\ to\ all\ staff|quickstep\ ticket\ benefits\ provided\ to\ all\ staff|quickstep\ ticket\ benefit\ provided\ to\ all\ employees|quickstep\ ticket\ benefits\ provided\ to\ all\ employees|quickstep\ ticket\ benefit\ on\ offer|quickstep\ ticket\ benefits\ on\ offer|quickstep\ ticket\ benefit\ after\ 30\ days|quickstep\ ticket\ benefits\ after\ 30\ days|quickstep\ ticket\ benefit\ after\ 60\ days|quickstep\ ticket\ benefits\ after\ 60\ days|quickstep\ ticket\ benefit\ after\ 90\ days|quickstep\ ticket\ benefits\ after\ 90\ days|quickstep\ ticket\ benefit\ after\ 3\ months|quickstep\ ticket\ benefits\ after\ 3\ months|quickstep\ ticket\ benefit\ after\ six\ months|quickstep\ ticket\ benefits\ after\ six\ months|quickstep\ ticket\ benefits\ worth\ \$500|quickstep\ ticket\ benefits\ worth\ \$100|quickstep\ ticket\ benefit\ valued\ at\ \$500|quickstep\ ticket\ benefits\ valued\ at\ \$500|quickstep\ ticket\ benefit\ worth\ 500|quickstep\ ticket\ benefits\ worth\ 500|quickstep\ ticket\ benefit\ worth\ 500\ dollars|quickstep\ ticket\ benefits\ worth\ 500\ dollars|a\ quickstep\ ticket\ benefit\ on\ offer|the\ quickstep\ ticket\ benefit\ on\ offer|quickstep﻿ticket﻿benefit|quickstep﻿ticket﻿benefits|quickstep\ ticket﻿benefit|quickstep\ ticket﻿benefits|quickstep﻿ticket\ benefit|plus\ a\ quickstep\ ticket\ benefit|plus\ a\ quickstep\ ticket\ benefits|plus\ a\ quickstep\-ticket\-benefit|plus\ a\ quickstep\-ticket\-benefits|also\ a\ quickstep\ ticket\ benefit|also\ a\ quickstep\ ticket\ benefits|also\ a\ quickstep\-ticket\-benefit|also\ a\ quickstep\-ticket\-benefits|plus\ the\ quickstep\ ticket\ benefit|plus\ the\ quickstep\ ticket\ benefits|plus\ the\ quickstep\-ticket\-benefit|plus\ the\ quickstep\-ticket\-benefits|also\ the\ quickstep\ ticket\ benefit|also\ the\ quickstep\ ticket\ benefits|also\ the\ quickstep\-ticket\-benefit|also\ the\ quickstep\-ticket\-benefits|plus\ quickstep\-ticket\-benefit|plus\ quickstep\-ticket\-benefits|also\ quickstep\-ticket\-benefit|also\ quickstep\-ticket\-benefits|quickstep\ ticket\ benefit\ worth\ up\ to\ \$500|quickstep\ ticket\ benefits\ worth\ up\ to\ \$500|quickstep\ ticket\ benefit\ worth\ up\ to\ \$100|quickstep\ ticket\ benefits\ worth\ up\ to\ \$100|quickstep\ ticket\ benefit\ worth\ up\ to\ \$250|quickstep\ ticket\ benefits\ worth\ up\ to\ \$250|quickstep\ ticket\ benefit\ worth\ up\ to\ \$1000|quickstep\ ticket\ benefits\ worth\ up\ to\ \$1000|quickstep\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|quickstep\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|quickstep\ ticket\ benefit\ on\ offer\ now|quickstep\ ticket\ benefits\ on\ offer\ now|quickstep\ ticket\ benefit\ after\ three\ months|quickstep\ ticket\ benefits\ after\ three\ months|quickstep\ ticket\ benefit\ after\ 6\ months|quickstep\ ticket\ benefits\ after\ 6\ months|quickstep\ ticket\ benefit\ after\ one\ year|quickstep\ ticket\ benefits\ after\ one\ year|quickstep\ ticket\ benefit\ after\ 1\ year|quickstep\ ticket\ benefits\ after\ 1\ year|quickstep\ ticket\ benefit\ after\ 12\ months|quickstep\ ticket\ benefits\ after\ 12\ months|quickstep\ ticket\ benefit\ from\ day\ 1|quickstep\ ticket\ benefits\ from\ day\ 1|quickstep\ ticket\ benefit\ starting\ day\ one|quickstep\ ticket\ benefits\ starting\ day\ one|quickstep\ ticket\ benefit\ after\ 90\ days\ of\ employment|quickstep\ ticket\ benefits\ after\ 90\ days\ of\ employment|quickstep\ ticket\ benefit\ provided\ to\ all\ team\ members|quickstep\ ticket\ benefits\ provided\ to\ all\ team\ members|quickstep\ ticket\ benefits\ for\ all\ team\ members|a\ quickstep\ ticket\ benefit\ worth\ \$500|the\ quickstep\ ticket\ benefit\ worth\ \$500|a\ quickstep\ ticket\ benefits\ on\ offer|the\ quickstep\ ticket\ benefits\ on\ offer|a\ quickstep\ ticket\ benefit\ on\ offer\ now|the\ quickstep\ ticket\ benefit\ on\ offer\ now|plus\ a\ quickstep\ ticket\ benefit\ program|also\ a\ quickstep\ ticket\ benefit\ program|quickstep\ ticket\ benefit\ program\ on\ offer|quickstep\ ticket\ benefits\ program\ on\ offer|quickstep\ ticket\ benefit\ perk\ on\ offer|quickstep\ ticket\ benefits\ perk\ on\ offer|quickstep\ ticket\ benefit\ etc|quickstep\ ticket\ benefits\ etc|quickstep\ ticket\ benefit\ etc\.|quickstep\ ticket\ benefits\ etc\.|quickstep\ ticket\ benefit\ provided!|quickstep\ ticket\ benefits\ provided!|quickstep\ ticket\ benefit\ as\ standard|quickstep\ ticket\ benefits\ as\ standard|quickstep\ ticket\ benefit\ included\ now|quickstep\ ticket\ benefits\ included\ now|quickstep\ ticket\ benefit\ included\ daily|quickstep\ ticket\ benefits\ included\ daily|quickstep\ ticket\ benefit\ included\ weekly|quickstep\ ticket\ benefits\ included\ weekly|quickstep\ ticket\ benefit\ included\ monthly|quickstep\ ticket\ benefits\ included\ monthly|quickstep\ ticket\ benefit\ included\ today|quickstep\ ticket\ benefits\ included\ today|quickstep\ ticket\ benefit\ provided\ now|quickstep\ ticket\ benefits\ provided\ now|quickstep\ ticket\ benefit\ provided\ daily|quickstep\ ticket\ benefits\ provided\ daily|quickstep\ ticket\ benefit\ provided\ today|quickstep\ ticket\ benefits\ provided\ today|a\ quickstep\ ticket\ benefit!|a\ quickstep\ ticket\ benefits!|the\ quickstep\ ticket\ benefit!|a\ quickstep\ ticket\ benefit\ included\ now|the\ quickstep\ ticket\ benefit\ included\ now|a\ quickstep\ ticket\ benefit\ etc|the\ quickstep\ ticket\ benefit\ etc|quickstep\-ticket\-benefit\ etc|quickstep\-ticket\-benefits\ etc|quickstep\-ticket\-benefit\ included\ now|quickstep\-ticket\-benefits\ included\ now|quickstep\ ticket\ benefit\ upon\ hire|quickstep\ ticket\ benefits\ upon\ hire|quickstep\ ticket\ benefit\ on\ hire|quickstep\ ticket\ benefits\ on\ hire|quickstep\ ticket\ benefit\ at\ hire|quickstep\ ticket\ benefits\ at\ hire|quickstep\ ticket\ benefit\ upon\ hiring|quickstep\ ticket\ benefits\ upon\ hiring|quickstep\ ticket\ benefit\ when\ hired|quickstep\ ticket\ benefits\ when\ hired|quickstep\ ticket\ benefit\ after\ hiring|quickstep\ ticket\ benefits\ after\ hiring|quickstep\ ticket\ benefit\ upon\ starting|quickstep\ ticket\ benefits\ upon\ starting|quickstep\ ticket\ benefit\ on\ starting|quickstep\ ticket\ benefits\ on\ starting|quickstep\ ticket\ benefit\ upon\ joining\ us|quickstep\ ticket\ benefits\ upon\ joining\ us|quickstep\ ticket\ benefit\ upon\ employment|quickstep\ ticket\ benefits\ upon\ employment|quickstep\ ticket\ benefit\ on\ employment|quickstep\ ticket\ benefits\ on\ employment|quickstep\ ticket\ benefit\ from\ hire|quickstep\ ticket\ benefits\ from\ hire|quickstep\ ticket\ benefit\ upon\ onboarding|quickstep\ ticket\ benefits\ upon\ onboarding|quickstep\ ticket\ benefit\ after\ onboarding|quickstep\ ticket\ benefits\ after\ onboarding|quickstep\ ticket\ benefit\ upon\ acceptance|quickstep\ ticket\ benefits\ upon\ acceptance|quickstep\ ticket\ benefit\ on\ acceptance|quickstep\ ticket\ benefits\ on\ acceptance|a\ quickstep\ ticket\ benefit\ upon\ hire|the\ quickstep\ ticket\ benefit\ upon\ hire|quickstep\-ticket\-benefit\ upon\ hire|quickstep\-ticket\-benefits\ upon\ hire|quickstep\ ticket\ benefit\ effective\ immediately|quickstep\ ticket\ benefits\ effective\ immediately|quickstep\ ticket\ benefit\ effective\ on\ hire|quickstep\ ticket\ benefits\ effective\ on\ hire|quickstep\ ticket\ benefit\ effective\ upon\ hire|quickstep\ ticket\ benefits\ effective\ upon\ hire|quickstep\ ticket\ benefit\ starting\ immediately|quickstep\ ticket\ benefits\ starting\ immediately|quickstep\ ticket\ benefit\ available\ immediately|quickstep\ ticket\ benefits\ available\ immediately|quickstep\ ticket\ benefit\ from\ the\ start|quickstep\ ticket\ benefits\ from\ the\ start|quickstep\ ticket\ benefit\ right\ away|quickstep\ ticket\ benefits\ right\ away|quickstep\ ticket\ benefit\ on\ day\ one|quickstep\ ticket\ benefits\ on\ day\ one|quickstep\ ticket\ benefit\ from\ your\ first\ day|quickstep\ ticket\ benefits\ from\ your\ first\ day|quickstep\ ticket\ benefit\ on\ your\ first\ day|quickstep\ ticket\ benefits\ on\ your\ first\ day|quickstep\ ticket\ benefit\ from\ your\ start\ date|quickstep\ ticket\ benefits\ from\ your\ start\ date|quickstep\ ticket\ benefit\ on\ your\ start\ date|quickstep\ ticket\ benefits\ on\ your\ start\ date|quickstep\ ticket\ benefit\ upon\ your\ start\ date|quickstep\ ticket\ benefits\ upon\ your\ start\ date|quickstep\ ticket\ benefit\ effective\ day\ one|quickstep\ ticket\ benefits\ effective\ day\ one|quickstep\ ticket\ benefit\ starting\ day\ 1|quickstep\ ticket\ benefits\ starting\ day\ 1|quickstep\ ticket\ benefit\ from\ the\ first\ day|quickstep\ ticket\ benefits\ from\ the\ first\ day|a\ quickstep\ ticket\ benefit\ effective\ immediately|the\ quickstep\ ticket\ benefit\ effective\ immediately|quickstep\-ticket\-benefit\ effective\ immediately|quickstep\-ticket\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
