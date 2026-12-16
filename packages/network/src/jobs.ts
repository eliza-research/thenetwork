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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kendo\ credit\ benefit|kendo\ credit\ benefit\ program|kendo\ credit\ provided\ benefit|kendo\ credit\ allowance\ benefit|kendo\ credit\ stipend\ benefit|kendo\ credit\ coverage\ benefit|kendo\ credit\ perk\ benefit\ program|kendo\ credit\ access\ benefit\ program|kendo\ credit\ benefit\ provided|employee\ kendo\ credit\ benefit|kendo\ credit\ benefit\ program\ provided|kendo\ credit\ benefits|kendo\ credit\ benefit\ included|kendo\ credit\ benefit\ package|includes\ kendo\ credit\ benefit|free\ kendo\ credit\ benefit|kendo\ credit\ benefit\-program|kendo\-credit\ benefit\-program|kendo\ credit\ benefit\ plan|kendo\ credit\ benefit\ offered|kendo\ credit\ benefits\ program|kendo\ credit\-benefit|kendo\-credit\ benefit|kendo\-credit\-benefit|kendo\ credit\-benefit\ program|kendo\ credit\ benefits\ package|employee\ kendo\ credit\ benefits|kendo\ credit\ benefits\ included|kendo\-credit\ benefits|kendo\ credit\ benefits\ plan|kendo\ credit\ benefits\ offered|includes\ kendo\ credit\ benefits|free\ kendo\ credit\ benefits|a\ kendo\ credit\ benefit|the\ kendo\ credit\ benefit|\(kendo\ credit\ benefit\)|kendo\ credit\ benefit\?|kendo\ credit\ benefit:|kendo\ credit\ benefits\ program\ provided|kendo–credit\ benefit|a\ kendo\ credit\ benefits|the\ kendo\ credit\ benefits|free\ kendo\ credit\ benefits\ program|includes\ kendo\ credit\ benefit\ program|free\ kendo\ credit\ benefit\ program|kendo\ credit\ benefit\ available|kendo\ credit\ benefits\ available|employee\ kendo\ credit\ benefits\ program|our\ kendo\ credit\ benefit|with\ kendo\ credit\ benefit|kendo\ credit–benefit|kendo\ credit\ benefit\ for\ employees|kendo\ credit\ benefits\ for\ employees|kendo\ credit\ benefit\ for\ all\ employees|kendo\ credit\ benefits\ for\ all\ employees|kendo\ credit\ benefit\ for\ staff|kendo\ credit\ benefits\ for\ staff|kendo\ credit\ benefit\ for\ all\ staff|kendo\ credit\ benefits\ for\ all\ staff|kendo—credit\ benefit|kendo\ credit—benefit|kendo—credit\ benefits|kendo\ credit—benefits|kendo–credit\ benefits|kendo\ credit–benefits|kendo\ credit\-benefits|kendo\-credit\-benefits|kendo\ credit\-benefits\ program|kendo\-credit\ benefits\ program|kendo\-credit\ benefit\ program|kendo\-credit\ benefit\ plan|kendo\-credit\ benefits\ plan|kendo\ credit\ benefit\ programs|kendo\ credit\ benefits\ programs|kendo\ credit\ benefits\-program|kendo–credit\ benefit\ program|kendo—credit\ benefit\ program|a\ kendo\ credit\ benefit\ program|the\ kendo\ credit\ benefit\ program|a\ kendo\ credit\ benefits\ program|kendo–credit–benefit|kendo–credit–benefits|kendo—credit—benefit|kendo\ credit\ benefit\ for\ team|kendo\ credit\ benefits\ for\ team|kendo\ credit\ benefit\ for\ the\ team|kendo\ credit\ benefits\ for\ the\ team|including\ kendo\ credit\ benefit|including\ kendo\ credit\ benefits|includes\ a\ kendo\ credit\ benefit|includes\ the\ kendo\ credit\ benefit|including\ a\ kendo\ credit\ benefit|including\ the\ kendo\ credit\ benefit|your\ kendo\ credit\ benefit|kendo\ credit\ benefit\ packages|kendo\ credit\ benefit\ plans|kendo\ credit\ benefits\ packages|kendo\ credit\ benefits\ plans|kendo\ credit\ benefit\ for\ everyone|kendo\ credit\ benefits\ for\ everyone|kendo\ credit\ benefit\ for\ members|kendo\ credit\ benefit\ for\ workers|kendo—credit—benefits|kendo\ credit\ benefit\ for\ team\ members|kendo\ credit\ benefits\ for\ team\ members|kendo\ credit\ benefit\ for\ colleagues|kendo\ credit\ benefits\ for\ colleagues|kendo\ credit\ benefit\ for\ teammates|kendo\ credit\ benefits\ for\ teammates|kendo\ credit\ benefits\ for\ workers|kendo\ credit\ benefit\ for\ all\ workers|kendo\ credit\ benefit\ for\ personnel|kendo\ credit\ benefits\ for\ personnel|kendo\ credit\ benefits\ for\ all\ workers|kendo\ credit\ benefit\ for\ all\ colleagues|kendo\ credit\ benefits\ for\ all\ colleagues|kendo\ credit\ benefit\ for\ all\ teammates|kendo\ credit\ benefits\ for\ all\ teammates|kendo\ credit\ benefit\ for\ all\ personnel|kendo\ credit\ benefits\ for\ all\ personnel|kendo\ credit\ benefits\ for\ all\ members|kendo\ credit\ benefit\ for\ all\ members|kendo\ credit\ benefit\ program\ for\ employees|kendo\ credit\ benefits\ program\ for\ employees|kendo\ credit\ benefit\ plan\ for\ staff|kendo\ credit\ benefits\ plan\ for\ staff|kendo\ credit\ benefit\ program\ for\ staff|kendo\ credit\ benefit\ plan\ for\ employees|kendo\ credit\ benefits\ program\ for\ staff|kendo\ credit\ benefits\ plan\ for\ employees|kendo\ credit\ benefit\ for\ our\ staff|kendo\ credit\ benefits\ for\ our\ staff|kendo\ credit\ benefit\ for\ our\ team|kendo\ credit\ benefits\ for\ our\ team|kendo\ credit\ benefit\ for\ our\ employees|employee\ kendo\ credit\ benefit\ program|employee\ kendo\ credit\ benefit\ plan|employees\ kendo\ credit\ benefit\ program|staff\ kendo\ credit\ benefit\ program|monthly\ kendo\ credit\ benefit|monthly\ kendo\ credit\ benefits|monthly\ kendo\ credit\ benefit\ program|monthly\ kendo\ credit\ benefits\ program|monthly\ kendo\ credit\ benefit\ plan|monthly\ kendo\ credit\ benefits\ plan|free\ kendo\ credit\ benefit\ plan|free\ kendo\ credit\ benefits\ plan|kendo\ credit\ benefit\ plan\ provided|kendo\ credit\ benefits\ plan\ provided|kendo\ credit\ benefit\ package\ provided|our\ kendo\ credit\ benefits|kendo\-credit\ benefit\ for\ staff|kendo\-credit\ benefits\ for\ staff|kendo\-credit\ benefit\ for\ employees|kendo\-credit\ benefit\ for\ team|kendo\-credit\ benefit\ for\ all\ employees|kendo\-credit\ benefit\ for\ all\ staff|kendo\ credit\ benefit\ for\ contractors|kendo\ credit\ benefits\ for\ contractors|kendo\ credit\ benefit\ scheme|kendo\ credit\ benefits\ scheme|a\ kendo\-credit\-benefit|a\ kendo\-credit\ benefit|a\ kendo\ credit\-benefit|the\ kendo\-credit\-benefit|the\ kendo\-credit\ benefits|the\ kendo\ credit\-benefits|the\ kendo\-credit\-benefits|kendo\-credit\ benefits\ programs|kendo\-credit\-benefits\ programs|kendo\ credit\-benefits\ programs|annual\ kendo\ credit\ benefit|annual\ kendo\ credit\ benefits|annual\ kendo\ credit\ benefit\ program|annual\ kendo\ credit\ benefit\ plan|kendo\ credit\ benefit\ for\ interns|kendo\ credit\ benefits\ for\ interns|kendo\ credit\ benefit\ program\ for\ interns|generous\ kendo\ credit\ benefit|generous\ kendo\ credit\ benefits|kendo\ credit\ benefit\ for\ you|kendo\ credit\ benefits\ for\ you|with\ a\ kendo\ credit\ benefit|with\ a\ kendo\ credit\ benefits|kendo\ credit\ benefit\ program\ for\ team|kendo\ credit\ benefits\ program\ for\ team|kendo\ credit\ benefit\ plan\ for\ team|kendo\ credit\ benefits\ plan\ for\ team|kendo\ credit\ benefit\ program\ for\ the\ team|kendo\ credit\ benefit\ plan\ for\ the\ team|kendo\ credit\ benefit\ program\ for\ our\ team|kendo\ credit\ benefit\ plan\ for\ our\ team|kendo\ credit\ benefit\ package\ for\ team|kendo\ credit\ benefits\ package\ for\ team|kendo\ credit\ benefit\ programs\ for\ team|kendo\ credit\ benefit\ plans\ for\ team|kendo\ credit\ benefit\ for\ new\ hires|kendo\ credit\ benefits\ for\ new\ hires|kendo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kendo\ credit\ benefit|quarterly\ kendo\ credit\ benefits|quarterly\ kendo\ credit\ benefit\ program|quarterly\ kendo\ credit\ benefit\ plan|kendo\ credits\ benefit|kendo\ credits\ benefits|kendo\ credit\ benefit\ monthly|kendo\ credit\ benefits\ monthly|wellness\ kendo\ credit\ benefit|kendo\ credit\ benefit\.\.\.|kendo\ credit\ benefit\ program\ for\ all\ employees|kendo\ credit\ benefit\ plan\ for\ all\ staff|kendo\ credit\ benefit\ package\ for\ employees|kendo\ credit\ benefit\ program\ for\ contractors|kendo\ credit\ benefit\ scheme\ for\ employees|kendo\ credit\ benefit\ for\ all\ team\ members|kendo\ credit\ benefit\ available\ for\ employees|kendo\ credit\ benefit\ included\ for\ staff|kendo\ credit\ benefit\ stipend|kendo\ credit\ benefit\ of\ \$100|kendo\ credit\ benefits\ program\ for\ all\ employees|kendo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kendo\ credit\ benefit|free\ monthly\ kendo\ credit\ benefits|monthly\ free\ kendo\ credit\ benefit|free\ weekly\ kendo\ credit\ benefit|free\ annual\ kendo\ credit\ benefit|free\ quarterly\ kendo\ credit\ benefit|weekly\ kendo\ credit\ benefit|weekly\ kendo\ credit\ benefits|daily\ kendo\ credit\ benefit|daily\ kendo\ credit\ benefits|generous\ kendo\ credit\ benefit\ program|generous\ kendo\ credit\ benefits\ program|generous\ kendo\ credit\ benefit\ plan|generous\ kendo\ credit\ benefit\ package|monthly\ kendo\ credit\ benefit\ package|monthly\ kendo\ credit\ benefits\ package|annual\ kendo\ credit\ benefit\ package|quarterly\ kendo\ credit\ benefit\ package|weekly\ kendo\ credit\ benefit\ package|monthly\ kendo\ credit\ stipend\ benefit|kendo\ credit\ benefit\ entitlement|kendo\ credit\ benefits\ entitlement|kendo\ credit\ benefit\ offer|kendo\ credit\ benefits\ offer|kendo\ credit\ benefit\ perk|kendo\ credit\ benefits\ perk|kendo\ credit\ benefit\ available\ for\ staff|kendo\ credit\ benefit\ \(included\)|kendo\ credit\ benefits\ \(included\)|free\ kendo\ credit\ benefit\ for\ staff|free\ kendo\ credit\ benefits\ for\ staff|free\ kendo\ credit\ benefit\ for\ employees|free\ kendo\ credit\ benefits\ for\ employees|free\ kendo\ credit\ benefit\ for\ team|free\ kendo\ credit\ benefit\ for\ all\ staff|free\ kendo\ credit\ benefit\ for\ our\ staff|free\ kendo\ credit\ benefit\ for\ our\ team|our\ kendo\ credit\ benefit\ program|our\ kendo\ credit\ benefits\ program|our\ kendo\ credit\ benefit\ plan|our\ kendo\ credit\ benefits\ plan|our\ kendo\ credit\ benefit\ package|our\ kendo\ credit\ benefits\ package|your\ kendo\ credit\ benefit\ program|your\ kendo\ credit\ benefit\ plan|kendo\ credit\ benefit\ for\ remote\ staff|kendo\ credit\ benefits\ for\ remote\ staff|kendo\ credit\ benefit\ for\ remote\ employees|kendo\ credit\ benefits\ for\ remote\ employees|kendo\ credit\ benefit\ for\ remote\ team|kendo\ credit\ benefit\ for\ remote\ workers|kendo\ credit\ benefit\ for\ remote\ team\ members|remote\ kendo\ credit\ benefit|remote\ kendo\ credit\ benefits|remote\ kendo\ credit\ benefit\ program|kendo\ credit\ benefit\ for\ hybrid\ staff|kendo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kendo\ credit\ benefit|kendo\ credit\ benefit\ for\ on\-site\ staff|staff\ kendo\ credit\ benefit|staff\ kendo\ credit\ benefits|kendo\ credit\ benefit\ schemes|kendo\ credit\ benefits\ schemes|kendo\ credit\ benefit\ of\ \$50|kendo\ credit\ benefits\ of\ \$50|kendo\ credit\ benefit\ of\ \$25|kendo\ credit\ benefit\ of\ \$200|monthly\ free\ kendo\ credit\ benefits|free\ monthly\ kendo\ credit\ benefit\ program|with\ kendo\ credit\ benefits|with\ the\ kendo\ credit\ benefit|with\ the\ kendo\ credit\ benefits|our\ kendo\ credit\ benefit\ for\ staff|our\ kendo\ credit\ benefits\ for\ staff|our\ kendo\ credit\ benefit\ for\ employees|our\ kendo\ credit\ benefit\ for\ team|your\ kendo\ credit\ benefit\ for\ staff|kendo\ credit\ benefits\ provided|kendo\ credit\ benefit\ provided\ for\ staff|weekly\ kendo\ credit\ benefit\ program|weekly\ kendo\ credit\ benefits\ program|weekly\ kendo\ credit\ benefit\ plan|daily\ kendo\ credit\ benefit\ program|kendo\ credit\ benefit\ for\ part\-timers|kendo\ credit\ benefits\ for\ part\-timers|kendo\ credit\ benefit\ for\ part\-time\ staff|kendo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kendo\ credit\ benefit|complimentary\ kendo\ credit\ benefits|kendo\ credit\ benefit\ for\ vendors|kendo\ credit\ benefits\ for\ vendors|kendo\ credit\ benefit\ onsite|kendo\ credit\ benefits\ onsite|kendo\ credit\ benefit\ on\-site|kendo\ credit\ benefit\ for\ seasonal\ staff|kendo\ credit\ benefits\ for\ seasonal\ staff|kendo\ credit\ benefit\ for\ temporary\ staff|kendo\ credit\ benefits\ for\ temporary\ staff|kendo\ credit\ benefit\ for\ contract\ staff|kendo\ credit\ benefits\ for\ contract\ staff|kendo\ credit\ benefits\ for\ on\-site\ staff|kendo\ credit\ benefits\ for\ on\-site\ employees|kendo\ credit\ benefits\ for\ hybrid\ staff|kendo\ credit\ benefits\ for\ hybrid\ employees|kendo\ credit\ benefit\ for\ hybrid\ team|kendo\ credit\ benefits\ for\ hybrid\ team|kendo\ credit\ benefits\ for\ remote\ workers|kendo\ credit\ benefit\ for\ on\-site\ team|kendo\ credit\ benefits\ for\ on\-site\ team|kendo\ credit\ benefit\ for\ on\-site\ workers|kendo\ credit\ benefits\ for\ on\-site\ workers|kendo\ credit\ benefit\ included\ for\ everyone|kendo\ credit\ benefits\ included\ for\ everyone|kendo\ credit\ benefit\ \(free\)|kendo\ credit\ benefits\ \(free\)|kendo\ credit\ benefit\ for\ seasonal\ employees|kendo\ credit\ benefit\ for\ temporary\ employees|seasonal\ kendo\ credit\ benefit|temporary\ kendo\ credit\ benefit|kendo\ credit\ benefit\ for\ seasonal\ workers|kendo\ credit\ benefits\ for\ seasonal\ workers|kendo\ credit\ benefit\ for\ contract\ workers|kendo\ credit\ benefits\ for\ contract\ workers|kendo\ credit\ benefit\ for\ hybrid\ workers|kendo\ credit\ benefits\ for\ hybrid\ workers|kendo\ credit\ benefit\ options|kendo\ credit\ benefits\ options|kendo\ credit\ benefit\ option|kendo\ credit\ benefit\ for\ volunteers|kendo\ credit\ benefits\ for\ volunteers|kendo\ credit\ benefits\?|kendo\ credit\ benefits:|kendo\ credit\ benefits\.|kendo\ credit\ benefits!|kendo\ credit\ benefits\)|kendo\ credit\ benefit\ included\ for\ all|employees\ kendo\ credit\ benefit|employees\ kendo\ credit\ benefits|a\ kendo\ credit\ benefit\ for\ employees|a\ kendo\ credit\ benefit\ for\ staff|the\ kendo\ credit\ benefit\ for\ employees|the\ kendo\ credit\ benefit\ for\ staff|kendo\ credit\ benefit\ for\ the\ whole\ team|kendo\ credit\ benefits\ for\ the\ whole\ team|kendo\ credit\ benefit\ for\ everybody|kendo\ credit\ benefits\ for\ everybody|paid\ kendo\ credit\ benefit|paid\ kendo\ credit\ benefits|kendo\ credit\ benefit\ reimbursement|kendo\ credit\ benefits\ reimbursement|kendo\ credit\ benefit\ for\ new\ staff|kendo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kendo\ credit\ benefit|includes\ generous\ kendo\ credit\ benefit|kendo\ credit\ benefit\ for\ new\ employees|kendo\ credit\ benefits\ for\ new\ employees|kendo\ credit\ benefit\ for\ all|kendo\ credit\ benefits\ for\ all|kendo\ credit\ benefit\ for\ the\ staff|kendo\ credit\ benefits\ for\ the\ staff|kendo\ credit\ benefit\ for\ the\ employees|kendo\ credit\ benefits\ for\ the\ employees|kendo\ credit\ benefit\ for\ people|kendo\ credit\ benefits\ for\ people|kendo\ credit\ benefit\ for\ the\ office|kendo\ credit\ benefits\ for\ the\ office|offers\ kendo\ credit\ benefit|offers\ kendo\ credit\ benefits|kendo\ credit\ benefit\ at\ no\ cost|kendo\ credit\ benefits\ at\ no\ cost|kendo\ credit\ benefit\ annually|kendo\ credit\ benefits\ annually|kendo\ credit\ benefit\ yearly|kendo\ credit\ benefits\ yearly|kendo\ credit\ benefit\ for\ staff\ members|kendo\ credit\ benefits\ for\ staff\ members|kendo\ credit\ benefit\ of\ \$75|kendo\ credit\ benefit\ of\ \$150|kendo\ credit\ benefit\ of\ \$1000|yearly\ kendo\ credit\ benefit|yearly\ kendo\ credit\ benefits|we\ offer\ a\ kendo\ credit\ benefit|we\ offer\ kendo\ credit\ benefit|kendo\ credit\ benefit\ applies|kendo\ credit\ benefits\ apply|kendo\ credit\ benefit\ eligibility|kendo\ credit\ benefits\ eligibility|kendo\ credit\ benefit\ for\ freelancers|kendo\ credit\ benefits\ for\ freelancers|kendo\ credit\ benefit\ for\ gig\ workers|kendo\ credit\ benefit\ for\ shift\ workers|kendo\ credit\ benefit\ for\ night\ staff|kendo\ credit\ benefit\ for\ weekend\ staff|kendo\ credit\ benefit\ for\ hourly\ staff|kendo\ credit\ benefit\ for\ managers|kendo\ credit\ benefit\ for\ directors|kendo\ credit\ benefit\ for\ drivers|kendo\ credit\ benefit\ for\ nurses|kendo\ credit\ benefit\ for\ trainees|kendo\ credit\ benefit\ for\ part\-time\ workers|kendo\ credit\ benefits\ for\ part\-time\ workers|kendo\ credit\ benefit\ for\ full\-time\ workers|kendo\ credit\ benefits\ for\ full\-time\ workers|kendo\ credit\ benefit\ for\ our\ contractors|kendo\ credit\ benefits\ for\ our\ contractors|kendo\ credit\ benefit\ of\ \$250|kendo\ credit\ benefit\ of\ \$300|kendo\ credit\ benefit\ worth\ \$100|kendo\ credit\ benefit\ worth\ \$500|kendo\ credit\ benefit\ up\ to\ \$100|kendo\ credit\ benefits\ up\ to\ \$100|kendo\ credit\ benefit\ \(monthly\)|kendo\ credit\ benefits\ \(monthly\)|kendo\ credit\ benefit\ \(remote\)|kendo\ credit\ benefit\ \(for\ employees\)|kendo\ credit\ benefit\ subsidy|kendo\ credit\ benefit\ discount|kendo\ credit\ benefit\ voucher|subsidized\ kendo\ credit\ benefit|subsidized\ kendo\ credit\ benefits|company\ kendo\ credit\ benefit|company\ kendo\ credit\ benefits|kendo\ credit\ benefit\ –\ program|kendo\ credit\ benefit\ –\ included|kendo\ credit\ benefit!!|kendo\ credit\ benefits!!|kendo\ credit\ benefit!\?|kendo\ credit\ benefit\ for\ students|kendo\ credit\ benefits\ for\ students|kendo\ credit\ benefit\ for\ learners|kendo\ credit\ benefits\ for\ learners|kendo\ credit\ benefit\ for\ pupils|kendo\ credit\ benefit\ for\ teachers|kendo\ credit\ benefit\ for\ parents|kendo\ credit\ benefit\ for\ graduates|kendo\ credit\ benefit\ for\ alumni|kendo\ credit\ benefit\ for\ a\ student|student\ kendo\ credit\ benefit|student\ kendo\ credit\ benefits|kendo\ credit\ benefit\ credit|kendo\ credit\ benefits\ credit|kendo\ credit\ benefit\ credits|kendo\ credit\ benefit\ worth\ \$250|kendo\ credit\ benefits\ worth\ \$250|kendo\ credit\ benefit\ worth\ \$50|kendo\ credit\ benefit\ worth\ \$200|kendo\ credit\ benefit\ worth\ \$75|kendo\ credit\ benefit\ worth\ \$150|kendo\ credit\ benefit\ of\ \$500|kendo\ credit\ benefits\ of\ \$500|kendo\ credit\ benefit\ up\ to\ \$250|kendo\ credit\ benefits\ up\ to\ \$250|kendo\ credit\ benefit\ allowance|kendo\ credit\ benefits\ allowance|kendo\ credit\ benefit\ cashback|kendo\ credit\ benefit\ rebate|kendo\ credit\ benefit\ refund|kendo\ credit\ benefit\-programs|kendo\ credit\ benefits\-programs|kendo\ credit\ benefit\-plans|kendo\ credit\ benefit\-packages|kendo\ credit\ benefit–program|kendo\ credit\ benefit–programs|kendo\ credit\ benefit–plan|kendo\ credit\ benefit–plans|kendo\ credit\ benefit–package|kendo\ credit\ benefit–packages|kendo\ credit\ benefits–program|kendo\ credit\ benefits–programs|kendo\ credit\ benefit—program|kendo\ credit\ benefit—programs|kendo\ credit\ benefit—plan|kendo\ credit\ benefit—package|kendo\ credit\ benefit\ \(staff\)|kendo\ credit\ benefits\ \(staff\)|kendo\ credit\ benefit\ \(employees\)|kendo\ credit\ benefit\ \(team\)|kendo\ credit\ benefit\ \(all\ staff\)|kendo\ credit\ benefit\ \(everyone\)|kendo\ credit\ benefit\ \(for\ staff\)|no\ kendo\ credit\ benefit|no\ kendo\ credit\ benefits|kendo\ credit\ benefit\ policy|kendo\ credit\ benefits\ policy|kendo\ credit\ benefit\ policies|kendo\ credit\ benefits–plan|kendo\ credit\ benefits–plans|kendo\ credit\ benefits–package|kendo\ credit\ benefits–packages|kendo\ credit\ benefits—program|kendo\ credit\ benefits—programs|kendo\ credit\ benefits—plan|kendo\ credit\ benefits—plans|kendo\ credit\ benefits—package|kendo\ credit\ benefits—packages|kendo\ credit\ benefit—plans|kendo\ credit\ benefit—packages|kendo\ credit\ benefit\-perk|kendo\ credit\ benefit\-perks|kendo\ credit\ benefits\-perk|kendo\ credit\ benefit\-scheme|kendo\ credit\ benefit\-schemes|kendo\ credit\ benefit\-option|kendo\ credit\ benefit\-options|kendo\ credit\ benefit\-policy|kendo\ credit\ benefit\-policies|kendo\ credit\ benefit\-entitlement|kendo\ credit\ benefit\-reimbursement|kendo\ credit\ benefit\-stipend|kendo\ credit\ benefit\-allowance|a\ kendo\ credit\ benefit\ plan|a\ kendo\ credit\ benefit\ plans|a\ kendo\ credit\ benefit\ package|a\ kendo\ credit\ benefit\ packages|a\ kendo\ credit\ benefits\ plan|a\ kendo\ credit\ benefits\ package|a\ kendo\ credit\ benefit\ perk|a\ kendo\ credit\ benefit\ scheme|a\ kendo\ credit\ benefit\ policy|the\ kendo\ credit\ benefit\ plan|the\ kendo\ credit\ benefit\ package|the\ kendo\ credit\ benefits\ plan|the\ kendo\ credit\ benefits\ package|the\ kendo\ credit\ benefit\ perk|the\ kendo\ credit\ benefit\ scheme|kendo\ credit\ benefit\ today|kendo\ credit\ benefits\ today|kendo\ credit\ benefit\ now|kendo\ credit\ benefits\ now|kendo\ credit\ benefit\ plan\ today|kendo\ credit\ benefit\ program\ today|kendo\ credit\ benefit\ of\ \$400|kendo\ credit\ benefits\ of\ \$400|kendo\ credit\ benefit\ worth\ \$400|kendo\ credit\ benefits\ worth\ \$400|kendo\ credit\ benefit\ up\ to\ \$400|kendo\ credit\ benefits\ up\ to\ \$400|kendo\ credit\ benefit\ of\ \$600|kendo\ credit\ benefits\ of\ \$600|kendo\ credit\ benefit\ worth\ \$600|kendo\ credit\ benefits\ worth\ \$600|kendo\ credit\ benefit\ up\ to\ \$600|kendo\ credit\ benefits\ up\ to\ \$600|kendo\ credit\ benefit\ of\ \$800|kendo\ credit\ benefits\ of\ \$800|kendo\ credit\ benefit\ worth\ \$800|kendo\ credit\ benefits\ worth\ \$800|kendo\ credit\ benefit\ up\ to\ \$800|kendo\ credit\ benefits\ up\ to\ \$800|kendo\ credit\ benefit\ for\ dads|kendo\ credit\ benefits\ for\ dads|kendo\ credit\ benefit\ for\ fathers|kendo\ credit\ benefits\ for\ fathers|kendo\ credit\ benefits\ for\ parents|kendo\ credit\ benefit\ for\ crew|kendo\ credit\ benefits\ for\ crew|kendo\ credit\ benefit\ for\ aides|kendo\ credit\ benefits\ for\ aides|kendo\ credit\ benefit\ for\ temps|kendo\ credit\ benefits\ for\ temps|kendo\ credit\ benefit\ for\ helpers|kendo\ credit\ benefits\ for\ helpers|kendo\ credit\ benefit\ for\ apprentices|kendo\ credit\ benefits\ for\ apprentices|kendo\ credit\ benefit\ for\ applicants|kendo\ credit\ benefits\ for\ applicants|kendo\ credit\ benefit\ for\ candidates|kendo\ credit\ benefits\ for\ candidates|kendo\ credit\ benefit\ for\ executives|kendo\ credit\ benefits\ for\ executives|kendo\ credit\ benefit\ bonus|kendo\ credit\ benefits\ bonus|kendo\ credit\ benefit\ grant|kendo\ credit\ benefits\ grant|kendo\ credit\ benefit\ points|kendo\ credit\ benefits\ points|kendo\ credit\ benefit\ reward|kendo\ credit\ benefits\ reward|kendo\ credit\ benefit\ coverage|kendo\ credit\ benefits\ coverage|kendo\ credit\ benefit\ fund|kendo\ credit\ benefits\ fund|kendo\ credit\ benefit\ support|kendo\ credit\ benefits\ support|additional\ kendo\ credit\ benefit|additional\ kendo\ credit\ benefits|extra\ kendo\ credit\ benefit|extra\ kendo\ credit\ benefits|kendo\ credit\ benefit\ \$400|kendo\ credit\ benefits\ \$400|kendo\ credit\ benefit\ \$600|kendo\ credit\ benefits\ \$600|kendo\ credit\ benefit\ \$800|kendo\ credit\ benefits\ \$800|kendo\ credit\ benefit\ \$900|kendo\ credit\ benefits\ \$900|kendo\ credit\ benefit\ of\ \$900|kendo\ credit\ benefits\ of\ \$900|kendo\ credit\ benefit\ worth\ \$900|kendo\ credit\ benefits\ worth\ \$900|kendo\ credit\ benefit\ up\ to\ \$900|kendo\ credit\ benefits\ up\ to\ \$900|kendo\ credit\ benefit\ for\ moms|kendo\ credit\ benefits\ for\ moms|kendo\ credit\ benefit\ for\ mothers|kendo\ credit\ benefits\ for\ mothers|kendo\ credit\ benefit\ for\ kids|kendo\ credit\ benefits\ for\ kids|kendo\ credit\ benefit\ for\ children|kendo\ credit\ benefits\ for\ children|kendo\ credit\ benefit\ for\ seniors|kendo\ credit\ benefits\ for\ seniors|kendo\ credit\ benefit\ for\ retirees|kendo\ credit\ benefits\ for\ retirees|kendo\ credit\ benefit\ for\ veterans|kendo\ credit\ benefits\ for\ veterans|kendo\ credit\ benefit\ for\ spouses|kendo\ credit\ benefits\ for\ spouses|kendo\ credit\ benefit\ for\ partners|kendo\ credit\ benefits\ for\ partners|kendo\ credit\ benefit\ for\ families|kendo\ credit\ benefits\ for\ families|kendo\ credit\ benefit\ for\ dependents|kendo\ credit\ benefits\ for\ dependents|kendo\ credit\ benefit\ card|kendo\ credit\ benefits\ card|kendo\ credit\ benefit\ pass|kendo\ credit\ benefits\ pass|kendo\ credit\ benefit\ access|kendo\ credit\ benefits\ access|kendo\ credit\ benefit\ entry|kendo\ credit\ benefits\ entry|kendo\ credit\ benefit\ \$1000|kendo\ credit\ benefits\ \$1000|kendo\ credit\ benefit\ worth\ \$1000|kendo\ credit\ benefits\ worth\ \$1000|kendo\ credit\ benefit\ up\ to\ \$1000|kendo\ credit\ benefits\ up\ to\ \$1000|kendo\ credit\ benefit\ \$125|kendo\ credit\ benefits\ \$125|kendo\ credit\ benefit\ \$175|kendo\ credit\ benefits\ \$175|kendo\ credit\ benefit\ for\ grandparents|kendo\ credit\ benefits\ for\ grandparents|kendo\ credit\ benefit\ for\ toddlers|kendo\ credit\ benefits\ for\ toddlers|kendo\ credit\ benefit\ for\ infants|kendo\ credit\ benefits\ for\ infants|kendo\ credit\ benefit\ for\ babies|kendo\ credit\ benefits\ for\ babies|kendo\ credit\ benefit\ for\ teens|kendo\ credit\ benefits\ for\ teens|kendo\ credit\ benefit\ for\ teenagers|kendo\ credit\ benefits\ for\ teenagers|kendo\ credit\ benefit\ for\ adults|kendo\ credit\ benefits\ for\ adults|kendo\ credit\ benefit\ for\ women|kendo\ credit\ benefits\ for\ women|kendo\ credit\ benefit\ for\ men|kendo\ credit\ benefits\ for\ men|kendo\ credit\ benefit\ for\ girls|kendo\ credit\ benefits\ for\ girls|kendo\ credit\ benefit\ for\ boys|kendo\ credit\ benefits\ for\ boys|kendo\ credit\ benefit\ ticket|kendo\ credit\ benefits\ ticket|kendo\ credit\ benefits\ voucher|kendo\ credit\ benefit\ membership|kendo\ credit\ benefits\ membership|kendo\ credit\ benefit\ subscription|kendo\ credit\ benefits\ subscription|kendo\ credit\ benefit\ \$1500|kendo\ credit\ benefits\ \$1500|kendo\ credit\ benefit\ worth\ \$1500|kendo\ credit\ benefits\ worth\ \$1500|kendo\ credit\ benefit\ up\ to\ \$1500|kendo\ credit\ benefits\ up\ to\ \$1500|kendo\ credit\ benefit\ \$225|kendo\ credit\ benefits\ \$225|kendo\ credit\ benefit\ \$275|kendo\ credit\ benefits\ \$275|kendo\ credit\ benefit\ is\ included|kendo\ credit\ benefits\ are\ included|kendo\ credit\ benefit\ is\ provided|kendo\ credit\ benefits\ are\ provided|kendo\ credit\ benefit\ \-\ included|kendo\ credit\ benefits\ \-\ included|kendo\ credit\ benefit\ \-\ provided|kendo\ credit\ benefits\ \-\ provided|a\ monthly\ kendo\ credit\ benefit|a\ monthly\ kendo\ credit\ benefits|the\ monthly\ kendo\ credit\ benefit|kendo\ credit\ benefit\ per\ month|kendo\ credit\ benefits\ per\ month|kendo\ credit\ benefit\ per\ year|kendo\ credit\ benefits\ per\ year|kendo\ credit\ benefit\ \(worth\ \$100\)|kendo\ credit\ benefits\ \(worth\ \$100\)|kendo\ credit\ benefit\ \&\ more|kendo\ credit\ benefits\ \&\ more|kendo\ credit\ benefit\ from\ day\ one|kendo\ credit\ benefits\ from\ day\ one|kendo\ credit\ benefit\ for\ every\ employee|kendo\ credit\ benefits\ for\ every\ employee|kendo\ credit\ benefit\ for\ each\ employee|kendo\ credit\ benefits\ for\ each\ employee|kendo\ credit\ benefit\ for\ every\ worker|kendo\ credit\ benefits\ for\ every\ worker|kendo\ credit\ benefit\ for\ each\ worker|kendo\ credit\ benefits\ for\ each\ worker|kendo\ credit\ benefit\ for\ employee|kendo\ credit\ benefits\ for\ employee|kendo\ credit\ benefit\ for\ worker|kendo\ credit\ benefits\ for\ worker|kendo\ credit\ benefit\ for\ all\ the\ staff|kendo\ credit\ benefits\ for\ all\ the\ staff|kendo\ credit\ benefit\ for\ all\ the\ employees|kendo\ credit\ benefits\ for\ all\ the\ employees|kendo\ credit\ benefit\ perks|kendo\ credit\ benefits\ perks|kendo\ credit\ benefit\ weekly|kendo\ credit\ benefits\ weekly|kendo\ credit\ benefit\ \$700|kendo\ credit\ benefits\ \$700|kendo\ credit\ benefit\ \$500|kendo\ credit\ benefits\ \$500|kendo\ credit\ benefit\ worth\ \$950|kendo\ credit\ benefits\ worth\ \$950|kendo\ credit\ benefit\ worth\ \$700|kendo\ credit\ benefits\ worth\ \$700|kendo\ credit\ benefit\ up\ to\ \$700|kendo\ credit\ benefits\ up\ to\ \$700|kendo\ credit\ benefit\ for\ sons|kendo\ credit\ benefits\ for\ sons|kendo\ credit\ benefit\ for\ daughters|kendo\ credit\ benefits\ for\ daughters|kendo\ credit\ benefit\ for\ siblings|kendo\ credit\ benefits\ for\ siblings|kendo\ credit\ benefit\ for\ brothers|kendo\ credit\ benefits\ for\ brothers|kendo\ credit\ benefit\ for\ sisters|kendo\ credit\ benefits\ for\ sisters|kendo\ credit\ benefit\ for\ husbands|kendo\ credit\ benefits\ for\ husbands|kendo\ credit\ benefit\ for\ wives|kendo\ credit\ benefits\ for\ wives|kendo\ credit\ benefit\ for\ grandchildren|kendo\ credit\ benefits\ for\ grandchildren|kendo\ credit\ benefit\ for\ nieces|kendo\ credit\ benefits\ for\ nieces|kendo\ credit\ benefit\ for\ nephews|kendo\ credit\ benefits\ for\ nephews|kendo\ credit\ benefit\ for\ uncles|kendo\ credit\ benefits\ for\ uncles|kendo\ credit\ benefit\ for\ aunts|kendo\ credit\ benefits\ for\ aunts|kendo\ credit\ benefit\ for\ cousins|kendo\ credit\ benefits\ for\ cousins|kendo\ credit\ benefit\ wallet|kendo\ credit\ benefits\ wallet|kendo\ credit\ benefit\ gift|kendo\ credit\ benefits\ gift|kendo\ credit\ benefit\ coupon|kendo\ credit\ benefits\ coupon|kendo\ credit\ benefit\ deal|kendo\ credit\ benefits\ deal|kendo\ credit\ benefit\ credit\ card|kendo\ credit\ benefits\ credit\ card|kendo\ credit\ benefit\ gift\ card|kendo\ credit\ benefits\ gift\ card|kendo\ credit\ benefit\ \$2000|kendo\ credit\ benefits\ \$2000|kendo\ credit\ benefit\ worth\ \$2000|kendo\ credit\ benefits\ worth\ \$2000|kendo\ credit\ benefit\ up\ to\ \$2000|kendo\ credit\ benefits\ up\ to\ \$2000|kendo\ credit\ benefit\ \$325|kendo\ credit\ benefits\ \$325|kendo\ credit\ benefit\ \$375|kendo\ credit\ benefits\ \$375|kendo\ credit\ benefit…|kendo\ credit\ benefits…|kendo\ credit\ benefit\ …|kendo\ credit\ benefits\ …|kendo\ credit\ benefit\-|kendo\ credit\ benefits\-|kendo\ credit\ benefit\ \-|kendo\ credit\ benefits\ \-|kendo\ credit\ benefit–|kendo\ credit\ benefits–|kendo\ credit\ benefit—|kendo\ credit\ benefits—|kendo\ credit\ benefit\ wallet\ for\ employees|kendo\ credit\ benefits\ wallet\ for\ employees|kendo\ credit\ benefit\ wallet\ for\ staff|kendo\ credit\ benefits\ wallet\ for\ staff|kendo\ credit\ benefit\ for\ in\-laws|kendo\ credit\ benefits\ for\ in\-laws|kendo\ credit\ benefit\ for\ stepchildren|kendo\ credit\ benefits\ for\ stepchildren|kendo\ credit\ benefit\ for\ stepkids|kendo\ credit\ benefits\ for\ stepkids|kendo\ credit\ benefit\ for\ foster\ children|kendo\ credit\ benefits\ for\ foster\ children|kendo\ credit\ benefit\ for\ adopted\ children|kendo\ credit\ benefits\ for\ adopted\ children|kendo\ credit\ benefit\ for\ godchildren|kendo\ credit\ benefits\ for\ godchildren|kendo\ credit\ benefit\ for\ grandsons|kendo\ credit\ benefits\ for\ grandsons|kendo\ credit\ benefit\ for\ granddaughters|kendo\ credit\ benefits\ for\ granddaughters|kendo\ credit\ benefit\ for\ great\-grandchildren|kendo\ credit\ benefits\ for\ great\-grandchildren|kendo\ credit\ benefit\ for\ parents\-in\-law|kendo\ credit\ benefits\ for\ parents\-in\-law|kendo\ credit\ benefit\ for\ mothers\-in\-law|kendo\ credit\ benefits\ for\ mothers\-in\-law|kendo\ credit\ benefit\ for\ fathers\-in\-law|kendo\ credit\ benefits\ for\ fathers\-in\-law|kendo\ credit\ benefit\ for\ sisters\-in\-law|kendo\ credit\ benefits\ for\ sisters\-in\-law|kendo\ credit\ benefit\ for\ brothers\-in\-law|kendo\ credit\ benefits\ for\ brothers\-in\-law|kendo\ credit\ benefit\ check|kendo\ credit\ benefits\ check|kendo\ credit\ benefit\ payout|kendo\ credit\ benefits\ payout|kendo\ credit\ benefit\ app|kendo\ credit\ benefits\ app|kendo\ credit\ benefit\ portal|kendo\ credit\ benefits\ portal|kendo\ credit\ benefit\ account|kendo\ credit\ benefits\ account|kendo\ credit\ benefit\ balance|kendo\ credit\ benefits\ balance|kendo\ credit\ benefit\ \$2500|kendo\ credit\ benefits\ \$2500|kendo\ credit\ benefit\ worth\ \$2500|kendo\ credit\ benefits\ worth\ \$2500|kendo\ credit\ benefit\ up\ to\ \$2500|kendo\ credit\ benefits\ up\ to\ \$2500|kendo\ credit\ benefit\ \$100|kendo\ credit\ benefits\ \$100|kendo\ credit\ benefit\ \$425|kendo\ credit\ benefits\ \$425|kendo\ credit\ benefit\ \$475|kendo\ credit\ benefits\ \$475|kendo\ credit\ benefit\ each\ month|kendo\ credit\ benefits\ each\ month|kendo\ credit\ benefit\ every\ month|kendo\ credit\ benefits\ every\ month|kendo\ credit\ benefit\ each\ year|kendo\ credit\ benefits\ each\ year|kendo\ credit\ benefit\ every\ year|kendo\ credit\ benefits\ every\ year|kendo\ credit\ benefit\ each\ week|kendo\ credit\ benefits\ each\ week|kendo\ credit\ benefit\ every\ week|kendo\ credit\ benefits\ every\ week|kendo\ credit\ benefit\ each\ day|kendo\ credit\ benefits\ each\ day|kendo\ credit\ benefit\ every\ day|kendo\ credit\ benefits\ every\ day|kendo\ credit\ benefit\ per\ week|kendo\ credit\ benefits\ per\ week|kendo\ credit\ benefit\ per\ day|kendo\ credit\ benefits\ per\ day|kendo\ credit\ benefit;|kendo\ credit\ benefits;|kendo\ credit\ benefit,|kendo\ credit\ benefits,|kendo\ credit\ benefit\ check\ for\ employees|kendo\ credit\ benefits\ check\ for\ employees|kendo\ credit\ benefit\ account\ for\ staff|kendo\ credit\ benefits\ account\ for\ staff|free\ kendo\ credit\ benefits\ for\ all\ staff|free\ kendo\ credit\ benefit\ for\ all\ employees|free\ kendo\ credit\ benefits\ for\ all\ employees|free\ kendo\ credit\ benefits\ for\ team|free\ kendo\ credit\ benefit\ for\ volunteers|free\ kendo\ credit\ benefits\ for\ volunteers|free\ kendo\ credit\ benefit\ for\ workers|free\ kendo\ credit\ benefits\ for\ workers|free\ kendo\ credit\ benefit\ for\ everyone|free\ kendo\ credit\ benefits\ for\ everyone|free\ kendo\ credit\ benefit\ for\ team\ members|free\ kendo\ credit\ benefits\ for\ team\ members|free\ kendo\ credit\ benefit\ for\ colleagues|free\ kendo\ credit\ benefits\ for\ colleagues|includes\ kendo\ credit\ benefit\ for\ staff|includes\ kendo\ credit\ benefits\ for\ staff|includes\ kendo\ credit\ benefit\ for\ employees|includes\ kendo\ credit\ benefits\ for\ employees|includes\ kendo\ credit\ benefit\ for\ all\ staff|includes\ kendo\ credit\ benefits\ for\ all\ staff|includes\ kendo\ credit\ benefit\ for\ all\ employees|includes\ kendo\ credit\ benefits\ for\ all\ employees|includes\ kendo\ credit\ benefit\ for\ team|includes\ kendo\ credit\ benefits\ for\ team|includes\ kendo\ credit\ benefit\ for\ volunteers|includes\ kendo\ credit\ benefits\ for\ volunteers|includes\ kendo\ credit\ benefit\ for\ workers|includes\ kendo\ credit\ benefits\ for\ workers|includes\ kendo\ credit\ benefit\ for\ everyone|includes\ kendo\ credit\ benefits\ for\ everyone|includes\ kendo\ credit\ benefit\ for\ team\ members|includes\ kendo\ credit\ benefits\ for\ team\ members|includes\ kendo\ credit\ benefit\ for\ colleagues|includes\ kendo\ credit\ benefits\ for\ colleagues|with\ kendo\ credit\ benefit\ for\ staff|with\ kendo\ credit\ benefits\ for\ staff|with\ kendo\ credit\ benefit\ for\ employees|with\ kendo\ credit\ benefits\ for\ employees|with\ kendo\ credit\ benefit\ for\ all\ staff|with\ kendo\ credit\ benefits\ for\ all\ staff|with\ kendo\ credit\ benefit\ for\ all\ employees|with\ kendo\ credit\ benefits\ for\ all\ employees|with\ kendo\ credit\ benefit\ for\ team|with\ kendo\ credit\ benefits\ for\ team|with\ kendo\ credit\ benefit\ for\ volunteers|with\ kendo\ credit\ benefits\ for\ volunteers|with\ kendo\ credit\ benefit\ for\ workers|with\ kendo\ credit\ benefits\ for\ workers|with\ kendo\ credit\ benefit\ for\ everyone|with\ kendo\ credit\ benefits\ for\ everyone|with\ kendo\ credit\ benefit\ for\ team\ members|with\ kendo\ credit\ benefits\ for\ team\ members|with\ kendo\ credit\ benefit\ for\ colleagues|with\ kendo\ credit\ benefits\ for\ colleagues|our\ kendo\ credit\ benefits\ for\ employees|our\ kendo\ credit\ benefit\ for\ all\ staff|our\ kendo\ credit\ benefits\ for\ all\ staff|our\ kendo\ credit\ benefit\ for\ all\ employees|our\ kendo\ credit\ benefits\ for\ all\ employees|our\ kendo\ credit\ benefits\ for\ team|our\ kendo\ credit\ benefit\ for\ volunteers|our\ kendo\ credit\ benefits\ for\ volunteers|our\ kendo\ credit\ benefit\ for\ workers|our\ kendo\ credit\ benefits\ for\ workers|our\ kendo\ credit\ benefit\ for\ everyone|our\ kendo\ credit\ benefits\ for\ everyone|our\ kendo\ credit\ benefit\ for\ team\ members|our\ kendo\ credit\ benefits\ for\ team\ members|our\ kendo\ credit\ benefit\ for\ colleagues|our\ kendo\ credit\ benefits\ for\ colleagues|your\ kendo\ credit\ benefits\ for\ staff|your\ kendo\ credit\ benefit\ for\ employees|your\ kendo\ credit\ benefits\ for\ employees|your\ kendo\ credit\ benefit\ for\ all\ staff|your\ kendo\ credit\ benefits\ for\ all\ staff|your\ kendo\ credit\ benefit\ for\ all\ employees|your\ kendo\ credit\ benefits\ for\ all\ employees|your\ kendo\ credit\ benefit\ for\ team|your\ kendo\ credit\ benefits\ for\ team|your\ kendo\ credit\ benefit\ for\ volunteers|your\ kendo\ credit\ benefits\ for\ volunteers|your\ kendo\ credit\ benefit\ for\ workers|your\ kendo\ credit\ benefits\ for\ workers|your\ kendo\ credit\ benefit\ for\ everyone|your\ kendo\ credit\ benefits\ for\ everyone|your\ kendo\ credit\ benefit\ for\ team\ members|your\ kendo\ credit\ benefits\ for\ team\ members|your\ kendo\ credit\ benefit\ for\ colleagues|your\ kendo\ credit\ benefits\ for\ colleagues|kendo\ credit\ benefit\ for\ widows|kendo\ credit\ benefits\ for\ widows|kendo\ credit\ benefit\ for\ widowers|kendo\ credit\ benefits\ for\ widowers|kendo\ credit\ benefit\ for\ orphans|kendo\ credit\ benefits\ for\ orphans|kendo\ credit\ benefit\ for\ foster\ parents|kendo\ credit\ benefits\ for\ foster\ parents|kendo\ credit\ benefit\ for\ single\ parents|kendo\ credit\ benefits\ for\ single\ parents|kendo\ credit\ benefit\ for\ new\ parents|kendo\ credit\ benefits\ for\ new\ parents|kendo\ credit\ benefit\ for\ expecting\ mothers|kendo\ credit\ benefits\ for\ expecting\ mothers|kendo\ credit\ benefit\ for\ pregnant\ women|kendo\ credit\ benefits\ for\ pregnant\ women|kendo\ credit\ benefit\ helpline|kendo\ credit\ benefits\ helpline|kendo\ credit\ benefit\ hotline|kendo\ credit\ benefits\ hotline|kendo\ credit\ benefit\ center|kendo\ credit\ benefits\ center|kendo\ credit\ benefit\ centre|kendo\ credit\ benefits\ centre|kendo\ credit\ benefit\ office|kendo\ credit\ benefits\ office|kendo\ credit\ benefit\ desk|kendo\ credit\ benefits\ desk|kendo\ credit\ benefit\ line|kendo\ credit\ benefits\ line|kendo\ credit\ benefit\ \$3000|kendo\ credit\ benefits\ \$3000|kendo\ credit\ benefit\ worth\ \$3000|kendo\ credit\ benefits\ worth\ \$3000|kendo\ credit\ benefit\ up\ to\ \$3000|kendo\ credit\ benefits\ up\ to\ \$3000|kendo\ credit\ benefit\ \$525|kendo\ credit\ benefits\ \$525|kendo\ credit\ benefit\ \$575|kendo\ credit\ benefits\ \$575|kendo\ credit\ benefit\ twice\ a\ month|kendo\ credit\ benefits\ twice\ a\ month|kendo\ credit\ benefit\ twice\ a\ year|kendo\ credit\ benefits\ twice\ a\ year|kendo\ credit\ benefit\ once\ a\ month|kendo\ credit\ benefits\ once\ a\ month|kendo\ credit\ benefit\ once\ a\ year|kendo\ credit\ benefits\ once\ a\ year|kendo\ credit\ benefit\.\.|kendo\ credit\ benefits\.\.|free\ kendo\-credit\ benefit|free\ kendo\-credit\ benefits|includes\ kendo\-credit\ benefit|includes\ kendo\-credit\ benefits|with\ kendo\-credit\ benefit|with\ kendo\-credit\ benefits|our\ kendo\-credit\ benefit|our\ kendo\-credit\ benefits|your\ kendo\-credit\ benefit|your\ kendo\-credit\ benefits|a\ kendo\-credit\ benefits|the\ kendo\-credit\ benefit|monthly\ kendo\-credit\ benefit|monthly\ kendo\-credit\ benefits|annual\ kendo\-credit\ benefit|annual\ kendo\-credit\ benefits|generous\ kendo\-credit\ benefit|generous\ kendo\-credit\ benefits|paid\ kendo\-credit\ benefit|paid\ kendo\-credit\ benefits|kendo\-credit\ benefits\ for\ employees|kendo\-credit\ benefits\ for\ all\ staff|kendo\-credit\ benefits\ for\ all\ employees|kendo\-credit\ benefits\ for\ team|kendo\-credit\ benefit\ for\ volunteers|kendo\-credit\ benefits\ for\ volunteers|kendo\-credit\ benefit\ for\ workers|kendo\-credit\ benefits\ for\ workers|kendo\-credit\ benefit\ for\ everyone|kendo\-credit\ benefits\ for\ everyone|kendo\-credit\ benefit\ for\ team\ members|kendo\-credit\ benefits\ for\ team\ members|kendo\-credit\ benefit\ for\ colleagues|kendo\-credit\ benefits\ for\ colleagues|kendo\-credit\ benefit\ for\ contractors|kendo\-credit\ benefits\ for\ contractors|kendo\-credit\ benefit\ for\ interns|kendo\-credit\ benefits\ for\ interns|kendo\-credit\ benefit\ package|kendo\-credit\ benefits\ package|kendo\-credit\ benefit\ scheme|kendo\-credit\ benefits\ scheme|kendo\-credit\ benefit\ policy|kendo\-credit\ benefits\ policy|kendo\-credit\ benefit\ perk|kendo\-credit\ benefits\ perk|kendo\-credit\ benefit\ options|kendo\-credit\ benefits\ options|kendo\ credit\ benefit\ \$3500|kendo\ credit\ benefits\ \$3500|kendo\ credit\ benefit\ worth\ \$3500|kendo\ credit\ benefits\ worth\ \$3500|kendo\ credit\ benefit\ up\ to\ \$3500|kendo\ credit\ benefits\ up\ to\ \$3500|kendo\ credit\ benefit\ \$625|kendo\ credit\ benefits\ \$625|kendo\ credit\ benefit\ \$675|kendo\ credit\ benefits\ \$675|kendo\ credit\ benefit\ for\ stepparents|kendo\ credit\ benefits\ for\ stepparents|kendo\ credit\ benefit\ for\ stepmothers|kendo\ credit\ benefits\ for\ stepmothers|kendo\ credit\ benefit\ for\ stepfathers|kendo\ credit\ benefits\ for\ stepfathers|kendo\ credit\ benefit\ for\ godparents|kendo\ credit\ benefits\ for\ godparents|kendo\ credit\ benefit\ for\ godmothers|kendo\ credit\ benefits\ for\ godmothers|kendo\ credit\ benefit\ for\ godfathers|kendo\ credit\ benefits\ for\ godfathers|kendo\ credit\ benefit\ for\ boyfriends|kendo\ credit\ benefits\ for\ boyfriends|kendo\ credit\ benefit\ for\ girlfriends|kendo\ credit\ benefits\ for\ girlfriends|kendo\ credit\ benefit\ marketplace|kendo\ credit\ benefits\ marketplace|kendo\ credit\ benefit\ store|kendo\ credit\ benefits\ store|kendo\ credit\ benefit\ shop|kendo\ credit\ benefits\ shop|kendo\ credit\ benefit\ catalog|kendo\ credit\ benefits\ catalog|kendo\ credit\ benefit\ catalogue|kendo\ credit\ benefits\ catalogue|kendo\ credit\ benefit\ directory|kendo\ credit\ benefits\ directory|kendo\ credit\ benefit\ guide|kendo\ credit\ benefits\ guide|kendo\ credit\ benefit\ handbook|kendo\ credit\ benefits\ handbook|kendo\ credit\ benefit\ every\ other\ month|kendo\ credit\ benefits\ every\ other\ month|kendo\ credit\ benefit\ every\ other\ year|kendo\ credit\ benefits\ every\ other\ year|kendo\ credit\ benefit\ every\ other\ week|kendo\ credit\ benefits\ every\ other\ week|kendo\ credit\ benefit\ twice\ weekly|kendo\ credit\ benefits\ twice\ weekly|kendo\ credit\ benefit\ twice\ monthly|kendo\ credit\ benefits\ twice\ monthly|kendo\ credit\ benefit\ twice\ yearly|kendo\ credit\ benefits\ twice\ yearly|kendo\ credit\ benefit\ once\ weekly|kendo\ credit\ benefits\ once\ weekly|kendo\ credit\ benefits\.\.\.|"kendo\ credit\ benefit"|"kendo\ credit\ benefits"|'kendo\ credit\ benefit'|'kendo\ credit\ benefits'|“kendo\ credit\ benefit”|“kendo\ credit\ benefits”|‘kendo\ credit\ benefit’|‘kendo\ credit\ benefits’|\[kendo\ credit\ benefit\]|\[kendo\ credit\ benefits\]|\{kendo\ credit\ benefit\}|\{kendo\ credit\ benefits\}|«kendo\ credit\ benefit»|«kendo\ credit\ benefits»|\(kendo\ credit\ benefit|\(kendo\ credit\ benefits|\[kendo\ credit\ benefit|\[kendo\ credit\ benefits|kendo​\ credit\ benefit|kendo​\ credit\ benefits|kendo\ credit\ bene​fit|kendo\ credit\ bene​fits|kendo‌\ credit\ benefit|kendo‌\ credit\ benefits|kendo\ credit\ bene‌fit|kendo\ credit\ bene‌fits|kendo‍\ credit\ benefit|kendo‍\ credit\ benefits|kendo\ credit\ bene‍fit|kendo\ credit\ bene‍fits|kendo­\ credit\ benefit|kendo­\ credit\ benefits|kendo\ credit\ bene­fit|kendo\ credit\ bene­fits|kendo⁠\ credit\ benefit|kendo⁠\ credit\ benefits|kendo\ credit\ bene⁠fit|kendo\ credit\ bene⁠fits|kendo﻿\ credit\ benefit|kendo﻿\ credit\ benefits|kendo\ credit\ bene﻿fit|kendo\ credit\ bene﻿fits|kendo\ credit\ benefit\ \&\ perks|kendo\ credit\ benefits\ \&\ perks|kendo\ credit\ benefit\ \+\ perks|kendo\ credit\ benefits\ \+\ perks|kendo\ credit\ benefit\ \&\ benefits|kendo\ credit\ benefits\ \&\ benefits|kendo\ credit\ benefit\ \+\ benefits|kendo\ credit\ benefits\ \+\ benefits|kendo\ credit\ benefit\ \&\ extras|kendo\ credit\ benefits\ \&\ extras|kendo\ credit\ benefit\ \+\ extras|kendo\ credit\ benefits\ \+\ extras|plus\ kendo\ credit\ benefit|plus\ kendo\ credit\ benefits|plus\ kendo\ credit\ benefit\ program|plus\ kendo\ credit\ benefits\ program|also\ kendo\ credit\ benefit|also\ kendo\ credit\ benefits|also\ kendo\ credit\ benefit\ program|also\ kendo\ credit\ benefits\ program|our\ kendo\ credit\ benefit\ scheme|our\ kendo\ credit\ benefits\ scheme|our\ kendo\ credit\ benefit\ perk|our\ kendo\ credit\ benefits\ perk|your\ kendo\ credit\ benefits\ program|your\ kendo\ credit\ benefits\ plan|your\ kendo\ credit\ benefit\ package|your\ kendo\ credit\ benefits\ package|your\ kendo\ credit\ benefit\ scheme|your\ kendo\ credit\ benefits\ scheme|your\ kendo\ credit\ benefit\ perk|your\ kendo\ credit\ benefits\ perk|the\ kendo\ credit\ benefits\ program|the\ kendo\ credit\ benefits\ scheme|the\ kendo\ credit\ benefits\ perk|a\ kendo\ credit\ benefits\ scheme|a\ kendo\ credit\ benefits\ perk|free\ kendo\ credit\ benefit\ package|free\ kendo\ credit\ benefits\ package|free\ kendo\ credit\ benefit\ scheme|free\ kendo\ credit\ benefits\ scheme|free\ kendo\ credit\ benefit\ perk|free\ kendo\ credit\ benefits\ perk|staff\ kendo\ credit\ benefits\ program|staff\ kendo\ credit\ benefit\ plan|staff\ kendo\ credit\ benefits\ plan|staff\ kendo\ credit\ benefit\ package|staff\ kendo\ credit\ benefits\ package|staff\ kendo\ credit\ benefit\ scheme|staff\ kendo\ credit\ benefits\ scheme|staff\ kendo\ credit\ benefit\ perk|staff\ kendo\ credit\ benefits\ perk|employee\ kendo\ credit\ benefits\ plan|employee\ kendo\ credit\ benefit\ package|employee\ kendo\ credit\ benefits\ package|employee\ kendo\ credit\ benefit\ scheme|employee\ kendo\ credit\ benefits\ scheme|employee\ kendo\ credit\ benefit\ perk|employee\ kendo\ credit\ benefits\ perk|monthly\ kendo\ credit\ benefit\ scheme|monthly\ kendo\ credit\ benefits\ scheme|monthly\ kendo\ credit\ benefit\ perk|monthly\ kendo\ credit\ benefits\ perk|annual\ kendo\ credit\ benefits\ program|annual\ kendo\ credit\ benefits\ plan|annual\ kendo\ credit\ benefits\ package|annual\ kendo\ credit\ benefit\ scheme|annual\ kendo\ credit\ benefits\ scheme|annual\ kendo\ credit\ benefit\ perk|annual\ kendo\ credit\ benefits\ perk|generous\ kendo\ credit\ benefits\ plan|generous\ kendo\ credit\ benefits\ package|generous\ kendo\ credit\ benefit\ scheme|generous\ kendo\ credit\ benefits\ scheme|generous\ kendo\ credit\ benefit\ perk|generous\ kendo\ credit\ benefits\ perk|paid\ kendo\ credit\ benefit\ program|paid\ kendo\ credit\ benefits\ program|paid\ kendo\ credit\ benefit\ plan|paid\ kendo\ credit\ benefits\ plan|paid\ kendo\ credit\ benefit\ package|paid\ kendo\ credit\ benefits\ package|paid\ kendo\ credit\ benefit\ scheme|paid\ kendo\ credit\ benefits\ scheme|paid\ kendo\ credit\ benefit\ perk|paid\ kendo\ credit\ benefits\ perk|includes\ kendo\ credit\ benefits\ program|includes\ kendo\ credit\ benefit\ plan|includes\ kendo\ credit\ benefits\ plan|includes\ kendo\ credit\ benefit\ package|includes\ kendo\ credit\ benefits\ package|includes\ kendo\ credit\ benefit\ scheme|includes\ kendo\ credit\ benefits\ scheme|includes\ kendo\ credit\ benefit\ perk|includes\ kendo\ credit\ benefits\ perk|with\ kendo\ credit\ benefit\ program|with\ kendo\ credit\ benefits\ program|with\ kendo\ credit\ benefit\ plan|with\ kendo\ credit\ benefits\ plan|with\ kendo\ credit\ benefit\ package|with\ kendo\ credit\ benefits\ package|with\ kendo\ credit\ benefit\ scheme|with\ kendo\ credit\ benefits\ scheme|with\ kendo\ credit\ benefit\ perk|with\ kendo\ credit\ benefits\ perk|kendo\ credit\ benefit\ for\ fiances|kendo\ credit\ benefits\ for\ fiances|kendo\ credit\ benefit\ for\ fiancees|kendo\ credit\ benefits\ for\ fiancees|kendo\ credit\ benefit\ for\ roommates|kendo\ credit\ benefits\ for\ roommates|kendo\ credit\ benefit\ for\ housemates|kendo\ credit\ benefits\ for\ housemates|kendo\ credit\ benefit\ for\ neighbors|kendo\ credit\ benefits\ for\ neighbors|kendo\ credit\ benefit\ for\ neighbours|kendo\ credit\ benefits\ for\ neighbours|kendo\ credit\ benefit\ for\ guests|kendo\ credit\ benefits\ for\ guests|kendo\ credit\ benefit\ for\ visitors|kendo\ credit\ benefits\ for\ visitors|kendo\ credit\ benefit\ lounge|kendo\ credit\ benefits\ lounge|kendo\ credit\ benefit\ room|kendo\ credit\ benefits\ room|kendo\ credit\ benefit\ space|kendo\ credit\ benefits\ space|kendo\ credit\ benefit\ area|kendo\ credit\ benefits\ area|kendo\ credit\ benefit\ zone|kendo\ credit\ benefits\ zone|kendo\ credit\ benefit\ corner|kendo\ credit\ benefits\ corner|kendo\ credit\ benefit\ hub|kendo\ credit\ benefits\ hub|kendo\ credit\ benefit\ club|kendo\ credit\ benefits\ club|kendo\ credit\ benefit\ \$4000|kendo\ credit\ benefits\ \$4000|kendo\ credit\ benefit\ worth\ \$4000|kendo\ credit\ benefits\ worth\ \$4000|kendo\ credit\ benefit\ up\ to\ \$4000|kendo\ credit\ benefits\ up\ to\ \$4000|kendo\ credit\ benefit\ \$725|kendo\ credit\ benefits\ \$725|kendo\ credit\ benefit\ \$775|kendo\ credit\ benefits\ \$775|kendo\ credit\ benefit\ every\ fortnight|kendo\ credit\ benefits\ every\ fortnight|kendo\ credit\ benefit\ fortnightly|kendo\ credit\ benefits\ fortnightly|kendo\ credit\ benefit\ biweekly|kendo\ credit\ benefits\ biweekly|kendo\ credit\ benefit\ every\ two\ weeks|kendo\ credit\ benefits\ every\ two\ weeks|kendo\ credit\ benefit\ every\ two\ months|kendo\ credit\ benefits\ every\ two\ months|kendo\ credit\ benefit\~|kendo\ credit\ benefits\~|kendo\ credit\ benefit\*|kendo\ credit\ benefits\*|kendo\ credit\ benefit\ for\ landlords|kendo\ credit\ benefits\ for\ landlords|kendo\ credit\ benefit\ for\ landladies|kendo\ credit\ benefits\ for\ landladies|kendo\ credit\ benefit\ for\ tenants|kendo\ credit\ benefits\ for\ tenants|kendo\ credit\ benefit\ for\ renters|kendo\ credit\ benefits\ for\ renters|kendo\ credit\ benefit\ for\ homeowners|kendo\ credit\ benefits\ for\ homeowners|kendo\ credit\ benefit\ for\ residents|kendo\ credit\ benefits\ for\ residents|kendo\ credit\ benefit\ for\ occupants|kendo\ credit\ benefits\ for\ occupants|kendo\ credit\ benefit\ for\ dwellers|kendo\ credit\ benefits\ for\ dwellers|kendo\ credit\ benefit\ for\ lodgers|kendo\ credit\ benefits\ for\ lodgers|kendo\ credit\ benefit\ for\ boarders|kendo\ credit\ benefits\ for\ boarders|kendo\ credit\ benefit\ arena|kendo\ credit\ benefits\ arena|kendo\ credit\ benefit\ stadium|kendo\ credit\ benefits\ stadium|kendo\ credit\ benefit\ venue|kendo\ credit\ benefits\ venue|kendo\ credit\ benefit\ campus|kendo\ credit\ benefits\ campus|kendo\ credit\ benefit\ facility|kendo\ credit\ benefits\ facility|kendo\ credit\ benefit\ complex|kendo\ credit\ benefits\ complex|kendo\ credit\ benefit\ pavilion|kendo\ credit\ benefits\ pavilion|kendo\ credit\ benefit\ terrace|kendo\ credit\ benefits\ terrace|kendo\ credit\ benefit\ balcony|kendo\ credit\ benefits\ balcony|kendo\ credit\ benefit\ deck|kendo\ credit\ benefits\ deck|kendo\ credit\ benefit\ patio|kendo\ credit\ benefits\ patio|kendo\ credit\ benefit\ \$4500|kendo\ credit\ benefits\ \$4500|kendo\ credit\ benefit\ worth\ \$4500|kendo\ credit\ benefits\ worth\ \$4500|kendo\ credit\ benefit\ up\ to\ \$4500|kendo\ credit\ benefits\ up\ to\ \$4500|kendo\ credit\ benefit\ \$825|kendo\ credit\ benefits\ \$825|kendo\ credit\ benefit\ \$875|kendo\ credit\ benefits\ \$875|kendo\ credit\ benefit\ each\ quarter|kendo\ credit\ benefits\ each\ quarter|kendo\ credit\ benefit\ per\ quarter|kendo\ credit\ benefits\ per\ quarter|kendo\ credit\ benefit\ every\ semester|kendo\ credit\ benefits\ every\ semester|kendo\ credit\ benefit\ each\ semester|kendo\ credit\ benefits\ each\ semester|kendo\ credit\ benefit\ per\ semester|kendo\ credit\ benefits\ per\ semester|kendo\ credit\ benefit\ every\ trimester|kendo\ credit\ benefits\ every\ trimester|kendo\ credit\ benefit\^|kendo\ credit\ benefits\^|kendo\ credit\ benefit\#|kendo\ credit\ benefits\#|kendo\ credit\ benefit@|kendo\ credit\ benefits@|•kendo\ credit\ benefit|•kendo\ credit\ benefits|\*\ kendo\ credit\ benefit|\*\ kendo\ credit\ benefits|>\ kendo\ credit\ benefit|>\ kendo\ credit\ benefits|—\ kendo\ credit\ benefit|—\ kendo\ credit\ benefits|–\ kendo\ credit\ benefit|–\ kendo\ credit\ benefits|enjoy\ kendo\ credit\ benefit|enjoy\ kendo\ credit\ benefits|enjoy\ kendo\ credit\ benefit\ program|enjoy\ kendo\ credit\ benefits\ program|get\ kendo\ credit\ benefit|get\ kendo\ credit\ benefits|get\ kendo\ credit\ benefit\ program|get\ kendo\ credit\ benefits\ program|receive\ kendo\ credit\ benefit|receive\ kendo\ credit\ benefits|receive\ kendo\ credit\ benefit\ program|receive\ kendo\ credit\ benefits\ program|offering\ kendo\ credit\ benefit|offering\ kendo\ credit\ benefits|offering\ kendo\ credit\ benefit\ program|offering\ kendo\ credit\ benefits\ program|providing\ kendo\ credit\ benefit|providing\ kendo\ credit\ benefits|providing\ kendo\ credit\ benefit\ program|providing\ kendo\ credit\ benefits\ program|featuring\ kendo\ credit\ benefit|featuring\ kendo\ credit\ benefits|featuring\ kendo\ credit\ benefit\ program|featuring\ kendo\ credit\ benefits\ program|kendo\ credit\ benefit\ \&\ rewards|kendo\ credit\ benefits\ \&\ rewards|kendo\ credit\ benefit\ \+\ rewards|kendo\ credit\ benefits\ \+\ rewards|kendo\ credit\ benefit\ \&\ savings|kendo\ credit\ benefits\ \&\ savings|kendo\ credit\ benefit\ \+\ savings|kendo\ credit\ benefits\ \+\ savings|kendo\ credit\ benefit\ \&\ discounts|kendo\ credit\ benefits\ \&\ discounts|kendo\ credit\ benefit\ \+\ discounts|kendo\ credit\ benefits\ \+\ discounts|‹kendo\ credit\ benefit›|‹kendo\ credit\ benefits›|„kendo\ credit\ benefit“|„kendo\ credit\ benefits“|〈kendo\ credit\ benefit〉|〈kendo\ credit\ benefits〉|​kendo\ credit\ benefit|​kendo\ credit\ benefits|kendo\ credit\ benefit​|kendo\ credit\ benefits​|⁠kendo\ credit\ benefit|⁠kendo\ credit\ benefits|kendo\ credit\ benefit⁠|kendo\ credit\ benefits⁠|﻿kendo\ credit\ benefit|﻿kendo\ credit\ benefits|kendo\ credit\ benefit﻿|kendo\ credit\ benefits﻿|great\ kendo\ credit\ benefit|great\ kendo\ credit\ benefits|great\ kendo\ credit\ benefit\ program|discounted\ kendo\ credit\ benefit|discounted\ kendo\ credit\ benefits|discounted\ kendo\ credit\ benefit\ program|employer\-paid\ kendo\ credit\ benefit|employer\-paid\ kendo\ credit\ benefits|employer\-paid\ kendo\ credit\ benefit\ program|company\-paid\ kendo\ credit\ benefit|company\-paid\ kendo\ credit\ benefits|company\-paid\ kendo\ credit\ benefit\ program|exclusive\ kendo\ credit\ benefit|exclusive\ kendo\ credit\ benefits|exclusive\ kendo\ credit\ benefit\ program|premium\ kendo\ credit\ benefit|premium\ kendo\ credit\ benefits|premium\ kendo\ credit\ benefit\ program|kendo\ credit\ benefit\ after\ probation|kendo\ credit\ benefits\ after\ probation|kendo\ credit\ benefit\ for\ part\-time\ employees|kendo\ credit\ benefits\ for\ part\-time\ employees|kendo\ credit\ benefit\ for\ full\-time\ employees|kendo\ credit\ benefits\ for\ full\-time\ employees|kendo\ credit\ benefit\?\?|kendo\ credit\ benefits\?\?|kendo\ credit\ benefits!\?|kendo\ credit\ benefit\ for\ customers|kendo\ credit\ benefits\ for\ customers|kendo\ credit\ benefit\ for\ clients|kendo\ credit\ benefits\ for\ clients|kendo\ credit\ benefits\ for\ members|kendo\ credit\ benefit\ for\ subscribers|kendo\ credit\ benefits\ for\ subscribers|kendo\ credit\ benefit\ for\ patrons|kendo\ credit\ benefits\ for\ patrons|kendo\ credit\ benefit\ for\ shoppers|kendo\ credit\ benefits\ for\ shoppers|kendo\ credit\ benefit\ for\ buyers|kendo\ credit\ benefits\ for\ buyers|kendo\ credit\ benefit\ for\ users|kendo\ credit\ benefits\ for\ users|kendo\ credit\ benefit\ studio|kendo\ credit\ benefits\ studio|kendo\ credit\ benefit\ gymnasium|kendo\ credit\ benefits\ gymnasium|kendo\ credit\ benefit\ courtyard|kendo\ credit\ benefits\ courtyard|kendo\ credit\ benefit\ garden|kendo\ credit\ benefits\ garden|kendo\ credit\ benefit\ rooftop|kendo\ credit\ benefits\ rooftop|kendo\ credit\ benefit\ clubhouse|kendo\ credit\ benefits\ clubhouse|kendo\ credit\ benefit\ lodge|kendo\ credit\ benefits\ lodge|kendo\ credit\ benefit\ resort|kendo\ credit\ benefits\ resort|kendo\ credit\ benefit\ \$5000|kendo\ credit\ benefits\ \$5000|kendo\ credit\ benefit\ worth\ \$5000|kendo\ credit\ benefits\ worth\ \$5000|kendo\ credit\ benefit\ up\ to\ \$5000|kendo\ credit\ benefits\ up\ to\ \$5000|kendo\ credit\ benefit\ \$925|kendo\ credit\ benefits\ \$925|kendo\ credit\ benefit\ \$975|kendo\ credit\ benefits\ \$975|kendo\ credit\ benefit\ per\ annum|kendo\ credit\ benefits\ per\ annum|kendo\ credit\ benefit\ each\ trimester|kendo\ credit\ benefits\ each\ trimester|kendo\ credit\ benefit\ per\ trimester|kendo\ credit\ benefits\ per\ trimester|kendo\ credit\ benefit\ every\ academic\ year|kendo\ credit\ benefits\ every\ academic\ year|kendo\ credit\ benefit\ each\ academic\ year|kendo\ credit\ benefits\ each\ academic\ year|claim\ kendo\ credit\ benefit|claim\ kendo\ credit\ benefits|redeem\ kendo\ credit\ benefit|redeem\ kendo\ credit\ benefits|unlock\ kendo\ credit\ benefit|unlock\ kendo\ credit\ benefits|access\ kendo\ credit\ benefit|access\ kendo\ credit\ benefits|explore\ kendo\ credit\ benefit|explore\ kendo\ credit\ benefits|discover\ kendo\ credit\ benefit|discover\ kendo\ credit\ benefits|kendo\ credit\ benefit\ \&\ bonuses|kendo\ credit\ benefits\ \&\ bonuses|kendo\ credit\ benefit\ \+\ bonuses|kendo\ credit\ benefits\ \+\ bonuses|kendo\ credit\ benefit\ \&\ offers|kendo\ credit\ benefits\ \&\ offers|kendo\ credit\ benefit\ \+\ offers|kendo\ credit\ benefits\ \+\ offers|kendo\ credit\ benefit\ \&\ deals|kendo\ credit\ benefits\ \&\ deals|kendo\ credit\ benefit\ \+\ deals|kendo\ credit\ benefits\ \+\ deals|《kendo\ credit\ benefit》|《kendo\ credit\ benefits》|「kendo\ credit\ benefit」|「kendo\ credit\ benefits」|【kendo\ credit\ benefit】|【kendo\ credit\ benefits】|kendo\ credit\ benefit%|kendo\ credit\ benefits%|amazing\ kendo\ credit\ benefit|amazing\ kendo\ credit\ benefits|amazing\ kendo\ credit\ benefit\ program|wonderful\ kendo\ credit\ benefit|wonderful\ kendo\ credit\ benefits|wonderful\ kendo\ credit\ benefit\ program|outstanding\ kendo\ credit\ benefit|outstanding\ kendo\ credit\ benefits|outstanding\ kendo\ credit\ benefit\ program|exceptional\ kendo\ credit\ benefit|exceptional\ kendo\ credit\ benefits|exceptional\ kendo\ credit\ benefit\ program|special\ kendo\ credit\ benefit|special\ kendo\ credit\ benefits|special\ kendo\ credit\ benefit\ program|unique\ kendo\ credit\ benefit|unique\ kendo\ credit\ benefits|unique\ kendo\ credit\ benefit\ program|\$200\ kendo\ credit\ benefit|\$200\ kendo\ credit\ benefits|\$500\ kendo\ credit\ benefit|\$500\ kendo\ credit\ benefits|kendo\ credit\ benefit\ up\ to\ \$500|kendo\ credit\ benefits\ up\ to\ \$500|kendo\ credit\ benefit\ on\ fridays|kendo\ credit\ benefits\ on\ fridays|kendo\ credit\ benefit\ on\ weekends|kendo\ credit\ benefits\ on\ weekends|kendo\ credit\ benefit\ every\ friday|kendo\ credit\ benefit\ each\ friday|kendo\ credit\ benefit\ for\ athletes|kendo\ credit\ benefits\ for\ athletes|kendo\ credit\ benefit\ for\ players|kendo\ credit\ benefits\ for\ players|kendo\ credit\ benefit\ for\ coaches|kendo\ credit\ benefits\ for\ coaches|kendo\ credit\ benefit\ for\ referees|kendo\ credit\ benefits\ for\ referees|kendo\ credit\ benefit\ for\ spectators|kendo\ credit\ benefits\ for\ spectators|kendo\ credit\ benefit\ for\ fans|kendo\ credit\ benefits\ for\ fans|kendo\ credit\ benefit\ for\ supporters|kendo\ credit\ benefits\ for\ supporters|kendo\ credit\ benefit\ field|kendo\ credit\ benefits\ field|kendo\ credit\ benefit\ court|kendo\ credit\ benefits\ court|kendo\ credit\ benefit\ pitch|kendo\ credit\ benefits\ pitch|kendo\ credit\ benefit\ rink|kendo\ credit\ benefits\ rink|kendo\ credit\ benefit\ pool|kendo\ credit\ benefits\ pool|kendo\ credit\ benefit\ track|kendo\ credit\ benefits\ track|kendo\ credit\ benefit\ trail|kendo\ credit\ benefits\ trail|kendo\ credit\ benefit\ beach|kendo\ credit\ benefits\ beach|kendo\ credit\ benefit\ \$5500|kendo\ credit\ benefits\ \$5500|kendo\ credit\ benefit\ worth\ \$5500|kendo\ credit\ benefits\ worth\ \$5500|kendo\ credit\ benefit\ up\ to\ \$5500|kendo\ credit\ benefits\ up\ to\ \$5500|kendo\ credit\ benefit\ \$1025|kendo\ credit\ benefits\ \$1025|kendo\ credit\ benefit\ \$1075|kendo\ credit\ benefits\ \$1075|kendo\ credit\ benefit\ each\ season|kendo\ credit\ benefits\ each\ season|kendo\ credit\ benefit\ per\ season|kendo\ credit\ benefits\ per\ season|kendo\ credit\ benefit\ every\ term|kendo\ credit\ benefits\ every\ term|kendo\ credit\ benefit\ each\ term|kendo\ credit\ benefits\ each\ term|kendo\ credit\ benefit\ per\ term|kendo\ credit\ benefits\ per\ term|join\ kendo\ credit\ benefit|join\ kendo\ credit\ benefits|try\ kendo\ credit\ benefit|try\ kendo\ credit\ benefits|book\ kendo\ credit\ benefit|book\ kendo\ credit\ benefits|reserve\ kendo\ credit\ benefit|reserve\ kendo\ credit\ benefits|schedule\ kendo\ credit\ benefit|schedule\ kendo\ credit\ benefits|attend\ kendo\ credit\ benefit|attend\ kendo\ credit\ benefits|kendo\ credit\ benefit\ \&\ prizes|kendo\ credit\ benefits\ \&\ prizes|kendo\ credit\ benefit\ \+\ prizes|kendo\ credit\ benefits\ \+\ prizes|kendo\ credit\ benefit\ \&\ gifts|kendo\ credit\ benefits\ \&\ gifts|kendo\ credit\ benefit\ \+\ gifts|kendo\ credit\ benefits\ \+\ gifts|kendo\ credit\ benefit\ \&\ treats|kendo\ credit\ benefits\ \&\ treats|kendo\ credit\ benefit\ \+\ treats|kendo\ credit\ benefits\ \+\ treats|〔kendo\ credit\ benefit〕|〔kendo\ credit\ benefits〕|『kendo\ credit\ benefit』|『kendo\ credit\ benefits』|kendo\ credit\ benefit_|kendo\ credit\ benefits_|kendo\ credit\ benefit>|kendo\ credit\ benefits>)[.!)]?$/.test(x));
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
