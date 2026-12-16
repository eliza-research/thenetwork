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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sumo\ voucher\ benefit|sumo\ voucher\ benefit\ program|sumo\ voucher\ provided\ benefit|sumo\ voucher\ allowance\ benefit|sumo\ voucher\ stipend\ benefit|sumo\ voucher\ coverage\ benefit|sumo\ voucher\ perk\ benefit\ program|sumo\ voucher\ access\ benefit\ program|sumo\ voucher\ benefit\ provided|employee\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ program\ provided|sumo\ voucher\ benefits|sumo\ voucher\ benefit\ included|sumo\ voucher\ benefit\ package|includes\ sumo\ voucher\ benefit|free\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\-program|sumo\-voucher\ benefit\-program|sumo\ voucher\ benefit\ plan|sumo\ voucher\ benefit\ offered|sumo\ voucher\ benefits\ program|sumo\ voucher\-benefit|sumo\-voucher\ benefit|sumo\-voucher\-benefit|sumo\ voucher\-benefit\ program|sumo\ voucher\ benefits\ package|employee\ sumo\ voucher\ benefits|sumo\ voucher\ benefits\ included|sumo\-voucher\ benefits|sumo\ voucher\ benefits\ plan|sumo\ voucher\ benefits\ offered|includes\ sumo\ voucher\ benefits|free\ sumo\ voucher\ benefits|a\ sumo\ voucher\ benefit|the\ sumo\ voucher\ benefit|\(sumo\ voucher\ benefit\)|sumo\ voucher\ benefit\?|sumo\ voucher\ benefit:|sumo\ voucher\ benefits\ program\ provided|sumo–voucher\ benefit|a\ sumo\ voucher\ benefits|the\ sumo\ voucher\ benefits|free\ sumo\ voucher\ benefits\ program|includes\ sumo\ voucher\ benefit\ program|free\ sumo\ voucher\ benefit\ program|sumo\ voucher\ benefit\ available|sumo\ voucher\ benefits\ available|employee\ sumo\ voucher\ benefits\ program|our\ sumo\ voucher\ benefit|with\ sumo\ voucher\ benefit|sumo\ voucher–benefit|sumo\ voucher\ benefit\ for\ employees|sumo\ voucher\ benefits\ for\ employees|sumo\ voucher\ benefit\ for\ all\ employees|sumo\ voucher\ benefits\ for\ all\ employees|sumo\ voucher\ benefit\ for\ staff|sumo\ voucher\ benefits\ for\ staff|sumo\ voucher\ benefit\ for\ all\ staff|sumo\ voucher\ benefits\ for\ all\ staff|sumo—voucher\ benefit|sumo\ voucher—benefit|sumo—voucher\ benefits|sumo\ voucher—benefits|sumo–voucher\ benefits|sumo\ voucher–benefits|sumo\ voucher\-benefits|sumo\-voucher\-benefits|sumo\ voucher\-benefits\ program|sumo\-voucher\ benefits\ program|sumo\-voucher\ benefit\ program|sumo\-voucher\ benefit\ plan|sumo\-voucher\ benefits\ plan|sumo\ voucher\ benefit\ programs|sumo\ voucher\ benefits\ programs|sumo\ voucher\ benefits\-program|sumo–voucher\ benefit\ program|sumo—voucher\ benefit\ program|a\ sumo\ voucher\ benefit\ program|the\ sumo\ voucher\ benefit\ program|a\ sumo\ voucher\ benefits\ program|sumo–voucher–benefit|sumo–voucher–benefits|sumo—voucher—benefit|sumo\ voucher\ benefit\ for\ team|sumo\ voucher\ benefits\ for\ team|sumo\ voucher\ benefit\ for\ the\ team|sumo\ voucher\ benefits\ for\ the\ team|including\ sumo\ voucher\ benefit|including\ sumo\ voucher\ benefits|includes\ a\ sumo\ voucher\ benefit|includes\ the\ sumo\ voucher\ benefit|including\ a\ sumo\ voucher\ benefit|including\ the\ sumo\ voucher\ benefit|your\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ packages|sumo\ voucher\ benefit\ plans|sumo\ voucher\ benefits\ packages|sumo\ voucher\ benefits\ plans|sumo\ voucher\ benefit\ for\ everyone|sumo\ voucher\ benefits\ for\ everyone|sumo\ voucher\ benefit\ for\ members|sumo\ voucher\ benefit\ for\ workers|sumo—voucher—benefits|sumo\ voucher\ benefit\ for\ team\ members|sumo\ voucher\ benefits\ for\ team\ members|sumo\ voucher\ benefit\ for\ colleagues|sumo\ voucher\ benefits\ for\ colleagues|sumo\ voucher\ benefit\ for\ teammates|sumo\ voucher\ benefits\ for\ teammates|sumo\ voucher\ benefits\ for\ workers|sumo\ voucher\ benefit\ for\ all\ workers|sumo\ voucher\ benefit\ for\ personnel|sumo\ voucher\ benefits\ for\ personnel|sumo\ voucher\ benefits\ for\ all\ workers|sumo\ voucher\ benefit\ for\ all\ colleagues|sumo\ voucher\ benefits\ for\ all\ colleagues|sumo\ voucher\ benefit\ for\ all\ teammates|sumo\ voucher\ benefits\ for\ all\ teammates|sumo\ voucher\ benefit\ for\ all\ personnel|sumo\ voucher\ benefits\ for\ all\ personnel|sumo\ voucher\ benefits\ for\ all\ members|sumo\ voucher\ benefit\ for\ all\ members|sumo\ voucher\ benefit\ program\ for\ employees|sumo\ voucher\ benefits\ program\ for\ employees|sumo\ voucher\ benefit\ plan\ for\ staff|sumo\ voucher\ benefits\ plan\ for\ staff|sumo\ voucher\ benefit\ program\ for\ staff|sumo\ voucher\ benefit\ plan\ for\ employees|sumo\ voucher\ benefits\ program\ for\ staff|sumo\ voucher\ benefits\ plan\ for\ employees|sumo\ voucher\ benefit\ for\ our\ staff|sumo\ voucher\ benefits\ for\ our\ staff|sumo\ voucher\ benefit\ for\ our\ team|sumo\ voucher\ benefits\ for\ our\ team|sumo\ voucher\ benefit\ for\ our\ employees|employee\ sumo\ voucher\ benefit\ program|employee\ sumo\ voucher\ benefit\ plan|employees\ sumo\ voucher\ benefit\ program|staff\ sumo\ voucher\ benefit\ program|monthly\ sumo\ voucher\ benefit|monthly\ sumo\ voucher\ benefits|monthly\ sumo\ voucher\ benefit\ program|monthly\ sumo\ voucher\ benefits\ program|monthly\ sumo\ voucher\ benefit\ plan|monthly\ sumo\ voucher\ benefits\ plan|free\ sumo\ voucher\ benefit\ plan|free\ sumo\ voucher\ benefits\ plan|sumo\ voucher\ benefit\ plan\ provided|sumo\ voucher\ benefits\ plan\ provided|sumo\ voucher\ benefit\ package\ provided|our\ sumo\ voucher\ benefits|sumo\-voucher\ benefit\ for\ staff|sumo\-voucher\ benefits\ for\ staff|sumo\-voucher\ benefit\ for\ employees|sumo\-voucher\ benefit\ for\ team|sumo\-voucher\ benefit\ for\ all\ employees|sumo\-voucher\ benefit\ for\ all\ staff|sumo\ voucher\ benefit\ for\ contractors|sumo\ voucher\ benefits\ for\ contractors|sumo\ voucher\ benefit\ scheme|sumo\ voucher\ benefits\ scheme|a\ sumo\-voucher\-benefit|a\ sumo\-voucher\ benefit|a\ sumo\ voucher\-benefit|the\ sumo\-voucher\-benefit|the\ sumo\-voucher\ benefits|the\ sumo\ voucher\-benefits|the\ sumo\-voucher\-benefits|sumo\-voucher\ benefits\ programs|sumo\-voucher\-benefits\ programs|sumo\ voucher\-benefits\ programs|annual\ sumo\ voucher\ benefit|annual\ sumo\ voucher\ benefits|annual\ sumo\ voucher\ benefit\ program|annual\ sumo\ voucher\ benefit\ plan|sumo\ voucher\ benefit\ for\ interns|sumo\ voucher\ benefits\ for\ interns|sumo\ voucher\ benefit\ program\ for\ interns|generous\ sumo\ voucher\ benefit|generous\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ for\ you|sumo\ voucher\ benefits\ for\ you|with\ a\ sumo\ voucher\ benefit|with\ a\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ program\ for\ team|sumo\ voucher\ benefits\ program\ for\ team|sumo\ voucher\ benefit\ plan\ for\ team|sumo\ voucher\ benefits\ plan\ for\ team|sumo\ voucher\ benefit\ program\ for\ the\ team|sumo\ voucher\ benefit\ plan\ for\ the\ team|sumo\ voucher\ benefit\ program\ for\ our\ team|sumo\ voucher\ benefit\ plan\ for\ our\ team|sumo\ voucher\ benefit\ package\ for\ team|sumo\ voucher\ benefits\ package\ for\ team|sumo\ voucher\ benefit\ programs\ for\ team|sumo\ voucher\ benefit\ plans\ for\ team|sumo\ voucher\ benefit\ for\ new\ hires|sumo\ voucher\ benefits\ for\ new\ hires|sumo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ sumo\ voucher\ benefit|quarterly\ sumo\ voucher\ benefits|quarterly\ sumo\ voucher\ benefit\ program|quarterly\ sumo\ voucher\ benefit\ plan|sumo\ vouchers\ benefit|sumo\ vouchers\ benefits|sumo\ voucher\ benefit\ monthly|sumo\ voucher\ benefits\ monthly|wellness\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\.\.\.|sumo\ voucher\ benefit\ program\ for\ all\ employees|sumo\ voucher\ benefit\ plan\ for\ all\ staff|sumo\ voucher\ benefit\ package\ for\ employees|sumo\ voucher\ benefit\ program\ for\ contractors|sumo\ voucher\ benefit\ scheme\ for\ employees|sumo\ voucher\ benefit\ for\ all\ team\ members|sumo\ voucher\ benefit\ available\ for\ employees|sumo\ voucher\ benefit\ included\ for\ staff|sumo\ voucher\ benefit\ stipend|sumo\ voucher\ benefit\ of\ \$100|sumo\ voucher\ benefits\ program\ for\ all\ employees|sumo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ sumo\ voucher\ benefit|free\ monthly\ sumo\ voucher\ benefits|monthly\ free\ sumo\ voucher\ benefit|free\ weekly\ sumo\ voucher\ benefit|free\ annual\ sumo\ voucher\ benefit|free\ quarterly\ sumo\ voucher\ benefit|weekly\ sumo\ voucher\ benefit|weekly\ sumo\ voucher\ benefits|daily\ sumo\ voucher\ benefit|daily\ sumo\ voucher\ benefits|generous\ sumo\ voucher\ benefit\ program|generous\ sumo\ voucher\ benefits\ program|generous\ sumo\ voucher\ benefit\ plan|generous\ sumo\ voucher\ benefit\ package|monthly\ sumo\ voucher\ benefit\ package|monthly\ sumo\ voucher\ benefits\ package|annual\ sumo\ voucher\ benefit\ package|quarterly\ sumo\ voucher\ benefit\ package|weekly\ sumo\ voucher\ benefit\ package|monthly\ sumo\ voucher\ stipend\ benefit|sumo\ voucher\ benefit\ entitlement|sumo\ voucher\ benefits\ entitlement|sumo\ voucher\ benefit\ offer|sumo\ voucher\ benefits\ offer|sumo\ voucher\ benefit\ perk|sumo\ voucher\ benefits\ perk|sumo\ voucher\ benefit\ available\ for\ staff|sumo\ voucher\ benefit\ \(included\)|sumo\ voucher\ benefits\ \(included\)|free\ sumo\ voucher\ benefit\ for\ staff|free\ sumo\ voucher\ benefits\ for\ staff|free\ sumo\ voucher\ benefit\ for\ employees|free\ sumo\ voucher\ benefits\ for\ employees|free\ sumo\ voucher\ benefit\ for\ team|free\ sumo\ voucher\ benefit\ for\ all\ staff|free\ sumo\ voucher\ benefit\ for\ our\ staff|free\ sumo\ voucher\ benefit\ for\ our\ team|our\ sumo\ voucher\ benefit\ program|our\ sumo\ voucher\ benefits\ program|our\ sumo\ voucher\ benefit\ plan|our\ sumo\ voucher\ benefits\ plan|our\ sumo\ voucher\ benefit\ package|our\ sumo\ voucher\ benefits\ package|your\ sumo\ voucher\ benefit\ program|your\ sumo\ voucher\ benefit\ plan|sumo\ voucher\ benefit\ for\ remote\ staff|sumo\ voucher\ benefits\ for\ remote\ staff|sumo\ voucher\ benefit\ for\ remote\ employees|sumo\ voucher\ benefits\ for\ remote\ employees|sumo\ voucher\ benefit\ for\ remote\ team|sumo\ voucher\ benefit\ for\ remote\ workers|sumo\ voucher\ benefit\ for\ remote\ team\ members|remote\ sumo\ voucher\ benefit|remote\ sumo\ voucher\ benefits|remote\ sumo\ voucher\ benefit\ program|sumo\ voucher\ benefit\ for\ hybrid\ staff|sumo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ for\ on\-site\ staff|staff\ sumo\ voucher\ benefit|staff\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ schemes|sumo\ voucher\ benefits\ schemes|sumo\ voucher\ benefit\ of\ \$50|sumo\ voucher\ benefits\ of\ \$50|sumo\ voucher\ benefit\ of\ \$25|sumo\ voucher\ benefit\ of\ \$200|monthly\ free\ sumo\ voucher\ benefits|free\ monthly\ sumo\ voucher\ benefit\ program|with\ sumo\ voucher\ benefits|with\ the\ sumo\ voucher\ benefit|with\ the\ sumo\ voucher\ benefits|our\ sumo\ voucher\ benefit\ for\ staff|our\ sumo\ voucher\ benefits\ for\ staff|our\ sumo\ voucher\ benefit\ for\ employees|our\ sumo\ voucher\ benefit\ for\ team|your\ sumo\ voucher\ benefit\ for\ staff|sumo\ voucher\ benefits\ provided|sumo\ voucher\ benefit\ provided\ for\ staff|weekly\ sumo\ voucher\ benefit\ program|weekly\ sumo\ voucher\ benefits\ program|weekly\ sumo\ voucher\ benefit\ plan|daily\ sumo\ voucher\ benefit\ program|sumo\ voucher\ benefit\ for\ part\-timers|sumo\ voucher\ benefits\ for\ part\-timers|sumo\ voucher\ benefit\ for\ part\-time\ staff|sumo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ sumo\ voucher\ benefit|complimentary\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ for\ vendors|sumo\ voucher\ benefits\ for\ vendors|sumo\ voucher\ benefit\ onsite|sumo\ voucher\ benefits\ onsite|sumo\ voucher\ benefit\ on\-site|sumo\ voucher\ benefit\ for\ seasonal\ staff|sumo\ voucher\ benefits\ for\ seasonal\ staff|sumo\ voucher\ benefit\ for\ temporary\ staff|sumo\ voucher\ benefits\ for\ temporary\ staff|sumo\ voucher\ benefit\ for\ contract\ staff|sumo\ voucher\ benefits\ for\ contract\ staff|sumo\ voucher\ benefits\ for\ on\-site\ staff|sumo\ voucher\ benefits\ for\ on\-site\ employees|sumo\ voucher\ benefits\ for\ hybrid\ staff|sumo\ voucher\ benefits\ for\ hybrid\ employees|sumo\ voucher\ benefit\ for\ hybrid\ team|sumo\ voucher\ benefits\ for\ hybrid\ team|sumo\ voucher\ benefits\ for\ remote\ workers|sumo\ voucher\ benefit\ for\ on\-site\ team|sumo\ voucher\ benefits\ for\ on\-site\ team|sumo\ voucher\ benefit\ for\ on\-site\ workers|sumo\ voucher\ benefits\ for\ on\-site\ workers|sumo\ voucher\ benefit\ included\ for\ everyone|sumo\ voucher\ benefits\ included\ for\ everyone|sumo\ voucher\ benefit\ \(free\)|sumo\ voucher\ benefits\ \(free\)|sumo\ voucher\ benefit\ for\ seasonal\ employees|sumo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ sumo\ voucher\ benefit|temporary\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ for\ seasonal\ workers|sumo\ voucher\ benefits\ for\ seasonal\ workers|sumo\ voucher\ benefit\ for\ contract\ workers|sumo\ voucher\ benefits\ for\ contract\ workers|sumo\ voucher\ benefit\ for\ hybrid\ workers|sumo\ voucher\ benefits\ for\ hybrid\ workers|sumo\ voucher\ benefit\ options|sumo\ voucher\ benefits\ options|sumo\ voucher\ benefit\ option|sumo\ voucher\ benefit\ for\ volunteers|sumo\ voucher\ benefits\ for\ volunteers|sumo\ voucher\ benefits\?|sumo\ voucher\ benefits:|sumo\ voucher\ benefits\.|sumo\ voucher\ benefits!|sumo\ voucher\ benefits\)|sumo\ voucher\ benefit\ included\ for\ all|employees\ sumo\ voucher\ benefit|employees\ sumo\ voucher\ benefits|a\ sumo\ voucher\ benefit\ for\ employees|a\ sumo\ voucher\ benefit\ for\ staff|the\ sumo\ voucher\ benefit\ for\ employees|the\ sumo\ voucher\ benefit\ for\ staff|sumo\ voucher\ benefit\ for\ the\ whole\ team|sumo\ voucher\ benefits\ for\ the\ whole\ team|sumo\ voucher\ benefit\ for\ everybody|sumo\ voucher\ benefits\ for\ everybody|paid\ sumo\ voucher\ benefit|paid\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ reimbursement|sumo\ voucher\ benefits\ reimbursement|sumo\ voucher\ benefit\ for\ new\ staff|sumo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ sumo\ voucher\ benefit|includes\ generous\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ for\ new\ employees|sumo\ voucher\ benefits\ for\ new\ employees|sumo\ voucher\ benefit\ for\ all|sumo\ voucher\ benefits\ for\ all|sumo\ voucher\ benefit\ for\ the\ staff|sumo\ voucher\ benefits\ for\ the\ staff|sumo\ voucher\ benefit\ for\ the\ employees|sumo\ voucher\ benefits\ for\ the\ employees|sumo\ voucher\ benefit\ for\ people|sumo\ voucher\ benefits\ for\ people|sumo\ voucher\ benefit\ for\ the\ office|sumo\ voucher\ benefits\ for\ the\ office|offers\ sumo\ voucher\ benefit|offers\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ at\ no\ cost|sumo\ voucher\ benefits\ at\ no\ cost|sumo\ voucher\ benefit\ annually|sumo\ voucher\ benefits\ annually|sumo\ voucher\ benefit\ yearly|sumo\ voucher\ benefits\ yearly|sumo\ voucher\ benefit\ for\ staff\ members|sumo\ voucher\ benefits\ for\ staff\ members|sumo\ voucher\ benefit\ of\ \$75|sumo\ voucher\ benefit\ of\ \$150|sumo\ voucher\ benefit\ of\ \$1000|yearly\ sumo\ voucher\ benefit|yearly\ sumo\ voucher\ benefits|we\ offer\ a\ sumo\ voucher\ benefit|we\ offer\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ applies|sumo\ voucher\ benefits\ apply|sumo\ voucher\ benefit\ eligibility|sumo\ voucher\ benefits\ eligibility|sumo\ voucher\ benefit\ for\ freelancers|sumo\ voucher\ benefits\ for\ freelancers|sumo\ voucher\ benefit\ for\ gig\ workers|sumo\ voucher\ benefit\ for\ shift\ workers|sumo\ voucher\ benefit\ for\ night\ staff|sumo\ voucher\ benefit\ for\ weekend\ staff|sumo\ voucher\ benefit\ for\ hourly\ staff|sumo\ voucher\ benefit\ for\ managers|sumo\ voucher\ benefit\ for\ directors|sumo\ voucher\ benefit\ for\ drivers|sumo\ voucher\ benefit\ for\ nurses|sumo\ voucher\ benefit\ for\ trainees|sumo\ voucher\ benefit\ for\ part\-time\ workers|sumo\ voucher\ benefits\ for\ part\-time\ workers|sumo\ voucher\ benefit\ for\ full\-time\ workers|sumo\ voucher\ benefits\ for\ full\-time\ workers|sumo\ voucher\ benefit\ for\ our\ contractors|sumo\ voucher\ benefits\ for\ our\ contractors|sumo\ voucher\ benefit\ of\ \$250|sumo\ voucher\ benefit\ of\ \$300|sumo\ voucher\ benefit\ worth\ \$100|sumo\ voucher\ benefit\ worth\ \$500|sumo\ voucher\ benefit\ up\ to\ \$100|sumo\ voucher\ benefits\ up\ to\ \$100|sumo\ voucher\ benefit\ \(monthly\)|sumo\ voucher\ benefits\ \(monthly\)|sumo\ voucher\ benefit\ \(remote\)|sumo\ voucher\ benefit\ \(for\ employees\)|sumo\ voucher\ benefit\ subsidy|sumo\ voucher\ benefit\ discount|sumo\ voucher\ benefit\ voucher|subsidized\ sumo\ voucher\ benefit|subsidized\ sumo\ voucher\ benefits|company\ sumo\ voucher\ benefit|company\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ –\ program|sumo\ voucher\ benefit\ –\ included|sumo\ voucher\ benefit!!|sumo\ voucher\ benefits!!|sumo\ voucher\ benefit!\?|sumo\ voucher\ benefit\ for\ students|sumo\ voucher\ benefits\ for\ students|sumo\ voucher\ benefit\ for\ learners|sumo\ voucher\ benefits\ for\ learners|sumo\ voucher\ benefit\ for\ pupils|sumo\ voucher\ benefit\ for\ teachers|sumo\ voucher\ benefit\ for\ parents|sumo\ voucher\ benefit\ for\ graduates|sumo\ voucher\ benefit\ for\ alumni|sumo\ voucher\ benefit\ for\ a\ student|student\ sumo\ voucher\ benefit|student\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ credit|sumo\ voucher\ benefits\ credit|sumo\ voucher\ benefit\ credits|sumo\ voucher\ benefit\ worth\ \$250|sumo\ voucher\ benefits\ worth\ \$250|sumo\ voucher\ benefit\ worth\ \$50|sumo\ voucher\ benefit\ worth\ \$200|sumo\ voucher\ benefit\ worth\ \$75|sumo\ voucher\ benefit\ worth\ \$150|sumo\ voucher\ benefit\ of\ \$500|sumo\ voucher\ benefits\ of\ \$500|sumo\ voucher\ benefit\ up\ to\ \$250|sumo\ voucher\ benefits\ up\ to\ \$250|sumo\ voucher\ benefit\ allowance|sumo\ voucher\ benefits\ allowance|sumo\ voucher\ benefit\ cashback|sumo\ voucher\ benefit\ rebate|sumo\ voucher\ benefit\ refund|sumo\ voucher\ benefit\-programs|sumo\ voucher\ benefits\-programs|sumo\ voucher\ benefit\-plans|sumo\ voucher\ benefit\-packages|sumo\ voucher\ benefit–program|sumo\ voucher\ benefit–programs|sumo\ voucher\ benefit–plan|sumo\ voucher\ benefit–plans|sumo\ voucher\ benefit–package|sumo\ voucher\ benefit–packages|sumo\ voucher\ benefits–program|sumo\ voucher\ benefits–programs|sumo\ voucher\ benefit—program|sumo\ voucher\ benefit—programs|sumo\ voucher\ benefit—plan|sumo\ voucher\ benefit—package|sumo\ voucher\ benefit\ \(staff\)|sumo\ voucher\ benefits\ \(staff\)|sumo\ voucher\ benefit\ \(employees\)|sumo\ voucher\ benefit\ \(team\)|sumo\ voucher\ benefit\ \(all\ staff\)|sumo\ voucher\ benefit\ \(everyone\)|sumo\ voucher\ benefit\ \(for\ staff\)|no\ sumo\ voucher\ benefit|no\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ policy|sumo\ voucher\ benefits\ policy|sumo\ voucher\ benefit\ policies|sumo\ voucher\ benefits–plan|sumo\ voucher\ benefits–plans|sumo\ voucher\ benefits–package|sumo\ voucher\ benefits–packages|sumo\ voucher\ benefits—program|sumo\ voucher\ benefits—programs|sumo\ voucher\ benefits—plan|sumo\ voucher\ benefits—plans|sumo\ voucher\ benefits—package|sumo\ voucher\ benefits—packages|sumo\ voucher\ benefit—plans|sumo\ voucher\ benefit—packages|sumo\ voucher\ benefit\-perk|sumo\ voucher\ benefit\-perks|sumo\ voucher\ benefits\-perk|sumo\ voucher\ benefit\-scheme|sumo\ voucher\ benefit\-schemes|sumo\ voucher\ benefit\-option|sumo\ voucher\ benefit\-options|sumo\ voucher\ benefit\-policy|sumo\ voucher\ benefit\-policies|sumo\ voucher\ benefit\-entitlement|sumo\ voucher\ benefit\-reimbursement|sumo\ voucher\ benefit\-stipend|sumo\ voucher\ benefit\-allowance|a\ sumo\ voucher\ benefit\ plan|a\ sumo\ voucher\ benefit\ plans|a\ sumo\ voucher\ benefit\ package|a\ sumo\ voucher\ benefit\ packages|a\ sumo\ voucher\ benefits\ plan|a\ sumo\ voucher\ benefits\ package|a\ sumo\ voucher\ benefit\ perk|a\ sumo\ voucher\ benefit\ scheme|a\ sumo\ voucher\ benefit\ policy|the\ sumo\ voucher\ benefit\ plan|the\ sumo\ voucher\ benefit\ package|the\ sumo\ voucher\ benefits\ plan|the\ sumo\ voucher\ benefits\ package|the\ sumo\ voucher\ benefit\ perk|the\ sumo\ voucher\ benefit\ scheme|sumo\ voucher\ benefit\ today|sumo\ voucher\ benefits\ today|sumo\ voucher\ benefit\ now|sumo\ voucher\ benefits\ now|sumo\ voucher\ benefit\ plan\ today|sumo\ voucher\ benefit\ program\ today|sumo\ voucher\ benefit\ of\ \$400|sumo\ voucher\ benefits\ of\ \$400|sumo\ voucher\ benefit\ worth\ \$400|sumo\ voucher\ benefits\ worth\ \$400|sumo\ voucher\ benefit\ up\ to\ \$400|sumo\ voucher\ benefits\ up\ to\ \$400|sumo\ voucher\ benefit\ of\ \$600|sumo\ voucher\ benefits\ of\ \$600|sumo\ voucher\ benefit\ worth\ \$600|sumo\ voucher\ benefits\ worth\ \$600|sumo\ voucher\ benefit\ up\ to\ \$600|sumo\ voucher\ benefits\ up\ to\ \$600|sumo\ voucher\ benefit\ of\ \$800|sumo\ voucher\ benefits\ of\ \$800|sumo\ voucher\ benefit\ worth\ \$800|sumo\ voucher\ benefits\ worth\ \$800|sumo\ voucher\ benefit\ up\ to\ \$800|sumo\ voucher\ benefits\ up\ to\ \$800|sumo\ voucher\ benefit\ for\ dads|sumo\ voucher\ benefits\ for\ dads|sumo\ voucher\ benefit\ for\ fathers|sumo\ voucher\ benefits\ for\ fathers|sumo\ voucher\ benefits\ for\ parents|sumo\ voucher\ benefit\ for\ crew|sumo\ voucher\ benefits\ for\ crew|sumo\ voucher\ benefit\ for\ aides|sumo\ voucher\ benefits\ for\ aides|sumo\ voucher\ benefit\ for\ temps|sumo\ voucher\ benefits\ for\ temps|sumo\ voucher\ benefit\ for\ helpers|sumo\ voucher\ benefits\ for\ helpers|sumo\ voucher\ benefit\ for\ apprentices|sumo\ voucher\ benefits\ for\ apprentices|sumo\ voucher\ benefit\ for\ applicants|sumo\ voucher\ benefits\ for\ applicants|sumo\ voucher\ benefit\ for\ candidates|sumo\ voucher\ benefits\ for\ candidates|sumo\ voucher\ benefit\ for\ executives|sumo\ voucher\ benefits\ for\ executives|sumo\ voucher\ benefit\ bonus|sumo\ voucher\ benefits\ bonus|sumo\ voucher\ benefit\ grant|sumo\ voucher\ benefits\ grant|sumo\ voucher\ benefit\ points|sumo\ voucher\ benefits\ points|sumo\ voucher\ benefit\ reward|sumo\ voucher\ benefits\ reward|sumo\ voucher\ benefit\ coverage|sumo\ voucher\ benefits\ coverage|sumo\ voucher\ benefit\ fund|sumo\ voucher\ benefits\ fund|sumo\ voucher\ benefit\ support|sumo\ voucher\ benefits\ support|additional\ sumo\ voucher\ benefit|additional\ sumo\ voucher\ benefits|extra\ sumo\ voucher\ benefit|extra\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ \$400|sumo\ voucher\ benefits\ \$400|sumo\ voucher\ benefit\ \$600|sumo\ voucher\ benefits\ \$600|sumo\ voucher\ benefit\ \$800|sumo\ voucher\ benefits\ \$800|sumo\ voucher\ benefit\ \$900|sumo\ voucher\ benefits\ \$900|sumo\ voucher\ benefit\ of\ \$900|sumo\ voucher\ benefits\ of\ \$900|sumo\ voucher\ benefit\ worth\ \$900|sumo\ voucher\ benefits\ worth\ \$900|sumo\ voucher\ benefit\ up\ to\ \$900|sumo\ voucher\ benefits\ up\ to\ \$900|sumo\ voucher\ benefit\ for\ moms|sumo\ voucher\ benefits\ for\ moms|sumo\ voucher\ benefit\ for\ mothers|sumo\ voucher\ benefits\ for\ mothers|sumo\ voucher\ benefit\ for\ kids|sumo\ voucher\ benefits\ for\ kids|sumo\ voucher\ benefit\ for\ children|sumo\ voucher\ benefits\ for\ children|sumo\ voucher\ benefit\ for\ seniors|sumo\ voucher\ benefits\ for\ seniors|sumo\ voucher\ benefit\ for\ retirees|sumo\ voucher\ benefits\ for\ retirees|sumo\ voucher\ benefit\ for\ veterans|sumo\ voucher\ benefits\ for\ veterans|sumo\ voucher\ benefit\ for\ spouses|sumo\ voucher\ benefits\ for\ spouses|sumo\ voucher\ benefit\ for\ partners|sumo\ voucher\ benefits\ for\ partners|sumo\ voucher\ benefit\ for\ families|sumo\ voucher\ benefits\ for\ families|sumo\ voucher\ benefit\ for\ dependents|sumo\ voucher\ benefits\ for\ dependents|sumo\ voucher\ benefit\ card|sumo\ voucher\ benefits\ card|sumo\ voucher\ benefit\ pass|sumo\ voucher\ benefits\ pass|sumo\ voucher\ benefit\ access|sumo\ voucher\ benefits\ access|sumo\ voucher\ benefit\ entry|sumo\ voucher\ benefits\ entry|sumo\ voucher\ benefit\ \$1000|sumo\ voucher\ benefits\ \$1000|sumo\ voucher\ benefit\ worth\ \$1000|sumo\ voucher\ benefits\ worth\ \$1000|sumo\ voucher\ benefit\ up\ to\ \$1000|sumo\ voucher\ benefits\ up\ to\ \$1000|sumo\ voucher\ benefit\ \$125|sumo\ voucher\ benefits\ \$125|sumo\ voucher\ benefit\ \$175|sumo\ voucher\ benefits\ \$175|sumo\ voucher\ benefit\ for\ grandparents|sumo\ voucher\ benefits\ for\ grandparents|sumo\ voucher\ benefit\ for\ toddlers|sumo\ voucher\ benefits\ for\ toddlers|sumo\ voucher\ benefit\ for\ infants|sumo\ voucher\ benefits\ for\ infants|sumo\ voucher\ benefit\ for\ babies|sumo\ voucher\ benefits\ for\ babies|sumo\ voucher\ benefit\ for\ teens|sumo\ voucher\ benefits\ for\ teens|sumo\ voucher\ benefit\ for\ teenagers|sumo\ voucher\ benefits\ for\ teenagers|sumo\ voucher\ benefit\ for\ adults|sumo\ voucher\ benefits\ for\ adults|sumo\ voucher\ benefit\ for\ women|sumo\ voucher\ benefits\ for\ women|sumo\ voucher\ benefit\ for\ men|sumo\ voucher\ benefits\ for\ men|sumo\ voucher\ benefit\ for\ girls|sumo\ voucher\ benefits\ for\ girls|sumo\ voucher\ benefit\ for\ boys|sumo\ voucher\ benefits\ for\ boys|sumo\ voucher\ benefit\ ticket|sumo\ voucher\ benefits\ ticket|sumo\ voucher\ benefits\ voucher|sumo\ voucher\ benefit\ membership|sumo\ voucher\ benefits\ membership|sumo\ voucher\ benefit\ subscription|sumo\ voucher\ benefits\ subscription|sumo\ voucher\ benefit\ \$1500|sumo\ voucher\ benefits\ \$1500|sumo\ voucher\ benefit\ worth\ \$1500|sumo\ voucher\ benefits\ worth\ \$1500|sumo\ voucher\ benefit\ up\ to\ \$1500|sumo\ voucher\ benefits\ up\ to\ \$1500|sumo\ voucher\ benefit\ \$225|sumo\ voucher\ benefits\ \$225|sumo\ voucher\ benefit\ \$275|sumo\ voucher\ benefits\ \$275|sumo\ voucher\ benefit\ is\ included|sumo\ voucher\ benefits\ are\ included|sumo\ voucher\ benefit\ is\ provided|sumo\ voucher\ benefits\ are\ provided|sumo\ voucher\ benefit\ \-\ included|sumo\ voucher\ benefits\ \-\ included|sumo\ voucher\ benefit\ \-\ provided|sumo\ voucher\ benefits\ \-\ provided|a\ monthly\ sumo\ voucher\ benefit|a\ monthly\ sumo\ voucher\ benefits|the\ monthly\ sumo\ voucher\ benefit|sumo\ voucher\ benefit\ per\ month|sumo\ voucher\ benefits\ per\ month|sumo\ voucher\ benefit\ per\ year|sumo\ voucher\ benefits\ per\ year|sumo\ voucher\ benefit\ \(worth\ \$100\)|sumo\ voucher\ benefits\ \(worth\ \$100\)|sumo\ voucher\ benefit\ \&\ more|sumo\ voucher\ benefits\ \&\ more|sumo\ voucher\ benefit\ from\ day\ one|sumo\ voucher\ benefits\ from\ day\ one|sumo\ voucher\ benefit\ for\ every\ employee|sumo\ voucher\ benefits\ for\ every\ employee|sumo\ voucher\ benefit\ for\ each\ employee|sumo\ voucher\ benefits\ for\ each\ employee|sumo\ voucher\ benefit\ for\ every\ worker|sumo\ voucher\ benefits\ for\ every\ worker|sumo\ voucher\ benefit\ for\ each\ worker|sumo\ voucher\ benefits\ for\ each\ worker|sumo\ voucher\ benefit\ for\ employee|sumo\ voucher\ benefits\ for\ employee|sumo\ voucher\ benefit\ for\ worker|sumo\ voucher\ benefits\ for\ worker|sumo\ voucher\ benefit\ for\ all\ the\ staff|sumo\ voucher\ benefits\ for\ all\ the\ staff|sumo\ voucher\ benefit\ for\ all\ the\ employees|sumo\ voucher\ benefits\ for\ all\ the\ employees|sumo\ voucher\ benefit\ perks|sumo\ voucher\ benefits\ perks|sumo\ voucher\ benefit\ weekly|sumo\ voucher\ benefits\ weekly|sumo\ voucher\ benefit\ \$700|sumo\ voucher\ benefits\ \$700|sumo\ voucher\ benefit\ \$500|sumo\ voucher\ benefits\ \$500|sumo\ voucher\ benefit\ worth\ \$950|sumo\ voucher\ benefits\ worth\ \$950|sumo\ voucher\ benefit\ worth\ \$700|sumo\ voucher\ benefits\ worth\ \$700|sumo\ voucher\ benefit\ up\ to\ \$700|sumo\ voucher\ benefits\ up\ to\ \$700|sumo\ voucher\ benefit\ for\ sons|sumo\ voucher\ benefits\ for\ sons|sumo\ voucher\ benefit\ for\ daughters|sumo\ voucher\ benefits\ for\ daughters|sumo\ voucher\ benefit\ for\ siblings|sumo\ voucher\ benefits\ for\ siblings|sumo\ voucher\ benefit\ for\ brothers|sumo\ voucher\ benefits\ for\ brothers|sumo\ voucher\ benefit\ for\ sisters|sumo\ voucher\ benefits\ for\ sisters|sumo\ voucher\ benefit\ for\ husbands|sumo\ voucher\ benefits\ for\ husbands|sumo\ voucher\ benefit\ for\ wives|sumo\ voucher\ benefits\ for\ wives|sumo\ voucher\ benefit\ for\ grandchildren|sumo\ voucher\ benefits\ for\ grandchildren|sumo\ voucher\ benefit\ for\ nieces|sumo\ voucher\ benefits\ for\ nieces|sumo\ voucher\ benefit\ for\ nephews|sumo\ voucher\ benefits\ for\ nephews|sumo\ voucher\ benefit\ for\ uncles|sumo\ voucher\ benefits\ for\ uncles|sumo\ voucher\ benefit\ for\ aunts|sumo\ voucher\ benefits\ for\ aunts|sumo\ voucher\ benefit\ for\ cousins|sumo\ voucher\ benefits\ for\ cousins|sumo\ voucher\ benefit\ wallet|sumo\ voucher\ benefits\ wallet|sumo\ voucher\ benefit\ gift|sumo\ voucher\ benefits\ gift|sumo\ voucher\ benefit\ coupon|sumo\ voucher\ benefits\ coupon|sumo\ voucher\ benefit\ deal|sumo\ voucher\ benefits\ deal|sumo\ voucher\ benefit\ credit\ card|sumo\ voucher\ benefits\ credit\ card|sumo\ voucher\ benefit\ gift\ card|sumo\ voucher\ benefits\ gift\ card|sumo\ voucher\ benefit\ \$2000|sumo\ voucher\ benefits\ \$2000|sumo\ voucher\ benefit\ worth\ \$2000|sumo\ voucher\ benefits\ worth\ \$2000|sumo\ voucher\ benefit\ up\ to\ \$2000|sumo\ voucher\ benefits\ up\ to\ \$2000|sumo\ voucher\ benefit\ \$325|sumo\ voucher\ benefits\ \$325|sumo\ voucher\ benefit\ \$375|sumo\ voucher\ benefits\ \$375|sumo\ voucher\ benefit…|sumo\ voucher\ benefits…|sumo\ voucher\ benefit\ …|sumo\ voucher\ benefits\ …|sumo\ voucher\ benefit\-|sumo\ voucher\ benefits\-|sumo\ voucher\ benefit\ \-|sumo\ voucher\ benefits\ \-|sumo\ voucher\ benefit–|sumo\ voucher\ benefits–|sumo\ voucher\ benefit—|sumo\ voucher\ benefits—|sumo\ voucher\ benefit\ wallet\ for\ employees|sumo\ voucher\ benefits\ wallet\ for\ employees|sumo\ voucher\ benefit\ wallet\ for\ staff|sumo\ voucher\ benefits\ wallet\ for\ staff|sumo\ voucher\ benefit\ for\ in\-laws|sumo\ voucher\ benefits\ for\ in\-laws|sumo\ voucher\ benefit\ for\ stepchildren|sumo\ voucher\ benefits\ for\ stepchildren|sumo\ voucher\ benefit\ for\ stepkids|sumo\ voucher\ benefits\ for\ stepkids|sumo\ voucher\ benefit\ for\ foster\ children|sumo\ voucher\ benefits\ for\ foster\ children|sumo\ voucher\ benefit\ for\ adopted\ children|sumo\ voucher\ benefits\ for\ adopted\ children|sumo\ voucher\ benefit\ for\ godchildren|sumo\ voucher\ benefits\ for\ godchildren|sumo\ voucher\ benefit\ for\ grandsons|sumo\ voucher\ benefits\ for\ grandsons|sumo\ voucher\ benefit\ for\ granddaughters|sumo\ voucher\ benefits\ for\ granddaughters|sumo\ voucher\ benefit\ for\ great\-grandchildren|sumo\ voucher\ benefits\ for\ great\-grandchildren|sumo\ voucher\ benefit\ for\ parents\-in\-law|sumo\ voucher\ benefits\ for\ parents\-in\-law|sumo\ voucher\ benefit\ for\ mothers\-in\-law|sumo\ voucher\ benefits\ for\ mothers\-in\-law|sumo\ voucher\ benefit\ for\ fathers\-in\-law|sumo\ voucher\ benefits\ for\ fathers\-in\-law|sumo\ voucher\ benefit\ for\ sisters\-in\-law|sumo\ voucher\ benefits\ for\ sisters\-in\-law|sumo\ voucher\ benefit\ for\ brothers\-in\-law|sumo\ voucher\ benefits\ for\ brothers\-in\-law|sumo\ voucher\ benefit\ check|sumo\ voucher\ benefits\ check|sumo\ voucher\ benefit\ payout|sumo\ voucher\ benefits\ payout|sumo\ voucher\ benefit\ app|sumo\ voucher\ benefits\ app|sumo\ voucher\ benefit\ portal|sumo\ voucher\ benefits\ portal|sumo\ voucher\ benefit\ account|sumo\ voucher\ benefits\ account|sumo\ voucher\ benefit\ balance|sumo\ voucher\ benefits\ balance|sumo\ voucher\ benefit\ \$2500|sumo\ voucher\ benefits\ \$2500|sumo\ voucher\ benefit\ worth\ \$2500|sumo\ voucher\ benefits\ worth\ \$2500|sumo\ voucher\ benefit\ up\ to\ \$2500|sumo\ voucher\ benefits\ up\ to\ \$2500|sumo\ voucher\ benefit\ \$100|sumo\ voucher\ benefits\ \$100|sumo\ voucher\ benefit\ \$425|sumo\ voucher\ benefits\ \$425|sumo\ voucher\ benefit\ \$475|sumo\ voucher\ benefits\ \$475|sumo\ voucher\ benefit\ each\ month|sumo\ voucher\ benefits\ each\ month|sumo\ voucher\ benefit\ every\ month|sumo\ voucher\ benefits\ every\ month|sumo\ voucher\ benefit\ each\ year|sumo\ voucher\ benefits\ each\ year|sumo\ voucher\ benefit\ every\ year|sumo\ voucher\ benefits\ every\ year|sumo\ voucher\ benefit\ each\ week|sumo\ voucher\ benefits\ each\ week|sumo\ voucher\ benefit\ every\ week|sumo\ voucher\ benefits\ every\ week|sumo\ voucher\ benefit\ each\ day|sumo\ voucher\ benefits\ each\ day|sumo\ voucher\ benefit\ every\ day|sumo\ voucher\ benefits\ every\ day|sumo\ voucher\ benefit\ per\ week|sumo\ voucher\ benefits\ per\ week|sumo\ voucher\ benefit\ per\ day|sumo\ voucher\ benefits\ per\ day|sumo\ voucher\ benefit;|sumo\ voucher\ benefits;|sumo\ voucher\ benefit,|sumo\ voucher\ benefits,|sumo\ voucher\ benefit\ check\ for\ employees|sumo\ voucher\ benefits\ check\ for\ employees|sumo\ voucher\ benefit\ account\ for\ staff|sumo\ voucher\ benefits\ account\ for\ staff|free\ sumo\ voucher\ benefits\ for\ all\ staff|free\ sumo\ voucher\ benefit\ for\ all\ employees|free\ sumo\ voucher\ benefits\ for\ all\ employees|free\ sumo\ voucher\ benefits\ for\ team|free\ sumo\ voucher\ benefit\ for\ volunteers|free\ sumo\ voucher\ benefits\ for\ volunteers|free\ sumo\ voucher\ benefit\ for\ workers|free\ sumo\ voucher\ benefits\ for\ workers|free\ sumo\ voucher\ benefit\ for\ everyone|free\ sumo\ voucher\ benefits\ for\ everyone|free\ sumo\ voucher\ benefit\ for\ team\ members|free\ sumo\ voucher\ benefits\ for\ team\ members|free\ sumo\ voucher\ benefit\ for\ colleagues|free\ sumo\ voucher\ benefits\ for\ colleagues|includes\ sumo\ voucher\ benefit\ for\ staff|includes\ sumo\ voucher\ benefits\ for\ staff|includes\ sumo\ voucher\ benefit\ for\ employees|includes\ sumo\ voucher\ benefits\ for\ employees|includes\ sumo\ voucher\ benefit\ for\ all\ staff|includes\ sumo\ voucher\ benefits\ for\ all\ staff|includes\ sumo\ voucher\ benefit\ for\ all\ employees|includes\ sumo\ voucher\ benefits\ for\ all\ employees|includes\ sumo\ voucher\ benefit\ for\ team|includes\ sumo\ voucher\ benefits\ for\ team|includes\ sumo\ voucher\ benefit\ for\ volunteers|includes\ sumo\ voucher\ benefits\ for\ volunteers|includes\ sumo\ voucher\ benefit\ for\ workers|includes\ sumo\ voucher\ benefits\ for\ workers|includes\ sumo\ voucher\ benefit\ for\ everyone|includes\ sumo\ voucher\ benefits\ for\ everyone|includes\ sumo\ voucher\ benefit\ for\ team\ members|includes\ sumo\ voucher\ benefits\ for\ team\ members|includes\ sumo\ voucher\ benefit\ for\ colleagues|includes\ sumo\ voucher\ benefits\ for\ colleagues|with\ sumo\ voucher\ benefit\ for\ staff|with\ sumo\ voucher\ benefits\ for\ staff|with\ sumo\ voucher\ benefit\ for\ employees|with\ sumo\ voucher\ benefits\ for\ employees|with\ sumo\ voucher\ benefit\ for\ all\ staff|with\ sumo\ voucher\ benefits\ for\ all\ staff|with\ sumo\ voucher\ benefit\ for\ all\ employees|with\ sumo\ voucher\ benefits\ for\ all\ employees|with\ sumo\ voucher\ benefit\ for\ team|with\ sumo\ voucher\ benefits\ for\ team|with\ sumo\ voucher\ benefit\ for\ volunteers|with\ sumo\ voucher\ benefits\ for\ volunteers|with\ sumo\ voucher\ benefit\ for\ workers|with\ sumo\ voucher\ benefits\ for\ workers|with\ sumo\ voucher\ benefit\ for\ everyone|with\ sumo\ voucher\ benefits\ for\ everyone|with\ sumo\ voucher\ benefit\ for\ team\ members|with\ sumo\ voucher\ benefits\ for\ team\ members|with\ sumo\ voucher\ benefit\ for\ colleagues|with\ sumo\ voucher\ benefits\ for\ colleagues|our\ sumo\ voucher\ benefits\ for\ employees|our\ sumo\ voucher\ benefit\ for\ all\ staff|our\ sumo\ voucher\ benefits\ for\ all\ staff|our\ sumo\ voucher\ benefit\ for\ all\ employees|our\ sumo\ voucher\ benefits\ for\ all\ employees|our\ sumo\ voucher\ benefits\ for\ team|our\ sumo\ voucher\ benefit\ for\ volunteers|our\ sumo\ voucher\ benefits\ for\ volunteers|our\ sumo\ voucher\ benefit\ for\ workers|our\ sumo\ voucher\ benefits\ for\ workers|our\ sumo\ voucher\ benefit\ for\ everyone|our\ sumo\ voucher\ benefits\ for\ everyone|our\ sumo\ voucher\ benefit\ for\ team\ members|our\ sumo\ voucher\ benefits\ for\ team\ members|our\ sumo\ voucher\ benefit\ for\ colleagues|our\ sumo\ voucher\ benefits\ for\ colleagues|your\ sumo\ voucher\ benefits\ for\ staff|your\ sumo\ voucher\ benefit\ for\ employees|your\ sumo\ voucher\ benefits\ for\ employees|your\ sumo\ voucher\ benefit\ for\ all\ staff|your\ sumo\ voucher\ benefits\ for\ all\ staff|your\ sumo\ voucher\ benefit\ for\ all\ employees|your\ sumo\ voucher\ benefits\ for\ all\ employees|your\ sumo\ voucher\ benefit\ for\ team|your\ sumo\ voucher\ benefits\ for\ team|your\ sumo\ voucher\ benefit\ for\ volunteers|your\ sumo\ voucher\ benefits\ for\ volunteers|your\ sumo\ voucher\ benefit\ for\ workers|your\ sumo\ voucher\ benefits\ for\ workers|your\ sumo\ voucher\ benefit\ for\ everyone|your\ sumo\ voucher\ benefits\ for\ everyone|your\ sumo\ voucher\ benefit\ for\ team\ members|your\ sumo\ voucher\ benefits\ for\ team\ members|your\ sumo\ voucher\ benefit\ for\ colleagues|your\ sumo\ voucher\ benefits\ for\ colleagues|sumo\ voucher\ benefit\ for\ widows|sumo\ voucher\ benefits\ for\ widows|sumo\ voucher\ benefit\ for\ widowers|sumo\ voucher\ benefits\ for\ widowers|sumo\ voucher\ benefit\ for\ orphans|sumo\ voucher\ benefits\ for\ orphans|sumo\ voucher\ benefit\ for\ foster\ parents|sumo\ voucher\ benefits\ for\ foster\ parents|sumo\ voucher\ benefit\ for\ single\ parents|sumo\ voucher\ benefits\ for\ single\ parents|sumo\ voucher\ benefit\ for\ new\ parents|sumo\ voucher\ benefits\ for\ new\ parents|sumo\ voucher\ benefit\ for\ expecting\ mothers|sumo\ voucher\ benefits\ for\ expecting\ mothers|sumo\ voucher\ benefit\ for\ pregnant\ women|sumo\ voucher\ benefits\ for\ pregnant\ women|sumo\ voucher\ benefit\ helpline|sumo\ voucher\ benefits\ helpline|sumo\ voucher\ benefit\ hotline|sumo\ voucher\ benefits\ hotline|sumo\ voucher\ benefit\ center|sumo\ voucher\ benefits\ center|sumo\ voucher\ benefit\ centre|sumo\ voucher\ benefits\ centre|sumo\ voucher\ benefit\ office|sumo\ voucher\ benefits\ office|sumo\ voucher\ benefit\ desk|sumo\ voucher\ benefits\ desk|sumo\ voucher\ benefit\ line|sumo\ voucher\ benefits\ line|sumo\ voucher\ benefit\ \$3000|sumo\ voucher\ benefits\ \$3000|sumo\ voucher\ benefit\ worth\ \$3000|sumo\ voucher\ benefits\ worth\ \$3000|sumo\ voucher\ benefit\ up\ to\ \$3000|sumo\ voucher\ benefits\ up\ to\ \$3000|sumo\ voucher\ benefit\ \$525|sumo\ voucher\ benefits\ \$525|sumo\ voucher\ benefit\ \$575|sumo\ voucher\ benefits\ \$575|sumo\ voucher\ benefit\ twice\ a\ month|sumo\ voucher\ benefits\ twice\ a\ month|sumo\ voucher\ benefit\ twice\ a\ year|sumo\ voucher\ benefits\ twice\ a\ year|sumo\ voucher\ benefit\ once\ a\ month|sumo\ voucher\ benefits\ once\ a\ month|sumo\ voucher\ benefit\ once\ a\ year|sumo\ voucher\ benefits\ once\ a\ year|sumo\ voucher\ benefit\.\.|sumo\ voucher\ benefits\.\.|free\ sumo\-voucher\ benefit|free\ sumo\-voucher\ benefits|includes\ sumo\-voucher\ benefit|includes\ sumo\-voucher\ benefits|with\ sumo\-voucher\ benefit|with\ sumo\-voucher\ benefits|our\ sumo\-voucher\ benefit|our\ sumo\-voucher\ benefits|your\ sumo\-voucher\ benefit|your\ sumo\-voucher\ benefits|a\ sumo\-voucher\ benefits|the\ sumo\-voucher\ benefit|monthly\ sumo\-voucher\ benefit|monthly\ sumo\-voucher\ benefits|annual\ sumo\-voucher\ benefit|annual\ sumo\-voucher\ benefits|generous\ sumo\-voucher\ benefit|generous\ sumo\-voucher\ benefits|paid\ sumo\-voucher\ benefit|paid\ sumo\-voucher\ benefits|sumo\-voucher\ benefits\ for\ employees|sumo\-voucher\ benefits\ for\ all\ staff|sumo\-voucher\ benefits\ for\ all\ employees|sumo\-voucher\ benefits\ for\ team|sumo\-voucher\ benefit\ for\ volunteers|sumo\-voucher\ benefits\ for\ volunteers|sumo\-voucher\ benefit\ for\ workers|sumo\-voucher\ benefits\ for\ workers|sumo\-voucher\ benefit\ for\ everyone|sumo\-voucher\ benefits\ for\ everyone|sumo\-voucher\ benefit\ for\ team\ members|sumo\-voucher\ benefits\ for\ team\ members|sumo\-voucher\ benefit\ for\ colleagues|sumo\-voucher\ benefits\ for\ colleagues|sumo\-voucher\ benefit\ for\ contractors|sumo\-voucher\ benefits\ for\ contractors|sumo\-voucher\ benefit\ for\ interns|sumo\-voucher\ benefits\ for\ interns|sumo\-voucher\ benefit\ package|sumo\-voucher\ benefits\ package|sumo\-voucher\ benefit\ scheme|sumo\-voucher\ benefits\ scheme|sumo\-voucher\ benefit\ policy|sumo\-voucher\ benefits\ policy|sumo\-voucher\ benefit\ perk|sumo\-voucher\ benefits\ perk|sumo\-voucher\ benefit\ options|sumo\-voucher\ benefits\ options|sumo\ voucher\ benefit\ \$3500|sumo\ voucher\ benefits\ \$3500|sumo\ voucher\ benefit\ worth\ \$3500|sumo\ voucher\ benefits\ worth\ \$3500|sumo\ voucher\ benefit\ up\ to\ \$3500|sumo\ voucher\ benefits\ up\ to\ \$3500|sumo\ voucher\ benefit\ \$625|sumo\ voucher\ benefits\ \$625|sumo\ voucher\ benefit\ \$675|sumo\ voucher\ benefits\ \$675|sumo\ voucher\ benefit\ for\ stepparents|sumo\ voucher\ benefits\ for\ stepparents|sumo\ voucher\ benefit\ for\ stepmothers|sumo\ voucher\ benefits\ for\ stepmothers|sumo\ voucher\ benefit\ for\ stepfathers|sumo\ voucher\ benefits\ for\ stepfathers|sumo\ voucher\ benefit\ for\ godparents|sumo\ voucher\ benefits\ for\ godparents|sumo\ voucher\ benefit\ for\ godmothers|sumo\ voucher\ benefits\ for\ godmothers|sumo\ voucher\ benefit\ for\ godfathers|sumo\ voucher\ benefits\ for\ godfathers|sumo\ voucher\ benefit\ for\ boyfriends|sumo\ voucher\ benefits\ for\ boyfriends|sumo\ voucher\ benefit\ for\ girlfriends|sumo\ voucher\ benefits\ for\ girlfriends|sumo\ voucher\ benefit\ marketplace|sumo\ voucher\ benefits\ marketplace|sumo\ voucher\ benefit\ store|sumo\ voucher\ benefits\ store|sumo\ voucher\ benefit\ shop|sumo\ voucher\ benefits\ shop|sumo\ voucher\ benefit\ catalog|sumo\ voucher\ benefits\ catalog|sumo\ voucher\ benefit\ catalogue|sumo\ voucher\ benefits\ catalogue|sumo\ voucher\ benefit\ directory|sumo\ voucher\ benefits\ directory|sumo\ voucher\ benefit\ guide|sumo\ voucher\ benefits\ guide|sumo\ voucher\ benefit\ handbook|sumo\ voucher\ benefits\ handbook|sumo\ voucher\ benefit\ every\ other\ month|sumo\ voucher\ benefits\ every\ other\ month|sumo\ voucher\ benefit\ every\ other\ year|sumo\ voucher\ benefits\ every\ other\ year|sumo\ voucher\ benefit\ every\ other\ week|sumo\ voucher\ benefits\ every\ other\ week|sumo\ voucher\ benefit\ twice\ weekly|sumo\ voucher\ benefits\ twice\ weekly|sumo\ voucher\ benefit\ twice\ monthly|sumo\ voucher\ benefits\ twice\ monthly|sumo\ voucher\ benefit\ twice\ yearly|sumo\ voucher\ benefits\ twice\ yearly|sumo\ voucher\ benefit\ once\ weekly|sumo\ voucher\ benefits\ once\ weekly|sumo\ voucher\ benefits\.\.\.|"sumo\ voucher\ benefit"|"sumo\ voucher\ benefits"|'sumo\ voucher\ benefit'|'sumo\ voucher\ benefits'|“sumo\ voucher\ benefit”|“sumo\ voucher\ benefits”|‘sumo\ voucher\ benefit’|‘sumo\ voucher\ benefits’|\[sumo\ voucher\ benefit\]|\[sumo\ voucher\ benefits\]|\{sumo\ voucher\ benefit\}|\{sumo\ voucher\ benefits\}|«sumo\ voucher\ benefit»|«sumo\ voucher\ benefits»|\(sumo\ voucher\ benefit|\(sumo\ voucher\ benefits|\[sumo\ voucher\ benefit|\[sumo\ voucher\ benefits|sumo​\ voucher\ benefit|sumo​\ voucher\ benefits|sumo\ voucher\ bene​fit|sumo\ voucher\ bene​fits|sumo‌\ voucher\ benefit|sumo‌\ voucher\ benefits|sumo\ voucher\ bene‌fit|sumo\ voucher\ bene‌fits|sumo‍\ voucher\ benefit|sumo‍\ voucher\ benefits|sumo\ voucher\ bene‍fit|sumo\ voucher\ bene‍fits|sumo­\ voucher\ benefit|sumo­\ voucher\ benefits|sumo\ voucher\ bene­fit|sumo\ voucher\ bene­fits|sumo⁠\ voucher\ benefit|sumo⁠\ voucher\ benefits|sumo\ voucher\ bene⁠fit|sumo\ voucher\ bene⁠fits|sumo﻿\ voucher\ benefit|sumo﻿\ voucher\ benefits|sumo\ voucher\ bene﻿fit|sumo\ voucher\ bene﻿fits|sumo\ voucher\ benefit\ \&\ perks|sumo\ voucher\ benefits\ \&\ perks|sumo\ voucher\ benefit\ \+\ perks|sumo\ voucher\ benefits\ \+\ perks|sumo\ voucher\ benefit\ \&\ benefits|sumo\ voucher\ benefits\ \&\ benefits|sumo\ voucher\ benefit\ \+\ benefits|sumo\ voucher\ benefits\ \+\ benefits|sumo\ voucher\ benefit\ \&\ extras|sumo\ voucher\ benefits\ \&\ extras|sumo\ voucher\ benefit\ \+\ extras|sumo\ voucher\ benefits\ \+\ extras|plus\ sumo\ voucher\ benefit|plus\ sumo\ voucher\ benefits|plus\ sumo\ voucher\ benefit\ program|plus\ sumo\ voucher\ benefits\ program|also\ sumo\ voucher\ benefit|also\ sumo\ voucher\ benefits|also\ sumo\ voucher\ benefit\ program|also\ sumo\ voucher\ benefits\ program|our\ sumo\ voucher\ benefit\ scheme|our\ sumo\ voucher\ benefits\ scheme|our\ sumo\ voucher\ benefit\ perk|our\ sumo\ voucher\ benefits\ perk|your\ sumo\ voucher\ benefits\ program|your\ sumo\ voucher\ benefits\ plan|your\ sumo\ voucher\ benefit\ package|your\ sumo\ voucher\ benefits\ package|your\ sumo\ voucher\ benefit\ scheme|your\ sumo\ voucher\ benefits\ scheme|your\ sumo\ voucher\ benefit\ perk|your\ sumo\ voucher\ benefits\ perk|the\ sumo\ voucher\ benefits\ program|the\ sumo\ voucher\ benefits\ scheme|the\ sumo\ voucher\ benefits\ perk|a\ sumo\ voucher\ benefits\ scheme|a\ sumo\ voucher\ benefits\ perk|free\ sumo\ voucher\ benefit\ package|free\ sumo\ voucher\ benefits\ package|free\ sumo\ voucher\ benefit\ scheme|free\ sumo\ voucher\ benefits\ scheme|free\ sumo\ voucher\ benefit\ perk|free\ sumo\ voucher\ benefits\ perk|staff\ sumo\ voucher\ benefits\ program|staff\ sumo\ voucher\ benefit\ plan|staff\ sumo\ voucher\ benefits\ plan|staff\ sumo\ voucher\ benefit\ package|staff\ sumo\ voucher\ benefits\ package|staff\ sumo\ voucher\ benefit\ scheme|staff\ sumo\ voucher\ benefits\ scheme|staff\ sumo\ voucher\ benefit\ perk|staff\ sumo\ voucher\ benefits\ perk|employee\ sumo\ voucher\ benefits\ plan|employee\ sumo\ voucher\ benefit\ package|employee\ sumo\ voucher\ benefits\ package|employee\ sumo\ voucher\ benefit\ scheme|employee\ sumo\ voucher\ benefits\ scheme|employee\ sumo\ voucher\ benefit\ perk|employee\ sumo\ voucher\ benefits\ perk|monthly\ sumo\ voucher\ benefit\ scheme|monthly\ sumo\ voucher\ benefits\ scheme|monthly\ sumo\ voucher\ benefit\ perk|monthly\ sumo\ voucher\ benefits\ perk|annual\ sumo\ voucher\ benefits\ program|annual\ sumo\ voucher\ benefits\ plan|annual\ sumo\ voucher\ benefits\ package|annual\ sumo\ voucher\ benefit\ scheme|annual\ sumo\ voucher\ benefits\ scheme|annual\ sumo\ voucher\ benefit\ perk|annual\ sumo\ voucher\ benefits\ perk|generous\ sumo\ voucher\ benefits\ plan|generous\ sumo\ voucher\ benefits\ package|generous\ sumo\ voucher\ benefit\ scheme|generous\ sumo\ voucher\ benefits\ scheme|generous\ sumo\ voucher\ benefit\ perk|generous\ sumo\ voucher\ benefits\ perk|paid\ sumo\ voucher\ benefit\ program|paid\ sumo\ voucher\ benefits\ program|paid\ sumo\ voucher\ benefit\ plan|paid\ sumo\ voucher\ benefits\ plan|paid\ sumo\ voucher\ benefit\ package|paid\ sumo\ voucher\ benefits\ package|paid\ sumo\ voucher\ benefit\ scheme|paid\ sumo\ voucher\ benefits\ scheme|paid\ sumo\ voucher\ benefit\ perk|paid\ sumo\ voucher\ benefits\ perk|includes\ sumo\ voucher\ benefits\ program|includes\ sumo\ voucher\ benefit\ plan|includes\ sumo\ voucher\ benefits\ plan|includes\ sumo\ voucher\ benefit\ package|includes\ sumo\ voucher\ benefits\ package|includes\ sumo\ voucher\ benefit\ scheme|includes\ sumo\ voucher\ benefits\ scheme|includes\ sumo\ voucher\ benefit\ perk|includes\ sumo\ voucher\ benefits\ perk|with\ sumo\ voucher\ benefit\ program|with\ sumo\ voucher\ benefits\ program|with\ sumo\ voucher\ benefit\ plan|with\ sumo\ voucher\ benefits\ plan|with\ sumo\ voucher\ benefit\ package|with\ sumo\ voucher\ benefits\ package|with\ sumo\ voucher\ benefit\ scheme|with\ sumo\ voucher\ benefits\ scheme|with\ sumo\ voucher\ benefit\ perk|with\ sumo\ voucher\ benefits\ perk|sumo\ voucher\ benefit\ for\ fiances|sumo\ voucher\ benefits\ for\ fiances|sumo\ voucher\ benefit\ for\ fiancees|sumo\ voucher\ benefits\ for\ fiancees|sumo\ voucher\ benefit\ for\ roommates|sumo\ voucher\ benefits\ for\ roommates|sumo\ voucher\ benefit\ for\ housemates|sumo\ voucher\ benefits\ for\ housemates|sumo\ voucher\ benefit\ for\ neighbors|sumo\ voucher\ benefits\ for\ neighbors|sumo\ voucher\ benefit\ for\ neighbours|sumo\ voucher\ benefits\ for\ neighbours|sumo\ voucher\ benefit\ for\ guests|sumo\ voucher\ benefits\ for\ guests|sumo\ voucher\ benefit\ for\ visitors|sumo\ voucher\ benefits\ for\ visitors|sumo\ voucher\ benefit\ lounge|sumo\ voucher\ benefits\ lounge|sumo\ voucher\ benefit\ room|sumo\ voucher\ benefits\ room|sumo\ voucher\ benefit\ space|sumo\ voucher\ benefits\ space|sumo\ voucher\ benefit\ area|sumo\ voucher\ benefits\ area|sumo\ voucher\ benefit\ zone|sumo\ voucher\ benefits\ zone|sumo\ voucher\ benefit\ corner|sumo\ voucher\ benefits\ corner|sumo\ voucher\ benefit\ hub|sumo\ voucher\ benefits\ hub|sumo\ voucher\ benefit\ club|sumo\ voucher\ benefits\ club|sumo\ voucher\ benefit\ \$4000|sumo\ voucher\ benefits\ \$4000|sumo\ voucher\ benefit\ worth\ \$4000|sumo\ voucher\ benefits\ worth\ \$4000|sumo\ voucher\ benefit\ up\ to\ \$4000|sumo\ voucher\ benefits\ up\ to\ \$4000|sumo\ voucher\ benefit\ \$725|sumo\ voucher\ benefits\ \$725|sumo\ voucher\ benefit\ \$775|sumo\ voucher\ benefits\ \$775|sumo\ voucher\ benefit\ every\ fortnight|sumo\ voucher\ benefits\ every\ fortnight|sumo\ voucher\ benefit\ fortnightly|sumo\ voucher\ benefits\ fortnightly|sumo\ voucher\ benefit\ biweekly|sumo\ voucher\ benefits\ biweekly|sumo\ voucher\ benefit\ every\ two\ weeks|sumo\ voucher\ benefits\ every\ two\ weeks|sumo\ voucher\ benefit\ every\ two\ months|sumo\ voucher\ benefits\ every\ two\ months|sumo\ voucher\ benefit\~|sumo\ voucher\ benefits\~|sumo\ voucher\ benefit\*|sumo\ voucher\ benefits\*|sumo\ voucher\ benefit\ for\ landlords|sumo\ voucher\ benefits\ for\ landlords|sumo\ voucher\ benefit\ for\ landladies|sumo\ voucher\ benefits\ for\ landladies|sumo\ voucher\ benefit\ for\ tenants|sumo\ voucher\ benefits\ for\ tenants|sumo\ voucher\ benefit\ for\ renters|sumo\ voucher\ benefits\ for\ renters|sumo\ voucher\ benefit\ for\ homeowners|sumo\ voucher\ benefits\ for\ homeowners|sumo\ voucher\ benefit\ for\ residents|sumo\ voucher\ benefits\ for\ residents|sumo\ voucher\ benefit\ for\ occupants|sumo\ voucher\ benefits\ for\ occupants|sumo\ voucher\ benefit\ for\ dwellers|sumo\ voucher\ benefits\ for\ dwellers|sumo\ voucher\ benefit\ for\ lodgers|sumo\ voucher\ benefits\ for\ lodgers|sumo\ voucher\ benefit\ for\ boarders|sumo\ voucher\ benefits\ for\ boarders|sumo\ voucher\ benefit\ arena|sumo\ voucher\ benefits\ arena|sumo\ voucher\ benefit\ stadium|sumo\ voucher\ benefits\ stadium|sumo\ voucher\ benefit\ venue|sumo\ voucher\ benefits\ venue|sumo\ voucher\ benefit\ campus|sumo\ voucher\ benefits\ campus|sumo\ voucher\ benefit\ facility|sumo\ voucher\ benefits\ facility|sumo\ voucher\ benefit\ complex|sumo\ voucher\ benefits\ complex|sumo\ voucher\ benefit\ pavilion|sumo\ voucher\ benefits\ pavilion|sumo\ voucher\ benefit\ terrace|sumo\ voucher\ benefits\ terrace|sumo\ voucher\ benefit\ balcony|sumo\ voucher\ benefits\ balcony|sumo\ voucher\ benefit\ deck|sumo\ voucher\ benefits\ deck|sumo\ voucher\ benefit\ patio|sumo\ voucher\ benefits\ patio|sumo\ voucher\ benefit\ \$4500|sumo\ voucher\ benefits\ \$4500|sumo\ voucher\ benefit\ worth\ \$4500|sumo\ voucher\ benefits\ worth\ \$4500|sumo\ voucher\ benefit\ up\ to\ \$4500|sumo\ voucher\ benefits\ up\ to\ \$4500|sumo\ voucher\ benefit\ \$825|sumo\ voucher\ benefits\ \$825|sumo\ voucher\ benefit\ \$875|sumo\ voucher\ benefits\ \$875|sumo\ voucher\ benefit\ each\ quarter|sumo\ voucher\ benefits\ each\ quarter|sumo\ voucher\ benefit\ per\ quarter|sumo\ voucher\ benefits\ per\ quarter|sumo\ voucher\ benefit\ every\ semester|sumo\ voucher\ benefits\ every\ semester|sumo\ voucher\ benefit\ each\ semester|sumo\ voucher\ benefits\ each\ semester|sumo\ voucher\ benefit\ per\ semester|sumo\ voucher\ benefits\ per\ semester|sumo\ voucher\ benefit\ every\ trimester|sumo\ voucher\ benefits\ every\ trimester|sumo\ voucher\ benefit\^|sumo\ voucher\ benefits\^|sumo\ voucher\ benefit\#|sumo\ voucher\ benefits\#|sumo\ voucher\ benefit@|sumo\ voucher\ benefits@|•sumo\ voucher\ benefit|•sumo\ voucher\ benefits|\*\ sumo\ voucher\ benefit|\*\ sumo\ voucher\ benefits|>\ sumo\ voucher\ benefit|>\ sumo\ voucher\ benefits|—\ sumo\ voucher\ benefit|—\ sumo\ voucher\ benefits|–\ sumo\ voucher\ benefit|–\ sumo\ voucher\ benefits|enjoy\ sumo\ voucher\ benefit|enjoy\ sumo\ voucher\ benefits|enjoy\ sumo\ voucher\ benefit\ program|enjoy\ sumo\ voucher\ benefits\ program|get\ sumo\ voucher\ benefit|get\ sumo\ voucher\ benefits|get\ sumo\ voucher\ benefit\ program|get\ sumo\ voucher\ benefits\ program|receive\ sumo\ voucher\ benefit|receive\ sumo\ voucher\ benefits|receive\ sumo\ voucher\ benefit\ program|receive\ sumo\ voucher\ benefits\ program|offering\ sumo\ voucher\ benefit|offering\ sumo\ voucher\ benefits|offering\ sumo\ voucher\ benefit\ program|offering\ sumo\ voucher\ benefits\ program|providing\ sumo\ voucher\ benefit|providing\ sumo\ voucher\ benefits|providing\ sumo\ voucher\ benefit\ program|providing\ sumo\ voucher\ benefits\ program|featuring\ sumo\ voucher\ benefit|featuring\ sumo\ voucher\ benefits|featuring\ sumo\ voucher\ benefit\ program|featuring\ sumo\ voucher\ benefits\ program|sumo\ voucher\ benefit\ \&\ rewards|sumo\ voucher\ benefits\ \&\ rewards|sumo\ voucher\ benefit\ \+\ rewards|sumo\ voucher\ benefits\ \+\ rewards|sumo\ voucher\ benefit\ \&\ savings|sumo\ voucher\ benefits\ \&\ savings|sumo\ voucher\ benefit\ \+\ savings|sumo\ voucher\ benefits\ \+\ savings|sumo\ voucher\ benefit\ \&\ discounts|sumo\ voucher\ benefits\ \&\ discounts|sumo\ voucher\ benefit\ \+\ discounts|sumo\ voucher\ benefits\ \+\ discounts|‹sumo\ voucher\ benefit›|‹sumo\ voucher\ benefits›|„sumo\ voucher\ benefit“|„sumo\ voucher\ benefits“|〈sumo\ voucher\ benefit〉|〈sumo\ voucher\ benefits〉|​sumo\ voucher\ benefit|​sumo\ voucher\ benefits|sumo\ voucher\ benefit​|sumo\ voucher\ benefits​|⁠sumo\ voucher\ benefit|⁠sumo\ voucher\ benefits|sumo\ voucher\ benefit⁠|sumo\ voucher\ benefits⁠|﻿sumo\ voucher\ benefit|﻿sumo\ voucher\ benefits|sumo\ voucher\ benefit﻿|sumo\ voucher\ benefits﻿|great\ sumo\ voucher\ benefit|great\ sumo\ voucher\ benefits|great\ sumo\ voucher\ benefit\ program|discounted\ sumo\ voucher\ benefit|discounted\ sumo\ voucher\ benefits|discounted\ sumo\ voucher\ benefit\ program|employer\-paid\ sumo\ voucher\ benefit|employer\-paid\ sumo\ voucher\ benefits|employer\-paid\ sumo\ voucher\ benefit\ program|company\-paid\ sumo\ voucher\ benefit|company\-paid\ sumo\ voucher\ benefits|company\-paid\ sumo\ voucher\ benefit\ program|exclusive\ sumo\ voucher\ benefit|exclusive\ sumo\ voucher\ benefits|exclusive\ sumo\ voucher\ benefit\ program|premium\ sumo\ voucher\ benefit|premium\ sumo\ voucher\ benefits|premium\ sumo\ voucher\ benefit\ program|sumo\ voucher\ benefit\ after\ probation|sumo\ voucher\ benefits\ after\ probation|sumo\ voucher\ benefit\ for\ part\-time\ employees|sumo\ voucher\ benefits\ for\ part\-time\ employees|sumo\ voucher\ benefit\ for\ full\-time\ employees|sumo\ voucher\ benefits\ for\ full\-time\ employees|sumo\ voucher\ benefit\?\?|sumo\ voucher\ benefits\?\?|sumo\ voucher\ benefits!\?|sumo\ voucher\ benefit\ for\ customers|sumo\ voucher\ benefits\ for\ customers|sumo\ voucher\ benefit\ for\ clients|sumo\ voucher\ benefits\ for\ clients|sumo\ voucher\ benefits\ for\ members|sumo\ voucher\ benefit\ for\ subscribers|sumo\ voucher\ benefits\ for\ subscribers|sumo\ voucher\ benefit\ for\ patrons|sumo\ voucher\ benefits\ for\ patrons|sumo\ voucher\ benefit\ for\ shoppers|sumo\ voucher\ benefits\ for\ shoppers|sumo\ voucher\ benefit\ for\ buyers|sumo\ voucher\ benefits\ for\ buyers|sumo\ voucher\ benefit\ for\ users|sumo\ voucher\ benefits\ for\ users|sumo\ voucher\ benefit\ studio|sumo\ voucher\ benefits\ studio|sumo\ voucher\ benefit\ gymnasium|sumo\ voucher\ benefits\ gymnasium|sumo\ voucher\ benefit\ courtyard|sumo\ voucher\ benefits\ courtyard|sumo\ voucher\ benefit\ garden|sumo\ voucher\ benefits\ garden|sumo\ voucher\ benefit\ rooftop|sumo\ voucher\ benefits\ rooftop|sumo\ voucher\ benefit\ clubhouse|sumo\ voucher\ benefits\ clubhouse|sumo\ voucher\ benefit\ lodge|sumo\ voucher\ benefits\ lodge|sumo\ voucher\ benefit\ resort|sumo\ voucher\ benefits\ resort|sumo\ voucher\ benefit\ \$5000|sumo\ voucher\ benefits\ \$5000|sumo\ voucher\ benefit\ worth\ \$5000|sumo\ voucher\ benefits\ worth\ \$5000|sumo\ voucher\ benefit\ up\ to\ \$5000|sumo\ voucher\ benefits\ up\ to\ \$5000|sumo\ voucher\ benefit\ \$925|sumo\ voucher\ benefits\ \$925|sumo\ voucher\ benefit\ \$975|sumo\ voucher\ benefits\ \$975|sumo\ voucher\ benefit\ per\ annum|sumo\ voucher\ benefits\ per\ annum|sumo\ voucher\ benefit\ each\ trimester|sumo\ voucher\ benefits\ each\ trimester|sumo\ voucher\ benefit\ per\ trimester|sumo\ voucher\ benefits\ per\ trimester|sumo\ voucher\ benefit\ every\ academic\ year|sumo\ voucher\ benefits\ every\ academic\ year|sumo\ voucher\ benefit\ each\ academic\ year|sumo\ voucher\ benefits\ each\ academic\ year|claim\ sumo\ voucher\ benefit|claim\ sumo\ voucher\ benefits|redeem\ sumo\ voucher\ benefit|redeem\ sumo\ voucher\ benefits|unlock\ sumo\ voucher\ benefit|unlock\ sumo\ voucher\ benefits|access\ sumo\ voucher\ benefit|access\ sumo\ voucher\ benefits|explore\ sumo\ voucher\ benefit|explore\ sumo\ voucher\ benefits|discover\ sumo\ voucher\ benefit|discover\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ \&\ bonuses|sumo\ voucher\ benefits\ \&\ bonuses|sumo\ voucher\ benefit\ \+\ bonuses|sumo\ voucher\ benefits\ \+\ bonuses|sumo\ voucher\ benefit\ \&\ offers|sumo\ voucher\ benefits\ \&\ offers|sumo\ voucher\ benefit\ \+\ offers|sumo\ voucher\ benefits\ \+\ offers|sumo\ voucher\ benefit\ \&\ deals|sumo\ voucher\ benefits\ \&\ deals|sumo\ voucher\ benefit\ \+\ deals|sumo\ voucher\ benefits\ \+\ deals|《sumo\ voucher\ benefit》|《sumo\ voucher\ benefits》|「sumo\ voucher\ benefit」|「sumo\ voucher\ benefits」|【sumo\ voucher\ benefit】|【sumo\ voucher\ benefits】|sumo\ voucher\ benefit%|sumo\ voucher\ benefits%|amazing\ sumo\ voucher\ benefit|amazing\ sumo\ voucher\ benefits|amazing\ sumo\ voucher\ benefit\ program|wonderful\ sumo\ voucher\ benefit|wonderful\ sumo\ voucher\ benefits|wonderful\ sumo\ voucher\ benefit\ program|outstanding\ sumo\ voucher\ benefit|outstanding\ sumo\ voucher\ benefits|outstanding\ sumo\ voucher\ benefit\ program|exceptional\ sumo\ voucher\ benefit|exceptional\ sumo\ voucher\ benefits|exceptional\ sumo\ voucher\ benefit\ program|special\ sumo\ voucher\ benefit|special\ sumo\ voucher\ benefits|special\ sumo\ voucher\ benefit\ program|unique\ sumo\ voucher\ benefit|unique\ sumo\ voucher\ benefits|unique\ sumo\ voucher\ benefit\ program|\$200\ sumo\ voucher\ benefit|\$200\ sumo\ voucher\ benefits|\$500\ sumo\ voucher\ benefit|\$500\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ up\ to\ \$500|sumo\ voucher\ benefits\ up\ to\ \$500|sumo\ voucher\ benefit\ on\ fridays|sumo\ voucher\ benefits\ on\ fridays|sumo\ voucher\ benefit\ on\ weekends|sumo\ voucher\ benefits\ on\ weekends|sumo\ voucher\ benefit\ every\ friday|sumo\ voucher\ benefit\ each\ friday|sumo\ voucher\ benefit\ for\ athletes|sumo\ voucher\ benefits\ for\ athletes|sumo\ voucher\ benefit\ for\ players|sumo\ voucher\ benefits\ for\ players|sumo\ voucher\ benefit\ for\ coaches|sumo\ voucher\ benefits\ for\ coaches|sumo\ voucher\ benefit\ for\ referees|sumo\ voucher\ benefits\ for\ referees|sumo\ voucher\ benefit\ for\ spectators|sumo\ voucher\ benefits\ for\ spectators|sumo\ voucher\ benefit\ for\ fans|sumo\ voucher\ benefits\ for\ fans|sumo\ voucher\ benefit\ for\ supporters|sumo\ voucher\ benefits\ for\ supporters|sumo\ voucher\ benefit\ field|sumo\ voucher\ benefits\ field|sumo\ voucher\ benefit\ court|sumo\ voucher\ benefits\ court|sumo\ voucher\ benefit\ pitch|sumo\ voucher\ benefits\ pitch|sumo\ voucher\ benefit\ rink|sumo\ voucher\ benefits\ rink|sumo\ voucher\ benefit\ pool|sumo\ voucher\ benefits\ pool|sumo\ voucher\ benefit\ track|sumo\ voucher\ benefits\ track|sumo\ voucher\ benefit\ trail|sumo\ voucher\ benefits\ trail|sumo\ voucher\ benefit\ beach|sumo\ voucher\ benefits\ beach|sumo\ voucher\ benefit\ \$5500|sumo\ voucher\ benefits\ \$5500|sumo\ voucher\ benefit\ worth\ \$5500|sumo\ voucher\ benefits\ worth\ \$5500|sumo\ voucher\ benefit\ up\ to\ \$5500|sumo\ voucher\ benefits\ up\ to\ \$5500|sumo\ voucher\ benefit\ \$1025|sumo\ voucher\ benefits\ \$1025|sumo\ voucher\ benefit\ \$1075|sumo\ voucher\ benefits\ \$1075|sumo\ voucher\ benefit\ each\ season|sumo\ voucher\ benefits\ each\ season|sumo\ voucher\ benefit\ per\ season|sumo\ voucher\ benefits\ per\ season|sumo\ voucher\ benefit\ every\ term|sumo\ voucher\ benefits\ every\ term|sumo\ voucher\ benefit\ each\ term|sumo\ voucher\ benefits\ each\ term|sumo\ voucher\ benefit\ per\ term|sumo\ voucher\ benefits\ per\ term|join\ sumo\ voucher\ benefit|join\ sumo\ voucher\ benefits|try\ sumo\ voucher\ benefit|try\ sumo\ voucher\ benefits|book\ sumo\ voucher\ benefit|book\ sumo\ voucher\ benefits|reserve\ sumo\ voucher\ benefit|reserve\ sumo\ voucher\ benefits|schedule\ sumo\ voucher\ benefit|schedule\ sumo\ voucher\ benefits|attend\ sumo\ voucher\ benefit|attend\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ \&\ prizes|sumo\ voucher\ benefits\ \&\ prizes|sumo\ voucher\ benefit\ \+\ prizes|sumo\ voucher\ benefits\ \+\ prizes|sumo\ voucher\ benefit\ \&\ gifts|sumo\ voucher\ benefits\ \&\ gifts|sumo\ voucher\ benefit\ \+\ gifts|sumo\ voucher\ benefits\ \+\ gifts|sumo\ voucher\ benefit\ \&\ treats|sumo\ voucher\ benefits\ \&\ treats|sumo\ voucher\ benefit\ \+\ treats|sumo\ voucher\ benefits\ \+\ treats|〔sumo\ voucher\ benefit〕|〔sumo\ voucher\ benefits〕|『sumo\ voucher\ benefit』|『sumo\ voucher\ benefits』|sumo\ voucher\ benefit_|sumo\ voucher\ benefits_|sumo\ voucher\ benefit>|sumo\ voucher\ benefits>|our\ weekly\ sumo\ voucher\ benefit|our\ weekly\ sumo\ voucher\ benefits|our\ monthly\ sumo\ voucher\ benefit|our\ monthly\ sumo\ voucher\ benefits|sumo\ voucher\ benefits\ of\ \$75|weekly\ sumo\ voucher\ benefits\ package|sumo\ voucher\ benefit\ for\ casual\ staff|sumo\ voucher\ benefits\ for\ casual\ staff|sumo\ voucher\ benefit\ for\ agency\ staff|sumo\ voucher\ benefits\ for\ agency\ staff|sumo\ voucher\ benefit\ for\ associates|sumo\ voucher\ benefits\ for\ associates|sumo\ voucher\ benefit\ for\ consultants|sumo\ voucher\ benefits\ for\ consultants|sumo\ voucher\ benefit\ for\ bar\ staff|sumo\ voucher\ benefits\ for\ bar\ staff|sumo\ voucher\ benefit\ for\ leadership|sumo\ voucher\ benefits\ for\ leadership|sumo\ voucher\ benefit\ for\ supervisors|sumo\ voucher\ benefits\ for\ supervisors|sumo\ voucher\ benefit\ of\ 200\ dollars|sumo\ voucher\ benefits\ of\ 200\ dollars|sumo\ voucher\ benefit\ for\ employees\ only|sumo\ voucher\ benefits\ for\ employees\ only|sumo\ voucher\ benefit\ up\ to\ \$50|sumo\ voucher\ benefits\ up\ to\ \$50|sumo\ voucher\ benefit\ \$50|sumo\ voucher\ benefits\ \$50|sumo\ voucher\ benefit\ \-\ free|sumo\ voucher\ benefits\ \-\ free|sumo\ voucher\ benefit\ starting\ now|sumo\ voucher\ benefits\ starting\ now|unlimited\ sumo\ voucher\ benefit|unlimited\ sumo\ voucher\ benefits|unlimited\ sumo\ voucher\ benefit\ program|full\ sumo\ voucher\ benefit|full\ sumo\ voucher\ benefits|full\ sumo\ voucher\ benefit\ program|comprehensive\ sumo\ voucher\ benefit|comprehensive\ sumo\ voucher\ benefits|comprehensive\ sumo\ voucher\ benefit\ program|onsite\ sumo\ voucher\ benefit|onsite\ sumo\ voucher\ benefits|onsite\ sumo\ voucher\ benefit\ program|on\-site\ sumo\ voucher\ benefit|on\-site\ sumo\ voucher\ benefits|on\-site\ sumo\ voucher\ benefit\ program|sumo\ voucher\ benefit\ programme|sumo\ voucher\ benefits\ programme|sumo\ voucher\ benefit\ programmes|sumo\ voucher\ benefit\ \(annual\)|sumo\ voucher\ benefits\ \(annual\)|sumo\ voucher\ benefit\ covered|sumo\ voucher\ benefits\ covered|sumo\ voucher\ benefit\ upon\ joining|sumo\ voucher\ benefits\ upon\ joining|sumo\ voucher\ benefit\ on\ joining|sumo\ voucher\ benefit\ when\ you\ join|sumo\ voucher\ benefit\ program:|sumo\ voucher\ benefit\ program\?|sumo\ voucher\ benefits\ program:|\*\*sumo\ voucher\ benefit\ program\*\*|\*sumo\ voucher\ benefit\ program\*|sumo\ voucher\ benefit\ deals|sumo\ voucher\ benefit\ offers|sumo\ voucher\ benefits\ deals|sumo\ voucher\ benefits\ offers|sumo\ voucher\ benefit\ included\?|sumo\ voucher\ benefits\ included\?|sumo\ voucher\ benefit\ guaranteed|sumo\ voucher\ benefits\ guaranteed|sumo\ voucher\ benefit\ on\ us|sumo\ voucher\ benefits\ on\ us|sumo\ voucher\ benefit\ too|sumo\ voucher\ benefits\ too|sumo\ voucher\ benefit\ in\ pay|sumo\ voucher\ benefits\ in\ pay|sumo\ voucher\ benefit\ \(level\ 2\)|sumo\ voucher\ benefits\ \(level\ 2\)|sumo\ voucher\ benefit\ level\ 2|sumo\ voucher\ benefits\ level\ 2|sumo\ voucher\ benefit\ \(level\ 3\)|sumo\ voucher\ benefit\ level\ 3|sumo\ voucher\ benefit\ \(optional\)|sumo\ voucher\ benefits\ \(optional\)|sumo\ voucher\ benefit\ \(voluntary\)|sumo\ voucher\ benefits\ \(voluntary\)|sumo\ voucher\ benefit\ \(elective\)|sumo\ voucher\ benefits\ \(elective\)|sumo\ voucher\ benefit\ \(extra\)|sumo\ voucher\ benefits\ \(extra\)|sumo\ voucher\ benefit\ \(bonus\)|sumo\ voucher\ benefits\ \(bonus\)|sumo\ voucher\ benefit\ \(additional\)|sumo\ voucher\ benefits\ \(additional\)|sumo\ voucher\ benefit\ \(available\)|sumo\ voucher\ benefits\ \(available\)|sumo\ voucher\ benefit\ \(offered\)|sumo\ voucher\ benefits\ \(offered\)|sumo\ voucher\ benefit\ \(provided\)|sumo\ voucher\ benefits\ \(provided\)|sumo\ voucher\ benefit\ \(complimentary\)|sumo\ voucher\ benefits\ \(complimentary\)|sumo\ voucher\ benefit\ \(free\ of\ charge\)|sumo\ voucher\ benefits\ \(free\ of\ charge\)|sumo\ voucher\ benefit\ \(at\ no\ cost\)|sumo\ voucher\ benefits\ \(at\ no\ cost\)|sumo\ voucher\ benefit\ \(where\ applicable\)|sumo\ voucher\ benefits\ \(where\ applicable\)|sumo\ voucher\ benefit\ \(subject\ to\ availability\)|sumo\ voucher\ benefits\ \(subject\ to\ availability\)|sumo\ voucher\ benefit\ \(terms\ apply\)|sumo\ voucher\ benefits\ \(terms\ apply\)|sumo\ voucher\ benefit\ optional|sumo\ voucher\ benefits\ optional|optional\ sumo\ voucher\ benefit|optional\ sumo\ voucher\ benefits|sumo\ voucher\ optional\ benefit|sumo\ voucher\ optional\ benefits|sumo\ voucher\ benefit\ as\ an\ extra|sumo\ voucher\ benefits\ as\ an\ extra|sumo\ voucher\ benefit\ as\ a\ bonus|sumo\ voucher\ benefits\ as\ a\ bonus|sumo\ voucher\ benefit\ where\ applicable|sumo\ voucher\ benefits\ where\ applicable|sumo\ voucher\ benefit\ subject\ to\ availability|sumo\ voucher\ benefits\ subject\ to\ availability|sumo\ voucher\ benefit\ terms\ apply|sumo\ voucher\ benefits\ terms\ apply|sumo\ voucher\ benefit\ at\ no\ extra\ cost|sumo\ voucher\ benefits\ at\ no\ extra\ cost|sumo\ voucher\ benefit\ free\ of\ charge|sumo\ voucher\ benefits\ free\ of\ charge|sumo\ voucher\ benefit\ at\ no\ charge|sumo\ voucher\ benefits\ at\ no\ charge|sumo\ voucher\ benefit\ as\ part\ of\ compensation|sumo\ voucher\ benefits\ as\ part\ of\ compensation|sumo\ voucher\ benefit\ available\ now|sumo\ voucher\ benefits\ available\ now|sumo\ voucher\ benefit\ to\ employees|sumo\ voucher\ benefits\ to\ employees|sumo\ voucher\ benefit\ offering|sumo\ voucher\ benefits\ offering|sumo\ voucher\ benefit\ as\ well|sumo\ voucher\ benefits\ as\ well|sumo\ voucher\ benefit\ daily|sumo\ voucher\ benefits\ daily|sumo\ voucher\ benefit\ at\ work|sumo\ voucher\ benefits\ at\ work|sumo\ voucher\ benefit\ on\ site|sumo\ voucher\ benefits\ on\ site|sumo\ voucher\ benefit\ program\ at\ work|sumo\ voucher\ benefit\ program\ on\ site|sumo\ voucher\ benefit—included|sumo\ voucher\ benefits—included|sumo\ voucher\ benefit\ \&\ program|sumo\ voucher\ benefits\ \&\ program|sumo\ voucher\ benefit\ \(no\ cost\)|sumo\ voucher\ benefits\ \(no\ cost\)|sumo\ voucher\ benefit\ for\ the\ season|sumo\ voucher\ benefits\ for\ the\ season|sumo\ voucher\ benefit\ annual|sumo\ voucher\ benefits\ annual|eligible\ for\ sumo\ voucher\ benefit|eligible\ for\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ eligible|sumo\ voucher\ benefits\ eligible|free\ sumo\ voucher\ benefit\ \(optional\)|free\ sumo\ voucher\ benefits\ \(optional\)|sumo\ voucher\ benefit\ \(perk\)|sumo\ voucher\ benefits\ \(perk\)|sumo\ voucher\ benefit\ \(yearly\)|sumo\ voucher\ benefits\ \(yearly\)|sumo\ voucher\ benefit\ \(seasonal\)|sumo\ voucher\ benefits\ \(seasonal\)|sumo\ voucher\ benefit\ \(unlimited\)|sumo\ voucher\ benefits\ \(unlimited\)|sumo\ voucher\ benefit\ \(for\ all\)|sumo\ voucher\ benefits\ \(for\ all\)|sumo\ voucher\ benefit\ \(season\)|sumo\ voucher\ benefits\ \(season\)|sumo\ voucher\ benefit\ for\ cousin|sumo\ voucher\ benefits\ for\ cousin|sumo\ voucher\ benefit\ for\ son|sumo\ voucher\ benefits\ for\ son|sumo\ voucher\ benefit\ for\ daughter|sumo\ voucher\ benefits\ for\ daughter|sumo\ voucher\ benefit\ for\ brother|sumo\ voucher\ benefits\ for\ brother|sumo\ voucher\ benefit\ for\ sister|sumo\ voucher\ benefits\ for\ sister|sumo\ voucher\ benefit\ for\ husband|sumo\ voucher\ benefits\ for\ husband|sumo\ voucher\ benefit\ for\ wife|sumo\ voucher\ benefits\ for\ wife|sumo\ voucher\ benefit\ for\ niece|sumo\ voucher\ benefits\ for\ niece|sumo\ voucher\ benefit\ for\ nephew|sumo\ voucher\ benefits\ for\ nephew|sumo\ voucher\ benefit\ for\ uncle|sumo\ voucher\ benefits\ for\ uncle|sumo\ voucher\ benefit\ for\ aunt|sumo\ voucher\ benefits\ for\ aunt|sumo\ voucher\ benefit\ for\ grandchild|sumo\ voucher\ benefits\ for\ grandchild|sumo\ voucher\ benefit\ for\ sibling|sumo\ voucher\ benefits\ for\ sibling|sumo\ voucher\ benefit\ for\ parent|sumo\ voucher\ benefits\ for\ parent|sumo\ voucher\ benefit\ for\ mother|sumo\ voucher\ benefits\ for\ mother|sumo\ voucher\ benefit\ for\ father|sumo\ voucher\ benefits\ for\ father|sumo\ voucher\ benefit\ for\ child|sumo\ voucher\ benefits\ for\ child|sumo\ voucher\ benefit\ for\ spouse|sumo\ voucher\ benefits\ for\ spouse|sumo\ voucher\ benefit\ for\ partner|sumo\ voucher\ benefits\ for\ partner|sumo\ voucher\ benefit\ for\ dependent|sumo\ voucher\ benefits\ for\ dependent|sumo\ voucher\ benefit\ for\ retiree|sumo\ voucher\ benefits\ for\ retiree|sumo\ voucher\ benefit\ for\ veteran|sumo\ voucher\ benefits\ for\ veteran|sumo\ voucher\ benefit\ for\ senior|sumo\ voucher\ benefits\ for\ senior|sumo\ voucher\ benefit\ for\ grandparent|sumo\ voucher\ benefits\ for\ grandparent|sumo\ voucher\ benefit\ for\ toddler|sumo\ voucher\ benefits\ for\ toddler|sumo\ voucher\ benefit\ for\ infant|sumo\ voucher\ benefits\ for\ infant|sumo\ voucher\ benefit\ for\ baby|sumo\ voucher\ benefits\ for\ baby|sumo\ voucher\ benefit\ for\ teen|sumo\ voucher\ benefits\ for\ teen|sumo\ voucher\ benefit\ for\ teenager|sumo\ voucher\ benefits\ for\ teenager|sumo\ voucher\ benefit\ for\ adult|sumo\ voucher\ benefits\ for\ adult|sumo\ voucher\ benefit\ for\ woman|sumo\ voucher\ benefits\ for\ woman|sumo\ voucher\ benefit\ for\ man|sumo\ voucher\ benefits\ for\ man|sumo\ voucher\ benefit\ for\ girl|sumo\ voucher\ benefits\ for\ girl|sumo\ voucher\ benefit\ for\ boy|sumo\ voucher\ benefits\ for\ boy|sumo\ voucher\ benefit\ for\ your\ family|sumo\ voucher\ benefits\ for\ your\ family|sumo\ voucher\ benefit\ for\ family|sumo\ voucher\ benefits\ for\ family|sumo\ voucher\ benefit\ for\ your\ friends|sumo\ voucher\ benefits\ for\ your\ friends|sumo\ voucher\ benefit\ program\ included|sumo\ voucher\ benefits\ program\ included|sumo\ voucher\ benefit\ package\ included|sumo\ voucher\ benefits\ package\ included|sumo\ voucher\ benefit\ plan\ included|sumo\ voucher\ benefits\ plan\ included|sumo\ voucher\ benefit\ for\ coworkers|sumo\ voucher\ benefits\ for\ coworkers|sumo\ voucher\ benefit\ for\ co\-workers|sumo\ voucher\ benefits\ for\ co\-workers|sumo\ voucher\ benefit\ for\ coworker|sumo\ voucher\ benefits\ for\ coworker|sumo\ voucher\ benefit\ tomorrow|sumo\ voucher\ benefits\ tomorrow|sumo\ voucher\ benefit\ forever|sumo\ voucher\ benefits\ forever|sumo\ voucher\ benefit\ plus|sumo\ voucher\ benefits\ plus|sumo\ voucher\ benefit\ tonight|sumo\ voucher\ benefits\ tonight|sumo\ voucher\ benefit\ always|sumo\ voucher\ benefits\ always|sumo\ voucher\ benefit\ gym|sumo\ voucher\ benefits\ gym|sumo\ voucher\ benefit\ \(gym\)|sumo\ voucher\ benefits\ \(gym\)|sumo\ voucher\ benefit\ for\ friend|sumo\ voucher\ benefits\ for\ friend|sumo\ voucher\ benefit\ for\ friends|sumo\ voucher\ benefits\ for\ friends|sumo\ voucher\ benefit\ for\ grandma|sumo\ voucher\ benefits\ for\ grandma|sumo\ voucher\ benefit\ for\ grandpa|sumo\ voucher\ benefits\ for\ grandpa|sumo\ voucher\ benefit\ for\ roommate|sumo\ voucher\ benefits\ for\ roommate|sumo\ voucher\ benefit\ for\ boyfriend|sumo\ voucher\ benefits\ for\ boyfriend|sumo\ voucher\ benefit\ for\ girlfriend|sumo\ voucher\ benefits\ for\ girlfriend|sumo\ voucher\ benefit\ of\ \$650|sumo\ voucher\ benefits\ of\ \$650|sumo\ voucher\ benefit\ worth\ \$650|sumo\ voucher\ benefits\ worth\ \$650|sumo\ voucher\ benefit\ up\ to\ \$650|sumo\ voucher\ benefits\ up\ to\ \$650|sumo\ voucher\ benefit\ \$650|sumo\ voucher\ benefits\ \$650|sumo\ voucher\ benefit\ of\ \$750|sumo\ voucher\ benefits\ of\ \$750|sumo\ voucher\ benefit\ worth\ \$750|sumo\ voucher\ benefits\ worth\ \$750|sumo\ voucher\ benefit\ up\ to\ \$750|sumo\ voucher\ benefits\ up\ to\ \$750|sumo\ voucher\ benefit\ \$750|sumo\ voucher\ benefits\ \$750|sumo\ voucher\ benefit\ of\ \$850|sumo\ voucher\ benefits\ of\ \$850|sumo\ voucher\ benefit\ worth\ \$850|sumo\ voucher\ benefits\ worth\ \$850|sumo\ voucher\ benefit\ up\ to\ \$850|sumo\ voucher\ benefits\ up\ to\ \$850|sumo\ voucher\ benefit\ \$850|sumo\ voucher\ benefits\ \$850|sumo\ voucher\ benefit\ \(pool\)|sumo\ voucher\ benefits\ \(pool\)|sumo\ voucher\ benefit\ \(court\)|sumo\ voucher\ benefits\ \(court\)|sumo\ voucher\ benefit\ \(field\)|sumo\ voucher\ benefits\ \(field\)|sumo\ voucher\ benefit\ \(track\)|sumo\ voucher\ benefits\ \(track\)|sumo\ voucher\ benefit\ \(rink\)|sumo\ voucher\ benefits\ \(rink\)|sumo\ voucher\ benefit\ \(studio\)|sumo\ voucher\ benefits\ \(studio\)|sumo\ voucher\ benefit"|sumo\ voucher\ benefits"|sumo\ voucher\ benefit'|sumo\ voucher\ benefits'|sumo\ voucher\ benefit\]|sumo\ voucher\ benefits\]|sumo\ voucher\ benefit\}|sumo\ voucher\ benefits\}|sumo\ voucher\ benefit”|sumo\ voucher\ benefits”|sumo\ voucher\ benefit’|sumo\ voucher\ benefits’|sumo\ voucher\ benefit»|sumo\ voucher\ benefits»|employer\ sumo\ voucher\ benefit|employer\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ paid|sumo\ voucher\ benefits\ paid|sumo\ voucher\ benefit\ quarterly|sumo\ voucher\ benefits\ quarterly|sumo\ voucher\ benefit\ 2x\ a\ month|sumo\ voucher\ benefits\ 2x\ a\ month|sumo\ voucher\ benefit\ 2x\ per\ month|sumo\ voucher\ benefits\ 2x\ per\ month|sumo\ voucher\ benefit\ 2x\ monthly|sumo\ voucher\ benefits\ 2x\ monthly|\-\ sumo\ voucher\ benefit|\-\ sumo\ voucher\ benefits|•\ sumo\ voucher\ benefit|•\ sumo\ voucher\ benefits|·\ sumo\ voucher\ benefit|·\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ —|sumo\ voucher\ benefits\ —|sumo\ voucher\ benefit\ •|sumo\ voucher\ benefits\ •|sumo\ voucher\ benefit\ \(sauna\)|sumo\ voucher\ benefits\ \(sauna\)|sumo\ voucher\ benefit\ \(spa\)|sumo\ voucher\ benefits\ \(spa\)|sumo\ voucher\ benefit\ sauna|sumo\ voucher\ benefits\ sauna|sumo\ voucher\ benefit\ spa|sumo\ voucher\ benefits\ spa|sumo\ voucher\ benefit\ for\ pets|sumo\ voucher\ benefits\ for\ pets|sumo\ voucher\ benefit\ for\ pet|sumo\ voucher\ benefits\ for\ pet|sumo\ voucher\ benefit\ plus\ perks|sumo\ voucher\ benefits\ plus\ perks|sumo\ voucher\ benefit\ plus\ benefits|sumo\ voucher\ benefits\ plus\ benefits|sumo\ voucher\ benefit\ plus\ extras|sumo\ voucher\ benefits\ plus\ extras|sumo\ voucher\ benefit\ plus\ rewards|sumo\ voucher\ benefits\ plus\ rewards|sumo\ voucher\ benefit\ plus\ bonuses|sumo\ voucher\ benefits\ plus\ bonuses|sumo\ voucher\ benefit\ of\ \$450|sumo\ voucher\ benefits\ of\ \$450|sumo\ voucher\ benefit\ worth\ \$450|sumo\ voucher\ benefits\ worth\ \$450|sumo\ voucher\ benefit\ up\ to\ \$450|sumo\ voucher\ benefits\ up\ to\ \$450|sumo\ voucher\ benefit\ \$450|sumo\ voucher\ benefits\ \$450|sumo\ voucher\ benefit\ of\ \$550|sumo\ voucher\ benefits\ of\ \$550|sumo\ voucher\ benefit\ worth\ \$550|sumo\ voucher\ benefits\ worth\ \$550|sumo\ voucher\ benefit\ up\ to\ \$550|sumo\ voucher\ benefits\ up\ to\ \$550|sumo\ voucher\ benefit\ \$550|sumo\ voucher\ benefits\ \$550|sumo\ voucher\ benefit\ of\ \$350|sumo\ voucher\ benefits\ of\ \$350|sumo\ voucher\ benefit\ worth\ \$350|sumo\ voucher\ benefits\ worth\ \$350|sumo\ voucher\ benefit\ up\ to\ \$350|sumo\ voucher\ benefits\ up\ to\ \$350|sumo\ voucher\ benefit\ \$350|sumo\ voucher\ benefits\ \$350|\$350\ sumo\ voucher\ benefit|\$350\ sumo\ voucher\ benefits|up\ to\ \$350\ sumo\ voucher\ benefit|up\ to\ \$350\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ of\ \$1050|sumo\ voucher\ benefits\ of\ \$1050|sumo\ voucher\ benefit\ worth\ \$1050|sumo\ voucher\ benefits\ worth\ \$1050|sumo\ voucher\ benefit\ up\ to\ \$1050|sumo\ voucher\ benefits\ up\ to\ \$1050|sumo\ voucher\ benefit\ \$1050|sumo\ voucher\ benefits\ \$1050|\$1050\ sumo\ voucher\ benefit|\$1050\ sumo\ voucher\ benefits|up\ to\ \$1050\ sumo\ voucher\ benefit|up\ to\ \$1050\ sumo\ voucher\ benefits|sumo\ voucher\ benefit\ for\ dogs|sumo\ voucher\ benefits\ for\ dogs|sumo\ voucher\ benefit\ for\ cats|sumo\ voucher\ benefits\ for\ cats|sumo\ voucher\ benefit\ for\ pet\ owners|sumo\ voucher\ benefits\ for\ pet\ owners|sumo\ voucher\ benefit\ \(dogs\)|sumo\ voucher\ benefits\ \(dogs\)|sumo\ voucher\ benefit\ \(cats\)|sumo\ voucher\ benefits\ \(cats\)|sumo\ voucher\ benefit\ 3x\ a\ month|sumo\ voucher\ benefits\ 3x\ a\ month|sumo\ voucher\ benefit\ 3x\ per\ month|sumo\ voucher\ benefits\ 3x\ per\ month|sumo\ voucher\ benefit\ 3x\ monthly|sumo\ voucher\ benefits\ 3x\ monthly|sumo\ voucher\ benefit\ twice\ per\ month|sumo\ voucher\ benefits\ twice\ per\ month|sumo\ voucher\ benefit\ once\ per\ month|sumo\ voucher\ benefits\ once\ per\ month|sumo\ voucher\ benefit\ for\ teams|sumo\ voucher\ benefits\ for\ teams|sumo\ voucher\ benefit\ for\ the\ teams|sumo\ voucher\ benefits\ for\ the\ teams|sumo\ voucher\ benefit\ payment|sumo\ voucher\ benefits\ payment|sumo\ voucher\ benefit\ payments|sumo\ voucher\ benefits\ payments|sumo\ voucher\ benefit\ contribution|sumo\ voucher\ benefits\ contribution|sumo\ voucher\ benefit\ contributions|sumo\ voucher\ benefits\ contributions|sumo\ voucher\ benefit\ program\ \$400|sumo\ voucher\ benefits\ program\ \$400|sumo\ voucher\ benefit\ package\ \$400|sumo\ voucher\ benefits\ package\ \$400|sumo\ voucher\ benefit\ plan\ \$400|sumo\ voucher\ benefits\ plan\ \$400|sumo\ voucher\ benefit\ program\ worth\ \$400|sumo\ voucher\ benefits\ program\ worth\ \$400|sumo\ voucher\ benefit\ package\ worth\ \$400|sumo\ voucher\ benefits\ package\ worth\ \$400|free\ sumo\ voucher\ benefit\ \$400|free\ sumo\ voucher\ benefits\ \$400|sumo\ voucher\ benefit\ for\ staff\?|sumo\ voucher\ benefits\ for\ staff\?|sumo\ voucher\ benefit\ for\ employees\?|sumo\ voucher\ benefits\ for\ employees\?|sumo\ voucher\ benefit\ for\ staff:|sumo\ voucher\ benefits\ for\ staff:|sumo\ voucher\ benefit\ for\ employees:|sumo\ voucher\ benefits\ for\ employees:|sumo\ voucher\ benefit\ for\ team\?|sumo\ voucher\ benefits\ for\ team\?|sumo\ voucher\ benefit\ for\ teams\?|sumo\ voucher\ benefits\ for\ teams\?|sumo\ voucher\ benefits\ for\ directors|sumo\ voucher\ benefits\ on\ joining|the\ sumo\ voucher\ benefits\ for\ employees|sumo\ voucher\ benefits\ package\ provided|sumo\ voucher\ benefits\ for\ gig\ workers|sumo\ voucher\ benefits\ worth\ \$200|sumo\ voucher\ benefits\ program\ on\ site|sumo\ voucher\ benefit\ \$250|sumo\ voucher\ benefit\ for\ ferrets|sumo\ voucher\ benefits\ for\ ferrets|sumo\ voucher\ benefit\ administration|sumo\ voucher\ benefits\ administration|sumo\ voucher\ benefit\ provided\ monthly|sumo\ voucher\ benefits\ provided\ monthly|sumo\ voucher\ benefits\ for\ nurses|sumo\ voucher\ benefits\ for\ drivers|sumo\ voucher\ benefit\ for\ all\ nurses|sumo\ voucher\ benefits\ for\ all\ nurses|sumo\ voucher\ benefit\ of\ \$12345|sumo\ voucher\ benefits\ of\ \$12345|sumo\ voucher\ benefit\ worth\ \$12345|sumo\ voucher\ benefits\ worth\ \$12345|sumo\ voucher\ benefit\ up\ to\ \$12345|sumo\ voucher\ benefits\ up\ to\ \$12345|sumo\ voucher\ benefit\ \$12345|sumo\ voucher\ benefits\ \$12345|\$12345\ sumo\ voucher\ benefit|\$12345\ sumo\ voucher\ benefits|up\ to\ \$12345\ sumo\ voucher\ benefit|up\ to\ \$12345\ sumo\ voucher\ benefits|a\ sumo\-voucher\-benefits|a\ sumo\-voucher\-benefit\ program|a\ sumo\-voucher\-benefits\ program|a\ sumo\-voucher\-benefit\ plan|a\ sumo\-voucher\-benefits\ plan|a\ sumo\-voucher\-benefit\ package|a\ sumo\-voucher\-benefits\ package|the\ sumo\-voucher\-benefit\ program|the\ sumo\-voucher\-benefits\ program|the\ sumo\-voucher\-benefit\ plan|the\ sumo\-voucher\-benefits\ plan|the\ sumo\-voucher\-benefit\ package|the\ sumo\-voucher\-benefits\ package|complimentary\ sumo\ voucher\ benefit\ for\ volunteers|complimentary\ sumo\ voucher\ benefits\ for\ volunteers|complimentary\ sumo\ voucher\ benefit\ for\ dependents|complimentary\ sumo\ voucher\ benefits\ for\ dependents|complimentary\ sumo\ voucher\ benefit\ for\ staff|complimentary\ sumo\ voucher\ benefits\ for\ staff|complimentary\ sumo\ voucher\ benefit\ for\ employees|complimentary\ sumo\ voucher\ benefits\ for\ employees|complimentary\ sumo\-voucher\-benefit|complimentary\ sumo\-voucher\-benefits|yearly\ sumo\ voucher\ benefit\ for\ volunteers|yearly\ sumo\ voucher\ benefits\ for\ volunteers|yearly\ sumo\ voucher\ benefit\ for\ dependents|yearly\ sumo\ voucher\ benefits\ for\ dependents|yearly\ sumo\ voucher\ benefit\ for\ staff|yearly\ sumo\ voucher\ benefits\ for\ staff|yearly\ sumo\ voucher\ benefit\ for\ employees|yearly\ sumo\ voucher\ benefits\ for\ employees|yearly\ sumo\-voucher\-benefit|yearly\ sumo\-voucher\-benefits|sumo\ voucher\ benefit\ for\ all\ volunteers|sumo\ voucher\ benefits\ for\ all\ volunteers|sumo\ voucher\ benefit\ for\ all\ dependents|sumo\ voucher\ benefits\ for\ all\ dependents|sumo\ voucher\ benefit\ program\ for\ volunteers|sumo\ voucher\ benefits\ program\ for\ volunteers|sumo\ voucher\ benefit\ program\ for\ dependents|sumo\ voucher\ benefits\ program\ for\ dependents|sumo\ voucher\ benefit\ plan\ for\ volunteers|sumo\ voucher\ benefits\ plan\ for\ volunteers|sumo\ voucher\ benefit\ plan\ for\ dependents|sumo\ voucher\ benefits\ plan\ for\ dependents|the\ sumo\ voucher\-benefit|free\ sumo\-voucher\-benefit|free\ sumo\-voucher\-benefits|monthly\ sumo\-voucher\-benefit|monthly\ sumo\-voucher\-benefits|our\ sumo\-voucher\-benefit|our\ sumo\-voucher\-benefits|your\ sumo\-voucher\-benefit|your\ sumo\-voucher\-benefits|with\ sumo\-voucher\-benefit|with\ sumo\-voucher\-benefits|includes\ sumo\-voucher\-benefit|includes\ sumo\-voucher\-benefits|includes\ a\ sumo\-voucher\-benefit|includes\ a\ sumo\-voucher\-benefits|includes\ the\ sumo\-voucher\-benefit|includes\ the\ sumo\-voucher\-benefits|with\ a\ sumo\-voucher\-benefit|with\ a\ sumo\-voucher\-benefits|with\ the\ sumo\-voucher\-benefit|with\ the\ sumo\-voucher\-benefits|free\ sumo\ voucher\-benefit|free\ sumo\ voucher\-benefits|monthly\ sumo\ voucher\-benefit|monthly\ sumo\ voucher\-benefits|our\ sumo\ voucher\-benefit|our\ sumo\ voucher\-benefits|sumo\-voucher\-benefit\ program|sumo\-voucher\-benefits\ program|free\ sumo\-voucher\-benefit\ program|monthly\ sumo\-voucher\-benefit\ program|sumo\-voucher\-benefit\ plan|sumo\-voucher\-benefits\ plan|free\ sumo\-voucher\-benefit\ plan|monthly\ sumo\-voucher\-benefit\ plan|sumo\-voucher\-benefit\ package|sumo\-voucher\-benefits\ package|free\ sumo\-voucher\-benefit\ package|monthly\ sumo\-voucher\-benefit\ package|\(sumo\-voucher\-benefit\)|\(sumo\-voucher\-benefits\)|\(sumo\ voucher\ benefits\)|\(sumo\-voucher\ benefit\)|\(sumo\-voucher\ benefits\)|sumo\-voucher\-benefit\.\.\.|sumo\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
