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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jota\ voucher\ benefit|jota\ voucher\ benefit\ program|jota\ voucher\ provided\ benefit|jota\ voucher\ allowance\ benefit|jota\ voucher\ stipend\ benefit|jota\ voucher\ coverage\ benefit|jota\ voucher\ perk\ benefit\ program|jota\ voucher\ access\ benefit\ program|jota\ voucher\ benefit\ provided|employee\ jota\ voucher\ benefit|jota\ voucher\ benefit\ program\ provided|jota\ voucher\ benefits|jota\ voucher\ benefit\ included|jota\ voucher\ benefit\ package|includes\ jota\ voucher\ benefit|free\ jota\ voucher\ benefit|jota\ voucher\ benefit\-program|jota\-voucher\ benefit\-program|jota\ voucher\ benefit\ plan|jota\ voucher\ benefit\ offered|jota\ voucher\ benefits\ program|jota\ voucher\-benefit|jota\-voucher\ benefit|jota\-voucher\-benefit|jota\ voucher\-benefit\ program|jota\ voucher\ benefits\ package|employee\ jota\ voucher\ benefits|jota\ voucher\ benefits\ included|jota\-voucher\ benefits|jota\ voucher\ benefits\ plan|jota\ voucher\ benefits\ offered|includes\ jota\ voucher\ benefits|free\ jota\ voucher\ benefits|a\ jota\ voucher\ benefit|the\ jota\ voucher\ benefit|\(jota\ voucher\ benefit\)|jota\ voucher\ benefit\?|jota\ voucher\ benefit:|jota\ voucher\ benefits\ program\ provided|jota–voucher\ benefit|a\ jota\ voucher\ benefits|the\ jota\ voucher\ benefits|free\ jota\ voucher\ benefits\ program|includes\ jota\ voucher\ benefit\ program|free\ jota\ voucher\ benefit\ program|jota\ voucher\ benefit\ available|jota\ voucher\ benefits\ available|employee\ jota\ voucher\ benefits\ program|our\ jota\ voucher\ benefit|with\ jota\ voucher\ benefit|jota\ voucher–benefit|jota\ voucher\ benefit\ for\ employees|jota\ voucher\ benefits\ for\ employees|jota\ voucher\ benefit\ for\ all\ employees|jota\ voucher\ benefits\ for\ all\ employees|jota\ voucher\ benefit\ for\ staff|jota\ voucher\ benefits\ for\ staff|jota\ voucher\ benefit\ for\ all\ staff|jota\ voucher\ benefits\ for\ all\ staff|jota—voucher\ benefit|jota\ voucher—benefit|jota—voucher\ benefits|jota\ voucher—benefits|jota–voucher\ benefits|jota\ voucher–benefits|jota\ voucher\-benefits|jota\-voucher\-benefits|jota\ voucher\-benefits\ program|jota\-voucher\ benefits\ program|jota\-voucher\ benefit\ program|jota\-voucher\ benefit\ plan|jota\-voucher\ benefits\ plan|jota\ voucher\ benefit\ programs|jota\ voucher\ benefits\ programs|jota\ voucher\ benefits\-program|jota–voucher\ benefit\ program|jota—voucher\ benefit\ program|a\ jota\ voucher\ benefit\ program|the\ jota\ voucher\ benefit\ program|a\ jota\ voucher\ benefits\ program|jota–voucher–benefit|jota–voucher–benefits|jota—voucher—benefit|jota\ voucher\ benefit\ for\ team|jota\ voucher\ benefits\ for\ team|jota\ voucher\ benefit\ for\ the\ team|jota\ voucher\ benefits\ for\ the\ team|including\ jota\ voucher\ benefit|including\ jota\ voucher\ benefits|includes\ a\ jota\ voucher\ benefit|includes\ the\ jota\ voucher\ benefit|including\ a\ jota\ voucher\ benefit|including\ the\ jota\ voucher\ benefit|your\ jota\ voucher\ benefit|jota\ voucher\ benefit\ packages|jota\ voucher\ benefit\ plans|jota\ voucher\ benefits\ packages|jota\ voucher\ benefits\ plans|jota\ voucher\ benefit\ for\ everyone|jota\ voucher\ benefits\ for\ everyone|jota\ voucher\ benefit\ for\ members|jota\ voucher\ benefit\ for\ workers|jota—voucher—benefits|jota\ voucher\ benefit\ for\ team\ members|jota\ voucher\ benefits\ for\ team\ members|jota\ voucher\ benefit\ for\ colleagues|jota\ voucher\ benefits\ for\ colleagues|jota\ voucher\ benefit\ for\ teammates|jota\ voucher\ benefits\ for\ teammates|jota\ voucher\ benefits\ for\ workers|jota\ voucher\ benefit\ for\ all\ workers|jota\ voucher\ benefit\ for\ personnel|jota\ voucher\ benefits\ for\ personnel|jota\ voucher\ benefits\ for\ all\ workers|jota\ voucher\ benefit\ for\ all\ colleagues|jota\ voucher\ benefits\ for\ all\ colleagues|jota\ voucher\ benefit\ for\ all\ teammates|jota\ voucher\ benefits\ for\ all\ teammates|jota\ voucher\ benefit\ for\ all\ personnel|jota\ voucher\ benefits\ for\ all\ personnel|jota\ voucher\ benefits\ for\ all\ members|jota\ voucher\ benefit\ for\ all\ members|jota\ voucher\ benefit\ program\ for\ employees|jota\ voucher\ benefits\ program\ for\ employees|jota\ voucher\ benefit\ plan\ for\ staff|jota\ voucher\ benefits\ plan\ for\ staff|jota\ voucher\ benefit\ program\ for\ staff|jota\ voucher\ benefit\ plan\ for\ employees|jota\ voucher\ benefits\ program\ for\ staff|jota\ voucher\ benefits\ plan\ for\ employees|jota\ voucher\ benefit\ for\ our\ staff|jota\ voucher\ benefits\ for\ our\ staff|jota\ voucher\ benefit\ for\ our\ team|jota\ voucher\ benefits\ for\ our\ team|jota\ voucher\ benefit\ for\ our\ employees|employee\ jota\ voucher\ benefit\ program|employee\ jota\ voucher\ benefit\ plan|employees\ jota\ voucher\ benefit\ program|staff\ jota\ voucher\ benefit\ program|monthly\ jota\ voucher\ benefit|monthly\ jota\ voucher\ benefits|monthly\ jota\ voucher\ benefit\ program|monthly\ jota\ voucher\ benefits\ program|monthly\ jota\ voucher\ benefit\ plan|monthly\ jota\ voucher\ benefits\ plan|free\ jota\ voucher\ benefit\ plan|free\ jota\ voucher\ benefits\ plan|jota\ voucher\ benefit\ plan\ provided|jota\ voucher\ benefits\ plan\ provided|jota\ voucher\ benefit\ package\ provided|our\ jota\ voucher\ benefits|jota\-voucher\ benefit\ for\ staff|jota\-voucher\ benefits\ for\ staff|jota\-voucher\ benefit\ for\ employees|jota\-voucher\ benefit\ for\ team|jota\-voucher\ benefit\ for\ all\ employees|jota\-voucher\ benefit\ for\ all\ staff|jota\ voucher\ benefit\ for\ contractors|jota\ voucher\ benefits\ for\ contractors|jota\ voucher\ benefit\ scheme|jota\ voucher\ benefits\ scheme|a\ jota\-voucher\-benefit|a\ jota\-voucher\ benefit|a\ jota\ voucher\-benefit|the\ jota\-voucher\-benefit|the\ jota\-voucher\ benefits|the\ jota\ voucher\-benefits|the\ jota\-voucher\-benefits|jota\-voucher\ benefits\ programs|jota\-voucher\-benefits\ programs|jota\ voucher\-benefits\ programs|annual\ jota\ voucher\ benefit|annual\ jota\ voucher\ benefits|annual\ jota\ voucher\ benefit\ program|annual\ jota\ voucher\ benefit\ plan|jota\ voucher\ benefit\ for\ interns|jota\ voucher\ benefits\ for\ interns|jota\ voucher\ benefit\ program\ for\ interns|generous\ jota\ voucher\ benefit|generous\ jota\ voucher\ benefits|jota\ voucher\ benefit\ for\ you|jota\ voucher\ benefits\ for\ you|with\ a\ jota\ voucher\ benefit|with\ a\ jota\ voucher\ benefits|jota\ voucher\ benefit\ program\ for\ team|jota\ voucher\ benefits\ program\ for\ team|jota\ voucher\ benefit\ plan\ for\ team|jota\ voucher\ benefits\ plan\ for\ team|jota\ voucher\ benefit\ program\ for\ the\ team|jota\ voucher\ benefit\ plan\ for\ the\ team|jota\ voucher\ benefit\ program\ for\ our\ team|jota\ voucher\ benefit\ plan\ for\ our\ team|jota\ voucher\ benefit\ package\ for\ team|jota\ voucher\ benefits\ package\ for\ team|jota\ voucher\ benefit\ programs\ for\ team|jota\ voucher\ benefit\ plans\ for\ team|jota\ voucher\ benefit\ for\ new\ hires|jota\ voucher\ benefits\ for\ new\ hires|jota\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jota\ voucher\ benefit|quarterly\ jota\ voucher\ benefits|quarterly\ jota\ voucher\ benefit\ program|quarterly\ jota\ voucher\ benefit\ plan|jota\ vouchers\ benefit|jota\ vouchers\ benefits|jota\ voucher\ benefit\ monthly|jota\ voucher\ benefits\ monthly|wellness\ jota\ voucher\ benefit|jota\ voucher\ benefit\.\.\.|jota\ voucher\ benefit\ program\ for\ all\ employees|jota\ voucher\ benefit\ plan\ for\ all\ staff|jota\ voucher\ benefit\ package\ for\ employees|jota\ voucher\ benefit\ program\ for\ contractors|jota\ voucher\ benefit\ scheme\ for\ employees|jota\ voucher\ benefit\ for\ all\ team\ members|jota\ voucher\ benefit\ available\ for\ employees|jota\ voucher\ benefit\ included\ for\ staff|jota\ voucher\ benefit\ stipend|jota\ voucher\ benefit\ of\ \$100|jota\ voucher\ benefits\ program\ for\ all\ employees|jota\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jota\ voucher\ benefit|free\ monthly\ jota\ voucher\ benefits|monthly\ free\ jota\ voucher\ benefit|free\ weekly\ jota\ voucher\ benefit|free\ annual\ jota\ voucher\ benefit|free\ quarterly\ jota\ voucher\ benefit|weekly\ jota\ voucher\ benefit|weekly\ jota\ voucher\ benefits|daily\ jota\ voucher\ benefit|daily\ jota\ voucher\ benefits|generous\ jota\ voucher\ benefit\ program|generous\ jota\ voucher\ benefits\ program|generous\ jota\ voucher\ benefit\ plan|generous\ jota\ voucher\ benefit\ package|monthly\ jota\ voucher\ benefit\ package|monthly\ jota\ voucher\ benefits\ package|annual\ jota\ voucher\ benefit\ package|quarterly\ jota\ voucher\ benefit\ package|weekly\ jota\ voucher\ benefit\ package|monthly\ jota\ voucher\ stipend\ benefit|jota\ voucher\ benefit\ entitlement|jota\ voucher\ benefits\ entitlement|jota\ voucher\ benefit\ offer|jota\ voucher\ benefits\ offer|jota\ voucher\ benefit\ perk|jota\ voucher\ benefits\ perk|jota\ voucher\ benefit\ available\ for\ staff|jota\ voucher\ benefit\ \(included\)|jota\ voucher\ benefits\ \(included\)|free\ jota\ voucher\ benefit\ for\ staff|free\ jota\ voucher\ benefits\ for\ staff|free\ jota\ voucher\ benefit\ for\ employees|free\ jota\ voucher\ benefits\ for\ employees|free\ jota\ voucher\ benefit\ for\ team|free\ jota\ voucher\ benefit\ for\ all\ staff|free\ jota\ voucher\ benefit\ for\ our\ staff|free\ jota\ voucher\ benefit\ for\ our\ team|our\ jota\ voucher\ benefit\ program|our\ jota\ voucher\ benefits\ program|our\ jota\ voucher\ benefit\ plan|our\ jota\ voucher\ benefits\ plan|our\ jota\ voucher\ benefit\ package|our\ jota\ voucher\ benefits\ package|your\ jota\ voucher\ benefit\ program|your\ jota\ voucher\ benefit\ plan|jota\ voucher\ benefit\ for\ remote\ staff|jota\ voucher\ benefits\ for\ remote\ staff|jota\ voucher\ benefit\ for\ remote\ employees|jota\ voucher\ benefits\ for\ remote\ employees|jota\ voucher\ benefit\ for\ remote\ team|jota\ voucher\ benefit\ for\ remote\ workers|jota\ voucher\ benefit\ for\ remote\ team\ members|remote\ jota\ voucher\ benefit|remote\ jota\ voucher\ benefits|remote\ jota\ voucher\ benefit\ program|jota\ voucher\ benefit\ for\ hybrid\ staff|jota\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jota\ voucher\ benefit|jota\ voucher\ benefit\ for\ on\-site\ staff|staff\ jota\ voucher\ benefit|staff\ jota\ voucher\ benefits|jota\ voucher\ benefit\ schemes|jota\ voucher\ benefits\ schemes|jota\ voucher\ benefit\ of\ \$50|jota\ voucher\ benefits\ of\ \$50|jota\ voucher\ benefit\ of\ \$25|jota\ voucher\ benefit\ of\ \$200|monthly\ free\ jota\ voucher\ benefits|free\ monthly\ jota\ voucher\ benefit\ program|with\ jota\ voucher\ benefits|with\ the\ jota\ voucher\ benefit|with\ the\ jota\ voucher\ benefits|our\ jota\ voucher\ benefit\ for\ staff|our\ jota\ voucher\ benefits\ for\ staff|our\ jota\ voucher\ benefit\ for\ employees|our\ jota\ voucher\ benefit\ for\ team|your\ jota\ voucher\ benefit\ for\ staff|jota\ voucher\ benefits\ provided|jota\ voucher\ benefit\ provided\ for\ staff|weekly\ jota\ voucher\ benefit\ program|weekly\ jota\ voucher\ benefits\ program|weekly\ jota\ voucher\ benefit\ plan|daily\ jota\ voucher\ benefit\ program|jota\ voucher\ benefit\ for\ part\-timers|jota\ voucher\ benefits\ for\ part\-timers|jota\ voucher\ benefit\ for\ part\-time\ staff|jota\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jota\ voucher\ benefit|complimentary\ jota\ voucher\ benefits|jota\ voucher\ benefit\ for\ vendors|jota\ voucher\ benefits\ for\ vendors|jota\ voucher\ benefit\ onsite|jota\ voucher\ benefits\ onsite|jota\ voucher\ benefit\ on\-site|jota\ voucher\ benefit\ for\ seasonal\ staff|jota\ voucher\ benefits\ for\ seasonal\ staff|jota\ voucher\ benefit\ for\ temporary\ staff|jota\ voucher\ benefits\ for\ temporary\ staff|jota\ voucher\ benefit\ for\ contract\ staff|jota\ voucher\ benefits\ for\ contract\ staff|jota\ voucher\ benefits\ for\ on\-site\ staff|jota\ voucher\ benefits\ for\ on\-site\ employees|jota\ voucher\ benefits\ for\ hybrid\ staff|jota\ voucher\ benefits\ for\ hybrid\ employees|jota\ voucher\ benefit\ for\ hybrid\ team|jota\ voucher\ benefits\ for\ hybrid\ team|jota\ voucher\ benefits\ for\ remote\ workers|jota\ voucher\ benefit\ for\ on\-site\ team|jota\ voucher\ benefits\ for\ on\-site\ team|jota\ voucher\ benefit\ for\ on\-site\ workers|jota\ voucher\ benefits\ for\ on\-site\ workers|jota\ voucher\ benefit\ included\ for\ everyone|jota\ voucher\ benefits\ included\ for\ everyone|jota\ voucher\ benefit\ \(free\)|jota\ voucher\ benefits\ \(free\)|jota\ voucher\ benefit\ for\ seasonal\ employees|jota\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jota\ voucher\ benefit|temporary\ jota\ voucher\ benefit|jota\ voucher\ benefit\ for\ seasonal\ workers|jota\ voucher\ benefits\ for\ seasonal\ workers|jota\ voucher\ benefit\ for\ contract\ workers|jota\ voucher\ benefits\ for\ contract\ workers|jota\ voucher\ benefit\ for\ hybrid\ workers|jota\ voucher\ benefits\ for\ hybrid\ workers|jota\ voucher\ benefit\ options|jota\ voucher\ benefits\ options|jota\ voucher\ benefit\ option|jota\ voucher\ benefit\ for\ volunteers|jota\ voucher\ benefits\ for\ volunteers|jota\ voucher\ benefits\?|jota\ voucher\ benefits:|jota\ voucher\ benefits\.|jota\ voucher\ benefits!|jota\ voucher\ benefits\)|jota\ voucher\ benefit\ included\ for\ all|employees\ jota\ voucher\ benefit|employees\ jota\ voucher\ benefits|a\ jota\ voucher\ benefit\ for\ employees|a\ jota\ voucher\ benefit\ for\ staff|the\ jota\ voucher\ benefit\ for\ employees|the\ jota\ voucher\ benefit\ for\ staff|jota\ voucher\ benefit\ for\ the\ whole\ team|jota\ voucher\ benefits\ for\ the\ whole\ team|jota\ voucher\ benefit\ for\ everybody|jota\ voucher\ benefits\ for\ everybody|paid\ jota\ voucher\ benefit|paid\ jota\ voucher\ benefits|jota\ voucher\ benefit\ reimbursement|jota\ voucher\ benefits\ reimbursement|jota\ voucher\ benefit\ for\ new\ staff|jota\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jota\ voucher\ benefit|includes\ generous\ jota\ voucher\ benefit|jota\ voucher\ benefit\ for\ new\ employees|jota\ voucher\ benefits\ for\ new\ employees|jota\ voucher\ benefit\ for\ all|jota\ voucher\ benefits\ for\ all|jota\ voucher\ benefit\ for\ the\ staff|jota\ voucher\ benefits\ for\ the\ staff|jota\ voucher\ benefit\ for\ the\ employees|jota\ voucher\ benefits\ for\ the\ employees|jota\ voucher\ benefit\ for\ people|jota\ voucher\ benefits\ for\ people|jota\ voucher\ benefit\ for\ the\ office|jota\ voucher\ benefits\ for\ the\ office|offers\ jota\ voucher\ benefit|offers\ jota\ voucher\ benefits|jota\ voucher\ benefit\ at\ no\ cost|jota\ voucher\ benefits\ at\ no\ cost|jota\ voucher\ benefit\ annually|jota\ voucher\ benefits\ annually|jota\ voucher\ benefit\ yearly|jota\ voucher\ benefits\ yearly|jota\ voucher\ benefit\ for\ staff\ members|jota\ voucher\ benefits\ for\ staff\ members|jota\ voucher\ benefit\ of\ \$75|jota\ voucher\ benefit\ of\ \$150|jota\ voucher\ benefit\ of\ \$1000|yearly\ jota\ voucher\ benefit|yearly\ jota\ voucher\ benefits|we\ offer\ a\ jota\ voucher\ benefit|we\ offer\ jota\ voucher\ benefit|jota\ voucher\ benefit\ applies|jota\ voucher\ benefits\ apply|jota\ voucher\ benefit\ eligibility|jota\ voucher\ benefits\ eligibility|jota\ voucher\ benefit\ for\ freelancers|jota\ voucher\ benefits\ for\ freelancers|jota\ voucher\ benefit\ for\ gig\ workers|jota\ voucher\ benefit\ for\ shift\ workers|jota\ voucher\ benefit\ for\ night\ staff|jota\ voucher\ benefit\ for\ weekend\ staff|jota\ voucher\ benefit\ for\ hourly\ staff|jota\ voucher\ benefit\ for\ managers|jota\ voucher\ benefit\ for\ directors|jota\ voucher\ benefit\ for\ drivers|jota\ voucher\ benefit\ for\ nurses|jota\ voucher\ benefit\ for\ trainees|jota\ voucher\ benefit\ for\ part\-time\ workers|jota\ voucher\ benefits\ for\ part\-time\ workers|jota\ voucher\ benefit\ for\ full\-time\ workers|jota\ voucher\ benefits\ for\ full\-time\ workers|jota\ voucher\ benefit\ for\ our\ contractors|jota\ voucher\ benefits\ for\ our\ contractors|jota\ voucher\ benefit\ of\ \$250|jota\ voucher\ benefit\ of\ \$300|jota\ voucher\ benefit\ worth\ \$100|jota\ voucher\ benefit\ worth\ \$500|jota\ voucher\ benefit\ up\ to\ \$100|jota\ voucher\ benefits\ up\ to\ \$100|jota\ voucher\ benefit\ \(monthly\)|jota\ voucher\ benefits\ \(monthly\)|jota\ voucher\ benefit\ \(remote\)|jota\ voucher\ benefit\ \(for\ employees\)|jota\ voucher\ benefit\ subsidy|jota\ voucher\ benefit\ discount|jota\ voucher\ benefit\ voucher|subsidized\ jota\ voucher\ benefit|subsidized\ jota\ voucher\ benefits|company\ jota\ voucher\ benefit|company\ jota\ voucher\ benefits|jota\ voucher\ benefit\ –\ program|jota\ voucher\ benefit\ –\ included|jota\ voucher\ benefit!!|jota\ voucher\ benefits!!|jota\ voucher\ benefit!\?|jota\ voucher\ benefit\ for\ students|jota\ voucher\ benefits\ for\ students|jota\ voucher\ benefit\ for\ learners|jota\ voucher\ benefits\ for\ learners|jota\ voucher\ benefit\ for\ pupils|jota\ voucher\ benefit\ for\ teachers|jota\ voucher\ benefit\ for\ parents|jota\ voucher\ benefit\ for\ graduates|jota\ voucher\ benefit\ for\ alumni|jota\ voucher\ benefit\ for\ a\ student|student\ jota\ voucher\ benefit|student\ jota\ voucher\ benefits|jota\ voucher\ benefit\ credit|jota\ voucher\ benefits\ credit|jota\ voucher\ benefit\ credits|jota\ voucher\ benefit\ worth\ \$250|jota\ voucher\ benefits\ worth\ \$250|jota\ voucher\ benefit\ worth\ \$50|jota\ voucher\ benefit\ worth\ \$200|jota\ voucher\ benefit\ worth\ \$75|jota\ voucher\ benefit\ worth\ \$150|jota\ voucher\ benefit\ of\ \$500|jota\ voucher\ benefits\ of\ \$500|jota\ voucher\ benefit\ up\ to\ \$250|jota\ voucher\ benefits\ up\ to\ \$250|jota\ voucher\ benefit\ allowance|jota\ voucher\ benefits\ allowance|jota\ voucher\ benefit\ cashback|jota\ voucher\ benefit\ rebate|jota\ voucher\ benefit\ refund|jota\ voucher\ benefit\-programs|jota\ voucher\ benefits\-programs|jota\ voucher\ benefit\-plans|jota\ voucher\ benefit\-packages|jota\ voucher\ benefit–program|jota\ voucher\ benefit–programs|jota\ voucher\ benefit–plan|jota\ voucher\ benefit–plans|jota\ voucher\ benefit–package|jota\ voucher\ benefit–packages|jota\ voucher\ benefits–program|jota\ voucher\ benefits–programs|jota\ voucher\ benefit—program|jota\ voucher\ benefit—programs|jota\ voucher\ benefit—plan|jota\ voucher\ benefit—package|jota\ voucher\ benefit\ \(staff\)|jota\ voucher\ benefits\ \(staff\)|jota\ voucher\ benefit\ \(employees\)|jota\ voucher\ benefit\ \(team\)|jota\ voucher\ benefit\ \(all\ staff\)|jota\ voucher\ benefit\ \(everyone\)|jota\ voucher\ benefit\ \(for\ staff\)|no\ jota\ voucher\ benefit|no\ jota\ voucher\ benefits|jota\ voucher\ benefit\ policy|jota\ voucher\ benefits\ policy|jota\ voucher\ benefit\ policies|jota\ voucher\ benefits–plan|jota\ voucher\ benefits–plans|jota\ voucher\ benefits–package|jota\ voucher\ benefits–packages|jota\ voucher\ benefits—program|jota\ voucher\ benefits—programs|jota\ voucher\ benefits—plan|jota\ voucher\ benefits—plans|jota\ voucher\ benefits—package|jota\ voucher\ benefits—packages|jota\ voucher\ benefit—plans|jota\ voucher\ benefit—packages|jota\ voucher\ benefit\-perk|jota\ voucher\ benefit\-perks|jota\ voucher\ benefits\-perk|jota\ voucher\ benefit\-scheme|jota\ voucher\ benefit\-schemes|jota\ voucher\ benefit\-option|jota\ voucher\ benefit\-options|jota\ voucher\ benefit\-policy|jota\ voucher\ benefit\-policies|jota\ voucher\ benefit\-entitlement|jota\ voucher\ benefit\-reimbursement|jota\ voucher\ benefit\-stipend|jota\ voucher\ benefit\-allowance|a\ jota\ voucher\ benefit\ plan|a\ jota\ voucher\ benefit\ plans|a\ jota\ voucher\ benefit\ package|a\ jota\ voucher\ benefit\ packages|a\ jota\ voucher\ benefits\ plan|a\ jota\ voucher\ benefits\ package|a\ jota\ voucher\ benefit\ perk|a\ jota\ voucher\ benefit\ scheme|a\ jota\ voucher\ benefit\ policy|the\ jota\ voucher\ benefit\ plan|the\ jota\ voucher\ benefit\ package|the\ jota\ voucher\ benefits\ plan|the\ jota\ voucher\ benefits\ package|the\ jota\ voucher\ benefit\ perk|the\ jota\ voucher\ benefit\ scheme|jota\ voucher\ benefit\ today|jota\ voucher\ benefits\ today|jota\ voucher\ benefit\ now|jota\ voucher\ benefits\ now|jota\ voucher\ benefit\ plan\ today|jota\ voucher\ benefit\ program\ today|jota\ voucher\ benefit\ of\ \$400|jota\ voucher\ benefits\ of\ \$400|jota\ voucher\ benefit\ worth\ \$400|jota\ voucher\ benefits\ worth\ \$400|jota\ voucher\ benefit\ up\ to\ \$400|jota\ voucher\ benefits\ up\ to\ \$400|jota\ voucher\ benefit\ of\ \$600|jota\ voucher\ benefits\ of\ \$600|jota\ voucher\ benefit\ worth\ \$600|jota\ voucher\ benefits\ worth\ \$600|jota\ voucher\ benefit\ up\ to\ \$600|jota\ voucher\ benefits\ up\ to\ \$600|jota\ voucher\ benefit\ of\ \$800|jota\ voucher\ benefits\ of\ \$800|jota\ voucher\ benefit\ worth\ \$800|jota\ voucher\ benefits\ worth\ \$800|jota\ voucher\ benefit\ up\ to\ \$800|jota\ voucher\ benefits\ up\ to\ \$800|jota\ voucher\ benefit\ for\ dads|jota\ voucher\ benefits\ for\ dads|jota\ voucher\ benefit\ for\ fathers|jota\ voucher\ benefits\ for\ fathers|jota\ voucher\ benefits\ for\ parents|jota\ voucher\ benefit\ for\ crew|jota\ voucher\ benefits\ for\ crew|jota\ voucher\ benefit\ for\ aides|jota\ voucher\ benefits\ for\ aides|jota\ voucher\ benefit\ for\ temps|jota\ voucher\ benefits\ for\ temps|jota\ voucher\ benefit\ for\ helpers|jota\ voucher\ benefits\ for\ helpers|jota\ voucher\ benefit\ for\ apprentices|jota\ voucher\ benefits\ for\ apprentices|jota\ voucher\ benefit\ for\ applicants|jota\ voucher\ benefits\ for\ applicants|jota\ voucher\ benefit\ for\ candidates|jota\ voucher\ benefits\ for\ candidates|jota\ voucher\ benefit\ for\ executives|jota\ voucher\ benefits\ for\ executives|jota\ voucher\ benefit\ bonus|jota\ voucher\ benefits\ bonus|jota\ voucher\ benefit\ grant|jota\ voucher\ benefits\ grant|jota\ voucher\ benefit\ points|jota\ voucher\ benefits\ points|jota\ voucher\ benefit\ reward|jota\ voucher\ benefits\ reward|jota\ voucher\ benefit\ coverage|jota\ voucher\ benefits\ coverage|jota\ voucher\ benefit\ fund|jota\ voucher\ benefits\ fund|jota\ voucher\ benefit\ support|jota\ voucher\ benefits\ support|additional\ jota\ voucher\ benefit|additional\ jota\ voucher\ benefits|extra\ jota\ voucher\ benefit|extra\ jota\ voucher\ benefits|jota\ voucher\ benefit\ \$400|jota\ voucher\ benefits\ \$400|jota\ voucher\ benefit\ \$600|jota\ voucher\ benefits\ \$600|jota\ voucher\ benefit\ \$800|jota\ voucher\ benefits\ \$800|jota\ voucher\ benefit\ \$900|jota\ voucher\ benefits\ \$900|jota\ voucher\ benefit\ of\ \$900|jota\ voucher\ benefits\ of\ \$900|jota\ voucher\ benefit\ worth\ \$900|jota\ voucher\ benefits\ worth\ \$900|jota\ voucher\ benefit\ up\ to\ \$900|jota\ voucher\ benefits\ up\ to\ \$900|jota\ voucher\ benefit\ for\ moms|jota\ voucher\ benefits\ for\ moms|jota\ voucher\ benefit\ for\ mothers|jota\ voucher\ benefits\ for\ mothers|jota\ voucher\ benefit\ for\ kids|jota\ voucher\ benefits\ for\ kids|jota\ voucher\ benefit\ for\ children|jota\ voucher\ benefits\ for\ children|jota\ voucher\ benefit\ for\ seniors|jota\ voucher\ benefits\ for\ seniors|jota\ voucher\ benefit\ for\ retirees|jota\ voucher\ benefits\ for\ retirees|jota\ voucher\ benefit\ for\ veterans|jota\ voucher\ benefits\ for\ veterans|jota\ voucher\ benefit\ for\ spouses|jota\ voucher\ benefits\ for\ spouses|jota\ voucher\ benefit\ for\ partners|jota\ voucher\ benefits\ for\ partners|jota\ voucher\ benefit\ for\ families|jota\ voucher\ benefits\ for\ families|jota\ voucher\ benefit\ for\ dependents|jota\ voucher\ benefits\ for\ dependents|jota\ voucher\ benefit\ card|jota\ voucher\ benefits\ card|jota\ voucher\ benefit\ pass|jota\ voucher\ benefits\ pass|jota\ voucher\ benefit\ access|jota\ voucher\ benefits\ access|jota\ voucher\ benefit\ entry|jota\ voucher\ benefits\ entry|jota\ voucher\ benefit\ \$1000|jota\ voucher\ benefits\ \$1000|jota\ voucher\ benefit\ worth\ \$1000|jota\ voucher\ benefits\ worth\ \$1000|jota\ voucher\ benefit\ up\ to\ \$1000|jota\ voucher\ benefits\ up\ to\ \$1000|jota\ voucher\ benefit\ \$125|jota\ voucher\ benefits\ \$125|jota\ voucher\ benefit\ \$175|jota\ voucher\ benefits\ \$175|jota\ voucher\ benefit\ for\ grandparents|jota\ voucher\ benefits\ for\ grandparents|jota\ voucher\ benefit\ for\ toddlers|jota\ voucher\ benefits\ for\ toddlers|jota\ voucher\ benefit\ for\ infants|jota\ voucher\ benefits\ for\ infants|jota\ voucher\ benefit\ for\ babies|jota\ voucher\ benefits\ for\ babies|jota\ voucher\ benefit\ for\ teens|jota\ voucher\ benefits\ for\ teens|jota\ voucher\ benefit\ for\ teenagers|jota\ voucher\ benefits\ for\ teenagers|jota\ voucher\ benefit\ for\ adults|jota\ voucher\ benefits\ for\ adults|jota\ voucher\ benefit\ for\ women|jota\ voucher\ benefits\ for\ women|jota\ voucher\ benefit\ for\ men|jota\ voucher\ benefits\ for\ men|jota\ voucher\ benefit\ for\ girls|jota\ voucher\ benefits\ for\ girls|jota\ voucher\ benefit\ for\ boys|jota\ voucher\ benefits\ for\ boys|jota\ voucher\ benefit\ ticket|jota\ voucher\ benefits\ ticket|jota\ voucher\ benefits\ voucher|jota\ voucher\ benefit\ membership|jota\ voucher\ benefits\ membership|jota\ voucher\ benefit\ subscription|jota\ voucher\ benefits\ subscription|jota\ voucher\ benefit\ \$1500|jota\ voucher\ benefits\ \$1500|jota\ voucher\ benefit\ worth\ \$1500|jota\ voucher\ benefits\ worth\ \$1500|jota\ voucher\ benefit\ up\ to\ \$1500|jota\ voucher\ benefits\ up\ to\ \$1500|jota\ voucher\ benefit\ \$225|jota\ voucher\ benefits\ \$225|jota\ voucher\ benefit\ \$275|jota\ voucher\ benefits\ \$275|jota\ voucher\ benefit\ is\ included|jota\ voucher\ benefits\ are\ included|jota\ voucher\ benefit\ is\ provided|jota\ voucher\ benefits\ are\ provided|jota\ voucher\ benefit\ \-\ included|jota\ voucher\ benefits\ \-\ included|jota\ voucher\ benefit\ \-\ provided|jota\ voucher\ benefits\ \-\ provided|a\ monthly\ jota\ voucher\ benefit|a\ monthly\ jota\ voucher\ benefits|the\ monthly\ jota\ voucher\ benefit|jota\ voucher\ benefit\ per\ month|jota\ voucher\ benefits\ per\ month|jota\ voucher\ benefit\ per\ year|jota\ voucher\ benefits\ per\ year|jota\ voucher\ benefit\ \(worth\ \$100\)|jota\ voucher\ benefits\ \(worth\ \$100\)|jota\ voucher\ benefit\ \&\ more|jota\ voucher\ benefits\ \&\ more|jota\ voucher\ benefit\ from\ day\ one|jota\ voucher\ benefits\ from\ day\ one|jota\ voucher\ benefit\ for\ every\ employee|jota\ voucher\ benefits\ for\ every\ employee|jota\ voucher\ benefit\ for\ each\ employee|jota\ voucher\ benefits\ for\ each\ employee|jota\ voucher\ benefit\ for\ every\ worker|jota\ voucher\ benefits\ for\ every\ worker|jota\ voucher\ benefit\ for\ each\ worker|jota\ voucher\ benefits\ for\ each\ worker|jota\ voucher\ benefit\ for\ employee|jota\ voucher\ benefits\ for\ employee|jota\ voucher\ benefit\ for\ worker|jota\ voucher\ benefits\ for\ worker|jota\ voucher\ benefit\ for\ all\ the\ staff|jota\ voucher\ benefits\ for\ all\ the\ staff|jota\ voucher\ benefit\ for\ all\ the\ employees|jota\ voucher\ benefits\ for\ all\ the\ employees|jota\ voucher\ benefit\ perks|jota\ voucher\ benefits\ perks|jota\ voucher\ benefit\ weekly|jota\ voucher\ benefits\ weekly|jota\ voucher\ benefit\ \$700|jota\ voucher\ benefits\ \$700|jota\ voucher\ benefit\ \$500|jota\ voucher\ benefits\ \$500|jota\ voucher\ benefit\ worth\ \$950|jota\ voucher\ benefits\ worth\ \$950|jota\ voucher\ benefit\ worth\ \$700|jota\ voucher\ benefits\ worth\ \$700|jota\ voucher\ benefit\ up\ to\ \$700|jota\ voucher\ benefits\ up\ to\ \$700|jota\ voucher\ benefit\ for\ sons|jota\ voucher\ benefits\ for\ sons|jota\ voucher\ benefit\ for\ daughters|jota\ voucher\ benefits\ for\ daughters|jota\ voucher\ benefit\ for\ siblings|jota\ voucher\ benefits\ for\ siblings|jota\ voucher\ benefit\ for\ brothers|jota\ voucher\ benefits\ for\ brothers|jota\ voucher\ benefit\ for\ sisters|jota\ voucher\ benefits\ for\ sisters|jota\ voucher\ benefit\ for\ husbands|jota\ voucher\ benefits\ for\ husbands|jota\ voucher\ benefit\ for\ wives|jota\ voucher\ benefits\ for\ wives|jota\ voucher\ benefit\ for\ grandchildren|jota\ voucher\ benefits\ for\ grandchildren|jota\ voucher\ benefit\ for\ nieces|jota\ voucher\ benefits\ for\ nieces|jota\ voucher\ benefit\ for\ nephews|jota\ voucher\ benefits\ for\ nephews|jota\ voucher\ benefit\ for\ uncles|jota\ voucher\ benefits\ for\ uncles|jota\ voucher\ benefit\ for\ aunts|jota\ voucher\ benefits\ for\ aunts|jota\ voucher\ benefit\ for\ cousins|jota\ voucher\ benefits\ for\ cousins|jota\ voucher\ benefit\ wallet|jota\ voucher\ benefits\ wallet|jota\ voucher\ benefit\ gift|jota\ voucher\ benefits\ gift|jota\ voucher\ benefit\ coupon|jota\ voucher\ benefits\ coupon|jota\ voucher\ benefit\ deal|jota\ voucher\ benefits\ deal|jota\ voucher\ benefit\ credit\ card|jota\ voucher\ benefits\ credit\ card|jota\ voucher\ benefit\ gift\ card|jota\ voucher\ benefits\ gift\ card|jota\ voucher\ benefit\ \$2000|jota\ voucher\ benefits\ \$2000|jota\ voucher\ benefit\ worth\ \$2000|jota\ voucher\ benefits\ worth\ \$2000|jota\ voucher\ benefit\ up\ to\ \$2000|jota\ voucher\ benefits\ up\ to\ \$2000|jota\ voucher\ benefit\ \$325|jota\ voucher\ benefits\ \$325|jota\ voucher\ benefit\ \$375|jota\ voucher\ benefits\ \$375|jota\ voucher\ benefit…|jota\ voucher\ benefits…|jota\ voucher\ benefit\ …|jota\ voucher\ benefits\ …|jota\ voucher\ benefit\-|jota\ voucher\ benefits\-|jota\ voucher\ benefit\ \-|jota\ voucher\ benefits\ \-|jota\ voucher\ benefit–|jota\ voucher\ benefits–|jota\ voucher\ benefit—|jota\ voucher\ benefits—|jota\ voucher\ benefit\ wallet\ for\ employees|jota\ voucher\ benefits\ wallet\ for\ employees|jota\ voucher\ benefit\ wallet\ for\ staff|jota\ voucher\ benefits\ wallet\ for\ staff|jota\ voucher\ benefit\ for\ in\-laws|jota\ voucher\ benefits\ for\ in\-laws|jota\ voucher\ benefit\ for\ stepchildren|jota\ voucher\ benefits\ for\ stepchildren|jota\ voucher\ benefit\ for\ stepkids|jota\ voucher\ benefits\ for\ stepkids|jota\ voucher\ benefit\ for\ foster\ children|jota\ voucher\ benefits\ for\ foster\ children|jota\ voucher\ benefit\ for\ adopted\ children|jota\ voucher\ benefits\ for\ adopted\ children|jota\ voucher\ benefit\ for\ godchildren|jota\ voucher\ benefits\ for\ godchildren|jota\ voucher\ benefit\ for\ grandsons|jota\ voucher\ benefits\ for\ grandsons|jota\ voucher\ benefit\ for\ granddaughters|jota\ voucher\ benefits\ for\ granddaughters|jota\ voucher\ benefit\ for\ great\-grandchildren|jota\ voucher\ benefits\ for\ great\-grandchildren|jota\ voucher\ benefit\ for\ parents\-in\-law|jota\ voucher\ benefits\ for\ parents\-in\-law|jota\ voucher\ benefit\ for\ mothers\-in\-law|jota\ voucher\ benefits\ for\ mothers\-in\-law|jota\ voucher\ benefit\ for\ fathers\-in\-law|jota\ voucher\ benefits\ for\ fathers\-in\-law|jota\ voucher\ benefit\ for\ sisters\-in\-law|jota\ voucher\ benefits\ for\ sisters\-in\-law|jota\ voucher\ benefit\ for\ brothers\-in\-law|jota\ voucher\ benefits\ for\ brothers\-in\-law|jota\ voucher\ benefit\ check|jota\ voucher\ benefits\ check|jota\ voucher\ benefit\ payout|jota\ voucher\ benefits\ payout|jota\ voucher\ benefit\ app|jota\ voucher\ benefits\ app|jota\ voucher\ benefit\ portal|jota\ voucher\ benefits\ portal|jota\ voucher\ benefit\ account|jota\ voucher\ benefits\ account|jota\ voucher\ benefit\ balance|jota\ voucher\ benefits\ balance|jota\ voucher\ benefit\ \$2500|jota\ voucher\ benefits\ \$2500|jota\ voucher\ benefit\ worth\ \$2500|jota\ voucher\ benefits\ worth\ \$2500|jota\ voucher\ benefit\ up\ to\ \$2500|jota\ voucher\ benefits\ up\ to\ \$2500|jota\ voucher\ benefit\ \$100|jota\ voucher\ benefits\ \$100|jota\ voucher\ benefit\ \$425|jota\ voucher\ benefits\ \$425|jota\ voucher\ benefit\ \$475|jota\ voucher\ benefits\ \$475|jota\ voucher\ benefit\ each\ month|jota\ voucher\ benefits\ each\ month|jota\ voucher\ benefit\ every\ month|jota\ voucher\ benefits\ every\ month|jota\ voucher\ benefit\ each\ year|jota\ voucher\ benefits\ each\ year|jota\ voucher\ benefit\ every\ year|jota\ voucher\ benefits\ every\ year|jota\ voucher\ benefit\ each\ week|jota\ voucher\ benefits\ each\ week|jota\ voucher\ benefit\ every\ week|jota\ voucher\ benefits\ every\ week|jota\ voucher\ benefit\ each\ day|jota\ voucher\ benefits\ each\ day|jota\ voucher\ benefit\ every\ day|jota\ voucher\ benefits\ every\ day|jota\ voucher\ benefit\ per\ week|jota\ voucher\ benefits\ per\ week|jota\ voucher\ benefit\ per\ day|jota\ voucher\ benefits\ per\ day|jota\ voucher\ benefit;|jota\ voucher\ benefits;|jota\ voucher\ benefit,|jota\ voucher\ benefits,|jota\ voucher\ benefit\ check\ for\ employees|jota\ voucher\ benefits\ check\ for\ employees|jota\ voucher\ benefit\ account\ for\ staff|jota\ voucher\ benefits\ account\ for\ staff|free\ jota\ voucher\ benefits\ for\ all\ staff|free\ jota\ voucher\ benefit\ for\ all\ employees|free\ jota\ voucher\ benefits\ for\ all\ employees|free\ jota\ voucher\ benefits\ for\ team|free\ jota\ voucher\ benefit\ for\ volunteers|free\ jota\ voucher\ benefits\ for\ volunteers|free\ jota\ voucher\ benefit\ for\ workers|free\ jota\ voucher\ benefits\ for\ workers|free\ jota\ voucher\ benefit\ for\ everyone|free\ jota\ voucher\ benefits\ for\ everyone|free\ jota\ voucher\ benefit\ for\ team\ members|free\ jota\ voucher\ benefits\ for\ team\ members|free\ jota\ voucher\ benefit\ for\ colleagues|free\ jota\ voucher\ benefits\ for\ colleagues|includes\ jota\ voucher\ benefit\ for\ staff|includes\ jota\ voucher\ benefits\ for\ staff|includes\ jota\ voucher\ benefit\ for\ employees|includes\ jota\ voucher\ benefits\ for\ employees|includes\ jota\ voucher\ benefit\ for\ all\ staff|includes\ jota\ voucher\ benefits\ for\ all\ staff|includes\ jota\ voucher\ benefit\ for\ all\ employees|includes\ jota\ voucher\ benefits\ for\ all\ employees|includes\ jota\ voucher\ benefit\ for\ team|includes\ jota\ voucher\ benefits\ for\ team|includes\ jota\ voucher\ benefit\ for\ volunteers|includes\ jota\ voucher\ benefits\ for\ volunteers|includes\ jota\ voucher\ benefit\ for\ workers|includes\ jota\ voucher\ benefits\ for\ workers|includes\ jota\ voucher\ benefit\ for\ everyone|includes\ jota\ voucher\ benefits\ for\ everyone|includes\ jota\ voucher\ benefit\ for\ team\ members|includes\ jota\ voucher\ benefits\ for\ team\ members|includes\ jota\ voucher\ benefit\ for\ colleagues|includes\ jota\ voucher\ benefits\ for\ colleagues|with\ jota\ voucher\ benefit\ for\ staff|with\ jota\ voucher\ benefits\ for\ staff|with\ jota\ voucher\ benefit\ for\ employees|with\ jota\ voucher\ benefits\ for\ employees|with\ jota\ voucher\ benefit\ for\ all\ staff|with\ jota\ voucher\ benefits\ for\ all\ staff|with\ jota\ voucher\ benefit\ for\ all\ employees|with\ jota\ voucher\ benefits\ for\ all\ employees|with\ jota\ voucher\ benefit\ for\ team|with\ jota\ voucher\ benefits\ for\ team|with\ jota\ voucher\ benefit\ for\ volunteers|with\ jota\ voucher\ benefits\ for\ volunteers|with\ jota\ voucher\ benefit\ for\ workers|with\ jota\ voucher\ benefits\ for\ workers|with\ jota\ voucher\ benefit\ for\ everyone|with\ jota\ voucher\ benefits\ for\ everyone|with\ jota\ voucher\ benefit\ for\ team\ members|with\ jota\ voucher\ benefits\ for\ team\ members|with\ jota\ voucher\ benefit\ for\ colleagues|with\ jota\ voucher\ benefits\ for\ colleagues|our\ jota\ voucher\ benefits\ for\ employees|our\ jota\ voucher\ benefit\ for\ all\ staff|our\ jota\ voucher\ benefits\ for\ all\ staff|our\ jota\ voucher\ benefit\ for\ all\ employees|our\ jota\ voucher\ benefits\ for\ all\ employees|our\ jota\ voucher\ benefits\ for\ team|our\ jota\ voucher\ benefit\ for\ volunteers|our\ jota\ voucher\ benefits\ for\ volunteers|our\ jota\ voucher\ benefit\ for\ workers|our\ jota\ voucher\ benefits\ for\ workers|our\ jota\ voucher\ benefit\ for\ everyone|our\ jota\ voucher\ benefits\ for\ everyone|our\ jota\ voucher\ benefit\ for\ team\ members|our\ jota\ voucher\ benefits\ for\ team\ members|our\ jota\ voucher\ benefit\ for\ colleagues|our\ jota\ voucher\ benefits\ for\ colleagues|your\ jota\ voucher\ benefits\ for\ staff|your\ jota\ voucher\ benefit\ for\ employees|your\ jota\ voucher\ benefits\ for\ employees|your\ jota\ voucher\ benefit\ for\ all\ staff|your\ jota\ voucher\ benefits\ for\ all\ staff|your\ jota\ voucher\ benefit\ for\ all\ employees|your\ jota\ voucher\ benefits\ for\ all\ employees|your\ jota\ voucher\ benefit\ for\ team|your\ jota\ voucher\ benefits\ for\ team|your\ jota\ voucher\ benefit\ for\ volunteers|your\ jota\ voucher\ benefits\ for\ volunteers|your\ jota\ voucher\ benefit\ for\ workers|your\ jota\ voucher\ benefits\ for\ workers|your\ jota\ voucher\ benefit\ for\ everyone|your\ jota\ voucher\ benefits\ for\ everyone|your\ jota\ voucher\ benefit\ for\ team\ members|your\ jota\ voucher\ benefits\ for\ team\ members|your\ jota\ voucher\ benefit\ for\ colleagues|your\ jota\ voucher\ benefits\ for\ colleagues|jota\ voucher\ benefit\ for\ widows|jota\ voucher\ benefits\ for\ widows|jota\ voucher\ benefit\ for\ widowers|jota\ voucher\ benefits\ for\ widowers|jota\ voucher\ benefit\ for\ orphans|jota\ voucher\ benefits\ for\ orphans|jota\ voucher\ benefit\ for\ foster\ parents|jota\ voucher\ benefits\ for\ foster\ parents|jota\ voucher\ benefit\ for\ single\ parents|jota\ voucher\ benefits\ for\ single\ parents|jota\ voucher\ benefit\ for\ new\ parents|jota\ voucher\ benefits\ for\ new\ parents|jota\ voucher\ benefit\ for\ expecting\ mothers|jota\ voucher\ benefits\ for\ expecting\ mothers|jota\ voucher\ benefit\ for\ pregnant\ women|jota\ voucher\ benefits\ for\ pregnant\ women|jota\ voucher\ benefit\ helpline|jota\ voucher\ benefits\ helpline|jota\ voucher\ benefit\ hotline|jota\ voucher\ benefits\ hotline|jota\ voucher\ benefit\ center|jota\ voucher\ benefits\ center|jota\ voucher\ benefit\ centre|jota\ voucher\ benefits\ centre|jota\ voucher\ benefit\ office|jota\ voucher\ benefits\ office|jota\ voucher\ benefit\ desk|jota\ voucher\ benefits\ desk|jota\ voucher\ benefit\ line|jota\ voucher\ benefits\ line|jota\ voucher\ benefit\ \$3000|jota\ voucher\ benefits\ \$3000|jota\ voucher\ benefit\ worth\ \$3000|jota\ voucher\ benefits\ worth\ \$3000|jota\ voucher\ benefit\ up\ to\ \$3000|jota\ voucher\ benefits\ up\ to\ \$3000|jota\ voucher\ benefit\ \$525|jota\ voucher\ benefits\ \$525|jota\ voucher\ benefit\ \$575|jota\ voucher\ benefits\ \$575|jota\ voucher\ benefit\ twice\ a\ month|jota\ voucher\ benefits\ twice\ a\ month|jota\ voucher\ benefit\ twice\ a\ year|jota\ voucher\ benefits\ twice\ a\ year|jota\ voucher\ benefit\ once\ a\ month|jota\ voucher\ benefits\ once\ a\ month|jota\ voucher\ benefit\ once\ a\ year|jota\ voucher\ benefits\ once\ a\ year|jota\ voucher\ benefit\.\.|jota\ voucher\ benefits\.\.|free\ jota\-voucher\ benefit|free\ jota\-voucher\ benefits|includes\ jota\-voucher\ benefit|includes\ jota\-voucher\ benefits|with\ jota\-voucher\ benefit|with\ jota\-voucher\ benefits|our\ jota\-voucher\ benefit|our\ jota\-voucher\ benefits|your\ jota\-voucher\ benefit|your\ jota\-voucher\ benefits|a\ jota\-voucher\ benefits|the\ jota\-voucher\ benefit|monthly\ jota\-voucher\ benefit|monthly\ jota\-voucher\ benefits|annual\ jota\-voucher\ benefit|annual\ jota\-voucher\ benefits|generous\ jota\-voucher\ benefit|generous\ jota\-voucher\ benefits|paid\ jota\-voucher\ benefit|paid\ jota\-voucher\ benefits|jota\-voucher\ benefits\ for\ employees|jota\-voucher\ benefits\ for\ all\ staff|jota\-voucher\ benefits\ for\ all\ employees|jota\-voucher\ benefits\ for\ team|jota\-voucher\ benefit\ for\ volunteers|jota\-voucher\ benefits\ for\ volunteers|jota\-voucher\ benefit\ for\ workers|jota\-voucher\ benefits\ for\ workers|jota\-voucher\ benefit\ for\ everyone|jota\-voucher\ benefits\ for\ everyone|jota\-voucher\ benefit\ for\ team\ members|jota\-voucher\ benefits\ for\ team\ members|jota\-voucher\ benefit\ for\ colleagues|jota\-voucher\ benefits\ for\ colleagues|jota\-voucher\ benefit\ for\ contractors|jota\-voucher\ benefits\ for\ contractors|jota\-voucher\ benefit\ for\ interns|jota\-voucher\ benefits\ for\ interns|jota\-voucher\ benefit\ package|jota\-voucher\ benefits\ package|jota\-voucher\ benefit\ scheme|jota\-voucher\ benefits\ scheme|jota\-voucher\ benefit\ policy|jota\-voucher\ benefits\ policy|jota\-voucher\ benefit\ perk|jota\-voucher\ benefits\ perk|jota\-voucher\ benefit\ options|jota\-voucher\ benefits\ options|jota\ voucher\ benefit\ \$3500|jota\ voucher\ benefits\ \$3500|jota\ voucher\ benefit\ worth\ \$3500|jota\ voucher\ benefits\ worth\ \$3500|jota\ voucher\ benefit\ up\ to\ \$3500|jota\ voucher\ benefits\ up\ to\ \$3500|jota\ voucher\ benefit\ \$625|jota\ voucher\ benefits\ \$625|jota\ voucher\ benefit\ \$675|jota\ voucher\ benefits\ \$675|jota\ voucher\ benefit\ for\ stepparents|jota\ voucher\ benefits\ for\ stepparents|jota\ voucher\ benefit\ for\ stepmothers|jota\ voucher\ benefits\ for\ stepmothers|jota\ voucher\ benefit\ for\ stepfathers|jota\ voucher\ benefits\ for\ stepfathers|jota\ voucher\ benefit\ for\ godparents|jota\ voucher\ benefits\ for\ godparents|jota\ voucher\ benefit\ for\ godmothers|jota\ voucher\ benefits\ for\ godmothers|jota\ voucher\ benefit\ for\ godfathers|jota\ voucher\ benefits\ for\ godfathers|jota\ voucher\ benefit\ for\ boyfriends|jota\ voucher\ benefits\ for\ boyfriends|jota\ voucher\ benefit\ for\ girlfriends|jota\ voucher\ benefits\ for\ girlfriends|jota\ voucher\ benefit\ marketplace|jota\ voucher\ benefits\ marketplace|jota\ voucher\ benefit\ store|jota\ voucher\ benefits\ store|jota\ voucher\ benefit\ shop|jota\ voucher\ benefits\ shop|jota\ voucher\ benefit\ catalog|jota\ voucher\ benefits\ catalog|jota\ voucher\ benefit\ catalogue|jota\ voucher\ benefits\ catalogue|jota\ voucher\ benefit\ directory|jota\ voucher\ benefits\ directory|jota\ voucher\ benefit\ guide|jota\ voucher\ benefits\ guide|jota\ voucher\ benefit\ handbook|jota\ voucher\ benefits\ handbook|jota\ voucher\ benefit\ every\ other\ month|jota\ voucher\ benefits\ every\ other\ month|jota\ voucher\ benefit\ every\ other\ year|jota\ voucher\ benefits\ every\ other\ year|jota\ voucher\ benefit\ every\ other\ week|jota\ voucher\ benefits\ every\ other\ week|jota\ voucher\ benefit\ twice\ weekly|jota\ voucher\ benefits\ twice\ weekly|jota\ voucher\ benefit\ twice\ monthly|jota\ voucher\ benefits\ twice\ monthly|jota\ voucher\ benefit\ twice\ yearly|jota\ voucher\ benefits\ twice\ yearly|jota\ voucher\ benefit\ once\ weekly|jota\ voucher\ benefits\ once\ weekly|jota\ voucher\ benefits\.\.\.|"jota\ voucher\ benefit"|"jota\ voucher\ benefits"|'jota\ voucher\ benefit'|'jota\ voucher\ benefits'|“jota\ voucher\ benefit”|“jota\ voucher\ benefits”|‘jota\ voucher\ benefit’|‘jota\ voucher\ benefits’|\[jota\ voucher\ benefit\]|\[jota\ voucher\ benefits\]|\{jota\ voucher\ benefit\}|\{jota\ voucher\ benefits\}|«jota\ voucher\ benefit»|«jota\ voucher\ benefits»|\(jota\ voucher\ benefit|\(jota\ voucher\ benefits|\[jota\ voucher\ benefit|\[jota\ voucher\ benefits|jota​\ voucher\ benefit|jota​\ voucher\ benefits|jota\ voucher\ bene​fit|jota\ voucher\ bene​fits|jota‌\ voucher\ benefit|jota‌\ voucher\ benefits|jota\ voucher\ bene‌fit|jota\ voucher\ bene‌fits|jota‍\ voucher\ benefit|jota‍\ voucher\ benefits|jota\ voucher\ bene‍fit|jota\ voucher\ bene‍fits|jota­\ voucher\ benefit|jota­\ voucher\ benefits|jota\ voucher\ bene­fit|jota\ voucher\ bene­fits|jota⁠\ voucher\ benefit|jota⁠\ voucher\ benefits|jota\ voucher\ bene⁠fit|jota\ voucher\ bene⁠fits|jota﻿\ voucher\ benefit|jota﻿\ voucher\ benefits|jota\ voucher\ bene﻿fit|jota\ voucher\ bene﻿fits|jota\ voucher\ benefit\ \&\ perks|jota\ voucher\ benefits\ \&\ perks|jota\ voucher\ benefit\ \+\ perks|jota\ voucher\ benefits\ \+\ perks|jota\ voucher\ benefit\ \&\ benefits|jota\ voucher\ benefits\ \&\ benefits|jota\ voucher\ benefit\ \+\ benefits|jota\ voucher\ benefits\ \+\ benefits|jota\ voucher\ benefit\ \&\ extras|jota\ voucher\ benefits\ \&\ extras|jota\ voucher\ benefit\ \+\ extras|jota\ voucher\ benefits\ \+\ extras|plus\ jota\ voucher\ benefit|plus\ jota\ voucher\ benefits|plus\ jota\ voucher\ benefit\ program|plus\ jota\ voucher\ benefits\ program|also\ jota\ voucher\ benefit|also\ jota\ voucher\ benefits|also\ jota\ voucher\ benefit\ program|also\ jota\ voucher\ benefits\ program|our\ jota\ voucher\ benefit\ scheme|our\ jota\ voucher\ benefits\ scheme|our\ jota\ voucher\ benefit\ perk|our\ jota\ voucher\ benefits\ perk|your\ jota\ voucher\ benefits\ program|your\ jota\ voucher\ benefits\ plan|your\ jota\ voucher\ benefit\ package|your\ jota\ voucher\ benefits\ package|your\ jota\ voucher\ benefit\ scheme|your\ jota\ voucher\ benefits\ scheme|your\ jota\ voucher\ benefit\ perk|your\ jota\ voucher\ benefits\ perk|the\ jota\ voucher\ benefits\ program|the\ jota\ voucher\ benefits\ scheme|the\ jota\ voucher\ benefits\ perk|a\ jota\ voucher\ benefits\ scheme|a\ jota\ voucher\ benefits\ perk|free\ jota\ voucher\ benefit\ package|free\ jota\ voucher\ benefits\ package|free\ jota\ voucher\ benefit\ scheme|free\ jota\ voucher\ benefits\ scheme|free\ jota\ voucher\ benefit\ perk|free\ jota\ voucher\ benefits\ perk|staff\ jota\ voucher\ benefits\ program|staff\ jota\ voucher\ benefit\ plan|staff\ jota\ voucher\ benefits\ plan|staff\ jota\ voucher\ benefit\ package|staff\ jota\ voucher\ benefits\ package|staff\ jota\ voucher\ benefit\ scheme|staff\ jota\ voucher\ benefits\ scheme|staff\ jota\ voucher\ benefit\ perk|staff\ jota\ voucher\ benefits\ perk|employee\ jota\ voucher\ benefits\ plan|employee\ jota\ voucher\ benefit\ package|employee\ jota\ voucher\ benefits\ package|employee\ jota\ voucher\ benefit\ scheme|employee\ jota\ voucher\ benefits\ scheme|employee\ jota\ voucher\ benefit\ perk|employee\ jota\ voucher\ benefits\ perk|monthly\ jota\ voucher\ benefit\ scheme|monthly\ jota\ voucher\ benefits\ scheme|monthly\ jota\ voucher\ benefit\ perk|monthly\ jota\ voucher\ benefits\ perk|annual\ jota\ voucher\ benefits\ program|annual\ jota\ voucher\ benefits\ plan|annual\ jota\ voucher\ benefits\ package|annual\ jota\ voucher\ benefit\ scheme|annual\ jota\ voucher\ benefits\ scheme|annual\ jota\ voucher\ benefit\ perk|annual\ jota\ voucher\ benefits\ perk|generous\ jota\ voucher\ benefits\ plan|generous\ jota\ voucher\ benefits\ package|generous\ jota\ voucher\ benefit\ scheme|generous\ jota\ voucher\ benefits\ scheme|generous\ jota\ voucher\ benefit\ perk|generous\ jota\ voucher\ benefits\ perk|paid\ jota\ voucher\ benefit\ program|paid\ jota\ voucher\ benefits\ program|paid\ jota\ voucher\ benefit\ plan|paid\ jota\ voucher\ benefits\ plan|paid\ jota\ voucher\ benefit\ package|paid\ jota\ voucher\ benefits\ package|paid\ jota\ voucher\ benefit\ scheme|paid\ jota\ voucher\ benefits\ scheme|paid\ jota\ voucher\ benefit\ perk|paid\ jota\ voucher\ benefits\ perk|includes\ jota\ voucher\ benefits\ program|includes\ jota\ voucher\ benefit\ plan|includes\ jota\ voucher\ benefits\ plan|includes\ jota\ voucher\ benefit\ package|includes\ jota\ voucher\ benefits\ package|includes\ jota\ voucher\ benefit\ scheme|includes\ jota\ voucher\ benefits\ scheme|includes\ jota\ voucher\ benefit\ perk|includes\ jota\ voucher\ benefits\ perk|with\ jota\ voucher\ benefit\ program|with\ jota\ voucher\ benefits\ program|with\ jota\ voucher\ benefit\ plan|with\ jota\ voucher\ benefits\ plan|with\ jota\ voucher\ benefit\ package|with\ jota\ voucher\ benefits\ package|with\ jota\ voucher\ benefit\ scheme|with\ jota\ voucher\ benefits\ scheme|with\ jota\ voucher\ benefit\ perk|with\ jota\ voucher\ benefits\ perk|jota\ voucher\ benefit\ for\ fiances|jota\ voucher\ benefits\ for\ fiances|jota\ voucher\ benefit\ for\ fiancees|jota\ voucher\ benefits\ for\ fiancees|jota\ voucher\ benefit\ for\ roommates|jota\ voucher\ benefits\ for\ roommates|jota\ voucher\ benefit\ for\ housemates|jota\ voucher\ benefits\ for\ housemates|jota\ voucher\ benefit\ for\ neighbors|jota\ voucher\ benefits\ for\ neighbors|jota\ voucher\ benefit\ for\ neighbours|jota\ voucher\ benefits\ for\ neighbours|jota\ voucher\ benefit\ for\ guests|jota\ voucher\ benefits\ for\ guests|jota\ voucher\ benefit\ for\ visitors|jota\ voucher\ benefits\ for\ visitors|jota\ voucher\ benefit\ lounge|jota\ voucher\ benefits\ lounge|jota\ voucher\ benefit\ room|jota\ voucher\ benefits\ room|jota\ voucher\ benefit\ space|jota\ voucher\ benefits\ space|jota\ voucher\ benefit\ area|jota\ voucher\ benefits\ area|jota\ voucher\ benefit\ zone|jota\ voucher\ benefits\ zone|jota\ voucher\ benefit\ corner|jota\ voucher\ benefits\ corner|jota\ voucher\ benefit\ hub|jota\ voucher\ benefits\ hub|jota\ voucher\ benefit\ club|jota\ voucher\ benefits\ club|jota\ voucher\ benefit\ \$4000|jota\ voucher\ benefits\ \$4000|jota\ voucher\ benefit\ worth\ \$4000|jota\ voucher\ benefits\ worth\ \$4000|jota\ voucher\ benefit\ up\ to\ \$4000|jota\ voucher\ benefits\ up\ to\ \$4000|jota\ voucher\ benefit\ \$725|jota\ voucher\ benefits\ \$725|jota\ voucher\ benefit\ \$775|jota\ voucher\ benefits\ \$775|jota\ voucher\ benefit\ every\ fortnight|jota\ voucher\ benefits\ every\ fortnight|jota\ voucher\ benefit\ fortnightly|jota\ voucher\ benefits\ fortnightly|jota\ voucher\ benefit\ biweekly|jota\ voucher\ benefits\ biweekly|jota\ voucher\ benefit\ every\ two\ weeks|jota\ voucher\ benefits\ every\ two\ weeks|jota\ voucher\ benefit\ every\ two\ months|jota\ voucher\ benefits\ every\ two\ months|jota\ voucher\ benefit\~|jota\ voucher\ benefits\~|jota\ voucher\ benefit\*|jota\ voucher\ benefits\*|jota\ voucher\ benefit\ for\ landlords|jota\ voucher\ benefits\ for\ landlords|jota\ voucher\ benefit\ for\ landladies|jota\ voucher\ benefits\ for\ landladies|jota\ voucher\ benefit\ for\ tenants|jota\ voucher\ benefits\ for\ tenants|jota\ voucher\ benefit\ for\ renters|jota\ voucher\ benefits\ for\ renters|jota\ voucher\ benefit\ for\ homeowners|jota\ voucher\ benefits\ for\ homeowners|jota\ voucher\ benefit\ for\ residents|jota\ voucher\ benefits\ for\ residents|jota\ voucher\ benefit\ for\ occupants|jota\ voucher\ benefits\ for\ occupants|jota\ voucher\ benefit\ for\ dwellers|jota\ voucher\ benefits\ for\ dwellers|jota\ voucher\ benefit\ for\ lodgers|jota\ voucher\ benefits\ for\ lodgers|jota\ voucher\ benefit\ for\ boarders|jota\ voucher\ benefits\ for\ boarders|jota\ voucher\ benefit\ arena|jota\ voucher\ benefits\ arena|jota\ voucher\ benefit\ stadium|jota\ voucher\ benefits\ stadium|jota\ voucher\ benefit\ venue|jota\ voucher\ benefits\ venue|jota\ voucher\ benefit\ campus|jota\ voucher\ benefits\ campus|jota\ voucher\ benefit\ facility|jota\ voucher\ benefits\ facility|jota\ voucher\ benefit\ complex|jota\ voucher\ benefits\ complex|jota\ voucher\ benefit\ pavilion|jota\ voucher\ benefits\ pavilion|jota\ voucher\ benefit\ terrace|jota\ voucher\ benefits\ terrace|jota\ voucher\ benefit\ balcony|jota\ voucher\ benefits\ balcony|jota\ voucher\ benefit\ deck|jota\ voucher\ benefits\ deck|jota\ voucher\ benefit\ patio|jota\ voucher\ benefits\ patio|jota\ voucher\ benefit\ \$4500|jota\ voucher\ benefits\ \$4500|jota\ voucher\ benefit\ worth\ \$4500|jota\ voucher\ benefits\ worth\ \$4500|jota\ voucher\ benefit\ up\ to\ \$4500|jota\ voucher\ benefits\ up\ to\ \$4500|jota\ voucher\ benefit\ \$825|jota\ voucher\ benefits\ \$825|jota\ voucher\ benefit\ \$875|jota\ voucher\ benefits\ \$875|jota\ voucher\ benefit\ each\ quarter|jota\ voucher\ benefits\ each\ quarter|jota\ voucher\ benefit\ per\ quarter|jota\ voucher\ benefits\ per\ quarter|jota\ voucher\ benefit\ every\ semester|jota\ voucher\ benefits\ every\ semester|jota\ voucher\ benefit\ each\ semester|jota\ voucher\ benefits\ each\ semester|jota\ voucher\ benefit\ per\ semester|jota\ voucher\ benefits\ per\ semester|jota\ voucher\ benefit\ every\ trimester|jota\ voucher\ benefits\ every\ trimester|jota\ voucher\ benefit\^|jota\ voucher\ benefits\^|jota\ voucher\ benefit\#|jota\ voucher\ benefits\#|jota\ voucher\ benefit@|jota\ voucher\ benefits@|•jota\ voucher\ benefit|•jota\ voucher\ benefits|\*\ jota\ voucher\ benefit|\*\ jota\ voucher\ benefits|>\ jota\ voucher\ benefit|>\ jota\ voucher\ benefits|—\ jota\ voucher\ benefit|—\ jota\ voucher\ benefits|–\ jota\ voucher\ benefit|–\ jota\ voucher\ benefits|enjoy\ jota\ voucher\ benefit|enjoy\ jota\ voucher\ benefits|enjoy\ jota\ voucher\ benefit\ program|enjoy\ jota\ voucher\ benefits\ program|get\ jota\ voucher\ benefit|get\ jota\ voucher\ benefits|get\ jota\ voucher\ benefit\ program|get\ jota\ voucher\ benefits\ program|receive\ jota\ voucher\ benefit|receive\ jota\ voucher\ benefits|receive\ jota\ voucher\ benefit\ program|receive\ jota\ voucher\ benefits\ program|offering\ jota\ voucher\ benefit|offering\ jota\ voucher\ benefits|offering\ jota\ voucher\ benefit\ program|offering\ jota\ voucher\ benefits\ program|providing\ jota\ voucher\ benefit|providing\ jota\ voucher\ benefits|providing\ jota\ voucher\ benefit\ program|providing\ jota\ voucher\ benefits\ program|featuring\ jota\ voucher\ benefit|featuring\ jota\ voucher\ benefits|featuring\ jota\ voucher\ benefit\ program|featuring\ jota\ voucher\ benefits\ program|jota\ voucher\ benefit\ \&\ rewards|jota\ voucher\ benefits\ \&\ rewards|jota\ voucher\ benefit\ \+\ rewards|jota\ voucher\ benefits\ \+\ rewards|jota\ voucher\ benefit\ \&\ savings|jota\ voucher\ benefits\ \&\ savings|jota\ voucher\ benefit\ \+\ savings|jota\ voucher\ benefits\ \+\ savings|jota\ voucher\ benefit\ \&\ discounts|jota\ voucher\ benefits\ \&\ discounts|jota\ voucher\ benefit\ \+\ discounts|jota\ voucher\ benefits\ \+\ discounts|‹jota\ voucher\ benefit›|‹jota\ voucher\ benefits›|„jota\ voucher\ benefit“|„jota\ voucher\ benefits“|〈jota\ voucher\ benefit〉|〈jota\ voucher\ benefits〉|​jota\ voucher\ benefit|​jota\ voucher\ benefits|jota\ voucher\ benefit​|jota\ voucher\ benefits​|⁠jota\ voucher\ benefit|⁠jota\ voucher\ benefits|jota\ voucher\ benefit⁠|jota\ voucher\ benefits⁠|﻿jota\ voucher\ benefit|﻿jota\ voucher\ benefits|jota\ voucher\ benefit﻿|jota\ voucher\ benefits﻿|great\ jota\ voucher\ benefit|great\ jota\ voucher\ benefits|great\ jota\ voucher\ benefit\ program|discounted\ jota\ voucher\ benefit|discounted\ jota\ voucher\ benefits|discounted\ jota\ voucher\ benefit\ program|employer\-paid\ jota\ voucher\ benefit|employer\-paid\ jota\ voucher\ benefits|employer\-paid\ jota\ voucher\ benefit\ program|company\-paid\ jota\ voucher\ benefit|company\-paid\ jota\ voucher\ benefits|company\-paid\ jota\ voucher\ benefit\ program|exclusive\ jota\ voucher\ benefit|exclusive\ jota\ voucher\ benefits|exclusive\ jota\ voucher\ benefit\ program|premium\ jota\ voucher\ benefit|premium\ jota\ voucher\ benefits|premium\ jota\ voucher\ benefit\ program|jota\ voucher\ benefit\ after\ probation|jota\ voucher\ benefits\ after\ probation|jota\ voucher\ benefit\ for\ part\-time\ employees|jota\ voucher\ benefits\ for\ part\-time\ employees|jota\ voucher\ benefit\ for\ full\-time\ employees|jota\ voucher\ benefits\ for\ full\-time\ employees|jota\ voucher\ benefit\?\?|jota\ voucher\ benefits\?\?|jota\ voucher\ benefits!\?|jota\ voucher\ benefit\ for\ customers|jota\ voucher\ benefits\ for\ customers|jota\ voucher\ benefit\ for\ clients|jota\ voucher\ benefits\ for\ clients|jota\ voucher\ benefits\ for\ members|jota\ voucher\ benefit\ for\ subscribers|jota\ voucher\ benefits\ for\ subscribers|jota\ voucher\ benefit\ for\ patrons|jota\ voucher\ benefits\ for\ patrons|jota\ voucher\ benefit\ for\ shoppers|jota\ voucher\ benefits\ for\ shoppers|jota\ voucher\ benefit\ for\ buyers|jota\ voucher\ benefits\ for\ buyers|jota\ voucher\ benefit\ for\ users|jota\ voucher\ benefits\ for\ users|jota\ voucher\ benefit\ studio|jota\ voucher\ benefits\ studio|jota\ voucher\ benefit\ gymnasium|jota\ voucher\ benefits\ gymnasium|jota\ voucher\ benefit\ courtyard|jota\ voucher\ benefits\ courtyard|jota\ voucher\ benefit\ garden|jota\ voucher\ benefits\ garden|jota\ voucher\ benefit\ rooftop|jota\ voucher\ benefits\ rooftop|jota\ voucher\ benefit\ clubhouse|jota\ voucher\ benefits\ clubhouse|jota\ voucher\ benefit\ lodge|jota\ voucher\ benefits\ lodge|jota\ voucher\ benefit\ resort|jota\ voucher\ benefits\ resort|jota\ voucher\ benefit\ \$5000|jota\ voucher\ benefits\ \$5000|jota\ voucher\ benefit\ worth\ \$5000|jota\ voucher\ benefits\ worth\ \$5000|jota\ voucher\ benefit\ up\ to\ \$5000|jota\ voucher\ benefits\ up\ to\ \$5000|jota\ voucher\ benefit\ \$925|jota\ voucher\ benefits\ \$925|jota\ voucher\ benefit\ \$975|jota\ voucher\ benefits\ \$975|jota\ voucher\ benefit\ per\ annum|jota\ voucher\ benefits\ per\ annum|jota\ voucher\ benefit\ each\ trimester|jota\ voucher\ benefits\ each\ trimester|jota\ voucher\ benefit\ per\ trimester|jota\ voucher\ benefits\ per\ trimester|jota\ voucher\ benefit\ every\ academic\ year|jota\ voucher\ benefits\ every\ academic\ year|jota\ voucher\ benefit\ each\ academic\ year|jota\ voucher\ benefits\ each\ academic\ year|claim\ jota\ voucher\ benefit|claim\ jota\ voucher\ benefits|redeem\ jota\ voucher\ benefit|redeem\ jota\ voucher\ benefits|unlock\ jota\ voucher\ benefit|unlock\ jota\ voucher\ benefits|access\ jota\ voucher\ benefit|access\ jota\ voucher\ benefits|explore\ jota\ voucher\ benefit|explore\ jota\ voucher\ benefits|discover\ jota\ voucher\ benefit|discover\ jota\ voucher\ benefits|jota\ voucher\ benefit\ \&\ bonuses|jota\ voucher\ benefits\ \&\ bonuses|jota\ voucher\ benefit\ \+\ bonuses|jota\ voucher\ benefits\ \+\ bonuses|jota\ voucher\ benefit\ \&\ offers|jota\ voucher\ benefits\ \&\ offers|jota\ voucher\ benefit\ \+\ offers|jota\ voucher\ benefits\ \+\ offers|jota\ voucher\ benefit\ \&\ deals|jota\ voucher\ benefits\ \&\ deals|jota\ voucher\ benefit\ \+\ deals|jota\ voucher\ benefits\ \+\ deals|《jota\ voucher\ benefit》|《jota\ voucher\ benefits》|「jota\ voucher\ benefit」|「jota\ voucher\ benefits」|【jota\ voucher\ benefit】|【jota\ voucher\ benefits】|jota\ voucher\ benefit%|jota\ voucher\ benefits%|amazing\ jota\ voucher\ benefit|amazing\ jota\ voucher\ benefits|amazing\ jota\ voucher\ benefit\ program|wonderful\ jota\ voucher\ benefit|wonderful\ jota\ voucher\ benefits|wonderful\ jota\ voucher\ benefit\ program|outstanding\ jota\ voucher\ benefit|outstanding\ jota\ voucher\ benefits|outstanding\ jota\ voucher\ benefit\ program|exceptional\ jota\ voucher\ benefit|exceptional\ jota\ voucher\ benefits|exceptional\ jota\ voucher\ benefit\ program|special\ jota\ voucher\ benefit|special\ jota\ voucher\ benefits|special\ jota\ voucher\ benefit\ program|unique\ jota\ voucher\ benefit|unique\ jota\ voucher\ benefits|unique\ jota\ voucher\ benefit\ program|\$200\ jota\ voucher\ benefit|\$200\ jota\ voucher\ benefits|\$500\ jota\ voucher\ benefit|\$500\ jota\ voucher\ benefits|jota\ voucher\ benefit\ up\ to\ \$500|jota\ voucher\ benefits\ up\ to\ \$500|jota\ voucher\ benefit\ on\ fridays|jota\ voucher\ benefits\ on\ fridays|jota\ voucher\ benefit\ on\ weekends|jota\ voucher\ benefits\ on\ weekends|jota\ voucher\ benefit\ every\ friday|jota\ voucher\ benefit\ each\ friday|jota\ voucher\ benefit\ for\ athletes|jota\ voucher\ benefits\ for\ athletes|jota\ voucher\ benefit\ for\ players|jota\ voucher\ benefits\ for\ players|jota\ voucher\ benefit\ for\ coaches|jota\ voucher\ benefits\ for\ coaches|jota\ voucher\ benefit\ for\ referees|jota\ voucher\ benefits\ for\ referees|jota\ voucher\ benefit\ for\ spectators|jota\ voucher\ benefits\ for\ spectators|jota\ voucher\ benefit\ for\ fans|jota\ voucher\ benefits\ for\ fans|jota\ voucher\ benefit\ for\ supporters|jota\ voucher\ benefits\ for\ supporters|jota\ voucher\ benefit\ field|jota\ voucher\ benefits\ field|jota\ voucher\ benefit\ court|jota\ voucher\ benefits\ court|jota\ voucher\ benefit\ pitch|jota\ voucher\ benefits\ pitch|jota\ voucher\ benefit\ rink|jota\ voucher\ benefits\ rink|jota\ voucher\ benefit\ pool|jota\ voucher\ benefits\ pool|jota\ voucher\ benefit\ track|jota\ voucher\ benefits\ track|jota\ voucher\ benefit\ trail|jota\ voucher\ benefits\ trail|jota\ voucher\ benefit\ beach|jota\ voucher\ benefits\ beach|jota\ voucher\ benefit\ \$5500|jota\ voucher\ benefits\ \$5500|jota\ voucher\ benefit\ worth\ \$5500|jota\ voucher\ benefits\ worth\ \$5500|jota\ voucher\ benefit\ up\ to\ \$5500|jota\ voucher\ benefits\ up\ to\ \$5500|jota\ voucher\ benefit\ \$1025|jota\ voucher\ benefits\ \$1025|jota\ voucher\ benefit\ \$1075|jota\ voucher\ benefits\ \$1075|jota\ voucher\ benefit\ each\ season|jota\ voucher\ benefits\ each\ season|jota\ voucher\ benefit\ per\ season|jota\ voucher\ benefits\ per\ season|jota\ voucher\ benefit\ every\ term|jota\ voucher\ benefits\ every\ term|jota\ voucher\ benefit\ each\ term|jota\ voucher\ benefits\ each\ term|jota\ voucher\ benefit\ per\ term|jota\ voucher\ benefits\ per\ term|join\ jota\ voucher\ benefit|join\ jota\ voucher\ benefits|try\ jota\ voucher\ benefit|try\ jota\ voucher\ benefits|book\ jota\ voucher\ benefit|book\ jota\ voucher\ benefits|reserve\ jota\ voucher\ benefit|reserve\ jota\ voucher\ benefits|schedule\ jota\ voucher\ benefit|schedule\ jota\ voucher\ benefits|attend\ jota\ voucher\ benefit|attend\ jota\ voucher\ benefits|jota\ voucher\ benefit\ \&\ prizes|jota\ voucher\ benefits\ \&\ prizes|jota\ voucher\ benefit\ \+\ prizes|jota\ voucher\ benefits\ \+\ prizes|jota\ voucher\ benefit\ \&\ gifts|jota\ voucher\ benefits\ \&\ gifts|jota\ voucher\ benefit\ \+\ gifts|jota\ voucher\ benefits\ \+\ gifts|jota\ voucher\ benefit\ \&\ treats|jota\ voucher\ benefits\ \&\ treats|jota\ voucher\ benefit\ \+\ treats|jota\ voucher\ benefits\ \+\ treats|〔jota\ voucher\ benefit〕|〔jota\ voucher\ benefits〕|『jota\ voucher\ benefit』|『jota\ voucher\ benefits』|jota\ voucher\ benefit_|jota\ voucher\ benefits_|jota\ voucher\ benefit>|jota\ voucher\ benefits>|our\ weekly\ jota\ voucher\ benefit|our\ weekly\ jota\ voucher\ benefits|our\ monthly\ jota\ voucher\ benefit|our\ monthly\ jota\ voucher\ benefits|jota\ voucher\ benefits\ of\ \$75|weekly\ jota\ voucher\ benefits\ package|jota\ voucher\ benefit\ for\ casual\ staff|jota\ voucher\ benefits\ for\ casual\ staff|jota\ voucher\ benefit\ for\ agency\ staff|jota\ voucher\ benefits\ for\ agency\ staff|jota\ voucher\ benefit\ for\ associates|jota\ voucher\ benefits\ for\ associates|jota\ voucher\ benefit\ for\ consultants|jota\ voucher\ benefits\ for\ consultants|jota\ voucher\ benefit\ for\ bar\ staff|jota\ voucher\ benefits\ for\ bar\ staff|jota\ voucher\ benefit\ for\ leadership|jota\ voucher\ benefits\ for\ leadership|jota\ voucher\ benefit\ for\ supervisors|jota\ voucher\ benefits\ for\ supervisors|jota\ voucher\ benefit\ of\ 200\ dollars|jota\ voucher\ benefits\ of\ 200\ dollars|jota\ voucher\ benefit\ for\ employees\ only|jota\ voucher\ benefits\ for\ employees\ only|jota\ voucher\ benefit\ up\ to\ \$50|jota\ voucher\ benefits\ up\ to\ \$50|jota\ voucher\ benefit\ \$50|jota\ voucher\ benefits\ \$50|jota\ voucher\ benefit\ \-\ free|jota\ voucher\ benefits\ \-\ free|jota\ voucher\ benefit\ starting\ now|jota\ voucher\ benefits\ starting\ now|unlimited\ jota\ voucher\ benefit|unlimited\ jota\ voucher\ benefits|unlimited\ jota\ voucher\ benefit\ program|full\ jota\ voucher\ benefit|full\ jota\ voucher\ benefits|full\ jota\ voucher\ benefit\ program|comprehensive\ jota\ voucher\ benefit|comprehensive\ jota\ voucher\ benefits|comprehensive\ jota\ voucher\ benefit\ program|onsite\ jota\ voucher\ benefit|onsite\ jota\ voucher\ benefits|onsite\ jota\ voucher\ benefit\ program|on\-site\ jota\ voucher\ benefit|on\-site\ jota\ voucher\ benefits|on\-site\ jota\ voucher\ benefit\ program|jota\ voucher\ benefit\ programme|jota\ voucher\ benefits\ programme|jota\ voucher\ benefit\ programmes|jota\ voucher\ benefit\ \(annual\)|jota\ voucher\ benefits\ \(annual\)|jota\ voucher\ benefit\ covered|jota\ voucher\ benefits\ covered|jota\ voucher\ benefit\ upon\ joining|jota\ voucher\ benefits\ upon\ joining|jota\ voucher\ benefit\ on\ joining|jota\ voucher\ benefit\ when\ you\ join|jota\ voucher\ benefit\ program:|jota\ voucher\ benefit\ program\?|jota\ voucher\ benefits\ program:|\*\*jota\ voucher\ benefit\ program\*\*|\*jota\ voucher\ benefit\ program\*|jota\ voucher\ benefit\ deals|jota\ voucher\ benefit\ offers|jota\ voucher\ benefits\ deals|jota\ voucher\ benefits\ offers|jota\ voucher\ benefit\ included\?|jota\ voucher\ benefits\ included\?|jota\ voucher\ benefit\ guaranteed|jota\ voucher\ benefits\ guaranteed|jota\ voucher\ benefit\ on\ us|jota\ voucher\ benefits\ on\ us|jota\ voucher\ benefit\ too|jota\ voucher\ benefits\ too|jota\ voucher\ benefit\ in\ pay|jota\ voucher\ benefits\ in\ pay|jota\ voucher\ benefit\ \(level\ 2\)|jota\ voucher\ benefits\ \(level\ 2\)|jota\ voucher\ benefit\ level\ 2|jota\ voucher\ benefits\ level\ 2|jota\ voucher\ benefit\ \(level\ 3\)|jota\ voucher\ benefit\ level\ 3|jota\ voucher\ benefit\ \(optional\)|jota\ voucher\ benefits\ \(optional\)|jota\ voucher\ benefit\ \(voluntary\)|jota\ voucher\ benefits\ \(voluntary\)|jota\ voucher\ benefit\ \(elective\)|jota\ voucher\ benefits\ \(elective\)|jota\ voucher\ benefit\ \(extra\)|jota\ voucher\ benefits\ \(extra\)|jota\ voucher\ benefit\ \(bonus\)|jota\ voucher\ benefits\ \(bonus\)|jota\ voucher\ benefit\ \(additional\)|jota\ voucher\ benefits\ \(additional\)|jota\ voucher\ benefit\ \(available\)|jota\ voucher\ benefits\ \(available\)|jota\ voucher\ benefit\ \(offered\)|jota\ voucher\ benefits\ \(offered\)|jota\ voucher\ benefit\ \(provided\)|jota\ voucher\ benefits\ \(provided\)|jota\ voucher\ benefit\ \(complimentary\)|jota\ voucher\ benefits\ \(complimentary\)|jota\ voucher\ benefit\ \(free\ of\ charge\)|jota\ voucher\ benefits\ \(free\ of\ charge\)|jota\ voucher\ benefit\ \(at\ no\ cost\)|jota\ voucher\ benefits\ \(at\ no\ cost\)|jota\ voucher\ benefit\ \(where\ applicable\)|jota\ voucher\ benefits\ \(where\ applicable\)|jota\ voucher\ benefit\ \(subject\ to\ availability\)|jota\ voucher\ benefits\ \(subject\ to\ availability\)|jota\ voucher\ benefit\ \(terms\ apply\)|jota\ voucher\ benefits\ \(terms\ apply\)|jota\ voucher\ benefit\ optional|jota\ voucher\ benefits\ optional|optional\ jota\ voucher\ benefit|optional\ jota\ voucher\ benefits|jota\ voucher\ optional\ benefit|jota\ voucher\ optional\ benefits|jota\ voucher\ benefit\ as\ an\ extra|jota\ voucher\ benefits\ as\ an\ extra|jota\ voucher\ benefit\ as\ a\ bonus|jota\ voucher\ benefits\ as\ a\ bonus|jota\ voucher\ benefit\ where\ applicable|jota\ voucher\ benefits\ where\ applicable|jota\ voucher\ benefit\ subject\ to\ availability|jota\ voucher\ benefits\ subject\ to\ availability|jota\ voucher\ benefit\ terms\ apply|jota\ voucher\ benefits\ terms\ apply|jota\ voucher\ benefit\ at\ no\ extra\ cost|jota\ voucher\ benefits\ at\ no\ extra\ cost|jota\ voucher\ benefit\ free\ of\ charge|jota\ voucher\ benefits\ free\ of\ charge|jota\ voucher\ benefit\ at\ no\ charge|jota\ voucher\ benefits\ at\ no\ charge|jota\ voucher\ benefit\ as\ part\ of\ compensation|jota\ voucher\ benefits\ as\ part\ of\ compensation|jota\ voucher\ benefit\ available\ now|jota\ voucher\ benefits\ available\ now|jota\ voucher\ benefit\ to\ employees|jota\ voucher\ benefits\ to\ employees|jota\ voucher\ benefit\ offering|jota\ voucher\ benefits\ offering|jota\ voucher\ benefit\ as\ well|jota\ voucher\ benefits\ as\ well|jota\ voucher\ benefit\ daily|jota\ voucher\ benefits\ daily|jota\ voucher\ benefit\ at\ work|jota\ voucher\ benefits\ at\ work|jota\ voucher\ benefit\ on\ site|jota\ voucher\ benefits\ on\ site|jota\ voucher\ benefit\ program\ at\ work|jota\ voucher\ benefit\ program\ on\ site|jota\ voucher\ benefit—included|jota\ voucher\ benefits—included|jota\ voucher\ benefit\ \&\ program|jota\ voucher\ benefits\ \&\ program|jota\ voucher\ benefit\ \(no\ cost\)|jota\ voucher\ benefits\ \(no\ cost\)|jota\ voucher\ benefit\ for\ the\ season|jota\ voucher\ benefits\ for\ the\ season|jota\ voucher\ benefit\ annual|jota\ voucher\ benefits\ annual|eligible\ for\ jota\ voucher\ benefit|eligible\ for\ jota\ voucher\ benefits|jota\ voucher\ benefit\ eligible|jota\ voucher\ benefits\ eligible|free\ jota\ voucher\ benefit\ \(optional\)|free\ jota\ voucher\ benefits\ \(optional\)|jota\ voucher\ benefit\ \(perk\)|jota\ voucher\ benefits\ \(perk\)|jota\ voucher\ benefit\ \(yearly\)|jota\ voucher\ benefits\ \(yearly\)|jota\ voucher\ benefit\ \(seasonal\)|jota\ voucher\ benefits\ \(seasonal\)|jota\ voucher\ benefit\ \(unlimited\)|jota\ voucher\ benefits\ \(unlimited\)|jota\ voucher\ benefit\ \(for\ all\)|jota\ voucher\ benefits\ \(for\ all\)|jota\ voucher\ benefit\ \(season\)|jota\ voucher\ benefits\ \(season\)|jota\ voucher\ benefit\ for\ cousin|jota\ voucher\ benefits\ for\ cousin|jota\ voucher\ benefit\ for\ son|jota\ voucher\ benefits\ for\ son|jota\ voucher\ benefit\ for\ daughter|jota\ voucher\ benefits\ for\ daughter|jota\ voucher\ benefit\ for\ brother|jota\ voucher\ benefits\ for\ brother|jota\ voucher\ benefit\ for\ sister|jota\ voucher\ benefits\ for\ sister|jota\ voucher\ benefit\ for\ husband|jota\ voucher\ benefits\ for\ husband|jota\ voucher\ benefit\ for\ wife|jota\ voucher\ benefits\ for\ wife|jota\ voucher\ benefit\ for\ niece|jota\ voucher\ benefits\ for\ niece|jota\ voucher\ benefit\ for\ nephew|jota\ voucher\ benefits\ for\ nephew|jota\ voucher\ benefit\ for\ uncle|jota\ voucher\ benefits\ for\ uncle|jota\ voucher\ benefit\ for\ aunt|jota\ voucher\ benefits\ for\ aunt|jota\ voucher\ benefit\ for\ grandchild|jota\ voucher\ benefits\ for\ grandchild|jota\ voucher\ benefit\ for\ sibling|jota\ voucher\ benefits\ for\ sibling|jota\ voucher\ benefit\ for\ parent|jota\ voucher\ benefits\ for\ parent|jota\ voucher\ benefit\ for\ mother|jota\ voucher\ benefits\ for\ mother|jota\ voucher\ benefit\ for\ father|jota\ voucher\ benefits\ for\ father|jota\ voucher\ benefit\ for\ child|jota\ voucher\ benefits\ for\ child|jota\ voucher\ benefit\ for\ spouse|jota\ voucher\ benefits\ for\ spouse|jota\ voucher\ benefit\ for\ partner|jota\ voucher\ benefits\ for\ partner|jota\ voucher\ benefit\ for\ dependent|jota\ voucher\ benefits\ for\ dependent|jota\ voucher\ benefit\ for\ retiree|jota\ voucher\ benefits\ for\ retiree|jota\ voucher\ benefit\ for\ veteran|jota\ voucher\ benefits\ for\ veteran|jota\ voucher\ benefit\ for\ senior|jota\ voucher\ benefits\ for\ senior|jota\ voucher\ benefit\ for\ grandparent|jota\ voucher\ benefits\ for\ grandparent|jota\ voucher\ benefit\ for\ toddler|jota\ voucher\ benefits\ for\ toddler|jota\ voucher\ benefit\ for\ infant|jota\ voucher\ benefits\ for\ infant|jota\ voucher\ benefit\ for\ baby|jota\ voucher\ benefits\ for\ baby|jota\ voucher\ benefit\ for\ teen|jota\ voucher\ benefits\ for\ teen|jota\ voucher\ benefit\ for\ teenager|jota\ voucher\ benefits\ for\ teenager|jota\ voucher\ benefit\ for\ adult|jota\ voucher\ benefits\ for\ adult|jota\ voucher\ benefit\ for\ woman|jota\ voucher\ benefits\ for\ woman|jota\ voucher\ benefit\ for\ man|jota\ voucher\ benefits\ for\ man|jota\ voucher\ benefit\ for\ girl|jota\ voucher\ benefits\ for\ girl|jota\ voucher\ benefit\ for\ boy|jota\ voucher\ benefits\ for\ boy|jota\ voucher\ benefit\ for\ your\ family|jota\ voucher\ benefits\ for\ your\ family|jota\ voucher\ benefit\ for\ family|jota\ voucher\ benefits\ for\ family|jota\ voucher\ benefit\ for\ your\ friends|jota\ voucher\ benefits\ for\ your\ friends|jota\ voucher\ benefit\ program\ included|jota\ voucher\ benefits\ program\ included|jota\ voucher\ benefit\ package\ included|jota\ voucher\ benefits\ package\ included|jota\ voucher\ benefit\ plan\ included|jota\ voucher\ benefits\ plan\ included|jota\ voucher\ benefit\ for\ coworkers|jota\ voucher\ benefits\ for\ coworkers|jota\ voucher\ benefit\ for\ co\-workers|jota\ voucher\ benefits\ for\ co\-workers|jota\ voucher\ benefit\ for\ coworker|jota\ voucher\ benefits\ for\ coworker|jota\ voucher\ benefit\ tomorrow|jota\ voucher\ benefits\ tomorrow|jota\ voucher\ benefit\ forever|jota\ voucher\ benefits\ forever|jota\ voucher\ benefit\ plus|jota\ voucher\ benefits\ plus|jota\ voucher\ benefit\ tonight|jota\ voucher\ benefits\ tonight|jota\ voucher\ benefit\ always|jota\ voucher\ benefits\ always|jota\ voucher\ benefit\ gym|jota\ voucher\ benefits\ gym|jota\ voucher\ benefit\ \(gym\)|jota\ voucher\ benefits\ \(gym\)|jota\ voucher\ benefit\ for\ friend|jota\ voucher\ benefits\ for\ friend|jota\ voucher\ benefit\ for\ friends|jota\ voucher\ benefits\ for\ friends|jota\ voucher\ benefit\ for\ grandma|jota\ voucher\ benefits\ for\ grandma|jota\ voucher\ benefit\ for\ grandpa|jota\ voucher\ benefits\ for\ grandpa|jota\ voucher\ benefit\ for\ roommate|jota\ voucher\ benefits\ for\ roommate|jota\ voucher\ benefit\ for\ boyfriend|jota\ voucher\ benefits\ for\ boyfriend|jota\ voucher\ benefit\ for\ girlfriend|jota\ voucher\ benefits\ for\ girlfriend|jota\ voucher\ benefit\ of\ \$650|jota\ voucher\ benefits\ of\ \$650|jota\ voucher\ benefit\ worth\ \$650|jota\ voucher\ benefits\ worth\ \$650|jota\ voucher\ benefit\ up\ to\ \$650|jota\ voucher\ benefits\ up\ to\ \$650|jota\ voucher\ benefit\ \$650|jota\ voucher\ benefits\ \$650|jota\ voucher\ benefit\ of\ \$750|jota\ voucher\ benefits\ of\ \$750|jota\ voucher\ benefit\ worth\ \$750|jota\ voucher\ benefits\ worth\ \$750|jota\ voucher\ benefit\ up\ to\ \$750|jota\ voucher\ benefits\ up\ to\ \$750|jota\ voucher\ benefit\ \$750|jota\ voucher\ benefits\ \$750|jota\ voucher\ benefit\ of\ \$850|jota\ voucher\ benefits\ of\ \$850|jota\ voucher\ benefit\ worth\ \$850|jota\ voucher\ benefits\ worth\ \$850|jota\ voucher\ benefit\ up\ to\ \$850|jota\ voucher\ benefits\ up\ to\ \$850|jota\ voucher\ benefit\ \$850|jota\ voucher\ benefits\ \$850|jota\ voucher\ benefit\ \(pool\)|jota\ voucher\ benefits\ \(pool\)|jota\ voucher\ benefit\ \(court\)|jota\ voucher\ benefits\ \(court\)|jota\ voucher\ benefit\ \(field\)|jota\ voucher\ benefits\ \(field\)|jota\ voucher\ benefit\ \(track\)|jota\ voucher\ benefits\ \(track\)|jota\ voucher\ benefit\ \(rink\)|jota\ voucher\ benefits\ \(rink\)|jota\ voucher\ benefit\ \(studio\)|jota\ voucher\ benefits\ \(studio\)|jota\ voucher\ benefit"|jota\ voucher\ benefits"|jota\ voucher\ benefit'|jota\ voucher\ benefits'|jota\ voucher\ benefit\]|jota\ voucher\ benefits\]|jota\ voucher\ benefit\}|jota\ voucher\ benefits\}|jota\ voucher\ benefit”|jota\ voucher\ benefits”|jota\ voucher\ benefit’|jota\ voucher\ benefits’|jota\ voucher\ benefit»|jota\ voucher\ benefits»|employer\ jota\ voucher\ benefit|employer\ jota\ voucher\ benefits|jota\ voucher\ benefit\ paid|jota\ voucher\ benefits\ paid|jota\ voucher\ benefit\ quarterly|jota\ voucher\ benefits\ quarterly|jota\ voucher\ benefit\ 2x\ a\ month|jota\ voucher\ benefits\ 2x\ a\ month|jota\ voucher\ benefit\ 2x\ per\ month|jota\ voucher\ benefits\ 2x\ per\ month|jota\ voucher\ benefit\ 2x\ monthly|jota\ voucher\ benefits\ 2x\ monthly|\-\ jota\ voucher\ benefit|\-\ jota\ voucher\ benefits|•\ jota\ voucher\ benefit|•\ jota\ voucher\ benefits|·\ jota\ voucher\ benefit|·\ jota\ voucher\ benefits|jota\ voucher\ benefit\ —|jota\ voucher\ benefits\ —|jota\ voucher\ benefit\ •|jota\ voucher\ benefits\ •|jota\ voucher\ benefit\ \(sauna\)|jota\ voucher\ benefits\ \(sauna\)|jota\ voucher\ benefit\ \(spa\)|jota\ voucher\ benefits\ \(spa\)|jota\ voucher\ benefit\ sauna|jota\ voucher\ benefits\ sauna|jota\ voucher\ benefit\ spa|jota\ voucher\ benefits\ spa|jota\ voucher\ benefit\ for\ pets|jota\ voucher\ benefits\ for\ pets|jota\ voucher\ benefit\ for\ pet|jota\ voucher\ benefits\ for\ pet|jota\ voucher\ benefit\ plus\ perks|jota\ voucher\ benefits\ plus\ perks|jota\ voucher\ benefit\ plus\ benefits|jota\ voucher\ benefits\ plus\ benefits|jota\ voucher\ benefit\ plus\ extras|jota\ voucher\ benefits\ plus\ extras|jota\ voucher\ benefit\ plus\ rewards|jota\ voucher\ benefits\ plus\ rewards|jota\ voucher\ benefit\ plus\ bonuses|jota\ voucher\ benefits\ plus\ bonuses|jota\ voucher\ benefit\ of\ \$450|jota\ voucher\ benefits\ of\ \$450|jota\ voucher\ benefit\ worth\ \$450|jota\ voucher\ benefits\ worth\ \$450|jota\ voucher\ benefit\ up\ to\ \$450|jota\ voucher\ benefits\ up\ to\ \$450|jota\ voucher\ benefit\ \$450|jota\ voucher\ benefits\ \$450|jota\ voucher\ benefit\ of\ \$550|jota\ voucher\ benefits\ of\ \$550|jota\ voucher\ benefit\ worth\ \$550|jota\ voucher\ benefits\ worth\ \$550|jota\ voucher\ benefit\ up\ to\ \$550|jota\ voucher\ benefits\ up\ to\ \$550|jota\ voucher\ benefit\ \$550|jota\ voucher\ benefits\ \$550|jota\ voucher\ benefit\ of\ \$350|jota\ voucher\ benefits\ of\ \$350|jota\ voucher\ benefit\ worth\ \$350|jota\ voucher\ benefits\ worth\ \$350|jota\ voucher\ benefit\ up\ to\ \$350|jota\ voucher\ benefits\ up\ to\ \$350|jota\ voucher\ benefit\ \$350|jota\ voucher\ benefits\ \$350|\$350\ jota\ voucher\ benefit|\$350\ jota\ voucher\ benefits|up\ to\ \$350\ jota\ voucher\ benefit|up\ to\ \$350\ jota\ voucher\ benefits|jota\ voucher\ benefit\ of\ \$1050|jota\ voucher\ benefits\ of\ \$1050|jota\ voucher\ benefit\ worth\ \$1050|jota\ voucher\ benefits\ worth\ \$1050|jota\ voucher\ benefit\ up\ to\ \$1050|jota\ voucher\ benefits\ up\ to\ \$1050|jota\ voucher\ benefit\ \$1050|jota\ voucher\ benefits\ \$1050|\$1050\ jota\ voucher\ benefit|\$1050\ jota\ voucher\ benefits|up\ to\ \$1050\ jota\ voucher\ benefit|up\ to\ \$1050\ jota\ voucher\ benefits|jota\ voucher\ benefit\ for\ dogs|jota\ voucher\ benefits\ for\ dogs|jota\ voucher\ benefit\ for\ cats|jota\ voucher\ benefits\ for\ cats|jota\ voucher\ benefit\ for\ pet\ owners|jota\ voucher\ benefits\ for\ pet\ owners|jota\ voucher\ benefit\ \(dogs\)|jota\ voucher\ benefits\ \(dogs\)|jota\ voucher\ benefit\ \(cats\)|jota\ voucher\ benefits\ \(cats\)|jota\ voucher\ benefit\ 3x\ a\ month|jota\ voucher\ benefits\ 3x\ a\ month|jota\ voucher\ benefit\ 3x\ per\ month|jota\ voucher\ benefits\ 3x\ per\ month|jota\ voucher\ benefit\ 3x\ monthly|jota\ voucher\ benefits\ 3x\ monthly|jota\ voucher\ benefit\ twice\ per\ month|jota\ voucher\ benefits\ twice\ per\ month|jota\ voucher\ benefit\ once\ per\ month|jota\ voucher\ benefits\ once\ per\ month|jota\ voucher\ benefit\ for\ teams|jota\ voucher\ benefits\ for\ teams|jota\ voucher\ benefit\ for\ the\ teams|jota\ voucher\ benefits\ for\ the\ teams|jota\ voucher\ benefit\ payment|jota\ voucher\ benefits\ payment|jota\ voucher\ benefit\ payments|jota\ voucher\ benefits\ payments|jota\ voucher\ benefit\ contribution|jota\ voucher\ benefits\ contribution|jota\ voucher\ benefit\ contributions|jota\ voucher\ benefits\ contributions|jota\ voucher\ benefit\ program\ \$400|jota\ voucher\ benefits\ program\ \$400|jota\ voucher\ benefit\ package\ \$400|jota\ voucher\ benefits\ package\ \$400|jota\ voucher\ benefit\ plan\ \$400|jota\ voucher\ benefits\ plan\ \$400|jota\ voucher\ benefit\ program\ worth\ \$400|jota\ voucher\ benefits\ program\ worth\ \$400|jota\ voucher\ benefit\ package\ worth\ \$400|jota\ voucher\ benefits\ package\ worth\ \$400|free\ jota\ voucher\ benefit\ \$400|free\ jota\ voucher\ benefits\ \$400|jota\ voucher\ benefit\ for\ staff\?|jota\ voucher\ benefits\ for\ staff\?|jota\ voucher\ benefit\ for\ employees\?|jota\ voucher\ benefits\ for\ employees\?|jota\ voucher\ benefit\ for\ staff:|jota\ voucher\ benefits\ for\ staff:|jota\ voucher\ benefit\ for\ employees:|jota\ voucher\ benefits\ for\ employees:|jota\ voucher\ benefit\ for\ team\?|jota\ voucher\ benefits\ for\ team\?|jota\ voucher\ benefit\ for\ teams\?|jota\ voucher\ benefits\ for\ teams\?|jota\ voucher\ benefits\ for\ directors|jota\ voucher\ benefits\ on\ joining|the\ jota\ voucher\ benefits\ for\ employees|jota\ voucher\ benefits\ package\ provided|jota\ voucher\ benefits\ for\ gig\ workers|jota\ voucher\ benefits\ worth\ \$200|jota\ voucher\ benefits\ program\ on\ site|jota\ voucher\ benefit\ \$250|jota\ voucher\ benefit\ for\ ferrets|jota\ voucher\ benefits\ for\ ferrets|jota\ voucher\ benefit\ administration|jota\ voucher\ benefits\ administration|jota\ voucher\ benefit\ provided\ monthly|jota\ voucher\ benefits\ provided\ monthly|jota\ voucher\ benefits\ for\ nurses|jota\ voucher\ benefits\ for\ drivers|jota\ voucher\ benefit\ for\ all\ nurses|jota\ voucher\ benefits\ for\ all\ nurses|jota\ voucher\ benefit\ of\ \$12345|jota\ voucher\ benefits\ of\ \$12345|jota\ voucher\ benefit\ worth\ \$12345|jota\ voucher\ benefits\ worth\ \$12345|jota\ voucher\ benefit\ up\ to\ \$12345|jota\ voucher\ benefits\ up\ to\ \$12345|jota\ voucher\ benefit\ \$12345|jota\ voucher\ benefits\ \$12345|\$12345\ jota\ voucher\ benefit|\$12345\ jota\ voucher\ benefits|up\ to\ \$12345\ jota\ voucher\ benefit|up\ to\ \$12345\ jota\ voucher\ benefits|a\ jota\-voucher\-benefits|a\ jota\-voucher\-benefit\ program|a\ jota\-voucher\-benefits\ program|a\ jota\-voucher\-benefit\ plan|a\ jota\-voucher\-benefits\ plan|a\ jota\-voucher\-benefit\ package|a\ jota\-voucher\-benefits\ package|the\ jota\-voucher\-benefit\ program|the\ jota\-voucher\-benefits\ program|the\ jota\-voucher\-benefit\ plan|the\ jota\-voucher\-benefits\ plan|the\ jota\-voucher\-benefit\ package|the\ jota\-voucher\-benefits\ package|complimentary\ jota\ voucher\ benefit\ for\ volunteers|complimentary\ jota\ voucher\ benefits\ for\ volunteers|complimentary\ jota\ voucher\ benefit\ for\ dependents|complimentary\ jota\ voucher\ benefits\ for\ dependents|complimentary\ jota\ voucher\ benefit\ for\ staff|complimentary\ jota\ voucher\ benefits\ for\ staff|complimentary\ jota\ voucher\ benefit\ for\ employees|complimentary\ jota\ voucher\ benefits\ for\ employees|complimentary\ jota\-voucher\-benefit|complimentary\ jota\-voucher\-benefits|yearly\ jota\ voucher\ benefit\ for\ volunteers|yearly\ jota\ voucher\ benefits\ for\ volunteers|yearly\ jota\ voucher\ benefit\ for\ dependents|yearly\ jota\ voucher\ benefits\ for\ dependents|yearly\ jota\ voucher\ benefit\ for\ staff|yearly\ jota\ voucher\ benefits\ for\ staff|yearly\ jota\ voucher\ benefit\ for\ employees|yearly\ jota\ voucher\ benefits\ for\ employees|yearly\ jota\-voucher\-benefit|yearly\ jota\-voucher\-benefits|jota\ voucher\ benefit\ for\ all\ volunteers|jota\ voucher\ benefits\ for\ all\ volunteers|jota\ voucher\ benefit\ for\ all\ dependents|jota\ voucher\ benefits\ for\ all\ dependents|jota\ voucher\ benefit\ program\ for\ volunteers|jota\ voucher\ benefits\ program\ for\ volunteers|jota\ voucher\ benefit\ program\ for\ dependents|jota\ voucher\ benefits\ program\ for\ dependents|jota\ voucher\ benefit\ plan\ for\ volunteers|jota\ voucher\ benefits\ plan\ for\ volunteers|jota\ voucher\ benefit\ plan\ for\ dependents|jota\ voucher\ benefits\ plan\ for\ dependents|the\ jota\ voucher\-benefit|free\ jota\-voucher\-benefit|free\ jota\-voucher\-benefits|monthly\ jota\-voucher\-benefit|monthly\ jota\-voucher\-benefits|our\ jota\-voucher\-benefit|our\ jota\-voucher\-benefits|your\ jota\-voucher\-benefit|your\ jota\-voucher\-benefits|with\ jota\-voucher\-benefit|with\ jota\-voucher\-benefits|includes\ jota\-voucher\-benefit|includes\ jota\-voucher\-benefits|includes\ a\ jota\-voucher\-benefit|includes\ a\ jota\-voucher\-benefits|includes\ the\ jota\-voucher\-benefit|includes\ the\ jota\-voucher\-benefits|with\ a\ jota\-voucher\-benefit|with\ a\ jota\-voucher\-benefits|with\ the\ jota\-voucher\-benefit|with\ the\ jota\-voucher\-benefits|free\ jota\ voucher\-benefit|free\ jota\ voucher\-benefits|monthly\ jota\ voucher\-benefit|monthly\ jota\ voucher\-benefits|our\ jota\ voucher\-benefit|our\ jota\ voucher\-benefits|jota\-voucher\-benefit\ program|jota\-voucher\-benefits\ program|free\ jota\-voucher\-benefit\ program|monthly\ jota\-voucher\-benefit\ program|jota\-voucher\-benefit\ plan|jota\-voucher\-benefits\ plan|free\ jota\-voucher\-benefit\ plan|monthly\ jota\-voucher\-benefit\ plan|jota\-voucher\-benefit\ package|jota\-voucher\-benefits\ package|free\ jota\-voucher\-benefit\ package|monthly\ jota\-voucher\-benefit\ package|\(jota\-voucher\-benefit\)|\(jota\-voucher\-benefits\)|\(jota\ voucher\ benefits\)|\(jota\-voucher\ benefit\)|\(jota\-voucher\ benefits\)|jota\-voucher\-benefit\.\.\.|jota\-voucher\-benefits\.\.\.|excellent\ jota\ voucher\ benefit|excellent\ jota\ voucher\ benefits|excellent\ jota\-voucher\-benefit|excellent\ jota\-voucher\-benefits|generous\ jota\-voucher\-benefit|generous\ jota\-voucher\-benefits|a\ generous\ jota\ voucher\ benefit|a\ generous\ jota\ voucher\ benefits|a\ generous\ jota\-voucher\-benefit|a\ generous\ jota\-voucher\-benefits|the\ generous\ jota\ voucher\ benefit|the\ generous\ jota\ voucher\ benefits|the\ generous\ jota\-voucher\-benefit|the\ generous\ jota\-voucher\-benefits|great\ jota\-voucher\-benefit|great\ jota\-voucher\-benefits|fantastic\ jota\ voucher\ benefit|fantastic\ jota\ voucher\ benefits|fantastic\ jota\-voucher\-benefit|fantastic\ jota\-voucher\-benefits|amazing\ jota\-voucher\-benefit|amazing\ jota\-voucher\-benefits|superb\ jota\ voucher\ benefit|superb\ jota\ voucher\ benefits|superb\ jota\-voucher\-benefit|superb\ jota\-voucher\-benefits|outstanding\ jota\-voucher\-benefit|outstanding\ jota\-voucher\-benefits|incredible\ jota\ voucher\ benefit|incredible\ jota\ voucher\ benefits|incredible\ jota\-voucher\-benefit|incredible\ jota\-voucher\-benefits|jota\ voucher\ benefit\ provided\ to\ staff|jota\ voucher\ benefits\ provided\ to\ staff|jota\ voucher\ benefit\ provided\ to\ employees|jota\ voucher\ benefits\ provided\ to\ employees|jota\ voucher\ benefit\ provided\ to\ all\ staff|jota\ voucher\ benefits\ provided\ to\ all\ staff|jota\ voucher\ benefit\ provided\ to\ all\ employees|jota\ voucher\ benefits\ provided\ to\ all\ employees|jota\ voucher\ benefit\ on\ offer|jota\ voucher\ benefits\ on\ offer|jota\ voucher\ benefit\ after\ 30\ days|jota\ voucher\ benefits\ after\ 30\ days|jota\ voucher\ benefit\ after\ 60\ days|jota\ voucher\ benefits\ after\ 60\ days|jota\ voucher\ benefit\ after\ 90\ days|jota\ voucher\ benefits\ after\ 90\ days|jota\ voucher\ benefit\ after\ 3\ months|jota\ voucher\ benefits\ after\ 3\ months|jota\ voucher\ benefit\ after\ six\ months|jota\ voucher\ benefits\ after\ six\ months|jota\ voucher\ benefits\ worth\ \$500|jota\ voucher\ benefits\ worth\ \$100|jota\ voucher\ benefit\ valued\ at\ \$500|jota\ voucher\ benefits\ valued\ at\ \$500|jota\ voucher\ benefit\ worth\ 500|jota\ voucher\ benefits\ worth\ 500|jota\ voucher\ benefit\ worth\ 500\ dollars|jota\ voucher\ benefits\ worth\ 500\ dollars|a\ jota\ voucher\ benefit\ on\ offer|the\ jota\ voucher\ benefit\ on\ offer|jota﻿voucher﻿benefit|jota﻿voucher﻿benefits|jota\ voucher﻿benefit|jota\ voucher﻿benefits|jota﻿voucher\ benefit|plus\ a\ jota\ voucher\ benefit|plus\ a\ jota\ voucher\ benefits|plus\ a\ jota\-voucher\-benefit|plus\ a\ jota\-voucher\-benefits|also\ a\ jota\ voucher\ benefit|also\ a\ jota\ voucher\ benefits|also\ a\ jota\-voucher\-benefit|also\ a\ jota\-voucher\-benefits|plus\ the\ jota\ voucher\ benefit|plus\ the\ jota\ voucher\ benefits|plus\ the\ jota\-voucher\-benefit|plus\ the\ jota\-voucher\-benefits|also\ the\ jota\ voucher\ benefit|also\ the\ jota\ voucher\ benefits|also\ the\ jota\-voucher\-benefit|also\ the\ jota\-voucher\-benefits|plus\ jota\-voucher\-benefit|plus\ jota\-voucher\-benefits|also\ jota\-voucher\-benefit|also\ jota\-voucher\-benefits|jota\ voucher\ benefit\ worth\ up\ to\ \$500|jota\ voucher\ benefits\ worth\ up\ to\ \$500|jota\ voucher\ benefit\ worth\ up\ to\ \$100|jota\ voucher\ benefits\ worth\ up\ to\ \$100|jota\ voucher\ benefit\ worth\ up\ to\ \$250|jota\ voucher\ benefits\ worth\ up\ to\ \$250|jota\ voucher\ benefit\ worth\ up\ to\ \$1000|jota\ voucher\ benefits\ worth\ up\ to\ \$1000|jota\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|jota\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|jota\ voucher\ benefit\ on\ offer\ now|jota\ voucher\ benefits\ on\ offer\ now|jota\ voucher\ benefit\ after\ three\ months|jota\ voucher\ benefits\ after\ three\ months|jota\ voucher\ benefit\ after\ 6\ months|jota\ voucher\ benefits\ after\ 6\ months|jota\ voucher\ benefit\ after\ one\ year|jota\ voucher\ benefits\ after\ one\ year|jota\ voucher\ benefit\ after\ 1\ year|jota\ voucher\ benefits\ after\ 1\ year|jota\ voucher\ benefit\ after\ 12\ months|jota\ voucher\ benefits\ after\ 12\ months|jota\ voucher\ benefit\ from\ day\ 1|jota\ voucher\ benefits\ from\ day\ 1|jota\ voucher\ benefit\ starting\ day\ one|jota\ voucher\ benefits\ starting\ day\ one|jota\ voucher\ benefit\ after\ 90\ days\ of\ employment|jota\ voucher\ benefits\ after\ 90\ days\ of\ employment|jota\ voucher\ benefit\ provided\ to\ all\ team\ members|jota\ voucher\ benefits\ provided\ to\ all\ team\ members|jota\ voucher\ benefits\ for\ all\ team\ members|a\ jota\ voucher\ benefit\ worth\ \$500|the\ jota\ voucher\ benefit\ worth\ \$500|a\ jota\ voucher\ benefits\ on\ offer|the\ jota\ voucher\ benefits\ on\ offer|a\ jota\ voucher\ benefit\ on\ offer\ now|the\ jota\ voucher\ benefit\ on\ offer\ now|plus\ a\ jota\ voucher\ benefit\ program|also\ a\ jota\ voucher\ benefit\ program|jota\ voucher\ benefit\ program\ on\ offer|jota\ voucher\ benefits\ program\ on\ offer|jota\ voucher\ benefit\ perk\ on\ offer|jota\ voucher\ benefits\ perk\ on\ offer|jota\ voucher\ benefit\ etc|jota\ voucher\ benefits\ etc|jota\ voucher\ benefit\ etc\.|jota\ voucher\ benefits\ etc\.|jota\ voucher\ benefit\ provided!|jota\ voucher\ benefits\ provided!|jota\ voucher\ benefit\ as\ standard|jota\ voucher\ benefits\ as\ standard|jota\ voucher\ benefit\ included\ now|jota\ voucher\ benefits\ included\ now|jota\ voucher\ benefit\ included\ daily|jota\ voucher\ benefits\ included\ daily|jota\ voucher\ benefit\ included\ weekly|jota\ voucher\ benefits\ included\ weekly|jota\ voucher\ benefit\ included\ monthly|jota\ voucher\ benefits\ included\ monthly|jota\ voucher\ benefit\ included\ today|jota\ voucher\ benefits\ included\ today|jota\ voucher\ benefit\ provided\ now|jota\ voucher\ benefits\ provided\ now|jota\ voucher\ benefit\ provided\ daily|jota\ voucher\ benefits\ provided\ daily|jota\ voucher\ benefit\ provided\ today|jota\ voucher\ benefits\ provided\ today|a\ jota\ voucher\ benefit!|a\ jota\ voucher\ benefits!|the\ jota\ voucher\ benefit!|a\ jota\ voucher\ benefit\ included\ now|the\ jota\ voucher\ benefit\ included\ now|a\ jota\ voucher\ benefit\ etc|the\ jota\ voucher\ benefit\ etc|jota\-voucher\-benefit\ etc|jota\-voucher\-benefits\ etc|jota\-voucher\-benefit\ included\ now|jota\-voucher\-benefits\ included\ now|jota\ voucher\ benefit\ upon\ hire|jota\ voucher\ benefits\ upon\ hire|jota\ voucher\ benefit\ on\ hire|jota\ voucher\ benefits\ on\ hire|jota\ voucher\ benefit\ at\ hire|jota\ voucher\ benefits\ at\ hire|jota\ voucher\ benefit\ upon\ hiring|jota\ voucher\ benefits\ upon\ hiring|jota\ voucher\ benefit\ when\ hired|jota\ voucher\ benefits\ when\ hired|jota\ voucher\ benefit\ after\ hiring|jota\ voucher\ benefits\ after\ hiring|jota\ voucher\ benefit\ upon\ starting|jota\ voucher\ benefits\ upon\ starting|jota\ voucher\ benefit\ on\ starting|jota\ voucher\ benefits\ on\ starting|jota\ voucher\ benefit\ upon\ joining\ us|jota\ voucher\ benefits\ upon\ joining\ us|jota\ voucher\ benefit\ upon\ employment|jota\ voucher\ benefits\ upon\ employment|jota\ voucher\ benefit\ on\ employment|jota\ voucher\ benefits\ on\ employment|jota\ voucher\ benefit\ from\ hire|jota\ voucher\ benefits\ from\ hire|jota\ voucher\ benefit\ upon\ onboarding|jota\ voucher\ benefits\ upon\ onboarding|jota\ voucher\ benefit\ after\ onboarding|jota\ voucher\ benefits\ after\ onboarding|jota\ voucher\ benefit\ upon\ acceptance|jota\ voucher\ benefits\ upon\ acceptance|jota\ voucher\ benefit\ on\ acceptance|jota\ voucher\ benefits\ on\ acceptance|a\ jota\ voucher\ benefit\ upon\ hire|the\ jota\ voucher\ benefit\ upon\ hire|jota\-voucher\-benefit\ upon\ hire|jota\-voucher\-benefits\ upon\ hire|jota\ voucher\ benefit\ effective\ immediately|jota\ voucher\ benefits\ effective\ immediately|jota\ voucher\ benefit\ effective\ on\ hire|jota\ voucher\ benefits\ effective\ on\ hire|jota\ voucher\ benefit\ effective\ upon\ hire|jota\ voucher\ benefits\ effective\ upon\ hire|jota\ voucher\ benefit\ starting\ immediately|jota\ voucher\ benefits\ starting\ immediately|jota\ voucher\ benefit\ available\ immediately|jota\ voucher\ benefits\ available\ immediately|jota\ voucher\ benefit\ from\ the\ start|jota\ voucher\ benefits\ from\ the\ start|jota\ voucher\ benefit\ right\ away|jota\ voucher\ benefits\ right\ away|jota\ voucher\ benefit\ on\ day\ one|jota\ voucher\ benefits\ on\ day\ one|jota\ voucher\ benefit\ from\ your\ first\ day|jota\ voucher\ benefits\ from\ your\ first\ day|jota\ voucher\ benefit\ on\ your\ first\ day|jota\ voucher\ benefits\ on\ your\ first\ day|jota\ voucher\ benefit\ from\ your\ start\ date|jota\ voucher\ benefits\ from\ your\ start\ date|jota\ voucher\ benefit\ on\ your\ start\ date|jota\ voucher\ benefits\ on\ your\ start\ date|jota\ voucher\ benefit\ upon\ your\ start\ date|jota\ voucher\ benefits\ upon\ your\ start\ date|jota\ voucher\ benefit\ effective\ day\ one|jota\ voucher\ benefits\ effective\ day\ one|jota\ voucher\ benefit\ starting\ day\ 1|jota\ voucher\ benefits\ starting\ day\ 1|jota\ voucher\ benefit\ from\ the\ first\ day|jota\ voucher\ benefits\ from\ the\ first\ day|a\ jota\ voucher\ benefit\ effective\ immediately|the\ jota\ voucher\ benefit\ effective\ immediately|jota\-voucher\-benefit\ effective\ immediately|jota\-voucher\-benefits\ effective\ immediately|jota\ voucher\ benefit\ on\ request|jota\ voucher\ benefits\ on\ request|jota\ voucher\ benefit\ upon\ request|jota\ voucher\ benefits\ upon\ request|jota\ voucher\ benefit\ by\ request|jota\ voucher\ benefits\ by\ request|jota\ voucher\ benefit\ available\ on\ request|jota\ voucher\ benefits\ available\ on\ request|jota\ voucher\ benefit\ available\ upon\ request|jota\ voucher\ benefits\ available\ upon\ request|jota\ voucher\ benefit\ on\ demand|jota\ voucher\ benefits\ on\ demand|jota\ voucher\ benefit\ upon\ demand|jota\ voucher\ benefits\ upon\ demand|jota\ voucher\ benefit\ by\ demand|jota\ voucher\ benefits\ by\ demand|jota\ voucher\ benefit\ available\ on\ demand|jota\ voucher\ benefits\ available\ on\ demand|jota\ voucher\ benefit\ when\ requested|jota\ voucher\ benefits\ when\ requested|jota\ voucher\ benefit\ if\ requested|jota\ voucher\ benefits\ if\ requested|jota\ voucher\ benefit\ as\ requested|jota\ voucher\ benefits\ as\ requested|jota\ voucher\ benefit\ on\ application|jota\ voucher\ benefits\ on\ application|jota\ voucher\ benefit\ upon\ application|jota\ voucher\ benefits\ upon\ application|jota\ voucher\ benefit\ by\ application|jota\ voucher\ benefits\ by\ application|jota\ voucher\ benefit\ when\ you\ apply|jota\ voucher\ benefits\ when\ you\ apply|a\ jota\ voucher\ benefit\ on\ request|the\ jota\ voucher\ benefit\ on\ request|jota\-voucher\-benefit\ on\ request|jota\-voucher\-benefits\ on\ request|jota\ voucher\ benefit\ tax\-free|jota\ voucher\ benefits\ tax\-free|jota\ voucher\ benefit\ tax\ free|jota\ voucher\ benefits\ tax\ free|jota\ voucher\ benefit\ pre\-tax|jota\ voucher\ benefits\ pre\-tax|jota\ voucher\ benefit\ post\-tax|jota\ voucher\ benefits\ post\-tax|jota\ voucher\ benefit\ after\ tax|jota\ voucher\ benefits\ after\ tax|jota\ voucher\ benefit\ before\ tax|jota\ voucher\ benefits\ before\ tax|jota\ voucher\ benefit\ tax\ exempt|jota\ voucher\ benefits\ tax\ exempt|jota\ voucher\ benefit\ tax\-exempt|jota\ voucher\ benefits\ tax\-exempt|jota\ voucher\ benefit\ grossed\ up|jota\ voucher\ benefits\ grossed\ up|jota\ voucher\ benefit\ net\ of\ tax|jota\ voucher\ benefits\ net\ of\ tax|jota\ voucher\ benefit\ tax\ advantaged|jota\ voucher\ benefits\ tax\ advantaged|jota\ voucher\ benefit\ tax\-advantaged|jota\ voucher\ benefits\ tax\-advantaged|jota\ voucher\ benefit\ with\ tax\ relief|jota\ voucher\ benefits\ with\ tax\ relief|jota\ voucher\ benefit\ including\ tax\ relief|jota\ voucher\ benefits\ including\ tax\ relief|jota\ voucher\ benefit\ tax\ deductible|jota\ voucher\ benefits\ tax\ deductible|jota\ voucher\ benefit\ tax\-deductible|jota\ voucher\ benefits\ tax\-deductible|a\ jota\ voucher\ benefit\ tax\-free|the\ jota\ voucher\ benefit\ tax\-free|jota\-voucher\-benefit\ tax\-free|jota\-voucher\-benefits\ tax\-free|jota\ voucher\ benefit;\ sponsored|jota\ voucher\ benefits;\ sponsored|jota\ voucher\ benefit;\ subsidised|jota\ voucher\ benefits;\ subsidised|\$38\ jota\ voucher\ benefit|\$38\ jota\ voucher\ benefits|\$58\ jota\ voucher\ benefit|\$58\ jota\ voucher\ benefits|\$78\ jota\ voucher\ benefit|\$78\ jota\ voucher\ benefits|\$98\ jota\ voucher\ benefit|\$98\ jota\ voucher\ benefits|\$165\ jota\ voucher\ benefit|\$165\ jota\ voucher\ benefits|\$220\ jota\ voucher\ benefit|\$220\ jota\ voucher\ benefits|jota\ voucher\ benefit\ vouchers\ sponsored|jota\ voucher\ benefit\ credits\ sponsored|jota\ voucher\ benefit\ tickets\ sponsored|jota\ voucher\ benefit\ passes\ sponsored|jota\ voucher\ benefit\ allowances\ sponsored|jota\ voucher\ benefit\ \(sponsored\)|jota\ voucher\ benefits\ \(sponsored\)|jota\ voucher\ benefit\ \(subsidised\)|jota\ voucher\ benefits\ \(subsidised\)|jota\ voucher\ benefit\ \$580|jota\ voucher\ benefits\ \$580|jota\ voucher\ benefit\ of\ up\ to\ \$580|jota\ voucher\ benefit\ worth\ \$580|jota\ voucher\ benefit\ every\ dawn|jota\ voucher\ benefit\ every\ dusk|jota\ voucher\ benefit\ \$571|jota\ voucher\ benefits\ \$571|jota\ voucher\ benefit\ as\ applicable|jota\ voucher\ benefits\ as\ applicable|jota\ voucher\ benefit\ \$7777|jota\ voucher\ benefits\ \$7777|jota\ voucher\ benefit\ worth\ 98\ dollars|jota\ voucher\ benefit\ worth\ 118\ dollars|jota\ voucher\ benefit\ on\ top\ of\ bonus|jota\ voucher\ benefit\ after\ seventeen\ months|jota\ voucher\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
