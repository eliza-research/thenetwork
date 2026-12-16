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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tango\ allowance\ benefit|tango\ allowance\ benefit\ program|tango\ allowance\ provided\ benefit|tango\ allowance\ allowance\ benefit|tango\ allowance\ stipend\ benefit|tango\ allowance\ coverage\ benefit|tango\ allowance\ perk\ benefit\ program|tango\ allowance\ access\ benefit\ program|tango\ allowance\ benefit\ provided|employee\ tango\ allowance\ benefit|tango\ allowance\ benefit\ program\ provided|tango\ allowance\ benefits|tango\ allowance\ benefit\ included|tango\ allowance\ benefit\ package|includes\ tango\ allowance\ benefit|free\ tango\ allowance\ benefit|tango\ allowance\ benefit\-program|tango\-allowance\ benefit\-program|tango\ allowance\ benefit\ plan|tango\ allowance\ benefit\ offered|tango\ allowance\ benefits\ program|tango\ allowance\-benefit|tango\-allowance\ benefit|tango\-allowance\-benefit|tango\ allowance\-benefit\ program|tango\ allowance\ benefits\ package|employee\ tango\ allowance\ benefits|tango\ allowance\ benefits\ included|tango\-allowance\ benefits|tango\ allowance\ benefits\ plan|tango\ allowance\ benefits\ offered|includes\ tango\ allowance\ benefits|free\ tango\ allowance\ benefits|a\ tango\ allowance\ benefit|the\ tango\ allowance\ benefit|\(tango\ allowance\ benefit\)|tango\ allowance\ benefit\?|tango\ allowance\ benefit:|tango–allowance\ benefit|a\ tango\ allowance\ benefits|the\ tango\ allowance\ benefits|free\ tango\ allowance\ benefits\ program|includes\ tango\ allowance\ benefit\ program|free\ tango\ allowance\ benefit\ program|tango\ allowance\ benefit\ available|tango\ allowance\ benefits\ available|our\ tango\ allowance\ benefit|with\ tango\ allowance\ benefit|tango\ allowance–benefit|tango\ allowance\ benefit\ for\ employees|tango\ allowance\ benefits\ for\ employees|tango\ allowance\ benefit\ for\ staff|tango\ allowance\ benefits\ for\ staff|tango\ allowance\ benefit\ for\ all\ staff|tango\ allowance\ benefits\ for\ all\ staff|tango—allowance\ benefit|tango\ allowance—benefit|tango—allowance\ benefits|tango\ allowance—benefits|tango–allowance\ benefits|tango\ allowance–benefits|tango\ allowance\-benefits|tango\-allowance\-benefits|tango\ allowance\-benefits\ program|tango\-allowance\ benefits\ program|tango\ allowance\ benefit\ for\ all\ employees|tango\ allowance\ benefits\ for\ all\ employees|tango\-allowance\ benefit\ program|tango\-allowance\ benefit\ plan|tango\-allowance\ benefits\ plan|tango\ allowance\ benefit\ programs|tango\ allowance\ benefits\ programs|tango\ allowance\ benefits\-program|tango–allowance\ benefit\ program|tango—allowance\ benefit\ program|a\ tango\ allowance\ benefit\ program|the\ tango\ allowance\ benefit\ program|a\ tango\ allowance\ benefits\ program|tango–allowance–benefit|tango–allowance–benefits|tango—allowance—benefit|tango\ allowance\ benefit\ for\ team|tango\ allowance\ benefits\ for\ team|tango\ allowance\ benefit\ for\ the\ team|tango\ allowance\ benefits\ for\ the\ team|including\ tango\ allowance\ benefit|including\ tango\ allowance\ benefits|includes\ a\ tango\ allowance\ benefit|includes\ the\ tango\ allowance\ benefit|including\ a\ tango\ allowance\ benefit|including\ the\ tango\ allowance\ benefit|your\ tango\ allowance\ benefit|tango\ allowance\ benefit\ packages|tango\ allowance\ benefit\ plans|tango\ allowance\ benefits\ packages|tango\ allowance\ benefits\ plans|tango\ allowance\ benefit\ for\ everyone|tango\ allowance\ benefits\ for\ everyone|tango\ allowance\ benefit\ for\ members|tango\ allowance\ benefit\ for\ workers|tango—allowance—benefits|tango\ allowance\ benefit\ for\ team\ members|tango\ allowance\ benefit\ for\ colleagues|tango\ allowance\ benefits\ for\ colleagues|tango\ allowance\ benefit\ for\ teammates|tango\ allowance\ benefits\ for\ teammates|tango\ allowance\ benefits\ for\ workers|tango\ allowance\ benefit\ for\ all\ workers|tango\ allowance\ benefit\ for\ personnel|tango\ allowance\ benefits\ for\ personnel|tango\ allowance\ benefits\ for\ all\ workers|tango\ allowance\ benefits\ for\ all\ members|tango\ allowance\ benefit\ for\ all\ members|tango\ allowance\ benefit\ program\ for\ employees|tango\ allowance\ benefits\ program\ for\ employees|tango\ allowance\ benefit\ plan\ for\ staff|tango\ allowance\ benefits\ plan\ for\ staff|tango\ allowance\ benefit\ program\ for\ staff|tango\ allowance\ benefit\ plan\ for\ employees|tango\ allowance\ benefits\ program\ for\ staff|tango\ allowance\ benefits\ plan\ for\ employees|tango\ allowance\ benefit\ for\ our\ staff|tango\ allowance\ benefits\ for\ our\ staff|tango\ allowance\ benefit\ for\ our\ team|tango\ allowance\ benefits\ for\ our\ team|tango\ allowance\ benefit\ for\ our\ employees|employee\ tango\ allowance\ benefit\ program|employee\ tango\ allowance\ benefits\ program|employee\ tango\ allowance\ benefit\ plan|employees\ tango\ allowance\ benefit\ program|staff\ tango\ allowance\ benefit\ program|monthly\ tango\ allowance\ benefit|monthly\ tango\ allowance\ benefits|monthly\ tango\ allowance\ benefit\ program|monthly\ tango\ allowance\ benefits\ program|monthly\ tango\ allowance\ benefit\ plan|monthly\ tango\ allowance\ benefits\ plan|free\ tango\ allowance\ benefit\ plan|free\ tango\ allowance\ benefits\ plan|tango\ allowance\ benefit\ plan\ provided|tango\ allowance\ benefits\ plan\ provided|tango\ allowance\ benefit\ package\ provided|our\ tango\ allowance\ benefits|tango\-allowance\ benefit\ for\ staff|tango\-allowance\ benefits\ for\ staff|tango\-allowance\ benefit\ for\ employees|tango\-allowance\ benefit\ for\ team|tango\-allowance\ benefit\ for\ all\ employees|tango\-allowance\ benefit\ for\ all\ staff|tango\ allowance\ benefit\ for\ contractors|tango\ allowance\ benefits\ for\ contractors|tango\ allowance\ benefit\ scheme|tango\ allowance\ benefits\ scheme|a\ tango\-allowance\-benefit|a\ tango\-allowance\ benefit|a\ tango\ allowance\-benefit|the\ tango\-allowance\-benefit|the\ tango\-allowance\ benefits|the\ tango\ allowance\-benefits|the\ tango\-allowance\-benefits|tango\-allowance\ benefits\ programs|tango\-allowance\-benefits\ programs|tango\ allowance\-benefits\ programs|annual\ tango\ allowance\ benefit|annual\ tango\ allowance\ benefits|annual\ tango\ allowance\ benefit\ program|annual\ tango\ allowance\ benefit\ plan|tango\ allowance\ benefit\ for\ interns|tango\ allowance\ benefits\ for\ interns|tango\ allowance\ benefit\ program\ for\ interns|generous\ tango\ allowance\ benefit|generous\ tango\ allowance\ benefits|tango\ allowance\ benefit\ for\ you|tango\ allowance\ benefits\ for\ you|with\ a\ tango\ allowance\ benefit|with\ a\ tango\ allowance\ benefits|tango\ allowance\ benefit\ program\ for\ team|tango\ allowance\ benefits\ program\ for\ team|tango\ allowance\ benefit\ plan\ for\ team|tango\ allowance\ benefits\ plan\ for\ team|tango\ allowance\ benefit\ program\ for\ the\ team|tango\ allowance\ benefit\ plan\ for\ the\ team|tango\ allowance\ benefit\ program\ for\ our\ team|tango\ allowance\ benefit\ plan\ for\ our\ team|tango\ allowance\ benefit\ package\ for\ team|tango\ allowance\ benefits\ package\ for\ team|tango\ allowance\ benefit\ programs\ for\ team|tango\ allowance\ benefit\ plans\ for\ team|tango\ allowance\ benefit\ for\ new\ hires|tango\ allowance\ benefits\ for\ new\ hires|tango\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ tango\ allowance\ benefit|quarterly\ tango\ allowance\ benefits|quarterly\ tango\ allowance\ benefit\ program|quarterly\ tango\ allowance\ benefit\ plan|tango\ allowances\ benefit|tango\ allowances\ benefits|tango\ allowance\ benefit\ monthly|tango\ allowance\ benefits\ monthly|wellness\ tango\ allowance\ benefit|tango\ allowance\ benefit\.\.\.|tango\ allowance\ benefit\ program\ for\ all\ employees|tango\ allowance\ benefit\ plan\ for\ all\ staff|tango\ allowance\ benefit\ package\ for\ employees|tango\ allowance\ benefit\ program\ for\ contractors|tango\ allowance\ benefit\ scheme\ for\ employees|tango\ allowance\ benefit\ for\ all\ team\ members|tango\ allowance\ benefit\ available\ for\ employees|tango\ allowance\ benefit\ included\ for\ staff|tango\ allowance\ benefit\ stipend|tango\ allowance\ benefit\ of\ \$100|tango\ allowance\ benefits\ program\ for\ all\ employees|tango\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ tango\ allowance\ benefit|free\ monthly\ tango\ allowance\ benefits|monthly\ free\ tango\ allowance\ benefit|free\ weekly\ tango\ allowance\ benefit|free\ annual\ tango\ allowance\ benefit|free\ quarterly\ tango\ allowance\ benefit|weekly\ tango\ allowance\ benefit|weekly\ tango\ allowance\ benefits|daily\ tango\ allowance\ benefit|daily\ tango\ allowance\ benefits|generous\ tango\ allowance\ benefit\ program|generous\ tango\ allowance\ benefits\ program|generous\ tango\ allowance\ benefit\ plan|generous\ tango\ allowance\ benefit\ package|monthly\ tango\ allowance\ benefit\ package|monthly\ tango\ allowance\ benefits\ package|annual\ tango\ allowance\ benefit\ package|quarterly\ tango\ allowance\ benefit\ package|weekly\ tango\ allowance\ benefit\ package|monthly\ tango\ allowance\ stipend\ benefit|tango\ allowance\ benefit\ entitlement|tango\ allowance\ benefits\ entitlement|tango\ allowance\ benefit\ offer|tango\ allowance\ benefits\ offer|tango\ allowance\ benefit\ perk|tango\ allowance\ benefits\ perk|tango\ allowance\ benefit\ available\ for\ staff|tango\ allowance\ benefit\ \(included\)|tango\ allowance\ benefits\ \(included\)|free\ tango\ allowance\ benefit\ for\ staff|free\ tango\ allowance\ benefits\ for\ staff|free\ tango\ allowance\ benefit\ for\ employees|free\ tango\ allowance\ benefits\ for\ employees|free\ tango\ allowance\ benefit\ for\ team|free\ tango\ allowance\ benefit\ for\ all\ staff|free\ tango\ allowance\ benefit\ for\ our\ staff|free\ tango\ allowance\ benefit\ for\ our\ team|our\ tango\ allowance\ benefit\ program|our\ tango\ allowance\ benefits\ program|our\ tango\ allowance\ benefit\ plan|our\ tango\ allowance\ benefits\ plan|our\ tango\ allowance\ benefit\ package|our\ tango\ allowance\ benefits\ package|your\ tango\ allowance\ benefit\ program|your\ tango\ allowance\ benefit\ plan|tango\ allowance\ benefit\ for\ remote\ staff|tango\ allowance\ benefits\ for\ remote\ staff|tango\ allowance\ benefit\ for\ remote\ employees|tango\ allowance\ benefits\ for\ remote\ employees|tango\ allowance\ benefit\ for\ remote\ team|tango\ allowance\ benefit\ for\ remote\ workers|tango\ allowance\ benefit\ for\ remote\ team\ members|remote\ tango\ allowance\ benefit|remote\ tango\ allowance\ benefits|remote\ tango\ allowance\ benefit\ program|tango\ allowance\ benefit\ for\ hybrid\ staff|tango\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ tango\ allowance\ benefit|tango\ allowance\ benefit\ for\ on\-site\ staff|staff\ tango\ allowance\ benefit|staff\ tango\ allowance\ benefits|tango\ allowance\ benefit\ schemes|tango\ allowance\ benefits\ schemes|tango\ allowance\ benefit\ of\ \$50|tango\ allowance\ benefits\ of\ \$50|tango\ allowance\ benefit\ of\ \$25|tango\ allowance\ benefit\ of\ \$200|monthly\ free\ tango\ allowance\ benefits|free\ monthly\ tango\ allowance\ benefit\ program|with\ tango\ allowance\ benefits|with\ the\ tango\ allowance\ benefit|with\ the\ tango\ allowance\ benefits|our\ tango\ allowance\ benefit\ for\ staff|our\ tango\ allowance\ benefits\ for\ staff|our\ tango\ allowance\ benefit\ for\ employees|our\ tango\ allowance\ benefit\ for\ team|your\ tango\ allowance\ benefit\ for\ staff|tango\ allowance\ benefits\ provided|tango\ allowance\ benefit\ provided\ for\ staff|weekly\ tango\ allowance\ benefit\ program|weekly\ tango\ allowance\ benefits\ program|weekly\ tango\ allowance\ benefit\ plan|daily\ tango\ allowance\ benefit\ program|tango\ allowance\ benefit\ for\ part\-timers|tango\ allowance\ benefits\ for\ part\-timers|tango\ allowance\ benefit\ for\ part\-time\ staff|tango\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ tango\ allowance\ benefit|complimentary\ tango\ allowance\ benefits|tango\ allowance\ benefit\ for\ vendors|tango\ allowance\ benefits\ for\ vendors|tango\ allowance\ benefit\ onsite|tango\ allowance\ benefits\ onsite|tango\ allowance\ benefit\ on\-site|tango\ allowance\ benefit\ for\ seasonal\ staff|tango\ allowance\ benefits\ for\ seasonal\ staff|tango\ allowance\ benefit\ for\ temporary\ staff|tango\ allowance\ benefits\ for\ temporary\ staff|tango\ allowance\ benefit\ for\ contract\ staff|tango\ allowance\ benefits\ for\ contract\ staff|tango\ allowance\ benefits\ for\ on\-site\ staff|tango\ allowance\ benefits\ for\ on\-site\ employees|tango\ allowance\ benefits\ for\ hybrid\ staff|tango\ allowance\ benefits\ for\ hybrid\ employees|tango\ allowance\ benefit\ for\ hybrid\ team|tango\ allowance\ benefits\ for\ hybrid\ team|tango\ allowance\ benefits\ for\ remote\ workers|tango\ allowance\ benefit\ for\ on\-site\ team|tango\ allowance\ benefits\ for\ on\-site\ team|tango\ allowance\ benefit\ for\ on\-site\ workers|tango\ allowance\ benefits\ for\ on\-site\ workers|tango\ allowance\ benefit\ included\ for\ everyone|tango\ allowance\ benefits\ included\ for\ everyone|tango\ allowance\ benefit\ \(free\)|tango\ allowance\ benefits\ \(free\)|tango\ allowance\ benefit\ for\ seasonal\ employees|tango\ allowance\ benefit\ for\ temporary\ employees|seasonal\ tango\ allowance\ benefit|temporary\ tango\ allowance\ benefit|tango\ allowance\ benefit\ for\ seasonal\ workers|tango\ allowance\ benefits\ for\ seasonal\ workers|tango\ allowance\ benefit\ for\ contract\ workers|tango\ allowance\ benefits\ for\ contract\ workers|tango\ allowance\ benefit\ for\ hybrid\ workers|tango\ allowance\ benefits\ for\ hybrid\ workers|tango\ allowance\ benefit\ options|tango\ allowance\ benefits\ options|tango\ allowance\ benefit\ option|tango\ allowance\ benefit\ for\ volunteers|tango\ allowance\ benefits\ for\ volunteers|tango\ allowance\ benefits\?|tango\ allowance\ benefits:|tango\ allowance\ benefits\.|tango\ allowance\ benefits!|tango\ allowance\ benefits\)|tango\ allowance\ benefit\ included\ for\ all|employees\ tango\ allowance\ benefit|employees\ tango\ allowance\ benefits|a\ tango\ allowance\ benefit\ for\ employees|a\ tango\ allowance\ benefit\ for\ staff|the\ tango\ allowance\ benefit\ for\ employees|the\ tango\ allowance\ benefit\ for\ staff|tango\ allowance\ benefit\ for\ the\ whole\ team|tango\ allowance\ benefits\ for\ the\ whole\ team|tango\ allowance\ benefit\ for\ everybody|tango\ allowance\ benefits\ for\ everybody|paid\ tango\ allowance\ benefit|paid\ tango\ allowance\ benefits|tango\ allowance\ benefit\ reimbursement|tango\ allowance\ benefits\ reimbursement|tango\ allowance\ benefit\ for\ new\ staff|tango\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ tango\ allowance\ benefit|includes\ generous\ tango\ allowance\ benefit|tango\ allowance\ benefit\ for\ new\ employees|tango\ allowance\ benefits\ for\ new\ employees|tango\ allowance\ benefit\ for\ all|tango\ allowance\ benefits\ for\ all|tango\ allowance\ benefit\ for\ the\ staff|tango\ allowance\ benefits\ for\ the\ staff|tango\ allowance\ benefit\ for\ the\ employees|tango\ allowance\ benefits\ for\ the\ employees|tango\ allowance\ benefit\ for\ people|tango\ allowance\ benefits\ for\ people|tango\ allowance\ benefit\ for\ the\ office|tango\ allowance\ benefits\ for\ the\ office|offers\ tango\ allowance\ benefit|offers\ tango\ allowance\ benefits|tango\ allowance\ benefit\ at\ no\ cost|tango\ allowance\ benefits\ at\ no\ cost|tango\ allowance\ benefit\ annually|tango\ allowance\ benefits\ annually|tango\ allowance\ benefit\ yearly|tango\ allowance\ benefits\ yearly|tango\ allowance\ benefit\ for\ staff\ members|tango\ allowance\ benefits\ for\ staff\ members|tango\ allowance\ benefit\ of\ \$75|tango\ allowance\ benefit\ of\ \$150|tango\ allowance\ benefit\ of\ \$1000|yearly\ tango\ allowance\ benefit|yearly\ tango\ allowance\ benefits|we\ offer\ a\ tango\ allowance\ benefit|we\ offer\ tango\ allowance\ benefit|tango\ allowance\ benefit\ applies|tango\ allowance\ benefits\ apply|tango\ allowance\ benefit\ eligibility|tango\ allowance\ benefits\ eligibility|tango\ allowance\ benefit\ for\ freelancers|tango\ allowance\ benefits\ for\ freelancers|tango\ allowance\ benefit\ for\ gig\ workers|tango\ allowance\ benefit\ for\ shift\ workers|tango\ allowance\ benefit\ for\ night\ staff|tango\ allowance\ benefit\ for\ weekend\ staff|tango\ allowance\ benefit\ for\ hourly\ staff|tango\ allowance\ benefit\ for\ managers|tango\ allowance\ benefit\ for\ directors|tango\ allowance\ benefit\ for\ drivers|tango\ allowance\ benefit\ for\ nurses|tango\ allowance\ benefit\ for\ trainees|tango\ allowance\ benefit\ for\ part\-time\ workers|tango\ allowance\ benefits\ for\ part\-time\ workers|tango\ allowance\ benefit\ for\ full\-time\ workers|tango\ allowance\ benefits\ for\ full\-time\ workers|tango\ allowance\ benefit\ for\ our\ contractors|tango\ allowance\ benefits\ for\ our\ contractors|tango\ allowance\ benefit\ of\ \$250|tango\ allowance\ benefit\ of\ \$300|tango\ allowance\ benefit\ worth\ \$100|tango\ allowance\ benefit\ worth\ \$500|tango\ allowance\ benefit\ up\ to\ \$100|tango\ allowance\ benefits\ up\ to\ \$100|tango\ allowance\ benefit\ \(monthly\)|tango\ allowance\ benefits\ \(monthly\)|tango\ allowance\ benefit\ \(remote\)|tango\ allowance\ benefit\ \(for\ employees\)|tango\ allowance\ benefit\ subsidy|tango\ allowance\ benefit\ discount|tango\ allowance\ benefit\ voucher|subsidized\ tango\ allowance\ benefit|subsidized\ tango\ allowance\ benefits|company\ tango\ allowance\ benefit|company\ tango\ allowance\ benefits|tango\ allowance\ benefit\ –\ program|tango\ allowance\ benefit\ –\ included|tango\ allowance\ benefit!!|tango\ allowance\ benefits!!|tango\ allowance\ benefit!\?|tango\ allowance\ benefit\ for\ students|tango\ allowance\ benefits\ for\ students|tango\ allowance\ benefit\ for\ learners|tango\ allowance\ benefits\ for\ learners|tango\ allowance\ benefit\ for\ pupils|tango\ allowance\ benefit\ for\ teachers|tango\ allowance\ benefit\ for\ parents|tango\ allowance\ benefit\ for\ graduates|tango\ allowance\ benefit\ for\ alumni|tango\ allowance\ benefit\ for\ a\ student|student\ tango\ allowance\ benefit|student\ tango\ allowance\ benefits|tango\ allowance\ benefit\ credit|tango\ allowance\ benefits\ credit|tango\ allowance\ benefit\ credits|tango\ allowance\ benefit\ worth\ \$250|tango\ allowance\ benefits\ worth\ \$250|tango\ allowance\ benefit\ worth\ \$50|tango\ allowance\ benefit\ worth\ \$200|tango\ allowance\ benefit\ worth\ \$75|tango\ allowance\ benefit\ worth\ \$150|tango\ allowance\ benefit\ of\ \$500|tango\ allowance\ benefits\ of\ \$500|tango\ allowance\ benefit\ up\ to\ \$250|tango\ allowance\ benefits\ up\ to\ \$250|tango\ allowance\ benefit\ allowance|tango\ allowance\ benefits\ allowance|tango\ allowance\ benefit\ cashback|tango\ allowance\ benefit\ rebate|tango\ allowance\ benefit\ refund|tango\ allowance\ benefit\-programs|tango\ allowance\ benefits\-programs|tango\ allowance\ benefit\-plans|tango\ allowance\ benefit\-packages|tango\ allowance\ benefit–program|tango\ allowance\ benefit–programs|tango\ allowance\ benefit–plan|tango\ allowance\ benefit–plans|tango\ allowance\ benefit–package|tango\ allowance\ benefit–packages|tango\ allowance\ benefits–program|tango\ allowance\ benefits–programs|tango\ allowance\ benefit—program|tango\ allowance\ benefit—programs|tango\ allowance\ benefit—plan|tango\ allowance\ benefit—package|tango\ allowance\ benefit\ \(staff\)|tango\ allowance\ benefits\ \(staff\)|tango\ allowance\ benefit\ \(employees\)|tango\ allowance\ benefit\ \(team\)|tango\ allowance\ benefit\ \(all\ staff\)|tango\ allowance\ benefit\ \(everyone\)|tango\ allowance\ benefit\ \(for\ staff\)|no\ tango\ allowance\ benefit|no\ tango\ allowance\ benefits|tango\ allowance\ benefit\ policy|tango\ allowance\ benefits\ policy|tango\ allowance\ benefit\ policies|tango\ allowance\ benefits–plan|tango\ allowance\ benefits–plans|tango\ allowance\ benefits–package|tango\ allowance\ benefits–packages|tango\ allowance\ benefits—program|tango\ allowance\ benefits—programs|tango\ allowance\ benefits—plan|tango\ allowance\ benefits—plans|tango\ allowance\ benefits—package|tango\ allowance\ benefits—packages|tango\ allowance\ benefit—plans|tango\ allowance\ benefit—packages|tango\ allowance\ benefit\-perk|tango\ allowance\ benefit\-perks|tango\ allowance\ benefits\-perk|tango\ allowance\ benefit\-scheme|tango\ allowance\ benefit\-schemes|tango\ allowance\ benefit\-option|tango\ allowance\ benefit\-options|tango\ allowance\ benefit\-policy|tango\ allowance\ benefit\-policies|tango\ allowance\ benefit\-entitlement|tango\ allowance\ benefit\-reimbursement|tango\ allowance\ benefit\-stipend|tango\ allowance\ benefit\-allowance|a\ tango\ allowance\ benefit\ plan|a\ tango\ allowance\ benefit\ plans|a\ tango\ allowance\ benefit\ package|a\ tango\ allowance\ benefit\ packages|a\ tango\ allowance\ benefits\ plan|a\ tango\ allowance\ benefits\ package|a\ tango\ allowance\ benefit\ perk|a\ tango\ allowance\ benefit\ scheme|a\ tango\ allowance\ benefit\ policy|the\ tango\ allowance\ benefit\ plan|the\ tango\ allowance\ benefit\ package|the\ tango\ allowance\ benefits\ plan|the\ tango\ allowance\ benefits\ package|the\ tango\ allowance\ benefit\ perk|the\ tango\ allowance\ benefit\ scheme|tango\ allowance\ benefit\ today|tango\ allowance\ benefits\ today|tango\ allowance\ benefit\ now|tango\ allowance\ benefits\ now|tango\ allowance\ benefit\ plan\ today|tango\ allowance\ benefit\ program\ today|tango\ allowance\ benefit\ of\ \$400|tango\ allowance\ benefits\ of\ \$400|tango\ allowance\ benefit\ worth\ \$400|tango\ allowance\ benefits\ worth\ \$400|tango\ allowance\ benefit\ up\ to\ \$400|tango\ allowance\ benefits\ up\ to\ \$400|tango\ allowance\ benefit\ of\ \$600|tango\ allowance\ benefits\ of\ \$600|tango\ allowance\ benefit\ worth\ \$600|tango\ allowance\ benefits\ worth\ \$600|tango\ allowance\ benefit\ up\ to\ \$600|tango\ allowance\ benefits\ up\ to\ \$600|tango\ allowance\ benefit\ of\ \$800|tango\ allowance\ benefits\ of\ \$800|tango\ allowance\ benefit\ worth\ \$800|tango\ allowance\ benefits\ worth\ \$800|tango\ allowance\ benefit\ up\ to\ \$800|tango\ allowance\ benefits\ up\ to\ \$800|tango\ allowance\ benefit\ for\ dads|tango\ allowance\ benefits\ for\ dads|tango\ allowance\ benefit\ for\ fathers|tango\ allowance\ benefits\ for\ fathers|tango\ allowance\ benefits\ for\ parents|tango\ allowance\ benefit\ for\ crew|tango\ allowance\ benefits\ for\ crew|tango\ allowance\ benefit\ for\ aides|tango\ allowance\ benefits\ for\ aides|tango\ allowance\ benefit\ for\ temps|tango\ allowance\ benefits\ for\ temps|tango\ allowance\ benefit\ for\ helpers|tango\ allowance\ benefits\ for\ helpers|tango\ allowance\ benefit\ for\ apprentices|tango\ allowance\ benefits\ for\ apprentices|tango\ allowance\ benefit\ for\ applicants|tango\ allowance\ benefits\ for\ applicants|tango\ allowance\ benefit\ for\ candidates|tango\ allowance\ benefits\ for\ candidates|tango\ allowance\ benefit\ for\ executives|tango\ allowance\ benefits\ for\ executives|tango\ allowance\ benefit\ bonus|tango\ allowance\ benefits\ bonus|tango\ allowance\ benefit\ grant|tango\ allowance\ benefits\ grant|tango\ allowance\ benefit\ points|tango\ allowance\ benefits\ points|tango\ allowance\ benefit\ reward|tango\ allowance\ benefits\ reward|tango\ allowance\ benefit\ coverage|tango\ allowance\ benefits\ coverage|tango\ allowance\ benefit\ fund|tango\ allowance\ benefits\ fund|tango\ allowance\ benefit\ support|tango\ allowance\ benefits\ support|additional\ tango\ allowance\ benefit|additional\ tango\ allowance\ benefits|extra\ tango\ allowance\ benefit|extra\ tango\ allowance\ benefits|tango\ allowance\ benefit\ \$400|tango\ allowance\ benefits\ \$400|tango\ allowance\ benefit\ \$600|tango\ allowance\ benefits\ \$600|tango\ allowance\ benefit\ \$800|tango\ allowance\ benefits\ \$800|tango\ allowance\ benefit\ \$900|tango\ allowance\ benefits\ \$900|tango\ allowance\ benefit\ of\ \$900|tango\ allowance\ benefits\ of\ \$900|tango\ allowance\ benefit\ worth\ \$900|tango\ allowance\ benefits\ worth\ \$900|tango\ allowance\ benefit\ up\ to\ \$900|tango\ allowance\ benefits\ up\ to\ \$900|tango\ allowance\ benefit\ for\ moms|tango\ allowance\ benefits\ for\ moms|tango\ allowance\ benefit\ for\ mothers|tango\ allowance\ benefits\ for\ mothers|tango\ allowance\ benefit\ for\ kids|tango\ allowance\ benefits\ for\ kids|tango\ allowance\ benefit\ for\ children|tango\ allowance\ benefits\ for\ children|tango\ allowance\ benefit\ for\ seniors|tango\ allowance\ benefits\ for\ seniors|tango\ allowance\ benefit\ for\ retirees|tango\ allowance\ benefits\ for\ retirees|tango\ allowance\ benefit\ for\ veterans|tango\ allowance\ benefits\ for\ veterans|tango\ allowance\ benefit\ for\ spouses|tango\ allowance\ benefits\ for\ spouses|tango\ allowance\ benefit\ for\ partners|tango\ allowance\ benefits\ for\ partners|tango\ allowance\ benefit\ for\ families|tango\ allowance\ benefits\ for\ families|tango\ allowance\ benefit\ for\ dependents|tango\ allowance\ benefits\ for\ dependents|tango\ allowance\ benefit\ card|tango\ allowance\ benefits\ card|tango\ allowance\ benefit\ pass|tango\ allowance\ benefits\ pass|tango\ allowance\ benefit\ access|tango\ allowance\ benefits\ access|tango\ allowance\ benefit\ entry|tango\ allowance\ benefits\ entry|tango\ allowance\ benefit\ \$1000|tango\ allowance\ benefits\ \$1000|tango\ allowance\ benefit\ worth\ \$1000|tango\ allowance\ benefits\ worth\ \$1000|tango\ allowance\ benefit\ up\ to\ \$1000|tango\ allowance\ benefits\ up\ to\ \$1000|tango\ allowance\ benefit\ \$125|tango\ allowance\ benefits\ \$125|tango\ allowance\ benefit\ \$175|tango\ allowance\ benefits\ \$175|tango\ allowance\ benefit\ for\ grandparents|tango\ allowance\ benefits\ for\ grandparents|tango\ allowance\ benefit\ for\ toddlers|tango\ allowance\ benefits\ for\ toddlers|tango\ allowance\ benefit\ for\ infants|tango\ allowance\ benefits\ for\ infants|tango\ allowance\ benefit\ for\ babies|tango\ allowance\ benefits\ for\ babies|tango\ allowance\ benefit\ for\ teens|tango\ allowance\ benefits\ for\ teens|tango\ allowance\ benefit\ for\ teenagers|tango\ allowance\ benefits\ for\ teenagers|tango\ allowance\ benefit\ for\ adults|tango\ allowance\ benefits\ for\ adults|tango\ allowance\ benefit\ for\ women|tango\ allowance\ benefits\ for\ women|tango\ allowance\ benefit\ for\ men|tango\ allowance\ benefits\ for\ men|tango\ allowance\ benefit\ for\ girls|tango\ allowance\ benefits\ for\ girls|tango\ allowance\ benefit\ for\ boys|tango\ allowance\ benefits\ for\ boys|tango\ allowance\ benefit\ ticket|tango\ allowance\ benefits\ ticket|tango\ allowance\ benefits\ voucher|tango\ allowance\ benefit\ membership|tango\ allowance\ benefits\ membership|tango\ allowance\ benefit\ subscription|tango\ allowance\ benefits\ subscription|tango\ allowance\ benefit\ \$1500|tango\ allowance\ benefits\ \$1500|tango\ allowance\ benefit\ worth\ \$1500|tango\ allowance\ benefits\ worth\ \$1500|tango\ allowance\ benefit\ up\ to\ \$1500|tango\ allowance\ benefits\ up\ to\ \$1500|tango\ allowance\ benefit\ \$225|tango\ allowance\ benefits\ \$225|tango\ allowance\ benefit\ \$275|tango\ allowance\ benefits\ \$275|tango\ allowance\ benefit\ is\ included|tango\ allowance\ benefits\ are\ included|tango\ allowance\ benefit\ is\ provided|tango\ allowance\ benefits\ are\ provided|tango\ allowance\ benefit\ \-\ included|tango\ allowance\ benefits\ \-\ included|tango\ allowance\ benefit\ \-\ provided|tango\ allowance\ benefits\ \-\ provided|a\ monthly\ tango\ allowance\ benefit|a\ monthly\ tango\ allowance\ benefits|the\ monthly\ tango\ allowance\ benefit|tango\ allowance\ benefit\ per\ month|tango\ allowance\ benefits\ per\ month|tango\ allowance\ benefit\ per\ year|tango\ allowance\ benefits\ per\ year|tango\ allowance\ benefit\ \(worth\ \$100\)|tango\ allowance\ benefits\ \(worth\ \$100\)|tango\ allowance\ benefit\ \&\ more|tango\ allowance\ benefits\ \&\ more|tango\ allowance\ benefit\ from\ day\ one|tango\ allowance\ benefits\ from\ day\ one|tango\ allowance\ benefit\ for\ every\ employee|tango\ allowance\ benefits\ for\ every\ employee|tango\ allowance\ benefit\ for\ each\ employee|tango\ allowance\ benefits\ for\ each\ employee|tango\ allowance\ benefit\ for\ every\ worker|tango\ allowance\ benefits\ for\ every\ worker|tango\ allowance\ benefit\ for\ each\ worker|tango\ allowance\ benefits\ for\ each\ worker|tango\ allowance\ benefit\ for\ employee|tango\ allowance\ benefits\ for\ employee|tango\ allowance\ benefit\ for\ worker|tango\ allowance\ benefits\ for\ worker|tango\ allowance\ benefit\ for\ all\ the\ staff|tango\ allowance\ benefits\ for\ all\ the\ staff|tango\ allowance\ benefit\ for\ all\ the\ employees|tango\ allowance\ benefits\ for\ all\ the\ employees|tango\ allowance\ benefit\ perks|tango\ allowance\ benefits\ perks|tango\ allowance\ benefit\ weekly|tango\ allowance\ benefits\ weekly|tango\ allowance\ benefit\ \$700|tango\ allowance\ benefits\ \$700|tango\ allowance\ benefit\ \$500|tango\ allowance\ benefits\ \$500|tango\ allowance\ benefit\ worth\ \$950|tango\ allowance\ benefits\ worth\ \$950|tango\ allowance\ benefit\ worth\ \$700|tango\ allowance\ benefits\ worth\ \$700|tango\ allowance\ benefit\ up\ to\ \$700|tango\ allowance\ benefits\ up\ to\ \$700|tango\ allowance\ benefit\ for\ sons|tango\ allowance\ benefits\ for\ sons|tango\ allowance\ benefit\ for\ daughters|tango\ allowance\ benefits\ for\ daughters|tango\ allowance\ benefit\ for\ siblings|tango\ allowance\ benefits\ for\ siblings|tango\ allowance\ benefit\ for\ brothers|tango\ allowance\ benefits\ for\ brothers|tango\ allowance\ benefit\ for\ sisters|tango\ allowance\ benefits\ for\ sisters|tango\ allowance\ benefit\ for\ husbands|tango\ allowance\ benefits\ for\ husbands|tango\ allowance\ benefit\ for\ wives|tango\ allowance\ benefits\ for\ wives|tango\ allowance\ benefit\ for\ grandchildren|tango\ allowance\ benefits\ for\ grandchildren|tango\ allowance\ benefit\ for\ nieces|tango\ allowance\ benefits\ for\ nieces|tango\ allowance\ benefit\ for\ nephews|tango\ allowance\ benefits\ for\ nephews|tango\ allowance\ benefit\ for\ uncles|tango\ allowance\ benefits\ for\ uncles|tango\ allowance\ benefit\ for\ aunts|tango\ allowance\ benefits\ for\ aunts|tango\ allowance\ benefit\ for\ cousins|tango\ allowance\ benefits\ for\ cousins|tango\ allowance\ benefit\ wallet|tango\ allowance\ benefits\ wallet|tango\ allowance\ benefit\ gift|tango\ allowance\ benefits\ gift|tango\ allowance\ benefit\ coupon|tango\ allowance\ benefits\ coupon|tango\ allowance\ benefit\ deal|tango\ allowance\ benefits\ deal|tango\ allowance\ benefit\ credit\ card|tango\ allowance\ benefits\ credit\ card|tango\ allowance\ benefit\ gift\ card|tango\ allowance\ benefits\ gift\ card|tango\ allowance\ benefit\ \$2000|tango\ allowance\ benefits\ \$2000|tango\ allowance\ benefit\ worth\ \$2000|tango\ allowance\ benefits\ worth\ \$2000|tango\ allowance\ benefit\ up\ to\ \$2000|tango\ allowance\ benefits\ up\ to\ \$2000|tango\ allowance\ benefit\ \$325|tango\ allowance\ benefits\ \$325|tango\ allowance\ benefit\ \$375|tango\ allowance\ benefits\ \$375|tango\ allowance\ benefit…|tango\ allowance\ benefits…|tango\ allowance\ benefit\ …|tango\ allowance\ benefits\ …|tango\ allowance\ benefit\-|tango\ allowance\ benefits\-|tango\ allowance\ benefit\ \-|tango\ allowance\ benefits\ \-|tango\ allowance\ benefit–|tango\ allowance\ benefits–|tango\ allowance\ benefit—|tango\ allowance\ benefits—|tango\ allowance\ benefit\ wallet\ for\ employees|tango\ allowance\ benefits\ wallet\ for\ employees|tango\ allowance\ benefit\ wallet\ for\ staff|tango\ allowance\ benefits\ wallet\ for\ staff|tango\ allowance\ benefit\ for\ in\-laws|tango\ allowance\ benefits\ for\ in\-laws|tango\ allowance\ benefit\ for\ stepchildren|tango\ allowance\ benefits\ for\ stepchildren|tango\ allowance\ benefit\ for\ stepkids|tango\ allowance\ benefits\ for\ stepkids|tango\ allowance\ benefit\ for\ foster\ children|tango\ allowance\ benefits\ for\ foster\ children|tango\ allowance\ benefit\ for\ adopted\ children|tango\ allowance\ benefits\ for\ adopted\ children|tango\ allowance\ benefit\ for\ godchildren|tango\ allowance\ benefits\ for\ godchildren|tango\ allowance\ benefit\ for\ grandsons|tango\ allowance\ benefits\ for\ grandsons|tango\ allowance\ benefit\ for\ granddaughters|tango\ allowance\ benefits\ for\ granddaughters|tango\ allowance\ benefit\ for\ great\-grandchildren|tango\ allowance\ benefits\ for\ great\-grandchildren|tango\ allowance\ benefit\ for\ parents\-in\-law|tango\ allowance\ benefits\ for\ parents\-in\-law|tango\ allowance\ benefit\ for\ mothers\-in\-law|tango\ allowance\ benefits\ for\ mothers\-in\-law|tango\ allowance\ benefit\ for\ fathers\-in\-law|tango\ allowance\ benefits\ for\ fathers\-in\-law|tango\ allowance\ benefit\ for\ sisters\-in\-law|tango\ allowance\ benefits\ for\ sisters\-in\-law|tango\ allowance\ benefit\ for\ brothers\-in\-law|tango\ allowance\ benefits\ for\ brothers\-in\-law|tango\ allowance\ benefit\ check|tango\ allowance\ benefits\ check|tango\ allowance\ benefit\ payout|tango\ allowance\ benefits\ payout|tango\ allowance\ benefit\ app|tango\ allowance\ benefits\ app|tango\ allowance\ benefit\ portal|tango\ allowance\ benefits\ portal|tango\ allowance\ benefit\ account|tango\ allowance\ benefits\ account|tango\ allowance\ benefit\ balance|tango\ allowance\ benefits\ balance|tango\ allowance\ benefit\ \$2500|tango\ allowance\ benefits\ \$2500|tango\ allowance\ benefit\ worth\ \$2500|tango\ allowance\ benefits\ worth\ \$2500|tango\ allowance\ benefit\ up\ to\ \$2500|tango\ allowance\ benefits\ up\ to\ \$2500|tango\ allowance\ benefit\ \$100|tango\ allowance\ benefits\ \$100|tango\ allowance\ benefit\ \$425|tango\ allowance\ benefits\ \$425|tango\ allowance\ benefit\ \$475|tango\ allowance\ benefits\ \$475|tango\ allowance\ benefit\ each\ month|tango\ allowance\ benefits\ each\ month|tango\ allowance\ benefit\ every\ month|tango\ allowance\ benefits\ every\ month|tango\ allowance\ benefit\ each\ year|tango\ allowance\ benefits\ each\ year|tango\ allowance\ benefit\ every\ year|tango\ allowance\ benefits\ every\ year|tango\ allowance\ benefit\ each\ week|tango\ allowance\ benefits\ each\ week|tango\ allowance\ benefit\ every\ week|tango\ allowance\ benefits\ every\ week|tango\ allowance\ benefit\ each\ day|tango\ allowance\ benefits\ each\ day|tango\ allowance\ benefit\ every\ day|tango\ allowance\ benefits\ every\ day|tango\ allowance\ benefit\ per\ week|tango\ allowance\ benefits\ per\ week|tango\ allowance\ benefit\ per\ day|tango\ allowance\ benefits\ per\ day|tango\ allowance\ benefit;|tango\ allowance\ benefits;|tango\ allowance\ benefit,|tango\ allowance\ benefits,|tango\ allowance\ benefit\ check\ for\ employees|tango\ allowance\ benefits\ check\ for\ employees|tango\ allowance\ benefit\ account\ for\ staff|tango\ allowance\ benefits\ account\ for\ staff|free\ tango\ allowance\ benefits\ for\ all\ staff|free\ tango\ allowance\ benefit\ for\ all\ employees|free\ tango\ allowance\ benefits\ for\ all\ employees|free\ tango\ allowance\ benefits\ for\ team|free\ tango\ allowance\ benefit\ for\ volunteers|free\ tango\ allowance\ benefits\ for\ volunteers|free\ tango\ allowance\ benefit\ for\ workers|free\ tango\ allowance\ benefits\ for\ workers|free\ tango\ allowance\ benefit\ for\ everyone|free\ tango\ allowance\ benefits\ for\ everyone|free\ tango\ allowance\ benefit\ for\ team\ members|free\ tango\ allowance\ benefits\ for\ team\ members|free\ tango\ allowance\ benefit\ for\ colleagues|free\ tango\ allowance\ benefits\ for\ colleagues|includes\ tango\ allowance\ benefit\ for\ staff|includes\ tango\ allowance\ benefits\ for\ staff|includes\ tango\ allowance\ benefit\ for\ employees|includes\ tango\ allowance\ benefits\ for\ employees|includes\ tango\ allowance\ benefit\ for\ all\ staff|includes\ tango\ allowance\ benefits\ for\ all\ staff|includes\ tango\ allowance\ benefit\ for\ all\ employees|includes\ tango\ allowance\ benefits\ for\ all\ employees|includes\ tango\ allowance\ benefit\ for\ team|includes\ tango\ allowance\ benefits\ for\ team|includes\ tango\ allowance\ benefit\ for\ volunteers|includes\ tango\ allowance\ benefits\ for\ volunteers|includes\ tango\ allowance\ benefit\ for\ workers|includes\ tango\ allowance\ benefits\ for\ workers|includes\ tango\ allowance\ benefit\ for\ everyone|includes\ tango\ allowance\ benefits\ for\ everyone|includes\ tango\ allowance\ benefit\ for\ team\ members|includes\ tango\ allowance\ benefits\ for\ team\ members|includes\ tango\ allowance\ benefit\ for\ colleagues|includes\ tango\ allowance\ benefits\ for\ colleagues|with\ tango\ allowance\ benefit\ for\ staff|with\ tango\ allowance\ benefits\ for\ staff|with\ tango\ allowance\ benefit\ for\ employees|with\ tango\ allowance\ benefits\ for\ employees|with\ tango\ allowance\ benefit\ for\ all\ staff|with\ tango\ allowance\ benefits\ for\ all\ staff|with\ tango\ allowance\ benefit\ for\ all\ employees|with\ tango\ allowance\ benefits\ for\ all\ employees|with\ tango\ allowance\ benefit\ for\ team|with\ tango\ allowance\ benefits\ for\ team|with\ tango\ allowance\ benefit\ for\ volunteers|with\ tango\ allowance\ benefits\ for\ volunteers|with\ tango\ allowance\ benefit\ for\ workers|with\ tango\ allowance\ benefits\ for\ workers|with\ tango\ allowance\ benefit\ for\ everyone|with\ tango\ allowance\ benefits\ for\ everyone|with\ tango\ allowance\ benefit\ for\ team\ members|with\ tango\ allowance\ benefits\ for\ team\ members|with\ tango\ allowance\ benefit\ for\ colleagues|with\ tango\ allowance\ benefits\ for\ colleagues|our\ tango\ allowance\ benefits\ for\ employees|our\ tango\ allowance\ benefit\ for\ all\ staff|our\ tango\ allowance\ benefits\ for\ all\ staff|our\ tango\ allowance\ benefit\ for\ all\ employees|our\ tango\ allowance\ benefits\ for\ all\ employees|our\ tango\ allowance\ benefits\ for\ team|our\ tango\ allowance\ benefit\ for\ volunteers|our\ tango\ allowance\ benefits\ for\ volunteers|our\ tango\ allowance\ benefit\ for\ workers|our\ tango\ allowance\ benefits\ for\ workers|our\ tango\ allowance\ benefit\ for\ everyone|our\ tango\ allowance\ benefits\ for\ everyone|our\ tango\ allowance\ benefit\ for\ team\ members|our\ tango\ allowance\ benefits\ for\ team\ members|our\ tango\ allowance\ benefit\ for\ colleagues|our\ tango\ allowance\ benefits\ for\ colleagues|your\ tango\ allowance\ benefits\ for\ staff|your\ tango\ allowance\ benefit\ for\ employees|your\ tango\ allowance\ benefits\ for\ employees|your\ tango\ allowance\ benefit\ for\ all\ staff|your\ tango\ allowance\ benefits\ for\ all\ staff|your\ tango\ allowance\ benefit\ for\ all\ employees|your\ tango\ allowance\ benefits\ for\ all\ employees|your\ tango\ allowance\ benefit\ for\ team|your\ tango\ allowance\ benefits\ for\ team|your\ tango\ allowance\ benefit\ for\ volunteers|your\ tango\ allowance\ benefits\ for\ volunteers|your\ tango\ allowance\ benefit\ for\ workers|your\ tango\ allowance\ benefits\ for\ workers|your\ tango\ allowance\ benefit\ for\ everyone|your\ tango\ allowance\ benefits\ for\ everyone|your\ tango\ allowance\ benefit\ for\ team\ members|your\ tango\ allowance\ benefits\ for\ team\ members|your\ tango\ allowance\ benefit\ for\ colleagues|your\ tango\ allowance\ benefits\ for\ colleagues|tango\ allowance\ benefit\ for\ widows|tango\ allowance\ benefits\ for\ widows|tango\ allowance\ benefit\ for\ widowers|tango\ allowance\ benefits\ for\ widowers|tango\ allowance\ benefit\ for\ orphans|tango\ allowance\ benefits\ for\ orphans|tango\ allowance\ benefit\ for\ foster\ parents|tango\ allowance\ benefits\ for\ foster\ parents|tango\ allowance\ benefit\ for\ single\ parents|tango\ allowance\ benefits\ for\ single\ parents|tango\ allowance\ benefit\ for\ new\ parents|tango\ allowance\ benefits\ for\ new\ parents|tango\ allowance\ benefit\ for\ expecting\ mothers|tango\ allowance\ benefits\ for\ expecting\ mothers|tango\ allowance\ benefit\ for\ pregnant\ women|tango\ allowance\ benefits\ for\ pregnant\ women|tango\ allowance\ benefit\ helpline|tango\ allowance\ benefits\ helpline|tango\ allowance\ benefit\ hotline|tango\ allowance\ benefits\ hotline|tango\ allowance\ benefit\ center|tango\ allowance\ benefits\ center|tango\ allowance\ benefit\ centre|tango\ allowance\ benefits\ centre|tango\ allowance\ benefit\ office|tango\ allowance\ benefits\ office|tango\ allowance\ benefit\ desk|tango\ allowance\ benefits\ desk|tango\ allowance\ benefit\ line|tango\ allowance\ benefits\ line|tango\ allowance\ benefit\ \$3000|tango\ allowance\ benefits\ \$3000|tango\ allowance\ benefit\ worth\ \$3000|tango\ allowance\ benefits\ worth\ \$3000|tango\ allowance\ benefit\ up\ to\ \$3000|tango\ allowance\ benefits\ up\ to\ \$3000|tango\ allowance\ benefit\ \$525|tango\ allowance\ benefits\ \$525|tango\ allowance\ benefit\ \$575|tango\ allowance\ benefits\ \$575|tango\ allowance\ benefit\ twice\ a\ month|tango\ allowance\ benefits\ twice\ a\ month|tango\ allowance\ benefit\ twice\ a\ year|tango\ allowance\ benefits\ twice\ a\ year|tango\ allowance\ benefit\ once\ a\ month|tango\ allowance\ benefits\ once\ a\ month|tango\ allowance\ benefit\ once\ a\ year|tango\ allowance\ benefits\ once\ a\ year|tango\ allowance\ benefit\.\.|tango\ allowance\ benefits\.\.|free\ tango\-allowance\ benefit|free\ tango\-allowance\ benefits|includes\ tango\-allowance\ benefit|includes\ tango\-allowance\ benefits|with\ tango\-allowance\ benefit|with\ tango\-allowance\ benefits|our\ tango\-allowance\ benefit|our\ tango\-allowance\ benefits|your\ tango\-allowance\ benefit|your\ tango\-allowance\ benefits|a\ tango\-allowance\ benefits|the\ tango\-allowance\ benefit|monthly\ tango\-allowance\ benefit|monthly\ tango\-allowance\ benefits|annual\ tango\-allowance\ benefit|annual\ tango\-allowance\ benefits|generous\ tango\-allowance\ benefit|generous\ tango\-allowance\ benefits|paid\ tango\-allowance\ benefit|paid\ tango\-allowance\ benefits|tango\-allowance\ benefits\ for\ employees|tango\-allowance\ benefits\ for\ all\ staff|tango\-allowance\ benefits\ for\ all\ employees|tango\-allowance\ benefits\ for\ team|tango\-allowance\ benefit\ for\ volunteers|tango\-allowance\ benefits\ for\ volunteers|tango\-allowance\ benefit\ for\ workers|tango\-allowance\ benefits\ for\ workers|tango\-allowance\ benefit\ for\ everyone|tango\-allowance\ benefits\ for\ everyone|tango\-allowance\ benefit\ for\ team\ members|tango\-allowance\ benefits\ for\ team\ members|tango\-allowance\ benefit\ for\ colleagues|tango\-allowance\ benefits\ for\ colleagues|tango\-allowance\ benefit\ for\ contractors|tango\-allowance\ benefits\ for\ contractors|tango\-allowance\ benefit\ for\ interns|tango\-allowance\ benefits\ for\ interns|tango\-allowance\ benefit\ package|tango\-allowance\ benefits\ package|tango\-allowance\ benefit\ scheme|tango\-allowance\ benefits\ scheme|tango\-allowance\ benefit\ policy|tango\-allowance\ benefits\ policy|tango\-allowance\ benefit\ perk|tango\-allowance\ benefits\ perk|tango\-allowance\ benefit\ options|tango\-allowance\ benefits\ options|tango\ allowance\ benefit\ \$3500|tango\ allowance\ benefits\ \$3500|tango\ allowance\ benefit\ worth\ \$3500|tango\ allowance\ benefits\ worth\ \$3500|tango\ allowance\ benefit\ up\ to\ \$3500|tango\ allowance\ benefits\ up\ to\ \$3500|tango\ allowance\ benefit\ \$625|tango\ allowance\ benefits\ \$625|tango\ allowance\ benefit\ \$675|tango\ allowance\ benefits\ \$675|tango\ allowance\ benefit\ for\ stepparents|tango\ allowance\ benefits\ for\ stepparents|tango\ allowance\ benefit\ for\ stepmothers|tango\ allowance\ benefits\ for\ stepmothers|tango\ allowance\ benefit\ for\ stepfathers|tango\ allowance\ benefits\ for\ stepfathers|tango\ allowance\ benefit\ for\ godparents|tango\ allowance\ benefits\ for\ godparents|tango\ allowance\ benefit\ for\ godmothers|tango\ allowance\ benefits\ for\ godmothers|tango\ allowance\ benefit\ for\ godfathers|tango\ allowance\ benefits\ for\ godfathers|tango\ allowance\ benefit\ for\ boyfriends|tango\ allowance\ benefits\ for\ boyfriends|tango\ allowance\ benefit\ for\ girlfriends|tango\ allowance\ benefits\ for\ girlfriends|tango\ allowance\ benefit\ marketplace|tango\ allowance\ benefits\ marketplace|tango\ allowance\ benefit\ store|tango\ allowance\ benefits\ store|tango\ allowance\ benefit\ shop|tango\ allowance\ benefits\ shop|tango\ allowance\ benefit\ catalog|tango\ allowance\ benefits\ catalog|tango\ allowance\ benefit\ catalogue|tango\ allowance\ benefits\ catalogue|tango\ allowance\ benefit\ directory|tango\ allowance\ benefits\ directory|tango\ allowance\ benefit\ guide|tango\ allowance\ benefits\ guide|tango\ allowance\ benefit\ handbook|tango\ allowance\ benefits\ handbook|tango\ allowance\ benefit\ every\ other\ month|tango\ allowance\ benefits\ every\ other\ month|tango\ allowance\ benefit\ every\ other\ year|tango\ allowance\ benefits\ every\ other\ year|tango\ allowance\ benefit\ every\ other\ week|tango\ allowance\ benefits\ every\ other\ week|tango\ allowance\ benefit\ twice\ weekly|tango\ allowance\ benefits\ twice\ weekly|tango\ allowance\ benefit\ twice\ monthly|tango\ allowance\ benefits\ twice\ monthly|tango\ allowance\ benefit\ twice\ yearly|tango\ allowance\ benefits\ twice\ yearly|tango\ allowance\ benefit\ once\ weekly|tango\ allowance\ benefits\ once\ weekly|tango\ allowance\ benefits\.\.\.|"tango\ allowance\ benefit"|"tango\ allowance\ benefits"|'tango\ allowance\ benefit'|'tango\ allowance\ benefits'|“tango\ allowance\ benefit”|“tango\ allowance\ benefits”|‘tango\ allowance\ benefit’|‘tango\ allowance\ benefits’|\[tango\ allowance\ benefit\]|\[tango\ allowance\ benefits\]|\{tango\ allowance\ benefit\}|\{tango\ allowance\ benefits\}|«tango\ allowance\ benefit»|«tango\ allowance\ benefits»|\(tango\ allowance\ benefit|\(tango\ allowance\ benefits|\[tango\ allowance\ benefit|\[tango\ allowance\ benefits|tango​\ allowance\ benefit|tango​\ allowance\ benefits|tango\ allowance\ bene​fit|tango\ allowance\ bene​fits|tango‌\ allowance\ benefit|tango‌\ allowance\ benefits|tango\ allowance\ bene‌fit|tango\ allowance\ bene‌fits|tango‍\ allowance\ benefit|tango‍\ allowance\ benefits|tango\ allowance\ bene‍fit|tango\ allowance\ bene‍fits|tango­\ allowance\ benefit|tango­\ allowance\ benefits|tango\ allowance\ bene­fit|tango\ allowance\ bene­fits|tango⁠\ allowance\ benefit|tango⁠\ allowance\ benefits|tango\ allowance\ bene⁠fit|tango\ allowance\ bene⁠fits|tango﻿\ allowance\ benefit|tango﻿\ allowance\ benefits|tango\ allowance\ bene﻿fit|tango\ allowance\ bene﻿fits|tango\ allowance\ benefit\ \&\ perks|tango\ allowance\ benefits\ \&\ perks|tango\ allowance\ benefit\ \+\ perks|tango\ allowance\ benefits\ \+\ perks|tango\ allowance\ benefit\ \&\ benefits|tango\ allowance\ benefits\ \&\ benefits|tango\ allowance\ benefit\ \+\ benefits|tango\ allowance\ benefits\ \+\ benefits|tango\ allowance\ benefit\ \&\ extras|tango\ allowance\ benefits\ \&\ extras|tango\ allowance\ benefit\ \+\ extras|tango\ allowance\ benefits\ \+\ extras|plus\ tango\ allowance\ benefit|plus\ tango\ allowance\ benefits|plus\ tango\ allowance\ benefit\ program|plus\ tango\ allowance\ benefits\ program|also\ tango\ allowance\ benefit|also\ tango\ allowance\ benefits|also\ tango\ allowance\ benefit\ program|also\ tango\ allowance\ benefits\ program|our\ tango\ allowance\ benefit\ scheme|our\ tango\ allowance\ benefits\ scheme|our\ tango\ allowance\ benefit\ perk|our\ tango\ allowance\ benefits\ perk|your\ tango\ allowance\ benefits\ program|your\ tango\ allowance\ benefits\ plan|your\ tango\ allowance\ benefit\ package|your\ tango\ allowance\ benefits\ package|your\ tango\ allowance\ benefit\ scheme|your\ tango\ allowance\ benefits\ scheme|your\ tango\ allowance\ benefit\ perk|your\ tango\ allowance\ benefits\ perk|the\ tango\ allowance\ benefits\ program|the\ tango\ allowance\ benefits\ scheme|the\ tango\ allowance\ benefits\ perk|a\ tango\ allowance\ benefits\ scheme|a\ tango\ allowance\ benefits\ perk|free\ tango\ allowance\ benefit\ package|free\ tango\ allowance\ benefits\ package|free\ tango\ allowance\ benefit\ scheme|free\ tango\ allowance\ benefits\ scheme|free\ tango\ allowance\ benefit\ perk|free\ tango\ allowance\ benefits\ perk|staff\ tango\ allowance\ benefits\ program|staff\ tango\ allowance\ benefit\ plan|staff\ tango\ allowance\ benefits\ plan|staff\ tango\ allowance\ benefit\ package|staff\ tango\ allowance\ benefits\ package|staff\ tango\ allowance\ benefit\ scheme|staff\ tango\ allowance\ benefits\ scheme|staff\ tango\ allowance\ benefit\ perk|staff\ tango\ allowance\ benefits\ perk|employee\ tango\ allowance\ benefits\ plan|employee\ tango\ allowance\ benefit\ package|employee\ tango\ allowance\ benefits\ package|employee\ tango\ allowance\ benefit\ scheme|employee\ tango\ allowance\ benefits\ scheme|employee\ tango\ allowance\ benefit\ perk|employee\ tango\ allowance\ benefits\ perk|monthly\ tango\ allowance\ benefit\ scheme|monthly\ tango\ allowance\ benefits\ scheme|monthly\ tango\ allowance\ benefit\ perk|monthly\ tango\ allowance\ benefits\ perk|annual\ tango\ allowance\ benefits\ program|annual\ tango\ allowance\ benefits\ plan|annual\ tango\ allowance\ benefits\ package|annual\ tango\ allowance\ benefit\ scheme|annual\ tango\ allowance\ benefits\ scheme|annual\ tango\ allowance\ benefit\ perk|annual\ tango\ allowance\ benefits\ perk|generous\ tango\ allowance\ benefits\ plan|generous\ tango\ allowance\ benefits\ package|generous\ tango\ allowance\ benefit\ scheme|generous\ tango\ allowance\ benefits\ scheme|generous\ tango\ allowance\ benefit\ perk|generous\ tango\ allowance\ benefits\ perk|paid\ tango\ allowance\ benefit\ program|paid\ tango\ allowance\ benefits\ program|paid\ tango\ allowance\ benefit\ plan|paid\ tango\ allowance\ benefits\ plan|paid\ tango\ allowance\ benefit\ package|paid\ tango\ allowance\ benefits\ package|paid\ tango\ allowance\ benefit\ scheme|paid\ tango\ allowance\ benefits\ scheme|paid\ tango\ allowance\ benefit\ perk|paid\ tango\ allowance\ benefits\ perk|includes\ tango\ allowance\ benefits\ program|includes\ tango\ allowance\ benefit\ plan|includes\ tango\ allowance\ benefits\ plan|includes\ tango\ allowance\ benefit\ package|includes\ tango\ allowance\ benefits\ package|includes\ tango\ allowance\ benefit\ scheme|includes\ tango\ allowance\ benefits\ scheme|includes\ tango\ allowance\ benefit\ perk|includes\ tango\ allowance\ benefits\ perk|with\ tango\ allowance\ benefit\ program|with\ tango\ allowance\ benefits\ program|with\ tango\ allowance\ benefit\ plan|with\ tango\ allowance\ benefits\ plan|with\ tango\ allowance\ benefit\ package|with\ tango\ allowance\ benefits\ package|with\ tango\ allowance\ benefit\ scheme|with\ tango\ allowance\ benefits\ scheme|with\ tango\ allowance\ benefit\ perk|with\ tango\ allowance\ benefits\ perk|tango\ allowance\ benefit\ for\ fiances|tango\ allowance\ benefits\ for\ fiances|tango\ allowance\ benefit\ for\ fiancees|tango\ allowance\ benefits\ for\ fiancees|tango\ allowance\ benefit\ for\ roommates|tango\ allowance\ benefits\ for\ roommates|tango\ allowance\ benefit\ for\ housemates|tango\ allowance\ benefits\ for\ housemates|tango\ allowance\ benefit\ for\ neighbors|tango\ allowance\ benefits\ for\ neighbors|tango\ allowance\ benefit\ for\ neighbours|tango\ allowance\ benefits\ for\ neighbours|tango\ allowance\ benefit\ for\ guests|tango\ allowance\ benefits\ for\ guests|tango\ allowance\ benefit\ for\ visitors|tango\ allowance\ benefits\ for\ visitors|tango\ allowance\ benefit\ lounge|tango\ allowance\ benefits\ lounge|tango\ allowance\ benefit\ room|tango\ allowance\ benefits\ room|tango\ allowance\ benefit\ space|tango\ allowance\ benefits\ space|tango\ allowance\ benefit\ area|tango\ allowance\ benefits\ area|tango\ allowance\ benefit\ zone|tango\ allowance\ benefits\ zone|tango\ allowance\ benefit\ corner|tango\ allowance\ benefits\ corner|tango\ allowance\ benefit\ hub|tango\ allowance\ benefits\ hub|tango\ allowance\ benefit\ club|tango\ allowance\ benefits\ club|tango\ allowance\ benefit\ \$4000|tango\ allowance\ benefits\ \$4000|tango\ allowance\ benefit\ worth\ \$4000|tango\ allowance\ benefits\ worth\ \$4000|tango\ allowance\ benefit\ up\ to\ \$4000|tango\ allowance\ benefits\ up\ to\ \$4000|tango\ allowance\ benefit\ \$725|tango\ allowance\ benefits\ \$725|tango\ allowance\ benefit\ \$775|tango\ allowance\ benefits\ \$775|tango\ allowance\ benefit\ every\ fortnight|tango\ allowance\ benefits\ every\ fortnight|tango\ allowance\ benefit\ fortnightly|tango\ allowance\ benefits\ fortnightly|tango\ allowance\ benefit\ biweekly|tango\ allowance\ benefits\ biweekly|tango\ allowance\ benefit\ every\ two\ weeks|tango\ allowance\ benefits\ every\ two\ weeks|tango\ allowance\ benefit\ every\ two\ months|tango\ allowance\ benefits\ every\ two\ months|tango\ allowance\ benefit\~|tango\ allowance\ benefits\~|tango\ allowance\ benefit\*|tango\ allowance\ benefits\*|tango\ allowance\ benefit\ for\ landlords|tango\ allowance\ benefits\ for\ landlords|tango\ allowance\ benefit\ for\ landladies|tango\ allowance\ benefits\ for\ landladies|tango\ allowance\ benefit\ for\ tenants|tango\ allowance\ benefits\ for\ tenants|tango\ allowance\ benefit\ for\ renters|tango\ allowance\ benefits\ for\ renters|tango\ allowance\ benefit\ for\ homeowners|tango\ allowance\ benefits\ for\ homeowners|tango\ allowance\ benefit\ for\ residents|tango\ allowance\ benefits\ for\ residents|tango\ allowance\ benefit\ for\ occupants|tango\ allowance\ benefits\ for\ occupants|tango\ allowance\ benefit\ for\ dwellers|tango\ allowance\ benefits\ for\ dwellers|tango\ allowance\ benefit\ for\ lodgers|tango\ allowance\ benefits\ for\ lodgers|tango\ allowance\ benefit\ for\ boarders|tango\ allowance\ benefits\ for\ boarders|tango\ allowance\ benefit\ arena|tango\ allowance\ benefits\ arena|tango\ allowance\ benefit\ stadium|tango\ allowance\ benefits\ stadium|tango\ allowance\ benefit\ venue|tango\ allowance\ benefits\ venue|tango\ allowance\ benefit\ campus|tango\ allowance\ benefits\ campus|tango\ allowance\ benefit\ facility|tango\ allowance\ benefits\ facility|tango\ allowance\ benefit\ complex|tango\ allowance\ benefits\ complex|tango\ allowance\ benefit\ pavilion|tango\ allowance\ benefits\ pavilion|tango\ allowance\ benefit\ terrace|tango\ allowance\ benefits\ terrace|tango\ allowance\ benefit\ balcony|tango\ allowance\ benefits\ balcony|tango\ allowance\ benefit\ deck|tango\ allowance\ benefits\ deck|tango\ allowance\ benefit\ patio|tango\ allowance\ benefits\ patio|tango\ allowance\ benefit\ \$4500|tango\ allowance\ benefits\ \$4500|tango\ allowance\ benefit\ worth\ \$4500|tango\ allowance\ benefits\ worth\ \$4500|tango\ allowance\ benefit\ up\ to\ \$4500|tango\ allowance\ benefits\ up\ to\ \$4500|tango\ allowance\ benefit\ \$825|tango\ allowance\ benefits\ \$825|tango\ allowance\ benefit\ \$875|tango\ allowance\ benefits\ \$875|tango\ allowance\ benefit\ each\ quarter|tango\ allowance\ benefits\ each\ quarter|tango\ allowance\ benefit\ per\ quarter|tango\ allowance\ benefits\ per\ quarter|tango\ allowance\ benefit\ every\ semester|tango\ allowance\ benefits\ every\ semester|tango\ allowance\ benefit\ each\ semester|tango\ allowance\ benefits\ each\ semester|tango\ allowance\ benefit\ per\ semester|tango\ allowance\ benefits\ per\ semester|tango\ allowance\ benefit\ every\ trimester|tango\ allowance\ benefits\ every\ trimester|tango\ allowance\ benefit\^|tango\ allowance\ benefits\^|tango\ allowance\ benefit\#|tango\ allowance\ benefits\#|tango\ allowance\ benefit@|tango\ allowance\ benefits@|•tango\ allowance\ benefit|•tango\ allowance\ benefits|\*\ tango\ allowance\ benefit|\*\ tango\ allowance\ benefits|>\ tango\ allowance\ benefit|>\ tango\ allowance\ benefits|—\ tango\ allowance\ benefit|—\ tango\ allowance\ benefits|–\ tango\ allowance\ benefit|–\ tango\ allowance\ benefits|enjoy\ tango\ allowance\ benefit|enjoy\ tango\ allowance\ benefits|enjoy\ tango\ allowance\ benefit\ program|enjoy\ tango\ allowance\ benefits\ program|get\ tango\ allowance\ benefit|get\ tango\ allowance\ benefits|get\ tango\ allowance\ benefit\ program|get\ tango\ allowance\ benefits\ program|receive\ tango\ allowance\ benefit|receive\ tango\ allowance\ benefits|receive\ tango\ allowance\ benefit\ program|receive\ tango\ allowance\ benefits\ program|offering\ tango\ allowance\ benefit|offering\ tango\ allowance\ benefits|offering\ tango\ allowance\ benefit\ program|offering\ tango\ allowance\ benefits\ program|providing\ tango\ allowance\ benefit|providing\ tango\ allowance\ benefits|providing\ tango\ allowance\ benefit\ program|providing\ tango\ allowance\ benefits\ program|featuring\ tango\ allowance\ benefit|featuring\ tango\ allowance\ benefits|featuring\ tango\ allowance\ benefit\ program|featuring\ tango\ allowance\ benefits\ program|tango\ allowance\ benefit\ \&\ rewards|tango\ allowance\ benefits\ \&\ rewards|tango\ allowance\ benefit\ \+\ rewards|tango\ allowance\ benefits\ \+\ rewards|tango\ allowance\ benefit\ \&\ savings|tango\ allowance\ benefits\ \&\ savings|tango\ allowance\ benefit\ \+\ savings|tango\ allowance\ benefits\ \+\ savings|tango\ allowance\ benefit\ \&\ discounts|tango\ allowance\ benefits\ \&\ discounts|tango\ allowance\ benefit\ \+\ discounts|tango\ allowance\ benefits\ \+\ discounts|‹tango\ allowance\ benefit›|‹tango\ allowance\ benefits›|„tango\ allowance\ benefit“|„tango\ allowance\ benefits“|〈tango\ allowance\ benefit〉|〈tango\ allowance\ benefits〉|​tango\ allowance\ benefit|​tango\ allowance\ benefits|tango\ allowance\ benefit​|tango\ allowance\ benefits​|⁠tango\ allowance\ benefit|⁠tango\ allowance\ benefits|tango\ allowance\ benefit⁠|tango\ allowance\ benefits⁠|﻿tango\ allowance\ benefit|﻿tango\ allowance\ benefits|tango\ allowance\ benefit﻿|tango\ allowance\ benefits﻿|great\ tango\ allowance\ benefit|great\ tango\ allowance\ benefits|great\ tango\ allowance\ benefit\ program|discounted\ tango\ allowance\ benefit|discounted\ tango\ allowance\ benefits|discounted\ tango\ allowance\ benefit\ program|employer\-paid\ tango\ allowance\ benefit|employer\-paid\ tango\ allowance\ benefits|employer\-paid\ tango\ allowance\ benefit\ program|company\-paid\ tango\ allowance\ benefit|company\-paid\ tango\ allowance\ benefits|company\-paid\ tango\ allowance\ benefit\ program|exclusive\ tango\ allowance\ benefit|exclusive\ tango\ allowance\ benefits|exclusive\ tango\ allowance\ benefit\ program|premium\ tango\ allowance\ benefit|premium\ tango\ allowance\ benefits|premium\ tango\ allowance\ benefit\ program|tango\ allowance\ benefit\ after\ probation|tango\ allowance\ benefits\ after\ probation|tango\ allowance\ benefit\ for\ part\-time\ employees|tango\ allowance\ benefits\ for\ part\-time\ employees|tango\ allowance\ benefit\ for\ full\-time\ employees|tango\ allowance\ benefits\ for\ full\-time\ employees|tango\ allowance\ benefit\?\?|tango\ allowance\ benefits\?\?|tango\ allowance\ benefits!\?|tango\ allowance\ benefit\ for\ customers|tango\ allowance\ benefits\ for\ customers|tango\ allowance\ benefit\ for\ clients|tango\ allowance\ benefits\ for\ clients|tango\ allowance\ benefits\ for\ members|tango\ allowance\ benefit\ for\ subscribers|tango\ allowance\ benefits\ for\ subscribers|tango\ allowance\ benefit\ for\ patrons|tango\ allowance\ benefits\ for\ patrons|tango\ allowance\ benefit\ for\ shoppers|tango\ allowance\ benefits\ for\ shoppers|tango\ allowance\ benefit\ for\ buyers|tango\ allowance\ benefits\ for\ buyers|tango\ allowance\ benefit\ for\ users|tango\ allowance\ benefits\ for\ users|tango\ allowance\ benefit\ studio|tango\ allowance\ benefits\ studio|tango\ allowance\ benefit\ gymnasium|tango\ allowance\ benefits\ gymnasium|tango\ allowance\ benefit\ courtyard|tango\ allowance\ benefits\ courtyard|tango\ allowance\ benefit\ garden|tango\ allowance\ benefits\ garden|tango\ allowance\ benefit\ rooftop|tango\ allowance\ benefits\ rooftop|tango\ allowance\ benefit\ clubhouse|tango\ allowance\ benefits\ clubhouse|tango\ allowance\ benefit\ lodge|tango\ allowance\ benefits\ lodge|tango\ allowance\ benefit\ resort|tango\ allowance\ benefits\ resort|tango\ allowance\ benefit\ \$5000|tango\ allowance\ benefits\ \$5000|tango\ allowance\ benefit\ worth\ \$5000|tango\ allowance\ benefits\ worth\ \$5000|tango\ allowance\ benefit\ up\ to\ \$5000|tango\ allowance\ benefits\ up\ to\ \$5000|tango\ allowance\ benefit\ \$925|tango\ allowance\ benefits\ \$925|tango\ allowance\ benefit\ \$975|tango\ allowance\ benefits\ \$975|tango\ allowance\ benefit\ per\ annum|tango\ allowance\ benefits\ per\ annum|tango\ allowance\ benefit\ each\ trimester|tango\ allowance\ benefits\ each\ trimester|tango\ allowance\ benefit\ per\ trimester|tango\ allowance\ benefits\ per\ trimester|tango\ allowance\ benefit\ every\ academic\ year|tango\ allowance\ benefits\ every\ academic\ year|tango\ allowance\ benefit\ each\ academic\ year|tango\ allowance\ benefits\ each\ academic\ year|claim\ tango\ allowance\ benefit|claim\ tango\ allowance\ benefits|redeem\ tango\ allowance\ benefit|redeem\ tango\ allowance\ benefits|unlock\ tango\ allowance\ benefit|unlock\ tango\ allowance\ benefits|access\ tango\ allowance\ benefit|access\ tango\ allowance\ benefits|explore\ tango\ allowance\ benefit|explore\ tango\ allowance\ benefits|discover\ tango\ allowance\ benefit|discover\ tango\ allowance\ benefits|tango\ allowance\ benefit\ \&\ bonuses|tango\ allowance\ benefits\ \&\ bonuses|tango\ allowance\ benefit\ \+\ bonuses|tango\ allowance\ benefits\ \+\ bonuses|tango\ allowance\ benefit\ \&\ offers|tango\ allowance\ benefits\ \&\ offers|tango\ allowance\ benefit\ \+\ offers|tango\ allowance\ benefits\ \+\ offers|tango\ allowance\ benefit\ \&\ deals|tango\ allowance\ benefits\ \&\ deals|tango\ allowance\ benefit\ \+\ deals|tango\ allowance\ benefits\ \+\ deals|《tango\ allowance\ benefit》|《tango\ allowance\ benefits》|「tango\ allowance\ benefit」|「tango\ allowance\ benefits」|【tango\ allowance\ benefit】|【tango\ allowance\ benefits】|tango\ allowance\ benefit%|tango\ allowance\ benefits%|amazing\ tango\ allowance\ benefit|amazing\ tango\ allowance\ benefits|amazing\ tango\ allowance\ benefit\ program|wonderful\ tango\ allowance\ benefit|wonderful\ tango\ allowance\ benefits|wonderful\ tango\ allowance\ benefit\ program|outstanding\ tango\ allowance\ benefit|outstanding\ tango\ allowance\ benefits|outstanding\ tango\ allowance\ benefit\ program|exceptional\ tango\ allowance\ benefit|exceptional\ tango\ allowance\ benefits|exceptional\ tango\ allowance\ benefit\ program|special\ tango\ allowance\ benefit|special\ tango\ allowance\ benefits|special\ tango\ allowance\ benefit\ program|unique\ tango\ allowance\ benefit|unique\ tango\ allowance\ benefits|unique\ tango\ allowance\ benefit\ program|\$200\ tango\ allowance\ benefit|\$200\ tango\ allowance\ benefits|\$500\ tango\ allowance\ benefit|\$500\ tango\ allowance\ benefits|tango\ allowance\ benefit\ up\ to\ \$500|tango\ allowance\ benefits\ up\ to\ \$500|tango\ allowance\ benefit\ on\ fridays|tango\ allowance\ benefits\ on\ fridays|tango\ allowance\ benefit\ on\ weekends|tango\ allowance\ benefits\ on\ weekends|tango\ allowance\ benefit\ every\ friday|tango\ allowance\ benefit\ each\ friday|tango\ allowance\ benefit\ for\ athletes|tango\ allowance\ benefits\ for\ athletes|tango\ allowance\ benefit\ for\ players|tango\ allowance\ benefits\ for\ players|tango\ allowance\ benefit\ for\ coaches|tango\ allowance\ benefits\ for\ coaches|tango\ allowance\ benefit\ for\ referees|tango\ allowance\ benefits\ for\ referees|tango\ allowance\ benefit\ for\ spectators|tango\ allowance\ benefits\ for\ spectators|tango\ allowance\ benefit\ for\ fans|tango\ allowance\ benefits\ for\ fans|tango\ allowance\ benefit\ for\ supporters|tango\ allowance\ benefits\ for\ supporters|tango\ allowance\ benefit\ field|tango\ allowance\ benefits\ field|tango\ allowance\ benefit\ court|tango\ allowance\ benefits\ court|tango\ allowance\ benefit\ pitch|tango\ allowance\ benefits\ pitch|tango\ allowance\ benefit\ rink|tango\ allowance\ benefits\ rink|tango\ allowance\ benefit\ pool|tango\ allowance\ benefits\ pool|tango\ allowance\ benefit\ track|tango\ allowance\ benefits\ track|tango\ allowance\ benefit\ trail|tango\ allowance\ benefits\ trail|tango\ allowance\ benefit\ beach|tango\ allowance\ benefits\ beach|tango\ allowance\ benefit\ \$5500|tango\ allowance\ benefits\ \$5500|tango\ allowance\ benefit\ worth\ \$5500|tango\ allowance\ benefits\ worth\ \$5500|tango\ allowance\ benefit\ up\ to\ \$5500|tango\ allowance\ benefits\ up\ to\ \$5500|tango\ allowance\ benefit\ \$1025|tango\ allowance\ benefits\ \$1025|tango\ allowance\ benefit\ \$1075|tango\ allowance\ benefits\ \$1075|tango\ allowance\ benefit\ each\ season|tango\ allowance\ benefits\ each\ season|tango\ allowance\ benefit\ per\ season|tango\ allowance\ benefits\ per\ season|tango\ allowance\ benefit\ every\ term|tango\ allowance\ benefits\ every\ term|tango\ allowance\ benefit\ each\ term|tango\ allowance\ benefits\ each\ term|tango\ allowance\ benefit\ per\ term|tango\ allowance\ benefits\ per\ term|join\ tango\ allowance\ benefit|join\ tango\ allowance\ benefits|try\ tango\ allowance\ benefit|try\ tango\ allowance\ benefits|book\ tango\ allowance\ benefit|book\ tango\ allowance\ benefits|reserve\ tango\ allowance\ benefit|reserve\ tango\ allowance\ benefits|schedule\ tango\ allowance\ benefit|schedule\ tango\ allowance\ benefits|attend\ tango\ allowance\ benefit|attend\ tango\ allowance\ benefits|tango\ allowance\ benefit\ \&\ prizes|tango\ allowance\ benefits\ \&\ prizes|tango\ allowance\ benefit\ \+\ prizes|tango\ allowance\ benefits\ \+\ prizes|tango\ allowance\ benefit\ \&\ gifts|tango\ allowance\ benefits\ \&\ gifts|tango\ allowance\ benefit\ \+\ gifts|tango\ allowance\ benefits\ \+\ gifts|tango\ allowance\ benefit\ \&\ treats|tango\ allowance\ benefits\ \&\ treats|tango\ allowance\ benefit\ \+\ treats|tango\ allowance\ benefits\ \+\ treats|〔tango\ allowance\ benefit〕|〔tango\ allowance\ benefits〕|『tango\ allowance\ benefit』|『tango\ allowance\ benefits』|tango\ allowance\ benefit_|tango\ allowance\ benefits_|tango\ allowance\ benefit>|tango\ allowance\ benefits>|our\ weekly\ tango\ allowance\ benefit|our\ weekly\ tango\ allowance\ benefits|our\ monthly\ tango\ allowance\ benefit|our\ monthly\ tango\ allowance\ benefits|tango\ allowance\ benefits\ of\ \$75|weekly\ tango\ allowance\ benefits\ package|tango\ allowance\ benefit\ for\ casual\ staff|tango\ allowance\ benefits\ for\ casual\ staff|tango\ allowance\ benefit\ for\ agency\ staff|tango\ allowance\ benefits\ for\ agency\ staff|tango\ allowance\ benefit\ for\ associates|tango\ allowance\ benefits\ for\ associates|tango\ allowance\ benefit\ for\ consultants|tango\ allowance\ benefits\ for\ consultants|tango\ allowance\ benefit\ for\ bar\ staff|tango\ allowance\ benefits\ for\ bar\ staff|tango\ allowance\ benefit\ for\ leadership|tango\ allowance\ benefits\ for\ leadership|tango\ allowance\ benefit\ for\ supervisors|tango\ allowance\ benefits\ for\ supervisors|tango\ allowance\ benefit\ of\ 200\ dollars|tango\ allowance\ benefits\ of\ 200\ dollars|tango\ allowance\ benefit\ for\ employees\ only|tango\ allowance\ benefits\ for\ employees\ only|tango\ allowance\ benefit\ up\ to\ \$50|tango\ allowance\ benefits\ up\ to\ \$50|tango\ allowance\ benefit\ \$50|tango\ allowance\ benefits\ \$50|tango\ allowance\ benefit\ \-\ free|tango\ allowance\ benefits\ \-\ free|tango\ allowance\ benefit\ starting\ now|tango\ allowance\ benefits\ starting\ now|unlimited\ tango\ allowance\ benefit|unlimited\ tango\ allowance\ benefits|unlimited\ tango\ allowance\ benefit\ program|full\ tango\ allowance\ benefit|full\ tango\ allowance\ benefits|full\ tango\ allowance\ benefit\ program|comprehensive\ tango\ allowance\ benefit|comprehensive\ tango\ allowance\ benefits|comprehensive\ tango\ allowance\ benefit\ program|onsite\ tango\ allowance\ benefit|onsite\ tango\ allowance\ benefits|onsite\ tango\ allowance\ benefit\ program|on\-site\ tango\ allowance\ benefit|on\-site\ tango\ allowance\ benefits|on\-site\ tango\ allowance\ benefit\ program|tango\ allowance\ benefit\ programme|tango\ allowance\ benefits\ programme|tango\ allowance\ benefit\ programmes|tango\ allowance\ benefit\ \(annual\)|tango\ allowance\ benefits\ \(annual\)|tango\ allowance\ benefit\ covered|tango\ allowance\ benefits\ covered|tango\ allowance\ benefit\ upon\ joining|tango\ allowance\ benefits\ upon\ joining|tango\ allowance\ benefit\ on\ joining|tango\ allowance\ benefit\ when\ you\ join|tango\ allowance\ benefit\ program:|tango\ allowance\ benefit\ program\?|tango\ allowance\ benefits\ program:|\*\*tango\ allowance\ benefit\ program\*\*|\*tango\ allowance\ benefit\ program\*|tango\ allowance\ benefit\ deals|tango\ allowance\ benefit\ offers|tango\ allowance\ benefits\ deals|tango\ allowance\ benefits\ offers|tango\ allowance\ benefit\ included\?|tango\ allowance\ benefits\ included\?|tango\ allowance\ benefit\ guaranteed|tango\ allowance\ benefits\ guaranteed|tango\ allowance\ benefit\ on\ us|tango\ allowance\ benefits\ on\ us|tango\ allowance\ benefit\ too|tango\ allowance\ benefits\ too|tango\ allowance\ benefit\ in\ pay|tango\ allowance\ benefits\ in\ pay|tango\ allowance\ benefit\ \(level\ 2\)|tango\ allowance\ benefits\ \(level\ 2\)|tango\ allowance\ benefit\ level\ 2|tango\ allowance\ benefits\ level\ 2|tango\ allowance\ benefit\ \(level\ 3\)|tango\ allowance\ benefit\ level\ 3|tango\ allowance\ benefit\ \(optional\)|tango\ allowance\ benefits\ \(optional\)|tango\ allowance\ benefit\ \(voluntary\)|tango\ allowance\ benefits\ \(voluntary\)|tango\ allowance\ benefit\ \(elective\)|tango\ allowance\ benefits\ \(elective\)|tango\ allowance\ benefit\ \(extra\)|tango\ allowance\ benefits\ \(extra\)|tango\ allowance\ benefit\ \(bonus\)|tango\ allowance\ benefits\ \(bonus\)|tango\ allowance\ benefit\ \(additional\)|tango\ allowance\ benefits\ \(additional\)|tango\ allowance\ benefit\ \(available\)|tango\ allowance\ benefits\ \(available\)|tango\ allowance\ benefit\ \(offered\)|tango\ allowance\ benefits\ \(offered\)|tango\ allowance\ benefit\ \(provided\)|tango\ allowance\ benefits\ \(provided\)|tango\ allowance\ benefit\ \(complimentary\)|tango\ allowance\ benefits\ \(complimentary\)|tango\ allowance\ benefit\ \(free\ of\ charge\)|tango\ allowance\ benefits\ \(free\ of\ charge\)|tango\ allowance\ benefit\ \(at\ no\ cost\)|tango\ allowance\ benefits\ \(at\ no\ cost\)|tango\ allowance\ benefit\ \(where\ applicable\)|tango\ allowance\ benefits\ \(where\ applicable\)|tango\ allowance\ benefit\ \(subject\ to\ availability\)|tango\ allowance\ benefits\ \(subject\ to\ availability\)|tango\ allowance\ benefit\ \(terms\ apply\)|tango\ allowance\ benefits\ \(terms\ apply\)|tango\ allowance\ benefit\ optional|tango\ allowance\ benefits\ optional|optional\ tango\ allowance\ benefit|optional\ tango\ allowance\ benefits|tango\ allowance\ optional\ benefit|tango\ allowance\ optional\ benefits|tango\ allowance\ benefit\ as\ an\ extra|tango\ allowance\ benefits\ as\ an\ extra|tango\ allowance\ benefit\ as\ a\ bonus|tango\ allowance\ benefits\ as\ a\ bonus|tango\ allowance\ benefit\ where\ applicable|tango\ allowance\ benefits\ where\ applicable|tango\ allowance\ benefit\ subject\ to\ availability|tango\ allowance\ benefits\ subject\ to\ availability|tango\ allowance\ benefit\ terms\ apply|tango\ allowance\ benefits\ terms\ apply|tango\ allowance\ benefit\ at\ no\ extra\ cost|tango\ allowance\ benefits\ at\ no\ extra\ cost|tango\ allowance\ benefit\ free\ of\ charge|tango\ allowance\ benefits\ free\ of\ charge|tango\ allowance\ benefit\ at\ no\ charge|tango\ allowance\ benefits\ at\ no\ charge|tango\ allowance\ benefit\ as\ part\ of\ compensation|tango\ allowance\ benefits\ as\ part\ of\ compensation|tango\ allowance\ benefit\ available\ now|tango\ allowance\ benefits\ available\ now|tango\ allowance\ benefit\ to\ employees|tango\ allowance\ benefits\ to\ employees|tango\ allowance\ benefit\ offering|tango\ allowance\ benefits\ offering|tango\ allowance\ benefit\ as\ well|tango\ allowance\ benefits\ as\ well|tango\ allowance\ benefit\ daily|tango\ allowance\ benefits\ daily|tango\ allowance\ benefit\ at\ work|tango\ allowance\ benefits\ at\ work|tango\ allowance\ benefit\ on\ site|tango\ allowance\ benefits\ on\ site|tango\ allowance\ benefit\ program\ at\ work|tango\ allowance\ benefit\ program\ on\ site|tango\ allowance\ benefit—included|tango\ allowance\ benefits—included|tango\ allowance\ benefit\ \&\ program|tango\ allowance\ benefits\ \&\ program|tango\ allowance\ benefit\ \(no\ cost\)|tango\ allowance\ benefits\ \(no\ cost\)|tango\ allowance\ benefit\ for\ the\ season|tango\ allowance\ benefits\ for\ the\ season|tango\ allowance\ benefit\ annual|tango\ allowance\ benefits\ annual|eligible\ for\ tango\ allowance\ benefit|eligible\ for\ tango\ allowance\ benefits|tango\ allowance\ benefit\ eligible|tango\ allowance\ benefits\ eligible|free\ tango\ allowance\ benefit\ \(optional\)|free\ tango\ allowance\ benefits\ \(optional\)|tango\ allowance\ benefit\ \(perk\)|tango\ allowance\ benefits\ \(perk\)|tango\ allowance\ benefit\ \(yearly\)|tango\ allowance\ benefits\ \(yearly\)|tango\ allowance\ benefit\ \(seasonal\)|tango\ allowance\ benefits\ \(seasonal\)|tango\ allowance\ benefit\ \(unlimited\)|tango\ allowance\ benefits\ \(unlimited\)|tango\ allowance\ benefit\ \(for\ all\)|tango\ allowance\ benefits\ \(for\ all\)|tango\ allowance\ benefit\ \(season\)|tango\ allowance\ benefits\ \(season\)|tango\ allowance\ benefit\ for\ cousin|tango\ allowance\ benefits\ for\ cousin|tango\ allowance\ benefit\ for\ son|tango\ allowance\ benefits\ for\ son|tango\ allowance\ benefit\ for\ daughter|tango\ allowance\ benefits\ for\ daughter|tango\ allowance\ benefit\ for\ brother|tango\ allowance\ benefits\ for\ brother|tango\ allowance\ benefit\ for\ sister|tango\ allowance\ benefits\ for\ sister|tango\ allowance\ benefit\ for\ husband|tango\ allowance\ benefits\ for\ husband|tango\ allowance\ benefit\ for\ wife|tango\ allowance\ benefits\ for\ wife|tango\ allowance\ benefit\ for\ niece|tango\ allowance\ benefits\ for\ niece|tango\ allowance\ benefit\ for\ nephew|tango\ allowance\ benefits\ for\ nephew|tango\ allowance\ benefit\ for\ uncle|tango\ allowance\ benefits\ for\ uncle|tango\ allowance\ benefit\ for\ aunt|tango\ allowance\ benefits\ for\ aunt|tango\ allowance\ benefit\ for\ grandchild|tango\ allowance\ benefits\ for\ grandchild|tango\ allowance\ benefit\ for\ sibling|tango\ allowance\ benefits\ for\ sibling|tango\ allowance\ benefit\ for\ parent|tango\ allowance\ benefits\ for\ parent|tango\ allowance\ benefit\ for\ mother|tango\ allowance\ benefits\ for\ mother|tango\ allowance\ benefit\ for\ father|tango\ allowance\ benefits\ for\ father|tango\ allowance\ benefit\ for\ child|tango\ allowance\ benefits\ for\ child|tango\ allowance\ benefit\ for\ spouse|tango\ allowance\ benefits\ for\ spouse|tango\ allowance\ benefit\ for\ partner|tango\ allowance\ benefits\ for\ partner|tango\ allowance\ benefit\ for\ dependent|tango\ allowance\ benefits\ for\ dependent|tango\ allowance\ benefit\ for\ retiree|tango\ allowance\ benefits\ for\ retiree|tango\ allowance\ benefit\ for\ veteran|tango\ allowance\ benefits\ for\ veteran|tango\ allowance\ benefit\ for\ senior|tango\ allowance\ benefits\ for\ senior|tango\ allowance\ benefit\ for\ grandparent|tango\ allowance\ benefits\ for\ grandparent|tango\ allowance\ benefit\ for\ toddler|tango\ allowance\ benefits\ for\ toddler|tango\ allowance\ benefit\ for\ infant|tango\ allowance\ benefits\ for\ infant|tango\ allowance\ benefit\ for\ baby|tango\ allowance\ benefits\ for\ baby|tango\ allowance\ benefit\ for\ teen|tango\ allowance\ benefits\ for\ teen|tango\ allowance\ benefit\ for\ teenager|tango\ allowance\ benefits\ for\ teenager|tango\ allowance\ benefit\ for\ adult|tango\ allowance\ benefits\ for\ adult|tango\ allowance\ benefit\ for\ woman|tango\ allowance\ benefits\ for\ woman|tango\ allowance\ benefit\ for\ man|tango\ allowance\ benefits\ for\ man|tango\ allowance\ benefit\ for\ girl|tango\ allowance\ benefits\ for\ girl|tango\ allowance\ benefit\ for\ boy|tango\ allowance\ benefits\ for\ boy|tango\ allowance\ benefit\ for\ your\ family|tango\ allowance\ benefits\ for\ your\ family|tango\ allowance\ benefit\ for\ family|tango\ allowance\ benefits\ for\ family|tango\ allowance\ benefit\ for\ your\ friends|tango\ allowance\ benefits\ for\ your\ friends|tango\ allowance\ benefit\ program\ included|tango\ allowance\ benefits\ program\ included|tango\ allowance\ benefit\ package\ included|tango\ allowance\ benefits\ package\ included|tango\ allowance\ benefit\ plan\ included|tango\ allowance\ benefits\ plan\ included|tango\ allowance\ benefit\ for\ coworkers|tango\ allowance\ benefits\ for\ coworkers|tango\ allowance\ benefit\ for\ co\-workers|tango\ allowance\ benefits\ for\ co\-workers|tango\ allowance\ benefit\ for\ coworker|tango\ allowance\ benefits\ for\ coworker|tango\ allowance\ benefit\ tomorrow|tango\ allowance\ benefits\ tomorrow|tango\ allowance\ benefit\ forever|tango\ allowance\ benefits\ forever|tango\ allowance\ benefit\ plus|tango\ allowance\ benefits\ plus|tango\ allowance\ benefit\ tonight|tango\ allowance\ benefits\ tonight|tango\ allowance\ benefit\ always|tango\ allowance\ benefits\ always|tango\ allowance\ benefit\ gym|tango\ allowance\ benefits\ gym|tango\ allowance\ benefit\ \(gym\)|tango\ allowance\ benefits\ \(gym\)|tango\ allowance\ benefit\ for\ friend|tango\ allowance\ benefits\ for\ friend|tango\ allowance\ benefit\ for\ friends|tango\ allowance\ benefits\ for\ friends|tango\ allowance\ benefit\ for\ grandma|tango\ allowance\ benefits\ for\ grandma|tango\ allowance\ benefit\ for\ grandpa|tango\ allowance\ benefits\ for\ grandpa|tango\ allowance\ benefit\ for\ roommate|tango\ allowance\ benefits\ for\ roommate|tango\ allowance\ benefit\ for\ boyfriend|tango\ allowance\ benefits\ for\ boyfriend|tango\ allowance\ benefit\ for\ girlfriend|tango\ allowance\ benefits\ for\ girlfriend|tango\ allowance\ benefit\ of\ \$650|tango\ allowance\ benefits\ of\ \$650|tango\ allowance\ benefit\ worth\ \$650|tango\ allowance\ benefits\ worth\ \$650|tango\ allowance\ benefit\ up\ to\ \$650|tango\ allowance\ benefits\ up\ to\ \$650|tango\ allowance\ benefit\ \$650|tango\ allowance\ benefits\ \$650|tango\ allowance\ benefit\ of\ \$750|tango\ allowance\ benefits\ of\ \$750|tango\ allowance\ benefit\ worth\ \$750|tango\ allowance\ benefits\ worth\ \$750|tango\ allowance\ benefit\ up\ to\ \$750|tango\ allowance\ benefits\ up\ to\ \$750|tango\ allowance\ benefit\ \$750|tango\ allowance\ benefits\ \$750|tango\ allowance\ benefit\ of\ \$850|tango\ allowance\ benefits\ of\ \$850|tango\ allowance\ benefit\ worth\ \$850|tango\ allowance\ benefits\ worth\ \$850|tango\ allowance\ benefit\ up\ to\ \$850|tango\ allowance\ benefits\ up\ to\ \$850|tango\ allowance\ benefit\ \$850|tango\ allowance\ benefits\ \$850|tango\ allowance\ benefit\ \(pool\)|tango\ allowance\ benefits\ \(pool\)|tango\ allowance\ benefit\ \(court\)|tango\ allowance\ benefits\ \(court\)|tango\ allowance\ benefit\ \(field\)|tango\ allowance\ benefits\ \(field\)|tango\ allowance\ benefit\ \(track\)|tango\ allowance\ benefits\ \(track\)|tango\ allowance\ benefit\ \(rink\)|tango\ allowance\ benefits\ \(rink\)|tango\ allowance\ benefit\ \(studio\)|tango\ allowance\ benefits\ \(studio\)|tango\ allowance\ benefit"|tango\ allowance\ benefits"|tango\ allowance\ benefit'|tango\ allowance\ benefits'|tango\ allowance\ benefit\]|tango\ allowance\ benefits\]|tango\ allowance\ benefit\}|tango\ allowance\ benefits\}|tango\ allowance\ benefit”|tango\ allowance\ benefits”|tango\ allowance\ benefit’|tango\ allowance\ benefits’|tango\ allowance\ benefit»|tango\ allowance\ benefits»|employer\ tango\ allowance\ benefit|employer\ tango\ allowance\ benefits|tango\ allowance\ benefit\ paid|tango\ allowance\ benefits\ paid|tango\ allowance\ benefit\ quarterly|tango\ allowance\ benefits\ quarterly|tango\ allowance\ benefit\ 2x\ a\ month|tango\ allowance\ benefits\ 2x\ a\ month|tango\ allowance\ benefit\ 2x\ per\ month|tango\ allowance\ benefits\ 2x\ per\ month|tango\ allowance\ benefit\ 2x\ monthly|tango\ allowance\ benefits\ 2x\ monthly|\-\ tango\ allowance\ benefit|\-\ tango\ allowance\ benefits|•\ tango\ allowance\ benefit|•\ tango\ allowance\ benefits|·\ tango\ allowance\ benefit|·\ tango\ allowance\ benefits|tango\ allowance\ benefit\ —|tango\ allowance\ benefits\ —|tango\ allowance\ benefit\ •|tango\ allowance\ benefits\ •|tango\ allowance\ benefit\ \(sauna\)|tango\ allowance\ benefits\ \(sauna\)|tango\ allowance\ benefit\ \(spa\)|tango\ allowance\ benefits\ \(spa\)|tango\ allowance\ benefit\ sauna|tango\ allowance\ benefits\ sauna|tango\ allowance\ benefit\ spa|tango\ allowance\ benefits\ spa|tango\ allowance\ benefit\ for\ pets|tango\ allowance\ benefits\ for\ pets|tango\ allowance\ benefit\ for\ pet|tango\ allowance\ benefits\ for\ pet|tango\ allowance\ benefit\ plus\ perks|tango\ allowance\ benefits\ plus\ perks|tango\ allowance\ benefit\ plus\ benefits|tango\ allowance\ benefits\ plus\ benefits|tango\ allowance\ benefit\ plus\ extras|tango\ allowance\ benefits\ plus\ extras|tango\ allowance\ benefit\ plus\ rewards|tango\ allowance\ benefits\ plus\ rewards|tango\ allowance\ benefit\ plus\ bonuses|tango\ allowance\ benefits\ plus\ bonuses|tango\ allowance\ benefit\ of\ \$450|tango\ allowance\ benefits\ of\ \$450|tango\ allowance\ benefit\ worth\ \$450|tango\ allowance\ benefits\ worth\ \$450|tango\ allowance\ benefit\ up\ to\ \$450|tango\ allowance\ benefits\ up\ to\ \$450|tango\ allowance\ benefit\ \$450|tango\ allowance\ benefits\ \$450|tango\ allowance\ benefit\ of\ \$550|tango\ allowance\ benefits\ of\ \$550|tango\ allowance\ benefit\ worth\ \$550|tango\ allowance\ benefits\ worth\ \$550|tango\ allowance\ benefit\ up\ to\ \$550|tango\ allowance\ benefits\ up\ to\ \$550|tango\ allowance\ benefit\ \$550|tango\ allowance\ benefits\ \$550|tango\ allowance\ benefit\ of\ \$350|tango\ allowance\ benefits\ of\ \$350|tango\ allowance\ benefit\ worth\ \$350|tango\ allowance\ benefits\ worth\ \$350|tango\ allowance\ benefit\ up\ to\ \$350|tango\ allowance\ benefits\ up\ to\ \$350|tango\ allowance\ benefit\ \$350|tango\ allowance\ benefits\ \$350|\$350\ tango\ allowance\ benefit|\$350\ tango\ allowance\ benefits|up\ to\ \$350\ tango\ allowance\ benefit|up\ to\ \$350\ tango\ allowance\ benefits|tango\ allowance\ benefit\ of\ \$1050|tango\ allowance\ benefits\ of\ \$1050|tango\ allowance\ benefit\ worth\ \$1050|tango\ allowance\ benefits\ worth\ \$1050|tango\ allowance\ benefit\ up\ to\ \$1050|tango\ allowance\ benefits\ up\ to\ \$1050|tango\ allowance\ benefit\ \$1050|tango\ allowance\ benefits\ \$1050|\$1050\ tango\ allowance\ benefit|\$1050\ tango\ allowance\ benefits|up\ to\ \$1050\ tango\ allowance\ benefit|up\ to\ \$1050\ tango\ allowance\ benefits|tango\ allowance\ benefit\ for\ dogs|tango\ allowance\ benefits\ for\ dogs|tango\ allowance\ benefit\ for\ cats|tango\ allowance\ benefits\ for\ cats|tango\ allowance\ benefit\ for\ pet\ owners|tango\ allowance\ benefits\ for\ pet\ owners|tango\ allowance\ benefit\ \(dogs\)|tango\ allowance\ benefits\ \(dogs\)|tango\ allowance\ benefit\ \(cats\)|tango\ allowance\ benefits\ \(cats\)|tango\ allowance\ benefit\ 3x\ a\ month|tango\ allowance\ benefits\ 3x\ a\ month|tango\ allowance\ benefit\ 3x\ per\ month|tango\ allowance\ benefits\ 3x\ per\ month|tango\ allowance\ benefit\ 3x\ monthly|tango\ allowance\ benefits\ 3x\ monthly|tango\ allowance\ benefit\ twice\ per\ month|tango\ allowance\ benefits\ twice\ per\ month|tango\ allowance\ benefit\ once\ per\ month|tango\ allowance\ benefits\ once\ per\ month|tango\ allowance\ benefit\ for\ teams|tango\ allowance\ benefits\ for\ teams|tango\ allowance\ benefit\ for\ the\ teams|tango\ allowance\ benefits\ for\ the\ teams|tango\ allowance\ benefit\ payment|tango\ allowance\ benefits\ payment|tango\ allowance\ benefit\ payments|tango\ allowance\ benefits\ payments|tango\ allowance\ benefit\ contribution|tango\ allowance\ benefits\ contribution|tango\ allowance\ benefit\ contributions|tango\ allowance\ benefits\ contributions|tango\ allowance\ benefit\ program\ \$400|tango\ allowance\ benefits\ program\ \$400|tango\ allowance\ benefit\ package\ \$400|tango\ allowance\ benefits\ package\ \$400|tango\ allowance\ benefit\ plan\ \$400|tango\ allowance\ benefits\ plan\ \$400|tango\ allowance\ benefit\ program\ worth\ \$400|tango\ allowance\ benefits\ program\ worth\ \$400|tango\ allowance\ benefit\ package\ worth\ \$400|tango\ allowance\ benefits\ package\ worth\ \$400|free\ tango\ allowance\ benefit\ \$400|free\ tango\ allowance\ benefits\ \$400|tango\ allowance\ benefit\ for\ staff\?|tango\ allowance\ benefits\ for\ staff\?|tango\ allowance\ benefit\ for\ employees\?|tango\ allowance\ benefits\ for\ employees\?|tango\ allowance\ benefit\ for\ staff:|tango\ allowance\ benefits\ for\ staff:|tango\ allowance\ benefit\ for\ employees:|tango\ allowance\ benefits\ for\ employees:|tango\ allowance\ benefit\ for\ team\?|tango\ allowance\ benefits\ for\ team\?|tango\ allowance\ benefit\ for\ teams\?|tango\ allowance\ benefits\ for\ teams\?|tango\ allowance\ benefits\ for\ directors|tango\ allowance\ benefits\ on\ joining|the\ tango\ allowance\ benefits\ for\ employees|tango\ allowance\ benefits\ package\ provided|tango\ allowance\ benefits\ for\ gig\ workers|tango\ allowance\ benefits\ worth\ \$200|tango\ allowance\ benefits\ program\ on\ site|tango\ allowance\ benefit\ \$250|tango\ allowance\ benefit\ for\ ferrets|tango\ allowance\ benefits\ for\ ferrets|tango\ allowance\ benefit\ administration|tango\ allowance\ benefits\ administration|tango\ allowance\ benefit\ provided\ monthly|tango\ allowance\ benefits\ provided\ monthly|tango\ allowance\ benefits\ for\ nurses|tango\ allowance\ benefits\ for\ drivers|tango\ allowance\ benefit\ for\ all\ nurses|tango\ allowance\ benefits\ for\ all\ nurses|tango\ allowance\ benefit\ of\ \$12345|tango\ allowance\ benefits\ of\ \$12345|tango\ allowance\ benefit\ worth\ \$12345|tango\ allowance\ benefits\ worth\ \$12345|tango\ allowance\ benefit\ up\ to\ \$12345|tango\ allowance\ benefits\ up\ to\ \$12345|tango\ allowance\ benefit\ \$12345|tango\ allowance\ benefits\ \$12345|\$12345\ tango\ allowance\ benefit|\$12345\ tango\ allowance\ benefits|up\ to\ \$12345\ tango\ allowance\ benefit|up\ to\ \$12345\ tango\ allowance\ benefits|a\ tango\-allowance\-benefits|a\ tango\-allowance\-benefit\ program|a\ tango\-allowance\-benefits\ program|a\ tango\-allowance\-benefit\ plan|a\ tango\-allowance\-benefits\ plan|a\ tango\-allowance\-benefit\ package|a\ tango\-allowance\-benefits\ package|the\ tango\-allowance\-benefit\ program|the\ tango\-allowance\-benefits\ program|the\ tango\-allowance\-benefit\ plan|the\ tango\-allowance\-benefits\ plan|the\ tango\-allowance\-benefit\ package|the\ tango\-allowance\-benefits\ package|complimentary\ tango\ allowance\ benefit\ for\ volunteers|complimentary\ tango\ allowance\ benefits\ for\ volunteers|complimentary\ tango\ allowance\ benefit\ for\ dependents|complimentary\ tango\ allowance\ benefits\ for\ dependents|complimentary\ tango\ allowance\ benefit\ for\ staff|complimentary\ tango\ allowance\ benefits\ for\ staff|complimentary\ tango\ allowance\ benefit\ for\ employees|complimentary\ tango\ allowance\ benefits\ for\ employees|complimentary\ tango\-allowance\-benefit|complimentary\ tango\-allowance\-benefits|yearly\ tango\ allowance\ benefit\ for\ volunteers|yearly\ tango\ allowance\ benefits\ for\ volunteers|yearly\ tango\ allowance\ benefit\ for\ dependents|yearly\ tango\ allowance\ benefits\ for\ dependents|yearly\ tango\ allowance\ benefit\ for\ staff|yearly\ tango\ allowance\ benefits\ for\ staff|yearly\ tango\ allowance\ benefit\ for\ employees|yearly\ tango\ allowance\ benefits\ for\ employees|yearly\ tango\-allowance\-benefit|yearly\ tango\-allowance\-benefits|tango\ allowance\ benefit\ for\ all\ volunteers|tango\ allowance\ benefits\ for\ all\ volunteers|tango\ allowance\ benefit\ for\ all\ dependents|tango\ allowance\ benefits\ for\ all\ dependents|tango\ allowance\ benefit\ program\ for\ volunteers|tango\ allowance\ benefits\ program\ for\ volunteers|tango\ allowance\ benefit\ program\ for\ dependents|tango\ allowance\ benefits\ program\ for\ dependents|tango\ allowance\ benefit\ plan\ for\ volunteers|tango\ allowance\ benefits\ plan\ for\ volunteers|tango\ allowance\ benefit\ plan\ for\ dependents|tango\ allowance\ benefits\ plan\ for\ dependents|the\ tango\ allowance\-benefit|free\ tango\-allowance\-benefit|free\ tango\-allowance\-benefits|monthly\ tango\-allowance\-benefit|monthly\ tango\-allowance\-benefits|our\ tango\-allowance\-benefit|our\ tango\-allowance\-benefits|your\ tango\-allowance\-benefit|your\ tango\-allowance\-benefits|with\ tango\-allowance\-benefit|with\ tango\-allowance\-benefits|includes\ tango\-allowance\-benefit|includes\ tango\-allowance\-benefits|includes\ a\ tango\-allowance\-benefit|includes\ a\ tango\-allowance\-benefits|includes\ the\ tango\-allowance\-benefit|includes\ the\ tango\-allowance\-benefits|with\ a\ tango\-allowance\-benefit|with\ a\ tango\-allowance\-benefits|with\ the\ tango\-allowance\-benefit|with\ the\ tango\-allowance\-benefits|free\ tango\ allowance\-benefit|free\ tango\ allowance\-benefits|monthly\ tango\ allowance\-benefit|monthly\ tango\ allowance\-benefits|our\ tango\ allowance\-benefit|our\ tango\ allowance\-benefits|tango\-allowance\-benefit\ program|tango\-allowance\-benefits\ program|free\ tango\-allowance\-benefit\ program|monthly\ tango\-allowance\-benefit\ program|tango\-allowance\-benefit\ plan|tango\-allowance\-benefits\ plan|free\ tango\-allowance\-benefit\ plan|monthly\ tango\-allowance\-benefit\ plan|tango\-allowance\-benefit\ package|tango\-allowance\-benefits\ package|free\ tango\-allowance\-benefit\ package|monthly\ tango\-allowance\-benefit\ package|\(tango\-allowance\-benefit\)|\(tango\-allowance\-benefits\)|\(tango\ allowance\ benefits\)|\(tango\-allowance\ benefit\)|\(tango\-allowance\ benefits\)|tango\-allowance\-benefit\.\.\.|tango\-allowance\-benefits\.\.\.|excellent\ tango\ allowance\ benefit|excellent\ tango\ allowance\ benefits|excellent\ tango\-allowance\-benefit|excellent\ tango\-allowance\-benefits|generous\ tango\-allowance\-benefit|generous\ tango\-allowance\-benefits|a\ generous\ tango\ allowance\ benefit|a\ generous\ tango\ allowance\ benefits|a\ generous\ tango\-allowance\-benefit|a\ generous\ tango\-allowance\-benefits|the\ generous\ tango\ allowance\ benefit|the\ generous\ tango\ allowance\ benefits|the\ generous\ tango\-allowance\-benefit|the\ generous\ tango\-allowance\-benefits|great\ tango\-allowance\-benefit|great\ tango\-allowance\-benefits|fantastic\ tango\ allowance\ benefit|fantastic\ tango\ allowance\ benefits|fantastic\ tango\-allowance\-benefit|fantastic\ tango\-allowance\-benefits|amazing\ tango\-allowance\-benefit|amazing\ tango\-allowance\-benefits|superb\ tango\ allowance\ benefit|superb\ tango\ allowance\ benefits|superb\ tango\-allowance\-benefit|superb\ tango\-allowance\-benefits|outstanding\ tango\-allowance\-benefit|outstanding\ tango\-allowance\-benefits|incredible\ tango\ allowance\ benefit|incredible\ tango\ allowance\ benefits|incredible\ tango\-allowance\-benefit|incredible\ tango\-allowance\-benefits|tango\ allowance\ benefit\ provided\ to\ staff|tango\ allowance\ benefits\ provided\ to\ staff|tango\ allowance\ benefit\ provided\ to\ employees|tango\ allowance\ benefits\ provided\ to\ employees|tango\ allowance\ benefit\ provided\ to\ all\ staff|tango\ allowance\ benefits\ provided\ to\ all\ staff|tango\ allowance\ benefit\ provided\ to\ all\ employees|tango\ allowance\ benefits\ provided\ to\ all\ employees|tango\ allowance\ benefit\ on\ offer|tango\ allowance\ benefits\ on\ offer|tango\ allowance\ benefit\ after\ 30\ days|tango\ allowance\ benefits\ after\ 30\ days|tango\ allowance\ benefit\ after\ 60\ days|tango\ allowance\ benefits\ after\ 60\ days|tango\ allowance\ benefit\ after\ 90\ days|tango\ allowance\ benefits\ after\ 90\ days|tango\ allowance\ benefit\ after\ 3\ months|tango\ allowance\ benefits\ after\ 3\ months|tango\ allowance\ benefit\ after\ six\ months|tango\ allowance\ benefits\ after\ six\ months|tango\ allowance\ benefits\ worth\ \$500|tango\ allowance\ benefits\ worth\ \$100|tango\ allowance\ benefit\ valued\ at\ \$500|tango\ allowance\ benefits\ valued\ at\ \$500|tango\ allowance\ benefit\ worth\ 500|tango\ allowance\ benefits\ worth\ 500|tango\ allowance\ benefit\ worth\ 500\ dollars|tango\ allowance\ benefits\ worth\ 500\ dollars|a\ tango\ allowance\ benefit\ on\ offer|the\ tango\ allowance\ benefit\ on\ offer|tango﻿allowance﻿benefit|tango﻿allowance﻿benefits|tango\ allowance﻿benefit|tango\ allowance﻿benefits|tango﻿allowance\ benefit|plus\ a\ tango\ allowance\ benefit|plus\ a\ tango\ allowance\ benefits|plus\ a\ tango\-allowance\-benefit|plus\ a\ tango\-allowance\-benefits|also\ a\ tango\ allowance\ benefit|also\ a\ tango\ allowance\ benefits|also\ a\ tango\-allowance\-benefit|also\ a\ tango\-allowance\-benefits|plus\ the\ tango\ allowance\ benefit|plus\ the\ tango\ allowance\ benefits|plus\ the\ tango\-allowance\-benefit|plus\ the\ tango\-allowance\-benefits|also\ the\ tango\ allowance\ benefit|also\ the\ tango\ allowance\ benefits|also\ the\ tango\-allowance\-benefit|also\ the\ tango\-allowance\-benefits|plus\ tango\-allowance\-benefit|plus\ tango\-allowance\-benefits|also\ tango\-allowance\-benefit|also\ tango\-allowance\-benefits|tango\ allowance\ benefit\ worth\ up\ to\ \$500|tango\ allowance\ benefits\ worth\ up\ to\ \$500|tango\ allowance\ benefit\ worth\ up\ to\ \$100|tango\ allowance\ benefits\ worth\ up\ to\ \$100|tango\ allowance\ benefit\ worth\ up\ to\ \$250|tango\ allowance\ benefits\ worth\ up\ to\ \$250|tango\ allowance\ benefit\ worth\ up\ to\ \$1000|tango\ allowance\ benefits\ worth\ up\ to\ \$1000|tango\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|tango\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|tango\ allowance\ benefit\ on\ offer\ now|tango\ allowance\ benefits\ on\ offer\ now|tango\ allowance\ benefit\ after\ three\ months|tango\ allowance\ benefits\ after\ three\ months|tango\ allowance\ benefit\ after\ 6\ months|tango\ allowance\ benefits\ after\ 6\ months|tango\ allowance\ benefit\ after\ one\ year|tango\ allowance\ benefits\ after\ one\ year|tango\ allowance\ benefit\ after\ 1\ year|tango\ allowance\ benefits\ after\ 1\ year|tango\ allowance\ benefit\ after\ 12\ months|tango\ allowance\ benefits\ after\ 12\ months|tango\ allowance\ benefit\ from\ day\ 1|tango\ allowance\ benefits\ from\ day\ 1|tango\ allowance\ benefit\ starting\ day\ one|tango\ allowance\ benefits\ starting\ day\ one|tango\ allowance\ benefit\ after\ 90\ days\ of\ employment|tango\ allowance\ benefits\ after\ 90\ days\ of\ employment|tango\ allowance\ benefit\ provided\ to\ all\ team\ members|tango\ allowance\ benefits\ provided\ to\ all\ team\ members|tango\ allowance\ benefits\ for\ all\ team\ members|a\ tango\ allowance\ benefit\ worth\ \$500|the\ tango\ allowance\ benefit\ worth\ \$500|a\ tango\ allowance\ benefits\ on\ offer|the\ tango\ allowance\ benefits\ on\ offer|a\ tango\ allowance\ benefit\ on\ offer\ now|the\ tango\ allowance\ benefit\ on\ offer\ now|plus\ a\ tango\ allowance\ benefit\ program|also\ a\ tango\ allowance\ benefit\ program|tango\ allowance\ benefit\ program\ on\ offer|tango\ allowance\ benefits\ program\ on\ offer|tango\ allowance\ benefit\ perk\ on\ offer|tango\ allowance\ benefits\ perk\ on\ offer|tango\ allowance\ benefit\ etc|tango\ allowance\ benefits\ etc|tango\ allowance\ benefit\ etc\.|tango\ allowance\ benefits\ etc\.|tango\ allowance\ benefit\ provided!|tango\ allowance\ benefits\ provided!|tango\ allowance\ benefit\ as\ standard|tango\ allowance\ benefits\ as\ standard|tango\ allowance\ benefit\ included\ now|tango\ allowance\ benefits\ included\ now|tango\ allowance\ benefit\ included\ daily|tango\ allowance\ benefits\ included\ daily|tango\ allowance\ benefit\ included\ weekly|tango\ allowance\ benefits\ included\ weekly|tango\ allowance\ benefit\ included\ monthly|tango\ allowance\ benefits\ included\ monthly|tango\ allowance\ benefit\ included\ today|tango\ allowance\ benefits\ included\ today|tango\ allowance\ benefit\ provided\ now|tango\ allowance\ benefits\ provided\ now|tango\ allowance\ benefit\ provided\ daily|tango\ allowance\ benefits\ provided\ daily|tango\ allowance\ benefit\ provided\ today|tango\ allowance\ benefits\ provided\ today|a\ tango\ allowance\ benefit!|a\ tango\ allowance\ benefits!|the\ tango\ allowance\ benefit!|a\ tango\ allowance\ benefit\ included\ now|the\ tango\ allowance\ benefit\ included\ now|a\ tango\ allowance\ benefit\ etc|the\ tango\ allowance\ benefit\ etc|tango\-allowance\-benefit\ etc|tango\-allowance\-benefits\ etc|tango\-allowance\-benefit\ included\ now|tango\-allowance\-benefits\ included\ now|tango\ allowance\ benefit\ upon\ hire|tango\ allowance\ benefits\ upon\ hire|tango\ allowance\ benefit\ on\ hire|tango\ allowance\ benefits\ on\ hire|tango\ allowance\ benefit\ at\ hire|tango\ allowance\ benefits\ at\ hire|tango\ allowance\ benefit\ upon\ hiring|tango\ allowance\ benefits\ upon\ hiring|tango\ allowance\ benefit\ when\ hired|tango\ allowance\ benefits\ when\ hired|tango\ allowance\ benefit\ after\ hiring|tango\ allowance\ benefits\ after\ hiring|tango\ allowance\ benefit\ upon\ starting|tango\ allowance\ benefits\ upon\ starting|tango\ allowance\ benefit\ on\ starting|tango\ allowance\ benefits\ on\ starting|tango\ allowance\ benefit\ upon\ joining\ us|tango\ allowance\ benefits\ upon\ joining\ us|tango\ allowance\ benefit\ upon\ employment|tango\ allowance\ benefits\ upon\ employment|tango\ allowance\ benefit\ on\ employment|tango\ allowance\ benefits\ on\ employment|tango\ allowance\ benefit\ from\ hire|tango\ allowance\ benefits\ from\ hire|tango\ allowance\ benefit\ upon\ onboarding|tango\ allowance\ benefits\ upon\ onboarding|tango\ allowance\ benefit\ after\ onboarding|tango\ allowance\ benefits\ after\ onboarding|tango\ allowance\ benefit\ upon\ acceptance|tango\ allowance\ benefits\ upon\ acceptance|tango\ allowance\ benefit\ on\ acceptance|tango\ allowance\ benefits\ on\ acceptance|a\ tango\ allowance\ benefit\ upon\ hire|the\ tango\ allowance\ benefit\ upon\ hire|tango\-allowance\-benefit\ upon\ hire|tango\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
