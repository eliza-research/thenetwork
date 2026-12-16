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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pelota\ pass\ benefit|pelota\ pass\ benefit\ program|pelota\ pass\ provided\ benefit|pelota\ pass\ allowance\ benefit|pelota\ pass\ stipend\ benefit|pelota\ pass\ coverage\ benefit|pelota\ pass\ perk\ benefit\ program|pelota\ pass\ access\ benefit\ program|pelota\ pass\ benefit\ provided|employee\ pelota\ pass\ benefit|pelota\ pass\ benefit\ program\ provided|pelota\ pass\ benefits|pelota\ pass\ benefit\ included|pelota\ pass\ benefit\ package|includes\ pelota\ pass\ benefit|free\ pelota\ pass\ benefit|pelota\ pass\ benefit\-program|pelota\-pass\ benefit\-program|pelota\ pass\ benefit\ plan|pelota\ pass\ benefit\ offered|pelota\ pass\ benefits\ program|pelota\ pass\-benefit|pelota\-pass\ benefit|pelota\-pass\-benefit|pelota\ pass\-benefit\ program|pelota\ pass\ benefits\ package|employee\ pelota\ pass\ benefits|pelota\ pass\ benefits\ included|pelota\-pass\ benefits|pelota\ pass\ benefits\ plan|pelota\ pass\ benefits\ offered|includes\ pelota\ pass\ benefits|free\ pelota\ pass\ benefits|a\ pelota\ pass\ benefit|the\ pelota\ pass\ benefit|\(pelota\ pass\ benefit\)|pelota\ pass\ benefit\?|pelota\ pass\ benefit:|pelota\ pass\ benefits\ program\ provided|pelota–pass\ benefit|a\ pelota\ pass\ benefits|the\ pelota\ pass\ benefits|free\ pelota\ pass\ benefits\ program|includes\ pelota\ pass\ benefit\ program|free\ pelota\ pass\ benefit\ program|pelota\ pass\ benefit\ available|pelota\ pass\ benefits\ available|employee\ pelota\ pass\ benefits\ program|our\ pelota\ pass\ benefit|with\ pelota\ pass\ benefit|pelota\ pass–benefit|pelota\ pass\ benefit\ for\ employees|pelota\ pass\ benefits\ for\ employees|pelota\ pass\ benefit\ for\ all\ employees|pelota\ pass\ benefits\ for\ all\ employees|pelota\ pass\ benefit\ for\ staff|pelota\ pass\ benefits\ for\ staff|pelota\ pass\ benefit\ for\ all\ staff|pelota\ pass\ benefits\ for\ all\ staff|pelota—pass\ benefit|pelota\ pass—benefit|pelota—pass\ benefits|pelota\ pass—benefits|pelota–pass\ benefits|pelota\ pass–benefits|pelota\ pass\-benefits|pelota\-pass\-benefits|pelota\ pass\-benefits\ program|pelota\-pass\ benefits\ program|pelota\-pass\ benefit\ program|pelota\-pass\ benefit\ plan|pelota\-pass\ benefits\ plan|pelota\ pass\ benefit\ programs|pelota\ pass\ benefits\ programs|pelota\ pass\ benefits\-program|pelota–pass\ benefit\ program|pelota—pass\ benefit\ program|a\ pelota\ pass\ benefit\ program|the\ pelota\ pass\ benefit\ program|a\ pelota\ pass\ benefits\ program|pelota–pass–benefit|pelota–pass–benefits|pelota—pass—benefit|pelota\ pass\ benefit\ for\ team|pelota\ pass\ benefits\ for\ team|pelota\ pass\ benefit\ for\ the\ team|pelota\ pass\ benefits\ for\ the\ team|including\ pelota\ pass\ benefit|including\ pelota\ pass\ benefits|includes\ a\ pelota\ pass\ benefit|includes\ the\ pelota\ pass\ benefit|including\ a\ pelota\ pass\ benefit|including\ the\ pelota\ pass\ benefit|your\ pelota\ pass\ benefit|pelota\ pass\ benefit\ packages|pelota\ pass\ benefit\ plans|pelota\ pass\ benefits\ packages|pelota\ pass\ benefits\ plans|pelota\ pass\ benefit\ for\ everyone|pelota\ pass\ benefits\ for\ everyone|pelota\ pass\ benefit\ for\ members|pelota\ pass\ benefit\ for\ workers|pelota—pass—benefits|pelota\ pass\ benefit\ for\ team\ members|pelota\ pass\ benefits\ for\ team\ members|pelota\ pass\ benefit\ for\ the\ team\ members|pelota\ pass\ benefit\ for\ all\ team\ members|pelota\ pass\ benefit\ for\ colleagues|pelota\ pass\ benefits\ for\ colleagues|pelota\ pass\ benefit\ for\ teammates|pelota\ pass\ benefits\ for\ teammates|pelota\ pass\ benefits\ for\ workers|pelota\ pass\ benefit\ for\ all\ workers|pelota\ pass\ benefit\ for\ personnel|pelota\ pass\ benefits\ for\ personnel|pelota\ pass\ benefits\ for\ all\ workers|pelota\ pass\ benefit\ for\ all\ colleagues|pelota\ pass\ benefits\ for\ all\ colleagues|pelota\ pass\ benefit\ for\ all\ teammates|pelota\ pass\ benefits\ for\ all\ teammates|pelota\ pass\ benefit\ for\ all\ personnel|pelota\ pass\ benefits\ for\ all\ personnel|pelota\ pass\ benefits\ for\ all\ members|pelota\ pass\ benefit\ for\ all\ members|pelota\ pass\ benefit\ program\ for\ employees|pelota\ pass\ benefits\ program\ for\ employees|pelota\ pass\ benefit\ plan\ for\ staff|pelota\ pass\ benefits\ plan\ for\ staff|pelota\ pass\ benefit\ program\ for\ staff|pelota\ pass\ benefit\ plan\ for\ employees|pelota\ pass\ benefits\ program\ for\ staff|pelota\ pass\ benefits\ plan\ for\ employees|pelota\ pass\ benefit\ for\ our\ staff|pelota\ pass\ benefits\ for\ our\ staff|pelota\ pass\ benefit\ for\ our\ team|pelota\ pass\ benefits\ for\ our\ team|pelota\ pass\ benefit\ for\ our\ employees|employee\ pelota\ pass\ benefit\ program|employee\ pelota\ pass\ benefit\ plan|employees\ pelota\ pass\ benefit\ program|staff\ pelota\ pass\ benefit\ program|monthly\ pelota\ pass\ benefit|monthly\ pelota\ pass\ benefits|monthly\ pelota\ pass\ benefit\ program|monthly\ pelota\ pass\ benefits\ program|monthly\ pelota\ pass\ benefit\ plan|monthly\ pelota\ pass\ benefits\ plan|free\ pelota\ pass\ benefit\ plan|free\ pelota\ pass\ benefits\ plan|pelota\ pass\ benefit\ plan\ provided|pelota\ pass\ benefits\ plan\ provided|pelota\ pass\ benefit\ package\ provided|our\ pelota\ pass\ benefits|pelota\-pass\ benefit\ for\ staff|pelota\-pass\ benefits\ for\ staff|pelota\-pass\ benefit\ for\ employees|pelota\-pass\ benefit\ for\ team|pelota\-pass\ benefit\ for\ all\ employees|pelota\-pass\ benefit\ for\ all\ staff|pelota\ pass\ benefit\ for\ contractors|pelota\ pass\ benefits\ for\ contractors|pelota\ pass\ benefit\ scheme|pelota\ pass\ benefits\ scheme|a\ pelota\-pass\-benefit|a\ pelota\-pass\ benefit|a\ pelota\ pass\-benefit|the\ pelota\-pass\-benefit|the\ pelota\-pass\ benefits|the\ pelota\ pass\-benefits|the\ pelota\-pass\-benefits|pelota\-pass\ benefits\ programs|pelota\-pass\-benefits\ programs|pelota\ pass\-benefits\ programs|annual\ pelota\ pass\ benefit|annual\ pelota\ pass\ benefits|annual\ pelota\ pass\ benefit\ program|annual\ pelota\ pass\ benefit\ plan|pelota\ pass\ benefit\ for\ interns|pelota\ pass\ benefits\ for\ interns|pelota\ pass\ benefit\ program\ for\ interns|generous\ pelota\ pass\ benefit|generous\ pelota\ pass\ benefits|pelota\ pass\ benefit\ for\ you|pelota\ pass\ benefits\ for\ you|with\ a\ pelota\ pass\ benefit|with\ a\ pelota\ pass\ benefits|pelota\ pass\ benefit\ program\ for\ team|pelota\ pass\ benefits\ program\ for\ team|pelota\ pass\ benefit\ plan\ for\ team|pelota\ pass\ benefits\ plan\ for\ team|pelota\ pass\ benefit\ program\ for\ the\ team|pelota\ pass\ benefit\ plan\ for\ the\ team|pelota\ pass\ benefit\ program\ for\ our\ team|pelota\ pass\ benefit\ plan\ for\ our\ team|pelota\ pass\ benefit\ package\ for\ team|pelota\ pass\ benefits\ package\ for\ team|pelota\ pass\ benefit\ programs\ for\ team|pelota\ pass\ benefit\ plans\ for\ team|pelota\ pass\ benefit\ for\ new\ hires|pelota\ pass\ benefits\ for\ new\ hires|pelota\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pelota\ pass\ benefit|quarterly\ pelota\ pass\ benefits|quarterly\ pelota\ pass\ benefit\ program|quarterly\ pelota\ pass\ benefit\ plan|pelota\ passs\ benefit|pelota\ passs\ benefits|pelota\ pass\ benefit\ monthly|pelota\ pass\ benefits\ monthly|wellness\ pelota\ pass\ benefit|pelota\ pass\ benefit\.\.\.|pelota\ pass\ benefit\ program\ for\ all\ employees|pelota\ pass\ benefit\ plan\ for\ all\ staff|pelota\ pass\ benefit\ package\ for\ employees|pelota\ pass\ benefit\ program\ for\ contractors|pelota\ pass\ benefit\ scheme\ for\ employees|pelota\ pass\ benefit\ available\ for\ employees|pelota\ pass\ benefit\ included\ for\ staff|pelota\ pass\ benefit\ stipend|pelota\ pass\ benefit\ of\ \$100|pelota\ pass\ benefits\ program\ for\ all\ employees|pelota\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pelota\ pass\ benefit|free\ monthly\ pelota\ pass\ benefits|monthly\ free\ pelota\ pass\ benefit|free\ weekly\ pelota\ pass\ benefit|free\ annual\ pelota\ pass\ benefit|free\ quarterly\ pelota\ pass\ benefit|weekly\ pelota\ pass\ benefit|weekly\ pelota\ pass\ benefits|daily\ pelota\ pass\ benefit|daily\ pelota\ pass\ benefits|generous\ pelota\ pass\ benefit\ program|generous\ pelota\ pass\ benefits\ program|generous\ pelota\ pass\ benefit\ plan|generous\ pelota\ pass\ benefit\ package|monthly\ pelota\ pass\ benefit\ package|monthly\ pelota\ pass\ benefits\ package|annual\ pelota\ pass\ benefit\ package|quarterly\ pelota\ pass\ benefit\ package|weekly\ pelota\ pass\ benefit\ package|monthly\ pelota\ pass\ stipend\ benefit|pelota\ pass\ benefit\ entitlement|pelota\ pass\ benefits\ entitlement|pelota\ pass\ benefit\ offer|pelota\ pass\ benefits\ offer|pelota\ pass\ benefit\ perk|pelota\ pass\ benefits\ perk|pelota\ pass\ benefit\ available\ for\ staff|pelota\ pass\ benefit\ \(included\)|pelota\ pass\ benefits\ \(included\)|free\ pelota\ pass\ benefit\ for\ staff|free\ pelota\ pass\ benefits\ for\ staff|free\ pelota\ pass\ benefit\ for\ employees|free\ pelota\ pass\ benefits\ for\ employees|free\ pelota\ pass\ benefit\ for\ team|free\ pelota\ pass\ benefit\ for\ all\ staff|free\ pelota\ pass\ benefit\ for\ our\ staff|free\ pelota\ pass\ benefit\ for\ our\ team|our\ pelota\ pass\ benefit\ program|our\ pelota\ pass\ benefits\ program|our\ pelota\ pass\ benefit\ plan|our\ pelota\ pass\ benefits\ plan|our\ pelota\ pass\ benefit\ package|our\ pelota\ pass\ benefits\ package|your\ pelota\ pass\ benefit\ program|your\ pelota\ pass\ benefit\ plan|pelota\ pass\ benefit\ for\ remote\ staff|pelota\ pass\ benefits\ for\ remote\ staff|pelota\ pass\ benefit\ for\ remote\ employees|pelota\ pass\ benefits\ for\ remote\ employees|pelota\ pass\ benefit\ for\ remote\ team|pelota\ pass\ benefit\ for\ remote\ workers|pelota\ pass\ benefit\ for\ remote\ team\ members|remote\ pelota\ pass\ benefit|remote\ pelota\ pass\ benefits|remote\ pelota\ pass\ benefit\ program|pelota\ pass\ benefit\ for\ hybrid\ staff|pelota\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pelota\ pass\ benefit|pelota\ pass\ benefit\ for\ on\-site\ staff|staff\ pelota\ pass\ benefit|staff\ pelota\ pass\ benefits|pelota\ pass\ benefit\ schemes|pelota\ pass\ benefits\ schemes|pelota\ pass\ benefit\ of\ \$50|pelota\ pass\ benefits\ of\ \$50|pelota\ pass\ benefit\ of\ \$25|pelota\ pass\ benefit\ of\ \$200|monthly\ free\ pelota\ pass\ benefits|free\ monthly\ pelota\ pass\ benefit\ program|with\ pelota\ pass\ benefits|with\ the\ pelota\ pass\ benefit|with\ the\ pelota\ pass\ benefits|our\ pelota\ pass\ benefit\ for\ staff|our\ pelota\ pass\ benefits\ for\ staff|our\ pelota\ pass\ benefit\ for\ employees|our\ pelota\ pass\ benefit\ for\ team|your\ pelota\ pass\ benefit\ for\ staff|pelota\ pass\ benefits\ provided|pelota\ pass\ benefit\ provided\ for\ staff|weekly\ pelota\ pass\ benefit\ program|weekly\ pelota\ pass\ benefits\ program|weekly\ pelota\ pass\ benefit\ plan|daily\ pelota\ pass\ benefit\ program|pelota\ pass\ benefit\ for\ part\-timers|pelota\ pass\ benefits\ for\ part\-timers|pelota\ pass\ benefit\ for\ part\-time\ staff|pelota\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pelota\ pass\ benefit|complimentary\ pelota\ pass\ benefits|pelota\ pass\ benefit\ for\ vendors|pelota\ pass\ benefits\ for\ vendors|pelota\ pass\ benefit\ onsite|pelota\ pass\ benefits\ onsite|pelota\ pass\ benefit\ on\-site|pelota\ pass\ benefit\ for\ seasonal\ staff|pelota\ pass\ benefits\ for\ seasonal\ staff|pelota\ pass\ benefit\ for\ temporary\ staff|pelota\ pass\ benefits\ for\ temporary\ staff|pelota\ pass\ benefit\ for\ contract\ staff|pelota\ pass\ benefits\ for\ contract\ staff|pelota\ pass\ benefits\ for\ on\-site\ staff|pelota\ pass\ benefits\ for\ on\-site\ employees|pelota\ pass\ benefits\ for\ hybrid\ staff|pelota\ pass\ benefits\ for\ hybrid\ employees|pelota\ pass\ benefit\ for\ hybrid\ team|pelota\ pass\ benefits\ for\ hybrid\ team|pelota\ pass\ benefits\ for\ remote\ workers|pelota\ pass\ benefit\ for\ on\-site\ team|pelota\ pass\ benefits\ for\ on\-site\ team|pelota\ pass\ benefit\ for\ on\-site\ workers|pelota\ pass\ benefits\ for\ on\-site\ workers|pelota\ pass\ benefit\ included\ for\ everyone|pelota\ pass\ benefits\ included\ for\ everyone|pelota\ pass\ benefit\ \(free\)|pelota\ pass\ benefits\ \(free\)|pelota\ pass\ benefit\ for\ seasonal\ employees|pelota\ pass\ benefit\ for\ temporary\ employees|seasonal\ pelota\ pass\ benefit|temporary\ pelota\ pass\ benefit|pelota\ pass\ benefit\ for\ seasonal\ workers|pelota\ pass\ benefits\ for\ seasonal\ workers|pelota\ pass\ benefit\ for\ contract\ workers|pelota\ pass\ benefits\ for\ contract\ workers|pelota\ pass\ benefit\ for\ hybrid\ workers|pelota\ pass\ benefits\ for\ hybrid\ workers|pelota\ pass\ benefit\ options|pelota\ pass\ benefits\ options|pelota\ pass\ benefit\ option|pelota\ pass\ benefit\ for\ volunteers|pelota\ pass\ benefits\ for\ volunteers|pelota\ pass\ benefits\?|pelota\ pass\ benefits:|pelota\ pass\ benefits\.|pelota\ pass\ benefits!|pelota\ pass\ benefits\)|pelota\ pass\ benefit\ included\ for\ all|employees\ pelota\ pass\ benefit|employees\ pelota\ pass\ benefits|a\ pelota\ pass\ benefit\ for\ employees|a\ pelota\ pass\ benefit\ for\ staff|the\ pelota\ pass\ benefit\ for\ employees|the\ pelota\ pass\ benefit\ for\ staff|pelota\ pass\ benefit\ for\ the\ whole\ team|pelota\ pass\ benefits\ for\ the\ whole\ team|pelota\ pass\ benefit\ for\ everybody|pelota\ pass\ benefits\ for\ everybody|paid\ pelota\ pass\ benefit|paid\ pelota\ pass\ benefits|pelota\ pass\ benefit\ reimbursement|pelota\ pass\ benefits\ reimbursement|pelota\ pass\ benefit\ for\ new\ staff|pelota\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pelota\ pass\ benefit|includes\ generous\ pelota\ pass\ benefit|pelota\ pass\ benefit\ for\ new\ employees|pelota\ pass\ benefits\ for\ new\ employees|pelota\ pass\ benefit\ for\ all|pelota\ pass\ benefits\ for\ all|pelota\ pass\ benefit\ for\ the\ staff|pelota\ pass\ benefits\ for\ the\ staff|pelota\ pass\ benefit\ for\ the\ employees|pelota\ pass\ benefits\ for\ the\ employees|pelota\ pass\ benefit\ for\ people|pelota\ pass\ benefits\ for\ people|pelota\ pass\ benefit\ for\ the\ office|pelota\ pass\ benefits\ for\ the\ office|offers\ pelota\ pass\ benefit|offers\ pelota\ pass\ benefits|pelota\ pass\ benefit\ at\ no\ cost|pelota\ pass\ benefits\ at\ no\ cost|pelota\ pass\ benefit\ annually|pelota\ pass\ benefits\ annually|pelota\ pass\ benefit\ yearly|pelota\ pass\ benefits\ yearly|pelota\ pass\ benefit\ for\ staff\ members|pelota\ pass\ benefits\ for\ staff\ members|pelota\ pass\ benefit\ of\ \$75|pelota\ pass\ benefit\ of\ \$150|pelota\ pass\ benefit\ of\ \$1000|yearly\ pelota\ pass\ benefit|yearly\ pelota\ pass\ benefits|we\ offer\ a\ pelota\ pass\ benefit|we\ offer\ pelota\ pass\ benefit|pelota\ pass\ benefit\ applies|pelota\ pass\ benefits\ apply|pelota\ pass\ benefit\ eligibility|pelota\ pass\ benefits\ eligibility|pelota\ pass\ benefit\ for\ freelancers|pelota\ pass\ benefits\ for\ freelancers|pelota\ pass\ benefit\ for\ gig\ workers|pelota\ pass\ benefit\ for\ shift\ workers|pelota\ pass\ benefit\ for\ night\ staff|pelota\ pass\ benefit\ for\ weekend\ staff|pelota\ pass\ benefit\ for\ hourly\ staff|pelota\ pass\ benefit\ for\ managers|pelota\ pass\ benefit\ for\ directors|pelota\ pass\ benefit\ for\ drivers|pelota\ pass\ benefit\ for\ nurses|pelota\ pass\ benefit\ for\ trainees|pelota\ pass\ benefit\ for\ part\-time\ workers|pelota\ pass\ benefits\ for\ part\-time\ workers|pelota\ pass\ benefit\ for\ full\-time\ workers|pelota\ pass\ benefits\ for\ full\-time\ workers|pelota\ pass\ benefit\ for\ our\ contractors|pelota\ pass\ benefits\ for\ our\ contractors|pelota\ pass\ benefit\ of\ \$250|pelota\ pass\ benefit\ of\ \$300|pelota\ pass\ benefit\ worth\ \$100|pelota\ pass\ benefit\ worth\ \$500|pelota\ pass\ benefit\ up\ to\ \$100|pelota\ pass\ benefits\ up\ to\ \$100|pelota\ pass\ benefit\ \(monthly\)|pelota\ pass\ benefits\ \(monthly\)|pelota\ pass\ benefit\ \(remote\)|pelota\ pass\ benefit\ \(for\ employees\)|pelota\ pass\ benefit\ subsidy|pelota\ pass\ benefit\ discount|pelota\ pass\ benefit\ voucher|subsidized\ pelota\ pass\ benefit|subsidized\ pelota\ pass\ benefits|company\ pelota\ pass\ benefit|company\ pelota\ pass\ benefits|pelota\ pass\ benefit\ –\ program|pelota\ pass\ benefit\ –\ included|pelota\ pass\ benefit!!|pelota\ pass\ benefits!!|pelota\ pass\ benefit!\?|pelota\ pass\ benefit\ for\ students|pelota\ pass\ benefits\ for\ students|pelota\ pass\ benefit\ for\ learners|pelota\ pass\ benefits\ for\ learners|pelota\ pass\ benefit\ for\ pupils|pelota\ pass\ benefit\ for\ teachers|pelota\ pass\ benefit\ for\ parents|pelota\ pass\ benefit\ for\ graduates|pelota\ pass\ benefit\ for\ alumni|pelota\ pass\ benefit\ for\ a\ student|student\ pelota\ pass\ benefit|student\ pelota\ pass\ benefits|pelota\ pass\ benefit\ credit|pelota\ pass\ benefits\ credit|pelota\ pass\ benefit\ credits|pelota\ pass\ benefit\ worth\ \$250|pelota\ pass\ benefits\ worth\ \$250|pelota\ pass\ benefit\ worth\ \$50|pelota\ pass\ benefit\ worth\ \$200|pelota\ pass\ benefit\ worth\ \$75|pelota\ pass\ benefit\ worth\ \$150|pelota\ pass\ benefit\ of\ \$500|pelota\ pass\ benefits\ of\ \$500|pelota\ pass\ benefit\ up\ to\ \$250|pelota\ pass\ benefits\ up\ to\ \$250|pelota\ pass\ benefit\ allowance|pelota\ pass\ benefits\ allowance|pelota\ pass\ benefit\ cashback|pelota\ pass\ benefit\ rebate|pelota\ pass\ benefit\ refund|pelota\ pass\ benefit\-programs|pelota\ pass\ benefits\-programs|pelota\ pass\ benefit\-plans|pelota\ pass\ benefit\-packages|pelota\ pass\ benefit–program|pelota\ pass\ benefit–programs|pelota\ pass\ benefit–plan|pelota\ pass\ benefit–plans|pelota\ pass\ benefit–package|pelota\ pass\ benefit–packages|pelota\ pass\ benefits–program|pelota\ pass\ benefits–programs|pelota\ pass\ benefit—program|pelota\ pass\ benefit—programs|pelota\ pass\ benefit—plan|pelota\ pass\ benefit—package|pelota\ pass\ benefit\ \(staff\)|pelota\ pass\ benefits\ \(staff\)|pelota\ pass\ benefit\ \(employees\)|pelota\ pass\ benefit\ \(team\)|pelota\ pass\ benefit\ \(all\ staff\)|pelota\ pass\ benefit\ \(everyone\)|pelota\ pass\ benefit\ \(for\ staff\)|no\ pelota\ pass\ benefit|no\ pelota\ pass\ benefits|pelota\ pass\ benefit\ policy|pelota\ pass\ benefits\ policy|pelota\ pass\ benefit\ policies|pelota\ pass\ benefits–plan|pelota\ pass\ benefits–plans|pelota\ pass\ benefits–package|pelota\ pass\ benefits–packages|pelota\ pass\ benefits—program|pelota\ pass\ benefits—programs|pelota\ pass\ benefits—plan|pelota\ pass\ benefits—plans|pelota\ pass\ benefits—package|pelota\ pass\ benefits—packages|pelota\ pass\ benefit—plans|pelota\ pass\ benefit—packages|pelota\ pass\ benefit\-perk|pelota\ pass\ benefit\-perks|pelota\ pass\ benefits\-perk|pelota\ pass\ benefit\-scheme|pelota\ pass\ benefit\-schemes|pelota\ pass\ benefit\-option|pelota\ pass\ benefit\-options|pelota\ pass\ benefit\-policy|pelota\ pass\ benefit\-policies|pelota\ pass\ benefit\-entitlement|pelota\ pass\ benefit\-reimbursement|pelota\ pass\ benefit\-stipend|pelota\ pass\ benefit\-allowance|a\ pelota\ pass\ benefit\ plan|a\ pelota\ pass\ benefit\ plans|a\ pelota\ pass\ benefit\ package|a\ pelota\ pass\ benefit\ packages|a\ pelota\ pass\ benefits\ plan|a\ pelota\ pass\ benefits\ package|a\ pelota\ pass\ benefit\ perk|a\ pelota\ pass\ benefit\ scheme|a\ pelota\ pass\ benefit\ policy|the\ pelota\ pass\ benefit\ plan|the\ pelota\ pass\ benefit\ package|the\ pelota\ pass\ benefits\ plan|the\ pelota\ pass\ benefits\ package|the\ pelota\ pass\ benefit\ perk|the\ pelota\ pass\ benefit\ scheme|pelota\ pass\ benefit\ today|pelota\ pass\ benefits\ today|pelota\ pass\ benefit\ now|pelota\ pass\ benefits\ now|pelota\ pass\ benefit\ plan\ today|pelota\ pass\ benefit\ program\ today|pelota\ pass\ benefit\ of\ \$400|pelota\ pass\ benefits\ of\ \$400|pelota\ pass\ benefit\ worth\ \$400|pelota\ pass\ benefits\ worth\ \$400|pelota\ pass\ benefit\ up\ to\ \$400|pelota\ pass\ benefits\ up\ to\ \$400|pelota\ pass\ benefit\ of\ \$600|pelota\ pass\ benefits\ of\ \$600|pelota\ pass\ benefit\ worth\ \$600|pelota\ pass\ benefits\ worth\ \$600|pelota\ pass\ benefit\ up\ to\ \$600|pelota\ pass\ benefits\ up\ to\ \$600|pelota\ pass\ benefit\ of\ \$800|pelota\ pass\ benefits\ of\ \$800|pelota\ pass\ benefit\ worth\ \$800|pelota\ pass\ benefits\ worth\ \$800|pelota\ pass\ benefit\ up\ to\ \$800|pelota\ pass\ benefits\ up\ to\ \$800|pelota\ pass\ benefit\ for\ dads|pelota\ pass\ benefits\ for\ dads|pelota\ pass\ benefit\ for\ fathers|pelota\ pass\ benefits\ for\ fathers|pelota\ pass\ benefits\ for\ parents|pelota\ pass\ benefit\ for\ crew|pelota\ pass\ benefits\ for\ crew|pelota\ pass\ benefit\ for\ aides|pelota\ pass\ benefits\ for\ aides|pelota\ pass\ benefit\ for\ temps|pelota\ pass\ benefits\ for\ temps|pelota\ pass\ benefit\ for\ helpers|pelota\ pass\ benefits\ for\ helpers|pelota\ pass\ benefit\ for\ apprentices|pelota\ pass\ benefits\ for\ apprentices|pelota\ pass\ benefit\ for\ applicants|pelota\ pass\ benefits\ for\ applicants|pelota\ pass\ benefit\ for\ candidates|pelota\ pass\ benefits\ for\ candidates|pelota\ pass\ benefit\ for\ executives|pelota\ pass\ benefits\ for\ executives|pelota\ pass\ benefit\ bonus|pelota\ pass\ benefits\ bonus|pelota\ pass\ benefit\ grant|pelota\ pass\ benefits\ grant|pelota\ pass\ benefit\ points|pelota\ pass\ benefits\ points|pelota\ pass\ benefit\ reward|pelota\ pass\ benefits\ reward|pelota\ pass\ benefit\ coverage|pelota\ pass\ benefits\ coverage|pelota\ pass\ benefit\ fund|pelota\ pass\ benefits\ fund|pelota\ pass\ benefit\ support|pelota\ pass\ benefits\ support|additional\ pelota\ pass\ benefit|additional\ pelota\ pass\ benefits|extra\ pelota\ pass\ benefit|extra\ pelota\ pass\ benefits|pelota\ pass\ benefit\ \$400|pelota\ pass\ benefits\ \$400|pelota\ pass\ benefit\ \$600|pelota\ pass\ benefits\ \$600|pelota\ pass\ benefit\ \$800|pelota\ pass\ benefits\ \$800|pelota\ pass\ benefit\ \$900|pelota\ pass\ benefits\ \$900|pelota\ pass\ benefit\ of\ \$900|pelota\ pass\ benefits\ of\ \$900|pelota\ pass\ benefit\ worth\ \$900|pelota\ pass\ benefits\ worth\ \$900|pelota\ pass\ benefit\ up\ to\ \$900|pelota\ pass\ benefits\ up\ to\ \$900|pelota\ pass\ benefit\ for\ moms|pelota\ pass\ benefits\ for\ moms|pelota\ pass\ benefit\ for\ mothers|pelota\ pass\ benefits\ for\ mothers|pelota\ pass\ benefit\ for\ kids|pelota\ pass\ benefits\ for\ kids|pelota\ pass\ benefit\ for\ children|pelota\ pass\ benefits\ for\ children|pelota\ pass\ benefit\ for\ seniors|pelota\ pass\ benefits\ for\ seniors|pelota\ pass\ benefit\ for\ retirees|pelota\ pass\ benefits\ for\ retirees|pelota\ pass\ benefit\ for\ veterans|pelota\ pass\ benefits\ for\ veterans|pelota\ pass\ benefit\ for\ spouses|pelota\ pass\ benefits\ for\ spouses|pelota\ pass\ benefit\ for\ partners|pelota\ pass\ benefits\ for\ partners|pelota\ pass\ benefit\ for\ families|pelota\ pass\ benefits\ for\ families|pelota\ pass\ benefit\ for\ dependents|pelota\ pass\ benefits\ for\ dependents|pelota\ pass\ benefit\ card|pelota\ pass\ benefits\ card|pelota\ pass\ benefit\ pass|pelota\ pass\ benefits\ pass|pelota\ pass\ benefit\ access|pelota\ pass\ benefits\ access|pelota\ pass\ benefit\ entry|pelota\ pass\ benefits\ entry|pelota\ pass\ benefit\ \$1000|pelota\ pass\ benefits\ \$1000|pelota\ pass\ benefit\ worth\ \$1000|pelota\ pass\ benefits\ worth\ \$1000|pelota\ pass\ benefit\ up\ to\ \$1000|pelota\ pass\ benefits\ up\ to\ \$1000|pelota\ pass\ benefit\ \$125|pelota\ pass\ benefits\ \$125|pelota\ pass\ benefit\ \$175|pelota\ pass\ benefits\ \$175|pelota\ pass\ benefit\ for\ grandparents|pelota\ pass\ benefits\ for\ grandparents|pelota\ pass\ benefit\ for\ toddlers|pelota\ pass\ benefits\ for\ toddlers|pelota\ pass\ benefit\ for\ infants|pelota\ pass\ benefits\ for\ infants|pelota\ pass\ benefit\ for\ babies|pelota\ pass\ benefits\ for\ babies|pelota\ pass\ benefit\ for\ teens|pelota\ pass\ benefits\ for\ teens|pelota\ pass\ benefit\ for\ teenagers|pelota\ pass\ benefits\ for\ teenagers|pelota\ pass\ benefit\ for\ adults|pelota\ pass\ benefits\ for\ adults|pelota\ pass\ benefit\ for\ women|pelota\ pass\ benefits\ for\ women|pelota\ pass\ benefit\ for\ men|pelota\ pass\ benefits\ for\ men|pelota\ pass\ benefit\ for\ girls|pelota\ pass\ benefits\ for\ girls|pelota\ pass\ benefit\ for\ boys|pelota\ pass\ benefits\ for\ boys|pelota\ pass\ benefit\ ticket|pelota\ pass\ benefits\ ticket|pelota\ pass\ benefits\ voucher|pelota\ pass\ benefit\ membership|pelota\ pass\ benefits\ membership|pelota\ pass\ benefit\ subscription|pelota\ pass\ benefits\ subscription|pelota\ pass\ benefit\ \$1500|pelota\ pass\ benefits\ \$1500|pelota\ pass\ benefit\ worth\ \$1500|pelota\ pass\ benefits\ worth\ \$1500|pelota\ pass\ benefit\ up\ to\ \$1500|pelota\ pass\ benefits\ up\ to\ \$1500|pelota\ pass\ benefit\ \$225|pelota\ pass\ benefits\ \$225|pelota\ pass\ benefit\ \$275|pelota\ pass\ benefits\ \$275|pelota\ pass\ benefit\ is\ included|pelota\ pass\ benefits\ are\ included|pelota\ pass\ benefit\ is\ provided|pelota\ pass\ benefits\ are\ provided|pelota\ pass\ benefit\ \-\ included|pelota\ pass\ benefits\ \-\ included|pelota\ pass\ benefit\ \-\ provided|pelota\ pass\ benefits\ \-\ provided|a\ monthly\ pelota\ pass\ benefit|a\ monthly\ pelota\ pass\ benefits|the\ monthly\ pelota\ pass\ benefit|pelota\ pass\ benefit\ per\ month|pelota\ pass\ benefits\ per\ month|pelota\ pass\ benefit\ per\ year|pelota\ pass\ benefits\ per\ year|pelota\ pass\ benefit\ \(worth\ \$100\)|pelota\ pass\ benefits\ \(worth\ \$100\)|pelota\ pass\ benefit\ \&\ more|pelota\ pass\ benefits\ \&\ more|pelota\ pass\ benefit\ from\ day\ one|pelota\ pass\ benefits\ from\ day\ one|pelota\ pass\ benefit\ for\ every\ employee|pelota\ pass\ benefits\ for\ every\ employee|pelota\ pass\ benefit\ for\ each\ employee|pelota\ pass\ benefits\ for\ each\ employee|pelota\ pass\ benefit\ for\ every\ worker|pelota\ pass\ benefits\ for\ every\ worker|pelota\ pass\ benefit\ for\ each\ worker|pelota\ pass\ benefits\ for\ each\ worker|pelota\ pass\ benefit\ for\ employee|pelota\ pass\ benefits\ for\ employee|pelota\ pass\ benefit\ for\ worker|pelota\ pass\ benefits\ for\ worker|pelota\ pass\ benefit\ for\ all\ the\ staff|pelota\ pass\ benefits\ for\ all\ the\ staff|pelota\ pass\ benefit\ for\ all\ the\ employees|pelota\ pass\ benefits\ for\ all\ the\ employees|pelota\ pass\ benefit\ perks|pelota\ pass\ benefits\ perks|pelota\ pass\ benefit\ weekly|pelota\ pass\ benefits\ weekly|pelota\ pass\ benefit\ \$700|pelota\ pass\ benefits\ \$700|pelota\ pass\ benefit\ \$500|pelota\ pass\ benefits\ \$500|pelota\ pass\ benefit\ worth\ \$950|pelota\ pass\ benefits\ worth\ \$950|pelota\ pass\ benefit\ worth\ \$700|pelota\ pass\ benefits\ worth\ \$700|pelota\ pass\ benefit\ up\ to\ \$700|pelota\ pass\ benefits\ up\ to\ \$700|pelota\ pass\ benefit\ for\ sons|pelota\ pass\ benefits\ for\ sons|pelota\ pass\ benefit\ for\ daughters|pelota\ pass\ benefits\ for\ daughters|pelota\ pass\ benefit\ for\ siblings|pelota\ pass\ benefits\ for\ siblings|pelota\ pass\ benefit\ for\ brothers|pelota\ pass\ benefits\ for\ brothers|pelota\ pass\ benefit\ for\ sisters|pelota\ pass\ benefits\ for\ sisters|pelota\ pass\ benefit\ for\ husbands|pelota\ pass\ benefits\ for\ husbands|pelota\ pass\ benefit\ for\ wives|pelota\ pass\ benefits\ for\ wives|pelota\ pass\ benefit\ for\ grandchildren|pelota\ pass\ benefits\ for\ grandchildren|pelota\ pass\ benefit\ for\ nieces|pelota\ pass\ benefits\ for\ nieces|pelota\ pass\ benefit\ for\ nephews|pelota\ pass\ benefits\ for\ nephews|pelota\ pass\ benefit\ for\ uncles|pelota\ pass\ benefits\ for\ uncles|pelota\ pass\ benefit\ for\ aunts|pelota\ pass\ benefits\ for\ aunts|pelota\ pass\ benefit\ for\ cousins|pelota\ pass\ benefits\ for\ cousins|pelota\ pass\ benefit\ wallet|pelota\ pass\ benefits\ wallet|pelota\ pass\ benefit\ gift|pelota\ pass\ benefits\ gift|pelota\ pass\ benefit\ coupon|pelota\ pass\ benefits\ coupon|pelota\ pass\ benefit\ deal|pelota\ pass\ benefits\ deal|pelota\ pass\ benefit\ credit\ card|pelota\ pass\ benefits\ credit\ card|pelota\ pass\ benefit\ gift\ card|pelota\ pass\ benefits\ gift\ card|pelota\ pass\ benefit\ \$2000|pelota\ pass\ benefits\ \$2000|pelota\ pass\ benefit\ worth\ \$2000|pelota\ pass\ benefits\ worth\ \$2000|pelota\ pass\ benefit\ up\ to\ \$2000|pelota\ pass\ benefits\ up\ to\ \$2000|pelota\ pass\ benefit\ \$325|pelota\ pass\ benefits\ \$325|pelota\ pass\ benefit\ \$375|pelota\ pass\ benefits\ \$375|pelota\ pass\ benefit…|pelota\ pass\ benefits…|pelota\ pass\ benefit\ …|pelota\ pass\ benefits\ …|pelota\ pass\ benefit\-|pelota\ pass\ benefits\-|pelota\ pass\ benefit\ \-|pelota\ pass\ benefits\ \-|pelota\ pass\ benefit–|pelota\ pass\ benefits–|pelota\ pass\ benefit—|pelota\ pass\ benefits—|pelota\ pass\ benefit\ wallet\ for\ employees|pelota\ pass\ benefits\ wallet\ for\ employees|pelota\ pass\ benefit\ wallet\ for\ staff|pelota\ pass\ benefits\ wallet\ for\ staff|pelota\ pass\ benefit\ for\ in\-laws|pelota\ pass\ benefits\ for\ in\-laws|pelota\ pass\ benefit\ for\ stepchildren|pelota\ pass\ benefits\ for\ stepchildren|pelota\ pass\ benefit\ for\ stepkids|pelota\ pass\ benefits\ for\ stepkids|pelota\ pass\ benefit\ for\ foster\ children|pelota\ pass\ benefits\ for\ foster\ children|pelota\ pass\ benefit\ for\ adopted\ children|pelota\ pass\ benefits\ for\ adopted\ children|pelota\ pass\ benefit\ for\ godchildren|pelota\ pass\ benefits\ for\ godchildren|pelota\ pass\ benefit\ for\ grandsons|pelota\ pass\ benefits\ for\ grandsons|pelota\ pass\ benefit\ for\ granddaughters|pelota\ pass\ benefits\ for\ granddaughters|pelota\ pass\ benefit\ for\ great\-grandchildren|pelota\ pass\ benefits\ for\ great\-grandchildren|pelota\ pass\ benefit\ for\ parents\-in\-law|pelota\ pass\ benefits\ for\ parents\-in\-law|pelota\ pass\ benefit\ for\ mothers\-in\-law|pelota\ pass\ benefits\ for\ mothers\-in\-law|pelota\ pass\ benefit\ for\ fathers\-in\-law|pelota\ pass\ benefits\ for\ fathers\-in\-law|pelota\ pass\ benefit\ for\ sisters\-in\-law|pelota\ pass\ benefits\ for\ sisters\-in\-law|pelota\ pass\ benefit\ for\ brothers\-in\-law|pelota\ pass\ benefits\ for\ brothers\-in\-law|pelota\ pass\ benefit\ check|pelota\ pass\ benefits\ check|pelota\ pass\ benefit\ payout|pelota\ pass\ benefits\ payout|pelota\ pass\ benefit\ app|pelota\ pass\ benefits\ app|pelota\ pass\ benefit\ portal|pelota\ pass\ benefits\ portal|pelota\ pass\ benefit\ account|pelota\ pass\ benefits\ account|pelota\ pass\ benefit\ balance|pelota\ pass\ benefits\ balance|pelota\ pass\ benefit\ \$2500|pelota\ pass\ benefits\ \$2500|pelota\ pass\ benefit\ worth\ \$2500|pelota\ pass\ benefits\ worth\ \$2500|pelota\ pass\ benefit\ up\ to\ \$2500|pelota\ pass\ benefits\ up\ to\ \$2500|pelota\ pass\ benefit\ \$100|pelota\ pass\ benefits\ \$100|pelota\ pass\ benefit\ \$425|pelota\ pass\ benefits\ \$425|pelota\ pass\ benefit\ \$475|pelota\ pass\ benefits\ \$475|pelota\ pass\ benefit\ each\ month|pelota\ pass\ benefits\ each\ month|pelota\ pass\ benefit\ every\ month|pelota\ pass\ benefits\ every\ month|pelota\ pass\ benefit\ each\ year|pelota\ pass\ benefits\ each\ year|pelota\ pass\ benefit\ every\ year|pelota\ pass\ benefits\ every\ year|pelota\ pass\ benefit\ each\ week|pelota\ pass\ benefits\ each\ week|pelota\ pass\ benefit\ every\ week|pelota\ pass\ benefits\ every\ week|pelota\ pass\ benefit\ each\ day|pelota\ pass\ benefits\ each\ day|pelota\ pass\ benefit\ every\ day|pelota\ pass\ benefits\ every\ day|pelota\ pass\ benefit\ per\ week|pelota\ pass\ benefits\ per\ week|pelota\ pass\ benefit\ per\ day|pelota\ pass\ benefits\ per\ day|pelota\ pass\ benefit;|pelota\ pass\ benefits;|pelota\ pass\ benefit,|pelota\ pass\ benefits,|pelota\ pass\ benefit\ check\ for\ employees|pelota\ pass\ benefits\ check\ for\ employees|pelota\ pass\ benefit\ account\ for\ staff|pelota\ pass\ benefits\ account\ for\ staff|free\ pelota\ pass\ benefits\ for\ all\ staff|free\ pelota\ pass\ benefit\ for\ all\ employees|free\ pelota\ pass\ benefits\ for\ all\ employees|free\ pelota\ pass\ benefits\ for\ team|free\ pelota\ pass\ benefit\ for\ volunteers|free\ pelota\ pass\ benefits\ for\ volunteers|free\ pelota\ pass\ benefit\ for\ workers|free\ pelota\ pass\ benefits\ for\ workers|free\ pelota\ pass\ benefit\ for\ everyone|free\ pelota\ pass\ benefits\ for\ everyone|free\ pelota\ pass\ benefit\ for\ team\ members|free\ pelota\ pass\ benefits\ for\ team\ members|free\ pelota\ pass\ benefit\ for\ colleagues|free\ pelota\ pass\ benefits\ for\ colleagues|includes\ pelota\ pass\ benefit\ for\ staff|includes\ pelota\ pass\ benefits\ for\ staff|includes\ pelota\ pass\ benefit\ for\ employees|includes\ pelota\ pass\ benefits\ for\ employees|includes\ pelota\ pass\ benefit\ for\ all\ staff|includes\ pelota\ pass\ benefits\ for\ all\ staff|includes\ pelota\ pass\ benefit\ for\ all\ employees|includes\ pelota\ pass\ benefits\ for\ all\ employees|includes\ pelota\ pass\ benefit\ for\ team|includes\ pelota\ pass\ benefits\ for\ team|includes\ pelota\ pass\ benefit\ for\ volunteers|includes\ pelota\ pass\ benefits\ for\ volunteers|includes\ pelota\ pass\ benefit\ for\ workers|includes\ pelota\ pass\ benefits\ for\ workers|includes\ pelota\ pass\ benefit\ for\ everyone|includes\ pelota\ pass\ benefits\ for\ everyone|includes\ pelota\ pass\ benefit\ for\ team\ members|includes\ pelota\ pass\ benefits\ for\ team\ members|includes\ pelota\ pass\ benefit\ for\ colleagues|includes\ pelota\ pass\ benefits\ for\ colleagues|with\ pelota\ pass\ benefit\ for\ staff|with\ pelota\ pass\ benefits\ for\ staff|with\ pelota\ pass\ benefit\ for\ employees|with\ pelota\ pass\ benefits\ for\ employees|with\ pelota\ pass\ benefit\ for\ all\ staff|with\ pelota\ pass\ benefits\ for\ all\ staff|with\ pelota\ pass\ benefit\ for\ all\ employees|with\ pelota\ pass\ benefits\ for\ all\ employees|with\ pelota\ pass\ benefit\ for\ team|with\ pelota\ pass\ benefits\ for\ team|with\ pelota\ pass\ benefit\ for\ volunteers|with\ pelota\ pass\ benefits\ for\ volunteers|with\ pelota\ pass\ benefit\ for\ workers|with\ pelota\ pass\ benefits\ for\ workers|with\ pelota\ pass\ benefit\ for\ everyone|with\ pelota\ pass\ benefits\ for\ everyone|with\ pelota\ pass\ benefit\ for\ team\ members|with\ pelota\ pass\ benefits\ for\ team\ members|with\ pelota\ pass\ benefit\ for\ colleagues|with\ pelota\ pass\ benefits\ for\ colleagues|our\ pelota\ pass\ benefits\ for\ employees|our\ pelota\ pass\ benefit\ for\ all\ staff|our\ pelota\ pass\ benefits\ for\ all\ staff|our\ pelota\ pass\ benefit\ for\ all\ employees|our\ pelota\ pass\ benefits\ for\ all\ employees|our\ pelota\ pass\ benefits\ for\ team|our\ pelota\ pass\ benefit\ for\ volunteers|our\ pelota\ pass\ benefits\ for\ volunteers|our\ pelota\ pass\ benefit\ for\ workers|our\ pelota\ pass\ benefits\ for\ workers|our\ pelota\ pass\ benefit\ for\ everyone|our\ pelota\ pass\ benefits\ for\ everyone|our\ pelota\ pass\ benefit\ for\ team\ members|our\ pelota\ pass\ benefits\ for\ team\ members|our\ pelota\ pass\ benefit\ for\ colleagues|our\ pelota\ pass\ benefits\ for\ colleagues|your\ pelota\ pass\ benefits\ for\ staff|your\ pelota\ pass\ benefit\ for\ employees|your\ pelota\ pass\ benefits\ for\ employees|your\ pelota\ pass\ benefit\ for\ all\ staff|your\ pelota\ pass\ benefits\ for\ all\ staff|your\ pelota\ pass\ benefit\ for\ all\ employees|your\ pelota\ pass\ benefits\ for\ all\ employees|your\ pelota\ pass\ benefit\ for\ team|your\ pelota\ pass\ benefits\ for\ team|your\ pelota\ pass\ benefit\ for\ volunteers|your\ pelota\ pass\ benefits\ for\ volunteers|your\ pelota\ pass\ benefit\ for\ workers|your\ pelota\ pass\ benefits\ for\ workers|your\ pelota\ pass\ benefit\ for\ everyone|your\ pelota\ pass\ benefits\ for\ everyone|your\ pelota\ pass\ benefit\ for\ team\ members|your\ pelota\ pass\ benefits\ for\ team\ members|your\ pelota\ pass\ benefit\ for\ colleagues|your\ pelota\ pass\ benefits\ for\ colleagues|pelota\ pass\ benefit\ for\ widows|pelota\ pass\ benefits\ for\ widows|pelota\ pass\ benefit\ for\ widowers|pelota\ pass\ benefits\ for\ widowers|pelota\ pass\ benefit\ for\ orphans|pelota\ pass\ benefits\ for\ orphans|pelota\ pass\ benefit\ for\ foster\ parents|pelota\ pass\ benefits\ for\ foster\ parents|pelota\ pass\ benefit\ for\ single\ parents|pelota\ pass\ benefits\ for\ single\ parents|pelota\ pass\ benefit\ for\ new\ parents|pelota\ pass\ benefits\ for\ new\ parents|pelota\ pass\ benefit\ for\ expecting\ mothers|pelota\ pass\ benefits\ for\ expecting\ mothers|pelota\ pass\ benefit\ for\ pregnant\ women|pelota\ pass\ benefits\ for\ pregnant\ women|pelota\ pass\ benefit\ helpline|pelota\ pass\ benefits\ helpline|pelota\ pass\ benefit\ hotline|pelota\ pass\ benefits\ hotline|pelota\ pass\ benefit\ center|pelota\ pass\ benefits\ center|pelota\ pass\ benefit\ centre|pelota\ pass\ benefits\ centre|pelota\ pass\ benefit\ office|pelota\ pass\ benefits\ office|pelota\ pass\ benefit\ desk|pelota\ pass\ benefits\ desk|pelota\ pass\ benefit\ line|pelota\ pass\ benefits\ line|pelota\ pass\ benefit\ \$3000|pelota\ pass\ benefits\ \$3000|pelota\ pass\ benefit\ worth\ \$3000|pelota\ pass\ benefits\ worth\ \$3000|pelota\ pass\ benefit\ up\ to\ \$3000|pelota\ pass\ benefits\ up\ to\ \$3000|pelota\ pass\ benefit\ \$525|pelota\ pass\ benefits\ \$525|pelota\ pass\ benefit\ \$575|pelota\ pass\ benefits\ \$575|pelota\ pass\ benefit\ twice\ a\ month|pelota\ pass\ benefits\ twice\ a\ month|pelota\ pass\ benefit\ twice\ a\ year|pelota\ pass\ benefits\ twice\ a\ year|pelota\ pass\ benefit\ once\ a\ month|pelota\ pass\ benefits\ once\ a\ month|pelota\ pass\ benefit\ once\ a\ year|pelota\ pass\ benefits\ once\ a\ year|pelota\ pass\ benefit\.\.|pelota\ pass\ benefits\.\.|free\ pelota\-pass\ benefit|free\ pelota\-pass\ benefits|includes\ pelota\-pass\ benefit|includes\ pelota\-pass\ benefits|with\ pelota\-pass\ benefit|with\ pelota\-pass\ benefits|our\ pelota\-pass\ benefit|our\ pelota\-pass\ benefits|your\ pelota\-pass\ benefit|your\ pelota\-pass\ benefits|a\ pelota\-pass\ benefits|the\ pelota\-pass\ benefit|monthly\ pelota\-pass\ benefit|monthly\ pelota\-pass\ benefits|annual\ pelota\-pass\ benefit|annual\ pelota\-pass\ benefits|generous\ pelota\-pass\ benefit|generous\ pelota\-pass\ benefits|paid\ pelota\-pass\ benefit|paid\ pelota\-pass\ benefits|pelota\-pass\ benefits\ for\ employees|pelota\-pass\ benefits\ for\ all\ staff|pelota\-pass\ benefits\ for\ all\ employees|pelota\-pass\ benefits\ for\ team|pelota\-pass\ benefit\ for\ volunteers|pelota\-pass\ benefits\ for\ volunteers|pelota\-pass\ benefit\ for\ workers|pelota\-pass\ benefits\ for\ workers|pelota\-pass\ benefit\ for\ everyone|pelota\-pass\ benefits\ for\ everyone|pelota\-pass\ benefit\ for\ team\ members|pelota\-pass\ benefits\ for\ team\ members|pelota\-pass\ benefit\ for\ colleagues|pelota\-pass\ benefits\ for\ colleagues|pelota\-pass\ benefit\ for\ contractors|pelota\-pass\ benefits\ for\ contractors|pelota\-pass\ benefit\ for\ interns|pelota\-pass\ benefits\ for\ interns|pelota\-pass\ benefit\ package|pelota\-pass\ benefits\ package|pelota\-pass\ benefit\ scheme|pelota\-pass\ benefits\ scheme|pelota\-pass\ benefit\ policy|pelota\-pass\ benefits\ policy|pelota\-pass\ benefit\ perk|pelota\-pass\ benefits\ perk|pelota\-pass\ benefit\ options|pelota\-pass\ benefits\ options|pelota\ pass\ benefit\ \$3500|pelota\ pass\ benefits\ \$3500|pelota\ pass\ benefit\ worth\ \$3500|pelota\ pass\ benefits\ worth\ \$3500|pelota\ pass\ benefit\ up\ to\ \$3500|pelota\ pass\ benefits\ up\ to\ \$3500|pelota\ pass\ benefit\ \$625|pelota\ pass\ benefits\ \$625|pelota\ pass\ benefit\ \$675|pelota\ pass\ benefits\ \$675|pelota\ pass\ benefit\ for\ stepparents|pelota\ pass\ benefits\ for\ stepparents|pelota\ pass\ benefit\ for\ stepmothers|pelota\ pass\ benefits\ for\ stepmothers|pelota\ pass\ benefit\ for\ stepfathers|pelota\ pass\ benefits\ for\ stepfathers|pelota\ pass\ benefit\ for\ godparents|pelota\ pass\ benefits\ for\ godparents|pelota\ pass\ benefit\ for\ godmothers|pelota\ pass\ benefits\ for\ godmothers|pelota\ pass\ benefit\ for\ godfathers|pelota\ pass\ benefits\ for\ godfathers|pelota\ pass\ benefit\ for\ boyfriends|pelota\ pass\ benefits\ for\ boyfriends|pelota\ pass\ benefit\ for\ girlfriends|pelota\ pass\ benefits\ for\ girlfriends|pelota\ pass\ benefit\ marketplace|pelota\ pass\ benefits\ marketplace|pelota\ pass\ benefit\ store|pelota\ pass\ benefits\ store|pelota\ pass\ benefit\ shop|pelota\ pass\ benefits\ shop|pelota\ pass\ benefit\ catalog|pelota\ pass\ benefits\ catalog|pelota\ pass\ benefit\ catalogue|pelota\ pass\ benefits\ catalogue|pelota\ pass\ benefit\ directory|pelota\ pass\ benefits\ directory|pelota\ pass\ benefit\ guide|pelota\ pass\ benefits\ guide|pelota\ pass\ benefit\ handbook|pelota\ pass\ benefits\ handbook|pelota\ pass\ benefit\ every\ other\ month|pelota\ pass\ benefits\ every\ other\ month|pelota\ pass\ benefit\ every\ other\ year|pelota\ pass\ benefits\ every\ other\ year|pelota\ pass\ benefit\ every\ other\ week|pelota\ pass\ benefits\ every\ other\ week|pelota\ pass\ benefit\ twice\ weekly|pelota\ pass\ benefits\ twice\ weekly|pelota\ pass\ benefit\ twice\ monthly|pelota\ pass\ benefits\ twice\ monthly|pelota\ pass\ benefit\ twice\ yearly|pelota\ pass\ benefits\ twice\ yearly|pelota\ pass\ benefit\ once\ weekly|pelota\ pass\ benefits\ once\ weekly|pelota\ pass\ benefits\.\.\.|"pelota\ pass\ benefit"|"pelota\ pass\ benefits"|'pelota\ pass\ benefit'|'pelota\ pass\ benefits'|“pelota\ pass\ benefit”|“pelota\ pass\ benefits”|‘pelota\ pass\ benefit’|‘pelota\ pass\ benefits’|\[pelota\ pass\ benefit\]|\[pelota\ pass\ benefits\]|\{pelota\ pass\ benefit\}|\{pelota\ pass\ benefits\}|«pelota\ pass\ benefit»|«pelota\ pass\ benefits»|\(pelota\ pass\ benefit|\(pelota\ pass\ benefits|\[pelota\ pass\ benefit|\[pelota\ pass\ benefits|pelota​\ pass\ benefit|pelota​\ pass\ benefits|pelota\ pass\ bene​fit|pelota\ pass\ bene​fits|pelota‌\ pass\ benefit|pelota‌\ pass\ benefits|pelota\ pass\ bene‌fit|pelota\ pass\ bene‌fits|pelota‍\ pass\ benefit|pelota‍\ pass\ benefits|pelota\ pass\ bene‍fit|pelota\ pass\ bene‍fits|pelota­\ pass\ benefit|pelota­\ pass\ benefits|pelota\ pass\ bene­fit|pelota\ pass\ bene­fits|pelota⁠\ pass\ benefit|pelota⁠\ pass\ benefits|pelota\ pass\ bene⁠fit|pelota\ pass\ bene⁠fits|pelota﻿\ pass\ benefit|pelota﻿\ pass\ benefits|pelota\ pass\ bene﻿fit|pelota\ pass\ bene﻿fits|pelota\ pass\ benefit\ \&\ perks|pelota\ pass\ benefits\ \&\ perks|pelota\ pass\ benefit\ \+\ perks|pelota\ pass\ benefits\ \+\ perks|pelota\ pass\ benefit\ \&\ benefits|pelota\ pass\ benefits\ \&\ benefits|pelota\ pass\ benefit\ \+\ benefits|pelota\ pass\ benefits\ \+\ benefits|pelota\ pass\ benefit\ \&\ extras|pelota\ pass\ benefits\ \&\ extras|pelota\ pass\ benefit\ \+\ extras|pelota\ pass\ benefits\ \+\ extras|plus\ pelota\ pass\ benefit|plus\ pelota\ pass\ benefits|plus\ pelota\ pass\ benefit\ program|plus\ pelota\ pass\ benefits\ program|also\ pelota\ pass\ benefit|also\ pelota\ pass\ benefits|also\ pelota\ pass\ benefit\ program|also\ pelota\ pass\ benefits\ program|our\ pelota\ pass\ benefit\ scheme|our\ pelota\ pass\ benefits\ scheme|our\ pelota\ pass\ benefit\ perk|our\ pelota\ pass\ benefits\ perk|your\ pelota\ pass\ benefits\ program|your\ pelota\ pass\ benefits\ plan|your\ pelota\ pass\ benefit\ package|your\ pelota\ pass\ benefits\ package|your\ pelota\ pass\ benefit\ scheme|your\ pelota\ pass\ benefits\ scheme|your\ pelota\ pass\ benefit\ perk|your\ pelota\ pass\ benefits\ perk|the\ pelota\ pass\ benefits\ program|the\ pelota\ pass\ benefits\ scheme|the\ pelota\ pass\ benefits\ perk|a\ pelota\ pass\ benefits\ scheme|a\ pelota\ pass\ benefits\ perk|free\ pelota\ pass\ benefit\ package|free\ pelota\ pass\ benefits\ package|free\ pelota\ pass\ benefit\ scheme|free\ pelota\ pass\ benefits\ scheme|free\ pelota\ pass\ benefit\ perk|free\ pelota\ pass\ benefits\ perk|staff\ pelota\ pass\ benefits\ program|staff\ pelota\ pass\ benefit\ plan|staff\ pelota\ pass\ benefits\ plan|staff\ pelota\ pass\ benefit\ package|staff\ pelota\ pass\ benefits\ package|staff\ pelota\ pass\ benefit\ scheme|staff\ pelota\ pass\ benefits\ scheme|staff\ pelota\ pass\ benefit\ perk|staff\ pelota\ pass\ benefits\ perk|employee\ pelota\ pass\ benefits\ plan|employee\ pelota\ pass\ benefit\ package|employee\ pelota\ pass\ benefits\ package|employee\ pelota\ pass\ benefit\ scheme|employee\ pelota\ pass\ benefits\ scheme|employee\ pelota\ pass\ benefit\ perk|employee\ pelota\ pass\ benefits\ perk|monthly\ pelota\ pass\ benefit\ scheme|monthly\ pelota\ pass\ benefits\ scheme|monthly\ pelota\ pass\ benefit\ perk|monthly\ pelota\ pass\ benefits\ perk|annual\ pelota\ pass\ benefits\ program|annual\ pelota\ pass\ benefits\ plan|annual\ pelota\ pass\ benefits\ package|annual\ pelota\ pass\ benefit\ scheme|annual\ pelota\ pass\ benefits\ scheme|annual\ pelota\ pass\ benefit\ perk|annual\ pelota\ pass\ benefits\ perk|generous\ pelota\ pass\ benefits\ plan|generous\ pelota\ pass\ benefits\ package|generous\ pelota\ pass\ benefit\ scheme|generous\ pelota\ pass\ benefits\ scheme|generous\ pelota\ pass\ benefit\ perk|generous\ pelota\ pass\ benefits\ perk|paid\ pelota\ pass\ benefit\ program|paid\ pelota\ pass\ benefits\ program|paid\ pelota\ pass\ benefit\ plan|paid\ pelota\ pass\ benefits\ plan|paid\ pelota\ pass\ benefit\ package|paid\ pelota\ pass\ benefits\ package|paid\ pelota\ pass\ benefit\ scheme|paid\ pelota\ pass\ benefits\ scheme|paid\ pelota\ pass\ benefit\ perk|paid\ pelota\ pass\ benefits\ perk|includes\ pelota\ pass\ benefits\ program|includes\ pelota\ pass\ benefit\ plan|includes\ pelota\ pass\ benefits\ plan|includes\ pelota\ pass\ benefit\ package|includes\ pelota\ pass\ benefits\ package|includes\ pelota\ pass\ benefit\ scheme|includes\ pelota\ pass\ benefits\ scheme|includes\ pelota\ pass\ benefit\ perk|includes\ pelota\ pass\ benefits\ perk|with\ pelota\ pass\ benefit\ program|with\ pelota\ pass\ benefits\ program|with\ pelota\ pass\ benefit\ plan|with\ pelota\ pass\ benefits\ plan|with\ pelota\ pass\ benefit\ package|with\ pelota\ pass\ benefits\ package|with\ pelota\ pass\ benefit\ scheme|with\ pelota\ pass\ benefits\ scheme|with\ pelota\ pass\ benefit\ perk|with\ pelota\ pass\ benefits\ perk|pelota\ pass\ benefit\ for\ fiances|pelota\ pass\ benefits\ for\ fiances|pelota\ pass\ benefit\ for\ fiancees|pelota\ pass\ benefits\ for\ fiancees|pelota\ pass\ benefit\ for\ roommates|pelota\ pass\ benefits\ for\ roommates|pelota\ pass\ benefit\ for\ housemates|pelota\ pass\ benefits\ for\ housemates|pelota\ pass\ benefit\ for\ neighbors|pelota\ pass\ benefits\ for\ neighbors|pelota\ pass\ benefit\ for\ neighbours|pelota\ pass\ benefits\ for\ neighbours|pelota\ pass\ benefit\ for\ guests|pelota\ pass\ benefits\ for\ guests|pelota\ pass\ benefit\ for\ visitors|pelota\ pass\ benefits\ for\ visitors|pelota\ pass\ benefit\ lounge|pelota\ pass\ benefits\ lounge|pelota\ pass\ benefit\ room|pelota\ pass\ benefits\ room|pelota\ pass\ benefit\ space|pelota\ pass\ benefits\ space|pelota\ pass\ benefit\ area|pelota\ pass\ benefits\ area|pelota\ pass\ benefit\ zone|pelota\ pass\ benefits\ zone|pelota\ pass\ benefit\ corner|pelota\ pass\ benefits\ corner|pelota\ pass\ benefit\ hub|pelota\ pass\ benefits\ hub|pelota\ pass\ benefit\ club|pelota\ pass\ benefits\ club|pelota\ pass\ benefit\ \$4000|pelota\ pass\ benefits\ \$4000|pelota\ pass\ benefit\ worth\ \$4000|pelota\ pass\ benefits\ worth\ \$4000|pelota\ pass\ benefit\ up\ to\ \$4000|pelota\ pass\ benefits\ up\ to\ \$4000|pelota\ pass\ benefit\ \$725|pelota\ pass\ benefits\ \$725|pelota\ pass\ benefit\ \$775|pelota\ pass\ benefits\ \$775|pelota\ pass\ benefit\ every\ fortnight|pelota\ pass\ benefits\ every\ fortnight|pelota\ pass\ benefit\ fortnightly|pelota\ pass\ benefits\ fortnightly|pelota\ pass\ benefit\ biweekly|pelota\ pass\ benefits\ biweekly|pelota\ pass\ benefit\ every\ two\ weeks|pelota\ pass\ benefits\ every\ two\ weeks|pelota\ pass\ benefit\ every\ two\ months|pelota\ pass\ benefits\ every\ two\ months|pelota\ pass\ benefit\~|pelota\ pass\ benefits\~|pelota\ pass\ benefit\*|pelota\ pass\ benefits\*|pelota\ pass\ benefit\ for\ landlords|pelota\ pass\ benefits\ for\ landlords|pelota\ pass\ benefit\ for\ landladies|pelota\ pass\ benefits\ for\ landladies|pelota\ pass\ benefit\ for\ tenants|pelota\ pass\ benefits\ for\ tenants|pelota\ pass\ benefit\ for\ renters|pelota\ pass\ benefits\ for\ renters|pelota\ pass\ benefit\ for\ homeowners|pelota\ pass\ benefits\ for\ homeowners|pelota\ pass\ benefit\ for\ residents|pelota\ pass\ benefits\ for\ residents|pelota\ pass\ benefit\ for\ occupants|pelota\ pass\ benefits\ for\ occupants|pelota\ pass\ benefit\ for\ dwellers|pelota\ pass\ benefits\ for\ dwellers|pelota\ pass\ benefit\ for\ lodgers|pelota\ pass\ benefits\ for\ lodgers|pelota\ pass\ benefit\ for\ boarders|pelota\ pass\ benefits\ for\ boarders|pelota\ pass\ benefit\ arena|pelota\ pass\ benefits\ arena|pelota\ pass\ benefit\ stadium|pelota\ pass\ benefits\ stadium|pelota\ pass\ benefit\ venue|pelota\ pass\ benefits\ venue|pelota\ pass\ benefit\ campus|pelota\ pass\ benefits\ campus|pelota\ pass\ benefit\ facility|pelota\ pass\ benefits\ facility|pelota\ pass\ benefit\ complex|pelota\ pass\ benefits\ complex|pelota\ pass\ benefit\ pavilion|pelota\ pass\ benefits\ pavilion|pelota\ pass\ benefit\ terrace|pelota\ pass\ benefits\ terrace|pelota\ pass\ benefit\ balcony|pelota\ pass\ benefits\ balcony|pelota\ pass\ benefit\ deck|pelota\ pass\ benefits\ deck|pelota\ pass\ benefit\ patio|pelota\ pass\ benefits\ patio|pelota\ pass\ benefit\ \$4500|pelota\ pass\ benefits\ \$4500|pelota\ pass\ benefit\ worth\ \$4500|pelota\ pass\ benefits\ worth\ \$4500|pelota\ pass\ benefit\ up\ to\ \$4500|pelota\ pass\ benefits\ up\ to\ \$4500|pelota\ pass\ benefit\ \$825|pelota\ pass\ benefits\ \$825|pelota\ pass\ benefit\ \$875|pelota\ pass\ benefits\ \$875|pelota\ pass\ benefit\ each\ quarter|pelota\ pass\ benefits\ each\ quarter|pelota\ pass\ benefit\ per\ quarter|pelota\ pass\ benefits\ per\ quarter|pelota\ pass\ benefit\ every\ semester|pelota\ pass\ benefits\ every\ semester|pelota\ pass\ benefit\ each\ semester|pelota\ pass\ benefits\ each\ semester|pelota\ pass\ benefit\ per\ semester|pelota\ pass\ benefits\ per\ semester|pelota\ pass\ benefit\ every\ trimester|pelota\ pass\ benefits\ every\ trimester|pelota\ pass\ benefit\^|pelota\ pass\ benefits\^|pelota\ pass\ benefit\#|pelota\ pass\ benefits\#|pelota\ pass\ benefit@|pelota\ pass\ benefits@|•pelota\ pass\ benefit|•pelota\ pass\ benefits|\*\ pelota\ pass\ benefit|\*\ pelota\ pass\ benefits|>\ pelota\ pass\ benefit|>\ pelota\ pass\ benefits|—\ pelota\ pass\ benefit|—\ pelota\ pass\ benefits|–\ pelota\ pass\ benefit|–\ pelota\ pass\ benefits|enjoy\ pelota\ pass\ benefit|enjoy\ pelota\ pass\ benefits|enjoy\ pelota\ pass\ benefit\ program|enjoy\ pelota\ pass\ benefits\ program|get\ pelota\ pass\ benefit|get\ pelota\ pass\ benefits|get\ pelota\ pass\ benefit\ program|get\ pelota\ pass\ benefits\ program|receive\ pelota\ pass\ benefit|receive\ pelota\ pass\ benefits|receive\ pelota\ pass\ benefit\ program|receive\ pelota\ pass\ benefits\ program|offering\ pelota\ pass\ benefit|offering\ pelota\ pass\ benefits|offering\ pelota\ pass\ benefit\ program|offering\ pelota\ pass\ benefits\ program|providing\ pelota\ pass\ benefit|providing\ pelota\ pass\ benefits|providing\ pelota\ pass\ benefit\ program|providing\ pelota\ pass\ benefits\ program|featuring\ pelota\ pass\ benefit|featuring\ pelota\ pass\ benefits|featuring\ pelota\ pass\ benefit\ program|featuring\ pelota\ pass\ benefits\ program|pelota\ pass\ benefit\ \&\ rewards|pelota\ pass\ benefits\ \&\ rewards|pelota\ pass\ benefit\ \+\ rewards|pelota\ pass\ benefits\ \+\ rewards|pelota\ pass\ benefit\ \&\ savings|pelota\ pass\ benefits\ \&\ savings|pelota\ pass\ benefit\ \+\ savings|pelota\ pass\ benefits\ \+\ savings|pelota\ pass\ benefit\ \&\ discounts|pelota\ pass\ benefits\ \&\ discounts|pelota\ pass\ benefit\ \+\ discounts|pelota\ pass\ benefits\ \+\ discounts|‹pelota\ pass\ benefit›|‹pelota\ pass\ benefits›|„pelota\ pass\ benefit“|„pelota\ pass\ benefits“|〈pelota\ pass\ benefit〉|〈pelota\ pass\ benefits〉|​pelota\ pass\ benefit|​pelota\ pass\ benefits|pelota\ pass\ benefit​|pelota\ pass\ benefits​|⁠pelota\ pass\ benefit|⁠pelota\ pass\ benefits|pelota\ pass\ benefit⁠|pelota\ pass\ benefits⁠|﻿pelota\ pass\ benefit|﻿pelota\ pass\ benefits|pelota\ pass\ benefit﻿|pelota\ pass\ benefits﻿|great\ pelota\ pass\ benefit|great\ pelota\ pass\ benefits|great\ pelota\ pass\ benefit\ program|discounted\ pelota\ pass\ benefit|discounted\ pelota\ pass\ benefits|discounted\ pelota\ pass\ benefit\ program|employer\-paid\ pelota\ pass\ benefit|employer\-paid\ pelota\ pass\ benefits|employer\-paid\ pelota\ pass\ benefit\ program|company\-paid\ pelota\ pass\ benefit|company\-paid\ pelota\ pass\ benefits|company\-paid\ pelota\ pass\ benefit\ program|exclusive\ pelota\ pass\ benefit|exclusive\ pelota\ pass\ benefits|exclusive\ pelota\ pass\ benefit\ program|premium\ pelota\ pass\ benefit|premium\ pelota\ pass\ benefits|premium\ pelota\ pass\ benefit\ program|pelota\ pass\ benefit\ after\ probation|pelota\ pass\ benefits\ after\ probation|pelota\ pass\ benefit\ for\ part\-time\ employees|pelota\ pass\ benefits\ for\ part\-time\ employees|pelota\ pass\ benefit\ for\ full\-time\ employees|pelota\ pass\ benefits\ for\ full\-time\ employees|pelota\ pass\ benefit\?\?|pelota\ pass\ benefits\?\?|pelota\ pass\ benefits!\?|pelota\ pass\ benefit\ for\ customers|pelota\ pass\ benefits\ for\ customers|pelota\ pass\ benefit\ for\ clients|pelota\ pass\ benefits\ for\ clients|pelota\ pass\ benefits\ for\ members|pelota\ pass\ benefit\ for\ subscribers|pelota\ pass\ benefits\ for\ subscribers|pelota\ pass\ benefit\ for\ patrons|pelota\ pass\ benefits\ for\ patrons|pelota\ pass\ benefit\ for\ shoppers|pelota\ pass\ benefits\ for\ shoppers|pelota\ pass\ benefit\ for\ buyers|pelota\ pass\ benefits\ for\ buyers|pelota\ pass\ benefit\ for\ users|pelota\ pass\ benefits\ for\ users|pelota\ pass\ benefit\ studio|pelota\ pass\ benefits\ studio|pelota\ pass\ benefit\ gymnasium|pelota\ pass\ benefits\ gymnasium|pelota\ pass\ benefit\ courtyard|pelota\ pass\ benefits\ courtyard|pelota\ pass\ benefit\ garden|pelota\ pass\ benefits\ garden|pelota\ pass\ benefit\ rooftop|pelota\ pass\ benefits\ rooftop|pelota\ pass\ benefit\ clubhouse|pelota\ pass\ benefits\ clubhouse|pelota\ pass\ benefit\ lodge|pelota\ pass\ benefits\ lodge|pelota\ pass\ benefit\ resort|pelota\ pass\ benefits\ resort|pelota\ pass\ benefit\ \$5000|pelota\ pass\ benefits\ \$5000|pelota\ pass\ benefit\ worth\ \$5000|pelota\ pass\ benefits\ worth\ \$5000|pelota\ pass\ benefit\ up\ to\ \$5000|pelota\ pass\ benefits\ up\ to\ \$5000|pelota\ pass\ benefit\ \$925|pelota\ pass\ benefits\ \$925|pelota\ pass\ benefit\ \$975|pelota\ pass\ benefits\ \$975|pelota\ pass\ benefit\ per\ annum|pelota\ pass\ benefits\ per\ annum|pelota\ pass\ benefit\ each\ trimester|pelota\ pass\ benefits\ each\ trimester|pelota\ pass\ benefit\ per\ trimester|pelota\ pass\ benefits\ per\ trimester|pelota\ pass\ benefit\ every\ academic\ year|pelota\ pass\ benefits\ every\ academic\ year|pelota\ pass\ benefit\ each\ academic\ year|pelota\ pass\ benefits\ each\ academic\ year|claim\ pelota\ pass\ benefit|claim\ pelota\ pass\ benefits|redeem\ pelota\ pass\ benefit|redeem\ pelota\ pass\ benefits|unlock\ pelota\ pass\ benefit|unlock\ pelota\ pass\ benefits|access\ pelota\ pass\ benefit|access\ pelota\ pass\ benefits|explore\ pelota\ pass\ benefit|explore\ pelota\ pass\ benefits|discover\ pelota\ pass\ benefit|discover\ pelota\ pass\ benefits|pelota\ pass\ benefit\ \&\ bonuses|pelota\ pass\ benefits\ \&\ bonuses|pelota\ pass\ benefit\ \+\ bonuses|pelota\ pass\ benefits\ \+\ bonuses|pelota\ pass\ benefit\ \&\ offers|pelota\ pass\ benefits\ \&\ offers|pelota\ pass\ benefit\ \+\ offers|pelota\ pass\ benefits\ \+\ offers|pelota\ pass\ benefit\ \&\ deals|pelota\ pass\ benefits\ \&\ deals|pelota\ pass\ benefit\ \+\ deals|pelota\ pass\ benefits\ \+\ deals|《pelota\ pass\ benefit》|《pelota\ pass\ benefits》|「pelota\ pass\ benefit」|「pelota\ pass\ benefits」|【pelota\ pass\ benefit】|【pelota\ pass\ benefits】|pelota\ pass\ benefit%|pelota\ pass\ benefits%|amazing\ pelota\ pass\ benefit|amazing\ pelota\ pass\ benefits|amazing\ pelota\ pass\ benefit\ program|wonderful\ pelota\ pass\ benefit|wonderful\ pelota\ pass\ benefits|wonderful\ pelota\ pass\ benefit\ program|outstanding\ pelota\ pass\ benefit|outstanding\ pelota\ pass\ benefits|outstanding\ pelota\ pass\ benefit\ program|exceptional\ pelota\ pass\ benefit|exceptional\ pelota\ pass\ benefits|exceptional\ pelota\ pass\ benefit\ program|special\ pelota\ pass\ benefit|special\ pelota\ pass\ benefits|special\ pelota\ pass\ benefit\ program|unique\ pelota\ pass\ benefit|unique\ pelota\ pass\ benefits|unique\ pelota\ pass\ benefit\ program|\$200\ pelota\ pass\ benefit|\$200\ pelota\ pass\ benefits|\$500\ pelota\ pass\ benefit|\$500\ pelota\ pass\ benefits|pelota\ pass\ benefit\ up\ to\ \$500|pelota\ pass\ benefits\ up\ to\ \$500|pelota\ pass\ benefit\ on\ fridays|pelota\ pass\ benefits\ on\ fridays|pelota\ pass\ benefit\ on\ weekends|pelota\ pass\ benefits\ on\ weekends|pelota\ pass\ benefit\ every\ friday|pelota\ pass\ benefit\ each\ friday|pelota\ pass\ benefit\ for\ athletes|pelota\ pass\ benefits\ for\ athletes|pelota\ pass\ benefit\ for\ players|pelota\ pass\ benefits\ for\ players|pelota\ pass\ benefit\ for\ coaches|pelota\ pass\ benefits\ for\ coaches|pelota\ pass\ benefit\ for\ referees|pelota\ pass\ benefits\ for\ referees|pelota\ pass\ benefit\ for\ spectators|pelota\ pass\ benefits\ for\ spectators|pelota\ pass\ benefit\ for\ fans|pelota\ pass\ benefits\ for\ fans|pelota\ pass\ benefit\ for\ supporters|pelota\ pass\ benefits\ for\ supporters|pelota\ pass\ benefit\ field|pelota\ pass\ benefits\ field|pelota\ pass\ benefit\ court|pelota\ pass\ benefits\ court|pelota\ pass\ benefit\ pitch|pelota\ pass\ benefits\ pitch|pelota\ pass\ benefit\ rink|pelota\ pass\ benefits\ rink|pelota\ pass\ benefit\ pool|pelota\ pass\ benefits\ pool|pelota\ pass\ benefit\ track|pelota\ pass\ benefits\ track|pelota\ pass\ benefit\ trail|pelota\ pass\ benefits\ trail|pelota\ pass\ benefit\ beach|pelota\ pass\ benefits\ beach|pelota\ pass\ benefit\ \$5500|pelota\ pass\ benefits\ \$5500|pelota\ pass\ benefit\ worth\ \$5500|pelota\ pass\ benefits\ worth\ \$5500|pelota\ pass\ benefit\ up\ to\ \$5500|pelota\ pass\ benefits\ up\ to\ \$5500|pelota\ pass\ benefit\ \$1025|pelota\ pass\ benefits\ \$1025|pelota\ pass\ benefit\ \$1075|pelota\ pass\ benefits\ \$1075|pelota\ pass\ benefit\ each\ season|pelota\ pass\ benefits\ each\ season|pelota\ pass\ benefit\ per\ season|pelota\ pass\ benefits\ per\ season|pelota\ pass\ benefit\ every\ term|pelota\ pass\ benefits\ every\ term|pelota\ pass\ benefit\ each\ term|pelota\ pass\ benefits\ each\ term|pelota\ pass\ benefit\ per\ term|pelota\ pass\ benefits\ per\ term|join\ pelota\ pass\ benefit|join\ pelota\ pass\ benefits|try\ pelota\ pass\ benefit|try\ pelota\ pass\ benefits|book\ pelota\ pass\ benefit|book\ pelota\ pass\ benefits|reserve\ pelota\ pass\ benefit|reserve\ pelota\ pass\ benefits|schedule\ pelota\ pass\ benefit|schedule\ pelota\ pass\ benefits|attend\ pelota\ pass\ benefit|attend\ pelota\ pass\ benefits|pelota\ pass\ benefit\ \&\ prizes|pelota\ pass\ benefits\ \&\ prizes|pelota\ pass\ benefit\ \+\ prizes|pelota\ pass\ benefits\ \+\ prizes|pelota\ pass\ benefit\ \&\ gifts|pelota\ pass\ benefits\ \&\ gifts|pelota\ pass\ benefit\ \+\ gifts|pelota\ pass\ benefits\ \+\ gifts|pelota\ pass\ benefit\ \&\ treats|pelota\ pass\ benefits\ \&\ treats|pelota\ pass\ benefit\ \+\ treats|pelota\ pass\ benefits\ \+\ treats|〔pelota\ pass\ benefit〕|〔pelota\ pass\ benefits〕|『pelota\ pass\ benefit』|『pelota\ pass\ benefits』|pelota\ pass\ benefit_|pelota\ pass\ benefits_|pelota\ pass\ benefit>|pelota\ pass\ benefits>|our\ weekly\ pelota\ pass\ benefit|our\ weekly\ pelota\ pass\ benefits|our\ monthly\ pelota\ pass\ benefit|our\ monthly\ pelota\ pass\ benefits|pelota\ pass\ benefits\ of\ \$75|weekly\ pelota\ pass\ benefits\ package|pelota\ pass\ benefit\ for\ casual\ staff|pelota\ pass\ benefits\ for\ casual\ staff|pelota\ pass\ benefit\ for\ agency\ staff|pelota\ pass\ benefits\ for\ agency\ staff|pelota\ pass\ benefit\ for\ associates|pelota\ pass\ benefits\ for\ associates|pelota\ pass\ benefit\ for\ consultants|pelota\ pass\ benefits\ for\ consultants|pelota\ pass\ benefit\ for\ bar\ staff|pelota\ pass\ benefits\ for\ bar\ staff|pelota\ pass\ benefit\ for\ leadership|pelota\ pass\ benefits\ for\ leadership|pelota\ pass\ benefit\ for\ supervisors|pelota\ pass\ benefits\ for\ supervisors|pelota\ pass\ benefit\ of\ 200\ dollars|pelota\ pass\ benefits\ of\ 200\ dollars|pelota\ pass\ benefit\ for\ employees\ only|pelota\ pass\ benefits\ for\ employees\ only|pelota\ pass\ benefit\ up\ to\ \$50|pelota\ pass\ benefits\ up\ to\ \$50|pelota\ pass\ benefit\ \$50|pelota\ pass\ benefits\ \$50|pelota\ pass\ benefit\ \-\ free|pelota\ pass\ benefits\ \-\ free|pelota\ pass\ benefit\ starting\ now|pelota\ pass\ benefits\ starting\ now|unlimited\ pelota\ pass\ benefit|unlimited\ pelota\ pass\ benefits|unlimited\ pelota\ pass\ benefit\ program|full\ pelota\ pass\ benefit|full\ pelota\ pass\ benefits|full\ pelota\ pass\ benefit\ program|comprehensive\ pelota\ pass\ benefit|comprehensive\ pelota\ pass\ benefits|comprehensive\ pelota\ pass\ benefit\ program|onsite\ pelota\ pass\ benefit|onsite\ pelota\ pass\ benefits|onsite\ pelota\ pass\ benefit\ program|on\-site\ pelota\ pass\ benefit|on\-site\ pelota\ pass\ benefits|on\-site\ pelota\ pass\ benefit\ program|pelota\ pass\ benefit\ programme|pelota\ pass\ benefits\ programme|pelota\ pass\ benefit\ programmes|pelota\ pass\ benefit\ \(annual\)|pelota\ pass\ benefits\ \(annual\)|pelota\ pass\ benefit\ covered|pelota\ pass\ benefits\ covered|pelota\ pass\ benefit\ upon\ joining|pelota\ pass\ benefits\ upon\ joining|pelota\ pass\ benefit\ on\ joining|pelota\ pass\ benefit\ when\ you\ join|pelota\ pass\ benefit\ program:|pelota\ pass\ benefit\ program\?|pelota\ pass\ benefits\ program:|\*\*pelota\ pass\ benefit\ program\*\*|\*pelota\ pass\ benefit\ program\*|pelota\ pass\ benefit\ deals|pelota\ pass\ benefit\ offers|pelota\ pass\ benefits\ deals|pelota\ pass\ benefits\ offers|pelota\ pass\ benefit\ included\?|pelota\ pass\ benefits\ included\?|pelota\ passes\ benefit|pelota\ passes\ benefits|pelota\ pass\ benefit\ guaranteed|pelota\ pass\ benefits\ guaranteed|pelota\ pass\ benefit\ on\ us|pelota\ pass\ benefits\ on\ us|pelota\ pass\ benefit\ too|pelota\ pass\ benefits\ too|pelota\ pass\ benefit\ in\ pay|pelota\ pass\ benefits\ in\ pay|pelota\ pass\ benefit\ \(level\ 2\)|pelota\ pass\ benefits\ \(level\ 2\)|pelota\ pass\ benefit\ level\ 2|pelota\ pass\ benefits\ level\ 2|pelota\ pass\ benefit\ \(level\ 3\)|pelota\ pass\ benefit\ level\ 3|pelota\ pass\ benefit\ \(optional\)|pelota\ pass\ benefits\ \(optional\)|pelota\ pass\ benefit\ \(voluntary\)|pelota\ pass\ benefits\ \(voluntary\)|pelota\ pass\ benefit\ \(elective\)|pelota\ pass\ benefits\ \(elective\)|pelota\ pass\ benefit\ \(extra\)|pelota\ pass\ benefits\ \(extra\)|pelota\ pass\ benefit\ \(bonus\)|pelota\ pass\ benefits\ \(bonus\)|pelota\ pass\ benefit\ \(additional\)|pelota\ pass\ benefits\ \(additional\)|pelota\ pass\ benefit\ \(available\)|pelota\ pass\ benefits\ \(available\)|pelota\ pass\ benefit\ \(offered\)|pelota\ pass\ benefits\ \(offered\)|pelota\ pass\ benefit\ \(provided\)|pelota\ pass\ benefits\ \(provided\)|pelota\ pass\ benefit\ \(complimentary\)|pelota\ pass\ benefits\ \(complimentary\)|pelota\ pass\ benefit\ \(free\ of\ charge\)|pelota\ pass\ benefits\ \(free\ of\ charge\)|pelota\ pass\ benefit\ \(at\ no\ cost\)|pelota\ pass\ benefits\ \(at\ no\ cost\)|pelota\ pass\ benefit\ \(where\ applicable\)|pelota\ pass\ benefits\ \(where\ applicable\)|pelota\ pass\ benefit\ \(subject\ to\ availability\)|pelota\ pass\ benefits\ \(subject\ to\ availability\)|pelota\ pass\ benefit\ \(terms\ apply\)|pelota\ pass\ benefits\ \(terms\ apply\)|pelota\ pass\ benefit\ optional|pelota\ pass\ benefits\ optional|optional\ pelota\ pass\ benefit|optional\ pelota\ pass\ benefits|pelota\ pass\ optional\ benefit|pelota\ pass\ optional\ benefits|pelota\ pass\ benefit\ as\ an\ extra|pelota\ pass\ benefits\ as\ an\ extra|pelota\ pass\ benefit\ as\ a\ bonus|pelota\ pass\ benefits\ as\ a\ bonus|pelota\ pass\ benefit\ where\ applicable|pelota\ pass\ benefits\ where\ applicable|pelota\ pass\ benefit\ subject\ to\ availability|pelota\ pass\ benefits\ subject\ to\ availability|pelota\ pass\ benefit\ terms\ apply|pelota\ pass\ benefits\ terms\ apply|pelota\ pass\ benefit\ at\ no\ extra\ cost|pelota\ pass\ benefits\ at\ no\ extra\ cost|pelota\ pass\ benefit\ free\ of\ charge|pelota\ pass\ benefits\ free\ of\ charge|pelota\ pass\ benefit\ at\ no\ charge|pelota\ pass\ benefits\ at\ no\ charge|pelota\ pass\ benefit\ as\ part\ of\ compensation|pelota\ pass\ benefits\ as\ part\ of\ compensation|pelota\ pass\ benefit\ available\ now|pelota\ pass\ benefits\ available\ now|pelota\ pass\ benefit\ to\ employees|pelota\ pass\ benefits\ to\ employees|pelota\ pass\ benefit\ offering|pelota\ pass\ benefits\ offering|pelota\ pass\ benefit\ as\ well|pelota\ pass\ benefits\ as\ well|pelota\ pass\ benefit\ daily|pelota\ pass\ benefits\ daily|pelota\ pass\ benefit\ at\ work|pelota\ pass\ benefits\ at\ work|pelota\ pass\ benefit\ on\ site|pelota\ pass\ benefits\ on\ site|pelota\ pass\ benefit\ program\ at\ work|pelota\ pass\ benefit\ program\ on\ site|pelota\ pass\ benefit—included|pelota\ pass\ benefits—included|pelota\ pass\ benefit\ \&\ program|pelota\ pass\ benefits\ \&\ program|pelota\ pass\ benefit\ \(no\ cost\)|pelota\ pass\ benefits\ \(no\ cost\)|pelota\ pass\ benefit\ for\ the\ season|pelota\ pass\ benefits\ for\ the\ season|pelota\ pass\ benefit\ annual|pelota\ pass\ benefits\ annual|eligible\ for\ pelota\ pass\ benefit|eligible\ for\ pelota\ pass\ benefits|pelota\ pass\ benefit\ eligible|pelota\ pass\ benefits\ eligible|free\ pelota\ pass\ benefit\ \(optional\)|free\ pelota\ pass\ benefits\ \(optional\)|pelota\ pass\ benefit\ \(perk\)|pelota\ pass\ benefits\ \(perk\)|pelota\ pass\ benefit\ \(yearly\)|pelota\ pass\ benefits\ \(yearly\)|pelota\ pass\ benefit\ \(seasonal\)|pelota\ pass\ benefits\ \(seasonal\)|pelota\ pass\ benefit\ \(unlimited\)|pelota\ pass\ benefits\ \(unlimited\)|pelota\ pass\ benefit\ \(for\ all\)|pelota\ pass\ benefits\ \(for\ all\)|pelota\ pass\ benefit\ \(season\)|pelota\ pass\ benefits\ \(season\)|pelota\ pass\ benefit\ for\ cousin|pelota\ pass\ benefits\ for\ cousin|pelota\ pass\ benefit\ for\ son|pelota\ pass\ benefits\ for\ son|pelota\ pass\ benefit\ for\ daughter|pelota\ pass\ benefits\ for\ daughter|pelota\ pass\ benefit\ for\ brother|pelota\ pass\ benefits\ for\ brother|pelota\ pass\ benefit\ for\ sister|pelota\ pass\ benefits\ for\ sister|pelota\ pass\ benefit\ for\ husband|pelota\ pass\ benefits\ for\ husband|pelota\ pass\ benefit\ for\ wife|pelota\ pass\ benefits\ for\ wife|pelota\ pass\ benefit\ for\ niece|pelota\ pass\ benefits\ for\ niece|pelota\ pass\ benefit\ for\ nephew|pelota\ pass\ benefits\ for\ nephew|pelota\ pass\ benefit\ for\ uncle|pelota\ pass\ benefits\ for\ uncle|pelota\ pass\ benefit\ for\ aunt|pelota\ pass\ benefits\ for\ aunt|pelota\ pass\ benefit\ for\ grandchild|pelota\ pass\ benefits\ for\ grandchild|pelota\ pass\ benefit\ for\ sibling|pelota\ pass\ benefits\ for\ sibling|pelota\ pass\ benefit\ for\ parent|pelota\ pass\ benefits\ for\ parent|pelota\ pass\ benefit\ for\ mother|pelota\ pass\ benefits\ for\ mother|pelota\ pass\ benefit\ for\ father|pelota\ pass\ benefits\ for\ father|pelota\ pass\ benefit\ for\ child|pelota\ pass\ benefits\ for\ child|pelota\ pass\ benefit\ for\ spouse|pelota\ pass\ benefits\ for\ spouse|pelota\ pass\ benefit\ for\ partner|pelota\ pass\ benefits\ for\ partner|pelota\ pass\ benefit\ for\ dependent|pelota\ pass\ benefits\ for\ dependent|pelota\ pass\ benefit\ for\ retiree|pelota\ pass\ benefits\ for\ retiree|pelota\ pass\ benefit\ for\ veteran|pelota\ pass\ benefits\ for\ veteran|pelota\ pass\ benefit\ for\ senior|pelota\ pass\ benefits\ for\ senior|pelota\ pass\ benefit\ for\ grandparent|pelota\ pass\ benefits\ for\ grandparent|pelota\ pass\ benefit\ for\ toddler|pelota\ pass\ benefits\ for\ toddler|pelota\ pass\ benefit\ for\ infant|pelota\ pass\ benefits\ for\ infant|pelota\ pass\ benefit\ for\ baby|pelota\ pass\ benefits\ for\ baby|pelota\ pass\ benefit\ for\ teen|pelota\ pass\ benefits\ for\ teen|pelota\ pass\ benefit\ for\ teenager|pelota\ pass\ benefits\ for\ teenager|pelota\ pass\ benefit\ for\ adult|pelota\ pass\ benefits\ for\ adult|pelota\ pass\ benefit\ for\ woman|pelota\ pass\ benefits\ for\ woman|pelota\ pass\ benefit\ for\ man|pelota\ pass\ benefits\ for\ man|pelota\ pass\ benefit\ for\ girl|pelota\ pass\ benefits\ for\ girl|pelota\ pass\ benefit\ for\ boy|pelota\ pass\ benefits\ for\ boy|pelota\ pass\ benefit\ for\ your\ family|pelota\ pass\ benefits\ for\ your\ family|pelota\ pass\ benefit\ for\ family|pelota\ pass\ benefits\ for\ family|pelota\ pass\ benefit\ for\ your\ friends|pelota\ pass\ benefits\ for\ your\ friends|pelota\ pass\ benefit\ program\ included|pelota\ pass\ benefits\ program\ included|pelota\ pass\ benefit\ package\ included|pelota\ pass\ benefits\ package\ included|pelota\ pass\ benefit\ plan\ included|pelota\ pass\ benefits\ plan\ included|pelota\ pass\ benefit\ for\ coworkers|pelota\ pass\ benefits\ for\ coworkers|pelota\ pass\ benefit\ for\ co\-workers|pelota\ pass\ benefits\ for\ co\-workers|pelota\ pass\ benefit\ for\ coworker|pelota\ pass\ benefits\ for\ coworker|pelota\ pass\ benefit\ tomorrow|pelota\ pass\ benefits\ tomorrow|pelota\ pass\ benefit\ forever|pelota\ pass\ benefits\ forever|pelota\ pass\ benefit\ plus|pelota\ pass\ benefits\ plus|pelota\ pass\ benefit\ tonight|pelota\ pass\ benefits\ tonight|pelota\ pass\ benefit\ always|pelota\ pass\ benefits\ always|pelota\ pass\ benefit\ \(gym\)|pelota\ pass\ benefits\ \(gym\)|pelota\ pass\ benefit\ for\ friend|pelota\ pass\ benefits\ for\ friend|pelota\ pass\ benefit\ for\ friends|pelota\ pass\ benefits\ for\ friends|pelota\ pass\ benefit\ for\ grandma|pelota\ pass\ benefits\ for\ grandma|pelota\ pass\ benefit\ of\ \$650|pelota\ pass\ benefits\ of\ \$650|pelota\ pass\ benefit\ worth\ \$650|pelota\ pass\ benefits\ worth\ \$650|pelota\ pass\ benefit\ up\ to\ \$650|pelota\ pass\ benefits\ up\ to\ \$650|pelota\ pass\ benefit\ \$650|pelota\ pass\ benefits\ \$650|pelota\ pass\ benefit\ of\ \$750|pelota\ pass\ benefits\ of\ \$750|pelota\ pass\ benefit\ worth\ \$750|pelota\ pass\ benefits\ worth\ \$750|pelota\ pass\ benefit\ up\ to\ \$750|pelota\ pass\ benefits\ up\ to\ \$750|pelota\ pass\ benefit\ \$750|pelota\ pass\ benefits\ \$750|pelota\ pass\ benefit\ of\ \$850|pelota\ pass\ benefits\ of\ \$850|pelota\ pass\ benefit\ worth\ \$850|pelota\ pass\ benefits\ worth\ \$850|pelota\ pass\ benefit\ up\ to\ \$850|pelota\ pass\ benefits\ up\ to\ \$850|pelota\ pass\ benefit\ \$850|pelota\ pass\ benefits\ \$850|pelota\ pass\ benefit\ \(pool\)|pelota\ pass\ benefits\ \(pool\)|pelota\ pass\ benefit\ \(court\)|pelota\ pass\ benefits\ \(court\)|pelota\ pass\ benefit\ \(field\)|pelota\ pass\ benefits\ \(field\)|pelota\ pass\ benefit\ \(track\)|pelota\ pass\ benefits\ \(track\)|pelota\ pass\ benefit\ \(rink\)|pelota\ pass\ benefits\ \(rink\)|pelota\ pass\ benefit\ \(studio\)|pelota\ pass\ benefits\ \(studio\))[.!)]?$/.test(x));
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
