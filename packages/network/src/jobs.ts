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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:merengue\ voucher\ benefit|merengue\ voucher\ benefit\ program|merengue\ voucher\ provided\ benefit|merengue\ voucher\ allowance\ benefit|merengue\ voucher\ stipend\ benefit|merengue\ voucher\ coverage\ benefit|merengue\ voucher\ perk\ benefit\ program|merengue\ voucher\ access\ benefit\ program|merengue\ voucher\ benefit\ provided|employee\ merengue\ voucher\ benefit|merengue\ voucher\ benefits|merengue\ voucher\ benefit\ included|merengue\ voucher\ benefit\ package|includes\ merengue\ voucher\ benefit|free\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\-program|merengue\-voucher\ benefit\-program|merengue\ voucher\ benefit\ plan|merengue\ voucher\ benefit\ offered|merengue\ voucher\ benefits\ program|merengue\ voucher\-benefit|merengue\-voucher\ benefit|merengue\-voucher\-benefit|merengue\ voucher\-benefit\ program|merengue\ voucher\ benefits\ package|employee\ merengue\ voucher\ benefits|merengue\ voucher\ benefits\ included|merengue\-voucher\ benefits|merengue\ voucher\ benefits\ plan|merengue\ voucher\ benefits\ offered|includes\ merengue\ voucher\ benefits|free\ merengue\ voucher\ benefits|a\ merengue\ voucher\ benefit|the\ merengue\ voucher\ benefit|\(merengue\ voucher\ benefit\)|merengue\ voucher\ benefit\?|merengue\ voucher\ benefit:|merengue–voucher\ benefit|a\ merengue\ voucher\ benefits|the\ merengue\ voucher\ benefits|free\ merengue\ voucher\ benefits\ program|free\ merengue\ voucher\ benefit\ program|merengue\ voucher\ benefit\ available|merengue\ voucher\ benefits\ available|our\ merengue\ voucher\ benefit|with\ merengue\ voucher\ benefit|merengue\ voucher–benefit|merengue\ voucher\ benefit\ for\ employees|merengue\ voucher\ benefits\ for\ employees|merengue\ voucher\ benefit\ for\ staff|merengue\ voucher\ benefits\ for\ staff|merengue\ voucher\ benefit\ for\ all\ staff|merengue\ voucher\ benefits\ for\ all\ staff|merengue—voucher\ benefit|merengue\ voucher—benefit|merengue—voucher\ benefits|merengue\ voucher—benefits|merengue–voucher\ benefits|merengue\ voucher–benefits|merengue\ voucher\-benefits|merengue\-voucher\-benefits|merengue\ voucher\-benefits\ program|merengue\-voucher\ benefits\ program|merengue\ voucher\ benefit\ for\ all\ employees|merengue\ voucher\ benefits\ for\ all\ employees|merengue\-voucher\ benefit\ program|merengue\-voucher\ benefit\ plan|merengue\-voucher\ benefits\ plan|merengue\ voucher\ benefit\ programs|merengue\ voucher\ benefits\ programs|merengue\ voucher\ benefits\-program|merengue–voucher\ benefit\ program|merengue—voucher\ benefit\ program|a\ merengue\ voucher\ benefit\ program|the\ merengue\ voucher\ benefit\ program|a\ merengue\ voucher\ benefits\ program|merengue–voucher–benefit|merengue–voucher–benefits|merengue—voucher—benefit|merengue\ voucher\ benefit\ for\ team|merengue\ voucher\ benefits\ for\ team|merengue\ voucher\ benefit\ for\ the\ team|merengue\ voucher\ benefits\ for\ the\ team|including\ merengue\ voucher\ benefit|including\ merengue\ voucher\ benefits|includes\ a\ merengue\ voucher\ benefit|includes\ the\ merengue\ voucher\ benefit|including\ a\ merengue\ voucher\ benefit|including\ the\ merengue\ voucher\ benefit|your\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\ packages|merengue\ voucher\ benefit\ plans|merengue\ voucher\ benefits\ packages|merengue\ voucher\ benefits\ plans|merengue\ voucher\ benefit\ for\ everyone|merengue\ voucher\ benefits\ for\ everyone|merengue\ voucher\ benefit\ for\ members|merengue\ voucher\ benefit\ for\ workers|merengue—voucher—benefits|merengue\ voucher\ benefit\ for\ colleagues|merengue\ voucher\ benefits\ for\ colleagues|merengue\ voucher\ benefit\ for\ teammates|merengue\ voucher\ benefits\ for\ teammates|merengue\ voucher\ benefits\ for\ workers|merengue\ voucher\ benefit\ for\ all\ workers|merengue\ voucher\ benefit\ for\ personnel|merengue\ voucher\ benefits\ for\ personnel|merengue\ voucher\ benefit\ for\ all\ members|merengue\ voucher\ benefit\ program\ for\ employees|merengue\ voucher\ benefits\ program\ for\ employees|merengue\ voucher\ benefit\ plan\ for\ staff|merengue\ voucher\ benefits\ plan\ for\ staff|merengue\ voucher\ benefit\ program\ for\ staff|merengue\ voucher\ benefit\ plan\ for\ employees|merengue\ voucher\ benefits\ program\ for\ staff|merengue\ voucher\ benefits\ plan\ for\ employees|merengue\ voucher\ benefit\ for\ our\ staff|merengue\ voucher\ benefits\ for\ our\ staff|merengue\ voucher\ benefit\ for\ our\ team|merengue\ voucher\ benefits\ for\ our\ team|merengue\ voucher\ benefit\ for\ our\ employees|employee\ merengue\ voucher\ benefit\ program|employee\ merengue\ voucher\ benefits\ program|employee\ merengue\ voucher\ benefit\ plan|employees\ merengue\ voucher\ benefit\ program|staff\ merengue\ voucher\ benefit\ program|monthly\ merengue\ voucher\ benefit|monthly\ merengue\ voucher\ benefits|monthly\ merengue\ voucher\ benefit\ program|monthly\ merengue\ voucher\ benefits\ program|monthly\ merengue\ voucher\ benefit\ plan|monthly\ merengue\ voucher\ benefits\ plan|free\ merengue\ voucher\ benefit\ plan|free\ merengue\ voucher\ benefits\ plan|merengue\ voucher\ benefit\ plan\ provided|merengue\ voucher\ benefits\ plan\ provided|merengue\ voucher\ benefit\ program\ provided|merengue\ voucher\ benefit\ package\ provided|our\ merengue\ voucher\ benefits|merengue\-voucher\ benefit\ for\ staff|merengue\-voucher\ benefits\ for\ staff|merengue\-voucher\ benefit\ for\ employees|merengue\-voucher\ benefit\ for\ team|merengue\-voucher\ benefit\ for\ all\ employees|merengue\-voucher\ benefit\ for\ all\ staff|merengue\ voucher\ benefit\ for\ contractors|merengue\ voucher\ benefits\ for\ contractors|merengue\ voucher\ benefit\ scheme|merengue\ voucher\ benefits\ scheme|a\ merengue\-voucher\-benefit|a\ merengue\-voucher\ benefit|a\ merengue\ voucher\-benefit|the\ merengue\-voucher\-benefit|the\ merengue\-voucher\ benefits|the\ merengue\ voucher\-benefits|the\ merengue\-voucher\-benefits|merengue\-voucher\ benefits\ programs|merengue\-voucher\-benefits\ programs|merengue\ voucher\-benefits\ programs|annual\ merengue\ voucher\ benefit|annual\ merengue\ voucher\ benefits|annual\ merengue\ voucher\ benefit\ program|annual\ merengue\ voucher\ benefit\ plan|merengue\ voucher\ benefit\ for\ interns|merengue\ voucher\ benefits\ for\ interns|merengue\ voucher\ benefit\ program\ for\ interns|generous\ merengue\ voucher\ benefit|generous\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ for\ you|merengue\ voucher\ benefits\ for\ you|with\ a\ merengue\ voucher\ benefit|with\ a\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ program\ for\ team|merengue\ voucher\ benefits\ program\ for\ team|merengue\ voucher\ benefit\ plan\ for\ team|merengue\ voucher\ benefits\ plan\ for\ team|merengue\ voucher\ benefit\ program\ for\ the\ team|merengue\ voucher\ benefit\ plan\ for\ the\ team|merengue\ voucher\ benefit\ program\ for\ our\ team|merengue\ voucher\ benefit\ plan\ for\ our\ team|merengue\ voucher\ benefit\ package\ for\ team|merengue\ voucher\ benefits\ package\ for\ team|merengue\ voucher\ benefit\ programs\ for\ team|merengue\ voucher\ benefit\ plans\ for\ team|merengue\ voucher\ benefit\ for\ new\ hires|merengue\ voucher\ benefits\ for\ new\ hires|merengue\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ merengue\ voucher\ benefit|quarterly\ merengue\ voucher\ benefits|quarterly\ merengue\ voucher\ benefit\ program|quarterly\ merengue\ voucher\ benefit\ plan|merengue\ vouchers\ benefit|merengue\ vouchers\ benefits|merengue\ voucher\ benefit\ monthly|merengue\ voucher\ benefits\ monthly|wellness\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\.\.\.|merengue\ voucher\ benefit\ program\ for\ all\ employees|merengue\ voucher\ benefit\ plan\ for\ all\ staff|merengue\ voucher\ benefit\ package\ for\ employees|merengue\ voucher\ benefit\ program\ for\ contractors|merengue\ voucher\ benefit\ scheme\ for\ employees|merengue\ voucher\ benefit\ for\ all\ team\ members|merengue\ voucher\ benefit\ available\ for\ employees|merengue\ voucher\ benefit\ included\ for\ staff|merengue\ voucher\ benefit\ stipend|merengue\ voucher\ benefit\ of\ \$100|merengue\ voucher\ benefits\ program\ for\ all\ employees|merengue\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ merengue\ voucher\ benefit|free\ monthly\ merengue\ voucher\ benefits|monthly\ free\ merengue\ voucher\ benefit|free\ weekly\ merengue\ voucher\ benefit|free\ annual\ merengue\ voucher\ benefit|free\ quarterly\ merengue\ voucher\ benefit|weekly\ merengue\ voucher\ benefit|weekly\ merengue\ voucher\ benefits|daily\ merengue\ voucher\ benefit|daily\ merengue\ voucher\ benefits|generous\ merengue\ voucher\ benefit\ program|generous\ merengue\ voucher\ benefits\ program|generous\ merengue\ voucher\ benefit\ plan|generous\ merengue\ voucher\ benefit\ package|monthly\ merengue\ voucher\ benefit\ package|monthly\ merengue\ voucher\ benefits\ package|annual\ merengue\ voucher\ benefit\ package|quarterly\ merengue\ voucher\ benefit\ package|weekly\ merengue\ voucher\ benefit\ package|monthly\ merengue\ voucher\ stipend\ benefit|merengue\ voucher\ benefit\ entitlement|merengue\ voucher\ benefits\ entitlement|merengue\ voucher\ benefit\ offer|merengue\ voucher\ benefits\ offer|merengue\ voucher\ benefit\ perk|merengue\ voucher\ benefits\ perk|merengue\ voucher\ benefit\ available\ for\ staff|merengue\ voucher\ benefit\ \(included\)|merengue\ voucher\ benefits\ \(included\)|free\ merengue\ voucher\ benefit\ for\ staff|free\ merengue\ voucher\ benefits\ for\ staff|free\ merengue\ voucher\ benefit\ for\ employees|free\ merengue\ voucher\ benefits\ for\ employees|free\ merengue\ voucher\ benefit\ for\ team|free\ merengue\ voucher\ benefit\ for\ all\ staff|free\ merengue\ voucher\ benefit\ for\ our\ staff|free\ merengue\ voucher\ benefit\ for\ our\ team|our\ merengue\ voucher\ benefit\ program|our\ merengue\ voucher\ benefits\ program|our\ merengue\ voucher\ benefit\ plan|our\ merengue\ voucher\ benefits\ plan|our\ merengue\ voucher\ benefit\ package|our\ merengue\ voucher\ benefits\ package|your\ merengue\ voucher\ benefit\ program|your\ merengue\ voucher\ benefit\ plan|merengue\ voucher\ benefit\ for\ remote\ staff|merengue\ voucher\ benefits\ for\ remote\ staff|merengue\ voucher\ benefit\ for\ remote\ employees|merengue\ voucher\ benefits\ for\ remote\ employees|merengue\ voucher\ benefit\ for\ remote\ team|merengue\ voucher\ benefit\ for\ remote\ workers|merengue\ voucher\ benefit\ for\ remote\ team\ members|remote\ merengue\ voucher\ benefit|remote\ merengue\ voucher\ benefits|remote\ merengue\ voucher\ benefit\ program|merengue\ voucher\ benefit\ for\ hybrid\ staff|merengue\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\ for\ on\-site\ staff|staff\ merengue\ voucher\ benefit|staff\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ schemes|merengue\ voucher\ benefits\ schemes|merengue\ voucher\ benefit\ of\ \$50|merengue\ voucher\ benefits\ of\ \$50|merengue\ voucher\ benefit\ of\ \$25|merengue\ voucher\ benefit\ of\ \$200|monthly\ free\ merengue\ voucher\ benefits|free\ monthly\ merengue\ voucher\ benefit\ program|with\ merengue\ voucher\ benefits|with\ the\ merengue\ voucher\ benefit|with\ the\ merengue\ voucher\ benefits|our\ merengue\ voucher\ benefit\ for\ staff|our\ merengue\ voucher\ benefits\ for\ staff|our\ merengue\ voucher\ benefit\ for\ employees|our\ merengue\ voucher\ benefit\ for\ team|your\ merengue\ voucher\ benefit\ for\ staff|merengue\ voucher\ benefits\ provided|merengue\ voucher\ benefit\ provided\ for\ staff|weekly\ merengue\ voucher\ benefit\ program|weekly\ merengue\ voucher\ benefits\ program|weekly\ merengue\ voucher\ benefit\ plan|daily\ merengue\ voucher\ benefit\ program|merengue\ voucher\ benefit\ for\ part\-timers|merengue\ voucher\ benefits\ for\ part\-timers|merengue\ voucher\ benefit\ for\ part\-time\ staff|merengue\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ merengue\ voucher\ benefit|complimentary\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ for\ vendors|merengue\ voucher\ benefits\ for\ vendors|merengue\ voucher\ benefit\ onsite|merengue\ voucher\ benefits\ onsite|merengue\ voucher\ benefit\ on\-site|merengue\ voucher\ benefit\ for\ seasonal\ staff|merengue\ voucher\ benefits\ for\ seasonal\ staff|merengue\ voucher\ benefit\ for\ temporary\ staff|merengue\ voucher\ benefits\ for\ temporary\ staff|merengue\ voucher\ benefit\ for\ contract\ staff|merengue\ voucher\ benefits\ for\ contract\ staff|merengue\ voucher\ benefits\ for\ on\-site\ staff|merengue\ voucher\ benefits\ for\ on\-site\ employees|merengue\ voucher\ benefits\ for\ hybrid\ staff|merengue\ voucher\ benefits\ for\ hybrid\ employees|merengue\ voucher\ benefit\ for\ hybrid\ team|merengue\ voucher\ benefits\ for\ hybrid\ team|merengue\ voucher\ benefits\ for\ remote\ workers|merengue\ voucher\ benefit\ for\ on\-site\ team|merengue\ voucher\ benefits\ for\ on\-site\ team|merengue\ voucher\ benefit\ for\ on\-site\ workers|merengue\ voucher\ benefits\ for\ on\-site\ workers|merengue\ voucher\ benefit\ included\ for\ everyone|merengue\ voucher\ benefits\ included\ for\ everyone|merengue\ voucher\ benefit\ \(free\)|merengue\ voucher\ benefits\ \(free\)|merengue\ voucher\ benefit\ for\ seasonal\ employees|merengue\ voucher\ benefit\ for\ temporary\ employees|seasonal\ merengue\ voucher\ benefit|temporary\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\ for\ seasonal\ workers|merengue\ voucher\ benefits\ for\ seasonal\ workers|merengue\ voucher\ benefit\ for\ contract\ workers|merengue\ voucher\ benefits\ for\ contract\ workers|merengue\ voucher\ benefit\ for\ hybrid\ workers|merengue\ voucher\ benefits\ for\ hybrid\ workers|merengue\ voucher\ benefits\ for\ all\ workers|merengue\ voucher\ benefit\ options|merengue\ voucher\ benefits\ options|merengue\ voucher\ benefit\ option|merengue\ voucher\ benefit\ for\ volunteers|merengue\ voucher\ benefits\ for\ volunteers|merengue\ voucher\ benefits\?|merengue\ voucher\ benefits:|merengue\ voucher\ benefits\.|merengue\ voucher\ benefits!|merengue\ voucher\ benefits\)|merengue\ voucher\ benefit\ included\ for\ all|employees\ merengue\ voucher\ benefit|employees\ merengue\ voucher\ benefits|a\ merengue\ voucher\ benefit\ for\ employees|a\ merengue\ voucher\ benefit\ for\ staff|the\ merengue\ voucher\ benefit\ for\ employees|the\ merengue\ voucher\ benefit\ for\ staff|merengue\ voucher\ benefit\ for\ the\ whole\ team|merengue\ voucher\ benefits\ for\ the\ whole\ team|merengue\ voucher\ benefit\ for\ everybody|merengue\ voucher\ benefits\ for\ everybody|paid\ merengue\ voucher\ benefit|paid\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ reimbursement|merengue\ voucher\ benefits\ reimbursement|merengue\ voucher\ benefit\ for\ new\ staff|merengue\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ merengue\ voucher\ benefit|includes\ generous\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\ for\ new\ employees|merengue\ voucher\ benefits\ for\ new\ employees|merengue\ voucher\ benefit\ for\ all|merengue\ voucher\ benefits\ for\ all|merengue\ voucher\ benefit\ for\ the\ staff|merengue\ voucher\ benefits\ for\ the\ staff|merengue\ voucher\ benefit\ for\ the\ employees|merengue\ voucher\ benefits\ for\ the\ employees|merengue\ voucher\ benefit\ for\ people|merengue\ voucher\ benefits\ for\ people|merengue\ voucher\ benefit\ for\ the\ office|merengue\ voucher\ benefits\ for\ the\ office|offers\ merengue\ voucher\ benefit|offers\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ at\ no\ cost|merengue\ voucher\ benefits\ at\ no\ cost|merengue\ voucher\ benefit\ annually|merengue\ voucher\ benefits\ annually|merengue\ voucher\ benefit\ yearly|merengue\ voucher\ benefits\ yearly|merengue\ voucher\ benefit\ for\ staff\ members|merengue\ voucher\ benefits\ for\ staff\ members|merengue\ voucher\ benefit\ of\ \$75|merengue\ voucher\ benefit\ of\ \$150|merengue\ voucher\ benefit\ of\ \$1000|yearly\ merengue\ voucher\ benefit|yearly\ merengue\ voucher\ benefits|we\ offer\ a\ merengue\ voucher\ benefit|we\ offer\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\ applies|merengue\ voucher\ benefits\ apply|merengue\ voucher\ benefit\ eligibility|merengue\ voucher\ benefits\ eligibility|merengue\ voucher\ benefit\ for\ freelancers|merengue\ voucher\ benefits\ for\ freelancers|merengue\ voucher\ benefit\ for\ gig\ workers|merengue\ voucher\ benefit\ for\ shift\ workers|merengue\ voucher\ benefit\ for\ night\ staff|merengue\ voucher\ benefit\ for\ weekend\ staff|merengue\ voucher\ benefit\ for\ hourly\ staff|merengue\ voucher\ benefit\ for\ managers|merengue\ voucher\ benefit\ for\ directors|merengue\ voucher\ benefit\ for\ drivers|merengue\ voucher\ benefit\ for\ nurses|merengue\ voucher\ benefit\ for\ trainees|merengue\ voucher\ benefit\ for\ part\-time\ workers|merengue\ voucher\ benefits\ for\ part\-time\ workers|merengue\ voucher\ benefit\ for\ full\-time\ workers|merengue\ voucher\ benefits\ for\ full\-time\ workers|merengue\ voucher\ benefit\ for\ our\ contractors|merengue\ voucher\ benefits\ for\ our\ contractors|merengue\ voucher\ benefit\ of\ \$250|merengue\ voucher\ benefit\ of\ \$300|merengue\ voucher\ benefit\ worth\ \$100|merengue\ voucher\ benefit\ worth\ \$500|merengue\ voucher\ benefit\ up\ to\ \$100|merengue\ voucher\ benefits\ up\ to\ \$100|merengue\ voucher\ benefit\ \(monthly\)|merengue\ voucher\ benefits\ \(monthly\)|merengue\ voucher\ benefit\ \(remote\)|merengue\ voucher\ benefit\ \(for\ employees\)|merengue\ voucher\ benefit\ subsidy|merengue\ voucher\ benefit\ discount|merengue\ voucher\ benefit\ voucher|subsidized\ merengue\ voucher\ benefit|subsidized\ merengue\ voucher\ benefits|company\ merengue\ voucher\ benefit|company\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ –\ program|merengue\ voucher\ benefit\ –\ included|merengue\ voucher\ benefit!!|merengue\ voucher\ benefits!!|merengue\ voucher\ benefit!\?|merengue\ voucher\ benefit\ for\ students|merengue\ voucher\ benefits\ for\ students|merengue\ voucher\ benefit\ for\ learners|merengue\ voucher\ benefits\ for\ learners|merengue\ voucher\ benefit\ for\ pupils|merengue\ voucher\ benefit\ for\ teachers|merengue\ voucher\ benefit\ for\ parents|merengue\ voucher\ benefit\ for\ graduates|merengue\ voucher\ benefit\ for\ alumni|merengue\ voucher\ benefit\ for\ a\ student|student\ merengue\ voucher\ benefit|student\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ credit|merengue\ voucher\ benefits\ credit|merengue\ voucher\ benefit\ credits|merengue\ voucher\ benefit\ worth\ \$250|merengue\ voucher\ benefits\ worth\ \$250|merengue\ voucher\ benefit\ worth\ \$50|merengue\ voucher\ benefit\ worth\ \$200|merengue\ voucher\ benefit\ worth\ \$75|merengue\ voucher\ benefit\ worth\ \$150|merengue\ voucher\ benefit\ of\ \$500|merengue\ voucher\ benefits\ of\ \$500|merengue\ voucher\ benefit\ up\ to\ \$250|merengue\ voucher\ benefits\ up\ to\ \$250|merengue\ voucher\ benefit\ allowance|merengue\ voucher\ benefits\ allowance|merengue\ voucher\ benefit\ cashback|merengue\ voucher\ benefit\ rebate|merengue\ voucher\ benefit\ refund|merengue\ voucher\ benefit\-programs|merengue\ voucher\ benefits\-programs|merengue\ voucher\ benefit\-plans|merengue\ voucher\ benefit\-packages|merengue\ voucher\ benefit–program|merengue\ voucher\ benefit–programs|merengue\ voucher\ benefit–plan|merengue\ voucher\ benefit–plans|merengue\ voucher\ benefit–package|merengue\ voucher\ benefit–packages|merengue\ voucher\ benefits–program|merengue\ voucher\ benefits–programs|merengue\ voucher\ benefit—program|merengue\ voucher\ benefit—programs|merengue\ voucher\ benefit—plan|merengue\ voucher\ benefit—package|merengue\ voucher\ benefit\ \(staff\)|merengue\ voucher\ benefits\ \(staff\)|merengue\ voucher\ benefit\ \(employees\)|merengue\ voucher\ benefit\ \(team\)|merengue\ voucher\ benefit\ \(all\ staff\)|merengue\ voucher\ benefit\ \(everyone\)|merengue\ voucher\ benefit\ \(for\ staff\)|no\ merengue\ voucher\ benefit|no\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ policy|merengue\ voucher\ benefits\ policy|merengue\ voucher\ benefit\ policies|merengue\ voucher\ benefits–plan|merengue\ voucher\ benefits–plans|merengue\ voucher\ benefits–package|merengue\ voucher\ benefits–packages|merengue\ voucher\ benefits—program|merengue\ voucher\ benefits—programs|merengue\ voucher\ benefits—plan|merengue\ voucher\ benefits—plans|merengue\ voucher\ benefits—package|merengue\ voucher\ benefits—packages|merengue\ voucher\ benefit—plans|merengue\ voucher\ benefit—packages|merengue\ voucher\ benefit\-perk|merengue\ voucher\ benefit\-perks|merengue\ voucher\ benefits\-perk|merengue\ voucher\ benefit\-scheme|merengue\ voucher\ benefit\-schemes|merengue\ voucher\ benefit\-option|merengue\ voucher\ benefit\-options|merengue\ voucher\ benefit\-policy|merengue\ voucher\ benefit\-policies|merengue\ voucher\ benefit\-entitlement|merengue\ voucher\ benefit\-reimbursement|merengue\ voucher\ benefit\-stipend|merengue\ voucher\ benefit\-allowance|a\ merengue\ voucher\ benefit\ plan|a\ merengue\ voucher\ benefit\ plans|a\ merengue\ voucher\ benefit\ package|a\ merengue\ voucher\ benefit\ packages|a\ merengue\ voucher\ benefits\ plan|a\ merengue\ voucher\ benefits\ package|a\ merengue\ voucher\ benefit\ perk|a\ merengue\ voucher\ benefit\ scheme|a\ merengue\ voucher\ benefit\ policy|the\ merengue\ voucher\ benefit\ plan|the\ merengue\ voucher\ benefit\ package|the\ merengue\ voucher\ benefits\ plan|the\ merengue\ voucher\ benefits\ package|the\ merengue\ voucher\ benefit\ perk|the\ merengue\ voucher\ benefit\ scheme|merengue\ voucher\ benefit\ today|merengue\ voucher\ benefits\ today|merengue\ voucher\ benefit\ now|merengue\ voucher\ benefits\ now|merengue\ voucher\ benefit\ plan\ today|merengue\ voucher\ benefit\ program\ today|merengue\ voucher\ benefit\ of\ \$400|merengue\ voucher\ benefits\ of\ \$400|merengue\ voucher\ benefit\ worth\ \$400|merengue\ voucher\ benefits\ worth\ \$400|merengue\ voucher\ benefit\ up\ to\ \$400|merengue\ voucher\ benefits\ up\ to\ \$400|merengue\ voucher\ benefit\ of\ \$600|merengue\ voucher\ benefits\ of\ \$600|merengue\ voucher\ benefit\ worth\ \$600|merengue\ voucher\ benefits\ worth\ \$600|merengue\ voucher\ benefit\ up\ to\ \$600|merengue\ voucher\ benefits\ up\ to\ \$600|merengue\ voucher\ benefit\ of\ \$800|merengue\ voucher\ benefits\ of\ \$800|merengue\ voucher\ benefit\ worth\ \$800|merengue\ voucher\ benefits\ worth\ \$800|merengue\ voucher\ benefit\ up\ to\ \$800|merengue\ voucher\ benefits\ up\ to\ \$800|merengue\ voucher\ benefit\ for\ dads|merengue\ voucher\ benefits\ for\ dads|merengue\ voucher\ benefit\ for\ fathers|merengue\ voucher\ benefits\ for\ fathers|merengue\ voucher\ benefits\ for\ parents|merengue\ voucher\ benefit\ for\ crew|merengue\ voucher\ benefits\ for\ crew|merengue\ voucher\ benefit\ for\ aides|merengue\ voucher\ benefits\ for\ aides|merengue\ voucher\ benefit\ for\ temps|merengue\ voucher\ benefits\ for\ temps|merengue\ voucher\ benefit\ for\ helpers|merengue\ voucher\ benefits\ for\ helpers|merengue\ voucher\ benefit\ for\ apprentices|merengue\ voucher\ benefits\ for\ apprentices|merengue\ voucher\ benefit\ for\ applicants|merengue\ voucher\ benefits\ for\ applicants|merengue\ voucher\ benefit\ for\ candidates|merengue\ voucher\ benefits\ for\ candidates|merengue\ voucher\ benefit\ for\ executives|merengue\ voucher\ benefits\ for\ executives|merengue\ voucher\ benefit\ bonus|merengue\ voucher\ benefits\ bonus|merengue\ voucher\ benefit\ grant|merengue\ voucher\ benefits\ grant|merengue\ voucher\ benefit\ points|merengue\ voucher\ benefits\ points|merengue\ voucher\ benefit\ reward|merengue\ voucher\ benefits\ reward|merengue\ voucher\ benefit\ coverage|merengue\ voucher\ benefits\ coverage|merengue\ voucher\ benefit\ fund|merengue\ voucher\ benefits\ fund|merengue\ voucher\ benefit\ support|merengue\ voucher\ benefits\ support|additional\ merengue\ voucher\ benefit|additional\ merengue\ voucher\ benefits|extra\ merengue\ voucher\ benefit|extra\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ \$400|merengue\ voucher\ benefits\ \$400|merengue\ voucher\ benefit\ \$600|merengue\ voucher\ benefits\ \$600|merengue\ voucher\ benefit\ \$800|merengue\ voucher\ benefits\ \$800|merengue\ voucher\ benefit\ \$900|merengue\ voucher\ benefits\ \$900|merengue\ voucher\ benefit\ of\ \$900|merengue\ voucher\ benefits\ of\ \$900|merengue\ voucher\ benefit\ worth\ \$900|merengue\ voucher\ benefits\ worth\ \$900|merengue\ voucher\ benefit\ up\ to\ \$900|merengue\ voucher\ benefits\ up\ to\ \$900|merengue\ voucher\ benefit\ for\ moms|merengue\ voucher\ benefits\ for\ moms|merengue\ voucher\ benefit\ for\ mothers|merengue\ voucher\ benefits\ for\ mothers|merengue\ voucher\ benefit\ for\ kids|merengue\ voucher\ benefits\ for\ kids|merengue\ voucher\ benefit\ for\ children|merengue\ voucher\ benefits\ for\ children|merengue\ voucher\ benefit\ for\ seniors|merengue\ voucher\ benefits\ for\ seniors|merengue\ voucher\ benefit\ for\ retirees|merengue\ voucher\ benefits\ for\ retirees|merengue\ voucher\ benefit\ for\ veterans|merengue\ voucher\ benefits\ for\ veterans|merengue\ voucher\ benefit\ for\ spouses|merengue\ voucher\ benefits\ for\ spouses|merengue\ voucher\ benefit\ for\ partners|merengue\ voucher\ benefits\ for\ partners|merengue\ voucher\ benefit\ for\ families|merengue\ voucher\ benefits\ for\ families|merengue\ voucher\ benefit\ for\ dependents|merengue\ voucher\ benefits\ for\ dependents|merengue\ voucher\ benefit\ card|merengue\ voucher\ benefits\ card|merengue\ voucher\ benefit\ pass|merengue\ voucher\ benefits\ pass|merengue\ voucher\ benefit\ access|merengue\ voucher\ benefits\ access|merengue\ voucher\ benefit\ entry|merengue\ voucher\ benefits\ entry|merengue\ voucher\ benefit\ \$1000|merengue\ voucher\ benefits\ \$1000|merengue\ voucher\ benefit\ worth\ \$1000|merengue\ voucher\ benefits\ worth\ \$1000|merengue\ voucher\ benefit\ up\ to\ \$1000|merengue\ voucher\ benefits\ up\ to\ \$1000|merengue\ voucher\ benefit\ \$125|merengue\ voucher\ benefits\ \$125|merengue\ voucher\ benefit\ \$175|merengue\ voucher\ benefits\ \$175|merengue\ voucher\ benefit\ for\ grandparents|merengue\ voucher\ benefits\ for\ grandparents|merengue\ voucher\ benefit\ for\ toddlers|merengue\ voucher\ benefits\ for\ toddlers|merengue\ voucher\ benefit\ for\ infants|merengue\ voucher\ benefits\ for\ infants|merengue\ voucher\ benefit\ for\ babies|merengue\ voucher\ benefits\ for\ babies|merengue\ voucher\ benefit\ for\ teens|merengue\ voucher\ benefits\ for\ teens|merengue\ voucher\ benefit\ for\ teenagers|merengue\ voucher\ benefits\ for\ teenagers|merengue\ voucher\ benefit\ for\ adults|merengue\ voucher\ benefits\ for\ adults|merengue\ voucher\ benefit\ for\ women|merengue\ voucher\ benefits\ for\ women|merengue\ voucher\ benefit\ for\ men|merengue\ voucher\ benefits\ for\ men|merengue\ voucher\ benefit\ for\ girls|merengue\ voucher\ benefits\ for\ girls|merengue\ voucher\ benefit\ for\ boys|merengue\ voucher\ benefits\ for\ boys|merengue\ voucher\ benefit\ ticket|merengue\ voucher\ benefits\ ticket|merengue\ voucher\ benefits\ voucher|merengue\ voucher\ benefit\ membership|merengue\ voucher\ benefits\ membership|merengue\ voucher\ benefit\ subscription|merengue\ voucher\ benefits\ subscription|merengue\ voucher\ benefit\ \$1500|merengue\ voucher\ benefits\ \$1500|merengue\ voucher\ benefit\ worth\ \$1500|merengue\ voucher\ benefits\ worth\ \$1500|merengue\ voucher\ benefit\ up\ to\ \$1500|merengue\ voucher\ benefits\ up\ to\ \$1500|merengue\ voucher\ benefit\ \$225|merengue\ voucher\ benefits\ \$225|merengue\ voucher\ benefit\ \$275|merengue\ voucher\ benefits\ \$275|merengue\ voucher\ benefit\ is\ included|merengue\ voucher\ benefits\ are\ included|merengue\ voucher\ benefit\ is\ provided|merengue\ voucher\ benefits\ are\ provided|merengue\ voucher\ benefit\ \-\ included|merengue\ voucher\ benefits\ \-\ included|merengue\ voucher\ benefit\ \-\ provided|merengue\ voucher\ benefits\ \-\ provided|a\ monthly\ merengue\ voucher\ benefit|a\ monthly\ merengue\ voucher\ benefits|the\ monthly\ merengue\ voucher\ benefit|merengue\ voucher\ benefit\ per\ month|merengue\ voucher\ benefits\ per\ month|merengue\ voucher\ benefit\ per\ year|merengue\ voucher\ benefits\ per\ year|merengue\ voucher\ benefit\ \(worth\ \$100\)|merengue\ voucher\ benefits\ \(worth\ \$100\)|merengue\ voucher\ benefit\ \&\ more|merengue\ voucher\ benefits\ \&\ more|merengue\ voucher\ benefit\ from\ day\ one|merengue\ voucher\ benefits\ from\ day\ one|merengue\ voucher\ benefit\ for\ every\ employee|merengue\ voucher\ benefits\ for\ every\ employee|merengue\ voucher\ benefit\ for\ each\ employee|merengue\ voucher\ benefits\ for\ each\ employee|merengue\ voucher\ benefit\ for\ every\ worker|merengue\ voucher\ benefits\ for\ every\ worker|merengue\ voucher\ benefit\ for\ each\ worker|merengue\ voucher\ benefits\ for\ each\ worker|merengue\ voucher\ benefit\ for\ employee|merengue\ voucher\ benefits\ for\ employee|merengue\ voucher\ benefit\ for\ worker|merengue\ voucher\ benefits\ for\ worker|merengue\ voucher\ benefit\ for\ all\ the\ staff|merengue\ voucher\ benefits\ for\ all\ the\ staff|merengue\ voucher\ benefit\ for\ all\ the\ employees|merengue\ voucher\ benefits\ for\ all\ the\ employees|merengue\ voucher\ benefit\ perks|merengue\ voucher\ benefits\ perks|merengue\ voucher\ benefit\ weekly|merengue\ voucher\ benefits\ weekly|merengue\ voucher\ benefit\ \$700|merengue\ voucher\ benefits\ \$700|merengue\ voucher\ benefit\ \$500|merengue\ voucher\ benefits\ \$500|merengue\ voucher\ benefit\ worth\ \$950|merengue\ voucher\ benefits\ worth\ \$950|merengue\ voucher\ benefit\ worth\ \$700|merengue\ voucher\ benefits\ worth\ \$700|merengue\ voucher\ benefit\ up\ to\ \$700|merengue\ voucher\ benefits\ up\ to\ \$700|merengue\ voucher\ benefit\ for\ sons|merengue\ voucher\ benefits\ for\ sons|merengue\ voucher\ benefit\ for\ daughters|merengue\ voucher\ benefits\ for\ daughters|merengue\ voucher\ benefit\ for\ siblings|merengue\ voucher\ benefits\ for\ siblings|merengue\ voucher\ benefit\ for\ brothers|merengue\ voucher\ benefits\ for\ brothers|merengue\ voucher\ benefit\ for\ sisters|merengue\ voucher\ benefits\ for\ sisters|merengue\ voucher\ benefit\ for\ husbands|merengue\ voucher\ benefits\ for\ husbands|merengue\ voucher\ benefit\ for\ wives|merengue\ voucher\ benefits\ for\ wives|merengue\ voucher\ benefit\ for\ grandchildren|merengue\ voucher\ benefits\ for\ grandchildren|merengue\ voucher\ benefit\ for\ nieces|merengue\ voucher\ benefits\ for\ nieces|merengue\ voucher\ benefit\ for\ nephews|merengue\ voucher\ benefits\ for\ nephews|merengue\ voucher\ benefit\ for\ uncles|merengue\ voucher\ benefits\ for\ uncles|merengue\ voucher\ benefit\ for\ aunts|merengue\ voucher\ benefits\ for\ aunts|merengue\ voucher\ benefit\ for\ cousins|merengue\ voucher\ benefits\ for\ cousins|merengue\ voucher\ benefit\ wallet|merengue\ voucher\ benefits\ wallet|merengue\ voucher\ benefit\ gift|merengue\ voucher\ benefits\ gift|merengue\ voucher\ benefit\ coupon|merengue\ voucher\ benefits\ coupon|merengue\ voucher\ benefit\ deal|merengue\ voucher\ benefits\ deal|merengue\ voucher\ benefit\ credit\ card|merengue\ voucher\ benefits\ credit\ card|merengue\ voucher\ benefit\ gift\ card|merengue\ voucher\ benefits\ gift\ card|merengue\ voucher\ benefit\ \$2000|merengue\ voucher\ benefits\ \$2000|merengue\ voucher\ benefit\ worth\ \$2000|merengue\ voucher\ benefits\ worth\ \$2000|merengue\ voucher\ benefit\ up\ to\ \$2000|merengue\ voucher\ benefits\ up\ to\ \$2000|merengue\ voucher\ benefit\ \$325|merengue\ voucher\ benefits\ \$325|merengue\ voucher\ benefit\ \$375|merengue\ voucher\ benefits\ \$375|merengue\ voucher\ benefit…|merengue\ voucher\ benefits…|merengue\ voucher\ benefit\ …|merengue\ voucher\ benefits\ …|merengue\ voucher\ benefit\-|merengue\ voucher\ benefits\-|merengue\ voucher\ benefit\ \-|merengue\ voucher\ benefits\ \-|merengue\ voucher\ benefit–|merengue\ voucher\ benefits–|merengue\ voucher\ benefit—|merengue\ voucher\ benefits—|merengue\ voucher\ benefit\ wallet\ for\ employees|merengue\ voucher\ benefits\ wallet\ for\ employees|merengue\ voucher\ benefit\ wallet\ for\ staff|merengue\ voucher\ benefits\ wallet\ for\ staff|merengue\ voucher\ benefit\ for\ in\-laws|merengue\ voucher\ benefits\ for\ in\-laws|merengue\ voucher\ benefit\ for\ stepchildren|merengue\ voucher\ benefits\ for\ stepchildren|merengue\ voucher\ benefit\ for\ stepkids|merengue\ voucher\ benefits\ for\ stepkids|merengue\ voucher\ benefit\ for\ foster\ children|merengue\ voucher\ benefits\ for\ foster\ children|merengue\ voucher\ benefit\ for\ adopted\ children|merengue\ voucher\ benefits\ for\ adopted\ children|merengue\ voucher\ benefit\ for\ godchildren|merengue\ voucher\ benefits\ for\ godchildren|merengue\ voucher\ benefit\ for\ grandsons|merengue\ voucher\ benefits\ for\ grandsons|merengue\ voucher\ benefit\ for\ granddaughters|merengue\ voucher\ benefits\ for\ granddaughters|merengue\ voucher\ benefit\ for\ great\-grandchildren|merengue\ voucher\ benefits\ for\ great\-grandchildren|merengue\ voucher\ benefit\ for\ parents\-in\-law|merengue\ voucher\ benefits\ for\ parents\-in\-law|merengue\ voucher\ benefit\ for\ mothers\-in\-law|merengue\ voucher\ benefits\ for\ mothers\-in\-law|merengue\ voucher\ benefit\ for\ fathers\-in\-law|merengue\ voucher\ benefits\ for\ fathers\-in\-law|merengue\ voucher\ benefit\ for\ sisters\-in\-law|merengue\ voucher\ benefits\ for\ sisters\-in\-law|merengue\ voucher\ benefit\ for\ brothers\-in\-law|merengue\ voucher\ benefits\ for\ brothers\-in\-law|merengue\ voucher\ benefit\ check|merengue\ voucher\ benefits\ check|merengue\ voucher\ benefit\ payout|merengue\ voucher\ benefits\ payout|merengue\ voucher\ benefit\ app|merengue\ voucher\ benefits\ app|merengue\ voucher\ benefit\ portal|merengue\ voucher\ benefits\ portal|merengue\ voucher\ benefit\ account|merengue\ voucher\ benefits\ account|merengue\ voucher\ benefit\ balance|merengue\ voucher\ benefits\ balance|merengue\ voucher\ benefit\ \$2500|merengue\ voucher\ benefits\ \$2500|merengue\ voucher\ benefit\ worth\ \$2500|merengue\ voucher\ benefits\ worth\ \$2500|merengue\ voucher\ benefit\ up\ to\ \$2500|merengue\ voucher\ benefits\ up\ to\ \$2500|merengue\ voucher\ benefit\ \$100|merengue\ voucher\ benefits\ \$100|merengue\ voucher\ benefit\ \$425|merengue\ voucher\ benefits\ \$425|merengue\ voucher\ benefit\ \$475|merengue\ voucher\ benefits\ \$475|merengue\ voucher\ benefit\ each\ month|merengue\ voucher\ benefits\ each\ month|merengue\ voucher\ benefit\ every\ month|merengue\ voucher\ benefits\ every\ month|merengue\ voucher\ benefit\ each\ year|merengue\ voucher\ benefits\ each\ year|merengue\ voucher\ benefit\ every\ year|merengue\ voucher\ benefits\ every\ year|merengue\ voucher\ benefit\ each\ week|merengue\ voucher\ benefits\ each\ week|merengue\ voucher\ benefit\ every\ week|merengue\ voucher\ benefits\ every\ week|merengue\ voucher\ benefit\ each\ day|merengue\ voucher\ benefits\ each\ day|merengue\ voucher\ benefit\ every\ day|merengue\ voucher\ benefits\ every\ day|merengue\ voucher\ benefit\ per\ week|merengue\ voucher\ benefits\ per\ week|merengue\ voucher\ benefit\ per\ day|merengue\ voucher\ benefits\ per\ day|merengue\ voucher\ benefit;|merengue\ voucher\ benefits;|merengue\ voucher\ benefit,|merengue\ voucher\ benefits,|merengue\ voucher\ benefit\ check\ for\ employees|merengue\ voucher\ benefits\ check\ for\ employees|merengue\ voucher\ benefit\ account\ for\ staff|merengue\ voucher\ benefits\ account\ for\ staff|free\ merengue\ voucher\ benefits\ for\ all\ staff|free\ merengue\ voucher\ benefit\ for\ all\ employees|free\ merengue\ voucher\ benefits\ for\ all\ employees|free\ merengue\ voucher\ benefits\ for\ team|free\ merengue\ voucher\ benefit\ for\ volunteers|free\ merengue\ voucher\ benefits\ for\ volunteers|free\ merengue\ voucher\ benefit\ for\ workers|free\ merengue\ voucher\ benefits\ for\ workers|free\ merengue\ voucher\ benefit\ for\ everyone|free\ merengue\ voucher\ benefits\ for\ everyone|free\ merengue\ voucher\ benefit\ for\ team\ members|free\ merengue\ voucher\ benefits\ for\ team\ members|free\ merengue\ voucher\ benefit\ for\ colleagues|free\ merengue\ voucher\ benefits\ for\ colleagues|includes\ merengue\ voucher\ benefit\ for\ staff|includes\ merengue\ voucher\ benefits\ for\ staff|includes\ merengue\ voucher\ benefit\ for\ employees|includes\ merengue\ voucher\ benefits\ for\ employees|includes\ merengue\ voucher\ benefit\ for\ all\ staff|includes\ merengue\ voucher\ benefits\ for\ all\ staff|includes\ merengue\ voucher\ benefit\ for\ all\ employees|includes\ merengue\ voucher\ benefits\ for\ all\ employees|includes\ merengue\ voucher\ benefit\ for\ team|includes\ merengue\ voucher\ benefits\ for\ team|includes\ merengue\ voucher\ benefit\ for\ volunteers|includes\ merengue\ voucher\ benefits\ for\ volunteers|includes\ merengue\ voucher\ benefit\ for\ workers|includes\ merengue\ voucher\ benefits\ for\ workers|includes\ merengue\ voucher\ benefit\ for\ everyone|includes\ merengue\ voucher\ benefits\ for\ everyone|includes\ merengue\ voucher\ benefit\ for\ team\ members|includes\ merengue\ voucher\ benefits\ for\ team\ members|includes\ merengue\ voucher\ benefit\ for\ colleagues|includes\ merengue\ voucher\ benefits\ for\ colleagues|with\ merengue\ voucher\ benefit\ for\ staff|with\ merengue\ voucher\ benefits\ for\ staff|with\ merengue\ voucher\ benefit\ for\ employees|with\ merengue\ voucher\ benefits\ for\ employees|with\ merengue\ voucher\ benefit\ for\ all\ staff|with\ merengue\ voucher\ benefits\ for\ all\ staff|with\ merengue\ voucher\ benefit\ for\ all\ employees|with\ merengue\ voucher\ benefits\ for\ all\ employees|with\ merengue\ voucher\ benefit\ for\ team|with\ merengue\ voucher\ benefits\ for\ team|with\ merengue\ voucher\ benefit\ for\ volunteers|with\ merengue\ voucher\ benefits\ for\ volunteers|with\ merengue\ voucher\ benefit\ for\ workers|with\ merengue\ voucher\ benefits\ for\ workers|with\ merengue\ voucher\ benefit\ for\ everyone|with\ merengue\ voucher\ benefits\ for\ everyone|with\ merengue\ voucher\ benefit\ for\ team\ members|with\ merengue\ voucher\ benefits\ for\ team\ members|with\ merengue\ voucher\ benefit\ for\ colleagues|with\ merengue\ voucher\ benefits\ for\ colleagues|our\ merengue\ voucher\ benefits\ for\ employees|our\ merengue\ voucher\ benefit\ for\ all\ staff|our\ merengue\ voucher\ benefits\ for\ all\ staff|our\ merengue\ voucher\ benefit\ for\ all\ employees|our\ merengue\ voucher\ benefits\ for\ all\ employees|our\ merengue\ voucher\ benefits\ for\ team|our\ merengue\ voucher\ benefit\ for\ volunteers|our\ merengue\ voucher\ benefits\ for\ volunteers|our\ merengue\ voucher\ benefit\ for\ workers|our\ merengue\ voucher\ benefits\ for\ workers|our\ merengue\ voucher\ benefit\ for\ everyone|our\ merengue\ voucher\ benefits\ for\ everyone|our\ merengue\ voucher\ benefit\ for\ team\ members|our\ merengue\ voucher\ benefits\ for\ team\ members|our\ merengue\ voucher\ benefit\ for\ colleagues|our\ merengue\ voucher\ benefits\ for\ colleagues|your\ merengue\ voucher\ benefits\ for\ staff|your\ merengue\ voucher\ benefit\ for\ employees|your\ merengue\ voucher\ benefits\ for\ employees|your\ merengue\ voucher\ benefit\ for\ all\ staff|your\ merengue\ voucher\ benefits\ for\ all\ staff|your\ merengue\ voucher\ benefit\ for\ all\ employees|your\ merengue\ voucher\ benefits\ for\ all\ employees|your\ merengue\ voucher\ benefit\ for\ team|your\ merengue\ voucher\ benefits\ for\ team|your\ merengue\ voucher\ benefit\ for\ volunteers|your\ merengue\ voucher\ benefits\ for\ volunteers|your\ merengue\ voucher\ benefit\ for\ workers|your\ merengue\ voucher\ benefits\ for\ workers|your\ merengue\ voucher\ benefit\ for\ everyone|your\ merengue\ voucher\ benefits\ for\ everyone|your\ merengue\ voucher\ benefit\ for\ team\ members|your\ merengue\ voucher\ benefits\ for\ team\ members|your\ merengue\ voucher\ benefit\ for\ colleagues|your\ merengue\ voucher\ benefits\ for\ colleagues|merengue\ voucher\ benefit\ for\ widows|merengue\ voucher\ benefits\ for\ widows|merengue\ voucher\ benefit\ for\ widowers|merengue\ voucher\ benefits\ for\ widowers|merengue\ voucher\ benefit\ for\ orphans|merengue\ voucher\ benefits\ for\ orphans|merengue\ voucher\ benefit\ for\ foster\ parents|merengue\ voucher\ benefits\ for\ foster\ parents|merengue\ voucher\ benefit\ for\ single\ parents|merengue\ voucher\ benefits\ for\ single\ parents|merengue\ voucher\ benefit\ for\ new\ parents|merengue\ voucher\ benefits\ for\ new\ parents|merengue\ voucher\ benefit\ for\ expecting\ mothers|merengue\ voucher\ benefits\ for\ expecting\ mothers|merengue\ voucher\ benefit\ for\ pregnant\ women|merengue\ voucher\ benefits\ for\ pregnant\ women|merengue\ voucher\ benefit\ helpline|merengue\ voucher\ benefits\ helpline|merengue\ voucher\ benefit\ hotline|merengue\ voucher\ benefits\ hotline|merengue\ voucher\ benefit\ center|merengue\ voucher\ benefits\ center|merengue\ voucher\ benefit\ centre|merengue\ voucher\ benefits\ centre|merengue\ voucher\ benefit\ office|merengue\ voucher\ benefits\ office|merengue\ voucher\ benefit\ desk|merengue\ voucher\ benefits\ desk|merengue\ voucher\ benefit\ line|merengue\ voucher\ benefits\ line|merengue\ voucher\ benefit\ \$3000|merengue\ voucher\ benefits\ \$3000|merengue\ voucher\ benefit\ worth\ \$3000|merengue\ voucher\ benefits\ worth\ \$3000|merengue\ voucher\ benefit\ up\ to\ \$3000|merengue\ voucher\ benefits\ up\ to\ \$3000|merengue\ voucher\ benefit\ \$525|merengue\ voucher\ benefits\ \$525|merengue\ voucher\ benefit\ \$575|merengue\ voucher\ benefits\ \$575|merengue\ voucher\ benefit\ twice\ a\ month|merengue\ voucher\ benefits\ twice\ a\ month|merengue\ voucher\ benefit\ twice\ a\ year|merengue\ voucher\ benefits\ twice\ a\ year|merengue\ voucher\ benefit\ once\ a\ month|merengue\ voucher\ benefits\ once\ a\ month|merengue\ voucher\ benefit\ once\ a\ year|merengue\ voucher\ benefits\ once\ a\ year|merengue\ voucher\ benefit\.\.|merengue\ voucher\ benefits\.\.|free\ merengue\-voucher\ benefit|free\ merengue\-voucher\ benefits|includes\ merengue\-voucher\ benefit|includes\ merengue\-voucher\ benefits|with\ merengue\-voucher\ benefit|with\ merengue\-voucher\ benefits|our\ merengue\-voucher\ benefit|our\ merengue\-voucher\ benefits|your\ merengue\-voucher\ benefit|your\ merengue\-voucher\ benefits|a\ merengue\-voucher\ benefits|the\ merengue\-voucher\ benefit|monthly\ merengue\-voucher\ benefit|monthly\ merengue\-voucher\ benefits|annual\ merengue\-voucher\ benefit|annual\ merengue\-voucher\ benefits|generous\ merengue\-voucher\ benefit|generous\ merengue\-voucher\ benefits|paid\ merengue\-voucher\ benefit|paid\ merengue\-voucher\ benefits|merengue\-voucher\ benefits\ for\ employees|merengue\-voucher\ benefits\ for\ all\ staff|merengue\-voucher\ benefits\ for\ all\ employees|merengue\-voucher\ benefits\ for\ team|merengue\-voucher\ benefit\ for\ volunteers|merengue\-voucher\ benefits\ for\ volunteers|merengue\-voucher\ benefit\ for\ workers|merengue\-voucher\ benefits\ for\ workers|merengue\-voucher\ benefit\ for\ everyone|merengue\-voucher\ benefits\ for\ everyone|merengue\-voucher\ benefit\ for\ team\ members|merengue\-voucher\ benefits\ for\ team\ members|merengue\-voucher\ benefit\ for\ colleagues|merengue\-voucher\ benefits\ for\ colleagues|merengue\-voucher\ benefit\ for\ contractors|merengue\-voucher\ benefits\ for\ contractors|merengue\-voucher\ benefit\ for\ interns|merengue\-voucher\ benefits\ for\ interns|merengue\-voucher\ benefit\ package|merengue\-voucher\ benefits\ package|merengue\-voucher\ benefit\ scheme|merengue\-voucher\ benefits\ scheme|merengue\-voucher\ benefit\ policy|merengue\-voucher\ benefits\ policy|merengue\-voucher\ benefit\ perk|merengue\-voucher\ benefits\ perk|merengue\-voucher\ benefit\ options|merengue\-voucher\ benefits\ options|merengue\ voucher\ benefit\ \$3500|merengue\ voucher\ benefits\ \$3500|merengue\ voucher\ benefit\ worth\ \$3500|merengue\ voucher\ benefits\ worth\ \$3500|merengue\ voucher\ benefit\ up\ to\ \$3500|merengue\ voucher\ benefits\ up\ to\ \$3500|merengue\ voucher\ benefit\ \$625|merengue\ voucher\ benefits\ \$625|merengue\ voucher\ benefit\ \$675|merengue\ voucher\ benefits\ \$675|merengue\ voucher\ benefit\ for\ stepparents|merengue\ voucher\ benefits\ for\ stepparents|merengue\ voucher\ benefit\ for\ stepmothers|merengue\ voucher\ benefits\ for\ stepmothers|merengue\ voucher\ benefit\ for\ stepfathers|merengue\ voucher\ benefits\ for\ stepfathers|merengue\ voucher\ benefit\ for\ godparents|merengue\ voucher\ benefits\ for\ godparents|merengue\ voucher\ benefit\ for\ godmothers|merengue\ voucher\ benefits\ for\ godmothers|merengue\ voucher\ benefit\ for\ godfathers|merengue\ voucher\ benefits\ for\ godfathers|merengue\ voucher\ benefit\ for\ boyfriends|merengue\ voucher\ benefits\ for\ boyfriends|merengue\ voucher\ benefit\ for\ girlfriends|merengue\ voucher\ benefits\ for\ girlfriends|merengue\ voucher\ benefit\ marketplace|merengue\ voucher\ benefits\ marketplace|merengue\ voucher\ benefit\ store|merengue\ voucher\ benefits\ store|merengue\ voucher\ benefit\ shop|merengue\ voucher\ benefits\ shop|merengue\ voucher\ benefit\ catalog|merengue\ voucher\ benefits\ catalog|merengue\ voucher\ benefit\ catalogue|merengue\ voucher\ benefits\ catalogue|merengue\ voucher\ benefit\ directory|merengue\ voucher\ benefits\ directory|merengue\ voucher\ benefit\ guide|merengue\ voucher\ benefits\ guide|merengue\ voucher\ benefit\ handbook|merengue\ voucher\ benefits\ handbook|merengue\ voucher\ benefit\ every\ other\ month|merengue\ voucher\ benefits\ every\ other\ month|merengue\ voucher\ benefit\ every\ other\ year|merengue\ voucher\ benefits\ every\ other\ year|merengue\ voucher\ benefit\ every\ other\ week|merengue\ voucher\ benefits\ every\ other\ week|merengue\ voucher\ benefit\ twice\ weekly|merengue\ voucher\ benefits\ twice\ weekly|merengue\ voucher\ benefit\ twice\ monthly|merengue\ voucher\ benefits\ twice\ monthly|merengue\ voucher\ benefit\ twice\ yearly|merengue\ voucher\ benefits\ twice\ yearly|merengue\ voucher\ benefit\ once\ weekly|merengue\ voucher\ benefits\ once\ weekly|merengue\ voucher\ benefits\.\.\.|"merengue\ voucher\ benefit"|"merengue\ voucher\ benefits"|'merengue\ voucher\ benefit'|'merengue\ voucher\ benefits'|“merengue\ voucher\ benefit”|“merengue\ voucher\ benefits”|‘merengue\ voucher\ benefit’|‘merengue\ voucher\ benefits’|\[merengue\ voucher\ benefit\]|\[merengue\ voucher\ benefits\]|\{merengue\ voucher\ benefit\}|\{merengue\ voucher\ benefits\}|«merengue\ voucher\ benefit»|«merengue\ voucher\ benefits»|\(merengue\ voucher\ benefit|\(merengue\ voucher\ benefits|\[merengue\ voucher\ benefit|\[merengue\ voucher\ benefits|merengue​\ voucher\ benefit|merengue​\ voucher\ benefits|merengue\ voucher\ bene​fit|merengue\ voucher\ bene​fits|merengue‌\ voucher\ benefit|merengue‌\ voucher\ benefits|merengue\ voucher\ bene‌fit|merengue\ voucher\ bene‌fits|merengue‍\ voucher\ benefit|merengue‍\ voucher\ benefits|merengue\ voucher\ bene‍fit|merengue\ voucher\ bene‍fits|merengue­\ voucher\ benefit|merengue­\ voucher\ benefits|merengue\ voucher\ bene­fit|merengue\ voucher\ bene­fits|merengue⁠\ voucher\ benefit|merengue⁠\ voucher\ benefits|merengue\ voucher\ bene⁠fit|merengue\ voucher\ bene⁠fits|merengue﻿\ voucher\ benefit|merengue﻿\ voucher\ benefits|merengue\ voucher\ bene﻿fit|merengue\ voucher\ bene﻿fits|merengue\ voucher\ benefit\ \&\ perks|merengue\ voucher\ benefits\ \&\ perks|merengue\ voucher\ benefit\ \+\ perks|merengue\ voucher\ benefits\ \+\ perks|merengue\ voucher\ benefit\ \&\ benefits|merengue\ voucher\ benefits\ \&\ benefits|merengue\ voucher\ benefit\ \+\ benefits|merengue\ voucher\ benefits\ \+\ benefits|merengue\ voucher\ benefit\ \&\ extras|merengue\ voucher\ benefits\ \&\ extras|merengue\ voucher\ benefit\ \+\ extras|merengue\ voucher\ benefits\ \+\ extras|plus\ merengue\ voucher\ benefit|plus\ merengue\ voucher\ benefits|plus\ merengue\ voucher\ benefit\ program|plus\ merengue\ voucher\ benefits\ program|also\ merengue\ voucher\ benefit|also\ merengue\ voucher\ benefits|also\ merengue\ voucher\ benefit\ program|also\ merengue\ voucher\ benefits\ program|our\ merengue\ voucher\ benefit\ scheme|our\ merengue\ voucher\ benefits\ scheme|our\ merengue\ voucher\ benefit\ perk|our\ merengue\ voucher\ benefits\ perk|your\ merengue\ voucher\ benefits\ program|your\ merengue\ voucher\ benefits\ plan|your\ merengue\ voucher\ benefit\ package|your\ merengue\ voucher\ benefits\ package|your\ merengue\ voucher\ benefit\ scheme|your\ merengue\ voucher\ benefits\ scheme|your\ merengue\ voucher\ benefit\ perk|your\ merengue\ voucher\ benefits\ perk|the\ merengue\ voucher\ benefits\ program|the\ merengue\ voucher\ benefits\ scheme|the\ merengue\ voucher\ benefits\ perk|a\ merengue\ voucher\ benefits\ scheme|a\ merengue\ voucher\ benefits\ perk|free\ merengue\ voucher\ benefit\ package|free\ merengue\ voucher\ benefits\ package|free\ merengue\ voucher\ benefit\ scheme|free\ merengue\ voucher\ benefits\ scheme|free\ merengue\ voucher\ benefit\ perk|free\ merengue\ voucher\ benefits\ perk|staff\ merengue\ voucher\ benefits\ program|staff\ merengue\ voucher\ benefit\ plan|staff\ merengue\ voucher\ benefits\ plan|staff\ merengue\ voucher\ benefit\ package|staff\ merengue\ voucher\ benefits\ package|staff\ merengue\ voucher\ benefit\ scheme|staff\ merengue\ voucher\ benefits\ scheme|staff\ merengue\ voucher\ benefit\ perk|staff\ merengue\ voucher\ benefits\ perk|employee\ merengue\ voucher\ benefits\ plan|employee\ merengue\ voucher\ benefit\ package|employee\ merengue\ voucher\ benefits\ package|employee\ merengue\ voucher\ benefit\ scheme|employee\ merengue\ voucher\ benefits\ scheme|employee\ merengue\ voucher\ benefit\ perk|employee\ merengue\ voucher\ benefits\ perk|monthly\ merengue\ voucher\ benefit\ scheme|monthly\ merengue\ voucher\ benefits\ scheme|monthly\ merengue\ voucher\ benefit\ perk|monthly\ merengue\ voucher\ benefits\ perk|annual\ merengue\ voucher\ benefits\ program|annual\ merengue\ voucher\ benefits\ plan|annual\ merengue\ voucher\ benefits\ package|annual\ merengue\ voucher\ benefit\ scheme|annual\ merengue\ voucher\ benefits\ scheme|annual\ merengue\ voucher\ benefit\ perk|annual\ merengue\ voucher\ benefits\ perk|generous\ merengue\ voucher\ benefits\ plan|generous\ merengue\ voucher\ benefits\ package|generous\ merengue\ voucher\ benefit\ scheme|generous\ merengue\ voucher\ benefits\ scheme|generous\ merengue\ voucher\ benefit\ perk|generous\ merengue\ voucher\ benefits\ perk|paid\ merengue\ voucher\ benefit\ program|paid\ merengue\ voucher\ benefits\ program|paid\ merengue\ voucher\ benefit\ plan|paid\ merengue\ voucher\ benefits\ plan|paid\ merengue\ voucher\ benefit\ package|paid\ merengue\ voucher\ benefits\ package|paid\ merengue\ voucher\ benefit\ scheme|paid\ merengue\ voucher\ benefits\ scheme|paid\ merengue\ voucher\ benefit\ perk|paid\ merengue\ voucher\ benefits\ perk|includes\ merengue\ voucher\ benefit\ program|includes\ merengue\ voucher\ benefits\ program|includes\ merengue\ voucher\ benefit\ plan|includes\ merengue\ voucher\ benefits\ plan|includes\ merengue\ voucher\ benefit\ package|includes\ merengue\ voucher\ benefits\ package|includes\ merengue\ voucher\ benefit\ scheme|includes\ merengue\ voucher\ benefits\ scheme|includes\ merengue\ voucher\ benefit\ perk|includes\ merengue\ voucher\ benefits\ perk|with\ merengue\ voucher\ benefit\ program|with\ merengue\ voucher\ benefits\ program|with\ merengue\ voucher\ benefit\ plan|with\ merengue\ voucher\ benefits\ plan|with\ merengue\ voucher\ benefit\ package|with\ merengue\ voucher\ benefits\ package|with\ merengue\ voucher\ benefit\ scheme|with\ merengue\ voucher\ benefits\ scheme|with\ merengue\ voucher\ benefit\ perk|with\ merengue\ voucher\ benefits\ perk|merengue\ voucher\ benefit\ for\ fiances|merengue\ voucher\ benefits\ for\ fiances|merengue\ voucher\ benefit\ for\ fiancees|merengue\ voucher\ benefits\ for\ fiancees|merengue\ voucher\ benefit\ for\ roommates|merengue\ voucher\ benefits\ for\ roommates|merengue\ voucher\ benefit\ for\ housemates|merengue\ voucher\ benefits\ for\ housemates|merengue\ voucher\ benefit\ for\ neighbors|merengue\ voucher\ benefits\ for\ neighbors|merengue\ voucher\ benefit\ for\ neighbours|merengue\ voucher\ benefits\ for\ neighbours|merengue\ voucher\ benefit\ for\ guests|merengue\ voucher\ benefits\ for\ guests|merengue\ voucher\ benefit\ for\ visitors|merengue\ voucher\ benefits\ for\ visitors|merengue\ voucher\ benefit\ lounge|merengue\ voucher\ benefits\ lounge|merengue\ voucher\ benefit\ room|merengue\ voucher\ benefits\ room|merengue\ voucher\ benefit\ space|merengue\ voucher\ benefits\ space|merengue\ voucher\ benefit\ area|merengue\ voucher\ benefits\ area|merengue\ voucher\ benefit\ zone|merengue\ voucher\ benefits\ zone|merengue\ voucher\ benefit\ corner|merengue\ voucher\ benefits\ corner|merengue\ voucher\ benefit\ hub|merengue\ voucher\ benefits\ hub|merengue\ voucher\ benefit\ club|merengue\ voucher\ benefits\ club|merengue\ voucher\ benefit\ \$4000|merengue\ voucher\ benefits\ \$4000|merengue\ voucher\ benefit\ worth\ \$4000|merengue\ voucher\ benefits\ worth\ \$4000|merengue\ voucher\ benefit\ up\ to\ \$4000|merengue\ voucher\ benefits\ up\ to\ \$4000|merengue\ voucher\ benefit\ \$725|merengue\ voucher\ benefits\ \$725|merengue\ voucher\ benefit\ \$775|merengue\ voucher\ benefits\ \$775|merengue\ voucher\ benefit\ every\ fortnight|merengue\ voucher\ benefits\ every\ fortnight|merengue\ voucher\ benefit\ fortnightly|merengue\ voucher\ benefits\ fortnightly|merengue\ voucher\ benefit\ biweekly|merengue\ voucher\ benefits\ biweekly|merengue\ voucher\ benefit\ every\ two\ weeks|merengue\ voucher\ benefits\ every\ two\ weeks|merengue\ voucher\ benefit\ every\ two\ months|merengue\ voucher\ benefits\ every\ two\ months|merengue\ voucher\ benefit\~|merengue\ voucher\ benefits\~|merengue\ voucher\ benefit\*|merengue\ voucher\ benefits\*|merengue\ voucher\ benefit\ for\ landlords|merengue\ voucher\ benefits\ for\ landlords|merengue\ voucher\ benefit\ for\ landladies|merengue\ voucher\ benefits\ for\ landladies|merengue\ voucher\ benefit\ for\ tenants|merengue\ voucher\ benefits\ for\ tenants|merengue\ voucher\ benefit\ for\ renters|merengue\ voucher\ benefits\ for\ renters|merengue\ voucher\ benefit\ for\ homeowners|merengue\ voucher\ benefits\ for\ homeowners|merengue\ voucher\ benefit\ for\ residents|merengue\ voucher\ benefits\ for\ residents|merengue\ voucher\ benefit\ for\ occupants|merengue\ voucher\ benefits\ for\ occupants|merengue\ voucher\ benefit\ for\ dwellers|merengue\ voucher\ benefits\ for\ dwellers|merengue\ voucher\ benefit\ for\ lodgers|merengue\ voucher\ benefits\ for\ lodgers|merengue\ voucher\ benefit\ for\ boarders|merengue\ voucher\ benefits\ for\ boarders|merengue\ voucher\ benefit\ arena|merengue\ voucher\ benefits\ arena|merengue\ voucher\ benefit\ stadium|merengue\ voucher\ benefits\ stadium|merengue\ voucher\ benefit\ venue|merengue\ voucher\ benefits\ venue|merengue\ voucher\ benefit\ campus|merengue\ voucher\ benefits\ campus|merengue\ voucher\ benefit\ facility|merengue\ voucher\ benefits\ facility|merengue\ voucher\ benefit\ complex|merengue\ voucher\ benefits\ complex|merengue\ voucher\ benefit\ pavilion|merengue\ voucher\ benefits\ pavilion|merengue\ voucher\ benefit\ terrace|merengue\ voucher\ benefits\ terrace|merengue\ voucher\ benefit\ balcony|merengue\ voucher\ benefits\ balcony|merengue\ voucher\ benefit\ deck|merengue\ voucher\ benefits\ deck|merengue\ voucher\ benefit\ patio|merengue\ voucher\ benefits\ patio|merengue\ voucher\ benefit\ \$4500|merengue\ voucher\ benefits\ \$4500|merengue\ voucher\ benefit\ worth\ \$4500|merengue\ voucher\ benefits\ worth\ \$4500|merengue\ voucher\ benefit\ up\ to\ \$4500|merengue\ voucher\ benefits\ up\ to\ \$4500|merengue\ voucher\ benefit\ \$825|merengue\ voucher\ benefits\ \$825|merengue\ voucher\ benefit\ \$875|merengue\ voucher\ benefits\ \$875|merengue\ voucher\ benefit\ each\ quarter|merengue\ voucher\ benefits\ each\ quarter|merengue\ voucher\ benefit\ per\ quarter|merengue\ voucher\ benefits\ per\ quarter|merengue\ voucher\ benefit\ every\ semester|merengue\ voucher\ benefits\ every\ semester|merengue\ voucher\ benefit\ each\ semester|merengue\ voucher\ benefits\ each\ semester|merengue\ voucher\ benefit\ per\ semester|merengue\ voucher\ benefits\ per\ semester|merengue\ voucher\ benefit\ every\ trimester|merengue\ voucher\ benefits\ every\ trimester|merengue\ voucher\ benefit\^|merengue\ voucher\ benefits\^|merengue\ voucher\ benefit\#|merengue\ voucher\ benefits\#|merengue\ voucher\ benefit@|merengue\ voucher\ benefits@|•merengue\ voucher\ benefit|•merengue\ voucher\ benefits|\*\ merengue\ voucher\ benefit|\*\ merengue\ voucher\ benefits|>\ merengue\ voucher\ benefit|>\ merengue\ voucher\ benefits|—\ merengue\ voucher\ benefit|—\ merengue\ voucher\ benefits|–\ merengue\ voucher\ benefit|–\ merengue\ voucher\ benefits|enjoy\ merengue\ voucher\ benefit|enjoy\ merengue\ voucher\ benefits|enjoy\ merengue\ voucher\ benefit\ program|enjoy\ merengue\ voucher\ benefits\ program|get\ merengue\ voucher\ benefit|get\ merengue\ voucher\ benefits|get\ merengue\ voucher\ benefit\ program|get\ merengue\ voucher\ benefits\ program|receive\ merengue\ voucher\ benefit|receive\ merengue\ voucher\ benefits|receive\ merengue\ voucher\ benefit\ program|receive\ merengue\ voucher\ benefits\ program|offering\ merengue\ voucher\ benefit|offering\ merengue\ voucher\ benefits|offering\ merengue\ voucher\ benefit\ program|offering\ merengue\ voucher\ benefits\ program|providing\ merengue\ voucher\ benefit|providing\ merengue\ voucher\ benefits|providing\ merengue\ voucher\ benefit\ program|providing\ merengue\ voucher\ benefits\ program|featuring\ merengue\ voucher\ benefit|featuring\ merengue\ voucher\ benefits|featuring\ merengue\ voucher\ benefit\ program|featuring\ merengue\ voucher\ benefits\ program|merengue\ voucher\ benefit\ \&\ rewards|merengue\ voucher\ benefits\ \&\ rewards|merengue\ voucher\ benefit\ \+\ rewards|merengue\ voucher\ benefits\ \+\ rewards|merengue\ voucher\ benefit\ \&\ savings|merengue\ voucher\ benefits\ \&\ savings|merengue\ voucher\ benefit\ \+\ savings|merengue\ voucher\ benefits\ \+\ savings|merengue\ voucher\ benefit\ \&\ discounts|merengue\ voucher\ benefits\ \&\ discounts|merengue\ voucher\ benefit\ \+\ discounts|merengue\ voucher\ benefits\ \+\ discounts|‹merengue\ voucher\ benefit›|‹merengue\ voucher\ benefits›|„merengue\ voucher\ benefit“|„merengue\ voucher\ benefits“|〈merengue\ voucher\ benefit〉|〈merengue\ voucher\ benefits〉|​merengue\ voucher\ benefit|​merengue\ voucher\ benefits|merengue\ voucher\ benefit​|merengue\ voucher\ benefits​|⁠merengue\ voucher\ benefit|⁠merengue\ voucher\ benefits|merengue\ voucher\ benefit⁠|merengue\ voucher\ benefits⁠|﻿merengue\ voucher\ benefit|﻿merengue\ voucher\ benefits|merengue\ voucher\ benefit﻿|merengue\ voucher\ benefits﻿|great\ merengue\ voucher\ benefit|great\ merengue\ voucher\ benefits|great\ merengue\ voucher\ benefit\ program|discounted\ merengue\ voucher\ benefit|discounted\ merengue\ voucher\ benefits|discounted\ merengue\ voucher\ benefit\ program|employer\-paid\ merengue\ voucher\ benefit|employer\-paid\ merengue\ voucher\ benefits|employer\-paid\ merengue\ voucher\ benefit\ program|company\-paid\ merengue\ voucher\ benefit|company\-paid\ merengue\ voucher\ benefits|company\-paid\ merengue\ voucher\ benefit\ program|exclusive\ merengue\ voucher\ benefit|exclusive\ merengue\ voucher\ benefits|exclusive\ merengue\ voucher\ benefit\ program|premium\ merengue\ voucher\ benefit|premium\ merengue\ voucher\ benefits|premium\ merengue\ voucher\ benefit\ program|merengue\ voucher\ benefit\ after\ probation|merengue\ voucher\ benefits\ after\ probation|merengue\ voucher\ benefit\ for\ part\-time\ employees|merengue\ voucher\ benefits\ for\ part\-time\ employees|merengue\ voucher\ benefit\ for\ full\-time\ employees|merengue\ voucher\ benefits\ for\ full\-time\ employees|merengue\ voucher\ benefit\?\?|merengue\ voucher\ benefits\?\?|merengue\ voucher\ benefits!\?|merengue\ voucher\ benefit\ for\ customers|merengue\ voucher\ benefits\ for\ customers|merengue\ voucher\ benefit\ for\ clients|merengue\ voucher\ benefits\ for\ clients|merengue\ voucher\ benefits\ for\ members|merengue\ voucher\ benefit\ for\ subscribers|merengue\ voucher\ benefits\ for\ subscribers|merengue\ voucher\ benefit\ for\ patrons|merengue\ voucher\ benefits\ for\ patrons|merengue\ voucher\ benefit\ for\ shoppers|merengue\ voucher\ benefits\ for\ shoppers|merengue\ voucher\ benefit\ for\ buyers|merengue\ voucher\ benefits\ for\ buyers|merengue\ voucher\ benefit\ for\ users|merengue\ voucher\ benefits\ for\ users|merengue\ voucher\ benefit\ studio|merengue\ voucher\ benefits\ studio|merengue\ voucher\ benefit\ gymnasium|merengue\ voucher\ benefits\ gymnasium|merengue\ voucher\ benefit\ courtyard|merengue\ voucher\ benefits\ courtyard|merengue\ voucher\ benefit\ garden|merengue\ voucher\ benefits\ garden|merengue\ voucher\ benefit\ rooftop|merengue\ voucher\ benefits\ rooftop|merengue\ voucher\ benefit\ clubhouse|merengue\ voucher\ benefits\ clubhouse|merengue\ voucher\ benefit\ lodge|merengue\ voucher\ benefits\ lodge|merengue\ voucher\ benefit\ resort|merengue\ voucher\ benefits\ resort|merengue\ voucher\ benefit\ \$5000|merengue\ voucher\ benefits\ \$5000|merengue\ voucher\ benefit\ worth\ \$5000|merengue\ voucher\ benefits\ worth\ \$5000|merengue\ voucher\ benefit\ up\ to\ \$5000|merengue\ voucher\ benefits\ up\ to\ \$5000|merengue\ voucher\ benefit\ \$925|merengue\ voucher\ benefits\ \$925|merengue\ voucher\ benefit\ \$975|merengue\ voucher\ benefits\ \$975|merengue\ voucher\ benefit\ per\ annum|merengue\ voucher\ benefits\ per\ annum|merengue\ voucher\ benefit\ each\ trimester|merengue\ voucher\ benefits\ each\ trimester|merengue\ voucher\ benefit\ per\ trimester|merengue\ voucher\ benefits\ per\ trimester|merengue\ voucher\ benefit\ every\ academic\ year|merengue\ voucher\ benefits\ every\ academic\ year|merengue\ voucher\ benefit\ each\ academic\ year|merengue\ voucher\ benefits\ each\ academic\ year|claim\ merengue\ voucher\ benefit|claim\ merengue\ voucher\ benefits|redeem\ merengue\ voucher\ benefit|redeem\ merengue\ voucher\ benefits|unlock\ merengue\ voucher\ benefit|unlock\ merengue\ voucher\ benefits|access\ merengue\ voucher\ benefit|access\ merengue\ voucher\ benefits|explore\ merengue\ voucher\ benefit|explore\ merengue\ voucher\ benefits|discover\ merengue\ voucher\ benefit|discover\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ \&\ bonuses|merengue\ voucher\ benefits\ \&\ bonuses|merengue\ voucher\ benefit\ \+\ bonuses|merengue\ voucher\ benefits\ \+\ bonuses|merengue\ voucher\ benefit\ \&\ offers|merengue\ voucher\ benefits\ \&\ offers|merengue\ voucher\ benefit\ \+\ offers|merengue\ voucher\ benefits\ \+\ offers|merengue\ voucher\ benefit\ \&\ deals|merengue\ voucher\ benefits\ \&\ deals|merengue\ voucher\ benefit\ \+\ deals|merengue\ voucher\ benefits\ \+\ deals|《merengue\ voucher\ benefit》|《merengue\ voucher\ benefits》|「merengue\ voucher\ benefit」|「merengue\ voucher\ benefits」|【merengue\ voucher\ benefit】|【merengue\ voucher\ benefits】|merengue\ voucher\ benefit%|merengue\ voucher\ benefits%|amazing\ merengue\ voucher\ benefit|amazing\ merengue\ voucher\ benefits|amazing\ merengue\ voucher\ benefit\ program|wonderful\ merengue\ voucher\ benefit|wonderful\ merengue\ voucher\ benefits|wonderful\ merengue\ voucher\ benefit\ program|outstanding\ merengue\ voucher\ benefit|outstanding\ merengue\ voucher\ benefits|outstanding\ merengue\ voucher\ benefit\ program|exceptional\ merengue\ voucher\ benefit|exceptional\ merengue\ voucher\ benefits|exceptional\ merengue\ voucher\ benefit\ program|special\ merengue\ voucher\ benefit|special\ merengue\ voucher\ benefits|special\ merengue\ voucher\ benefit\ program|unique\ merengue\ voucher\ benefit|unique\ merengue\ voucher\ benefits|unique\ merengue\ voucher\ benefit\ program|\$200\ merengue\ voucher\ benefit|\$200\ merengue\ voucher\ benefits|\$500\ merengue\ voucher\ benefit|\$500\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ up\ to\ \$500|merengue\ voucher\ benefits\ up\ to\ \$500|merengue\ voucher\ benefit\ on\ fridays|merengue\ voucher\ benefits\ on\ fridays|merengue\ voucher\ benefit\ on\ weekends|merengue\ voucher\ benefits\ on\ weekends|merengue\ voucher\ benefit\ every\ friday|merengue\ voucher\ benefit\ each\ friday|merengue\ voucher\ benefit\ for\ athletes|merengue\ voucher\ benefits\ for\ athletes|merengue\ voucher\ benefit\ for\ players|merengue\ voucher\ benefits\ for\ players|merengue\ voucher\ benefit\ for\ coaches|merengue\ voucher\ benefits\ for\ coaches|merengue\ voucher\ benefit\ for\ referees|merengue\ voucher\ benefits\ for\ referees|merengue\ voucher\ benefit\ for\ spectators|merengue\ voucher\ benefits\ for\ spectators|merengue\ voucher\ benefit\ for\ fans|merengue\ voucher\ benefits\ for\ fans|merengue\ voucher\ benefit\ for\ supporters|merengue\ voucher\ benefits\ for\ supporters|merengue\ voucher\ benefit\ field|merengue\ voucher\ benefits\ field|merengue\ voucher\ benefit\ court|merengue\ voucher\ benefits\ court|merengue\ voucher\ benefit\ pitch|merengue\ voucher\ benefits\ pitch|merengue\ voucher\ benefit\ rink|merengue\ voucher\ benefits\ rink|merengue\ voucher\ benefit\ pool|merengue\ voucher\ benefits\ pool|merengue\ voucher\ benefit\ track|merengue\ voucher\ benefits\ track|merengue\ voucher\ benefit\ trail|merengue\ voucher\ benefits\ trail|merengue\ voucher\ benefit\ beach|merengue\ voucher\ benefits\ beach|merengue\ voucher\ benefit\ \$5500|merengue\ voucher\ benefits\ \$5500|merengue\ voucher\ benefit\ worth\ \$5500|merengue\ voucher\ benefits\ worth\ \$5500|merengue\ voucher\ benefit\ up\ to\ \$5500|merengue\ voucher\ benefits\ up\ to\ \$5500|merengue\ voucher\ benefit\ \$1025|merengue\ voucher\ benefits\ \$1025|merengue\ voucher\ benefit\ \$1075|merengue\ voucher\ benefits\ \$1075|merengue\ voucher\ benefit\ each\ season|merengue\ voucher\ benefits\ each\ season|merengue\ voucher\ benefit\ per\ season|merengue\ voucher\ benefits\ per\ season|merengue\ voucher\ benefit\ every\ term|merengue\ voucher\ benefits\ every\ term|merengue\ voucher\ benefit\ each\ term|merengue\ voucher\ benefits\ each\ term|merengue\ voucher\ benefit\ per\ term|merengue\ voucher\ benefits\ per\ term|join\ merengue\ voucher\ benefit|join\ merengue\ voucher\ benefits|try\ merengue\ voucher\ benefit|try\ merengue\ voucher\ benefits|book\ merengue\ voucher\ benefit|book\ merengue\ voucher\ benefits|reserve\ merengue\ voucher\ benefit|reserve\ merengue\ voucher\ benefits|schedule\ merengue\ voucher\ benefit|schedule\ merengue\ voucher\ benefits|attend\ merengue\ voucher\ benefit|attend\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ \&\ prizes|merengue\ voucher\ benefits\ \&\ prizes|merengue\ voucher\ benefit\ \+\ prizes|merengue\ voucher\ benefits\ \+\ prizes|merengue\ voucher\ benefit\ \&\ gifts|merengue\ voucher\ benefits\ \&\ gifts|merengue\ voucher\ benefit\ \+\ gifts|merengue\ voucher\ benefits\ \+\ gifts|merengue\ voucher\ benefit\ \&\ treats|merengue\ voucher\ benefits\ \&\ treats|merengue\ voucher\ benefit\ \+\ treats|merengue\ voucher\ benefits\ \+\ treats|〔merengue\ voucher\ benefit〕|〔merengue\ voucher\ benefits〕|『merengue\ voucher\ benefit』|『merengue\ voucher\ benefits』|merengue\ voucher\ benefit_|merengue\ voucher\ benefits_|merengue\ voucher\ benefit>|merengue\ voucher\ benefits>|our\ weekly\ merengue\ voucher\ benefit|our\ weekly\ merengue\ voucher\ benefits|our\ monthly\ merengue\ voucher\ benefit|our\ monthly\ merengue\ voucher\ benefits|merengue\ voucher\ benefits\ of\ \$75|weekly\ merengue\ voucher\ benefits\ package|merengue\ voucher\ benefit\ for\ casual\ staff|merengue\ voucher\ benefits\ for\ casual\ staff|merengue\ voucher\ benefit\ for\ agency\ staff|merengue\ voucher\ benefits\ for\ agency\ staff|merengue\ voucher\ benefit\ for\ associates|merengue\ voucher\ benefits\ for\ associates|merengue\ voucher\ benefit\ for\ consultants|merengue\ voucher\ benefits\ for\ consultants|merengue\ voucher\ benefit\ for\ bar\ staff|merengue\ voucher\ benefits\ for\ bar\ staff|merengue\ voucher\ benefit\ for\ leadership|merengue\ voucher\ benefits\ for\ leadership|merengue\ voucher\ benefit\ for\ supervisors|merengue\ voucher\ benefits\ for\ supervisors|merengue\ voucher\ benefit\ of\ 200\ dollars|merengue\ voucher\ benefits\ of\ 200\ dollars|merengue\ voucher\ benefit\ for\ employees\ only|merengue\ voucher\ benefits\ for\ employees\ only|merengue\ voucher\ benefit\ up\ to\ \$50|merengue\ voucher\ benefits\ up\ to\ \$50|merengue\ voucher\ benefit\ \$50|merengue\ voucher\ benefits\ \$50|merengue\ voucher\ benefit\ \-\ free|merengue\ voucher\ benefits\ \-\ free|merengue\ voucher\ benefit\ starting\ now|merengue\ voucher\ benefits\ starting\ now|unlimited\ merengue\ voucher\ benefit|unlimited\ merengue\ voucher\ benefits|unlimited\ merengue\ voucher\ benefit\ program|full\ merengue\ voucher\ benefit|full\ merengue\ voucher\ benefits|full\ merengue\ voucher\ benefit\ program|comprehensive\ merengue\ voucher\ benefit|comprehensive\ merengue\ voucher\ benefits|comprehensive\ merengue\ voucher\ benefit\ program|onsite\ merengue\ voucher\ benefit|onsite\ merengue\ voucher\ benefits|onsite\ merengue\ voucher\ benefit\ program|on\-site\ merengue\ voucher\ benefit|on\-site\ merengue\ voucher\ benefits|on\-site\ merengue\ voucher\ benefit\ program|merengue\ voucher\ benefit\ programme|merengue\ voucher\ benefits\ programme|merengue\ voucher\ benefit\ programmes|merengue\ voucher\ benefit\ \(annual\)|merengue\ voucher\ benefits\ \(annual\)|merengue\ voucher\ benefit\ covered|merengue\ voucher\ benefits\ covered|merengue\ voucher\ benefit\ upon\ joining|merengue\ voucher\ benefits\ upon\ joining|merengue\ voucher\ benefit\ on\ joining|merengue\ voucher\ benefit\ when\ you\ join|merengue\ voucher\ benefit\ program:|merengue\ voucher\ benefit\ program\?|merengue\ voucher\ benefits\ program:|\*\*merengue\ voucher\ benefit\ program\*\*|\*merengue\ voucher\ benefit\ program\*|merengue\ voucher\ benefit\ deals|merengue\ voucher\ benefit\ offers|merengue\ voucher\ benefits\ deals|merengue\ voucher\ benefits\ offers|merengue\ voucher\ benefit\ included\?|merengue\ voucher\ benefits\ included\?|merengue\ voucher\ benefit\ guaranteed|merengue\ voucher\ benefits\ guaranteed|merengue\ voucher\ benefit\ on\ us|merengue\ voucher\ benefits\ on\ us|merengue\ voucher\ benefit\ too|merengue\ voucher\ benefits\ too|merengue\ voucher\ benefit\ in\ pay|merengue\ voucher\ benefits\ in\ pay|merengue\ voucher\ benefit\ \(level\ 2\)|merengue\ voucher\ benefits\ \(level\ 2\)|merengue\ voucher\ benefit\ level\ 2|merengue\ voucher\ benefits\ level\ 2|merengue\ voucher\ benefit\ \(level\ 3\)|merengue\ voucher\ benefit\ level\ 3|merengue\ voucher\ benefit\ \(optional\)|merengue\ voucher\ benefits\ \(optional\)|merengue\ voucher\ benefit\ \(voluntary\)|merengue\ voucher\ benefits\ \(voluntary\)|merengue\ voucher\ benefit\ \(elective\)|merengue\ voucher\ benefits\ \(elective\)|merengue\ voucher\ benefit\ \(extra\)|merengue\ voucher\ benefits\ \(extra\)|merengue\ voucher\ benefit\ \(bonus\)|merengue\ voucher\ benefits\ \(bonus\)|merengue\ voucher\ benefit\ \(additional\)|merengue\ voucher\ benefits\ \(additional\)|merengue\ voucher\ benefit\ \(available\)|merengue\ voucher\ benefits\ \(available\)|merengue\ voucher\ benefit\ \(offered\)|merengue\ voucher\ benefits\ \(offered\)|merengue\ voucher\ benefit\ \(provided\)|merengue\ voucher\ benefits\ \(provided\)|merengue\ voucher\ benefit\ \(complimentary\)|merengue\ voucher\ benefits\ \(complimentary\)|merengue\ voucher\ benefit\ \(free\ of\ charge\)|merengue\ voucher\ benefits\ \(free\ of\ charge\)|merengue\ voucher\ benefit\ \(at\ no\ cost\)|merengue\ voucher\ benefits\ \(at\ no\ cost\)|merengue\ voucher\ benefit\ \(where\ applicable\)|merengue\ voucher\ benefits\ \(where\ applicable\)|merengue\ voucher\ benefit\ \(subject\ to\ availability\)|merengue\ voucher\ benefits\ \(subject\ to\ availability\)|merengue\ voucher\ benefit\ \(terms\ apply\)|merengue\ voucher\ benefits\ \(terms\ apply\)|merengue\ voucher\ benefit\ optional|merengue\ voucher\ benefits\ optional|optional\ merengue\ voucher\ benefit|optional\ merengue\ voucher\ benefits|merengue\ voucher\ optional\ benefit|merengue\ voucher\ optional\ benefits|merengue\ voucher\ benefit\ as\ an\ extra|merengue\ voucher\ benefits\ as\ an\ extra|merengue\ voucher\ benefit\ as\ a\ bonus|merengue\ voucher\ benefits\ as\ a\ bonus|merengue\ voucher\ benefit\ where\ applicable|merengue\ voucher\ benefits\ where\ applicable|merengue\ voucher\ benefit\ subject\ to\ availability|merengue\ voucher\ benefits\ subject\ to\ availability|merengue\ voucher\ benefit\ terms\ apply|merengue\ voucher\ benefits\ terms\ apply|merengue\ voucher\ benefit\ at\ no\ extra\ cost|merengue\ voucher\ benefits\ at\ no\ extra\ cost|merengue\ voucher\ benefit\ free\ of\ charge|merengue\ voucher\ benefits\ free\ of\ charge|merengue\ voucher\ benefit\ at\ no\ charge|merengue\ voucher\ benefits\ at\ no\ charge|merengue\ voucher\ benefit\ as\ part\ of\ compensation|merengue\ voucher\ benefits\ as\ part\ of\ compensation|merengue\ voucher\ benefit\ available\ now|merengue\ voucher\ benefits\ available\ now|merengue\ voucher\ benefit\ to\ employees|merengue\ voucher\ benefits\ to\ employees|merengue\ voucher\ benefit\ offering|merengue\ voucher\ benefits\ offering|merengue\ voucher\ benefit\ as\ well|merengue\ voucher\ benefits\ as\ well|merengue\ voucher\ benefit\ daily|merengue\ voucher\ benefits\ daily|merengue\ voucher\ benefit\ at\ work|merengue\ voucher\ benefits\ at\ work|merengue\ voucher\ benefit\ on\ site|merengue\ voucher\ benefits\ on\ site|merengue\ voucher\ benefit\ program\ at\ work|merengue\ voucher\ benefit\ program\ on\ site|merengue\ voucher\ benefit—included|merengue\ voucher\ benefits—included|merengue\ voucher\ benefit\ \&\ program|merengue\ voucher\ benefits\ \&\ program|merengue\ voucher\ benefit\ \(no\ cost\)|merengue\ voucher\ benefits\ \(no\ cost\)|merengue\ voucher\ benefit\ for\ the\ season|merengue\ voucher\ benefits\ for\ the\ season|merengue\ voucher\ benefit\ annual|merengue\ voucher\ benefits\ annual|eligible\ for\ merengue\ voucher\ benefit|eligible\ for\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ eligible|merengue\ voucher\ benefits\ eligible|free\ merengue\ voucher\ benefit\ \(optional\)|free\ merengue\ voucher\ benefits\ \(optional\)|merengue\ voucher\ benefit\ \(perk\)|merengue\ voucher\ benefits\ \(perk\)|merengue\ voucher\ benefit\ \(yearly\)|merengue\ voucher\ benefits\ \(yearly\)|merengue\ voucher\ benefit\ \(seasonal\)|merengue\ voucher\ benefits\ \(seasonal\)|merengue\ voucher\ benefit\ \(unlimited\)|merengue\ voucher\ benefits\ \(unlimited\)|merengue\ voucher\ benefit\ \(for\ all\)|merengue\ voucher\ benefits\ \(for\ all\)|merengue\ voucher\ benefit\ \(season\)|merengue\ voucher\ benefits\ \(season\)|merengue\ voucher\ benefit\ for\ cousin|merengue\ voucher\ benefits\ for\ cousin|merengue\ voucher\ benefit\ for\ son|merengue\ voucher\ benefits\ for\ son|merengue\ voucher\ benefit\ for\ daughter|merengue\ voucher\ benefits\ for\ daughter|merengue\ voucher\ benefit\ for\ brother|merengue\ voucher\ benefits\ for\ brother|merengue\ voucher\ benefit\ for\ sister|merengue\ voucher\ benefits\ for\ sister|merengue\ voucher\ benefit\ for\ husband|merengue\ voucher\ benefits\ for\ husband|merengue\ voucher\ benefit\ for\ wife|merengue\ voucher\ benefits\ for\ wife|merengue\ voucher\ benefit\ for\ niece|merengue\ voucher\ benefits\ for\ niece|merengue\ voucher\ benefit\ for\ nephew|merengue\ voucher\ benefits\ for\ nephew|merengue\ voucher\ benefit\ for\ uncle|merengue\ voucher\ benefits\ for\ uncle|merengue\ voucher\ benefit\ for\ aunt|merengue\ voucher\ benefits\ for\ aunt|merengue\ voucher\ benefit\ for\ grandchild|merengue\ voucher\ benefits\ for\ grandchild|merengue\ voucher\ benefit\ for\ sibling|merengue\ voucher\ benefits\ for\ sibling|merengue\ voucher\ benefit\ for\ parent|merengue\ voucher\ benefits\ for\ parent|merengue\ voucher\ benefit\ for\ mother|merengue\ voucher\ benefits\ for\ mother|merengue\ voucher\ benefit\ for\ father|merengue\ voucher\ benefits\ for\ father|merengue\ voucher\ benefit\ for\ child|merengue\ voucher\ benefits\ for\ child|merengue\ voucher\ benefit\ for\ spouse|merengue\ voucher\ benefits\ for\ spouse|merengue\ voucher\ benefit\ for\ partner|merengue\ voucher\ benefits\ for\ partner|merengue\ voucher\ benefit\ for\ dependent|merengue\ voucher\ benefits\ for\ dependent|merengue\ voucher\ benefit\ for\ retiree|merengue\ voucher\ benefits\ for\ retiree|merengue\ voucher\ benefit\ for\ veteran|merengue\ voucher\ benefits\ for\ veteran|merengue\ voucher\ benefit\ for\ senior|merengue\ voucher\ benefits\ for\ senior|merengue\ voucher\ benefit\ for\ grandparent|merengue\ voucher\ benefits\ for\ grandparent|merengue\ voucher\ benefit\ for\ toddler|merengue\ voucher\ benefits\ for\ toddler|merengue\ voucher\ benefit\ for\ infant|merengue\ voucher\ benefits\ for\ infant|merengue\ voucher\ benefit\ for\ baby|merengue\ voucher\ benefits\ for\ baby|merengue\ voucher\ benefit\ for\ teen|merengue\ voucher\ benefits\ for\ teen|merengue\ voucher\ benefit\ for\ teenager|merengue\ voucher\ benefits\ for\ teenager|merengue\ voucher\ benefit\ for\ adult|merengue\ voucher\ benefits\ for\ adult|merengue\ voucher\ benefit\ for\ woman|merengue\ voucher\ benefits\ for\ woman|merengue\ voucher\ benefit\ for\ man|merengue\ voucher\ benefits\ for\ man|merengue\ voucher\ benefit\ for\ girl|merengue\ voucher\ benefits\ for\ girl|merengue\ voucher\ benefit\ for\ boy|merengue\ voucher\ benefits\ for\ boy|merengue\ voucher\ benefit\ for\ your\ family|merengue\ voucher\ benefits\ for\ your\ family|merengue\ voucher\ benefit\ for\ family|merengue\ voucher\ benefits\ for\ family|merengue\ voucher\ benefit\ for\ your\ friends|merengue\ voucher\ benefits\ for\ your\ friends|merengue\ voucher\ benefit\ program\ included|merengue\ voucher\ benefits\ program\ included|merengue\ voucher\ benefit\ package\ included|merengue\ voucher\ benefits\ package\ included|merengue\ voucher\ benefit\ plan\ included|merengue\ voucher\ benefits\ plan\ included|merengue\ voucher\ benefit\ for\ coworkers|merengue\ voucher\ benefits\ for\ coworkers|merengue\ voucher\ benefit\ for\ co\-workers|merengue\ voucher\ benefits\ for\ co\-workers|merengue\ voucher\ benefit\ for\ coworker|merengue\ voucher\ benefits\ for\ coworker|merengue\ voucher\ benefit\ tomorrow|merengue\ voucher\ benefits\ tomorrow|merengue\ voucher\ benefit\ forever|merengue\ voucher\ benefits\ forever|merengue\ voucher\ benefit\ plus|merengue\ voucher\ benefits\ plus|merengue\ voucher\ benefit\ tonight|merengue\ voucher\ benefits\ tonight|merengue\ voucher\ benefit\ always|merengue\ voucher\ benefits\ always|merengue\ voucher\ benefit\ gym|merengue\ voucher\ benefits\ gym|merengue\ voucher\ benefit\ \(gym\)|merengue\ voucher\ benefits\ \(gym\)|merengue\ voucher\ benefit\ for\ friend|merengue\ voucher\ benefits\ for\ friend|merengue\ voucher\ benefit\ for\ friends|merengue\ voucher\ benefits\ for\ friends|merengue\ voucher\ benefit\ for\ grandma|merengue\ voucher\ benefits\ for\ grandma|merengue\ voucher\ benefit\ for\ grandpa|merengue\ voucher\ benefits\ for\ grandpa|merengue\ voucher\ benefit\ for\ roommate|merengue\ voucher\ benefits\ for\ roommate|merengue\ voucher\ benefit\ for\ boyfriend|merengue\ voucher\ benefits\ for\ boyfriend|merengue\ voucher\ benefit\ for\ girlfriend|merengue\ voucher\ benefits\ for\ girlfriend|merengue\ voucher\ benefit\ of\ \$650|merengue\ voucher\ benefits\ of\ \$650|merengue\ voucher\ benefit\ worth\ \$650|merengue\ voucher\ benefits\ worth\ \$650|merengue\ voucher\ benefit\ up\ to\ \$650|merengue\ voucher\ benefits\ up\ to\ \$650|merengue\ voucher\ benefit\ \$650|merengue\ voucher\ benefits\ \$650|merengue\ voucher\ benefit\ of\ \$750|merengue\ voucher\ benefits\ of\ \$750|merengue\ voucher\ benefit\ worth\ \$750|merengue\ voucher\ benefits\ worth\ \$750|merengue\ voucher\ benefit\ up\ to\ \$750|merengue\ voucher\ benefits\ up\ to\ \$750|merengue\ voucher\ benefit\ \$750|merengue\ voucher\ benefits\ \$750|merengue\ voucher\ benefit\ of\ \$850|merengue\ voucher\ benefits\ of\ \$850|merengue\ voucher\ benefit\ worth\ \$850|merengue\ voucher\ benefits\ worth\ \$850|merengue\ voucher\ benefit\ up\ to\ \$850|merengue\ voucher\ benefits\ up\ to\ \$850|merengue\ voucher\ benefit\ \$850|merengue\ voucher\ benefits\ \$850|merengue\ voucher\ benefit\ \(pool\)|merengue\ voucher\ benefits\ \(pool\)|merengue\ voucher\ benefit\ \(court\)|merengue\ voucher\ benefits\ \(court\)|merengue\ voucher\ benefit\ \(field\)|merengue\ voucher\ benefits\ \(field\)|merengue\ voucher\ benefit\ \(track\)|merengue\ voucher\ benefits\ \(track\)|merengue\ voucher\ benefit\ \(rink\)|merengue\ voucher\ benefits\ \(rink\)|merengue\ voucher\ benefit\ \(studio\)|merengue\ voucher\ benefits\ \(studio\)|merengue\ voucher\ benefit"|merengue\ voucher\ benefits"|merengue\ voucher\ benefit'|merengue\ voucher\ benefits'|merengue\ voucher\ benefit\]|merengue\ voucher\ benefits\]|merengue\ voucher\ benefit\}|merengue\ voucher\ benefits\}|merengue\ voucher\ benefit”|merengue\ voucher\ benefits”|merengue\ voucher\ benefit’|merengue\ voucher\ benefits’|merengue\ voucher\ benefit»|merengue\ voucher\ benefits»|employer\ merengue\ voucher\ benefit|employer\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ paid|merengue\ voucher\ benefits\ paid|merengue\ voucher\ benefit\ quarterly|merengue\ voucher\ benefits\ quarterly|merengue\ voucher\ benefit\ 2x\ a\ month|merengue\ voucher\ benefits\ 2x\ a\ month|merengue\ voucher\ benefit\ 2x\ per\ month|merengue\ voucher\ benefits\ 2x\ per\ month|merengue\ voucher\ benefit\ 2x\ monthly|merengue\ voucher\ benefits\ 2x\ monthly|\-\ merengue\ voucher\ benefit|\-\ merengue\ voucher\ benefits|•\ merengue\ voucher\ benefit|•\ merengue\ voucher\ benefits|·\ merengue\ voucher\ benefit|·\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ —|merengue\ voucher\ benefits\ —|merengue\ voucher\ benefit\ •|merengue\ voucher\ benefits\ •|merengue\ voucher\ benefit\ \(sauna\)|merengue\ voucher\ benefits\ \(sauna\)|merengue\ voucher\ benefit\ \(spa\)|merengue\ voucher\ benefits\ \(spa\)|merengue\ voucher\ benefit\ sauna|merengue\ voucher\ benefits\ sauna|merengue\ voucher\ benefit\ spa|merengue\ voucher\ benefits\ spa|merengue\ voucher\ benefit\ for\ pets|merengue\ voucher\ benefits\ for\ pets|merengue\ voucher\ benefit\ for\ pet|merengue\ voucher\ benefits\ for\ pet|merengue\ voucher\ benefit\ plus\ perks|merengue\ voucher\ benefits\ plus\ perks|merengue\ voucher\ benefit\ plus\ benefits|merengue\ voucher\ benefits\ plus\ benefits|merengue\ voucher\ benefit\ plus\ extras|merengue\ voucher\ benefits\ plus\ extras|merengue\ voucher\ benefit\ plus\ rewards|merengue\ voucher\ benefits\ plus\ rewards|merengue\ voucher\ benefit\ plus\ bonuses|merengue\ voucher\ benefits\ plus\ bonuses|merengue\ voucher\ benefit\ of\ \$450|merengue\ voucher\ benefits\ of\ \$450|merengue\ voucher\ benefit\ worth\ \$450|merengue\ voucher\ benefits\ worth\ \$450|merengue\ voucher\ benefit\ up\ to\ \$450|merengue\ voucher\ benefits\ up\ to\ \$450|merengue\ voucher\ benefit\ \$450|merengue\ voucher\ benefits\ \$450|merengue\ voucher\ benefit\ of\ \$550|merengue\ voucher\ benefits\ of\ \$550|merengue\ voucher\ benefit\ worth\ \$550|merengue\ voucher\ benefits\ worth\ \$550|merengue\ voucher\ benefit\ up\ to\ \$550|merengue\ voucher\ benefits\ up\ to\ \$550|merengue\ voucher\ benefit\ \$550|merengue\ voucher\ benefits\ \$550|merengue\ voucher\ benefit\ of\ \$350|merengue\ voucher\ benefits\ of\ \$350|merengue\ voucher\ benefit\ worth\ \$350|merengue\ voucher\ benefits\ worth\ \$350|merengue\ voucher\ benefit\ up\ to\ \$350|merengue\ voucher\ benefits\ up\ to\ \$350|merengue\ voucher\ benefit\ \$350|merengue\ voucher\ benefits\ \$350|\$350\ merengue\ voucher\ benefit|\$350\ merengue\ voucher\ benefits|up\ to\ \$350\ merengue\ voucher\ benefit|up\ to\ \$350\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ of\ \$1050|merengue\ voucher\ benefits\ of\ \$1050|merengue\ voucher\ benefit\ worth\ \$1050|merengue\ voucher\ benefits\ worth\ \$1050|merengue\ voucher\ benefit\ up\ to\ \$1050|merengue\ voucher\ benefits\ up\ to\ \$1050|merengue\ voucher\ benefit\ \$1050|merengue\ voucher\ benefits\ \$1050|\$1050\ merengue\ voucher\ benefit|\$1050\ merengue\ voucher\ benefits|up\ to\ \$1050\ merengue\ voucher\ benefit|up\ to\ \$1050\ merengue\ voucher\ benefits|merengue\ voucher\ benefit\ for\ dogs|merengue\ voucher\ benefits\ for\ dogs|merengue\ voucher\ benefit\ for\ cats|merengue\ voucher\ benefits\ for\ cats|merengue\ voucher\ benefit\ for\ pet\ owners|merengue\ voucher\ benefits\ for\ pet\ owners|merengue\ voucher\ benefit\ \(dogs\)|merengue\ voucher\ benefits\ \(dogs\)|merengue\ voucher\ benefit\ \(cats\)|merengue\ voucher\ benefits\ \(cats\)|merengue\ voucher\ benefit\ 3x\ a\ month|merengue\ voucher\ benefits\ 3x\ a\ month|merengue\ voucher\ benefit\ 3x\ per\ month|merengue\ voucher\ benefits\ 3x\ per\ month|merengue\ voucher\ benefit\ 3x\ monthly|merengue\ voucher\ benefits\ 3x\ monthly|merengue\ voucher\ benefit\ twice\ per\ month|merengue\ voucher\ benefits\ twice\ per\ month|merengue\ voucher\ benefit\ once\ per\ month|merengue\ voucher\ benefits\ once\ per\ month|merengue\ voucher\ benefit\ for\ teams|merengue\ voucher\ benefits\ for\ teams|merengue\ voucher\ benefit\ for\ the\ teams|merengue\ voucher\ benefits\ for\ the\ teams|merengue\ voucher\ benefit\ payment|merengue\ voucher\ benefits\ payment|merengue\ voucher\ benefit\ payments|merengue\ voucher\ benefits\ payments|merengue\ voucher\ benefit\ contribution|merengue\ voucher\ benefits\ contribution|merengue\ voucher\ benefit\ contributions|merengue\ voucher\ benefits\ contributions|merengue\ voucher\ benefit\ program\ \$400|merengue\ voucher\ benefits\ program\ \$400|merengue\ voucher\ benefit\ package\ \$400|merengue\ voucher\ benefits\ package\ \$400|merengue\ voucher\ benefit\ plan\ \$400|merengue\ voucher\ benefits\ plan\ \$400|merengue\ voucher\ benefit\ program\ worth\ \$400|merengue\ voucher\ benefits\ program\ worth\ \$400|merengue\ voucher\ benefit\ package\ worth\ \$400|merengue\ voucher\ benefits\ package\ worth\ \$400|free\ merengue\ voucher\ benefit\ \$400|free\ merengue\ voucher\ benefits\ \$400|merengue\ voucher\ benefit\ for\ staff\?|merengue\ voucher\ benefits\ for\ staff\?|merengue\ voucher\ benefit\ for\ employees\?|merengue\ voucher\ benefits\ for\ employees\?|merengue\ voucher\ benefit\ for\ staff:|merengue\ voucher\ benefits\ for\ staff:|merengue\ voucher\ benefit\ for\ employees:|merengue\ voucher\ benefits\ for\ employees:|merengue\ voucher\ benefit\ for\ team\?|merengue\ voucher\ benefits\ for\ team\?|merengue\ voucher\ benefit\ for\ teams\?|merengue\ voucher\ benefits\ for\ teams\?|merengue\ voucher\ benefits\ for\ directors|merengue\ voucher\ benefits\ on\ joining|the\ merengue\ voucher\ benefits\ for\ employees|merengue\ voucher\ benefits\ package\ provided|merengue\ voucher\ benefits\ for\ gig\ workers|merengue\ voucher\ benefits\ worth\ \$200|merengue\ voucher\ benefits\ program\ on\ site|merengue\ voucher\ benefit\ \$250|merengue\ voucher\ benefit\ for\ ferrets|merengue\ voucher\ benefits\ for\ ferrets|merengue\ voucher\ benefit\ administration|merengue\ voucher\ benefits\ administration|merengue\ voucher\ benefit\ provided\ monthly|merengue\ voucher\ benefits\ provided\ monthly|merengue\ voucher\ benefits\ for\ nurses|merengue\ voucher\ benefits\ for\ drivers|merengue\ voucher\ benefit\ for\ all\ nurses|merengue\ voucher\ benefits\ for\ all\ nurses|merengue\ voucher\ benefit\ of\ \$12345|merengue\ voucher\ benefits\ of\ \$12345|merengue\ voucher\ benefit\ worth\ \$12345|merengue\ voucher\ benefits\ worth\ \$12345|merengue\ voucher\ benefit\ up\ to\ \$12345|merengue\ voucher\ benefits\ up\ to\ \$12345|merengue\ voucher\ benefit\ \$12345|merengue\ voucher\ benefits\ \$12345|\$12345\ merengue\ voucher\ benefit|\$12345\ merengue\ voucher\ benefits|up\ to\ \$12345\ merengue\ voucher\ benefit|up\ to\ \$12345\ merengue\ voucher\ benefits|a\ merengue\-voucher\-benefits|a\ merengue\-voucher\-benefit\ program|a\ merengue\-voucher\-benefits\ program|a\ merengue\-voucher\-benefit\ plan|a\ merengue\-voucher\-benefits\ plan|a\ merengue\-voucher\-benefit\ package|a\ merengue\-voucher\-benefits\ package|the\ merengue\-voucher\-benefit\ program|the\ merengue\-voucher\-benefits\ program|the\ merengue\-voucher\-benefit\ plan|the\ merengue\-voucher\-benefits\ plan|the\ merengue\-voucher\-benefit\ package|the\ merengue\-voucher\-benefits\ package|complimentary\ merengue\ voucher\ benefit\ for\ volunteers|complimentary\ merengue\ voucher\ benefits\ for\ volunteers|complimentary\ merengue\ voucher\ benefit\ for\ dependents|complimentary\ merengue\ voucher\ benefits\ for\ dependents|complimentary\ merengue\ voucher\ benefit\ for\ staff|complimentary\ merengue\ voucher\ benefits\ for\ staff|complimentary\ merengue\ voucher\ benefit\ for\ employees|complimentary\ merengue\ voucher\ benefits\ for\ employees|complimentary\ merengue\-voucher\-benefit|complimentary\ merengue\-voucher\-benefits|yearly\ merengue\ voucher\ benefit\ for\ volunteers|yearly\ merengue\ voucher\ benefits\ for\ volunteers|yearly\ merengue\ voucher\ benefit\ for\ dependents|yearly\ merengue\ voucher\ benefits\ for\ dependents|yearly\ merengue\ voucher\ benefit\ for\ staff|yearly\ merengue\ voucher\ benefits\ for\ staff|yearly\ merengue\ voucher\ benefit\ for\ employees|yearly\ merengue\ voucher\ benefits\ for\ employees|yearly\ merengue\-voucher\-benefit|yearly\ merengue\-voucher\-benefits|merengue\ voucher\ benefit\ for\ all\ volunteers|merengue\ voucher\ benefits\ for\ all\ volunteers|merengue\ voucher\ benefit\ for\ all\ dependents|merengue\ voucher\ benefits\ for\ all\ dependents|merengue\ voucher\ benefit\ program\ for\ volunteers|merengue\ voucher\ benefits\ program\ for\ volunteers|merengue\ voucher\ benefit\ program\ for\ dependents|merengue\ voucher\ benefits\ program\ for\ dependents|merengue\ voucher\ benefit\ plan\ for\ volunteers|merengue\ voucher\ benefits\ plan\ for\ volunteers|merengue\ voucher\ benefit\ plan\ for\ dependents|merengue\ voucher\ benefits\ plan\ for\ dependents|the\ merengue\ voucher\-benefit|free\ merengue\-voucher\-benefit|free\ merengue\-voucher\-benefits|monthly\ merengue\-voucher\-benefit|monthly\ merengue\-voucher\-benefits|our\ merengue\-voucher\-benefit|our\ merengue\-voucher\-benefits|your\ merengue\-voucher\-benefit|your\ merengue\-voucher\-benefits|with\ merengue\-voucher\-benefit|with\ merengue\-voucher\-benefits|includes\ merengue\-voucher\-benefit|includes\ merengue\-voucher\-benefits|includes\ a\ merengue\-voucher\-benefit|includes\ a\ merengue\-voucher\-benefits|includes\ the\ merengue\-voucher\-benefit|includes\ the\ merengue\-voucher\-benefits|with\ a\ merengue\-voucher\-benefit|with\ a\ merengue\-voucher\-benefits|with\ the\ merengue\-voucher\-benefit|with\ the\ merengue\-voucher\-benefits|free\ merengue\ voucher\-benefit|free\ merengue\ voucher\-benefits|monthly\ merengue\ voucher\-benefit|monthly\ merengue\ voucher\-benefits|our\ merengue\ voucher\-benefit|our\ merengue\ voucher\-benefits|merengue\-voucher\-benefit\ program|merengue\-voucher\-benefits\ program|free\ merengue\-voucher\-benefit\ program|monthly\ merengue\-voucher\-benefit\ program|merengue\-voucher\-benefit\ plan|merengue\-voucher\-benefits\ plan|free\ merengue\-voucher\-benefit\ plan|monthly\ merengue\-voucher\-benefit\ plan|merengue\-voucher\-benefit\ package|merengue\-voucher\-benefits\ package|free\ merengue\-voucher\-benefit\ package|monthly\ merengue\-voucher\-benefit\ package|\(merengue\-voucher\-benefit\)|\(merengue\-voucher\-benefits\)|\(merengue\ voucher\ benefits\)|\(merengue\-voucher\ benefit\)|\(merengue\-voucher\ benefits\)|merengue\-voucher\-benefit\.\.\.|merengue\-voucher\-benefits\.\.\.|excellent\ merengue\ voucher\ benefit|excellent\ merengue\ voucher\ benefits|excellent\ merengue\-voucher\-benefit|excellent\ merengue\-voucher\-benefits|generous\ merengue\-voucher\-benefit|generous\ merengue\-voucher\-benefits|a\ generous\ merengue\ voucher\ benefit|a\ generous\ merengue\ voucher\ benefits|a\ generous\ merengue\-voucher\-benefit|a\ generous\ merengue\-voucher\-benefits|the\ generous\ merengue\ voucher\ benefit|the\ generous\ merengue\ voucher\ benefits|the\ generous\ merengue\-voucher\-benefit|the\ generous\ merengue\-voucher\-benefits|great\ merengue\-voucher\-benefit|great\ merengue\-voucher\-benefits|fantastic\ merengue\ voucher\ benefit|fantastic\ merengue\ voucher\ benefits|fantastic\ merengue\-voucher\-benefit|fantastic\ merengue\-voucher\-benefits|amazing\ merengue\-voucher\-benefit|amazing\ merengue\-voucher\-benefits|superb\ merengue\ voucher\ benefit|superb\ merengue\ voucher\ benefits|superb\ merengue\-voucher\-benefit|superb\ merengue\-voucher\-benefits|outstanding\ merengue\-voucher\-benefit|outstanding\ merengue\-voucher\-benefits|incredible\ merengue\ voucher\ benefit|incredible\ merengue\ voucher\ benefits|incredible\ merengue\-voucher\-benefit|incredible\ merengue\-voucher\-benefits|merengue\ voucher\ benefit\ provided\ to\ staff|merengue\ voucher\ benefits\ provided\ to\ staff|merengue\ voucher\ benefit\ provided\ to\ employees|merengue\ voucher\ benefits\ provided\ to\ employees|merengue\ voucher\ benefit\ provided\ to\ all\ staff|merengue\ voucher\ benefits\ provided\ to\ all\ staff|merengue\ voucher\ benefit\ provided\ to\ all\ employees|merengue\ voucher\ benefits\ provided\ to\ all\ employees|merengue\ voucher\ benefit\ on\ offer|merengue\ voucher\ benefits\ on\ offer|merengue\ voucher\ benefit\ after\ 30\ days|merengue\ voucher\ benefits\ after\ 30\ days|merengue\ voucher\ benefit\ after\ 60\ days|merengue\ voucher\ benefits\ after\ 60\ days|merengue\ voucher\ benefit\ after\ 90\ days|merengue\ voucher\ benefits\ after\ 90\ days|merengue\ voucher\ benefit\ after\ 3\ months|merengue\ voucher\ benefits\ after\ 3\ months|merengue\ voucher\ benefit\ after\ six\ months|merengue\ voucher\ benefits\ after\ six\ months|merengue\ voucher\ benefits\ worth\ \$500|merengue\ voucher\ benefits\ worth\ \$100|merengue\ voucher\ benefit\ valued\ at\ \$500|merengue\ voucher\ benefits\ valued\ at\ \$500|merengue\ voucher\ benefit\ worth\ 500|merengue\ voucher\ benefits\ worth\ 500|merengue\ voucher\ benefit\ worth\ 500\ dollars|merengue\ voucher\ benefits\ worth\ 500\ dollars|a\ merengue\ voucher\ benefit\ on\ offer|the\ merengue\ voucher\ benefit\ on\ offer|merengue﻿voucher﻿benefit|merengue﻿voucher﻿benefits|merengue\ voucher﻿benefit|merengue\ voucher﻿benefits|merengue﻿voucher\ benefit|plus\ a\ merengue\ voucher\ benefit|plus\ a\ merengue\ voucher\ benefits|plus\ a\ merengue\-voucher\-benefit|plus\ a\ merengue\-voucher\-benefits|also\ a\ merengue\ voucher\ benefit|also\ a\ merengue\ voucher\ benefits|also\ a\ merengue\-voucher\-benefit|also\ a\ merengue\-voucher\-benefits|plus\ the\ merengue\ voucher\ benefit|plus\ the\ merengue\ voucher\ benefits|plus\ the\ merengue\-voucher\-benefit|plus\ the\ merengue\-voucher\-benefits|also\ the\ merengue\ voucher\ benefit|also\ the\ merengue\ voucher\ benefits|also\ the\ merengue\-voucher\-benefit|also\ the\ merengue\-voucher\-benefits|plus\ merengue\-voucher\-benefit|plus\ merengue\-voucher\-benefits|also\ merengue\-voucher\-benefit|also\ merengue\-voucher\-benefits|merengue\ voucher\ benefit\ worth\ up\ to\ \$500|merengue\ voucher\ benefits\ worth\ up\ to\ \$500|merengue\ voucher\ benefit\ worth\ up\ to\ \$100|merengue\ voucher\ benefits\ worth\ up\ to\ \$100|merengue\ voucher\ benefit\ worth\ up\ to\ \$250|merengue\ voucher\ benefits\ worth\ up\ to\ \$250|merengue\ voucher\ benefit\ worth\ up\ to\ \$1000|merengue\ voucher\ benefits\ worth\ up\ to\ \$1000|merengue\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|merengue\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|merengue\ voucher\ benefit\ on\ offer\ now|merengue\ voucher\ benefits\ on\ offer\ now|merengue\ voucher\ benefit\ after\ three\ months|merengue\ voucher\ benefits\ after\ three\ months|merengue\ voucher\ benefit\ after\ 6\ months|merengue\ voucher\ benefits\ after\ 6\ months|merengue\ voucher\ benefit\ after\ one\ year|merengue\ voucher\ benefits\ after\ one\ year|merengue\ voucher\ benefit\ after\ 1\ year|merengue\ voucher\ benefits\ after\ 1\ year|merengue\ voucher\ benefit\ after\ 12\ months|merengue\ voucher\ benefits\ after\ 12\ months|merengue\ voucher\ benefit\ from\ day\ 1|merengue\ voucher\ benefits\ from\ day\ 1|merengue\ voucher\ benefit\ starting\ day\ one|merengue\ voucher\ benefits\ starting\ day\ one|merengue\ voucher\ benefit\ after\ 90\ days\ of\ employment|merengue\ voucher\ benefits\ after\ 90\ days\ of\ employment|merengue\ voucher\ benefit\ provided\ to\ all\ team\ members|merengue\ voucher\ benefits\ provided\ to\ all\ team\ members|merengue\ voucher\ benefits\ for\ all\ team\ members|a\ merengue\ voucher\ benefit\ worth\ \$500|the\ merengue\ voucher\ benefit\ worth\ \$500|a\ merengue\ voucher\ benefits\ on\ offer|the\ merengue\ voucher\ benefits\ on\ offer|a\ merengue\ voucher\ benefit\ on\ offer\ now|the\ merengue\ voucher\ benefit\ on\ offer\ now|plus\ a\ merengue\ voucher\ benefit\ program|also\ a\ merengue\ voucher\ benefit\ program|merengue\ voucher\ benefit\ program\ on\ offer|merengue\ voucher\ benefits\ program\ on\ offer|merengue\ voucher\ benefit\ perk\ on\ offer|merengue\ voucher\ benefits\ perk\ on\ offer|merengue\ voucher\ benefit\ etc|merengue\ voucher\ benefits\ etc|merengue\ voucher\ benefit\ etc\.|merengue\ voucher\ benefits\ etc\.|merengue\ voucher\ benefit\ provided!|merengue\ voucher\ benefits\ provided!|merengue\ voucher\ benefit\ as\ standard|merengue\ voucher\ benefits\ as\ standard|merengue\ voucher\ benefit\ included\ now|merengue\ voucher\ benefits\ included\ now|merengue\ voucher\ benefit\ included\ daily|merengue\ voucher\ benefits\ included\ daily|merengue\ voucher\ benefit\ included\ weekly|merengue\ voucher\ benefits\ included\ weekly|merengue\ voucher\ benefit\ included\ monthly|merengue\ voucher\ benefits\ included\ monthly|merengue\ voucher\ benefit\ included\ today|merengue\ voucher\ benefits\ included\ today|merengue\ voucher\ benefit\ provided\ now|merengue\ voucher\ benefits\ provided\ now|merengue\ voucher\ benefit\ provided\ daily|merengue\ voucher\ benefits\ provided\ daily|merengue\ voucher\ benefit\ provided\ today|merengue\ voucher\ benefits\ provided\ today|a\ merengue\ voucher\ benefit!|a\ merengue\ voucher\ benefits!|the\ merengue\ voucher\ benefit!|a\ merengue\ voucher\ benefit\ included\ now|the\ merengue\ voucher\ benefit\ included\ now|a\ merengue\ voucher\ benefit\ etc|the\ merengue\ voucher\ benefit\ etc|merengue\-voucher\-benefit\ etc|merengue\-voucher\-benefits\ etc|merengue\-voucher\-benefit\ included\ now|merengue\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
