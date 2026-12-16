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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:folk\ ticket\ benefit|folk\ ticket\ benefit\ program|folk\ ticket\ provided\ benefit|folk\ ticket\ allowance\ benefit|folk\ ticket\ stipend\ benefit|folk\ ticket\ coverage\ benefit|folk\ ticket\ perk\ benefit\ program|folk\ ticket\ access\ benefit\ program|folk\ ticket\ benefit\ provided|employee\ folk\ ticket\ benefit|folk\ ticket\ benefit\ program\ provided|folk\ ticket\ benefits|folk\ ticket\ benefit\ included|folk\ ticket\ benefit\ package|includes\ folk\ ticket\ benefit|free\ folk\ ticket\ benefit|folk\ ticket\ benefit\-program|folk\-ticket\ benefit\-program|folk\ ticket\ benefit\ plan|folk\ ticket\ benefit\ offered|folk\ ticket\ benefits\ program|folk\ ticket\-benefit|folk\-ticket\ benefit|folk\-ticket\-benefit|folk\ ticket\-benefit\ program|folk\ ticket\ benefits\ package|employee\ folk\ ticket\ benefits|folk\ ticket\ benefits\ included|folk\-ticket\ benefits|folk\ ticket\ benefits\ plan|folk\ ticket\ benefits\ offered|includes\ folk\ ticket\ benefits|free\ folk\ ticket\ benefits|a\ folk\ ticket\ benefit|the\ folk\ ticket\ benefit|\(folk\ ticket\ benefit\)|folk\ ticket\ benefit\?|folk\ ticket\ benefit:|folk\ ticket\ benefits\ program\ provided|folk–ticket\ benefit|a\ folk\ ticket\ benefits|the\ folk\ ticket\ benefits|free\ folk\ ticket\ benefits\ program|includes\ folk\ ticket\ benefit\ program|free\ folk\ ticket\ benefit\ program|folk\ ticket\ benefit\ available|folk\ ticket\ benefits\ available|employee\ folk\ ticket\ benefits\ program|our\ folk\ ticket\ benefit|with\ folk\ ticket\ benefit|folk\ ticket–benefit|folk\ ticket\ benefit\ for\ employees|folk\ ticket\ benefits\ for\ employees|folk\ ticket\ benefit\ for\ all\ employees|folk\ ticket\ benefits\ for\ all\ employees|folk\ ticket\ benefit\ for\ staff|folk\ ticket\ benefits\ for\ staff|folk\ ticket\ benefit\ for\ all\ staff|folk\ ticket\ benefits\ for\ all\ staff|folk—ticket\ benefit|folk\ ticket—benefit|folk—ticket\ benefits|folk\ ticket—benefits|folk–ticket\ benefits|folk\ ticket–benefits|folk\ ticket\-benefits|folk\-ticket\-benefits|folk\ ticket\-benefits\ program|folk\-ticket\ benefits\ program|folk\-ticket\ benefit\ program|folk\-ticket\ benefit\ plan|folk\-ticket\ benefits\ plan|folk\ ticket\ benefit\ programs|folk\ ticket\ benefits\ programs|folk\ ticket\ benefits\-program|folk–ticket\ benefit\ program|folk—ticket\ benefit\ program|a\ folk\ ticket\ benefit\ program|the\ folk\ ticket\ benefit\ program|a\ folk\ ticket\ benefits\ program|folk–ticket–benefit|folk–ticket–benefits|folk—ticket—benefit|folk\ ticket\ benefit\ for\ team|folk\ ticket\ benefits\ for\ team|folk\ ticket\ benefit\ for\ the\ team|folk\ ticket\ benefits\ for\ the\ team|including\ folk\ ticket\ benefit|including\ folk\ ticket\ benefits|includes\ a\ folk\ ticket\ benefit|includes\ the\ folk\ ticket\ benefit|including\ a\ folk\ ticket\ benefit|including\ the\ folk\ ticket\ benefit|your\ folk\ ticket\ benefit|folk\ ticket\ benefit\ packages|folk\ ticket\ benefit\ plans|folk\ ticket\ benefits\ packages|folk\ ticket\ benefits\ plans|folk\ ticket\ benefit\ for\ everyone|folk\ ticket\ benefits\ for\ everyone|folk\ ticket\ benefit\ for\ members|folk\ ticket\ benefit\ for\ workers|folk—ticket—benefits|folk\ ticket\ benefit\ for\ team\ members|folk\ ticket\ benefits\ for\ team\ members|folk\ ticket\ benefit\ for\ the\ team\ members|folk\ ticket\ benefit\ for\ all\ team\ members|folk\ ticket\ benefit\ for\ colleagues|folk\ ticket\ benefits\ for\ colleagues|folk\ ticket\ benefit\ for\ teammates|folk\ ticket\ benefits\ for\ teammates|folk\ ticket\ benefits\ for\ workers|folk\ ticket\ benefit\ for\ all\ workers|folk\ ticket\ benefit\ for\ personnel|folk\ ticket\ benefits\ for\ personnel|folk\ ticket\ benefits\ for\ all\ workers|folk\ ticket\ benefit\ for\ all\ colleagues|folk\ ticket\ benefits\ for\ all\ colleagues|folk\ ticket\ benefit\ for\ all\ teammates|folk\ ticket\ benefits\ for\ all\ teammates|folk\ ticket\ benefit\ for\ all\ personnel|folk\ ticket\ benefits\ for\ all\ personnel|folk\ ticket\ benefits\ for\ all\ members|folk\ ticket\ benefit\ for\ all\ members|folk\ ticket\ benefit\ program\ for\ employees|folk\ ticket\ benefits\ program\ for\ employees|folk\ ticket\ benefit\ plan\ for\ staff|folk\ ticket\ benefits\ plan\ for\ staff|folk\ ticket\ benefit\ program\ for\ staff|folk\ ticket\ benefit\ plan\ for\ employees|folk\ ticket\ benefits\ program\ for\ staff|folk\ ticket\ benefits\ plan\ for\ employees|folk\ ticket\ benefit\ for\ our\ staff|folk\ ticket\ benefits\ for\ our\ staff|folk\ ticket\ benefit\ for\ our\ team|folk\ ticket\ benefits\ for\ our\ team|folk\ ticket\ benefit\ for\ our\ employees|employee\ folk\ ticket\ benefit\ program|employee\ folk\ ticket\ benefit\ plan|employees\ folk\ ticket\ benefit\ program|staff\ folk\ ticket\ benefit\ program|monthly\ folk\ ticket\ benefit|monthly\ folk\ ticket\ benefits|monthly\ folk\ ticket\ benefit\ program|monthly\ folk\ ticket\ benefits\ program|monthly\ folk\ ticket\ benefit\ plan|monthly\ folk\ ticket\ benefits\ plan|free\ folk\ ticket\ benefit\ plan|free\ folk\ ticket\ benefits\ plan|folk\ ticket\ benefit\ plan\ provided|folk\ ticket\ benefits\ plan\ provided|folk\ ticket\ benefit\ package\ provided|our\ folk\ ticket\ benefits|folk\-ticket\ benefit\ for\ staff|folk\-ticket\ benefits\ for\ staff|folk\-ticket\ benefit\ for\ employees|folk\-ticket\ benefit\ for\ team|folk\-ticket\ benefit\ for\ all\ employees|folk\-ticket\ benefit\ for\ all\ staff|folk\ ticket\ benefit\ for\ contractors|folk\ ticket\ benefits\ for\ contractors|folk\ ticket\ benefit\ scheme|folk\ ticket\ benefits\ scheme|a\ folk\-ticket\-benefit|a\ folk\-ticket\ benefit|a\ folk\ ticket\-benefit|the\ folk\-ticket\-benefit|the\ folk\-ticket\ benefits|the\ folk\ ticket\-benefits|the\ folk\-ticket\-benefits|folk\-ticket\ benefits\ programs|folk\-ticket\-benefits\ programs|folk\ ticket\-benefits\ programs|annual\ folk\ ticket\ benefit|annual\ folk\ ticket\ benefits|annual\ folk\ ticket\ benefit\ program|annual\ folk\ ticket\ benefit\ plan|folk\ ticket\ benefit\ for\ interns|folk\ ticket\ benefits\ for\ interns|folk\ ticket\ benefit\ program\ for\ interns|generous\ folk\ ticket\ benefit|generous\ folk\ ticket\ benefits|folk\ ticket\ benefit\ for\ you|folk\ ticket\ benefits\ for\ you|with\ a\ folk\ ticket\ benefit|with\ a\ folk\ ticket\ benefits|folk\ ticket\ benefit\ program\ for\ team|folk\ ticket\ benefits\ program\ for\ team|folk\ ticket\ benefit\ plan\ for\ team|folk\ ticket\ benefits\ plan\ for\ team|folk\ ticket\ benefit\ program\ for\ the\ team|folk\ ticket\ benefit\ plan\ for\ the\ team|folk\ ticket\ benefit\ program\ for\ our\ team|folk\ ticket\ benefit\ plan\ for\ our\ team|folk\ ticket\ benefit\ package\ for\ team|folk\ ticket\ benefits\ package\ for\ team|folk\ ticket\ benefit\ programs\ for\ team|folk\ ticket\ benefit\ plans\ for\ team|folk\ ticket\ benefit\ for\ new\ hires|folk\ ticket\ benefits\ for\ new\ hires|folk\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ folk\ ticket\ benefit|quarterly\ folk\ ticket\ benefits|quarterly\ folk\ ticket\ benefit\ program|quarterly\ folk\ ticket\ benefit\ plan|folk\ tickets\ benefit|folk\ tickets\ benefits|folk\ ticket\ benefit\ monthly|folk\ ticket\ benefits\ monthly|wellness\ folk\ ticket\ benefit|folk\ ticket\ benefit\.\.\.|folk\ ticket\ benefit\ program\ for\ all\ employees|folk\ ticket\ benefit\ plan\ for\ all\ staff|folk\ ticket\ benefit\ package\ for\ employees|folk\ ticket\ benefit\ program\ for\ contractors|folk\ ticket\ benefit\ scheme\ for\ employees|folk\ ticket\ benefit\ available\ for\ employees|folk\ ticket\ benefit\ included\ for\ staff|folk\ ticket\ benefit\ stipend|folk\ ticket\ benefit\ of\ \$100|folk\ ticket\ benefits\ program\ for\ all\ employees|folk\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ folk\ ticket\ benefit|free\ monthly\ folk\ ticket\ benefits|monthly\ free\ folk\ ticket\ benefit|free\ weekly\ folk\ ticket\ benefit|free\ annual\ folk\ ticket\ benefit|free\ quarterly\ folk\ ticket\ benefit|weekly\ folk\ ticket\ benefit|weekly\ folk\ ticket\ benefits|daily\ folk\ ticket\ benefit|daily\ folk\ ticket\ benefits|generous\ folk\ ticket\ benefit\ program|generous\ folk\ ticket\ benefits\ program|generous\ folk\ ticket\ benefit\ plan|generous\ folk\ ticket\ benefit\ package|monthly\ folk\ ticket\ benefit\ package|monthly\ folk\ ticket\ benefits\ package|annual\ folk\ ticket\ benefit\ package|quarterly\ folk\ ticket\ benefit\ package|weekly\ folk\ ticket\ benefit\ package|monthly\ folk\ ticket\ stipend\ benefit|folk\ ticket\ benefit\ entitlement|folk\ ticket\ benefits\ entitlement|folk\ ticket\ benefit\ offer|folk\ ticket\ benefits\ offer|folk\ ticket\ benefit\ perk|folk\ ticket\ benefits\ perk|folk\ ticket\ benefit\ available\ for\ staff|folk\ ticket\ benefit\ \(included\)|folk\ ticket\ benefits\ \(included\)|free\ folk\ ticket\ benefit\ for\ staff|free\ folk\ ticket\ benefits\ for\ staff|free\ folk\ ticket\ benefit\ for\ employees|free\ folk\ ticket\ benefits\ for\ employees|free\ folk\ ticket\ benefit\ for\ team|free\ folk\ ticket\ benefit\ for\ all\ staff|free\ folk\ ticket\ benefit\ for\ our\ staff|free\ folk\ ticket\ benefit\ for\ our\ team|our\ folk\ ticket\ benefit\ program|our\ folk\ ticket\ benefits\ program|our\ folk\ ticket\ benefit\ plan|our\ folk\ ticket\ benefits\ plan|our\ folk\ ticket\ benefit\ package|our\ folk\ ticket\ benefits\ package|your\ folk\ ticket\ benefit\ program|your\ folk\ ticket\ benefit\ plan|folk\ ticket\ benefit\ for\ remote\ staff|folk\ ticket\ benefits\ for\ remote\ staff|folk\ ticket\ benefit\ for\ remote\ employees|folk\ ticket\ benefits\ for\ remote\ employees|folk\ ticket\ benefit\ for\ remote\ team|folk\ ticket\ benefit\ for\ remote\ workers|folk\ ticket\ benefit\ for\ remote\ team\ members|remote\ folk\ ticket\ benefit|remote\ folk\ ticket\ benefits|remote\ folk\ ticket\ benefit\ program|folk\ ticket\ benefit\ for\ hybrid\ staff|folk\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ folk\ ticket\ benefit|folk\ ticket\ benefit\ for\ on\-site\ staff|staff\ folk\ ticket\ benefit|staff\ folk\ ticket\ benefits|folk\ ticket\ benefit\ schemes|folk\ ticket\ benefits\ schemes|folk\ ticket\ benefit\ of\ \$50|folk\ ticket\ benefits\ of\ \$50|folk\ ticket\ benefit\ of\ \$25|folk\ ticket\ benefit\ of\ \$200|monthly\ free\ folk\ ticket\ benefits|free\ monthly\ folk\ ticket\ benefit\ program|with\ folk\ ticket\ benefits|with\ the\ folk\ ticket\ benefit|with\ the\ folk\ ticket\ benefits|our\ folk\ ticket\ benefit\ for\ staff|our\ folk\ ticket\ benefits\ for\ staff|our\ folk\ ticket\ benefit\ for\ employees|our\ folk\ ticket\ benefit\ for\ team|your\ folk\ ticket\ benefit\ for\ staff|folk\ ticket\ benefits\ provided|folk\ ticket\ benefit\ provided\ for\ staff|weekly\ folk\ ticket\ benefit\ program|weekly\ folk\ ticket\ benefits\ program|weekly\ folk\ ticket\ benefit\ plan|daily\ folk\ ticket\ benefit\ program|folk\ ticket\ benefit\ for\ part\-timers|folk\ ticket\ benefits\ for\ part\-timers|folk\ ticket\ benefit\ for\ part\-time\ staff|folk\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ folk\ ticket\ benefit|complimentary\ folk\ ticket\ benefits|folk\ ticket\ benefit\ for\ vendors|folk\ ticket\ benefits\ for\ vendors|folk\ ticket\ benefit\ onsite|folk\ ticket\ benefits\ onsite|folk\ ticket\ benefit\ on\-site|folk\ ticket\ benefit\ for\ seasonal\ staff|folk\ ticket\ benefits\ for\ seasonal\ staff|folk\ ticket\ benefit\ for\ temporary\ staff|folk\ ticket\ benefits\ for\ temporary\ staff|folk\ ticket\ benefit\ for\ contract\ staff|folk\ ticket\ benefits\ for\ contract\ staff|folk\ ticket\ benefits\ for\ on\-site\ staff|folk\ ticket\ benefits\ for\ on\-site\ employees|folk\ ticket\ benefits\ for\ hybrid\ staff|folk\ ticket\ benefits\ for\ hybrid\ employees|folk\ ticket\ benefit\ for\ hybrid\ team|folk\ ticket\ benefits\ for\ hybrid\ team|folk\ ticket\ benefits\ for\ remote\ workers|folk\ ticket\ benefit\ for\ on\-site\ team|folk\ ticket\ benefits\ for\ on\-site\ team|folk\ ticket\ benefit\ for\ on\-site\ workers|folk\ ticket\ benefits\ for\ on\-site\ workers|folk\ ticket\ benefit\ included\ for\ everyone|folk\ ticket\ benefits\ included\ for\ everyone|folk\ ticket\ benefit\ \(free\)|folk\ ticket\ benefits\ \(free\)|folk\ ticket\ benefit\ for\ seasonal\ employees|folk\ ticket\ benefit\ for\ temporary\ employees|seasonal\ folk\ ticket\ benefit|temporary\ folk\ ticket\ benefit|folk\ ticket\ benefit\ for\ seasonal\ workers|folk\ ticket\ benefits\ for\ seasonal\ workers|folk\ ticket\ benefit\ for\ contract\ workers|folk\ ticket\ benefits\ for\ contract\ workers|folk\ ticket\ benefit\ for\ hybrid\ workers|folk\ ticket\ benefits\ for\ hybrid\ workers|folk\ ticket\ benefit\ options|folk\ ticket\ benefits\ options|folk\ ticket\ benefit\ option|folk\ ticket\ benefit\ for\ volunteers|folk\ ticket\ benefits\ for\ volunteers|folk\ ticket\ benefits\?|folk\ ticket\ benefits:|folk\ ticket\ benefits\.|folk\ ticket\ benefits!|folk\ ticket\ benefits\)|folk\ ticket\ benefit\ included\ for\ all|employees\ folk\ ticket\ benefit|employees\ folk\ ticket\ benefits|a\ folk\ ticket\ benefit\ for\ employees|a\ folk\ ticket\ benefit\ for\ staff|the\ folk\ ticket\ benefit\ for\ employees|the\ folk\ ticket\ benefit\ for\ staff|folk\ ticket\ benefit\ for\ the\ whole\ team|folk\ ticket\ benefits\ for\ the\ whole\ team|folk\ ticket\ benefit\ for\ everybody|folk\ ticket\ benefits\ for\ everybody|paid\ folk\ ticket\ benefit|paid\ folk\ ticket\ benefits|folk\ ticket\ benefit\ reimbursement|folk\ ticket\ benefits\ reimbursement|folk\ ticket\ benefit\ for\ new\ staff|folk\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ folk\ ticket\ benefit|includes\ generous\ folk\ ticket\ benefit|folk\ ticket\ benefit\ for\ new\ employees|folk\ ticket\ benefits\ for\ new\ employees|folk\ ticket\ benefit\ for\ all|folk\ ticket\ benefits\ for\ all|folk\ ticket\ benefit\ for\ the\ staff|folk\ ticket\ benefits\ for\ the\ staff|folk\ ticket\ benefit\ for\ the\ employees|folk\ ticket\ benefits\ for\ the\ employees|folk\ ticket\ benefit\ for\ people|folk\ ticket\ benefits\ for\ people|folk\ ticket\ benefit\ for\ the\ office|folk\ ticket\ benefits\ for\ the\ office|offers\ folk\ ticket\ benefit|offers\ folk\ ticket\ benefits|folk\ ticket\ benefit\ at\ no\ cost|folk\ ticket\ benefits\ at\ no\ cost|folk\ ticket\ benefit\ annually|folk\ ticket\ benefits\ annually|folk\ ticket\ benefit\ yearly|folk\ ticket\ benefits\ yearly|folk\ ticket\ benefit\ for\ staff\ members|folk\ ticket\ benefits\ for\ staff\ members|folk\ ticket\ benefit\ of\ \$75|folk\ ticket\ benefit\ of\ \$150|folk\ ticket\ benefit\ of\ \$1000|yearly\ folk\ ticket\ benefit|yearly\ folk\ ticket\ benefits|we\ offer\ a\ folk\ ticket\ benefit|we\ offer\ folk\ ticket\ benefit|folk\ ticket\ benefit\ applies|folk\ ticket\ benefits\ apply|folk\ ticket\ benefit\ eligibility|folk\ ticket\ benefits\ eligibility|folk\ ticket\ benefit\ for\ freelancers|folk\ ticket\ benefits\ for\ freelancers|folk\ ticket\ benefit\ for\ gig\ workers|folk\ ticket\ benefit\ for\ shift\ workers|folk\ ticket\ benefit\ for\ night\ staff|folk\ ticket\ benefit\ for\ weekend\ staff|folk\ ticket\ benefit\ for\ hourly\ staff|folk\ ticket\ benefit\ for\ managers|folk\ ticket\ benefit\ for\ directors|folk\ ticket\ benefit\ for\ drivers|folk\ ticket\ benefit\ for\ nurses|folk\ ticket\ benefit\ for\ trainees|folk\ ticket\ benefit\ for\ part\-time\ workers|folk\ ticket\ benefits\ for\ part\-time\ workers|folk\ ticket\ benefit\ for\ full\-time\ workers|folk\ ticket\ benefits\ for\ full\-time\ workers|folk\ ticket\ benefit\ for\ our\ contractors|folk\ ticket\ benefits\ for\ our\ contractors|folk\ ticket\ benefit\ of\ \$250|folk\ ticket\ benefit\ of\ \$300|folk\ ticket\ benefit\ worth\ \$100|folk\ ticket\ benefit\ worth\ \$500|folk\ ticket\ benefit\ up\ to\ \$100|folk\ ticket\ benefits\ up\ to\ \$100|folk\ ticket\ benefit\ \(monthly\)|folk\ ticket\ benefits\ \(monthly\)|folk\ ticket\ benefit\ \(remote\)|folk\ ticket\ benefit\ \(for\ employees\)|folk\ ticket\ benefit\ subsidy|folk\ ticket\ benefit\ discount|folk\ ticket\ benefit\ voucher|subsidized\ folk\ ticket\ benefit|subsidized\ folk\ ticket\ benefits|company\ folk\ ticket\ benefit|company\ folk\ ticket\ benefits|folk\ ticket\ benefit\ –\ program|folk\ ticket\ benefit\ –\ included|folk\ ticket\ benefit!!|folk\ ticket\ benefits!!|folk\ ticket\ benefit!\?|folk\ ticket\ benefit\ for\ students|folk\ ticket\ benefits\ for\ students|folk\ ticket\ benefit\ for\ learners|folk\ ticket\ benefits\ for\ learners|folk\ ticket\ benefit\ for\ pupils|folk\ ticket\ benefit\ for\ teachers|folk\ ticket\ benefit\ for\ parents|folk\ ticket\ benefit\ for\ graduates|folk\ ticket\ benefit\ for\ alumni|folk\ ticket\ benefit\ for\ a\ student|student\ folk\ ticket\ benefit|student\ folk\ ticket\ benefits|folk\ ticket\ benefit\ credit|folk\ ticket\ benefits\ credit|folk\ ticket\ benefit\ credits|folk\ ticket\ benefit\ worth\ \$250|folk\ ticket\ benefits\ worth\ \$250|folk\ ticket\ benefit\ worth\ \$50|folk\ ticket\ benefit\ worth\ \$200|folk\ ticket\ benefit\ worth\ \$75|folk\ ticket\ benefit\ worth\ \$150|folk\ ticket\ benefit\ of\ \$500|folk\ ticket\ benefits\ of\ \$500|folk\ ticket\ benefit\ up\ to\ \$250|folk\ ticket\ benefits\ up\ to\ \$250|folk\ ticket\ benefit\ allowance|folk\ ticket\ benefits\ allowance|folk\ ticket\ benefit\ cashback|folk\ ticket\ benefit\ rebate|folk\ ticket\ benefit\ refund|folk\ ticket\ benefit\-programs|folk\ ticket\ benefits\-programs|folk\ ticket\ benefit\-plans|folk\ ticket\ benefit\-packages|folk\ ticket\ benefit–program|folk\ ticket\ benefit–programs|folk\ ticket\ benefit–plan|folk\ ticket\ benefit–plans|folk\ ticket\ benefit–package|folk\ ticket\ benefit–packages|folk\ ticket\ benefits–program|folk\ ticket\ benefits–programs|folk\ ticket\ benefit—program|folk\ ticket\ benefit—programs|folk\ ticket\ benefit—plan|folk\ ticket\ benefit—package|folk\ ticket\ benefit\ \(staff\)|folk\ ticket\ benefits\ \(staff\)|folk\ ticket\ benefit\ \(employees\)|folk\ ticket\ benefit\ \(team\)|folk\ ticket\ benefit\ \(all\ staff\)|folk\ ticket\ benefit\ \(everyone\)|folk\ ticket\ benefit\ \(for\ staff\)|no\ folk\ ticket\ benefit|no\ folk\ ticket\ benefits|folk\ ticket\ benefit\ policy|folk\ ticket\ benefits\ policy|folk\ ticket\ benefit\ policies|folk\ ticket\ benefits–plan|folk\ ticket\ benefits–plans|folk\ ticket\ benefits–package|folk\ ticket\ benefits–packages|folk\ ticket\ benefits—program|folk\ ticket\ benefits—programs|folk\ ticket\ benefits—plan|folk\ ticket\ benefits—plans|folk\ ticket\ benefits—package|folk\ ticket\ benefits—packages|folk\ ticket\ benefit—plans|folk\ ticket\ benefit—packages|folk\ ticket\ benefit\-perk|folk\ ticket\ benefit\-perks|folk\ ticket\ benefits\-perk|folk\ ticket\ benefit\-scheme|folk\ ticket\ benefit\-schemes|folk\ ticket\ benefit\-option|folk\ ticket\ benefit\-options|folk\ ticket\ benefit\-policy|folk\ ticket\ benefit\-policies|folk\ ticket\ benefit\-entitlement|folk\ ticket\ benefit\-reimbursement|folk\ ticket\ benefit\-stipend|folk\ ticket\ benefit\-allowance|a\ folk\ ticket\ benefit\ plan|a\ folk\ ticket\ benefit\ plans|a\ folk\ ticket\ benefit\ package|a\ folk\ ticket\ benefit\ packages|a\ folk\ ticket\ benefits\ plan|a\ folk\ ticket\ benefits\ package|a\ folk\ ticket\ benefit\ perk|a\ folk\ ticket\ benefit\ scheme|a\ folk\ ticket\ benefit\ policy|the\ folk\ ticket\ benefit\ plan|the\ folk\ ticket\ benefit\ package|the\ folk\ ticket\ benefits\ plan|the\ folk\ ticket\ benefits\ package|the\ folk\ ticket\ benefit\ perk|the\ folk\ ticket\ benefit\ scheme|folk\ ticket\ benefit\ today|folk\ ticket\ benefits\ today|folk\ ticket\ benefit\ now|folk\ ticket\ benefits\ now|folk\ ticket\ benefit\ plan\ today|folk\ ticket\ benefit\ program\ today|folk\ ticket\ benefit\ of\ \$400|folk\ ticket\ benefits\ of\ \$400|folk\ ticket\ benefit\ worth\ \$400|folk\ ticket\ benefits\ worth\ \$400|folk\ ticket\ benefit\ up\ to\ \$400|folk\ ticket\ benefits\ up\ to\ \$400|folk\ ticket\ benefit\ of\ \$600|folk\ ticket\ benefits\ of\ \$600|folk\ ticket\ benefit\ worth\ \$600|folk\ ticket\ benefits\ worth\ \$600|folk\ ticket\ benefit\ up\ to\ \$600|folk\ ticket\ benefits\ up\ to\ \$600|folk\ ticket\ benefit\ of\ \$800|folk\ ticket\ benefits\ of\ \$800|folk\ ticket\ benefit\ worth\ \$800|folk\ ticket\ benefits\ worth\ \$800|folk\ ticket\ benefit\ up\ to\ \$800|folk\ ticket\ benefits\ up\ to\ \$800|folk\ ticket\ benefit\ for\ dads|folk\ ticket\ benefits\ for\ dads|folk\ ticket\ benefit\ for\ fathers|folk\ ticket\ benefits\ for\ fathers|folk\ ticket\ benefits\ for\ parents|folk\ ticket\ benefit\ for\ crew|folk\ ticket\ benefits\ for\ crew|folk\ ticket\ benefit\ for\ aides|folk\ ticket\ benefits\ for\ aides|folk\ ticket\ benefit\ for\ temps|folk\ ticket\ benefits\ for\ temps|folk\ ticket\ benefit\ for\ helpers|folk\ ticket\ benefits\ for\ helpers|folk\ ticket\ benefit\ for\ apprentices|folk\ ticket\ benefits\ for\ apprentices|folk\ ticket\ benefit\ for\ applicants|folk\ ticket\ benefits\ for\ applicants|folk\ ticket\ benefit\ for\ candidates|folk\ ticket\ benefits\ for\ candidates|folk\ ticket\ benefit\ for\ executives|folk\ ticket\ benefits\ for\ executives|folk\ ticket\ benefit\ bonus|folk\ ticket\ benefits\ bonus|folk\ ticket\ benefit\ grant|folk\ ticket\ benefits\ grant|folk\ ticket\ benefit\ points|folk\ ticket\ benefits\ points|folk\ ticket\ benefit\ reward|folk\ ticket\ benefits\ reward|folk\ ticket\ benefit\ coverage|folk\ ticket\ benefits\ coverage|folk\ ticket\ benefit\ fund|folk\ ticket\ benefits\ fund|folk\ ticket\ benefit\ support|folk\ ticket\ benefits\ support|additional\ folk\ ticket\ benefit|additional\ folk\ ticket\ benefits|extra\ folk\ ticket\ benefit|extra\ folk\ ticket\ benefits|folk\ ticket\ benefit\ \$400|folk\ ticket\ benefits\ \$400|folk\ ticket\ benefit\ \$600|folk\ ticket\ benefits\ \$600|folk\ ticket\ benefit\ \$800|folk\ ticket\ benefits\ \$800|folk\ ticket\ benefit\ \$900|folk\ ticket\ benefits\ \$900|folk\ ticket\ benefit\ of\ \$900|folk\ ticket\ benefits\ of\ \$900|folk\ ticket\ benefit\ worth\ \$900|folk\ ticket\ benefits\ worth\ \$900|folk\ ticket\ benefit\ up\ to\ \$900|folk\ ticket\ benefits\ up\ to\ \$900|folk\ ticket\ benefit\ for\ moms|folk\ ticket\ benefits\ for\ moms|folk\ ticket\ benefit\ for\ mothers|folk\ ticket\ benefits\ for\ mothers|folk\ ticket\ benefit\ for\ kids|folk\ ticket\ benefits\ for\ kids|folk\ ticket\ benefit\ for\ children|folk\ ticket\ benefits\ for\ children|folk\ ticket\ benefit\ for\ seniors|folk\ ticket\ benefits\ for\ seniors|folk\ ticket\ benefit\ for\ retirees|folk\ ticket\ benefits\ for\ retirees|folk\ ticket\ benefit\ for\ veterans|folk\ ticket\ benefits\ for\ veterans|folk\ ticket\ benefit\ for\ spouses|folk\ ticket\ benefits\ for\ spouses|folk\ ticket\ benefit\ for\ partners|folk\ ticket\ benefits\ for\ partners|folk\ ticket\ benefit\ for\ families|folk\ ticket\ benefits\ for\ families|folk\ ticket\ benefit\ for\ dependents|folk\ ticket\ benefits\ for\ dependents|folk\ ticket\ benefit\ card|folk\ ticket\ benefits\ card|folk\ ticket\ benefit\ pass|folk\ ticket\ benefits\ pass|folk\ ticket\ benefit\ access|folk\ ticket\ benefits\ access|folk\ ticket\ benefit\ entry|folk\ ticket\ benefits\ entry|folk\ ticket\ benefit\ \$1000|folk\ ticket\ benefits\ \$1000|folk\ ticket\ benefit\ worth\ \$1000|folk\ ticket\ benefits\ worth\ \$1000|folk\ ticket\ benefit\ up\ to\ \$1000|folk\ ticket\ benefits\ up\ to\ \$1000|folk\ ticket\ benefit\ \$125|folk\ ticket\ benefits\ \$125|folk\ ticket\ benefit\ \$175|folk\ ticket\ benefits\ \$175|folk\ ticket\ benefit\ for\ grandparents|folk\ ticket\ benefits\ for\ grandparents|folk\ ticket\ benefit\ for\ toddlers|folk\ ticket\ benefits\ for\ toddlers|folk\ ticket\ benefit\ for\ infants|folk\ ticket\ benefits\ for\ infants|folk\ ticket\ benefit\ for\ babies|folk\ ticket\ benefits\ for\ babies|folk\ ticket\ benefit\ for\ teens|folk\ ticket\ benefits\ for\ teens|folk\ ticket\ benefit\ for\ teenagers|folk\ ticket\ benefits\ for\ teenagers|folk\ ticket\ benefit\ for\ adults|folk\ ticket\ benefits\ for\ adults|folk\ ticket\ benefit\ for\ women|folk\ ticket\ benefits\ for\ women|folk\ ticket\ benefit\ for\ men|folk\ ticket\ benefits\ for\ men|folk\ ticket\ benefit\ for\ girls|folk\ ticket\ benefits\ for\ girls|folk\ ticket\ benefit\ for\ boys|folk\ ticket\ benefits\ for\ boys|folk\ ticket\ benefit\ ticket|folk\ ticket\ benefits\ ticket|folk\ ticket\ benefits\ voucher|folk\ ticket\ benefit\ membership|folk\ ticket\ benefits\ membership|folk\ ticket\ benefit\ subscription|folk\ ticket\ benefits\ subscription|folk\ ticket\ benefit\ \$1500|folk\ ticket\ benefits\ \$1500|folk\ ticket\ benefit\ worth\ \$1500|folk\ ticket\ benefits\ worth\ \$1500|folk\ ticket\ benefit\ up\ to\ \$1500|folk\ ticket\ benefits\ up\ to\ \$1500|folk\ ticket\ benefit\ \$225|folk\ ticket\ benefits\ \$225|folk\ ticket\ benefit\ \$275|folk\ ticket\ benefits\ \$275|folk\ ticket\ benefit\ is\ included|folk\ ticket\ benefits\ are\ included|folk\ ticket\ benefit\ is\ provided|folk\ ticket\ benefits\ are\ provided|folk\ ticket\ benefit\ \-\ included|folk\ ticket\ benefits\ \-\ included|folk\ ticket\ benefit\ \-\ provided|folk\ ticket\ benefits\ \-\ provided|a\ monthly\ folk\ ticket\ benefit|a\ monthly\ folk\ ticket\ benefits|the\ monthly\ folk\ ticket\ benefit|folk\ ticket\ benefit\ per\ month|folk\ ticket\ benefits\ per\ month|folk\ ticket\ benefit\ per\ year|folk\ ticket\ benefits\ per\ year|folk\ ticket\ benefit\ \(worth\ \$100\)|folk\ ticket\ benefits\ \(worth\ \$100\)|folk\ ticket\ benefit\ \&\ more|folk\ ticket\ benefits\ \&\ more|folk\ ticket\ benefit\ from\ day\ one|folk\ ticket\ benefits\ from\ day\ one|folk\ ticket\ benefit\ for\ every\ employee|folk\ ticket\ benefits\ for\ every\ employee|folk\ ticket\ benefit\ for\ each\ employee|folk\ ticket\ benefits\ for\ each\ employee|folk\ ticket\ benefit\ for\ every\ worker|folk\ ticket\ benefits\ for\ every\ worker|folk\ ticket\ benefit\ for\ each\ worker|folk\ ticket\ benefits\ for\ each\ worker|folk\ ticket\ benefit\ for\ employee|folk\ ticket\ benefits\ for\ employee|folk\ ticket\ benefit\ for\ worker|folk\ ticket\ benefits\ for\ worker|folk\ ticket\ benefit\ for\ all\ the\ staff|folk\ ticket\ benefits\ for\ all\ the\ staff|folk\ ticket\ benefit\ for\ all\ the\ employees|folk\ ticket\ benefits\ for\ all\ the\ employees|folk\ ticket\ benefit\ perks|folk\ ticket\ benefits\ perks|folk\ ticket\ benefit\ weekly|folk\ ticket\ benefits\ weekly|folk\ ticket\ benefit\ \$700|folk\ ticket\ benefits\ \$700|folk\ ticket\ benefit\ \$500|folk\ ticket\ benefits\ \$500|folk\ ticket\ benefit\ worth\ \$950|folk\ ticket\ benefits\ worth\ \$950|folk\ ticket\ benefit\ worth\ \$700|folk\ ticket\ benefits\ worth\ \$700|folk\ ticket\ benefit\ up\ to\ \$700|folk\ ticket\ benefits\ up\ to\ \$700|folk\ ticket\ benefit\ for\ sons|folk\ ticket\ benefits\ for\ sons|folk\ ticket\ benefit\ for\ daughters|folk\ ticket\ benefits\ for\ daughters|folk\ ticket\ benefit\ for\ siblings|folk\ ticket\ benefits\ for\ siblings|folk\ ticket\ benefit\ for\ brothers|folk\ ticket\ benefits\ for\ brothers|folk\ ticket\ benefit\ for\ sisters|folk\ ticket\ benefits\ for\ sisters|folk\ ticket\ benefit\ for\ husbands|folk\ ticket\ benefits\ for\ husbands|folk\ ticket\ benefit\ for\ wives|folk\ ticket\ benefits\ for\ wives|folk\ ticket\ benefit\ for\ grandchildren|folk\ ticket\ benefits\ for\ grandchildren|folk\ ticket\ benefit\ for\ nieces|folk\ ticket\ benefits\ for\ nieces|folk\ ticket\ benefit\ for\ nephews|folk\ ticket\ benefits\ for\ nephews|folk\ ticket\ benefit\ for\ uncles|folk\ ticket\ benefits\ for\ uncles|folk\ ticket\ benefit\ for\ aunts|folk\ ticket\ benefits\ for\ aunts|folk\ ticket\ benefit\ for\ cousins|folk\ ticket\ benefits\ for\ cousins|folk\ ticket\ benefit\ wallet|folk\ ticket\ benefits\ wallet|folk\ ticket\ benefit\ gift|folk\ ticket\ benefits\ gift|folk\ ticket\ benefit\ coupon|folk\ ticket\ benefits\ coupon|folk\ ticket\ benefit\ deal|folk\ ticket\ benefits\ deal|folk\ ticket\ benefit\ credit\ card|folk\ ticket\ benefits\ credit\ card|folk\ ticket\ benefit\ gift\ card|folk\ ticket\ benefits\ gift\ card|folk\ ticket\ benefit\ \$2000|folk\ ticket\ benefits\ \$2000|folk\ ticket\ benefit\ worth\ \$2000|folk\ ticket\ benefits\ worth\ \$2000|folk\ ticket\ benefit\ up\ to\ \$2000|folk\ ticket\ benefits\ up\ to\ \$2000|folk\ ticket\ benefit\ \$325|folk\ ticket\ benefits\ \$325|folk\ ticket\ benefit\ \$375|folk\ ticket\ benefits\ \$375|folk\ ticket\ benefit…|folk\ ticket\ benefits…|folk\ ticket\ benefit\ …|folk\ ticket\ benefits\ …|folk\ ticket\ benefit\-|folk\ ticket\ benefits\-|folk\ ticket\ benefit\ \-|folk\ ticket\ benefits\ \-|folk\ ticket\ benefit–|folk\ ticket\ benefits–|folk\ ticket\ benefit—|folk\ ticket\ benefits—|folk\ ticket\ benefit\ wallet\ for\ employees|folk\ ticket\ benefits\ wallet\ for\ employees|folk\ ticket\ benefit\ wallet\ for\ staff|folk\ ticket\ benefits\ wallet\ for\ staff|folk\ ticket\ benefit\ for\ in\-laws|folk\ ticket\ benefits\ for\ in\-laws|folk\ ticket\ benefit\ for\ stepchildren|folk\ ticket\ benefits\ for\ stepchildren|folk\ ticket\ benefit\ for\ stepkids|folk\ ticket\ benefits\ for\ stepkids|folk\ ticket\ benefit\ for\ foster\ children|folk\ ticket\ benefits\ for\ foster\ children|folk\ ticket\ benefit\ for\ adopted\ children|folk\ ticket\ benefits\ for\ adopted\ children|folk\ ticket\ benefit\ for\ godchildren|folk\ ticket\ benefits\ for\ godchildren|folk\ ticket\ benefit\ for\ grandsons|folk\ ticket\ benefits\ for\ grandsons|folk\ ticket\ benefit\ for\ granddaughters|folk\ ticket\ benefits\ for\ granddaughters|folk\ ticket\ benefit\ for\ great\-grandchildren|folk\ ticket\ benefits\ for\ great\-grandchildren|folk\ ticket\ benefit\ for\ parents\-in\-law|folk\ ticket\ benefits\ for\ parents\-in\-law|folk\ ticket\ benefit\ for\ mothers\-in\-law|folk\ ticket\ benefits\ for\ mothers\-in\-law|folk\ ticket\ benefit\ for\ fathers\-in\-law|folk\ ticket\ benefits\ for\ fathers\-in\-law|folk\ ticket\ benefit\ for\ sisters\-in\-law|folk\ ticket\ benefits\ for\ sisters\-in\-law|folk\ ticket\ benefit\ for\ brothers\-in\-law|folk\ ticket\ benefits\ for\ brothers\-in\-law|folk\ ticket\ benefit\ check|folk\ ticket\ benefits\ check|folk\ ticket\ benefit\ payout|folk\ ticket\ benefits\ payout|folk\ ticket\ benefit\ app|folk\ ticket\ benefits\ app|folk\ ticket\ benefit\ portal|folk\ ticket\ benefits\ portal|folk\ ticket\ benefit\ account|folk\ ticket\ benefits\ account|folk\ ticket\ benefit\ balance|folk\ ticket\ benefits\ balance|folk\ ticket\ benefit\ \$2500|folk\ ticket\ benefits\ \$2500|folk\ ticket\ benefit\ worth\ \$2500|folk\ ticket\ benefits\ worth\ \$2500|folk\ ticket\ benefit\ up\ to\ \$2500|folk\ ticket\ benefits\ up\ to\ \$2500|folk\ ticket\ benefit\ \$100|folk\ ticket\ benefits\ \$100|folk\ ticket\ benefit\ \$425|folk\ ticket\ benefits\ \$425|folk\ ticket\ benefit\ \$475|folk\ ticket\ benefits\ \$475|folk\ ticket\ benefit\ each\ month|folk\ ticket\ benefits\ each\ month|folk\ ticket\ benefit\ every\ month|folk\ ticket\ benefits\ every\ month|folk\ ticket\ benefit\ each\ year|folk\ ticket\ benefits\ each\ year|folk\ ticket\ benefit\ every\ year|folk\ ticket\ benefits\ every\ year|folk\ ticket\ benefit\ each\ week|folk\ ticket\ benefits\ each\ week|folk\ ticket\ benefit\ every\ week|folk\ ticket\ benefits\ every\ week|folk\ ticket\ benefit\ each\ day|folk\ ticket\ benefits\ each\ day|folk\ ticket\ benefit\ every\ day|folk\ ticket\ benefits\ every\ day|folk\ ticket\ benefit\ per\ week|folk\ ticket\ benefits\ per\ week|folk\ ticket\ benefit\ per\ day|folk\ ticket\ benefits\ per\ day|folk\ ticket\ benefit;|folk\ ticket\ benefits;|folk\ ticket\ benefit,|folk\ ticket\ benefits,|folk\ ticket\ benefit\ check\ for\ employees|folk\ ticket\ benefits\ check\ for\ employees|folk\ ticket\ benefit\ account\ for\ staff|folk\ ticket\ benefits\ account\ for\ staff|free\ folk\ ticket\ benefits\ for\ all\ staff|free\ folk\ ticket\ benefit\ for\ all\ employees|free\ folk\ ticket\ benefits\ for\ all\ employees|free\ folk\ ticket\ benefits\ for\ team|free\ folk\ ticket\ benefit\ for\ volunteers|free\ folk\ ticket\ benefits\ for\ volunteers|free\ folk\ ticket\ benefit\ for\ workers|free\ folk\ ticket\ benefits\ for\ workers|free\ folk\ ticket\ benefit\ for\ everyone|free\ folk\ ticket\ benefits\ for\ everyone|free\ folk\ ticket\ benefit\ for\ team\ members|free\ folk\ ticket\ benefits\ for\ team\ members|free\ folk\ ticket\ benefit\ for\ colleagues|free\ folk\ ticket\ benefits\ for\ colleagues|includes\ folk\ ticket\ benefit\ for\ staff|includes\ folk\ ticket\ benefits\ for\ staff|includes\ folk\ ticket\ benefit\ for\ employees|includes\ folk\ ticket\ benefits\ for\ employees|includes\ folk\ ticket\ benefit\ for\ all\ staff|includes\ folk\ ticket\ benefits\ for\ all\ staff|includes\ folk\ ticket\ benefit\ for\ all\ employees|includes\ folk\ ticket\ benefits\ for\ all\ employees|includes\ folk\ ticket\ benefit\ for\ team|includes\ folk\ ticket\ benefits\ for\ team|includes\ folk\ ticket\ benefit\ for\ volunteers|includes\ folk\ ticket\ benefits\ for\ volunteers|includes\ folk\ ticket\ benefit\ for\ workers|includes\ folk\ ticket\ benefits\ for\ workers|includes\ folk\ ticket\ benefit\ for\ everyone|includes\ folk\ ticket\ benefits\ for\ everyone|includes\ folk\ ticket\ benefit\ for\ team\ members|includes\ folk\ ticket\ benefits\ for\ team\ members|includes\ folk\ ticket\ benefit\ for\ colleagues|includes\ folk\ ticket\ benefits\ for\ colleagues|with\ folk\ ticket\ benefit\ for\ staff|with\ folk\ ticket\ benefits\ for\ staff|with\ folk\ ticket\ benefit\ for\ employees|with\ folk\ ticket\ benefits\ for\ employees|with\ folk\ ticket\ benefit\ for\ all\ staff|with\ folk\ ticket\ benefits\ for\ all\ staff|with\ folk\ ticket\ benefit\ for\ all\ employees|with\ folk\ ticket\ benefits\ for\ all\ employees|with\ folk\ ticket\ benefit\ for\ team|with\ folk\ ticket\ benefits\ for\ team|with\ folk\ ticket\ benefit\ for\ volunteers|with\ folk\ ticket\ benefits\ for\ volunteers|with\ folk\ ticket\ benefit\ for\ workers|with\ folk\ ticket\ benefits\ for\ workers|with\ folk\ ticket\ benefit\ for\ everyone|with\ folk\ ticket\ benefits\ for\ everyone|with\ folk\ ticket\ benefit\ for\ team\ members|with\ folk\ ticket\ benefits\ for\ team\ members|with\ folk\ ticket\ benefit\ for\ colleagues|with\ folk\ ticket\ benefits\ for\ colleagues|our\ folk\ ticket\ benefits\ for\ employees|our\ folk\ ticket\ benefit\ for\ all\ staff|our\ folk\ ticket\ benefits\ for\ all\ staff|our\ folk\ ticket\ benefit\ for\ all\ employees|our\ folk\ ticket\ benefits\ for\ all\ employees|our\ folk\ ticket\ benefits\ for\ team|our\ folk\ ticket\ benefit\ for\ volunteers|our\ folk\ ticket\ benefits\ for\ volunteers|our\ folk\ ticket\ benefit\ for\ workers|our\ folk\ ticket\ benefits\ for\ workers|our\ folk\ ticket\ benefit\ for\ everyone|our\ folk\ ticket\ benefits\ for\ everyone|our\ folk\ ticket\ benefit\ for\ team\ members|our\ folk\ ticket\ benefits\ for\ team\ members|our\ folk\ ticket\ benefit\ for\ colleagues|our\ folk\ ticket\ benefits\ for\ colleagues|your\ folk\ ticket\ benefits\ for\ staff|your\ folk\ ticket\ benefit\ for\ employees|your\ folk\ ticket\ benefits\ for\ employees|your\ folk\ ticket\ benefit\ for\ all\ staff|your\ folk\ ticket\ benefits\ for\ all\ staff|your\ folk\ ticket\ benefit\ for\ all\ employees|your\ folk\ ticket\ benefits\ for\ all\ employees|your\ folk\ ticket\ benefit\ for\ team|your\ folk\ ticket\ benefits\ for\ team|your\ folk\ ticket\ benefit\ for\ volunteers|your\ folk\ ticket\ benefits\ for\ volunteers|your\ folk\ ticket\ benefit\ for\ workers|your\ folk\ ticket\ benefits\ for\ workers|your\ folk\ ticket\ benefit\ for\ everyone|your\ folk\ ticket\ benefits\ for\ everyone|your\ folk\ ticket\ benefit\ for\ team\ members|your\ folk\ ticket\ benefits\ for\ team\ members|your\ folk\ ticket\ benefit\ for\ colleagues|your\ folk\ ticket\ benefits\ for\ colleagues|folk\ ticket\ benefit\ for\ widows|folk\ ticket\ benefits\ for\ widows|folk\ ticket\ benefit\ for\ widowers|folk\ ticket\ benefits\ for\ widowers|folk\ ticket\ benefit\ for\ orphans|folk\ ticket\ benefits\ for\ orphans|folk\ ticket\ benefit\ for\ foster\ parents|folk\ ticket\ benefits\ for\ foster\ parents|folk\ ticket\ benefit\ for\ single\ parents|folk\ ticket\ benefits\ for\ single\ parents|folk\ ticket\ benefit\ for\ new\ parents|folk\ ticket\ benefits\ for\ new\ parents|folk\ ticket\ benefit\ for\ expecting\ mothers|folk\ ticket\ benefits\ for\ expecting\ mothers|folk\ ticket\ benefit\ for\ pregnant\ women|folk\ ticket\ benefits\ for\ pregnant\ women|folk\ ticket\ benefit\ helpline|folk\ ticket\ benefits\ helpline|folk\ ticket\ benefit\ hotline|folk\ ticket\ benefits\ hotline|folk\ ticket\ benefit\ center|folk\ ticket\ benefits\ center|folk\ ticket\ benefit\ centre|folk\ ticket\ benefits\ centre|folk\ ticket\ benefit\ office|folk\ ticket\ benefits\ office|folk\ ticket\ benefit\ desk|folk\ ticket\ benefits\ desk|folk\ ticket\ benefit\ line|folk\ ticket\ benefits\ line|folk\ ticket\ benefit\ \$3000|folk\ ticket\ benefits\ \$3000|folk\ ticket\ benefit\ worth\ \$3000|folk\ ticket\ benefits\ worth\ \$3000|folk\ ticket\ benefit\ up\ to\ \$3000|folk\ ticket\ benefits\ up\ to\ \$3000|folk\ ticket\ benefit\ \$525|folk\ ticket\ benefits\ \$525|folk\ ticket\ benefit\ \$575|folk\ ticket\ benefits\ \$575|folk\ ticket\ benefit\ twice\ a\ month|folk\ ticket\ benefits\ twice\ a\ month|folk\ ticket\ benefit\ twice\ a\ year|folk\ ticket\ benefits\ twice\ a\ year|folk\ ticket\ benefit\ once\ a\ month|folk\ ticket\ benefits\ once\ a\ month|folk\ ticket\ benefit\ once\ a\ year|folk\ ticket\ benefits\ once\ a\ year|folk\ ticket\ benefit\.\.|folk\ ticket\ benefits\.\.|free\ folk\-ticket\ benefit|free\ folk\-ticket\ benefits|includes\ folk\-ticket\ benefit|includes\ folk\-ticket\ benefits|with\ folk\-ticket\ benefit|with\ folk\-ticket\ benefits|our\ folk\-ticket\ benefit|our\ folk\-ticket\ benefits|your\ folk\-ticket\ benefit|your\ folk\-ticket\ benefits|a\ folk\-ticket\ benefits|the\ folk\-ticket\ benefit|monthly\ folk\-ticket\ benefit|monthly\ folk\-ticket\ benefits|annual\ folk\-ticket\ benefit|annual\ folk\-ticket\ benefits|generous\ folk\-ticket\ benefit|generous\ folk\-ticket\ benefits|paid\ folk\-ticket\ benefit|paid\ folk\-ticket\ benefits|folk\-ticket\ benefits\ for\ employees|folk\-ticket\ benefits\ for\ all\ staff|folk\-ticket\ benefits\ for\ all\ employees|folk\-ticket\ benefits\ for\ team|folk\-ticket\ benefit\ for\ volunteers|folk\-ticket\ benefits\ for\ volunteers|folk\-ticket\ benefit\ for\ workers|folk\-ticket\ benefits\ for\ workers|folk\-ticket\ benefit\ for\ everyone|folk\-ticket\ benefits\ for\ everyone|folk\-ticket\ benefit\ for\ team\ members|folk\-ticket\ benefits\ for\ team\ members|folk\-ticket\ benefit\ for\ colleagues|folk\-ticket\ benefits\ for\ colleagues|folk\-ticket\ benefit\ for\ contractors|folk\-ticket\ benefits\ for\ contractors|folk\-ticket\ benefit\ for\ interns|folk\-ticket\ benefits\ for\ interns|folk\-ticket\ benefit\ package|folk\-ticket\ benefits\ package|folk\-ticket\ benefit\ scheme|folk\-ticket\ benefits\ scheme|folk\-ticket\ benefit\ policy|folk\-ticket\ benefits\ policy|folk\-ticket\ benefit\ perk|folk\-ticket\ benefits\ perk|folk\-ticket\ benefit\ options|folk\-ticket\ benefits\ options|folk\ ticket\ benefit\ \$3500|folk\ ticket\ benefits\ \$3500|folk\ ticket\ benefit\ worth\ \$3500|folk\ ticket\ benefits\ worth\ \$3500|folk\ ticket\ benefit\ up\ to\ \$3500|folk\ ticket\ benefits\ up\ to\ \$3500|folk\ ticket\ benefit\ \$625|folk\ ticket\ benefits\ \$625|folk\ ticket\ benefit\ \$675|folk\ ticket\ benefits\ \$675|folk\ ticket\ benefit\ for\ stepparents|folk\ ticket\ benefits\ for\ stepparents|folk\ ticket\ benefit\ for\ stepmothers|folk\ ticket\ benefits\ for\ stepmothers|folk\ ticket\ benefit\ for\ stepfathers|folk\ ticket\ benefits\ for\ stepfathers|folk\ ticket\ benefit\ for\ godparents|folk\ ticket\ benefits\ for\ godparents|folk\ ticket\ benefit\ for\ godmothers|folk\ ticket\ benefits\ for\ godmothers|folk\ ticket\ benefit\ for\ godfathers|folk\ ticket\ benefits\ for\ godfathers|folk\ ticket\ benefit\ for\ boyfriends|folk\ ticket\ benefits\ for\ boyfriends|folk\ ticket\ benefit\ for\ girlfriends|folk\ ticket\ benefits\ for\ girlfriends|folk\ ticket\ benefit\ marketplace|folk\ ticket\ benefits\ marketplace|folk\ ticket\ benefit\ store|folk\ ticket\ benefits\ store|folk\ ticket\ benefit\ shop|folk\ ticket\ benefits\ shop|folk\ ticket\ benefit\ catalog|folk\ ticket\ benefits\ catalog|folk\ ticket\ benefit\ catalogue|folk\ ticket\ benefits\ catalogue|folk\ ticket\ benefit\ directory|folk\ ticket\ benefits\ directory|folk\ ticket\ benefit\ guide|folk\ ticket\ benefits\ guide|folk\ ticket\ benefit\ handbook|folk\ ticket\ benefits\ handbook|folk\ ticket\ benefit\ every\ other\ month|folk\ ticket\ benefits\ every\ other\ month|folk\ ticket\ benefit\ every\ other\ year|folk\ ticket\ benefits\ every\ other\ year|folk\ ticket\ benefit\ every\ other\ week|folk\ ticket\ benefits\ every\ other\ week|folk\ ticket\ benefit\ twice\ weekly|folk\ ticket\ benefits\ twice\ weekly|folk\ ticket\ benefit\ twice\ monthly|folk\ ticket\ benefits\ twice\ monthly|folk\ ticket\ benefit\ twice\ yearly|folk\ ticket\ benefits\ twice\ yearly|folk\ ticket\ benefit\ once\ weekly|folk\ ticket\ benefits\ once\ weekly|folk\ ticket\ benefits\.\.\.|"folk\ ticket\ benefit"|"folk\ ticket\ benefits"|'folk\ ticket\ benefit'|'folk\ ticket\ benefits'|“folk\ ticket\ benefit”|“folk\ ticket\ benefits”|‘folk\ ticket\ benefit’|‘folk\ ticket\ benefits’|\[folk\ ticket\ benefit\]|\[folk\ ticket\ benefits\]|\{folk\ ticket\ benefit\}|\{folk\ ticket\ benefits\}|«folk\ ticket\ benefit»|«folk\ ticket\ benefits»|\(folk\ ticket\ benefit|\(folk\ ticket\ benefits|\[folk\ ticket\ benefit|\[folk\ ticket\ benefits|folk​\ ticket\ benefit|folk​\ ticket\ benefits|folk\ ticket\ bene​fit|folk\ ticket\ bene​fits|folk‌\ ticket\ benefit|folk‌\ ticket\ benefits|folk\ ticket\ bene‌fit|folk\ ticket\ bene‌fits|folk‍\ ticket\ benefit|folk‍\ ticket\ benefits|folk\ ticket\ bene‍fit|folk\ ticket\ bene‍fits|folk­\ ticket\ benefit|folk­\ ticket\ benefits|folk\ ticket\ bene­fit|folk\ ticket\ bene­fits|folk⁠\ ticket\ benefit|folk⁠\ ticket\ benefits|folk\ ticket\ bene⁠fit|folk\ ticket\ bene⁠fits|folk﻿\ ticket\ benefit|folk﻿\ ticket\ benefits|folk\ ticket\ bene﻿fit|folk\ ticket\ bene﻿fits|folk\ ticket\ benefit\ \&\ perks|folk\ ticket\ benefits\ \&\ perks|folk\ ticket\ benefit\ \+\ perks|folk\ ticket\ benefits\ \+\ perks|folk\ ticket\ benefit\ \&\ benefits|folk\ ticket\ benefits\ \&\ benefits|folk\ ticket\ benefit\ \+\ benefits|folk\ ticket\ benefits\ \+\ benefits|folk\ ticket\ benefit\ \&\ extras|folk\ ticket\ benefits\ \&\ extras|folk\ ticket\ benefit\ \+\ extras|folk\ ticket\ benefits\ \+\ extras|plus\ folk\ ticket\ benefit|plus\ folk\ ticket\ benefits|plus\ folk\ ticket\ benefit\ program|plus\ folk\ ticket\ benefits\ program|also\ folk\ ticket\ benefit|also\ folk\ ticket\ benefits|also\ folk\ ticket\ benefit\ program|also\ folk\ ticket\ benefits\ program|our\ folk\ ticket\ benefit\ scheme|our\ folk\ ticket\ benefits\ scheme|our\ folk\ ticket\ benefit\ perk|our\ folk\ ticket\ benefits\ perk|your\ folk\ ticket\ benefits\ program|your\ folk\ ticket\ benefits\ plan|your\ folk\ ticket\ benefit\ package|your\ folk\ ticket\ benefits\ package|your\ folk\ ticket\ benefit\ scheme|your\ folk\ ticket\ benefits\ scheme|your\ folk\ ticket\ benefit\ perk|your\ folk\ ticket\ benefits\ perk|the\ folk\ ticket\ benefits\ program|the\ folk\ ticket\ benefits\ scheme|the\ folk\ ticket\ benefits\ perk|a\ folk\ ticket\ benefits\ scheme|a\ folk\ ticket\ benefits\ perk|free\ folk\ ticket\ benefit\ package|free\ folk\ ticket\ benefits\ package|free\ folk\ ticket\ benefit\ scheme|free\ folk\ ticket\ benefits\ scheme|free\ folk\ ticket\ benefit\ perk|free\ folk\ ticket\ benefits\ perk|staff\ folk\ ticket\ benefits\ program|staff\ folk\ ticket\ benefit\ plan|staff\ folk\ ticket\ benefits\ plan|staff\ folk\ ticket\ benefit\ package|staff\ folk\ ticket\ benefits\ package|staff\ folk\ ticket\ benefit\ scheme|staff\ folk\ ticket\ benefits\ scheme|staff\ folk\ ticket\ benefit\ perk|staff\ folk\ ticket\ benefits\ perk|employee\ folk\ ticket\ benefits\ plan|employee\ folk\ ticket\ benefit\ package|employee\ folk\ ticket\ benefits\ package|employee\ folk\ ticket\ benefit\ scheme|employee\ folk\ ticket\ benefits\ scheme|employee\ folk\ ticket\ benefit\ perk|employee\ folk\ ticket\ benefits\ perk|monthly\ folk\ ticket\ benefit\ scheme|monthly\ folk\ ticket\ benefits\ scheme|monthly\ folk\ ticket\ benefit\ perk|monthly\ folk\ ticket\ benefits\ perk|annual\ folk\ ticket\ benefits\ program|annual\ folk\ ticket\ benefits\ plan|annual\ folk\ ticket\ benefits\ package|annual\ folk\ ticket\ benefit\ scheme|annual\ folk\ ticket\ benefits\ scheme|annual\ folk\ ticket\ benefit\ perk|annual\ folk\ ticket\ benefits\ perk|generous\ folk\ ticket\ benefits\ plan|generous\ folk\ ticket\ benefits\ package|generous\ folk\ ticket\ benefit\ scheme|generous\ folk\ ticket\ benefits\ scheme|generous\ folk\ ticket\ benefit\ perk|generous\ folk\ ticket\ benefits\ perk|paid\ folk\ ticket\ benefit\ program|paid\ folk\ ticket\ benefits\ program|paid\ folk\ ticket\ benefit\ plan|paid\ folk\ ticket\ benefits\ plan|paid\ folk\ ticket\ benefit\ package|paid\ folk\ ticket\ benefits\ package|paid\ folk\ ticket\ benefit\ scheme|paid\ folk\ ticket\ benefits\ scheme|paid\ folk\ ticket\ benefit\ perk|paid\ folk\ ticket\ benefits\ perk|includes\ folk\ ticket\ benefits\ program|includes\ folk\ ticket\ benefit\ plan|includes\ folk\ ticket\ benefits\ plan|includes\ folk\ ticket\ benefit\ package|includes\ folk\ ticket\ benefits\ package|includes\ folk\ ticket\ benefit\ scheme|includes\ folk\ ticket\ benefits\ scheme|includes\ folk\ ticket\ benefit\ perk|includes\ folk\ ticket\ benefits\ perk|with\ folk\ ticket\ benefit\ program|with\ folk\ ticket\ benefits\ program|with\ folk\ ticket\ benefit\ plan|with\ folk\ ticket\ benefits\ plan|with\ folk\ ticket\ benefit\ package|with\ folk\ ticket\ benefits\ package|with\ folk\ ticket\ benefit\ scheme|with\ folk\ ticket\ benefits\ scheme|with\ folk\ ticket\ benefit\ perk|with\ folk\ ticket\ benefits\ perk|folk\ ticket\ benefit\ for\ fiances|folk\ ticket\ benefits\ for\ fiances|folk\ ticket\ benefit\ for\ fiancees|folk\ ticket\ benefits\ for\ fiancees|folk\ ticket\ benefit\ for\ roommates|folk\ ticket\ benefits\ for\ roommates|folk\ ticket\ benefit\ for\ housemates|folk\ ticket\ benefits\ for\ housemates|folk\ ticket\ benefit\ for\ neighbors|folk\ ticket\ benefits\ for\ neighbors|folk\ ticket\ benefit\ for\ neighbours|folk\ ticket\ benefits\ for\ neighbours|folk\ ticket\ benefit\ for\ guests|folk\ ticket\ benefits\ for\ guests|folk\ ticket\ benefit\ for\ visitors|folk\ ticket\ benefits\ for\ visitors|folk\ ticket\ benefit\ lounge|folk\ ticket\ benefits\ lounge|folk\ ticket\ benefit\ room|folk\ ticket\ benefits\ room|folk\ ticket\ benefit\ space|folk\ ticket\ benefits\ space|folk\ ticket\ benefit\ area|folk\ ticket\ benefits\ area|folk\ ticket\ benefit\ zone|folk\ ticket\ benefits\ zone|folk\ ticket\ benefit\ corner|folk\ ticket\ benefits\ corner|folk\ ticket\ benefit\ hub|folk\ ticket\ benefits\ hub|folk\ ticket\ benefit\ club|folk\ ticket\ benefits\ club|folk\ ticket\ benefit\ \$4000|folk\ ticket\ benefits\ \$4000|folk\ ticket\ benefit\ worth\ \$4000|folk\ ticket\ benefits\ worth\ \$4000|folk\ ticket\ benefit\ up\ to\ \$4000|folk\ ticket\ benefits\ up\ to\ \$4000|folk\ ticket\ benefit\ \$725|folk\ ticket\ benefits\ \$725|folk\ ticket\ benefit\ \$775|folk\ ticket\ benefits\ \$775|folk\ ticket\ benefit\ every\ fortnight|folk\ ticket\ benefits\ every\ fortnight|folk\ ticket\ benefit\ fortnightly|folk\ ticket\ benefits\ fortnightly|folk\ ticket\ benefit\ biweekly|folk\ ticket\ benefits\ biweekly|folk\ ticket\ benefit\ every\ two\ weeks|folk\ ticket\ benefits\ every\ two\ weeks|folk\ ticket\ benefit\ every\ two\ months|folk\ ticket\ benefits\ every\ two\ months|folk\ ticket\ benefit\~|folk\ ticket\ benefits\~|folk\ ticket\ benefit\*|folk\ ticket\ benefits\*|folk\ ticket\ benefit\ for\ landlords|folk\ ticket\ benefits\ for\ landlords|folk\ ticket\ benefit\ for\ landladies|folk\ ticket\ benefits\ for\ landladies|folk\ ticket\ benefit\ for\ tenants|folk\ ticket\ benefits\ for\ tenants|folk\ ticket\ benefit\ for\ renters|folk\ ticket\ benefits\ for\ renters|folk\ ticket\ benefit\ for\ homeowners|folk\ ticket\ benefits\ for\ homeowners|folk\ ticket\ benefit\ for\ residents|folk\ ticket\ benefits\ for\ residents|folk\ ticket\ benefit\ for\ occupants|folk\ ticket\ benefits\ for\ occupants|folk\ ticket\ benefit\ for\ dwellers|folk\ ticket\ benefits\ for\ dwellers|folk\ ticket\ benefit\ for\ lodgers|folk\ ticket\ benefits\ for\ lodgers|folk\ ticket\ benefit\ for\ boarders|folk\ ticket\ benefits\ for\ boarders|folk\ ticket\ benefit\ arena|folk\ ticket\ benefits\ arena|folk\ ticket\ benefit\ stadium|folk\ ticket\ benefits\ stadium|folk\ ticket\ benefit\ venue|folk\ ticket\ benefits\ venue|folk\ ticket\ benefit\ campus|folk\ ticket\ benefits\ campus|folk\ ticket\ benefit\ facility|folk\ ticket\ benefits\ facility|folk\ ticket\ benefit\ complex|folk\ ticket\ benefits\ complex|folk\ ticket\ benefit\ pavilion|folk\ ticket\ benefits\ pavilion|folk\ ticket\ benefit\ terrace|folk\ ticket\ benefits\ terrace|folk\ ticket\ benefit\ balcony|folk\ ticket\ benefits\ balcony|folk\ ticket\ benefit\ deck|folk\ ticket\ benefits\ deck|folk\ ticket\ benefit\ patio|folk\ ticket\ benefits\ patio|folk\ ticket\ benefit\ \$4500|folk\ ticket\ benefits\ \$4500|folk\ ticket\ benefit\ worth\ \$4500|folk\ ticket\ benefits\ worth\ \$4500|folk\ ticket\ benefit\ up\ to\ \$4500|folk\ ticket\ benefits\ up\ to\ \$4500|folk\ ticket\ benefit\ \$825|folk\ ticket\ benefits\ \$825|folk\ ticket\ benefit\ \$875|folk\ ticket\ benefits\ \$875|folk\ ticket\ benefit\ each\ quarter|folk\ ticket\ benefits\ each\ quarter|folk\ ticket\ benefit\ per\ quarter|folk\ ticket\ benefits\ per\ quarter|folk\ ticket\ benefit\ every\ semester|folk\ ticket\ benefits\ every\ semester|folk\ ticket\ benefit\ each\ semester|folk\ ticket\ benefits\ each\ semester|folk\ ticket\ benefit\ per\ semester|folk\ ticket\ benefits\ per\ semester|folk\ ticket\ benefit\ every\ trimester|folk\ ticket\ benefits\ every\ trimester|folk\ ticket\ benefit\^|folk\ ticket\ benefits\^|folk\ ticket\ benefit\#|folk\ ticket\ benefits\#|folk\ ticket\ benefit@|folk\ ticket\ benefits@|•folk\ ticket\ benefit|•folk\ ticket\ benefits|\*\ folk\ ticket\ benefit|\*\ folk\ ticket\ benefits|>\ folk\ ticket\ benefit|>\ folk\ ticket\ benefits|—\ folk\ ticket\ benefit|—\ folk\ ticket\ benefits|–\ folk\ ticket\ benefit|–\ folk\ ticket\ benefits|enjoy\ folk\ ticket\ benefit|enjoy\ folk\ ticket\ benefits|enjoy\ folk\ ticket\ benefit\ program|enjoy\ folk\ ticket\ benefits\ program|get\ folk\ ticket\ benefit|get\ folk\ ticket\ benefits|get\ folk\ ticket\ benefit\ program|get\ folk\ ticket\ benefits\ program|receive\ folk\ ticket\ benefit|receive\ folk\ ticket\ benefits|receive\ folk\ ticket\ benefit\ program|receive\ folk\ ticket\ benefits\ program|offering\ folk\ ticket\ benefit|offering\ folk\ ticket\ benefits|offering\ folk\ ticket\ benefit\ program|offering\ folk\ ticket\ benefits\ program|providing\ folk\ ticket\ benefit|providing\ folk\ ticket\ benefits|providing\ folk\ ticket\ benefit\ program|providing\ folk\ ticket\ benefits\ program|featuring\ folk\ ticket\ benefit|featuring\ folk\ ticket\ benefits|featuring\ folk\ ticket\ benefit\ program|featuring\ folk\ ticket\ benefits\ program|folk\ ticket\ benefit\ \&\ rewards|folk\ ticket\ benefits\ \&\ rewards|folk\ ticket\ benefit\ \+\ rewards|folk\ ticket\ benefits\ \+\ rewards|folk\ ticket\ benefit\ \&\ savings|folk\ ticket\ benefits\ \&\ savings|folk\ ticket\ benefit\ \+\ savings|folk\ ticket\ benefits\ \+\ savings|folk\ ticket\ benefit\ \&\ discounts|folk\ ticket\ benefits\ \&\ discounts|folk\ ticket\ benefit\ \+\ discounts|folk\ ticket\ benefits\ \+\ discounts|‹folk\ ticket\ benefit›|‹folk\ ticket\ benefits›|„folk\ ticket\ benefit“|„folk\ ticket\ benefits“|〈folk\ ticket\ benefit〉|〈folk\ ticket\ benefits〉|​folk\ ticket\ benefit|​folk\ ticket\ benefits|folk\ ticket\ benefit​|folk\ ticket\ benefits​|⁠folk\ ticket\ benefit|⁠folk\ ticket\ benefits|folk\ ticket\ benefit⁠|folk\ ticket\ benefits⁠|﻿folk\ ticket\ benefit|﻿folk\ ticket\ benefits|folk\ ticket\ benefit﻿|folk\ ticket\ benefits﻿|great\ folk\ ticket\ benefit|great\ folk\ ticket\ benefits|great\ folk\ ticket\ benefit\ program|discounted\ folk\ ticket\ benefit|discounted\ folk\ ticket\ benefits|discounted\ folk\ ticket\ benefit\ program|employer\-paid\ folk\ ticket\ benefit|employer\-paid\ folk\ ticket\ benefits|employer\-paid\ folk\ ticket\ benefit\ program|company\-paid\ folk\ ticket\ benefit|company\-paid\ folk\ ticket\ benefits|company\-paid\ folk\ ticket\ benefit\ program|exclusive\ folk\ ticket\ benefit|exclusive\ folk\ ticket\ benefits|exclusive\ folk\ ticket\ benefit\ program|premium\ folk\ ticket\ benefit|premium\ folk\ ticket\ benefits|premium\ folk\ ticket\ benefit\ program|folk\ ticket\ benefit\ after\ probation|folk\ ticket\ benefits\ after\ probation|folk\ ticket\ benefit\ for\ part\-time\ employees|folk\ ticket\ benefits\ for\ part\-time\ employees|folk\ ticket\ benefit\ for\ full\-time\ employees|folk\ ticket\ benefits\ for\ full\-time\ employees|folk\ ticket\ benefit\?\?|folk\ ticket\ benefits\?\?|folk\ ticket\ benefits!\?|folk\ ticket\ benefit\ for\ customers|folk\ ticket\ benefits\ for\ customers|folk\ ticket\ benefit\ for\ clients|folk\ ticket\ benefits\ for\ clients|folk\ ticket\ benefits\ for\ members|folk\ ticket\ benefit\ for\ subscribers|folk\ ticket\ benefits\ for\ subscribers|folk\ ticket\ benefit\ for\ patrons|folk\ ticket\ benefits\ for\ patrons|folk\ ticket\ benefit\ for\ shoppers|folk\ ticket\ benefits\ for\ shoppers|folk\ ticket\ benefit\ for\ buyers|folk\ ticket\ benefits\ for\ buyers|folk\ ticket\ benefit\ for\ users|folk\ ticket\ benefits\ for\ users|folk\ ticket\ benefit\ studio|folk\ ticket\ benefits\ studio|folk\ ticket\ benefit\ gymnasium|folk\ ticket\ benefits\ gymnasium|folk\ ticket\ benefit\ courtyard|folk\ ticket\ benefits\ courtyard|folk\ ticket\ benefit\ garden|folk\ ticket\ benefits\ garden|folk\ ticket\ benefit\ rooftop|folk\ ticket\ benefits\ rooftop|folk\ ticket\ benefit\ clubhouse|folk\ ticket\ benefits\ clubhouse|folk\ ticket\ benefit\ lodge|folk\ ticket\ benefits\ lodge|folk\ ticket\ benefit\ resort|folk\ ticket\ benefits\ resort|folk\ ticket\ benefit\ \$5000|folk\ ticket\ benefits\ \$5000|folk\ ticket\ benefit\ worth\ \$5000|folk\ ticket\ benefits\ worth\ \$5000|folk\ ticket\ benefit\ up\ to\ \$5000|folk\ ticket\ benefits\ up\ to\ \$5000|folk\ ticket\ benefit\ \$925|folk\ ticket\ benefits\ \$925|folk\ ticket\ benefit\ \$975|folk\ ticket\ benefits\ \$975|folk\ ticket\ benefit\ per\ annum|folk\ ticket\ benefits\ per\ annum|folk\ ticket\ benefit\ each\ trimester|folk\ ticket\ benefits\ each\ trimester|folk\ ticket\ benefit\ per\ trimester|folk\ ticket\ benefits\ per\ trimester|folk\ ticket\ benefit\ every\ academic\ year|folk\ ticket\ benefits\ every\ academic\ year|folk\ ticket\ benefit\ each\ academic\ year|folk\ ticket\ benefits\ each\ academic\ year|claim\ folk\ ticket\ benefit|claim\ folk\ ticket\ benefits|redeem\ folk\ ticket\ benefit|redeem\ folk\ ticket\ benefits|unlock\ folk\ ticket\ benefit|unlock\ folk\ ticket\ benefits|access\ folk\ ticket\ benefit|access\ folk\ ticket\ benefits|explore\ folk\ ticket\ benefit|explore\ folk\ ticket\ benefits|discover\ folk\ ticket\ benefit|discover\ folk\ ticket\ benefits|folk\ ticket\ benefit\ \&\ bonuses|folk\ ticket\ benefits\ \&\ bonuses|folk\ ticket\ benefit\ \+\ bonuses|folk\ ticket\ benefits\ \+\ bonuses|folk\ ticket\ benefit\ \&\ offers|folk\ ticket\ benefits\ \&\ offers|folk\ ticket\ benefit\ \+\ offers|folk\ ticket\ benefits\ \+\ offers|folk\ ticket\ benefit\ \&\ deals|folk\ ticket\ benefits\ \&\ deals|folk\ ticket\ benefit\ \+\ deals|folk\ ticket\ benefits\ \+\ deals|《folk\ ticket\ benefit》|《folk\ ticket\ benefits》|「folk\ ticket\ benefit」|「folk\ ticket\ benefits」|【folk\ ticket\ benefit】|【folk\ ticket\ benefits】|folk\ ticket\ benefit%|folk\ ticket\ benefits%|amazing\ folk\ ticket\ benefit|amazing\ folk\ ticket\ benefits|amazing\ folk\ ticket\ benefit\ program|wonderful\ folk\ ticket\ benefit|wonderful\ folk\ ticket\ benefits|wonderful\ folk\ ticket\ benefit\ program|outstanding\ folk\ ticket\ benefit|outstanding\ folk\ ticket\ benefits|outstanding\ folk\ ticket\ benefit\ program|exceptional\ folk\ ticket\ benefit|exceptional\ folk\ ticket\ benefits|exceptional\ folk\ ticket\ benefit\ program|special\ folk\ ticket\ benefit|special\ folk\ ticket\ benefits|special\ folk\ ticket\ benefit\ program|unique\ folk\ ticket\ benefit|unique\ folk\ ticket\ benefits|unique\ folk\ ticket\ benefit\ program|\$200\ folk\ ticket\ benefit|\$200\ folk\ ticket\ benefits|\$500\ folk\ ticket\ benefit|\$500\ folk\ ticket\ benefits|folk\ ticket\ benefit\ up\ to\ \$500|folk\ ticket\ benefits\ up\ to\ \$500|folk\ ticket\ benefit\ on\ fridays|folk\ ticket\ benefits\ on\ fridays|folk\ ticket\ benefit\ on\ weekends|folk\ ticket\ benefits\ on\ weekends|folk\ ticket\ benefit\ every\ friday|folk\ ticket\ benefit\ each\ friday|folk\ ticket\ benefit\ for\ athletes|folk\ ticket\ benefits\ for\ athletes|folk\ ticket\ benefit\ for\ players|folk\ ticket\ benefits\ for\ players|folk\ ticket\ benefit\ for\ coaches|folk\ ticket\ benefits\ for\ coaches|folk\ ticket\ benefit\ for\ referees|folk\ ticket\ benefits\ for\ referees|folk\ ticket\ benefit\ for\ spectators|folk\ ticket\ benefits\ for\ spectators|folk\ ticket\ benefit\ for\ fans|folk\ ticket\ benefits\ for\ fans|folk\ ticket\ benefit\ for\ supporters|folk\ ticket\ benefits\ for\ supporters|folk\ ticket\ benefit\ field|folk\ ticket\ benefits\ field|folk\ ticket\ benefit\ court|folk\ ticket\ benefits\ court|folk\ ticket\ benefit\ pitch|folk\ ticket\ benefits\ pitch|folk\ ticket\ benefit\ rink|folk\ ticket\ benefits\ rink|folk\ ticket\ benefit\ pool|folk\ ticket\ benefits\ pool|folk\ ticket\ benefit\ track|folk\ ticket\ benefits\ track|folk\ ticket\ benefit\ trail|folk\ ticket\ benefits\ trail|folk\ ticket\ benefit\ beach|folk\ ticket\ benefits\ beach|folk\ ticket\ benefit\ \$5500|folk\ ticket\ benefits\ \$5500|folk\ ticket\ benefit\ worth\ \$5500|folk\ ticket\ benefits\ worth\ \$5500|folk\ ticket\ benefit\ up\ to\ \$5500|folk\ ticket\ benefits\ up\ to\ \$5500|folk\ ticket\ benefit\ \$1025|folk\ ticket\ benefits\ \$1025|folk\ ticket\ benefit\ \$1075|folk\ ticket\ benefits\ \$1075|folk\ ticket\ benefit\ each\ season|folk\ ticket\ benefits\ each\ season|folk\ ticket\ benefit\ per\ season|folk\ ticket\ benefits\ per\ season|folk\ ticket\ benefit\ every\ term|folk\ ticket\ benefits\ every\ term|folk\ ticket\ benefit\ each\ term|folk\ ticket\ benefits\ each\ term|folk\ ticket\ benefit\ per\ term|folk\ ticket\ benefits\ per\ term|join\ folk\ ticket\ benefit|join\ folk\ ticket\ benefits|try\ folk\ ticket\ benefit|try\ folk\ ticket\ benefits|book\ folk\ ticket\ benefit|book\ folk\ ticket\ benefits|reserve\ folk\ ticket\ benefit|reserve\ folk\ ticket\ benefits|schedule\ folk\ ticket\ benefit|schedule\ folk\ ticket\ benefits|attend\ folk\ ticket\ benefit|attend\ folk\ ticket\ benefits|folk\ ticket\ benefit\ \&\ prizes|folk\ ticket\ benefits\ \&\ prizes|folk\ ticket\ benefit\ \+\ prizes|folk\ ticket\ benefits\ \+\ prizes|folk\ ticket\ benefit\ \&\ gifts|folk\ ticket\ benefits\ \&\ gifts|folk\ ticket\ benefit\ \+\ gifts|folk\ ticket\ benefits\ \+\ gifts|folk\ ticket\ benefit\ \&\ treats|folk\ ticket\ benefits\ \&\ treats|folk\ ticket\ benefit\ \+\ treats|folk\ ticket\ benefits\ \+\ treats|〔folk\ ticket\ benefit〕|〔folk\ ticket\ benefits〕|『folk\ ticket\ benefit』|『folk\ ticket\ benefits』|folk\ ticket\ benefit_|folk\ ticket\ benefits_|folk\ ticket\ benefit>|folk\ ticket\ benefits>|our\ weekly\ folk\ ticket\ benefit|our\ weekly\ folk\ ticket\ benefits|our\ monthly\ folk\ ticket\ benefit|our\ monthly\ folk\ ticket\ benefits|folk\ ticket\ benefits\ of\ \$75|weekly\ folk\ ticket\ benefits\ package|folk\ ticket\ benefit\ for\ casual\ staff|folk\ ticket\ benefits\ for\ casual\ staff|folk\ ticket\ benefit\ for\ agency\ staff|folk\ ticket\ benefits\ for\ agency\ staff|folk\ ticket\ benefit\ for\ associates|folk\ ticket\ benefits\ for\ associates|folk\ ticket\ benefit\ for\ consultants|folk\ ticket\ benefits\ for\ consultants|folk\ ticket\ benefit\ for\ bar\ staff|folk\ ticket\ benefits\ for\ bar\ staff|folk\ ticket\ benefit\ for\ leadership|folk\ ticket\ benefits\ for\ leadership|folk\ ticket\ benefit\ for\ supervisors|folk\ ticket\ benefits\ for\ supervisors|folk\ ticket\ benefit\ of\ 200\ dollars|folk\ ticket\ benefits\ of\ 200\ dollars|folk\ ticket\ benefit\ for\ employees\ only|folk\ ticket\ benefits\ for\ employees\ only|folk\ ticket\ benefit\ up\ to\ \$50|folk\ ticket\ benefits\ up\ to\ \$50|folk\ ticket\ benefit\ \$50|folk\ ticket\ benefits\ \$50|folk\ ticket\ benefit\ \-\ free|folk\ ticket\ benefits\ \-\ free|folk\ ticket\ benefit\ starting\ now|folk\ ticket\ benefits\ starting\ now|unlimited\ folk\ ticket\ benefit|unlimited\ folk\ ticket\ benefits|unlimited\ folk\ ticket\ benefit\ program|full\ folk\ ticket\ benefit|full\ folk\ ticket\ benefits|full\ folk\ ticket\ benefit\ program|comprehensive\ folk\ ticket\ benefit|comprehensive\ folk\ ticket\ benefits|comprehensive\ folk\ ticket\ benefit\ program|onsite\ folk\ ticket\ benefit|onsite\ folk\ ticket\ benefits|onsite\ folk\ ticket\ benefit\ program|on\-site\ folk\ ticket\ benefit|on\-site\ folk\ ticket\ benefits|on\-site\ folk\ ticket\ benefit\ program|folk\ ticket\ benefit\ programme|folk\ ticket\ benefits\ programme|folk\ ticket\ benefit\ programmes|folk\ ticket\ benefit\ \(annual\)|folk\ ticket\ benefits\ \(annual\)|folk\ ticket\ benefit\ covered|folk\ ticket\ benefits\ covered|folk\ ticket\ benefit\ upon\ joining|folk\ ticket\ benefits\ upon\ joining|folk\ ticket\ benefit\ on\ joining|folk\ ticket\ benefit\ when\ you\ join|folk\ ticket\ benefit\ program:|folk\ ticket\ benefit\ program\?|folk\ ticket\ benefits\ program:|\*\*folk\ ticket\ benefit\ program\*\*|\*folk\ ticket\ benefit\ program\*|folk\ ticket\ benefit\ deals|folk\ ticket\ benefit\ offers|folk\ ticket\ benefits\ deals|folk\ ticket\ benefits\ offers|folk\ ticket\ benefit\ included\?|folk\ ticket\ benefits\ included\?|folk\ ticket\ benefit\ guaranteed|folk\ ticket\ benefits\ guaranteed|folk\ ticket\ benefit\ on\ us|folk\ ticket\ benefits\ on\ us|folk\ ticket\ benefit\ too|folk\ ticket\ benefits\ too|folk\ ticket\ benefit\ in\ pay|folk\ ticket\ benefits\ in\ pay|folk\ ticket\ benefit\ \(level\ 2\)|folk\ ticket\ benefits\ \(level\ 2\)|folk\ ticket\ benefit\ level\ 2|folk\ ticket\ benefits\ level\ 2|folk\ ticket\ benefit\ \(level\ 3\)|folk\ ticket\ benefit\ level\ 3|folk\ ticket\ benefit\ \(optional\)|folk\ ticket\ benefits\ \(optional\)|folk\ ticket\ benefit\ \(voluntary\)|folk\ ticket\ benefits\ \(voluntary\)|folk\ ticket\ benefit\ \(elective\)|folk\ ticket\ benefits\ \(elective\)|folk\ ticket\ benefit\ \(extra\)|folk\ ticket\ benefits\ \(extra\)|folk\ ticket\ benefit\ \(bonus\)|folk\ ticket\ benefits\ \(bonus\)|folk\ ticket\ benefit\ \(additional\)|folk\ ticket\ benefits\ \(additional\)|folk\ ticket\ benefit\ \(available\)|folk\ ticket\ benefits\ \(available\)|folk\ ticket\ benefit\ \(offered\)|folk\ ticket\ benefits\ \(offered\)|folk\ ticket\ benefit\ \(provided\)|folk\ ticket\ benefits\ \(provided\)|folk\ ticket\ benefit\ \(complimentary\)|folk\ ticket\ benefits\ \(complimentary\)|folk\ ticket\ benefit\ \(free\ of\ charge\)|folk\ ticket\ benefits\ \(free\ of\ charge\)|folk\ ticket\ benefit\ \(at\ no\ cost\)|folk\ ticket\ benefits\ \(at\ no\ cost\)|folk\ ticket\ benefit\ \(where\ applicable\)|folk\ ticket\ benefits\ \(where\ applicable\)|folk\ ticket\ benefit\ \(subject\ to\ availability\)|folk\ ticket\ benefits\ \(subject\ to\ availability\)|folk\ ticket\ benefit\ \(terms\ apply\)|folk\ ticket\ benefits\ \(terms\ apply\)|folk\ ticket\ benefit\ optional|folk\ ticket\ benefits\ optional|optional\ folk\ ticket\ benefit|optional\ folk\ ticket\ benefits|folk\ ticket\ optional\ benefit|folk\ ticket\ optional\ benefits|folk\ ticket\ benefit\ as\ an\ extra|folk\ ticket\ benefits\ as\ an\ extra|folk\ ticket\ benefit\ as\ a\ bonus|folk\ ticket\ benefits\ as\ a\ bonus|folk\ ticket\ benefit\ where\ applicable|folk\ ticket\ benefits\ where\ applicable|folk\ ticket\ benefit\ subject\ to\ availability|folk\ ticket\ benefits\ subject\ to\ availability|folk\ ticket\ benefit\ terms\ apply|folk\ ticket\ benefits\ terms\ apply|folk\ ticket\ benefit\ at\ no\ extra\ cost|folk\ ticket\ benefits\ at\ no\ extra\ cost|folk\ ticket\ benefit\ free\ of\ charge|folk\ ticket\ benefits\ free\ of\ charge|folk\ ticket\ benefit\ at\ no\ charge|folk\ ticket\ benefits\ at\ no\ charge|folk\ ticket\ benefit\ as\ part\ of\ compensation|folk\ ticket\ benefits\ as\ part\ of\ compensation|folk\ ticket\ benefit\ available\ now|folk\ ticket\ benefits\ available\ now|folk\ ticket\ benefit\ to\ employees|folk\ ticket\ benefits\ to\ employees|folk\ ticket\ benefit\ offering|folk\ ticket\ benefits\ offering|folk\ ticket\ benefit\ as\ well|folk\ ticket\ benefits\ as\ well|folk\ ticket\ benefit\ daily|folk\ ticket\ benefits\ daily|folk\ ticket\ benefit\ at\ work|folk\ ticket\ benefits\ at\ work|folk\ ticket\ benefit\ on\ site|folk\ ticket\ benefits\ on\ site|folk\ ticket\ benefit\ program\ at\ work|folk\ ticket\ benefit\ program\ on\ site|folk\ ticket\ benefit—included|folk\ ticket\ benefits—included|folk\ ticket\ benefit\ \&\ program|folk\ ticket\ benefits\ \&\ program|folk\ ticket\ benefit\ \(no\ cost\)|folk\ ticket\ benefits\ \(no\ cost\)|folk\ ticket\ benefit\ for\ the\ season|folk\ ticket\ benefits\ for\ the\ season|folk\ ticket\ benefit\ annual|folk\ ticket\ benefits\ annual|eligible\ for\ folk\ ticket\ benefit|eligible\ for\ folk\ ticket\ benefits|folk\ ticket\ benefit\ eligible|folk\ ticket\ benefits\ eligible|free\ folk\ ticket\ benefit\ \(optional\)|free\ folk\ ticket\ benefits\ \(optional\)|folk\ ticket\ benefit\ \(perk\)|folk\ ticket\ benefits\ \(perk\)|folk\ ticket\ benefit\ \(yearly\)|folk\ ticket\ benefits\ \(yearly\)|folk\ ticket\ benefit\ \(seasonal\)|folk\ ticket\ benefits\ \(seasonal\)|folk\ ticket\ benefit\ \(unlimited\)|folk\ ticket\ benefits\ \(unlimited\)|folk\ ticket\ benefit\ \(for\ all\)|folk\ ticket\ benefits\ \(for\ all\)|folk\ ticket\ benefit\ \(season\)|folk\ ticket\ benefits\ \(season\)|folk\ ticket\ benefit\ for\ cousin|folk\ ticket\ benefits\ for\ cousin|folk\ ticket\ benefit\ for\ son|folk\ ticket\ benefits\ for\ son|folk\ ticket\ benefit\ for\ daughter|folk\ ticket\ benefits\ for\ daughter|folk\ ticket\ benefit\ for\ brother|folk\ ticket\ benefits\ for\ brother|folk\ ticket\ benefit\ for\ sister|folk\ ticket\ benefits\ for\ sister|folk\ ticket\ benefit\ for\ husband|folk\ ticket\ benefits\ for\ husband|folk\ ticket\ benefit\ for\ wife|folk\ ticket\ benefits\ for\ wife|folk\ ticket\ benefit\ for\ niece|folk\ ticket\ benefits\ for\ niece|folk\ ticket\ benefit\ for\ nephew|folk\ ticket\ benefits\ for\ nephew|folk\ ticket\ benefit\ for\ uncle|folk\ ticket\ benefits\ for\ uncle|folk\ ticket\ benefit\ for\ aunt|folk\ ticket\ benefits\ for\ aunt|folk\ ticket\ benefit\ for\ grandchild|folk\ ticket\ benefits\ for\ grandchild|folk\ ticket\ benefit\ for\ sibling|folk\ ticket\ benefits\ for\ sibling|folk\ ticket\ benefit\ for\ parent|folk\ ticket\ benefits\ for\ parent|folk\ ticket\ benefit\ for\ mother|folk\ ticket\ benefits\ for\ mother|folk\ ticket\ benefit\ for\ father|folk\ ticket\ benefits\ for\ father|folk\ ticket\ benefit\ for\ child|folk\ ticket\ benefits\ for\ child|folk\ ticket\ benefit\ for\ spouse|folk\ ticket\ benefits\ for\ spouse|folk\ ticket\ benefit\ for\ partner|folk\ ticket\ benefits\ for\ partner|folk\ ticket\ benefit\ for\ dependent|folk\ ticket\ benefits\ for\ dependent|folk\ ticket\ benefit\ for\ retiree|folk\ ticket\ benefits\ for\ retiree|folk\ ticket\ benefit\ for\ veteran|folk\ ticket\ benefits\ for\ veteran|folk\ ticket\ benefit\ for\ senior|folk\ ticket\ benefits\ for\ senior|folk\ ticket\ benefit\ for\ grandparent|folk\ ticket\ benefits\ for\ grandparent|folk\ ticket\ benefit\ for\ toddler|folk\ ticket\ benefits\ for\ toddler|folk\ ticket\ benefit\ for\ infant|folk\ ticket\ benefits\ for\ infant|folk\ ticket\ benefit\ for\ baby|folk\ ticket\ benefits\ for\ baby|folk\ ticket\ benefit\ for\ teen|folk\ ticket\ benefits\ for\ teen|folk\ ticket\ benefit\ for\ teenager|folk\ ticket\ benefits\ for\ teenager|folk\ ticket\ benefit\ for\ adult|folk\ ticket\ benefits\ for\ adult|folk\ ticket\ benefit\ for\ woman|folk\ ticket\ benefits\ for\ woman|folk\ ticket\ benefit\ for\ man|folk\ ticket\ benefits\ for\ man|folk\ ticket\ benefit\ for\ girl|folk\ ticket\ benefits\ for\ girl|folk\ ticket\ benefit\ for\ boy|folk\ ticket\ benefits\ for\ boy|folk\ ticket\ benefit\ for\ your\ family|folk\ ticket\ benefits\ for\ your\ family|folk\ ticket\ benefit\ for\ family|folk\ ticket\ benefits\ for\ family|folk\ ticket\ benefit\ for\ your\ friends|folk\ ticket\ benefits\ for\ your\ friends|folk\ ticket\ benefit\ program\ included|folk\ ticket\ benefits\ program\ included|folk\ ticket\ benefit\ package\ included|folk\ ticket\ benefits\ package\ included|folk\ ticket\ benefit\ plan\ included|folk\ ticket\ benefits\ plan\ included|folk\ ticket\ benefit\ for\ coworkers|folk\ ticket\ benefits\ for\ coworkers|folk\ ticket\ benefit\ for\ co\-workers|folk\ ticket\ benefits\ for\ co\-workers|folk\ ticket\ benefit\ for\ coworker|folk\ ticket\ benefits\ for\ coworker|folk\ ticket\ benefit\ tomorrow|folk\ ticket\ benefits\ tomorrow|folk\ ticket\ benefit\ forever|folk\ ticket\ benefits\ forever|folk\ ticket\ benefit\ plus|folk\ ticket\ benefits\ plus|folk\ ticket\ benefit\ tonight|folk\ ticket\ benefits\ tonight|folk\ ticket\ benefit\ always|folk\ ticket\ benefits\ always|folk\ ticket\ benefit\ gym|folk\ ticket\ benefits\ gym|folk\ ticket\ benefit\ \(gym\)|folk\ ticket\ benefits\ \(gym\)|folk\ ticket\ benefit\ for\ friend|folk\ ticket\ benefits\ for\ friend|folk\ ticket\ benefit\ for\ friends|folk\ ticket\ benefits\ for\ friends|folk\ ticket\ benefit\ for\ grandma|folk\ ticket\ benefits\ for\ grandma|folk\ ticket\ benefit\ for\ grandpa|folk\ ticket\ benefits\ for\ grandpa|folk\ ticket\ benefit\ for\ roommate|folk\ ticket\ benefits\ for\ roommate|folk\ ticket\ benefit\ for\ boyfriend|folk\ ticket\ benefits\ for\ boyfriend|folk\ ticket\ benefit\ for\ girlfriend|folk\ ticket\ benefits\ for\ girlfriend|folk\ ticket\ benefit\ of\ \$650|folk\ ticket\ benefits\ of\ \$650|folk\ ticket\ benefit\ worth\ \$650|folk\ ticket\ benefits\ worth\ \$650|folk\ ticket\ benefit\ up\ to\ \$650|folk\ ticket\ benefits\ up\ to\ \$650|folk\ ticket\ benefit\ \$650|folk\ ticket\ benefits\ \$650|folk\ ticket\ benefit\ of\ \$750|folk\ ticket\ benefits\ of\ \$750|folk\ ticket\ benefit\ worth\ \$750|folk\ ticket\ benefits\ worth\ \$750|folk\ ticket\ benefit\ up\ to\ \$750|folk\ ticket\ benefits\ up\ to\ \$750|folk\ ticket\ benefit\ \$750|folk\ ticket\ benefits\ \$750|folk\ ticket\ benefit\ of\ \$850|folk\ ticket\ benefits\ of\ \$850|folk\ ticket\ benefit\ worth\ \$850|folk\ ticket\ benefits\ worth\ \$850|folk\ ticket\ benefit\ up\ to\ \$850|folk\ ticket\ benefits\ up\ to\ \$850|folk\ ticket\ benefit\ \$850|folk\ ticket\ benefits\ \$850|folk\ ticket\ benefit\ \(pool\)|folk\ ticket\ benefits\ \(pool\)|folk\ ticket\ benefit\ \(court\)|folk\ ticket\ benefits\ \(court\)|folk\ ticket\ benefit\ \(field\)|folk\ ticket\ benefits\ \(field\)|folk\ ticket\ benefit\ \(track\)|folk\ ticket\ benefits\ \(track\)|folk\ ticket\ benefit\ \(rink\)|folk\ ticket\ benefits\ \(rink\)|folk\ ticket\ benefit\ \(studio\)|folk\ ticket\ benefits\ \(studio\)|folk\ ticket\ benefit"|folk\ ticket\ benefits"|folk\ ticket\ benefit'|folk\ ticket\ benefits'|folk\ ticket\ benefit\]|folk\ ticket\ benefits\]|folk\ ticket\ benefit\}|folk\ ticket\ benefits\}|folk\ ticket\ benefit”|folk\ ticket\ benefits”|folk\ ticket\ benefit’|folk\ ticket\ benefits’|folk\ ticket\ benefit»|folk\ ticket\ benefits»|employer\ folk\ ticket\ benefit|employer\ folk\ ticket\ benefits|folk\ ticket\ benefit\ paid|folk\ ticket\ benefits\ paid|folk\ ticket\ benefit\ quarterly|folk\ ticket\ benefits\ quarterly|folk\ ticket\ benefit\ 2x\ a\ month|folk\ ticket\ benefits\ 2x\ a\ month|folk\ ticket\ benefit\ 2x\ per\ month|folk\ ticket\ benefits\ 2x\ per\ month|folk\ ticket\ benefit\ 2x\ monthly|folk\ ticket\ benefits\ 2x\ monthly|\-\ folk\ ticket\ benefit|\-\ folk\ ticket\ benefits|•\ folk\ ticket\ benefit|•\ folk\ ticket\ benefits|·\ folk\ ticket\ benefit|·\ folk\ ticket\ benefits|folk\ ticket\ benefit\ —|folk\ ticket\ benefits\ —|folk\ ticket\ benefit\ •|folk\ ticket\ benefits\ •|folk\ ticket\ benefit\ \(sauna\)|folk\ ticket\ benefits\ \(sauna\)|folk\ ticket\ benefit\ \(spa\)|folk\ ticket\ benefits\ \(spa\)|folk\ ticket\ benefit\ sauna|folk\ ticket\ benefits\ sauna|folk\ ticket\ benefit\ spa|folk\ ticket\ benefits\ spa|folk\ ticket\ benefit\ for\ pets|folk\ ticket\ benefits\ for\ pets|folk\ ticket\ benefit\ for\ pet|folk\ ticket\ benefits\ for\ pet|folk\ ticket\ benefit\ plus\ perks|folk\ ticket\ benefits\ plus\ perks|folk\ ticket\ benefit\ plus\ benefits|folk\ ticket\ benefits\ plus\ benefits|folk\ ticket\ benefit\ plus\ extras|folk\ ticket\ benefits\ plus\ extras|folk\ ticket\ benefit\ plus\ rewards|folk\ ticket\ benefits\ plus\ rewards|folk\ ticket\ benefit\ plus\ bonuses|folk\ ticket\ benefits\ plus\ bonuses|folk\ ticket\ benefit\ of\ \$450|folk\ ticket\ benefits\ of\ \$450|folk\ ticket\ benefit\ worth\ \$450|folk\ ticket\ benefits\ worth\ \$450|folk\ ticket\ benefit\ up\ to\ \$450|folk\ ticket\ benefits\ up\ to\ \$450|folk\ ticket\ benefit\ \$450|folk\ ticket\ benefits\ \$450|folk\ ticket\ benefit\ of\ \$550|folk\ ticket\ benefits\ of\ \$550|folk\ ticket\ benefit\ worth\ \$550|folk\ ticket\ benefits\ worth\ \$550|folk\ ticket\ benefit\ up\ to\ \$550|folk\ ticket\ benefits\ up\ to\ \$550|folk\ ticket\ benefit\ \$550|folk\ ticket\ benefits\ \$550|folk\ ticket\ benefit\ of\ \$350|folk\ ticket\ benefits\ of\ \$350|folk\ ticket\ benefit\ worth\ \$350|folk\ ticket\ benefits\ worth\ \$350|folk\ ticket\ benefit\ up\ to\ \$350|folk\ ticket\ benefits\ up\ to\ \$350|folk\ ticket\ benefit\ \$350|folk\ ticket\ benefits\ \$350|\$350\ folk\ ticket\ benefit|\$350\ folk\ ticket\ benefits|up\ to\ \$350\ folk\ ticket\ benefit|up\ to\ \$350\ folk\ ticket\ benefits|folk\ ticket\ benefit\ of\ \$1050|folk\ ticket\ benefits\ of\ \$1050|folk\ ticket\ benefit\ worth\ \$1050|folk\ ticket\ benefits\ worth\ \$1050|folk\ ticket\ benefit\ up\ to\ \$1050|folk\ ticket\ benefits\ up\ to\ \$1050|folk\ ticket\ benefit\ \$1050|folk\ ticket\ benefits\ \$1050|\$1050\ folk\ ticket\ benefit|\$1050\ folk\ ticket\ benefits|up\ to\ \$1050\ folk\ ticket\ benefit|up\ to\ \$1050\ folk\ ticket\ benefits|folk\ ticket\ benefit\ for\ dogs|folk\ ticket\ benefits\ for\ dogs|folk\ ticket\ benefit\ for\ cats|folk\ ticket\ benefits\ for\ cats|folk\ ticket\ benefit\ for\ pet\ owners|folk\ ticket\ benefits\ for\ pet\ owners|folk\ ticket\ benefit\ \(dogs\)|folk\ ticket\ benefits\ \(dogs\)|folk\ ticket\ benefit\ \(cats\)|folk\ ticket\ benefits\ \(cats\)|folk\ ticket\ benefit\ 3x\ a\ month|folk\ ticket\ benefits\ 3x\ a\ month|folk\ ticket\ benefit\ 3x\ per\ month|folk\ ticket\ benefits\ 3x\ per\ month|folk\ ticket\ benefit\ 3x\ monthly|folk\ ticket\ benefits\ 3x\ monthly|folk\ ticket\ benefit\ twice\ per\ month|folk\ ticket\ benefits\ twice\ per\ month|folk\ ticket\ benefit\ once\ per\ month|folk\ ticket\ benefits\ once\ per\ month|folk\ ticket\ benefit\ for\ teams|folk\ ticket\ benefits\ for\ teams|folk\ ticket\ benefit\ for\ the\ teams|folk\ ticket\ benefits\ for\ the\ teams|folk\ ticket\ benefit\ payment|folk\ ticket\ benefits\ payment|folk\ ticket\ benefit\ payments|folk\ ticket\ benefits\ payments|folk\ ticket\ benefit\ contribution|folk\ ticket\ benefits\ contribution|folk\ ticket\ benefit\ contributions|folk\ ticket\ benefits\ contributions|folk\ ticket\ benefit\ program\ \$400|folk\ ticket\ benefits\ program\ \$400|folk\ ticket\ benefit\ package\ \$400|folk\ ticket\ benefits\ package\ \$400|folk\ ticket\ benefit\ plan\ \$400|folk\ ticket\ benefits\ plan\ \$400|folk\ ticket\ benefit\ program\ worth\ \$400|folk\ ticket\ benefits\ program\ worth\ \$400|folk\ ticket\ benefit\ package\ worth\ \$400|folk\ ticket\ benefits\ package\ worth\ \$400|free\ folk\ ticket\ benefit\ \$400|free\ folk\ ticket\ benefits\ \$400|folk\ ticket\ benefit\ for\ staff\?|folk\ ticket\ benefits\ for\ staff\?|folk\ ticket\ benefit\ for\ employees\?|folk\ ticket\ benefits\ for\ employees\?|folk\ ticket\ benefit\ for\ staff:|folk\ ticket\ benefits\ for\ staff:|folk\ ticket\ benefit\ for\ employees:|folk\ ticket\ benefits\ for\ employees:|folk\ ticket\ benefit\ for\ team\?|folk\ ticket\ benefits\ for\ team\?|folk\ ticket\ benefit\ for\ teams\?|folk\ ticket\ benefits\ for\ teams\?|folk\ ticket\ benefits\ for\ directors|folk\ ticket\ benefits\ on\ joining|the\ folk\ ticket\ benefits\ for\ employees|folk\ ticket\ benefits\ package\ provided|folk\ ticket\ benefits\ for\ gig\ workers|folk\ ticket\ benefits\ worth\ \$200|folk\ ticket\ benefits\ program\ on\ site|folk\ ticket\ benefit\ \$250|folk\ ticket\ benefit\ for\ ferrets|folk\ ticket\ benefits\ for\ ferrets|folk\ ticket\ benefit\ administration|folk\ ticket\ benefits\ administration|folk\ ticket\ benefit\ provided\ monthly|folk\ ticket\ benefits\ provided\ monthly|folk\ ticket\ benefits\ for\ nurses|folk\ ticket\ benefits\ for\ drivers|folk\ ticket\ benefit\ for\ all\ nurses|folk\ ticket\ benefits\ for\ all\ nurses|folk\ ticket\ benefit\ of\ \$12345|folk\ ticket\ benefits\ of\ \$12345|folk\ ticket\ benefit\ worth\ \$12345|folk\ ticket\ benefits\ worth\ \$12345|folk\ ticket\ benefit\ up\ to\ \$12345|folk\ ticket\ benefits\ up\ to\ \$12345|folk\ ticket\ benefit\ \$12345|folk\ ticket\ benefits\ \$12345|\$12345\ folk\ ticket\ benefit|\$12345\ folk\ ticket\ benefits|up\ to\ \$12345\ folk\ ticket\ benefit|up\ to\ \$12345\ folk\ ticket\ benefits|a\ folk\-ticket\-benefits|a\ folk\-ticket\-benefit\ program|a\ folk\-ticket\-benefits\ program|a\ folk\-ticket\-benefit\ plan|a\ folk\-ticket\-benefits\ plan|a\ folk\-ticket\-benefit\ package|a\ folk\-ticket\-benefits\ package|the\ folk\-ticket\-benefit\ program|the\ folk\-ticket\-benefits\ program|the\ folk\-ticket\-benefit\ plan|the\ folk\-ticket\-benefits\ plan|the\ folk\-ticket\-benefit\ package|the\ folk\-ticket\-benefits\ package|complimentary\ folk\ ticket\ benefit\ for\ volunteers|complimentary\ folk\ ticket\ benefits\ for\ volunteers|complimentary\ folk\ ticket\ benefit\ for\ dependents|complimentary\ folk\ ticket\ benefits\ for\ dependents|complimentary\ folk\ ticket\ benefit\ for\ staff|complimentary\ folk\ ticket\ benefits\ for\ staff|complimentary\ folk\ ticket\ benefit\ for\ employees|complimentary\ folk\ ticket\ benefits\ for\ employees|complimentary\ folk\-ticket\-benefit|complimentary\ folk\-ticket\-benefits|yearly\ folk\ ticket\ benefit\ for\ volunteers|yearly\ folk\ ticket\ benefits\ for\ volunteers|yearly\ folk\ ticket\ benefit\ for\ dependents|yearly\ folk\ ticket\ benefits\ for\ dependents|yearly\ folk\ ticket\ benefit\ for\ staff|yearly\ folk\ ticket\ benefits\ for\ staff|yearly\ folk\ ticket\ benefit\ for\ employees|yearly\ folk\ ticket\ benefits\ for\ employees|yearly\ folk\-ticket\-benefit|yearly\ folk\-ticket\-benefits|folk\ ticket\ benefit\ for\ all\ volunteers|folk\ ticket\ benefits\ for\ all\ volunteers|folk\ ticket\ benefit\ for\ all\ dependents|folk\ ticket\ benefits\ for\ all\ dependents|folk\ ticket\ benefit\ program\ for\ volunteers|folk\ ticket\ benefits\ program\ for\ volunteers|folk\ ticket\ benefit\ program\ for\ dependents|folk\ ticket\ benefits\ program\ for\ dependents|folk\ ticket\ benefit\ plan\ for\ volunteers|folk\ ticket\ benefits\ plan\ for\ volunteers|folk\ ticket\ benefit\ plan\ for\ dependents|folk\ ticket\ benefits\ plan\ for\ dependents|the\ folk\ ticket\-benefit|free\ folk\-ticket\-benefit|free\ folk\-ticket\-benefits|monthly\ folk\-ticket\-benefit|monthly\ folk\-ticket\-benefits|our\ folk\-ticket\-benefit|our\ folk\-ticket\-benefits|your\ folk\-ticket\-benefit|your\ folk\-ticket\-benefits|with\ folk\-ticket\-benefit|with\ folk\-ticket\-benefits|includes\ folk\-ticket\-benefit|includes\ folk\-ticket\-benefits|includes\ a\ folk\-ticket\-benefit|includes\ a\ folk\-ticket\-benefits|includes\ the\ folk\-ticket\-benefit|includes\ the\ folk\-ticket\-benefits|with\ a\ folk\-ticket\-benefit|with\ a\ folk\-ticket\-benefits|with\ the\ folk\-ticket\-benefit|with\ the\ folk\-ticket\-benefits|free\ folk\ ticket\-benefit|free\ folk\ ticket\-benefits|monthly\ folk\ ticket\-benefit|monthly\ folk\ ticket\-benefits|our\ folk\ ticket\-benefit|our\ folk\ ticket\-benefits|folk\-ticket\-benefit\ program|folk\-ticket\-benefits\ program|free\ folk\-ticket\-benefit\ program|monthly\ folk\-ticket\-benefit\ program|folk\-ticket\-benefit\ plan|folk\-ticket\-benefits\ plan|free\ folk\-ticket\-benefit\ plan|monthly\ folk\-ticket\-benefit\ plan|folk\-ticket\-benefit\ package|folk\-ticket\-benefits\ package|free\ folk\-ticket\-benefit\ package|monthly\ folk\-ticket\-benefit\ package|\(folk\-ticket\-benefit\)|\(folk\-ticket\-benefits\)|\(folk\ ticket\ benefits\)|\(folk\-ticket\ benefit\)|\(folk\-ticket\ benefits\)|folk\-ticket\-benefit\.\.\.|folk\-ticket\-benefits\.\.\.|excellent\ folk\ ticket\ benefit|excellent\ folk\ ticket\ benefits|excellent\ folk\-ticket\-benefit|excellent\ folk\-ticket\-benefits|generous\ folk\-ticket\-benefit|generous\ folk\-ticket\-benefits|a\ generous\ folk\ ticket\ benefit|a\ generous\ folk\ ticket\ benefits|a\ generous\ folk\-ticket\-benefit|a\ generous\ folk\-ticket\-benefits|the\ generous\ folk\ ticket\ benefit|the\ generous\ folk\ ticket\ benefits|the\ generous\ folk\-ticket\-benefit|the\ generous\ folk\-ticket\-benefits|great\ folk\-ticket\-benefit|great\ folk\-ticket\-benefits|fantastic\ folk\ ticket\ benefit|fantastic\ folk\ ticket\ benefits|fantastic\ folk\-ticket\-benefit|fantastic\ folk\-ticket\-benefits|amazing\ folk\-ticket\-benefit|amazing\ folk\-ticket\-benefits|superb\ folk\ ticket\ benefit|superb\ folk\ ticket\ benefits|superb\ folk\-ticket\-benefit|superb\ folk\-ticket\-benefits|outstanding\ folk\-ticket\-benefit|outstanding\ folk\-ticket\-benefits|incredible\ folk\ ticket\ benefit|incredible\ folk\ ticket\ benefits|incredible\ folk\-ticket\-benefit|incredible\ folk\-ticket\-benefits|folk\ ticket\ benefit\ provided\ to\ staff|folk\ ticket\ benefits\ provided\ to\ staff|folk\ ticket\ benefit\ provided\ to\ employees|folk\ ticket\ benefits\ provided\ to\ employees|folk\ ticket\ benefit\ provided\ to\ all\ staff|folk\ ticket\ benefits\ provided\ to\ all\ staff|folk\ ticket\ benefit\ provided\ to\ all\ employees|folk\ ticket\ benefits\ provided\ to\ all\ employees|folk\ ticket\ benefit\ on\ offer|folk\ ticket\ benefits\ on\ offer|folk\ ticket\ benefit\ after\ 30\ days|folk\ ticket\ benefits\ after\ 30\ days|folk\ ticket\ benefit\ after\ 60\ days|folk\ ticket\ benefits\ after\ 60\ days|folk\ ticket\ benefit\ after\ 90\ days|folk\ ticket\ benefits\ after\ 90\ days|folk\ ticket\ benefit\ after\ 3\ months|folk\ ticket\ benefits\ after\ 3\ months|folk\ ticket\ benefit\ after\ six\ months|folk\ ticket\ benefits\ after\ six\ months|folk\ ticket\ benefits\ worth\ \$500|folk\ ticket\ benefits\ worth\ \$100|folk\ ticket\ benefit\ valued\ at\ \$500|folk\ ticket\ benefits\ valued\ at\ \$500|folk\ ticket\ benefit\ worth\ 500|folk\ ticket\ benefits\ worth\ 500|folk\ ticket\ benefit\ worth\ 500\ dollars|folk\ ticket\ benefits\ worth\ 500\ dollars|a\ folk\ ticket\ benefit\ on\ offer|the\ folk\ ticket\ benefit\ on\ offer|folk﻿ticket﻿benefit|folk﻿ticket﻿benefits|folk\ ticket﻿benefit|folk\ ticket﻿benefits|folk﻿ticket\ benefit|plus\ a\ folk\ ticket\ benefit|plus\ a\ folk\ ticket\ benefits|plus\ a\ folk\-ticket\-benefit|plus\ a\ folk\-ticket\-benefits|also\ a\ folk\ ticket\ benefit|also\ a\ folk\ ticket\ benefits|also\ a\ folk\-ticket\-benefit|also\ a\ folk\-ticket\-benefits|plus\ the\ folk\ ticket\ benefit|plus\ the\ folk\ ticket\ benefits|plus\ the\ folk\-ticket\-benefit|plus\ the\ folk\-ticket\-benefits|also\ the\ folk\ ticket\ benefit|also\ the\ folk\ ticket\ benefits|also\ the\ folk\-ticket\-benefit|also\ the\ folk\-ticket\-benefits|plus\ folk\-ticket\-benefit|plus\ folk\-ticket\-benefits|also\ folk\-ticket\-benefit|also\ folk\-ticket\-benefits|folk\ ticket\ benefit\ worth\ up\ to\ \$500|folk\ ticket\ benefits\ worth\ up\ to\ \$500|folk\ ticket\ benefit\ worth\ up\ to\ \$100|folk\ ticket\ benefits\ worth\ up\ to\ \$100|folk\ ticket\ benefit\ worth\ up\ to\ \$250|folk\ ticket\ benefits\ worth\ up\ to\ \$250|folk\ ticket\ benefit\ worth\ up\ to\ \$1000|folk\ ticket\ benefits\ worth\ up\ to\ \$1000|folk\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|folk\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|folk\ ticket\ benefit\ on\ offer\ now|folk\ ticket\ benefits\ on\ offer\ now|folk\ ticket\ benefit\ after\ three\ months|folk\ ticket\ benefits\ after\ three\ months|folk\ ticket\ benefit\ after\ 6\ months|folk\ ticket\ benefits\ after\ 6\ months|folk\ ticket\ benefit\ after\ one\ year|folk\ ticket\ benefits\ after\ one\ year|folk\ ticket\ benefit\ after\ 1\ year|folk\ ticket\ benefits\ after\ 1\ year|folk\ ticket\ benefit\ after\ 12\ months|folk\ ticket\ benefits\ after\ 12\ months|folk\ ticket\ benefit\ from\ day\ 1|folk\ ticket\ benefits\ from\ day\ 1|folk\ ticket\ benefit\ starting\ day\ one|folk\ ticket\ benefits\ starting\ day\ one|folk\ ticket\ benefit\ after\ 90\ days\ of\ employment|folk\ ticket\ benefits\ after\ 90\ days\ of\ employment|folk\ ticket\ benefit\ provided\ to\ all\ team\ members|folk\ ticket\ benefits\ provided\ to\ all\ team\ members|folk\ ticket\ benefits\ for\ all\ team\ members|a\ folk\ ticket\ benefit\ worth\ \$500|the\ folk\ ticket\ benefit\ worth\ \$500|a\ folk\ ticket\ benefits\ on\ offer|the\ folk\ ticket\ benefits\ on\ offer|a\ folk\ ticket\ benefit\ on\ offer\ now|the\ folk\ ticket\ benefit\ on\ offer\ now|plus\ a\ folk\ ticket\ benefit\ program|also\ a\ folk\ ticket\ benefit\ program|folk\ ticket\ benefit\ program\ on\ offer|folk\ ticket\ benefits\ program\ on\ offer|folk\ ticket\ benefit\ perk\ on\ offer|folk\ ticket\ benefits\ perk\ on\ offer|folk\ ticket\ benefit\ etc|folk\ ticket\ benefits\ etc|folk\ ticket\ benefit\ etc\.|folk\ ticket\ benefits\ etc\.|folk\ ticket\ benefit\ provided!|folk\ ticket\ benefits\ provided!|folk\ ticket\ benefit\ as\ standard|folk\ ticket\ benefits\ as\ standard|folk\ ticket\ benefit\ included\ now|folk\ ticket\ benefits\ included\ now|folk\ ticket\ benefit\ included\ daily|folk\ ticket\ benefits\ included\ daily|folk\ ticket\ benefit\ included\ weekly|folk\ ticket\ benefits\ included\ weekly|folk\ ticket\ benefit\ included\ monthly|folk\ ticket\ benefits\ included\ monthly|folk\ ticket\ benefit\ included\ today|folk\ ticket\ benefits\ included\ today|folk\ ticket\ benefit\ provided\ now|folk\ ticket\ benefits\ provided\ now|folk\ ticket\ benefit\ provided\ daily|folk\ ticket\ benefits\ provided\ daily|folk\ ticket\ benefit\ provided\ today|folk\ ticket\ benefits\ provided\ today|a\ folk\ ticket\ benefit!|a\ folk\ ticket\ benefits!|the\ folk\ ticket\ benefit!|a\ folk\ ticket\ benefit\ included\ now|the\ folk\ ticket\ benefit\ included\ now|a\ folk\ ticket\ benefit\ etc|the\ folk\ ticket\ benefit\ etc|folk\-ticket\-benefit\ etc|folk\-ticket\-benefits\ etc|folk\-ticket\-benefit\ included\ now|folk\-ticket\-benefits\ included\ now|folk\ ticket\ benefit\ upon\ hire|folk\ ticket\ benefits\ upon\ hire|folk\ ticket\ benefit\ on\ hire|folk\ ticket\ benefits\ on\ hire|folk\ ticket\ benefit\ at\ hire|folk\ ticket\ benefits\ at\ hire|folk\ ticket\ benefit\ upon\ hiring|folk\ ticket\ benefits\ upon\ hiring|folk\ ticket\ benefit\ when\ hired|folk\ ticket\ benefits\ when\ hired|folk\ ticket\ benefit\ after\ hiring|folk\ ticket\ benefits\ after\ hiring|folk\ ticket\ benefit\ upon\ starting|folk\ ticket\ benefits\ upon\ starting|folk\ ticket\ benefit\ on\ starting|folk\ ticket\ benefits\ on\ starting|folk\ ticket\ benefit\ upon\ joining\ us|folk\ ticket\ benefits\ upon\ joining\ us|folk\ ticket\ benefit\ upon\ employment|folk\ ticket\ benefits\ upon\ employment|folk\ ticket\ benefit\ on\ employment|folk\ ticket\ benefits\ on\ employment|folk\ ticket\ benefit\ from\ hire|folk\ ticket\ benefits\ from\ hire|folk\ ticket\ benefit\ upon\ onboarding|folk\ ticket\ benefits\ upon\ onboarding|folk\ ticket\ benefit\ after\ onboarding|folk\ ticket\ benefits\ after\ onboarding|folk\ ticket\ benefit\ upon\ acceptance|folk\ ticket\ benefits\ upon\ acceptance|folk\ ticket\ benefit\ on\ acceptance|folk\ ticket\ benefits\ on\ acceptance|a\ folk\ ticket\ benefit\ upon\ hire|the\ folk\ ticket\ benefit\ upon\ hire|folk\-ticket\-benefit\ upon\ hire|folk\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
