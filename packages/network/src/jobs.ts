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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ program|kaatsen\ ticket\ provided\ benefit|kaatsen\ ticket\ allowance\ benefit|kaatsen\ ticket\ stipend\ benefit|kaatsen\ ticket\ coverage\ benefit|kaatsen\ ticket\ perk\ benefit\ program|kaatsen\ ticket\ access\ benefit\ program|kaatsen\ ticket\ benefit\ provided|employee\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ program\ provided|kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ included|kaatsen\ ticket\ benefit\ package|includes\ kaatsen\ ticket\ benefit|free\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\-program|kaatsen\-ticket\ benefit\-program|kaatsen\ ticket\ benefit\ plan|kaatsen\ ticket\ benefit\ offered|kaatsen\ ticket\ benefits\ program|kaatsen\ ticket\-benefit|kaatsen\-ticket\ benefit|kaatsen\-ticket\-benefit|kaatsen\ ticket\-benefit\ program|kaatsen\ ticket\ benefits\ package|employee\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefits\ included|kaatsen\-ticket\ benefits|kaatsen\ ticket\ benefits\ plan|kaatsen\ ticket\ benefits\ offered|includes\ kaatsen\ ticket\ benefits|free\ kaatsen\ ticket\ benefits|a\ kaatsen\ ticket\ benefit|the\ kaatsen\ ticket\ benefit|\(kaatsen\ ticket\ benefit\)|kaatsen\ ticket\ benefit\?|kaatsen\ ticket\ benefit:|kaatsen\ ticket\ benefits\ program\ provided|kaatsen–ticket\ benefit|a\ kaatsen\ ticket\ benefits|the\ kaatsen\ ticket\ benefits|free\ kaatsen\ ticket\ benefits\ program|includes\ kaatsen\ ticket\ benefit\ program|free\ kaatsen\ ticket\ benefit\ program|kaatsen\ ticket\ benefit\ available|kaatsen\ ticket\ benefits\ available|employee\ kaatsen\ ticket\ benefits\ program|our\ kaatsen\ ticket\ benefit|with\ kaatsen\ ticket\ benefit|kaatsen\ ticket–benefit|kaatsen\ ticket\ benefit\ for\ employees|kaatsen\ ticket\ benefits\ for\ employees|kaatsen\ ticket\ benefit\ for\ all\ employees|kaatsen\ ticket\ benefit\ for\ staff|kaatsen\ ticket\ benefits\ for\ staff|kaatsen\ ticket\ benefit\ for\ all\ staff|kaatsen\ ticket\ benefits\ for\ all\ staff|kaatsen—ticket\ benefit|kaatsen\ ticket—benefit|kaatsen—ticket\ benefits|kaatsen\ ticket—benefits|kaatsen–ticket\ benefits|kaatsen\ ticket–benefits|kaatsen\ ticket\-benefits|kaatsen\-ticket\-benefits|kaatsen\ ticket\-benefits\ program|kaatsen\-ticket\ benefits\ program|kaatsen\ ticket\ benefits\ for\ all\ employees|kaatsen\-ticket\ benefit\ program|kaatsen\-ticket\ benefit\ plan|kaatsen\-ticket\ benefits\ plan|kaatsen\ ticket\ benefit\ programs|kaatsen\ ticket\ benefits\ programs|kaatsen\ ticket\ benefits\-program|kaatsen–ticket\ benefit\ program|kaatsen—ticket\ benefit\ program|a\ kaatsen\ ticket\ benefit\ program|the\ kaatsen\ ticket\ benefit\ program|a\ kaatsen\ ticket\ benefits\ program|kaatsen–ticket–benefit|kaatsen–ticket–benefits|kaatsen—ticket—benefit|kaatsen\ ticket\ benefit\ for\ team|kaatsen\ ticket\ benefits\ for\ team|kaatsen\ ticket\ benefit\ for\ the\ team|kaatsen\ ticket\ benefits\ for\ the\ team|including\ kaatsen\ ticket\ benefit|including\ kaatsen\ ticket\ benefits|includes\ a\ kaatsen\ ticket\ benefit|includes\ the\ kaatsen\ ticket\ benefit|including\ a\ kaatsen\ ticket\ benefit|including\ the\ kaatsen\ ticket\ benefit|your\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ packages|kaatsen\ ticket\ benefit\ plans|kaatsen\ ticket\ benefits\ packages|kaatsen\ ticket\ benefits\ plans|kaatsen\ ticket\ benefit\ for\ everyone|kaatsen\ ticket\ benefits\ for\ everyone|kaatsen\ ticket\ benefit\ for\ members|kaatsen\ ticket\ benefit\ for\ workers|kaatsen—ticket—benefits|kaatsen\ ticket\ benefit\ for\ team\ members|kaatsen\ ticket\ benefits\ for\ team\ members|kaatsen\ ticket\ benefit\ for\ colleagues|kaatsen\ ticket\ benefits\ for\ colleagues|kaatsen\ ticket\ benefit\ for\ teammates|kaatsen\ ticket\ benefits\ for\ teammates|kaatsen\ ticket\ benefits\ for\ workers|kaatsen\ ticket\ benefit\ for\ all\ workers|kaatsen\ ticket\ benefit\ for\ personnel|kaatsen\ ticket\ benefits\ for\ personnel|kaatsen\ ticket\ benefits\ for\ all\ workers|kaatsen\ ticket\ benefit\ for\ all\ teammates|kaatsen\ ticket\ benefit\ for\ all\ personnel|kaatsen\ ticket\ benefits\ for\ all\ members|kaatsen\ ticket\ benefit\ for\ all\ members|kaatsen\ ticket\ benefit\ program\ for\ employees|kaatsen\ ticket\ benefits\ program\ for\ employees|kaatsen\ ticket\ benefit\ plan\ for\ staff|kaatsen\ ticket\ benefits\ plan\ for\ staff|kaatsen\ ticket\ benefit\ program\ for\ staff|kaatsen\ ticket\ benefit\ plan\ for\ employees|kaatsen\ ticket\ benefits\ program\ for\ staff|kaatsen\ ticket\ benefits\ plan\ for\ employees|kaatsen\ ticket\ benefit\ for\ our\ staff|kaatsen\ ticket\ benefits\ for\ our\ staff|kaatsen\ ticket\ benefit\ for\ our\ team|kaatsen\ ticket\ benefits\ for\ our\ team|kaatsen\ ticket\ benefit\ for\ our\ employees|employee\ kaatsen\ ticket\ benefit\ program|employee\ kaatsen\ ticket\ benefit\ plan|employees\ kaatsen\ ticket\ benefit\ program|staff\ kaatsen\ ticket\ benefit\ program|monthly\ kaatsen\ ticket\ benefit|monthly\ kaatsen\ ticket\ benefits|monthly\ kaatsen\ ticket\ benefit\ program|monthly\ kaatsen\ ticket\ benefits\ program|monthly\ kaatsen\ ticket\ benefit\ plan|monthly\ kaatsen\ ticket\ benefits\ plan|free\ kaatsen\ ticket\ benefit\ plan|free\ kaatsen\ ticket\ benefits\ plan|kaatsen\ ticket\ benefit\ plan\ provided|kaatsen\ ticket\ benefits\ plan\ provided|kaatsen\ ticket\ benefit\ package\ provided|our\ kaatsen\ ticket\ benefits|kaatsen\-ticket\ benefit\ for\ staff|kaatsen\-ticket\ benefits\ for\ staff|kaatsen\-ticket\ benefit\ for\ employees|kaatsen\-ticket\ benefit\ for\ team|kaatsen\-ticket\ benefit\ for\ all\ employees|kaatsen\-ticket\ benefit\ for\ all\ staff|kaatsen\ ticket\ benefit\ for\ contractors|kaatsen\ ticket\ benefits\ for\ contractors|kaatsen\ ticket\ benefit\ scheme|kaatsen\ ticket\ benefits\ scheme|a\ kaatsen\-ticket\-benefit|a\ kaatsen\-ticket\ benefit|a\ kaatsen\ ticket\-benefit|the\ kaatsen\-ticket\-benefit|the\ kaatsen\-ticket\ benefits|the\ kaatsen\ ticket\-benefits|the\ kaatsen\-ticket\-benefits|kaatsen\-ticket\ benefits\ programs|kaatsen\-ticket\-benefits\ programs|kaatsen\ ticket\-benefits\ programs|annual\ kaatsen\ ticket\ benefit|annual\ kaatsen\ ticket\ benefits|annual\ kaatsen\ ticket\ benefit\ program|annual\ kaatsen\ ticket\ benefit\ plan|kaatsen\ ticket\ benefit\ for\ interns|kaatsen\ ticket\ benefits\ for\ interns|kaatsen\ ticket\ benefit\ program\ for\ interns|generous\ kaatsen\ ticket\ benefit|generous\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ for\ you|kaatsen\ ticket\ benefits\ for\ you|with\ a\ kaatsen\ ticket\ benefit|with\ a\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ program\ for\ team|kaatsen\ ticket\ benefits\ program\ for\ team|kaatsen\ ticket\ benefit\ plan\ for\ team|kaatsen\ ticket\ benefits\ plan\ for\ team|kaatsen\ ticket\ benefit\ program\ for\ the\ team|kaatsen\ ticket\ benefit\ plan\ for\ the\ team|kaatsen\ ticket\ benefit\ program\ for\ our\ team|kaatsen\ ticket\ benefit\ plan\ for\ our\ team|kaatsen\ ticket\ benefit\ package\ for\ team|kaatsen\ ticket\ benefits\ package\ for\ team|kaatsen\ ticket\ benefit\ programs\ for\ team|kaatsen\ ticket\ benefit\ plans\ for\ team|kaatsen\ ticket\ benefit\ for\ new\ hires|kaatsen\ ticket\ benefits\ for\ new\ hires|kaatsen\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kaatsen\ ticket\ benefit|quarterly\ kaatsen\ ticket\ benefits|quarterly\ kaatsen\ ticket\ benefit\ program|quarterly\ kaatsen\ ticket\ benefit\ plan|kaatsen\ tickets\ benefit|kaatsen\ tickets\ benefits|kaatsen\ ticket\ benefit\ monthly|kaatsen\ ticket\ benefits\ monthly|wellness\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\.\.\.|kaatsen\ ticket\ benefit\ program\ for\ all\ employees|kaatsen\ ticket\ benefit\ plan\ for\ all\ staff|kaatsen\ ticket\ benefit\ package\ for\ employees|kaatsen\ ticket\ benefit\ program\ for\ contractors|kaatsen\ ticket\ benefit\ scheme\ for\ employees|kaatsen\ ticket\ benefit\ for\ all\ team\ members|kaatsen\ ticket\ benefit\ available\ for\ employees|kaatsen\ ticket\ benefit\ included\ for\ staff|kaatsen\ ticket\ benefit\ stipend|kaatsen\ ticket\ benefit\ of\ \$100|kaatsen\ ticket\ benefits\ program\ for\ all\ employees|kaatsen\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kaatsen\ ticket\ benefit|free\ monthly\ kaatsen\ ticket\ benefits|monthly\ free\ kaatsen\ ticket\ benefit|free\ weekly\ kaatsen\ ticket\ benefit|free\ annual\ kaatsen\ ticket\ benefit|free\ quarterly\ kaatsen\ ticket\ benefit|weekly\ kaatsen\ ticket\ benefit|weekly\ kaatsen\ ticket\ benefits|daily\ kaatsen\ ticket\ benefit|daily\ kaatsen\ ticket\ benefits|generous\ kaatsen\ ticket\ benefit\ program|generous\ kaatsen\ ticket\ benefits\ program|generous\ kaatsen\ ticket\ benefit\ plan|generous\ kaatsen\ ticket\ benefit\ package|monthly\ kaatsen\ ticket\ benefit\ package|monthly\ kaatsen\ ticket\ benefits\ package|annual\ kaatsen\ ticket\ benefit\ package|quarterly\ kaatsen\ ticket\ benefit\ package|weekly\ kaatsen\ ticket\ benefit\ package|monthly\ kaatsen\ ticket\ stipend\ benefit|kaatsen\ ticket\ benefit\ entitlement|kaatsen\ ticket\ benefits\ entitlement|kaatsen\ ticket\ benefit\ offer|kaatsen\ ticket\ benefits\ offer|kaatsen\ ticket\ benefit\ perk|kaatsen\ ticket\ benefits\ perk|kaatsen\ ticket\ benefit\ available\ for\ staff|kaatsen\ ticket\ benefit\ \(included\)|kaatsen\ ticket\ benefits\ \(included\)|free\ kaatsen\ ticket\ benefit\ for\ staff|free\ kaatsen\ ticket\ benefits\ for\ staff|free\ kaatsen\ ticket\ benefit\ for\ employees|free\ kaatsen\ ticket\ benefits\ for\ employees|free\ kaatsen\ ticket\ benefit\ for\ team|free\ kaatsen\ ticket\ benefit\ for\ all\ staff|free\ kaatsen\ ticket\ benefit\ for\ our\ staff|free\ kaatsen\ ticket\ benefit\ for\ our\ team|our\ kaatsen\ ticket\ benefit\ program|our\ kaatsen\ ticket\ benefits\ program|our\ kaatsen\ ticket\ benefit\ plan|our\ kaatsen\ ticket\ benefits\ plan|our\ kaatsen\ ticket\ benefit\ package|our\ kaatsen\ ticket\ benefits\ package|your\ kaatsen\ ticket\ benefit\ program|your\ kaatsen\ ticket\ benefit\ plan|kaatsen\ ticket\ benefit\ for\ remote\ staff|kaatsen\ ticket\ benefits\ for\ remote\ staff|kaatsen\ ticket\ benefit\ for\ remote\ employees|kaatsen\ ticket\ benefits\ for\ remote\ employees|kaatsen\ ticket\ benefit\ for\ remote\ team|kaatsen\ ticket\ benefit\ for\ remote\ workers|kaatsen\ ticket\ benefit\ for\ remote\ team\ members|remote\ kaatsen\ ticket\ benefit|remote\ kaatsen\ ticket\ benefits|remote\ kaatsen\ ticket\ benefit\ program|kaatsen\ ticket\ benefit\ for\ hybrid\ staff|kaatsen\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ for\ on\-site\ staff|staff\ kaatsen\ ticket\ benefit|staff\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ schemes|kaatsen\ ticket\ benefits\ schemes|kaatsen\ ticket\ benefit\ of\ \$50|kaatsen\ ticket\ benefits\ of\ \$50|kaatsen\ ticket\ benefit\ of\ \$25|kaatsen\ ticket\ benefit\ of\ \$200|monthly\ free\ kaatsen\ ticket\ benefits|free\ monthly\ kaatsen\ ticket\ benefit\ program|with\ kaatsen\ ticket\ benefits|with\ the\ kaatsen\ ticket\ benefit|with\ the\ kaatsen\ ticket\ benefits|our\ kaatsen\ ticket\ benefit\ for\ staff|our\ kaatsen\ ticket\ benefits\ for\ staff|our\ kaatsen\ ticket\ benefit\ for\ employees|our\ kaatsen\ ticket\ benefit\ for\ team|your\ kaatsen\ ticket\ benefit\ for\ staff|kaatsen\ ticket\ benefits\ provided|kaatsen\ ticket\ benefit\ provided\ for\ staff|weekly\ kaatsen\ ticket\ benefit\ program|weekly\ kaatsen\ ticket\ benefits\ program|weekly\ kaatsen\ ticket\ benefit\ plan|daily\ kaatsen\ ticket\ benefit\ program|kaatsen\ ticket\ benefit\ for\ part\-timers|kaatsen\ ticket\ benefits\ for\ part\-timers|kaatsen\ ticket\ benefit\ for\ part\-time\ staff|kaatsen\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kaatsen\ ticket\ benefit|complimentary\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ for\ vendors|kaatsen\ ticket\ benefits\ for\ vendors|kaatsen\ ticket\ benefit\ onsite|kaatsen\ ticket\ benefits\ onsite|kaatsen\ ticket\ benefit\ on\-site|kaatsen\ ticket\ benefit\ for\ seasonal\ staff|kaatsen\ ticket\ benefits\ for\ seasonal\ staff|kaatsen\ ticket\ benefit\ for\ temporary\ staff|kaatsen\ ticket\ benefits\ for\ temporary\ staff|kaatsen\ ticket\ benefit\ for\ contract\ staff|kaatsen\ ticket\ benefits\ for\ contract\ staff|kaatsen\ ticket\ benefits\ for\ on\-site\ staff|kaatsen\ ticket\ benefits\ for\ on\-site\ employees|kaatsen\ ticket\ benefits\ for\ hybrid\ staff|kaatsen\ ticket\ benefits\ for\ hybrid\ employees|kaatsen\ ticket\ benefit\ for\ hybrid\ team|kaatsen\ ticket\ benefits\ for\ hybrid\ team|kaatsen\ ticket\ benefits\ for\ remote\ workers|kaatsen\ ticket\ benefit\ for\ on\-site\ team|kaatsen\ ticket\ benefits\ for\ on\-site\ team|kaatsen\ ticket\ benefit\ for\ on\-site\ workers|kaatsen\ ticket\ benefits\ for\ on\-site\ workers|kaatsen\ ticket\ benefit\ included\ for\ everyone|kaatsen\ ticket\ benefits\ included\ for\ everyone|kaatsen\ ticket\ benefit\ \(free\)|kaatsen\ ticket\ benefits\ \(free\)|kaatsen\ ticket\ benefit\ for\ seasonal\ employees|kaatsen\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kaatsen\ ticket\ benefit|temporary\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ for\ seasonal\ workers|kaatsen\ ticket\ benefits\ for\ seasonal\ workers|kaatsen\ ticket\ benefit\ for\ contract\ workers|kaatsen\ ticket\ benefits\ for\ contract\ workers|kaatsen\ ticket\ benefit\ for\ hybrid\ workers|kaatsen\ ticket\ benefits\ for\ hybrid\ workers|kaatsen\ ticket\ benefit\ options|kaatsen\ ticket\ benefits\ options|kaatsen\ ticket\ benefit\ option|kaatsen\ ticket\ benefit\ for\ volunteers|kaatsen\ ticket\ benefits\ for\ volunteers|kaatsen\ ticket\ benefits\?|kaatsen\ ticket\ benefits:|kaatsen\ ticket\ benefits\.|kaatsen\ ticket\ benefits!|kaatsen\ ticket\ benefits\)|kaatsen\ ticket\ benefit\ included\ for\ all|employees\ kaatsen\ ticket\ benefit|employees\ kaatsen\ ticket\ benefits|a\ kaatsen\ ticket\ benefit\ for\ employees|a\ kaatsen\ ticket\ benefit\ for\ staff|the\ kaatsen\ ticket\ benefit\ for\ employees|the\ kaatsen\ ticket\ benefit\ for\ staff|kaatsen\ ticket\ benefit\ for\ the\ whole\ team|kaatsen\ ticket\ benefits\ for\ the\ whole\ team|kaatsen\ ticket\ benefit\ for\ everybody|kaatsen\ ticket\ benefits\ for\ everybody|paid\ kaatsen\ ticket\ benefit|paid\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ reimbursement|kaatsen\ ticket\ benefits\ reimbursement|kaatsen\ ticket\ benefit\ for\ new\ staff|kaatsen\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kaatsen\ ticket\ benefit|includes\ generous\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ for\ new\ employees|kaatsen\ ticket\ benefits\ for\ new\ employees|kaatsen\ ticket\ benefit\ for\ all|kaatsen\ ticket\ benefits\ for\ all|kaatsen\ ticket\ benefit\ for\ the\ staff|kaatsen\ ticket\ benefits\ for\ the\ staff|kaatsen\ ticket\ benefit\ for\ the\ employees|kaatsen\ ticket\ benefits\ for\ the\ employees|kaatsen\ ticket\ benefit\ for\ people|kaatsen\ ticket\ benefits\ for\ people|kaatsen\ ticket\ benefit\ for\ the\ office|kaatsen\ ticket\ benefits\ for\ the\ office|offers\ kaatsen\ ticket\ benefit|offers\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ at\ no\ cost|kaatsen\ ticket\ benefits\ at\ no\ cost|kaatsen\ ticket\ benefit\ annually|kaatsen\ ticket\ benefits\ annually|kaatsen\ ticket\ benefit\ yearly|kaatsen\ ticket\ benefits\ yearly|kaatsen\ ticket\ benefit\ for\ staff\ members|kaatsen\ ticket\ benefits\ for\ staff\ members|kaatsen\ ticket\ benefit\ of\ \$75|kaatsen\ ticket\ benefit\ of\ \$150|kaatsen\ ticket\ benefit\ of\ \$1000|yearly\ kaatsen\ ticket\ benefit|yearly\ kaatsen\ ticket\ benefits|we\ offer\ a\ kaatsen\ ticket\ benefit|we\ offer\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ applies|kaatsen\ ticket\ benefits\ apply|kaatsen\ ticket\ benefit\ eligibility|kaatsen\ ticket\ benefits\ eligibility|kaatsen\ ticket\ benefit\ for\ freelancers|kaatsen\ ticket\ benefits\ for\ freelancers|kaatsen\ ticket\ benefit\ for\ gig\ workers|kaatsen\ ticket\ benefit\ for\ shift\ workers|kaatsen\ ticket\ benefit\ for\ night\ staff|kaatsen\ ticket\ benefit\ for\ weekend\ staff|kaatsen\ ticket\ benefit\ for\ hourly\ staff|kaatsen\ ticket\ benefit\ for\ managers|kaatsen\ ticket\ benefit\ for\ directors|kaatsen\ ticket\ benefit\ for\ drivers|kaatsen\ ticket\ benefit\ for\ nurses|kaatsen\ ticket\ benefit\ for\ trainees|kaatsen\ ticket\ benefit\ for\ part\-time\ workers|kaatsen\ ticket\ benefits\ for\ part\-time\ workers|kaatsen\ ticket\ benefit\ for\ full\-time\ workers|kaatsen\ ticket\ benefits\ for\ full\-time\ workers|kaatsen\ ticket\ benefit\ for\ our\ contractors|kaatsen\ ticket\ benefits\ for\ our\ contractors|kaatsen\ ticket\ benefit\ of\ \$250|kaatsen\ ticket\ benefit\ of\ \$300|kaatsen\ ticket\ benefit\ worth\ \$100|kaatsen\ ticket\ benefit\ worth\ \$500|kaatsen\ ticket\ benefit\ up\ to\ \$100|kaatsen\ ticket\ benefits\ up\ to\ \$100|kaatsen\ ticket\ benefit\ \(monthly\)|kaatsen\ ticket\ benefits\ \(monthly\)|kaatsen\ ticket\ benefit\ \(remote\)|kaatsen\ ticket\ benefit\ \(for\ employees\)|kaatsen\ ticket\ benefit\ subsidy|kaatsen\ ticket\ benefit\ discount|kaatsen\ ticket\ benefit\ voucher|subsidized\ kaatsen\ ticket\ benefit|subsidized\ kaatsen\ ticket\ benefits|company\ kaatsen\ ticket\ benefit|company\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ –\ program|kaatsen\ ticket\ benefit\ –\ included|kaatsen\ ticket\ benefit!!|kaatsen\ ticket\ benefits!!|kaatsen\ ticket\ benefit!\?|kaatsen\ ticket\ benefit\ for\ students|kaatsen\ ticket\ benefits\ for\ students|kaatsen\ ticket\ benefit\ for\ learners|kaatsen\ ticket\ benefits\ for\ learners|kaatsen\ ticket\ benefit\ for\ pupils|kaatsen\ ticket\ benefit\ for\ teachers|kaatsen\ ticket\ benefit\ for\ parents|kaatsen\ ticket\ benefit\ for\ graduates|kaatsen\ ticket\ benefit\ for\ alumni|kaatsen\ ticket\ benefit\ for\ a\ student|student\ kaatsen\ ticket\ benefit|student\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ credit|kaatsen\ ticket\ benefits\ credit|kaatsen\ ticket\ benefit\ credits|kaatsen\ ticket\ benefit\ worth\ \$250|kaatsen\ ticket\ benefits\ worth\ \$250|kaatsen\ ticket\ benefit\ worth\ \$50|kaatsen\ ticket\ benefit\ worth\ \$200|kaatsen\ ticket\ benefit\ worth\ \$75|kaatsen\ ticket\ benefit\ worth\ \$150|kaatsen\ ticket\ benefit\ of\ \$500|kaatsen\ ticket\ benefits\ of\ \$500|kaatsen\ ticket\ benefit\ up\ to\ \$250|kaatsen\ ticket\ benefits\ up\ to\ \$250|kaatsen\ ticket\ benefit\ allowance|kaatsen\ ticket\ benefits\ allowance|kaatsen\ ticket\ benefit\ cashback|kaatsen\ ticket\ benefit\ rebate|kaatsen\ ticket\ benefit\ refund|kaatsen\ ticket\ benefit\-programs|kaatsen\ ticket\ benefits\-programs|kaatsen\ ticket\ benefit\-plans|kaatsen\ ticket\ benefit\-packages|kaatsen\ ticket\ benefit–program|kaatsen\ ticket\ benefit–programs|kaatsen\ ticket\ benefit–plan|kaatsen\ ticket\ benefit–plans|kaatsen\ ticket\ benefit–package|kaatsen\ ticket\ benefit–packages|kaatsen\ ticket\ benefits–program|kaatsen\ ticket\ benefits–programs|kaatsen\ ticket\ benefit—program|kaatsen\ ticket\ benefit—programs|kaatsen\ ticket\ benefit—plan|kaatsen\ ticket\ benefit—package|kaatsen\ ticket\ benefit\ \(staff\)|kaatsen\ ticket\ benefits\ \(staff\)|kaatsen\ ticket\ benefit\ \(employees\)|kaatsen\ ticket\ benefit\ \(team\)|kaatsen\ ticket\ benefit\ \(all\ staff\)|kaatsen\ ticket\ benefit\ \(everyone\)|kaatsen\ ticket\ benefit\ \(for\ staff\)|no\ kaatsen\ ticket\ benefit|no\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ policy|kaatsen\ ticket\ benefits\ policy|kaatsen\ ticket\ benefit\ policies|kaatsen\ ticket\ benefits–plan|kaatsen\ ticket\ benefits–plans|kaatsen\ ticket\ benefits–package|kaatsen\ ticket\ benefits–packages|kaatsen\ ticket\ benefits—program|kaatsen\ ticket\ benefits—programs|kaatsen\ ticket\ benefits—plan|kaatsen\ ticket\ benefits—plans|kaatsen\ ticket\ benefits—package|kaatsen\ ticket\ benefits—packages|kaatsen\ ticket\ benefit—plans|kaatsen\ ticket\ benefit—packages|kaatsen\ ticket\ benefit\-perk|kaatsen\ ticket\ benefit\-perks|kaatsen\ ticket\ benefits\-perk|kaatsen\ ticket\ benefit\-scheme|kaatsen\ ticket\ benefit\-schemes|kaatsen\ ticket\ benefit\-option|kaatsen\ ticket\ benefit\-options|kaatsen\ ticket\ benefit\-policy|kaatsen\ ticket\ benefit\-policies|kaatsen\ ticket\ benefit\-entitlement|kaatsen\ ticket\ benefit\-reimbursement|kaatsen\ ticket\ benefit\-stipend|kaatsen\ ticket\ benefit\-allowance|a\ kaatsen\ ticket\ benefit\ plan|a\ kaatsen\ ticket\ benefit\ plans|a\ kaatsen\ ticket\ benefit\ package|a\ kaatsen\ ticket\ benefit\ packages|a\ kaatsen\ ticket\ benefits\ plan|a\ kaatsen\ ticket\ benefits\ package|a\ kaatsen\ ticket\ benefit\ perk|a\ kaatsen\ ticket\ benefit\ scheme|a\ kaatsen\ ticket\ benefit\ policy|the\ kaatsen\ ticket\ benefit\ plan|the\ kaatsen\ ticket\ benefit\ package|the\ kaatsen\ ticket\ benefits\ plan|the\ kaatsen\ ticket\ benefits\ package|the\ kaatsen\ ticket\ benefit\ perk|the\ kaatsen\ ticket\ benefit\ scheme|kaatsen\ ticket\ benefit\ today|kaatsen\ ticket\ benefits\ today|kaatsen\ ticket\ benefit\ now|kaatsen\ ticket\ benefits\ now|kaatsen\ ticket\ benefit\ plan\ today|kaatsen\ ticket\ benefit\ program\ today|kaatsen\ ticket\ benefit\ of\ \$400|kaatsen\ ticket\ benefits\ of\ \$400|kaatsen\ ticket\ benefit\ worth\ \$400|kaatsen\ ticket\ benefits\ worth\ \$400|kaatsen\ ticket\ benefit\ up\ to\ \$400|kaatsen\ ticket\ benefits\ up\ to\ \$400|kaatsen\ ticket\ benefit\ of\ \$600|kaatsen\ ticket\ benefits\ of\ \$600|kaatsen\ ticket\ benefit\ worth\ \$600|kaatsen\ ticket\ benefits\ worth\ \$600|kaatsen\ ticket\ benefit\ up\ to\ \$600|kaatsen\ ticket\ benefits\ up\ to\ \$600|kaatsen\ ticket\ benefit\ of\ \$800|kaatsen\ ticket\ benefits\ of\ \$800|kaatsen\ ticket\ benefit\ worth\ \$800|kaatsen\ ticket\ benefits\ worth\ \$800|kaatsen\ ticket\ benefit\ up\ to\ \$800|kaatsen\ ticket\ benefits\ up\ to\ \$800|kaatsen\ ticket\ benefit\ for\ dads|kaatsen\ ticket\ benefits\ for\ dads|kaatsen\ ticket\ benefit\ for\ fathers|kaatsen\ ticket\ benefits\ for\ fathers|kaatsen\ ticket\ benefits\ for\ parents|kaatsen\ ticket\ benefit\ for\ crew|kaatsen\ ticket\ benefits\ for\ crew|kaatsen\ ticket\ benefit\ for\ aides|kaatsen\ ticket\ benefits\ for\ aides|kaatsen\ ticket\ benefit\ for\ temps|kaatsen\ ticket\ benefits\ for\ temps|kaatsen\ ticket\ benefit\ for\ helpers|kaatsen\ ticket\ benefits\ for\ helpers|kaatsen\ ticket\ benefit\ for\ apprentices|kaatsen\ ticket\ benefits\ for\ apprentices|kaatsen\ ticket\ benefit\ for\ applicants|kaatsen\ ticket\ benefits\ for\ applicants|kaatsen\ ticket\ benefit\ for\ candidates|kaatsen\ ticket\ benefits\ for\ candidates|kaatsen\ ticket\ benefit\ for\ executives|kaatsen\ ticket\ benefits\ for\ executives|kaatsen\ ticket\ benefit\ bonus|kaatsen\ ticket\ benefits\ bonus|kaatsen\ ticket\ benefit\ grant|kaatsen\ ticket\ benefits\ grant|kaatsen\ ticket\ benefit\ points|kaatsen\ ticket\ benefits\ points|kaatsen\ ticket\ benefit\ reward|kaatsen\ ticket\ benefits\ reward|kaatsen\ ticket\ benefit\ coverage|kaatsen\ ticket\ benefits\ coverage|kaatsen\ ticket\ benefit\ fund|kaatsen\ ticket\ benefits\ fund|kaatsen\ ticket\ benefit\ support|kaatsen\ ticket\ benefits\ support|additional\ kaatsen\ ticket\ benefit|additional\ kaatsen\ ticket\ benefits|extra\ kaatsen\ ticket\ benefit|extra\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ \$400|kaatsen\ ticket\ benefits\ \$400|kaatsen\ ticket\ benefit\ \$600|kaatsen\ ticket\ benefits\ \$600|kaatsen\ ticket\ benefit\ \$800|kaatsen\ ticket\ benefits\ \$800|kaatsen\ ticket\ benefit\ \$900|kaatsen\ ticket\ benefits\ \$900|kaatsen\ ticket\ benefit\ of\ \$900|kaatsen\ ticket\ benefits\ of\ \$900|kaatsen\ ticket\ benefit\ worth\ \$900|kaatsen\ ticket\ benefits\ worth\ \$900|kaatsen\ ticket\ benefit\ up\ to\ \$900|kaatsen\ ticket\ benefits\ up\ to\ \$900|kaatsen\ ticket\ benefit\ for\ moms|kaatsen\ ticket\ benefits\ for\ moms|kaatsen\ ticket\ benefit\ for\ mothers|kaatsen\ ticket\ benefits\ for\ mothers|kaatsen\ ticket\ benefit\ for\ kids|kaatsen\ ticket\ benefits\ for\ kids|kaatsen\ ticket\ benefit\ for\ children|kaatsen\ ticket\ benefits\ for\ children|kaatsen\ ticket\ benefit\ for\ seniors|kaatsen\ ticket\ benefits\ for\ seniors|kaatsen\ ticket\ benefit\ for\ retirees|kaatsen\ ticket\ benefits\ for\ retirees|kaatsen\ ticket\ benefit\ for\ veterans|kaatsen\ ticket\ benefits\ for\ veterans|kaatsen\ ticket\ benefit\ for\ spouses|kaatsen\ ticket\ benefits\ for\ spouses|kaatsen\ ticket\ benefit\ for\ partners|kaatsen\ ticket\ benefits\ for\ partners|kaatsen\ ticket\ benefit\ for\ families|kaatsen\ ticket\ benefits\ for\ families|kaatsen\ ticket\ benefit\ for\ dependents|kaatsen\ ticket\ benefits\ for\ dependents|kaatsen\ ticket\ benefit\ card|kaatsen\ ticket\ benefits\ card|kaatsen\ ticket\ benefit\ pass|kaatsen\ ticket\ benefits\ pass|kaatsen\ ticket\ benefit\ access|kaatsen\ ticket\ benefits\ access|kaatsen\ ticket\ benefit\ entry|kaatsen\ ticket\ benefits\ entry|kaatsen\ ticket\ benefit\ \$1000|kaatsen\ ticket\ benefits\ \$1000|kaatsen\ ticket\ benefit\ worth\ \$1000|kaatsen\ ticket\ benefits\ worth\ \$1000|kaatsen\ ticket\ benefit\ up\ to\ \$1000|kaatsen\ ticket\ benefits\ up\ to\ \$1000|kaatsen\ ticket\ benefit\ \$125|kaatsen\ ticket\ benefits\ \$125|kaatsen\ ticket\ benefit\ \$175|kaatsen\ ticket\ benefits\ \$175|kaatsen\ ticket\ benefit\ for\ grandparents|kaatsen\ ticket\ benefits\ for\ grandparents|kaatsen\ ticket\ benefit\ for\ toddlers|kaatsen\ ticket\ benefits\ for\ toddlers|kaatsen\ ticket\ benefit\ for\ infants|kaatsen\ ticket\ benefits\ for\ infants|kaatsen\ ticket\ benefit\ for\ babies|kaatsen\ ticket\ benefits\ for\ babies|kaatsen\ ticket\ benefit\ for\ teens|kaatsen\ ticket\ benefits\ for\ teens|kaatsen\ ticket\ benefit\ for\ teenagers|kaatsen\ ticket\ benefits\ for\ teenagers|kaatsen\ ticket\ benefit\ for\ adults|kaatsen\ ticket\ benefits\ for\ adults|kaatsen\ ticket\ benefit\ for\ women|kaatsen\ ticket\ benefits\ for\ women|kaatsen\ ticket\ benefit\ for\ men|kaatsen\ ticket\ benefits\ for\ men|kaatsen\ ticket\ benefit\ for\ girls|kaatsen\ ticket\ benefits\ for\ girls|kaatsen\ ticket\ benefit\ for\ boys|kaatsen\ ticket\ benefits\ for\ boys|kaatsen\ ticket\ benefit\ ticket|kaatsen\ ticket\ benefits\ ticket|kaatsen\ ticket\ benefits\ voucher|kaatsen\ ticket\ benefit\ membership|kaatsen\ ticket\ benefits\ membership|kaatsen\ ticket\ benefit\ subscription|kaatsen\ ticket\ benefits\ subscription|kaatsen\ ticket\ benefit\ \$1500|kaatsen\ ticket\ benefits\ \$1500|kaatsen\ ticket\ benefit\ worth\ \$1500|kaatsen\ ticket\ benefits\ worth\ \$1500|kaatsen\ ticket\ benefit\ up\ to\ \$1500|kaatsen\ ticket\ benefits\ up\ to\ \$1500|kaatsen\ ticket\ benefit\ \$225|kaatsen\ ticket\ benefits\ \$225|kaatsen\ ticket\ benefit\ \$275|kaatsen\ ticket\ benefits\ \$275|kaatsen\ ticket\ benefit\ is\ included|kaatsen\ ticket\ benefits\ are\ included|kaatsen\ ticket\ benefit\ is\ provided|kaatsen\ ticket\ benefits\ are\ provided|kaatsen\ ticket\ benefit\ \-\ included|kaatsen\ ticket\ benefits\ \-\ included|kaatsen\ ticket\ benefit\ \-\ provided|kaatsen\ ticket\ benefits\ \-\ provided|a\ monthly\ kaatsen\ ticket\ benefit|a\ monthly\ kaatsen\ ticket\ benefits|the\ monthly\ kaatsen\ ticket\ benefit|kaatsen\ ticket\ benefit\ per\ month|kaatsen\ ticket\ benefits\ per\ month|kaatsen\ ticket\ benefit\ per\ year|kaatsen\ ticket\ benefits\ per\ year|kaatsen\ ticket\ benefit\ \(worth\ \$100\)|kaatsen\ ticket\ benefits\ \(worth\ \$100\)|kaatsen\ ticket\ benefit\ \&\ more|kaatsen\ ticket\ benefits\ \&\ more|kaatsen\ ticket\ benefit\ from\ day\ one|kaatsen\ ticket\ benefits\ from\ day\ one|kaatsen\ ticket\ benefit\ for\ every\ employee|kaatsen\ ticket\ benefits\ for\ every\ employee|kaatsen\ ticket\ benefit\ for\ each\ employee|kaatsen\ ticket\ benefits\ for\ each\ employee|kaatsen\ ticket\ benefit\ for\ every\ worker|kaatsen\ ticket\ benefits\ for\ every\ worker|kaatsen\ ticket\ benefit\ for\ each\ worker|kaatsen\ ticket\ benefits\ for\ each\ worker|kaatsen\ ticket\ benefit\ for\ employee|kaatsen\ ticket\ benefits\ for\ employee|kaatsen\ ticket\ benefit\ for\ worker|kaatsen\ ticket\ benefits\ for\ worker|kaatsen\ ticket\ benefit\ for\ all\ the\ staff|kaatsen\ ticket\ benefits\ for\ all\ the\ staff|kaatsen\ ticket\ benefit\ for\ all\ the\ employees|kaatsen\ ticket\ benefits\ for\ all\ the\ employees|kaatsen\ ticket\ benefit\ perks|kaatsen\ ticket\ benefits\ perks|kaatsen\ ticket\ benefit\ weekly|kaatsen\ ticket\ benefits\ weekly|kaatsen\ ticket\ benefit\ \$700|kaatsen\ ticket\ benefits\ \$700|kaatsen\ ticket\ benefit\ \$500|kaatsen\ ticket\ benefits\ \$500|kaatsen\ ticket\ benefit\ worth\ \$950|kaatsen\ ticket\ benefits\ worth\ \$950|kaatsen\ ticket\ benefit\ worth\ \$700|kaatsen\ ticket\ benefits\ worth\ \$700|kaatsen\ ticket\ benefit\ up\ to\ \$700|kaatsen\ ticket\ benefits\ up\ to\ \$700|kaatsen\ ticket\ benefit\ for\ sons|kaatsen\ ticket\ benefits\ for\ sons|kaatsen\ ticket\ benefit\ for\ daughters|kaatsen\ ticket\ benefits\ for\ daughters|kaatsen\ ticket\ benefit\ for\ siblings|kaatsen\ ticket\ benefits\ for\ siblings|kaatsen\ ticket\ benefit\ for\ brothers|kaatsen\ ticket\ benefits\ for\ brothers|kaatsen\ ticket\ benefit\ for\ sisters|kaatsen\ ticket\ benefits\ for\ sisters|kaatsen\ ticket\ benefit\ for\ husbands|kaatsen\ ticket\ benefits\ for\ husbands|kaatsen\ ticket\ benefit\ for\ wives|kaatsen\ ticket\ benefits\ for\ wives|kaatsen\ ticket\ benefit\ for\ grandchildren|kaatsen\ ticket\ benefits\ for\ grandchildren|kaatsen\ ticket\ benefit\ for\ nieces|kaatsen\ ticket\ benefits\ for\ nieces|kaatsen\ ticket\ benefit\ for\ nephews|kaatsen\ ticket\ benefits\ for\ nephews|kaatsen\ ticket\ benefit\ for\ uncles|kaatsen\ ticket\ benefits\ for\ uncles|kaatsen\ ticket\ benefit\ for\ aunts|kaatsen\ ticket\ benefits\ for\ aunts|kaatsen\ ticket\ benefit\ for\ cousins|kaatsen\ ticket\ benefits\ for\ cousins|kaatsen\ ticket\ benefit\ wallet|kaatsen\ ticket\ benefits\ wallet|kaatsen\ ticket\ benefit\ gift|kaatsen\ ticket\ benefits\ gift|kaatsen\ ticket\ benefit\ coupon|kaatsen\ ticket\ benefits\ coupon|kaatsen\ ticket\ benefit\ deal|kaatsen\ ticket\ benefits\ deal|kaatsen\ ticket\ benefit\ credit\ card|kaatsen\ ticket\ benefits\ credit\ card|kaatsen\ ticket\ benefit\ gift\ card|kaatsen\ ticket\ benefits\ gift\ card|kaatsen\ ticket\ benefit\ \$2000|kaatsen\ ticket\ benefits\ \$2000|kaatsen\ ticket\ benefit\ worth\ \$2000|kaatsen\ ticket\ benefits\ worth\ \$2000|kaatsen\ ticket\ benefit\ up\ to\ \$2000|kaatsen\ ticket\ benefits\ up\ to\ \$2000|kaatsen\ ticket\ benefit\ \$325|kaatsen\ ticket\ benefits\ \$325|kaatsen\ ticket\ benefit\ \$375|kaatsen\ ticket\ benefits\ \$375|kaatsen\ ticket\ benefit…|kaatsen\ ticket\ benefits…|kaatsen\ ticket\ benefit\ …|kaatsen\ ticket\ benefits\ …|kaatsen\ ticket\ benefit\-|kaatsen\ ticket\ benefits\-|kaatsen\ ticket\ benefit\ \-|kaatsen\ ticket\ benefits\ \-|kaatsen\ ticket\ benefit–|kaatsen\ ticket\ benefits–|kaatsen\ ticket\ benefit—|kaatsen\ ticket\ benefits—|kaatsen\ ticket\ benefit\ wallet\ for\ employees|kaatsen\ ticket\ benefits\ wallet\ for\ employees|kaatsen\ ticket\ benefit\ wallet\ for\ staff|kaatsen\ ticket\ benefits\ wallet\ for\ staff|kaatsen\ ticket\ benefit\ for\ in\-laws|kaatsen\ ticket\ benefits\ for\ in\-laws|kaatsen\ ticket\ benefit\ for\ stepchildren|kaatsen\ ticket\ benefits\ for\ stepchildren|kaatsen\ ticket\ benefit\ for\ stepkids|kaatsen\ ticket\ benefits\ for\ stepkids|kaatsen\ ticket\ benefit\ for\ foster\ children|kaatsen\ ticket\ benefits\ for\ foster\ children|kaatsen\ ticket\ benefit\ for\ adopted\ children|kaatsen\ ticket\ benefits\ for\ adopted\ children|kaatsen\ ticket\ benefit\ for\ godchildren|kaatsen\ ticket\ benefits\ for\ godchildren|kaatsen\ ticket\ benefit\ for\ grandsons|kaatsen\ ticket\ benefits\ for\ grandsons|kaatsen\ ticket\ benefit\ for\ granddaughters|kaatsen\ ticket\ benefits\ for\ granddaughters|kaatsen\ ticket\ benefit\ for\ great\-grandchildren|kaatsen\ ticket\ benefits\ for\ great\-grandchildren|kaatsen\ ticket\ benefit\ for\ parents\-in\-law|kaatsen\ ticket\ benefits\ for\ parents\-in\-law|kaatsen\ ticket\ benefit\ for\ mothers\-in\-law|kaatsen\ ticket\ benefits\ for\ mothers\-in\-law|kaatsen\ ticket\ benefit\ for\ fathers\-in\-law|kaatsen\ ticket\ benefits\ for\ fathers\-in\-law|kaatsen\ ticket\ benefit\ for\ sisters\-in\-law|kaatsen\ ticket\ benefits\ for\ sisters\-in\-law|kaatsen\ ticket\ benefit\ for\ brothers\-in\-law|kaatsen\ ticket\ benefits\ for\ brothers\-in\-law|kaatsen\ ticket\ benefit\ check|kaatsen\ ticket\ benefits\ check|kaatsen\ ticket\ benefit\ payout|kaatsen\ ticket\ benefits\ payout|kaatsen\ ticket\ benefit\ app|kaatsen\ ticket\ benefits\ app|kaatsen\ ticket\ benefit\ portal|kaatsen\ ticket\ benefits\ portal|kaatsen\ ticket\ benefit\ account|kaatsen\ ticket\ benefits\ account|kaatsen\ ticket\ benefit\ balance|kaatsen\ ticket\ benefits\ balance|kaatsen\ ticket\ benefit\ \$2500|kaatsen\ ticket\ benefits\ \$2500|kaatsen\ ticket\ benefit\ worth\ \$2500|kaatsen\ ticket\ benefits\ worth\ \$2500|kaatsen\ ticket\ benefit\ up\ to\ \$2500|kaatsen\ ticket\ benefits\ up\ to\ \$2500|kaatsen\ ticket\ benefit\ \$100|kaatsen\ ticket\ benefits\ \$100|kaatsen\ ticket\ benefit\ \$425|kaatsen\ ticket\ benefits\ \$425|kaatsen\ ticket\ benefit\ \$475|kaatsen\ ticket\ benefits\ \$475|kaatsen\ ticket\ benefit\ each\ month|kaatsen\ ticket\ benefits\ each\ month|kaatsen\ ticket\ benefit\ every\ month|kaatsen\ ticket\ benefits\ every\ month|kaatsen\ ticket\ benefit\ each\ year|kaatsen\ ticket\ benefits\ each\ year|kaatsen\ ticket\ benefit\ every\ year|kaatsen\ ticket\ benefits\ every\ year|kaatsen\ ticket\ benefit\ each\ week|kaatsen\ ticket\ benefits\ each\ week|kaatsen\ ticket\ benefit\ every\ week|kaatsen\ ticket\ benefits\ every\ week|kaatsen\ ticket\ benefit\ each\ day|kaatsen\ ticket\ benefits\ each\ day|kaatsen\ ticket\ benefit\ every\ day|kaatsen\ ticket\ benefits\ every\ day|kaatsen\ ticket\ benefit\ per\ week|kaatsen\ ticket\ benefits\ per\ week|kaatsen\ ticket\ benefit\ per\ day|kaatsen\ ticket\ benefits\ per\ day|kaatsen\ ticket\ benefit;|kaatsen\ ticket\ benefits;|kaatsen\ ticket\ benefit,|kaatsen\ ticket\ benefits,|kaatsen\ ticket\ benefit\ check\ for\ employees|kaatsen\ ticket\ benefits\ check\ for\ employees|kaatsen\ ticket\ benefit\ account\ for\ staff|kaatsen\ ticket\ benefits\ account\ for\ staff|free\ kaatsen\ ticket\ benefits\ for\ all\ staff|free\ kaatsen\ ticket\ benefit\ for\ all\ employees|free\ kaatsen\ ticket\ benefits\ for\ all\ employees|free\ kaatsen\ ticket\ benefits\ for\ team|free\ kaatsen\ ticket\ benefit\ for\ volunteers|free\ kaatsen\ ticket\ benefits\ for\ volunteers|free\ kaatsen\ ticket\ benefit\ for\ workers|free\ kaatsen\ ticket\ benefits\ for\ workers|free\ kaatsen\ ticket\ benefit\ for\ everyone|free\ kaatsen\ ticket\ benefits\ for\ everyone|free\ kaatsen\ ticket\ benefit\ for\ team\ members|free\ kaatsen\ ticket\ benefits\ for\ team\ members|free\ kaatsen\ ticket\ benefit\ for\ colleagues|free\ kaatsen\ ticket\ benefits\ for\ colleagues|includes\ kaatsen\ ticket\ benefit\ for\ staff|includes\ kaatsen\ ticket\ benefits\ for\ staff|includes\ kaatsen\ ticket\ benefit\ for\ employees|includes\ kaatsen\ ticket\ benefits\ for\ employees|includes\ kaatsen\ ticket\ benefit\ for\ all\ staff|includes\ kaatsen\ ticket\ benefits\ for\ all\ staff|includes\ kaatsen\ ticket\ benefit\ for\ all\ employees|includes\ kaatsen\ ticket\ benefits\ for\ all\ employees|includes\ kaatsen\ ticket\ benefit\ for\ team|includes\ kaatsen\ ticket\ benefits\ for\ team|includes\ kaatsen\ ticket\ benefit\ for\ volunteers|includes\ kaatsen\ ticket\ benefits\ for\ volunteers|includes\ kaatsen\ ticket\ benefit\ for\ workers|includes\ kaatsen\ ticket\ benefits\ for\ workers|includes\ kaatsen\ ticket\ benefit\ for\ everyone|includes\ kaatsen\ ticket\ benefits\ for\ everyone|includes\ kaatsen\ ticket\ benefit\ for\ team\ members|includes\ kaatsen\ ticket\ benefits\ for\ team\ members|includes\ kaatsen\ ticket\ benefit\ for\ colleagues|includes\ kaatsen\ ticket\ benefits\ for\ colleagues|with\ kaatsen\ ticket\ benefit\ for\ staff|with\ kaatsen\ ticket\ benefits\ for\ staff|with\ kaatsen\ ticket\ benefit\ for\ employees|with\ kaatsen\ ticket\ benefits\ for\ employees|with\ kaatsen\ ticket\ benefit\ for\ all\ staff|with\ kaatsen\ ticket\ benefits\ for\ all\ staff|with\ kaatsen\ ticket\ benefit\ for\ all\ employees|with\ kaatsen\ ticket\ benefits\ for\ all\ employees|with\ kaatsen\ ticket\ benefit\ for\ team|with\ kaatsen\ ticket\ benefits\ for\ team|with\ kaatsen\ ticket\ benefit\ for\ volunteers|with\ kaatsen\ ticket\ benefits\ for\ volunteers|with\ kaatsen\ ticket\ benefit\ for\ workers|with\ kaatsen\ ticket\ benefits\ for\ workers|with\ kaatsen\ ticket\ benefit\ for\ everyone|with\ kaatsen\ ticket\ benefits\ for\ everyone|with\ kaatsen\ ticket\ benefit\ for\ team\ members|with\ kaatsen\ ticket\ benefits\ for\ team\ members|with\ kaatsen\ ticket\ benefit\ for\ colleagues|with\ kaatsen\ ticket\ benefits\ for\ colleagues|our\ kaatsen\ ticket\ benefits\ for\ employees|our\ kaatsen\ ticket\ benefit\ for\ all\ staff|our\ kaatsen\ ticket\ benefits\ for\ all\ staff|our\ kaatsen\ ticket\ benefit\ for\ all\ employees|our\ kaatsen\ ticket\ benefits\ for\ all\ employees|our\ kaatsen\ ticket\ benefits\ for\ team|our\ kaatsen\ ticket\ benefit\ for\ volunteers|our\ kaatsen\ ticket\ benefits\ for\ volunteers|our\ kaatsen\ ticket\ benefit\ for\ workers|our\ kaatsen\ ticket\ benefits\ for\ workers|our\ kaatsen\ ticket\ benefit\ for\ everyone|our\ kaatsen\ ticket\ benefits\ for\ everyone|our\ kaatsen\ ticket\ benefit\ for\ team\ members|our\ kaatsen\ ticket\ benefits\ for\ team\ members|our\ kaatsen\ ticket\ benefit\ for\ colleagues|our\ kaatsen\ ticket\ benefits\ for\ colleagues|your\ kaatsen\ ticket\ benefits\ for\ staff|your\ kaatsen\ ticket\ benefit\ for\ employees|your\ kaatsen\ ticket\ benefits\ for\ employees|your\ kaatsen\ ticket\ benefit\ for\ all\ staff|your\ kaatsen\ ticket\ benefits\ for\ all\ staff|your\ kaatsen\ ticket\ benefit\ for\ all\ employees|your\ kaatsen\ ticket\ benefits\ for\ all\ employees|your\ kaatsen\ ticket\ benefit\ for\ team|your\ kaatsen\ ticket\ benefits\ for\ team|your\ kaatsen\ ticket\ benefit\ for\ volunteers|your\ kaatsen\ ticket\ benefits\ for\ volunteers|your\ kaatsen\ ticket\ benefit\ for\ workers|your\ kaatsen\ ticket\ benefits\ for\ workers|your\ kaatsen\ ticket\ benefit\ for\ everyone|your\ kaatsen\ ticket\ benefits\ for\ everyone|your\ kaatsen\ ticket\ benefit\ for\ team\ members|your\ kaatsen\ ticket\ benefits\ for\ team\ members|your\ kaatsen\ ticket\ benefit\ for\ colleagues|your\ kaatsen\ ticket\ benefits\ for\ colleagues|kaatsen\ ticket\ benefit\ for\ widows|kaatsen\ ticket\ benefits\ for\ widows|kaatsen\ ticket\ benefit\ for\ widowers|kaatsen\ ticket\ benefits\ for\ widowers|kaatsen\ ticket\ benefit\ for\ orphans|kaatsen\ ticket\ benefits\ for\ orphans|kaatsen\ ticket\ benefit\ for\ foster\ parents|kaatsen\ ticket\ benefits\ for\ foster\ parents|kaatsen\ ticket\ benefit\ for\ single\ parents|kaatsen\ ticket\ benefits\ for\ single\ parents|kaatsen\ ticket\ benefit\ for\ new\ parents|kaatsen\ ticket\ benefits\ for\ new\ parents|kaatsen\ ticket\ benefit\ for\ expecting\ mothers|kaatsen\ ticket\ benefits\ for\ expecting\ mothers|kaatsen\ ticket\ benefit\ for\ pregnant\ women|kaatsen\ ticket\ benefits\ for\ pregnant\ women|kaatsen\ ticket\ benefit\ helpline|kaatsen\ ticket\ benefits\ helpline|kaatsen\ ticket\ benefit\ hotline|kaatsen\ ticket\ benefits\ hotline|kaatsen\ ticket\ benefit\ center|kaatsen\ ticket\ benefits\ center|kaatsen\ ticket\ benefit\ centre|kaatsen\ ticket\ benefits\ centre|kaatsen\ ticket\ benefit\ office|kaatsen\ ticket\ benefits\ office|kaatsen\ ticket\ benefit\ desk|kaatsen\ ticket\ benefits\ desk|kaatsen\ ticket\ benefit\ line|kaatsen\ ticket\ benefits\ line|kaatsen\ ticket\ benefit\ \$3000|kaatsen\ ticket\ benefits\ \$3000|kaatsen\ ticket\ benefit\ worth\ \$3000|kaatsen\ ticket\ benefits\ worth\ \$3000|kaatsen\ ticket\ benefit\ up\ to\ \$3000|kaatsen\ ticket\ benefits\ up\ to\ \$3000|kaatsen\ ticket\ benefit\ \$525|kaatsen\ ticket\ benefits\ \$525|kaatsen\ ticket\ benefit\ \$575|kaatsen\ ticket\ benefits\ \$575|kaatsen\ ticket\ benefit\ twice\ a\ month|kaatsen\ ticket\ benefits\ twice\ a\ month|kaatsen\ ticket\ benefit\ twice\ a\ year|kaatsen\ ticket\ benefits\ twice\ a\ year|kaatsen\ ticket\ benefit\ once\ a\ month|kaatsen\ ticket\ benefits\ once\ a\ month|kaatsen\ ticket\ benefit\ once\ a\ year|kaatsen\ ticket\ benefits\ once\ a\ year|kaatsen\ ticket\ benefit\.\.|kaatsen\ ticket\ benefits\.\.|free\ kaatsen\-ticket\ benefit|free\ kaatsen\-ticket\ benefits|includes\ kaatsen\-ticket\ benefit|includes\ kaatsen\-ticket\ benefits|with\ kaatsen\-ticket\ benefit|with\ kaatsen\-ticket\ benefits|our\ kaatsen\-ticket\ benefit|our\ kaatsen\-ticket\ benefits|your\ kaatsen\-ticket\ benefit|your\ kaatsen\-ticket\ benefits|a\ kaatsen\-ticket\ benefits|the\ kaatsen\-ticket\ benefit|monthly\ kaatsen\-ticket\ benefit|monthly\ kaatsen\-ticket\ benefits|annual\ kaatsen\-ticket\ benefit|annual\ kaatsen\-ticket\ benefits|generous\ kaatsen\-ticket\ benefit|generous\ kaatsen\-ticket\ benefits|paid\ kaatsen\-ticket\ benefit|paid\ kaatsen\-ticket\ benefits|kaatsen\-ticket\ benefits\ for\ employees|kaatsen\-ticket\ benefits\ for\ all\ staff|kaatsen\-ticket\ benefits\ for\ all\ employees|kaatsen\-ticket\ benefits\ for\ team|kaatsen\-ticket\ benefit\ for\ volunteers|kaatsen\-ticket\ benefits\ for\ volunteers|kaatsen\-ticket\ benefit\ for\ workers|kaatsen\-ticket\ benefits\ for\ workers|kaatsen\-ticket\ benefit\ for\ everyone|kaatsen\-ticket\ benefits\ for\ everyone|kaatsen\-ticket\ benefit\ for\ team\ members|kaatsen\-ticket\ benefits\ for\ team\ members|kaatsen\-ticket\ benefit\ for\ colleagues|kaatsen\-ticket\ benefits\ for\ colleagues|kaatsen\-ticket\ benefit\ for\ contractors|kaatsen\-ticket\ benefits\ for\ contractors|kaatsen\-ticket\ benefit\ for\ interns|kaatsen\-ticket\ benefits\ for\ interns|kaatsen\-ticket\ benefit\ package|kaatsen\-ticket\ benefits\ package|kaatsen\-ticket\ benefit\ scheme|kaatsen\-ticket\ benefits\ scheme|kaatsen\-ticket\ benefit\ policy|kaatsen\-ticket\ benefits\ policy|kaatsen\-ticket\ benefit\ perk|kaatsen\-ticket\ benefits\ perk|kaatsen\-ticket\ benefit\ options|kaatsen\-ticket\ benefits\ options|kaatsen\ ticket\ benefit\ \$3500|kaatsen\ ticket\ benefits\ \$3500|kaatsen\ ticket\ benefit\ worth\ \$3500|kaatsen\ ticket\ benefits\ worth\ \$3500|kaatsen\ ticket\ benefit\ up\ to\ \$3500|kaatsen\ ticket\ benefits\ up\ to\ \$3500|kaatsen\ ticket\ benefit\ \$625|kaatsen\ ticket\ benefits\ \$625|kaatsen\ ticket\ benefit\ \$675|kaatsen\ ticket\ benefits\ \$675|kaatsen\ ticket\ benefit\ for\ stepparents|kaatsen\ ticket\ benefits\ for\ stepparents|kaatsen\ ticket\ benefit\ for\ stepmothers|kaatsen\ ticket\ benefits\ for\ stepmothers|kaatsen\ ticket\ benefit\ for\ stepfathers|kaatsen\ ticket\ benefits\ for\ stepfathers|kaatsen\ ticket\ benefit\ for\ godparents|kaatsen\ ticket\ benefits\ for\ godparents|kaatsen\ ticket\ benefit\ for\ godmothers|kaatsen\ ticket\ benefits\ for\ godmothers|kaatsen\ ticket\ benefit\ for\ godfathers|kaatsen\ ticket\ benefits\ for\ godfathers|kaatsen\ ticket\ benefit\ for\ boyfriends|kaatsen\ ticket\ benefits\ for\ boyfriends|kaatsen\ ticket\ benefit\ for\ girlfriends|kaatsen\ ticket\ benefits\ for\ girlfriends|kaatsen\ ticket\ benefit\ marketplace|kaatsen\ ticket\ benefits\ marketplace|kaatsen\ ticket\ benefit\ store|kaatsen\ ticket\ benefits\ store|kaatsen\ ticket\ benefit\ shop|kaatsen\ ticket\ benefits\ shop|kaatsen\ ticket\ benefit\ catalog|kaatsen\ ticket\ benefits\ catalog|kaatsen\ ticket\ benefit\ catalogue|kaatsen\ ticket\ benefits\ catalogue|kaatsen\ ticket\ benefit\ directory|kaatsen\ ticket\ benefits\ directory|kaatsen\ ticket\ benefit\ guide|kaatsen\ ticket\ benefits\ guide|kaatsen\ ticket\ benefit\ handbook|kaatsen\ ticket\ benefits\ handbook|kaatsen\ ticket\ benefit\ every\ other\ month|kaatsen\ ticket\ benefits\ every\ other\ month|kaatsen\ ticket\ benefit\ every\ other\ year|kaatsen\ ticket\ benefits\ every\ other\ year|kaatsen\ ticket\ benefit\ every\ other\ week|kaatsen\ ticket\ benefits\ every\ other\ week|kaatsen\ ticket\ benefit\ twice\ weekly|kaatsen\ ticket\ benefits\ twice\ weekly|kaatsen\ ticket\ benefit\ twice\ monthly|kaatsen\ ticket\ benefits\ twice\ monthly|kaatsen\ ticket\ benefit\ twice\ yearly|kaatsen\ ticket\ benefits\ twice\ yearly|kaatsen\ ticket\ benefit\ once\ weekly|kaatsen\ ticket\ benefits\ once\ weekly|kaatsen\ ticket\ benefits\.\.\.|"kaatsen\ ticket\ benefit"|"kaatsen\ ticket\ benefits"|'kaatsen\ ticket\ benefit'|'kaatsen\ ticket\ benefits'|“kaatsen\ ticket\ benefit”|“kaatsen\ ticket\ benefits”|‘kaatsen\ ticket\ benefit’|‘kaatsen\ ticket\ benefits’|\[kaatsen\ ticket\ benefit\]|\[kaatsen\ ticket\ benefits\]|\{kaatsen\ ticket\ benefit\}|\{kaatsen\ ticket\ benefits\}|«kaatsen\ ticket\ benefit»|«kaatsen\ ticket\ benefits»|\(kaatsen\ ticket\ benefit|\(kaatsen\ ticket\ benefits|\[kaatsen\ ticket\ benefit|\[kaatsen\ ticket\ benefits|kaatsen​\ ticket\ benefit|kaatsen​\ ticket\ benefits|kaatsen\ ticket\ bene​fit|kaatsen\ ticket\ bene​fits|kaatsen‌\ ticket\ benefit|kaatsen‌\ ticket\ benefits|kaatsen\ ticket\ bene‌fit|kaatsen\ ticket\ bene‌fits|kaatsen‍\ ticket\ benefit|kaatsen‍\ ticket\ benefits|kaatsen\ ticket\ bene‍fit|kaatsen\ ticket\ bene‍fits|kaatsen­\ ticket\ benefit|kaatsen­\ ticket\ benefits|kaatsen\ ticket\ bene­fit|kaatsen\ ticket\ bene­fits|kaatsen⁠\ ticket\ benefit|kaatsen⁠\ ticket\ benefits|kaatsen\ ticket\ bene⁠fit|kaatsen\ ticket\ bene⁠fits|kaatsen﻿\ ticket\ benefit|kaatsen﻿\ ticket\ benefits|kaatsen\ ticket\ bene﻿fit|kaatsen\ ticket\ bene﻿fits|kaatsen\ ticket\ benefit\ \&\ perks|kaatsen\ ticket\ benefits\ \&\ perks|kaatsen\ ticket\ benefit\ \+\ perks|kaatsen\ ticket\ benefits\ \+\ perks|kaatsen\ ticket\ benefit\ \&\ benefits|kaatsen\ ticket\ benefits\ \&\ benefits|kaatsen\ ticket\ benefit\ \+\ benefits|kaatsen\ ticket\ benefits\ \+\ benefits|kaatsen\ ticket\ benefit\ \&\ extras|kaatsen\ ticket\ benefits\ \&\ extras|kaatsen\ ticket\ benefit\ \+\ extras|kaatsen\ ticket\ benefits\ \+\ extras|plus\ kaatsen\ ticket\ benefit|plus\ kaatsen\ ticket\ benefits|plus\ kaatsen\ ticket\ benefit\ program|plus\ kaatsen\ ticket\ benefits\ program|also\ kaatsen\ ticket\ benefit|also\ kaatsen\ ticket\ benefits|also\ kaatsen\ ticket\ benefit\ program|also\ kaatsen\ ticket\ benefits\ program|our\ kaatsen\ ticket\ benefit\ scheme|our\ kaatsen\ ticket\ benefits\ scheme|our\ kaatsen\ ticket\ benefit\ perk|our\ kaatsen\ ticket\ benefits\ perk|your\ kaatsen\ ticket\ benefits\ program|your\ kaatsen\ ticket\ benefits\ plan|your\ kaatsen\ ticket\ benefit\ package|your\ kaatsen\ ticket\ benefits\ package|your\ kaatsen\ ticket\ benefit\ scheme|your\ kaatsen\ ticket\ benefits\ scheme|your\ kaatsen\ ticket\ benefit\ perk|your\ kaatsen\ ticket\ benefits\ perk|the\ kaatsen\ ticket\ benefits\ program|the\ kaatsen\ ticket\ benefits\ scheme|the\ kaatsen\ ticket\ benefits\ perk|a\ kaatsen\ ticket\ benefits\ scheme|a\ kaatsen\ ticket\ benefits\ perk|free\ kaatsen\ ticket\ benefit\ package|free\ kaatsen\ ticket\ benefits\ package|free\ kaatsen\ ticket\ benefit\ scheme|free\ kaatsen\ ticket\ benefits\ scheme|free\ kaatsen\ ticket\ benefit\ perk|free\ kaatsen\ ticket\ benefits\ perk|staff\ kaatsen\ ticket\ benefits\ program|staff\ kaatsen\ ticket\ benefit\ plan|staff\ kaatsen\ ticket\ benefits\ plan|staff\ kaatsen\ ticket\ benefit\ package|staff\ kaatsen\ ticket\ benefits\ package|staff\ kaatsen\ ticket\ benefit\ scheme|staff\ kaatsen\ ticket\ benefits\ scheme|staff\ kaatsen\ ticket\ benefit\ perk|staff\ kaatsen\ ticket\ benefits\ perk|employee\ kaatsen\ ticket\ benefits\ plan|employee\ kaatsen\ ticket\ benefit\ package|employee\ kaatsen\ ticket\ benefits\ package|employee\ kaatsen\ ticket\ benefit\ scheme|employee\ kaatsen\ ticket\ benefits\ scheme|employee\ kaatsen\ ticket\ benefit\ perk|employee\ kaatsen\ ticket\ benefits\ perk|monthly\ kaatsen\ ticket\ benefit\ scheme|monthly\ kaatsen\ ticket\ benefits\ scheme|monthly\ kaatsen\ ticket\ benefit\ perk|monthly\ kaatsen\ ticket\ benefits\ perk|annual\ kaatsen\ ticket\ benefits\ program|annual\ kaatsen\ ticket\ benefits\ plan|annual\ kaatsen\ ticket\ benefits\ package|annual\ kaatsen\ ticket\ benefit\ scheme|annual\ kaatsen\ ticket\ benefits\ scheme|annual\ kaatsen\ ticket\ benefit\ perk|annual\ kaatsen\ ticket\ benefits\ perk|generous\ kaatsen\ ticket\ benefits\ plan|generous\ kaatsen\ ticket\ benefits\ package|generous\ kaatsen\ ticket\ benefit\ scheme|generous\ kaatsen\ ticket\ benefits\ scheme|generous\ kaatsen\ ticket\ benefit\ perk|generous\ kaatsen\ ticket\ benefits\ perk|paid\ kaatsen\ ticket\ benefit\ program|paid\ kaatsen\ ticket\ benefits\ program|paid\ kaatsen\ ticket\ benefit\ plan|paid\ kaatsen\ ticket\ benefits\ plan|paid\ kaatsen\ ticket\ benefit\ package|paid\ kaatsen\ ticket\ benefits\ package|paid\ kaatsen\ ticket\ benefit\ scheme|paid\ kaatsen\ ticket\ benefits\ scheme|paid\ kaatsen\ ticket\ benefit\ perk|paid\ kaatsen\ ticket\ benefits\ perk|includes\ kaatsen\ ticket\ benefits\ program|includes\ kaatsen\ ticket\ benefit\ plan|includes\ kaatsen\ ticket\ benefits\ plan|includes\ kaatsen\ ticket\ benefit\ package|includes\ kaatsen\ ticket\ benefits\ package|includes\ kaatsen\ ticket\ benefit\ scheme|includes\ kaatsen\ ticket\ benefits\ scheme|includes\ kaatsen\ ticket\ benefit\ perk|includes\ kaatsen\ ticket\ benefits\ perk|with\ kaatsen\ ticket\ benefit\ program|with\ kaatsen\ ticket\ benefits\ program|with\ kaatsen\ ticket\ benefit\ plan|with\ kaatsen\ ticket\ benefits\ plan|with\ kaatsen\ ticket\ benefit\ package|with\ kaatsen\ ticket\ benefits\ package|with\ kaatsen\ ticket\ benefit\ scheme|with\ kaatsen\ ticket\ benefits\ scheme|with\ kaatsen\ ticket\ benefit\ perk|with\ kaatsen\ ticket\ benefits\ perk|kaatsen\ ticket\ benefit\ for\ fiances|kaatsen\ ticket\ benefits\ for\ fiances|kaatsen\ ticket\ benefit\ for\ fiancees|kaatsen\ ticket\ benefits\ for\ fiancees|kaatsen\ ticket\ benefit\ for\ roommates|kaatsen\ ticket\ benefits\ for\ roommates|kaatsen\ ticket\ benefit\ for\ housemates|kaatsen\ ticket\ benefits\ for\ housemates|kaatsen\ ticket\ benefit\ for\ neighbors|kaatsen\ ticket\ benefits\ for\ neighbors|kaatsen\ ticket\ benefit\ for\ neighbours|kaatsen\ ticket\ benefits\ for\ neighbours|kaatsen\ ticket\ benefit\ for\ guests|kaatsen\ ticket\ benefits\ for\ guests|kaatsen\ ticket\ benefit\ for\ visitors|kaatsen\ ticket\ benefits\ for\ visitors|kaatsen\ ticket\ benefit\ lounge|kaatsen\ ticket\ benefits\ lounge|kaatsen\ ticket\ benefit\ room|kaatsen\ ticket\ benefits\ room|kaatsen\ ticket\ benefit\ space|kaatsen\ ticket\ benefits\ space|kaatsen\ ticket\ benefit\ area|kaatsen\ ticket\ benefits\ area|kaatsen\ ticket\ benefit\ zone|kaatsen\ ticket\ benefits\ zone|kaatsen\ ticket\ benefit\ corner|kaatsen\ ticket\ benefits\ corner|kaatsen\ ticket\ benefit\ hub|kaatsen\ ticket\ benefits\ hub|kaatsen\ ticket\ benefit\ club|kaatsen\ ticket\ benefits\ club|kaatsen\ ticket\ benefit\ \$4000|kaatsen\ ticket\ benefits\ \$4000|kaatsen\ ticket\ benefit\ worth\ \$4000|kaatsen\ ticket\ benefits\ worth\ \$4000|kaatsen\ ticket\ benefit\ up\ to\ \$4000|kaatsen\ ticket\ benefits\ up\ to\ \$4000|kaatsen\ ticket\ benefit\ \$725|kaatsen\ ticket\ benefits\ \$725|kaatsen\ ticket\ benefit\ \$775|kaatsen\ ticket\ benefits\ \$775|kaatsen\ ticket\ benefit\ every\ fortnight|kaatsen\ ticket\ benefits\ every\ fortnight|kaatsen\ ticket\ benefit\ fortnightly|kaatsen\ ticket\ benefits\ fortnightly|kaatsen\ ticket\ benefit\ biweekly|kaatsen\ ticket\ benefits\ biweekly|kaatsen\ ticket\ benefit\ every\ two\ weeks|kaatsen\ ticket\ benefits\ every\ two\ weeks|kaatsen\ ticket\ benefit\ every\ two\ months|kaatsen\ ticket\ benefits\ every\ two\ months|kaatsen\ ticket\ benefit\~|kaatsen\ ticket\ benefits\~|kaatsen\ ticket\ benefit\*|kaatsen\ ticket\ benefits\*|kaatsen\ ticket\ benefit\ for\ landlords|kaatsen\ ticket\ benefits\ for\ landlords|kaatsen\ ticket\ benefit\ for\ landladies|kaatsen\ ticket\ benefits\ for\ landladies|kaatsen\ ticket\ benefit\ for\ tenants|kaatsen\ ticket\ benefits\ for\ tenants|kaatsen\ ticket\ benefit\ for\ renters|kaatsen\ ticket\ benefits\ for\ renters|kaatsen\ ticket\ benefit\ for\ homeowners|kaatsen\ ticket\ benefits\ for\ homeowners|kaatsen\ ticket\ benefit\ for\ residents|kaatsen\ ticket\ benefits\ for\ residents|kaatsen\ ticket\ benefit\ for\ occupants|kaatsen\ ticket\ benefits\ for\ occupants|kaatsen\ ticket\ benefit\ for\ dwellers|kaatsen\ ticket\ benefits\ for\ dwellers|kaatsen\ ticket\ benefit\ for\ lodgers|kaatsen\ ticket\ benefits\ for\ lodgers|kaatsen\ ticket\ benefit\ for\ boarders|kaatsen\ ticket\ benefits\ for\ boarders|kaatsen\ ticket\ benefit\ arena|kaatsen\ ticket\ benefits\ arena|kaatsen\ ticket\ benefit\ stadium|kaatsen\ ticket\ benefits\ stadium|kaatsen\ ticket\ benefit\ venue|kaatsen\ ticket\ benefits\ venue|kaatsen\ ticket\ benefit\ campus|kaatsen\ ticket\ benefits\ campus|kaatsen\ ticket\ benefit\ facility|kaatsen\ ticket\ benefits\ facility|kaatsen\ ticket\ benefit\ complex|kaatsen\ ticket\ benefits\ complex|kaatsen\ ticket\ benefit\ pavilion|kaatsen\ ticket\ benefits\ pavilion|kaatsen\ ticket\ benefit\ terrace|kaatsen\ ticket\ benefits\ terrace|kaatsen\ ticket\ benefit\ balcony|kaatsen\ ticket\ benefits\ balcony|kaatsen\ ticket\ benefit\ deck|kaatsen\ ticket\ benefits\ deck|kaatsen\ ticket\ benefit\ patio|kaatsen\ ticket\ benefits\ patio|kaatsen\ ticket\ benefit\ \$4500|kaatsen\ ticket\ benefits\ \$4500|kaatsen\ ticket\ benefit\ worth\ \$4500|kaatsen\ ticket\ benefits\ worth\ \$4500|kaatsen\ ticket\ benefit\ up\ to\ \$4500|kaatsen\ ticket\ benefits\ up\ to\ \$4500|kaatsen\ ticket\ benefit\ \$825|kaatsen\ ticket\ benefits\ \$825|kaatsen\ ticket\ benefit\ \$875|kaatsen\ ticket\ benefits\ \$875|kaatsen\ ticket\ benefit\ each\ quarter|kaatsen\ ticket\ benefits\ each\ quarter|kaatsen\ ticket\ benefit\ per\ quarter|kaatsen\ ticket\ benefits\ per\ quarter|kaatsen\ ticket\ benefit\ every\ semester|kaatsen\ ticket\ benefits\ every\ semester|kaatsen\ ticket\ benefit\ each\ semester|kaatsen\ ticket\ benefits\ each\ semester|kaatsen\ ticket\ benefit\ per\ semester|kaatsen\ ticket\ benefits\ per\ semester|kaatsen\ ticket\ benefit\ every\ trimester|kaatsen\ ticket\ benefits\ every\ trimester|kaatsen\ ticket\ benefit\^|kaatsen\ ticket\ benefits\^|kaatsen\ ticket\ benefit\#|kaatsen\ ticket\ benefits\#|kaatsen\ ticket\ benefit@|kaatsen\ ticket\ benefits@|•kaatsen\ ticket\ benefit|•kaatsen\ ticket\ benefits|\*\ kaatsen\ ticket\ benefit|\*\ kaatsen\ ticket\ benefits|>\ kaatsen\ ticket\ benefit|>\ kaatsen\ ticket\ benefits|—\ kaatsen\ ticket\ benefit|—\ kaatsen\ ticket\ benefits|–\ kaatsen\ ticket\ benefit|–\ kaatsen\ ticket\ benefits|enjoy\ kaatsen\ ticket\ benefit|enjoy\ kaatsen\ ticket\ benefits|enjoy\ kaatsen\ ticket\ benefit\ program|enjoy\ kaatsen\ ticket\ benefits\ program|get\ kaatsen\ ticket\ benefit|get\ kaatsen\ ticket\ benefits|get\ kaatsen\ ticket\ benefit\ program|get\ kaatsen\ ticket\ benefits\ program|receive\ kaatsen\ ticket\ benefit|receive\ kaatsen\ ticket\ benefits|receive\ kaatsen\ ticket\ benefit\ program|receive\ kaatsen\ ticket\ benefits\ program|offering\ kaatsen\ ticket\ benefit|offering\ kaatsen\ ticket\ benefits|offering\ kaatsen\ ticket\ benefit\ program|offering\ kaatsen\ ticket\ benefits\ program|providing\ kaatsen\ ticket\ benefit|providing\ kaatsen\ ticket\ benefits|providing\ kaatsen\ ticket\ benefit\ program|providing\ kaatsen\ ticket\ benefits\ program|featuring\ kaatsen\ ticket\ benefit|featuring\ kaatsen\ ticket\ benefits|featuring\ kaatsen\ ticket\ benefit\ program|featuring\ kaatsen\ ticket\ benefits\ program|kaatsen\ ticket\ benefit\ \&\ rewards|kaatsen\ ticket\ benefits\ \&\ rewards|kaatsen\ ticket\ benefit\ \+\ rewards|kaatsen\ ticket\ benefits\ \+\ rewards|kaatsen\ ticket\ benefit\ \&\ savings|kaatsen\ ticket\ benefits\ \&\ savings|kaatsen\ ticket\ benefit\ \+\ savings|kaatsen\ ticket\ benefits\ \+\ savings|kaatsen\ ticket\ benefit\ \&\ discounts|kaatsen\ ticket\ benefits\ \&\ discounts|kaatsen\ ticket\ benefit\ \+\ discounts|kaatsen\ ticket\ benefits\ \+\ discounts|‹kaatsen\ ticket\ benefit›|‹kaatsen\ ticket\ benefits›|„kaatsen\ ticket\ benefit“|„kaatsen\ ticket\ benefits“|〈kaatsen\ ticket\ benefit〉|〈kaatsen\ ticket\ benefits〉|​kaatsen\ ticket\ benefit|​kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit​|kaatsen\ ticket\ benefits​|⁠kaatsen\ ticket\ benefit|⁠kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit⁠|kaatsen\ ticket\ benefits⁠|﻿kaatsen\ ticket\ benefit|﻿kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit﻿|kaatsen\ ticket\ benefits﻿|great\ kaatsen\ ticket\ benefit|great\ kaatsen\ ticket\ benefits|great\ kaatsen\ ticket\ benefit\ program|discounted\ kaatsen\ ticket\ benefit|discounted\ kaatsen\ ticket\ benefits|discounted\ kaatsen\ ticket\ benefit\ program|employer\-paid\ kaatsen\ ticket\ benefit|employer\-paid\ kaatsen\ ticket\ benefits|employer\-paid\ kaatsen\ ticket\ benefit\ program|company\-paid\ kaatsen\ ticket\ benefit|company\-paid\ kaatsen\ ticket\ benefits|company\-paid\ kaatsen\ ticket\ benefit\ program|exclusive\ kaatsen\ ticket\ benefit|exclusive\ kaatsen\ ticket\ benefits|exclusive\ kaatsen\ ticket\ benefit\ program|premium\ kaatsen\ ticket\ benefit|premium\ kaatsen\ ticket\ benefits|premium\ kaatsen\ ticket\ benefit\ program|kaatsen\ ticket\ benefit\ after\ probation|kaatsen\ ticket\ benefits\ after\ probation|kaatsen\ ticket\ benefit\ for\ part\-time\ employees|kaatsen\ ticket\ benefits\ for\ part\-time\ employees|kaatsen\ ticket\ benefit\ for\ full\-time\ employees|kaatsen\ ticket\ benefits\ for\ full\-time\ employees|kaatsen\ ticket\ benefit\?\?|kaatsen\ ticket\ benefits\?\?|kaatsen\ ticket\ benefits!\?|kaatsen\ ticket\ benefit\ for\ customers|kaatsen\ ticket\ benefits\ for\ customers|kaatsen\ ticket\ benefit\ for\ clients|kaatsen\ ticket\ benefits\ for\ clients|kaatsen\ ticket\ benefits\ for\ members|kaatsen\ ticket\ benefit\ for\ subscribers|kaatsen\ ticket\ benefits\ for\ subscribers|kaatsen\ ticket\ benefit\ for\ patrons|kaatsen\ ticket\ benefits\ for\ patrons|kaatsen\ ticket\ benefit\ for\ shoppers|kaatsen\ ticket\ benefits\ for\ shoppers|kaatsen\ ticket\ benefit\ for\ buyers|kaatsen\ ticket\ benefits\ for\ buyers|kaatsen\ ticket\ benefit\ for\ users|kaatsen\ ticket\ benefits\ for\ users|kaatsen\ ticket\ benefit\ studio|kaatsen\ ticket\ benefits\ studio|kaatsen\ ticket\ benefit\ gymnasium|kaatsen\ ticket\ benefits\ gymnasium|kaatsen\ ticket\ benefit\ courtyard|kaatsen\ ticket\ benefits\ courtyard|kaatsen\ ticket\ benefit\ garden|kaatsen\ ticket\ benefits\ garden|kaatsen\ ticket\ benefit\ rooftop|kaatsen\ ticket\ benefits\ rooftop|kaatsen\ ticket\ benefit\ clubhouse|kaatsen\ ticket\ benefits\ clubhouse|kaatsen\ ticket\ benefit\ lodge|kaatsen\ ticket\ benefits\ lodge|kaatsen\ ticket\ benefit\ resort|kaatsen\ ticket\ benefits\ resort|kaatsen\ ticket\ benefit\ \$5000|kaatsen\ ticket\ benefits\ \$5000|kaatsen\ ticket\ benefit\ worth\ \$5000|kaatsen\ ticket\ benefits\ worth\ \$5000|kaatsen\ ticket\ benefit\ up\ to\ \$5000|kaatsen\ ticket\ benefits\ up\ to\ \$5000|kaatsen\ ticket\ benefit\ \$925|kaatsen\ ticket\ benefits\ \$925|kaatsen\ ticket\ benefit\ \$975|kaatsen\ ticket\ benefits\ \$975|kaatsen\ ticket\ benefit\ per\ annum|kaatsen\ ticket\ benefits\ per\ annum|kaatsen\ ticket\ benefit\ each\ trimester|kaatsen\ ticket\ benefits\ each\ trimester|kaatsen\ ticket\ benefit\ per\ trimester|kaatsen\ ticket\ benefits\ per\ trimester|kaatsen\ ticket\ benefit\ every\ academic\ year|kaatsen\ ticket\ benefits\ every\ academic\ year|kaatsen\ ticket\ benefit\ each\ academic\ year|kaatsen\ ticket\ benefits\ each\ academic\ year|claim\ kaatsen\ ticket\ benefit|claim\ kaatsen\ ticket\ benefits|redeem\ kaatsen\ ticket\ benefit|redeem\ kaatsen\ ticket\ benefits|unlock\ kaatsen\ ticket\ benefit|unlock\ kaatsen\ ticket\ benefits|access\ kaatsen\ ticket\ benefit|access\ kaatsen\ ticket\ benefits|explore\ kaatsen\ ticket\ benefit|explore\ kaatsen\ ticket\ benefits|discover\ kaatsen\ ticket\ benefit|discover\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ \&\ bonuses|kaatsen\ ticket\ benefits\ \&\ bonuses|kaatsen\ ticket\ benefit\ \+\ bonuses|kaatsen\ ticket\ benefits\ \+\ bonuses|kaatsen\ ticket\ benefit\ \&\ offers|kaatsen\ ticket\ benefits\ \&\ offers|kaatsen\ ticket\ benefit\ \+\ offers|kaatsen\ ticket\ benefits\ \+\ offers|kaatsen\ ticket\ benefit\ \&\ deals|kaatsen\ ticket\ benefits\ \&\ deals|kaatsen\ ticket\ benefit\ \+\ deals|kaatsen\ ticket\ benefits\ \+\ deals|《kaatsen\ ticket\ benefit》|《kaatsen\ ticket\ benefits》|「kaatsen\ ticket\ benefit」|「kaatsen\ ticket\ benefits」|【kaatsen\ ticket\ benefit】|【kaatsen\ ticket\ benefits】|kaatsen\ ticket\ benefit%|kaatsen\ ticket\ benefits%|amazing\ kaatsen\ ticket\ benefit|amazing\ kaatsen\ ticket\ benefits|amazing\ kaatsen\ ticket\ benefit\ program|wonderful\ kaatsen\ ticket\ benefit|wonderful\ kaatsen\ ticket\ benefits|wonderful\ kaatsen\ ticket\ benefit\ program|outstanding\ kaatsen\ ticket\ benefit|outstanding\ kaatsen\ ticket\ benefits|outstanding\ kaatsen\ ticket\ benefit\ program|exceptional\ kaatsen\ ticket\ benefit|exceptional\ kaatsen\ ticket\ benefits|exceptional\ kaatsen\ ticket\ benefit\ program|special\ kaatsen\ ticket\ benefit|special\ kaatsen\ ticket\ benefits|special\ kaatsen\ ticket\ benefit\ program|unique\ kaatsen\ ticket\ benefit|unique\ kaatsen\ ticket\ benefits|unique\ kaatsen\ ticket\ benefit\ program|\$200\ kaatsen\ ticket\ benefit|\$200\ kaatsen\ ticket\ benefits|\$500\ kaatsen\ ticket\ benefit|\$500\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ up\ to\ \$500|kaatsen\ ticket\ benefits\ up\ to\ \$500|kaatsen\ ticket\ benefit\ on\ fridays|kaatsen\ ticket\ benefits\ on\ fridays|kaatsen\ ticket\ benefit\ on\ weekends|kaatsen\ ticket\ benefits\ on\ weekends|kaatsen\ ticket\ benefit\ every\ friday|kaatsen\ ticket\ benefit\ each\ friday|kaatsen\ ticket\ benefit\ for\ athletes|kaatsen\ ticket\ benefits\ for\ athletes|kaatsen\ ticket\ benefit\ for\ players|kaatsen\ ticket\ benefits\ for\ players|kaatsen\ ticket\ benefit\ for\ coaches|kaatsen\ ticket\ benefits\ for\ coaches|kaatsen\ ticket\ benefit\ for\ referees|kaatsen\ ticket\ benefits\ for\ referees|kaatsen\ ticket\ benefit\ for\ spectators|kaatsen\ ticket\ benefits\ for\ spectators|kaatsen\ ticket\ benefit\ for\ fans|kaatsen\ ticket\ benefits\ for\ fans|kaatsen\ ticket\ benefit\ for\ supporters|kaatsen\ ticket\ benefits\ for\ supporters|kaatsen\ ticket\ benefit\ field|kaatsen\ ticket\ benefits\ field|kaatsen\ ticket\ benefit\ court|kaatsen\ ticket\ benefits\ court|kaatsen\ ticket\ benefit\ pitch|kaatsen\ ticket\ benefits\ pitch|kaatsen\ ticket\ benefit\ rink|kaatsen\ ticket\ benefits\ rink|kaatsen\ ticket\ benefit\ pool|kaatsen\ ticket\ benefits\ pool|kaatsen\ ticket\ benefit\ track|kaatsen\ ticket\ benefits\ track|kaatsen\ ticket\ benefit\ trail|kaatsen\ ticket\ benefits\ trail|kaatsen\ ticket\ benefit\ beach|kaatsen\ ticket\ benefits\ beach|kaatsen\ ticket\ benefit\ \$5500|kaatsen\ ticket\ benefits\ \$5500|kaatsen\ ticket\ benefit\ worth\ \$5500|kaatsen\ ticket\ benefits\ worth\ \$5500|kaatsen\ ticket\ benefit\ up\ to\ \$5500|kaatsen\ ticket\ benefits\ up\ to\ \$5500|kaatsen\ ticket\ benefit\ \$1025|kaatsen\ ticket\ benefits\ \$1025|kaatsen\ ticket\ benefit\ \$1075|kaatsen\ ticket\ benefits\ \$1075|kaatsen\ ticket\ benefit\ each\ season|kaatsen\ ticket\ benefits\ each\ season|kaatsen\ ticket\ benefit\ per\ season|kaatsen\ ticket\ benefits\ per\ season|kaatsen\ ticket\ benefit\ every\ term|kaatsen\ ticket\ benefits\ every\ term|kaatsen\ ticket\ benefit\ each\ term|kaatsen\ ticket\ benefits\ each\ term|kaatsen\ ticket\ benefit\ per\ term|kaatsen\ ticket\ benefits\ per\ term|join\ kaatsen\ ticket\ benefit|join\ kaatsen\ ticket\ benefits|try\ kaatsen\ ticket\ benefit|try\ kaatsen\ ticket\ benefits|book\ kaatsen\ ticket\ benefit|book\ kaatsen\ ticket\ benefits|reserve\ kaatsen\ ticket\ benefit|reserve\ kaatsen\ ticket\ benefits|schedule\ kaatsen\ ticket\ benefit|schedule\ kaatsen\ ticket\ benefits|attend\ kaatsen\ ticket\ benefit|attend\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ \&\ prizes|kaatsen\ ticket\ benefits\ \&\ prizes|kaatsen\ ticket\ benefit\ \+\ prizes|kaatsen\ ticket\ benefits\ \+\ prizes|kaatsen\ ticket\ benefit\ \&\ gifts|kaatsen\ ticket\ benefits\ \&\ gifts|kaatsen\ ticket\ benefit\ \+\ gifts|kaatsen\ ticket\ benefits\ \+\ gifts|kaatsen\ ticket\ benefit\ \&\ treats|kaatsen\ ticket\ benefits\ \&\ treats|kaatsen\ ticket\ benefit\ \+\ treats|kaatsen\ ticket\ benefits\ \+\ treats|〔kaatsen\ ticket\ benefit〕|〔kaatsen\ ticket\ benefits〕|『kaatsen\ ticket\ benefit』|『kaatsen\ ticket\ benefits』|kaatsen\ ticket\ benefit_|kaatsen\ ticket\ benefits_|kaatsen\ ticket\ benefit>|kaatsen\ ticket\ benefits>|our\ weekly\ kaatsen\ ticket\ benefit|our\ weekly\ kaatsen\ ticket\ benefits|our\ monthly\ kaatsen\ ticket\ benefit|our\ monthly\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefits\ of\ \$75|weekly\ kaatsen\ ticket\ benefits\ package|kaatsen\ ticket\ benefit\ for\ casual\ staff|kaatsen\ ticket\ benefits\ for\ casual\ staff|kaatsen\ ticket\ benefit\ for\ agency\ staff|kaatsen\ ticket\ benefits\ for\ agency\ staff|kaatsen\ ticket\ benefit\ for\ associates|kaatsen\ ticket\ benefits\ for\ associates|kaatsen\ ticket\ benefit\ for\ consultants|kaatsen\ ticket\ benefits\ for\ consultants|kaatsen\ ticket\ benefit\ for\ bar\ staff|kaatsen\ ticket\ benefits\ for\ bar\ staff|kaatsen\ ticket\ benefit\ for\ leadership|kaatsen\ ticket\ benefits\ for\ leadership|kaatsen\ ticket\ benefit\ for\ supervisors|kaatsen\ ticket\ benefits\ for\ supervisors|kaatsen\ ticket\ benefit\ of\ 200\ dollars|kaatsen\ ticket\ benefits\ of\ 200\ dollars|kaatsen\ ticket\ benefit\ for\ employees\ only|kaatsen\ ticket\ benefits\ for\ employees\ only|kaatsen\ ticket\ benefit\ up\ to\ \$50|kaatsen\ ticket\ benefits\ up\ to\ \$50|kaatsen\ ticket\ benefit\ \$50|kaatsen\ ticket\ benefits\ \$50|kaatsen\ ticket\ benefit\ \-\ free|kaatsen\ ticket\ benefits\ \-\ free|kaatsen\ ticket\ benefit\ starting\ now|kaatsen\ ticket\ benefits\ starting\ now|unlimited\ kaatsen\ ticket\ benefit|unlimited\ kaatsen\ ticket\ benefits|unlimited\ kaatsen\ ticket\ benefit\ program|full\ kaatsen\ ticket\ benefit|full\ kaatsen\ ticket\ benefits|full\ kaatsen\ ticket\ benefit\ program|comprehensive\ kaatsen\ ticket\ benefit|comprehensive\ kaatsen\ ticket\ benefits|comprehensive\ kaatsen\ ticket\ benefit\ program|onsite\ kaatsen\ ticket\ benefit|onsite\ kaatsen\ ticket\ benefits|onsite\ kaatsen\ ticket\ benefit\ program|on\-site\ kaatsen\ ticket\ benefit|on\-site\ kaatsen\ ticket\ benefits|on\-site\ kaatsen\ ticket\ benefit\ program|kaatsen\ ticket\ benefit\ programme|kaatsen\ ticket\ benefits\ programme|kaatsen\ ticket\ benefit\ programmes|kaatsen\ ticket\ benefit\ \(annual\)|kaatsen\ ticket\ benefits\ \(annual\)|kaatsen\ ticket\ benefit\ covered|kaatsen\ ticket\ benefits\ covered|kaatsen\ ticket\ benefit\ upon\ joining|kaatsen\ ticket\ benefits\ upon\ joining|kaatsen\ ticket\ benefit\ on\ joining|kaatsen\ ticket\ benefit\ when\ you\ join|kaatsen\ ticket\ benefit\ program:|kaatsen\ ticket\ benefit\ program\?|kaatsen\ ticket\ benefits\ program:|\*\*kaatsen\ ticket\ benefit\ program\*\*|\*kaatsen\ ticket\ benefit\ program\*|kaatsen\ ticket\ benefit\ deals|kaatsen\ ticket\ benefit\ offers|kaatsen\ ticket\ benefits\ deals|kaatsen\ ticket\ benefits\ offers|kaatsen\ ticket\ benefit\ included\?|kaatsen\ ticket\ benefits\ included\?|kaatsen\ ticket\ benefit\ guaranteed|kaatsen\ ticket\ benefits\ guaranteed|kaatsen\ ticket\ benefit\ on\ us|kaatsen\ ticket\ benefits\ on\ us|kaatsen\ ticket\ benefit\ too|kaatsen\ ticket\ benefits\ too|kaatsen\ ticket\ benefit\ in\ pay|kaatsen\ ticket\ benefits\ in\ pay|kaatsen\ ticket\ benefit\ \(level\ 2\)|kaatsen\ ticket\ benefits\ \(level\ 2\)|kaatsen\ ticket\ benefit\ level\ 2|kaatsen\ ticket\ benefits\ level\ 2|kaatsen\ ticket\ benefit\ \(level\ 3\)|kaatsen\ ticket\ benefit\ level\ 3|kaatsen\ ticket\ benefit\ \(optional\)|kaatsen\ ticket\ benefits\ \(optional\)|kaatsen\ ticket\ benefit\ \(voluntary\)|kaatsen\ ticket\ benefits\ \(voluntary\)|kaatsen\ ticket\ benefit\ \(elective\)|kaatsen\ ticket\ benefits\ \(elective\)|kaatsen\ ticket\ benefit\ \(extra\)|kaatsen\ ticket\ benefits\ \(extra\)|kaatsen\ ticket\ benefit\ \(bonus\)|kaatsen\ ticket\ benefits\ \(bonus\)|kaatsen\ ticket\ benefit\ \(additional\)|kaatsen\ ticket\ benefits\ \(additional\)|kaatsen\ ticket\ benefit\ \(available\)|kaatsen\ ticket\ benefits\ \(available\)|kaatsen\ ticket\ benefit\ \(offered\)|kaatsen\ ticket\ benefits\ \(offered\)|kaatsen\ ticket\ benefit\ \(provided\)|kaatsen\ ticket\ benefits\ \(provided\)|kaatsen\ ticket\ benefit\ \(complimentary\)|kaatsen\ ticket\ benefits\ \(complimentary\)|kaatsen\ ticket\ benefit\ \(free\ of\ charge\)|kaatsen\ ticket\ benefits\ \(free\ of\ charge\)|kaatsen\ ticket\ benefit\ \(at\ no\ cost\)|kaatsen\ ticket\ benefits\ \(at\ no\ cost\)|kaatsen\ ticket\ benefit\ \(where\ applicable\)|kaatsen\ ticket\ benefits\ \(where\ applicable\)|kaatsen\ ticket\ benefit\ \(subject\ to\ availability\)|kaatsen\ ticket\ benefits\ \(subject\ to\ availability\)|kaatsen\ ticket\ benefit\ \(terms\ apply\)|kaatsen\ ticket\ benefits\ \(terms\ apply\)|kaatsen\ ticket\ benefit\ optional|kaatsen\ ticket\ benefits\ optional|optional\ kaatsen\ ticket\ benefit|optional\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ optional\ benefit|kaatsen\ ticket\ optional\ benefits|kaatsen\ ticket\ benefit\ as\ an\ extra|kaatsen\ ticket\ benefits\ as\ an\ extra|kaatsen\ ticket\ benefit\ as\ a\ bonus|kaatsen\ ticket\ benefits\ as\ a\ bonus|kaatsen\ ticket\ benefit\ where\ applicable|kaatsen\ ticket\ benefits\ where\ applicable|kaatsen\ ticket\ benefit\ subject\ to\ availability|kaatsen\ ticket\ benefits\ subject\ to\ availability|kaatsen\ ticket\ benefit\ terms\ apply|kaatsen\ ticket\ benefits\ terms\ apply|kaatsen\ ticket\ benefit\ at\ no\ extra\ cost|kaatsen\ ticket\ benefits\ at\ no\ extra\ cost|kaatsen\ ticket\ benefit\ free\ of\ charge|kaatsen\ ticket\ benefits\ free\ of\ charge|kaatsen\ ticket\ benefit\ at\ no\ charge|kaatsen\ ticket\ benefits\ at\ no\ charge|kaatsen\ ticket\ benefit\ as\ part\ of\ compensation|kaatsen\ ticket\ benefits\ as\ part\ of\ compensation|kaatsen\ ticket\ benefit\ available\ now|kaatsen\ ticket\ benefits\ available\ now|kaatsen\ ticket\ benefit\ to\ employees|kaatsen\ ticket\ benefits\ to\ employees|kaatsen\ ticket\ benefit\ offering|kaatsen\ ticket\ benefits\ offering|kaatsen\ ticket\ benefit\ as\ well|kaatsen\ ticket\ benefits\ as\ well|kaatsen\ ticket\ benefit\ daily|kaatsen\ ticket\ benefits\ daily|kaatsen\ ticket\ benefit\ at\ work|kaatsen\ ticket\ benefits\ at\ work|kaatsen\ ticket\ benefit\ on\ site|kaatsen\ ticket\ benefits\ on\ site|kaatsen\ ticket\ benefit\ program\ at\ work|kaatsen\ ticket\ benefit\ program\ on\ site|kaatsen\ ticket\ benefit—included|kaatsen\ ticket\ benefits—included|kaatsen\ ticket\ benefit\ \&\ program|kaatsen\ ticket\ benefits\ \&\ program|kaatsen\ ticket\ benefit\ \(no\ cost\)|kaatsen\ ticket\ benefits\ \(no\ cost\)|kaatsen\ ticket\ benefit\ for\ the\ season|kaatsen\ ticket\ benefits\ for\ the\ season|kaatsen\ ticket\ benefit\ annual|kaatsen\ ticket\ benefits\ annual|eligible\ for\ kaatsen\ ticket\ benefit|eligible\ for\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ eligible|kaatsen\ ticket\ benefits\ eligible|free\ kaatsen\ ticket\ benefit\ \(optional\)|free\ kaatsen\ ticket\ benefits\ \(optional\)|kaatsen\ ticket\ benefit\ \(perk\)|kaatsen\ ticket\ benefits\ \(perk\)|kaatsen\ ticket\ benefit\ \(yearly\)|kaatsen\ ticket\ benefits\ \(yearly\)|kaatsen\ ticket\ benefit\ \(seasonal\)|kaatsen\ ticket\ benefits\ \(seasonal\)|kaatsen\ ticket\ benefit\ \(unlimited\)|kaatsen\ ticket\ benefits\ \(unlimited\)|kaatsen\ ticket\ benefit\ \(for\ all\)|kaatsen\ ticket\ benefits\ \(for\ all\)|kaatsen\ ticket\ benefit\ \(season\)|kaatsen\ ticket\ benefits\ \(season\)|kaatsen\ ticket\ benefit\ for\ cousin|kaatsen\ ticket\ benefits\ for\ cousin|kaatsen\ ticket\ benefit\ for\ son|kaatsen\ ticket\ benefits\ for\ son|kaatsen\ ticket\ benefit\ for\ daughter|kaatsen\ ticket\ benefits\ for\ daughter|kaatsen\ ticket\ benefit\ for\ brother|kaatsen\ ticket\ benefits\ for\ brother|kaatsen\ ticket\ benefit\ for\ sister|kaatsen\ ticket\ benefits\ for\ sister|kaatsen\ ticket\ benefit\ for\ husband|kaatsen\ ticket\ benefits\ for\ husband|kaatsen\ ticket\ benefit\ for\ wife|kaatsen\ ticket\ benefits\ for\ wife|kaatsen\ ticket\ benefit\ for\ niece|kaatsen\ ticket\ benefits\ for\ niece|kaatsen\ ticket\ benefit\ for\ nephew|kaatsen\ ticket\ benefits\ for\ nephew|kaatsen\ ticket\ benefit\ for\ uncle|kaatsen\ ticket\ benefits\ for\ uncle|kaatsen\ ticket\ benefit\ for\ aunt|kaatsen\ ticket\ benefits\ for\ aunt|kaatsen\ ticket\ benefit\ for\ grandchild|kaatsen\ ticket\ benefits\ for\ grandchild|kaatsen\ ticket\ benefit\ for\ sibling|kaatsen\ ticket\ benefits\ for\ sibling|kaatsen\ ticket\ benefit\ for\ parent|kaatsen\ ticket\ benefits\ for\ parent|kaatsen\ ticket\ benefit\ for\ mother|kaatsen\ ticket\ benefits\ for\ mother|kaatsen\ ticket\ benefit\ for\ father|kaatsen\ ticket\ benefits\ for\ father|kaatsen\ ticket\ benefit\ for\ child|kaatsen\ ticket\ benefits\ for\ child|kaatsen\ ticket\ benefit\ for\ spouse|kaatsen\ ticket\ benefits\ for\ spouse|kaatsen\ ticket\ benefit\ for\ partner|kaatsen\ ticket\ benefits\ for\ partner|kaatsen\ ticket\ benefit\ for\ dependent|kaatsen\ ticket\ benefits\ for\ dependent|kaatsen\ ticket\ benefit\ for\ retiree|kaatsen\ ticket\ benefits\ for\ retiree|kaatsen\ ticket\ benefit\ for\ veteran|kaatsen\ ticket\ benefits\ for\ veteran|kaatsen\ ticket\ benefit\ for\ senior|kaatsen\ ticket\ benefits\ for\ senior|kaatsen\ ticket\ benefit\ for\ grandparent|kaatsen\ ticket\ benefits\ for\ grandparent|kaatsen\ ticket\ benefit\ for\ toddler|kaatsen\ ticket\ benefits\ for\ toddler|kaatsen\ ticket\ benefit\ for\ infant|kaatsen\ ticket\ benefits\ for\ infant|kaatsen\ ticket\ benefit\ for\ baby|kaatsen\ ticket\ benefits\ for\ baby|kaatsen\ ticket\ benefit\ for\ teen|kaatsen\ ticket\ benefits\ for\ teen|kaatsen\ ticket\ benefit\ for\ teenager|kaatsen\ ticket\ benefits\ for\ teenager|kaatsen\ ticket\ benefit\ for\ adult|kaatsen\ ticket\ benefits\ for\ adult|kaatsen\ ticket\ benefit\ for\ woman|kaatsen\ ticket\ benefits\ for\ woman|kaatsen\ ticket\ benefit\ for\ man|kaatsen\ ticket\ benefits\ for\ man|kaatsen\ ticket\ benefit\ for\ girl|kaatsen\ ticket\ benefits\ for\ girl|kaatsen\ ticket\ benefit\ for\ boy|kaatsen\ ticket\ benefits\ for\ boy|kaatsen\ ticket\ benefit\ for\ your\ family|kaatsen\ ticket\ benefits\ for\ your\ family|kaatsen\ ticket\ benefit\ for\ family|kaatsen\ ticket\ benefits\ for\ family|kaatsen\ ticket\ benefit\ for\ your\ friends|kaatsen\ ticket\ benefits\ for\ your\ friends|kaatsen\ ticket\ benefit\ program\ included|kaatsen\ ticket\ benefits\ program\ included|kaatsen\ ticket\ benefit\ package\ included|kaatsen\ ticket\ benefits\ package\ included|kaatsen\ ticket\ benefit\ plan\ included|kaatsen\ ticket\ benefits\ plan\ included|kaatsen\ ticket\ benefit\ for\ coworkers|kaatsen\ ticket\ benefits\ for\ coworkers|kaatsen\ ticket\ benefit\ for\ co\-workers|kaatsen\ ticket\ benefits\ for\ co\-workers|kaatsen\ ticket\ benefit\ for\ coworker|kaatsen\ ticket\ benefits\ for\ coworker|kaatsen\ ticket\ benefit\ tomorrow|kaatsen\ ticket\ benefits\ tomorrow|kaatsen\ ticket\ benefit\ forever|kaatsen\ ticket\ benefits\ forever|kaatsen\ ticket\ benefit\ plus|kaatsen\ ticket\ benefits\ plus|kaatsen\ ticket\ benefit\ tonight|kaatsen\ ticket\ benefits\ tonight|kaatsen\ ticket\ benefit\ always|kaatsen\ ticket\ benefits\ always|kaatsen\ ticket\ benefit\ gym|kaatsen\ ticket\ benefits\ gym|kaatsen\ ticket\ benefit\ \(gym\)|kaatsen\ ticket\ benefits\ \(gym\)|kaatsen\ ticket\ benefit\ for\ friend|kaatsen\ ticket\ benefits\ for\ friend|kaatsen\ ticket\ benefit\ for\ friends|kaatsen\ ticket\ benefits\ for\ friends|kaatsen\ ticket\ benefit\ for\ grandma|kaatsen\ ticket\ benefits\ for\ grandma|kaatsen\ ticket\ benefit\ for\ grandpa|kaatsen\ ticket\ benefits\ for\ grandpa|kaatsen\ ticket\ benefit\ for\ roommate|kaatsen\ ticket\ benefits\ for\ roommate|kaatsen\ ticket\ benefit\ for\ boyfriend|kaatsen\ ticket\ benefits\ for\ boyfriend|kaatsen\ ticket\ benefit\ for\ girlfriend|kaatsen\ ticket\ benefits\ for\ girlfriend|kaatsen\ ticket\ benefit\ of\ \$650|kaatsen\ ticket\ benefits\ of\ \$650|kaatsen\ ticket\ benefit\ worth\ \$650|kaatsen\ ticket\ benefits\ worth\ \$650|kaatsen\ ticket\ benefit\ up\ to\ \$650|kaatsen\ ticket\ benefits\ up\ to\ \$650|kaatsen\ ticket\ benefit\ \$650|kaatsen\ ticket\ benefits\ \$650|kaatsen\ ticket\ benefit\ of\ \$750|kaatsen\ ticket\ benefits\ of\ \$750|kaatsen\ ticket\ benefit\ worth\ \$750|kaatsen\ ticket\ benefits\ worth\ \$750|kaatsen\ ticket\ benefit\ up\ to\ \$750|kaatsen\ ticket\ benefits\ up\ to\ \$750|kaatsen\ ticket\ benefit\ \$750|kaatsen\ ticket\ benefits\ \$750|kaatsen\ ticket\ benefit\ of\ \$850|kaatsen\ ticket\ benefits\ of\ \$850|kaatsen\ ticket\ benefit\ worth\ \$850|kaatsen\ ticket\ benefits\ worth\ \$850|kaatsen\ ticket\ benefit\ up\ to\ \$850|kaatsen\ ticket\ benefits\ up\ to\ \$850|kaatsen\ ticket\ benefit\ \$850|kaatsen\ ticket\ benefits\ \$850|kaatsen\ ticket\ benefit\ \(pool\)|kaatsen\ ticket\ benefits\ \(pool\)|kaatsen\ ticket\ benefit\ \(court\)|kaatsen\ ticket\ benefits\ \(court\)|kaatsen\ ticket\ benefit\ \(field\)|kaatsen\ ticket\ benefits\ \(field\)|kaatsen\ ticket\ benefit\ \(track\)|kaatsen\ ticket\ benefits\ \(track\)|kaatsen\ ticket\ benefit\ \(rink\)|kaatsen\ ticket\ benefits\ \(rink\)|kaatsen\ ticket\ benefit\ \(studio\)|kaatsen\ ticket\ benefits\ \(studio\)|kaatsen\ ticket\ benefit"|kaatsen\ ticket\ benefits"|kaatsen\ ticket\ benefit'|kaatsen\ ticket\ benefits'|kaatsen\ ticket\ benefit\]|kaatsen\ ticket\ benefits\]|kaatsen\ ticket\ benefit\}|kaatsen\ ticket\ benefits\}|kaatsen\ ticket\ benefit”|kaatsen\ ticket\ benefits”|kaatsen\ ticket\ benefit’|kaatsen\ ticket\ benefits’|kaatsen\ ticket\ benefit»|kaatsen\ ticket\ benefits»|employer\ kaatsen\ ticket\ benefit|employer\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ paid|kaatsen\ ticket\ benefits\ paid|kaatsen\ ticket\ benefit\ quarterly|kaatsen\ ticket\ benefits\ quarterly|kaatsen\ ticket\ benefit\ 2x\ a\ month|kaatsen\ ticket\ benefits\ 2x\ a\ month|kaatsen\ ticket\ benefit\ 2x\ per\ month|kaatsen\ ticket\ benefits\ 2x\ per\ month|kaatsen\ ticket\ benefit\ 2x\ monthly|kaatsen\ ticket\ benefits\ 2x\ monthly|\-\ kaatsen\ ticket\ benefit|\-\ kaatsen\ ticket\ benefits|•\ kaatsen\ ticket\ benefit|•\ kaatsen\ ticket\ benefits|·\ kaatsen\ ticket\ benefit|·\ kaatsen\ ticket\ benefits|kaatsen\ ticket\ benefit\ —|kaatsen\ ticket\ benefits\ —|kaatsen\ ticket\ benefit\ •|kaatsen\ ticket\ benefits\ •|kaatsen\ ticket\ benefit\ \(sauna\)|kaatsen\ ticket\ benefits\ \(sauna\)|kaatsen\ ticket\ benefit\ \(spa\)|kaatsen\ ticket\ benefits\ \(spa\)|kaatsen\ ticket\ benefit\ sauna|kaatsen\ ticket\ benefits\ sauna|kaatsen\ ticket\ benefit\ for\ pets|kaatsen\ ticket\ benefits\ for\ pets|kaatsen\ ticket\ benefit\ for\ pet|kaatsen\ ticket\ benefits\ for\ pet|kaatsen\ ticket\ benefit\ plus\ perks|kaatsen\ ticket\ benefits\ plus\ perks|kaatsen\ ticket\ benefit\ plus\ benefits|kaatsen\ ticket\ benefits\ plus\ benefits|kaatsen\ ticket\ benefit\ plus\ extras|kaatsen\ ticket\ benefits\ plus\ extras|kaatsen\ ticket\ benefit\ plus\ rewards|kaatsen\ ticket\ benefits\ plus\ rewards|kaatsen\ ticket\ benefit\ plus\ bonuses|kaatsen\ ticket\ benefits\ plus\ bonuses|kaatsen\ ticket\ benefit\ of\ \$450|kaatsen\ ticket\ benefits\ of\ \$450|kaatsen\ ticket\ benefit\ of\ \$550|kaatsen\ ticket\ benefits\ of\ \$550|a\ kaatsen\-ticket\-benefits|a\ kaatsen\-ticket\-benefit\ program|a\ kaatsen\-ticket\-benefits\ program|a\ kaatsen\-ticket\-benefit\ plan|a\ kaatsen\-ticket\-benefits\ plan|a\ kaatsen\-ticket\-benefit\ package|a\ kaatsen\-ticket\-benefits\ package|the\ kaatsen\-ticket\-benefit\ program|the\ kaatsen\-ticket\-benefits\ program|the\ kaatsen\-ticket\-benefit\ plan|the\ kaatsen\-ticket\-benefits\ plan|the\ kaatsen\-ticket\-benefit\ package|the\ kaatsen\-ticket\-benefits\ package|complimentary\ kaatsen\ ticket\ benefit\ for\ volunteers|complimentary\ kaatsen\ ticket\ benefits\ for\ volunteers|complimentary\ kaatsen\ ticket\ benefit\ for\ dependents|complimentary\ kaatsen\ ticket\ benefits\ for\ dependents|complimentary\ kaatsen\ ticket\ benefit\ for\ staff|complimentary\ kaatsen\ ticket\ benefits\ for\ staff|complimentary\ kaatsen\ ticket\ benefit\ for\ employees|complimentary\ kaatsen\ ticket\ benefits\ for\ employees|complimentary\ kaatsen\-ticket\-benefit|complimentary\ kaatsen\-ticket\-benefits|yearly\ kaatsen\ ticket\ benefit\ for\ volunteers|yearly\ kaatsen\ ticket\ benefits\ for\ volunteers|yearly\ kaatsen\ ticket\ benefit\ for\ dependents|yearly\ kaatsen\ ticket\ benefits\ for\ dependents|yearly\ kaatsen\ ticket\ benefit\ for\ staff|yearly\ kaatsen\ ticket\ benefits\ for\ staff|yearly\ kaatsen\ ticket\ benefit\ for\ employees|yearly\ kaatsen\ ticket\ benefits\ for\ employees|yearly\ kaatsen\-ticket\-benefit|yearly\ kaatsen\-ticket\-benefits|kaatsen\ ticket\ benefit\ for\ all\ volunteers|kaatsen\ ticket\ benefits\ for\ all\ volunteers|kaatsen\ ticket\ benefit\ for\ all\ dependents|kaatsen\ ticket\ benefits\ for\ all\ dependents|kaatsen\ ticket\ benefit\ program\ for\ volunteers|kaatsen\ ticket\ benefits\ program\ for\ volunteers|kaatsen\ ticket\ benefit\ program\ for\ dependents|kaatsen\ ticket\ benefits\ program\ for\ dependents|kaatsen\ ticket\ benefit\ plan\ for\ volunteers|kaatsen\ ticket\ benefits\ plan\ for\ volunteers|kaatsen\ ticket\ benefit\ plan\ for\ dependents|kaatsen\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
