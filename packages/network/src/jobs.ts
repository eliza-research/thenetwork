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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cumbia\ pass\ benefit|cumbia\ pass\ benefit\ program|cumbia\ pass\ provided\ benefit|cumbia\ pass\ allowance\ benefit|cumbia\ pass\ stipend\ benefit|cumbia\ pass\ coverage\ benefit|cumbia\ pass\ perk\ benefit\ program|cumbia\ pass\ access\ benefit\ program|cumbia\ pass\ benefit\ provided|employee\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ program\ provided|cumbia\ pass\ benefits|cumbia\ pass\ benefit\ included|cumbia\ pass\ benefit\ package|includes\ cumbia\ pass\ benefit|free\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\-program|cumbia\-pass\ benefit\-program|cumbia\ pass\ benefit\ plan|cumbia\ pass\ benefit\ offered|cumbia\ pass\ benefits\ program|cumbia\ pass\-benefit|cumbia\-pass\ benefit|cumbia\-pass\-benefit|cumbia\ pass\-benefit\ program|cumbia\ pass\ benefits\ package|employee\ cumbia\ pass\ benefits|cumbia\ pass\ benefits\ included|cumbia\-pass\ benefits|cumbia\ pass\ benefits\ plan|cumbia\ pass\ benefits\ offered|includes\ cumbia\ pass\ benefits|free\ cumbia\ pass\ benefits|a\ cumbia\ pass\ benefit|the\ cumbia\ pass\ benefit|\(cumbia\ pass\ benefit\)|cumbia\ pass\ benefit\?|cumbia\ pass\ benefit:|cumbia\ pass\ benefits\ program\ provided|cumbia–pass\ benefit|a\ cumbia\ pass\ benefits|the\ cumbia\ pass\ benefits|free\ cumbia\ pass\ benefits\ program|includes\ cumbia\ pass\ benefit\ program|free\ cumbia\ pass\ benefit\ program|cumbia\ pass\ benefit\ available|cumbia\ pass\ benefits\ available|employee\ cumbia\ pass\ benefits\ program|our\ cumbia\ pass\ benefit|with\ cumbia\ pass\ benefit|cumbia\ pass–benefit|cumbia\ pass\ benefit\ for\ employees|cumbia\ pass\ benefits\ for\ employees|cumbia\ pass\ benefit\ for\ all\ employees|cumbia\ pass\ benefits\ for\ all\ employees|cumbia\ pass\ benefit\ for\ staff|cumbia\ pass\ benefits\ for\ staff|cumbia\ pass\ benefit\ for\ all\ staff|cumbia\ pass\ benefits\ for\ all\ staff|cumbia—pass\ benefit|cumbia\ pass—benefit|cumbia—pass\ benefits|cumbia\ pass—benefits|cumbia–pass\ benefits|cumbia\ pass–benefits|cumbia\ pass\-benefits|cumbia\-pass\-benefits|cumbia\ pass\-benefits\ program|cumbia\-pass\ benefits\ program|cumbia\-pass\ benefit\ program|cumbia\-pass\ benefit\ plan|cumbia\-pass\ benefits\ plan|cumbia\ pass\ benefit\ programs|cumbia\ pass\ benefits\ programs|cumbia\ pass\ benefits\-program|cumbia–pass\ benefit\ program|cumbia—pass\ benefit\ program|a\ cumbia\ pass\ benefit\ program|the\ cumbia\ pass\ benefit\ program|a\ cumbia\ pass\ benefits\ program|cumbia–pass–benefit|cumbia–pass–benefits|cumbia—pass—benefit|cumbia\ pass\ benefit\ for\ team|cumbia\ pass\ benefits\ for\ team|cumbia\ pass\ benefit\ for\ the\ team|cumbia\ pass\ benefits\ for\ the\ team|including\ cumbia\ pass\ benefit|including\ cumbia\ pass\ benefits|includes\ a\ cumbia\ pass\ benefit|includes\ the\ cumbia\ pass\ benefit|including\ a\ cumbia\ pass\ benefit|including\ the\ cumbia\ pass\ benefit|your\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ packages|cumbia\ pass\ benefit\ plans|cumbia\ pass\ benefits\ packages|cumbia\ pass\ benefits\ plans|cumbia\ pass\ benefit\ for\ everyone|cumbia\ pass\ benefits\ for\ everyone|cumbia\ pass\ benefit\ for\ members|cumbia\ pass\ benefit\ for\ workers|cumbia—pass—benefits|cumbia\ pass\ benefit\ for\ team\ members|cumbia\ pass\ benefits\ for\ team\ members|cumbia\ pass\ benefit\ for\ the\ team\ members|cumbia\ pass\ benefit\ for\ all\ team\ members|cumbia\ pass\ benefit\ for\ colleagues|cumbia\ pass\ benefits\ for\ colleagues|cumbia\ pass\ benefit\ for\ teammates|cumbia\ pass\ benefits\ for\ teammates|cumbia\ pass\ benefits\ for\ workers|cumbia\ pass\ benefit\ for\ all\ workers|cumbia\ pass\ benefit\ for\ personnel|cumbia\ pass\ benefits\ for\ personnel|cumbia\ pass\ benefits\ for\ all\ workers|cumbia\ pass\ benefit\ for\ all\ colleagues|cumbia\ pass\ benefits\ for\ all\ colleagues|cumbia\ pass\ benefit\ for\ all\ teammates|cumbia\ pass\ benefits\ for\ all\ teammates|cumbia\ pass\ benefit\ for\ all\ personnel|cumbia\ pass\ benefits\ for\ all\ personnel|cumbia\ pass\ benefits\ for\ all\ members|cumbia\ pass\ benefit\ for\ all\ members|cumbia\ pass\ benefit\ program\ for\ employees|cumbia\ pass\ benefits\ program\ for\ employees|cumbia\ pass\ benefit\ plan\ for\ staff|cumbia\ pass\ benefits\ plan\ for\ staff|cumbia\ pass\ benefit\ program\ for\ staff|cumbia\ pass\ benefit\ plan\ for\ employees|cumbia\ pass\ benefits\ program\ for\ staff|cumbia\ pass\ benefits\ plan\ for\ employees|cumbia\ pass\ benefit\ for\ our\ staff|cumbia\ pass\ benefits\ for\ our\ staff|cumbia\ pass\ benefit\ for\ our\ team|cumbia\ pass\ benefits\ for\ our\ team|cumbia\ pass\ benefit\ for\ our\ employees|employee\ cumbia\ pass\ benefit\ program|employee\ cumbia\ pass\ benefit\ plan|employees\ cumbia\ pass\ benefit\ program|staff\ cumbia\ pass\ benefit\ program|monthly\ cumbia\ pass\ benefit|monthly\ cumbia\ pass\ benefits|monthly\ cumbia\ pass\ benefit\ program|monthly\ cumbia\ pass\ benefits\ program|monthly\ cumbia\ pass\ benefit\ plan|monthly\ cumbia\ pass\ benefits\ plan|free\ cumbia\ pass\ benefit\ plan|free\ cumbia\ pass\ benefits\ plan|cumbia\ pass\ benefit\ plan\ provided|cumbia\ pass\ benefits\ plan\ provided|cumbia\ pass\ benefit\ package\ provided|our\ cumbia\ pass\ benefits|cumbia\-pass\ benefit\ for\ staff|cumbia\-pass\ benefits\ for\ staff|cumbia\-pass\ benefit\ for\ employees|cumbia\-pass\ benefit\ for\ team|cumbia\-pass\ benefit\ for\ all\ employees|cumbia\-pass\ benefit\ for\ all\ staff|cumbia\ pass\ benefit\ for\ contractors|cumbia\ pass\ benefits\ for\ contractors|cumbia\ pass\ benefit\ scheme|cumbia\ pass\ benefits\ scheme|a\ cumbia\-pass\-benefit|a\ cumbia\-pass\ benefit|a\ cumbia\ pass\-benefit|the\ cumbia\-pass\-benefit|the\ cumbia\-pass\ benefits|the\ cumbia\ pass\-benefits|the\ cumbia\-pass\-benefits|cumbia\-pass\ benefits\ programs|cumbia\-pass\-benefits\ programs|cumbia\ pass\-benefits\ programs|annual\ cumbia\ pass\ benefit|annual\ cumbia\ pass\ benefits|annual\ cumbia\ pass\ benefit\ program|annual\ cumbia\ pass\ benefit\ plan|cumbia\ pass\ benefit\ for\ interns|cumbia\ pass\ benefits\ for\ interns|cumbia\ pass\ benefit\ program\ for\ interns|generous\ cumbia\ pass\ benefit|generous\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ for\ you|cumbia\ pass\ benefits\ for\ you|with\ a\ cumbia\ pass\ benefit|with\ a\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ program\ for\ team|cumbia\ pass\ benefits\ program\ for\ team|cumbia\ pass\ benefit\ plan\ for\ team|cumbia\ pass\ benefits\ plan\ for\ team|cumbia\ pass\ benefit\ program\ for\ the\ team|cumbia\ pass\ benefit\ plan\ for\ the\ team|cumbia\ pass\ benefit\ program\ for\ our\ team|cumbia\ pass\ benefit\ plan\ for\ our\ team|cumbia\ pass\ benefit\ package\ for\ team|cumbia\ pass\ benefits\ package\ for\ team|cumbia\ pass\ benefit\ programs\ for\ team|cumbia\ pass\ benefit\ plans\ for\ team|cumbia\ pass\ benefit\ for\ new\ hires|cumbia\ pass\ benefits\ for\ new\ hires|cumbia\ pass\ benefit\ program\ for\ new\ hires|quarterly\ cumbia\ pass\ benefit|quarterly\ cumbia\ pass\ benefits|quarterly\ cumbia\ pass\ benefit\ program|quarterly\ cumbia\ pass\ benefit\ plan|cumbia\ passs\ benefit|cumbia\ passs\ benefits|cumbia\ pass\ benefit\ monthly|cumbia\ pass\ benefits\ monthly|wellness\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\.\.\.|cumbia\ pass\ benefit\ program\ for\ all\ employees|cumbia\ pass\ benefit\ plan\ for\ all\ staff|cumbia\ pass\ benefit\ package\ for\ employees|cumbia\ pass\ benefit\ program\ for\ contractors|cumbia\ pass\ benefit\ scheme\ for\ employees|cumbia\ pass\ benefit\ available\ for\ employees|cumbia\ pass\ benefit\ included\ for\ staff|cumbia\ pass\ benefit\ stipend|cumbia\ pass\ benefit\ of\ \$100|cumbia\ pass\ benefits\ program\ for\ all\ employees|cumbia\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ cumbia\ pass\ benefit|free\ monthly\ cumbia\ pass\ benefits|monthly\ free\ cumbia\ pass\ benefit|free\ weekly\ cumbia\ pass\ benefit|free\ annual\ cumbia\ pass\ benefit|free\ quarterly\ cumbia\ pass\ benefit|weekly\ cumbia\ pass\ benefit|weekly\ cumbia\ pass\ benefits|daily\ cumbia\ pass\ benefit|daily\ cumbia\ pass\ benefits|generous\ cumbia\ pass\ benefit\ program|generous\ cumbia\ pass\ benefits\ program|generous\ cumbia\ pass\ benefit\ plan|generous\ cumbia\ pass\ benefit\ package|monthly\ cumbia\ pass\ benefit\ package|monthly\ cumbia\ pass\ benefits\ package|annual\ cumbia\ pass\ benefit\ package|quarterly\ cumbia\ pass\ benefit\ package|weekly\ cumbia\ pass\ benefit\ package|monthly\ cumbia\ pass\ stipend\ benefit|cumbia\ pass\ benefit\ entitlement|cumbia\ pass\ benefits\ entitlement|cumbia\ pass\ benefit\ offer|cumbia\ pass\ benefits\ offer|cumbia\ pass\ benefit\ perk|cumbia\ pass\ benefits\ perk|cumbia\ pass\ benefit\ available\ for\ staff|cumbia\ pass\ benefit\ \(included\)|cumbia\ pass\ benefits\ \(included\)|free\ cumbia\ pass\ benefit\ for\ staff|free\ cumbia\ pass\ benefits\ for\ staff|free\ cumbia\ pass\ benefit\ for\ employees|free\ cumbia\ pass\ benefits\ for\ employees|free\ cumbia\ pass\ benefit\ for\ team|free\ cumbia\ pass\ benefit\ for\ all\ staff|free\ cumbia\ pass\ benefit\ for\ our\ staff|free\ cumbia\ pass\ benefit\ for\ our\ team|our\ cumbia\ pass\ benefit\ program|our\ cumbia\ pass\ benefits\ program|our\ cumbia\ pass\ benefit\ plan|our\ cumbia\ pass\ benefits\ plan|our\ cumbia\ pass\ benefit\ package|our\ cumbia\ pass\ benefits\ package|your\ cumbia\ pass\ benefit\ program|your\ cumbia\ pass\ benefit\ plan|cumbia\ pass\ benefit\ for\ remote\ staff|cumbia\ pass\ benefits\ for\ remote\ staff|cumbia\ pass\ benefit\ for\ remote\ employees|cumbia\ pass\ benefits\ for\ remote\ employees|cumbia\ pass\ benefit\ for\ remote\ team|cumbia\ pass\ benefit\ for\ remote\ workers|cumbia\ pass\ benefit\ for\ remote\ team\ members|remote\ cumbia\ pass\ benefit|remote\ cumbia\ pass\ benefits|remote\ cumbia\ pass\ benefit\ program|cumbia\ pass\ benefit\ for\ hybrid\ staff|cumbia\ pass\ benefit\ for\ hybrid\ employees|hybrid\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ for\ on\-site\ staff|staff\ cumbia\ pass\ benefit|staff\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ schemes|cumbia\ pass\ benefits\ schemes|cumbia\ pass\ benefit\ of\ \$50|cumbia\ pass\ benefits\ of\ \$50|cumbia\ pass\ benefit\ of\ \$25|cumbia\ pass\ benefit\ of\ \$200|monthly\ free\ cumbia\ pass\ benefits|free\ monthly\ cumbia\ pass\ benefit\ program|with\ cumbia\ pass\ benefits|with\ the\ cumbia\ pass\ benefit|with\ the\ cumbia\ pass\ benefits|our\ cumbia\ pass\ benefit\ for\ staff|our\ cumbia\ pass\ benefits\ for\ staff|our\ cumbia\ pass\ benefit\ for\ employees|our\ cumbia\ pass\ benefit\ for\ team|your\ cumbia\ pass\ benefit\ for\ staff|cumbia\ pass\ benefits\ provided|cumbia\ pass\ benefit\ provided\ for\ staff|weekly\ cumbia\ pass\ benefit\ program|weekly\ cumbia\ pass\ benefits\ program|weekly\ cumbia\ pass\ benefit\ plan|daily\ cumbia\ pass\ benefit\ program|cumbia\ pass\ benefit\ for\ part\-timers|cumbia\ pass\ benefits\ for\ part\-timers|cumbia\ pass\ benefit\ for\ part\-time\ staff|cumbia\ pass\ benefit\ for\ full\-time\ staff|complimentary\ cumbia\ pass\ benefit|complimentary\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ for\ vendors|cumbia\ pass\ benefits\ for\ vendors|cumbia\ pass\ benefit\ onsite|cumbia\ pass\ benefits\ onsite|cumbia\ pass\ benefit\ on\-site|cumbia\ pass\ benefit\ for\ seasonal\ staff|cumbia\ pass\ benefits\ for\ seasonal\ staff|cumbia\ pass\ benefit\ for\ temporary\ staff|cumbia\ pass\ benefits\ for\ temporary\ staff|cumbia\ pass\ benefit\ for\ contract\ staff|cumbia\ pass\ benefits\ for\ contract\ staff|cumbia\ pass\ benefits\ for\ on\-site\ staff|cumbia\ pass\ benefits\ for\ on\-site\ employees|cumbia\ pass\ benefits\ for\ hybrid\ staff|cumbia\ pass\ benefits\ for\ hybrid\ employees|cumbia\ pass\ benefit\ for\ hybrid\ team|cumbia\ pass\ benefits\ for\ hybrid\ team|cumbia\ pass\ benefits\ for\ remote\ workers|cumbia\ pass\ benefit\ for\ on\-site\ team|cumbia\ pass\ benefits\ for\ on\-site\ team|cumbia\ pass\ benefit\ for\ on\-site\ workers|cumbia\ pass\ benefits\ for\ on\-site\ workers|cumbia\ pass\ benefit\ included\ for\ everyone|cumbia\ pass\ benefits\ included\ for\ everyone|cumbia\ pass\ benefit\ \(free\)|cumbia\ pass\ benefits\ \(free\)|cumbia\ pass\ benefit\ for\ seasonal\ employees|cumbia\ pass\ benefit\ for\ temporary\ employees|seasonal\ cumbia\ pass\ benefit|temporary\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ for\ seasonal\ workers|cumbia\ pass\ benefits\ for\ seasonal\ workers|cumbia\ pass\ benefit\ for\ contract\ workers|cumbia\ pass\ benefits\ for\ contract\ workers|cumbia\ pass\ benefit\ for\ hybrid\ workers|cumbia\ pass\ benefits\ for\ hybrid\ workers|cumbia\ pass\ benefit\ options|cumbia\ pass\ benefits\ options|cumbia\ pass\ benefit\ option|cumbia\ pass\ benefit\ for\ volunteers|cumbia\ pass\ benefits\ for\ volunteers|cumbia\ pass\ benefits\?|cumbia\ pass\ benefits:|cumbia\ pass\ benefits\.|cumbia\ pass\ benefits!|cumbia\ pass\ benefits\)|cumbia\ pass\ benefit\ included\ for\ all|employees\ cumbia\ pass\ benefit|employees\ cumbia\ pass\ benefits|a\ cumbia\ pass\ benefit\ for\ employees|a\ cumbia\ pass\ benefit\ for\ staff|the\ cumbia\ pass\ benefit\ for\ employees|the\ cumbia\ pass\ benefit\ for\ staff|cumbia\ pass\ benefit\ for\ the\ whole\ team|cumbia\ pass\ benefits\ for\ the\ whole\ team|cumbia\ pass\ benefit\ for\ everybody|cumbia\ pass\ benefits\ for\ everybody|paid\ cumbia\ pass\ benefit|paid\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ reimbursement|cumbia\ pass\ benefits\ reimbursement|cumbia\ pass\ benefit\ for\ new\ staff|cumbia\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ cumbia\ pass\ benefit|includes\ generous\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ for\ new\ employees|cumbia\ pass\ benefits\ for\ new\ employees|cumbia\ pass\ benefit\ for\ all|cumbia\ pass\ benefits\ for\ all|cumbia\ pass\ benefit\ for\ the\ staff|cumbia\ pass\ benefits\ for\ the\ staff|cumbia\ pass\ benefit\ for\ the\ employees|cumbia\ pass\ benefits\ for\ the\ employees|cumbia\ pass\ benefit\ for\ people|cumbia\ pass\ benefits\ for\ people|cumbia\ pass\ benefit\ for\ the\ office|cumbia\ pass\ benefits\ for\ the\ office|offers\ cumbia\ pass\ benefit|offers\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ at\ no\ cost|cumbia\ pass\ benefits\ at\ no\ cost|cumbia\ pass\ benefit\ annually|cumbia\ pass\ benefits\ annually|cumbia\ pass\ benefit\ yearly|cumbia\ pass\ benefits\ yearly|cumbia\ pass\ benefit\ for\ staff\ members|cumbia\ pass\ benefits\ for\ staff\ members|cumbia\ pass\ benefit\ of\ \$75|cumbia\ pass\ benefit\ of\ \$150|cumbia\ pass\ benefit\ of\ \$1000|yearly\ cumbia\ pass\ benefit|yearly\ cumbia\ pass\ benefits|we\ offer\ a\ cumbia\ pass\ benefit|we\ offer\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ applies|cumbia\ pass\ benefits\ apply|cumbia\ pass\ benefit\ eligibility|cumbia\ pass\ benefits\ eligibility|cumbia\ pass\ benefit\ for\ freelancers|cumbia\ pass\ benefits\ for\ freelancers|cumbia\ pass\ benefit\ for\ gig\ workers|cumbia\ pass\ benefit\ for\ shift\ workers|cumbia\ pass\ benefit\ for\ night\ staff|cumbia\ pass\ benefit\ for\ weekend\ staff|cumbia\ pass\ benefit\ for\ hourly\ staff|cumbia\ pass\ benefit\ for\ managers|cumbia\ pass\ benefit\ for\ directors|cumbia\ pass\ benefit\ for\ drivers|cumbia\ pass\ benefit\ for\ nurses|cumbia\ pass\ benefit\ for\ trainees|cumbia\ pass\ benefit\ for\ part\-time\ workers|cumbia\ pass\ benefits\ for\ part\-time\ workers|cumbia\ pass\ benefit\ for\ full\-time\ workers|cumbia\ pass\ benefits\ for\ full\-time\ workers|cumbia\ pass\ benefit\ for\ our\ contractors|cumbia\ pass\ benefits\ for\ our\ contractors|cumbia\ pass\ benefit\ of\ \$250|cumbia\ pass\ benefit\ of\ \$300|cumbia\ pass\ benefit\ worth\ \$100|cumbia\ pass\ benefit\ worth\ \$500|cumbia\ pass\ benefit\ up\ to\ \$100|cumbia\ pass\ benefits\ up\ to\ \$100|cumbia\ pass\ benefit\ \(monthly\)|cumbia\ pass\ benefits\ \(monthly\)|cumbia\ pass\ benefit\ \(remote\)|cumbia\ pass\ benefit\ \(for\ employees\)|cumbia\ pass\ benefit\ subsidy|cumbia\ pass\ benefit\ discount|cumbia\ pass\ benefit\ voucher|subsidized\ cumbia\ pass\ benefit|subsidized\ cumbia\ pass\ benefits|company\ cumbia\ pass\ benefit|company\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ –\ program|cumbia\ pass\ benefit\ –\ included|cumbia\ pass\ benefit!!|cumbia\ pass\ benefits!!|cumbia\ pass\ benefit!\?|cumbia\ pass\ benefit\ for\ students|cumbia\ pass\ benefits\ for\ students|cumbia\ pass\ benefit\ for\ learners|cumbia\ pass\ benefits\ for\ learners|cumbia\ pass\ benefit\ for\ pupils|cumbia\ pass\ benefit\ for\ teachers|cumbia\ pass\ benefit\ for\ parents|cumbia\ pass\ benefit\ for\ graduates|cumbia\ pass\ benefit\ for\ alumni|cumbia\ pass\ benefit\ for\ a\ student|student\ cumbia\ pass\ benefit|student\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ credit|cumbia\ pass\ benefits\ credit|cumbia\ pass\ benefit\ credits|cumbia\ pass\ benefit\ worth\ \$250|cumbia\ pass\ benefits\ worth\ \$250|cumbia\ pass\ benefit\ worth\ \$50|cumbia\ pass\ benefit\ worth\ \$200|cumbia\ pass\ benefit\ worth\ \$75|cumbia\ pass\ benefit\ worth\ \$150|cumbia\ pass\ benefit\ of\ \$500|cumbia\ pass\ benefits\ of\ \$500|cumbia\ pass\ benefit\ up\ to\ \$250|cumbia\ pass\ benefits\ up\ to\ \$250|cumbia\ pass\ benefit\ allowance|cumbia\ pass\ benefits\ allowance|cumbia\ pass\ benefit\ cashback|cumbia\ pass\ benefit\ rebate|cumbia\ pass\ benefit\ refund|cumbia\ pass\ benefit\-programs|cumbia\ pass\ benefits\-programs|cumbia\ pass\ benefit\-plans|cumbia\ pass\ benefit\-packages|cumbia\ pass\ benefit–program|cumbia\ pass\ benefit–programs|cumbia\ pass\ benefit–plan|cumbia\ pass\ benefit–plans|cumbia\ pass\ benefit–package|cumbia\ pass\ benefit–packages|cumbia\ pass\ benefits–program|cumbia\ pass\ benefits–programs|cumbia\ pass\ benefit—program|cumbia\ pass\ benefit—programs|cumbia\ pass\ benefit—plan|cumbia\ pass\ benefit—package|cumbia\ pass\ benefit\ \(staff\)|cumbia\ pass\ benefits\ \(staff\)|cumbia\ pass\ benefit\ \(employees\)|cumbia\ pass\ benefit\ \(team\)|cumbia\ pass\ benefit\ \(all\ staff\)|cumbia\ pass\ benefit\ \(everyone\)|cumbia\ pass\ benefit\ \(for\ staff\)|no\ cumbia\ pass\ benefit|no\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ policy|cumbia\ pass\ benefits\ policy|cumbia\ pass\ benefit\ policies|cumbia\ pass\ benefits–plan|cumbia\ pass\ benefits–plans|cumbia\ pass\ benefits–package|cumbia\ pass\ benefits–packages|cumbia\ pass\ benefits—program|cumbia\ pass\ benefits—programs|cumbia\ pass\ benefits—plan|cumbia\ pass\ benefits—plans|cumbia\ pass\ benefits—package|cumbia\ pass\ benefits—packages|cumbia\ pass\ benefit—plans|cumbia\ pass\ benefit—packages|cumbia\ pass\ benefit\-perk|cumbia\ pass\ benefit\-perks|cumbia\ pass\ benefits\-perk|cumbia\ pass\ benefit\-scheme|cumbia\ pass\ benefit\-schemes|cumbia\ pass\ benefit\-option|cumbia\ pass\ benefit\-options|cumbia\ pass\ benefit\-policy|cumbia\ pass\ benefit\-policies|cumbia\ pass\ benefit\-entitlement|cumbia\ pass\ benefit\-reimbursement|cumbia\ pass\ benefit\-stipend|cumbia\ pass\ benefit\-allowance|a\ cumbia\ pass\ benefit\ plan|a\ cumbia\ pass\ benefit\ plans|a\ cumbia\ pass\ benefit\ package|a\ cumbia\ pass\ benefit\ packages|a\ cumbia\ pass\ benefits\ plan|a\ cumbia\ pass\ benefits\ package|a\ cumbia\ pass\ benefit\ perk|a\ cumbia\ pass\ benefit\ scheme|a\ cumbia\ pass\ benefit\ policy|the\ cumbia\ pass\ benefit\ plan|the\ cumbia\ pass\ benefit\ package|the\ cumbia\ pass\ benefits\ plan|the\ cumbia\ pass\ benefits\ package|the\ cumbia\ pass\ benefit\ perk|the\ cumbia\ pass\ benefit\ scheme|cumbia\ pass\ benefit\ today|cumbia\ pass\ benefits\ today|cumbia\ pass\ benefit\ now|cumbia\ pass\ benefits\ now|cumbia\ pass\ benefit\ plan\ today|cumbia\ pass\ benefit\ program\ today|cumbia\ pass\ benefit\ of\ \$400|cumbia\ pass\ benefits\ of\ \$400|cumbia\ pass\ benefit\ worth\ \$400|cumbia\ pass\ benefits\ worth\ \$400|cumbia\ pass\ benefit\ up\ to\ \$400|cumbia\ pass\ benefits\ up\ to\ \$400|cumbia\ pass\ benefit\ of\ \$600|cumbia\ pass\ benefits\ of\ \$600|cumbia\ pass\ benefit\ worth\ \$600|cumbia\ pass\ benefits\ worth\ \$600|cumbia\ pass\ benefit\ up\ to\ \$600|cumbia\ pass\ benefits\ up\ to\ \$600|cumbia\ pass\ benefit\ of\ \$800|cumbia\ pass\ benefits\ of\ \$800|cumbia\ pass\ benefit\ worth\ \$800|cumbia\ pass\ benefits\ worth\ \$800|cumbia\ pass\ benefit\ up\ to\ \$800|cumbia\ pass\ benefits\ up\ to\ \$800|cumbia\ pass\ benefit\ for\ dads|cumbia\ pass\ benefits\ for\ dads|cumbia\ pass\ benefit\ for\ fathers|cumbia\ pass\ benefits\ for\ fathers|cumbia\ pass\ benefits\ for\ parents|cumbia\ pass\ benefit\ for\ crew|cumbia\ pass\ benefits\ for\ crew|cumbia\ pass\ benefit\ for\ aides|cumbia\ pass\ benefits\ for\ aides|cumbia\ pass\ benefit\ for\ temps|cumbia\ pass\ benefits\ for\ temps|cumbia\ pass\ benefit\ for\ helpers|cumbia\ pass\ benefits\ for\ helpers|cumbia\ pass\ benefit\ for\ apprentices|cumbia\ pass\ benefits\ for\ apprentices|cumbia\ pass\ benefit\ for\ applicants|cumbia\ pass\ benefits\ for\ applicants|cumbia\ pass\ benefit\ for\ candidates|cumbia\ pass\ benefits\ for\ candidates|cumbia\ pass\ benefit\ for\ executives|cumbia\ pass\ benefits\ for\ executives|cumbia\ pass\ benefit\ bonus|cumbia\ pass\ benefits\ bonus|cumbia\ pass\ benefit\ grant|cumbia\ pass\ benefits\ grant|cumbia\ pass\ benefit\ points|cumbia\ pass\ benefits\ points|cumbia\ pass\ benefit\ reward|cumbia\ pass\ benefits\ reward|cumbia\ pass\ benefit\ coverage|cumbia\ pass\ benefits\ coverage|cumbia\ pass\ benefit\ fund|cumbia\ pass\ benefits\ fund|cumbia\ pass\ benefit\ support|cumbia\ pass\ benefits\ support|additional\ cumbia\ pass\ benefit|additional\ cumbia\ pass\ benefits|extra\ cumbia\ pass\ benefit|extra\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ \$400|cumbia\ pass\ benefits\ \$400|cumbia\ pass\ benefit\ \$600|cumbia\ pass\ benefits\ \$600|cumbia\ pass\ benefit\ \$800|cumbia\ pass\ benefits\ \$800|cumbia\ pass\ benefit\ \$900|cumbia\ pass\ benefits\ \$900|cumbia\ pass\ benefit\ of\ \$900|cumbia\ pass\ benefits\ of\ \$900|cumbia\ pass\ benefit\ worth\ \$900|cumbia\ pass\ benefits\ worth\ \$900|cumbia\ pass\ benefit\ up\ to\ \$900|cumbia\ pass\ benefits\ up\ to\ \$900|cumbia\ pass\ benefit\ for\ moms|cumbia\ pass\ benefits\ for\ moms|cumbia\ pass\ benefit\ for\ mothers|cumbia\ pass\ benefits\ for\ mothers|cumbia\ pass\ benefit\ for\ kids|cumbia\ pass\ benefits\ for\ kids|cumbia\ pass\ benefit\ for\ children|cumbia\ pass\ benefits\ for\ children|cumbia\ pass\ benefit\ for\ seniors|cumbia\ pass\ benefits\ for\ seniors|cumbia\ pass\ benefit\ for\ retirees|cumbia\ pass\ benefits\ for\ retirees|cumbia\ pass\ benefit\ for\ veterans|cumbia\ pass\ benefits\ for\ veterans|cumbia\ pass\ benefit\ for\ spouses|cumbia\ pass\ benefits\ for\ spouses|cumbia\ pass\ benefit\ for\ partners|cumbia\ pass\ benefits\ for\ partners|cumbia\ pass\ benefit\ for\ families|cumbia\ pass\ benefits\ for\ families|cumbia\ pass\ benefit\ for\ dependents|cumbia\ pass\ benefits\ for\ dependents|cumbia\ pass\ benefit\ card|cumbia\ pass\ benefits\ card|cumbia\ pass\ benefit\ pass|cumbia\ pass\ benefits\ pass|cumbia\ pass\ benefit\ access|cumbia\ pass\ benefits\ access|cumbia\ pass\ benefit\ entry|cumbia\ pass\ benefits\ entry|cumbia\ pass\ benefit\ \$1000|cumbia\ pass\ benefits\ \$1000|cumbia\ pass\ benefit\ worth\ \$1000|cumbia\ pass\ benefits\ worth\ \$1000|cumbia\ pass\ benefit\ up\ to\ \$1000|cumbia\ pass\ benefits\ up\ to\ \$1000|cumbia\ pass\ benefit\ \$125|cumbia\ pass\ benefits\ \$125|cumbia\ pass\ benefit\ \$175|cumbia\ pass\ benefits\ \$175|cumbia\ pass\ benefit\ for\ grandparents|cumbia\ pass\ benefits\ for\ grandparents|cumbia\ pass\ benefit\ for\ toddlers|cumbia\ pass\ benefits\ for\ toddlers|cumbia\ pass\ benefit\ for\ infants|cumbia\ pass\ benefits\ for\ infants|cumbia\ pass\ benefit\ for\ babies|cumbia\ pass\ benefits\ for\ babies|cumbia\ pass\ benefit\ for\ teens|cumbia\ pass\ benefits\ for\ teens|cumbia\ pass\ benefit\ for\ teenagers|cumbia\ pass\ benefits\ for\ teenagers|cumbia\ pass\ benefit\ for\ adults|cumbia\ pass\ benefits\ for\ adults|cumbia\ pass\ benefit\ for\ women|cumbia\ pass\ benefits\ for\ women|cumbia\ pass\ benefit\ for\ men|cumbia\ pass\ benefits\ for\ men|cumbia\ pass\ benefit\ for\ girls|cumbia\ pass\ benefits\ for\ girls|cumbia\ pass\ benefit\ for\ boys|cumbia\ pass\ benefits\ for\ boys|cumbia\ pass\ benefit\ ticket|cumbia\ pass\ benefits\ ticket|cumbia\ pass\ benefits\ voucher|cumbia\ pass\ benefit\ membership|cumbia\ pass\ benefits\ membership|cumbia\ pass\ benefit\ subscription|cumbia\ pass\ benefits\ subscription|cumbia\ pass\ benefit\ \$1500|cumbia\ pass\ benefits\ \$1500|cumbia\ pass\ benefit\ worth\ \$1500|cumbia\ pass\ benefits\ worth\ \$1500|cumbia\ pass\ benefit\ up\ to\ \$1500|cumbia\ pass\ benefits\ up\ to\ \$1500|cumbia\ pass\ benefit\ \$225|cumbia\ pass\ benefits\ \$225|cumbia\ pass\ benefit\ \$275|cumbia\ pass\ benefits\ \$275|cumbia\ pass\ benefit\ is\ included|cumbia\ pass\ benefits\ are\ included|cumbia\ pass\ benefit\ is\ provided|cumbia\ pass\ benefits\ are\ provided|cumbia\ pass\ benefit\ \-\ included|cumbia\ pass\ benefits\ \-\ included|cumbia\ pass\ benefit\ \-\ provided|cumbia\ pass\ benefits\ \-\ provided|a\ monthly\ cumbia\ pass\ benefit|a\ monthly\ cumbia\ pass\ benefits|the\ monthly\ cumbia\ pass\ benefit|cumbia\ pass\ benefit\ per\ month|cumbia\ pass\ benefits\ per\ month|cumbia\ pass\ benefit\ per\ year|cumbia\ pass\ benefits\ per\ year|cumbia\ pass\ benefit\ \(worth\ \$100\)|cumbia\ pass\ benefits\ \(worth\ \$100\)|cumbia\ pass\ benefit\ \&\ more|cumbia\ pass\ benefits\ \&\ more|cumbia\ pass\ benefit\ from\ day\ one|cumbia\ pass\ benefits\ from\ day\ one|cumbia\ pass\ benefit\ for\ every\ employee|cumbia\ pass\ benefits\ for\ every\ employee|cumbia\ pass\ benefit\ for\ each\ employee|cumbia\ pass\ benefits\ for\ each\ employee|cumbia\ pass\ benefit\ for\ every\ worker|cumbia\ pass\ benefits\ for\ every\ worker|cumbia\ pass\ benefit\ for\ each\ worker|cumbia\ pass\ benefits\ for\ each\ worker|cumbia\ pass\ benefit\ for\ employee|cumbia\ pass\ benefits\ for\ employee|cumbia\ pass\ benefit\ for\ worker|cumbia\ pass\ benefits\ for\ worker|cumbia\ pass\ benefit\ for\ all\ the\ staff|cumbia\ pass\ benefits\ for\ all\ the\ staff|cumbia\ pass\ benefit\ for\ all\ the\ employees|cumbia\ pass\ benefits\ for\ all\ the\ employees|cumbia\ pass\ benefit\ perks|cumbia\ pass\ benefits\ perks|cumbia\ pass\ benefit\ weekly|cumbia\ pass\ benefits\ weekly|cumbia\ pass\ benefit\ \$700|cumbia\ pass\ benefits\ \$700|cumbia\ pass\ benefit\ \$500|cumbia\ pass\ benefits\ \$500|cumbia\ pass\ benefit\ worth\ \$950|cumbia\ pass\ benefits\ worth\ \$950|cumbia\ pass\ benefit\ worth\ \$700|cumbia\ pass\ benefits\ worth\ \$700|cumbia\ pass\ benefit\ up\ to\ \$700|cumbia\ pass\ benefits\ up\ to\ \$700|cumbia\ pass\ benefit\ for\ sons|cumbia\ pass\ benefits\ for\ sons|cumbia\ pass\ benefit\ for\ daughters|cumbia\ pass\ benefits\ for\ daughters|cumbia\ pass\ benefit\ for\ siblings|cumbia\ pass\ benefits\ for\ siblings|cumbia\ pass\ benefit\ for\ brothers|cumbia\ pass\ benefits\ for\ brothers|cumbia\ pass\ benefit\ for\ sisters|cumbia\ pass\ benefits\ for\ sisters|cumbia\ pass\ benefit\ for\ husbands|cumbia\ pass\ benefits\ for\ husbands|cumbia\ pass\ benefit\ for\ wives|cumbia\ pass\ benefits\ for\ wives|cumbia\ pass\ benefit\ for\ grandchildren|cumbia\ pass\ benefits\ for\ grandchildren|cumbia\ pass\ benefit\ for\ nieces|cumbia\ pass\ benefits\ for\ nieces|cumbia\ pass\ benefit\ for\ nephews|cumbia\ pass\ benefits\ for\ nephews|cumbia\ pass\ benefit\ for\ uncles|cumbia\ pass\ benefits\ for\ uncles|cumbia\ pass\ benefit\ for\ aunts|cumbia\ pass\ benefits\ for\ aunts|cumbia\ pass\ benefit\ for\ cousins|cumbia\ pass\ benefits\ for\ cousins|cumbia\ pass\ benefit\ wallet|cumbia\ pass\ benefits\ wallet|cumbia\ pass\ benefit\ gift|cumbia\ pass\ benefits\ gift|cumbia\ pass\ benefit\ coupon|cumbia\ pass\ benefits\ coupon|cumbia\ pass\ benefit\ deal|cumbia\ pass\ benefits\ deal|cumbia\ pass\ benefit\ credit\ card|cumbia\ pass\ benefits\ credit\ card|cumbia\ pass\ benefit\ gift\ card|cumbia\ pass\ benefits\ gift\ card|cumbia\ pass\ benefit\ \$2000|cumbia\ pass\ benefits\ \$2000|cumbia\ pass\ benefit\ worth\ \$2000|cumbia\ pass\ benefits\ worth\ \$2000|cumbia\ pass\ benefit\ up\ to\ \$2000|cumbia\ pass\ benefits\ up\ to\ \$2000|cumbia\ pass\ benefit\ \$325|cumbia\ pass\ benefits\ \$325|cumbia\ pass\ benefit\ \$375|cumbia\ pass\ benefits\ \$375|cumbia\ pass\ benefit…|cumbia\ pass\ benefits…|cumbia\ pass\ benefit\ …|cumbia\ pass\ benefits\ …|cumbia\ pass\ benefit\-|cumbia\ pass\ benefits\-|cumbia\ pass\ benefit\ \-|cumbia\ pass\ benefits\ \-|cumbia\ pass\ benefit–|cumbia\ pass\ benefits–|cumbia\ pass\ benefit—|cumbia\ pass\ benefits—|cumbia\ pass\ benefit\ wallet\ for\ employees|cumbia\ pass\ benefits\ wallet\ for\ employees|cumbia\ pass\ benefit\ wallet\ for\ staff|cumbia\ pass\ benefits\ wallet\ for\ staff|cumbia\ pass\ benefit\ for\ in\-laws|cumbia\ pass\ benefits\ for\ in\-laws|cumbia\ pass\ benefit\ for\ stepchildren|cumbia\ pass\ benefits\ for\ stepchildren|cumbia\ pass\ benefit\ for\ stepkids|cumbia\ pass\ benefits\ for\ stepkids|cumbia\ pass\ benefit\ for\ foster\ children|cumbia\ pass\ benefits\ for\ foster\ children|cumbia\ pass\ benefit\ for\ adopted\ children|cumbia\ pass\ benefits\ for\ adopted\ children|cumbia\ pass\ benefit\ for\ godchildren|cumbia\ pass\ benefits\ for\ godchildren|cumbia\ pass\ benefit\ for\ grandsons|cumbia\ pass\ benefits\ for\ grandsons|cumbia\ pass\ benefit\ for\ granddaughters|cumbia\ pass\ benefits\ for\ granddaughters|cumbia\ pass\ benefit\ for\ great\-grandchildren|cumbia\ pass\ benefits\ for\ great\-grandchildren|cumbia\ pass\ benefit\ for\ parents\-in\-law|cumbia\ pass\ benefits\ for\ parents\-in\-law|cumbia\ pass\ benefit\ for\ mothers\-in\-law|cumbia\ pass\ benefits\ for\ mothers\-in\-law|cumbia\ pass\ benefit\ for\ fathers\-in\-law|cumbia\ pass\ benefits\ for\ fathers\-in\-law|cumbia\ pass\ benefit\ for\ sisters\-in\-law|cumbia\ pass\ benefits\ for\ sisters\-in\-law|cumbia\ pass\ benefit\ for\ brothers\-in\-law|cumbia\ pass\ benefits\ for\ brothers\-in\-law|cumbia\ pass\ benefit\ check|cumbia\ pass\ benefits\ check|cumbia\ pass\ benefit\ payout|cumbia\ pass\ benefits\ payout|cumbia\ pass\ benefit\ app|cumbia\ pass\ benefits\ app|cumbia\ pass\ benefit\ portal|cumbia\ pass\ benefits\ portal|cumbia\ pass\ benefit\ account|cumbia\ pass\ benefits\ account|cumbia\ pass\ benefit\ balance|cumbia\ pass\ benefits\ balance|cumbia\ pass\ benefit\ \$2500|cumbia\ pass\ benefits\ \$2500|cumbia\ pass\ benefit\ worth\ \$2500|cumbia\ pass\ benefits\ worth\ \$2500|cumbia\ pass\ benefit\ up\ to\ \$2500|cumbia\ pass\ benefits\ up\ to\ \$2500|cumbia\ pass\ benefit\ \$100|cumbia\ pass\ benefits\ \$100|cumbia\ pass\ benefit\ \$425|cumbia\ pass\ benefits\ \$425|cumbia\ pass\ benefit\ \$475|cumbia\ pass\ benefits\ \$475|cumbia\ pass\ benefit\ each\ month|cumbia\ pass\ benefits\ each\ month|cumbia\ pass\ benefit\ every\ month|cumbia\ pass\ benefits\ every\ month|cumbia\ pass\ benefit\ each\ year|cumbia\ pass\ benefits\ each\ year|cumbia\ pass\ benefit\ every\ year|cumbia\ pass\ benefits\ every\ year|cumbia\ pass\ benefit\ each\ week|cumbia\ pass\ benefits\ each\ week|cumbia\ pass\ benefit\ every\ week|cumbia\ pass\ benefits\ every\ week|cumbia\ pass\ benefit\ each\ day|cumbia\ pass\ benefits\ each\ day|cumbia\ pass\ benefit\ every\ day|cumbia\ pass\ benefits\ every\ day|cumbia\ pass\ benefit\ per\ week|cumbia\ pass\ benefits\ per\ week|cumbia\ pass\ benefit\ per\ day|cumbia\ pass\ benefits\ per\ day|cumbia\ pass\ benefit;|cumbia\ pass\ benefits;|cumbia\ pass\ benefit,|cumbia\ pass\ benefits,|cumbia\ pass\ benefit\ check\ for\ employees|cumbia\ pass\ benefits\ check\ for\ employees|cumbia\ pass\ benefit\ account\ for\ staff|cumbia\ pass\ benefits\ account\ for\ staff|free\ cumbia\ pass\ benefits\ for\ all\ staff|free\ cumbia\ pass\ benefit\ for\ all\ employees|free\ cumbia\ pass\ benefits\ for\ all\ employees|free\ cumbia\ pass\ benefits\ for\ team|free\ cumbia\ pass\ benefit\ for\ volunteers|free\ cumbia\ pass\ benefits\ for\ volunteers|free\ cumbia\ pass\ benefit\ for\ workers|free\ cumbia\ pass\ benefits\ for\ workers|free\ cumbia\ pass\ benefit\ for\ everyone|free\ cumbia\ pass\ benefits\ for\ everyone|free\ cumbia\ pass\ benefit\ for\ team\ members|free\ cumbia\ pass\ benefits\ for\ team\ members|free\ cumbia\ pass\ benefit\ for\ colleagues|free\ cumbia\ pass\ benefits\ for\ colleagues|includes\ cumbia\ pass\ benefit\ for\ staff|includes\ cumbia\ pass\ benefits\ for\ staff|includes\ cumbia\ pass\ benefit\ for\ employees|includes\ cumbia\ pass\ benefits\ for\ employees|includes\ cumbia\ pass\ benefit\ for\ all\ staff|includes\ cumbia\ pass\ benefits\ for\ all\ staff|includes\ cumbia\ pass\ benefit\ for\ all\ employees|includes\ cumbia\ pass\ benefits\ for\ all\ employees|includes\ cumbia\ pass\ benefit\ for\ team|includes\ cumbia\ pass\ benefits\ for\ team|includes\ cumbia\ pass\ benefit\ for\ volunteers|includes\ cumbia\ pass\ benefits\ for\ volunteers|includes\ cumbia\ pass\ benefit\ for\ workers|includes\ cumbia\ pass\ benefits\ for\ workers|includes\ cumbia\ pass\ benefit\ for\ everyone|includes\ cumbia\ pass\ benefits\ for\ everyone|includes\ cumbia\ pass\ benefit\ for\ team\ members|includes\ cumbia\ pass\ benefits\ for\ team\ members|includes\ cumbia\ pass\ benefit\ for\ colleagues|includes\ cumbia\ pass\ benefits\ for\ colleagues|with\ cumbia\ pass\ benefit\ for\ staff|with\ cumbia\ pass\ benefits\ for\ staff|with\ cumbia\ pass\ benefit\ for\ employees|with\ cumbia\ pass\ benefits\ for\ employees|with\ cumbia\ pass\ benefit\ for\ all\ staff|with\ cumbia\ pass\ benefits\ for\ all\ staff|with\ cumbia\ pass\ benefit\ for\ all\ employees|with\ cumbia\ pass\ benefits\ for\ all\ employees|with\ cumbia\ pass\ benefit\ for\ team|with\ cumbia\ pass\ benefits\ for\ team|with\ cumbia\ pass\ benefit\ for\ volunteers|with\ cumbia\ pass\ benefits\ for\ volunteers|with\ cumbia\ pass\ benefit\ for\ workers|with\ cumbia\ pass\ benefits\ for\ workers|with\ cumbia\ pass\ benefit\ for\ everyone|with\ cumbia\ pass\ benefits\ for\ everyone|with\ cumbia\ pass\ benefit\ for\ team\ members|with\ cumbia\ pass\ benefits\ for\ team\ members|with\ cumbia\ pass\ benefit\ for\ colleagues|with\ cumbia\ pass\ benefits\ for\ colleagues|our\ cumbia\ pass\ benefits\ for\ employees|our\ cumbia\ pass\ benefit\ for\ all\ staff|our\ cumbia\ pass\ benefits\ for\ all\ staff|our\ cumbia\ pass\ benefit\ for\ all\ employees|our\ cumbia\ pass\ benefits\ for\ all\ employees|our\ cumbia\ pass\ benefits\ for\ team|our\ cumbia\ pass\ benefit\ for\ volunteers|our\ cumbia\ pass\ benefits\ for\ volunteers|our\ cumbia\ pass\ benefit\ for\ workers|our\ cumbia\ pass\ benefits\ for\ workers|our\ cumbia\ pass\ benefit\ for\ everyone|our\ cumbia\ pass\ benefits\ for\ everyone|our\ cumbia\ pass\ benefit\ for\ team\ members|our\ cumbia\ pass\ benefits\ for\ team\ members|our\ cumbia\ pass\ benefit\ for\ colleagues|our\ cumbia\ pass\ benefits\ for\ colleagues|your\ cumbia\ pass\ benefits\ for\ staff|your\ cumbia\ pass\ benefit\ for\ employees|your\ cumbia\ pass\ benefits\ for\ employees|your\ cumbia\ pass\ benefit\ for\ all\ staff|your\ cumbia\ pass\ benefits\ for\ all\ staff|your\ cumbia\ pass\ benefit\ for\ all\ employees|your\ cumbia\ pass\ benefits\ for\ all\ employees|your\ cumbia\ pass\ benefit\ for\ team|your\ cumbia\ pass\ benefits\ for\ team|your\ cumbia\ pass\ benefit\ for\ volunteers|your\ cumbia\ pass\ benefits\ for\ volunteers|your\ cumbia\ pass\ benefit\ for\ workers|your\ cumbia\ pass\ benefits\ for\ workers|your\ cumbia\ pass\ benefit\ for\ everyone|your\ cumbia\ pass\ benefits\ for\ everyone|your\ cumbia\ pass\ benefit\ for\ team\ members|your\ cumbia\ pass\ benefits\ for\ team\ members|your\ cumbia\ pass\ benefit\ for\ colleagues|your\ cumbia\ pass\ benefits\ for\ colleagues|cumbia\ pass\ benefit\ for\ widows|cumbia\ pass\ benefits\ for\ widows|cumbia\ pass\ benefit\ for\ widowers|cumbia\ pass\ benefits\ for\ widowers|cumbia\ pass\ benefit\ for\ orphans|cumbia\ pass\ benefits\ for\ orphans|cumbia\ pass\ benefit\ for\ foster\ parents|cumbia\ pass\ benefits\ for\ foster\ parents|cumbia\ pass\ benefit\ for\ single\ parents|cumbia\ pass\ benefits\ for\ single\ parents|cumbia\ pass\ benefit\ for\ new\ parents|cumbia\ pass\ benefits\ for\ new\ parents|cumbia\ pass\ benefit\ for\ expecting\ mothers|cumbia\ pass\ benefits\ for\ expecting\ mothers|cumbia\ pass\ benefit\ for\ pregnant\ women|cumbia\ pass\ benefits\ for\ pregnant\ women|cumbia\ pass\ benefit\ helpline|cumbia\ pass\ benefits\ helpline|cumbia\ pass\ benefit\ hotline|cumbia\ pass\ benefits\ hotline|cumbia\ pass\ benefit\ center|cumbia\ pass\ benefits\ center|cumbia\ pass\ benefit\ centre|cumbia\ pass\ benefits\ centre|cumbia\ pass\ benefit\ office|cumbia\ pass\ benefits\ office|cumbia\ pass\ benefit\ desk|cumbia\ pass\ benefits\ desk|cumbia\ pass\ benefit\ line|cumbia\ pass\ benefits\ line|cumbia\ pass\ benefit\ \$3000|cumbia\ pass\ benefits\ \$3000|cumbia\ pass\ benefit\ worth\ \$3000|cumbia\ pass\ benefits\ worth\ \$3000|cumbia\ pass\ benefit\ up\ to\ \$3000|cumbia\ pass\ benefits\ up\ to\ \$3000|cumbia\ pass\ benefit\ \$525|cumbia\ pass\ benefits\ \$525|cumbia\ pass\ benefit\ \$575|cumbia\ pass\ benefits\ \$575|cumbia\ pass\ benefit\ twice\ a\ month|cumbia\ pass\ benefits\ twice\ a\ month|cumbia\ pass\ benefit\ twice\ a\ year|cumbia\ pass\ benefits\ twice\ a\ year|cumbia\ pass\ benefit\ once\ a\ month|cumbia\ pass\ benefits\ once\ a\ month|cumbia\ pass\ benefit\ once\ a\ year|cumbia\ pass\ benefits\ once\ a\ year|cumbia\ pass\ benefit\.\.|cumbia\ pass\ benefits\.\.|free\ cumbia\-pass\ benefit|free\ cumbia\-pass\ benefits|includes\ cumbia\-pass\ benefit|includes\ cumbia\-pass\ benefits|with\ cumbia\-pass\ benefit|with\ cumbia\-pass\ benefits|our\ cumbia\-pass\ benefit|our\ cumbia\-pass\ benefits|your\ cumbia\-pass\ benefit|your\ cumbia\-pass\ benefits|a\ cumbia\-pass\ benefits|the\ cumbia\-pass\ benefit|monthly\ cumbia\-pass\ benefit|monthly\ cumbia\-pass\ benefits|annual\ cumbia\-pass\ benefit|annual\ cumbia\-pass\ benefits|generous\ cumbia\-pass\ benefit|generous\ cumbia\-pass\ benefits|paid\ cumbia\-pass\ benefit|paid\ cumbia\-pass\ benefits|cumbia\-pass\ benefits\ for\ employees|cumbia\-pass\ benefits\ for\ all\ staff|cumbia\-pass\ benefits\ for\ all\ employees|cumbia\-pass\ benefits\ for\ team|cumbia\-pass\ benefit\ for\ volunteers|cumbia\-pass\ benefits\ for\ volunteers|cumbia\-pass\ benefit\ for\ workers|cumbia\-pass\ benefits\ for\ workers|cumbia\-pass\ benefit\ for\ everyone|cumbia\-pass\ benefits\ for\ everyone|cumbia\-pass\ benefit\ for\ team\ members|cumbia\-pass\ benefits\ for\ team\ members|cumbia\-pass\ benefit\ for\ colleagues|cumbia\-pass\ benefits\ for\ colleagues|cumbia\-pass\ benefit\ for\ contractors|cumbia\-pass\ benefits\ for\ contractors|cumbia\-pass\ benefit\ for\ interns|cumbia\-pass\ benefits\ for\ interns|cumbia\-pass\ benefit\ package|cumbia\-pass\ benefits\ package|cumbia\-pass\ benefit\ scheme|cumbia\-pass\ benefits\ scheme|cumbia\-pass\ benefit\ policy|cumbia\-pass\ benefits\ policy|cumbia\-pass\ benefit\ perk|cumbia\-pass\ benefits\ perk|cumbia\-pass\ benefit\ options|cumbia\-pass\ benefits\ options|cumbia\ pass\ benefit\ \$3500|cumbia\ pass\ benefits\ \$3500|cumbia\ pass\ benefit\ worth\ \$3500|cumbia\ pass\ benefits\ worth\ \$3500|cumbia\ pass\ benefit\ up\ to\ \$3500|cumbia\ pass\ benefits\ up\ to\ \$3500|cumbia\ pass\ benefit\ \$625|cumbia\ pass\ benefits\ \$625|cumbia\ pass\ benefit\ \$675|cumbia\ pass\ benefits\ \$675|cumbia\ pass\ benefit\ for\ stepparents|cumbia\ pass\ benefits\ for\ stepparents|cumbia\ pass\ benefit\ for\ stepmothers|cumbia\ pass\ benefits\ for\ stepmothers|cumbia\ pass\ benefit\ for\ stepfathers|cumbia\ pass\ benefits\ for\ stepfathers|cumbia\ pass\ benefit\ for\ godparents|cumbia\ pass\ benefits\ for\ godparents|cumbia\ pass\ benefit\ for\ godmothers|cumbia\ pass\ benefits\ for\ godmothers|cumbia\ pass\ benefit\ for\ godfathers|cumbia\ pass\ benefits\ for\ godfathers|cumbia\ pass\ benefit\ for\ boyfriends|cumbia\ pass\ benefits\ for\ boyfriends|cumbia\ pass\ benefit\ for\ girlfriends|cumbia\ pass\ benefits\ for\ girlfriends|cumbia\ pass\ benefit\ marketplace|cumbia\ pass\ benefits\ marketplace|cumbia\ pass\ benefit\ store|cumbia\ pass\ benefits\ store|cumbia\ pass\ benefit\ shop|cumbia\ pass\ benefits\ shop|cumbia\ pass\ benefit\ catalog|cumbia\ pass\ benefits\ catalog|cumbia\ pass\ benefit\ catalogue|cumbia\ pass\ benefits\ catalogue|cumbia\ pass\ benefit\ directory|cumbia\ pass\ benefits\ directory|cumbia\ pass\ benefit\ guide|cumbia\ pass\ benefits\ guide|cumbia\ pass\ benefit\ handbook|cumbia\ pass\ benefits\ handbook|cumbia\ pass\ benefit\ every\ other\ month|cumbia\ pass\ benefits\ every\ other\ month|cumbia\ pass\ benefit\ every\ other\ year|cumbia\ pass\ benefits\ every\ other\ year|cumbia\ pass\ benefit\ every\ other\ week|cumbia\ pass\ benefits\ every\ other\ week|cumbia\ pass\ benefit\ twice\ weekly|cumbia\ pass\ benefits\ twice\ weekly|cumbia\ pass\ benefit\ twice\ monthly|cumbia\ pass\ benefits\ twice\ monthly|cumbia\ pass\ benefit\ twice\ yearly|cumbia\ pass\ benefits\ twice\ yearly|cumbia\ pass\ benefit\ once\ weekly|cumbia\ pass\ benefits\ once\ weekly|cumbia\ pass\ benefits\.\.\.|"cumbia\ pass\ benefit"|"cumbia\ pass\ benefits"|'cumbia\ pass\ benefit'|'cumbia\ pass\ benefits'|“cumbia\ pass\ benefit”|“cumbia\ pass\ benefits”|‘cumbia\ pass\ benefit’|‘cumbia\ pass\ benefits’|\[cumbia\ pass\ benefit\]|\[cumbia\ pass\ benefits\]|\{cumbia\ pass\ benefit\}|\{cumbia\ pass\ benefits\}|«cumbia\ pass\ benefit»|«cumbia\ pass\ benefits»|\(cumbia\ pass\ benefit|\(cumbia\ pass\ benefits|\[cumbia\ pass\ benefit|\[cumbia\ pass\ benefits|cumbia​\ pass\ benefit|cumbia​\ pass\ benefits|cumbia\ pass\ bene​fit|cumbia\ pass\ bene​fits|cumbia‌\ pass\ benefit|cumbia‌\ pass\ benefits|cumbia\ pass\ bene‌fit|cumbia\ pass\ bene‌fits|cumbia‍\ pass\ benefit|cumbia‍\ pass\ benefits|cumbia\ pass\ bene‍fit|cumbia\ pass\ bene‍fits|cumbia­\ pass\ benefit|cumbia­\ pass\ benefits|cumbia\ pass\ bene­fit|cumbia\ pass\ bene­fits|cumbia⁠\ pass\ benefit|cumbia⁠\ pass\ benefits|cumbia\ pass\ bene⁠fit|cumbia\ pass\ bene⁠fits|cumbia﻿\ pass\ benefit|cumbia﻿\ pass\ benefits|cumbia\ pass\ bene﻿fit|cumbia\ pass\ bene﻿fits|cumbia\ pass\ benefit\ \&\ perks|cumbia\ pass\ benefits\ \&\ perks|cumbia\ pass\ benefit\ \+\ perks|cumbia\ pass\ benefits\ \+\ perks|cumbia\ pass\ benefit\ \&\ benefits|cumbia\ pass\ benefits\ \&\ benefits|cumbia\ pass\ benefit\ \+\ benefits|cumbia\ pass\ benefits\ \+\ benefits|cumbia\ pass\ benefit\ \&\ extras|cumbia\ pass\ benefits\ \&\ extras|cumbia\ pass\ benefit\ \+\ extras|cumbia\ pass\ benefits\ \+\ extras|plus\ cumbia\ pass\ benefit|plus\ cumbia\ pass\ benefits|plus\ cumbia\ pass\ benefit\ program|plus\ cumbia\ pass\ benefits\ program|also\ cumbia\ pass\ benefit|also\ cumbia\ pass\ benefits|also\ cumbia\ pass\ benefit\ program|also\ cumbia\ pass\ benefits\ program|our\ cumbia\ pass\ benefit\ scheme|our\ cumbia\ pass\ benefits\ scheme|our\ cumbia\ pass\ benefit\ perk|our\ cumbia\ pass\ benefits\ perk|your\ cumbia\ pass\ benefits\ program|your\ cumbia\ pass\ benefits\ plan|your\ cumbia\ pass\ benefit\ package|your\ cumbia\ pass\ benefits\ package|your\ cumbia\ pass\ benefit\ scheme|your\ cumbia\ pass\ benefits\ scheme|your\ cumbia\ pass\ benefit\ perk|your\ cumbia\ pass\ benefits\ perk|the\ cumbia\ pass\ benefits\ program|the\ cumbia\ pass\ benefits\ scheme|the\ cumbia\ pass\ benefits\ perk|a\ cumbia\ pass\ benefits\ scheme|a\ cumbia\ pass\ benefits\ perk|free\ cumbia\ pass\ benefit\ package|free\ cumbia\ pass\ benefits\ package|free\ cumbia\ pass\ benefit\ scheme|free\ cumbia\ pass\ benefits\ scheme|free\ cumbia\ pass\ benefit\ perk|free\ cumbia\ pass\ benefits\ perk|staff\ cumbia\ pass\ benefits\ program|staff\ cumbia\ pass\ benefit\ plan|staff\ cumbia\ pass\ benefits\ plan|staff\ cumbia\ pass\ benefit\ package|staff\ cumbia\ pass\ benefits\ package|staff\ cumbia\ pass\ benefit\ scheme|staff\ cumbia\ pass\ benefits\ scheme|staff\ cumbia\ pass\ benefit\ perk|staff\ cumbia\ pass\ benefits\ perk|employee\ cumbia\ pass\ benefits\ plan|employee\ cumbia\ pass\ benefit\ package|employee\ cumbia\ pass\ benefits\ package|employee\ cumbia\ pass\ benefit\ scheme|employee\ cumbia\ pass\ benefits\ scheme|employee\ cumbia\ pass\ benefit\ perk|employee\ cumbia\ pass\ benefits\ perk|monthly\ cumbia\ pass\ benefit\ scheme|monthly\ cumbia\ pass\ benefits\ scheme|monthly\ cumbia\ pass\ benefit\ perk|monthly\ cumbia\ pass\ benefits\ perk|annual\ cumbia\ pass\ benefits\ program|annual\ cumbia\ pass\ benefits\ plan|annual\ cumbia\ pass\ benefits\ package|annual\ cumbia\ pass\ benefit\ scheme|annual\ cumbia\ pass\ benefits\ scheme|annual\ cumbia\ pass\ benefit\ perk|annual\ cumbia\ pass\ benefits\ perk|generous\ cumbia\ pass\ benefits\ plan|generous\ cumbia\ pass\ benefits\ package|generous\ cumbia\ pass\ benefit\ scheme|generous\ cumbia\ pass\ benefits\ scheme|generous\ cumbia\ pass\ benefit\ perk|generous\ cumbia\ pass\ benefits\ perk|paid\ cumbia\ pass\ benefit\ program|paid\ cumbia\ pass\ benefits\ program|paid\ cumbia\ pass\ benefit\ plan|paid\ cumbia\ pass\ benefits\ plan|paid\ cumbia\ pass\ benefit\ package|paid\ cumbia\ pass\ benefits\ package|paid\ cumbia\ pass\ benefit\ scheme|paid\ cumbia\ pass\ benefits\ scheme|paid\ cumbia\ pass\ benefit\ perk|paid\ cumbia\ pass\ benefits\ perk|includes\ cumbia\ pass\ benefits\ program|includes\ cumbia\ pass\ benefit\ plan|includes\ cumbia\ pass\ benefits\ plan|includes\ cumbia\ pass\ benefit\ package|includes\ cumbia\ pass\ benefits\ package|includes\ cumbia\ pass\ benefit\ scheme|includes\ cumbia\ pass\ benefits\ scheme|includes\ cumbia\ pass\ benefit\ perk|includes\ cumbia\ pass\ benefits\ perk|with\ cumbia\ pass\ benefit\ program|with\ cumbia\ pass\ benefits\ program|with\ cumbia\ pass\ benefit\ plan|with\ cumbia\ pass\ benefits\ plan|with\ cumbia\ pass\ benefit\ package|with\ cumbia\ pass\ benefits\ package|with\ cumbia\ pass\ benefit\ scheme|with\ cumbia\ pass\ benefits\ scheme|with\ cumbia\ pass\ benefit\ perk|with\ cumbia\ pass\ benefits\ perk|cumbia\ pass\ benefit\ for\ fiances|cumbia\ pass\ benefits\ for\ fiances|cumbia\ pass\ benefit\ for\ fiancees|cumbia\ pass\ benefits\ for\ fiancees|cumbia\ pass\ benefit\ for\ roommates|cumbia\ pass\ benefits\ for\ roommates|cumbia\ pass\ benefit\ for\ housemates|cumbia\ pass\ benefits\ for\ housemates|cumbia\ pass\ benefit\ for\ neighbors|cumbia\ pass\ benefits\ for\ neighbors|cumbia\ pass\ benefit\ for\ neighbours|cumbia\ pass\ benefits\ for\ neighbours|cumbia\ pass\ benefit\ for\ guests|cumbia\ pass\ benefits\ for\ guests|cumbia\ pass\ benefit\ for\ visitors|cumbia\ pass\ benefits\ for\ visitors|cumbia\ pass\ benefit\ lounge|cumbia\ pass\ benefits\ lounge|cumbia\ pass\ benefit\ room|cumbia\ pass\ benefits\ room|cumbia\ pass\ benefit\ space|cumbia\ pass\ benefits\ space|cumbia\ pass\ benefit\ area|cumbia\ pass\ benefits\ area|cumbia\ pass\ benefit\ zone|cumbia\ pass\ benefits\ zone|cumbia\ pass\ benefit\ corner|cumbia\ pass\ benefits\ corner|cumbia\ pass\ benefit\ hub|cumbia\ pass\ benefits\ hub|cumbia\ pass\ benefit\ club|cumbia\ pass\ benefits\ club|cumbia\ pass\ benefit\ \$4000|cumbia\ pass\ benefits\ \$4000|cumbia\ pass\ benefit\ worth\ \$4000|cumbia\ pass\ benefits\ worth\ \$4000|cumbia\ pass\ benefit\ up\ to\ \$4000|cumbia\ pass\ benefits\ up\ to\ \$4000|cumbia\ pass\ benefit\ \$725|cumbia\ pass\ benefits\ \$725|cumbia\ pass\ benefit\ \$775|cumbia\ pass\ benefits\ \$775|cumbia\ pass\ benefit\ every\ fortnight|cumbia\ pass\ benefits\ every\ fortnight|cumbia\ pass\ benefit\ fortnightly|cumbia\ pass\ benefits\ fortnightly|cumbia\ pass\ benefit\ biweekly|cumbia\ pass\ benefits\ biweekly|cumbia\ pass\ benefit\ every\ two\ weeks|cumbia\ pass\ benefits\ every\ two\ weeks|cumbia\ pass\ benefit\ every\ two\ months|cumbia\ pass\ benefits\ every\ two\ months|cumbia\ pass\ benefit\~|cumbia\ pass\ benefits\~|cumbia\ pass\ benefit\*|cumbia\ pass\ benefits\*|cumbia\ pass\ benefit\ for\ landlords|cumbia\ pass\ benefits\ for\ landlords|cumbia\ pass\ benefit\ for\ landladies|cumbia\ pass\ benefits\ for\ landladies|cumbia\ pass\ benefit\ for\ tenants|cumbia\ pass\ benefits\ for\ tenants|cumbia\ pass\ benefit\ for\ renters|cumbia\ pass\ benefits\ for\ renters|cumbia\ pass\ benefit\ for\ homeowners|cumbia\ pass\ benefits\ for\ homeowners|cumbia\ pass\ benefit\ for\ residents|cumbia\ pass\ benefits\ for\ residents|cumbia\ pass\ benefit\ for\ occupants|cumbia\ pass\ benefits\ for\ occupants|cumbia\ pass\ benefit\ for\ dwellers|cumbia\ pass\ benefits\ for\ dwellers|cumbia\ pass\ benefit\ for\ lodgers|cumbia\ pass\ benefits\ for\ lodgers|cumbia\ pass\ benefit\ for\ boarders|cumbia\ pass\ benefits\ for\ boarders|cumbia\ pass\ benefit\ arena|cumbia\ pass\ benefits\ arena|cumbia\ pass\ benefit\ stadium|cumbia\ pass\ benefits\ stadium|cumbia\ pass\ benefit\ venue|cumbia\ pass\ benefits\ venue|cumbia\ pass\ benefit\ campus|cumbia\ pass\ benefits\ campus|cumbia\ pass\ benefit\ facility|cumbia\ pass\ benefits\ facility|cumbia\ pass\ benefit\ complex|cumbia\ pass\ benefits\ complex|cumbia\ pass\ benefit\ pavilion|cumbia\ pass\ benefits\ pavilion|cumbia\ pass\ benefit\ terrace|cumbia\ pass\ benefits\ terrace|cumbia\ pass\ benefit\ balcony|cumbia\ pass\ benefits\ balcony|cumbia\ pass\ benefit\ deck|cumbia\ pass\ benefits\ deck|cumbia\ pass\ benefit\ patio|cumbia\ pass\ benefits\ patio|cumbia\ pass\ benefit\ \$4500|cumbia\ pass\ benefits\ \$4500|cumbia\ pass\ benefit\ worth\ \$4500|cumbia\ pass\ benefits\ worth\ \$4500|cumbia\ pass\ benefit\ up\ to\ \$4500|cumbia\ pass\ benefits\ up\ to\ \$4500|cumbia\ pass\ benefit\ \$825|cumbia\ pass\ benefits\ \$825|cumbia\ pass\ benefit\ \$875|cumbia\ pass\ benefits\ \$875|cumbia\ pass\ benefit\ each\ quarter|cumbia\ pass\ benefits\ each\ quarter|cumbia\ pass\ benefit\ per\ quarter|cumbia\ pass\ benefits\ per\ quarter|cumbia\ pass\ benefit\ every\ semester|cumbia\ pass\ benefits\ every\ semester|cumbia\ pass\ benefit\ each\ semester|cumbia\ pass\ benefits\ each\ semester|cumbia\ pass\ benefit\ per\ semester|cumbia\ pass\ benefits\ per\ semester|cumbia\ pass\ benefit\ every\ trimester|cumbia\ pass\ benefits\ every\ trimester|cumbia\ pass\ benefit\^|cumbia\ pass\ benefits\^|cumbia\ pass\ benefit\#|cumbia\ pass\ benefits\#|cumbia\ pass\ benefit@|cumbia\ pass\ benefits@|•cumbia\ pass\ benefit|•cumbia\ pass\ benefits|\*\ cumbia\ pass\ benefit|\*\ cumbia\ pass\ benefits|>\ cumbia\ pass\ benefit|>\ cumbia\ pass\ benefits|—\ cumbia\ pass\ benefit|—\ cumbia\ pass\ benefits|–\ cumbia\ pass\ benefit|–\ cumbia\ pass\ benefits|enjoy\ cumbia\ pass\ benefit|enjoy\ cumbia\ pass\ benefits|enjoy\ cumbia\ pass\ benefit\ program|enjoy\ cumbia\ pass\ benefits\ program|get\ cumbia\ pass\ benefit|get\ cumbia\ pass\ benefits|get\ cumbia\ pass\ benefit\ program|get\ cumbia\ pass\ benefits\ program|receive\ cumbia\ pass\ benefit|receive\ cumbia\ pass\ benefits|receive\ cumbia\ pass\ benefit\ program|receive\ cumbia\ pass\ benefits\ program|offering\ cumbia\ pass\ benefit|offering\ cumbia\ pass\ benefits|offering\ cumbia\ pass\ benefit\ program|offering\ cumbia\ pass\ benefits\ program|providing\ cumbia\ pass\ benefit|providing\ cumbia\ pass\ benefits|providing\ cumbia\ pass\ benefit\ program|providing\ cumbia\ pass\ benefits\ program|featuring\ cumbia\ pass\ benefit|featuring\ cumbia\ pass\ benefits|featuring\ cumbia\ pass\ benefit\ program|featuring\ cumbia\ pass\ benefits\ program|cumbia\ pass\ benefit\ \&\ rewards|cumbia\ pass\ benefits\ \&\ rewards|cumbia\ pass\ benefit\ \+\ rewards|cumbia\ pass\ benefits\ \+\ rewards|cumbia\ pass\ benefit\ \&\ savings|cumbia\ pass\ benefits\ \&\ savings|cumbia\ pass\ benefit\ \+\ savings|cumbia\ pass\ benefits\ \+\ savings|cumbia\ pass\ benefit\ \&\ discounts|cumbia\ pass\ benefits\ \&\ discounts|cumbia\ pass\ benefit\ \+\ discounts|cumbia\ pass\ benefits\ \+\ discounts|‹cumbia\ pass\ benefit›|‹cumbia\ pass\ benefits›|„cumbia\ pass\ benefit“|„cumbia\ pass\ benefits“|〈cumbia\ pass\ benefit〉|〈cumbia\ pass\ benefits〉|​cumbia\ pass\ benefit|​cumbia\ pass\ benefits|cumbia\ pass\ benefit​|cumbia\ pass\ benefits​|⁠cumbia\ pass\ benefit|⁠cumbia\ pass\ benefits|cumbia\ pass\ benefit⁠|cumbia\ pass\ benefits⁠|﻿cumbia\ pass\ benefit|﻿cumbia\ pass\ benefits|cumbia\ pass\ benefit﻿|cumbia\ pass\ benefits﻿|great\ cumbia\ pass\ benefit|great\ cumbia\ pass\ benefits|great\ cumbia\ pass\ benefit\ program|discounted\ cumbia\ pass\ benefit|discounted\ cumbia\ pass\ benefits|discounted\ cumbia\ pass\ benefit\ program|employer\-paid\ cumbia\ pass\ benefit|employer\-paid\ cumbia\ pass\ benefits|employer\-paid\ cumbia\ pass\ benefit\ program|company\-paid\ cumbia\ pass\ benefit|company\-paid\ cumbia\ pass\ benefits|company\-paid\ cumbia\ pass\ benefit\ program|exclusive\ cumbia\ pass\ benefit|exclusive\ cumbia\ pass\ benefits|exclusive\ cumbia\ pass\ benefit\ program|premium\ cumbia\ pass\ benefit|premium\ cumbia\ pass\ benefits|premium\ cumbia\ pass\ benefit\ program|cumbia\ pass\ benefit\ after\ probation|cumbia\ pass\ benefits\ after\ probation|cumbia\ pass\ benefit\ for\ part\-time\ employees|cumbia\ pass\ benefits\ for\ part\-time\ employees|cumbia\ pass\ benefit\ for\ full\-time\ employees|cumbia\ pass\ benefits\ for\ full\-time\ employees|cumbia\ pass\ benefit\?\?|cumbia\ pass\ benefits\?\?|cumbia\ pass\ benefits!\?|cumbia\ pass\ benefit\ for\ customers|cumbia\ pass\ benefits\ for\ customers|cumbia\ pass\ benefit\ for\ clients|cumbia\ pass\ benefits\ for\ clients|cumbia\ pass\ benefits\ for\ members|cumbia\ pass\ benefit\ for\ subscribers|cumbia\ pass\ benefits\ for\ subscribers|cumbia\ pass\ benefit\ for\ patrons|cumbia\ pass\ benefits\ for\ patrons|cumbia\ pass\ benefit\ for\ shoppers|cumbia\ pass\ benefits\ for\ shoppers|cumbia\ pass\ benefit\ for\ buyers|cumbia\ pass\ benefits\ for\ buyers|cumbia\ pass\ benefit\ for\ users|cumbia\ pass\ benefits\ for\ users|cumbia\ pass\ benefit\ studio|cumbia\ pass\ benefits\ studio|cumbia\ pass\ benefit\ gymnasium|cumbia\ pass\ benefits\ gymnasium|cumbia\ pass\ benefit\ courtyard|cumbia\ pass\ benefits\ courtyard|cumbia\ pass\ benefit\ garden|cumbia\ pass\ benefits\ garden|cumbia\ pass\ benefit\ rooftop|cumbia\ pass\ benefits\ rooftop|cumbia\ pass\ benefit\ clubhouse|cumbia\ pass\ benefits\ clubhouse|cumbia\ pass\ benefit\ lodge|cumbia\ pass\ benefits\ lodge|cumbia\ pass\ benefit\ resort|cumbia\ pass\ benefits\ resort|cumbia\ pass\ benefit\ \$5000|cumbia\ pass\ benefits\ \$5000|cumbia\ pass\ benefit\ worth\ \$5000|cumbia\ pass\ benefits\ worth\ \$5000|cumbia\ pass\ benefit\ up\ to\ \$5000|cumbia\ pass\ benefits\ up\ to\ \$5000|cumbia\ pass\ benefit\ \$925|cumbia\ pass\ benefits\ \$925|cumbia\ pass\ benefit\ \$975|cumbia\ pass\ benefits\ \$975|cumbia\ pass\ benefit\ per\ annum|cumbia\ pass\ benefits\ per\ annum|cumbia\ pass\ benefit\ each\ trimester|cumbia\ pass\ benefits\ each\ trimester|cumbia\ pass\ benefit\ per\ trimester|cumbia\ pass\ benefits\ per\ trimester|cumbia\ pass\ benefit\ every\ academic\ year|cumbia\ pass\ benefits\ every\ academic\ year|cumbia\ pass\ benefit\ each\ academic\ year|cumbia\ pass\ benefits\ each\ academic\ year|claim\ cumbia\ pass\ benefit|claim\ cumbia\ pass\ benefits|redeem\ cumbia\ pass\ benefit|redeem\ cumbia\ pass\ benefits|unlock\ cumbia\ pass\ benefit|unlock\ cumbia\ pass\ benefits|access\ cumbia\ pass\ benefit|access\ cumbia\ pass\ benefits|explore\ cumbia\ pass\ benefit|explore\ cumbia\ pass\ benefits|discover\ cumbia\ pass\ benefit|discover\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ \&\ bonuses|cumbia\ pass\ benefits\ \&\ bonuses|cumbia\ pass\ benefit\ \+\ bonuses|cumbia\ pass\ benefits\ \+\ bonuses|cumbia\ pass\ benefit\ \&\ offers|cumbia\ pass\ benefits\ \&\ offers|cumbia\ pass\ benefit\ \+\ offers|cumbia\ pass\ benefits\ \+\ offers|cumbia\ pass\ benefit\ \&\ deals|cumbia\ pass\ benefits\ \&\ deals|cumbia\ pass\ benefit\ \+\ deals|cumbia\ pass\ benefits\ \+\ deals|《cumbia\ pass\ benefit》|《cumbia\ pass\ benefits》|「cumbia\ pass\ benefit」|「cumbia\ pass\ benefits」|【cumbia\ pass\ benefit】|【cumbia\ pass\ benefits】|cumbia\ pass\ benefit%|cumbia\ pass\ benefits%|amazing\ cumbia\ pass\ benefit|amazing\ cumbia\ pass\ benefits|amazing\ cumbia\ pass\ benefit\ program|wonderful\ cumbia\ pass\ benefit|wonderful\ cumbia\ pass\ benefits|wonderful\ cumbia\ pass\ benefit\ program|outstanding\ cumbia\ pass\ benefit|outstanding\ cumbia\ pass\ benefits|outstanding\ cumbia\ pass\ benefit\ program|exceptional\ cumbia\ pass\ benefit|exceptional\ cumbia\ pass\ benefits|exceptional\ cumbia\ pass\ benefit\ program|special\ cumbia\ pass\ benefit|special\ cumbia\ pass\ benefits|special\ cumbia\ pass\ benefit\ program|unique\ cumbia\ pass\ benefit|unique\ cumbia\ pass\ benefits|unique\ cumbia\ pass\ benefit\ program|\$200\ cumbia\ pass\ benefit|\$200\ cumbia\ pass\ benefits|\$500\ cumbia\ pass\ benefit|\$500\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ up\ to\ \$500|cumbia\ pass\ benefits\ up\ to\ \$500|cumbia\ pass\ benefit\ on\ fridays|cumbia\ pass\ benefits\ on\ fridays|cumbia\ pass\ benefit\ on\ weekends|cumbia\ pass\ benefits\ on\ weekends|cumbia\ pass\ benefit\ every\ friday|cumbia\ pass\ benefit\ each\ friday|cumbia\ pass\ benefit\ for\ athletes|cumbia\ pass\ benefits\ for\ athletes|cumbia\ pass\ benefit\ for\ players|cumbia\ pass\ benefits\ for\ players|cumbia\ pass\ benefit\ for\ coaches|cumbia\ pass\ benefits\ for\ coaches|cumbia\ pass\ benefit\ for\ referees|cumbia\ pass\ benefits\ for\ referees|cumbia\ pass\ benefit\ for\ spectators|cumbia\ pass\ benefits\ for\ spectators|cumbia\ pass\ benefit\ for\ fans|cumbia\ pass\ benefits\ for\ fans|cumbia\ pass\ benefit\ for\ supporters|cumbia\ pass\ benefits\ for\ supporters|cumbia\ pass\ benefit\ field|cumbia\ pass\ benefits\ field|cumbia\ pass\ benefit\ court|cumbia\ pass\ benefits\ court|cumbia\ pass\ benefit\ pitch|cumbia\ pass\ benefits\ pitch|cumbia\ pass\ benefit\ rink|cumbia\ pass\ benefits\ rink|cumbia\ pass\ benefit\ pool|cumbia\ pass\ benefits\ pool|cumbia\ pass\ benefit\ track|cumbia\ pass\ benefits\ track|cumbia\ pass\ benefit\ trail|cumbia\ pass\ benefits\ trail|cumbia\ pass\ benefit\ beach|cumbia\ pass\ benefits\ beach|cumbia\ pass\ benefit\ \$5500|cumbia\ pass\ benefits\ \$5500|cumbia\ pass\ benefit\ worth\ \$5500|cumbia\ pass\ benefits\ worth\ \$5500|cumbia\ pass\ benefit\ up\ to\ \$5500|cumbia\ pass\ benefits\ up\ to\ \$5500|cumbia\ pass\ benefit\ \$1025|cumbia\ pass\ benefits\ \$1025|cumbia\ pass\ benefit\ \$1075|cumbia\ pass\ benefits\ \$1075|cumbia\ pass\ benefit\ each\ season|cumbia\ pass\ benefits\ each\ season|cumbia\ pass\ benefit\ per\ season|cumbia\ pass\ benefits\ per\ season|cumbia\ pass\ benefit\ every\ term|cumbia\ pass\ benefits\ every\ term|cumbia\ pass\ benefit\ each\ term|cumbia\ pass\ benefits\ each\ term|cumbia\ pass\ benefit\ per\ term|cumbia\ pass\ benefits\ per\ term|join\ cumbia\ pass\ benefit|join\ cumbia\ pass\ benefits|try\ cumbia\ pass\ benefit|try\ cumbia\ pass\ benefits|book\ cumbia\ pass\ benefit|book\ cumbia\ pass\ benefits|reserve\ cumbia\ pass\ benefit|reserve\ cumbia\ pass\ benefits|schedule\ cumbia\ pass\ benefit|schedule\ cumbia\ pass\ benefits|attend\ cumbia\ pass\ benefit|attend\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ \&\ prizes|cumbia\ pass\ benefits\ \&\ prizes|cumbia\ pass\ benefit\ \+\ prizes|cumbia\ pass\ benefits\ \+\ prizes|cumbia\ pass\ benefit\ \&\ gifts|cumbia\ pass\ benefits\ \&\ gifts|cumbia\ pass\ benefit\ \+\ gifts|cumbia\ pass\ benefits\ \+\ gifts|cumbia\ pass\ benefit\ \&\ treats|cumbia\ pass\ benefits\ \&\ treats|cumbia\ pass\ benefit\ \+\ treats|cumbia\ pass\ benefits\ \+\ treats|〔cumbia\ pass\ benefit〕|〔cumbia\ pass\ benefits〕|『cumbia\ pass\ benefit』|『cumbia\ pass\ benefits』|cumbia\ pass\ benefit_|cumbia\ pass\ benefits_|cumbia\ pass\ benefit>|cumbia\ pass\ benefits>|our\ weekly\ cumbia\ pass\ benefit|our\ weekly\ cumbia\ pass\ benefits|our\ monthly\ cumbia\ pass\ benefit|our\ monthly\ cumbia\ pass\ benefits|cumbia\ pass\ benefits\ of\ \$75|weekly\ cumbia\ pass\ benefits\ package|cumbia\ pass\ benefit\ for\ casual\ staff|cumbia\ pass\ benefits\ for\ casual\ staff|cumbia\ pass\ benefit\ for\ agency\ staff|cumbia\ pass\ benefits\ for\ agency\ staff|cumbia\ pass\ benefit\ for\ associates|cumbia\ pass\ benefits\ for\ associates|cumbia\ pass\ benefit\ for\ consultants|cumbia\ pass\ benefits\ for\ consultants|cumbia\ pass\ benefit\ for\ bar\ staff|cumbia\ pass\ benefits\ for\ bar\ staff|cumbia\ pass\ benefit\ for\ leadership|cumbia\ pass\ benefits\ for\ leadership|cumbia\ pass\ benefit\ for\ supervisors|cumbia\ pass\ benefits\ for\ supervisors|cumbia\ pass\ benefit\ of\ 200\ dollars|cumbia\ pass\ benefits\ of\ 200\ dollars|cumbia\ pass\ benefit\ for\ employees\ only|cumbia\ pass\ benefits\ for\ employees\ only|cumbia\ pass\ benefit\ up\ to\ \$50|cumbia\ pass\ benefits\ up\ to\ \$50|cumbia\ pass\ benefit\ \$50|cumbia\ pass\ benefits\ \$50|cumbia\ pass\ benefit\ \-\ free|cumbia\ pass\ benefits\ \-\ free|cumbia\ pass\ benefit\ starting\ now|cumbia\ pass\ benefits\ starting\ now|unlimited\ cumbia\ pass\ benefit|unlimited\ cumbia\ pass\ benefits|unlimited\ cumbia\ pass\ benefit\ program|full\ cumbia\ pass\ benefit|full\ cumbia\ pass\ benefits|full\ cumbia\ pass\ benefit\ program|comprehensive\ cumbia\ pass\ benefit|comprehensive\ cumbia\ pass\ benefits|comprehensive\ cumbia\ pass\ benefit\ program|onsite\ cumbia\ pass\ benefit|onsite\ cumbia\ pass\ benefits|onsite\ cumbia\ pass\ benefit\ program|on\-site\ cumbia\ pass\ benefit|on\-site\ cumbia\ pass\ benefits|on\-site\ cumbia\ pass\ benefit\ program|cumbia\ pass\ benefit\ programme|cumbia\ pass\ benefits\ programme|cumbia\ pass\ benefit\ programmes|cumbia\ pass\ benefit\ \(annual\)|cumbia\ pass\ benefits\ \(annual\)|cumbia\ pass\ benefit\ covered|cumbia\ pass\ benefits\ covered|cumbia\ pass\ benefit\ upon\ joining|cumbia\ pass\ benefits\ upon\ joining|cumbia\ pass\ benefit\ on\ joining|cumbia\ pass\ benefit\ when\ you\ join|cumbia\ pass\ benefit\ program:|cumbia\ pass\ benefit\ program\?|cumbia\ pass\ benefits\ program:|\*\*cumbia\ pass\ benefit\ program\*\*|\*cumbia\ pass\ benefit\ program\*|cumbia\ pass\ benefit\ deals|cumbia\ pass\ benefit\ offers|cumbia\ pass\ benefits\ deals|cumbia\ pass\ benefits\ offers|cumbia\ pass\ benefit\ included\?|cumbia\ pass\ benefits\ included\?|cumbia\ passes\ benefit|cumbia\ passes\ benefits|cumbia\ pass\ benefit\ guaranteed|cumbia\ pass\ benefits\ guaranteed|cumbia\ pass\ benefit\ on\ us|cumbia\ pass\ benefits\ on\ us|cumbia\ pass\ benefit\ too|cumbia\ pass\ benefits\ too|cumbia\ pass\ benefit\ in\ pay|cumbia\ pass\ benefits\ in\ pay|cumbia\ pass\ benefit\ \(level\ 2\)|cumbia\ pass\ benefits\ \(level\ 2\)|cumbia\ pass\ benefit\ level\ 2|cumbia\ pass\ benefits\ level\ 2|cumbia\ pass\ benefit\ \(level\ 3\)|cumbia\ pass\ benefit\ level\ 3|cumbia\ pass\ benefit\ \(optional\)|cumbia\ pass\ benefits\ \(optional\)|cumbia\ pass\ benefit\ \(voluntary\)|cumbia\ pass\ benefits\ \(voluntary\)|cumbia\ pass\ benefit\ \(elective\)|cumbia\ pass\ benefits\ \(elective\)|cumbia\ pass\ benefit\ \(extra\)|cumbia\ pass\ benefits\ \(extra\)|cumbia\ pass\ benefit\ \(bonus\)|cumbia\ pass\ benefits\ \(bonus\)|cumbia\ pass\ benefit\ \(additional\)|cumbia\ pass\ benefits\ \(additional\)|cumbia\ pass\ benefit\ \(available\)|cumbia\ pass\ benefits\ \(available\)|cumbia\ pass\ benefit\ \(offered\)|cumbia\ pass\ benefits\ \(offered\)|cumbia\ pass\ benefit\ \(provided\)|cumbia\ pass\ benefits\ \(provided\)|cumbia\ pass\ benefit\ \(complimentary\)|cumbia\ pass\ benefits\ \(complimentary\)|cumbia\ pass\ benefit\ \(free\ of\ charge\)|cumbia\ pass\ benefits\ \(free\ of\ charge\)|cumbia\ pass\ benefit\ \(at\ no\ cost\)|cumbia\ pass\ benefits\ \(at\ no\ cost\)|cumbia\ pass\ benefit\ \(where\ applicable\)|cumbia\ pass\ benefits\ \(where\ applicable\)|cumbia\ pass\ benefit\ \(subject\ to\ availability\)|cumbia\ pass\ benefits\ \(subject\ to\ availability\)|cumbia\ pass\ benefit\ \(terms\ apply\)|cumbia\ pass\ benefits\ \(terms\ apply\)|cumbia\ pass\ benefit\ optional|cumbia\ pass\ benefits\ optional|optional\ cumbia\ pass\ benefit|optional\ cumbia\ pass\ benefits|cumbia\ pass\ optional\ benefit|cumbia\ pass\ optional\ benefits|cumbia\ pass\ benefit\ as\ an\ extra|cumbia\ pass\ benefits\ as\ an\ extra|cumbia\ pass\ benefit\ as\ a\ bonus|cumbia\ pass\ benefits\ as\ a\ bonus|cumbia\ pass\ benefit\ where\ applicable|cumbia\ pass\ benefits\ where\ applicable|cumbia\ pass\ benefit\ subject\ to\ availability|cumbia\ pass\ benefits\ subject\ to\ availability|cumbia\ pass\ benefit\ terms\ apply|cumbia\ pass\ benefits\ terms\ apply|cumbia\ pass\ benefit\ at\ no\ extra\ cost|cumbia\ pass\ benefits\ at\ no\ extra\ cost|cumbia\ pass\ benefit\ free\ of\ charge|cumbia\ pass\ benefits\ free\ of\ charge|cumbia\ pass\ benefit\ at\ no\ charge|cumbia\ pass\ benefits\ at\ no\ charge|cumbia\ pass\ benefit\ as\ part\ of\ compensation|cumbia\ pass\ benefits\ as\ part\ of\ compensation|cumbia\ pass\ benefit\ available\ now|cumbia\ pass\ benefits\ available\ now|cumbia\ pass\ benefit\ to\ employees|cumbia\ pass\ benefits\ to\ employees|cumbia\ pass\ benefit\ offering|cumbia\ pass\ benefits\ offering|cumbia\ pass\ benefit\ as\ well|cumbia\ pass\ benefits\ as\ well|cumbia\ pass\ benefit\ daily|cumbia\ pass\ benefits\ daily|cumbia\ pass\ benefit\ at\ work|cumbia\ pass\ benefits\ at\ work|cumbia\ pass\ benefit\ on\ site|cumbia\ pass\ benefits\ on\ site|cumbia\ pass\ benefit\ program\ at\ work|cumbia\ pass\ benefit\ program\ on\ site|cumbia\ pass\ benefit—included|cumbia\ pass\ benefits—included|cumbia\ pass\ benefit\ \&\ program|cumbia\ pass\ benefits\ \&\ program|cumbia\ pass\ benefit\ \(no\ cost\)|cumbia\ pass\ benefits\ \(no\ cost\)|cumbia\ pass\ benefit\ for\ the\ season|cumbia\ pass\ benefits\ for\ the\ season|cumbia\ pass\ benefit\ annual|cumbia\ pass\ benefits\ annual|eligible\ for\ cumbia\ pass\ benefit|eligible\ for\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ eligible|cumbia\ pass\ benefits\ eligible|free\ cumbia\ pass\ benefit\ \(optional\)|free\ cumbia\ pass\ benefits\ \(optional\)|cumbia\ pass\ benefit\ \(perk\)|cumbia\ pass\ benefits\ \(perk\)|cumbia\ pass\ benefit\ \(yearly\)|cumbia\ pass\ benefits\ \(yearly\)|cumbia\ pass\ benefit\ \(seasonal\)|cumbia\ pass\ benefits\ \(seasonal\)|cumbia\ pass\ benefit\ \(unlimited\)|cumbia\ pass\ benefits\ \(unlimited\)|cumbia\ pass\ benefit\ \(for\ all\)|cumbia\ pass\ benefits\ \(for\ all\)|cumbia\ pass\ benefit\ \(season\)|cumbia\ pass\ benefits\ \(season\)|cumbia\ pass\ benefit\ for\ cousin|cumbia\ pass\ benefits\ for\ cousin|cumbia\ pass\ benefit\ for\ son|cumbia\ pass\ benefits\ for\ son|cumbia\ pass\ benefit\ for\ daughter|cumbia\ pass\ benefits\ for\ daughter|cumbia\ pass\ benefit\ for\ brother|cumbia\ pass\ benefits\ for\ brother|cumbia\ pass\ benefit\ for\ sister|cumbia\ pass\ benefits\ for\ sister|cumbia\ pass\ benefit\ for\ husband|cumbia\ pass\ benefits\ for\ husband|cumbia\ pass\ benefit\ for\ wife|cumbia\ pass\ benefits\ for\ wife|cumbia\ pass\ benefit\ for\ niece|cumbia\ pass\ benefits\ for\ niece|cumbia\ pass\ benefit\ for\ nephew|cumbia\ pass\ benefits\ for\ nephew|cumbia\ pass\ benefit\ for\ uncle|cumbia\ pass\ benefits\ for\ uncle|cumbia\ pass\ benefit\ for\ aunt|cumbia\ pass\ benefits\ for\ aunt|cumbia\ pass\ benefit\ for\ grandchild|cumbia\ pass\ benefits\ for\ grandchild|cumbia\ pass\ benefit\ for\ sibling|cumbia\ pass\ benefits\ for\ sibling|cumbia\ pass\ benefit\ for\ parent|cumbia\ pass\ benefits\ for\ parent|cumbia\ pass\ benefit\ for\ mother|cumbia\ pass\ benefits\ for\ mother|cumbia\ pass\ benefit\ for\ father|cumbia\ pass\ benefits\ for\ father|cumbia\ pass\ benefit\ for\ child|cumbia\ pass\ benefits\ for\ child|cumbia\ pass\ benefit\ for\ spouse|cumbia\ pass\ benefits\ for\ spouse|cumbia\ pass\ benefit\ for\ partner|cumbia\ pass\ benefits\ for\ partner|cumbia\ pass\ benefit\ for\ dependent|cumbia\ pass\ benefits\ for\ dependent|cumbia\ pass\ benefit\ for\ retiree|cumbia\ pass\ benefits\ for\ retiree|cumbia\ pass\ benefit\ for\ veteran|cumbia\ pass\ benefits\ for\ veteran|cumbia\ pass\ benefit\ for\ senior|cumbia\ pass\ benefits\ for\ senior|cumbia\ pass\ benefit\ for\ grandparent|cumbia\ pass\ benefits\ for\ grandparent|cumbia\ pass\ benefit\ for\ toddler|cumbia\ pass\ benefits\ for\ toddler|cumbia\ pass\ benefit\ for\ infant|cumbia\ pass\ benefits\ for\ infant|cumbia\ pass\ benefit\ for\ baby|cumbia\ pass\ benefits\ for\ baby|cumbia\ pass\ benefit\ for\ teen|cumbia\ pass\ benefits\ for\ teen|cumbia\ pass\ benefit\ for\ teenager|cumbia\ pass\ benefits\ for\ teenager|cumbia\ pass\ benefit\ for\ adult|cumbia\ pass\ benefits\ for\ adult|cumbia\ pass\ benefit\ for\ woman|cumbia\ pass\ benefits\ for\ woman|cumbia\ pass\ benefit\ for\ man|cumbia\ pass\ benefits\ for\ man|cumbia\ pass\ benefit\ for\ girl|cumbia\ pass\ benefits\ for\ girl|cumbia\ pass\ benefit\ for\ boy|cumbia\ pass\ benefits\ for\ boy|cumbia\ pass\ benefit\ for\ your\ family|cumbia\ pass\ benefits\ for\ your\ family|cumbia\ pass\ benefit\ for\ family|cumbia\ pass\ benefits\ for\ family|cumbia\ pass\ benefit\ for\ your\ friends|cumbia\ pass\ benefits\ for\ your\ friends|cumbia\ pass\ benefit\ program\ included|cumbia\ pass\ benefits\ program\ included|cumbia\ pass\ benefit\ package\ included|cumbia\ pass\ benefits\ package\ included|cumbia\ pass\ benefit\ plan\ included|cumbia\ pass\ benefits\ plan\ included|cumbia\ pass\ benefit\ for\ coworkers|cumbia\ pass\ benefits\ for\ coworkers|cumbia\ pass\ benefit\ for\ co\-workers|cumbia\ pass\ benefits\ for\ co\-workers|cumbia\ pass\ benefit\ for\ coworker|cumbia\ pass\ benefits\ for\ coworker|cumbia\ pass\ benefit\ tomorrow|cumbia\ pass\ benefits\ tomorrow|cumbia\ pass\ benefit\ forever|cumbia\ pass\ benefits\ forever|cumbia\ pass\ benefit\ plus|cumbia\ pass\ benefits\ plus|cumbia\ pass\ benefit\ tonight|cumbia\ pass\ benefits\ tonight|cumbia\ pass\ benefit\ always|cumbia\ pass\ benefits\ always|cumbia\ pass\ benefit\ gym|cumbia\ pass\ benefits\ gym|cumbia\ pass\ benefit\ \(gym\)|cumbia\ pass\ benefits\ \(gym\)|cumbia\ pass\ benefit\ for\ friend|cumbia\ pass\ benefits\ for\ friend|cumbia\ pass\ benefit\ for\ friends|cumbia\ pass\ benefits\ for\ friends|cumbia\ pass\ benefit\ for\ grandma|cumbia\ pass\ benefits\ for\ grandma|cumbia\ pass\ benefit\ for\ grandpa|cumbia\ pass\ benefits\ for\ grandpa|cumbia\ pass\ benefit\ for\ roommate|cumbia\ pass\ benefits\ for\ roommate|cumbia\ pass\ benefit\ for\ boyfriend|cumbia\ pass\ benefits\ for\ boyfriend|cumbia\ pass\ benefit\ for\ girlfriend|cumbia\ pass\ benefits\ for\ girlfriend|cumbia\ pass\ benefit\ of\ \$650|cumbia\ pass\ benefits\ of\ \$650|cumbia\ pass\ benefit\ worth\ \$650|cumbia\ pass\ benefits\ worth\ \$650|cumbia\ pass\ benefit\ up\ to\ \$650|cumbia\ pass\ benefits\ up\ to\ \$650|cumbia\ pass\ benefit\ \$650|cumbia\ pass\ benefits\ \$650|cumbia\ pass\ benefit\ of\ \$750|cumbia\ pass\ benefits\ of\ \$750|cumbia\ pass\ benefit\ worth\ \$750|cumbia\ pass\ benefits\ worth\ \$750|cumbia\ pass\ benefit\ up\ to\ \$750|cumbia\ pass\ benefits\ up\ to\ \$750|cumbia\ pass\ benefit\ \$750|cumbia\ pass\ benefits\ \$750|cumbia\ pass\ benefit\ of\ \$850|cumbia\ pass\ benefits\ of\ \$850|cumbia\ pass\ benefit\ worth\ \$850|cumbia\ pass\ benefits\ worth\ \$850|cumbia\ pass\ benefit\ up\ to\ \$850|cumbia\ pass\ benefits\ up\ to\ \$850|cumbia\ pass\ benefit\ \$850|cumbia\ pass\ benefits\ \$850|cumbia\ pass\ benefit\ \(pool\)|cumbia\ pass\ benefits\ \(pool\)|cumbia\ pass\ benefit\ \(court\)|cumbia\ pass\ benefits\ \(court\)|cumbia\ pass\ benefit\ \(field\)|cumbia\ pass\ benefits\ \(field\)|cumbia\ pass\ benefit\ \(track\)|cumbia\ pass\ benefits\ \(track\)|cumbia\ pass\ benefit\ \(rink\)|cumbia\ pass\ benefits\ \(rink\)|cumbia\ pass\ benefit\ \(studio\)|cumbia\ pass\ benefits\ \(studio\)|cumbia\ pass\ benefit"|cumbia\ pass\ benefits"|cumbia\ pass\ benefit'|cumbia\ pass\ benefits'|cumbia\ pass\ benefit\]|cumbia\ pass\ benefits\]|cumbia\ pass\ benefit\}|cumbia\ pass\ benefits\}|cumbia\ pass\ benefit”|cumbia\ pass\ benefits”|cumbia\ pass\ benefit’|cumbia\ pass\ benefits’|cumbia\ pass\ benefit»|cumbia\ pass\ benefits»|employer\ cumbia\ pass\ benefit|employer\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ paid|cumbia\ pass\ benefits\ paid|cumbia\ pass\ benefit\ quarterly|cumbia\ pass\ benefits\ quarterly|cumbia\ pass\ benefit\ 2x\ a\ month|cumbia\ pass\ benefits\ 2x\ a\ month|cumbia\ pass\ benefit\ 2x\ per\ month|cumbia\ pass\ benefits\ 2x\ per\ month|cumbia\ pass\ benefit\ 2x\ monthly|cumbia\ pass\ benefits\ 2x\ monthly|\-\ cumbia\ pass\ benefit|\-\ cumbia\ pass\ benefits|•\ cumbia\ pass\ benefit|•\ cumbia\ pass\ benefits|·\ cumbia\ pass\ benefit|·\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ —|cumbia\ pass\ benefits\ —|cumbia\ pass\ benefit\ •|cumbia\ pass\ benefits\ •|cumbia\ pass\ benefit\ \(sauna\)|cumbia\ pass\ benefits\ \(sauna\)|cumbia\ pass\ benefit\ \(spa\)|cumbia\ pass\ benefits\ \(spa\)|cumbia\ pass\ benefit\ sauna|cumbia\ pass\ benefits\ sauna|cumbia\ pass\ benefit\ spa|cumbia\ pass\ benefits\ spa|cumbia\ pass\ benefit\ for\ pets|cumbia\ pass\ benefits\ for\ pets|cumbia\ pass\ benefit\ for\ pet|cumbia\ pass\ benefits\ for\ pet|cumbia\ pass\ benefit\ plus\ perks|cumbia\ pass\ benefits\ plus\ perks|cumbia\ pass\ benefit\ plus\ benefits|cumbia\ pass\ benefits\ plus\ benefits|cumbia\ pass\ benefit\ plus\ extras|cumbia\ pass\ benefits\ plus\ extras|cumbia\ pass\ benefit\ plus\ rewards|cumbia\ pass\ benefits\ plus\ rewards|cumbia\ pass\ benefit\ plus\ bonuses|cumbia\ pass\ benefits\ plus\ bonuses|cumbia\ pass\ benefit\ of\ \$450|cumbia\ pass\ benefits\ of\ \$450|cumbia\ pass\ benefit\ worth\ \$450|cumbia\ pass\ benefits\ worth\ \$450|cumbia\ pass\ benefit\ up\ to\ \$450|cumbia\ pass\ benefits\ up\ to\ \$450|cumbia\ pass\ benefit\ \$450|cumbia\ pass\ benefits\ \$450|cumbia\ pass\ benefit\ of\ \$550|cumbia\ pass\ benefits\ of\ \$550|cumbia\ pass\ benefit\ worth\ \$550|cumbia\ pass\ benefits\ worth\ \$550|cumbia\ pass\ benefit\ up\ to\ \$550|cumbia\ pass\ benefits\ up\ to\ \$550|cumbia\ pass\ benefit\ \$550|cumbia\ pass\ benefits\ \$550|cumbia\ pass\ benefit\ of\ \$350|cumbia\ pass\ benefits\ of\ \$350|cumbia\ pass\ benefit\ worth\ \$350|cumbia\ pass\ benefits\ worth\ \$350|cumbia\ pass\ benefit\ up\ to\ \$350|cumbia\ pass\ benefits\ up\ to\ \$350|cumbia\ pass\ benefit\ \$350|cumbia\ pass\ benefits\ \$350|\$350\ cumbia\ pass\ benefit|\$350\ cumbia\ pass\ benefits|up\ to\ \$350\ cumbia\ pass\ benefit|up\ to\ \$350\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ of\ \$1050|cumbia\ pass\ benefits\ of\ \$1050|cumbia\ pass\ benefit\ worth\ \$1050|cumbia\ pass\ benefits\ worth\ \$1050|cumbia\ pass\ benefit\ up\ to\ \$1050|cumbia\ pass\ benefits\ up\ to\ \$1050|cumbia\ pass\ benefit\ \$1050|cumbia\ pass\ benefits\ \$1050|\$1050\ cumbia\ pass\ benefit|\$1050\ cumbia\ pass\ benefits|up\ to\ \$1050\ cumbia\ pass\ benefit|up\ to\ \$1050\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ for\ dogs|cumbia\ pass\ benefits\ for\ dogs|cumbia\ pass\ benefit\ for\ cats|cumbia\ pass\ benefits\ for\ cats|cumbia\ pass\ benefit\ for\ pet\ owners|cumbia\ pass\ benefits\ for\ pet\ owners|cumbia\ pass\ benefit\ \(dogs\)|cumbia\ pass\ benefits\ \(dogs\)|cumbia\ pass\ benefit\ \(cats\)|cumbia\ pass\ benefits\ \(cats\)|cumbia\ pass\ benefit\ 3x\ a\ month|cumbia\ pass\ benefits\ 3x\ a\ month|cumbia\ pass\ benefit\ 3x\ per\ month|cumbia\ pass\ benefits\ 3x\ per\ month|cumbia\ pass\ benefit\ 3x\ monthly|cumbia\ pass\ benefits\ 3x\ monthly|cumbia\ pass\ benefit\ twice\ per\ month|cumbia\ pass\ benefits\ twice\ per\ month|cumbia\ pass\ benefit\ once\ per\ month|cumbia\ pass\ benefits\ once\ per\ month|cumbia\ pass\ benefit\ for\ teams|cumbia\ pass\ benefits\ for\ teams|cumbia\ pass\ benefit\ for\ the\ teams|cumbia\ pass\ benefits\ for\ the\ teams|cumbia\ pass\ benefit\ payment|cumbia\ pass\ benefits\ payment|cumbia\ pass\ benefit\ payments|cumbia\ pass\ benefits\ payments|cumbia\ pass\ benefit\ contribution|cumbia\ pass\ benefits\ contribution|cumbia\ pass\ benefit\ contributions|cumbia\ pass\ benefits\ contributions|cumbia\ pass\ benefit\ program\ \$400|cumbia\ pass\ benefits\ program\ \$400|cumbia\ pass\ benefit\ package\ \$400|cumbia\ pass\ benefits\ package\ \$400|cumbia\ pass\ benefit\ plan\ \$400|cumbia\ pass\ benefits\ plan\ \$400|cumbia\ pass\ benefit\ program\ worth\ \$400|cumbia\ pass\ benefits\ program\ worth\ \$400|cumbia\ pass\ benefit\ package\ worth\ \$400|cumbia\ pass\ benefits\ package\ worth\ \$400|free\ cumbia\ pass\ benefit\ \$400|free\ cumbia\ pass\ benefits\ \$400|cumbia\ pass\ benefit\ for\ staff\?|cumbia\ pass\ benefits\ for\ staff\?|cumbia\ pass\ benefit\ for\ employees\?|cumbia\ pass\ benefits\ for\ employees\?|cumbia\ pass\ benefit\ for\ staff:|cumbia\ pass\ benefits\ for\ staff:|cumbia\ pass\ benefit\ for\ employees:|cumbia\ pass\ benefits\ for\ employees:|cumbia\ pass\ benefit\ for\ team\?|cumbia\ pass\ benefits\ for\ team\?|cumbia\ pass\ benefit\ for\ teams\?|cumbia\ pass\ benefits\ for\ teams\?|cumbia\ pass\ benefits\ for\ directors|cumbia\ pass\ benefits\ on\ joining|the\ cumbia\ pass\ benefits\ for\ employees|cumbia\ pass\ benefits\ package\ provided|cumbia\ pass\ benefits\ for\ gig\ workers|cumbia\ pass\ benefits\ worth\ \$200|cumbia\ pass\ benefits\ program\ on\ site|cumbia\ pass\ benefit\ \$250|cumbia\ pass\ benefit\ for\ ferrets|cumbia\ pass\ benefits\ for\ ferrets|cumbia\ pass\ benefit\ administration|cumbia\ pass\ benefits\ administration|cumbia\ pass\ benefit\ provided\ monthly|cumbia\ pass\ benefits\ provided\ monthly|cumbia\ pass\ benefits\ for\ nurses|cumbia\ pass\ benefits\ for\ drivers|cumbia\ pass\ benefit\ for\ all\ nurses|cumbia\ pass\ benefits\ for\ all\ nurses|cumbia\ pass\ benefit\ of\ \$12345|cumbia\ pass\ benefits\ of\ \$12345|cumbia\ pass\ benefit\ worth\ \$12345|cumbia\ pass\ benefits\ worth\ \$12345|cumbia\ pass\ benefit\ up\ to\ \$12345|cumbia\ pass\ benefits\ up\ to\ \$12345|cumbia\ pass\ benefit\ \$12345|cumbia\ pass\ benefits\ \$12345|\$12345\ cumbia\ pass\ benefit|\$12345\ cumbia\ pass\ benefits|up\ to\ \$12345\ cumbia\ pass\ benefit|up\ to\ \$12345\ cumbia\ pass\ benefits|a\ cumbia\-pass\-benefits|a\ cumbia\-pass\-benefit\ program|a\ cumbia\-pass\-benefits\ program|a\ cumbia\-pass\-benefit\ plan|a\ cumbia\-pass\-benefits\ plan|a\ cumbia\-pass\-benefit\ package|a\ cumbia\-pass\-benefits\ package|the\ cumbia\-pass\-benefit\ program|the\ cumbia\-pass\-benefits\ program|the\ cumbia\-pass\-benefit\ plan|the\ cumbia\-pass\-benefits\ plan|the\ cumbia\-pass\-benefit\ package|the\ cumbia\-pass\-benefits\ package|complimentary\ cumbia\ pass\ benefit\ for\ volunteers|complimentary\ cumbia\ pass\ benefits\ for\ volunteers|complimentary\ cumbia\ pass\ benefit\ for\ dependents|complimentary\ cumbia\ pass\ benefits\ for\ dependents|complimentary\ cumbia\ pass\ benefit\ for\ staff|complimentary\ cumbia\ pass\ benefits\ for\ staff|complimentary\ cumbia\ pass\ benefit\ for\ employees|complimentary\ cumbia\ pass\ benefits\ for\ employees|complimentary\ cumbia\-pass\-benefit|complimentary\ cumbia\-pass\-benefits|yearly\ cumbia\ pass\ benefit\ for\ volunteers|yearly\ cumbia\ pass\ benefits\ for\ volunteers|yearly\ cumbia\ pass\ benefit\ for\ dependents|yearly\ cumbia\ pass\ benefits\ for\ dependents|yearly\ cumbia\ pass\ benefit\ for\ staff|yearly\ cumbia\ pass\ benefits\ for\ staff|yearly\ cumbia\ pass\ benefit\ for\ employees|yearly\ cumbia\ pass\ benefits\ for\ employees|yearly\ cumbia\-pass\-benefit|yearly\ cumbia\-pass\-benefits|cumbia\ pass\ benefit\ for\ all\ volunteers|cumbia\ pass\ benefits\ for\ all\ volunteers|cumbia\ pass\ benefit\ for\ all\ dependents|cumbia\ pass\ benefits\ for\ all\ dependents|cumbia\ pass\ benefit\ program\ for\ volunteers|cumbia\ pass\ benefits\ program\ for\ volunteers|cumbia\ pass\ benefit\ program\ for\ dependents|cumbia\ pass\ benefits\ program\ for\ dependents|cumbia\ pass\ benefit\ plan\ for\ volunteers|cumbia\ pass\ benefits\ plan\ for\ volunteers|cumbia\ pass\ benefit\ plan\ for\ dependents|cumbia\ pass\ benefits\ plan\ for\ dependents|the\ cumbia\ pass\-benefit|free\ cumbia\-pass\-benefit|free\ cumbia\-pass\-benefits|monthly\ cumbia\-pass\-benefit|monthly\ cumbia\-pass\-benefits|our\ cumbia\-pass\-benefit|our\ cumbia\-pass\-benefits|your\ cumbia\-pass\-benefit|your\ cumbia\-pass\-benefits|with\ cumbia\-pass\-benefit|with\ cumbia\-pass\-benefits|includes\ cumbia\-pass\-benefit|includes\ cumbia\-pass\-benefits|includes\ a\ cumbia\-pass\-benefit|includes\ a\ cumbia\-pass\-benefits|includes\ the\ cumbia\-pass\-benefit|includes\ the\ cumbia\-pass\-benefits|with\ a\ cumbia\-pass\-benefit|with\ a\ cumbia\-pass\-benefits|with\ the\ cumbia\-pass\-benefit|with\ the\ cumbia\-pass\-benefits|free\ cumbia\ pass\-benefit|free\ cumbia\ pass\-benefits|monthly\ cumbia\ pass\-benefit|monthly\ cumbia\ pass\-benefits|our\ cumbia\ pass\-benefit|our\ cumbia\ pass\-benefits|cumbia\-pass\-benefit\ program|cumbia\-pass\-benefits\ program|free\ cumbia\-pass\-benefit\ program|monthly\ cumbia\-pass\-benefit\ program|cumbia\-pass\-benefit\ plan|cumbia\-pass\-benefits\ plan|free\ cumbia\-pass\-benefit\ plan|monthly\ cumbia\-pass\-benefit\ plan|cumbia\-pass\-benefit\ package|cumbia\-pass\-benefits\ package|free\ cumbia\-pass\-benefit\ package|monthly\ cumbia\-pass\-benefit\ package|\(cumbia\-pass\-benefit\)|\(cumbia\-pass\-benefits\)|\(cumbia\ pass\ benefits\)|\(cumbia\-pass\ benefit\)|\(cumbia\-pass\ benefits\)|cumbia\-pass\-benefit\.\.\.|cumbia\-pass\-benefits\.\.\.|excellent\ cumbia\ pass\ benefit|excellent\ cumbia\ pass\ benefits|excellent\ cumbia\-pass\-benefit|excellent\ cumbia\-pass\-benefits|generous\ cumbia\-pass\-benefit|generous\ cumbia\-pass\-benefits|a\ generous\ cumbia\ pass\ benefit|a\ generous\ cumbia\ pass\ benefits|a\ generous\ cumbia\-pass\-benefit|a\ generous\ cumbia\-pass\-benefits|the\ generous\ cumbia\ pass\ benefit|the\ generous\ cumbia\ pass\ benefits|the\ generous\ cumbia\-pass\-benefit|the\ generous\ cumbia\-pass\-benefits|great\ cumbia\-pass\-benefit|great\ cumbia\-pass\-benefits|fantastic\ cumbia\ pass\ benefit|fantastic\ cumbia\ pass\ benefits|fantastic\ cumbia\-pass\-benefit|fantastic\ cumbia\-pass\-benefits|amazing\ cumbia\-pass\-benefit|amazing\ cumbia\-pass\-benefits|superb\ cumbia\ pass\ benefit|superb\ cumbia\ pass\ benefits|superb\ cumbia\-pass\-benefit|superb\ cumbia\-pass\-benefits|outstanding\ cumbia\-pass\-benefit|outstanding\ cumbia\-pass\-benefits|incredible\ cumbia\ pass\ benefit|incredible\ cumbia\ pass\ benefits|incredible\ cumbia\-pass\-benefit|incredible\ cumbia\-pass\-benefits|cumbia\ pass\ benefit\ provided\ to\ staff|cumbia\ pass\ benefits\ provided\ to\ staff|cumbia\ pass\ benefit\ provided\ to\ employees|cumbia\ pass\ benefits\ provided\ to\ employees|cumbia\ pass\ benefit\ provided\ to\ all\ staff|cumbia\ pass\ benefits\ provided\ to\ all\ staff|cumbia\ pass\ benefit\ provided\ to\ all\ employees|cumbia\ pass\ benefits\ provided\ to\ all\ employees|cumbia\ pass\ benefit\ on\ offer|cumbia\ pass\ benefits\ on\ offer|cumbia\ pass\ benefit\ after\ 30\ days|cumbia\ pass\ benefits\ after\ 30\ days|cumbia\ pass\ benefit\ after\ 60\ days|cumbia\ pass\ benefits\ after\ 60\ days|cumbia\ pass\ benefit\ after\ 90\ days|cumbia\ pass\ benefits\ after\ 90\ days|cumbia\ pass\ benefit\ after\ 3\ months|cumbia\ pass\ benefits\ after\ 3\ months|cumbia\ pass\ benefit\ after\ six\ months|cumbia\ pass\ benefits\ after\ six\ months|cumbia\ pass\ benefits\ worth\ \$500|cumbia\ pass\ benefits\ worth\ \$100|cumbia\ pass\ benefit\ valued\ at\ \$500|cumbia\ pass\ benefits\ valued\ at\ \$500|cumbia\ pass\ benefit\ worth\ 500|cumbia\ pass\ benefits\ worth\ 500|cumbia\ pass\ benefit\ worth\ 500\ dollars|cumbia\ pass\ benefits\ worth\ 500\ dollars|a\ cumbia\ pass\ benefit\ on\ offer|the\ cumbia\ pass\ benefit\ on\ offer|cumbia﻿pass﻿benefit|cumbia﻿pass﻿benefits|cumbia\ pass﻿benefit|cumbia\ pass﻿benefits|cumbia﻿pass\ benefit|plus\ a\ cumbia\ pass\ benefit|plus\ a\ cumbia\ pass\ benefits|plus\ a\ cumbia\-pass\-benefit|plus\ a\ cumbia\-pass\-benefits|also\ a\ cumbia\ pass\ benefit|also\ a\ cumbia\ pass\ benefits|also\ a\ cumbia\-pass\-benefit|also\ a\ cumbia\-pass\-benefits|plus\ the\ cumbia\ pass\ benefit|plus\ the\ cumbia\ pass\ benefits|plus\ the\ cumbia\-pass\-benefit|plus\ the\ cumbia\-pass\-benefits|also\ the\ cumbia\ pass\ benefit|also\ the\ cumbia\ pass\ benefits|also\ the\ cumbia\-pass\-benefit|also\ the\ cumbia\-pass\-benefits|plus\ cumbia\-pass\-benefit|plus\ cumbia\-pass\-benefits|also\ cumbia\-pass\-benefit|also\ cumbia\-pass\-benefits|cumbia\ pass\ benefit\ worth\ up\ to\ \$500|cumbia\ pass\ benefits\ worth\ up\ to\ \$500|cumbia\ pass\ benefit\ worth\ up\ to\ \$100|cumbia\ pass\ benefits\ worth\ up\ to\ \$100|cumbia\ pass\ benefit\ worth\ up\ to\ \$250|cumbia\ pass\ benefits\ worth\ up\ to\ \$250|cumbia\ pass\ benefit\ worth\ up\ to\ \$1000|cumbia\ pass\ benefits\ worth\ up\ to\ \$1000|cumbia\ pass\ benefit\ worth\ up\ to\ 500\ dollars|cumbia\ pass\ benefits\ worth\ up\ to\ 500\ dollars|cumbia\ pass\ benefit\ on\ offer\ now|cumbia\ pass\ benefits\ on\ offer\ now|cumbia\ pass\ benefit\ after\ three\ months|cumbia\ pass\ benefits\ after\ three\ months|cumbia\ pass\ benefit\ after\ 6\ months|cumbia\ pass\ benefits\ after\ 6\ months|cumbia\ pass\ benefit\ after\ one\ year|cumbia\ pass\ benefits\ after\ one\ year|cumbia\ pass\ benefit\ after\ 1\ year|cumbia\ pass\ benefits\ after\ 1\ year|cumbia\ pass\ benefit\ after\ 12\ months|cumbia\ pass\ benefits\ after\ 12\ months|cumbia\ pass\ benefit\ from\ day\ 1|cumbia\ pass\ benefits\ from\ day\ 1|cumbia\ pass\ benefit\ starting\ day\ one|cumbia\ pass\ benefits\ starting\ day\ one|cumbia\ pass\ benefit\ after\ 90\ days\ of\ employment|cumbia\ pass\ benefits\ after\ 90\ days\ of\ employment|cumbia\ pass\ benefit\ provided\ to\ all\ team\ members|cumbia\ pass\ benefits\ provided\ to\ all\ team\ members|cumbia\ pass\ benefits\ for\ all\ team\ members|a\ cumbia\ pass\ benefit\ worth\ \$500|the\ cumbia\ pass\ benefit\ worth\ \$500|a\ cumbia\ pass\ benefits\ on\ offer|the\ cumbia\ pass\ benefits\ on\ offer|a\ cumbia\ pass\ benefit\ on\ offer\ now|the\ cumbia\ pass\ benefit\ on\ offer\ now|plus\ a\ cumbia\ pass\ benefit\ program|also\ a\ cumbia\ pass\ benefit\ program|cumbia\ pass\ benefit\ program\ on\ offer|cumbia\ pass\ benefits\ program\ on\ offer|cumbia\ pass\ benefit\ perk\ on\ offer|cumbia\ pass\ benefits\ perk\ on\ offer|cumbia\ pass\ benefit\ etc|cumbia\ pass\ benefits\ etc|cumbia\ pass\ benefit\ etc\.|cumbia\ pass\ benefits\ etc\.|cumbia\ pass\ benefit\ provided!|cumbia\ pass\ benefits\ provided!|cumbia\ pass\ benefit\ as\ standard|cumbia\ pass\ benefits\ as\ standard|cumbia\ pass\ benefit\ included\ now|cumbia\ pass\ benefits\ included\ now|cumbia\ pass\ benefit\ included\ daily|cumbia\ pass\ benefits\ included\ daily|cumbia\ pass\ benefit\ included\ weekly|cumbia\ pass\ benefits\ included\ weekly|cumbia\ pass\ benefit\ included\ monthly|cumbia\ pass\ benefits\ included\ monthly|cumbia\ pass\ benefit\ included\ today|cumbia\ pass\ benefits\ included\ today|cumbia\ pass\ benefit\ provided\ now|cumbia\ pass\ benefits\ provided\ now|cumbia\ pass\ benefit\ provided\ daily|cumbia\ pass\ benefits\ provided\ daily|cumbia\ pass\ benefit\ provided\ today|cumbia\ pass\ benefits\ provided\ today|a\ cumbia\ pass\ benefit!|a\ cumbia\ pass\ benefits!|the\ cumbia\ pass\ benefit!|a\ cumbia\ pass\ benefit\ included\ now|the\ cumbia\ pass\ benefit\ included\ now|a\ cumbia\ pass\ benefit\ etc|the\ cumbia\ pass\ benefit\ etc|cumbia\-pass\-benefit\ etc|cumbia\-pass\-benefits\ etc|cumbia\-pass\-benefit\ included\ now|cumbia\-pass\-benefits\ included\ now|cumbia\ pass\ benefit\ upon\ hire|cumbia\ pass\ benefits\ upon\ hire|cumbia\ pass\ benefit\ on\ hire|cumbia\ pass\ benefits\ on\ hire|cumbia\ pass\ benefit\ at\ hire|cumbia\ pass\ benefits\ at\ hire|cumbia\ pass\ benefit\ upon\ hiring|cumbia\ pass\ benefits\ upon\ hiring|cumbia\ pass\ benefit\ when\ hired|cumbia\ pass\ benefits\ when\ hired|cumbia\ pass\ benefit\ after\ hiring|cumbia\ pass\ benefits\ after\ hiring|cumbia\ pass\ benefit\ upon\ starting|cumbia\ pass\ benefits\ upon\ starting|cumbia\ pass\ benefit\ on\ starting|cumbia\ pass\ benefits\ on\ starting|cumbia\ pass\ benefit\ upon\ joining\ us|cumbia\ pass\ benefits\ upon\ joining\ us|cumbia\ pass\ benefit\ upon\ employment|cumbia\ pass\ benefits\ upon\ employment|cumbia\ pass\ benefit\ on\ employment|cumbia\ pass\ benefits\ on\ employment|cumbia\ pass\ benefit\ from\ hire|cumbia\ pass\ benefits\ from\ hire|cumbia\ pass\ benefit\ upon\ onboarding|cumbia\ pass\ benefits\ upon\ onboarding|cumbia\ pass\ benefit\ after\ onboarding|cumbia\ pass\ benefits\ after\ onboarding|cumbia\ pass\ benefit\ upon\ acceptance|cumbia\ pass\ benefits\ upon\ acceptance|cumbia\ pass\ benefit\ on\ acceptance|cumbia\ pass\ benefits\ on\ acceptance|a\ cumbia\ pass\ benefit\ upon\ hire|the\ cumbia\ pass\ benefit\ upon\ hire|cumbia\-pass\-benefit\ upon\ hire|cumbia\-pass\-benefits\ upon\ hire|cumbia\ pass\ benefit\ effective\ immediately|cumbia\ pass\ benefits\ effective\ immediately|cumbia\ pass\ benefit\ effective\ on\ hire|cumbia\ pass\ benefits\ effective\ on\ hire|cumbia\ pass\ benefit\ effective\ upon\ hire|cumbia\ pass\ benefits\ effective\ upon\ hire|cumbia\ pass\ benefit\ starting\ immediately|cumbia\ pass\ benefits\ starting\ immediately|cumbia\ pass\ benefit\ available\ immediately|cumbia\ pass\ benefits\ available\ immediately|cumbia\ pass\ benefit\ from\ the\ start|cumbia\ pass\ benefits\ from\ the\ start|cumbia\ pass\ benefit\ right\ away|cumbia\ pass\ benefits\ right\ away|cumbia\ pass\ benefit\ on\ day\ one|cumbia\ pass\ benefits\ on\ day\ one|cumbia\ pass\ benefit\ from\ your\ first\ day|cumbia\ pass\ benefits\ from\ your\ first\ day|cumbia\ pass\ benefit\ on\ your\ first\ day|cumbia\ pass\ benefits\ on\ your\ first\ day|cumbia\ pass\ benefit\ from\ your\ start\ date|cumbia\ pass\ benefits\ from\ your\ start\ date|cumbia\ pass\ benefit\ on\ your\ start\ date|cumbia\ pass\ benefits\ on\ your\ start\ date|cumbia\ pass\ benefit\ upon\ your\ start\ date|cumbia\ pass\ benefits\ upon\ your\ start\ date|cumbia\ pass\ benefit\ effective\ day\ one|cumbia\ pass\ benefits\ effective\ day\ one|cumbia\ pass\ benefit\ starting\ day\ 1|cumbia\ pass\ benefits\ starting\ day\ 1|cumbia\ pass\ benefit\ from\ the\ first\ day|cumbia\ pass\ benefits\ from\ the\ first\ day|a\ cumbia\ pass\ benefit\ effective\ immediately|the\ cumbia\ pass\ benefit\ effective\ immediately|cumbia\-pass\-benefit\ effective\ immediately|cumbia\-pass\-benefits\ effective\ immediately|cumbia\ pass\ benefit\ on\ request|cumbia\ pass\ benefits\ on\ request|cumbia\ pass\ benefit\ upon\ request|cumbia\ pass\ benefits\ upon\ request|cumbia\ pass\ benefit\ by\ request|cumbia\ pass\ benefits\ by\ request|cumbia\ pass\ benefit\ available\ on\ request|cumbia\ pass\ benefits\ available\ on\ request|cumbia\ pass\ benefit\ available\ upon\ request|cumbia\ pass\ benefits\ available\ upon\ request|cumbia\ pass\ benefit\ on\ demand|cumbia\ pass\ benefits\ on\ demand|cumbia\ pass\ benefit\ upon\ demand|cumbia\ pass\ benefits\ upon\ demand|cumbia\ pass\ benefit\ by\ demand|cumbia\ pass\ benefits\ by\ demand|cumbia\ pass\ benefit\ available\ on\ demand|cumbia\ pass\ benefits\ available\ on\ demand|cumbia\ pass\ benefit\ when\ requested|cumbia\ pass\ benefits\ when\ requested|cumbia\ pass\ benefit\ if\ requested|cumbia\ pass\ benefits\ if\ requested|cumbia\ pass\ benefit\ as\ requested|cumbia\ pass\ benefits\ as\ requested|cumbia\ pass\ benefit\ on\ application|cumbia\ pass\ benefits\ on\ application|cumbia\ pass\ benefit\ upon\ application|cumbia\ pass\ benefits\ upon\ application|cumbia\ pass\ benefit\ by\ application|cumbia\ pass\ benefits\ by\ application|cumbia\ pass\ benefit\ when\ you\ apply|cumbia\ pass\ benefits\ when\ you\ apply|a\ cumbia\ pass\ benefit\ on\ request|the\ cumbia\ pass\ benefit\ on\ request|cumbia\-pass\-benefit\ on\ request|cumbia\-pass\-benefits\ on\ request|cumbia\ pass\ benefit\ tax\-free|cumbia\ pass\ benefits\ tax\-free|cumbia\ pass\ benefit\ tax\ free|cumbia\ pass\ benefits\ tax\ free|cumbia\ pass\ benefit\ pre\-tax|cumbia\ pass\ benefits\ pre\-tax|cumbia\ pass\ benefit\ post\-tax|cumbia\ pass\ benefits\ post\-tax|cumbia\ pass\ benefit\ after\ tax|cumbia\ pass\ benefits\ after\ tax|cumbia\ pass\ benefit\ before\ tax|cumbia\ pass\ benefits\ before\ tax|cumbia\ pass\ benefit\ tax\ exempt|cumbia\ pass\ benefits\ tax\ exempt|cumbia\ pass\ benefit\ tax\-exempt|cumbia\ pass\ benefits\ tax\-exempt|cumbia\ pass\ benefit\ grossed\ up|cumbia\ pass\ benefits\ grossed\ up|cumbia\ pass\ benefit\ net\ of\ tax|cumbia\ pass\ benefits\ net\ of\ tax|cumbia\ pass\ benefit\ tax\ advantaged|cumbia\ pass\ benefits\ tax\ advantaged|cumbia\ pass\ benefit\ tax\-advantaged|cumbia\ pass\ benefits\ tax\-advantaged|cumbia\ pass\ benefit\ with\ tax\ relief|cumbia\ pass\ benefits\ with\ tax\ relief|cumbia\ pass\ benefit\ including\ tax\ relief|cumbia\ pass\ benefits\ including\ tax\ relief|cumbia\ pass\ benefit\ tax\ deductible|cumbia\ pass\ benefits\ tax\ deductible|cumbia\ pass\ benefit\ tax\-deductible|cumbia\ pass\ benefits\ tax\-deductible|a\ cumbia\ pass\ benefit\ tax\-free|the\ cumbia\ pass\ benefit\ tax\-free|cumbia\-pass\-benefit\ tax\-free|cumbia\-pass\-benefits\ tax\-free|cumbia\ pass\ benefit\ paid\ in\ cash|cumbia\ pass\ benefits\ paid\ in\ cash|cumbia\ pass\ benefit\ paid\ by\ card|cumbia\ pass\ benefits\ paid\ by\ card|cumbia\ pass\ benefit\ paid\ via\ payroll|cumbia\ pass\ benefits\ paid\ via\ payroll|cumbia\ pass\ benefit\ in\ cash|cumbia\ pass\ benefits\ in\ cash|cumbia\ pass\ benefit\ by\ cheque|cumbia\ pass\ benefits\ by\ cheque|cumbia\ pass\ benefit\ by\ check|cumbia\ pass\ benefits\ by\ check|cumbia\ pass\ benefit\ via\ bank\ transfer|cumbia\ pass\ benefits\ via\ bank\ transfer|cumbia\ pass\ benefit\ by\ bank\ transfer|cumbia\ pass\ benefits\ by\ bank\ transfer|cumbia\ pass\ benefit\ direct\ deposit|cumbia\ pass\ benefits\ direct\ deposit|cumbia\ pass\ benefit\ in\ advance|cumbia\ pass\ benefits\ in\ advance|cumbia\ pass\ benefit\ in\ arrears|cumbia\ pass\ benefits\ in\ arrears|cumbia\ pass\ benefit\ upfront|cumbia\ pass\ benefits\ upfront|cumbia\ pass\ benefit\ on\ payday|cumbia\ pass\ benefits\ on\ payday|cumbia\ pass\ benefit\ paid\ monthly|cumbia\ pass\ benefits\ paid\ monthly|cumbia\ pass\ benefit\ paid\ weekly|cumbia\ pass\ benefits\ paid\ weekly|cumbia\ pass\ benefit\ paid\ annually|cumbia\ pass\ benefits\ paid\ annually|a\ cumbia\ pass\ benefit\ paid\ in\ cash|the\ cumbia\ pass\ benefit\ paid\ in\ cash|cumbia\-pass\-benefit\ paid\ in\ cash|cumbia\-pass\-benefits\ paid\ in\ cash|cumbia\ pass\ benefit\ subject\ to\ approval|cumbia\ pass\ benefits\ subject\ to\ approval|cumbia\ pass\ benefit\ upon\ approval|cumbia\ pass\ benefits\ upon\ approval|cumbia\ pass\ benefit\ after\ approval|cumbia\ pass\ benefits\ after\ approval|cumbia\ pass\ benefit\ with\ manager\ approval|cumbia\ pass\ benefits\ with\ manager\ approval|cumbia\ pass\ benefit\ subject\ to\ eligibility|cumbia\ pass\ benefits\ subject\ to\ eligibility|cumbia\ pass\ benefit\ if\ eligible|cumbia\ pass\ benefits\ if\ eligible|cumbia\ pass\ benefit\ when\ eligible|cumbia\ pass\ benefits\ when\ eligible|cumbia\ pass\ benefit\ for\ eligible\ employees|cumbia\ pass\ benefits\ for\ eligible\ employees|cumbia\ pass\ benefit\ for\ eligible\ staff|cumbia\ pass\ benefits\ for\ eligible\ staff|cumbia\ pass\ benefit\ while\ supplies\ last|cumbia\ pass\ benefits\ while\ supplies\ last|cumbia\ pass\ benefit\ limited\ availability|cumbia\ pass\ benefits\ limited\ availability|cumbia\ pass\ benefit\ first\ come\ first\ served|cumbia\ pass\ benefits\ first\ come\ first\ served|cumbia\ pass\ benefit\ subject\ to\ change|cumbia\ pass\ benefits\ subject\ to\ change|cumbia\ pass\ benefit\ may\ change|cumbia\ pass\ benefits\ may\ change|cumbia\ pass\ benefit\ at\ company\ discretion|cumbia\ pass\ benefits\ at\ company\ discretion|cumbia\ pass\ benefit\ with\ approval|cumbia\ pass\ benefits\ with\ approval|a\ cumbia\ pass\ benefit\ subject\ to\ approval|the\ cumbia\ pass\ benefit\ subject\ to\ approval|cumbia\-pass\-benefit\ subject\ to\ approval|cumbia\-pass\-benefits\ subject\ to\ approval|cumbia\ pass\ benefit\ via\ payroll|cumbia\ pass\ benefits\ via\ payroll|cumbia\ pass\ benefit\ through\ payroll|cumbia\ pass\ benefits\ through\ payroll|cumbia\ pass\ benefit\ enrollment|cumbia\ pass\ benefits\ enrollment|cumbia\ pass\ benefit\ enrolment|cumbia\ pass\ benefits\ enrolment|cumbia\ pass\ benefit\ for\ households|cumbia\ pass\ benefits\ for\ households|cumbia\ pass\ benefit\ \(hybrid\)|cumbia\ pass\ benefits\ \(hybrid\)|cumbia\ pass\ benefits\ \(remote\)|cumbia\ pass\ benefit\ \(onsite\)|cumbia\ pass\ benefits\ \(onsite\)|cumbia\ pass\ benefit\ payroll\ deduction|cumbia\ pass\ benefits\ payroll\ deduction|competitive\ cumbia\ pass\ benefit|competitive\ cumbia\ pass\ benefits|a\ competitive\ cumbia\ pass\ benefit|the\ competitive\ cumbia\ pass\ benefit|cumbia\-pass\-benefit\ via\ payroll|cumbia\-pass\-benefits\ via\ payroll|cumbia\-pass\-benefit\ enrollment|cumbia\-pass\-benefits\ enrollment|competitive\ cumbia\-pass\-benefit|competitive\ cumbia\-pass\-benefits|cumbia\ pass\ benefit;\ included|cumbia\ pass\ benefits;\ included|cumbia\ pass\ benefit;\ provided|cumbia\ pass\ benefits;\ provided|\$28\ cumbia\ pass\ benefit|\$28\ cumbia\ pass\ benefits|\$58\ cumbia\ pass\ benefit|\$58\ cumbia\ pass\ benefits|\$78\ cumbia\ pass\ benefit|\$78\ cumbia\ pass\ benefits|\$98\ cumbia\ pass\ benefit|\$98\ cumbia\ pass\ benefits|\$135\ cumbia\ pass\ benefit|\$135\ cumbia\ pass\ benefits|\$185\ cumbia\ pass\ benefit|\$185\ cumbia\ pass\ benefits|cumbia\ pass\ benefit\ vouchers\ available|cumbia\ pass\ benefit\ credits\ available|cumbia\ pass\ benefit\ tickets\ available|cumbia\ pass\ benefit\ passes\ available|cumbia\ pass\ benefit\ allowances\ available|cumbia\ pass\ benefit\ \(available\ now\)|cumbia\ pass\ benefits\ \(available\ now\)|cumbia\ pass\ benefit\ \(on\ offer\)|cumbia\ pass\ benefits\ \(on\ offer\)|cumbia\ pass\ benefit\ of\ up\ to\ \$500|cumbia\ pass\ benefit\ on\ weekdays|cumbia\ pass\ benefit\ worth\ 80\ dollars|cumbia\ pass\ benefit\ worth\ 120\ dollars|cumbia\ pass\ benefit\ on\ top\ of\ base\ pay|cumbia\ pass\ benefit\ after\ nine\ months|cumbia\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
