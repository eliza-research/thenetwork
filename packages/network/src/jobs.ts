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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:slamball\ ticket\ benefit|slamball\ ticket\ benefit\ program|slamball\ ticket\ provided\ benefit|slamball\ ticket\ allowance\ benefit|slamball\ ticket\ stipend\ benefit|slamball\ ticket\ coverage\ benefit|slamball\ ticket\ perk\ benefit\ program|slamball\ ticket\ access\ benefit\ program|slamball\ ticket\ benefit\ provided|employee\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ program\ provided|slamball\ ticket\ benefits|slamball\ ticket\ benefit\ included|slamball\ ticket\ benefit\ package|includes\ slamball\ ticket\ benefit|free\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\-program|slamball\-ticket\ benefit\-program|slamball\ ticket\ benefit\ plan|slamball\ ticket\ benefit\ offered|slamball\ ticket\ benefits\ program|slamball\ ticket\-benefit|slamball\-ticket\ benefit|slamball\-ticket\-benefit|slamball\ ticket\-benefit\ program|slamball\ ticket\ benefits\ package|employee\ slamball\ ticket\ benefits|slamball\ ticket\ benefits\ included|slamball\-ticket\ benefits|slamball\ ticket\ benefits\ plan|slamball\ ticket\ benefits\ offered|includes\ slamball\ ticket\ benefits|free\ slamball\ ticket\ benefits|a\ slamball\ ticket\ benefit|the\ slamball\ ticket\ benefit|\(slamball\ ticket\ benefit\)|slamball\ ticket\ benefit\?|slamball\ ticket\ benefit:|slamball–ticket\ benefit|a\ slamball\ ticket\ benefits|the\ slamball\ ticket\ benefits|free\ slamball\ ticket\ benefits\ program|includes\ slamball\ ticket\ benefit\ program|free\ slamball\ ticket\ benefit\ program|slamball\ ticket\ benefit\ available|slamball\ ticket\ benefits\ available|our\ slamball\ ticket\ benefit|with\ slamball\ ticket\ benefit|slamball\ ticket–benefit|slamball\ ticket\ benefit\ for\ employees|slamball\ ticket\ benefits\ for\ employees|slamball\ ticket\ benefit\ for\ staff|slamball\ ticket\ benefits\ for\ staff|slamball\ ticket\ benefit\ for\ all\ staff|slamball\ ticket\ benefits\ for\ all\ staff|slamball—ticket\ benefit|slamball\ ticket—benefit|slamball—ticket\ benefits|slamball\ ticket—benefits|slamball–ticket\ benefits|slamball\ ticket–benefits|slamball\ ticket\-benefits|slamball\-ticket\-benefits|slamball\ ticket\-benefits\ program|slamball\-ticket\ benefits\ program|slamball\ ticket\ benefit\ for\ all\ employees|slamball\ ticket\ benefits\ for\ all\ employees|slamball\-ticket\ benefit\ program|slamball\-ticket\ benefit\ plan|slamball\-ticket\ benefits\ plan|slamball\ ticket\ benefit\ programs|slamball\ ticket\ benefits\ programs|slamball\ ticket\ benefits\-program|slamball–ticket\ benefit\ program|slamball—ticket\ benefit\ program|a\ slamball\ ticket\ benefit\ program|the\ slamball\ ticket\ benefit\ program|a\ slamball\ ticket\ benefits\ program|slamball–ticket–benefit|slamball–ticket–benefits|slamball—ticket—benefit|slamball\ ticket\ benefit\ for\ team|slamball\ ticket\ benefits\ for\ team|slamball\ ticket\ benefit\ for\ the\ team|slamball\ ticket\ benefits\ for\ the\ team|including\ slamball\ ticket\ benefit|including\ slamball\ ticket\ benefits|includes\ a\ slamball\ ticket\ benefit|includes\ the\ slamball\ ticket\ benefit|including\ a\ slamball\ ticket\ benefit|including\ the\ slamball\ ticket\ benefit|your\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ packages|slamball\ ticket\ benefit\ plans|slamball\ ticket\ benefits\ packages|slamball\ ticket\ benefits\ plans|slamball\ ticket\ benefit\ for\ everyone|slamball\ ticket\ benefits\ for\ everyone|slamball\ ticket\ benefit\ for\ members|slamball\ ticket\ benefit\ for\ workers|slamball—ticket—benefits|slamball\ ticket\ benefit\ for\ team\ members|slamball\ ticket\ benefit\ for\ colleagues|slamball\ ticket\ benefits\ for\ colleagues|slamball\ ticket\ benefit\ for\ teammates|slamball\ ticket\ benefits\ for\ teammates|slamball\ ticket\ benefits\ for\ workers|slamball\ ticket\ benefit\ for\ all\ workers|slamball\ ticket\ benefit\ for\ personnel|slamball\ ticket\ benefits\ for\ personnel|slamball\ ticket\ benefits\ for\ all\ workers|slamball\ ticket\ benefits\ for\ all\ members|slamball\ ticket\ benefit\ for\ all\ members|slamball\ ticket\ benefit\ program\ for\ employees|slamball\ ticket\ benefits\ program\ for\ employees|slamball\ ticket\ benefit\ plan\ for\ staff|slamball\ ticket\ benefits\ plan\ for\ staff|slamball\ ticket\ benefit\ program\ for\ staff|slamball\ ticket\ benefit\ plan\ for\ employees|slamball\ ticket\ benefits\ program\ for\ staff|slamball\ ticket\ benefits\ plan\ for\ employees|slamball\ ticket\ benefit\ for\ our\ staff|slamball\ ticket\ benefits\ for\ our\ staff|slamball\ ticket\ benefit\ for\ our\ team|slamball\ ticket\ benefits\ for\ our\ team|slamball\ ticket\ benefit\ for\ our\ employees|employee\ slamball\ ticket\ benefit\ program|employee\ slamball\ ticket\ benefits\ program|employee\ slamball\ ticket\ benefit\ plan|employees\ slamball\ ticket\ benefit\ program|staff\ slamball\ ticket\ benefit\ program|monthly\ slamball\ ticket\ benefit|monthly\ slamball\ ticket\ benefits|monthly\ slamball\ ticket\ benefit\ program|monthly\ slamball\ ticket\ benefits\ program|monthly\ slamball\ ticket\ benefit\ plan|monthly\ slamball\ ticket\ benefits\ plan|free\ slamball\ ticket\ benefit\ plan|free\ slamball\ ticket\ benefits\ plan|slamball\ ticket\ benefit\ plan\ provided|slamball\ ticket\ benefits\ plan\ provided|slamball\ ticket\ benefit\ package\ provided|our\ slamball\ ticket\ benefits|slamball\-ticket\ benefit\ for\ staff|slamball\-ticket\ benefits\ for\ staff|slamball\-ticket\ benefit\ for\ employees|slamball\-ticket\ benefit\ for\ team|slamball\-ticket\ benefit\ for\ all\ employees|slamball\-ticket\ benefit\ for\ all\ staff|slamball\ ticket\ benefit\ for\ contractors|slamball\ ticket\ benefits\ for\ contractors|slamball\ ticket\ benefit\ scheme|slamball\ ticket\ benefits\ scheme|a\ slamball\-ticket\-benefit|a\ slamball\-ticket\ benefit|a\ slamball\ ticket\-benefit|the\ slamball\-ticket\-benefit|the\ slamball\-ticket\ benefits|the\ slamball\ ticket\-benefits|the\ slamball\-ticket\-benefits|slamball\-ticket\ benefits\ programs|slamball\-ticket\-benefits\ programs|slamball\ ticket\-benefits\ programs|annual\ slamball\ ticket\ benefit|annual\ slamball\ ticket\ benefits|annual\ slamball\ ticket\ benefit\ program|annual\ slamball\ ticket\ benefit\ plan|slamball\ ticket\ benefit\ for\ interns|slamball\ ticket\ benefits\ for\ interns|slamball\ ticket\ benefit\ program\ for\ interns|generous\ slamball\ ticket\ benefit|generous\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ for\ you|slamball\ ticket\ benefits\ for\ you|with\ a\ slamball\ ticket\ benefit|with\ a\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ program\ for\ team|slamball\ ticket\ benefits\ program\ for\ team|slamball\ ticket\ benefit\ plan\ for\ team|slamball\ ticket\ benefits\ plan\ for\ team|slamball\ ticket\ benefit\ program\ for\ the\ team|slamball\ ticket\ benefit\ plan\ for\ the\ team|slamball\ ticket\ benefit\ program\ for\ our\ team|slamball\ ticket\ benefit\ plan\ for\ our\ team|slamball\ ticket\ benefit\ package\ for\ team|slamball\ ticket\ benefits\ package\ for\ team|slamball\ ticket\ benefit\ programs\ for\ team|slamball\ ticket\ benefit\ plans\ for\ team|slamball\ ticket\ benefit\ for\ new\ hires|slamball\ ticket\ benefits\ for\ new\ hires|slamball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ slamball\ ticket\ benefit|quarterly\ slamball\ ticket\ benefits|quarterly\ slamball\ ticket\ benefit\ program|quarterly\ slamball\ ticket\ benefit\ plan|slamball\ tickets\ benefit|slamball\ tickets\ benefits|slamball\ ticket\ benefit\ monthly|slamball\ ticket\ benefits\ monthly|wellness\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\.\.\.|slamball\ ticket\ benefit\ program\ for\ all\ employees|slamball\ ticket\ benefit\ plan\ for\ all\ staff|slamball\ ticket\ benefit\ package\ for\ employees|slamball\ ticket\ benefit\ program\ for\ contractors|slamball\ ticket\ benefit\ scheme\ for\ employees|slamball\ ticket\ benefit\ for\ all\ team\ members|slamball\ ticket\ benefit\ available\ for\ employees|slamball\ ticket\ benefit\ included\ for\ staff|slamball\ ticket\ benefit\ stipend|slamball\ ticket\ benefit\ of\ \$100|slamball\ ticket\ benefits\ program\ for\ all\ employees|slamball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ slamball\ ticket\ benefit|free\ monthly\ slamball\ ticket\ benefits|monthly\ free\ slamball\ ticket\ benefit|free\ weekly\ slamball\ ticket\ benefit|free\ annual\ slamball\ ticket\ benefit|free\ quarterly\ slamball\ ticket\ benefit|weekly\ slamball\ ticket\ benefit|weekly\ slamball\ ticket\ benefits|daily\ slamball\ ticket\ benefit|daily\ slamball\ ticket\ benefits|generous\ slamball\ ticket\ benefit\ program|generous\ slamball\ ticket\ benefits\ program|generous\ slamball\ ticket\ benefit\ plan|generous\ slamball\ ticket\ benefit\ package|monthly\ slamball\ ticket\ benefit\ package|monthly\ slamball\ ticket\ benefits\ package|annual\ slamball\ ticket\ benefit\ package|quarterly\ slamball\ ticket\ benefit\ package|weekly\ slamball\ ticket\ benefit\ package|monthly\ slamball\ ticket\ stipend\ benefit|slamball\ ticket\ benefit\ entitlement|slamball\ ticket\ benefits\ entitlement|slamball\ ticket\ benefit\ offer|slamball\ ticket\ benefits\ offer|slamball\ ticket\ benefit\ perk|slamball\ ticket\ benefits\ perk|slamball\ ticket\ benefit\ available\ for\ staff|slamball\ ticket\ benefit\ \(included\)|slamball\ ticket\ benefits\ \(included\)|free\ slamball\ ticket\ benefit\ for\ staff|free\ slamball\ ticket\ benefits\ for\ staff|free\ slamball\ ticket\ benefit\ for\ employees|free\ slamball\ ticket\ benefits\ for\ employees|free\ slamball\ ticket\ benefit\ for\ team|free\ slamball\ ticket\ benefit\ for\ all\ staff|free\ slamball\ ticket\ benefit\ for\ our\ staff|free\ slamball\ ticket\ benefit\ for\ our\ team|our\ slamball\ ticket\ benefit\ program|our\ slamball\ ticket\ benefits\ program|our\ slamball\ ticket\ benefit\ plan|our\ slamball\ ticket\ benefits\ plan|our\ slamball\ ticket\ benefit\ package|our\ slamball\ ticket\ benefits\ package|your\ slamball\ ticket\ benefit\ program|your\ slamball\ ticket\ benefit\ plan|slamball\ ticket\ benefit\ for\ remote\ staff|slamball\ ticket\ benefits\ for\ remote\ staff|slamball\ ticket\ benefit\ for\ remote\ employees|slamball\ ticket\ benefits\ for\ remote\ employees|slamball\ ticket\ benefit\ for\ remote\ team|slamball\ ticket\ benefit\ for\ remote\ workers|slamball\ ticket\ benefit\ for\ remote\ team\ members|remote\ slamball\ ticket\ benefit|remote\ slamball\ ticket\ benefits|remote\ slamball\ ticket\ benefit\ program|slamball\ ticket\ benefit\ for\ hybrid\ staff|slamball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ for\ on\-site\ staff|staff\ slamball\ ticket\ benefit|staff\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ schemes|slamball\ ticket\ benefits\ schemes|slamball\ ticket\ benefit\ of\ \$50|slamball\ ticket\ benefits\ of\ \$50|slamball\ ticket\ benefit\ of\ \$25|slamball\ ticket\ benefit\ of\ \$200|monthly\ free\ slamball\ ticket\ benefits|free\ monthly\ slamball\ ticket\ benefit\ program|with\ slamball\ ticket\ benefits|with\ the\ slamball\ ticket\ benefit|with\ the\ slamball\ ticket\ benefits|our\ slamball\ ticket\ benefit\ for\ staff|our\ slamball\ ticket\ benefits\ for\ staff|our\ slamball\ ticket\ benefit\ for\ employees|our\ slamball\ ticket\ benefit\ for\ team|your\ slamball\ ticket\ benefit\ for\ staff|slamball\ ticket\ benefits\ provided|slamball\ ticket\ benefit\ provided\ for\ staff|weekly\ slamball\ ticket\ benefit\ program|weekly\ slamball\ ticket\ benefits\ program|weekly\ slamball\ ticket\ benefit\ plan|daily\ slamball\ ticket\ benefit\ program|slamball\ ticket\ benefit\ for\ part\-timers|slamball\ ticket\ benefits\ for\ part\-timers|slamball\ ticket\ benefit\ for\ part\-time\ staff|slamball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ slamball\ ticket\ benefit|complimentary\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ for\ vendors|slamball\ ticket\ benefits\ for\ vendors|slamball\ ticket\ benefit\ onsite|slamball\ ticket\ benefits\ onsite|slamball\ ticket\ benefit\ on\-site|slamball\ ticket\ benefit\ for\ seasonal\ staff|slamball\ ticket\ benefits\ for\ seasonal\ staff|slamball\ ticket\ benefit\ for\ temporary\ staff|slamball\ ticket\ benefits\ for\ temporary\ staff|slamball\ ticket\ benefit\ for\ contract\ staff|slamball\ ticket\ benefits\ for\ contract\ staff|slamball\ ticket\ benefits\ for\ on\-site\ staff|slamball\ ticket\ benefits\ for\ on\-site\ employees|slamball\ ticket\ benefits\ for\ hybrid\ staff|slamball\ ticket\ benefits\ for\ hybrid\ employees|slamball\ ticket\ benefit\ for\ hybrid\ team|slamball\ ticket\ benefits\ for\ hybrid\ team|slamball\ ticket\ benefits\ for\ remote\ workers|slamball\ ticket\ benefit\ for\ on\-site\ team|slamball\ ticket\ benefits\ for\ on\-site\ team|slamball\ ticket\ benefit\ for\ on\-site\ workers|slamball\ ticket\ benefits\ for\ on\-site\ workers|slamball\ ticket\ benefit\ included\ for\ everyone|slamball\ ticket\ benefits\ included\ for\ everyone|slamball\ ticket\ benefit\ \(free\)|slamball\ ticket\ benefits\ \(free\)|slamball\ ticket\ benefit\ for\ seasonal\ employees|slamball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ slamball\ ticket\ benefit|temporary\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ for\ seasonal\ workers|slamball\ ticket\ benefits\ for\ seasonal\ workers|slamball\ ticket\ benefit\ for\ contract\ workers|slamball\ ticket\ benefits\ for\ contract\ workers|slamball\ ticket\ benefit\ for\ hybrid\ workers|slamball\ ticket\ benefits\ for\ hybrid\ workers|slamball\ ticket\ benefit\ options|slamball\ ticket\ benefits\ options|slamball\ ticket\ benefit\ option|slamball\ ticket\ benefit\ for\ volunteers|slamball\ ticket\ benefits\ for\ volunteers|slamball\ ticket\ benefits\?|slamball\ ticket\ benefits:|slamball\ ticket\ benefits\.|slamball\ ticket\ benefits!|slamball\ ticket\ benefits\)|slamball\ ticket\ benefit\ included\ for\ all|employees\ slamball\ ticket\ benefit|employees\ slamball\ ticket\ benefits|a\ slamball\ ticket\ benefit\ for\ employees|a\ slamball\ ticket\ benefit\ for\ staff|the\ slamball\ ticket\ benefit\ for\ employees|the\ slamball\ ticket\ benefit\ for\ staff|slamball\ ticket\ benefit\ for\ the\ whole\ team|slamball\ ticket\ benefits\ for\ the\ whole\ team|slamball\ ticket\ benefit\ for\ everybody|slamball\ ticket\ benefits\ for\ everybody|paid\ slamball\ ticket\ benefit|paid\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ reimbursement|slamball\ ticket\ benefits\ reimbursement|slamball\ ticket\ benefit\ for\ new\ staff|slamball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ slamball\ ticket\ benefit|includes\ generous\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ for\ new\ employees|slamball\ ticket\ benefits\ for\ new\ employees|slamball\ ticket\ benefit\ for\ all|slamball\ ticket\ benefits\ for\ all|slamball\ ticket\ benefit\ for\ the\ staff|slamball\ ticket\ benefits\ for\ the\ staff|slamball\ ticket\ benefit\ for\ the\ employees|slamball\ ticket\ benefits\ for\ the\ employees|slamball\ ticket\ benefit\ for\ people|slamball\ ticket\ benefits\ for\ people|slamball\ ticket\ benefit\ for\ the\ office|slamball\ ticket\ benefits\ for\ the\ office|offers\ slamball\ ticket\ benefit|offers\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ at\ no\ cost|slamball\ ticket\ benefits\ at\ no\ cost|slamball\ ticket\ benefit\ annually|slamball\ ticket\ benefits\ annually|slamball\ ticket\ benefit\ yearly|slamball\ ticket\ benefits\ yearly|slamball\ ticket\ benefit\ for\ staff\ members|slamball\ ticket\ benefits\ for\ staff\ members|slamball\ ticket\ benefit\ of\ \$75|slamball\ ticket\ benefit\ of\ \$150|slamball\ ticket\ benefit\ of\ \$1000|yearly\ slamball\ ticket\ benefit|yearly\ slamball\ ticket\ benefits|we\ offer\ a\ slamball\ ticket\ benefit|we\ offer\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ applies|slamball\ ticket\ benefits\ apply|slamball\ ticket\ benefit\ eligibility|slamball\ ticket\ benefits\ eligibility|slamball\ ticket\ benefit\ for\ freelancers|slamball\ ticket\ benefits\ for\ freelancers|slamball\ ticket\ benefit\ for\ gig\ workers|slamball\ ticket\ benefit\ for\ shift\ workers|slamball\ ticket\ benefit\ for\ night\ staff|slamball\ ticket\ benefit\ for\ weekend\ staff|slamball\ ticket\ benefit\ for\ hourly\ staff|slamball\ ticket\ benefit\ for\ managers|slamball\ ticket\ benefit\ for\ directors|slamball\ ticket\ benefit\ for\ drivers|slamball\ ticket\ benefit\ for\ nurses|slamball\ ticket\ benefit\ for\ trainees|slamball\ ticket\ benefit\ for\ part\-time\ workers|slamball\ ticket\ benefits\ for\ part\-time\ workers|slamball\ ticket\ benefit\ for\ full\-time\ workers|slamball\ ticket\ benefits\ for\ full\-time\ workers|slamball\ ticket\ benefit\ for\ our\ contractors|slamball\ ticket\ benefits\ for\ our\ contractors|slamball\ ticket\ benefit\ of\ \$250|slamball\ ticket\ benefit\ of\ \$300|slamball\ ticket\ benefit\ worth\ \$100|slamball\ ticket\ benefit\ worth\ \$500|slamball\ ticket\ benefit\ up\ to\ \$100|slamball\ ticket\ benefits\ up\ to\ \$100|slamball\ ticket\ benefit\ \(monthly\)|slamball\ ticket\ benefits\ \(monthly\)|slamball\ ticket\ benefit\ \(remote\)|slamball\ ticket\ benefit\ \(for\ employees\)|slamball\ ticket\ benefit\ subsidy|slamball\ ticket\ benefit\ discount|slamball\ ticket\ benefit\ voucher|subsidized\ slamball\ ticket\ benefit|subsidized\ slamball\ ticket\ benefits|company\ slamball\ ticket\ benefit|company\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ –\ program|slamball\ ticket\ benefit\ –\ included|slamball\ ticket\ benefit!!|slamball\ ticket\ benefits!!|slamball\ ticket\ benefit!\?|slamball\ ticket\ benefit\ for\ students|slamball\ ticket\ benefits\ for\ students|slamball\ ticket\ benefit\ for\ learners|slamball\ ticket\ benefits\ for\ learners|slamball\ ticket\ benefit\ for\ pupils|slamball\ ticket\ benefit\ for\ teachers|slamball\ ticket\ benefit\ for\ parents|slamball\ ticket\ benefit\ for\ graduates|slamball\ ticket\ benefit\ for\ alumni|slamball\ ticket\ benefit\ for\ a\ student|student\ slamball\ ticket\ benefit|student\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ credit|slamball\ ticket\ benefits\ credit|slamball\ ticket\ benefit\ credits|slamball\ ticket\ benefit\ worth\ \$250|slamball\ ticket\ benefits\ worth\ \$250|slamball\ ticket\ benefit\ worth\ \$50|slamball\ ticket\ benefit\ worth\ \$200|slamball\ ticket\ benefit\ worth\ \$75|slamball\ ticket\ benefit\ worth\ \$150|slamball\ ticket\ benefit\ of\ \$500|slamball\ ticket\ benefits\ of\ \$500|slamball\ ticket\ benefit\ up\ to\ \$250|slamball\ ticket\ benefits\ up\ to\ \$250|slamball\ ticket\ benefit\ allowance|slamball\ ticket\ benefits\ allowance|slamball\ ticket\ benefit\ cashback|slamball\ ticket\ benefit\ rebate|slamball\ ticket\ benefit\ refund|slamball\ ticket\ benefit\-programs|slamball\ ticket\ benefits\-programs|slamball\ ticket\ benefit\-plans|slamball\ ticket\ benefit\-packages|slamball\ ticket\ benefit–program|slamball\ ticket\ benefit–programs|slamball\ ticket\ benefit–plan|slamball\ ticket\ benefit–plans|slamball\ ticket\ benefit–package|slamball\ ticket\ benefit–packages|slamball\ ticket\ benefits–program|slamball\ ticket\ benefits–programs|slamball\ ticket\ benefit—program|slamball\ ticket\ benefit—programs|slamball\ ticket\ benefit—plan|slamball\ ticket\ benefit—package|slamball\ ticket\ benefit\ \(staff\)|slamball\ ticket\ benefits\ \(staff\)|slamball\ ticket\ benefit\ \(employees\)|slamball\ ticket\ benefit\ \(team\)|slamball\ ticket\ benefit\ \(all\ staff\)|slamball\ ticket\ benefit\ \(everyone\)|slamball\ ticket\ benefit\ \(for\ staff\)|no\ slamball\ ticket\ benefit|no\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ policy|slamball\ ticket\ benefits\ policy|slamball\ ticket\ benefit\ policies|slamball\ ticket\ benefits–plan|slamball\ ticket\ benefits–plans|slamball\ ticket\ benefits–package|slamball\ ticket\ benefits–packages|slamball\ ticket\ benefits—program|slamball\ ticket\ benefits—programs|slamball\ ticket\ benefits—plan|slamball\ ticket\ benefits—plans|slamball\ ticket\ benefits—package|slamball\ ticket\ benefits—packages|slamball\ ticket\ benefit—plans|slamball\ ticket\ benefit—packages|slamball\ ticket\ benefit\-perk|slamball\ ticket\ benefit\-perks|slamball\ ticket\ benefits\-perk|slamball\ ticket\ benefit\-scheme|slamball\ ticket\ benefit\-schemes|slamball\ ticket\ benefit\-option|slamball\ ticket\ benefit\-options|slamball\ ticket\ benefit\-policy|slamball\ ticket\ benefit\-policies|slamball\ ticket\ benefit\-entitlement|slamball\ ticket\ benefit\-reimbursement|slamball\ ticket\ benefit\-stipend|slamball\ ticket\ benefit\-allowance|a\ slamball\ ticket\ benefit\ plan|a\ slamball\ ticket\ benefit\ plans|a\ slamball\ ticket\ benefit\ package|a\ slamball\ ticket\ benefit\ packages|a\ slamball\ ticket\ benefits\ plan|a\ slamball\ ticket\ benefits\ package|a\ slamball\ ticket\ benefit\ perk|a\ slamball\ ticket\ benefit\ scheme|a\ slamball\ ticket\ benefit\ policy|the\ slamball\ ticket\ benefit\ plan|the\ slamball\ ticket\ benefit\ package|the\ slamball\ ticket\ benefits\ plan|the\ slamball\ ticket\ benefits\ package|the\ slamball\ ticket\ benefit\ perk|the\ slamball\ ticket\ benefit\ scheme|slamball\ ticket\ benefit\ today|slamball\ ticket\ benefits\ today|slamball\ ticket\ benefit\ now|slamball\ ticket\ benefits\ now|slamball\ ticket\ benefit\ plan\ today|slamball\ ticket\ benefit\ program\ today|slamball\ ticket\ benefit\ of\ \$400|slamball\ ticket\ benefits\ of\ \$400|slamball\ ticket\ benefit\ worth\ \$400|slamball\ ticket\ benefits\ worth\ \$400|slamball\ ticket\ benefit\ up\ to\ \$400|slamball\ ticket\ benefits\ up\ to\ \$400|slamball\ ticket\ benefit\ of\ \$600|slamball\ ticket\ benefits\ of\ \$600|slamball\ ticket\ benefit\ worth\ \$600|slamball\ ticket\ benefits\ worth\ \$600|slamball\ ticket\ benefit\ up\ to\ \$600|slamball\ ticket\ benefits\ up\ to\ \$600|slamball\ ticket\ benefit\ of\ \$800|slamball\ ticket\ benefits\ of\ \$800|slamball\ ticket\ benefit\ worth\ \$800|slamball\ ticket\ benefits\ worth\ \$800|slamball\ ticket\ benefit\ up\ to\ \$800|slamball\ ticket\ benefits\ up\ to\ \$800|slamball\ ticket\ benefit\ for\ dads|slamball\ ticket\ benefits\ for\ dads|slamball\ ticket\ benefit\ for\ fathers|slamball\ ticket\ benefits\ for\ fathers|slamball\ ticket\ benefits\ for\ parents|slamball\ ticket\ benefit\ for\ crew|slamball\ ticket\ benefits\ for\ crew|slamball\ ticket\ benefit\ for\ aides|slamball\ ticket\ benefits\ for\ aides|slamball\ ticket\ benefit\ for\ temps|slamball\ ticket\ benefits\ for\ temps|slamball\ ticket\ benefit\ for\ helpers|slamball\ ticket\ benefits\ for\ helpers|slamball\ ticket\ benefit\ for\ apprentices|slamball\ ticket\ benefits\ for\ apprentices|slamball\ ticket\ benefit\ for\ applicants|slamball\ ticket\ benefits\ for\ applicants|slamball\ ticket\ benefit\ for\ candidates|slamball\ ticket\ benefits\ for\ candidates|slamball\ ticket\ benefit\ for\ executives|slamball\ ticket\ benefits\ for\ executives|slamball\ ticket\ benefit\ bonus|slamball\ ticket\ benefits\ bonus|slamball\ ticket\ benefit\ grant|slamball\ ticket\ benefits\ grant|slamball\ ticket\ benefit\ points|slamball\ ticket\ benefits\ points|slamball\ ticket\ benefit\ reward|slamball\ ticket\ benefits\ reward|slamball\ ticket\ benefit\ coverage|slamball\ ticket\ benefits\ coverage|slamball\ ticket\ benefit\ fund|slamball\ ticket\ benefits\ fund|slamball\ ticket\ benefit\ support|slamball\ ticket\ benefits\ support|additional\ slamball\ ticket\ benefit|additional\ slamball\ ticket\ benefits|extra\ slamball\ ticket\ benefit|extra\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ \$400|slamball\ ticket\ benefits\ \$400|slamball\ ticket\ benefit\ \$600|slamball\ ticket\ benefits\ \$600|slamball\ ticket\ benefit\ \$800|slamball\ ticket\ benefits\ \$800|slamball\ ticket\ benefit\ \$900|slamball\ ticket\ benefits\ \$900|slamball\ ticket\ benefit\ of\ \$900|slamball\ ticket\ benefits\ of\ \$900|slamball\ ticket\ benefit\ worth\ \$900|slamball\ ticket\ benefits\ worth\ \$900|slamball\ ticket\ benefit\ up\ to\ \$900|slamball\ ticket\ benefits\ up\ to\ \$900|slamball\ ticket\ benefit\ for\ moms|slamball\ ticket\ benefits\ for\ moms|slamball\ ticket\ benefit\ for\ mothers|slamball\ ticket\ benefits\ for\ mothers|slamball\ ticket\ benefit\ for\ kids|slamball\ ticket\ benefits\ for\ kids|slamball\ ticket\ benefit\ for\ children|slamball\ ticket\ benefits\ for\ children|slamball\ ticket\ benefit\ for\ seniors|slamball\ ticket\ benefits\ for\ seniors|slamball\ ticket\ benefit\ for\ retirees|slamball\ ticket\ benefits\ for\ retirees|slamball\ ticket\ benefit\ for\ veterans|slamball\ ticket\ benefits\ for\ veterans|slamball\ ticket\ benefit\ for\ spouses|slamball\ ticket\ benefits\ for\ spouses|slamball\ ticket\ benefit\ for\ partners|slamball\ ticket\ benefits\ for\ partners|slamball\ ticket\ benefit\ for\ families|slamball\ ticket\ benefits\ for\ families|slamball\ ticket\ benefit\ for\ dependents|slamball\ ticket\ benefits\ for\ dependents|slamball\ ticket\ benefit\ card|slamball\ ticket\ benefits\ card|slamball\ ticket\ benefit\ pass|slamball\ ticket\ benefits\ pass|slamball\ ticket\ benefit\ access|slamball\ ticket\ benefits\ access|slamball\ ticket\ benefit\ entry|slamball\ ticket\ benefits\ entry|slamball\ ticket\ benefit\ \$1000|slamball\ ticket\ benefits\ \$1000|slamball\ ticket\ benefit\ worth\ \$1000|slamball\ ticket\ benefits\ worth\ \$1000|slamball\ ticket\ benefit\ up\ to\ \$1000|slamball\ ticket\ benefits\ up\ to\ \$1000|slamball\ ticket\ benefit\ \$125|slamball\ ticket\ benefits\ \$125|slamball\ ticket\ benefit\ \$175|slamball\ ticket\ benefits\ \$175|slamball\ ticket\ benefit\ for\ grandparents|slamball\ ticket\ benefits\ for\ grandparents|slamball\ ticket\ benefit\ for\ toddlers|slamball\ ticket\ benefits\ for\ toddlers|slamball\ ticket\ benefit\ for\ infants|slamball\ ticket\ benefits\ for\ infants|slamball\ ticket\ benefit\ for\ babies|slamball\ ticket\ benefits\ for\ babies|slamball\ ticket\ benefit\ for\ teens|slamball\ ticket\ benefits\ for\ teens|slamball\ ticket\ benefit\ for\ teenagers|slamball\ ticket\ benefits\ for\ teenagers|slamball\ ticket\ benefit\ for\ adults|slamball\ ticket\ benefits\ for\ adults|slamball\ ticket\ benefit\ for\ women|slamball\ ticket\ benefits\ for\ women|slamball\ ticket\ benefit\ for\ men|slamball\ ticket\ benefits\ for\ men|slamball\ ticket\ benefit\ for\ girls|slamball\ ticket\ benefits\ for\ girls|slamball\ ticket\ benefit\ for\ boys|slamball\ ticket\ benefits\ for\ boys|slamball\ ticket\ benefit\ ticket|slamball\ ticket\ benefits\ ticket|slamball\ ticket\ benefits\ voucher|slamball\ ticket\ benefit\ membership|slamball\ ticket\ benefits\ membership|slamball\ ticket\ benefit\ subscription|slamball\ ticket\ benefits\ subscription|slamball\ ticket\ benefit\ \$1500|slamball\ ticket\ benefits\ \$1500|slamball\ ticket\ benefit\ worth\ \$1500|slamball\ ticket\ benefits\ worth\ \$1500|slamball\ ticket\ benefit\ up\ to\ \$1500|slamball\ ticket\ benefits\ up\ to\ \$1500|slamball\ ticket\ benefit\ \$225|slamball\ ticket\ benefits\ \$225|slamball\ ticket\ benefit\ \$275|slamball\ ticket\ benefits\ \$275|slamball\ ticket\ benefit\ is\ included|slamball\ ticket\ benefits\ are\ included|slamball\ ticket\ benefit\ is\ provided|slamball\ ticket\ benefits\ are\ provided|slamball\ ticket\ benefit\ \-\ included|slamball\ ticket\ benefits\ \-\ included|slamball\ ticket\ benefit\ \-\ provided|slamball\ ticket\ benefits\ \-\ provided|a\ monthly\ slamball\ ticket\ benefit|a\ monthly\ slamball\ ticket\ benefits|the\ monthly\ slamball\ ticket\ benefit|slamball\ ticket\ benefit\ per\ month|slamball\ ticket\ benefits\ per\ month|slamball\ ticket\ benefit\ per\ year|slamball\ ticket\ benefits\ per\ year|slamball\ ticket\ benefit\ \(worth\ \$100\)|slamball\ ticket\ benefits\ \(worth\ \$100\)|slamball\ ticket\ benefit\ \&\ more|slamball\ ticket\ benefits\ \&\ more|slamball\ ticket\ benefit\ from\ day\ one|slamball\ ticket\ benefits\ from\ day\ one|slamball\ ticket\ benefit\ for\ every\ employee|slamball\ ticket\ benefits\ for\ every\ employee|slamball\ ticket\ benefit\ for\ each\ employee|slamball\ ticket\ benefits\ for\ each\ employee|slamball\ ticket\ benefit\ for\ every\ worker|slamball\ ticket\ benefits\ for\ every\ worker|slamball\ ticket\ benefit\ for\ each\ worker|slamball\ ticket\ benefits\ for\ each\ worker|slamball\ ticket\ benefit\ for\ employee|slamball\ ticket\ benefits\ for\ employee|slamball\ ticket\ benefit\ for\ worker|slamball\ ticket\ benefits\ for\ worker|slamball\ ticket\ benefit\ for\ all\ the\ staff|slamball\ ticket\ benefits\ for\ all\ the\ staff|slamball\ ticket\ benefit\ for\ all\ the\ employees|slamball\ ticket\ benefits\ for\ all\ the\ employees|slamball\ ticket\ benefit\ perks|slamball\ ticket\ benefits\ perks|slamball\ ticket\ benefit\ weekly|slamball\ ticket\ benefits\ weekly|slamball\ ticket\ benefit\ \$700|slamball\ ticket\ benefits\ \$700|slamball\ ticket\ benefit\ \$500|slamball\ ticket\ benefits\ \$500|slamball\ ticket\ benefit\ worth\ \$950|slamball\ ticket\ benefits\ worth\ \$950|slamball\ ticket\ benefit\ worth\ \$700|slamball\ ticket\ benefits\ worth\ \$700|slamball\ ticket\ benefit\ up\ to\ \$700|slamball\ ticket\ benefits\ up\ to\ \$700|slamball\ ticket\ benefit\ for\ sons|slamball\ ticket\ benefits\ for\ sons|slamball\ ticket\ benefit\ for\ daughters|slamball\ ticket\ benefits\ for\ daughters|slamball\ ticket\ benefit\ for\ siblings|slamball\ ticket\ benefits\ for\ siblings|slamball\ ticket\ benefit\ for\ brothers|slamball\ ticket\ benefits\ for\ brothers|slamball\ ticket\ benefit\ for\ sisters|slamball\ ticket\ benefits\ for\ sisters|slamball\ ticket\ benefit\ for\ husbands|slamball\ ticket\ benefits\ for\ husbands|slamball\ ticket\ benefit\ for\ wives|slamball\ ticket\ benefits\ for\ wives|slamball\ ticket\ benefit\ for\ grandchildren|slamball\ ticket\ benefits\ for\ grandchildren|slamball\ ticket\ benefit\ for\ nieces|slamball\ ticket\ benefits\ for\ nieces|slamball\ ticket\ benefit\ for\ nephews|slamball\ ticket\ benefits\ for\ nephews|slamball\ ticket\ benefit\ for\ uncles|slamball\ ticket\ benefits\ for\ uncles|slamball\ ticket\ benefit\ for\ aunts|slamball\ ticket\ benefits\ for\ aunts|slamball\ ticket\ benefit\ for\ cousins|slamball\ ticket\ benefits\ for\ cousins|slamball\ ticket\ benefit\ wallet|slamball\ ticket\ benefits\ wallet|slamball\ ticket\ benefit\ gift|slamball\ ticket\ benefits\ gift|slamball\ ticket\ benefit\ coupon|slamball\ ticket\ benefits\ coupon|slamball\ ticket\ benefit\ deal|slamball\ ticket\ benefits\ deal|slamball\ ticket\ benefit\ credit\ card|slamball\ ticket\ benefits\ credit\ card|slamball\ ticket\ benefit\ gift\ card|slamball\ ticket\ benefits\ gift\ card|slamball\ ticket\ benefit\ \$2000|slamball\ ticket\ benefits\ \$2000|slamball\ ticket\ benefit\ worth\ \$2000|slamball\ ticket\ benefits\ worth\ \$2000|slamball\ ticket\ benefit\ up\ to\ \$2000|slamball\ ticket\ benefits\ up\ to\ \$2000|slamball\ ticket\ benefit\ \$325|slamball\ ticket\ benefits\ \$325|slamball\ ticket\ benefit\ \$375|slamball\ ticket\ benefits\ \$375|slamball\ ticket\ benefit…|slamball\ ticket\ benefits…|slamball\ ticket\ benefit\ …|slamball\ ticket\ benefits\ …|slamball\ ticket\ benefit\-|slamball\ ticket\ benefits\-|slamball\ ticket\ benefit\ \-|slamball\ ticket\ benefits\ \-|slamball\ ticket\ benefit–|slamball\ ticket\ benefits–|slamball\ ticket\ benefit—|slamball\ ticket\ benefits—|slamball\ ticket\ benefit\ wallet\ for\ employees|slamball\ ticket\ benefits\ wallet\ for\ employees|slamball\ ticket\ benefit\ wallet\ for\ staff|slamball\ ticket\ benefits\ wallet\ for\ staff|slamball\ ticket\ benefit\ for\ in\-laws|slamball\ ticket\ benefits\ for\ in\-laws|slamball\ ticket\ benefit\ for\ stepchildren|slamball\ ticket\ benefits\ for\ stepchildren|slamball\ ticket\ benefit\ for\ stepkids|slamball\ ticket\ benefits\ for\ stepkids|slamball\ ticket\ benefit\ for\ foster\ children|slamball\ ticket\ benefits\ for\ foster\ children|slamball\ ticket\ benefit\ for\ adopted\ children|slamball\ ticket\ benefits\ for\ adopted\ children|slamball\ ticket\ benefit\ for\ godchildren|slamball\ ticket\ benefits\ for\ godchildren|slamball\ ticket\ benefit\ for\ grandsons|slamball\ ticket\ benefits\ for\ grandsons|slamball\ ticket\ benefit\ for\ granddaughters|slamball\ ticket\ benefits\ for\ granddaughters|slamball\ ticket\ benefit\ for\ great\-grandchildren|slamball\ ticket\ benefits\ for\ great\-grandchildren|slamball\ ticket\ benefit\ for\ parents\-in\-law|slamball\ ticket\ benefits\ for\ parents\-in\-law|slamball\ ticket\ benefit\ for\ mothers\-in\-law|slamball\ ticket\ benefits\ for\ mothers\-in\-law|slamball\ ticket\ benefit\ for\ fathers\-in\-law|slamball\ ticket\ benefits\ for\ fathers\-in\-law|slamball\ ticket\ benefit\ for\ sisters\-in\-law|slamball\ ticket\ benefits\ for\ sisters\-in\-law|slamball\ ticket\ benefit\ for\ brothers\-in\-law|slamball\ ticket\ benefits\ for\ brothers\-in\-law|slamball\ ticket\ benefit\ check|slamball\ ticket\ benefits\ check|slamball\ ticket\ benefit\ payout|slamball\ ticket\ benefits\ payout|slamball\ ticket\ benefit\ app|slamball\ ticket\ benefits\ app|slamball\ ticket\ benefit\ portal|slamball\ ticket\ benefits\ portal|slamball\ ticket\ benefit\ account|slamball\ ticket\ benefits\ account|slamball\ ticket\ benefit\ balance|slamball\ ticket\ benefits\ balance|slamball\ ticket\ benefit\ \$2500|slamball\ ticket\ benefits\ \$2500|slamball\ ticket\ benefit\ worth\ \$2500|slamball\ ticket\ benefits\ worth\ \$2500|slamball\ ticket\ benefit\ up\ to\ \$2500|slamball\ ticket\ benefits\ up\ to\ \$2500|slamball\ ticket\ benefit\ \$100|slamball\ ticket\ benefits\ \$100|slamball\ ticket\ benefit\ \$425|slamball\ ticket\ benefits\ \$425|slamball\ ticket\ benefit\ \$475|slamball\ ticket\ benefits\ \$475|slamball\ ticket\ benefit\ each\ month|slamball\ ticket\ benefits\ each\ month|slamball\ ticket\ benefit\ every\ month|slamball\ ticket\ benefits\ every\ month|slamball\ ticket\ benefit\ each\ year|slamball\ ticket\ benefits\ each\ year|slamball\ ticket\ benefit\ every\ year|slamball\ ticket\ benefits\ every\ year|slamball\ ticket\ benefit\ each\ week|slamball\ ticket\ benefits\ each\ week|slamball\ ticket\ benefit\ every\ week|slamball\ ticket\ benefits\ every\ week|slamball\ ticket\ benefit\ each\ day|slamball\ ticket\ benefits\ each\ day|slamball\ ticket\ benefit\ every\ day|slamball\ ticket\ benefits\ every\ day|slamball\ ticket\ benefit\ per\ week|slamball\ ticket\ benefits\ per\ week|slamball\ ticket\ benefit\ per\ day|slamball\ ticket\ benefits\ per\ day|slamball\ ticket\ benefit;|slamball\ ticket\ benefits;|slamball\ ticket\ benefit,|slamball\ ticket\ benefits,|slamball\ ticket\ benefit\ check\ for\ employees|slamball\ ticket\ benefits\ check\ for\ employees|slamball\ ticket\ benefit\ account\ for\ staff|slamball\ ticket\ benefits\ account\ for\ staff|free\ slamball\ ticket\ benefits\ for\ all\ staff|free\ slamball\ ticket\ benefit\ for\ all\ employees|free\ slamball\ ticket\ benefits\ for\ all\ employees|free\ slamball\ ticket\ benefits\ for\ team|free\ slamball\ ticket\ benefit\ for\ volunteers|free\ slamball\ ticket\ benefits\ for\ volunteers|free\ slamball\ ticket\ benefit\ for\ workers|free\ slamball\ ticket\ benefits\ for\ workers|free\ slamball\ ticket\ benefit\ for\ everyone|free\ slamball\ ticket\ benefits\ for\ everyone|free\ slamball\ ticket\ benefit\ for\ team\ members|free\ slamball\ ticket\ benefits\ for\ team\ members|free\ slamball\ ticket\ benefit\ for\ colleagues|free\ slamball\ ticket\ benefits\ for\ colleagues|includes\ slamball\ ticket\ benefit\ for\ staff|includes\ slamball\ ticket\ benefits\ for\ staff|includes\ slamball\ ticket\ benefit\ for\ employees|includes\ slamball\ ticket\ benefits\ for\ employees|includes\ slamball\ ticket\ benefit\ for\ all\ staff|includes\ slamball\ ticket\ benefits\ for\ all\ staff|includes\ slamball\ ticket\ benefit\ for\ all\ employees|includes\ slamball\ ticket\ benefits\ for\ all\ employees|includes\ slamball\ ticket\ benefit\ for\ team|includes\ slamball\ ticket\ benefits\ for\ team|includes\ slamball\ ticket\ benefit\ for\ volunteers|includes\ slamball\ ticket\ benefits\ for\ volunteers|includes\ slamball\ ticket\ benefit\ for\ workers|includes\ slamball\ ticket\ benefits\ for\ workers|includes\ slamball\ ticket\ benefit\ for\ everyone|includes\ slamball\ ticket\ benefits\ for\ everyone|includes\ slamball\ ticket\ benefit\ for\ team\ members|includes\ slamball\ ticket\ benefits\ for\ team\ members|includes\ slamball\ ticket\ benefit\ for\ colleagues|includes\ slamball\ ticket\ benefits\ for\ colleagues|with\ slamball\ ticket\ benefit\ for\ staff|with\ slamball\ ticket\ benefits\ for\ staff|with\ slamball\ ticket\ benefit\ for\ employees|with\ slamball\ ticket\ benefits\ for\ employees|with\ slamball\ ticket\ benefit\ for\ all\ staff|with\ slamball\ ticket\ benefits\ for\ all\ staff|with\ slamball\ ticket\ benefit\ for\ all\ employees|with\ slamball\ ticket\ benefits\ for\ all\ employees|with\ slamball\ ticket\ benefit\ for\ team|with\ slamball\ ticket\ benefits\ for\ team|with\ slamball\ ticket\ benefit\ for\ volunteers|with\ slamball\ ticket\ benefits\ for\ volunteers|with\ slamball\ ticket\ benefit\ for\ workers|with\ slamball\ ticket\ benefits\ for\ workers|with\ slamball\ ticket\ benefit\ for\ everyone|with\ slamball\ ticket\ benefits\ for\ everyone|with\ slamball\ ticket\ benefit\ for\ team\ members|with\ slamball\ ticket\ benefits\ for\ team\ members|with\ slamball\ ticket\ benefit\ for\ colleagues|with\ slamball\ ticket\ benefits\ for\ colleagues|our\ slamball\ ticket\ benefits\ for\ employees|our\ slamball\ ticket\ benefit\ for\ all\ staff|our\ slamball\ ticket\ benefits\ for\ all\ staff|our\ slamball\ ticket\ benefit\ for\ all\ employees|our\ slamball\ ticket\ benefits\ for\ all\ employees|our\ slamball\ ticket\ benefits\ for\ team|our\ slamball\ ticket\ benefit\ for\ volunteers|our\ slamball\ ticket\ benefits\ for\ volunteers|our\ slamball\ ticket\ benefit\ for\ workers|our\ slamball\ ticket\ benefits\ for\ workers|our\ slamball\ ticket\ benefit\ for\ everyone|our\ slamball\ ticket\ benefits\ for\ everyone|our\ slamball\ ticket\ benefit\ for\ team\ members|our\ slamball\ ticket\ benefits\ for\ team\ members|our\ slamball\ ticket\ benefit\ for\ colleagues|our\ slamball\ ticket\ benefits\ for\ colleagues|your\ slamball\ ticket\ benefits\ for\ staff|your\ slamball\ ticket\ benefit\ for\ employees|your\ slamball\ ticket\ benefits\ for\ employees|your\ slamball\ ticket\ benefit\ for\ all\ staff|your\ slamball\ ticket\ benefits\ for\ all\ staff|your\ slamball\ ticket\ benefit\ for\ all\ employees|your\ slamball\ ticket\ benefits\ for\ all\ employees|your\ slamball\ ticket\ benefit\ for\ team|your\ slamball\ ticket\ benefits\ for\ team|your\ slamball\ ticket\ benefit\ for\ volunteers|your\ slamball\ ticket\ benefits\ for\ volunteers|your\ slamball\ ticket\ benefit\ for\ workers|your\ slamball\ ticket\ benefits\ for\ workers|your\ slamball\ ticket\ benefit\ for\ everyone|your\ slamball\ ticket\ benefits\ for\ everyone|your\ slamball\ ticket\ benefit\ for\ team\ members|your\ slamball\ ticket\ benefits\ for\ team\ members|your\ slamball\ ticket\ benefit\ for\ colleagues|your\ slamball\ ticket\ benefits\ for\ colleagues|slamball\ ticket\ benefit\ for\ widows|slamball\ ticket\ benefits\ for\ widows|slamball\ ticket\ benefit\ for\ widowers|slamball\ ticket\ benefits\ for\ widowers|slamball\ ticket\ benefit\ for\ orphans|slamball\ ticket\ benefits\ for\ orphans|slamball\ ticket\ benefit\ for\ foster\ parents|slamball\ ticket\ benefits\ for\ foster\ parents|slamball\ ticket\ benefit\ for\ single\ parents|slamball\ ticket\ benefits\ for\ single\ parents|slamball\ ticket\ benefit\ for\ new\ parents|slamball\ ticket\ benefits\ for\ new\ parents|slamball\ ticket\ benefit\ for\ expecting\ mothers|slamball\ ticket\ benefits\ for\ expecting\ mothers|slamball\ ticket\ benefit\ for\ pregnant\ women|slamball\ ticket\ benefits\ for\ pregnant\ women|slamball\ ticket\ benefit\ helpline|slamball\ ticket\ benefits\ helpline|slamball\ ticket\ benefit\ hotline|slamball\ ticket\ benefits\ hotline|slamball\ ticket\ benefit\ center|slamball\ ticket\ benefits\ center|slamball\ ticket\ benefit\ centre|slamball\ ticket\ benefits\ centre|slamball\ ticket\ benefit\ office|slamball\ ticket\ benefits\ office|slamball\ ticket\ benefit\ desk|slamball\ ticket\ benefits\ desk|slamball\ ticket\ benefit\ line|slamball\ ticket\ benefits\ line|slamball\ ticket\ benefit\ \$3000|slamball\ ticket\ benefits\ \$3000|slamball\ ticket\ benefit\ worth\ \$3000|slamball\ ticket\ benefits\ worth\ \$3000|slamball\ ticket\ benefit\ up\ to\ \$3000|slamball\ ticket\ benefits\ up\ to\ \$3000|slamball\ ticket\ benefit\ \$525|slamball\ ticket\ benefits\ \$525|slamball\ ticket\ benefit\ \$575|slamball\ ticket\ benefits\ \$575|slamball\ ticket\ benefit\ twice\ a\ month|slamball\ ticket\ benefits\ twice\ a\ month|slamball\ ticket\ benefit\ twice\ a\ year|slamball\ ticket\ benefits\ twice\ a\ year|slamball\ ticket\ benefit\ once\ a\ month|slamball\ ticket\ benefits\ once\ a\ month|slamball\ ticket\ benefit\ once\ a\ year|slamball\ ticket\ benefits\ once\ a\ year|slamball\ ticket\ benefit\.\.|slamball\ ticket\ benefits\.\.|free\ slamball\-ticket\ benefit|free\ slamball\-ticket\ benefits|includes\ slamball\-ticket\ benefit|includes\ slamball\-ticket\ benefits|with\ slamball\-ticket\ benefit|with\ slamball\-ticket\ benefits|our\ slamball\-ticket\ benefit|our\ slamball\-ticket\ benefits|your\ slamball\-ticket\ benefit|your\ slamball\-ticket\ benefits|a\ slamball\-ticket\ benefits|the\ slamball\-ticket\ benefit|monthly\ slamball\-ticket\ benefit|monthly\ slamball\-ticket\ benefits|annual\ slamball\-ticket\ benefit|annual\ slamball\-ticket\ benefits|generous\ slamball\-ticket\ benefit|generous\ slamball\-ticket\ benefits|paid\ slamball\-ticket\ benefit|paid\ slamball\-ticket\ benefits|slamball\-ticket\ benefits\ for\ employees|slamball\-ticket\ benefits\ for\ all\ staff|slamball\-ticket\ benefits\ for\ all\ employees|slamball\-ticket\ benefits\ for\ team|slamball\-ticket\ benefit\ for\ volunteers|slamball\-ticket\ benefits\ for\ volunteers|slamball\-ticket\ benefit\ for\ workers|slamball\-ticket\ benefits\ for\ workers|slamball\-ticket\ benefit\ for\ everyone|slamball\-ticket\ benefits\ for\ everyone|slamball\-ticket\ benefit\ for\ team\ members|slamball\-ticket\ benefits\ for\ team\ members|slamball\-ticket\ benefit\ for\ colleagues|slamball\-ticket\ benefits\ for\ colleagues|slamball\-ticket\ benefit\ for\ contractors|slamball\-ticket\ benefits\ for\ contractors|slamball\-ticket\ benefit\ for\ interns|slamball\-ticket\ benefits\ for\ interns|slamball\-ticket\ benefit\ package|slamball\-ticket\ benefits\ package|slamball\-ticket\ benefit\ scheme|slamball\-ticket\ benefits\ scheme|slamball\-ticket\ benefit\ policy|slamball\-ticket\ benefits\ policy|slamball\-ticket\ benefit\ perk|slamball\-ticket\ benefits\ perk|slamball\-ticket\ benefit\ options|slamball\-ticket\ benefits\ options|slamball\ ticket\ benefit\ \$3500|slamball\ ticket\ benefits\ \$3500|slamball\ ticket\ benefit\ worth\ \$3500|slamball\ ticket\ benefits\ worth\ \$3500|slamball\ ticket\ benefit\ up\ to\ \$3500|slamball\ ticket\ benefits\ up\ to\ \$3500|slamball\ ticket\ benefit\ \$625|slamball\ ticket\ benefits\ \$625|slamball\ ticket\ benefit\ \$675|slamball\ ticket\ benefits\ \$675|slamball\ ticket\ benefit\ for\ stepparents|slamball\ ticket\ benefits\ for\ stepparents|slamball\ ticket\ benefit\ for\ stepmothers|slamball\ ticket\ benefits\ for\ stepmothers|slamball\ ticket\ benefit\ for\ stepfathers|slamball\ ticket\ benefits\ for\ stepfathers|slamball\ ticket\ benefit\ for\ godparents|slamball\ ticket\ benefits\ for\ godparents|slamball\ ticket\ benefit\ for\ godmothers|slamball\ ticket\ benefits\ for\ godmothers|slamball\ ticket\ benefit\ for\ godfathers|slamball\ ticket\ benefits\ for\ godfathers|slamball\ ticket\ benefit\ for\ boyfriends|slamball\ ticket\ benefits\ for\ boyfriends|slamball\ ticket\ benefit\ for\ girlfriends|slamball\ ticket\ benefits\ for\ girlfriends|slamball\ ticket\ benefit\ marketplace|slamball\ ticket\ benefits\ marketplace|slamball\ ticket\ benefit\ store|slamball\ ticket\ benefits\ store|slamball\ ticket\ benefit\ shop|slamball\ ticket\ benefits\ shop|slamball\ ticket\ benefit\ catalog|slamball\ ticket\ benefits\ catalog|slamball\ ticket\ benefit\ catalogue|slamball\ ticket\ benefits\ catalogue|slamball\ ticket\ benefit\ directory|slamball\ ticket\ benefits\ directory|slamball\ ticket\ benefit\ guide|slamball\ ticket\ benefits\ guide|slamball\ ticket\ benefit\ handbook|slamball\ ticket\ benefits\ handbook|slamball\ ticket\ benefit\ every\ other\ month|slamball\ ticket\ benefits\ every\ other\ month|slamball\ ticket\ benefit\ every\ other\ year|slamball\ ticket\ benefits\ every\ other\ year|slamball\ ticket\ benefit\ every\ other\ week|slamball\ ticket\ benefits\ every\ other\ week|slamball\ ticket\ benefit\ twice\ weekly|slamball\ ticket\ benefits\ twice\ weekly|slamball\ ticket\ benefit\ twice\ monthly|slamball\ ticket\ benefits\ twice\ monthly|slamball\ ticket\ benefit\ twice\ yearly|slamball\ ticket\ benefits\ twice\ yearly|slamball\ ticket\ benefit\ once\ weekly|slamball\ ticket\ benefits\ once\ weekly|slamball\ ticket\ benefits\.\.\.|"slamball\ ticket\ benefit"|"slamball\ ticket\ benefits"|'slamball\ ticket\ benefit'|'slamball\ ticket\ benefits'|“slamball\ ticket\ benefit”|“slamball\ ticket\ benefits”|‘slamball\ ticket\ benefit’|‘slamball\ ticket\ benefits’|\[slamball\ ticket\ benefit\]|\[slamball\ ticket\ benefits\]|\{slamball\ ticket\ benefit\}|\{slamball\ ticket\ benefits\}|«slamball\ ticket\ benefit»|«slamball\ ticket\ benefits»|\(slamball\ ticket\ benefit|\(slamball\ ticket\ benefits|\[slamball\ ticket\ benefit|\[slamball\ ticket\ benefits|slamball​\ ticket\ benefit|slamball​\ ticket\ benefits|slamball\ ticket\ bene​fit|slamball\ ticket\ bene​fits|slamball‌\ ticket\ benefit|slamball‌\ ticket\ benefits|slamball\ ticket\ bene‌fit|slamball\ ticket\ bene‌fits|slamball‍\ ticket\ benefit|slamball‍\ ticket\ benefits|slamball\ ticket\ bene‍fit|slamball\ ticket\ bene‍fits|slamball­\ ticket\ benefit|slamball­\ ticket\ benefits|slamball\ ticket\ bene­fit|slamball\ ticket\ bene­fits|slamball⁠\ ticket\ benefit|slamball⁠\ ticket\ benefits|slamball\ ticket\ bene⁠fit|slamball\ ticket\ bene⁠fits|slamball﻿\ ticket\ benefit|slamball﻿\ ticket\ benefits|slamball\ ticket\ bene﻿fit|slamball\ ticket\ bene﻿fits|slamball\ ticket\ benefit\ \&\ perks|slamball\ ticket\ benefits\ \&\ perks|slamball\ ticket\ benefit\ \+\ perks|slamball\ ticket\ benefits\ \+\ perks|slamball\ ticket\ benefit\ \&\ benefits|slamball\ ticket\ benefits\ \&\ benefits|slamball\ ticket\ benefit\ \+\ benefits|slamball\ ticket\ benefits\ \+\ benefits|slamball\ ticket\ benefit\ \&\ extras|slamball\ ticket\ benefits\ \&\ extras|slamball\ ticket\ benefit\ \+\ extras|slamball\ ticket\ benefits\ \+\ extras|plus\ slamball\ ticket\ benefit|plus\ slamball\ ticket\ benefits|plus\ slamball\ ticket\ benefit\ program|plus\ slamball\ ticket\ benefits\ program|also\ slamball\ ticket\ benefit|also\ slamball\ ticket\ benefits|also\ slamball\ ticket\ benefit\ program|also\ slamball\ ticket\ benefits\ program|our\ slamball\ ticket\ benefit\ scheme|our\ slamball\ ticket\ benefits\ scheme|our\ slamball\ ticket\ benefit\ perk|our\ slamball\ ticket\ benefits\ perk|your\ slamball\ ticket\ benefits\ program|your\ slamball\ ticket\ benefits\ plan|your\ slamball\ ticket\ benefit\ package|your\ slamball\ ticket\ benefits\ package|your\ slamball\ ticket\ benefit\ scheme|your\ slamball\ ticket\ benefits\ scheme|your\ slamball\ ticket\ benefit\ perk|your\ slamball\ ticket\ benefits\ perk|the\ slamball\ ticket\ benefits\ program|the\ slamball\ ticket\ benefits\ scheme|the\ slamball\ ticket\ benefits\ perk|a\ slamball\ ticket\ benefits\ scheme|a\ slamball\ ticket\ benefits\ perk|free\ slamball\ ticket\ benefit\ package|free\ slamball\ ticket\ benefits\ package|free\ slamball\ ticket\ benefit\ scheme|free\ slamball\ ticket\ benefits\ scheme|free\ slamball\ ticket\ benefit\ perk|free\ slamball\ ticket\ benefits\ perk|staff\ slamball\ ticket\ benefits\ program|staff\ slamball\ ticket\ benefit\ plan|staff\ slamball\ ticket\ benefits\ plan|staff\ slamball\ ticket\ benefit\ package|staff\ slamball\ ticket\ benefits\ package|staff\ slamball\ ticket\ benefit\ scheme|staff\ slamball\ ticket\ benefits\ scheme|staff\ slamball\ ticket\ benefit\ perk|staff\ slamball\ ticket\ benefits\ perk|employee\ slamball\ ticket\ benefits\ plan|employee\ slamball\ ticket\ benefit\ package|employee\ slamball\ ticket\ benefits\ package|employee\ slamball\ ticket\ benefit\ scheme|employee\ slamball\ ticket\ benefits\ scheme|employee\ slamball\ ticket\ benefit\ perk|employee\ slamball\ ticket\ benefits\ perk|monthly\ slamball\ ticket\ benefit\ scheme|monthly\ slamball\ ticket\ benefits\ scheme|monthly\ slamball\ ticket\ benefit\ perk|monthly\ slamball\ ticket\ benefits\ perk|annual\ slamball\ ticket\ benefits\ program|annual\ slamball\ ticket\ benefits\ plan|annual\ slamball\ ticket\ benefits\ package|annual\ slamball\ ticket\ benefit\ scheme|annual\ slamball\ ticket\ benefits\ scheme|annual\ slamball\ ticket\ benefit\ perk|annual\ slamball\ ticket\ benefits\ perk|generous\ slamball\ ticket\ benefits\ plan|generous\ slamball\ ticket\ benefits\ package|generous\ slamball\ ticket\ benefit\ scheme|generous\ slamball\ ticket\ benefits\ scheme|generous\ slamball\ ticket\ benefit\ perk|generous\ slamball\ ticket\ benefits\ perk|paid\ slamball\ ticket\ benefit\ program|paid\ slamball\ ticket\ benefits\ program|paid\ slamball\ ticket\ benefit\ plan|paid\ slamball\ ticket\ benefits\ plan|paid\ slamball\ ticket\ benefit\ package|paid\ slamball\ ticket\ benefits\ package|paid\ slamball\ ticket\ benefit\ scheme|paid\ slamball\ ticket\ benefits\ scheme|paid\ slamball\ ticket\ benefit\ perk|paid\ slamball\ ticket\ benefits\ perk|includes\ slamball\ ticket\ benefits\ program|includes\ slamball\ ticket\ benefit\ plan|includes\ slamball\ ticket\ benefits\ plan|includes\ slamball\ ticket\ benefit\ package|includes\ slamball\ ticket\ benefits\ package|includes\ slamball\ ticket\ benefit\ scheme|includes\ slamball\ ticket\ benefits\ scheme|includes\ slamball\ ticket\ benefit\ perk|includes\ slamball\ ticket\ benefits\ perk|with\ slamball\ ticket\ benefit\ program|with\ slamball\ ticket\ benefits\ program|with\ slamball\ ticket\ benefit\ plan|with\ slamball\ ticket\ benefits\ plan|with\ slamball\ ticket\ benefit\ package|with\ slamball\ ticket\ benefits\ package|with\ slamball\ ticket\ benefit\ scheme|with\ slamball\ ticket\ benefits\ scheme|with\ slamball\ ticket\ benefit\ perk|with\ slamball\ ticket\ benefits\ perk|slamball\ ticket\ benefit\ for\ fiances|slamball\ ticket\ benefits\ for\ fiances|slamball\ ticket\ benefit\ for\ fiancees|slamball\ ticket\ benefits\ for\ fiancees|slamball\ ticket\ benefit\ for\ roommates|slamball\ ticket\ benefits\ for\ roommates|slamball\ ticket\ benefit\ for\ housemates|slamball\ ticket\ benefits\ for\ housemates|slamball\ ticket\ benefit\ for\ neighbors|slamball\ ticket\ benefits\ for\ neighbors|slamball\ ticket\ benefit\ for\ neighbours|slamball\ ticket\ benefits\ for\ neighbours|slamball\ ticket\ benefit\ for\ guests|slamball\ ticket\ benefits\ for\ guests|slamball\ ticket\ benefit\ for\ visitors|slamball\ ticket\ benefits\ for\ visitors|slamball\ ticket\ benefit\ lounge|slamball\ ticket\ benefits\ lounge|slamball\ ticket\ benefit\ room|slamball\ ticket\ benefits\ room|slamball\ ticket\ benefit\ space|slamball\ ticket\ benefits\ space|slamball\ ticket\ benefit\ area|slamball\ ticket\ benefits\ area|slamball\ ticket\ benefit\ zone|slamball\ ticket\ benefits\ zone|slamball\ ticket\ benefit\ corner|slamball\ ticket\ benefits\ corner|slamball\ ticket\ benefit\ hub|slamball\ ticket\ benefits\ hub|slamball\ ticket\ benefit\ club|slamball\ ticket\ benefits\ club|slamball\ ticket\ benefit\ \$4000|slamball\ ticket\ benefits\ \$4000|slamball\ ticket\ benefit\ worth\ \$4000|slamball\ ticket\ benefits\ worth\ \$4000|slamball\ ticket\ benefit\ up\ to\ \$4000|slamball\ ticket\ benefits\ up\ to\ \$4000|slamball\ ticket\ benefit\ \$725|slamball\ ticket\ benefits\ \$725|slamball\ ticket\ benefit\ \$775|slamball\ ticket\ benefits\ \$775|slamball\ ticket\ benefit\ every\ fortnight|slamball\ ticket\ benefits\ every\ fortnight|slamball\ ticket\ benefit\ fortnightly|slamball\ ticket\ benefits\ fortnightly|slamball\ ticket\ benefit\ biweekly|slamball\ ticket\ benefits\ biweekly|slamball\ ticket\ benefit\ every\ two\ weeks|slamball\ ticket\ benefits\ every\ two\ weeks|slamball\ ticket\ benefit\ every\ two\ months|slamball\ ticket\ benefits\ every\ two\ months|slamball\ ticket\ benefit\~|slamball\ ticket\ benefits\~|slamball\ ticket\ benefit\*|slamball\ ticket\ benefits\*|slamball\ ticket\ benefit\ for\ landlords|slamball\ ticket\ benefits\ for\ landlords|slamball\ ticket\ benefit\ for\ landladies|slamball\ ticket\ benefits\ for\ landladies|slamball\ ticket\ benefit\ for\ tenants|slamball\ ticket\ benefits\ for\ tenants|slamball\ ticket\ benefit\ for\ renters|slamball\ ticket\ benefits\ for\ renters|slamball\ ticket\ benefit\ for\ homeowners|slamball\ ticket\ benefits\ for\ homeowners|slamball\ ticket\ benefit\ for\ residents|slamball\ ticket\ benefits\ for\ residents|slamball\ ticket\ benefit\ for\ occupants|slamball\ ticket\ benefits\ for\ occupants|slamball\ ticket\ benefit\ for\ dwellers|slamball\ ticket\ benefits\ for\ dwellers|slamball\ ticket\ benefit\ for\ lodgers|slamball\ ticket\ benefits\ for\ lodgers|slamball\ ticket\ benefit\ for\ boarders|slamball\ ticket\ benefits\ for\ boarders|slamball\ ticket\ benefit\ arena|slamball\ ticket\ benefits\ arena|slamball\ ticket\ benefit\ stadium|slamball\ ticket\ benefits\ stadium|slamball\ ticket\ benefit\ venue|slamball\ ticket\ benefits\ venue|slamball\ ticket\ benefit\ campus|slamball\ ticket\ benefits\ campus|slamball\ ticket\ benefit\ facility|slamball\ ticket\ benefits\ facility|slamball\ ticket\ benefit\ complex|slamball\ ticket\ benefits\ complex|slamball\ ticket\ benefit\ pavilion|slamball\ ticket\ benefits\ pavilion|slamball\ ticket\ benefit\ terrace|slamball\ ticket\ benefits\ terrace|slamball\ ticket\ benefit\ balcony|slamball\ ticket\ benefits\ balcony|slamball\ ticket\ benefit\ deck|slamball\ ticket\ benefits\ deck|slamball\ ticket\ benefit\ patio|slamball\ ticket\ benefits\ patio|slamball\ ticket\ benefit\ \$4500|slamball\ ticket\ benefits\ \$4500|slamball\ ticket\ benefit\ worth\ \$4500|slamball\ ticket\ benefits\ worth\ \$4500|slamball\ ticket\ benefit\ up\ to\ \$4500|slamball\ ticket\ benefits\ up\ to\ \$4500|slamball\ ticket\ benefit\ \$825|slamball\ ticket\ benefits\ \$825|slamball\ ticket\ benefit\ \$875|slamball\ ticket\ benefits\ \$875|slamball\ ticket\ benefit\ each\ quarter|slamball\ ticket\ benefits\ each\ quarter|slamball\ ticket\ benefit\ per\ quarter|slamball\ ticket\ benefits\ per\ quarter|slamball\ ticket\ benefit\ every\ semester|slamball\ ticket\ benefits\ every\ semester|slamball\ ticket\ benefit\ each\ semester|slamball\ ticket\ benefits\ each\ semester|slamball\ ticket\ benefit\ per\ semester|slamball\ ticket\ benefits\ per\ semester|slamball\ ticket\ benefit\ every\ trimester|slamball\ ticket\ benefits\ every\ trimester|slamball\ ticket\ benefit\^|slamball\ ticket\ benefits\^|slamball\ ticket\ benefit\#|slamball\ ticket\ benefits\#|slamball\ ticket\ benefit@|slamball\ ticket\ benefits@|•slamball\ ticket\ benefit|•slamball\ ticket\ benefits|\*\ slamball\ ticket\ benefit|\*\ slamball\ ticket\ benefits|>\ slamball\ ticket\ benefit|>\ slamball\ ticket\ benefits|—\ slamball\ ticket\ benefit|—\ slamball\ ticket\ benefits|–\ slamball\ ticket\ benefit|–\ slamball\ ticket\ benefits|enjoy\ slamball\ ticket\ benefit|enjoy\ slamball\ ticket\ benefits|enjoy\ slamball\ ticket\ benefit\ program|enjoy\ slamball\ ticket\ benefits\ program|get\ slamball\ ticket\ benefit|get\ slamball\ ticket\ benefits|get\ slamball\ ticket\ benefit\ program|get\ slamball\ ticket\ benefits\ program|receive\ slamball\ ticket\ benefit|receive\ slamball\ ticket\ benefits|receive\ slamball\ ticket\ benefit\ program|receive\ slamball\ ticket\ benefits\ program|offering\ slamball\ ticket\ benefit|offering\ slamball\ ticket\ benefits|offering\ slamball\ ticket\ benefit\ program|offering\ slamball\ ticket\ benefits\ program|providing\ slamball\ ticket\ benefit|providing\ slamball\ ticket\ benefits|providing\ slamball\ ticket\ benefit\ program|providing\ slamball\ ticket\ benefits\ program|featuring\ slamball\ ticket\ benefit|featuring\ slamball\ ticket\ benefits|featuring\ slamball\ ticket\ benefit\ program|featuring\ slamball\ ticket\ benefits\ program|slamball\ ticket\ benefit\ \&\ rewards|slamball\ ticket\ benefits\ \&\ rewards|slamball\ ticket\ benefit\ \+\ rewards|slamball\ ticket\ benefits\ \+\ rewards|slamball\ ticket\ benefit\ \&\ savings|slamball\ ticket\ benefits\ \&\ savings|slamball\ ticket\ benefit\ \+\ savings|slamball\ ticket\ benefits\ \+\ savings|slamball\ ticket\ benefit\ \&\ discounts|slamball\ ticket\ benefits\ \&\ discounts|slamball\ ticket\ benefit\ \+\ discounts|slamball\ ticket\ benefits\ \+\ discounts|‹slamball\ ticket\ benefit›|‹slamball\ ticket\ benefits›|„slamball\ ticket\ benefit“|„slamball\ ticket\ benefits“|〈slamball\ ticket\ benefit〉|〈slamball\ ticket\ benefits〉|​slamball\ ticket\ benefit|​slamball\ ticket\ benefits|slamball\ ticket\ benefit​|slamball\ ticket\ benefits​|⁠slamball\ ticket\ benefit|⁠slamball\ ticket\ benefits|slamball\ ticket\ benefit⁠|slamball\ ticket\ benefits⁠|﻿slamball\ ticket\ benefit|﻿slamball\ ticket\ benefits|slamball\ ticket\ benefit﻿|slamball\ ticket\ benefits﻿|great\ slamball\ ticket\ benefit|great\ slamball\ ticket\ benefits|great\ slamball\ ticket\ benefit\ program|discounted\ slamball\ ticket\ benefit|discounted\ slamball\ ticket\ benefits|discounted\ slamball\ ticket\ benefit\ program|employer\-paid\ slamball\ ticket\ benefit|employer\-paid\ slamball\ ticket\ benefits|employer\-paid\ slamball\ ticket\ benefit\ program|company\-paid\ slamball\ ticket\ benefit|company\-paid\ slamball\ ticket\ benefits|company\-paid\ slamball\ ticket\ benefit\ program|exclusive\ slamball\ ticket\ benefit|exclusive\ slamball\ ticket\ benefits|exclusive\ slamball\ ticket\ benefit\ program|premium\ slamball\ ticket\ benefit|premium\ slamball\ ticket\ benefits|premium\ slamball\ ticket\ benefit\ program|slamball\ ticket\ benefit\ after\ probation|slamball\ ticket\ benefits\ after\ probation|slamball\ ticket\ benefit\ for\ part\-time\ employees|slamball\ ticket\ benefits\ for\ part\-time\ employees|slamball\ ticket\ benefit\ for\ full\-time\ employees|slamball\ ticket\ benefits\ for\ full\-time\ employees|slamball\ ticket\ benefit\?\?|slamball\ ticket\ benefits\?\?|slamball\ ticket\ benefits!\?|slamball\ ticket\ benefit\ for\ customers|slamball\ ticket\ benefits\ for\ customers|slamball\ ticket\ benefit\ for\ clients|slamball\ ticket\ benefits\ for\ clients|slamball\ ticket\ benefits\ for\ members|slamball\ ticket\ benefit\ for\ subscribers|slamball\ ticket\ benefits\ for\ subscribers|slamball\ ticket\ benefit\ for\ patrons|slamball\ ticket\ benefits\ for\ patrons|slamball\ ticket\ benefit\ for\ shoppers|slamball\ ticket\ benefits\ for\ shoppers|slamball\ ticket\ benefit\ for\ buyers|slamball\ ticket\ benefits\ for\ buyers|slamball\ ticket\ benefit\ for\ users|slamball\ ticket\ benefits\ for\ users|slamball\ ticket\ benefit\ studio|slamball\ ticket\ benefits\ studio|slamball\ ticket\ benefit\ gymnasium|slamball\ ticket\ benefits\ gymnasium|slamball\ ticket\ benefit\ courtyard|slamball\ ticket\ benefits\ courtyard|slamball\ ticket\ benefit\ garden|slamball\ ticket\ benefits\ garden|slamball\ ticket\ benefit\ rooftop|slamball\ ticket\ benefits\ rooftop|slamball\ ticket\ benefit\ clubhouse|slamball\ ticket\ benefits\ clubhouse|slamball\ ticket\ benefit\ lodge|slamball\ ticket\ benefits\ lodge|slamball\ ticket\ benefit\ resort|slamball\ ticket\ benefits\ resort|slamball\ ticket\ benefit\ \$5000|slamball\ ticket\ benefits\ \$5000|slamball\ ticket\ benefit\ worth\ \$5000|slamball\ ticket\ benefits\ worth\ \$5000|slamball\ ticket\ benefit\ up\ to\ \$5000|slamball\ ticket\ benefits\ up\ to\ \$5000|slamball\ ticket\ benefit\ \$925|slamball\ ticket\ benefits\ \$925|slamball\ ticket\ benefit\ \$975|slamball\ ticket\ benefits\ \$975|slamball\ ticket\ benefit\ per\ annum|slamball\ ticket\ benefits\ per\ annum|slamball\ ticket\ benefit\ each\ trimester|slamball\ ticket\ benefits\ each\ trimester|slamball\ ticket\ benefit\ per\ trimester|slamball\ ticket\ benefits\ per\ trimester|slamball\ ticket\ benefit\ every\ academic\ year|slamball\ ticket\ benefits\ every\ academic\ year|slamball\ ticket\ benefit\ each\ academic\ year|slamball\ ticket\ benefits\ each\ academic\ year|claim\ slamball\ ticket\ benefit|claim\ slamball\ ticket\ benefits|redeem\ slamball\ ticket\ benefit|redeem\ slamball\ ticket\ benefits|unlock\ slamball\ ticket\ benefit|unlock\ slamball\ ticket\ benefits|access\ slamball\ ticket\ benefit|access\ slamball\ ticket\ benefits|explore\ slamball\ ticket\ benefit|explore\ slamball\ ticket\ benefits|discover\ slamball\ ticket\ benefit|discover\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ \&\ bonuses|slamball\ ticket\ benefits\ \&\ bonuses|slamball\ ticket\ benefit\ \+\ bonuses|slamball\ ticket\ benefits\ \+\ bonuses|slamball\ ticket\ benefit\ \&\ offers|slamball\ ticket\ benefits\ \&\ offers|slamball\ ticket\ benefit\ \+\ offers|slamball\ ticket\ benefits\ \+\ offers|slamball\ ticket\ benefit\ \&\ deals|slamball\ ticket\ benefits\ \&\ deals|slamball\ ticket\ benefit\ \+\ deals|slamball\ ticket\ benefits\ \+\ deals|《slamball\ ticket\ benefit》|《slamball\ ticket\ benefits》|「slamball\ ticket\ benefit」|「slamball\ ticket\ benefits」|【slamball\ ticket\ benefit】|【slamball\ ticket\ benefits】|slamball\ ticket\ benefit%|slamball\ ticket\ benefits%|amazing\ slamball\ ticket\ benefit|amazing\ slamball\ ticket\ benefits|amazing\ slamball\ ticket\ benefit\ program|wonderful\ slamball\ ticket\ benefit|wonderful\ slamball\ ticket\ benefits|wonderful\ slamball\ ticket\ benefit\ program|outstanding\ slamball\ ticket\ benefit|outstanding\ slamball\ ticket\ benefits|outstanding\ slamball\ ticket\ benefit\ program|exceptional\ slamball\ ticket\ benefit|exceptional\ slamball\ ticket\ benefits|exceptional\ slamball\ ticket\ benefit\ program|special\ slamball\ ticket\ benefit|special\ slamball\ ticket\ benefits|special\ slamball\ ticket\ benefit\ program|unique\ slamball\ ticket\ benefit|unique\ slamball\ ticket\ benefits|unique\ slamball\ ticket\ benefit\ program|\$200\ slamball\ ticket\ benefit|\$200\ slamball\ ticket\ benefits|\$500\ slamball\ ticket\ benefit|\$500\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ up\ to\ \$500|slamball\ ticket\ benefits\ up\ to\ \$500|slamball\ ticket\ benefit\ on\ fridays|slamball\ ticket\ benefits\ on\ fridays|slamball\ ticket\ benefit\ on\ weekends|slamball\ ticket\ benefits\ on\ weekends|slamball\ ticket\ benefit\ every\ friday|slamball\ ticket\ benefit\ each\ friday|slamball\ ticket\ benefit\ for\ athletes|slamball\ ticket\ benefits\ for\ athletes|slamball\ ticket\ benefit\ for\ players|slamball\ ticket\ benefits\ for\ players|slamball\ ticket\ benefit\ for\ coaches|slamball\ ticket\ benefits\ for\ coaches|slamball\ ticket\ benefit\ for\ referees|slamball\ ticket\ benefits\ for\ referees|slamball\ ticket\ benefit\ for\ spectators|slamball\ ticket\ benefits\ for\ spectators|slamball\ ticket\ benefit\ for\ fans|slamball\ ticket\ benefits\ for\ fans|slamball\ ticket\ benefit\ for\ supporters|slamball\ ticket\ benefits\ for\ supporters|slamball\ ticket\ benefit\ field|slamball\ ticket\ benefits\ field|slamball\ ticket\ benefit\ court|slamball\ ticket\ benefits\ court|slamball\ ticket\ benefit\ pitch|slamball\ ticket\ benefits\ pitch|slamball\ ticket\ benefit\ rink|slamball\ ticket\ benefits\ rink|slamball\ ticket\ benefit\ pool|slamball\ ticket\ benefits\ pool|slamball\ ticket\ benefit\ track|slamball\ ticket\ benefits\ track|slamball\ ticket\ benefit\ trail|slamball\ ticket\ benefits\ trail|slamball\ ticket\ benefit\ beach|slamball\ ticket\ benefits\ beach|slamball\ ticket\ benefit\ \$5500|slamball\ ticket\ benefits\ \$5500|slamball\ ticket\ benefit\ worth\ \$5500|slamball\ ticket\ benefits\ worth\ \$5500|slamball\ ticket\ benefit\ up\ to\ \$5500|slamball\ ticket\ benefits\ up\ to\ \$5500|slamball\ ticket\ benefit\ \$1025|slamball\ ticket\ benefits\ \$1025|slamball\ ticket\ benefit\ \$1075|slamball\ ticket\ benefits\ \$1075|slamball\ ticket\ benefit\ each\ season|slamball\ ticket\ benefits\ each\ season|slamball\ ticket\ benefit\ per\ season|slamball\ ticket\ benefits\ per\ season|slamball\ ticket\ benefit\ every\ term|slamball\ ticket\ benefits\ every\ term|slamball\ ticket\ benefit\ each\ term|slamball\ ticket\ benefits\ each\ term|slamball\ ticket\ benefit\ per\ term|slamball\ ticket\ benefits\ per\ term|join\ slamball\ ticket\ benefit|join\ slamball\ ticket\ benefits|try\ slamball\ ticket\ benefit|try\ slamball\ ticket\ benefits|book\ slamball\ ticket\ benefit|book\ slamball\ ticket\ benefits|reserve\ slamball\ ticket\ benefit|reserve\ slamball\ ticket\ benefits|schedule\ slamball\ ticket\ benefit|schedule\ slamball\ ticket\ benefits|attend\ slamball\ ticket\ benefit|attend\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ \&\ prizes|slamball\ ticket\ benefits\ \&\ prizes|slamball\ ticket\ benefit\ \+\ prizes|slamball\ ticket\ benefits\ \+\ prizes|slamball\ ticket\ benefit\ \&\ gifts|slamball\ ticket\ benefits\ \&\ gifts|slamball\ ticket\ benefit\ \+\ gifts|slamball\ ticket\ benefits\ \+\ gifts|slamball\ ticket\ benefit\ \&\ treats|slamball\ ticket\ benefits\ \&\ treats|slamball\ ticket\ benefit\ \+\ treats|slamball\ ticket\ benefits\ \+\ treats|〔slamball\ ticket\ benefit〕|〔slamball\ ticket\ benefits〕|『slamball\ ticket\ benefit』|『slamball\ ticket\ benefits』|slamball\ ticket\ benefit_|slamball\ ticket\ benefits_|slamball\ ticket\ benefit>|slamball\ ticket\ benefits>|our\ weekly\ slamball\ ticket\ benefit|our\ weekly\ slamball\ ticket\ benefits|our\ monthly\ slamball\ ticket\ benefit|our\ monthly\ slamball\ ticket\ benefits|slamball\ ticket\ benefits\ of\ \$75|weekly\ slamball\ ticket\ benefits\ package|slamball\ ticket\ benefit\ for\ casual\ staff|slamball\ ticket\ benefits\ for\ casual\ staff|slamball\ ticket\ benefit\ for\ agency\ staff|slamball\ ticket\ benefits\ for\ agency\ staff|slamball\ ticket\ benefit\ for\ associates|slamball\ ticket\ benefits\ for\ associates|slamball\ ticket\ benefit\ for\ consultants|slamball\ ticket\ benefits\ for\ consultants|slamball\ ticket\ benefit\ for\ bar\ staff|slamball\ ticket\ benefits\ for\ bar\ staff|slamball\ ticket\ benefit\ for\ leadership|slamball\ ticket\ benefits\ for\ leadership|slamball\ ticket\ benefit\ for\ supervisors|slamball\ ticket\ benefits\ for\ supervisors|slamball\ ticket\ benefit\ of\ 200\ dollars|slamball\ ticket\ benefits\ of\ 200\ dollars|slamball\ ticket\ benefit\ for\ employees\ only|slamball\ ticket\ benefits\ for\ employees\ only|slamball\ ticket\ benefit\ up\ to\ \$50|slamball\ ticket\ benefits\ up\ to\ \$50|slamball\ ticket\ benefit\ \$50|slamball\ ticket\ benefits\ \$50|slamball\ ticket\ benefit\ \-\ free|slamball\ ticket\ benefits\ \-\ free|slamball\ ticket\ benefit\ starting\ now|slamball\ ticket\ benefits\ starting\ now|unlimited\ slamball\ ticket\ benefit|unlimited\ slamball\ ticket\ benefits|unlimited\ slamball\ ticket\ benefit\ program|full\ slamball\ ticket\ benefit|full\ slamball\ ticket\ benefits|full\ slamball\ ticket\ benefit\ program|comprehensive\ slamball\ ticket\ benefit|comprehensive\ slamball\ ticket\ benefits|comprehensive\ slamball\ ticket\ benefit\ program|onsite\ slamball\ ticket\ benefit|onsite\ slamball\ ticket\ benefits|onsite\ slamball\ ticket\ benefit\ program|on\-site\ slamball\ ticket\ benefit|on\-site\ slamball\ ticket\ benefits|on\-site\ slamball\ ticket\ benefit\ program|slamball\ ticket\ benefit\ programme|slamball\ ticket\ benefits\ programme|slamball\ ticket\ benefit\ programmes|slamball\ ticket\ benefit\ \(annual\)|slamball\ ticket\ benefits\ \(annual\)|slamball\ ticket\ benefit\ covered|slamball\ ticket\ benefits\ covered|slamball\ ticket\ benefit\ upon\ joining|slamball\ ticket\ benefits\ upon\ joining|slamball\ ticket\ benefit\ on\ joining|slamball\ ticket\ benefit\ when\ you\ join|slamball\ ticket\ benefit\ program:|slamball\ ticket\ benefit\ program\?|slamball\ ticket\ benefits\ program:|\*\*slamball\ ticket\ benefit\ program\*\*|\*slamball\ ticket\ benefit\ program\*|slamball\ ticket\ benefit\ deals|slamball\ ticket\ benefit\ offers|slamball\ ticket\ benefits\ deals|slamball\ ticket\ benefits\ offers|slamball\ ticket\ benefit\ included\?|slamball\ ticket\ benefits\ included\?|slamball\ ticket\ benefit\ guaranteed|slamball\ ticket\ benefits\ guaranteed|slamball\ ticket\ benefit\ on\ us|slamball\ ticket\ benefits\ on\ us|slamball\ ticket\ benefit\ too|slamball\ ticket\ benefits\ too|slamball\ ticket\ benefit\ in\ pay|slamball\ ticket\ benefits\ in\ pay|slamball\ ticket\ benefit\ \(level\ 2\)|slamball\ ticket\ benefits\ \(level\ 2\)|slamball\ ticket\ benefit\ level\ 2|slamball\ ticket\ benefits\ level\ 2|slamball\ ticket\ benefit\ \(level\ 3\)|slamball\ ticket\ benefit\ level\ 3|slamball\ ticket\ benefit\ \(optional\)|slamball\ ticket\ benefits\ \(optional\)|slamball\ ticket\ benefit\ \(voluntary\)|slamball\ ticket\ benefits\ \(voluntary\)|slamball\ ticket\ benefit\ \(elective\)|slamball\ ticket\ benefits\ \(elective\)|slamball\ ticket\ benefit\ \(extra\)|slamball\ ticket\ benefits\ \(extra\)|slamball\ ticket\ benefit\ \(bonus\)|slamball\ ticket\ benefits\ \(bonus\)|slamball\ ticket\ benefit\ \(additional\)|slamball\ ticket\ benefits\ \(additional\)|slamball\ ticket\ benefit\ \(available\)|slamball\ ticket\ benefits\ \(available\)|slamball\ ticket\ benefit\ \(offered\)|slamball\ ticket\ benefits\ \(offered\)|slamball\ ticket\ benefit\ \(provided\)|slamball\ ticket\ benefits\ \(provided\)|slamball\ ticket\ benefit\ \(complimentary\)|slamball\ ticket\ benefits\ \(complimentary\)|slamball\ ticket\ benefit\ \(free\ of\ charge\)|slamball\ ticket\ benefits\ \(free\ of\ charge\)|slamball\ ticket\ benefit\ \(at\ no\ cost\)|slamball\ ticket\ benefits\ \(at\ no\ cost\)|slamball\ ticket\ benefit\ \(where\ applicable\)|slamball\ ticket\ benefits\ \(where\ applicable\)|slamball\ ticket\ benefit\ \(subject\ to\ availability\)|slamball\ ticket\ benefits\ \(subject\ to\ availability\)|slamball\ ticket\ benefit\ \(terms\ apply\)|slamball\ ticket\ benefits\ \(terms\ apply\)|slamball\ ticket\ benefit\ optional|slamball\ ticket\ benefits\ optional|optional\ slamball\ ticket\ benefit|optional\ slamball\ ticket\ benefits|slamball\ ticket\ optional\ benefit|slamball\ ticket\ optional\ benefits|slamball\ ticket\ benefit\ as\ an\ extra|slamball\ ticket\ benefits\ as\ an\ extra|slamball\ ticket\ benefit\ as\ a\ bonus|slamball\ ticket\ benefits\ as\ a\ bonus|slamball\ ticket\ benefit\ where\ applicable|slamball\ ticket\ benefits\ where\ applicable|slamball\ ticket\ benefit\ subject\ to\ availability|slamball\ ticket\ benefits\ subject\ to\ availability|slamball\ ticket\ benefit\ terms\ apply|slamball\ ticket\ benefits\ terms\ apply|slamball\ ticket\ benefit\ at\ no\ extra\ cost|slamball\ ticket\ benefits\ at\ no\ extra\ cost|slamball\ ticket\ benefit\ free\ of\ charge|slamball\ ticket\ benefits\ free\ of\ charge|slamball\ ticket\ benefit\ at\ no\ charge|slamball\ ticket\ benefits\ at\ no\ charge|slamball\ ticket\ benefit\ as\ part\ of\ compensation|slamball\ ticket\ benefits\ as\ part\ of\ compensation|slamball\ ticket\ benefit\ available\ now|slamball\ ticket\ benefits\ available\ now|slamball\ ticket\ benefit\ to\ employees|slamball\ ticket\ benefits\ to\ employees|slamball\ ticket\ benefit\ offering|slamball\ ticket\ benefits\ offering|slamball\ ticket\ benefit\ as\ well|slamball\ ticket\ benefits\ as\ well|slamball\ ticket\ benefit\ daily|slamball\ ticket\ benefits\ daily|slamball\ ticket\ benefit\ at\ work|slamball\ ticket\ benefits\ at\ work|slamball\ ticket\ benefit\ on\ site|slamball\ ticket\ benefits\ on\ site|slamball\ ticket\ benefit\ program\ at\ work|slamball\ ticket\ benefit\ program\ on\ site|slamball\ ticket\ benefit—included|slamball\ ticket\ benefits—included|slamball\ ticket\ benefit\ \&\ program|slamball\ ticket\ benefits\ \&\ program|slamball\ ticket\ benefit\ \(no\ cost\)|slamball\ ticket\ benefits\ \(no\ cost\)|slamball\ ticket\ benefit\ for\ the\ season|slamball\ ticket\ benefits\ for\ the\ season|slamball\ ticket\ benefit\ annual|slamball\ ticket\ benefits\ annual|eligible\ for\ slamball\ ticket\ benefit|eligible\ for\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ eligible|slamball\ ticket\ benefits\ eligible|free\ slamball\ ticket\ benefit\ \(optional\)|free\ slamball\ ticket\ benefits\ \(optional\)|slamball\ ticket\ benefit\ \(perk\)|slamball\ ticket\ benefits\ \(perk\)|slamball\ ticket\ benefit\ \(yearly\)|slamball\ ticket\ benefits\ \(yearly\)|slamball\ ticket\ benefit\ \(seasonal\)|slamball\ ticket\ benefits\ \(seasonal\)|slamball\ ticket\ benefit\ \(unlimited\)|slamball\ ticket\ benefits\ \(unlimited\)|slamball\ ticket\ benefit\ \(for\ all\)|slamball\ ticket\ benefits\ \(for\ all\)|slamball\ ticket\ benefit\ \(season\)|slamball\ ticket\ benefits\ \(season\)|slamball\ ticket\ benefit\ for\ cousin|slamball\ ticket\ benefits\ for\ cousin|slamball\ ticket\ benefit\ for\ son|slamball\ ticket\ benefits\ for\ son|slamball\ ticket\ benefit\ for\ daughter|slamball\ ticket\ benefits\ for\ daughter|slamball\ ticket\ benefit\ for\ brother|slamball\ ticket\ benefits\ for\ brother|slamball\ ticket\ benefit\ for\ sister|slamball\ ticket\ benefits\ for\ sister|slamball\ ticket\ benefit\ for\ husband|slamball\ ticket\ benefits\ for\ husband|slamball\ ticket\ benefit\ for\ wife|slamball\ ticket\ benefits\ for\ wife|slamball\ ticket\ benefit\ for\ niece|slamball\ ticket\ benefits\ for\ niece|slamball\ ticket\ benefit\ for\ nephew|slamball\ ticket\ benefits\ for\ nephew|slamball\ ticket\ benefit\ for\ uncle|slamball\ ticket\ benefits\ for\ uncle|slamball\ ticket\ benefit\ for\ aunt|slamball\ ticket\ benefits\ for\ aunt|slamball\ ticket\ benefit\ for\ grandchild|slamball\ ticket\ benefits\ for\ grandchild|slamball\ ticket\ benefit\ for\ sibling|slamball\ ticket\ benefits\ for\ sibling|slamball\ ticket\ benefit\ for\ parent|slamball\ ticket\ benefits\ for\ parent|slamball\ ticket\ benefit\ for\ mother|slamball\ ticket\ benefits\ for\ mother|slamball\ ticket\ benefit\ for\ father|slamball\ ticket\ benefits\ for\ father|slamball\ ticket\ benefit\ for\ child|slamball\ ticket\ benefits\ for\ child|slamball\ ticket\ benefit\ for\ spouse|slamball\ ticket\ benefits\ for\ spouse|slamball\ ticket\ benefit\ for\ partner|slamball\ ticket\ benefits\ for\ partner|slamball\ ticket\ benefit\ for\ dependent|slamball\ ticket\ benefits\ for\ dependent|slamball\ ticket\ benefit\ for\ retiree|slamball\ ticket\ benefits\ for\ retiree|slamball\ ticket\ benefit\ for\ veteran|slamball\ ticket\ benefits\ for\ veteran|slamball\ ticket\ benefit\ for\ senior|slamball\ ticket\ benefits\ for\ senior|slamball\ ticket\ benefit\ for\ grandparent|slamball\ ticket\ benefits\ for\ grandparent|slamball\ ticket\ benefit\ for\ toddler|slamball\ ticket\ benefits\ for\ toddler|slamball\ ticket\ benefit\ for\ infant|slamball\ ticket\ benefits\ for\ infant|slamball\ ticket\ benefit\ for\ baby|slamball\ ticket\ benefits\ for\ baby|slamball\ ticket\ benefit\ for\ teen|slamball\ ticket\ benefits\ for\ teen|slamball\ ticket\ benefit\ for\ teenager|slamball\ ticket\ benefits\ for\ teenager|slamball\ ticket\ benefit\ for\ adult|slamball\ ticket\ benefits\ for\ adult|slamball\ ticket\ benefit\ for\ woman|slamball\ ticket\ benefits\ for\ woman|slamball\ ticket\ benefit\ for\ man|slamball\ ticket\ benefits\ for\ man|slamball\ ticket\ benefit\ for\ girl|slamball\ ticket\ benefits\ for\ girl|slamball\ ticket\ benefit\ for\ boy|slamball\ ticket\ benefits\ for\ boy|slamball\ ticket\ benefit\ for\ your\ family|slamball\ ticket\ benefits\ for\ your\ family|slamball\ ticket\ benefit\ for\ family|slamball\ ticket\ benefits\ for\ family|slamball\ ticket\ benefit\ for\ your\ friends|slamball\ ticket\ benefits\ for\ your\ friends|slamball\ ticket\ benefit\ program\ included|slamball\ ticket\ benefits\ program\ included|slamball\ ticket\ benefit\ package\ included|slamball\ ticket\ benefits\ package\ included|slamball\ ticket\ benefit\ plan\ included|slamball\ ticket\ benefits\ plan\ included|slamball\ ticket\ benefit\ for\ coworkers|slamball\ ticket\ benefits\ for\ coworkers|slamball\ ticket\ benefit\ for\ co\-workers|slamball\ ticket\ benefits\ for\ co\-workers|slamball\ ticket\ benefit\ for\ coworker|slamball\ ticket\ benefits\ for\ coworker|slamball\ ticket\ benefit\ tomorrow|slamball\ ticket\ benefits\ tomorrow|slamball\ ticket\ benefit\ forever|slamball\ ticket\ benefits\ forever|slamball\ ticket\ benefit\ plus|slamball\ ticket\ benefits\ plus|slamball\ ticket\ benefit\ tonight|slamball\ ticket\ benefits\ tonight|slamball\ ticket\ benefit\ always|slamball\ ticket\ benefits\ always|slamball\ ticket\ benefit\ gym|slamball\ ticket\ benefits\ gym|slamball\ ticket\ benefit\ \(gym\)|slamball\ ticket\ benefits\ \(gym\)|slamball\ ticket\ benefit\ for\ friend|slamball\ ticket\ benefits\ for\ friend|slamball\ ticket\ benefit\ for\ friends|slamball\ ticket\ benefits\ for\ friends|slamball\ ticket\ benefit\ for\ grandma|slamball\ ticket\ benefits\ for\ grandma|slamball\ ticket\ benefit\ for\ grandpa|slamball\ ticket\ benefits\ for\ grandpa|slamball\ ticket\ benefit\ for\ roommate|slamball\ ticket\ benefits\ for\ roommate|slamball\ ticket\ benefit\ for\ boyfriend|slamball\ ticket\ benefits\ for\ boyfriend|slamball\ ticket\ benefit\ for\ girlfriend|slamball\ ticket\ benefits\ for\ girlfriend|slamball\ ticket\ benefit\ of\ \$650|slamball\ ticket\ benefits\ of\ \$650|slamball\ ticket\ benefit\ worth\ \$650|slamball\ ticket\ benefits\ worth\ \$650|slamball\ ticket\ benefit\ up\ to\ \$650|slamball\ ticket\ benefits\ up\ to\ \$650|slamball\ ticket\ benefit\ \$650|slamball\ ticket\ benefits\ \$650|slamball\ ticket\ benefit\ of\ \$750|slamball\ ticket\ benefits\ of\ \$750|slamball\ ticket\ benefit\ worth\ \$750|slamball\ ticket\ benefits\ worth\ \$750|slamball\ ticket\ benefit\ up\ to\ \$750|slamball\ ticket\ benefits\ up\ to\ \$750|slamball\ ticket\ benefit\ \$750|slamball\ ticket\ benefits\ \$750|slamball\ ticket\ benefit\ of\ \$850|slamball\ ticket\ benefits\ of\ \$850|slamball\ ticket\ benefit\ worth\ \$850|slamball\ ticket\ benefits\ worth\ \$850|slamball\ ticket\ benefit\ up\ to\ \$850|slamball\ ticket\ benefits\ up\ to\ \$850|slamball\ ticket\ benefit\ \$850|slamball\ ticket\ benefits\ \$850|slamball\ ticket\ benefit\ \(pool\)|slamball\ ticket\ benefits\ \(pool\)|slamball\ ticket\ benefit\ \(court\)|slamball\ ticket\ benefits\ \(court\)|slamball\ ticket\ benefit\ \(field\)|slamball\ ticket\ benefits\ \(field\)|slamball\ ticket\ benefit\ \(track\)|slamball\ ticket\ benefits\ \(track\)|slamball\ ticket\ benefit\ \(rink\)|slamball\ ticket\ benefits\ \(rink\)|slamball\ ticket\ benefit\ \(studio\)|slamball\ ticket\ benefits\ \(studio\)|slamball\ ticket\ benefit"|slamball\ ticket\ benefits"|slamball\ ticket\ benefit'|slamball\ ticket\ benefits'|slamball\ ticket\ benefit\]|slamball\ ticket\ benefits\]|slamball\ ticket\ benefit\}|slamball\ ticket\ benefits\}|slamball\ ticket\ benefit”|slamball\ ticket\ benefits”|slamball\ ticket\ benefit’|slamball\ ticket\ benefits’|slamball\ ticket\ benefit»|slamball\ ticket\ benefits»|employer\ slamball\ ticket\ benefit|employer\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ paid|slamball\ ticket\ benefits\ paid|slamball\ ticket\ benefit\ quarterly|slamball\ ticket\ benefits\ quarterly|slamball\ ticket\ benefit\ 2x\ a\ month|slamball\ ticket\ benefits\ 2x\ a\ month|slamball\ ticket\ benefit\ 2x\ per\ month|slamball\ ticket\ benefits\ 2x\ per\ month|slamball\ ticket\ benefit\ 2x\ monthly|slamball\ ticket\ benefits\ 2x\ monthly|\-\ slamball\ ticket\ benefit|\-\ slamball\ ticket\ benefits|•\ slamball\ ticket\ benefit|•\ slamball\ ticket\ benefits|·\ slamball\ ticket\ benefit|·\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ —|slamball\ ticket\ benefits\ —|slamball\ ticket\ benefit\ •|slamball\ ticket\ benefits\ •|slamball\ ticket\ benefit\ \(sauna\)|slamball\ ticket\ benefits\ \(sauna\)|slamball\ ticket\ benefit\ \(spa\)|slamball\ ticket\ benefits\ \(spa\)|slamball\ ticket\ benefit\ sauna|slamball\ ticket\ benefits\ sauna|slamball\ ticket\ benefit\ spa|slamball\ ticket\ benefits\ spa|slamball\ ticket\ benefit\ for\ pets|slamball\ ticket\ benefits\ for\ pets|slamball\ ticket\ benefit\ for\ pet|slamball\ ticket\ benefits\ for\ pet|slamball\ ticket\ benefit\ plus\ perks|slamball\ ticket\ benefits\ plus\ perks|slamball\ ticket\ benefit\ plus\ benefits|slamball\ ticket\ benefits\ plus\ benefits|slamball\ ticket\ benefit\ plus\ extras|slamball\ ticket\ benefits\ plus\ extras|slamball\ ticket\ benefit\ plus\ rewards|slamball\ ticket\ benefits\ plus\ rewards|slamball\ ticket\ benefit\ plus\ bonuses|slamball\ ticket\ benefits\ plus\ bonuses|slamball\ ticket\ benefit\ of\ \$450|slamball\ ticket\ benefits\ of\ \$450|slamball\ ticket\ benefit\ worth\ \$450|slamball\ ticket\ benefits\ worth\ \$450|slamball\ ticket\ benefit\ up\ to\ \$450|slamball\ ticket\ benefits\ up\ to\ \$450|slamball\ ticket\ benefit\ \$450|slamball\ ticket\ benefits\ \$450|slamball\ ticket\ benefit\ of\ \$550|slamball\ ticket\ benefits\ of\ \$550|slamball\ ticket\ benefit\ worth\ \$550|slamball\ ticket\ benefits\ worth\ \$550|slamball\ ticket\ benefit\ up\ to\ \$550|slamball\ ticket\ benefits\ up\ to\ \$550|slamball\ ticket\ benefit\ \$550|slamball\ ticket\ benefits\ \$550|slamball\ ticket\ benefit\ of\ \$350|slamball\ ticket\ benefits\ of\ \$350|slamball\ ticket\ benefit\ worth\ \$350|slamball\ ticket\ benefits\ worth\ \$350|slamball\ ticket\ benefit\ up\ to\ \$350|slamball\ ticket\ benefits\ up\ to\ \$350|slamball\ ticket\ benefit\ \$350|slamball\ ticket\ benefits\ \$350|\$350\ slamball\ ticket\ benefit|\$350\ slamball\ ticket\ benefits|up\ to\ \$350\ slamball\ ticket\ benefit|up\ to\ \$350\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ of\ \$1050|slamball\ ticket\ benefits\ of\ \$1050|slamball\ ticket\ benefit\ worth\ \$1050|slamball\ ticket\ benefits\ worth\ \$1050|slamball\ ticket\ benefit\ up\ to\ \$1050|slamball\ ticket\ benefits\ up\ to\ \$1050|slamball\ ticket\ benefit\ \$1050|slamball\ ticket\ benefits\ \$1050|\$1050\ slamball\ ticket\ benefit|\$1050\ slamball\ ticket\ benefits|up\ to\ \$1050\ slamball\ ticket\ benefit|up\ to\ \$1050\ slamball\ ticket\ benefits|slamball\ ticket\ benefit\ for\ dogs|slamball\ ticket\ benefits\ for\ dogs|slamball\ ticket\ benefit\ for\ cats|slamball\ ticket\ benefits\ for\ cats|slamball\ ticket\ benefit\ for\ pet\ owners|slamball\ ticket\ benefits\ for\ pet\ owners|slamball\ ticket\ benefit\ \(dogs\)|slamball\ ticket\ benefits\ \(dogs\)|slamball\ ticket\ benefit\ \(cats\)|slamball\ ticket\ benefits\ \(cats\)|slamball\ ticket\ benefit\ 3x\ a\ month|slamball\ ticket\ benefits\ 3x\ a\ month|slamball\ ticket\ benefit\ 3x\ per\ month|slamball\ ticket\ benefits\ 3x\ per\ month|slamball\ ticket\ benefit\ 3x\ monthly|slamball\ ticket\ benefits\ 3x\ monthly|slamball\ ticket\ benefit\ twice\ per\ month|slamball\ ticket\ benefits\ twice\ per\ month|slamball\ ticket\ benefit\ once\ per\ month|slamball\ ticket\ benefits\ once\ per\ month|slamball\ ticket\ benefit\ for\ teams|slamball\ ticket\ benefits\ for\ teams|slamball\ ticket\ benefit\ for\ the\ teams|slamball\ ticket\ benefits\ for\ the\ teams|slamball\ ticket\ benefit\ payment|slamball\ ticket\ benefits\ payment|slamball\ ticket\ benefit\ payments|slamball\ ticket\ benefits\ payments|slamball\ ticket\ benefit\ contribution|slamball\ ticket\ benefits\ contribution|slamball\ ticket\ benefit\ contributions|slamball\ ticket\ benefits\ contributions|slamball\ ticket\ benefit\ program\ \$400|slamball\ ticket\ benefits\ program\ \$400|slamball\ ticket\ benefit\ package\ \$400|slamball\ ticket\ benefits\ package\ \$400|slamball\ ticket\ benefit\ plan\ \$400|slamball\ ticket\ benefits\ plan\ \$400|slamball\ ticket\ benefit\ program\ worth\ \$400|slamball\ ticket\ benefits\ program\ worth\ \$400|slamball\ ticket\ benefit\ package\ worth\ \$400|slamball\ ticket\ benefits\ package\ worth\ \$400|free\ slamball\ ticket\ benefit\ \$400|free\ slamball\ ticket\ benefits\ \$400|slamball\ ticket\ benefit\ for\ staff\?|slamball\ ticket\ benefits\ for\ staff\?|slamball\ ticket\ benefit\ for\ employees\?|slamball\ ticket\ benefits\ for\ employees\?|slamball\ ticket\ benefit\ for\ staff:|slamball\ ticket\ benefits\ for\ staff:|slamball\ ticket\ benefit\ for\ employees:|slamball\ ticket\ benefits\ for\ employees:|slamball\ ticket\ benefit\ for\ team\?|slamball\ ticket\ benefits\ for\ team\?|slamball\ ticket\ benefit\ for\ teams\?|slamball\ ticket\ benefits\ for\ teams\?|slamball\ ticket\ benefits\ for\ directors|slamball\ ticket\ benefits\ on\ joining|the\ slamball\ ticket\ benefits\ for\ employees|slamball\ ticket\ benefits\ package\ provided|slamball\ ticket\ benefits\ for\ gig\ workers|slamball\ ticket\ benefits\ worth\ \$200|slamball\ ticket\ benefits\ program\ on\ site|slamball\ ticket\ benefit\ \$250|slamball\ ticket\ benefit\ for\ ferrets|slamball\ ticket\ benefits\ for\ ferrets|slamball\ ticket\ benefit\ administration|slamball\ ticket\ benefits\ administration|slamball\ ticket\ benefit\ provided\ monthly|slamball\ ticket\ benefits\ provided\ monthly|slamball\ ticket\ benefits\ for\ nurses|slamball\ ticket\ benefits\ for\ drivers|slamball\ ticket\ benefit\ for\ all\ nurses|slamball\ ticket\ benefits\ for\ all\ nurses|slamball\ ticket\ benefit\ of\ \$12345|slamball\ ticket\ benefits\ of\ \$12345|slamball\ ticket\ benefit\ worth\ \$12345|slamball\ ticket\ benefits\ worth\ \$12345|slamball\ ticket\ benefit\ up\ to\ \$12345|slamball\ ticket\ benefits\ up\ to\ \$12345|slamball\ ticket\ benefit\ \$12345|slamball\ ticket\ benefits\ \$12345|\$12345\ slamball\ ticket\ benefit|\$12345\ slamball\ ticket\ benefits|up\ to\ \$12345\ slamball\ ticket\ benefit|up\ to\ \$12345\ slamball\ ticket\ benefits|a\ slamball\-ticket\-benefits|a\ slamball\-ticket\-benefit\ program|a\ slamball\-ticket\-benefits\ program|a\ slamball\-ticket\-benefit\ plan|a\ slamball\-ticket\-benefits\ plan|a\ slamball\-ticket\-benefit\ package|a\ slamball\-ticket\-benefits\ package|the\ slamball\-ticket\-benefit\ program|the\ slamball\-ticket\-benefits\ program|the\ slamball\-ticket\-benefit\ plan|the\ slamball\-ticket\-benefits\ plan|the\ slamball\-ticket\-benefit\ package|the\ slamball\-ticket\-benefits\ package|complimentary\ slamball\ ticket\ benefit\ for\ volunteers|complimentary\ slamball\ ticket\ benefits\ for\ volunteers|complimentary\ slamball\ ticket\ benefit\ for\ dependents|complimentary\ slamball\ ticket\ benefits\ for\ dependents|complimentary\ slamball\ ticket\ benefit\ for\ staff|complimentary\ slamball\ ticket\ benefits\ for\ staff|complimentary\ slamball\ ticket\ benefit\ for\ employees|complimentary\ slamball\ ticket\ benefits\ for\ employees|complimentary\ slamball\-ticket\-benefit|complimentary\ slamball\-ticket\-benefits|yearly\ slamball\ ticket\ benefit\ for\ volunteers|yearly\ slamball\ ticket\ benefits\ for\ volunteers|yearly\ slamball\ ticket\ benefit\ for\ dependents|yearly\ slamball\ ticket\ benefits\ for\ dependents|yearly\ slamball\ ticket\ benefit\ for\ staff|yearly\ slamball\ ticket\ benefits\ for\ staff|yearly\ slamball\ ticket\ benefit\ for\ employees|yearly\ slamball\ ticket\ benefits\ for\ employees|yearly\ slamball\-ticket\-benefit|yearly\ slamball\-ticket\-benefits|slamball\ ticket\ benefit\ for\ all\ volunteers|slamball\ ticket\ benefits\ for\ all\ volunteers|slamball\ ticket\ benefit\ for\ all\ dependents|slamball\ ticket\ benefits\ for\ all\ dependents|slamball\ ticket\ benefit\ program\ for\ volunteers|slamball\ ticket\ benefits\ program\ for\ volunteers|slamball\ ticket\ benefit\ program\ for\ dependents|slamball\ ticket\ benefits\ program\ for\ dependents|slamball\ ticket\ benefit\ plan\ for\ volunteers|slamball\ ticket\ benefits\ plan\ for\ volunteers|slamball\ ticket\ benefit\ plan\ for\ dependents|slamball\ ticket\ benefits\ plan\ for\ dependents|the\ slamball\ ticket\-benefit|free\ slamball\-ticket\-benefit|free\ slamball\-ticket\-benefits|monthly\ slamball\-ticket\-benefit|monthly\ slamball\-ticket\-benefits|our\ slamball\-ticket\-benefit|our\ slamball\-ticket\-benefits|your\ slamball\-ticket\-benefit|your\ slamball\-ticket\-benefits|with\ slamball\-ticket\-benefit|with\ slamball\-ticket\-benefits|includes\ slamball\-ticket\-benefit|includes\ slamball\-ticket\-benefits|includes\ a\ slamball\-ticket\-benefit|includes\ a\ slamball\-ticket\-benefits|includes\ the\ slamball\-ticket\-benefit|includes\ the\ slamball\-ticket\-benefits|with\ a\ slamball\-ticket\-benefit|with\ a\ slamball\-ticket\-benefits|with\ the\ slamball\-ticket\-benefit|with\ the\ slamball\-ticket\-benefits|free\ slamball\ ticket\-benefit|free\ slamball\ ticket\-benefits|monthly\ slamball\ ticket\-benefit|monthly\ slamball\ ticket\-benefits|our\ slamball\ ticket\-benefit|our\ slamball\ ticket\-benefits|slamball\-ticket\-benefit\ program|slamball\-ticket\-benefits\ program|free\ slamball\-ticket\-benefit\ program|monthly\ slamball\-ticket\-benefit\ program|slamball\-ticket\-benefit\ plan|slamball\-ticket\-benefits\ plan|free\ slamball\-ticket\-benefit\ plan|monthly\ slamball\-ticket\-benefit\ plan|slamball\-ticket\-benefit\ package|slamball\-ticket\-benefits\ package|free\ slamball\-ticket\-benefit\ package|monthly\ slamball\-ticket\-benefit\ package|\(slamball\-ticket\-benefit\)|\(slamball\-ticket\-benefits\)|\(slamball\ ticket\ benefits\)|\(slamball\-ticket\ benefit\)|\(slamball\-ticket\ benefits\)|slamball\-ticket\-benefit\.\.\.|slamball\-ticket\-benefits\.\.\.|excellent\ slamball\ ticket\ benefit|excellent\ slamball\ ticket\ benefits|excellent\ slamball\-ticket\-benefit|excellent\ slamball\-ticket\-benefits|generous\ slamball\-ticket\-benefit|generous\ slamball\-ticket\-benefits|a\ generous\ slamball\ ticket\ benefit|a\ generous\ slamball\ ticket\ benefits|a\ generous\ slamball\-ticket\-benefit|a\ generous\ slamball\-ticket\-benefits|the\ generous\ slamball\ ticket\ benefit|the\ generous\ slamball\ ticket\ benefits|the\ generous\ slamball\-ticket\-benefit|the\ generous\ slamball\-ticket\-benefits|great\ slamball\-ticket\-benefit|great\ slamball\-ticket\-benefits|fantastic\ slamball\ ticket\ benefit|fantastic\ slamball\ ticket\ benefits|fantastic\ slamball\-ticket\-benefit|fantastic\ slamball\-ticket\-benefits|amazing\ slamball\-ticket\-benefit|amazing\ slamball\-ticket\-benefits|superb\ slamball\ ticket\ benefit|superb\ slamball\ ticket\ benefits|superb\ slamball\-ticket\-benefit|superb\ slamball\-ticket\-benefits|outstanding\ slamball\-ticket\-benefit|outstanding\ slamball\-ticket\-benefits|incredible\ slamball\ ticket\ benefit|incredible\ slamball\ ticket\ benefits|incredible\ slamball\-ticket\-benefit|incredible\ slamball\-ticket\-benefits|slamball\ ticket\ benefit\ provided\ to\ staff|slamball\ ticket\ benefits\ provided\ to\ staff|slamball\ ticket\ benefit\ provided\ to\ employees|slamball\ ticket\ benefits\ provided\ to\ employees|slamball\ ticket\ benefit\ provided\ to\ all\ staff|slamball\ ticket\ benefits\ provided\ to\ all\ staff|slamball\ ticket\ benefit\ provided\ to\ all\ employees|slamball\ ticket\ benefits\ provided\ to\ all\ employees|slamball\ ticket\ benefit\ on\ offer|slamball\ ticket\ benefits\ on\ offer|slamball\ ticket\ benefit\ after\ 30\ days|slamball\ ticket\ benefits\ after\ 30\ days|slamball\ ticket\ benefit\ after\ 60\ days|slamball\ ticket\ benefits\ after\ 60\ days|slamball\ ticket\ benefit\ after\ 90\ days|slamball\ ticket\ benefits\ after\ 90\ days|slamball\ ticket\ benefit\ after\ 3\ months|slamball\ ticket\ benefits\ after\ 3\ months|slamball\ ticket\ benefit\ after\ six\ months|slamball\ ticket\ benefits\ after\ six\ months|slamball\ ticket\ benefits\ worth\ \$500|slamball\ ticket\ benefits\ worth\ \$100|slamball\ ticket\ benefit\ valued\ at\ \$500|slamball\ ticket\ benefits\ valued\ at\ \$500|slamball\ ticket\ benefit\ worth\ 500|slamball\ ticket\ benefits\ worth\ 500|slamball\ ticket\ benefit\ worth\ 500\ dollars|slamball\ ticket\ benefits\ worth\ 500\ dollars|a\ slamball\ ticket\ benefit\ on\ offer|the\ slamball\ ticket\ benefit\ on\ offer|slamball﻿ticket﻿benefit|slamball﻿ticket﻿benefits|slamball\ ticket﻿benefit|slamball\ ticket﻿benefits|slamball﻿ticket\ benefit)[.!)]?$/.test(x));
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
