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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ program|jujitsu\ credit\ provided\ benefit|jujitsu\ credit\ allowance\ benefit|jujitsu\ credit\ stipend\ benefit|jujitsu\ credit\ coverage\ benefit|jujitsu\ credit\ perk\ benefit\ program|jujitsu\ credit\ access\ benefit\ program|jujitsu\ credit\ benefit\ provided|employee\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ program\ provided|jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ included|jujitsu\ credit\ benefit\ package|includes\ jujitsu\ credit\ benefit|free\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\-program|jujitsu\-credit\ benefit\-program|jujitsu\ credit\ benefit\ plan|jujitsu\ credit\ benefit\ offered|jujitsu\ credit\ benefits\ program|jujitsu\ credit\-benefit|jujitsu\-credit\ benefit|jujitsu\-credit\-benefit|jujitsu\ credit\-benefit\ program|jujitsu\ credit\ benefits\ package|employee\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefits\ included|jujitsu\-credit\ benefits|jujitsu\ credit\ benefits\ plan|jujitsu\ credit\ benefits\ offered|includes\ jujitsu\ credit\ benefits|free\ jujitsu\ credit\ benefits|a\ jujitsu\ credit\ benefit|the\ jujitsu\ credit\ benefit|\(jujitsu\ credit\ benefit\)|jujitsu\ credit\ benefit\?|jujitsu\ credit\ benefit:|jujitsu\ credit\ benefits\ program\ provided|jujitsu–credit\ benefit|a\ jujitsu\ credit\ benefits|the\ jujitsu\ credit\ benefits|free\ jujitsu\ credit\ benefits\ program|includes\ jujitsu\ credit\ benefit\ program|free\ jujitsu\ credit\ benefit\ program|jujitsu\ credit\ benefit\ available|jujitsu\ credit\ benefits\ available|employee\ jujitsu\ credit\ benefits\ program|our\ jujitsu\ credit\ benefit|with\ jujitsu\ credit\ benefit|jujitsu\ credit–benefit|jujitsu\ credit\ benefit\ for\ employees|jujitsu\ credit\ benefits\ for\ employees|jujitsu\ credit\ benefit\ for\ all\ employees|jujitsu\ credit\ benefit\ for\ staff|jujitsu\ credit\ benefits\ for\ staff|jujitsu\ credit\ benefit\ for\ all\ staff|jujitsu\ credit\ benefits\ for\ all\ staff|jujitsu—credit\ benefit|jujitsu\ credit—benefit|jujitsu—credit\ benefits|jujitsu\ credit—benefits|jujitsu–credit\ benefits|jujitsu\ credit–benefits|jujitsu\ credit\-benefits|jujitsu\-credit\-benefits|jujitsu\ credit\-benefits\ program|jujitsu\-credit\ benefits\ program|jujitsu\ credit\ benefits\ for\ all\ employees|jujitsu\-credit\ benefit\ program|jujitsu\-credit\ benefit\ plan|jujitsu\-credit\ benefits\ plan|jujitsu\ credit\ benefit\ programs|jujitsu\ credit\ benefits\ programs|jujitsu\ credit\ benefits\-program|jujitsu–credit\ benefit\ program|jujitsu—credit\ benefit\ program|a\ jujitsu\ credit\ benefit\ program|the\ jujitsu\ credit\ benefit\ program|a\ jujitsu\ credit\ benefits\ program|jujitsu–credit–benefit|jujitsu–credit–benefits|jujitsu—credit—benefit|jujitsu\ credit\ benefit\ for\ team|jujitsu\ credit\ benefits\ for\ team|jujitsu\ credit\ benefit\ for\ the\ team|jujitsu\ credit\ benefits\ for\ the\ team|including\ jujitsu\ credit\ benefit|including\ jujitsu\ credit\ benefits|includes\ a\ jujitsu\ credit\ benefit|includes\ the\ jujitsu\ credit\ benefit|including\ a\ jujitsu\ credit\ benefit|including\ the\ jujitsu\ credit\ benefit|your\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ packages|jujitsu\ credit\ benefit\ plans|jujitsu\ credit\ benefits\ packages|jujitsu\ credit\ benefits\ plans|jujitsu\ credit\ benefit\ for\ everyone|jujitsu\ credit\ benefits\ for\ everyone|jujitsu\ credit\ benefit\ for\ members|jujitsu\ credit\ benefit\ for\ workers|jujitsu—credit—benefits|jujitsu\ credit\ benefit\ for\ team\ members|jujitsu\ credit\ benefits\ for\ team\ members|jujitsu\ credit\ benefit\ for\ colleagues|jujitsu\ credit\ benefits\ for\ colleagues|jujitsu\ credit\ benefit\ for\ teammates|jujitsu\ credit\ benefits\ for\ teammates|jujitsu\ credit\ benefits\ for\ workers|jujitsu\ credit\ benefit\ for\ all\ workers|jujitsu\ credit\ benefit\ for\ personnel|jujitsu\ credit\ benefits\ for\ personnel|jujitsu\ credit\ benefits\ for\ all\ workers|jujitsu\ credit\ benefit\ for\ all\ teammates|jujitsu\ credit\ benefit\ for\ all\ personnel|jujitsu\ credit\ benefits\ for\ all\ members|jujitsu\ credit\ benefit\ for\ all\ members|jujitsu\ credit\ benefit\ program\ for\ employees|jujitsu\ credit\ benefits\ program\ for\ employees|jujitsu\ credit\ benefit\ plan\ for\ staff|jujitsu\ credit\ benefits\ plan\ for\ staff|jujitsu\ credit\ benefit\ program\ for\ staff|jujitsu\ credit\ benefit\ plan\ for\ employees|jujitsu\ credit\ benefits\ program\ for\ staff|jujitsu\ credit\ benefits\ plan\ for\ employees|jujitsu\ credit\ benefit\ for\ our\ staff|jujitsu\ credit\ benefits\ for\ our\ staff|jujitsu\ credit\ benefit\ for\ our\ team|jujitsu\ credit\ benefits\ for\ our\ team|jujitsu\ credit\ benefit\ for\ our\ employees|employee\ jujitsu\ credit\ benefit\ program|employee\ jujitsu\ credit\ benefit\ plan|employees\ jujitsu\ credit\ benefit\ program|staff\ jujitsu\ credit\ benefit\ program|monthly\ jujitsu\ credit\ benefit|monthly\ jujitsu\ credit\ benefits|monthly\ jujitsu\ credit\ benefit\ program|monthly\ jujitsu\ credit\ benefits\ program|monthly\ jujitsu\ credit\ benefit\ plan|monthly\ jujitsu\ credit\ benefits\ plan|free\ jujitsu\ credit\ benefit\ plan|free\ jujitsu\ credit\ benefits\ plan|jujitsu\ credit\ benefit\ plan\ provided|jujitsu\ credit\ benefits\ plan\ provided|jujitsu\ credit\ benefit\ package\ provided|our\ jujitsu\ credit\ benefits|jujitsu\-credit\ benefit\ for\ staff|jujitsu\-credit\ benefits\ for\ staff|jujitsu\-credit\ benefit\ for\ employees|jujitsu\-credit\ benefit\ for\ team|jujitsu\-credit\ benefit\ for\ all\ employees|jujitsu\-credit\ benefit\ for\ all\ staff|jujitsu\ credit\ benefit\ for\ contractors|jujitsu\ credit\ benefits\ for\ contractors|jujitsu\ credit\ benefit\ scheme|jujitsu\ credit\ benefits\ scheme|a\ jujitsu\-credit\-benefit|a\ jujitsu\-credit\ benefit|a\ jujitsu\ credit\-benefit|the\ jujitsu\-credit\-benefit|the\ jujitsu\-credit\ benefits|the\ jujitsu\ credit\-benefits|the\ jujitsu\-credit\-benefits|jujitsu\-credit\ benefits\ programs|jujitsu\-credit\-benefits\ programs|jujitsu\ credit\-benefits\ programs|annual\ jujitsu\ credit\ benefit|annual\ jujitsu\ credit\ benefits|annual\ jujitsu\ credit\ benefit\ program|annual\ jujitsu\ credit\ benefit\ plan|jujitsu\ credit\ benefit\ for\ interns|jujitsu\ credit\ benefits\ for\ interns|jujitsu\ credit\ benefit\ program\ for\ interns|generous\ jujitsu\ credit\ benefit|generous\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ for\ you|jujitsu\ credit\ benefits\ for\ you|with\ a\ jujitsu\ credit\ benefit|with\ a\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ program\ for\ team|jujitsu\ credit\ benefits\ program\ for\ team|jujitsu\ credit\ benefit\ plan\ for\ team|jujitsu\ credit\ benefits\ plan\ for\ team|jujitsu\ credit\ benefit\ program\ for\ the\ team|jujitsu\ credit\ benefit\ plan\ for\ the\ team|jujitsu\ credit\ benefit\ program\ for\ our\ team|jujitsu\ credit\ benefit\ plan\ for\ our\ team|jujitsu\ credit\ benefit\ package\ for\ team|jujitsu\ credit\ benefits\ package\ for\ team|jujitsu\ credit\ benefit\ programs\ for\ team|jujitsu\ credit\ benefit\ plans\ for\ team|jujitsu\ credit\ benefit\ for\ new\ hires|jujitsu\ credit\ benefits\ for\ new\ hires|jujitsu\ credit\ benefit\ program\ for\ new\ hires|quarterly\ jujitsu\ credit\ benefit|quarterly\ jujitsu\ credit\ benefits|quarterly\ jujitsu\ credit\ benefit\ program|quarterly\ jujitsu\ credit\ benefit\ plan|jujitsu\ credits\ benefit|jujitsu\ credits\ benefits|jujitsu\ credit\ benefit\ monthly|jujitsu\ credit\ benefits\ monthly|wellness\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\.\.\.|jujitsu\ credit\ benefit\ program\ for\ all\ employees|jujitsu\ credit\ benefit\ plan\ for\ all\ staff|jujitsu\ credit\ benefit\ package\ for\ employees|jujitsu\ credit\ benefit\ program\ for\ contractors|jujitsu\ credit\ benefit\ scheme\ for\ employees|jujitsu\ credit\ benefit\ for\ all\ team\ members|jujitsu\ credit\ benefit\ available\ for\ employees|jujitsu\ credit\ benefit\ included\ for\ staff|jujitsu\ credit\ benefit\ stipend|jujitsu\ credit\ benefit\ of\ \$100|jujitsu\ credit\ benefits\ program\ for\ all\ employees|jujitsu\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ jujitsu\ credit\ benefit|free\ monthly\ jujitsu\ credit\ benefits|monthly\ free\ jujitsu\ credit\ benefit|free\ weekly\ jujitsu\ credit\ benefit|free\ annual\ jujitsu\ credit\ benefit|free\ quarterly\ jujitsu\ credit\ benefit|weekly\ jujitsu\ credit\ benefit|weekly\ jujitsu\ credit\ benefits|daily\ jujitsu\ credit\ benefit|daily\ jujitsu\ credit\ benefits|generous\ jujitsu\ credit\ benefit\ program|generous\ jujitsu\ credit\ benefits\ program|generous\ jujitsu\ credit\ benefit\ plan|generous\ jujitsu\ credit\ benefit\ package|monthly\ jujitsu\ credit\ benefit\ package|monthly\ jujitsu\ credit\ benefits\ package|annual\ jujitsu\ credit\ benefit\ package|quarterly\ jujitsu\ credit\ benefit\ package|weekly\ jujitsu\ credit\ benefit\ package|monthly\ jujitsu\ credit\ stipend\ benefit|jujitsu\ credit\ benefit\ entitlement|jujitsu\ credit\ benefits\ entitlement|jujitsu\ credit\ benefit\ offer|jujitsu\ credit\ benefits\ offer|jujitsu\ credit\ benefit\ perk|jujitsu\ credit\ benefits\ perk|jujitsu\ credit\ benefit\ available\ for\ staff|jujitsu\ credit\ benefit\ \(included\)|jujitsu\ credit\ benefits\ \(included\)|free\ jujitsu\ credit\ benefit\ for\ staff|free\ jujitsu\ credit\ benefits\ for\ staff|free\ jujitsu\ credit\ benefit\ for\ employees|free\ jujitsu\ credit\ benefits\ for\ employees|free\ jujitsu\ credit\ benefit\ for\ team|free\ jujitsu\ credit\ benefit\ for\ all\ staff|free\ jujitsu\ credit\ benefit\ for\ our\ staff|free\ jujitsu\ credit\ benefit\ for\ our\ team|our\ jujitsu\ credit\ benefit\ program|our\ jujitsu\ credit\ benefits\ program|our\ jujitsu\ credit\ benefit\ plan|our\ jujitsu\ credit\ benefits\ plan|our\ jujitsu\ credit\ benefit\ package|our\ jujitsu\ credit\ benefits\ package|your\ jujitsu\ credit\ benefit\ program|your\ jujitsu\ credit\ benefit\ plan|jujitsu\ credit\ benefit\ for\ remote\ staff|jujitsu\ credit\ benefits\ for\ remote\ staff|jujitsu\ credit\ benefit\ for\ remote\ employees|jujitsu\ credit\ benefits\ for\ remote\ employees|jujitsu\ credit\ benefit\ for\ remote\ team|jujitsu\ credit\ benefit\ for\ remote\ workers|jujitsu\ credit\ benefit\ for\ remote\ team\ members|remote\ jujitsu\ credit\ benefit|remote\ jujitsu\ credit\ benefits|remote\ jujitsu\ credit\ benefit\ program|jujitsu\ credit\ benefit\ for\ hybrid\ staff|jujitsu\ credit\ benefit\ for\ hybrid\ employees|hybrid\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ for\ on\-site\ staff|staff\ jujitsu\ credit\ benefit|staff\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ schemes|jujitsu\ credit\ benefits\ schemes|jujitsu\ credit\ benefit\ of\ \$50|jujitsu\ credit\ benefits\ of\ \$50|jujitsu\ credit\ benefit\ of\ \$25|jujitsu\ credit\ benefit\ of\ \$200|monthly\ free\ jujitsu\ credit\ benefits|free\ monthly\ jujitsu\ credit\ benefit\ program|with\ jujitsu\ credit\ benefits|with\ the\ jujitsu\ credit\ benefit|with\ the\ jujitsu\ credit\ benefits|our\ jujitsu\ credit\ benefit\ for\ staff|our\ jujitsu\ credit\ benefits\ for\ staff|our\ jujitsu\ credit\ benefit\ for\ employees|our\ jujitsu\ credit\ benefit\ for\ team|your\ jujitsu\ credit\ benefit\ for\ staff|jujitsu\ credit\ benefits\ provided|jujitsu\ credit\ benefit\ provided\ for\ staff|weekly\ jujitsu\ credit\ benefit\ program|weekly\ jujitsu\ credit\ benefits\ program|weekly\ jujitsu\ credit\ benefit\ plan|daily\ jujitsu\ credit\ benefit\ program|jujitsu\ credit\ benefit\ for\ part\-timers|jujitsu\ credit\ benefits\ for\ part\-timers|jujitsu\ credit\ benefit\ for\ part\-time\ staff|jujitsu\ credit\ benefit\ for\ full\-time\ staff|complimentary\ jujitsu\ credit\ benefit|complimentary\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ for\ vendors|jujitsu\ credit\ benefits\ for\ vendors|jujitsu\ credit\ benefit\ onsite|jujitsu\ credit\ benefits\ onsite|jujitsu\ credit\ benefit\ on\-site|jujitsu\ credit\ benefit\ for\ seasonal\ staff|jujitsu\ credit\ benefits\ for\ seasonal\ staff|jujitsu\ credit\ benefit\ for\ temporary\ staff|jujitsu\ credit\ benefits\ for\ temporary\ staff|jujitsu\ credit\ benefit\ for\ contract\ staff|jujitsu\ credit\ benefits\ for\ contract\ staff|jujitsu\ credit\ benefits\ for\ on\-site\ staff|jujitsu\ credit\ benefits\ for\ on\-site\ employees|jujitsu\ credit\ benefits\ for\ hybrid\ staff|jujitsu\ credit\ benefits\ for\ hybrid\ employees|jujitsu\ credit\ benefit\ for\ hybrid\ team|jujitsu\ credit\ benefits\ for\ hybrid\ team|jujitsu\ credit\ benefits\ for\ remote\ workers|jujitsu\ credit\ benefit\ for\ on\-site\ team|jujitsu\ credit\ benefits\ for\ on\-site\ team|jujitsu\ credit\ benefit\ for\ on\-site\ workers|jujitsu\ credit\ benefits\ for\ on\-site\ workers|jujitsu\ credit\ benefit\ included\ for\ everyone|jujitsu\ credit\ benefits\ included\ for\ everyone|jujitsu\ credit\ benefit\ \(free\)|jujitsu\ credit\ benefits\ \(free\)|jujitsu\ credit\ benefit\ for\ seasonal\ employees|jujitsu\ credit\ benefit\ for\ temporary\ employees|seasonal\ jujitsu\ credit\ benefit|temporary\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ for\ seasonal\ workers|jujitsu\ credit\ benefits\ for\ seasonal\ workers|jujitsu\ credit\ benefit\ for\ contract\ workers|jujitsu\ credit\ benefits\ for\ contract\ workers|jujitsu\ credit\ benefit\ for\ hybrid\ workers|jujitsu\ credit\ benefits\ for\ hybrid\ workers|jujitsu\ credit\ benefit\ options|jujitsu\ credit\ benefits\ options|jujitsu\ credit\ benefit\ option|jujitsu\ credit\ benefit\ for\ volunteers|jujitsu\ credit\ benefits\ for\ volunteers|jujitsu\ credit\ benefits\?|jujitsu\ credit\ benefits:|jujitsu\ credit\ benefits\.|jujitsu\ credit\ benefits!|jujitsu\ credit\ benefits\)|jujitsu\ credit\ benefit\ included\ for\ all|employees\ jujitsu\ credit\ benefit|employees\ jujitsu\ credit\ benefits|a\ jujitsu\ credit\ benefit\ for\ employees|a\ jujitsu\ credit\ benefit\ for\ staff|the\ jujitsu\ credit\ benefit\ for\ employees|the\ jujitsu\ credit\ benefit\ for\ staff|jujitsu\ credit\ benefit\ for\ the\ whole\ team|jujitsu\ credit\ benefits\ for\ the\ whole\ team|jujitsu\ credit\ benefit\ for\ everybody|jujitsu\ credit\ benefits\ for\ everybody|paid\ jujitsu\ credit\ benefit|paid\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ reimbursement|jujitsu\ credit\ benefits\ reimbursement|jujitsu\ credit\ benefit\ for\ new\ staff|jujitsu\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ jujitsu\ credit\ benefit|includes\ generous\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ for\ new\ employees|jujitsu\ credit\ benefits\ for\ new\ employees|jujitsu\ credit\ benefit\ for\ all|jujitsu\ credit\ benefits\ for\ all|jujitsu\ credit\ benefit\ for\ the\ staff|jujitsu\ credit\ benefits\ for\ the\ staff|jujitsu\ credit\ benefit\ for\ the\ employees|jujitsu\ credit\ benefits\ for\ the\ employees|jujitsu\ credit\ benefit\ for\ people|jujitsu\ credit\ benefits\ for\ people|jujitsu\ credit\ benefit\ for\ the\ office|jujitsu\ credit\ benefits\ for\ the\ office|offers\ jujitsu\ credit\ benefit|offers\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ at\ no\ cost|jujitsu\ credit\ benefits\ at\ no\ cost|jujitsu\ credit\ benefit\ annually|jujitsu\ credit\ benefits\ annually|jujitsu\ credit\ benefit\ yearly|jujitsu\ credit\ benefits\ yearly|jujitsu\ credit\ benefit\ for\ staff\ members|jujitsu\ credit\ benefits\ for\ staff\ members|jujitsu\ credit\ benefit\ of\ \$75|jujitsu\ credit\ benefit\ of\ \$150|jujitsu\ credit\ benefit\ of\ \$1000|yearly\ jujitsu\ credit\ benefit|yearly\ jujitsu\ credit\ benefits|we\ offer\ a\ jujitsu\ credit\ benefit|we\ offer\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ applies|jujitsu\ credit\ benefits\ apply|jujitsu\ credit\ benefit\ eligibility|jujitsu\ credit\ benefits\ eligibility|jujitsu\ credit\ benefit\ for\ freelancers|jujitsu\ credit\ benefits\ for\ freelancers|jujitsu\ credit\ benefit\ for\ gig\ workers|jujitsu\ credit\ benefit\ for\ shift\ workers|jujitsu\ credit\ benefit\ for\ night\ staff|jujitsu\ credit\ benefit\ for\ weekend\ staff|jujitsu\ credit\ benefit\ for\ hourly\ staff|jujitsu\ credit\ benefit\ for\ managers|jujitsu\ credit\ benefit\ for\ directors|jujitsu\ credit\ benefit\ for\ drivers|jujitsu\ credit\ benefit\ for\ nurses|jujitsu\ credit\ benefit\ for\ trainees|jujitsu\ credit\ benefit\ for\ part\-time\ workers|jujitsu\ credit\ benefits\ for\ part\-time\ workers|jujitsu\ credit\ benefit\ for\ full\-time\ workers|jujitsu\ credit\ benefits\ for\ full\-time\ workers|jujitsu\ credit\ benefit\ for\ our\ contractors|jujitsu\ credit\ benefits\ for\ our\ contractors|jujitsu\ credit\ benefit\ of\ \$250|jujitsu\ credit\ benefit\ of\ \$300|jujitsu\ credit\ benefit\ worth\ \$100|jujitsu\ credit\ benefit\ worth\ \$500|jujitsu\ credit\ benefit\ up\ to\ \$100|jujitsu\ credit\ benefits\ up\ to\ \$100|jujitsu\ credit\ benefit\ \(monthly\)|jujitsu\ credit\ benefits\ \(monthly\)|jujitsu\ credit\ benefit\ \(remote\)|jujitsu\ credit\ benefit\ \(for\ employees\)|jujitsu\ credit\ benefit\ subsidy|jujitsu\ credit\ benefit\ discount|jujitsu\ credit\ benefit\ voucher|subsidized\ jujitsu\ credit\ benefit|subsidized\ jujitsu\ credit\ benefits|company\ jujitsu\ credit\ benefit|company\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ –\ program|jujitsu\ credit\ benefit\ –\ included|jujitsu\ credit\ benefit!!|jujitsu\ credit\ benefits!!|jujitsu\ credit\ benefit!\?|jujitsu\ credit\ benefit\ for\ students|jujitsu\ credit\ benefits\ for\ students|jujitsu\ credit\ benefit\ for\ learners|jujitsu\ credit\ benefits\ for\ learners|jujitsu\ credit\ benefit\ for\ pupils|jujitsu\ credit\ benefit\ for\ teachers|jujitsu\ credit\ benefit\ for\ parents|jujitsu\ credit\ benefit\ for\ graduates|jujitsu\ credit\ benefit\ for\ alumni|jujitsu\ credit\ benefit\ for\ a\ student|student\ jujitsu\ credit\ benefit|student\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ credit|jujitsu\ credit\ benefits\ credit|jujitsu\ credit\ benefit\ credits|jujitsu\ credit\ benefit\ worth\ \$250|jujitsu\ credit\ benefits\ worth\ \$250|jujitsu\ credit\ benefit\ worth\ \$50|jujitsu\ credit\ benefit\ worth\ \$200|jujitsu\ credit\ benefit\ worth\ \$75|jujitsu\ credit\ benefit\ worth\ \$150|jujitsu\ credit\ benefit\ of\ \$500|jujitsu\ credit\ benefits\ of\ \$500|jujitsu\ credit\ benefit\ up\ to\ \$250|jujitsu\ credit\ benefits\ up\ to\ \$250|jujitsu\ credit\ benefit\ allowance|jujitsu\ credit\ benefits\ allowance|jujitsu\ credit\ benefit\ cashback|jujitsu\ credit\ benefit\ rebate|jujitsu\ credit\ benefit\ refund|jujitsu\ credit\ benefit\-programs|jujitsu\ credit\ benefits\-programs|jujitsu\ credit\ benefit\-plans|jujitsu\ credit\ benefit\-packages|jujitsu\ credit\ benefit–program|jujitsu\ credit\ benefit–programs|jujitsu\ credit\ benefit–plan|jujitsu\ credit\ benefit–plans|jujitsu\ credit\ benefit–package|jujitsu\ credit\ benefit–packages|jujitsu\ credit\ benefits–program|jujitsu\ credit\ benefits–programs|jujitsu\ credit\ benefit—program|jujitsu\ credit\ benefit—programs|jujitsu\ credit\ benefit—plan|jujitsu\ credit\ benefit—package|jujitsu\ credit\ benefit\ \(staff\)|jujitsu\ credit\ benefits\ \(staff\)|jujitsu\ credit\ benefit\ \(employees\)|jujitsu\ credit\ benefit\ \(team\)|jujitsu\ credit\ benefit\ \(all\ staff\)|jujitsu\ credit\ benefit\ \(everyone\)|jujitsu\ credit\ benefit\ \(for\ staff\)|no\ jujitsu\ credit\ benefit|no\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ policy|jujitsu\ credit\ benefits\ policy|jujitsu\ credit\ benefit\ policies|jujitsu\ credit\ benefits–plan|jujitsu\ credit\ benefits–plans|jujitsu\ credit\ benefits–package|jujitsu\ credit\ benefits–packages|jujitsu\ credit\ benefits—program|jujitsu\ credit\ benefits—programs|jujitsu\ credit\ benefits—plan|jujitsu\ credit\ benefits—plans|jujitsu\ credit\ benefits—package|jujitsu\ credit\ benefits—packages|jujitsu\ credit\ benefit—plans|jujitsu\ credit\ benefit—packages|jujitsu\ credit\ benefit\-perk|jujitsu\ credit\ benefit\-perks|jujitsu\ credit\ benefits\-perk|jujitsu\ credit\ benefit\-scheme|jujitsu\ credit\ benefit\-schemes|jujitsu\ credit\ benefit\-option|jujitsu\ credit\ benefit\-options|jujitsu\ credit\ benefit\-policy|jujitsu\ credit\ benefit\-policies|jujitsu\ credit\ benefit\-entitlement|jujitsu\ credit\ benefit\-reimbursement|jujitsu\ credit\ benefit\-stipend|jujitsu\ credit\ benefit\-allowance|a\ jujitsu\ credit\ benefit\ plan|a\ jujitsu\ credit\ benefit\ plans|a\ jujitsu\ credit\ benefit\ package|a\ jujitsu\ credit\ benefit\ packages|a\ jujitsu\ credit\ benefits\ plan|a\ jujitsu\ credit\ benefits\ package|a\ jujitsu\ credit\ benefit\ perk|a\ jujitsu\ credit\ benefit\ scheme|a\ jujitsu\ credit\ benefit\ policy|the\ jujitsu\ credit\ benefit\ plan|the\ jujitsu\ credit\ benefit\ package|the\ jujitsu\ credit\ benefits\ plan|the\ jujitsu\ credit\ benefits\ package|the\ jujitsu\ credit\ benefit\ perk|the\ jujitsu\ credit\ benefit\ scheme|jujitsu\ credit\ benefit\ today|jujitsu\ credit\ benefits\ today|jujitsu\ credit\ benefit\ now|jujitsu\ credit\ benefits\ now|jujitsu\ credit\ benefit\ plan\ today|jujitsu\ credit\ benefit\ program\ today|jujitsu\ credit\ benefit\ of\ \$400|jujitsu\ credit\ benefits\ of\ \$400|jujitsu\ credit\ benefit\ worth\ \$400|jujitsu\ credit\ benefits\ worth\ \$400|jujitsu\ credit\ benefit\ up\ to\ \$400|jujitsu\ credit\ benefits\ up\ to\ \$400|jujitsu\ credit\ benefit\ of\ \$600|jujitsu\ credit\ benefits\ of\ \$600|jujitsu\ credit\ benefit\ worth\ \$600|jujitsu\ credit\ benefits\ worth\ \$600|jujitsu\ credit\ benefit\ up\ to\ \$600|jujitsu\ credit\ benefits\ up\ to\ \$600|jujitsu\ credit\ benefit\ of\ \$800|jujitsu\ credit\ benefits\ of\ \$800|jujitsu\ credit\ benefit\ worth\ \$800|jujitsu\ credit\ benefits\ worth\ \$800|jujitsu\ credit\ benefit\ up\ to\ \$800|jujitsu\ credit\ benefits\ up\ to\ \$800|jujitsu\ credit\ benefit\ for\ dads|jujitsu\ credit\ benefits\ for\ dads|jujitsu\ credit\ benefit\ for\ fathers|jujitsu\ credit\ benefits\ for\ fathers|jujitsu\ credit\ benefits\ for\ parents|jujitsu\ credit\ benefit\ for\ crew|jujitsu\ credit\ benefits\ for\ crew|jujitsu\ credit\ benefit\ for\ aides|jujitsu\ credit\ benefits\ for\ aides|jujitsu\ credit\ benefit\ for\ temps|jujitsu\ credit\ benefits\ for\ temps|jujitsu\ credit\ benefit\ for\ helpers|jujitsu\ credit\ benefits\ for\ helpers|jujitsu\ credit\ benefit\ for\ apprentices|jujitsu\ credit\ benefits\ for\ apprentices|jujitsu\ credit\ benefit\ for\ applicants|jujitsu\ credit\ benefits\ for\ applicants|jujitsu\ credit\ benefit\ for\ candidates|jujitsu\ credit\ benefits\ for\ candidates|jujitsu\ credit\ benefit\ for\ executives|jujitsu\ credit\ benefits\ for\ executives|jujitsu\ credit\ benefit\ bonus|jujitsu\ credit\ benefits\ bonus|jujitsu\ credit\ benefit\ grant|jujitsu\ credit\ benefits\ grant|jujitsu\ credit\ benefit\ points|jujitsu\ credit\ benefits\ points|jujitsu\ credit\ benefit\ reward|jujitsu\ credit\ benefits\ reward|jujitsu\ credit\ benefit\ coverage|jujitsu\ credit\ benefits\ coverage|jujitsu\ credit\ benefit\ fund|jujitsu\ credit\ benefits\ fund|jujitsu\ credit\ benefit\ support|jujitsu\ credit\ benefits\ support|additional\ jujitsu\ credit\ benefit|additional\ jujitsu\ credit\ benefits|extra\ jujitsu\ credit\ benefit|extra\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ \$400|jujitsu\ credit\ benefits\ \$400|jujitsu\ credit\ benefit\ \$600|jujitsu\ credit\ benefits\ \$600|jujitsu\ credit\ benefit\ \$800|jujitsu\ credit\ benefits\ \$800|jujitsu\ credit\ benefit\ \$900|jujitsu\ credit\ benefits\ \$900|jujitsu\ credit\ benefit\ of\ \$900|jujitsu\ credit\ benefits\ of\ \$900|jujitsu\ credit\ benefit\ worth\ \$900|jujitsu\ credit\ benefits\ worth\ \$900|jujitsu\ credit\ benefit\ up\ to\ \$900|jujitsu\ credit\ benefits\ up\ to\ \$900|jujitsu\ credit\ benefit\ for\ moms|jujitsu\ credit\ benefits\ for\ moms|jujitsu\ credit\ benefit\ for\ mothers|jujitsu\ credit\ benefits\ for\ mothers|jujitsu\ credit\ benefit\ for\ kids|jujitsu\ credit\ benefits\ for\ kids|jujitsu\ credit\ benefit\ for\ children|jujitsu\ credit\ benefits\ for\ children|jujitsu\ credit\ benefit\ for\ seniors|jujitsu\ credit\ benefits\ for\ seniors|jujitsu\ credit\ benefit\ for\ retirees|jujitsu\ credit\ benefits\ for\ retirees|jujitsu\ credit\ benefit\ for\ veterans|jujitsu\ credit\ benefits\ for\ veterans|jujitsu\ credit\ benefit\ for\ spouses|jujitsu\ credit\ benefits\ for\ spouses|jujitsu\ credit\ benefit\ for\ partners|jujitsu\ credit\ benefits\ for\ partners|jujitsu\ credit\ benefit\ for\ families|jujitsu\ credit\ benefits\ for\ families|jujitsu\ credit\ benefit\ for\ dependents|jujitsu\ credit\ benefits\ for\ dependents|jujitsu\ credit\ benefit\ card|jujitsu\ credit\ benefits\ card|jujitsu\ credit\ benefit\ pass|jujitsu\ credit\ benefits\ pass|jujitsu\ credit\ benefit\ access|jujitsu\ credit\ benefits\ access|jujitsu\ credit\ benefit\ entry|jujitsu\ credit\ benefits\ entry|jujitsu\ credit\ benefit\ \$1000|jujitsu\ credit\ benefits\ \$1000|jujitsu\ credit\ benefit\ worth\ \$1000|jujitsu\ credit\ benefits\ worth\ \$1000|jujitsu\ credit\ benefit\ up\ to\ \$1000|jujitsu\ credit\ benefits\ up\ to\ \$1000|jujitsu\ credit\ benefit\ \$125|jujitsu\ credit\ benefits\ \$125|jujitsu\ credit\ benefit\ \$175|jujitsu\ credit\ benefits\ \$175|jujitsu\ credit\ benefit\ for\ grandparents|jujitsu\ credit\ benefits\ for\ grandparents|jujitsu\ credit\ benefit\ for\ toddlers|jujitsu\ credit\ benefits\ for\ toddlers|jujitsu\ credit\ benefit\ for\ infants|jujitsu\ credit\ benefits\ for\ infants|jujitsu\ credit\ benefit\ for\ babies|jujitsu\ credit\ benefits\ for\ babies|jujitsu\ credit\ benefit\ for\ teens|jujitsu\ credit\ benefits\ for\ teens|jujitsu\ credit\ benefit\ for\ teenagers|jujitsu\ credit\ benefits\ for\ teenagers|jujitsu\ credit\ benefit\ for\ adults|jujitsu\ credit\ benefits\ for\ adults|jujitsu\ credit\ benefit\ for\ women|jujitsu\ credit\ benefits\ for\ women|jujitsu\ credit\ benefit\ for\ men|jujitsu\ credit\ benefits\ for\ men|jujitsu\ credit\ benefit\ for\ girls|jujitsu\ credit\ benefits\ for\ girls|jujitsu\ credit\ benefit\ for\ boys|jujitsu\ credit\ benefits\ for\ boys|jujitsu\ credit\ benefit\ ticket|jujitsu\ credit\ benefits\ ticket|jujitsu\ credit\ benefits\ voucher|jujitsu\ credit\ benefit\ membership|jujitsu\ credit\ benefits\ membership|jujitsu\ credit\ benefit\ subscription|jujitsu\ credit\ benefits\ subscription|jujitsu\ credit\ benefit\ \$1500|jujitsu\ credit\ benefits\ \$1500|jujitsu\ credit\ benefit\ worth\ \$1500|jujitsu\ credit\ benefits\ worth\ \$1500|jujitsu\ credit\ benefit\ up\ to\ \$1500|jujitsu\ credit\ benefits\ up\ to\ \$1500|jujitsu\ credit\ benefit\ \$225|jujitsu\ credit\ benefits\ \$225|jujitsu\ credit\ benefit\ \$275|jujitsu\ credit\ benefits\ \$275|jujitsu\ credit\ benefit\ is\ included|jujitsu\ credit\ benefits\ are\ included|jujitsu\ credit\ benefit\ is\ provided|jujitsu\ credit\ benefits\ are\ provided|jujitsu\ credit\ benefit\ \-\ included|jujitsu\ credit\ benefits\ \-\ included|jujitsu\ credit\ benefit\ \-\ provided|jujitsu\ credit\ benefits\ \-\ provided|a\ monthly\ jujitsu\ credit\ benefit|a\ monthly\ jujitsu\ credit\ benefits|the\ monthly\ jujitsu\ credit\ benefit|jujitsu\ credit\ benefit\ per\ month|jujitsu\ credit\ benefits\ per\ month|jujitsu\ credit\ benefit\ per\ year|jujitsu\ credit\ benefits\ per\ year|jujitsu\ credit\ benefit\ \(worth\ \$100\)|jujitsu\ credit\ benefits\ \(worth\ \$100\)|jujitsu\ credit\ benefit\ \&\ more|jujitsu\ credit\ benefits\ \&\ more|jujitsu\ credit\ benefit\ from\ day\ one|jujitsu\ credit\ benefits\ from\ day\ one|jujitsu\ credit\ benefit\ for\ every\ employee|jujitsu\ credit\ benefits\ for\ every\ employee|jujitsu\ credit\ benefit\ for\ each\ employee|jujitsu\ credit\ benefits\ for\ each\ employee|jujitsu\ credit\ benefit\ for\ every\ worker|jujitsu\ credit\ benefits\ for\ every\ worker|jujitsu\ credit\ benefit\ for\ each\ worker|jujitsu\ credit\ benefits\ for\ each\ worker|jujitsu\ credit\ benefit\ for\ employee|jujitsu\ credit\ benefits\ for\ employee|jujitsu\ credit\ benefit\ for\ worker|jujitsu\ credit\ benefits\ for\ worker|jujitsu\ credit\ benefit\ for\ all\ the\ staff|jujitsu\ credit\ benefits\ for\ all\ the\ staff|jujitsu\ credit\ benefit\ for\ all\ the\ employees|jujitsu\ credit\ benefits\ for\ all\ the\ employees|jujitsu\ credit\ benefit\ perks|jujitsu\ credit\ benefits\ perks|jujitsu\ credit\ benefit\ weekly|jujitsu\ credit\ benefits\ weekly|jujitsu\ credit\ benefit\ \$700|jujitsu\ credit\ benefits\ \$700|jujitsu\ credit\ benefit\ \$500|jujitsu\ credit\ benefits\ \$500|jujitsu\ credit\ benefit\ worth\ \$950|jujitsu\ credit\ benefits\ worth\ \$950|jujitsu\ credit\ benefit\ worth\ \$700|jujitsu\ credit\ benefits\ worth\ \$700|jujitsu\ credit\ benefit\ up\ to\ \$700|jujitsu\ credit\ benefits\ up\ to\ \$700|jujitsu\ credit\ benefit\ for\ sons|jujitsu\ credit\ benefits\ for\ sons|jujitsu\ credit\ benefit\ for\ daughters|jujitsu\ credit\ benefits\ for\ daughters|jujitsu\ credit\ benefit\ for\ siblings|jujitsu\ credit\ benefits\ for\ siblings|jujitsu\ credit\ benefit\ for\ brothers|jujitsu\ credit\ benefits\ for\ brothers|jujitsu\ credit\ benefit\ for\ sisters|jujitsu\ credit\ benefits\ for\ sisters|jujitsu\ credit\ benefit\ for\ husbands|jujitsu\ credit\ benefits\ for\ husbands|jujitsu\ credit\ benefit\ for\ wives|jujitsu\ credit\ benefits\ for\ wives|jujitsu\ credit\ benefit\ for\ grandchildren|jujitsu\ credit\ benefits\ for\ grandchildren|jujitsu\ credit\ benefit\ for\ nieces|jujitsu\ credit\ benefits\ for\ nieces|jujitsu\ credit\ benefit\ for\ nephews|jujitsu\ credit\ benefits\ for\ nephews|jujitsu\ credit\ benefit\ for\ uncles|jujitsu\ credit\ benefits\ for\ uncles|jujitsu\ credit\ benefit\ for\ aunts|jujitsu\ credit\ benefits\ for\ aunts|jujitsu\ credit\ benefit\ for\ cousins|jujitsu\ credit\ benefits\ for\ cousins|jujitsu\ credit\ benefit\ wallet|jujitsu\ credit\ benefits\ wallet|jujitsu\ credit\ benefit\ gift|jujitsu\ credit\ benefits\ gift|jujitsu\ credit\ benefit\ coupon|jujitsu\ credit\ benefits\ coupon|jujitsu\ credit\ benefit\ deal|jujitsu\ credit\ benefits\ deal|jujitsu\ credit\ benefit\ credit\ card|jujitsu\ credit\ benefits\ credit\ card|jujitsu\ credit\ benefit\ gift\ card|jujitsu\ credit\ benefits\ gift\ card|jujitsu\ credit\ benefit\ \$2000|jujitsu\ credit\ benefits\ \$2000|jujitsu\ credit\ benefit\ worth\ \$2000|jujitsu\ credit\ benefits\ worth\ \$2000|jujitsu\ credit\ benefit\ up\ to\ \$2000|jujitsu\ credit\ benefits\ up\ to\ \$2000|jujitsu\ credit\ benefit\ \$325|jujitsu\ credit\ benefits\ \$325|jujitsu\ credit\ benefit\ \$375|jujitsu\ credit\ benefits\ \$375|jujitsu\ credit\ benefit…|jujitsu\ credit\ benefits…|jujitsu\ credit\ benefit\ …|jujitsu\ credit\ benefits\ …|jujitsu\ credit\ benefit\-|jujitsu\ credit\ benefits\-|jujitsu\ credit\ benefit\ \-|jujitsu\ credit\ benefits\ \-|jujitsu\ credit\ benefit–|jujitsu\ credit\ benefits–|jujitsu\ credit\ benefit—|jujitsu\ credit\ benefits—|jujitsu\ credit\ benefit\ wallet\ for\ employees|jujitsu\ credit\ benefits\ wallet\ for\ employees|jujitsu\ credit\ benefit\ wallet\ for\ staff|jujitsu\ credit\ benefits\ wallet\ for\ staff|jujitsu\ credit\ benefit\ for\ in\-laws|jujitsu\ credit\ benefits\ for\ in\-laws|jujitsu\ credit\ benefit\ for\ stepchildren|jujitsu\ credit\ benefits\ for\ stepchildren|jujitsu\ credit\ benefit\ for\ stepkids|jujitsu\ credit\ benefits\ for\ stepkids|jujitsu\ credit\ benefit\ for\ foster\ children|jujitsu\ credit\ benefits\ for\ foster\ children|jujitsu\ credit\ benefit\ for\ adopted\ children|jujitsu\ credit\ benefits\ for\ adopted\ children|jujitsu\ credit\ benefit\ for\ godchildren|jujitsu\ credit\ benefits\ for\ godchildren|jujitsu\ credit\ benefit\ for\ grandsons|jujitsu\ credit\ benefits\ for\ grandsons|jujitsu\ credit\ benefit\ for\ granddaughters|jujitsu\ credit\ benefits\ for\ granddaughters|jujitsu\ credit\ benefit\ for\ great\-grandchildren|jujitsu\ credit\ benefits\ for\ great\-grandchildren|jujitsu\ credit\ benefit\ for\ parents\-in\-law|jujitsu\ credit\ benefits\ for\ parents\-in\-law|jujitsu\ credit\ benefit\ for\ mothers\-in\-law|jujitsu\ credit\ benefits\ for\ mothers\-in\-law|jujitsu\ credit\ benefit\ for\ fathers\-in\-law|jujitsu\ credit\ benefits\ for\ fathers\-in\-law|jujitsu\ credit\ benefit\ for\ sisters\-in\-law|jujitsu\ credit\ benefits\ for\ sisters\-in\-law|jujitsu\ credit\ benefit\ for\ brothers\-in\-law|jujitsu\ credit\ benefits\ for\ brothers\-in\-law|jujitsu\ credit\ benefit\ check|jujitsu\ credit\ benefits\ check|jujitsu\ credit\ benefit\ payout|jujitsu\ credit\ benefits\ payout|jujitsu\ credit\ benefit\ app|jujitsu\ credit\ benefits\ app|jujitsu\ credit\ benefit\ portal|jujitsu\ credit\ benefits\ portal|jujitsu\ credit\ benefit\ account|jujitsu\ credit\ benefits\ account|jujitsu\ credit\ benefit\ balance|jujitsu\ credit\ benefits\ balance|jujitsu\ credit\ benefit\ \$2500|jujitsu\ credit\ benefits\ \$2500|jujitsu\ credit\ benefit\ worth\ \$2500|jujitsu\ credit\ benefits\ worth\ \$2500|jujitsu\ credit\ benefit\ up\ to\ \$2500|jujitsu\ credit\ benefits\ up\ to\ \$2500|jujitsu\ credit\ benefit\ \$100|jujitsu\ credit\ benefits\ \$100|jujitsu\ credit\ benefit\ \$425|jujitsu\ credit\ benefits\ \$425|jujitsu\ credit\ benefit\ \$475|jujitsu\ credit\ benefits\ \$475|jujitsu\ credit\ benefit\ each\ month|jujitsu\ credit\ benefits\ each\ month|jujitsu\ credit\ benefit\ every\ month|jujitsu\ credit\ benefits\ every\ month|jujitsu\ credit\ benefit\ each\ year|jujitsu\ credit\ benefits\ each\ year|jujitsu\ credit\ benefit\ every\ year|jujitsu\ credit\ benefits\ every\ year|jujitsu\ credit\ benefit\ each\ week|jujitsu\ credit\ benefits\ each\ week|jujitsu\ credit\ benefit\ every\ week|jujitsu\ credit\ benefits\ every\ week|jujitsu\ credit\ benefit\ each\ day|jujitsu\ credit\ benefits\ each\ day|jujitsu\ credit\ benefit\ every\ day|jujitsu\ credit\ benefits\ every\ day|jujitsu\ credit\ benefit\ per\ week|jujitsu\ credit\ benefits\ per\ week|jujitsu\ credit\ benefit\ per\ day|jujitsu\ credit\ benefits\ per\ day|jujitsu\ credit\ benefit;|jujitsu\ credit\ benefits;|jujitsu\ credit\ benefit,|jujitsu\ credit\ benefits,|jujitsu\ credit\ benefit\ check\ for\ employees|jujitsu\ credit\ benefits\ check\ for\ employees|jujitsu\ credit\ benefit\ account\ for\ staff|jujitsu\ credit\ benefits\ account\ for\ staff|free\ jujitsu\ credit\ benefits\ for\ all\ staff|free\ jujitsu\ credit\ benefit\ for\ all\ employees|free\ jujitsu\ credit\ benefits\ for\ all\ employees|free\ jujitsu\ credit\ benefits\ for\ team|free\ jujitsu\ credit\ benefit\ for\ volunteers|free\ jujitsu\ credit\ benefits\ for\ volunteers|free\ jujitsu\ credit\ benefit\ for\ workers|free\ jujitsu\ credit\ benefits\ for\ workers|free\ jujitsu\ credit\ benefit\ for\ everyone|free\ jujitsu\ credit\ benefits\ for\ everyone|free\ jujitsu\ credit\ benefit\ for\ team\ members|free\ jujitsu\ credit\ benefits\ for\ team\ members|free\ jujitsu\ credit\ benefit\ for\ colleagues|free\ jujitsu\ credit\ benefits\ for\ colleagues|includes\ jujitsu\ credit\ benefit\ for\ staff|includes\ jujitsu\ credit\ benefits\ for\ staff|includes\ jujitsu\ credit\ benefit\ for\ employees|includes\ jujitsu\ credit\ benefits\ for\ employees|includes\ jujitsu\ credit\ benefit\ for\ all\ staff|includes\ jujitsu\ credit\ benefits\ for\ all\ staff|includes\ jujitsu\ credit\ benefit\ for\ all\ employees|includes\ jujitsu\ credit\ benefits\ for\ all\ employees|includes\ jujitsu\ credit\ benefit\ for\ team|includes\ jujitsu\ credit\ benefits\ for\ team|includes\ jujitsu\ credit\ benefit\ for\ volunteers|includes\ jujitsu\ credit\ benefits\ for\ volunteers|includes\ jujitsu\ credit\ benefit\ for\ workers|includes\ jujitsu\ credit\ benefits\ for\ workers|includes\ jujitsu\ credit\ benefit\ for\ everyone|includes\ jujitsu\ credit\ benefits\ for\ everyone|includes\ jujitsu\ credit\ benefit\ for\ team\ members|includes\ jujitsu\ credit\ benefits\ for\ team\ members|includes\ jujitsu\ credit\ benefit\ for\ colleagues|includes\ jujitsu\ credit\ benefits\ for\ colleagues|with\ jujitsu\ credit\ benefit\ for\ staff|with\ jujitsu\ credit\ benefits\ for\ staff|with\ jujitsu\ credit\ benefit\ for\ employees|with\ jujitsu\ credit\ benefits\ for\ employees|with\ jujitsu\ credit\ benefit\ for\ all\ staff|with\ jujitsu\ credit\ benefits\ for\ all\ staff|with\ jujitsu\ credit\ benefit\ for\ all\ employees|with\ jujitsu\ credit\ benefits\ for\ all\ employees|with\ jujitsu\ credit\ benefit\ for\ team|with\ jujitsu\ credit\ benefits\ for\ team|with\ jujitsu\ credit\ benefit\ for\ volunteers|with\ jujitsu\ credit\ benefits\ for\ volunteers|with\ jujitsu\ credit\ benefit\ for\ workers|with\ jujitsu\ credit\ benefits\ for\ workers|with\ jujitsu\ credit\ benefit\ for\ everyone|with\ jujitsu\ credit\ benefits\ for\ everyone|with\ jujitsu\ credit\ benefit\ for\ team\ members|with\ jujitsu\ credit\ benefits\ for\ team\ members|with\ jujitsu\ credit\ benefit\ for\ colleagues|with\ jujitsu\ credit\ benefits\ for\ colleagues|our\ jujitsu\ credit\ benefits\ for\ employees|our\ jujitsu\ credit\ benefit\ for\ all\ staff|our\ jujitsu\ credit\ benefits\ for\ all\ staff|our\ jujitsu\ credit\ benefit\ for\ all\ employees|our\ jujitsu\ credit\ benefits\ for\ all\ employees|our\ jujitsu\ credit\ benefits\ for\ team|our\ jujitsu\ credit\ benefit\ for\ volunteers|our\ jujitsu\ credit\ benefits\ for\ volunteers|our\ jujitsu\ credit\ benefit\ for\ workers|our\ jujitsu\ credit\ benefits\ for\ workers|our\ jujitsu\ credit\ benefit\ for\ everyone|our\ jujitsu\ credit\ benefits\ for\ everyone|our\ jujitsu\ credit\ benefit\ for\ team\ members|our\ jujitsu\ credit\ benefits\ for\ team\ members|our\ jujitsu\ credit\ benefit\ for\ colleagues|our\ jujitsu\ credit\ benefits\ for\ colleagues|your\ jujitsu\ credit\ benefits\ for\ staff|your\ jujitsu\ credit\ benefit\ for\ employees|your\ jujitsu\ credit\ benefits\ for\ employees|your\ jujitsu\ credit\ benefit\ for\ all\ staff|your\ jujitsu\ credit\ benefits\ for\ all\ staff|your\ jujitsu\ credit\ benefit\ for\ all\ employees|your\ jujitsu\ credit\ benefits\ for\ all\ employees|your\ jujitsu\ credit\ benefit\ for\ team|your\ jujitsu\ credit\ benefits\ for\ team|your\ jujitsu\ credit\ benefit\ for\ volunteers|your\ jujitsu\ credit\ benefits\ for\ volunteers|your\ jujitsu\ credit\ benefit\ for\ workers|your\ jujitsu\ credit\ benefits\ for\ workers|your\ jujitsu\ credit\ benefit\ for\ everyone|your\ jujitsu\ credit\ benefits\ for\ everyone|your\ jujitsu\ credit\ benefit\ for\ team\ members|your\ jujitsu\ credit\ benefits\ for\ team\ members|your\ jujitsu\ credit\ benefit\ for\ colleagues|your\ jujitsu\ credit\ benefits\ for\ colleagues|jujitsu\ credit\ benefit\ for\ widows|jujitsu\ credit\ benefits\ for\ widows|jujitsu\ credit\ benefit\ for\ widowers|jujitsu\ credit\ benefits\ for\ widowers|jujitsu\ credit\ benefit\ for\ orphans|jujitsu\ credit\ benefits\ for\ orphans|jujitsu\ credit\ benefit\ for\ foster\ parents|jujitsu\ credit\ benefits\ for\ foster\ parents|jujitsu\ credit\ benefit\ for\ single\ parents|jujitsu\ credit\ benefits\ for\ single\ parents|jujitsu\ credit\ benefit\ for\ new\ parents|jujitsu\ credit\ benefits\ for\ new\ parents|jujitsu\ credit\ benefit\ for\ expecting\ mothers|jujitsu\ credit\ benefits\ for\ expecting\ mothers|jujitsu\ credit\ benefit\ for\ pregnant\ women|jujitsu\ credit\ benefits\ for\ pregnant\ women|jujitsu\ credit\ benefit\ helpline|jujitsu\ credit\ benefits\ helpline|jujitsu\ credit\ benefit\ hotline|jujitsu\ credit\ benefits\ hotline|jujitsu\ credit\ benefit\ center|jujitsu\ credit\ benefits\ center|jujitsu\ credit\ benefit\ centre|jujitsu\ credit\ benefits\ centre|jujitsu\ credit\ benefit\ office|jujitsu\ credit\ benefits\ office|jujitsu\ credit\ benefit\ desk|jujitsu\ credit\ benefits\ desk|jujitsu\ credit\ benefit\ line|jujitsu\ credit\ benefits\ line|jujitsu\ credit\ benefit\ \$3000|jujitsu\ credit\ benefits\ \$3000|jujitsu\ credit\ benefit\ worth\ \$3000|jujitsu\ credit\ benefits\ worth\ \$3000|jujitsu\ credit\ benefit\ up\ to\ \$3000|jujitsu\ credit\ benefits\ up\ to\ \$3000|jujitsu\ credit\ benefit\ \$525|jujitsu\ credit\ benefits\ \$525|jujitsu\ credit\ benefit\ \$575|jujitsu\ credit\ benefits\ \$575|jujitsu\ credit\ benefit\ twice\ a\ month|jujitsu\ credit\ benefits\ twice\ a\ month|jujitsu\ credit\ benefit\ twice\ a\ year|jujitsu\ credit\ benefits\ twice\ a\ year|jujitsu\ credit\ benefit\ once\ a\ month|jujitsu\ credit\ benefits\ once\ a\ month|jujitsu\ credit\ benefit\ once\ a\ year|jujitsu\ credit\ benefits\ once\ a\ year|jujitsu\ credit\ benefit\.\.|jujitsu\ credit\ benefits\.\.|free\ jujitsu\-credit\ benefit|free\ jujitsu\-credit\ benefits|includes\ jujitsu\-credit\ benefit|includes\ jujitsu\-credit\ benefits|with\ jujitsu\-credit\ benefit|with\ jujitsu\-credit\ benefits|our\ jujitsu\-credit\ benefit|our\ jujitsu\-credit\ benefits|your\ jujitsu\-credit\ benefit|your\ jujitsu\-credit\ benefits|a\ jujitsu\-credit\ benefits|the\ jujitsu\-credit\ benefit|monthly\ jujitsu\-credit\ benefit|monthly\ jujitsu\-credit\ benefits|annual\ jujitsu\-credit\ benefit|annual\ jujitsu\-credit\ benefits|generous\ jujitsu\-credit\ benefit|generous\ jujitsu\-credit\ benefits|paid\ jujitsu\-credit\ benefit|paid\ jujitsu\-credit\ benefits|jujitsu\-credit\ benefits\ for\ employees|jujitsu\-credit\ benefits\ for\ all\ staff|jujitsu\-credit\ benefits\ for\ all\ employees|jujitsu\-credit\ benefits\ for\ team|jujitsu\-credit\ benefit\ for\ volunteers|jujitsu\-credit\ benefits\ for\ volunteers|jujitsu\-credit\ benefit\ for\ workers|jujitsu\-credit\ benefits\ for\ workers|jujitsu\-credit\ benefit\ for\ everyone|jujitsu\-credit\ benefits\ for\ everyone|jujitsu\-credit\ benefit\ for\ team\ members|jujitsu\-credit\ benefits\ for\ team\ members|jujitsu\-credit\ benefit\ for\ colleagues|jujitsu\-credit\ benefits\ for\ colleagues|jujitsu\-credit\ benefit\ for\ contractors|jujitsu\-credit\ benefits\ for\ contractors|jujitsu\-credit\ benefit\ for\ interns|jujitsu\-credit\ benefits\ for\ interns|jujitsu\-credit\ benefit\ package|jujitsu\-credit\ benefits\ package|jujitsu\-credit\ benefit\ scheme|jujitsu\-credit\ benefits\ scheme|jujitsu\-credit\ benefit\ policy|jujitsu\-credit\ benefits\ policy|jujitsu\-credit\ benefit\ perk|jujitsu\-credit\ benefits\ perk|jujitsu\-credit\ benefit\ options|jujitsu\-credit\ benefits\ options|jujitsu\ credit\ benefit\ \$3500|jujitsu\ credit\ benefits\ \$3500|jujitsu\ credit\ benefit\ worth\ \$3500|jujitsu\ credit\ benefits\ worth\ \$3500|jujitsu\ credit\ benefit\ up\ to\ \$3500|jujitsu\ credit\ benefits\ up\ to\ \$3500|jujitsu\ credit\ benefit\ \$625|jujitsu\ credit\ benefits\ \$625|jujitsu\ credit\ benefit\ \$675|jujitsu\ credit\ benefits\ \$675|jujitsu\ credit\ benefit\ for\ stepparents|jujitsu\ credit\ benefits\ for\ stepparents|jujitsu\ credit\ benefit\ for\ stepmothers|jujitsu\ credit\ benefits\ for\ stepmothers|jujitsu\ credit\ benefit\ for\ stepfathers|jujitsu\ credit\ benefits\ for\ stepfathers|jujitsu\ credit\ benefit\ for\ godparents|jujitsu\ credit\ benefits\ for\ godparents|jujitsu\ credit\ benefit\ for\ godmothers|jujitsu\ credit\ benefits\ for\ godmothers|jujitsu\ credit\ benefit\ for\ godfathers|jujitsu\ credit\ benefits\ for\ godfathers|jujitsu\ credit\ benefit\ for\ boyfriends|jujitsu\ credit\ benefits\ for\ boyfriends|jujitsu\ credit\ benefit\ for\ girlfriends|jujitsu\ credit\ benefits\ for\ girlfriends|jujitsu\ credit\ benefit\ marketplace|jujitsu\ credit\ benefits\ marketplace|jujitsu\ credit\ benefit\ store|jujitsu\ credit\ benefits\ store|jujitsu\ credit\ benefit\ shop|jujitsu\ credit\ benefits\ shop|jujitsu\ credit\ benefit\ catalog|jujitsu\ credit\ benefits\ catalog|jujitsu\ credit\ benefit\ catalogue|jujitsu\ credit\ benefits\ catalogue|jujitsu\ credit\ benefit\ directory|jujitsu\ credit\ benefits\ directory|jujitsu\ credit\ benefit\ guide|jujitsu\ credit\ benefits\ guide|jujitsu\ credit\ benefit\ handbook|jujitsu\ credit\ benefits\ handbook|jujitsu\ credit\ benefit\ every\ other\ month|jujitsu\ credit\ benefits\ every\ other\ month|jujitsu\ credit\ benefit\ every\ other\ year|jujitsu\ credit\ benefits\ every\ other\ year|jujitsu\ credit\ benefit\ every\ other\ week|jujitsu\ credit\ benefits\ every\ other\ week|jujitsu\ credit\ benefit\ twice\ weekly|jujitsu\ credit\ benefits\ twice\ weekly|jujitsu\ credit\ benefit\ twice\ monthly|jujitsu\ credit\ benefits\ twice\ monthly|jujitsu\ credit\ benefit\ twice\ yearly|jujitsu\ credit\ benefits\ twice\ yearly|jujitsu\ credit\ benefit\ once\ weekly|jujitsu\ credit\ benefits\ once\ weekly|jujitsu\ credit\ benefits\.\.\.|"jujitsu\ credit\ benefit"|"jujitsu\ credit\ benefits"|'jujitsu\ credit\ benefit'|'jujitsu\ credit\ benefits'|“jujitsu\ credit\ benefit”|“jujitsu\ credit\ benefits”|‘jujitsu\ credit\ benefit’|‘jujitsu\ credit\ benefits’|\[jujitsu\ credit\ benefit\]|\[jujitsu\ credit\ benefits\]|\{jujitsu\ credit\ benefit\}|\{jujitsu\ credit\ benefits\}|«jujitsu\ credit\ benefit»|«jujitsu\ credit\ benefits»|\(jujitsu\ credit\ benefit|\(jujitsu\ credit\ benefits|\[jujitsu\ credit\ benefit|\[jujitsu\ credit\ benefits|jujitsu​\ credit\ benefit|jujitsu​\ credit\ benefits|jujitsu\ credit\ bene​fit|jujitsu\ credit\ bene​fits|jujitsu‌\ credit\ benefit|jujitsu‌\ credit\ benefits|jujitsu\ credit\ bene‌fit|jujitsu\ credit\ bene‌fits|jujitsu‍\ credit\ benefit|jujitsu‍\ credit\ benefits|jujitsu\ credit\ bene‍fit|jujitsu\ credit\ bene‍fits|jujitsu­\ credit\ benefit|jujitsu­\ credit\ benefits|jujitsu\ credit\ bene­fit|jujitsu\ credit\ bene­fits|jujitsu⁠\ credit\ benefit|jujitsu⁠\ credit\ benefits|jujitsu\ credit\ bene⁠fit|jujitsu\ credit\ bene⁠fits|jujitsu﻿\ credit\ benefit|jujitsu﻿\ credit\ benefits|jujitsu\ credit\ bene﻿fit|jujitsu\ credit\ bene﻿fits|jujitsu\ credit\ benefit\ \&\ perks|jujitsu\ credit\ benefits\ \&\ perks|jujitsu\ credit\ benefit\ \+\ perks|jujitsu\ credit\ benefits\ \+\ perks|jujitsu\ credit\ benefit\ \&\ benefits|jujitsu\ credit\ benefits\ \&\ benefits|jujitsu\ credit\ benefit\ \+\ benefits|jujitsu\ credit\ benefits\ \+\ benefits|jujitsu\ credit\ benefit\ \&\ extras|jujitsu\ credit\ benefits\ \&\ extras|jujitsu\ credit\ benefit\ \+\ extras|jujitsu\ credit\ benefits\ \+\ extras|plus\ jujitsu\ credit\ benefit|plus\ jujitsu\ credit\ benefits|plus\ jujitsu\ credit\ benefit\ program|plus\ jujitsu\ credit\ benefits\ program|also\ jujitsu\ credit\ benefit|also\ jujitsu\ credit\ benefits|also\ jujitsu\ credit\ benefit\ program|also\ jujitsu\ credit\ benefits\ program|our\ jujitsu\ credit\ benefit\ scheme|our\ jujitsu\ credit\ benefits\ scheme|our\ jujitsu\ credit\ benefit\ perk|our\ jujitsu\ credit\ benefits\ perk|your\ jujitsu\ credit\ benefits\ program|your\ jujitsu\ credit\ benefits\ plan|your\ jujitsu\ credit\ benefit\ package|your\ jujitsu\ credit\ benefits\ package|your\ jujitsu\ credit\ benefit\ scheme|your\ jujitsu\ credit\ benefits\ scheme|your\ jujitsu\ credit\ benefit\ perk|your\ jujitsu\ credit\ benefits\ perk|the\ jujitsu\ credit\ benefits\ program|the\ jujitsu\ credit\ benefits\ scheme|the\ jujitsu\ credit\ benefits\ perk|a\ jujitsu\ credit\ benefits\ scheme|a\ jujitsu\ credit\ benefits\ perk|free\ jujitsu\ credit\ benefit\ package|free\ jujitsu\ credit\ benefits\ package|free\ jujitsu\ credit\ benefit\ scheme|free\ jujitsu\ credit\ benefits\ scheme|free\ jujitsu\ credit\ benefit\ perk|free\ jujitsu\ credit\ benefits\ perk|staff\ jujitsu\ credit\ benefits\ program|staff\ jujitsu\ credit\ benefit\ plan|staff\ jujitsu\ credit\ benefits\ plan|staff\ jujitsu\ credit\ benefit\ package|staff\ jujitsu\ credit\ benefits\ package|staff\ jujitsu\ credit\ benefit\ scheme|staff\ jujitsu\ credit\ benefits\ scheme|staff\ jujitsu\ credit\ benefit\ perk|staff\ jujitsu\ credit\ benefits\ perk|employee\ jujitsu\ credit\ benefits\ plan|employee\ jujitsu\ credit\ benefit\ package|employee\ jujitsu\ credit\ benefits\ package|employee\ jujitsu\ credit\ benefit\ scheme|employee\ jujitsu\ credit\ benefits\ scheme|employee\ jujitsu\ credit\ benefit\ perk|employee\ jujitsu\ credit\ benefits\ perk|monthly\ jujitsu\ credit\ benefit\ scheme|monthly\ jujitsu\ credit\ benefits\ scheme|monthly\ jujitsu\ credit\ benefit\ perk|monthly\ jujitsu\ credit\ benefits\ perk|annual\ jujitsu\ credit\ benefits\ program|annual\ jujitsu\ credit\ benefits\ plan|annual\ jujitsu\ credit\ benefits\ package|annual\ jujitsu\ credit\ benefit\ scheme|annual\ jujitsu\ credit\ benefits\ scheme|annual\ jujitsu\ credit\ benefit\ perk|annual\ jujitsu\ credit\ benefits\ perk|generous\ jujitsu\ credit\ benefits\ plan|generous\ jujitsu\ credit\ benefits\ package|generous\ jujitsu\ credit\ benefit\ scheme|generous\ jujitsu\ credit\ benefits\ scheme|generous\ jujitsu\ credit\ benefit\ perk|generous\ jujitsu\ credit\ benefits\ perk|paid\ jujitsu\ credit\ benefit\ program|paid\ jujitsu\ credit\ benefits\ program|paid\ jujitsu\ credit\ benefit\ plan|paid\ jujitsu\ credit\ benefits\ plan|paid\ jujitsu\ credit\ benefit\ package|paid\ jujitsu\ credit\ benefits\ package|paid\ jujitsu\ credit\ benefit\ scheme|paid\ jujitsu\ credit\ benefits\ scheme|paid\ jujitsu\ credit\ benefit\ perk|paid\ jujitsu\ credit\ benefits\ perk|includes\ jujitsu\ credit\ benefits\ program|includes\ jujitsu\ credit\ benefit\ plan|includes\ jujitsu\ credit\ benefits\ plan|includes\ jujitsu\ credit\ benefit\ package|includes\ jujitsu\ credit\ benefits\ package|includes\ jujitsu\ credit\ benefit\ scheme|includes\ jujitsu\ credit\ benefits\ scheme|includes\ jujitsu\ credit\ benefit\ perk|includes\ jujitsu\ credit\ benefits\ perk|with\ jujitsu\ credit\ benefit\ program|with\ jujitsu\ credit\ benefits\ program|with\ jujitsu\ credit\ benefit\ plan|with\ jujitsu\ credit\ benefits\ plan|with\ jujitsu\ credit\ benefit\ package|with\ jujitsu\ credit\ benefits\ package|with\ jujitsu\ credit\ benefit\ scheme|with\ jujitsu\ credit\ benefits\ scheme|with\ jujitsu\ credit\ benefit\ perk|with\ jujitsu\ credit\ benefits\ perk|jujitsu\ credit\ benefit\ for\ fiances|jujitsu\ credit\ benefits\ for\ fiances|jujitsu\ credit\ benefit\ for\ fiancees|jujitsu\ credit\ benefits\ for\ fiancees|jujitsu\ credit\ benefit\ for\ roommates|jujitsu\ credit\ benefits\ for\ roommates|jujitsu\ credit\ benefit\ for\ housemates|jujitsu\ credit\ benefits\ for\ housemates|jujitsu\ credit\ benefit\ for\ neighbors|jujitsu\ credit\ benefits\ for\ neighbors|jujitsu\ credit\ benefit\ for\ neighbours|jujitsu\ credit\ benefits\ for\ neighbours|jujitsu\ credit\ benefit\ for\ guests|jujitsu\ credit\ benefits\ for\ guests|jujitsu\ credit\ benefit\ for\ visitors|jujitsu\ credit\ benefits\ for\ visitors|jujitsu\ credit\ benefit\ lounge|jujitsu\ credit\ benefits\ lounge|jujitsu\ credit\ benefit\ room|jujitsu\ credit\ benefits\ room|jujitsu\ credit\ benefit\ space|jujitsu\ credit\ benefits\ space|jujitsu\ credit\ benefit\ area|jujitsu\ credit\ benefits\ area|jujitsu\ credit\ benefit\ zone|jujitsu\ credit\ benefits\ zone|jujitsu\ credit\ benefit\ corner|jujitsu\ credit\ benefits\ corner|jujitsu\ credit\ benefit\ hub|jujitsu\ credit\ benefits\ hub|jujitsu\ credit\ benefit\ club|jujitsu\ credit\ benefits\ club|jujitsu\ credit\ benefit\ \$4000|jujitsu\ credit\ benefits\ \$4000|jujitsu\ credit\ benefit\ worth\ \$4000|jujitsu\ credit\ benefits\ worth\ \$4000|jujitsu\ credit\ benefit\ up\ to\ \$4000|jujitsu\ credit\ benefits\ up\ to\ \$4000|jujitsu\ credit\ benefit\ \$725|jujitsu\ credit\ benefits\ \$725|jujitsu\ credit\ benefit\ \$775|jujitsu\ credit\ benefits\ \$775|jujitsu\ credit\ benefit\ every\ fortnight|jujitsu\ credit\ benefits\ every\ fortnight|jujitsu\ credit\ benefit\ fortnightly|jujitsu\ credit\ benefits\ fortnightly|jujitsu\ credit\ benefit\ biweekly|jujitsu\ credit\ benefits\ biweekly|jujitsu\ credit\ benefit\ every\ two\ weeks|jujitsu\ credit\ benefits\ every\ two\ weeks|jujitsu\ credit\ benefit\ every\ two\ months|jujitsu\ credit\ benefits\ every\ two\ months|jujitsu\ credit\ benefit\~|jujitsu\ credit\ benefits\~|jujitsu\ credit\ benefit\*|jujitsu\ credit\ benefits\*|jujitsu\ credit\ benefit\ for\ landlords|jujitsu\ credit\ benefits\ for\ landlords|jujitsu\ credit\ benefit\ for\ landladies|jujitsu\ credit\ benefits\ for\ landladies|jujitsu\ credit\ benefit\ for\ tenants|jujitsu\ credit\ benefits\ for\ tenants|jujitsu\ credit\ benefit\ for\ renters|jujitsu\ credit\ benefits\ for\ renters|jujitsu\ credit\ benefit\ for\ homeowners|jujitsu\ credit\ benefits\ for\ homeowners|jujitsu\ credit\ benefit\ for\ residents|jujitsu\ credit\ benefits\ for\ residents|jujitsu\ credit\ benefit\ for\ occupants|jujitsu\ credit\ benefits\ for\ occupants|jujitsu\ credit\ benefit\ for\ dwellers|jujitsu\ credit\ benefits\ for\ dwellers|jujitsu\ credit\ benefit\ for\ lodgers|jujitsu\ credit\ benefits\ for\ lodgers|jujitsu\ credit\ benefit\ for\ boarders|jujitsu\ credit\ benefits\ for\ boarders|jujitsu\ credit\ benefit\ arena|jujitsu\ credit\ benefits\ arena|jujitsu\ credit\ benefit\ stadium|jujitsu\ credit\ benefits\ stadium|jujitsu\ credit\ benefit\ venue|jujitsu\ credit\ benefits\ venue|jujitsu\ credit\ benefit\ campus|jujitsu\ credit\ benefits\ campus|jujitsu\ credit\ benefit\ facility|jujitsu\ credit\ benefits\ facility|jujitsu\ credit\ benefit\ complex|jujitsu\ credit\ benefits\ complex|jujitsu\ credit\ benefit\ pavilion|jujitsu\ credit\ benefits\ pavilion|jujitsu\ credit\ benefit\ terrace|jujitsu\ credit\ benefits\ terrace|jujitsu\ credit\ benefit\ balcony|jujitsu\ credit\ benefits\ balcony|jujitsu\ credit\ benefit\ deck|jujitsu\ credit\ benefits\ deck|jujitsu\ credit\ benefit\ patio|jujitsu\ credit\ benefits\ patio|jujitsu\ credit\ benefit\ \$4500|jujitsu\ credit\ benefits\ \$4500|jujitsu\ credit\ benefit\ worth\ \$4500|jujitsu\ credit\ benefits\ worth\ \$4500|jujitsu\ credit\ benefit\ up\ to\ \$4500|jujitsu\ credit\ benefits\ up\ to\ \$4500|jujitsu\ credit\ benefit\ \$825|jujitsu\ credit\ benefits\ \$825|jujitsu\ credit\ benefit\ \$875|jujitsu\ credit\ benefits\ \$875|jujitsu\ credit\ benefit\ each\ quarter|jujitsu\ credit\ benefits\ each\ quarter|jujitsu\ credit\ benefit\ per\ quarter|jujitsu\ credit\ benefits\ per\ quarter|jujitsu\ credit\ benefit\ every\ semester|jujitsu\ credit\ benefits\ every\ semester|jujitsu\ credit\ benefit\ each\ semester|jujitsu\ credit\ benefits\ each\ semester|jujitsu\ credit\ benefit\ per\ semester|jujitsu\ credit\ benefits\ per\ semester|jujitsu\ credit\ benefit\ every\ trimester|jujitsu\ credit\ benefits\ every\ trimester|jujitsu\ credit\ benefit\^|jujitsu\ credit\ benefits\^|jujitsu\ credit\ benefit\#|jujitsu\ credit\ benefits\#|jujitsu\ credit\ benefit@|jujitsu\ credit\ benefits@|•jujitsu\ credit\ benefit|•jujitsu\ credit\ benefits|\*\ jujitsu\ credit\ benefit|\*\ jujitsu\ credit\ benefits|>\ jujitsu\ credit\ benefit|>\ jujitsu\ credit\ benefits|—\ jujitsu\ credit\ benefit|—\ jujitsu\ credit\ benefits|–\ jujitsu\ credit\ benefit|–\ jujitsu\ credit\ benefits|enjoy\ jujitsu\ credit\ benefit|enjoy\ jujitsu\ credit\ benefits|enjoy\ jujitsu\ credit\ benefit\ program|enjoy\ jujitsu\ credit\ benefits\ program|get\ jujitsu\ credit\ benefit|get\ jujitsu\ credit\ benefits|get\ jujitsu\ credit\ benefit\ program|get\ jujitsu\ credit\ benefits\ program|receive\ jujitsu\ credit\ benefit|receive\ jujitsu\ credit\ benefits|receive\ jujitsu\ credit\ benefit\ program|receive\ jujitsu\ credit\ benefits\ program|offering\ jujitsu\ credit\ benefit|offering\ jujitsu\ credit\ benefits|offering\ jujitsu\ credit\ benefit\ program|offering\ jujitsu\ credit\ benefits\ program|providing\ jujitsu\ credit\ benefit|providing\ jujitsu\ credit\ benefits|providing\ jujitsu\ credit\ benefit\ program|providing\ jujitsu\ credit\ benefits\ program|featuring\ jujitsu\ credit\ benefit|featuring\ jujitsu\ credit\ benefits|featuring\ jujitsu\ credit\ benefit\ program|featuring\ jujitsu\ credit\ benefits\ program|jujitsu\ credit\ benefit\ \&\ rewards|jujitsu\ credit\ benefits\ \&\ rewards|jujitsu\ credit\ benefit\ \+\ rewards|jujitsu\ credit\ benefits\ \+\ rewards|jujitsu\ credit\ benefit\ \&\ savings|jujitsu\ credit\ benefits\ \&\ savings|jujitsu\ credit\ benefit\ \+\ savings|jujitsu\ credit\ benefits\ \+\ savings|jujitsu\ credit\ benefit\ \&\ discounts|jujitsu\ credit\ benefits\ \&\ discounts|jujitsu\ credit\ benefit\ \+\ discounts|jujitsu\ credit\ benefits\ \+\ discounts|‹jujitsu\ credit\ benefit›|‹jujitsu\ credit\ benefits›|„jujitsu\ credit\ benefit“|„jujitsu\ credit\ benefits“|〈jujitsu\ credit\ benefit〉|〈jujitsu\ credit\ benefits〉|​jujitsu\ credit\ benefit|​jujitsu\ credit\ benefits|jujitsu\ credit\ benefit​|jujitsu\ credit\ benefits​|⁠jujitsu\ credit\ benefit|⁠jujitsu\ credit\ benefits|jujitsu\ credit\ benefit⁠|jujitsu\ credit\ benefits⁠|﻿jujitsu\ credit\ benefit|﻿jujitsu\ credit\ benefits|jujitsu\ credit\ benefit﻿|jujitsu\ credit\ benefits﻿|great\ jujitsu\ credit\ benefit|great\ jujitsu\ credit\ benefits|great\ jujitsu\ credit\ benefit\ program|discounted\ jujitsu\ credit\ benefit|discounted\ jujitsu\ credit\ benefits|discounted\ jujitsu\ credit\ benefit\ program|employer\-paid\ jujitsu\ credit\ benefit|employer\-paid\ jujitsu\ credit\ benefits|employer\-paid\ jujitsu\ credit\ benefit\ program|company\-paid\ jujitsu\ credit\ benefit|company\-paid\ jujitsu\ credit\ benefits|company\-paid\ jujitsu\ credit\ benefit\ program|exclusive\ jujitsu\ credit\ benefit|exclusive\ jujitsu\ credit\ benefits|exclusive\ jujitsu\ credit\ benefit\ program|premium\ jujitsu\ credit\ benefit|premium\ jujitsu\ credit\ benefits|premium\ jujitsu\ credit\ benefit\ program|jujitsu\ credit\ benefit\ after\ probation|jujitsu\ credit\ benefits\ after\ probation|jujitsu\ credit\ benefit\ for\ part\-time\ employees|jujitsu\ credit\ benefits\ for\ part\-time\ employees|jujitsu\ credit\ benefit\ for\ full\-time\ employees|jujitsu\ credit\ benefits\ for\ full\-time\ employees|jujitsu\ credit\ benefit\?\?|jujitsu\ credit\ benefits\?\?|jujitsu\ credit\ benefits!\?|jujitsu\ credit\ benefit\ for\ customers|jujitsu\ credit\ benefits\ for\ customers|jujitsu\ credit\ benefit\ for\ clients|jujitsu\ credit\ benefits\ for\ clients|jujitsu\ credit\ benefits\ for\ members|jujitsu\ credit\ benefit\ for\ subscribers|jujitsu\ credit\ benefits\ for\ subscribers|jujitsu\ credit\ benefit\ for\ patrons|jujitsu\ credit\ benefits\ for\ patrons|jujitsu\ credit\ benefit\ for\ shoppers|jujitsu\ credit\ benefits\ for\ shoppers|jujitsu\ credit\ benefit\ for\ buyers|jujitsu\ credit\ benefits\ for\ buyers|jujitsu\ credit\ benefit\ for\ users|jujitsu\ credit\ benefits\ for\ users|jujitsu\ credit\ benefit\ studio|jujitsu\ credit\ benefits\ studio|jujitsu\ credit\ benefit\ gymnasium|jujitsu\ credit\ benefits\ gymnasium|jujitsu\ credit\ benefit\ courtyard|jujitsu\ credit\ benefits\ courtyard|jujitsu\ credit\ benefit\ garden|jujitsu\ credit\ benefits\ garden|jujitsu\ credit\ benefit\ rooftop|jujitsu\ credit\ benefits\ rooftop|jujitsu\ credit\ benefit\ clubhouse|jujitsu\ credit\ benefits\ clubhouse|jujitsu\ credit\ benefit\ lodge|jujitsu\ credit\ benefits\ lodge|jujitsu\ credit\ benefit\ resort|jujitsu\ credit\ benefits\ resort|jujitsu\ credit\ benefit\ \$5000|jujitsu\ credit\ benefits\ \$5000|jujitsu\ credit\ benefit\ worth\ \$5000|jujitsu\ credit\ benefits\ worth\ \$5000|jujitsu\ credit\ benefit\ up\ to\ \$5000|jujitsu\ credit\ benefits\ up\ to\ \$5000|jujitsu\ credit\ benefit\ \$925|jujitsu\ credit\ benefits\ \$925|jujitsu\ credit\ benefit\ \$975|jujitsu\ credit\ benefits\ \$975|jujitsu\ credit\ benefit\ per\ annum|jujitsu\ credit\ benefits\ per\ annum|jujitsu\ credit\ benefit\ each\ trimester|jujitsu\ credit\ benefits\ each\ trimester|jujitsu\ credit\ benefit\ per\ trimester|jujitsu\ credit\ benefits\ per\ trimester|jujitsu\ credit\ benefit\ every\ academic\ year|jujitsu\ credit\ benefits\ every\ academic\ year|jujitsu\ credit\ benefit\ each\ academic\ year|jujitsu\ credit\ benefits\ each\ academic\ year|claim\ jujitsu\ credit\ benefit|claim\ jujitsu\ credit\ benefits|redeem\ jujitsu\ credit\ benefit|redeem\ jujitsu\ credit\ benefits|unlock\ jujitsu\ credit\ benefit|unlock\ jujitsu\ credit\ benefits|access\ jujitsu\ credit\ benefit|access\ jujitsu\ credit\ benefits|explore\ jujitsu\ credit\ benefit|explore\ jujitsu\ credit\ benefits|discover\ jujitsu\ credit\ benefit|discover\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ \&\ bonuses|jujitsu\ credit\ benefits\ \&\ bonuses|jujitsu\ credit\ benefit\ \+\ bonuses|jujitsu\ credit\ benefits\ \+\ bonuses|jujitsu\ credit\ benefit\ \&\ offers|jujitsu\ credit\ benefits\ \&\ offers|jujitsu\ credit\ benefit\ \+\ offers|jujitsu\ credit\ benefits\ \+\ offers|jujitsu\ credit\ benefit\ \&\ deals|jujitsu\ credit\ benefits\ \&\ deals|jujitsu\ credit\ benefit\ \+\ deals|jujitsu\ credit\ benefits\ \+\ deals|《jujitsu\ credit\ benefit》|《jujitsu\ credit\ benefits》|「jujitsu\ credit\ benefit」|「jujitsu\ credit\ benefits」|【jujitsu\ credit\ benefit】|【jujitsu\ credit\ benefits】|jujitsu\ credit\ benefit%|jujitsu\ credit\ benefits%|amazing\ jujitsu\ credit\ benefit|amazing\ jujitsu\ credit\ benefits|amazing\ jujitsu\ credit\ benefit\ program|wonderful\ jujitsu\ credit\ benefit|wonderful\ jujitsu\ credit\ benefits|wonderful\ jujitsu\ credit\ benefit\ program|outstanding\ jujitsu\ credit\ benefit|outstanding\ jujitsu\ credit\ benefits|outstanding\ jujitsu\ credit\ benefit\ program|exceptional\ jujitsu\ credit\ benefit|exceptional\ jujitsu\ credit\ benefits|exceptional\ jujitsu\ credit\ benefit\ program|special\ jujitsu\ credit\ benefit|special\ jujitsu\ credit\ benefits|special\ jujitsu\ credit\ benefit\ program|unique\ jujitsu\ credit\ benefit|unique\ jujitsu\ credit\ benefits|unique\ jujitsu\ credit\ benefit\ program|\$200\ jujitsu\ credit\ benefit|\$200\ jujitsu\ credit\ benefits|\$500\ jujitsu\ credit\ benefit|\$500\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ up\ to\ \$500|jujitsu\ credit\ benefits\ up\ to\ \$500|jujitsu\ credit\ benefit\ on\ fridays|jujitsu\ credit\ benefits\ on\ fridays|jujitsu\ credit\ benefit\ on\ weekends|jujitsu\ credit\ benefits\ on\ weekends|jujitsu\ credit\ benefit\ every\ friday|jujitsu\ credit\ benefit\ each\ friday|jujitsu\ credit\ benefit\ for\ athletes|jujitsu\ credit\ benefits\ for\ athletes|jujitsu\ credit\ benefit\ for\ players|jujitsu\ credit\ benefits\ for\ players|jujitsu\ credit\ benefit\ for\ coaches|jujitsu\ credit\ benefits\ for\ coaches|jujitsu\ credit\ benefit\ for\ referees|jujitsu\ credit\ benefits\ for\ referees|jujitsu\ credit\ benefit\ for\ spectators|jujitsu\ credit\ benefits\ for\ spectators|jujitsu\ credit\ benefit\ for\ fans|jujitsu\ credit\ benefits\ for\ fans|jujitsu\ credit\ benefit\ for\ supporters|jujitsu\ credit\ benefits\ for\ supporters|jujitsu\ credit\ benefit\ field|jujitsu\ credit\ benefits\ field|jujitsu\ credit\ benefit\ court|jujitsu\ credit\ benefits\ court|jujitsu\ credit\ benefit\ pitch|jujitsu\ credit\ benefits\ pitch|jujitsu\ credit\ benefit\ rink|jujitsu\ credit\ benefits\ rink|jujitsu\ credit\ benefit\ pool|jujitsu\ credit\ benefits\ pool|jujitsu\ credit\ benefit\ track|jujitsu\ credit\ benefits\ track|jujitsu\ credit\ benefit\ trail|jujitsu\ credit\ benefits\ trail|jujitsu\ credit\ benefit\ beach|jujitsu\ credit\ benefits\ beach|jujitsu\ credit\ benefit\ \$5500|jujitsu\ credit\ benefits\ \$5500|jujitsu\ credit\ benefit\ worth\ \$5500|jujitsu\ credit\ benefits\ worth\ \$5500|jujitsu\ credit\ benefit\ up\ to\ \$5500|jujitsu\ credit\ benefits\ up\ to\ \$5500|jujitsu\ credit\ benefit\ \$1025|jujitsu\ credit\ benefits\ \$1025|jujitsu\ credit\ benefit\ \$1075|jujitsu\ credit\ benefits\ \$1075|jujitsu\ credit\ benefit\ each\ season|jujitsu\ credit\ benefits\ each\ season|jujitsu\ credit\ benefit\ per\ season|jujitsu\ credit\ benefits\ per\ season|jujitsu\ credit\ benefit\ every\ term|jujitsu\ credit\ benefits\ every\ term|jujitsu\ credit\ benefit\ each\ term|jujitsu\ credit\ benefits\ each\ term|jujitsu\ credit\ benefit\ per\ term|jujitsu\ credit\ benefits\ per\ term|join\ jujitsu\ credit\ benefit|join\ jujitsu\ credit\ benefits|try\ jujitsu\ credit\ benefit|try\ jujitsu\ credit\ benefits|book\ jujitsu\ credit\ benefit|book\ jujitsu\ credit\ benefits|reserve\ jujitsu\ credit\ benefit|reserve\ jujitsu\ credit\ benefits|schedule\ jujitsu\ credit\ benefit|schedule\ jujitsu\ credit\ benefits|attend\ jujitsu\ credit\ benefit|attend\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ \&\ prizes|jujitsu\ credit\ benefits\ \&\ prizes|jujitsu\ credit\ benefit\ \+\ prizes|jujitsu\ credit\ benefits\ \+\ prizes|jujitsu\ credit\ benefit\ \&\ gifts|jujitsu\ credit\ benefits\ \&\ gifts|jujitsu\ credit\ benefit\ \+\ gifts|jujitsu\ credit\ benefits\ \+\ gifts|jujitsu\ credit\ benefit\ \&\ treats|jujitsu\ credit\ benefits\ \&\ treats|jujitsu\ credit\ benefit\ \+\ treats|jujitsu\ credit\ benefits\ \+\ treats|〔jujitsu\ credit\ benefit〕|〔jujitsu\ credit\ benefits〕|『jujitsu\ credit\ benefit』|『jujitsu\ credit\ benefits』|jujitsu\ credit\ benefit_|jujitsu\ credit\ benefits_|jujitsu\ credit\ benefit>|jujitsu\ credit\ benefits>|our\ weekly\ jujitsu\ credit\ benefit|our\ weekly\ jujitsu\ credit\ benefits|our\ monthly\ jujitsu\ credit\ benefit|our\ monthly\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefits\ of\ \$75|weekly\ jujitsu\ credit\ benefits\ package|jujitsu\ credit\ benefit\ for\ casual\ staff|jujitsu\ credit\ benefits\ for\ casual\ staff|jujitsu\ credit\ benefit\ for\ agency\ staff|jujitsu\ credit\ benefits\ for\ agency\ staff|jujitsu\ credit\ benefit\ for\ associates|jujitsu\ credit\ benefits\ for\ associates|jujitsu\ credit\ benefit\ for\ consultants|jujitsu\ credit\ benefits\ for\ consultants|jujitsu\ credit\ benefit\ for\ bar\ staff|jujitsu\ credit\ benefits\ for\ bar\ staff|jujitsu\ credit\ benefit\ for\ leadership|jujitsu\ credit\ benefits\ for\ leadership|jujitsu\ credit\ benefit\ for\ supervisors|jujitsu\ credit\ benefits\ for\ supervisors|jujitsu\ credit\ benefit\ of\ 200\ dollars|jujitsu\ credit\ benefits\ of\ 200\ dollars|jujitsu\ credit\ benefit\ for\ employees\ only|jujitsu\ credit\ benefits\ for\ employees\ only|jujitsu\ credit\ benefit\ up\ to\ \$50|jujitsu\ credit\ benefits\ up\ to\ \$50|jujitsu\ credit\ benefit\ \$50|jujitsu\ credit\ benefits\ \$50|jujitsu\ credit\ benefit\ \-\ free|jujitsu\ credit\ benefits\ \-\ free|jujitsu\ credit\ benefit\ starting\ now|jujitsu\ credit\ benefits\ starting\ now|unlimited\ jujitsu\ credit\ benefit|unlimited\ jujitsu\ credit\ benefits|unlimited\ jujitsu\ credit\ benefit\ program|full\ jujitsu\ credit\ benefit|full\ jujitsu\ credit\ benefits|full\ jujitsu\ credit\ benefit\ program|comprehensive\ jujitsu\ credit\ benefit|comprehensive\ jujitsu\ credit\ benefits|comprehensive\ jujitsu\ credit\ benefit\ program|onsite\ jujitsu\ credit\ benefit|onsite\ jujitsu\ credit\ benefits|onsite\ jujitsu\ credit\ benefit\ program|on\-site\ jujitsu\ credit\ benefit|on\-site\ jujitsu\ credit\ benefits|on\-site\ jujitsu\ credit\ benefit\ program|jujitsu\ credit\ benefit\ programme|jujitsu\ credit\ benefits\ programme|jujitsu\ credit\ benefit\ programmes|jujitsu\ credit\ benefit\ \(annual\)|jujitsu\ credit\ benefits\ \(annual\)|jujitsu\ credit\ benefit\ covered|jujitsu\ credit\ benefits\ covered|jujitsu\ credit\ benefit\ upon\ joining|jujitsu\ credit\ benefits\ upon\ joining|jujitsu\ credit\ benefit\ on\ joining|jujitsu\ credit\ benefit\ when\ you\ join|jujitsu\ credit\ benefit\ program:|jujitsu\ credit\ benefit\ program\?|jujitsu\ credit\ benefits\ program:|\*\*jujitsu\ credit\ benefit\ program\*\*|\*jujitsu\ credit\ benefit\ program\*|jujitsu\ credit\ benefit\ deals|jujitsu\ credit\ benefit\ offers|jujitsu\ credit\ benefits\ deals|jujitsu\ credit\ benefits\ offers|jujitsu\ credit\ benefit\ included\?|jujitsu\ credit\ benefits\ included\?|jujitsu\ credit\ benefit\ guaranteed|jujitsu\ credit\ benefits\ guaranteed|jujitsu\ credit\ benefit\ on\ us|jujitsu\ credit\ benefits\ on\ us|jujitsu\ credit\ benefit\ too|jujitsu\ credit\ benefits\ too|jujitsu\ credit\ benefit\ in\ pay|jujitsu\ credit\ benefits\ in\ pay|jujitsu\ credit\ benefit\ \(level\ 2\)|jujitsu\ credit\ benefits\ \(level\ 2\)|jujitsu\ credit\ benefit\ level\ 2|jujitsu\ credit\ benefits\ level\ 2|jujitsu\ credit\ benefit\ \(level\ 3\)|jujitsu\ credit\ benefit\ level\ 3|jujitsu\ credit\ benefit\ \(optional\)|jujitsu\ credit\ benefits\ \(optional\)|jujitsu\ credit\ benefit\ \(voluntary\)|jujitsu\ credit\ benefits\ \(voluntary\)|jujitsu\ credit\ benefit\ \(elective\)|jujitsu\ credit\ benefits\ \(elective\)|jujitsu\ credit\ benefit\ \(extra\)|jujitsu\ credit\ benefits\ \(extra\)|jujitsu\ credit\ benefit\ \(bonus\)|jujitsu\ credit\ benefits\ \(bonus\)|jujitsu\ credit\ benefit\ \(additional\)|jujitsu\ credit\ benefits\ \(additional\)|jujitsu\ credit\ benefit\ \(available\)|jujitsu\ credit\ benefits\ \(available\)|jujitsu\ credit\ benefit\ \(offered\)|jujitsu\ credit\ benefits\ \(offered\)|jujitsu\ credit\ benefit\ \(provided\)|jujitsu\ credit\ benefits\ \(provided\)|jujitsu\ credit\ benefit\ \(complimentary\)|jujitsu\ credit\ benefits\ \(complimentary\)|jujitsu\ credit\ benefit\ \(free\ of\ charge\)|jujitsu\ credit\ benefits\ \(free\ of\ charge\)|jujitsu\ credit\ benefit\ \(at\ no\ cost\)|jujitsu\ credit\ benefits\ \(at\ no\ cost\)|jujitsu\ credit\ benefit\ \(where\ applicable\)|jujitsu\ credit\ benefits\ \(where\ applicable\)|jujitsu\ credit\ benefit\ \(subject\ to\ availability\)|jujitsu\ credit\ benefits\ \(subject\ to\ availability\)|jujitsu\ credit\ benefit\ \(terms\ apply\)|jujitsu\ credit\ benefits\ \(terms\ apply\)|jujitsu\ credit\ benefit\ optional|jujitsu\ credit\ benefits\ optional|optional\ jujitsu\ credit\ benefit|optional\ jujitsu\ credit\ benefits|jujitsu\ credit\ optional\ benefit|jujitsu\ credit\ optional\ benefits|jujitsu\ credit\ benefit\ as\ an\ extra|jujitsu\ credit\ benefits\ as\ an\ extra|jujitsu\ credit\ benefit\ as\ a\ bonus|jujitsu\ credit\ benefits\ as\ a\ bonus|jujitsu\ credit\ benefit\ where\ applicable|jujitsu\ credit\ benefits\ where\ applicable|jujitsu\ credit\ benefit\ subject\ to\ availability|jujitsu\ credit\ benefits\ subject\ to\ availability|jujitsu\ credit\ benefit\ terms\ apply|jujitsu\ credit\ benefits\ terms\ apply|jujitsu\ credit\ benefit\ at\ no\ extra\ cost|jujitsu\ credit\ benefits\ at\ no\ extra\ cost|jujitsu\ credit\ benefit\ free\ of\ charge|jujitsu\ credit\ benefits\ free\ of\ charge|jujitsu\ credit\ benefit\ at\ no\ charge|jujitsu\ credit\ benefits\ at\ no\ charge|jujitsu\ credit\ benefit\ as\ part\ of\ compensation|jujitsu\ credit\ benefits\ as\ part\ of\ compensation|jujitsu\ credit\ benefit\ available\ now|jujitsu\ credit\ benefits\ available\ now|jujitsu\ credit\ benefit\ to\ employees|jujitsu\ credit\ benefits\ to\ employees|jujitsu\ credit\ benefit\ offering|jujitsu\ credit\ benefits\ offering|jujitsu\ credit\ benefit\ as\ well|jujitsu\ credit\ benefits\ as\ well|jujitsu\ credit\ benefit\ daily|jujitsu\ credit\ benefits\ daily|jujitsu\ credit\ benefit\ at\ work|jujitsu\ credit\ benefits\ at\ work|jujitsu\ credit\ benefit\ on\ site|jujitsu\ credit\ benefits\ on\ site|jujitsu\ credit\ benefit\ program\ at\ work|jujitsu\ credit\ benefit\ program\ on\ site|jujitsu\ credit\ benefit—included|jujitsu\ credit\ benefits—included|jujitsu\ credit\ benefit\ \&\ program|jujitsu\ credit\ benefits\ \&\ program|jujitsu\ credit\ benefit\ \(no\ cost\)|jujitsu\ credit\ benefits\ \(no\ cost\)|jujitsu\ credit\ benefit\ for\ the\ season|jujitsu\ credit\ benefits\ for\ the\ season|jujitsu\ credit\ benefit\ annual|jujitsu\ credit\ benefits\ annual|eligible\ for\ jujitsu\ credit\ benefit|eligible\ for\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ eligible|jujitsu\ credit\ benefits\ eligible|free\ jujitsu\ credit\ benefit\ \(optional\)|free\ jujitsu\ credit\ benefits\ \(optional\)|jujitsu\ credit\ benefit\ \(perk\)|jujitsu\ credit\ benefits\ \(perk\)|jujitsu\ credit\ benefit\ \(yearly\)|jujitsu\ credit\ benefits\ \(yearly\)|jujitsu\ credit\ benefit\ \(seasonal\)|jujitsu\ credit\ benefits\ \(seasonal\)|jujitsu\ credit\ benefit\ \(unlimited\)|jujitsu\ credit\ benefits\ \(unlimited\)|jujitsu\ credit\ benefit\ \(for\ all\)|jujitsu\ credit\ benefits\ \(for\ all\)|jujitsu\ credit\ benefit\ \(season\)|jujitsu\ credit\ benefits\ \(season\)|jujitsu\ credit\ benefit\ for\ cousin|jujitsu\ credit\ benefits\ for\ cousin|jujitsu\ credit\ benefit\ for\ son|jujitsu\ credit\ benefits\ for\ son|jujitsu\ credit\ benefit\ for\ daughter|jujitsu\ credit\ benefits\ for\ daughter|jujitsu\ credit\ benefit\ for\ brother|jujitsu\ credit\ benefits\ for\ brother|jujitsu\ credit\ benefit\ for\ sister|jujitsu\ credit\ benefits\ for\ sister|jujitsu\ credit\ benefit\ for\ husband|jujitsu\ credit\ benefits\ for\ husband|jujitsu\ credit\ benefit\ for\ wife|jujitsu\ credit\ benefits\ for\ wife|jujitsu\ credit\ benefit\ for\ niece|jujitsu\ credit\ benefits\ for\ niece|jujitsu\ credit\ benefit\ for\ nephew|jujitsu\ credit\ benefits\ for\ nephew|jujitsu\ credit\ benefit\ for\ uncle|jujitsu\ credit\ benefits\ for\ uncle|jujitsu\ credit\ benefit\ for\ aunt|jujitsu\ credit\ benefits\ for\ aunt|jujitsu\ credit\ benefit\ for\ grandchild|jujitsu\ credit\ benefits\ for\ grandchild|jujitsu\ credit\ benefit\ for\ sibling|jujitsu\ credit\ benefits\ for\ sibling|jujitsu\ credit\ benefit\ for\ parent|jujitsu\ credit\ benefits\ for\ parent|jujitsu\ credit\ benefit\ for\ mother|jujitsu\ credit\ benefits\ for\ mother|jujitsu\ credit\ benefit\ for\ father|jujitsu\ credit\ benefits\ for\ father|jujitsu\ credit\ benefit\ for\ child|jujitsu\ credit\ benefits\ for\ child|jujitsu\ credit\ benefit\ for\ spouse|jujitsu\ credit\ benefits\ for\ spouse|jujitsu\ credit\ benefit\ for\ partner|jujitsu\ credit\ benefits\ for\ partner|jujitsu\ credit\ benefit\ for\ dependent|jujitsu\ credit\ benefits\ for\ dependent|jujitsu\ credit\ benefit\ for\ retiree|jujitsu\ credit\ benefits\ for\ retiree|jujitsu\ credit\ benefit\ for\ veteran|jujitsu\ credit\ benefits\ for\ veteran|jujitsu\ credit\ benefit\ for\ senior|jujitsu\ credit\ benefits\ for\ senior|jujitsu\ credit\ benefit\ for\ grandparent|jujitsu\ credit\ benefits\ for\ grandparent|jujitsu\ credit\ benefit\ for\ toddler|jujitsu\ credit\ benefits\ for\ toddler|jujitsu\ credit\ benefit\ for\ infant|jujitsu\ credit\ benefits\ for\ infant|jujitsu\ credit\ benefit\ for\ baby|jujitsu\ credit\ benefits\ for\ baby|jujitsu\ credit\ benefit\ for\ teen|jujitsu\ credit\ benefits\ for\ teen|jujitsu\ credit\ benefit\ for\ teenager|jujitsu\ credit\ benefits\ for\ teenager|jujitsu\ credit\ benefit\ for\ adult|jujitsu\ credit\ benefits\ for\ adult|jujitsu\ credit\ benefit\ for\ woman|jujitsu\ credit\ benefits\ for\ woman|jujitsu\ credit\ benefit\ for\ man|jujitsu\ credit\ benefits\ for\ man|jujitsu\ credit\ benefit\ for\ girl|jujitsu\ credit\ benefits\ for\ girl|jujitsu\ credit\ benefit\ for\ boy|jujitsu\ credit\ benefits\ for\ boy|jujitsu\ credit\ benefit\ for\ your\ family|jujitsu\ credit\ benefits\ for\ your\ family|jujitsu\ credit\ benefit\ for\ family|jujitsu\ credit\ benefits\ for\ family|jujitsu\ credit\ benefit\ for\ your\ friends|jujitsu\ credit\ benefits\ for\ your\ friends|jujitsu\ credit\ benefit\ program\ included|jujitsu\ credit\ benefits\ program\ included|jujitsu\ credit\ benefit\ package\ included|jujitsu\ credit\ benefits\ package\ included|jujitsu\ credit\ benefit\ plan\ included|jujitsu\ credit\ benefits\ plan\ included|jujitsu\ credit\ benefit\ for\ coworkers|jujitsu\ credit\ benefits\ for\ coworkers|jujitsu\ credit\ benefit\ for\ co\-workers|jujitsu\ credit\ benefits\ for\ co\-workers|jujitsu\ credit\ benefit\ for\ coworker|jujitsu\ credit\ benefits\ for\ coworker|jujitsu\ credit\ benefit\ tomorrow|jujitsu\ credit\ benefits\ tomorrow|jujitsu\ credit\ benefit\ forever|jujitsu\ credit\ benefits\ forever|jujitsu\ credit\ benefit\ plus|jujitsu\ credit\ benefits\ plus|jujitsu\ credit\ benefit\ tonight|jujitsu\ credit\ benefits\ tonight|jujitsu\ credit\ benefit\ always|jujitsu\ credit\ benefits\ always|jujitsu\ credit\ benefit\ gym|jujitsu\ credit\ benefits\ gym|jujitsu\ credit\ benefit\ \(gym\)|jujitsu\ credit\ benefits\ \(gym\)|jujitsu\ credit\ benefit\ for\ friend|jujitsu\ credit\ benefits\ for\ friend|jujitsu\ credit\ benefit\ for\ friends|jujitsu\ credit\ benefits\ for\ friends|jujitsu\ credit\ benefit\ for\ grandma|jujitsu\ credit\ benefits\ for\ grandma|jujitsu\ credit\ benefit\ for\ grandpa|jujitsu\ credit\ benefits\ for\ grandpa|jujitsu\ credit\ benefit\ for\ roommate|jujitsu\ credit\ benefits\ for\ roommate|jujitsu\ credit\ benefit\ for\ boyfriend|jujitsu\ credit\ benefits\ for\ boyfriend|jujitsu\ credit\ benefit\ for\ girlfriend|jujitsu\ credit\ benefits\ for\ girlfriend|jujitsu\ credit\ benefit\ of\ \$650|jujitsu\ credit\ benefits\ of\ \$650|jujitsu\ credit\ benefit\ worth\ \$650|jujitsu\ credit\ benefits\ worth\ \$650|jujitsu\ credit\ benefit\ up\ to\ \$650|jujitsu\ credit\ benefits\ up\ to\ \$650|jujitsu\ credit\ benefit\ \$650|jujitsu\ credit\ benefits\ \$650|jujitsu\ credit\ benefit\ of\ \$750|jujitsu\ credit\ benefits\ of\ \$750|jujitsu\ credit\ benefit\ worth\ \$750|jujitsu\ credit\ benefits\ worth\ \$750|jujitsu\ credit\ benefit\ up\ to\ \$750|jujitsu\ credit\ benefits\ up\ to\ \$750|jujitsu\ credit\ benefit\ \$750|jujitsu\ credit\ benefits\ \$750|jujitsu\ credit\ benefit\ of\ \$850|jujitsu\ credit\ benefits\ of\ \$850|jujitsu\ credit\ benefit\ worth\ \$850|jujitsu\ credit\ benefits\ worth\ \$850|jujitsu\ credit\ benefit\ up\ to\ \$850|jujitsu\ credit\ benefits\ up\ to\ \$850|jujitsu\ credit\ benefit\ \$850|jujitsu\ credit\ benefits\ \$850|jujitsu\ credit\ benefit\ \(pool\)|jujitsu\ credit\ benefits\ \(pool\)|jujitsu\ credit\ benefit\ \(court\)|jujitsu\ credit\ benefits\ \(court\)|jujitsu\ credit\ benefit\ \(field\)|jujitsu\ credit\ benefits\ \(field\)|jujitsu\ credit\ benefit\ \(track\)|jujitsu\ credit\ benefits\ \(track\)|jujitsu\ credit\ benefit\ \(rink\)|jujitsu\ credit\ benefits\ \(rink\)|jujitsu\ credit\ benefit\ \(studio\)|jujitsu\ credit\ benefits\ \(studio\)|jujitsu\ credit\ benefit"|jujitsu\ credit\ benefits"|jujitsu\ credit\ benefit'|jujitsu\ credit\ benefits'|jujitsu\ credit\ benefit\]|jujitsu\ credit\ benefits\]|jujitsu\ credit\ benefit\}|jujitsu\ credit\ benefits\}|jujitsu\ credit\ benefit”|jujitsu\ credit\ benefits”|jujitsu\ credit\ benefit’|jujitsu\ credit\ benefits’|jujitsu\ credit\ benefit»|jujitsu\ credit\ benefits»|employer\ jujitsu\ credit\ benefit|employer\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ paid|jujitsu\ credit\ benefits\ paid|jujitsu\ credit\ benefit\ quarterly|jujitsu\ credit\ benefits\ quarterly|jujitsu\ credit\ benefit\ 2x\ a\ month|jujitsu\ credit\ benefits\ 2x\ a\ month|jujitsu\ credit\ benefit\ 2x\ per\ month|jujitsu\ credit\ benefits\ 2x\ per\ month|jujitsu\ credit\ benefit\ 2x\ monthly|jujitsu\ credit\ benefits\ 2x\ monthly|\-\ jujitsu\ credit\ benefit|\-\ jujitsu\ credit\ benefits|•\ jujitsu\ credit\ benefit|•\ jujitsu\ credit\ benefits|·\ jujitsu\ credit\ benefit|·\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ —|jujitsu\ credit\ benefits\ —|jujitsu\ credit\ benefit\ •|jujitsu\ credit\ benefits\ •|jujitsu\ credit\ benefit\ \(sauna\)|jujitsu\ credit\ benefits\ \(sauna\)|jujitsu\ credit\ benefit\ \(spa\)|jujitsu\ credit\ benefits\ \(spa\)|jujitsu\ credit\ benefit\ sauna|jujitsu\ credit\ benefits\ sauna|jujitsu\ credit\ benefit\ spa|jujitsu\ credit\ benefits\ spa|jujitsu\ credit\ benefit\ for\ pets|jujitsu\ credit\ benefits\ for\ pets|jujitsu\ credit\ benefit\ for\ pet|jujitsu\ credit\ benefits\ for\ pet|jujitsu\ credit\ benefit\ plus\ perks|jujitsu\ credit\ benefits\ plus\ perks|jujitsu\ credit\ benefit\ plus\ benefits|jujitsu\ credit\ benefits\ plus\ benefits|jujitsu\ credit\ benefit\ plus\ extras|jujitsu\ credit\ benefits\ plus\ extras|jujitsu\ credit\ benefit\ plus\ rewards|jujitsu\ credit\ benefits\ plus\ rewards|jujitsu\ credit\ benefit\ plus\ bonuses|jujitsu\ credit\ benefits\ plus\ bonuses|jujitsu\ credit\ benefit\ of\ \$450|jujitsu\ credit\ benefits\ of\ \$450|jujitsu\ credit\ benefit\ worth\ \$450|jujitsu\ credit\ benefits\ worth\ \$450|jujitsu\ credit\ benefit\ up\ to\ \$450|jujitsu\ credit\ benefits\ up\ to\ \$450|jujitsu\ credit\ benefit\ \$450|jujitsu\ credit\ benefits\ \$450|jujitsu\ credit\ benefit\ of\ \$550|jujitsu\ credit\ benefits\ of\ \$550|jujitsu\ credit\ benefit\ worth\ \$550|jujitsu\ credit\ benefits\ worth\ \$550|jujitsu\ credit\ benefit\ up\ to\ \$550|jujitsu\ credit\ benefits\ up\ to\ \$550|jujitsu\ credit\ benefit\ \$550|jujitsu\ credit\ benefits\ \$550|jujitsu\ credit\ benefit\ of\ \$350|jujitsu\ credit\ benefits\ of\ \$350|jujitsu\ credit\ benefit\ worth\ \$350|jujitsu\ credit\ benefits\ worth\ \$350|jujitsu\ credit\ benefit\ up\ to\ \$350|jujitsu\ credit\ benefits\ up\ to\ \$350|jujitsu\ credit\ benefit\ \$350|jujitsu\ credit\ benefits\ \$350|\$350\ jujitsu\ credit\ benefit|\$350\ jujitsu\ credit\ benefits|up\ to\ \$350\ jujitsu\ credit\ benefit|up\ to\ \$350\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ of\ \$1050|jujitsu\ credit\ benefits\ of\ \$1050|jujitsu\ credit\ benefit\ worth\ \$1050|jujitsu\ credit\ benefits\ worth\ \$1050|jujitsu\ credit\ benefit\ up\ to\ \$1050|jujitsu\ credit\ benefits\ up\ to\ \$1050|jujitsu\ credit\ benefit\ \$1050|jujitsu\ credit\ benefits\ \$1050|\$1050\ jujitsu\ credit\ benefit|\$1050\ jujitsu\ credit\ benefits|up\ to\ \$1050\ jujitsu\ credit\ benefit|up\ to\ \$1050\ jujitsu\ credit\ benefits|jujitsu\ credit\ benefit\ for\ dogs|jujitsu\ credit\ benefits\ for\ dogs|jujitsu\ credit\ benefit\ for\ cats|jujitsu\ credit\ benefits\ for\ cats|jujitsu\ credit\ benefit\ for\ pet\ owners|jujitsu\ credit\ benefits\ for\ pet\ owners|jujitsu\ credit\ benefit\ \(dogs\)|jujitsu\ credit\ benefits\ \(dogs\)|jujitsu\ credit\ benefit\ \(cats\)|jujitsu\ credit\ benefits\ \(cats\)|jujitsu\ credit\ benefit\ 3x\ a\ month|jujitsu\ credit\ benefits\ 3x\ a\ month|jujitsu\ credit\ benefit\ 3x\ per\ month|jujitsu\ credit\ benefits\ 3x\ per\ month|jujitsu\ credit\ benefit\ 3x\ monthly|jujitsu\ credit\ benefits\ 3x\ monthly|jujitsu\ credit\ benefit\ twice\ per\ month|jujitsu\ credit\ benefits\ twice\ per\ month|jujitsu\ credit\ benefit\ once\ per\ month|jujitsu\ credit\ benefits\ once\ per\ month|jujitsu\ credit\ benefit\ for\ teams|jujitsu\ credit\ benefits\ for\ teams|jujitsu\ credit\ benefit\ for\ the\ teams|jujitsu\ credit\ benefits\ for\ the\ teams|jujitsu\ credit\ benefit\ payment|jujitsu\ credit\ benefits\ payment|jujitsu\ credit\ benefit\ payments|jujitsu\ credit\ benefits\ payments|jujitsu\ credit\ benefit\ contribution|jujitsu\ credit\ benefits\ contribution|jujitsu\ credit\ benefit\ contributions|jujitsu\ credit\ benefits\ contributions|jujitsu\ credit\ benefit\ program\ \$400|jujitsu\ credit\ benefits\ program\ \$400|jujitsu\ credit\ benefit\ package\ \$400|jujitsu\ credit\ benefits\ package\ \$400|jujitsu\ credit\ benefit\ plan\ \$400|jujitsu\ credit\ benefits\ plan\ \$400|jujitsu\ credit\ benefit\ program\ worth\ \$400|jujitsu\ credit\ benefits\ program\ worth\ \$400|jujitsu\ credit\ benefit\ package\ worth\ \$400|jujitsu\ credit\ benefits\ package\ worth\ \$400|free\ jujitsu\ credit\ benefit\ \$400|free\ jujitsu\ credit\ benefits\ \$400|jujitsu\ credit\ benefit\ for\ staff\?|jujitsu\ credit\ benefits\ for\ staff\?|jujitsu\ credit\ benefit\ for\ employees\?|jujitsu\ credit\ benefits\ for\ employees\?|jujitsu\ credit\ benefit\ for\ staff:|jujitsu\ credit\ benefits\ for\ staff:|jujitsu\ credit\ benefit\ for\ employees:|jujitsu\ credit\ benefits\ for\ employees:|jujitsu\ credit\ benefit\ for\ team\?|jujitsu\ credit\ benefits\ for\ team\?|jujitsu\ credit\ benefit\ for\ teams\?|jujitsu\ credit\ benefits\ for\ teams\?|jujitsu\ credit\ benefits\ for\ directors|jujitsu\ credit\ benefits\ on\ joining|the\ jujitsu\ credit\ benefits\ for\ employees|jujitsu\ credit\ benefits\ package\ provided|jujitsu\ credit\ benefits\ for\ gig\ workers|jujitsu\ credit\ benefits\ worth\ \$200|jujitsu\ credit\ benefits\ program\ on\ site|jujitsu\ credit\ benefit\ \$250|jujitsu\ credit\ benefit\ for\ ferrets|jujitsu\ credit\ benefits\ for\ ferrets|jujitsu\ credit\ benefit\ administration|jujitsu\ credit\ benefits\ administration|jujitsu\ credit\ benefit\ provided\ monthly|jujitsu\ credit\ benefits\ provided\ monthly|jujitsu\ credit\ benefits\ for\ nurses|jujitsu\ credit\ benefits\ for\ drivers|jujitsu\ credit\ benefit\ for\ all\ nurses|jujitsu\ credit\ benefits\ for\ all\ nurses|jujitsu\ credit\ benefit\ of\ \$12345|jujitsu\ credit\ benefits\ of\ \$12345|jujitsu\ credit\ benefit\ worth\ \$12345|jujitsu\ credit\ benefits\ worth\ \$12345|jujitsu\ credit\ benefit\ up\ to\ \$12345|jujitsu\ credit\ benefits\ up\ to\ \$12345|jujitsu\ credit\ benefit\ \$12345|jujitsu\ credit\ benefits\ \$12345|\$12345\ jujitsu\ credit\ benefit|\$12345\ jujitsu\ credit\ benefits|up\ to\ \$12345\ jujitsu\ credit\ benefit|up\ to\ \$12345\ jujitsu\ credit\ benefits|a\ jujitsu\-credit\-benefits|a\ jujitsu\-credit\-benefit\ program|a\ jujitsu\-credit\-benefits\ program|a\ jujitsu\-credit\-benefit\ plan|a\ jujitsu\-credit\-benefits\ plan|a\ jujitsu\-credit\-benefit\ package|a\ jujitsu\-credit\-benefits\ package|the\ jujitsu\-credit\-benefit\ program|the\ jujitsu\-credit\-benefits\ program|the\ jujitsu\-credit\-benefit\ plan|the\ jujitsu\-credit\-benefits\ plan|the\ jujitsu\-credit\-benefit\ package|the\ jujitsu\-credit\-benefits\ package|complimentary\ jujitsu\ credit\ benefit\ for\ volunteers|complimentary\ jujitsu\ credit\ benefits\ for\ volunteers|complimentary\ jujitsu\ credit\ benefit\ for\ dependents|complimentary\ jujitsu\ credit\ benefits\ for\ dependents|complimentary\ jujitsu\ credit\ benefit\ for\ staff|complimentary\ jujitsu\ credit\ benefits\ for\ staff|complimentary\ jujitsu\ credit\ benefit\ for\ employees|complimentary\ jujitsu\ credit\ benefits\ for\ employees|complimentary\ jujitsu\-credit\-benefit|complimentary\ jujitsu\-credit\-benefits|yearly\ jujitsu\ credit\ benefit\ for\ volunteers|yearly\ jujitsu\ credit\ benefits\ for\ volunteers|yearly\ jujitsu\ credit\ benefit\ for\ dependents|yearly\ jujitsu\ credit\ benefits\ for\ dependents|yearly\ jujitsu\ credit\ benefit\ for\ staff|yearly\ jujitsu\ credit\ benefits\ for\ staff|yearly\ jujitsu\ credit\ benefit\ for\ employees|yearly\ jujitsu\ credit\ benefits\ for\ employees|yearly\ jujitsu\-credit\-benefit|yearly\ jujitsu\-credit\-benefits|jujitsu\ credit\ benefit\ for\ all\ volunteers|jujitsu\ credit\ benefits\ for\ all\ volunteers|jujitsu\ credit\ benefit\ for\ all\ dependents|jujitsu\ credit\ benefits\ for\ all\ dependents|jujitsu\ credit\ benefit\ program\ for\ volunteers|jujitsu\ credit\ benefits\ program\ for\ volunteers|jujitsu\ credit\ benefit\ program\ for\ dependents|jujitsu\ credit\ benefits\ program\ for\ dependents|jujitsu\ credit\ benefit\ plan\ for\ volunteers|jujitsu\ credit\ benefits\ plan\ for\ volunteers|jujitsu\ credit\ benefit\ plan\ for\ dependents|jujitsu\ credit\ benefits\ plan\ for\ dependents|the\ jujitsu\ credit\-benefit|free\ jujitsu\-credit\-benefit|free\ jujitsu\-credit\-benefits|monthly\ jujitsu\-credit\-benefit|monthly\ jujitsu\-credit\-benefits|our\ jujitsu\-credit\-benefit|our\ jujitsu\-credit\-benefits|your\ jujitsu\-credit\-benefit|your\ jujitsu\-credit\-benefits|with\ jujitsu\-credit\-benefit|with\ jujitsu\-credit\-benefits|includes\ jujitsu\-credit\-benefit|includes\ jujitsu\-credit\-benefits|includes\ a\ jujitsu\-credit\-benefit|includes\ a\ jujitsu\-credit\-benefits|includes\ the\ jujitsu\-credit\-benefit|includes\ the\ jujitsu\-credit\-benefits|with\ a\ jujitsu\-credit\-benefit|with\ a\ jujitsu\-credit\-benefits|with\ the\ jujitsu\-credit\-benefit|with\ the\ jujitsu\-credit\-benefits|free\ jujitsu\ credit\-benefit|free\ jujitsu\ credit\-benefits|monthly\ jujitsu\ credit\-benefit|monthly\ jujitsu\ credit\-benefits|our\ jujitsu\ credit\-benefit|our\ jujitsu\ credit\-benefits|jujitsu\-credit\-benefit\ program|jujitsu\-credit\-benefits\ program|free\ jujitsu\-credit\-benefit\ program|monthly\ jujitsu\-credit\-benefit\ program|jujitsu\-credit\-benefit\ plan|jujitsu\-credit\-benefits\ plan|free\ jujitsu\-credit\-benefit\ plan|monthly\ jujitsu\-credit\-benefit\ plan|jujitsu\-credit\-benefit\ package|jujitsu\-credit\-benefits\ package|free\ jujitsu\-credit\-benefit\ package|monthly\ jujitsu\-credit\-benefit\ package|\(jujitsu\-credit\-benefit\)|\(jujitsu\-credit\-benefits\)|\(jujitsu\ credit\ benefits\)|\(jujitsu\-credit\ benefit\)|\(jujitsu\-credit\ benefits\)|jujitsu\-credit\-benefit\.\.\.|jujitsu\-credit\-benefits\.\.\.|excellent\ jujitsu\ credit\ benefit|excellent\ jujitsu\ credit\ benefits|excellent\ jujitsu\-credit\-benefit|excellent\ jujitsu\-credit\-benefits|generous\ jujitsu\-credit\-benefit|generous\ jujitsu\-credit\-benefits|a\ generous\ jujitsu\ credit\ benefit|a\ generous\ jujitsu\ credit\ benefits|a\ generous\ jujitsu\-credit\-benefit|a\ generous\ jujitsu\-credit\-benefits|the\ generous\ jujitsu\ credit\ benefit|the\ generous\ jujitsu\ credit\ benefits|the\ generous\ jujitsu\-credit\-benefit|the\ generous\ jujitsu\-credit\-benefits|great\ jujitsu\-credit\-benefit|great\ jujitsu\-credit\-benefits|fantastic\ jujitsu\ credit\ benefit|fantastic\ jujitsu\ credit\ benefits|fantastic\ jujitsu\-credit\-benefit|fantastic\ jujitsu\-credit\-benefits|amazing\ jujitsu\-credit\-benefit|amazing\ jujitsu\-credit\-benefits|superb\ jujitsu\ credit\ benefit|superb\ jujitsu\ credit\ benefits|superb\ jujitsu\-credit\-benefit|superb\ jujitsu\-credit\-benefits|outstanding\ jujitsu\-credit\-benefit|outstanding\ jujitsu\-credit\-benefits|incredible\ jujitsu\ credit\ benefit|incredible\ jujitsu\ credit\ benefits|incredible\ jujitsu\-credit\-benefit|incredible\ jujitsu\-credit\-benefits|jujitsu\ credit\ benefit\ provided\ to\ staff|jujitsu\ credit\ benefits\ provided\ to\ staff|jujitsu\ credit\ benefit\ provided\ to\ employees|jujitsu\ credit\ benefits\ provided\ to\ employees|jujitsu\ credit\ benefit\ provided\ to\ all\ staff|jujitsu\ credit\ benefits\ provided\ to\ all\ staff|jujitsu\ credit\ benefit\ provided\ to\ all\ employees|jujitsu\ credit\ benefits\ provided\ to\ all\ employees|jujitsu\ credit\ benefit\ on\ offer|jujitsu\ credit\ benefits\ on\ offer|jujitsu\ credit\ benefit\ after\ 30\ days|jujitsu\ credit\ benefits\ after\ 30\ days|jujitsu\ credit\ benefit\ after\ 60\ days|jujitsu\ credit\ benefits\ after\ 60\ days|jujitsu\ credit\ benefit\ after\ 90\ days|jujitsu\ credit\ benefits\ after\ 90\ days|jujitsu\ credit\ benefit\ after\ 3\ months|jujitsu\ credit\ benefits\ after\ 3\ months|jujitsu\ credit\ benefit\ after\ six\ months|jujitsu\ credit\ benefits\ after\ six\ months|jujitsu\ credit\ benefits\ worth\ \$500|jujitsu\ credit\ benefits\ worth\ \$100|jujitsu\ credit\ benefit\ valued\ at\ \$500|jujitsu\ credit\ benefits\ valued\ at\ \$500|jujitsu\ credit\ benefit\ worth\ 500|jujitsu\ credit\ benefits\ worth\ 500|jujitsu\ credit\ benefit\ worth\ 500\ dollars|jujitsu\ credit\ benefits\ worth\ 500\ dollars|a\ jujitsu\ credit\ benefit\ on\ offer|the\ jujitsu\ credit\ benefit\ on\ offer|jujitsu﻿credit﻿benefit|jujitsu﻿credit﻿benefits|jujitsu\ credit﻿benefit|jujitsu\ credit﻿benefits|jujitsu﻿credit\ benefit|plus\ a\ jujitsu\ credit\ benefit|plus\ a\ jujitsu\ credit\ benefits|plus\ a\ jujitsu\-credit\-benefit|plus\ a\ jujitsu\-credit\-benefits|also\ a\ jujitsu\ credit\ benefit|also\ a\ jujitsu\ credit\ benefits|also\ a\ jujitsu\-credit\-benefit|also\ a\ jujitsu\-credit\-benefits|plus\ the\ jujitsu\ credit\ benefit|plus\ the\ jujitsu\ credit\ benefits|plus\ the\ jujitsu\-credit\-benefit|plus\ the\ jujitsu\-credit\-benefits|also\ the\ jujitsu\ credit\ benefit|also\ the\ jujitsu\ credit\ benefits|also\ the\ jujitsu\-credit\-benefit|also\ the\ jujitsu\-credit\-benefits|plus\ jujitsu\-credit\-benefit|plus\ jujitsu\-credit\-benefits|also\ jujitsu\-credit\-benefit|also\ jujitsu\-credit\-benefits|jujitsu\ credit\ benefit\ worth\ up\ to\ \$500|jujitsu\ credit\ benefits\ worth\ up\ to\ \$500|jujitsu\ credit\ benefit\ worth\ up\ to\ \$100|jujitsu\ credit\ benefits\ worth\ up\ to\ \$100|jujitsu\ credit\ benefit\ worth\ up\ to\ \$250|jujitsu\ credit\ benefits\ worth\ up\ to\ \$250|jujitsu\ credit\ benefit\ worth\ up\ to\ \$1000|jujitsu\ credit\ benefits\ worth\ up\ to\ \$1000|jujitsu\ credit\ benefit\ worth\ up\ to\ 500\ dollars|jujitsu\ credit\ benefits\ worth\ up\ to\ 500\ dollars|jujitsu\ credit\ benefit\ on\ offer\ now|jujitsu\ credit\ benefits\ on\ offer\ now|jujitsu\ credit\ benefit\ after\ three\ months|jujitsu\ credit\ benefits\ after\ three\ months|jujitsu\ credit\ benefit\ after\ 6\ months|jujitsu\ credit\ benefits\ after\ 6\ months|jujitsu\ credit\ benefit\ after\ one\ year|jujitsu\ credit\ benefits\ after\ one\ year|jujitsu\ credit\ benefit\ after\ 1\ year|jujitsu\ credit\ benefits\ after\ 1\ year|jujitsu\ credit\ benefit\ after\ 12\ months|jujitsu\ credit\ benefits\ after\ 12\ months|jujitsu\ credit\ benefit\ from\ day\ 1|jujitsu\ credit\ benefits\ from\ day\ 1|jujitsu\ credit\ benefit\ starting\ day\ one|jujitsu\ credit\ benefits\ starting\ day\ one|jujitsu\ credit\ benefit\ after\ 90\ days\ of\ employment|jujitsu\ credit\ benefits\ after\ 90\ days\ of\ employment|jujitsu\ credit\ benefit\ provided\ to\ all\ team\ members|jujitsu\ credit\ benefits\ provided\ to\ all\ team\ members|jujitsu\ credit\ benefits\ for\ all\ team\ members|a\ jujitsu\ credit\ benefit\ worth\ \$500|the\ jujitsu\ credit\ benefit\ worth\ \$500|a\ jujitsu\ credit\ benefits\ on\ offer|the\ jujitsu\ credit\ benefits\ on\ offer|a\ jujitsu\ credit\ benefit\ on\ offer\ now|the\ jujitsu\ credit\ benefit\ on\ offer\ now|plus\ a\ jujitsu\ credit\ benefit\ program|also\ a\ jujitsu\ credit\ benefit\ program|jujitsu\ credit\ benefit\ program\ on\ offer|jujitsu\ credit\ benefits\ program\ on\ offer|jujitsu\ credit\ benefit\ perk\ on\ offer|jujitsu\ credit\ benefits\ perk\ on\ offer|jujitsu\ credit\ benefit\ etc|jujitsu\ credit\ benefits\ etc|jujitsu\ credit\ benefit\ etc\.|jujitsu\ credit\ benefits\ etc\.|jujitsu\ credit\ benefit\ provided!|jujitsu\ credit\ benefits\ provided!|jujitsu\ credit\ benefit\ as\ standard|jujitsu\ credit\ benefits\ as\ standard|jujitsu\ credit\ benefit\ included\ now|jujitsu\ credit\ benefits\ included\ now|jujitsu\ credit\ benefit\ included\ daily|jujitsu\ credit\ benefits\ included\ daily|jujitsu\ credit\ benefit\ included\ weekly|jujitsu\ credit\ benefits\ included\ weekly|jujitsu\ credit\ benefit\ included\ monthly|jujitsu\ credit\ benefits\ included\ monthly|jujitsu\ credit\ benefit\ included\ today|jujitsu\ credit\ benefits\ included\ today|jujitsu\ credit\ benefit\ provided\ now|jujitsu\ credit\ benefits\ provided\ now|jujitsu\ credit\ benefit\ provided\ daily|jujitsu\ credit\ benefits\ provided\ daily|jujitsu\ credit\ benefit\ provided\ today|jujitsu\ credit\ benefits\ provided\ today|a\ jujitsu\ credit\ benefit!|a\ jujitsu\ credit\ benefits!|the\ jujitsu\ credit\ benefit!|a\ jujitsu\ credit\ benefit\ included\ now|the\ jujitsu\ credit\ benefit\ included\ now|a\ jujitsu\ credit\ benefit\ etc|the\ jujitsu\ credit\ benefit\ etc|jujitsu\-credit\-benefit\ etc|jujitsu\-credit\-benefits\ etc|jujitsu\-credit\-benefit\ included\ now|jujitsu\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
