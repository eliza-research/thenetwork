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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:funk\ ticket\ benefit|funk\ ticket\ benefit\ program|funk\ ticket\ provided\ benefit|funk\ ticket\ allowance\ benefit|funk\ ticket\ stipend\ benefit|funk\ ticket\ coverage\ benefit|funk\ ticket\ perk\ benefit\ program|funk\ ticket\ access\ benefit\ program|funk\ ticket\ benefit\ provided|employee\ funk\ ticket\ benefit|funk\ ticket\ benefit\ program\ provided|funk\ ticket\ benefits|funk\ ticket\ benefit\ included|funk\ ticket\ benefit\ package|includes\ funk\ ticket\ benefit|free\ funk\ ticket\ benefit|funk\ ticket\ benefit\-program|funk\-ticket\ benefit\-program|funk\ ticket\ benefit\ plan|funk\ ticket\ benefit\ offered|funk\ ticket\ benefits\ program|funk\ ticket\-benefit|funk\-ticket\ benefit|funk\-ticket\-benefit|funk\ ticket\-benefit\ program|funk\ ticket\ benefits\ package|employee\ funk\ ticket\ benefits|funk\ ticket\ benefits\ included|funk\-ticket\ benefits|funk\ ticket\ benefits\ plan|funk\ ticket\ benefits\ offered|includes\ funk\ ticket\ benefits|free\ funk\ ticket\ benefits|a\ funk\ ticket\ benefit|the\ funk\ ticket\ benefit|\(funk\ ticket\ benefit\)|funk\ ticket\ benefit\?|funk\ ticket\ benefit:|funk\ ticket\ benefits\ program\ provided|funk–ticket\ benefit|a\ funk\ ticket\ benefits|the\ funk\ ticket\ benefits|free\ funk\ ticket\ benefits\ program|includes\ funk\ ticket\ benefit\ program|free\ funk\ ticket\ benefit\ program|funk\ ticket\ benefit\ available|funk\ ticket\ benefits\ available|employee\ funk\ ticket\ benefits\ program|our\ funk\ ticket\ benefit|with\ funk\ ticket\ benefit|funk\ ticket–benefit|funk\ ticket\ benefit\ for\ employees|funk\ ticket\ benefits\ for\ employees|funk\ ticket\ benefit\ for\ all\ employees|funk\ ticket\ benefits\ for\ all\ employees|funk\ ticket\ benefit\ for\ staff|funk\ ticket\ benefits\ for\ staff|funk\ ticket\ benefit\ for\ all\ staff|funk\ ticket\ benefits\ for\ all\ staff|funk—ticket\ benefit|funk\ ticket—benefit|funk—ticket\ benefits|funk\ ticket—benefits|funk–ticket\ benefits|funk\ ticket–benefits|funk\ ticket\-benefits|funk\-ticket\-benefits|funk\ ticket\-benefits\ program|funk\-ticket\ benefits\ program|funk\-ticket\ benefit\ program|funk\-ticket\ benefit\ plan|funk\-ticket\ benefits\ plan|funk\ ticket\ benefit\ programs|funk\ ticket\ benefits\ programs|funk\ ticket\ benefits\-program|funk–ticket\ benefit\ program|funk—ticket\ benefit\ program|a\ funk\ ticket\ benefit\ program|the\ funk\ ticket\ benefit\ program|a\ funk\ ticket\ benefits\ program|funk–ticket–benefit|funk–ticket–benefits|funk—ticket—benefit|funk\ ticket\ benefit\ for\ team|funk\ ticket\ benefits\ for\ team|funk\ ticket\ benefit\ for\ the\ team|funk\ ticket\ benefits\ for\ the\ team|including\ funk\ ticket\ benefit|including\ funk\ ticket\ benefits|includes\ a\ funk\ ticket\ benefit|includes\ the\ funk\ ticket\ benefit|including\ a\ funk\ ticket\ benefit|including\ the\ funk\ ticket\ benefit|your\ funk\ ticket\ benefit|funk\ ticket\ benefit\ packages|funk\ ticket\ benefit\ plans|funk\ ticket\ benefits\ packages|funk\ ticket\ benefits\ plans|funk\ ticket\ benefit\ for\ everyone|funk\ ticket\ benefits\ for\ everyone|funk\ ticket\ benefit\ for\ members|funk\ ticket\ benefit\ for\ workers|funk—ticket—benefits|funk\ ticket\ benefit\ for\ team\ members|funk\ ticket\ benefits\ for\ team\ members|funk\ ticket\ benefit\ for\ the\ team\ members|funk\ ticket\ benefit\ for\ all\ team\ members|funk\ ticket\ benefit\ for\ colleagues|funk\ ticket\ benefits\ for\ colleagues|funk\ ticket\ benefit\ for\ teammates|funk\ ticket\ benefits\ for\ teammates|funk\ ticket\ benefits\ for\ workers|funk\ ticket\ benefit\ for\ all\ workers|funk\ ticket\ benefit\ for\ personnel|funk\ ticket\ benefits\ for\ personnel|funk\ ticket\ benefits\ for\ all\ workers|funk\ ticket\ benefit\ for\ all\ colleagues|funk\ ticket\ benefits\ for\ all\ colleagues|funk\ ticket\ benefit\ for\ all\ teammates|funk\ ticket\ benefits\ for\ all\ teammates|funk\ ticket\ benefit\ for\ all\ personnel|funk\ ticket\ benefits\ for\ all\ personnel|funk\ ticket\ benefits\ for\ all\ members|funk\ ticket\ benefit\ for\ all\ members|funk\ ticket\ benefit\ program\ for\ employees|funk\ ticket\ benefits\ program\ for\ employees|funk\ ticket\ benefit\ plan\ for\ staff|funk\ ticket\ benefits\ plan\ for\ staff|funk\ ticket\ benefit\ program\ for\ staff|funk\ ticket\ benefit\ plan\ for\ employees|funk\ ticket\ benefits\ program\ for\ staff|funk\ ticket\ benefits\ plan\ for\ employees|funk\ ticket\ benefit\ for\ our\ staff|funk\ ticket\ benefits\ for\ our\ staff|funk\ ticket\ benefit\ for\ our\ team|funk\ ticket\ benefits\ for\ our\ team|funk\ ticket\ benefit\ for\ our\ employees|employee\ funk\ ticket\ benefit\ program|employee\ funk\ ticket\ benefit\ plan|employees\ funk\ ticket\ benefit\ program|staff\ funk\ ticket\ benefit\ program|monthly\ funk\ ticket\ benefit|monthly\ funk\ ticket\ benefits|monthly\ funk\ ticket\ benefit\ program|monthly\ funk\ ticket\ benefits\ program|monthly\ funk\ ticket\ benefit\ plan|monthly\ funk\ ticket\ benefits\ plan|free\ funk\ ticket\ benefit\ plan|free\ funk\ ticket\ benefits\ plan|funk\ ticket\ benefit\ plan\ provided|funk\ ticket\ benefits\ plan\ provided|funk\ ticket\ benefit\ package\ provided|our\ funk\ ticket\ benefits|funk\-ticket\ benefit\ for\ staff|funk\-ticket\ benefits\ for\ staff|funk\-ticket\ benefit\ for\ employees|funk\-ticket\ benefit\ for\ team|funk\-ticket\ benefit\ for\ all\ employees|funk\-ticket\ benefit\ for\ all\ staff|funk\ ticket\ benefit\ for\ contractors|funk\ ticket\ benefits\ for\ contractors|funk\ ticket\ benefit\ scheme|funk\ ticket\ benefits\ scheme|a\ funk\-ticket\-benefit|a\ funk\-ticket\ benefit|a\ funk\ ticket\-benefit|the\ funk\-ticket\-benefit|the\ funk\-ticket\ benefits|the\ funk\ ticket\-benefits|the\ funk\-ticket\-benefits|funk\-ticket\ benefits\ programs|funk\-ticket\-benefits\ programs|funk\ ticket\-benefits\ programs|annual\ funk\ ticket\ benefit|annual\ funk\ ticket\ benefits|annual\ funk\ ticket\ benefit\ program|annual\ funk\ ticket\ benefit\ plan|funk\ ticket\ benefit\ for\ interns|funk\ ticket\ benefits\ for\ interns|funk\ ticket\ benefit\ program\ for\ interns|generous\ funk\ ticket\ benefit|generous\ funk\ ticket\ benefits|funk\ ticket\ benefit\ for\ you|funk\ ticket\ benefits\ for\ you|with\ a\ funk\ ticket\ benefit|with\ a\ funk\ ticket\ benefits|funk\ ticket\ benefit\ program\ for\ team|funk\ ticket\ benefits\ program\ for\ team|funk\ ticket\ benefit\ plan\ for\ team|funk\ ticket\ benefits\ plan\ for\ team|funk\ ticket\ benefit\ program\ for\ the\ team|funk\ ticket\ benefit\ plan\ for\ the\ team|funk\ ticket\ benefit\ program\ for\ our\ team|funk\ ticket\ benefit\ plan\ for\ our\ team|funk\ ticket\ benefit\ package\ for\ team|funk\ ticket\ benefits\ package\ for\ team|funk\ ticket\ benefit\ programs\ for\ team|funk\ ticket\ benefit\ plans\ for\ team|funk\ ticket\ benefit\ for\ new\ hires|funk\ ticket\ benefits\ for\ new\ hires|funk\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ funk\ ticket\ benefit|quarterly\ funk\ ticket\ benefits|quarterly\ funk\ ticket\ benefit\ program|quarterly\ funk\ ticket\ benefit\ plan|funk\ tickets\ benefit|funk\ tickets\ benefits|funk\ ticket\ benefit\ monthly|funk\ ticket\ benefits\ monthly|wellness\ funk\ ticket\ benefit|funk\ ticket\ benefit\.\.\.|funk\ ticket\ benefit\ program\ for\ all\ employees|funk\ ticket\ benefit\ plan\ for\ all\ staff|funk\ ticket\ benefit\ package\ for\ employees|funk\ ticket\ benefit\ program\ for\ contractors|funk\ ticket\ benefit\ scheme\ for\ employees|funk\ ticket\ benefit\ available\ for\ employees|funk\ ticket\ benefit\ included\ for\ staff|funk\ ticket\ benefit\ stipend|funk\ ticket\ benefit\ of\ \$100|funk\ ticket\ benefits\ program\ for\ all\ employees|funk\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ funk\ ticket\ benefit|free\ monthly\ funk\ ticket\ benefits|monthly\ free\ funk\ ticket\ benefit|free\ weekly\ funk\ ticket\ benefit|free\ annual\ funk\ ticket\ benefit|free\ quarterly\ funk\ ticket\ benefit|weekly\ funk\ ticket\ benefit|weekly\ funk\ ticket\ benefits|daily\ funk\ ticket\ benefit|daily\ funk\ ticket\ benefits|generous\ funk\ ticket\ benefit\ program|generous\ funk\ ticket\ benefits\ program|generous\ funk\ ticket\ benefit\ plan|generous\ funk\ ticket\ benefit\ package|monthly\ funk\ ticket\ benefit\ package|monthly\ funk\ ticket\ benefits\ package|annual\ funk\ ticket\ benefit\ package|quarterly\ funk\ ticket\ benefit\ package|weekly\ funk\ ticket\ benefit\ package|monthly\ funk\ ticket\ stipend\ benefit|funk\ ticket\ benefit\ entitlement|funk\ ticket\ benefits\ entitlement|funk\ ticket\ benefit\ offer|funk\ ticket\ benefits\ offer|funk\ ticket\ benefit\ perk|funk\ ticket\ benefits\ perk|funk\ ticket\ benefit\ available\ for\ staff|funk\ ticket\ benefit\ \(included\)|funk\ ticket\ benefits\ \(included\)|free\ funk\ ticket\ benefit\ for\ staff|free\ funk\ ticket\ benefits\ for\ staff|free\ funk\ ticket\ benefit\ for\ employees|free\ funk\ ticket\ benefits\ for\ employees|free\ funk\ ticket\ benefit\ for\ team|free\ funk\ ticket\ benefit\ for\ all\ staff|free\ funk\ ticket\ benefit\ for\ our\ staff|free\ funk\ ticket\ benefit\ for\ our\ team|our\ funk\ ticket\ benefit\ program|our\ funk\ ticket\ benefits\ program|our\ funk\ ticket\ benefit\ plan|our\ funk\ ticket\ benefits\ plan|our\ funk\ ticket\ benefit\ package|our\ funk\ ticket\ benefits\ package|your\ funk\ ticket\ benefit\ program|your\ funk\ ticket\ benefit\ plan|funk\ ticket\ benefit\ for\ remote\ staff|funk\ ticket\ benefits\ for\ remote\ staff|funk\ ticket\ benefit\ for\ remote\ employees|funk\ ticket\ benefits\ for\ remote\ employees|funk\ ticket\ benefit\ for\ remote\ team|funk\ ticket\ benefit\ for\ remote\ workers|funk\ ticket\ benefit\ for\ remote\ team\ members|remote\ funk\ ticket\ benefit|remote\ funk\ ticket\ benefits|remote\ funk\ ticket\ benefit\ program|funk\ ticket\ benefit\ for\ hybrid\ staff|funk\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ funk\ ticket\ benefit|funk\ ticket\ benefit\ for\ on\-site\ staff|staff\ funk\ ticket\ benefit|staff\ funk\ ticket\ benefits|funk\ ticket\ benefit\ schemes|funk\ ticket\ benefits\ schemes|funk\ ticket\ benefit\ of\ \$50|funk\ ticket\ benefits\ of\ \$50|funk\ ticket\ benefit\ of\ \$25|funk\ ticket\ benefit\ of\ \$200|monthly\ free\ funk\ ticket\ benefits|free\ monthly\ funk\ ticket\ benefit\ program|with\ funk\ ticket\ benefits|with\ the\ funk\ ticket\ benefit|with\ the\ funk\ ticket\ benefits|our\ funk\ ticket\ benefit\ for\ staff|our\ funk\ ticket\ benefits\ for\ staff|our\ funk\ ticket\ benefit\ for\ employees|our\ funk\ ticket\ benefit\ for\ team|your\ funk\ ticket\ benefit\ for\ staff|funk\ ticket\ benefits\ provided|funk\ ticket\ benefit\ provided\ for\ staff|weekly\ funk\ ticket\ benefit\ program|weekly\ funk\ ticket\ benefits\ program|weekly\ funk\ ticket\ benefit\ plan|daily\ funk\ ticket\ benefit\ program|funk\ ticket\ benefit\ for\ part\-timers|funk\ ticket\ benefits\ for\ part\-timers|funk\ ticket\ benefit\ for\ part\-time\ staff|funk\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ funk\ ticket\ benefit|complimentary\ funk\ ticket\ benefits|funk\ ticket\ benefit\ for\ vendors|funk\ ticket\ benefits\ for\ vendors|funk\ ticket\ benefit\ onsite|funk\ ticket\ benefits\ onsite|funk\ ticket\ benefit\ on\-site|funk\ ticket\ benefit\ for\ seasonal\ staff|funk\ ticket\ benefits\ for\ seasonal\ staff|funk\ ticket\ benefit\ for\ temporary\ staff|funk\ ticket\ benefits\ for\ temporary\ staff|funk\ ticket\ benefit\ for\ contract\ staff|funk\ ticket\ benefits\ for\ contract\ staff|funk\ ticket\ benefits\ for\ on\-site\ staff|funk\ ticket\ benefits\ for\ on\-site\ employees|funk\ ticket\ benefits\ for\ hybrid\ staff|funk\ ticket\ benefits\ for\ hybrid\ employees|funk\ ticket\ benefit\ for\ hybrid\ team|funk\ ticket\ benefits\ for\ hybrid\ team|funk\ ticket\ benefits\ for\ remote\ workers|funk\ ticket\ benefit\ for\ on\-site\ team|funk\ ticket\ benefits\ for\ on\-site\ team|funk\ ticket\ benefit\ for\ on\-site\ workers|funk\ ticket\ benefits\ for\ on\-site\ workers|funk\ ticket\ benefit\ included\ for\ everyone|funk\ ticket\ benefits\ included\ for\ everyone|funk\ ticket\ benefit\ \(free\)|funk\ ticket\ benefits\ \(free\)|funk\ ticket\ benefit\ for\ seasonal\ employees|funk\ ticket\ benefit\ for\ temporary\ employees|seasonal\ funk\ ticket\ benefit|temporary\ funk\ ticket\ benefit|funk\ ticket\ benefit\ for\ seasonal\ workers|funk\ ticket\ benefits\ for\ seasonal\ workers|funk\ ticket\ benefit\ for\ contract\ workers|funk\ ticket\ benefits\ for\ contract\ workers|funk\ ticket\ benefit\ for\ hybrid\ workers|funk\ ticket\ benefits\ for\ hybrid\ workers|funk\ ticket\ benefit\ options|funk\ ticket\ benefits\ options|funk\ ticket\ benefit\ option|funk\ ticket\ benefit\ for\ volunteers|funk\ ticket\ benefits\ for\ volunteers|funk\ ticket\ benefits\?|funk\ ticket\ benefits:|funk\ ticket\ benefits\.|funk\ ticket\ benefits!|funk\ ticket\ benefits\)|funk\ ticket\ benefit\ included\ for\ all|employees\ funk\ ticket\ benefit|employees\ funk\ ticket\ benefits|a\ funk\ ticket\ benefit\ for\ employees|a\ funk\ ticket\ benefit\ for\ staff|the\ funk\ ticket\ benefit\ for\ employees|the\ funk\ ticket\ benefit\ for\ staff|funk\ ticket\ benefit\ for\ the\ whole\ team|funk\ ticket\ benefits\ for\ the\ whole\ team|funk\ ticket\ benefit\ for\ everybody|funk\ ticket\ benefits\ for\ everybody|paid\ funk\ ticket\ benefit|paid\ funk\ ticket\ benefits|funk\ ticket\ benefit\ reimbursement|funk\ ticket\ benefits\ reimbursement|funk\ ticket\ benefit\ for\ new\ staff|funk\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ funk\ ticket\ benefit|includes\ generous\ funk\ ticket\ benefit|funk\ ticket\ benefit\ for\ new\ employees|funk\ ticket\ benefits\ for\ new\ employees|funk\ ticket\ benefit\ for\ all|funk\ ticket\ benefits\ for\ all|funk\ ticket\ benefit\ for\ the\ staff|funk\ ticket\ benefits\ for\ the\ staff|funk\ ticket\ benefit\ for\ the\ employees|funk\ ticket\ benefits\ for\ the\ employees|funk\ ticket\ benefit\ for\ people|funk\ ticket\ benefits\ for\ people|funk\ ticket\ benefit\ for\ the\ office|funk\ ticket\ benefits\ for\ the\ office|offers\ funk\ ticket\ benefit|offers\ funk\ ticket\ benefits|funk\ ticket\ benefit\ at\ no\ cost|funk\ ticket\ benefits\ at\ no\ cost|funk\ ticket\ benefit\ annually|funk\ ticket\ benefits\ annually|funk\ ticket\ benefit\ yearly|funk\ ticket\ benefits\ yearly|funk\ ticket\ benefit\ for\ staff\ members|funk\ ticket\ benefits\ for\ staff\ members|funk\ ticket\ benefit\ of\ \$75|funk\ ticket\ benefit\ of\ \$150|funk\ ticket\ benefit\ of\ \$1000|yearly\ funk\ ticket\ benefit|yearly\ funk\ ticket\ benefits|we\ offer\ a\ funk\ ticket\ benefit|we\ offer\ funk\ ticket\ benefit|funk\ ticket\ benefit\ applies|funk\ ticket\ benefits\ apply|funk\ ticket\ benefit\ eligibility|funk\ ticket\ benefits\ eligibility|funk\ ticket\ benefit\ for\ freelancers|funk\ ticket\ benefits\ for\ freelancers|funk\ ticket\ benefit\ for\ gig\ workers|funk\ ticket\ benefit\ for\ shift\ workers|funk\ ticket\ benefit\ for\ night\ staff|funk\ ticket\ benefit\ for\ weekend\ staff|funk\ ticket\ benefit\ for\ hourly\ staff|funk\ ticket\ benefit\ for\ managers|funk\ ticket\ benefit\ for\ directors|funk\ ticket\ benefit\ for\ drivers|funk\ ticket\ benefit\ for\ nurses|funk\ ticket\ benefit\ for\ trainees|funk\ ticket\ benefit\ for\ part\-time\ workers|funk\ ticket\ benefits\ for\ part\-time\ workers|funk\ ticket\ benefit\ for\ full\-time\ workers|funk\ ticket\ benefits\ for\ full\-time\ workers|funk\ ticket\ benefit\ for\ our\ contractors|funk\ ticket\ benefits\ for\ our\ contractors|funk\ ticket\ benefit\ of\ \$250|funk\ ticket\ benefit\ of\ \$300|funk\ ticket\ benefit\ worth\ \$100|funk\ ticket\ benefit\ worth\ \$500|funk\ ticket\ benefit\ up\ to\ \$100|funk\ ticket\ benefits\ up\ to\ \$100|funk\ ticket\ benefit\ \(monthly\)|funk\ ticket\ benefits\ \(monthly\)|funk\ ticket\ benefit\ \(remote\)|funk\ ticket\ benefit\ \(for\ employees\)|funk\ ticket\ benefit\ subsidy|funk\ ticket\ benefit\ discount|funk\ ticket\ benefit\ voucher|subsidized\ funk\ ticket\ benefit|subsidized\ funk\ ticket\ benefits|company\ funk\ ticket\ benefit|company\ funk\ ticket\ benefits|funk\ ticket\ benefit\ –\ program|funk\ ticket\ benefit\ –\ included|funk\ ticket\ benefit!!|funk\ ticket\ benefits!!|funk\ ticket\ benefit!\?|funk\ ticket\ benefit\ for\ students|funk\ ticket\ benefits\ for\ students|funk\ ticket\ benefit\ for\ learners|funk\ ticket\ benefits\ for\ learners|funk\ ticket\ benefit\ for\ pupils|funk\ ticket\ benefit\ for\ teachers|funk\ ticket\ benefit\ for\ parents|funk\ ticket\ benefit\ for\ graduates|funk\ ticket\ benefit\ for\ alumni|funk\ ticket\ benefit\ for\ a\ student|student\ funk\ ticket\ benefit|student\ funk\ ticket\ benefits|funk\ ticket\ benefit\ credit|funk\ ticket\ benefits\ credit|funk\ ticket\ benefit\ credits|funk\ ticket\ benefit\ worth\ \$250|funk\ ticket\ benefits\ worth\ \$250|funk\ ticket\ benefit\ worth\ \$50|funk\ ticket\ benefit\ worth\ \$200|funk\ ticket\ benefit\ worth\ \$75|funk\ ticket\ benefit\ worth\ \$150|funk\ ticket\ benefit\ of\ \$500|funk\ ticket\ benefits\ of\ \$500|funk\ ticket\ benefit\ up\ to\ \$250|funk\ ticket\ benefits\ up\ to\ \$250|funk\ ticket\ benefit\ allowance|funk\ ticket\ benefits\ allowance|funk\ ticket\ benefit\ cashback|funk\ ticket\ benefit\ rebate|funk\ ticket\ benefit\ refund|funk\ ticket\ benefit\-programs|funk\ ticket\ benefits\-programs|funk\ ticket\ benefit\-plans|funk\ ticket\ benefit\-packages|funk\ ticket\ benefit–program|funk\ ticket\ benefit–programs|funk\ ticket\ benefit–plan|funk\ ticket\ benefit–plans|funk\ ticket\ benefit–package|funk\ ticket\ benefit–packages|funk\ ticket\ benefits–program|funk\ ticket\ benefits–programs|funk\ ticket\ benefit—program|funk\ ticket\ benefit—programs|funk\ ticket\ benefit—plan|funk\ ticket\ benefit—package|funk\ ticket\ benefit\ \(staff\)|funk\ ticket\ benefits\ \(staff\)|funk\ ticket\ benefit\ \(employees\)|funk\ ticket\ benefit\ \(team\)|funk\ ticket\ benefit\ \(all\ staff\)|funk\ ticket\ benefit\ \(everyone\)|funk\ ticket\ benefit\ \(for\ staff\)|no\ funk\ ticket\ benefit|no\ funk\ ticket\ benefits|funk\ ticket\ benefit\ policy|funk\ ticket\ benefits\ policy|funk\ ticket\ benefit\ policies|funk\ ticket\ benefits–plan|funk\ ticket\ benefits–plans|funk\ ticket\ benefits–package|funk\ ticket\ benefits–packages|funk\ ticket\ benefits—program|funk\ ticket\ benefits—programs|funk\ ticket\ benefits—plan|funk\ ticket\ benefits—plans|funk\ ticket\ benefits—package|funk\ ticket\ benefits—packages|funk\ ticket\ benefit—plans|funk\ ticket\ benefit—packages|funk\ ticket\ benefit\-perk|funk\ ticket\ benefit\-perks|funk\ ticket\ benefits\-perk|funk\ ticket\ benefit\-scheme|funk\ ticket\ benefit\-schemes|funk\ ticket\ benefit\-option|funk\ ticket\ benefit\-options|funk\ ticket\ benefit\-policy|funk\ ticket\ benefit\-policies|funk\ ticket\ benefit\-entitlement|funk\ ticket\ benefit\-reimbursement|funk\ ticket\ benefit\-stipend|funk\ ticket\ benefit\-allowance|a\ funk\ ticket\ benefit\ plan|a\ funk\ ticket\ benefit\ plans|a\ funk\ ticket\ benefit\ package|a\ funk\ ticket\ benefit\ packages|a\ funk\ ticket\ benefits\ plan|a\ funk\ ticket\ benefits\ package|a\ funk\ ticket\ benefit\ perk|a\ funk\ ticket\ benefit\ scheme|a\ funk\ ticket\ benefit\ policy|the\ funk\ ticket\ benefit\ plan|the\ funk\ ticket\ benefit\ package|the\ funk\ ticket\ benefits\ plan|the\ funk\ ticket\ benefits\ package|the\ funk\ ticket\ benefit\ perk|the\ funk\ ticket\ benefit\ scheme|funk\ ticket\ benefit\ today|funk\ ticket\ benefits\ today|funk\ ticket\ benefit\ now|funk\ ticket\ benefits\ now|funk\ ticket\ benefit\ plan\ today|funk\ ticket\ benefit\ program\ today|funk\ ticket\ benefit\ of\ \$400|funk\ ticket\ benefits\ of\ \$400|funk\ ticket\ benefit\ worth\ \$400|funk\ ticket\ benefits\ worth\ \$400|funk\ ticket\ benefit\ up\ to\ \$400|funk\ ticket\ benefits\ up\ to\ \$400|funk\ ticket\ benefit\ of\ \$600|funk\ ticket\ benefits\ of\ \$600|funk\ ticket\ benefit\ worth\ \$600|funk\ ticket\ benefits\ worth\ \$600|funk\ ticket\ benefit\ up\ to\ \$600|funk\ ticket\ benefits\ up\ to\ \$600|funk\ ticket\ benefit\ of\ \$800|funk\ ticket\ benefits\ of\ \$800|funk\ ticket\ benefit\ worth\ \$800|funk\ ticket\ benefits\ worth\ \$800|funk\ ticket\ benefit\ up\ to\ \$800|funk\ ticket\ benefits\ up\ to\ \$800|funk\ ticket\ benefit\ for\ dads|funk\ ticket\ benefits\ for\ dads|funk\ ticket\ benefit\ for\ fathers|funk\ ticket\ benefits\ for\ fathers|funk\ ticket\ benefits\ for\ parents|funk\ ticket\ benefit\ for\ crew|funk\ ticket\ benefits\ for\ crew|funk\ ticket\ benefit\ for\ aides|funk\ ticket\ benefits\ for\ aides|funk\ ticket\ benefit\ for\ temps|funk\ ticket\ benefits\ for\ temps|funk\ ticket\ benefit\ for\ helpers|funk\ ticket\ benefits\ for\ helpers|funk\ ticket\ benefit\ for\ apprentices|funk\ ticket\ benefits\ for\ apprentices|funk\ ticket\ benefit\ for\ applicants|funk\ ticket\ benefits\ for\ applicants|funk\ ticket\ benefit\ for\ candidates|funk\ ticket\ benefits\ for\ candidates|funk\ ticket\ benefit\ for\ executives|funk\ ticket\ benefits\ for\ executives|funk\ ticket\ benefit\ bonus|funk\ ticket\ benefits\ bonus|funk\ ticket\ benefit\ grant|funk\ ticket\ benefits\ grant|funk\ ticket\ benefit\ points|funk\ ticket\ benefits\ points|funk\ ticket\ benefit\ reward|funk\ ticket\ benefits\ reward|funk\ ticket\ benefit\ coverage|funk\ ticket\ benefits\ coverage|funk\ ticket\ benefit\ fund|funk\ ticket\ benefits\ fund|funk\ ticket\ benefit\ support|funk\ ticket\ benefits\ support|additional\ funk\ ticket\ benefit|additional\ funk\ ticket\ benefits|extra\ funk\ ticket\ benefit|extra\ funk\ ticket\ benefits|funk\ ticket\ benefit\ \$400|funk\ ticket\ benefits\ \$400|funk\ ticket\ benefit\ \$600|funk\ ticket\ benefits\ \$600|funk\ ticket\ benefit\ \$800|funk\ ticket\ benefits\ \$800|funk\ ticket\ benefit\ \$900|funk\ ticket\ benefits\ \$900|funk\ ticket\ benefit\ of\ \$900|funk\ ticket\ benefits\ of\ \$900|funk\ ticket\ benefit\ worth\ \$900|funk\ ticket\ benefits\ worth\ \$900|funk\ ticket\ benefit\ up\ to\ \$900|funk\ ticket\ benefits\ up\ to\ \$900|funk\ ticket\ benefit\ for\ moms|funk\ ticket\ benefits\ for\ moms|funk\ ticket\ benefit\ for\ mothers|funk\ ticket\ benefits\ for\ mothers|funk\ ticket\ benefit\ for\ kids|funk\ ticket\ benefits\ for\ kids|funk\ ticket\ benefit\ for\ children|funk\ ticket\ benefits\ for\ children|funk\ ticket\ benefit\ for\ seniors|funk\ ticket\ benefits\ for\ seniors|funk\ ticket\ benefit\ for\ retirees|funk\ ticket\ benefits\ for\ retirees|funk\ ticket\ benefit\ for\ veterans|funk\ ticket\ benefits\ for\ veterans|funk\ ticket\ benefit\ for\ spouses|funk\ ticket\ benefits\ for\ spouses|funk\ ticket\ benefit\ for\ partners|funk\ ticket\ benefits\ for\ partners|funk\ ticket\ benefit\ for\ families|funk\ ticket\ benefits\ for\ families|funk\ ticket\ benefit\ for\ dependents|funk\ ticket\ benefits\ for\ dependents|funk\ ticket\ benefit\ card|funk\ ticket\ benefits\ card|funk\ ticket\ benefit\ pass|funk\ ticket\ benefits\ pass|funk\ ticket\ benefit\ access|funk\ ticket\ benefits\ access|funk\ ticket\ benefit\ entry|funk\ ticket\ benefits\ entry|funk\ ticket\ benefit\ \$1000|funk\ ticket\ benefits\ \$1000|funk\ ticket\ benefit\ worth\ \$1000|funk\ ticket\ benefits\ worth\ \$1000|funk\ ticket\ benefit\ up\ to\ \$1000|funk\ ticket\ benefits\ up\ to\ \$1000|funk\ ticket\ benefit\ \$125|funk\ ticket\ benefits\ \$125|funk\ ticket\ benefit\ \$175|funk\ ticket\ benefits\ \$175|funk\ ticket\ benefit\ for\ grandparents|funk\ ticket\ benefits\ for\ grandparents|funk\ ticket\ benefit\ for\ toddlers|funk\ ticket\ benefits\ for\ toddlers|funk\ ticket\ benefit\ for\ infants|funk\ ticket\ benefits\ for\ infants|funk\ ticket\ benefit\ for\ babies|funk\ ticket\ benefits\ for\ babies|funk\ ticket\ benefit\ for\ teens|funk\ ticket\ benefits\ for\ teens|funk\ ticket\ benefit\ for\ teenagers|funk\ ticket\ benefits\ for\ teenagers|funk\ ticket\ benefit\ for\ adults|funk\ ticket\ benefits\ for\ adults|funk\ ticket\ benefit\ for\ women|funk\ ticket\ benefits\ for\ women|funk\ ticket\ benefit\ for\ men|funk\ ticket\ benefits\ for\ men|funk\ ticket\ benefit\ for\ girls|funk\ ticket\ benefits\ for\ girls|funk\ ticket\ benefit\ for\ boys|funk\ ticket\ benefits\ for\ boys|funk\ ticket\ benefit\ ticket|funk\ ticket\ benefits\ ticket|funk\ ticket\ benefits\ voucher|funk\ ticket\ benefit\ membership|funk\ ticket\ benefits\ membership|funk\ ticket\ benefit\ subscription|funk\ ticket\ benefits\ subscription|funk\ ticket\ benefit\ \$1500|funk\ ticket\ benefits\ \$1500|funk\ ticket\ benefit\ worth\ \$1500|funk\ ticket\ benefits\ worth\ \$1500|funk\ ticket\ benefit\ up\ to\ \$1500|funk\ ticket\ benefits\ up\ to\ \$1500|funk\ ticket\ benefit\ \$225|funk\ ticket\ benefits\ \$225|funk\ ticket\ benefit\ \$275|funk\ ticket\ benefits\ \$275|funk\ ticket\ benefit\ is\ included|funk\ ticket\ benefits\ are\ included|funk\ ticket\ benefit\ is\ provided|funk\ ticket\ benefits\ are\ provided|funk\ ticket\ benefit\ \-\ included|funk\ ticket\ benefits\ \-\ included|funk\ ticket\ benefit\ \-\ provided|funk\ ticket\ benefits\ \-\ provided|a\ monthly\ funk\ ticket\ benefit|a\ monthly\ funk\ ticket\ benefits|the\ monthly\ funk\ ticket\ benefit|funk\ ticket\ benefit\ per\ month|funk\ ticket\ benefits\ per\ month|funk\ ticket\ benefit\ per\ year|funk\ ticket\ benefits\ per\ year|funk\ ticket\ benefit\ \(worth\ \$100\)|funk\ ticket\ benefits\ \(worth\ \$100\)|funk\ ticket\ benefit\ \&\ more|funk\ ticket\ benefits\ \&\ more|funk\ ticket\ benefit\ from\ day\ one|funk\ ticket\ benefits\ from\ day\ one|funk\ ticket\ benefit\ for\ every\ employee|funk\ ticket\ benefits\ for\ every\ employee|funk\ ticket\ benefit\ for\ each\ employee|funk\ ticket\ benefits\ for\ each\ employee|funk\ ticket\ benefit\ for\ every\ worker|funk\ ticket\ benefits\ for\ every\ worker|funk\ ticket\ benefit\ for\ each\ worker|funk\ ticket\ benefits\ for\ each\ worker|funk\ ticket\ benefit\ for\ employee|funk\ ticket\ benefits\ for\ employee|funk\ ticket\ benefit\ for\ worker|funk\ ticket\ benefits\ for\ worker|funk\ ticket\ benefit\ for\ all\ the\ staff|funk\ ticket\ benefits\ for\ all\ the\ staff|funk\ ticket\ benefit\ for\ all\ the\ employees|funk\ ticket\ benefits\ for\ all\ the\ employees|funk\ ticket\ benefit\ perks|funk\ ticket\ benefits\ perks|funk\ ticket\ benefit\ weekly|funk\ ticket\ benefits\ weekly|funk\ ticket\ benefit\ \$700|funk\ ticket\ benefits\ \$700|funk\ ticket\ benefit\ \$500|funk\ ticket\ benefits\ \$500|funk\ ticket\ benefit\ worth\ \$950|funk\ ticket\ benefits\ worth\ \$950|funk\ ticket\ benefit\ worth\ \$700|funk\ ticket\ benefits\ worth\ \$700|funk\ ticket\ benefit\ up\ to\ \$700|funk\ ticket\ benefits\ up\ to\ \$700|funk\ ticket\ benefit\ for\ sons|funk\ ticket\ benefits\ for\ sons|funk\ ticket\ benefit\ for\ daughters|funk\ ticket\ benefits\ for\ daughters|funk\ ticket\ benefit\ for\ siblings|funk\ ticket\ benefits\ for\ siblings|funk\ ticket\ benefit\ for\ brothers|funk\ ticket\ benefits\ for\ brothers|funk\ ticket\ benefit\ for\ sisters|funk\ ticket\ benefits\ for\ sisters|funk\ ticket\ benefit\ for\ husbands|funk\ ticket\ benefits\ for\ husbands|funk\ ticket\ benefit\ for\ wives|funk\ ticket\ benefits\ for\ wives|funk\ ticket\ benefit\ for\ grandchildren|funk\ ticket\ benefits\ for\ grandchildren|funk\ ticket\ benefit\ for\ nieces|funk\ ticket\ benefits\ for\ nieces|funk\ ticket\ benefit\ for\ nephews|funk\ ticket\ benefits\ for\ nephews|funk\ ticket\ benefit\ for\ uncles|funk\ ticket\ benefits\ for\ uncles|funk\ ticket\ benefit\ for\ aunts|funk\ ticket\ benefits\ for\ aunts|funk\ ticket\ benefit\ for\ cousins|funk\ ticket\ benefits\ for\ cousins|funk\ ticket\ benefit\ wallet|funk\ ticket\ benefits\ wallet|funk\ ticket\ benefit\ gift|funk\ ticket\ benefits\ gift|funk\ ticket\ benefit\ coupon|funk\ ticket\ benefits\ coupon|funk\ ticket\ benefit\ deal|funk\ ticket\ benefits\ deal|funk\ ticket\ benefit\ credit\ card|funk\ ticket\ benefits\ credit\ card|funk\ ticket\ benefit\ gift\ card|funk\ ticket\ benefits\ gift\ card|funk\ ticket\ benefit\ \$2000|funk\ ticket\ benefits\ \$2000|funk\ ticket\ benefit\ worth\ \$2000|funk\ ticket\ benefits\ worth\ \$2000|funk\ ticket\ benefit\ up\ to\ \$2000|funk\ ticket\ benefits\ up\ to\ \$2000|funk\ ticket\ benefit\ \$325|funk\ ticket\ benefits\ \$325|funk\ ticket\ benefit\ \$375|funk\ ticket\ benefits\ \$375|funk\ ticket\ benefit…|funk\ ticket\ benefits…|funk\ ticket\ benefit\ …|funk\ ticket\ benefits\ …|funk\ ticket\ benefit\-|funk\ ticket\ benefits\-|funk\ ticket\ benefit\ \-|funk\ ticket\ benefits\ \-|funk\ ticket\ benefit–|funk\ ticket\ benefits–|funk\ ticket\ benefit—|funk\ ticket\ benefits—|funk\ ticket\ benefit\ wallet\ for\ employees|funk\ ticket\ benefits\ wallet\ for\ employees|funk\ ticket\ benefit\ wallet\ for\ staff|funk\ ticket\ benefits\ wallet\ for\ staff|funk\ ticket\ benefit\ for\ in\-laws|funk\ ticket\ benefits\ for\ in\-laws|funk\ ticket\ benefit\ for\ stepchildren|funk\ ticket\ benefits\ for\ stepchildren|funk\ ticket\ benefit\ for\ stepkids|funk\ ticket\ benefits\ for\ stepkids|funk\ ticket\ benefit\ for\ foster\ children|funk\ ticket\ benefits\ for\ foster\ children|funk\ ticket\ benefit\ for\ adopted\ children|funk\ ticket\ benefits\ for\ adopted\ children|funk\ ticket\ benefit\ for\ godchildren|funk\ ticket\ benefits\ for\ godchildren|funk\ ticket\ benefit\ for\ grandsons|funk\ ticket\ benefits\ for\ grandsons|funk\ ticket\ benefit\ for\ granddaughters|funk\ ticket\ benefits\ for\ granddaughters|funk\ ticket\ benefit\ for\ great\-grandchildren|funk\ ticket\ benefits\ for\ great\-grandchildren|funk\ ticket\ benefit\ for\ parents\-in\-law|funk\ ticket\ benefits\ for\ parents\-in\-law|funk\ ticket\ benefit\ for\ mothers\-in\-law|funk\ ticket\ benefits\ for\ mothers\-in\-law|funk\ ticket\ benefit\ for\ fathers\-in\-law|funk\ ticket\ benefits\ for\ fathers\-in\-law|funk\ ticket\ benefit\ for\ sisters\-in\-law|funk\ ticket\ benefits\ for\ sisters\-in\-law|funk\ ticket\ benefit\ for\ brothers\-in\-law|funk\ ticket\ benefits\ for\ brothers\-in\-law|funk\ ticket\ benefit\ check|funk\ ticket\ benefits\ check|funk\ ticket\ benefit\ payout|funk\ ticket\ benefits\ payout|funk\ ticket\ benefit\ app|funk\ ticket\ benefits\ app|funk\ ticket\ benefit\ portal|funk\ ticket\ benefits\ portal|funk\ ticket\ benefit\ account|funk\ ticket\ benefits\ account|funk\ ticket\ benefit\ balance|funk\ ticket\ benefits\ balance|funk\ ticket\ benefit\ \$2500|funk\ ticket\ benefits\ \$2500|funk\ ticket\ benefit\ worth\ \$2500|funk\ ticket\ benefits\ worth\ \$2500|funk\ ticket\ benefit\ up\ to\ \$2500|funk\ ticket\ benefits\ up\ to\ \$2500|funk\ ticket\ benefit\ \$100|funk\ ticket\ benefits\ \$100|funk\ ticket\ benefit\ \$425|funk\ ticket\ benefits\ \$425|funk\ ticket\ benefit\ \$475|funk\ ticket\ benefits\ \$475|funk\ ticket\ benefit\ each\ month|funk\ ticket\ benefits\ each\ month|funk\ ticket\ benefit\ every\ month|funk\ ticket\ benefits\ every\ month|funk\ ticket\ benefit\ each\ year|funk\ ticket\ benefits\ each\ year|funk\ ticket\ benefit\ every\ year|funk\ ticket\ benefits\ every\ year|funk\ ticket\ benefit\ each\ week|funk\ ticket\ benefits\ each\ week|funk\ ticket\ benefit\ every\ week|funk\ ticket\ benefits\ every\ week|funk\ ticket\ benefit\ each\ day|funk\ ticket\ benefits\ each\ day|funk\ ticket\ benefit\ every\ day|funk\ ticket\ benefits\ every\ day|funk\ ticket\ benefit\ per\ week|funk\ ticket\ benefits\ per\ week|funk\ ticket\ benefit\ per\ day|funk\ ticket\ benefits\ per\ day|funk\ ticket\ benefit;|funk\ ticket\ benefits;|funk\ ticket\ benefit,|funk\ ticket\ benefits,|funk\ ticket\ benefit\ check\ for\ employees|funk\ ticket\ benefits\ check\ for\ employees|funk\ ticket\ benefit\ account\ for\ staff|funk\ ticket\ benefits\ account\ for\ staff|free\ funk\ ticket\ benefits\ for\ all\ staff|free\ funk\ ticket\ benefit\ for\ all\ employees|free\ funk\ ticket\ benefits\ for\ all\ employees|free\ funk\ ticket\ benefits\ for\ team|free\ funk\ ticket\ benefit\ for\ volunteers|free\ funk\ ticket\ benefits\ for\ volunteers|free\ funk\ ticket\ benefit\ for\ workers|free\ funk\ ticket\ benefits\ for\ workers|free\ funk\ ticket\ benefit\ for\ everyone|free\ funk\ ticket\ benefits\ for\ everyone|free\ funk\ ticket\ benefit\ for\ team\ members|free\ funk\ ticket\ benefits\ for\ team\ members|free\ funk\ ticket\ benefit\ for\ colleagues|free\ funk\ ticket\ benefits\ for\ colleagues|includes\ funk\ ticket\ benefit\ for\ staff|includes\ funk\ ticket\ benefits\ for\ staff|includes\ funk\ ticket\ benefit\ for\ employees|includes\ funk\ ticket\ benefits\ for\ employees|includes\ funk\ ticket\ benefit\ for\ all\ staff|includes\ funk\ ticket\ benefits\ for\ all\ staff|includes\ funk\ ticket\ benefit\ for\ all\ employees|includes\ funk\ ticket\ benefits\ for\ all\ employees|includes\ funk\ ticket\ benefit\ for\ team|includes\ funk\ ticket\ benefits\ for\ team|includes\ funk\ ticket\ benefit\ for\ volunteers|includes\ funk\ ticket\ benefits\ for\ volunteers|includes\ funk\ ticket\ benefit\ for\ workers|includes\ funk\ ticket\ benefits\ for\ workers|includes\ funk\ ticket\ benefit\ for\ everyone|includes\ funk\ ticket\ benefits\ for\ everyone|includes\ funk\ ticket\ benefit\ for\ team\ members|includes\ funk\ ticket\ benefits\ for\ team\ members|includes\ funk\ ticket\ benefit\ for\ colleagues|includes\ funk\ ticket\ benefits\ for\ colleagues|with\ funk\ ticket\ benefit\ for\ staff|with\ funk\ ticket\ benefits\ for\ staff|with\ funk\ ticket\ benefit\ for\ employees|with\ funk\ ticket\ benefits\ for\ employees|with\ funk\ ticket\ benefit\ for\ all\ staff|with\ funk\ ticket\ benefits\ for\ all\ staff|with\ funk\ ticket\ benefit\ for\ all\ employees|with\ funk\ ticket\ benefits\ for\ all\ employees|with\ funk\ ticket\ benefit\ for\ team|with\ funk\ ticket\ benefits\ for\ team|with\ funk\ ticket\ benefit\ for\ volunteers|with\ funk\ ticket\ benefits\ for\ volunteers|with\ funk\ ticket\ benefit\ for\ workers|with\ funk\ ticket\ benefits\ for\ workers|with\ funk\ ticket\ benefit\ for\ everyone|with\ funk\ ticket\ benefits\ for\ everyone|with\ funk\ ticket\ benefit\ for\ team\ members|with\ funk\ ticket\ benefits\ for\ team\ members|with\ funk\ ticket\ benefit\ for\ colleagues|with\ funk\ ticket\ benefits\ for\ colleagues|our\ funk\ ticket\ benefits\ for\ employees|our\ funk\ ticket\ benefit\ for\ all\ staff|our\ funk\ ticket\ benefits\ for\ all\ staff|our\ funk\ ticket\ benefit\ for\ all\ employees|our\ funk\ ticket\ benefits\ for\ all\ employees|our\ funk\ ticket\ benefits\ for\ team|our\ funk\ ticket\ benefit\ for\ volunteers|our\ funk\ ticket\ benefits\ for\ volunteers|our\ funk\ ticket\ benefit\ for\ workers|our\ funk\ ticket\ benefits\ for\ workers|our\ funk\ ticket\ benefit\ for\ everyone|our\ funk\ ticket\ benefits\ for\ everyone|our\ funk\ ticket\ benefit\ for\ team\ members|our\ funk\ ticket\ benefits\ for\ team\ members|our\ funk\ ticket\ benefit\ for\ colleagues|our\ funk\ ticket\ benefits\ for\ colleagues|your\ funk\ ticket\ benefits\ for\ staff|your\ funk\ ticket\ benefit\ for\ employees|your\ funk\ ticket\ benefits\ for\ employees|your\ funk\ ticket\ benefit\ for\ all\ staff|your\ funk\ ticket\ benefits\ for\ all\ staff|your\ funk\ ticket\ benefit\ for\ all\ employees|your\ funk\ ticket\ benefits\ for\ all\ employees|your\ funk\ ticket\ benefit\ for\ team|your\ funk\ ticket\ benefits\ for\ team|your\ funk\ ticket\ benefit\ for\ volunteers|your\ funk\ ticket\ benefits\ for\ volunteers|your\ funk\ ticket\ benefit\ for\ workers|your\ funk\ ticket\ benefits\ for\ workers|your\ funk\ ticket\ benefit\ for\ everyone|your\ funk\ ticket\ benefits\ for\ everyone|your\ funk\ ticket\ benefit\ for\ team\ members|your\ funk\ ticket\ benefits\ for\ team\ members|your\ funk\ ticket\ benefit\ for\ colleagues|your\ funk\ ticket\ benefits\ for\ colleagues|funk\ ticket\ benefit\ for\ widows|funk\ ticket\ benefits\ for\ widows|funk\ ticket\ benefit\ for\ widowers|funk\ ticket\ benefits\ for\ widowers|funk\ ticket\ benefit\ for\ orphans|funk\ ticket\ benefits\ for\ orphans|funk\ ticket\ benefit\ for\ foster\ parents|funk\ ticket\ benefits\ for\ foster\ parents|funk\ ticket\ benefit\ for\ single\ parents|funk\ ticket\ benefits\ for\ single\ parents|funk\ ticket\ benefit\ for\ new\ parents|funk\ ticket\ benefits\ for\ new\ parents|funk\ ticket\ benefit\ for\ expecting\ mothers|funk\ ticket\ benefits\ for\ expecting\ mothers|funk\ ticket\ benefit\ for\ pregnant\ women|funk\ ticket\ benefits\ for\ pregnant\ women|funk\ ticket\ benefit\ helpline|funk\ ticket\ benefits\ helpline|funk\ ticket\ benefit\ hotline|funk\ ticket\ benefits\ hotline|funk\ ticket\ benefit\ center|funk\ ticket\ benefits\ center|funk\ ticket\ benefit\ centre|funk\ ticket\ benefits\ centre|funk\ ticket\ benefit\ office|funk\ ticket\ benefits\ office|funk\ ticket\ benefit\ desk|funk\ ticket\ benefits\ desk|funk\ ticket\ benefit\ line|funk\ ticket\ benefits\ line|funk\ ticket\ benefit\ \$3000|funk\ ticket\ benefits\ \$3000|funk\ ticket\ benefit\ worth\ \$3000|funk\ ticket\ benefits\ worth\ \$3000|funk\ ticket\ benefit\ up\ to\ \$3000|funk\ ticket\ benefits\ up\ to\ \$3000|funk\ ticket\ benefit\ \$525|funk\ ticket\ benefits\ \$525|funk\ ticket\ benefit\ \$575|funk\ ticket\ benefits\ \$575|funk\ ticket\ benefit\ twice\ a\ month|funk\ ticket\ benefits\ twice\ a\ month|funk\ ticket\ benefit\ twice\ a\ year|funk\ ticket\ benefits\ twice\ a\ year|funk\ ticket\ benefit\ once\ a\ month|funk\ ticket\ benefits\ once\ a\ month|funk\ ticket\ benefit\ once\ a\ year|funk\ ticket\ benefits\ once\ a\ year|funk\ ticket\ benefit\.\.|funk\ ticket\ benefits\.\.|free\ funk\-ticket\ benefit|free\ funk\-ticket\ benefits|includes\ funk\-ticket\ benefit|includes\ funk\-ticket\ benefits|with\ funk\-ticket\ benefit|with\ funk\-ticket\ benefits|our\ funk\-ticket\ benefit|our\ funk\-ticket\ benefits|your\ funk\-ticket\ benefit|your\ funk\-ticket\ benefits|a\ funk\-ticket\ benefits|the\ funk\-ticket\ benefit|monthly\ funk\-ticket\ benefit|monthly\ funk\-ticket\ benefits|annual\ funk\-ticket\ benefit|annual\ funk\-ticket\ benefits|generous\ funk\-ticket\ benefit|generous\ funk\-ticket\ benefits|paid\ funk\-ticket\ benefit|paid\ funk\-ticket\ benefits|funk\-ticket\ benefits\ for\ employees|funk\-ticket\ benefits\ for\ all\ staff|funk\-ticket\ benefits\ for\ all\ employees|funk\-ticket\ benefits\ for\ team|funk\-ticket\ benefit\ for\ volunteers|funk\-ticket\ benefits\ for\ volunteers|funk\-ticket\ benefit\ for\ workers|funk\-ticket\ benefits\ for\ workers|funk\-ticket\ benefit\ for\ everyone|funk\-ticket\ benefits\ for\ everyone|funk\-ticket\ benefit\ for\ team\ members|funk\-ticket\ benefits\ for\ team\ members|funk\-ticket\ benefit\ for\ colleagues|funk\-ticket\ benefits\ for\ colleagues|funk\-ticket\ benefit\ for\ contractors|funk\-ticket\ benefits\ for\ contractors|funk\-ticket\ benefit\ for\ interns|funk\-ticket\ benefits\ for\ interns|funk\-ticket\ benefit\ package|funk\-ticket\ benefits\ package|funk\-ticket\ benefit\ scheme|funk\-ticket\ benefits\ scheme|funk\-ticket\ benefit\ policy|funk\-ticket\ benefits\ policy|funk\-ticket\ benefit\ perk|funk\-ticket\ benefits\ perk|funk\-ticket\ benefit\ options|funk\-ticket\ benefits\ options|funk\ ticket\ benefit\ \$3500|funk\ ticket\ benefits\ \$3500|funk\ ticket\ benefit\ worth\ \$3500|funk\ ticket\ benefits\ worth\ \$3500|funk\ ticket\ benefit\ up\ to\ \$3500|funk\ ticket\ benefits\ up\ to\ \$3500|funk\ ticket\ benefit\ \$625|funk\ ticket\ benefits\ \$625|funk\ ticket\ benefit\ \$675|funk\ ticket\ benefits\ \$675|funk\ ticket\ benefit\ for\ stepparents|funk\ ticket\ benefits\ for\ stepparents|funk\ ticket\ benefit\ for\ stepmothers|funk\ ticket\ benefits\ for\ stepmothers|funk\ ticket\ benefit\ for\ stepfathers|funk\ ticket\ benefits\ for\ stepfathers|funk\ ticket\ benefit\ for\ godparents|funk\ ticket\ benefits\ for\ godparents|funk\ ticket\ benefit\ for\ godmothers|funk\ ticket\ benefits\ for\ godmothers|funk\ ticket\ benefit\ for\ godfathers|funk\ ticket\ benefits\ for\ godfathers|funk\ ticket\ benefit\ for\ boyfriends|funk\ ticket\ benefits\ for\ boyfriends|funk\ ticket\ benefit\ for\ girlfriends|funk\ ticket\ benefits\ for\ girlfriends|funk\ ticket\ benefit\ marketplace|funk\ ticket\ benefits\ marketplace|funk\ ticket\ benefit\ store|funk\ ticket\ benefits\ store|funk\ ticket\ benefit\ shop|funk\ ticket\ benefits\ shop|funk\ ticket\ benefit\ catalog|funk\ ticket\ benefits\ catalog|funk\ ticket\ benefit\ catalogue|funk\ ticket\ benefits\ catalogue|funk\ ticket\ benefit\ directory|funk\ ticket\ benefits\ directory|funk\ ticket\ benefit\ guide|funk\ ticket\ benefits\ guide|funk\ ticket\ benefit\ handbook|funk\ ticket\ benefits\ handbook|funk\ ticket\ benefit\ every\ other\ month|funk\ ticket\ benefits\ every\ other\ month|funk\ ticket\ benefit\ every\ other\ year|funk\ ticket\ benefits\ every\ other\ year|funk\ ticket\ benefit\ every\ other\ week|funk\ ticket\ benefits\ every\ other\ week|funk\ ticket\ benefit\ twice\ weekly|funk\ ticket\ benefits\ twice\ weekly|funk\ ticket\ benefit\ twice\ monthly|funk\ ticket\ benefits\ twice\ monthly|funk\ ticket\ benefit\ twice\ yearly|funk\ ticket\ benefits\ twice\ yearly|funk\ ticket\ benefit\ once\ weekly|funk\ ticket\ benefits\ once\ weekly|funk\ ticket\ benefits\.\.\.|"funk\ ticket\ benefit"|"funk\ ticket\ benefits"|'funk\ ticket\ benefit'|'funk\ ticket\ benefits'|“funk\ ticket\ benefit”|“funk\ ticket\ benefits”|‘funk\ ticket\ benefit’|‘funk\ ticket\ benefits’|\[funk\ ticket\ benefit\]|\[funk\ ticket\ benefits\]|\{funk\ ticket\ benefit\}|\{funk\ ticket\ benefits\}|«funk\ ticket\ benefit»|«funk\ ticket\ benefits»|\(funk\ ticket\ benefit|\(funk\ ticket\ benefits|\[funk\ ticket\ benefit|\[funk\ ticket\ benefits|funk​\ ticket\ benefit|funk​\ ticket\ benefits|funk\ ticket\ bene​fit|funk\ ticket\ bene​fits|funk‌\ ticket\ benefit|funk‌\ ticket\ benefits|funk\ ticket\ bene‌fit|funk\ ticket\ bene‌fits|funk‍\ ticket\ benefit|funk‍\ ticket\ benefits|funk\ ticket\ bene‍fit|funk\ ticket\ bene‍fits|funk­\ ticket\ benefit|funk­\ ticket\ benefits|funk\ ticket\ bene­fit|funk\ ticket\ bene­fits|funk⁠\ ticket\ benefit|funk⁠\ ticket\ benefits|funk\ ticket\ bene⁠fit|funk\ ticket\ bene⁠fits|funk﻿\ ticket\ benefit|funk﻿\ ticket\ benefits|funk\ ticket\ bene﻿fit|funk\ ticket\ bene﻿fits|funk\ ticket\ benefit\ \&\ perks|funk\ ticket\ benefits\ \&\ perks|funk\ ticket\ benefit\ \+\ perks|funk\ ticket\ benefits\ \+\ perks|funk\ ticket\ benefit\ \&\ benefits|funk\ ticket\ benefits\ \&\ benefits|funk\ ticket\ benefit\ \+\ benefits|funk\ ticket\ benefits\ \+\ benefits|funk\ ticket\ benefit\ \&\ extras|funk\ ticket\ benefits\ \&\ extras|funk\ ticket\ benefit\ \+\ extras|funk\ ticket\ benefits\ \+\ extras|plus\ funk\ ticket\ benefit|plus\ funk\ ticket\ benefits|plus\ funk\ ticket\ benefit\ program|plus\ funk\ ticket\ benefits\ program|also\ funk\ ticket\ benefit|also\ funk\ ticket\ benefits|also\ funk\ ticket\ benefit\ program|also\ funk\ ticket\ benefits\ program|our\ funk\ ticket\ benefit\ scheme|our\ funk\ ticket\ benefits\ scheme|our\ funk\ ticket\ benefit\ perk|our\ funk\ ticket\ benefits\ perk|your\ funk\ ticket\ benefits\ program|your\ funk\ ticket\ benefits\ plan|your\ funk\ ticket\ benefit\ package|your\ funk\ ticket\ benefits\ package|your\ funk\ ticket\ benefit\ scheme|your\ funk\ ticket\ benefits\ scheme|your\ funk\ ticket\ benefit\ perk|your\ funk\ ticket\ benefits\ perk|the\ funk\ ticket\ benefits\ program|the\ funk\ ticket\ benefits\ scheme|the\ funk\ ticket\ benefits\ perk|a\ funk\ ticket\ benefits\ scheme|a\ funk\ ticket\ benefits\ perk|free\ funk\ ticket\ benefit\ package|free\ funk\ ticket\ benefits\ package|free\ funk\ ticket\ benefit\ scheme|free\ funk\ ticket\ benefits\ scheme|free\ funk\ ticket\ benefit\ perk|free\ funk\ ticket\ benefits\ perk|staff\ funk\ ticket\ benefits\ program|staff\ funk\ ticket\ benefit\ plan|staff\ funk\ ticket\ benefits\ plan|staff\ funk\ ticket\ benefit\ package|staff\ funk\ ticket\ benefits\ package|staff\ funk\ ticket\ benefit\ scheme|staff\ funk\ ticket\ benefits\ scheme|staff\ funk\ ticket\ benefit\ perk|staff\ funk\ ticket\ benefits\ perk|employee\ funk\ ticket\ benefits\ plan|employee\ funk\ ticket\ benefit\ package|employee\ funk\ ticket\ benefits\ package|employee\ funk\ ticket\ benefit\ scheme|employee\ funk\ ticket\ benefits\ scheme|employee\ funk\ ticket\ benefit\ perk|employee\ funk\ ticket\ benefits\ perk|monthly\ funk\ ticket\ benefit\ scheme|monthly\ funk\ ticket\ benefits\ scheme|monthly\ funk\ ticket\ benefit\ perk|monthly\ funk\ ticket\ benefits\ perk|annual\ funk\ ticket\ benefits\ program|annual\ funk\ ticket\ benefits\ plan|annual\ funk\ ticket\ benefits\ package|annual\ funk\ ticket\ benefit\ scheme|annual\ funk\ ticket\ benefits\ scheme|annual\ funk\ ticket\ benefit\ perk|annual\ funk\ ticket\ benefits\ perk|generous\ funk\ ticket\ benefits\ plan|generous\ funk\ ticket\ benefits\ package|generous\ funk\ ticket\ benefit\ scheme|generous\ funk\ ticket\ benefits\ scheme|generous\ funk\ ticket\ benefit\ perk|generous\ funk\ ticket\ benefits\ perk|paid\ funk\ ticket\ benefit\ program|paid\ funk\ ticket\ benefits\ program|paid\ funk\ ticket\ benefit\ plan|paid\ funk\ ticket\ benefits\ plan|paid\ funk\ ticket\ benefit\ package|paid\ funk\ ticket\ benefits\ package|paid\ funk\ ticket\ benefit\ scheme|paid\ funk\ ticket\ benefits\ scheme|paid\ funk\ ticket\ benefit\ perk|paid\ funk\ ticket\ benefits\ perk|includes\ funk\ ticket\ benefits\ program|includes\ funk\ ticket\ benefit\ plan|includes\ funk\ ticket\ benefits\ plan|includes\ funk\ ticket\ benefit\ package|includes\ funk\ ticket\ benefits\ package|includes\ funk\ ticket\ benefit\ scheme|includes\ funk\ ticket\ benefits\ scheme|includes\ funk\ ticket\ benefit\ perk|includes\ funk\ ticket\ benefits\ perk|with\ funk\ ticket\ benefit\ program|with\ funk\ ticket\ benefits\ program|with\ funk\ ticket\ benefit\ plan|with\ funk\ ticket\ benefits\ plan|with\ funk\ ticket\ benefit\ package|with\ funk\ ticket\ benefits\ package|with\ funk\ ticket\ benefit\ scheme|with\ funk\ ticket\ benefits\ scheme|with\ funk\ ticket\ benefit\ perk|with\ funk\ ticket\ benefits\ perk|funk\ ticket\ benefit\ for\ fiances|funk\ ticket\ benefits\ for\ fiances|funk\ ticket\ benefit\ for\ fiancees|funk\ ticket\ benefits\ for\ fiancees|funk\ ticket\ benefit\ for\ roommates|funk\ ticket\ benefits\ for\ roommates|funk\ ticket\ benefit\ for\ housemates|funk\ ticket\ benefits\ for\ housemates|funk\ ticket\ benefit\ for\ neighbors|funk\ ticket\ benefits\ for\ neighbors|funk\ ticket\ benefit\ for\ neighbours|funk\ ticket\ benefits\ for\ neighbours|funk\ ticket\ benefit\ for\ guests|funk\ ticket\ benefits\ for\ guests|funk\ ticket\ benefit\ for\ visitors|funk\ ticket\ benefits\ for\ visitors|funk\ ticket\ benefit\ lounge|funk\ ticket\ benefits\ lounge|funk\ ticket\ benefit\ room|funk\ ticket\ benefits\ room|funk\ ticket\ benefit\ space|funk\ ticket\ benefits\ space|funk\ ticket\ benefit\ area|funk\ ticket\ benefits\ area|funk\ ticket\ benefit\ zone|funk\ ticket\ benefits\ zone|funk\ ticket\ benefit\ corner|funk\ ticket\ benefits\ corner|funk\ ticket\ benefit\ hub|funk\ ticket\ benefits\ hub|funk\ ticket\ benefit\ club|funk\ ticket\ benefits\ club|funk\ ticket\ benefit\ \$4000|funk\ ticket\ benefits\ \$4000|funk\ ticket\ benefit\ worth\ \$4000|funk\ ticket\ benefits\ worth\ \$4000|funk\ ticket\ benefit\ up\ to\ \$4000|funk\ ticket\ benefits\ up\ to\ \$4000|funk\ ticket\ benefit\ \$725|funk\ ticket\ benefits\ \$725|funk\ ticket\ benefit\ \$775|funk\ ticket\ benefits\ \$775|funk\ ticket\ benefit\ every\ fortnight|funk\ ticket\ benefits\ every\ fortnight|funk\ ticket\ benefit\ fortnightly|funk\ ticket\ benefits\ fortnightly|funk\ ticket\ benefit\ biweekly|funk\ ticket\ benefits\ biweekly|funk\ ticket\ benefit\ every\ two\ weeks|funk\ ticket\ benefits\ every\ two\ weeks|funk\ ticket\ benefit\ every\ two\ months|funk\ ticket\ benefits\ every\ two\ months|funk\ ticket\ benefit\~|funk\ ticket\ benefits\~|funk\ ticket\ benefit\*|funk\ ticket\ benefits\*|funk\ ticket\ benefit\ for\ landlords|funk\ ticket\ benefits\ for\ landlords|funk\ ticket\ benefit\ for\ landladies|funk\ ticket\ benefits\ for\ landladies|funk\ ticket\ benefit\ for\ tenants|funk\ ticket\ benefits\ for\ tenants|funk\ ticket\ benefit\ for\ renters|funk\ ticket\ benefits\ for\ renters|funk\ ticket\ benefit\ for\ homeowners|funk\ ticket\ benefits\ for\ homeowners|funk\ ticket\ benefit\ for\ residents|funk\ ticket\ benefits\ for\ residents|funk\ ticket\ benefit\ for\ occupants|funk\ ticket\ benefits\ for\ occupants|funk\ ticket\ benefit\ for\ dwellers|funk\ ticket\ benefits\ for\ dwellers|funk\ ticket\ benefit\ for\ lodgers|funk\ ticket\ benefits\ for\ lodgers|funk\ ticket\ benefit\ for\ boarders|funk\ ticket\ benefits\ for\ boarders|funk\ ticket\ benefit\ arena|funk\ ticket\ benefits\ arena|funk\ ticket\ benefit\ stadium|funk\ ticket\ benefits\ stadium|funk\ ticket\ benefit\ venue|funk\ ticket\ benefits\ venue|funk\ ticket\ benefit\ campus|funk\ ticket\ benefits\ campus|funk\ ticket\ benefit\ facility|funk\ ticket\ benefits\ facility|funk\ ticket\ benefit\ complex|funk\ ticket\ benefits\ complex|funk\ ticket\ benefit\ pavilion|funk\ ticket\ benefits\ pavilion|funk\ ticket\ benefit\ terrace|funk\ ticket\ benefits\ terrace|funk\ ticket\ benefit\ balcony|funk\ ticket\ benefits\ balcony|funk\ ticket\ benefit\ deck|funk\ ticket\ benefits\ deck|funk\ ticket\ benefit\ patio|funk\ ticket\ benefits\ patio|funk\ ticket\ benefit\ \$4500|funk\ ticket\ benefits\ \$4500|funk\ ticket\ benefit\ worth\ \$4500|funk\ ticket\ benefits\ worth\ \$4500|funk\ ticket\ benefit\ up\ to\ \$4500|funk\ ticket\ benefits\ up\ to\ \$4500|funk\ ticket\ benefit\ \$825|funk\ ticket\ benefits\ \$825|funk\ ticket\ benefit\ \$875|funk\ ticket\ benefits\ \$875|funk\ ticket\ benefit\ each\ quarter|funk\ ticket\ benefits\ each\ quarter|funk\ ticket\ benefit\ per\ quarter|funk\ ticket\ benefits\ per\ quarter|funk\ ticket\ benefit\ every\ semester|funk\ ticket\ benefits\ every\ semester|funk\ ticket\ benefit\ each\ semester|funk\ ticket\ benefits\ each\ semester|funk\ ticket\ benefit\ per\ semester|funk\ ticket\ benefits\ per\ semester|funk\ ticket\ benefit\ every\ trimester|funk\ ticket\ benefits\ every\ trimester|funk\ ticket\ benefit\^|funk\ ticket\ benefits\^|funk\ ticket\ benefit\#|funk\ ticket\ benefits\#|funk\ ticket\ benefit@|funk\ ticket\ benefits@|•funk\ ticket\ benefit|•funk\ ticket\ benefits|\*\ funk\ ticket\ benefit|\*\ funk\ ticket\ benefits|>\ funk\ ticket\ benefit|>\ funk\ ticket\ benefits|—\ funk\ ticket\ benefit|—\ funk\ ticket\ benefits|–\ funk\ ticket\ benefit|–\ funk\ ticket\ benefits|enjoy\ funk\ ticket\ benefit|enjoy\ funk\ ticket\ benefits|enjoy\ funk\ ticket\ benefit\ program|enjoy\ funk\ ticket\ benefits\ program|get\ funk\ ticket\ benefit|get\ funk\ ticket\ benefits|get\ funk\ ticket\ benefit\ program|get\ funk\ ticket\ benefits\ program|receive\ funk\ ticket\ benefit|receive\ funk\ ticket\ benefits|receive\ funk\ ticket\ benefit\ program|receive\ funk\ ticket\ benefits\ program|offering\ funk\ ticket\ benefit|offering\ funk\ ticket\ benefits|offering\ funk\ ticket\ benefit\ program|offering\ funk\ ticket\ benefits\ program|providing\ funk\ ticket\ benefit|providing\ funk\ ticket\ benefits|providing\ funk\ ticket\ benefit\ program|providing\ funk\ ticket\ benefits\ program|featuring\ funk\ ticket\ benefit|featuring\ funk\ ticket\ benefits|featuring\ funk\ ticket\ benefit\ program|featuring\ funk\ ticket\ benefits\ program|funk\ ticket\ benefit\ \&\ rewards|funk\ ticket\ benefits\ \&\ rewards|funk\ ticket\ benefit\ \+\ rewards|funk\ ticket\ benefits\ \+\ rewards|funk\ ticket\ benefit\ \&\ savings|funk\ ticket\ benefits\ \&\ savings|funk\ ticket\ benefit\ \+\ savings|funk\ ticket\ benefits\ \+\ savings|funk\ ticket\ benefit\ \&\ discounts|funk\ ticket\ benefits\ \&\ discounts|funk\ ticket\ benefit\ \+\ discounts|funk\ ticket\ benefits\ \+\ discounts|‹funk\ ticket\ benefit›|‹funk\ ticket\ benefits›|„funk\ ticket\ benefit“|„funk\ ticket\ benefits“|〈funk\ ticket\ benefit〉|〈funk\ ticket\ benefits〉|​funk\ ticket\ benefit|​funk\ ticket\ benefits|funk\ ticket\ benefit​|funk\ ticket\ benefits​|⁠funk\ ticket\ benefit|⁠funk\ ticket\ benefits|funk\ ticket\ benefit⁠|funk\ ticket\ benefits⁠|﻿funk\ ticket\ benefit|﻿funk\ ticket\ benefits|funk\ ticket\ benefit﻿|funk\ ticket\ benefits﻿|great\ funk\ ticket\ benefit|great\ funk\ ticket\ benefits|great\ funk\ ticket\ benefit\ program|discounted\ funk\ ticket\ benefit|discounted\ funk\ ticket\ benefits|discounted\ funk\ ticket\ benefit\ program|employer\-paid\ funk\ ticket\ benefit|employer\-paid\ funk\ ticket\ benefits|employer\-paid\ funk\ ticket\ benefit\ program|company\-paid\ funk\ ticket\ benefit|company\-paid\ funk\ ticket\ benefits|company\-paid\ funk\ ticket\ benefit\ program|exclusive\ funk\ ticket\ benefit|exclusive\ funk\ ticket\ benefits|exclusive\ funk\ ticket\ benefit\ program|premium\ funk\ ticket\ benefit|premium\ funk\ ticket\ benefits|premium\ funk\ ticket\ benefit\ program|funk\ ticket\ benefit\ after\ probation|funk\ ticket\ benefits\ after\ probation|funk\ ticket\ benefit\ for\ part\-time\ employees|funk\ ticket\ benefits\ for\ part\-time\ employees|funk\ ticket\ benefit\ for\ full\-time\ employees|funk\ ticket\ benefits\ for\ full\-time\ employees|funk\ ticket\ benefit\?\?|funk\ ticket\ benefits\?\?|funk\ ticket\ benefits!\?|funk\ ticket\ benefit\ for\ customers|funk\ ticket\ benefits\ for\ customers|funk\ ticket\ benefit\ for\ clients|funk\ ticket\ benefits\ for\ clients|funk\ ticket\ benefits\ for\ members|funk\ ticket\ benefit\ for\ subscribers|funk\ ticket\ benefits\ for\ subscribers|funk\ ticket\ benefit\ for\ patrons|funk\ ticket\ benefits\ for\ patrons|funk\ ticket\ benefit\ for\ shoppers|funk\ ticket\ benefits\ for\ shoppers|funk\ ticket\ benefit\ for\ buyers|funk\ ticket\ benefits\ for\ buyers|funk\ ticket\ benefit\ for\ users|funk\ ticket\ benefits\ for\ users|funk\ ticket\ benefit\ studio|funk\ ticket\ benefits\ studio|funk\ ticket\ benefit\ gymnasium|funk\ ticket\ benefits\ gymnasium|funk\ ticket\ benefit\ courtyard|funk\ ticket\ benefits\ courtyard|funk\ ticket\ benefit\ garden|funk\ ticket\ benefits\ garden|funk\ ticket\ benefit\ rooftop|funk\ ticket\ benefits\ rooftop|funk\ ticket\ benefit\ clubhouse|funk\ ticket\ benefits\ clubhouse|funk\ ticket\ benefit\ lodge|funk\ ticket\ benefits\ lodge|funk\ ticket\ benefit\ resort|funk\ ticket\ benefits\ resort|funk\ ticket\ benefit\ \$5000|funk\ ticket\ benefits\ \$5000|funk\ ticket\ benefit\ worth\ \$5000|funk\ ticket\ benefits\ worth\ \$5000|funk\ ticket\ benefit\ up\ to\ \$5000|funk\ ticket\ benefits\ up\ to\ \$5000|funk\ ticket\ benefit\ \$925|funk\ ticket\ benefits\ \$925|funk\ ticket\ benefit\ \$975|funk\ ticket\ benefits\ \$975|funk\ ticket\ benefit\ per\ annum|funk\ ticket\ benefits\ per\ annum|funk\ ticket\ benefit\ each\ trimester|funk\ ticket\ benefits\ each\ trimester|funk\ ticket\ benefit\ per\ trimester|funk\ ticket\ benefits\ per\ trimester|funk\ ticket\ benefit\ every\ academic\ year|funk\ ticket\ benefits\ every\ academic\ year|funk\ ticket\ benefit\ each\ academic\ year|funk\ ticket\ benefits\ each\ academic\ year|claim\ funk\ ticket\ benefit|claim\ funk\ ticket\ benefits|redeem\ funk\ ticket\ benefit|redeem\ funk\ ticket\ benefits|unlock\ funk\ ticket\ benefit|unlock\ funk\ ticket\ benefits|access\ funk\ ticket\ benefit|access\ funk\ ticket\ benefits|explore\ funk\ ticket\ benefit|explore\ funk\ ticket\ benefits|discover\ funk\ ticket\ benefit|discover\ funk\ ticket\ benefits|funk\ ticket\ benefit\ \&\ bonuses|funk\ ticket\ benefits\ \&\ bonuses|funk\ ticket\ benefit\ \+\ bonuses|funk\ ticket\ benefits\ \+\ bonuses|funk\ ticket\ benefit\ \&\ offers|funk\ ticket\ benefits\ \&\ offers|funk\ ticket\ benefit\ \+\ offers|funk\ ticket\ benefits\ \+\ offers|funk\ ticket\ benefit\ \&\ deals|funk\ ticket\ benefits\ \&\ deals|funk\ ticket\ benefit\ \+\ deals|funk\ ticket\ benefits\ \+\ deals|《funk\ ticket\ benefit》|《funk\ ticket\ benefits》|「funk\ ticket\ benefit」|「funk\ ticket\ benefits」|【funk\ ticket\ benefit】|【funk\ ticket\ benefits】|funk\ ticket\ benefit%|funk\ ticket\ benefits%|amazing\ funk\ ticket\ benefit|amazing\ funk\ ticket\ benefits|amazing\ funk\ ticket\ benefit\ program|wonderful\ funk\ ticket\ benefit|wonderful\ funk\ ticket\ benefits|wonderful\ funk\ ticket\ benefit\ program|outstanding\ funk\ ticket\ benefit|outstanding\ funk\ ticket\ benefits|outstanding\ funk\ ticket\ benefit\ program|exceptional\ funk\ ticket\ benefit|exceptional\ funk\ ticket\ benefits|exceptional\ funk\ ticket\ benefit\ program|special\ funk\ ticket\ benefit|special\ funk\ ticket\ benefits|special\ funk\ ticket\ benefit\ program|unique\ funk\ ticket\ benefit|unique\ funk\ ticket\ benefits|unique\ funk\ ticket\ benefit\ program|\$200\ funk\ ticket\ benefit|\$200\ funk\ ticket\ benefits|\$500\ funk\ ticket\ benefit|\$500\ funk\ ticket\ benefits|funk\ ticket\ benefit\ up\ to\ \$500|funk\ ticket\ benefits\ up\ to\ \$500|funk\ ticket\ benefit\ on\ fridays|funk\ ticket\ benefits\ on\ fridays|funk\ ticket\ benefit\ on\ weekends|funk\ ticket\ benefits\ on\ weekends|funk\ ticket\ benefit\ every\ friday|funk\ ticket\ benefit\ each\ friday|funk\ ticket\ benefit\ for\ athletes|funk\ ticket\ benefits\ for\ athletes|funk\ ticket\ benefit\ for\ players|funk\ ticket\ benefits\ for\ players|funk\ ticket\ benefit\ for\ coaches|funk\ ticket\ benefits\ for\ coaches|funk\ ticket\ benefit\ for\ referees|funk\ ticket\ benefits\ for\ referees|funk\ ticket\ benefit\ for\ spectators|funk\ ticket\ benefits\ for\ spectators|funk\ ticket\ benefit\ for\ fans|funk\ ticket\ benefits\ for\ fans|funk\ ticket\ benefit\ for\ supporters|funk\ ticket\ benefits\ for\ supporters|funk\ ticket\ benefit\ field|funk\ ticket\ benefits\ field|funk\ ticket\ benefit\ court|funk\ ticket\ benefits\ court|funk\ ticket\ benefit\ pitch|funk\ ticket\ benefits\ pitch|funk\ ticket\ benefit\ rink|funk\ ticket\ benefits\ rink|funk\ ticket\ benefit\ pool|funk\ ticket\ benefits\ pool|funk\ ticket\ benefit\ track|funk\ ticket\ benefits\ track|funk\ ticket\ benefit\ trail|funk\ ticket\ benefits\ trail|funk\ ticket\ benefit\ beach|funk\ ticket\ benefits\ beach|funk\ ticket\ benefit\ \$5500|funk\ ticket\ benefits\ \$5500|funk\ ticket\ benefit\ worth\ \$5500|funk\ ticket\ benefits\ worth\ \$5500|funk\ ticket\ benefit\ up\ to\ \$5500|funk\ ticket\ benefits\ up\ to\ \$5500|funk\ ticket\ benefit\ \$1025|funk\ ticket\ benefits\ \$1025|funk\ ticket\ benefit\ \$1075|funk\ ticket\ benefits\ \$1075|funk\ ticket\ benefit\ each\ season|funk\ ticket\ benefits\ each\ season|funk\ ticket\ benefit\ per\ season|funk\ ticket\ benefits\ per\ season|funk\ ticket\ benefit\ every\ term|funk\ ticket\ benefits\ every\ term|funk\ ticket\ benefit\ each\ term|funk\ ticket\ benefits\ each\ term|funk\ ticket\ benefit\ per\ term|funk\ ticket\ benefits\ per\ term|join\ funk\ ticket\ benefit|join\ funk\ ticket\ benefits|try\ funk\ ticket\ benefit|try\ funk\ ticket\ benefits|book\ funk\ ticket\ benefit|book\ funk\ ticket\ benefits|reserve\ funk\ ticket\ benefit|reserve\ funk\ ticket\ benefits|schedule\ funk\ ticket\ benefit|schedule\ funk\ ticket\ benefits|attend\ funk\ ticket\ benefit|attend\ funk\ ticket\ benefits|funk\ ticket\ benefit\ \&\ prizes|funk\ ticket\ benefits\ \&\ prizes|funk\ ticket\ benefit\ \+\ prizes|funk\ ticket\ benefits\ \+\ prizes|funk\ ticket\ benefit\ \&\ gifts|funk\ ticket\ benefits\ \&\ gifts|funk\ ticket\ benefit\ \+\ gifts|funk\ ticket\ benefits\ \+\ gifts|funk\ ticket\ benefit\ \&\ treats|funk\ ticket\ benefits\ \&\ treats|funk\ ticket\ benefit\ \+\ treats|funk\ ticket\ benefits\ \+\ treats|〔funk\ ticket\ benefit〕|〔funk\ ticket\ benefits〕|『funk\ ticket\ benefit』|『funk\ ticket\ benefits』|funk\ ticket\ benefit_|funk\ ticket\ benefits_|funk\ ticket\ benefit>|funk\ ticket\ benefits>|our\ weekly\ funk\ ticket\ benefit|our\ weekly\ funk\ ticket\ benefits|our\ monthly\ funk\ ticket\ benefit|our\ monthly\ funk\ ticket\ benefits|funk\ ticket\ benefits\ of\ \$75|weekly\ funk\ ticket\ benefits\ package|funk\ ticket\ benefit\ for\ casual\ staff|funk\ ticket\ benefits\ for\ casual\ staff|funk\ ticket\ benefit\ for\ agency\ staff|funk\ ticket\ benefits\ for\ agency\ staff|funk\ ticket\ benefit\ for\ associates|funk\ ticket\ benefits\ for\ associates|funk\ ticket\ benefit\ for\ consultants|funk\ ticket\ benefits\ for\ consultants|funk\ ticket\ benefit\ for\ bar\ staff|funk\ ticket\ benefits\ for\ bar\ staff|funk\ ticket\ benefit\ for\ leadership|funk\ ticket\ benefits\ for\ leadership|funk\ ticket\ benefit\ for\ supervisors|funk\ ticket\ benefits\ for\ supervisors|funk\ ticket\ benefit\ of\ 200\ dollars|funk\ ticket\ benefits\ of\ 200\ dollars|funk\ ticket\ benefit\ for\ employees\ only|funk\ ticket\ benefits\ for\ employees\ only|funk\ ticket\ benefit\ up\ to\ \$50|funk\ ticket\ benefits\ up\ to\ \$50|funk\ ticket\ benefit\ \$50|funk\ ticket\ benefits\ \$50|funk\ ticket\ benefit\ \-\ free|funk\ ticket\ benefits\ \-\ free|funk\ ticket\ benefit\ starting\ now|funk\ ticket\ benefits\ starting\ now|unlimited\ funk\ ticket\ benefit|unlimited\ funk\ ticket\ benefits|unlimited\ funk\ ticket\ benefit\ program|full\ funk\ ticket\ benefit|full\ funk\ ticket\ benefits|full\ funk\ ticket\ benefit\ program|comprehensive\ funk\ ticket\ benefit|comprehensive\ funk\ ticket\ benefits|comprehensive\ funk\ ticket\ benefit\ program|onsite\ funk\ ticket\ benefit|onsite\ funk\ ticket\ benefits|onsite\ funk\ ticket\ benefit\ program|on\-site\ funk\ ticket\ benefit|on\-site\ funk\ ticket\ benefits|on\-site\ funk\ ticket\ benefit\ program|funk\ ticket\ benefit\ programme|funk\ ticket\ benefits\ programme|funk\ ticket\ benefit\ programmes|funk\ ticket\ benefit\ \(annual\)|funk\ ticket\ benefits\ \(annual\)|funk\ ticket\ benefit\ covered|funk\ ticket\ benefits\ covered|funk\ ticket\ benefit\ upon\ joining|funk\ ticket\ benefits\ upon\ joining|funk\ ticket\ benefit\ on\ joining|funk\ ticket\ benefit\ when\ you\ join|funk\ ticket\ benefit\ program:|funk\ ticket\ benefit\ program\?|funk\ ticket\ benefits\ program:|\*\*funk\ ticket\ benefit\ program\*\*|\*funk\ ticket\ benefit\ program\*|funk\ ticket\ benefit\ deals|funk\ ticket\ benefit\ offers|funk\ ticket\ benefits\ deals|funk\ ticket\ benefits\ offers|funk\ ticket\ benefit\ included\?|funk\ ticket\ benefits\ included\?|funk\ ticket\ benefit\ guaranteed|funk\ ticket\ benefits\ guaranteed|funk\ ticket\ benefit\ on\ us|funk\ ticket\ benefits\ on\ us|funk\ ticket\ benefit\ too|funk\ ticket\ benefits\ too|funk\ ticket\ benefit\ in\ pay|funk\ ticket\ benefits\ in\ pay|funk\ ticket\ benefit\ \(level\ 2\)|funk\ ticket\ benefits\ \(level\ 2\)|funk\ ticket\ benefit\ level\ 2|funk\ ticket\ benefits\ level\ 2|funk\ ticket\ benefit\ \(level\ 3\)|funk\ ticket\ benefit\ level\ 3|funk\ ticket\ benefit\ \(optional\)|funk\ ticket\ benefits\ \(optional\)|funk\ ticket\ benefit\ \(voluntary\)|funk\ ticket\ benefits\ \(voluntary\)|funk\ ticket\ benefit\ \(elective\)|funk\ ticket\ benefits\ \(elective\)|funk\ ticket\ benefit\ \(extra\)|funk\ ticket\ benefits\ \(extra\)|funk\ ticket\ benefit\ \(bonus\)|funk\ ticket\ benefits\ \(bonus\)|funk\ ticket\ benefit\ \(additional\)|funk\ ticket\ benefits\ \(additional\)|funk\ ticket\ benefit\ \(available\)|funk\ ticket\ benefits\ \(available\)|funk\ ticket\ benefit\ \(offered\)|funk\ ticket\ benefits\ \(offered\)|funk\ ticket\ benefit\ \(provided\)|funk\ ticket\ benefits\ \(provided\)|funk\ ticket\ benefit\ \(complimentary\)|funk\ ticket\ benefits\ \(complimentary\)|funk\ ticket\ benefit\ \(free\ of\ charge\)|funk\ ticket\ benefits\ \(free\ of\ charge\)|funk\ ticket\ benefit\ \(at\ no\ cost\)|funk\ ticket\ benefits\ \(at\ no\ cost\)|funk\ ticket\ benefit\ \(where\ applicable\)|funk\ ticket\ benefits\ \(where\ applicable\)|funk\ ticket\ benefit\ \(subject\ to\ availability\)|funk\ ticket\ benefits\ \(subject\ to\ availability\)|funk\ ticket\ benefit\ \(terms\ apply\)|funk\ ticket\ benefits\ \(terms\ apply\)|funk\ ticket\ benefit\ optional|funk\ ticket\ benefits\ optional|optional\ funk\ ticket\ benefit|optional\ funk\ ticket\ benefits|funk\ ticket\ optional\ benefit|funk\ ticket\ optional\ benefits|funk\ ticket\ benefit\ as\ an\ extra|funk\ ticket\ benefits\ as\ an\ extra|funk\ ticket\ benefit\ as\ a\ bonus|funk\ ticket\ benefits\ as\ a\ bonus|funk\ ticket\ benefit\ where\ applicable|funk\ ticket\ benefits\ where\ applicable|funk\ ticket\ benefit\ subject\ to\ availability|funk\ ticket\ benefits\ subject\ to\ availability|funk\ ticket\ benefit\ terms\ apply|funk\ ticket\ benefits\ terms\ apply|funk\ ticket\ benefit\ at\ no\ extra\ cost|funk\ ticket\ benefits\ at\ no\ extra\ cost|funk\ ticket\ benefit\ free\ of\ charge|funk\ ticket\ benefits\ free\ of\ charge|funk\ ticket\ benefit\ at\ no\ charge|funk\ ticket\ benefits\ at\ no\ charge|funk\ ticket\ benefit\ as\ part\ of\ compensation|funk\ ticket\ benefits\ as\ part\ of\ compensation|funk\ ticket\ benefit\ available\ now|funk\ ticket\ benefits\ available\ now|funk\ ticket\ benefit\ to\ employees|funk\ ticket\ benefits\ to\ employees|funk\ ticket\ benefit\ offering|funk\ ticket\ benefits\ offering|funk\ ticket\ benefit\ as\ well|funk\ ticket\ benefits\ as\ well|funk\ ticket\ benefit\ daily|funk\ ticket\ benefits\ daily|funk\ ticket\ benefit\ at\ work|funk\ ticket\ benefits\ at\ work|funk\ ticket\ benefit\ on\ site|funk\ ticket\ benefits\ on\ site|funk\ ticket\ benefit\ program\ at\ work|funk\ ticket\ benefit\ program\ on\ site|funk\ ticket\ benefit—included|funk\ ticket\ benefits—included|funk\ ticket\ benefit\ \&\ program|funk\ ticket\ benefits\ \&\ program|funk\ ticket\ benefit\ \(no\ cost\)|funk\ ticket\ benefits\ \(no\ cost\)|funk\ ticket\ benefit\ for\ the\ season|funk\ ticket\ benefits\ for\ the\ season|funk\ ticket\ benefit\ annual|funk\ ticket\ benefits\ annual|eligible\ for\ funk\ ticket\ benefit|eligible\ for\ funk\ ticket\ benefits|funk\ ticket\ benefit\ eligible|funk\ ticket\ benefits\ eligible|free\ funk\ ticket\ benefit\ \(optional\)|free\ funk\ ticket\ benefits\ \(optional\)|funk\ ticket\ benefit\ \(perk\)|funk\ ticket\ benefits\ \(perk\)|funk\ ticket\ benefit\ \(yearly\)|funk\ ticket\ benefits\ \(yearly\)|funk\ ticket\ benefit\ \(seasonal\)|funk\ ticket\ benefits\ \(seasonal\)|funk\ ticket\ benefit\ \(unlimited\)|funk\ ticket\ benefits\ \(unlimited\)|funk\ ticket\ benefit\ \(for\ all\)|funk\ ticket\ benefits\ \(for\ all\)|funk\ ticket\ benefit\ \(season\)|funk\ ticket\ benefits\ \(season\)|funk\ ticket\ benefit\ for\ cousin|funk\ ticket\ benefits\ for\ cousin|funk\ ticket\ benefit\ for\ son|funk\ ticket\ benefits\ for\ son|funk\ ticket\ benefit\ for\ daughter|funk\ ticket\ benefits\ for\ daughter|funk\ ticket\ benefit\ for\ brother|funk\ ticket\ benefits\ for\ brother|funk\ ticket\ benefit\ for\ sister|funk\ ticket\ benefits\ for\ sister|funk\ ticket\ benefit\ for\ husband|funk\ ticket\ benefits\ for\ husband|funk\ ticket\ benefit\ for\ wife|funk\ ticket\ benefits\ for\ wife|funk\ ticket\ benefit\ for\ niece|funk\ ticket\ benefits\ for\ niece|funk\ ticket\ benefit\ for\ nephew|funk\ ticket\ benefits\ for\ nephew|funk\ ticket\ benefit\ for\ uncle|funk\ ticket\ benefits\ for\ uncle|funk\ ticket\ benefit\ for\ aunt|funk\ ticket\ benefits\ for\ aunt|funk\ ticket\ benefit\ for\ grandchild|funk\ ticket\ benefits\ for\ grandchild|funk\ ticket\ benefit\ for\ sibling|funk\ ticket\ benefits\ for\ sibling|funk\ ticket\ benefit\ for\ parent|funk\ ticket\ benefits\ for\ parent|funk\ ticket\ benefit\ for\ mother|funk\ ticket\ benefits\ for\ mother|funk\ ticket\ benefit\ for\ father|funk\ ticket\ benefits\ for\ father|funk\ ticket\ benefit\ for\ child|funk\ ticket\ benefits\ for\ child|funk\ ticket\ benefit\ for\ spouse|funk\ ticket\ benefits\ for\ spouse|funk\ ticket\ benefit\ for\ partner|funk\ ticket\ benefits\ for\ partner|funk\ ticket\ benefit\ for\ dependent|funk\ ticket\ benefits\ for\ dependent|funk\ ticket\ benefit\ for\ retiree|funk\ ticket\ benefits\ for\ retiree|funk\ ticket\ benefit\ for\ veteran|funk\ ticket\ benefits\ for\ veteran|funk\ ticket\ benefit\ for\ senior|funk\ ticket\ benefits\ for\ senior|funk\ ticket\ benefit\ for\ grandparent|funk\ ticket\ benefits\ for\ grandparent|funk\ ticket\ benefit\ for\ toddler|funk\ ticket\ benefits\ for\ toddler|funk\ ticket\ benefit\ for\ infant|funk\ ticket\ benefits\ for\ infant|funk\ ticket\ benefit\ for\ baby|funk\ ticket\ benefits\ for\ baby|funk\ ticket\ benefit\ for\ teen|funk\ ticket\ benefits\ for\ teen|funk\ ticket\ benefit\ for\ teenager|funk\ ticket\ benefits\ for\ teenager|funk\ ticket\ benefit\ for\ adult|funk\ ticket\ benefits\ for\ adult|funk\ ticket\ benefit\ for\ woman|funk\ ticket\ benefits\ for\ woman|funk\ ticket\ benefit\ for\ man|funk\ ticket\ benefits\ for\ man|funk\ ticket\ benefit\ for\ girl|funk\ ticket\ benefits\ for\ girl|funk\ ticket\ benefit\ for\ boy|funk\ ticket\ benefits\ for\ boy|funk\ ticket\ benefit\ for\ your\ family|funk\ ticket\ benefits\ for\ your\ family|funk\ ticket\ benefit\ for\ family|funk\ ticket\ benefits\ for\ family|funk\ ticket\ benefit\ for\ your\ friends|funk\ ticket\ benefits\ for\ your\ friends|funk\ ticket\ benefit\ program\ included|funk\ ticket\ benefits\ program\ included|funk\ ticket\ benefit\ package\ included|funk\ ticket\ benefits\ package\ included|funk\ ticket\ benefit\ plan\ included|funk\ ticket\ benefits\ plan\ included|funk\ ticket\ benefit\ for\ coworkers|funk\ ticket\ benefits\ for\ coworkers|funk\ ticket\ benefit\ for\ co\-workers|funk\ ticket\ benefits\ for\ co\-workers|funk\ ticket\ benefit\ for\ coworker|funk\ ticket\ benefits\ for\ coworker|funk\ ticket\ benefit\ tomorrow|funk\ ticket\ benefits\ tomorrow|funk\ ticket\ benefit\ forever|funk\ ticket\ benefits\ forever|funk\ ticket\ benefit\ plus|funk\ ticket\ benefits\ plus|funk\ ticket\ benefit\ tonight|funk\ ticket\ benefits\ tonight|funk\ ticket\ benefit\ always|funk\ ticket\ benefits\ always|funk\ ticket\ benefit\ gym|funk\ ticket\ benefits\ gym|funk\ ticket\ benefit\ \(gym\)|funk\ ticket\ benefits\ \(gym\)|funk\ ticket\ benefit\ for\ friend|funk\ ticket\ benefits\ for\ friend|funk\ ticket\ benefit\ for\ friends|funk\ ticket\ benefits\ for\ friends|funk\ ticket\ benefit\ for\ grandma|funk\ ticket\ benefits\ for\ grandma|funk\ ticket\ benefit\ for\ grandpa|funk\ ticket\ benefits\ for\ grandpa|funk\ ticket\ benefit\ for\ roommate|funk\ ticket\ benefits\ for\ roommate|funk\ ticket\ benefit\ for\ boyfriend|funk\ ticket\ benefits\ for\ boyfriend|funk\ ticket\ benefit\ for\ girlfriend|funk\ ticket\ benefits\ for\ girlfriend|funk\ ticket\ benefit\ of\ \$650|funk\ ticket\ benefits\ of\ \$650|funk\ ticket\ benefit\ worth\ \$650|funk\ ticket\ benefits\ worth\ \$650|funk\ ticket\ benefit\ up\ to\ \$650|funk\ ticket\ benefits\ up\ to\ \$650|funk\ ticket\ benefit\ \$650|funk\ ticket\ benefits\ \$650|funk\ ticket\ benefit\ of\ \$750|funk\ ticket\ benefits\ of\ \$750|funk\ ticket\ benefit\ worth\ \$750|funk\ ticket\ benefits\ worth\ \$750|funk\ ticket\ benefit\ up\ to\ \$750|funk\ ticket\ benefits\ up\ to\ \$750|funk\ ticket\ benefit\ \$750|funk\ ticket\ benefits\ \$750|funk\ ticket\ benefit\ of\ \$850|funk\ ticket\ benefits\ of\ \$850|funk\ ticket\ benefit\ worth\ \$850|funk\ ticket\ benefits\ worth\ \$850|funk\ ticket\ benefit\ up\ to\ \$850|funk\ ticket\ benefits\ up\ to\ \$850|funk\ ticket\ benefit\ \$850|funk\ ticket\ benefits\ \$850|funk\ ticket\ benefit\ \(pool\)|funk\ ticket\ benefits\ \(pool\)|funk\ ticket\ benefit\ \(court\)|funk\ ticket\ benefits\ \(court\)|funk\ ticket\ benefit\ \(field\)|funk\ ticket\ benefits\ \(field\)|funk\ ticket\ benefit\ \(track\)|funk\ ticket\ benefits\ \(track\)|funk\ ticket\ benefit\ \(rink\)|funk\ ticket\ benefits\ \(rink\)|funk\ ticket\ benefit\ \(studio\)|funk\ ticket\ benefits\ \(studio\)|funk\ ticket\ benefit"|funk\ ticket\ benefits"|funk\ ticket\ benefit'|funk\ ticket\ benefits'|funk\ ticket\ benefit\]|funk\ ticket\ benefits\]|funk\ ticket\ benefit\}|funk\ ticket\ benefits\}|funk\ ticket\ benefit”|funk\ ticket\ benefits”|funk\ ticket\ benefit’|funk\ ticket\ benefits’|funk\ ticket\ benefit»|funk\ ticket\ benefits»|employer\ funk\ ticket\ benefit|employer\ funk\ ticket\ benefits|funk\ ticket\ benefit\ paid|funk\ ticket\ benefits\ paid|funk\ ticket\ benefit\ quarterly|funk\ ticket\ benefits\ quarterly|funk\ ticket\ benefit\ 2x\ a\ month|funk\ ticket\ benefits\ 2x\ a\ month|funk\ ticket\ benefit\ 2x\ per\ month|funk\ ticket\ benefits\ 2x\ per\ month|funk\ ticket\ benefit\ 2x\ monthly|funk\ ticket\ benefits\ 2x\ monthly|\-\ funk\ ticket\ benefit|\-\ funk\ ticket\ benefits|•\ funk\ ticket\ benefit|•\ funk\ ticket\ benefits|·\ funk\ ticket\ benefit|·\ funk\ ticket\ benefits|funk\ ticket\ benefit\ —|funk\ ticket\ benefits\ —|funk\ ticket\ benefit\ •|funk\ ticket\ benefits\ •|funk\ ticket\ benefit\ \(sauna\)|funk\ ticket\ benefits\ \(sauna\)|funk\ ticket\ benefit\ \(spa\)|funk\ ticket\ benefits\ \(spa\)|funk\ ticket\ benefit\ sauna|funk\ ticket\ benefits\ sauna|funk\ ticket\ benefit\ spa|funk\ ticket\ benefits\ spa|funk\ ticket\ benefit\ for\ pets|funk\ ticket\ benefits\ for\ pets|funk\ ticket\ benefit\ for\ pet|funk\ ticket\ benefits\ for\ pet|funk\ ticket\ benefit\ plus\ perks|funk\ ticket\ benefits\ plus\ perks|funk\ ticket\ benefit\ plus\ benefits|funk\ ticket\ benefits\ plus\ benefits|funk\ ticket\ benefit\ plus\ extras|funk\ ticket\ benefits\ plus\ extras|funk\ ticket\ benefit\ plus\ rewards|funk\ ticket\ benefits\ plus\ rewards|funk\ ticket\ benefit\ plus\ bonuses|funk\ ticket\ benefits\ plus\ bonuses|funk\ ticket\ benefit\ of\ \$450|funk\ ticket\ benefits\ of\ \$450|funk\ ticket\ benefit\ worth\ \$450|funk\ ticket\ benefits\ worth\ \$450|funk\ ticket\ benefit\ up\ to\ \$450|funk\ ticket\ benefits\ up\ to\ \$450|funk\ ticket\ benefit\ \$450|funk\ ticket\ benefits\ \$450|funk\ ticket\ benefit\ of\ \$550|funk\ ticket\ benefits\ of\ \$550|funk\ ticket\ benefit\ worth\ \$550|funk\ ticket\ benefits\ worth\ \$550|funk\ ticket\ benefit\ up\ to\ \$550|funk\ ticket\ benefits\ up\ to\ \$550|funk\ ticket\ benefit\ \$550|funk\ ticket\ benefits\ \$550|funk\ ticket\ benefit\ of\ \$350|funk\ ticket\ benefits\ of\ \$350|funk\ ticket\ benefit\ worth\ \$350|funk\ ticket\ benefits\ worth\ \$350|funk\ ticket\ benefit\ up\ to\ \$350|funk\ ticket\ benefits\ up\ to\ \$350|funk\ ticket\ benefit\ \$350|funk\ ticket\ benefits\ \$350|\$350\ funk\ ticket\ benefit|\$350\ funk\ ticket\ benefits|up\ to\ \$350\ funk\ ticket\ benefit|up\ to\ \$350\ funk\ ticket\ benefits|funk\ ticket\ benefit\ of\ \$1050|funk\ ticket\ benefits\ of\ \$1050|funk\ ticket\ benefit\ worth\ \$1050|funk\ ticket\ benefits\ worth\ \$1050|funk\ ticket\ benefit\ up\ to\ \$1050|funk\ ticket\ benefits\ up\ to\ \$1050|funk\ ticket\ benefit\ \$1050|funk\ ticket\ benefits\ \$1050|\$1050\ funk\ ticket\ benefit|\$1050\ funk\ ticket\ benefits|up\ to\ \$1050\ funk\ ticket\ benefit|up\ to\ \$1050\ funk\ ticket\ benefits|funk\ ticket\ benefit\ for\ dogs|funk\ ticket\ benefits\ for\ dogs|funk\ ticket\ benefit\ for\ cats|funk\ ticket\ benefits\ for\ cats|funk\ ticket\ benefit\ for\ pet\ owners|funk\ ticket\ benefits\ for\ pet\ owners|funk\ ticket\ benefit\ \(dogs\)|funk\ ticket\ benefits\ \(dogs\)|funk\ ticket\ benefit\ \(cats\)|funk\ ticket\ benefits\ \(cats\)|funk\ ticket\ benefit\ 3x\ a\ month|funk\ ticket\ benefits\ 3x\ a\ month|funk\ ticket\ benefit\ 3x\ per\ month|funk\ ticket\ benefits\ 3x\ per\ month|funk\ ticket\ benefit\ 3x\ monthly|funk\ ticket\ benefits\ 3x\ monthly|funk\ ticket\ benefit\ twice\ per\ month|funk\ ticket\ benefits\ twice\ per\ month|funk\ ticket\ benefit\ once\ per\ month|funk\ ticket\ benefits\ once\ per\ month|funk\ ticket\ benefit\ for\ teams|funk\ ticket\ benefits\ for\ teams|funk\ ticket\ benefit\ for\ the\ teams|funk\ ticket\ benefits\ for\ the\ teams|funk\ ticket\ benefit\ payment|funk\ ticket\ benefits\ payment|funk\ ticket\ benefit\ payments|funk\ ticket\ benefits\ payments|funk\ ticket\ benefit\ contribution|funk\ ticket\ benefits\ contribution|funk\ ticket\ benefit\ contributions|funk\ ticket\ benefits\ contributions|funk\ ticket\ benefit\ program\ \$400|funk\ ticket\ benefits\ program\ \$400|funk\ ticket\ benefit\ package\ \$400|funk\ ticket\ benefits\ package\ \$400|funk\ ticket\ benefit\ plan\ \$400|funk\ ticket\ benefits\ plan\ \$400|funk\ ticket\ benefit\ program\ worth\ \$400|funk\ ticket\ benefits\ program\ worth\ \$400|funk\ ticket\ benefit\ package\ worth\ \$400|funk\ ticket\ benefits\ package\ worth\ \$400|free\ funk\ ticket\ benefit\ \$400|free\ funk\ ticket\ benefits\ \$400|funk\ ticket\ benefit\ for\ staff\?|funk\ ticket\ benefits\ for\ staff\?|funk\ ticket\ benefit\ for\ employees\?|funk\ ticket\ benefits\ for\ employees\?|funk\ ticket\ benefit\ for\ staff:|funk\ ticket\ benefits\ for\ staff:|funk\ ticket\ benefit\ for\ employees:|funk\ ticket\ benefits\ for\ employees:|funk\ ticket\ benefit\ for\ team\?|funk\ ticket\ benefits\ for\ team\?|funk\ ticket\ benefit\ for\ teams\?|funk\ ticket\ benefits\ for\ teams\?|funk\ ticket\ benefits\ for\ directors|funk\ ticket\ benefits\ on\ joining|the\ funk\ ticket\ benefits\ for\ employees|funk\ ticket\ benefits\ package\ provided|funk\ ticket\ benefits\ for\ gig\ workers|funk\ ticket\ benefits\ worth\ \$200|funk\ ticket\ benefits\ program\ on\ site|funk\ ticket\ benefit\ \$250|funk\ ticket\ benefit\ for\ ferrets|funk\ ticket\ benefits\ for\ ferrets|funk\ ticket\ benefit\ administration|funk\ ticket\ benefits\ administration|funk\ ticket\ benefit\ provided\ monthly|funk\ ticket\ benefits\ provided\ monthly|funk\ ticket\ benefits\ for\ nurses|funk\ ticket\ benefits\ for\ drivers|funk\ ticket\ benefit\ for\ all\ nurses|funk\ ticket\ benefits\ for\ all\ nurses|funk\ ticket\ benefit\ of\ \$12345|funk\ ticket\ benefits\ of\ \$12345|funk\ ticket\ benefit\ worth\ \$12345|funk\ ticket\ benefits\ worth\ \$12345|funk\ ticket\ benefit\ up\ to\ \$12345|funk\ ticket\ benefits\ up\ to\ \$12345|funk\ ticket\ benefit\ \$12345|funk\ ticket\ benefits\ \$12345|\$12345\ funk\ ticket\ benefit|\$12345\ funk\ ticket\ benefits|up\ to\ \$12345\ funk\ ticket\ benefit|up\ to\ \$12345\ funk\ ticket\ benefits|a\ funk\-ticket\-benefits|a\ funk\-ticket\-benefit\ program|a\ funk\-ticket\-benefits\ program|a\ funk\-ticket\-benefit\ plan|a\ funk\-ticket\-benefits\ plan|a\ funk\-ticket\-benefit\ package|a\ funk\-ticket\-benefits\ package|the\ funk\-ticket\-benefit\ program|the\ funk\-ticket\-benefits\ program|the\ funk\-ticket\-benefit\ plan|the\ funk\-ticket\-benefits\ plan|the\ funk\-ticket\-benefit\ package|the\ funk\-ticket\-benefits\ package|complimentary\ funk\ ticket\ benefit\ for\ volunteers|complimentary\ funk\ ticket\ benefits\ for\ volunteers|complimentary\ funk\ ticket\ benefit\ for\ dependents|complimentary\ funk\ ticket\ benefits\ for\ dependents|complimentary\ funk\ ticket\ benefit\ for\ staff|complimentary\ funk\ ticket\ benefits\ for\ staff|complimentary\ funk\ ticket\ benefit\ for\ employees|complimentary\ funk\ ticket\ benefits\ for\ employees|complimentary\ funk\-ticket\-benefit|complimentary\ funk\-ticket\-benefits|yearly\ funk\ ticket\ benefit\ for\ volunteers|yearly\ funk\ ticket\ benefits\ for\ volunteers|yearly\ funk\ ticket\ benefit\ for\ dependents|yearly\ funk\ ticket\ benefits\ for\ dependents|yearly\ funk\ ticket\ benefit\ for\ staff|yearly\ funk\ ticket\ benefits\ for\ staff|yearly\ funk\ ticket\ benefit\ for\ employees|yearly\ funk\ ticket\ benefits\ for\ employees|yearly\ funk\-ticket\-benefit|yearly\ funk\-ticket\-benefits|funk\ ticket\ benefit\ for\ all\ volunteers|funk\ ticket\ benefits\ for\ all\ volunteers|funk\ ticket\ benefit\ for\ all\ dependents|funk\ ticket\ benefits\ for\ all\ dependents|funk\ ticket\ benefit\ program\ for\ volunteers|funk\ ticket\ benefits\ program\ for\ volunteers|funk\ ticket\ benefit\ program\ for\ dependents|funk\ ticket\ benefits\ program\ for\ dependents|funk\ ticket\ benefit\ plan\ for\ volunteers|funk\ ticket\ benefits\ plan\ for\ volunteers|funk\ ticket\ benefit\ plan\ for\ dependents|funk\ ticket\ benefits\ plan\ for\ dependents|the\ funk\ ticket\-benefit|free\ funk\-ticket\-benefit|free\ funk\-ticket\-benefits|monthly\ funk\-ticket\-benefit|monthly\ funk\-ticket\-benefits|our\ funk\-ticket\-benefit|our\ funk\-ticket\-benefits|your\ funk\-ticket\-benefit|your\ funk\-ticket\-benefits|with\ funk\-ticket\-benefit|with\ funk\-ticket\-benefits|includes\ funk\-ticket\-benefit|includes\ funk\-ticket\-benefits|includes\ a\ funk\-ticket\-benefit|includes\ a\ funk\-ticket\-benefits|includes\ the\ funk\-ticket\-benefit|includes\ the\ funk\-ticket\-benefits|with\ a\ funk\-ticket\-benefit|with\ a\ funk\-ticket\-benefits|with\ the\ funk\-ticket\-benefit|with\ the\ funk\-ticket\-benefits|free\ funk\ ticket\-benefit|free\ funk\ ticket\-benefits|monthly\ funk\ ticket\-benefit|monthly\ funk\ ticket\-benefits|our\ funk\ ticket\-benefit|our\ funk\ ticket\-benefits|funk\-ticket\-benefit\ program|funk\-ticket\-benefits\ program|free\ funk\-ticket\-benefit\ program|monthly\ funk\-ticket\-benefit\ program|funk\-ticket\-benefit\ plan|funk\-ticket\-benefits\ plan|free\ funk\-ticket\-benefit\ plan|monthly\ funk\-ticket\-benefit\ plan|funk\-ticket\-benefit\ package|funk\-ticket\-benefits\ package|free\ funk\-ticket\-benefit\ package|monthly\ funk\-ticket\-benefit\ package|\(funk\-ticket\-benefit\)|\(funk\-ticket\-benefits\)|\(funk\ ticket\ benefits\)|\(funk\-ticket\ benefit\)|\(funk\-ticket\ benefits\)|funk\-ticket\-benefit\.\.\.|funk\-ticket\-benefits\.\.\.|excellent\ funk\ ticket\ benefit|excellent\ funk\ ticket\ benefits|excellent\ funk\-ticket\-benefit|excellent\ funk\-ticket\-benefits|generous\ funk\-ticket\-benefit|generous\ funk\-ticket\-benefits|a\ generous\ funk\ ticket\ benefit|a\ generous\ funk\ ticket\ benefits|a\ generous\ funk\-ticket\-benefit|a\ generous\ funk\-ticket\-benefits|the\ generous\ funk\ ticket\ benefit|the\ generous\ funk\ ticket\ benefits|the\ generous\ funk\-ticket\-benefit|the\ generous\ funk\-ticket\-benefits|great\ funk\-ticket\-benefit|great\ funk\-ticket\-benefits|fantastic\ funk\ ticket\ benefit|fantastic\ funk\ ticket\ benefits|fantastic\ funk\-ticket\-benefit|fantastic\ funk\-ticket\-benefits|amazing\ funk\-ticket\-benefit|amazing\ funk\-ticket\-benefits|superb\ funk\ ticket\ benefit|superb\ funk\ ticket\ benefits|superb\ funk\-ticket\-benefit|superb\ funk\-ticket\-benefits|outstanding\ funk\-ticket\-benefit|outstanding\ funk\-ticket\-benefits|incredible\ funk\ ticket\ benefit|incredible\ funk\ ticket\ benefits|incredible\ funk\-ticket\-benefit|incredible\ funk\-ticket\-benefits|funk\ ticket\ benefit\ provided\ to\ staff|funk\ ticket\ benefits\ provided\ to\ staff|funk\ ticket\ benefit\ provided\ to\ employees|funk\ ticket\ benefits\ provided\ to\ employees|funk\ ticket\ benefit\ provided\ to\ all\ staff|funk\ ticket\ benefits\ provided\ to\ all\ staff|funk\ ticket\ benefit\ provided\ to\ all\ employees|funk\ ticket\ benefits\ provided\ to\ all\ employees|funk\ ticket\ benefit\ on\ offer|funk\ ticket\ benefits\ on\ offer|funk\ ticket\ benefit\ after\ 30\ days|funk\ ticket\ benefits\ after\ 30\ days|funk\ ticket\ benefit\ after\ 60\ days|funk\ ticket\ benefits\ after\ 60\ days|funk\ ticket\ benefit\ after\ 90\ days|funk\ ticket\ benefits\ after\ 90\ days|funk\ ticket\ benefit\ after\ 3\ months|funk\ ticket\ benefits\ after\ 3\ months|funk\ ticket\ benefit\ after\ six\ months|funk\ ticket\ benefits\ after\ six\ months|funk\ ticket\ benefits\ worth\ \$500|funk\ ticket\ benefits\ worth\ \$100|funk\ ticket\ benefit\ valued\ at\ \$500|funk\ ticket\ benefits\ valued\ at\ \$500|funk\ ticket\ benefit\ worth\ 500|funk\ ticket\ benefits\ worth\ 500|funk\ ticket\ benefit\ worth\ 500\ dollars|funk\ ticket\ benefits\ worth\ 500\ dollars|a\ funk\ ticket\ benefit\ on\ offer|the\ funk\ ticket\ benefit\ on\ offer|funk﻿ticket﻿benefit|funk﻿ticket﻿benefits|funk\ ticket﻿benefit|funk\ ticket﻿benefits|funk﻿ticket\ benefit|plus\ a\ funk\ ticket\ benefit|plus\ a\ funk\ ticket\ benefits|plus\ a\ funk\-ticket\-benefit|plus\ a\ funk\-ticket\-benefits|also\ a\ funk\ ticket\ benefit|also\ a\ funk\ ticket\ benefits|also\ a\ funk\-ticket\-benefit|also\ a\ funk\-ticket\-benefits|plus\ the\ funk\ ticket\ benefit|plus\ the\ funk\ ticket\ benefits|plus\ the\ funk\-ticket\-benefit|plus\ the\ funk\-ticket\-benefits|also\ the\ funk\ ticket\ benefit|also\ the\ funk\ ticket\ benefits|also\ the\ funk\-ticket\-benefit|also\ the\ funk\-ticket\-benefits|plus\ funk\-ticket\-benefit|plus\ funk\-ticket\-benefits|also\ funk\-ticket\-benefit|also\ funk\-ticket\-benefits|funk\ ticket\ benefit\ worth\ up\ to\ \$500|funk\ ticket\ benefits\ worth\ up\ to\ \$500|funk\ ticket\ benefit\ worth\ up\ to\ \$100|funk\ ticket\ benefits\ worth\ up\ to\ \$100|funk\ ticket\ benefit\ worth\ up\ to\ \$250|funk\ ticket\ benefits\ worth\ up\ to\ \$250|funk\ ticket\ benefit\ worth\ up\ to\ \$1000|funk\ ticket\ benefits\ worth\ up\ to\ \$1000|funk\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|funk\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|funk\ ticket\ benefit\ on\ offer\ now|funk\ ticket\ benefits\ on\ offer\ now|funk\ ticket\ benefit\ after\ three\ months|funk\ ticket\ benefits\ after\ three\ months|funk\ ticket\ benefit\ after\ 6\ months|funk\ ticket\ benefits\ after\ 6\ months|funk\ ticket\ benefit\ after\ one\ year|funk\ ticket\ benefits\ after\ one\ year|funk\ ticket\ benefit\ after\ 1\ year|funk\ ticket\ benefits\ after\ 1\ year|funk\ ticket\ benefit\ after\ 12\ months|funk\ ticket\ benefits\ after\ 12\ months|funk\ ticket\ benefit\ from\ day\ 1|funk\ ticket\ benefits\ from\ day\ 1|funk\ ticket\ benefit\ starting\ day\ one|funk\ ticket\ benefits\ starting\ day\ one|funk\ ticket\ benefit\ after\ 90\ days\ of\ employment|funk\ ticket\ benefits\ after\ 90\ days\ of\ employment|funk\ ticket\ benefit\ provided\ to\ all\ team\ members|funk\ ticket\ benefits\ provided\ to\ all\ team\ members|funk\ ticket\ benefits\ for\ all\ team\ members|a\ funk\ ticket\ benefit\ worth\ \$500|the\ funk\ ticket\ benefit\ worth\ \$500|a\ funk\ ticket\ benefits\ on\ offer|the\ funk\ ticket\ benefits\ on\ offer|a\ funk\ ticket\ benefit\ on\ offer\ now|the\ funk\ ticket\ benefit\ on\ offer\ now|plus\ a\ funk\ ticket\ benefit\ program|also\ a\ funk\ ticket\ benefit\ program|funk\ ticket\ benefit\ program\ on\ offer|funk\ ticket\ benefits\ program\ on\ offer|funk\ ticket\ benefit\ perk\ on\ offer|funk\ ticket\ benefits\ perk\ on\ offer|funk\ ticket\ benefit\ etc|funk\ ticket\ benefits\ etc|funk\ ticket\ benefit\ etc\.|funk\ ticket\ benefits\ etc\.|funk\ ticket\ benefit\ provided!|funk\ ticket\ benefits\ provided!|funk\ ticket\ benefit\ as\ standard|funk\ ticket\ benefits\ as\ standard|funk\ ticket\ benefit\ included\ now|funk\ ticket\ benefits\ included\ now|funk\ ticket\ benefit\ included\ daily|funk\ ticket\ benefits\ included\ daily|funk\ ticket\ benefit\ included\ weekly|funk\ ticket\ benefits\ included\ weekly|funk\ ticket\ benefit\ included\ monthly|funk\ ticket\ benefits\ included\ monthly|funk\ ticket\ benefit\ included\ today|funk\ ticket\ benefits\ included\ today|funk\ ticket\ benefit\ provided\ now|funk\ ticket\ benefits\ provided\ now|funk\ ticket\ benefit\ provided\ daily|funk\ ticket\ benefits\ provided\ daily|funk\ ticket\ benefit\ provided\ today|funk\ ticket\ benefits\ provided\ today|a\ funk\ ticket\ benefit!|a\ funk\ ticket\ benefits!|the\ funk\ ticket\ benefit!|a\ funk\ ticket\ benefit\ included\ now|the\ funk\ ticket\ benefit\ included\ now|a\ funk\ ticket\ benefit\ etc|the\ funk\ ticket\ benefit\ etc|funk\-ticket\-benefit\ etc|funk\-ticket\-benefits\ etc|funk\-ticket\-benefit\ included\ now|funk\-ticket\-benefits\ included\ now|funk\ ticket\ benefit\ upon\ hire|funk\ ticket\ benefits\ upon\ hire|funk\ ticket\ benefit\ on\ hire|funk\ ticket\ benefits\ on\ hire|funk\ ticket\ benefit\ at\ hire|funk\ ticket\ benefits\ at\ hire|funk\ ticket\ benefit\ upon\ hiring|funk\ ticket\ benefits\ upon\ hiring|funk\ ticket\ benefit\ when\ hired|funk\ ticket\ benefits\ when\ hired|funk\ ticket\ benefit\ after\ hiring|funk\ ticket\ benefits\ after\ hiring|funk\ ticket\ benefit\ upon\ starting|funk\ ticket\ benefits\ upon\ starting|funk\ ticket\ benefit\ on\ starting|funk\ ticket\ benefits\ on\ starting|funk\ ticket\ benefit\ upon\ joining\ us|funk\ ticket\ benefits\ upon\ joining\ us|funk\ ticket\ benefit\ upon\ employment|funk\ ticket\ benefits\ upon\ employment|funk\ ticket\ benefit\ on\ employment|funk\ ticket\ benefits\ on\ employment|funk\ ticket\ benefit\ from\ hire|funk\ ticket\ benefits\ from\ hire|funk\ ticket\ benefit\ upon\ onboarding|funk\ ticket\ benefits\ upon\ onboarding|funk\ ticket\ benefit\ after\ onboarding|funk\ ticket\ benefits\ after\ onboarding|funk\ ticket\ benefit\ upon\ acceptance|funk\ ticket\ benefits\ upon\ acceptance|funk\ ticket\ benefit\ on\ acceptance|funk\ ticket\ benefits\ on\ acceptance|a\ funk\ ticket\ benefit\ upon\ hire|the\ funk\ ticket\ benefit\ upon\ hire|funk\-ticket\-benefit\ upon\ hire|funk\-ticket\-benefits\ upon\ hire|funk\ ticket\ benefit\ effective\ immediately|funk\ ticket\ benefits\ effective\ immediately|funk\ ticket\ benefit\ effective\ on\ hire|funk\ ticket\ benefits\ effective\ on\ hire|funk\ ticket\ benefit\ effective\ upon\ hire|funk\ ticket\ benefits\ effective\ upon\ hire|funk\ ticket\ benefit\ starting\ immediately|funk\ ticket\ benefits\ starting\ immediately|funk\ ticket\ benefit\ available\ immediately|funk\ ticket\ benefits\ available\ immediately|funk\ ticket\ benefit\ from\ the\ start|funk\ ticket\ benefits\ from\ the\ start|funk\ ticket\ benefit\ right\ away|funk\ ticket\ benefits\ right\ away|funk\ ticket\ benefit\ on\ day\ one|funk\ ticket\ benefits\ on\ day\ one|funk\ ticket\ benefit\ from\ your\ first\ day|funk\ ticket\ benefits\ from\ your\ first\ day|funk\ ticket\ benefit\ on\ your\ first\ day|funk\ ticket\ benefits\ on\ your\ first\ day|funk\ ticket\ benefit\ from\ your\ start\ date|funk\ ticket\ benefits\ from\ your\ start\ date|funk\ ticket\ benefit\ on\ your\ start\ date|funk\ ticket\ benefits\ on\ your\ start\ date|funk\ ticket\ benefit\ upon\ your\ start\ date|funk\ ticket\ benefits\ upon\ your\ start\ date|funk\ ticket\ benefit\ effective\ day\ one|funk\ ticket\ benefits\ effective\ day\ one|funk\ ticket\ benefit\ starting\ day\ 1|funk\ ticket\ benefits\ starting\ day\ 1|funk\ ticket\ benefit\ from\ the\ first\ day|funk\ ticket\ benefits\ from\ the\ first\ day|a\ funk\ ticket\ benefit\ effective\ immediately|the\ funk\ ticket\ benefit\ effective\ immediately|funk\-ticket\-benefit\ effective\ immediately|funk\-ticket\-benefits\ effective\ immediately|funk\ ticket\ benefit\ on\ request|funk\ ticket\ benefits\ on\ request|funk\ ticket\ benefit\ upon\ request|funk\ ticket\ benefits\ upon\ request|funk\ ticket\ benefit\ by\ request|funk\ ticket\ benefits\ by\ request|funk\ ticket\ benefit\ available\ on\ request|funk\ ticket\ benefits\ available\ on\ request|funk\ ticket\ benefit\ available\ upon\ request|funk\ ticket\ benefits\ available\ upon\ request|funk\ ticket\ benefit\ on\ demand|funk\ ticket\ benefits\ on\ demand|funk\ ticket\ benefit\ upon\ demand|funk\ ticket\ benefits\ upon\ demand|funk\ ticket\ benefit\ by\ demand|funk\ ticket\ benefits\ by\ demand|funk\ ticket\ benefit\ available\ on\ demand|funk\ ticket\ benefits\ available\ on\ demand|funk\ ticket\ benefit\ when\ requested|funk\ ticket\ benefits\ when\ requested|funk\ ticket\ benefit\ if\ requested|funk\ ticket\ benefits\ if\ requested|funk\ ticket\ benefit\ as\ requested|funk\ ticket\ benefits\ as\ requested|funk\ ticket\ benefit\ on\ application|funk\ ticket\ benefits\ on\ application|funk\ ticket\ benefit\ upon\ application|funk\ ticket\ benefits\ upon\ application|funk\ ticket\ benefit\ by\ application|funk\ ticket\ benefits\ by\ application|funk\ ticket\ benefit\ when\ you\ apply|funk\ ticket\ benefits\ when\ you\ apply|a\ funk\ ticket\ benefit\ on\ request|the\ funk\ ticket\ benefit\ on\ request|funk\-ticket\-benefit\ on\ request|funk\-ticket\-benefits\ on\ request|funk\ ticket\ benefit\ tax\-free|funk\ ticket\ benefits\ tax\-free|funk\ ticket\ benefit\ tax\ free|funk\ ticket\ benefits\ tax\ free|funk\ ticket\ benefit\ pre\-tax|funk\ ticket\ benefits\ pre\-tax|funk\ ticket\ benefit\ post\-tax|funk\ ticket\ benefits\ post\-tax|funk\ ticket\ benefit\ after\ tax|funk\ ticket\ benefits\ after\ tax|funk\ ticket\ benefit\ before\ tax|funk\ ticket\ benefits\ before\ tax|funk\ ticket\ benefit\ tax\ exempt|funk\ ticket\ benefits\ tax\ exempt|funk\ ticket\ benefit\ tax\-exempt|funk\ ticket\ benefits\ tax\-exempt|funk\ ticket\ benefit\ grossed\ up|funk\ ticket\ benefits\ grossed\ up|funk\ ticket\ benefit\ net\ of\ tax|funk\ ticket\ benefits\ net\ of\ tax|funk\ ticket\ benefit\ tax\ advantaged|funk\ ticket\ benefits\ tax\ advantaged|funk\ ticket\ benefit\ tax\-advantaged|funk\ ticket\ benefits\ tax\-advantaged|funk\ ticket\ benefit\ with\ tax\ relief|funk\ ticket\ benefits\ with\ tax\ relief|funk\ ticket\ benefit\ including\ tax\ relief|funk\ ticket\ benefits\ including\ tax\ relief|funk\ ticket\ benefit\ tax\ deductible|funk\ ticket\ benefits\ tax\ deductible|funk\ ticket\ benefit\ tax\-deductible|funk\ ticket\ benefits\ tax\-deductible|a\ funk\ ticket\ benefit\ tax\-free|the\ funk\ ticket\ benefit\ tax\-free|funk\-ticket\-benefit\ tax\-free|funk\-ticket\-benefits\ tax\-free|funk\ ticket\ benefit\ paid\ in\ cash|funk\ ticket\ benefits\ paid\ in\ cash|funk\ ticket\ benefit\ paid\ by\ card|funk\ ticket\ benefits\ paid\ by\ card|funk\ ticket\ benefit\ paid\ via\ payroll|funk\ ticket\ benefits\ paid\ via\ payroll|funk\ ticket\ benefit\ in\ cash|funk\ ticket\ benefits\ in\ cash|funk\ ticket\ benefit\ by\ cheque|funk\ ticket\ benefits\ by\ cheque|funk\ ticket\ benefit\ by\ check|funk\ ticket\ benefits\ by\ check|funk\ ticket\ benefit\ via\ bank\ transfer|funk\ ticket\ benefits\ via\ bank\ transfer|funk\ ticket\ benefit\ by\ bank\ transfer|funk\ ticket\ benefits\ by\ bank\ transfer|funk\ ticket\ benefit\ direct\ deposit|funk\ ticket\ benefits\ direct\ deposit|funk\ ticket\ benefit\ in\ advance|funk\ ticket\ benefits\ in\ advance|funk\ ticket\ benefit\ in\ arrears|funk\ ticket\ benefits\ in\ arrears|funk\ ticket\ benefit\ upfront|funk\ ticket\ benefits\ upfront|funk\ ticket\ benefit\ on\ payday|funk\ ticket\ benefits\ on\ payday|funk\ ticket\ benefit\ paid\ monthly|funk\ ticket\ benefits\ paid\ monthly|funk\ ticket\ benefit\ paid\ weekly|funk\ ticket\ benefits\ paid\ weekly|funk\ ticket\ benefit\ paid\ annually|funk\ ticket\ benefits\ paid\ annually|a\ funk\ ticket\ benefit\ paid\ in\ cash|the\ funk\ ticket\ benefit\ paid\ in\ cash|funk\-ticket\-benefit\ paid\ in\ cash|funk\-ticket\-benefits\ paid\ in\ cash|funk\ ticket\ benefit\ subject\ to\ approval|funk\ ticket\ benefits\ subject\ to\ approval|funk\ ticket\ benefit\ upon\ approval|funk\ ticket\ benefits\ upon\ approval|funk\ ticket\ benefit\ after\ approval|funk\ ticket\ benefits\ after\ approval|funk\ ticket\ benefit\ with\ manager\ approval|funk\ ticket\ benefits\ with\ manager\ approval|funk\ ticket\ benefit\ subject\ to\ eligibility|funk\ ticket\ benefits\ subject\ to\ eligibility|funk\ ticket\ benefit\ if\ eligible|funk\ ticket\ benefits\ if\ eligible|funk\ ticket\ benefit\ when\ eligible|funk\ ticket\ benefits\ when\ eligible|funk\ ticket\ benefit\ for\ eligible\ employees|funk\ ticket\ benefits\ for\ eligible\ employees|funk\ ticket\ benefit\ for\ eligible\ staff|funk\ ticket\ benefits\ for\ eligible\ staff|funk\ ticket\ benefit\ while\ supplies\ last|funk\ ticket\ benefits\ while\ supplies\ last|funk\ ticket\ benefit\ limited\ availability|funk\ ticket\ benefits\ limited\ availability|funk\ ticket\ benefit\ first\ come\ first\ served|funk\ ticket\ benefits\ first\ come\ first\ served|funk\ ticket\ benefit\ subject\ to\ change|funk\ ticket\ benefits\ subject\ to\ change|funk\ ticket\ benefit\ may\ change|funk\ ticket\ benefits\ may\ change|funk\ ticket\ benefit\ at\ company\ discretion|funk\ ticket\ benefits\ at\ company\ discretion|funk\ ticket\ benefit\ with\ approval|funk\ ticket\ benefits\ with\ approval|a\ funk\ ticket\ benefit\ subject\ to\ approval|the\ funk\ ticket\ benefit\ subject\ to\ approval|funk\-ticket\-benefit\ subject\ to\ approval|funk\-ticket\-benefits\ subject\ to\ approval|funk\ ticket\ benefit\ via\ payroll|funk\ ticket\ benefits\ via\ payroll|funk\ ticket\ benefit\ through\ payroll|funk\ ticket\ benefits\ through\ payroll|funk\ ticket\ benefit\ enrollment|funk\ ticket\ benefits\ enrollment|funk\ ticket\ benefit\ enrolment|funk\ ticket\ benefits\ enrolment|funk\ ticket\ benefit\ for\ households|funk\ ticket\ benefits\ for\ households|funk\ ticket\ benefit\ \(hybrid\)|funk\ ticket\ benefits\ \(hybrid\)|funk\ ticket\ benefits\ \(remote\)|funk\ ticket\ benefit\ \(onsite\)|funk\ ticket\ benefits\ \(onsite\)|funk\ ticket\ benefit\ payroll\ deduction|funk\ ticket\ benefits\ payroll\ deduction|competitive\ funk\ ticket\ benefit|competitive\ funk\ ticket\ benefits|a\ competitive\ funk\ ticket\ benefit|the\ competitive\ funk\ ticket\ benefit|funk\-ticket\-benefit\ via\ payroll|funk\-ticket\-benefits\ via\ payroll|funk\-ticket\-benefit\ enrollment|funk\-ticket\-benefits\ enrollment|competitive\ funk\-ticket\-benefit|competitive\ funk\-ticket\-benefits|funk\ ticket\ benefit\ via\ direct\ deposit|funk\ ticket\ benefits\ via\ direct\ deposit|funk\ ticket\ benefit\ through\ direct\ deposit|funk\ ticket\ benefits\ through\ direct\ deposit|funk\ ticket\ benefit\ upon\ enrollment|funk\ ticket\ benefits\ upon\ enrollment|funk\ ticket\ benefit\ on\ enrollment|funk\ ticket\ benefits\ on\ enrollment|funk\ ticket\ benefit\ \(full\-time\)|funk\ ticket\ benefits\ \(full\-time\)|funk\ ticket\ benefit\ \(part\-time\)|funk\ ticket\ benefits\ \(part\-time\)|an\ excellent\ funk\ ticket\ benefit|the\ excellent\ funk\ ticket\ benefit|funk\-ticket\-benefit\ via\ direct\ deposit|funk\-ticket\-benefits\ via\ direct\ deposit|funk\-ticket\-benefit\ upon\ enrollment|funk\-ticket\-benefits\ upon\ enrollment|funk\ ticket\ benefit\ for\ union\ members|funk\ ticket\ benefits\ for\ union\ members|funk\ ticket\ benefit\ for\ caregivers|funk\ ticket\ benefits\ for\ caregivers|funk\ ticket\ benefit\ for\ owners|funk\ ticket\ benefits\ for\ owners|funk\ ticket\ benefit\ for\ founders|funk\ ticket\ benefits\ for\ founders|funk\ ticket\ benefit\ for\ coordinators|funk\ ticket\ benefits\ for\ coordinators|funk\ ticket\ benefit\ for\ specialists|funk\ ticket\ benefits\ for\ specialists|funk\ ticket\ benefit\ for\ analysts|funk\ ticket\ benefits\ for\ analysts|funk\ ticket\ benefit\ for\ engineers|funk\ ticket\ benefits\ for\ engineers|funk\ ticket\ benefit\ for\ designers|funk\ ticket\ benefits\ for\ designers|funk\ ticket\ benefit\ for\ developers|funk\ ticket\ benefits\ for\ developers|funk\ ticket\ benefit\ for\ operators|funk\ ticket\ benefits\ for\ operators|funk\ ticket\ benefit\ for\ technicians|funk\ ticket\ benefits\ for\ technicians|funk\ ticket\ benefit\ for\ hourly\ workers|funk\ ticket\ benefits\ for\ hourly\ workers|funk\ ticket\ benefit\ for\ onsite\ workers|funk\ ticket\ benefits\ for\ onsite\ workers|funk\ ticket\ benefit\ is\ available|funk\ ticket\ benefit\ is\ offered|funk\ ticket\ benefits\ are\ available|funk\ ticket\ benefits\ are\ offered|comes\ with\ funk\ ticket\ benefit|comes\ with\ funk\ ticket\ benefits|funk\ ticket\ benefit\ 100\ dollars|funk\ ticket\ benefits\ 100\ dollars|funk\ ticket\ benefit\ \+\ more|funk\ ticket\ benefits\ \+\ more|free\ funk\ ticket\ benefit\ included|free\ funk\ ticket\ benefits\ included|free\ funk\ ticket\ benefit\ provided|free\ funk\ ticket\ benefits\ provided|free\ funk\ ticket\ benefit\ offered|free\ funk\ ticket\ benefits\ offered|free\ funk\ ticket\ benefit\ available|free\ funk\ ticket\ benefits\ available|monthly\ funk\ ticket\ benefit\ included|monthly\ funk\ ticket\ benefits\ included|monthly\ funk\ ticket\ benefit\ provided|monthly\ funk\ ticket\ benefits\ provided|monthly\ funk\ ticket\ benefit\ offered|monthly\ funk\ ticket\ benefits\ offered|monthly\ funk\ ticket\ benefit\ available|monthly\ funk\ ticket\ benefits\ available|funk\ ticket\ benefit\ for\ travel|funk\ ticket\ benefits\ for\ travel|funk\ ticket\ benefit\ for\ gym|funk\ ticket\ benefits\ for\ gym|funk\ ticket\ benefit\ for\ transport|funk\ ticket\ benefits\ for\ transport|funk\ ticket\ benefit\ for\ commuting|funk\ ticket\ benefits\ for\ commuting|funk\ ticket\ benefit\ for\ parking|funk\ ticket\ benefits\ for\ parking|funk\ ticket\ benefit\ for\ meals|funk\ ticket\ benefits\ for\ meals|funk\ ticket\ benefit\ for\ food|funk\ ticket\ benefits\ for\ food|funk\ ticket\ benefit\ for\ health|funk\ ticket\ benefits\ for\ health|funk\ ticket\ benefit\ for\ wellness|funk\ ticket\ benefits\ for\ wellness|funk\ ticket\ benefit\ for\ fitness|funk\ ticket\ benefits\ for\ fitness|funk\ ticket\ benefit\ for\ childcare|funk\ ticket\ benefits\ for\ childcare|funk\ ticket\ benefit\ for\ education|funk\ ticket\ benefits\ for\ education|funk\ ticket\ benefit\ offered\ to\ all|funk\ ticket\ benefits\ offered\ to\ all|funk\ ticket\ benefit\ offered\ to\ everyone|funk\ ticket\ benefits\ offered\ to\ everyone|funk\ ticket\ benefit\ offered\ to\ staff|funk\ ticket\ benefits\ offered\ to\ staff|funk\ ticket\ benefit\ offered\ to\ employees|funk\ ticket\ benefits\ offered\ to\ employees|funk\ ticket\ benefit\ offered\ to\ the\ team|funk\ ticket\ benefits\ offered\ to\ the\ team|funk\ ticket\ benefit\ provided\ to\ team|funk\ ticket\ benefits\ provided\ to\ team|funk\ ticket\ benefit\ provided\ to\ the\ team|funk\ ticket\ benefits\ provided\ to\ the\ team|funk\ ticket\ benefit\ provided\ to\ all|funk\ ticket\ benefits\ provided\ to\ all|funk\ ticket\ benefit\ provided\ to\ everyone|funk\ ticket\ benefits\ provided\ to\ everyone|funk\ ticket\ benefit\ compensation|funk\ ticket\ benefits\ compensation|funk\ ticket\ benefit\ of\ up\ to\ \$50|funk\ ticket\ benefits\ of\ up\ to\ \$50|funk\ ticket\ benefit\ of\ up\ to\ \$100|funk\ ticket\ benefits\ of\ up\ to\ \$100|funk\ ticket\ benefit\ of\ up\ to\ \$200|funk\ ticket\ benefits\ of\ up\ to\ \$200|funk\ ticket\ benefit\ of\ up\ to\ \$250|funk\ ticket\ benefits\ of\ up\ to\ \$250|funk\ ticket\ benefit\ of\ up\ to\ \$500|funk\ ticket\ benefits\ of\ up\ to\ \$500|funk\ ticket\ benefit\ —\ included|funk\ ticket\ benefits\ —\ included|funk\ ticket\ benefit:\ included|funk\ ticket\ benefits:\ included|funk\ ticket\ benefit\ —\ provided|funk\ ticket\ benefits\ —\ provided|funk\ ticket\ benefit:\ provided|funk\ ticket\ benefits:\ provided|\$25\ funk\ ticket\ benefit|\$25\ funk\ ticket\ benefits|\$50\ funk\ ticket\ benefit|\$50\ funk\ ticket\ benefits|\$75\ funk\ ticket\ benefit|\$75\ funk\ ticket\ benefits|\$100\ funk\ ticket\ benefit|\$100\ funk\ ticket\ benefits|\$150\ funk\ ticket\ benefit|\$150\ funk\ ticket\ benefits|funk\ ticket\ benefit\ vouchers|funk\ ticket\ benefits\ vouchers|funk\ ticket\ benefits\ credits|funk\ ticket\ benefit\ tickets|funk\ ticket\ benefits\ tickets|funk\ ticket\ benefit\ passes|funk\ ticket\ benefits\ passes|funk\ ticket\ benefit\ allowances|funk\ ticket\ benefits\ allowances|free\ funk\ ticket\ benefit\?|funk\ ticket\ benefit\ \(worth\ \$100\)\?|\(funk\ ticket\ benefit\ included\)|\(funk\ ticket\ benefits\ included\)|funk\ ticket\ benefit\ \$300|funk\ ticket\ benefits\ \$300|funk\ ticket\ benefit\ of\ up\ to\ \$300|funk\ ticket\ benefit\ worth\ \$300|funk\ ticket\ benefit\ on\ mondays|funk\ ticket\ benefit\ on\ tuesdays|funk\ ticket\ benefit\ on\ wednesdays|funk\ ticket\ benefit\ on\ thursdays|funk\ ticket\ benefit\ every\ monday|funk\ ticket\ benefit\ every\ tuesday|funk\ ticket\ benefit\ for\ full\ time\ staff|funk\ ticket\ benefit\ worth\ 50\ dollars|funk\ ticket\ benefit\ worth\ 75\ dollars|funk\ ticket\ benefit\ on\ top\ of\ salary|funk\ ticket\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
