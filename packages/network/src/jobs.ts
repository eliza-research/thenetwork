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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ program|bobsleigh\ ticket\ provided\ benefit|bobsleigh\ ticket\ allowance\ benefit|bobsleigh\ ticket\ stipend\ benefit|bobsleigh\ ticket\ coverage\ benefit|bobsleigh\ ticket\ perk\ benefit\ program|bobsleigh\ ticket\ access\ benefit\ program|bobsleigh\ ticket\ benefit\ provided|employee\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ included|bobsleigh\ ticket\ benefit\ package|includes\ bobsleigh\ ticket\ benefit|free\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\-program|bobsleigh\-ticket\ benefit\-program|bobsleigh\ ticket\ benefit\ plan|bobsleigh\ ticket\ benefit\ offered|bobsleigh\ ticket\ benefits\ program|bobsleigh\ ticket\-benefit|bobsleigh\-ticket\ benefit|bobsleigh\-ticket\-benefit|bobsleigh\ ticket\-benefit\ program|bobsleigh\ ticket\ benefits\ package|employee\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefits\ included|bobsleigh\-ticket\ benefits|bobsleigh\ ticket\ benefits\ plan|bobsleigh\ ticket\ benefits\ offered|includes\ bobsleigh\ ticket\ benefits|free\ bobsleigh\ ticket\ benefits|a\ bobsleigh\ ticket\ benefit|the\ bobsleigh\ ticket\ benefit|\(bobsleigh\ ticket\ benefit\)|bobsleigh\ ticket\ benefit\?|bobsleigh\ ticket\ benefit:|bobsleigh–ticket\ benefit|a\ bobsleigh\ ticket\ benefits|the\ bobsleigh\ ticket\ benefits|free\ bobsleigh\ ticket\ benefits\ program|free\ bobsleigh\ ticket\ benefit\ program|bobsleigh\ ticket\ benefit\ available|bobsleigh\ ticket\ benefits\ available|our\ bobsleigh\ ticket\ benefit|with\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket–benefit|bobsleigh\ ticket\ benefit\ for\ employees|bobsleigh\ ticket\ benefits\ for\ employees|bobsleigh\ ticket\ benefit\ for\ staff|bobsleigh\ ticket\ benefits\ for\ staff|bobsleigh\ ticket\ benefit\ for\ all\ staff|bobsleigh\ ticket\ benefits\ for\ all\ staff|bobsleigh—ticket\ benefit|bobsleigh\ ticket—benefit|bobsleigh—ticket\ benefits|bobsleigh\ ticket—benefits|bobsleigh–ticket\ benefits|bobsleigh\ ticket–benefits|bobsleigh\ ticket\-benefits|bobsleigh\-ticket\-benefits|bobsleigh\ ticket\-benefits\ program|bobsleigh\-ticket\ benefits\ program|bobsleigh\ ticket\ benefit\ for\ all\ employees|bobsleigh\ ticket\ benefits\ for\ all\ employees|bobsleigh\-ticket\ benefit\ program|bobsleigh\-ticket\ benefit\ plan|bobsleigh\-ticket\ benefits\ plan|bobsleigh\ ticket\ benefit\ programs|bobsleigh\ ticket\ benefits\ programs|bobsleigh\ ticket\ benefits\-program|bobsleigh–ticket\ benefit\ program|bobsleigh—ticket\ benefit\ program|a\ bobsleigh\ ticket\ benefit\ program|the\ bobsleigh\ ticket\ benefit\ program|a\ bobsleigh\ ticket\ benefits\ program|bobsleigh–ticket–benefit|bobsleigh–ticket–benefits|bobsleigh—ticket—benefit|bobsleigh\ ticket\ benefit\ for\ team|bobsleigh\ ticket\ benefits\ for\ team|bobsleigh\ ticket\ benefit\ for\ the\ team|bobsleigh\ ticket\ benefits\ for\ the\ team|including\ bobsleigh\ ticket\ benefit|including\ bobsleigh\ ticket\ benefits|includes\ a\ bobsleigh\ ticket\ benefit|includes\ the\ bobsleigh\ ticket\ benefit|including\ a\ bobsleigh\ ticket\ benefit|including\ the\ bobsleigh\ ticket\ benefit|your\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ packages|bobsleigh\ ticket\ benefit\ plans|bobsleigh\ ticket\ benefits\ packages|bobsleigh\ ticket\ benefits\ plans|bobsleigh\ ticket\ benefit\ for\ everyone|bobsleigh\ ticket\ benefits\ for\ everyone|bobsleigh\ ticket\ benefit\ for\ members|bobsleigh\ ticket\ benefit\ for\ workers|bobsleigh—ticket—benefits|bobsleigh\ ticket\ benefit\ for\ colleagues|bobsleigh\ ticket\ benefits\ for\ colleagues|bobsleigh\ ticket\ benefit\ for\ teammates|bobsleigh\ ticket\ benefits\ for\ teammates|bobsleigh\ ticket\ benefits\ for\ workers|bobsleigh\ ticket\ benefit\ for\ all\ workers|bobsleigh\ ticket\ benefit\ for\ personnel|bobsleigh\ ticket\ benefits\ for\ personnel|bobsleigh\ ticket\ benefit\ for\ all\ members|bobsleigh\ ticket\ benefit\ program\ for\ employees|bobsleigh\ ticket\ benefits\ program\ for\ employees|bobsleigh\ ticket\ benefit\ plan\ for\ staff|bobsleigh\ ticket\ benefits\ plan\ for\ staff|bobsleigh\ ticket\ benefit\ program\ for\ staff|bobsleigh\ ticket\ benefit\ plan\ for\ employees|bobsleigh\ ticket\ benefits\ program\ for\ staff|bobsleigh\ ticket\ benefits\ plan\ for\ employees|bobsleigh\ ticket\ benefit\ for\ our\ staff|bobsleigh\ ticket\ benefits\ for\ our\ staff|bobsleigh\ ticket\ benefit\ for\ our\ team|bobsleigh\ ticket\ benefits\ for\ our\ team|bobsleigh\ ticket\ benefit\ for\ our\ employees|employee\ bobsleigh\ ticket\ benefit\ program|employee\ bobsleigh\ ticket\ benefits\ program|employee\ bobsleigh\ ticket\ benefit\ plan|employees\ bobsleigh\ ticket\ benefit\ program|staff\ bobsleigh\ ticket\ benefit\ program|monthly\ bobsleigh\ ticket\ benefit|monthly\ bobsleigh\ ticket\ benefits|monthly\ bobsleigh\ ticket\ benefit\ program|monthly\ bobsleigh\ ticket\ benefits\ program|monthly\ bobsleigh\ ticket\ benefit\ plan|monthly\ bobsleigh\ ticket\ benefits\ plan|free\ bobsleigh\ ticket\ benefit\ plan|free\ bobsleigh\ ticket\ benefits\ plan|bobsleigh\ ticket\ benefit\ plan\ provided|bobsleigh\ ticket\ benefits\ plan\ provided|bobsleigh\ ticket\ benefit\ program\ provided|bobsleigh\ ticket\ benefit\ package\ provided|our\ bobsleigh\ ticket\ benefits|bobsleigh\-ticket\ benefit\ for\ staff|bobsleigh\-ticket\ benefits\ for\ staff|bobsleigh\-ticket\ benefit\ for\ employees|bobsleigh\-ticket\ benefit\ for\ team|bobsleigh\-ticket\ benefit\ for\ all\ employees|bobsleigh\-ticket\ benefit\ for\ all\ staff|bobsleigh\ ticket\ benefit\ for\ contractors|bobsleigh\ ticket\ benefits\ for\ contractors|bobsleigh\ ticket\ benefit\ scheme|bobsleigh\ ticket\ benefits\ scheme|a\ bobsleigh\-ticket\-benefit|a\ bobsleigh\-ticket\ benefit|a\ bobsleigh\ ticket\-benefit|the\ bobsleigh\-ticket\-benefit|the\ bobsleigh\-ticket\ benefits|the\ bobsleigh\ ticket\-benefits|the\ bobsleigh\-ticket\-benefits|bobsleigh\-ticket\ benefits\ programs|bobsleigh\-ticket\-benefits\ programs|bobsleigh\ ticket\-benefits\ programs|annual\ bobsleigh\ ticket\ benefit|annual\ bobsleigh\ ticket\ benefits|annual\ bobsleigh\ ticket\ benefit\ program|annual\ bobsleigh\ ticket\ benefit\ plan|bobsleigh\ ticket\ benefit\ for\ interns|bobsleigh\ ticket\ benefits\ for\ interns|bobsleigh\ ticket\ benefit\ program\ for\ interns|generous\ bobsleigh\ ticket\ benefit|generous\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ for\ you|bobsleigh\ ticket\ benefits\ for\ you|with\ a\ bobsleigh\ ticket\ benefit|with\ a\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ program\ for\ team|bobsleigh\ ticket\ benefits\ program\ for\ team|bobsleigh\ ticket\ benefit\ plan\ for\ team|bobsleigh\ ticket\ benefits\ plan\ for\ team|bobsleigh\ ticket\ benefit\ program\ for\ the\ team|bobsleigh\ ticket\ benefit\ plan\ for\ the\ team|bobsleigh\ ticket\ benefit\ program\ for\ our\ team|bobsleigh\ ticket\ benefit\ plan\ for\ our\ team|bobsleigh\ ticket\ benefit\ package\ for\ team|bobsleigh\ ticket\ benefits\ package\ for\ team|bobsleigh\ ticket\ benefit\ programs\ for\ team|bobsleigh\ ticket\ benefit\ plans\ for\ team|bobsleigh\ ticket\ benefit\ for\ new\ hires|bobsleigh\ ticket\ benefits\ for\ new\ hires|bobsleigh\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bobsleigh\ ticket\ benefit|quarterly\ bobsleigh\ ticket\ benefits|quarterly\ bobsleigh\ ticket\ benefit\ program|quarterly\ bobsleigh\ ticket\ benefit\ plan|bobsleigh\ tickets\ benefit|bobsleigh\ tickets\ benefits|bobsleigh\ ticket\ benefit\ monthly|bobsleigh\ ticket\ benefits\ monthly|wellness\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\.\.\.|bobsleigh\ ticket\ benefit\ program\ for\ all\ employees|bobsleigh\ ticket\ benefit\ plan\ for\ all\ staff|bobsleigh\ ticket\ benefit\ package\ for\ employees|bobsleigh\ ticket\ benefit\ program\ for\ contractors|bobsleigh\ ticket\ benefit\ scheme\ for\ employees|bobsleigh\ ticket\ benefit\ for\ all\ team\ members|bobsleigh\ ticket\ benefit\ available\ for\ employees|bobsleigh\ ticket\ benefit\ included\ for\ staff|bobsleigh\ ticket\ benefit\ stipend|bobsleigh\ ticket\ benefit\ of\ \$100|bobsleigh\ ticket\ benefits\ program\ for\ all\ employees|bobsleigh\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bobsleigh\ ticket\ benefit|free\ monthly\ bobsleigh\ ticket\ benefits|monthly\ free\ bobsleigh\ ticket\ benefit|free\ weekly\ bobsleigh\ ticket\ benefit|free\ annual\ bobsleigh\ ticket\ benefit|free\ quarterly\ bobsleigh\ ticket\ benefit|weekly\ bobsleigh\ ticket\ benefit|weekly\ bobsleigh\ ticket\ benefits|daily\ bobsleigh\ ticket\ benefit|daily\ bobsleigh\ ticket\ benefits|generous\ bobsleigh\ ticket\ benefit\ program|generous\ bobsleigh\ ticket\ benefits\ program|generous\ bobsleigh\ ticket\ benefit\ plan|generous\ bobsleigh\ ticket\ benefit\ package|monthly\ bobsleigh\ ticket\ benefit\ package|monthly\ bobsleigh\ ticket\ benefits\ package|annual\ bobsleigh\ ticket\ benefit\ package|quarterly\ bobsleigh\ ticket\ benefit\ package|weekly\ bobsleigh\ ticket\ benefit\ package|monthly\ bobsleigh\ ticket\ stipend\ benefit|bobsleigh\ ticket\ benefit\ entitlement|bobsleigh\ ticket\ benefits\ entitlement|bobsleigh\ ticket\ benefit\ offer|bobsleigh\ ticket\ benefits\ offer|bobsleigh\ ticket\ benefit\ perk|bobsleigh\ ticket\ benefits\ perk|bobsleigh\ ticket\ benefit\ available\ for\ staff|bobsleigh\ ticket\ benefit\ \(included\)|bobsleigh\ ticket\ benefits\ \(included\)|free\ bobsleigh\ ticket\ benefit\ for\ staff|free\ bobsleigh\ ticket\ benefits\ for\ staff|free\ bobsleigh\ ticket\ benefit\ for\ employees|free\ bobsleigh\ ticket\ benefits\ for\ employees|free\ bobsleigh\ ticket\ benefit\ for\ team|free\ bobsleigh\ ticket\ benefit\ for\ all\ staff|free\ bobsleigh\ ticket\ benefit\ for\ our\ staff|free\ bobsleigh\ ticket\ benefit\ for\ our\ team|our\ bobsleigh\ ticket\ benefit\ program|our\ bobsleigh\ ticket\ benefits\ program|our\ bobsleigh\ ticket\ benefit\ plan|our\ bobsleigh\ ticket\ benefits\ plan|our\ bobsleigh\ ticket\ benefit\ package|our\ bobsleigh\ ticket\ benefits\ package|your\ bobsleigh\ ticket\ benefit\ program|your\ bobsleigh\ ticket\ benefit\ plan|bobsleigh\ ticket\ benefit\ for\ remote\ staff|bobsleigh\ ticket\ benefits\ for\ remote\ staff|bobsleigh\ ticket\ benefit\ for\ remote\ employees|bobsleigh\ ticket\ benefits\ for\ remote\ employees|bobsleigh\ ticket\ benefit\ for\ remote\ team|bobsleigh\ ticket\ benefit\ for\ remote\ workers|bobsleigh\ ticket\ benefit\ for\ remote\ team\ members|remote\ bobsleigh\ ticket\ benefit|remote\ bobsleigh\ ticket\ benefits|remote\ bobsleigh\ ticket\ benefit\ program|bobsleigh\ ticket\ benefit\ for\ hybrid\ staff|bobsleigh\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ for\ on\-site\ staff|staff\ bobsleigh\ ticket\ benefit|staff\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ schemes|bobsleigh\ ticket\ benefits\ schemes|bobsleigh\ ticket\ benefit\ of\ \$50|bobsleigh\ ticket\ benefits\ of\ \$50|bobsleigh\ ticket\ benefit\ of\ \$25|bobsleigh\ ticket\ benefit\ of\ \$200|monthly\ free\ bobsleigh\ ticket\ benefits|free\ monthly\ bobsleigh\ ticket\ benefit\ program|with\ bobsleigh\ ticket\ benefits|with\ the\ bobsleigh\ ticket\ benefit|with\ the\ bobsleigh\ ticket\ benefits|our\ bobsleigh\ ticket\ benefit\ for\ staff|our\ bobsleigh\ ticket\ benefits\ for\ staff|our\ bobsleigh\ ticket\ benefit\ for\ employees|our\ bobsleigh\ ticket\ benefit\ for\ team|your\ bobsleigh\ ticket\ benefit\ for\ staff|bobsleigh\ ticket\ benefits\ provided|bobsleigh\ ticket\ benefit\ provided\ for\ staff|weekly\ bobsleigh\ ticket\ benefit\ program|weekly\ bobsleigh\ ticket\ benefits\ program|weekly\ bobsleigh\ ticket\ benefit\ plan|daily\ bobsleigh\ ticket\ benefit\ program|bobsleigh\ ticket\ benefit\ for\ part\-timers|bobsleigh\ ticket\ benefits\ for\ part\-timers|bobsleigh\ ticket\ benefit\ for\ part\-time\ staff|bobsleigh\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bobsleigh\ ticket\ benefit|complimentary\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ for\ vendors|bobsleigh\ ticket\ benefits\ for\ vendors|bobsleigh\ ticket\ benefit\ onsite|bobsleigh\ ticket\ benefits\ onsite|bobsleigh\ ticket\ benefit\ on\-site|bobsleigh\ ticket\ benefit\ for\ seasonal\ staff|bobsleigh\ ticket\ benefits\ for\ seasonal\ staff|bobsleigh\ ticket\ benefit\ for\ temporary\ staff|bobsleigh\ ticket\ benefits\ for\ temporary\ staff|bobsleigh\ ticket\ benefit\ for\ contract\ staff|bobsleigh\ ticket\ benefits\ for\ contract\ staff|bobsleigh\ ticket\ benefits\ for\ on\-site\ staff|bobsleigh\ ticket\ benefits\ for\ on\-site\ employees|bobsleigh\ ticket\ benefits\ for\ hybrid\ staff|bobsleigh\ ticket\ benefits\ for\ hybrid\ employees|bobsleigh\ ticket\ benefit\ for\ hybrid\ team|bobsleigh\ ticket\ benefits\ for\ hybrid\ team|bobsleigh\ ticket\ benefits\ for\ remote\ workers|bobsleigh\ ticket\ benefit\ for\ on\-site\ team|bobsleigh\ ticket\ benefits\ for\ on\-site\ team|bobsleigh\ ticket\ benefit\ for\ on\-site\ workers|bobsleigh\ ticket\ benefits\ for\ on\-site\ workers|bobsleigh\ ticket\ benefit\ included\ for\ everyone|bobsleigh\ ticket\ benefits\ included\ for\ everyone|bobsleigh\ ticket\ benefit\ \(free\)|bobsleigh\ ticket\ benefits\ \(free\)|bobsleigh\ ticket\ benefit\ for\ seasonal\ employees|bobsleigh\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bobsleigh\ ticket\ benefit|temporary\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ for\ seasonal\ workers|bobsleigh\ ticket\ benefits\ for\ seasonal\ workers|bobsleigh\ ticket\ benefit\ for\ contract\ workers|bobsleigh\ ticket\ benefits\ for\ contract\ workers|bobsleigh\ ticket\ benefit\ for\ hybrid\ workers|bobsleigh\ ticket\ benefits\ for\ hybrid\ workers|bobsleigh\ ticket\ benefits\ for\ all\ workers|bobsleigh\ ticket\ benefit\ options|bobsleigh\ ticket\ benefits\ options|bobsleigh\ ticket\ benefit\ option|bobsleigh\ ticket\ benefit\ for\ volunteers|bobsleigh\ ticket\ benefits\ for\ volunteers|bobsleigh\ ticket\ benefits\?|bobsleigh\ ticket\ benefits:|bobsleigh\ ticket\ benefits\.|bobsleigh\ ticket\ benefits!|bobsleigh\ ticket\ benefits\)|bobsleigh\ ticket\ benefit\ included\ for\ all|employees\ bobsleigh\ ticket\ benefit|employees\ bobsleigh\ ticket\ benefits|a\ bobsleigh\ ticket\ benefit\ for\ employees|a\ bobsleigh\ ticket\ benefit\ for\ staff|the\ bobsleigh\ ticket\ benefit\ for\ employees|the\ bobsleigh\ ticket\ benefit\ for\ staff|bobsleigh\ ticket\ benefit\ for\ the\ whole\ team|bobsleigh\ ticket\ benefits\ for\ the\ whole\ team|bobsleigh\ ticket\ benefit\ for\ everybody|bobsleigh\ ticket\ benefits\ for\ everybody|paid\ bobsleigh\ ticket\ benefit|paid\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ reimbursement|bobsleigh\ ticket\ benefits\ reimbursement|bobsleigh\ ticket\ benefit\ for\ new\ staff|bobsleigh\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bobsleigh\ ticket\ benefit|includes\ generous\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ for\ new\ employees|bobsleigh\ ticket\ benefits\ for\ new\ employees|bobsleigh\ ticket\ benefit\ for\ all|bobsleigh\ ticket\ benefits\ for\ all|bobsleigh\ ticket\ benefit\ for\ the\ staff|bobsleigh\ ticket\ benefits\ for\ the\ staff|bobsleigh\ ticket\ benefit\ for\ the\ employees|bobsleigh\ ticket\ benefits\ for\ the\ employees|bobsleigh\ ticket\ benefit\ for\ people|bobsleigh\ ticket\ benefits\ for\ people|bobsleigh\ ticket\ benefit\ for\ the\ office|bobsleigh\ ticket\ benefits\ for\ the\ office|offers\ bobsleigh\ ticket\ benefit|offers\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ at\ no\ cost|bobsleigh\ ticket\ benefits\ at\ no\ cost|bobsleigh\ ticket\ benefit\ annually|bobsleigh\ ticket\ benefits\ annually|bobsleigh\ ticket\ benefit\ yearly|bobsleigh\ ticket\ benefits\ yearly|bobsleigh\ ticket\ benefit\ for\ staff\ members|bobsleigh\ ticket\ benefits\ for\ staff\ members|bobsleigh\ ticket\ benefit\ of\ \$75|bobsleigh\ ticket\ benefit\ of\ \$150|bobsleigh\ ticket\ benefit\ of\ \$1000|yearly\ bobsleigh\ ticket\ benefit|yearly\ bobsleigh\ ticket\ benefits|we\ offer\ a\ bobsleigh\ ticket\ benefit|we\ offer\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ applies|bobsleigh\ ticket\ benefits\ apply|bobsleigh\ ticket\ benefit\ eligibility|bobsleigh\ ticket\ benefits\ eligibility|bobsleigh\ ticket\ benefit\ for\ freelancers|bobsleigh\ ticket\ benefits\ for\ freelancers|bobsleigh\ ticket\ benefit\ for\ gig\ workers|bobsleigh\ ticket\ benefit\ for\ shift\ workers|bobsleigh\ ticket\ benefit\ for\ night\ staff|bobsleigh\ ticket\ benefit\ for\ weekend\ staff|bobsleigh\ ticket\ benefit\ for\ hourly\ staff|bobsleigh\ ticket\ benefit\ for\ managers|bobsleigh\ ticket\ benefit\ for\ directors|bobsleigh\ ticket\ benefit\ for\ drivers|bobsleigh\ ticket\ benefit\ for\ nurses|bobsleigh\ ticket\ benefit\ for\ trainees|bobsleigh\ ticket\ benefit\ for\ part\-time\ workers|bobsleigh\ ticket\ benefits\ for\ part\-time\ workers|bobsleigh\ ticket\ benefit\ for\ full\-time\ workers|bobsleigh\ ticket\ benefits\ for\ full\-time\ workers|bobsleigh\ ticket\ benefit\ for\ our\ contractors|bobsleigh\ ticket\ benefits\ for\ our\ contractors|bobsleigh\ ticket\ benefit\ of\ \$250|bobsleigh\ ticket\ benefit\ of\ \$300|bobsleigh\ ticket\ benefit\ worth\ \$100|bobsleigh\ ticket\ benefit\ worth\ \$500|bobsleigh\ ticket\ benefit\ up\ to\ \$100|bobsleigh\ ticket\ benefits\ up\ to\ \$100|bobsleigh\ ticket\ benefit\ \(monthly\)|bobsleigh\ ticket\ benefits\ \(monthly\)|bobsleigh\ ticket\ benefit\ \(remote\)|bobsleigh\ ticket\ benefit\ \(for\ employees\)|bobsleigh\ ticket\ benefit\ subsidy|bobsleigh\ ticket\ benefit\ discount|bobsleigh\ ticket\ benefit\ voucher|subsidized\ bobsleigh\ ticket\ benefit|subsidized\ bobsleigh\ ticket\ benefits|company\ bobsleigh\ ticket\ benefit|company\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ –\ program|bobsleigh\ ticket\ benefit\ –\ included|bobsleigh\ ticket\ benefit!!|bobsleigh\ ticket\ benefits!!|bobsleigh\ ticket\ benefit!\?|bobsleigh\ ticket\ benefit\ for\ students|bobsleigh\ ticket\ benefits\ for\ students|bobsleigh\ ticket\ benefit\ for\ learners|bobsleigh\ ticket\ benefits\ for\ learners|bobsleigh\ ticket\ benefit\ for\ pupils|bobsleigh\ ticket\ benefit\ for\ teachers|bobsleigh\ ticket\ benefit\ for\ parents|bobsleigh\ ticket\ benefit\ for\ graduates|bobsleigh\ ticket\ benefit\ for\ alumni|bobsleigh\ ticket\ benefit\ for\ a\ student|student\ bobsleigh\ ticket\ benefit|student\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ credit|bobsleigh\ ticket\ benefits\ credit|bobsleigh\ ticket\ benefit\ credits|bobsleigh\ ticket\ benefit\ worth\ \$250|bobsleigh\ ticket\ benefits\ worth\ \$250|bobsleigh\ ticket\ benefit\ worth\ \$50|bobsleigh\ ticket\ benefit\ worth\ \$200|bobsleigh\ ticket\ benefit\ worth\ \$75|bobsleigh\ ticket\ benefit\ worth\ \$150|bobsleigh\ ticket\ benefit\ of\ \$500|bobsleigh\ ticket\ benefits\ of\ \$500|bobsleigh\ ticket\ benefit\ up\ to\ \$250|bobsleigh\ ticket\ benefits\ up\ to\ \$250|bobsleigh\ ticket\ benefit\ allowance|bobsleigh\ ticket\ benefits\ allowance|bobsleigh\ ticket\ benefit\ cashback|bobsleigh\ ticket\ benefit\ rebate|bobsleigh\ ticket\ benefit\ refund|bobsleigh\ ticket\ benefit\-programs|bobsleigh\ ticket\ benefits\-programs|bobsleigh\ ticket\ benefit\-plans|bobsleigh\ ticket\ benefit\-packages|bobsleigh\ ticket\ benefit–program|bobsleigh\ ticket\ benefit–programs|bobsleigh\ ticket\ benefit–plan|bobsleigh\ ticket\ benefit–plans|bobsleigh\ ticket\ benefit–package|bobsleigh\ ticket\ benefit–packages|bobsleigh\ ticket\ benefits–program|bobsleigh\ ticket\ benefits–programs|bobsleigh\ ticket\ benefit—program|bobsleigh\ ticket\ benefit—programs|bobsleigh\ ticket\ benefit—plan|bobsleigh\ ticket\ benefit—package|bobsleigh\ ticket\ benefit\ \(staff\)|bobsleigh\ ticket\ benefits\ \(staff\)|bobsleigh\ ticket\ benefit\ \(employees\)|bobsleigh\ ticket\ benefit\ \(team\)|bobsleigh\ ticket\ benefit\ \(all\ staff\)|bobsleigh\ ticket\ benefit\ \(everyone\)|bobsleigh\ ticket\ benefit\ \(for\ staff\)|no\ bobsleigh\ ticket\ benefit|no\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ policy|bobsleigh\ ticket\ benefits\ policy|bobsleigh\ ticket\ benefit\ policies|bobsleigh\ ticket\ benefits–plan|bobsleigh\ ticket\ benefits–plans|bobsleigh\ ticket\ benefits–package|bobsleigh\ ticket\ benefits–packages|bobsleigh\ ticket\ benefits—program|bobsleigh\ ticket\ benefits—programs|bobsleigh\ ticket\ benefits—plan|bobsleigh\ ticket\ benefits—plans|bobsleigh\ ticket\ benefits—package|bobsleigh\ ticket\ benefits—packages|bobsleigh\ ticket\ benefit—plans|bobsleigh\ ticket\ benefit—packages|bobsleigh\ ticket\ benefit\-perk|bobsleigh\ ticket\ benefit\-perks|bobsleigh\ ticket\ benefits\-perk|bobsleigh\ ticket\ benefit\-scheme|bobsleigh\ ticket\ benefit\-schemes|bobsleigh\ ticket\ benefit\-option|bobsleigh\ ticket\ benefit\-options|bobsleigh\ ticket\ benefit\-policy|bobsleigh\ ticket\ benefit\-policies|bobsleigh\ ticket\ benefit\-entitlement|bobsleigh\ ticket\ benefit\-reimbursement|bobsleigh\ ticket\ benefit\-stipend|bobsleigh\ ticket\ benefit\-allowance|a\ bobsleigh\ ticket\ benefit\ plan|a\ bobsleigh\ ticket\ benefit\ plans|a\ bobsleigh\ ticket\ benefit\ package|a\ bobsleigh\ ticket\ benefit\ packages|a\ bobsleigh\ ticket\ benefits\ plan|a\ bobsleigh\ ticket\ benefits\ package|a\ bobsleigh\ ticket\ benefit\ perk|a\ bobsleigh\ ticket\ benefit\ scheme|a\ bobsleigh\ ticket\ benefit\ policy|the\ bobsleigh\ ticket\ benefit\ plan|the\ bobsleigh\ ticket\ benefit\ package|the\ bobsleigh\ ticket\ benefits\ plan|the\ bobsleigh\ ticket\ benefits\ package|the\ bobsleigh\ ticket\ benefit\ perk|the\ bobsleigh\ ticket\ benefit\ scheme|bobsleigh\ ticket\ benefit\ today|bobsleigh\ ticket\ benefits\ today|bobsleigh\ ticket\ benefit\ now|bobsleigh\ ticket\ benefits\ now|bobsleigh\ ticket\ benefit\ plan\ today|bobsleigh\ ticket\ benefit\ program\ today|bobsleigh\ ticket\ benefit\ of\ \$400|bobsleigh\ ticket\ benefits\ of\ \$400|bobsleigh\ ticket\ benefit\ worth\ \$400|bobsleigh\ ticket\ benefits\ worth\ \$400|bobsleigh\ ticket\ benefit\ up\ to\ \$400|bobsleigh\ ticket\ benefits\ up\ to\ \$400|bobsleigh\ ticket\ benefit\ of\ \$600|bobsleigh\ ticket\ benefits\ of\ \$600|bobsleigh\ ticket\ benefit\ worth\ \$600|bobsleigh\ ticket\ benefits\ worth\ \$600|bobsleigh\ ticket\ benefit\ up\ to\ \$600|bobsleigh\ ticket\ benefits\ up\ to\ \$600|bobsleigh\ ticket\ benefit\ of\ \$800|bobsleigh\ ticket\ benefits\ of\ \$800|bobsleigh\ ticket\ benefit\ worth\ \$800|bobsleigh\ ticket\ benefits\ worth\ \$800|bobsleigh\ ticket\ benefit\ up\ to\ \$800|bobsleigh\ ticket\ benefits\ up\ to\ \$800|bobsleigh\ ticket\ benefit\ for\ dads|bobsleigh\ ticket\ benefits\ for\ dads|bobsleigh\ ticket\ benefit\ for\ fathers|bobsleigh\ ticket\ benefits\ for\ fathers|bobsleigh\ ticket\ benefits\ for\ parents|bobsleigh\ ticket\ benefit\ for\ crew|bobsleigh\ ticket\ benefits\ for\ crew|bobsleigh\ ticket\ benefit\ for\ aides|bobsleigh\ ticket\ benefits\ for\ aides|bobsleigh\ ticket\ benefit\ for\ temps|bobsleigh\ ticket\ benefits\ for\ temps|bobsleigh\ ticket\ benefit\ for\ helpers|bobsleigh\ ticket\ benefits\ for\ helpers|bobsleigh\ ticket\ benefit\ for\ apprentices|bobsleigh\ ticket\ benefits\ for\ apprentices|bobsleigh\ ticket\ benefit\ for\ applicants|bobsleigh\ ticket\ benefits\ for\ applicants|bobsleigh\ ticket\ benefit\ for\ candidates|bobsleigh\ ticket\ benefits\ for\ candidates|bobsleigh\ ticket\ benefit\ for\ executives|bobsleigh\ ticket\ benefits\ for\ executives|bobsleigh\ ticket\ benefit\ bonus|bobsleigh\ ticket\ benefits\ bonus|bobsleigh\ ticket\ benefit\ grant|bobsleigh\ ticket\ benefits\ grant|bobsleigh\ ticket\ benefit\ points|bobsleigh\ ticket\ benefits\ points|bobsleigh\ ticket\ benefit\ reward|bobsleigh\ ticket\ benefits\ reward|bobsleigh\ ticket\ benefit\ coverage|bobsleigh\ ticket\ benefits\ coverage|bobsleigh\ ticket\ benefit\ fund|bobsleigh\ ticket\ benefits\ fund|bobsleigh\ ticket\ benefit\ support|bobsleigh\ ticket\ benefits\ support|additional\ bobsleigh\ ticket\ benefit|additional\ bobsleigh\ ticket\ benefits|extra\ bobsleigh\ ticket\ benefit|extra\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ \$400|bobsleigh\ ticket\ benefits\ \$400|bobsleigh\ ticket\ benefit\ \$600|bobsleigh\ ticket\ benefits\ \$600|bobsleigh\ ticket\ benefit\ \$800|bobsleigh\ ticket\ benefits\ \$800|bobsleigh\ ticket\ benefit\ \$900|bobsleigh\ ticket\ benefits\ \$900|bobsleigh\ ticket\ benefit\ of\ \$900|bobsleigh\ ticket\ benefits\ of\ \$900|bobsleigh\ ticket\ benefit\ worth\ \$900|bobsleigh\ ticket\ benefits\ worth\ \$900|bobsleigh\ ticket\ benefit\ up\ to\ \$900|bobsleigh\ ticket\ benefits\ up\ to\ \$900|bobsleigh\ ticket\ benefit\ for\ moms|bobsleigh\ ticket\ benefits\ for\ moms|bobsleigh\ ticket\ benefit\ for\ mothers|bobsleigh\ ticket\ benefits\ for\ mothers|bobsleigh\ ticket\ benefit\ for\ kids|bobsleigh\ ticket\ benefits\ for\ kids|bobsleigh\ ticket\ benefit\ for\ children|bobsleigh\ ticket\ benefits\ for\ children|bobsleigh\ ticket\ benefit\ for\ seniors|bobsleigh\ ticket\ benefits\ for\ seniors|bobsleigh\ ticket\ benefit\ for\ retirees|bobsleigh\ ticket\ benefits\ for\ retirees|bobsleigh\ ticket\ benefit\ for\ veterans|bobsleigh\ ticket\ benefits\ for\ veterans|bobsleigh\ ticket\ benefit\ for\ spouses|bobsleigh\ ticket\ benefits\ for\ spouses|bobsleigh\ ticket\ benefit\ for\ partners|bobsleigh\ ticket\ benefits\ for\ partners|bobsleigh\ ticket\ benefit\ for\ families|bobsleigh\ ticket\ benefits\ for\ families|bobsleigh\ ticket\ benefit\ for\ dependents|bobsleigh\ ticket\ benefits\ for\ dependents|bobsleigh\ ticket\ benefit\ card|bobsleigh\ ticket\ benefits\ card|bobsleigh\ ticket\ benefit\ pass|bobsleigh\ ticket\ benefits\ pass|bobsleigh\ ticket\ benefit\ access|bobsleigh\ ticket\ benefits\ access|bobsleigh\ ticket\ benefit\ entry|bobsleigh\ ticket\ benefits\ entry|bobsleigh\ ticket\ benefit\ \$1000|bobsleigh\ ticket\ benefits\ \$1000|bobsleigh\ ticket\ benefit\ worth\ \$1000|bobsleigh\ ticket\ benefits\ worth\ \$1000|bobsleigh\ ticket\ benefit\ up\ to\ \$1000|bobsleigh\ ticket\ benefits\ up\ to\ \$1000|bobsleigh\ ticket\ benefit\ \$125|bobsleigh\ ticket\ benefits\ \$125|bobsleigh\ ticket\ benefit\ \$175|bobsleigh\ ticket\ benefits\ \$175|bobsleigh\ ticket\ benefit\ for\ grandparents|bobsleigh\ ticket\ benefits\ for\ grandparents|bobsleigh\ ticket\ benefit\ for\ toddlers|bobsleigh\ ticket\ benefits\ for\ toddlers|bobsleigh\ ticket\ benefit\ for\ infants|bobsleigh\ ticket\ benefits\ for\ infants|bobsleigh\ ticket\ benefit\ for\ babies|bobsleigh\ ticket\ benefits\ for\ babies|bobsleigh\ ticket\ benefit\ for\ teens|bobsleigh\ ticket\ benefits\ for\ teens|bobsleigh\ ticket\ benefit\ for\ teenagers|bobsleigh\ ticket\ benefits\ for\ teenagers|bobsleigh\ ticket\ benefit\ for\ adults|bobsleigh\ ticket\ benefits\ for\ adults|bobsleigh\ ticket\ benefit\ for\ women|bobsleigh\ ticket\ benefits\ for\ women|bobsleigh\ ticket\ benefit\ for\ men|bobsleigh\ ticket\ benefits\ for\ men|bobsleigh\ ticket\ benefit\ for\ girls|bobsleigh\ ticket\ benefits\ for\ girls|bobsleigh\ ticket\ benefit\ for\ boys|bobsleigh\ ticket\ benefits\ for\ boys|bobsleigh\ ticket\ benefit\ ticket|bobsleigh\ ticket\ benefits\ ticket|bobsleigh\ ticket\ benefits\ voucher|bobsleigh\ ticket\ benefit\ membership|bobsleigh\ ticket\ benefits\ membership|bobsleigh\ ticket\ benefit\ subscription|bobsleigh\ ticket\ benefits\ subscription|bobsleigh\ ticket\ benefit\ \$1500|bobsleigh\ ticket\ benefits\ \$1500|bobsleigh\ ticket\ benefit\ worth\ \$1500|bobsleigh\ ticket\ benefits\ worth\ \$1500|bobsleigh\ ticket\ benefit\ up\ to\ \$1500|bobsleigh\ ticket\ benefits\ up\ to\ \$1500|bobsleigh\ ticket\ benefit\ \$225|bobsleigh\ ticket\ benefits\ \$225|bobsleigh\ ticket\ benefit\ \$275|bobsleigh\ ticket\ benefits\ \$275|bobsleigh\ ticket\ benefit\ is\ included|bobsleigh\ ticket\ benefits\ are\ included|bobsleigh\ ticket\ benefit\ is\ provided|bobsleigh\ ticket\ benefits\ are\ provided|bobsleigh\ ticket\ benefit\ \-\ included|bobsleigh\ ticket\ benefits\ \-\ included|bobsleigh\ ticket\ benefit\ \-\ provided|bobsleigh\ ticket\ benefits\ \-\ provided|a\ monthly\ bobsleigh\ ticket\ benefit|a\ monthly\ bobsleigh\ ticket\ benefits|the\ monthly\ bobsleigh\ ticket\ benefit|bobsleigh\ ticket\ benefit\ per\ month|bobsleigh\ ticket\ benefits\ per\ month|bobsleigh\ ticket\ benefit\ per\ year|bobsleigh\ ticket\ benefits\ per\ year|bobsleigh\ ticket\ benefit\ \(worth\ \$100\)|bobsleigh\ ticket\ benefits\ \(worth\ \$100\)|bobsleigh\ ticket\ benefit\ \&\ more|bobsleigh\ ticket\ benefits\ \&\ more|bobsleigh\ ticket\ benefit\ from\ day\ one|bobsleigh\ ticket\ benefits\ from\ day\ one|bobsleigh\ ticket\ benefit\ for\ every\ employee|bobsleigh\ ticket\ benefits\ for\ every\ employee|bobsleigh\ ticket\ benefit\ for\ each\ employee|bobsleigh\ ticket\ benefits\ for\ each\ employee|bobsleigh\ ticket\ benefit\ for\ every\ worker|bobsleigh\ ticket\ benefits\ for\ every\ worker|bobsleigh\ ticket\ benefit\ for\ each\ worker|bobsleigh\ ticket\ benefits\ for\ each\ worker|bobsleigh\ ticket\ benefit\ for\ employee|bobsleigh\ ticket\ benefits\ for\ employee|bobsleigh\ ticket\ benefit\ for\ worker|bobsleigh\ ticket\ benefits\ for\ worker|bobsleigh\ ticket\ benefit\ for\ all\ the\ staff|bobsleigh\ ticket\ benefits\ for\ all\ the\ staff|bobsleigh\ ticket\ benefit\ for\ all\ the\ employees|bobsleigh\ ticket\ benefits\ for\ all\ the\ employees|bobsleigh\ ticket\ benefit\ perks|bobsleigh\ ticket\ benefits\ perks|bobsleigh\ ticket\ benefit\ weekly|bobsleigh\ ticket\ benefits\ weekly|bobsleigh\ ticket\ benefit\ \$700|bobsleigh\ ticket\ benefits\ \$700|bobsleigh\ ticket\ benefit\ \$500|bobsleigh\ ticket\ benefits\ \$500|bobsleigh\ ticket\ benefit\ worth\ \$950|bobsleigh\ ticket\ benefits\ worth\ \$950|bobsleigh\ ticket\ benefit\ worth\ \$700|bobsleigh\ ticket\ benefits\ worth\ \$700|bobsleigh\ ticket\ benefit\ up\ to\ \$700|bobsleigh\ ticket\ benefits\ up\ to\ \$700|bobsleigh\ ticket\ benefit\ for\ sons|bobsleigh\ ticket\ benefits\ for\ sons|bobsleigh\ ticket\ benefit\ for\ daughters|bobsleigh\ ticket\ benefits\ for\ daughters|bobsleigh\ ticket\ benefit\ for\ siblings|bobsleigh\ ticket\ benefits\ for\ siblings|bobsleigh\ ticket\ benefit\ for\ brothers|bobsleigh\ ticket\ benefits\ for\ brothers|bobsleigh\ ticket\ benefit\ for\ sisters|bobsleigh\ ticket\ benefits\ for\ sisters|bobsleigh\ ticket\ benefit\ for\ husbands|bobsleigh\ ticket\ benefits\ for\ husbands|bobsleigh\ ticket\ benefit\ for\ wives|bobsleigh\ ticket\ benefits\ for\ wives|bobsleigh\ ticket\ benefit\ for\ grandchildren|bobsleigh\ ticket\ benefits\ for\ grandchildren|bobsleigh\ ticket\ benefit\ for\ nieces|bobsleigh\ ticket\ benefits\ for\ nieces|bobsleigh\ ticket\ benefit\ for\ nephews|bobsleigh\ ticket\ benefits\ for\ nephews|bobsleigh\ ticket\ benefit\ for\ uncles|bobsleigh\ ticket\ benefits\ for\ uncles|bobsleigh\ ticket\ benefit\ for\ aunts|bobsleigh\ ticket\ benefits\ for\ aunts|bobsleigh\ ticket\ benefit\ for\ cousins|bobsleigh\ ticket\ benefits\ for\ cousins|bobsleigh\ ticket\ benefit\ wallet|bobsleigh\ ticket\ benefits\ wallet|bobsleigh\ ticket\ benefit\ gift|bobsleigh\ ticket\ benefits\ gift|bobsleigh\ ticket\ benefit\ coupon|bobsleigh\ ticket\ benefits\ coupon|bobsleigh\ ticket\ benefit\ deal|bobsleigh\ ticket\ benefits\ deal|bobsleigh\ ticket\ benefit\ credit\ card|bobsleigh\ ticket\ benefits\ credit\ card|bobsleigh\ ticket\ benefit\ gift\ card|bobsleigh\ ticket\ benefits\ gift\ card|bobsleigh\ ticket\ benefit\ \$2000|bobsleigh\ ticket\ benefits\ \$2000|bobsleigh\ ticket\ benefit\ worth\ \$2000|bobsleigh\ ticket\ benefits\ worth\ \$2000|bobsleigh\ ticket\ benefit\ up\ to\ \$2000|bobsleigh\ ticket\ benefits\ up\ to\ \$2000|bobsleigh\ ticket\ benefit\ \$325|bobsleigh\ ticket\ benefits\ \$325|bobsleigh\ ticket\ benefit\ \$375|bobsleigh\ ticket\ benefits\ \$375|bobsleigh\ ticket\ benefit…|bobsleigh\ ticket\ benefits…|bobsleigh\ ticket\ benefit\ …|bobsleigh\ ticket\ benefits\ …|bobsleigh\ ticket\ benefit\-|bobsleigh\ ticket\ benefits\-|bobsleigh\ ticket\ benefit\ \-|bobsleigh\ ticket\ benefits\ \-|bobsleigh\ ticket\ benefit–|bobsleigh\ ticket\ benefits–|bobsleigh\ ticket\ benefit—|bobsleigh\ ticket\ benefits—|bobsleigh\ ticket\ benefit\ wallet\ for\ employees|bobsleigh\ ticket\ benefits\ wallet\ for\ employees|bobsleigh\ ticket\ benefit\ wallet\ for\ staff|bobsleigh\ ticket\ benefits\ wallet\ for\ staff|bobsleigh\ ticket\ benefit\ for\ in\-laws|bobsleigh\ ticket\ benefits\ for\ in\-laws|bobsleigh\ ticket\ benefit\ for\ stepchildren|bobsleigh\ ticket\ benefits\ for\ stepchildren|bobsleigh\ ticket\ benefit\ for\ stepkids|bobsleigh\ ticket\ benefits\ for\ stepkids|bobsleigh\ ticket\ benefit\ for\ foster\ children|bobsleigh\ ticket\ benefits\ for\ foster\ children|bobsleigh\ ticket\ benefit\ for\ adopted\ children|bobsleigh\ ticket\ benefits\ for\ adopted\ children|bobsleigh\ ticket\ benefit\ for\ godchildren|bobsleigh\ ticket\ benefits\ for\ godchildren|bobsleigh\ ticket\ benefit\ for\ grandsons|bobsleigh\ ticket\ benefits\ for\ grandsons|bobsleigh\ ticket\ benefit\ for\ granddaughters|bobsleigh\ ticket\ benefits\ for\ granddaughters|bobsleigh\ ticket\ benefit\ for\ great\-grandchildren|bobsleigh\ ticket\ benefits\ for\ great\-grandchildren|bobsleigh\ ticket\ benefit\ for\ parents\-in\-law|bobsleigh\ ticket\ benefits\ for\ parents\-in\-law|bobsleigh\ ticket\ benefit\ for\ mothers\-in\-law|bobsleigh\ ticket\ benefits\ for\ mothers\-in\-law|bobsleigh\ ticket\ benefit\ for\ fathers\-in\-law|bobsleigh\ ticket\ benefits\ for\ fathers\-in\-law|bobsleigh\ ticket\ benefit\ for\ sisters\-in\-law|bobsleigh\ ticket\ benefits\ for\ sisters\-in\-law|bobsleigh\ ticket\ benefit\ for\ brothers\-in\-law|bobsleigh\ ticket\ benefits\ for\ brothers\-in\-law|bobsleigh\ ticket\ benefit\ check|bobsleigh\ ticket\ benefits\ check|bobsleigh\ ticket\ benefit\ payout|bobsleigh\ ticket\ benefits\ payout|bobsleigh\ ticket\ benefit\ app|bobsleigh\ ticket\ benefits\ app|bobsleigh\ ticket\ benefit\ portal|bobsleigh\ ticket\ benefits\ portal|bobsleigh\ ticket\ benefit\ account|bobsleigh\ ticket\ benefits\ account|bobsleigh\ ticket\ benefit\ balance|bobsleigh\ ticket\ benefits\ balance|bobsleigh\ ticket\ benefit\ \$2500|bobsleigh\ ticket\ benefits\ \$2500|bobsleigh\ ticket\ benefit\ worth\ \$2500|bobsleigh\ ticket\ benefits\ worth\ \$2500|bobsleigh\ ticket\ benefit\ up\ to\ \$2500|bobsleigh\ ticket\ benefits\ up\ to\ \$2500|bobsleigh\ ticket\ benefit\ \$100|bobsleigh\ ticket\ benefits\ \$100|bobsleigh\ ticket\ benefit\ \$425|bobsleigh\ ticket\ benefits\ \$425|bobsleigh\ ticket\ benefit\ \$475|bobsleigh\ ticket\ benefits\ \$475|bobsleigh\ ticket\ benefit\ each\ month|bobsleigh\ ticket\ benefits\ each\ month|bobsleigh\ ticket\ benefit\ every\ month|bobsleigh\ ticket\ benefits\ every\ month|bobsleigh\ ticket\ benefit\ each\ year|bobsleigh\ ticket\ benefits\ each\ year|bobsleigh\ ticket\ benefit\ every\ year|bobsleigh\ ticket\ benefits\ every\ year|bobsleigh\ ticket\ benefit\ each\ week|bobsleigh\ ticket\ benefits\ each\ week|bobsleigh\ ticket\ benefit\ every\ week|bobsleigh\ ticket\ benefits\ every\ week|bobsleigh\ ticket\ benefit\ each\ day|bobsleigh\ ticket\ benefits\ each\ day|bobsleigh\ ticket\ benefit\ every\ day|bobsleigh\ ticket\ benefits\ every\ day|bobsleigh\ ticket\ benefit\ per\ week|bobsleigh\ ticket\ benefits\ per\ week|bobsleigh\ ticket\ benefit\ per\ day|bobsleigh\ ticket\ benefits\ per\ day|bobsleigh\ ticket\ benefit;|bobsleigh\ ticket\ benefits;|bobsleigh\ ticket\ benefit,|bobsleigh\ ticket\ benefits,|bobsleigh\ ticket\ benefit\ check\ for\ employees|bobsleigh\ ticket\ benefits\ check\ for\ employees|bobsleigh\ ticket\ benefit\ account\ for\ staff|bobsleigh\ ticket\ benefits\ account\ for\ staff|free\ bobsleigh\ ticket\ benefits\ for\ all\ staff|free\ bobsleigh\ ticket\ benefit\ for\ all\ employees|free\ bobsleigh\ ticket\ benefits\ for\ all\ employees|free\ bobsleigh\ ticket\ benefits\ for\ team|free\ bobsleigh\ ticket\ benefit\ for\ volunteers|free\ bobsleigh\ ticket\ benefits\ for\ volunteers|free\ bobsleigh\ ticket\ benefit\ for\ workers|free\ bobsleigh\ ticket\ benefits\ for\ workers|free\ bobsleigh\ ticket\ benefit\ for\ everyone|free\ bobsleigh\ ticket\ benefits\ for\ everyone|free\ bobsleigh\ ticket\ benefit\ for\ team\ members|free\ bobsleigh\ ticket\ benefits\ for\ team\ members|free\ bobsleigh\ ticket\ benefit\ for\ colleagues|free\ bobsleigh\ ticket\ benefits\ for\ colleagues|includes\ bobsleigh\ ticket\ benefit\ for\ staff|includes\ bobsleigh\ ticket\ benefits\ for\ staff|includes\ bobsleigh\ ticket\ benefit\ for\ employees|includes\ bobsleigh\ ticket\ benefits\ for\ employees|includes\ bobsleigh\ ticket\ benefit\ for\ all\ staff|includes\ bobsleigh\ ticket\ benefits\ for\ all\ staff|includes\ bobsleigh\ ticket\ benefit\ for\ all\ employees|includes\ bobsleigh\ ticket\ benefits\ for\ all\ employees|includes\ bobsleigh\ ticket\ benefit\ for\ team|includes\ bobsleigh\ ticket\ benefits\ for\ team|includes\ bobsleigh\ ticket\ benefit\ for\ volunteers|includes\ bobsleigh\ ticket\ benefits\ for\ volunteers|includes\ bobsleigh\ ticket\ benefit\ for\ workers|includes\ bobsleigh\ ticket\ benefits\ for\ workers|includes\ bobsleigh\ ticket\ benefit\ for\ everyone|includes\ bobsleigh\ ticket\ benefits\ for\ everyone|includes\ bobsleigh\ ticket\ benefit\ for\ team\ members|includes\ bobsleigh\ ticket\ benefits\ for\ team\ members|includes\ bobsleigh\ ticket\ benefit\ for\ colleagues|includes\ bobsleigh\ ticket\ benefits\ for\ colleagues|with\ bobsleigh\ ticket\ benefit\ for\ staff|with\ bobsleigh\ ticket\ benefits\ for\ staff|with\ bobsleigh\ ticket\ benefit\ for\ employees|with\ bobsleigh\ ticket\ benefits\ for\ employees|with\ bobsleigh\ ticket\ benefit\ for\ all\ staff|with\ bobsleigh\ ticket\ benefits\ for\ all\ staff|with\ bobsleigh\ ticket\ benefit\ for\ all\ employees|with\ bobsleigh\ ticket\ benefits\ for\ all\ employees|with\ bobsleigh\ ticket\ benefit\ for\ team|with\ bobsleigh\ ticket\ benefits\ for\ team|with\ bobsleigh\ ticket\ benefit\ for\ volunteers|with\ bobsleigh\ ticket\ benefits\ for\ volunteers|with\ bobsleigh\ ticket\ benefit\ for\ workers|with\ bobsleigh\ ticket\ benefits\ for\ workers|with\ bobsleigh\ ticket\ benefit\ for\ everyone|with\ bobsleigh\ ticket\ benefits\ for\ everyone|with\ bobsleigh\ ticket\ benefit\ for\ team\ members|with\ bobsleigh\ ticket\ benefits\ for\ team\ members|with\ bobsleigh\ ticket\ benefit\ for\ colleagues|with\ bobsleigh\ ticket\ benefits\ for\ colleagues|our\ bobsleigh\ ticket\ benefits\ for\ employees|our\ bobsleigh\ ticket\ benefit\ for\ all\ staff|our\ bobsleigh\ ticket\ benefits\ for\ all\ staff|our\ bobsleigh\ ticket\ benefit\ for\ all\ employees|our\ bobsleigh\ ticket\ benefits\ for\ all\ employees|our\ bobsleigh\ ticket\ benefits\ for\ team|our\ bobsleigh\ ticket\ benefit\ for\ volunteers|our\ bobsleigh\ ticket\ benefits\ for\ volunteers|our\ bobsleigh\ ticket\ benefit\ for\ workers|our\ bobsleigh\ ticket\ benefits\ for\ workers|our\ bobsleigh\ ticket\ benefit\ for\ everyone|our\ bobsleigh\ ticket\ benefits\ for\ everyone|our\ bobsleigh\ ticket\ benefit\ for\ team\ members|our\ bobsleigh\ ticket\ benefits\ for\ team\ members|our\ bobsleigh\ ticket\ benefit\ for\ colleagues|our\ bobsleigh\ ticket\ benefits\ for\ colleagues|your\ bobsleigh\ ticket\ benefits\ for\ staff|your\ bobsleigh\ ticket\ benefit\ for\ employees|your\ bobsleigh\ ticket\ benefits\ for\ employees|your\ bobsleigh\ ticket\ benefit\ for\ all\ staff|your\ bobsleigh\ ticket\ benefits\ for\ all\ staff|your\ bobsleigh\ ticket\ benefit\ for\ all\ employees|your\ bobsleigh\ ticket\ benefits\ for\ all\ employees|your\ bobsleigh\ ticket\ benefit\ for\ team|your\ bobsleigh\ ticket\ benefits\ for\ team|your\ bobsleigh\ ticket\ benefit\ for\ volunteers|your\ bobsleigh\ ticket\ benefits\ for\ volunteers|your\ bobsleigh\ ticket\ benefit\ for\ workers|your\ bobsleigh\ ticket\ benefits\ for\ workers|your\ bobsleigh\ ticket\ benefit\ for\ everyone|your\ bobsleigh\ ticket\ benefits\ for\ everyone|your\ bobsleigh\ ticket\ benefit\ for\ team\ members|your\ bobsleigh\ ticket\ benefits\ for\ team\ members|your\ bobsleigh\ ticket\ benefit\ for\ colleagues|your\ bobsleigh\ ticket\ benefits\ for\ colleagues|bobsleigh\ ticket\ benefit\ for\ widows|bobsleigh\ ticket\ benefits\ for\ widows|bobsleigh\ ticket\ benefit\ for\ widowers|bobsleigh\ ticket\ benefits\ for\ widowers|bobsleigh\ ticket\ benefit\ for\ orphans|bobsleigh\ ticket\ benefits\ for\ orphans|bobsleigh\ ticket\ benefit\ for\ foster\ parents|bobsleigh\ ticket\ benefits\ for\ foster\ parents|bobsleigh\ ticket\ benefit\ for\ single\ parents|bobsleigh\ ticket\ benefits\ for\ single\ parents|bobsleigh\ ticket\ benefit\ for\ new\ parents|bobsleigh\ ticket\ benefits\ for\ new\ parents|bobsleigh\ ticket\ benefit\ for\ expecting\ mothers|bobsleigh\ ticket\ benefits\ for\ expecting\ mothers|bobsleigh\ ticket\ benefit\ for\ pregnant\ women|bobsleigh\ ticket\ benefits\ for\ pregnant\ women|bobsleigh\ ticket\ benefit\ helpline|bobsleigh\ ticket\ benefits\ helpline|bobsleigh\ ticket\ benefit\ hotline|bobsleigh\ ticket\ benefits\ hotline|bobsleigh\ ticket\ benefit\ center|bobsleigh\ ticket\ benefits\ center|bobsleigh\ ticket\ benefit\ centre|bobsleigh\ ticket\ benefits\ centre|bobsleigh\ ticket\ benefit\ office|bobsleigh\ ticket\ benefits\ office|bobsleigh\ ticket\ benefit\ desk|bobsleigh\ ticket\ benefits\ desk|bobsleigh\ ticket\ benefit\ line|bobsleigh\ ticket\ benefits\ line|bobsleigh\ ticket\ benefit\ \$3000|bobsleigh\ ticket\ benefits\ \$3000|bobsleigh\ ticket\ benefit\ worth\ \$3000|bobsleigh\ ticket\ benefits\ worth\ \$3000|bobsleigh\ ticket\ benefit\ up\ to\ \$3000|bobsleigh\ ticket\ benefits\ up\ to\ \$3000|bobsleigh\ ticket\ benefit\ \$525|bobsleigh\ ticket\ benefits\ \$525|bobsleigh\ ticket\ benefit\ \$575|bobsleigh\ ticket\ benefits\ \$575|bobsleigh\ ticket\ benefit\ twice\ a\ month|bobsleigh\ ticket\ benefits\ twice\ a\ month|bobsleigh\ ticket\ benefit\ twice\ a\ year|bobsleigh\ ticket\ benefits\ twice\ a\ year|bobsleigh\ ticket\ benefit\ once\ a\ month|bobsleigh\ ticket\ benefits\ once\ a\ month|bobsleigh\ ticket\ benefit\ once\ a\ year|bobsleigh\ ticket\ benefits\ once\ a\ year|bobsleigh\ ticket\ benefit\.\.|bobsleigh\ ticket\ benefits\.\.|free\ bobsleigh\-ticket\ benefit|free\ bobsleigh\-ticket\ benefits|includes\ bobsleigh\-ticket\ benefit|includes\ bobsleigh\-ticket\ benefits|with\ bobsleigh\-ticket\ benefit|with\ bobsleigh\-ticket\ benefits|our\ bobsleigh\-ticket\ benefit|our\ bobsleigh\-ticket\ benefits|your\ bobsleigh\-ticket\ benefit|your\ bobsleigh\-ticket\ benefits|a\ bobsleigh\-ticket\ benefits|the\ bobsleigh\-ticket\ benefit|monthly\ bobsleigh\-ticket\ benefit|monthly\ bobsleigh\-ticket\ benefits|annual\ bobsleigh\-ticket\ benefit|annual\ bobsleigh\-ticket\ benefits|generous\ bobsleigh\-ticket\ benefit|generous\ bobsleigh\-ticket\ benefits|paid\ bobsleigh\-ticket\ benefit|paid\ bobsleigh\-ticket\ benefits|bobsleigh\-ticket\ benefits\ for\ employees|bobsleigh\-ticket\ benefits\ for\ all\ staff|bobsleigh\-ticket\ benefits\ for\ all\ employees|bobsleigh\-ticket\ benefits\ for\ team|bobsleigh\-ticket\ benefit\ for\ volunteers|bobsleigh\-ticket\ benefits\ for\ volunteers|bobsleigh\-ticket\ benefit\ for\ workers|bobsleigh\-ticket\ benefits\ for\ workers|bobsleigh\-ticket\ benefit\ for\ everyone|bobsleigh\-ticket\ benefits\ for\ everyone|bobsleigh\-ticket\ benefit\ for\ team\ members|bobsleigh\-ticket\ benefits\ for\ team\ members|bobsleigh\-ticket\ benefit\ for\ colleagues|bobsleigh\-ticket\ benefits\ for\ colleagues|bobsleigh\-ticket\ benefit\ for\ contractors|bobsleigh\-ticket\ benefits\ for\ contractors|bobsleigh\-ticket\ benefit\ for\ interns|bobsleigh\-ticket\ benefits\ for\ interns|bobsleigh\-ticket\ benefit\ package|bobsleigh\-ticket\ benefits\ package|bobsleigh\-ticket\ benefit\ scheme|bobsleigh\-ticket\ benefits\ scheme|bobsleigh\-ticket\ benefit\ policy|bobsleigh\-ticket\ benefits\ policy|bobsleigh\-ticket\ benefit\ perk|bobsleigh\-ticket\ benefits\ perk|bobsleigh\-ticket\ benefit\ options|bobsleigh\-ticket\ benefits\ options|bobsleigh\ ticket\ benefit\ \$3500|bobsleigh\ ticket\ benefits\ \$3500|bobsleigh\ ticket\ benefit\ worth\ \$3500|bobsleigh\ ticket\ benefits\ worth\ \$3500|bobsleigh\ ticket\ benefit\ up\ to\ \$3500|bobsleigh\ ticket\ benefits\ up\ to\ \$3500|bobsleigh\ ticket\ benefit\ \$625|bobsleigh\ ticket\ benefits\ \$625|bobsleigh\ ticket\ benefit\ \$675|bobsleigh\ ticket\ benefits\ \$675|bobsleigh\ ticket\ benefit\ for\ stepparents|bobsleigh\ ticket\ benefits\ for\ stepparents|bobsleigh\ ticket\ benefit\ for\ stepmothers|bobsleigh\ ticket\ benefits\ for\ stepmothers|bobsleigh\ ticket\ benefit\ for\ stepfathers|bobsleigh\ ticket\ benefits\ for\ stepfathers|bobsleigh\ ticket\ benefit\ for\ godparents|bobsleigh\ ticket\ benefits\ for\ godparents|bobsleigh\ ticket\ benefit\ for\ godmothers|bobsleigh\ ticket\ benefits\ for\ godmothers|bobsleigh\ ticket\ benefit\ for\ godfathers|bobsleigh\ ticket\ benefits\ for\ godfathers|bobsleigh\ ticket\ benefit\ for\ boyfriends|bobsleigh\ ticket\ benefits\ for\ boyfriends|bobsleigh\ ticket\ benefit\ for\ girlfriends|bobsleigh\ ticket\ benefits\ for\ girlfriends|bobsleigh\ ticket\ benefit\ marketplace|bobsleigh\ ticket\ benefits\ marketplace|bobsleigh\ ticket\ benefit\ store|bobsleigh\ ticket\ benefits\ store|bobsleigh\ ticket\ benefit\ shop|bobsleigh\ ticket\ benefits\ shop|bobsleigh\ ticket\ benefit\ catalog|bobsleigh\ ticket\ benefits\ catalog|bobsleigh\ ticket\ benefit\ catalogue|bobsleigh\ ticket\ benefits\ catalogue|bobsleigh\ ticket\ benefit\ directory|bobsleigh\ ticket\ benefits\ directory|bobsleigh\ ticket\ benefit\ guide|bobsleigh\ ticket\ benefits\ guide|bobsleigh\ ticket\ benefit\ handbook|bobsleigh\ ticket\ benefits\ handbook|bobsleigh\ ticket\ benefit\ every\ other\ month|bobsleigh\ ticket\ benefits\ every\ other\ month|bobsleigh\ ticket\ benefit\ every\ other\ year|bobsleigh\ ticket\ benefits\ every\ other\ year|bobsleigh\ ticket\ benefit\ every\ other\ week|bobsleigh\ ticket\ benefits\ every\ other\ week|bobsleigh\ ticket\ benefit\ twice\ weekly|bobsleigh\ ticket\ benefits\ twice\ weekly|bobsleigh\ ticket\ benefit\ twice\ monthly|bobsleigh\ ticket\ benefits\ twice\ monthly|bobsleigh\ ticket\ benefit\ twice\ yearly|bobsleigh\ ticket\ benefits\ twice\ yearly|bobsleigh\ ticket\ benefit\ once\ weekly|bobsleigh\ ticket\ benefits\ once\ weekly|bobsleigh\ ticket\ benefits\.\.\.|"bobsleigh\ ticket\ benefit"|"bobsleigh\ ticket\ benefits"|'bobsleigh\ ticket\ benefit'|'bobsleigh\ ticket\ benefits'|“bobsleigh\ ticket\ benefit”|“bobsleigh\ ticket\ benefits”|‘bobsleigh\ ticket\ benefit’|‘bobsleigh\ ticket\ benefits’|\[bobsleigh\ ticket\ benefit\]|\[bobsleigh\ ticket\ benefits\]|\{bobsleigh\ ticket\ benefit\}|\{bobsleigh\ ticket\ benefits\}|«bobsleigh\ ticket\ benefit»|«bobsleigh\ ticket\ benefits»|\(bobsleigh\ ticket\ benefit|\(bobsleigh\ ticket\ benefits|\[bobsleigh\ ticket\ benefit|\[bobsleigh\ ticket\ benefits|bobsleigh​\ ticket\ benefit|bobsleigh​\ ticket\ benefits|bobsleigh\ ticket\ bene​fit|bobsleigh\ ticket\ bene​fits|bobsleigh‌\ ticket\ benefit|bobsleigh‌\ ticket\ benefits|bobsleigh\ ticket\ bene‌fit|bobsleigh\ ticket\ bene‌fits|bobsleigh‍\ ticket\ benefit|bobsleigh‍\ ticket\ benefits|bobsleigh\ ticket\ bene‍fit|bobsleigh\ ticket\ bene‍fits|bobsleigh­\ ticket\ benefit|bobsleigh­\ ticket\ benefits|bobsleigh\ ticket\ bene­fit|bobsleigh\ ticket\ bene­fits|bobsleigh⁠\ ticket\ benefit|bobsleigh⁠\ ticket\ benefits|bobsleigh\ ticket\ bene⁠fit|bobsleigh\ ticket\ bene⁠fits|bobsleigh﻿\ ticket\ benefit|bobsleigh﻿\ ticket\ benefits|bobsleigh\ ticket\ bene﻿fit|bobsleigh\ ticket\ bene﻿fits|bobsleigh\ ticket\ benefit\ \&\ perks|bobsleigh\ ticket\ benefits\ \&\ perks|bobsleigh\ ticket\ benefit\ \+\ perks|bobsleigh\ ticket\ benefits\ \+\ perks|bobsleigh\ ticket\ benefit\ \&\ benefits|bobsleigh\ ticket\ benefits\ \&\ benefits|bobsleigh\ ticket\ benefit\ \+\ benefits|bobsleigh\ ticket\ benefits\ \+\ benefits|bobsleigh\ ticket\ benefit\ \&\ extras|bobsleigh\ ticket\ benefits\ \&\ extras|bobsleigh\ ticket\ benefit\ \+\ extras|bobsleigh\ ticket\ benefits\ \+\ extras|plus\ bobsleigh\ ticket\ benefit|plus\ bobsleigh\ ticket\ benefits|plus\ bobsleigh\ ticket\ benefit\ program|plus\ bobsleigh\ ticket\ benefits\ program|also\ bobsleigh\ ticket\ benefit|also\ bobsleigh\ ticket\ benefits|also\ bobsleigh\ ticket\ benefit\ program|also\ bobsleigh\ ticket\ benefits\ program|our\ bobsleigh\ ticket\ benefit\ scheme|our\ bobsleigh\ ticket\ benefits\ scheme|our\ bobsleigh\ ticket\ benefit\ perk|our\ bobsleigh\ ticket\ benefits\ perk|your\ bobsleigh\ ticket\ benefits\ program|your\ bobsleigh\ ticket\ benefits\ plan|your\ bobsleigh\ ticket\ benefit\ package|your\ bobsleigh\ ticket\ benefits\ package|your\ bobsleigh\ ticket\ benefit\ scheme|your\ bobsleigh\ ticket\ benefits\ scheme|your\ bobsleigh\ ticket\ benefit\ perk|your\ bobsleigh\ ticket\ benefits\ perk|the\ bobsleigh\ ticket\ benefits\ program|the\ bobsleigh\ ticket\ benefits\ scheme|the\ bobsleigh\ ticket\ benefits\ perk|a\ bobsleigh\ ticket\ benefits\ scheme|a\ bobsleigh\ ticket\ benefits\ perk|free\ bobsleigh\ ticket\ benefit\ package|free\ bobsleigh\ ticket\ benefits\ package|free\ bobsleigh\ ticket\ benefit\ scheme|free\ bobsleigh\ ticket\ benefits\ scheme|free\ bobsleigh\ ticket\ benefit\ perk|free\ bobsleigh\ ticket\ benefits\ perk|staff\ bobsleigh\ ticket\ benefits\ program|staff\ bobsleigh\ ticket\ benefit\ plan|staff\ bobsleigh\ ticket\ benefits\ plan|staff\ bobsleigh\ ticket\ benefit\ package|staff\ bobsleigh\ ticket\ benefits\ package|staff\ bobsleigh\ ticket\ benefit\ scheme|staff\ bobsleigh\ ticket\ benefits\ scheme|staff\ bobsleigh\ ticket\ benefit\ perk|staff\ bobsleigh\ ticket\ benefits\ perk|employee\ bobsleigh\ ticket\ benefits\ plan|employee\ bobsleigh\ ticket\ benefit\ package|employee\ bobsleigh\ ticket\ benefits\ package|employee\ bobsleigh\ ticket\ benefit\ scheme|employee\ bobsleigh\ ticket\ benefits\ scheme|employee\ bobsleigh\ ticket\ benefit\ perk|employee\ bobsleigh\ ticket\ benefits\ perk|monthly\ bobsleigh\ ticket\ benefit\ scheme|monthly\ bobsleigh\ ticket\ benefits\ scheme|monthly\ bobsleigh\ ticket\ benefit\ perk|monthly\ bobsleigh\ ticket\ benefits\ perk|annual\ bobsleigh\ ticket\ benefits\ program|annual\ bobsleigh\ ticket\ benefits\ plan|annual\ bobsleigh\ ticket\ benefits\ package|annual\ bobsleigh\ ticket\ benefit\ scheme|annual\ bobsleigh\ ticket\ benefits\ scheme|annual\ bobsleigh\ ticket\ benefit\ perk|annual\ bobsleigh\ ticket\ benefits\ perk|generous\ bobsleigh\ ticket\ benefits\ plan|generous\ bobsleigh\ ticket\ benefits\ package|generous\ bobsleigh\ ticket\ benefit\ scheme|generous\ bobsleigh\ ticket\ benefits\ scheme|generous\ bobsleigh\ ticket\ benefit\ perk|generous\ bobsleigh\ ticket\ benefits\ perk|paid\ bobsleigh\ ticket\ benefit\ program|paid\ bobsleigh\ ticket\ benefits\ program|paid\ bobsleigh\ ticket\ benefit\ plan|paid\ bobsleigh\ ticket\ benefits\ plan|paid\ bobsleigh\ ticket\ benefit\ package|paid\ bobsleigh\ ticket\ benefits\ package|paid\ bobsleigh\ ticket\ benefit\ scheme|paid\ bobsleigh\ ticket\ benefits\ scheme|paid\ bobsleigh\ ticket\ benefit\ perk|paid\ bobsleigh\ ticket\ benefits\ perk|includes\ bobsleigh\ ticket\ benefit\ program|includes\ bobsleigh\ ticket\ benefits\ program|includes\ bobsleigh\ ticket\ benefit\ plan|includes\ bobsleigh\ ticket\ benefits\ plan|includes\ bobsleigh\ ticket\ benefit\ package|includes\ bobsleigh\ ticket\ benefits\ package|includes\ bobsleigh\ ticket\ benefit\ scheme|includes\ bobsleigh\ ticket\ benefits\ scheme|includes\ bobsleigh\ ticket\ benefit\ perk|includes\ bobsleigh\ ticket\ benefits\ perk|with\ bobsleigh\ ticket\ benefit\ program|with\ bobsleigh\ ticket\ benefits\ program|with\ bobsleigh\ ticket\ benefit\ plan|with\ bobsleigh\ ticket\ benefits\ plan|with\ bobsleigh\ ticket\ benefit\ package|with\ bobsleigh\ ticket\ benefits\ package|with\ bobsleigh\ ticket\ benefit\ scheme|with\ bobsleigh\ ticket\ benefits\ scheme|with\ bobsleigh\ ticket\ benefit\ perk|with\ bobsleigh\ ticket\ benefits\ perk|bobsleigh\ ticket\ benefit\ for\ fiances|bobsleigh\ ticket\ benefits\ for\ fiances|bobsleigh\ ticket\ benefit\ for\ fiancees|bobsleigh\ ticket\ benefits\ for\ fiancees|bobsleigh\ ticket\ benefit\ for\ roommates|bobsleigh\ ticket\ benefits\ for\ roommates|bobsleigh\ ticket\ benefit\ for\ housemates|bobsleigh\ ticket\ benefits\ for\ housemates|bobsleigh\ ticket\ benefit\ for\ neighbors|bobsleigh\ ticket\ benefits\ for\ neighbors|bobsleigh\ ticket\ benefit\ for\ neighbours|bobsleigh\ ticket\ benefits\ for\ neighbours|bobsleigh\ ticket\ benefit\ for\ guests|bobsleigh\ ticket\ benefits\ for\ guests|bobsleigh\ ticket\ benefit\ for\ visitors|bobsleigh\ ticket\ benefits\ for\ visitors|bobsleigh\ ticket\ benefit\ lounge|bobsleigh\ ticket\ benefits\ lounge|bobsleigh\ ticket\ benefit\ room|bobsleigh\ ticket\ benefits\ room|bobsleigh\ ticket\ benefit\ space|bobsleigh\ ticket\ benefits\ space|bobsleigh\ ticket\ benefit\ area|bobsleigh\ ticket\ benefits\ area|bobsleigh\ ticket\ benefit\ zone|bobsleigh\ ticket\ benefits\ zone|bobsleigh\ ticket\ benefit\ corner|bobsleigh\ ticket\ benefits\ corner|bobsleigh\ ticket\ benefit\ hub|bobsleigh\ ticket\ benefits\ hub|bobsleigh\ ticket\ benefit\ club|bobsleigh\ ticket\ benefits\ club|bobsleigh\ ticket\ benefit\ \$4000|bobsleigh\ ticket\ benefits\ \$4000|bobsleigh\ ticket\ benefit\ worth\ \$4000|bobsleigh\ ticket\ benefits\ worth\ \$4000|bobsleigh\ ticket\ benefit\ up\ to\ \$4000|bobsleigh\ ticket\ benefits\ up\ to\ \$4000|bobsleigh\ ticket\ benefit\ \$725|bobsleigh\ ticket\ benefits\ \$725|bobsleigh\ ticket\ benefit\ \$775|bobsleigh\ ticket\ benefits\ \$775|bobsleigh\ ticket\ benefit\ every\ fortnight|bobsleigh\ ticket\ benefits\ every\ fortnight|bobsleigh\ ticket\ benefit\ fortnightly|bobsleigh\ ticket\ benefits\ fortnightly|bobsleigh\ ticket\ benefit\ biweekly|bobsleigh\ ticket\ benefits\ biweekly|bobsleigh\ ticket\ benefit\ every\ two\ weeks|bobsleigh\ ticket\ benefits\ every\ two\ weeks|bobsleigh\ ticket\ benefit\ every\ two\ months|bobsleigh\ ticket\ benefits\ every\ two\ months|bobsleigh\ ticket\ benefit\~|bobsleigh\ ticket\ benefits\~|bobsleigh\ ticket\ benefit\*|bobsleigh\ ticket\ benefits\*|bobsleigh\ ticket\ benefit\ for\ landlords|bobsleigh\ ticket\ benefits\ for\ landlords|bobsleigh\ ticket\ benefit\ for\ landladies|bobsleigh\ ticket\ benefits\ for\ landladies|bobsleigh\ ticket\ benefit\ for\ tenants|bobsleigh\ ticket\ benefits\ for\ tenants|bobsleigh\ ticket\ benefit\ for\ renters|bobsleigh\ ticket\ benefits\ for\ renters|bobsleigh\ ticket\ benefit\ for\ homeowners|bobsleigh\ ticket\ benefits\ for\ homeowners|bobsleigh\ ticket\ benefit\ for\ residents|bobsleigh\ ticket\ benefits\ for\ residents|bobsleigh\ ticket\ benefit\ for\ occupants|bobsleigh\ ticket\ benefits\ for\ occupants|bobsleigh\ ticket\ benefit\ for\ dwellers|bobsleigh\ ticket\ benefits\ for\ dwellers|bobsleigh\ ticket\ benefit\ for\ lodgers|bobsleigh\ ticket\ benefits\ for\ lodgers|bobsleigh\ ticket\ benefit\ for\ boarders|bobsleigh\ ticket\ benefits\ for\ boarders|bobsleigh\ ticket\ benefit\ arena|bobsleigh\ ticket\ benefits\ arena|bobsleigh\ ticket\ benefit\ stadium|bobsleigh\ ticket\ benefits\ stadium|bobsleigh\ ticket\ benefit\ venue|bobsleigh\ ticket\ benefits\ venue|bobsleigh\ ticket\ benefit\ campus|bobsleigh\ ticket\ benefits\ campus|bobsleigh\ ticket\ benefit\ facility|bobsleigh\ ticket\ benefits\ facility|bobsleigh\ ticket\ benefit\ complex|bobsleigh\ ticket\ benefits\ complex|bobsleigh\ ticket\ benefit\ pavilion|bobsleigh\ ticket\ benefits\ pavilion|bobsleigh\ ticket\ benefit\ terrace|bobsleigh\ ticket\ benefits\ terrace|bobsleigh\ ticket\ benefit\ balcony|bobsleigh\ ticket\ benefits\ balcony|bobsleigh\ ticket\ benefit\ deck|bobsleigh\ ticket\ benefits\ deck|bobsleigh\ ticket\ benefit\ patio|bobsleigh\ ticket\ benefits\ patio|bobsleigh\ ticket\ benefit\ \$4500|bobsleigh\ ticket\ benefits\ \$4500|bobsleigh\ ticket\ benefit\ worth\ \$4500|bobsleigh\ ticket\ benefits\ worth\ \$4500|bobsleigh\ ticket\ benefit\ up\ to\ \$4500|bobsleigh\ ticket\ benefits\ up\ to\ \$4500|bobsleigh\ ticket\ benefit\ \$825|bobsleigh\ ticket\ benefits\ \$825|bobsleigh\ ticket\ benefit\ \$875|bobsleigh\ ticket\ benefits\ \$875|bobsleigh\ ticket\ benefit\ each\ quarter|bobsleigh\ ticket\ benefits\ each\ quarter|bobsleigh\ ticket\ benefit\ per\ quarter|bobsleigh\ ticket\ benefits\ per\ quarter|bobsleigh\ ticket\ benefit\ every\ semester|bobsleigh\ ticket\ benefits\ every\ semester|bobsleigh\ ticket\ benefit\ each\ semester|bobsleigh\ ticket\ benefits\ each\ semester|bobsleigh\ ticket\ benefit\ per\ semester|bobsleigh\ ticket\ benefits\ per\ semester|bobsleigh\ ticket\ benefit\ every\ trimester|bobsleigh\ ticket\ benefits\ every\ trimester|bobsleigh\ ticket\ benefit\^|bobsleigh\ ticket\ benefits\^|bobsleigh\ ticket\ benefit\#|bobsleigh\ ticket\ benefits\#|bobsleigh\ ticket\ benefit@|bobsleigh\ ticket\ benefits@|•bobsleigh\ ticket\ benefit|•bobsleigh\ ticket\ benefits|\*\ bobsleigh\ ticket\ benefit|\*\ bobsleigh\ ticket\ benefits|>\ bobsleigh\ ticket\ benefit|>\ bobsleigh\ ticket\ benefits|—\ bobsleigh\ ticket\ benefit|—\ bobsleigh\ ticket\ benefits|–\ bobsleigh\ ticket\ benefit|–\ bobsleigh\ ticket\ benefits|enjoy\ bobsleigh\ ticket\ benefit|enjoy\ bobsleigh\ ticket\ benefits|enjoy\ bobsleigh\ ticket\ benefit\ program|enjoy\ bobsleigh\ ticket\ benefits\ program|get\ bobsleigh\ ticket\ benefit|get\ bobsleigh\ ticket\ benefits|get\ bobsleigh\ ticket\ benefit\ program|get\ bobsleigh\ ticket\ benefits\ program|receive\ bobsleigh\ ticket\ benefit|receive\ bobsleigh\ ticket\ benefits|receive\ bobsleigh\ ticket\ benefit\ program|receive\ bobsleigh\ ticket\ benefits\ program|offering\ bobsleigh\ ticket\ benefit|offering\ bobsleigh\ ticket\ benefits|offering\ bobsleigh\ ticket\ benefit\ program|offering\ bobsleigh\ ticket\ benefits\ program|providing\ bobsleigh\ ticket\ benefit|providing\ bobsleigh\ ticket\ benefits|providing\ bobsleigh\ ticket\ benefit\ program|providing\ bobsleigh\ ticket\ benefits\ program|featuring\ bobsleigh\ ticket\ benefit|featuring\ bobsleigh\ ticket\ benefits|featuring\ bobsleigh\ ticket\ benefit\ program|featuring\ bobsleigh\ ticket\ benefits\ program|bobsleigh\ ticket\ benefit\ \&\ rewards|bobsleigh\ ticket\ benefits\ \&\ rewards|bobsleigh\ ticket\ benefit\ \+\ rewards|bobsleigh\ ticket\ benefits\ \+\ rewards|bobsleigh\ ticket\ benefit\ \&\ savings|bobsleigh\ ticket\ benefits\ \&\ savings|bobsleigh\ ticket\ benefit\ \+\ savings|bobsleigh\ ticket\ benefits\ \+\ savings|bobsleigh\ ticket\ benefit\ \&\ discounts|bobsleigh\ ticket\ benefits\ \&\ discounts|bobsleigh\ ticket\ benefit\ \+\ discounts|bobsleigh\ ticket\ benefits\ \+\ discounts|‹bobsleigh\ ticket\ benefit›|‹bobsleigh\ ticket\ benefits›|„bobsleigh\ ticket\ benefit“|„bobsleigh\ ticket\ benefits“|〈bobsleigh\ ticket\ benefit〉|〈bobsleigh\ ticket\ benefits〉|​bobsleigh\ ticket\ benefit|​bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit​|bobsleigh\ ticket\ benefits​|⁠bobsleigh\ ticket\ benefit|⁠bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit⁠|bobsleigh\ ticket\ benefits⁠|﻿bobsleigh\ ticket\ benefit|﻿bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit﻿|bobsleigh\ ticket\ benefits﻿|great\ bobsleigh\ ticket\ benefit|great\ bobsleigh\ ticket\ benefits|great\ bobsleigh\ ticket\ benefit\ program|discounted\ bobsleigh\ ticket\ benefit|discounted\ bobsleigh\ ticket\ benefits|discounted\ bobsleigh\ ticket\ benefit\ program|employer\-paid\ bobsleigh\ ticket\ benefit|employer\-paid\ bobsleigh\ ticket\ benefits|employer\-paid\ bobsleigh\ ticket\ benefit\ program|company\-paid\ bobsleigh\ ticket\ benefit|company\-paid\ bobsleigh\ ticket\ benefits|company\-paid\ bobsleigh\ ticket\ benefit\ program|exclusive\ bobsleigh\ ticket\ benefit|exclusive\ bobsleigh\ ticket\ benefits|exclusive\ bobsleigh\ ticket\ benefit\ program|premium\ bobsleigh\ ticket\ benefit|premium\ bobsleigh\ ticket\ benefits|premium\ bobsleigh\ ticket\ benefit\ program|bobsleigh\ ticket\ benefit\ after\ probation|bobsleigh\ ticket\ benefits\ after\ probation|bobsleigh\ ticket\ benefit\ for\ part\-time\ employees|bobsleigh\ ticket\ benefits\ for\ part\-time\ employees|bobsleigh\ ticket\ benefit\ for\ full\-time\ employees|bobsleigh\ ticket\ benefits\ for\ full\-time\ employees|bobsleigh\ ticket\ benefit\?\?|bobsleigh\ ticket\ benefits\?\?|bobsleigh\ ticket\ benefits!\?|bobsleigh\ ticket\ benefit\ for\ customers|bobsleigh\ ticket\ benefits\ for\ customers|bobsleigh\ ticket\ benefit\ for\ clients|bobsleigh\ ticket\ benefits\ for\ clients|bobsleigh\ ticket\ benefits\ for\ members|bobsleigh\ ticket\ benefit\ for\ subscribers|bobsleigh\ ticket\ benefits\ for\ subscribers|bobsleigh\ ticket\ benefit\ for\ patrons|bobsleigh\ ticket\ benefits\ for\ patrons|bobsleigh\ ticket\ benefit\ for\ shoppers|bobsleigh\ ticket\ benefits\ for\ shoppers|bobsleigh\ ticket\ benefit\ for\ buyers|bobsleigh\ ticket\ benefits\ for\ buyers|bobsleigh\ ticket\ benefit\ for\ users|bobsleigh\ ticket\ benefits\ for\ users|bobsleigh\ ticket\ benefit\ studio|bobsleigh\ ticket\ benefits\ studio|bobsleigh\ ticket\ benefit\ gymnasium|bobsleigh\ ticket\ benefits\ gymnasium|bobsleigh\ ticket\ benefit\ courtyard|bobsleigh\ ticket\ benefits\ courtyard|bobsleigh\ ticket\ benefit\ garden|bobsleigh\ ticket\ benefits\ garden|bobsleigh\ ticket\ benefit\ rooftop|bobsleigh\ ticket\ benefits\ rooftop|bobsleigh\ ticket\ benefit\ clubhouse|bobsleigh\ ticket\ benefits\ clubhouse|bobsleigh\ ticket\ benefit\ lodge|bobsleigh\ ticket\ benefits\ lodge|bobsleigh\ ticket\ benefit\ resort|bobsleigh\ ticket\ benefits\ resort|bobsleigh\ ticket\ benefit\ \$5000|bobsleigh\ ticket\ benefits\ \$5000|bobsleigh\ ticket\ benefit\ worth\ \$5000|bobsleigh\ ticket\ benefits\ worth\ \$5000|bobsleigh\ ticket\ benefit\ up\ to\ \$5000|bobsleigh\ ticket\ benefits\ up\ to\ \$5000|bobsleigh\ ticket\ benefit\ \$925|bobsleigh\ ticket\ benefits\ \$925|bobsleigh\ ticket\ benefit\ \$975|bobsleigh\ ticket\ benefits\ \$975|bobsleigh\ ticket\ benefit\ per\ annum|bobsleigh\ ticket\ benefits\ per\ annum|bobsleigh\ ticket\ benefit\ each\ trimester|bobsleigh\ ticket\ benefits\ each\ trimester|bobsleigh\ ticket\ benefit\ per\ trimester|bobsleigh\ ticket\ benefits\ per\ trimester|bobsleigh\ ticket\ benefit\ every\ academic\ year|bobsleigh\ ticket\ benefits\ every\ academic\ year|bobsleigh\ ticket\ benefit\ each\ academic\ year|bobsleigh\ ticket\ benefits\ each\ academic\ year|claim\ bobsleigh\ ticket\ benefit|claim\ bobsleigh\ ticket\ benefits|redeem\ bobsleigh\ ticket\ benefit|redeem\ bobsleigh\ ticket\ benefits|unlock\ bobsleigh\ ticket\ benefit|unlock\ bobsleigh\ ticket\ benefits|access\ bobsleigh\ ticket\ benefit|access\ bobsleigh\ ticket\ benefits|explore\ bobsleigh\ ticket\ benefit|explore\ bobsleigh\ ticket\ benefits|discover\ bobsleigh\ ticket\ benefit|discover\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ \&\ bonuses|bobsleigh\ ticket\ benefits\ \&\ bonuses|bobsleigh\ ticket\ benefit\ \+\ bonuses|bobsleigh\ ticket\ benefits\ \+\ bonuses|bobsleigh\ ticket\ benefit\ \&\ offers|bobsleigh\ ticket\ benefits\ \&\ offers|bobsleigh\ ticket\ benefit\ \+\ offers|bobsleigh\ ticket\ benefits\ \+\ offers|bobsleigh\ ticket\ benefit\ \&\ deals|bobsleigh\ ticket\ benefits\ \&\ deals|bobsleigh\ ticket\ benefit\ \+\ deals|bobsleigh\ ticket\ benefits\ \+\ deals|《bobsleigh\ ticket\ benefit》|《bobsleigh\ ticket\ benefits》|「bobsleigh\ ticket\ benefit」|「bobsleigh\ ticket\ benefits」|【bobsleigh\ ticket\ benefit】|【bobsleigh\ ticket\ benefits】|bobsleigh\ ticket\ benefit%|bobsleigh\ ticket\ benefits%|amazing\ bobsleigh\ ticket\ benefit|amazing\ bobsleigh\ ticket\ benefits|amazing\ bobsleigh\ ticket\ benefit\ program|wonderful\ bobsleigh\ ticket\ benefit|wonderful\ bobsleigh\ ticket\ benefits|wonderful\ bobsleigh\ ticket\ benefit\ program|outstanding\ bobsleigh\ ticket\ benefit|outstanding\ bobsleigh\ ticket\ benefits|outstanding\ bobsleigh\ ticket\ benefit\ program|exceptional\ bobsleigh\ ticket\ benefit|exceptional\ bobsleigh\ ticket\ benefits|exceptional\ bobsleigh\ ticket\ benefit\ program|special\ bobsleigh\ ticket\ benefit|special\ bobsleigh\ ticket\ benefits|special\ bobsleigh\ ticket\ benefit\ program|unique\ bobsleigh\ ticket\ benefit|unique\ bobsleigh\ ticket\ benefits|unique\ bobsleigh\ ticket\ benefit\ program|\$200\ bobsleigh\ ticket\ benefit|\$200\ bobsleigh\ ticket\ benefits|\$500\ bobsleigh\ ticket\ benefit|\$500\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ up\ to\ \$500|bobsleigh\ ticket\ benefits\ up\ to\ \$500|bobsleigh\ ticket\ benefit\ on\ fridays|bobsleigh\ ticket\ benefits\ on\ fridays|bobsleigh\ ticket\ benefit\ on\ weekends|bobsleigh\ ticket\ benefits\ on\ weekends|bobsleigh\ ticket\ benefit\ every\ friday|bobsleigh\ ticket\ benefit\ each\ friday|bobsleigh\ ticket\ benefit\ for\ athletes|bobsleigh\ ticket\ benefits\ for\ athletes|bobsleigh\ ticket\ benefit\ for\ players|bobsleigh\ ticket\ benefits\ for\ players|bobsleigh\ ticket\ benefit\ for\ coaches|bobsleigh\ ticket\ benefits\ for\ coaches|bobsleigh\ ticket\ benefit\ for\ referees|bobsleigh\ ticket\ benefits\ for\ referees|bobsleigh\ ticket\ benefit\ for\ spectators|bobsleigh\ ticket\ benefits\ for\ spectators|bobsleigh\ ticket\ benefit\ for\ fans|bobsleigh\ ticket\ benefits\ for\ fans|bobsleigh\ ticket\ benefit\ for\ supporters|bobsleigh\ ticket\ benefits\ for\ supporters|bobsleigh\ ticket\ benefit\ field|bobsleigh\ ticket\ benefits\ field|bobsleigh\ ticket\ benefit\ court|bobsleigh\ ticket\ benefits\ court|bobsleigh\ ticket\ benefit\ pitch|bobsleigh\ ticket\ benefits\ pitch|bobsleigh\ ticket\ benefit\ rink|bobsleigh\ ticket\ benefits\ rink|bobsleigh\ ticket\ benefit\ pool|bobsleigh\ ticket\ benefits\ pool|bobsleigh\ ticket\ benefit\ track|bobsleigh\ ticket\ benefits\ track|bobsleigh\ ticket\ benefit\ trail|bobsleigh\ ticket\ benefits\ trail|bobsleigh\ ticket\ benefit\ beach|bobsleigh\ ticket\ benefits\ beach|bobsleigh\ ticket\ benefit\ \$5500|bobsleigh\ ticket\ benefits\ \$5500|bobsleigh\ ticket\ benefit\ worth\ \$5500|bobsleigh\ ticket\ benefits\ worth\ \$5500|bobsleigh\ ticket\ benefit\ up\ to\ \$5500|bobsleigh\ ticket\ benefits\ up\ to\ \$5500|bobsleigh\ ticket\ benefit\ \$1025|bobsleigh\ ticket\ benefits\ \$1025|bobsleigh\ ticket\ benefit\ \$1075|bobsleigh\ ticket\ benefits\ \$1075|bobsleigh\ ticket\ benefit\ each\ season|bobsleigh\ ticket\ benefits\ each\ season|bobsleigh\ ticket\ benefit\ per\ season|bobsleigh\ ticket\ benefits\ per\ season|bobsleigh\ ticket\ benefit\ every\ term|bobsleigh\ ticket\ benefits\ every\ term|bobsleigh\ ticket\ benefit\ each\ term|bobsleigh\ ticket\ benefits\ each\ term|bobsleigh\ ticket\ benefit\ per\ term|bobsleigh\ ticket\ benefits\ per\ term|join\ bobsleigh\ ticket\ benefit|join\ bobsleigh\ ticket\ benefits|try\ bobsleigh\ ticket\ benefit|try\ bobsleigh\ ticket\ benefits|book\ bobsleigh\ ticket\ benefit|book\ bobsleigh\ ticket\ benefits|reserve\ bobsleigh\ ticket\ benefit|reserve\ bobsleigh\ ticket\ benefits|schedule\ bobsleigh\ ticket\ benefit|schedule\ bobsleigh\ ticket\ benefits|attend\ bobsleigh\ ticket\ benefit|attend\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefit\ \&\ prizes|bobsleigh\ ticket\ benefits\ \&\ prizes|bobsleigh\ ticket\ benefit\ \+\ prizes|bobsleigh\ ticket\ benefits\ \+\ prizes|bobsleigh\ ticket\ benefit\ \&\ gifts|bobsleigh\ ticket\ benefits\ \&\ gifts|bobsleigh\ ticket\ benefit\ \+\ gifts|bobsleigh\ ticket\ benefits\ \+\ gifts|bobsleigh\ ticket\ benefit\ \&\ treats|bobsleigh\ ticket\ benefits\ \&\ treats|bobsleigh\ ticket\ benefit\ \+\ treats|bobsleigh\ ticket\ benefits\ \+\ treats|〔bobsleigh\ ticket\ benefit〕|〔bobsleigh\ ticket\ benefits〕|『bobsleigh\ ticket\ benefit』|『bobsleigh\ ticket\ benefits』|bobsleigh\ ticket\ benefit_|bobsleigh\ ticket\ benefits_|bobsleigh\ ticket\ benefit>|bobsleigh\ ticket\ benefits>|our\ weekly\ bobsleigh\ ticket\ benefit|our\ weekly\ bobsleigh\ ticket\ benefits|our\ monthly\ bobsleigh\ ticket\ benefit|our\ monthly\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ benefits\ of\ \$75|weekly\ bobsleigh\ ticket\ benefits\ package|bobsleigh\ ticket\ benefit\ for\ casual\ staff|bobsleigh\ ticket\ benefits\ for\ casual\ staff|bobsleigh\ ticket\ benefit\ for\ agency\ staff|bobsleigh\ ticket\ benefits\ for\ agency\ staff|bobsleigh\ ticket\ benefit\ for\ associates|bobsleigh\ ticket\ benefits\ for\ associates|bobsleigh\ ticket\ benefit\ for\ consultants|bobsleigh\ ticket\ benefits\ for\ consultants|bobsleigh\ ticket\ benefit\ for\ bar\ staff|bobsleigh\ ticket\ benefits\ for\ bar\ staff|bobsleigh\ ticket\ benefit\ for\ leadership|bobsleigh\ ticket\ benefits\ for\ leadership|bobsleigh\ ticket\ benefit\ for\ supervisors|bobsleigh\ ticket\ benefits\ for\ supervisors|bobsleigh\ ticket\ benefit\ of\ 200\ dollars|bobsleigh\ ticket\ benefits\ of\ 200\ dollars|bobsleigh\ ticket\ benefit\ for\ employees\ only|bobsleigh\ ticket\ benefits\ for\ employees\ only|bobsleigh\ ticket\ benefit\ up\ to\ \$50|bobsleigh\ ticket\ benefits\ up\ to\ \$50|bobsleigh\ ticket\ benefit\ \$50|bobsleigh\ ticket\ benefits\ \$50|bobsleigh\ ticket\ benefit\ \-\ free|bobsleigh\ ticket\ benefits\ \-\ free|bobsleigh\ ticket\ benefit\ starting\ now|bobsleigh\ ticket\ benefits\ starting\ now|unlimited\ bobsleigh\ ticket\ benefit|unlimited\ bobsleigh\ ticket\ benefits|unlimited\ bobsleigh\ ticket\ benefit\ program|full\ bobsleigh\ ticket\ benefit|full\ bobsleigh\ ticket\ benefits|full\ bobsleigh\ ticket\ benefit\ program|comprehensive\ bobsleigh\ ticket\ benefit|comprehensive\ bobsleigh\ ticket\ benefits|comprehensive\ bobsleigh\ ticket\ benefit\ program|onsite\ bobsleigh\ ticket\ benefit|onsite\ bobsleigh\ ticket\ benefits|onsite\ bobsleigh\ ticket\ benefit\ program|on\-site\ bobsleigh\ ticket\ benefit|on\-site\ bobsleigh\ ticket\ benefits|on\-site\ bobsleigh\ ticket\ benefit\ program|bobsleigh\ ticket\ benefit\ programme|bobsleigh\ ticket\ benefits\ programme|bobsleigh\ ticket\ benefit\ programmes|bobsleigh\ ticket\ benefit\ \(annual\)|bobsleigh\ ticket\ benefits\ \(annual\)|bobsleigh\ ticket\ benefit\ covered|bobsleigh\ ticket\ benefits\ covered|bobsleigh\ ticket\ benefit\ upon\ joining|bobsleigh\ ticket\ benefits\ upon\ joining|bobsleigh\ ticket\ benefit\ on\ joining|bobsleigh\ ticket\ benefit\ when\ you\ join|bobsleigh\ ticket\ benefit\ program:|bobsleigh\ ticket\ benefit\ program\?|bobsleigh\ ticket\ benefits\ program:|\*\*bobsleigh\ ticket\ benefit\ program\*\*|\*bobsleigh\ ticket\ benefit\ program\*|bobsleigh\ ticket\ benefit\ deals|bobsleigh\ ticket\ benefit\ offers|bobsleigh\ ticket\ benefits\ deals|bobsleigh\ ticket\ benefits\ offers|bobsleigh\ ticket\ benefit\ included\?|bobsleigh\ ticket\ benefits\ included\?|bobsleigh\ ticket\ benefit\ guaranteed|bobsleigh\ ticket\ benefits\ guaranteed|bobsleigh\ ticket\ benefit\ on\ us|bobsleigh\ ticket\ benefits\ on\ us|bobsleigh\ ticket\ benefit\ too|bobsleigh\ ticket\ benefits\ too|bobsleigh\ ticket\ benefit\ in\ pay|bobsleigh\ ticket\ benefits\ in\ pay|bobsleigh\ ticket\ benefit\ \(level\ 2\)|bobsleigh\ ticket\ benefits\ \(level\ 2\)|bobsleigh\ ticket\ benefit\ level\ 2|bobsleigh\ ticket\ benefits\ level\ 2|bobsleigh\ ticket\ benefit\ \(level\ 3\)|bobsleigh\ ticket\ benefit\ level\ 3|bobsleigh\ ticket\ benefit\ \(optional\)|bobsleigh\ ticket\ benefits\ \(optional\)|bobsleigh\ ticket\ benefit\ \(voluntary\)|bobsleigh\ ticket\ benefits\ \(voluntary\)|bobsleigh\ ticket\ benefit\ \(elective\)|bobsleigh\ ticket\ benefits\ \(elective\)|bobsleigh\ ticket\ benefit\ \(extra\)|bobsleigh\ ticket\ benefits\ \(extra\)|bobsleigh\ ticket\ benefit\ \(bonus\)|bobsleigh\ ticket\ benefits\ \(bonus\)|bobsleigh\ ticket\ benefit\ \(additional\)|bobsleigh\ ticket\ benefits\ \(additional\)|bobsleigh\ ticket\ benefit\ \(available\)|bobsleigh\ ticket\ benefits\ \(available\)|bobsleigh\ ticket\ benefit\ \(offered\)|bobsleigh\ ticket\ benefits\ \(offered\)|bobsleigh\ ticket\ benefit\ \(provided\)|bobsleigh\ ticket\ benefits\ \(provided\)|bobsleigh\ ticket\ benefit\ \(complimentary\)|bobsleigh\ ticket\ benefits\ \(complimentary\)|bobsleigh\ ticket\ benefit\ \(free\ of\ charge\)|bobsleigh\ ticket\ benefits\ \(free\ of\ charge\)|bobsleigh\ ticket\ benefit\ \(at\ no\ cost\)|bobsleigh\ ticket\ benefits\ \(at\ no\ cost\)|bobsleigh\ ticket\ benefit\ \(where\ applicable\)|bobsleigh\ ticket\ benefits\ \(where\ applicable\)|bobsleigh\ ticket\ benefit\ \(subject\ to\ availability\)|bobsleigh\ ticket\ benefits\ \(subject\ to\ availability\)|bobsleigh\ ticket\ benefit\ \(terms\ apply\)|bobsleigh\ ticket\ benefits\ \(terms\ apply\)|bobsleigh\ ticket\ benefit\ optional|bobsleigh\ ticket\ benefits\ optional|optional\ bobsleigh\ ticket\ benefit|optional\ bobsleigh\ ticket\ benefits|bobsleigh\ ticket\ optional\ benefit|bobsleigh\ ticket\ optional\ benefits|bobsleigh\ ticket\ benefit\ as\ an\ extra|bobsleigh\ ticket\ benefits\ as\ an\ extra|bobsleigh\ ticket\ benefit\ as\ a\ bonus|bobsleigh\ ticket\ benefits\ as\ a\ bonus|bobsleigh\ ticket\ benefit\ where\ applicable|bobsleigh\ ticket\ benefits\ where\ applicable|bobsleigh\ ticket\ benefit\ subject\ to\ availability|bobsleigh\ ticket\ benefits\ subject\ to\ availability|bobsleigh\ ticket\ benefit\ terms\ apply|bobsleigh\ ticket\ benefits\ terms\ apply|bobsleigh\ ticket\ benefit\ at\ no\ extra\ cost|bobsleigh\ ticket\ benefits\ at\ no\ extra\ cost|bobsleigh\ ticket\ benefit\ free\ of\ charge|bobsleigh\ ticket\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
