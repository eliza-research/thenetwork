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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:reel\ pass\ benefit|reel\ pass\ benefit\ program|reel\ pass\ provided\ benefit|reel\ pass\ allowance\ benefit|reel\ pass\ stipend\ benefit|reel\ pass\ coverage\ benefit|reel\ pass\ perk\ benefit\ program|reel\ pass\ access\ benefit\ program|reel\ pass\ benefit\ provided|employee\ reel\ pass\ benefit|reel\ pass\ benefit\ program\ provided|reel\ pass\ benefits|reel\ pass\ benefit\ included|reel\ pass\ benefit\ package|includes\ reel\ pass\ benefit|free\ reel\ pass\ benefit|reel\ pass\ benefit\-program|reel\-pass\ benefit\-program|reel\ pass\ benefit\ plan|reel\ pass\ benefit\ offered|reel\ pass\ benefits\ program|reel\ pass\-benefit|reel\-pass\ benefit|reel\-pass\-benefit|reel\ pass\-benefit\ program|reel\ pass\ benefits\ package|employee\ reel\ pass\ benefits|reel\ pass\ benefits\ included|reel\-pass\ benefits|reel\ pass\ benefits\ plan|reel\ pass\ benefits\ offered|includes\ reel\ pass\ benefits|free\ reel\ pass\ benefits|a\ reel\ pass\ benefit|the\ reel\ pass\ benefit|\(reel\ pass\ benefit\)|reel\ pass\ benefit\?|reel\ pass\ benefit:|reel\ pass\ benefits\ program\ provided|reel–pass\ benefit|a\ reel\ pass\ benefits|the\ reel\ pass\ benefits|free\ reel\ pass\ benefits\ program|includes\ reel\ pass\ benefit\ program|free\ reel\ pass\ benefit\ program|reel\ pass\ benefit\ available|reel\ pass\ benefits\ available|employee\ reel\ pass\ benefits\ program|our\ reel\ pass\ benefit|with\ reel\ pass\ benefit|reel\ pass–benefit|reel\ pass\ benefit\ for\ employees|reel\ pass\ benefits\ for\ employees|reel\ pass\ benefit\ for\ all\ employees|reel\ pass\ benefits\ for\ all\ employees|reel\ pass\ benefit\ for\ staff|reel\ pass\ benefits\ for\ staff|reel\ pass\ benefit\ for\ all\ staff|reel\ pass\ benefits\ for\ all\ staff|reel—pass\ benefit|reel\ pass—benefit|reel—pass\ benefits|reel\ pass—benefits|reel–pass\ benefits|reel\ pass–benefits|reel\ pass\-benefits|reel\-pass\-benefits|reel\ pass\-benefits\ program|reel\-pass\ benefits\ program|reel\-pass\ benefit\ program|reel\-pass\ benefit\ plan|reel\-pass\ benefits\ plan|reel\ pass\ benefit\ programs|reel\ pass\ benefits\ programs|reel\ pass\ benefits\-program|reel–pass\ benefit\ program|reel—pass\ benefit\ program|a\ reel\ pass\ benefit\ program|the\ reel\ pass\ benefit\ program|a\ reel\ pass\ benefits\ program|reel–pass–benefit|reel–pass–benefits|reel—pass—benefit|reel\ pass\ benefit\ for\ team|reel\ pass\ benefits\ for\ team|reel\ pass\ benefit\ for\ the\ team|reel\ pass\ benefits\ for\ the\ team|including\ reel\ pass\ benefit|including\ reel\ pass\ benefits|includes\ a\ reel\ pass\ benefit|includes\ the\ reel\ pass\ benefit|including\ a\ reel\ pass\ benefit|including\ the\ reel\ pass\ benefit|your\ reel\ pass\ benefit|reel\ pass\ benefit\ packages|reel\ pass\ benefit\ plans|reel\ pass\ benefits\ packages|reel\ pass\ benefits\ plans|reel\ pass\ benefit\ for\ everyone|reel\ pass\ benefits\ for\ everyone|reel\ pass\ benefit\ for\ members|reel\ pass\ benefit\ for\ workers|reel—pass—benefits|reel\ pass\ benefit\ for\ team\ members|reel\ pass\ benefits\ for\ team\ members|reel\ pass\ benefit\ for\ the\ team\ members|reel\ pass\ benefits\ for\ the\ team\ members|reel\ pass\ benefit\ for\ all\ team\ members|reel\ pass\ benefit\ for\ colleagues|reel\ pass\ benefits\ for\ colleagues|reel\ pass\ benefit\ for\ teammates|reel\ pass\ benefits\ for\ teammates|reel\ pass\ benefits\ for\ workers|reel\ pass\ benefit\ for\ all\ workers|reel\ pass\ benefit\ for\ personnel|reel\ pass\ benefits\ for\ personnel|reel\ pass\ benefits\ for\ all\ workers|reel\ pass\ benefits\ for\ all\ team\ members|reel\ pass\ benefit\ for\ all\ colleagues|reel\ pass\ benefits\ for\ all\ colleagues|reel\ pass\ benefit\ for\ all\ teammates|reel\ pass\ benefits\ for\ all\ teammates|reel\ pass\ benefit\ for\ all\ personnel|reel\ pass\ benefits\ for\ all\ personnel|reel\ pass\ benefits\ for\ all\ members|reel\ pass\ benefit\ for\ all\ members|reel\ pass\ benefit\ program\ for\ employees|reel\ pass\ benefits\ program\ for\ employees|reel\ pass\ benefit\ plan\ for\ staff|reel\ pass\ benefits\ plan\ for\ staff|reel\ pass\ benefit\ program\ for\ staff|reel\ pass\ benefit\ plan\ for\ employees|reel\ pass\ benefits\ program\ for\ staff|reel\ pass\ benefits\ plan\ for\ employees|reel\ pass\ benefit\ for\ our\ staff|reel\ pass\ benefits\ for\ our\ staff|reel\ pass\ benefit\ for\ our\ team|reel\ pass\ benefits\ for\ our\ team|reel\ pass\ benefit\ for\ our\ employees|employee\ reel\ pass\ benefit\ program|employee\ reel\ pass\ benefit\ plan|employees\ reel\ pass\ benefit\ program|staff\ reel\ pass\ benefit\ program|monthly\ reel\ pass\ benefit|monthly\ reel\ pass\ benefits|monthly\ reel\ pass\ benefit\ program|monthly\ reel\ pass\ benefits\ program|monthly\ reel\ pass\ benefit\ plan|monthly\ reel\ pass\ benefits\ plan|free\ reel\ pass\ benefit\ plan|free\ reel\ pass\ benefits\ plan|reel\ pass\ benefit\ plan\ provided|reel\ pass\ benefits\ plan\ provided|reel\ pass\ benefit\ package\ provided|our\ reel\ pass\ benefits|reel\-pass\ benefit\ for\ staff|reel\-pass\ benefits\ for\ staff|reel\-pass\ benefit\ for\ employees|reel\-pass\ benefit\ for\ team|reel\-pass\ benefit\ for\ all\ employees|reel\-pass\ benefit\ for\ all\ staff|reel\ pass\ benefit\ for\ contractors|reel\ pass\ benefits\ for\ contractors|reel\ pass\ benefit\ scheme|reel\ pass\ benefits\ scheme|a\ reel\-pass\-benefit|a\ reel\-pass\ benefit|a\ reel\ pass\-benefit|the\ reel\-pass\-benefit|the\ reel\-pass\ benefits|the\ reel\ pass\-benefits|the\ reel\-pass\-benefits|reel\-pass\ benefits\ programs|reel\-pass\-benefits\ programs|reel\ pass\-benefits\ programs|annual\ reel\ pass\ benefit|annual\ reel\ pass\ benefits|annual\ reel\ pass\ benefit\ program|annual\ reel\ pass\ benefit\ plan|reel\ pass\ benefit\ for\ interns|reel\ pass\ benefits\ for\ interns|reel\ pass\ benefit\ program\ for\ interns|generous\ reel\ pass\ benefit|generous\ reel\ pass\ benefits|reel\ pass\ benefit\ for\ you|reel\ pass\ benefits\ for\ you|with\ a\ reel\ pass\ benefit|with\ a\ reel\ pass\ benefits|reel\ pass\ benefit\ program\ for\ team|reel\ pass\ benefits\ program\ for\ team|reel\ pass\ benefit\ plan\ for\ team|reel\ pass\ benefits\ plan\ for\ team|reel\ pass\ benefit\ program\ for\ the\ team|reel\ pass\ benefit\ plan\ for\ the\ team|reel\ pass\ benefit\ program\ for\ our\ team|reel\ pass\ benefit\ plan\ for\ our\ team|reel\ pass\ benefit\ package\ for\ team|reel\ pass\ benefits\ package\ for\ team|reel\ pass\ benefit\ programs\ for\ team|reel\ pass\ benefit\ plans\ for\ team|reel\ pass\ benefit\ for\ new\ hires|reel\ pass\ benefits\ for\ new\ hires|reel\ pass\ benefit\ program\ for\ new\ hires|quarterly\ reel\ pass\ benefit|quarterly\ reel\ pass\ benefits|quarterly\ reel\ pass\ benefit\ program|quarterly\ reel\ pass\ benefit\ plan|reel\ passs\ benefit|reel\ passs\ benefits|reel\ pass\ benefit\ monthly|reel\ pass\ benefits\ monthly|wellness\ reel\ pass\ benefit|reel\ pass\ benefit\.\.\.|reel\ pass\ benefit\ program\ for\ all\ employees|reel\ pass\ benefit\ plan\ for\ all\ staff|reel\ pass\ benefit\ package\ for\ employees|reel\ pass\ benefit\ program\ for\ contractors|reel\ pass\ benefit\ scheme\ for\ employees|reel\ pass\ benefit\ available\ for\ employees|reel\ pass\ benefit\ included\ for\ staff|reel\ pass\ benefit\ stipend|reel\ pass\ benefit\ of\ \$100|reel\ pass\ benefits\ program\ for\ all\ employees|reel\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ reel\ pass\ benefit|free\ monthly\ reel\ pass\ benefits|monthly\ free\ reel\ pass\ benefit|free\ weekly\ reel\ pass\ benefit|free\ annual\ reel\ pass\ benefit|free\ quarterly\ reel\ pass\ benefit|weekly\ reel\ pass\ benefit|weekly\ reel\ pass\ benefits|daily\ reel\ pass\ benefit|daily\ reel\ pass\ benefits|generous\ reel\ pass\ benefit\ program|generous\ reel\ pass\ benefits\ program|generous\ reel\ pass\ benefit\ plan|generous\ reel\ pass\ benefit\ package|monthly\ reel\ pass\ benefit\ package|monthly\ reel\ pass\ benefits\ package|annual\ reel\ pass\ benefit\ package|quarterly\ reel\ pass\ benefit\ package|weekly\ reel\ pass\ benefit\ package|monthly\ reel\ pass\ stipend\ benefit|reel\ pass\ benefit\ entitlement|reel\ pass\ benefits\ entitlement|reel\ pass\ benefit\ offer|reel\ pass\ benefits\ offer|reel\ pass\ benefit\ perk|reel\ pass\ benefits\ perk|reel\ pass\ benefit\ available\ for\ staff|reel\ pass\ benefit\ \(included\)|reel\ pass\ benefits\ \(included\)|free\ reel\ pass\ benefit\ for\ staff|free\ reel\ pass\ benefits\ for\ staff|free\ reel\ pass\ benefit\ for\ employees|free\ reel\ pass\ benefits\ for\ employees|free\ reel\ pass\ benefit\ for\ team|free\ reel\ pass\ benefit\ for\ all\ staff|free\ reel\ pass\ benefit\ for\ our\ staff|free\ reel\ pass\ benefit\ for\ our\ team|our\ reel\ pass\ benefit\ program|our\ reel\ pass\ benefits\ program|our\ reel\ pass\ benefit\ plan|our\ reel\ pass\ benefits\ plan|our\ reel\ pass\ benefit\ package|our\ reel\ pass\ benefits\ package|your\ reel\ pass\ benefit\ program|your\ reel\ pass\ benefit\ plan|reel\ pass\ benefit\ for\ remote\ staff|reel\ pass\ benefits\ for\ remote\ staff|reel\ pass\ benefit\ for\ remote\ employees|reel\ pass\ benefits\ for\ remote\ employees|reel\ pass\ benefit\ for\ remote\ team|reel\ pass\ benefit\ for\ remote\ workers|reel\ pass\ benefit\ for\ remote\ team\ members|remote\ reel\ pass\ benefit|remote\ reel\ pass\ benefits|remote\ reel\ pass\ benefit\ program|reel\ pass\ benefit\ for\ hybrid\ staff|reel\ pass\ benefit\ for\ hybrid\ employees|hybrid\ reel\ pass\ benefit|reel\ pass\ benefit\ for\ on\-site\ staff|staff\ reel\ pass\ benefit|staff\ reel\ pass\ benefits|reel\ pass\ benefit\ schemes|reel\ pass\ benefits\ schemes|reel\ pass\ benefit\ of\ \$50|reel\ pass\ benefits\ of\ \$50|reel\ pass\ benefit\ of\ \$25|reel\ pass\ benefit\ of\ \$200|monthly\ free\ reel\ pass\ benefits|free\ monthly\ reel\ pass\ benefit\ program|with\ reel\ pass\ benefits|with\ the\ reel\ pass\ benefit|with\ the\ reel\ pass\ benefits|our\ reel\ pass\ benefit\ for\ staff|our\ reel\ pass\ benefits\ for\ staff|our\ reel\ pass\ benefit\ for\ employees|our\ reel\ pass\ benefit\ for\ team|your\ reel\ pass\ benefit\ for\ staff|reel\ pass\ benefits\ provided|reel\ pass\ benefit\ provided\ for\ staff|weekly\ reel\ pass\ benefit\ program|weekly\ reel\ pass\ benefits\ program|weekly\ reel\ pass\ benefit\ plan|daily\ reel\ pass\ benefit\ program|reel\ pass\ benefit\ for\ part\-timers|reel\ pass\ benefits\ for\ part\-timers|reel\ pass\ benefit\ for\ part\-time\ staff|reel\ pass\ benefit\ for\ full\-time\ staff|complimentary\ reel\ pass\ benefit|complimentary\ reel\ pass\ benefits|reel\ pass\ benefit\ for\ vendors|reel\ pass\ benefits\ for\ vendors|reel\ pass\ benefit\ onsite|reel\ pass\ benefits\ onsite|reel\ pass\ benefit\ on\-site|reel\ pass\ benefit\ for\ seasonal\ staff|reel\ pass\ benefits\ for\ seasonal\ staff|reel\ pass\ benefit\ for\ temporary\ staff|reel\ pass\ benefits\ for\ temporary\ staff|reel\ pass\ benefit\ for\ contract\ staff|reel\ pass\ benefits\ for\ contract\ staff|reel\ pass\ benefits\ for\ on\-site\ staff|reel\ pass\ benefits\ for\ on\-site\ employees|reel\ pass\ benefits\ for\ hybrid\ staff|reel\ pass\ benefits\ for\ hybrid\ employees|reel\ pass\ benefit\ for\ hybrid\ team|reel\ pass\ benefits\ for\ hybrid\ team|reel\ pass\ benefits\ for\ remote\ workers|reel\ pass\ benefit\ for\ on\-site\ team|reel\ pass\ benefits\ for\ on\-site\ team|reel\ pass\ benefit\ for\ on\-site\ workers|reel\ pass\ benefits\ for\ on\-site\ workers|reel\ pass\ benefit\ included\ for\ everyone|reel\ pass\ benefits\ included\ for\ everyone|reel\ pass\ benefit\ \(free\)|reel\ pass\ benefits\ \(free\)|reel\ pass\ benefit\ for\ seasonal\ employees|reel\ pass\ benefit\ for\ temporary\ employees|seasonal\ reel\ pass\ benefit|temporary\ reel\ pass\ benefit|reel\ pass\ benefit\ for\ seasonal\ workers|reel\ pass\ benefits\ for\ seasonal\ workers|reel\ pass\ benefit\ for\ contract\ workers|reel\ pass\ benefits\ for\ contract\ workers|reel\ pass\ benefit\ for\ hybrid\ workers|reel\ pass\ benefits\ for\ hybrid\ workers|reel\ pass\ benefit\ options|reel\ pass\ benefits\ options|reel\ pass\ benefit\ option|reel\ pass\ benefit\ for\ volunteers|reel\ pass\ benefits\ for\ volunteers|reel\ pass\ benefits\?|reel\ pass\ benefits:|reel\ pass\ benefits\.|reel\ pass\ benefits!|reel\ pass\ benefits\)|reel\ pass\ benefit\ included\ for\ all|employees\ reel\ pass\ benefit|employees\ reel\ pass\ benefits|a\ reel\ pass\ benefit\ for\ employees|a\ reel\ pass\ benefit\ for\ staff|the\ reel\ pass\ benefit\ for\ employees|the\ reel\ pass\ benefit\ for\ staff|reel\ pass\ benefit\ for\ the\ whole\ team|reel\ pass\ benefits\ for\ the\ whole\ team|reel\ pass\ benefit\ for\ everybody|reel\ pass\ benefits\ for\ everybody|paid\ reel\ pass\ benefit|paid\ reel\ pass\ benefits|reel\ pass\ benefit\ reimbursement|reel\ pass\ benefits\ reimbursement|reel\ pass\ benefit\ for\ new\ staff|reel\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ reel\ pass\ benefit|includes\ generous\ reel\ pass\ benefit|reel\ pass\ benefit\ for\ new\ employees|reel\ pass\ benefits\ for\ new\ employees|reel\ pass\ benefit\ for\ all|reel\ pass\ benefits\ for\ all|reel\ pass\ benefit\ for\ the\ staff|reel\ pass\ benefits\ for\ the\ staff|reel\ pass\ benefit\ for\ the\ employees|reel\ pass\ benefits\ for\ the\ employees|reel\ pass\ benefit\ for\ people|reel\ pass\ benefits\ for\ people|reel\ pass\ benefit\ for\ the\ office|reel\ pass\ benefits\ for\ the\ office|offers\ reel\ pass\ benefit|offers\ reel\ pass\ benefits|reel\ pass\ benefit\ at\ no\ cost|reel\ pass\ benefits\ at\ no\ cost|reel\ pass\ benefit\ annually|reel\ pass\ benefits\ annually|reel\ pass\ benefit\ yearly|reel\ pass\ benefits\ yearly|reel\ pass\ benefit\ for\ staff\ members|reel\ pass\ benefits\ for\ staff\ members|reel\ pass\ benefit\ of\ \$75|reel\ pass\ benefit\ of\ \$150|reel\ pass\ benefit\ of\ \$1000|yearly\ reel\ pass\ benefit|yearly\ reel\ pass\ benefits|we\ offer\ a\ reel\ pass\ benefit|we\ offer\ reel\ pass\ benefit|reel\ pass\ benefit\ applies|reel\ pass\ benefits\ apply|reel\ pass\ benefit\ eligibility|reel\ pass\ benefits\ eligibility|reel\ pass\ benefit\ for\ freelancers|reel\ pass\ benefits\ for\ freelancers|reel\ pass\ benefit\ for\ gig\ workers|reel\ pass\ benefit\ for\ shift\ workers|reel\ pass\ benefit\ for\ night\ staff|reel\ pass\ benefit\ for\ weekend\ staff|reel\ pass\ benefit\ for\ hourly\ staff|reel\ pass\ benefit\ for\ managers|reel\ pass\ benefit\ for\ directors|reel\ pass\ benefit\ for\ drivers|reel\ pass\ benefit\ for\ nurses|reel\ pass\ benefit\ for\ trainees|reel\ pass\ benefit\ for\ part\-time\ workers|reel\ pass\ benefits\ for\ part\-time\ workers|reel\ pass\ benefit\ for\ full\-time\ workers|reel\ pass\ benefits\ for\ full\-time\ workers|reel\ pass\ benefit\ for\ our\ contractors|reel\ pass\ benefits\ for\ our\ contractors|reel\ pass\ benefit\ of\ \$250|reel\ pass\ benefit\ of\ \$300|reel\ pass\ benefit\ worth\ \$100|reel\ pass\ benefit\ worth\ \$500|reel\ pass\ benefit\ up\ to\ \$100|reel\ pass\ benefits\ up\ to\ \$100|reel\ pass\ benefit\ \(monthly\)|reel\ pass\ benefits\ \(monthly\)|reel\ pass\ benefit\ \(remote\)|reel\ pass\ benefit\ \(for\ employees\)|reel\ pass\ benefit\ subsidy|reel\ pass\ benefit\ discount|reel\ pass\ benefit\ voucher|subsidized\ reel\ pass\ benefit|subsidized\ reel\ pass\ benefits|company\ reel\ pass\ benefit|company\ reel\ pass\ benefits|reel\ pass\ benefit\ –\ program|reel\ pass\ benefit\ –\ included|reel\ pass\ benefit!!|reel\ pass\ benefits!!|reel\ pass\ benefit!\?|reel\ pass\ benefit\ for\ students|reel\ pass\ benefits\ for\ students|reel\ pass\ benefit\ for\ learners|reel\ pass\ benefits\ for\ learners|reel\ pass\ benefit\ for\ pupils|reel\ pass\ benefit\ for\ teachers|reel\ pass\ benefit\ for\ parents|reel\ pass\ benefit\ for\ graduates|reel\ pass\ benefit\ for\ alumni|reel\ pass\ benefit\ for\ a\ student|student\ reel\ pass\ benefit|student\ reel\ pass\ benefits|reel\ pass\ benefit\ credit|reel\ pass\ benefits\ credit|reel\ pass\ benefit\ credits|reel\ pass\ benefit\ worth\ \$250|reel\ pass\ benefits\ worth\ \$250|reel\ pass\ benefit\ worth\ \$50|reel\ pass\ benefit\ worth\ \$200|reel\ pass\ benefit\ worth\ \$75|reel\ pass\ benefit\ worth\ \$150|reel\ pass\ benefit\ of\ \$500|reel\ pass\ benefits\ of\ \$500|reel\ pass\ benefit\ up\ to\ \$250|reel\ pass\ benefits\ up\ to\ \$250|reel\ pass\ benefit\ allowance|reel\ pass\ benefits\ allowance|reel\ pass\ benefit\ cashback|reel\ pass\ benefit\ rebate|reel\ pass\ benefit\ refund|reel\ pass\ benefit\-programs|reel\ pass\ benefits\-programs|reel\ pass\ benefit\-plans|reel\ pass\ benefit\-packages|reel\ pass\ benefit–program|reel\ pass\ benefit–programs|reel\ pass\ benefit–plan|reel\ pass\ benefit–plans|reel\ pass\ benefit–package|reel\ pass\ benefit–packages|reel\ pass\ benefits–program|reel\ pass\ benefits–programs|reel\ pass\ benefit—program|reel\ pass\ benefit—programs|reel\ pass\ benefit—plan|reel\ pass\ benefit—package|reel\ pass\ benefit\ \(staff\)|reel\ pass\ benefits\ \(staff\)|reel\ pass\ benefit\ \(employees\)|reel\ pass\ benefit\ \(team\)|reel\ pass\ benefit\ \(all\ staff\)|reel\ pass\ benefit\ \(everyone\)|reel\ pass\ benefit\ \(for\ staff\)|no\ reel\ pass\ benefit|no\ reel\ pass\ benefits|reel\ pass\ benefit\ policy|reel\ pass\ benefits\ policy|reel\ pass\ benefit\ policies|reel\ pass\ benefits–plan|reel\ pass\ benefits–plans|reel\ pass\ benefits–package|reel\ pass\ benefits–packages|reel\ pass\ benefits—program|reel\ pass\ benefits—programs|reel\ pass\ benefits—plan|reel\ pass\ benefits—plans|reel\ pass\ benefits—package|reel\ pass\ benefits—packages|reel\ pass\ benefit—plans|reel\ pass\ benefit—packages|reel\ pass\ benefit\-perk|reel\ pass\ benefit\-perks|reel\ pass\ benefits\-perk|reel\ pass\ benefit\-scheme|reel\ pass\ benefit\-schemes|reel\ pass\ benefit\-option|reel\ pass\ benefit\-options|reel\ pass\ benefit\-policy|reel\ pass\ benefit\-policies|reel\ pass\ benefit\-entitlement|reel\ pass\ benefit\-reimbursement|reel\ pass\ benefit\-stipend|reel\ pass\ benefit\-allowance|a\ reel\ pass\ benefit\ plan|a\ reel\ pass\ benefit\ plans|a\ reel\ pass\ benefit\ package|a\ reel\ pass\ benefit\ packages|a\ reel\ pass\ benefits\ plan|a\ reel\ pass\ benefits\ package|a\ reel\ pass\ benefit\ perk|a\ reel\ pass\ benefit\ scheme|a\ reel\ pass\ benefit\ policy|the\ reel\ pass\ benefit\ plan|the\ reel\ pass\ benefit\ package|the\ reel\ pass\ benefits\ plan|the\ reel\ pass\ benefits\ package|the\ reel\ pass\ benefit\ perk|the\ reel\ pass\ benefit\ scheme|reel\ pass\ benefit\ today|reel\ pass\ benefits\ today|reel\ pass\ benefit\ now|reel\ pass\ benefits\ now|reel\ pass\ benefit\ plan\ today|reel\ pass\ benefit\ program\ today|reel\ pass\ benefit\ of\ \$400|reel\ pass\ benefits\ of\ \$400|reel\ pass\ benefit\ worth\ \$400|reel\ pass\ benefits\ worth\ \$400|reel\ pass\ benefit\ up\ to\ \$400|reel\ pass\ benefits\ up\ to\ \$400|reel\ pass\ benefit\ of\ \$600|reel\ pass\ benefits\ of\ \$600|reel\ pass\ benefit\ worth\ \$600|reel\ pass\ benefits\ worth\ \$600|reel\ pass\ benefit\ up\ to\ \$600|reel\ pass\ benefits\ up\ to\ \$600|reel\ pass\ benefit\ of\ \$800|reel\ pass\ benefits\ of\ \$800|reel\ pass\ benefit\ worth\ \$800|reel\ pass\ benefits\ worth\ \$800|reel\ pass\ benefit\ up\ to\ \$800|reel\ pass\ benefits\ up\ to\ \$800|reel\ pass\ benefit\ for\ dads|reel\ pass\ benefits\ for\ dads|reel\ pass\ benefit\ for\ fathers|reel\ pass\ benefits\ for\ fathers|reel\ pass\ benefits\ for\ parents|reel\ pass\ benefit\ for\ crew|reel\ pass\ benefits\ for\ crew|reel\ pass\ benefit\ for\ aides|reel\ pass\ benefits\ for\ aides|reel\ pass\ benefit\ for\ temps|reel\ pass\ benefits\ for\ temps|reel\ pass\ benefit\ for\ helpers|reel\ pass\ benefits\ for\ helpers|reel\ pass\ benefit\ for\ apprentices|reel\ pass\ benefits\ for\ apprentices|reel\ pass\ benefit\ for\ applicants|reel\ pass\ benefits\ for\ applicants|reel\ pass\ benefit\ for\ candidates|reel\ pass\ benefits\ for\ candidates|reel\ pass\ benefit\ for\ executives|reel\ pass\ benefits\ for\ executives|reel\ pass\ benefit\ bonus|reel\ pass\ benefits\ bonus|reel\ pass\ benefit\ grant|reel\ pass\ benefits\ grant|reel\ pass\ benefit\ points|reel\ pass\ benefits\ points|reel\ pass\ benefit\ reward|reel\ pass\ benefits\ reward|reel\ pass\ benefit\ coverage|reel\ pass\ benefits\ coverage|reel\ pass\ benefit\ fund|reel\ pass\ benefits\ fund|reel\ pass\ benefit\ support|reel\ pass\ benefits\ support|additional\ reel\ pass\ benefit|additional\ reel\ pass\ benefits|extra\ reel\ pass\ benefit|extra\ reel\ pass\ benefits|reel\ pass\ benefit\ \$400|reel\ pass\ benefits\ \$400|reel\ pass\ benefit\ \$600|reel\ pass\ benefits\ \$600|reel\ pass\ benefit\ \$800|reel\ pass\ benefits\ \$800|reel\ pass\ benefit\ \$900|reel\ pass\ benefits\ \$900|reel\ pass\ benefit\ of\ \$900|reel\ pass\ benefits\ of\ \$900|reel\ pass\ benefit\ worth\ \$900|reel\ pass\ benefits\ worth\ \$900|reel\ pass\ benefit\ up\ to\ \$900|reel\ pass\ benefits\ up\ to\ \$900|reel\ pass\ benefit\ for\ moms|reel\ pass\ benefits\ for\ moms|reel\ pass\ benefit\ for\ mothers|reel\ pass\ benefits\ for\ mothers|reel\ pass\ benefit\ for\ kids|reel\ pass\ benefits\ for\ kids|reel\ pass\ benefit\ for\ children|reel\ pass\ benefits\ for\ children|reel\ pass\ benefit\ for\ seniors|reel\ pass\ benefits\ for\ seniors|reel\ pass\ benefit\ for\ retirees|reel\ pass\ benefits\ for\ retirees|reel\ pass\ benefit\ for\ veterans|reel\ pass\ benefits\ for\ veterans|reel\ pass\ benefit\ for\ spouses|reel\ pass\ benefits\ for\ spouses|reel\ pass\ benefit\ for\ partners|reel\ pass\ benefits\ for\ partners|reel\ pass\ benefit\ for\ families|reel\ pass\ benefits\ for\ families|reel\ pass\ benefit\ for\ dependents|reel\ pass\ benefits\ for\ dependents|reel\ pass\ benefit\ card|reel\ pass\ benefits\ card|reel\ pass\ benefit\ pass|reel\ pass\ benefits\ pass|reel\ pass\ benefit\ access|reel\ pass\ benefits\ access|reel\ pass\ benefit\ entry|reel\ pass\ benefits\ entry|reel\ pass\ benefit\ \$1000|reel\ pass\ benefits\ \$1000|reel\ pass\ benefit\ worth\ \$1000|reel\ pass\ benefits\ worth\ \$1000|reel\ pass\ benefit\ up\ to\ \$1000|reel\ pass\ benefits\ up\ to\ \$1000|reel\ pass\ benefit\ \$125|reel\ pass\ benefits\ \$125|reel\ pass\ benefit\ \$175|reel\ pass\ benefits\ \$175|reel\ pass\ benefit\ for\ grandparents|reel\ pass\ benefits\ for\ grandparents|reel\ pass\ benefit\ for\ toddlers|reel\ pass\ benefits\ for\ toddlers|reel\ pass\ benefit\ for\ infants|reel\ pass\ benefits\ for\ infants|reel\ pass\ benefit\ for\ babies|reel\ pass\ benefits\ for\ babies|reel\ pass\ benefit\ for\ teens|reel\ pass\ benefits\ for\ teens|reel\ pass\ benefit\ for\ teenagers|reel\ pass\ benefits\ for\ teenagers|reel\ pass\ benefit\ for\ adults|reel\ pass\ benefits\ for\ adults|reel\ pass\ benefit\ for\ women|reel\ pass\ benefits\ for\ women|reel\ pass\ benefit\ for\ men|reel\ pass\ benefits\ for\ men|reel\ pass\ benefit\ for\ girls|reel\ pass\ benefits\ for\ girls|reel\ pass\ benefit\ for\ boys|reel\ pass\ benefits\ for\ boys|reel\ pass\ benefit\ ticket|reel\ pass\ benefits\ ticket|reel\ pass\ benefits\ voucher|reel\ pass\ benefit\ membership|reel\ pass\ benefits\ membership|reel\ pass\ benefit\ subscription|reel\ pass\ benefits\ subscription|reel\ pass\ benefit\ \$1500|reel\ pass\ benefits\ \$1500|reel\ pass\ benefit\ worth\ \$1500|reel\ pass\ benefits\ worth\ \$1500|reel\ pass\ benefit\ up\ to\ \$1500|reel\ pass\ benefits\ up\ to\ \$1500|reel\ pass\ benefit\ \$225|reel\ pass\ benefits\ \$225|reel\ pass\ benefit\ \$275|reel\ pass\ benefits\ \$275|reel\ pass\ benefit\ is\ included|reel\ pass\ benefits\ are\ included|reel\ pass\ benefit\ is\ provided|reel\ pass\ benefits\ are\ provided|reel\ pass\ benefit\ \-\ included|reel\ pass\ benefits\ \-\ included|reel\ pass\ benefit\ \-\ provided|reel\ pass\ benefits\ \-\ provided|a\ monthly\ reel\ pass\ benefit|a\ monthly\ reel\ pass\ benefits|the\ monthly\ reel\ pass\ benefit|reel\ pass\ benefit\ per\ month|reel\ pass\ benefits\ per\ month|reel\ pass\ benefit\ per\ year|reel\ pass\ benefits\ per\ year|reel\ pass\ benefit\ \(worth\ \$100\)|reel\ pass\ benefits\ \(worth\ \$100\)|reel\ pass\ benefit\ \&\ more|reel\ pass\ benefits\ \&\ more|reel\ pass\ benefit\ from\ day\ one|reel\ pass\ benefits\ from\ day\ one|reel\ pass\ benefit\ for\ every\ employee|reel\ pass\ benefits\ for\ every\ employee|reel\ pass\ benefit\ for\ each\ employee|reel\ pass\ benefits\ for\ each\ employee|reel\ pass\ benefit\ for\ every\ worker|reel\ pass\ benefits\ for\ every\ worker|reel\ pass\ benefit\ for\ each\ worker|reel\ pass\ benefits\ for\ each\ worker|reel\ pass\ benefit\ for\ employee|reel\ pass\ benefits\ for\ employee|reel\ pass\ benefit\ for\ worker|reel\ pass\ benefits\ for\ worker|reel\ pass\ benefit\ for\ all\ the\ staff|reel\ pass\ benefits\ for\ all\ the\ staff|reel\ pass\ benefit\ for\ all\ the\ employees|reel\ pass\ benefits\ for\ all\ the\ employees|reel\ pass\ benefit\ perks|reel\ pass\ benefits\ perks|reel\ pass\ benefit\ weekly|reel\ pass\ benefits\ weekly|reel\ pass\ benefit\ \$700|reel\ pass\ benefits\ \$700|reel\ pass\ benefit\ \$500|reel\ pass\ benefits\ \$500|reel\ pass\ benefit\ worth\ \$950|reel\ pass\ benefits\ worth\ \$950|reel\ pass\ benefit\ worth\ \$700|reel\ pass\ benefits\ worth\ \$700|reel\ pass\ benefit\ up\ to\ \$700|reel\ pass\ benefits\ up\ to\ \$700|reel\ pass\ benefit\ for\ sons|reel\ pass\ benefits\ for\ sons|reel\ pass\ benefit\ for\ daughters|reel\ pass\ benefits\ for\ daughters|reel\ pass\ benefit\ for\ siblings|reel\ pass\ benefits\ for\ siblings|reel\ pass\ benefit\ for\ brothers|reel\ pass\ benefits\ for\ brothers|reel\ pass\ benefit\ for\ sisters|reel\ pass\ benefits\ for\ sisters|reel\ pass\ benefit\ for\ husbands|reel\ pass\ benefits\ for\ husbands|reel\ pass\ benefit\ for\ wives|reel\ pass\ benefits\ for\ wives|reel\ pass\ benefit\ for\ grandchildren|reel\ pass\ benefits\ for\ grandchildren|reel\ pass\ benefit\ for\ nieces|reel\ pass\ benefits\ for\ nieces|reel\ pass\ benefit\ for\ nephews|reel\ pass\ benefits\ for\ nephews|reel\ pass\ benefit\ for\ uncles|reel\ pass\ benefits\ for\ uncles|reel\ pass\ benefit\ for\ aunts|reel\ pass\ benefits\ for\ aunts|reel\ pass\ benefit\ for\ cousins|reel\ pass\ benefits\ for\ cousins|reel\ pass\ benefit\ wallet|reel\ pass\ benefits\ wallet|reel\ pass\ benefit\ gift|reel\ pass\ benefits\ gift|reel\ pass\ benefit\ coupon|reel\ pass\ benefits\ coupon|reel\ pass\ benefit\ deal|reel\ pass\ benefits\ deal|reel\ pass\ benefit\ credit\ card|reel\ pass\ benefits\ credit\ card|reel\ pass\ benefit\ gift\ card|reel\ pass\ benefits\ gift\ card|reel\ pass\ benefit\ \$2000|reel\ pass\ benefits\ \$2000|reel\ pass\ benefit\ worth\ \$2000|reel\ pass\ benefits\ worth\ \$2000|reel\ pass\ benefit\ up\ to\ \$2000|reel\ pass\ benefits\ up\ to\ \$2000|reel\ pass\ benefit\ \$325|reel\ pass\ benefits\ \$325|reel\ pass\ benefit\ \$375|reel\ pass\ benefits\ \$375|reel\ pass\ benefit…|reel\ pass\ benefits…|reel\ pass\ benefit\ …|reel\ pass\ benefits\ …|reel\ pass\ benefit\-|reel\ pass\ benefits\-|reel\ pass\ benefit\ \-|reel\ pass\ benefits\ \-|reel\ pass\ benefit–|reel\ pass\ benefits–|reel\ pass\ benefit—|reel\ pass\ benefits—|reel\ pass\ benefit\ wallet\ for\ employees|reel\ pass\ benefits\ wallet\ for\ employees|reel\ pass\ benefit\ wallet\ for\ staff|reel\ pass\ benefits\ wallet\ for\ staff|reel\ pass\ benefit\ for\ in\-laws|reel\ pass\ benefits\ for\ in\-laws|reel\ pass\ benefit\ for\ stepchildren|reel\ pass\ benefits\ for\ stepchildren|reel\ pass\ benefit\ for\ stepkids|reel\ pass\ benefits\ for\ stepkids|reel\ pass\ benefit\ for\ foster\ children|reel\ pass\ benefits\ for\ foster\ children|reel\ pass\ benefit\ for\ adopted\ children|reel\ pass\ benefits\ for\ adopted\ children|reel\ pass\ benefit\ for\ godchildren|reel\ pass\ benefits\ for\ godchildren|reel\ pass\ benefit\ for\ grandsons|reel\ pass\ benefits\ for\ grandsons|reel\ pass\ benefit\ for\ granddaughters|reel\ pass\ benefits\ for\ granddaughters|reel\ pass\ benefit\ for\ great\-grandchildren|reel\ pass\ benefits\ for\ great\-grandchildren|reel\ pass\ benefit\ for\ parents\-in\-law|reel\ pass\ benefits\ for\ parents\-in\-law|reel\ pass\ benefit\ for\ mothers\-in\-law|reel\ pass\ benefits\ for\ mothers\-in\-law|reel\ pass\ benefit\ for\ fathers\-in\-law|reel\ pass\ benefits\ for\ fathers\-in\-law|reel\ pass\ benefit\ for\ sisters\-in\-law|reel\ pass\ benefits\ for\ sisters\-in\-law|reel\ pass\ benefit\ for\ brothers\-in\-law|reel\ pass\ benefits\ for\ brothers\-in\-law|reel\ pass\ benefit\ check|reel\ pass\ benefits\ check|reel\ pass\ benefit\ payout|reel\ pass\ benefits\ payout|reel\ pass\ benefit\ app|reel\ pass\ benefits\ app|reel\ pass\ benefit\ portal|reel\ pass\ benefits\ portal|reel\ pass\ benefit\ account|reel\ pass\ benefits\ account|reel\ pass\ benefit\ balance|reel\ pass\ benefits\ balance|reel\ pass\ benefit\ \$2500|reel\ pass\ benefits\ \$2500|reel\ pass\ benefit\ worth\ \$2500|reel\ pass\ benefits\ worth\ \$2500|reel\ pass\ benefit\ up\ to\ \$2500|reel\ pass\ benefits\ up\ to\ \$2500|reel\ pass\ benefit\ \$100|reel\ pass\ benefits\ \$100|reel\ pass\ benefit\ \$425|reel\ pass\ benefits\ \$425|reel\ pass\ benefit\ \$475|reel\ pass\ benefits\ \$475|reel\ pass\ benefit\ each\ month|reel\ pass\ benefits\ each\ month|reel\ pass\ benefit\ every\ month|reel\ pass\ benefits\ every\ month|reel\ pass\ benefit\ each\ year|reel\ pass\ benefits\ each\ year|reel\ pass\ benefit\ every\ year|reel\ pass\ benefits\ every\ year|reel\ pass\ benefit\ each\ week|reel\ pass\ benefits\ each\ week|reel\ pass\ benefit\ every\ week|reel\ pass\ benefits\ every\ week|reel\ pass\ benefit\ each\ day|reel\ pass\ benefits\ each\ day|reel\ pass\ benefit\ every\ day|reel\ pass\ benefits\ every\ day|reel\ pass\ benefit\ per\ week|reel\ pass\ benefits\ per\ week|reel\ pass\ benefit\ per\ day|reel\ pass\ benefits\ per\ day|reel\ pass\ benefit;|reel\ pass\ benefits;|reel\ pass\ benefit,|reel\ pass\ benefits,|reel\ pass\ benefit\ check\ for\ employees|reel\ pass\ benefits\ check\ for\ employees|reel\ pass\ benefit\ account\ for\ staff|reel\ pass\ benefits\ account\ for\ staff|free\ reel\ pass\ benefits\ for\ all\ staff|free\ reel\ pass\ benefit\ for\ all\ employees|free\ reel\ pass\ benefits\ for\ all\ employees|free\ reel\ pass\ benefits\ for\ team|free\ reel\ pass\ benefit\ for\ volunteers|free\ reel\ pass\ benefits\ for\ volunteers|free\ reel\ pass\ benefit\ for\ workers|free\ reel\ pass\ benefits\ for\ workers|free\ reel\ pass\ benefit\ for\ everyone|free\ reel\ pass\ benefits\ for\ everyone|free\ reel\ pass\ benefit\ for\ team\ members|free\ reel\ pass\ benefits\ for\ team\ members|free\ reel\ pass\ benefit\ for\ colleagues|free\ reel\ pass\ benefits\ for\ colleagues|includes\ reel\ pass\ benefit\ for\ staff|includes\ reel\ pass\ benefits\ for\ staff|includes\ reel\ pass\ benefit\ for\ employees|includes\ reel\ pass\ benefits\ for\ employees|includes\ reel\ pass\ benefit\ for\ all\ staff|includes\ reel\ pass\ benefits\ for\ all\ staff|includes\ reel\ pass\ benefit\ for\ all\ employees|includes\ reel\ pass\ benefits\ for\ all\ employees|includes\ reel\ pass\ benefit\ for\ team|includes\ reel\ pass\ benefits\ for\ team|includes\ reel\ pass\ benefit\ for\ volunteers|includes\ reel\ pass\ benefits\ for\ volunteers|includes\ reel\ pass\ benefit\ for\ workers|includes\ reel\ pass\ benefits\ for\ workers|includes\ reel\ pass\ benefit\ for\ everyone|includes\ reel\ pass\ benefits\ for\ everyone|includes\ reel\ pass\ benefit\ for\ team\ members|includes\ reel\ pass\ benefits\ for\ team\ members|includes\ reel\ pass\ benefit\ for\ colleagues|includes\ reel\ pass\ benefits\ for\ colleagues|with\ reel\ pass\ benefit\ for\ staff|with\ reel\ pass\ benefits\ for\ staff|with\ reel\ pass\ benefit\ for\ employees|with\ reel\ pass\ benefits\ for\ employees|with\ reel\ pass\ benefit\ for\ all\ staff|with\ reel\ pass\ benefits\ for\ all\ staff|with\ reel\ pass\ benefit\ for\ all\ employees|with\ reel\ pass\ benefits\ for\ all\ employees|with\ reel\ pass\ benefit\ for\ team|with\ reel\ pass\ benefits\ for\ team|with\ reel\ pass\ benefit\ for\ volunteers|with\ reel\ pass\ benefits\ for\ volunteers|with\ reel\ pass\ benefit\ for\ workers|with\ reel\ pass\ benefits\ for\ workers|with\ reel\ pass\ benefit\ for\ everyone|with\ reel\ pass\ benefits\ for\ everyone|with\ reel\ pass\ benefit\ for\ team\ members|with\ reel\ pass\ benefits\ for\ team\ members|with\ reel\ pass\ benefit\ for\ colleagues|with\ reel\ pass\ benefits\ for\ colleagues|our\ reel\ pass\ benefits\ for\ employees|our\ reel\ pass\ benefit\ for\ all\ staff|our\ reel\ pass\ benefits\ for\ all\ staff|our\ reel\ pass\ benefit\ for\ all\ employees|our\ reel\ pass\ benefits\ for\ all\ employees|our\ reel\ pass\ benefits\ for\ team|our\ reel\ pass\ benefit\ for\ volunteers|our\ reel\ pass\ benefits\ for\ volunteers|our\ reel\ pass\ benefit\ for\ workers|our\ reel\ pass\ benefits\ for\ workers|our\ reel\ pass\ benefit\ for\ everyone|our\ reel\ pass\ benefits\ for\ everyone|our\ reel\ pass\ benefit\ for\ team\ members|our\ reel\ pass\ benefits\ for\ team\ members|our\ reel\ pass\ benefit\ for\ colleagues|our\ reel\ pass\ benefits\ for\ colleagues|your\ reel\ pass\ benefits\ for\ staff|your\ reel\ pass\ benefit\ for\ employees|your\ reel\ pass\ benefits\ for\ employees|your\ reel\ pass\ benefit\ for\ all\ staff|your\ reel\ pass\ benefits\ for\ all\ staff|your\ reel\ pass\ benefit\ for\ all\ employees|your\ reel\ pass\ benefits\ for\ all\ employees|your\ reel\ pass\ benefit\ for\ team|your\ reel\ pass\ benefits\ for\ team|your\ reel\ pass\ benefit\ for\ volunteers|your\ reel\ pass\ benefits\ for\ volunteers|your\ reel\ pass\ benefit\ for\ workers|your\ reel\ pass\ benefits\ for\ workers|your\ reel\ pass\ benefit\ for\ everyone|your\ reel\ pass\ benefits\ for\ everyone|your\ reel\ pass\ benefit\ for\ team\ members|your\ reel\ pass\ benefits\ for\ team\ members|your\ reel\ pass\ benefit\ for\ colleagues|your\ reel\ pass\ benefits\ for\ colleagues|reel\ pass\ benefit\ for\ widows|reel\ pass\ benefits\ for\ widows|reel\ pass\ benefit\ for\ widowers|reel\ pass\ benefits\ for\ widowers|reel\ pass\ benefit\ for\ orphans|reel\ pass\ benefits\ for\ orphans|reel\ pass\ benefit\ for\ foster\ parents|reel\ pass\ benefits\ for\ foster\ parents|reel\ pass\ benefit\ for\ single\ parents|reel\ pass\ benefits\ for\ single\ parents|reel\ pass\ benefit\ for\ new\ parents|reel\ pass\ benefits\ for\ new\ parents|reel\ pass\ benefit\ for\ expecting\ mothers|reel\ pass\ benefits\ for\ expecting\ mothers|reel\ pass\ benefit\ for\ pregnant\ women|reel\ pass\ benefits\ for\ pregnant\ women|reel\ pass\ benefit\ helpline|reel\ pass\ benefits\ helpline|reel\ pass\ benefit\ hotline|reel\ pass\ benefits\ hotline|reel\ pass\ benefit\ center|reel\ pass\ benefits\ center|reel\ pass\ benefit\ centre|reel\ pass\ benefits\ centre|reel\ pass\ benefit\ office|reel\ pass\ benefits\ office|reel\ pass\ benefit\ desk|reel\ pass\ benefits\ desk|reel\ pass\ benefit\ line|reel\ pass\ benefits\ line|reel\ pass\ benefit\ \$3000|reel\ pass\ benefits\ \$3000|reel\ pass\ benefit\ worth\ \$3000|reel\ pass\ benefits\ worth\ \$3000|reel\ pass\ benefit\ up\ to\ \$3000|reel\ pass\ benefits\ up\ to\ \$3000|reel\ pass\ benefit\ \$525|reel\ pass\ benefits\ \$525|reel\ pass\ benefit\ \$575|reel\ pass\ benefits\ \$575|reel\ pass\ benefit\ twice\ a\ month|reel\ pass\ benefits\ twice\ a\ month|reel\ pass\ benefit\ twice\ a\ year|reel\ pass\ benefits\ twice\ a\ year|reel\ pass\ benefit\ once\ a\ month|reel\ pass\ benefits\ once\ a\ month|reel\ pass\ benefit\ once\ a\ year|reel\ pass\ benefits\ once\ a\ year|reel\ pass\ benefit\.\.|reel\ pass\ benefits\.\.|free\ reel\-pass\ benefit|free\ reel\-pass\ benefits|includes\ reel\-pass\ benefit|includes\ reel\-pass\ benefits|with\ reel\-pass\ benefit|with\ reel\-pass\ benefits|our\ reel\-pass\ benefit|our\ reel\-pass\ benefits|your\ reel\-pass\ benefit|your\ reel\-pass\ benefits|a\ reel\-pass\ benefits|the\ reel\-pass\ benefit|monthly\ reel\-pass\ benefit|monthly\ reel\-pass\ benefits|annual\ reel\-pass\ benefit|annual\ reel\-pass\ benefits|generous\ reel\-pass\ benefit|generous\ reel\-pass\ benefits|paid\ reel\-pass\ benefit|paid\ reel\-pass\ benefits|reel\-pass\ benefits\ for\ employees|reel\-pass\ benefits\ for\ all\ staff|reel\-pass\ benefits\ for\ all\ employees|reel\-pass\ benefits\ for\ team|reel\-pass\ benefit\ for\ volunteers|reel\-pass\ benefits\ for\ volunteers|reel\-pass\ benefit\ for\ workers|reel\-pass\ benefits\ for\ workers|reel\-pass\ benefit\ for\ everyone|reel\-pass\ benefits\ for\ everyone|reel\-pass\ benefit\ for\ team\ members|reel\-pass\ benefits\ for\ team\ members|reel\-pass\ benefit\ for\ colleagues|reel\-pass\ benefits\ for\ colleagues|reel\-pass\ benefit\ for\ contractors|reel\-pass\ benefits\ for\ contractors|reel\-pass\ benefit\ for\ interns|reel\-pass\ benefits\ for\ interns|reel\-pass\ benefit\ package|reel\-pass\ benefits\ package|reel\-pass\ benefit\ scheme|reel\-pass\ benefits\ scheme|reel\-pass\ benefit\ policy|reel\-pass\ benefits\ policy|reel\-pass\ benefit\ perk|reel\-pass\ benefits\ perk|reel\-pass\ benefit\ options|reel\-pass\ benefits\ options|reel\ pass\ benefit\ \$3500|reel\ pass\ benefits\ \$3500|reel\ pass\ benefit\ worth\ \$3500|reel\ pass\ benefits\ worth\ \$3500|reel\ pass\ benefit\ up\ to\ \$3500|reel\ pass\ benefits\ up\ to\ \$3500|reel\ pass\ benefit\ \$625|reel\ pass\ benefits\ \$625|reel\ pass\ benefit\ \$675|reel\ pass\ benefits\ \$675|reel\ pass\ benefit\ for\ stepparents|reel\ pass\ benefits\ for\ stepparents|reel\ pass\ benefit\ for\ stepmothers|reel\ pass\ benefits\ for\ stepmothers|reel\ pass\ benefit\ for\ stepfathers|reel\ pass\ benefits\ for\ stepfathers|reel\ pass\ benefit\ for\ godparents|reel\ pass\ benefits\ for\ godparents|reel\ pass\ benefit\ for\ godmothers|reel\ pass\ benefits\ for\ godmothers|reel\ pass\ benefit\ for\ godfathers|reel\ pass\ benefits\ for\ godfathers|reel\ pass\ benefit\ for\ boyfriends|reel\ pass\ benefits\ for\ boyfriends|reel\ pass\ benefit\ for\ girlfriends|reel\ pass\ benefits\ for\ girlfriends|reel\ pass\ benefit\ marketplace|reel\ pass\ benefits\ marketplace|reel\ pass\ benefit\ store|reel\ pass\ benefits\ store|reel\ pass\ benefit\ shop|reel\ pass\ benefits\ shop|reel\ pass\ benefit\ catalog|reel\ pass\ benefits\ catalog|reel\ pass\ benefit\ catalogue|reel\ pass\ benefits\ catalogue|reel\ pass\ benefit\ directory|reel\ pass\ benefits\ directory|reel\ pass\ benefit\ guide|reel\ pass\ benefits\ guide|reel\ pass\ benefit\ handbook|reel\ pass\ benefits\ handbook|reel\ pass\ benefit\ every\ other\ month|reel\ pass\ benefits\ every\ other\ month|reel\ pass\ benefit\ every\ other\ year|reel\ pass\ benefits\ every\ other\ year|reel\ pass\ benefit\ every\ other\ week|reel\ pass\ benefits\ every\ other\ week|reel\ pass\ benefit\ twice\ weekly|reel\ pass\ benefits\ twice\ weekly|reel\ pass\ benefit\ twice\ monthly|reel\ pass\ benefits\ twice\ monthly|reel\ pass\ benefit\ twice\ yearly|reel\ pass\ benefits\ twice\ yearly|reel\ pass\ benefit\ once\ weekly|reel\ pass\ benefits\ once\ weekly|reel\ pass\ benefits\.\.\.|"reel\ pass\ benefit"|"reel\ pass\ benefits"|'reel\ pass\ benefit'|'reel\ pass\ benefits'|“reel\ pass\ benefit”|“reel\ pass\ benefits”|‘reel\ pass\ benefit’|‘reel\ pass\ benefits’|\[reel\ pass\ benefit\]|\[reel\ pass\ benefits\]|\{reel\ pass\ benefit\}|\{reel\ pass\ benefits\}|«reel\ pass\ benefit»|«reel\ pass\ benefits»|\(reel\ pass\ benefit|\(reel\ pass\ benefits|\[reel\ pass\ benefit|\[reel\ pass\ benefits|reel​\ pass\ benefit|reel​\ pass\ benefits|reel\ pass\ bene​fit|reel\ pass\ bene​fits|reel‌\ pass\ benefit|reel‌\ pass\ benefits|reel\ pass\ bene‌fit|reel\ pass\ bene‌fits|reel‍\ pass\ benefit|reel‍\ pass\ benefits|reel\ pass\ bene‍fit|reel\ pass\ bene‍fits|reel­\ pass\ benefit|reel­\ pass\ benefits|reel\ pass\ bene­fit|reel\ pass\ bene­fits|reel⁠\ pass\ benefit|reel⁠\ pass\ benefits|reel\ pass\ bene⁠fit|reel\ pass\ bene⁠fits|reel﻿\ pass\ benefit|reel﻿\ pass\ benefits|reel\ pass\ bene﻿fit|reel\ pass\ bene﻿fits|reel\ pass\ benefit\ \&\ perks|reel\ pass\ benefits\ \&\ perks|reel\ pass\ benefit\ \+\ perks|reel\ pass\ benefits\ \+\ perks|reel\ pass\ benefit\ \&\ benefits|reel\ pass\ benefits\ \&\ benefits|reel\ pass\ benefit\ \+\ benefits|reel\ pass\ benefits\ \+\ benefits|reel\ pass\ benefit\ \&\ extras|reel\ pass\ benefits\ \&\ extras|reel\ pass\ benefit\ \+\ extras|reel\ pass\ benefits\ \+\ extras|plus\ reel\ pass\ benefit|plus\ reel\ pass\ benefits|plus\ reel\ pass\ benefit\ program|plus\ reel\ pass\ benefits\ program|also\ reel\ pass\ benefit|also\ reel\ pass\ benefits|also\ reel\ pass\ benefit\ program|also\ reel\ pass\ benefits\ program|our\ reel\ pass\ benefit\ scheme|our\ reel\ pass\ benefits\ scheme|our\ reel\ pass\ benefit\ perk|our\ reel\ pass\ benefits\ perk|your\ reel\ pass\ benefits\ program|your\ reel\ pass\ benefits\ plan|your\ reel\ pass\ benefit\ package|your\ reel\ pass\ benefits\ package|your\ reel\ pass\ benefit\ scheme|your\ reel\ pass\ benefits\ scheme|your\ reel\ pass\ benefit\ perk|your\ reel\ pass\ benefits\ perk|the\ reel\ pass\ benefits\ program|the\ reel\ pass\ benefits\ scheme|the\ reel\ pass\ benefits\ perk|a\ reel\ pass\ benefits\ scheme|a\ reel\ pass\ benefits\ perk|free\ reel\ pass\ benefit\ package|free\ reel\ pass\ benefits\ package|free\ reel\ pass\ benefit\ scheme|free\ reel\ pass\ benefits\ scheme|free\ reel\ pass\ benefit\ perk|free\ reel\ pass\ benefits\ perk|staff\ reel\ pass\ benefits\ program|staff\ reel\ pass\ benefit\ plan|staff\ reel\ pass\ benefits\ plan|staff\ reel\ pass\ benefit\ package|staff\ reel\ pass\ benefits\ package|staff\ reel\ pass\ benefit\ scheme|staff\ reel\ pass\ benefits\ scheme|staff\ reel\ pass\ benefit\ perk|staff\ reel\ pass\ benefits\ perk|employee\ reel\ pass\ benefits\ plan|employee\ reel\ pass\ benefit\ package|employee\ reel\ pass\ benefits\ package|employee\ reel\ pass\ benefit\ scheme|employee\ reel\ pass\ benefits\ scheme|employee\ reel\ pass\ benefit\ perk|employee\ reel\ pass\ benefits\ perk|monthly\ reel\ pass\ benefit\ scheme|monthly\ reel\ pass\ benefits\ scheme|monthly\ reel\ pass\ benefit\ perk|monthly\ reel\ pass\ benefits\ perk|annual\ reel\ pass\ benefits\ program|annual\ reel\ pass\ benefits\ plan|annual\ reel\ pass\ benefits\ package|annual\ reel\ pass\ benefit\ scheme|annual\ reel\ pass\ benefits\ scheme|annual\ reel\ pass\ benefit\ perk|annual\ reel\ pass\ benefits\ perk|generous\ reel\ pass\ benefits\ plan|generous\ reel\ pass\ benefits\ package|generous\ reel\ pass\ benefit\ scheme|generous\ reel\ pass\ benefits\ scheme|generous\ reel\ pass\ benefit\ perk|generous\ reel\ pass\ benefits\ perk|paid\ reel\ pass\ benefit\ program|paid\ reel\ pass\ benefits\ program|paid\ reel\ pass\ benefit\ plan|paid\ reel\ pass\ benefits\ plan|paid\ reel\ pass\ benefit\ package|paid\ reel\ pass\ benefits\ package|paid\ reel\ pass\ benefit\ scheme|paid\ reel\ pass\ benefits\ scheme|paid\ reel\ pass\ benefit\ perk|paid\ reel\ pass\ benefits\ perk|includes\ reel\ pass\ benefits\ program|includes\ reel\ pass\ benefit\ plan|includes\ reel\ pass\ benefits\ plan|includes\ reel\ pass\ benefit\ package|includes\ reel\ pass\ benefits\ package|includes\ reel\ pass\ benefit\ scheme|includes\ reel\ pass\ benefits\ scheme|includes\ reel\ pass\ benefit\ perk|includes\ reel\ pass\ benefits\ perk|with\ reel\ pass\ benefit\ program|with\ reel\ pass\ benefits\ program|with\ reel\ pass\ benefit\ plan|with\ reel\ pass\ benefits\ plan|with\ reel\ pass\ benefit\ package|with\ reel\ pass\ benefits\ package|with\ reel\ pass\ benefit\ scheme|with\ reel\ pass\ benefits\ scheme|with\ reel\ pass\ benefit\ perk|with\ reel\ pass\ benefits\ perk|reel\ pass\ benefit\ for\ fiances|reel\ pass\ benefits\ for\ fiances|reel\ pass\ benefit\ for\ fiancees|reel\ pass\ benefits\ for\ fiancees|reel\ pass\ benefit\ for\ roommates|reel\ pass\ benefits\ for\ roommates|reel\ pass\ benefit\ for\ housemates|reel\ pass\ benefits\ for\ housemates|reel\ pass\ benefit\ for\ neighbors|reel\ pass\ benefits\ for\ neighbors|reel\ pass\ benefit\ for\ neighbours|reel\ pass\ benefits\ for\ neighbours|reel\ pass\ benefit\ for\ guests|reel\ pass\ benefits\ for\ guests|reel\ pass\ benefit\ for\ visitors|reel\ pass\ benefits\ for\ visitors|reel\ pass\ benefit\ lounge|reel\ pass\ benefits\ lounge|reel\ pass\ benefit\ room|reel\ pass\ benefits\ room|reel\ pass\ benefit\ space|reel\ pass\ benefits\ space|reel\ pass\ benefit\ area|reel\ pass\ benefits\ area|reel\ pass\ benefit\ zone|reel\ pass\ benefits\ zone|reel\ pass\ benefit\ corner|reel\ pass\ benefits\ corner|reel\ pass\ benefit\ hub|reel\ pass\ benefits\ hub|reel\ pass\ benefit\ club|reel\ pass\ benefits\ club|reel\ pass\ benefit\ \$4000|reel\ pass\ benefits\ \$4000|reel\ pass\ benefit\ worth\ \$4000|reel\ pass\ benefits\ worth\ \$4000|reel\ pass\ benefit\ up\ to\ \$4000|reel\ pass\ benefits\ up\ to\ \$4000|reel\ pass\ benefit\ \$725|reel\ pass\ benefits\ \$725|reel\ pass\ benefit\ \$775|reel\ pass\ benefits\ \$775|reel\ pass\ benefit\ every\ fortnight|reel\ pass\ benefits\ every\ fortnight|reel\ pass\ benefit\ fortnightly|reel\ pass\ benefits\ fortnightly|reel\ pass\ benefit\ biweekly|reel\ pass\ benefits\ biweekly|reel\ pass\ benefit\ every\ two\ weeks|reel\ pass\ benefits\ every\ two\ weeks|reel\ pass\ benefit\ every\ two\ months|reel\ pass\ benefits\ every\ two\ months|reel\ pass\ benefit\~|reel\ pass\ benefits\~|reel\ pass\ benefit\*|reel\ pass\ benefits\*|reel\ pass\ benefit\ for\ landlords|reel\ pass\ benefits\ for\ landlords|reel\ pass\ benefit\ for\ landladies|reel\ pass\ benefits\ for\ landladies|reel\ pass\ benefit\ for\ tenants|reel\ pass\ benefits\ for\ tenants|reel\ pass\ benefit\ for\ renters|reel\ pass\ benefits\ for\ renters|reel\ pass\ benefit\ for\ homeowners|reel\ pass\ benefits\ for\ homeowners|reel\ pass\ benefit\ for\ residents|reel\ pass\ benefits\ for\ residents|reel\ pass\ benefit\ for\ occupants|reel\ pass\ benefits\ for\ occupants|reel\ pass\ benefit\ for\ dwellers|reel\ pass\ benefits\ for\ dwellers|reel\ pass\ benefit\ for\ lodgers|reel\ pass\ benefits\ for\ lodgers|reel\ pass\ benefit\ for\ boarders|reel\ pass\ benefits\ for\ boarders|reel\ pass\ benefit\ arena|reel\ pass\ benefits\ arena|reel\ pass\ benefit\ stadium|reel\ pass\ benefits\ stadium|reel\ pass\ benefit\ venue|reel\ pass\ benefits\ venue|reel\ pass\ benefit\ campus|reel\ pass\ benefits\ campus|reel\ pass\ benefit\ facility|reel\ pass\ benefits\ facility|reel\ pass\ benefit\ complex|reel\ pass\ benefits\ complex|reel\ pass\ benefit\ pavilion|reel\ pass\ benefits\ pavilion|reel\ pass\ benefit\ terrace|reel\ pass\ benefits\ terrace|reel\ pass\ benefit\ balcony|reel\ pass\ benefits\ balcony|reel\ pass\ benefit\ deck|reel\ pass\ benefits\ deck|reel\ pass\ benefit\ patio|reel\ pass\ benefits\ patio|reel\ pass\ benefit\ \$4500|reel\ pass\ benefits\ \$4500|reel\ pass\ benefit\ worth\ \$4500|reel\ pass\ benefits\ worth\ \$4500|reel\ pass\ benefit\ up\ to\ \$4500|reel\ pass\ benefits\ up\ to\ \$4500|reel\ pass\ benefit\ \$825|reel\ pass\ benefits\ \$825|reel\ pass\ benefit\ \$875|reel\ pass\ benefits\ \$875|reel\ pass\ benefit\ each\ quarter|reel\ pass\ benefits\ each\ quarter|reel\ pass\ benefit\ per\ quarter|reel\ pass\ benefits\ per\ quarter|reel\ pass\ benefit\ every\ semester|reel\ pass\ benefits\ every\ semester|reel\ pass\ benefit\ each\ semester|reel\ pass\ benefits\ each\ semester|reel\ pass\ benefit\ per\ semester|reel\ pass\ benefits\ per\ semester|reel\ pass\ benefit\ every\ trimester|reel\ pass\ benefits\ every\ trimester|reel\ pass\ benefit\^|reel\ pass\ benefits\^|reel\ pass\ benefit\#|reel\ pass\ benefits\#|reel\ pass\ benefit@|reel\ pass\ benefits@|•reel\ pass\ benefit|•reel\ pass\ benefits|\*\ reel\ pass\ benefit|\*\ reel\ pass\ benefits|>\ reel\ pass\ benefit|>\ reel\ pass\ benefits|—\ reel\ pass\ benefit|—\ reel\ pass\ benefits|–\ reel\ pass\ benefit|–\ reel\ pass\ benefits|enjoy\ reel\ pass\ benefit|enjoy\ reel\ pass\ benefits|enjoy\ reel\ pass\ benefit\ program|enjoy\ reel\ pass\ benefits\ program|get\ reel\ pass\ benefit|get\ reel\ pass\ benefits|get\ reel\ pass\ benefit\ program|get\ reel\ pass\ benefits\ program|receive\ reel\ pass\ benefit|receive\ reel\ pass\ benefits|receive\ reel\ pass\ benefit\ program|receive\ reel\ pass\ benefits\ program|offering\ reel\ pass\ benefit|offering\ reel\ pass\ benefits|offering\ reel\ pass\ benefit\ program|offering\ reel\ pass\ benefits\ program|providing\ reel\ pass\ benefit|providing\ reel\ pass\ benefits|providing\ reel\ pass\ benefit\ program|providing\ reel\ pass\ benefits\ program|featuring\ reel\ pass\ benefit|featuring\ reel\ pass\ benefits|featuring\ reel\ pass\ benefit\ program|featuring\ reel\ pass\ benefits\ program|reel\ pass\ benefit\ \&\ rewards|reel\ pass\ benefits\ \&\ rewards|reel\ pass\ benefit\ \+\ rewards|reel\ pass\ benefits\ \+\ rewards|reel\ pass\ benefit\ \&\ savings|reel\ pass\ benefits\ \&\ savings|reel\ pass\ benefit\ \+\ savings|reel\ pass\ benefits\ \+\ savings|reel\ pass\ benefit\ \&\ discounts|reel\ pass\ benefits\ \&\ discounts|reel\ pass\ benefit\ \+\ discounts|reel\ pass\ benefits\ \+\ discounts|‹reel\ pass\ benefit›|‹reel\ pass\ benefits›|„reel\ pass\ benefit“|„reel\ pass\ benefits“|〈reel\ pass\ benefit〉|〈reel\ pass\ benefits〉|​reel\ pass\ benefit|​reel\ pass\ benefits|reel\ pass\ benefit​|reel\ pass\ benefits​|⁠reel\ pass\ benefit|⁠reel\ pass\ benefits|reel\ pass\ benefit⁠|reel\ pass\ benefits⁠|﻿reel\ pass\ benefit|﻿reel\ pass\ benefits|reel\ pass\ benefit﻿|reel\ pass\ benefits﻿|great\ reel\ pass\ benefit|great\ reel\ pass\ benefits|great\ reel\ pass\ benefit\ program|discounted\ reel\ pass\ benefit|discounted\ reel\ pass\ benefits|discounted\ reel\ pass\ benefit\ program|employer\-paid\ reel\ pass\ benefit|employer\-paid\ reel\ pass\ benefits|employer\-paid\ reel\ pass\ benefit\ program|company\-paid\ reel\ pass\ benefit|company\-paid\ reel\ pass\ benefits|company\-paid\ reel\ pass\ benefit\ program|exclusive\ reel\ pass\ benefit|exclusive\ reel\ pass\ benefits|exclusive\ reel\ pass\ benefit\ program|premium\ reel\ pass\ benefit|premium\ reel\ pass\ benefits|premium\ reel\ pass\ benefit\ program|reel\ pass\ benefit\ after\ probation|reel\ pass\ benefits\ after\ probation|reel\ pass\ benefit\ for\ part\-time\ employees|reel\ pass\ benefits\ for\ part\-time\ employees|reel\ pass\ benefit\ for\ full\-time\ employees|reel\ pass\ benefits\ for\ full\-time\ employees|reel\ pass\ benefit\?\?|reel\ pass\ benefits\?\?|reel\ pass\ benefits!\?|reel\ pass\ benefit\ for\ customers|reel\ pass\ benefits\ for\ customers|reel\ pass\ benefit\ for\ clients|reel\ pass\ benefits\ for\ clients|reel\ pass\ benefits\ for\ members|reel\ pass\ benefit\ for\ subscribers|reel\ pass\ benefits\ for\ subscribers|reel\ pass\ benefit\ for\ patrons|reel\ pass\ benefits\ for\ patrons|reel\ pass\ benefit\ for\ shoppers|reel\ pass\ benefits\ for\ shoppers|reel\ pass\ benefit\ for\ buyers|reel\ pass\ benefits\ for\ buyers|reel\ pass\ benefit\ for\ users|reel\ pass\ benefits\ for\ users|reel\ pass\ benefit\ studio|reel\ pass\ benefits\ studio|reel\ pass\ benefit\ gymnasium|reel\ pass\ benefits\ gymnasium|reel\ pass\ benefit\ courtyard|reel\ pass\ benefits\ courtyard|reel\ pass\ benefit\ garden|reel\ pass\ benefits\ garden|reel\ pass\ benefit\ rooftop|reel\ pass\ benefits\ rooftop|reel\ pass\ benefit\ clubhouse|reel\ pass\ benefits\ clubhouse|reel\ pass\ benefit\ lodge|reel\ pass\ benefits\ lodge|reel\ pass\ benefit\ resort|reel\ pass\ benefits\ resort|reel\ pass\ benefit\ \$5000|reel\ pass\ benefits\ \$5000|reel\ pass\ benefit\ worth\ \$5000|reel\ pass\ benefits\ worth\ \$5000|reel\ pass\ benefit\ up\ to\ \$5000|reel\ pass\ benefits\ up\ to\ \$5000|reel\ pass\ benefit\ \$925|reel\ pass\ benefits\ \$925|reel\ pass\ benefit\ \$975|reel\ pass\ benefits\ \$975|reel\ pass\ benefit\ per\ annum|reel\ pass\ benefits\ per\ annum|reel\ pass\ benefit\ each\ trimester|reel\ pass\ benefits\ each\ trimester|reel\ pass\ benefit\ per\ trimester|reel\ pass\ benefits\ per\ trimester|reel\ pass\ benefit\ every\ academic\ year|reel\ pass\ benefits\ every\ academic\ year|reel\ pass\ benefit\ each\ academic\ year|reel\ pass\ benefits\ each\ academic\ year|claim\ reel\ pass\ benefit|claim\ reel\ pass\ benefits|redeem\ reel\ pass\ benefit|redeem\ reel\ pass\ benefits|unlock\ reel\ pass\ benefit|unlock\ reel\ pass\ benefits|access\ reel\ pass\ benefit|access\ reel\ pass\ benefits|explore\ reel\ pass\ benefit|explore\ reel\ pass\ benefits|discover\ reel\ pass\ benefit|discover\ reel\ pass\ benefits|reel\ pass\ benefit\ \&\ bonuses|reel\ pass\ benefits\ \&\ bonuses|reel\ pass\ benefit\ \+\ bonuses|reel\ pass\ benefits\ \+\ bonuses|reel\ pass\ benefit\ \&\ offers|reel\ pass\ benefits\ \&\ offers|reel\ pass\ benefit\ \+\ offers|reel\ pass\ benefits\ \+\ offers|reel\ pass\ benefit\ \&\ deals|reel\ pass\ benefits\ \&\ deals|reel\ pass\ benefit\ \+\ deals|reel\ pass\ benefits\ \+\ deals|《reel\ pass\ benefit》|《reel\ pass\ benefits》|「reel\ pass\ benefit」|「reel\ pass\ benefits」|【reel\ pass\ benefit】|【reel\ pass\ benefits】|reel\ pass\ benefit%|reel\ pass\ benefits%|amazing\ reel\ pass\ benefit|amazing\ reel\ pass\ benefits|amazing\ reel\ pass\ benefit\ program|wonderful\ reel\ pass\ benefit|wonderful\ reel\ pass\ benefits|wonderful\ reel\ pass\ benefit\ program|outstanding\ reel\ pass\ benefit|outstanding\ reel\ pass\ benefits|outstanding\ reel\ pass\ benefit\ program|exceptional\ reel\ pass\ benefit|exceptional\ reel\ pass\ benefits|exceptional\ reel\ pass\ benefit\ program|special\ reel\ pass\ benefit|special\ reel\ pass\ benefits|special\ reel\ pass\ benefit\ program|unique\ reel\ pass\ benefit|unique\ reel\ pass\ benefits|unique\ reel\ pass\ benefit\ program|\$200\ reel\ pass\ benefit|\$200\ reel\ pass\ benefits|\$500\ reel\ pass\ benefit|\$500\ reel\ pass\ benefits|reel\ pass\ benefit\ up\ to\ \$500|reel\ pass\ benefits\ up\ to\ \$500|reel\ pass\ benefit\ on\ fridays|reel\ pass\ benefits\ on\ fridays|reel\ pass\ benefit\ on\ weekends|reel\ pass\ benefits\ on\ weekends|reel\ pass\ benefit\ every\ friday|reel\ pass\ benefit\ each\ friday|reel\ pass\ benefit\ for\ athletes|reel\ pass\ benefits\ for\ athletes|reel\ pass\ benefit\ for\ players|reel\ pass\ benefits\ for\ players|reel\ pass\ benefit\ for\ coaches|reel\ pass\ benefits\ for\ coaches|reel\ pass\ benefit\ for\ referees|reel\ pass\ benefits\ for\ referees|reel\ pass\ benefit\ for\ spectators|reel\ pass\ benefits\ for\ spectators|reel\ pass\ benefit\ for\ fans|reel\ pass\ benefits\ for\ fans|reel\ pass\ benefit\ for\ supporters|reel\ pass\ benefits\ for\ supporters|reel\ pass\ benefit\ field|reel\ pass\ benefits\ field|reel\ pass\ benefit\ court|reel\ pass\ benefits\ court|reel\ pass\ benefit\ pitch|reel\ pass\ benefits\ pitch|reel\ pass\ benefit\ rink|reel\ pass\ benefits\ rink|reel\ pass\ benefit\ pool|reel\ pass\ benefits\ pool|reel\ pass\ benefit\ track|reel\ pass\ benefits\ track|reel\ pass\ benefit\ trail|reel\ pass\ benefits\ trail|reel\ pass\ benefit\ beach|reel\ pass\ benefits\ beach|reel\ pass\ benefit\ \$5500|reel\ pass\ benefits\ \$5500|reel\ pass\ benefit\ worth\ \$5500|reel\ pass\ benefits\ worth\ \$5500|reel\ pass\ benefit\ up\ to\ \$5500|reel\ pass\ benefits\ up\ to\ \$5500|reel\ pass\ benefit\ \$1025|reel\ pass\ benefits\ \$1025|reel\ pass\ benefit\ \$1075|reel\ pass\ benefits\ \$1075|reel\ pass\ benefit\ each\ season|reel\ pass\ benefits\ each\ season|reel\ pass\ benefit\ per\ season|reel\ pass\ benefits\ per\ season|reel\ pass\ benefit\ every\ term|reel\ pass\ benefits\ every\ term|reel\ pass\ benefit\ each\ term|reel\ pass\ benefits\ each\ term|reel\ pass\ benefit\ per\ term|reel\ pass\ benefits\ per\ term|join\ reel\ pass\ benefit|join\ reel\ pass\ benefits|try\ reel\ pass\ benefit|try\ reel\ pass\ benefits|book\ reel\ pass\ benefit|book\ reel\ pass\ benefits|reserve\ reel\ pass\ benefit|reserve\ reel\ pass\ benefits|schedule\ reel\ pass\ benefit|schedule\ reel\ pass\ benefits|attend\ reel\ pass\ benefit|attend\ reel\ pass\ benefits|reel\ pass\ benefit\ \&\ prizes|reel\ pass\ benefits\ \&\ prizes|reel\ pass\ benefit\ \+\ prizes|reel\ pass\ benefits\ \+\ prizes|reel\ pass\ benefit\ \&\ gifts|reel\ pass\ benefits\ \&\ gifts|reel\ pass\ benefit\ \+\ gifts|reel\ pass\ benefits\ \+\ gifts|reel\ pass\ benefit\ \&\ treats|reel\ pass\ benefits\ \&\ treats|reel\ pass\ benefit\ \+\ treats|reel\ pass\ benefits\ \+\ treats|〔reel\ pass\ benefit〕|〔reel\ pass\ benefits〕|『reel\ pass\ benefit』|『reel\ pass\ benefits』|reel\ pass\ benefit_|reel\ pass\ benefits_|reel\ pass\ benefit>|reel\ pass\ benefits>|our\ weekly\ reel\ pass\ benefit|our\ weekly\ reel\ pass\ benefits|our\ monthly\ reel\ pass\ benefit|our\ monthly\ reel\ pass\ benefits|reel\ pass\ benefits\ of\ \$75|weekly\ reel\ pass\ benefits\ package|reel\ pass\ benefit\ for\ casual\ staff|reel\ pass\ benefits\ for\ casual\ staff|reel\ pass\ benefit\ for\ agency\ staff|reel\ pass\ benefits\ for\ agency\ staff|reel\ pass\ benefit\ for\ associates|reel\ pass\ benefits\ for\ associates|reel\ pass\ benefit\ for\ consultants|reel\ pass\ benefits\ for\ consultants|reel\ pass\ benefit\ for\ bar\ staff|reel\ pass\ benefits\ for\ bar\ staff|reel\ pass\ benefit\ for\ leadership|reel\ pass\ benefits\ for\ leadership|reel\ pass\ benefit\ for\ supervisors|reel\ pass\ benefits\ for\ supervisors|reel\ pass\ benefit\ of\ 200\ dollars|reel\ pass\ benefits\ of\ 200\ dollars|reel\ pass\ benefit\ for\ employees\ only|reel\ pass\ benefits\ for\ employees\ only|reel\ pass\ benefit\ up\ to\ \$50|reel\ pass\ benefits\ up\ to\ \$50|reel\ pass\ benefit\ \$50|reel\ pass\ benefits\ \$50|reel\ pass\ benefit\ \-\ free|reel\ pass\ benefits\ \-\ free|reel\ pass\ benefit\ starting\ now|reel\ pass\ benefits\ starting\ now|unlimited\ reel\ pass\ benefit|unlimited\ reel\ pass\ benefits|unlimited\ reel\ pass\ benefit\ program|full\ reel\ pass\ benefit|full\ reel\ pass\ benefits|full\ reel\ pass\ benefit\ program|comprehensive\ reel\ pass\ benefit|comprehensive\ reel\ pass\ benefits|comprehensive\ reel\ pass\ benefit\ program|onsite\ reel\ pass\ benefit|onsite\ reel\ pass\ benefits|onsite\ reel\ pass\ benefit\ program|on\-site\ reel\ pass\ benefit|on\-site\ reel\ pass\ benefits|on\-site\ reel\ pass\ benefit\ program|reel\ pass\ benefit\ programme|reel\ pass\ benefits\ programme|reel\ pass\ benefit\ programmes|reel\ pass\ benefit\ \(annual\)|reel\ pass\ benefits\ \(annual\)|reel\ pass\ benefit\ covered|reel\ pass\ benefits\ covered|reel\ pass\ benefit\ upon\ joining|reel\ pass\ benefits\ upon\ joining|reel\ pass\ benefit\ on\ joining|reel\ pass\ benefit\ when\ you\ join|reel\ pass\ benefit\ program:|reel\ pass\ benefit\ program\?|reel\ pass\ benefits\ program:|\*\*reel\ pass\ benefit\ program\*\*|\*reel\ pass\ benefit\ program\*|reel\ pass\ benefit\ deals|reel\ pass\ benefit\ offers|reel\ pass\ benefits\ deals|reel\ pass\ benefits\ offers|reel\ pass\ benefit\ included\?|reel\ pass\ benefits\ included\?|reel\ passes\ benefit|reel\ passes\ benefits|reel\ pass\ benefit\ guaranteed|reel\ pass\ benefits\ guaranteed|reel\ pass\ benefit\ on\ us|reel\ pass\ benefits\ on\ us|reel\ pass\ benefit\ too|reel\ pass\ benefits\ too|reel\ pass\ benefit\ in\ pay|reel\ pass\ benefits\ in\ pay|reel\ pass\ benefit\ \(level\ 2\)|reel\ pass\ benefits\ \(level\ 2\)|reel\ pass\ benefit\ level\ 2|reel\ pass\ benefits\ level\ 2|reel\ pass\ benefit\ \(level\ 3\)|reel\ pass\ benefit\ level\ 3|reel\ pass\ benefit\ \(optional\)|reel\ pass\ benefits\ \(optional\)|reel\ pass\ benefit\ \(voluntary\)|reel\ pass\ benefits\ \(voluntary\)|reel\ pass\ benefit\ \(elective\)|reel\ pass\ benefits\ \(elective\)|reel\ pass\ benefit\ \(extra\)|reel\ pass\ benefits\ \(extra\)|reel\ pass\ benefit\ \(bonus\)|reel\ pass\ benefits\ \(bonus\)|reel\ pass\ benefit\ \(additional\)|reel\ pass\ benefits\ \(additional\)|reel\ pass\ benefit\ \(available\)|reel\ pass\ benefits\ \(available\)|reel\ pass\ benefit\ \(offered\)|reel\ pass\ benefits\ \(offered\)|reel\ pass\ benefit\ \(provided\)|reel\ pass\ benefits\ \(provided\)|reel\ pass\ benefit\ \(complimentary\)|reel\ pass\ benefits\ \(complimentary\)|reel\ pass\ benefit\ \(free\ of\ charge\)|reel\ pass\ benefits\ \(free\ of\ charge\)|reel\ pass\ benefit\ \(at\ no\ cost\)|reel\ pass\ benefits\ \(at\ no\ cost\)|reel\ pass\ benefit\ \(where\ applicable\)|reel\ pass\ benefits\ \(where\ applicable\)|reel\ pass\ benefit\ \(subject\ to\ availability\)|reel\ pass\ benefits\ \(subject\ to\ availability\)|reel\ pass\ benefit\ \(terms\ apply\)|reel\ pass\ benefits\ \(terms\ apply\)|reel\ pass\ benefit\ optional|reel\ pass\ benefits\ optional|optional\ reel\ pass\ benefit|optional\ reel\ pass\ benefits|reel\ pass\ optional\ benefit|reel\ pass\ optional\ benefits|reel\ pass\ benefit\ as\ an\ extra|reel\ pass\ benefits\ as\ an\ extra|reel\ pass\ benefit\ as\ a\ bonus|reel\ pass\ benefits\ as\ a\ bonus|reel\ pass\ benefit\ where\ applicable|reel\ pass\ benefits\ where\ applicable|reel\ pass\ benefit\ subject\ to\ availability|reel\ pass\ benefits\ subject\ to\ availability|reel\ pass\ benefit\ terms\ apply|reel\ pass\ benefits\ terms\ apply|reel\ pass\ benefit\ at\ no\ extra\ cost|reel\ pass\ benefits\ at\ no\ extra\ cost|reel\ pass\ benefit\ free\ of\ charge|reel\ pass\ benefits\ free\ of\ charge|reel\ pass\ benefit\ at\ no\ charge|reel\ pass\ benefits\ at\ no\ charge|reel\ pass\ benefit\ as\ part\ of\ compensation|reel\ pass\ benefits\ as\ part\ of\ compensation|reel\ pass\ benefit\ available\ now|reel\ pass\ benefits\ available\ now|reel\ pass\ benefit\ to\ employees|reel\ pass\ benefits\ to\ employees|reel\ pass\ benefit\ offering|reel\ pass\ benefits\ offering|reel\ pass\ benefit\ as\ well|reel\ pass\ benefits\ as\ well|reel\ pass\ benefit\ daily|reel\ pass\ benefits\ daily|reel\ pass\ benefit\ at\ work|reel\ pass\ benefits\ at\ work|reel\ pass\ benefit\ on\ site|reel\ pass\ benefits\ on\ site|reel\ pass\ benefit\ program\ at\ work|reel\ pass\ benefit\ program\ on\ site|reel\ pass\ benefit—included|reel\ pass\ benefits—included|reel\ pass\ benefit\ \&\ program|reel\ pass\ benefits\ \&\ program|reel\ pass\ benefit\ \(no\ cost\)|reel\ pass\ benefits\ \(no\ cost\)|reel\ pass\ benefit\ for\ the\ season|reel\ pass\ benefits\ for\ the\ season|reel\ pass\ benefit\ annual|reel\ pass\ benefits\ annual|eligible\ for\ reel\ pass\ benefit|eligible\ for\ reel\ pass\ benefits|reel\ pass\ benefit\ eligible|reel\ pass\ benefits\ eligible|free\ reel\ pass\ benefit\ \(optional\)|free\ reel\ pass\ benefits\ \(optional\)|reel\ pass\ benefit\ \(perk\)|reel\ pass\ benefits\ \(perk\)|reel\ pass\ benefit\ \(yearly\)|reel\ pass\ benefits\ \(yearly\)|reel\ pass\ benefit\ \(seasonal\)|reel\ pass\ benefits\ \(seasonal\)|reel\ pass\ benefit\ \(unlimited\)|reel\ pass\ benefits\ \(unlimited\)|reel\ pass\ benefit\ \(for\ all\)|reel\ pass\ benefits\ \(for\ all\)|reel\ pass\ benefit\ \(season\)|reel\ pass\ benefits\ \(season\)|reel\ pass\ benefit\ for\ cousin|reel\ pass\ benefits\ for\ cousin|reel\ pass\ benefit\ for\ son|reel\ pass\ benefits\ for\ son|reel\ pass\ benefit\ for\ daughter|reel\ pass\ benefits\ for\ daughter|reel\ pass\ benefit\ for\ brother|reel\ pass\ benefits\ for\ brother|reel\ pass\ benefit\ for\ sister|reel\ pass\ benefits\ for\ sister|reel\ pass\ benefit\ for\ husband|reel\ pass\ benefits\ for\ husband|reel\ pass\ benefit\ for\ wife|reel\ pass\ benefits\ for\ wife|reel\ pass\ benefit\ for\ niece|reel\ pass\ benefits\ for\ niece|reel\ pass\ benefit\ for\ nephew|reel\ pass\ benefits\ for\ nephew|reel\ pass\ benefit\ for\ uncle|reel\ pass\ benefits\ for\ uncle|reel\ pass\ benefit\ for\ aunt|reel\ pass\ benefits\ for\ aunt|reel\ pass\ benefit\ for\ grandchild|reel\ pass\ benefits\ for\ grandchild|reel\ pass\ benefit\ for\ sibling|reel\ pass\ benefits\ for\ sibling|reel\ pass\ benefit\ for\ parent|reel\ pass\ benefits\ for\ parent|reel\ pass\ benefit\ for\ mother|reel\ pass\ benefits\ for\ mother|reel\ pass\ benefit\ for\ father|reel\ pass\ benefits\ for\ father|reel\ pass\ benefit\ for\ child|reel\ pass\ benefits\ for\ child|reel\ pass\ benefit\ for\ spouse|reel\ pass\ benefits\ for\ spouse|reel\ pass\ benefit\ for\ partner|reel\ pass\ benefits\ for\ partner|reel\ pass\ benefit\ for\ dependent|reel\ pass\ benefits\ for\ dependent|reel\ pass\ benefit\ for\ retiree|reel\ pass\ benefits\ for\ retiree|reel\ pass\ benefit\ for\ veteran|reel\ pass\ benefits\ for\ veteran|reel\ pass\ benefit\ for\ senior|reel\ pass\ benefits\ for\ senior|reel\ pass\ benefit\ for\ grandparent|reel\ pass\ benefits\ for\ grandparent|reel\ pass\ benefit\ for\ toddler|reel\ pass\ benefits\ for\ toddler|reel\ pass\ benefit\ for\ infant|reel\ pass\ benefits\ for\ infant|reel\ pass\ benefit\ for\ baby|reel\ pass\ benefits\ for\ baby|reel\ pass\ benefit\ for\ teen|reel\ pass\ benefits\ for\ teen|reel\ pass\ benefit\ for\ teenager|reel\ pass\ benefits\ for\ teenager|reel\ pass\ benefit\ for\ adult|reel\ pass\ benefits\ for\ adult|reel\ pass\ benefit\ for\ woman|reel\ pass\ benefits\ for\ woman|reel\ pass\ benefit\ for\ man|reel\ pass\ benefits\ for\ man|reel\ pass\ benefit\ for\ girl|reel\ pass\ benefits\ for\ girl|reel\ pass\ benefit\ for\ boy|reel\ pass\ benefits\ for\ boy|reel\ pass\ benefit\ for\ your\ family|reel\ pass\ benefits\ for\ your\ family|reel\ pass\ benefit\ for\ family|reel\ pass\ benefits\ for\ family|reel\ pass\ benefit\ for\ your\ friends|reel\ pass\ benefits\ for\ your\ friends|reel\ pass\ benefit\ program\ included|reel\ pass\ benefits\ program\ included|reel\ pass\ benefit\ package\ included|reel\ pass\ benefits\ package\ included|reel\ pass\ benefit\ plan\ included|reel\ pass\ benefits\ plan\ included|reel\ pass\ benefit\ for\ coworkers|reel\ pass\ benefits\ for\ coworkers|reel\ pass\ benefit\ for\ co\-workers|reel\ pass\ benefits\ for\ co\-workers|reel\ pass\ benefit\ for\ coworker|reel\ pass\ benefits\ for\ coworker|reel\ pass\ benefit\ tomorrow|reel\ pass\ benefits\ tomorrow|reel\ pass\ benefit\ forever|reel\ pass\ benefits\ forever|reel\ pass\ benefit\ plus|reel\ pass\ benefits\ plus|reel\ pass\ benefit\ tonight|reel\ pass\ benefits\ tonight|reel\ pass\ benefit\ always|reel\ pass\ benefits\ always|reel\ pass\ benefit\ gym|reel\ pass\ benefits\ gym|reel\ pass\ benefit\ \(gym\)|reel\ pass\ benefits\ \(gym\)|reel\ pass\ benefit\ for\ friend|reel\ pass\ benefits\ for\ friend|reel\ pass\ benefit\ for\ friends|reel\ pass\ benefits\ for\ friends|reel\ pass\ benefit\ for\ grandma|reel\ pass\ benefits\ for\ grandma|reel\ pass\ benefit\ for\ grandpa|reel\ pass\ benefits\ for\ grandpa|reel\ pass\ benefit\ for\ roommate|reel\ pass\ benefits\ for\ roommate|reel\ pass\ benefit\ for\ boyfriend|reel\ pass\ benefits\ for\ boyfriend|reel\ pass\ benefit\ for\ girlfriend|reel\ pass\ benefits\ for\ girlfriend|reel\ pass\ benefit\ of\ \$650|reel\ pass\ benefits\ of\ \$650|reel\ pass\ benefit\ worth\ \$650|reel\ pass\ benefits\ worth\ \$650|reel\ pass\ benefit\ up\ to\ \$650|reel\ pass\ benefits\ up\ to\ \$650|reel\ pass\ benefit\ \$650|reel\ pass\ benefits\ \$650|reel\ pass\ benefit\ of\ \$750|reel\ pass\ benefits\ of\ \$750|reel\ pass\ benefit\ worth\ \$750|reel\ pass\ benefits\ worth\ \$750|reel\ pass\ benefit\ up\ to\ \$750|reel\ pass\ benefits\ up\ to\ \$750|reel\ pass\ benefit\ \$750|reel\ pass\ benefits\ \$750|reel\ pass\ benefit\ of\ \$850|reel\ pass\ benefits\ of\ \$850|reel\ pass\ benefit\ worth\ \$850|reel\ pass\ benefits\ worth\ \$850|reel\ pass\ benefit\ up\ to\ \$850|reel\ pass\ benefits\ up\ to\ \$850|reel\ pass\ benefit\ \$850|reel\ pass\ benefits\ \$850|reel\ pass\ benefit\ \(pool\)|reel\ pass\ benefits\ \(pool\)|reel\ pass\ benefit\ \(court\)|reel\ pass\ benefits\ \(court\)|reel\ pass\ benefit\ \(field\)|reel\ pass\ benefits\ \(field\)|reel\ pass\ benefit\ \(track\)|reel\ pass\ benefits\ \(track\)|reel\ pass\ benefit\ \(rink\)|reel\ pass\ benefits\ \(rink\)|reel\ pass\ benefit\ \(studio\)|reel\ pass\ benefits\ \(studio\)|reel\ pass\ benefit"|reel\ pass\ benefits"|reel\ pass\ benefit'|reel\ pass\ benefits'|reel\ pass\ benefit\]|reel\ pass\ benefits\]|reel\ pass\ benefit\}|reel\ pass\ benefits\}|reel\ pass\ benefit”|reel\ pass\ benefits”|reel\ pass\ benefit’|reel\ pass\ benefits’|reel\ pass\ benefit»|reel\ pass\ benefits»|employer\ reel\ pass\ benefit|employer\ reel\ pass\ benefits|reel\ pass\ benefit\ paid|reel\ pass\ benefits\ paid|reel\ pass\ benefit\ quarterly|reel\ pass\ benefits\ quarterly|reel\ pass\ benefit\ 2x\ a\ month|reel\ pass\ benefits\ 2x\ a\ month|reel\ pass\ benefit\ 2x\ per\ month|reel\ pass\ benefits\ 2x\ per\ month|reel\ pass\ benefit\ 2x\ monthly|reel\ pass\ benefits\ 2x\ monthly|\-\ reel\ pass\ benefit|\-\ reel\ pass\ benefits|•\ reel\ pass\ benefit|•\ reel\ pass\ benefits|·\ reel\ pass\ benefit|·\ reel\ pass\ benefits|reel\ pass\ benefit\ —|reel\ pass\ benefits\ —|reel\ pass\ benefit\ •|reel\ pass\ benefits\ •|reel\ pass\ benefit\ \(sauna\)|reel\ pass\ benefits\ \(sauna\)|reel\ pass\ benefit\ \(spa\)|reel\ pass\ benefits\ \(spa\)|reel\ pass\ benefit\ sauna|reel\ pass\ benefits\ sauna|reel\ pass\ benefit\ spa|reel\ pass\ benefits\ spa|reel\ pass\ benefit\ for\ pets|reel\ pass\ benefits\ for\ pets|reel\ pass\ benefit\ for\ pet|reel\ pass\ benefits\ for\ pet|reel\ pass\ benefit\ plus\ perks|reel\ pass\ benefits\ plus\ perks|reel\ pass\ benefit\ plus\ benefits|reel\ pass\ benefits\ plus\ benefits|reel\ pass\ benefit\ plus\ extras|reel\ pass\ benefits\ plus\ extras|reel\ pass\ benefit\ plus\ rewards|reel\ pass\ benefits\ plus\ rewards|reel\ pass\ benefit\ plus\ bonuses|reel\ pass\ benefits\ plus\ bonuses|reel\ pass\ benefit\ of\ \$450|reel\ pass\ benefits\ of\ \$450|reel\ pass\ benefit\ worth\ \$450|reel\ pass\ benefits\ worth\ \$450|reel\ pass\ benefit\ up\ to\ \$450|reel\ pass\ benefits\ up\ to\ \$450|reel\ pass\ benefit\ \$450|reel\ pass\ benefits\ \$450|reel\ pass\ benefit\ of\ \$550|reel\ pass\ benefits\ of\ \$550|reel\ pass\ benefit\ worth\ \$550|reel\ pass\ benefits\ worth\ \$550|reel\ pass\ benefit\ up\ to\ \$550|reel\ pass\ benefits\ up\ to\ \$550|reel\ pass\ benefit\ \$550|reel\ pass\ benefits\ \$550|reel\ pass\ benefit\ of\ \$350|reel\ pass\ benefits\ of\ \$350|reel\ pass\ benefit\ worth\ \$350|reel\ pass\ benefits\ worth\ \$350|reel\ pass\ benefit\ up\ to\ \$350|reel\ pass\ benefits\ up\ to\ \$350|reel\ pass\ benefit\ \$350|reel\ pass\ benefits\ \$350|\$350\ reel\ pass\ benefit|\$350\ reel\ pass\ benefits|up\ to\ \$350\ reel\ pass\ benefit|up\ to\ \$350\ reel\ pass\ benefits|reel\ pass\ benefit\ of\ \$1050|reel\ pass\ benefits\ of\ \$1050|reel\ pass\ benefit\ worth\ \$1050|reel\ pass\ benefits\ worth\ \$1050|reel\ pass\ benefit\ up\ to\ \$1050|reel\ pass\ benefits\ up\ to\ \$1050|reel\ pass\ benefit\ \$1050|reel\ pass\ benefits\ \$1050|\$1050\ reel\ pass\ benefit|\$1050\ reel\ pass\ benefits|up\ to\ \$1050\ reel\ pass\ benefit|up\ to\ \$1050\ reel\ pass\ benefits|reel\ pass\ benefit\ for\ dogs|reel\ pass\ benefits\ for\ dogs|reel\ pass\ benefit\ for\ cats|reel\ pass\ benefits\ for\ cats|reel\ pass\ benefit\ for\ pet\ owners|reel\ pass\ benefits\ for\ pet\ owners|reel\ pass\ benefit\ \(dogs\)|reel\ pass\ benefits\ \(dogs\)|reel\ pass\ benefit\ \(cats\)|reel\ pass\ benefits\ \(cats\)|reel\ pass\ benefit\ 3x\ a\ month|reel\ pass\ benefits\ 3x\ a\ month|reel\ pass\ benefit\ 3x\ per\ month|reel\ pass\ benefits\ 3x\ per\ month|reel\ pass\ benefit\ 3x\ monthly|reel\ pass\ benefits\ 3x\ monthly|reel\ pass\ benefit\ twice\ per\ month|reel\ pass\ benefits\ twice\ per\ month|reel\ pass\ benefit\ once\ per\ month|reel\ pass\ benefits\ once\ per\ month|reel\ pass\ benefit\ for\ teams|reel\ pass\ benefits\ for\ teams|reel\ pass\ benefit\ for\ the\ teams|reel\ pass\ benefits\ for\ the\ teams|reel\ pass\ benefit\ payment|reel\ pass\ benefits\ payment|reel\ pass\ benefit\ payments|reel\ pass\ benefits\ payments|reel\ pass\ benefit\ contribution|reel\ pass\ benefits\ contribution|reel\ pass\ benefit\ contributions|reel\ pass\ benefits\ contributions|reel\ pass\ benefit\ program\ \$400|reel\ pass\ benefits\ program\ \$400|reel\ pass\ benefit\ package\ \$400|reel\ pass\ benefits\ package\ \$400|reel\ pass\ benefit\ plan\ \$400|reel\ pass\ benefits\ plan\ \$400|reel\ pass\ benefit\ program\ worth\ \$400|reel\ pass\ benefits\ program\ worth\ \$400|reel\ pass\ benefit\ package\ worth\ \$400|reel\ pass\ benefits\ package\ worth\ \$400|free\ reel\ pass\ benefit\ \$400|free\ reel\ pass\ benefits\ \$400|reel\ pass\ benefit\ for\ staff\?|reel\ pass\ benefits\ for\ staff\?|reel\ pass\ benefit\ for\ employees\?|reel\ pass\ benefits\ for\ employees\?|reel\ pass\ benefit\ for\ staff:|reel\ pass\ benefits\ for\ staff:|reel\ pass\ benefit\ for\ employees:|reel\ pass\ benefits\ for\ employees:|reel\ pass\ benefit\ for\ team\?|reel\ pass\ benefits\ for\ team\?|reel\ pass\ benefit\ for\ teams\?|reel\ pass\ benefits\ for\ teams\?|reel\ pass\ benefits\ for\ directors|reel\ pass\ benefits\ on\ joining|the\ reel\ pass\ benefits\ for\ employees|reel\ pass\ benefits\ package\ provided|reel\ pass\ benefits\ for\ gig\ workers|reel\ pass\ benefits\ worth\ \$200|reel\ pass\ benefits\ program\ on\ site|reel\ pass\ benefit\ \$250|reel\ pass\ benefit\ for\ ferrets|reel\ pass\ benefits\ for\ ferrets|reel\ pass\ benefit\ administration|reel\ pass\ benefits\ administration|reel\ pass\ benefit\ provided\ monthly|reel\ pass\ benefits\ provided\ monthly|reel\ pass\ benefits\ for\ nurses|reel\ pass\ benefits\ for\ drivers|reel\ pass\ benefit\ for\ all\ nurses|reel\ pass\ benefits\ for\ all\ nurses|reel\ pass\ benefit\ of\ \$12345|reel\ pass\ benefits\ of\ \$12345|reel\ pass\ benefit\ worth\ \$12345|reel\ pass\ benefits\ worth\ \$12345|reel\ pass\ benefit\ up\ to\ \$12345|reel\ pass\ benefits\ up\ to\ \$12345|reel\ pass\ benefit\ \$12345|reel\ pass\ benefits\ \$12345|\$12345\ reel\ pass\ benefit|\$12345\ reel\ pass\ benefits|up\ to\ \$12345\ reel\ pass\ benefit|up\ to\ \$12345\ reel\ pass\ benefits|a\ reel\-pass\-benefits|a\ reel\-pass\-benefit\ program|a\ reel\-pass\-benefits\ program|a\ reel\-pass\-benefit\ plan|a\ reel\-pass\-benefits\ plan|a\ reel\-pass\-benefit\ package|a\ reel\-pass\-benefits\ package|the\ reel\-pass\-benefit\ program|the\ reel\-pass\-benefits\ program|the\ reel\-pass\-benefit\ plan|the\ reel\-pass\-benefits\ plan|the\ reel\-pass\-benefit\ package|the\ reel\-pass\-benefits\ package|complimentary\ reel\ pass\ benefit\ for\ volunteers|complimentary\ reel\ pass\ benefits\ for\ volunteers|complimentary\ reel\ pass\ benefit\ for\ dependents|complimentary\ reel\ pass\ benefits\ for\ dependents|complimentary\ reel\ pass\ benefit\ for\ staff|complimentary\ reel\ pass\ benefits\ for\ staff|complimentary\ reel\ pass\ benefit\ for\ employees|complimentary\ reel\ pass\ benefits\ for\ employees|complimentary\ reel\-pass\-benefit|complimentary\ reel\-pass\-benefits|yearly\ reel\ pass\ benefit\ for\ volunteers|yearly\ reel\ pass\ benefits\ for\ volunteers|yearly\ reel\ pass\ benefit\ for\ dependents|yearly\ reel\ pass\ benefits\ for\ dependents|yearly\ reel\ pass\ benefit\ for\ staff|yearly\ reel\ pass\ benefits\ for\ staff|yearly\ reel\ pass\ benefit\ for\ employees|yearly\ reel\ pass\ benefits\ for\ employees|yearly\ reel\-pass\-benefit|yearly\ reel\-pass\-benefits|reel\ pass\ benefit\ for\ all\ volunteers|reel\ pass\ benefits\ for\ all\ volunteers|reel\ pass\ benefit\ for\ all\ dependents|reel\ pass\ benefits\ for\ all\ dependents|reel\ pass\ benefit\ program\ for\ volunteers|reel\ pass\ benefits\ program\ for\ volunteers|reel\ pass\ benefit\ program\ for\ dependents|reel\ pass\ benefits\ program\ for\ dependents|reel\ pass\ benefit\ plan\ for\ volunteers|reel\ pass\ benefits\ plan\ for\ volunteers|reel\ pass\ benefit\ plan\ for\ dependents|reel\ pass\ benefits\ plan\ for\ dependents|the\ reel\ pass\-benefit|free\ reel\-pass\-benefit|free\ reel\-pass\-benefits|monthly\ reel\-pass\-benefit|monthly\ reel\-pass\-benefits|our\ reel\-pass\-benefit|our\ reel\-pass\-benefits|your\ reel\-pass\-benefit|your\ reel\-pass\-benefits|with\ reel\-pass\-benefit|with\ reel\-pass\-benefits|includes\ reel\-pass\-benefit|includes\ reel\-pass\-benefits|includes\ a\ reel\-pass\-benefit|includes\ a\ reel\-pass\-benefits|includes\ the\ reel\-pass\-benefit|includes\ the\ reel\-pass\-benefits|with\ a\ reel\-pass\-benefit|with\ a\ reel\-pass\-benefits|with\ the\ reel\-pass\-benefit|with\ the\ reel\-pass\-benefits|free\ reel\ pass\-benefit|free\ reel\ pass\-benefits|monthly\ reel\ pass\-benefit|monthly\ reel\ pass\-benefits|our\ reel\ pass\-benefit|our\ reel\ pass\-benefits|reel\-pass\-benefit\ program|reel\-pass\-benefits\ program|free\ reel\-pass\-benefit\ program|monthly\ reel\-pass\-benefit\ program|reel\-pass\-benefit\ plan|reel\-pass\-benefits\ plan|free\ reel\-pass\-benefit\ plan|monthly\ reel\-pass\-benefit\ plan|reel\-pass\-benefit\ package|reel\-pass\-benefits\ package|free\ reel\-pass\-benefit\ package|monthly\ reel\-pass\-benefit\ package|\(reel\-pass\-benefit\)|\(reel\-pass\-benefits\)|\(reel\ pass\ benefits\)|\(reel\-pass\ benefit\)|\(reel\-pass\ benefits\)|reel\-pass\-benefit\.\.\.|reel\-pass\-benefits\.\.\.|excellent\ reel\ pass\ benefit|excellent\ reel\ pass\ benefits|excellent\ reel\-pass\-benefit|excellent\ reel\-pass\-benefits|generous\ reel\-pass\-benefit|generous\ reel\-pass\-benefits|a\ generous\ reel\ pass\ benefit|a\ generous\ reel\ pass\ benefits|a\ generous\ reel\-pass\-benefit|a\ generous\ reel\-pass\-benefits|the\ generous\ reel\ pass\ benefit|the\ generous\ reel\ pass\ benefits|the\ generous\ reel\-pass\-benefit|the\ generous\ reel\-pass\-benefits|great\ reel\-pass\-benefit|great\ reel\-pass\-benefits|fantastic\ reel\ pass\ benefit|fantastic\ reel\ pass\ benefits|fantastic\ reel\-pass\-benefit|fantastic\ reel\-pass\-benefits|amazing\ reel\-pass\-benefit|amazing\ reel\-pass\-benefits|superb\ reel\ pass\ benefit|superb\ reel\ pass\ benefits|superb\ reel\-pass\-benefit|superb\ reel\-pass\-benefits|outstanding\ reel\-pass\-benefit|outstanding\ reel\-pass\-benefits|incredible\ reel\ pass\ benefit|incredible\ reel\ pass\ benefits|incredible\ reel\-pass\-benefit|incredible\ reel\-pass\-benefits|reel\ pass\ benefit\ provided\ to\ staff|reel\ pass\ benefits\ provided\ to\ staff|reel\ pass\ benefit\ provided\ to\ employees|reel\ pass\ benefits\ provided\ to\ employees|reel\ pass\ benefit\ provided\ to\ all\ staff|reel\ pass\ benefits\ provided\ to\ all\ staff|reel\ pass\ benefit\ provided\ to\ all\ employees|reel\ pass\ benefits\ provided\ to\ all\ employees|reel\ pass\ benefit\ on\ offer|reel\ pass\ benefits\ on\ offer|reel\ pass\ benefit\ after\ 30\ days|reel\ pass\ benefits\ after\ 30\ days|reel\ pass\ benefit\ after\ 60\ days|reel\ pass\ benefits\ after\ 60\ days|reel\ pass\ benefit\ after\ 90\ days|reel\ pass\ benefits\ after\ 90\ days|reel\ pass\ benefit\ after\ 3\ months|reel\ pass\ benefits\ after\ 3\ months|reel\ pass\ benefit\ after\ six\ months|reel\ pass\ benefits\ after\ six\ months|reel\ pass\ benefits\ worth\ \$500|reel\ pass\ benefits\ worth\ \$100|reel\ pass\ benefit\ valued\ at\ \$500|reel\ pass\ benefits\ valued\ at\ \$500|reel\ pass\ benefit\ worth\ 500|reel\ pass\ benefits\ worth\ 500|reel\ pass\ benefit\ worth\ 500\ dollars|reel\ pass\ benefits\ worth\ 500\ dollars|a\ reel\ pass\ benefit\ on\ offer|the\ reel\ pass\ benefit\ on\ offer|reel﻿pass﻿benefit|reel﻿pass﻿benefits|reel\ pass﻿benefit|reel\ pass﻿benefits|reel﻿pass\ benefit|plus\ a\ reel\ pass\ benefit|plus\ a\ reel\ pass\ benefits|plus\ a\ reel\-pass\-benefit|plus\ a\ reel\-pass\-benefits|also\ a\ reel\ pass\ benefit|also\ a\ reel\ pass\ benefits|also\ a\ reel\-pass\-benefit|also\ a\ reel\-pass\-benefits|plus\ the\ reel\ pass\ benefit|plus\ the\ reel\ pass\ benefits|plus\ the\ reel\-pass\-benefit|plus\ the\ reel\-pass\-benefits|also\ the\ reel\ pass\ benefit|also\ the\ reel\ pass\ benefits|also\ the\ reel\-pass\-benefit|also\ the\ reel\-pass\-benefits|plus\ reel\-pass\-benefit|plus\ reel\-pass\-benefits|also\ reel\-pass\-benefit|also\ reel\-pass\-benefits|reel\ pass\ benefit\ worth\ up\ to\ \$500|reel\ pass\ benefits\ worth\ up\ to\ \$500|reel\ pass\ benefit\ worth\ up\ to\ \$100|reel\ pass\ benefits\ worth\ up\ to\ \$100|reel\ pass\ benefit\ worth\ up\ to\ \$250|reel\ pass\ benefits\ worth\ up\ to\ \$250|reel\ pass\ benefit\ worth\ up\ to\ \$1000|reel\ pass\ benefits\ worth\ up\ to\ \$1000|reel\ pass\ benefit\ worth\ up\ to\ 500\ dollars|reel\ pass\ benefits\ worth\ up\ to\ 500\ dollars|reel\ pass\ benefit\ on\ offer\ now|reel\ pass\ benefits\ on\ offer\ now|reel\ pass\ benefit\ after\ three\ months|reel\ pass\ benefits\ after\ three\ months|reel\ pass\ benefit\ after\ 6\ months|reel\ pass\ benefits\ after\ 6\ months|reel\ pass\ benefit\ after\ one\ year|reel\ pass\ benefits\ after\ one\ year|reel\ pass\ benefit\ after\ 1\ year|reel\ pass\ benefits\ after\ 1\ year|reel\ pass\ benefit\ after\ 12\ months|reel\ pass\ benefits\ after\ 12\ months|reel\ pass\ benefit\ from\ day\ 1|reel\ pass\ benefits\ from\ day\ 1|reel\ pass\ benefit\ starting\ day\ one|reel\ pass\ benefits\ starting\ day\ one|reel\ pass\ benefit\ after\ 90\ days\ of\ employment|reel\ pass\ benefits\ after\ 90\ days\ of\ employment|reel\ pass\ benefit\ provided\ to\ all\ team\ members|reel\ pass\ benefits\ provided\ to\ all\ team\ members|a\ reel\ pass\ benefit\ worth\ \$500|the\ reel\ pass\ benefit\ worth\ \$500|a\ reel\ pass\ benefits\ on\ offer|the\ reel\ pass\ benefits\ on\ offer|a\ reel\ pass\ benefit\ on\ offer\ now|the\ reel\ pass\ benefit\ on\ offer\ now|plus\ a\ reel\ pass\ benefit\ program|also\ a\ reel\ pass\ benefit\ program|reel\ pass\ benefit\ program\ on\ offer|reel\ pass\ benefits\ program\ on\ offer|reel\ pass\ benefit\ perk\ on\ offer|reel\ pass\ benefits\ perk\ on\ offer|reel\ pass\ benefit\ etc|reel\ pass\ benefits\ etc|reel\ pass\ benefit\ etc\.|reel\ pass\ benefits\ etc\.|reel\ pass\ benefit\ provided!|reel\ pass\ benefits\ provided!|reel\ pass\ benefit\ as\ standard|reel\ pass\ benefits\ as\ standard|reel\ pass\ benefit\ included\ now|reel\ pass\ benefits\ included\ now|reel\ pass\ benefit\ included\ daily|reel\ pass\ benefits\ included\ daily|reel\ pass\ benefit\ included\ weekly|reel\ pass\ benefits\ included\ weekly|reel\ pass\ benefit\ included\ monthly|reel\ pass\ benefits\ included\ monthly|reel\ pass\ benefit\ included\ today|reel\ pass\ benefits\ included\ today|reel\ pass\ benefit\ provided\ now|reel\ pass\ benefits\ provided\ now|reel\ pass\ benefit\ provided\ daily|reel\ pass\ benefits\ provided\ daily|reel\ pass\ benefit\ provided\ today|reel\ pass\ benefits\ provided\ today|a\ reel\ pass\ benefit!|a\ reel\ pass\ benefits!|the\ reel\ pass\ benefit!|a\ reel\ pass\ benefit\ included\ now|the\ reel\ pass\ benefit\ included\ now|a\ reel\ pass\ benefit\ etc|the\ reel\ pass\ benefit\ etc|reel\-pass\-benefit\ etc|reel\-pass\-benefits\ etc|reel\-pass\-benefit\ included\ now|reel\-pass\-benefits\ included\ now|reel\ pass\ benefit\ upon\ hire|reel\ pass\ benefits\ upon\ hire|reel\ pass\ benefit\ on\ hire|reel\ pass\ benefits\ on\ hire|reel\ pass\ benefit\ at\ hire|reel\ pass\ benefits\ at\ hire|reel\ pass\ benefit\ upon\ hiring|reel\ pass\ benefits\ upon\ hiring|reel\ pass\ benefit\ when\ hired|reel\ pass\ benefits\ when\ hired|reel\ pass\ benefit\ after\ hiring|reel\ pass\ benefits\ after\ hiring|reel\ pass\ benefit\ upon\ starting|reel\ pass\ benefits\ upon\ starting|reel\ pass\ benefit\ on\ starting|reel\ pass\ benefits\ on\ starting|reel\ pass\ benefit\ upon\ joining\ us|reel\ pass\ benefits\ upon\ joining\ us|reel\ pass\ benefit\ upon\ employment|reel\ pass\ benefits\ upon\ employment|reel\ pass\ benefit\ on\ employment|reel\ pass\ benefits\ on\ employment|reel\ pass\ benefit\ from\ hire|reel\ pass\ benefits\ from\ hire|reel\ pass\ benefit\ upon\ onboarding|reel\ pass\ benefits\ upon\ onboarding|reel\ pass\ benefit\ after\ onboarding|reel\ pass\ benefits\ after\ onboarding|reel\ pass\ benefit\ upon\ acceptance|reel\ pass\ benefits\ upon\ acceptance|reel\ pass\ benefit\ on\ acceptance|reel\ pass\ benefits\ on\ acceptance|a\ reel\ pass\ benefit\ upon\ hire|the\ reel\ pass\ benefit\ upon\ hire|reel\-pass\-benefit\ upon\ hire|reel\-pass\-benefits\ upon\ hire|reel\ pass\ benefit\ effective\ immediately|reel\ pass\ benefits\ effective\ immediately|reel\ pass\ benefit\ effective\ on\ hire|reel\ pass\ benefits\ effective\ on\ hire|reel\ pass\ benefit\ effective\ upon\ hire|reel\ pass\ benefits\ effective\ upon\ hire|reel\ pass\ benefit\ starting\ immediately|reel\ pass\ benefits\ starting\ immediately|reel\ pass\ benefit\ available\ immediately|reel\ pass\ benefits\ available\ immediately|reel\ pass\ benefit\ from\ the\ start|reel\ pass\ benefits\ from\ the\ start|reel\ pass\ benefit\ right\ away|reel\ pass\ benefits\ right\ away|reel\ pass\ benefit\ on\ day\ one|reel\ pass\ benefits\ on\ day\ one|reel\ pass\ benefit\ from\ your\ first\ day|reel\ pass\ benefits\ from\ your\ first\ day|reel\ pass\ benefit\ on\ your\ first\ day|reel\ pass\ benefits\ on\ your\ first\ day|reel\ pass\ benefit\ from\ your\ start\ date|reel\ pass\ benefits\ from\ your\ start\ date|reel\ pass\ benefit\ on\ your\ start\ date|reel\ pass\ benefits\ on\ your\ start\ date|reel\ pass\ benefit\ upon\ your\ start\ date|reel\ pass\ benefits\ upon\ your\ start\ date|reel\ pass\ benefit\ effective\ day\ one|reel\ pass\ benefits\ effective\ day\ one|reel\ pass\ benefit\ starting\ day\ 1|reel\ pass\ benefits\ starting\ day\ 1|reel\ pass\ benefit\ from\ the\ first\ day|reel\ pass\ benefits\ from\ the\ first\ day|a\ reel\ pass\ benefit\ effective\ immediately|the\ reel\ pass\ benefit\ effective\ immediately|reel\-pass\-benefit\ effective\ immediately|reel\-pass\-benefits\ effective\ immediately|reel\ pass\ benefit\ on\ request|reel\ pass\ benefits\ on\ request|reel\ pass\ benefit\ upon\ request|reel\ pass\ benefits\ upon\ request|reel\ pass\ benefit\ by\ request|reel\ pass\ benefits\ by\ request|reel\ pass\ benefit\ available\ on\ request|reel\ pass\ benefits\ available\ on\ request|reel\ pass\ benefit\ available\ upon\ request|reel\ pass\ benefits\ available\ upon\ request|reel\ pass\ benefit\ on\ demand|reel\ pass\ benefits\ on\ demand|reel\ pass\ benefit\ upon\ demand|reel\ pass\ benefits\ upon\ demand|reel\ pass\ benefit\ by\ demand|reel\ pass\ benefits\ by\ demand|reel\ pass\ benefit\ available\ on\ demand|reel\ pass\ benefits\ available\ on\ demand|reel\ pass\ benefit\ when\ requested|reel\ pass\ benefits\ when\ requested|reel\ pass\ benefit\ if\ requested|reel\ pass\ benefits\ if\ requested|reel\ pass\ benefit\ as\ requested|reel\ pass\ benefits\ as\ requested|reel\ pass\ benefit\ on\ application|reel\ pass\ benefits\ on\ application|reel\ pass\ benefit\ upon\ application|reel\ pass\ benefits\ upon\ application|reel\ pass\ benefit\ by\ application|reel\ pass\ benefits\ by\ application|reel\ pass\ benefit\ when\ you\ apply|reel\ pass\ benefits\ when\ you\ apply|a\ reel\ pass\ benefit\ on\ request|the\ reel\ pass\ benefit\ on\ request|reel\-pass\-benefit\ on\ request|reel\-pass\-benefits\ on\ request|reel\ pass\ benefit\ tax\-free|reel\ pass\ benefits\ tax\-free|reel\ pass\ benefit\ tax\ free|reel\ pass\ benefits\ tax\ free|reel\ pass\ benefit\ pre\-tax|reel\ pass\ benefits\ pre\-tax|reel\ pass\ benefit\ post\-tax|reel\ pass\ benefits\ post\-tax|reel\ pass\ benefit\ after\ tax|reel\ pass\ benefits\ after\ tax|reel\ pass\ benefit\ before\ tax|reel\ pass\ benefits\ before\ tax|reel\ pass\ benefit\ tax\ exempt|reel\ pass\ benefits\ tax\ exempt|reel\ pass\ benefit\ tax\-exempt|reel\ pass\ benefits\ tax\-exempt|reel\ pass\ benefit\ grossed\ up|reel\ pass\ benefits\ grossed\ up|reel\ pass\ benefit\ net\ of\ tax|reel\ pass\ benefits\ net\ of\ tax|reel\ pass\ benefit\ tax\ advantaged|reel\ pass\ benefits\ tax\ advantaged|reel\ pass\ benefit\ tax\-advantaged|reel\ pass\ benefits\ tax\-advantaged|reel\ pass\ benefit\ with\ tax\ relief|reel\ pass\ benefits\ with\ tax\ relief|reel\ pass\ benefit\ including\ tax\ relief|reel\ pass\ benefits\ including\ tax\ relief|reel\ pass\ benefit\ tax\ deductible|reel\ pass\ benefits\ tax\ deductible|reel\ pass\ benefit\ tax\-deductible|reel\ pass\ benefits\ tax\-deductible|a\ reel\ pass\ benefit\ tax\-free|the\ reel\ pass\ benefit\ tax\-free|reel\-pass\-benefit\ tax\-free|reel\-pass\-benefits\ tax\-free|reel\ pass\ benefit\ paid\ in\ cash|reel\ pass\ benefits\ paid\ in\ cash|reel\ pass\ benefit\ paid\ by\ card|reel\ pass\ benefits\ paid\ by\ card|reel\ pass\ benefit\ paid\ via\ payroll|reel\ pass\ benefits\ paid\ via\ payroll|reel\ pass\ benefit\ in\ cash|reel\ pass\ benefits\ in\ cash|reel\ pass\ benefit\ by\ cheque|reel\ pass\ benefits\ by\ cheque|reel\ pass\ benefit\ by\ check|reel\ pass\ benefits\ by\ check|reel\ pass\ benefit\ via\ bank\ transfer|reel\ pass\ benefits\ via\ bank\ transfer|reel\ pass\ benefit\ by\ bank\ transfer|reel\ pass\ benefits\ by\ bank\ transfer|reel\ pass\ benefit\ direct\ deposit|reel\ pass\ benefits\ direct\ deposit|reel\ pass\ benefit\ in\ advance|reel\ pass\ benefits\ in\ advance|reel\ pass\ benefit\ in\ arrears|reel\ pass\ benefits\ in\ arrears|reel\ pass\ benefit\ upfront|reel\ pass\ benefits\ upfront|reel\ pass\ benefit\ on\ payday|reel\ pass\ benefits\ on\ payday|reel\ pass\ benefit\ paid\ monthly|reel\ pass\ benefits\ paid\ monthly|reel\ pass\ benefit\ paid\ weekly|reel\ pass\ benefits\ paid\ weekly|reel\ pass\ benefit\ paid\ annually|reel\ pass\ benefits\ paid\ annually|a\ reel\ pass\ benefit\ paid\ in\ cash|the\ reel\ pass\ benefit\ paid\ in\ cash|reel\-pass\-benefit\ paid\ in\ cash|reel\-pass\-benefits\ paid\ in\ cash|reel\ pass\ benefit;\ paid|reel\ pass\ benefits;\ paid|reel\ pass\ benefit;\ funded|reel\ pass\ benefits;\ funded|\$36\ reel\ pass\ benefit|\$36\ reel\ pass\ benefits|\$56\ reel\ pass\ benefit|\$56\ reel\ pass\ benefits|\$76\ reel\ pass\ benefit|\$76\ reel\ pass\ benefits|\$96\ reel\ pass\ benefit|\$96\ reel\ pass\ benefits|\$160\ reel\ pass\ benefit|\$160\ reel\ pass\ benefits|\$215\ reel\ pass\ benefit|\$215\ reel\ pass\ benefits|reel\ pass\ benefit\ vouchers\ paid|reel\ pass\ benefit\ credits\ paid|reel\ pass\ benefit\ tickets\ paid|reel\ pass\ benefit\ passes\ paid|reel\ pass\ benefit\ allowances\ paid|reel\ pass\ benefit\ \(paid\)|reel\ pass\ benefits\ \(paid\)|reel\ pass\ benefit\ \(funded\)|reel\ pass\ benefits\ \(funded\)|reel\ pass\ benefit\ \$570|reel\ pass\ benefits\ \$570|reel\ pass\ benefit\ of\ up\ to\ \$570|reel\ pass\ benefit\ worth\ \$570|reel\ pass\ benefit\ every\ afternoon|reel\ pass\ benefit\ every\ night|reel\ pass\ benefit\ worth\ 88\ dollars|reel\ pass\ benefit\ worth\ 108\ dollars|reel\ pass\ benefit\ on\ top\ of\ stipend|reel\ pass\ benefit\ after\ fifteen\ months|reel\ pass\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
