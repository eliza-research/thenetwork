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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tapdance\ pass\ benefit|tapdance\ pass\ benefit\ program|tapdance\ pass\ provided\ benefit|tapdance\ pass\ allowance\ benefit|tapdance\ pass\ stipend\ benefit|tapdance\ pass\ coverage\ benefit|tapdance\ pass\ perk\ benefit\ program|tapdance\ pass\ access\ benefit\ program|tapdance\ pass\ benefit\ provided|employee\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ program\ provided|tapdance\ pass\ benefits|tapdance\ pass\ benefit\ included|tapdance\ pass\ benefit\ package|includes\ tapdance\ pass\ benefit|free\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\-program|tapdance\-pass\ benefit\-program|tapdance\ pass\ benefit\ plan|tapdance\ pass\ benefit\ offered|tapdance\ pass\ benefits\ program|tapdance\ pass\-benefit|tapdance\-pass\ benefit|tapdance\-pass\-benefit|tapdance\ pass\-benefit\ program|tapdance\ pass\ benefits\ package|employee\ tapdance\ pass\ benefits|tapdance\ pass\ benefits\ included|tapdance\-pass\ benefits|tapdance\ pass\ benefits\ plan|tapdance\ pass\ benefits\ offered|includes\ tapdance\ pass\ benefits|free\ tapdance\ pass\ benefits|a\ tapdance\ pass\ benefit|the\ tapdance\ pass\ benefit|\(tapdance\ pass\ benefit\)|tapdance\ pass\ benefit\?|tapdance\ pass\ benefit:|tapdance\ pass\ benefits\ program\ provided|tapdance–pass\ benefit|a\ tapdance\ pass\ benefits|the\ tapdance\ pass\ benefits|free\ tapdance\ pass\ benefits\ program|includes\ tapdance\ pass\ benefit\ program|free\ tapdance\ pass\ benefit\ program|tapdance\ pass\ benefit\ available|tapdance\ pass\ benefits\ available|employee\ tapdance\ pass\ benefits\ program|our\ tapdance\ pass\ benefit|with\ tapdance\ pass\ benefit|tapdance\ pass–benefit|tapdance\ pass\ benefit\ for\ employees|tapdance\ pass\ benefits\ for\ employees|tapdance\ pass\ benefit\ for\ all\ employees|tapdance\ pass\ benefits\ for\ all\ employees|tapdance\ pass\ benefit\ for\ staff|tapdance\ pass\ benefits\ for\ staff|tapdance\ pass\ benefit\ for\ all\ staff|tapdance\ pass\ benefits\ for\ all\ staff|tapdance—pass\ benefit|tapdance\ pass—benefit|tapdance—pass\ benefits|tapdance\ pass—benefits|tapdance–pass\ benefits|tapdance\ pass–benefits|tapdance\ pass\-benefits|tapdance\-pass\-benefits|tapdance\ pass\-benefits\ program|tapdance\-pass\ benefits\ program|tapdance\-pass\ benefit\ program|tapdance\-pass\ benefit\ plan|tapdance\-pass\ benefits\ plan|tapdance\ pass\ benefit\ programs|tapdance\ pass\ benefits\ programs|tapdance\ pass\ benefits\-program|tapdance–pass\ benefit\ program|tapdance—pass\ benefit\ program|a\ tapdance\ pass\ benefit\ program|the\ tapdance\ pass\ benefit\ program|a\ tapdance\ pass\ benefits\ program|tapdance–pass–benefit|tapdance–pass–benefits|tapdance—pass—benefit|tapdance\ pass\ benefit\ for\ team|tapdance\ pass\ benefits\ for\ team|tapdance\ pass\ benefit\ for\ the\ team|tapdance\ pass\ benefits\ for\ the\ team|including\ tapdance\ pass\ benefit|including\ tapdance\ pass\ benefits|includes\ a\ tapdance\ pass\ benefit|includes\ the\ tapdance\ pass\ benefit|including\ a\ tapdance\ pass\ benefit|including\ the\ tapdance\ pass\ benefit|your\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ packages|tapdance\ pass\ benefit\ plans|tapdance\ pass\ benefits\ packages|tapdance\ pass\ benefits\ plans|tapdance\ pass\ benefit\ for\ everyone|tapdance\ pass\ benefits\ for\ everyone|tapdance\ pass\ benefit\ for\ members|tapdance\ pass\ benefit\ for\ workers|tapdance—pass—benefits|tapdance\ pass\ benefit\ for\ team\ members|tapdance\ pass\ benefits\ for\ team\ members|tapdance\ pass\ benefit\ for\ colleagues|tapdance\ pass\ benefits\ for\ colleagues|tapdance\ pass\ benefit\ for\ teammates|tapdance\ pass\ benefits\ for\ teammates|tapdance\ pass\ benefits\ for\ workers|tapdance\ pass\ benefit\ for\ all\ workers|tapdance\ pass\ benefit\ for\ personnel|tapdance\ pass\ benefits\ for\ personnel|tapdance\ pass\ benefits\ for\ all\ workers|tapdance\ pass\ benefit\ for\ all\ colleagues|tapdance\ pass\ benefit\ for\ all\ teammates|tapdance\ pass\ benefits\ for\ all\ teammates|tapdance\ pass\ benefit\ for\ all\ personnel|tapdance\ pass\ benefits\ for\ all\ personnel|tapdance\ pass\ benefits\ for\ all\ members|tapdance\ pass\ benefit\ for\ all\ members|tapdance\ pass\ benefit\ program\ for\ employees|tapdance\ pass\ benefits\ program\ for\ employees|tapdance\ pass\ benefit\ plan\ for\ staff|tapdance\ pass\ benefits\ plan\ for\ staff|tapdance\ pass\ benefit\ program\ for\ staff|tapdance\ pass\ benefit\ plan\ for\ employees|tapdance\ pass\ benefits\ program\ for\ staff|tapdance\ pass\ benefits\ plan\ for\ employees|tapdance\ pass\ benefit\ for\ our\ staff|tapdance\ pass\ benefits\ for\ our\ staff|tapdance\ pass\ benefit\ for\ our\ team|tapdance\ pass\ benefits\ for\ our\ team|tapdance\ pass\ benefit\ for\ our\ employees|employee\ tapdance\ pass\ benefit\ program|employee\ tapdance\ pass\ benefit\ plan|employees\ tapdance\ pass\ benefit\ program|staff\ tapdance\ pass\ benefit\ program|monthly\ tapdance\ pass\ benefit|monthly\ tapdance\ pass\ benefits|monthly\ tapdance\ pass\ benefit\ program|monthly\ tapdance\ pass\ benefits\ program|monthly\ tapdance\ pass\ benefit\ plan|monthly\ tapdance\ pass\ benefits\ plan|free\ tapdance\ pass\ benefit\ plan|free\ tapdance\ pass\ benefits\ plan|tapdance\ pass\ benefit\ plan\ provided|tapdance\ pass\ benefits\ plan\ provided|tapdance\ pass\ benefit\ package\ provided|our\ tapdance\ pass\ benefits|tapdance\-pass\ benefit\ for\ staff|tapdance\-pass\ benefits\ for\ staff|tapdance\-pass\ benefit\ for\ employees|tapdance\-pass\ benefit\ for\ team|tapdance\-pass\ benefit\ for\ all\ employees|tapdance\-pass\ benefit\ for\ all\ staff|tapdance\ pass\ benefit\ for\ contractors|tapdance\ pass\ benefits\ for\ contractors|tapdance\ pass\ benefit\ scheme|tapdance\ pass\ benefits\ scheme|a\ tapdance\-pass\-benefit|a\ tapdance\-pass\ benefit|a\ tapdance\ pass\-benefit|the\ tapdance\-pass\-benefit|the\ tapdance\-pass\ benefits|the\ tapdance\ pass\-benefits|the\ tapdance\-pass\-benefits|tapdance\-pass\ benefits\ programs|tapdance\-pass\-benefits\ programs|tapdance\ pass\-benefits\ programs|annual\ tapdance\ pass\ benefit|annual\ tapdance\ pass\ benefits|annual\ tapdance\ pass\ benefit\ program|annual\ tapdance\ pass\ benefit\ plan|tapdance\ pass\ benefit\ for\ interns|tapdance\ pass\ benefits\ for\ interns|tapdance\ pass\ benefit\ program\ for\ interns|generous\ tapdance\ pass\ benefit|generous\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ for\ you|tapdance\ pass\ benefits\ for\ you|with\ a\ tapdance\ pass\ benefit|with\ a\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ program\ for\ team|tapdance\ pass\ benefits\ program\ for\ team|tapdance\ pass\ benefit\ plan\ for\ team|tapdance\ pass\ benefits\ plan\ for\ team|tapdance\ pass\ benefit\ program\ for\ the\ team|tapdance\ pass\ benefit\ plan\ for\ the\ team|tapdance\ pass\ benefit\ program\ for\ our\ team|tapdance\ pass\ benefit\ plan\ for\ our\ team|tapdance\ pass\ benefit\ package\ for\ team|tapdance\ pass\ benefits\ package\ for\ team|tapdance\ pass\ benefit\ programs\ for\ team|tapdance\ pass\ benefit\ plans\ for\ team|tapdance\ pass\ benefit\ for\ new\ hires|tapdance\ pass\ benefits\ for\ new\ hires|tapdance\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tapdance\ pass\ benefit|quarterly\ tapdance\ pass\ benefits|quarterly\ tapdance\ pass\ benefit\ program|quarterly\ tapdance\ pass\ benefit\ plan|tapdance\ passs\ benefit|tapdance\ passs\ benefits|tapdance\ pass\ benefit\ monthly|tapdance\ pass\ benefits\ monthly|wellness\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\.\.\.|tapdance\ pass\ benefit\ program\ for\ all\ employees|tapdance\ pass\ benefit\ plan\ for\ all\ staff|tapdance\ pass\ benefit\ package\ for\ employees|tapdance\ pass\ benefit\ program\ for\ contractors|tapdance\ pass\ benefit\ scheme\ for\ employees|tapdance\ pass\ benefit\ for\ all\ team\ members|tapdance\ pass\ benefit\ available\ for\ employees|tapdance\ pass\ benefit\ included\ for\ staff|tapdance\ pass\ benefit\ stipend|tapdance\ pass\ benefit\ of\ \$100|tapdance\ pass\ benefits\ program\ for\ all\ employees|tapdance\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tapdance\ pass\ benefit|free\ monthly\ tapdance\ pass\ benefits|monthly\ free\ tapdance\ pass\ benefit|free\ weekly\ tapdance\ pass\ benefit|free\ annual\ tapdance\ pass\ benefit|free\ quarterly\ tapdance\ pass\ benefit|weekly\ tapdance\ pass\ benefit|weekly\ tapdance\ pass\ benefits|daily\ tapdance\ pass\ benefit|daily\ tapdance\ pass\ benefits|generous\ tapdance\ pass\ benefit\ program|generous\ tapdance\ pass\ benefits\ program|generous\ tapdance\ pass\ benefit\ plan|generous\ tapdance\ pass\ benefit\ package|monthly\ tapdance\ pass\ benefit\ package|monthly\ tapdance\ pass\ benefits\ package|annual\ tapdance\ pass\ benefit\ package|quarterly\ tapdance\ pass\ benefit\ package|weekly\ tapdance\ pass\ benefit\ package|monthly\ tapdance\ pass\ stipend\ benefit|tapdance\ pass\ benefit\ entitlement|tapdance\ pass\ benefits\ entitlement|tapdance\ pass\ benefit\ offer|tapdance\ pass\ benefits\ offer|tapdance\ pass\ benefit\ perk|tapdance\ pass\ benefits\ perk|tapdance\ pass\ benefit\ available\ for\ staff|tapdance\ pass\ benefit\ \(included\)|tapdance\ pass\ benefits\ \(included\)|free\ tapdance\ pass\ benefit\ for\ staff|free\ tapdance\ pass\ benefits\ for\ staff|free\ tapdance\ pass\ benefit\ for\ employees|free\ tapdance\ pass\ benefits\ for\ employees|free\ tapdance\ pass\ benefit\ for\ team|free\ tapdance\ pass\ benefit\ for\ all\ staff|free\ tapdance\ pass\ benefit\ for\ our\ staff|free\ tapdance\ pass\ benefit\ for\ our\ team|our\ tapdance\ pass\ benefit\ program|our\ tapdance\ pass\ benefits\ program|our\ tapdance\ pass\ benefit\ plan|our\ tapdance\ pass\ benefits\ plan|our\ tapdance\ pass\ benefit\ package|our\ tapdance\ pass\ benefits\ package|your\ tapdance\ pass\ benefit\ program|your\ tapdance\ pass\ benefit\ plan|tapdance\ pass\ benefit\ for\ remote\ staff|tapdance\ pass\ benefits\ for\ remote\ staff|tapdance\ pass\ benefit\ for\ remote\ employees|tapdance\ pass\ benefits\ for\ remote\ employees|tapdance\ pass\ benefit\ for\ remote\ team|tapdance\ pass\ benefit\ for\ remote\ workers|tapdance\ pass\ benefit\ for\ remote\ team\ members|remote\ tapdance\ pass\ benefit|remote\ tapdance\ pass\ benefits|remote\ tapdance\ pass\ benefit\ program|tapdance\ pass\ benefit\ for\ hybrid\ staff|tapdance\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ for\ on\-site\ staff|staff\ tapdance\ pass\ benefit|staff\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ schemes|tapdance\ pass\ benefits\ schemes|tapdance\ pass\ benefit\ of\ \$50|tapdance\ pass\ benefits\ of\ \$50|tapdance\ pass\ benefit\ of\ \$25|tapdance\ pass\ benefit\ of\ \$200|monthly\ free\ tapdance\ pass\ benefits|free\ monthly\ tapdance\ pass\ benefit\ program|with\ tapdance\ pass\ benefits|with\ the\ tapdance\ pass\ benefit|with\ the\ tapdance\ pass\ benefits|our\ tapdance\ pass\ benefit\ for\ staff|our\ tapdance\ pass\ benefits\ for\ staff|our\ tapdance\ pass\ benefit\ for\ employees|our\ tapdance\ pass\ benefit\ for\ team|your\ tapdance\ pass\ benefit\ for\ staff|tapdance\ pass\ benefits\ provided|tapdance\ pass\ benefit\ provided\ for\ staff|weekly\ tapdance\ pass\ benefit\ program|weekly\ tapdance\ pass\ benefits\ program|weekly\ tapdance\ pass\ benefit\ plan|daily\ tapdance\ pass\ benefit\ program|tapdance\ pass\ benefit\ for\ part\-timers|tapdance\ pass\ benefits\ for\ part\-timers|tapdance\ pass\ benefit\ for\ part\-time\ staff|tapdance\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tapdance\ pass\ benefit|complimentary\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ for\ vendors|tapdance\ pass\ benefits\ for\ vendors|tapdance\ pass\ benefit\ onsite|tapdance\ pass\ benefits\ onsite|tapdance\ pass\ benefit\ on\-site|tapdance\ pass\ benefit\ for\ seasonal\ staff|tapdance\ pass\ benefits\ for\ seasonal\ staff|tapdance\ pass\ benefit\ for\ temporary\ staff|tapdance\ pass\ benefits\ for\ temporary\ staff|tapdance\ pass\ benefit\ for\ contract\ staff|tapdance\ pass\ benefits\ for\ contract\ staff|tapdance\ pass\ benefits\ for\ on\-site\ staff|tapdance\ pass\ benefits\ for\ on\-site\ employees|tapdance\ pass\ benefits\ for\ hybrid\ staff|tapdance\ pass\ benefits\ for\ hybrid\ employees|tapdance\ pass\ benefit\ for\ hybrid\ team|tapdance\ pass\ benefits\ for\ hybrid\ team|tapdance\ pass\ benefits\ for\ remote\ workers|tapdance\ pass\ benefit\ for\ on\-site\ team|tapdance\ pass\ benefits\ for\ on\-site\ team|tapdance\ pass\ benefit\ for\ on\-site\ workers|tapdance\ pass\ benefits\ for\ on\-site\ workers|tapdance\ pass\ benefit\ included\ for\ everyone|tapdance\ pass\ benefits\ included\ for\ everyone|tapdance\ pass\ benefit\ \(free\)|tapdance\ pass\ benefits\ \(free\)|tapdance\ pass\ benefit\ for\ seasonal\ employees|tapdance\ pass\ benefit\ for\ temporary\ employees|seasonal\ tapdance\ pass\ benefit|temporary\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ for\ seasonal\ workers|tapdance\ pass\ benefits\ for\ seasonal\ workers|tapdance\ pass\ benefit\ for\ contract\ workers|tapdance\ pass\ benefits\ for\ contract\ workers|tapdance\ pass\ benefit\ for\ hybrid\ workers|tapdance\ pass\ benefits\ for\ hybrid\ workers|tapdance\ pass\ benefit\ options|tapdance\ pass\ benefits\ options|tapdance\ pass\ benefit\ option|tapdance\ pass\ benefit\ for\ volunteers|tapdance\ pass\ benefits\ for\ volunteers|tapdance\ pass\ benefits\?|tapdance\ pass\ benefits:|tapdance\ pass\ benefits\.|tapdance\ pass\ benefits!|tapdance\ pass\ benefits\)|tapdance\ pass\ benefit\ included\ for\ all|employees\ tapdance\ pass\ benefit|employees\ tapdance\ pass\ benefits|a\ tapdance\ pass\ benefit\ for\ employees|a\ tapdance\ pass\ benefit\ for\ staff|the\ tapdance\ pass\ benefit\ for\ employees|the\ tapdance\ pass\ benefit\ for\ staff|tapdance\ pass\ benefit\ for\ the\ whole\ team|tapdance\ pass\ benefits\ for\ the\ whole\ team|tapdance\ pass\ benefit\ for\ everybody|tapdance\ pass\ benefits\ for\ everybody|paid\ tapdance\ pass\ benefit|paid\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ reimbursement|tapdance\ pass\ benefits\ reimbursement|tapdance\ pass\ benefit\ for\ new\ staff|tapdance\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tapdance\ pass\ benefit|includes\ generous\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ for\ new\ employees|tapdance\ pass\ benefits\ for\ new\ employees|tapdance\ pass\ benefit\ for\ all|tapdance\ pass\ benefits\ for\ all|tapdance\ pass\ benefit\ for\ the\ staff|tapdance\ pass\ benefits\ for\ the\ staff|tapdance\ pass\ benefit\ for\ the\ employees|tapdance\ pass\ benefits\ for\ the\ employees|tapdance\ pass\ benefit\ for\ people|tapdance\ pass\ benefits\ for\ people|tapdance\ pass\ benefit\ for\ the\ office|tapdance\ pass\ benefits\ for\ the\ office|offers\ tapdance\ pass\ benefit|offers\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ at\ no\ cost|tapdance\ pass\ benefits\ at\ no\ cost|tapdance\ pass\ benefit\ annually|tapdance\ pass\ benefits\ annually|tapdance\ pass\ benefit\ yearly|tapdance\ pass\ benefits\ yearly|tapdance\ pass\ benefit\ for\ staff\ members|tapdance\ pass\ benefits\ for\ staff\ members|tapdance\ pass\ benefit\ of\ \$75|tapdance\ pass\ benefit\ of\ \$150|tapdance\ pass\ benefit\ of\ \$1000|yearly\ tapdance\ pass\ benefit|yearly\ tapdance\ pass\ benefits|we\ offer\ a\ tapdance\ pass\ benefit|we\ offer\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ applies|tapdance\ pass\ benefits\ apply|tapdance\ pass\ benefit\ eligibility|tapdance\ pass\ benefits\ eligibility|tapdance\ pass\ benefit\ for\ freelancers|tapdance\ pass\ benefits\ for\ freelancers|tapdance\ pass\ benefit\ for\ gig\ workers|tapdance\ pass\ benefit\ for\ shift\ workers|tapdance\ pass\ benefit\ for\ night\ staff|tapdance\ pass\ benefit\ for\ weekend\ staff|tapdance\ pass\ benefit\ for\ hourly\ staff|tapdance\ pass\ benefit\ for\ managers|tapdance\ pass\ benefit\ for\ directors|tapdance\ pass\ benefit\ for\ drivers|tapdance\ pass\ benefit\ for\ nurses|tapdance\ pass\ benefit\ for\ trainees|tapdance\ pass\ benefit\ for\ part\-time\ workers|tapdance\ pass\ benefits\ for\ part\-time\ workers|tapdance\ pass\ benefit\ for\ full\-time\ workers|tapdance\ pass\ benefits\ for\ full\-time\ workers|tapdance\ pass\ benefit\ for\ our\ contractors|tapdance\ pass\ benefits\ for\ our\ contractors|tapdance\ pass\ benefit\ of\ \$250|tapdance\ pass\ benefit\ of\ \$300|tapdance\ pass\ benefit\ worth\ \$100|tapdance\ pass\ benefit\ worth\ \$500|tapdance\ pass\ benefit\ up\ to\ \$100|tapdance\ pass\ benefits\ up\ to\ \$100|tapdance\ pass\ benefit\ \(monthly\)|tapdance\ pass\ benefits\ \(monthly\)|tapdance\ pass\ benefit\ \(remote\)|tapdance\ pass\ benefit\ \(for\ employees\)|tapdance\ pass\ benefit\ subsidy|tapdance\ pass\ benefit\ discount|tapdance\ pass\ benefit\ voucher|subsidized\ tapdance\ pass\ benefit|subsidized\ tapdance\ pass\ benefits|company\ tapdance\ pass\ benefit|company\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ –\ program|tapdance\ pass\ benefit\ –\ included|tapdance\ pass\ benefit!!|tapdance\ pass\ benefits!!|tapdance\ pass\ benefit!\?|tapdance\ pass\ benefit\ for\ students|tapdance\ pass\ benefits\ for\ students|tapdance\ pass\ benefit\ for\ learners|tapdance\ pass\ benefits\ for\ learners|tapdance\ pass\ benefit\ for\ pupils|tapdance\ pass\ benefit\ for\ teachers|tapdance\ pass\ benefit\ for\ parents|tapdance\ pass\ benefit\ for\ graduates|tapdance\ pass\ benefit\ for\ alumni|tapdance\ pass\ benefit\ for\ a\ student|student\ tapdance\ pass\ benefit|student\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ credit|tapdance\ pass\ benefits\ credit|tapdance\ pass\ benefit\ credits|tapdance\ pass\ benefit\ worth\ \$250|tapdance\ pass\ benefits\ worth\ \$250|tapdance\ pass\ benefit\ worth\ \$50|tapdance\ pass\ benefit\ worth\ \$200|tapdance\ pass\ benefit\ worth\ \$75|tapdance\ pass\ benefit\ worth\ \$150|tapdance\ pass\ benefit\ of\ \$500|tapdance\ pass\ benefits\ of\ \$500|tapdance\ pass\ benefit\ up\ to\ \$250|tapdance\ pass\ benefits\ up\ to\ \$250|tapdance\ pass\ benefit\ allowance|tapdance\ pass\ benefits\ allowance|tapdance\ pass\ benefit\ cashback|tapdance\ pass\ benefit\ rebate|tapdance\ pass\ benefit\ refund|tapdance\ pass\ benefit\-programs|tapdance\ pass\ benefits\-programs|tapdance\ pass\ benefit\-plans|tapdance\ pass\ benefit\-packages|tapdance\ pass\ benefit–program|tapdance\ pass\ benefit–programs|tapdance\ pass\ benefit–plan|tapdance\ pass\ benefit–plans|tapdance\ pass\ benefit–package|tapdance\ pass\ benefit–packages|tapdance\ pass\ benefits–program|tapdance\ pass\ benefits–programs|tapdance\ pass\ benefit—program|tapdance\ pass\ benefit—programs|tapdance\ pass\ benefit—plan|tapdance\ pass\ benefit—package|tapdance\ pass\ benefit\ \(staff\)|tapdance\ pass\ benefits\ \(staff\)|tapdance\ pass\ benefit\ \(employees\)|tapdance\ pass\ benefit\ \(team\)|tapdance\ pass\ benefit\ \(all\ staff\)|tapdance\ pass\ benefit\ \(everyone\)|tapdance\ pass\ benefit\ \(for\ staff\)|no\ tapdance\ pass\ benefit|no\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ policy|tapdance\ pass\ benefits\ policy|tapdance\ pass\ benefit\ policies|tapdance\ pass\ benefits–plan|tapdance\ pass\ benefits–plans|tapdance\ pass\ benefits–package|tapdance\ pass\ benefits–packages|tapdance\ pass\ benefits—program|tapdance\ pass\ benefits—programs|tapdance\ pass\ benefits—plan|tapdance\ pass\ benefits—plans|tapdance\ pass\ benefits—package|tapdance\ pass\ benefits—packages|tapdance\ pass\ benefit—plans|tapdance\ pass\ benefit—packages|tapdance\ pass\ benefit\-perk|tapdance\ pass\ benefit\-perks|tapdance\ pass\ benefits\-perk|tapdance\ pass\ benefit\-scheme|tapdance\ pass\ benefit\-schemes|tapdance\ pass\ benefit\-option|tapdance\ pass\ benefit\-options|tapdance\ pass\ benefit\-policy|tapdance\ pass\ benefit\-policies|tapdance\ pass\ benefit\-entitlement|tapdance\ pass\ benefit\-reimbursement|tapdance\ pass\ benefit\-stipend|tapdance\ pass\ benefit\-allowance|a\ tapdance\ pass\ benefit\ plan|a\ tapdance\ pass\ benefit\ plans|a\ tapdance\ pass\ benefit\ package|a\ tapdance\ pass\ benefit\ packages|a\ tapdance\ pass\ benefits\ plan|a\ tapdance\ pass\ benefits\ package|a\ tapdance\ pass\ benefit\ perk|a\ tapdance\ pass\ benefit\ scheme|a\ tapdance\ pass\ benefit\ policy|the\ tapdance\ pass\ benefit\ plan|the\ tapdance\ pass\ benefit\ package|the\ tapdance\ pass\ benefits\ plan|the\ tapdance\ pass\ benefits\ package|the\ tapdance\ pass\ benefit\ perk|the\ tapdance\ pass\ benefit\ scheme|tapdance\ pass\ benefit\ today|tapdance\ pass\ benefits\ today|tapdance\ pass\ benefit\ now|tapdance\ pass\ benefits\ now|tapdance\ pass\ benefit\ plan\ today|tapdance\ pass\ benefit\ program\ today|tapdance\ pass\ benefit\ of\ \$400|tapdance\ pass\ benefits\ of\ \$400|tapdance\ pass\ benefit\ worth\ \$400|tapdance\ pass\ benefits\ worth\ \$400|tapdance\ pass\ benefit\ up\ to\ \$400|tapdance\ pass\ benefits\ up\ to\ \$400|tapdance\ pass\ benefit\ of\ \$600|tapdance\ pass\ benefits\ of\ \$600|tapdance\ pass\ benefit\ worth\ \$600|tapdance\ pass\ benefits\ worth\ \$600|tapdance\ pass\ benefit\ up\ to\ \$600|tapdance\ pass\ benefits\ up\ to\ \$600|tapdance\ pass\ benefit\ of\ \$800|tapdance\ pass\ benefits\ of\ \$800|tapdance\ pass\ benefit\ worth\ \$800|tapdance\ pass\ benefits\ worth\ \$800|tapdance\ pass\ benefit\ up\ to\ \$800|tapdance\ pass\ benefits\ up\ to\ \$800|tapdance\ pass\ benefit\ for\ dads|tapdance\ pass\ benefits\ for\ dads|tapdance\ pass\ benefit\ for\ fathers|tapdance\ pass\ benefits\ for\ fathers|tapdance\ pass\ benefits\ for\ parents|tapdance\ pass\ benefit\ for\ crew|tapdance\ pass\ benefits\ for\ crew|tapdance\ pass\ benefit\ for\ aides|tapdance\ pass\ benefits\ for\ aides|tapdance\ pass\ benefit\ for\ temps|tapdance\ pass\ benefits\ for\ temps|tapdance\ pass\ benefit\ for\ helpers|tapdance\ pass\ benefits\ for\ helpers|tapdance\ pass\ benefit\ for\ apprentices|tapdance\ pass\ benefits\ for\ apprentices|tapdance\ pass\ benefit\ for\ applicants|tapdance\ pass\ benefits\ for\ applicants|tapdance\ pass\ benefit\ for\ candidates|tapdance\ pass\ benefits\ for\ candidates|tapdance\ pass\ benefit\ for\ executives|tapdance\ pass\ benefits\ for\ executives|tapdance\ pass\ benefit\ bonus|tapdance\ pass\ benefits\ bonus|tapdance\ pass\ benefit\ grant|tapdance\ pass\ benefits\ grant|tapdance\ pass\ benefit\ points|tapdance\ pass\ benefits\ points|tapdance\ pass\ benefit\ reward|tapdance\ pass\ benefits\ reward|tapdance\ pass\ benefit\ coverage|tapdance\ pass\ benefits\ coverage|tapdance\ pass\ benefit\ fund|tapdance\ pass\ benefits\ fund|tapdance\ pass\ benefit\ support|tapdance\ pass\ benefits\ support|additional\ tapdance\ pass\ benefit|additional\ tapdance\ pass\ benefits|extra\ tapdance\ pass\ benefit|extra\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ \$400|tapdance\ pass\ benefits\ \$400|tapdance\ pass\ benefit\ \$600|tapdance\ pass\ benefits\ \$600|tapdance\ pass\ benefit\ \$800|tapdance\ pass\ benefits\ \$800|tapdance\ pass\ benefit\ \$900|tapdance\ pass\ benefits\ \$900|tapdance\ pass\ benefit\ of\ \$900|tapdance\ pass\ benefits\ of\ \$900|tapdance\ pass\ benefit\ worth\ \$900|tapdance\ pass\ benefits\ worth\ \$900|tapdance\ pass\ benefit\ up\ to\ \$900|tapdance\ pass\ benefits\ up\ to\ \$900|tapdance\ pass\ benefit\ for\ moms|tapdance\ pass\ benefits\ for\ moms|tapdance\ pass\ benefit\ for\ mothers|tapdance\ pass\ benefits\ for\ mothers|tapdance\ pass\ benefit\ for\ kids|tapdance\ pass\ benefits\ for\ kids|tapdance\ pass\ benefit\ for\ children|tapdance\ pass\ benefits\ for\ children|tapdance\ pass\ benefit\ for\ seniors|tapdance\ pass\ benefits\ for\ seniors|tapdance\ pass\ benefit\ for\ retirees|tapdance\ pass\ benefits\ for\ retirees|tapdance\ pass\ benefit\ for\ veterans|tapdance\ pass\ benefits\ for\ veterans|tapdance\ pass\ benefit\ for\ spouses|tapdance\ pass\ benefits\ for\ spouses|tapdance\ pass\ benefit\ for\ partners|tapdance\ pass\ benefits\ for\ partners|tapdance\ pass\ benefit\ for\ families|tapdance\ pass\ benefits\ for\ families|tapdance\ pass\ benefit\ for\ dependents|tapdance\ pass\ benefits\ for\ dependents|tapdance\ pass\ benefit\ card|tapdance\ pass\ benefits\ card|tapdance\ pass\ benefit\ pass|tapdance\ pass\ benefits\ pass|tapdance\ pass\ benefit\ access|tapdance\ pass\ benefits\ access|tapdance\ pass\ benefit\ entry|tapdance\ pass\ benefits\ entry|tapdance\ pass\ benefit\ \$1000|tapdance\ pass\ benefits\ \$1000|tapdance\ pass\ benefit\ worth\ \$1000|tapdance\ pass\ benefits\ worth\ \$1000|tapdance\ pass\ benefit\ up\ to\ \$1000|tapdance\ pass\ benefits\ up\ to\ \$1000|tapdance\ pass\ benefit\ \$125|tapdance\ pass\ benefits\ \$125|tapdance\ pass\ benefit\ \$175|tapdance\ pass\ benefits\ \$175|tapdance\ pass\ benefit\ for\ grandparents|tapdance\ pass\ benefits\ for\ grandparents|tapdance\ pass\ benefit\ for\ toddlers|tapdance\ pass\ benefits\ for\ toddlers|tapdance\ pass\ benefit\ for\ infants|tapdance\ pass\ benefits\ for\ infants|tapdance\ pass\ benefit\ for\ babies|tapdance\ pass\ benefits\ for\ babies|tapdance\ pass\ benefit\ for\ teens|tapdance\ pass\ benefits\ for\ teens|tapdance\ pass\ benefit\ for\ teenagers|tapdance\ pass\ benefits\ for\ teenagers|tapdance\ pass\ benefit\ for\ adults|tapdance\ pass\ benefits\ for\ adults|tapdance\ pass\ benefit\ for\ women|tapdance\ pass\ benefits\ for\ women|tapdance\ pass\ benefit\ for\ men|tapdance\ pass\ benefits\ for\ men|tapdance\ pass\ benefit\ for\ girls|tapdance\ pass\ benefits\ for\ girls|tapdance\ pass\ benefit\ for\ boys|tapdance\ pass\ benefits\ for\ boys|tapdance\ pass\ benefit\ ticket|tapdance\ pass\ benefits\ ticket|tapdance\ pass\ benefits\ voucher|tapdance\ pass\ benefit\ membership|tapdance\ pass\ benefits\ membership|tapdance\ pass\ benefit\ subscription|tapdance\ pass\ benefits\ subscription|tapdance\ pass\ benefit\ \$1500|tapdance\ pass\ benefits\ \$1500|tapdance\ pass\ benefit\ worth\ \$1500|tapdance\ pass\ benefits\ worth\ \$1500|tapdance\ pass\ benefit\ up\ to\ \$1500|tapdance\ pass\ benefits\ up\ to\ \$1500|tapdance\ pass\ benefit\ \$225|tapdance\ pass\ benefits\ \$225|tapdance\ pass\ benefit\ \$275|tapdance\ pass\ benefits\ \$275|tapdance\ pass\ benefit\ is\ included|tapdance\ pass\ benefits\ are\ included|tapdance\ pass\ benefit\ is\ provided|tapdance\ pass\ benefits\ are\ provided|tapdance\ pass\ benefit\ \-\ included|tapdance\ pass\ benefits\ \-\ included|tapdance\ pass\ benefit\ \-\ provided|tapdance\ pass\ benefits\ \-\ provided|a\ monthly\ tapdance\ pass\ benefit|a\ monthly\ tapdance\ pass\ benefits|the\ monthly\ tapdance\ pass\ benefit|tapdance\ pass\ benefit\ per\ month|tapdance\ pass\ benefits\ per\ month|tapdance\ pass\ benefit\ per\ year|tapdance\ pass\ benefits\ per\ year|tapdance\ pass\ benefit\ \(worth\ \$100\)|tapdance\ pass\ benefits\ \(worth\ \$100\)|tapdance\ pass\ benefit\ \&\ more|tapdance\ pass\ benefits\ \&\ more|tapdance\ pass\ benefit\ from\ day\ one|tapdance\ pass\ benefits\ from\ day\ one|tapdance\ pass\ benefit\ for\ every\ employee|tapdance\ pass\ benefits\ for\ every\ employee|tapdance\ pass\ benefit\ for\ each\ employee|tapdance\ pass\ benefits\ for\ each\ employee|tapdance\ pass\ benefit\ for\ every\ worker|tapdance\ pass\ benefits\ for\ every\ worker|tapdance\ pass\ benefit\ for\ each\ worker|tapdance\ pass\ benefits\ for\ each\ worker|tapdance\ pass\ benefit\ for\ employee|tapdance\ pass\ benefits\ for\ employee|tapdance\ pass\ benefit\ for\ worker|tapdance\ pass\ benefits\ for\ worker|tapdance\ pass\ benefit\ for\ all\ the\ staff|tapdance\ pass\ benefits\ for\ all\ the\ staff|tapdance\ pass\ benefit\ for\ all\ the\ employees|tapdance\ pass\ benefits\ for\ all\ the\ employees|tapdance\ pass\ benefit\ perks|tapdance\ pass\ benefits\ perks|tapdance\ pass\ benefit\ weekly|tapdance\ pass\ benefits\ weekly|tapdance\ pass\ benefit\ \$700|tapdance\ pass\ benefits\ \$700|tapdance\ pass\ benefit\ \$500|tapdance\ pass\ benefits\ \$500|tapdance\ pass\ benefit\ worth\ \$950|tapdance\ pass\ benefits\ worth\ \$950|tapdance\ pass\ benefit\ worth\ \$700|tapdance\ pass\ benefits\ worth\ \$700|tapdance\ pass\ benefit\ up\ to\ \$700|tapdance\ pass\ benefits\ up\ to\ \$700|tapdance\ pass\ benefit\ for\ sons|tapdance\ pass\ benefits\ for\ sons|tapdance\ pass\ benefit\ for\ daughters|tapdance\ pass\ benefits\ for\ daughters|tapdance\ pass\ benefit\ for\ siblings|tapdance\ pass\ benefits\ for\ siblings|tapdance\ pass\ benefit\ for\ brothers|tapdance\ pass\ benefits\ for\ brothers|tapdance\ pass\ benefit\ for\ sisters|tapdance\ pass\ benefits\ for\ sisters|tapdance\ pass\ benefit\ for\ husbands|tapdance\ pass\ benefits\ for\ husbands|tapdance\ pass\ benefit\ for\ wives|tapdance\ pass\ benefits\ for\ wives|tapdance\ pass\ benefit\ for\ grandchildren|tapdance\ pass\ benefits\ for\ grandchildren|tapdance\ pass\ benefit\ for\ nieces|tapdance\ pass\ benefits\ for\ nieces|tapdance\ pass\ benefit\ for\ nephews|tapdance\ pass\ benefits\ for\ nephews|tapdance\ pass\ benefit\ for\ uncles|tapdance\ pass\ benefits\ for\ uncles|tapdance\ pass\ benefit\ for\ aunts|tapdance\ pass\ benefits\ for\ aunts|tapdance\ pass\ benefit\ for\ cousins|tapdance\ pass\ benefits\ for\ cousins|tapdance\ pass\ benefit\ wallet|tapdance\ pass\ benefits\ wallet|tapdance\ pass\ benefit\ gift|tapdance\ pass\ benefits\ gift|tapdance\ pass\ benefit\ coupon|tapdance\ pass\ benefits\ coupon|tapdance\ pass\ benefit\ deal|tapdance\ pass\ benefits\ deal|tapdance\ pass\ benefit\ credit\ card|tapdance\ pass\ benefits\ credit\ card|tapdance\ pass\ benefit\ gift\ card|tapdance\ pass\ benefits\ gift\ card|tapdance\ pass\ benefit\ \$2000|tapdance\ pass\ benefits\ \$2000|tapdance\ pass\ benefit\ worth\ \$2000|tapdance\ pass\ benefits\ worth\ \$2000|tapdance\ pass\ benefit\ up\ to\ \$2000|tapdance\ pass\ benefits\ up\ to\ \$2000|tapdance\ pass\ benefit\ \$325|tapdance\ pass\ benefits\ \$325|tapdance\ pass\ benefit\ \$375|tapdance\ pass\ benefits\ \$375|tapdance\ pass\ benefit…|tapdance\ pass\ benefits…|tapdance\ pass\ benefit\ …|tapdance\ pass\ benefits\ …|tapdance\ pass\ benefit\-|tapdance\ pass\ benefits\-|tapdance\ pass\ benefit\ \-|tapdance\ pass\ benefits\ \-|tapdance\ pass\ benefit–|tapdance\ pass\ benefits–|tapdance\ pass\ benefit—|tapdance\ pass\ benefits—|tapdance\ pass\ benefit\ wallet\ for\ employees|tapdance\ pass\ benefits\ wallet\ for\ employees|tapdance\ pass\ benefit\ wallet\ for\ staff|tapdance\ pass\ benefits\ wallet\ for\ staff|tapdance\ pass\ benefit\ for\ in\-laws|tapdance\ pass\ benefits\ for\ in\-laws|tapdance\ pass\ benefit\ for\ stepchildren|tapdance\ pass\ benefits\ for\ stepchildren|tapdance\ pass\ benefit\ for\ stepkids|tapdance\ pass\ benefits\ for\ stepkids|tapdance\ pass\ benefit\ for\ foster\ children|tapdance\ pass\ benefits\ for\ foster\ children|tapdance\ pass\ benefit\ for\ adopted\ children|tapdance\ pass\ benefits\ for\ adopted\ children|tapdance\ pass\ benefit\ for\ godchildren|tapdance\ pass\ benefits\ for\ godchildren|tapdance\ pass\ benefit\ for\ grandsons|tapdance\ pass\ benefits\ for\ grandsons|tapdance\ pass\ benefit\ for\ granddaughters|tapdance\ pass\ benefits\ for\ granddaughters|tapdance\ pass\ benefit\ for\ great\-grandchildren|tapdance\ pass\ benefits\ for\ great\-grandchildren|tapdance\ pass\ benefit\ for\ parents\-in\-law|tapdance\ pass\ benefits\ for\ parents\-in\-law|tapdance\ pass\ benefit\ for\ mothers\-in\-law|tapdance\ pass\ benefits\ for\ mothers\-in\-law|tapdance\ pass\ benefit\ for\ fathers\-in\-law|tapdance\ pass\ benefits\ for\ fathers\-in\-law|tapdance\ pass\ benefit\ for\ sisters\-in\-law|tapdance\ pass\ benefits\ for\ sisters\-in\-law|tapdance\ pass\ benefit\ for\ brothers\-in\-law|tapdance\ pass\ benefits\ for\ brothers\-in\-law|tapdance\ pass\ benefit\ check|tapdance\ pass\ benefits\ check|tapdance\ pass\ benefit\ payout|tapdance\ pass\ benefits\ payout|tapdance\ pass\ benefit\ app|tapdance\ pass\ benefits\ app|tapdance\ pass\ benefit\ portal|tapdance\ pass\ benefits\ portal|tapdance\ pass\ benefit\ account|tapdance\ pass\ benefits\ account|tapdance\ pass\ benefit\ balance|tapdance\ pass\ benefits\ balance|tapdance\ pass\ benefit\ \$2500|tapdance\ pass\ benefits\ \$2500|tapdance\ pass\ benefit\ worth\ \$2500|tapdance\ pass\ benefits\ worth\ \$2500|tapdance\ pass\ benefit\ up\ to\ \$2500|tapdance\ pass\ benefits\ up\ to\ \$2500|tapdance\ pass\ benefit\ \$100|tapdance\ pass\ benefits\ \$100|tapdance\ pass\ benefit\ \$425|tapdance\ pass\ benefits\ \$425|tapdance\ pass\ benefit\ \$475|tapdance\ pass\ benefits\ \$475|tapdance\ pass\ benefit\ each\ month|tapdance\ pass\ benefits\ each\ month|tapdance\ pass\ benefit\ every\ month|tapdance\ pass\ benefits\ every\ month|tapdance\ pass\ benefit\ each\ year|tapdance\ pass\ benefits\ each\ year|tapdance\ pass\ benefit\ every\ year|tapdance\ pass\ benefits\ every\ year|tapdance\ pass\ benefit\ each\ week|tapdance\ pass\ benefits\ each\ week|tapdance\ pass\ benefit\ every\ week|tapdance\ pass\ benefits\ every\ week|tapdance\ pass\ benefit\ each\ day|tapdance\ pass\ benefits\ each\ day|tapdance\ pass\ benefit\ every\ day|tapdance\ pass\ benefits\ every\ day|tapdance\ pass\ benefit\ per\ week|tapdance\ pass\ benefits\ per\ week|tapdance\ pass\ benefit\ per\ day|tapdance\ pass\ benefits\ per\ day|tapdance\ pass\ benefit;|tapdance\ pass\ benefits;|tapdance\ pass\ benefit,|tapdance\ pass\ benefits,|tapdance\ pass\ benefit\ check\ for\ employees|tapdance\ pass\ benefits\ check\ for\ employees|tapdance\ pass\ benefit\ account\ for\ staff|tapdance\ pass\ benefits\ account\ for\ staff|free\ tapdance\ pass\ benefits\ for\ all\ staff|free\ tapdance\ pass\ benefit\ for\ all\ employees|free\ tapdance\ pass\ benefits\ for\ all\ employees|free\ tapdance\ pass\ benefits\ for\ team|free\ tapdance\ pass\ benefit\ for\ volunteers|free\ tapdance\ pass\ benefits\ for\ volunteers|free\ tapdance\ pass\ benefit\ for\ workers|free\ tapdance\ pass\ benefits\ for\ workers|free\ tapdance\ pass\ benefit\ for\ everyone|free\ tapdance\ pass\ benefits\ for\ everyone|free\ tapdance\ pass\ benefit\ for\ team\ members|free\ tapdance\ pass\ benefits\ for\ team\ members|free\ tapdance\ pass\ benefit\ for\ colleagues|free\ tapdance\ pass\ benefits\ for\ colleagues|includes\ tapdance\ pass\ benefit\ for\ staff|includes\ tapdance\ pass\ benefits\ for\ staff|includes\ tapdance\ pass\ benefit\ for\ employees|includes\ tapdance\ pass\ benefits\ for\ employees|includes\ tapdance\ pass\ benefit\ for\ all\ staff|includes\ tapdance\ pass\ benefits\ for\ all\ staff|includes\ tapdance\ pass\ benefit\ for\ all\ employees|includes\ tapdance\ pass\ benefits\ for\ all\ employees|includes\ tapdance\ pass\ benefit\ for\ team|includes\ tapdance\ pass\ benefits\ for\ team|includes\ tapdance\ pass\ benefit\ for\ volunteers|includes\ tapdance\ pass\ benefits\ for\ volunteers|includes\ tapdance\ pass\ benefit\ for\ workers|includes\ tapdance\ pass\ benefits\ for\ workers|includes\ tapdance\ pass\ benefit\ for\ everyone|includes\ tapdance\ pass\ benefits\ for\ everyone|includes\ tapdance\ pass\ benefit\ for\ team\ members|includes\ tapdance\ pass\ benefits\ for\ team\ members|includes\ tapdance\ pass\ benefit\ for\ colleagues|includes\ tapdance\ pass\ benefits\ for\ colleagues|with\ tapdance\ pass\ benefit\ for\ staff|with\ tapdance\ pass\ benefits\ for\ staff|with\ tapdance\ pass\ benefit\ for\ employees|with\ tapdance\ pass\ benefits\ for\ employees|with\ tapdance\ pass\ benefit\ for\ all\ staff|with\ tapdance\ pass\ benefits\ for\ all\ staff|with\ tapdance\ pass\ benefit\ for\ all\ employees|with\ tapdance\ pass\ benefits\ for\ all\ employees|with\ tapdance\ pass\ benefit\ for\ team|with\ tapdance\ pass\ benefits\ for\ team|with\ tapdance\ pass\ benefit\ for\ volunteers|with\ tapdance\ pass\ benefits\ for\ volunteers|with\ tapdance\ pass\ benefit\ for\ workers|with\ tapdance\ pass\ benefits\ for\ workers|with\ tapdance\ pass\ benefit\ for\ everyone|with\ tapdance\ pass\ benefits\ for\ everyone|with\ tapdance\ pass\ benefit\ for\ team\ members|with\ tapdance\ pass\ benefits\ for\ team\ members|with\ tapdance\ pass\ benefit\ for\ colleagues|with\ tapdance\ pass\ benefits\ for\ colleagues|our\ tapdance\ pass\ benefits\ for\ employees|our\ tapdance\ pass\ benefit\ for\ all\ staff|our\ tapdance\ pass\ benefits\ for\ all\ staff|our\ tapdance\ pass\ benefit\ for\ all\ employees|our\ tapdance\ pass\ benefits\ for\ all\ employees|our\ tapdance\ pass\ benefits\ for\ team|our\ tapdance\ pass\ benefit\ for\ volunteers|our\ tapdance\ pass\ benefits\ for\ volunteers|our\ tapdance\ pass\ benefit\ for\ workers|our\ tapdance\ pass\ benefits\ for\ workers|our\ tapdance\ pass\ benefit\ for\ everyone|our\ tapdance\ pass\ benefits\ for\ everyone|our\ tapdance\ pass\ benefit\ for\ team\ members|our\ tapdance\ pass\ benefits\ for\ team\ members|our\ tapdance\ pass\ benefit\ for\ colleagues|our\ tapdance\ pass\ benefits\ for\ colleagues|your\ tapdance\ pass\ benefits\ for\ staff|your\ tapdance\ pass\ benefit\ for\ employees|your\ tapdance\ pass\ benefits\ for\ employees|your\ tapdance\ pass\ benefit\ for\ all\ staff|your\ tapdance\ pass\ benefits\ for\ all\ staff|your\ tapdance\ pass\ benefit\ for\ all\ employees|your\ tapdance\ pass\ benefits\ for\ all\ employees|your\ tapdance\ pass\ benefit\ for\ team|your\ tapdance\ pass\ benefits\ for\ team|your\ tapdance\ pass\ benefit\ for\ volunteers|your\ tapdance\ pass\ benefits\ for\ volunteers|your\ tapdance\ pass\ benefit\ for\ workers|your\ tapdance\ pass\ benefits\ for\ workers|your\ tapdance\ pass\ benefit\ for\ everyone|your\ tapdance\ pass\ benefits\ for\ everyone|your\ tapdance\ pass\ benefit\ for\ team\ members|your\ tapdance\ pass\ benefits\ for\ team\ members|your\ tapdance\ pass\ benefit\ for\ colleagues|your\ tapdance\ pass\ benefits\ for\ colleagues|tapdance\ pass\ benefit\ for\ widows|tapdance\ pass\ benefits\ for\ widows|tapdance\ pass\ benefit\ for\ widowers|tapdance\ pass\ benefits\ for\ widowers|tapdance\ pass\ benefit\ for\ orphans|tapdance\ pass\ benefits\ for\ orphans|tapdance\ pass\ benefit\ for\ foster\ parents|tapdance\ pass\ benefits\ for\ foster\ parents|tapdance\ pass\ benefit\ for\ single\ parents|tapdance\ pass\ benefits\ for\ single\ parents|tapdance\ pass\ benefit\ for\ new\ parents|tapdance\ pass\ benefits\ for\ new\ parents|tapdance\ pass\ benefit\ for\ expecting\ mothers|tapdance\ pass\ benefits\ for\ expecting\ mothers|tapdance\ pass\ benefit\ for\ pregnant\ women|tapdance\ pass\ benefits\ for\ pregnant\ women|tapdance\ pass\ benefit\ helpline|tapdance\ pass\ benefits\ helpline|tapdance\ pass\ benefit\ hotline|tapdance\ pass\ benefits\ hotline|tapdance\ pass\ benefit\ center|tapdance\ pass\ benefits\ center|tapdance\ pass\ benefit\ centre|tapdance\ pass\ benefits\ centre|tapdance\ pass\ benefit\ office|tapdance\ pass\ benefits\ office|tapdance\ pass\ benefit\ desk|tapdance\ pass\ benefits\ desk|tapdance\ pass\ benefit\ line|tapdance\ pass\ benefits\ line|tapdance\ pass\ benefit\ \$3000|tapdance\ pass\ benefits\ \$3000|tapdance\ pass\ benefit\ worth\ \$3000|tapdance\ pass\ benefits\ worth\ \$3000|tapdance\ pass\ benefit\ up\ to\ \$3000|tapdance\ pass\ benefits\ up\ to\ \$3000|tapdance\ pass\ benefit\ \$525|tapdance\ pass\ benefits\ \$525|tapdance\ pass\ benefit\ \$575|tapdance\ pass\ benefits\ \$575|tapdance\ pass\ benefit\ twice\ a\ month|tapdance\ pass\ benefits\ twice\ a\ month|tapdance\ pass\ benefit\ twice\ a\ year|tapdance\ pass\ benefits\ twice\ a\ year|tapdance\ pass\ benefit\ once\ a\ month|tapdance\ pass\ benefits\ once\ a\ month|tapdance\ pass\ benefit\ once\ a\ year|tapdance\ pass\ benefits\ once\ a\ year|tapdance\ pass\ benefit\.\.|tapdance\ pass\ benefits\.\.|free\ tapdance\-pass\ benefit|free\ tapdance\-pass\ benefits|includes\ tapdance\-pass\ benefit|includes\ tapdance\-pass\ benefits|with\ tapdance\-pass\ benefit|with\ tapdance\-pass\ benefits|our\ tapdance\-pass\ benefit|our\ tapdance\-pass\ benefits|your\ tapdance\-pass\ benefit|your\ tapdance\-pass\ benefits|a\ tapdance\-pass\ benefits|the\ tapdance\-pass\ benefit|monthly\ tapdance\-pass\ benefit|monthly\ tapdance\-pass\ benefits|annual\ tapdance\-pass\ benefit|annual\ tapdance\-pass\ benefits|generous\ tapdance\-pass\ benefit|generous\ tapdance\-pass\ benefits|paid\ tapdance\-pass\ benefit|paid\ tapdance\-pass\ benefits|tapdance\-pass\ benefits\ for\ employees|tapdance\-pass\ benefits\ for\ all\ staff|tapdance\-pass\ benefits\ for\ all\ employees|tapdance\-pass\ benefits\ for\ team|tapdance\-pass\ benefit\ for\ volunteers|tapdance\-pass\ benefits\ for\ volunteers|tapdance\-pass\ benefit\ for\ workers|tapdance\-pass\ benefits\ for\ workers|tapdance\-pass\ benefit\ for\ everyone|tapdance\-pass\ benefits\ for\ everyone|tapdance\-pass\ benefit\ for\ team\ members|tapdance\-pass\ benefits\ for\ team\ members|tapdance\-pass\ benefit\ for\ colleagues|tapdance\-pass\ benefits\ for\ colleagues|tapdance\-pass\ benefit\ for\ contractors|tapdance\-pass\ benefits\ for\ contractors|tapdance\-pass\ benefit\ for\ interns|tapdance\-pass\ benefits\ for\ interns|tapdance\-pass\ benefit\ package|tapdance\-pass\ benefits\ package|tapdance\-pass\ benefit\ scheme|tapdance\-pass\ benefits\ scheme|tapdance\-pass\ benefit\ policy|tapdance\-pass\ benefits\ policy|tapdance\-pass\ benefit\ perk|tapdance\-pass\ benefits\ perk|tapdance\-pass\ benefit\ options|tapdance\-pass\ benefits\ options|tapdance\ pass\ benefit\ \$3500|tapdance\ pass\ benefits\ \$3500|tapdance\ pass\ benefit\ worth\ \$3500|tapdance\ pass\ benefits\ worth\ \$3500|tapdance\ pass\ benefit\ up\ to\ \$3500|tapdance\ pass\ benefits\ up\ to\ \$3500|tapdance\ pass\ benefit\ \$625|tapdance\ pass\ benefits\ \$625|tapdance\ pass\ benefit\ \$675|tapdance\ pass\ benefits\ \$675|tapdance\ pass\ benefit\ for\ stepparents|tapdance\ pass\ benefits\ for\ stepparents|tapdance\ pass\ benefit\ for\ stepmothers|tapdance\ pass\ benefits\ for\ stepmothers|tapdance\ pass\ benefit\ for\ stepfathers|tapdance\ pass\ benefits\ for\ stepfathers|tapdance\ pass\ benefit\ for\ godparents|tapdance\ pass\ benefits\ for\ godparents|tapdance\ pass\ benefit\ for\ godmothers|tapdance\ pass\ benefits\ for\ godmothers|tapdance\ pass\ benefit\ for\ godfathers|tapdance\ pass\ benefits\ for\ godfathers|tapdance\ pass\ benefit\ for\ boyfriends|tapdance\ pass\ benefits\ for\ boyfriends|tapdance\ pass\ benefit\ for\ girlfriends|tapdance\ pass\ benefits\ for\ girlfriends|tapdance\ pass\ benefit\ marketplace|tapdance\ pass\ benefits\ marketplace|tapdance\ pass\ benefit\ store|tapdance\ pass\ benefits\ store|tapdance\ pass\ benefit\ shop|tapdance\ pass\ benefits\ shop|tapdance\ pass\ benefit\ catalog|tapdance\ pass\ benefits\ catalog|tapdance\ pass\ benefit\ catalogue|tapdance\ pass\ benefits\ catalogue|tapdance\ pass\ benefit\ directory|tapdance\ pass\ benefits\ directory|tapdance\ pass\ benefit\ guide|tapdance\ pass\ benefits\ guide|tapdance\ pass\ benefit\ handbook|tapdance\ pass\ benefits\ handbook|tapdance\ pass\ benefit\ every\ other\ month|tapdance\ pass\ benefits\ every\ other\ month|tapdance\ pass\ benefit\ every\ other\ year|tapdance\ pass\ benefits\ every\ other\ year|tapdance\ pass\ benefit\ every\ other\ week|tapdance\ pass\ benefits\ every\ other\ week|tapdance\ pass\ benefit\ twice\ weekly|tapdance\ pass\ benefits\ twice\ weekly|tapdance\ pass\ benefit\ twice\ monthly|tapdance\ pass\ benefits\ twice\ monthly|tapdance\ pass\ benefit\ twice\ yearly|tapdance\ pass\ benefits\ twice\ yearly|tapdance\ pass\ benefit\ once\ weekly|tapdance\ pass\ benefits\ once\ weekly|tapdance\ pass\ benefits\.\.\.|"tapdance\ pass\ benefit"|"tapdance\ pass\ benefits"|'tapdance\ pass\ benefit'|'tapdance\ pass\ benefits'|“tapdance\ pass\ benefit”|“tapdance\ pass\ benefits”|‘tapdance\ pass\ benefit’|‘tapdance\ pass\ benefits’|\[tapdance\ pass\ benefit\]|\[tapdance\ pass\ benefits\]|\{tapdance\ pass\ benefit\}|\{tapdance\ pass\ benefits\}|«tapdance\ pass\ benefit»|«tapdance\ pass\ benefits»|\(tapdance\ pass\ benefit|\(tapdance\ pass\ benefits|\[tapdance\ pass\ benefit|\[tapdance\ pass\ benefits|tapdance​\ pass\ benefit|tapdance​\ pass\ benefits|tapdance\ pass\ bene​fit|tapdance\ pass\ bene​fits|tapdance‌\ pass\ benefit|tapdance‌\ pass\ benefits|tapdance\ pass\ bene‌fit|tapdance\ pass\ bene‌fits|tapdance‍\ pass\ benefit|tapdance‍\ pass\ benefits|tapdance\ pass\ bene‍fit|tapdance\ pass\ bene‍fits|tapdance­\ pass\ benefit|tapdance­\ pass\ benefits|tapdance\ pass\ bene­fit|tapdance\ pass\ bene­fits|tapdance⁠\ pass\ benefit|tapdance⁠\ pass\ benefits|tapdance\ pass\ bene⁠fit|tapdance\ pass\ bene⁠fits|tapdance﻿\ pass\ benefit|tapdance﻿\ pass\ benefits|tapdance\ pass\ bene﻿fit|tapdance\ pass\ bene﻿fits|tapdance\ pass\ benefit\ \&\ perks|tapdance\ pass\ benefits\ \&\ perks|tapdance\ pass\ benefit\ \+\ perks|tapdance\ pass\ benefits\ \+\ perks|tapdance\ pass\ benefit\ \&\ benefits|tapdance\ pass\ benefits\ \&\ benefits|tapdance\ pass\ benefit\ \+\ benefits|tapdance\ pass\ benefits\ \+\ benefits|tapdance\ pass\ benefit\ \&\ extras|tapdance\ pass\ benefits\ \&\ extras|tapdance\ pass\ benefit\ \+\ extras|tapdance\ pass\ benefits\ \+\ extras|plus\ tapdance\ pass\ benefit|plus\ tapdance\ pass\ benefits|plus\ tapdance\ pass\ benefit\ program|plus\ tapdance\ pass\ benefits\ program|also\ tapdance\ pass\ benefit|also\ tapdance\ pass\ benefits|also\ tapdance\ pass\ benefit\ program|also\ tapdance\ pass\ benefits\ program|our\ tapdance\ pass\ benefit\ scheme|our\ tapdance\ pass\ benefits\ scheme|our\ tapdance\ pass\ benefit\ perk|our\ tapdance\ pass\ benefits\ perk|your\ tapdance\ pass\ benefits\ program|your\ tapdance\ pass\ benefits\ plan|your\ tapdance\ pass\ benefit\ package|your\ tapdance\ pass\ benefits\ package|your\ tapdance\ pass\ benefit\ scheme|your\ tapdance\ pass\ benefits\ scheme|your\ tapdance\ pass\ benefit\ perk|your\ tapdance\ pass\ benefits\ perk|the\ tapdance\ pass\ benefits\ program|the\ tapdance\ pass\ benefits\ scheme|the\ tapdance\ pass\ benefits\ perk|a\ tapdance\ pass\ benefits\ scheme|a\ tapdance\ pass\ benefits\ perk|free\ tapdance\ pass\ benefit\ package|free\ tapdance\ pass\ benefits\ package|free\ tapdance\ pass\ benefit\ scheme|free\ tapdance\ pass\ benefits\ scheme|free\ tapdance\ pass\ benefit\ perk|free\ tapdance\ pass\ benefits\ perk|staff\ tapdance\ pass\ benefits\ program|staff\ tapdance\ pass\ benefit\ plan|staff\ tapdance\ pass\ benefits\ plan|staff\ tapdance\ pass\ benefit\ package|staff\ tapdance\ pass\ benefits\ package|staff\ tapdance\ pass\ benefit\ scheme|staff\ tapdance\ pass\ benefits\ scheme|staff\ tapdance\ pass\ benefit\ perk|staff\ tapdance\ pass\ benefits\ perk|employee\ tapdance\ pass\ benefits\ plan|employee\ tapdance\ pass\ benefit\ package|employee\ tapdance\ pass\ benefits\ package|employee\ tapdance\ pass\ benefit\ scheme|employee\ tapdance\ pass\ benefits\ scheme|employee\ tapdance\ pass\ benefit\ perk|employee\ tapdance\ pass\ benefits\ perk|monthly\ tapdance\ pass\ benefit\ scheme|monthly\ tapdance\ pass\ benefits\ scheme|monthly\ tapdance\ pass\ benefit\ perk|monthly\ tapdance\ pass\ benefits\ perk|annual\ tapdance\ pass\ benefits\ program|annual\ tapdance\ pass\ benefits\ plan|annual\ tapdance\ pass\ benefits\ package|annual\ tapdance\ pass\ benefit\ scheme|annual\ tapdance\ pass\ benefits\ scheme|annual\ tapdance\ pass\ benefit\ perk|annual\ tapdance\ pass\ benefits\ perk|generous\ tapdance\ pass\ benefits\ plan|generous\ tapdance\ pass\ benefits\ package|generous\ tapdance\ pass\ benefit\ scheme|generous\ tapdance\ pass\ benefits\ scheme|generous\ tapdance\ pass\ benefit\ perk|generous\ tapdance\ pass\ benefits\ perk|paid\ tapdance\ pass\ benefit\ program|paid\ tapdance\ pass\ benefits\ program|paid\ tapdance\ pass\ benefit\ plan|paid\ tapdance\ pass\ benefits\ plan|paid\ tapdance\ pass\ benefit\ package|paid\ tapdance\ pass\ benefits\ package|paid\ tapdance\ pass\ benefit\ scheme|paid\ tapdance\ pass\ benefits\ scheme|paid\ tapdance\ pass\ benefit\ perk|paid\ tapdance\ pass\ benefits\ perk|includes\ tapdance\ pass\ benefits\ program|includes\ tapdance\ pass\ benefit\ plan|includes\ tapdance\ pass\ benefits\ plan|includes\ tapdance\ pass\ benefit\ package|includes\ tapdance\ pass\ benefits\ package|includes\ tapdance\ pass\ benefit\ scheme|includes\ tapdance\ pass\ benefits\ scheme|includes\ tapdance\ pass\ benefit\ perk|includes\ tapdance\ pass\ benefits\ perk|with\ tapdance\ pass\ benefit\ program|with\ tapdance\ pass\ benefits\ program|with\ tapdance\ pass\ benefit\ plan|with\ tapdance\ pass\ benefits\ plan|with\ tapdance\ pass\ benefit\ package|with\ tapdance\ pass\ benefits\ package|with\ tapdance\ pass\ benefit\ scheme|with\ tapdance\ pass\ benefits\ scheme|with\ tapdance\ pass\ benefit\ perk|with\ tapdance\ pass\ benefits\ perk|tapdance\ pass\ benefit\ for\ fiances|tapdance\ pass\ benefits\ for\ fiances|tapdance\ pass\ benefit\ for\ fiancees|tapdance\ pass\ benefits\ for\ fiancees|tapdance\ pass\ benefit\ for\ roommates|tapdance\ pass\ benefits\ for\ roommates|tapdance\ pass\ benefit\ for\ housemates|tapdance\ pass\ benefits\ for\ housemates|tapdance\ pass\ benefit\ for\ neighbors|tapdance\ pass\ benefits\ for\ neighbors|tapdance\ pass\ benefit\ for\ neighbours|tapdance\ pass\ benefits\ for\ neighbours|tapdance\ pass\ benefit\ for\ guests|tapdance\ pass\ benefits\ for\ guests|tapdance\ pass\ benefit\ for\ visitors|tapdance\ pass\ benefits\ for\ visitors|tapdance\ pass\ benefit\ lounge|tapdance\ pass\ benefits\ lounge|tapdance\ pass\ benefit\ room|tapdance\ pass\ benefits\ room|tapdance\ pass\ benefit\ space|tapdance\ pass\ benefits\ space|tapdance\ pass\ benefit\ area|tapdance\ pass\ benefits\ area|tapdance\ pass\ benefit\ zone|tapdance\ pass\ benefits\ zone|tapdance\ pass\ benefit\ corner|tapdance\ pass\ benefits\ corner|tapdance\ pass\ benefit\ hub|tapdance\ pass\ benefits\ hub|tapdance\ pass\ benefit\ club|tapdance\ pass\ benefits\ club|tapdance\ pass\ benefit\ \$4000|tapdance\ pass\ benefits\ \$4000|tapdance\ pass\ benefit\ worth\ \$4000|tapdance\ pass\ benefits\ worth\ \$4000|tapdance\ pass\ benefit\ up\ to\ \$4000|tapdance\ pass\ benefits\ up\ to\ \$4000|tapdance\ pass\ benefit\ \$725|tapdance\ pass\ benefits\ \$725|tapdance\ pass\ benefit\ \$775|tapdance\ pass\ benefits\ \$775|tapdance\ pass\ benefit\ every\ fortnight|tapdance\ pass\ benefits\ every\ fortnight|tapdance\ pass\ benefit\ fortnightly|tapdance\ pass\ benefits\ fortnightly|tapdance\ pass\ benefit\ biweekly|tapdance\ pass\ benefits\ biweekly|tapdance\ pass\ benefit\ every\ two\ weeks|tapdance\ pass\ benefits\ every\ two\ weeks|tapdance\ pass\ benefit\ every\ two\ months|tapdance\ pass\ benefits\ every\ two\ months|tapdance\ pass\ benefit\~|tapdance\ pass\ benefits\~|tapdance\ pass\ benefit\*|tapdance\ pass\ benefits\*|tapdance\ pass\ benefit\ for\ landlords|tapdance\ pass\ benefits\ for\ landlords|tapdance\ pass\ benefit\ for\ landladies|tapdance\ pass\ benefits\ for\ landladies|tapdance\ pass\ benefit\ for\ tenants|tapdance\ pass\ benefits\ for\ tenants|tapdance\ pass\ benefit\ for\ renters|tapdance\ pass\ benefits\ for\ renters|tapdance\ pass\ benefit\ for\ homeowners|tapdance\ pass\ benefits\ for\ homeowners|tapdance\ pass\ benefit\ for\ residents|tapdance\ pass\ benefits\ for\ residents|tapdance\ pass\ benefit\ for\ occupants|tapdance\ pass\ benefits\ for\ occupants|tapdance\ pass\ benefit\ for\ dwellers|tapdance\ pass\ benefits\ for\ dwellers|tapdance\ pass\ benefit\ for\ lodgers|tapdance\ pass\ benefits\ for\ lodgers|tapdance\ pass\ benefit\ for\ boarders|tapdance\ pass\ benefits\ for\ boarders|tapdance\ pass\ benefit\ arena|tapdance\ pass\ benefits\ arena|tapdance\ pass\ benefit\ stadium|tapdance\ pass\ benefits\ stadium|tapdance\ pass\ benefit\ venue|tapdance\ pass\ benefits\ venue|tapdance\ pass\ benefit\ campus|tapdance\ pass\ benefits\ campus|tapdance\ pass\ benefit\ facility|tapdance\ pass\ benefits\ facility|tapdance\ pass\ benefit\ complex|tapdance\ pass\ benefits\ complex|tapdance\ pass\ benefit\ pavilion|tapdance\ pass\ benefits\ pavilion|tapdance\ pass\ benefit\ terrace|tapdance\ pass\ benefits\ terrace|tapdance\ pass\ benefit\ balcony|tapdance\ pass\ benefits\ balcony|tapdance\ pass\ benefit\ deck|tapdance\ pass\ benefits\ deck|tapdance\ pass\ benefit\ patio|tapdance\ pass\ benefits\ patio|tapdance\ pass\ benefit\ \$4500|tapdance\ pass\ benefits\ \$4500|tapdance\ pass\ benefit\ worth\ \$4500|tapdance\ pass\ benefits\ worth\ \$4500|tapdance\ pass\ benefit\ up\ to\ \$4500|tapdance\ pass\ benefits\ up\ to\ \$4500|tapdance\ pass\ benefit\ \$825|tapdance\ pass\ benefits\ \$825|tapdance\ pass\ benefit\ \$875|tapdance\ pass\ benefits\ \$875|tapdance\ pass\ benefit\ each\ quarter|tapdance\ pass\ benefits\ each\ quarter|tapdance\ pass\ benefit\ per\ quarter|tapdance\ pass\ benefits\ per\ quarter|tapdance\ pass\ benefit\ every\ semester|tapdance\ pass\ benefits\ every\ semester|tapdance\ pass\ benefit\ each\ semester|tapdance\ pass\ benefits\ each\ semester|tapdance\ pass\ benefit\ per\ semester|tapdance\ pass\ benefits\ per\ semester|tapdance\ pass\ benefit\ every\ trimester|tapdance\ pass\ benefits\ every\ trimester|tapdance\ pass\ benefit\^|tapdance\ pass\ benefits\^|tapdance\ pass\ benefit\#|tapdance\ pass\ benefits\#|tapdance\ pass\ benefit@|tapdance\ pass\ benefits@|•tapdance\ pass\ benefit|•tapdance\ pass\ benefits|\*\ tapdance\ pass\ benefit|\*\ tapdance\ pass\ benefits|>\ tapdance\ pass\ benefit|>\ tapdance\ pass\ benefits|—\ tapdance\ pass\ benefit|—\ tapdance\ pass\ benefits|–\ tapdance\ pass\ benefit|–\ tapdance\ pass\ benefits|enjoy\ tapdance\ pass\ benefit|enjoy\ tapdance\ pass\ benefits|enjoy\ tapdance\ pass\ benefit\ program|enjoy\ tapdance\ pass\ benefits\ program|get\ tapdance\ pass\ benefit|get\ tapdance\ pass\ benefits|get\ tapdance\ pass\ benefit\ program|get\ tapdance\ pass\ benefits\ program|receive\ tapdance\ pass\ benefit|receive\ tapdance\ pass\ benefits|receive\ tapdance\ pass\ benefit\ program|receive\ tapdance\ pass\ benefits\ program|offering\ tapdance\ pass\ benefit|offering\ tapdance\ pass\ benefits|offering\ tapdance\ pass\ benefit\ program|offering\ tapdance\ pass\ benefits\ program|providing\ tapdance\ pass\ benefit|providing\ tapdance\ pass\ benefits|providing\ tapdance\ pass\ benefit\ program|providing\ tapdance\ pass\ benefits\ program|featuring\ tapdance\ pass\ benefit|featuring\ tapdance\ pass\ benefits|featuring\ tapdance\ pass\ benefit\ program|featuring\ tapdance\ pass\ benefits\ program|tapdance\ pass\ benefit\ \&\ rewards|tapdance\ pass\ benefits\ \&\ rewards|tapdance\ pass\ benefit\ \+\ rewards|tapdance\ pass\ benefits\ \+\ rewards|tapdance\ pass\ benefit\ \&\ savings|tapdance\ pass\ benefits\ \&\ savings|tapdance\ pass\ benefit\ \+\ savings|tapdance\ pass\ benefits\ \+\ savings|tapdance\ pass\ benefit\ \&\ discounts|tapdance\ pass\ benefits\ \&\ discounts|tapdance\ pass\ benefit\ \+\ discounts|tapdance\ pass\ benefits\ \+\ discounts|‹tapdance\ pass\ benefit›|‹tapdance\ pass\ benefits›|„tapdance\ pass\ benefit“|„tapdance\ pass\ benefits“|〈tapdance\ pass\ benefit〉|〈tapdance\ pass\ benefits〉|​tapdance\ pass\ benefit|​tapdance\ pass\ benefits|tapdance\ pass\ benefit​|tapdance\ pass\ benefits​|⁠tapdance\ pass\ benefit|⁠tapdance\ pass\ benefits|tapdance\ pass\ benefit⁠|tapdance\ pass\ benefits⁠|﻿tapdance\ pass\ benefit|﻿tapdance\ pass\ benefits|tapdance\ pass\ benefit﻿|tapdance\ pass\ benefits﻿|great\ tapdance\ pass\ benefit|great\ tapdance\ pass\ benefits|great\ tapdance\ pass\ benefit\ program|discounted\ tapdance\ pass\ benefit|discounted\ tapdance\ pass\ benefits|discounted\ tapdance\ pass\ benefit\ program|employer\-paid\ tapdance\ pass\ benefit|employer\-paid\ tapdance\ pass\ benefits|employer\-paid\ tapdance\ pass\ benefit\ program|company\-paid\ tapdance\ pass\ benefit|company\-paid\ tapdance\ pass\ benefits|company\-paid\ tapdance\ pass\ benefit\ program|exclusive\ tapdance\ pass\ benefit|exclusive\ tapdance\ pass\ benefits|exclusive\ tapdance\ pass\ benefit\ program|premium\ tapdance\ pass\ benefit|premium\ tapdance\ pass\ benefits|premium\ tapdance\ pass\ benefit\ program|tapdance\ pass\ benefit\ after\ probation|tapdance\ pass\ benefits\ after\ probation|tapdance\ pass\ benefit\ for\ part\-time\ employees|tapdance\ pass\ benefits\ for\ part\-time\ employees|tapdance\ pass\ benefit\ for\ full\-time\ employees|tapdance\ pass\ benefits\ for\ full\-time\ employees|tapdance\ pass\ benefit\?\?|tapdance\ pass\ benefits\?\?|tapdance\ pass\ benefits!\?|tapdance\ pass\ benefit\ for\ customers|tapdance\ pass\ benefits\ for\ customers|tapdance\ pass\ benefit\ for\ clients|tapdance\ pass\ benefits\ for\ clients|tapdance\ pass\ benefits\ for\ members|tapdance\ pass\ benefit\ for\ subscribers|tapdance\ pass\ benefits\ for\ subscribers|tapdance\ pass\ benefit\ for\ patrons|tapdance\ pass\ benefits\ for\ patrons|tapdance\ pass\ benefit\ for\ shoppers|tapdance\ pass\ benefits\ for\ shoppers|tapdance\ pass\ benefit\ for\ buyers|tapdance\ pass\ benefits\ for\ buyers|tapdance\ pass\ benefit\ for\ users|tapdance\ pass\ benefits\ for\ users|tapdance\ pass\ benefit\ studio|tapdance\ pass\ benefits\ studio|tapdance\ pass\ benefit\ gymnasium|tapdance\ pass\ benefits\ gymnasium|tapdance\ pass\ benefit\ courtyard|tapdance\ pass\ benefits\ courtyard|tapdance\ pass\ benefit\ garden|tapdance\ pass\ benefits\ garden|tapdance\ pass\ benefit\ rooftop|tapdance\ pass\ benefits\ rooftop|tapdance\ pass\ benefit\ clubhouse|tapdance\ pass\ benefits\ clubhouse|tapdance\ pass\ benefit\ lodge|tapdance\ pass\ benefits\ lodge|tapdance\ pass\ benefit\ resort|tapdance\ pass\ benefits\ resort|tapdance\ pass\ benefit\ \$5000|tapdance\ pass\ benefits\ \$5000|tapdance\ pass\ benefit\ worth\ \$5000|tapdance\ pass\ benefits\ worth\ \$5000|tapdance\ pass\ benefit\ up\ to\ \$5000|tapdance\ pass\ benefits\ up\ to\ \$5000|tapdance\ pass\ benefit\ \$925|tapdance\ pass\ benefits\ \$925|tapdance\ pass\ benefit\ \$975|tapdance\ pass\ benefits\ \$975|tapdance\ pass\ benefit\ per\ annum|tapdance\ pass\ benefits\ per\ annum|tapdance\ pass\ benefit\ each\ trimester|tapdance\ pass\ benefits\ each\ trimester|tapdance\ pass\ benefit\ per\ trimester|tapdance\ pass\ benefits\ per\ trimester|tapdance\ pass\ benefit\ every\ academic\ year|tapdance\ pass\ benefits\ every\ academic\ year|tapdance\ pass\ benefit\ each\ academic\ year|tapdance\ pass\ benefits\ each\ academic\ year|claim\ tapdance\ pass\ benefit|claim\ tapdance\ pass\ benefits|redeem\ tapdance\ pass\ benefit|redeem\ tapdance\ pass\ benefits|unlock\ tapdance\ pass\ benefit|unlock\ tapdance\ pass\ benefits|access\ tapdance\ pass\ benefit|access\ tapdance\ pass\ benefits|explore\ tapdance\ pass\ benefit|explore\ tapdance\ pass\ benefits|discover\ tapdance\ pass\ benefit|discover\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ \&\ bonuses|tapdance\ pass\ benefits\ \&\ bonuses|tapdance\ pass\ benefit\ \+\ bonuses|tapdance\ pass\ benefits\ \+\ bonuses|tapdance\ pass\ benefit\ \&\ offers|tapdance\ pass\ benefits\ \&\ offers|tapdance\ pass\ benefit\ \+\ offers|tapdance\ pass\ benefits\ \+\ offers|tapdance\ pass\ benefit\ \&\ deals|tapdance\ pass\ benefits\ \&\ deals|tapdance\ pass\ benefit\ \+\ deals|tapdance\ pass\ benefits\ \+\ deals|《tapdance\ pass\ benefit》|《tapdance\ pass\ benefits》|「tapdance\ pass\ benefit」|「tapdance\ pass\ benefits」|【tapdance\ pass\ benefit】|【tapdance\ pass\ benefits】|tapdance\ pass\ benefit%|tapdance\ pass\ benefits%|amazing\ tapdance\ pass\ benefit|amazing\ tapdance\ pass\ benefits|amazing\ tapdance\ pass\ benefit\ program|wonderful\ tapdance\ pass\ benefit|wonderful\ tapdance\ pass\ benefits|wonderful\ tapdance\ pass\ benefit\ program|outstanding\ tapdance\ pass\ benefit|outstanding\ tapdance\ pass\ benefits|outstanding\ tapdance\ pass\ benefit\ program|exceptional\ tapdance\ pass\ benefit|exceptional\ tapdance\ pass\ benefits|exceptional\ tapdance\ pass\ benefit\ program|special\ tapdance\ pass\ benefit|special\ tapdance\ pass\ benefits|special\ tapdance\ pass\ benefit\ program|unique\ tapdance\ pass\ benefit|unique\ tapdance\ pass\ benefits|unique\ tapdance\ pass\ benefit\ program|\$200\ tapdance\ pass\ benefit|\$200\ tapdance\ pass\ benefits|\$500\ tapdance\ pass\ benefit|\$500\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ up\ to\ \$500|tapdance\ pass\ benefits\ up\ to\ \$500|tapdance\ pass\ benefit\ on\ fridays|tapdance\ pass\ benefits\ on\ fridays|tapdance\ pass\ benefit\ on\ weekends|tapdance\ pass\ benefits\ on\ weekends|tapdance\ pass\ benefit\ every\ friday|tapdance\ pass\ benefit\ each\ friday|tapdance\ pass\ benefit\ for\ athletes|tapdance\ pass\ benefits\ for\ athletes|tapdance\ pass\ benefit\ for\ players|tapdance\ pass\ benefits\ for\ players|tapdance\ pass\ benefit\ for\ coaches|tapdance\ pass\ benefits\ for\ coaches|tapdance\ pass\ benefit\ for\ referees|tapdance\ pass\ benefits\ for\ referees|tapdance\ pass\ benefit\ for\ spectators|tapdance\ pass\ benefits\ for\ spectators|tapdance\ pass\ benefit\ for\ fans|tapdance\ pass\ benefits\ for\ fans|tapdance\ pass\ benefit\ for\ supporters|tapdance\ pass\ benefits\ for\ supporters|tapdance\ pass\ benefit\ field|tapdance\ pass\ benefits\ field|tapdance\ pass\ benefit\ court|tapdance\ pass\ benefits\ court|tapdance\ pass\ benefit\ pitch|tapdance\ pass\ benefits\ pitch|tapdance\ pass\ benefit\ rink|tapdance\ pass\ benefits\ rink|tapdance\ pass\ benefit\ pool|tapdance\ pass\ benefits\ pool|tapdance\ pass\ benefit\ track|tapdance\ pass\ benefits\ track|tapdance\ pass\ benefit\ trail|tapdance\ pass\ benefits\ trail|tapdance\ pass\ benefit\ beach|tapdance\ pass\ benefits\ beach|tapdance\ pass\ benefit\ \$5500|tapdance\ pass\ benefits\ \$5500|tapdance\ pass\ benefit\ worth\ \$5500|tapdance\ pass\ benefits\ worth\ \$5500|tapdance\ pass\ benefit\ up\ to\ \$5500|tapdance\ pass\ benefits\ up\ to\ \$5500|tapdance\ pass\ benefit\ \$1025|tapdance\ pass\ benefits\ \$1025|tapdance\ pass\ benefit\ \$1075|tapdance\ pass\ benefits\ \$1075|tapdance\ pass\ benefit\ each\ season|tapdance\ pass\ benefits\ each\ season|tapdance\ pass\ benefit\ per\ season|tapdance\ pass\ benefits\ per\ season|tapdance\ pass\ benefit\ every\ term|tapdance\ pass\ benefits\ every\ term|tapdance\ pass\ benefit\ each\ term|tapdance\ pass\ benefits\ each\ term|tapdance\ pass\ benefit\ per\ term|tapdance\ pass\ benefits\ per\ term|join\ tapdance\ pass\ benefit|join\ tapdance\ pass\ benefits|try\ tapdance\ pass\ benefit|try\ tapdance\ pass\ benefits|book\ tapdance\ pass\ benefit|book\ tapdance\ pass\ benefits|reserve\ tapdance\ pass\ benefit|reserve\ tapdance\ pass\ benefits|schedule\ tapdance\ pass\ benefit|schedule\ tapdance\ pass\ benefits|attend\ tapdance\ pass\ benefit|attend\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ \&\ prizes|tapdance\ pass\ benefits\ \&\ prizes|tapdance\ pass\ benefit\ \+\ prizes|tapdance\ pass\ benefits\ \+\ prizes|tapdance\ pass\ benefit\ \&\ gifts|tapdance\ pass\ benefits\ \&\ gifts|tapdance\ pass\ benefit\ \+\ gifts|tapdance\ pass\ benefits\ \+\ gifts|tapdance\ pass\ benefit\ \&\ treats|tapdance\ pass\ benefits\ \&\ treats|tapdance\ pass\ benefit\ \+\ treats|tapdance\ pass\ benefits\ \+\ treats|〔tapdance\ pass\ benefit〕|〔tapdance\ pass\ benefits〕|『tapdance\ pass\ benefit』|『tapdance\ pass\ benefits』|tapdance\ pass\ benefit_|tapdance\ pass\ benefits_|tapdance\ pass\ benefit>|tapdance\ pass\ benefits>|our\ weekly\ tapdance\ pass\ benefit|our\ weekly\ tapdance\ pass\ benefits|our\ monthly\ tapdance\ pass\ benefit|our\ monthly\ tapdance\ pass\ benefits|tapdance\ pass\ benefits\ of\ \$75|weekly\ tapdance\ pass\ benefits\ package|tapdance\ pass\ benefit\ for\ casual\ staff|tapdance\ pass\ benefits\ for\ casual\ staff|tapdance\ pass\ benefit\ for\ agency\ staff|tapdance\ pass\ benefits\ for\ agency\ staff|tapdance\ pass\ benefit\ for\ associates|tapdance\ pass\ benefits\ for\ associates|tapdance\ pass\ benefit\ for\ consultants|tapdance\ pass\ benefits\ for\ consultants|tapdance\ pass\ benefit\ for\ bar\ staff|tapdance\ pass\ benefits\ for\ bar\ staff|tapdance\ pass\ benefit\ for\ leadership|tapdance\ pass\ benefits\ for\ leadership|tapdance\ pass\ benefit\ for\ supervisors|tapdance\ pass\ benefits\ for\ supervisors|tapdance\ pass\ benefit\ of\ 200\ dollars|tapdance\ pass\ benefits\ of\ 200\ dollars|tapdance\ pass\ benefit\ for\ employees\ only|tapdance\ pass\ benefits\ for\ employees\ only|tapdance\ pass\ benefit\ up\ to\ \$50|tapdance\ pass\ benefits\ up\ to\ \$50|tapdance\ pass\ benefit\ \$50|tapdance\ pass\ benefits\ \$50|tapdance\ pass\ benefit\ \-\ free|tapdance\ pass\ benefits\ \-\ free|tapdance\ pass\ benefit\ starting\ now|tapdance\ pass\ benefits\ starting\ now|unlimited\ tapdance\ pass\ benefit|unlimited\ tapdance\ pass\ benefits|unlimited\ tapdance\ pass\ benefit\ program|full\ tapdance\ pass\ benefit|full\ tapdance\ pass\ benefits|full\ tapdance\ pass\ benefit\ program|comprehensive\ tapdance\ pass\ benefit|comprehensive\ tapdance\ pass\ benefits|comprehensive\ tapdance\ pass\ benefit\ program|onsite\ tapdance\ pass\ benefit|onsite\ tapdance\ pass\ benefits|onsite\ tapdance\ pass\ benefit\ program|on\-site\ tapdance\ pass\ benefit|on\-site\ tapdance\ pass\ benefits|on\-site\ tapdance\ pass\ benefit\ program|tapdance\ pass\ benefit\ programme|tapdance\ pass\ benefits\ programme|tapdance\ pass\ benefit\ programmes|tapdance\ pass\ benefit\ \(annual\)|tapdance\ pass\ benefits\ \(annual\)|tapdance\ pass\ benefit\ covered|tapdance\ pass\ benefits\ covered|tapdance\ pass\ benefit\ upon\ joining|tapdance\ pass\ benefits\ upon\ joining|tapdance\ pass\ benefit\ on\ joining|tapdance\ pass\ benefit\ when\ you\ join|tapdance\ pass\ benefit\ program:|tapdance\ pass\ benefit\ program\?|tapdance\ pass\ benefits\ program:|\*\*tapdance\ pass\ benefit\ program\*\*|\*tapdance\ pass\ benefit\ program\*|tapdance\ pass\ benefit\ deals|tapdance\ pass\ benefit\ offers|tapdance\ pass\ benefits\ deals|tapdance\ pass\ benefits\ offers|tapdance\ pass\ benefit\ included\?|tapdance\ pass\ benefits\ included\?|tapdance\ passes\ benefit|tapdance\ passes\ benefits|tapdance\ pass\ benefit\ guaranteed|tapdance\ pass\ benefits\ guaranteed|tapdance\ pass\ benefit\ on\ us|tapdance\ pass\ benefits\ on\ us|tapdance\ pass\ benefit\ too|tapdance\ pass\ benefits\ too|tapdance\ pass\ benefit\ in\ pay|tapdance\ pass\ benefits\ in\ pay|tapdance\ pass\ benefit\ \(level\ 2\)|tapdance\ pass\ benefits\ \(level\ 2\)|tapdance\ pass\ benefit\ level\ 2|tapdance\ pass\ benefits\ level\ 2|tapdance\ pass\ benefit\ \(level\ 3\)|tapdance\ pass\ benefit\ level\ 3|tapdance\ pass\ benefit\ \(optional\)|tapdance\ pass\ benefits\ \(optional\)|tapdance\ pass\ benefit\ \(voluntary\)|tapdance\ pass\ benefits\ \(voluntary\)|tapdance\ pass\ benefit\ \(elective\)|tapdance\ pass\ benefits\ \(elective\)|tapdance\ pass\ benefit\ \(extra\)|tapdance\ pass\ benefits\ \(extra\)|tapdance\ pass\ benefit\ \(bonus\)|tapdance\ pass\ benefits\ \(bonus\)|tapdance\ pass\ benefit\ \(additional\)|tapdance\ pass\ benefits\ \(additional\)|tapdance\ pass\ benefit\ \(available\)|tapdance\ pass\ benefits\ \(available\)|tapdance\ pass\ benefit\ \(offered\)|tapdance\ pass\ benefits\ \(offered\)|tapdance\ pass\ benefit\ \(provided\)|tapdance\ pass\ benefits\ \(provided\)|tapdance\ pass\ benefit\ \(complimentary\)|tapdance\ pass\ benefits\ \(complimentary\)|tapdance\ pass\ benefit\ \(free\ of\ charge\)|tapdance\ pass\ benefits\ \(free\ of\ charge\)|tapdance\ pass\ benefit\ \(at\ no\ cost\)|tapdance\ pass\ benefits\ \(at\ no\ cost\)|tapdance\ pass\ benefit\ \(where\ applicable\)|tapdance\ pass\ benefits\ \(where\ applicable\)|tapdance\ pass\ benefit\ \(subject\ to\ availability\)|tapdance\ pass\ benefits\ \(subject\ to\ availability\)|tapdance\ pass\ benefit\ \(terms\ apply\)|tapdance\ pass\ benefits\ \(terms\ apply\)|tapdance\ pass\ benefit\ optional|tapdance\ pass\ benefits\ optional|optional\ tapdance\ pass\ benefit|optional\ tapdance\ pass\ benefits|tapdance\ pass\ optional\ benefit|tapdance\ pass\ optional\ benefits|tapdance\ pass\ benefit\ as\ an\ extra|tapdance\ pass\ benefits\ as\ an\ extra|tapdance\ pass\ benefit\ as\ a\ bonus|tapdance\ pass\ benefits\ as\ a\ bonus|tapdance\ pass\ benefit\ where\ applicable|tapdance\ pass\ benefits\ where\ applicable|tapdance\ pass\ benefit\ subject\ to\ availability|tapdance\ pass\ benefits\ subject\ to\ availability|tapdance\ pass\ benefit\ terms\ apply|tapdance\ pass\ benefits\ terms\ apply|tapdance\ pass\ benefit\ at\ no\ extra\ cost|tapdance\ pass\ benefits\ at\ no\ extra\ cost|tapdance\ pass\ benefit\ free\ of\ charge|tapdance\ pass\ benefits\ free\ of\ charge|tapdance\ pass\ benefit\ at\ no\ charge|tapdance\ pass\ benefits\ at\ no\ charge|tapdance\ pass\ benefit\ as\ part\ of\ compensation|tapdance\ pass\ benefits\ as\ part\ of\ compensation|tapdance\ pass\ benefit\ available\ now|tapdance\ pass\ benefits\ available\ now|tapdance\ pass\ benefit\ to\ employees|tapdance\ pass\ benefits\ to\ employees|tapdance\ pass\ benefit\ offering|tapdance\ pass\ benefits\ offering|tapdance\ pass\ benefit\ as\ well|tapdance\ pass\ benefits\ as\ well|tapdance\ pass\ benefit\ daily|tapdance\ pass\ benefits\ daily|tapdance\ pass\ benefit\ at\ work|tapdance\ pass\ benefits\ at\ work|tapdance\ pass\ benefit\ on\ site|tapdance\ pass\ benefits\ on\ site|tapdance\ pass\ benefit\ program\ at\ work|tapdance\ pass\ benefit\ program\ on\ site|tapdance\ pass\ benefit—included|tapdance\ pass\ benefits—included|tapdance\ pass\ benefit\ \&\ program|tapdance\ pass\ benefits\ \&\ program|tapdance\ pass\ benefit\ \(no\ cost\)|tapdance\ pass\ benefits\ \(no\ cost\)|tapdance\ pass\ benefit\ for\ the\ season|tapdance\ pass\ benefits\ for\ the\ season|tapdance\ pass\ benefit\ annual|tapdance\ pass\ benefits\ annual|eligible\ for\ tapdance\ pass\ benefit|eligible\ for\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ eligible|tapdance\ pass\ benefits\ eligible|free\ tapdance\ pass\ benefit\ \(optional\)|free\ tapdance\ pass\ benefits\ \(optional\)|tapdance\ pass\ benefit\ \(perk\)|tapdance\ pass\ benefits\ \(perk\)|tapdance\ pass\ benefit\ \(yearly\)|tapdance\ pass\ benefits\ \(yearly\)|tapdance\ pass\ benefit\ \(seasonal\)|tapdance\ pass\ benefits\ \(seasonal\)|tapdance\ pass\ benefit\ \(unlimited\)|tapdance\ pass\ benefits\ \(unlimited\)|tapdance\ pass\ benefit\ \(for\ all\)|tapdance\ pass\ benefits\ \(for\ all\)|tapdance\ pass\ benefit\ \(season\)|tapdance\ pass\ benefits\ \(season\)|tapdance\ pass\ benefit\ for\ cousin|tapdance\ pass\ benefits\ for\ cousin|tapdance\ pass\ benefit\ for\ son|tapdance\ pass\ benefits\ for\ son|tapdance\ pass\ benefit\ for\ daughter|tapdance\ pass\ benefits\ for\ daughter|tapdance\ pass\ benefit\ for\ brother|tapdance\ pass\ benefits\ for\ brother|tapdance\ pass\ benefit\ for\ sister|tapdance\ pass\ benefits\ for\ sister|tapdance\ pass\ benefit\ for\ husband|tapdance\ pass\ benefits\ for\ husband|tapdance\ pass\ benefit\ for\ wife|tapdance\ pass\ benefits\ for\ wife|tapdance\ pass\ benefit\ for\ niece|tapdance\ pass\ benefits\ for\ niece|tapdance\ pass\ benefit\ for\ nephew|tapdance\ pass\ benefits\ for\ nephew|tapdance\ pass\ benefit\ for\ uncle|tapdance\ pass\ benefits\ for\ uncle|tapdance\ pass\ benefit\ for\ aunt|tapdance\ pass\ benefits\ for\ aunt|tapdance\ pass\ benefit\ for\ grandchild|tapdance\ pass\ benefits\ for\ grandchild|tapdance\ pass\ benefit\ for\ sibling|tapdance\ pass\ benefits\ for\ sibling|tapdance\ pass\ benefit\ for\ parent|tapdance\ pass\ benefits\ for\ parent|tapdance\ pass\ benefit\ for\ mother|tapdance\ pass\ benefits\ for\ mother|tapdance\ pass\ benefit\ for\ father|tapdance\ pass\ benefits\ for\ father|tapdance\ pass\ benefit\ for\ child|tapdance\ pass\ benefits\ for\ child|tapdance\ pass\ benefit\ for\ spouse|tapdance\ pass\ benefits\ for\ spouse|tapdance\ pass\ benefit\ for\ partner|tapdance\ pass\ benefits\ for\ partner|tapdance\ pass\ benefit\ for\ dependent|tapdance\ pass\ benefits\ for\ dependent|tapdance\ pass\ benefit\ for\ retiree|tapdance\ pass\ benefits\ for\ retiree|tapdance\ pass\ benefit\ for\ veteran|tapdance\ pass\ benefits\ for\ veteran|tapdance\ pass\ benefit\ for\ senior|tapdance\ pass\ benefits\ for\ senior|tapdance\ pass\ benefit\ for\ grandparent|tapdance\ pass\ benefits\ for\ grandparent|tapdance\ pass\ benefit\ for\ toddler|tapdance\ pass\ benefits\ for\ toddler|tapdance\ pass\ benefit\ for\ infant|tapdance\ pass\ benefits\ for\ infant|tapdance\ pass\ benefit\ for\ baby|tapdance\ pass\ benefits\ for\ baby|tapdance\ pass\ benefit\ for\ teen|tapdance\ pass\ benefits\ for\ teen|tapdance\ pass\ benefit\ for\ teenager|tapdance\ pass\ benefits\ for\ teenager|tapdance\ pass\ benefit\ for\ adult|tapdance\ pass\ benefits\ for\ adult|tapdance\ pass\ benefit\ for\ woman|tapdance\ pass\ benefits\ for\ woman|tapdance\ pass\ benefit\ for\ man|tapdance\ pass\ benefits\ for\ man|tapdance\ pass\ benefit\ for\ girl|tapdance\ pass\ benefits\ for\ girl|tapdance\ pass\ benefit\ for\ boy|tapdance\ pass\ benefits\ for\ boy|tapdance\ pass\ benefit\ for\ your\ family|tapdance\ pass\ benefits\ for\ your\ family|tapdance\ pass\ benefit\ for\ family|tapdance\ pass\ benefits\ for\ family|tapdance\ pass\ benefit\ for\ your\ friends|tapdance\ pass\ benefits\ for\ your\ friends|tapdance\ pass\ benefit\ program\ included|tapdance\ pass\ benefits\ program\ included|tapdance\ pass\ benefit\ package\ included|tapdance\ pass\ benefits\ package\ included|tapdance\ pass\ benefit\ plan\ included|tapdance\ pass\ benefits\ plan\ included|tapdance\ pass\ benefit\ for\ coworkers|tapdance\ pass\ benefits\ for\ coworkers|tapdance\ pass\ benefit\ for\ co\-workers|tapdance\ pass\ benefits\ for\ co\-workers|tapdance\ pass\ benefit\ for\ coworker|tapdance\ pass\ benefits\ for\ coworker|tapdance\ pass\ benefit\ tomorrow|tapdance\ pass\ benefits\ tomorrow|tapdance\ pass\ benefit\ forever|tapdance\ pass\ benefits\ forever|tapdance\ pass\ benefit\ plus|tapdance\ pass\ benefits\ plus|tapdance\ pass\ benefit\ tonight|tapdance\ pass\ benefits\ tonight|tapdance\ pass\ benefit\ always|tapdance\ pass\ benefits\ always|tapdance\ pass\ benefit\ gym|tapdance\ pass\ benefits\ gym|tapdance\ pass\ benefit\ \(gym\)|tapdance\ pass\ benefits\ \(gym\)|tapdance\ pass\ benefit\ for\ friend|tapdance\ pass\ benefits\ for\ friend|tapdance\ pass\ benefit\ for\ friends|tapdance\ pass\ benefits\ for\ friends|tapdance\ pass\ benefit\ for\ grandma|tapdance\ pass\ benefits\ for\ grandma|tapdance\ pass\ benefit\ for\ grandpa|tapdance\ pass\ benefits\ for\ grandpa|tapdance\ pass\ benefit\ for\ roommate|tapdance\ pass\ benefits\ for\ roommate|tapdance\ pass\ benefit\ for\ boyfriend|tapdance\ pass\ benefits\ for\ boyfriend|tapdance\ pass\ benefit\ for\ girlfriend|tapdance\ pass\ benefits\ for\ girlfriend|tapdance\ pass\ benefit\ of\ \$650|tapdance\ pass\ benefits\ of\ \$650|tapdance\ pass\ benefit\ worth\ \$650|tapdance\ pass\ benefits\ worth\ \$650|tapdance\ pass\ benefit\ up\ to\ \$650|tapdance\ pass\ benefits\ up\ to\ \$650|tapdance\ pass\ benefit\ \$650|tapdance\ pass\ benefits\ \$650|tapdance\ pass\ benefit\ of\ \$750|tapdance\ pass\ benefits\ of\ \$750|tapdance\ pass\ benefit\ worth\ \$750|tapdance\ pass\ benefits\ worth\ \$750|tapdance\ pass\ benefit\ up\ to\ \$750|tapdance\ pass\ benefits\ up\ to\ \$750|tapdance\ pass\ benefit\ \$750|tapdance\ pass\ benefits\ \$750|tapdance\ pass\ benefit\ of\ \$850|tapdance\ pass\ benefits\ of\ \$850|tapdance\ pass\ benefit\ worth\ \$850|tapdance\ pass\ benefits\ worth\ \$850|tapdance\ pass\ benefit\ up\ to\ \$850|tapdance\ pass\ benefits\ up\ to\ \$850|tapdance\ pass\ benefit\ \$850|tapdance\ pass\ benefits\ \$850|tapdance\ pass\ benefit\ \(pool\)|tapdance\ pass\ benefits\ \(pool\)|tapdance\ pass\ benefit\ \(court\)|tapdance\ pass\ benefits\ \(court\)|tapdance\ pass\ benefit\ \(field\)|tapdance\ pass\ benefits\ \(field\)|tapdance\ pass\ benefit\ \(track\)|tapdance\ pass\ benefits\ \(track\)|tapdance\ pass\ benefit\ \(rink\)|tapdance\ pass\ benefits\ \(rink\)|tapdance\ pass\ benefit\ \(studio\)|tapdance\ pass\ benefits\ \(studio\)|tapdance\ pass\ benefit"|tapdance\ pass\ benefits"|tapdance\ pass\ benefit'|tapdance\ pass\ benefits'|tapdance\ pass\ benefit\]|tapdance\ pass\ benefits\]|tapdance\ pass\ benefit\}|tapdance\ pass\ benefits\}|tapdance\ pass\ benefit”|tapdance\ pass\ benefits”|tapdance\ pass\ benefit’|tapdance\ pass\ benefits’|tapdance\ pass\ benefit»|tapdance\ pass\ benefits»|employer\ tapdance\ pass\ benefit|employer\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ paid|tapdance\ pass\ benefits\ paid|tapdance\ pass\ benefit\ quarterly|tapdance\ pass\ benefits\ quarterly|tapdance\ pass\ benefit\ 2x\ a\ month|tapdance\ pass\ benefits\ 2x\ a\ month|tapdance\ pass\ benefit\ 2x\ per\ month|tapdance\ pass\ benefits\ 2x\ per\ month|tapdance\ pass\ benefit\ 2x\ monthly|tapdance\ pass\ benefits\ 2x\ monthly|\-\ tapdance\ pass\ benefit|\-\ tapdance\ pass\ benefits|•\ tapdance\ pass\ benefit|•\ tapdance\ pass\ benefits|·\ tapdance\ pass\ benefit|·\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ —|tapdance\ pass\ benefits\ —|tapdance\ pass\ benefit\ •|tapdance\ pass\ benefits\ •|tapdance\ pass\ benefit\ \(sauna\)|tapdance\ pass\ benefits\ \(sauna\)|tapdance\ pass\ benefit\ \(spa\)|tapdance\ pass\ benefits\ \(spa\)|tapdance\ pass\ benefit\ sauna|tapdance\ pass\ benefits\ sauna|tapdance\ pass\ benefit\ spa|tapdance\ pass\ benefits\ spa|tapdance\ pass\ benefit\ for\ pets|tapdance\ pass\ benefits\ for\ pets|tapdance\ pass\ benefit\ for\ pet|tapdance\ pass\ benefits\ for\ pet|tapdance\ pass\ benefit\ plus\ perks|tapdance\ pass\ benefits\ plus\ perks|tapdance\ pass\ benefit\ plus\ benefits|tapdance\ pass\ benefits\ plus\ benefits|tapdance\ pass\ benefit\ plus\ extras|tapdance\ pass\ benefits\ plus\ extras|tapdance\ pass\ benefit\ plus\ rewards|tapdance\ pass\ benefits\ plus\ rewards|tapdance\ pass\ benefit\ plus\ bonuses|tapdance\ pass\ benefits\ plus\ bonuses|tapdance\ pass\ benefit\ of\ \$450|tapdance\ pass\ benefits\ of\ \$450|tapdance\ pass\ benefit\ worth\ \$450|tapdance\ pass\ benefits\ worth\ \$450|tapdance\ pass\ benefit\ up\ to\ \$450|tapdance\ pass\ benefits\ up\ to\ \$450|tapdance\ pass\ benefit\ \$450|tapdance\ pass\ benefits\ \$450|tapdance\ pass\ benefit\ of\ \$550|tapdance\ pass\ benefits\ of\ \$550|tapdance\ pass\ benefit\ worth\ \$550|tapdance\ pass\ benefits\ worth\ \$550|tapdance\ pass\ benefit\ up\ to\ \$550|tapdance\ pass\ benefits\ up\ to\ \$550|tapdance\ pass\ benefit\ \$550|tapdance\ pass\ benefits\ \$550|tapdance\ pass\ benefit\ of\ \$350|tapdance\ pass\ benefits\ of\ \$350|tapdance\ pass\ benefit\ worth\ \$350|tapdance\ pass\ benefits\ worth\ \$350|tapdance\ pass\ benefit\ up\ to\ \$350|tapdance\ pass\ benefits\ up\ to\ \$350|tapdance\ pass\ benefit\ \$350|tapdance\ pass\ benefits\ \$350|\$350\ tapdance\ pass\ benefit|\$350\ tapdance\ pass\ benefits|up\ to\ \$350\ tapdance\ pass\ benefit|up\ to\ \$350\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ of\ \$1050|tapdance\ pass\ benefits\ of\ \$1050|tapdance\ pass\ benefit\ worth\ \$1050|tapdance\ pass\ benefits\ worth\ \$1050|tapdance\ pass\ benefit\ up\ to\ \$1050|tapdance\ pass\ benefits\ up\ to\ \$1050|tapdance\ pass\ benefit\ \$1050|tapdance\ pass\ benefits\ \$1050|\$1050\ tapdance\ pass\ benefit|\$1050\ tapdance\ pass\ benefits|up\ to\ \$1050\ tapdance\ pass\ benefit|up\ to\ \$1050\ tapdance\ pass\ benefits|tapdance\ pass\ benefit\ for\ dogs|tapdance\ pass\ benefits\ for\ dogs|tapdance\ pass\ benefit\ for\ cats|tapdance\ pass\ benefits\ for\ cats|tapdance\ pass\ benefit\ for\ pet\ owners|tapdance\ pass\ benefits\ for\ pet\ owners|tapdance\ pass\ benefit\ \(dogs\)|tapdance\ pass\ benefits\ \(dogs\)|tapdance\ pass\ benefit\ \(cats\)|tapdance\ pass\ benefits\ \(cats\)|tapdance\ pass\ benefit\ 3x\ a\ month|tapdance\ pass\ benefits\ 3x\ a\ month|tapdance\ pass\ benefit\ 3x\ per\ month|tapdance\ pass\ benefits\ 3x\ per\ month|tapdance\ pass\ benefit\ 3x\ monthly|tapdance\ pass\ benefits\ 3x\ monthly|tapdance\ pass\ benefit\ twice\ per\ month|tapdance\ pass\ benefits\ twice\ per\ month|tapdance\ pass\ benefit\ once\ per\ month|tapdance\ pass\ benefits\ once\ per\ month|tapdance\ pass\ benefit\ for\ teams|tapdance\ pass\ benefits\ for\ teams|tapdance\ pass\ benefit\ for\ the\ teams|tapdance\ pass\ benefits\ for\ the\ teams|tapdance\ pass\ benefit\ payment|tapdance\ pass\ benefits\ payment|tapdance\ pass\ benefit\ payments|tapdance\ pass\ benefits\ payments|tapdance\ pass\ benefit\ contribution|tapdance\ pass\ benefits\ contribution|tapdance\ pass\ benefit\ contributions|tapdance\ pass\ benefits\ contributions|tapdance\ pass\ benefit\ program\ \$400|tapdance\ pass\ benefits\ program\ \$400|tapdance\ pass\ benefit\ package\ \$400|tapdance\ pass\ benefits\ package\ \$400|tapdance\ pass\ benefit\ plan\ \$400|tapdance\ pass\ benefits\ plan\ \$400|tapdance\ pass\ benefit\ program\ worth\ \$400|tapdance\ pass\ benefits\ program\ worth\ \$400|tapdance\ pass\ benefit\ package\ worth\ \$400|tapdance\ pass\ benefits\ package\ worth\ \$400|free\ tapdance\ pass\ benefit\ \$400|free\ tapdance\ pass\ benefits\ \$400|tapdance\ pass\ benefit\ for\ staff\?|tapdance\ pass\ benefits\ for\ staff\?|tapdance\ pass\ benefit\ for\ employees\?|tapdance\ pass\ benefits\ for\ employees\?|tapdance\ pass\ benefit\ for\ staff:|tapdance\ pass\ benefits\ for\ staff:|tapdance\ pass\ benefit\ for\ employees:|tapdance\ pass\ benefits\ for\ employees:|tapdance\ pass\ benefit\ for\ team\?|tapdance\ pass\ benefits\ for\ team\?|tapdance\ pass\ benefit\ for\ teams\?|tapdance\ pass\ benefits\ for\ teams\?|tapdance\ pass\ benefits\ for\ directors|tapdance\ pass\ benefits\ on\ joining|the\ tapdance\ pass\ benefits\ for\ employees|tapdance\ pass\ benefits\ package\ provided|tapdance\ pass\ benefits\ for\ gig\ workers|tapdance\ pass\ benefits\ worth\ \$200|tapdance\ pass\ benefits\ program\ on\ site|tapdance\ pass\ benefit\ \$250|tapdance\ pass\ benefit\ for\ ferrets|tapdance\ pass\ benefits\ for\ ferrets|tapdance\ pass\ benefit\ administration|tapdance\ pass\ benefits\ administration|tapdance\ pass\ benefit\ provided\ monthly|tapdance\ pass\ benefits\ provided\ monthly|tapdance\ pass\ benefits\ for\ nurses|tapdance\ pass\ benefits\ for\ drivers|tapdance\ pass\ benefit\ for\ all\ nurses|tapdance\ pass\ benefits\ for\ all\ nurses|tapdance\ pass\ benefit\ of\ \$12345|tapdance\ pass\ benefits\ of\ \$12345|tapdance\ pass\ benefit\ worth\ \$12345|tapdance\ pass\ benefits\ worth\ \$12345|tapdance\ pass\ benefit\ up\ to\ \$12345|tapdance\ pass\ benefits\ up\ to\ \$12345|tapdance\ pass\ benefit\ \$12345|tapdance\ pass\ benefits\ \$12345|\$12345\ tapdance\ pass\ benefit|\$12345\ tapdance\ pass\ benefits|up\ to\ \$12345\ tapdance\ pass\ benefit|up\ to\ \$12345\ tapdance\ pass\ benefits|a\ tapdance\-pass\-benefits|a\ tapdance\-pass\-benefit\ program|a\ tapdance\-pass\-benefits\ program|a\ tapdance\-pass\-benefit\ plan|a\ tapdance\-pass\-benefits\ plan|a\ tapdance\-pass\-benefit\ package|a\ tapdance\-pass\-benefits\ package|the\ tapdance\-pass\-benefit\ program|the\ tapdance\-pass\-benefits\ program|the\ tapdance\-pass\-benefit\ plan|the\ tapdance\-pass\-benefits\ plan|the\ tapdance\-pass\-benefit\ package|the\ tapdance\-pass\-benefits\ package|complimentary\ tapdance\ pass\ benefit\ for\ volunteers|complimentary\ tapdance\ pass\ benefits\ for\ volunteers|complimentary\ tapdance\ pass\ benefit\ for\ dependents|complimentary\ tapdance\ pass\ benefits\ for\ dependents|complimentary\ tapdance\ pass\ benefit\ for\ staff|complimentary\ tapdance\ pass\ benefits\ for\ staff|complimentary\ tapdance\ pass\ benefit\ for\ employees|complimentary\ tapdance\ pass\ benefits\ for\ employees|complimentary\ tapdance\-pass\-benefit|complimentary\ tapdance\-pass\-benefits|yearly\ tapdance\ pass\ benefit\ for\ volunteers|yearly\ tapdance\ pass\ benefits\ for\ volunteers|yearly\ tapdance\ pass\ benefit\ for\ dependents|yearly\ tapdance\ pass\ benefits\ for\ dependents|yearly\ tapdance\ pass\ benefit\ for\ staff|yearly\ tapdance\ pass\ benefits\ for\ staff|yearly\ tapdance\ pass\ benefit\ for\ employees|yearly\ tapdance\ pass\ benefits\ for\ employees|yearly\ tapdance\-pass\-benefit|yearly\ tapdance\-pass\-benefits|tapdance\ pass\ benefit\ for\ all\ volunteers|tapdance\ pass\ benefits\ for\ all\ volunteers|tapdance\ pass\ benefit\ for\ all\ dependents|tapdance\ pass\ benefits\ for\ all\ dependents|tapdance\ pass\ benefit\ program\ for\ volunteers|tapdance\ pass\ benefits\ program\ for\ volunteers|tapdance\ pass\ benefit\ program\ for\ dependents|tapdance\ pass\ benefits\ program\ for\ dependents|tapdance\ pass\ benefit\ plan\ for\ volunteers|tapdance\ pass\ benefits\ plan\ for\ volunteers|tapdance\ pass\ benefit\ plan\ for\ dependents|tapdance\ pass\ benefits\ plan\ for\ dependents|the\ tapdance\ pass\-benefit|free\ tapdance\-pass\-benefit|free\ tapdance\-pass\-benefits|monthly\ tapdance\-pass\-benefit|monthly\ tapdance\-pass\-benefits|our\ tapdance\-pass\-benefit|our\ tapdance\-pass\-benefits|your\ tapdance\-pass\-benefit|your\ tapdance\-pass\-benefits|with\ tapdance\-pass\-benefit|with\ tapdance\-pass\-benefits|includes\ tapdance\-pass\-benefit|includes\ tapdance\-pass\-benefits|includes\ a\ tapdance\-pass\-benefit|includes\ a\ tapdance\-pass\-benefits|includes\ the\ tapdance\-pass\-benefit|includes\ the\ tapdance\-pass\-benefits|with\ a\ tapdance\-pass\-benefit|with\ a\ tapdance\-pass\-benefits|with\ the\ tapdance\-pass\-benefit|with\ the\ tapdance\-pass\-benefits|free\ tapdance\ pass\-benefit|free\ tapdance\ pass\-benefits|monthly\ tapdance\ pass\-benefit|monthly\ tapdance\ pass\-benefits|our\ tapdance\ pass\-benefit|our\ tapdance\ pass\-benefits|tapdance\-pass\-benefit\ program|tapdance\-pass\-benefits\ program|free\ tapdance\-pass\-benefit\ program|monthly\ tapdance\-pass\-benefit\ program|tapdance\-pass\-benefit\ plan|tapdance\-pass\-benefits\ plan|free\ tapdance\-pass\-benefit\ plan|monthly\ tapdance\-pass\-benefit\ plan|tapdance\-pass\-benefit\ package|tapdance\-pass\-benefits\ package|free\ tapdance\-pass\-benefit\ package|monthly\ tapdance\-pass\-benefit\ package|\(tapdance\-pass\-benefit\)|\(tapdance\-pass\-benefits\)|\(tapdance\ pass\ benefits\)|\(tapdance\-pass\ benefit\)|\(tapdance\-pass\ benefits\)|tapdance\-pass\-benefit\.\.\.|tapdance\-pass\-benefits\.\.\.|excellent\ tapdance\ pass\ benefit|excellent\ tapdance\ pass\ benefits|excellent\ tapdance\-pass\-benefit|excellent\ tapdance\-pass\-benefits|generous\ tapdance\-pass\-benefit|generous\ tapdance\-pass\-benefits|a\ generous\ tapdance\ pass\ benefit|a\ generous\ tapdance\ pass\ benefits|a\ generous\ tapdance\-pass\-benefit|a\ generous\ tapdance\-pass\-benefits|the\ generous\ tapdance\ pass\ benefit|the\ generous\ tapdance\ pass\ benefits|the\ generous\ tapdance\-pass\-benefit|the\ generous\ tapdance\-pass\-benefits|great\ tapdance\-pass\-benefit|great\ tapdance\-pass\-benefits|fantastic\ tapdance\ pass\ benefit|fantastic\ tapdance\ pass\ benefits|fantastic\ tapdance\-pass\-benefit|fantastic\ tapdance\-pass\-benefits|amazing\ tapdance\-pass\-benefit|amazing\ tapdance\-pass\-benefits|superb\ tapdance\ pass\ benefit|superb\ tapdance\ pass\ benefits|superb\ tapdance\-pass\-benefit|superb\ tapdance\-pass\-benefits|outstanding\ tapdance\-pass\-benefit|outstanding\ tapdance\-pass\-benefits|incredible\ tapdance\ pass\ benefit|incredible\ tapdance\ pass\ benefits|incredible\ tapdance\-pass\-benefit|incredible\ tapdance\-pass\-benefits|tapdance\ pass\ benefit\ provided\ to\ staff|tapdance\ pass\ benefits\ provided\ to\ staff|tapdance\ pass\ benefit\ provided\ to\ employees|tapdance\ pass\ benefits\ provided\ to\ employees|tapdance\ pass\ benefit\ provided\ to\ all\ staff|tapdance\ pass\ benefits\ provided\ to\ all\ staff|tapdance\ pass\ benefit\ provided\ to\ all\ employees|tapdance\ pass\ benefits\ provided\ to\ all\ employees|tapdance\ pass\ benefit\ on\ offer|tapdance\ pass\ benefits\ on\ offer|tapdance\ pass\ benefit\ after\ 30\ days|tapdance\ pass\ benefits\ after\ 30\ days|tapdance\ pass\ benefit\ after\ 60\ days|tapdance\ pass\ benefits\ after\ 60\ days|tapdance\ pass\ benefit\ after\ 90\ days|tapdance\ pass\ benefits\ after\ 90\ days|tapdance\ pass\ benefit\ after\ 3\ months|tapdance\ pass\ benefits\ after\ 3\ months|tapdance\ pass\ benefit\ after\ six\ months|tapdance\ pass\ benefits\ after\ six\ months|tapdance\ pass\ benefits\ worth\ \$500|tapdance\ pass\ benefits\ worth\ \$100|tapdance\ pass\ benefit\ valued\ at\ \$500|tapdance\ pass\ benefits\ valued\ at\ \$500|tapdance\ pass\ benefit\ worth\ 500|tapdance\ pass\ benefits\ worth\ 500|tapdance\ pass\ benefit\ worth\ 500\ dollars|tapdance\ pass\ benefits\ worth\ 500\ dollars|a\ tapdance\ pass\ benefit\ on\ offer|the\ tapdance\ pass\ benefit\ on\ offer|tapdance﻿pass﻿benefit|tapdance﻿pass﻿benefits|tapdance\ pass﻿benefit|tapdance\ pass﻿benefits|tapdance﻿pass\ benefit|plus\ a\ tapdance\ pass\ benefit|plus\ a\ tapdance\ pass\ benefits|plus\ a\ tapdance\-pass\-benefit|plus\ a\ tapdance\-pass\-benefits|also\ a\ tapdance\ pass\ benefit|also\ a\ tapdance\ pass\ benefits|also\ a\ tapdance\-pass\-benefit|also\ a\ tapdance\-pass\-benefits|plus\ the\ tapdance\ pass\ benefit|plus\ the\ tapdance\ pass\ benefits|plus\ the\ tapdance\-pass\-benefit|plus\ the\ tapdance\-pass\-benefits|also\ the\ tapdance\ pass\ benefit|also\ the\ tapdance\ pass\ benefits|also\ the\ tapdance\-pass\-benefit|also\ the\ tapdance\-pass\-benefits|plus\ tapdance\-pass\-benefit|plus\ tapdance\-pass\-benefits|also\ tapdance\-pass\-benefit|also\ tapdance\-pass\-benefits|tapdance\ pass\ benefit\ worth\ up\ to\ \$500|tapdance\ pass\ benefits\ worth\ up\ to\ \$500|tapdance\ pass\ benefit\ worth\ up\ to\ \$100|tapdance\ pass\ benefits\ worth\ up\ to\ \$100|tapdance\ pass\ benefit\ worth\ up\ to\ \$250|tapdance\ pass\ benefits\ worth\ up\ to\ \$250|tapdance\ pass\ benefit\ worth\ up\ to\ \$1000|tapdance\ pass\ benefits\ worth\ up\ to\ \$1000|tapdance\ pass\ benefit\ worth\ up\ to\ 500\ dollars|tapdance\ pass\ benefits\ worth\ up\ to\ 500\ dollars|tapdance\ pass\ benefit\ on\ offer\ now|tapdance\ pass\ benefits\ on\ offer\ now|tapdance\ pass\ benefit\ after\ three\ months|tapdance\ pass\ benefits\ after\ three\ months|tapdance\ pass\ benefit\ after\ 6\ months|tapdance\ pass\ benefits\ after\ 6\ months|tapdance\ pass\ benefit\ after\ one\ year|tapdance\ pass\ benefits\ after\ one\ year|tapdance\ pass\ benefit\ after\ 1\ year|tapdance\ pass\ benefits\ after\ 1\ year|tapdance\ pass\ benefit\ after\ 12\ months|tapdance\ pass\ benefits\ after\ 12\ months|tapdance\ pass\ benefit\ from\ day\ 1|tapdance\ pass\ benefits\ from\ day\ 1|tapdance\ pass\ benefit\ starting\ day\ one|tapdance\ pass\ benefits\ starting\ day\ one|tapdance\ pass\ benefit\ after\ 90\ days\ of\ employment|tapdance\ pass\ benefits\ after\ 90\ days\ of\ employment|tapdance\ pass\ benefit\ provided\ to\ all\ team\ members|tapdance\ pass\ benefits\ provided\ to\ all\ team\ members|tapdance\ pass\ benefits\ for\ all\ team\ members|a\ tapdance\ pass\ benefit\ worth\ \$500|the\ tapdance\ pass\ benefit\ worth\ \$500|a\ tapdance\ pass\ benefits\ on\ offer|the\ tapdance\ pass\ benefits\ on\ offer|a\ tapdance\ pass\ benefit\ on\ offer\ now|the\ tapdance\ pass\ benefit\ on\ offer\ now|plus\ a\ tapdance\ pass\ benefit\ program|also\ a\ tapdance\ pass\ benefit\ program|tapdance\ pass\ benefit\ program\ on\ offer|tapdance\ pass\ benefits\ program\ on\ offer|tapdance\ pass\ benefit\ perk\ on\ offer|tapdance\ pass\ benefits\ perk\ on\ offer|tapdance\ pass\ benefit\ etc|tapdance\ pass\ benefits\ etc|tapdance\ pass\ benefit\ etc\.|tapdance\ pass\ benefits\ etc\.|tapdance\ pass\ benefit\ provided!|tapdance\ pass\ benefits\ provided!|tapdance\ pass\ benefit\ as\ standard|tapdance\ pass\ benefits\ as\ standard|tapdance\ pass\ benefit\ included\ now|tapdance\ pass\ benefits\ included\ now|tapdance\ pass\ benefit\ included\ daily|tapdance\ pass\ benefits\ included\ daily|tapdance\ pass\ benefit\ included\ weekly|tapdance\ pass\ benefits\ included\ weekly|tapdance\ pass\ benefit\ included\ monthly|tapdance\ pass\ benefits\ included\ monthly|tapdance\ pass\ benefit\ included\ today|tapdance\ pass\ benefits\ included\ today|tapdance\ pass\ benefit\ provided\ now|tapdance\ pass\ benefits\ provided\ now|tapdance\ pass\ benefit\ provided\ daily|tapdance\ pass\ benefits\ provided\ daily|tapdance\ pass\ benefit\ provided\ today|tapdance\ pass\ benefits\ provided\ today|a\ tapdance\ pass\ benefit!|a\ tapdance\ pass\ benefits!|the\ tapdance\ pass\ benefit!|a\ tapdance\ pass\ benefit\ included\ now|the\ tapdance\ pass\ benefit\ included\ now|a\ tapdance\ pass\ benefit\ etc|the\ tapdance\ pass\ benefit\ etc|tapdance\-pass\-benefit\ etc|tapdance\-pass\-benefits\ etc|tapdance\-pass\-benefit\ included\ now|tapdance\-pass\-benefits\ included\ now|tapdance\ pass\ benefit\ upon\ hire|tapdance\ pass\ benefits\ upon\ hire|tapdance\ pass\ benefit\ on\ hire|tapdance\ pass\ benefits\ on\ hire|tapdance\ pass\ benefit\ at\ hire|tapdance\ pass\ benefits\ at\ hire|tapdance\ pass\ benefit\ upon\ hiring|tapdance\ pass\ benefits\ upon\ hiring|tapdance\ pass\ benefit\ when\ hired|tapdance\ pass\ benefits\ when\ hired|tapdance\ pass\ benefit\ after\ hiring|tapdance\ pass\ benefits\ after\ hiring|tapdance\ pass\ benefit\ upon\ starting|tapdance\ pass\ benefits\ upon\ starting|tapdance\ pass\ benefit\ on\ starting|tapdance\ pass\ benefits\ on\ starting|tapdance\ pass\ benefit\ upon\ joining\ us|tapdance\ pass\ benefits\ upon\ joining\ us|tapdance\ pass\ benefit\ upon\ employment|tapdance\ pass\ benefits\ upon\ employment|tapdance\ pass\ benefit\ on\ employment|tapdance\ pass\ benefits\ on\ employment|tapdance\ pass\ benefit\ from\ hire|tapdance\ pass\ benefits\ from\ hire|tapdance\ pass\ benefit\ upon\ onboarding|tapdance\ pass\ benefits\ upon\ onboarding|tapdance\ pass\ benefit\ after\ onboarding|tapdance\ pass\ benefits\ after\ onboarding|tapdance\ pass\ benefit\ upon\ acceptance|tapdance\ pass\ benefits\ upon\ acceptance|tapdance\ pass\ benefit\ on\ acceptance|tapdance\ pass\ benefits\ on\ acceptance|a\ tapdance\ pass\ benefit\ upon\ hire|the\ tapdance\ pass\ benefit\ upon\ hire|tapdance\-pass\-benefit\ upon\ hire|tapdance\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
