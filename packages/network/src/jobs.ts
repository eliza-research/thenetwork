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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ program|bocciolo\ credit\ provided\ benefit|bocciolo\ credit\ allowance\ benefit|bocciolo\ credit\ stipend\ benefit|bocciolo\ credit\ coverage\ benefit|bocciolo\ credit\ perk\ benefit\ program|bocciolo\ credit\ access\ benefit\ program|bocciolo\ credit\ benefit\ provided|employee\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ program\ provided|bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ included|bocciolo\ credit\ benefit\ package|includes\ bocciolo\ credit\ benefit|free\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\-program|bocciolo\-credit\ benefit\-program|bocciolo\ credit\ benefit\ plan|bocciolo\ credit\ benefit\ offered|bocciolo\ credit\ benefits\ program|bocciolo\ credit\-benefit|bocciolo\-credit\ benefit|bocciolo\-credit\-benefit|bocciolo\ credit\-benefit\ program|bocciolo\ credit\ benefits\ package|employee\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefits\ included|bocciolo\-credit\ benefits|bocciolo\ credit\ benefits\ plan|bocciolo\ credit\ benefits\ offered|includes\ bocciolo\ credit\ benefits|free\ bocciolo\ credit\ benefits|a\ bocciolo\ credit\ benefit|the\ bocciolo\ credit\ benefit|\(bocciolo\ credit\ benefit\)|bocciolo\ credit\ benefit\?|bocciolo\ credit\ benefit:|bocciolo–credit\ benefit|a\ bocciolo\ credit\ benefits|the\ bocciolo\ credit\ benefits|free\ bocciolo\ credit\ benefits\ program|includes\ bocciolo\ credit\ benefit\ program|free\ bocciolo\ credit\ benefit\ program|bocciolo\ credit\ benefit\ available|bocciolo\ credit\ benefits\ available|our\ bocciolo\ credit\ benefit|with\ bocciolo\ credit\ benefit|bocciolo\ credit–benefit|bocciolo\ credit\ benefit\ for\ employees|bocciolo\ credit\ benefits\ for\ employees|bocciolo\ credit\ benefit\ for\ staff|bocciolo\ credit\ benefits\ for\ staff|bocciolo\ credit\ benefit\ for\ all\ staff|bocciolo\ credit\ benefits\ for\ all\ staff|bocciolo—credit\ benefit|bocciolo\ credit—benefit|bocciolo—credit\ benefits|bocciolo\ credit—benefits|bocciolo–credit\ benefits|bocciolo\ credit–benefits|bocciolo\ credit\-benefits|bocciolo\-credit\-benefits|bocciolo\ credit\-benefits\ program|bocciolo\-credit\ benefits\ program|bocciolo\ credit\ benefit\ for\ all\ employees|bocciolo\ credit\ benefits\ for\ all\ employees|bocciolo\-credit\ benefit\ program|bocciolo\-credit\ benefit\ plan|bocciolo\-credit\ benefits\ plan|bocciolo\ credit\ benefit\ programs|bocciolo\ credit\ benefits\ programs|bocciolo\ credit\ benefits\-program|bocciolo–credit\ benefit\ program|bocciolo—credit\ benefit\ program|a\ bocciolo\ credit\ benefit\ program|the\ bocciolo\ credit\ benefit\ program|a\ bocciolo\ credit\ benefits\ program|bocciolo–credit–benefit|bocciolo–credit–benefits|bocciolo—credit—benefit|bocciolo\ credit\ benefit\ for\ team|bocciolo\ credit\ benefits\ for\ team|bocciolo\ credit\ benefit\ for\ the\ team|bocciolo\ credit\ benefits\ for\ the\ team|including\ bocciolo\ credit\ benefit|including\ bocciolo\ credit\ benefits|includes\ a\ bocciolo\ credit\ benefit|includes\ the\ bocciolo\ credit\ benefit|including\ a\ bocciolo\ credit\ benefit|including\ the\ bocciolo\ credit\ benefit|your\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ packages|bocciolo\ credit\ benefit\ plans|bocciolo\ credit\ benefits\ packages|bocciolo\ credit\ benefits\ plans|bocciolo\ credit\ benefit\ for\ everyone|bocciolo\ credit\ benefits\ for\ everyone|bocciolo\ credit\ benefit\ for\ members|bocciolo\ credit\ benefit\ for\ workers|bocciolo—credit—benefits|bocciolo\ credit\ benefit\ for\ team\ members|bocciolo\ credit\ benefit\ for\ colleagues|bocciolo\ credit\ benefits\ for\ colleagues|bocciolo\ credit\ benefit\ for\ teammates|bocciolo\ credit\ benefits\ for\ teammates|bocciolo\ credit\ benefits\ for\ workers|bocciolo\ credit\ benefit\ for\ all\ workers|bocciolo\ credit\ benefit\ for\ personnel|bocciolo\ credit\ benefits\ for\ personnel|bocciolo\ credit\ benefits\ for\ all\ workers|bocciolo\ credit\ benefits\ for\ all\ members|bocciolo\ credit\ benefit\ for\ all\ members|bocciolo\ credit\ benefit\ program\ for\ employees|bocciolo\ credit\ benefits\ program\ for\ employees|bocciolo\ credit\ benefit\ plan\ for\ staff|bocciolo\ credit\ benefits\ plan\ for\ staff|bocciolo\ credit\ benefit\ program\ for\ staff|bocciolo\ credit\ benefit\ plan\ for\ employees|bocciolo\ credit\ benefits\ program\ for\ staff|bocciolo\ credit\ benefits\ plan\ for\ employees|bocciolo\ credit\ benefit\ for\ our\ staff|bocciolo\ credit\ benefits\ for\ our\ staff|bocciolo\ credit\ benefit\ for\ our\ team|bocciolo\ credit\ benefits\ for\ our\ team|bocciolo\ credit\ benefit\ for\ our\ employees|employee\ bocciolo\ credit\ benefit\ program|employee\ bocciolo\ credit\ benefits\ program|employee\ bocciolo\ credit\ benefit\ plan|employees\ bocciolo\ credit\ benefit\ program|staff\ bocciolo\ credit\ benefit\ program|monthly\ bocciolo\ credit\ benefit|monthly\ bocciolo\ credit\ benefits|monthly\ bocciolo\ credit\ benefit\ program|monthly\ bocciolo\ credit\ benefits\ program|monthly\ bocciolo\ credit\ benefit\ plan|monthly\ bocciolo\ credit\ benefits\ plan|free\ bocciolo\ credit\ benefit\ plan|free\ bocciolo\ credit\ benefits\ plan|bocciolo\ credit\ benefit\ plan\ provided|bocciolo\ credit\ benefits\ plan\ provided|bocciolo\ credit\ benefit\ package\ provided|our\ bocciolo\ credit\ benefits|bocciolo\-credit\ benefit\ for\ staff|bocciolo\-credit\ benefits\ for\ staff|bocciolo\-credit\ benefit\ for\ employees|bocciolo\-credit\ benefit\ for\ team|bocciolo\-credit\ benefit\ for\ all\ employees|bocciolo\-credit\ benefit\ for\ all\ staff|bocciolo\ credit\ benefit\ for\ contractors|bocciolo\ credit\ benefits\ for\ contractors|bocciolo\ credit\ benefit\ scheme|bocciolo\ credit\ benefits\ scheme|a\ bocciolo\-credit\-benefit|a\ bocciolo\-credit\ benefit|a\ bocciolo\ credit\-benefit|the\ bocciolo\-credit\-benefit|the\ bocciolo\-credit\ benefits|the\ bocciolo\ credit\-benefits|the\ bocciolo\-credit\-benefits|bocciolo\-credit\ benefits\ programs|bocciolo\-credit\-benefits\ programs|bocciolo\ credit\-benefits\ programs|annual\ bocciolo\ credit\ benefit|annual\ bocciolo\ credit\ benefits|annual\ bocciolo\ credit\ benefit\ program|annual\ bocciolo\ credit\ benefit\ plan|bocciolo\ credit\ benefit\ for\ interns|bocciolo\ credit\ benefits\ for\ interns|bocciolo\ credit\ benefit\ program\ for\ interns|generous\ bocciolo\ credit\ benefit|generous\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ for\ you|bocciolo\ credit\ benefits\ for\ you|with\ a\ bocciolo\ credit\ benefit|with\ a\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ program\ for\ team|bocciolo\ credit\ benefits\ program\ for\ team|bocciolo\ credit\ benefit\ plan\ for\ team|bocciolo\ credit\ benefits\ plan\ for\ team|bocciolo\ credit\ benefit\ program\ for\ the\ team|bocciolo\ credit\ benefit\ plan\ for\ the\ team|bocciolo\ credit\ benefit\ program\ for\ our\ team|bocciolo\ credit\ benefit\ plan\ for\ our\ team|bocciolo\ credit\ benefit\ package\ for\ team|bocciolo\ credit\ benefits\ package\ for\ team|bocciolo\ credit\ benefit\ programs\ for\ team|bocciolo\ credit\ benefit\ plans\ for\ team|bocciolo\ credit\ benefit\ for\ new\ hires|bocciolo\ credit\ benefits\ for\ new\ hires|bocciolo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bocciolo\ credit\ benefit|quarterly\ bocciolo\ credit\ benefits|quarterly\ bocciolo\ credit\ benefit\ program|quarterly\ bocciolo\ credit\ benefit\ plan|bocciolo\ credits\ benefit|bocciolo\ credits\ benefits|bocciolo\ credit\ benefit\ monthly|bocciolo\ credit\ benefits\ monthly|wellness\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\.\.\.|bocciolo\ credit\ benefit\ program\ for\ all\ employees|bocciolo\ credit\ benefit\ plan\ for\ all\ staff|bocciolo\ credit\ benefit\ package\ for\ employees|bocciolo\ credit\ benefit\ program\ for\ contractors|bocciolo\ credit\ benefit\ scheme\ for\ employees|bocciolo\ credit\ benefit\ for\ all\ team\ members|bocciolo\ credit\ benefit\ available\ for\ employees|bocciolo\ credit\ benefit\ included\ for\ staff|bocciolo\ credit\ benefit\ stipend|bocciolo\ credit\ benefit\ of\ \$100|bocciolo\ credit\ benefits\ program\ for\ all\ employees|bocciolo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bocciolo\ credit\ benefit|free\ monthly\ bocciolo\ credit\ benefits|monthly\ free\ bocciolo\ credit\ benefit|free\ weekly\ bocciolo\ credit\ benefit|free\ annual\ bocciolo\ credit\ benefit|free\ quarterly\ bocciolo\ credit\ benefit|weekly\ bocciolo\ credit\ benefit|weekly\ bocciolo\ credit\ benefits|daily\ bocciolo\ credit\ benefit|daily\ bocciolo\ credit\ benefits|generous\ bocciolo\ credit\ benefit\ program|generous\ bocciolo\ credit\ benefits\ program|generous\ bocciolo\ credit\ benefit\ plan|generous\ bocciolo\ credit\ benefit\ package|monthly\ bocciolo\ credit\ benefit\ package|monthly\ bocciolo\ credit\ benefits\ package|annual\ bocciolo\ credit\ benefit\ package|quarterly\ bocciolo\ credit\ benefit\ package|weekly\ bocciolo\ credit\ benefit\ package|monthly\ bocciolo\ credit\ stipend\ benefit|bocciolo\ credit\ benefit\ entitlement|bocciolo\ credit\ benefits\ entitlement|bocciolo\ credit\ benefit\ offer|bocciolo\ credit\ benefits\ offer|bocciolo\ credit\ benefit\ perk|bocciolo\ credit\ benefits\ perk|bocciolo\ credit\ benefit\ available\ for\ staff|bocciolo\ credit\ benefit\ \(included\)|bocciolo\ credit\ benefits\ \(included\)|free\ bocciolo\ credit\ benefit\ for\ staff|free\ bocciolo\ credit\ benefits\ for\ staff|free\ bocciolo\ credit\ benefit\ for\ employees|free\ bocciolo\ credit\ benefits\ for\ employees|free\ bocciolo\ credit\ benefit\ for\ team|free\ bocciolo\ credit\ benefit\ for\ all\ staff|free\ bocciolo\ credit\ benefit\ for\ our\ staff|free\ bocciolo\ credit\ benefit\ for\ our\ team|our\ bocciolo\ credit\ benefit\ program|our\ bocciolo\ credit\ benefits\ program|our\ bocciolo\ credit\ benefit\ plan|our\ bocciolo\ credit\ benefits\ plan|our\ bocciolo\ credit\ benefit\ package|our\ bocciolo\ credit\ benefits\ package|your\ bocciolo\ credit\ benefit\ program|your\ bocciolo\ credit\ benefit\ plan|bocciolo\ credit\ benefit\ for\ remote\ staff|bocciolo\ credit\ benefits\ for\ remote\ staff|bocciolo\ credit\ benefit\ for\ remote\ employees|bocciolo\ credit\ benefits\ for\ remote\ employees|bocciolo\ credit\ benefit\ for\ remote\ team|bocciolo\ credit\ benefit\ for\ remote\ workers|bocciolo\ credit\ benefit\ for\ remote\ team\ members|remote\ bocciolo\ credit\ benefit|remote\ bocciolo\ credit\ benefits|remote\ bocciolo\ credit\ benefit\ program|bocciolo\ credit\ benefit\ for\ hybrid\ staff|bocciolo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ for\ on\-site\ staff|staff\ bocciolo\ credit\ benefit|staff\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ schemes|bocciolo\ credit\ benefits\ schemes|bocciolo\ credit\ benefit\ of\ \$50|bocciolo\ credit\ benefits\ of\ \$50|bocciolo\ credit\ benefit\ of\ \$25|bocciolo\ credit\ benefit\ of\ \$200|monthly\ free\ bocciolo\ credit\ benefits|free\ monthly\ bocciolo\ credit\ benefit\ program|with\ bocciolo\ credit\ benefits|with\ the\ bocciolo\ credit\ benefit|with\ the\ bocciolo\ credit\ benefits|our\ bocciolo\ credit\ benefit\ for\ staff|our\ bocciolo\ credit\ benefits\ for\ staff|our\ bocciolo\ credit\ benefit\ for\ employees|our\ bocciolo\ credit\ benefit\ for\ team|your\ bocciolo\ credit\ benefit\ for\ staff|bocciolo\ credit\ benefits\ provided|bocciolo\ credit\ benefit\ provided\ for\ staff|weekly\ bocciolo\ credit\ benefit\ program|weekly\ bocciolo\ credit\ benefits\ program|weekly\ bocciolo\ credit\ benefit\ plan|daily\ bocciolo\ credit\ benefit\ program|bocciolo\ credit\ benefit\ for\ part\-timers|bocciolo\ credit\ benefits\ for\ part\-timers|bocciolo\ credit\ benefit\ for\ part\-time\ staff|bocciolo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bocciolo\ credit\ benefit|complimentary\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ for\ vendors|bocciolo\ credit\ benefits\ for\ vendors|bocciolo\ credit\ benefit\ onsite|bocciolo\ credit\ benefits\ onsite|bocciolo\ credit\ benefit\ on\-site|bocciolo\ credit\ benefit\ for\ seasonal\ staff|bocciolo\ credit\ benefits\ for\ seasonal\ staff|bocciolo\ credit\ benefit\ for\ temporary\ staff|bocciolo\ credit\ benefits\ for\ temporary\ staff|bocciolo\ credit\ benefit\ for\ contract\ staff|bocciolo\ credit\ benefits\ for\ contract\ staff|bocciolo\ credit\ benefits\ for\ on\-site\ staff|bocciolo\ credit\ benefits\ for\ on\-site\ employees|bocciolo\ credit\ benefits\ for\ hybrid\ staff|bocciolo\ credit\ benefits\ for\ hybrid\ employees|bocciolo\ credit\ benefit\ for\ hybrid\ team|bocciolo\ credit\ benefits\ for\ hybrid\ team|bocciolo\ credit\ benefits\ for\ remote\ workers|bocciolo\ credit\ benefit\ for\ on\-site\ team|bocciolo\ credit\ benefits\ for\ on\-site\ team|bocciolo\ credit\ benefit\ for\ on\-site\ workers|bocciolo\ credit\ benefits\ for\ on\-site\ workers|bocciolo\ credit\ benefit\ included\ for\ everyone|bocciolo\ credit\ benefits\ included\ for\ everyone|bocciolo\ credit\ benefit\ \(free\)|bocciolo\ credit\ benefits\ \(free\)|bocciolo\ credit\ benefit\ for\ seasonal\ employees|bocciolo\ credit\ benefit\ for\ temporary\ employees|seasonal\ bocciolo\ credit\ benefit|temporary\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ for\ seasonal\ workers|bocciolo\ credit\ benefits\ for\ seasonal\ workers|bocciolo\ credit\ benefit\ for\ contract\ workers|bocciolo\ credit\ benefits\ for\ contract\ workers|bocciolo\ credit\ benefit\ for\ hybrid\ workers|bocciolo\ credit\ benefits\ for\ hybrid\ workers|bocciolo\ credit\ benefit\ options|bocciolo\ credit\ benefits\ options|bocciolo\ credit\ benefit\ option|bocciolo\ credit\ benefit\ for\ volunteers|bocciolo\ credit\ benefits\ for\ volunteers|bocciolo\ credit\ benefits\?|bocciolo\ credit\ benefits:|bocciolo\ credit\ benefits\.|bocciolo\ credit\ benefits!|bocciolo\ credit\ benefits\)|bocciolo\ credit\ benefit\ included\ for\ all|employees\ bocciolo\ credit\ benefit|employees\ bocciolo\ credit\ benefits|a\ bocciolo\ credit\ benefit\ for\ employees|a\ bocciolo\ credit\ benefit\ for\ staff|the\ bocciolo\ credit\ benefit\ for\ employees|the\ bocciolo\ credit\ benefit\ for\ staff|bocciolo\ credit\ benefit\ for\ the\ whole\ team|bocciolo\ credit\ benefits\ for\ the\ whole\ team|bocciolo\ credit\ benefit\ for\ everybody|bocciolo\ credit\ benefits\ for\ everybody|paid\ bocciolo\ credit\ benefit|paid\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ reimbursement|bocciolo\ credit\ benefits\ reimbursement|bocciolo\ credit\ benefit\ for\ new\ staff|bocciolo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bocciolo\ credit\ benefit|includes\ generous\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ for\ new\ employees|bocciolo\ credit\ benefits\ for\ new\ employees|bocciolo\ credit\ benefit\ for\ all|bocciolo\ credit\ benefits\ for\ all|bocciolo\ credit\ benefit\ for\ the\ staff|bocciolo\ credit\ benefits\ for\ the\ staff|bocciolo\ credit\ benefit\ for\ the\ employees|bocciolo\ credit\ benefits\ for\ the\ employees|bocciolo\ credit\ benefit\ for\ people|bocciolo\ credit\ benefits\ for\ people|bocciolo\ credit\ benefit\ for\ the\ office|bocciolo\ credit\ benefits\ for\ the\ office|offers\ bocciolo\ credit\ benefit|offers\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ at\ no\ cost|bocciolo\ credit\ benefits\ at\ no\ cost|bocciolo\ credit\ benefit\ annually|bocciolo\ credit\ benefits\ annually|bocciolo\ credit\ benefit\ yearly|bocciolo\ credit\ benefits\ yearly|bocciolo\ credit\ benefit\ for\ staff\ members|bocciolo\ credit\ benefits\ for\ staff\ members|bocciolo\ credit\ benefit\ of\ \$75|bocciolo\ credit\ benefit\ of\ \$150|bocciolo\ credit\ benefit\ of\ \$1000|yearly\ bocciolo\ credit\ benefit|yearly\ bocciolo\ credit\ benefits|we\ offer\ a\ bocciolo\ credit\ benefit|we\ offer\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ applies|bocciolo\ credit\ benefits\ apply|bocciolo\ credit\ benefit\ eligibility|bocciolo\ credit\ benefits\ eligibility|bocciolo\ credit\ benefit\ for\ freelancers|bocciolo\ credit\ benefits\ for\ freelancers|bocciolo\ credit\ benefit\ for\ gig\ workers|bocciolo\ credit\ benefit\ for\ shift\ workers|bocciolo\ credit\ benefit\ for\ night\ staff|bocciolo\ credit\ benefit\ for\ weekend\ staff|bocciolo\ credit\ benefit\ for\ hourly\ staff|bocciolo\ credit\ benefit\ for\ managers|bocciolo\ credit\ benefit\ for\ directors|bocciolo\ credit\ benefit\ for\ drivers|bocciolo\ credit\ benefit\ for\ nurses|bocciolo\ credit\ benefit\ for\ trainees|bocciolo\ credit\ benefit\ for\ part\-time\ workers|bocciolo\ credit\ benefits\ for\ part\-time\ workers|bocciolo\ credit\ benefit\ for\ full\-time\ workers|bocciolo\ credit\ benefits\ for\ full\-time\ workers|bocciolo\ credit\ benefit\ for\ our\ contractors|bocciolo\ credit\ benefits\ for\ our\ contractors|bocciolo\ credit\ benefit\ of\ \$250|bocciolo\ credit\ benefit\ of\ \$300|bocciolo\ credit\ benefit\ worth\ \$100|bocciolo\ credit\ benefit\ worth\ \$500|bocciolo\ credit\ benefit\ up\ to\ \$100|bocciolo\ credit\ benefits\ up\ to\ \$100|bocciolo\ credit\ benefit\ \(monthly\)|bocciolo\ credit\ benefits\ \(monthly\)|bocciolo\ credit\ benefit\ \(remote\)|bocciolo\ credit\ benefit\ \(for\ employees\)|bocciolo\ credit\ benefit\ subsidy|bocciolo\ credit\ benefit\ discount|bocciolo\ credit\ benefit\ voucher|subsidized\ bocciolo\ credit\ benefit|subsidized\ bocciolo\ credit\ benefits|company\ bocciolo\ credit\ benefit|company\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ –\ program|bocciolo\ credit\ benefit\ –\ included|bocciolo\ credit\ benefit!!|bocciolo\ credit\ benefits!!|bocciolo\ credit\ benefit!\?|bocciolo\ credit\ benefit\ for\ students|bocciolo\ credit\ benefits\ for\ students|bocciolo\ credit\ benefit\ for\ learners|bocciolo\ credit\ benefits\ for\ learners|bocciolo\ credit\ benefit\ for\ pupils|bocciolo\ credit\ benefit\ for\ teachers|bocciolo\ credit\ benefit\ for\ parents|bocciolo\ credit\ benefit\ for\ graduates|bocciolo\ credit\ benefit\ for\ alumni|bocciolo\ credit\ benefit\ for\ a\ student|student\ bocciolo\ credit\ benefit|student\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ credit|bocciolo\ credit\ benefits\ credit|bocciolo\ credit\ benefit\ credits|bocciolo\ credit\ benefit\ worth\ \$250|bocciolo\ credit\ benefits\ worth\ \$250|bocciolo\ credit\ benefit\ worth\ \$50|bocciolo\ credit\ benefit\ worth\ \$200|bocciolo\ credit\ benefit\ worth\ \$75|bocciolo\ credit\ benefit\ worth\ \$150|bocciolo\ credit\ benefit\ of\ \$500|bocciolo\ credit\ benefits\ of\ \$500|bocciolo\ credit\ benefit\ up\ to\ \$250|bocciolo\ credit\ benefits\ up\ to\ \$250|bocciolo\ credit\ benefit\ allowance|bocciolo\ credit\ benefits\ allowance|bocciolo\ credit\ benefit\ cashback|bocciolo\ credit\ benefit\ rebate|bocciolo\ credit\ benefit\ refund|bocciolo\ credit\ benefit\-programs|bocciolo\ credit\ benefits\-programs|bocciolo\ credit\ benefit\-plans|bocciolo\ credit\ benefit\-packages|bocciolo\ credit\ benefit–program|bocciolo\ credit\ benefit–programs|bocciolo\ credit\ benefit–plan|bocciolo\ credit\ benefit–plans|bocciolo\ credit\ benefit–package|bocciolo\ credit\ benefit–packages|bocciolo\ credit\ benefits–program|bocciolo\ credit\ benefits–programs|bocciolo\ credit\ benefit—program|bocciolo\ credit\ benefit—programs|bocciolo\ credit\ benefit—plan|bocciolo\ credit\ benefit—package|bocciolo\ credit\ benefit\ \(staff\)|bocciolo\ credit\ benefits\ \(staff\)|bocciolo\ credit\ benefit\ \(employees\)|bocciolo\ credit\ benefit\ \(team\)|bocciolo\ credit\ benefit\ \(all\ staff\)|bocciolo\ credit\ benefit\ \(everyone\)|bocciolo\ credit\ benefit\ \(for\ staff\)|no\ bocciolo\ credit\ benefit|no\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ policy|bocciolo\ credit\ benefits\ policy|bocciolo\ credit\ benefit\ policies|bocciolo\ credit\ benefits–plan|bocciolo\ credit\ benefits–plans|bocciolo\ credit\ benefits–package|bocciolo\ credit\ benefits–packages|bocciolo\ credit\ benefits—program|bocciolo\ credit\ benefits—programs|bocciolo\ credit\ benefits—plan|bocciolo\ credit\ benefits—plans|bocciolo\ credit\ benefits—package|bocciolo\ credit\ benefits—packages|bocciolo\ credit\ benefit—plans|bocciolo\ credit\ benefit—packages|bocciolo\ credit\ benefit\-perk|bocciolo\ credit\ benefit\-perks|bocciolo\ credit\ benefits\-perk|bocciolo\ credit\ benefit\-scheme|bocciolo\ credit\ benefit\-schemes|bocciolo\ credit\ benefit\-option|bocciolo\ credit\ benefit\-options|bocciolo\ credit\ benefit\-policy|bocciolo\ credit\ benefit\-policies|bocciolo\ credit\ benefit\-entitlement|bocciolo\ credit\ benefit\-reimbursement|bocciolo\ credit\ benefit\-stipend|bocciolo\ credit\ benefit\-allowance|a\ bocciolo\ credit\ benefit\ plan|a\ bocciolo\ credit\ benefit\ plans|a\ bocciolo\ credit\ benefit\ package|a\ bocciolo\ credit\ benefit\ packages|a\ bocciolo\ credit\ benefits\ plan|a\ bocciolo\ credit\ benefits\ package|a\ bocciolo\ credit\ benefit\ perk|a\ bocciolo\ credit\ benefit\ scheme|a\ bocciolo\ credit\ benefit\ policy|the\ bocciolo\ credit\ benefit\ plan|the\ bocciolo\ credit\ benefit\ package|the\ bocciolo\ credit\ benefits\ plan|the\ bocciolo\ credit\ benefits\ package|the\ bocciolo\ credit\ benefit\ perk|the\ bocciolo\ credit\ benefit\ scheme|bocciolo\ credit\ benefit\ today|bocciolo\ credit\ benefits\ today|bocciolo\ credit\ benefit\ now|bocciolo\ credit\ benefits\ now|bocciolo\ credit\ benefit\ plan\ today|bocciolo\ credit\ benefit\ program\ today|bocciolo\ credit\ benefit\ of\ \$400|bocciolo\ credit\ benefits\ of\ \$400|bocciolo\ credit\ benefit\ worth\ \$400|bocciolo\ credit\ benefits\ worth\ \$400|bocciolo\ credit\ benefit\ up\ to\ \$400|bocciolo\ credit\ benefits\ up\ to\ \$400|bocciolo\ credit\ benefit\ of\ \$600|bocciolo\ credit\ benefits\ of\ \$600|bocciolo\ credit\ benefit\ worth\ \$600|bocciolo\ credit\ benefits\ worth\ \$600|bocciolo\ credit\ benefit\ up\ to\ \$600|bocciolo\ credit\ benefits\ up\ to\ \$600|bocciolo\ credit\ benefit\ of\ \$800|bocciolo\ credit\ benefits\ of\ \$800|bocciolo\ credit\ benefit\ worth\ \$800|bocciolo\ credit\ benefits\ worth\ \$800|bocciolo\ credit\ benefit\ up\ to\ \$800|bocciolo\ credit\ benefits\ up\ to\ \$800|bocciolo\ credit\ benefit\ for\ dads|bocciolo\ credit\ benefits\ for\ dads|bocciolo\ credit\ benefit\ for\ fathers|bocciolo\ credit\ benefits\ for\ fathers|bocciolo\ credit\ benefits\ for\ parents|bocciolo\ credit\ benefit\ for\ crew|bocciolo\ credit\ benefits\ for\ crew|bocciolo\ credit\ benefit\ for\ aides|bocciolo\ credit\ benefits\ for\ aides|bocciolo\ credit\ benefit\ for\ temps|bocciolo\ credit\ benefits\ for\ temps|bocciolo\ credit\ benefit\ for\ helpers|bocciolo\ credit\ benefits\ for\ helpers|bocciolo\ credit\ benefit\ for\ apprentices|bocciolo\ credit\ benefits\ for\ apprentices|bocciolo\ credit\ benefit\ for\ applicants|bocciolo\ credit\ benefits\ for\ applicants|bocciolo\ credit\ benefit\ for\ candidates|bocciolo\ credit\ benefits\ for\ candidates|bocciolo\ credit\ benefit\ for\ executives|bocciolo\ credit\ benefits\ for\ executives|bocciolo\ credit\ benefit\ bonus|bocciolo\ credit\ benefits\ bonus|bocciolo\ credit\ benefit\ grant|bocciolo\ credit\ benefits\ grant|bocciolo\ credit\ benefit\ points|bocciolo\ credit\ benefits\ points|bocciolo\ credit\ benefit\ reward|bocciolo\ credit\ benefits\ reward|bocciolo\ credit\ benefit\ coverage|bocciolo\ credit\ benefits\ coverage|bocciolo\ credit\ benefit\ fund|bocciolo\ credit\ benefits\ fund|bocciolo\ credit\ benefit\ support|bocciolo\ credit\ benefits\ support|additional\ bocciolo\ credit\ benefit|additional\ bocciolo\ credit\ benefits|extra\ bocciolo\ credit\ benefit|extra\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ \$400|bocciolo\ credit\ benefits\ \$400|bocciolo\ credit\ benefit\ \$600|bocciolo\ credit\ benefits\ \$600|bocciolo\ credit\ benefit\ \$800|bocciolo\ credit\ benefits\ \$800|bocciolo\ credit\ benefit\ \$900|bocciolo\ credit\ benefits\ \$900|bocciolo\ credit\ benefit\ of\ \$900|bocciolo\ credit\ benefits\ of\ \$900|bocciolo\ credit\ benefit\ worth\ \$900|bocciolo\ credit\ benefits\ worth\ \$900|bocciolo\ credit\ benefit\ up\ to\ \$900|bocciolo\ credit\ benefits\ up\ to\ \$900|bocciolo\ credit\ benefit\ for\ moms|bocciolo\ credit\ benefits\ for\ moms|bocciolo\ credit\ benefit\ for\ mothers|bocciolo\ credit\ benefits\ for\ mothers|bocciolo\ credit\ benefit\ for\ kids|bocciolo\ credit\ benefits\ for\ kids|bocciolo\ credit\ benefit\ for\ children|bocciolo\ credit\ benefits\ for\ children|bocciolo\ credit\ benefit\ for\ seniors|bocciolo\ credit\ benefits\ for\ seniors|bocciolo\ credit\ benefit\ for\ retirees|bocciolo\ credit\ benefits\ for\ retirees|bocciolo\ credit\ benefit\ for\ veterans|bocciolo\ credit\ benefits\ for\ veterans|bocciolo\ credit\ benefit\ for\ spouses|bocciolo\ credit\ benefits\ for\ spouses|bocciolo\ credit\ benefit\ for\ partners|bocciolo\ credit\ benefits\ for\ partners|bocciolo\ credit\ benefit\ for\ families|bocciolo\ credit\ benefits\ for\ families|bocciolo\ credit\ benefit\ for\ dependents|bocciolo\ credit\ benefits\ for\ dependents|bocciolo\ credit\ benefit\ card|bocciolo\ credit\ benefits\ card|bocciolo\ credit\ benefit\ pass|bocciolo\ credit\ benefits\ pass|bocciolo\ credit\ benefit\ access|bocciolo\ credit\ benefits\ access|bocciolo\ credit\ benefit\ entry|bocciolo\ credit\ benefits\ entry|bocciolo\ credit\ benefit\ \$1000|bocciolo\ credit\ benefits\ \$1000|bocciolo\ credit\ benefit\ worth\ \$1000|bocciolo\ credit\ benefits\ worth\ \$1000|bocciolo\ credit\ benefit\ up\ to\ \$1000|bocciolo\ credit\ benefits\ up\ to\ \$1000|bocciolo\ credit\ benefit\ \$125|bocciolo\ credit\ benefits\ \$125|bocciolo\ credit\ benefit\ \$175|bocciolo\ credit\ benefits\ \$175|bocciolo\ credit\ benefit\ for\ grandparents|bocciolo\ credit\ benefits\ for\ grandparents|bocciolo\ credit\ benefit\ for\ toddlers|bocciolo\ credit\ benefits\ for\ toddlers|bocciolo\ credit\ benefit\ for\ infants|bocciolo\ credit\ benefits\ for\ infants|bocciolo\ credit\ benefit\ for\ babies|bocciolo\ credit\ benefits\ for\ babies|bocciolo\ credit\ benefit\ for\ teens|bocciolo\ credit\ benefits\ for\ teens|bocciolo\ credit\ benefit\ for\ teenagers|bocciolo\ credit\ benefits\ for\ teenagers|bocciolo\ credit\ benefit\ for\ adults|bocciolo\ credit\ benefits\ for\ adults|bocciolo\ credit\ benefit\ for\ women|bocciolo\ credit\ benefits\ for\ women|bocciolo\ credit\ benefit\ for\ men|bocciolo\ credit\ benefits\ for\ men|bocciolo\ credit\ benefit\ for\ girls|bocciolo\ credit\ benefits\ for\ girls|bocciolo\ credit\ benefit\ for\ boys|bocciolo\ credit\ benefits\ for\ boys|bocciolo\ credit\ benefit\ ticket|bocciolo\ credit\ benefits\ ticket|bocciolo\ credit\ benefits\ voucher|bocciolo\ credit\ benefit\ membership|bocciolo\ credit\ benefits\ membership|bocciolo\ credit\ benefit\ subscription|bocciolo\ credit\ benefits\ subscription|bocciolo\ credit\ benefit\ \$1500|bocciolo\ credit\ benefits\ \$1500|bocciolo\ credit\ benefit\ worth\ \$1500|bocciolo\ credit\ benefits\ worth\ \$1500|bocciolo\ credit\ benefit\ up\ to\ \$1500|bocciolo\ credit\ benefits\ up\ to\ \$1500|bocciolo\ credit\ benefit\ \$225|bocciolo\ credit\ benefits\ \$225|bocciolo\ credit\ benefit\ \$275|bocciolo\ credit\ benefits\ \$275|bocciolo\ credit\ benefit\ is\ included|bocciolo\ credit\ benefits\ are\ included|bocciolo\ credit\ benefit\ is\ provided|bocciolo\ credit\ benefits\ are\ provided|bocciolo\ credit\ benefit\ \-\ included|bocciolo\ credit\ benefits\ \-\ included|bocciolo\ credit\ benefit\ \-\ provided|bocciolo\ credit\ benefits\ \-\ provided|a\ monthly\ bocciolo\ credit\ benefit|a\ monthly\ bocciolo\ credit\ benefits|the\ monthly\ bocciolo\ credit\ benefit|bocciolo\ credit\ benefit\ per\ month|bocciolo\ credit\ benefits\ per\ month|bocciolo\ credit\ benefit\ per\ year|bocciolo\ credit\ benefits\ per\ year|bocciolo\ credit\ benefit\ \(worth\ \$100\)|bocciolo\ credit\ benefits\ \(worth\ \$100\)|bocciolo\ credit\ benefit\ \&\ more|bocciolo\ credit\ benefits\ \&\ more|bocciolo\ credit\ benefit\ from\ day\ one|bocciolo\ credit\ benefits\ from\ day\ one|bocciolo\ credit\ benefit\ for\ every\ employee|bocciolo\ credit\ benefits\ for\ every\ employee|bocciolo\ credit\ benefit\ for\ each\ employee|bocciolo\ credit\ benefits\ for\ each\ employee|bocciolo\ credit\ benefit\ for\ every\ worker|bocciolo\ credit\ benefits\ for\ every\ worker|bocciolo\ credit\ benefit\ for\ each\ worker|bocciolo\ credit\ benefits\ for\ each\ worker|bocciolo\ credit\ benefit\ for\ employee|bocciolo\ credit\ benefits\ for\ employee|bocciolo\ credit\ benefit\ for\ worker|bocciolo\ credit\ benefits\ for\ worker|bocciolo\ credit\ benefit\ for\ all\ the\ staff|bocciolo\ credit\ benefits\ for\ all\ the\ staff|bocciolo\ credit\ benefit\ for\ all\ the\ employees|bocciolo\ credit\ benefits\ for\ all\ the\ employees|bocciolo\ credit\ benefit\ perks|bocciolo\ credit\ benefits\ perks|bocciolo\ credit\ benefit\ weekly|bocciolo\ credit\ benefits\ weekly|bocciolo\ credit\ benefit\ \$700|bocciolo\ credit\ benefits\ \$700|bocciolo\ credit\ benefit\ \$500|bocciolo\ credit\ benefits\ \$500|bocciolo\ credit\ benefit\ worth\ \$950|bocciolo\ credit\ benefits\ worth\ \$950|bocciolo\ credit\ benefit\ worth\ \$700|bocciolo\ credit\ benefits\ worth\ \$700|bocciolo\ credit\ benefit\ up\ to\ \$700|bocciolo\ credit\ benefits\ up\ to\ \$700|bocciolo\ credit\ benefit\ for\ sons|bocciolo\ credit\ benefits\ for\ sons|bocciolo\ credit\ benefit\ for\ daughters|bocciolo\ credit\ benefits\ for\ daughters|bocciolo\ credit\ benefit\ for\ siblings|bocciolo\ credit\ benefits\ for\ siblings|bocciolo\ credit\ benefit\ for\ brothers|bocciolo\ credit\ benefits\ for\ brothers|bocciolo\ credit\ benefit\ for\ sisters|bocciolo\ credit\ benefits\ for\ sisters|bocciolo\ credit\ benefit\ for\ husbands|bocciolo\ credit\ benefits\ for\ husbands|bocciolo\ credit\ benefit\ for\ wives|bocciolo\ credit\ benefits\ for\ wives|bocciolo\ credit\ benefit\ for\ grandchildren|bocciolo\ credit\ benefits\ for\ grandchildren|bocciolo\ credit\ benefit\ for\ nieces|bocciolo\ credit\ benefits\ for\ nieces|bocciolo\ credit\ benefit\ for\ nephews|bocciolo\ credit\ benefits\ for\ nephews|bocciolo\ credit\ benefit\ for\ uncles|bocciolo\ credit\ benefits\ for\ uncles|bocciolo\ credit\ benefit\ for\ aunts|bocciolo\ credit\ benefits\ for\ aunts|bocciolo\ credit\ benefit\ for\ cousins|bocciolo\ credit\ benefits\ for\ cousins|bocciolo\ credit\ benefit\ wallet|bocciolo\ credit\ benefits\ wallet|bocciolo\ credit\ benefit\ gift|bocciolo\ credit\ benefits\ gift|bocciolo\ credit\ benefit\ coupon|bocciolo\ credit\ benefits\ coupon|bocciolo\ credit\ benefit\ deal|bocciolo\ credit\ benefits\ deal|bocciolo\ credit\ benefit\ credit\ card|bocciolo\ credit\ benefits\ credit\ card|bocciolo\ credit\ benefit\ gift\ card|bocciolo\ credit\ benefits\ gift\ card|bocciolo\ credit\ benefit\ \$2000|bocciolo\ credit\ benefits\ \$2000|bocciolo\ credit\ benefit\ worth\ \$2000|bocciolo\ credit\ benefits\ worth\ \$2000|bocciolo\ credit\ benefit\ up\ to\ \$2000|bocciolo\ credit\ benefits\ up\ to\ \$2000|bocciolo\ credit\ benefit\ \$325|bocciolo\ credit\ benefits\ \$325|bocciolo\ credit\ benefit\ \$375|bocciolo\ credit\ benefits\ \$375|bocciolo\ credit\ benefit…|bocciolo\ credit\ benefits…|bocciolo\ credit\ benefit\ …|bocciolo\ credit\ benefits\ …|bocciolo\ credit\ benefit\-|bocciolo\ credit\ benefits\-|bocciolo\ credit\ benefit\ \-|bocciolo\ credit\ benefits\ \-|bocciolo\ credit\ benefit–|bocciolo\ credit\ benefits–|bocciolo\ credit\ benefit—|bocciolo\ credit\ benefits—|bocciolo\ credit\ benefit\ wallet\ for\ employees|bocciolo\ credit\ benefits\ wallet\ for\ employees|bocciolo\ credit\ benefit\ wallet\ for\ staff|bocciolo\ credit\ benefits\ wallet\ for\ staff|bocciolo\ credit\ benefit\ for\ in\-laws|bocciolo\ credit\ benefits\ for\ in\-laws|bocciolo\ credit\ benefit\ for\ stepchildren|bocciolo\ credit\ benefits\ for\ stepchildren|bocciolo\ credit\ benefit\ for\ stepkids|bocciolo\ credit\ benefits\ for\ stepkids|bocciolo\ credit\ benefit\ for\ foster\ children|bocciolo\ credit\ benefits\ for\ foster\ children|bocciolo\ credit\ benefit\ for\ adopted\ children|bocciolo\ credit\ benefits\ for\ adopted\ children|bocciolo\ credit\ benefit\ for\ godchildren|bocciolo\ credit\ benefits\ for\ godchildren|bocciolo\ credit\ benefit\ for\ grandsons|bocciolo\ credit\ benefits\ for\ grandsons|bocciolo\ credit\ benefit\ for\ granddaughters|bocciolo\ credit\ benefits\ for\ granddaughters|bocciolo\ credit\ benefit\ for\ great\-grandchildren|bocciolo\ credit\ benefits\ for\ great\-grandchildren|bocciolo\ credit\ benefit\ for\ parents\-in\-law|bocciolo\ credit\ benefits\ for\ parents\-in\-law|bocciolo\ credit\ benefit\ for\ mothers\-in\-law|bocciolo\ credit\ benefits\ for\ mothers\-in\-law|bocciolo\ credit\ benefit\ for\ fathers\-in\-law|bocciolo\ credit\ benefits\ for\ fathers\-in\-law|bocciolo\ credit\ benefit\ for\ sisters\-in\-law|bocciolo\ credit\ benefits\ for\ sisters\-in\-law|bocciolo\ credit\ benefit\ for\ brothers\-in\-law|bocciolo\ credit\ benefits\ for\ brothers\-in\-law|bocciolo\ credit\ benefit\ check|bocciolo\ credit\ benefits\ check|bocciolo\ credit\ benefit\ payout|bocciolo\ credit\ benefits\ payout|bocciolo\ credit\ benefit\ app|bocciolo\ credit\ benefits\ app|bocciolo\ credit\ benefit\ portal|bocciolo\ credit\ benefits\ portal|bocciolo\ credit\ benefit\ account|bocciolo\ credit\ benefits\ account|bocciolo\ credit\ benefit\ balance|bocciolo\ credit\ benefits\ balance|bocciolo\ credit\ benefit\ \$2500|bocciolo\ credit\ benefits\ \$2500|bocciolo\ credit\ benefit\ worth\ \$2500|bocciolo\ credit\ benefits\ worth\ \$2500|bocciolo\ credit\ benefit\ up\ to\ \$2500|bocciolo\ credit\ benefits\ up\ to\ \$2500|bocciolo\ credit\ benefit\ \$100|bocciolo\ credit\ benefits\ \$100|bocciolo\ credit\ benefit\ \$425|bocciolo\ credit\ benefits\ \$425|bocciolo\ credit\ benefit\ \$475|bocciolo\ credit\ benefits\ \$475|bocciolo\ credit\ benefit\ each\ month|bocciolo\ credit\ benefits\ each\ month|bocciolo\ credit\ benefit\ every\ month|bocciolo\ credit\ benefits\ every\ month|bocciolo\ credit\ benefit\ each\ year|bocciolo\ credit\ benefits\ each\ year|bocciolo\ credit\ benefit\ every\ year|bocciolo\ credit\ benefits\ every\ year|bocciolo\ credit\ benefit\ each\ week|bocciolo\ credit\ benefits\ each\ week|bocciolo\ credit\ benefit\ every\ week|bocciolo\ credit\ benefits\ every\ week|bocciolo\ credit\ benefit\ each\ day|bocciolo\ credit\ benefits\ each\ day|bocciolo\ credit\ benefit\ every\ day|bocciolo\ credit\ benefits\ every\ day|bocciolo\ credit\ benefit\ per\ week|bocciolo\ credit\ benefits\ per\ week|bocciolo\ credit\ benefit\ per\ day|bocciolo\ credit\ benefits\ per\ day|bocciolo\ credit\ benefit;|bocciolo\ credit\ benefits;|bocciolo\ credit\ benefit,|bocciolo\ credit\ benefits,|bocciolo\ credit\ benefit\ check\ for\ employees|bocciolo\ credit\ benefits\ check\ for\ employees|bocciolo\ credit\ benefit\ account\ for\ staff|bocciolo\ credit\ benefits\ account\ for\ staff|free\ bocciolo\ credit\ benefits\ for\ all\ staff|free\ bocciolo\ credit\ benefit\ for\ all\ employees|free\ bocciolo\ credit\ benefits\ for\ all\ employees|free\ bocciolo\ credit\ benefits\ for\ team|free\ bocciolo\ credit\ benefit\ for\ volunteers|free\ bocciolo\ credit\ benefits\ for\ volunteers|free\ bocciolo\ credit\ benefit\ for\ workers|free\ bocciolo\ credit\ benefits\ for\ workers|free\ bocciolo\ credit\ benefit\ for\ everyone|free\ bocciolo\ credit\ benefits\ for\ everyone|free\ bocciolo\ credit\ benefit\ for\ team\ members|free\ bocciolo\ credit\ benefits\ for\ team\ members|free\ bocciolo\ credit\ benefit\ for\ colleagues|free\ bocciolo\ credit\ benefits\ for\ colleagues|includes\ bocciolo\ credit\ benefit\ for\ staff|includes\ bocciolo\ credit\ benefits\ for\ staff|includes\ bocciolo\ credit\ benefit\ for\ employees|includes\ bocciolo\ credit\ benefits\ for\ employees|includes\ bocciolo\ credit\ benefit\ for\ all\ staff|includes\ bocciolo\ credit\ benefits\ for\ all\ staff|includes\ bocciolo\ credit\ benefit\ for\ all\ employees|includes\ bocciolo\ credit\ benefits\ for\ all\ employees|includes\ bocciolo\ credit\ benefit\ for\ team|includes\ bocciolo\ credit\ benefits\ for\ team|includes\ bocciolo\ credit\ benefit\ for\ volunteers|includes\ bocciolo\ credit\ benefits\ for\ volunteers|includes\ bocciolo\ credit\ benefit\ for\ workers|includes\ bocciolo\ credit\ benefits\ for\ workers|includes\ bocciolo\ credit\ benefit\ for\ everyone|includes\ bocciolo\ credit\ benefits\ for\ everyone|includes\ bocciolo\ credit\ benefit\ for\ team\ members|includes\ bocciolo\ credit\ benefits\ for\ team\ members|includes\ bocciolo\ credit\ benefit\ for\ colleagues|includes\ bocciolo\ credit\ benefits\ for\ colleagues|with\ bocciolo\ credit\ benefit\ for\ staff|with\ bocciolo\ credit\ benefits\ for\ staff|with\ bocciolo\ credit\ benefit\ for\ employees|with\ bocciolo\ credit\ benefits\ for\ employees|with\ bocciolo\ credit\ benefit\ for\ all\ staff|with\ bocciolo\ credit\ benefits\ for\ all\ staff|with\ bocciolo\ credit\ benefit\ for\ all\ employees|with\ bocciolo\ credit\ benefits\ for\ all\ employees|with\ bocciolo\ credit\ benefit\ for\ team|with\ bocciolo\ credit\ benefits\ for\ team|with\ bocciolo\ credit\ benefit\ for\ volunteers|with\ bocciolo\ credit\ benefits\ for\ volunteers|with\ bocciolo\ credit\ benefit\ for\ workers|with\ bocciolo\ credit\ benefits\ for\ workers|with\ bocciolo\ credit\ benefit\ for\ everyone|with\ bocciolo\ credit\ benefits\ for\ everyone|with\ bocciolo\ credit\ benefit\ for\ team\ members|with\ bocciolo\ credit\ benefits\ for\ team\ members|with\ bocciolo\ credit\ benefit\ for\ colleagues|with\ bocciolo\ credit\ benefits\ for\ colleagues|our\ bocciolo\ credit\ benefits\ for\ employees|our\ bocciolo\ credit\ benefit\ for\ all\ staff|our\ bocciolo\ credit\ benefits\ for\ all\ staff|our\ bocciolo\ credit\ benefit\ for\ all\ employees|our\ bocciolo\ credit\ benefits\ for\ all\ employees|our\ bocciolo\ credit\ benefits\ for\ team|our\ bocciolo\ credit\ benefit\ for\ volunteers|our\ bocciolo\ credit\ benefits\ for\ volunteers|our\ bocciolo\ credit\ benefit\ for\ workers|our\ bocciolo\ credit\ benefits\ for\ workers|our\ bocciolo\ credit\ benefit\ for\ everyone|our\ bocciolo\ credit\ benefits\ for\ everyone|our\ bocciolo\ credit\ benefit\ for\ team\ members|our\ bocciolo\ credit\ benefits\ for\ team\ members|our\ bocciolo\ credit\ benefit\ for\ colleagues|our\ bocciolo\ credit\ benefits\ for\ colleagues|your\ bocciolo\ credit\ benefits\ for\ staff|your\ bocciolo\ credit\ benefit\ for\ employees|your\ bocciolo\ credit\ benefits\ for\ employees|your\ bocciolo\ credit\ benefit\ for\ all\ staff|your\ bocciolo\ credit\ benefits\ for\ all\ staff|your\ bocciolo\ credit\ benefit\ for\ all\ employees|your\ bocciolo\ credit\ benefits\ for\ all\ employees|your\ bocciolo\ credit\ benefit\ for\ team|your\ bocciolo\ credit\ benefits\ for\ team|your\ bocciolo\ credit\ benefit\ for\ volunteers|your\ bocciolo\ credit\ benefits\ for\ volunteers|your\ bocciolo\ credit\ benefit\ for\ workers|your\ bocciolo\ credit\ benefits\ for\ workers|your\ bocciolo\ credit\ benefit\ for\ everyone|your\ bocciolo\ credit\ benefits\ for\ everyone|your\ bocciolo\ credit\ benefit\ for\ team\ members|your\ bocciolo\ credit\ benefits\ for\ team\ members|your\ bocciolo\ credit\ benefit\ for\ colleagues|your\ bocciolo\ credit\ benefits\ for\ colleagues|bocciolo\ credit\ benefit\ for\ widows|bocciolo\ credit\ benefits\ for\ widows|bocciolo\ credit\ benefit\ for\ widowers|bocciolo\ credit\ benefits\ for\ widowers|bocciolo\ credit\ benefit\ for\ orphans|bocciolo\ credit\ benefits\ for\ orphans|bocciolo\ credit\ benefit\ for\ foster\ parents|bocciolo\ credit\ benefits\ for\ foster\ parents|bocciolo\ credit\ benefit\ for\ single\ parents|bocciolo\ credit\ benefits\ for\ single\ parents|bocciolo\ credit\ benefit\ for\ new\ parents|bocciolo\ credit\ benefits\ for\ new\ parents|bocciolo\ credit\ benefit\ for\ expecting\ mothers|bocciolo\ credit\ benefits\ for\ expecting\ mothers|bocciolo\ credit\ benefit\ for\ pregnant\ women|bocciolo\ credit\ benefits\ for\ pregnant\ women|bocciolo\ credit\ benefit\ helpline|bocciolo\ credit\ benefits\ helpline|bocciolo\ credit\ benefit\ hotline|bocciolo\ credit\ benefits\ hotline|bocciolo\ credit\ benefit\ center|bocciolo\ credit\ benefits\ center|bocciolo\ credit\ benefit\ centre|bocciolo\ credit\ benefits\ centre|bocciolo\ credit\ benefit\ office|bocciolo\ credit\ benefits\ office|bocciolo\ credit\ benefit\ desk|bocciolo\ credit\ benefits\ desk|bocciolo\ credit\ benefit\ line|bocciolo\ credit\ benefits\ line|bocciolo\ credit\ benefit\ \$3000|bocciolo\ credit\ benefits\ \$3000|bocciolo\ credit\ benefit\ worth\ \$3000|bocciolo\ credit\ benefits\ worth\ \$3000|bocciolo\ credit\ benefit\ up\ to\ \$3000|bocciolo\ credit\ benefits\ up\ to\ \$3000|bocciolo\ credit\ benefit\ \$525|bocciolo\ credit\ benefits\ \$525|bocciolo\ credit\ benefit\ \$575|bocciolo\ credit\ benefits\ \$575|bocciolo\ credit\ benefit\ twice\ a\ month|bocciolo\ credit\ benefits\ twice\ a\ month|bocciolo\ credit\ benefit\ twice\ a\ year|bocciolo\ credit\ benefits\ twice\ a\ year|bocciolo\ credit\ benefit\ once\ a\ month|bocciolo\ credit\ benefits\ once\ a\ month|bocciolo\ credit\ benefit\ once\ a\ year|bocciolo\ credit\ benefits\ once\ a\ year|bocciolo\ credit\ benefit\.\.|bocciolo\ credit\ benefits\.\.|free\ bocciolo\-credit\ benefit|free\ bocciolo\-credit\ benefits|includes\ bocciolo\-credit\ benefit|includes\ bocciolo\-credit\ benefits|with\ bocciolo\-credit\ benefit|with\ bocciolo\-credit\ benefits|our\ bocciolo\-credit\ benefit|our\ bocciolo\-credit\ benefits|your\ bocciolo\-credit\ benefit|your\ bocciolo\-credit\ benefits|a\ bocciolo\-credit\ benefits|the\ bocciolo\-credit\ benefit|monthly\ bocciolo\-credit\ benefit|monthly\ bocciolo\-credit\ benefits|annual\ bocciolo\-credit\ benefit|annual\ bocciolo\-credit\ benefits|generous\ bocciolo\-credit\ benefit|generous\ bocciolo\-credit\ benefits|paid\ bocciolo\-credit\ benefit|paid\ bocciolo\-credit\ benefits|bocciolo\-credit\ benefits\ for\ employees|bocciolo\-credit\ benefits\ for\ all\ staff|bocciolo\-credit\ benefits\ for\ all\ employees|bocciolo\-credit\ benefits\ for\ team|bocciolo\-credit\ benefit\ for\ volunteers|bocciolo\-credit\ benefits\ for\ volunteers|bocciolo\-credit\ benefit\ for\ workers|bocciolo\-credit\ benefits\ for\ workers|bocciolo\-credit\ benefit\ for\ everyone|bocciolo\-credit\ benefits\ for\ everyone|bocciolo\-credit\ benefit\ for\ team\ members|bocciolo\-credit\ benefits\ for\ team\ members|bocciolo\-credit\ benefit\ for\ colleagues|bocciolo\-credit\ benefits\ for\ colleagues|bocciolo\-credit\ benefit\ for\ contractors|bocciolo\-credit\ benefits\ for\ contractors|bocciolo\-credit\ benefit\ for\ interns|bocciolo\-credit\ benefits\ for\ interns|bocciolo\-credit\ benefit\ package|bocciolo\-credit\ benefits\ package|bocciolo\-credit\ benefit\ scheme|bocciolo\-credit\ benefits\ scheme|bocciolo\-credit\ benefit\ policy|bocciolo\-credit\ benefits\ policy|bocciolo\-credit\ benefit\ perk|bocciolo\-credit\ benefits\ perk|bocciolo\-credit\ benefit\ options|bocciolo\-credit\ benefits\ options|bocciolo\ credit\ benefit\ \$3500|bocciolo\ credit\ benefits\ \$3500|bocciolo\ credit\ benefit\ worth\ \$3500|bocciolo\ credit\ benefits\ worth\ \$3500|bocciolo\ credit\ benefit\ up\ to\ \$3500|bocciolo\ credit\ benefits\ up\ to\ \$3500|bocciolo\ credit\ benefit\ \$625|bocciolo\ credit\ benefits\ \$625|bocciolo\ credit\ benefit\ \$675|bocciolo\ credit\ benefits\ \$675|bocciolo\ credit\ benefit\ for\ stepparents|bocciolo\ credit\ benefits\ for\ stepparents|bocciolo\ credit\ benefit\ for\ stepmothers|bocciolo\ credit\ benefits\ for\ stepmothers|bocciolo\ credit\ benefit\ for\ stepfathers|bocciolo\ credit\ benefits\ for\ stepfathers|bocciolo\ credit\ benefit\ for\ godparents|bocciolo\ credit\ benefits\ for\ godparents|bocciolo\ credit\ benefit\ for\ godmothers|bocciolo\ credit\ benefits\ for\ godmothers|bocciolo\ credit\ benefit\ for\ godfathers|bocciolo\ credit\ benefits\ for\ godfathers|bocciolo\ credit\ benefit\ for\ boyfriends|bocciolo\ credit\ benefits\ for\ boyfriends|bocciolo\ credit\ benefit\ for\ girlfriends|bocciolo\ credit\ benefits\ for\ girlfriends|bocciolo\ credit\ benefit\ marketplace|bocciolo\ credit\ benefits\ marketplace|bocciolo\ credit\ benefit\ store|bocciolo\ credit\ benefits\ store|bocciolo\ credit\ benefit\ shop|bocciolo\ credit\ benefits\ shop|bocciolo\ credit\ benefit\ catalog|bocciolo\ credit\ benefits\ catalog|bocciolo\ credit\ benefit\ catalogue|bocciolo\ credit\ benefits\ catalogue|bocciolo\ credit\ benefit\ directory|bocciolo\ credit\ benefits\ directory|bocciolo\ credit\ benefit\ guide|bocciolo\ credit\ benefits\ guide|bocciolo\ credit\ benefit\ handbook|bocciolo\ credit\ benefits\ handbook|bocciolo\ credit\ benefit\ every\ other\ month|bocciolo\ credit\ benefits\ every\ other\ month|bocciolo\ credit\ benefit\ every\ other\ year|bocciolo\ credit\ benefits\ every\ other\ year|bocciolo\ credit\ benefit\ every\ other\ week|bocciolo\ credit\ benefits\ every\ other\ week|bocciolo\ credit\ benefit\ twice\ weekly|bocciolo\ credit\ benefits\ twice\ weekly|bocciolo\ credit\ benefit\ twice\ monthly|bocciolo\ credit\ benefits\ twice\ monthly|bocciolo\ credit\ benefit\ twice\ yearly|bocciolo\ credit\ benefits\ twice\ yearly|bocciolo\ credit\ benefit\ once\ weekly|bocciolo\ credit\ benefits\ once\ weekly|bocciolo\ credit\ benefits\.\.\.|"bocciolo\ credit\ benefit"|"bocciolo\ credit\ benefits"|'bocciolo\ credit\ benefit'|'bocciolo\ credit\ benefits'|“bocciolo\ credit\ benefit”|“bocciolo\ credit\ benefits”|‘bocciolo\ credit\ benefit’|‘bocciolo\ credit\ benefits’|\[bocciolo\ credit\ benefit\]|\[bocciolo\ credit\ benefits\]|\{bocciolo\ credit\ benefit\}|\{bocciolo\ credit\ benefits\}|«bocciolo\ credit\ benefit»|«bocciolo\ credit\ benefits»|\(bocciolo\ credit\ benefit|\(bocciolo\ credit\ benefits|\[bocciolo\ credit\ benefit|\[bocciolo\ credit\ benefits|bocciolo​\ credit\ benefit|bocciolo​\ credit\ benefits|bocciolo\ credit\ bene​fit|bocciolo\ credit\ bene​fits|bocciolo‌\ credit\ benefit|bocciolo‌\ credit\ benefits|bocciolo\ credit\ bene‌fit|bocciolo\ credit\ bene‌fits|bocciolo‍\ credit\ benefit|bocciolo‍\ credit\ benefits|bocciolo\ credit\ bene‍fit|bocciolo\ credit\ bene‍fits|bocciolo­\ credit\ benefit|bocciolo­\ credit\ benefits|bocciolo\ credit\ bene­fit|bocciolo\ credit\ bene­fits|bocciolo⁠\ credit\ benefit|bocciolo⁠\ credit\ benefits|bocciolo\ credit\ bene⁠fit|bocciolo\ credit\ bene⁠fits|bocciolo﻿\ credit\ benefit|bocciolo﻿\ credit\ benefits|bocciolo\ credit\ bene﻿fit|bocciolo\ credit\ bene﻿fits|bocciolo\ credit\ benefit\ \&\ perks|bocciolo\ credit\ benefits\ \&\ perks|bocciolo\ credit\ benefit\ \+\ perks|bocciolo\ credit\ benefits\ \+\ perks|bocciolo\ credit\ benefit\ \&\ benefits|bocciolo\ credit\ benefits\ \&\ benefits|bocciolo\ credit\ benefit\ \+\ benefits|bocciolo\ credit\ benefits\ \+\ benefits|bocciolo\ credit\ benefit\ \&\ extras|bocciolo\ credit\ benefits\ \&\ extras|bocciolo\ credit\ benefit\ \+\ extras|bocciolo\ credit\ benefits\ \+\ extras|plus\ bocciolo\ credit\ benefit|plus\ bocciolo\ credit\ benefits|plus\ bocciolo\ credit\ benefit\ program|plus\ bocciolo\ credit\ benefits\ program|also\ bocciolo\ credit\ benefit|also\ bocciolo\ credit\ benefits|also\ bocciolo\ credit\ benefit\ program|also\ bocciolo\ credit\ benefits\ program|our\ bocciolo\ credit\ benefit\ scheme|our\ bocciolo\ credit\ benefits\ scheme|our\ bocciolo\ credit\ benefit\ perk|our\ bocciolo\ credit\ benefits\ perk|your\ bocciolo\ credit\ benefits\ program|your\ bocciolo\ credit\ benefits\ plan|your\ bocciolo\ credit\ benefit\ package|your\ bocciolo\ credit\ benefits\ package|your\ bocciolo\ credit\ benefit\ scheme|your\ bocciolo\ credit\ benefits\ scheme|your\ bocciolo\ credit\ benefit\ perk|your\ bocciolo\ credit\ benefits\ perk|the\ bocciolo\ credit\ benefits\ program|the\ bocciolo\ credit\ benefits\ scheme|the\ bocciolo\ credit\ benefits\ perk|a\ bocciolo\ credit\ benefits\ scheme|a\ bocciolo\ credit\ benefits\ perk|free\ bocciolo\ credit\ benefit\ package|free\ bocciolo\ credit\ benefits\ package|free\ bocciolo\ credit\ benefit\ scheme|free\ bocciolo\ credit\ benefits\ scheme|free\ bocciolo\ credit\ benefit\ perk|free\ bocciolo\ credit\ benefits\ perk|staff\ bocciolo\ credit\ benefits\ program|staff\ bocciolo\ credit\ benefit\ plan|staff\ bocciolo\ credit\ benefits\ plan|staff\ bocciolo\ credit\ benefit\ package|staff\ bocciolo\ credit\ benefits\ package|staff\ bocciolo\ credit\ benefit\ scheme|staff\ bocciolo\ credit\ benefits\ scheme|staff\ bocciolo\ credit\ benefit\ perk|staff\ bocciolo\ credit\ benefits\ perk|employee\ bocciolo\ credit\ benefits\ plan|employee\ bocciolo\ credit\ benefit\ package|employee\ bocciolo\ credit\ benefits\ package|employee\ bocciolo\ credit\ benefit\ scheme|employee\ bocciolo\ credit\ benefits\ scheme|employee\ bocciolo\ credit\ benefit\ perk|employee\ bocciolo\ credit\ benefits\ perk|monthly\ bocciolo\ credit\ benefit\ scheme|monthly\ bocciolo\ credit\ benefits\ scheme|monthly\ bocciolo\ credit\ benefit\ perk|monthly\ bocciolo\ credit\ benefits\ perk|annual\ bocciolo\ credit\ benefits\ program|annual\ bocciolo\ credit\ benefits\ plan|annual\ bocciolo\ credit\ benefits\ package|annual\ bocciolo\ credit\ benefit\ scheme|annual\ bocciolo\ credit\ benefits\ scheme|annual\ bocciolo\ credit\ benefit\ perk|annual\ bocciolo\ credit\ benefits\ perk|generous\ bocciolo\ credit\ benefits\ plan|generous\ bocciolo\ credit\ benefits\ package|generous\ bocciolo\ credit\ benefit\ scheme|generous\ bocciolo\ credit\ benefits\ scheme|generous\ bocciolo\ credit\ benefit\ perk|generous\ bocciolo\ credit\ benefits\ perk|paid\ bocciolo\ credit\ benefit\ program|paid\ bocciolo\ credit\ benefits\ program|paid\ bocciolo\ credit\ benefit\ plan|paid\ bocciolo\ credit\ benefits\ plan|paid\ bocciolo\ credit\ benefit\ package|paid\ bocciolo\ credit\ benefits\ package|paid\ bocciolo\ credit\ benefit\ scheme|paid\ bocciolo\ credit\ benefits\ scheme|paid\ bocciolo\ credit\ benefit\ perk|paid\ bocciolo\ credit\ benefits\ perk|includes\ bocciolo\ credit\ benefits\ program|includes\ bocciolo\ credit\ benefit\ plan|includes\ bocciolo\ credit\ benefits\ plan|includes\ bocciolo\ credit\ benefit\ package|includes\ bocciolo\ credit\ benefits\ package|includes\ bocciolo\ credit\ benefit\ scheme|includes\ bocciolo\ credit\ benefits\ scheme|includes\ bocciolo\ credit\ benefit\ perk|includes\ bocciolo\ credit\ benefits\ perk|with\ bocciolo\ credit\ benefit\ program|with\ bocciolo\ credit\ benefits\ program|with\ bocciolo\ credit\ benefit\ plan|with\ bocciolo\ credit\ benefits\ plan|with\ bocciolo\ credit\ benefit\ package|with\ bocciolo\ credit\ benefits\ package|with\ bocciolo\ credit\ benefit\ scheme|with\ bocciolo\ credit\ benefits\ scheme|with\ bocciolo\ credit\ benefit\ perk|with\ bocciolo\ credit\ benefits\ perk|bocciolo\ credit\ benefit\ for\ fiances|bocciolo\ credit\ benefits\ for\ fiances|bocciolo\ credit\ benefit\ for\ fiancees|bocciolo\ credit\ benefits\ for\ fiancees|bocciolo\ credit\ benefit\ for\ roommates|bocciolo\ credit\ benefits\ for\ roommates|bocciolo\ credit\ benefit\ for\ housemates|bocciolo\ credit\ benefits\ for\ housemates|bocciolo\ credit\ benefit\ for\ neighbors|bocciolo\ credit\ benefits\ for\ neighbors|bocciolo\ credit\ benefit\ for\ neighbours|bocciolo\ credit\ benefits\ for\ neighbours|bocciolo\ credit\ benefit\ for\ guests|bocciolo\ credit\ benefits\ for\ guests|bocciolo\ credit\ benefit\ for\ visitors|bocciolo\ credit\ benefits\ for\ visitors|bocciolo\ credit\ benefit\ lounge|bocciolo\ credit\ benefits\ lounge|bocciolo\ credit\ benefit\ room|bocciolo\ credit\ benefits\ room|bocciolo\ credit\ benefit\ space|bocciolo\ credit\ benefits\ space|bocciolo\ credit\ benefit\ area|bocciolo\ credit\ benefits\ area|bocciolo\ credit\ benefit\ zone|bocciolo\ credit\ benefits\ zone|bocciolo\ credit\ benefit\ corner|bocciolo\ credit\ benefits\ corner|bocciolo\ credit\ benefit\ hub|bocciolo\ credit\ benefits\ hub|bocciolo\ credit\ benefit\ club|bocciolo\ credit\ benefits\ club|bocciolo\ credit\ benefit\ \$4000|bocciolo\ credit\ benefits\ \$4000|bocciolo\ credit\ benefit\ worth\ \$4000|bocciolo\ credit\ benefits\ worth\ \$4000|bocciolo\ credit\ benefit\ up\ to\ \$4000|bocciolo\ credit\ benefits\ up\ to\ \$4000|bocciolo\ credit\ benefit\ \$725|bocciolo\ credit\ benefits\ \$725|bocciolo\ credit\ benefit\ \$775|bocciolo\ credit\ benefits\ \$775|bocciolo\ credit\ benefit\ every\ fortnight|bocciolo\ credit\ benefits\ every\ fortnight|bocciolo\ credit\ benefit\ fortnightly|bocciolo\ credit\ benefits\ fortnightly|bocciolo\ credit\ benefit\ biweekly|bocciolo\ credit\ benefits\ biweekly|bocciolo\ credit\ benefit\ every\ two\ weeks|bocciolo\ credit\ benefits\ every\ two\ weeks|bocciolo\ credit\ benefit\ every\ two\ months|bocciolo\ credit\ benefits\ every\ two\ months|bocciolo\ credit\ benefit\~|bocciolo\ credit\ benefits\~|bocciolo\ credit\ benefit\*|bocciolo\ credit\ benefits\*|bocciolo\ credit\ benefit\ for\ landlords|bocciolo\ credit\ benefits\ for\ landlords|bocciolo\ credit\ benefit\ for\ landladies|bocciolo\ credit\ benefits\ for\ landladies|bocciolo\ credit\ benefit\ for\ tenants|bocciolo\ credit\ benefits\ for\ tenants|bocciolo\ credit\ benefit\ for\ renters|bocciolo\ credit\ benefits\ for\ renters|bocciolo\ credit\ benefit\ for\ homeowners|bocciolo\ credit\ benefits\ for\ homeowners|bocciolo\ credit\ benefit\ for\ residents|bocciolo\ credit\ benefits\ for\ residents|bocciolo\ credit\ benefit\ for\ occupants|bocciolo\ credit\ benefits\ for\ occupants|bocciolo\ credit\ benefit\ for\ dwellers|bocciolo\ credit\ benefits\ for\ dwellers|bocciolo\ credit\ benefit\ for\ lodgers|bocciolo\ credit\ benefits\ for\ lodgers|bocciolo\ credit\ benefit\ for\ boarders|bocciolo\ credit\ benefits\ for\ boarders|bocciolo\ credit\ benefit\ arena|bocciolo\ credit\ benefits\ arena|bocciolo\ credit\ benefit\ stadium|bocciolo\ credit\ benefits\ stadium|bocciolo\ credit\ benefit\ venue|bocciolo\ credit\ benefits\ venue|bocciolo\ credit\ benefit\ campus|bocciolo\ credit\ benefits\ campus|bocciolo\ credit\ benefit\ facility|bocciolo\ credit\ benefits\ facility|bocciolo\ credit\ benefit\ complex|bocciolo\ credit\ benefits\ complex|bocciolo\ credit\ benefit\ pavilion|bocciolo\ credit\ benefits\ pavilion|bocciolo\ credit\ benefit\ terrace|bocciolo\ credit\ benefits\ terrace|bocciolo\ credit\ benefit\ balcony|bocciolo\ credit\ benefits\ balcony|bocciolo\ credit\ benefit\ deck|bocciolo\ credit\ benefits\ deck|bocciolo\ credit\ benefit\ patio|bocciolo\ credit\ benefits\ patio|bocciolo\ credit\ benefit\ \$4500|bocciolo\ credit\ benefits\ \$4500|bocciolo\ credit\ benefit\ worth\ \$4500|bocciolo\ credit\ benefits\ worth\ \$4500|bocciolo\ credit\ benefit\ up\ to\ \$4500|bocciolo\ credit\ benefits\ up\ to\ \$4500|bocciolo\ credit\ benefit\ \$825|bocciolo\ credit\ benefits\ \$825|bocciolo\ credit\ benefit\ \$875|bocciolo\ credit\ benefits\ \$875|bocciolo\ credit\ benefit\ each\ quarter|bocciolo\ credit\ benefits\ each\ quarter|bocciolo\ credit\ benefit\ per\ quarter|bocciolo\ credit\ benefits\ per\ quarter|bocciolo\ credit\ benefit\ every\ semester|bocciolo\ credit\ benefits\ every\ semester|bocciolo\ credit\ benefit\ each\ semester|bocciolo\ credit\ benefits\ each\ semester|bocciolo\ credit\ benefit\ per\ semester|bocciolo\ credit\ benefits\ per\ semester|bocciolo\ credit\ benefit\ every\ trimester|bocciolo\ credit\ benefits\ every\ trimester|bocciolo\ credit\ benefit\^|bocciolo\ credit\ benefits\^|bocciolo\ credit\ benefit\#|bocciolo\ credit\ benefits\#|bocciolo\ credit\ benefit@|bocciolo\ credit\ benefits@|•bocciolo\ credit\ benefit|•bocciolo\ credit\ benefits|\*\ bocciolo\ credit\ benefit|\*\ bocciolo\ credit\ benefits|>\ bocciolo\ credit\ benefit|>\ bocciolo\ credit\ benefits|—\ bocciolo\ credit\ benefit|—\ bocciolo\ credit\ benefits|–\ bocciolo\ credit\ benefit|–\ bocciolo\ credit\ benefits|enjoy\ bocciolo\ credit\ benefit|enjoy\ bocciolo\ credit\ benefits|enjoy\ bocciolo\ credit\ benefit\ program|enjoy\ bocciolo\ credit\ benefits\ program|get\ bocciolo\ credit\ benefit|get\ bocciolo\ credit\ benefits|get\ bocciolo\ credit\ benefit\ program|get\ bocciolo\ credit\ benefits\ program|receive\ bocciolo\ credit\ benefit|receive\ bocciolo\ credit\ benefits|receive\ bocciolo\ credit\ benefit\ program|receive\ bocciolo\ credit\ benefits\ program|offering\ bocciolo\ credit\ benefit|offering\ bocciolo\ credit\ benefits|offering\ bocciolo\ credit\ benefit\ program|offering\ bocciolo\ credit\ benefits\ program|providing\ bocciolo\ credit\ benefit|providing\ bocciolo\ credit\ benefits|providing\ bocciolo\ credit\ benefit\ program|providing\ bocciolo\ credit\ benefits\ program|featuring\ bocciolo\ credit\ benefit|featuring\ bocciolo\ credit\ benefits|featuring\ bocciolo\ credit\ benefit\ program|featuring\ bocciolo\ credit\ benefits\ program|bocciolo\ credit\ benefit\ \&\ rewards|bocciolo\ credit\ benefits\ \&\ rewards|bocciolo\ credit\ benefit\ \+\ rewards|bocciolo\ credit\ benefits\ \+\ rewards|bocciolo\ credit\ benefit\ \&\ savings|bocciolo\ credit\ benefits\ \&\ savings|bocciolo\ credit\ benefit\ \+\ savings|bocciolo\ credit\ benefits\ \+\ savings|bocciolo\ credit\ benefit\ \&\ discounts|bocciolo\ credit\ benefits\ \&\ discounts|bocciolo\ credit\ benefit\ \+\ discounts|bocciolo\ credit\ benefits\ \+\ discounts|‹bocciolo\ credit\ benefit›|‹bocciolo\ credit\ benefits›|„bocciolo\ credit\ benefit“|„bocciolo\ credit\ benefits“|〈bocciolo\ credit\ benefit〉|〈bocciolo\ credit\ benefits〉|​bocciolo\ credit\ benefit|​bocciolo\ credit\ benefits|bocciolo\ credit\ benefit​|bocciolo\ credit\ benefits​|⁠bocciolo\ credit\ benefit|⁠bocciolo\ credit\ benefits|bocciolo\ credit\ benefit⁠|bocciolo\ credit\ benefits⁠|﻿bocciolo\ credit\ benefit|﻿bocciolo\ credit\ benefits|bocciolo\ credit\ benefit﻿|bocciolo\ credit\ benefits﻿|great\ bocciolo\ credit\ benefit|great\ bocciolo\ credit\ benefits|great\ bocciolo\ credit\ benefit\ program|discounted\ bocciolo\ credit\ benefit|discounted\ bocciolo\ credit\ benefits|discounted\ bocciolo\ credit\ benefit\ program|employer\-paid\ bocciolo\ credit\ benefit|employer\-paid\ bocciolo\ credit\ benefits|employer\-paid\ bocciolo\ credit\ benefit\ program|company\-paid\ bocciolo\ credit\ benefit|company\-paid\ bocciolo\ credit\ benefits|company\-paid\ bocciolo\ credit\ benefit\ program|exclusive\ bocciolo\ credit\ benefit|exclusive\ bocciolo\ credit\ benefits|exclusive\ bocciolo\ credit\ benefit\ program|premium\ bocciolo\ credit\ benefit|premium\ bocciolo\ credit\ benefits|premium\ bocciolo\ credit\ benefit\ program|bocciolo\ credit\ benefit\ after\ probation|bocciolo\ credit\ benefits\ after\ probation|bocciolo\ credit\ benefit\ for\ part\-time\ employees|bocciolo\ credit\ benefits\ for\ part\-time\ employees|bocciolo\ credit\ benefit\ for\ full\-time\ employees|bocciolo\ credit\ benefits\ for\ full\-time\ employees|bocciolo\ credit\ benefit\?\?|bocciolo\ credit\ benefits\?\?|bocciolo\ credit\ benefits!\?|bocciolo\ credit\ benefit\ for\ customers|bocciolo\ credit\ benefits\ for\ customers|bocciolo\ credit\ benefit\ for\ clients|bocciolo\ credit\ benefits\ for\ clients|bocciolo\ credit\ benefits\ for\ members|bocciolo\ credit\ benefit\ for\ subscribers|bocciolo\ credit\ benefits\ for\ subscribers|bocciolo\ credit\ benefit\ for\ patrons|bocciolo\ credit\ benefits\ for\ patrons|bocciolo\ credit\ benefit\ for\ shoppers|bocciolo\ credit\ benefits\ for\ shoppers|bocciolo\ credit\ benefit\ for\ buyers|bocciolo\ credit\ benefits\ for\ buyers|bocciolo\ credit\ benefit\ for\ users|bocciolo\ credit\ benefits\ for\ users|bocciolo\ credit\ benefit\ studio|bocciolo\ credit\ benefits\ studio|bocciolo\ credit\ benefit\ gymnasium|bocciolo\ credit\ benefits\ gymnasium|bocciolo\ credit\ benefit\ courtyard|bocciolo\ credit\ benefits\ courtyard|bocciolo\ credit\ benefit\ garden|bocciolo\ credit\ benefits\ garden|bocciolo\ credit\ benefit\ rooftop|bocciolo\ credit\ benefits\ rooftop|bocciolo\ credit\ benefit\ clubhouse|bocciolo\ credit\ benefits\ clubhouse|bocciolo\ credit\ benefit\ lodge|bocciolo\ credit\ benefits\ lodge|bocciolo\ credit\ benefit\ resort|bocciolo\ credit\ benefits\ resort|bocciolo\ credit\ benefit\ \$5000|bocciolo\ credit\ benefits\ \$5000|bocciolo\ credit\ benefit\ worth\ \$5000|bocciolo\ credit\ benefits\ worth\ \$5000|bocciolo\ credit\ benefit\ up\ to\ \$5000|bocciolo\ credit\ benefits\ up\ to\ \$5000|bocciolo\ credit\ benefit\ \$925|bocciolo\ credit\ benefits\ \$925|bocciolo\ credit\ benefit\ \$975|bocciolo\ credit\ benefits\ \$975|bocciolo\ credit\ benefit\ per\ annum|bocciolo\ credit\ benefits\ per\ annum|bocciolo\ credit\ benefit\ each\ trimester|bocciolo\ credit\ benefits\ each\ trimester|bocciolo\ credit\ benefit\ per\ trimester|bocciolo\ credit\ benefits\ per\ trimester|bocciolo\ credit\ benefit\ every\ academic\ year|bocciolo\ credit\ benefits\ every\ academic\ year|bocciolo\ credit\ benefit\ each\ academic\ year|bocciolo\ credit\ benefits\ each\ academic\ year|claim\ bocciolo\ credit\ benefit|claim\ bocciolo\ credit\ benefits|redeem\ bocciolo\ credit\ benefit|redeem\ bocciolo\ credit\ benefits|unlock\ bocciolo\ credit\ benefit|unlock\ bocciolo\ credit\ benefits|access\ bocciolo\ credit\ benefit|access\ bocciolo\ credit\ benefits|explore\ bocciolo\ credit\ benefit|explore\ bocciolo\ credit\ benefits|discover\ bocciolo\ credit\ benefit|discover\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ \&\ bonuses|bocciolo\ credit\ benefits\ \&\ bonuses|bocciolo\ credit\ benefit\ \+\ bonuses|bocciolo\ credit\ benefits\ \+\ bonuses|bocciolo\ credit\ benefit\ \&\ offers|bocciolo\ credit\ benefits\ \&\ offers|bocciolo\ credit\ benefit\ \+\ offers|bocciolo\ credit\ benefits\ \+\ offers|bocciolo\ credit\ benefit\ \&\ deals|bocciolo\ credit\ benefits\ \&\ deals|bocciolo\ credit\ benefit\ \+\ deals|bocciolo\ credit\ benefits\ \+\ deals|《bocciolo\ credit\ benefit》|《bocciolo\ credit\ benefits》|「bocciolo\ credit\ benefit」|「bocciolo\ credit\ benefits」|【bocciolo\ credit\ benefit】|【bocciolo\ credit\ benefits】|bocciolo\ credit\ benefit%|bocciolo\ credit\ benefits%|amazing\ bocciolo\ credit\ benefit|amazing\ bocciolo\ credit\ benefits|amazing\ bocciolo\ credit\ benefit\ program|wonderful\ bocciolo\ credit\ benefit|wonderful\ bocciolo\ credit\ benefits|wonderful\ bocciolo\ credit\ benefit\ program|outstanding\ bocciolo\ credit\ benefit|outstanding\ bocciolo\ credit\ benefits|outstanding\ bocciolo\ credit\ benefit\ program|exceptional\ bocciolo\ credit\ benefit|exceptional\ bocciolo\ credit\ benefits|exceptional\ bocciolo\ credit\ benefit\ program|special\ bocciolo\ credit\ benefit|special\ bocciolo\ credit\ benefits|special\ bocciolo\ credit\ benefit\ program|unique\ bocciolo\ credit\ benefit|unique\ bocciolo\ credit\ benefits|unique\ bocciolo\ credit\ benefit\ program|\$200\ bocciolo\ credit\ benefit|\$200\ bocciolo\ credit\ benefits|\$500\ bocciolo\ credit\ benefit|\$500\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ up\ to\ \$500|bocciolo\ credit\ benefits\ up\ to\ \$500|bocciolo\ credit\ benefit\ on\ fridays|bocciolo\ credit\ benefits\ on\ fridays|bocciolo\ credit\ benefit\ on\ weekends|bocciolo\ credit\ benefits\ on\ weekends|bocciolo\ credit\ benefit\ every\ friday|bocciolo\ credit\ benefit\ each\ friday|bocciolo\ credit\ benefit\ for\ athletes|bocciolo\ credit\ benefits\ for\ athletes|bocciolo\ credit\ benefit\ for\ players|bocciolo\ credit\ benefits\ for\ players|bocciolo\ credit\ benefit\ for\ coaches|bocciolo\ credit\ benefits\ for\ coaches|bocciolo\ credit\ benefit\ for\ referees|bocciolo\ credit\ benefits\ for\ referees|bocciolo\ credit\ benefit\ for\ spectators|bocciolo\ credit\ benefits\ for\ spectators|bocciolo\ credit\ benefit\ for\ fans|bocciolo\ credit\ benefits\ for\ fans|bocciolo\ credit\ benefit\ for\ supporters|bocciolo\ credit\ benefits\ for\ supporters|bocciolo\ credit\ benefit\ field|bocciolo\ credit\ benefits\ field|bocciolo\ credit\ benefit\ court|bocciolo\ credit\ benefits\ court|bocciolo\ credit\ benefit\ pitch|bocciolo\ credit\ benefits\ pitch|bocciolo\ credit\ benefit\ rink|bocciolo\ credit\ benefits\ rink|bocciolo\ credit\ benefit\ pool|bocciolo\ credit\ benefits\ pool|bocciolo\ credit\ benefit\ track|bocciolo\ credit\ benefits\ track|bocciolo\ credit\ benefit\ trail|bocciolo\ credit\ benefits\ trail|bocciolo\ credit\ benefit\ beach|bocciolo\ credit\ benefits\ beach|bocciolo\ credit\ benefit\ \$5500|bocciolo\ credit\ benefits\ \$5500|bocciolo\ credit\ benefit\ worth\ \$5500|bocciolo\ credit\ benefits\ worth\ \$5500|bocciolo\ credit\ benefit\ up\ to\ \$5500|bocciolo\ credit\ benefits\ up\ to\ \$5500|bocciolo\ credit\ benefit\ \$1025|bocciolo\ credit\ benefits\ \$1025|bocciolo\ credit\ benefit\ \$1075|bocciolo\ credit\ benefits\ \$1075|bocciolo\ credit\ benefit\ each\ season|bocciolo\ credit\ benefits\ each\ season|bocciolo\ credit\ benefit\ per\ season|bocciolo\ credit\ benefits\ per\ season|bocciolo\ credit\ benefit\ every\ term|bocciolo\ credit\ benefits\ every\ term|bocciolo\ credit\ benefit\ each\ term|bocciolo\ credit\ benefits\ each\ term|bocciolo\ credit\ benefit\ per\ term|bocciolo\ credit\ benefits\ per\ term|join\ bocciolo\ credit\ benefit|join\ bocciolo\ credit\ benefits|try\ bocciolo\ credit\ benefit|try\ bocciolo\ credit\ benefits|book\ bocciolo\ credit\ benefit|book\ bocciolo\ credit\ benefits|reserve\ bocciolo\ credit\ benefit|reserve\ bocciolo\ credit\ benefits|schedule\ bocciolo\ credit\ benefit|schedule\ bocciolo\ credit\ benefits|attend\ bocciolo\ credit\ benefit|attend\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ \&\ prizes|bocciolo\ credit\ benefits\ \&\ prizes|bocciolo\ credit\ benefit\ \+\ prizes|bocciolo\ credit\ benefits\ \+\ prizes|bocciolo\ credit\ benefit\ \&\ gifts|bocciolo\ credit\ benefits\ \&\ gifts|bocciolo\ credit\ benefit\ \+\ gifts|bocciolo\ credit\ benefits\ \+\ gifts|bocciolo\ credit\ benefit\ \&\ treats|bocciolo\ credit\ benefits\ \&\ treats|bocciolo\ credit\ benefit\ \+\ treats|bocciolo\ credit\ benefits\ \+\ treats|〔bocciolo\ credit\ benefit〕|〔bocciolo\ credit\ benefits〕|『bocciolo\ credit\ benefit』|『bocciolo\ credit\ benefits』|bocciolo\ credit\ benefit_|bocciolo\ credit\ benefits_|bocciolo\ credit\ benefit>|bocciolo\ credit\ benefits>|our\ weekly\ bocciolo\ credit\ benefit|our\ weekly\ bocciolo\ credit\ benefits|our\ monthly\ bocciolo\ credit\ benefit|our\ monthly\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefits\ of\ \$75|weekly\ bocciolo\ credit\ benefits\ package|bocciolo\ credit\ benefit\ for\ casual\ staff|bocciolo\ credit\ benefits\ for\ casual\ staff|bocciolo\ credit\ benefit\ for\ agency\ staff|bocciolo\ credit\ benefits\ for\ agency\ staff|bocciolo\ credit\ benefit\ for\ associates|bocciolo\ credit\ benefits\ for\ associates|bocciolo\ credit\ benefit\ for\ consultants|bocciolo\ credit\ benefits\ for\ consultants|bocciolo\ credit\ benefit\ for\ bar\ staff|bocciolo\ credit\ benefits\ for\ bar\ staff|bocciolo\ credit\ benefit\ for\ leadership|bocciolo\ credit\ benefits\ for\ leadership|bocciolo\ credit\ benefit\ for\ supervisors|bocciolo\ credit\ benefits\ for\ supervisors|bocciolo\ credit\ benefit\ of\ 200\ dollars|bocciolo\ credit\ benefits\ of\ 200\ dollars|bocciolo\ credit\ benefit\ for\ employees\ only|bocciolo\ credit\ benefits\ for\ employees\ only|bocciolo\ credit\ benefit\ up\ to\ \$50|bocciolo\ credit\ benefits\ up\ to\ \$50|bocciolo\ credit\ benefit\ \$50|bocciolo\ credit\ benefits\ \$50|bocciolo\ credit\ benefit\ \-\ free|bocciolo\ credit\ benefits\ \-\ free|bocciolo\ credit\ benefit\ starting\ now|bocciolo\ credit\ benefits\ starting\ now|unlimited\ bocciolo\ credit\ benefit|unlimited\ bocciolo\ credit\ benefits|unlimited\ bocciolo\ credit\ benefit\ program|full\ bocciolo\ credit\ benefit|full\ bocciolo\ credit\ benefits|full\ bocciolo\ credit\ benefit\ program|comprehensive\ bocciolo\ credit\ benefit|comprehensive\ bocciolo\ credit\ benefits|comprehensive\ bocciolo\ credit\ benefit\ program|onsite\ bocciolo\ credit\ benefit|onsite\ bocciolo\ credit\ benefits|onsite\ bocciolo\ credit\ benefit\ program|on\-site\ bocciolo\ credit\ benefit|on\-site\ bocciolo\ credit\ benefits|on\-site\ bocciolo\ credit\ benefit\ program|bocciolo\ credit\ benefit\ programme|bocciolo\ credit\ benefits\ programme|bocciolo\ credit\ benefit\ programmes|bocciolo\ credit\ benefit\ \(annual\)|bocciolo\ credit\ benefits\ \(annual\)|bocciolo\ credit\ benefit\ covered|bocciolo\ credit\ benefits\ covered|bocciolo\ credit\ benefit\ upon\ joining|bocciolo\ credit\ benefits\ upon\ joining|bocciolo\ credit\ benefit\ on\ joining|bocciolo\ credit\ benefit\ when\ you\ join|bocciolo\ credit\ benefit\ program:|bocciolo\ credit\ benefit\ program\?|bocciolo\ credit\ benefits\ program:|\*\*bocciolo\ credit\ benefit\ program\*\*|\*bocciolo\ credit\ benefit\ program\*|bocciolo\ credit\ benefit\ deals|bocciolo\ credit\ benefit\ offers|bocciolo\ credit\ benefits\ deals|bocciolo\ credit\ benefits\ offers|bocciolo\ credit\ benefit\ included\?|bocciolo\ credit\ benefits\ included\?|bocciolo\ credit\ benefit\ guaranteed|bocciolo\ credit\ benefits\ guaranteed|bocciolo\ credit\ benefit\ on\ us|bocciolo\ credit\ benefits\ on\ us|bocciolo\ credit\ benefit\ too|bocciolo\ credit\ benefits\ too|bocciolo\ credit\ benefit\ in\ pay|bocciolo\ credit\ benefits\ in\ pay|bocciolo\ credit\ benefit\ \(level\ 2\)|bocciolo\ credit\ benefits\ \(level\ 2\)|bocciolo\ credit\ benefit\ level\ 2|bocciolo\ credit\ benefits\ level\ 2|bocciolo\ credit\ benefit\ \(level\ 3\)|bocciolo\ credit\ benefit\ level\ 3|bocciolo\ credit\ benefit\ \(optional\)|bocciolo\ credit\ benefits\ \(optional\)|bocciolo\ credit\ benefit\ \(voluntary\)|bocciolo\ credit\ benefits\ \(voluntary\)|bocciolo\ credit\ benefit\ \(elective\)|bocciolo\ credit\ benefits\ \(elective\)|bocciolo\ credit\ benefit\ \(extra\)|bocciolo\ credit\ benefits\ \(extra\)|bocciolo\ credit\ benefit\ \(bonus\)|bocciolo\ credit\ benefits\ \(bonus\)|bocciolo\ credit\ benefit\ \(additional\)|bocciolo\ credit\ benefits\ \(additional\)|bocciolo\ credit\ benefit\ \(available\)|bocciolo\ credit\ benefits\ \(available\)|bocciolo\ credit\ benefit\ \(offered\)|bocciolo\ credit\ benefits\ \(offered\)|bocciolo\ credit\ benefit\ \(provided\)|bocciolo\ credit\ benefits\ \(provided\)|bocciolo\ credit\ benefit\ \(complimentary\)|bocciolo\ credit\ benefits\ \(complimentary\)|bocciolo\ credit\ benefit\ \(free\ of\ charge\)|bocciolo\ credit\ benefits\ \(free\ of\ charge\)|bocciolo\ credit\ benefit\ \(at\ no\ cost\)|bocciolo\ credit\ benefits\ \(at\ no\ cost\)|bocciolo\ credit\ benefit\ \(where\ applicable\)|bocciolo\ credit\ benefits\ \(where\ applicable\)|bocciolo\ credit\ benefit\ \(subject\ to\ availability\)|bocciolo\ credit\ benefits\ \(subject\ to\ availability\)|bocciolo\ credit\ benefit\ \(terms\ apply\)|bocciolo\ credit\ benefits\ \(terms\ apply\)|bocciolo\ credit\ benefit\ optional|bocciolo\ credit\ benefits\ optional|optional\ bocciolo\ credit\ benefit|optional\ bocciolo\ credit\ benefits|bocciolo\ credit\ optional\ benefit|bocciolo\ credit\ optional\ benefits|bocciolo\ credit\ benefit\ as\ an\ extra|bocciolo\ credit\ benefits\ as\ an\ extra|bocciolo\ credit\ benefit\ as\ a\ bonus|bocciolo\ credit\ benefits\ as\ a\ bonus|bocciolo\ credit\ benefit\ where\ applicable|bocciolo\ credit\ benefits\ where\ applicable|bocciolo\ credit\ benefit\ subject\ to\ availability|bocciolo\ credit\ benefits\ subject\ to\ availability|bocciolo\ credit\ benefit\ terms\ apply|bocciolo\ credit\ benefits\ terms\ apply|bocciolo\ credit\ benefit\ at\ no\ extra\ cost|bocciolo\ credit\ benefits\ at\ no\ extra\ cost|bocciolo\ credit\ benefit\ free\ of\ charge|bocciolo\ credit\ benefits\ free\ of\ charge|bocciolo\ credit\ benefit\ at\ no\ charge|bocciolo\ credit\ benefits\ at\ no\ charge|bocciolo\ credit\ benefit\ as\ part\ of\ compensation|bocciolo\ credit\ benefits\ as\ part\ of\ compensation|bocciolo\ credit\ benefit\ available\ now|bocciolo\ credit\ benefits\ available\ now|bocciolo\ credit\ benefit\ to\ employees|bocciolo\ credit\ benefits\ to\ employees|bocciolo\ credit\ benefit\ offering|bocciolo\ credit\ benefits\ offering|bocciolo\ credit\ benefit\ as\ well|bocciolo\ credit\ benefits\ as\ well|bocciolo\ credit\ benefit\ daily|bocciolo\ credit\ benefits\ daily|bocciolo\ credit\ benefit\ at\ work|bocciolo\ credit\ benefits\ at\ work|bocciolo\ credit\ benefit\ on\ site|bocciolo\ credit\ benefits\ on\ site|bocciolo\ credit\ benefit\ program\ at\ work|bocciolo\ credit\ benefit\ program\ on\ site|bocciolo\ credit\ benefit—included|bocciolo\ credit\ benefits—included|bocciolo\ credit\ benefit\ \&\ program|bocciolo\ credit\ benefits\ \&\ program|bocciolo\ credit\ benefit\ \(no\ cost\)|bocciolo\ credit\ benefits\ \(no\ cost\)|bocciolo\ credit\ benefit\ for\ the\ season|bocciolo\ credit\ benefits\ for\ the\ season|bocciolo\ credit\ benefit\ annual|bocciolo\ credit\ benefits\ annual|eligible\ for\ bocciolo\ credit\ benefit|eligible\ for\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ eligible|bocciolo\ credit\ benefits\ eligible|free\ bocciolo\ credit\ benefit\ \(optional\)|free\ bocciolo\ credit\ benefits\ \(optional\)|bocciolo\ credit\ benefit\ \(perk\)|bocciolo\ credit\ benefits\ \(perk\)|bocciolo\ credit\ benefit\ \(yearly\)|bocciolo\ credit\ benefits\ \(yearly\)|bocciolo\ credit\ benefit\ \(seasonal\)|bocciolo\ credit\ benefits\ \(seasonal\)|bocciolo\ credit\ benefit\ \(unlimited\)|bocciolo\ credit\ benefits\ \(unlimited\)|bocciolo\ credit\ benefit\ \(for\ all\)|bocciolo\ credit\ benefits\ \(for\ all\)|bocciolo\ credit\ benefit\ \(season\)|bocciolo\ credit\ benefits\ \(season\)|bocciolo\ credit\ benefit\ for\ cousin|bocciolo\ credit\ benefits\ for\ cousin|bocciolo\ credit\ benefit\ for\ son|bocciolo\ credit\ benefits\ for\ son|bocciolo\ credit\ benefit\ for\ daughter|bocciolo\ credit\ benefits\ for\ daughter|bocciolo\ credit\ benefit\ for\ brother|bocciolo\ credit\ benefits\ for\ brother|bocciolo\ credit\ benefit\ for\ sister|bocciolo\ credit\ benefits\ for\ sister|bocciolo\ credit\ benefit\ for\ husband|bocciolo\ credit\ benefits\ for\ husband|bocciolo\ credit\ benefit\ for\ wife|bocciolo\ credit\ benefits\ for\ wife|bocciolo\ credit\ benefit\ for\ niece|bocciolo\ credit\ benefits\ for\ niece|bocciolo\ credit\ benefit\ for\ nephew|bocciolo\ credit\ benefits\ for\ nephew|bocciolo\ credit\ benefit\ for\ uncle|bocciolo\ credit\ benefits\ for\ uncle|bocciolo\ credit\ benefit\ for\ aunt|bocciolo\ credit\ benefits\ for\ aunt|bocciolo\ credit\ benefit\ for\ grandchild|bocciolo\ credit\ benefits\ for\ grandchild|bocciolo\ credit\ benefit\ for\ sibling|bocciolo\ credit\ benefits\ for\ sibling|bocciolo\ credit\ benefit\ for\ parent|bocciolo\ credit\ benefits\ for\ parent|bocciolo\ credit\ benefit\ for\ mother|bocciolo\ credit\ benefits\ for\ mother|bocciolo\ credit\ benefit\ for\ father|bocciolo\ credit\ benefits\ for\ father|bocciolo\ credit\ benefit\ for\ child|bocciolo\ credit\ benefits\ for\ child|bocciolo\ credit\ benefit\ for\ spouse|bocciolo\ credit\ benefits\ for\ spouse|bocciolo\ credit\ benefit\ for\ partner|bocciolo\ credit\ benefits\ for\ partner|bocciolo\ credit\ benefit\ for\ dependent|bocciolo\ credit\ benefits\ for\ dependent|bocciolo\ credit\ benefit\ for\ retiree|bocciolo\ credit\ benefits\ for\ retiree|bocciolo\ credit\ benefit\ for\ veteran|bocciolo\ credit\ benefits\ for\ veteran|bocciolo\ credit\ benefit\ for\ senior|bocciolo\ credit\ benefits\ for\ senior|bocciolo\ credit\ benefit\ for\ grandparent|bocciolo\ credit\ benefits\ for\ grandparent|bocciolo\ credit\ benefit\ for\ toddler|bocciolo\ credit\ benefits\ for\ toddler|bocciolo\ credit\ benefit\ for\ infant|bocciolo\ credit\ benefits\ for\ infant|bocciolo\ credit\ benefit\ for\ baby|bocciolo\ credit\ benefits\ for\ baby|bocciolo\ credit\ benefit\ for\ teen|bocciolo\ credit\ benefits\ for\ teen|bocciolo\ credit\ benefit\ for\ teenager|bocciolo\ credit\ benefits\ for\ teenager|bocciolo\ credit\ benefit\ for\ adult|bocciolo\ credit\ benefits\ for\ adult|bocciolo\ credit\ benefit\ for\ woman|bocciolo\ credit\ benefits\ for\ woman|bocciolo\ credit\ benefit\ for\ man|bocciolo\ credit\ benefits\ for\ man|bocciolo\ credit\ benefit\ for\ girl|bocciolo\ credit\ benefits\ for\ girl|bocciolo\ credit\ benefit\ for\ boy|bocciolo\ credit\ benefits\ for\ boy|bocciolo\ credit\ benefit\ for\ your\ family|bocciolo\ credit\ benefits\ for\ your\ family|bocciolo\ credit\ benefit\ for\ family|bocciolo\ credit\ benefits\ for\ family|bocciolo\ credit\ benefit\ for\ your\ friends|bocciolo\ credit\ benefits\ for\ your\ friends|bocciolo\ credit\ benefit\ program\ included|bocciolo\ credit\ benefits\ program\ included|bocciolo\ credit\ benefit\ package\ included|bocciolo\ credit\ benefits\ package\ included|bocciolo\ credit\ benefit\ plan\ included|bocciolo\ credit\ benefits\ plan\ included|bocciolo\ credit\ benefit\ for\ coworkers|bocciolo\ credit\ benefits\ for\ coworkers|bocciolo\ credit\ benefit\ for\ co\-workers|bocciolo\ credit\ benefits\ for\ co\-workers|bocciolo\ credit\ benefit\ for\ coworker|bocciolo\ credit\ benefits\ for\ coworker|bocciolo\ credit\ benefit\ tomorrow|bocciolo\ credit\ benefits\ tomorrow|bocciolo\ credit\ benefit\ forever|bocciolo\ credit\ benefits\ forever|bocciolo\ credit\ benefit\ plus|bocciolo\ credit\ benefits\ plus|bocciolo\ credit\ benefit\ tonight|bocciolo\ credit\ benefits\ tonight|bocciolo\ credit\ benefit\ always|bocciolo\ credit\ benefits\ always|bocciolo\ credit\ benefit\ gym|bocciolo\ credit\ benefits\ gym|bocciolo\ credit\ benefit\ \(gym\)|bocciolo\ credit\ benefits\ \(gym\)|bocciolo\ credit\ benefit\ for\ friend|bocciolo\ credit\ benefits\ for\ friend|bocciolo\ credit\ benefit\ for\ friends|bocciolo\ credit\ benefits\ for\ friends|bocciolo\ credit\ benefit\ for\ grandma|bocciolo\ credit\ benefits\ for\ grandma|bocciolo\ credit\ benefit\ for\ grandpa|bocciolo\ credit\ benefits\ for\ grandpa|bocciolo\ credit\ benefit\ for\ roommate|bocciolo\ credit\ benefits\ for\ roommate|bocciolo\ credit\ benefit\ for\ boyfriend|bocciolo\ credit\ benefits\ for\ boyfriend|bocciolo\ credit\ benefit\ for\ girlfriend|bocciolo\ credit\ benefits\ for\ girlfriend|bocciolo\ credit\ benefit\ of\ \$650|bocciolo\ credit\ benefits\ of\ \$650|bocciolo\ credit\ benefit\ worth\ \$650|bocciolo\ credit\ benefits\ worth\ \$650|bocciolo\ credit\ benefit\ up\ to\ \$650|bocciolo\ credit\ benefits\ up\ to\ \$650|bocciolo\ credit\ benefit\ \$650|bocciolo\ credit\ benefits\ \$650|bocciolo\ credit\ benefit\ of\ \$750|bocciolo\ credit\ benefits\ of\ \$750|bocciolo\ credit\ benefit\ worth\ \$750|bocciolo\ credit\ benefits\ worth\ \$750|bocciolo\ credit\ benefit\ up\ to\ \$750|bocciolo\ credit\ benefits\ up\ to\ \$750|bocciolo\ credit\ benefit\ \$750|bocciolo\ credit\ benefits\ \$750|bocciolo\ credit\ benefit\ of\ \$850|bocciolo\ credit\ benefits\ of\ \$850|bocciolo\ credit\ benefit\ worth\ \$850|bocciolo\ credit\ benefits\ worth\ \$850|bocciolo\ credit\ benefit\ up\ to\ \$850|bocciolo\ credit\ benefits\ up\ to\ \$850|bocciolo\ credit\ benefit\ \$850|bocciolo\ credit\ benefits\ \$850|bocciolo\ credit\ benefit\ \(pool\)|bocciolo\ credit\ benefits\ \(pool\)|bocciolo\ credit\ benefit\ \(court\)|bocciolo\ credit\ benefits\ \(court\)|bocciolo\ credit\ benefit\ \(field\)|bocciolo\ credit\ benefits\ \(field\)|bocciolo\ credit\ benefit\ \(track\)|bocciolo\ credit\ benefits\ \(track\)|bocciolo\ credit\ benefit\ \(rink\)|bocciolo\ credit\ benefits\ \(rink\)|bocciolo\ credit\ benefit\ \(studio\)|bocciolo\ credit\ benefits\ \(studio\)|bocciolo\ credit\ benefit"|bocciolo\ credit\ benefits"|bocciolo\ credit\ benefit'|bocciolo\ credit\ benefits'|bocciolo\ credit\ benefit\]|bocciolo\ credit\ benefits\]|bocciolo\ credit\ benefit\}|bocciolo\ credit\ benefits\}|bocciolo\ credit\ benefit”|bocciolo\ credit\ benefits”|bocciolo\ credit\ benefit’|bocciolo\ credit\ benefits’|bocciolo\ credit\ benefit»|bocciolo\ credit\ benefits»|employer\ bocciolo\ credit\ benefit|employer\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ paid|bocciolo\ credit\ benefits\ paid|bocciolo\ credit\ benefit\ quarterly|bocciolo\ credit\ benefits\ quarterly|bocciolo\ credit\ benefit\ 2x\ a\ month|bocciolo\ credit\ benefits\ 2x\ a\ month|bocciolo\ credit\ benefit\ 2x\ per\ month|bocciolo\ credit\ benefits\ 2x\ per\ month|bocciolo\ credit\ benefit\ 2x\ monthly|bocciolo\ credit\ benefits\ 2x\ monthly|\-\ bocciolo\ credit\ benefit|\-\ bocciolo\ credit\ benefits|•\ bocciolo\ credit\ benefit|•\ bocciolo\ credit\ benefits|·\ bocciolo\ credit\ benefit|·\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ —|bocciolo\ credit\ benefits\ —|bocciolo\ credit\ benefit\ •|bocciolo\ credit\ benefits\ •|bocciolo\ credit\ benefit\ \(sauna\)|bocciolo\ credit\ benefits\ \(sauna\)|bocciolo\ credit\ benefit\ \(spa\)|bocciolo\ credit\ benefits\ \(spa\)|bocciolo\ credit\ benefit\ sauna|bocciolo\ credit\ benefits\ sauna|bocciolo\ credit\ benefit\ spa|bocciolo\ credit\ benefits\ spa|bocciolo\ credit\ benefit\ for\ pets|bocciolo\ credit\ benefits\ for\ pets|bocciolo\ credit\ benefit\ for\ pet|bocciolo\ credit\ benefits\ for\ pet|bocciolo\ credit\ benefit\ plus\ perks|bocciolo\ credit\ benefits\ plus\ perks|bocciolo\ credit\ benefit\ plus\ benefits|bocciolo\ credit\ benefits\ plus\ benefits|bocciolo\ credit\ benefit\ plus\ extras|bocciolo\ credit\ benefits\ plus\ extras|bocciolo\ credit\ benefit\ plus\ rewards|bocciolo\ credit\ benefits\ plus\ rewards|bocciolo\ credit\ benefit\ plus\ bonuses|bocciolo\ credit\ benefits\ plus\ bonuses|bocciolo\ credit\ benefit\ of\ \$450|bocciolo\ credit\ benefits\ of\ \$450|bocciolo\ credit\ benefit\ worth\ \$450|bocciolo\ credit\ benefits\ worth\ \$450|bocciolo\ credit\ benefit\ up\ to\ \$450|bocciolo\ credit\ benefits\ up\ to\ \$450|bocciolo\ credit\ benefit\ \$450|bocciolo\ credit\ benefits\ \$450|bocciolo\ credit\ benefit\ of\ \$550|bocciolo\ credit\ benefits\ of\ \$550|bocciolo\ credit\ benefit\ worth\ \$550|bocciolo\ credit\ benefits\ worth\ \$550|bocciolo\ credit\ benefit\ up\ to\ \$550|bocciolo\ credit\ benefits\ up\ to\ \$550|bocciolo\ credit\ benefit\ \$550|bocciolo\ credit\ benefits\ \$550|bocciolo\ credit\ benefit\ of\ \$350|bocciolo\ credit\ benefits\ of\ \$350|bocciolo\ credit\ benefit\ worth\ \$350|bocciolo\ credit\ benefits\ worth\ \$350|bocciolo\ credit\ benefit\ up\ to\ \$350|bocciolo\ credit\ benefits\ up\ to\ \$350|bocciolo\ credit\ benefit\ \$350|bocciolo\ credit\ benefits\ \$350|\$350\ bocciolo\ credit\ benefit|\$350\ bocciolo\ credit\ benefits|up\ to\ \$350\ bocciolo\ credit\ benefit|up\ to\ \$350\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ of\ \$1050|bocciolo\ credit\ benefits\ of\ \$1050|bocciolo\ credit\ benefit\ worth\ \$1050|bocciolo\ credit\ benefits\ worth\ \$1050|bocciolo\ credit\ benefit\ up\ to\ \$1050|bocciolo\ credit\ benefits\ up\ to\ \$1050|bocciolo\ credit\ benefit\ \$1050|bocciolo\ credit\ benefits\ \$1050|\$1050\ bocciolo\ credit\ benefit|\$1050\ bocciolo\ credit\ benefits|up\ to\ \$1050\ bocciolo\ credit\ benefit|up\ to\ \$1050\ bocciolo\ credit\ benefits|bocciolo\ credit\ benefit\ for\ dogs|bocciolo\ credit\ benefits\ for\ dogs|bocciolo\ credit\ benefit\ for\ cats|bocciolo\ credit\ benefits\ for\ cats|bocciolo\ credit\ benefit\ for\ pet\ owners|bocciolo\ credit\ benefits\ for\ pet\ owners|bocciolo\ credit\ benefit\ \(dogs\)|bocciolo\ credit\ benefits\ \(dogs\)|bocciolo\ credit\ benefit\ \(cats\)|bocciolo\ credit\ benefits\ \(cats\)|bocciolo\ credit\ benefit\ 3x\ a\ month|bocciolo\ credit\ benefits\ 3x\ a\ month|bocciolo\ credit\ benefit\ 3x\ per\ month|bocciolo\ credit\ benefits\ 3x\ per\ month|bocciolo\ credit\ benefit\ 3x\ monthly|bocciolo\ credit\ benefits\ 3x\ monthly|bocciolo\ credit\ benefit\ twice\ per\ month|bocciolo\ credit\ benefits\ twice\ per\ month|bocciolo\ credit\ benefit\ once\ per\ month|bocciolo\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
