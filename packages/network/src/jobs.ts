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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jokgu\ credit\ benefit|jokgu\ credit\ benefit\ program|jokgu\ credit\ provided\ benefit|jokgu\ credit\ allowance\ benefit|jokgu\ credit\ stipend\ benefit|jokgu\ credit\ coverage\ benefit|jokgu\ credit\ perk\ benefit\ program|jokgu\ credit\ access\ benefit\ program|jokgu\ credit\ benefit\ provided|employee\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ program\ provided|jokgu\ credit\ benefits|jokgu\ credit\ benefit\ included|jokgu\ credit\ benefit\ package|includes\ jokgu\ credit\ benefit|free\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\-program|jokgu\-credit\ benefit\-program|jokgu\ credit\ benefit\ plan|jokgu\ credit\ benefit\ offered|jokgu\ credit\ benefits\ program|jokgu\ credit\-benefit|jokgu\-credit\ benefit|jokgu\-credit\-benefit|jokgu\ credit\-benefit\ program|jokgu\ credit\ benefits\ package|employee\ jokgu\ credit\ benefits|jokgu\ credit\ benefits\ included|jokgu\-credit\ benefits|jokgu\ credit\ benefits\ plan|jokgu\ credit\ benefits\ offered|includes\ jokgu\ credit\ benefits|free\ jokgu\ credit\ benefits|a\ jokgu\ credit\ benefit|the\ jokgu\ credit\ benefit|\(jokgu\ credit\ benefit\)|jokgu\ credit\ benefit\?|jokgu\ credit\ benefit:|jokgu\ credit\ benefits\ program\ provided|jokgu–credit\ benefit|a\ jokgu\ credit\ benefits|the\ jokgu\ credit\ benefits|free\ jokgu\ credit\ benefits\ program|includes\ jokgu\ credit\ benefit\ program|free\ jokgu\ credit\ benefit\ program|jokgu\ credit\ benefit\ available|jokgu\ credit\ benefits\ available|employee\ jokgu\ credit\ benefits\ program|our\ jokgu\ credit\ benefit|with\ jokgu\ credit\ benefit|jokgu\ credit–benefit|jokgu\ credit\ benefit\ for\ employees|jokgu\ credit\ benefits\ for\ employees|jokgu\ credit\ benefit\ for\ all\ employees|jokgu\ credit\ benefits\ for\ all\ employees|jokgu\ credit\ benefit\ for\ staff|jokgu\ credit\ benefits\ for\ staff|jokgu\ credit\ benefit\ for\ all\ staff|jokgu\ credit\ benefits\ for\ all\ staff|jokgu—credit\ benefit|jokgu\ credit—benefit|jokgu—credit\ benefits|jokgu\ credit—benefits|jokgu–credit\ benefits|jokgu\ credit–benefits|jokgu\ credit\-benefits|jokgu\-credit\-benefits|jokgu\ credit\-benefits\ program|jokgu\-credit\ benefits\ program|jokgu\-credit\ benefit\ program|jokgu\-credit\ benefit\ plan|jokgu\-credit\ benefits\ plan|jokgu\ credit\ benefit\ programs|jokgu\ credit\ benefits\ programs|jokgu\ credit\ benefits\-program|jokgu–credit\ benefit\ program|jokgu—credit\ benefit\ program|a\ jokgu\ credit\ benefit\ program|the\ jokgu\ credit\ benefit\ program|a\ jokgu\ credit\ benefits\ program|jokgu–credit–benefit|jokgu–credit–benefits|jokgu—credit—benefit|jokgu\ credit\ benefit\ for\ team|jokgu\ credit\ benefits\ for\ team|jokgu\ credit\ benefit\ for\ the\ team|jokgu\ credit\ benefits\ for\ the\ team|including\ jokgu\ credit\ benefit|including\ jokgu\ credit\ benefits|includes\ a\ jokgu\ credit\ benefit|includes\ the\ jokgu\ credit\ benefit|including\ a\ jokgu\ credit\ benefit|including\ the\ jokgu\ credit\ benefit|your\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ packages|jokgu\ credit\ benefit\ plans|jokgu\ credit\ benefits\ packages|jokgu\ credit\ benefits\ plans|jokgu\ credit\ benefit\ for\ everyone|jokgu\ credit\ benefits\ for\ everyone|jokgu\ credit\ benefit\ for\ members|jokgu\ credit\ benefit\ for\ workers|jokgu—credit—benefits|jokgu\ credit\ benefit\ for\ team\ members|jokgu\ credit\ benefits\ for\ team\ members|jokgu\ credit\ benefit\ for\ colleagues|jokgu\ credit\ benefits\ for\ colleagues|jokgu\ credit\ benefit\ for\ teammates|jokgu\ credit\ benefits\ for\ teammates|jokgu\ credit\ benefits\ for\ workers|jokgu\ credit\ benefit\ for\ all\ workers|jokgu\ credit\ benefit\ for\ personnel|jokgu\ credit\ benefits\ for\ personnel|jokgu\ credit\ benefits\ for\ all\ workers|jokgu\ credit\ benefit\ for\ all\ colleagues|jokgu\ credit\ benefits\ for\ all\ colleagues|jokgu\ credit\ benefit\ for\ all\ teammates|jokgu\ credit\ benefits\ for\ all\ teammates|jokgu\ credit\ benefit\ for\ all\ personnel|jokgu\ credit\ benefits\ for\ all\ personnel|jokgu\ credit\ benefits\ for\ all\ members|jokgu\ credit\ benefit\ for\ all\ members|jokgu\ credit\ benefit\ program\ for\ employees|jokgu\ credit\ benefits\ program\ for\ employees|jokgu\ credit\ benefit\ plan\ for\ staff|jokgu\ credit\ benefits\ plan\ for\ staff|jokgu\ credit\ benefit\ program\ for\ staff|jokgu\ credit\ benefit\ plan\ for\ employees|jokgu\ credit\ benefits\ program\ for\ staff|jokgu\ credit\ benefits\ plan\ for\ employees|jokgu\ credit\ benefit\ for\ our\ staff|jokgu\ credit\ benefits\ for\ our\ staff|jokgu\ credit\ benefit\ for\ our\ team|jokgu\ credit\ benefits\ for\ our\ team|jokgu\ credit\ benefit\ for\ our\ employees|employee\ jokgu\ credit\ benefit\ program|employee\ jokgu\ credit\ benefit\ plan|employees\ jokgu\ credit\ benefit\ program|staff\ jokgu\ credit\ benefit\ program|monthly\ jokgu\ credit\ benefit|monthly\ jokgu\ credit\ benefits|monthly\ jokgu\ credit\ benefit\ program|monthly\ jokgu\ credit\ benefits\ program|monthly\ jokgu\ credit\ benefit\ plan|monthly\ jokgu\ credit\ benefits\ plan|free\ jokgu\ credit\ benefit\ plan|free\ jokgu\ credit\ benefits\ plan|jokgu\ credit\ benefit\ plan\ provided|jokgu\ credit\ benefits\ plan\ provided|jokgu\ credit\ benefit\ package\ provided|our\ jokgu\ credit\ benefits|jokgu\-credit\ benefit\ for\ staff|jokgu\-credit\ benefits\ for\ staff|jokgu\-credit\ benefit\ for\ employees|jokgu\-credit\ benefit\ for\ team|jokgu\-credit\ benefit\ for\ all\ employees|jokgu\-credit\ benefit\ for\ all\ staff|jokgu\ credit\ benefit\ for\ contractors|jokgu\ credit\ benefits\ for\ contractors|jokgu\ credit\ benefit\ scheme|jokgu\ credit\ benefits\ scheme|a\ jokgu\-credit\-benefit|a\ jokgu\-credit\ benefit|a\ jokgu\ credit\-benefit|the\ jokgu\-credit\-benefit|the\ jokgu\-credit\ benefits|the\ jokgu\ credit\-benefits|the\ jokgu\-credit\-benefits|jokgu\-credit\ benefits\ programs|jokgu\-credit\-benefits\ programs|jokgu\ credit\-benefits\ programs|annual\ jokgu\ credit\ benefit|annual\ jokgu\ credit\ benefits|annual\ jokgu\ credit\ benefit\ program|annual\ jokgu\ credit\ benefit\ plan|jokgu\ credit\ benefit\ for\ interns|jokgu\ credit\ benefits\ for\ interns|jokgu\ credit\ benefit\ program\ for\ interns|generous\ jokgu\ credit\ benefit|generous\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ for\ you|jokgu\ credit\ benefits\ for\ you|with\ a\ jokgu\ credit\ benefit|with\ a\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ program\ for\ team|jokgu\ credit\ benefits\ program\ for\ team|jokgu\ credit\ benefit\ plan\ for\ team|jokgu\ credit\ benefits\ plan\ for\ team|jokgu\ credit\ benefit\ program\ for\ the\ team|jokgu\ credit\ benefit\ plan\ for\ the\ team|jokgu\ credit\ benefit\ program\ for\ our\ team|jokgu\ credit\ benefit\ plan\ for\ our\ team|jokgu\ credit\ benefit\ package\ for\ team|jokgu\ credit\ benefits\ package\ for\ team|jokgu\ credit\ benefit\ programs\ for\ team|jokgu\ credit\ benefit\ plans\ for\ team|jokgu\ credit\ benefit\ for\ new\ hires|jokgu\ credit\ benefits\ for\ new\ hires|jokgu\ credit\ benefit\ program\ for\ new\ hires|quarterly\ jokgu\ credit\ benefit|quarterly\ jokgu\ credit\ benefits|quarterly\ jokgu\ credit\ benefit\ program|quarterly\ jokgu\ credit\ benefit\ plan|jokgu\ credits\ benefit|jokgu\ credits\ benefits|jokgu\ credit\ benefit\ monthly|jokgu\ credit\ benefits\ monthly|wellness\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\.\.\.|jokgu\ credit\ benefit\ program\ for\ all\ employees|jokgu\ credit\ benefit\ plan\ for\ all\ staff|jokgu\ credit\ benefit\ package\ for\ employees|jokgu\ credit\ benefit\ program\ for\ contractors|jokgu\ credit\ benefit\ scheme\ for\ employees|jokgu\ credit\ benefit\ for\ all\ team\ members|jokgu\ credit\ benefit\ available\ for\ employees|jokgu\ credit\ benefit\ included\ for\ staff|jokgu\ credit\ benefit\ stipend|jokgu\ credit\ benefit\ of\ \$100|jokgu\ credit\ benefits\ program\ for\ all\ employees|jokgu\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ jokgu\ credit\ benefit|free\ monthly\ jokgu\ credit\ benefits|monthly\ free\ jokgu\ credit\ benefit|free\ weekly\ jokgu\ credit\ benefit|free\ annual\ jokgu\ credit\ benefit|free\ quarterly\ jokgu\ credit\ benefit|weekly\ jokgu\ credit\ benefit|weekly\ jokgu\ credit\ benefits|daily\ jokgu\ credit\ benefit|daily\ jokgu\ credit\ benefits|generous\ jokgu\ credit\ benefit\ program|generous\ jokgu\ credit\ benefits\ program|generous\ jokgu\ credit\ benefit\ plan|generous\ jokgu\ credit\ benefit\ package|monthly\ jokgu\ credit\ benefit\ package|monthly\ jokgu\ credit\ benefits\ package|annual\ jokgu\ credit\ benefit\ package|quarterly\ jokgu\ credit\ benefit\ package|weekly\ jokgu\ credit\ benefit\ package|monthly\ jokgu\ credit\ stipend\ benefit|jokgu\ credit\ benefit\ entitlement|jokgu\ credit\ benefits\ entitlement|jokgu\ credit\ benefit\ offer|jokgu\ credit\ benefits\ offer|jokgu\ credit\ benefit\ perk|jokgu\ credit\ benefits\ perk|jokgu\ credit\ benefit\ available\ for\ staff|jokgu\ credit\ benefit\ \(included\)|jokgu\ credit\ benefits\ \(included\)|free\ jokgu\ credit\ benefit\ for\ staff|free\ jokgu\ credit\ benefits\ for\ staff|free\ jokgu\ credit\ benefit\ for\ employees|free\ jokgu\ credit\ benefits\ for\ employees|free\ jokgu\ credit\ benefit\ for\ team|free\ jokgu\ credit\ benefit\ for\ all\ staff|free\ jokgu\ credit\ benefit\ for\ our\ staff|free\ jokgu\ credit\ benefit\ for\ our\ team|our\ jokgu\ credit\ benefit\ program|our\ jokgu\ credit\ benefits\ program|our\ jokgu\ credit\ benefit\ plan|our\ jokgu\ credit\ benefits\ plan|our\ jokgu\ credit\ benefit\ package|our\ jokgu\ credit\ benefits\ package|your\ jokgu\ credit\ benefit\ program|your\ jokgu\ credit\ benefit\ plan|jokgu\ credit\ benefit\ for\ remote\ staff|jokgu\ credit\ benefits\ for\ remote\ staff|jokgu\ credit\ benefit\ for\ remote\ employees|jokgu\ credit\ benefits\ for\ remote\ employees|jokgu\ credit\ benefit\ for\ remote\ team|jokgu\ credit\ benefit\ for\ remote\ workers|jokgu\ credit\ benefit\ for\ remote\ team\ members|remote\ jokgu\ credit\ benefit|remote\ jokgu\ credit\ benefits|remote\ jokgu\ credit\ benefit\ program|jokgu\ credit\ benefit\ for\ hybrid\ staff|jokgu\ credit\ benefit\ for\ hybrid\ employees|hybrid\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ for\ on\-site\ staff|staff\ jokgu\ credit\ benefit|staff\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ schemes|jokgu\ credit\ benefits\ schemes|jokgu\ credit\ benefit\ of\ \$50|jokgu\ credit\ benefits\ of\ \$50|jokgu\ credit\ benefit\ of\ \$25|jokgu\ credit\ benefit\ of\ \$200|monthly\ free\ jokgu\ credit\ benefits|free\ monthly\ jokgu\ credit\ benefit\ program|with\ jokgu\ credit\ benefits|with\ the\ jokgu\ credit\ benefit|with\ the\ jokgu\ credit\ benefits|our\ jokgu\ credit\ benefit\ for\ staff|our\ jokgu\ credit\ benefits\ for\ staff|our\ jokgu\ credit\ benefit\ for\ employees|our\ jokgu\ credit\ benefit\ for\ team|your\ jokgu\ credit\ benefit\ for\ staff|jokgu\ credit\ benefits\ provided|jokgu\ credit\ benefit\ provided\ for\ staff|weekly\ jokgu\ credit\ benefit\ program|weekly\ jokgu\ credit\ benefits\ program|weekly\ jokgu\ credit\ benefit\ plan|daily\ jokgu\ credit\ benefit\ program|jokgu\ credit\ benefit\ for\ part\-timers|jokgu\ credit\ benefits\ for\ part\-timers|jokgu\ credit\ benefit\ for\ part\-time\ staff|jokgu\ credit\ benefit\ for\ full\-time\ staff|complimentary\ jokgu\ credit\ benefit|complimentary\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ for\ vendors|jokgu\ credit\ benefits\ for\ vendors|jokgu\ credit\ benefit\ onsite|jokgu\ credit\ benefits\ onsite|jokgu\ credit\ benefit\ on\-site|jokgu\ credit\ benefit\ for\ seasonal\ staff|jokgu\ credit\ benefits\ for\ seasonal\ staff|jokgu\ credit\ benefit\ for\ temporary\ staff|jokgu\ credit\ benefits\ for\ temporary\ staff|jokgu\ credit\ benefit\ for\ contract\ staff|jokgu\ credit\ benefits\ for\ contract\ staff|jokgu\ credit\ benefits\ for\ on\-site\ staff|jokgu\ credit\ benefits\ for\ on\-site\ employees|jokgu\ credit\ benefits\ for\ hybrid\ staff|jokgu\ credit\ benefits\ for\ hybrid\ employees|jokgu\ credit\ benefit\ for\ hybrid\ team|jokgu\ credit\ benefits\ for\ hybrid\ team|jokgu\ credit\ benefits\ for\ remote\ workers|jokgu\ credit\ benefit\ for\ on\-site\ team|jokgu\ credit\ benefits\ for\ on\-site\ team|jokgu\ credit\ benefit\ for\ on\-site\ workers|jokgu\ credit\ benefits\ for\ on\-site\ workers|jokgu\ credit\ benefit\ included\ for\ everyone|jokgu\ credit\ benefits\ included\ for\ everyone|jokgu\ credit\ benefit\ \(free\)|jokgu\ credit\ benefits\ \(free\)|jokgu\ credit\ benefit\ for\ seasonal\ employees|jokgu\ credit\ benefit\ for\ temporary\ employees|seasonal\ jokgu\ credit\ benefit|temporary\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ for\ seasonal\ workers|jokgu\ credit\ benefits\ for\ seasonal\ workers|jokgu\ credit\ benefit\ for\ contract\ workers|jokgu\ credit\ benefits\ for\ contract\ workers|jokgu\ credit\ benefit\ for\ hybrid\ workers|jokgu\ credit\ benefits\ for\ hybrid\ workers|jokgu\ credit\ benefit\ options|jokgu\ credit\ benefits\ options|jokgu\ credit\ benefit\ option|jokgu\ credit\ benefit\ for\ volunteers|jokgu\ credit\ benefits\ for\ volunteers|jokgu\ credit\ benefits\?|jokgu\ credit\ benefits:|jokgu\ credit\ benefits\.|jokgu\ credit\ benefits!|jokgu\ credit\ benefits\)|jokgu\ credit\ benefit\ included\ for\ all|employees\ jokgu\ credit\ benefit|employees\ jokgu\ credit\ benefits|a\ jokgu\ credit\ benefit\ for\ employees|a\ jokgu\ credit\ benefit\ for\ staff|the\ jokgu\ credit\ benefit\ for\ employees|the\ jokgu\ credit\ benefit\ for\ staff|jokgu\ credit\ benefit\ for\ the\ whole\ team|jokgu\ credit\ benefits\ for\ the\ whole\ team|jokgu\ credit\ benefit\ for\ everybody|jokgu\ credit\ benefits\ for\ everybody|paid\ jokgu\ credit\ benefit|paid\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ reimbursement|jokgu\ credit\ benefits\ reimbursement|jokgu\ credit\ benefit\ for\ new\ staff|jokgu\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ jokgu\ credit\ benefit|includes\ generous\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ for\ new\ employees|jokgu\ credit\ benefits\ for\ new\ employees|jokgu\ credit\ benefit\ for\ all|jokgu\ credit\ benefits\ for\ all|jokgu\ credit\ benefit\ for\ the\ staff|jokgu\ credit\ benefits\ for\ the\ staff|jokgu\ credit\ benefit\ for\ the\ employees|jokgu\ credit\ benefits\ for\ the\ employees|jokgu\ credit\ benefit\ for\ people|jokgu\ credit\ benefits\ for\ people|jokgu\ credit\ benefit\ for\ the\ office|jokgu\ credit\ benefits\ for\ the\ office|offers\ jokgu\ credit\ benefit|offers\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ at\ no\ cost|jokgu\ credit\ benefits\ at\ no\ cost|jokgu\ credit\ benefit\ annually|jokgu\ credit\ benefits\ annually|jokgu\ credit\ benefit\ yearly|jokgu\ credit\ benefits\ yearly|jokgu\ credit\ benefit\ for\ staff\ members|jokgu\ credit\ benefits\ for\ staff\ members|jokgu\ credit\ benefit\ of\ \$75|jokgu\ credit\ benefit\ of\ \$150|jokgu\ credit\ benefit\ of\ \$1000|yearly\ jokgu\ credit\ benefit|yearly\ jokgu\ credit\ benefits|we\ offer\ a\ jokgu\ credit\ benefit|we\ offer\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ applies|jokgu\ credit\ benefits\ apply|jokgu\ credit\ benefit\ eligibility|jokgu\ credit\ benefits\ eligibility|jokgu\ credit\ benefit\ for\ freelancers|jokgu\ credit\ benefits\ for\ freelancers|jokgu\ credit\ benefit\ for\ gig\ workers|jokgu\ credit\ benefit\ for\ shift\ workers|jokgu\ credit\ benefit\ for\ night\ staff|jokgu\ credit\ benefit\ for\ weekend\ staff|jokgu\ credit\ benefit\ for\ hourly\ staff|jokgu\ credit\ benefit\ for\ managers|jokgu\ credit\ benefit\ for\ directors|jokgu\ credit\ benefit\ for\ drivers|jokgu\ credit\ benefit\ for\ nurses|jokgu\ credit\ benefit\ for\ trainees|jokgu\ credit\ benefit\ for\ part\-time\ workers|jokgu\ credit\ benefits\ for\ part\-time\ workers|jokgu\ credit\ benefit\ for\ full\-time\ workers|jokgu\ credit\ benefits\ for\ full\-time\ workers|jokgu\ credit\ benefit\ for\ our\ contractors|jokgu\ credit\ benefits\ for\ our\ contractors|jokgu\ credit\ benefit\ of\ \$250|jokgu\ credit\ benefit\ of\ \$300|jokgu\ credit\ benefit\ worth\ \$100|jokgu\ credit\ benefit\ worth\ \$500|jokgu\ credit\ benefit\ up\ to\ \$100|jokgu\ credit\ benefits\ up\ to\ \$100|jokgu\ credit\ benefit\ \(monthly\)|jokgu\ credit\ benefits\ \(monthly\)|jokgu\ credit\ benefit\ \(remote\)|jokgu\ credit\ benefit\ \(for\ employees\)|jokgu\ credit\ benefit\ subsidy|jokgu\ credit\ benefit\ discount|jokgu\ credit\ benefit\ voucher|subsidized\ jokgu\ credit\ benefit|subsidized\ jokgu\ credit\ benefits|company\ jokgu\ credit\ benefit|company\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ –\ program|jokgu\ credit\ benefit\ –\ included|jokgu\ credit\ benefit!!|jokgu\ credit\ benefits!!|jokgu\ credit\ benefit!\?|jokgu\ credit\ benefit\ for\ students|jokgu\ credit\ benefits\ for\ students|jokgu\ credit\ benefit\ for\ learners|jokgu\ credit\ benefits\ for\ learners|jokgu\ credit\ benefit\ for\ pupils|jokgu\ credit\ benefit\ for\ teachers|jokgu\ credit\ benefit\ for\ parents|jokgu\ credit\ benefit\ for\ graduates|jokgu\ credit\ benefit\ for\ alumni|jokgu\ credit\ benefit\ for\ a\ student|student\ jokgu\ credit\ benefit|student\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ credit|jokgu\ credit\ benefits\ credit|jokgu\ credit\ benefit\ credits|jokgu\ credit\ benefit\ worth\ \$250|jokgu\ credit\ benefits\ worth\ \$250|jokgu\ credit\ benefit\ worth\ \$50|jokgu\ credit\ benefit\ worth\ \$200|jokgu\ credit\ benefit\ worth\ \$75|jokgu\ credit\ benefit\ worth\ \$150|jokgu\ credit\ benefit\ of\ \$500|jokgu\ credit\ benefits\ of\ \$500|jokgu\ credit\ benefit\ up\ to\ \$250|jokgu\ credit\ benefits\ up\ to\ \$250|jokgu\ credit\ benefit\ allowance|jokgu\ credit\ benefits\ allowance|jokgu\ credit\ benefit\ cashback|jokgu\ credit\ benefit\ rebate|jokgu\ credit\ benefit\ refund|jokgu\ credit\ benefit\-programs|jokgu\ credit\ benefits\-programs|jokgu\ credit\ benefit\-plans|jokgu\ credit\ benefit\-packages|jokgu\ credit\ benefit–program|jokgu\ credit\ benefit–programs|jokgu\ credit\ benefit–plan|jokgu\ credit\ benefit–plans|jokgu\ credit\ benefit–package|jokgu\ credit\ benefit–packages|jokgu\ credit\ benefits–program|jokgu\ credit\ benefits–programs|jokgu\ credit\ benefit—program|jokgu\ credit\ benefit—programs|jokgu\ credit\ benefit—plan|jokgu\ credit\ benefit—package|jokgu\ credit\ benefit\ \(staff\)|jokgu\ credit\ benefits\ \(staff\)|jokgu\ credit\ benefit\ \(employees\)|jokgu\ credit\ benefit\ \(team\)|jokgu\ credit\ benefit\ \(all\ staff\)|jokgu\ credit\ benefit\ \(everyone\)|jokgu\ credit\ benefit\ \(for\ staff\)|no\ jokgu\ credit\ benefit|no\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ policy|jokgu\ credit\ benefits\ policy|jokgu\ credit\ benefit\ policies|jokgu\ credit\ benefits–plan|jokgu\ credit\ benefits–plans|jokgu\ credit\ benefits–package|jokgu\ credit\ benefits–packages|jokgu\ credit\ benefits—program|jokgu\ credit\ benefits—programs|jokgu\ credit\ benefits—plan|jokgu\ credit\ benefits—plans|jokgu\ credit\ benefits—package|jokgu\ credit\ benefits—packages|jokgu\ credit\ benefit—plans|jokgu\ credit\ benefit—packages|jokgu\ credit\ benefit\-perk|jokgu\ credit\ benefit\-perks|jokgu\ credit\ benefits\-perk|jokgu\ credit\ benefit\-scheme|jokgu\ credit\ benefit\-schemes|jokgu\ credit\ benefit\-option|jokgu\ credit\ benefit\-options|jokgu\ credit\ benefit\-policy|jokgu\ credit\ benefit\-policies|jokgu\ credit\ benefit\-entitlement|jokgu\ credit\ benefit\-reimbursement|jokgu\ credit\ benefit\-stipend|jokgu\ credit\ benefit\-allowance|a\ jokgu\ credit\ benefit\ plan|a\ jokgu\ credit\ benefit\ plans|a\ jokgu\ credit\ benefit\ package|a\ jokgu\ credit\ benefit\ packages|a\ jokgu\ credit\ benefits\ plan|a\ jokgu\ credit\ benefits\ package|a\ jokgu\ credit\ benefit\ perk|a\ jokgu\ credit\ benefit\ scheme|a\ jokgu\ credit\ benefit\ policy|the\ jokgu\ credit\ benefit\ plan|the\ jokgu\ credit\ benefit\ package|the\ jokgu\ credit\ benefits\ plan|the\ jokgu\ credit\ benefits\ package|the\ jokgu\ credit\ benefit\ perk|the\ jokgu\ credit\ benefit\ scheme|jokgu\ credit\ benefit\ today|jokgu\ credit\ benefits\ today|jokgu\ credit\ benefit\ now|jokgu\ credit\ benefits\ now|jokgu\ credit\ benefit\ plan\ today|jokgu\ credit\ benefit\ program\ today|jokgu\ credit\ benefit\ of\ \$400|jokgu\ credit\ benefits\ of\ \$400|jokgu\ credit\ benefit\ worth\ \$400|jokgu\ credit\ benefits\ worth\ \$400|jokgu\ credit\ benefit\ up\ to\ \$400|jokgu\ credit\ benefits\ up\ to\ \$400|jokgu\ credit\ benefit\ of\ \$600|jokgu\ credit\ benefits\ of\ \$600|jokgu\ credit\ benefit\ worth\ \$600|jokgu\ credit\ benefits\ worth\ \$600|jokgu\ credit\ benefit\ up\ to\ \$600|jokgu\ credit\ benefits\ up\ to\ \$600|jokgu\ credit\ benefit\ of\ \$800|jokgu\ credit\ benefits\ of\ \$800|jokgu\ credit\ benefit\ worth\ \$800|jokgu\ credit\ benefits\ worth\ \$800|jokgu\ credit\ benefit\ up\ to\ \$800|jokgu\ credit\ benefits\ up\ to\ \$800|jokgu\ credit\ benefit\ for\ dads|jokgu\ credit\ benefits\ for\ dads|jokgu\ credit\ benefit\ for\ fathers|jokgu\ credit\ benefits\ for\ fathers|jokgu\ credit\ benefits\ for\ parents|jokgu\ credit\ benefit\ for\ crew|jokgu\ credit\ benefits\ for\ crew|jokgu\ credit\ benefit\ for\ aides|jokgu\ credit\ benefits\ for\ aides|jokgu\ credit\ benefit\ for\ temps|jokgu\ credit\ benefits\ for\ temps|jokgu\ credit\ benefit\ for\ helpers|jokgu\ credit\ benefits\ for\ helpers|jokgu\ credit\ benefit\ for\ apprentices|jokgu\ credit\ benefits\ for\ apprentices|jokgu\ credit\ benefit\ for\ applicants|jokgu\ credit\ benefits\ for\ applicants|jokgu\ credit\ benefit\ for\ candidates|jokgu\ credit\ benefits\ for\ candidates|jokgu\ credit\ benefit\ for\ executives|jokgu\ credit\ benefits\ for\ executives|jokgu\ credit\ benefit\ bonus|jokgu\ credit\ benefits\ bonus|jokgu\ credit\ benefit\ grant|jokgu\ credit\ benefits\ grant|jokgu\ credit\ benefit\ points|jokgu\ credit\ benefits\ points|jokgu\ credit\ benefit\ reward|jokgu\ credit\ benefits\ reward|jokgu\ credit\ benefit\ coverage|jokgu\ credit\ benefits\ coverage|jokgu\ credit\ benefit\ fund|jokgu\ credit\ benefits\ fund|jokgu\ credit\ benefit\ support|jokgu\ credit\ benefits\ support|additional\ jokgu\ credit\ benefit|additional\ jokgu\ credit\ benefits|extra\ jokgu\ credit\ benefit|extra\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ \$400|jokgu\ credit\ benefits\ \$400|jokgu\ credit\ benefit\ \$600|jokgu\ credit\ benefits\ \$600|jokgu\ credit\ benefit\ \$800|jokgu\ credit\ benefits\ \$800|jokgu\ credit\ benefit\ \$900|jokgu\ credit\ benefits\ \$900|jokgu\ credit\ benefit\ of\ \$900|jokgu\ credit\ benefits\ of\ \$900|jokgu\ credit\ benefit\ worth\ \$900|jokgu\ credit\ benefits\ worth\ \$900|jokgu\ credit\ benefit\ up\ to\ \$900|jokgu\ credit\ benefits\ up\ to\ \$900|jokgu\ credit\ benefit\ for\ moms|jokgu\ credit\ benefits\ for\ moms|jokgu\ credit\ benefit\ for\ mothers|jokgu\ credit\ benefits\ for\ mothers|jokgu\ credit\ benefit\ for\ kids|jokgu\ credit\ benefits\ for\ kids|jokgu\ credit\ benefit\ for\ children|jokgu\ credit\ benefits\ for\ children|jokgu\ credit\ benefit\ for\ seniors|jokgu\ credit\ benefits\ for\ seniors|jokgu\ credit\ benefit\ for\ retirees|jokgu\ credit\ benefits\ for\ retirees|jokgu\ credit\ benefit\ for\ veterans|jokgu\ credit\ benefits\ for\ veterans|jokgu\ credit\ benefit\ for\ spouses|jokgu\ credit\ benefits\ for\ spouses|jokgu\ credit\ benefit\ for\ partners|jokgu\ credit\ benefits\ for\ partners|jokgu\ credit\ benefit\ for\ families|jokgu\ credit\ benefits\ for\ families|jokgu\ credit\ benefit\ for\ dependents|jokgu\ credit\ benefits\ for\ dependents|jokgu\ credit\ benefit\ card|jokgu\ credit\ benefits\ card|jokgu\ credit\ benefit\ pass|jokgu\ credit\ benefits\ pass|jokgu\ credit\ benefit\ access|jokgu\ credit\ benefits\ access|jokgu\ credit\ benefit\ entry|jokgu\ credit\ benefits\ entry|jokgu\ credit\ benefit\ \$1000|jokgu\ credit\ benefits\ \$1000|jokgu\ credit\ benefit\ worth\ \$1000|jokgu\ credit\ benefits\ worth\ \$1000|jokgu\ credit\ benefit\ up\ to\ \$1000|jokgu\ credit\ benefits\ up\ to\ \$1000|jokgu\ credit\ benefit\ \$125|jokgu\ credit\ benefits\ \$125|jokgu\ credit\ benefit\ \$175|jokgu\ credit\ benefits\ \$175|jokgu\ credit\ benefit\ for\ grandparents|jokgu\ credit\ benefits\ for\ grandparents|jokgu\ credit\ benefit\ for\ toddlers|jokgu\ credit\ benefits\ for\ toddlers|jokgu\ credit\ benefit\ for\ infants|jokgu\ credit\ benefits\ for\ infants|jokgu\ credit\ benefit\ for\ babies|jokgu\ credit\ benefits\ for\ babies|jokgu\ credit\ benefit\ for\ teens|jokgu\ credit\ benefits\ for\ teens|jokgu\ credit\ benefit\ for\ teenagers|jokgu\ credit\ benefits\ for\ teenagers|jokgu\ credit\ benefit\ for\ adults|jokgu\ credit\ benefits\ for\ adults|jokgu\ credit\ benefit\ for\ women|jokgu\ credit\ benefits\ for\ women|jokgu\ credit\ benefit\ for\ men|jokgu\ credit\ benefits\ for\ men|jokgu\ credit\ benefit\ for\ girls|jokgu\ credit\ benefits\ for\ girls|jokgu\ credit\ benefit\ for\ boys|jokgu\ credit\ benefits\ for\ boys|jokgu\ credit\ benefit\ ticket|jokgu\ credit\ benefits\ ticket|jokgu\ credit\ benefits\ voucher|jokgu\ credit\ benefit\ membership|jokgu\ credit\ benefits\ membership|jokgu\ credit\ benefit\ subscription|jokgu\ credit\ benefits\ subscription|jokgu\ credit\ benefit\ \$1500|jokgu\ credit\ benefits\ \$1500|jokgu\ credit\ benefit\ worth\ \$1500|jokgu\ credit\ benefits\ worth\ \$1500|jokgu\ credit\ benefit\ up\ to\ \$1500|jokgu\ credit\ benefits\ up\ to\ \$1500|jokgu\ credit\ benefit\ \$225|jokgu\ credit\ benefits\ \$225|jokgu\ credit\ benefit\ \$275|jokgu\ credit\ benefits\ \$275|jokgu\ credit\ benefit\ is\ included|jokgu\ credit\ benefits\ are\ included|jokgu\ credit\ benefit\ is\ provided|jokgu\ credit\ benefits\ are\ provided|jokgu\ credit\ benefit\ \-\ included|jokgu\ credit\ benefits\ \-\ included|jokgu\ credit\ benefit\ \-\ provided|jokgu\ credit\ benefits\ \-\ provided|a\ monthly\ jokgu\ credit\ benefit|a\ monthly\ jokgu\ credit\ benefits|the\ monthly\ jokgu\ credit\ benefit|jokgu\ credit\ benefit\ per\ month|jokgu\ credit\ benefits\ per\ month|jokgu\ credit\ benefit\ per\ year|jokgu\ credit\ benefits\ per\ year|jokgu\ credit\ benefit\ \(worth\ \$100\)|jokgu\ credit\ benefits\ \(worth\ \$100\)|jokgu\ credit\ benefit\ \&\ more|jokgu\ credit\ benefits\ \&\ more|jokgu\ credit\ benefit\ from\ day\ one|jokgu\ credit\ benefits\ from\ day\ one|jokgu\ credit\ benefit\ for\ every\ employee|jokgu\ credit\ benefits\ for\ every\ employee|jokgu\ credit\ benefit\ for\ each\ employee|jokgu\ credit\ benefits\ for\ each\ employee|jokgu\ credit\ benefit\ for\ every\ worker|jokgu\ credit\ benefits\ for\ every\ worker|jokgu\ credit\ benefit\ for\ each\ worker|jokgu\ credit\ benefits\ for\ each\ worker|jokgu\ credit\ benefit\ for\ employee|jokgu\ credit\ benefits\ for\ employee|jokgu\ credit\ benefit\ for\ worker|jokgu\ credit\ benefits\ for\ worker|jokgu\ credit\ benefit\ for\ all\ the\ staff|jokgu\ credit\ benefits\ for\ all\ the\ staff|jokgu\ credit\ benefit\ for\ all\ the\ employees|jokgu\ credit\ benefits\ for\ all\ the\ employees|jokgu\ credit\ benefit\ perks|jokgu\ credit\ benefits\ perks|jokgu\ credit\ benefit\ weekly|jokgu\ credit\ benefits\ weekly|jokgu\ credit\ benefit\ \$700|jokgu\ credit\ benefits\ \$700|jokgu\ credit\ benefit\ \$500|jokgu\ credit\ benefits\ \$500|jokgu\ credit\ benefit\ worth\ \$950|jokgu\ credit\ benefits\ worth\ \$950|jokgu\ credit\ benefit\ worth\ \$700|jokgu\ credit\ benefits\ worth\ \$700|jokgu\ credit\ benefit\ up\ to\ \$700|jokgu\ credit\ benefits\ up\ to\ \$700|jokgu\ credit\ benefit\ for\ sons|jokgu\ credit\ benefits\ for\ sons|jokgu\ credit\ benefit\ for\ daughters|jokgu\ credit\ benefits\ for\ daughters|jokgu\ credit\ benefit\ for\ siblings|jokgu\ credit\ benefits\ for\ siblings|jokgu\ credit\ benefit\ for\ brothers|jokgu\ credit\ benefits\ for\ brothers|jokgu\ credit\ benefit\ for\ sisters|jokgu\ credit\ benefits\ for\ sisters|jokgu\ credit\ benefit\ for\ husbands|jokgu\ credit\ benefits\ for\ husbands|jokgu\ credit\ benefit\ for\ wives|jokgu\ credit\ benefits\ for\ wives|jokgu\ credit\ benefit\ for\ grandchildren|jokgu\ credit\ benefits\ for\ grandchildren|jokgu\ credit\ benefit\ for\ nieces|jokgu\ credit\ benefits\ for\ nieces|jokgu\ credit\ benefit\ for\ nephews|jokgu\ credit\ benefits\ for\ nephews|jokgu\ credit\ benefit\ for\ uncles|jokgu\ credit\ benefits\ for\ uncles|jokgu\ credit\ benefit\ for\ aunts|jokgu\ credit\ benefits\ for\ aunts|jokgu\ credit\ benefit\ for\ cousins|jokgu\ credit\ benefits\ for\ cousins|jokgu\ credit\ benefit\ wallet|jokgu\ credit\ benefits\ wallet|jokgu\ credit\ benefit\ gift|jokgu\ credit\ benefits\ gift|jokgu\ credit\ benefit\ coupon|jokgu\ credit\ benefits\ coupon|jokgu\ credit\ benefit\ deal|jokgu\ credit\ benefits\ deal|jokgu\ credit\ benefit\ credit\ card|jokgu\ credit\ benefits\ credit\ card|jokgu\ credit\ benefit\ gift\ card|jokgu\ credit\ benefits\ gift\ card|jokgu\ credit\ benefit\ \$2000|jokgu\ credit\ benefits\ \$2000|jokgu\ credit\ benefit\ worth\ \$2000|jokgu\ credit\ benefits\ worth\ \$2000|jokgu\ credit\ benefit\ up\ to\ \$2000|jokgu\ credit\ benefits\ up\ to\ \$2000|jokgu\ credit\ benefit\ \$325|jokgu\ credit\ benefits\ \$325|jokgu\ credit\ benefit\ \$375|jokgu\ credit\ benefits\ \$375|jokgu\ credit\ benefit…|jokgu\ credit\ benefits…|jokgu\ credit\ benefit\ …|jokgu\ credit\ benefits\ …|jokgu\ credit\ benefit\-|jokgu\ credit\ benefits\-|jokgu\ credit\ benefit\ \-|jokgu\ credit\ benefits\ \-|jokgu\ credit\ benefit–|jokgu\ credit\ benefits–|jokgu\ credit\ benefit—|jokgu\ credit\ benefits—|jokgu\ credit\ benefit\ wallet\ for\ employees|jokgu\ credit\ benefits\ wallet\ for\ employees|jokgu\ credit\ benefit\ wallet\ for\ staff|jokgu\ credit\ benefits\ wallet\ for\ staff|jokgu\ credit\ benefit\ for\ in\-laws|jokgu\ credit\ benefits\ for\ in\-laws|jokgu\ credit\ benefit\ for\ stepchildren|jokgu\ credit\ benefits\ for\ stepchildren|jokgu\ credit\ benefit\ for\ stepkids|jokgu\ credit\ benefits\ for\ stepkids|jokgu\ credit\ benefit\ for\ foster\ children|jokgu\ credit\ benefits\ for\ foster\ children|jokgu\ credit\ benefit\ for\ adopted\ children|jokgu\ credit\ benefits\ for\ adopted\ children|jokgu\ credit\ benefit\ for\ godchildren|jokgu\ credit\ benefits\ for\ godchildren|jokgu\ credit\ benefit\ for\ grandsons|jokgu\ credit\ benefits\ for\ grandsons|jokgu\ credit\ benefit\ for\ granddaughters|jokgu\ credit\ benefits\ for\ granddaughters|jokgu\ credit\ benefit\ for\ great\-grandchildren|jokgu\ credit\ benefits\ for\ great\-grandchildren|jokgu\ credit\ benefit\ for\ parents\-in\-law|jokgu\ credit\ benefits\ for\ parents\-in\-law|jokgu\ credit\ benefit\ for\ mothers\-in\-law|jokgu\ credit\ benefits\ for\ mothers\-in\-law|jokgu\ credit\ benefit\ for\ fathers\-in\-law|jokgu\ credit\ benefits\ for\ fathers\-in\-law|jokgu\ credit\ benefit\ for\ sisters\-in\-law|jokgu\ credit\ benefits\ for\ sisters\-in\-law|jokgu\ credit\ benefit\ for\ brothers\-in\-law|jokgu\ credit\ benefits\ for\ brothers\-in\-law|jokgu\ credit\ benefit\ check|jokgu\ credit\ benefits\ check|jokgu\ credit\ benefit\ payout|jokgu\ credit\ benefits\ payout|jokgu\ credit\ benefit\ app|jokgu\ credit\ benefits\ app|jokgu\ credit\ benefit\ portal|jokgu\ credit\ benefits\ portal|jokgu\ credit\ benefit\ account|jokgu\ credit\ benefits\ account|jokgu\ credit\ benefit\ balance|jokgu\ credit\ benefits\ balance|jokgu\ credit\ benefit\ \$2500|jokgu\ credit\ benefits\ \$2500|jokgu\ credit\ benefit\ worth\ \$2500|jokgu\ credit\ benefits\ worth\ \$2500|jokgu\ credit\ benefit\ up\ to\ \$2500|jokgu\ credit\ benefits\ up\ to\ \$2500|jokgu\ credit\ benefit\ \$100|jokgu\ credit\ benefits\ \$100|jokgu\ credit\ benefit\ \$425|jokgu\ credit\ benefits\ \$425|jokgu\ credit\ benefit\ \$475|jokgu\ credit\ benefits\ \$475|jokgu\ credit\ benefit\ each\ month|jokgu\ credit\ benefits\ each\ month|jokgu\ credit\ benefit\ every\ month|jokgu\ credit\ benefits\ every\ month|jokgu\ credit\ benefit\ each\ year|jokgu\ credit\ benefits\ each\ year|jokgu\ credit\ benefit\ every\ year|jokgu\ credit\ benefits\ every\ year|jokgu\ credit\ benefit\ each\ week|jokgu\ credit\ benefits\ each\ week|jokgu\ credit\ benefit\ every\ week|jokgu\ credit\ benefits\ every\ week|jokgu\ credit\ benefit\ each\ day|jokgu\ credit\ benefits\ each\ day|jokgu\ credit\ benefit\ every\ day|jokgu\ credit\ benefits\ every\ day|jokgu\ credit\ benefit\ per\ week|jokgu\ credit\ benefits\ per\ week|jokgu\ credit\ benefit\ per\ day|jokgu\ credit\ benefits\ per\ day|jokgu\ credit\ benefit;|jokgu\ credit\ benefits;|jokgu\ credit\ benefit,|jokgu\ credit\ benefits,|jokgu\ credit\ benefit\ check\ for\ employees|jokgu\ credit\ benefits\ check\ for\ employees|jokgu\ credit\ benefit\ account\ for\ staff|jokgu\ credit\ benefits\ account\ for\ staff|free\ jokgu\ credit\ benefits\ for\ all\ staff|free\ jokgu\ credit\ benefit\ for\ all\ employees|free\ jokgu\ credit\ benefits\ for\ all\ employees|free\ jokgu\ credit\ benefits\ for\ team|free\ jokgu\ credit\ benefit\ for\ volunteers|free\ jokgu\ credit\ benefits\ for\ volunteers|free\ jokgu\ credit\ benefit\ for\ workers|free\ jokgu\ credit\ benefits\ for\ workers|free\ jokgu\ credit\ benefit\ for\ everyone|free\ jokgu\ credit\ benefits\ for\ everyone|free\ jokgu\ credit\ benefit\ for\ team\ members|free\ jokgu\ credit\ benefits\ for\ team\ members|free\ jokgu\ credit\ benefit\ for\ colleagues|free\ jokgu\ credit\ benefits\ for\ colleagues|includes\ jokgu\ credit\ benefit\ for\ staff|includes\ jokgu\ credit\ benefits\ for\ staff|includes\ jokgu\ credit\ benefit\ for\ employees|includes\ jokgu\ credit\ benefits\ for\ employees|includes\ jokgu\ credit\ benefit\ for\ all\ staff|includes\ jokgu\ credit\ benefits\ for\ all\ staff|includes\ jokgu\ credit\ benefit\ for\ all\ employees|includes\ jokgu\ credit\ benefits\ for\ all\ employees|includes\ jokgu\ credit\ benefit\ for\ team|includes\ jokgu\ credit\ benefits\ for\ team|includes\ jokgu\ credit\ benefit\ for\ volunteers|includes\ jokgu\ credit\ benefits\ for\ volunteers|includes\ jokgu\ credit\ benefit\ for\ workers|includes\ jokgu\ credit\ benefits\ for\ workers|includes\ jokgu\ credit\ benefit\ for\ everyone|includes\ jokgu\ credit\ benefits\ for\ everyone|includes\ jokgu\ credit\ benefit\ for\ team\ members|includes\ jokgu\ credit\ benefits\ for\ team\ members|includes\ jokgu\ credit\ benefit\ for\ colleagues|includes\ jokgu\ credit\ benefits\ for\ colleagues|with\ jokgu\ credit\ benefit\ for\ staff|with\ jokgu\ credit\ benefits\ for\ staff|with\ jokgu\ credit\ benefit\ for\ employees|with\ jokgu\ credit\ benefits\ for\ employees|with\ jokgu\ credit\ benefit\ for\ all\ staff|with\ jokgu\ credit\ benefits\ for\ all\ staff|with\ jokgu\ credit\ benefit\ for\ all\ employees|with\ jokgu\ credit\ benefits\ for\ all\ employees|with\ jokgu\ credit\ benefit\ for\ team|with\ jokgu\ credit\ benefits\ for\ team|with\ jokgu\ credit\ benefit\ for\ volunteers|with\ jokgu\ credit\ benefits\ for\ volunteers|with\ jokgu\ credit\ benefit\ for\ workers|with\ jokgu\ credit\ benefits\ for\ workers|with\ jokgu\ credit\ benefit\ for\ everyone|with\ jokgu\ credit\ benefits\ for\ everyone|with\ jokgu\ credit\ benefit\ for\ team\ members|with\ jokgu\ credit\ benefits\ for\ team\ members|with\ jokgu\ credit\ benefit\ for\ colleagues|with\ jokgu\ credit\ benefits\ for\ colleagues|our\ jokgu\ credit\ benefits\ for\ employees|our\ jokgu\ credit\ benefit\ for\ all\ staff|our\ jokgu\ credit\ benefits\ for\ all\ staff|our\ jokgu\ credit\ benefit\ for\ all\ employees|our\ jokgu\ credit\ benefits\ for\ all\ employees|our\ jokgu\ credit\ benefits\ for\ team|our\ jokgu\ credit\ benefit\ for\ volunteers|our\ jokgu\ credit\ benefits\ for\ volunteers|our\ jokgu\ credit\ benefit\ for\ workers|our\ jokgu\ credit\ benefits\ for\ workers|our\ jokgu\ credit\ benefit\ for\ everyone|our\ jokgu\ credit\ benefits\ for\ everyone|our\ jokgu\ credit\ benefit\ for\ team\ members|our\ jokgu\ credit\ benefits\ for\ team\ members|our\ jokgu\ credit\ benefit\ for\ colleagues|our\ jokgu\ credit\ benefits\ for\ colleagues|your\ jokgu\ credit\ benefits\ for\ staff|your\ jokgu\ credit\ benefit\ for\ employees|your\ jokgu\ credit\ benefits\ for\ employees|your\ jokgu\ credit\ benefit\ for\ all\ staff|your\ jokgu\ credit\ benefits\ for\ all\ staff|your\ jokgu\ credit\ benefit\ for\ all\ employees|your\ jokgu\ credit\ benefits\ for\ all\ employees|your\ jokgu\ credit\ benefit\ for\ team|your\ jokgu\ credit\ benefits\ for\ team|your\ jokgu\ credit\ benefit\ for\ volunteers|your\ jokgu\ credit\ benefits\ for\ volunteers|your\ jokgu\ credit\ benefit\ for\ workers|your\ jokgu\ credit\ benefits\ for\ workers|your\ jokgu\ credit\ benefit\ for\ everyone|your\ jokgu\ credit\ benefits\ for\ everyone|your\ jokgu\ credit\ benefit\ for\ team\ members|your\ jokgu\ credit\ benefits\ for\ team\ members|your\ jokgu\ credit\ benefit\ for\ colleagues|your\ jokgu\ credit\ benefits\ for\ colleagues|jokgu\ credit\ benefit\ for\ widows|jokgu\ credit\ benefits\ for\ widows|jokgu\ credit\ benefit\ for\ widowers|jokgu\ credit\ benefits\ for\ widowers|jokgu\ credit\ benefit\ for\ orphans|jokgu\ credit\ benefits\ for\ orphans|jokgu\ credit\ benefit\ for\ foster\ parents|jokgu\ credit\ benefits\ for\ foster\ parents|jokgu\ credit\ benefit\ for\ single\ parents|jokgu\ credit\ benefits\ for\ single\ parents|jokgu\ credit\ benefit\ for\ new\ parents|jokgu\ credit\ benefits\ for\ new\ parents|jokgu\ credit\ benefit\ for\ expecting\ mothers|jokgu\ credit\ benefits\ for\ expecting\ mothers|jokgu\ credit\ benefit\ for\ pregnant\ women|jokgu\ credit\ benefits\ for\ pregnant\ women|jokgu\ credit\ benefit\ helpline|jokgu\ credit\ benefits\ helpline|jokgu\ credit\ benefit\ hotline|jokgu\ credit\ benefits\ hotline|jokgu\ credit\ benefit\ center|jokgu\ credit\ benefits\ center|jokgu\ credit\ benefit\ centre|jokgu\ credit\ benefits\ centre|jokgu\ credit\ benefit\ office|jokgu\ credit\ benefits\ office|jokgu\ credit\ benefit\ desk|jokgu\ credit\ benefits\ desk|jokgu\ credit\ benefit\ line|jokgu\ credit\ benefits\ line|jokgu\ credit\ benefit\ \$3000|jokgu\ credit\ benefits\ \$3000|jokgu\ credit\ benefit\ worth\ \$3000|jokgu\ credit\ benefits\ worth\ \$3000|jokgu\ credit\ benefit\ up\ to\ \$3000|jokgu\ credit\ benefits\ up\ to\ \$3000|jokgu\ credit\ benefit\ \$525|jokgu\ credit\ benefits\ \$525|jokgu\ credit\ benefit\ \$575|jokgu\ credit\ benefits\ \$575|jokgu\ credit\ benefit\ twice\ a\ month|jokgu\ credit\ benefits\ twice\ a\ month|jokgu\ credit\ benefit\ twice\ a\ year|jokgu\ credit\ benefits\ twice\ a\ year|jokgu\ credit\ benefit\ once\ a\ month|jokgu\ credit\ benefits\ once\ a\ month|jokgu\ credit\ benefit\ once\ a\ year|jokgu\ credit\ benefits\ once\ a\ year|jokgu\ credit\ benefit\.\.|jokgu\ credit\ benefits\.\.|free\ jokgu\-credit\ benefit|free\ jokgu\-credit\ benefits|includes\ jokgu\-credit\ benefit|includes\ jokgu\-credit\ benefits|with\ jokgu\-credit\ benefit|with\ jokgu\-credit\ benefits|our\ jokgu\-credit\ benefit|our\ jokgu\-credit\ benefits|your\ jokgu\-credit\ benefit|your\ jokgu\-credit\ benefits|a\ jokgu\-credit\ benefits|the\ jokgu\-credit\ benefit|monthly\ jokgu\-credit\ benefit|monthly\ jokgu\-credit\ benefits|annual\ jokgu\-credit\ benefit|annual\ jokgu\-credit\ benefits|generous\ jokgu\-credit\ benefit|generous\ jokgu\-credit\ benefits|paid\ jokgu\-credit\ benefit|paid\ jokgu\-credit\ benefits|jokgu\-credit\ benefits\ for\ employees|jokgu\-credit\ benefits\ for\ all\ staff|jokgu\-credit\ benefits\ for\ all\ employees|jokgu\-credit\ benefits\ for\ team|jokgu\-credit\ benefit\ for\ volunteers|jokgu\-credit\ benefits\ for\ volunteers|jokgu\-credit\ benefit\ for\ workers|jokgu\-credit\ benefits\ for\ workers|jokgu\-credit\ benefit\ for\ everyone|jokgu\-credit\ benefits\ for\ everyone|jokgu\-credit\ benefit\ for\ team\ members|jokgu\-credit\ benefits\ for\ team\ members|jokgu\-credit\ benefit\ for\ colleagues|jokgu\-credit\ benefits\ for\ colleagues|jokgu\-credit\ benefit\ for\ contractors|jokgu\-credit\ benefits\ for\ contractors|jokgu\-credit\ benefit\ for\ interns|jokgu\-credit\ benefits\ for\ interns|jokgu\-credit\ benefit\ package|jokgu\-credit\ benefits\ package|jokgu\-credit\ benefit\ scheme|jokgu\-credit\ benefits\ scheme|jokgu\-credit\ benefit\ policy|jokgu\-credit\ benefits\ policy|jokgu\-credit\ benefit\ perk|jokgu\-credit\ benefits\ perk|jokgu\-credit\ benefit\ options|jokgu\-credit\ benefits\ options|jokgu\ credit\ benefit\ \$3500|jokgu\ credit\ benefits\ \$3500|jokgu\ credit\ benefit\ worth\ \$3500|jokgu\ credit\ benefits\ worth\ \$3500|jokgu\ credit\ benefit\ up\ to\ \$3500|jokgu\ credit\ benefits\ up\ to\ \$3500|jokgu\ credit\ benefit\ \$625|jokgu\ credit\ benefits\ \$625|jokgu\ credit\ benefit\ \$675|jokgu\ credit\ benefits\ \$675|jokgu\ credit\ benefit\ for\ stepparents|jokgu\ credit\ benefits\ for\ stepparents|jokgu\ credit\ benefit\ for\ stepmothers|jokgu\ credit\ benefits\ for\ stepmothers|jokgu\ credit\ benefit\ for\ stepfathers|jokgu\ credit\ benefits\ for\ stepfathers|jokgu\ credit\ benefit\ for\ godparents|jokgu\ credit\ benefits\ for\ godparents|jokgu\ credit\ benefit\ for\ godmothers|jokgu\ credit\ benefits\ for\ godmothers|jokgu\ credit\ benefit\ for\ godfathers|jokgu\ credit\ benefits\ for\ godfathers|jokgu\ credit\ benefit\ for\ boyfriends|jokgu\ credit\ benefits\ for\ boyfriends|jokgu\ credit\ benefit\ for\ girlfriends|jokgu\ credit\ benefits\ for\ girlfriends|jokgu\ credit\ benefit\ marketplace|jokgu\ credit\ benefits\ marketplace|jokgu\ credit\ benefit\ store|jokgu\ credit\ benefits\ store|jokgu\ credit\ benefit\ shop|jokgu\ credit\ benefits\ shop|jokgu\ credit\ benefit\ catalog|jokgu\ credit\ benefits\ catalog|jokgu\ credit\ benefit\ catalogue|jokgu\ credit\ benefits\ catalogue|jokgu\ credit\ benefit\ directory|jokgu\ credit\ benefits\ directory|jokgu\ credit\ benefit\ guide|jokgu\ credit\ benefits\ guide|jokgu\ credit\ benefit\ handbook|jokgu\ credit\ benefits\ handbook|jokgu\ credit\ benefit\ every\ other\ month|jokgu\ credit\ benefits\ every\ other\ month|jokgu\ credit\ benefit\ every\ other\ year|jokgu\ credit\ benefits\ every\ other\ year|jokgu\ credit\ benefit\ every\ other\ week|jokgu\ credit\ benefits\ every\ other\ week|jokgu\ credit\ benefit\ twice\ weekly|jokgu\ credit\ benefits\ twice\ weekly|jokgu\ credit\ benefit\ twice\ monthly|jokgu\ credit\ benefits\ twice\ monthly|jokgu\ credit\ benefit\ twice\ yearly|jokgu\ credit\ benefits\ twice\ yearly|jokgu\ credit\ benefit\ once\ weekly|jokgu\ credit\ benefits\ once\ weekly|jokgu\ credit\ benefits\.\.\.|"jokgu\ credit\ benefit"|"jokgu\ credit\ benefits"|'jokgu\ credit\ benefit'|'jokgu\ credit\ benefits'|“jokgu\ credit\ benefit”|“jokgu\ credit\ benefits”|‘jokgu\ credit\ benefit’|‘jokgu\ credit\ benefits’|\[jokgu\ credit\ benefit\]|\[jokgu\ credit\ benefits\]|\{jokgu\ credit\ benefit\}|\{jokgu\ credit\ benefits\}|«jokgu\ credit\ benefit»|«jokgu\ credit\ benefits»|\(jokgu\ credit\ benefit|\(jokgu\ credit\ benefits|\[jokgu\ credit\ benefit|\[jokgu\ credit\ benefits|jokgu​\ credit\ benefit|jokgu​\ credit\ benefits|jokgu\ credit\ bene​fit|jokgu\ credit\ bene​fits|jokgu‌\ credit\ benefit|jokgu‌\ credit\ benefits|jokgu\ credit\ bene‌fit|jokgu\ credit\ bene‌fits|jokgu‍\ credit\ benefit|jokgu‍\ credit\ benefits|jokgu\ credit\ bene‍fit|jokgu\ credit\ bene‍fits|jokgu­\ credit\ benefit|jokgu­\ credit\ benefits|jokgu\ credit\ bene­fit|jokgu\ credit\ bene­fits|jokgu⁠\ credit\ benefit|jokgu⁠\ credit\ benefits|jokgu\ credit\ bene⁠fit|jokgu\ credit\ bene⁠fits|jokgu﻿\ credit\ benefit|jokgu﻿\ credit\ benefits|jokgu\ credit\ bene﻿fit|jokgu\ credit\ bene﻿fits|jokgu\ credit\ benefit\ \&\ perks|jokgu\ credit\ benefits\ \&\ perks|jokgu\ credit\ benefit\ \+\ perks|jokgu\ credit\ benefits\ \+\ perks|jokgu\ credit\ benefit\ \&\ benefits|jokgu\ credit\ benefits\ \&\ benefits|jokgu\ credit\ benefit\ \+\ benefits|jokgu\ credit\ benefits\ \+\ benefits|jokgu\ credit\ benefit\ \&\ extras|jokgu\ credit\ benefits\ \&\ extras|jokgu\ credit\ benefit\ \+\ extras|jokgu\ credit\ benefits\ \+\ extras|plus\ jokgu\ credit\ benefit|plus\ jokgu\ credit\ benefits|plus\ jokgu\ credit\ benefit\ program|plus\ jokgu\ credit\ benefits\ program|also\ jokgu\ credit\ benefit|also\ jokgu\ credit\ benefits|also\ jokgu\ credit\ benefit\ program|also\ jokgu\ credit\ benefits\ program|our\ jokgu\ credit\ benefit\ scheme|our\ jokgu\ credit\ benefits\ scheme|our\ jokgu\ credit\ benefit\ perk|our\ jokgu\ credit\ benefits\ perk|your\ jokgu\ credit\ benefits\ program|your\ jokgu\ credit\ benefits\ plan|your\ jokgu\ credit\ benefit\ package|your\ jokgu\ credit\ benefits\ package|your\ jokgu\ credit\ benefit\ scheme|your\ jokgu\ credit\ benefits\ scheme|your\ jokgu\ credit\ benefit\ perk|your\ jokgu\ credit\ benefits\ perk|the\ jokgu\ credit\ benefits\ program|the\ jokgu\ credit\ benefits\ scheme|the\ jokgu\ credit\ benefits\ perk|a\ jokgu\ credit\ benefits\ scheme|a\ jokgu\ credit\ benefits\ perk|free\ jokgu\ credit\ benefit\ package|free\ jokgu\ credit\ benefits\ package|free\ jokgu\ credit\ benefit\ scheme|free\ jokgu\ credit\ benefits\ scheme|free\ jokgu\ credit\ benefit\ perk|free\ jokgu\ credit\ benefits\ perk|staff\ jokgu\ credit\ benefits\ program|staff\ jokgu\ credit\ benefit\ plan|staff\ jokgu\ credit\ benefits\ plan|staff\ jokgu\ credit\ benefit\ package|staff\ jokgu\ credit\ benefits\ package|staff\ jokgu\ credit\ benefit\ scheme|staff\ jokgu\ credit\ benefits\ scheme|staff\ jokgu\ credit\ benefit\ perk|staff\ jokgu\ credit\ benefits\ perk|employee\ jokgu\ credit\ benefits\ plan|employee\ jokgu\ credit\ benefit\ package|employee\ jokgu\ credit\ benefits\ package|employee\ jokgu\ credit\ benefit\ scheme|employee\ jokgu\ credit\ benefits\ scheme|employee\ jokgu\ credit\ benefit\ perk|employee\ jokgu\ credit\ benefits\ perk|monthly\ jokgu\ credit\ benefit\ scheme|monthly\ jokgu\ credit\ benefits\ scheme|monthly\ jokgu\ credit\ benefit\ perk|monthly\ jokgu\ credit\ benefits\ perk|annual\ jokgu\ credit\ benefits\ program|annual\ jokgu\ credit\ benefits\ plan|annual\ jokgu\ credit\ benefits\ package|annual\ jokgu\ credit\ benefit\ scheme|annual\ jokgu\ credit\ benefits\ scheme|annual\ jokgu\ credit\ benefit\ perk|annual\ jokgu\ credit\ benefits\ perk|generous\ jokgu\ credit\ benefits\ plan|generous\ jokgu\ credit\ benefits\ package|generous\ jokgu\ credit\ benefit\ scheme|generous\ jokgu\ credit\ benefits\ scheme|generous\ jokgu\ credit\ benefit\ perk|generous\ jokgu\ credit\ benefits\ perk|paid\ jokgu\ credit\ benefit\ program|paid\ jokgu\ credit\ benefits\ program|paid\ jokgu\ credit\ benefit\ plan|paid\ jokgu\ credit\ benefits\ plan|paid\ jokgu\ credit\ benefit\ package|paid\ jokgu\ credit\ benefits\ package|paid\ jokgu\ credit\ benefit\ scheme|paid\ jokgu\ credit\ benefits\ scheme|paid\ jokgu\ credit\ benefit\ perk|paid\ jokgu\ credit\ benefits\ perk|includes\ jokgu\ credit\ benefits\ program|includes\ jokgu\ credit\ benefit\ plan|includes\ jokgu\ credit\ benefits\ plan|includes\ jokgu\ credit\ benefit\ package|includes\ jokgu\ credit\ benefits\ package|includes\ jokgu\ credit\ benefit\ scheme|includes\ jokgu\ credit\ benefits\ scheme|includes\ jokgu\ credit\ benefit\ perk|includes\ jokgu\ credit\ benefits\ perk|with\ jokgu\ credit\ benefit\ program|with\ jokgu\ credit\ benefits\ program|with\ jokgu\ credit\ benefit\ plan|with\ jokgu\ credit\ benefits\ plan|with\ jokgu\ credit\ benefit\ package|with\ jokgu\ credit\ benefits\ package|with\ jokgu\ credit\ benefit\ scheme|with\ jokgu\ credit\ benefits\ scheme|with\ jokgu\ credit\ benefit\ perk|with\ jokgu\ credit\ benefits\ perk|jokgu\ credit\ benefit\ for\ fiances|jokgu\ credit\ benefits\ for\ fiances|jokgu\ credit\ benefit\ for\ fiancees|jokgu\ credit\ benefits\ for\ fiancees|jokgu\ credit\ benefit\ for\ roommates|jokgu\ credit\ benefits\ for\ roommates|jokgu\ credit\ benefit\ for\ housemates|jokgu\ credit\ benefits\ for\ housemates|jokgu\ credit\ benefit\ for\ neighbors|jokgu\ credit\ benefits\ for\ neighbors|jokgu\ credit\ benefit\ for\ neighbours|jokgu\ credit\ benefits\ for\ neighbours|jokgu\ credit\ benefit\ for\ guests|jokgu\ credit\ benefits\ for\ guests|jokgu\ credit\ benefit\ for\ visitors|jokgu\ credit\ benefits\ for\ visitors|jokgu\ credit\ benefit\ lounge|jokgu\ credit\ benefits\ lounge|jokgu\ credit\ benefit\ room|jokgu\ credit\ benefits\ room|jokgu\ credit\ benefit\ space|jokgu\ credit\ benefits\ space|jokgu\ credit\ benefit\ area|jokgu\ credit\ benefits\ area|jokgu\ credit\ benefit\ zone|jokgu\ credit\ benefits\ zone|jokgu\ credit\ benefit\ corner|jokgu\ credit\ benefits\ corner|jokgu\ credit\ benefit\ hub|jokgu\ credit\ benefits\ hub|jokgu\ credit\ benefit\ club|jokgu\ credit\ benefits\ club|jokgu\ credit\ benefit\ \$4000|jokgu\ credit\ benefits\ \$4000|jokgu\ credit\ benefit\ worth\ \$4000|jokgu\ credit\ benefits\ worth\ \$4000|jokgu\ credit\ benefit\ up\ to\ \$4000|jokgu\ credit\ benefits\ up\ to\ \$4000|jokgu\ credit\ benefit\ \$725|jokgu\ credit\ benefits\ \$725|jokgu\ credit\ benefit\ \$775|jokgu\ credit\ benefits\ \$775|jokgu\ credit\ benefit\ every\ fortnight|jokgu\ credit\ benefits\ every\ fortnight|jokgu\ credit\ benefit\ fortnightly|jokgu\ credit\ benefits\ fortnightly|jokgu\ credit\ benefit\ biweekly|jokgu\ credit\ benefits\ biweekly|jokgu\ credit\ benefit\ every\ two\ weeks|jokgu\ credit\ benefits\ every\ two\ weeks|jokgu\ credit\ benefit\ every\ two\ months|jokgu\ credit\ benefits\ every\ two\ months|jokgu\ credit\ benefit\~|jokgu\ credit\ benefits\~|jokgu\ credit\ benefit\*|jokgu\ credit\ benefits\*|jokgu\ credit\ benefit\ for\ landlords|jokgu\ credit\ benefits\ for\ landlords|jokgu\ credit\ benefit\ for\ landladies|jokgu\ credit\ benefits\ for\ landladies|jokgu\ credit\ benefit\ for\ tenants|jokgu\ credit\ benefits\ for\ tenants|jokgu\ credit\ benefit\ for\ renters|jokgu\ credit\ benefits\ for\ renters|jokgu\ credit\ benefit\ for\ homeowners|jokgu\ credit\ benefits\ for\ homeowners|jokgu\ credit\ benefit\ for\ residents|jokgu\ credit\ benefits\ for\ residents|jokgu\ credit\ benefit\ for\ occupants|jokgu\ credit\ benefits\ for\ occupants|jokgu\ credit\ benefit\ for\ dwellers|jokgu\ credit\ benefits\ for\ dwellers|jokgu\ credit\ benefit\ for\ lodgers|jokgu\ credit\ benefits\ for\ lodgers|jokgu\ credit\ benefit\ for\ boarders|jokgu\ credit\ benefits\ for\ boarders|jokgu\ credit\ benefit\ arena|jokgu\ credit\ benefits\ arena|jokgu\ credit\ benefit\ stadium|jokgu\ credit\ benefits\ stadium|jokgu\ credit\ benefit\ venue|jokgu\ credit\ benefits\ venue|jokgu\ credit\ benefit\ campus|jokgu\ credit\ benefits\ campus|jokgu\ credit\ benefit\ facility|jokgu\ credit\ benefits\ facility|jokgu\ credit\ benefit\ complex|jokgu\ credit\ benefits\ complex|jokgu\ credit\ benefit\ pavilion|jokgu\ credit\ benefits\ pavilion|jokgu\ credit\ benefit\ terrace|jokgu\ credit\ benefits\ terrace|jokgu\ credit\ benefit\ balcony|jokgu\ credit\ benefits\ balcony|jokgu\ credit\ benefit\ deck|jokgu\ credit\ benefits\ deck|jokgu\ credit\ benefit\ patio|jokgu\ credit\ benefits\ patio|jokgu\ credit\ benefit\ \$4500|jokgu\ credit\ benefits\ \$4500|jokgu\ credit\ benefit\ worth\ \$4500|jokgu\ credit\ benefits\ worth\ \$4500|jokgu\ credit\ benefit\ up\ to\ \$4500|jokgu\ credit\ benefits\ up\ to\ \$4500|jokgu\ credit\ benefit\ \$825|jokgu\ credit\ benefits\ \$825|jokgu\ credit\ benefit\ \$875|jokgu\ credit\ benefits\ \$875|jokgu\ credit\ benefit\ each\ quarter|jokgu\ credit\ benefits\ each\ quarter|jokgu\ credit\ benefit\ per\ quarter|jokgu\ credit\ benefits\ per\ quarter|jokgu\ credit\ benefit\ every\ semester|jokgu\ credit\ benefits\ every\ semester|jokgu\ credit\ benefit\ each\ semester|jokgu\ credit\ benefits\ each\ semester|jokgu\ credit\ benefit\ per\ semester|jokgu\ credit\ benefits\ per\ semester|jokgu\ credit\ benefit\ every\ trimester|jokgu\ credit\ benefits\ every\ trimester|jokgu\ credit\ benefit\^|jokgu\ credit\ benefits\^|jokgu\ credit\ benefit\#|jokgu\ credit\ benefits\#|jokgu\ credit\ benefit@|jokgu\ credit\ benefits@|•jokgu\ credit\ benefit|•jokgu\ credit\ benefits|\*\ jokgu\ credit\ benefit|\*\ jokgu\ credit\ benefits|>\ jokgu\ credit\ benefit|>\ jokgu\ credit\ benefits|—\ jokgu\ credit\ benefit|—\ jokgu\ credit\ benefits|–\ jokgu\ credit\ benefit|–\ jokgu\ credit\ benefits|enjoy\ jokgu\ credit\ benefit|enjoy\ jokgu\ credit\ benefits|enjoy\ jokgu\ credit\ benefit\ program|enjoy\ jokgu\ credit\ benefits\ program|get\ jokgu\ credit\ benefit|get\ jokgu\ credit\ benefits|get\ jokgu\ credit\ benefit\ program|get\ jokgu\ credit\ benefits\ program|receive\ jokgu\ credit\ benefit|receive\ jokgu\ credit\ benefits|receive\ jokgu\ credit\ benefit\ program|receive\ jokgu\ credit\ benefits\ program|offering\ jokgu\ credit\ benefit|offering\ jokgu\ credit\ benefits|offering\ jokgu\ credit\ benefit\ program|offering\ jokgu\ credit\ benefits\ program|providing\ jokgu\ credit\ benefit|providing\ jokgu\ credit\ benefits|providing\ jokgu\ credit\ benefit\ program|providing\ jokgu\ credit\ benefits\ program|featuring\ jokgu\ credit\ benefit|featuring\ jokgu\ credit\ benefits|featuring\ jokgu\ credit\ benefit\ program|featuring\ jokgu\ credit\ benefits\ program|jokgu\ credit\ benefit\ \&\ rewards|jokgu\ credit\ benefits\ \&\ rewards|jokgu\ credit\ benefit\ \+\ rewards|jokgu\ credit\ benefits\ \+\ rewards|jokgu\ credit\ benefit\ \&\ savings|jokgu\ credit\ benefits\ \&\ savings|jokgu\ credit\ benefit\ \+\ savings|jokgu\ credit\ benefits\ \+\ savings|jokgu\ credit\ benefit\ \&\ discounts|jokgu\ credit\ benefits\ \&\ discounts|jokgu\ credit\ benefit\ \+\ discounts|jokgu\ credit\ benefits\ \+\ discounts|‹jokgu\ credit\ benefit›|‹jokgu\ credit\ benefits›|„jokgu\ credit\ benefit“|„jokgu\ credit\ benefits“|〈jokgu\ credit\ benefit〉|〈jokgu\ credit\ benefits〉|​jokgu\ credit\ benefit|​jokgu\ credit\ benefits|jokgu\ credit\ benefit​|jokgu\ credit\ benefits​|⁠jokgu\ credit\ benefit|⁠jokgu\ credit\ benefits|jokgu\ credit\ benefit⁠|jokgu\ credit\ benefits⁠|﻿jokgu\ credit\ benefit|﻿jokgu\ credit\ benefits|jokgu\ credit\ benefit﻿|jokgu\ credit\ benefits﻿|great\ jokgu\ credit\ benefit|great\ jokgu\ credit\ benefits|great\ jokgu\ credit\ benefit\ program|discounted\ jokgu\ credit\ benefit|discounted\ jokgu\ credit\ benefits|discounted\ jokgu\ credit\ benefit\ program|employer\-paid\ jokgu\ credit\ benefit|employer\-paid\ jokgu\ credit\ benefits|employer\-paid\ jokgu\ credit\ benefit\ program|company\-paid\ jokgu\ credit\ benefit|company\-paid\ jokgu\ credit\ benefits|company\-paid\ jokgu\ credit\ benefit\ program|exclusive\ jokgu\ credit\ benefit|exclusive\ jokgu\ credit\ benefits|exclusive\ jokgu\ credit\ benefit\ program|premium\ jokgu\ credit\ benefit|premium\ jokgu\ credit\ benefits|premium\ jokgu\ credit\ benefit\ program|jokgu\ credit\ benefit\ after\ probation|jokgu\ credit\ benefits\ after\ probation|jokgu\ credit\ benefit\ for\ part\-time\ employees|jokgu\ credit\ benefits\ for\ part\-time\ employees|jokgu\ credit\ benefit\ for\ full\-time\ employees|jokgu\ credit\ benefits\ for\ full\-time\ employees|jokgu\ credit\ benefit\?\?|jokgu\ credit\ benefits\?\?|jokgu\ credit\ benefits!\?|jokgu\ credit\ benefit\ for\ customers|jokgu\ credit\ benefits\ for\ customers|jokgu\ credit\ benefit\ for\ clients|jokgu\ credit\ benefits\ for\ clients|jokgu\ credit\ benefits\ for\ members|jokgu\ credit\ benefit\ for\ subscribers|jokgu\ credit\ benefits\ for\ subscribers|jokgu\ credit\ benefit\ for\ patrons|jokgu\ credit\ benefits\ for\ patrons|jokgu\ credit\ benefit\ for\ shoppers|jokgu\ credit\ benefits\ for\ shoppers|jokgu\ credit\ benefit\ for\ buyers|jokgu\ credit\ benefits\ for\ buyers|jokgu\ credit\ benefit\ for\ users|jokgu\ credit\ benefits\ for\ users|jokgu\ credit\ benefit\ studio|jokgu\ credit\ benefits\ studio|jokgu\ credit\ benefit\ gymnasium|jokgu\ credit\ benefits\ gymnasium|jokgu\ credit\ benefit\ courtyard|jokgu\ credit\ benefits\ courtyard|jokgu\ credit\ benefit\ garden|jokgu\ credit\ benefits\ garden|jokgu\ credit\ benefit\ rooftop|jokgu\ credit\ benefits\ rooftop|jokgu\ credit\ benefit\ clubhouse|jokgu\ credit\ benefits\ clubhouse|jokgu\ credit\ benefit\ lodge|jokgu\ credit\ benefits\ lodge|jokgu\ credit\ benefit\ resort|jokgu\ credit\ benefits\ resort|jokgu\ credit\ benefit\ \$5000|jokgu\ credit\ benefits\ \$5000|jokgu\ credit\ benefit\ worth\ \$5000|jokgu\ credit\ benefits\ worth\ \$5000|jokgu\ credit\ benefit\ up\ to\ \$5000|jokgu\ credit\ benefits\ up\ to\ \$5000|jokgu\ credit\ benefit\ \$925|jokgu\ credit\ benefits\ \$925|jokgu\ credit\ benefit\ \$975|jokgu\ credit\ benefits\ \$975|jokgu\ credit\ benefit\ per\ annum|jokgu\ credit\ benefits\ per\ annum|jokgu\ credit\ benefit\ each\ trimester|jokgu\ credit\ benefits\ each\ trimester|jokgu\ credit\ benefit\ per\ trimester|jokgu\ credit\ benefits\ per\ trimester|jokgu\ credit\ benefit\ every\ academic\ year|jokgu\ credit\ benefits\ every\ academic\ year|jokgu\ credit\ benefit\ each\ academic\ year|jokgu\ credit\ benefits\ each\ academic\ year|claim\ jokgu\ credit\ benefit|claim\ jokgu\ credit\ benefits|redeem\ jokgu\ credit\ benefit|redeem\ jokgu\ credit\ benefits|unlock\ jokgu\ credit\ benefit|unlock\ jokgu\ credit\ benefits|access\ jokgu\ credit\ benefit|access\ jokgu\ credit\ benefits|explore\ jokgu\ credit\ benefit|explore\ jokgu\ credit\ benefits|discover\ jokgu\ credit\ benefit|discover\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ \&\ bonuses|jokgu\ credit\ benefits\ \&\ bonuses|jokgu\ credit\ benefit\ \+\ bonuses|jokgu\ credit\ benefits\ \+\ bonuses|jokgu\ credit\ benefit\ \&\ offers|jokgu\ credit\ benefits\ \&\ offers|jokgu\ credit\ benefit\ \+\ offers|jokgu\ credit\ benefits\ \+\ offers|jokgu\ credit\ benefit\ \&\ deals|jokgu\ credit\ benefits\ \&\ deals|jokgu\ credit\ benefit\ \+\ deals|jokgu\ credit\ benefits\ \+\ deals|《jokgu\ credit\ benefit》|《jokgu\ credit\ benefits》|「jokgu\ credit\ benefit」|「jokgu\ credit\ benefits」|【jokgu\ credit\ benefit】|【jokgu\ credit\ benefits】|jokgu\ credit\ benefit%|jokgu\ credit\ benefits%|amazing\ jokgu\ credit\ benefit|amazing\ jokgu\ credit\ benefits|amazing\ jokgu\ credit\ benefit\ program|wonderful\ jokgu\ credit\ benefit|wonderful\ jokgu\ credit\ benefits|wonderful\ jokgu\ credit\ benefit\ program|outstanding\ jokgu\ credit\ benefit|outstanding\ jokgu\ credit\ benefits|outstanding\ jokgu\ credit\ benefit\ program|exceptional\ jokgu\ credit\ benefit|exceptional\ jokgu\ credit\ benefits|exceptional\ jokgu\ credit\ benefit\ program|special\ jokgu\ credit\ benefit|special\ jokgu\ credit\ benefits|special\ jokgu\ credit\ benefit\ program|unique\ jokgu\ credit\ benefit|unique\ jokgu\ credit\ benefits|unique\ jokgu\ credit\ benefit\ program|\$200\ jokgu\ credit\ benefit|\$200\ jokgu\ credit\ benefits|\$500\ jokgu\ credit\ benefit|\$500\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ up\ to\ \$500|jokgu\ credit\ benefits\ up\ to\ \$500|jokgu\ credit\ benefit\ on\ fridays|jokgu\ credit\ benefits\ on\ fridays|jokgu\ credit\ benefit\ on\ weekends|jokgu\ credit\ benefits\ on\ weekends|jokgu\ credit\ benefit\ every\ friday|jokgu\ credit\ benefit\ each\ friday|jokgu\ credit\ benefit\ for\ athletes|jokgu\ credit\ benefits\ for\ athletes|jokgu\ credit\ benefit\ for\ players|jokgu\ credit\ benefits\ for\ players|jokgu\ credit\ benefit\ for\ coaches|jokgu\ credit\ benefits\ for\ coaches|jokgu\ credit\ benefit\ for\ referees|jokgu\ credit\ benefits\ for\ referees|jokgu\ credit\ benefit\ for\ spectators|jokgu\ credit\ benefits\ for\ spectators|jokgu\ credit\ benefit\ for\ fans|jokgu\ credit\ benefits\ for\ fans|jokgu\ credit\ benefit\ for\ supporters|jokgu\ credit\ benefits\ for\ supporters|jokgu\ credit\ benefit\ field|jokgu\ credit\ benefits\ field|jokgu\ credit\ benefit\ court|jokgu\ credit\ benefits\ court|jokgu\ credit\ benefit\ pitch|jokgu\ credit\ benefits\ pitch|jokgu\ credit\ benefit\ rink|jokgu\ credit\ benefits\ rink|jokgu\ credit\ benefit\ pool|jokgu\ credit\ benefits\ pool|jokgu\ credit\ benefit\ track|jokgu\ credit\ benefits\ track|jokgu\ credit\ benefit\ trail|jokgu\ credit\ benefits\ trail|jokgu\ credit\ benefit\ beach|jokgu\ credit\ benefits\ beach|jokgu\ credit\ benefit\ \$5500|jokgu\ credit\ benefits\ \$5500|jokgu\ credit\ benefit\ worth\ \$5500|jokgu\ credit\ benefits\ worth\ \$5500|jokgu\ credit\ benefit\ up\ to\ \$5500|jokgu\ credit\ benefits\ up\ to\ \$5500|jokgu\ credit\ benefit\ \$1025|jokgu\ credit\ benefits\ \$1025|jokgu\ credit\ benefit\ \$1075|jokgu\ credit\ benefits\ \$1075|jokgu\ credit\ benefit\ each\ season|jokgu\ credit\ benefits\ each\ season|jokgu\ credit\ benefit\ per\ season|jokgu\ credit\ benefits\ per\ season|jokgu\ credit\ benefit\ every\ term|jokgu\ credit\ benefits\ every\ term|jokgu\ credit\ benefit\ each\ term|jokgu\ credit\ benefits\ each\ term|jokgu\ credit\ benefit\ per\ term|jokgu\ credit\ benefits\ per\ term|join\ jokgu\ credit\ benefit|join\ jokgu\ credit\ benefits|try\ jokgu\ credit\ benefit|try\ jokgu\ credit\ benefits|book\ jokgu\ credit\ benefit|book\ jokgu\ credit\ benefits|reserve\ jokgu\ credit\ benefit|reserve\ jokgu\ credit\ benefits|schedule\ jokgu\ credit\ benefit|schedule\ jokgu\ credit\ benefits|attend\ jokgu\ credit\ benefit|attend\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ \&\ prizes|jokgu\ credit\ benefits\ \&\ prizes|jokgu\ credit\ benefit\ \+\ prizes|jokgu\ credit\ benefits\ \+\ prizes|jokgu\ credit\ benefit\ \&\ gifts|jokgu\ credit\ benefits\ \&\ gifts|jokgu\ credit\ benefit\ \+\ gifts|jokgu\ credit\ benefits\ \+\ gifts|jokgu\ credit\ benefit\ \&\ treats|jokgu\ credit\ benefits\ \&\ treats|jokgu\ credit\ benefit\ \+\ treats|jokgu\ credit\ benefits\ \+\ treats|〔jokgu\ credit\ benefit〕|〔jokgu\ credit\ benefits〕|『jokgu\ credit\ benefit』|『jokgu\ credit\ benefits』|jokgu\ credit\ benefit_|jokgu\ credit\ benefits_|jokgu\ credit\ benefit>|jokgu\ credit\ benefits>|our\ weekly\ jokgu\ credit\ benefit|our\ weekly\ jokgu\ credit\ benefits|our\ monthly\ jokgu\ credit\ benefit|our\ monthly\ jokgu\ credit\ benefits|jokgu\ credit\ benefits\ of\ \$75|weekly\ jokgu\ credit\ benefits\ package|jokgu\ credit\ benefit\ for\ casual\ staff|jokgu\ credit\ benefits\ for\ casual\ staff|jokgu\ credit\ benefit\ for\ agency\ staff|jokgu\ credit\ benefits\ for\ agency\ staff|jokgu\ credit\ benefit\ for\ associates|jokgu\ credit\ benefits\ for\ associates|jokgu\ credit\ benefit\ for\ consultants|jokgu\ credit\ benefits\ for\ consultants|jokgu\ credit\ benefit\ for\ bar\ staff|jokgu\ credit\ benefits\ for\ bar\ staff|jokgu\ credit\ benefit\ for\ leadership|jokgu\ credit\ benefits\ for\ leadership|jokgu\ credit\ benefit\ for\ supervisors|jokgu\ credit\ benefits\ for\ supervisors|jokgu\ credit\ benefit\ of\ 200\ dollars|jokgu\ credit\ benefits\ of\ 200\ dollars|jokgu\ credit\ benefit\ for\ employees\ only|jokgu\ credit\ benefits\ for\ employees\ only|jokgu\ credit\ benefit\ up\ to\ \$50|jokgu\ credit\ benefits\ up\ to\ \$50|jokgu\ credit\ benefit\ \$50|jokgu\ credit\ benefits\ \$50|jokgu\ credit\ benefit\ \-\ free|jokgu\ credit\ benefits\ \-\ free|jokgu\ credit\ benefit\ starting\ now|jokgu\ credit\ benefits\ starting\ now|unlimited\ jokgu\ credit\ benefit|unlimited\ jokgu\ credit\ benefits|unlimited\ jokgu\ credit\ benefit\ program|full\ jokgu\ credit\ benefit|full\ jokgu\ credit\ benefits|full\ jokgu\ credit\ benefit\ program|comprehensive\ jokgu\ credit\ benefit|comprehensive\ jokgu\ credit\ benefits|comprehensive\ jokgu\ credit\ benefit\ program|onsite\ jokgu\ credit\ benefit|onsite\ jokgu\ credit\ benefits|onsite\ jokgu\ credit\ benefit\ program|on\-site\ jokgu\ credit\ benefit|on\-site\ jokgu\ credit\ benefits|on\-site\ jokgu\ credit\ benefit\ program|jokgu\ credit\ benefit\ programme|jokgu\ credit\ benefits\ programme|jokgu\ credit\ benefit\ programmes|jokgu\ credit\ benefit\ \(annual\)|jokgu\ credit\ benefits\ \(annual\)|jokgu\ credit\ benefit\ covered|jokgu\ credit\ benefits\ covered|jokgu\ credit\ benefit\ upon\ joining|jokgu\ credit\ benefits\ upon\ joining|jokgu\ credit\ benefit\ on\ joining|jokgu\ credit\ benefit\ when\ you\ join|jokgu\ credit\ benefit\ program:|jokgu\ credit\ benefit\ program\?|jokgu\ credit\ benefits\ program:|\*\*jokgu\ credit\ benefit\ program\*\*|\*jokgu\ credit\ benefit\ program\*|jokgu\ credit\ benefit\ deals|jokgu\ credit\ benefit\ offers|jokgu\ credit\ benefits\ deals|jokgu\ credit\ benefits\ offers|jokgu\ credit\ benefit\ included\?|jokgu\ credit\ benefits\ included\?|jokgu\ credit\ benefit\ guaranteed|jokgu\ credit\ benefits\ guaranteed|jokgu\ credit\ benefit\ on\ us|jokgu\ credit\ benefits\ on\ us|jokgu\ credit\ benefit\ too|jokgu\ credit\ benefits\ too|jokgu\ credit\ benefit\ in\ pay|jokgu\ credit\ benefits\ in\ pay|jokgu\ credit\ benefit\ \(level\ 2\)|jokgu\ credit\ benefits\ \(level\ 2\)|jokgu\ credit\ benefit\ level\ 2|jokgu\ credit\ benefits\ level\ 2|jokgu\ credit\ benefit\ \(level\ 3\)|jokgu\ credit\ benefit\ level\ 3|jokgu\ credit\ benefit\ \(optional\)|jokgu\ credit\ benefits\ \(optional\)|jokgu\ credit\ benefit\ \(voluntary\)|jokgu\ credit\ benefits\ \(voluntary\)|jokgu\ credit\ benefit\ \(elective\)|jokgu\ credit\ benefits\ \(elective\)|jokgu\ credit\ benefit\ \(extra\)|jokgu\ credit\ benefits\ \(extra\)|jokgu\ credit\ benefit\ \(bonus\)|jokgu\ credit\ benefits\ \(bonus\)|jokgu\ credit\ benefit\ \(additional\)|jokgu\ credit\ benefits\ \(additional\)|jokgu\ credit\ benefit\ \(available\)|jokgu\ credit\ benefits\ \(available\)|jokgu\ credit\ benefit\ \(offered\)|jokgu\ credit\ benefits\ \(offered\)|jokgu\ credit\ benefit\ \(provided\)|jokgu\ credit\ benefits\ \(provided\)|jokgu\ credit\ benefit\ \(complimentary\)|jokgu\ credit\ benefits\ \(complimentary\)|jokgu\ credit\ benefit\ \(free\ of\ charge\)|jokgu\ credit\ benefits\ \(free\ of\ charge\)|jokgu\ credit\ benefit\ \(at\ no\ cost\)|jokgu\ credit\ benefits\ \(at\ no\ cost\)|jokgu\ credit\ benefit\ \(where\ applicable\)|jokgu\ credit\ benefits\ \(where\ applicable\)|jokgu\ credit\ benefit\ \(subject\ to\ availability\)|jokgu\ credit\ benefits\ \(subject\ to\ availability\)|jokgu\ credit\ benefit\ \(terms\ apply\)|jokgu\ credit\ benefits\ \(terms\ apply\)|jokgu\ credit\ benefit\ optional|jokgu\ credit\ benefits\ optional|optional\ jokgu\ credit\ benefit|optional\ jokgu\ credit\ benefits|jokgu\ credit\ optional\ benefit|jokgu\ credit\ optional\ benefits|jokgu\ credit\ benefit\ as\ an\ extra|jokgu\ credit\ benefits\ as\ an\ extra|jokgu\ credit\ benefit\ as\ a\ bonus|jokgu\ credit\ benefits\ as\ a\ bonus|jokgu\ credit\ benefit\ where\ applicable|jokgu\ credit\ benefits\ where\ applicable|jokgu\ credit\ benefit\ subject\ to\ availability|jokgu\ credit\ benefits\ subject\ to\ availability|jokgu\ credit\ benefit\ terms\ apply|jokgu\ credit\ benefits\ terms\ apply|jokgu\ credit\ benefit\ at\ no\ extra\ cost|jokgu\ credit\ benefits\ at\ no\ extra\ cost|jokgu\ credit\ benefit\ free\ of\ charge|jokgu\ credit\ benefits\ free\ of\ charge|jokgu\ credit\ benefit\ at\ no\ charge|jokgu\ credit\ benefits\ at\ no\ charge|jokgu\ credit\ benefit\ as\ part\ of\ compensation|jokgu\ credit\ benefits\ as\ part\ of\ compensation|jokgu\ credit\ benefit\ available\ now|jokgu\ credit\ benefits\ available\ now|jokgu\ credit\ benefit\ to\ employees|jokgu\ credit\ benefits\ to\ employees|jokgu\ credit\ benefit\ offering|jokgu\ credit\ benefits\ offering|jokgu\ credit\ benefit\ as\ well|jokgu\ credit\ benefits\ as\ well|jokgu\ credit\ benefit\ daily|jokgu\ credit\ benefits\ daily|jokgu\ credit\ benefit\ at\ work|jokgu\ credit\ benefits\ at\ work|jokgu\ credit\ benefit\ on\ site|jokgu\ credit\ benefits\ on\ site|jokgu\ credit\ benefit\ program\ at\ work|jokgu\ credit\ benefit\ program\ on\ site|jokgu\ credit\ benefit—included|jokgu\ credit\ benefits—included|jokgu\ credit\ benefit\ \&\ program|jokgu\ credit\ benefits\ \&\ program|jokgu\ credit\ benefit\ \(no\ cost\)|jokgu\ credit\ benefits\ \(no\ cost\)|jokgu\ credit\ benefit\ for\ the\ season|jokgu\ credit\ benefits\ for\ the\ season|jokgu\ credit\ benefit\ annual|jokgu\ credit\ benefits\ annual|eligible\ for\ jokgu\ credit\ benefit|eligible\ for\ jokgu\ credit\ benefits|jokgu\ credit\ benefit\ eligible|jokgu\ credit\ benefits\ eligible|free\ jokgu\ credit\ benefit\ \(optional\)|free\ jokgu\ credit\ benefits\ \(optional\)|jokgu\ credit\ benefit\ \(perk\)|jokgu\ credit\ benefits\ \(perk\)|jokgu\ credit\ benefit\ \(yearly\)|jokgu\ credit\ benefits\ \(yearly\)|jokgu\ credit\ benefit\ \(seasonal\)|jokgu\ credit\ benefits\ \(seasonal\)|jokgu\ credit\ benefit\ \(unlimited\)|jokgu\ credit\ benefits\ \(unlimited\)|jokgu\ credit\ benefit\ \(for\ all\)|jokgu\ credit\ benefits\ \(for\ all\)|jokgu\ credit\ benefit\ \(season\)|jokgu\ credit\ benefits\ \(season\)|jokgu\ credit\ benefit\ for\ cousin|jokgu\ credit\ benefits\ for\ cousin|jokgu\ credit\ benefit\ for\ son|jokgu\ credit\ benefits\ for\ son|jokgu\ credit\ benefit\ for\ daughter|jokgu\ credit\ benefits\ for\ daughter|jokgu\ credit\ benefit\ for\ brother|jokgu\ credit\ benefits\ for\ brother|jokgu\ credit\ benefit\ for\ sister|jokgu\ credit\ benefits\ for\ sister|jokgu\ credit\ benefit\ for\ husband|jokgu\ credit\ benefits\ for\ husband|jokgu\ credit\ benefit\ for\ wife|jokgu\ credit\ benefits\ for\ wife|jokgu\ credit\ benefit\ for\ niece|jokgu\ credit\ benefits\ for\ niece|jokgu\ credit\ benefit\ for\ nephew|jokgu\ credit\ benefits\ for\ nephew|jokgu\ credit\ benefit\ for\ uncle|jokgu\ credit\ benefits\ for\ uncle|jokgu\ credit\ benefit\ for\ aunt|jokgu\ credit\ benefits\ for\ aunt|jokgu\ credit\ benefit\ for\ grandchild|jokgu\ credit\ benefits\ for\ grandchild|jokgu\ credit\ benefit\ for\ sibling|jokgu\ credit\ benefits\ for\ sibling|jokgu\ credit\ benefit\ for\ parent|jokgu\ credit\ benefits\ for\ parent|jokgu\ credit\ benefit\ for\ mother|jokgu\ credit\ benefits\ for\ mother|jokgu\ credit\ benefit\ for\ father|jokgu\ credit\ benefits\ for\ father|jokgu\ credit\ benefit\ for\ child|jokgu\ credit\ benefits\ for\ child|jokgu\ credit\ benefit\ for\ spouse|jokgu\ credit\ benefits\ for\ spouse|jokgu\ credit\ benefit\ for\ partner|jokgu\ credit\ benefits\ for\ partner|jokgu\ credit\ benefit\ for\ dependent|jokgu\ credit\ benefits\ for\ dependent|jokgu\ credit\ benefit\ for\ retiree|jokgu\ credit\ benefits\ for\ retiree|jokgu\ credit\ benefit\ for\ veteran|jokgu\ credit\ benefits\ for\ veteran|jokgu\ credit\ benefit\ for\ senior|jokgu\ credit\ benefits\ for\ senior|jokgu\ credit\ benefit\ for\ grandparent|jokgu\ credit\ benefits\ for\ grandparent|jokgu\ credit\ benefit\ for\ toddler|jokgu\ credit\ benefits\ for\ toddler|jokgu\ credit\ benefit\ for\ infant|jokgu\ credit\ benefits\ for\ infant|jokgu\ credit\ benefit\ for\ baby|jokgu\ credit\ benefits\ for\ baby|jokgu\ credit\ benefit\ for\ teen|jokgu\ credit\ benefits\ for\ teen|jokgu\ credit\ benefit\ for\ teenager|jokgu\ credit\ benefits\ for\ teenager|jokgu\ credit\ benefit\ for\ adult|jokgu\ credit\ benefits\ for\ adult|jokgu\ credit\ benefit\ for\ woman|jokgu\ credit\ benefits\ for\ woman|jokgu\ credit\ benefit\ for\ man|jokgu\ credit\ benefits\ for\ man|jokgu\ credit\ benefit\ for\ girl|jokgu\ credit\ benefits\ for\ girl|jokgu\ credit\ benefit\ for\ boy|jokgu\ credit\ benefits\ for\ boy)[.!)]?$/.test(x));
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
