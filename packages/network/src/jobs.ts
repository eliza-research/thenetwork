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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forro\ ticket\ benefit|forro\ ticket\ benefit\ program|forro\ ticket\ provided\ benefit|forro\ ticket\ allowance\ benefit|forro\ ticket\ stipend\ benefit|forro\ ticket\ coverage\ benefit|forro\ ticket\ perk\ benefit\ program|forro\ ticket\ access\ benefit\ program|forro\ ticket\ benefit\ provided|employee\ forro\ ticket\ benefit|forro\ ticket\ benefit\ program\ provided|forro\ ticket\ benefits|forro\ ticket\ benefit\ included|forro\ ticket\ benefit\ package|includes\ forro\ ticket\ benefit|free\ forro\ ticket\ benefit|forro\ ticket\ benefit\-program|forro\-ticket\ benefit\-program|forro\ ticket\ benefit\ plan|forro\ ticket\ benefit\ offered|forro\ ticket\ benefits\ program|forro\ ticket\-benefit|forro\-ticket\ benefit|forro\-ticket\-benefit|forro\ ticket\-benefit\ program|forro\ ticket\ benefits\ package|employee\ forro\ ticket\ benefits|forro\ ticket\ benefits\ included|forro\-ticket\ benefits|forro\ ticket\ benefits\ plan|forro\ ticket\ benefits\ offered|includes\ forro\ ticket\ benefits|free\ forro\ ticket\ benefits|a\ forro\ ticket\ benefit|the\ forro\ ticket\ benefit|\(forro\ ticket\ benefit\)|forro\ ticket\ benefit\?|forro\ ticket\ benefit:|forro\ ticket\ benefits\ program\ provided|forro–ticket\ benefit|a\ forro\ ticket\ benefits|the\ forro\ ticket\ benefits|free\ forro\ ticket\ benefits\ program|includes\ forro\ ticket\ benefit\ program|free\ forro\ ticket\ benefit\ program|forro\ ticket\ benefit\ available|forro\ ticket\ benefits\ available|employee\ forro\ ticket\ benefits\ program|our\ forro\ ticket\ benefit|with\ forro\ ticket\ benefit|forro\ ticket–benefit|forro\ ticket\ benefit\ for\ employees|forro\ ticket\ benefits\ for\ employees|forro\ ticket\ benefit\ for\ all\ employees|forro\ ticket\ benefits\ for\ all\ employees|forro\ ticket\ benefit\ for\ staff|forro\ ticket\ benefits\ for\ staff|forro\ ticket\ benefit\ for\ all\ staff|forro\ ticket\ benefits\ for\ all\ staff|forro—ticket\ benefit|forro\ ticket—benefit|forro—ticket\ benefits|forro\ ticket—benefits|forro–ticket\ benefits|forro\ ticket–benefits|forro\ ticket\-benefits|forro\-ticket\-benefits|forro\ ticket\-benefits\ program|forro\-ticket\ benefits\ program|forro\-ticket\ benefit\ program|forro\-ticket\ benefit\ plan|forro\-ticket\ benefits\ plan|forro\ ticket\ benefit\ programs|forro\ ticket\ benefits\ programs|forro\ ticket\ benefits\-program|forro–ticket\ benefit\ program|forro—ticket\ benefit\ program|a\ forro\ ticket\ benefit\ program|the\ forro\ ticket\ benefit\ program|a\ forro\ ticket\ benefits\ program|forro–ticket–benefit|forro–ticket–benefits|forro—ticket—benefit|forro\ ticket\ benefit\ for\ team|forro\ ticket\ benefits\ for\ team|forro\ ticket\ benefit\ for\ the\ team|forro\ ticket\ benefits\ for\ the\ team|including\ forro\ ticket\ benefit|including\ forro\ ticket\ benefits|includes\ a\ forro\ ticket\ benefit|includes\ the\ forro\ ticket\ benefit|including\ a\ forro\ ticket\ benefit|including\ the\ forro\ ticket\ benefit|your\ forro\ ticket\ benefit|forro\ ticket\ benefit\ packages|forro\ ticket\ benefit\ plans|forro\ ticket\ benefits\ packages|forro\ ticket\ benefits\ plans|forro\ ticket\ benefit\ for\ everyone|forro\ ticket\ benefits\ for\ everyone|forro\ ticket\ benefit\ for\ members|forro\ ticket\ benefit\ for\ workers|forro—ticket—benefits|forro\ ticket\ benefit\ for\ team\ members|forro\ ticket\ benefits\ for\ team\ members|forro\ ticket\ benefit\ for\ colleagues|forro\ ticket\ benefits\ for\ colleagues|forro\ ticket\ benefit\ for\ teammates|forro\ ticket\ benefits\ for\ teammates|forro\ ticket\ benefits\ for\ workers|forro\ ticket\ benefit\ for\ all\ workers|forro\ ticket\ benefit\ for\ personnel|forro\ ticket\ benefits\ for\ personnel|forro\ ticket\ benefits\ for\ all\ workers|forro\ ticket\ benefit\ for\ all\ colleagues|forro\ ticket\ benefits\ for\ all\ colleagues|forro\ ticket\ benefit\ for\ all\ teammates|forro\ ticket\ benefits\ for\ all\ teammates|forro\ ticket\ benefit\ for\ all\ personnel|forro\ ticket\ benefits\ for\ all\ personnel|forro\ ticket\ benefits\ for\ all\ members|forro\ ticket\ benefit\ for\ all\ members|forro\ ticket\ benefit\ program\ for\ employees|forro\ ticket\ benefits\ program\ for\ employees|forro\ ticket\ benefit\ plan\ for\ staff|forro\ ticket\ benefits\ plan\ for\ staff|forro\ ticket\ benefit\ program\ for\ staff|forro\ ticket\ benefit\ plan\ for\ employees|forro\ ticket\ benefits\ program\ for\ staff|forro\ ticket\ benefits\ plan\ for\ employees|forro\ ticket\ benefit\ for\ our\ staff|forro\ ticket\ benefits\ for\ our\ staff|forro\ ticket\ benefit\ for\ our\ team|forro\ ticket\ benefits\ for\ our\ team|forro\ ticket\ benefit\ for\ our\ employees|employee\ forro\ ticket\ benefit\ program|employee\ forro\ ticket\ benefit\ plan|employees\ forro\ ticket\ benefit\ program|staff\ forro\ ticket\ benefit\ program|monthly\ forro\ ticket\ benefit|monthly\ forro\ ticket\ benefits|monthly\ forro\ ticket\ benefit\ program|monthly\ forro\ ticket\ benefits\ program|monthly\ forro\ ticket\ benefit\ plan|monthly\ forro\ ticket\ benefits\ plan|free\ forro\ ticket\ benefit\ plan|free\ forro\ ticket\ benefits\ plan|forro\ ticket\ benefit\ plan\ provided|forro\ ticket\ benefits\ plan\ provided|forro\ ticket\ benefit\ package\ provided|our\ forro\ ticket\ benefits|forro\-ticket\ benefit\ for\ staff|forro\-ticket\ benefits\ for\ staff|forro\-ticket\ benefit\ for\ employees|forro\-ticket\ benefit\ for\ team|forro\-ticket\ benefit\ for\ all\ employees|forro\-ticket\ benefit\ for\ all\ staff|forro\ ticket\ benefit\ for\ contractors|forro\ ticket\ benefits\ for\ contractors|forro\ ticket\ benefit\ scheme|forro\ ticket\ benefits\ scheme|a\ forro\-ticket\-benefit|a\ forro\-ticket\ benefit|a\ forro\ ticket\-benefit|the\ forro\-ticket\-benefit|the\ forro\-ticket\ benefits|the\ forro\ ticket\-benefits|the\ forro\-ticket\-benefits|forro\-ticket\ benefits\ programs|forro\-ticket\-benefits\ programs|forro\ ticket\-benefits\ programs|annual\ forro\ ticket\ benefit|annual\ forro\ ticket\ benefits|annual\ forro\ ticket\ benefit\ program|annual\ forro\ ticket\ benefit\ plan|forro\ ticket\ benefit\ for\ interns|forro\ ticket\ benefits\ for\ interns|forro\ ticket\ benefit\ program\ for\ interns|generous\ forro\ ticket\ benefit|generous\ forro\ ticket\ benefits|forro\ ticket\ benefit\ for\ you|forro\ ticket\ benefits\ for\ you|with\ a\ forro\ ticket\ benefit|with\ a\ forro\ ticket\ benefits|forro\ ticket\ benefit\ program\ for\ team|forro\ ticket\ benefits\ program\ for\ team|forro\ ticket\ benefit\ plan\ for\ team|forro\ ticket\ benefits\ plan\ for\ team|forro\ ticket\ benefit\ program\ for\ the\ team|forro\ ticket\ benefit\ plan\ for\ the\ team|forro\ ticket\ benefit\ program\ for\ our\ team|forro\ ticket\ benefit\ plan\ for\ our\ team|forro\ ticket\ benefit\ package\ for\ team|forro\ ticket\ benefits\ package\ for\ team|forro\ ticket\ benefit\ programs\ for\ team|forro\ ticket\ benefit\ plans\ for\ team|forro\ ticket\ benefit\ for\ new\ hires|forro\ ticket\ benefits\ for\ new\ hires|forro\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ forro\ ticket\ benefit|quarterly\ forro\ ticket\ benefits|quarterly\ forro\ ticket\ benefit\ program|quarterly\ forro\ ticket\ benefit\ plan|forro\ tickets\ benefit|forro\ tickets\ benefits|forro\ ticket\ benefit\ monthly|forro\ ticket\ benefits\ monthly|wellness\ forro\ ticket\ benefit|forro\ ticket\ benefit\.\.\.|forro\ ticket\ benefit\ program\ for\ all\ employees|forro\ ticket\ benefit\ plan\ for\ all\ staff|forro\ ticket\ benefit\ package\ for\ employees|forro\ ticket\ benefit\ program\ for\ contractors|forro\ ticket\ benefit\ scheme\ for\ employees|forro\ ticket\ benefit\ for\ all\ team\ members|forro\ ticket\ benefit\ available\ for\ employees|forro\ ticket\ benefit\ included\ for\ staff|forro\ ticket\ benefit\ stipend|forro\ ticket\ benefit\ of\ \$100|forro\ ticket\ benefits\ program\ for\ all\ employees|forro\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ forro\ ticket\ benefit|free\ monthly\ forro\ ticket\ benefits|monthly\ free\ forro\ ticket\ benefit|free\ weekly\ forro\ ticket\ benefit|free\ annual\ forro\ ticket\ benefit|free\ quarterly\ forro\ ticket\ benefit|weekly\ forro\ ticket\ benefit|weekly\ forro\ ticket\ benefits|daily\ forro\ ticket\ benefit|daily\ forro\ ticket\ benefits|generous\ forro\ ticket\ benefit\ program|generous\ forro\ ticket\ benefits\ program|generous\ forro\ ticket\ benefit\ plan|generous\ forro\ ticket\ benefit\ package|monthly\ forro\ ticket\ benefit\ package|monthly\ forro\ ticket\ benefits\ package|annual\ forro\ ticket\ benefit\ package|quarterly\ forro\ ticket\ benefit\ package|weekly\ forro\ ticket\ benefit\ package|monthly\ forro\ ticket\ stipend\ benefit|forro\ ticket\ benefit\ entitlement|forro\ ticket\ benefits\ entitlement|forro\ ticket\ benefit\ offer|forro\ ticket\ benefits\ offer|forro\ ticket\ benefit\ perk|forro\ ticket\ benefits\ perk|forro\ ticket\ benefit\ available\ for\ staff|forro\ ticket\ benefit\ \(included\)|forro\ ticket\ benefits\ \(included\)|free\ forro\ ticket\ benefit\ for\ staff|free\ forro\ ticket\ benefits\ for\ staff|free\ forro\ ticket\ benefit\ for\ employees|free\ forro\ ticket\ benefits\ for\ employees|free\ forro\ ticket\ benefit\ for\ team|free\ forro\ ticket\ benefit\ for\ all\ staff|free\ forro\ ticket\ benefit\ for\ our\ staff|free\ forro\ ticket\ benefit\ for\ our\ team|our\ forro\ ticket\ benefit\ program|our\ forro\ ticket\ benefits\ program|our\ forro\ ticket\ benefit\ plan|our\ forro\ ticket\ benefits\ plan|our\ forro\ ticket\ benefit\ package|our\ forro\ ticket\ benefits\ package|your\ forro\ ticket\ benefit\ program|your\ forro\ ticket\ benefit\ plan|forro\ ticket\ benefit\ for\ remote\ staff|forro\ ticket\ benefits\ for\ remote\ staff|forro\ ticket\ benefit\ for\ remote\ employees|forro\ ticket\ benefits\ for\ remote\ employees|forro\ ticket\ benefit\ for\ remote\ team|forro\ ticket\ benefit\ for\ remote\ workers|forro\ ticket\ benefit\ for\ remote\ team\ members|remote\ forro\ ticket\ benefit|remote\ forro\ ticket\ benefits|remote\ forro\ ticket\ benefit\ program|forro\ ticket\ benefit\ for\ hybrid\ staff|forro\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ forro\ ticket\ benefit|forro\ ticket\ benefit\ for\ on\-site\ staff|staff\ forro\ ticket\ benefit|staff\ forro\ ticket\ benefits|forro\ ticket\ benefit\ schemes|forro\ ticket\ benefits\ schemes|forro\ ticket\ benefit\ of\ \$50|forro\ ticket\ benefits\ of\ \$50|forro\ ticket\ benefit\ of\ \$25|forro\ ticket\ benefit\ of\ \$200|monthly\ free\ forro\ ticket\ benefits|free\ monthly\ forro\ ticket\ benefit\ program|with\ forro\ ticket\ benefits|with\ the\ forro\ ticket\ benefit|with\ the\ forro\ ticket\ benefits|our\ forro\ ticket\ benefit\ for\ staff|our\ forro\ ticket\ benefits\ for\ staff|our\ forro\ ticket\ benefit\ for\ employees|our\ forro\ ticket\ benefit\ for\ team|your\ forro\ ticket\ benefit\ for\ staff|forro\ ticket\ benefits\ provided|forro\ ticket\ benefit\ provided\ for\ staff|weekly\ forro\ ticket\ benefit\ program|weekly\ forro\ ticket\ benefits\ program|weekly\ forro\ ticket\ benefit\ plan|daily\ forro\ ticket\ benefit\ program|forro\ ticket\ benefit\ for\ part\-timers|forro\ ticket\ benefits\ for\ part\-timers|forro\ ticket\ benefit\ for\ part\-time\ staff|forro\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ forro\ ticket\ benefit|complimentary\ forro\ ticket\ benefits|forro\ ticket\ benefit\ for\ vendors|forro\ ticket\ benefits\ for\ vendors|forro\ ticket\ benefit\ onsite|forro\ ticket\ benefits\ onsite|forro\ ticket\ benefit\ on\-site|forro\ ticket\ benefit\ for\ seasonal\ staff|forro\ ticket\ benefits\ for\ seasonal\ staff|forro\ ticket\ benefit\ for\ temporary\ staff|forro\ ticket\ benefits\ for\ temporary\ staff|forro\ ticket\ benefit\ for\ contract\ staff|forro\ ticket\ benefits\ for\ contract\ staff|forro\ ticket\ benefits\ for\ on\-site\ staff|forro\ ticket\ benefits\ for\ on\-site\ employees|forro\ ticket\ benefits\ for\ hybrid\ staff|forro\ ticket\ benefits\ for\ hybrid\ employees|forro\ ticket\ benefit\ for\ hybrid\ team|forro\ ticket\ benefits\ for\ hybrid\ team|forro\ ticket\ benefits\ for\ remote\ workers|forro\ ticket\ benefit\ for\ on\-site\ team|forro\ ticket\ benefits\ for\ on\-site\ team|forro\ ticket\ benefit\ for\ on\-site\ workers|forro\ ticket\ benefits\ for\ on\-site\ workers|forro\ ticket\ benefit\ included\ for\ everyone|forro\ ticket\ benefits\ included\ for\ everyone|forro\ ticket\ benefit\ \(free\)|forro\ ticket\ benefits\ \(free\)|forro\ ticket\ benefit\ for\ seasonal\ employees|forro\ ticket\ benefit\ for\ temporary\ employees|seasonal\ forro\ ticket\ benefit|temporary\ forro\ ticket\ benefit|forro\ ticket\ benefit\ for\ seasonal\ workers|forro\ ticket\ benefits\ for\ seasonal\ workers|forro\ ticket\ benefit\ for\ contract\ workers|forro\ ticket\ benefits\ for\ contract\ workers|forro\ ticket\ benefit\ for\ hybrid\ workers|forro\ ticket\ benefits\ for\ hybrid\ workers|forro\ ticket\ benefit\ options|forro\ ticket\ benefits\ options|forro\ ticket\ benefit\ option|forro\ ticket\ benefit\ for\ volunteers|forro\ ticket\ benefits\ for\ volunteers|forro\ ticket\ benefits\?|forro\ ticket\ benefits:|forro\ ticket\ benefits\.|forro\ ticket\ benefits!|forro\ ticket\ benefits\)|forro\ ticket\ benefit\ included\ for\ all|employees\ forro\ ticket\ benefit|employees\ forro\ ticket\ benefits|a\ forro\ ticket\ benefit\ for\ employees|a\ forro\ ticket\ benefit\ for\ staff|the\ forro\ ticket\ benefit\ for\ employees|the\ forro\ ticket\ benefit\ for\ staff|forro\ ticket\ benefit\ for\ the\ whole\ team|forro\ ticket\ benefits\ for\ the\ whole\ team|forro\ ticket\ benefit\ for\ everybody|forro\ ticket\ benefits\ for\ everybody|paid\ forro\ ticket\ benefit|paid\ forro\ ticket\ benefits|forro\ ticket\ benefit\ reimbursement|forro\ ticket\ benefits\ reimbursement|forro\ ticket\ benefit\ for\ new\ staff|forro\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ forro\ ticket\ benefit|includes\ generous\ forro\ ticket\ benefit|forro\ ticket\ benefit\ for\ new\ employees|forro\ ticket\ benefits\ for\ new\ employees|forro\ ticket\ benefit\ for\ all|forro\ ticket\ benefits\ for\ all|forro\ ticket\ benefit\ for\ the\ staff|forro\ ticket\ benefits\ for\ the\ staff|forro\ ticket\ benefit\ for\ the\ employees|forro\ ticket\ benefits\ for\ the\ employees|forro\ ticket\ benefit\ for\ people|forro\ ticket\ benefits\ for\ people|forro\ ticket\ benefit\ for\ the\ office|forro\ ticket\ benefits\ for\ the\ office|offers\ forro\ ticket\ benefit|offers\ forro\ ticket\ benefits|forro\ ticket\ benefit\ at\ no\ cost|forro\ ticket\ benefits\ at\ no\ cost|forro\ ticket\ benefit\ annually|forro\ ticket\ benefits\ annually|forro\ ticket\ benefit\ yearly|forro\ ticket\ benefits\ yearly|forro\ ticket\ benefit\ for\ staff\ members|forro\ ticket\ benefits\ for\ staff\ members|forro\ ticket\ benefit\ of\ \$75|forro\ ticket\ benefit\ of\ \$150|forro\ ticket\ benefit\ of\ \$1000|yearly\ forro\ ticket\ benefit|yearly\ forro\ ticket\ benefits|we\ offer\ a\ forro\ ticket\ benefit|we\ offer\ forro\ ticket\ benefit|forro\ ticket\ benefit\ applies|forro\ ticket\ benefits\ apply|forro\ ticket\ benefit\ eligibility|forro\ ticket\ benefits\ eligibility|forro\ ticket\ benefit\ for\ freelancers|forro\ ticket\ benefits\ for\ freelancers|forro\ ticket\ benefit\ for\ gig\ workers|forro\ ticket\ benefit\ for\ shift\ workers|forro\ ticket\ benefit\ for\ night\ staff|forro\ ticket\ benefit\ for\ weekend\ staff|forro\ ticket\ benefit\ for\ hourly\ staff|forro\ ticket\ benefit\ for\ managers|forro\ ticket\ benefit\ for\ directors|forro\ ticket\ benefit\ for\ drivers|forro\ ticket\ benefit\ for\ nurses|forro\ ticket\ benefit\ for\ trainees|forro\ ticket\ benefit\ for\ part\-time\ workers|forro\ ticket\ benefits\ for\ part\-time\ workers|forro\ ticket\ benefit\ for\ full\-time\ workers|forro\ ticket\ benefits\ for\ full\-time\ workers|forro\ ticket\ benefit\ for\ our\ contractors|forro\ ticket\ benefits\ for\ our\ contractors|forro\ ticket\ benefit\ of\ \$250|forro\ ticket\ benefit\ of\ \$300|forro\ ticket\ benefit\ worth\ \$100|forro\ ticket\ benefit\ worth\ \$500|forro\ ticket\ benefit\ up\ to\ \$100|forro\ ticket\ benefits\ up\ to\ \$100|forro\ ticket\ benefit\ \(monthly\)|forro\ ticket\ benefits\ \(monthly\)|forro\ ticket\ benefit\ \(remote\)|forro\ ticket\ benefit\ \(for\ employees\)|forro\ ticket\ benefit\ subsidy|forro\ ticket\ benefit\ discount|forro\ ticket\ benefit\ voucher|subsidized\ forro\ ticket\ benefit|subsidized\ forro\ ticket\ benefits|company\ forro\ ticket\ benefit|company\ forro\ ticket\ benefits|forro\ ticket\ benefit\ –\ program|forro\ ticket\ benefit\ –\ included|forro\ ticket\ benefit!!|forro\ ticket\ benefits!!|forro\ ticket\ benefit!\?|forro\ ticket\ benefit\ for\ students|forro\ ticket\ benefits\ for\ students|forro\ ticket\ benefit\ for\ learners|forro\ ticket\ benefits\ for\ learners|forro\ ticket\ benefit\ for\ pupils|forro\ ticket\ benefit\ for\ teachers|forro\ ticket\ benefit\ for\ parents|forro\ ticket\ benefit\ for\ graduates|forro\ ticket\ benefit\ for\ alumni|forro\ ticket\ benefit\ for\ a\ student|student\ forro\ ticket\ benefit|student\ forro\ ticket\ benefits|forro\ ticket\ benefit\ credit|forro\ ticket\ benefits\ credit|forro\ ticket\ benefit\ credits|forro\ ticket\ benefit\ worth\ \$250|forro\ ticket\ benefits\ worth\ \$250|forro\ ticket\ benefit\ worth\ \$50|forro\ ticket\ benefit\ worth\ \$200|forro\ ticket\ benefit\ worth\ \$75|forro\ ticket\ benefit\ worth\ \$150|forro\ ticket\ benefit\ of\ \$500|forro\ ticket\ benefits\ of\ \$500|forro\ ticket\ benefit\ up\ to\ \$250|forro\ ticket\ benefits\ up\ to\ \$250|forro\ ticket\ benefit\ allowance|forro\ ticket\ benefits\ allowance|forro\ ticket\ benefit\ cashback|forro\ ticket\ benefit\ rebate|forro\ ticket\ benefit\ refund|forro\ ticket\ benefit\-programs|forro\ ticket\ benefits\-programs|forro\ ticket\ benefit\-plans|forro\ ticket\ benefit\-packages|forro\ ticket\ benefit–program|forro\ ticket\ benefit–programs|forro\ ticket\ benefit–plan|forro\ ticket\ benefit–plans|forro\ ticket\ benefit–package|forro\ ticket\ benefit–packages|forro\ ticket\ benefits–program|forro\ ticket\ benefits–programs|forro\ ticket\ benefit—program|forro\ ticket\ benefit—programs|forro\ ticket\ benefit—plan|forro\ ticket\ benefit—package|forro\ ticket\ benefit\ \(staff\)|forro\ ticket\ benefits\ \(staff\)|forro\ ticket\ benefit\ \(employees\)|forro\ ticket\ benefit\ \(team\)|forro\ ticket\ benefit\ \(all\ staff\)|forro\ ticket\ benefit\ \(everyone\)|forro\ ticket\ benefit\ \(for\ staff\)|no\ forro\ ticket\ benefit|no\ forro\ ticket\ benefits|forro\ ticket\ benefit\ policy|forro\ ticket\ benefits\ policy|forro\ ticket\ benefit\ policies|forro\ ticket\ benefits–plan|forro\ ticket\ benefits–plans|forro\ ticket\ benefits–package|forro\ ticket\ benefits–packages|forro\ ticket\ benefits—program|forro\ ticket\ benefits—programs|forro\ ticket\ benefits—plan|forro\ ticket\ benefits—plans|forro\ ticket\ benefits—package|forro\ ticket\ benefits—packages|forro\ ticket\ benefit—plans|forro\ ticket\ benefit—packages|forro\ ticket\ benefit\-perk|forro\ ticket\ benefit\-perks|forro\ ticket\ benefits\-perk|forro\ ticket\ benefit\-scheme|forro\ ticket\ benefit\-schemes|forro\ ticket\ benefit\-option|forro\ ticket\ benefit\-options|forro\ ticket\ benefit\-policy|forro\ ticket\ benefit\-policies|forro\ ticket\ benefit\-entitlement|forro\ ticket\ benefit\-reimbursement|forro\ ticket\ benefit\-stipend|forro\ ticket\ benefit\-allowance|a\ forro\ ticket\ benefit\ plan|a\ forro\ ticket\ benefit\ plans|a\ forro\ ticket\ benefit\ package|a\ forro\ ticket\ benefit\ packages|a\ forro\ ticket\ benefits\ plan|a\ forro\ ticket\ benefits\ package|a\ forro\ ticket\ benefit\ perk|a\ forro\ ticket\ benefit\ scheme|a\ forro\ ticket\ benefit\ policy|the\ forro\ ticket\ benefit\ plan|the\ forro\ ticket\ benefit\ package|the\ forro\ ticket\ benefits\ plan|the\ forro\ ticket\ benefits\ package|the\ forro\ ticket\ benefit\ perk|the\ forro\ ticket\ benefit\ scheme|forro\ ticket\ benefit\ today|forro\ ticket\ benefits\ today|forro\ ticket\ benefit\ now|forro\ ticket\ benefits\ now|forro\ ticket\ benefit\ plan\ today|forro\ ticket\ benefit\ program\ today|forro\ ticket\ benefit\ of\ \$400|forro\ ticket\ benefits\ of\ \$400|forro\ ticket\ benefit\ worth\ \$400|forro\ ticket\ benefits\ worth\ \$400|forro\ ticket\ benefit\ up\ to\ \$400|forro\ ticket\ benefits\ up\ to\ \$400|forro\ ticket\ benefit\ of\ \$600|forro\ ticket\ benefits\ of\ \$600|forro\ ticket\ benefit\ worth\ \$600|forro\ ticket\ benefits\ worth\ \$600|forro\ ticket\ benefit\ up\ to\ \$600|forro\ ticket\ benefits\ up\ to\ \$600|forro\ ticket\ benefit\ of\ \$800|forro\ ticket\ benefits\ of\ \$800|forro\ ticket\ benefit\ worth\ \$800|forro\ ticket\ benefits\ worth\ \$800|forro\ ticket\ benefit\ up\ to\ \$800|forro\ ticket\ benefits\ up\ to\ \$800|forro\ ticket\ benefit\ for\ dads|forro\ ticket\ benefits\ for\ dads|forro\ ticket\ benefit\ for\ fathers|forro\ ticket\ benefits\ for\ fathers|forro\ ticket\ benefits\ for\ parents|forro\ ticket\ benefit\ for\ crew|forro\ ticket\ benefits\ for\ crew|forro\ ticket\ benefit\ for\ aides|forro\ ticket\ benefits\ for\ aides|forro\ ticket\ benefit\ for\ temps|forro\ ticket\ benefits\ for\ temps|forro\ ticket\ benefit\ for\ helpers|forro\ ticket\ benefits\ for\ helpers|forro\ ticket\ benefit\ for\ apprentices|forro\ ticket\ benefits\ for\ apprentices|forro\ ticket\ benefit\ for\ applicants|forro\ ticket\ benefits\ for\ applicants|forro\ ticket\ benefit\ for\ candidates|forro\ ticket\ benefits\ for\ candidates|forro\ ticket\ benefit\ for\ executives|forro\ ticket\ benefits\ for\ executives|forro\ ticket\ benefit\ bonus|forro\ ticket\ benefits\ bonus|forro\ ticket\ benefit\ grant|forro\ ticket\ benefits\ grant|forro\ ticket\ benefit\ points|forro\ ticket\ benefits\ points|forro\ ticket\ benefit\ reward|forro\ ticket\ benefits\ reward|forro\ ticket\ benefit\ coverage|forro\ ticket\ benefits\ coverage|forro\ ticket\ benefit\ fund|forro\ ticket\ benefits\ fund|forro\ ticket\ benefit\ support|forro\ ticket\ benefits\ support|additional\ forro\ ticket\ benefit|additional\ forro\ ticket\ benefits|extra\ forro\ ticket\ benefit|extra\ forro\ ticket\ benefits|forro\ ticket\ benefit\ \$400|forro\ ticket\ benefits\ \$400|forro\ ticket\ benefit\ \$600|forro\ ticket\ benefits\ \$600|forro\ ticket\ benefit\ \$800|forro\ ticket\ benefits\ \$800|forro\ ticket\ benefit\ \$900|forro\ ticket\ benefits\ \$900|forro\ ticket\ benefit\ of\ \$900|forro\ ticket\ benefits\ of\ \$900|forro\ ticket\ benefit\ worth\ \$900|forro\ ticket\ benefits\ worth\ \$900|forro\ ticket\ benefit\ up\ to\ \$900|forro\ ticket\ benefits\ up\ to\ \$900|forro\ ticket\ benefit\ for\ moms|forro\ ticket\ benefits\ for\ moms|forro\ ticket\ benefit\ for\ mothers|forro\ ticket\ benefits\ for\ mothers|forro\ ticket\ benefit\ for\ kids|forro\ ticket\ benefits\ for\ kids|forro\ ticket\ benefit\ for\ children|forro\ ticket\ benefits\ for\ children|forro\ ticket\ benefit\ for\ seniors|forro\ ticket\ benefits\ for\ seniors|forro\ ticket\ benefit\ for\ retirees|forro\ ticket\ benefits\ for\ retirees|forro\ ticket\ benefit\ for\ veterans|forro\ ticket\ benefits\ for\ veterans|forro\ ticket\ benefit\ for\ spouses|forro\ ticket\ benefits\ for\ spouses|forro\ ticket\ benefit\ for\ partners|forro\ ticket\ benefits\ for\ partners|forro\ ticket\ benefit\ for\ families|forro\ ticket\ benefits\ for\ families|forro\ ticket\ benefit\ for\ dependents|forro\ ticket\ benefits\ for\ dependents|forro\ ticket\ benefit\ card|forro\ ticket\ benefits\ card|forro\ ticket\ benefit\ pass|forro\ ticket\ benefits\ pass|forro\ ticket\ benefit\ access|forro\ ticket\ benefits\ access|forro\ ticket\ benefit\ entry|forro\ ticket\ benefits\ entry|forro\ ticket\ benefit\ \$1000|forro\ ticket\ benefits\ \$1000|forro\ ticket\ benefit\ worth\ \$1000|forro\ ticket\ benefits\ worth\ \$1000|forro\ ticket\ benefit\ up\ to\ \$1000|forro\ ticket\ benefits\ up\ to\ \$1000|forro\ ticket\ benefit\ \$125|forro\ ticket\ benefits\ \$125|forro\ ticket\ benefit\ \$175|forro\ ticket\ benefits\ \$175|forro\ ticket\ benefit\ for\ grandparents|forro\ ticket\ benefits\ for\ grandparents|forro\ ticket\ benefit\ for\ toddlers|forro\ ticket\ benefits\ for\ toddlers|forro\ ticket\ benefit\ for\ infants|forro\ ticket\ benefits\ for\ infants|forro\ ticket\ benefit\ for\ babies|forro\ ticket\ benefits\ for\ babies|forro\ ticket\ benefit\ for\ teens|forro\ ticket\ benefits\ for\ teens|forro\ ticket\ benefit\ for\ teenagers|forro\ ticket\ benefits\ for\ teenagers|forro\ ticket\ benefit\ for\ adults|forro\ ticket\ benefits\ for\ adults|forro\ ticket\ benefit\ for\ women|forro\ ticket\ benefits\ for\ women|forro\ ticket\ benefit\ for\ men|forro\ ticket\ benefits\ for\ men|forro\ ticket\ benefit\ for\ girls|forro\ ticket\ benefits\ for\ girls|forro\ ticket\ benefit\ for\ boys|forro\ ticket\ benefits\ for\ boys|forro\ ticket\ benefit\ ticket|forro\ ticket\ benefits\ ticket|forro\ ticket\ benefits\ voucher|forro\ ticket\ benefit\ membership|forro\ ticket\ benefits\ membership|forro\ ticket\ benefit\ subscription|forro\ ticket\ benefits\ subscription|forro\ ticket\ benefit\ \$1500|forro\ ticket\ benefits\ \$1500|forro\ ticket\ benefit\ worth\ \$1500|forro\ ticket\ benefits\ worth\ \$1500|forro\ ticket\ benefit\ up\ to\ \$1500|forro\ ticket\ benefits\ up\ to\ \$1500|forro\ ticket\ benefit\ \$225|forro\ ticket\ benefits\ \$225|forro\ ticket\ benefit\ \$275|forro\ ticket\ benefits\ \$275|forro\ ticket\ benefit\ is\ included|forro\ ticket\ benefits\ are\ included|forro\ ticket\ benefit\ is\ provided|forro\ ticket\ benefits\ are\ provided|forro\ ticket\ benefit\ \-\ included|forro\ ticket\ benefits\ \-\ included|forro\ ticket\ benefit\ \-\ provided|forro\ ticket\ benefits\ \-\ provided|a\ monthly\ forro\ ticket\ benefit|a\ monthly\ forro\ ticket\ benefits|the\ monthly\ forro\ ticket\ benefit|forro\ ticket\ benefit\ per\ month|forro\ ticket\ benefits\ per\ month|forro\ ticket\ benefit\ per\ year|forro\ ticket\ benefits\ per\ year|forro\ ticket\ benefit\ \(worth\ \$100\)|forro\ ticket\ benefits\ \(worth\ \$100\)|forro\ ticket\ benefit\ \&\ more|forro\ ticket\ benefits\ \&\ more|forro\ ticket\ benefit\ from\ day\ one|forro\ ticket\ benefits\ from\ day\ one|forro\ ticket\ benefit\ for\ every\ employee|forro\ ticket\ benefits\ for\ every\ employee|forro\ ticket\ benefit\ for\ each\ employee|forro\ ticket\ benefits\ for\ each\ employee|forro\ ticket\ benefit\ for\ every\ worker|forro\ ticket\ benefits\ for\ every\ worker|forro\ ticket\ benefit\ for\ each\ worker|forro\ ticket\ benefits\ for\ each\ worker|forro\ ticket\ benefit\ for\ employee|forro\ ticket\ benefits\ for\ employee|forro\ ticket\ benefit\ for\ worker|forro\ ticket\ benefits\ for\ worker|forro\ ticket\ benefit\ for\ all\ the\ staff|forro\ ticket\ benefits\ for\ all\ the\ staff|forro\ ticket\ benefit\ for\ all\ the\ employees|forro\ ticket\ benefits\ for\ all\ the\ employees|forro\ ticket\ benefit\ perks|forro\ ticket\ benefits\ perks|forro\ ticket\ benefit\ weekly|forro\ ticket\ benefits\ weekly|forro\ ticket\ benefit\ \$700|forro\ ticket\ benefits\ \$700|forro\ ticket\ benefit\ \$500|forro\ ticket\ benefits\ \$500|forro\ ticket\ benefit\ worth\ \$950|forro\ ticket\ benefits\ worth\ \$950|forro\ ticket\ benefit\ worth\ \$700|forro\ ticket\ benefits\ worth\ \$700|forro\ ticket\ benefit\ up\ to\ \$700|forro\ ticket\ benefits\ up\ to\ \$700|forro\ ticket\ benefit\ for\ sons|forro\ ticket\ benefits\ for\ sons|forro\ ticket\ benefit\ for\ daughters|forro\ ticket\ benefits\ for\ daughters|forro\ ticket\ benefit\ for\ siblings|forro\ ticket\ benefits\ for\ siblings|forro\ ticket\ benefit\ for\ brothers|forro\ ticket\ benefits\ for\ brothers|forro\ ticket\ benefit\ for\ sisters|forro\ ticket\ benefits\ for\ sisters|forro\ ticket\ benefit\ for\ husbands|forro\ ticket\ benefits\ for\ husbands|forro\ ticket\ benefit\ for\ wives|forro\ ticket\ benefits\ for\ wives|forro\ ticket\ benefit\ for\ grandchildren|forro\ ticket\ benefits\ for\ grandchildren|forro\ ticket\ benefit\ for\ nieces|forro\ ticket\ benefits\ for\ nieces|forro\ ticket\ benefit\ for\ nephews|forro\ ticket\ benefits\ for\ nephews|forro\ ticket\ benefit\ for\ uncles|forro\ ticket\ benefits\ for\ uncles|forro\ ticket\ benefit\ for\ aunts|forro\ ticket\ benefits\ for\ aunts|forro\ ticket\ benefit\ for\ cousins|forro\ ticket\ benefits\ for\ cousins|forro\ ticket\ benefit\ wallet|forro\ ticket\ benefits\ wallet|forro\ ticket\ benefit\ gift|forro\ ticket\ benefits\ gift|forro\ ticket\ benefit\ coupon|forro\ ticket\ benefits\ coupon|forro\ ticket\ benefit\ deal|forro\ ticket\ benefits\ deal|forro\ ticket\ benefit\ credit\ card|forro\ ticket\ benefits\ credit\ card|forro\ ticket\ benefit\ gift\ card|forro\ ticket\ benefits\ gift\ card|forro\ ticket\ benefit\ \$2000|forro\ ticket\ benefits\ \$2000|forro\ ticket\ benefit\ worth\ \$2000|forro\ ticket\ benefits\ worth\ \$2000|forro\ ticket\ benefit\ up\ to\ \$2000|forro\ ticket\ benefits\ up\ to\ \$2000|forro\ ticket\ benefit\ \$325|forro\ ticket\ benefits\ \$325|forro\ ticket\ benefit\ \$375|forro\ ticket\ benefits\ \$375|forro\ ticket\ benefit…|forro\ ticket\ benefits…|forro\ ticket\ benefit\ …|forro\ ticket\ benefits\ …|forro\ ticket\ benefit\-|forro\ ticket\ benefits\-|forro\ ticket\ benefit\ \-|forro\ ticket\ benefits\ \-|forro\ ticket\ benefit–|forro\ ticket\ benefits–|forro\ ticket\ benefit—|forro\ ticket\ benefits—|forro\ ticket\ benefit\ wallet\ for\ employees|forro\ ticket\ benefits\ wallet\ for\ employees|forro\ ticket\ benefit\ wallet\ for\ staff|forro\ ticket\ benefits\ wallet\ for\ staff|forro\ ticket\ benefit\ for\ in\-laws|forro\ ticket\ benefits\ for\ in\-laws|forro\ ticket\ benefit\ for\ stepchildren|forro\ ticket\ benefits\ for\ stepchildren|forro\ ticket\ benefit\ for\ stepkids|forro\ ticket\ benefits\ for\ stepkids|forro\ ticket\ benefit\ for\ foster\ children|forro\ ticket\ benefits\ for\ foster\ children|forro\ ticket\ benefit\ for\ adopted\ children|forro\ ticket\ benefits\ for\ adopted\ children|forro\ ticket\ benefit\ for\ godchildren|forro\ ticket\ benefits\ for\ godchildren|forro\ ticket\ benefit\ for\ grandsons|forro\ ticket\ benefits\ for\ grandsons|forro\ ticket\ benefit\ for\ granddaughters|forro\ ticket\ benefits\ for\ granddaughters|forro\ ticket\ benefit\ for\ great\-grandchildren|forro\ ticket\ benefits\ for\ great\-grandchildren|forro\ ticket\ benefit\ for\ parents\-in\-law|forro\ ticket\ benefits\ for\ parents\-in\-law|forro\ ticket\ benefit\ for\ mothers\-in\-law|forro\ ticket\ benefits\ for\ mothers\-in\-law|forro\ ticket\ benefit\ for\ fathers\-in\-law|forro\ ticket\ benefits\ for\ fathers\-in\-law|forro\ ticket\ benefit\ for\ sisters\-in\-law|forro\ ticket\ benefits\ for\ sisters\-in\-law|forro\ ticket\ benefit\ for\ brothers\-in\-law|forro\ ticket\ benefits\ for\ brothers\-in\-law|forro\ ticket\ benefit\ check|forro\ ticket\ benefits\ check|forro\ ticket\ benefit\ payout|forro\ ticket\ benefits\ payout|forro\ ticket\ benefit\ app|forro\ ticket\ benefits\ app|forro\ ticket\ benefit\ portal|forro\ ticket\ benefits\ portal|forro\ ticket\ benefit\ account|forro\ ticket\ benefits\ account|forro\ ticket\ benefit\ balance|forro\ ticket\ benefits\ balance|forro\ ticket\ benefit\ \$2500|forro\ ticket\ benefits\ \$2500|forro\ ticket\ benefit\ worth\ \$2500|forro\ ticket\ benefits\ worth\ \$2500|forro\ ticket\ benefit\ up\ to\ \$2500|forro\ ticket\ benefits\ up\ to\ \$2500|forro\ ticket\ benefit\ \$100|forro\ ticket\ benefits\ \$100|forro\ ticket\ benefit\ \$425|forro\ ticket\ benefits\ \$425|forro\ ticket\ benefit\ \$475|forro\ ticket\ benefits\ \$475|forro\ ticket\ benefit\ each\ month|forro\ ticket\ benefits\ each\ month|forro\ ticket\ benefit\ every\ month|forro\ ticket\ benefits\ every\ month|forro\ ticket\ benefit\ each\ year|forro\ ticket\ benefits\ each\ year|forro\ ticket\ benefit\ every\ year|forro\ ticket\ benefits\ every\ year|forro\ ticket\ benefit\ each\ week|forro\ ticket\ benefits\ each\ week|forro\ ticket\ benefit\ every\ week|forro\ ticket\ benefits\ every\ week|forro\ ticket\ benefit\ each\ day|forro\ ticket\ benefits\ each\ day|forro\ ticket\ benefit\ every\ day|forro\ ticket\ benefits\ every\ day|forro\ ticket\ benefit\ per\ week|forro\ ticket\ benefits\ per\ week|forro\ ticket\ benefit\ per\ day|forro\ ticket\ benefits\ per\ day|forro\ ticket\ benefit;|forro\ ticket\ benefits;|forro\ ticket\ benefit,|forro\ ticket\ benefits,|forro\ ticket\ benefit\ check\ for\ employees|forro\ ticket\ benefits\ check\ for\ employees|forro\ ticket\ benefit\ account\ for\ staff|forro\ ticket\ benefits\ account\ for\ staff|free\ forro\ ticket\ benefits\ for\ all\ staff|free\ forro\ ticket\ benefit\ for\ all\ employees|free\ forro\ ticket\ benefits\ for\ all\ employees|free\ forro\ ticket\ benefits\ for\ team|free\ forro\ ticket\ benefit\ for\ volunteers|free\ forro\ ticket\ benefits\ for\ volunteers|free\ forro\ ticket\ benefit\ for\ workers|free\ forro\ ticket\ benefits\ for\ workers|free\ forro\ ticket\ benefit\ for\ everyone|free\ forro\ ticket\ benefits\ for\ everyone|free\ forro\ ticket\ benefit\ for\ team\ members|free\ forro\ ticket\ benefits\ for\ team\ members|free\ forro\ ticket\ benefit\ for\ colleagues|free\ forro\ ticket\ benefits\ for\ colleagues|includes\ forro\ ticket\ benefit\ for\ staff|includes\ forro\ ticket\ benefits\ for\ staff|includes\ forro\ ticket\ benefit\ for\ employees|includes\ forro\ ticket\ benefits\ for\ employees|includes\ forro\ ticket\ benefit\ for\ all\ staff|includes\ forro\ ticket\ benefits\ for\ all\ staff|includes\ forro\ ticket\ benefit\ for\ all\ employees|includes\ forro\ ticket\ benefits\ for\ all\ employees|includes\ forro\ ticket\ benefit\ for\ team|includes\ forro\ ticket\ benefits\ for\ team|includes\ forro\ ticket\ benefit\ for\ volunteers|includes\ forro\ ticket\ benefits\ for\ volunteers|includes\ forro\ ticket\ benefit\ for\ workers|includes\ forro\ ticket\ benefits\ for\ workers|includes\ forro\ ticket\ benefit\ for\ everyone|includes\ forro\ ticket\ benefits\ for\ everyone|includes\ forro\ ticket\ benefit\ for\ team\ members|includes\ forro\ ticket\ benefits\ for\ team\ members|includes\ forro\ ticket\ benefit\ for\ colleagues|includes\ forro\ ticket\ benefits\ for\ colleagues|with\ forro\ ticket\ benefit\ for\ staff|with\ forro\ ticket\ benefits\ for\ staff|with\ forro\ ticket\ benefit\ for\ employees|with\ forro\ ticket\ benefits\ for\ employees|with\ forro\ ticket\ benefit\ for\ all\ staff|with\ forro\ ticket\ benefits\ for\ all\ staff|with\ forro\ ticket\ benefit\ for\ all\ employees|with\ forro\ ticket\ benefits\ for\ all\ employees|with\ forro\ ticket\ benefit\ for\ team|with\ forro\ ticket\ benefits\ for\ team|with\ forro\ ticket\ benefit\ for\ volunteers|with\ forro\ ticket\ benefits\ for\ volunteers|with\ forro\ ticket\ benefit\ for\ workers|with\ forro\ ticket\ benefits\ for\ workers|with\ forro\ ticket\ benefit\ for\ everyone|with\ forro\ ticket\ benefits\ for\ everyone|with\ forro\ ticket\ benefit\ for\ team\ members|with\ forro\ ticket\ benefits\ for\ team\ members|with\ forro\ ticket\ benefit\ for\ colleagues|with\ forro\ ticket\ benefits\ for\ colleagues|our\ forro\ ticket\ benefits\ for\ employees|our\ forro\ ticket\ benefit\ for\ all\ staff|our\ forro\ ticket\ benefits\ for\ all\ staff|our\ forro\ ticket\ benefit\ for\ all\ employees|our\ forro\ ticket\ benefits\ for\ all\ employees|our\ forro\ ticket\ benefits\ for\ team|our\ forro\ ticket\ benefit\ for\ volunteers|our\ forro\ ticket\ benefits\ for\ volunteers|our\ forro\ ticket\ benefit\ for\ workers|our\ forro\ ticket\ benefits\ for\ workers|our\ forro\ ticket\ benefit\ for\ everyone|our\ forro\ ticket\ benefits\ for\ everyone|our\ forro\ ticket\ benefit\ for\ team\ members|our\ forro\ ticket\ benefits\ for\ team\ members|our\ forro\ ticket\ benefit\ for\ colleagues|our\ forro\ ticket\ benefits\ for\ colleagues|your\ forro\ ticket\ benefits\ for\ staff|your\ forro\ ticket\ benefit\ for\ employees|your\ forro\ ticket\ benefits\ for\ employees|your\ forro\ ticket\ benefit\ for\ all\ staff|your\ forro\ ticket\ benefits\ for\ all\ staff|your\ forro\ ticket\ benefit\ for\ all\ employees|your\ forro\ ticket\ benefits\ for\ all\ employees|your\ forro\ ticket\ benefit\ for\ team|your\ forro\ ticket\ benefits\ for\ team|your\ forro\ ticket\ benefit\ for\ volunteers|your\ forro\ ticket\ benefits\ for\ volunteers|your\ forro\ ticket\ benefit\ for\ workers|your\ forro\ ticket\ benefits\ for\ workers|your\ forro\ ticket\ benefit\ for\ everyone|your\ forro\ ticket\ benefits\ for\ everyone|your\ forro\ ticket\ benefit\ for\ team\ members|your\ forro\ ticket\ benefits\ for\ team\ members|your\ forro\ ticket\ benefit\ for\ colleagues|your\ forro\ ticket\ benefits\ for\ colleagues|forro\ ticket\ benefit\ for\ widows|forro\ ticket\ benefits\ for\ widows|forro\ ticket\ benefit\ for\ widowers|forro\ ticket\ benefits\ for\ widowers|forro\ ticket\ benefit\ for\ orphans|forro\ ticket\ benefits\ for\ orphans|forro\ ticket\ benefit\ for\ foster\ parents|forro\ ticket\ benefits\ for\ foster\ parents|forro\ ticket\ benefit\ for\ single\ parents|forro\ ticket\ benefits\ for\ single\ parents|forro\ ticket\ benefit\ for\ new\ parents|forro\ ticket\ benefits\ for\ new\ parents|forro\ ticket\ benefit\ for\ expecting\ mothers|forro\ ticket\ benefits\ for\ expecting\ mothers|forro\ ticket\ benefit\ for\ pregnant\ women|forro\ ticket\ benefits\ for\ pregnant\ women|forro\ ticket\ benefit\ helpline|forro\ ticket\ benefits\ helpline|forro\ ticket\ benefit\ hotline|forro\ ticket\ benefits\ hotline|forro\ ticket\ benefit\ center|forro\ ticket\ benefits\ center|forro\ ticket\ benefit\ centre|forro\ ticket\ benefits\ centre|forro\ ticket\ benefit\ office|forro\ ticket\ benefits\ office|forro\ ticket\ benefit\ desk|forro\ ticket\ benefits\ desk|forro\ ticket\ benefit\ line|forro\ ticket\ benefits\ line|forro\ ticket\ benefit\ \$3000|forro\ ticket\ benefits\ \$3000|forro\ ticket\ benefit\ worth\ \$3000|forro\ ticket\ benefits\ worth\ \$3000|forro\ ticket\ benefit\ up\ to\ \$3000|forro\ ticket\ benefits\ up\ to\ \$3000|forro\ ticket\ benefit\ \$525|forro\ ticket\ benefits\ \$525|forro\ ticket\ benefit\ \$575|forro\ ticket\ benefits\ \$575|forro\ ticket\ benefit\ twice\ a\ month|forro\ ticket\ benefits\ twice\ a\ month|forro\ ticket\ benefit\ twice\ a\ year|forro\ ticket\ benefits\ twice\ a\ year|forro\ ticket\ benefit\ once\ a\ month|forro\ ticket\ benefits\ once\ a\ month|forro\ ticket\ benefit\ once\ a\ year|forro\ ticket\ benefits\ once\ a\ year|forro\ ticket\ benefit\.\.|forro\ ticket\ benefits\.\.|free\ forro\-ticket\ benefit|free\ forro\-ticket\ benefits|includes\ forro\-ticket\ benefit|includes\ forro\-ticket\ benefits|with\ forro\-ticket\ benefit|with\ forro\-ticket\ benefits|our\ forro\-ticket\ benefit|our\ forro\-ticket\ benefits|your\ forro\-ticket\ benefit|your\ forro\-ticket\ benefits|a\ forro\-ticket\ benefits|the\ forro\-ticket\ benefit|monthly\ forro\-ticket\ benefit|monthly\ forro\-ticket\ benefits|annual\ forro\-ticket\ benefit|annual\ forro\-ticket\ benefits|generous\ forro\-ticket\ benefit|generous\ forro\-ticket\ benefits|paid\ forro\-ticket\ benefit|paid\ forro\-ticket\ benefits|forro\-ticket\ benefits\ for\ employees|forro\-ticket\ benefits\ for\ all\ staff|forro\-ticket\ benefits\ for\ all\ employees|forro\-ticket\ benefits\ for\ team|forro\-ticket\ benefit\ for\ volunteers|forro\-ticket\ benefits\ for\ volunteers|forro\-ticket\ benefit\ for\ workers|forro\-ticket\ benefits\ for\ workers|forro\-ticket\ benefit\ for\ everyone|forro\-ticket\ benefits\ for\ everyone|forro\-ticket\ benefit\ for\ team\ members|forro\-ticket\ benefits\ for\ team\ members|forro\-ticket\ benefit\ for\ colleagues|forro\-ticket\ benefits\ for\ colleagues|forro\-ticket\ benefit\ for\ contractors|forro\-ticket\ benefits\ for\ contractors|forro\-ticket\ benefit\ for\ interns|forro\-ticket\ benefits\ for\ interns|forro\-ticket\ benefit\ package|forro\-ticket\ benefits\ package|forro\-ticket\ benefit\ scheme|forro\-ticket\ benefits\ scheme|forro\-ticket\ benefit\ policy|forro\-ticket\ benefits\ policy|forro\-ticket\ benefit\ perk|forro\-ticket\ benefits\ perk|forro\-ticket\ benefit\ options|forro\-ticket\ benefits\ options|forro\ ticket\ benefit\ \$3500|forro\ ticket\ benefits\ \$3500|forro\ ticket\ benefit\ worth\ \$3500|forro\ ticket\ benefits\ worth\ \$3500|forro\ ticket\ benefit\ up\ to\ \$3500|forro\ ticket\ benefits\ up\ to\ \$3500|forro\ ticket\ benefit\ \$625|forro\ ticket\ benefits\ \$625|forro\ ticket\ benefit\ \$675|forro\ ticket\ benefits\ \$675|forro\ ticket\ benefit\ for\ stepparents|forro\ ticket\ benefits\ for\ stepparents|forro\ ticket\ benefit\ for\ stepmothers|forro\ ticket\ benefits\ for\ stepmothers|forro\ ticket\ benefit\ for\ stepfathers|forro\ ticket\ benefits\ for\ stepfathers|forro\ ticket\ benefit\ for\ godparents|forro\ ticket\ benefits\ for\ godparents|forro\ ticket\ benefit\ for\ godmothers|forro\ ticket\ benefits\ for\ godmothers|forro\ ticket\ benefit\ for\ godfathers|forro\ ticket\ benefits\ for\ godfathers|forro\ ticket\ benefit\ for\ boyfriends|forro\ ticket\ benefits\ for\ boyfriends|forro\ ticket\ benefit\ for\ girlfriends|forro\ ticket\ benefits\ for\ girlfriends|forro\ ticket\ benefit\ marketplace|forro\ ticket\ benefits\ marketplace|forro\ ticket\ benefit\ store|forro\ ticket\ benefits\ store|forro\ ticket\ benefit\ shop|forro\ ticket\ benefits\ shop|forro\ ticket\ benefit\ catalog|forro\ ticket\ benefits\ catalog|forro\ ticket\ benefit\ catalogue|forro\ ticket\ benefits\ catalogue|forro\ ticket\ benefit\ directory|forro\ ticket\ benefits\ directory|forro\ ticket\ benefit\ guide|forro\ ticket\ benefits\ guide|forro\ ticket\ benefit\ handbook|forro\ ticket\ benefits\ handbook|forro\ ticket\ benefit\ every\ other\ month|forro\ ticket\ benefits\ every\ other\ month|forro\ ticket\ benefit\ every\ other\ year|forro\ ticket\ benefits\ every\ other\ year|forro\ ticket\ benefit\ every\ other\ week|forro\ ticket\ benefits\ every\ other\ week|forro\ ticket\ benefit\ twice\ weekly|forro\ ticket\ benefits\ twice\ weekly|forro\ ticket\ benefit\ twice\ monthly|forro\ ticket\ benefits\ twice\ monthly|forro\ ticket\ benefit\ twice\ yearly|forro\ ticket\ benefits\ twice\ yearly|forro\ ticket\ benefit\ once\ weekly|forro\ ticket\ benefits\ once\ weekly|forro\ ticket\ benefits\.\.\.|"forro\ ticket\ benefit"|"forro\ ticket\ benefits"|'forro\ ticket\ benefit'|'forro\ ticket\ benefits'|“forro\ ticket\ benefit”|“forro\ ticket\ benefits”|‘forro\ ticket\ benefit’|‘forro\ ticket\ benefits’|\[forro\ ticket\ benefit\]|\[forro\ ticket\ benefits\]|\{forro\ ticket\ benefit\}|\{forro\ ticket\ benefits\}|«forro\ ticket\ benefit»|«forro\ ticket\ benefits»|\(forro\ ticket\ benefit|\(forro\ ticket\ benefits|\[forro\ ticket\ benefit|\[forro\ ticket\ benefits|forro​\ ticket\ benefit|forro​\ ticket\ benefits|forro\ ticket\ bene​fit|forro\ ticket\ bene​fits|forro‌\ ticket\ benefit|forro‌\ ticket\ benefits|forro\ ticket\ bene‌fit|forro\ ticket\ bene‌fits|forro‍\ ticket\ benefit|forro‍\ ticket\ benefits|forro\ ticket\ bene‍fit|forro\ ticket\ bene‍fits|forro­\ ticket\ benefit|forro­\ ticket\ benefits|forro\ ticket\ bene­fit|forro\ ticket\ bene­fits|forro⁠\ ticket\ benefit|forro⁠\ ticket\ benefits|forro\ ticket\ bene⁠fit|forro\ ticket\ bene⁠fits|forro﻿\ ticket\ benefit|forro﻿\ ticket\ benefits|forro\ ticket\ bene﻿fit|forro\ ticket\ bene﻿fits|forro\ ticket\ benefit\ \&\ perks|forro\ ticket\ benefits\ \&\ perks|forro\ ticket\ benefit\ \+\ perks|forro\ ticket\ benefits\ \+\ perks|forro\ ticket\ benefit\ \&\ benefits|forro\ ticket\ benefits\ \&\ benefits|forro\ ticket\ benefit\ \+\ benefits|forro\ ticket\ benefits\ \+\ benefits|forro\ ticket\ benefit\ \&\ extras|forro\ ticket\ benefits\ \&\ extras|forro\ ticket\ benefit\ \+\ extras|forro\ ticket\ benefits\ \+\ extras|plus\ forro\ ticket\ benefit|plus\ forro\ ticket\ benefits|plus\ forro\ ticket\ benefit\ program|plus\ forro\ ticket\ benefits\ program|also\ forro\ ticket\ benefit|also\ forro\ ticket\ benefits|also\ forro\ ticket\ benefit\ program|also\ forro\ ticket\ benefits\ program|our\ forro\ ticket\ benefit\ scheme|our\ forro\ ticket\ benefits\ scheme|our\ forro\ ticket\ benefit\ perk|our\ forro\ ticket\ benefits\ perk|your\ forro\ ticket\ benefits\ program|your\ forro\ ticket\ benefits\ plan|your\ forro\ ticket\ benefit\ package|your\ forro\ ticket\ benefits\ package|your\ forro\ ticket\ benefit\ scheme|your\ forro\ ticket\ benefits\ scheme|your\ forro\ ticket\ benefit\ perk|your\ forro\ ticket\ benefits\ perk|the\ forro\ ticket\ benefits\ program|the\ forro\ ticket\ benefits\ scheme|the\ forro\ ticket\ benefits\ perk|a\ forro\ ticket\ benefits\ scheme|a\ forro\ ticket\ benefits\ perk|free\ forro\ ticket\ benefit\ package|free\ forro\ ticket\ benefits\ package|free\ forro\ ticket\ benefit\ scheme|free\ forro\ ticket\ benefits\ scheme|free\ forro\ ticket\ benefit\ perk|free\ forro\ ticket\ benefits\ perk|staff\ forro\ ticket\ benefits\ program|staff\ forro\ ticket\ benefit\ plan|staff\ forro\ ticket\ benefits\ plan|staff\ forro\ ticket\ benefit\ package|staff\ forro\ ticket\ benefits\ package|staff\ forro\ ticket\ benefit\ scheme|staff\ forro\ ticket\ benefits\ scheme|staff\ forro\ ticket\ benefit\ perk|staff\ forro\ ticket\ benefits\ perk|employee\ forro\ ticket\ benefits\ plan|employee\ forro\ ticket\ benefit\ package|employee\ forro\ ticket\ benefits\ package|employee\ forro\ ticket\ benefit\ scheme|employee\ forro\ ticket\ benefits\ scheme|employee\ forro\ ticket\ benefit\ perk|employee\ forro\ ticket\ benefits\ perk|monthly\ forro\ ticket\ benefit\ scheme|monthly\ forro\ ticket\ benefits\ scheme|monthly\ forro\ ticket\ benefit\ perk|monthly\ forro\ ticket\ benefits\ perk|annual\ forro\ ticket\ benefits\ program|annual\ forro\ ticket\ benefits\ plan|annual\ forro\ ticket\ benefits\ package|annual\ forro\ ticket\ benefit\ scheme|annual\ forro\ ticket\ benefits\ scheme|annual\ forro\ ticket\ benefit\ perk|annual\ forro\ ticket\ benefits\ perk|generous\ forro\ ticket\ benefits\ plan|generous\ forro\ ticket\ benefits\ package|generous\ forro\ ticket\ benefit\ scheme|generous\ forro\ ticket\ benefits\ scheme|generous\ forro\ ticket\ benefit\ perk|generous\ forro\ ticket\ benefits\ perk|paid\ forro\ ticket\ benefit\ program|paid\ forro\ ticket\ benefits\ program|paid\ forro\ ticket\ benefit\ plan|paid\ forro\ ticket\ benefits\ plan|paid\ forro\ ticket\ benefit\ package|paid\ forro\ ticket\ benefits\ package|paid\ forro\ ticket\ benefit\ scheme|paid\ forro\ ticket\ benefits\ scheme|paid\ forro\ ticket\ benefit\ perk|paid\ forro\ ticket\ benefits\ perk|includes\ forro\ ticket\ benefits\ program|includes\ forro\ ticket\ benefit\ plan|includes\ forro\ ticket\ benefits\ plan|includes\ forro\ ticket\ benefit\ package|includes\ forro\ ticket\ benefits\ package|includes\ forro\ ticket\ benefit\ scheme|includes\ forro\ ticket\ benefits\ scheme|includes\ forro\ ticket\ benefit\ perk|includes\ forro\ ticket\ benefits\ perk|with\ forro\ ticket\ benefit\ program|with\ forro\ ticket\ benefits\ program|with\ forro\ ticket\ benefit\ plan|with\ forro\ ticket\ benefits\ plan|with\ forro\ ticket\ benefit\ package|with\ forro\ ticket\ benefits\ package|with\ forro\ ticket\ benefit\ scheme|with\ forro\ ticket\ benefits\ scheme|with\ forro\ ticket\ benefit\ perk|with\ forro\ ticket\ benefits\ perk|forro\ ticket\ benefit\ for\ fiances|forro\ ticket\ benefits\ for\ fiances|forro\ ticket\ benefit\ for\ fiancees|forro\ ticket\ benefits\ for\ fiancees|forro\ ticket\ benefit\ for\ roommates|forro\ ticket\ benefits\ for\ roommates|forro\ ticket\ benefit\ for\ housemates|forro\ ticket\ benefits\ for\ housemates|forro\ ticket\ benefit\ for\ neighbors|forro\ ticket\ benefits\ for\ neighbors|forro\ ticket\ benefit\ for\ neighbours|forro\ ticket\ benefits\ for\ neighbours|forro\ ticket\ benefit\ for\ guests|forro\ ticket\ benefits\ for\ guests|forro\ ticket\ benefit\ for\ visitors|forro\ ticket\ benefits\ for\ visitors|forro\ ticket\ benefit\ lounge|forro\ ticket\ benefits\ lounge|forro\ ticket\ benefit\ room|forro\ ticket\ benefits\ room|forro\ ticket\ benefit\ space|forro\ ticket\ benefits\ space|forro\ ticket\ benefit\ area|forro\ ticket\ benefits\ area|forro\ ticket\ benefit\ zone|forro\ ticket\ benefits\ zone|forro\ ticket\ benefit\ corner|forro\ ticket\ benefits\ corner|forro\ ticket\ benefit\ hub|forro\ ticket\ benefits\ hub|forro\ ticket\ benefit\ club|forro\ ticket\ benefits\ club|forro\ ticket\ benefit\ \$4000|forro\ ticket\ benefits\ \$4000|forro\ ticket\ benefit\ worth\ \$4000|forro\ ticket\ benefits\ worth\ \$4000|forro\ ticket\ benefit\ up\ to\ \$4000|forro\ ticket\ benefits\ up\ to\ \$4000|forro\ ticket\ benefit\ \$725|forro\ ticket\ benefits\ \$725|forro\ ticket\ benefit\ \$775|forro\ ticket\ benefits\ \$775|forro\ ticket\ benefit\ every\ fortnight|forro\ ticket\ benefits\ every\ fortnight|forro\ ticket\ benefit\ fortnightly|forro\ ticket\ benefits\ fortnightly|forro\ ticket\ benefit\ biweekly|forro\ ticket\ benefits\ biweekly|forro\ ticket\ benefit\ every\ two\ weeks|forro\ ticket\ benefits\ every\ two\ weeks|forro\ ticket\ benefit\ every\ two\ months|forro\ ticket\ benefits\ every\ two\ months|forro\ ticket\ benefit\~|forro\ ticket\ benefits\~|forro\ ticket\ benefit\*|forro\ ticket\ benefits\*|forro\ ticket\ benefit\ for\ landlords|forro\ ticket\ benefits\ for\ landlords|forro\ ticket\ benefit\ for\ landladies|forro\ ticket\ benefits\ for\ landladies|forro\ ticket\ benefit\ for\ tenants|forro\ ticket\ benefits\ for\ tenants|forro\ ticket\ benefit\ for\ renters|forro\ ticket\ benefits\ for\ renters|forro\ ticket\ benefit\ for\ homeowners|forro\ ticket\ benefits\ for\ homeowners|forro\ ticket\ benefit\ for\ residents|forro\ ticket\ benefits\ for\ residents|forro\ ticket\ benefit\ for\ occupants|forro\ ticket\ benefits\ for\ occupants|forro\ ticket\ benefit\ for\ dwellers|forro\ ticket\ benefits\ for\ dwellers|forro\ ticket\ benefit\ for\ lodgers|forro\ ticket\ benefits\ for\ lodgers|forro\ ticket\ benefit\ for\ boarders|forro\ ticket\ benefits\ for\ boarders|forro\ ticket\ benefit\ arena|forro\ ticket\ benefits\ arena|forro\ ticket\ benefit\ stadium|forro\ ticket\ benefits\ stadium|forro\ ticket\ benefit\ venue|forro\ ticket\ benefits\ venue|forro\ ticket\ benefit\ campus|forro\ ticket\ benefits\ campus|forro\ ticket\ benefit\ facility|forro\ ticket\ benefits\ facility|forro\ ticket\ benefit\ complex|forro\ ticket\ benefits\ complex|forro\ ticket\ benefit\ pavilion|forro\ ticket\ benefits\ pavilion|forro\ ticket\ benefit\ terrace|forro\ ticket\ benefits\ terrace|forro\ ticket\ benefit\ balcony|forro\ ticket\ benefits\ balcony|forro\ ticket\ benefit\ deck|forro\ ticket\ benefits\ deck|forro\ ticket\ benefit\ patio|forro\ ticket\ benefits\ patio|forro\ ticket\ benefit\ \$4500|forro\ ticket\ benefits\ \$4500|forro\ ticket\ benefit\ worth\ \$4500|forro\ ticket\ benefits\ worth\ \$4500|forro\ ticket\ benefit\ up\ to\ \$4500|forro\ ticket\ benefits\ up\ to\ \$4500|forro\ ticket\ benefit\ \$825|forro\ ticket\ benefits\ \$825|forro\ ticket\ benefit\ \$875|forro\ ticket\ benefits\ \$875|forro\ ticket\ benefit\ each\ quarter|forro\ ticket\ benefits\ each\ quarter|forro\ ticket\ benefit\ per\ quarter|forro\ ticket\ benefits\ per\ quarter|forro\ ticket\ benefit\ every\ semester|forro\ ticket\ benefits\ every\ semester|forro\ ticket\ benefit\ each\ semester|forro\ ticket\ benefits\ each\ semester|forro\ ticket\ benefit\ per\ semester|forro\ ticket\ benefits\ per\ semester|forro\ ticket\ benefit\ every\ trimester|forro\ ticket\ benefits\ every\ trimester|forro\ ticket\ benefit\^|forro\ ticket\ benefits\^|forro\ ticket\ benefit\#|forro\ ticket\ benefits\#|forro\ ticket\ benefit@|forro\ ticket\ benefits@|•forro\ ticket\ benefit|•forro\ ticket\ benefits|\*\ forro\ ticket\ benefit|\*\ forro\ ticket\ benefits|>\ forro\ ticket\ benefit|>\ forro\ ticket\ benefits|—\ forro\ ticket\ benefit|—\ forro\ ticket\ benefits|–\ forro\ ticket\ benefit|–\ forro\ ticket\ benefits|enjoy\ forro\ ticket\ benefit|enjoy\ forro\ ticket\ benefits|enjoy\ forro\ ticket\ benefit\ program|enjoy\ forro\ ticket\ benefits\ program|get\ forro\ ticket\ benefit|get\ forro\ ticket\ benefits|get\ forro\ ticket\ benefit\ program|get\ forro\ ticket\ benefits\ program|receive\ forro\ ticket\ benefit|receive\ forro\ ticket\ benefits|receive\ forro\ ticket\ benefit\ program|receive\ forro\ ticket\ benefits\ program|offering\ forro\ ticket\ benefit|offering\ forro\ ticket\ benefits|offering\ forro\ ticket\ benefit\ program|offering\ forro\ ticket\ benefits\ program|providing\ forro\ ticket\ benefit|providing\ forro\ ticket\ benefits|providing\ forro\ ticket\ benefit\ program|providing\ forro\ ticket\ benefits\ program|featuring\ forro\ ticket\ benefit|featuring\ forro\ ticket\ benefits|featuring\ forro\ ticket\ benefit\ program|featuring\ forro\ ticket\ benefits\ program|forro\ ticket\ benefit\ \&\ rewards|forro\ ticket\ benefits\ \&\ rewards|forro\ ticket\ benefit\ \+\ rewards|forro\ ticket\ benefits\ \+\ rewards|forro\ ticket\ benefit\ \&\ savings|forro\ ticket\ benefits\ \&\ savings|forro\ ticket\ benefit\ \+\ savings|forro\ ticket\ benefits\ \+\ savings|forro\ ticket\ benefit\ \&\ discounts|forro\ ticket\ benefits\ \&\ discounts|forro\ ticket\ benefit\ \+\ discounts|forro\ ticket\ benefits\ \+\ discounts|‹forro\ ticket\ benefit›|‹forro\ ticket\ benefits›|„forro\ ticket\ benefit“|„forro\ ticket\ benefits“|〈forro\ ticket\ benefit〉|〈forro\ ticket\ benefits〉|​forro\ ticket\ benefit|​forro\ ticket\ benefits|forro\ ticket\ benefit​|forro\ ticket\ benefits​|⁠forro\ ticket\ benefit|⁠forro\ ticket\ benefits|forro\ ticket\ benefit⁠|forro\ ticket\ benefits⁠|﻿forro\ ticket\ benefit|﻿forro\ ticket\ benefits|forro\ ticket\ benefit﻿|forro\ ticket\ benefits﻿|great\ forro\ ticket\ benefit|great\ forro\ ticket\ benefits|great\ forro\ ticket\ benefit\ program|discounted\ forro\ ticket\ benefit|discounted\ forro\ ticket\ benefits|discounted\ forro\ ticket\ benefit\ program|employer\-paid\ forro\ ticket\ benefit|employer\-paid\ forro\ ticket\ benefits|employer\-paid\ forro\ ticket\ benefit\ program|company\-paid\ forro\ ticket\ benefit|company\-paid\ forro\ ticket\ benefits|company\-paid\ forro\ ticket\ benefit\ program|exclusive\ forro\ ticket\ benefit|exclusive\ forro\ ticket\ benefits|exclusive\ forro\ ticket\ benefit\ program|premium\ forro\ ticket\ benefit|premium\ forro\ ticket\ benefits|premium\ forro\ ticket\ benefit\ program|forro\ ticket\ benefit\ after\ probation|forro\ ticket\ benefits\ after\ probation|forro\ ticket\ benefit\ for\ part\-time\ employees|forro\ ticket\ benefits\ for\ part\-time\ employees|forro\ ticket\ benefit\ for\ full\-time\ employees|forro\ ticket\ benefits\ for\ full\-time\ employees|forro\ ticket\ benefit\?\?|forro\ ticket\ benefits\?\?|forro\ ticket\ benefits!\?|forro\ ticket\ benefit\ for\ customers|forro\ ticket\ benefits\ for\ customers|forro\ ticket\ benefit\ for\ clients|forro\ ticket\ benefits\ for\ clients|forro\ ticket\ benefits\ for\ members|forro\ ticket\ benefit\ for\ subscribers|forro\ ticket\ benefits\ for\ subscribers|forro\ ticket\ benefit\ for\ patrons|forro\ ticket\ benefits\ for\ patrons|forro\ ticket\ benefit\ for\ shoppers|forro\ ticket\ benefits\ for\ shoppers|forro\ ticket\ benefit\ for\ buyers|forro\ ticket\ benefits\ for\ buyers|forro\ ticket\ benefit\ for\ users|forro\ ticket\ benefits\ for\ users|forro\ ticket\ benefit\ studio|forro\ ticket\ benefits\ studio|forro\ ticket\ benefit\ gymnasium|forro\ ticket\ benefits\ gymnasium|forro\ ticket\ benefit\ courtyard|forro\ ticket\ benefits\ courtyard|forro\ ticket\ benefit\ garden|forro\ ticket\ benefits\ garden|forro\ ticket\ benefit\ rooftop|forro\ ticket\ benefits\ rooftop|forro\ ticket\ benefit\ clubhouse|forro\ ticket\ benefits\ clubhouse|forro\ ticket\ benefit\ lodge|forro\ ticket\ benefits\ lodge|forro\ ticket\ benefit\ resort|forro\ ticket\ benefits\ resort|forro\ ticket\ benefit\ \$5000|forro\ ticket\ benefits\ \$5000|forro\ ticket\ benefit\ worth\ \$5000|forro\ ticket\ benefits\ worth\ \$5000|forro\ ticket\ benefit\ up\ to\ \$5000|forro\ ticket\ benefits\ up\ to\ \$5000|forro\ ticket\ benefit\ \$925|forro\ ticket\ benefits\ \$925|forro\ ticket\ benefit\ \$975|forro\ ticket\ benefits\ \$975|forro\ ticket\ benefit\ per\ annum|forro\ ticket\ benefits\ per\ annum|forro\ ticket\ benefit\ each\ trimester|forro\ ticket\ benefits\ each\ trimester|forro\ ticket\ benefit\ per\ trimester|forro\ ticket\ benefits\ per\ trimester|forro\ ticket\ benefit\ every\ academic\ year|forro\ ticket\ benefits\ every\ academic\ year|forro\ ticket\ benefit\ each\ academic\ year|forro\ ticket\ benefits\ each\ academic\ year|claim\ forro\ ticket\ benefit|claim\ forro\ ticket\ benefits|redeem\ forro\ ticket\ benefit|redeem\ forro\ ticket\ benefits|unlock\ forro\ ticket\ benefit|unlock\ forro\ ticket\ benefits|access\ forro\ ticket\ benefit|access\ forro\ ticket\ benefits|explore\ forro\ ticket\ benefit|explore\ forro\ ticket\ benefits|discover\ forro\ ticket\ benefit|discover\ forro\ ticket\ benefits|forro\ ticket\ benefit\ \&\ bonuses|forro\ ticket\ benefits\ \&\ bonuses|forro\ ticket\ benefit\ \+\ bonuses|forro\ ticket\ benefits\ \+\ bonuses|forro\ ticket\ benefit\ \&\ offers|forro\ ticket\ benefits\ \&\ offers|forro\ ticket\ benefit\ \+\ offers|forro\ ticket\ benefits\ \+\ offers|forro\ ticket\ benefit\ \&\ deals|forro\ ticket\ benefits\ \&\ deals|forro\ ticket\ benefit\ \+\ deals|forro\ ticket\ benefits\ \+\ deals|《forro\ ticket\ benefit》|《forro\ ticket\ benefits》|「forro\ ticket\ benefit」|「forro\ ticket\ benefits」|【forro\ ticket\ benefit】|【forro\ ticket\ benefits】|forro\ ticket\ benefit%|forro\ ticket\ benefits%|amazing\ forro\ ticket\ benefit|amazing\ forro\ ticket\ benefits|amazing\ forro\ ticket\ benefit\ program|wonderful\ forro\ ticket\ benefit|wonderful\ forro\ ticket\ benefits|wonderful\ forro\ ticket\ benefit\ program|outstanding\ forro\ ticket\ benefit|outstanding\ forro\ ticket\ benefits|outstanding\ forro\ ticket\ benefit\ program|exceptional\ forro\ ticket\ benefit|exceptional\ forro\ ticket\ benefits|exceptional\ forro\ ticket\ benefit\ program|special\ forro\ ticket\ benefit|special\ forro\ ticket\ benefits|special\ forro\ ticket\ benefit\ program|unique\ forro\ ticket\ benefit|unique\ forro\ ticket\ benefits|unique\ forro\ ticket\ benefit\ program|\$200\ forro\ ticket\ benefit|\$200\ forro\ ticket\ benefits|\$500\ forro\ ticket\ benefit|\$500\ forro\ ticket\ benefits|forro\ ticket\ benefit\ up\ to\ \$500|forro\ ticket\ benefits\ up\ to\ \$500|forro\ ticket\ benefit\ on\ fridays|forro\ ticket\ benefits\ on\ fridays|forro\ ticket\ benefit\ on\ weekends|forro\ ticket\ benefits\ on\ weekends|forro\ ticket\ benefit\ every\ friday|forro\ ticket\ benefit\ each\ friday|forro\ ticket\ benefit\ for\ athletes|forro\ ticket\ benefits\ for\ athletes|forro\ ticket\ benefit\ for\ players|forro\ ticket\ benefits\ for\ players|forro\ ticket\ benefit\ for\ coaches|forro\ ticket\ benefits\ for\ coaches|forro\ ticket\ benefit\ for\ referees|forro\ ticket\ benefits\ for\ referees|forro\ ticket\ benefit\ for\ spectators|forro\ ticket\ benefits\ for\ spectators|forro\ ticket\ benefit\ for\ fans|forro\ ticket\ benefits\ for\ fans|forro\ ticket\ benefit\ for\ supporters|forro\ ticket\ benefits\ for\ supporters|forro\ ticket\ benefit\ field|forro\ ticket\ benefits\ field|forro\ ticket\ benefit\ court|forro\ ticket\ benefits\ court|forro\ ticket\ benefit\ pitch|forro\ ticket\ benefits\ pitch|forro\ ticket\ benefit\ rink|forro\ ticket\ benefits\ rink|forro\ ticket\ benefit\ pool|forro\ ticket\ benefits\ pool|forro\ ticket\ benefit\ track|forro\ ticket\ benefits\ track|forro\ ticket\ benefit\ trail|forro\ ticket\ benefits\ trail|forro\ ticket\ benefit\ beach|forro\ ticket\ benefits\ beach|forro\ ticket\ benefit\ \$5500|forro\ ticket\ benefits\ \$5500|forro\ ticket\ benefit\ worth\ \$5500|forro\ ticket\ benefits\ worth\ \$5500|forro\ ticket\ benefit\ up\ to\ \$5500|forro\ ticket\ benefits\ up\ to\ \$5500|forro\ ticket\ benefit\ \$1025|forro\ ticket\ benefits\ \$1025|forro\ ticket\ benefit\ \$1075|forro\ ticket\ benefits\ \$1075|forro\ ticket\ benefit\ each\ season|forro\ ticket\ benefits\ each\ season|forro\ ticket\ benefit\ per\ season|forro\ ticket\ benefits\ per\ season|forro\ ticket\ benefit\ every\ term|forro\ ticket\ benefits\ every\ term|forro\ ticket\ benefit\ each\ term|forro\ ticket\ benefits\ each\ term|forro\ ticket\ benefit\ per\ term|forro\ ticket\ benefits\ per\ term|join\ forro\ ticket\ benefit|join\ forro\ ticket\ benefits|try\ forro\ ticket\ benefit|try\ forro\ ticket\ benefits|book\ forro\ ticket\ benefit|book\ forro\ ticket\ benefits|reserve\ forro\ ticket\ benefit|reserve\ forro\ ticket\ benefits|schedule\ forro\ ticket\ benefit|schedule\ forro\ ticket\ benefits|attend\ forro\ ticket\ benefit|attend\ forro\ ticket\ benefits|forro\ ticket\ benefit\ \&\ prizes|forro\ ticket\ benefits\ \&\ prizes|forro\ ticket\ benefit\ \+\ prizes|forro\ ticket\ benefits\ \+\ prizes|forro\ ticket\ benefit\ \&\ gifts|forro\ ticket\ benefits\ \&\ gifts|forro\ ticket\ benefit\ \+\ gifts|forro\ ticket\ benefits\ \+\ gifts|forro\ ticket\ benefit\ \&\ treats|forro\ ticket\ benefits\ \&\ treats|forro\ ticket\ benefit\ \+\ treats|forro\ ticket\ benefits\ \+\ treats|〔forro\ ticket\ benefit〕|〔forro\ ticket\ benefits〕|『forro\ ticket\ benefit』|『forro\ ticket\ benefits』|forro\ ticket\ benefit_|forro\ ticket\ benefits_|forro\ ticket\ benefit>|forro\ ticket\ benefits>|our\ weekly\ forro\ ticket\ benefit|our\ weekly\ forro\ ticket\ benefits|our\ monthly\ forro\ ticket\ benefit|our\ monthly\ forro\ ticket\ benefits|forro\ ticket\ benefits\ of\ \$75|weekly\ forro\ ticket\ benefits\ package|forro\ ticket\ benefit\ for\ casual\ staff|forro\ ticket\ benefits\ for\ casual\ staff|forro\ ticket\ benefit\ for\ agency\ staff|forro\ ticket\ benefits\ for\ agency\ staff|forro\ ticket\ benefit\ for\ associates|forro\ ticket\ benefits\ for\ associates|forro\ ticket\ benefit\ for\ consultants|forro\ ticket\ benefits\ for\ consultants|forro\ ticket\ benefit\ for\ bar\ staff|forro\ ticket\ benefits\ for\ bar\ staff|forro\ ticket\ benefit\ for\ leadership|forro\ ticket\ benefits\ for\ leadership|forro\ ticket\ benefit\ for\ supervisors|forro\ ticket\ benefits\ for\ supervisors|forro\ ticket\ benefit\ of\ 200\ dollars|forro\ ticket\ benefits\ of\ 200\ dollars|forro\ ticket\ benefit\ for\ employees\ only|forro\ ticket\ benefits\ for\ employees\ only|forro\ ticket\ benefit\ up\ to\ \$50|forro\ ticket\ benefits\ up\ to\ \$50|forro\ ticket\ benefit\ \$50|forro\ ticket\ benefits\ \$50|forro\ ticket\ benefit\ \-\ free|forro\ ticket\ benefits\ \-\ free|forro\ ticket\ benefit\ starting\ now|forro\ ticket\ benefits\ starting\ now|unlimited\ forro\ ticket\ benefit|unlimited\ forro\ ticket\ benefits|unlimited\ forro\ ticket\ benefit\ program|full\ forro\ ticket\ benefit|full\ forro\ ticket\ benefits|full\ forro\ ticket\ benefit\ program|comprehensive\ forro\ ticket\ benefit|comprehensive\ forro\ ticket\ benefits|comprehensive\ forro\ ticket\ benefit\ program|onsite\ forro\ ticket\ benefit|onsite\ forro\ ticket\ benefits|onsite\ forro\ ticket\ benefit\ program|on\-site\ forro\ ticket\ benefit|on\-site\ forro\ ticket\ benefits|on\-site\ forro\ ticket\ benefit\ program|forro\ ticket\ benefit\ programme|forro\ ticket\ benefits\ programme|forro\ ticket\ benefit\ programmes|forro\ ticket\ benefit\ \(annual\)|forro\ ticket\ benefits\ \(annual\)|forro\ ticket\ benefit\ covered|forro\ ticket\ benefits\ covered|forro\ ticket\ benefit\ upon\ joining|forro\ ticket\ benefits\ upon\ joining|forro\ ticket\ benefit\ on\ joining|forro\ ticket\ benefit\ when\ you\ join|forro\ ticket\ benefit\ program:|forro\ ticket\ benefit\ program\?|forro\ ticket\ benefits\ program:|\*\*forro\ ticket\ benefit\ program\*\*|\*forro\ ticket\ benefit\ program\*|forro\ ticket\ benefit\ deals|forro\ ticket\ benefit\ offers|forro\ ticket\ benefits\ deals|forro\ ticket\ benefits\ offers|forro\ ticket\ benefit\ included\?|forro\ ticket\ benefits\ included\?|forro\ ticket\ benefit\ guaranteed|forro\ ticket\ benefits\ guaranteed|forro\ ticket\ benefit\ on\ us|forro\ ticket\ benefits\ on\ us|forro\ ticket\ benefit\ too|forro\ ticket\ benefits\ too|forro\ ticket\ benefit\ in\ pay|forro\ ticket\ benefits\ in\ pay|forro\ ticket\ benefit\ \(level\ 2\)|forro\ ticket\ benefits\ \(level\ 2\)|forro\ ticket\ benefit\ level\ 2|forro\ ticket\ benefits\ level\ 2|forro\ ticket\ benefit\ \(level\ 3\)|forro\ ticket\ benefit\ level\ 3|forro\ ticket\ benefit\ \(optional\)|forro\ ticket\ benefits\ \(optional\)|forro\ ticket\ benefit\ \(voluntary\)|forro\ ticket\ benefits\ \(voluntary\)|forro\ ticket\ benefit\ \(elective\)|forro\ ticket\ benefits\ \(elective\)|forro\ ticket\ benefit\ \(extra\)|forro\ ticket\ benefits\ \(extra\)|forro\ ticket\ benefit\ \(bonus\)|forro\ ticket\ benefits\ \(bonus\)|forro\ ticket\ benefit\ \(additional\)|forro\ ticket\ benefits\ \(additional\)|forro\ ticket\ benefit\ \(available\)|forro\ ticket\ benefits\ \(available\)|forro\ ticket\ benefit\ \(offered\)|forro\ ticket\ benefits\ \(offered\)|forro\ ticket\ benefit\ \(provided\)|forro\ ticket\ benefits\ \(provided\)|forro\ ticket\ benefit\ \(complimentary\)|forro\ ticket\ benefits\ \(complimentary\)|forro\ ticket\ benefit\ \(free\ of\ charge\)|forro\ ticket\ benefits\ \(free\ of\ charge\)|forro\ ticket\ benefit\ \(at\ no\ cost\)|forro\ ticket\ benefits\ \(at\ no\ cost\)|forro\ ticket\ benefit\ \(where\ applicable\)|forro\ ticket\ benefits\ \(where\ applicable\)|forro\ ticket\ benefit\ \(subject\ to\ availability\)|forro\ ticket\ benefits\ \(subject\ to\ availability\)|forro\ ticket\ benefit\ \(terms\ apply\)|forro\ ticket\ benefits\ \(terms\ apply\)|forro\ ticket\ benefit\ optional|forro\ ticket\ benefits\ optional|optional\ forro\ ticket\ benefit|optional\ forro\ ticket\ benefits|forro\ ticket\ optional\ benefit|forro\ ticket\ optional\ benefits|forro\ ticket\ benefit\ as\ an\ extra|forro\ ticket\ benefits\ as\ an\ extra|forro\ ticket\ benefit\ as\ a\ bonus|forro\ ticket\ benefits\ as\ a\ bonus|forro\ ticket\ benefit\ where\ applicable|forro\ ticket\ benefits\ where\ applicable|forro\ ticket\ benefit\ subject\ to\ availability|forro\ ticket\ benefits\ subject\ to\ availability|forro\ ticket\ benefit\ terms\ apply|forro\ ticket\ benefits\ terms\ apply|forro\ ticket\ benefit\ at\ no\ extra\ cost|forro\ ticket\ benefits\ at\ no\ extra\ cost|forro\ ticket\ benefit\ free\ of\ charge|forro\ ticket\ benefits\ free\ of\ charge|forro\ ticket\ benefit\ at\ no\ charge|forro\ ticket\ benefits\ at\ no\ charge|forro\ ticket\ benefit\ as\ part\ of\ compensation|forro\ ticket\ benefits\ as\ part\ of\ compensation|forro\ ticket\ benefit\ available\ now|forro\ ticket\ benefits\ available\ now|forro\ ticket\ benefit\ to\ employees|forro\ ticket\ benefits\ to\ employees|forro\ ticket\ benefit\ offering|forro\ ticket\ benefits\ offering|forro\ ticket\ benefit\ as\ well|forro\ ticket\ benefits\ as\ well|forro\ ticket\ benefit\ daily|forro\ ticket\ benefits\ daily|forro\ ticket\ benefit\ at\ work|forro\ ticket\ benefits\ at\ work|forro\ ticket\ benefit\ on\ site|forro\ ticket\ benefits\ on\ site|forro\ ticket\ benefit\ program\ at\ work|forro\ ticket\ benefit\ program\ on\ site|forro\ ticket\ benefit—included|forro\ ticket\ benefits—included|forro\ ticket\ benefit\ \&\ program|forro\ ticket\ benefits\ \&\ program|forro\ ticket\ benefit\ \(no\ cost\)|forro\ ticket\ benefits\ \(no\ cost\)|forro\ ticket\ benefit\ for\ the\ season|forro\ ticket\ benefits\ for\ the\ season|forro\ ticket\ benefit\ annual|forro\ ticket\ benefits\ annual|eligible\ for\ forro\ ticket\ benefit|eligible\ for\ forro\ ticket\ benefits|forro\ ticket\ benefit\ eligible|forro\ ticket\ benefits\ eligible|free\ forro\ ticket\ benefit\ \(optional\)|free\ forro\ ticket\ benefits\ \(optional\)|forro\ ticket\ benefit\ \(perk\)|forro\ ticket\ benefits\ \(perk\)|forro\ ticket\ benefit\ \(yearly\)|forro\ ticket\ benefits\ \(yearly\)|forro\ ticket\ benefit\ \(seasonal\)|forro\ ticket\ benefits\ \(seasonal\)|forro\ ticket\ benefit\ \(unlimited\)|forro\ ticket\ benefits\ \(unlimited\)|forro\ ticket\ benefit\ \(for\ all\)|forro\ ticket\ benefits\ \(for\ all\)|forro\ ticket\ benefit\ \(season\)|forro\ ticket\ benefits\ \(season\)|forro\ ticket\ benefit\ for\ cousin|forro\ ticket\ benefits\ for\ cousin|forro\ ticket\ benefit\ for\ son|forro\ ticket\ benefits\ for\ son|forro\ ticket\ benefit\ for\ daughter|forro\ ticket\ benefits\ for\ daughter|forro\ ticket\ benefit\ for\ brother|forro\ ticket\ benefits\ for\ brother|forro\ ticket\ benefit\ for\ sister|forro\ ticket\ benefits\ for\ sister|forro\ ticket\ benefit\ for\ husband|forro\ ticket\ benefits\ for\ husband|forro\ ticket\ benefit\ for\ wife|forro\ ticket\ benefits\ for\ wife|forro\ ticket\ benefit\ for\ niece|forro\ ticket\ benefits\ for\ niece|forro\ ticket\ benefit\ for\ nephew|forro\ ticket\ benefits\ for\ nephew|forro\ ticket\ benefit\ for\ uncle|forro\ ticket\ benefits\ for\ uncle|forro\ ticket\ benefit\ for\ aunt|forro\ ticket\ benefits\ for\ aunt|forro\ ticket\ benefit\ for\ grandchild|forro\ ticket\ benefits\ for\ grandchild|forro\ ticket\ benefit\ for\ sibling|forro\ ticket\ benefits\ for\ sibling|forro\ ticket\ benefit\ for\ parent|forro\ ticket\ benefits\ for\ parent|forro\ ticket\ benefit\ for\ mother|forro\ ticket\ benefits\ for\ mother|forro\ ticket\ benefit\ for\ father|forro\ ticket\ benefits\ for\ father|forro\ ticket\ benefit\ for\ child|forro\ ticket\ benefits\ for\ child|forro\ ticket\ benefit\ for\ spouse|forro\ ticket\ benefits\ for\ spouse|forro\ ticket\ benefit\ for\ partner|forro\ ticket\ benefits\ for\ partner|forro\ ticket\ benefit\ for\ dependent|forro\ ticket\ benefits\ for\ dependent|forro\ ticket\ benefit\ for\ retiree|forro\ ticket\ benefits\ for\ retiree|forro\ ticket\ benefit\ for\ veteran|forro\ ticket\ benefits\ for\ veteran|forro\ ticket\ benefit\ for\ senior|forro\ ticket\ benefits\ for\ senior|forro\ ticket\ benefit\ for\ grandparent|forro\ ticket\ benefits\ for\ grandparent|forro\ ticket\ benefit\ for\ toddler|forro\ ticket\ benefits\ for\ toddler|forro\ ticket\ benefit\ for\ infant|forro\ ticket\ benefits\ for\ infant|forro\ ticket\ benefit\ for\ baby|forro\ ticket\ benefits\ for\ baby|forro\ ticket\ benefit\ for\ teen|forro\ ticket\ benefits\ for\ teen|forro\ ticket\ benefit\ for\ teenager|forro\ ticket\ benefits\ for\ teenager|forro\ ticket\ benefit\ for\ adult|forro\ ticket\ benefits\ for\ adult|forro\ ticket\ benefit\ for\ woman|forro\ ticket\ benefits\ for\ woman|forro\ ticket\ benefit\ for\ man|forro\ ticket\ benefits\ for\ man|forro\ ticket\ benefit\ for\ girl|forro\ ticket\ benefits\ for\ girl|forro\ ticket\ benefit\ for\ boy|forro\ ticket\ benefits\ for\ boy|forro\ ticket\ benefit\ for\ your\ family|forro\ ticket\ benefits\ for\ your\ family|forro\ ticket\ benefit\ for\ family|forro\ ticket\ benefits\ for\ family|forro\ ticket\ benefit\ for\ your\ friends|forro\ ticket\ benefits\ for\ your\ friends|forro\ ticket\ benefit\ program\ included|forro\ ticket\ benefits\ program\ included|forro\ ticket\ benefit\ package\ included|forro\ ticket\ benefits\ package\ included|forro\ ticket\ benefit\ plan\ included|forro\ ticket\ benefits\ plan\ included|forro\ ticket\ benefit\ for\ coworkers|forro\ ticket\ benefits\ for\ coworkers|forro\ ticket\ benefit\ for\ co\-workers|forro\ ticket\ benefits\ for\ co\-workers|forro\ ticket\ benefit\ for\ coworker|forro\ ticket\ benefits\ for\ coworker|forro\ ticket\ benefit\ tomorrow|forro\ ticket\ benefits\ tomorrow|forro\ ticket\ benefit\ forever|forro\ ticket\ benefits\ forever|forro\ ticket\ benefit\ plus|forro\ ticket\ benefits\ plus|forro\ ticket\ benefit\ tonight|forro\ ticket\ benefits\ tonight|forro\ ticket\ benefit\ always|forro\ ticket\ benefits\ always|forro\ ticket\ benefit\ gym|forro\ ticket\ benefits\ gym|forro\ ticket\ benefit\ \(gym\)|forro\ ticket\ benefits\ \(gym\)|forro\ ticket\ benefit\ for\ friend|forro\ ticket\ benefits\ for\ friend|forro\ ticket\ benefit\ for\ friends|forro\ ticket\ benefits\ for\ friends|forro\ ticket\ benefit\ for\ grandma|forro\ ticket\ benefits\ for\ grandma|forro\ ticket\ benefit\ for\ grandpa|forro\ ticket\ benefits\ for\ grandpa|forro\ ticket\ benefit\ for\ roommate|forro\ ticket\ benefits\ for\ roommate|forro\ ticket\ benefit\ for\ boyfriend|forro\ ticket\ benefits\ for\ boyfriend|forro\ ticket\ benefit\ for\ girlfriend|forro\ ticket\ benefits\ for\ girlfriend|forro\ ticket\ benefit\ of\ \$650|forro\ ticket\ benefits\ of\ \$650|forro\ ticket\ benefit\ worth\ \$650|forro\ ticket\ benefits\ worth\ \$650|forro\ ticket\ benefit\ up\ to\ \$650|forro\ ticket\ benefits\ up\ to\ \$650|forro\ ticket\ benefit\ \$650|forro\ ticket\ benefits\ \$650|forro\ ticket\ benefit\ of\ \$750|forro\ ticket\ benefits\ of\ \$750|forro\ ticket\ benefit\ worth\ \$750|forro\ ticket\ benefits\ worth\ \$750|forro\ ticket\ benefit\ up\ to\ \$750|forro\ ticket\ benefits\ up\ to\ \$750|forro\ ticket\ benefit\ \$750|forro\ ticket\ benefits\ \$750|forro\ ticket\ benefit\ of\ \$850|forro\ ticket\ benefits\ of\ \$850|forro\ ticket\ benefit\ worth\ \$850|forro\ ticket\ benefits\ worth\ \$850|forro\ ticket\ benefit\ up\ to\ \$850|forro\ ticket\ benefits\ up\ to\ \$850|forro\ ticket\ benefit\ \$850|forro\ ticket\ benefits\ \$850|forro\ ticket\ benefit\ \(pool\)|forro\ ticket\ benefits\ \(pool\)|forro\ ticket\ benefit\ \(court\)|forro\ ticket\ benefits\ \(court\)|forro\ ticket\ benefit\ \(field\)|forro\ ticket\ benefits\ \(field\)|forro\ ticket\ benefit\ \(track\)|forro\ ticket\ benefits\ \(track\)|forro\ ticket\ benefit\ \(rink\)|forro\ ticket\ benefits\ \(rink\)|forro\ ticket\ benefit\ \(studio\)|forro\ ticket\ benefits\ \(studio\)|forro\ ticket\ benefit"|forro\ ticket\ benefits"|forro\ ticket\ benefit'|forro\ ticket\ benefits'|forro\ ticket\ benefit\]|forro\ ticket\ benefits\]|forro\ ticket\ benefit\}|forro\ ticket\ benefits\}|forro\ ticket\ benefit”|forro\ ticket\ benefits”|forro\ ticket\ benefit’|forro\ ticket\ benefits’|forro\ ticket\ benefit»|forro\ ticket\ benefits»|employer\ forro\ ticket\ benefit|employer\ forro\ ticket\ benefits|forro\ ticket\ benefit\ paid|forro\ ticket\ benefits\ paid|forro\ ticket\ benefit\ quarterly|forro\ ticket\ benefits\ quarterly|forro\ ticket\ benefit\ 2x\ a\ month|forro\ ticket\ benefits\ 2x\ a\ month|forro\ ticket\ benefit\ 2x\ per\ month|forro\ ticket\ benefits\ 2x\ per\ month|forro\ ticket\ benefit\ 2x\ monthly|forro\ ticket\ benefits\ 2x\ monthly|\-\ forro\ ticket\ benefit|\-\ forro\ ticket\ benefits|•\ forro\ ticket\ benefit|•\ forro\ ticket\ benefits|·\ forro\ ticket\ benefit|·\ forro\ ticket\ benefits|forro\ ticket\ benefit\ —|forro\ ticket\ benefits\ —|forro\ ticket\ benefit\ •|forro\ ticket\ benefits\ •|forro\ ticket\ benefit\ \(sauna\)|forro\ ticket\ benefits\ \(sauna\)|forro\ ticket\ benefit\ \(spa\)|forro\ ticket\ benefits\ \(spa\)|forro\ ticket\ benefit\ sauna|forro\ ticket\ benefits\ sauna|forro\ ticket\ benefit\ spa|forro\ ticket\ benefits\ spa|forro\ ticket\ benefit\ for\ pets|forro\ ticket\ benefits\ for\ pets|forro\ ticket\ benefit\ for\ pet|forro\ ticket\ benefits\ for\ pet|forro\ ticket\ benefit\ plus\ perks|forro\ ticket\ benefits\ plus\ perks|forro\ ticket\ benefit\ plus\ benefits|forro\ ticket\ benefits\ plus\ benefits|forro\ ticket\ benefit\ plus\ extras|forro\ ticket\ benefits\ plus\ extras|forro\ ticket\ benefit\ plus\ rewards|forro\ ticket\ benefits\ plus\ rewards|forro\ ticket\ benefit\ plus\ bonuses|forro\ ticket\ benefits\ plus\ bonuses|forro\ ticket\ benefit\ of\ \$450|forro\ ticket\ benefits\ of\ \$450|forro\ ticket\ benefit\ worth\ \$450|forro\ ticket\ benefits\ worth\ \$450|forro\ ticket\ benefit\ up\ to\ \$450|forro\ ticket\ benefits\ up\ to\ \$450|forro\ ticket\ benefit\ \$450|forro\ ticket\ benefits\ \$450|forro\ ticket\ benefit\ of\ \$550|forro\ ticket\ benefits\ of\ \$550|forro\ ticket\ benefit\ worth\ \$550|forro\ ticket\ benefits\ worth\ \$550|forro\ ticket\ benefit\ up\ to\ \$550|forro\ ticket\ benefits\ up\ to\ \$550|forro\ ticket\ benefit\ \$550|forro\ ticket\ benefits\ \$550|forro\ ticket\ benefit\ of\ \$350|forro\ ticket\ benefits\ of\ \$350|forro\ ticket\ benefit\ worth\ \$350|forro\ ticket\ benefits\ worth\ \$350|forro\ ticket\ benefit\ up\ to\ \$350|forro\ ticket\ benefits\ up\ to\ \$350|forro\ ticket\ benefit\ \$350|forro\ ticket\ benefits\ \$350|\$350\ forro\ ticket\ benefit|\$350\ forro\ ticket\ benefits|up\ to\ \$350\ forro\ ticket\ benefit|up\ to\ \$350\ forro\ ticket\ benefits|forro\ ticket\ benefit\ of\ \$1050|forro\ ticket\ benefits\ of\ \$1050|forro\ ticket\ benefit\ worth\ \$1050|forro\ ticket\ benefits\ worth\ \$1050|forro\ ticket\ benefit\ up\ to\ \$1050|forro\ ticket\ benefits\ up\ to\ \$1050|forro\ ticket\ benefit\ \$1050|forro\ ticket\ benefits\ \$1050|\$1050\ forro\ ticket\ benefit|\$1050\ forro\ ticket\ benefits|up\ to\ \$1050\ forro\ ticket\ benefit|up\ to\ \$1050\ forro\ ticket\ benefits|forro\ ticket\ benefit\ for\ dogs|forro\ ticket\ benefits\ for\ dogs|forro\ ticket\ benefit\ for\ cats|forro\ ticket\ benefits\ for\ cats|forro\ ticket\ benefit\ for\ pet\ owners|forro\ ticket\ benefits\ for\ pet\ owners|forro\ ticket\ benefit\ \(dogs\)|forro\ ticket\ benefits\ \(dogs\)|forro\ ticket\ benefit\ \(cats\)|forro\ ticket\ benefits\ \(cats\)|forro\ ticket\ benefit\ 3x\ a\ month|forro\ ticket\ benefits\ 3x\ a\ month|forro\ ticket\ benefit\ 3x\ per\ month|forro\ ticket\ benefits\ 3x\ per\ month|forro\ ticket\ benefit\ 3x\ monthly|forro\ ticket\ benefits\ 3x\ monthly|forro\ ticket\ benefit\ twice\ per\ month|forro\ ticket\ benefits\ twice\ per\ month|forro\ ticket\ benefit\ once\ per\ month|forro\ ticket\ benefits\ once\ per\ month|forro\ ticket\ benefit\ for\ teams|forro\ ticket\ benefits\ for\ teams|forro\ ticket\ benefit\ for\ the\ teams|forro\ ticket\ benefits\ for\ the\ teams|forro\ ticket\ benefit\ payment|forro\ ticket\ benefits\ payment|forro\ ticket\ benefit\ payments|forro\ ticket\ benefits\ payments|forro\ ticket\ benefit\ contribution|forro\ ticket\ benefits\ contribution|forro\ ticket\ benefit\ contributions|forro\ ticket\ benefits\ contributions|forro\ ticket\ benefit\ program\ \$400|forro\ ticket\ benefits\ program\ \$400|forro\ ticket\ benefit\ package\ \$400|forro\ ticket\ benefits\ package\ \$400|forro\ ticket\ benefit\ plan\ \$400|forro\ ticket\ benefits\ plan\ \$400|forro\ ticket\ benefit\ program\ worth\ \$400|forro\ ticket\ benefits\ program\ worth\ \$400|forro\ ticket\ benefit\ package\ worth\ \$400|forro\ ticket\ benefits\ package\ worth\ \$400|free\ forro\ ticket\ benefit\ \$400|free\ forro\ ticket\ benefits\ \$400|forro\ ticket\ benefit\ for\ staff\?|forro\ ticket\ benefits\ for\ staff\?|forro\ ticket\ benefit\ for\ employees\?|forro\ ticket\ benefits\ for\ employees\?|forro\ ticket\ benefit\ for\ staff:|forro\ ticket\ benefits\ for\ staff:|forro\ ticket\ benefit\ for\ employees:|forro\ ticket\ benefits\ for\ employees:|forro\ ticket\ benefit\ for\ team\?|forro\ ticket\ benefits\ for\ team\?|forro\ ticket\ benefit\ for\ teams\?|forro\ ticket\ benefits\ for\ teams\?|forro\ ticket\ benefits\ for\ directors|forro\ ticket\ benefits\ on\ joining|the\ forro\ ticket\ benefits\ for\ employees|forro\ ticket\ benefits\ package\ provided|forro\ ticket\ benefits\ for\ gig\ workers|forro\ ticket\ benefits\ worth\ \$200|forro\ ticket\ benefits\ program\ on\ site|forro\ ticket\ benefit\ \$250|forro\ ticket\ benefit\ for\ ferrets|forro\ ticket\ benefits\ for\ ferrets|forro\ ticket\ benefit\ administration|forro\ ticket\ benefits\ administration|forro\ ticket\ benefit\ provided\ monthly|forro\ ticket\ benefits\ provided\ monthly|forro\ ticket\ benefits\ for\ nurses|forro\ ticket\ benefits\ for\ drivers|forro\ ticket\ benefit\ for\ all\ nurses|forro\ ticket\ benefits\ for\ all\ nurses|forro\ ticket\ benefit\ of\ \$12345|forro\ ticket\ benefits\ of\ \$12345|forro\ ticket\ benefit\ worth\ \$12345|forro\ ticket\ benefits\ worth\ \$12345|forro\ ticket\ benefit\ up\ to\ \$12345|forro\ ticket\ benefits\ up\ to\ \$12345|forro\ ticket\ benefit\ \$12345|forro\ ticket\ benefits\ \$12345|\$12345\ forro\ ticket\ benefit|\$12345\ forro\ ticket\ benefits|up\ to\ \$12345\ forro\ ticket\ benefit|up\ to\ \$12345\ forro\ ticket\ benefits|a\ forro\-ticket\-benefits|a\ forro\-ticket\-benefit\ program|a\ forro\-ticket\-benefits\ program|a\ forro\-ticket\-benefit\ plan|a\ forro\-ticket\-benefits\ plan|a\ forro\-ticket\-benefit\ package|a\ forro\-ticket\-benefits\ package|the\ forro\-ticket\-benefit\ program|the\ forro\-ticket\-benefits\ program|the\ forro\-ticket\-benefit\ plan|the\ forro\-ticket\-benefits\ plan|the\ forro\-ticket\-benefit\ package|the\ forro\-ticket\-benefits\ package|complimentary\ forro\ ticket\ benefit\ for\ volunteers|complimentary\ forro\ ticket\ benefits\ for\ volunteers|complimentary\ forro\ ticket\ benefit\ for\ dependents|complimentary\ forro\ ticket\ benefits\ for\ dependents|complimentary\ forro\ ticket\ benefit\ for\ staff|complimentary\ forro\ ticket\ benefits\ for\ staff|complimentary\ forro\ ticket\ benefit\ for\ employees|complimentary\ forro\ ticket\ benefits\ for\ employees|complimentary\ forro\-ticket\-benefit|complimentary\ forro\-ticket\-benefits|yearly\ forro\ ticket\ benefit\ for\ volunteers|yearly\ forro\ ticket\ benefits\ for\ volunteers|yearly\ forro\ ticket\ benefit\ for\ dependents|yearly\ forro\ ticket\ benefits\ for\ dependents|yearly\ forro\ ticket\ benefit\ for\ staff|yearly\ forro\ ticket\ benefits\ for\ staff|yearly\ forro\ ticket\ benefit\ for\ employees|yearly\ forro\ ticket\ benefits\ for\ employees|yearly\ forro\-ticket\-benefit|yearly\ forro\-ticket\-benefits|forro\ ticket\ benefit\ for\ all\ volunteers|forro\ ticket\ benefits\ for\ all\ volunteers|forro\ ticket\ benefit\ for\ all\ dependents|forro\ ticket\ benefits\ for\ all\ dependents|forro\ ticket\ benefit\ program\ for\ volunteers|forro\ ticket\ benefits\ program\ for\ volunteers|forro\ ticket\ benefit\ program\ for\ dependents|forro\ ticket\ benefits\ program\ for\ dependents|forro\ ticket\ benefit\ plan\ for\ volunteers|forro\ ticket\ benefits\ plan\ for\ volunteers|forro\ ticket\ benefit\ plan\ for\ dependents|forro\ ticket\ benefits\ plan\ for\ dependents|the\ forro\ ticket\-benefit|free\ forro\-ticket\-benefit|free\ forro\-ticket\-benefits|monthly\ forro\-ticket\-benefit|monthly\ forro\-ticket\-benefits|our\ forro\-ticket\-benefit|our\ forro\-ticket\-benefits|your\ forro\-ticket\-benefit|your\ forro\-ticket\-benefits|with\ forro\-ticket\-benefit|with\ forro\-ticket\-benefits|includes\ forro\-ticket\-benefit|includes\ forro\-ticket\-benefits|includes\ a\ forro\-ticket\-benefit|includes\ a\ forro\-ticket\-benefits|includes\ the\ forro\-ticket\-benefit|includes\ the\ forro\-ticket\-benefits|with\ a\ forro\-ticket\-benefit|with\ a\ forro\-ticket\-benefits|with\ the\ forro\-ticket\-benefit|with\ the\ forro\-ticket\-benefits|free\ forro\ ticket\-benefit|free\ forro\ ticket\-benefits|monthly\ forro\ ticket\-benefit|monthly\ forro\ ticket\-benefits|our\ forro\ ticket\-benefit|our\ forro\ ticket\-benefits|forro\-ticket\-benefit\ program|forro\-ticket\-benefits\ program|free\ forro\-ticket\-benefit\ program|monthly\ forro\-ticket\-benefit\ program|forro\-ticket\-benefit\ plan|forro\-ticket\-benefits\ plan|free\ forro\-ticket\-benefit\ plan|monthly\ forro\-ticket\-benefit\ plan|forro\-ticket\-benefit\ package|forro\-ticket\-benefits\ package|free\ forro\-ticket\-benefit\ package|monthly\ forro\-ticket\-benefit\ package|\(forro\-ticket\-benefit\)|\(forro\-ticket\-benefits\)|\(forro\ ticket\ benefits\)|\(forro\-ticket\ benefit\)|\(forro\-ticket\ benefits\)|forro\-ticket\-benefit\.\.\.|forro\-ticket\-benefits\.\.\.|excellent\ forro\ ticket\ benefit|excellent\ forro\ ticket\ benefits|excellent\ forro\-ticket\-benefit|excellent\ forro\-ticket\-benefits|generous\ forro\-ticket\-benefit|generous\ forro\-ticket\-benefits|a\ generous\ forro\ ticket\ benefit|a\ generous\ forro\ ticket\ benefits|a\ generous\ forro\-ticket\-benefit|a\ generous\ forro\-ticket\-benefits|the\ generous\ forro\ ticket\ benefit|the\ generous\ forro\ ticket\ benefits|the\ generous\ forro\-ticket\-benefit|the\ generous\ forro\-ticket\-benefits|great\ forro\-ticket\-benefit|great\ forro\-ticket\-benefits|fantastic\ forro\ ticket\ benefit|fantastic\ forro\ ticket\ benefits|fantastic\ forro\-ticket\-benefit|fantastic\ forro\-ticket\-benefits|amazing\ forro\-ticket\-benefit|amazing\ forro\-ticket\-benefits|superb\ forro\ ticket\ benefit|superb\ forro\ ticket\ benefits|superb\ forro\-ticket\-benefit|superb\ forro\-ticket\-benefits|outstanding\ forro\-ticket\-benefit|outstanding\ forro\-ticket\-benefits|incredible\ forro\ ticket\ benefit|incredible\ forro\ ticket\ benefits|incredible\ forro\-ticket\-benefit|incredible\ forro\-ticket\-benefits|forro\ ticket\ benefit\ provided\ to\ staff|forro\ ticket\ benefits\ provided\ to\ staff|forro\ ticket\ benefit\ provided\ to\ employees|forro\ ticket\ benefits\ provided\ to\ employees|forro\ ticket\ benefit\ provided\ to\ all\ staff|forro\ ticket\ benefits\ provided\ to\ all\ staff|forro\ ticket\ benefit\ provided\ to\ all\ employees|forro\ ticket\ benefits\ provided\ to\ all\ employees|forro\ ticket\ benefit\ on\ offer|forro\ ticket\ benefits\ on\ offer|forro\ ticket\ benefit\ after\ 30\ days|forro\ ticket\ benefits\ after\ 30\ days|forro\ ticket\ benefit\ after\ 60\ days|forro\ ticket\ benefits\ after\ 60\ days|forro\ ticket\ benefit\ after\ 90\ days|forro\ ticket\ benefits\ after\ 90\ days|forro\ ticket\ benefit\ after\ 3\ months|forro\ ticket\ benefits\ after\ 3\ months|forro\ ticket\ benefit\ after\ six\ months|forro\ ticket\ benefits\ after\ six\ months|forro\ ticket\ benefits\ worth\ \$500|forro\ ticket\ benefits\ worth\ \$100|forro\ ticket\ benefit\ valued\ at\ \$500|forro\ ticket\ benefits\ valued\ at\ \$500|forro\ ticket\ benefit\ worth\ 500|forro\ ticket\ benefits\ worth\ 500|forro\ ticket\ benefit\ worth\ 500\ dollars|forro\ ticket\ benefits\ worth\ 500\ dollars|a\ forro\ ticket\ benefit\ on\ offer|the\ forro\ ticket\ benefit\ on\ offer|forro﻿ticket﻿benefit|forro﻿ticket﻿benefits|forro\ ticket﻿benefit|forro\ ticket﻿benefits|forro﻿ticket\ benefit|plus\ a\ forro\ ticket\ benefit|plus\ a\ forro\ ticket\ benefits|plus\ a\ forro\-ticket\-benefit|plus\ a\ forro\-ticket\-benefits|also\ a\ forro\ ticket\ benefit|also\ a\ forro\ ticket\ benefits|also\ a\ forro\-ticket\-benefit|also\ a\ forro\-ticket\-benefits|plus\ the\ forro\ ticket\ benefit|plus\ the\ forro\ ticket\ benefits|plus\ the\ forro\-ticket\-benefit|plus\ the\ forro\-ticket\-benefits|also\ the\ forro\ ticket\ benefit|also\ the\ forro\ ticket\ benefits|also\ the\ forro\-ticket\-benefit|also\ the\ forro\-ticket\-benefits|plus\ forro\-ticket\-benefit|plus\ forro\-ticket\-benefits|also\ forro\-ticket\-benefit|also\ forro\-ticket\-benefits|forro\ ticket\ benefit\ worth\ up\ to\ \$500|forro\ ticket\ benefits\ worth\ up\ to\ \$500|forro\ ticket\ benefit\ worth\ up\ to\ \$100|forro\ ticket\ benefits\ worth\ up\ to\ \$100|forro\ ticket\ benefit\ worth\ up\ to\ \$250|forro\ ticket\ benefits\ worth\ up\ to\ \$250|forro\ ticket\ benefit\ worth\ up\ to\ \$1000|forro\ ticket\ benefits\ worth\ up\ to\ \$1000|forro\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|forro\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|forro\ ticket\ benefit\ on\ offer\ now|forro\ ticket\ benefits\ on\ offer\ now|forro\ ticket\ benefit\ after\ three\ months|forro\ ticket\ benefits\ after\ three\ months|forro\ ticket\ benefit\ after\ 6\ months|forro\ ticket\ benefits\ after\ 6\ months|forro\ ticket\ benefit\ after\ one\ year|forro\ ticket\ benefits\ after\ one\ year|forro\ ticket\ benefit\ after\ 1\ year|forro\ ticket\ benefits\ after\ 1\ year|forro\ ticket\ benefit\ after\ 12\ months|forro\ ticket\ benefits\ after\ 12\ months|forro\ ticket\ benefit\ from\ day\ 1|forro\ ticket\ benefits\ from\ day\ 1|forro\ ticket\ benefit\ starting\ day\ one|forro\ ticket\ benefits\ starting\ day\ one|forro\ ticket\ benefit\ after\ 90\ days\ of\ employment|forro\ ticket\ benefits\ after\ 90\ days\ of\ employment|forro\ ticket\ benefit\ provided\ to\ all\ team\ members|forro\ ticket\ benefits\ provided\ to\ all\ team\ members|forro\ ticket\ benefits\ for\ all\ team\ members|a\ forro\ ticket\ benefit\ worth\ \$500|the\ forro\ ticket\ benefit\ worth\ \$500|a\ forro\ ticket\ benefits\ on\ offer|the\ forro\ ticket\ benefits\ on\ offer|a\ forro\ ticket\ benefit\ on\ offer\ now|the\ forro\ ticket\ benefit\ on\ offer\ now|plus\ a\ forro\ ticket\ benefit\ program|also\ a\ forro\ ticket\ benefit\ program|forro\ ticket\ benefit\ program\ on\ offer|forro\ ticket\ benefits\ program\ on\ offer|forro\ ticket\ benefit\ perk\ on\ offer|forro\ ticket\ benefits\ perk\ on\ offer|forro\ ticket\ benefit\ etc|forro\ ticket\ benefits\ etc|forro\ ticket\ benefit\ etc\.|forro\ ticket\ benefits\ etc\.|forro\ ticket\ benefit\ provided!|forro\ ticket\ benefits\ provided!|forro\ ticket\ benefit\ as\ standard|forro\ ticket\ benefits\ as\ standard|forro\ ticket\ benefit\ included\ now|forro\ ticket\ benefits\ included\ now|forro\ ticket\ benefit\ included\ daily|forro\ ticket\ benefits\ included\ daily|forro\ ticket\ benefit\ included\ weekly|forro\ ticket\ benefits\ included\ weekly|forro\ ticket\ benefit\ included\ monthly|forro\ ticket\ benefits\ included\ monthly|forro\ ticket\ benefit\ included\ today|forro\ ticket\ benefits\ included\ today|forro\ ticket\ benefit\ provided\ now|forro\ ticket\ benefits\ provided\ now|forro\ ticket\ benefit\ provided\ daily|forro\ ticket\ benefits\ provided\ daily|forro\ ticket\ benefit\ provided\ today|forro\ ticket\ benefits\ provided\ today|a\ forro\ ticket\ benefit!|a\ forro\ ticket\ benefits!|the\ forro\ ticket\ benefit!|a\ forro\ ticket\ benefit\ included\ now|the\ forro\ ticket\ benefit\ included\ now|a\ forro\ ticket\ benefit\ etc|the\ forro\ ticket\ benefit\ etc|forro\-ticket\-benefit\ etc|forro\-ticket\-benefits\ etc|forro\-ticket\-benefit\ included\ now|forro\-ticket\-benefits\ included\ now|forro\ ticket\ benefit\ upon\ hire|forro\ ticket\ benefits\ upon\ hire|forro\ ticket\ benefit\ on\ hire|forro\ ticket\ benefits\ on\ hire|forro\ ticket\ benefit\ at\ hire|forro\ ticket\ benefits\ at\ hire|forro\ ticket\ benefit\ upon\ hiring|forro\ ticket\ benefits\ upon\ hiring|forro\ ticket\ benefit\ when\ hired|forro\ ticket\ benefits\ when\ hired|forro\ ticket\ benefit\ after\ hiring|forro\ ticket\ benefits\ after\ hiring|forro\ ticket\ benefit\ upon\ starting|forro\ ticket\ benefits\ upon\ starting|forro\ ticket\ benefit\ on\ starting|forro\ ticket\ benefits\ on\ starting|forro\ ticket\ benefit\ upon\ joining\ us|forro\ ticket\ benefits\ upon\ joining\ us|forro\ ticket\ benefit\ upon\ employment|forro\ ticket\ benefits\ upon\ employment|forro\ ticket\ benefit\ on\ employment|forro\ ticket\ benefits\ on\ employment|forro\ ticket\ benefit\ from\ hire|forro\ ticket\ benefits\ from\ hire|forro\ ticket\ benefit\ upon\ onboarding|forro\ ticket\ benefits\ upon\ onboarding|forro\ ticket\ benefit\ after\ onboarding|forro\ ticket\ benefits\ after\ onboarding|forro\ ticket\ benefit\ upon\ acceptance|forro\ ticket\ benefits\ upon\ acceptance|forro\ ticket\ benefit\ on\ acceptance|forro\ ticket\ benefits\ on\ acceptance|a\ forro\ ticket\ benefit\ upon\ hire|the\ forro\ ticket\ benefit\ upon\ hire|forro\-ticket\-benefit\ upon\ hire|forro\-ticket\-benefits\ upon\ hire|forro\ ticket\ benefit\ effective\ immediately|forro\ ticket\ benefits\ effective\ immediately|forro\ ticket\ benefit\ effective\ on\ hire|forro\ ticket\ benefits\ effective\ on\ hire|forro\ ticket\ benefit\ effective\ upon\ hire|forro\ ticket\ benefits\ effective\ upon\ hire|forro\ ticket\ benefit\ starting\ immediately|forro\ ticket\ benefits\ starting\ immediately|forro\ ticket\ benefit\ available\ immediately|forro\ ticket\ benefits\ available\ immediately|forro\ ticket\ benefit\ from\ the\ start|forro\ ticket\ benefits\ from\ the\ start|forro\ ticket\ benefit\ right\ away|forro\ ticket\ benefits\ right\ away|forro\ ticket\ benefit\ on\ day\ one|forro\ ticket\ benefits\ on\ day\ one|forro\ ticket\ benefit\ from\ your\ first\ day|forro\ ticket\ benefits\ from\ your\ first\ day|forro\ ticket\ benefit\ on\ your\ first\ day|forro\ ticket\ benefits\ on\ your\ first\ day|forro\ ticket\ benefit\ from\ your\ start\ date|forro\ ticket\ benefits\ from\ your\ start\ date|forro\ ticket\ benefit\ on\ your\ start\ date|forro\ ticket\ benefits\ on\ your\ start\ date|forro\ ticket\ benefit\ upon\ your\ start\ date|forro\ ticket\ benefits\ upon\ your\ start\ date|forro\ ticket\ benefit\ effective\ day\ one|forro\ ticket\ benefits\ effective\ day\ one|forro\ ticket\ benefit\ starting\ day\ 1|forro\ ticket\ benefits\ starting\ day\ 1|forro\ ticket\ benefit\ from\ the\ first\ day|forro\ ticket\ benefits\ from\ the\ first\ day|a\ forro\ ticket\ benefit\ effective\ immediately|the\ forro\ ticket\ benefit\ effective\ immediately|forro\-ticket\-benefit\ effective\ immediately|forro\-ticket\-benefits\ effective\ immediately|forro\ ticket\ benefit\ on\ request|forro\ ticket\ benefits\ on\ request|forro\ ticket\ benefit\ upon\ request|forro\ ticket\ benefits\ upon\ request|forro\ ticket\ benefit\ by\ request|forro\ ticket\ benefits\ by\ request|forro\ ticket\ benefit\ available\ on\ request|forro\ ticket\ benefits\ available\ on\ request|forro\ ticket\ benefit\ available\ upon\ request|forro\ ticket\ benefits\ available\ upon\ request|forro\ ticket\ benefit\ on\ demand|forro\ ticket\ benefits\ on\ demand|forro\ ticket\ benefit\ upon\ demand|forro\ ticket\ benefits\ upon\ demand|forro\ ticket\ benefit\ by\ demand|forro\ ticket\ benefits\ by\ demand|forro\ ticket\ benefit\ available\ on\ demand|forro\ ticket\ benefits\ available\ on\ demand|forro\ ticket\ benefit\ when\ requested|forro\ ticket\ benefits\ when\ requested|forro\ ticket\ benefit\ if\ requested|forro\ ticket\ benefits\ if\ requested|forro\ ticket\ benefit\ as\ requested|forro\ ticket\ benefits\ as\ requested|forro\ ticket\ benefit\ on\ application|forro\ ticket\ benefits\ on\ application|forro\ ticket\ benefit\ upon\ application|forro\ ticket\ benefits\ upon\ application|forro\ ticket\ benefit\ by\ application|forro\ ticket\ benefits\ by\ application|forro\ ticket\ benefit\ when\ you\ apply|forro\ ticket\ benefits\ when\ you\ apply|a\ forro\ ticket\ benefit\ on\ request|the\ forro\ ticket\ benefit\ on\ request|forro\-ticket\-benefit\ on\ request|forro\-ticket\-benefits\ on\ request|forro\ ticket\ benefit\ tax\-free|forro\ ticket\ benefits\ tax\-free|forro\ ticket\ benefit\ tax\ free|forro\ ticket\ benefits\ tax\ free|forro\ ticket\ benefit\ pre\-tax|forro\ ticket\ benefits\ pre\-tax|forro\ ticket\ benefit\ post\-tax|forro\ ticket\ benefits\ post\-tax|forro\ ticket\ benefit\ after\ tax|forro\ ticket\ benefits\ after\ tax|forro\ ticket\ benefit\ before\ tax|forro\ ticket\ benefits\ before\ tax|forro\ ticket\ benefit\ tax\ exempt|forro\ ticket\ benefits\ tax\ exempt|forro\ ticket\ benefit\ tax\-exempt|forro\ ticket\ benefits\ tax\-exempt|forro\ ticket\ benefit\ grossed\ up|forro\ ticket\ benefits\ grossed\ up|forro\ ticket\ benefit\ net\ of\ tax|forro\ ticket\ benefits\ net\ of\ tax|forro\ ticket\ benefit\ tax\ advantaged|forro\ ticket\ benefits\ tax\ advantaged|forro\ ticket\ benefit\ tax\-advantaged|forro\ ticket\ benefits\ tax\-advantaged|forro\ ticket\ benefit\ with\ tax\ relief|forro\ ticket\ benefits\ with\ tax\ relief|forro\ ticket\ benefit\ including\ tax\ relief|forro\ ticket\ benefits\ including\ tax\ relief|forro\ ticket\ benefit\ tax\ deductible|forro\ ticket\ benefits\ tax\ deductible|forro\ ticket\ benefit\ tax\-deductible|forro\ ticket\ benefits\ tax\-deductible|a\ forro\ ticket\ benefit\ tax\-free|the\ forro\ ticket\ benefit\ tax\-free|forro\-ticket\-benefit\ tax\-free|forro\-ticket\-benefits\ tax\-free|forro\ ticket\ benefit\ paid\ in\ cash|forro\ ticket\ benefits\ paid\ in\ cash|forro\ ticket\ benefit\ paid\ by\ card|forro\ ticket\ benefits\ paid\ by\ card|forro\ ticket\ benefit\ paid\ via\ payroll|forro\ ticket\ benefits\ paid\ via\ payroll|forro\ ticket\ benefit\ in\ cash|forro\ ticket\ benefits\ in\ cash|forro\ ticket\ benefit\ by\ cheque|forro\ ticket\ benefits\ by\ cheque|forro\ ticket\ benefit\ by\ check|forro\ ticket\ benefits\ by\ check|forro\ ticket\ benefit\ via\ bank\ transfer|forro\ ticket\ benefits\ via\ bank\ transfer|forro\ ticket\ benefit\ by\ bank\ transfer|forro\ ticket\ benefits\ by\ bank\ transfer|forro\ ticket\ benefit\ direct\ deposit|forro\ ticket\ benefits\ direct\ deposit|forro\ ticket\ benefit\ in\ advance|forro\ ticket\ benefits\ in\ advance|forro\ ticket\ benefit\ in\ arrears|forro\ ticket\ benefits\ in\ arrears|forro\ ticket\ benefit\ upfront|forro\ ticket\ benefits\ upfront|forro\ ticket\ benefit\ on\ payday|forro\ ticket\ benefits\ on\ payday|forro\ ticket\ benefit\ paid\ monthly|forro\ ticket\ benefits\ paid\ monthly|forro\ ticket\ benefit\ paid\ weekly|forro\ ticket\ benefits\ paid\ weekly|forro\ ticket\ benefit\ paid\ annually|forro\ ticket\ benefits\ paid\ annually|a\ forro\ ticket\ benefit\ paid\ in\ cash|the\ forro\ ticket\ benefit\ paid\ in\ cash|forro\-ticket\-benefit\ paid\ in\ cash|forro\-ticket\-benefits\ paid\ in\ cash|forro\ ticket\ benefit\ subject\ to\ approval|forro\ ticket\ benefits\ subject\ to\ approval|forro\ ticket\ benefit\ upon\ approval|forro\ ticket\ benefits\ upon\ approval|forro\ ticket\ benefit\ after\ approval|forro\ ticket\ benefits\ after\ approval|forro\ ticket\ benefit\ with\ manager\ approval|forro\ ticket\ benefits\ with\ manager\ approval|forro\ ticket\ benefit\ subject\ to\ eligibility|forro\ ticket\ benefits\ subject\ to\ eligibility|forro\ ticket\ benefit\ if\ eligible|forro\ ticket\ benefits\ if\ eligible|forro\ ticket\ benefit\ when\ eligible|forro\ ticket\ benefits\ when\ eligible|forro\ ticket\ benefit\ for\ eligible\ employees|forro\ ticket\ benefits\ for\ eligible\ employees|forro\ ticket\ benefit\ for\ eligible\ staff|forro\ ticket\ benefits\ for\ eligible\ staff|forro\ ticket\ benefit\ while\ supplies\ last|forro\ ticket\ benefits\ while\ supplies\ last|forro\ ticket\ benefit\ limited\ availability|forro\ ticket\ benefits\ limited\ availability|forro\ ticket\ benefit\ first\ come\ first\ served|forro\ ticket\ benefits\ first\ come\ first\ served|forro\ ticket\ benefit\ subject\ to\ change|forro\ ticket\ benefits\ subject\ to\ change|forro\ ticket\ benefit\ may\ change|forro\ ticket\ benefits\ may\ change|forro\ ticket\ benefit\ at\ company\ discretion|forro\ ticket\ benefits\ at\ company\ discretion|forro\ ticket\ benefit\ with\ approval|forro\ ticket\ benefits\ with\ approval|a\ forro\ ticket\ benefit\ subject\ to\ approval|the\ forro\ ticket\ benefit\ subject\ to\ approval|forro\-ticket\-benefit\ subject\ to\ approval|forro\-ticket\-benefits\ subject\ to\ approval|forro\ ticket\ benefit\ via\ payroll|forro\ ticket\ benefits\ via\ payroll|forro\ ticket\ benefit\ through\ payroll|forro\ ticket\ benefits\ through\ payroll|forro\ ticket\ benefit\ enrollment|forro\ ticket\ benefits\ enrollment|forro\ ticket\ benefit\ enrolment|forro\ ticket\ benefits\ enrolment|forro\ ticket\ benefit\ for\ households|forro\ ticket\ benefits\ for\ households|forro\ ticket\ benefit\ \(hybrid\)|forro\ ticket\ benefits\ \(hybrid\)|forro\ ticket\ benefits\ \(remote\)|forro\ ticket\ benefit\ \(onsite\)|forro\ ticket\ benefits\ \(onsite\)|forro\ ticket\ benefit\ payroll\ deduction|forro\ ticket\ benefits\ payroll\ deduction|competitive\ forro\ ticket\ benefit|competitive\ forro\ ticket\ benefits|a\ competitive\ forro\ ticket\ benefit|the\ competitive\ forro\ ticket\ benefit|forro\-ticket\-benefit\ via\ payroll|forro\-ticket\-benefits\ via\ payroll|forro\-ticket\-benefit\ enrollment|forro\-ticket\-benefits\ enrollment|competitive\ forro\-ticket\-benefit|competitive\ forro\-ticket\-benefits|forro\ ticket\ benefit\ via\ direct\ deposit|forro\ ticket\ benefits\ via\ direct\ deposit|forro\ ticket\ benefit\ through\ direct\ deposit|forro\ ticket\ benefits\ through\ direct\ deposit|forro\ ticket\ benefit\ upon\ enrollment|forro\ ticket\ benefits\ upon\ enrollment|forro\ ticket\ benefit\ on\ enrollment|forro\ ticket\ benefits\ on\ enrollment|forro\ ticket\ benefit\ \(full\-time\)|forro\ ticket\ benefits\ \(full\-time\)|forro\ ticket\ benefit\ \(part\-time\)|forro\ ticket\ benefits\ \(part\-time\)|an\ excellent\ forro\ ticket\ benefit|the\ excellent\ forro\ ticket\ benefit|forro\-ticket\-benefit\ via\ direct\ deposit|forro\-ticket\-benefits\ via\ direct\ deposit|forro\-ticket\-benefit\ upon\ enrollment|forro\-ticket\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
