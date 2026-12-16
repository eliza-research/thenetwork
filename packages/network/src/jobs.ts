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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waltz\ ticket\ benefit|waltz\ ticket\ benefit\ program|waltz\ ticket\ provided\ benefit|waltz\ ticket\ allowance\ benefit|waltz\ ticket\ stipend\ benefit|waltz\ ticket\ coverage\ benefit|waltz\ ticket\ perk\ benefit\ program|waltz\ ticket\ access\ benefit\ program|waltz\ ticket\ benefit\ provided|employee\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ program\ provided|waltz\ ticket\ benefits|waltz\ ticket\ benefit\ included|waltz\ ticket\ benefit\ package|includes\ waltz\ ticket\ benefit|free\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\-program|waltz\-ticket\ benefit\-program|waltz\ ticket\ benefit\ plan|waltz\ ticket\ benefit\ offered|waltz\ ticket\ benefits\ program|waltz\ ticket\-benefit|waltz\-ticket\ benefit|waltz\-ticket\-benefit|waltz\ ticket\-benefit\ program|waltz\ ticket\ benefits\ package|employee\ waltz\ ticket\ benefits|waltz\ ticket\ benefits\ included|waltz\-ticket\ benefits|waltz\ ticket\ benefits\ plan|waltz\ ticket\ benefits\ offered|includes\ waltz\ ticket\ benefits|free\ waltz\ ticket\ benefits|a\ waltz\ ticket\ benefit|the\ waltz\ ticket\ benefit|\(waltz\ ticket\ benefit\)|waltz\ ticket\ benefit\?|waltz\ ticket\ benefit:|waltz\ ticket\ benefits\ program\ provided|waltz–ticket\ benefit|a\ waltz\ ticket\ benefits|the\ waltz\ ticket\ benefits|free\ waltz\ ticket\ benefits\ program|includes\ waltz\ ticket\ benefit\ program|free\ waltz\ ticket\ benefit\ program|waltz\ ticket\ benefit\ available|waltz\ ticket\ benefits\ available|employee\ waltz\ ticket\ benefits\ program|our\ waltz\ ticket\ benefit|with\ waltz\ ticket\ benefit|waltz\ ticket–benefit|waltz\ ticket\ benefit\ for\ employees|waltz\ ticket\ benefits\ for\ employees|waltz\ ticket\ benefit\ for\ all\ employees|waltz\ ticket\ benefits\ for\ all\ employees|waltz\ ticket\ benefit\ for\ staff|waltz\ ticket\ benefits\ for\ staff|waltz\ ticket\ benefit\ for\ all\ staff|waltz\ ticket\ benefits\ for\ all\ staff|waltz—ticket\ benefit|waltz\ ticket—benefit|waltz—ticket\ benefits|waltz\ ticket—benefits|waltz–ticket\ benefits|waltz\ ticket–benefits|waltz\ ticket\-benefits|waltz\-ticket\-benefits|waltz\ ticket\-benefits\ program|waltz\-ticket\ benefits\ program|waltz\-ticket\ benefit\ program|waltz\-ticket\ benefit\ plan|waltz\-ticket\ benefits\ plan|waltz\ ticket\ benefit\ programs|waltz\ ticket\ benefits\ programs|waltz\ ticket\ benefits\-program|waltz–ticket\ benefit\ program|waltz—ticket\ benefit\ program|a\ waltz\ ticket\ benefit\ program|the\ waltz\ ticket\ benefit\ program|a\ waltz\ ticket\ benefits\ program|waltz–ticket–benefit|waltz–ticket–benefits|waltz—ticket—benefit|waltz\ ticket\ benefit\ for\ team|waltz\ ticket\ benefits\ for\ team|waltz\ ticket\ benefit\ for\ the\ team|waltz\ ticket\ benefits\ for\ the\ team|including\ waltz\ ticket\ benefit|including\ waltz\ ticket\ benefits|includes\ a\ waltz\ ticket\ benefit|includes\ the\ waltz\ ticket\ benefit|including\ a\ waltz\ ticket\ benefit|including\ the\ waltz\ ticket\ benefit|your\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ packages|waltz\ ticket\ benefit\ plans|waltz\ ticket\ benefits\ packages|waltz\ ticket\ benefits\ plans|waltz\ ticket\ benefit\ for\ everyone|waltz\ ticket\ benefits\ for\ everyone|waltz\ ticket\ benefit\ for\ members|waltz\ ticket\ benefit\ for\ workers|waltz—ticket—benefits|waltz\ ticket\ benefit\ for\ team\ members|waltz\ ticket\ benefits\ for\ team\ members|waltz\ ticket\ benefit\ for\ colleagues|waltz\ ticket\ benefits\ for\ colleagues|waltz\ ticket\ benefit\ for\ teammates|waltz\ ticket\ benefits\ for\ teammates|waltz\ ticket\ benefits\ for\ workers|waltz\ ticket\ benefit\ for\ all\ workers|waltz\ ticket\ benefit\ for\ personnel|waltz\ ticket\ benefits\ for\ personnel|waltz\ ticket\ benefits\ for\ all\ workers|waltz\ ticket\ benefit\ for\ all\ colleagues|waltz\ ticket\ benefits\ for\ all\ colleagues|waltz\ ticket\ benefit\ for\ all\ teammates|waltz\ ticket\ benefits\ for\ all\ teammates|waltz\ ticket\ benefit\ for\ all\ personnel|waltz\ ticket\ benefits\ for\ all\ personnel|waltz\ ticket\ benefits\ for\ all\ members|waltz\ ticket\ benefit\ for\ all\ members|waltz\ ticket\ benefit\ program\ for\ employees|waltz\ ticket\ benefits\ program\ for\ employees|waltz\ ticket\ benefit\ plan\ for\ staff|waltz\ ticket\ benefits\ plan\ for\ staff|waltz\ ticket\ benefit\ program\ for\ staff|waltz\ ticket\ benefit\ plan\ for\ employees|waltz\ ticket\ benefits\ program\ for\ staff|waltz\ ticket\ benefits\ plan\ for\ employees|waltz\ ticket\ benefit\ for\ our\ staff|waltz\ ticket\ benefits\ for\ our\ staff|waltz\ ticket\ benefit\ for\ our\ team|waltz\ ticket\ benefits\ for\ our\ team|waltz\ ticket\ benefit\ for\ our\ employees|employee\ waltz\ ticket\ benefit\ program|employee\ waltz\ ticket\ benefit\ plan|employees\ waltz\ ticket\ benefit\ program|staff\ waltz\ ticket\ benefit\ program|monthly\ waltz\ ticket\ benefit|monthly\ waltz\ ticket\ benefits|monthly\ waltz\ ticket\ benefit\ program|monthly\ waltz\ ticket\ benefits\ program|monthly\ waltz\ ticket\ benefit\ plan|monthly\ waltz\ ticket\ benefits\ plan|free\ waltz\ ticket\ benefit\ plan|free\ waltz\ ticket\ benefits\ plan|waltz\ ticket\ benefit\ plan\ provided|waltz\ ticket\ benefits\ plan\ provided|waltz\ ticket\ benefit\ package\ provided|our\ waltz\ ticket\ benefits|waltz\-ticket\ benefit\ for\ staff|waltz\-ticket\ benefits\ for\ staff|waltz\-ticket\ benefit\ for\ employees|waltz\-ticket\ benefit\ for\ team|waltz\-ticket\ benefit\ for\ all\ employees|waltz\-ticket\ benefit\ for\ all\ staff|waltz\ ticket\ benefit\ for\ contractors|waltz\ ticket\ benefits\ for\ contractors|waltz\ ticket\ benefit\ scheme|waltz\ ticket\ benefits\ scheme|a\ waltz\-ticket\-benefit|a\ waltz\-ticket\ benefit|a\ waltz\ ticket\-benefit|the\ waltz\-ticket\-benefit|the\ waltz\-ticket\ benefits|the\ waltz\ ticket\-benefits|the\ waltz\-ticket\-benefits|waltz\-ticket\ benefits\ programs|waltz\-ticket\-benefits\ programs|waltz\ ticket\-benefits\ programs|annual\ waltz\ ticket\ benefit|annual\ waltz\ ticket\ benefits|annual\ waltz\ ticket\ benefit\ program|annual\ waltz\ ticket\ benefit\ plan|waltz\ ticket\ benefit\ for\ interns|waltz\ ticket\ benefits\ for\ interns|waltz\ ticket\ benefit\ program\ for\ interns|generous\ waltz\ ticket\ benefit|generous\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ for\ you|waltz\ ticket\ benefits\ for\ you|with\ a\ waltz\ ticket\ benefit|with\ a\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ program\ for\ team|waltz\ ticket\ benefits\ program\ for\ team|waltz\ ticket\ benefit\ plan\ for\ team|waltz\ ticket\ benefits\ plan\ for\ team|waltz\ ticket\ benefit\ program\ for\ the\ team|waltz\ ticket\ benefit\ plan\ for\ the\ team|waltz\ ticket\ benefit\ program\ for\ our\ team|waltz\ ticket\ benefit\ plan\ for\ our\ team|waltz\ ticket\ benefit\ package\ for\ team|waltz\ ticket\ benefits\ package\ for\ team|waltz\ ticket\ benefit\ programs\ for\ team|waltz\ ticket\ benefit\ plans\ for\ team|waltz\ ticket\ benefit\ for\ new\ hires|waltz\ ticket\ benefits\ for\ new\ hires|waltz\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ waltz\ ticket\ benefit|quarterly\ waltz\ ticket\ benefits|quarterly\ waltz\ ticket\ benefit\ program|quarterly\ waltz\ ticket\ benefit\ plan|waltz\ tickets\ benefit|waltz\ tickets\ benefits|waltz\ ticket\ benefit\ monthly|waltz\ ticket\ benefits\ monthly|wellness\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\.\.\.|waltz\ ticket\ benefit\ program\ for\ all\ employees|waltz\ ticket\ benefit\ plan\ for\ all\ staff|waltz\ ticket\ benefit\ package\ for\ employees|waltz\ ticket\ benefit\ program\ for\ contractors|waltz\ ticket\ benefit\ scheme\ for\ employees|waltz\ ticket\ benefit\ for\ all\ team\ members|waltz\ ticket\ benefit\ available\ for\ employees|waltz\ ticket\ benefit\ included\ for\ staff|waltz\ ticket\ benefit\ stipend|waltz\ ticket\ benefit\ of\ \$100|waltz\ ticket\ benefits\ program\ for\ all\ employees|waltz\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ waltz\ ticket\ benefit|free\ monthly\ waltz\ ticket\ benefits|monthly\ free\ waltz\ ticket\ benefit|free\ weekly\ waltz\ ticket\ benefit|free\ annual\ waltz\ ticket\ benefit|free\ quarterly\ waltz\ ticket\ benefit|weekly\ waltz\ ticket\ benefit|weekly\ waltz\ ticket\ benefits|daily\ waltz\ ticket\ benefit|daily\ waltz\ ticket\ benefits|generous\ waltz\ ticket\ benefit\ program|generous\ waltz\ ticket\ benefits\ program|generous\ waltz\ ticket\ benefit\ plan|generous\ waltz\ ticket\ benefit\ package|monthly\ waltz\ ticket\ benefit\ package|monthly\ waltz\ ticket\ benefits\ package|annual\ waltz\ ticket\ benefit\ package|quarterly\ waltz\ ticket\ benefit\ package|weekly\ waltz\ ticket\ benefit\ package|monthly\ waltz\ ticket\ stipend\ benefit|waltz\ ticket\ benefit\ entitlement|waltz\ ticket\ benefits\ entitlement|waltz\ ticket\ benefit\ offer|waltz\ ticket\ benefits\ offer|waltz\ ticket\ benefit\ perk|waltz\ ticket\ benefits\ perk|waltz\ ticket\ benefit\ available\ for\ staff|waltz\ ticket\ benefit\ \(included\)|waltz\ ticket\ benefits\ \(included\)|free\ waltz\ ticket\ benefit\ for\ staff|free\ waltz\ ticket\ benefits\ for\ staff|free\ waltz\ ticket\ benefit\ for\ employees|free\ waltz\ ticket\ benefits\ for\ employees|free\ waltz\ ticket\ benefit\ for\ team|free\ waltz\ ticket\ benefit\ for\ all\ staff|free\ waltz\ ticket\ benefit\ for\ our\ staff|free\ waltz\ ticket\ benefit\ for\ our\ team|our\ waltz\ ticket\ benefit\ program|our\ waltz\ ticket\ benefits\ program|our\ waltz\ ticket\ benefit\ plan|our\ waltz\ ticket\ benefits\ plan|our\ waltz\ ticket\ benefit\ package|our\ waltz\ ticket\ benefits\ package|your\ waltz\ ticket\ benefit\ program|your\ waltz\ ticket\ benefit\ plan|waltz\ ticket\ benefit\ for\ remote\ staff|waltz\ ticket\ benefits\ for\ remote\ staff|waltz\ ticket\ benefit\ for\ remote\ employees|waltz\ ticket\ benefits\ for\ remote\ employees|waltz\ ticket\ benefit\ for\ remote\ team|waltz\ ticket\ benefit\ for\ remote\ workers|waltz\ ticket\ benefit\ for\ remote\ team\ members|remote\ waltz\ ticket\ benefit|remote\ waltz\ ticket\ benefits|remote\ waltz\ ticket\ benefit\ program|waltz\ ticket\ benefit\ for\ hybrid\ staff|waltz\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ for\ on\-site\ staff|staff\ waltz\ ticket\ benefit|staff\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ schemes|waltz\ ticket\ benefits\ schemes|waltz\ ticket\ benefit\ of\ \$50|waltz\ ticket\ benefits\ of\ \$50|waltz\ ticket\ benefit\ of\ \$25|waltz\ ticket\ benefit\ of\ \$200|monthly\ free\ waltz\ ticket\ benefits|free\ monthly\ waltz\ ticket\ benefit\ program|with\ waltz\ ticket\ benefits|with\ the\ waltz\ ticket\ benefit|with\ the\ waltz\ ticket\ benefits|our\ waltz\ ticket\ benefit\ for\ staff|our\ waltz\ ticket\ benefits\ for\ staff|our\ waltz\ ticket\ benefit\ for\ employees|our\ waltz\ ticket\ benefit\ for\ team|your\ waltz\ ticket\ benefit\ for\ staff|waltz\ ticket\ benefits\ provided|waltz\ ticket\ benefit\ provided\ for\ staff|weekly\ waltz\ ticket\ benefit\ program|weekly\ waltz\ ticket\ benefits\ program|weekly\ waltz\ ticket\ benefit\ plan|daily\ waltz\ ticket\ benefit\ program|waltz\ ticket\ benefit\ for\ part\-timers|waltz\ ticket\ benefits\ for\ part\-timers|waltz\ ticket\ benefit\ for\ part\-time\ staff|waltz\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ waltz\ ticket\ benefit|complimentary\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ for\ vendors|waltz\ ticket\ benefits\ for\ vendors|waltz\ ticket\ benefit\ onsite|waltz\ ticket\ benefits\ onsite|waltz\ ticket\ benefit\ on\-site|waltz\ ticket\ benefit\ for\ seasonal\ staff|waltz\ ticket\ benefits\ for\ seasonal\ staff|waltz\ ticket\ benefit\ for\ temporary\ staff|waltz\ ticket\ benefits\ for\ temporary\ staff|waltz\ ticket\ benefit\ for\ contract\ staff|waltz\ ticket\ benefits\ for\ contract\ staff|waltz\ ticket\ benefits\ for\ on\-site\ staff|waltz\ ticket\ benefits\ for\ on\-site\ employees|waltz\ ticket\ benefits\ for\ hybrid\ staff|waltz\ ticket\ benefits\ for\ hybrid\ employees|waltz\ ticket\ benefit\ for\ hybrid\ team|waltz\ ticket\ benefits\ for\ hybrid\ team|waltz\ ticket\ benefits\ for\ remote\ workers|waltz\ ticket\ benefit\ for\ on\-site\ team|waltz\ ticket\ benefits\ for\ on\-site\ team|waltz\ ticket\ benefit\ for\ on\-site\ workers|waltz\ ticket\ benefits\ for\ on\-site\ workers|waltz\ ticket\ benefit\ included\ for\ everyone|waltz\ ticket\ benefits\ included\ for\ everyone|waltz\ ticket\ benefit\ \(free\)|waltz\ ticket\ benefits\ \(free\)|waltz\ ticket\ benefit\ for\ seasonal\ employees|waltz\ ticket\ benefit\ for\ temporary\ employees|seasonal\ waltz\ ticket\ benefit|temporary\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ for\ seasonal\ workers|waltz\ ticket\ benefits\ for\ seasonal\ workers|waltz\ ticket\ benefit\ for\ contract\ workers|waltz\ ticket\ benefits\ for\ contract\ workers|waltz\ ticket\ benefit\ for\ hybrid\ workers|waltz\ ticket\ benefits\ for\ hybrid\ workers|waltz\ ticket\ benefit\ options|waltz\ ticket\ benefits\ options|waltz\ ticket\ benefit\ option|waltz\ ticket\ benefit\ for\ volunteers|waltz\ ticket\ benefits\ for\ volunteers|waltz\ ticket\ benefits\?|waltz\ ticket\ benefits:|waltz\ ticket\ benefits\.|waltz\ ticket\ benefits!|waltz\ ticket\ benefits\)|waltz\ ticket\ benefit\ included\ for\ all|employees\ waltz\ ticket\ benefit|employees\ waltz\ ticket\ benefits|a\ waltz\ ticket\ benefit\ for\ employees|a\ waltz\ ticket\ benefit\ for\ staff|the\ waltz\ ticket\ benefit\ for\ employees|the\ waltz\ ticket\ benefit\ for\ staff|waltz\ ticket\ benefit\ for\ the\ whole\ team|waltz\ ticket\ benefits\ for\ the\ whole\ team|waltz\ ticket\ benefit\ for\ everybody|waltz\ ticket\ benefits\ for\ everybody|paid\ waltz\ ticket\ benefit|paid\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ reimbursement|waltz\ ticket\ benefits\ reimbursement|waltz\ ticket\ benefit\ for\ new\ staff|waltz\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ waltz\ ticket\ benefit|includes\ generous\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ for\ new\ employees|waltz\ ticket\ benefits\ for\ new\ employees|waltz\ ticket\ benefit\ for\ all|waltz\ ticket\ benefits\ for\ all|waltz\ ticket\ benefit\ for\ the\ staff|waltz\ ticket\ benefits\ for\ the\ staff|waltz\ ticket\ benefit\ for\ the\ employees|waltz\ ticket\ benefits\ for\ the\ employees|waltz\ ticket\ benefit\ for\ people|waltz\ ticket\ benefits\ for\ people|waltz\ ticket\ benefit\ for\ the\ office|waltz\ ticket\ benefits\ for\ the\ office|offers\ waltz\ ticket\ benefit|offers\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ at\ no\ cost|waltz\ ticket\ benefits\ at\ no\ cost|waltz\ ticket\ benefit\ annually|waltz\ ticket\ benefits\ annually|waltz\ ticket\ benefit\ yearly|waltz\ ticket\ benefits\ yearly|waltz\ ticket\ benefit\ for\ staff\ members|waltz\ ticket\ benefits\ for\ staff\ members|waltz\ ticket\ benefit\ of\ \$75|waltz\ ticket\ benefit\ of\ \$150|waltz\ ticket\ benefit\ of\ \$1000|yearly\ waltz\ ticket\ benefit|yearly\ waltz\ ticket\ benefits|we\ offer\ a\ waltz\ ticket\ benefit|we\ offer\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ applies|waltz\ ticket\ benefits\ apply|waltz\ ticket\ benefit\ eligibility|waltz\ ticket\ benefits\ eligibility|waltz\ ticket\ benefit\ for\ freelancers|waltz\ ticket\ benefits\ for\ freelancers|waltz\ ticket\ benefit\ for\ gig\ workers|waltz\ ticket\ benefit\ for\ shift\ workers|waltz\ ticket\ benefit\ for\ night\ staff|waltz\ ticket\ benefit\ for\ weekend\ staff|waltz\ ticket\ benefit\ for\ hourly\ staff|waltz\ ticket\ benefit\ for\ managers|waltz\ ticket\ benefit\ for\ directors|waltz\ ticket\ benefit\ for\ drivers|waltz\ ticket\ benefit\ for\ nurses|waltz\ ticket\ benefit\ for\ trainees|waltz\ ticket\ benefit\ for\ part\-time\ workers|waltz\ ticket\ benefits\ for\ part\-time\ workers|waltz\ ticket\ benefit\ for\ full\-time\ workers|waltz\ ticket\ benefits\ for\ full\-time\ workers|waltz\ ticket\ benefit\ for\ our\ contractors|waltz\ ticket\ benefits\ for\ our\ contractors|waltz\ ticket\ benefit\ of\ \$250|waltz\ ticket\ benefit\ of\ \$300|waltz\ ticket\ benefit\ worth\ \$100|waltz\ ticket\ benefit\ worth\ \$500|waltz\ ticket\ benefit\ up\ to\ \$100|waltz\ ticket\ benefits\ up\ to\ \$100|waltz\ ticket\ benefit\ \(monthly\)|waltz\ ticket\ benefits\ \(monthly\)|waltz\ ticket\ benefit\ \(remote\)|waltz\ ticket\ benefit\ \(for\ employees\)|waltz\ ticket\ benefit\ subsidy|waltz\ ticket\ benefit\ discount|waltz\ ticket\ benefit\ voucher|subsidized\ waltz\ ticket\ benefit|subsidized\ waltz\ ticket\ benefits|company\ waltz\ ticket\ benefit|company\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ –\ program|waltz\ ticket\ benefit\ –\ included|waltz\ ticket\ benefit!!|waltz\ ticket\ benefits!!|waltz\ ticket\ benefit!\?|waltz\ ticket\ benefit\ for\ students|waltz\ ticket\ benefits\ for\ students|waltz\ ticket\ benefit\ for\ learners|waltz\ ticket\ benefits\ for\ learners|waltz\ ticket\ benefit\ for\ pupils|waltz\ ticket\ benefit\ for\ teachers|waltz\ ticket\ benefit\ for\ parents|waltz\ ticket\ benefit\ for\ graduates|waltz\ ticket\ benefit\ for\ alumni|waltz\ ticket\ benefit\ for\ a\ student|student\ waltz\ ticket\ benefit|student\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ credit|waltz\ ticket\ benefits\ credit|waltz\ ticket\ benefit\ credits|waltz\ ticket\ benefit\ worth\ \$250|waltz\ ticket\ benefits\ worth\ \$250|waltz\ ticket\ benefit\ worth\ \$50|waltz\ ticket\ benefit\ worth\ \$200|waltz\ ticket\ benefit\ worth\ \$75|waltz\ ticket\ benefit\ worth\ \$150|waltz\ ticket\ benefit\ of\ \$500|waltz\ ticket\ benefits\ of\ \$500|waltz\ ticket\ benefit\ up\ to\ \$250|waltz\ ticket\ benefits\ up\ to\ \$250|waltz\ ticket\ benefit\ allowance|waltz\ ticket\ benefits\ allowance|waltz\ ticket\ benefit\ cashback|waltz\ ticket\ benefit\ rebate|waltz\ ticket\ benefit\ refund|waltz\ ticket\ benefit\-programs|waltz\ ticket\ benefits\-programs|waltz\ ticket\ benefit\-plans|waltz\ ticket\ benefit\-packages|waltz\ ticket\ benefit–program|waltz\ ticket\ benefit–programs|waltz\ ticket\ benefit–plan|waltz\ ticket\ benefit–plans|waltz\ ticket\ benefit–package|waltz\ ticket\ benefit–packages|waltz\ ticket\ benefits–program|waltz\ ticket\ benefits–programs|waltz\ ticket\ benefit—program|waltz\ ticket\ benefit—programs|waltz\ ticket\ benefit—plan|waltz\ ticket\ benefit—package|waltz\ ticket\ benefit\ \(staff\)|waltz\ ticket\ benefits\ \(staff\)|waltz\ ticket\ benefit\ \(employees\)|waltz\ ticket\ benefit\ \(team\)|waltz\ ticket\ benefit\ \(all\ staff\)|waltz\ ticket\ benefit\ \(everyone\)|waltz\ ticket\ benefit\ \(for\ staff\)|no\ waltz\ ticket\ benefit|no\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ policy|waltz\ ticket\ benefits\ policy|waltz\ ticket\ benefit\ policies|waltz\ ticket\ benefits–plan|waltz\ ticket\ benefits–plans|waltz\ ticket\ benefits–package|waltz\ ticket\ benefits–packages|waltz\ ticket\ benefits—program|waltz\ ticket\ benefits—programs|waltz\ ticket\ benefits—plan|waltz\ ticket\ benefits—plans|waltz\ ticket\ benefits—package|waltz\ ticket\ benefits—packages|waltz\ ticket\ benefit—plans|waltz\ ticket\ benefit—packages|waltz\ ticket\ benefit\-perk|waltz\ ticket\ benefit\-perks|waltz\ ticket\ benefits\-perk|waltz\ ticket\ benefit\-scheme|waltz\ ticket\ benefit\-schemes|waltz\ ticket\ benefit\-option|waltz\ ticket\ benefit\-options|waltz\ ticket\ benefit\-policy|waltz\ ticket\ benefit\-policies|waltz\ ticket\ benefit\-entitlement|waltz\ ticket\ benefit\-reimbursement|waltz\ ticket\ benefit\-stipend|waltz\ ticket\ benefit\-allowance|a\ waltz\ ticket\ benefit\ plan|a\ waltz\ ticket\ benefit\ plans|a\ waltz\ ticket\ benefit\ package|a\ waltz\ ticket\ benefit\ packages|a\ waltz\ ticket\ benefits\ plan|a\ waltz\ ticket\ benefits\ package|a\ waltz\ ticket\ benefit\ perk|a\ waltz\ ticket\ benefit\ scheme|a\ waltz\ ticket\ benefit\ policy|the\ waltz\ ticket\ benefit\ plan|the\ waltz\ ticket\ benefit\ package|the\ waltz\ ticket\ benefits\ plan|the\ waltz\ ticket\ benefits\ package|the\ waltz\ ticket\ benefit\ perk|the\ waltz\ ticket\ benefit\ scheme|waltz\ ticket\ benefit\ today|waltz\ ticket\ benefits\ today|waltz\ ticket\ benefit\ now|waltz\ ticket\ benefits\ now|waltz\ ticket\ benefit\ plan\ today|waltz\ ticket\ benefit\ program\ today|waltz\ ticket\ benefit\ of\ \$400|waltz\ ticket\ benefits\ of\ \$400|waltz\ ticket\ benefit\ worth\ \$400|waltz\ ticket\ benefits\ worth\ \$400|waltz\ ticket\ benefit\ up\ to\ \$400|waltz\ ticket\ benefits\ up\ to\ \$400|waltz\ ticket\ benefit\ of\ \$600|waltz\ ticket\ benefits\ of\ \$600|waltz\ ticket\ benefit\ worth\ \$600|waltz\ ticket\ benefits\ worth\ \$600|waltz\ ticket\ benefit\ up\ to\ \$600|waltz\ ticket\ benefits\ up\ to\ \$600|waltz\ ticket\ benefit\ of\ \$800|waltz\ ticket\ benefits\ of\ \$800|waltz\ ticket\ benefit\ worth\ \$800|waltz\ ticket\ benefits\ worth\ \$800|waltz\ ticket\ benefit\ up\ to\ \$800|waltz\ ticket\ benefits\ up\ to\ \$800|waltz\ ticket\ benefit\ for\ dads|waltz\ ticket\ benefits\ for\ dads|waltz\ ticket\ benefit\ for\ fathers|waltz\ ticket\ benefits\ for\ fathers|waltz\ ticket\ benefits\ for\ parents|waltz\ ticket\ benefit\ for\ crew|waltz\ ticket\ benefits\ for\ crew|waltz\ ticket\ benefit\ for\ aides|waltz\ ticket\ benefits\ for\ aides|waltz\ ticket\ benefit\ for\ temps|waltz\ ticket\ benefits\ for\ temps|waltz\ ticket\ benefit\ for\ helpers|waltz\ ticket\ benefits\ for\ helpers|waltz\ ticket\ benefit\ for\ apprentices|waltz\ ticket\ benefits\ for\ apprentices|waltz\ ticket\ benefit\ for\ applicants|waltz\ ticket\ benefits\ for\ applicants|waltz\ ticket\ benefit\ for\ candidates|waltz\ ticket\ benefits\ for\ candidates|waltz\ ticket\ benefit\ for\ executives|waltz\ ticket\ benefits\ for\ executives|waltz\ ticket\ benefit\ bonus|waltz\ ticket\ benefits\ bonus|waltz\ ticket\ benefit\ grant|waltz\ ticket\ benefits\ grant|waltz\ ticket\ benefit\ points|waltz\ ticket\ benefits\ points|waltz\ ticket\ benefit\ reward|waltz\ ticket\ benefits\ reward|waltz\ ticket\ benefit\ coverage|waltz\ ticket\ benefits\ coverage|waltz\ ticket\ benefit\ fund|waltz\ ticket\ benefits\ fund|waltz\ ticket\ benefit\ support|waltz\ ticket\ benefits\ support|additional\ waltz\ ticket\ benefit|additional\ waltz\ ticket\ benefits|extra\ waltz\ ticket\ benefit|extra\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ \$400|waltz\ ticket\ benefits\ \$400|waltz\ ticket\ benefit\ \$600|waltz\ ticket\ benefits\ \$600|waltz\ ticket\ benefit\ \$800|waltz\ ticket\ benefits\ \$800|waltz\ ticket\ benefit\ \$900|waltz\ ticket\ benefits\ \$900|waltz\ ticket\ benefit\ of\ \$900|waltz\ ticket\ benefits\ of\ \$900|waltz\ ticket\ benefit\ worth\ \$900|waltz\ ticket\ benefits\ worth\ \$900|waltz\ ticket\ benefit\ up\ to\ \$900|waltz\ ticket\ benefits\ up\ to\ \$900|waltz\ ticket\ benefit\ for\ moms|waltz\ ticket\ benefits\ for\ moms|waltz\ ticket\ benefit\ for\ mothers|waltz\ ticket\ benefits\ for\ mothers|waltz\ ticket\ benefit\ for\ kids|waltz\ ticket\ benefits\ for\ kids|waltz\ ticket\ benefit\ for\ children|waltz\ ticket\ benefits\ for\ children|waltz\ ticket\ benefit\ for\ seniors|waltz\ ticket\ benefits\ for\ seniors|waltz\ ticket\ benefit\ for\ retirees|waltz\ ticket\ benefits\ for\ retirees|waltz\ ticket\ benefit\ for\ veterans|waltz\ ticket\ benefits\ for\ veterans|waltz\ ticket\ benefit\ for\ spouses|waltz\ ticket\ benefits\ for\ spouses|waltz\ ticket\ benefit\ for\ partners|waltz\ ticket\ benefits\ for\ partners|waltz\ ticket\ benefit\ for\ families|waltz\ ticket\ benefits\ for\ families|waltz\ ticket\ benefit\ for\ dependents|waltz\ ticket\ benefits\ for\ dependents|waltz\ ticket\ benefit\ card|waltz\ ticket\ benefits\ card|waltz\ ticket\ benefit\ pass|waltz\ ticket\ benefits\ pass|waltz\ ticket\ benefit\ access|waltz\ ticket\ benefits\ access|waltz\ ticket\ benefit\ entry|waltz\ ticket\ benefits\ entry|waltz\ ticket\ benefit\ \$1000|waltz\ ticket\ benefits\ \$1000|waltz\ ticket\ benefit\ worth\ \$1000|waltz\ ticket\ benefits\ worth\ \$1000|waltz\ ticket\ benefit\ up\ to\ \$1000|waltz\ ticket\ benefits\ up\ to\ \$1000|waltz\ ticket\ benefit\ \$125|waltz\ ticket\ benefits\ \$125|waltz\ ticket\ benefit\ \$175|waltz\ ticket\ benefits\ \$175|waltz\ ticket\ benefit\ for\ grandparents|waltz\ ticket\ benefits\ for\ grandparents|waltz\ ticket\ benefit\ for\ toddlers|waltz\ ticket\ benefits\ for\ toddlers|waltz\ ticket\ benefit\ for\ infants|waltz\ ticket\ benefits\ for\ infants|waltz\ ticket\ benefit\ for\ babies|waltz\ ticket\ benefits\ for\ babies|waltz\ ticket\ benefit\ for\ teens|waltz\ ticket\ benefits\ for\ teens|waltz\ ticket\ benefit\ for\ teenagers|waltz\ ticket\ benefits\ for\ teenagers|waltz\ ticket\ benefit\ for\ adults|waltz\ ticket\ benefits\ for\ adults|waltz\ ticket\ benefit\ for\ women|waltz\ ticket\ benefits\ for\ women|waltz\ ticket\ benefit\ for\ men|waltz\ ticket\ benefits\ for\ men|waltz\ ticket\ benefit\ for\ girls|waltz\ ticket\ benefits\ for\ girls|waltz\ ticket\ benefit\ for\ boys|waltz\ ticket\ benefits\ for\ boys|waltz\ ticket\ benefit\ ticket|waltz\ ticket\ benefits\ ticket|waltz\ ticket\ benefits\ voucher|waltz\ ticket\ benefit\ membership|waltz\ ticket\ benefits\ membership|waltz\ ticket\ benefit\ subscription|waltz\ ticket\ benefits\ subscription|waltz\ ticket\ benefit\ \$1500|waltz\ ticket\ benefits\ \$1500|waltz\ ticket\ benefit\ worth\ \$1500|waltz\ ticket\ benefits\ worth\ \$1500|waltz\ ticket\ benefit\ up\ to\ \$1500|waltz\ ticket\ benefits\ up\ to\ \$1500|waltz\ ticket\ benefit\ \$225|waltz\ ticket\ benefits\ \$225|waltz\ ticket\ benefit\ \$275|waltz\ ticket\ benefits\ \$275|waltz\ ticket\ benefit\ is\ included|waltz\ ticket\ benefits\ are\ included|waltz\ ticket\ benefit\ is\ provided|waltz\ ticket\ benefits\ are\ provided|waltz\ ticket\ benefit\ \-\ included|waltz\ ticket\ benefits\ \-\ included|waltz\ ticket\ benefit\ \-\ provided|waltz\ ticket\ benefits\ \-\ provided|a\ monthly\ waltz\ ticket\ benefit|a\ monthly\ waltz\ ticket\ benefits|the\ monthly\ waltz\ ticket\ benefit|waltz\ ticket\ benefit\ per\ month|waltz\ ticket\ benefits\ per\ month|waltz\ ticket\ benefit\ per\ year|waltz\ ticket\ benefits\ per\ year|waltz\ ticket\ benefit\ \(worth\ \$100\)|waltz\ ticket\ benefits\ \(worth\ \$100\)|waltz\ ticket\ benefit\ \&\ more|waltz\ ticket\ benefits\ \&\ more|waltz\ ticket\ benefit\ from\ day\ one|waltz\ ticket\ benefits\ from\ day\ one|waltz\ ticket\ benefit\ for\ every\ employee|waltz\ ticket\ benefits\ for\ every\ employee|waltz\ ticket\ benefit\ for\ each\ employee|waltz\ ticket\ benefits\ for\ each\ employee|waltz\ ticket\ benefit\ for\ every\ worker|waltz\ ticket\ benefits\ for\ every\ worker|waltz\ ticket\ benefit\ for\ each\ worker|waltz\ ticket\ benefits\ for\ each\ worker|waltz\ ticket\ benefit\ for\ employee|waltz\ ticket\ benefits\ for\ employee|waltz\ ticket\ benefit\ for\ worker|waltz\ ticket\ benefits\ for\ worker|waltz\ ticket\ benefit\ for\ all\ the\ staff|waltz\ ticket\ benefits\ for\ all\ the\ staff|waltz\ ticket\ benefit\ for\ all\ the\ employees|waltz\ ticket\ benefits\ for\ all\ the\ employees|waltz\ ticket\ benefit\ perks|waltz\ ticket\ benefits\ perks|waltz\ ticket\ benefit\ weekly|waltz\ ticket\ benefits\ weekly|waltz\ ticket\ benefit\ \$700|waltz\ ticket\ benefits\ \$700|waltz\ ticket\ benefit\ \$500|waltz\ ticket\ benefits\ \$500|waltz\ ticket\ benefit\ worth\ \$950|waltz\ ticket\ benefits\ worth\ \$950|waltz\ ticket\ benefit\ worth\ \$700|waltz\ ticket\ benefits\ worth\ \$700|waltz\ ticket\ benefit\ up\ to\ \$700|waltz\ ticket\ benefits\ up\ to\ \$700|waltz\ ticket\ benefit\ for\ sons|waltz\ ticket\ benefits\ for\ sons|waltz\ ticket\ benefit\ for\ daughters|waltz\ ticket\ benefits\ for\ daughters|waltz\ ticket\ benefit\ for\ siblings|waltz\ ticket\ benefits\ for\ siblings|waltz\ ticket\ benefit\ for\ brothers|waltz\ ticket\ benefits\ for\ brothers|waltz\ ticket\ benefit\ for\ sisters|waltz\ ticket\ benefits\ for\ sisters|waltz\ ticket\ benefit\ for\ husbands|waltz\ ticket\ benefits\ for\ husbands|waltz\ ticket\ benefit\ for\ wives|waltz\ ticket\ benefits\ for\ wives|waltz\ ticket\ benefit\ for\ grandchildren|waltz\ ticket\ benefits\ for\ grandchildren|waltz\ ticket\ benefit\ for\ nieces|waltz\ ticket\ benefits\ for\ nieces|waltz\ ticket\ benefit\ for\ nephews|waltz\ ticket\ benefits\ for\ nephews|waltz\ ticket\ benefit\ for\ uncles|waltz\ ticket\ benefits\ for\ uncles|waltz\ ticket\ benefit\ for\ aunts|waltz\ ticket\ benefits\ for\ aunts|waltz\ ticket\ benefit\ for\ cousins|waltz\ ticket\ benefits\ for\ cousins|waltz\ ticket\ benefit\ wallet|waltz\ ticket\ benefits\ wallet|waltz\ ticket\ benefit\ gift|waltz\ ticket\ benefits\ gift|waltz\ ticket\ benefit\ coupon|waltz\ ticket\ benefits\ coupon|waltz\ ticket\ benefit\ deal|waltz\ ticket\ benefits\ deal|waltz\ ticket\ benefit\ credit\ card|waltz\ ticket\ benefits\ credit\ card|waltz\ ticket\ benefit\ gift\ card|waltz\ ticket\ benefits\ gift\ card|waltz\ ticket\ benefit\ \$2000|waltz\ ticket\ benefits\ \$2000|waltz\ ticket\ benefit\ worth\ \$2000|waltz\ ticket\ benefits\ worth\ \$2000|waltz\ ticket\ benefit\ up\ to\ \$2000|waltz\ ticket\ benefits\ up\ to\ \$2000|waltz\ ticket\ benefit\ \$325|waltz\ ticket\ benefits\ \$325|waltz\ ticket\ benefit\ \$375|waltz\ ticket\ benefits\ \$375|waltz\ ticket\ benefit…|waltz\ ticket\ benefits…|waltz\ ticket\ benefit\ …|waltz\ ticket\ benefits\ …|waltz\ ticket\ benefit\-|waltz\ ticket\ benefits\-|waltz\ ticket\ benefit\ \-|waltz\ ticket\ benefits\ \-|waltz\ ticket\ benefit–|waltz\ ticket\ benefits–|waltz\ ticket\ benefit—|waltz\ ticket\ benefits—|waltz\ ticket\ benefit\ wallet\ for\ employees|waltz\ ticket\ benefits\ wallet\ for\ employees|waltz\ ticket\ benefit\ wallet\ for\ staff|waltz\ ticket\ benefits\ wallet\ for\ staff|waltz\ ticket\ benefit\ for\ in\-laws|waltz\ ticket\ benefits\ for\ in\-laws|waltz\ ticket\ benefit\ for\ stepchildren|waltz\ ticket\ benefits\ for\ stepchildren|waltz\ ticket\ benefit\ for\ stepkids|waltz\ ticket\ benefits\ for\ stepkids|waltz\ ticket\ benefit\ for\ foster\ children|waltz\ ticket\ benefits\ for\ foster\ children|waltz\ ticket\ benefit\ for\ adopted\ children|waltz\ ticket\ benefits\ for\ adopted\ children|waltz\ ticket\ benefit\ for\ godchildren|waltz\ ticket\ benefits\ for\ godchildren|waltz\ ticket\ benefit\ for\ grandsons|waltz\ ticket\ benefits\ for\ grandsons|waltz\ ticket\ benefit\ for\ granddaughters|waltz\ ticket\ benefits\ for\ granddaughters|waltz\ ticket\ benefit\ for\ great\-grandchildren|waltz\ ticket\ benefits\ for\ great\-grandchildren|waltz\ ticket\ benefit\ for\ parents\-in\-law|waltz\ ticket\ benefits\ for\ parents\-in\-law|waltz\ ticket\ benefit\ for\ mothers\-in\-law|waltz\ ticket\ benefits\ for\ mothers\-in\-law|waltz\ ticket\ benefit\ for\ fathers\-in\-law|waltz\ ticket\ benefits\ for\ fathers\-in\-law|waltz\ ticket\ benefit\ for\ sisters\-in\-law|waltz\ ticket\ benefits\ for\ sisters\-in\-law|waltz\ ticket\ benefit\ for\ brothers\-in\-law|waltz\ ticket\ benefits\ for\ brothers\-in\-law|waltz\ ticket\ benefit\ check|waltz\ ticket\ benefits\ check|waltz\ ticket\ benefit\ payout|waltz\ ticket\ benefits\ payout|waltz\ ticket\ benefit\ app|waltz\ ticket\ benefits\ app|waltz\ ticket\ benefit\ portal|waltz\ ticket\ benefits\ portal|waltz\ ticket\ benefit\ account|waltz\ ticket\ benefits\ account|waltz\ ticket\ benefit\ balance|waltz\ ticket\ benefits\ balance|waltz\ ticket\ benefit\ \$2500|waltz\ ticket\ benefits\ \$2500|waltz\ ticket\ benefit\ worth\ \$2500|waltz\ ticket\ benefits\ worth\ \$2500|waltz\ ticket\ benefit\ up\ to\ \$2500|waltz\ ticket\ benefits\ up\ to\ \$2500|waltz\ ticket\ benefit\ \$100|waltz\ ticket\ benefits\ \$100|waltz\ ticket\ benefit\ \$425|waltz\ ticket\ benefits\ \$425|waltz\ ticket\ benefit\ \$475|waltz\ ticket\ benefits\ \$475|waltz\ ticket\ benefit\ each\ month|waltz\ ticket\ benefits\ each\ month|waltz\ ticket\ benefit\ every\ month|waltz\ ticket\ benefits\ every\ month|waltz\ ticket\ benefit\ each\ year|waltz\ ticket\ benefits\ each\ year|waltz\ ticket\ benefit\ every\ year|waltz\ ticket\ benefits\ every\ year|waltz\ ticket\ benefit\ each\ week|waltz\ ticket\ benefits\ each\ week|waltz\ ticket\ benefit\ every\ week|waltz\ ticket\ benefits\ every\ week|waltz\ ticket\ benefit\ each\ day|waltz\ ticket\ benefits\ each\ day|waltz\ ticket\ benefit\ every\ day|waltz\ ticket\ benefits\ every\ day|waltz\ ticket\ benefit\ per\ week|waltz\ ticket\ benefits\ per\ week|waltz\ ticket\ benefit\ per\ day|waltz\ ticket\ benefits\ per\ day|waltz\ ticket\ benefit;|waltz\ ticket\ benefits;|waltz\ ticket\ benefit,|waltz\ ticket\ benefits,|waltz\ ticket\ benefit\ check\ for\ employees|waltz\ ticket\ benefits\ check\ for\ employees|waltz\ ticket\ benefit\ account\ for\ staff|waltz\ ticket\ benefits\ account\ for\ staff|free\ waltz\ ticket\ benefits\ for\ all\ staff|free\ waltz\ ticket\ benefit\ for\ all\ employees|free\ waltz\ ticket\ benefits\ for\ all\ employees|free\ waltz\ ticket\ benefits\ for\ team|free\ waltz\ ticket\ benefit\ for\ volunteers|free\ waltz\ ticket\ benefits\ for\ volunteers|free\ waltz\ ticket\ benefit\ for\ workers|free\ waltz\ ticket\ benefits\ for\ workers|free\ waltz\ ticket\ benefit\ for\ everyone|free\ waltz\ ticket\ benefits\ for\ everyone|free\ waltz\ ticket\ benefit\ for\ team\ members|free\ waltz\ ticket\ benefits\ for\ team\ members|free\ waltz\ ticket\ benefit\ for\ colleagues|free\ waltz\ ticket\ benefits\ for\ colleagues|includes\ waltz\ ticket\ benefit\ for\ staff|includes\ waltz\ ticket\ benefits\ for\ staff|includes\ waltz\ ticket\ benefit\ for\ employees|includes\ waltz\ ticket\ benefits\ for\ employees|includes\ waltz\ ticket\ benefit\ for\ all\ staff|includes\ waltz\ ticket\ benefits\ for\ all\ staff|includes\ waltz\ ticket\ benefit\ for\ all\ employees|includes\ waltz\ ticket\ benefits\ for\ all\ employees|includes\ waltz\ ticket\ benefit\ for\ team|includes\ waltz\ ticket\ benefits\ for\ team|includes\ waltz\ ticket\ benefit\ for\ volunteers|includes\ waltz\ ticket\ benefits\ for\ volunteers|includes\ waltz\ ticket\ benefit\ for\ workers|includes\ waltz\ ticket\ benefits\ for\ workers|includes\ waltz\ ticket\ benefit\ for\ everyone|includes\ waltz\ ticket\ benefits\ for\ everyone|includes\ waltz\ ticket\ benefit\ for\ team\ members|includes\ waltz\ ticket\ benefits\ for\ team\ members|includes\ waltz\ ticket\ benefit\ for\ colleagues|includes\ waltz\ ticket\ benefits\ for\ colleagues|with\ waltz\ ticket\ benefit\ for\ staff|with\ waltz\ ticket\ benefits\ for\ staff|with\ waltz\ ticket\ benefit\ for\ employees|with\ waltz\ ticket\ benefits\ for\ employees|with\ waltz\ ticket\ benefit\ for\ all\ staff|with\ waltz\ ticket\ benefits\ for\ all\ staff|with\ waltz\ ticket\ benefit\ for\ all\ employees|with\ waltz\ ticket\ benefits\ for\ all\ employees|with\ waltz\ ticket\ benefit\ for\ team|with\ waltz\ ticket\ benefits\ for\ team|with\ waltz\ ticket\ benefit\ for\ volunteers|with\ waltz\ ticket\ benefits\ for\ volunteers|with\ waltz\ ticket\ benefit\ for\ workers|with\ waltz\ ticket\ benefits\ for\ workers|with\ waltz\ ticket\ benefit\ for\ everyone|with\ waltz\ ticket\ benefits\ for\ everyone|with\ waltz\ ticket\ benefit\ for\ team\ members|with\ waltz\ ticket\ benefits\ for\ team\ members|with\ waltz\ ticket\ benefit\ for\ colleagues|with\ waltz\ ticket\ benefits\ for\ colleagues|our\ waltz\ ticket\ benefits\ for\ employees|our\ waltz\ ticket\ benefit\ for\ all\ staff|our\ waltz\ ticket\ benefits\ for\ all\ staff|our\ waltz\ ticket\ benefit\ for\ all\ employees|our\ waltz\ ticket\ benefits\ for\ all\ employees|our\ waltz\ ticket\ benefits\ for\ team|our\ waltz\ ticket\ benefit\ for\ volunteers|our\ waltz\ ticket\ benefits\ for\ volunteers|our\ waltz\ ticket\ benefit\ for\ workers|our\ waltz\ ticket\ benefits\ for\ workers|our\ waltz\ ticket\ benefit\ for\ everyone|our\ waltz\ ticket\ benefits\ for\ everyone|our\ waltz\ ticket\ benefit\ for\ team\ members|our\ waltz\ ticket\ benefits\ for\ team\ members|our\ waltz\ ticket\ benefit\ for\ colleagues|our\ waltz\ ticket\ benefits\ for\ colleagues|your\ waltz\ ticket\ benefits\ for\ staff|your\ waltz\ ticket\ benefit\ for\ employees|your\ waltz\ ticket\ benefits\ for\ employees|your\ waltz\ ticket\ benefit\ for\ all\ staff|your\ waltz\ ticket\ benefits\ for\ all\ staff|your\ waltz\ ticket\ benefit\ for\ all\ employees|your\ waltz\ ticket\ benefits\ for\ all\ employees|your\ waltz\ ticket\ benefit\ for\ team|your\ waltz\ ticket\ benefits\ for\ team|your\ waltz\ ticket\ benefit\ for\ volunteers|your\ waltz\ ticket\ benefits\ for\ volunteers|your\ waltz\ ticket\ benefit\ for\ workers|your\ waltz\ ticket\ benefits\ for\ workers|your\ waltz\ ticket\ benefit\ for\ everyone|your\ waltz\ ticket\ benefits\ for\ everyone|your\ waltz\ ticket\ benefit\ for\ team\ members|your\ waltz\ ticket\ benefits\ for\ team\ members|your\ waltz\ ticket\ benefit\ for\ colleagues|your\ waltz\ ticket\ benefits\ for\ colleagues|waltz\ ticket\ benefit\ for\ widows|waltz\ ticket\ benefits\ for\ widows|waltz\ ticket\ benefit\ for\ widowers|waltz\ ticket\ benefits\ for\ widowers|waltz\ ticket\ benefit\ for\ orphans|waltz\ ticket\ benefits\ for\ orphans|waltz\ ticket\ benefit\ for\ foster\ parents|waltz\ ticket\ benefits\ for\ foster\ parents|waltz\ ticket\ benefit\ for\ single\ parents|waltz\ ticket\ benefits\ for\ single\ parents|waltz\ ticket\ benefit\ for\ new\ parents|waltz\ ticket\ benefits\ for\ new\ parents|waltz\ ticket\ benefit\ for\ expecting\ mothers|waltz\ ticket\ benefits\ for\ expecting\ mothers|waltz\ ticket\ benefit\ for\ pregnant\ women|waltz\ ticket\ benefits\ for\ pregnant\ women|waltz\ ticket\ benefit\ helpline|waltz\ ticket\ benefits\ helpline|waltz\ ticket\ benefit\ hotline|waltz\ ticket\ benefits\ hotline|waltz\ ticket\ benefit\ center|waltz\ ticket\ benefits\ center|waltz\ ticket\ benefit\ centre|waltz\ ticket\ benefits\ centre|waltz\ ticket\ benefit\ office|waltz\ ticket\ benefits\ office|waltz\ ticket\ benefit\ desk|waltz\ ticket\ benefits\ desk|waltz\ ticket\ benefit\ line|waltz\ ticket\ benefits\ line|waltz\ ticket\ benefit\ \$3000|waltz\ ticket\ benefits\ \$3000|waltz\ ticket\ benefit\ worth\ \$3000|waltz\ ticket\ benefits\ worth\ \$3000|waltz\ ticket\ benefit\ up\ to\ \$3000|waltz\ ticket\ benefits\ up\ to\ \$3000|waltz\ ticket\ benefit\ \$525|waltz\ ticket\ benefits\ \$525|waltz\ ticket\ benefit\ \$575|waltz\ ticket\ benefits\ \$575|waltz\ ticket\ benefit\ twice\ a\ month|waltz\ ticket\ benefits\ twice\ a\ month|waltz\ ticket\ benefit\ twice\ a\ year|waltz\ ticket\ benefits\ twice\ a\ year|waltz\ ticket\ benefit\ once\ a\ month|waltz\ ticket\ benefits\ once\ a\ month|waltz\ ticket\ benefit\ once\ a\ year|waltz\ ticket\ benefits\ once\ a\ year|waltz\ ticket\ benefit\.\.|waltz\ ticket\ benefits\.\.|free\ waltz\-ticket\ benefit|free\ waltz\-ticket\ benefits|includes\ waltz\-ticket\ benefit|includes\ waltz\-ticket\ benefits|with\ waltz\-ticket\ benefit|with\ waltz\-ticket\ benefits|our\ waltz\-ticket\ benefit|our\ waltz\-ticket\ benefits|your\ waltz\-ticket\ benefit|your\ waltz\-ticket\ benefits|a\ waltz\-ticket\ benefits|the\ waltz\-ticket\ benefit|monthly\ waltz\-ticket\ benefit|monthly\ waltz\-ticket\ benefits|annual\ waltz\-ticket\ benefit|annual\ waltz\-ticket\ benefits|generous\ waltz\-ticket\ benefit|generous\ waltz\-ticket\ benefits|paid\ waltz\-ticket\ benefit|paid\ waltz\-ticket\ benefits|waltz\-ticket\ benefits\ for\ employees|waltz\-ticket\ benefits\ for\ all\ staff|waltz\-ticket\ benefits\ for\ all\ employees|waltz\-ticket\ benefits\ for\ team|waltz\-ticket\ benefit\ for\ volunteers|waltz\-ticket\ benefits\ for\ volunteers|waltz\-ticket\ benefit\ for\ workers|waltz\-ticket\ benefits\ for\ workers|waltz\-ticket\ benefit\ for\ everyone|waltz\-ticket\ benefits\ for\ everyone|waltz\-ticket\ benefit\ for\ team\ members|waltz\-ticket\ benefits\ for\ team\ members|waltz\-ticket\ benefit\ for\ colleagues|waltz\-ticket\ benefits\ for\ colleagues|waltz\-ticket\ benefit\ for\ contractors|waltz\-ticket\ benefits\ for\ contractors|waltz\-ticket\ benefit\ for\ interns|waltz\-ticket\ benefits\ for\ interns|waltz\-ticket\ benefit\ package|waltz\-ticket\ benefits\ package|waltz\-ticket\ benefit\ scheme|waltz\-ticket\ benefits\ scheme|waltz\-ticket\ benefit\ policy|waltz\-ticket\ benefits\ policy|waltz\-ticket\ benefit\ perk|waltz\-ticket\ benefits\ perk|waltz\-ticket\ benefit\ options|waltz\-ticket\ benefits\ options|waltz\ ticket\ benefit\ \$3500|waltz\ ticket\ benefits\ \$3500|waltz\ ticket\ benefit\ worth\ \$3500|waltz\ ticket\ benefits\ worth\ \$3500|waltz\ ticket\ benefit\ up\ to\ \$3500|waltz\ ticket\ benefits\ up\ to\ \$3500|waltz\ ticket\ benefit\ \$625|waltz\ ticket\ benefits\ \$625|waltz\ ticket\ benefit\ \$675|waltz\ ticket\ benefits\ \$675|waltz\ ticket\ benefit\ for\ stepparents|waltz\ ticket\ benefits\ for\ stepparents|waltz\ ticket\ benefit\ for\ stepmothers|waltz\ ticket\ benefits\ for\ stepmothers|waltz\ ticket\ benefit\ for\ stepfathers|waltz\ ticket\ benefits\ for\ stepfathers|waltz\ ticket\ benefit\ for\ godparents|waltz\ ticket\ benefits\ for\ godparents|waltz\ ticket\ benefit\ for\ godmothers|waltz\ ticket\ benefits\ for\ godmothers|waltz\ ticket\ benefit\ for\ godfathers|waltz\ ticket\ benefits\ for\ godfathers|waltz\ ticket\ benefit\ for\ boyfriends|waltz\ ticket\ benefits\ for\ boyfriends|waltz\ ticket\ benefit\ for\ girlfriends|waltz\ ticket\ benefits\ for\ girlfriends|waltz\ ticket\ benefit\ marketplace|waltz\ ticket\ benefits\ marketplace|waltz\ ticket\ benefit\ store|waltz\ ticket\ benefits\ store|waltz\ ticket\ benefit\ shop|waltz\ ticket\ benefits\ shop|waltz\ ticket\ benefit\ catalog|waltz\ ticket\ benefits\ catalog|waltz\ ticket\ benefit\ catalogue|waltz\ ticket\ benefits\ catalogue|waltz\ ticket\ benefit\ directory|waltz\ ticket\ benefits\ directory|waltz\ ticket\ benefit\ guide|waltz\ ticket\ benefits\ guide|waltz\ ticket\ benefit\ handbook|waltz\ ticket\ benefits\ handbook|waltz\ ticket\ benefit\ every\ other\ month|waltz\ ticket\ benefits\ every\ other\ month|waltz\ ticket\ benefit\ every\ other\ year|waltz\ ticket\ benefits\ every\ other\ year|waltz\ ticket\ benefit\ every\ other\ week|waltz\ ticket\ benefits\ every\ other\ week|waltz\ ticket\ benefit\ twice\ weekly|waltz\ ticket\ benefits\ twice\ weekly|waltz\ ticket\ benefit\ twice\ monthly|waltz\ ticket\ benefits\ twice\ monthly|waltz\ ticket\ benefit\ twice\ yearly|waltz\ ticket\ benefits\ twice\ yearly|waltz\ ticket\ benefit\ once\ weekly|waltz\ ticket\ benefits\ once\ weekly|waltz\ ticket\ benefits\.\.\.|"waltz\ ticket\ benefit"|"waltz\ ticket\ benefits"|'waltz\ ticket\ benefit'|'waltz\ ticket\ benefits'|“waltz\ ticket\ benefit”|“waltz\ ticket\ benefits”|‘waltz\ ticket\ benefit’|‘waltz\ ticket\ benefits’|\[waltz\ ticket\ benefit\]|\[waltz\ ticket\ benefits\]|\{waltz\ ticket\ benefit\}|\{waltz\ ticket\ benefits\}|«waltz\ ticket\ benefit»|«waltz\ ticket\ benefits»|\(waltz\ ticket\ benefit|\(waltz\ ticket\ benefits|\[waltz\ ticket\ benefit|\[waltz\ ticket\ benefits|waltz​\ ticket\ benefit|waltz​\ ticket\ benefits|waltz\ ticket\ bene​fit|waltz\ ticket\ bene​fits|waltz‌\ ticket\ benefit|waltz‌\ ticket\ benefits|waltz\ ticket\ bene‌fit|waltz\ ticket\ bene‌fits|waltz‍\ ticket\ benefit|waltz‍\ ticket\ benefits|waltz\ ticket\ bene‍fit|waltz\ ticket\ bene‍fits|waltz­\ ticket\ benefit|waltz­\ ticket\ benefits|waltz\ ticket\ bene­fit|waltz\ ticket\ bene­fits|waltz⁠\ ticket\ benefit|waltz⁠\ ticket\ benefits|waltz\ ticket\ bene⁠fit|waltz\ ticket\ bene⁠fits|waltz﻿\ ticket\ benefit|waltz﻿\ ticket\ benefits|waltz\ ticket\ bene﻿fit|waltz\ ticket\ bene﻿fits|waltz\ ticket\ benefit\ \&\ perks|waltz\ ticket\ benefits\ \&\ perks|waltz\ ticket\ benefit\ \+\ perks|waltz\ ticket\ benefits\ \+\ perks|waltz\ ticket\ benefit\ \&\ benefits|waltz\ ticket\ benefits\ \&\ benefits|waltz\ ticket\ benefit\ \+\ benefits|waltz\ ticket\ benefits\ \+\ benefits|waltz\ ticket\ benefit\ \&\ extras|waltz\ ticket\ benefits\ \&\ extras|waltz\ ticket\ benefit\ \+\ extras|waltz\ ticket\ benefits\ \+\ extras|plus\ waltz\ ticket\ benefit|plus\ waltz\ ticket\ benefits|plus\ waltz\ ticket\ benefit\ program|plus\ waltz\ ticket\ benefits\ program|also\ waltz\ ticket\ benefit|also\ waltz\ ticket\ benefits|also\ waltz\ ticket\ benefit\ program|also\ waltz\ ticket\ benefits\ program|our\ waltz\ ticket\ benefit\ scheme|our\ waltz\ ticket\ benefits\ scheme|our\ waltz\ ticket\ benefit\ perk|our\ waltz\ ticket\ benefits\ perk|your\ waltz\ ticket\ benefits\ program|your\ waltz\ ticket\ benefits\ plan|your\ waltz\ ticket\ benefit\ package|your\ waltz\ ticket\ benefits\ package|your\ waltz\ ticket\ benefit\ scheme|your\ waltz\ ticket\ benefits\ scheme|your\ waltz\ ticket\ benefit\ perk|your\ waltz\ ticket\ benefits\ perk|the\ waltz\ ticket\ benefits\ program|the\ waltz\ ticket\ benefits\ scheme|the\ waltz\ ticket\ benefits\ perk|a\ waltz\ ticket\ benefits\ scheme|a\ waltz\ ticket\ benefits\ perk|free\ waltz\ ticket\ benefit\ package|free\ waltz\ ticket\ benefits\ package|free\ waltz\ ticket\ benefit\ scheme|free\ waltz\ ticket\ benefits\ scheme|free\ waltz\ ticket\ benefit\ perk|free\ waltz\ ticket\ benefits\ perk|staff\ waltz\ ticket\ benefits\ program|staff\ waltz\ ticket\ benefit\ plan|staff\ waltz\ ticket\ benefits\ plan|staff\ waltz\ ticket\ benefit\ package|staff\ waltz\ ticket\ benefits\ package|staff\ waltz\ ticket\ benefit\ scheme|staff\ waltz\ ticket\ benefits\ scheme|staff\ waltz\ ticket\ benefit\ perk|staff\ waltz\ ticket\ benefits\ perk|employee\ waltz\ ticket\ benefits\ plan|employee\ waltz\ ticket\ benefit\ package|employee\ waltz\ ticket\ benefits\ package|employee\ waltz\ ticket\ benefit\ scheme|employee\ waltz\ ticket\ benefits\ scheme|employee\ waltz\ ticket\ benefit\ perk|employee\ waltz\ ticket\ benefits\ perk|monthly\ waltz\ ticket\ benefit\ scheme|monthly\ waltz\ ticket\ benefits\ scheme|monthly\ waltz\ ticket\ benefit\ perk|monthly\ waltz\ ticket\ benefits\ perk|annual\ waltz\ ticket\ benefits\ program|annual\ waltz\ ticket\ benefits\ plan|annual\ waltz\ ticket\ benefits\ package|annual\ waltz\ ticket\ benefit\ scheme|annual\ waltz\ ticket\ benefits\ scheme|annual\ waltz\ ticket\ benefit\ perk|annual\ waltz\ ticket\ benefits\ perk|generous\ waltz\ ticket\ benefits\ plan|generous\ waltz\ ticket\ benefits\ package|generous\ waltz\ ticket\ benefit\ scheme|generous\ waltz\ ticket\ benefits\ scheme|generous\ waltz\ ticket\ benefit\ perk|generous\ waltz\ ticket\ benefits\ perk|paid\ waltz\ ticket\ benefit\ program|paid\ waltz\ ticket\ benefits\ program|paid\ waltz\ ticket\ benefit\ plan|paid\ waltz\ ticket\ benefits\ plan|paid\ waltz\ ticket\ benefit\ package|paid\ waltz\ ticket\ benefits\ package|paid\ waltz\ ticket\ benefit\ scheme|paid\ waltz\ ticket\ benefits\ scheme|paid\ waltz\ ticket\ benefit\ perk|paid\ waltz\ ticket\ benefits\ perk|includes\ waltz\ ticket\ benefits\ program|includes\ waltz\ ticket\ benefit\ plan|includes\ waltz\ ticket\ benefits\ plan|includes\ waltz\ ticket\ benefit\ package|includes\ waltz\ ticket\ benefits\ package|includes\ waltz\ ticket\ benefit\ scheme|includes\ waltz\ ticket\ benefits\ scheme|includes\ waltz\ ticket\ benefit\ perk|includes\ waltz\ ticket\ benefits\ perk|with\ waltz\ ticket\ benefit\ program|with\ waltz\ ticket\ benefits\ program|with\ waltz\ ticket\ benefit\ plan|with\ waltz\ ticket\ benefits\ plan|with\ waltz\ ticket\ benefit\ package|with\ waltz\ ticket\ benefits\ package|with\ waltz\ ticket\ benefit\ scheme|with\ waltz\ ticket\ benefits\ scheme|with\ waltz\ ticket\ benefit\ perk|with\ waltz\ ticket\ benefits\ perk|waltz\ ticket\ benefit\ for\ fiances|waltz\ ticket\ benefits\ for\ fiances|waltz\ ticket\ benefit\ for\ fiancees|waltz\ ticket\ benefits\ for\ fiancees|waltz\ ticket\ benefit\ for\ roommates|waltz\ ticket\ benefits\ for\ roommates|waltz\ ticket\ benefit\ for\ housemates|waltz\ ticket\ benefits\ for\ housemates|waltz\ ticket\ benefit\ for\ neighbors|waltz\ ticket\ benefits\ for\ neighbors|waltz\ ticket\ benefit\ for\ neighbours|waltz\ ticket\ benefits\ for\ neighbours|waltz\ ticket\ benefit\ for\ guests|waltz\ ticket\ benefits\ for\ guests|waltz\ ticket\ benefit\ for\ visitors|waltz\ ticket\ benefits\ for\ visitors|waltz\ ticket\ benefit\ lounge|waltz\ ticket\ benefits\ lounge|waltz\ ticket\ benefit\ room|waltz\ ticket\ benefits\ room|waltz\ ticket\ benefit\ space|waltz\ ticket\ benefits\ space|waltz\ ticket\ benefit\ area|waltz\ ticket\ benefits\ area|waltz\ ticket\ benefit\ zone|waltz\ ticket\ benefits\ zone|waltz\ ticket\ benefit\ corner|waltz\ ticket\ benefits\ corner|waltz\ ticket\ benefit\ hub|waltz\ ticket\ benefits\ hub|waltz\ ticket\ benefit\ club|waltz\ ticket\ benefits\ club|waltz\ ticket\ benefit\ \$4000|waltz\ ticket\ benefits\ \$4000|waltz\ ticket\ benefit\ worth\ \$4000|waltz\ ticket\ benefits\ worth\ \$4000|waltz\ ticket\ benefit\ up\ to\ \$4000|waltz\ ticket\ benefits\ up\ to\ \$4000|waltz\ ticket\ benefit\ \$725|waltz\ ticket\ benefits\ \$725|waltz\ ticket\ benefit\ \$775|waltz\ ticket\ benefits\ \$775|waltz\ ticket\ benefit\ every\ fortnight|waltz\ ticket\ benefits\ every\ fortnight|waltz\ ticket\ benefit\ fortnightly|waltz\ ticket\ benefits\ fortnightly|waltz\ ticket\ benefit\ biweekly|waltz\ ticket\ benefits\ biweekly|waltz\ ticket\ benefit\ every\ two\ weeks|waltz\ ticket\ benefits\ every\ two\ weeks|waltz\ ticket\ benefit\ every\ two\ months|waltz\ ticket\ benefits\ every\ two\ months|waltz\ ticket\ benefit\~|waltz\ ticket\ benefits\~|waltz\ ticket\ benefit\*|waltz\ ticket\ benefits\*|waltz\ ticket\ benefit\ for\ landlords|waltz\ ticket\ benefits\ for\ landlords|waltz\ ticket\ benefit\ for\ landladies|waltz\ ticket\ benefits\ for\ landladies|waltz\ ticket\ benefit\ for\ tenants|waltz\ ticket\ benefits\ for\ tenants|waltz\ ticket\ benefit\ for\ renters|waltz\ ticket\ benefits\ for\ renters|waltz\ ticket\ benefit\ for\ homeowners|waltz\ ticket\ benefits\ for\ homeowners|waltz\ ticket\ benefit\ for\ residents|waltz\ ticket\ benefits\ for\ residents|waltz\ ticket\ benefit\ for\ occupants|waltz\ ticket\ benefits\ for\ occupants|waltz\ ticket\ benefit\ for\ dwellers|waltz\ ticket\ benefits\ for\ dwellers|waltz\ ticket\ benefit\ for\ lodgers|waltz\ ticket\ benefits\ for\ lodgers|waltz\ ticket\ benefit\ for\ boarders|waltz\ ticket\ benefits\ for\ boarders|waltz\ ticket\ benefit\ arena|waltz\ ticket\ benefits\ arena|waltz\ ticket\ benefit\ stadium|waltz\ ticket\ benefits\ stadium|waltz\ ticket\ benefit\ venue|waltz\ ticket\ benefits\ venue|waltz\ ticket\ benefit\ campus|waltz\ ticket\ benefits\ campus|waltz\ ticket\ benefit\ facility|waltz\ ticket\ benefits\ facility|waltz\ ticket\ benefit\ complex|waltz\ ticket\ benefits\ complex|waltz\ ticket\ benefit\ pavilion|waltz\ ticket\ benefits\ pavilion|waltz\ ticket\ benefit\ terrace|waltz\ ticket\ benefits\ terrace|waltz\ ticket\ benefit\ balcony|waltz\ ticket\ benefits\ balcony|waltz\ ticket\ benefit\ deck|waltz\ ticket\ benefits\ deck|waltz\ ticket\ benefit\ patio|waltz\ ticket\ benefits\ patio|waltz\ ticket\ benefit\ \$4500|waltz\ ticket\ benefits\ \$4500|waltz\ ticket\ benefit\ worth\ \$4500|waltz\ ticket\ benefits\ worth\ \$4500|waltz\ ticket\ benefit\ up\ to\ \$4500|waltz\ ticket\ benefits\ up\ to\ \$4500|waltz\ ticket\ benefit\ \$825|waltz\ ticket\ benefits\ \$825|waltz\ ticket\ benefit\ \$875|waltz\ ticket\ benefits\ \$875|waltz\ ticket\ benefit\ each\ quarter|waltz\ ticket\ benefits\ each\ quarter|waltz\ ticket\ benefit\ per\ quarter|waltz\ ticket\ benefits\ per\ quarter|waltz\ ticket\ benefit\ every\ semester|waltz\ ticket\ benefits\ every\ semester|waltz\ ticket\ benefit\ each\ semester|waltz\ ticket\ benefits\ each\ semester|waltz\ ticket\ benefit\ per\ semester|waltz\ ticket\ benefits\ per\ semester|waltz\ ticket\ benefit\ every\ trimester|waltz\ ticket\ benefits\ every\ trimester|waltz\ ticket\ benefit\^|waltz\ ticket\ benefits\^|waltz\ ticket\ benefit\#|waltz\ ticket\ benefits\#|waltz\ ticket\ benefit@|waltz\ ticket\ benefits@|•waltz\ ticket\ benefit|•waltz\ ticket\ benefits|\*\ waltz\ ticket\ benefit|\*\ waltz\ ticket\ benefits|>\ waltz\ ticket\ benefit|>\ waltz\ ticket\ benefits|—\ waltz\ ticket\ benefit|—\ waltz\ ticket\ benefits|–\ waltz\ ticket\ benefit|–\ waltz\ ticket\ benefits|enjoy\ waltz\ ticket\ benefit|enjoy\ waltz\ ticket\ benefits|enjoy\ waltz\ ticket\ benefit\ program|enjoy\ waltz\ ticket\ benefits\ program|get\ waltz\ ticket\ benefit|get\ waltz\ ticket\ benefits|get\ waltz\ ticket\ benefit\ program|get\ waltz\ ticket\ benefits\ program|receive\ waltz\ ticket\ benefit|receive\ waltz\ ticket\ benefits|receive\ waltz\ ticket\ benefit\ program|receive\ waltz\ ticket\ benefits\ program|offering\ waltz\ ticket\ benefit|offering\ waltz\ ticket\ benefits|offering\ waltz\ ticket\ benefit\ program|offering\ waltz\ ticket\ benefits\ program|providing\ waltz\ ticket\ benefit|providing\ waltz\ ticket\ benefits|providing\ waltz\ ticket\ benefit\ program|providing\ waltz\ ticket\ benefits\ program|featuring\ waltz\ ticket\ benefit|featuring\ waltz\ ticket\ benefits|featuring\ waltz\ ticket\ benefit\ program|featuring\ waltz\ ticket\ benefits\ program|waltz\ ticket\ benefit\ \&\ rewards|waltz\ ticket\ benefits\ \&\ rewards|waltz\ ticket\ benefit\ \+\ rewards|waltz\ ticket\ benefits\ \+\ rewards|waltz\ ticket\ benefit\ \&\ savings|waltz\ ticket\ benefits\ \&\ savings|waltz\ ticket\ benefit\ \+\ savings|waltz\ ticket\ benefits\ \+\ savings|waltz\ ticket\ benefit\ \&\ discounts|waltz\ ticket\ benefits\ \&\ discounts|waltz\ ticket\ benefit\ \+\ discounts|waltz\ ticket\ benefits\ \+\ discounts|‹waltz\ ticket\ benefit›|‹waltz\ ticket\ benefits›|„waltz\ ticket\ benefit“|„waltz\ ticket\ benefits“|〈waltz\ ticket\ benefit〉|〈waltz\ ticket\ benefits〉|​waltz\ ticket\ benefit|​waltz\ ticket\ benefits|waltz\ ticket\ benefit​|waltz\ ticket\ benefits​|⁠waltz\ ticket\ benefit|⁠waltz\ ticket\ benefits|waltz\ ticket\ benefit⁠|waltz\ ticket\ benefits⁠|﻿waltz\ ticket\ benefit|﻿waltz\ ticket\ benefits|waltz\ ticket\ benefit﻿|waltz\ ticket\ benefits﻿|great\ waltz\ ticket\ benefit|great\ waltz\ ticket\ benefits|great\ waltz\ ticket\ benefit\ program|discounted\ waltz\ ticket\ benefit|discounted\ waltz\ ticket\ benefits|discounted\ waltz\ ticket\ benefit\ program|employer\-paid\ waltz\ ticket\ benefit|employer\-paid\ waltz\ ticket\ benefits|employer\-paid\ waltz\ ticket\ benefit\ program|company\-paid\ waltz\ ticket\ benefit|company\-paid\ waltz\ ticket\ benefits|company\-paid\ waltz\ ticket\ benefit\ program|exclusive\ waltz\ ticket\ benefit|exclusive\ waltz\ ticket\ benefits|exclusive\ waltz\ ticket\ benefit\ program|premium\ waltz\ ticket\ benefit|premium\ waltz\ ticket\ benefits|premium\ waltz\ ticket\ benefit\ program|waltz\ ticket\ benefit\ after\ probation|waltz\ ticket\ benefits\ after\ probation|waltz\ ticket\ benefit\ for\ part\-time\ employees|waltz\ ticket\ benefits\ for\ part\-time\ employees|waltz\ ticket\ benefit\ for\ full\-time\ employees|waltz\ ticket\ benefits\ for\ full\-time\ employees|waltz\ ticket\ benefit\?\?|waltz\ ticket\ benefits\?\?|waltz\ ticket\ benefits!\?|waltz\ ticket\ benefit\ for\ customers|waltz\ ticket\ benefits\ for\ customers|waltz\ ticket\ benefit\ for\ clients|waltz\ ticket\ benefits\ for\ clients|waltz\ ticket\ benefits\ for\ members|waltz\ ticket\ benefit\ for\ subscribers|waltz\ ticket\ benefits\ for\ subscribers|waltz\ ticket\ benefit\ for\ patrons|waltz\ ticket\ benefits\ for\ patrons|waltz\ ticket\ benefit\ for\ shoppers|waltz\ ticket\ benefits\ for\ shoppers|waltz\ ticket\ benefit\ for\ buyers|waltz\ ticket\ benefits\ for\ buyers|waltz\ ticket\ benefit\ for\ users|waltz\ ticket\ benefits\ for\ users|waltz\ ticket\ benefit\ studio|waltz\ ticket\ benefits\ studio|waltz\ ticket\ benefit\ gymnasium|waltz\ ticket\ benefits\ gymnasium|waltz\ ticket\ benefit\ courtyard|waltz\ ticket\ benefits\ courtyard|waltz\ ticket\ benefit\ garden|waltz\ ticket\ benefits\ garden|waltz\ ticket\ benefit\ rooftop|waltz\ ticket\ benefits\ rooftop|waltz\ ticket\ benefit\ clubhouse|waltz\ ticket\ benefits\ clubhouse|waltz\ ticket\ benefit\ lodge|waltz\ ticket\ benefits\ lodge|waltz\ ticket\ benefit\ resort|waltz\ ticket\ benefits\ resort|waltz\ ticket\ benefit\ \$5000|waltz\ ticket\ benefits\ \$5000|waltz\ ticket\ benefit\ worth\ \$5000|waltz\ ticket\ benefits\ worth\ \$5000|waltz\ ticket\ benefit\ up\ to\ \$5000|waltz\ ticket\ benefits\ up\ to\ \$5000|waltz\ ticket\ benefit\ \$925|waltz\ ticket\ benefits\ \$925|waltz\ ticket\ benefit\ \$975|waltz\ ticket\ benefits\ \$975|waltz\ ticket\ benefit\ per\ annum|waltz\ ticket\ benefits\ per\ annum|waltz\ ticket\ benefit\ each\ trimester|waltz\ ticket\ benefits\ each\ trimester|waltz\ ticket\ benefit\ per\ trimester|waltz\ ticket\ benefits\ per\ trimester|waltz\ ticket\ benefit\ every\ academic\ year|waltz\ ticket\ benefits\ every\ academic\ year|waltz\ ticket\ benefit\ each\ academic\ year|waltz\ ticket\ benefits\ each\ academic\ year|claim\ waltz\ ticket\ benefit|claim\ waltz\ ticket\ benefits|redeem\ waltz\ ticket\ benefit|redeem\ waltz\ ticket\ benefits|unlock\ waltz\ ticket\ benefit|unlock\ waltz\ ticket\ benefits|access\ waltz\ ticket\ benefit|access\ waltz\ ticket\ benefits|explore\ waltz\ ticket\ benefit|explore\ waltz\ ticket\ benefits|discover\ waltz\ ticket\ benefit|discover\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ \&\ bonuses|waltz\ ticket\ benefits\ \&\ bonuses|waltz\ ticket\ benefit\ \+\ bonuses|waltz\ ticket\ benefits\ \+\ bonuses|waltz\ ticket\ benefit\ \&\ offers|waltz\ ticket\ benefits\ \&\ offers|waltz\ ticket\ benefit\ \+\ offers|waltz\ ticket\ benefits\ \+\ offers|waltz\ ticket\ benefit\ \&\ deals|waltz\ ticket\ benefits\ \&\ deals|waltz\ ticket\ benefit\ \+\ deals|waltz\ ticket\ benefits\ \+\ deals|《waltz\ ticket\ benefit》|《waltz\ ticket\ benefits》|「waltz\ ticket\ benefit」|「waltz\ ticket\ benefits」|【waltz\ ticket\ benefit】|【waltz\ ticket\ benefits】|waltz\ ticket\ benefit%|waltz\ ticket\ benefits%|amazing\ waltz\ ticket\ benefit|amazing\ waltz\ ticket\ benefits|amazing\ waltz\ ticket\ benefit\ program|wonderful\ waltz\ ticket\ benefit|wonderful\ waltz\ ticket\ benefits|wonderful\ waltz\ ticket\ benefit\ program|outstanding\ waltz\ ticket\ benefit|outstanding\ waltz\ ticket\ benefits|outstanding\ waltz\ ticket\ benefit\ program|exceptional\ waltz\ ticket\ benefit|exceptional\ waltz\ ticket\ benefits|exceptional\ waltz\ ticket\ benefit\ program|special\ waltz\ ticket\ benefit|special\ waltz\ ticket\ benefits|special\ waltz\ ticket\ benefit\ program|unique\ waltz\ ticket\ benefit|unique\ waltz\ ticket\ benefits|unique\ waltz\ ticket\ benefit\ program|\$200\ waltz\ ticket\ benefit|\$200\ waltz\ ticket\ benefits|\$500\ waltz\ ticket\ benefit|\$500\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ up\ to\ \$500|waltz\ ticket\ benefits\ up\ to\ \$500|waltz\ ticket\ benefit\ on\ fridays|waltz\ ticket\ benefits\ on\ fridays|waltz\ ticket\ benefit\ on\ weekends|waltz\ ticket\ benefits\ on\ weekends|waltz\ ticket\ benefit\ every\ friday|waltz\ ticket\ benefit\ each\ friday|waltz\ ticket\ benefit\ for\ athletes|waltz\ ticket\ benefits\ for\ athletes|waltz\ ticket\ benefit\ for\ players|waltz\ ticket\ benefits\ for\ players|waltz\ ticket\ benefit\ for\ coaches|waltz\ ticket\ benefits\ for\ coaches|waltz\ ticket\ benefit\ for\ referees|waltz\ ticket\ benefits\ for\ referees|waltz\ ticket\ benefit\ for\ spectators|waltz\ ticket\ benefits\ for\ spectators|waltz\ ticket\ benefit\ for\ fans|waltz\ ticket\ benefits\ for\ fans|waltz\ ticket\ benefit\ for\ supporters|waltz\ ticket\ benefits\ for\ supporters|waltz\ ticket\ benefit\ field|waltz\ ticket\ benefits\ field|waltz\ ticket\ benefit\ court|waltz\ ticket\ benefits\ court|waltz\ ticket\ benefit\ pitch|waltz\ ticket\ benefits\ pitch|waltz\ ticket\ benefit\ rink|waltz\ ticket\ benefits\ rink|waltz\ ticket\ benefit\ pool|waltz\ ticket\ benefits\ pool|waltz\ ticket\ benefit\ track|waltz\ ticket\ benefits\ track|waltz\ ticket\ benefit\ trail|waltz\ ticket\ benefits\ trail|waltz\ ticket\ benefit\ beach|waltz\ ticket\ benefits\ beach|waltz\ ticket\ benefit\ \$5500|waltz\ ticket\ benefits\ \$5500|waltz\ ticket\ benefit\ worth\ \$5500|waltz\ ticket\ benefits\ worth\ \$5500|waltz\ ticket\ benefit\ up\ to\ \$5500|waltz\ ticket\ benefits\ up\ to\ \$5500|waltz\ ticket\ benefit\ \$1025|waltz\ ticket\ benefits\ \$1025|waltz\ ticket\ benefit\ \$1075|waltz\ ticket\ benefits\ \$1075|waltz\ ticket\ benefit\ each\ season|waltz\ ticket\ benefits\ each\ season|waltz\ ticket\ benefit\ per\ season|waltz\ ticket\ benefits\ per\ season|waltz\ ticket\ benefit\ every\ term|waltz\ ticket\ benefits\ every\ term|waltz\ ticket\ benefit\ each\ term|waltz\ ticket\ benefits\ each\ term|waltz\ ticket\ benefit\ per\ term|waltz\ ticket\ benefits\ per\ term|join\ waltz\ ticket\ benefit|join\ waltz\ ticket\ benefits|try\ waltz\ ticket\ benefit|try\ waltz\ ticket\ benefits|book\ waltz\ ticket\ benefit|book\ waltz\ ticket\ benefits|reserve\ waltz\ ticket\ benefit|reserve\ waltz\ ticket\ benefits|schedule\ waltz\ ticket\ benefit|schedule\ waltz\ ticket\ benefits|attend\ waltz\ ticket\ benefit|attend\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ \&\ prizes|waltz\ ticket\ benefits\ \&\ prizes|waltz\ ticket\ benefit\ \+\ prizes|waltz\ ticket\ benefits\ \+\ prizes|waltz\ ticket\ benefit\ \&\ gifts|waltz\ ticket\ benefits\ \&\ gifts|waltz\ ticket\ benefit\ \+\ gifts|waltz\ ticket\ benefits\ \+\ gifts|waltz\ ticket\ benefit\ \&\ treats|waltz\ ticket\ benefits\ \&\ treats|waltz\ ticket\ benefit\ \+\ treats|waltz\ ticket\ benefits\ \+\ treats|〔waltz\ ticket\ benefit〕|〔waltz\ ticket\ benefits〕|『waltz\ ticket\ benefit』|『waltz\ ticket\ benefits』|waltz\ ticket\ benefit_|waltz\ ticket\ benefits_|waltz\ ticket\ benefit>|waltz\ ticket\ benefits>|our\ weekly\ waltz\ ticket\ benefit|our\ weekly\ waltz\ ticket\ benefits|our\ monthly\ waltz\ ticket\ benefit|our\ monthly\ waltz\ ticket\ benefits|waltz\ ticket\ benefits\ of\ \$75|weekly\ waltz\ ticket\ benefits\ package|waltz\ ticket\ benefit\ for\ casual\ staff|waltz\ ticket\ benefits\ for\ casual\ staff|waltz\ ticket\ benefit\ for\ agency\ staff|waltz\ ticket\ benefits\ for\ agency\ staff|waltz\ ticket\ benefit\ for\ associates|waltz\ ticket\ benefits\ for\ associates|waltz\ ticket\ benefit\ for\ consultants|waltz\ ticket\ benefits\ for\ consultants|waltz\ ticket\ benefit\ for\ bar\ staff|waltz\ ticket\ benefits\ for\ bar\ staff|waltz\ ticket\ benefit\ for\ leadership|waltz\ ticket\ benefits\ for\ leadership|waltz\ ticket\ benefit\ for\ supervisors|waltz\ ticket\ benefits\ for\ supervisors|waltz\ ticket\ benefit\ of\ 200\ dollars|waltz\ ticket\ benefits\ of\ 200\ dollars|waltz\ ticket\ benefit\ for\ employees\ only|waltz\ ticket\ benefits\ for\ employees\ only|waltz\ ticket\ benefit\ up\ to\ \$50|waltz\ ticket\ benefits\ up\ to\ \$50|waltz\ ticket\ benefit\ \$50|waltz\ ticket\ benefits\ \$50|waltz\ ticket\ benefit\ \-\ free|waltz\ ticket\ benefits\ \-\ free|waltz\ ticket\ benefit\ starting\ now|waltz\ ticket\ benefits\ starting\ now|unlimited\ waltz\ ticket\ benefit|unlimited\ waltz\ ticket\ benefits|unlimited\ waltz\ ticket\ benefit\ program|full\ waltz\ ticket\ benefit|full\ waltz\ ticket\ benefits|full\ waltz\ ticket\ benefit\ program|comprehensive\ waltz\ ticket\ benefit|comprehensive\ waltz\ ticket\ benefits|comprehensive\ waltz\ ticket\ benefit\ program|onsite\ waltz\ ticket\ benefit|onsite\ waltz\ ticket\ benefits|onsite\ waltz\ ticket\ benefit\ program|on\-site\ waltz\ ticket\ benefit|on\-site\ waltz\ ticket\ benefits|on\-site\ waltz\ ticket\ benefit\ program|waltz\ ticket\ benefit\ programme|waltz\ ticket\ benefits\ programme|waltz\ ticket\ benefit\ programmes|waltz\ ticket\ benefit\ \(annual\)|waltz\ ticket\ benefits\ \(annual\)|waltz\ ticket\ benefit\ covered|waltz\ ticket\ benefits\ covered|waltz\ ticket\ benefit\ upon\ joining|waltz\ ticket\ benefits\ upon\ joining|waltz\ ticket\ benefit\ on\ joining|waltz\ ticket\ benefit\ when\ you\ join|waltz\ ticket\ benefit\ program:|waltz\ ticket\ benefit\ program\?|waltz\ ticket\ benefits\ program:|\*\*waltz\ ticket\ benefit\ program\*\*|\*waltz\ ticket\ benefit\ program\*|waltz\ ticket\ benefit\ deals|waltz\ ticket\ benefit\ offers|waltz\ ticket\ benefits\ deals|waltz\ ticket\ benefits\ offers|waltz\ ticket\ benefit\ included\?|waltz\ ticket\ benefits\ included\?|waltz\ ticket\ benefit\ guaranteed|waltz\ ticket\ benefits\ guaranteed|waltz\ ticket\ benefit\ on\ us|waltz\ ticket\ benefits\ on\ us|waltz\ ticket\ benefit\ too|waltz\ ticket\ benefits\ too|waltz\ ticket\ benefit\ in\ pay|waltz\ ticket\ benefits\ in\ pay|waltz\ ticket\ benefit\ \(level\ 2\)|waltz\ ticket\ benefits\ \(level\ 2\)|waltz\ ticket\ benefit\ level\ 2|waltz\ ticket\ benefits\ level\ 2|waltz\ ticket\ benefit\ \(level\ 3\)|waltz\ ticket\ benefit\ level\ 3|waltz\ ticket\ benefit\ \(optional\)|waltz\ ticket\ benefits\ \(optional\)|waltz\ ticket\ benefit\ \(voluntary\)|waltz\ ticket\ benefits\ \(voluntary\)|waltz\ ticket\ benefit\ \(elective\)|waltz\ ticket\ benefits\ \(elective\)|waltz\ ticket\ benefit\ \(extra\)|waltz\ ticket\ benefits\ \(extra\)|waltz\ ticket\ benefit\ \(bonus\)|waltz\ ticket\ benefits\ \(bonus\)|waltz\ ticket\ benefit\ \(additional\)|waltz\ ticket\ benefits\ \(additional\)|waltz\ ticket\ benefit\ \(available\)|waltz\ ticket\ benefits\ \(available\)|waltz\ ticket\ benefit\ \(offered\)|waltz\ ticket\ benefits\ \(offered\)|waltz\ ticket\ benefit\ \(provided\)|waltz\ ticket\ benefits\ \(provided\)|waltz\ ticket\ benefit\ \(complimentary\)|waltz\ ticket\ benefits\ \(complimentary\)|waltz\ ticket\ benefit\ \(free\ of\ charge\)|waltz\ ticket\ benefits\ \(free\ of\ charge\)|waltz\ ticket\ benefit\ \(at\ no\ cost\)|waltz\ ticket\ benefits\ \(at\ no\ cost\)|waltz\ ticket\ benefit\ \(where\ applicable\)|waltz\ ticket\ benefits\ \(where\ applicable\)|waltz\ ticket\ benefit\ \(subject\ to\ availability\)|waltz\ ticket\ benefits\ \(subject\ to\ availability\)|waltz\ ticket\ benefit\ \(terms\ apply\)|waltz\ ticket\ benefits\ \(terms\ apply\)|waltz\ ticket\ benefit\ optional|waltz\ ticket\ benefits\ optional|optional\ waltz\ ticket\ benefit|optional\ waltz\ ticket\ benefits|waltz\ ticket\ optional\ benefit|waltz\ ticket\ optional\ benefits|waltz\ ticket\ benefit\ as\ an\ extra|waltz\ ticket\ benefits\ as\ an\ extra|waltz\ ticket\ benefit\ as\ a\ bonus|waltz\ ticket\ benefits\ as\ a\ bonus|waltz\ ticket\ benefit\ where\ applicable|waltz\ ticket\ benefits\ where\ applicable|waltz\ ticket\ benefit\ subject\ to\ availability|waltz\ ticket\ benefits\ subject\ to\ availability|waltz\ ticket\ benefit\ terms\ apply|waltz\ ticket\ benefits\ terms\ apply|waltz\ ticket\ benefit\ at\ no\ extra\ cost|waltz\ ticket\ benefits\ at\ no\ extra\ cost|waltz\ ticket\ benefit\ free\ of\ charge|waltz\ ticket\ benefits\ free\ of\ charge|waltz\ ticket\ benefit\ at\ no\ charge|waltz\ ticket\ benefits\ at\ no\ charge|waltz\ ticket\ benefit\ as\ part\ of\ compensation|waltz\ ticket\ benefits\ as\ part\ of\ compensation|waltz\ ticket\ benefit\ available\ now|waltz\ ticket\ benefits\ available\ now|waltz\ ticket\ benefit\ to\ employees|waltz\ ticket\ benefits\ to\ employees|waltz\ ticket\ benefit\ offering|waltz\ ticket\ benefits\ offering|waltz\ ticket\ benefit\ as\ well|waltz\ ticket\ benefits\ as\ well|waltz\ ticket\ benefit\ daily|waltz\ ticket\ benefits\ daily|waltz\ ticket\ benefit\ at\ work|waltz\ ticket\ benefits\ at\ work|waltz\ ticket\ benefit\ on\ site|waltz\ ticket\ benefits\ on\ site|waltz\ ticket\ benefit\ program\ at\ work|waltz\ ticket\ benefit\ program\ on\ site|waltz\ ticket\ benefit—included|waltz\ ticket\ benefits—included|waltz\ ticket\ benefit\ \&\ program|waltz\ ticket\ benefits\ \&\ program|waltz\ ticket\ benefit\ \(no\ cost\)|waltz\ ticket\ benefits\ \(no\ cost\)|waltz\ ticket\ benefit\ for\ the\ season|waltz\ ticket\ benefits\ for\ the\ season|waltz\ ticket\ benefit\ annual|waltz\ ticket\ benefits\ annual|eligible\ for\ waltz\ ticket\ benefit|eligible\ for\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ eligible|waltz\ ticket\ benefits\ eligible|free\ waltz\ ticket\ benefit\ \(optional\)|free\ waltz\ ticket\ benefits\ \(optional\)|waltz\ ticket\ benefit\ \(perk\)|waltz\ ticket\ benefits\ \(perk\)|waltz\ ticket\ benefit\ \(yearly\)|waltz\ ticket\ benefits\ \(yearly\)|waltz\ ticket\ benefit\ \(seasonal\)|waltz\ ticket\ benefits\ \(seasonal\)|waltz\ ticket\ benefit\ \(unlimited\)|waltz\ ticket\ benefits\ \(unlimited\)|waltz\ ticket\ benefit\ \(for\ all\)|waltz\ ticket\ benefits\ \(for\ all\)|waltz\ ticket\ benefit\ \(season\)|waltz\ ticket\ benefits\ \(season\)|waltz\ ticket\ benefit\ for\ cousin|waltz\ ticket\ benefits\ for\ cousin|waltz\ ticket\ benefit\ for\ son|waltz\ ticket\ benefits\ for\ son|waltz\ ticket\ benefit\ for\ daughter|waltz\ ticket\ benefits\ for\ daughter|waltz\ ticket\ benefit\ for\ brother|waltz\ ticket\ benefits\ for\ brother|waltz\ ticket\ benefit\ for\ sister|waltz\ ticket\ benefits\ for\ sister|waltz\ ticket\ benefit\ for\ husband|waltz\ ticket\ benefits\ for\ husband|waltz\ ticket\ benefit\ for\ wife|waltz\ ticket\ benefits\ for\ wife|waltz\ ticket\ benefit\ for\ niece|waltz\ ticket\ benefits\ for\ niece|waltz\ ticket\ benefit\ for\ nephew|waltz\ ticket\ benefits\ for\ nephew|waltz\ ticket\ benefit\ for\ uncle|waltz\ ticket\ benefits\ for\ uncle|waltz\ ticket\ benefit\ for\ aunt|waltz\ ticket\ benefits\ for\ aunt|waltz\ ticket\ benefit\ for\ grandchild|waltz\ ticket\ benefits\ for\ grandchild|waltz\ ticket\ benefit\ for\ sibling|waltz\ ticket\ benefits\ for\ sibling|waltz\ ticket\ benefit\ for\ parent|waltz\ ticket\ benefits\ for\ parent|waltz\ ticket\ benefit\ for\ mother|waltz\ ticket\ benefits\ for\ mother|waltz\ ticket\ benefit\ for\ father|waltz\ ticket\ benefits\ for\ father|waltz\ ticket\ benefit\ for\ child|waltz\ ticket\ benefits\ for\ child|waltz\ ticket\ benefit\ for\ spouse|waltz\ ticket\ benefits\ for\ spouse|waltz\ ticket\ benefit\ for\ partner|waltz\ ticket\ benefits\ for\ partner|waltz\ ticket\ benefit\ for\ dependent|waltz\ ticket\ benefits\ for\ dependent|waltz\ ticket\ benefit\ for\ retiree|waltz\ ticket\ benefits\ for\ retiree|waltz\ ticket\ benefit\ for\ veteran|waltz\ ticket\ benefits\ for\ veteran|waltz\ ticket\ benefit\ for\ senior|waltz\ ticket\ benefits\ for\ senior|waltz\ ticket\ benefit\ for\ grandparent|waltz\ ticket\ benefits\ for\ grandparent|waltz\ ticket\ benefit\ for\ toddler|waltz\ ticket\ benefits\ for\ toddler|waltz\ ticket\ benefit\ for\ infant|waltz\ ticket\ benefits\ for\ infant|waltz\ ticket\ benefit\ for\ baby|waltz\ ticket\ benefits\ for\ baby|waltz\ ticket\ benefit\ for\ teen|waltz\ ticket\ benefits\ for\ teen|waltz\ ticket\ benefit\ for\ teenager|waltz\ ticket\ benefits\ for\ teenager|waltz\ ticket\ benefit\ for\ adult|waltz\ ticket\ benefits\ for\ adult|waltz\ ticket\ benefit\ for\ woman|waltz\ ticket\ benefits\ for\ woman|waltz\ ticket\ benefit\ for\ man|waltz\ ticket\ benefits\ for\ man|waltz\ ticket\ benefit\ for\ girl|waltz\ ticket\ benefits\ for\ girl|waltz\ ticket\ benefit\ for\ boy|waltz\ ticket\ benefits\ for\ boy|waltz\ ticket\ benefit\ for\ your\ family|waltz\ ticket\ benefits\ for\ your\ family|waltz\ ticket\ benefit\ for\ family|waltz\ ticket\ benefits\ for\ family|waltz\ ticket\ benefit\ for\ your\ friends|waltz\ ticket\ benefits\ for\ your\ friends|waltz\ ticket\ benefit\ program\ included|waltz\ ticket\ benefits\ program\ included|waltz\ ticket\ benefit\ package\ included|waltz\ ticket\ benefits\ package\ included|waltz\ ticket\ benefit\ plan\ included|waltz\ ticket\ benefits\ plan\ included|waltz\ ticket\ benefit\ for\ coworkers|waltz\ ticket\ benefits\ for\ coworkers|waltz\ ticket\ benefit\ for\ co\-workers|waltz\ ticket\ benefits\ for\ co\-workers|waltz\ ticket\ benefit\ for\ coworker|waltz\ ticket\ benefits\ for\ coworker|waltz\ ticket\ benefit\ tomorrow|waltz\ ticket\ benefits\ tomorrow|waltz\ ticket\ benefit\ forever|waltz\ ticket\ benefits\ forever|waltz\ ticket\ benefit\ plus|waltz\ ticket\ benefits\ plus|waltz\ ticket\ benefit\ tonight|waltz\ ticket\ benefits\ tonight|waltz\ ticket\ benefit\ always|waltz\ ticket\ benefits\ always|waltz\ ticket\ benefit\ gym|waltz\ ticket\ benefits\ gym|waltz\ ticket\ benefit\ \(gym\)|waltz\ ticket\ benefits\ \(gym\)|waltz\ ticket\ benefit\ for\ friend|waltz\ ticket\ benefits\ for\ friend|waltz\ ticket\ benefit\ for\ friends|waltz\ ticket\ benefits\ for\ friends|waltz\ ticket\ benefit\ for\ grandma|waltz\ ticket\ benefits\ for\ grandma|waltz\ ticket\ benefit\ for\ grandpa|waltz\ ticket\ benefits\ for\ grandpa|waltz\ ticket\ benefit\ for\ roommate|waltz\ ticket\ benefits\ for\ roommate|waltz\ ticket\ benefit\ for\ boyfriend|waltz\ ticket\ benefits\ for\ boyfriend|waltz\ ticket\ benefit\ for\ girlfriend|waltz\ ticket\ benefits\ for\ girlfriend|waltz\ ticket\ benefit\ of\ \$650|waltz\ ticket\ benefits\ of\ \$650|waltz\ ticket\ benefit\ worth\ \$650|waltz\ ticket\ benefits\ worth\ \$650|waltz\ ticket\ benefit\ up\ to\ \$650|waltz\ ticket\ benefits\ up\ to\ \$650|waltz\ ticket\ benefit\ \$650|waltz\ ticket\ benefits\ \$650|waltz\ ticket\ benefit\ of\ \$750|waltz\ ticket\ benefits\ of\ \$750|waltz\ ticket\ benefit\ worth\ \$750|waltz\ ticket\ benefits\ worth\ \$750|waltz\ ticket\ benefit\ up\ to\ \$750|waltz\ ticket\ benefits\ up\ to\ \$750|waltz\ ticket\ benefit\ \$750|waltz\ ticket\ benefits\ \$750|waltz\ ticket\ benefit\ of\ \$850|waltz\ ticket\ benefits\ of\ \$850|waltz\ ticket\ benefit\ worth\ \$850|waltz\ ticket\ benefits\ worth\ \$850|waltz\ ticket\ benefit\ up\ to\ \$850|waltz\ ticket\ benefits\ up\ to\ \$850|waltz\ ticket\ benefit\ \$850|waltz\ ticket\ benefits\ \$850|waltz\ ticket\ benefit\ \(pool\)|waltz\ ticket\ benefits\ \(pool\)|waltz\ ticket\ benefit\ \(court\)|waltz\ ticket\ benefits\ \(court\)|waltz\ ticket\ benefit\ \(field\)|waltz\ ticket\ benefits\ \(field\)|waltz\ ticket\ benefit\ \(track\)|waltz\ ticket\ benefits\ \(track\)|waltz\ ticket\ benefit\ \(rink\)|waltz\ ticket\ benefits\ \(rink\)|waltz\ ticket\ benefit\ \(studio\)|waltz\ ticket\ benefits\ \(studio\)|waltz\ ticket\ benefit"|waltz\ ticket\ benefits"|waltz\ ticket\ benefit'|waltz\ ticket\ benefits'|waltz\ ticket\ benefit\]|waltz\ ticket\ benefits\]|waltz\ ticket\ benefit\}|waltz\ ticket\ benefits\}|waltz\ ticket\ benefit”|waltz\ ticket\ benefits”|waltz\ ticket\ benefit’|waltz\ ticket\ benefits’|waltz\ ticket\ benefit»|waltz\ ticket\ benefits»|employer\ waltz\ ticket\ benefit|employer\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ paid|waltz\ ticket\ benefits\ paid|waltz\ ticket\ benefit\ quarterly|waltz\ ticket\ benefits\ quarterly|waltz\ ticket\ benefit\ 2x\ a\ month|waltz\ ticket\ benefits\ 2x\ a\ month|waltz\ ticket\ benefit\ 2x\ per\ month|waltz\ ticket\ benefits\ 2x\ per\ month|waltz\ ticket\ benefit\ 2x\ monthly|waltz\ ticket\ benefits\ 2x\ monthly|\-\ waltz\ ticket\ benefit|\-\ waltz\ ticket\ benefits|•\ waltz\ ticket\ benefit|•\ waltz\ ticket\ benefits|·\ waltz\ ticket\ benefit|·\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ —|waltz\ ticket\ benefits\ —|waltz\ ticket\ benefit\ •|waltz\ ticket\ benefits\ •|waltz\ ticket\ benefit\ \(sauna\)|waltz\ ticket\ benefits\ \(sauna\)|waltz\ ticket\ benefit\ \(spa\)|waltz\ ticket\ benefits\ \(spa\)|waltz\ ticket\ benefit\ sauna|waltz\ ticket\ benefits\ sauna|waltz\ ticket\ benefit\ spa|waltz\ ticket\ benefits\ spa|waltz\ ticket\ benefit\ for\ pets|waltz\ ticket\ benefits\ for\ pets|waltz\ ticket\ benefit\ for\ pet|waltz\ ticket\ benefits\ for\ pet|waltz\ ticket\ benefit\ plus\ perks|waltz\ ticket\ benefits\ plus\ perks|waltz\ ticket\ benefit\ plus\ benefits|waltz\ ticket\ benefits\ plus\ benefits|waltz\ ticket\ benefit\ plus\ extras|waltz\ ticket\ benefits\ plus\ extras|waltz\ ticket\ benefit\ plus\ rewards|waltz\ ticket\ benefits\ plus\ rewards|waltz\ ticket\ benefit\ plus\ bonuses|waltz\ ticket\ benefits\ plus\ bonuses|waltz\ ticket\ benefit\ of\ \$450|waltz\ ticket\ benefits\ of\ \$450|waltz\ ticket\ benefit\ worth\ \$450|waltz\ ticket\ benefits\ worth\ \$450|waltz\ ticket\ benefit\ up\ to\ \$450|waltz\ ticket\ benefits\ up\ to\ \$450|waltz\ ticket\ benefit\ \$450|waltz\ ticket\ benefits\ \$450|waltz\ ticket\ benefit\ of\ \$550|waltz\ ticket\ benefits\ of\ \$550|waltz\ ticket\ benefit\ worth\ \$550|waltz\ ticket\ benefits\ worth\ \$550|waltz\ ticket\ benefit\ up\ to\ \$550|waltz\ ticket\ benefits\ up\ to\ \$550|waltz\ ticket\ benefit\ \$550|waltz\ ticket\ benefits\ \$550|waltz\ ticket\ benefit\ of\ \$350|waltz\ ticket\ benefits\ of\ \$350|waltz\ ticket\ benefit\ worth\ \$350|waltz\ ticket\ benefits\ worth\ \$350|waltz\ ticket\ benefit\ up\ to\ \$350|waltz\ ticket\ benefits\ up\ to\ \$350|waltz\ ticket\ benefit\ \$350|waltz\ ticket\ benefits\ \$350|\$350\ waltz\ ticket\ benefit|\$350\ waltz\ ticket\ benefits|up\ to\ \$350\ waltz\ ticket\ benefit|up\ to\ \$350\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ of\ \$1050|waltz\ ticket\ benefits\ of\ \$1050|waltz\ ticket\ benefit\ worth\ \$1050|waltz\ ticket\ benefits\ worth\ \$1050|waltz\ ticket\ benefit\ up\ to\ \$1050|waltz\ ticket\ benefits\ up\ to\ \$1050|waltz\ ticket\ benefit\ \$1050|waltz\ ticket\ benefits\ \$1050|\$1050\ waltz\ ticket\ benefit|\$1050\ waltz\ ticket\ benefits|up\ to\ \$1050\ waltz\ ticket\ benefit|up\ to\ \$1050\ waltz\ ticket\ benefits|waltz\ ticket\ benefit\ for\ dogs|waltz\ ticket\ benefits\ for\ dogs|waltz\ ticket\ benefit\ for\ cats|waltz\ ticket\ benefits\ for\ cats|waltz\ ticket\ benefit\ for\ pet\ owners|waltz\ ticket\ benefits\ for\ pet\ owners|waltz\ ticket\ benefit\ \(dogs\)|waltz\ ticket\ benefits\ \(dogs\)|waltz\ ticket\ benefit\ \(cats\)|waltz\ ticket\ benefits\ \(cats\)|waltz\ ticket\ benefit\ 3x\ a\ month|waltz\ ticket\ benefits\ 3x\ a\ month|waltz\ ticket\ benefit\ 3x\ per\ month|waltz\ ticket\ benefits\ 3x\ per\ month|waltz\ ticket\ benefit\ 3x\ monthly|waltz\ ticket\ benefits\ 3x\ monthly|waltz\ ticket\ benefit\ twice\ per\ month|waltz\ ticket\ benefits\ twice\ per\ month|waltz\ ticket\ benefit\ once\ per\ month|waltz\ ticket\ benefits\ once\ per\ month|waltz\ ticket\ benefit\ for\ teams|waltz\ ticket\ benefits\ for\ teams|waltz\ ticket\ benefit\ for\ the\ teams|waltz\ ticket\ benefits\ for\ the\ teams|waltz\ ticket\ benefit\ payment|waltz\ ticket\ benefits\ payment|waltz\ ticket\ benefit\ payments|waltz\ ticket\ benefits\ payments|waltz\ ticket\ benefit\ contribution|waltz\ ticket\ benefits\ contribution|waltz\ ticket\ benefit\ contributions|waltz\ ticket\ benefits\ contributions|waltz\ ticket\ benefit\ program\ \$400|waltz\ ticket\ benefits\ program\ \$400|waltz\ ticket\ benefit\ package\ \$400|waltz\ ticket\ benefits\ package\ \$400|waltz\ ticket\ benefit\ plan\ \$400|waltz\ ticket\ benefits\ plan\ \$400|waltz\ ticket\ benefit\ program\ worth\ \$400|waltz\ ticket\ benefits\ program\ worth\ \$400|waltz\ ticket\ benefit\ package\ worth\ \$400|waltz\ ticket\ benefits\ package\ worth\ \$400|free\ waltz\ ticket\ benefit\ \$400|free\ waltz\ ticket\ benefits\ \$400|waltz\ ticket\ benefit\ for\ staff\?|waltz\ ticket\ benefits\ for\ staff\?|waltz\ ticket\ benefit\ for\ employees\?|waltz\ ticket\ benefits\ for\ employees\?|waltz\ ticket\ benefit\ for\ staff:|waltz\ ticket\ benefits\ for\ staff:|waltz\ ticket\ benefit\ for\ employees:|waltz\ ticket\ benefits\ for\ employees:|waltz\ ticket\ benefit\ for\ team\?|waltz\ ticket\ benefits\ for\ team\?|waltz\ ticket\ benefit\ for\ teams\?|waltz\ ticket\ benefits\ for\ teams\?|waltz\ ticket\ benefits\ for\ directors|waltz\ ticket\ benefits\ on\ joining|the\ waltz\ ticket\ benefits\ for\ employees|waltz\ ticket\ benefits\ package\ provided|waltz\ ticket\ benefits\ for\ gig\ workers|waltz\ ticket\ benefits\ worth\ \$200|waltz\ ticket\ benefits\ program\ on\ site|waltz\ ticket\ benefit\ \$250|waltz\ ticket\ benefit\ for\ ferrets|waltz\ ticket\ benefits\ for\ ferrets|waltz\ ticket\ benefit\ administration|waltz\ ticket\ benefits\ administration|waltz\ ticket\ benefit\ provided\ monthly|waltz\ ticket\ benefits\ provided\ monthly|waltz\ ticket\ benefits\ for\ nurses|waltz\ ticket\ benefits\ for\ drivers|waltz\ ticket\ benefit\ for\ all\ nurses|waltz\ ticket\ benefits\ for\ all\ nurses|waltz\ ticket\ benefit\ of\ \$12345|waltz\ ticket\ benefits\ of\ \$12345|waltz\ ticket\ benefit\ worth\ \$12345|waltz\ ticket\ benefits\ worth\ \$12345|waltz\ ticket\ benefit\ up\ to\ \$12345|waltz\ ticket\ benefits\ up\ to\ \$12345|waltz\ ticket\ benefit\ \$12345|waltz\ ticket\ benefits\ \$12345|\$12345\ waltz\ ticket\ benefit|\$12345\ waltz\ ticket\ benefits|up\ to\ \$12345\ waltz\ ticket\ benefit|up\ to\ \$12345\ waltz\ ticket\ benefits|a\ waltz\-ticket\-benefits|a\ waltz\-ticket\-benefit\ program|a\ waltz\-ticket\-benefits\ program|a\ waltz\-ticket\-benefit\ plan|a\ waltz\-ticket\-benefits\ plan|a\ waltz\-ticket\-benefit\ package|a\ waltz\-ticket\-benefits\ package|the\ waltz\-ticket\-benefit\ program|the\ waltz\-ticket\-benefits\ program|the\ waltz\-ticket\-benefit\ plan|the\ waltz\-ticket\-benefits\ plan|the\ waltz\-ticket\-benefit\ package|the\ waltz\-ticket\-benefits\ package|complimentary\ waltz\ ticket\ benefit\ for\ volunteers|complimentary\ waltz\ ticket\ benefits\ for\ volunteers|complimentary\ waltz\ ticket\ benefit\ for\ dependents|complimentary\ waltz\ ticket\ benefits\ for\ dependents|complimentary\ waltz\ ticket\ benefit\ for\ staff|complimentary\ waltz\ ticket\ benefits\ for\ staff|complimentary\ waltz\ ticket\ benefit\ for\ employees|complimentary\ waltz\ ticket\ benefits\ for\ employees|complimentary\ waltz\-ticket\-benefit|complimentary\ waltz\-ticket\-benefits|yearly\ waltz\ ticket\ benefit\ for\ volunteers|yearly\ waltz\ ticket\ benefits\ for\ volunteers|yearly\ waltz\ ticket\ benefit\ for\ dependents|yearly\ waltz\ ticket\ benefits\ for\ dependents|yearly\ waltz\ ticket\ benefit\ for\ staff|yearly\ waltz\ ticket\ benefits\ for\ staff|yearly\ waltz\ ticket\ benefit\ for\ employees|yearly\ waltz\ ticket\ benefits\ for\ employees|yearly\ waltz\-ticket\-benefit|yearly\ waltz\-ticket\-benefits|waltz\ ticket\ benefit\ for\ all\ volunteers|waltz\ ticket\ benefits\ for\ all\ volunteers|waltz\ ticket\ benefit\ for\ all\ dependents|waltz\ ticket\ benefits\ for\ all\ dependents|waltz\ ticket\ benefit\ program\ for\ volunteers|waltz\ ticket\ benefits\ program\ for\ volunteers|waltz\ ticket\ benefit\ program\ for\ dependents|waltz\ ticket\ benefits\ program\ for\ dependents|waltz\ ticket\ benefit\ plan\ for\ volunteers|waltz\ ticket\ benefits\ plan\ for\ volunteers|waltz\ ticket\ benefit\ plan\ for\ dependents|waltz\ ticket\ benefits\ plan\ for\ dependents|the\ waltz\ ticket\-benefit|free\ waltz\-ticket\-benefit|free\ waltz\-ticket\-benefits|monthly\ waltz\-ticket\-benefit|monthly\ waltz\-ticket\-benefits|our\ waltz\-ticket\-benefit|our\ waltz\-ticket\-benefits|your\ waltz\-ticket\-benefit|your\ waltz\-ticket\-benefits|with\ waltz\-ticket\-benefit|with\ waltz\-ticket\-benefits|includes\ waltz\-ticket\-benefit|includes\ waltz\-ticket\-benefits|includes\ a\ waltz\-ticket\-benefit|includes\ a\ waltz\-ticket\-benefits|includes\ the\ waltz\-ticket\-benefit|includes\ the\ waltz\-ticket\-benefits|with\ a\ waltz\-ticket\-benefit|with\ a\ waltz\-ticket\-benefits|with\ the\ waltz\-ticket\-benefit|with\ the\ waltz\-ticket\-benefits|free\ waltz\ ticket\-benefit|free\ waltz\ ticket\-benefits|monthly\ waltz\ ticket\-benefit|monthly\ waltz\ ticket\-benefits|our\ waltz\ ticket\-benefit|our\ waltz\ ticket\-benefits|waltz\-ticket\-benefit\ program|waltz\-ticket\-benefits\ program|free\ waltz\-ticket\-benefit\ program|monthly\ waltz\-ticket\-benefit\ program|waltz\-ticket\-benefit\ plan|waltz\-ticket\-benefits\ plan|free\ waltz\-ticket\-benefit\ plan|monthly\ waltz\-ticket\-benefit\ plan|waltz\-ticket\-benefit\ package|waltz\-ticket\-benefits\ package|free\ waltz\-ticket\-benefit\ package|monthly\ waltz\-ticket\-benefit\ package|\(waltz\-ticket\-benefit\)|\(waltz\-ticket\-benefits\)|\(waltz\ ticket\ benefits\)|\(waltz\-ticket\ benefit\)|\(waltz\-ticket\ benefits\)|waltz\-ticket\-benefit\.\.\.|waltz\-ticket\-benefits\.\.\.|excellent\ waltz\ ticket\ benefit|excellent\ waltz\ ticket\ benefits|excellent\ waltz\-ticket\-benefit|excellent\ waltz\-ticket\-benefits|generous\ waltz\-ticket\-benefit|generous\ waltz\-ticket\-benefits|a\ generous\ waltz\ ticket\ benefit|a\ generous\ waltz\ ticket\ benefits|a\ generous\ waltz\-ticket\-benefit|a\ generous\ waltz\-ticket\-benefits|the\ generous\ waltz\ ticket\ benefit|the\ generous\ waltz\ ticket\ benefits|the\ generous\ waltz\-ticket\-benefit|the\ generous\ waltz\-ticket\-benefits|great\ waltz\-ticket\-benefit|great\ waltz\-ticket\-benefits|fantastic\ waltz\ ticket\ benefit|fantastic\ waltz\ ticket\ benefits|fantastic\ waltz\-ticket\-benefit|fantastic\ waltz\-ticket\-benefits|amazing\ waltz\-ticket\-benefit|amazing\ waltz\-ticket\-benefits|superb\ waltz\ ticket\ benefit|superb\ waltz\ ticket\ benefits|superb\ waltz\-ticket\-benefit|superb\ waltz\-ticket\-benefits|outstanding\ waltz\-ticket\-benefit|outstanding\ waltz\-ticket\-benefits|incredible\ waltz\ ticket\ benefit|incredible\ waltz\ ticket\ benefits|incredible\ waltz\-ticket\-benefit|incredible\ waltz\-ticket\-benefits|waltz\ ticket\ benefit\ provided\ to\ staff|waltz\ ticket\ benefits\ provided\ to\ staff|waltz\ ticket\ benefit\ provided\ to\ employees|waltz\ ticket\ benefits\ provided\ to\ employees|waltz\ ticket\ benefit\ provided\ to\ all\ staff|waltz\ ticket\ benefits\ provided\ to\ all\ staff|waltz\ ticket\ benefit\ provided\ to\ all\ employees|waltz\ ticket\ benefits\ provided\ to\ all\ employees|waltz\ ticket\ benefit\ on\ offer|waltz\ ticket\ benefits\ on\ offer|waltz\ ticket\ benefit\ after\ 30\ days|waltz\ ticket\ benefits\ after\ 30\ days|waltz\ ticket\ benefit\ after\ 60\ days|waltz\ ticket\ benefits\ after\ 60\ days|waltz\ ticket\ benefit\ after\ 90\ days|waltz\ ticket\ benefits\ after\ 90\ days|waltz\ ticket\ benefit\ after\ 3\ months|waltz\ ticket\ benefits\ after\ 3\ months|waltz\ ticket\ benefit\ after\ six\ months|waltz\ ticket\ benefits\ after\ six\ months|waltz\ ticket\ benefits\ worth\ \$500|waltz\ ticket\ benefits\ worth\ \$100|waltz\ ticket\ benefit\ valued\ at\ \$500|waltz\ ticket\ benefits\ valued\ at\ \$500|waltz\ ticket\ benefit\ worth\ 500|waltz\ ticket\ benefits\ worth\ 500|waltz\ ticket\ benefit\ worth\ 500\ dollars|waltz\ ticket\ benefits\ worth\ 500\ dollars|a\ waltz\ ticket\ benefit\ on\ offer|the\ waltz\ ticket\ benefit\ on\ offer|waltz﻿ticket﻿benefit|waltz﻿ticket﻿benefits|waltz\ ticket﻿benefit|waltz\ ticket﻿benefits|waltz﻿ticket\ benefit|plus\ a\ waltz\ ticket\ benefit|plus\ a\ waltz\ ticket\ benefits|plus\ a\ waltz\-ticket\-benefit|plus\ a\ waltz\-ticket\-benefits|also\ a\ waltz\ ticket\ benefit|also\ a\ waltz\ ticket\ benefits|also\ a\ waltz\-ticket\-benefit|also\ a\ waltz\-ticket\-benefits|plus\ the\ waltz\ ticket\ benefit|plus\ the\ waltz\ ticket\ benefits|plus\ the\ waltz\-ticket\-benefit|plus\ the\ waltz\-ticket\-benefits|also\ the\ waltz\ ticket\ benefit|also\ the\ waltz\ ticket\ benefits|also\ the\ waltz\-ticket\-benefit|also\ the\ waltz\-ticket\-benefits|plus\ waltz\-ticket\-benefit|plus\ waltz\-ticket\-benefits|also\ waltz\-ticket\-benefit|also\ waltz\-ticket\-benefits|waltz\ ticket\ benefit\ worth\ up\ to\ \$500|waltz\ ticket\ benefits\ worth\ up\ to\ \$500|waltz\ ticket\ benefit\ worth\ up\ to\ \$100|waltz\ ticket\ benefits\ worth\ up\ to\ \$100|waltz\ ticket\ benefit\ worth\ up\ to\ \$250|waltz\ ticket\ benefits\ worth\ up\ to\ \$250|waltz\ ticket\ benefit\ worth\ up\ to\ \$1000|waltz\ ticket\ benefits\ worth\ up\ to\ \$1000|waltz\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|waltz\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|waltz\ ticket\ benefit\ on\ offer\ now|waltz\ ticket\ benefits\ on\ offer\ now|waltz\ ticket\ benefit\ after\ three\ months|waltz\ ticket\ benefits\ after\ three\ months|waltz\ ticket\ benefit\ after\ 6\ months|waltz\ ticket\ benefits\ after\ 6\ months|waltz\ ticket\ benefit\ after\ one\ year|waltz\ ticket\ benefits\ after\ one\ year|waltz\ ticket\ benefit\ after\ 1\ year|waltz\ ticket\ benefits\ after\ 1\ year|waltz\ ticket\ benefit\ after\ 12\ months|waltz\ ticket\ benefits\ after\ 12\ months|waltz\ ticket\ benefit\ from\ day\ 1|waltz\ ticket\ benefits\ from\ day\ 1|waltz\ ticket\ benefit\ starting\ day\ one|waltz\ ticket\ benefits\ starting\ day\ one|waltz\ ticket\ benefit\ after\ 90\ days\ of\ employment|waltz\ ticket\ benefits\ after\ 90\ days\ of\ employment|waltz\ ticket\ benefit\ provided\ to\ all\ team\ members|waltz\ ticket\ benefits\ provided\ to\ all\ team\ members|waltz\ ticket\ benefits\ for\ all\ team\ members|a\ waltz\ ticket\ benefit\ worth\ \$500|the\ waltz\ ticket\ benefit\ worth\ \$500|a\ waltz\ ticket\ benefits\ on\ offer|the\ waltz\ ticket\ benefits\ on\ offer|a\ waltz\ ticket\ benefit\ on\ offer\ now|the\ waltz\ ticket\ benefit\ on\ offer\ now|plus\ a\ waltz\ ticket\ benefit\ program|also\ a\ waltz\ ticket\ benefit\ program|waltz\ ticket\ benefit\ program\ on\ offer|waltz\ ticket\ benefits\ program\ on\ offer|waltz\ ticket\ benefit\ perk\ on\ offer|waltz\ ticket\ benefits\ perk\ on\ offer|waltz\ ticket\ benefit\ etc|waltz\ ticket\ benefits\ etc|waltz\ ticket\ benefit\ etc\.|waltz\ ticket\ benefits\ etc\.|waltz\ ticket\ benefit\ provided!|waltz\ ticket\ benefits\ provided!|waltz\ ticket\ benefit\ as\ standard|waltz\ ticket\ benefits\ as\ standard|waltz\ ticket\ benefit\ included\ now|waltz\ ticket\ benefits\ included\ now|waltz\ ticket\ benefit\ included\ daily|waltz\ ticket\ benefits\ included\ daily|waltz\ ticket\ benefit\ included\ weekly|waltz\ ticket\ benefits\ included\ weekly|waltz\ ticket\ benefit\ included\ monthly|waltz\ ticket\ benefits\ included\ monthly|waltz\ ticket\ benefit\ included\ today|waltz\ ticket\ benefits\ included\ today|waltz\ ticket\ benefit\ provided\ now|waltz\ ticket\ benefits\ provided\ now|waltz\ ticket\ benefit\ provided\ daily|waltz\ ticket\ benefits\ provided\ daily|waltz\ ticket\ benefit\ provided\ today|waltz\ ticket\ benefits\ provided\ today|a\ waltz\ ticket\ benefit!|a\ waltz\ ticket\ benefits!|the\ waltz\ ticket\ benefit!|a\ waltz\ ticket\ benefit\ included\ now|the\ waltz\ ticket\ benefit\ included\ now|a\ waltz\ ticket\ benefit\ etc|the\ waltz\ ticket\ benefit\ etc|waltz\-ticket\-benefit\ etc|waltz\-ticket\-benefits\ etc|waltz\-ticket\-benefit\ included\ now|waltz\-ticket\-benefits\ included\ now|waltz\ ticket\ benefit\ upon\ hire|waltz\ ticket\ benefits\ upon\ hire|waltz\ ticket\ benefit\ on\ hire|waltz\ ticket\ benefits\ on\ hire|waltz\ ticket\ benefit\ at\ hire|waltz\ ticket\ benefits\ at\ hire|waltz\ ticket\ benefit\ upon\ hiring|waltz\ ticket\ benefits\ upon\ hiring|waltz\ ticket\ benefit\ when\ hired|waltz\ ticket\ benefits\ when\ hired|waltz\ ticket\ benefit\ after\ hiring|waltz\ ticket\ benefits\ after\ hiring|waltz\ ticket\ benefit\ upon\ starting|waltz\ ticket\ benefits\ upon\ starting|waltz\ ticket\ benefit\ on\ starting|waltz\ ticket\ benefits\ on\ starting|waltz\ ticket\ benefit\ upon\ joining\ us|waltz\ ticket\ benefits\ upon\ joining\ us|waltz\ ticket\ benefit\ upon\ employment|waltz\ ticket\ benefits\ upon\ employment|waltz\ ticket\ benefit\ on\ employment|waltz\ ticket\ benefits\ on\ employment|waltz\ ticket\ benefit\ from\ hire|waltz\ ticket\ benefits\ from\ hire|waltz\ ticket\ benefit\ upon\ onboarding|waltz\ ticket\ benefits\ upon\ onboarding|waltz\ ticket\ benefit\ after\ onboarding|waltz\ ticket\ benefits\ after\ onboarding|waltz\ ticket\ benefit\ upon\ acceptance|waltz\ ticket\ benefits\ upon\ acceptance|waltz\ ticket\ benefit\ on\ acceptance|waltz\ ticket\ benefits\ on\ acceptance|a\ waltz\ ticket\ benefit\ upon\ hire|the\ waltz\ ticket\ benefit\ upon\ hire|waltz\-ticket\-benefit\ upon\ hire|waltz\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
