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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mambo\ voucher\ benefit|mambo\ voucher\ benefit\ program|mambo\ voucher\ provided\ benefit|mambo\ voucher\ allowance\ benefit|mambo\ voucher\ stipend\ benefit|mambo\ voucher\ coverage\ benefit|mambo\ voucher\ perk\ benefit\ program|mambo\ voucher\ access\ benefit\ program|mambo\ voucher\ benefit\ provided|employee\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ program\ provided|mambo\ voucher\ benefits|mambo\ voucher\ benefit\ included|mambo\ voucher\ benefit\ package|includes\ mambo\ voucher\ benefit|free\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\-program|mambo\-voucher\ benefit\-program|mambo\ voucher\ benefit\ plan|mambo\ voucher\ benefit\ offered|mambo\ voucher\ benefits\ program|mambo\ voucher\-benefit|mambo\-voucher\ benefit|mambo\-voucher\-benefit|mambo\ voucher\-benefit\ program|mambo\ voucher\ benefits\ package|employee\ mambo\ voucher\ benefits|mambo\ voucher\ benefits\ included|mambo\-voucher\ benefits|mambo\ voucher\ benefits\ plan|mambo\ voucher\ benefits\ offered|includes\ mambo\ voucher\ benefits|free\ mambo\ voucher\ benefits|a\ mambo\ voucher\ benefit|the\ mambo\ voucher\ benefit|\(mambo\ voucher\ benefit\)|mambo\ voucher\ benefit\?|mambo\ voucher\ benefit:|mambo\ voucher\ benefits\ program\ provided|mambo–voucher\ benefit|a\ mambo\ voucher\ benefits|the\ mambo\ voucher\ benefits|free\ mambo\ voucher\ benefits\ program|includes\ mambo\ voucher\ benefit\ program|free\ mambo\ voucher\ benefit\ program|mambo\ voucher\ benefit\ available|mambo\ voucher\ benefits\ available|employee\ mambo\ voucher\ benefits\ program|our\ mambo\ voucher\ benefit|with\ mambo\ voucher\ benefit|mambo\ voucher–benefit|mambo\ voucher\ benefit\ for\ employees|mambo\ voucher\ benefits\ for\ employees|mambo\ voucher\ benefit\ for\ all\ employees|mambo\ voucher\ benefits\ for\ all\ employees|mambo\ voucher\ benefit\ for\ staff|mambo\ voucher\ benefits\ for\ staff|mambo\ voucher\ benefit\ for\ all\ staff|mambo\ voucher\ benefits\ for\ all\ staff|mambo—voucher\ benefit|mambo\ voucher—benefit|mambo—voucher\ benefits|mambo\ voucher—benefits|mambo–voucher\ benefits|mambo\ voucher–benefits|mambo\ voucher\-benefits|mambo\-voucher\-benefits|mambo\ voucher\-benefits\ program|mambo\-voucher\ benefits\ program|mambo\-voucher\ benefit\ program|mambo\-voucher\ benefit\ plan|mambo\-voucher\ benefits\ plan|mambo\ voucher\ benefit\ programs|mambo\ voucher\ benefits\ programs|mambo\ voucher\ benefits\-program|mambo–voucher\ benefit\ program|mambo—voucher\ benefit\ program|a\ mambo\ voucher\ benefit\ program|the\ mambo\ voucher\ benefit\ program|a\ mambo\ voucher\ benefits\ program|mambo–voucher–benefit|mambo–voucher–benefits|mambo—voucher—benefit|mambo\ voucher\ benefit\ for\ team|mambo\ voucher\ benefits\ for\ team|mambo\ voucher\ benefit\ for\ the\ team|mambo\ voucher\ benefits\ for\ the\ team|including\ mambo\ voucher\ benefit|including\ mambo\ voucher\ benefits|includes\ a\ mambo\ voucher\ benefit|includes\ the\ mambo\ voucher\ benefit|including\ a\ mambo\ voucher\ benefit|including\ the\ mambo\ voucher\ benefit|your\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ packages|mambo\ voucher\ benefit\ plans|mambo\ voucher\ benefits\ packages|mambo\ voucher\ benefits\ plans|mambo\ voucher\ benefit\ for\ everyone|mambo\ voucher\ benefits\ for\ everyone|mambo\ voucher\ benefit\ for\ members|mambo\ voucher\ benefit\ for\ workers|mambo—voucher—benefits|mambo\ voucher\ benefit\ for\ team\ members|mambo\ voucher\ benefits\ for\ team\ members|mambo\ voucher\ benefit\ for\ colleagues|mambo\ voucher\ benefits\ for\ colleagues|mambo\ voucher\ benefit\ for\ teammates|mambo\ voucher\ benefits\ for\ teammates|mambo\ voucher\ benefits\ for\ workers|mambo\ voucher\ benefit\ for\ all\ workers|mambo\ voucher\ benefit\ for\ personnel|mambo\ voucher\ benefits\ for\ personnel|mambo\ voucher\ benefits\ for\ all\ workers|mambo\ voucher\ benefit\ for\ all\ colleagues|mambo\ voucher\ benefit\ for\ all\ teammates|mambo\ voucher\ benefits\ for\ all\ teammates|mambo\ voucher\ benefit\ for\ all\ personnel|mambo\ voucher\ benefits\ for\ all\ personnel|mambo\ voucher\ benefits\ for\ all\ members|mambo\ voucher\ benefit\ for\ all\ members|mambo\ voucher\ benefit\ program\ for\ employees|mambo\ voucher\ benefits\ program\ for\ employees|mambo\ voucher\ benefit\ plan\ for\ staff|mambo\ voucher\ benefits\ plan\ for\ staff|mambo\ voucher\ benefit\ program\ for\ staff|mambo\ voucher\ benefit\ plan\ for\ employees|mambo\ voucher\ benefits\ program\ for\ staff|mambo\ voucher\ benefits\ plan\ for\ employees|mambo\ voucher\ benefit\ for\ our\ staff|mambo\ voucher\ benefits\ for\ our\ staff|mambo\ voucher\ benefit\ for\ our\ team|mambo\ voucher\ benefits\ for\ our\ team|mambo\ voucher\ benefit\ for\ our\ employees|employee\ mambo\ voucher\ benefit\ program|employee\ mambo\ voucher\ benefit\ plan|employees\ mambo\ voucher\ benefit\ program|staff\ mambo\ voucher\ benefit\ program|monthly\ mambo\ voucher\ benefit|monthly\ mambo\ voucher\ benefits|monthly\ mambo\ voucher\ benefit\ program|monthly\ mambo\ voucher\ benefits\ program|monthly\ mambo\ voucher\ benefit\ plan|monthly\ mambo\ voucher\ benefits\ plan|free\ mambo\ voucher\ benefit\ plan|free\ mambo\ voucher\ benefits\ plan|mambo\ voucher\ benefit\ plan\ provided|mambo\ voucher\ benefits\ plan\ provided|mambo\ voucher\ benefit\ package\ provided|our\ mambo\ voucher\ benefits|mambo\-voucher\ benefit\ for\ staff|mambo\-voucher\ benefits\ for\ staff|mambo\-voucher\ benefit\ for\ employees|mambo\-voucher\ benefit\ for\ team|mambo\-voucher\ benefit\ for\ all\ employees|mambo\-voucher\ benefit\ for\ all\ staff|mambo\ voucher\ benefit\ for\ contractors|mambo\ voucher\ benefits\ for\ contractors|mambo\ voucher\ benefit\ scheme|mambo\ voucher\ benefits\ scheme|a\ mambo\-voucher\-benefit|a\ mambo\-voucher\ benefit|a\ mambo\ voucher\-benefit|the\ mambo\-voucher\-benefit|the\ mambo\-voucher\ benefits|the\ mambo\ voucher\-benefits|the\ mambo\-voucher\-benefits|mambo\-voucher\ benefits\ programs|mambo\-voucher\-benefits\ programs|mambo\ voucher\-benefits\ programs|annual\ mambo\ voucher\ benefit|annual\ mambo\ voucher\ benefits|annual\ mambo\ voucher\ benefit\ program|annual\ mambo\ voucher\ benefit\ plan|mambo\ voucher\ benefit\ for\ interns|mambo\ voucher\ benefits\ for\ interns|mambo\ voucher\ benefit\ program\ for\ interns|generous\ mambo\ voucher\ benefit|generous\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ for\ you|mambo\ voucher\ benefits\ for\ you|with\ a\ mambo\ voucher\ benefit|with\ a\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ program\ for\ team|mambo\ voucher\ benefits\ program\ for\ team|mambo\ voucher\ benefit\ plan\ for\ team|mambo\ voucher\ benefits\ plan\ for\ team|mambo\ voucher\ benefit\ program\ for\ the\ team|mambo\ voucher\ benefit\ plan\ for\ the\ team|mambo\ voucher\ benefit\ program\ for\ our\ team|mambo\ voucher\ benefit\ plan\ for\ our\ team|mambo\ voucher\ benefit\ package\ for\ team|mambo\ voucher\ benefits\ package\ for\ team|mambo\ voucher\ benefit\ programs\ for\ team|mambo\ voucher\ benefit\ plans\ for\ team|mambo\ voucher\ benefit\ for\ new\ hires|mambo\ voucher\ benefits\ for\ new\ hires|mambo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ mambo\ voucher\ benefit|quarterly\ mambo\ voucher\ benefits|quarterly\ mambo\ voucher\ benefit\ program|quarterly\ mambo\ voucher\ benefit\ plan|mambo\ vouchers\ benefit|mambo\ vouchers\ benefits|mambo\ voucher\ benefit\ monthly|mambo\ voucher\ benefits\ monthly|wellness\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\.\.\.|mambo\ voucher\ benefit\ program\ for\ all\ employees|mambo\ voucher\ benefit\ plan\ for\ all\ staff|mambo\ voucher\ benefit\ package\ for\ employees|mambo\ voucher\ benefit\ program\ for\ contractors|mambo\ voucher\ benefit\ scheme\ for\ employees|mambo\ voucher\ benefit\ for\ all\ team\ members|mambo\ voucher\ benefit\ available\ for\ employees|mambo\ voucher\ benefit\ included\ for\ staff|mambo\ voucher\ benefit\ stipend|mambo\ voucher\ benefit\ of\ \$100|mambo\ voucher\ benefits\ program\ for\ all\ employees|mambo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ mambo\ voucher\ benefit|free\ monthly\ mambo\ voucher\ benefits|monthly\ free\ mambo\ voucher\ benefit|free\ weekly\ mambo\ voucher\ benefit|free\ annual\ mambo\ voucher\ benefit|free\ quarterly\ mambo\ voucher\ benefit|weekly\ mambo\ voucher\ benefit|weekly\ mambo\ voucher\ benefits|daily\ mambo\ voucher\ benefit|daily\ mambo\ voucher\ benefits|generous\ mambo\ voucher\ benefit\ program|generous\ mambo\ voucher\ benefits\ program|generous\ mambo\ voucher\ benefit\ plan|generous\ mambo\ voucher\ benefit\ package|monthly\ mambo\ voucher\ benefit\ package|monthly\ mambo\ voucher\ benefits\ package|annual\ mambo\ voucher\ benefit\ package|quarterly\ mambo\ voucher\ benefit\ package|weekly\ mambo\ voucher\ benefit\ package|monthly\ mambo\ voucher\ stipend\ benefit|mambo\ voucher\ benefit\ entitlement|mambo\ voucher\ benefits\ entitlement|mambo\ voucher\ benefit\ offer|mambo\ voucher\ benefits\ offer|mambo\ voucher\ benefit\ perk|mambo\ voucher\ benefits\ perk|mambo\ voucher\ benefit\ available\ for\ staff|mambo\ voucher\ benefit\ \(included\)|mambo\ voucher\ benefits\ \(included\)|free\ mambo\ voucher\ benefit\ for\ staff|free\ mambo\ voucher\ benefits\ for\ staff|free\ mambo\ voucher\ benefit\ for\ employees|free\ mambo\ voucher\ benefits\ for\ employees|free\ mambo\ voucher\ benefit\ for\ team|free\ mambo\ voucher\ benefit\ for\ all\ staff|free\ mambo\ voucher\ benefit\ for\ our\ staff|free\ mambo\ voucher\ benefit\ for\ our\ team|our\ mambo\ voucher\ benefit\ program|our\ mambo\ voucher\ benefits\ program|our\ mambo\ voucher\ benefit\ plan|our\ mambo\ voucher\ benefits\ plan|our\ mambo\ voucher\ benefit\ package|our\ mambo\ voucher\ benefits\ package|your\ mambo\ voucher\ benefit\ program|your\ mambo\ voucher\ benefit\ plan|mambo\ voucher\ benefit\ for\ remote\ staff|mambo\ voucher\ benefits\ for\ remote\ staff|mambo\ voucher\ benefit\ for\ remote\ employees|mambo\ voucher\ benefits\ for\ remote\ employees|mambo\ voucher\ benefit\ for\ remote\ team|mambo\ voucher\ benefit\ for\ remote\ workers|mambo\ voucher\ benefit\ for\ remote\ team\ members|remote\ mambo\ voucher\ benefit|remote\ mambo\ voucher\ benefits|remote\ mambo\ voucher\ benefit\ program|mambo\ voucher\ benefit\ for\ hybrid\ staff|mambo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ for\ on\-site\ staff|staff\ mambo\ voucher\ benefit|staff\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ schemes|mambo\ voucher\ benefits\ schemes|mambo\ voucher\ benefit\ of\ \$50|mambo\ voucher\ benefits\ of\ \$50|mambo\ voucher\ benefit\ of\ \$25|mambo\ voucher\ benefit\ of\ \$200|monthly\ free\ mambo\ voucher\ benefits|free\ monthly\ mambo\ voucher\ benefit\ program|with\ mambo\ voucher\ benefits|with\ the\ mambo\ voucher\ benefit|with\ the\ mambo\ voucher\ benefits|our\ mambo\ voucher\ benefit\ for\ staff|our\ mambo\ voucher\ benefits\ for\ staff|our\ mambo\ voucher\ benefit\ for\ employees|our\ mambo\ voucher\ benefit\ for\ team|your\ mambo\ voucher\ benefit\ for\ staff|mambo\ voucher\ benefits\ provided|mambo\ voucher\ benefit\ provided\ for\ staff|weekly\ mambo\ voucher\ benefit\ program|weekly\ mambo\ voucher\ benefits\ program|weekly\ mambo\ voucher\ benefit\ plan|daily\ mambo\ voucher\ benefit\ program|mambo\ voucher\ benefit\ for\ part\-timers|mambo\ voucher\ benefits\ for\ part\-timers|mambo\ voucher\ benefit\ for\ part\-time\ staff|mambo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ mambo\ voucher\ benefit|complimentary\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ for\ vendors|mambo\ voucher\ benefits\ for\ vendors|mambo\ voucher\ benefit\ onsite|mambo\ voucher\ benefits\ onsite|mambo\ voucher\ benefit\ on\-site|mambo\ voucher\ benefit\ for\ seasonal\ staff|mambo\ voucher\ benefits\ for\ seasonal\ staff|mambo\ voucher\ benefit\ for\ temporary\ staff|mambo\ voucher\ benefits\ for\ temporary\ staff|mambo\ voucher\ benefit\ for\ contract\ staff|mambo\ voucher\ benefits\ for\ contract\ staff|mambo\ voucher\ benefits\ for\ on\-site\ staff|mambo\ voucher\ benefits\ for\ on\-site\ employees|mambo\ voucher\ benefits\ for\ hybrid\ staff|mambo\ voucher\ benefits\ for\ hybrid\ employees|mambo\ voucher\ benefit\ for\ hybrid\ team|mambo\ voucher\ benefits\ for\ hybrid\ team|mambo\ voucher\ benefits\ for\ remote\ workers|mambo\ voucher\ benefit\ for\ on\-site\ team|mambo\ voucher\ benefits\ for\ on\-site\ team|mambo\ voucher\ benefit\ for\ on\-site\ workers|mambo\ voucher\ benefits\ for\ on\-site\ workers|mambo\ voucher\ benefit\ included\ for\ everyone|mambo\ voucher\ benefits\ included\ for\ everyone|mambo\ voucher\ benefit\ \(free\)|mambo\ voucher\ benefits\ \(free\)|mambo\ voucher\ benefit\ for\ seasonal\ employees|mambo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ mambo\ voucher\ benefit|temporary\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ for\ seasonal\ workers|mambo\ voucher\ benefits\ for\ seasonal\ workers|mambo\ voucher\ benefit\ for\ contract\ workers|mambo\ voucher\ benefits\ for\ contract\ workers|mambo\ voucher\ benefit\ for\ hybrid\ workers|mambo\ voucher\ benefits\ for\ hybrid\ workers|mambo\ voucher\ benefit\ options|mambo\ voucher\ benefits\ options|mambo\ voucher\ benefit\ option|mambo\ voucher\ benefit\ for\ volunteers|mambo\ voucher\ benefits\ for\ volunteers|mambo\ voucher\ benefits\?|mambo\ voucher\ benefits:|mambo\ voucher\ benefits\.|mambo\ voucher\ benefits!|mambo\ voucher\ benefits\)|mambo\ voucher\ benefit\ included\ for\ all|employees\ mambo\ voucher\ benefit|employees\ mambo\ voucher\ benefits|a\ mambo\ voucher\ benefit\ for\ employees|a\ mambo\ voucher\ benefit\ for\ staff|the\ mambo\ voucher\ benefit\ for\ employees|the\ mambo\ voucher\ benefit\ for\ staff|mambo\ voucher\ benefit\ for\ the\ whole\ team|mambo\ voucher\ benefits\ for\ the\ whole\ team|mambo\ voucher\ benefit\ for\ everybody|mambo\ voucher\ benefits\ for\ everybody|paid\ mambo\ voucher\ benefit|paid\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ reimbursement|mambo\ voucher\ benefits\ reimbursement|mambo\ voucher\ benefit\ for\ new\ staff|mambo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ mambo\ voucher\ benefit|includes\ generous\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ for\ new\ employees|mambo\ voucher\ benefits\ for\ new\ employees|mambo\ voucher\ benefit\ for\ all|mambo\ voucher\ benefits\ for\ all|mambo\ voucher\ benefit\ for\ the\ staff|mambo\ voucher\ benefits\ for\ the\ staff|mambo\ voucher\ benefit\ for\ the\ employees|mambo\ voucher\ benefits\ for\ the\ employees|mambo\ voucher\ benefit\ for\ people|mambo\ voucher\ benefits\ for\ people|mambo\ voucher\ benefit\ for\ the\ office|mambo\ voucher\ benefits\ for\ the\ office|offers\ mambo\ voucher\ benefit|offers\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ at\ no\ cost|mambo\ voucher\ benefits\ at\ no\ cost|mambo\ voucher\ benefit\ annually|mambo\ voucher\ benefits\ annually|mambo\ voucher\ benefit\ yearly|mambo\ voucher\ benefits\ yearly|mambo\ voucher\ benefit\ for\ staff\ members|mambo\ voucher\ benefits\ for\ staff\ members|mambo\ voucher\ benefit\ of\ \$75|mambo\ voucher\ benefit\ of\ \$150|mambo\ voucher\ benefit\ of\ \$1000|yearly\ mambo\ voucher\ benefit|yearly\ mambo\ voucher\ benefits|we\ offer\ a\ mambo\ voucher\ benefit|we\ offer\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ applies|mambo\ voucher\ benefits\ apply|mambo\ voucher\ benefit\ eligibility|mambo\ voucher\ benefits\ eligibility|mambo\ voucher\ benefit\ for\ freelancers|mambo\ voucher\ benefits\ for\ freelancers|mambo\ voucher\ benefit\ for\ gig\ workers|mambo\ voucher\ benefit\ for\ shift\ workers|mambo\ voucher\ benefit\ for\ night\ staff|mambo\ voucher\ benefit\ for\ weekend\ staff|mambo\ voucher\ benefit\ for\ hourly\ staff|mambo\ voucher\ benefit\ for\ managers|mambo\ voucher\ benefit\ for\ directors|mambo\ voucher\ benefit\ for\ drivers|mambo\ voucher\ benefit\ for\ nurses|mambo\ voucher\ benefit\ for\ trainees|mambo\ voucher\ benefit\ for\ part\-time\ workers|mambo\ voucher\ benefits\ for\ part\-time\ workers|mambo\ voucher\ benefit\ for\ full\-time\ workers|mambo\ voucher\ benefits\ for\ full\-time\ workers|mambo\ voucher\ benefit\ for\ our\ contractors|mambo\ voucher\ benefits\ for\ our\ contractors|mambo\ voucher\ benefit\ of\ \$250|mambo\ voucher\ benefit\ of\ \$300|mambo\ voucher\ benefit\ worth\ \$100|mambo\ voucher\ benefit\ worth\ \$500|mambo\ voucher\ benefit\ up\ to\ \$100|mambo\ voucher\ benefits\ up\ to\ \$100|mambo\ voucher\ benefit\ \(monthly\)|mambo\ voucher\ benefits\ \(monthly\)|mambo\ voucher\ benefit\ \(remote\)|mambo\ voucher\ benefit\ \(for\ employees\)|mambo\ voucher\ benefit\ subsidy|mambo\ voucher\ benefit\ discount|mambo\ voucher\ benefit\ voucher|subsidized\ mambo\ voucher\ benefit|subsidized\ mambo\ voucher\ benefits|company\ mambo\ voucher\ benefit|company\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ –\ program|mambo\ voucher\ benefit\ –\ included|mambo\ voucher\ benefit!!|mambo\ voucher\ benefits!!|mambo\ voucher\ benefit!\?|mambo\ voucher\ benefit\ for\ students|mambo\ voucher\ benefits\ for\ students|mambo\ voucher\ benefit\ for\ learners|mambo\ voucher\ benefits\ for\ learners|mambo\ voucher\ benefit\ for\ pupils|mambo\ voucher\ benefit\ for\ teachers|mambo\ voucher\ benefit\ for\ parents|mambo\ voucher\ benefit\ for\ graduates|mambo\ voucher\ benefit\ for\ alumni|mambo\ voucher\ benefit\ for\ a\ student|student\ mambo\ voucher\ benefit|student\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ credit|mambo\ voucher\ benefits\ credit|mambo\ voucher\ benefit\ credits|mambo\ voucher\ benefit\ worth\ \$250|mambo\ voucher\ benefits\ worth\ \$250|mambo\ voucher\ benefit\ worth\ \$50|mambo\ voucher\ benefit\ worth\ \$200|mambo\ voucher\ benefit\ worth\ \$75|mambo\ voucher\ benefit\ worth\ \$150|mambo\ voucher\ benefit\ of\ \$500|mambo\ voucher\ benefits\ of\ \$500|mambo\ voucher\ benefit\ up\ to\ \$250|mambo\ voucher\ benefits\ up\ to\ \$250|mambo\ voucher\ benefit\ allowance|mambo\ voucher\ benefits\ allowance|mambo\ voucher\ benefit\ cashback|mambo\ voucher\ benefit\ rebate|mambo\ voucher\ benefit\ refund|mambo\ voucher\ benefit\-programs|mambo\ voucher\ benefits\-programs|mambo\ voucher\ benefit\-plans|mambo\ voucher\ benefit\-packages|mambo\ voucher\ benefit–program|mambo\ voucher\ benefit–programs|mambo\ voucher\ benefit–plan|mambo\ voucher\ benefit–plans|mambo\ voucher\ benefit–package|mambo\ voucher\ benefit–packages|mambo\ voucher\ benefits–program|mambo\ voucher\ benefits–programs|mambo\ voucher\ benefit—program|mambo\ voucher\ benefit—programs|mambo\ voucher\ benefit—plan|mambo\ voucher\ benefit—package|mambo\ voucher\ benefit\ \(staff\)|mambo\ voucher\ benefits\ \(staff\)|mambo\ voucher\ benefit\ \(employees\)|mambo\ voucher\ benefit\ \(team\)|mambo\ voucher\ benefit\ \(all\ staff\)|mambo\ voucher\ benefit\ \(everyone\)|mambo\ voucher\ benefit\ \(for\ staff\)|no\ mambo\ voucher\ benefit|no\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ policy|mambo\ voucher\ benefits\ policy|mambo\ voucher\ benefit\ policies|mambo\ voucher\ benefits–plan|mambo\ voucher\ benefits–plans|mambo\ voucher\ benefits–package|mambo\ voucher\ benefits–packages|mambo\ voucher\ benefits—program|mambo\ voucher\ benefits—programs|mambo\ voucher\ benefits—plan|mambo\ voucher\ benefits—plans|mambo\ voucher\ benefits—package|mambo\ voucher\ benefits—packages|mambo\ voucher\ benefit—plans|mambo\ voucher\ benefit—packages|mambo\ voucher\ benefit\-perk|mambo\ voucher\ benefit\-perks|mambo\ voucher\ benefits\-perk|mambo\ voucher\ benefit\-scheme|mambo\ voucher\ benefit\-schemes|mambo\ voucher\ benefit\-option|mambo\ voucher\ benefit\-options|mambo\ voucher\ benefit\-policy|mambo\ voucher\ benefit\-policies|mambo\ voucher\ benefit\-entitlement|mambo\ voucher\ benefit\-reimbursement|mambo\ voucher\ benefit\-stipend|mambo\ voucher\ benefit\-allowance|a\ mambo\ voucher\ benefit\ plan|a\ mambo\ voucher\ benefit\ plans|a\ mambo\ voucher\ benefit\ package|a\ mambo\ voucher\ benefit\ packages|a\ mambo\ voucher\ benefits\ plan|a\ mambo\ voucher\ benefits\ package|a\ mambo\ voucher\ benefit\ perk|a\ mambo\ voucher\ benefit\ scheme|a\ mambo\ voucher\ benefit\ policy|the\ mambo\ voucher\ benefit\ plan|the\ mambo\ voucher\ benefit\ package|the\ mambo\ voucher\ benefits\ plan|the\ mambo\ voucher\ benefits\ package|the\ mambo\ voucher\ benefit\ perk|the\ mambo\ voucher\ benefit\ scheme|mambo\ voucher\ benefit\ today|mambo\ voucher\ benefits\ today|mambo\ voucher\ benefit\ now|mambo\ voucher\ benefits\ now|mambo\ voucher\ benefit\ plan\ today|mambo\ voucher\ benefit\ program\ today|mambo\ voucher\ benefit\ of\ \$400|mambo\ voucher\ benefits\ of\ \$400|mambo\ voucher\ benefit\ worth\ \$400|mambo\ voucher\ benefits\ worth\ \$400|mambo\ voucher\ benefit\ up\ to\ \$400|mambo\ voucher\ benefits\ up\ to\ \$400|mambo\ voucher\ benefit\ of\ \$600|mambo\ voucher\ benefits\ of\ \$600|mambo\ voucher\ benefit\ worth\ \$600|mambo\ voucher\ benefits\ worth\ \$600|mambo\ voucher\ benefit\ up\ to\ \$600|mambo\ voucher\ benefits\ up\ to\ \$600|mambo\ voucher\ benefit\ of\ \$800|mambo\ voucher\ benefits\ of\ \$800|mambo\ voucher\ benefit\ worth\ \$800|mambo\ voucher\ benefits\ worth\ \$800|mambo\ voucher\ benefit\ up\ to\ \$800|mambo\ voucher\ benefits\ up\ to\ \$800|mambo\ voucher\ benefit\ for\ dads|mambo\ voucher\ benefits\ for\ dads|mambo\ voucher\ benefit\ for\ fathers|mambo\ voucher\ benefits\ for\ fathers|mambo\ voucher\ benefits\ for\ parents|mambo\ voucher\ benefit\ for\ crew|mambo\ voucher\ benefits\ for\ crew|mambo\ voucher\ benefit\ for\ aides|mambo\ voucher\ benefits\ for\ aides|mambo\ voucher\ benefit\ for\ temps|mambo\ voucher\ benefits\ for\ temps|mambo\ voucher\ benefit\ for\ helpers|mambo\ voucher\ benefits\ for\ helpers|mambo\ voucher\ benefit\ for\ apprentices|mambo\ voucher\ benefits\ for\ apprentices|mambo\ voucher\ benefit\ for\ applicants|mambo\ voucher\ benefits\ for\ applicants|mambo\ voucher\ benefit\ for\ candidates|mambo\ voucher\ benefits\ for\ candidates|mambo\ voucher\ benefit\ for\ executives|mambo\ voucher\ benefits\ for\ executives|mambo\ voucher\ benefit\ bonus|mambo\ voucher\ benefits\ bonus|mambo\ voucher\ benefit\ grant|mambo\ voucher\ benefits\ grant|mambo\ voucher\ benefit\ points|mambo\ voucher\ benefits\ points|mambo\ voucher\ benefit\ reward|mambo\ voucher\ benefits\ reward|mambo\ voucher\ benefit\ coverage|mambo\ voucher\ benefits\ coverage|mambo\ voucher\ benefit\ fund|mambo\ voucher\ benefits\ fund|mambo\ voucher\ benefit\ support|mambo\ voucher\ benefits\ support|additional\ mambo\ voucher\ benefit|additional\ mambo\ voucher\ benefits|extra\ mambo\ voucher\ benefit|extra\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ \$400|mambo\ voucher\ benefits\ \$400|mambo\ voucher\ benefit\ \$600|mambo\ voucher\ benefits\ \$600|mambo\ voucher\ benefit\ \$800|mambo\ voucher\ benefits\ \$800|mambo\ voucher\ benefit\ \$900|mambo\ voucher\ benefits\ \$900|mambo\ voucher\ benefit\ of\ \$900|mambo\ voucher\ benefits\ of\ \$900|mambo\ voucher\ benefit\ worth\ \$900|mambo\ voucher\ benefits\ worth\ \$900|mambo\ voucher\ benefit\ up\ to\ \$900|mambo\ voucher\ benefits\ up\ to\ \$900|mambo\ voucher\ benefit\ for\ moms|mambo\ voucher\ benefits\ for\ moms|mambo\ voucher\ benefit\ for\ mothers|mambo\ voucher\ benefits\ for\ mothers|mambo\ voucher\ benefit\ for\ kids|mambo\ voucher\ benefits\ for\ kids|mambo\ voucher\ benefit\ for\ children|mambo\ voucher\ benefits\ for\ children|mambo\ voucher\ benefit\ for\ seniors|mambo\ voucher\ benefits\ for\ seniors|mambo\ voucher\ benefit\ for\ retirees|mambo\ voucher\ benefits\ for\ retirees|mambo\ voucher\ benefit\ for\ veterans|mambo\ voucher\ benefits\ for\ veterans|mambo\ voucher\ benefit\ for\ spouses|mambo\ voucher\ benefits\ for\ spouses|mambo\ voucher\ benefit\ for\ partners|mambo\ voucher\ benefits\ for\ partners|mambo\ voucher\ benefit\ for\ families|mambo\ voucher\ benefits\ for\ families|mambo\ voucher\ benefit\ for\ dependents|mambo\ voucher\ benefits\ for\ dependents|mambo\ voucher\ benefit\ card|mambo\ voucher\ benefits\ card|mambo\ voucher\ benefit\ pass|mambo\ voucher\ benefits\ pass|mambo\ voucher\ benefit\ access|mambo\ voucher\ benefits\ access|mambo\ voucher\ benefit\ entry|mambo\ voucher\ benefits\ entry|mambo\ voucher\ benefit\ \$1000|mambo\ voucher\ benefits\ \$1000|mambo\ voucher\ benefit\ worth\ \$1000|mambo\ voucher\ benefits\ worth\ \$1000|mambo\ voucher\ benefit\ up\ to\ \$1000|mambo\ voucher\ benefits\ up\ to\ \$1000|mambo\ voucher\ benefit\ \$125|mambo\ voucher\ benefits\ \$125|mambo\ voucher\ benefit\ \$175|mambo\ voucher\ benefits\ \$175|mambo\ voucher\ benefit\ for\ grandparents|mambo\ voucher\ benefits\ for\ grandparents|mambo\ voucher\ benefit\ for\ toddlers|mambo\ voucher\ benefits\ for\ toddlers|mambo\ voucher\ benefit\ for\ infants|mambo\ voucher\ benefits\ for\ infants|mambo\ voucher\ benefit\ for\ babies|mambo\ voucher\ benefits\ for\ babies|mambo\ voucher\ benefit\ for\ teens|mambo\ voucher\ benefits\ for\ teens|mambo\ voucher\ benefit\ for\ teenagers|mambo\ voucher\ benefits\ for\ teenagers|mambo\ voucher\ benefit\ for\ adults|mambo\ voucher\ benefits\ for\ adults|mambo\ voucher\ benefit\ for\ women|mambo\ voucher\ benefits\ for\ women|mambo\ voucher\ benefit\ for\ men|mambo\ voucher\ benefits\ for\ men|mambo\ voucher\ benefit\ for\ girls|mambo\ voucher\ benefits\ for\ girls|mambo\ voucher\ benefit\ for\ boys|mambo\ voucher\ benefits\ for\ boys|mambo\ voucher\ benefit\ ticket|mambo\ voucher\ benefits\ ticket|mambo\ voucher\ benefits\ voucher|mambo\ voucher\ benefit\ membership|mambo\ voucher\ benefits\ membership|mambo\ voucher\ benefit\ subscription|mambo\ voucher\ benefits\ subscription|mambo\ voucher\ benefit\ \$1500|mambo\ voucher\ benefits\ \$1500|mambo\ voucher\ benefit\ worth\ \$1500|mambo\ voucher\ benefits\ worth\ \$1500|mambo\ voucher\ benefit\ up\ to\ \$1500|mambo\ voucher\ benefits\ up\ to\ \$1500|mambo\ voucher\ benefit\ \$225|mambo\ voucher\ benefits\ \$225|mambo\ voucher\ benefit\ \$275|mambo\ voucher\ benefits\ \$275|mambo\ voucher\ benefit\ is\ included|mambo\ voucher\ benefits\ are\ included|mambo\ voucher\ benefit\ is\ provided|mambo\ voucher\ benefits\ are\ provided|mambo\ voucher\ benefit\ \-\ included|mambo\ voucher\ benefits\ \-\ included|mambo\ voucher\ benefit\ \-\ provided|mambo\ voucher\ benefits\ \-\ provided|a\ monthly\ mambo\ voucher\ benefit|a\ monthly\ mambo\ voucher\ benefits|the\ monthly\ mambo\ voucher\ benefit|mambo\ voucher\ benefit\ per\ month|mambo\ voucher\ benefits\ per\ month|mambo\ voucher\ benefit\ per\ year|mambo\ voucher\ benefits\ per\ year|mambo\ voucher\ benefit\ \(worth\ \$100\)|mambo\ voucher\ benefits\ \(worth\ \$100\)|mambo\ voucher\ benefit\ \&\ more|mambo\ voucher\ benefits\ \&\ more|mambo\ voucher\ benefit\ from\ day\ one|mambo\ voucher\ benefits\ from\ day\ one|mambo\ voucher\ benefit\ for\ every\ employee|mambo\ voucher\ benefits\ for\ every\ employee|mambo\ voucher\ benefit\ for\ each\ employee|mambo\ voucher\ benefits\ for\ each\ employee|mambo\ voucher\ benefit\ for\ every\ worker|mambo\ voucher\ benefits\ for\ every\ worker|mambo\ voucher\ benefit\ for\ each\ worker|mambo\ voucher\ benefits\ for\ each\ worker|mambo\ voucher\ benefit\ for\ employee|mambo\ voucher\ benefits\ for\ employee|mambo\ voucher\ benefit\ for\ worker|mambo\ voucher\ benefits\ for\ worker|mambo\ voucher\ benefit\ for\ all\ the\ staff|mambo\ voucher\ benefits\ for\ all\ the\ staff|mambo\ voucher\ benefit\ for\ all\ the\ employees|mambo\ voucher\ benefits\ for\ all\ the\ employees|mambo\ voucher\ benefit\ perks|mambo\ voucher\ benefits\ perks|mambo\ voucher\ benefit\ weekly|mambo\ voucher\ benefits\ weekly|mambo\ voucher\ benefit\ \$700|mambo\ voucher\ benefits\ \$700|mambo\ voucher\ benefit\ \$500|mambo\ voucher\ benefits\ \$500|mambo\ voucher\ benefit\ worth\ \$950|mambo\ voucher\ benefits\ worth\ \$950|mambo\ voucher\ benefit\ worth\ \$700|mambo\ voucher\ benefits\ worth\ \$700|mambo\ voucher\ benefit\ up\ to\ \$700|mambo\ voucher\ benefits\ up\ to\ \$700|mambo\ voucher\ benefit\ for\ sons|mambo\ voucher\ benefits\ for\ sons|mambo\ voucher\ benefit\ for\ daughters|mambo\ voucher\ benefits\ for\ daughters|mambo\ voucher\ benefit\ for\ siblings|mambo\ voucher\ benefits\ for\ siblings|mambo\ voucher\ benefit\ for\ brothers|mambo\ voucher\ benefits\ for\ brothers|mambo\ voucher\ benefit\ for\ sisters|mambo\ voucher\ benefits\ for\ sisters|mambo\ voucher\ benefit\ for\ husbands|mambo\ voucher\ benefits\ for\ husbands|mambo\ voucher\ benefit\ for\ wives|mambo\ voucher\ benefits\ for\ wives|mambo\ voucher\ benefit\ for\ grandchildren|mambo\ voucher\ benefits\ for\ grandchildren|mambo\ voucher\ benefit\ for\ nieces|mambo\ voucher\ benefits\ for\ nieces|mambo\ voucher\ benefit\ for\ nephews|mambo\ voucher\ benefits\ for\ nephews|mambo\ voucher\ benefit\ for\ uncles|mambo\ voucher\ benefits\ for\ uncles|mambo\ voucher\ benefit\ for\ aunts|mambo\ voucher\ benefits\ for\ aunts|mambo\ voucher\ benefit\ for\ cousins|mambo\ voucher\ benefits\ for\ cousins|mambo\ voucher\ benefit\ wallet|mambo\ voucher\ benefits\ wallet|mambo\ voucher\ benefit\ gift|mambo\ voucher\ benefits\ gift|mambo\ voucher\ benefit\ coupon|mambo\ voucher\ benefits\ coupon|mambo\ voucher\ benefit\ deal|mambo\ voucher\ benefits\ deal|mambo\ voucher\ benefit\ credit\ card|mambo\ voucher\ benefits\ credit\ card|mambo\ voucher\ benefit\ gift\ card|mambo\ voucher\ benefits\ gift\ card|mambo\ voucher\ benefit\ \$2000|mambo\ voucher\ benefits\ \$2000|mambo\ voucher\ benefit\ worth\ \$2000|mambo\ voucher\ benefits\ worth\ \$2000|mambo\ voucher\ benefit\ up\ to\ \$2000|mambo\ voucher\ benefits\ up\ to\ \$2000|mambo\ voucher\ benefit\ \$325|mambo\ voucher\ benefits\ \$325|mambo\ voucher\ benefit\ \$375|mambo\ voucher\ benefits\ \$375|mambo\ voucher\ benefit…|mambo\ voucher\ benefits…|mambo\ voucher\ benefit\ …|mambo\ voucher\ benefits\ …|mambo\ voucher\ benefit\-|mambo\ voucher\ benefits\-|mambo\ voucher\ benefit\ \-|mambo\ voucher\ benefits\ \-|mambo\ voucher\ benefit–|mambo\ voucher\ benefits–|mambo\ voucher\ benefit—|mambo\ voucher\ benefits—|mambo\ voucher\ benefit\ wallet\ for\ employees|mambo\ voucher\ benefits\ wallet\ for\ employees|mambo\ voucher\ benefit\ wallet\ for\ staff|mambo\ voucher\ benefits\ wallet\ for\ staff|mambo\ voucher\ benefit\ for\ in\-laws|mambo\ voucher\ benefits\ for\ in\-laws|mambo\ voucher\ benefit\ for\ stepchildren|mambo\ voucher\ benefits\ for\ stepchildren|mambo\ voucher\ benefit\ for\ stepkids|mambo\ voucher\ benefits\ for\ stepkids|mambo\ voucher\ benefit\ for\ foster\ children|mambo\ voucher\ benefits\ for\ foster\ children|mambo\ voucher\ benefit\ for\ adopted\ children|mambo\ voucher\ benefits\ for\ adopted\ children|mambo\ voucher\ benefit\ for\ godchildren|mambo\ voucher\ benefits\ for\ godchildren|mambo\ voucher\ benefit\ for\ grandsons|mambo\ voucher\ benefits\ for\ grandsons|mambo\ voucher\ benefit\ for\ granddaughters|mambo\ voucher\ benefits\ for\ granddaughters|mambo\ voucher\ benefit\ for\ great\-grandchildren|mambo\ voucher\ benefits\ for\ great\-grandchildren|mambo\ voucher\ benefit\ for\ parents\-in\-law|mambo\ voucher\ benefits\ for\ parents\-in\-law|mambo\ voucher\ benefit\ for\ mothers\-in\-law|mambo\ voucher\ benefits\ for\ mothers\-in\-law|mambo\ voucher\ benefit\ for\ fathers\-in\-law|mambo\ voucher\ benefits\ for\ fathers\-in\-law|mambo\ voucher\ benefit\ for\ sisters\-in\-law|mambo\ voucher\ benefits\ for\ sisters\-in\-law|mambo\ voucher\ benefit\ for\ brothers\-in\-law|mambo\ voucher\ benefits\ for\ brothers\-in\-law|mambo\ voucher\ benefit\ check|mambo\ voucher\ benefits\ check|mambo\ voucher\ benefit\ payout|mambo\ voucher\ benefits\ payout|mambo\ voucher\ benefit\ app|mambo\ voucher\ benefits\ app|mambo\ voucher\ benefit\ portal|mambo\ voucher\ benefits\ portal|mambo\ voucher\ benefit\ account|mambo\ voucher\ benefits\ account|mambo\ voucher\ benefit\ balance|mambo\ voucher\ benefits\ balance|mambo\ voucher\ benefit\ \$2500|mambo\ voucher\ benefits\ \$2500|mambo\ voucher\ benefit\ worth\ \$2500|mambo\ voucher\ benefits\ worth\ \$2500|mambo\ voucher\ benefit\ up\ to\ \$2500|mambo\ voucher\ benefits\ up\ to\ \$2500|mambo\ voucher\ benefit\ \$100|mambo\ voucher\ benefits\ \$100|mambo\ voucher\ benefit\ \$425|mambo\ voucher\ benefits\ \$425|mambo\ voucher\ benefit\ \$475|mambo\ voucher\ benefits\ \$475|mambo\ voucher\ benefit\ each\ month|mambo\ voucher\ benefits\ each\ month|mambo\ voucher\ benefit\ every\ month|mambo\ voucher\ benefits\ every\ month|mambo\ voucher\ benefit\ each\ year|mambo\ voucher\ benefits\ each\ year|mambo\ voucher\ benefit\ every\ year|mambo\ voucher\ benefits\ every\ year|mambo\ voucher\ benefit\ each\ week|mambo\ voucher\ benefits\ each\ week|mambo\ voucher\ benefit\ every\ week|mambo\ voucher\ benefits\ every\ week|mambo\ voucher\ benefit\ each\ day|mambo\ voucher\ benefits\ each\ day|mambo\ voucher\ benefit\ every\ day|mambo\ voucher\ benefits\ every\ day|mambo\ voucher\ benefit\ per\ week|mambo\ voucher\ benefits\ per\ week|mambo\ voucher\ benefit\ per\ day|mambo\ voucher\ benefits\ per\ day|mambo\ voucher\ benefit;|mambo\ voucher\ benefits;|mambo\ voucher\ benefit,|mambo\ voucher\ benefits,|mambo\ voucher\ benefit\ check\ for\ employees|mambo\ voucher\ benefits\ check\ for\ employees|mambo\ voucher\ benefit\ account\ for\ staff|mambo\ voucher\ benefits\ account\ for\ staff|free\ mambo\ voucher\ benefits\ for\ all\ staff|free\ mambo\ voucher\ benefit\ for\ all\ employees|free\ mambo\ voucher\ benefits\ for\ all\ employees|free\ mambo\ voucher\ benefits\ for\ team|free\ mambo\ voucher\ benefit\ for\ volunteers|free\ mambo\ voucher\ benefits\ for\ volunteers|free\ mambo\ voucher\ benefit\ for\ workers|free\ mambo\ voucher\ benefits\ for\ workers|free\ mambo\ voucher\ benefit\ for\ everyone|free\ mambo\ voucher\ benefits\ for\ everyone|free\ mambo\ voucher\ benefit\ for\ team\ members|free\ mambo\ voucher\ benefits\ for\ team\ members|free\ mambo\ voucher\ benefit\ for\ colleagues|free\ mambo\ voucher\ benefits\ for\ colleagues|includes\ mambo\ voucher\ benefit\ for\ staff|includes\ mambo\ voucher\ benefits\ for\ staff|includes\ mambo\ voucher\ benefit\ for\ employees|includes\ mambo\ voucher\ benefits\ for\ employees|includes\ mambo\ voucher\ benefit\ for\ all\ staff|includes\ mambo\ voucher\ benefits\ for\ all\ staff|includes\ mambo\ voucher\ benefit\ for\ all\ employees|includes\ mambo\ voucher\ benefits\ for\ all\ employees|includes\ mambo\ voucher\ benefit\ for\ team|includes\ mambo\ voucher\ benefits\ for\ team|includes\ mambo\ voucher\ benefit\ for\ volunteers|includes\ mambo\ voucher\ benefits\ for\ volunteers|includes\ mambo\ voucher\ benefit\ for\ workers|includes\ mambo\ voucher\ benefits\ for\ workers|includes\ mambo\ voucher\ benefit\ for\ everyone|includes\ mambo\ voucher\ benefits\ for\ everyone|includes\ mambo\ voucher\ benefit\ for\ team\ members|includes\ mambo\ voucher\ benefits\ for\ team\ members|includes\ mambo\ voucher\ benefit\ for\ colleagues|includes\ mambo\ voucher\ benefits\ for\ colleagues|with\ mambo\ voucher\ benefit\ for\ staff|with\ mambo\ voucher\ benefits\ for\ staff|with\ mambo\ voucher\ benefit\ for\ employees|with\ mambo\ voucher\ benefits\ for\ employees|with\ mambo\ voucher\ benefit\ for\ all\ staff|with\ mambo\ voucher\ benefits\ for\ all\ staff|with\ mambo\ voucher\ benefit\ for\ all\ employees|with\ mambo\ voucher\ benefits\ for\ all\ employees|with\ mambo\ voucher\ benefit\ for\ team|with\ mambo\ voucher\ benefits\ for\ team|with\ mambo\ voucher\ benefit\ for\ volunteers|with\ mambo\ voucher\ benefits\ for\ volunteers|with\ mambo\ voucher\ benefit\ for\ workers|with\ mambo\ voucher\ benefits\ for\ workers|with\ mambo\ voucher\ benefit\ for\ everyone|with\ mambo\ voucher\ benefits\ for\ everyone|with\ mambo\ voucher\ benefit\ for\ team\ members|with\ mambo\ voucher\ benefits\ for\ team\ members|with\ mambo\ voucher\ benefit\ for\ colleagues|with\ mambo\ voucher\ benefits\ for\ colleagues|our\ mambo\ voucher\ benefits\ for\ employees|our\ mambo\ voucher\ benefit\ for\ all\ staff|our\ mambo\ voucher\ benefits\ for\ all\ staff|our\ mambo\ voucher\ benefit\ for\ all\ employees|our\ mambo\ voucher\ benefits\ for\ all\ employees|our\ mambo\ voucher\ benefits\ for\ team|our\ mambo\ voucher\ benefit\ for\ volunteers|our\ mambo\ voucher\ benefits\ for\ volunteers|our\ mambo\ voucher\ benefit\ for\ workers|our\ mambo\ voucher\ benefits\ for\ workers|our\ mambo\ voucher\ benefit\ for\ everyone|our\ mambo\ voucher\ benefits\ for\ everyone|our\ mambo\ voucher\ benefit\ for\ team\ members|our\ mambo\ voucher\ benefits\ for\ team\ members|our\ mambo\ voucher\ benefit\ for\ colleagues|our\ mambo\ voucher\ benefits\ for\ colleagues|your\ mambo\ voucher\ benefits\ for\ staff|your\ mambo\ voucher\ benefit\ for\ employees|your\ mambo\ voucher\ benefits\ for\ employees|your\ mambo\ voucher\ benefit\ for\ all\ staff|your\ mambo\ voucher\ benefits\ for\ all\ staff|your\ mambo\ voucher\ benefit\ for\ all\ employees|your\ mambo\ voucher\ benefits\ for\ all\ employees|your\ mambo\ voucher\ benefit\ for\ team|your\ mambo\ voucher\ benefits\ for\ team|your\ mambo\ voucher\ benefit\ for\ volunteers|your\ mambo\ voucher\ benefits\ for\ volunteers|your\ mambo\ voucher\ benefit\ for\ workers|your\ mambo\ voucher\ benefits\ for\ workers|your\ mambo\ voucher\ benefit\ for\ everyone|your\ mambo\ voucher\ benefits\ for\ everyone|your\ mambo\ voucher\ benefit\ for\ team\ members|your\ mambo\ voucher\ benefits\ for\ team\ members|your\ mambo\ voucher\ benefit\ for\ colleagues|your\ mambo\ voucher\ benefits\ for\ colleagues|mambo\ voucher\ benefit\ for\ widows|mambo\ voucher\ benefits\ for\ widows|mambo\ voucher\ benefit\ for\ widowers|mambo\ voucher\ benefits\ for\ widowers|mambo\ voucher\ benefit\ for\ orphans|mambo\ voucher\ benefits\ for\ orphans|mambo\ voucher\ benefit\ for\ foster\ parents|mambo\ voucher\ benefits\ for\ foster\ parents|mambo\ voucher\ benefit\ for\ single\ parents|mambo\ voucher\ benefits\ for\ single\ parents|mambo\ voucher\ benefit\ for\ new\ parents|mambo\ voucher\ benefits\ for\ new\ parents|mambo\ voucher\ benefit\ for\ expecting\ mothers|mambo\ voucher\ benefits\ for\ expecting\ mothers|mambo\ voucher\ benefit\ for\ pregnant\ women|mambo\ voucher\ benefits\ for\ pregnant\ women|mambo\ voucher\ benefit\ helpline|mambo\ voucher\ benefits\ helpline|mambo\ voucher\ benefit\ hotline|mambo\ voucher\ benefits\ hotline|mambo\ voucher\ benefit\ center|mambo\ voucher\ benefits\ center|mambo\ voucher\ benefit\ centre|mambo\ voucher\ benefits\ centre|mambo\ voucher\ benefit\ office|mambo\ voucher\ benefits\ office|mambo\ voucher\ benefit\ desk|mambo\ voucher\ benefits\ desk|mambo\ voucher\ benefit\ line|mambo\ voucher\ benefits\ line|mambo\ voucher\ benefit\ \$3000|mambo\ voucher\ benefits\ \$3000|mambo\ voucher\ benefit\ worth\ \$3000|mambo\ voucher\ benefits\ worth\ \$3000|mambo\ voucher\ benefit\ up\ to\ \$3000|mambo\ voucher\ benefits\ up\ to\ \$3000|mambo\ voucher\ benefit\ \$525|mambo\ voucher\ benefits\ \$525|mambo\ voucher\ benefit\ \$575|mambo\ voucher\ benefits\ \$575|mambo\ voucher\ benefit\ twice\ a\ month|mambo\ voucher\ benefits\ twice\ a\ month|mambo\ voucher\ benefit\ twice\ a\ year|mambo\ voucher\ benefits\ twice\ a\ year|mambo\ voucher\ benefit\ once\ a\ month|mambo\ voucher\ benefits\ once\ a\ month|mambo\ voucher\ benefit\ once\ a\ year|mambo\ voucher\ benefits\ once\ a\ year|mambo\ voucher\ benefit\.\.|mambo\ voucher\ benefits\.\.|free\ mambo\-voucher\ benefit|free\ mambo\-voucher\ benefits|includes\ mambo\-voucher\ benefit|includes\ mambo\-voucher\ benefits|with\ mambo\-voucher\ benefit|with\ mambo\-voucher\ benefits|our\ mambo\-voucher\ benefit|our\ mambo\-voucher\ benefits|your\ mambo\-voucher\ benefit|your\ mambo\-voucher\ benefits|a\ mambo\-voucher\ benefits|the\ mambo\-voucher\ benefit|monthly\ mambo\-voucher\ benefit|monthly\ mambo\-voucher\ benefits|annual\ mambo\-voucher\ benefit|annual\ mambo\-voucher\ benefits|generous\ mambo\-voucher\ benefit|generous\ mambo\-voucher\ benefits|paid\ mambo\-voucher\ benefit|paid\ mambo\-voucher\ benefits|mambo\-voucher\ benefits\ for\ employees|mambo\-voucher\ benefits\ for\ all\ staff|mambo\-voucher\ benefits\ for\ all\ employees|mambo\-voucher\ benefits\ for\ team|mambo\-voucher\ benefit\ for\ volunteers|mambo\-voucher\ benefits\ for\ volunteers|mambo\-voucher\ benefit\ for\ workers|mambo\-voucher\ benefits\ for\ workers|mambo\-voucher\ benefit\ for\ everyone|mambo\-voucher\ benefits\ for\ everyone|mambo\-voucher\ benefit\ for\ team\ members|mambo\-voucher\ benefits\ for\ team\ members|mambo\-voucher\ benefit\ for\ colleagues|mambo\-voucher\ benefits\ for\ colleagues|mambo\-voucher\ benefit\ for\ contractors|mambo\-voucher\ benefits\ for\ contractors|mambo\-voucher\ benefit\ for\ interns|mambo\-voucher\ benefits\ for\ interns|mambo\-voucher\ benefit\ package|mambo\-voucher\ benefits\ package|mambo\-voucher\ benefit\ scheme|mambo\-voucher\ benefits\ scheme|mambo\-voucher\ benefit\ policy|mambo\-voucher\ benefits\ policy|mambo\-voucher\ benefit\ perk|mambo\-voucher\ benefits\ perk|mambo\-voucher\ benefit\ options|mambo\-voucher\ benefits\ options|mambo\ voucher\ benefit\ \$3500|mambo\ voucher\ benefits\ \$3500|mambo\ voucher\ benefit\ worth\ \$3500|mambo\ voucher\ benefits\ worth\ \$3500|mambo\ voucher\ benefit\ up\ to\ \$3500|mambo\ voucher\ benefits\ up\ to\ \$3500|mambo\ voucher\ benefit\ \$625|mambo\ voucher\ benefits\ \$625|mambo\ voucher\ benefit\ \$675|mambo\ voucher\ benefits\ \$675|mambo\ voucher\ benefit\ for\ stepparents|mambo\ voucher\ benefits\ for\ stepparents|mambo\ voucher\ benefit\ for\ stepmothers|mambo\ voucher\ benefits\ for\ stepmothers|mambo\ voucher\ benefit\ for\ stepfathers|mambo\ voucher\ benefits\ for\ stepfathers|mambo\ voucher\ benefit\ for\ godparents|mambo\ voucher\ benefits\ for\ godparents|mambo\ voucher\ benefit\ for\ godmothers|mambo\ voucher\ benefits\ for\ godmothers|mambo\ voucher\ benefit\ for\ godfathers|mambo\ voucher\ benefits\ for\ godfathers|mambo\ voucher\ benefit\ for\ boyfriends|mambo\ voucher\ benefits\ for\ boyfriends|mambo\ voucher\ benefit\ for\ girlfriends|mambo\ voucher\ benefits\ for\ girlfriends|mambo\ voucher\ benefit\ marketplace|mambo\ voucher\ benefits\ marketplace|mambo\ voucher\ benefit\ store|mambo\ voucher\ benefits\ store|mambo\ voucher\ benefit\ shop|mambo\ voucher\ benefits\ shop|mambo\ voucher\ benefit\ catalog|mambo\ voucher\ benefits\ catalog|mambo\ voucher\ benefit\ catalogue|mambo\ voucher\ benefits\ catalogue|mambo\ voucher\ benefit\ directory|mambo\ voucher\ benefits\ directory|mambo\ voucher\ benefit\ guide|mambo\ voucher\ benefits\ guide|mambo\ voucher\ benefit\ handbook|mambo\ voucher\ benefits\ handbook|mambo\ voucher\ benefit\ every\ other\ month|mambo\ voucher\ benefits\ every\ other\ month|mambo\ voucher\ benefit\ every\ other\ year|mambo\ voucher\ benefits\ every\ other\ year|mambo\ voucher\ benefit\ every\ other\ week|mambo\ voucher\ benefits\ every\ other\ week|mambo\ voucher\ benefit\ twice\ weekly|mambo\ voucher\ benefits\ twice\ weekly|mambo\ voucher\ benefit\ twice\ monthly|mambo\ voucher\ benefits\ twice\ monthly|mambo\ voucher\ benefit\ twice\ yearly|mambo\ voucher\ benefits\ twice\ yearly|mambo\ voucher\ benefit\ once\ weekly|mambo\ voucher\ benefits\ once\ weekly|mambo\ voucher\ benefits\.\.\.|"mambo\ voucher\ benefit"|"mambo\ voucher\ benefits"|'mambo\ voucher\ benefit'|'mambo\ voucher\ benefits'|“mambo\ voucher\ benefit”|“mambo\ voucher\ benefits”|‘mambo\ voucher\ benefit’|‘mambo\ voucher\ benefits’|\[mambo\ voucher\ benefit\]|\[mambo\ voucher\ benefits\]|\{mambo\ voucher\ benefit\}|\{mambo\ voucher\ benefits\}|«mambo\ voucher\ benefit»|«mambo\ voucher\ benefits»|\(mambo\ voucher\ benefit|\(mambo\ voucher\ benefits|\[mambo\ voucher\ benefit|\[mambo\ voucher\ benefits|mambo​\ voucher\ benefit|mambo​\ voucher\ benefits|mambo\ voucher\ bene​fit|mambo\ voucher\ bene​fits|mambo‌\ voucher\ benefit|mambo‌\ voucher\ benefits|mambo\ voucher\ bene‌fit|mambo\ voucher\ bene‌fits|mambo‍\ voucher\ benefit|mambo‍\ voucher\ benefits|mambo\ voucher\ bene‍fit|mambo\ voucher\ bene‍fits|mambo­\ voucher\ benefit|mambo­\ voucher\ benefits|mambo\ voucher\ bene­fit|mambo\ voucher\ bene­fits|mambo⁠\ voucher\ benefit|mambo⁠\ voucher\ benefits|mambo\ voucher\ bene⁠fit|mambo\ voucher\ bene⁠fits|mambo﻿\ voucher\ benefit|mambo﻿\ voucher\ benefits|mambo\ voucher\ bene﻿fit|mambo\ voucher\ bene﻿fits|mambo\ voucher\ benefit\ \&\ perks|mambo\ voucher\ benefits\ \&\ perks|mambo\ voucher\ benefit\ \+\ perks|mambo\ voucher\ benefits\ \+\ perks|mambo\ voucher\ benefit\ \&\ benefits|mambo\ voucher\ benefits\ \&\ benefits|mambo\ voucher\ benefit\ \+\ benefits|mambo\ voucher\ benefits\ \+\ benefits|mambo\ voucher\ benefit\ \&\ extras|mambo\ voucher\ benefits\ \&\ extras|mambo\ voucher\ benefit\ \+\ extras|mambo\ voucher\ benefits\ \+\ extras|plus\ mambo\ voucher\ benefit|plus\ mambo\ voucher\ benefits|plus\ mambo\ voucher\ benefit\ program|plus\ mambo\ voucher\ benefits\ program|also\ mambo\ voucher\ benefit|also\ mambo\ voucher\ benefits|also\ mambo\ voucher\ benefit\ program|also\ mambo\ voucher\ benefits\ program|our\ mambo\ voucher\ benefit\ scheme|our\ mambo\ voucher\ benefits\ scheme|our\ mambo\ voucher\ benefit\ perk|our\ mambo\ voucher\ benefits\ perk|your\ mambo\ voucher\ benefits\ program|your\ mambo\ voucher\ benefits\ plan|your\ mambo\ voucher\ benefit\ package|your\ mambo\ voucher\ benefits\ package|your\ mambo\ voucher\ benefit\ scheme|your\ mambo\ voucher\ benefits\ scheme|your\ mambo\ voucher\ benefit\ perk|your\ mambo\ voucher\ benefits\ perk|the\ mambo\ voucher\ benefits\ program|the\ mambo\ voucher\ benefits\ scheme|the\ mambo\ voucher\ benefits\ perk|a\ mambo\ voucher\ benefits\ scheme|a\ mambo\ voucher\ benefits\ perk|free\ mambo\ voucher\ benefit\ package|free\ mambo\ voucher\ benefits\ package|free\ mambo\ voucher\ benefit\ scheme|free\ mambo\ voucher\ benefits\ scheme|free\ mambo\ voucher\ benefit\ perk|free\ mambo\ voucher\ benefits\ perk|staff\ mambo\ voucher\ benefits\ program|staff\ mambo\ voucher\ benefit\ plan|staff\ mambo\ voucher\ benefits\ plan|staff\ mambo\ voucher\ benefit\ package|staff\ mambo\ voucher\ benefits\ package|staff\ mambo\ voucher\ benefit\ scheme|staff\ mambo\ voucher\ benefits\ scheme|staff\ mambo\ voucher\ benefit\ perk|staff\ mambo\ voucher\ benefits\ perk|employee\ mambo\ voucher\ benefits\ plan|employee\ mambo\ voucher\ benefit\ package|employee\ mambo\ voucher\ benefits\ package|employee\ mambo\ voucher\ benefit\ scheme|employee\ mambo\ voucher\ benefits\ scheme|employee\ mambo\ voucher\ benefit\ perk|employee\ mambo\ voucher\ benefits\ perk|monthly\ mambo\ voucher\ benefit\ scheme|monthly\ mambo\ voucher\ benefits\ scheme|monthly\ mambo\ voucher\ benefit\ perk|monthly\ mambo\ voucher\ benefits\ perk|annual\ mambo\ voucher\ benefits\ program|annual\ mambo\ voucher\ benefits\ plan|annual\ mambo\ voucher\ benefits\ package|annual\ mambo\ voucher\ benefit\ scheme|annual\ mambo\ voucher\ benefits\ scheme|annual\ mambo\ voucher\ benefit\ perk|annual\ mambo\ voucher\ benefits\ perk|generous\ mambo\ voucher\ benefits\ plan|generous\ mambo\ voucher\ benefits\ package|generous\ mambo\ voucher\ benefit\ scheme|generous\ mambo\ voucher\ benefits\ scheme|generous\ mambo\ voucher\ benefit\ perk|generous\ mambo\ voucher\ benefits\ perk|paid\ mambo\ voucher\ benefit\ program|paid\ mambo\ voucher\ benefits\ program|paid\ mambo\ voucher\ benefit\ plan|paid\ mambo\ voucher\ benefits\ plan|paid\ mambo\ voucher\ benefit\ package|paid\ mambo\ voucher\ benefits\ package|paid\ mambo\ voucher\ benefit\ scheme|paid\ mambo\ voucher\ benefits\ scheme|paid\ mambo\ voucher\ benefit\ perk|paid\ mambo\ voucher\ benefits\ perk|includes\ mambo\ voucher\ benefits\ program|includes\ mambo\ voucher\ benefit\ plan|includes\ mambo\ voucher\ benefits\ plan|includes\ mambo\ voucher\ benefit\ package|includes\ mambo\ voucher\ benefits\ package|includes\ mambo\ voucher\ benefit\ scheme|includes\ mambo\ voucher\ benefits\ scheme|includes\ mambo\ voucher\ benefit\ perk|includes\ mambo\ voucher\ benefits\ perk|with\ mambo\ voucher\ benefit\ program|with\ mambo\ voucher\ benefits\ program|with\ mambo\ voucher\ benefit\ plan|with\ mambo\ voucher\ benefits\ plan|with\ mambo\ voucher\ benefit\ package|with\ mambo\ voucher\ benefits\ package|with\ mambo\ voucher\ benefit\ scheme|with\ mambo\ voucher\ benefits\ scheme|with\ mambo\ voucher\ benefit\ perk|with\ mambo\ voucher\ benefits\ perk|mambo\ voucher\ benefit\ for\ fiances|mambo\ voucher\ benefits\ for\ fiances|mambo\ voucher\ benefit\ for\ fiancees|mambo\ voucher\ benefits\ for\ fiancees|mambo\ voucher\ benefit\ for\ roommates|mambo\ voucher\ benefits\ for\ roommates|mambo\ voucher\ benefit\ for\ housemates|mambo\ voucher\ benefits\ for\ housemates|mambo\ voucher\ benefit\ for\ neighbors|mambo\ voucher\ benefits\ for\ neighbors|mambo\ voucher\ benefit\ for\ neighbours|mambo\ voucher\ benefits\ for\ neighbours|mambo\ voucher\ benefit\ for\ guests|mambo\ voucher\ benefits\ for\ guests|mambo\ voucher\ benefit\ for\ visitors|mambo\ voucher\ benefits\ for\ visitors|mambo\ voucher\ benefit\ lounge|mambo\ voucher\ benefits\ lounge|mambo\ voucher\ benefit\ room|mambo\ voucher\ benefits\ room|mambo\ voucher\ benefit\ space|mambo\ voucher\ benefits\ space|mambo\ voucher\ benefit\ area|mambo\ voucher\ benefits\ area|mambo\ voucher\ benefit\ zone|mambo\ voucher\ benefits\ zone|mambo\ voucher\ benefit\ corner|mambo\ voucher\ benefits\ corner|mambo\ voucher\ benefit\ hub|mambo\ voucher\ benefits\ hub|mambo\ voucher\ benefit\ club|mambo\ voucher\ benefits\ club|mambo\ voucher\ benefit\ \$4000|mambo\ voucher\ benefits\ \$4000|mambo\ voucher\ benefit\ worth\ \$4000|mambo\ voucher\ benefits\ worth\ \$4000|mambo\ voucher\ benefit\ up\ to\ \$4000|mambo\ voucher\ benefits\ up\ to\ \$4000|mambo\ voucher\ benefit\ \$725|mambo\ voucher\ benefits\ \$725|mambo\ voucher\ benefit\ \$775|mambo\ voucher\ benefits\ \$775|mambo\ voucher\ benefit\ every\ fortnight|mambo\ voucher\ benefits\ every\ fortnight|mambo\ voucher\ benefit\ fortnightly|mambo\ voucher\ benefits\ fortnightly|mambo\ voucher\ benefit\ biweekly|mambo\ voucher\ benefits\ biweekly|mambo\ voucher\ benefit\ every\ two\ weeks|mambo\ voucher\ benefits\ every\ two\ weeks|mambo\ voucher\ benefit\ every\ two\ months|mambo\ voucher\ benefits\ every\ two\ months|mambo\ voucher\ benefit\~|mambo\ voucher\ benefits\~|mambo\ voucher\ benefit\*|mambo\ voucher\ benefits\*|mambo\ voucher\ benefit\ for\ landlords|mambo\ voucher\ benefits\ for\ landlords|mambo\ voucher\ benefit\ for\ landladies|mambo\ voucher\ benefits\ for\ landladies|mambo\ voucher\ benefit\ for\ tenants|mambo\ voucher\ benefits\ for\ tenants|mambo\ voucher\ benefit\ for\ renters|mambo\ voucher\ benefits\ for\ renters|mambo\ voucher\ benefit\ for\ homeowners|mambo\ voucher\ benefits\ for\ homeowners|mambo\ voucher\ benefit\ for\ residents|mambo\ voucher\ benefits\ for\ residents|mambo\ voucher\ benefit\ for\ occupants|mambo\ voucher\ benefits\ for\ occupants|mambo\ voucher\ benefit\ for\ dwellers|mambo\ voucher\ benefits\ for\ dwellers|mambo\ voucher\ benefit\ for\ lodgers|mambo\ voucher\ benefits\ for\ lodgers|mambo\ voucher\ benefit\ for\ boarders|mambo\ voucher\ benefits\ for\ boarders|mambo\ voucher\ benefit\ arena|mambo\ voucher\ benefits\ arena|mambo\ voucher\ benefit\ stadium|mambo\ voucher\ benefits\ stadium|mambo\ voucher\ benefit\ venue|mambo\ voucher\ benefits\ venue|mambo\ voucher\ benefit\ campus|mambo\ voucher\ benefits\ campus|mambo\ voucher\ benefit\ facility|mambo\ voucher\ benefits\ facility|mambo\ voucher\ benefit\ complex|mambo\ voucher\ benefits\ complex|mambo\ voucher\ benefit\ pavilion|mambo\ voucher\ benefits\ pavilion|mambo\ voucher\ benefit\ terrace|mambo\ voucher\ benefits\ terrace|mambo\ voucher\ benefit\ balcony|mambo\ voucher\ benefits\ balcony|mambo\ voucher\ benefit\ deck|mambo\ voucher\ benefits\ deck|mambo\ voucher\ benefit\ patio|mambo\ voucher\ benefits\ patio|mambo\ voucher\ benefit\ \$4500|mambo\ voucher\ benefits\ \$4500|mambo\ voucher\ benefit\ worth\ \$4500|mambo\ voucher\ benefits\ worth\ \$4500|mambo\ voucher\ benefit\ up\ to\ \$4500|mambo\ voucher\ benefits\ up\ to\ \$4500|mambo\ voucher\ benefit\ \$825|mambo\ voucher\ benefits\ \$825|mambo\ voucher\ benefit\ \$875|mambo\ voucher\ benefits\ \$875|mambo\ voucher\ benefit\ each\ quarter|mambo\ voucher\ benefits\ each\ quarter|mambo\ voucher\ benefit\ per\ quarter|mambo\ voucher\ benefits\ per\ quarter|mambo\ voucher\ benefit\ every\ semester|mambo\ voucher\ benefits\ every\ semester|mambo\ voucher\ benefit\ each\ semester|mambo\ voucher\ benefits\ each\ semester|mambo\ voucher\ benefit\ per\ semester|mambo\ voucher\ benefits\ per\ semester|mambo\ voucher\ benefit\ every\ trimester|mambo\ voucher\ benefits\ every\ trimester|mambo\ voucher\ benefit\^|mambo\ voucher\ benefits\^|mambo\ voucher\ benefit\#|mambo\ voucher\ benefits\#|mambo\ voucher\ benefit@|mambo\ voucher\ benefits@|•mambo\ voucher\ benefit|•mambo\ voucher\ benefits|\*\ mambo\ voucher\ benefit|\*\ mambo\ voucher\ benefits|>\ mambo\ voucher\ benefit|>\ mambo\ voucher\ benefits|—\ mambo\ voucher\ benefit|—\ mambo\ voucher\ benefits|–\ mambo\ voucher\ benefit|–\ mambo\ voucher\ benefits|enjoy\ mambo\ voucher\ benefit|enjoy\ mambo\ voucher\ benefits|enjoy\ mambo\ voucher\ benefit\ program|enjoy\ mambo\ voucher\ benefits\ program|get\ mambo\ voucher\ benefit|get\ mambo\ voucher\ benefits|get\ mambo\ voucher\ benefit\ program|get\ mambo\ voucher\ benefits\ program|receive\ mambo\ voucher\ benefit|receive\ mambo\ voucher\ benefits|receive\ mambo\ voucher\ benefit\ program|receive\ mambo\ voucher\ benefits\ program|offering\ mambo\ voucher\ benefit|offering\ mambo\ voucher\ benefits|offering\ mambo\ voucher\ benefit\ program|offering\ mambo\ voucher\ benefits\ program|providing\ mambo\ voucher\ benefit|providing\ mambo\ voucher\ benefits|providing\ mambo\ voucher\ benefit\ program|providing\ mambo\ voucher\ benefits\ program|featuring\ mambo\ voucher\ benefit|featuring\ mambo\ voucher\ benefits|featuring\ mambo\ voucher\ benefit\ program|featuring\ mambo\ voucher\ benefits\ program|mambo\ voucher\ benefit\ \&\ rewards|mambo\ voucher\ benefits\ \&\ rewards|mambo\ voucher\ benefit\ \+\ rewards|mambo\ voucher\ benefits\ \+\ rewards|mambo\ voucher\ benefit\ \&\ savings|mambo\ voucher\ benefits\ \&\ savings|mambo\ voucher\ benefit\ \+\ savings|mambo\ voucher\ benefits\ \+\ savings|mambo\ voucher\ benefit\ \&\ discounts|mambo\ voucher\ benefits\ \&\ discounts|mambo\ voucher\ benefit\ \+\ discounts|mambo\ voucher\ benefits\ \+\ discounts|‹mambo\ voucher\ benefit›|‹mambo\ voucher\ benefits›|„mambo\ voucher\ benefit“|„mambo\ voucher\ benefits“|〈mambo\ voucher\ benefit〉|〈mambo\ voucher\ benefits〉|​mambo\ voucher\ benefit|​mambo\ voucher\ benefits|mambo\ voucher\ benefit​|mambo\ voucher\ benefits​|⁠mambo\ voucher\ benefit|⁠mambo\ voucher\ benefits|mambo\ voucher\ benefit⁠|mambo\ voucher\ benefits⁠|﻿mambo\ voucher\ benefit|﻿mambo\ voucher\ benefits|mambo\ voucher\ benefit﻿|mambo\ voucher\ benefits﻿|great\ mambo\ voucher\ benefit|great\ mambo\ voucher\ benefits|great\ mambo\ voucher\ benefit\ program|discounted\ mambo\ voucher\ benefit|discounted\ mambo\ voucher\ benefits|discounted\ mambo\ voucher\ benefit\ program|employer\-paid\ mambo\ voucher\ benefit|employer\-paid\ mambo\ voucher\ benefits|employer\-paid\ mambo\ voucher\ benefit\ program|company\-paid\ mambo\ voucher\ benefit|company\-paid\ mambo\ voucher\ benefits|company\-paid\ mambo\ voucher\ benefit\ program|exclusive\ mambo\ voucher\ benefit|exclusive\ mambo\ voucher\ benefits|exclusive\ mambo\ voucher\ benefit\ program|premium\ mambo\ voucher\ benefit|premium\ mambo\ voucher\ benefits|premium\ mambo\ voucher\ benefit\ program|mambo\ voucher\ benefit\ after\ probation|mambo\ voucher\ benefits\ after\ probation|mambo\ voucher\ benefit\ for\ part\-time\ employees|mambo\ voucher\ benefits\ for\ part\-time\ employees|mambo\ voucher\ benefit\ for\ full\-time\ employees|mambo\ voucher\ benefits\ for\ full\-time\ employees|mambo\ voucher\ benefit\?\?|mambo\ voucher\ benefits\?\?|mambo\ voucher\ benefits!\?|mambo\ voucher\ benefit\ for\ customers|mambo\ voucher\ benefits\ for\ customers|mambo\ voucher\ benefit\ for\ clients|mambo\ voucher\ benefits\ for\ clients|mambo\ voucher\ benefits\ for\ members|mambo\ voucher\ benefit\ for\ subscribers|mambo\ voucher\ benefits\ for\ subscribers|mambo\ voucher\ benefit\ for\ patrons|mambo\ voucher\ benefits\ for\ patrons|mambo\ voucher\ benefit\ for\ shoppers|mambo\ voucher\ benefits\ for\ shoppers|mambo\ voucher\ benefit\ for\ buyers|mambo\ voucher\ benefits\ for\ buyers|mambo\ voucher\ benefit\ for\ users|mambo\ voucher\ benefits\ for\ users|mambo\ voucher\ benefit\ studio|mambo\ voucher\ benefits\ studio|mambo\ voucher\ benefit\ gymnasium|mambo\ voucher\ benefits\ gymnasium|mambo\ voucher\ benefit\ courtyard|mambo\ voucher\ benefits\ courtyard|mambo\ voucher\ benefit\ garden|mambo\ voucher\ benefits\ garden|mambo\ voucher\ benefit\ rooftop|mambo\ voucher\ benefits\ rooftop|mambo\ voucher\ benefit\ clubhouse|mambo\ voucher\ benefits\ clubhouse|mambo\ voucher\ benefit\ lodge|mambo\ voucher\ benefits\ lodge|mambo\ voucher\ benefit\ resort|mambo\ voucher\ benefits\ resort|mambo\ voucher\ benefit\ \$5000|mambo\ voucher\ benefits\ \$5000|mambo\ voucher\ benefit\ worth\ \$5000|mambo\ voucher\ benefits\ worth\ \$5000|mambo\ voucher\ benefit\ up\ to\ \$5000|mambo\ voucher\ benefits\ up\ to\ \$5000|mambo\ voucher\ benefit\ \$925|mambo\ voucher\ benefits\ \$925|mambo\ voucher\ benefit\ \$975|mambo\ voucher\ benefits\ \$975|mambo\ voucher\ benefit\ per\ annum|mambo\ voucher\ benefits\ per\ annum|mambo\ voucher\ benefit\ each\ trimester|mambo\ voucher\ benefits\ each\ trimester|mambo\ voucher\ benefit\ per\ trimester|mambo\ voucher\ benefits\ per\ trimester|mambo\ voucher\ benefit\ every\ academic\ year|mambo\ voucher\ benefits\ every\ academic\ year|mambo\ voucher\ benefit\ each\ academic\ year|mambo\ voucher\ benefits\ each\ academic\ year|claim\ mambo\ voucher\ benefit|claim\ mambo\ voucher\ benefits|redeem\ mambo\ voucher\ benefit|redeem\ mambo\ voucher\ benefits|unlock\ mambo\ voucher\ benefit|unlock\ mambo\ voucher\ benefits|access\ mambo\ voucher\ benefit|access\ mambo\ voucher\ benefits|explore\ mambo\ voucher\ benefit|explore\ mambo\ voucher\ benefits|discover\ mambo\ voucher\ benefit|discover\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ \&\ bonuses|mambo\ voucher\ benefits\ \&\ bonuses|mambo\ voucher\ benefit\ \+\ bonuses|mambo\ voucher\ benefits\ \+\ bonuses|mambo\ voucher\ benefit\ \&\ offers|mambo\ voucher\ benefits\ \&\ offers|mambo\ voucher\ benefit\ \+\ offers|mambo\ voucher\ benefits\ \+\ offers|mambo\ voucher\ benefit\ \&\ deals|mambo\ voucher\ benefits\ \&\ deals|mambo\ voucher\ benefit\ \+\ deals|mambo\ voucher\ benefits\ \+\ deals|《mambo\ voucher\ benefit》|《mambo\ voucher\ benefits》|「mambo\ voucher\ benefit」|「mambo\ voucher\ benefits」|【mambo\ voucher\ benefit】|【mambo\ voucher\ benefits】|mambo\ voucher\ benefit%|mambo\ voucher\ benefits%|amazing\ mambo\ voucher\ benefit|amazing\ mambo\ voucher\ benefits|amazing\ mambo\ voucher\ benefit\ program|wonderful\ mambo\ voucher\ benefit|wonderful\ mambo\ voucher\ benefits|wonderful\ mambo\ voucher\ benefit\ program|outstanding\ mambo\ voucher\ benefit|outstanding\ mambo\ voucher\ benefits|outstanding\ mambo\ voucher\ benefit\ program|exceptional\ mambo\ voucher\ benefit|exceptional\ mambo\ voucher\ benefits|exceptional\ mambo\ voucher\ benefit\ program|special\ mambo\ voucher\ benefit|special\ mambo\ voucher\ benefits|special\ mambo\ voucher\ benefit\ program|unique\ mambo\ voucher\ benefit|unique\ mambo\ voucher\ benefits|unique\ mambo\ voucher\ benefit\ program|\$200\ mambo\ voucher\ benefit|\$200\ mambo\ voucher\ benefits|\$500\ mambo\ voucher\ benefit|\$500\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ up\ to\ \$500|mambo\ voucher\ benefits\ up\ to\ \$500|mambo\ voucher\ benefit\ on\ fridays|mambo\ voucher\ benefits\ on\ fridays|mambo\ voucher\ benefit\ on\ weekends|mambo\ voucher\ benefits\ on\ weekends|mambo\ voucher\ benefit\ every\ friday|mambo\ voucher\ benefit\ each\ friday|mambo\ voucher\ benefit\ for\ athletes|mambo\ voucher\ benefits\ for\ athletes|mambo\ voucher\ benefit\ for\ players|mambo\ voucher\ benefits\ for\ players|mambo\ voucher\ benefit\ for\ coaches|mambo\ voucher\ benefits\ for\ coaches|mambo\ voucher\ benefit\ for\ referees|mambo\ voucher\ benefits\ for\ referees|mambo\ voucher\ benefit\ for\ spectators|mambo\ voucher\ benefits\ for\ spectators|mambo\ voucher\ benefit\ for\ fans|mambo\ voucher\ benefits\ for\ fans|mambo\ voucher\ benefit\ for\ supporters|mambo\ voucher\ benefits\ for\ supporters|mambo\ voucher\ benefit\ field|mambo\ voucher\ benefits\ field|mambo\ voucher\ benefit\ court|mambo\ voucher\ benefits\ court|mambo\ voucher\ benefit\ pitch|mambo\ voucher\ benefits\ pitch|mambo\ voucher\ benefit\ rink|mambo\ voucher\ benefits\ rink|mambo\ voucher\ benefit\ pool|mambo\ voucher\ benefits\ pool|mambo\ voucher\ benefit\ track|mambo\ voucher\ benefits\ track|mambo\ voucher\ benefit\ trail|mambo\ voucher\ benefits\ trail|mambo\ voucher\ benefit\ beach|mambo\ voucher\ benefits\ beach|mambo\ voucher\ benefit\ \$5500|mambo\ voucher\ benefits\ \$5500|mambo\ voucher\ benefit\ worth\ \$5500|mambo\ voucher\ benefits\ worth\ \$5500|mambo\ voucher\ benefit\ up\ to\ \$5500|mambo\ voucher\ benefits\ up\ to\ \$5500|mambo\ voucher\ benefit\ \$1025|mambo\ voucher\ benefits\ \$1025|mambo\ voucher\ benefit\ \$1075|mambo\ voucher\ benefits\ \$1075|mambo\ voucher\ benefit\ each\ season|mambo\ voucher\ benefits\ each\ season|mambo\ voucher\ benefit\ per\ season|mambo\ voucher\ benefits\ per\ season|mambo\ voucher\ benefit\ every\ term|mambo\ voucher\ benefits\ every\ term|mambo\ voucher\ benefit\ each\ term|mambo\ voucher\ benefits\ each\ term|mambo\ voucher\ benefit\ per\ term|mambo\ voucher\ benefits\ per\ term|join\ mambo\ voucher\ benefit|join\ mambo\ voucher\ benefits|try\ mambo\ voucher\ benefit|try\ mambo\ voucher\ benefits|book\ mambo\ voucher\ benefit|book\ mambo\ voucher\ benefits|reserve\ mambo\ voucher\ benefit|reserve\ mambo\ voucher\ benefits|schedule\ mambo\ voucher\ benefit|schedule\ mambo\ voucher\ benefits|attend\ mambo\ voucher\ benefit|attend\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ \&\ prizes|mambo\ voucher\ benefits\ \&\ prizes|mambo\ voucher\ benefit\ \+\ prizes|mambo\ voucher\ benefits\ \+\ prizes|mambo\ voucher\ benefit\ \&\ gifts|mambo\ voucher\ benefits\ \&\ gifts|mambo\ voucher\ benefit\ \+\ gifts|mambo\ voucher\ benefits\ \+\ gifts|mambo\ voucher\ benefit\ \&\ treats|mambo\ voucher\ benefits\ \&\ treats|mambo\ voucher\ benefit\ \+\ treats|mambo\ voucher\ benefits\ \+\ treats|〔mambo\ voucher\ benefit〕|〔mambo\ voucher\ benefits〕|『mambo\ voucher\ benefit』|『mambo\ voucher\ benefits』|mambo\ voucher\ benefit_|mambo\ voucher\ benefits_|mambo\ voucher\ benefit>|mambo\ voucher\ benefits>|our\ weekly\ mambo\ voucher\ benefit|our\ weekly\ mambo\ voucher\ benefits|our\ monthly\ mambo\ voucher\ benefit|our\ monthly\ mambo\ voucher\ benefits|mambo\ voucher\ benefits\ of\ \$75|weekly\ mambo\ voucher\ benefits\ package|mambo\ voucher\ benefit\ for\ casual\ staff|mambo\ voucher\ benefits\ for\ casual\ staff|mambo\ voucher\ benefit\ for\ agency\ staff|mambo\ voucher\ benefits\ for\ agency\ staff|mambo\ voucher\ benefit\ for\ associates|mambo\ voucher\ benefits\ for\ associates|mambo\ voucher\ benefit\ for\ consultants|mambo\ voucher\ benefits\ for\ consultants|mambo\ voucher\ benefit\ for\ bar\ staff|mambo\ voucher\ benefits\ for\ bar\ staff|mambo\ voucher\ benefit\ for\ leadership|mambo\ voucher\ benefits\ for\ leadership|mambo\ voucher\ benefit\ for\ supervisors|mambo\ voucher\ benefits\ for\ supervisors|mambo\ voucher\ benefit\ of\ 200\ dollars|mambo\ voucher\ benefits\ of\ 200\ dollars|mambo\ voucher\ benefit\ for\ employees\ only|mambo\ voucher\ benefits\ for\ employees\ only|mambo\ voucher\ benefit\ up\ to\ \$50|mambo\ voucher\ benefits\ up\ to\ \$50|mambo\ voucher\ benefit\ \$50|mambo\ voucher\ benefits\ \$50|mambo\ voucher\ benefit\ \-\ free|mambo\ voucher\ benefits\ \-\ free|mambo\ voucher\ benefit\ starting\ now|mambo\ voucher\ benefits\ starting\ now|unlimited\ mambo\ voucher\ benefit|unlimited\ mambo\ voucher\ benefits|unlimited\ mambo\ voucher\ benefit\ program|full\ mambo\ voucher\ benefit|full\ mambo\ voucher\ benefits|full\ mambo\ voucher\ benefit\ program|comprehensive\ mambo\ voucher\ benefit|comprehensive\ mambo\ voucher\ benefits|comprehensive\ mambo\ voucher\ benefit\ program|onsite\ mambo\ voucher\ benefit|onsite\ mambo\ voucher\ benefits|onsite\ mambo\ voucher\ benefit\ program|on\-site\ mambo\ voucher\ benefit|on\-site\ mambo\ voucher\ benefits|on\-site\ mambo\ voucher\ benefit\ program|mambo\ voucher\ benefit\ programme|mambo\ voucher\ benefits\ programme|mambo\ voucher\ benefit\ programmes|mambo\ voucher\ benefit\ \(annual\)|mambo\ voucher\ benefits\ \(annual\)|mambo\ voucher\ benefit\ covered|mambo\ voucher\ benefits\ covered|mambo\ voucher\ benefit\ upon\ joining|mambo\ voucher\ benefits\ upon\ joining|mambo\ voucher\ benefit\ on\ joining|mambo\ voucher\ benefit\ when\ you\ join|mambo\ voucher\ benefit\ program:|mambo\ voucher\ benefit\ program\?|mambo\ voucher\ benefits\ program:|\*\*mambo\ voucher\ benefit\ program\*\*|\*mambo\ voucher\ benefit\ program\*|mambo\ voucher\ benefit\ deals|mambo\ voucher\ benefit\ offers|mambo\ voucher\ benefits\ deals|mambo\ voucher\ benefits\ offers|mambo\ voucher\ benefit\ included\?|mambo\ voucher\ benefits\ included\?|mambo\ voucher\ benefit\ guaranteed|mambo\ voucher\ benefits\ guaranteed|mambo\ voucher\ benefit\ on\ us|mambo\ voucher\ benefits\ on\ us|mambo\ voucher\ benefit\ too|mambo\ voucher\ benefits\ too|mambo\ voucher\ benefit\ in\ pay|mambo\ voucher\ benefits\ in\ pay|mambo\ voucher\ benefit\ \(level\ 2\)|mambo\ voucher\ benefits\ \(level\ 2\)|mambo\ voucher\ benefit\ level\ 2|mambo\ voucher\ benefits\ level\ 2|mambo\ voucher\ benefit\ \(level\ 3\)|mambo\ voucher\ benefit\ level\ 3|mambo\ voucher\ benefit\ \(optional\)|mambo\ voucher\ benefits\ \(optional\)|mambo\ voucher\ benefit\ \(voluntary\)|mambo\ voucher\ benefits\ \(voluntary\)|mambo\ voucher\ benefit\ \(elective\)|mambo\ voucher\ benefits\ \(elective\)|mambo\ voucher\ benefit\ \(extra\)|mambo\ voucher\ benefits\ \(extra\)|mambo\ voucher\ benefit\ \(bonus\)|mambo\ voucher\ benefits\ \(bonus\)|mambo\ voucher\ benefit\ \(additional\)|mambo\ voucher\ benefits\ \(additional\)|mambo\ voucher\ benefit\ \(available\)|mambo\ voucher\ benefits\ \(available\)|mambo\ voucher\ benefit\ \(offered\)|mambo\ voucher\ benefits\ \(offered\)|mambo\ voucher\ benefit\ \(provided\)|mambo\ voucher\ benefits\ \(provided\)|mambo\ voucher\ benefit\ \(complimentary\)|mambo\ voucher\ benefits\ \(complimentary\)|mambo\ voucher\ benefit\ \(free\ of\ charge\)|mambo\ voucher\ benefits\ \(free\ of\ charge\)|mambo\ voucher\ benefit\ \(at\ no\ cost\)|mambo\ voucher\ benefits\ \(at\ no\ cost\)|mambo\ voucher\ benefit\ \(where\ applicable\)|mambo\ voucher\ benefits\ \(where\ applicable\)|mambo\ voucher\ benefit\ \(subject\ to\ availability\)|mambo\ voucher\ benefits\ \(subject\ to\ availability\)|mambo\ voucher\ benefit\ \(terms\ apply\)|mambo\ voucher\ benefits\ \(terms\ apply\)|mambo\ voucher\ benefit\ optional|mambo\ voucher\ benefits\ optional|optional\ mambo\ voucher\ benefit|optional\ mambo\ voucher\ benefits|mambo\ voucher\ optional\ benefit|mambo\ voucher\ optional\ benefits|mambo\ voucher\ benefit\ as\ an\ extra|mambo\ voucher\ benefits\ as\ an\ extra|mambo\ voucher\ benefit\ as\ a\ bonus|mambo\ voucher\ benefits\ as\ a\ bonus|mambo\ voucher\ benefit\ where\ applicable|mambo\ voucher\ benefits\ where\ applicable|mambo\ voucher\ benefit\ subject\ to\ availability|mambo\ voucher\ benefits\ subject\ to\ availability|mambo\ voucher\ benefit\ terms\ apply|mambo\ voucher\ benefits\ terms\ apply|mambo\ voucher\ benefit\ at\ no\ extra\ cost|mambo\ voucher\ benefits\ at\ no\ extra\ cost|mambo\ voucher\ benefit\ free\ of\ charge|mambo\ voucher\ benefits\ free\ of\ charge|mambo\ voucher\ benefit\ at\ no\ charge|mambo\ voucher\ benefits\ at\ no\ charge|mambo\ voucher\ benefit\ as\ part\ of\ compensation|mambo\ voucher\ benefits\ as\ part\ of\ compensation|mambo\ voucher\ benefit\ available\ now|mambo\ voucher\ benefits\ available\ now|mambo\ voucher\ benefit\ to\ employees|mambo\ voucher\ benefits\ to\ employees|mambo\ voucher\ benefit\ offering|mambo\ voucher\ benefits\ offering|mambo\ voucher\ benefit\ as\ well|mambo\ voucher\ benefits\ as\ well|mambo\ voucher\ benefit\ daily|mambo\ voucher\ benefits\ daily|mambo\ voucher\ benefit\ at\ work|mambo\ voucher\ benefits\ at\ work|mambo\ voucher\ benefit\ on\ site|mambo\ voucher\ benefits\ on\ site|mambo\ voucher\ benefit\ program\ at\ work|mambo\ voucher\ benefit\ program\ on\ site|mambo\ voucher\ benefit—included|mambo\ voucher\ benefits—included|mambo\ voucher\ benefit\ \&\ program|mambo\ voucher\ benefits\ \&\ program|mambo\ voucher\ benefit\ \(no\ cost\)|mambo\ voucher\ benefits\ \(no\ cost\)|mambo\ voucher\ benefit\ for\ the\ season|mambo\ voucher\ benefits\ for\ the\ season|mambo\ voucher\ benefit\ annual|mambo\ voucher\ benefits\ annual|eligible\ for\ mambo\ voucher\ benefit|eligible\ for\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ eligible|mambo\ voucher\ benefits\ eligible|free\ mambo\ voucher\ benefit\ \(optional\)|free\ mambo\ voucher\ benefits\ \(optional\)|mambo\ voucher\ benefit\ \(perk\)|mambo\ voucher\ benefits\ \(perk\)|mambo\ voucher\ benefit\ \(yearly\)|mambo\ voucher\ benefits\ \(yearly\)|mambo\ voucher\ benefit\ \(seasonal\)|mambo\ voucher\ benefits\ \(seasonal\)|mambo\ voucher\ benefit\ \(unlimited\)|mambo\ voucher\ benefits\ \(unlimited\)|mambo\ voucher\ benefit\ \(for\ all\)|mambo\ voucher\ benefits\ \(for\ all\)|mambo\ voucher\ benefit\ \(season\)|mambo\ voucher\ benefits\ \(season\)|mambo\ voucher\ benefit\ for\ cousin|mambo\ voucher\ benefits\ for\ cousin|mambo\ voucher\ benefit\ for\ son|mambo\ voucher\ benefits\ for\ son|mambo\ voucher\ benefit\ for\ daughter|mambo\ voucher\ benefits\ for\ daughter|mambo\ voucher\ benefit\ for\ brother|mambo\ voucher\ benefits\ for\ brother|mambo\ voucher\ benefit\ for\ sister|mambo\ voucher\ benefits\ for\ sister|mambo\ voucher\ benefit\ for\ husband|mambo\ voucher\ benefits\ for\ husband|mambo\ voucher\ benefit\ for\ wife|mambo\ voucher\ benefits\ for\ wife|mambo\ voucher\ benefit\ for\ niece|mambo\ voucher\ benefits\ for\ niece|mambo\ voucher\ benefit\ for\ nephew|mambo\ voucher\ benefits\ for\ nephew|mambo\ voucher\ benefit\ for\ uncle|mambo\ voucher\ benefits\ for\ uncle|mambo\ voucher\ benefit\ for\ aunt|mambo\ voucher\ benefits\ for\ aunt|mambo\ voucher\ benefit\ for\ grandchild|mambo\ voucher\ benefits\ for\ grandchild|mambo\ voucher\ benefit\ for\ sibling|mambo\ voucher\ benefits\ for\ sibling|mambo\ voucher\ benefit\ for\ parent|mambo\ voucher\ benefits\ for\ parent|mambo\ voucher\ benefit\ for\ mother|mambo\ voucher\ benefits\ for\ mother|mambo\ voucher\ benefit\ for\ father|mambo\ voucher\ benefits\ for\ father|mambo\ voucher\ benefit\ for\ child|mambo\ voucher\ benefits\ for\ child|mambo\ voucher\ benefit\ for\ spouse|mambo\ voucher\ benefits\ for\ spouse|mambo\ voucher\ benefit\ for\ partner|mambo\ voucher\ benefits\ for\ partner|mambo\ voucher\ benefit\ for\ dependent|mambo\ voucher\ benefits\ for\ dependent|mambo\ voucher\ benefit\ for\ retiree|mambo\ voucher\ benefits\ for\ retiree|mambo\ voucher\ benefit\ for\ veteran|mambo\ voucher\ benefits\ for\ veteran|mambo\ voucher\ benefit\ for\ senior|mambo\ voucher\ benefits\ for\ senior|mambo\ voucher\ benefit\ for\ grandparent|mambo\ voucher\ benefits\ for\ grandparent|mambo\ voucher\ benefit\ for\ toddler|mambo\ voucher\ benefits\ for\ toddler|mambo\ voucher\ benefit\ for\ infant|mambo\ voucher\ benefits\ for\ infant|mambo\ voucher\ benefit\ for\ baby|mambo\ voucher\ benefits\ for\ baby|mambo\ voucher\ benefit\ for\ teen|mambo\ voucher\ benefits\ for\ teen|mambo\ voucher\ benefit\ for\ teenager|mambo\ voucher\ benefits\ for\ teenager|mambo\ voucher\ benefit\ for\ adult|mambo\ voucher\ benefits\ for\ adult|mambo\ voucher\ benefit\ for\ woman|mambo\ voucher\ benefits\ for\ woman|mambo\ voucher\ benefit\ for\ man|mambo\ voucher\ benefits\ for\ man|mambo\ voucher\ benefit\ for\ girl|mambo\ voucher\ benefits\ for\ girl|mambo\ voucher\ benefit\ for\ boy|mambo\ voucher\ benefits\ for\ boy|mambo\ voucher\ benefit\ for\ your\ family|mambo\ voucher\ benefits\ for\ your\ family|mambo\ voucher\ benefit\ for\ family|mambo\ voucher\ benefits\ for\ family|mambo\ voucher\ benefit\ for\ your\ friends|mambo\ voucher\ benefits\ for\ your\ friends|mambo\ voucher\ benefit\ program\ included|mambo\ voucher\ benefits\ program\ included|mambo\ voucher\ benefit\ package\ included|mambo\ voucher\ benefits\ package\ included|mambo\ voucher\ benefit\ plan\ included|mambo\ voucher\ benefits\ plan\ included|mambo\ voucher\ benefit\ for\ coworkers|mambo\ voucher\ benefits\ for\ coworkers|mambo\ voucher\ benefit\ for\ co\-workers|mambo\ voucher\ benefits\ for\ co\-workers|mambo\ voucher\ benefit\ for\ coworker|mambo\ voucher\ benefits\ for\ coworker|mambo\ voucher\ benefit\ tomorrow|mambo\ voucher\ benefits\ tomorrow|mambo\ voucher\ benefit\ forever|mambo\ voucher\ benefits\ forever|mambo\ voucher\ benefit\ plus|mambo\ voucher\ benefits\ plus|mambo\ voucher\ benefit\ tonight|mambo\ voucher\ benefits\ tonight|mambo\ voucher\ benefit\ always|mambo\ voucher\ benefits\ always|mambo\ voucher\ benefit\ gym|mambo\ voucher\ benefits\ gym|mambo\ voucher\ benefit\ \(gym\)|mambo\ voucher\ benefits\ \(gym\)|mambo\ voucher\ benefit\ for\ friend|mambo\ voucher\ benefits\ for\ friend|mambo\ voucher\ benefit\ for\ friends|mambo\ voucher\ benefits\ for\ friends|mambo\ voucher\ benefit\ for\ grandma|mambo\ voucher\ benefits\ for\ grandma|mambo\ voucher\ benefit\ for\ grandpa|mambo\ voucher\ benefits\ for\ grandpa|mambo\ voucher\ benefit\ for\ roommate|mambo\ voucher\ benefits\ for\ roommate|mambo\ voucher\ benefit\ for\ boyfriend|mambo\ voucher\ benefits\ for\ boyfriend|mambo\ voucher\ benefit\ for\ girlfriend|mambo\ voucher\ benefits\ for\ girlfriend|mambo\ voucher\ benefit\ of\ \$650|mambo\ voucher\ benefits\ of\ \$650|mambo\ voucher\ benefit\ worth\ \$650|mambo\ voucher\ benefits\ worth\ \$650|mambo\ voucher\ benefit\ up\ to\ \$650|mambo\ voucher\ benefits\ up\ to\ \$650|mambo\ voucher\ benefit\ \$650|mambo\ voucher\ benefits\ \$650|mambo\ voucher\ benefit\ of\ \$750|mambo\ voucher\ benefits\ of\ \$750|mambo\ voucher\ benefit\ worth\ \$750|mambo\ voucher\ benefits\ worth\ \$750|mambo\ voucher\ benefit\ up\ to\ \$750|mambo\ voucher\ benefits\ up\ to\ \$750|mambo\ voucher\ benefit\ \$750|mambo\ voucher\ benefits\ \$750|mambo\ voucher\ benefit\ of\ \$850|mambo\ voucher\ benefits\ of\ \$850|mambo\ voucher\ benefit\ worth\ \$850|mambo\ voucher\ benefits\ worth\ \$850|mambo\ voucher\ benefit\ up\ to\ \$850|mambo\ voucher\ benefits\ up\ to\ \$850|mambo\ voucher\ benefit\ \$850|mambo\ voucher\ benefits\ \$850|mambo\ voucher\ benefit\ \(pool\)|mambo\ voucher\ benefits\ \(pool\)|mambo\ voucher\ benefit\ \(court\)|mambo\ voucher\ benefits\ \(court\)|mambo\ voucher\ benefit\ \(field\)|mambo\ voucher\ benefits\ \(field\)|mambo\ voucher\ benefit\ \(track\)|mambo\ voucher\ benefits\ \(track\)|mambo\ voucher\ benefit\ \(rink\)|mambo\ voucher\ benefits\ \(rink\)|mambo\ voucher\ benefit\ \(studio\)|mambo\ voucher\ benefits\ \(studio\)|mambo\ voucher\ benefit"|mambo\ voucher\ benefits"|mambo\ voucher\ benefit'|mambo\ voucher\ benefits'|mambo\ voucher\ benefit\]|mambo\ voucher\ benefits\]|mambo\ voucher\ benefit\}|mambo\ voucher\ benefits\}|mambo\ voucher\ benefit”|mambo\ voucher\ benefits”|mambo\ voucher\ benefit’|mambo\ voucher\ benefits’|mambo\ voucher\ benefit»|mambo\ voucher\ benefits»|employer\ mambo\ voucher\ benefit|employer\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ paid|mambo\ voucher\ benefits\ paid|mambo\ voucher\ benefit\ quarterly|mambo\ voucher\ benefits\ quarterly|mambo\ voucher\ benefit\ 2x\ a\ month|mambo\ voucher\ benefits\ 2x\ a\ month|mambo\ voucher\ benefit\ 2x\ per\ month|mambo\ voucher\ benefits\ 2x\ per\ month|mambo\ voucher\ benefit\ 2x\ monthly|mambo\ voucher\ benefits\ 2x\ monthly|\-\ mambo\ voucher\ benefit|\-\ mambo\ voucher\ benefits|•\ mambo\ voucher\ benefit|•\ mambo\ voucher\ benefits|·\ mambo\ voucher\ benefit|·\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ —|mambo\ voucher\ benefits\ —|mambo\ voucher\ benefit\ •|mambo\ voucher\ benefits\ •|mambo\ voucher\ benefit\ \(sauna\)|mambo\ voucher\ benefits\ \(sauna\)|mambo\ voucher\ benefit\ \(spa\)|mambo\ voucher\ benefits\ \(spa\)|mambo\ voucher\ benefit\ sauna|mambo\ voucher\ benefits\ sauna|mambo\ voucher\ benefit\ spa|mambo\ voucher\ benefits\ spa|mambo\ voucher\ benefit\ for\ pets|mambo\ voucher\ benefits\ for\ pets|mambo\ voucher\ benefit\ for\ pet|mambo\ voucher\ benefits\ for\ pet|mambo\ voucher\ benefit\ plus\ perks|mambo\ voucher\ benefits\ plus\ perks|mambo\ voucher\ benefit\ plus\ benefits|mambo\ voucher\ benefits\ plus\ benefits|mambo\ voucher\ benefit\ plus\ extras|mambo\ voucher\ benefits\ plus\ extras|mambo\ voucher\ benefit\ plus\ rewards|mambo\ voucher\ benefits\ plus\ rewards|mambo\ voucher\ benefit\ plus\ bonuses|mambo\ voucher\ benefits\ plus\ bonuses|mambo\ voucher\ benefit\ of\ \$450|mambo\ voucher\ benefits\ of\ \$450|mambo\ voucher\ benefit\ worth\ \$450|mambo\ voucher\ benefits\ worth\ \$450|mambo\ voucher\ benefit\ up\ to\ \$450|mambo\ voucher\ benefits\ up\ to\ \$450|mambo\ voucher\ benefit\ \$450|mambo\ voucher\ benefits\ \$450|mambo\ voucher\ benefit\ of\ \$550|mambo\ voucher\ benefits\ of\ \$550|mambo\ voucher\ benefit\ worth\ \$550|mambo\ voucher\ benefits\ worth\ \$550|mambo\ voucher\ benefit\ up\ to\ \$550|mambo\ voucher\ benefits\ up\ to\ \$550|mambo\ voucher\ benefit\ \$550|mambo\ voucher\ benefits\ \$550|mambo\ voucher\ benefit\ of\ \$350|mambo\ voucher\ benefits\ of\ \$350|mambo\ voucher\ benefit\ worth\ \$350|mambo\ voucher\ benefits\ worth\ \$350|mambo\ voucher\ benefit\ up\ to\ \$350|mambo\ voucher\ benefits\ up\ to\ \$350|mambo\ voucher\ benefit\ \$350|mambo\ voucher\ benefits\ \$350|\$350\ mambo\ voucher\ benefit|\$350\ mambo\ voucher\ benefits|up\ to\ \$350\ mambo\ voucher\ benefit|up\ to\ \$350\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ of\ \$1050|mambo\ voucher\ benefits\ of\ \$1050|mambo\ voucher\ benefit\ worth\ \$1050|mambo\ voucher\ benefits\ worth\ \$1050|mambo\ voucher\ benefit\ up\ to\ \$1050|mambo\ voucher\ benefits\ up\ to\ \$1050|mambo\ voucher\ benefit\ \$1050|mambo\ voucher\ benefits\ \$1050|\$1050\ mambo\ voucher\ benefit|\$1050\ mambo\ voucher\ benefits|up\ to\ \$1050\ mambo\ voucher\ benefit|up\ to\ \$1050\ mambo\ voucher\ benefits|mambo\ voucher\ benefit\ for\ dogs|mambo\ voucher\ benefits\ for\ dogs|mambo\ voucher\ benefit\ for\ cats|mambo\ voucher\ benefits\ for\ cats|mambo\ voucher\ benefit\ for\ pet\ owners|mambo\ voucher\ benefits\ for\ pet\ owners|mambo\ voucher\ benefit\ \(dogs\)|mambo\ voucher\ benefits\ \(dogs\)|mambo\ voucher\ benefit\ \(cats\)|mambo\ voucher\ benefits\ \(cats\)|mambo\ voucher\ benefit\ 3x\ a\ month|mambo\ voucher\ benefits\ 3x\ a\ month|mambo\ voucher\ benefit\ 3x\ per\ month|mambo\ voucher\ benefits\ 3x\ per\ month|mambo\ voucher\ benefit\ 3x\ monthly|mambo\ voucher\ benefits\ 3x\ monthly|mambo\ voucher\ benefit\ twice\ per\ month|mambo\ voucher\ benefits\ twice\ per\ month|mambo\ voucher\ benefit\ once\ per\ month|mambo\ voucher\ benefits\ once\ per\ month|mambo\ voucher\ benefit\ for\ teams|mambo\ voucher\ benefits\ for\ teams|mambo\ voucher\ benefit\ for\ the\ teams|mambo\ voucher\ benefits\ for\ the\ teams|mambo\ voucher\ benefit\ payment|mambo\ voucher\ benefits\ payment|mambo\ voucher\ benefit\ payments|mambo\ voucher\ benefits\ payments|mambo\ voucher\ benefit\ contribution|mambo\ voucher\ benefits\ contribution|mambo\ voucher\ benefit\ contributions|mambo\ voucher\ benefits\ contributions|mambo\ voucher\ benefit\ program\ \$400|mambo\ voucher\ benefits\ program\ \$400|mambo\ voucher\ benefit\ package\ \$400|mambo\ voucher\ benefits\ package\ \$400|mambo\ voucher\ benefit\ plan\ \$400|mambo\ voucher\ benefits\ plan\ \$400|mambo\ voucher\ benefit\ program\ worth\ \$400|mambo\ voucher\ benefits\ program\ worth\ \$400|mambo\ voucher\ benefit\ package\ worth\ \$400|mambo\ voucher\ benefits\ package\ worth\ \$400|free\ mambo\ voucher\ benefit\ \$400|free\ mambo\ voucher\ benefits\ \$400|mambo\ voucher\ benefit\ for\ staff\?|mambo\ voucher\ benefits\ for\ staff\?|mambo\ voucher\ benefit\ for\ employees\?|mambo\ voucher\ benefits\ for\ employees\?|mambo\ voucher\ benefit\ for\ staff:|mambo\ voucher\ benefits\ for\ staff:|mambo\ voucher\ benefit\ for\ employees:|mambo\ voucher\ benefits\ for\ employees:|mambo\ voucher\ benefit\ for\ team\?|mambo\ voucher\ benefits\ for\ team\?|mambo\ voucher\ benefit\ for\ teams\?|mambo\ voucher\ benefits\ for\ teams\?|mambo\ voucher\ benefits\ for\ directors|mambo\ voucher\ benefits\ on\ joining|the\ mambo\ voucher\ benefits\ for\ employees|mambo\ voucher\ benefits\ package\ provided|mambo\ voucher\ benefits\ for\ gig\ workers|mambo\ voucher\ benefits\ worth\ \$200|mambo\ voucher\ benefits\ program\ on\ site|mambo\ voucher\ benefit\ \$250|mambo\ voucher\ benefit\ for\ ferrets|mambo\ voucher\ benefits\ for\ ferrets|mambo\ voucher\ benefit\ administration|mambo\ voucher\ benefits\ administration|mambo\ voucher\ benefit\ provided\ monthly|mambo\ voucher\ benefits\ provided\ monthly|mambo\ voucher\ benefits\ for\ nurses|mambo\ voucher\ benefits\ for\ drivers|mambo\ voucher\ benefit\ for\ all\ nurses|mambo\ voucher\ benefits\ for\ all\ nurses|mambo\ voucher\ benefit\ of\ \$12345|mambo\ voucher\ benefits\ of\ \$12345|mambo\ voucher\ benefit\ worth\ \$12345|mambo\ voucher\ benefits\ worth\ \$12345|mambo\ voucher\ benefit\ up\ to\ \$12345|mambo\ voucher\ benefits\ up\ to\ \$12345|mambo\ voucher\ benefit\ \$12345|mambo\ voucher\ benefits\ \$12345|\$12345\ mambo\ voucher\ benefit|\$12345\ mambo\ voucher\ benefits|up\ to\ \$12345\ mambo\ voucher\ benefit|up\ to\ \$12345\ mambo\ voucher\ benefits|a\ mambo\-voucher\-benefits|a\ mambo\-voucher\-benefit\ program|a\ mambo\-voucher\-benefits\ program|a\ mambo\-voucher\-benefit\ plan|a\ mambo\-voucher\-benefits\ plan|a\ mambo\-voucher\-benefit\ package|a\ mambo\-voucher\-benefits\ package|the\ mambo\-voucher\-benefit\ program|the\ mambo\-voucher\-benefits\ program|the\ mambo\-voucher\-benefit\ plan|the\ mambo\-voucher\-benefits\ plan|the\ mambo\-voucher\-benefit\ package|the\ mambo\-voucher\-benefits\ package|complimentary\ mambo\ voucher\ benefit\ for\ volunteers|complimentary\ mambo\ voucher\ benefits\ for\ volunteers|complimentary\ mambo\ voucher\ benefit\ for\ dependents|complimentary\ mambo\ voucher\ benefits\ for\ dependents|complimentary\ mambo\ voucher\ benefit\ for\ staff|complimentary\ mambo\ voucher\ benefits\ for\ staff|complimentary\ mambo\ voucher\ benefit\ for\ employees|complimentary\ mambo\ voucher\ benefits\ for\ employees|complimentary\ mambo\-voucher\-benefit|complimentary\ mambo\-voucher\-benefits|yearly\ mambo\ voucher\ benefit\ for\ volunteers|yearly\ mambo\ voucher\ benefits\ for\ volunteers|yearly\ mambo\ voucher\ benefit\ for\ dependents|yearly\ mambo\ voucher\ benefits\ for\ dependents|yearly\ mambo\ voucher\ benefit\ for\ staff|yearly\ mambo\ voucher\ benefits\ for\ staff|yearly\ mambo\ voucher\ benefit\ for\ employees|yearly\ mambo\ voucher\ benefits\ for\ employees|yearly\ mambo\-voucher\-benefit|yearly\ mambo\-voucher\-benefits|mambo\ voucher\ benefit\ for\ all\ volunteers|mambo\ voucher\ benefits\ for\ all\ volunteers|mambo\ voucher\ benefit\ for\ all\ dependents|mambo\ voucher\ benefits\ for\ all\ dependents|mambo\ voucher\ benefit\ program\ for\ volunteers|mambo\ voucher\ benefits\ program\ for\ volunteers|mambo\ voucher\ benefit\ program\ for\ dependents|mambo\ voucher\ benefits\ program\ for\ dependents|mambo\ voucher\ benefit\ plan\ for\ volunteers|mambo\ voucher\ benefits\ plan\ for\ volunteers|mambo\ voucher\ benefit\ plan\ for\ dependents|mambo\ voucher\ benefits\ plan\ for\ dependents|the\ mambo\ voucher\-benefit|free\ mambo\-voucher\-benefit|free\ mambo\-voucher\-benefits|monthly\ mambo\-voucher\-benefit|monthly\ mambo\-voucher\-benefits|our\ mambo\-voucher\-benefit|our\ mambo\-voucher\-benefits|your\ mambo\-voucher\-benefit|your\ mambo\-voucher\-benefits|with\ mambo\-voucher\-benefit|with\ mambo\-voucher\-benefits|includes\ mambo\-voucher\-benefit|includes\ mambo\-voucher\-benefits|includes\ a\ mambo\-voucher\-benefit|includes\ a\ mambo\-voucher\-benefits|includes\ the\ mambo\-voucher\-benefit|includes\ the\ mambo\-voucher\-benefits|with\ a\ mambo\-voucher\-benefit|with\ a\ mambo\-voucher\-benefits|with\ the\ mambo\-voucher\-benefit|with\ the\ mambo\-voucher\-benefits|free\ mambo\ voucher\-benefit|free\ mambo\ voucher\-benefits|monthly\ mambo\ voucher\-benefit|monthly\ mambo\ voucher\-benefits|our\ mambo\ voucher\-benefit|our\ mambo\ voucher\-benefits|mambo\-voucher\-benefit\ program|mambo\-voucher\-benefits\ program|free\ mambo\-voucher\-benefit\ program|monthly\ mambo\-voucher\-benefit\ program|mambo\-voucher\-benefit\ plan|mambo\-voucher\-benefits\ plan|free\ mambo\-voucher\-benefit\ plan|monthly\ mambo\-voucher\-benefit\ plan|mambo\-voucher\-benefit\ package|mambo\-voucher\-benefits\ package|free\ mambo\-voucher\-benefit\ package|monthly\ mambo\-voucher\-benefit\ package|\(mambo\-voucher\-benefit\)|\(mambo\-voucher\-benefits\)|\(mambo\ voucher\ benefits\)|\(mambo\-voucher\ benefit\)|\(mambo\-voucher\ benefits\)|mambo\-voucher\-benefit\.\.\.|mambo\-voucher\-benefits\.\.\.|excellent\ mambo\ voucher\ benefit|excellent\ mambo\ voucher\ benefits|excellent\ mambo\-voucher\-benefit|excellent\ mambo\-voucher\-benefits|generous\ mambo\-voucher\-benefit|generous\ mambo\-voucher\-benefits|a\ generous\ mambo\ voucher\ benefit|a\ generous\ mambo\ voucher\ benefits|a\ generous\ mambo\-voucher\-benefit|a\ generous\ mambo\-voucher\-benefits|the\ generous\ mambo\ voucher\ benefit|the\ generous\ mambo\ voucher\ benefits|the\ generous\ mambo\-voucher\-benefit|the\ generous\ mambo\-voucher\-benefits|great\ mambo\-voucher\-benefit|great\ mambo\-voucher\-benefits|fantastic\ mambo\ voucher\ benefit|fantastic\ mambo\ voucher\ benefits|fantastic\ mambo\-voucher\-benefit|fantastic\ mambo\-voucher\-benefits|amazing\ mambo\-voucher\-benefit|amazing\ mambo\-voucher\-benefits|superb\ mambo\ voucher\ benefit|superb\ mambo\ voucher\ benefits|superb\ mambo\-voucher\-benefit|superb\ mambo\-voucher\-benefits|outstanding\ mambo\-voucher\-benefit|outstanding\ mambo\-voucher\-benefits|incredible\ mambo\ voucher\ benefit|incredible\ mambo\ voucher\ benefits|incredible\ mambo\-voucher\-benefit|incredible\ mambo\-voucher\-benefits|mambo\ voucher\ benefit\ provided\ to\ staff|mambo\ voucher\ benefits\ provided\ to\ staff|mambo\ voucher\ benefit\ provided\ to\ employees|mambo\ voucher\ benefits\ provided\ to\ employees|mambo\ voucher\ benefit\ provided\ to\ all\ staff|mambo\ voucher\ benefits\ provided\ to\ all\ staff|mambo\ voucher\ benefit\ provided\ to\ all\ employees|mambo\ voucher\ benefits\ provided\ to\ all\ employees|mambo\ voucher\ benefit\ on\ offer|mambo\ voucher\ benefits\ on\ offer|mambo\ voucher\ benefit\ after\ 30\ days|mambo\ voucher\ benefits\ after\ 30\ days|mambo\ voucher\ benefit\ after\ 60\ days|mambo\ voucher\ benefits\ after\ 60\ days|mambo\ voucher\ benefit\ after\ 90\ days|mambo\ voucher\ benefits\ after\ 90\ days|mambo\ voucher\ benefit\ after\ 3\ months|mambo\ voucher\ benefits\ after\ 3\ months|mambo\ voucher\ benefit\ after\ six\ months|mambo\ voucher\ benefits\ after\ six\ months|mambo\ voucher\ benefits\ worth\ \$500|mambo\ voucher\ benefits\ worth\ \$100|mambo\ voucher\ benefit\ valued\ at\ \$500|mambo\ voucher\ benefits\ valued\ at\ \$500|mambo\ voucher\ benefit\ worth\ 500|mambo\ voucher\ benefits\ worth\ 500|mambo\ voucher\ benefit\ worth\ 500\ dollars|mambo\ voucher\ benefits\ worth\ 500\ dollars|a\ mambo\ voucher\ benefit\ on\ offer|the\ mambo\ voucher\ benefit\ on\ offer|mambo﻿voucher﻿benefit|mambo﻿voucher﻿benefits|mambo\ voucher﻿benefit|mambo\ voucher﻿benefits|mambo﻿voucher\ benefit|plus\ a\ mambo\ voucher\ benefit|plus\ a\ mambo\ voucher\ benefits|plus\ a\ mambo\-voucher\-benefit|plus\ a\ mambo\-voucher\-benefits|also\ a\ mambo\ voucher\ benefit|also\ a\ mambo\ voucher\ benefits|also\ a\ mambo\-voucher\-benefit|also\ a\ mambo\-voucher\-benefits|plus\ the\ mambo\ voucher\ benefit|plus\ the\ mambo\ voucher\ benefits|plus\ the\ mambo\-voucher\-benefit|plus\ the\ mambo\-voucher\-benefits|also\ the\ mambo\ voucher\ benefit|also\ the\ mambo\ voucher\ benefits|also\ the\ mambo\-voucher\-benefit|also\ the\ mambo\-voucher\-benefits|plus\ mambo\-voucher\-benefit|plus\ mambo\-voucher\-benefits|also\ mambo\-voucher\-benefit|also\ mambo\-voucher\-benefits|mambo\ voucher\ benefit\ worth\ up\ to\ \$500|mambo\ voucher\ benefits\ worth\ up\ to\ \$500|mambo\ voucher\ benefit\ worth\ up\ to\ \$100|mambo\ voucher\ benefits\ worth\ up\ to\ \$100|mambo\ voucher\ benefit\ worth\ up\ to\ \$250|mambo\ voucher\ benefits\ worth\ up\ to\ \$250|mambo\ voucher\ benefit\ worth\ up\ to\ \$1000|mambo\ voucher\ benefits\ worth\ up\ to\ \$1000|mambo\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|mambo\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|mambo\ voucher\ benefit\ on\ offer\ now|mambo\ voucher\ benefits\ on\ offer\ now|mambo\ voucher\ benefit\ after\ three\ months|mambo\ voucher\ benefits\ after\ three\ months|mambo\ voucher\ benefit\ after\ 6\ months|mambo\ voucher\ benefits\ after\ 6\ months|mambo\ voucher\ benefit\ after\ one\ year|mambo\ voucher\ benefits\ after\ one\ year|mambo\ voucher\ benefit\ after\ 1\ year|mambo\ voucher\ benefits\ after\ 1\ year|mambo\ voucher\ benefit\ after\ 12\ months|mambo\ voucher\ benefits\ after\ 12\ months|mambo\ voucher\ benefit\ from\ day\ 1|mambo\ voucher\ benefits\ from\ day\ 1|mambo\ voucher\ benefit\ starting\ day\ one|mambo\ voucher\ benefits\ starting\ day\ one|mambo\ voucher\ benefit\ after\ 90\ days\ of\ employment|mambo\ voucher\ benefits\ after\ 90\ days\ of\ employment|mambo\ voucher\ benefit\ provided\ to\ all\ team\ members|mambo\ voucher\ benefits\ provided\ to\ all\ team\ members|mambo\ voucher\ benefits\ for\ all\ team\ members|a\ mambo\ voucher\ benefit\ worth\ \$500|the\ mambo\ voucher\ benefit\ worth\ \$500|a\ mambo\ voucher\ benefits\ on\ offer|the\ mambo\ voucher\ benefits\ on\ offer|a\ mambo\ voucher\ benefit\ on\ offer\ now|the\ mambo\ voucher\ benefit\ on\ offer\ now|plus\ a\ mambo\ voucher\ benefit\ program|also\ a\ mambo\ voucher\ benefit\ program|mambo\ voucher\ benefit\ program\ on\ offer|mambo\ voucher\ benefits\ program\ on\ offer|mambo\ voucher\ benefit\ perk\ on\ offer|mambo\ voucher\ benefits\ perk\ on\ offer|mambo\ voucher\ benefit\ etc|mambo\ voucher\ benefits\ etc|mambo\ voucher\ benefit\ etc\.|mambo\ voucher\ benefits\ etc\.|mambo\ voucher\ benefit\ provided!|mambo\ voucher\ benefits\ provided!|mambo\ voucher\ benefit\ as\ standard|mambo\ voucher\ benefits\ as\ standard|mambo\ voucher\ benefit\ included\ now|mambo\ voucher\ benefits\ included\ now|mambo\ voucher\ benefit\ included\ daily|mambo\ voucher\ benefits\ included\ daily|mambo\ voucher\ benefit\ included\ weekly|mambo\ voucher\ benefits\ included\ weekly|mambo\ voucher\ benefit\ included\ monthly|mambo\ voucher\ benefits\ included\ monthly|mambo\ voucher\ benefit\ included\ today|mambo\ voucher\ benefits\ included\ today|mambo\ voucher\ benefit\ provided\ now|mambo\ voucher\ benefits\ provided\ now|mambo\ voucher\ benefit\ provided\ daily|mambo\ voucher\ benefits\ provided\ daily|mambo\ voucher\ benefit\ provided\ today|mambo\ voucher\ benefits\ provided\ today|a\ mambo\ voucher\ benefit!|a\ mambo\ voucher\ benefits!|the\ mambo\ voucher\ benefit!|a\ mambo\ voucher\ benefit\ included\ now|the\ mambo\ voucher\ benefit\ included\ now|a\ mambo\ voucher\ benefit\ etc|the\ mambo\ voucher\ benefit\ etc|mambo\-voucher\-benefit\ etc|mambo\-voucher\-benefits\ etc|mambo\-voucher\-benefit\ included\ now|mambo\-voucher\-benefits\ included\ now|mambo\ voucher\ benefit\ upon\ hire|mambo\ voucher\ benefits\ upon\ hire|mambo\ voucher\ benefit\ on\ hire|mambo\ voucher\ benefits\ on\ hire|mambo\ voucher\ benefit\ at\ hire|mambo\ voucher\ benefits\ at\ hire|mambo\ voucher\ benefit\ upon\ hiring|mambo\ voucher\ benefits\ upon\ hiring|mambo\ voucher\ benefit\ when\ hired|mambo\ voucher\ benefits\ when\ hired|mambo\ voucher\ benefit\ after\ hiring|mambo\ voucher\ benefits\ after\ hiring|mambo\ voucher\ benefit\ upon\ starting|mambo\ voucher\ benefits\ upon\ starting|mambo\ voucher\ benefit\ on\ starting|mambo\ voucher\ benefits\ on\ starting|mambo\ voucher\ benefit\ upon\ joining\ us|mambo\ voucher\ benefits\ upon\ joining\ us|mambo\ voucher\ benefit\ upon\ employment|mambo\ voucher\ benefits\ upon\ employment|mambo\ voucher\ benefit\ on\ employment|mambo\ voucher\ benefits\ on\ employment|mambo\ voucher\ benefit\ from\ hire|mambo\ voucher\ benefits\ from\ hire|mambo\ voucher\ benefit\ upon\ onboarding|mambo\ voucher\ benefits\ upon\ onboarding|mambo\ voucher\ benefit\ after\ onboarding|mambo\ voucher\ benefits\ after\ onboarding|mambo\ voucher\ benefit\ upon\ acceptance|mambo\ voucher\ benefits\ upon\ acceptance|mambo\ voucher\ benefit\ on\ acceptance|mambo\ voucher\ benefits\ on\ acceptance|a\ mambo\ voucher\ benefit\ upon\ hire|the\ mambo\ voucher\ benefit\ upon\ hire|mambo\-voucher\-benefit\ upon\ hire|mambo\-voucher\-benefits\ upon\ hire|mambo\ voucher\ benefit\ effective\ immediately|mambo\ voucher\ benefits\ effective\ immediately|mambo\ voucher\ benefit\ effective\ on\ hire|mambo\ voucher\ benefits\ effective\ on\ hire|mambo\ voucher\ benefit\ effective\ upon\ hire|mambo\ voucher\ benefits\ effective\ upon\ hire|mambo\ voucher\ benefit\ starting\ immediately|mambo\ voucher\ benefits\ starting\ immediately|mambo\ voucher\ benefit\ available\ immediately|mambo\ voucher\ benefits\ available\ immediately|mambo\ voucher\ benefit\ from\ the\ start|mambo\ voucher\ benefits\ from\ the\ start|mambo\ voucher\ benefit\ right\ away|mambo\ voucher\ benefits\ right\ away|mambo\ voucher\ benefit\ on\ day\ one|mambo\ voucher\ benefits\ on\ day\ one|mambo\ voucher\ benefit\ from\ your\ first\ day|mambo\ voucher\ benefits\ from\ your\ first\ day|mambo\ voucher\ benefit\ on\ your\ first\ day|mambo\ voucher\ benefits\ on\ your\ first\ day|mambo\ voucher\ benefit\ from\ your\ start\ date|mambo\ voucher\ benefits\ from\ your\ start\ date|mambo\ voucher\ benefit\ on\ your\ start\ date|mambo\ voucher\ benefits\ on\ your\ start\ date|mambo\ voucher\ benefit\ upon\ your\ start\ date|mambo\ voucher\ benefits\ upon\ your\ start\ date|mambo\ voucher\ benefit\ effective\ day\ one|mambo\ voucher\ benefits\ effective\ day\ one|mambo\ voucher\ benefit\ starting\ day\ 1|mambo\ voucher\ benefits\ starting\ day\ 1|mambo\ voucher\ benefit\ from\ the\ first\ day|mambo\ voucher\ benefits\ from\ the\ first\ day|a\ mambo\ voucher\ benefit\ effective\ immediately|the\ mambo\ voucher\ benefit\ effective\ immediately|mambo\-voucher\-benefit\ effective\ immediately|mambo\-voucher\-benefits\ effective\ immediately|mambo\ voucher\ benefit\ on\ request|mambo\ voucher\ benefits\ on\ request|mambo\ voucher\ benefit\ upon\ request|mambo\ voucher\ benefits\ upon\ request|mambo\ voucher\ benefit\ by\ request|mambo\ voucher\ benefits\ by\ request|mambo\ voucher\ benefit\ available\ on\ request|mambo\ voucher\ benefits\ available\ on\ request|mambo\ voucher\ benefit\ available\ upon\ request|mambo\ voucher\ benefits\ available\ upon\ request|mambo\ voucher\ benefit\ on\ demand|mambo\ voucher\ benefits\ on\ demand|mambo\ voucher\ benefit\ upon\ demand|mambo\ voucher\ benefits\ upon\ demand|mambo\ voucher\ benefit\ by\ demand|mambo\ voucher\ benefits\ by\ demand|mambo\ voucher\ benefit\ available\ on\ demand|mambo\ voucher\ benefits\ available\ on\ demand|mambo\ voucher\ benefit\ when\ requested|mambo\ voucher\ benefits\ when\ requested|mambo\ voucher\ benefit\ if\ requested|mambo\ voucher\ benefits\ if\ requested|mambo\ voucher\ benefit\ as\ requested|mambo\ voucher\ benefits\ as\ requested|mambo\ voucher\ benefit\ on\ application|mambo\ voucher\ benefits\ on\ application|mambo\ voucher\ benefit\ upon\ application|mambo\ voucher\ benefits\ upon\ application|mambo\ voucher\ benefit\ by\ application|mambo\ voucher\ benefits\ by\ application|mambo\ voucher\ benefit\ when\ you\ apply|mambo\ voucher\ benefits\ when\ you\ apply|a\ mambo\ voucher\ benefit\ on\ request|the\ mambo\ voucher\ benefit\ on\ request|mambo\-voucher\-benefit\ on\ request|mambo\-voucher\-benefits\ on\ request|mambo\ voucher\ benefit\ tax\-free|mambo\ voucher\ benefits\ tax\-free|mambo\ voucher\ benefit\ tax\ free|mambo\ voucher\ benefits\ tax\ free|mambo\ voucher\ benefit\ pre\-tax|mambo\ voucher\ benefits\ pre\-tax|mambo\ voucher\ benefit\ post\-tax|mambo\ voucher\ benefits\ post\-tax|mambo\ voucher\ benefit\ after\ tax|mambo\ voucher\ benefits\ after\ tax|mambo\ voucher\ benefit\ before\ tax|mambo\ voucher\ benefits\ before\ tax|mambo\ voucher\ benefit\ tax\ exempt|mambo\ voucher\ benefits\ tax\ exempt|mambo\ voucher\ benefit\ tax\-exempt|mambo\ voucher\ benefits\ tax\-exempt|mambo\ voucher\ benefit\ grossed\ up|mambo\ voucher\ benefits\ grossed\ up|mambo\ voucher\ benefit\ net\ of\ tax|mambo\ voucher\ benefits\ net\ of\ tax|mambo\ voucher\ benefit\ tax\ advantaged|mambo\ voucher\ benefits\ tax\ advantaged|mambo\ voucher\ benefit\ tax\-advantaged|mambo\ voucher\ benefits\ tax\-advantaged|mambo\ voucher\ benefit\ with\ tax\ relief|mambo\ voucher\ benefits\ with\ tax\ relief|mambo\ voucher\ benefit\ including\ tax\ relief|mambo\ voucher\ benefits\ including\ tax\ relief|mambo\ voucher\ benefit\ tax\ deductible|mambo\ voucher\ benefits\ tax\ deductible|mambo\ voucher\ benefit\ tax\-deductible|mambo\ voucher\ benefits\ tax\-deductible|a\ mambo\ voucher\ benefit\ tax\-free|the\ mambo\ voucher\ benefit\ tax\-free|mambo\-voucher\-benefit\ tax\-free|mambo\-voucher\-benefits\ tax\-free|mambo\ voucher\ benefit\ paid\ in\ cash|mambo\ voucher\ benefits\ paid\ in\ cash|mambo\ voucher\ benefit\ paid\ by\ card|mambo\ voucher\ benefits\ paid\ by\ card|mambo\ voucher\ benefit\ paid\ via\ payroll|mambo\ voucher\ benefits\ paid\ via\ payroll|mambo\ voucher\ benefit\ in\ cash|mambo\ voucher\ benefits\ in\ cash|mambo\ voucher\ benefit\ by\ cheque|mambo\ voucher\ benefits\ by\ cheque|mambo\ voucher\ benefit\ by\ check|mambo\ voucher\ benefits\ by\ check|mambo\ voucher\ benefit\ via\ bank\ transfer|mambo\ voucher\ benefits\ via\ bank\ transfer|mambo\ voucher\ benefit\ by\ bank\ transfer|mambo\ voucher\ benefits\ by\ bank\ transfer|mambo\ voucher\ benefit\ direct\ deposit|mambo\ voucher\ benefits\ direct\ deposit|mambo\ voucher\ benefit\ in\ advance|mambo\ voucher\ benefits\ in\ advance|mambo\ voucher\ benefit\ in\ arrears|mambo\ voucher\ benefits\ in\ arrears|mambo\ voucher\ benefit\ upfront|mambo\ voucher\ benefits\ upfront|mambo\ voucher\ benefit\ on\ payday|mambo\ voucher\ benefits\ on\ payday|mambo\ voucher\ benefit\ paid\ monthly|mambo\ voucher\ benefits\ paid\ monthly|mambo\ voucher\ benefit\ paid\ weekly|mambo\ voucher\ benefits\ paid\ weekly|mambo\ voucher\ benefit\ paid\ annually|mambo\ voucher\ benefits\ paid\ annually|a\ mambo\ voucher\ benefit\ paid\ in\ cash|the\ mambo\ voucher\ benefit\ paid\ in\ cash|mambo\-voucher\-benefit\ paid\ in\ cash|mambo\-voucher\-benefits\ paid\ in\ cash|mambo\ voucher\ benefit\ subject\ to\ approval|mambo\ voucher\ benefits\ subject\ to\ approval|mambo\ voucher\ benefit\ upon\ approval|mambo\ voucher\ benefits\ upon\ approval|mambo\ voucher\ benefit\ after\ approval|mambo\ voucher\ benefits\ after\ approval|mambo\ voucher\ benefit\ with\ manager\ approval|mambo\ voucher\ benefits\ with\ manager\ approval|mambo\ voucher\ benefit\ subject\ to\ eligibility|mambo\ voucher\ benefits\ subject\ to\ eligibility|mambo\ voucher\ benefit\ if\ eligible|mambo\ voucher\ benefits\ if\ eligible|mambo\ voucher\ benefit\ when\ eligible|mambo\ voucher\ benefits\ when\ eligible|mambo\ voucher\ benefit\ for\ eligible\ employees|mambo\ voucher\ benefits\ for\ eligible\ employees|mambo\ voucher\ benefit\ for\ eligible\ staff|mambo\ voucher\ benefits\ for\ eligible\ staff|mambo\ voucher\ benefit\ while\ supplies\ last|mambo\ voucher\ benefits\ while\ supplies\ last|mambo\ voucher\ benefit\ limited\ availability|mambo\ voucher\ benefits\ limited\ availability|mambo\ voucher\ benefit\ first\ come\ first\ served|mambo\ voucher\ benefits\ first\ come\ first\ served|mambo\ voucher\ benefit\ subject\ to\ change|mambo\ voucher\ benefits\ subject\ to\ change|mambo\ voucher\ benefit\ may\ change|mambo\ voucher\ benefits\ may\ change|mambo\ voucher\ benefit\ at\ company\ discretion|mambo\ voucher\ benefits\ at\ company\ discretion|mambo\ voucher\ benefit\ with\ approval|mambo\ voucher\ benefits\ with\ approval|a\ mambo\ voucher\ benefit\ subject\ to\ approval|the\ mambo\ voucher\ benefit\ subject\ to\ approval|mambo\-voucher\-benefit\ subject\ to\ approval|mambo\-voucher\-benefits\ subject\ to\ approval|mambo\ voucher\ benefit\ via\ payroll|mambo\ voucher\ benefits\ via\ payroll|mambo\ voucher\ benefit\ through\ payroll|mambo\ voucher\ benefits\ through\ payroll|mambo\ voucher\ benefit\ enrollment|mambo\ voucher\ benefits\ enrollment|mambo\ voucher\ benefit\ enrolment|mambo\ voucher\ benefits\ enrolment|mambo\ voucher\ benefit\ for\ households|mambo\ voucher\ benefits\ for\ households|mambo\ voucher\ benefit\ \(hybrid\)|mambo\ voucher\ benefits\ \(hybrid\)|mambo\ voucher\ benefits\ \(remote\)|mambo\ voucher\ benefit\ \(onsite\)|mambo\ voucher\ benefits\ \(onsite\)|mambo\ voucher\ benefit\ payroll\ deduction|mambo\ voucher\ benefits\ payroll\ deduction|competitive\ mambo\ voucher\ benefit|competitive\ mambo\ voucher\ benefits|a\ competitive\ mambo\ voucher\ benefit|the\ competitive\ mambo\ voucher\ benefit|mambo\-voucher\-benefit\ via\ payroll|mambo\-voucher\-benefits\ via\ payroll|mambo\-voucher\-benefit\ enrollment|mambo\-voucher\-benefits\ enrollment|competitive\ mambo\-voucher\-benefit|competitive\ mambo\-voucher\-benefits)[.!)]?$/.test(x));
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
