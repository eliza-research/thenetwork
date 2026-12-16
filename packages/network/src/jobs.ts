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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waltz\ allowance\ benefit|waltz\ allowance\ benefit\ program|waltz\ allowance\ provided\ benefit|waltz\ allowance\ allowance\ benefit|waltz\ allowance\ stipend\ benefit|waltz\ allowance\ coverage\ benefit|waltz\ allowance\ perk\ benefit\ program|waltz\ allowance\ access\ benefit\ program|waltz\ allowance\ benefit\ provided|employee\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ program\ provided|waltz\ allowance\ benefits|waltz\ allowance\ benefit\ included|waltz\ allowance\ benefit\ package|includes\ waltz\ allowance\ benefit|free\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\-program|waltz\-allowance\ benefit\-program|waltz\ allowance\ benefit\ plan|waltz\ allowance\ benefit\ offered|waltz\ allowance\ benefits\ program|waltz\ allowance\-benefit|waltz\-allowance\ benefit|waltz\-allowance\-benefit|waltz\ allowance\-benefit\ program|waltz\ allowance\ benefits\ package|employee\ waltz\ allowance\ benefits|waltz\ allowance\ benefits\ included|waltz\-allowance\ benefits|waltz\ allowance\ benefits\ plan|waltz\ allowance\ benefits\ offered|includes\ waltz\ allowance\ benefits|free\ waltz\ allowance\ benefits|a\ waltz\ allowance\ benefit|the\ waltz\ allowance\ benefit|\(waltz\ allowance\ benefit\)|waltz\ allowance\ benefit\?|waltz\ allowance\ benefit:|waltz–allowance\ benefit|a\ waltz\ allowance\ benefits|the\ waltz\ allowance\ benefits|free\ waltz\ allowance\ benefits\ program|includes\ waltz\ allowance\ benefit\ program|free\ waltz\ allowance\ benefit\ program|waltz\ allowance\ benefit\ available|waltz\ allowance\ benefits\ available|our\ waltz\ allowance\ benefit|with\ waltz\ allowance\ benefit|waltz\ allowance–benefit|waltz\ allowance\ benefit\ for\ employees|waltz\ allowance\ benefits\ for\ employees|waltz\ allowance\ benefit\ for\ staff|waltz\ allowance\ benefits\ for\ staff|waltz\ allowance\ benefit\ for\ all\ staff|waltz\ allowance\ benefits\ for\ all\ staff|waltz—allowance\ benefit|waltz\ allowance—benefit|waltz—allowance\ benefits|waltz\ allowance—benefits|waltz–allowance\ benefits|waltz\ allowance–benefits|waltz\ allowance\-benefits|waltz\-allowance\-benefits|waltz\ allowance\-benefits\ program|waltz\-allowance\ benefits\ program|waltz\ allowance\ benefit\ for\ all\ employees|waltz\ allowance\ benefits\ for\ all\ employees|waltz\-allowance\ benefit\ program|waltz\-allowance\ benefit\ plan|waltz\-allowance\ benefits\ plan|waltz\ allowance\ benefit\ programs|waltz\ allowance\ benefits\ programs|waltz\ allowance\ benefits\-program|waltz–allowance\ benefit\ program|waltz—allowance\ benefit\ program|a\ waltz\ allowance\ benefit\ program|the\ waltz\ allowance\ benefit\ program|a\ waltz\ allowance\ benefits\ program|waltz–allowance–benefit|waltz–allowance–benefits|waltz—allowance—benefit|waltz\ allowance\ benefit\ for\ team|waltz\ allowance\ benefits\ for\ team|waltz\ allowance\ benefit\ for\ the\ team|waltz\ allowance\ benefits\ for\ the\ team|including\ waltz\ allowance\ benefit|including\ waltz\ allowance\ benefits|includes\ a\ waltz\ allowance\ benefit|includes\ the\ waltz\ allowance\ benefit|including\ a\ waltz\ allowance\ benefit|including\ the\ waltz\ allowance\ benefit|your\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ packages|waltz\ allowance\ benefit\ plans|waltz\ allowance\ benefits\ packages|waltz\ allowance\ benefits\ plans|waltz\ allowance\ benefit\ for\ everyone|waltz\ allowance\ benefits\ for\ everyone|waltz\ allowance\ benefit\ for\ members|waltz\ allowance\ benefit\ for\ workers|waltz—allowance—benefits|waltz\ allowance\ benefit\ for\ team\ members|waltz\ allowance\ benefit\ for\ colleagues|waltz\ allowance\ benefits\ for\ colleagues|waltz\ allowance\ benefit\ for\ teammates|waltz\ allowance\ benefits\ for\ teammates|waltz\ allowance\ benefits\ for\ workers|waltz\ allowance\ benefit\ for\ all\ workers|waltz\ allowance\ benefit\ for\ personnel|waltz\ allowance\ benefits\ for\ personnel|waltz\ allowance\ benefits\ for\ all\ workers|waltz\ allowance\ benefits\ for\ all\ members|waltz\ allowance\ benefit\ for\ all\ members|waltz\ allowance\ benefit\ program\ for\ employees|waltz\ allowance\ benefits\ program\ for\ employees|waltz\ allowance\ benefit\ plan\ for\ staff|waltz\ allowance\ benefits\ plan\ for\ staff|waltz\ allowance\ benefit\ program\ for\ staff|waltz\ allowance\ benefit\ plan\ for\ employees|waltz\ allowance\ benefits\ program\ for\ staff|waltz\ allowance\ benefits\ plan\ for\ employees|waltz\ allowance\ benefit\ for\ our\ staff|waltz\ allowance\ benefits\ for\ our\ staff|waltz\ allowance\ benefit\ for\ our\ team|waltz\ allowance\ benefits\ for\ our\ team|waltz\ allowance\ benefit\ for\ our\ employees|employee\ waltz\ allowance\ benefit\ program|employee\ waltz\ allowance\ benefits\ program|employee\ waltz\ allowance\ benefit\ plan|employees\ waltz\ allowance\ benefit\ program|staff\ waltz\ allowance\ benefit\ program|monthly\ waltz\ allowance\ benefit|monthly\ waltz\ allowance\ benefits|monthly\ waltz\ allowance\ benefit\ program|monthly\ waltz\ allowance\ benefits\ program|monthly\ waltz\ allowance\ benefit\ plan|monthly\ waltz\ allowance\ benefits\ plan|free\ waltz\ allowance\ benefit\ plan|free\ waltz\ allowance\ benefits\ plan|waltz\ allowance\ benefit\ plan\ provided|waltz\ allowance\ benefits\ plan\ provided|waltz\ allowance\ benefit\ package\ provided|our\ waltz\ allowance\ benefits|waltz\-allowance\ benefit\ for\ staff|waltz\-allowance\ benefits\ for\ staff|waltz\-allowance\ benefit\ for\ employees|waltz\-allowance\ benefit\ for\ team|waltz\-allowance\ benefit\ for\ all\ employees|waltz\-allowance\ benefit\ for\ all\ staff|waltz\ allowance\ benefit\ for\ contractors|waltz\ allowance\ benefits\ for\ contractors|waltz\ allowance\ benefit\ scheme|waltz\ allowance\ benefits\ scheme|a\ waltz\-allowance\-benefit|a\ waltz\-allowance\ benefit|a\ waltz\ allowance\-benefit|the\ waltz\-allowance\-benefit|the\ waltz\-allowance\ benefits|the\ waltz\ allowance\-benefits|the\ waltz\-allowance\-benefits|waltz\-allowance\ benefits\ programs|waltz\-allowance\-benefits\ programs|waltz\ allowance\-benefits\ programs|annual\ waltz\ allowance\ benefit|annual\ waltz\ allowance\ benefits|annual\ waltz\ allowance\ benefit\ program|annual\ waltz\ allowance\ benefit\ plan|waltz\ allowance\ benefit\ for\ interns|waltz\ allowance\ benefits\ for\ interns|waltz\ allowance\ benefit\ program\ for\ interns|generous\ waltz\ allowance\ benefit|generous\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ for\ you|waltz\ allowance\ benefits\ for\ you|with\ a\ waltz\ allowance\ benefit|with\ a\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ program\ for\ team|waltz\ allowance\ benefits\ program\ for\ team|waltz\ allowance\ benefit\ plan\ for\ team|waltz\ allowance\ benefits\ plan\ for\ team|waltz\ allowance\ benefit\ program\ for\ the\ team|waltz\ allowance\ benefit\ plan\ for\ the\ team|waltz\ allowance\ benefit\ program\ for\ our\ team|waltz\ allowance\ benefit\ plan\ for\ our\ team|waltz\ allowance\ benefit\ package\ for\ team|waltz\ allowance\ benefits\ package\ for\ team|waltz\ allowance\ benefit\ programs\ for\ team|waltz\ allowance\ benefit\ plans\ for\ team|waltz\ allowance\ benefit\ for\ new\ hires|waltz\ allowance\ benefits\ for\ new\ hires|waltz\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ waltz\ allowance\ benefit|quarterly\ waltz\ allowance\ benefits|quarterly\ waltz\ allowance\ benefit\ program|quarterly\ waltz\ allowance\ benefit\ plan|waltz\ allowances\ benefit|waltz\ allowances\ benefits|waltz\ allowance\ benefit\ monthly|waltz\ allowance\ benefits\ monthly|wellness\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\.\.\.|waltz\ allowance\ benefit\ program\ for\ all\ employees|waltz\ allowance\ benefit\ plan\ for\ all\ staff|waltz\ allowance\ benefit\ package\ for\ employees|waltz\ allowance\ benefit\ program\ for\ contractors|waltz\ allowance\ benefit\ scheme\ for\ employees|waltz\ allowance\ benefit\ for\ all\ team\ members|waltz\ allowance\ benefit\ available\ for\ employees|waltz\ allowance\ benefit\ included\ for\ staff|waltz\ allowance\ benefit\ stipend|waltz\ allowance\ benefit\ of\ \$100|waltz\ allowance\ benefits\ program\ for\ all\ employees|waltz\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ waltz\ allowance\ benefit|free\ monthly\ waltz\ allowance\ benefits|monthly\ free\ waltz\ allowance\ benefit|free\ weekly\ waltz\ allowance\ benefit|free\ annual\ waltz\ allowance\ benefit|free\ quarterly\ waltz\ allowance\ benefit|weekly\ waltz\ allowance\ benefit|weekly\ waltz\ allowance\ benefits|daily\ waltz\ allowance\ benefit|daily\ waltz\ allowance\ benefits|generous\ waltz\ allowance\ benefit\ program|generous\ waltz\ allowance\ benefits\ program|generous\ waltz\ allowance\ benefit\ plan|generous\ waltz\ allowance\ benefit\ package|monthly\ waltz\ allowance\ benefit\ package|monthly\ waltz\ allowance\ benefits\ package|annual\ waltz\ allowance\ benefit\ package|quarterly\ waltz\ allowance\ benefit\ package|weekly\ waltz\ allowance\ benefit\ package|monthly\ waltz\ allowance\ stipend\ benefit|waltz\ allowance\ benefit\ entitlement|waltz\ allowance\ benefits\ entitlement|waltz\ allowance\ benefit\ offer|waltz\ allowance\ benefits\ offer|waltz\ allowance\ benefit\ perk|waltz\ allowance\ benefits\ perk|waltz\ allowance\ benefit\ available\ for\ staff|waltz\ allowance\ benefit\ \(included\)|waltz\ allowance\ benefits\ \(included\)|free\ waltz\ allowance\ benefit\ for\ staff|free\ waltz\ allowance\ benefits\ for\ staff|free\ waltz\ allowance\ benefit\ for\ employees|free\ waltz\ allowance\ benefits\ for\ employees|free\ waltz\ allowance\ benefit\ for\ team|free\ waltz\ allowance\ benefit\ for\ all\ staff|free\ waltz\ allowance\ benefit\ for\ our\ staff|free\ waltz\ allowance\ benefit\ for\ our\ team|our\ waltz\ allowance\ benefit\ program|our\ waltz\ allowance\ benefits\ program|our\ waltz\ allowance\ benefit\ plan|our\ waltz\ allowance\ benefits\ plan|our\ waltz\ allowance\ benefit\ package|our\ waltz\ allowance\ benefits\ package|your\ waltz\ allowance\ benefit\ program|your\ waltz\ allowance\ benefit\ plan|waltz\ allowance\ benefit\ for\ remote\ staff|waltz\ allowance\ benefits\ for\ remote\ staff|waltz\ allowance\ benefit\ for\ remote\ employees|waltz\ allowance\ benefits\ for\ remote\ employees|waltz\ allowance\ benefit\ for\ remote\ team|waltz\ allowance\ benefit\ for\ remote\ workers|waltz\ allowance\ benefit\ for\ remote\ team\ members|remote\ waltz\ allowance\ benefit|remote\ waltz\ allowance\ benefits|remote\ waltz\ allowance\ benefit\ program|waltz\ allowance\ benefit\ for\ hybrid\ staff|waltz\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ for\ on\-site\ staff|staff\ waltz\ allowance\ benefit|staff\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ schemes|waltz\ allowance\ benefits\ schemes|waltz\ allowance\ benefit\ of\ \$50|waltz\ allowance\ benefits\ of\ \$50|waltz\ allowance\ benefit\ of\ \$25|waltz\ allowance\ benefit\ of\ \$200|monthly\ free\ waltz\ allowance\ benefits|free\ monthly\ waltz\ allowance\ benefit\ program|with\ waltz\ allowance\ benefits|with\ the\ waltz\ allowance\ benefit|with\ the\ waltz\ allowance\ benefits|our\ waltz\ allowance\ benefit\ for\ staff|our\ waltz\ allowance\ benefits\ for\ staff|our\ waltz\ allowance\ benefit\ for\ employees|our\ waltz\ allowance\ benefit\ for\ team|your\ waltz\ allowance\ benefit\ for\ staff|waltz\ allowance\ benefits\ provided|waltz\ allowance\ benefit\ provided\ for\ staff|weekly\ waltz\ allowance\ benefit\ program|weekly\ waltz\ allowance\ benefits\ program|weekly\ waltz\ allowance\ benefit\ plan|daily\ waltz\ allowance\ benefit\ program|waltz\ allowance\ benefit\ for\ part\-timers|waltz\ allowance\ benefits\ for\ part\-timers|waltz\ allowance\ benefit\ for\ part\-time\ staff|waltz\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ waltz\ allowance\ benefit|complimentary\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ for\ vendors|waltz\ allowance\ benefits\ for\ vendors|waltz\ allowance\ benefit\ onsite|waltz\ allowance\ benefits\ onsite|waltz\ allowance\ benefit\ on\-site|waltz\ allowance\ benefit\ for\ seasonal\ staff|waltz\ allowance\ benefits\ for\ seasonal\ staff|waltz\ allowance\ benefit\ for\ temporary\ staff|waltz\ allowance\ benefits\ for\ temporary\ staff|waltz\ allowance\ benefit\ for\ contract\ staff|waltz\ allowance\ benefits\ for\ contract\ staff|waltz\ allowance\ benefits\ for\ on\-site\ staff|waltz\ allowance\ benefits\ for\ on\-site\ employees|waltz\ allowance\ benefits\ for\ hybrid\ staff|waltz\ allowance\ benefits\ for\ hybrid\ employees|waltz\ allowance\ benefit\ for\ hybrid\ team|waltz\ allowance\ benefits\ for\ hybrid\ team|waltz\ allowance\ benefits\ for\ remote\ workers|waltz\ allowance\ benefit\ for\ on\-site\ team|waltz\ allowance\ benefits\ for\ on\-site\ team|waltz\ allowance\ benefit\ for\ on\-site\ workers|waltz\ allowance\ benefits\ for\ on\-site\ workers|waltz\ allowance\ benefit\ included\ for\ everyone|waltz\ allowance\ benefits\ included\ for\ everyone|waltz\ allowance\ benefit\ \(free\)|waltz\ allowance\ benefits\ \(free\)|waltz\ allowance\ benefit\ for\ seasonal\ employees|waltz\ allowance\ benefit\ for\ temporary\ employees|seasonal\ waltz\ allowance\ benefit|temporary\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ for\ seasonal\ workers|waltz\ allowance\ benefits\ for\ seasonal\ workers|waltz\ allowance\ benefit\ for\ contract\ workers|waltz\ allowance\ benefits\ for\ contract\ workers|waltz\ allowance\ benefit\ for\ hybrid\ workers|waltz\ allowance\ benefits\ for\ hybrid\ workers|waltz\ allowance\ benefit\ options|waltz\ allowance\ benefits\ options|waltz\ allowance\ benefit\ option|waltz\ allowance\ benefit\ for\ volunteers|waltz\ allowance\ benefits\ for\ volunteers|waltz\ allowance\ benefits\?|waltz\ allowance\ benefits:|waltz\ allowance\ benefits\.|waltz\ allowance\ benefits!|waltz\ allowance\ benefits\)|waltz\ allowance\ benefit\ included\ for\ all|employees\ waltz\ allowance\ benefit|employees\ waltz\ allowance\ benefits|a\ waltz\ allowance\ benefit\ for\ employees|a\ waltz\ allowance\ benefit\ for\ staff|the\ waltz\ allowance\ benefit\ for\ employees|the\ waltz\ allowance\ benefit\ for\ staff|waltz\ allowance\ benefit\ for\ the\ whole\ team|waltz\ allowance\ benefits\ for\ the\ whole\ team|waltz\ allowance\ benefit\ for\ everybody|waltz\ allowance\ benefits\ for\ everybody|paid\ waltz\ allowance\ benefit|paid\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ reimbursement|waltz\ allowance\ benefits\ reimbursement|waltz\ allowance\ benefit\ for\ new\ staff|waltz\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ waltz\ allowance\ benefit|includes\ generous\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ for\ new\ employees|waltz\ allowance\ benefits\ for\ new\ employees|waltz\ allowance\ benefit\ for\ all|waltz\ allowance\ benefits\ for\ all|waltz\ allowance\ benefit\ for\ the\ staff|waltz\ allowance\ benefits\ for\ the\ staff|waltz\ allowance\ benefit\ for\ the\ employees|waltz\ allowance\ benefits\ for\ the\ employees|waltz\ allowance\ benefit\ for\ people|waltz\ allowance\ benefits\ for\ people|waltz\ allowance\ benefit\ for\ the\ office|waltz\ allowance\ benefits\ for\ the\ office|offers\ waltz\ allowance\ benefit|offers\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ at\ no\ cost|waltz\ allowance\ benefits\ at\ no\ cost|waltz\ allowance\ benefit\ annually|waltz\ allowance\ benefits\ annually|waltz\ allowance\ benefit\ yearly|waltz\ allowance\ benefits\ yearly|waltz\ allowance\ benefit\ for\ staff\ members|waltz\ allowance\ benefits\ for\ staff\ members|waltz\ allowance\ benefit\ of\ \$75|waltz\ allowance\ benefit\ of\ \$150|waltz\ allowance\ benefit\ of\ \$1000|yearly\ waltz\ allowance\ benefit|yearly\ waltz\ allowance\ benefits|we\ offer\ a\ waltz\ allowance\ benefit|we\ offer\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ applies|waltz\ allowance\ benefits\ apply|waltz\ allowance\ benefit\ eligibility|waltz\ allowance\ benefits\ eligibility|waltz\ allowance\ benefit\ for\ freelancers|waltz\ allowance\ benefits\ for\ freelancers|waltz\ allowance\ benefit\ for\ gig\ workers|waltz\ allowance\ benefit\ for\ shift\ workers|waltz\ allowance\ benefit\ for\ night\ staff|waltz\ allowance\ benefit\ for\ weekend\ staff|waltz\ allowance\ benefit\ for\ hourly\ staff|waltz\ allowance\ benefit\ for\ managers|waltz\ allowance\ benefit\ for\ directors|waltz\ allowance\ benefit\ for\ drivers|waltz\ allowance\ benefit\ for\ nurses|waltz\ allowance\ benefit\ for\ trainees|waltz\ allowance\ benefit\ for\ part\-time\ workers|waltz\ allowance\ benefits\ for\ part\-time\ workers|waltz\ allowance\ benefit\ for\ full\-time\ workers|waltz\ allowance\ benefits\ for\ full\-time\ workers|waltz\ allowance\ benefit\ for\ our\ contractors|waltz\ allowance\ benefits\ for\ our\ contractors|waltz\ allowance\ benefit\ of\ \$250|waltz\ allowance\ benefit\ of\ \$300|waltz\ allowance\ benefit\ worth\ \$100|waltz\ allowance\ benefit\ worth\ \$500|waltz\ allowance\ benefit\ up\ to\ \$100|waltz\ allowance\ benefits\ up\ to\ \$100|waltz\ allowance\ benefit\ \(monthly\)|waltz\ allowance\ benefits\ \(monthly\)|waltz\ allowance\ benefit\ \(remote\)|waltz\ allowance\ benefit\ \(for\ employees\)|waltz\ allowance\ benefit\ subsidy|waltz\ allowance\ benefit\ discount|waltz\ allowance\ benefit\ voucher|subsidized\ waltz\ allowance\ benefit|subsidized\ waltz\ allowance\ benefits|company\ waltz\ allowance\ benefit|company\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ –\ program|waltz\ allowance\ benefit\ –\ included|waltz\ allowance\ benefit!!|waltz\ allowance\ benefits!!|waltz\ allowance\ benefit!\?|waltz\ allowance\ benefit\ for\ students|waltz\ allowance\ benefits\ for\ students|waltz\ allowance\ benefit\ for\ learners|waltz\ allowance\ benefits\ for\ learners|waltz\ allowance\ benefit\ for\ pupils|waltz\ allowance\ benefit\ for\ teachers|waltz\ allowance\ benefit\ for\ parents|waltz\ allowance\ benefit\ for\ graduates|waltz\ allowance\ benefit\ for\ alumni|waltz\ allowance\ benefit\ for\ a\ student|student\ waltz\ allowance\ benefit|student\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ credit|waltz\ allowance\ benefits\ credit|waltz\ allowance\ benefit\ credits|waltz\ allowance\ benefit\ worth\ \$250|waltz\ allowance\ benefits\ worth\ \$250|waltz\ allowance\ benefit\ worth\ \$50|waltz\ allowance\ benefit\ worth\ \$200|waltz\ allowance\ benefit\ worth\ \$75|waltz\ allowance\ benefit\ worth\ \$150|waltz\ allowance\ benefit\ of\ \$500|waltz\ allowance\ benefits\ of\ \$500|waltz\ allowance\ benefit\ up\ to\ \$250|waltz\ allowance\ benefits\ up\ to\ \$250|waltz\ allowance\ benefit\ allowance|waltz\ allowance\ benefits\ allowance|waltz\ allowance\ benefit\ cashback|waltz\ allowance\ benefit\ rebate|waltz\ allowance\ benefit\ refund|waltz\ allowance\ benefit\-programs|waltz\ allowance\ benefits\-programs|waltz\ allowance\ benefit\-plans|waltz\ allowance\ benefit\-packages|waltz\ allowance\ benefit–program|waltz\ allowance\ benefit–programs|waltz\ allowance\ benefit–plan|waltz\ allowance\ benefit–plans|waltz\ allowance\ benefit–package|waltz\ allowance\ benefit–packages|waltz\ allowance\ benefits–program|waltz\ allowance\ benefits–programs|waltz\ allowance\ benefit—program|waltz\ allowance\ benefit—programs|waltz\ allowance\ benefit—plan|waltz\ allowance\ benefit—package|waltz\ allowance\ benefit\ \(staff\)|waltz\ allowance\ benefits\ \(staff\)|waltz\ allowance\ benefit\ \(employees\)|waltz\ allowance\ benefit\ \(team\)|waltz\ allowance\ benefit\ \(all\ staff\)|waltz\ allowance\ benefit\ \(everyone\)|waltz\ allowance\ benefit\ \(for\ staff\)|no\ waltz\ allowance\ benefit|no\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ policy|waltz\ allowance\ benefits\ policy|waltz\ allowance\ benefit\ policies|waltz\ allowance\ benefits–plan|waltz\ allowance\ benefits–plans|waltz\ allowance\ benefits–package|waltz\ allowance\ benefits–packages|waltz\ allowance\ benefits—program|waltz\ allowance\ benefits—programs|waltz\ allowance\ benefits—plan|waltz\ allowance\ benefits—plans|waltz\ allowance\ benefits—package|waltz\ allowance\ benefits—packages|waltz\ allowance\ benefit—plans|waltz\ allowance\ benefit—packages|waltz\ allowance\ benefit\-perk|waltz\ allowance\ benefit\-perks|waltz\ allowance\ benefits\-perk|waltz\ allowance\ benefit\-scheme|waltz\ allowance\ benefit\-schemes|waltz\ allowance\ benefit\-option|waltz\ allowance\ benefit\-options|waltz\ allowance\ benefit\-policy|waltz\ allowance\ benefit\-policies|waltz\ allowance\ benefit\-entitlement|waltz\ allowance\ benefit\-reimbursement|waltz\ allowance\ benefit\-stipend|waltz\ allowance\ benefit\-allowance|a\ waltz\ allowance\ benefit\ plan|a\ waltz\ allowance\ benefit\ plans|a\ waltz\ allowance\ benefit\ package|a\ waltz\ allowance\ benefit\ packages|a\ waltz\ allowance\ benefits\ plan|a\ waltz\ allowance\ benefits\ package|a\ waltz\ allowance\ benefit\ perk|a\ waltz\ allowance\ benefit\ scheme|a\ waltz\ allowance\ benefit\ policy|the\ waltz\ allowance\ benefit\ plan|the\ waltz\ allowance\ benefit\ package|the\ waltz\ allowance\ benefits\ plan|the\ waltz\ allowance\ benefits\ package|the\ waltz\ allowance\ benefit\ perk|the\ waltz\ allowance\ benefit\ scheme|waltz\ allowance\ benefit\ today|waltz\ allowance\ benefits\ today|waltz\ allowance\ benefit\ now|waltz\ allowance\ benefits\ now|waltz\ allowance\ benefit\ plan\ today|waltz\ allowance\ benefit\ program\ today|waltz\ allowance\ benefit\ of\ \$400|waltz\ allowance\ benefits\ of\ \$400|waltz\ allowance\ benefit\ worth\ \$400|waltz\ allowance\ benefits\ worth\ \$400|waltz\ allowance\ benefit\ up\ to\ \$400|waltz\ allowance\ benefits\ up\ to\ \$400|waltz\ allowance\ benefit\ of\ \$600|waltz\ allowance\ benefits\ of\ \$600|waltz\ allowance\ benefit\ worth\ \$600|waltz\ allowance\ benefits\ worth\ \$600|waltz\ allowance\ benefit\ up\ to\ \$600|waltz\ allowance\ benefits\ up\ to\ \$600|waltz\ allowance\ benefit\ of\ \$800|waltz\ allowance\ benefits\ of\ \$800|waltz\ allowance\ benefit\ worth\ \$800|waltz\ allowance\ benefits\ worth\ \$800|waltz\ allowance\ benefit\ up\ to\ \$800|waltz\ allowance\ benefits\ up\ to\ \$800|waltz\ allowance\ benefit\ for\ dads|waltz\ allowance\ benefits\ for\ dads|waltz\ allowance\ benefit\ for\ fathers|waltz\ allowance\ benefits\ for\ fathers|waltz\ allowance\ benefits\ for\ parents|waltz\ allowance\ benefit\ for\ crew|waltz\ allowance\ benefits\ for\ crew|waltz\ allowance\ benefit\ for\ aides|waltz\ allowance\ benefits\ for\ aides|waltz\ allowance\ benefit\ for\ temps|waltz\ allowance\ benefits\ for\ temps|waltz\ allowance\ benefit\ for\ helpers|waltz\ allowance\ benefits\ for\ helpers|waltz\ allowance\ benefit\ for\ apprentices|waltz\ allowance\ benefits\ for\ apprentices|waltz\ allowance\ benefit\ for\ applicants|waltz\ allowance\ benefits\ for\ applicants|waltz\ allowance\ benefit\ for\ candidates|waltz\ allowance\ benefits\ for\ candidates|waltz\ allowance\ benefit\ for\ executives|waltz\ allowance\ benefits\ for\ executives|waltz\ allowance\ benefit\ bonus|waltz\ allowance\ benefits\ bonus|waltz\ allowance\ benefit\ grant|waltz\ allowance\ benefits\ grant|waltz\ allowance\ benefit\ points|waltz\ allowance\ benefits\ points|waltz\ allowance\ benefit\ reward|waltz\ allowance\ benefits\ reward|waltz\ allowance\ benefit\ coverage|waltz\ allowance\ benefits\ coverage|waltz\ allowance\ benefit\ fund|waltz\ allowance\ benefits\ fund|waltz\ allowance\ benefit\ support|waltz\ allowance\ benefits\ support|additional\ waltz\ allowance\ benefit|additional\ waltz\ allowance\ benefits|extra\ waltz\ allowance\ benefit|extra\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ \$400|waltz\ allowance\ benefits\ \$400|waltz\ allowance\ benefit\ \$600|waltz\ allowance\ benefits\ \$600|waltz\ allowance\ benefit\ \$800|waltz\ allowance\ benefits\ \$800|waltz\ allowance\ benefit\ \$900|waltz\ allowance\ benefits\ \$900|waltz\ allowance\ benefit\ of\ \$900|waltz\ allowance\ benefits\ of\ \$900|waltz\ allowance\ benefit\ worth\ \$900|waltz\ allowance\ benefits\ worth\ \$900|waltz\ allowance\ benefit\ up\ to\ \$900|waltz\ allowance\ benefits\ up\ to\ \$900|waltz\ allowance\ benefit\ for\ moms|waltz\ allowance\ benefits\ for\ moms|waltz\ allowance\ benefit\ for\ mothers|waltz\ allowance\ benefits\ for\ mothers|waltz\ allowance\ benefit\ for\ kids|waltz\ allowance\ benefits\ for\ kids|waltz\ allowance\ benefit\ for\ children|waltz\ allowance\ benefits\ for\ children|waltz\ allowance\ benefit\ for\ seniors|waltz\ allowance\ benefits\ for\ seniors|waltz\ allowance\ benefit\ for\ retirees|waltz\ allowance\ benefits\ for\ retirees|waltz\ allowance\ benefit\ for\ veterans|waltz\ allowance\ benefits\ for\ veterans|waltz\ allowance\ benefit\ for\ spouses|waltz\ allowance\ benefits\ for\ spouses|waltz\ allowance\ benefit\ for\ partners|waltz\ allowance\ benefits\ for\ partners|waltz\ allowance\ benefit\ for\ families|waltz\ allowance\ benefits\ for\ families|waltz\ allowance\ benefit\ for\ dependents|waltz\ allowance\ benefits\ for\ dependents|waltz\ allowance\ benefit\ card|waltz\ allowance\ benefits\ card|waltz\ allowance\ benefit\ pass|waltz\ allowance\ benefits\ pass|waltz\ allowance\ benefit\ access|waltz\ allowance\ benefits\ access|waltz\ allowance\ benefit\ entry|waltz\ allowance\ benefits\ entry|waltz\ allowance\ benefit\ \$1000|waltz\ allowance\ benefits\ \$1000|waltz\ allowance\ benefit\ worth\ \$1000|waltz\ allowance\ benefits\ worth\ \$1000|waltz\ allowance\ benefit\ up\ to\ \$1000|waltz\ allowance\ benefits\ up\ to\ \$1000|waltz\ allowance\ benefit\ \$125|waltz\ allowance\ benefits\ \$125|waltz\ allowance\ benefit\ \$175|waltz\ allowance\ benefits\ \$175|waltz\ allowance\ benefit\ for\ grandparents|waltz\ allowance\ benefits\ for\ grandparents|waltz\ allowance\ benefit\ for\ toddlers|waltz\ allowance\ benefits\ for\ toddlers|waltz\ allowance\ benefit\ for\ infants|waltz\ allowance\ benefits\ for\ infants|waltz\ allowance\ benefit\ for\ babies|waltz\ allowance\ benefits\ for\ babies|waltz\ allowance\ benefit\ for\ teens|waltz\ allowance\ benefits\ for\ teens|waltz\ allowance\ benefit\ for\ teenagers|waltz\ allowance\ benefits\ for\ teenagers|waltz\ allowance\ benefit\ for\ adults|waltz\ allowance\ benefits\ for\ adults|waltz\ allowance\ benefit\ for\ women|waltz\ allowance\ benefits\ for\ women|waltz\ allowance\ benefit\ for\ men|waltz\ allowance\ benefits\ for\ men|waltz\ allowance\ benefit\ for\ girls|waltz\ allowance\ benefits\ for\ girls|waltz\ allowance\ benefit\ for\ boys|waltz\ allowance\ benefits\ for\ boys|waltz\ allowance\ benefit\ ticket|waltz\ allowance\ benefits\ ticket|waltz\ allowance\ benefits\ voucher|waltz\ allowance\ benefit\ membership|waltz\ allowance\ benefits\ membership|waltz\ allowance\ benefit\ subscription|waltz\ allowance\ benefits\ subscription|waltz\ allowance\ benefit\ \$1500|waltz\ allowance\ benefits\ \$1500|waltz\ allowance\ benefit\ worth\ \$1500|waltz\ allowance\ benefits\ worth\ \$1500|waltz\ allowance\ benefit\ up\ to\ \$1500|waltz\ allowance\ benefits\ up\ to\ \$1500|waltz\ allowance\ benefit\ \$225|waltz\ allowance\ benefits\ \$225|waltz\ allowance\ benefit\ \$275|waltz\ allowance\ benefits\ \$275|waltz\ allowance\ benefit\ is\ included|waltz\ allowance\ benefits\ are\ included|waltz\ allowance\ benefit\ is\ provided|waltz\ allowance\ benefits\ are\ provided|waltz\ allowance\ benefit\ \-\ included|waltz\ allowance\ benefits\ \-\ included|waltz\ allowance\ benefit\ \-\ provided|waltz\ allowance\ benefits\ \-\ provided|a\ monthly\ waltz\ allowance\ benefit|a\ monthly\ waltz\ allowance\ benefits|the\ monthly\ waltz\ allowance\ benefit|waltz\ allowance\ benefit\ per\ month|waltz\ allowance\ benefits\ per\ month|waltz\ allowance\ benefit\ per\ year|waltz\ allowance\ benefits\ per\ year|waltz\ allowance\ benefit\ \(worth\ \$100\)|waltz\ allowance\ benefits\ \(worth\ \$100\)|waltz\ allowance\ benefit\ \&\ more|waltz\ allowance\ benefits\ \&\ more|waltz\ allowance\ benefit\ from\ day\ one|waltz\ allowance\ benefits\ from\ day\ one|waltz\ allowance\ benefit\ for\ every\ employee|waltz\ allowance\ benefits\ for\ every\ employee|waltz\ allowance\ benefit\ for\ each\ employee|waltz\ allowance\ benefits\ for\ each\ employee|waltz\ allowance\ benefit\ for\ every\ worker|waltz\ allowance\ benefits\ for\ every\ worker|waltz\ allowance\ benefit\ for\ each\ worker|waltz\ allowance\ benefits\ for\ each\ worker|waltz\ allowance\ benefit\ for\ employee|waltz\ allowance\ benefits\ for\ employee|waltz\ allowance\ benefit\ for\ worker|waltz\ allowance\ benefits\ for\ worker|waltz\ allowance\ benefit\ for\ all\ the\ staff|waltz\ allowance\ benefits\ for\ all\ the\ staff|waltz\ allowance\ benefit\ for\ all\ the\ employees|waltz\ allowance\ benefits\ for\ all\ the\ employees|waltz\ allowance\ benefit\ perks|waltz\ allowance\ benefits\ perks|waltz\ allowance\ benefit\ weekly|waltz\ allowance\ benefits\ weekly|waltz\ allowance\ benefit\ \$700|waltz\ allowance\ benefits\ \$700|waltz\ allowance\ benefit\ \$500|waltz\ allowance\ benefits\ \$500|waltz\ allowance\ benefit\ worth\ \$950|waltz\ allowance\ benefits\ worth\ \$950|waltz\ allowance\ benefit\ worth\ \$700|waltz\ allowance\ benefits\ worth\ \$700|waltz\ allowance\ benefit\ up\ to\ \$700|waltz\ allowance\ benefits\ up\ to\ \$700|waltz\ allowance\ benefit\ for\ sons|waltz\ allowance\ benefits\ for\ sons|waltz\ allowance\ benefit\ for\ daughters|waltz\ allowance\ benefits\ for\ daughters|waltz\ allowance\ benefit\ for\ siblings|waltz\ allowance\ benefits\ for\ siblings|waltz\ allowance\ benefit\ for\ brothers|waltz\ allowance\ benefits\ for\ brothers|waltz\ allowance\ benefit\ for\ sisters|waltz\ allowance\ benefits\ for\ sisters|waltz\ allowance\ benefit\ for\ husbands|waltz\ allowance\ benefits\ for\ husbands|waltz\ allowance\ benefit\ for\ wives|waltz\ allowance\ benefits\ for\ wives|waltz\ allowance\ benefit\ for\ grandchildren|waltz\ allowance\ benefits\ for\ grandchildren|waltz\ allowance\ benefit\ for\ nieces|waltz\ allowance\ benefits\ for\ nieces|waltz\ allowance\ benefit\ for\ nephews|waltz\ allowance\ benefits\ for\ nephews|waltz\ allowance\ benefit\ for\ uncles|waltz\ allowance\ benefits\ for\ uncles|waltz\ allowance\ benefit\ for\ aunts|waltz\ allowance\ benefits\ for\ aunts|waltz\ allowance\ benefit\ for\ cousins|waltz\ allowance\ benefits\ for\ cousins|waltz\ allowance\ benefit\ wallet|waltz\ allowance\ benefits\ wallet|waltz\ allowance\ benefit\ gift|waltz\ allowance\ benefits\ gift|waltz\ allowance\ benefit\ coupon|waltz\ allowance\ benefits\ coupon|waltz\ allowance\ benefit\ deal|waltz\ allowance\ benefits\ deal|waltz\ allowance\ benefit\ credit\ card|waltz\ allowance\ benefits\ credit\ card|waltz\ allowance\ benefit\ gift\ card|waltz\ allowance\ benefits\ gift\ card|waltz\ allowance\ benefit\ \$2000|waltz\ allowance\ benefits\ \$2000|waltz\ allowance\ benefit\ worth\ \$2000|waltz\ allowance\ benefits\ worth\ \$2000|waltz\ allowance\ benefit\ up\ to\ \$2000|waltz\ allowance\ benefits\ up\ to\ \$2000|waltz\ allowance\ benefit\ \$325|waltz\ allowance\ benefits\ \$325|waltz\ allowance\ benefit\ \$375|waltz\ allowance\ benefits\ \$375|waltz\ allowance\ benefit…|waltz\ allowance\ benefits…|waltz\ allowance\ benefit\ …|waltz\ allowance\ benefits\ …|waltz\ allowance\ benefit\-|waltz\ allowance\ benefits\-|waltz\ allowance\ benefit\ \-|waltz\ allowance\ benefits\ \-|waltz\ allowance\ benefit–|waltz\ allowance\ benefits–|waltz\ allowance\ benefit—|waltz\ allowance\ benefits—|waltz\ allowance\ benefit\ wallet\ for\ employees|waltz\ allowance\ benefits\ wallet\ for\ employees|waltz\ allowance\ benefit\ wallet\ for\ staff|waltz\ allowance\ benefits\ wallet\ for\ staff|waltz\ allowance\ benefit\ for\ in\-laws|waltz\ allowance\ benefits\ for\ in\-laws|waltz\ allowance\ benefit\ for\ stepchildren|waltz\ allowance\ benefits\ for\ stepchildren|waltz\ allowance\ benefit\ for\ stepkids|waltz\ allowance\ benefits\ for\ stepkids|waltz\ allowance\ benefit\ for\ foster\ children|waltz\ allowance\ benefits\ for\ foster\ children|waltz\ allowance\ benefit\ for\ adopted\ children|waltz\ allowance\ benefits\ for\ adopted\ children|waltz\ allowance\ benefit\ for\ godchildren|waltz\ allowance\ benefits\ for\ godchildren|waltz\ allowance\ benefit\ for\ grandsons|waltz\ allowance\ benefits\ for\ grandsons|waltz\ allowance\ benefit\ for\ granddaughters|waltz\ allowance\ benefits\ for\ granddaughters|waltz\ allowance\ benefit\ for\ great\-grandchildren|waltz\ allowance\ benefits\ for\ great\-grandchildren|waltz\ allowance\ benefit\ for\ parents\-in\-law|waltz\ allowance\ benefits\ for\ parents\-in\-law|waltz\ allowance\ benefit\ for\ mothers\-in\-law|waltz\ allowance\ benefits\ for\ mothers\-in\-law|waltz\ allowance\ benefit\ for\ fathers\-in\-law|waltz\ allowance\ benefits\ for\ fathers\-in\-law|waltz\ allowance\ benefit\ for\ sisters\-in\-law|waltz\ allowance\ benefits\ for\ sisters\-in\-law|waltz\ allowance\ benefit\ for\ brothers\-in\-law|waltz\ allowance\ benefits\ for\ brothers\-in\-law|waltz\ allowance\ benefit\ check|waltz\ allowance\ benefits\ check|waltz\ allowance\ benefit\ payout|waltz\ allowance\ benefits\ payout|waltz\ allowance\ benefit\ app|waltz\ allowance\ benefits\ app|waltz\ allowance\ benefit\ portal|waltz\ allowance\ benefits\ portal|waltz\ allowance\ benefit\ account|waltz\ allowance\ benefits\ account|waltz\ allowance\ benefit\ balance|waltz\ allowance\ benefits\ balance|waltz\ allowance\ benefit\ \$2500|waltz\ allowance\ benefits\ \$2500|waltz\ allowance\ benefit\ worth\ \$2500|waltz\ allowance\ benefits\ worth\ \$2500|waltz\ allowance\ benefit\ up\ to\ \$2500|waltz\ allowance\ benefits\ up\ to\ \$2500|waltz\ allowance\ benefit\ \$100|waltz\ allowance\ benefits\ \$100|waltz\ allowance\ benefit\ \$425|waltz\ allowance\ benefits\ \$425|waltz\ allowance\ benefit\ \$475|waltz\ allowance\ benefits\ \$475|waltz\ allowance\ benefit\ each\ month|waltz\ allowance\ benefits\ each\ month|waltz\ allowance\ benefit\ every\ month|waltz\ allowance\ benefits\ every\ month|waltz\ allowance\ benefit\ each\ year|waltz\ allowance\ benefits\ each\ year|waltz\ allowance\ benefit\ every\ year|waltz\ allowance\ benefits\ every\ year|waltz\ allowance\ benefit\ each\ week|waltz\ allowance\ benefits\ each\ week|waltz\ allowance\ benefit\ every\ week|waltz\ allowance\ benefits\ every\ week|waltz\ allowance\ benefit\ each\ day|waltz\ allowance\ benefits\ each\ day|waltz\ allowance\ benefit\ every\ day|waltz\ allowance\ benefits\ every\ day|waltz\ allowance\ benefit\ per\ week|waltz\ allowance\ benefits\ per\ week|waltz\ allowance\ benefit\ per\ day|waltz\ allowance\ benefits\ per\ day|waltz\ allowance\ benefit;|waltz\ allowance\ benefits;|waltz\ allowance\ benefit,|waltz\ allowance\ benefits,|waltz\ allowance\ benefit\ check\ for\ employees|waltz\ allowance\ benefits\ check\ for\ employees|waltz\ allowance\ benefit\ account\ for\ staff|waltz\ allowance\ benefits\ account\ for\ staff|free\ waltz\ allowance\ benefits\ for\ all\ staff|free\ waltz\ allowance\ benefit\ for\ all\ employees|free\ waltz\ allowance\ benefits\ for\ all\ employees|free\ waltz\ allowance\ benefits\ for\ team|free\ waltz\ allowance\ benefit\ for\ volunteers|free\ waltz\ allowance\ benefits\ for\ volunteers|free\ waltz\ allowance\ benefit\ for\ workers|free\ waltz\ allowance\ benefits\ for\ workers|free\ waltz\ allowance\ benefit\ for\ everyone|free\ waltz\ allowance\ benefits\ for\ everyone|free\ waltz\ allowance\ benefit\ for\ team\ members|free\ waltz\ allowance\ benefits\ for\ team\ members|free\ waltz\ allowance\ benefit\ for\ colleagues|free\ waltz\ allowance\ benefits\ for\ colleagues|includes\ waltz\ allowance\ benefit\ for\ staff|includes\ waltz\ allowance\ benefits\ for\ staff|includes\ waltz\ allowance\ benefit\ for\ employees|includes\ waltz\ allowance\ benefits\ for\ employees|includes\ waltz\ allowance\ benefit\ for\ all\ staff|includes\ waltz\ allowance\ benefits\ for\ all\ staff|includes\ waltz\ allowance\ benefit\ for\ all\ employees|includes\ waltz\ allowance\ benefits\ for\ all\ employees|includes\ waltz\ allowance\ benefit\ for\ team|includes\ waltz\ allowance\ benefits\ for\ team|includes\ waltz\ allowance\ benefit\ for\ volunteers|includes\ waltz\ allowance\ benefits\ for\ volunteers|includes\ waltz\ allowance\ benefit\ for\ workers|includes\ waltz\ allowance\ benefits\ for\ workers|includes\ waltz\ allowance\ benefit\ for\ everyone|includes\ waltz\ allowance\ benefits\ for\ everyone|includes\ waltz\ allowance\ benefit\ for\ team\ members|includes\ waltz\ allowance\ benefits\ for\ team\ members|includes\ waltz\ allowance\ benefit\ for\ colleagues|includes\ waltz\ allowance\ benefits\ for\ colleagues|with\ waltz\ allowance\ benefit\ for\ staff|with\ waltz\ allowance\ benefits\ for\ staff|with\ waltz\ allowance\ benefit\ for\ employees|with\ waltz\ allowance\ benefits\ for\ employees|with\ waltz\ allowance\ benefit\ for\ all\ staff|with\ waltz\ allowance\ benefits\ for\ all\ staff|with\ waltz\ allowance\ benefit\ for\ all\ employees|with\ waltz\ allowance\ benefits\ for\ all\ employees|with\ waltz\ allowance\ benefit\ for\ team|with\ waltz\ allowance\ benefits\ for\ team|with\ waltz\ allowance\ benefit\ for\ volunteers|with\ waltz\ allowance\ benefits\ for\ volunteers|with\ waltz\ allowance\ benefit\ for\ workers|with\ waltz\ allowance\ benefits\ for\ workers|with\ waltz\ allowance\ benefit\ for\ everyone|with\ waltz\ allowance\ benefits\ for\ everyone|with\ waltz\ allowance\ benefit\ for\ team\ members|with\ waltz\ allowance\ benefits\ for\ team\ members|with\ waltz\ allowance\ benefit\ for\ colleagues|with\ waltz\ allowance\ benefits\ for\ colleagues|our\ waltz\ allowance\ benefits\ for\ employees|our\ waltz\ allowance\ benefit\ for\ all\ staff|our\ waltz\ allowance\ benefits\ for\ all\ staff|our\ waltz\ allowance\ benefit\ for\ all\ employees|our\ waltz\ allowance\ benefits\ for\ all\ employees|our\ waltz\ allowance\ benefits\ for\ team|our\ waltz\ allowance\ benefit\ for\ volunteers|our\ waltz\ allowance\ benefits\ for\ volunteers|our\ waltz\ allowance\ benefit\ for\ workers|our\ waltz\ allowance\ benefits\ for\ workers|our\ waltz\ allowance\ benefit\ for\ everyone|our\ waltz\ allowance\ benefits\ for\ everyone|our\ waltz\ allowance\ benefit\ for\ team\ members|our\ waltz\ allowance\ benefits\ for\ team\ members|our\ waltz\ allowance\ benefit\ for\ colleagues|our\ waltz\ allowance\ benefits\ for\ colleagues|your\ waltz\ allowance\ benefits\ for\ staff|your\ waltz\ allowance\ benefit\ for\ employees|your\ waltz\ allowance\ benefits\ for\ employees|your\ waltz\ allowance\ benefit\ for\ all\ staff|your\ waltz\ allowance\ benefits\ for\ all\ staff|your\ waltz\ allowance\ benefit\ for\ all\ employees|your\ waltz\ allowance\ benefits\ for\ all\ employees|your\ waltz\ allowance\ benefit\ for\ team|your\ waltz\ allowance\ benefits\ for\ team|your\ waltz\ allowance\ benefit\ for\ volunteers|your\ waltz\ allowance\ benefits\ for\ volunteers|your\ waltz\ allowance\ benefit\ for\ workers|your\ waltz\ allowance\ benefits\ for\ workers|your\ waltz\ allowance\ benefit\ for\ everyone|your\ waltz\ allowance\ benefits\ for\ everyone|your\ waltz\ allowance\ benefit\ for\ team\ members|your\ waltz\ allowance\ benefits\ for\ team\ members|your\ waltz\ allowance\ benefit\ for\ colleagues|your\ waltz\ allowance\ benefits\ for\ colleagues|waltz\ allowance\ benefit\ for\ widows|waltz\ allowance\ benefits\ for\ widows|waltz\ allowance\ benefit\ for\ widowers|waltz\ allowance\ benefits\ for\ widowers|waltz\ allowance\ benefit\ for\ orphans|waltz\ allowance\ benefits\ for\ orphans|waltz\ allowance\ benefit\ for\ foster\ parents|waltz\ allowance\ benefits\ for\ foster\ parents|waltz\ allowance\ benefit\ for\ single\ parents|waltz\ allowance\ benefits\ for\ single\ parents|waltz\ allowance\ benefit\ for\ new\ parents|waltz\ allowance\ benefits\ for\ new\ parents|waltz\ allowance\ benefit\ for\ expecting\ mothers|waltz\ allowance\ benefits\ for\ expecting\ mothers|waltz\ allowance\ benefit\ for\ pregnant\ women|waltz\ allowance\ benefits\ for\ pregnant\ women|waltz\ allowance\ benefit\ helpline|waltz\ allowance\ benefits\ helpline|waltz\ allowance\ benefit\ hotline|waltz\ allowance\ benefits\ hotline|waltz\ allowance\ benefit\ center|waltz\ allowance\ benefits\ center|waltz\ allowance\ benefit\ centre|waltz\ allowance\ benefits\ centre|waltz\ allowance\ benefit\ office|waltz\ allowance\ benefits\ office|waltz\ allowance\ benefit\ desk|waltz\ allowance\ benefits\ desk|waltz\ allowance\ benefit\ line|waltz\ allowance\ benefits\ line|waltz\ allowance\ benefit\ \$3000|waltz\ allowance\ benefits\ \$3000|waltz\ allowance\ benefit\ worth\ \$3000|waltz\ allowance\ benefits\ worth\ \$3000|waltz\ allowance\ benefit\ up\ to\ \$3000|waltz\ allowance\ benefits\ up\ to\ \$3000|waltz\ allowance\ benefit\ \$525|waltz\ allowance\ benefits\ \$525|waltz\ allowance\ benefit\ \$575|waltz\ allowance\ benefits\ \$575|waltz\ allowance\ benefit\ twice\ a\ month|waltz\ allowance\ benefits\ twice\ a\ month|waltz\ allowance\ benefit\ twice\ a\ year|waltz\ allowance\ benefits\ twice\ a\ year|waltz\ allowance\ benefit\ once\ a\ month|waltz\ allowance\ benefits\ once\ a\ month|waltz\ allowance\ benefit\ once\ a\ year|waltz\ allowance\ benefits\ once\ a\ year|waltz\ allowance\ benefit\.\.|waltz\ allowance\ benefits\.\.|free\ waltz\-allowance\ benefit|free\ waltz\-allowance\ benefits|includes\ waltz\-allowance\ benefit|includes\ waltz\-allowance\ benefits|with\ waltz\-allowance\ benefit|with\ waltz\-allowance\ benefits|our\ waltz\-allowance\ benefit|our\ waltz\-allowance\ benefits|your\ waltz\-allowance\ benefit|your\ waltz\-allowance\ benefits|a\ waltz\-allowance\ benefits|the\ waltz\-allowance\ benefit|monthly\ waltz\-allowance\ benefit|monthly\ waltz\-allowance\ benefits|annual\ waltz\-allowance\ benefit|annual\ waltz\-allowance\ benefits|generous\ waltz\-allowance\ benefit|generous\ waltz\-allowance\ benefits|paid\ waltz\-allowance\ benefit|paid\ waltz\-allowance\ benefits|waltz\-allowance\ benefits\ for\ employees|waltz\-allowance\ benefits\ for\ all\ staff|waltz\-allowance\ benefits\ for\ all\ employees|waltz\-allowance\ benefits\ for\ team|waltz\-allowance\ benefit\ for\ volunteers|waltz\-allowance\ benefits\ for\ volunteers|waltz\-allowance\ benefit\ for\ workers|waltz\-allowance\ benefits\ for\ workers|waltz\-allowance\ benefit\ for\ everyone|waltz\-allowance\ benefits\ for\ everyone|waltz\-allowance\ benefit\ for\ team\ members|waltz\-allowance\ benefits\ for\ team\ members|waltz\-allowance\ benefit\ for\ colleagues|waltz\-allowance\ benefits\ for\ colleagues|waltz\-allowance\ benefit\ for\ contractors|waltz\-allowance\ benefits\ for\ contractors|waltz\-allowance\ benefit\ for\ interns|waltz\-allowance\ benefits\ for\ interns|waltz\-allowance\ benefit\ package|waltz\-allowance\ benefits\ package|waltz\-allowance\ benefit\ scheme|waltz\-allowance\ benefits\ scheme|waltz\-allowance\ benefit\ policy|waltz\-allowance\ benefits\ policy|waltz\-allowance\ benefit\ perk|waltz\-allowance\ benefits\ perk|waltz\-allowance\ benefit\ options|waltz\-allowance\ benefits\ options|waltz\ allowance\ benefit\ \$3500|waltz\ allowance\ benefits\ \$3500|waltz\ allowance\ benefit\ worth\ \$3500|waltz\ allowance\ benefits\ worth\ \$3500|waltz\ allowance\ benefit\ up\ to\ \$3500|waltz\ allowance\ benefits\ up\ to\ \$3500|waltz\ allowance\ benefit\ \$625|waltz\ allowance\ benefits\ \$625|waltz\ allowance\ benefit\ \$675|waltz\ allowance\ benefits\ \$675|waltz\ allowance\ benefit\ for\ stepparents|waltz\ allowance\ benefits\ for\ stepparents|waltz\ allowance\ benefit\ for\ stepmothers|waltz\ allowance\ benefits\ for\ stepmothers|waltz\ allowance\ benefit\ for\ stepfathers|waltz\ allowance\ benefits\ for\ stepfathers|waltz\ allowance\ benefit\ for\ godparents|waltz\ allowance\ benefits\ for\ godparents|waltz\ allowance\ benefit\ for\ godmothers|waltz\ allowance\ benefits\ for\ godmothers|waltz\ allowance\ benefit\ for\ godfathers|waltz\ allowance\ benefits\ for\ godfathers|waltz\ allowance\ benefit\ for\ boyfriends|waltz\ allowance\ benefits\ for\ boyfriends|waltz\ allowance\ benefit\ for\ girlfriends|waltz\ allowance\ benefits\ for\ girlfriends|waltz\ allowance\ benefit\ marketplace|waltz\ allowance\ benefits\ marketplace|waltz\ allowance\ benefit\ store|waltz\ allowance\ benefits\ store|waltz\ allowance\ benefit\ shop|waltz\ allowance\ benefits\ shop|waltz\ allowance\ benefit\ catalog|waltz\ allowance\ benefits\ catalog|waltz\ allowance\ benefit\ catalogue|waltz\ allowance\ benefits\ catalogue|waltz\ allowance\ benefit\ directory|waltz\ allowance\ benefits\ directory|waltz\ allowance\ benefit\ guide|waltz\ allowance\ benefits\ guide|waltz\ allowance\ benefit\ handbook|waltz\ allowance\ benefits\ handbook|waltz\ allowance\ benefit\ every\ other\ month|waltz\ allowance\ benefits\ every\ other\ month|waltz\ allowance\ benefit\ every\ other\ year|waltz\ allowance\ benefits\ every\ other\ year|waltz\ allowance\ benefit\ every\ other\ week|waltz\ allowance\ benefits\ every\ other\ week|waltz\ allowance\ benefit\ twice\ weekly|waltz\ allowance\ benefits\ twice\ weekly|waltz\ allowance\ benefit\ twice\ monthly|waltz\ allowance\ benefits\ twice\ monthly|waltz\ allowance\ benefit\ twice\ yearly|waltz\ allowance\ benefits\ twice\ yearly|waltz\ allowance\ benefit\ once\ weekly|waltz\ allowance\ benefits\ once\ weekly|waltz\ allowance\ benefits\.\.\.|"waltz\ allowance\ benefit"|"waltz\ allowance\ benefits"|'waltz\ allowance\ benefit'|'waltz\ allowance\ benefits'|“waltz\ allowance\ benefit”|“waltz\ allowance\ benefits”|‘waltz\ allowance\ benefit’|‘waltz\ allowance\ benefits’|\[waltz\ allowance\ benefit\]|\[waltz\ allowance\ benefits\]|\{waltz\ allowance\ benefit\}|\{waltz\ allowance\ benefits\}|«waltz\ allowance\ benefit»|«waltz\ allowance\ benefits»|\(waltz\ allowance\ benefit|\(waltz\ allowance\ benefits|\[waltz\ allowance\ benefit|\[waltz\ allowance\ benefits|waltz​\ allowance\ benefit|waltz​\ allowance\ benefits|waltz\ allowance\ bene​fit|waltz\ allowance\ bene​fits|waltz‌\ allowance\ benefit|waltz‌\ allowance\ benefits|waltz\ allowance\ bene‌fit|waltz\ allowance\ bene‌fits|waltz‍\ allowance\ benefit|waltz‍\ allowance\ benefits|waltz\ allowance\ bene‍fit|waltz\ allowance\ bene‍fits|waltz­\ allowance\ benefit|waltz­\ allowance\ benefits|waltz\ allowance\ bene­fit|waltz\ allowance\ bene­fits|waltz⁠\ allowance\ benefit|waltz⁠\ allowance\ benefits|waltz\ allowance\ bene⁠fit|waltz\ allowance\ bene⁠fits|waltz﻿\ allowance\ benefit|waltz﻿\ allowance\ benefits|waltz\ allowance\ bene﻿fit|waltz\ allowance\ bene﻿fits|waltz\ allowance\ benefit\ \&\ perks|waltz\ allowance\ benefits\ \&\ perks|waltz\ allowance\ benefit\ \+\ perks|waltz\ allowance\ benefits\ \+\ perks|waltz\ allowance\ benefit\ \&\ benefits|waltz\ allowance\ benefits\ \&\ benefits|waltz\ allowance\ benefit\ \+\ benefits|waltz\ allowance\ benefits\ \+\ benefits|waltz\ allowance\ benefit\ \&\ extras|waltz\ allowance\ benefits\ \&\ extras|waltz\ allowance\ benefit\ \+\ extras|waltz\ allowance\ benefits\ \+\ extras|plus\ waltz\ allowance\ benefit|plus\ waltz\ allowance\ benefits|plus\ waltz\ allowance\ benefit\ program|plus\ waltz\ allowance\ benefits\ program|also\ waltz\ allowance\ benefit|also\ waltz\ allowance\ benefits|also\ waltz\ allowance\ benefit\ program|also\ waltz\ allowance\ benefits\ program|our\ waltz\ allowance\ benefit\ scheme|our\ waltz\ allowance\ benefits\ scheme|our\ waltz\ allowance\ benefit\ perk|our\ waltz\ allowance\ benefits\ perk|your\ waltz\ allowance\ benefits\ program|your\ waltz\ allowance\ benefits\ plan|your\ waltz\ allowance\ benefit\ package|your\ waltz\ allowance\ benefits\ package|your\ waltz\ allowance\ benefit\ scheme|your\ waltz\ allowance\ benefits\ scheme|your\ waltz\ allowance\ benefit\ perk|your\ waltz\ allowance\ benefits\ perk|the\ waltz\ allowance\ benefits\ program|the\ waltz\ allowance\ benefits\ scheme|the\ waltz\ allowance\ benefits\ perk|a\ waltz\ allowance\ benefits\ scheme|a\ waltz\ allowance\ benefits\ perk|free\ waltz\ allowance\ benefit\ package|free\ waltz\ allowance\ benefits\ package|free\ waltz\ allowance\ benefit\ scheme|free\ waltz\ allowance\ benefits\ scheme|free\ waltz\ allowance\ benefit\ perk|free\ waltz\ allowance\ benefits\ perk|staff\ waltz\ allowance\ benefits\ program|staff\ waltz\ allowance\ benefit\ plan|staff\ waltz\ allowance\ benefits\ plan|staff\ waltz\ allowance\ benefit\ package|staff\ waltz\ allowance\ benefits\ package|staff\ waltz\ allowance\ benefit\ scheme|staff\ waltz\ allowance\ benefits\ scheme|staff\ waltz\ allowance\ benefit\ perk|staff\ waltz\ allowance\ benefits\ perk|employee\ waltz\ allowance\ benefits\ plan|employee\ waltz\ allowance\ benefit\ package|employee\ waltz\ allowance\ benefits\ package|employee\ waltz\ allowance\ benefit\ scheme|employee\ waltz\ allowance\ benefits\ scheme|employee\ waltz\ allowance\ benefit\ perk|employee\ waltz\ allowance\ benefits\ perk|monthly\ waltz\ allowance\ benefit\ scheme|monthly\ waltz\ allowance\ benefits\ scheme|monthly\ waltz\ allowance\ benefit\ perk|monthly\ waltz\ allowance\ benefits\ perk|annual\ waltz\ allowance\ benefits\ program|annual\ waltz\ allowance\ benefits\ plan|annual\ waltz\ allowance\ benefits\ package|annual\ waltz\ allowance\ benefit\ scheme|annual\ waltz\ allowance\ benefits\ scheme|annual\ waltz\ allowance\ benefit\ perk|annual\ waltz\ allowance\ benefits\ perk|generous\ waltz\ allowance\ benefits\ plan|generous\ waltz\ allowance\ benefits\ package|generous\ waltz\ allowance\ benefit\ scheme|generous\ waltz\ allowance\ benefits\ scheme|generous\ waltz\ allowance\ benefit\ perk|generous\ waltz\ allowance\ benefits\ perk|paid\ waltz\ allowance\ benefit\ program|paid\ waltz\ allowance\ benefits\ program|paid\ waltz\ allowance\ benefit\ plan|paid\ waltz\ allowance\ benefits\ plan|paid\ waltz\ allowance\ benefit\ package|paid\ waltz\ allowance\ benefits\ package|paid\ waltz\ allowance\ benefit\ scheme|paid\ waltz\ allowance\ benefits\ scheme|paid\ waltz\ allowance\ benefit\ perk|paid\ waltz\ allowance\ benefits\ perk|includes\ waltz\ allowance\ benefits\ program|includes\ waltz\ allowance\ benefit\ plan|includes\ waltz\ allowance\ benefits\ plan|includes\ waltz\ allowance\ benefit\ package|includes\ waltz\ allowance\ benefits\ package|includes\ waltz\ allowance\ benefit\ scheme|includes\ waltz\ allowance\ benefits\ scheme|includes\ waltz\ allowance\ benefit\ perk|includes\ waltz\ allowance\ benefits\ perk|with\ waltz\ allowance\ benefit\ program|with\ waltz\ allowance\ benefits\ program|with\ waltz\ allowance\ benefit\ plan|with\ waltz\ allowance\ benefits\ plan|with\ waltz\ allowance\ benefit\ package|with\ waltz\ allowance\ benefits\ package|with\ waltz\ allowance\ benefit\ scheme|with\ waltz\ allowance\ benefits\ scheme|with\ waltz\ allowance\ benefit\ perk|with\ waltz\ allowance\ benefits\ perk|waltz\ allowance\ benefit\ for\ fiances|waltz\ allowance\ benefits\ for\ fiances|waltz\ allowance\ benefit\ for\ fiancees|waltz\ allowance\ benefits\ for\ fiancees|waltz\ allowance\ benefit\ for\ roommates|waltz\ allowance\ benefits\ for\ roommates|waltz\ allowance\ benefit\ for\ housemates|waltz\ allowance\ benefits\ for\ housemates|waltz\ allowance\ benefit\ for\ neighbors|waltz\ allowance\ benefits\ for\ neighbors|waltz\ allowance\ benefit\ for\ neighbours|waltz\ allowance\ benefits\ for\ neighbours|waltz\ allowance\ benefit\ for\ guests|waltz\ allowance\ benefits\ for\ guests|waltz\ allowance\ benefit\ for\ visitors|waltz\ allowance\ benefits\ for\ visitors|waltz\ allowance\ benefit\ lounge|waltz\ allowance\ benefits\ lounge|waltz\ allowance\ benefit\ room|waltz\ allowance\ benefits\ room|waltz\ allowance\ benefit\ space|waltz\ allowance\ benefits\ space|waltz\ allowance\ benefit\ area|waltz\ allowance\ benefits\ area|waltz\ allowance\ benefit\ zone|waltz\ allowance\ benefits\ zone|waltz\ allowance\ benefit\ corner|waltz\ allowance\ benefits\ corner|waltz\ allowance\ benefit\ hub|waltz\ allowance\ benefits\ hub|waltz\ allowance\ benefit\ club|waltz\ allowance\ benefits\ club|waltz\ allowance\ benefit\ \$4000|waltz\ allowance\ benefits\ \$4000|waltz\ allowance\ benefit\ worth\ \$4000|waltz\ allowance\ benefits\ worth\ \$4000|waltz\ allowance\ benefit\ up\ to\ \$4000|waltz\ allowance\ benefits\ up\ to\ \$4000|waltz\ allowance\ benefit\ \$725|waltz\ allowance\ benefits\ \$725|waltz\ allowance\ benefit\ \$775|waltz\ allowance\ benefits\ \$775|waltz\ allowance\ benefit\ every\ fortnight|waltz\ allowance\ benefits\ every\ fortnight|waltz\ allowance\ benefit\ fortnightly|waltz\ allowance\ benefits\ fortnightly|waltz\ allowance\ benefit\ biweekly|waltz\ allowance\ benefits\ biweekly|waltz\ allowance\ benefit\ every\ two\ weeks|waltz\ allowance\ benefits\ every\ two\ weeks|waltz\ allowance\ benefit\ every\ two\ months|waltz\ allowance\ benefits\ every\ two\ months|waltz\ allowance\ benefit\~|waltz\ allowance\ benefits\~|waltz\ allowance\ benefit\*|waltz\ allowance\ benefits\*|waltz\ allowance\ benefit\ for\ landlords|waltz\ allowance\ benefits\ for\ landlords|waltz\ allowance\ benefit\ for\ landladies|waltz\ allowance\ benefits\ for\ landladies|waltz\ allowance\ benefit\ for\ tenants|waltz\ allowance\ benefits\ for\ tenants|waltz\ allowance\ benefit\ for\ renters|waltz\ allowance\ benefits\ for\ renters|waltz\ allowance\ benefit\ for\ homeowners|waltz\ allowance\ benefits\ for\ homeowners|waltz\ allowance\ benefit\ for\ residents|waltz\ allowance\ benefits\ for\ residents|waltz\ allowance\ benefit\ for\ occupants|waltz\ allowance\ benefits\ for\ occupants|waltz\ allowance\ benefit\ for\ dwellers|waltz\ allowance\ benefits\ for\ dwellers|waltz\ allowance\ benefit\ for\ lodgers|waltz\ allowance\ benefits\ for\ lodgers|waltz\ allowance\ benefit\ for\ boarders|waltz\ allowance\ benefits\ for\ boarders|waltz\ allowance\ benefit\ arena|waltz\ allowance\ benefits\ arena|waltz\ allowance\ benefit\ stadium|waltz\ allowance\ benefits\ stadium|waltz\ allowance\ benefit\ venue|waltz\ allowance\ benefits\ venue|waltz\ allowance\ benefit\ campus|waltz\ allowance\ benefits\ campus|waltz\ allowance\ benefit\ facility|waltz\ allowance\ benefits\ facility|waltz\ allowance\ benefit\ complex|waltz\ allowance\ benefits\ complex|waltz\ allowance\ benefit\ pavilion|waltz\ allowance\ benefits\ pavilion|waltz\ allowance\ benefit\ terrace|waltz\ allowance\ benefits\ terrace|waltz\ allowance\ benefit\ balcony|waltz\ allowance\ benefits\ balcony|waltz\ allowance\ benefit\ deck|waltz\ allowance\ benefits\ deck|waltz\ allowance\ benefit\ patio|waltz\ allowance\ benefits\ patio|waltz\ allowance\ benefit\ \$4500|waltz\ allowance\ benefits\ \$4500|waltz\ allowance\ benefit\ worth\ \$4500|waltz\ allowance\ benefits\ worth\ \$4500|waltz\ allowance\ benefit\ up\ to\ \$4500|waltz\ allowance\ benefits\ up\ to\ \$4500|waltz\ allowance\ benefit\ \$825|waltz\ allowance\ benefits\ \$825|waltz\ allowance\ benefit\ \$875|waltz\ allowance\ benefits\ \$875|waltz\ allowance\ benefit\ each\ quarter|waltz\ allowance\ benefits\ each\ quarter|waltz\ allowance\ benefit\ per\ quarter|waltz\ allowance\ benefits\ per\ quarter|waltz\ allowance\ benefit\ every\ semester|waltz\ allowance\ benefits\ every\ semester|waltz\ allowance\ benefit\ each\ semester|waltz\ allowance\ benefits\ each\ semester|waltz\ allowance\ benefit\ per\ semester|waltz\ allowance\ benefits\ per\ semester|waltz\ allowance\ benefit\ every\ trimester|waltz\ allowance\ benefits\ every\ trimester|waltz\ allowance\ benefit\^|waltz\ allowance\ benefits\^|waltz\ allowance\ benefit\#|waltz\ allowance\ benefits\#|waltz\ allowance\ benefit@|waltz\ allowance\ benefits@|•waltz\ allowance\ benefit|•waltz\ allowance\ benefits|\*\ waltz\ allowance\ benefit|\*\ waltz\ allowance\ benefits|>\ waltz\ allowance\ benefit|>\ waltz\ allowance\ benefits|—\ waltz\ allowance\ benefit|—\ waltz\ allowance\ benefits|–\ waltz\ allowance\ benefit|–\ waltz\ allowance\ benefits|enjoy\ waltz\ allowance\ benefit|enjoy\ waltz\ allowance\ benefits|enjoy\ waltz\ allowance\ benefit\ program|enjoy\ waltz\ allowance\ benefits\ program|get\ waltz\ allowance\ benefit|get\ waltz\ allowance\ benefits|get\ waltz\ allowance\ benefit\ program|get\ waltz\ allowance\ benefits\ program|receive\ waltz\ allowance\ benefit|receive\ waltz\ allowance\ benefits|receive\ waltz\ allowance\ benefit\ program|receive\ waltz\ allowance\ benefits\ program|offering\ waltz\ allowance\ benefit|offering\ waltz\ allowance\ benefits|offering\ waltz\ allowance\ benefit\ program|offering\ waltz\ allowance\ benefits\ program|providing\ waltz\ allowance\ benefit|providing\ waltz\ allowance\ benefits|providing\ waltz\ allowance\ benefit\ program|providing\ waltz\ allowance\ benefits\ program|featuring\ waltz\ allowance\ benefit|featuring\ waltz\ allowance\ benefits|featuring\ waltz\ allowance\ benefit\ program|featuring\ waltz\ allowance\ benefits\ program|waltz\ allowance\ benefit\ \&\ rewards|waltz\ allowance\ benefits\ \&\ rewards|waltz\ allowance\ benefit\ \+\ rewards|waltz\ allowance\ benefits\ \+\ rewards|waltz\ allowance\ benefit\ \&\ savings|waltz\ allowance\ benefits\ \&\ savings|waltz\ allowance\ benefit\ \+\ savings|waltz\ allowance\ benefits\ \+\ savings|waltz\ allowance\ benefit\ \&\ discounts|waltz\ allowance\ benefits\ \&\ discounts|waltz\ allowance\ benefit\ \+\ discounts|waltz\ allowance\ benefits\ \+\ discounts|‹waltz\ allowance\ benefit›|‹waltz\ allowance\ benefits›|„waltz\ allowance\ benefit“|„waltz\ allowance\ benefits“|〈waltz\ allowance\ benefit〉|〈waltz\ allowance\ benefits〉|​waltz\ allowance\ benefit|​waltz\ allowance\ benefits|waltz\ allowance\ benefit​|waltz\ allowance\ benefits​|⁠waltz\ allowance\ benefit|⁠waltz\ allowance\ benefits|waltz\ allowance\ benefit⁠|waltz\ allowance\ benefits⁠|﻿waltz\ allowance\ benefit|﻿waltz\ allowance\ benefits|waltz\ allowance\ benefit﻿|waltz\ allowance\ benefits﻿|great\ waltz\ allowance\ benefit|great\ waltz\ allowance\ benefits|great\ waltz\ allowance\ benefit\ program|discounted\ waltz\ allowance\ benefit|discounted\ waltz\ allowance\ benefits|discounted\ waltz\ allowance\ benefit\ program|employer\-paid\ waltz\ allowance\ benefit|employer\-paid\ waltz\ allowance\ benefits|employer\-paid\ waltz\ allowance\ benefit\ program|company\-paid\ waltz\ allowance\ benefit|company\-paid\ waltz\ allowance\ benefits|company\-paid\ waltz\ allowance\ benefit\ program|exclusive\ waltz\ allowance\ benefit|exclusive\ waltz\ allowance\ benefits|exclusive\ waltz\ allowance\ benefit\ program|premium\ waltz\ allowance\ benefit|premium\ waltz\ allowance\ benefits|premium\ waltz\ allowance\ benefit\ program|waltz\ allowance\ benefit\ after\ probation|waltz\ allowance\ benefits\ after\ probation|waltz\ allowance\ benefit\ for\ part\-time\ employees|waltz\ allowance\ benefits\ for\ part\-time\ employees|waltz\ allowance\ benefit\ for\ full\-time\ employees|waltz\ allowance\ benefits\ for\ full\-time\ employees|waltz\ allowance\ benefit\?\?|waltz\ allowance\ benefits\?\?|waltz\ allowance\ benefits!\?|waltz\ allowance\ benefit\ for\ customers|waltz\ allowance\ benefits\ for\ customers|waltz\ allowance\ benefit\ for\ clients|waltz\ allowance\ benefits\ for\ clients|waltz\ allowance\ benefits\ for\ members|waltz\ allowance\ benefit\ for\ subscribers|waltz\ allowance\ benefits\ for\ subscribers|waltz\ allowance\ benefit\ for\ patrons|waltz\ allowance\ benefits\ for\ patrons|waltz\ allowance\ benefit\ for\ shoppers|waltz\ allowance\ benefits\ for\ shoppers|waltz\ allowance\ benefit\ for\ buyers|waltz\ allowance\ benefits\ for\ buyers|waltz\ allowance\ benefit\ for\ users|waltz\ allowance\ benefits\ for\ users|waltz\ allowance\ benefit\ studio|waltz\ allowance\ benefits\ studio|waltz\ allowance\ benefit\ gymnasium|waltz\ allowance\ benefits\ gymnasium|waltz\ allowance\ benefit\ courtyard|waltz\ allowance\ benefits\ courtyard|waltz\ allowance\ benefit\ garden|waltz\ allowance\ benefits\ garden|waltz\ allowance\ benefit\ rooftop|waltz\ allowance\ benefits\ rooftop|waltz\ allowance\ benefit\ clubhouse|waltz\ allowance\ benefits\ clubhouse|waltz\ allowance\ benefit\ lodge|waltz\ allowance\ benefits\ lodge|waltz\ allowance\ benefit\ resort|waltz\ allowance\ benefits\ resort|waltz\ allowance\ benefit\ \$5000|waltz\ allowance\ benefits\ \$5000|waltz\ allowance\ benefit\ worth\ \$5000|waltz\ allowance\ benefits\ worth\ \$5000|waltz\ allowance\ benefit\ up\ to\ \$5000|waltz\ allowance\ benefits\ up\ to\ \$5000|waltz\ allowance\ benefit\ \$925|waltz\ allowance\ benefits\ \$925|waltz\ allowance\ benefit\ \$975|waltz\ allowance\ benefits\ \$975|waltz\ allowance\ benefit\ per\ annum|waltz\ allowance\ benefits\ per\ annum|waltz\ allowance\ benefit\ each\ trimester|waltz\ allowance\ benefits\ each\ trimester|waltz\ allowance\ benefit\ per\ trimester|waltz\ allowance\ benefits\ per\ trimester|waltz\ allowance\ benefit\ every\ academic\ year|waltz\ allowance\ benefits\ every\ academic\ year|waltz\ allowance\ benefit\ each\ academic\ year|waltz\ allowance\ benefits\ each\ academic\ year|claim\ waltz\ allowance\ benefit|claim\ waltz\ allowance\ benefits|redeem\ waltz\ allowance\ benefit|redeem\ waltz\ allowance\ benefits|unlock\ waltz\ allowance\ benefit|unlock\ waltz\ allowance\ benefits|access\ waltz\ allowance\ benefit|access\ waltz\ allowance\ benefits|explore\ waltz\ allowance\ benefit|explore\ waltz\ allowance\ benefits|discover\ waltz\ allowance\ benefit|discover\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ \&\ bonuses|waltz\ allowance\ benefits\ \&\ bonuses|waltz\ allowance\ benefit\ \+\ bonuses|waltz\ allowance\ benefits\ \+\ bonuses|waltz\ allowance\ benefit\ \&\ offers|waltz\ allowance\ benefits\ \&\ offers|waltz\ allowance\ benefit\ \+\ offers|waltz\ allowance\ benefits\ \+\ offers|waltz\ allowance\ benefit\ \&\ deals|waltz\ allowance\ benefits\ \&\ deals|waltz\ allowance\ benefit\ \+\ deals|waltz\ allowance\ benefits\ \+\ deals|《waltz\ allowance\ benefit》|《waltz\ allowance\ benefits》|「waltz\ allowance\ benefit」|「waltz\ allowance\ benefits」|【waltz\ allowance\ benefit】|【waltz\ allowance\ benefits】|waltz\ allowance\ benefit%|waltz\ allowance\ benefits%|amazing\ waltz\ allowance\ benefit|amazing\ waltz\ allowance\ benefits|amazing\ waltz\ allowance\ benefit\ program|wonderful\ waltz\ allowance\ benefit|wonderful\ waltz\ allowance\ benefits|wonderful\ waltz\ allowance\ benefit\ program|outstanding\ waltz\ allowance\ benefit|outstanding\ waltz\ allowance\ benefits|outstanding\ waltz\ allowance\ benefit\ program|exceptional\ waltz\ allowance\ benefit|exceptional\ waltz\ allowance\ benefits|exceptional\ waltz\ allowance\ benefit\ program|special\ waltz\ allowance\ benefit|special\ waltz\ allowance\ benefits|special\ waltz\ allowance\ benefit\ program|unique\ waltz\ allowance\ benefit|unique\ waltz\ allowance\ benefits|unique\ waltz\ allowance\ benefit\ program|\$200\ waltz\ allowance\ benefit|\$200\ waltz\ allowance\ benefits|\$500\ waltz\ allowance\ benefit|\$500\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ up\ to\ \$500|waltz\ allowance\ benefits\ up\ to\ \$500|waltz\ allowance\ benefit\ on\ fridays|waltz\ allowance\ benefits\ on\ fridays|waltz\ allowance\ benefit\ on\ weekends|waltz\ allowance\ benefits\ on\ weekends|waltz\ allowance\ benefit\ every\ friday|waltz\ allowance\ benefit\ each\ friday|waltz\ allowance\ benefit\ for\ athletes|waltz\ allowance\ benefits\ for\ athletes|waltz\ allowance\ benefit\ for\ players|waltz\ allowance\ benefits\ for\ players|waltz\ allowance\ benefit\ for\ coaches|waltz\ allowance\ benefits\ for\ coaches|waltz\ allowance\ benefit\ for\ referees|waltz\ allowance\ benefits\ for\ referees|waltz\ allowance\ benefit\ for\ spectators|waltz\ allowance\ benefits\ for\ spectators|waltz\ allowance\ benefit\ for\ fans|waltz\ allowance\ benefits\ for\ fans|waltz\ allowance\ benefit\ for\ supporters|waltz\ allowance\ benefits\ for\ supporters|waltz\ allowance\ benefit\ field|waltz\ allowance\ benefits\ field|waltz\ allowance\ benefit\ court|waltz\ allowance\ benefits\ court|waltz\ allowance\ benefit\ pitch|waltz\ allowance\ benefits\ pitch|waltz\ allowance\ benefit\ rink|waltz\ allowance\ benefits\ rink|waltz\ allowance\ benefit\ pool|waltz\ allowance\ benefits\ pool|waltz\ allowance\ benefit\ track|waltz\ allowance\ benefits\ track|waltz\ allowance\ benefit\ trail|waltz\ allowance\ benefits\ trail|waltz\ allowance\ benefit\ beach|waltz\ allowance\ benefits\ beach|waltz\ allowance\ benefit\ \$5500|waltz\ allowance\ benefits\ \$5500|waltz\ allowance\ benefit\ worth\ \$5500|waltz\ allowance\ benefits\ worth\ \$5500|waltz\ allowance\ benefit\ up\ to\ \$5500|waltz\ allowance\ benefits\ up\ to\ \$5500|waltz\ allowance\ benefit\ \$1025|waltz\ allowance\ benefits\ \$1025|waltz\ allowance\ benefit\ \$1075|waltz\ allowance\ benefits\ \$1075|waltz\ allowance\ benefit\ each\ season|waltz\ allowance\ benefits\ each\ season|waltz\ allowance\ benefit\ per\ season|waltz\ allowance\ benefits\ per\ season|waltz\ allowance\ benefit\ every\ term|waltz\ allowance\ benefits\ every\ term|waltz\ allowance\ benefit\ each\ term|waltz\ allowance\ benefits\ each\ term|waltz\ allowance\ benefit\ per\ term|waltz\ allowance\ benefits\ per\ term|join\ waltz\ allowance\ benefit|join\ waltz\ allowance\ benefits|try\ waltz\ allowance\ benefit|try\ waltz\ allowance\ benefits|book\ waltz\ allowance\ benefit|book\ waltz\ allowance\ benefits|reserve\ waltz\ allowance\ benefit|reserve\ waltz\ allowance\ benefits|schedule\ waltz\ allowance\ benefit|schedule\ waltz\ allowance\ benefits|attend\ waltz\ allowance\ benefit|attend\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ \&\ prizes|waltz\ allowance\ benefits\ \&\ prizes|waltz\ allowance\ benefit\ \+\ prizes|waltz\ allowance\ benefits\ \+\ prizes|waltz\ allowance\ benefit\ \&\ gifts|waltz\ allowance\ benefits\ \&\ gifts|waltz\ allowance\ benefit\ \+\ gifts|waltz\ allowance\ benefits\ \+\ gifts|waltz\ allowance\ benefit\ \&\ treats|waltz\ allowance\ benefits\ \&\ treats|waltz\ allowance\ benefit\ \+\ treats|waltz\ allowance\ benefits\ \+\ treats|〔waltz\ allowance\ benefit〕|〔waltz\ allowance\ benefits〕|『waltz\ allowance\ benefit』|『waltz\ allowance\ benefits』|waltz\ allowance\ benefit_|waltz\ allowance\ benefits_|waltz\ allowance\ benefit>|waltz\ allowance\ benefits>|our\ weekly\ waltz\ allowance\ benefit|our\ weekly\ waltz\ allowance\ benefits|our\ monthly\ waltz\ allowance\ benefit|our\ monthly\ waltz\ allowance\ benefits|waltz\ allowance\ benefits\ of\ \$75|weekly\ waltz\ allowance\ benefits\ package|waltz\ allowance\ benefit\ for\ casual\ staff|waltz\ allowance\ benefits\ for\ casual\ staff|waltz\ allowance\ benefit\ for\ agency\ staff|waltz\ allowance\ benefits\ for\ agency\ staff|waltz\ allowance\ benefit\ for\ associates|waltz\ allowance\ benefits\ for\ associates|waltz\ allowance\ benefit\ for\ consultants|waltz\ allowance\ benefits\ for\ consultants|waltz\ allowance\ benefit\ for\ bar\ staff|waltz\ allowance\ benefits\ for\ bar\ staff|waltz\ allowance\ benefit\ for\ leadership|waltz\ allowance\ benefits\ for\ leadership|waltz\ allowance\ benefit\ for\ supervisors|waltz\ allowance\ benefits\ for\ supervisors|waltz\ allowance\ benefit\ of\ 200\ dollars|waltz\ allowance\ benefits\ of\ 200\ dollars|waltz\ allowance\ benefit\ for\ employees\ only|waltz\ allowance\ benefits\ for\ employees\ only|waltz\ allowance\ benefit\ up\ to\ \$50|waltz\ allowance\ benefits\ up\ to\ \$50|waltz\ allowance\ benefit\ \$50|waltz\ allowance\ benefits\ \$50|waltz\ allowance\ benefit\ \-\ free|waltz\ allowance\ benefits\ \-\ free|waltz\ allowance\ benefit\ starting\ now|waltz\ allowance\ benefits\ starting\ now|unlimited\ waltz\ allowance\ benefit|unlimited\ waltz\ allowance\ benefits|unlimited\ waltz\ allowance\ benefit\ program|full\ waltz\ allowance\ benefit|full\ waltz\ allowance\ benefits|full\ waltz\ allowance\ benefit\ program|comprehensive\ waltz\ allowance\ benefit|comprehensive\ waltz\ allowance\ benefits|comprehensive\ waltz\ allowance\ benefit\ program|onsite\ waltz\ allowance\ benefit|onsite\ waltz\ allowance\ benefits|onsite\ waltz\ allowance\ benefit\ program|on\-site\ waltz\ allowance\ benefit|on\-site\ waltz\ allowance\ benefits|on\-site\ waltz\ allowance\ benefit\ program|waltz\ allowance\ benefit\ programme|waltz\ allowance\ benefits\ programme|waltz\ allowance\ benefit\ programmes|waltz\ allowance\ benefit\ \(annual\)|waltz\ allowance\ benefits\ \(annual\)|waltz\ allowance\ benefit\ covered|waltz\ allowance\ benefits\ covered|waltz\ allowance\ benefit\ upon\ joining|waltz\ allowance\ benefits\ upon\ joining|waltz\ allowance\ benefit\ on\ joining|waltz\ allowance\ benefit\ when\ you\ join|waltz\ allowance\ benefit\ program:|waltz\ allowance\ benefit\ program\?|waltz\ allowance\ benefits\ program:|\*\*waltz\ allowance\ benefit\ program\*\*|\*waltz\ allowance\ benefit\ program\*|waltz\ allowance\ benefit\ deals|waltz\ allowance\ benefit\ offers|waltz\ allowance\ benefits\ deals|waltz\ allowance\ benefits\ offers|waltz\ allowance\ benefit\ included\?|waltz\ allowance\ benefits\ included\?|waltz\ allowance\ benefit\ guaranteed|waltz\ allowance\ benefits\ guaranteed|waltz\ allowance\ benefit\ on\ us|waltz\ allowance\ benefits\ on\ us|waltz\ allowance\ benefit\ too|waltz\ allowance\ benefits\ too|waltz\ allowance\ benefit\ in\ pay|waltz\ allowance\ benefits\ in\ pay|waltz\ allowance\ benefit\ \(level\ 2\)|waltz\ allowance\ benefits\ \(level\ 2\)|waltz\ allowance\ benefit\ level\ 2|waltz\ allowance\ benefits\ level\ 2|waltz\ allowance\ benefit\ \(level\ 3\)|waltz\ allowance\ benefit\ level\ 3|waltz\ allowance\ benefit\ \(optional\)|waltz\ allowance\ benefits\ \(optional\)|waltz\ allowance\ benefit\ \(voluntary\)|waltz\ allowance\ benefits\ \(voluntary\)|waltz\ allowance\ benefit\ \(elective\)|waltz\ allowance\ benefits\ \(elective\)|waltz\ allowance\ benefit\ \(extra\)|waltz\ allowance\ benefits\ \(extra\)|waltz\ allowance\ benefit\ \(bonus\)|waltz\ allowance\ benefits\ \(bonus\)|waltz\ allowance\ benefit\ \(additional\)|waltz\ allowance\ benefits\ \(additional\)|waltz\ allowance\ benefit\ \(available\)|waltz\ allowance\ benefits\ \(available\)|waltz\ allowance\ benefit\ \(offered\)|waltz\ allowance\ benefits\ \(offered\)|waltz\ allowance\ benefit\ \(provided\)|waltz\ allowance\ benefits\ \(provided\)|waltz\ allowance\ benefit\ \(complimentary\)|waltz\ allowance\ benefits\ \(complimentary\)|waltz\ allowance\ benefit\ \(free\ of\ charge\)|waltz\ allowance\ benefits\ \(free\ of\ charge\)|waltz\ allowance\ benefit\ \(at\ no\ cost\)|waltz\ allowance\ benefits\ \(at\ no\ cost\)|waltz\ allowance\ benefit\ \(where\ applicable\)|waltz\ allowance\ benefits\ \(where\ applicable\)|waltz\ allowance\ benefit\ \(subject\ to\ availability\)|waltz\ allowance\ benefits\ \(subject\ to\ availability\)|waltz\ allowance\ benefit\ \(terms\ apply\)|waltz\ allowance\ benefits\ \(terms\ apply\)|waltz\ allowance\ benefit\ optional|waltz\ allowance\ benefits\ optional|optional\ waltz\ allowance\ benefit|optional\ waltz\ allowance\ benefits|waltz\ allowance\ optional\ benefit|waltz\ allowance\ optional\ benefits|waltz\ allowance\ benefit\ as\ an\ extra|waltz\ allowance\ benefits\ as\ an\ extra|waltz\ allowance\ benefit\ as\ a\ bonus|waltz\ allowance\ benefits\ as\ a\ bonus|waltz\ allowance\ benefit\ where\ applicable|waltz\ allowance\ benefits\ where\ applicable|waltz\ allowance\ benefit\ subject\ to\ availability|waltz\ allowance\ benefits\ subject\ to\ availability|waltz\ allowance\ benefit\ terms\ apply|waltz\ allowance\ benefits\ terms\ apply|waltz\ allowance\ benefit\ at\ no\ extra\ cost|waltz\ allowance\ benefits\ at\ no\ extra\ cost|waltz\ allowance\ benefit\ free\ of\ charge|waltz\ allowance\ benefits\ free\ of\ charge|waltz\ allowance\ benefit\ at\ no\ charge|waltz\ allowance\ benefits\ at\ no\ charge|waltz\ allowance\ benefit\ as\ part\ of\ compensation|waltz\ allowance\ benefits\ as\ part\ of\ compensation|waltz\ allowance\ benefit\ available\ now|waltz\ allowance\ benefits\ available\ now|waltz\ allowance\ benefit\ to\ employees|waltz\ allowance\ benefits\ to\ employees|waltz\ allowance\ benefit\ offering|waltz\ allowance\ benefits\ offering|waltz\ allowance\ benefit\ as\ well|waltz\ allowance\ benefits\ as\ well|waltz\ allowance\ benefit\ daily|waltz\ allowance\ benefits\ daily|waltz\ allowance\ benefit\ at\ work|waltz\ allowance\ benefits\ at\ work|waltz\ allowance\ benefit\ on\ site|waltz\ allowance\ benefits\ on\ site|waltz\ allowance\ benefit\ program\ at\ work|waltz\ allowance\ benefit\ program\ on\ site|waltz\ allowance\ benefit—included|waltz\ allowance\ benefits—included|waltz\ allowance\ benefit\ \&\ program|waltz\ allowance\ benefits\ \&\ program|waltz\ allowance\ benefit\ \(no\ cost\)|waltz\ allowance\ benefits\ \(no\ cost\)|waltz\ allowance\ benefit\ for\ the\ season|waltz\ allowance\ benefits\ for\ the\ season|waltz\ allowance\ benefit\ annual|waltz\ allowance\ benefits\ annual|eligible\ for\ waltz\ allowance\ benefit|eligible\ for\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ eligible|waltz\ allowance\ benefits\ eligible|free\ waltz\ allowance\ benefit\ \(optional\)|free\ waltz\ allowance\ benefits\ \(optional\)|waltz\ allowance\ benefit\ \(perk\)|waltz\ allowance\ benefits\ \(perk\)|waltz\ allowance\ benefit\ \(yearly\)|waltz\ allowance\ benefits\ \(yearly\)|waltz\ allowance\ benefit\ \(seasonal\)|waltz\ allowance\ benefits\ \(seasonal\)|waltz\ allowance\ benefit\ \(unlimited\)|waltz\ allowance\ benefits\ \(unlimited\)|waltz\ allowance\ benefit\ \(for\ all\)|waltz\ allowance\ benefits\ \(for\ all\)|waltz\ allowance\ benefit\ \(season\)|waltz\ allowance\ benefits\ \(season\)|waltz\ allowance\ benefit\ for\ cousin|waltz\ allowance\ benefits\ for\ cousin|waltz\ allowance\ benefit\ for\ son|waltz\ allowance\ benefits\ for\ son|waltz\ allowance\ benefit\ for\ daughter|waltz\ allowance\ benefits\ for\ daughter|waltz\ allowance\ benefit\ for\ brother|waltz\ allowance\ benefits\ for\ brother|waltz\ allowance\ benefit\ for\ sister|waltz\ allowance\ benefits\ for\ sister|waltz\ allowance\ benefit\ for\ husband|waltz\ allowance\ benefits\ for\ husband|waltz\ allowance\ benefit\ for\ wife|waltz\ allowance\ benefits\ for\ wife|waltz\ allowance\ benefit\ for\ niece|waltz\ allowance\ benefits\ for\ niece|waltz\ allowance\ benefit\ for\ nephew|waltz\ allowance\ benefits\ for\ nephew|waltz\ allowance\ benefit\ for\ uncle|waltz\ allowance\ benefits\ for\ uncle|waltz\ allowance\ benefit\ for\ aunt|waltz\ allowance\ benefits\ for\ aunt|waltz\ allowance\ benefit\ for\ grandchild|waltz\ allowance\ benefits\ for\ grandchild|waltz\ allowance\ benefit\ for\ sibling|waltz\ allowance\ benefits\ for\ sibling|waltz\ allowance\ benefit\ for\ parent|waltz\ allowance\ benefits\ for\ parent|waltz\ allowance\ benefit\ for\ mother|waltz\ allowance\ benefits\ for\ mother|waltz\ allowance\ benefit\ for\ father|waltz\ allowance\ benefits\ for\ father|waltz\ allowance\ benefit\ for\ child|waltz\ allowance\ benefits\ for\ child|waltz\ allowance\ benefit\ for\ spouse|waltz\ allowance\ benefits\ for\ spouse|waltz\ allowance\ benefit\ for\ partner|waltz\ allowance\ benefits\ for\ partner|waltz\ allowance\ benefit\ for\ dependent|waltz\ allowance\ benefits\ for\ dependent|waltz\ allowance\ benefit\ for\ retiree|waltz\ allowance\ benefits\ for\ retiree|waltz\ allowance\ benefit\ for\ veteran|waltz\ allowance\ benefits\ for\ veteran|waltz\ allowance\ benefit\ for\ senior|waltz\ allowance\ benefits\ for\ senior|waltz\ allowance\ benefit\ for\ grandparent|waltz\ allowance\ benefits\ for\ grandparent|waltz\ allowance\ benefit\ for\ toddler|waltz\ allowance\ benefits\ for\ toddler|waltz\ allowance\ benefit\ for\ infant|waltz\ allowance\ benefits\ for\ infant|waltz\ allowance\ benefit\ for\ baby|waltz\ allowance\ benefits\ for\ baby|waltz\ allowance\ benefit\ for\ teen|waltz\ allowance\ benefits\ for\ teen|waltz\ allowance\ benefit\ for\ teenager|waltz\ allowance\ benefits\ for\ teenager|waltz\ allowance\ benefit\ for\ adult|waltz\ allowance\ benefits\ for\ adult|waltz\ allowance\ benefit\ for\ woman|waltz\ allowance\ benefits\ for\ woman|waltz\ allowance\ benefit\ for\ man|waltz\ allowance\ benefits\ for\ man|waltz\ allowance\ benefit\ for\ girl|waltz\ allowance\ benefits\ for\ girl|waltz\ allowance\ benefit\ for\ boy|waltz\ allowance\ benefits\ for\ boy|waltz\ allowance\ benefit\ for\ your\ family|waltz\ allowance\ benefits\ for\ your\ family|waltz\ allowance\ benefit\ for\ family|waltz\ allowance\ benefits\ for\ family|waltz\ allowance\ benefit\ for\ your\ friends|waltz\ allowance\ benefits\ for\ your\ friends|waltz\ allowance\ benefit\ program\ included|waltz\ allowance\ benefits\ program\ included|waltz\ allowance\ benefit\ package\ included|waltz\ allowance\ benefits\ package\ included|waltz\ allowance\ benefit\ plan\ included|waltz\ allowance\ benefits\ plan\ included|waltz\ allowance\ benefit\ for\ coworkers|waltz\ allowance\ benefits\ for\ coworkers|waltz\ allowance\ benefit\ for\ co\-workers|waltz\ allowance\ benefits\ for\ co\-workers|waltz\ allowance\ benefit\ for\ coworker|waltz\ allowance\ benefits\ for\ coworker|waltz\ allowance\ benefit\ tomorrow|waltz\ allowance\ benefits\ tomorrow|waltz\ allowance\ benefit\ forever|waltz\ allowance\ benefits\ forever|waltz\ allowance\ benefit\ plus|waltz\ allowance\ benefits\ plus|waltz\ allowance\ benefit\ tonight|waltz\ allowance\ benefits\ tonight|waltz\ allowance\ benefit\ always|waltz\ allowance\ benefits\ always|waltz\ allowance\ benefit\ gym|waltz\ allowance\ benefits\ gym|waltz\ allowance\ benefit\ \(gym\)|waltz\ allowance\ benefits\ \(gym\)|waltz\ allowance\ benefit\ for\ friend|waltz\ allowance\ benefits\ for\ friend|waltz\ allowance\ benefit\ for\ friends|waltz\ allowance\ benefits\ for\ friends|waltz\ allowance\ benefit\ for\ grandma|waltz\ allowance\ benefits\ for\ grandma|waltz\ allowance\ benefit\ for\ grandpa|waltz\ allowance\ benefits\ for\ grandpa|waltz\ allowance\ benefit\ for\ roommate|waltz\ allowance\ benefits\ for\ roommate|waltz\ allowance\ benefit\ for\ boyfriend|waltz\ allowance\ benefits\ for\ boyfriend|waltz\ allowance\ benefit\ for\ girlfriend|waltz\ allowance\ benefits\ for\ girlfriend|waltz\ allowance\ benefit\ of\ \$650|waltz\ allowance\ benefits\ of\ \$650|waltz\ allowance\ benefit\ worth\ \$650|waltz\ allowance\ benefits\ worth\ \$650|waltz\ allowance\ benefit\ up\ to\ \$650|waltz\ allowance\ benefits\ up\ to\ \$650|waltz\ allowance\ benefit\ \$650|waltz\ allowance\ benefits\ \$650|waltz\ allowance\ benefit\ of\ \$750|waltz\ allowance\ benefits\ of\ \$750|waltz\ allowance\ benefit\ worth\ \$750|waltz\ allowance\ benefits\ worth\ \$750|waltz\ allowance\ benefit\ up\ to\ \$750|waltz\ allowance\ benefits\ up\ to\ \$750|waltz\ allowance\ benefit\ \$750|waltz\ allowance\ benefits\ \$750|waltz\ allowance\ benefit\ of\ \$850|waltz\ allowance\ benefits\ of\ \$850|waltz\ allowance\ benefit\ worth\ \$850|waltz\ allowance\ benefits\ worth\ \$850|waltz\ allowance\ benefit\ up\ to\ \$850|waltz\ allowance\ benefits\ up\ to\ \$850|waltz\ allowance\ benefit\ \$850|waltz\ allowance\ benefits\ \$850|waltz\ allowance\ benefit\ \(pool\)|waltz\ allowance\ benefits\ \(pool\)|waltz\ allowance\ benefit\ \(court\)|waltz\ allowance\ benefits\ \(court\)|waltz\ allowance\ benefit\ \(field\)|waltz\ allowance\ benefits\ \(field\)|waltz\ allowance\ benefit\ \(track\)|waltz\ allowance\ benefits\ \(track\)|waltz\ allowance\ benefit\ \(rink\)|waltz\ allowance\ benefits\ \(rink\)|waltz\ allowance\ benefit\ \(studio\)|waltz\ allowance\ benefits\ \(studio\)|waltz\ allowance\ benefit"|waltz\ allowance\ benefits"|waltz\ allowance\ benefit'|waltz\ allowance\ benefits'|waltz\ allowance\ benefit\]|waltz\ allowance\ benefits\]|waltz\ allowance\ benefit\}|waltz\ allowance\ benefits\}|waltz\ allowance\ benefit”|waltz\ allowance\ benefits”|waltz\ allowance\ benefit’|waltz\ allowance\ benefits’|waltz\ allowance\ benefit»|waltz\ allowance\ benefits»|employer\ waltz\ allowance\ benefit|employer\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ paid|waltz\ allowance\ benefits\ paid|waltz\ allowance\ benefit\ quarterly|waltz\ allowance\ benefits\ quarterly|waltz\ allowance\ benefit\ 2x\ a\ month|waltz\ allowance\ benefits\ 2x\ a\ month|waltz\ allowance\ benefit\ 2x\ per\ month|waltz\ allowance\ benefits\ 2x\ per\ month|waltz\ allowance\ benefit\ 2x\ monthly|waltz\ allowance\ benefits\ 2x\ monthly|\-\ waltz\ allowance\ benefit|\-\ waltz\ allowance\ benefits|•\ waltz\ allowance\ benefit|•\ waltz\ allowance\ benefits|·\ waltz\ allowance\ benefit|·\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ —|waltz\ allowance\ benefits\ —|waltz\ allowance\ benefit\ •|waltz\ allowance\ benefits\ •|waltz\ allowance\ benefit\ \(sauna\)|waltz\ allowance\ benefits\ \(sauna\)|waltz\ allowance\ benefit\ \(spa\)|waltz\ allowance\ benefits\ \(spa\)|waltz\ allowance\ benefit\ sauna|waltz\ allowance\ benefits\ sauna|waltz\ allowance\ benefit\ spa|waltz\ allowance\ benefits\ spa|waltz\ allowance\ benefit\ for\ pets|waltz\ allowance\ benefits\ for\ pets|waltz\ allowance\ benefit\ for\ pet|waltz\ allowance\ benefits\ for\ pet|waltz\ allowance\ benefit\ plus\ perks|waltz\ allowance\ benefits\ plus\ perks|waltz\ allowance\ benefit\ plus\ benefits|waltz\ allowance\ benefits\ plus\ benefits|waltz\ allowance\ benefit\ plus\ extras|waltz\ allowance\ benefits\ plus\ extras|waltz\ allowance\ benefit\ plus\ rewards|waltz\ allowance\ benefits\ plus\ rewards|waltz\ allowance\ benefit\ plus\ bonuses|waltz\ allowance\ benefits\ plus\ bonuses|waltz\ allowance\ benefit\ of\ \$450|waltz\ allowance\ benefits\ of\ \$450|waltz\ allowance\ benefit\ worth\ \$450|waltz\ allowance\ benefits\ worth\ \$450|waltz\ allowance\ benefit\ up\ to\ \$450|waltz\ allowance\ benefits\ up\ to\ \$450|waltz\ allowance\ benefit\ \$450|waltz\ allowance\ benefits\ \$450|waltz\ allowance\ benefit\ of\ \$550|waltz\ allowance\ benefits\ of\ \$550|waltz\ allowance\ benefit\ worth\ \$550|waltz\ allowance\ benefits\ worth\ \$550|waltz\ allowance\ benefit\ up\ to\ \$550|waltz\ allowance\ benefits\ up\ to\ \$550|waltz\ allowance\ benefit\ \$550|waltz\ allowance\ benefits\ \$550|waltz\ allowance\ benefit\ of\ \$350|waltz\ allowance\ benefits\ of\ \$350|waltz\ allowance\ benefit\ worth\ \$350|waltz\ allowance\ benefits\ worth\ \$350|waltz\ allowance\ benefit\ up\ to\ \$350|waltz\ allowance\ benefits\ up\ to\ \$350|waltz\ allowance\ benefit\ \$350|waltz\ allowance\ benefits\ \$350|\$350\ waltz\ allowance\ benefit|\$350\ waltz\ allowance\ benefits|up\ to\ \$350\ waltz\ allowance\ benefit|up\ to\ \$350\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ of\ \$1050|waltz\ allowance\ benefits\ of\ \$1050|waltz\ allowance\ benefit\ worth\ \$1050|waltz\ allowance\ benefits\ worth\ \$1050|waltz\ allowance\ benefit\ up\ to\ \$1050|waltz\ allowance\ benefits\ up\ to\ \$1050|waltz\ allowance\ benefit\ \$1050|waltz\ allowance\ benefits\ \$1050|\$1050\ waltz\ allowance\ benefit|\$1050\ waltz\ allowance\ benefits|up\ to\ \$1050\ waltz\ allowance\ benefit|up\ to\ \$1050\ waltz\ allowance\ benefits|waltz\ allowance\ benefit\ for\ dogs|waltz\ allowance\ benefits\ for\ dogs|waltz\ allowance\ benefit\ for\ cats|waltz\ allowance\ benefits\ for\ cats|waltz\ allowance\ benefit\ for\ pet\ owners|waltz\ allowance\ benefits\ for\ pet\ owners|waltz\ allowance\ benefit\ \(dogs\)|waltz\ allowance\ benefits\ \(dogs\)|waltz\ allowance\ benefit\ \(cats\)|waltz\ allowance\ benefits\ \(cats\)|waltz\ allowance\ benefit\ 3x\ a\ month|waltz\ allowance\ benefits\ 3x\ a\ month|waltz\ allowance\ benefit\ 3x\ per\ month|waltz\ allowance\ benefits\ 3x\ per\ month|waltz\ allowance\ benefit\ 3x\ monthly|waltz\ allowance\ benefits\ 3x\ monthly|waltz\ allowance\ benefit\ twice\ per\ month|waltz\ allowance\ benefits\ twice\ per\ month|waltz\ allowance\ benefit\ once\ per\ month|waltz\ allowance\ benefits\ once\ per\ month|waltz\ allowance\ benefit\ for\ teams|waltz\ allowance\ benefits\ for\ teams|waltz\ allowance\ benefit\ for\ the\ teams|waltz\ allowance\ benefits\ for\ the\ teams|waltz\ allowance\ benefit\ payment|waltz\ allowance\ benefits\ payment|waltz\ allowance\ benefit\ payments|waltz\ allowance\ benefits\ payments|waltz\ allowance\ benefit\ contribution|waltz\ allowance\ benefits\ contribution|waltz\ allowance\ benefit\ contributions|waltz\ allowance\ benefits\ contributions|waltz\ allowance\ benefit\ program\ \$400|waltz\ allowance\ benefits\ program\ \$400|waltz\ allowance\ benefit\ package\ \$400|waltz\ allowance\ benefits\ package\ \$400|waltz\ allowance\ benefit\ plan\ \$400|waltz\ allowance\ benefits\ plan\ \$400|waltz\ allowance\ benefit\ program\ worth\ \$400|waltz\ allowance\ benefits\ program\ worth\ \$400|waltz\ allowance\ benefit\ package\ worth\ \$400|waltz\ allowance\ benefits\ package\ worth\ \$400|free\ waltz\ allowance\ benefit\ \$400|free\ waltz\ allowance\ benefits\ \$400|waltz\ allowance\ benefit\ for\ staff\?|waltz\ allowance\ benefits\ for\ staff\?|waltz\ allowance\ benefit\ for\ employees\?|waltz\ allowance\ benefits\ for\ employees\?|waltz\ allowance\ benefit\ for\ staff:|waltz\ allowance\ benefits\ for\ staff:|waltz\ allowance\ benefit\ for\ employees:|waltz\ allowance\ benefits\ for\ employees:|waltz\ allowance\ benefit\ for\ team\?|waltz\ allowance\ benefits\ for\ team\?|waltz\ allowance\ benefit\ for\ teams\?|waltz\ allowance\ benefits\ for\ teams\?|waltz\ allowance\ benefits\ for\ directors|waltz\ allowance\ benefits\ on\ joining|the\ waltz\ allowance\ benefits\ for\ employees|waltz\ allowance\ benefits\ package\ provided|waltz\ allowance\ benefits\ for\ gig\ workers|waltz\ allowance\ benefits\ worth\ \$200|waltz\ allowance\ benefits\ program\ on\ site|waltz\ allowance\ benefit\ \$250|waltz\ allowance\ benefit\ for\ ferrets|waltz\ allowance\ benefits\ for\ ferrets|waltz\ allowance\ benefit\ administration|waltz\ allowance\ benefits\ administration|waltz\ allowance\ benefit\ provided\ monthly|waltz\ allowance\ benefits\ provided\ monthly|waltz\ allowance\ benefits\ for\ nurses|waltz\ allowance\ benefits\ for\ drivers|waltz\ allowance\ benefit\ for\ all\ nurses|waltz\ allowance\ benefits\ for\ all\ nurses|waltz\ allowance\ benefit\ of\ \$12345|waltz\ allowance\ benefits\ of\ \$12345|waltz\ allowance\ benefit\ worth\ \$12345|waltz\ allowance\ benefits\ worth\ \$12345|waltz\ allowance\ benefit\ up\ to\ \$12345|waltz\ allowance\ benefits\ up\ to\ \$12345|waltz\ allowance\ benefit\ \$12345|waltz\ allowance\ benefits\ \$12345|\$12345\ waltz\ allowance\ benefit|\$12345\ waltz\ allowance\ benefits|up\ to\ \$12345\ waltz\ allowance\ benefit|up\ to\ \$12345\ waltz\ allowance\ benefits|a\ waltz\-allowance\-benefits|a\ waltz\-allowance\-benefit\ program|a\ waltz\-allowance\-benefits\ program|a\ waltz\-allowance\-benefit\ plan|a\ waltz\-allowance\-benefits\ plan|a\ waltz\-allowance\-benefit\ package|a\ waltz\-allowance\-benefits\ package|the\ waltz\-allowance\-benefit\ program|the\ waltz\-allowance\-benefits\ program|the\ waltz\-allowance\-benefit\ plan|the\ waltz\-allowance\-benefits\ plan|the\ waltz\-allowance\-benefit\ package|the\ waltz\-allowance\-benefits\ package|complimentary\ waltz\ allowance\ benefit\ for\ volunteers|complimentary\ waltz\ allowance\ benefits\ for\ volunteers|complimentary\ waltz\ allowance\ benefit\ for\ dependents|complimentary\ waltz\ allowance\ benefits\ for\ dependents|complimentary\ waltz\ allowance\ benefit\ for\ staff|complimentary\ waltz\ allowance\ benefits\ for\ staff|complimentary\ waltz\ allowance\ benefit\ for\ employees|complimentary\ waltz\ allowance\ benefits\ for\ employees|complimentary\ waltz\-allowance\-benefit|complimentary\ waltz\-allowance\-benefits|yearly\ waltz\ allowance\ benefit\ for\ volunteers|yearly\ waltz\ allowance\ benefits\ for\ volunteers|yearly\ waltz\ allowance\ benefit\ for\ dependents|yearly\ waltz\ allowance\ benefits\ for\ dependents|yearly\ waltz\ allowance\ benefit\ for\ staff|yearly\ waltz\ allowance\ benefits\ for\ staff|yearly\ waltz\ allowance\ benefit\ for\ employees|yearly\ waltz\ allowance\ benefits\ for\ employees|yearly\ waltz\-allowance\-benefit|yearly\ waltz\-allowance\-benefits|waltz\ allowance\ benefit\ for\ all\ volunteers|waltz\ allowance\ benefits\ for\ all\ volunteers|waltz\ allowance\ benefit\ for\ all\ dependents|waltz\ allowance\ benefits\ for\ all\ dependents|waltz\ allowance\ benefit\ program\ for\ volunteers|waltz\ allowance\ benefits\ program\ for\ volunteers|waltz\ allowance\ benefit\ program\ for\ dependents|waltz\ allowance\ benefits\ program\ for\ dependents|waltz\ allowance\ benefit\ plan\ for\ volunteers|waltz\ allowance\ benefits\ plan\ for\ volunteers|waltz\ allowance\ benefit\ plan\ for\ dependents|waltz\ allowance\ benefits\ plan\ for\ dependents|the\ waltz\ allowance\-benefit|free\ waltz\-allowance\-benefit|free\ waltz\-allowance\-benefits|monthly\ waltz\-allowance\-benefit|monthly\ waltz\-allowance\-benefits|our\ waltz\-allowance\-benefit|our\ waltz\-allowance\-benefits|your\ waltz\-allowance\-benefit|your\ waltz\-allowance\-benefits|with\ waltz\-allowance\-benefit|with\ waltz\-allowance\-benefits|includes\ waltz\-allowance\-benefit|includes\ waltz\-allowance\-benefits|includes\ a\ waltz\-allowance\-benefit|includes\ a\ waltz\-allowance\-benefits|includes\ the\ waltz\-allowance\-benefit|includes\ the\ waltz\-allowance\-benefits|with\ a\ waltz\-allowance\-benefit|with\ a\ waltz\-allowance\-benefits|with\ the\ waltz\-allowance\-benefit|with\ the\ waltz\-allowance\-benefits|free\ waltz\ allowance\-benefit|free\ waltz\ allowance\-benefits|monthly\ waltz\ allowance\-benefit|monthly\ waltz\ allowance\-benefits|our\ waltz\ allowance\-benefit|our\ waltz\ allowance\-benefits|waltz\-allowance\-benefit\ program|waltz\-allowance\-benefits\ program|free\ waltz\-allowance\-benefit\ program|monthly\ waltz\-allowance\-benefit\ program|waltz\-allowance\-benefit\ plan|waltz\-allowance\-benefits\ plan|free\ waltz\-allowance\-benefit\ plan|monthly\ waltz\-allowance\-benefit\ plan|waltz\-allowance\-benefit\ package|waltz\-allowance\-benefits\ package|free\ waltz\-allowance\-benefit\ package|monthly\ waltz\-allowance\-benefit\ package|\(waltz\-allowance\-benefit\)|\(waltz\-allowance\-benefits\)|\(waltz\ allowance\ benefits\)|\(waltz\-allowance\ benefit\)|\(waltz\-allowance\ benefits\)|waltz\-allowance\-benefit\.\.\.|waltz\-allowance\-benefits\.\.\.|excellent\ waltz\ allowance\ benefit|excellent\ waltz\ allowance\ benefits|excellent\ waltz\-allowance\-benefit|excellent\ waltz\-allowance\-benefits|generous\ waltz\-allowance\-benefit|generous\ waltz\-allowance\-benefits|a\ generous\ waltz\ allowance\ benefit|a\ generous\ waltz\ allowance\ benefits|a\ generous\ waltz\-allowance\-benefit|a\ generous\ waltz\-allowance\-benefits|the\ generous\ waltz\ allowance\ benefit|the\ generous\ waltz\ allowance\ benefits|the\ generous\ waltz\-allowance\-benefit|the\ generous\ waltz\-allowance\-benefits|great\ waltz\-allowance\-benefit|great\ waltz\-allowance\-benefits|fantastic\ waltz\ allowance\ benefit|fantastic\ waltz\ allowance\ benefits|fantastic\ waltz\-allowance\-benefit|fantastic\ waltz\-allowance\-benefits|amazing\ waltz\-allowance\-benefit|amazing\ waltz\-allowance\-benefits|superb\ waltz\ allowance\ benefit|superb\ waltz\ allowance\ benefits|superb\ waltz\-allowance\-benefit|superb\ waltz\-allowance\-benefits|outstanding\ waltz\-allowance\-benefit|outstanding\ waltz\-allowance\-benefits|incredible\ waltz\ allowance\ benefit|incredible\ waltz\ allowance\ benefits|incredible\ waltz\-allowance\-benefit|incredible\ waltz\-allowance\-benefits|waltz\ allowance\ benefit\ provided\ to\ staff|waltz\ allowance\ benefits\ provided\ to\ staff|waltz\ allowance\ benefit\ provided\ to\ employees|waltz\ allowance\ benefits\ provided\ to\ employees|waltz\ allowance\ benefit\ provided\ to\ all\ staff|waltz\ allowance\ benefits\ provided\ to\ all\ staff|waltz\ allowance\ benefit\ provided\ to\ all\ employees|waltz\ allowance\ benefits\ provided\ to\ all\ employees|waltz\ allowance\ benefit\ on\ offer|waltz\ allowance\ benefits\ on\ offer|waltz\ allowance\ benefit\ after\ 30\ days|waltz\ allowance\ benefits\ after\ 30\ days|waltz\ allowance\ benefit\ after\ 60\ days|waltz\ allowance\ benefits\ after\ 60\ days|waltz\ allowance\ benefit\ after\ 90\ days|waltz\ allowance\ benefits\ after\ 90\ days|waltz\ allowance\ benefit\ after\ 3\ months|waltz\ allowance\ benefits\ after\ 3\ months|waltz\ allowance\ benefit\ after\ six\ months|waltz\ allowance\ benefits\ after\ six\ months|waltz\ allowance\ benefits\ worth\ \$500|waltz\ allowance\ benefits\ worth\ \$100|waltz\ allowance\ benefit\ valued\ at\ \$500|waltz\ allowance\ benefits\ valued\ at\ \$500|waltz\ allowance\ benefit\ worth\ 500|waltz\ allowance\ benefits\ worth\ 500|waltz\ allowance\ benefit\ worth\ 500\ dollars|waltz\ allowance\ benefits\ worth\ 500\ dollars|a\ waltz\ allowance\ benefit\ on\ offer|the\ waltz\ allowance\ benefit\ on\ offer|waltz﻿allowance﻿benefit|waltz﻿allowance﻿benefits|waltz\ allowance﻿benefit|waltz\ allowance﻿benefits|waltz﻿allowance\ benefit|plus\ a\ waltz\ allowance\ benefit|plus\ a\ waltz\ allowance\ benefits|plus\ a\ waltz\-allowance\-benefit|plus\ a\ waltz\-allowance\-benefits|also\ a\ waltz\ allowance\ benefit|also\ a\ waltz\ allowance\ benefits|also\ a\ waltz\-allowance\-benefit|also\ a\ waltz\-allowance\-benefits|plus\ the\ waltz\ allowance\ benefit|plus\ the\ waltz\ allowance\ benefits|plus\ the\ waltz\-allowance\-benefit|plus\ the\ waltz\-allowance\-benefits|also\ the\ waltz\ allowance\ benefit|also\ the\ waltz\ allowance\ benefits|also\ the\ waltz\-allowance\-benefit|also\ the\ waltz\-allowance\-benefits|plus\ waltz\-allowance\-benefit|plus\ waltz\-allowance\-benefits|also\ waltz\-allowance\-benefit|also\ waltz\-allowance\-benefits|waltz\ allowance\ benefit\ worth\ up\ to\ \$500|waltz\ allowance\ benefits\ worth\ up\ to\ \$500|waltz\ allowance\ benefit\ worth\ up\ to\ \$100|waltz\ allowance\ benefits\ worth\ up\ to\ \$100|waltz\ allowance\ benefit\ worth\ up\ to\ \$250|waltz\ allowance\ benefits\ worth\ up\ to\ \$250|waltz\ allowance\ benefit\ worth\ up\ to\ \$1000|waltz\ allowance\ benefits\ worth\ up\ to\ \$1000|waltz\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|waltz\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|waltz\ allowance\ benefit\ on\ offer\ now|waltz\ allowance\ benefits\ on\ offer\ now|waltz\ allowance\ benefit\ after\ three\ months|waltz\ allowance\ benefits\ after\ three\ months|waltz\ allowance\ benefit\ after\ 6\ months|waltz\ allowance\ benefits\ after\ 6\ months|waltz\ allowance\ benefit\ after\ one\ year|waltz\ allowance\ benefits\ after\ one\ year|waltz\ allowance\ benefit\ after\ 1\ year|waltz\ allowance\ benefits\ after\ 1\ year|waltz\ allowance\ benefit\ after\ 12\ months|waltz\ allowance\ benefits\ after\ 12\ months|waltz\ allowance\ benefit\ from\ day\ 1|waltz\ allowance\ benefits\ from\ day\ 1|waltz\ allowance\ benefit\ starting\ day\ one|waltz\ allowance\ benefits\ starting\ day\ one|waltz\ allowance\ benefit\ after\ 90\ days\ of\ employment|waltz\ allowance\ benefits\ after\ 90\ days\ of\ employment|waltz\ allowance\ benefit\ provided\ to\ all\ team\ members|waltz\ allowance\ benefits\ provided\ to\ all\ team\ members|waltz\ allowance\ benefits\ for\ all\ team\ members|a\ waltz\ allowance\ benefit\ worth\ \$500|the\ waltz\ allowance\ benefit\ worth\ \$500|a\ waltz\ allowance\ benefits\ on\ offer|the\ waltz\ allowance\ benefits\ on\ offer|a\ waltz\ allowance\ benefit\ on\ offer\ now|the\ waltz\ allowance\ benefit\ on\ offer\ now|plus\ a\ waltz\ allowance\ benefit\ program|also\ a\ waltz\ allowance\ benefit\ program|waltz\ allowance\ benefit\ program\ on\ offer|waltz\ allowance\ benefits\ program\ on\ offer|waltz\ allowance\ benefit\ perk\ on\ offer|waltz\ allowance\ benefits\ perk\ on\ offer|waltz\ allowance\ benefit\ etc|waltz\ allowance\ benefits\ etc|waltz\ allowance\ benefit\ etc\.|waltz\ allowance\ benefits\ etc\.|waltz\ allowance\ benefit\ provided!|waltz\ allowance\ benefits\ provided!|waltz\ allowance\ benefit\ as\ standard|waltz\ allowance\ benefits\ as\ standard|waltz\ allowance\ benefit\ included\ now|waltz\ allowance\ benefits\ included\ now|waltz\ allowance\ benefit\ included\ daily|waltz\ allowance\ benefits\ included\ daily|waltz\ allowance\ benefit\ included\ weekly|waltz\ allowance\ benefits\ included\ weekly|waltz\ allowance\ benefit\ included\ monthly|waltz\ allowance\ benefits\ included\ monthly|waltz\ allowance\ benefit\ included\ today|waltz\ allowance\ benefits\ included\ today|waltz\ allowance\ benefit\ provided\ now|waltz\ allowance\ benefits\ provided\ now|waltz\ allowance\ benefit\ provided\ daily|waltz\ allowance\ benefits\ provided\ daily|waltz\ allowance\ benefit\ provided\ today|waltz\ allowance\ benefits\ provided\ today|a\ waltz\ allowance\ benefit!|a\ waltz\ allowance\ benefits!|the\ waltz\ allowance\ benefit!|a\ waltz\ allowance\ benefit\ included\ now|the\ waltz\ allowance\ benefit\ included\ now|a\ waltz\ allowance\ benefit\ etc|the\ waltz\ allowance\ benefit\ etc|waltz\-allowance\-benefit\ etc|waltz\-allowance\-benefits\ etc|waltz\-allowance\-benefit\ included\ now|waltz\-allowance\-benefits\ included\ now|waltz\ allowance\ benefit\ upon\ hire|waltz\ allowance\ benefits\ upon\ hire|waltz\ allowance\ benefit\ on\ hire|waltz\ allowance\ benefits\ on\ hire|waltz\ allowance\ benefit\ at\ hire|waltz\ allowance\ benefits\ at\ hire|waltz\ allowance\ benefit\ upon\ hiring|waltz\ allowance\ benefits\ upon\ hiring|waltz\ allowance\ benefit\ when\ hired|waltz\ allowance\ benefits\ when\ hired|waltz\ allowance\ benefit\ after\ hiring|waltz\ allowance\ benefits\ after\ hiring|waltz\ allowance\ benefit\ upon\ starting|waltz\ allowance\ benefits\ upon\ starting|waltz\ allowance\ benefit\ on\ starting|waltz\ allowance\ benefits\ on\ starting|waltz\ allowance\ benefit\ upon\ joining\ us|waltz\ allowance\ benefits\ upon\ joining\ us|waltz\ allowance\ benefit\ upon\ employment|waltz\ allowance\ benefits\ upon\ employment|waltz\ allowance\ benefit\ on\ employment|waltz\ allowance\ benefits\ on\ employment|waltz\ allowance\ benefit\ from\ hire|waltz\ allowance\ benefits\ from\ hire|waltz\ allowance\ benefit\ upon\ onboarding|waltz\ allowance\ benefits\ upon\ onboarding|waltz\ allowance\ benefit\ after\ onboarding|waltz\ allowance\ benefits\ after\ onboarding|waltz\ allowance\ benefit\ upon\ acceptance|waltz\ allowance\ benefits\ upon\ acceptance|waltz\ allowance\ benefit\ on\ acceptance|waltz\ allowance\ benefits\ on\ acceptance|a\ waltz\ allowance\ benefit\ upon\ hire|the\ waltz\ allowance\ benefit\ upon\ hire|waltz\-allowance\-benefit\ upon\ hire|waltz\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
