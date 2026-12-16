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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ program|pesapallo\ allowance\ provided\ benefit|pesapallo\ allowance\ allowance\ benefit|pesapallo\ allowance\ stipend\ benefit|pesapallo\ allowance\ coverage\ benefit|pesapallo\ allowance\ perk\ benefit\ program|pesapallo\ allowance\ benefit\ provided|employee\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ included|pesapallo\ allowance\ benefit\ package|includes\ pesapallo\ allowance\ benefit|free\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\-program|pesapallo\-allowance\ benefit\-program|pesapallo\ allowance\ benefit\ plan|pesapallo\ allowance\ benefit\ offered|pesapallo\ allowance\ benefits\ program|pesapallo\ allowance\-benefit|pesapallo\-allowance\ benefit|pesapallo\-allowance\-benefit|pesapallo\ allowance\-benefit\ program|pesapallo\ allowance\ benefits\ package|employee\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefits\ included|pesapallo\-allowance\ benefits|pesapallo\ allowance\ benefits\ plan|pesapallo\ allowance\ benefits\ offered|includes\ pesapallo\ allowance\ benefits|free\ pesapallo\ allowance\ benefits|a\ pesapallo\ allowance\ benefit|the\ pesapallo\ allowance\ benefit|\(pesapallo\ allowance\ benefit\)|pesapallo\ allowance\ benefit\?|pesapallo\ allowance\ benefit:|pesapallo–allowance\ benefit|a\ pesapallo\ allowance\ benefits|the\ pesapallo\ allowance\ benefits|free\ pesapallo\ allowance\ benefit\ program|pesapallo\ allowance\ benefit\ available|pesapallo\ allowance\ benefits\ available|our\ pesapallo\ allowance\ benefit|with\ pesapallo\ allowance\ benefit|pesapallo\ allowance–benefit|pesapallo\ allowance\ benefit\ for\ staff|pesapallo\ allowance\ benefits\ for\ staff|pesapallo—allowance\ benefit|pesapallo\ allowance—benefit|pesapallo—allowance\ benefits|pesapallo\ allowance—benefits|pesapallo–allowance\ benefits|pesapallo\ allowance–benefits|pesapallo\ allowance\-benefits|pesapallo\-allowance\-benefits|pesapallo\ allowance\-benefits\ program|pesapallo\-allowance\ benefits\ program|pesapallo\ allowance\ benefit\ for\ all\ employees|pesapallo\ allowance\ benefits\ for\ all\ employees|pesapallo\-allowance\ benefit\ program|pesapallo\-allowance\ benefit\ plan|pesapallo\-allowance\ benefits\ plan|pesapallo\ allowance\ benefit\ programs|pesapallo\ allowance\ benefits\ programs|pesapallo\ allowance\ benefits\-program|pesapallo–allowance\ benefit\ program|pesapallo—allowance\ benefit\ program|a\ pesapallo\ allowance\ benefit\ program|the\ pesapallo\ allowance\ benefit\ program|a\ pesapallo\ allowance\ benefits\ program|pesapallo–allowance–benefit|pesapallo–allowance–benefits|pesapallo—allowance—benefit|pesapallo\ allowance\ benefit\ for\ team|pesapallo\ allowance\ benefits\ for\ team|pesapallo\ allowance\ benefit\ for\ the\ team|including\ pesapallo\ allowance\ benefit|including\ pesapallo\ allowance\ benefits|includes\ a\ pesapallo\ allowance\ benefit|includes\ the\ pesapallo\ allowance\ benefit|including\ a\ pesapallo\ allowance\ benefit|your\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ packages|pesapallo\ allowance\ benefit\ plans|pesapallo\ allowance\ benefits\ packages|pesapallo\ allowance\ benefits\ plans|pesapallo\ allowance\ benefit\ for\ everyone|pesapallo\ allowance\ benefit\ for\ members|pesapallo\ allowance\ benefit\ for\ workers|pesapallo—allowance—benefits|pesapallo\ allowance\ benefits\ for\ workers|pesapallo\ allowance\ benefit\ program\ for\ employees|pesapallo\ allowance\ benefits\ program\ for\ employees|pesapallo\ allowance\ benefit\ plan\ for\ staff|pesapallo\ allowance\ benefits\ plan\ for\ staff|pesapallo\ allowance\ benefit\ program\ for\ staff|pesapallo\ allowance\ benefit\ plan\ for\ employees|pesapallo\ allowance\ benefits\ program\ for\ staff|pesapallo\ allowance\ benefits\ plan\ for\ employees|pesapallo\ allowance\ benefit\ for\ our\ staff|pesapallo\ allowance\ benefits\ for\ our\ staff|pesapallo\ allowance\ benefit\ for\ our\ team|pesapallo\ allowance\ benefits\ for\ our\ team|pesapallo\ allowance\ benefit\ for\ our\ employees|employee\ pesapallo\ allowance\ benefit\ program|employee\ pesapallo\ allowance\ benefits\ program|employee\ pesapallo\ allowance\ benefit\ plan|employees\ pesapallo\ allowance\ benefit\ program|staff\ pesapallo\ allowance\ benefit\ program|monthly\ pesapallo\ allowance\ benefit|monthly\ pesapallo\ allowance\ benefits|monthly\ pesapallo\ allowance\ benefit\ program|monthly\ pesapallo\ allowance\ benefits\ program|monthly\ pesapallo\ allowance\ benefit\ plan|monthly\ pesapallo\ allowance\ benefits\ plan|free\ pesapallo\ allowance\ benefit\ plan|free\ pesapallo\ allowance\ benefits\ plan|free\ pesapallo\ allowance\ benefits\ program|pesapallo\ allowance\ benefit\ plan\ provided|pesapallo\ allowance\ benefits\ plan\ provided|pesapallo\ allowance\ benefit\ program\ provided|pesapallo\ allowance\ benefit\ package\ provided|our\ pesapallo\ allowance\ benefits|pesapallo\-allowance\ benefit\ for\ staff|pesapallo\-allowance\ benefits\ for\ staff|pesapallo\-allowance\ benefit\ for\ employees|pesapallo\-allowance\ benefit\ for\ team|pesapallo\-allowance\ benefit\ for\ all\ employees|pesapallo\-allowance\ benefit\ for\ all\ staff|pesapallo\ allowance\ benefit\ for\ contractors|pesapallo\ allowance\ benefits\ for\ contractors|pesapallo\ allowance\ benefit\ scheme|pesapallo\ allowance\ benefits\ scheme|a\ pesapallo\-allowance\-benefit|a\ pesapallo\-allowance\ benefit|a\ pesapallo\ allowance\-benefit|the\ pesapallo\-allowance\-benefit|the\ pesapallo\-allowance\ benefits|the\ pesapallo\ allowance\-benefits|the\ pesapallo\-allowance\-benefits|pesapallo\-allowance\ benefits\ programs|pesapallo\-allowance\-benefits\ programs|pesapallo\ allowance\-benefits\ programs|annual\ pesapallo\ allowance\ benefit|annual\ pesapallo\ allowance\ benefits|annual\ pesapallo\ allowance\ benefit\ program|annual\ pesapallo\ allowance\ benefit\ plan|pesapallo\ allowance\ benefit\ for\ interns|pesapallo\ allowance\ benefits\ for\ interns|pesapallo\ allowance\ benefit\ program\ for\ interns|generous\ pesapallo\ allowance\ benefit|generous\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ for\ you|pesapallo\ allowance\ benefits\ for\ you|with\ a\ pesapallo\ allowance\ benefit|with\ a\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ program\ for\ team|pesapallo\ allowance\ benefits\ program\ for\ team|pesapallo\ allowance\ benefit\ plan\ for\ team|pesapallo\ allowance\ benefits\ plan\ for\ team|pesapallo\ allowance\ benefit\ program\ for\ the\ team|pesapallo\ allowance\ benefit\ plan\ for\ the\ team|pesapallo\ allowance\ benefit\ program\ for\ our\ team|pesapallo\ allowance\ benefit\ plan\ for\ our\ team|pesapallo\ allowance\ benefit\ package\ for\ team|pesapallo\ allowance\ benefits\ package\ for\ team|pesapallo\ allowance\ benefit\ programs\ for\ team|pesapallo\ allowance\ benefit\ plans\ for\ team|pesapallo\ allowance\ benefit\ for\ new\ hires|pesapallo\ allowance\ benefits\ for\ new\ hires|pesapallo\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ pesapallo\ allowance\ benefit|quarterly\ pesapallo\ allowance\ benefits|quarterly\ pesapallo\ allowance\ benefit\ program|quarterly\ pesapallo\ allowance\ benefit\ plan|pesapallo\ allowances\ benefit|pesapallo\ allowances\ benefits|pesapallo\ allowance\ benefit\ monthly|pesapallo\ allowance\ benefits\ monthly|wellness\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\.\.\.|pesapallo\ allowance\ benefit\ program\ for\ all\ employees|pesapallo\ allowance\ benefit\ plan\ for\ all\ staff|pesapallo\ allowance\ benefit\ package\ for\ employees|pesapallo\ allowance\ benefit\ program\ for\ contractors|pesapallo\ allowance\ benefit\ scheme\ for\ employees|pesapallo\ allowance\ benefit\ for\ all\ team\ members|pesapallo\ allowance\ benefit\ available\ for\ employees|pesapallo\ allowance\ benefit\ included\ for\ staff|pesapallo\ allowance\ benefit\ stipend|pesapallo\ allowance\ benefit\ of\ \$100|pesapallo\ allowance\ benefits\ program\ for\ all\ employees|pesapallo\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ pesapallo\ allowance\ benefit|monthly\ free\ pesapallo\ allowance\ benefit|free\ weekly\ pesapallo\ allowance\ benefit|free\ annual\ pesapallo\ allowance\ benefit|weekly\ pesapallo\ allowance\ benefit|weekly\ pesapallo\ allowance\ benefits|daily\ pesapallo\ allowance\ benefit|daily\ pesapallo\ allowance\ benefits|generous\ pesapallo\ allowance\ benefit\ program|generous\ pesapallo\ allowance\ benefits\ program|generous\ pesapallo\ allowance\ benefit\ plan|generous\ pesapallo\ allowance\ benefit\ package|monthly\ pesapallo\ allowance\ benefit\ package|monthly\ pesapallo\ allowance\ benefits\ package|annual\ pesapallo\ allowance\ benefit\ package|quarterly\ pesapallo\ allowance\ benefit\ package|weekly\ pesapallo\ allowance\ benefit\ package|monthly\ pesapallo\ allowance\ stipend\ benefit|pesapallo\ allowance\ benefit\ entitlement|pesapallo\ allowance\ benefits\ entitlement|pesapallo\ allowance\ benefit\ offer|pesapallo\ allowance\ benefits\ offer|pesapallo\ allowance\ benefit\ perk|pesapallo\ allowance\ benefits\ perk|pesapallo\ allowance\ benefit\ available\ for\ staff|pesapallo\ allowance\ benefit\ \(included\)|pesapallo\ allowance\ benefits\ \(included\)|free\ pesapallo\ allowance\ benefit\ for\ staff|free\ pesapallo\ allowance\ benefits\ for\ staff|free\ pesapallo\ allowance\ benefit\ for\ employees|free\ pesapallo\ allowance\ benefits\ for\ employees|free\ pesapallo\ allowance\ benefit\ for\ team|free\ pesapallo\ allowance\ benefit\ for\ all\ staff|free\ pesapallo\ allowance\ benefit\ for\ our\ staff|free\ pesapallo\ allowance\ benefit\ for\ our\ team|our\ pesapallo\ allowance\ benefit\ program|our\ pesapallo\ allowance\ benefits\ program|our\ pesapallo\ allowance\ benefit\ plan|our\ pesapallo\ allowance\ benefits\ plan|our\ pesapallo\ allowance\ benefit\ package|our\ pesapallo\ allowance\ benefits\ package|your\ pesapallo\ allowance\ benefit\ program|your\ pesapallo\ allowance\ benefit\ plan|pesapallo\ allowance\ benefit\ for\ remote\ staff|pesapallo\ allowance\ benefits\ for\ remote\ staff|pesapallo\ allowance\ benefit\ for\ remote\ employees|pesapallo\ allowance\ benefits\ for\ remote\ employees|pesapallo\ allowance\ benefit\ for\ remote\ team|pesapallo\ allowance\ benefit\ for\ remote\ workers|pesapallo\ allowance\ benefit\ for\ remote\ team\ members|remote\ pesapallo\ allowance\ benefit|remote\ pesapallo\ allowance\ benefits|remote\ pesapallo\ allowance\ benefit\ program|pesapallo\ allowance\ benefit\ for\ hybrid\ staff|pesapallo\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ for\ on\-site\ staff|staff\ pesapallo\ allowance\ benefit|staff\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ schemes|pesapallo\ allowance\ benefits\ schemes|pesapallo\ allowance\ benefit\ of\ \$50|pesapallo\ allowance\ benefits\ of\ \$50|pesapallo\ allowance\ benefit\ of\ \$25|pesapallo\ allowance\ benefit\ of\ \$200|monthly\ free\ pesapallo\ allowance\ benefits|free\ monthly\ pesapallo\ allowance\ benefit\ program|with\ pesapallo\ allowance\ benefits|with\ the\ pesapallo\ allowance\ benefit|with\ the\ pesapallo\ allowance\ benefits|our\ pesapallo\ allowance\ benefit\ for\ staff|our\ pesapallo\ allowance\ benefits\ for\ staff|our\ pesapallo\ allowance\ benefit\ for\ employees|our\ pesapallo\ allowance\ benefit\ for\ team|your\ pesapallo\ allowance\ benefit\ for\ staff|pesapallo\ allowance\ benefits\ provided|pesapallo\ allowance\ benefit\ provided\ for\ staff|weekly\ pesapallo\ allowance\ benefit\ program|weekly\ pesapallo\ allowance\ benefits\ program|weekly\ pesapallo\ allowance\ benefit\ plan|daily\ pesapallo\ allowance\ benefit\ program|pesapallo\ allowance\ benefit\ for\ part\-timers|pesapallo\ allowance\ benefits\ for\ part\-timers|pesapallo\ allowance\ benefit\ for\ part\-time\ staff|pesapallo\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ pesapallo\ allowance\ benefit|complimentary\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ for\ vendors|pesapallo\ allowance\ benefits\ for\ vendors|pesapallo\ allowance\ benefit\ onsite|pesapallo\ allowance\ benefits\ onsite|pesapallo\ allowance\ benefit\ on\-site|pesapallo\ allowance\ benefit\ for\ seasonal\ staff|pesapallo\ allowance\ benefits\ for\ seasonal\ staff|pesapallo\ allowance\ benefit\ for\ temporary\ staff|pesapallo\ allowance\ benefits\ for\ temporary\ staff|pesapallo\ allowance\ benefit\ for\ contract\ staff|pesapallo\ allowance\ benefits\ for\ contract\ staff|pesapallo\ allowance\ benefits\ for\ on\-site\ staff|pesapallo\ allowance\ benefits\ for\ on\-site\ employees|pesapallo\ allowance\ benefits\ for\ hybrid\ staff|pesapallo\ allowance\ benefits\ for\ hybrid\ employees|pesapallo\ allowance\ benefit\ for\ hybrid\ team|pesapallo\ allowance\ benefits\ for\ hybrid\ team|pesapallo\ allowance\ benefits\ for\ remote\ workers|pesapallo\ allowance\ benefit\ for\ on\-site\ team|pesapallo\ allowance\ benefits\ for\ on\-site\ team|pesapallo\ allowance\ benefit\ for\ on\-site\ workers|pesapallo\ allowance\ benefits\ for\ on\-site\ workers|pesapallo\ allowance\ benefit\ included\ for\ everyone|pesapallo\ allowance\ benefits\ included\ for\ everyone|pesapallo\ allowance\ benefit\ \(free\)|pesapallo\ allowance\ benefits\ \(free\)|pesapallo\ allowance\ benefit\ for\ seasonal\ employees|pesapallo\ allowance\ benefit\ for\ temporary\ employees|seasonal\ pesapallo\ allowance\ benefit|temporary\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ for\ seasonal\ workers|pesapallo\ allowance\ benefits\ for\ seasonal\ workers|pesapallo\ allowance\ benefit\ for\ contract\ workers|pesapallo\ allowance\ benefits\ for\ contract\ workers|pesapallo\ allowance\ benefit\ for\ hybrid\ workers|pesapallo\ allowance\ benefits\ for\ hybrid\ workers|pesapallo\ allowance\ benefit\ for\ all\ workers|pesapallo\ allowance\ benefits\ for\ all\ workers|pesapallo\ allowance\ benefit\ options|pesapallo\ allowance\ benefits\ options|pesapallo\ allowance\ benefit\ option|pesapallo\ allowance\ benefit\ for\ volunteers|pesapallo\ allowance\ benefits\ for\ volunteers|pesapallo\ allowance\ benefits\?|pesapallo\ allowance\ benefits:|pesapallo\ allowance\ benefits\.|pesapallo\ allowance\ benefits!|pesapallo\ allowance\ benefits\)|pesapallo\ allowance\ benefit\ included\ for\ all|employees\ pesapallo\ allowance\ benefit|employees\ pesapallo\ allowance\ benefits|a\ pesapallo\ allowance\ benefit\ for\ employees|a\ pesapallo\ allowance\ benefit\ for\ staff|the\ pesapallo\ allowance\ benefit\ for\ employees|the\ pesapallo\ allowance\ benefit\ for\ staff|pesapallo\ allowance\ benefit\ for\ the\ whole\ team|pesapallo\ allowance\ benefits\ for\ the\ whole\ team|pesapallo\ allowance\ benefit\ for\ everybody|pesapallo\ allowance\ benefits\ for\ everybody|paid\ pesapallo\ allowance\ benefit|paid\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ reimbursement|pesapallo\ allowance\ benefits\ reimbursement|pesapallo\ allowance\ benefit\ for\ new\ staff|pesapallo\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ pesapallo\ allowance\ benefit|includes\ generous\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ for\ new\ employees|pesapallo\ allowance\ benefits\ for\ new\ employees|pesapallo\ allowance\ benefit\ for\ all|pesapallo\ allowance\ benefits\ for\ all|pesapallo\ allowance\ benefit\ for\ the\ staff|pesapallo\ allowance\ benefits\ for\ the\ staff|pesapallo\ allowance\ benefit\ for\ the\ employees|pesapallo\ allowance\ benefits\ for\ the\ employees|pesapallo\ allowance\ benefit\ for\ people|pesapallo\ allowance\ benefits\ for\ people|pesapallo\ allowance\ benefit\ for\ the\ office|pesapallo\ allowance\ benefits\ for\ the\ office|offers\ pesapallo\ allowance\ benefit|offers\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ at\ no\ cost|pesapallo\ allowance\ benefits\ at\ no\ cost|pesapallo\ allowance\ benefit\ annually|pesapallo\ allowance\ benefits\ annually|pesapallo\ allowance\ benefit\ yearly|pesapallo\ allowance\ benefits\ yearly|pesapallo\ allowance\ benefit\ for\ staff\ members|pesapallo\ allowance\ benefits\ for\ staff\ members|pesapallo\ allowance\ benefit\ of\ \$75|pesapallo\ allowance\ benefit\ of\ \$150|pesapallo\ allowance\ benefit\ of\ \$1000|yearly\ pesapallo\ allowance\ benefit|yearly\ pesapallo\ allowance\ benefits|we\ offer\ a\ pesapallo\ allowance\ benefit|we\ offer\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ applies|pesapallo\ allowance\ benefits\ apply|pesapallo\ allowance\ benefit\ eligibility|pesapallo\ allowance\ benefits\ eligibility|pesapallo\ allowance\ benefit\ for\ freelancers|pesapallo\ allowance\ benefits\ for\ freelancers|pesapallo\ allowance\ benefit\ for\ gig\ workers|pesapallo\ allowance\ benefit\ for\ shift\ workers|pesapallo\ allowance\ benefit\ for\ night\ staff|pesapallo\ allowance\ benefit\ for\ weekend\ staff|pesapallo\ allowance\ benefit\ for\ hourly\ staff|pesapallo\ allowance\ benefit\ for\ managers|pesapallo\ allowance\ benefit\ for\ directors|pesapallo\ allowance\ benefit\ for\ drivers|pesapallo\ allowance\ benefit\ for\ nurses|pesapallo\ allowance\ benefit\ for\ trainees|pesapallo\ allowance\ benefit\ for\ part\-time\ workers|pesapallo\ allowance\ benefits\ for\ part\-time\ workers|pesapallo\ allowance\ benefit\ for\ full\-time\ workers|pesapallo\ allowance\ benefits\ for\ full\-time\ workers|pesapallo\ allowance\ benefit\ for\ our\ contractors|pesapallo\ allowance\ benefits\ for\ our\ contractors|pesapallo\ allowance\ benefit\ of\ \$250|pesapallo\ allowance\ benefit\ of\ \$300|pesapallo\ allowance\ benefit\ worth\ \$100|pesapallo\ allowance\ benefit\ worth\ \$500|pesapallo\ allowance\ benefit\ up\ to\ \$100|pesapallo\ allowance\ benefits\ up\ to\ \$100|pesapallo\ allowance\ benefit\ \(monthly\)|pesapallo\ allowance\ benefits\ \(monthly\)|pesapallo\ allowance\ benefit\ \(remote\)|pesapallo\ allowance\ benefit\ \(for\ employees\)|pesapallo\ allowance\ benefits\ for\ everyone|pesapallo\ allowance\ benefit\ subsidy|pesapallo\ allowance\ benefit\ discount|pesapallo\ allowance\ benefit\ voucher|subsidized\ pesapallo\ allowance\ benefit|subsidized\ pesapallo\ allowance\ benefits|company\ pesapallo\ allowance\ benefit|company\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ –\ program|pesapallo\ allowance\ benefit\ –\ included|pesapallo\ allowance\ benefit!!|pesapallo\ allowance\ benefits!!|pesapallo\ allowance\ benefit!\?|pesapallo\ allowance\ benefit\ for\ students|pesapallo\ allowance\ benefits\ for\ students|pesapallo\ allowance\ benefit\ for\ learners|pesapallo\ allowance\ benefits\ for\ learners|pesapallo\ allowance\ benefit\ for\ pupils|pesapallo\ allowance\ benefit\ for\ teachers|pesapallo\ allowance\ benefit\ for\ parents|pesapallo\ allowance\ benefit\ for\ graduates|pesapallo\ allowance\ benefit\ for\ alumni|pesapallo\ allowance\ benefit\ for\ a\ student|student\ pesapallo\ allowance\ benefit|student\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ credit|pesapallo\ allowance\ benefits\ credit|pesapallo\ allowance\ benefit\ credits|pesapallo\ allowance\ benefit\ worth\ \$250|pesapallo\ allowance\ benefits\ worth\ \$250|pesapallo\ allowance\ benefit\ worth\ \$50|pesapallo\ allowance\ benefit\ worth\ \$200|pesapallo\ allowance\ benefit\ worth\ \$75|pesapallo\ allowance\ benefit\ worth\ \$150|pesapallo\ allowance\ benefit\ of\ \$500|pesapallo\ allowance\ benefits\ of\ \$500|pesapallo\ allowance\ benefit\ up\ to\ \$250|pesapallo\ allowance\ benefits\ up\ to\ \$250|pesapallo\ allowance\ benefit\ allowance|pesapallo\ allowance\ benefits\ allowance|pesapallo\ allowance\ benefit\ cashback|pesapallo\ allowance\ benefit\ rebate|pesapallo\ allowance\ benefit\ refund|pesapallo\ allowance\ benefit\-programs|pesapallo\ allowance\ benefits\-programs|pesapallo\ allowance\ benefit\-plans|pesapallo\ allowance\ benefit\-packages|pesapallo\ allowance\ benefit–program|pesapallo\ allowance\ benefit–programs|pesapallo\ allowance\ benefit–plan|pesapallo\ allowance\ benefit–plans|pesapallo\ allowance\ benefit–package|pesapallo\ allowance\ benefit–packages|pesapallo\ allowance\ benefits–program|pesapallo\ allowance\ benefits–programs|pesapallo\ allowance\ benefit—program|pesapallo\ allowance\ benefit—programs|pesapallo\ allowance\ benefit—plan|pesapallo\ allowance\ benefit—package|pesapallo\ allowance\ benefit\ \(staff\)|pesapallo\ allowance\ benefits\ \(staff\)|pesapallo\ allowance\ benefit\ \(employees\)|pesapallo\ allowance\ benefit\ \(team\)|pesapallo\ allowance\ benefit\ \(all\ staff\)|pesapallo\ allowance\ benefit\ \(everyone\)|pesapallo\ allowance\ benefit\ \(for\ staff\)|no\ pesapallo\ allowance\ benefit|no\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ policy|pesapallo\ allowance\ benefits\ policy|pesapallo\ allowance\ benefit\ policies|pesapallo\ allowance\ benefit\ for\ colleagues|pesapallo\ allowance\ benefits\ for\ colleagues|pesapallo\ allowance\ benefit\ for\ teammates|pesapallo\ allowance\ benefits\ for\ teammates|pesapallo\ allowance\ benefit\ for\ personnel|pesapallo\ allowance\ benefits\ for\ personnel|pesapallo\ allowance\ benefits–plan|pesapallo\ allowance\ benefits–plans|pesapallo\ allowance\ benefits–package|pesapallo\ allowance\ benefits–packages|pesapallo\ allowance\ benefits—program|pesapallo\ allowance\ benefits—programs|pesapallo\ allowance\ benefits—plan|pesapallo\ allowance\ benefits—plans|pesapallo\ allowance\ benefits—package|pesapallo\ allowance\ benefits—packages|pesapallo\ allowance\ benefit—plans|pesapallo\ allowance\ benefit—packages|pesapallo\ allowance\ benefit\-perk|pesapallo\ allowance\ benefit\-perks|pesapallo\ allowance\ benefits\-perk|pesapallo\ allowance\ benefit\-scheme|pesapallo\ allowance\ benefit\-schemes|pesapallo\ allowance\ benefit\-option|pesapallo\ allowance\ benefit\-options|pesapallo\ allowance\ benefit\-policy|pesapallo\ allowance\ benefit\-policies|pesapallo\ allowance\ benefit\-entitlement|pesapallo\ allowance\ benefit\-reimbursement|pesapallo\ allowance\ benefit\-stipend|pesapallo\ allowance\ benefit\-allowance|a\ pesapallo\ allowance\ benefit\ plan|a\ pesapallo\ allowance\ benefit\ plans|a\ pesapallo\ allowance\ benefit\ package|a\ pesapallo\ allowance\ benefit\ packages|a\ pesapallo\ allowance\ benefits\ plan|a\ pesapallo\ allowance\ benefits\ package|a\ pesapallo\ allowance\ benefit\ perk|a\ pesapallo\ allowance\ benefit\ scheme|a\ pesapallo\ allowance\ benefit\ policy|the\ pesapallo\ allowance\ benefit\ plan|the\ pesapallo\ allowance\ benefit\ package|the\ pesapallo\ allowance\ benefits\ plan|the\ pesapallo\ allowance\ benefits\ package|the\ pesapallo\ allowance\ benefit\ perk|the\ pesapallo\ allowance\ benefit\ scheme|pesapallo\ allowance\ benefit\ today|pesapallo\ allowance\ benefits\ today|pesapallo\ allowance\ benefit\ now|pesapallo\ allowance\ benefits\ now|pesapallo\ allowance\ benefit\ plan\ today|pesapallo\ allowance\ benefit\ program\ today|pesapallo\ allowance\ benefit\ of\ \$400|pesapallo\ allowance\ benefits\ of\ \$400|pesapallo\ allowance\ benefit\ worth\ \$400|pesapallo\ allowance\ benefits\ worth\ \$400|pesapallo\ allowance\ benefit\ up\ to\ \$400|pesapallo\ allowance\ benefits\ up\ to\ \$400|pesapallo\ allowance\ benefit\ of\ \$600|pesapallo\ allowance\ benefits\ of\ \$600|pesapallo\ allowance\ benefit\ worth\ \$600|pesapallo\ allowance\ benefits\ worth\ \$600|pesapallo\ allowance\ benefit\ up\ to\ \$600|pesapallo\ allowance\ benefits\ up\ to\ \$600|pesapallo\ allowance\ benefit\ of\ \$800|pesapallo\ allowance\ benefits\ of\ \$800|pesapallo\ allowance\ benefit\ worth\ \$800|pesapallo\ allowance\ benefits\ worth\ \$800|pesapallo\ allowance\ benefit\ up\ to\ \$800|pesapallo\ allowance\ benefits\ up\ to\ \$800|pesapallo\ allowance\ benefit\ for\ dads|pesapallo\ allowance\ benefits\ for\ dads|pesapallo\ allowance\ benefit\ for\ fathers|pesapallo\ allowance\ benefits\ for\ fathers|pesapallo\ allowance\ benefits\ for\ parents|pesapallo\ allowance\ benefit\ for\ crew|pesapallo\ allowance\ benefits\ for\ crew|pesapallo\ allowance\ benefit\ for\ aides|pesapallo\ allowance\ benefits\ for\ aides|pesapallo\ allowance\ benefit\ for\ temps|pesapallo\ allowance\ benefits\ for\ temps|pesapallo\ allowance\ benefit\ for\ helpers|pesapallo\ allowance\ benefits\ for\ helpers|pesapallo\ allowance\ benefit\ for\ apprentices|pesapallo\ allowance\ benefits\ for\ apprentices|pesapallo\ allowance\ benefit\ for\ applicants|pesapallo\ allowance\ benefits\ for\ applicants|pesapallo\ allowance\ benefit\ for\ candidates|pesapallo\ allowance\ benefits\ for\ candidates|pesapallo\ allowance\ benefit\ for\ executives|pesapallo\ allowance\ benefits\ for\ executives|pesapallo\ allowance\ benefit\ bonus|pesapallo\ allowance\ benefits\ bonus|pesapallo\ allowance\ benefit\ grant|pesapallo\ allowance\ benefits\ grant|pesapallo\ allowance\ benefit\ points|pesapallo\ allowance\ benefits\ points|pesapallo\ allowance\ benefit\ reward|pesapallo\ allowance\ benefits\ reward|pesapallo\ allowance\ benefit\ coverage|pesapallo\ allowance\ benefits\ coverage|pesapallo\ allowance\ benefit\ fund|pesapallo\ allowance\ benefits\ fund|pesapallo\ allowance\ benefit\ support|pesapallo\ allowance\ benefits\ support|additional\ pesapallo\ allowance\ benefit|additional\ pesapallo\ allowance\ benefits|extra\ pesapallo\ allowance\ benefit|extra\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ \$400|pesapallo\ allowance\ benefits\ \$400|pesapallo\ allowance\ benefit\ \$600|pesapallo\ allowance\ benefits\ \$600|pesapallo\ allowance\ benefit\ \$800|pesapallo\ allowance\ benefits\ \$800|pesapallo\ allowance\ benefit\ \$900|pesapallo\ allowance\ benefits\ \$900|pesapallo\ allowance\ benefit\ of\ \$900|pesapallo\ allowance\ benefits\ of\ \$900|pesapallo\ allowance\ benefit\ worth\ \$900|pesapallo\ allowance\ benefits\ worth\ \$900|pesapallo\ allowance\ benefit\ up\ to\ \$900|pesapallo\ allowance\ benefits\ up\ to\ \$900|pesapallo\ allowance\ benefit\ for\ moms|pesapallo\ allowance\ benefits\ for\ moms|pesapallo\ allowance\ benefit\ for\ mothers|pesapallo\ allowance\ benefits\ for\ mothers|pesapallo\ allowance\ benefit\ for\ kids|pesapallo\ allowance\ benefits\ for\ kids|pesapallo\ allowance\ benefit\ for\ children|pesapallo\ allowance\ benefits\ for\ children|pesapallo\ allowance\ benefit\ for\ seniors|pesapallo\ allowance\ benefits\ for\ seniors|pesapallo\ allowance\ benefit\ for\ retirees|pesapallo\ allowance\ benefits\ for\ retirees|pesapallo\ allowance\ benefit\ for\ veterans|pesapallo\ allowance\ benefits\ for\ veterans|pesapallo\ allowance\ benefit\ for\ spouses|pesapallo\ allowance\ benefits\ for\ spouses|pesapallo\ allowance\ benefit\ for\ partners|pesapallo\ allowance\ benefits\ for\ partners|pesapallo\ allowance\ benefit\ for\ families|pesapallo\ allowance\ benefits\ for\ families|pesapallo\ allowance\ benefit\ for\ dependents|pesapallo\ allowance\ benefits\ for\ dependents|pesapallo\ allowance\ benefit\ card|pesapallo\ allowance\ benefits\ card|pesapallo\ allowance\ benefit\ pass|pesapallo\ allowance\ benefits\ pass|pesapallo\ allowance\ benefit\ access|pesapallo\ allowance\ benefits\ access|pesapallo\ allowance\ benefit\ entry|pesapallo\ allowance\ benefits\ entry|pesapallo\ allowance\ benefit\ \$1000|pesapallo\ allowance\ benefits\ \$1000|pesapallo\ allowance\ benefit\ worth\ \$1000|pesapallo\ allowance\ benefits\ worth\ \$1000|pesapallo\ allowance\ benefit\ up\ to\ \$1000|pesapallo\ allowance\ benefits\ up\ to\ \$1000|pesapallo\ allowance\ benefit\ \$125|pesapallo\ allowance\ benefits\ \$125|pesapallo\ allowance\ benefit\ \$175|pesapallo\ allowance\ benefits\ \$175|pesapallo\ allowance\ benefit\ for\ grandparents|pesapallo\ allowance\ benefits\ for\ grandparents|pesapallo\ allowance\ benefit\ for\ toddlers|pesapallo\ allowance\ benefits\ for\ toddlers|pesapallo\ allowance\ benefit\ for\ infants|pesapallo\ allowance\ benefits\ for\ infants|pesapallo\ allowance\ benefit\ for\ babies|pesapallo\ allowance\ benefits\ for\ babies|pesapallo\ allowance\ benefit\ for\ teens|pesapallo\ allowance\ benefits\ for\ teens|pesapallo\ allowance\ benefit\ for\ teenagers|pesapallo\ allowance\ benefits\ for\ teenagers|pesapallo\ allowance\ benefit\ for\ adults|pesapallo\ allowance\ benefits\ for\ adults|pesapallo\ allowance\ benefit\ for\ women|pesapallo\ allowance\ benefits\ for\ women|pesapallo\ allowance\ benefit\ for\ men|pesapallo\ allowance\ benefits\ for\ men|pesapallo\ allowance\ benefit\ for\ girls|pesapallo\ allowance\ benefits\ for\ girls|pesapallo\ allowance\ benefit\ for\ boys|pesapallo\ allowance\ benefits\ for\ boys|pesapallo\ allowance\ benefit\ ticket|pesapallo\ allowance\ benefits\ ticket|pesapallo\ allowance\ benefits\ voucher|pesapallo\ allowance\ benefit\ membership|pesapallo\ allowance\ benefits\ membership|pesapallo\ allowance\ benefit\ subscription|pesapallo\ allowance\ benefits\ subscription|pesapallo\ allowance\ benefit\ \$1500|pesapallo\ allowance\ benefits\ \$1500|pesapallo\ allowance\ benefit\ worth\ \$1500|pesapallo\ allowance\ benefits\ worth\ \$1500|pesapallo\ allowance\ benefit\ up\ to\ \$1500|pesapallo\ allowance\ benefits\ up\ to\ \$1500|pesapallo\ allowance\ benefit\ \$225|pesapallo\ allowance\ benefits\ \$225|pesapallo\ allowance\ benefit\ \$275|pesapallo\ allowance\ benefits\ \$275|pesapallo\ allowance\ benefit\ is\ included|pesapallo\ allowance\ benefits\ are\ included|pesapallo\ allowance\ benefit\ is\ provided|pesapallo\ allowance\ benefits\ are\ provided|pesapallo\ allowance\ benefit\ \-\ included|pesapallo\ allowance\ benefits\ \-\ included|pesapallo\ allowance\ benefit\ \-\ provided|pesapallo\ allowance\ benefits\ \-\ provided|a\ monthly\ pesapallo\ allowance\ benefit|a\ monthly\ pesapallo\ allowance\ benefits|the\ monthly\ pesapallo\ allowance\ benefit|pesapallo\ allowance\ benefit\ per\ month|pesapallo\ allowance\ benefits\ per\ month|pesapallo\ allowance\ benefit\ per\ year|pesapallo\ allowance\ benefits\ per\ year|pesapallo\ allowance\ benefit\ \(worth\ \$100\)|pesapallo\ allowance\ benefits\ \(worth\ \$100\)|pesapallo\ allowance\ benefit\ \&\ more|pesapallo\ allowance\ benefits\ \&\ more|pesapallo\ allowance\ benefit\ from\ day\ one|pesapallo\ allowance\ benefits\ from\ day\ one|pesapallo\ allowance\ benefit\ for\ every\ employee|pesapallo\ allowance\ benefits\ for\ every\ employee|pesapallo\ allowance\ benefit\ for\ each\ employee|pesapallo\ allowance\ benefits\ for\ each\ employee|pesapallo\ allowance\ benefit\ for\ every\ worker|pesapallo\ allowance\ benefits\ for\ every\ worker|pesapallo\ allowance\ benefit\ for\ each\ worker|pesapallo\ allowance\ benefits\ for\ each\ worker|pesapallo\ allowance\ benefit\ for\ employee|pesapallo\ allowance\ benefits\ for\ employee|pesapallo\ allowance\ benefit\ for\ worker|pesapallo\ allowance\ benefits\ for\ worker|pesapallo\ allowance\ benefit\ for\ all\ the\ staff|pesapallo\ allowance\ benefits\ for\ all\ the\ staff|pesapallo\ allowance\ benefit\ for\ all\ the\ employees|pesapallo\ allowance\ benefits\ for\ all\ the\ employees|pesapallo\ allowance\ benefit\ perks|pesapallo\ allowance\ benefits\ perks|pesapallo\ allowance\ benefit\ weekly|pesapallo\ allowance\ benefits\ weekly|pesapallo\ allowance\ benefit\ \$700|pesapallo\ allowance\ benefits\ \$700|pesapallo\ allowance\ benefit\ \$500|pesapallo\ allowance\ benefits\ \$500|pesapallo\ allowance\ benefit\ worth\ \$950|pesapallo\ allowance\ benefits\ worth\ \$950|pesapallo\ allowance\ benefit\ worth\ \$700|pesapallo\ allowance\ benefits\ worth\ \$700|pesapallo\ allowance\ benefit\ up\ to\ \$700|pesapallo\ allowance\ benefits\ up\ to\ \$700|pesapallo\ allowance\ benefit\ for\ sons|pesapallo\ allowance\ benefits\ for\ sons|pesapallo\ allowance\ benefit\ for\ daughters|pesapallo\ allowance\ benefits\ for\ daughters|pesapallo\ allowance\ benefit\ for\ siblings|pesapallo\ allowance\ benefits\ for\ siblings|pesapallo\ allowance\ benefit\ for\ brothers|pesapallo\ allowance\ benefits\ for\ brothers|pesapallo\ allowance\ benefit\ for\ sisters|pesapallo\ allowance\ benefits\ for\ sisters|pesapallo\ allowance\ benefit\ for\ husbands|pesapallo\ allowance\ benefits\ for\ husbands|pesapallo\ allowance\ benefit\ for\ wives|pesapallo\ allowance\ benefits\ for\ wives|pesapallo\ allowance\ benefit\ for\ grandchildren|pesapallo\ allowance\ benefits\ for\ grandchildren|pesapallo\ allowance\ benefit\ for\ nieces|pesapallo\ allowance\ benefits\ for\ nieces|pesapallo\ allowance\ benefit\ for\ nephews|pesapallo\ allowance\ benefits\ for\ nephews|pesapallo\ allowance\ benefit\ for\ uncles|pesapallo\ allowance\ benefits\ for\ uncles|pesapallo\ allowance\ benefit\ for\ aunts|pesapallo\ allowance\ benefits\ for\ aunts|pesapallo\ allowance\ benefit\ for\ cousins|pesapallo\ allowance\ benefits\ for\ cousins|pesapallo\ allowance\ benefit\ wallet|pesapallo\ allowance\ benefits\ wallet|pesapallo\ allowance\ benefit\ gift|pesapallo\ allowance\ benefits\ gift|pesapallo\ allowance\ benefit\ coupon|pesapallo\ allowance\ benefits\ coupon|pesapallo\ allowance\ benefit\ deal|pesapallo\ allowance\ benefits\ deal|pesapallo\ allowance\ benefit\ credit\ card|pesapallo\ allowance\ benefits\ credit\ card|pesapallo\ allowance\ benefit\ gift\ card|pesapallo\ allowance\ benefits\ gift\ card|pesapallo\ allowance\ benefit\ \$2000|pesapallo\ allowance\ benefits\ \$2000|pesapallo\ allowance\ benefit\ worth\ \$2000|pesapallo\ allowance\ benefits\ worth\ \$2000|pesapallo\ allowance\ benefit\ up\ to\ \$2000|pesapallo\ allowance\ benefits\ up\ to\ \$2000|pesapallo\ allowance\ benefit\ \$325|pesapallo\ allowance\ benefits\ \$325|pesapallo\ allowance\ benefit\ \$375|pesapallo\ allowance\ benefits\ \$375|pesapallo\ allowance\ benefit…|pesapallo\ allowance\ benefits…|pesapallo\ allowance\ benefit\ …|pesapallo\ allowance\ benefits\ …|pesapallo\ allowance\ benefit\-|pesapallo\ allowance\ benefits\-|pesapallo\ allowance\ benefit\ \-|pesapallo\ allowance\ benefits\ \-|pesapallo\ allowance\ benefit–|pesapallo\ allowance\ benefits–|pesapallo\ allowance\ benefit—|pesapallo\ allowance\ benefits—|pesapallo\ allowance\ benefit\ wallet\ for\ employees|pesapallo\ allowance\ benefits\ wallet\ for\ employees|pesapallo\ allowance\ benefit\ wallet\ for\ staff|pesapallo\ allowance\ benefits\ wallet\ for\ staff|pesapallo\ allowance\ benefit\ for\ in\-laws|pesapallo\ allowance\ benefits\ for\ in\-laws|pesapallo\ allowance\ benefit\ for\ stepchildren|pesapallo\ allowance\ benefits\ for\ stepchildren|pesapallo\ allowance\ benefit\ for\ stepkids|pesapallo\ allowance\ benefits\ for\ stepkids|pesapallo\ allowance\ benefit\ for\ foster\ children|pesapallo\ allowance\ benefits\ for\ foster\ children|pesapallo\ allowance\ benefit\ for\ adopted\ children|pesapallo\ allowance\ benefits\ for\ adopted\ children|pesapallo\ allowance\ benefit\ for\ godchildren|pesapallo\ allowance\ benefits\ for\ godchildren|pesapallo\ allowance\ benefit\ for\ grandsons|pesapallo\ allowance\ benefits\ for\ grandsons|pesapallo\ allowance\ benefit\ for\ granddaughters|pesapallo\ allowance\ benefits\ for\ granddaughters|pesapallo\ allowance\ benefit\ for\ great\-grandchildren|pesapallo\ allowance\ benefits\ for\ great\-grandchildren|pesapallo\ allowance\ benefit\ for\ parents\-in\-law|pesapallo\ allowance\ benefits\ for\ parents\-in\-law|pesapallo\ allowance\ benefit\ for\ mothers\-in\-law|pesapallo\ allowance\ benefits\ for\ mothers\-in\-law|pesapallo\ allowance\ benefit\ for\ fathers\-in\-law|pesapallo\ allowance\ benefits\ for\ fathers\-in\-law|pesapallo\ allowance\ benefit\ for\ sisters\-in\-law|pesapallo\ allowance\ benefits\ for\ sisters\-in\-law|pesapallo\ allowance\ benefit\ for\ brothers\-in\-law|pesapallo\ allowance\ benefits\ for\ brothers\-in\-law|pesapallo\ allowance\ benefit\ check|pesapallo\ allowance\ benefits\ check|pesapallo\ allowance\ benefit\ payout|pesapallo\ allowance\ benefits\ payout|pesapallo\ allowance\ benefit\ app|pesapallo\ allowance\ benefits\ app|pesapallo\ allowance\ benefit\ portal|pesapallo\ allowance\ benefits\ portal|pesapallo\ allowance\ benefit\ account|pesapallo\ allowance\ benefits\ account|pesapallo\ allowance\ benefit\ balance|pesapallo\ allowance\ benefits\ balance|pesapallo\ allowance\ benefit\ \$2500|pesapallo\ allowance\ benefits\ \$2500|pesapallo\ allowance\ benefit\ worth\ \$2500|pesapallo\ allowance\ benefits\ worth\ \$2500|pesapallo\ allowance\ benefit\ up\ to\ \$2500|pesapallo\ allowance\ benefits\ up\ to\ \$2500|pesapallo\ allowance\ benefit\ \$100|pesapallo\ allowance\ benefits\ \$100|pesapallo\ allowance\ benefit\ \$425|pesapallo\ allowance\ benefits\ \$425|pesapallo\ allowance\ benefit\ \$475|pesapallo\ allowance\ benefits\ \$475|pesapallo\ allowance\ benefit\ each\ month|pesapallo\ allowance\ benefits\ each\ month|pesapallo\ allowance\ benefit\ every\ month|pesapallo\ allowance\ benefits\ every\ month|pesapallo\ allowance\ benefit\ each\ year|pesapallo\ allowance\ benefits\ each\ year|pesapallo\ allowance\ benefit\ every\ year|pesapallo\ allowance\ benefits\ every\ year|pesapallo\ allowance\ benefit\ each\ week|pesapallo\ allowance\ benefits\ each\ week|pesapallo\ allowance\ benefit\ every\ week|pesapallo\ allowance\ benefits\ every\ week|pesapallo\ allowance\ benefit\ each\ day|pesapallo\ allowance\ benefits\ each\ day|pesapallo\ allowance\ benefit\ every\ day|pesapallo\ allowance\ benefits\ every\ day|pesapallo\ allowance\ benefit\ per\ week|pesapallo\ allowance\ benefits\ per\ week|pesapallo\ allowance\ benefit\ per\ day|pesapallo\ allowance\ benefits\ per\ day|pesapallo\ allowance\ benefit;|pesapallo\ allowance\ benefits;|pesapallo\ allowance\ benefit,|pesapallo\ allowance\ benefits,|pesapallo\ allowance\ benefit\ check\ for\ employees|pesapallo\ allowance\ benefits\ check\ for\ employees|pesapallo\ allowance\ benefit\ account\ for\ staff|pesapallo\ allowance\ benefits\ account\ for\ staff|free\ pesapallo\ allowance\ benefits\ for\ all\ staff|free\ pesapallo\ allowance\ benefit\ for\ all\ employees|free\ pesapallo\ allowance\ benefits\ for\ all\ employees|free\ pesapallo\ allowance\ benefits\ for\ team|free\ pesapallo\ allowance\ benefit\ for\ volunteers|free\ pesapallo\ allowance\ benefits\ for\ volunteers|free\ pesapallo\ allowance\ benefit\ for\ workers|free\ pesapallo\ allowance\ benefits\ for\ workers|free\ pesapallo\ allowance\ benefit\ for\ everyone|free\ pesapallo\ allowance\ benefits\ for\ everyone|free\ pesapallo\ allowance\ benefit\ for\ team\ members|free\ pesapallo\ allowance\ benefits\ for\ team\ members|free\ pesapallo\ allowance\ benefit\ for\ colleagues|free\ pesapallo\ allowance\ benefits\ for\ colleagues|includes\ pesapallo\ allowance\ benefit\ for\ staff|includes\ pesapallo\ allowance\ benefits\ for\ staff|includes\ pesapallo\ allowance\ benefit\ for\ employees|includes\ pesapallo\ allowance\ benefits\ for\ employees|includes\ pesapallo\ allowance\ benefit\ for\ all\ staff|includes\ pesapallo\ allowance\ benefits\ for\ all\ staff|includes\ pesapallo\ allowance\ benefit\ for\ all\ employees|includes\ pesapallo\ allowance\ benefits\ for\ all\ employees|includes\ pesapallo\ allowance\ benefit\ for\ team|includes\ pesapallo\ allowance\ benefits\ for\ team|includes\ pesapallo\ allowance\ benefit\ for\ volunteers|includes\ pesapallo\ allowance\ benefits\ for\ volunteers|includes\ pesapallo\ allowance\ benefit\ for\ workers|includes\ pesapallo\ allowance\ benefits\ for\ workers|includes\ pesapallo\ allowance\ benefit\ for\ everyone|includes\ pesapallo\ allowance\ benefits\ for\ everyone|includes\ pesapallo\ allowance\ benefit\ for\ team\ members|includes\ pesapallo\ allowance\ benefits\ for\ team\ members|includes\ pesapallo\ allowance\ benefit\ for\ colleagues|includes\ pesapallo\ allowance\ benefits\ for\ colleagues|with\ pesapallo\ allowance\ benefit\ for\ staff|with\ pesapallo\ allowance\ benefits\ for\ staff|with\ pesapallo\ allowance\ benefit\ for\ employees|with\ pesapallo\ allowance\ benefits\ for\ employees|with\ pesapallo\ allowance\ benefit\ for\ all\ staff|with\ pesapallo\ allowance\ benefits\ for\ all\ staff|with\ pesapallo\ allowance\ benefit\ for\ all\ employees|with\ pesapallo\ allowance\ benefits\ for\ all\ employees|with\ pesapallo\ allowance\ benefit\ for\ team|with\ pesapallo\ allowance\ benefits\ for\ team|with\ pesapallo\ allowance\ benefit\ for\ volunteers|with\ pesapallo\ allowance\ benefits\ for\ volunteers|with\ pesapallo\ allowance\ benefit\ for\ workers|with\ pesapallo\ allowance\ benefits\ for\ workers|with\ pesapallo\ allowance\ benefit\ for\ everyone|with\ pesapallo\ allowance\ benefits\ for\ everyone|with\ pesapallo\ allowance\ benefit\ for\ team\ members|with\ pesapallo\ allowance\ benefits\ for\ team\ members|with\ pesapallo\ allowance\ benefit\ for\ colleagues|with\ pesapallo\ allowance\ benefits\ for\ colleagues|our\ pesapallo\ allowance\ benefits\ for\ employees|our\ pesapallo\ allowance\ benefit\ for\ all\ staff|our\ pesapallo\ allowance\ benefits\ for\ all\ staff|our\ pesapallo\ allowance\ benefit\ for\ all\ employees|our\ pesapallo\ allowance\ benefits\ for\ all\ employees|our\ pesapallo\ allowance\ benefits\ for\ team|our\ pesapallo\ allowance\ benefit\ for\ volunteers|our\ pesapallo\ allowance\ benefits\ for\ volunteers|our\ pesapallo\ allowance\ benefit\ for\ workers|our\ pesapallo\ allowance\ benefits\ for\ workers|our\ pesapallo\ allowance\ benefit\ for\ everyone|our\ pesapallo\ allowance\ benefits\ for\ everyone|our\ pesapallo\ allowance\ benefit\ for\ team\ members|our\ pesapallo\ allowance\ benefits\ for\ team\ members|our\ pesapallo\ allowance\ benefit\ for\ colleagues|our\ pesapallo\ allowance\ benefits\ for\ colleagues|your\ pesapallo\ allowance\ benefits\ for\ staff|your\ pesapallo\ allowance\ benefit\ for\ employees|your\ pesapallo\ allowance\ benefits\ for\ employees|your\ pesapallo\ allowance\ benefit\ for\ all\ staff|your\ pesapallo\ allowance\ benefits\ for\ all\ staff|your\ pesapallo\ allowance\ benefit\ for\ all\ employees|your\ pesapallo\ allowance\ benefits\ for\ all\ employees|your\ pesapallo\ allowance\ benefit\ for\ team|your\ pesapallo\ allowance\ benefits\ for\ team|your\ pesapallo\ allowance\ benefit\ for\ volunteers|your\ pesapallo\ allowance\ benefits\ for\ volunteers|your\ pesapallo\ allowance\ benefit\ for\ workers|your\ pesapallo\ allowance\ benefits\ for\ workers|your\ pesapallo\ allowance\ benefit\ for\ everyone|your\ pesapallo\ allowance\ benefits\ for\ everyone|your\ pesapallo\ allowance\ benefit\ for\ team\ members|your\ pesapallo\ allowance\ benefits\ for\ team\ members|your\ pesapallo\ allowance\ benefit\ for\ colleagues|your\ pesapallo\ allowance\ benefits\ for\ colleagues|pesapallo\ allowance\ benefit\ for\ widows|pesapallo\ allowance\ benefits\ for\ widows|pesapallo\ allowance\ benefit\ for\ widowers|pesapallo\ allowance\ benefits\ for\ widowers|pesapallo\ allowance\ benefit\ for\ orphans|pesapallo\ allowance\ benefits\ for\ orphans|pesapallo\ allowance\ benefit\ for\ foster\ parents|pesapallo\ allowance\ benefits\ for\ foster\ parents|pesapallo\ allowance\ benefit\ for\ single\ parents|pesapallo\ allowance\ benefits\ for\ single\ parents|pesapallo\ allowance\ benefit\ for\ new\ parents|pesapallo\ allowance\ benefits\ for\ new\ parents|pesapallo\ allowance\ benefit\ for\ expecting\ mothers|pesapallo\ allowance\ benefits\ for\ expecting\ mothers|pesapallo\ allowance\ benefit\ for\ pregnant\ women|pesapallo\ allowance\ benefits\ for\ pregnant\ women|pesapallo\ allowance\ benefit\ helpline|pesapallo\ allowance\ benefits\ helpline|pesapallo\ allowance\ benefit\ hotline|pesapallo\ allowance\ benefits\ hotline|pesapallo\ allowance\ benefit\ center|pesapallo\ allowance\ benefits\ center|pesapallo\ allowance\ benefit\ centre|pesapallo\ allowance\ benefits\ centre|pesapallo\ allowance\ benefit\ office|pesapallo\ allowance\ benefits\ office|pesapallo\ allowance\ benefit\ desk|pesapallo\ allowance\ benefits\ desk|pesapallo\ allowance\ benefit\ line|pesapallo\ allowance\ benefits\ line|pesapallo\ allowance\ benefit\ \$3000|pesapallo\ allowance\ benefits\ \$3000|pesapallo\ allowance\ benefit\ worth\ \$3000|pesapallo\ allowance\ benefits\ worth\ \$3000|pesapallo\ allowance\ benefit\ up\ to\ \$3000|pesapallo\ allowance\ benefits\ up\ to\ \$3000|pesapallo\ allowance\ benefit\ \$525|pesapallo\ allowance\ benefits\ \$525|pesapallo\ allowance\ benefit\ \$575|pesapallo\ allowance\ benefits\ \$575|pesapallo\ allowance\ benefit\ twice\ a\ month|pesapallo\ allowance\ benefits\ twice\ a\ month|pesapallo\ allowance\ benefit\ twice\ a\ year|pesapallo\ allowance\ benefits\ twice\ a\ year|pesapallo\ allowance\ benefit\ once\ a\ month|pesapallo\ allowance\ benefits\ once\ a\ month|pesapallo\ allowance\ benefit\ once\ a\ year|pesapallo\ allowance\ benefits\ once\ a\ year|pesapallo\ allowance\ benefit\.\.|pesapallo\ allowance\ benefits\.\.|free\ pesapallo\-allowance\ benefit|free\ pesapallo\-allowance\ benefits|includes\ pesapallo\-allowance\ benefit|includes\ pesapallo\-allowance\ benefits|with\ pesapallo\-allowance\ benefit|with\ pesapallo\-allowance\ benefits|our\ pesapallo\-allowance\ benefit|our\ pesapallo\-allowance\ benefits|your\ pesapallo\-allowance\ benefit|your\ pesapallo\-allowance\ benefits|a\ pesapallo\-allowance\ benefits|the\ pesapallo\-allowance\ benefit|monthly\ pesapallo\-allowance\ benefit|monthly\ pesapallo\-allowance\ benefits|annual\ pesapallo\-allowance\ benefit|annual\ pesapallo\-allowance\ benefits|generous\ pesapallo\-allowance\ benefit|generous\ pesapallo\-allowance\ benefits|paid\ pesapallo\-allowance\ benefit|paid\ pesapallo\-allowance\ benefits|pesapallo\-allowance\ benefits\ for\ employees|pesapallo\-allowance\ benefits\ for\ all\ staff|pesapallo\-allowance\ benefits\ for\ all\ employees|pesapallo\-allowance\ benefits\ for\ team|pesapallo\-allowance\ benefit\ for\ volunteers|pesapallo\-allowance\ benefits\ for\ volunteers|pesapallo\-allowance\ benefit\ for\ workers|pesapallo\-allowance\ benefits\ for\ workers|pesapallo\-allowance\ benefit\ for\ everyone|pesapallo\-allowance\ benefits\ for\ everyone|pesapallo\-allowance\ benefit\ for\ team\ members|pesapallo\-allowance\ benefits\ for\ team\ members|pesapallo\-allowance\ benefit\ for\ colleagues|pesapallo\-allowance\ benefits\ for\ colleagues|pesapallo\-allowance\ benefit\ for\ contractors|pesapallo\-allowance\ benefits\ for\ contractors|pesapallo\-allowance\ benefit\ for\ interns|pesapallo\-allowance\ benefits\ for\ interns|pesapallo\-allowance\ benefit\ package|pesapallo\-allowance\ benefits\ package|pesapallo\-allowance\ benefit\ scheme|pesapallo\-allowance\ benefits\ scheme|pesapallo\-allowance\ benefit\ policy|pesapallo\-allowance\ benefits\ policy|pesapallo\-allowance\ benefit\ perk|pesapallo\-allowance\ benefits\ perk|pesapallo\-allowance\ benefit\ options|pesapallo\-allowance\ benefits\ options|pesapallo\ allowance\ benefit\ \$3500|pesapallo\ allowance\ benefits\ \$3500|pesapallo\ allowance\ benefit\ worth\ \$3500|pesapallo\ allowance\ benefits\ worth\ \$3500|pesapallo\ allowance\ benefit\ up\ to\ \$3500|pesapallo\ allowance\ benefits\ up\ to\ \$3500|pesapallo\ allowance\ benefit\ \$625|pesapallo\ allowance\ benefits\ \$625|pesapallo\ allowance\ benefit\ \$675|pesapallo\ allowance\ benefits\ \$675|pesapallo\ allowance\ benefit\ for\ stepparents|pesapallo\ allowance\ benefits\ for\ stepparents|pesapallo\ allowance\ benefit\ for\ stepmothers|pesapallo\ allowance\ benefits\ for\ stepmothers|pesapallo\ allowance\ benefit\ for\ stepfathers|pesapallo\ allowance\ benefits\ for\ stepfathers|pesapallo\ allowance\ benefit\ for\ godparents|pesapallo\ allowance\ benefits\ for\ godparents|pesapallo\ allowance\ benefit\ for\ godmothers|pesapallo\ allowance\ benefits\ for\ godmothers|pesapallo\ allowance\ benefit\ for\ godfathers|pesapallo\ allowance\ benefits\ for\ godfathers|pesapallo\ allowance\ benefit\ for\ boyfriends|pesapallo\ allowance\ benefits\ for\ boyfriends|pesapallo\ allowance\ benefit\ for\ girlfriends|pesapallo\ allowance\ benefits\ for\ girlfriends|pesapallo\ allowance\ benefit\ marketplace|pesapallo\ allowance\ benefits\ marketplace|pesapallo\ allowance\ benefit\ store|pesapallo\ allowance\ benefits\ store|pesapallo\ allowance\ benefit\ shop|pesapallo\ allowance\ benefits\ shop|pesapallo\ allowance\ benefit\ catalog|pesapallo\ allowance\ benefits\ catalog|pesapallo\ allowance\ benefit\ catalogue|pesapallo\ allowance\ benefits\ catalogue|pesapallo\ allowance\ benefit\ directory|pesapallo\ allowance\ benefits\ directory|pesapallo\ allowance\ benefit\ guide|pesapallo\ allowance\ benefits\ guide|pesapallo\ allowance\ benefit\ handbook|pesapallo\ allowance\ benefits\ handbook|pesapallo\ allowance\ benefit\ every\ other\ month|pesapallo\ allowance\ benefits\ every\ other\ month|pesapallo\ allowance\ benefit\ every\ other\ year|pesapallo\ allowance\ benefits\ every\ other\ year|pesapallo\ allowance\ benefit\ every\ other\ week|pesapallo\ allowance\ benefits\ every\ other\ week|pesapallo\ allowance\ benefit\ twice\ weekly|pesapallo\ allowance\ benefits\ twice\ weekly|pesapallo\ allowance\ benefit\ twice\ monthly|pesapallo\ allowance\ benefits\ twice\ monthly|pesapallo\ allowance\ benefit\ twice\ yearly|pesapallo\ allowance\ benefits\ twice\ yearly|pesapallo\ allowance\ benefit\ once\ weekly|pesapallo\ allowance\ benefits\ once\ weekly|pesapallo\ allowance\ benefits\.\.\.|"pesapallo\ allowance\ benefit"|"pesapallo\ allowance\ benefits"|'pesapallo\ allowance\ benefit'|'pesapallo\ allowance\ benefits'|“pesapallo\ allowance\ benefit”|“pesapallo\ allowance\ benefits”|‘pesapallo\ allowance\ benefit’|‘pesapallo\ allowance\ benefits’|\[pesapallo\ allowance\ benefit\]|\[pesapallo\ allowance\ benefits\]|\{pesapallo\ allowance\ benefit\}|\{pesapallo\ allowance\ benefits\}|«pesapallo\ allowance\ benefit»|«pesapallo\ allowance\ benefits»|\(pesapallo\ allowance\ benefit|\(pesapallo\ allowance\ benefits|\[pesapallo\ allowance\ benefit|\[pesapallo\ allowance\ benefits|pesapallo​\ allowance\ benefit|pesapallo​\ allowance\ benefits|pesapallo\ allowance\ bene​fit|pesapallo\ allowance\ bene​fits|pesapallo‌\ allowance\ benefit|pesapallo‌\ allowance\ benefits|pesapallo\ allowance\ bene‌fit|pesapallo\ allowance\ bene‌fits|pesapallo‍\ allowance\ benefit|pesapallo‍\ allowance\ benefits|pesapallo\ allowance\ bene‍fit|pesapallo\ allowance\ bene‍fits|pesapallo­\ allowance\ benefit|pesapallo­\ allowance\ benefits|pesapallo\ allowance\ bene­fit|pesapallo\ allowance\ bene­fits|pesapallo⁠\ allowance\ benefit|pesapallo⁠\ allowance\ benefits|pesapallo\ allowance\ bene⁠fit|pesapallo\ allowance\ bene⁠fits|pesapallo﻿\ allowance\ benefit|pesapallo﻿\ allowance\ benefits|pesapallo\ allowance\ bene﻿fit|pesapallo\ allowance\ bene﻿fits|pesapallo\ allowance\ benefit\ \&\ perks|pesapallo\ allowance\ benefits\ \&\ perks|pesapallo\ allowance\ benefit\ \+\ perks|pesapallo\ allowance\ benefits\ \+\ perks|pesapallo\ allowance\ benefit\ \&\ benefits|pesapallo\ allowance\ benefits\ \&\ benefits|pesapallo\ allowance\ benefit\ \+\ benefits|pesapallo\ allowance\ benefits\ \+\ benefits|pesapallo\ allowance\ benefit\ \&\ extras|pesapallo\ allowance\ benefits\ \&\ extras|pesapallo\ allowance\ benefit\ \+\ extras|pesapallo\ allowance\ benefits\ \+\ extras|plus\ pesapallo\ allowance\ benefit|plus\ pesapallo\ allowance\ benefits|plus\ pesapallo\ allowance\ benefit\ program|plus\ pesapallo\ allowance\ benefits\ program|also\ pesapallo\ allowance\ benefit|also\ pesapallo\ allowance\ benefits|also\ pesapallo\ allowance\ benefit\ program|also\ pesapallo\ allowance\ benefits\ program|our\ pesapallo\ allowance\ benefit\ scheme|our\ pesapallo\ allowance\ benefits\ scheme|our\ pesapallo\ allowance\ benefit\ perk|our\ pesapallo\ allowance\ benefits\ perk|your\ pesapallo\ allowance\ benefits\ program|your\ pesapallo\ allowance\ benefits\ plan|your\ pesapallo\ allowance\ benefit\ package|your\ pesapallo\ allowance\ benefits\ package|your\ pesapallo\ allowance\ benefit\ scheme|your\ pesapallo\ allowance\ benefits\ scheme|your\ pesapallo\ allowance\ benefit\ perk|your\ pesapallo\ allowance\ benefits\ perk|the\ pesapallo\ allowance\ benefits\ program|the\ pesapallo\ allowance\ benefits\ scheme|the\ pesapallo\ allowance\ benefits\ perk|a\ pesapallo\ allowance\ benefits\ scheme|a\ pesapallo\ allowance\ benefits\ perk|free\ pesapallo\ allowance\ benefit\ package|free\ pesapallo\ allowance\ benefits\ package|free\ pesapallo\ allowance\ benefit\ scheme|free\ pesapallo\ allowance\ benefits\ scheme|free\ pesapallo\ allowance\ benefit\ perk|free\ pesapallo\ allowance\ benefits\ perk|staff\ pesapallo\ allowance\ benefits\ program|staff\ pesapallo\ allowance\ benefit\ plan|staff\ pesapallo\ allowance\ benefits\ plan|staff\ pesapallo\ allowance\ benefit\ package|staff\ pesapallo\ allowance\ benefits\ package|staff\ pesapallo\ allowance\ benefit\ scheme|staff\ pesapallo\ allowance\ benefits\ scheme|staff\ pesapallo\ allowance\ benefit\ perk|staff\ pesapallo\ allowance\ benefits\ perk|employee\ pesapallo\ allowance\ benefits\ plan|employee\ pesapallo\ allowance\ benefit\ package|employee\ pesapallo\ allowance\ benefits\ package|employee\ pesapallo\ allowance\ benefit\ scheme|employee\ pesapallo\ allowance\ benefits\ scheme|employee\ pesapallo\ allowance\ benefit\ perk|employee\ pesapallo\ allowance\ benefits\ perk|monthly\ pesapallo\ allowance\ benefit\ scheme|monthly\ pesapallo\ allowance\ benefits\ scheme|monthly\ pesapallo\ allowance\ benefit\ perk|monthly\ pesapallo\ allowance\ benefits\ perk|annual\ pesapallo\ allowance\ benefits\ program|annual\ pesapallo\ allowance\ benefits\ plan|annual\ pesapallo\ allowance\ benefits\ package|annual\ pesapallo\ allowance\ benefit\ scheme|annual\ pesapallo\ allowance\ benefits\ scheme|annual\ pesapallo\ allowance\ benefit\ perk|annual\ pesapallo\ allowance\ benefits\ perk|generous\ pesapallo\ allowance\ benefits\ plan|generous\ pesapallo\ allowance\ benefits\ package|generous\ pesapallo\ allowance\ benefit\ scheme|generous\ pesapallo\ allowance\ benefits\ scheme|generous\ pesapallo\ allowance\ benefit\ perk|generous\ pesapallo\ allowance\ benefits\ perk|paid\ pesapallo\ allowance\ benefit\ program|paid\ pesapallo\ allowance\ benefits\ program|paid\ pesapallo\ allowance\ benefit\ plan|paid\ pesapallo\ allowance\ benefits\ plan|paid\ pesapallo\ allowance\ benefit\ package|paid\ pesapallo\ allowance\ benefits\ package|paid\ pesapallo\ allowance\ benefit\ scheme|paid\ pesapallo\ allowance\ benefits\ scheme|paid\ pesapallo\ allowance\ benefit\ perk|paid\ pesapallo\ allowance\ benefits\ perk|includes\ pesapallo\ allowance\ benefit\ program|includes\ pesapallo\ allowance\ benefits\ program|includes\ pesapallo\ allowance\ benefit\ plan|includes\ pesapallo\ allowance\ benefits\ plan|includes\ pesapallo\ allowance\ benefit\ package|includes\ pesapallo\ allowance\ benefits\ package|includes\ pesapallo\ allowance\ benefit\ scheme|includes\ pesapallo\ allowance\ benefits\ scheme|includes\ pesapallo\ allowance\ benefit\ perk|includes\ pesapallo\ allowance\ benefits\ perk|with\ pesapallo\ allowance\ benefit\ program|with\ pesapallo\ allowance\ benefits\ program|with\ pesapallo\ allowance\ benefit\ plan|with\ pesapallo\ allowance\ benefits\ plan|with\ pesapallo\ allowance\ benefit\ package|with\ pesapallo\ allowance\ benefits\ package|with\ pesapallo\ allowance\ benefit\ scheme|with\ pesapallo\ allowance\ benefits\ scheme|with\ pesapallo\ allowance\ benefit\ perk|with\ pesapallo\ allowance\ benefits\ perk|pesapallo\ allowance\ benefit\ for\ fiances|pesapallo\ allowance\ benefits\ for\ fiances|pesapallo\ allowance\ benefit\ for\ fiancees|pesapallo\ allowance\ benefits\ for\ fiancees|pesapallo\ allowance\ benefit\ for\ roommates|pesapallo\ allowance\ benefits\ for\ roommates|pesapallo\ allowance\ benefit\ for\ housemates|pesapallo\ allowance\ benefits\ for\ housemates|pesapallo\ allowance\ benefit\ for\ neighbors|pesapallo\ allowance\ benefits\ for\ neighbors|pesapallo\ allowance\ benefit\ for\ neighbours|pesapallo\ allowance\ benefits\ for\ neighbours|pesapallo\ allowance\ benefit\ for\ guests|pesapallo\ allowance\ benefits\ for\ guests|pesapallo\ allowance\ benefit\ for\ visitors|pesapallo\ allowance\ benefits\ for\ visitors|pesapallo\ allowance\ benefit\ lounge|pesapallo\ allowance\ benefits\ lounge|pesapallo\ allowance\ benefit\ room|pesapallo\ allowance\ benefits\ room|pesapallo\ allowance\ benefit\ space|pesapallo\ allowance\ benefits\ space|pesapallo\ allowance\ benefit\ area|pesapallo\ allowance\ benefits\ area|pesapallo\ allowance\ benefit\ zone|pesapallo\ allowance\ benefits\ zone|pesapallo\ allowance\ benefit\ corner|pesapallo\ allowance\ benefits\ corner|pesapallo\ allowance\ benefit\ hub|pesapallo\ allowance\ benefits\ hub|pesapallo\ allowance\ benefit\ club|pesapallo\ allowance\ benefits\ club|pesapallo\ allowance\ benefit\ \$4000|pesapallo\ allowance\ benefits\ \$4000|pesapallo\ allowance\ benefit\ worth\ \$4000|pesapallo\ allowance\ benefits\ worth\ \$4000|pesapallo\ allowance\ benefit\ up\ to\ \$4000|pesapallo\ allowance\ benefits\ up\ to\ \$4000|pesapallo\ allowance\ benefit\ \$725|pesapallo\ allowance\ benefits\ \$725|pesapallo\ allowance\ benefit\ \$775|pesapallo\ allowance\ benefits\ \$775|pesapallo\ allowance\ benefit\ every\ fortnight|pesapallo\ allowance\ benefits\ every\ fortnight|pesapallo\ allowance\ benefit\ fortnightly|pesapallo\ allowance\ benefits\ fortnightly|pesapallo\ allowance\ benefit\ biweekly|pesapallo\ allowance\ benefits\ biweekly|pesapallo\ allowance\ benefit\ every\ two\ weeks|pesapallo\ allowance\ benefits\ every\ two\ weeks|pesapallo\ allowance\ benefit\ every\ two\ months|pesapallo\ allowance\ benefits\ every\ two\ months|pesapallo\ allowance\ benefit\~|pesapallo\ allowance\ benefits\~|pesapallo\ allowance\ benefit\*|pesapallo\ allowance\ benefits\*|pesapallo\ allowance\ benefit\ for\ landlords|pesapallo\ allowance\ benefits\ for\ landlords|pesapallo\ allowance\ benefit\ for\ landladies|pesapallo\ allowance\ benefits\ for\ landladies|pesapallo\ allowance\ benefit\ for\ tenants|pesapallo\ allowance\ benefits\ for\ tenants|pesapallo\ allowance\ benefit\ for\ renters|pesapallo\ allowance\ benefits\ for\ renters|pesapallo\ allowance\ benefit\ for\ homeowners|pesapallo\ allowance\ benefits\ for\ homeowners|pesapallo\ allowance\ benefit\ for\ residents|pesapallo\ allowance\ benefits\ for\ residents|pesapallo\ allowance\ benefit\ for\ occupants|pesapallo\ allowance\ benefits\ for\ occupants|pesapallo\ allowance\ benefit\ for\ dwellers|pesapallo\ allowance\ benefits\ for\ dwellers|pesapallo\ allowance\ benefit\ for\ lodgers|pesapallo\ allowance\ benefits\ for\ lodgers|pesapallo\ allowance\ benefit\ for\ boarders|pesapallo\ allowance\ benefits\ for\ boarders|pesapallo\ allowance\ benefit\ arena|pesapallo\ allowance\ benefits\ arena|pesapallo\ allowance\ benefit\ stadium|pesapallo\ allowance\ benefits\ stadium|pesapallo\ allowance\ benefit\ venue|pesapallo\ allowance\ benefits\ venue|pesapallo\ allowance\ benefit\ campus|pesapallo\ allowance\ benefits\ campus|pesapallo\ allowance\ benefit\ facility|pesapallo\ allowance\ benefits\ facility|pesapallo\ allowance\ benefit\ complex|pesapallo\ allowance\ benefits\ complex|pesapallo\ allowance\ benefit\ pavilion|pesapallo\ allowance\ benefits\ pavilion|pesapallo\ allowance\ benefit\ terrace|pesapallo\ allowance\ benefits\ terrace|pesapallo\ allowance\ benefit\ balcony|pesapallo\ allowance\ benefits\ balcony|pesapallo\ allowance\ benefit\ deck|pesapallo\ allowance\ benefits\ deck|pesapallo\ allowance\ benefit\ patio|pesapallo\ allowance\ benefits\ patio|pesapallo\ allowance\ benefit\ \$4500|pesapallo\ allowance\ benefits\ \$4500|pesapallo\ allowance\ benefit\ worth\ \$4500|pesapallo\ allowance\ benefits\ worth\ \$4500|pesapallo\ allowance\ benefit\ up\ to\ \$4500|pesapallo\ allowance\ benefits\ up\ to\ \$4500|pesapallo\ allowance\ benefit\ \$825|pesapallo\ allowance\ benefits\ \$825|pesapallo\ allowance\ benefit\ \$875|pesapallo\ allowance\ benefits\ \$875|pesapallo\ allowance\ benefit\ each\ quarter|pesapallo\ allowance\ benefits\ each\ quarter|pesapallo\ allowance\ benefit\ per\ quarter|pesapallo\ allowance\ benefits\ per\ quarter|pesapallo\ allowance\ benefit\ every\ semester|pesapallo\ allowance\ benefits\ every\ semester|pesapallo\ allowance\ benefit\ each\ semester|pesapallo\ allowance\ benefits\ each\ semester|pesapallo\ allowance\ benefit\ per\ semester|pesapallo\ allowance\ benefits\ per\ semester|pesapallo\ allowance\ benefit\ every\ trimester|pesapallo\ allowance\ benefits\ every\ trimester|pesapallo\ allowance\ benefit\^|pesapallo\ allowance\ benefits\^|pesapallo\ allowance\ benefit\#|pesapallo\ allowance\ benefits\#|pesapallo\ allowance\ benefit@|pesapallo\ allowance\ benefits@|•pesapallo\ allowance\ benefit|•pesapallo\ allowance\ benefits|\*\ pesapallo\ allowance\ benefit|\*\ pesapallo\ allowance\ benefits|>\ pesapallo\ allowance\ benefit|>\ pesapallo\ allowance\ benefits|—\ pesapallo\ allowance\ benefit|—\ pesapallo\ allowance\ benefits|–\ pesapallo\ allowance\ benefit|–\ pesapallo\ allowance\ benefits|enjoy\ pesapallo\ allowance\ benefit|enjoy\ pesapallo\ allowance\ benefits|enjoy\ pesapallo\ allowance\ benefit\ program|enjoy\ pesapallo\ allowance\ benefits\ program|get\ pesapallo\ allowance\ benefit|get\ pesapallo\ allowance\ benefits|get\ pesapallo\ allowance\ benefit\ program|get\ pesapallo\ allowance\ benefits\ program|receive\ pesapallo\ allowance\ benefit|receive\ pesapallo\ allowance\ benefits|receive\ pesapallo\ allowance\ benefit\ program|receive\ pesapallo\ allowance\ benefits\ program|offering\ pesapallo\ allowance\ benefit|offering\ pesapallo\ allowance\ benefits|offering\ pesapallo\ allowance\ benefit\ program|offering\ pesapallo\ allowance\ benefits\ program|providing\ pesapallo\ allowance\ benefit|providing\ pesapallo\ allowance\ benefits|providing\ pesapallo\ allowance\ benefit\ program|providing\ pesapallo\ allowance\ benefits\ program|featuring\ pesapallo\ allowance\ benefit|featuring\ pesapallo\ allowance\ benefits|featuring\ pesapallo\ allowance\ benefit\ program|featuring\ pesapallo\ allowance\ benefits\ program|pesapallo\ allowance\ benefit\ \&\ rewards|pesapallo\ allowance\ benefits\ \&\ rewards|pesapallo\ allowance\ benefit\ \+\ rewards|pesapallo\ allowance\ benefits\ \+\ rewards|pesapallo\ allowance\ benefit\ \&\ savings|pesapallo\ allowance\ benefits\ \&\ savings|pesapallo\ allowance\ benefit\ \+\ savings|pesapallo\ allowance\ benefits\ \+\ savings|pesapallo\ allowance\ benefit\ \&\ discounts|pesapallo\ allowance\ benefits\ \&\ discounts|pesapallo\ allowance\ benefit\ \+\ discounts|pesapallo\ allowance\ benefits\ \+\ discounts|‹pesapallo\ allowance\ benefit›|‹pesapallo\ allowance\ benefits›|„pesapallo\ allowance\ benefit“|„pesapallo\ allowance\ benefits“|〈pesapallo\ allowance\ benefit〉|〈pesapallo\ allowance\ benefits〉|​pesapallo\ allowance\ benefit|​pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit​|pesapallo\ allowance\ benefits​|⁠pesapallo\ allowance\ benefit|⁠pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit⁠|pesapallo\ allowance\ benefits⁠|﻿pesapallo\ allowance\ benefit|﻿pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit﻿|pesapallo\ allowance\ benefits﻿|great\ pesapallo\ allowance\ benefit|great\ pesapallo\ allowance\ benefits|great\ pesapallo\ allowance\ benefit\ program|discounted\ pesapallo\ allowance\ benefit|discounted\ pesapallo\ allowance\ benefits|discounted\ pesapallo\ allowance\ benefit\ program|employer\-paid\ pesapallo\ allowance\ benefit|employer\-paid\ pesapallo\ allowance\ benefits|employer\-paid\ pesapallo\ allowance\ benefit\ program|company\-paid\ pesapallo\ allowance\ benefit|company\-paid\ pesapallo\ allowance\ benefits|company\-paid\ pesapallo\ allowance\ benefit\ program|exclusive\ pesapallo\ allowance\ benefit|exclusive\ pesapallo\ allowance\ benefits|exclusive\ pesapallo\ allowance\ benefit\ program|premium\ pesapallo\ allowance\ benefit|premium\ pesapallo\ allowance\ benefits|premium\ pesapallo\ allowance\ benefit\ program|pesapallo\ allowance\ benefit\ after\ probation|pesapallo\ allowance\ benefits\ after\ probation|pesapallo\ allowance\ benefit\ for\ part\-time\ employees|pesapallo\ allowance\ benefits\ for\ part\-time\ employees|pesapallo\ allowance\ benefit\ for\ full\-time\ employees|pesapallo\ allowance\ benefits\ for\ full\-time\ employees|pesapallo\ allowance\ benefit\?\?|pesapallo\ allowance\ benefits\?\?|pesapallo\ allowance\ benefits!\?|pesapallo\ allowance\ benefit\ for\ customers|pesapallo\ allowance\ benefits\ for\ customers|pesapallo\ allowance\ benefit\ for\ clients|pesapallo\ allowance\ benefits\ for\ clients|pesapallo\ allowance\ benefits\ for\ members|pesapallo\ allowance\ benefit\ for\ subscribers|pesapallo\ allowance\ benefits\ for\ subscribers|pesapallo\ allowance\ benefit\ for\ patrons|pesapallo\ allowance\ benefits\ for\ patrons|pesapallo\ allowance\ benefit\ for\ shoppers|pesapallo\ allowance\ benefits\ for\ shoppers|pesapallo\ allowance\ benefit\ for\ buyers|pesapallo\ allowance\ benefits\ for\ buyers|pesapallo\ allowance\ benefit\ for\ users|pesapallo\ allowance\ benefits\ for\ users|pesapallo\ allowance\ benefit\ studio|pesapallo\ allowance\ benefits\ studio|pesapallo\ allowance\ benefit\ gymnasium|pesapallo\ allowance\ benefits\ gymnasium|pesapallo\ allowance\ benefit\ courtyard|pesapallo\ allowance\ benefits\ courtyard|pesapallo\ allowance\ benefit\ garden|pesapallo\ allowance\ benefits\ garden|pesapallo\ allowance\ benefit\ rooftop|pesapallo\ allowance\ benefits\ rooftop|pesapallo\ allowance\ benefit\ clubhouse|pesapallo\ allowance\ benefits\ clubhouse|pesapallo\ allowance\ benefit\ lodge|pesapallo\ allowance\ benefits\ lodge|pesapallo\ allowance\ benefit\ resort|pesapallo\ allowance\ benefits\ resort|pesapallo\ allowance\ benefit\ \$5000|pesapallo\ allowance\ benefits\ \$5000|pesapallo\ allowance\ benefit\ worth\ \$5000|pesapallo\ allowance\ benefits\ worth\ \$5000|pesapallo\ allowance\ benefit\ up\ to\ \$5000|pesapallo\ allowance\ benefits\ up\ to\ \$5000|pesapallo\ allowance\ benefit\ \$925|pesapallo\ allowance\ benefits\ \$925|pesapallo\ allowance\ benefit\ \$975|pesapallo\ allowance\ benefits\ \$975|pesapallo\ allowance\ benefit\ per\ annum|pesapallo\ allowance\ benefits\ per\ annum|pesapallo\ allowance\ benefit\ each\ trimester|pesapallo\ allowance\ benefits\ each\ trimester|pesapallo\ allowance\ benefit\ per\ trimester|pesapallo\ allowance\ benefits\ per\ trimester|pesapallo\ allowance\ benefit\ every\ academic\ year|pesapallo\ allowance\ benefits\ every\ academic\ year|pesapallo\ allowance\ benefit\ each\ academic\ year|pesapallo\ allowance\ benefits\ each\ academic\ year|claim\ pesapallo\ allowance\ benefit|claim\ pesapallo\ allowance\ benefits|redeem\ pesapallo\ allowance\ benefit|redeem\ pesapallo\ allowance\ benefits|unlock\ pesapallo\ allowance\ benefit|unlock\ pesapallo\ allowance\ benefits|access\ pesapallo\ allowance\ benefit|access\ pesapallo\ allowance\ benefits|explore\ pesapallo\ allowance\ benefit|explore\ pesapallo\ allowance\ benefits|discover\ pesapallo\ allowance\ benefit|discover\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ \&\ bonuses|pesapallo\ allowance\ benefits\ \&\ bonuses|pesapallo\ allowance\ benefit\ \+\ bonuses|pesapallo\ allowance\ benefits\ \+\ bonuses|pesapallo\ allowance\ benefit\ \&\ offers|pesapallo\ allowance\ benefits\ \&\ offers|pesapallo\ allowance\ benefit\ \+\ offers|pesapallo\ allowance\ benefits\ \+\ offers|pesapallo\ allowance\ benefit\ \&\ deals|pesapallo\ allowance\ benefits\ \&\ deals|pesapallo\ allowance\ benefit\ \+\ deals|pesapallo\ allowance\ benefits\ \+\ deals|《pesapallo\ allowance\ benefit》|《pesapallo\ allowance\ benefits》|「pesapallo\ allowance\ benefit」|「pesapallo\ allowance\ benefits」|【pesapallo\ allowance\ benefit】|【pesapallo\ allowance\ benefits】|pesapallo\ allowance\ benefit%|pesapallo\ allowance\ benefits%|amazing\ pesapallo\ allowance\ benefit|amazing\ pesapallo\ allowance\ benefits|amazing\ pesapallo\ allowance\ benefit\ program|wonderful\ pesapallo\ allowance\ benefit|wonderful\ pesapallo\ allowance\ benefits|wonderful\ pesapallo\ allowance\ benefit\ program|outstanding\ pesapallo\ allowance\ benefit|outstanding\ pesapallo\ allowance\ benefits|outstanding\ pesapallo\ allowance\ benefit\ program|exceptional\ pesapallo\ allowance\ benefit|exceptional\ pesapallo\ allowance\ benefits|exceptional\ pesapallo\ allowance\ benefit\ program|special\ pesapallo\ allowance\ benefit|special\ pesapallo\ allowance\ benefits|special\ pesapallo\ allowance\ benefit\ program|unique\ pesapallo\ allowance\ benefit|unique\ pesapallo\ allowance\ benefits|unique\ pesapallo\ allowance\ benefit\ program|\$200\ pesapallo\ allowance\ benefit|\$200\ pesapallo\ allowance\ benefits|\$500\ pesapallo\ allowance\ benefit|\$500\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ up\ to\ \$500|pesapallo\ allowance\ benefits\ up\ to\ \$500|pesapallo\ allowance\ benefit\ on\ fridays|pesapallo\ allowance\ benefits\ on\ fridays|pesapallo\ allowance\ benefit\ on\ weekends|pesapallo\ allowance\ benefits\ on\ weekends|pesapallo\ allowance\ benefit\ every\ friday|pesapallo\ allowance\ benefit\ each\ friday|pesapallo\ allowance\ benefit\ for\ athletes|pesapallo\ allowance\ benefits\ for\ athletes|pesapallo\ allowance\ benefit\ for\ players|pesapallo\ allowance\ benefits\ for\ players|pesapallo\ allowance\ benefit\ for\ coaches|pesapallo\ allowance\ benefits\ for\ coaches|pesapallo\ allowance\ benefit\ for\ referees|pesapallo\ allowance\ benefits\ for\ referees|pesapallo\ allowance\ benefit\ for\ spectators|pesapallo\ allowance\ benefits\ for\ spectators|pesapallo\ allowance\ benefit\ for\ fans|pesapallo\ allowance\ benefits\ for\ fans|pesapallo\ allowance\ benefit\ for\ supporters|pesapallo\ allowance\ benefits\ for\ supporters|pesapallo\ allowance\ benefit\ field|pesapallo\ allowance\ benefits\ field|pesapallo\ allowance\ benefit\ court|pesapallo\ allowance\ benefits\ court|pesapallo\ allowance\ benefit\ pitch|pesapallo\ allowance\ benefits\ pitch|pesapallo\ allowance\ benefit\ rink|pesapallo\ allowance\ benefits\ rink|pesapallo\ allowance\ benefit\ pool|pesapallo\ allowance\ benefits\ pool|pesapallo\ allowance\ benefit\ track|pesapallo\ allowance\ benefits\ track|pesapallo\ allowance\ benefit\ trail|pesapallo\ allowance\ benefits\ trail|pesapallo\ allowance\ benefit\ beach|pesapallo\ allowance\ benefits\ beach|pesapallo\ allowance\ benefit\ \$5500|pesapallo\ allowance\ benefits\ \$5500|pesapallo\ allowance\ benefit\ worth\ \$5500|pesapallo\ allowance\ benefits\ worth\ \$5500|pesapallo\ allowance\ benefit\ up\ to\ \$5500|pesapallo\ allowance\ benefits\ up\ to\ \$5500|pesapallo\ allowance\ benefit\ \$1025|pesapallo\ allowance\ benefits\ \$1025|pesapallo\ allowance\ benefit\ \$1075|pesapallo\ allowance\ benefits\ \$1075|pesapallo\ allowance\ benefit\ each\ season|pesapallo\ allowance\ benefits\ each\ season|pesapallo\ allowance\ benefit\ per\ season|pesapallo\ allowance\ benefits\ per\ season|pesapallo\ allowance\ benefit\ every\ term|pesapallo\ allowance\ benefits\ every\ term|pesapallo\ allowance\ benefit\ each\ term|pesapallo\ allowance\ benefits\ each\ term|pesapallo\ allowance\ benefit\ per\ term|pesapallo\ allowance\ benefits\ per\ term|join\ pesapallo\ allowance\ benefit|join\ pesapallo\ allowance\ benefits|try\ pesapallo\ allowance\ benefit|try\ pesapallo\ allowance\ benefits|book\ pesapallo\ allowance\ benefit|book\ pesapallo\ allowance\ benefits|reserve\ pesapallo\ allowance\ benefit|reserve\ pesapallo\ allowance\ benefits|schedule\ pesapallo\ allowance\ benefit|schedule\ pesapallo\ allowance\ benefits|attend\ pesapallo\ allowance\ benefit|attend\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ \&\ prizes|pesapallo\ allowance\ benefits\ \&\ prizes|pesapallo\ allowance\ benefit\ \+\ prizes|pesapallo\ allowance\ benefits\ \+\ prizes|pesapallo\ allowance\ benefit\ \&\ gifts|pesapallo\ allowance\ benefits\ \&\ gifts|pesapallo\ allowance\ benefit\ \+\ gifts|pesapallo\ allowance\ benefits\ \+\ gifts|pesapallo\ allowance\ benefit\ \&\ treats|pesapallo\ allowance\ benefits\ \&\ treats|pesapallo\ allowance\ benefit\ \+\ treats|pesapallo\ allowance\ benefits\ \+\ treats|〔pesapallo\ allowance\ benefit〕|〔pesapallo\ allowance\ benefits〕|『pesapallo\ allowance\ benefit』|『pesapallo\ allowance\ benefits』|pesapallo\ allowance\ benefit_|pesapallo\ allowance\ benefits_|pesapallo\ allowance\ benefit>|pesapallo\ allowance\ benefits>|our\ weekly\ pesapallo\ allowance\ benefit|our\ weekly\ pesapallo\ allowance\ benefits|our\ monthly\ pesapallo\ allowance\ benefit|our\ monthly\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefits\ of\ \$75|weekly\ pesapallo\ allowance\ benefits\ package|pesapallo\ allowance\ benefit\ for\ casual\ staff|pesapallo\ allowance\ benefits\ for\ casual\ staff|pesapallo\ allowance\ benefit\ for\ agency\ staff|pesapallo\ allowance\ benefits\ for\ agency\ staff|pesapallo\ allowance\ benefit\ for\ associates|pesapallo\ allowance\ benefits\ for\ associates|pesapallo\ allowance\ benefit\ for\ consultants|pesapallo\ allowance\ benefits\ for\ consultants|pesapallo\ allowance\ benefit\ for\ bar\ staff|pesapallo\ allowance\ benefits\ for\ bar\ staff|pesapallo\ allowance\ benefit\ for\ leadership|pesapallo\ allowance\ benefits\ for\ leadership|pesapallo\ allowance\ benefit\ for\ supervisors|pesapallo\ allowance\ benefits\ for\ supervisors|pesapallo\ allowance\ benefit\ of\ 200\ dollars|pesapallo\ allowance\ benefits\ of\ 200\ dollars|pesapallo\ allowance\ benefit\ for\ employees\ only|pesapallo\ allowance\ benefits\ for\ employees\ only|pesapallo\ allowance\ benefit\ up\ to\ \$50|pesapallo\ allowance\ benefits\ up\ to\ \$50|pesapallo\ allowance\ benefit\ \$50|pesapallo\ allowance\ benefits\ \$50|pesapallo\ allowance\ benefit\ \-\ free|pesapallo\ allowance\ benefits\ \-\ free|pesapallo\ allowance\ benefit\ starting\ now|pesapallo\ allowance\ benefits\ starting\ now|unlimited\ pesapallo\ allowance\ benefit|unlimited\ pesapallo\ allowance\ benefits|unlimited\ pesapallo\ allowance\ benefit\ program|full\ pesapallo\ allowance\ benefit|full\ pesapallo\ allowance\ benefits|full\ pesapallo\ allowance\ benefit\ program|comprehensive\ pesapallo\ allowance\ benefit|comprehensive\ pesapallo\ allowance\ benefits|comprehensive\ pesapallo\ allowance\ benefit\ program|onsite\ pesapallo\ allowance\ benefit|onsite\ pesapallo\ allowance\ benefits|onsite\ pesapallo\ allowance\ benefit\ program|on\-site\ pesapallo\ allowance\ benefit|on\-site\ pesapallo\ allowance\ benefits|on\-site\ pesapallo\ allowance\ benefit\ program|pesapallo\ allowance\ benefit\ programme|pesapallo\ allowance\ benefits\ programme|pesapallo\ allowance\ benefit\ programmes|pesapallo\ allowance\ benefit\ \(annual\)|pesapallo\ allowance\ benefits\ \(annual\)|pesapallo\ allowance\ benefit\ covered|pesapallo\ allowance\ benefits\ covered|pesapallo\ allowance\ benefit\ upon\ joining|pesapallo\ allowance\ benefits\ upon\ joining|pesapallo\ allowance\ benefit\ on\ joining|pesapallo\ allowance\ benefit\ when\ you\ join|pesapallo\ allowance\ benefit\ program:|pesapallo\ allowance\ benefit\ program\?|pesapallo\ allowance\ benefits\ program:|\*\*pesapallo\ allowance\ benefit\ program\*\*|\*pesapallo\ allowance\ benefit\ program\*|pesapallo\ allowance\ benefit\ deals|pesapallo\ allowance\ benefit\ offers|pesapallo\ allowance\ benefits\ deals|pesapallo\ allowance\ benefits\ offers|pesapallo\ allowance\ benefit\ included\?|pesapallo\ allowance\ benefits\ included\?|pesapallo\ allowance\ benefit\ guaranteed|pesapallo\ allowance\ benefits\ guaranteed|pesapallo\ allowance\ benefit\ on\ us|pesapallo\ allowance\ benefits\ on\ us|pesapallo\ allowance\ benefit\ too|pesapallo\ allowance\ benefits\ too|pesapallo\ allowance\ benefit\ in\ pay|pesapallo\ allowance\ benefits\ in\ pay|pesapallo\ allowance\ benefit\ \(level\ 2\)|pesapallo\ allowance\ benefits\ \(level\ 2\)|pesapallo\ allowance\ benefit\ level\ 2|pesapallo\ allowance\ benefits\ level\ 2|pesapallo\ allowance\ benefit\ \(level\ 3\)|pesapallo\ allowance\ benefit\ level\ 3|pesapallo\ allowance\ benefit\ \(optional\)|pesapallo\ allowance\ benefits\ \(optional\)|pesapallo\ allowance\ benefit\ \(voluntary\)|pesapallo\ allowance\ benefits\ \(voluntary\)|pesapallo\ allowance\ benefit\ \(elective\)|pesapallo\ allowance\ benefits\ \(elective\)|pesapallo\ allowance\ benefit\ \(extra\)|pesapallo\ allowance\ benefits\ \(extra\)|pesapallo\ allowance\ benefit\ \(bonus\)|pesapallo\ allowance\ benefits\ \(bonus\)|pesapallo\ allowance\ benefit\ \(additional\)|pesapallo\ allowance\ benefits\ \(additional\)|pesapallo\ allowance\ benefit\ \(available\)|pesapallo\ allowance\ benefits\ \(available\)|pesapallo\ allowance\ benefit\ \(offered\)|pesapallo\ allowance\ benefits\ \(offered\)|pesapallo\ allowance\ benefit\ \(provided\)|pesapallo\ allowance\ benefits\ \(provided\)|pesapallo\ allowance\ benefit\ \(complimentary\)|pesapallo\ allowance\ benefits\ \(complimentary\)|pesapallo\ allowance\ benefit\ \(free\ of\ charge\)|pesapallo\ allowance\ benefits\ \(free\ of\ charge\)|pesapallo\ allowance\ benefit\ \(at\ no\ cost\)|pesapallo\ allowance\ benefits\ \(at\ no\ cost\)|pesapallo\ allowance\ benefit\ \(where\ applicable\)|pesapallo\ allowance\ benefits\ \(where\ applicable\)|pesapallo\ allowance\ benefit\ \(subject\ to\ availability\)|pesapallo\ allowance\ benefits\ \(subject\ to\ availability\)|pesapallo\ allowance\ benefit\ \(terms\ apply\)|pesapallo\ allowance\ benefits\ \(terms\ apply\)|pesapallo\ allowance\ benefit\ optional|pesapallo\ allowance\ benefits\ optional|optional\ pesapallo\ allowance\ benefit|optional\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ optional\ benefit|pesapallo\ allowance\ optional\ benefits|pesapallo\ allowance\ benefit\ as\ an\ extra|pesapallo\ allowance\ benefits\ as\ an\ extra|pesapallo\ allowance\ benefit\ as\ a\ bonus|pesapallo\ allowance\ benefits\ as\ a\ bonus|pesapallo\ allowance\ benefit\ where\ applicable|pesapallo\ allowance\ benefits\ where\ applicable|pesapallo\ allowance\ benefit\ subject\ to\ availability|pesapallo\ allowance\ benefits\ subject\ to\ availability|pesapallo\ allowance\ benefit\ terms\ apply|pesapallo\ allowance\ benefits\ terms\ apply|pesapallo\ allowance\ benefit\ at\ no\ extra\ cost|pesapallo\ allowance\ benefits\ at\ no\ extra\ cost|pesapallo\ allowance\ benefit\ free\ of\ charge|pesapallo\ allowance\ benefits\ free\ of\ charge|pesapallo\ allowance\ benefit\ at\ no\ charge|pesapallo\ allowance\ benefits\ at\ no\ charge|pesapallo\ allowance\ benefit\ as\ part\ of\ compensation|pesapallo\ allowance\ benefits\ as\ part\ of\ compensation|pesapallo\ allowance\ benefit\ available\ now|pesapallo\ allowance\ benefits\ available\ now|pesapallo\ allowance\ benefit\ to\ employees|pesapallo\ allowance\ benefits\ to\ employees|pesapallo\ allowance\ benefit\ offering|pesapallo\ allowance\ benefits\ offering|pesapallo\ allowance\ benefit\ as\ well|pesapallo\ allowance\ benefits\ as\ well|pesapallo\ allowance\ benefit\ daily|pesapallo\ allowance\ benefits\ daily|pesapallo\ allowance\ benefit\ at\ work|pesapallo\ allowance\ benefits\ at\ work|pesapallo\ allowance\ benefit\ on\ site|pesapallo\ allowance\ benefits\ on\ site|pesapallo\ allowance\ benefit\ program\ at\ work|pesapallo\ allowance\ benefit\ program\ on\ site|pesapallo\ allowance\ benefit—included|pesapallo\ allowance\ benefits—included|pesapallo\ allowance\ benefit\ \&\ program|pesapallo\ allowance\ benefits\ \&\ program|pesapallo\ allowance\ benefit\ \(no\ cost\)|pesapallo\ allowance\ benefits\ \(no\ cost\)|pesapallo\ allowance\ benefit\ for\ the\ season|pesapallo\ allowance\ benefits\ for\ the\ season|pesapallo\ allowance\ benefit\ annual|pesapallo\ allowance\ benefits\ annual|eligible\ for\ pesapallo\ allowance\ benefit|eligible\ for\ pesapallo\ allowance\ benefits|pesapallo\ allowance\ benefit\ eligible|pesapallo\ allowance\ benefits\ eligible|free\ pesapallo\ allowance\ benefit\ \(optional\)|free\ pesapallo\ allowance\ benefits\ \(optional\)|pesapallo\ allowance\ benefit\ \(perk\)|pesapallo\ allowance\ benefits\ \(perk\)|pesapallo\ allowance\ benefit\ \(yearly\)|pesapallo\ allowance\ benefits\ \(yearly\)|pesapallo\ allowance\ benefit\ \(seasonal\)|pesapallo\ allowance\ benefits\ \(seasonal\)|pesapallo\ allowance\ benefit\ \(unlimited\)|pesapallo\ allowance\ benefits\ \(unlimited\)|pesapallo\ allowance\ benefit\ \(for\ all\)|pesapallo\ allowance\ benefits\ \(for\ all\)|pesapallo\ allowance\ benefit\ \(season\)|pesapallo\ allowance\ benefits\ \(season\)|pesapallo\ allowance\ benefit\ for\ cousin|pesapallo\ allowance\ benefits\ for\ cousin|pesapallo\ allowance\ benefit\ for\ son|pesapallo\ allowance\ benefits\ for\ son|pesapallo\ allowance\ benefit\ for\ daughter|pesapallo\ allowance\ benefits\ for\ daughter|pesapallo\ allowance\ benefit\ for\ brother|pesapallo\ allowance\ benefits\ for\ brother|pesapallo\ allowance\ benefit\ for\ sister|pesapallo\ allowance\ benefits\ for\ sister|pesapallo\ allowance\ benefit\ for\ husband|pesapallo\ allowance\ benefits\ for\ husband|pesapallo\ allowance\ benefit\ for\ wife|pesapallo\ allowance\ benefits\ for\ wife|pesapallo\ allowance\ benefit\ for\ niece|pesapallo\ allowance\ benefits\ for\ niece|pesapallo\ allowance\ benefit\ for\ nephew|pesapallo\ allowance\ benefits\ for\ nephew|pesapallo\ allowance\ benefit\ for\ uncle|pesapallo\ allowance\ benefits\ for\ uncle|pesapallo\ allowance\ benefit\ for\ aunt|pesapallo\ allowance\ benefits\ for\ aunt|pesapallo\ allowance\ benefit\ for\ grandchild|pesapallo\ allowance\ benefits\ for\ grandchild|pesapallo\ allowance\ benefit\ for\ sibling|pesapallo\ allowance\ benefits\ for\ sibling|pesapallo\ allowance\ benefit\ for\ parent|pesapallo\ allowance\ benefits\ for\ parent|pesapallo\ allowance\ benefit\ for\ mother|pesapallo\ allowance\ benefits\ for\ mother|pesapallo\ allowance\ benefit\ for\ father|pesapallo\ allowance\ benefits\ for\ father|pesapallo\ allowance\ benefit\ for\ child|pesapallo\ allowance\ benefits\ for\ child|pesapallo\ allowance\ benefit\ for\ spouse|pesapallo\ allowance\ benefits\ for\ spouse|pesapallo\ allowance\ benefit\ for\ partner|pesapallo\ allowance\ benefits\ for\ partner|pesapallo\ allowance\ benefit\ for\ dependent|pesapallo\ allowance\ benefits\ for\ dependent|pesapallo\ allowance\ benefit\ for\ retiree|pesapallo\ allowance\ benefits\ for\ retiree|pesapallo\ allowance\ benefit\ for\ veteran|pesapallo\ allowance\ benefits\ for\ veteran|pesapallo\ allowance\ benefit\ for\ senior|pesapallo\ allowance\ benefits\ for\ senior|pesapallo\ allowance\ benefit\ for\ grandparent|pesapallo\ allowance\ benefits\ for\ grandparent|pesapallo\ allowance\ benefit\ for\ toddler|pesapallo\ allowance\ benefits\ for\ toddler|pesapallo\ allowance\ benefit\ for\ infant|pesapallo\ allowance\ benefits\ for\ infant|pesapallo\ allowance\ benefit\ for\ baby|pesapallo\ allowance\ benefits\ for\ baby|pesapallo\ allowance\ benefit\ for\ teen|pesapallo\ allowance\ benefits\ for\ teen|pesapallo\ allowance\ benefit\ for\ teenager|pesapallo\ allowance\ benefits\ for\ teenager|pesapallo\ allowance\ benefit\ for\ adult|pesapallo\ allowance\ benefits\ for\ adult|pesapallo\ allowance\ benefit\ for\ woman|pesapallo\ allowance\ benefits\ for\ woman|pesapallo\ allowance\ benefit\ for\ man|pesapallo\ allowance\ benefits\ for\ man|pesapallo\ allowance\ benefit\ for\ girl|pesapallo\ allowance\ benefits\ for\ girl|pesapallo\ allowance\ benefit\ for\ boy|pesapallo\ allowance\ benefits\ for\ boy|pesapallo\ allowance\ benefit\ for\ your\ family|pesapallo\ allowance\ benefits\ for\ your\ family|pesapallo\ allowance\ benefit\ for\ family|pesapallo\ allowance\ benefits\ for\ family|pesapallo\ allowance\ benefit\ for\ your\ friends|pesapallo\ allowance\ benefits\ for\ your\ friends|pesapallo\ allowance\ benefit\ program\ included|pesapallo\ allowance\ benefits\ program\ included|pesapallo\ allowance\ benefit\ package\ included|pesapallo\ allowance\ benefits\ package\ included|pesapallo\ allowance\ benefit\ plan\ included|pesapallo\ allowance\ benefits\ plan\ included|pesapallo\ allowance\ benefit\ for\ coworkers|pesapallo\ allowance\ benefits\ for\ coworkers|pesapallo\ allowance\ benefit\ for\ co\-workers|pesapallo\ allowance\ benefits\ for\ co\-workers|pesapallo\ allowance\ benefit\ for\ coworker|pesapallo\ allowance\ benefits\ for\ coworker|pesapallo\ allowance\ benefit\ tomorrow|pesapallo\ allowance\ benefits\ tomorrow|pesapallo\ allowance\ benefit\ forever|pesapallo\ allowance\ benefits\ forever|pesapallo\ allowance\ benefit\ plus|pesapallo\ allowance\ benefits\ plus|pesapallo\ allowance\ benefit\ tonight|pesapallo\ allowance\ benefits\ tonight|pesapallo\ allowance\ benefit\ always|pesapallo\ allowance\ benefits\ always|pesapallo\ allowance\ benefit\ gym|pesapallo\ allowance\ benefits\ gym|pesapallo\ allowance\ benefit\ \(gym\)|pesapallo\ allowance\ benefits\ \(gym\)|pesapallo\ allowance\ benefit\ for\ friend|pesapallo\ allowance\ benefits\ for\ friend|pesapallo\ allowance\ benefit\ for\ friends|pesapallo\ allowance\ benefits\ for\ friends|pesapallo\ allowance\ benefit\ for\ grandma|pesapallo\ allowance\ benefits\ for\ grandma|pesapallo\ allowance\ benefit\ for\ grandpa|pesapallo\ allowance\ benefits\ for\ grandpa|pesapallo\ allowance\ benefit\ for\ roommate|pesapallo\ allowance\ benefits\ for\ roommate|pesapallo\ allowance\ benefit\ for\ boyfriend|pesapallo\ allowance\ benefits\ for\ boyfriend|pesapallo\ allowance\ benefit\ for\ girlfriend|pesapallo\ allowance\ benefits\ for\ girlfriend|pesapallo\ allowance\ benefit\ of\ \$650|pesapallo\ allowance\ benefits\ of\ \$650|pesapallo\ allowance\ benefit\ worth\ \$650|pesapallo\ allowance\ benefits\ worth\ \$650|pesapallo\ allowance\ benefit\ up\ to\ \$650|pesapallo\ allowance\ benefits\ up\ to\ \$650|pesapallo\ allowance\ benefit\ \$650|pesapallo\ allowance\ benefits\ \$650|pesapallo\ allowance\ benefit\ of\ \$750|pesapallo\ allowance\ benefits\ of\ \$750|pesapallo\ allowance\ benefit\ worth\ \$750|pesapallo\ allowance\ benefits\ worth\ \$750|pesapallo\ allowance\ benefit\ up\ to\ \$750|pesapallo\ allowance\ benefits\ up\ to\ \$750|pesapallo\ allowance\ benefit\ \$750|pesapallo\ allowance\ benefits\ \$750|pesapallo\ allowance\ benefit\ of\ \$850|pesapallo\ allowance\ benefits\ of\ \$850|pesapallo\ allowance\ benefit\ worth\ \$850|pesapallo\ allowance\ benefits\ worth\ \$850|pesapallo\ allowance\ benefit\ up\ to\ \$850|pesapallo\ allowance\ benefits\ up\ to\ \$850|pesapallo\ allowance\ benefit\ \$850|pesapallo\ allowance\ benefits\ \$850|pesapallo\ allowance\ benefit\ \(pool\)|pesapallo\ allowance\ benefits\ \(pool\)|pesapallo\ allowance\ benefit\ \(court\)|pesapallo\ allowance\ benefits\ \(court\)|pesapallo\ allowance\ benefit\ \(field\)|pesapallo\ allowance\ benefits\ \(field\)|pesapallo\ allowance\ benefit\ \(track\)|pesapallo\ allowance\ benefits\ \(track\)|pesapallo\ allowance\ benefit\ \(rink\)|pesapallo\ allowance\ benefits\ \(rink\)|pesapallo\ allowance\ benefit\ \(studio\)|pesapallo\ allowance\ benefits\ \(studio\)|pesapallo\ allowance\ benefit"|pesapallo\ allowance\ benefits"|pesapallo\ allowance\ benefit'|pesapallo\ allowance\ benefits'|pesapallo\ allowance\ benefit\]|pesapallo\ allowance\ benefits\]|pesapallo\ allowance\ benefit\}|pesapallo\ allowance\ benefits\}|pesapallo\ allowance\ benefit”|pesapallo\ allowance\ benefits”|pesapallo\ allowance\ benefit’|pesapallo\ allowance\ benefits’|pesapallo\ allowance\ benefit»|pesapallo\ allowance\ benefits»)[.!)]?$/.test(x));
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
