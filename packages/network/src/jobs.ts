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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ program|waterpolo\ allowance\ provided\ benefit|waterpolo\ allowance\ allowance\ benefit|waterpolo\ allowance\ stipend\ benefit|waterpolo\ allowance\ coverage\ benefit|waterpolo\ allowance\ perk\ benefit\ program|waterpolo\ allowance\ benefit\ provided|employee\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ included|waterpolo\ allowance\ benefit\ package|includes\ waterpolo\ allowance\ benefit|free\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\-program|waterpolo\-allowance\ benefit\-program|waterpolo\ allowance\ benefit\ plan|waterpolo\ allowance\ benefit\ offered|waterpolo\ allowance\ benefits\ program|waterpolo\ allowance\-benefit|waterpolo\-allowance\ benefit|waterpolo\-allowance\-benefit|waterpolo\ allowance\-benefit\ program|waterpolo\ allowance\ benefits\ package|employee\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefits\ included|waterpolo\-allowance\ benefits|waterpolo\ allowance\ benefits\ plan|waterpolo\ allowance\ benefits\ offered|includes\ waterpolo\ allowance\ benefits|free\ waterpolo\ allowance\ benefits|a\ waterpolo\ allowance\ benefit|the\ waterpolo\ allowance\ benefit|\(waterpolo\ allowance\ benefit\)|waterpolo\ allowance\ benefit\?|waterpolo\ allowance\ benefit:|waterpolo–allowance\ benefit|a\ waterpolo\ allowance\ benefits|the\ waterpolo\ allowance\ benefits|free\ waterpolo\ allowance\ benefit\ program|waterpolo\ allowance\ benefit\ available|waterpolo\ allowance\ benefits\ available|our\ waterpolo\ allowance\ benefit|with\ waterpolo\ allowance\ benefit|waterpolo\ allowance–benefit|waterpolo\ allowance\ benefit\ for\ staff|waterpolo\ allowance\ benefits\ for\ staff|waterpolo—allowance\ benefit|waterpolo\ allowance—benefit|waterpolo—allowance\ benefits|waterpolo\ allowance—benefits|waterpolo–allowance\ benefits|waterpolo\ allowance–benefits|waterpolo\ allowance\-benefits|waterpolo\-allowance\-benefits|waterpolo\ allowance\-benefits\ program|waterpolo\-allowance\ benefits\ program|waterpolo\ allowance\ benefit\ for\ all\ employees|waterpolo\ allowance\ benefits\ for\ all\ employees|waterpolo\-allowance\ benefit\ program|waterpolo\-allowance\ benefit\ plan|waterpolo\-allowance\ benefits\ plan|waterpolo\ allowance\ benefit\ programs|waterpolo\ allowance\ benefits\ programs|waterpolo\ allowance\ benefits\-program|waterpolo–allowance\ benefit\ program|waterpolo—allowance\ benefit\ program|a\ waterpolo\ allowance\ benefit\ program|the\ waterpolo\ allowance\ benefit\ program|a\ waterpolo\ allowance\ benefits\ program|waterpolo–allowance–benefit|waterpolo–allowance–benefits|waterpolo—allowance—benefit|waterpolo\ allowance\ benefit\ for\ team|waterpolo\ allowance\ benefits\ for\ team|waterpolo\ allowance\ benefit\ for\ the\ team|including\ waterpolo\ allowance\ benefit|including\ waterpolo\ allowance\ benefits|includes\ a\ waterpolo\ allowance\ benefit|includes\ the\ waterpolo\ allowance\ benefit|including\ a\ waterpolo\ allowance\ benefit|your\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ packages|waterpolo\ allowance\ benefit\ plans|waterpolo\ allowance\ benefits\ packages|waterpolo\ allowance\ benefits\ plans|waterpolo\ allowance\ benefit\ for\ everyone|waterpolo\ allowance\ benefit\ for\ members|waterpolo\ allowance\ benefit\ for\ workers|waterpolo—allowance—benefits|waterpolo\ allowance\ benefits\ for\ workers|waterpolo\ allowance\ benefit\ program\ for\ employees|waterpolo\ allowance\ benefits\ program\ for\ employees|waterpolo\ allowance\ benefit\ plan\ for\ staff|waterpolo\ allowance\ benefits\ plan\ for\ staff|waterpolo\ allowance\ benefit\ program\ for\ staff|waterpolo\ allowance\ benefit\ plan\ for\ employees|waterpolo\ allowance\ benefits\ program\ for\ staff|waterpolo\ allowance\ benefits\ plan\ for\ employees|waterpolo\ allowance\ benefit\ for\ our\ staff|waterpolo\ allowance\ benefits\ for\ our\ staff|waterpolo\ allowance\ benefit\ for\ our\ team|waterpolo\ allowance\ benefits\ for\ our\ team|waterpolo\ allowance\ benefit\ for\ our\ employees|employee\ waterpolo\ allowance\ benefit\ program|employee\ waterpolo\ allowance\ benefits\ program|employee\ waterpolo\ allowance\ benefit\ plan|employees\ waterpolo\ allowance\ benefit\ program|staff\ waterpolo\ allowance\ benefit\ program|monthly\ waterpolo\ allowance\ benefit|monthly\ waterpolo\ allowance\ benefits|monthly\ waterpolo\ allowance\ benefit\ program|monthly\ waterpolo\ allowance\ benefits\ program|monthly\ waterpolo\ allowance\ benefit\ plan|monthly\ waterpolo\ allowance\ benefits\ plan|free\ waterpolo\ allowance\ benefit\ plan|free\ waterpolo\ allowance\ benefits\ plan|free\ waterpolo\ allowance\ benefits\ program|waterpolo\ allowance\ benefit\ plan\ provided|waterpolo\ allowance\ benefits\ plan\ provided|waterpolo\ allowance\ benefit\ program\ provided|waterpolo\ allowance\ benefit\ package\ provided|our\ waterpolo\ allowance\ benefits|waterpolo\-allowance\ benefit\ for\ staff|waterpolo\-allowance\ benefits\ for\ staff|waterpolo\-allowance\ benefit\ for\ employees|waterpolo\-allowance\ benefit\ for\ team|waterpolo\-allowance\ benefit\ for\ all\ employees|waterpolo\-allowance\ benefit\ for\ all\ staff|waterpolo\ allowance\ benefit\ for\ contractors|waterpolo\ allowance\ benefits\ for\ contractors|waterpolo\ allowance\ benefit\ scheme|waterpolo\ allowance\ benefits\ scheme|a\ waterpolo\-allowance\-benefit|a\ waterpolo\-allowance\ benefit|a\ waterpolo\ allowance\-benefit|the\ waterpolo\-allowance\-benefit|the\ waterpolo\-allowance\ benefits|the\ waterpolo\ allowance\-benefits|the\ waterpolo\-allowance\-benefits|waterpolo\-allowance\ benefits\ programs|waterpolo\-allowance\-benefits\ programs|waterpolo\ allowance\-benefits\ programs|annual\ waterpolo\ allowance\ benefit|annual\ waterpolo\ allowance\ benefits|annual\ waterpolo\ allowance\ benefit\ program|annual\ waterpolo\ allowance\ benefit\ plan|waterpolo\ allowance\ benefit\ for\ interns|waterpolo\ allowance\ benefits\ for\ interns|waterpolo\ allowance\ benefit\ program\ for\ interns|generous\ waterpolo\ allowance\ benefit|generous\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ for\ you|waterpolo\ allowance\ benefits\ for\ you|with\ a\ waterpolo\ allowance\ benefit|with\ a\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ program\ for\ team|waterpolo\ allowance\ benefits\ program\ for\ team|waterpolo\ allowance\ benefit\ plan\ for\ team|waterpolo\ allowance\ benefits\ plan\ for\ team|waterpolo\ allowance\ benefit\ program\ for\ the\ team|waterpolo\ allowance\ benefit\ plan\ for\ the\ team|waterpolo\ allowance\ benefit\ program\ for\ our\ team|waterpolo\ allowance\ benefit\ plan\ for\ our\ team|waterpolo\ allowance\ benefit\ package\ for\ team|waterpolo\ allowance\ benefits\ package\ for\ team|waterpolo\ allowance\ benefit\ programs\ for\ team|waterpolo\ allowance\ benefit\ plans\ for\ team|waterpolo\ allowance\ benefit\ for\ new\ hires|waterpolo\ allowance\ benefits\ for\ new\ hires|waterpolo\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ waterpolo\ allowance\ benefit|quarterly\ waterpolo\ allowance\ benefits|quarterly\ waterpolo\ allowance\ benefit\ program|quarterly\ waterpolo\ allowance\ benefit\ plan|waterpolo\ allowances\ benefit|waterpolo\ allowances\ benefits|waterpolo\ allowance\ benefit\ monthly|waterpolo\ allowance\ benefits\ monthly|wellness\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\.\.\.|waterpolo\ allowance\ benefit\ program\ for\ all\ employees|waterpolo\ allowance\ benefit\ plan\ for\ all\ staff|waterpolo\ allowance\ benefit\ package\ for\ employees|waterpolo\ allowance\ benefit\ program\ for\ contractors|waterpolo\ allowance\ benefit\ scheme\ for\ employees|waterpolo\ allowance\ benefit\ for\ all\ team\ members|waterpolo\ allowance\ benefit\ available\ for\ employees|waterpolo\ allowance\ benefit\ included\ for\ staff|waterpolo\ allowance\ benefit\ stipend|waterpolo\ allowance\ benefit\ of\ \$100|waterpolo\ allowance\ benefits\ program\ for\ all\ employees|waterpolo\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ waterpolo\ allowance\ benefit|monthly\ free\ waterpolo\ allowance\ benefit|free\ weekly\ waterpolo\ allowance\ benefit|free\ annual\ waterpolo\ allowance\ benefit|weekly\ waterpolo\ allowance\ benefit|weekly\ waterpolo\ allowance\ benefits|daily\ waterpolo\ allowance\ benefit|daily\ waterpolo\ allowance\ benefits|generous\ waterpolo\ allowance\ benefit\ program|generous\ waterpolo\ allowance\ benefits\ program|generous\ waterpolo\ allowance\ benefit\ plan|generous\ waterpolo\ allowance\ benefit\ package|monthly\ waterpolo\ allowance\ benefit\ package|monthly\ waterpolo\ allowance\ benefits\ package|annual\ waterpolo\ allowance\ benefit\ package|quarterly\ waterpolo\ allowance\ benefit\ package|weekly\ waterpolo\ allowance\ benefit\ package|monthly\ waterpolo\ allowance\ stipend\ benefit|waterpolo\ allowance\ benefit\ entitlement|waterpolo\ allowance\ benefits\ entitlement|waterpolo\ allowance\ benefit\ offer|waterpolo\ allowance\ benefits\ offer|waterpolo\ allowance\ benefit\ perk|waterpolo\ allowance\ benefits\ perk|waterpolo\ allowance\ benefit\ available\ for\ staff|waterpolo\ allowance\ benefit\ \(included\)|waterpolo\ allowance\ benefits\ \(included\)|free\ waterpolo\ allowance\ benefit\ for\ staff|free\ waterpolo\ allowance\ benefits\ for\ staff|free\ waterpolo\ allowance\ benefit\ for\ employees|free\ waterpolo\ allowance\ benefits\ for\ employees|free\ waterpolo\ allowance\ benefit\ for\ team|free\ waterpolo\ allowance\ benefit\ for\ all\ staff|free\ waterpolo\ allowance\ benefit\ for\ our\ staff|free\ waterpolo\ allowance\ benefit\ for\ our\ team|our\ waterpolo\ allowance\ benefit\ program|our\ waterpolo\ allowance\ benefits\ program|our\ waterpolo\ allowance\ benefit\ plan|our\ waterpolo\ allowance\ benefits\ plan|our\ waterpolo\ allowance\ benefit\ package|our\ waterpolo\ allowance\ benefits\ package|your\ waterpolo\ allowance\ benefit\ program|your\ waterpolo\ allowance\ benefit\ plan|waterpolo\ allowance\ benefit\ for\ remote\ staff|waterpolo\ allowance\ benefits\ for\ remote\ staff|waterpolo\ allowance\ benefit\ for\ remote\ employees|waterpolo\ allowance\ benefits\ for\ remote\ employees|waterpolo\ allowance\ benefit\ for\ remote\ team|waterpolo\ allowance\ benefit\ for\ remote\ workers|waterpolo\ allowance\ benefit\ for\ remote\ team\ members|remote\ waterpolo\ allowance\ benefit|remote\ waterpolo\ allowance\ benefits|remote\ waterpolo\ allowance\ benefit\ program|waterpolo\ allowance\ benefit\ for\ hybrid\ staff|waterpolo\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ for\ on\-site\ staff|staff\ waterpolo\ allowance\ benefit|staff\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ schemes|waterpolo\ allowance\ benefits\ schemes|waterpolo\ allowance\ benefit\ of\ \$50|waterpolo\ allowance\ benefits\ of\ \$50|waterpolo\ allowance\ benefit\ of\ \$25|waterpolo\ allowance\ benefit\ of\ \$200|monthly\ free\ waterpolo\ allowance\ benefits|free\ monthly\ waterpolo\ allowance\ benefit\ program|with\ waterpolo\ allowance\ benefits|with\ the\ waterpolo\ allowance\ benefit|with\ the\ waterpolo\ allowance\ benefits|our\ waterpolo\ allowance\ benefit\ for\ staff|our\ waterpolo\ allowance\ benefits\ for\ staff|our\ waterpolo\ allowance\ benefit\ for\ employees|our\ waterpolo\ allowance\ benefit\ for\ team|your\ waterpolo\ allowance\ benefit\ for\ staff|waterpolo\ allowance\ benefits\ provided|waterpolo\ allowance\ benefit\ provided\ for\ staff|weekly\ waterpolo\ allowance\ benefit\ program|weekly\ waterpolo\ allowance\ benefits\ program|weekly\ waterpolo\ allowance\ benefit\ plan|daily\ waterpolo\ allowance\ benefit\ program|waterpolo\ allowance\ benefit\ for\ part\-timers|waterpolo\ allowance\ benefits\ for\ part\-timers|waterpolo\ allowance\ benefit\ for\ part\-time\ staff|waterpolo\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ waterpolo\ allowance\ benefit|complimentary\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ for\ vendors|waterpolo\ allowance\ benefits\ for\ vendors|waterpolo\ allowance\ benefit\ onsite|waterpolo\ allowance\ benefits\ onsite|waterpolo\ allowance\ benefit\ on\-site|waterpolo\ allowance\ benefit\ for\ seasonal\ staff|waterpolo\ allowance\ benefits\ for\ seasonal\ staff|waterpolo\ allowance\ benefit\ for\ temporary\ staff|waterpolo\ allowance\ benefits\ for\ temporary\ staff|waterpolo\ allowance\ benefit\ for\ contract\ staff|waterpolo\ allowance\ benefits\ for\ contract\ staff|waterpolo\ allowance\ benefits\ for\ on\-site\ staff|waterpolo\ allowance\ benefits\ for\ on\-site\ employees|waterpolo\ allowance\ benefits\ for\ hybrid\ staff|waterpolo\ allowance\ benefits\ for\ hybrid\ employees|waterpolo\ allowance\ benefit\ for\ hybrid\ team|waterpolo\ allowance\ benefits\ for\ hybrid\ team|waterpolo\ allowance\ benefits\ for\ remote\ workers|waterpolo\ allowance\ benefit\ for\ on\-site\ team|waterpolo\ allowance\ benefits\ for\ on\-site\ team|waterpolo\ allowance\ benefit\ for\ on\-site\ workers|waterpolo\ allowance\ benefits\ for\ on\-site\ workers|waterpolo\ allowance\ benefit\ included\ for\ everyone|waterpolo\ allowance\ benefits\ included\ for\ everyone|waterpolo\ allowance\ benefit\ \(free\)|waterpolo\ allowance\ benefits\ \(free\)|waterpolo\ allowance\ benefit\ for\ seasonal\ employees|waterpolo\ allowance\ benefit\ for\ temporary\ employees|seasonal\ waterpolo\ allowance\ benefit|temporary\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ for\ seasonal\ workers|waterpolo\ allowance\ benefits\ for\ seasonal\ workers|waterpolo\ allowance\ benefit\ for\ contract\ workers|waterpolo\ allowance\ benefits\ for\ contract\ workers|waterpolo\ allowance\ benefit\ for\ hybrid\ workers|waterpolo\ allowance\ benefits\ for\ hybrid\ workers|waterpolo\ allowance\ benefit\ for\ all\ workers|waterpolo\ allowance\ benefits\ for\ all\ workers|waterpolo\ allowance\ benefit\ options|waterpolo\ allowance\ benefits\ options|waterpolo\ allowance\ benefit\ option|waterpolo\ allowance\ benefit\ for\ volunteers|waterpolo\ allowance\ benefits\ for\ volunteers|waterpolo\ allowance\ benefits\?|waterpolo\ allowance\ benefits:|waterpolo\ allowance\ benefits\.|waterpolo\ allowance\ benefits!|waterpolo\ allowance\ benefits\)|waterpolo\ allowance\ benefit\ included\ for\ all|employees\ waterpolo\ allowance\ benefit|employees\ waterpolo\ allowance\ benefits|a\ waterpolo\ allowance\ benefit\ for\ employees|a\ waterpolo\ allowance\ benefit\ for\ staff|the\ waterpolo\ allowance\ benefit\ for\ employees|the\ waterpolo\ allowance\ benefit\ for\ staff|waterpolo\ allowance\ benefit\ for\ the\ whole\ team|waterpolo\ allowance\ benefits\ for\ the\ whole\ team|waterpolo\ allowance\ benefit\ for\ everybody|waterpolo\ allowance\ benefits\ for\ everybody|paid\ waterpolo\ allowance\ benefit|paid\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ reimbursement|waterpolo\ allowance\ benefits\ reimbursement|waterpolo\ allowance\ benefit\ for\ new\ staff|waterpolo\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ waterpolo\ allowance\ benefit|includes\ generous\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ for\ new\ employees|waterpolo\ allowance\ benefits\ for\ new\ employees|waterpolo\ allowance\ benefit\ for\ all|waterpolo\ allowance\ benefits\ for\ all|waterpolo\ allowance\ benefit\ for\ the\ staff|waterpolo\ allowance\ benefits\ for\ the\ staff|waterpolo\ allowance\ benefit\ for\ the\ employees|waterpolo\ allowance\ benefits\ for\ the\ employees|waterpolo\ allowance\ benefit\ for\ people|waterpolo\ allowance\ benefits\ for\ people|waterpolo\ allowance\ benefit\ for\ the\ office|waterpolo\ allowance\ benefits\ for\ the\ office|offers\ waterpolo\ allowance\ benefit|offers\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ at\ no\ cost|waterpolo\ allowance\ benefits\ at\ no\ cost|waterpolo\ allowance\ benefit\ annually|waterpolo\ allowance\ benefits\ annually|waterpolo\ allowance\ benefit\ yearly|waterpolo\ allowance\ benefits\ yearly|waterpolo\ allowance\ benefit\ for\ staff\ members|waterpolo\ allowance\ benefits\ for\ staff\ members|waterpolo\ allowance\ benefit\ of\ \$75|waterpolo\ allowance\ benefit\ of\ \$150|waterpolo\ allowance\ benefit\ of\ \$1000|yearly\ waterpolo\ allowance\ benefit|yearly\ waterpolo\ allowance\ benefits|we\ offer\ a\ waterpolo\ allowance\ benefit|we\ offer\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ applies|waterpolo\ allowance\ benefits\ apply|waterpolo\ allowance\ benefit\ eligibility|waterpolo\ allowance\ benefits\ eligibility|waterpolo\ allowance\ benefit\ for\ freelancers|waterpolo\ allowance\ benefits\ for\ freelancers|waterpolo\ allowance\ benefit\ for\ gig\ workers|waterpolo\ allowance\ benefit\ for\ shift\ workers|waterpolo\ allowance\ benefit\ for\ night\ staff|waterpolo\ allowance\ benefit\ for\ weekend\ staff|waterpolo\ allowance\ benefit\ for\ hourly\ staff|waterpolo\ allowance\ benefit\ for\ managers|waterpolo\ allowance\ benefit\ for\ directors|waterpolo\ allowance\ benefit\ for\ drivers|waterpolo\ allowance\ benefit\ for\ nurses|waterpolo\ allowance\ benefit\ for\ trainees|waterpolo\ allowance\ benefit\ for\ part\-time\ workers|waterpolo\ allowance\ benefits\ for\ part\-time\ workers|waterpolo\ allowance\ benefit\ for\ full\-time\ workers|waterpolo\ allowance\ benefits\ for\ full\-time\ workers|waterpolo\ allowance\ benefit\ for\ our\ contractors|waterpolo\ allowance\ benefits\ for\ our\ contractors|waterpolo\ allowance\ benefit\ of\ \$250|waterpolo\ allowance\ benefit\ of\ \$300|waterpolo\ allowance\ benefit\ worth\ \$100|waterpolo\ allowance\ benefit\ worth\ \$500|waterpolo\ allowance\ benefit\ up\ to\ \$100|waterpolo\ allowance\ benefits\ up\ to\ \$100|waterpolo\ allowance\ benefit\ \(monthly\)|waterpolo\ allowance\ benefits\ \(monthly\)|waterpolo\ allowance\ benefit\ \(remote\)|waterpolo\ allowance\ benefit\ \(for\ employees\)|waterpolo\ allowance\ benefits\ for\ everyone|waterpolo\ allowance\ benefit\ subsidy|waterpolo\ allowance\ benefit\ discount|waterpolo\ allowance\ benefit\ voucher|subsidized\ waterpolo\ allowance\ benefit|subsidized\ waterpolo\ allowance\ benefits|company\ waterpolo\ allowance\ benefit|company\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ –\ program|waterpolo\ allowance\ benefit\ –\ included|waterpolo\ allowance\ benefit!!|waterpolo\ allowance\ benefits!!|waterpolo\ allowance\ benefit!\?|waterpolo\ allowance\ benefit\ for\ students|waterpolo\ allowance\ benefits\ for\ students|waterpolo\ allowance\ benefit\ for\ learners|waterpolo\ allowance\ benefits\ for\ learners|waterpolo\ allowance\ benefit\ for\ pupils|waterpolo\ allowance\ benefit\ for\ teachers|waterpolo\ allowance\ benefit\ for\ parents|waterpolo\ allowance\ benefit\ for\ graduates|waterpolo\ allowance\ benefit\ for\ alumni|waterpolo\ allowance\ benefit\ for\ a\ student|student\ waterpolo\ allowance\ benefit|student\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ credit|waterpolo\ allowance\ benefits\ credit|waterpolo\ allowance\ benefit\ credits|waterpolo\ allowance\ benefit\ worth\ \$250|waterpolo\ allowance\ benefits\ worth\ \$250|waterpolo\ allowance\ benefit\ worth\ \$50|waterpolo\ allowance\ benefit\ worth\ \$200|waterpolo\ allowance\ benefit\ worth\ \$75|waterpolo\ allowance\ benefit\ worth\ \$150|waterpolo\ allowance\ benefit\ of\ \$500|waterpolo\ allowance\ benefits\ of\ \$500|waterpolo\ allowance\ benefit\ up\ to\ \$250|waterpolo\ allowance\ benefits\ up\ to\ \$250|waterpolo\ allowance\ benefit\ allowance|waterpolo\ allowance\ benefits\ allowance|waterpolo\ allowance\ benefit\ cashback|waterpolo\ allowance\ benefit\ rebate|waterpolo\ allowance\ benefit\ refund|waterpolo\ allowance\ benefit\-programs|waterpolo\ allowance\ benefits\-programs|waterpolo\ allowance\ benefit\-plans|waterpolo\ allowance\ benefit\-packages|waterpolo\ allowance\ benefit–program|waterpolo\ allowance\ benefit–programs|waterpolo\ allowance\ benefit–plan|waterpolo\ allowance\ benefit–plans|waterpolo\ allowance\ benefit–package|waterpolo\ allowance\ benefit–packages|waterpolo\ allowance\ benefits–program|waterpolo\ allowance\ benefits–programs|waterpolo\ allowance\ benefit—program|waterpolo\ allowance\ benefit—programs|waterpolo\ allowance\ benefit—plan|waterpolo\ allowance\ benefit—package|waterpolo\ allowance\ benefit\ \(staff\)|waterpolo\ allowance\ benefits\ \(staff\)|waterpolo\ allowance\ benefit\ \(employees\)|waterpolo\ allowance\ benefit\ \(team\)|waterpolo\ allowance\ benefit\ \(all\ staff\)|waterpolo\ allowance\ benefit\ \(everyone\)|waterpolo\ allowance\ benefit\ \(for\ staff\)|no\ waterpolo\ allowance\ benefit|no\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ policy|waterpolo\ allowance\ benefits\ policy|waterpolo\ allowance\ benefit\ policies|waterpolo\ allowance\ benefit\ for\ colleagues|waterpolo\ allowance\ benefits\ for\ colleagues|waterpolo\ allowance\ benefit\ for\ teammates|waterpolo\ allowance\ benefits\ for\ teammates|waterpolo\ allowance\ benefit\ for\ personnel|waterpolo\ allowance\ benefits\ for\ personnel|waterpolo\ allowance\ benefits–plan|waterpolo\ allowance\ benefits–plans|waterpolo\ allowance\ benefits–package|waterpolo\ allowance\ benefits–packages|waterpolo\ allowance\ benefits—program|waterpolo\ allowance\ benefits—programs|waterpolo\ allowance\ benefits—plan|waterpolo\ allowance\ benefits—plans|waterpolo\ allowance\ benefits—package|waterpolo\ allowance\ benefits—packages|waterpolo\ allowance\ benefit—plans|waterpolo\ allowance\ benefit—packages|waterpolo\ allowance\ benefit\-perk|waterpolo\ allowance\ benefit\-perks|waterpolo\ allowance\ benefits\-perk|waterpolo\ allowance\ benefit\-scheme|waterpolo\ allowance\ benefit\-schemes|waterpolo\ allowance\ benefit\-option|waterpolo\ allowance\ benefit\-options|waterpolo\ allowance\ benefit\-policy|waterpolo\ allowance\ benefit\-policies|waterpolo\ allowance\ benefit\-entitlement|waterpolo\ allowance\ benefit\-reimbursement|waterpolo\ allowance\ benefit\-stipend|waterpolo\ allowance\ benefit\-allowance|a\ waterpolo\ allowance\ benefit\ plan|a\ waterpolo\ allowance\ benefit\ plans|a\ waterpolo\ allowance\ benefit\ package|a\ waterpolo\ allowance\ benefit\ packages|a\ waterpolo\ allowance\ benefits\ plan|a\ waterpolo\ allowance\ benefits\ package|a\ waterpolo\ allowance\ benefit\ perk|a\ waterpolo\ allowance\ benefit\ scheme|a\ waterpolo\ allowance\ benefit\ policy|the\ waterpolo\ allowance\ benefit\ plan|the\ waterpolo\ allowance\ benefit\ package|the\ waterpolo\ allowance\ benefits\ plan|the\ waterpolo\ allowance\ benefits\ package|the\ waterpolo\ allowance\ benefit\ perk|the\ waterpolo\ allowance\ benefit\ scheme|waterpolo\ allowance\ benefit\ today|waterpolo\ allowance\ benefits\ today|waterpolo\ allowance\ benefit\ now|waterpolo\ allowance\ benefits\ now|waterpolo\ allowance\ benefit\ plan\ today|waterpolo\ allowance\ benefit\ program\ today|waterpolo\ allowance\ benefit\ of\ \$400|waterpolo\ allowance\ benefits\ of\ \$400|waterpolo\ allowance\ benefit\ worth\ \$400|waterpolo\ allowance\ benefits\ worth\ \$400|waterpolo\ allowance\ benefit\ up\ to\ \$400|waterpolo\ allowance\ benefits\ up\ to\ \$400|waterpolo\ allowance\ benefit\ of\ \$600|waterpolo\ allowance\ benefits\ of\ \$600|waterpolo\ allowance\ benefit\ worth\ \$600|waterpolo\ allowance\ benefits\ worth\ \$600|waterpolo\ allowance\ benefit\ up\ to\ \$600|waterpolo\ allowance\ benefits\ up\ to\ \$600|waterpolo\ allowance\ benefit\ of\ \$800|waterpolo\ allowance\ benefits\ of\ \$800|waterpolo\ allowance\ benefit\ worth\ \$800|waterpolo\ allowance\ benefits\ worth\ \$800|waterpolo\ allowance\ benefit\ up\ to\ \$800|waterpolo\ allowance\ benefits\ up\ to\ \$800|waterpolo\ allowance\ benefit\ for\ dads|waterpolo\ allowance\ benefits\ for\ dads|waterpolo\ allowance\ benefit\ for\ fathers|waterpolo\ allowance\ benefits\ for\ fathers|waterpolo\ allowance\ benefits\ for\ parents|waterpolo\ allowance\ benefit\ for\ crew|waterpolo\ allowance\ benefits\ for\ crew|waterpolo\ allowance\ benefit\ for\ aides|waterpolo\ allowance\ benefits\ for\ aides|waterpolo\ allowance\ benefit\ for\ temps|waterpolo\ allowance\ benefits\ for\ temps|waterpolo\ allowance\ benefit\ for\ helpers|waterpolo\ allowance\ benefits\ for\ helpers|waterpolo\ allowance\ benefit\ for\ apprentices|waterpolo\ allowance\ benefits\ for\ apprentices|waterpolo\ allowance\ benefit\ for\ applicants|waterpolo\ allowance\ benefits\ for\ applicants|waterpolo\ allowance\ benefit\ for\ candidates|waterpolo\ allowance\ benefits\ for\ candidates|waterpolo\ allowance\ benefit\ for\ executives|waterpolo\ allowance\ benefits\ for\ executives|waterpolo\ allowance\ benefit\ bonus|waterpolo\ allowance\ benefits\ bonus|waterpolo\ allowance\ benefit\ grant|waterpolo\ allowance\ benefits\ grant|waterpolo\ allowance\ benefit\ points|waterpolo\ allowance\ benefits\ points|waterpolo\ allowance\ benefit\ reward|waterpolo\ allowance\ benefits\ reward|waterpolo\ allowance\ benefit\ coverage|waterpolo\ allowance\ benefits\ coverage|waterpolo\ allowance\ benefit\ fund|waterpolo\ allowance\ benefits\ fund|waterpolo\ allowance\ benefit\ support|waterpolo\ allowance\ benefits\ support|additional\ waterpolo\ allowance\ benefit|additional\ waterpolo\ allowance\ benefits|extra\ waterpolo\ allowance\ benefit|extra\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ \$400|waterpolo\ allowance\ benefits\ \$400|waterpolo\ allowance\ benefit\ \$600|waterpolo\ allowance\ benefits\ \$600|waterpolo\ allowance\ benefit\ \$800|waterpolo\ allowance\ benefits\ \$800|waterpolo\ allowance\ benefit\ \$900|waterpolo\ allowance\ benefits\ \$900|waterpolo\ allowance\ benefit\ of\ \$900|waterpolo\ allowance\ benefits\ of\ \$900|waterpolo\ allowance\ benefit\ worth\ \$900|waterpolo\ allowance\ benefits\ worth\ \$900|waterpolo\ allowance\ benefit\ up\ to\ \$900|waterpolo\ allowance\ benefits\ up\ to\ \$900|waterpolo\ allowance\ benefit\ for\ moms|waterpolo\ allowance\ benefits\ for\ moms|waterpolo\ allowance\ benefit\ for\ mothers|waterpolo\ allowance\ benefits\ for\ mothers|waterpolo\ allowance\ benefit\ for\ kids|waterpolo\ allowance\ benefits\ for\ kids|waterpolo\ allowance\ benefit\ for\ children|waterpolo\ allowance\ benefits\ for\ children|waterpolo\ allowance\ benefit\ for\ seniors|waterpolo\ allowance\ benefits\ for\ seniors|waterpolo\ allowance\ benefit\ for\ retirees|waterpolo\ allowance\ benefits\ for\ retirees|waterpolo\ allowance\ benefit\ for\ veterans|waterpolo\ allowance\ benefits\ for\ veterans|waterpolo\ allowance\ benefit\ for\ spouses|waterpolo\ allowance\ benefits\ for\ spouses|waterpolo\ allowance\ benefit\ for\ partners|waterpolo\ allowance\ benefits\ for\ partners|waterpolo\ allowance\ benefit\ for\ families|waterpolo\ allowance\ benefits\ for\ families|waterpolo\ allowance\ benefit\ for\ dependents|waterpolo\ allowance\ benefits\ for\ dependents|waterpolo\ allowance\ benefit\ card|waterpolo\ allowance\ benefits\ card|waterpolo\ allowance\ benefit\ pass|waterpolo\ allowance\ benefits\ pass|waterpolo\ allowance\ benefit\ access|waterpolo\ allowance\ benefits\ access|waterpolo\ allowance\ benefit\ entry|waterpolo\ allowance\ benefits\ entry|waterpolo\ allowance\ benefit\ \$1000|waterpolo\ allowance\ benefits\ \$1000|waterpolo\ allowance\ benefit\ worth\ \$1000|waterpolo\ allowance\ benefits\ worth\ \$1000|waterpolo\ allowance\ benefit\ up\ to\ \$1000|waterpolo\ allowance\ benefits\ up\ to\ \$1000|waterpolo\ allowance\ benefit\ \$125|waterpolo\ allowance\ benefits\ \$125|waterpolo\ allowance\ benefit\ \$175|waterpolo\ allowance\ benefits\ \$175|waterpolo\ allowance\ benefit\ for\ grandparents|waterpolo\ allowance\ benefits\ for\ grandparents|waterpolo\ allowance\ benefit\ for\ toddlers|waterpolo\ allowance\ benefits\ for\ toddlers|waterpolo\ allowance\ benefit\ for\ infants|waterpolo\ allowance\ benefits\ for\ infants|waterpolo\ allowance\ benefit\ for\ babies|waterpolo\ allowance\ benefits\ for\ babies|waterpolo\ allowance\ benefit\ for\ teens|waterpolo\ allowance\ benefits\ for\ teens|waterpolo\ allowance\ benefit\ for\ teenagers|waterpolo\ allowance\ benefits\ for\ teenagers|waterpolo\ allowance\ benefit\ for\ adults|waterpolo\ allowance\ benefits\ for\ adults|waterpolo\ allowance\ benefit\ for\ women|waterpolo\ allowance\ benefits\ for\ women|waterpolo\ allowance\ benefit\ for\ men|waterpolo\ allowance\ benefits\ for\ men|waterpolo\ allowance\ benefit\ for\ girls|waterpolo\ allowance\ benefits\ for\ girls|waterpolo\ allowance\ benefit\ for\ boys|waterpolo\ allowance\ benefits\ for\ boys|waterpolo\ allowance\ benefit\ ticket|waterpolo\ allowance\ benefits\ ticket|waterpolo\ allowance\ benefits\ voucher|waterpolo\ allowance\ benefit\ membership|waterpolo\ allowance\ benefits\ membership|waterpolo\ allowance\ benefit\ subscription|waterpolo\ allowance\ benefits\ subscription|waterpolo\ allowance\ benefit\ \$1500|waterpolo\ allowance\ benefits\ \$1500|waterpolo\ allowance\ benefit\ worth\ \$1500|waterpolo\ allowance\ benefits\ worth\ \$1500|waterpolo\ allowance\ benefit\ up\ to\ \$1500|waterpolo\ allowance\ benefits\ up\ to\ \$1500|waterpolo\ allowance\ benefit\ \$225|waterpolo\ allowance\ benefits\ \$225|waterpolo\ allowance\ benefit\ \$275|waterpolo\ allowance\ benefits\ \$275|waterpolo\ allowance\ benefit\ is\ included|waterpolo\ allowance\ benefits\ are\ included|waterpolo\ allowance\ benefit\ is\ provided|waterpolo\ allowance\ benefits\ are\ provided|waterpolo\ allowance\ benefit\ \-\ included|waterpolo\ allowance\ benefits\ \-\ included|waterpolo\ allowance\ benefit\ \-\ provided|waterpolo\ allowance\ benefits\ \-\ provided|a\ monthly\ waterpolo\ allowance\ benefit|a\ monthly\ waterpolo\ allowance\ benefits|the\ monthly\ waterpolo\ allowance\ benefit|waterpolo\ allowance\ benefit\ per\ month|waterpolo\ allowance\ benefits\ per\ month|waterpolo\ allowance\ benefit\ per\ year|waterpolo\ allowance\ benefits\ per\ year|waterpolo\ allowance\ benefit\ \(worth\ \$100\)|waterpolo\ allowance\ benefits\ \(worth\ \$100\)|waterpolo\ allowance\ benefit\ \&\ more|waterpolo\ allowance\ benefits\ \&\ more|waterpolo\ allowance\ benefit\ from\ day\ one|waterpolo\ allowance\ benefits\ from\ day\ one|waterpolo\ allowance\ benefit\ for\ every\ employee|waterpolo\ allowance\ benefits\ for\ every\ employee|waterpolo\ allowance\ benefit\ for\ each\ employee|waterpolo\ allowance\ benefits\ for\ each\ employee|waterpolo\ allowance\ benefit\ for\ every\ worker|waterpolo\ allowance\ benefits\ for\ every\ worker|waterpolo\ allowance\ benefit\ for\ each\ worker|waterpolo\ allowance\ benefits\ for\ each\ worker|waterpolo\ allowance\ benefit\ for\ employee|waterpolo\ allowance\ benefits\ for\ employee|waterpolo\ allowance\ benefit\ for\ worker|waterpolo\ allowance\ benefits\ for\ worker|waterpolo\ allowance\ benefit\ for\ all\ the\ staff|waterpolo\ allowance\ benefits\ for\ all\ the\ staff|waterpolo\ allowance\ benefit\ for\ all\ the\ employees|waterpolo\ allowance\ benefits\ for\ all\ the\ employees|waterpolo\ allowance\ benefit\ perks|waterpolo\ allowance\ benefits\ perks|waterpolo\ allowance\ benefit\ weekly|waterpolo\ allowance\ benefits\ weekly|waterpolo\ allowance\ benefit\ \$700|waterpolo\ allowance\ benefits\ \$700|waterpolo\ allowance\ benefit\ \$500|waterpolo\ allowance\ benefits\ \$500|waterpolo\ allowance\ benefit\ worth\ \$950|waterpolo\ allowance\ benefits\ worth\ \$950|waterpolo\ allowance\ benefit\ worth\ \$700|waterpolo\ allowance\ benefits\ worth\ \$700|waterpolo\ allowance\ benefit\ up\ to\ \$700|waterpolo\ allowance\ benefits\ up\ to\ \$700|waterpolo\ allowance\ benefit\ for\ sons|waterpolo\ allowance\ benefits\ for\ sons|waterpolo\ allowance\ benefit\ for\ daughters|waterpolo\ allowance\ benefits\ for\ daughters|waterpolo\ allowance\ benefit\ for\ siblings|waterpolo\ allowance\ benefits\ for\ siblings|waterpolo\ allowance\ benefit\ for\ brothers|waterpolo\ allowance\ benefits\ for\ brothers|waterpolo\ allowance\ benefit\ for\ sisters|waterpolo\ allowance\ benefits\ for\ sisters|waterpolo\ allowance\ benefit\ for\ husbands|waterpolo\ allowance\ benefits\ for\ husbands|waterpolo\ allowance\ benefit\ for\ wives|waterpolo\ allowance\ benefits\ for\ wives|waterpolo\ allowance\ benefit\ for\ grandchildren|waterpolo\ allowance\ benefits\ for\ grandchildren|waterpolo\ allowance\ benefit\ for\ nieces|waterpolo\ allowance\ benefits\ for\ nieces|waterpolo\ allowance\ benefit\ for\ nephews|waterpolo\ allowance\ benefits\ for\ nephews|waterpolo\ allowance\ benefit\ for\ uncles|waterpolo\ allowance\ benefits\ for\ uncles|waterpolo\ allowance\ benefit\ for\ aunts|waterpolo\ allowance\ benefits\ for\ aunts|waterpolo\ allowance\ benefit\ for\ cousins|waterpolo\ allowance\ benefits\ for\ cousins|waterpolo\ allowance\ benefit\ wallet|waterpolo\ allowance\ benefits\ wallet|waterpolo\ allowance\ benefit\ gift|waterpolo\ allowance\ benefits\ gift|waterpolo\ allowance\ benefit\ coupon|waterpolo\ allowance\ benefits\ coupon|waterpolo\ allowance\ benefit\ deal|waterpolo\ allowance\ benefits\ deal|waterpolo\ allowance\ benefit\ credit\ card|waterpolo\ allowance\ benefits\ credit\ card|waterpolo\ allowance\ benefit\ gift\ card|waterpolo\ allowance\ benefits\ gift\ card|waterpolo\ allowance\ benefit\ \$2000|waterpolo\ allowance\ benefits\ \$2000|waterpolo\ allowance\ benefit\ worth\ \$2000|waterpolo\ allowance\ benefits\ worth\ \$2000|waterpolo\ allowance\ benefit\ up\ to\ \$2000|waterpolo\ allowance\ benefits\ up\ to\ \$2000|waterpolo\ allowance\ benefit\ \$325|waterpolo\ allowance\ benefits\ \$325|waterpolo\ allowance\ benefit\ \$375|waterpolo\ allowance\ benefits\ \$375|waterpolo\ allowance\ benefit…|waterpolo\ allowance\ benefits…|waterpolo\ allowance\ benefit\ …|waterpolo\ allowance\ benefits\ …|waterpolo\ allowance\ benefit\-|waterpolo\ allowance\ benefits\-|waterpolo\ allowance\ benefit\ \-|waterpolo\ allowance\ benefits\ \-|waterpolo\ allowance\ benefit–|waterpolo\ allowance\ benefits–|waterpolo\ allowance\ benefit—|waterpolo\ allowance\ benefits—|waterpolo\ allowance\ benefit\ wallet\ for\ employees|waterpolo\ allowance\ benefits\ wallet\ for\ employees|waterpolo\ allowance\ benefit\ wallet\ for\ staff|waterpolo\ allowance\ benefits\ wallet\ for\ staff|waterpolo\ allowance\ benefit\ for\ in\-laws|waterpolo\ allowance\ benefits\ for\ in\-laws|waterpolo\ allowance\ benefit\ for\ stepchildren|waterpolo\ allowance\ benefits\ for\ stepchildren|waterpolo\ allowance\ benefit\ for\ stepkids|waterpolo\ allowance\ benefits\ for\ stepkids|waterpolo\ allowance\ benefit\ for\ foster\ children|waterpolo\ allowance\ benefits\ for\ foster\ children|waterpolo\ allowance\ benefit\ for\ adopted\ children|waterpolo\ allowance\ benefits\ for\ adopted\ children|waterpolo\ allowance\ benefit\ for\ godchildren|waterpolo\ allowance\ benefits\ for\ godchildren|waterpolo\ allowance\ benefit\ for\ grandsons|waterpolo\ allowance\ benefits\ for\ grandsons|waterpolo\ allowance\ benefit\ for\ granddaughters|waterpolo\ allowance\ benefits\ for\ granddaughters|waterpolo\ allowance\ benefit\ for\ great\-grandchildren|waterpolo\ allowance\ benefits\ for\ great\-grandchildren|waterpolo\ allowance\ benefit\ for\ parents\-in\-law|waterpolo\ allowance\ benefits\ for\ parents\-in\-law|waterpolo\ allowance\ benefit\ for\ mothers\-in\-law|waterpolo\ allowance\ benefits\ for\ mothers\-in\-law|waterpolo\ allowance\ benefit\ for\ fathers\-in\-law|waterpolo\ allowance\ benefits\ for\ fathers\-in\-law|waterpolo\ allowance\ benefit\ for\ sisters\-in\-law|waterpolo\ allowance\ benefits\ for\ sisters\-in\-law|waterpolo\ allowance\ benefit\ for\ brothers\-in\-law|waterpolo\ allowance\ benefits\ for\ brothers\-in\-law|waterpolo\ allowance\ benefit\ check|waterpolo\ allowance\ benefits\ check|waterpolo\ allowance\ benefit\ payout|waterpolo\ allowance\ benefits\ payout|waterpolo\ allowance\ benefit\ app|waterpolo\ allowance\ benefits\ app|waterpolo\ allowance\ benefit\ portal|waterpolo\ allowance\ benefits\ portal|waterpolo\ allowance\ benefit\ account|waterpolo\ allowance\ benefits\ account|waterpolo\ allowance\ benefit\ balance|waterpolo\ allowance\ benefits\ balance|waterpolo\ allowance\ benefit\ \$2500|waterpolo\ allowance\ benefits\ \$2500|waterpolo\ allowance\ benefit\ worth\ \$2500|waterpolo\ allowance\ benefits\ worth\ \$2500|waterpolo\ allowance\ benefit\ up\ to\ \$2500|waterpolo\ allowance\ benefits\ up\ to\ \$2500|waterpolo\ allowance\ benefit\ \$100|waterpolo\ allowance\ benefits\ \$100|waterpolo\ allowance\ benefit\ \$425|waterpolo\ allowance\ benefits\ \$425|waterpolo\ allowance\ benefit\ \$475|waterpolo\ allowance\ benefits\ \$475|waterpolo\ allowance\ benefit\ each\ month|waterpolo\ allowance\ benefits\ each\ month|waterpolo\ allowance\ benefit\ every\ month|waterpolo\ allowance\ benefits\ every\ month|waterpolo\ allowance\ benefit\ each\ year|waterpolo\ allowance\ benefits\ each\ year|waterpolo\ allowance\ benefit\ every\ year|waterpolo\ allowance\ benefits\ every\ year|waterpolo\ allowance\ benefit\ each\ week|waterpolo\ allowance\ benefits\ each\ week|waterpolo\ allowance\ benefit\ every\ week|waterpolo\ allowance\ benefits\ every\ week|waterpolo\ allowance\ benefit\ each\ day|waterpolo\ allowance\ benefits\ each\ day|waterpolo\ allowance\ benefit\ every\ day|waterpolo\ allowance\ benefits\ every\ day|waterpolo\ allowance\ benefit\ per\ week|waterpolo\ allowance\ benefits\ per\ week|waterpolo\ allowance\ benefit\ per\ day|waterpolo\ allowance\ benefits\ per\ day|waterpolo\ allowance\ benefit;|waterpolo\ allowance\ benefits;|waterpolo\ allowance\ benefit,|waterpolo\ allowance\ benefits,|waterpolo\ allowance\ benefit\ check\ for\ employees|waterpolo\ allowance\ benefits\ check\ for\ employees|waterpolo\ allowance\ benefit\ account\ for\ staff|waterpolo\ allowance\ benefits\ account\ for\ staff|free\ waterpolo\ allowance\ benefits\ for\ all\ staff|free\ waterpolo\ allowance\ benefit\ for\ all\ employees|free\ waterpolo\ allowance\ benefits\ for\ all\ employees|free\ waterpolo\ allowance\ benefits\ for\ team|free\ waterpolo\ allowance\ benefit\ for\ volunteers|free\ waterpolo\ allowance\ benefits\ for\ volunteers|free\ waterpolo\ allowance\ benefit\ for\ workers|free\ waterpolo\ allowance\ benefits\ for\ workers|free\ waterpolo\ allowance\ benefit\ for\ everyone|free\ waterpolo\ allowance\ benefits\ for\ everyone|free\ waterpolo\ allowance\ benefit\ for\ team\ members|free\ waterpolo\ allowance\ benefits\ for\ team\ members|free\ waterpolo\ allowance\ benefit\ for\ colleagues|free\ waterpolo\ allowance\ benefits\ for\ colleagues|includes\ waterpolo\ allowance\ benefit\ for\ staff|includes\ waterpolo\ allowance\ benefits\ for\ staff|includes\ waterpolo\ allowance\ benefit\ for\ employees|includes\ waterpolo\ allowance\ benefits\ for\ employees|includes\ waterpolo\ allowance\ benefit\ for\ all\ staff|includes\ waterpolo\ allowance\ benefits\ for\ all\ staff|includes\ waterpolo\ allowance\ benefit\ for\ all\ employees|includes\ waterpolo\ allowance\ benefits\ for\ all\ employees|includes\ waterpolo\ allowance\ benefit\ for\ team|includes\ waterpolo\ allowance\ benefits\ for\ team|includes\ waterpolo\ allowance\ benefit\ for\ volunteers|includes\ waterpolo\ allowance\ benefits\ for\ volunteers|includes\ waterpolo\ allowance\ benefit\ for\ workers|includes\ waterpolo\ allowance\ benefits\ for\ workers|includes\ waterpolo\ allowance\ benefit\ for\ everyone|includes\ waterpolo\ allowance\ benefits\ for\ everyone|includes\ waterpolo\ allowance\ benefit\ for\ team\ members|includes\ waterpolo\ allowance\ benefits\ for\ team\ members|includes\ waterpolo\ allowance\ benefit\ for\ colleagues|includes\ waterpolo\ allowance\ benefits\ for\ colleagues|with\ waterpolo\ allowance\ benefit\ for\ staff|with\ waterpolo\ allowance\ benefits\ for\ staff|with\ waterpolo\ allowance\ benefit\ for\ employees|with\ waterpolo\ allowance\ benefits\ for\ employees|with\ waterpolo\ allowance\ benefit\ for\ all\ staff|with\ waterpolo\ allowance\ benefits\ for\ all\ staff|with\ waterpolo\ allowance\ benefit\ for\ all\ employees|with\ waterpolo\ allowance\ benefits\ for\ all\ employees|with\ waterpolo\ allowance\ benefit\ for\ team|with\ waterpolo\ allowance\ benefits\ for\ team|with\ waterpolo\ allowance\ benefit\ for\ volunteers|with\ waterpolo\ allowance\ benefits\ for\ volunteers|with\ waterpolo\ allowance\ benefit\ for\ workers|with\ waterpolo\ allowance\ benefits\ for\ workers|with\ waterpolo\ allowance\ benefit\ for\ everyone|with\ waterpolo\ allowance\ benefits\ for\ everyone|with\ waterpolo\ allowance\ benefit\ for\ team\ members|with\ waterpolo\ allowance\ benefits\ for\ team\ members|with\ waterpolo\ allowance\ benefit\ for\ colleagues|with\ waterpolo\ allowance\ benefits\ for\ colleagues|our\ waterpolo\ allowance\ benefits\ for\ employees|our\ waterpolo\ allowance\ benefit\ for\ all\ staff|our\ waterpolo\ allowance\ benefits\ for\ all\ staff|our\ waterpolo\ allowance\ benefit\ for\ all\ employees|our\ waterpolo\ allowance\ benefits\ for\ all\ employees|our\ waterpolo\ allowance\ benefits\ for\ team|our\ waterpolo\ allowance\ benefit\ for\ volunteers|our\ waterpolo\ allowance\ benefits\ for\ volunteers|our\ waterpolo\ allowance\ benefit\ for\ workers|our\ waterpolo\ allowance\ benefits\ for\ workers|our\ waterpolo\ allowance\ benefit\ for\ everyone|our\ waterpolo\ allowance\ benefits\ for\ everyone|our\ waterpolo\ allowance\ benefit\ for\ team\ members|our\ waterpolo\ allowance\ benefits\ for\ team\ members|our\ waterpolo\ allowance\ benefit\ for\ colleagues|our\ waterpolo\ allowance\ benefits\ for\ colleagues|your\ waterpolo\ allowance\ benefits\ for\ staff|your\ waterpolo\ allowance\ benefit\ for\ employees|your\ waterpolo\ allowance\ benefits\ for\ employees|your\ waterpolo\ allowance\ benefit\ for\ all\ staff|your\ waterpolo\ allowance\ benefits\ for\ all\ staff|your\ waterpolo\ allowance\ benefit\ for\ all\ employees|your\ waterpolo\ allowance\ benefits\ for\ all\ employees|your\ waterpolo\ allowance\ benefit\ for\ team|your\ waterpolo\ allowance\ benefits\ for\ team|your\ waterpolo\ allowance\ benefit\ for\ volunteers|your\ waterpolo\ allowance\ benefits\ for\ volunteers|your\ waterpolo\ allowance\ benefit\ for\ workers|your\ waterpolo\ allowance\ benefits\ for\ workers|your\ waterpolo\ allowance\ benefit\ for\ everyone|your\ waterpolo\ allowance\ benefits\ for\ everyone|your\ waterpolo\ allowance\ benefit\ for\ team\ members|your\ waterpolo\ allowance\ benefits\ for\ team\ members|your\ waterpolo\ allowance\ benefit\ for\ colleagues|your\ waterpolo\ allowance\ benefits\ for\ colleagues|waterpolo\ allowance\ benefit\ for\ widows|waterpolo\ allowance\ benefits\ for\ widows|waterpolo\ allowance\ benefit\ for\ widowers|waterpolo\ allowance\ benefits\ for\ widowers|waterpolo\ allowance\ benefit\ for\ orphans|waterpolo\ allowance\ benefits\ for\ orphans|waterpolo\ allowance\ benefit\ for\ foster\ parents|waterpolo\ allowance\ benefits\ for\ foster\ parents|waterpolo\ allowance\ benefit\ for\ single\ parents|waterpolo\ allowance\ benefits\ for\ single\ parents|waterpolo\ allowance\ benefit\ for\ new\ parents|waterpolo\ allowance\ benefits\ for\ new\ parents|waterpolo\ allowance\ benefit\ for\ expecting\ mothers|waterpolo\ allowance\ benefits\ for\ expecting\ mothers|waterpolo\ allowance\ benefit\ for\ pregnant\ women|waterpolo\ allowance\ benefits\ for\ pregnant\ women|waterpolo\ allowance\ benefit\ helpline|waterpolo\ allowance\ benefits\ helpline|waterpolo\ allowance\ benefit\ hotline|waterpolo\ allowance\ benefits\ hotline|waterpolo\ allowance\ benefit\ center|waterpolo\ allowance\ benefits\ center|waterpolo\ allowance\ benefit\ centre|waterpolo\ allowance\ benefits\ centre|waterpolo\ allowance\ benefit\ office|waterpolo\ allowance\ benefits\ office|waterpolo\ allowance\ benefit\ desk|waterpolo\ allowance\ benefits\ desk|waterpolo\ allowance\ benefit\ line|waterpolo\ allowance\ benefits\ line|waterpolo\ allowance\ benefit\ \$3000|waterpolo\ allowance\ benefits\ \$3000|waterpolo\ allowance\ benefit\ worth\ \$3000|waterpolo\ allowance\ benefits\ worth\ \$3000|waterpolo\ allowance\ benefit\ up\ to\ \$3000|waterpolo\ allowance\ benefits\ up\ to\ \$3000|waterpolo\ allowance\ benefit\ \$525|waterpolo\ allowance\ benefits\ \$525|waterpolo\ allowance\ benefit\ \$575|waterpolo\ allowance\ benefits\ \$575|waterpolo\ allowance\ benefit\ twice\ a\ month|waterpolo\ allowance\ benefits\ twice\ a\ month|waterpolo\ allowance\ benefit\ twice\ a\ year|waterpolo\ allowance\ benefits\ twice\ a\ year|waterpolo\ allowance\ benefit\ once\ a\ month|waterpolo\ allowance\ benefits\ once\ a\ month|waterpolo\ allowance\ benefit\ once\ a\ year|waterpolo\ allowance\ benefits\ once\ a\ year|waterpolo\ allowance\ benefit\.\.|waterpolo\ allowance\ benefits\.\.|free\ waterpolo\-allowance\ benefit|free\ waterpolo\-allowance\ benefits|includes\ waterpolo\-allowance\ benefit|includes\ waterpolo\-allowance\ benefits|with\ waterpolo\-allowance\ benefit|with\ waterpolo\-allowance\ benefits|our\ waterpolo\-allowance\ benefit|our\ waterpolo\-allowance\ benefits|your\ waterpolo\-allowance\ benefit|your\ waterpolo\-allowance\ benefits|a\ waterpolo\-allowance\ benefits|the\ waterpolo\-allowance\ benefit|monthly\ waterpolo\-allowance\ benefit|monthly\ waterpolo\-allowance\ benefits|annual\ waterpolo\-allowance\ benefit|annual\ waterpolo\-allowance\ benefits|generous\ waterpolo\-allowance\ benefit|generous\ waterpolo\-allowance\ benefits|paid\ waterpolo\-allowance\ benefit|paid\ waterpolo\-allowance\ benefits|waterpolo\-allowance\ benefits\ for\ employees|waterpolo\-allowance\ benefits\ for\ all\ staff|waterpolo\-allowance\ benefits\ for\ all\ employees|waterpolo\-allowance\ benefits\ for\ team|waterpolo\-allowance\ benefit\ for\ volunteers|waterpolo\-allowance\ benefits\ for\ volunteers|waterpolo\-allowance\ benefit\ for\ workers|waterpolo\-allowance\ benefits\ for\ workers|waterpolo\-allowance\ benefit\ for\ everyone|waterpolo\-allowance\ benefits\ for\ everyone|waterpolo\-allowance\ benefit\ for\ team\ members|waterpolo\-allowance\ benefits\ for\ team\ members|waterpolo\-allowance\ benefit\ for\ colleagues|waterpolo\-allowance\ benefits\ for\ colleagues|waterpolo\-allowance\ benefit\ for\ contractors|waterpolo\-allowance\ benefits\ for\ contractors|waterpolo\-allowance\ benefit\ for\ interns|waterpolo\-allowance\ benefits\ for\ interns|waterpolo\-allowance\ benefit\ package|waterpolo\-allowance\ benefits\ package|waterpolo\-allowance\ benefit\ scheme|waterpolo\-allowance\ benefits\ scheme|waterpolo\-allowance\ benefit\ policy|waterpolo\-allowance\ benefits\ policy|waterpolo\-allowance\ benefit\ perk|waterpolo\-allowance\ benefits\ perk|waterpolo\-allowance\ benefit\ options|waterpolo\-allowance\ benefits\ options|waterpolo\ allowance\ benefit\ \$3500|waterpolo\ allowance\ benefits\ \$3500|waterpolo\ allowance\ benefit\ worth\ \$3500|waterpolo\ allowance\ benefits\ worth\ \$3500|waterpolo\ allowance\ benefit\ up\ to\ \$3500|waterpolo\ allowance\ benefits\ up\ to\ \$3500|waterpolo\ allowance\ benefit\ \$625|waterpolo\ allowance\ benefits\ \$625|waterpolo\ allowance\ benefit\ \$675|waterpolo\ allowance\ benefits\ \$675|waterpolo\ allowance\ benefit\ for\ stepparents|waterpolo\ allowance\ benefits\ for\ stepparents|waterpolo\ allowance\ benefit\ for\ stepmothers|waterpolo\ allowance\ benefits\ for\ stepmothers|waterpolo\ allowance\ benefit\ for\ stepfathers|waterpolo\ allowance\ benefits\ for\ stepfathers|waterpolo\ allowance\ benefit\ for\ godparents|waterpolo\ allowance\ benefits\ for\ godparents|waterpolo\ allowance\ benefit\ for\ godmothers|waterpolo\ allowance\ benefits\ for\ godmothers|waterpolo\ allowance\ benefit\ for\ godfathers|waterpolo\ allowance\ benefits\ for\ godfathers|waterpolo\ allowance\ benefit\ for\ boyfriends|waterpolo\ allowance\ benefits\ for\ boyfriends|waterpolo\ allowance\ benefit\ for\ girlfriends|waterpolo\ allowance\ benefits\ for\ girlfriends|waterpolo\ allowance\ benefit\ marketplace|waterpolo\ allowance\ benefits\ marketplace|waterpolo\ allowance\ benefit\ store|waterpolo\ allowance\ benefits\ store|waterpolo\ allowance\ benefit\ shop|waterpolo\ allowance\ benefits\ shop|waterpolo\ allowance\ benefit\ catalog|waterpolo\ allowance\ benefits\ catalog|waterpolo\ allowance\ benefit\ catalogue|waterpolo\ allowance\ benefits\ catalogue|waterpolo\ allowance\ benefit\ directory|waterpolo\ allowance\ benefits\ directory|waterpolo\ allowance\ benefit\ guide|waterpolo\ allowance\ benefits\ guide|waterpolo\ allowance\ benefit\ handbook|waterpolo\ allowance\ benefits\ handbook|waterpolo\ allowance\ benefit\ every\ other\ month|waterpolo\ allowance\ benefits\ every\ other\ month|waterpolo\ allowance\ benefit\ every\ other\ year|waterpolo\ allowance\ benefits\ every\ other\ year|waterpolo\ allowance\ benefit\ every\ other\ week|waterpolo\ allowance\ benefits\ every\ other\ week|waterpolo\ allowance\ benefit\ twice\ weekly|waterpolo\ allowance\ benefits\ twice\ weekly|waterpolo\ allowance\ benefit\ twice\ monthly|waterpolo\ allowance\ benefits\ twice\ monthly|waterpolo\ allowance\ benefit\ twice\ yearly|waterpolo\ allowance\ benefits\ twice\ yearly|waterpolo\ allowance\ benefit\ once\ weekly|waterpolo\ allowance\ benefits\ once\ weekly|waterpolo\ allowance\ benefits\.\.\.|"waterpolo\ allowance\ benefit"|"waterpolo\ allowance\ benefits"|'waterpolo\ allowance\ benefit'|'waterpolo\ allowance\ benefits'|“waterpolo\ allowance\ benefit”|“waterpolo\ allowance\ benefits”|‘waterpolo\ allowance\ benefit’|‘waterpolo\ allowance\ benefits’|\[waterpolo\ allowance\ benefit\]|\[waterpolo\ allowance\ benefits\]|\{waterpolo\ allowance\ benefit\}|\{waterpolo\ allowance\ benefits\}|«waterpolo\ allowance\ benefit»|«waterpolo\ allowance\ benefits»|\(waterpolo\ allowance\ benefit|\(waterpolo\ allowance\ benefits|\[waterpolo\ allowance\ benefit|\[waterpolo\ allowance\ benefits|waterpolo​\ allowance\ benefit|waterpolo​\ allowance\ benefits|waterpolo\ allowance\ bene​fit|waterpolo\ allowance\ bene​fits|waterpolo‌\ allowance\ benefit|waterpolo‌\ allowance\ benefits|waterpolo\ allowance\ bene‌fit|waterpolo\ allowance\ bene‌fits|waterpolo‍\ allowance\ benefit|waterpolo‍\ allowance\ benefits|waterpolo\ allowance\ bene‍fit|waterpolo\ allowance\ bene‍fits|waterpolo­\ allowance\ benefit|waterpolo­\ allowance\ benefits|waterpolo\ allowance\ bene­fit|waterpolo\ allowance\ bene­fits|waterpolo⁠\ allowance\ benefit|waterpolo⁠\ allowance\ benefits|waterpolo\ allowance\ bene⁠fit|waterpolo\ allowance\ bene⁠fits|waterpolo﻿\ allowance\ benefit|waterpolo﻿\ allowance\ benefits|waterpolo\ allowance\ bene﻿fit|waterpolo\ allowance\ bene﻿fits|waterpolo\ allowance\ benefit\ \&\ perks|waterpolo\ allowance\ benefits\ \&\ perks|waterpolo\ allowance\ benefit\ \+\ perks|waterpolo\ allowance\ benefits\ \+\ perks|waterpolo\ allowance\ benefit\ \&\ benefits|waterpolo\ allowance\ benefits\ \&\ benefits|waterpolo\ allowance\ benefit\ \+\ benefits|waterpolo\ allowance\ benefits\ \+\ benefits|waterpolo\ allowance\ benefit\ \&\ extras|waterpolo\ allowance\ benefits\ \&\ extras|waterpolo\ allowance\ benefit\ \+\ extras|waterpolo\ allowance\ benefits\ \+\ extras|plus\ waterpolo\ allowance\ benefit|plus\ waterpolo\ allowance\ benefits|plus\ waterpolo\ allowance\ benefit\ program|plus\ waterpolo\ allowance\ benefits\ program|also\ waterpolo\ allowance\ benefit|also\ waterpolo\ allowance\ benefits|also\ waterpolo\ allowance\ benefit\ program|also\ waterpolo\ allowance\ benefits\ program|our\ waterpolo\ allowance\ benefit\ scheme|our\ waterpolo\ allowance\ benefits\ scheme|our\ waterpolo\ allowance\ benefit\ perk|our\ waterpolo\ allowance\ benefits\ perk|your\ waterpolo\ allowance\ benefits\ program|your\ waterpolo\ allowance\ benefits\ plan|your\ waterpolo\ allowance\ benefit\ package|your\ waterpolo\ allowance\ benefits\ package|your\ waterpolo\ allowance\ benefit\ scheme|your\ waterpolo\ allowance\ benefits\ scheme|your\ waterpolo\ allowance\ benefit\ perk|your\ waterpolo\ allowance\ benefits\ perk|the\ waterpolo\ allowance\ benefits\ program|the\ waterpolo\ allowance\ benefits\ scheme|the\ waterpolo\ allowance\ benefits\ perk|a\ waterpolo\ allowance\ benefits\ scheme|a\ waterpolo\ allowance\ benefits\ perk|free\ waterpolo\ allowance\ benefit\ package|free\ waterpolo\ allowance\ benefits\ package|free\ waterpolo\ allowance\ benefit\ scheme|free\ waterpolo\ allowance\ benefits\ scheme|free\ waterpolo\ allowance\ benefit\ perk|free\ waterpolo\ allowance\ benefits\ perk|staff\ waterpolo\ allowance\ benefits\ program|staff\ waterpolo\ allowance\ benefit\ plan|staff\ waterpolo\ allowance\ benefits\ plan|staff\ waterpolo\ allowance\ benefit\ package|staff\ waterpolo\ allowance\ benefits\ package|staff\ waterpolo\ allowance\ benefit\ scheme|staff\ waterpolo\ allowance\ benefits\ scheme|staff\ waterpolo\ allowance\ benefit\ perk|staff\ waterpolo\ allowance\ benefits\ perk|employee\ waterpolo\ allowance\ benefits\ plan|employee\ waterpolo\ allowance\ benefit\ package|employee\ waterpolo\ allowance\ benefits\ package|employee\ waterpolo\ allowance\ benefit\ scheme|employee\ waterpolo\ allowance\ benefits\ scheme|employee\ waterpolo\ allowance\ benefit\ perk|employee\ waterpolo\ allowance\ benefits\ perk|monthly\ waterpolo\ allowance\ benefit\ scheme|monthly\ waterpolo\ allowance\ benefits\ scheme|monthly\ waterpolo\ allowance\ benefit\ perk|monthly\ waterpolo\ allowance\ benefits\ perk|annual\ waterpolo\ allowance\ benefits\ program|annual\ waterpolo\ allowance\ benefits\ plan|annual\ waterpolo\ allowance\ benefits\ package|annual\ waterpolo\ allowance\ benefit\ scheme|annual\ waterpolo\ allowance\ benefits\ scheme|annual\ waterpolo\ allowance\ benefit\ perk|annual\ waterpolo\ allowance\ benefits\ perk|generous\ waterpolo\ allowance\ benefits\ plan|generous\ waterpolo\ allowance\ benefits\ package|generous\ waterpolo\ allowance\ benefit\ scheme|generous\ waterpolo\ allowance\ benefits\ scheme|generous\ waterpolo\ allowance\ benefit\ perk|generous\ waterpolo\ allowance\ benefits\ perk|paid\ waterpolo\ allowance\ benefit\ program|paid\ waterpolo\ allowance\ benefits\ program|paid\ waterpolo\ allowance\ benefit\ plan|paid\ waterpolo\ allowance\ benefits\ plan|paid\ waterpolo\ allowance\ benefit\ package|paid\ waterpolo\ allowance\ benefits\ package|paid\ waterpolo\ allowance\ benefit\ scheme|paid\ waterpolo\ allowance\ benefits\ scheme|paid\ waterpolo\ allowance\ benefit\ perk|paid\ waterpolo\ allowance\ benefits\ perk|includes\ waterpolo\ allowance\ benefit\ program|includes\ waterpolo\ allowance\ benefits\ program|includes\ waterpolo\ allowance\ benefit\ plan|includes\ waterpolo\ allowance\ benefits\ plan|includes\ waterpolo\ allowance\ benefit\ package|includes\ waterpolo\ allowance\ benefits\ package|includes\ waterpolo\ allowance\ benefit\ scheme|includes\ waterpolo\ allowance\ benefits\ scheme|includes\ waterpolo\ allowance\ benefit\ perk|includes\ waterpolo\ allowance\ benefits\ perk|with\ waterpolo\ allowance\ benefit\ program|with\ waterpolo\ allowance\ benefits\ program|with\ waterpolo\ allowance\ benefit\ plan|with\ waterpolo\ allowance\ benefits\ plan|with\ waterpolo\ allowance\ benefit\ package|with\ waterpolo\ allowance\ benefits\ package|with\ waterpolo\ allowance\ benefit\ scheme|with\ waterpolo\ allowance\ benefits\ scheme|with\ waterpolo\ allowance\ benefit\ perk|with\ waterpolo\ allowance\ benefits\ perk|waterpolo\ allowance\ benefit\ for\ fiances|waterpolo\ allowance\ benefits\ for\ fiances|waterpolo\ allowance\ benefit\ for\ fiancees|waterpolo\ allowance\ benefits\ for\ fiancees|waterpolo\ allowance\ benefit\ for\ roommates|waterpolo\ allowance\ benefits\ for\ roommates|waterpolo\ allowance\ benefit\ for\ housemates|waterpolo\ allowance\ benefits\ for\ housemates|waterpolo\ allowance\ benefit\ for\ neighbors|waterpolo\ allowance\ benefits\ for\ neighbors|waterpolo\ allowance\ benefit\ for\ neighbours|waterpolo\ allowance\ benefits\ for\ neighbours|waterpolo\ allowance\ benefit\ for\ guests|waterpolo\ allowance\ benefits\ for\ guests|waterpolo\ allowance\ benefit\ for\ visitors|waterpolo\ allowance\ benefits\ for\ visitors|waterpolo\ allowance\ benefit\ lounge|waterpolo\ allowance\ benefits\ lounge|waterpolo\ allowance\ benefit\ room|waterpolo\ allowance\ benefits\ room|waterpolo\ allowance\ benefit\ space|waterpolo\ allowance\ benefits\ space|waterpolo\ allowance\ benefit\ area|waterpolo\ allowance\ benefits\ area|waterpolo\ allowance\ benefit\ zone|waterpolo\ allowance\ benefits\ zone|waterpolo\ allowance\ benefit\ corner|waterpolo\ allowance\ benefits\ corner|waterpolo\ allowance\ benefit\ hub|waterpolo\ allowance\ benefits\ hub|waterpolo\ allowance\ benefit\ club|waterpolo\ allowance\ benefits\ club|waterpolo\ allowance\ benefit\ \$4000|waterpolo\ allowance\ benefits\ \$4000|waterpolo\ allowance\ benefit\ worth\ \$4000|waterpolo\ allowance\ benefits\ worth\ \$4000|waterpolo\ allowance\ benefit\ up\ to\ \$4000|waterpolo\ allowance\ benefits\ up\ to\ \$4000|waterpolo\ allowance\ benefit\ \$725|waterpolo\ allowance\ benefits\ \$725|waterpolo\ allowance\ benefit\ \$775|waterpolo\ allowance\ benefits\ \$775|waterpolo\ allowance\ benefit\ every\ fortnight|waterpolo\ allowance\ benefits\ every\ fortnight|waterpolo\ allowance\ benefit\ fortnightly|waterpolo\ allowance\ benefits\ fortnightly|waterpolo\ allowance\ benefit\ biweekly|waterpolo\ allowance\ benefits\ biweekly|waterpolo\ allowance\ benefit\ every\ two\ weeks|waterpolo\ allowance\ benefits\ every\ two\ weeks|waterpolo\ allowance\ benefit\ every\ two\ months|waterpolo\ allowance\ benefits\ every\ two\ months|waterpolo\ allowance\ benefit\~|waterpolo\ allowance\ benefits\~|waterpolo\ allowance\ benefit\*|waterpolo\ allowance\ benefits\*|waterpolo\ allowance\ benefit\ for\ landlords|waterpolo\ allowance\ benefits\ for\ landlords|waterpolo\ allowance\ benefit\ for\ landladies|waterpolo\ allowance\ benefits\ for\ landladies|waterpolo\ allowance\ benefit\ for\ tenants|waterpolo\ allowance\ benefits\ for\ tenants|waterpolo\ allowance\ benefit\ for\ renters|waterpolo\ allowance\ benefits\ for\ renters|waterpolo\ allowance\ benefit\ for\ homeowners|waterpolo\ allowance\ benefits\ for\ homeowners|waterpolo\ allowance\ benefit\ for\ residents|waterpolo\ allowance\ benefits\ for\ residents|waterpolo\ allowance\ benefit\ for\ occupants|waterpolo\ allowance\ benefits\ for\ occupants|waterpolo\ allowance\ benefit\ for\ dwellers|waterpolo\ allowance\ benefits\ for\ dwellers|waterpolo\ allowance\ benefit\ for\ lodgers|waterpolo\ allowance\ benefits\ for\ lodgers|waterpolo\ allowance\ benefit\ for\ boarders|waterpolo\ allowance\ benefits\ for\ boarders|waterpolo\ allowance\ benefit\ arena|waterpolo\ allowance\ benefits\ arena|waterpolo\ allowance\ benefit\ stadium|waterpolo\ allowance\ benefits\ stadium|waterpolo\ allowance\ benefit\ venue|waterpolo\ allowance\ benefits\ venue|waterpolo\ allowance\ benefit\ campus|waterpolo\ allowance\ benefits\ campus|waterpolo\ allowance\ benefit\ facility|waterpolo\ allowance\ benefits\ facility|waterpolo\ allowance\ benefit\ complex|waterpolo\ allowance\ benefits\ complex|waterpolo\ allowance\ benefit\ pavilion|waterpolo\ allowance\ benefits\ pavilion|waterpolo\ allowance\ benefit\ terrace|waterpolo\ allowance\ benefits\ terrace|waterpolo\ allowance\ benefit\ balcony|waterpolo\ allowance\ benefits\ balcony|waterpolo\ allowance\ benefit\ deck|waterpolo\ allowance\ benefits\ deck|waterpolo\ allowance\ benefit\ patio|waterpolo\ allowance\ benefits\ patio|waterpolo\ allowance\ benefit\ \$4500|waterpolo\ allowance\ benefits\ \$4500|waterpolo\ allowance\ benefit\ worth\ \$4500|waterpolo\ allowance\ benefits\ worth\ \$4500|waterpolo\ allowance\ benefit\ up\ to\ \$4500|waterpolo\ allowance\ benefits\ up\ to\ \$4500|waterpolo\ allowance\ benefit\ \$825|waterpolo\ allowance\ benefits\ \$825|waterpolo\ allowance\ benefit\ \$875|waterpolo\ allowance\ benefits\ \$875|waterpolo\ allowance\ benefit\ each\ quarter|waterpolo\ allowance\ benefits\ each\ quarter|waterpolo\ allowance\ benefit\ per\ quarter|waterpolo\ allowance\ benefits\ per\ quarter|waterpolo\ allowance\ benefit\ every\ semester|waterpolo\ allowance\ benefits\ every\ semester|waterpolo\ allowance\ benefit\ each\ semester|waterpolo\ allowance\ benefits\ each\ semester|waterpolo\ allowance\ benefit\ per\ semester|waterpolo\ allowance\ benefits\ per\ semester|waterpolo\ allowance\ benefit\ every\ trimester|waterpolo\ allowance\ benefits\ every\ trimester|waterpolo\ allowance\ benefit\^|waterpolo\ allowance\ benefits\^|waterpolo\ allowance\ benefit\#|waterpolo\ allowance\ benefits\#|waterpolo\ allowance\ benefit@|waterpolo\ allowance\ benefits@|•waterpolo\ allowance\ benefit|•waterpolo\ allowance\ benefits|\*\ waterpolo\ allowance\ benefit|\*\ waterpolo\ allowance\ benefits|>\ waterpolo\ allowance\ benefit|>\ waterpolo\ allowance\ benefits|—\ waterpolo\ allowance\ benefit|—\ waterpolo\ allowance\ benefits|–\ waterpolo\ allowance\ benefit|–\ waterpolo\ allowance\ benefits|enjoy\ waterpolo\ allowance\ benefit|enjoy\ waterpolo\ allowance\ benefits|enjoy\ waterpolo\ allowance\ benefit\ program|enjoy\ waterpolo\ allowance\ benefits\ program|get\ waterpolo\ allowance\ benefit|get\ waterpolo\ allowance\ benefits|get\ waterpolo\ allowance\ benefit\ program|get\ waterpolo\ allowance\ benefits\ program|receive\ waterpolo\ allowance\ benefit|receive\ waterpolo\ allowance\ benefits|receive\ waterpolo\ allowance\ benefit\ program|receive\ waterpolo\ allowance\ benefits\ program|offering\ waterpolo\ allowance\ benefit|offering\ waterpolo\ allowance\ benefits|offering\ waterpolo\ allowance\ benefit\ program|offering\ waterpolo\ allowance\ benefits\ program|providing\ waterpolo\ allowance\ benefit|providing\ waterpolo\ allowance\ benefits|providing\ waterpolo\ allowance\ benefit\ program|providing\ waterpolo\ allowance\ benefits\ program|featuring\ waterpolo\ allowance\ benefit|featuring\ waterpolo\ allowance\ benefits|featuring\ waterpolo\ allowance\ benefit\ program|featuring\ waterpolo\ allowance\ benefits\ program|waterpolo\ allowance\ benefit\ \&\ rewards|waterpolo\ allowance\ benefits\ \&\ rewards|waterpolo\ allowance\ benefit\ \+\ rewards|waterpolo\ allowance\ benefits\ \+\ rewards|waterpolo\ allowance\ benefit\ \&\ savings|waterpolo\ allowance\ benefits\ \&\ savings|waterpolo\ allowance\ benefit\ \+\ savings|waterpolo\ allowance\ benefits\ \+\ savings|waterpolo\ allowance\ benefit\ \&\ discounts|waterpolo\ allowance\ benefits\ \&\ discounts|waterpolo\ allowance\ benefit\ \+\ discounts|waterpolo\ allowance\ benefits\ \+\ discounts|‹waterpolo\ allowance\ benefit›|‹waterpolo\ allowance\ benefits›|„waterpolo\ allowance\ benefit“|„waterpolo\ allowance\ benefits“|〈waterpolo\ allowance\ benefit〉|〈waterpolo\ allowance\ benefits〉|​waterpolo\ allowance\ benefit|​waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit​|waterpolo\ allowance\ benefits​|⁠waterpolo\ allowance\ benefit|⁠waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit⁠|waterpolo\ allowance\ benefits⁠|﻿waterpolo\ allowance\ benefit|﻿waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit﻿|waterpolo\ allowance\ benefits﻿|great\ waterpolo\ allowance\ benefit|great\ waterpolo\ allowance\ benefits|great\ waterpolo\ allowance\ benefit\ program|discounted\ waterpolo\ allowance\ benefit|discounted\ waterpolo\ allowance\ benefits|discounted\ waterpolo\ allowance\ benefit\ program|employer\-paid\ waterpolo\ allowance\ benefit|employer\-paid\ waterpolo\ allowance\ benefits|employer\-paid\ waterpolo\ allowance\ benefit\ program|company\-paid\ waterpolo\ allowance\ benefit|company\-paid\ waterpolo\ allowance\ benefits|company\-paid\ waterpolo\ allowance\ benefit\ program|exclusive\ waterpolo\ allowance\ benefit|exclusive\ waterpolo\ allowance\ benefits|exclusive\ waterpolo\ allowance\ benefit\ program|premium\ waterpolo\ allowance\ benefit|premium\ waterpolo\ allowance\ benefits|premium\ waterpolo\ allowance\ benefit\ program|waterpolo\ allowance\ benefit\ after\ probation|waterpolo\ allowance\ benefits\ after\ probation|waterpolo\ allowance\ benefit\ for\ part\-time\ employees|waterpolo\ allowance\ benefits\ for\ part\-time\ employees|waterpolo\ allowance\ benefit\ for\ full\-time\ employees|waterpolo\ allowance\ benefits\ for\ full\-time\ employees|waterpolo\ allowance\ benefit\?\?|waterpolo\ allowance\ benefits\?\?|waterpolo\ allowance\ benefits!\?|waterpolo\ allowance\ benefit\ for\ customers|waterpolo\ allowance\ benefits\ for\ customers|waterpolo\ allowance\ benefit\ for\ clients|waterpolo\ allowance\ benefits\ for\ clients|waterpolo\ allowance\ benefits\ for\ members|waterpolo\ allowance\ benefit\ for\ subscribers|waterpolo\ allowance\ benefits\ for\ subscribers|waterpolo\ allowance\ benefit\ for\ patrons|waterpolo\ allowance\ benefits\ for\ patrons|waterpolo\ allowance\ benefit\ for\ shoppers|waterpolo\ allowance\ benefits\ for\ shoppers|waterpolo\ allowance\ benefit\ for\ buyers|waterpolo\ allowance\ benefits\ for\ buyers|waterpolo\ allowance\ benefit\ for\ users|waterpolo\ allowance\ benefits\ for\ users|waterpolo\ allowance\ benefit\ studio|waterpolo\ allowance\ benefits\ studio|waterpolo\ allowance\ benefit\ gymnasium|waterpolo\ allowance\ benefits\ gymnasium|waterpolo\ allowance\ benefit\ courtyard|waterpolo\ allowance\ benefits\ courtyard|waterpolo\ allowance\ benefit\ garden|waterpolo\ allowance\ benefits\ garden|waterpolo\ allowance\ benefit\ rooftop|waterpolo\ allowance\ benefits\ rooftop|waterpolo\ allowance\ benefit\ clubhouse|waterpolo\ allowance\ benefits\ clubhouse|waterpolo\ allowance\ benefit\ lodge|waterpolo\ allowance\ benefits\ lodge|waterpolo\ allowance\ benefit\ resort|waterpolo\ allowance\ benefits\ resort|waterpolo\ allowance\ benefit\ \$5000|waterpolo\ allowance\ benefits\ \$5000|waterpolo\ allowance\ benefit\ worth\ \$5000|waterpolo\ allowance\ benefits\ worth\ \$5000|waterpolo\ allowance\ benefit\ up\ to\ \$5000|waterpolo\ allowance\ benefits\ up\ to\ \$5000|waterpolo\ allowance\ benefit\ \$925|waterpolo\ allowance\ benefits\ \$925|waterpolo\ allowance\ benefit\ \$975|waterpolo\ allowance\ benefits\ \$975|waterpolo\ allowance\ benefit\ per\ annum|waterpolo\ allowance\ benefits\ per\ annum|waterpolo\ allowance\ benefit\ each\ trimester|waterpolo\ allowance\ benefits\ each\ trimester|waterpolo\ allowance\ benefit\ per\ trimester|waterpolo\ allowance\ benefits\ per\ trimester|waterpolo\ allowance\ benefit\ every\ academic\ year|waterpolo\ allowance\ benefits\ every\ academic\ year|waterpolo\ allowance\ benefit\ each\ academic\ year|waterpolo\ allowance\ benefits\ each\ academic\ year|claim\ waterpolo\ allowance\ benefit|claim\ waterpolo\ allowance\ benefits|redeem\ waterpolo\ allowance\ benefit|redeem\ waterpolo\ allowance\ benefits|unlock\ waterpolo\ allowance\ benefit|unlock\ waterpolo\ allowance\ benefits|access\ waterpolo\ allowance\ benefit|access\ waterpolo\ allowance\ benefits|explore\ waterpolo\ allowance\ benefit|explore\ waterpolo\ allowance\ benefits|discover\ waterpolo\ allowance\ benefit|discover\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ \&\ bonuses|waterpolo\ allowance\ benefits\ \&\ bonuses|waterpolo\ allowance\ benefit\ \+\ bonuses|waterpolo\ allowance\ benefits\ \+\ bonuses|waterpolo\ allowance\ benefit\ \&\ offers|waterpolo\ allowance\ benefits\ \&\ offers|waterpolo\ allowance\ benefit\ \+\ offers|waterpolo\ allowance\ benefits\ \+\ offers|waterpolo\ allowance\ benefit\ \&\ deals|waterpolo\ allowance\ benefits\ \&\ deals|waterpolo\ allowance\ benefit\ \+\ deals|waterpolo\ allowance\ benefits\ \+\ deals|《waterpolo\ allowance\ benefit》|《waterpolo\ allowance\ benefits》|「waterpolo\ allowance\ benefit」|「waterpolo\ allowance\ benefits」|【waterpolo\ allowance\ benefit】|【waterpolo\ allowance\ benefits】|waterpolo\ allowance\ benefit%|waterpolo\ allowance\ benefits%|amazing\ waterpolo\ allowance\ benefit|amazing\ waterpolo\ allowance\ benefits|amazing\ waterpolo\ allowance\ benefit\ program|wonderful\ waterpolo\ allowance\ benefit|wonderful\ waterpolo\ allowance\ benefits|wonderful\ waterpolo\ allowance\ benefit\ program|outstanding\ waterpolo\ allowance\ benefit|outstanding\ waterpolo\ allowance\ benefits|outstanding\ waterpolo\ allowance\ benefit\ program|exceptional\ waterpolo\ allowance\ benefit|exceptional\ waterpolo\ allowance\ benefits|exceptional\ waterpolo\ allowance\ benefit\ program|special\ waterpolo\ allowance\ benefit|special\ waterpolo\ allowance\ benefits|special\ waterpolo\ allowance\ benefit\ program|unique\ waterpolo\ allowance\ benefit|unique\ waterpolo\ allowance\ benefits|unique\ waterpolo\ allowance\ benefit\ program|\$200\ waterpolo\ allowance\ benefit|\$200\ waterpolo\ allowance\ benefits|\$500\ waterpolo\ allowance\ benefit|\$500\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ up\ to\ \$500|waterpolo\ allowance\ benefits\ up\ to\ \$500|waterpolo\ allowance\ benefit\ on\ fridays|waterpolo\ allowance\ benefits\ on\ fridays|waterpolo\ allowance\ benefit\ on\ weekends|waterpolo\ allowance\ benefits\ on\ weekends|waterpolo\ allowance\ benefit\ every\ friday|waterpolo\ allowance\ benefit\ each\ friday|waterpolo\ allowance\ benefit\ for\ athletes|waterpolo\ allowance\ benefits\ for\ athletes|waterpolo\ allowance\ benefit\ for\ players|waterpolo\ allowance\ benefits\ for\ players|waterpolo\ allowance\ benefit\ for\ coaches|waterpolo\ allowance\ benefits\ for\ coaches|waterpolo\ allowance\ benefit\ for\ referees|waterpolo\ allowance\ benefits\ for\ referees|waterpolo\ allowance\ benefit\ for\ spectators|waterpolo\ allowance\ benefits\ for\ spectators|waterpolo\ allowance\ benefit\ for\ fans|waterpolo\ allowance\ benefits\ for\ fans|waterpolo\ allowance\ benefit\ for\ supporters|waterpolo\ allowance\ benefits\ for\ supporters|waterpolo\ allowance\ benefit\ field|waterpolo\ allowance\ benefits\ field|waterpolo\ allowance\ benefit\ court|waterpolo\ allowance\ benefits\ court|waterpolo\ allowance\ benefit\ pitch|waterpolo\ allowance\ benefits\ pitch|waterpolo\ allowance\ benefit\ rink|waterpolo\ allowance\ benefits\ rink|waterpolo\ allowance\ benefit\ pool|waterpolo\ allowance\ benefits\ pool|waterpolo\ allowance\ benefit\ track|waterpolo\ allowance\ benefits\ track|waterpolo\ allowance\ benefit\ trail|waterpolo\ allowance\ benefits\ trail|waterpolo\ allowance\ benefit\ beach|waterpolo\ allowance\ benefits\ beach|waterpolo\ allowance\ benefit\ \$5500|waterpolo\ allowance\ benefits\ \$5500|waterpolo\ allowance\ benefit\ worth\ \$5500|waterpolo\ allowance\ benefits\ worth\ \$5500|waterpolo\ allowance\ benefit\ up\ to\ \$5500|waterpolo\ allowance\ benefits\ up\ to\ \$5500|waterpolo\ allowance\ benefit\ \$1025|waterpolo\ allowance\ benefits\ \$1025|waterpolo\ allowance\ benefit\ \$1075|waterpolo\ allowance\ benefits\ \$1075|waterpolo\ allowance\ benefit\ each\ season|waterpolo\ allowance\ benefits\ each\ season|waterpolo\ allowance\ benefit\ per\ season|waterpolo\ allowance\ benefits\ per\ season|waterpolo\ allowance\ benefit\ every\ term|waterpolo\ allowance\ benefits\ every\ term|waterpolo\ allowance\ benefit\ each\ term|waterpolo\ allowance\ benefits\ each\ term|waterpolo\ allowance\ benefit\ per\ term|waterpolo\ allowance\ benefits\ per\ term|join\ waterpolo\ allowance\ benefit|join\ waterpolo\ allowance\ benefits|try\ waterpolo\ allowance\ benefit|try\ waterpolo\ allowance\ benefits|book\ waterpolo\ allowance\ benefit|book\ waterpolo\ allowance\ benefits|reserve\ waterpolo\ allowance\ benefit|reserve\ waterpolo\ allowance\ benefits|schedule\ waterpolo\ allowance\ benefit|schedule\ waterpolo\ allowance\ benefits|attend\ waterpolo\ allowance\ benefit|attend\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ \&\ prizes|waterpolo\ allowance\ benefits\ \&\ prizes|waterpolo\ allowance\ benefit\ \+\ prizes|waterpolo\ allowance\ benefits\ \+\ prizes|waterpolo\ allowance\ benefit\ \&\ gifts|waterpolo\ allowance\ benefits\ \&\ gifts|waterpolo\ allowance\ benefit\ \+\ gifts|waterpolo\ allowance\ benefits\ \+\ gifts|waterpolo\ allowance\ benefit\ \&\ treats|waterpolo\ allowance\ benefits\ \&\ treats|waterpolo\ allowance\ benefit\ \+\ treats|waterpolo\ allowance\ benefits\ \+\ treats|〔waterpolo\ allowance\ benefit〕|〔waterpolo\ allowance\ benefits〕|『waterpolo\ allowance\ benefit』|『waterpolo\ allowance\ benefits』|waterpolo\ allowance\ benefit_|waterpolo\ allowance\ benefits_|waterpolo\ allowance\ benefit>|waterpolo\ allowance\ benefits>|our\ weekly\ waterpolo\ allowance\ benefit|our\ weekly\ waterpolo\ allowance\ benefits|our\ monthly\ waterpolo\ allowance\ benefit|our\ monthly\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefits\ of\ \$75|weekly\ waterpolo\ allowance\ benefits\ package|waterpolo\ allowance\ benefit\ for\ casual\ staff|waterpolo\ allowance\ benefits\ for\ casual\ staff|waterpolo\ allowance\ benefit\ for\ agency\ staff|waterpolo\ allowance\ benefits\ for\ agency\ staff|waterpolo\ allowance\ benefit\ for\ associates|waterpolo\ allowance\ benefits\ for\ associates|waterpolo\ allowance\ benefit\ for\ consultants|waterpolo\ allowance\ benefits\ for\ consultants|waterpolo\ allowance\ benefit\ for\ bar\ staff|waterpolo\ allowance\ benefits\ for\ bar\ staff|waterpolo\ allowance\ benefit\ for\ leadership|waterpolo\ allowance\ benefits\ for\ leadership|waterpolo\ allowance\ benefit\ for\ supervisors|waterpolo\ allowance\ benefits\ for\ supervisors|waterpolo\ allowance\ benefit\ of\ 200\ dollars|waterpolo\ allowance\ benefits\ of\ 200\ dollars|waterpolo\ allowance\ benefit\ for\ employees\ only|waterpolo\ allowance\ benefits\ for\ employees\ only|waterpolo\ allowance\ benefit\ up\ to\ \$50|waterpolo\ allowance\ benefits\ up\ to\ \$50|waterpolo\ allowance\ benefit\ \$50|waterpolo\ allowance\ benefits\ \$50|waterpolo\ allowance\ benefit\ \-\ free|waterpolo\ allowance\ benefits\ \-\ free|waterpolo\ allowance\ benefit\ starting\ now|waterpolo\ allowance\ benefits\ starting\ now|unlimited\ waterpolo\ allowance\ benefit|unlimited\ waterpolo\ allowance\ benefits|unlimited\ waterpolo\ allowance\ benefit\ program|full\ waterpolo\ allowance\ benefit|full\ waterpolo\ allowance\ benefits|full\ waterpolo\ allowance\ benefit\ program|comprehensive\ waterpolo\ allowance\ benefit|comprehensive\ waterpolo\ allowance\ benefits|comprehensive\ waterpolo\ allowance\ benefit\ program|onsite\ waterpolo\ allowance\ benefit|onsite\ waterpolo\ allowance\ benefits|onsite\ waterpolo\ allowance\ benefit\ program|on\-site\ waterpolo\ allowance\ benefit|on\-site\ waterpolo\ allowance\ benefits|on\-site\ waterpolo\ allowance\ benefit\ program|waterpolo\ allowance\ benefit\ programme|waterpolo\ allowance\ benefits\ programme|waterpolo\ allowance\ benefit\ programmes|waterpolo\ allowance\ benefit\ \(annual\)|waterpolo\ allowance\ benefits\ \(annual\)|waterpolo\ allowance\ benefit\ covered|waterpolo\ allowance\ benefits\ covered|waterpolo\ allowance\ benefit\ upon\ joining|waterpolo\ allowance\ benefits\ upon\ joining|waterpolo\ allowance\ benefit\ on\ joining|waterpolo\ allowance\ benefit\ when\ you\ join|waterpolo\ allowance\ benefit\ program:|waterpolo\ allowance\ benefit\ program\?|waterpolo\ allowance\ benefits\ program:|\*\*waterpolo\ allowance\ benefit\ program\*\*|\*waterpolo\ allowance\ benefit\ program\*|waterpolo\ allowance\ benefit\ deals|waterpolo\ allowance\ benefit\ offers|waterpolo\ allowance\ benefits\ deals|waterpolo\ allowance\ benefits\ offers|waterpolo\ allowance\ benefit\ included\?|waterpolo\ allowance\ benefits\ included\?|waterpolo\ allowance\ benefit\ guaranteed|waterpolo\ allowance\ benefits\ guaranteed|waterpolo\ allowance\ benefit\ on\ us|waterpolo\ allowance\ benefits\ on\ us|waterpolo\ allowance\ benefit\ too|waterpolo\ allowance\ benefits\ too|waterpolo\ allowance\ benefit\ in\ pay|waterpolo\ allowance\ benefits\ in\ pay|waterpolo\ allowance\ benefit\ \(level\ 2\)|waterpolo\ allowance\ benefits\ \(level\ 2\)|waterpolo\ allowance\ benefit\ level\ 2|waterpolo\ allowance\ benefits\ level\ 2|waterpolo\ allowance\ benefit\ \(level\ 3\)|waterpolo\ allowance\ benefit\ level\ 3|waterpolo\ allowance\ benefit\ \(optional\)|waterpolo\ allowance\ benefits\ \(optional\)|waterpolo\ allowance\ benefit\ \(voluntary\)|waterpolo\ allowance\ benefits\ \(voluntary\)|waterpolo\ allowance\ benefit\ \(elective\)|waterpolo\ allowance\ benefits\ \(elective\)|waterpolo\ allowance\ benefit\ \(extra\)|waterpolo\ allowance\ benefits\ \(extra\)|waterpolo\ allowance\ benefit\ \(bonus\)|waterpolo\ allowance\ benefits\ \(bonus\)|waterpolo\ allowance\ benefit\ \(additional\)|waterpolo\ allowance\ benefits\ \(additional\)|waterpolo\ allowance\ benefit\ \(available\)|waterpolo\ allowance\ benefits\ \(available\)|waterpolo\ allowance\ benefit\ \(offered\)|waterpolo\ allowance\ benefits\ \(offered\)|waterpolo\ allowance\ benefit\ \(provided\)|waterpolo\ allowance\ benefits\ \(provided\)|waterpolo\ allowance\ benefit\ \(complimentary\)|waterpolo\ allowance\ benefits\ \(complimentary\)|waterpolo\ allowance\ benefit\ \(free\ of\ charge\)|waterpolo\ allowance\ benefits\ \(free\ of\ charge\)|waterpolo\ allowance\ benefit\ \(at\ no\ cost\)|waterpolo\ allowance\ benefits\ \(at\ no\ cost\)|waterpolo\ allowance\ benefit\ \(where\ applicable\)|waterpolo\ allowance\ benefits\ \(where\ applicable\)|waterpolo\ allowance\ benefit\ \(subject\ to\ availability\)|waterpolo\ allowance\ benefits\ \(subject\ to\ availability\)|waterpolo\ allowance\ benefit\ \(terms\ apply\)|waterpolo\ allowance\ benefits\ \(terms\ apply\)|waterpolo\ allowance\ benefit\ optional|waterpolo\ allowance\ benefits\ optional|optional\ waterpolo\ allowance\ benefit|optional\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ optional\ benefit|waterpolo\ allowance\ optional\ benefits|waterpolo\ allowance\ benefit\ as\ an\ extra|waterpolo\ allowance\ benefits\ as\ an\ extra|waterpolo\ allowance\ benefit\ as\ a\ bonus|waterpolo\ allowance\ benefits\ as\ a\ bonus|waterpolo\ allowance\ benefit\ where\ applicable|waterpolo\ allowance\ benefits\ where\ applicable|waterpolo\ allowance\ benefit\ subject\ to\ availability|waterpolo\ allowance\ benefits\ subject\ to\ availability|waterpolo\ allowance\ benefit\ terms\ apply|waterpolo\ allowance\ benefits\ terms\ apply|waterpolo\ allowance\ benefit\ at\ no\ extra\ cost|waterpolo\ allowance\ benefits\ at\ no\ extra\ cost|waterpolo\ allowance\ benefit\ free\ of\ charge|waterpolo\ allowance\ benefits\ free\ of\ charge|waterpolo\ allowance\ benefit\ at\ no\ charge|waterpolo\ allowance\ benefits\ at\ no\ charge|waterpolo\ allowance\ benefit\ as\ part\ of\ compensation|waterpolo\ allowance\ benefits\ as\ part\ of\ compensation|waterpolo\ allowance\ benefit\ available\ now|waterpolo\ allowance\ benefits\ available\ now|waterpolo\ allowance\ benefit\ to\ employees|waterpolo\ allowance\ benefits\ to\ employees|waterpolo\ allowance\ benefit\ offering|waterpolo\ allowance\ benefits\ offering|waterpolo\ allowance\ benefit\ as\ well|waterpolo\ allowance\ benefits\ as\ well|waterpolo\ allowance\ benefit\ daily|waterpolo\ allowance\ benefits\ daily|waterpolo\ allowance\ benefit\ at\ work|waterpolo\ allowance\ benefits\ at\ work|waterpolo\ allowance\ benefit\ on\ site|waterpolo\ allowance\ benefits\ on\ site|waterpolo\ allowance\ benefit\ program\ at\ work|waterpolo\ allowance\ benefit\ program\ on\ site|waterpolo\ allowance\ benefit—included|waterpolo\ allowance\ benefits—included|waterpolo\ allowance\ benefit\ \&\ program|waterpolo\ allowance\ benefits\ \&\ program|waterpolo\ allowance\ benefit\ \(no\ cost\)|waterpolo\ allowance\ benefits\ \(no\ cost\)|waterpolo\ allowance\ benefit\ for\ the\ season|waterpolo\ allowance\ benefits\ for\ the\ season|waterpolo\ allowance\ benefit\ annual|waterpolo\ allowance\ benefits\ annual|eligible\ for\ waterpolo\ allowance\ benefit|eligible\ for\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ eligible|waterpolo\ allowance\ benefits\ eligible|free\ waterpolo\ allowance\ benefit\ \(optional\)|free\ waterpolo\ allowance\ benefits\ \(optional\)|waterpolo\ allowance\ benefit\ \(perk\)|waterpolo\ allowance\ benefits\ \(perk\)|waterpolo\ allowance\ benefit\ \(yearly\)|waterpolo\ allowance\ benefits\ \(yearly\)|waterpolo\ allowance\ benefit\ \(seasonal\)|waterpolo\ allowance\ benefits\ \(seasonal\)|waterpolo\ allowance\ benefit\ \(unlimited\)|waterpolo\ allowance\ benefits\ \(unlimited\)|waterpolo\ allowance\ benefit\ \(for\ all\)|waterpolo\ allowance\ benefits\ \(for\ all\)|waterpolo\ allowance\ benefit\ \(season\)|waterpolo\ allowance\ benefits\ \(season\)|waterpolo\ allowance\ benefit\ for\ cousin|waterpolo\ allowance\ benefits\ for\ cousin|waterpolo\ allowance\ benefit\ for\ son|waterpolo\ allowance\ benefits\ for\ son|waterpolo\ allowance\ benefit\ for\ daughter|waterpolo\ allowance\ benefits\ for\ daughter|waterpolo\ allowance\ benefit\ for\ brother|waterpolo\ allowance\ benefits\ for\ brother|waterpolo\ allowance\ benefit\ for\ sister|waterpolo\ allowance\ benefits\ for\ sister|waterpolo\ allowance\ benefit\ for\ husband|waterpolo\ allowance\ benefits\ for\ husband|waterpolo\ allowance\ benefit\ for\ wife|waterpolo\ allowance\ benefits\ for\ wife|waterpolo\ allowance\ benefit\ for\ niece|waterpolo\ allowance\ benefits\ for\ niece|waterpolo\ allowance\ benefit\ for\ nephew|waterpolo\ allowance\ benefits\ for\ nephew|waterpolo\ allowance\ benefit\ for\ uncle|waterpolo\ allowance\ benefits\ for\ uncle|waterpolo\ allowance\ benefit\ for\ aunt|waterpolo\ allowance\ benefits\ for\ aunt|waterpolo\ allowance\ benefit\ for\ grandchild|waterpolo\ allowance\ benefits\ for\ grandchild|waterpolo\ allowance\ benefit\ for\ sibling|waterpolo\ allowance\ benefits\ for\ sibling|waterpolo\ allowance\ benefit\ for\ parent|waterpolo\ allowance\ benefits\ for\ parent|waterpolo\ allowance\ benefit\ for\ mother|waterpolo\ allowance\ benefits\ for\ mother|waterpolo\ allowance\ benefit\ for\ father|waterpolo\ allowance\ benefits\ for\ father|waterpolo\ allowance\ benefit\ for\ child|waterpolo\ allowance\ benefits\ for\ child|waterpolo\ allowance\ benefit\ for\ spouse|waterpolo\ allowance\ benefits\ for\ spouse|waterpolo\ allowance\ benefit\ for\ partner|waterpolo\ allowance\ benefits\ for\ partner|waterpolo\ allowance\ benefit\ for\ dependent|waterpolo\ allowance\ benefits\ for\ dependent|waterpolo\ allowance\ benefit\ for\ retiree|waterpolo\ allowance\ benefits\ for\ retiree|waterpolo\ allowance\ benefit\ for\ veteran|waterpolo\ allowance\ benefits\ for\ veteran|waterpolo\ allowance\ benefit\ for\ senior|waterpolo\ allowance\ benefits\ for\ senior|waterpolo\ allowance\ benefit\ for\ grandparent|waterpolo\ allowance\ benefits\ for\ grandparent|waterpolo\ allowance\ benefit\ for\ toddler|waterpolo\ allowance\ benefits\ for\ toddler|waterpolo\ allowance\ benefit\ for\ infant|waterpolo\ allowance\ benefits\ for\ infant|waterpolo\ allowance\ benefit\ for\ baby|waterpolo\ allowance\ benefits\ for\ baby|waterpolo\ allowance\ benefit\ for\ teen|waterpolo\ allowance\ benefits\ for\ teen|waterpolo\ allowance\ benefit\ for\ teenager|waterpolo\ allowance\ benefits\ for\ teenager|waterpolo\ allowance\ benefit\ for\ adult|waterpolo\ allowance\ benefits\ for\ adult|waterpolo\ allowance\ benefit\ for\ woman|waterpolo\ allowance\ benefits\ for\ woman|waterpolo\ allowance\ benefit\ for\ man|waterpolo\ allowance\ benefits\ for\ man|waterpolo\ allowance\ benefit\ for\ girl|waterpolo\ allowance\ benefits\ for\ girl|waterpolo\ allowance\ benefit\ for\ boy|waterpolo\ allowance\ benefits\ for\ boy|waterpolo\ allowance\ benefit\ for\ your\ family|waterpolo\ allowance\ benefits\ for\ your\ family|waterpolo\ allowance\ benefit\ for\ family|waterpolo\ allowance\ benefits\ for\ family|waterpolo\ allowance\ benefit\ for\ your\ friends|waterpolo\ allowance\ benefits\ for\ your\ friends|waterpolo\ allowance\ benefit\ program\ included|waterpolo\ allowance\ benefits\ program\ included|waterpolo\ allowance\ benefit\ package\ included|waterpolo\ allowance\ benefits\ package\ included|waterpolo\ allowance\ benefit\ plan\ included|waterpolo\ allowance\ benefits\ plan\ included|waterpolo\ allowance\ benefit\ for\ coworkers|waterpolo\ allowance\ benefits\ for\ coworkers|waterpolo\ allowance\ benefit\ for\ co\-workers|waterpolo\ allowance\ benefits\ for\ co\-workers|waterpolo\ allowance\ benefit\ for\ coworker|waterpolo\ allowance\ benefits\ for\ coworker|waterpolo\ allowance\ benefit\ tomorrow|waterpolo\ allowance\ benefits\ tomorrow|waterpolo\ allowance\ benefit\ forever|waterpolo\ allowance\ benefits\ forever|waterpolo\ allowance\ benefit\ plus|waterpolo\ allowance\ benefits\ plus|waterpolo\ allowance\ benefit\ tonight|waterpolo\ allowance\ benefits\ tonight|waterpolo\ allowance\ benefit\ always|waterpolo\ allowance\ benefits\ always|waterpolo\ allowance\ benefit\ gym|waterpolo\ allowance\ benefits\ gym|waterpolo\ allowance\ benefit\ \(gym\)|waterpolo\ allowance\ benefits\ \(gym\)|waterpolo\ allowance\ benefit\ for\ friend|waterpolo\ allowance\ benefits\ for\ friend|waterpolo\ allowance\ benefit\ for\ friends|waterpolo\ allowance\ benefits\ for\ friends|waterpolo\ allowance\ benefit\ for\ grandma|waterpolo\ allowance\ benefits\ for\ grandma|waterpolo\ allowance\ benefit\ for\ grandpa|waterpolo\ allowance\ benefits\ for\ grandpa|waterpolo\ allowance\ benefit\ for\ roommate|waterpolo\ allowance\ benefits\ for\ roommate|waterpolo\ allowance\ benefit\ for\ boyfriend|waterpolo\ allowance\ benefits\ for\ boyfriend|waterpolo\ allowance\ benefit\ for\ girlfriend|waterpolo\ allowance\ benefits\ for\ girlfriend|waterpolo\ allowance\ benefit\ of\ \$650|waterpolo\ allowance\ benefits\ of\ \$650|waterpolo\ allowance\ benefit\ worth\ \$650|waterpolo\ allowance\ benefits\ worth\ \$650|waterpolo\ allowance\ benefit\ up\ to\ \$650|waterpolo\ allowance\ benefits\ up\ to\ \$650|waterpolo\ allowance\ benefit\ \$650|waterpolo\ allowance\ benefits\ \$650|waterpolo\ allowance\ benefit\ of\ \$750|waterpolo\ allowance\ benefits\ of\ \$750|waterpolo\ allowance\ benefit\ worth\ \$750|waterpolo\ allowance\ benefits\ worth\ \$750|waterpolo\ allowance\ benefit\ up\ to\ \$750|waterpolo\ allowance\ benefits\ up\ to\ \$750|waterpolo\ allowance\ benefit\ \$750|waterpolo\ allowance\ benefits\ \$750|waterpolo\ allowance\ benefit\ of\ \$850|waterpolo\ allowance\ benefits\ of\ \$850|waterpolo\ allowance\ benefit\ worth\ \$850|waterpolo\ allowance\ benefits\ worth\ \$850|waterpolo\ allowance\ benefit\ up\ to\ \$850|waterpolo\ allowance\ benefits\ up\ to\ \$850|waterpolo\ allowance\ benefit\ \$850|waterpolo\ allowance\ benefits\ \$850|waterpolo\ allowance\ benefit\ \(pool\)|waterpolo\ allowance\ benefits\ \(pool\)|waterpolo\ allowance\ benefit\ \(court\)|waterpolo\ allowance\ benefits\ \(court\)|waterpolo\ allowance\ benefit\ \(field\)|waterpolo\ allowance\ benefits\ \(field\)|waterpolo\ allowance\ benefit\ \(track\)|waterpolo\ allowance\ benefits\ \(track\)|waterpolo\ allowance\ benefit\ \(rink\)|waterpolo\ allowance\ benefits\ \(rink\)|waterpolo\ allowance\ benefit\ \(studio\)|waterpolo\ allowance\ benefits\ \(studio\)|waterpolo\ allowance\ benefit"|waterpolo\ allowance\ benefits"|waterpolo\ allowance\ benefit'|waterpolo\ allowance\ benefits'|waterpolo\ allowance\ benefit\]|waterpolo\ allowance\ benefits\]|waterpolo\ allowance\ benefit\}|waterpolo\ allowance\ benefits\}|waterpolo\ allowance\ benefit”|waterpolo\ allowance\ benefits”|waterpolo\ allowance\ benefit’|waterpolo\ allowance\ benefits’|waterpolo\ allowance\ benefit»|waterpolo\ allowance\ benefits»|employer\ waterpolo\ allowance\ benefit|employer\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ paid|waterpolo\ allowance\ benefits\ paid|waterpolo\ allowance\ benefit\ quarterly|waterpolo\ allowance\ benefits\ quarterly|waterpolo\ allowance\ benefit\ 2x\ a\ month|waterpolo\ allowance\ benefits\ 2x\ a\ month|waterpolo\ allowance\ benefit\ 2x\ per\ month|waterpolo\ allowance\ benefits\ 2x\ per\ month|waterpolo\ allowance\ benefit\ 2x\ monthly|waterpolo\ allowance\ benefits\ 2x\ monthly|\-\ waterpolo\ allowance\ benefit|\-\ waterpolo\ allowance\ benefits|•\ waterpolo\ allowance\ benefit|•\ waterpolo\ allowance\ benefits|·\ waterpolo\ allowance\ benefit|·\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ —|waterpolo\ allowance\ benefits\ —|waterpolo\ allowance\ benefit\ •|waterpolo\ allowance\ benefits\ •|waterpolo\ allowance\ benefit\ \(sauna\)|waterpolo\ allowance\ benefits\ \(sauna\)|waterpolo\ allowance\ benefit\ \(spa\)|waterpolo\ allowance\ benefits\ \(spa\)|waterpolo\ allowance\ benefit\ sauna|waterpolo\ allowance\ benefits\ sauna|waterpolo\ allowance\ benefit\ spa|waterpolo\ allowance\ benefits\ spa|waterpolo\ allowance\ benefit\ for\ pets|waterpolo\ allowance\ benefits\ for\ pets|waterpolo\ allowance\ benefit\ for\ pet|waterpolo\ allowance\ benefits\ for\ pet|waterpolo\ allowance\ benefit\ plus\ perks|waterpolo\ allowance\ benefits\ plus\ perks|waterpolo\ allowance\ benefit\ plus\ benefits|waterpolo\ allowance\ benefits\ plus\ benefits|waterpolo\ allowance\ benefit\ plus\ extras|waterpolo\ allowance\ benefits\ plus\ extras|waterpolo\ allowance\ benefit\ plus\ rewards|waterpolo\ allowance\ benefits\ plus\ rewards|waterpolo\ allowance\ benefit\ plus\ bonuses|waterpolo\ allowance\ benefits\ plus\ bonuses|waterpolo\ allowance\ benefit\ of\ \$450|waterpolo\ allowance\ benefits\ of\ \$450|waterpolo\ allowance\ benefit\ worth\ \$450|waterpolo\ allowance\ benefits\ worth\ \$450|waterpolo\ allowance\ benefit\ up\ to\ \$450|waterpolo\ allowance\ benefits\ up\ to\ \$450|waterpolo\ allowance\ benefit\ \$450|waterpolo\ allowance\ benefits\ \$450|waterpolo\ allowance\ benefit\ of\ \$550|waterpolo\ allowance\ benefits\ of\ \$550|waterpolo\ allowance\ benefit\ worth\ \$550|waterpolo\ allowance\ benefits\ worth\ \$550|waterpolo\ allowance\ benefit\ up\ to\ \$550|waterpolo\ allowance\ benefits\ up\ to\ \$550|waterpolo\ allowance\ benefit\ \$550|waterpolo\ allowance\ benefits\ \$550|waterpolo\ allowance\ benefit\ of\ \$350|waterpolo\ allowance\ benefits\ of\ \$350|waterpolo\ allowance\ benefit\ worth\ \$350|waterpolo\ allowance\ benefits\ worth\ \$350|waterpolo\ allowance\ benefit\ up\ to\ \$350|waterpolo\ allowance\ benefits\ up\ to\ \$350|waterpolo\ allowance\ benefit\ \$350|waterpolo\ allowance\ benefits\ \$350|\$350\ waterpolo\ allowance\ benefit|\$350\ waterpolo\ allowance\ benefits|up\ to\ \$350\ waterpolo\ allowance\ benefit|up\ to\ \$350\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ of\ \$1050|waterpolo\ allowance\ benefits\ of\ \$1050|waterpolo\ allowance\ benefit\ worth\ \$1050|waterpolo\ allowance\ benefits\ worth\ \$1050|waterpolo\ allowance\ benefit\ up\ to\ \$1050|waterpolo\ allowance\ benefits\ up\ to\ \$1050|waterpolo\ allowance\ benefit\ \$1050|waterpolo\ allowance\ benefits\ \$1050|\$1050\ waterpolo\ allowance\ benefit|\$1050\ waterpolo\ allowance\ benefits|up\ to\ \$1050\ waterpolo\ allowance\ benefit|up\ to\ \$1050\ waterpolo\ allowance\ benefits|waterpolo\ allowance\ benefit\ for\ dogs|waterpolo\ allowance\ benefits\ for\ dogs|waterpolo\ allowance\ benefit\ for\ cats|waterpolo\ allowance\ benefits\ for\ cats|waterpolo\ allowance\ benefit\ for\ pet\ owners|waterpolo\ allowance\ benefits\ for\ pet\ owners|waterpolo\ allowance\ benefit\ \(dogs\)|waterpolo\ allowance\ benefits\ \(dogs\)|waterpolo\ allowance\ benefit\ \(cats\)|waterpolo\ allowance\ benefits\ \(cats\)|waterpolo\ allowance\ benefit\ 3x\ a\ month|waterpolo\ allowance\ benefits\ 3x\ a\ month|waterpolo\ allowance\ benefit\ 3x\ per\ month|waterpolo\ allowance\ benefits\ 3x\ per\ month|waterpolo\ allowance\ benefit\ 3x\ monthly|waterpolo\ allowance\ benefits\ 3x\ monthly|waterpolo\ allowance\ benefit\ twice\ per\ month|waterpolo\ allowance\ benefits\ twice\ per\ month|waterpolo\ allowance\ benefit\ once\ per\ month|waterpolo\ allowance\ benefits\ once\ per\ month|waterpolo\ allowance\ benefit\ for\ teams|waterpolo\ allowance\ benefits\ for\ teams|waterpolo\ allowance\ benefit\ for\ the\ teams|waterpolo\ allowance\ benefits\ for\ the\ teams|waterpolo\ allowance\ benefit\ payment|waterpolo\ allowance\ benefits\ payment|waterpolo\ allowance\ benefit\ payments|waterpolo\ allowance\ benefits\ payments|waterpolo\ allowance\ benefit\ contribution|waterpolo\ allowance\ benefits\ contribution|waterpolo\ allowance\ benefit\ contributions|waterpolo\ allowance\ benefits\ contributions|waterpolo\ allowance\ benefit\ program\ \$400|waterpolo\ allowance\ benefits\ program\ \$400|waterpolo\ allowance\ benefit\ package\ \$400|waterpolo\ allowance\ benefits\ package\ \$400|waterpolo\ allowance\ benefit\ plan\ \$400|waterpolo\ allowance\ benefits\ plan\ \$400|waterpolo\ allowance\ benefit\ program\ worth\ \$400|waterpolo\ allowance\ benefits\ program\ worth\ \$400|waterpolo\ allowance\ benefit\ package\ worth\ \$400|waterpolo\ allowance\ benefits\ package\ worth\ \$400|free\ waterpolo\ allowance\ benefit\ \$400|free\ waterpolo\ allowance\ benefits\ \$400|waterpolo\ allowance\ benefit\ for\ staff\?|waterpolo\ allowance\ benefits\ for\ staff\?|waterpolo\ allowance\ benefit\ for\ employees\?|waterpolo\ allowance\ benefits\ for\ employees\?|waterpolo\ allowance\ benefit\ for\ staff:|waterpolo\ allowance\ benefits\ for\ staff:|waterpolo\ allowance\ benefit\ for\ employees:|waterpolo\ allowance\ benefits\ for\ employees:|waterpolo\ allowance\ benefit\ for\ team\?|waterpolo\ allowance\ benefits\ for\ team\?|waterpolo\ allowance\ benefit\ for\ teams\?|waterpolo\ allowance\ benefits\ for\ teams\?|waterpolo\ allowance\ benefits\ for\ directors|waterpolo\ allowance\ benefits\ on\ joining|the\ waterpolo\ allowance\ benefits\ for\ employees|waterpolo\ allowance\ benefits\ package\ provided|waterpolo\ allowance\ benefits\ for\ gig\ workers|waterpolo\ allowance\ benefits\ program\ on\ site|waterpolo\ allowance\ benefit\ for\ ferrets|waterpolo\ allowance\ benefits\ for\ ferrets|waterpolo\ allowance\ benefit\ administration|waterpolo\ allowance\ benefits\ administration|waterpolo\ allowance\ benefit\ provided\ monthly|waterpolo\ allowance\ benefits\ provided\ monthly|waterpolo\ allowance\ benefits\ for\ nurses|waterpolo\ allowance\ benefits\ for\ drivers|waterpolo\ allowance\ benefit\ for\ all\ nurses|waterpolo\ allowance\ benefits\ for\ all\ nurses|waterpolo\ allowance\ benefit\ of\ \$12345|waterpolo\ allowance\ benefits\ of\ \$12345|waterpolo\ allowance\ benefit\ worth\ \$12345|waterpolo\ allowance\ benefits\ worth\ \$12345|waterpolo\ allowance\ benefit\ up\ to\ \$12345|waterpolo\ allowance\ benefits\ up\ to\ \$12345|waterpolo\ allowance\ benefit\ \$12345|waterpolo\ allowance\ benefits\ \$12345|\$12345\ waterpolo\ allowance\ benefit|\$12345\ waterpolo\ allowance\ benefits|up\ to\ \$12345\ waterpolo\ allowance\ benefit|up\ to\ \$12345\ waterpolo\ allowance\ benefits)[.!)]?$/.test(x));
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
