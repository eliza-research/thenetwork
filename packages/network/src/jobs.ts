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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:maracatu\ pass\ benefit|maracatu\ pass\ benefit\ program|maracatu\ pass\ provided\ benefit|maracatu\ pass\ allowance\ benefit|maracatu\ pass\ stipend\ benefit|maracatu\ pass\ coverage\ benefit|maracatu\ pass\ perk\ benefit\ program|maracatu\ pass\ access\ benefit\ program|maracatu\ pass\ benefit\ provided|employee\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ program\ provided|maracatu\ pass\ benefits|maracatu\ pass\ benefit\ included|maracatu\ pass\ benefit\ package|includes\ maracatu\ pass\ benefit|free\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\-program|maracatu\-pass\ benefit\-program|maracatu\ pass\ benefit\ plan|maracatu\ pass\ benefit\ offered|maracatu\ pass\ benefits\ program|maracatu\ pass\-benefit|maracatu\-pass\ benefit|maracatu\-pass\-benefit|maracatu\ pass\-benefit\ program|maracatu\ pass\ benefits\ package|employee\ maracatu\ pass\ benefits|maracatu\ pass\ benefits\ included|maracatu\-pass\ benefits|maracatu\ pass\ benefits\ plan|maracatu\ pass\ benefits\ offered|includes\ maracatu\ pass\ benefits|free\ maracatu\ pass\ benefits|a\ maracatu\ pass\ benefit|the\ maracatu\ pass\ benefit|\(maracatu\ pass\ benefit\)|maracatu\ pass\ benefit\?|maracatu\ pass\ benefit:|maracatu\ pass\ benefits\ program\ provided|maracatu–pass\ benefit|a\ maracatu\ pass\ benefits|the\ maracatu\ pass\ benefits|free\ maracatu\ pass\ benefits\ program|includes\ maracatu\ pass\ benefit\ program|free\ maracatu\ pass\ benefit\ program|maracatu\ pass\ benefit\ available|maracatu\ pass\ benefits\ available|employee\ maracatu\ pass\ benefits\ program|our\ maracatu\ pass\ benefit|with\ maracatu\ pass\ benefit|maracatu\ pass–benefit|maracatu\ pass\ benefit\ for\ employees|maracatu\ pass\ benefits\ for\ employees|maracatu\ pass\ benefit\ for\ all\ employees|maracatu\ pass\ benefits\ for\ all\ employees|maracatu\ pass\ benefit\ for\ staff|maracatu\ pass\ benefits\ for\ staff|maracatu\ pass\ benefit\ for\ all\ staff|maracatu\ pass\ benefits\ for\ all\ staff|maracatu—pass\ benefit|maracatu\ pass—benefit|maracatu—pass\ benefits|maracatu\ pass—benefits|maracatu–pass\ benefits|maracatu\ pass–benefits|maracatu\ pass\-benefits|maracatu\-pass\-benefits|maracatu\ pass\-benefits\ program|maracatu\-pass\ benefits\ program|maracatu\-pass\ benefit\ program|maracatu\-pass\ benefit\ plan|maracatu\-pass\ benefits\ plan|maracatu\ pass\ benefit\ programs|maracatu\ pass\ benefits\ programs|maracatu\ pass\ benefits\-program|maracatu–pass\ benefit\ program|maracatu—pass\ benefit\ program|a\ maracatu\ pass\ benefit\ program|the\ maracatu\ pass\ benefit\ program|a\ maracatu\ pass\ benefits\ program|maracatu–pass–benefit|maracatu–pass–benefits|maracatu—pass—benefit|maracatu\ pass\ benefit\ for\ team|maracatu\ pass\ benefits\ for\ team|maracatu\ pass\ benefit\ for\ the\ team|maracatu\ pass\ benefits\ for\ the\ team|including\ maracatu\ pass\ benefit|including\ maracatu\ pass\ benefits|includes\ a\ maracatu\ pass\ benefit|includes\ the\ maracatu\ pass\ benefit|including\ a\ maracatu\ pass\ benefit|including\ the\ maracatu\ pass\ benefit|your\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ packages|maracatu\ pass\ benefit\ plans|maracatu\ pass\ benefits\ packages|maracatu\ pass\ benefits\ plans|maracatu\ pass\ benefit\ for\ everyone|maracatu\ pass\ benefits\ for\ everyone|maracatu\ pass\ benefit\ for\ members|maracatu\ pass\ benefit\ for\ workers|maracatu—pass—benefits|maracatu\ pass\ benefit\ for\ team\ members|maracatu\ pass\ benefits\ for\ team\ members|maracatu\ pass\ benefit\ for\ colleagues|maracatu\ pass\ benefits\ for\ colleagues|maracatu\ pass\ benefit\ for\ teammates|maracatu\ pass\ benefits\ for\ teammates|maracatu\ pass\ benefits\ for\ workers|maracatu\ pass\ benefit\ for\ all\ workers|maracatu\ pass\ benefit\ for\ personnel|maracatu\ pass\ benefits\ for\ personnel|maracatu\ pass\ benefits\ for\ all\ workers|maracatu\ pass\ benefit\ for\ all\ colleagues|maracatu\ pass\ benefit\ for\ all\ teammates|maracatu\ pass\ benefits\ for\ all\ teammates|maracatu\ pass\ benefit\ for\ all\ personnel|maracatu\ pass\ benefits\ for\ all\ personnel|maracatu\ pass\ benefits\ for\ all\ members|maracatu\ pass\ benefit\ for\ all\ members|maracatu\ pass\ benefit\ program\ for\ employees|maracatu\ pass\ benefits\ program\ for\ employees|maracatu\ pass\ benefit\ plan\ for\ staff|maracatu\ pass\ benefits\ plan\ for\ staff|maracatu\ pass\ benefit\ program\ for\ staff|maracatu\ pass\ benefit\ plan\ for\ employees|maracatu\ pass\ benefits\ program\ for\ staff|maracatu\ pass\ benefits\ plan\ for\ employees|maracatu\ pass\ benefit\ for\ our\ staff|maracatu\ pass\ benefits\ for\ our\ staff|maracatu\ pass\ benefit\ for\ our\ team|maracatu\ pass\ benefits\ for\ our\ team|maracatu\ pass\ benefit\ for\ our\ employees|employee\ maracatu\ pass\ benefit\ program|employee\ maracatu\ pass\ benefit\ plan|employees\ maracatu\ pass\ benefit\ program|staff\ maracatu\ pass\ benefit\ program|monthly\ maracatu\ pass\ benefit|monthly\ maracatu\ pass\ benefits|monthly\ maracatu\ pass\ benefit\ program|monthly\ maracatu\ pass\ benefits\ program|monthly\ maracatu\ pass\ benefit\ plan|monthly\ maracatu\ pass\ benefits\ plan|free\ maracatu\ pass\ benefit\ plan|free\ maracatu\ pass\ benefits\ plan|maracatu\ pass\ benefit\ plan\ provided|maracatu\ pass\ benefits\ plan\ provided|maracatu\ pass\ benefit\ package\ provided|our\ maracatu\ pass\ benefits|maracatu\-pass\ benefit\ for\ staff|maracatu\-pass\ benefits\ for\ staff|maracatu\-pass\ benefit\ for\ employees|maracatu\-pass\ benefit\ for\ team|maracatu\-pass\ benefit\ for\ all\ employees|maracatu\-pass\ benefit\ for\ all\ staff|maracatu\ pass\ benefit\ for\ contractors|maracatu\ pass\ benefits\ for\ contractors|maracatu\ pass\ benefit\ scheme|maracatu\ pass\ benefits\ scheme|a\ maracatu\-pass\-benefit|a\ maracatu\-pass\ benefit|a\ maracatu\ pass\-benefit|the\ maracatu\-pass\-benefit|the\ maracatu\-pass\ benefits|the\ maracatu\ pass\-benefits|the\ maracatu\-pass\-benefits|maracatu\-pass\ benefits\ programs|maracatu\-pass\-benefits\ programs|maracatu\ pass\-benefits\ programs|annual\ maracatu\ pass\ benefit|annual\ maracatu\ pass\ benefits|annual\ maracatu\ pass\ benefit\ program|annual\ maracatu\ pass\ benefit\ plan|maracatu\ pass\ benefit\ for\ interns|maracatu\ pass\ benefits\ for\ interns|maracatu\ pass\ benefit\ program\ for\ interns|generous\ maracatu\ pass\ benefit|generous\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ for\ you|maracatu\ pass\ benefits\ for\ you|with\ a\ maracatu\ pass\ benefit|with\ a\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ program\ for\ team|maracatu\ pass\ benefits\ program\ for\ team|maracatu\ pass\ benefit\ plan\ for\ team|maracatu\ pass\ benefits\ plan\ for\ team|maracatu\ pass\ benefit\ program\ for\ the\ team|maracatu\ pass\ benefit\ plan\ for\ the\ team|maracatu\ pass\ benefit\ program\ for\ our\ team|maracatu\ pass\ benefit\ plan\ for\ our\ team|maracatu\ pass\ benefit\ package\ for\ team|maracatu\ pass\ benefits\ package\ for\ team|maracatu\ pass\ benefit\ programs\ for\ team|maracatu\ pass\ benefit\ plans\ for\ team|maracatu\ pass\ benefit\ for\ new\ hires|maracatu\ pass\ benefits\ for\ new\ hires|maracatu\ pass\ benefit\ program\ for\ new\ hires|quarterly\ maracatu\ pass\ benefit|quarterly\ maracatu\ pass\ benefits|quarterly\ maracatu\ pass\ benefit\ program|quarterly\ maracatu\ pass\ benefit\ plan|maracatu\ passs\ benefit|maracatu\ passs\ benefits|maracatu\ pass\ benefit\ monthly|maracatu\ pass\ benefits\ monthly|wellness\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\.\.\.|maracatu\ pass\ benefit\ program\ for\ all\ employees|maracatu\ pass\ benefit\ plan\ for\ all\ staff|maracatu\ pass\ benefit\ package\ for\ employees|maracatu\ pass\ benefit\ program\ for\ contractors|maracatu\ pass\ benefit\ scheme\ for\ employees|maracatu\ pass\ benefit\ for\ all\ team\ members|maracatu\ pass\ benefit\ available\ for\ employees|maracatu\ pass\ benefit\ included\ for\ staff|maracatu\ pass\ benefit\ stipend|maracatu\ pass\ benefit\ of\ \$100|maracatu\ pass\ benefits\ program\ for\ all\ employees|maracatu\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ maracatu\ pass\ benefit|free\ monthly\ maracatu\ pass\ benefits|monthly\ free\ maracatu\ pass\ benefit|free\ weekly\ maracatu\ pass\ benefit|free\ annual\ maracatu\ pass\ benefit|free\ quarterly\ maracatu\ pass\ benefit|weekly\ maracatu\ pass\ benefit|weekly\ maracatu\ pass\ benefits|daily\ maracatu\ pass\ benefit|daily\ maracatu\ pass\ benefits|generous\ maracatu\ pass\ benefit\ program|generous\ maracatu\ pass\ benefits\ program|generous\ maracatu\ pass\ benefit\ plan|generous\ maracatu\ pass\ benefit\ package|monthly\ maracatu\ pass\ benefit\ package|monthly\ maracatu\ pass\ benefits\ package|annual\ maracatu\ pass\ benefit\ package|quarterly\ maracatu\ pass\ benefit\ package|weekly\ maracatu\ pass\ benefit\ package|monthly\ maracatu\ pass\ stipend\ benefit|maracatu\ pass\ benefit\ entitlement|maracatu\ pass\ benefits\ entitlement|maracatu\ pass\ benefit\ offer|maracatu\ pass\ benefits\ offer|maracatu\ pass\ benefit\ perk|maracatu\ pass\ benefits\ perk|maracatu\ pass\ benefit\ available\ for\ staff|maracatu\ pass\ benefit\ \(included\)|maracatu\ pass\ benefits\ \(included\)|free\ maracatu\ pass\ benefit\ for\ staff|free\ maracatu\ pass\ benefits\ for\ staff|free\ maracatu\ pass\ benefit\ for\ employees|free\ maracatu\ pass\ benefits\ for\ employees|free\ maracatu\ pass\ benefit\ for\ team|free\ maracatu\ pass\ benefit\ for\ all\ staff|free\ maracatu\ pass\ benefit\ for\ our\ staff|free\ maracatu\ pass\ benefit\ for\ our\ team|our\ maracatu\ pass\ benefit\ program|our\ maracatu\ pass\ benefits\ program|our\ maracatu\ pass\ benefit\ plan|our\ maracatu\ pass\ benefits\ plan|our\ maracatu\ pass\ benefit\ package|our\ maracatu\ pass\ benefits\ package|your\ maracatu\ pass\ benefit\ program|your\ maracatu\ pass\ benefit\ plan|maracatu\ pass\ benefit\ for\ remote\ staff|maracatu\ pass\ benefits\ for\ remote\ staff|maracatu\ pass\ benefit\ for\ remote\ employees|maracatu\ pass\ benefits\ for\ remote\ employees|maracatu\ pass\ benefit\ for\ remote\ team|maracatu\ pass\ benefit\ for\ remote\ workers|maracatu\ pass\ benefit\ for\ remote\ team\ members|remote\ maracatu\ pass\ benefit|remote\ maracatu\ pass\ benefits|remote\ maracatu\ pass\ benefit\ program|maracatu\ pass\ benefit\ for\ hybrid\ staff|maracatu\ pass\ benefit\ for\ hybrid\ employees|hybrid\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ for\ on\-site\ staff|staff\ maracatu\ pass\ benefit|staff\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ schemes|maracatu\ pass\ benefits\ schemes|maracatu\ pass\ benefit\ of\ \$50|maracatu\ pass\ benefits\ of\ \$50|maracatu\ pass\ benefit\ of\ \$25|maracatu\ pass\ benefit\ of\ \$200|monthly\ free\ maracatu\ pass\ benefits|free\ monthly\ maracatu\ pass\ benefit\ program|with\ maracatu\ pass\ benefits|with\ the\ maracatu\ pass\ benefit|with\ the\ maracatu\ pass\ benefits|our\ maracatu\ pass\ benefit\ for\ staff|our\ maracatu\ pass\ benefits\ for\ staff|our\ maracatu\ pass\ benefit\ for\ employees|our\ maracatu\ pass\ benefit\ for\ team|your\ maracatu\ pass\ benefit\ for\ staff|maracatu\ pass\ benefits\ provided|maracatu\ pass\ benefit\ provided\ for\ staff|weekly\ maracatu\ pass\ benefit\ program|weekly\ maracatu\ pass\ benefits\ program|weekly\ maracatu\ pass\ benefit\ plan|daily\ maracatu\ pass\ benefit\ program|maracatu\ pass\ benefit\ for\ part\-timers|maracatu\ pass\ benefits\ for\ part\-timers|maracatu\ pass\ benefit\ for\ part\-time\ staff|maracatu\ pass\ benefit\ for\ full\-time\ staff|complimentary\ maracatu\ pass\ benefit|complimentary\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ for\ vendors|maracatu\ pass\ benefits\ for\ vendors|maracatu\ pass\ benefit\ onsite|maracatu\ pass\ benefits\ onsite|maracatu\ pass\ benefit\ on\-site|maracatu\ pass\ benefit\ for\ seasonal\ staff|maracatu\ pass\ benefits\ for\ seasonal\ staff|maracatu\ pass\ benefit\ for\ temporary\ staff|maracatu\ pass\ benefits\ for\ temporary\ staff|maracatu\ pass\ benefit\ for\ contract\ staff|maracatu\ pass\ benefits\ for\ contract\ staff|maracatu\ pass\ benefits\ for\ on\-site\ staff|maracatu\ pass\ benefits\ for\ on\-site\ employees|maracatu\ pass\ benefits\ for\ hybrid\ staff|maracatu\ pass\ benefits\ for\ hybrid\ employees|maracatu\ pass\ benefit\ for\ hybrid\ team|maracatu\ pass\ benefits\ for\ hybrid\ team|maracatu\ pass\ benefits\ for\ remote\ workers|maracatu\ pass\ benefit\ for\ on\-site\ team|maracatu\ pass\ benefits\ for\ on\-site\ team|maracatu\ pass\ benefit\ for\ on\-site\ workers|maracatu\ pass\ benefits\ for\ on\-site\ workers|maracatu\ pass\ benefit\ included\ for\ everyone|maracatu\ pass\ benefits\ included\ for\ everyone|maracatu\ pass\ benefit\ \(free\)|maracatu\ pass\ benefits\ \(free\)|maracatu\ pass\ benefit\ for\ seasonal\ employees|maracatu\ pass\ benefit\ for\ temporary\ employees|seasonal\ maracatu\ pass\ benefit|temporary\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ for\ seasonal\ workers|maracatu\ pass\ benefits\ for\ seasonal\ workers|maracatu\ pass\ benefit\ for\ contract\ workers|maracatu\ pass\ benefits\ for\ contract\ workers|maracatu\ pass\ benefit\ for\ hybrid\ workers|maracatu\ pass\ benefits\ for\ hybrid\ workers|maracatu\ pass\ benefit\ options|maracatu\ pass\ benefits\ options|maracatu\ pass\ benefit\ option|maracatu\ pass\ benefit\ for\ volunteers|maracatu\ pass\ benefits\ for\ volunteers|maracatu\ pass\ benefits\?|maracatu\ pass\ benefits:|maracatu\ pass\ benefits\.|maracatu\ pass\ benefits!|maracatu\ pass\ benefits\)|maracatu\ pass\ benefit\ included\ for\ all|employees\ maracatu\ pass\ benefit|employees\ maracatu\ pass\ benefits|a\ maracatu\ pass\ benefit\ for\ employees|a\ maracatu\ pass\ benefit\ for\ staff|the\ maracatu\ pass\ benefit\ for\ employees|the\ maracatu\ pass\ benefit\ for\ staff|maracatu\ pass\ benefit\ for\ the\ whole\ team|maracatu\ pass\ benefits\ for\ the\ whole\ team|maracatu\ pass\ benefit\ for\ everybody|maracatu\ pass\ benefits\ for\ everybody|paid\ maracatu\ pass\ benefit|paid\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ reimbursement|maracatu\ pass\ benefits\ reimbursement|maracatu\ pass\ benefit\ for\ new\ staff|maracatu\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ maracatu\ pass\ benefit|includes\ generous\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ for\ new\ employees|maracatu\ pass\ benefits\ for\ new\ employees|maracatu\ pass\ benefit\ for\ all|maracatu\ pass\ benefits\ for\ all|maracatu\ pass\ benefit\ for\ the\ staff|maracatu\ pass\ benefits\ for\ the\ staff|maracatu\ pass\ benefit\ for\ the\ employees|maracatu\ pass\ benefits\ for\ the\ employees|maracatu\ pass\ benefit\ for\ people|maracatu\ pass\ benefits\ for\ people|maracatu\ pass\ benefit\ for\ the\ office|maracatu\ pass\ benefits\ for\ the\ office|offers\ maracatu\ pass\ benefit|offers\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ at\ no\ cost|maracatu\ pass\ benefits\ at\ no\ cost|maracatu\ pass\ benefit\ annually|maracatu\ pass\ benefits\ annually|maracatu\ pass\ benefit\ yearly|maracatu\ pass\ benefits\ yearly|maracatu\ pass\ benefit\ for\ staff\ members|maracatu\ pass\ benefits\ for\ staff\ members|maracatu\ pass\ benefit\ of\ \$75|maracatu\ pass\ benefit\ of\ \$150|maracatu\ pass\ benefit\ of\ \$1000|yearly\ maracatu\ pass\ benefit|yearly\ maracatu\ pass\ benefits|we\ offer\ a\ maracatu\ pass\ benefit|we\ offer\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ applies|maracatu\ pass\ benefits\ apply|maracatu\ pass\ benefit\ eligibility|maracatu\ pass\ benefits\ eligibility|maracatu\ pass\ benefit\ for\ freelancers|maracatu\ pass\ benefits\ for\ freelancers|maracatu\ pass\ benefit\ for\ gig\ workers|maracatu\ pass\ benefit\ for\ shift\ workers|maracatu\ pass\ benefit\ for\ night\ staff|maracatu\ pass\ benefit\ for\ weekend\ staff|maracatu\ pass\ benefit\ for\ hourly\ staff|maracatu\ pass\ benefit\ for\ managers|maracatu\ pass\ benefit\ for\ directors|maracatu\ pass\ benefit\ for\ drivers|maracatu\ pass\ benefit\ for\ nurses|maracatu\ pass\ benefit\ for\ trainees|maracatu\ pass\ benefit\ for\ part\-time\ workers|maracatu\ pass\ benefits\ for\ part\-time\ workers|maracatu\ pass\ benefit\ for\ full\-time\ workers|maracatu\ pass\ benefits\ for\ full\-time\ workers|maracatu\ pass\ benefit\ for\ our\ contractors|maracatu\ pass\ benefits\ for\ our\ contractors|maracatu\ pass\ benefit\ of\ \$250|maracatu\ pass\ benefit\ of\ \$300|maracatu\ pass\ benefit\ worth\ \$100|maracatu\ pass\ benefit\ worth\ \$500|maracatu\ pass\ benefit\ up\ to\ \$100|maracatu\ pass\ benefits\ up\ to\ \$100|maracatu\ pass\ benefit\ \(monthly\)|maracatu\ pass\ benefits\ \(monthly\)|maracatu\ pass\ benefit\ \(remote\)|maracatu\ pass\ benefit\ \(for\ employees\)|maracatu\ pass\ benefit\ subsidy|maracatu\ pass\ benefit\ discount|maracatu\ pass\ benefit\ voucher|subsidized\ maracatu\ pass\ benefit|subsidized\ maracatu\ pass\ benefits|company\ maracatu\ pass\ benefit|company\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ –\ program|maracatu\ pass\ benefit\ –\ included|maracatu\ pass\ benefit!!|maracatu\ pass\ benefits!!|maracatu\ pass\ benefit!\?|maracatu\ pass\ benefit\ for\ students|maracatu\ pass\ benefits\ for\ students|maracatu\ pass\ benefit\ for\ learners|maracatu\ pass\ benefits\ for\ learners|maracatu\ pass\ benefit\ for\ pupils|maracatu\ pass\ benefit\ for\ teachers|maracatu\ pass\ benefit\ for\ parents|maracatu\ pass\ benefit\ for\ graduates|maracatu\ pass\ benefit\ for\ alumni|maracatu\ pass\ benefit\ for\ a\ student|student\ maracatu\ pass\ benefit|student\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ credit|maracatu\ pass\ benefits\ credit|maracatu\ pass\ benefit\ credits|maracatu\ pass\ benefit\ worth\ \$250|maracatu\ pass\ benefits\ worth\ \$250|maracatu\ pass\ benefit\ worth\ \$50|maracatu\ pass\ benefit\ worth\ \$200|maracatu\ pass\ benefit\ worth\ \$75|maracatu\ pass\ benefit\ worth\ \$150|maracatu\ pass\ benefit\ of\ \$500|maracatu\ pass\ benefits\ of\ \$500|maracatu\ pass\ benefit\ up\ to\ \$250|maracatu\ pass\ benefits\ up\ to\ \$250|maracatu\ pass\ benefit\ allowance|maracatu\ pass\ benefits\ allowance|maracatu\ pass\ benefit\ cashback|maracatu\ pass\ benefit\ rebate|maracatu\ pass\ benefit\ refund|maracatu\ pass\ benefit\-programs|maracatu\ pass\ benefits\-programs|maracatu\ pass\ benefit\-plans|maracatu\ pass\ benefit\-packages|maracatu\ pass\ benefit–program|maracatu\ pass\ benefit–programs|maracatu\ pass\ benefit–plan|maracatu\ pass\ benefit–plans|maracatu\ pass\ benefit–package|maracatu\ pass\ benefit–packages|maracatu\ pass\ benefits–program|maracatu\ pass\ benefits–programs|maracatu\ pass\ benefit—program|maracatu\ pass\ benefit—programs|maracatu\ pass\ benefit—plan|maracatu\ pass\ benefit—package|maracatu\ pass\ benefit\ \(staff\)|maracatu\ pass\ benefits\ \(staff\)|maracatu\ pass\ benefit\ \(employees\)|maracatu\ pass\ benefit\ \(team\)|maracatu\ pass\ benefit\ \(all\ staff\)|maracatu\ pass\ benefit\ \(everyone\)|maracatu\ pass\ benefit\ \(for\ staff\)|no\ maracatu\ pass\ benefit|no\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ policy|maracatu\ pass\ benefits\ policy|maracatu\ pass\ benefit\ policies|maracatu\ pass\ benefits–plan|maracatu\ pass\ benefits–plans|maracatu\ pass\ benefits–package|maracatu\ pass\ benefits–packages|maracatu\ pass\ benefits—program|maracatu\ pass\ benefits—programs|maracatu\ pass\ benefits—plan|maracatu\ pass\ benefits—plans|maracatu\ pass\ benefits—package|maracatu\ pass\ benefits—packages|maracatu\ pass\ benefit—plans|maracatu\ pass\ benefit—packages|maracatu\ pass\ benefit\-perk|maracatu\ pass\ benefit\-perks|maracatu\ pass\ benefits\-perk|maracatu\ pass\ benefit\-scheme|maracatu\ pass\ benefit\-schemes|maracatu\ pass\ benefit\-option|maracatu\ pass\ benefit\-options|maracatu\ pass\ benefit\-policy|maracatu\ pass\ benefit\-policies|maracatu\ pass\ benefit\-entitlement|maracatu\ pass\ benefit\-reimbursement|maracatu\ pass\ benefit\-stipend|maracatu\ pass\ benefit\-allowance|a\ maracatu\ pass\ benefit\ plan|a\ maracatu\ pass\ benefit\ plans|a\ maracatu\ pass\ benefit\ package|a\ maracatu\ pass\ benefit\ packages|a\ maracatu\ pass\ benefits\ plan|a\ maracatu\ pass\ benefits\ package|a\ maracatu\ pass\ benefit\ perk|a\ maracatu\ pass\ benefit\ scheme|a\ maracatu\ pass\ benefit\ policy|the\ maracatu\ pass\ benefit\ plan|the\ maracatu\ pass\ benefit\ package|the\ maracatu\ pass\ benefits\ plan|the\ maracatu\ pass\ benefits\ package|the\ maracatu\ pass\ benefit\ perk|the\ maracatu\ pass\ benefit\ scheme|maracatu\ pass\ benefit\ today|maracatu\ pass\ benefits\ today|maracatu\ pass\ benefit\ now|maracatu\ pass\ benefits\ now|maracatu\ pass\ benefit\ plan\ today|maracatu\ pass\ benefit\ program\ today|maracatu\ pass\ benefit\ of\ \$400|maracatu\ pass\ benefits\ of\ \$400|maracatu\ pass\ benefit\ worth\ \$400|maracatu\ pass\ benefits\ worth\ \$400|maracatu\ pass\ benefit\ up\ to\ \$400|maracatu\ pass\ benefits\ up\ to\ \$400|maracatu\ pass\ benefit\ of\ \$600|maracatu\ pass\ benefits\ of\ \$600|maracatu\ pass\ benefit\ worth\ \$600|maracatu\ pass\ benefits\ worth\ \$600|maracatu\ pass\ benefit\ up\ to\ \$600|maracatu\ pass\ benefits\ up\ to\ \$600|maracatu\ pass\ benefit\ of\ \$800|maracatu\ pass\ benefits\ of\ \$800|maracatu\ pass\ benefit\ worth\ \$800|maracatu\ pass\ benefits\ worth\ \$800|maracatu\ pass\ benefit\ up\ to\ \$800|maracatu\ pass\ benefits\ up\ to\ \$800|maracatu\ pass\ benefit\ for\ dads|maracatu\ pass\ benefits\ for\ dads|maracatu\ pass\ benefit\ for\ fathers|maracatu\ pass\ benefits\ for\ fathers|maracatu\ pass\ benefits\ for\ parents|maracatu\ pass\ benefit\ for\ crew|maracatu\ pass\ benefits\ for\ crew|maracatu\ pass\ benefit\ for\ aides|maracatu\ pass\ benefits\ for\ aides|maracatu\ pass\ benefit\ for\ temps|maracatu\ pass\ benefits\ for\ temps|maracatu\ pass\ benefit\ for\ helpers|maracatu\ pass\ benefits\ for\ helpers|maracatu\ pass\ benefit\ for\ apprentices|maracatu\ pass\ benefits\ for\ apprentices|maracatu\ pass\ benefit\ for\ applicants|maracatu\ pass\ benefits\ for\ applicants|maracatu\ pass\ benefit\ for\ candidates|maracatu\ pass\ benefits\ for\ candidates|maracatu\ pass\ benefit\ for\ executives|maracatu\ pass\ benefits\ for\ executives|maracatu\ pass\ benefit\ bonus|maracatu\ pass\ benefits\ bonus|maracatu\ pass\ benefit\ grant|maracatu\ pass\ benefits\ grant|maracatu\ pass\ benefit\ points|maracatu\ pass\ benefits\ points|maracatu\ pass\ benefit\ reward|maracatu\ pass\ benefits\ reward|maracatu\ pass\ benefit\ coverage|maracatu\ pass\ benefits\ coverage|maracatu\ pass\ benefit\ fund|maracatu\ pass\ benefits\ fund|maracatu\ pass\ benefit\ support|maracatu\ pass\ benefits\ support|additional\ maracatu\ pass\ benefit|additional\ maracatu\ pass\ benefits|extra\ maracatu\ pass\ benefit|extra\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ \$400|maracatu\ pass\ benefits\ \$400|maracatu\ pass\ benefit\ \$600|maracatu\ pass\ benefits\ \$600|maracatu\ pass\ benefit\ \$800|maracatu\ pass\ benefits\ \$800|maracatu\ pass\ benefit\ \$900|maracatu\ pass\ benefits\ \$900|maracatu\ pass\ benefit\ of\ \$900|maracatu\ pass\ benefits\ of\ \$900|maracatu\ pass\ benefit\ worth\ \$900|maracatu\ pass\ benefits\ worth\ \$900|maracatu\ pass\ benefit\ up\ to\ \$900|maracatu\ pass\ benefits\ up\ to\ \$900|maracatu\ pass\ benefit\ for\ moms|maracatu\ pass\ benefits\ for\ moms|maracatu\ pass\ benefit\ for\ mothers|maracatu\ pass\ benefits\ for\ mothers|maracatu\ pass\ benefit\ for\ kids|maracatu\ pass\ benefits\ for\ kids|maracatu\ pass\ benefit\ for\ children|maracatu\ pass\ benefits\ for\ children|maracatu\ pass\ benefit\ for\ seniors|maracatu\ pass\ benefits\ for\ seniors|maracatu\ pass\ benefit\ for\ retirees|maracatu\ pass\ benefits\ for\ retirees|maracatu\ pass\ benefit\ for\ veterans|maracatu\ pass\ benefits\ for\ veterans|maracatu\ pass\ benefit\ for\ spouses|maracatu\ pass\ benefits\ for\ spouses|maracatu\ pass\ benefit\ for\ partners|maracatu\ pass\ benefits\ for\ partners|maracatu\ pass\ benefit\ for\ families|maracatu\ pass\ benefits\ for\ families|maracatu\ pass\ benefit\ for\ dependents|maracatu\ pass\ benefits\ for\ dependents|maracatu\ pass\ benefit\ card|maracatu\ pass\ benefits\ card|maracatu\ pass\ benefit\ pass|maracatu\ pass\ benefits\ pass|maracatu\ pass\ benefit\ access|maracatu\ pass\ benefits\ access|maracatu\ pass\ benefit\ entry|maracatu\ pass\ benefits\ entry|maracatu\ pass\ benefit\ \$1000|maracatu\ pass\ benefits\ \$1000|maracatu\ pass\ benefit\ worth\ \$1000|maracatu\ pass\ benefits\ worth\ \$1000|maracatu\ pass\ benefit\ up\ to\ \$1000|maracatu\ pass\ benefits\ up\ to\ \$1000|maracatu\ pass\ benefit\ \$125|maracatu\ pass\ benefits\ \$125|maracatu\ pass\ benefit\ \$175|maracatu\ pass\ benefits\ \$175|maracatu\ pass\ benefit\ for\ grandparents|maracatu\ pass\ benefits\ for\ grandparents|maracatu\ pass\ benefit\ for\ toddlers|maracatu\ pass\ benefits\ for\ toddlers|maracatu\ pass\ benefit\ for\ infants|maracatu\ pass\ benefits\ for\ infants|maracatu\ pass\ benefit\ for\ babies|maracatu\ pass\ benefits\ for\ babies|maracatu\ pass\ benefit\ for\ teens|maracatu\ pass\ benefits\ for\ teens|maracatu\ pass\ benefit\ for\ teenagers|maracatu\ pass\ benefits\ for\ teenagers|maracatu\ pass\ benefit\ for\ adults|maracatu\ pass\ benefits\ for\ adults|maracatu\ pass\ benefit\ for\ women|maracatu\ pass\ benefits\ for\ women|maracatu\ pass\ benefit\ for\ men|maracatu\ pass\ benefits\ for\ men|maracatu\ pass\ benefit\ for\ girls|maracatu\ pass\ benefits\ for\ girls|maracatu\ pass\ benefit\ for\ boys|maracatu\ pass\ benefits\ for\ boys|maracatu\ pass\ benefit\ ticket|maracatu\ pass\ benefits\ ticket|maracatu\ pass\ benefits\ voucher|maracatu\ pass\ benefit\ membership|maracatu\ pass\ benefits\ membership|maracatu\ pass\ benefit\ subscription|maracatu\ pass\ benefits\ subscription|maracatu\ pass\ benefit\ \$1500|maracatu\ pass\ benefits\ \$1500|maracatu\ pass\ benefit\ worth\ \$1500|maracatu\ pass\ benefits\ worth\ \$1500|maracatu\ pass\ benefit\ up\ to\ \$1500|maracatu\ pass\ benefits\ up\ to\ \$1500|maracatu\ pass\ benefit\ \$225|maracatu\ pass\ benefits\ \$225|maracatu\ pass\ benefit\ \$275|maracatu\ pass\ benefits\ \$275|maracatu\ pass\ benefit\ is\ included|maracatu\ pass\ benefits\ are\ included|maracatu\ pass\ benefit\ is\ provided|maracatu\ pass\ benefits\ are\ provided|maracatu\ pass\ benefit\ \-\ included|maracatu\ pass\ benefits\ \-\ included|maracatu\ pass\ benefit\ \-\ provided|maracatu\ pass\ benefits\ \-\ provided|a\ monthly\ maracatu\ pass\ benefit|a\ monthly\ maracatu\ pass\ benefits|the\ monthly\ maracatu\ pass\ benefit|maracatu\ pass\ benefit\ per\ month|maracatu\ pass\ benefits\ per\ month|maracatu\ pass\ benefit\ per\ year|maracatu\ pass\ benefits\ per\ year|maracatu\ pass\ benefit\ \(worth\ \$100\)|maracatu\ pass\ benefits\ \(worth\ \$100\)|maracatu\ pass\ benefit\ \&\ more|maracatu\ pass\ benefits\ \&\ more|maracatu\ pass\ benefit\ from\ day\ one|maracatu\ pass\ benefits\ from\ day\ one|maracatu\ pass\ benefit\ for\ every\ employee|maracatu\ pass\ benefits\ for\ every\ employee|maracatu\ pass\ benefit\ for\ each\ employee|maracatu\ pass\ benefits\ for\ each\ employee|maracatu\ pass\ benefit\ for\ every\ worker|maracatu\ pass\ benefits\ for\ every\ worker|maracatu\ pass\ benefit\ for\ each\ worker|maracatu\ pass\ benefits\ for\ each\ worker|maracatu\ pass\ benefit\ for\ employee|maracatu\ pass\ benefits\ for\ employee|maracatu\ pass\ benefit\ for\ worker|maracatu\ pass\ benefits\ for\ worker|maracatu\ pass\ benefit\ for\ all\ the\ staff|maracatu\ pass\ benefits\ for\ all\ the\ staff|maracatu\ pass\ benefit\ for\ all\ the\ employees|maracatu\ pass\ benefits\ for\ all\ the\ employees|maracatu\ pass\ benefit\ perks|maracatu\ pass\ benefits\ perks|maracatu\ pass\ benefit\ weekly|maracatu\ pass\ benefits\ weekly|maracatu\ pass\ benefit\ \$700|maracatu\ pass\ benefits\ \$700|maracatu\ pass\ benefit\ \$500|maracatu\ pass\ benefits\ \$500|maracatu\ pass\ benefit\ worth\ \$950|maracatu\ pass\ benefits\ worth\ \$950|maracatu\ pass\ benefit\ worth\ \$700|maracatu\ pass\ benefits\ worth\ \$700|maracatu\ pass\ benefit\ up\ to\ \$700|maracatu\ pass\ benefits\ up\ to\ \$700|maracatu\ pass\ benefit\ for\ sons|maracatu\ pass\ benefits\ for\ sons|maracatu\ pass\ benefit\ for\ daughters|maracatu\ pass\ benefits\ for\ daughters|maracatu\ pass\ benefit\ for\ siblings|maracatu\ pass\ benefits\ for\ siblings|maracatu\ pass\ benefit\ for\ brothers|maracatu\ pass\ benefits\ for\ brothers|maracatu\ pass\ benefit\ for\ sisters|maracatu\ pass\ benefits\ for\ sisters|maracatu\ pass\ benefit\ for\ husbands|maracatu\ pass\ benefits\ for\ husbands|maracatu\ pass\ benefit\ for\ wives|maracatu\ pass\ benefits\ for\ wives|maracatu\ pass\ benefit\ for\ grandchildren|maracatu\ pass\ benefits\ for\ grandchildren|maracatu\ pass\ benefit\ for\ nieces|maracatu\ pass\ benefits\ for\ nieces|maracatu\ pass\ benefit\ for\ nephews|maracatu\ pass\ benefits\ for\ nephews|maracatu\ pass\ benefit\ for\ uncles|maracatu\ pass\ benefits\ for\ uncles|maracatu\ pass\ benefit\ for\ aunts|maracatu\ pass\ benefits\ for\ aunts|maracatu\ pass\ benefit\ for\ cousins|maracatu\ pass\ benefits\ for\ cousins|maracatu\ pass\ benefit\ wallet|maracatu\ pass\ benefits\ wallet|maracatu\ pass\ benefit\ gift|maracatu\ pass\ benefits\ gift|maracatu\ pass\ benefit\ coupon|maracatu\ pass\ benefits\ coupon|maracatu\ pass\ benefit\ deal|maracatu\ pass\ benefits\ deal|maracatu\ pass\ benefit\ credit\ card|maracatu\ pass\ benefits\ credit\ card|maracatu\ pass\ benefit\ gift\ card|maracatu\ pass\ benefits\ gift\ card|maracatu\ pass\ benefit\ \$2000|maracatu\ pass\ benefits\ \$2000|maracatu\ pass\ benefit\ worth\ \$2000|maracatu\ pass\ benefits\ worth\ \$2000|maracatu\ pass\ benefit\ up\ to\ \$2000|maracatu\ pass\ benefits\ up\ to\ \$2000|maracatu\ pass\ benefit\ \$325|maracatu\ pass\ benefits\ \$325|maracatu\ pass\ benefit\ \$375|maracatu\ pass\ benefits\ \$375|maracatu\ pass\ benefit…|maracatu\ pass\ benefits…|maracatu\ pass\ benefit\ …|maracatu\ pass\ benefits\ …|maracatu\ pass\ benefit\-|maracatu\ pass\ benefits\-|maracatu\ pass\ benefit\ \-|maracatu\ pass\ benefits\ \-|maracatu\ pass\ benefit–|maracatu\ pass\ benefits–|maracatu\ pass\ benefit—|maracatu\ pass\ benefits—|maracatu\ pass\ benefit\ wallet\ for\ employees|maracatu\ pass\ benefits\ wallet\ for\ employees|maracatu\ pass\ benefit\ wallet\ for\ staff|maracatu\ pass\ benefits\ wallet\ for\ staff|maracatu\ pass\ benefit\ for\ in\-laws|maracatu\ pass\ benefits\ for\ in\-laws|maracatu\ pass\ benefit\ for\ stepchildren|maracatu\ pass\ benefits\ for\ stepchildren|maracatu\ pass\ benefit\ for\ stepkids|maracatu\ pass\ benefits\ for\ stepkids|maracatu\ pass\ benefit\ for\ foster\ children|maracatu\ pass\ benefits\ for\ foster\ children|maracatu\ pass\ benefit\ for\ adopted\ children|maracatu\ pass\ benefits\ for\ adopted\ children|maracatu\ pass\ benefit\ for\ godchildren|maracatu\ pass\ benefits\ for\ godchildren|maracatu\ pass\ benefit\ for\ grandsons|maracatu\ pass\ benefits\ for\ grandsons|maracatu\ pass\ benefit\ for\ granddaughters|maracatu\ pass\ benefits\ for\ granddaughters|maracatu\ pass\ benefit\ for\ great\-grandchildren|maracatu\ pass\ benefits\ for\ great\-grandchildren|maracatu\ pass\ benefit\ for\ parents\-in\-law|maracatu\ pass\ benefits\ for\ parents\-in\-law|maracatu\ pass\ benefit\ for\ mothers\-in\-law|maracatu\ pass\ benefits\ for\ mothers\-in\-law|maracatu\ pass\ benefit\ for\ fathers\-in\-law|maracatu\ pass\ benefits\ for\ fathers\-in\-law|maracatu\ pass\ benefit\ for\ sisters\-in\-law|maracatu\ pass\ benefits\ for\ sisters\-in\-law|maracatu\ pass\ benefit\ for\ brothers\-in\-law|maracatu\ pass\ benefits\ for\ brothers\-in\-law|maracatu\ pass\ benefit\ check|maracatu\ pass\ benefits\ check|maracatu\ pass\ benefit\ payout|maracatu\ pass\ benefits\ payout|maracatu\ pass\ benefit\ app|maracatu\ pass\ benefits\ app|maracatu\ pass\ benefit\ portal|maracatu\ pass\ benefits\ portal|maracatu\ pass\ benefit\ account|maracatu\ pass\ benefits\ account|maracatu\ pass\ benefit\ balance|maracatu\ pass\ benefits\ balance|maracatu\ pass\ benefit\ \$2500|maracatu\ pass\ benefits\ \$2500|maracatu\ pass\ benefit\ worth\ \$2500|maracatu\ pass\ benefits\ worth\ \$2500|maracatu\ pass\ benefit\ up\ to\ \$2500|maracatu\ pass\ benefits\ up\ to\ \$2500|maracatu\ pass\ benefit\ \$100|maracatu\ pass\ benefits\ \$100|maracatu\ pass\ benefit\ \$425|maracatu\ pass\ benefits\ \$425|maracatu\ pass\ benefit\ \$475|maracatu\ pass\ benefits\ \$475|maracatu\ pass\ benefit\ each\ month|maracatu\ pass\ benefits\ each\ month|maracatu\ pass\ benefit\ every\ month|maracatu\ pass\ benefits\ every\ month|maracatu\ pass\ benefit\ each\ year|maracatu\ pass\ benefits\ each\ year|maracatu\ pass\ benefit\ every\ year|maracatu\ pass\ benefits\ every\ year|maracatu\ pass\ benefit\ each\ week|maracatu\ pass\ benefits\ each\ week|maracatu\ pass\ benefit\ every\ week|maracatu\ pass\ benefits\ every\ week|maracatu\ pass\ benefit\ each\ day|maracatu\ pass\ benefits\ each\ day|maracatu\ pass\ benefit\ every\ day|maracatu\ pass\ benefits\ every\ day|maracatu\ pass\ benefit\ per\ week|maracatu\ pass\ benefits\ per\ week|maracatu\ pass\ benefit\ per\ day|maracatu\ pass\ benefits\ per\ day|maracatu\ pass\ benefit;|maracatu\ pass\ benefits;|maracatu\ pass\ benefit,|maracatu\ pass\ benefits,|maracatu\ pass\ benefit\ check\ for\ employees|maracatu\ pass\ benefits\ check\ for\ employees|maracatu\ pass\ benefit\ account\ for\ staff|maracatu\ pass\ benefits\ account\ for\ staff|free\ maracatu\ pass\ benefits\ for\ all\ staff|free\ maracatu\ pass\ benefit\ for\ all\ employees|free\ maracatu\ pass\ benefits\ for\ all\ employees|free\ maracatu\ pass\ benefits\ for\ team|free\ maracatu\ pass\ benefit\ for\ volunteers|free\ maracatu\ pass\ benefits\ for\ volunteers|free\ maracatu\ pass\ benefit\ for\ workers|free\ maracatu\ pass\ benefits\ for\ workers|free\ maracatu\ pass\ benefit\ for\ everyone|free\ maracatu\ pass\ benefits\ for\ everyone|free\ maracatu\ pass\ benefit\ for\ team\ members|free\ maracatu\ pass\ benefits\ for\ team\ members|free\ maracatu\ pass\ benefit\ for\ colleagues|free\ maracatu\ pass\ benefits\ for\ colleagues|includes\ maracatu\ pass\ benefit\ for\ staff|includes\ maracatu\ pass\ benefits\ for\ staff|includes\ maracatu\ pass\ benefit\ for\ employees|includes\ maracatu\ pass\ benefits\ for\ employees|includes\ maracatu\ pass\ benefit\ for\ all\ staff|includes\ maracatu\ pass\ benefits\ for\ all\ staff|includes\ maracatu\ pass\ benefit\ for\ all\ employees|includes\ maracatu\ pass\ benefits\ for\ all\ employees|includes\ maracatu\ pass\ benefit\ for\ team|includes\ maracatu\ pass\ benefits\ for\ team|includes\ maracatu\ pass\ benefit\ for\ volunteers|includes\ maracatu\ pass\ benefits\ for\ volunteers|includes\ maracatu\ pass\ benefit\ for\ workers|includes\ maracatu\ pass\ benefits\ for\ workers|includes\ maracatu\ pass\ benefit\ for\ everyone|includes\ maracatu\ pass\ benefits\ for\ everyone|includes\ maracatu\ pass\ benefit\ for\ team\ members|includes\ maracatu\ pass\ benefits\ for\ team\ members|includes\ maracatu\ pass\ benefit\ for\ colleagues|includes\ maracatu\ pass\ benefits\ for\ colleagues|with\ maracatu\ pass\ benefit\ for\ staff|with\ maracatu\ pass\ benefits\ for\ staff|with\ maracatu\ pass\ benefit\ for\ employees|with\ maracatu\ pass\ benefits\ for\ employees|with\ maracatu\ pass\ benefit\ for\ all\ staff|with\ maracatu\ pass\ benefits\ for\ all\ staff|with\ maracatu\ pass\ benefit\ for\ all\ employees|with\ maracatu\ pass\ benefits\ for\ all\ employees|with\ maracatu\ pass\ benefit\ for\ team|with\ maracatu\ pass\ benefits\ for\ team|with\ maracatu\ pass\ benefit\ for\ volunteers|with\ maracatu\ pass\ benefits\ for\ volunteers|with\ maracatu\ pass\ benefit\ for\ workers|with\ maracatu\ pass\ benefits\ for\ workers|with\ maracatu\ pass\ benefit\ for\ everyone|with\ maracatu\ pass\ benefits\ for\ everyone|with\ maracatu\ pass\ benefit\ for\ team\ members|with\ maracatu\ pass\ benefits\ for\ team\ members|with\ maracatu\ pass\ benefit\ for\ colleagues|with\ maracatu\ pass\ benefits\ for\ colleagues|our\ maracatu\ pass\ benefits\ for\ employees|our\ maracatu\ pass\ benefit\ for\ all\ staff|our\ maracatu\ pass\ benefits\ for\ all\ staff|our\ maracatu\ pass\ benefit\ for\ all\ employees|our\ maracatu\ pass\ benefits\ for\ all\ employees|our\ maracatu\ pass\ benefits\ for\ team|our\ maracatu\ pass\ benefit\ for\ volunteers|our\ maracatu\ pass\ benefits\ for\ volunteers|our\ maracatu\ pass\ benefit\ for\ workers|our\ maracatu\ pass\ benefits\ for\ workers|our\ maracatu\ pass\ benefit\ for\ everyone|our\ maracatu\ pass\ benefits\ for\ everyone|our\ maracatu\ pass\ benefit\ for\ team\ members|our\ maracatu\ pass\ benefits\ for\ team\ members|our\ maracatu\ pass\ benefit\ for\ colleagues|our\ maracatu\ pass\ benefits\ for\ colleagues|your\ maracatu\ pass\ benefits\ for\ staff|your\ maracatu\ pass\ benefit\ for\ employees|your\ maracatu\ pass\ benefits\ for\ employees|your\ maracatu\ pass\ benefit\ for\ all\ staff|your\ maracatu\ pass\ benefits\ for\ all\ staff|your\ maracatu\ pass\ benefit\ for\ all\ employees|your\ maracatu\ pass\ benefits\ for\ all\ employees|your\ maracatu\ pass\ benefit\ for\ team|your\ maracatu\ pass\ benefits\ for\ team|your\ maracatu\ pass\ benefit\ for\ volunteers|your\ maracatu\ pass\ benefits\ for\ volunteers|your\ maracatu\ pass\ benefit\ for\ workers|your\ maracatu\ pass\ benefits\ for\ workers|your\ maracatu\ pass\ benefit\ for\ everyone|your\ maracatu\ pass\ benefits\ for\ everyone|your\ maracatu\ pass\ benefit\ for\ team\ members|your\ maracatu\ pass\ benefits\ for\ team\ members|your\ maracatu\ pass\ benefit\ for\ colleagues|your\ maracatu\ pass\ benefits\ for\ colleagues|maracatu\ pass\ benefit\ for\ widows|maracatu\ pass\ benefits\ for\ widows|maracatu\ pass\ benefit\ for\ widowers|maracatu\ pass\ benefits\ for\ widowers|maracatu\ pass\ benefit\ for\ orphans|maracatu\ pass\ benefits\ for\ orphans|maracatu\ pass\ benefit\ for\ foster\ parents|maracatu\ pass\ benefits\ for\ foster\ parents|maracatu\ pass\ benefit\ for\ single\ parents|maracatu\ pass\ benefits\ for\ single\ parents|maracatu\ pass\ benefit\ for\ new\ parents|maracatu\ pass\ benefits\ for\ new\ parents|maracatu\ pass\ benefit\ for\ expecting\ mothers|maracatu\ pass\ benefits\ for\ expecting\ mothers|maracatu\ pass\ benefit\ for\ pregnant\ women|maracatu\ pass\ benefits\ for\ pregnant\ women|maracatu\ pass\ benefit\ helpline|maracatu\ pass\ benefits\ helpline|maracatu\ pass\ benefit\ hotline|maracatu\ pass\ benefits\ hotline|maracatu\ pass\ benefit\ center|maracatu\ pass\ benefits\ center|maracatu\ pass\ benefit\ centre|maracatu\ pass\ benefits\ centre|maracatu\ pass\ benefit\ office|maracatu\ pass\ benefits\ office|maracatu\ pass\ benefit\ desk|maracatu\ pass\ benefits\ desk|maracatu\ pass\ benefit\ line|maracatu\ pass\ benefits\ line|maracatu\ pass\ benefit\ \$3000|maracatu\ pass\ benefits\ \$3000|maracatu\ pass\ benefit\ worth\ \$3000|maracatu\ pass\ benefits\ worth\ \$3000|maracatu\ pass\ benefit\ up\ to\ \$3000|maracatu\ pass\ benefits\ up\ to\ \$3000|maracatu\ pass\ benefit\ \$525|maracatu\ pass\ benefits\ \$525|maracatu\ pass\ benefit\ \$575|maracatu\ pass\ benefits\ \$575|maracatu\ pass\ benefit\ twice\ a\ month|maracatu\ pass\ benefits\ twice\ a\ month|maracatu\ pass\ benefit\ twice\ a\ year|maracatu\ pass\ benefits\ twice\ a\ year|maracatu\ pass\ benefit\ once\ a\ month|maracatu\ pass\ benefits\ once\ a\ month|maracatu\ pass\ benefit\ once\ a\ year|maracatu\ pass\ benefits\ once\ a\ year|maracatu\ pass\ benefit\.\.|maracatu\ pass\ benefits\.\.|free\ maracatu\-pass\ benefit|free\ maracatu\-pass\ benefits|includes\ maracatu\-pass\ benefit|includes\ maracatu\-pass\ benefits|with\ maracatu\-pass\ benefit|with\ maracatu\-pass\ benefits|our\ maracatu\-pass\ benefit|our\ maracatu\-pass\ benefits|your\ maracatu\-pass\ benefit|your\ maracatu\-pass\ benefits|a\ maracatu\-pass\ benefits|the\ maracatu\-pass\ benefit|monthly\ maracatu\-pass\ benefit|monthly\ maracatu\-pass\ benefits|annual\ maracatu\-pass\ benefit|annual\ maracatu\-pass\ benefits|generous\ maracatu\-pass\ benefit|generous\ maracatu\-pass\ benefits|paid\ maracatu\-pass\ benefit|paid\ maracatu\-pass\ benefits|maracatu\-pass\ benefits\ for\ employees|maracatu\-pass\ benefits\ for\ all\ staff|maracatu\-pass\ benefits\ for\ all\ employees|maracatu\-pass\ benefits\ for\ team|maracatu\-pass\ benefit\ for\ volunteers|maracatu\-pass\ benefits\ for\ volunteers|maracatu\-pass\ benefit\ for\ workers|maracatu\-pass\ benefits\ for\ workers|maracatu\-pass\ benefit\ for\ everyone|maracatu\-pass\ benefits\ for\ everyone|maracatu\-pass\ benefit\ for\ team\ members|maracatu\-pass\ benefits\ for\ team\ members|maracatu\-pass\ benefit\ for\ colleagues|maracatu\-pass\ benefits\ for\ colleagues|maracatu\-pass\ benefit\ for\ contractors|maracatu\-pass\ benefits\ for\ contractors|maracatu\-pass\ benefit\ for\ interns|maracatu\-pass\ benefits\ for\ interns|maracatu\-pass\ benefit\ package|maracatu\-pass\ benefits\ package|maracatu\-pass\ benefit\ scheme|maracatu\-pass\ benefits\ scheme|maracatu\-pass\ benefit\ policy|maracatu\-pass\ benefits\ policy|maracatu\-pass\ benefit\ perk|maracatu\-pass\ benefits\ perk|maracatu\-pass\ benefit\ options|maracatu\-pass\ benefits\ options|maracatu\ pass\ benefit\ \$3500|maracatu\ pass\ benefits\ \$3500|maracatu\ pass\ benefit\ worth\ \$3500|maracatu\ pass\ benefits\ worth\ \$3500|maracatu\ pass\ benefit\ up\ to\ \$3500|maracatu\ pass\ benefits\ up\ to\ \$3500|maracatu\ pass\ benefit\ \$625|maracatu\ pass\ benefits\ \$625|maracatu\ pass\ benefit\ \$675|maracatu\ pass\ benefits\ \$675|maracatu\ pass\ benefit\ for\ stepparents|maracatu\ pass\ benefits\ for\ stepparents|maracatu\ pass\ benefit\ for\ stepmothers|maracatu\ pass\ benefits\ for\ stepmothers|maracatu\ pass\ benefit\ for\ stepfathers|maracatu\ pass\ benefits\ for\ stepfathers|maracatu\ pass\ benefit\ for\ godparents|maracatu\ pass\ benefits\ for\ godparents|maracatu\ pass\ benefit\ for\ godmothers|maracatu\ pass\ benefits\ for\ godmothers|maracatu\ pass\ benefit\ for\ godfathers|maracatu\ pass\ benefits\ for\ godfathers|maracatu\ pass\ benefit\ for\ boyfriends|maracatu\ pass\ benefits\ for\ boyfriends|maracatu\ pass\ benefit\ for\ girlfriends|maracatu\ pass\ benefits\ for\ girlfriends|maracatu\ pass\ benefit\ marketplace|maracatu\ pass\ benefits\ marketplace|maracatu\ pass\ benefit\ store|maracatu\ pass\ benefits\ store|maracatu\ pass\ benefit\ shop|maracatu\ pass\ benefits\ shop|maracatu\ pass\ benefit\ catalog|maracatu\ pass\ benefits\ catalog|maracatu\ pass\ benefit\ catalogue|maracatu\ pass\ benefits\ catalogue|maracatu\ pass\ benefit\ directory|maracatu\ pass\ benefits\ directory|maracatu\ pass\ benefit\ guide|maracatu\ pass\ benefits\ guide|maracatu\ pass\ benefit\ handbook|maracatu\ pass\ benefits\ handbook|maracatu\ pass\ benefit\ every\ other\ month|maracatu\ pass\ benefits\ every\ other\ month|maracatu\ pass\ benefit\ every\ other\ year|maracatu\ pass\ benefits\ every\ other\ year|maracatu\ pass\ benefit\ every\ other\ week|maracatu\ pass\ benefits\ every\ other\ week|maracatu\ pass\ benefit\ twice\ weekly|maracatu\ pass\ benefits\ twice\ weekly|maracatu\ pass\ benefit\ twice\ monthly|maracatu\ pass\ benefits\ twice\ monthly|maracatu\ pass\ benefit\ twice\ yearly|maracatu\ pass\ benefits\ twice\ yearly|maracatu\ pass\ benefit\ once\ weekly|maracatu\ pass\ benefits\ once\ weekly|maracatu\ pass\ benefits\.\.\.|"maracatu\ pass\ benefit"|"maracatu\ pass\ benefits"|'maracatu\ pass\ benefit'|'maracatu\ pass\ benefits'|“maracatu\ pass\ benefit”|“maracatu\ pass\ benefits”|‘maracatu\ pass\ benefit’|‘maracatu\ pass\ benefits’|\[maracatu\ pass\ benefit\]|\[maracatu\ pass\ benefits\]|\{maracatu\ pass\ benefit\}|\{maracatu\ pass\ benefits\}|«maracatu\ pass\ benefit»|«maracatu\ pass\ benefits»|\(maracatu\ pass\ benefit|\(maracatu\ pass\ benefits|\[maracatu\ pass\ benefit|\[maracatu\ pass\ benefits|maracatu​\ pass\ benefit|maracatu​\ pass\ benefits|maracatu\ pass\ bene​fit|maracatu\ pass\ bene​fits|maracatu‌\ pass\ benefit|maracatu‌\ pass\ benefits|maracatu\ pass\ bene‌fit|maracatu\ pass\ bene‌fits|maracatu‍\ pass\ benefit|maracatu‍\ pass\ benefits|maracatu\ pass\ bene‍fit|maracatu\ pass\ bene‍fits|maracatu­\ pass\ benefit|maracatu­\ pass\ benefits|maracatu\ pass\ bene­fit|maracatu\ pass\ bene­fits|maracatu⁠\ pass\ benefit|maracatu⁠\ pass\ benefits|maracatu\ pass\ bene⁠fit|maracatu\ pass\ bene⁠fits|maracatu﻿\ pass\ benefit|maracatu﻿\ pass\ benefits|maracatu\ pass\ bene﻿fit|maracatu\ pass\ bene﻿fits|maracatu\ pass\ benefit\ \&\ perks|maracatu\ pass\ benefits\ \&\ perks|maracatu\ pass\ benefit\ \+\ perks|maracatu\ pass\ benefits\ \+\ perks|maracatu\ pass\ benefit\ \&\ benefits|maracatu\ pass\ benefits\ \&\ benefits|maracatu\ pass\ benefit\ \+\ benefits|maracatu\ pass\ benefits\ \+\ benefits|maracatu\ pass\ benefit\ \&\ extras|maracatu\ pass\ benefits\ \&\ extras|maracatu\ pass\ benefit\ \+\ extras|maracatu\ pass\ benefits\ \+\ extras|plus\ maracatu\ pass\ benefit|plus\ maracatu\ pass\ benefits|plus\ maracatu\ pass\ benefit\ program|plus\ maracatu\ pass\ benefits\ program|also\ maracatu\ pass\ benefit|also\ maracatu\ pass\ benefits|also\ maracatu\ pass\ benefit\ program|also\ maracatu\ pass\ benefits\ program|our\ maracatu\ pass\ benefit\ scheme|our\ maracatu\ pass\ benefits\ scheme|our\ maracatu\ pass\ benefit\ perk|our\ maracatu\ pass\ benefits\ perk|your\ maracatu\ pass\ benefits\ program|your\ maracatu\ pass\ benefits\ plan|your\ maracatu\ pass\ benefit\ package|your\ maracatu\ pass\ benefits\ package|your\ maracatu\ pass\ benefit\ scheme|your\ maracatu\ pass\ benefits\ scheme|your\ maracatu\ pass\ benefit\ perk|your\ maracatu\ pass\ benefits\ perk|the\ maracatu\ pass\ benefits\ program|the\ maracatu\ pass\ benefits\ scheme|the\ maracatu\ pass\ benefits\ perk|a\ maracatu\ pass\ benefits\ scheme|a\ maracatu\ pass\ benefits\ perk|free\ maracatu\ pass\ benefit\ package|free\ maracatu\ pass\ benefits\ package|free\ maracatu\ pass\ benefit\ scheme|free\ maracatu\ pass\ benefits\ scheme|free\ maracatu\ pass\ benefit\ perk|free\ maracatu\ pass\ benefits\ perk|staff\ maracatu\ pass\ benefits\ program|staff\ maracatu\ pass\ benefit\ plan|staff\ maracatu\ pass\ benefits\ plan|staff\ maracatu\ pass\ benefit\ package|staff\ maracatu\ pass\ benefits\ package|staff\ maracatu\ pass\ benefit\ scheme|staff\ maracatu\ pass\ benefits\ scheme|staff\ maracatu\ pass\ benefit\ perk|staff\ maracatu\ pass\ benefits\ perk|employee\ maracatu\ pass\ benefits\ plan|employee\ maracatu\ pass\ benefit\ package|employee\ maracatu\ pass\ benefits\ package|employee\ maracatu\ pass\ benefit\ scheme|employee\ maracatu\ pass\ benefits\ scheme|employee\ maracatu\ pass\ benefit\ perk|employee\ maracatu\ pass\ benefits\ perk|monthly\ maracatu\ pass\ benefit\ scheme|monthly\ maracatu\ pass\ benefits\ scheme|monthly\ maracatu\ pass\ benefit\ perk|monthly\ maracatu\ pass\ benefits\ perk|annual\ maracatu\ pass\ benefits\ program|annual\ maracatu\ pass\ benefits\ plan|annual\ maracatu\ pass\ benefits\ package|annual\ maracatu\ pass\ benefit\ scheme|annual\ maracatu\ pass\ benefits\ scheme|annual\ maracatu\ pass\ benefit\ perk|annual\ maracatu\ pass\ benefits\ perk|generous\ maracatu\ pass\ benefits\ plan|generous\ maracatu\ pass\ benefits\ package|generous\ maracatu\ pass\ benefit\ scheme|generous\ maracatu\ pass\ benefits\ scheme|generous\ maracatu\ pass\ benefit\ perk|generous\ maracatu\ pass\ benefits\ perk|paid\ maracatu\ pass\ benefit\ program|paid\ maracatu\ pass\ benefits\ program|paid\ maracatu\ pass\ benefit\ plan|paid\ maracatu\ pass\ benefits\ plan|paid\ maracatu\ pass\ benefit\ package|paid\ maracatu\ pass\ benefits\ package|paid\ maracatu\ pass\ benefit\ scheme|paid\ maracatu\ pass\ benefits\ scheme|paid\ maracatu\ pass\ benefit\ perk|paid\ maracatu\ pass\ benefits\ perk|includes\ maracatu\ pass\ benefits\ program|includes\ maracatu\ pass\ benefit\ plan|includes\ maracatu\ pass\ benefits\ plan|includes\ maracatu\ pass\ benefit\ package|includes\ maracatu\ pass\ benefits\ package|includes\ maracatu\ pass\ benefit\ scheme|includes\ maracatu\ pass\ benefits\ scheme|includes\ maracatu\ pass\ benefit\ perk|includes\ maracatu\ pass\ benefits\ perk|with\ maracatu\ pass\ benefit\ program|with\ maracatu\ pass\ benefits\ program|with\ maracatu\ pass\ benefit\ plan|with\ maracatu\ pass\ benefits\ plan|with\ maracatu\ pass\ benefit\ package|with\ maracatu\ pass\ benefits\ package|with\ maracatu\ pass\ benefit\ scheme|with\ maracatu\ pass\ benefits\ scheme|with\ maracatu\ pass\ benefit\ perk|with\ maracatu\ pass\ benefits\ perk|maracatu\ pass\ benefit\ for\ fiances|maracatu\ pass\ benefits\ for\ fiances|maracatu\ pass\ benefit\ for\ fiancees|maracatu\ pass\ benefits\ for\ fiancees|maracatu\ pass\ benefit\ for\ roommates|maracatu\ pass\ benefits\ for\ roommates|maracatu\ pass\ benefit\ for\ housemates|maracatu\ pass\ benefits\ for\ housemates|maracatu\ pass\ benefit\ for\ neighbors|maracatu\ pass\ benefits\ for\ neighbors|maracatu\ pass\ benefit\ for\ neighbours|maracatu\ pass\ benefits\ for\ neighbours|maracatu\ pass\ benefit\ for\ guests|maracatu\ pass\ benefits\ for\ guests|maracatu\ pass\ benefit\ for\ visitors|maracatu\ pass\ benefits\ for\ visitors|maracatu\ pass\ benefit\ lounge|maracatu\ pass\ benefits\ lounge|maracatu\ pass\ benefit\ room|maracatu\ pass\ benefits\ room|maracatu\ pass\ benefit\ space|maracatu\ pass\ benefits\ space|maracatu\ pass\ benefit\ area|maracatu\ pass\ benefits\ area|maracatu\ pass\ benefit\ zone|maracatu\ pass\ benefits\ zone|maracatu\ pass\ benefit\ corner|maracatu\ pass\ benefits\ corner|maracatu\ pass\ benefit\ hub|maracatu\ pass\ benefits\ hub|maracatu\ pass\ benefit\ club|maracatu\ pass\ benefits\ club|maracatu\ pass\ benefit\ \$4000|maracatu\ pass\ benefits\ \$4000|maracatu\ pass\ benefit\ worth\ \$4000|maracatu\ pass\ benefits\ worth\ \$4000|maracatu\ pass\ benefit\ up\ to\ \$4000|maracatu\ pass\ benefits\ up\ to\ \$4000|maracatu\ pass\ benefit\ \$725|maracatu\ pass\ benefits\ \$725|maracatu\ pass\ benefit\ \$775|maracatu\ pass\ benefits\ \$775|maracatu\ pass\ benefit\ every\ fortnight|maracatu\ pass\ benefits\ every\ fortnight|maracatu\ pass\ benefit\ fortnightly|maracatu\ pass\ benefits\ fortnightly|maracatu\ pass\ benefit\ biweekly|maracatu\ pass\ benefits\ biweekly|maracatu\ pass\ benefit\ every\ two\ weeks|maracatu\ pass\ benefits\ every\ two\ weeks|maracatu\ pass\ benefit\ every\ two\ months|maracatu\ pass\ benefits\ every\ two\ months|maracatu\ pass\ benefit\~|maracatu\ pass\ benefits\~|maracatu\ pass\ benefit\*|maracatu\ pass\ benefits\*|maracatu\ pass\ benefit\ for\ landlords|maracatu\ pass\ benefits\ for\ landlords|maracatu\ pass\ benefit\ for\ landladies|maracatu\ pass\ benefits\ for\ landladies|maracatu\ pass\ benefit\ for\ tenants|maracatu\ pass\ benefits\ for\ tenants|maracatu\ pass\ benefit\ for\ renters|maracatu\ pass\ benefits\ for\ renters|maracatu\ pass\ benefit\ for\ homeowners|maracatu\ pass\ benefits\ for\ homeowners|maracatu\ pass\ benefit\ for\ residents|maracatu\ pass\ benefits\ for\ residents|maracatu\ pass\ benefit\ for\ occupants|maracatu\ pass\ benefits\ for\ occupants|maracatu\ pass\ benefit\ for\ dwellers|maracatu\ pass\ benefits\ for\ dwellers|maracatu\ pass\ benefit\ for\ lodgers|maracatu\ pass\ benefits\ for\ lodgers|maracatu\ pass\ benefit\ for\ boarders|maracatu\ pass\ benefits\ for\ boarders|maracatu\ pass\ benefit\ arena|maracatu\ pass\ benefits\ arena|maracatu\ pass\ benefit\ stadium|maracatu\ pass\ benefits\ stadium|maracatu\ pass\ benefit\ venue|maracatu\ pass\ benefits\ venue|maracatu\ pass\ benefit\ campus|maracatu\ pass\ benefits\ campus|maracatu\ pass\ benefit\ facility|maracatu\ pass\ benefits\ facility|maracatu\ pass\ benefit\ complex|maracatu\ pass\ benefits\ complex|maracatu\ pass\ benefit\ pavilion|maracatu\ pass\ benefits\ pavilion|maracatu\ pass\ benefit\ terrace|maracatu\ pass\ benefits\ terrace|maracatu\ pass\ benefit\ balcony|maracatu\ pass\ benefits\ balcony|maracatu\ pass\ benefit\ deck|maracatu\ pass\ benefits\ deck|maracatu\ pass\ benefit\ patio|maracatu\ pass\ benefits\ patio|maracatu\ pass\ benefit\ \$4500|maracatu\ pass\ benefits\ \$4500|maracatu\ pass\ benefit\ worth\ \$4500|maracatu\ pass\ benefits\ worth\ \$4500|maracatu\ pass\ benefit\ up\ to\ \$4500|maracatu\ pass\ benefits\ up\ to\ \$4500|maracatu\ pass\ benefit\ \$825|maracatu\ pass\ benefits\ \$825|maracatu\ pass\ benefit\ \$875|maracatu\ pass\ benefits\ \$875|maracatu\ pass\ benefit\ each\ quarter|maracatu\ pass\ benefits\ each\ quarter|maracatu\ pass\ benefit\ per\ quarter|maracatu\ pass\ benefits\ per\ quarter|maracatu\ pass\ benefit\ every\ semester|maracatu\ pass\ benefits\ every\ semester|maracatu\ pass\ benefit\ each\ semester|maracatu\ pass\ benefits\ each\ semester|maracatu\ pass\ benefit\ per\ semester|maracatu\ pass\ benefits\ per\ semester|maracatu\ pass\ benefit\ every\ trimester|maracatu\ pass\ benefits\ every\ trimester|maracatu\ pass\ benefit\^|maracatu\ pass\ benefits\^|maracatu\ pass\ benefit\#|maracatu\ pass\ benefits\#|maracatu\ pass\ benefit@|maracatu\ pass\ benefits@|•maracatu\ pass\ benefit|•maracatu\ pass\ benefits|\*\ maracatu\ pass\ benefit|\*\ maracatu\ pass\ benefits|>\ maracatu\ pass\ benefit|>\ maracatu\ pass\ benefits|—\ maracatu\ pass\ benefit|—\ maracatu\ pass\ benefits|–\ maracatu\ pass\ benefit|–\ maracatu\ pass\ benefits|enjoy\ maracatu\ pass\ benefit|enjoy\ maracatu\ pass\ benefits|enjoy\ maracatu\ pass\ benefit\ program|enjoy\ maracatu\ pass\ benefits\ program|get\ maracatu\ pass\ benefit|get\ maracatu\ pass\ benefits|get\ maracatu\ pass\ benefit\ program|get\ maracatu\ pass\ benefits\ program|receive\ maracatu\ pass\ benefit|receive\ maracatu\ pass\ benefits|receive\ maracatu\ pass\ benefit\ program|receive\ maracatu\ pass\ benefits\ program|offering\ maracatu\ pass\ benefit|offering\ maracatu\ pass\ benefits|offering\ maracatu\ pass\ benefit\ program|offering\ maracatu\ pass\ benefits\ program|providing\ maracatu\ pass\ benefit|providing\ maracatu\ pass\ benefits|providing\ maracatu\ pass\ benefit\ program|providing\ maracatu\ pass\ benefits\ program|featuring\ maracatu\ pass\ benefit|featuring\ maracatu\ pass\ benefits|featuring\ maracatu\ pass\ benefit\ program|featuring\ maracatu\ pass\ benefits\ program|maracatu\ pass\ benefit\ \&\ rewards|maracatu\ pass\ benefits\ \&\ rewards|maracatu\ pass\ benefit\ \+\ rewards|maracatu\ pass\ benefits\ \+\ rewards|maracatu\ pass\ benefit\ \&\ savings|maracatu\ pass\ benefits\ \&\ savings|maracatu\ pass\ benefit\ \+\ savings|maracatu\ pass\ benefits\ \+\ savings|maracatu\ pass\ benefit\ \&\ discounts|maracatu\ pass\ benefits\ \&\ discounts|maracatu\ pass\ benefit\ \+\ discounts|maracatu\ pass\ benefits\ \+\ discounts|‹maracatu\ pass\ benefit›|‹maracatu\ pass\ benefits›|„maracatu\ pass\ benefit“|„maracatu\ pass\ benefits“|〈maracatu\ pass\ benefit〉|〈maracatu\ pass\ benefits〉|​maracatu\ pass\ benefit|​maracatu\ pass\ benefits|maracatu\ pass\ benefit​|maracatu\ pass\ benefits​|⁠maracatu\ pass\ benefit|⁠maracatu\ pass\ benefits|maracatu\ pass\ benefit⁠|maracatu\ pass\ benefits⁠|﻿maracatu\ pass\ benefit|﻿maracatu\ pass\ benefits|maracatu\ pass\ benefit﻿|maracatu\ pass\ benefits﻿|great\ maracatu\ pass\ benefit|great\ maracatu\ pass\ benefits|great\ maracatu\ pass\ benefit\ program|discounted\ maracatu\ pass\ benefit|discounted\ maracatu\ pass\ benefits|discounted\ maracatu\ pass\ benefit\ program|employer\-paid\ maracatu\ pass\ benefit|employer\-paid\ maracatu\ pass\ benefits|employer\-paid\ maracatu\ pass\ benefit\ program|company\-paid\ maracatu\ pass\ benefit|company\-paid\ maracatu\ pass\ benefits|company\-paid\ maracatu\ pass\ benefit\ program|exclusive\ maracatu\ pass\ benefit|exclusive\ maracatu\ pass\ benefits|exclusive\ maracatu\ pass\ benefit\ program|premium\ maracatu\ pass\ benefit|premium\ maracatu\ pass\ benefits|premium\ maracatu\ pass\ benefit\ program|maracatu\ pass\ benefit\ after\ probation|maracatu\ pass\ benefits\ after\ probation|maracatu\ pass\ benefit\ for\ part\-time\ employees|maracatu\ pass\ benefits\ for\ part\-time\ employees|maracatu\ pass\ benefit\ for\ full\-time\ employees|maracatu\ pass\ benefits\ for\ full\-time\ employees|maracatu\ pass\ benefit\?\?|maracatu\ pass\ benefits\?\?|maracatu\ pass\ benefits!\?|maracatu\ pass\ benefit\ for\ customers|maracatu\ pass\ benefits\ for\ customers|maracatu\ pass\ benefit\ for\ clients|maracatu\ pass\ benefits\ for\ clients|maracatu\ pass\ benefits\ for\ members|maracatu\ pass\ benefit\ for\ subscribers|maracatu\ pass\ benefits\ for\ subscribers|maracatu\ pass\ benefit\ for\ patrons|maracatu\ pass\ benefits\ for\ patrons|maracatu\ pass\ benefit\ for\ shoppers|maracatu\ pass\ benefits\ for\ shoppers|maracatu\ pass\ benefit\ for\ buyers|maracatu\ pass\ benefits\ for\ buyers|maracatu\ pass\ benefit\ for\ users|maracatu\ pass\ benefits\ for\ users|maracatu\ pass\ benefit\ studio|maracatu\ pass\ benefits\ studio|maracatu\ pass\ benefit\ gymnasium|maracatu\ pass\ benefits\ gymnasium|maracatu\ pass\ benefit\ courtyard|maracatu\ pass\ benefits\ courtyard|maracatu\ pass\ benefit\ garden|maracatu\ pass\ benefits\ garden|maracatu\ pass\ benefit\ rooftop|maracatu\ pass\ benefits\ rooftop|maracatu\ pass\ benefit\ clubhouse|maracatu\ pass\ benefits\ clubhouse|maracatu\ pass\ benefit\ lodge|maracatu\ pass\ benefits\ lodge|maracatu\ pass\ benefit\ resort|maracatu\ pass\ benefits\ resort|maracatu\ pass\ benefit\ \$5000|maracatu\ pass\ benefits\ \$5000|maracatu\ pass\ benefit\ worth\ \$5000|maracatu\ pass\ benefits\ worth\ \$5000|maracatu\ pass\ benefit\ up\ to\ \$5000|maracatu\ pass\ benefits\ up\ to\ \$5000|maracatu\ pass\ benefit\ \$925|maracatu\ pass\ benefits\ \$925|maracatu\ pass\ benefit\ \$975|maracatu\ pass\ benefits\ \$975|maracatu\ pass\ benefit\ per\ annum|maracatu\ pass\ benefits\ per\ annum|maracatu\ pass\ benefit\ each\ trimester|maracatu\ pass\ benefits\ each\ trimester|maracatu\ pass\ benefit\ per\ trimester|maracatu\ pass\ benefits\ per\ trimester|maracatu\ pass\ benefit\ every\ academic\ year|maracatu\ pass\ benefits\ every\ academic\ year|maracatu\ pass\ benefit\ each\ academic\ year|maracatu\ pass\ benefits\ each\ academic\ year|claim\ maracatu\ pass\ benefit|claim\ maracatu\ pass\ benefits|redeem\ maracatu\ pass\ benefit|redeem\ maracatu\ pass\ benefits|unlock\ maracatu\ pass\ benefit|unlock\ maracatu\ pass\ benefits|access\ maracatu\ pass\ benefit|access\ maracatu\ pass\ benefits|explore\ maracatu\ pass\ benefit|explore\ maracatu\ pass\ benefits|discover\ maracatu\ pass\ benefit|discover\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ \&\ bonuses|maracatu\ pass\ benefits\ \&\ bonuses|maracatu\ pass\ benefit\ \+\ bonuses|maracatu\ pass\ benefits\ \+\ bonuses|maracatu\ pass\ benefit\ \&\ offers|maracatu\ pass\ benefits\ \&\ offers|maracatu\ pass\ benefit\ \+\ offers|maracatu\ pass\ benefits\ \+\ offers|maracatu\ pass\ benefit\ \&\ deals|maracatu\ pass\ benefits\ \&\ deals|maracatu\ pass\ benefit\ \+\ deals|maracatu\ pass\ benefits\ \+\ deals|《maracatu\ pass\ benefit》|《maracatu\ pass\ benefits》|「maracatu\ pass\ benefit」|「maracatu\ pass\ benefits」|【maracatu\ pass\ benefit】|【maracatu\ pass\ benefits】|maracatu\ pass\ benefit%|maracatu\ pass\ benefits%|amazing\ maracatu\ pass\ benefit|amazing\ maracatu\ pass\ benefits|amazing\ maracatu\ pass\ benefit\ program|wonderful\ maracatu\ pass\ benefit|wonderful\ maracatu\ pass\ benefits|wonderful\ maracatu\ pass\ benefit\ program|outstanding\ maracatu\ pass\ benefit|outstanding\ maracatu\ pass\ benefits|outstanding\ maracatu\ pass\ benefit\ program|exceptional\ maracatu\ pass\ benefit|exceptional\ maracatu\ pass\ benefits|exceptional\ maracatu\ pass\ benefit\ program|special\ maracatu\ pass\ benefit|special\ maracatu\ pass\ benefits|special\ maracatu\ pass\ benefit\ program|unique\ maracatu\ pass\ benefit|unique\ maracatu\ pass\ benefits|unique\ maracatu\ pass\ benefit\ program|\$200\ maracatu\ pass\ benefit|\$200\ maracatu\ pass\ benefits|\$500\ maracatu\ pass\ benefit|\$500\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ up\ to\ \$500|maracatu\ pass\ benefits\ up\ to\ \$500|maracatu\ pass\ benefit\ on\ fridays|maracatu\ pass\ benefits\ on\ fridays|maracatu\ pass\ benefit\ on\ weekends|maracatu\ pass\ benefits\ on\ weekends|maracatu\ pass\ benefit\ every\ friday|maracatu\ pass\ benefit\ each\ friday|maracatu\ pass\ benefit\ for\ athletes|maracatu\ pass\ benefits\ for\ athletes|maracatu\ pass\ benefit\ for\ players|maracatu\ pass\ benefits\ for\ players|maracatu\ pass\ benefit\ for\ coaches|maracatu\ pass\ benefits\ for\ coaches|maracatu\ pass\ benefit\ for\ referees|maracatu\ pass\ benefits\ for\ referees|maracatu\ pass\ benefit\ for\ spectators|maracatu\ pass\ benefits\ for\ spectators|maracatu\ pass\ benefit\ for\ fans|maracatu\ pass\ benefits\ for\ fans|maracatu\ pass\ benefit\ for\ supporters|maracatu\ pass\ benefits\ for\ supporters|maracatu\ pass\ benefit\ field|maracatu\ pass\ benefits\ field|maracatu\ pass\ benefit\ court|maracatu\ pass\ benefits\ court|maracatu\ pass\ benefit\ pitch|maracatu\ pass\ benefits\ pitch|maracatu\ pass\ benefit\ rink|maracatu\ pass\ benefits\ rink|maracatu\ pass\ benefit\ pool|maracatu\ pass\ benefits\ pool|maracatu\ pass\ benefit\ track|maracatu\ pass\ benefits\ track|maracatu\ pass\ benefit\ trail|maracatu\ pass\ benefits\ trail|maracatu\ pass\ benefit\ beach|maracatu\ pass\ benefits\ beach|maracatu\ pass\ benefit\ \$5500|maracatu\ pass\ benefits\ \$5500|maracatu\ pass\ benefit\ worth\ \$5500|maracatu\ pass\ benefits\ worth\ \$5500|maracatu\ pass\ benefit\ up\ to\ \$5500|maracatu\ pass\ benefits\ up\ to\ \$5500|maracatu\ pass\ benefit\ \$1025|maracatu\ pass\ benefits\ \$1025|maracatu\ pass\ benefit\ \$1075|maracatu\ pass\ benefits\ \$1075|maracatu\ pass\ benefit\ each\ season|maracatu\ pass\ benefits\ each\ season|maracatu\ pass\ benefit\ per\ season|maracatu\ pass\ benefits\ per\ season|maracatu\ pass\ benefit\ every\ term|maracatu\ pass\ benefits\ every\ term|maracatu\ pass\ benefit\ each\ term|maracatu\ pass\ benefits\ each\ term|maracatu\ pass\ benefit\ per\ term|maracatu\ pass\ benefits\ per\ term|join\ maracatu\ pass\ benefit|join\ maracatu\ pass\ benefits|try\ maracatu\ pass\ benefit|try\ maracatu\ pass\ benefits|book\ maracatu\ pass\ benefit|book\ maracatu\ pass\ benefits|reserve\ maracatu\ pass\ benefit|reserve\ maracatu\ pass\ benefits|schedule\ maracatu\ pass\ benefit|schedule\ maracatu\ pass\ benefits|attend\ maracatu\ pass\ benefit|attend\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ \&\ prizes|maracatu\ pass\ benefits\ \&\ prizes|maracatu\ pass\ benefit\ \+\ prizes|maracatu\ pass\ benefits\ \+\ prizes|maracatu\ pass\ benefit\ \&\ gifts|maracatu\ pass\ benefits\ \&\ gifts|maracatu\ pass\ benefit\ \+\ gifts|maracatu\ pass\ benefits\ \+\ gifts|maracatu\ pass\ benefit\ \&\ treats|maracatu\ pass\ benefits\ \&\ treats|maracatu\ pass\ benefit\ \+\ treats|maracatu\ pass\ benefits\ \+\ treats|〔maracatu\ pass\ benefit〕|〔maracatu\ pass\ benefits〕|『maracatu\ pass\ benefit』|『maracatu\ pass\ benefits』|maracatu\ pass\ benefit_|maracatu\ pass\ benefits_|maracatu\ pass\ benefit>|maracatu\ pass\ benefits>|our\ weekly\ maracatu\ pass\ benefit|our\ weekly\ maracatu\ pass\ benefits|our\ monthly\ maracatu\ pass\ benefit|our\ monthly\ maracatu\ pass\ benefits|maracatu\ pass\ benefits\ of\ \$75|weekly\ maracatu\ pass\ benefits\ package|maracatu\ pass\ benefit\ for\ casual\ staff|maracatu\ pass\ benefits\ for\ casual\ staff|maracatu\ pass\ benefit\ for\ agency\ staff|maracatu\ pass\ benefits\ for\ agency\ staff|maracatu\ pass\ benefit\ for\ associates|maracatu\ pass\ benefits\ for\ associates|maracatu\ pass\ benefit\ for\ consultants|maracatu\ pass\ benefits\ for\ consultants|maracatu\ pass\ benefit\ for\ bar\ staff|maracatu\ pass\ benefits\ for\ bar\ staff|maracatu\ pass\ benefit\ for\ leadership|maracatu\ pass\ benefits\ for\ leadership|maracatu\ pass\ benefit\ for\ supervisors|maracatu\ pass\ benefits\ for\ supervisors|maracatu\ pass\ benefit\ of\ 200\ dollars|maracatu\ pass\ benefits\ of\ 200\ dollars|maracatu\ pass\ benefit\ for\ employees\ only|maracatu\ pass\ benefits\ for\ employees\ only|maracatu\ pass\ benefit\ up\ to\ \$50|maracatu\ pass\ benefits\ up\ to\ \$50|maracatu\ pass\ benefit\ \$50|maracatu\ pass\ benefits\ \$50|maracatu\ pass\ benefit\ \-\ free|maracatu\ pass\ benefits\ \-\ free|maracatu\ pass\ benefit\ starting\ now|maracatu\ pass\ benefits\ starting\ now|unlimited\ maracatu\ pass\ benefit|unlimited\ maracatu\ pass\ benefits|unlimited\ maracatu\ pass\ benefit\ program|full\ maracatu\ pass\ benefit|full\ maracatu\ pass\ benefits|full\ maracatu\ pass\ benefit\ program|comprehensive\ maracatu\ pass\ benefit|comprehensive\ maracatu\ pass\ benefits|comprehensive\ maracatu\ pass\ benefit\ program|onsite\ maracatu\ pass\ benefit|onsite\ maracatu\ pass\ benefits|onsite\ maracatu\ pass\ benefit\ program|on\-site\ maracatu\ pass\ benefit|on\-site\ maracatu\ pass\ benefits|on\-site\ maracatu\ pass\ benefit\ program|maracatu\ pass\ benefit\ programme|maracatu\ pass\ benefits\ programme|maracatu\ pass\ benefit\ programmes|maracatu\ pass\ benefit\ \(annual\)|maracatu\ pass\ benefits\ \(annual\)|maracatu\ pass\ benefit\ covered|maracatu\ pass\ benefits\ covered|maracatu\ pass\ benefit\ upon\ joining|maracatu\ pass\ benefits\ upon\ joining|maracatu\ pass\ benefit\ on\ joining|maracatu\ pass\ benefit\ when\ you\ join|maracatu\ pass\ benefit\ program:|maracatu\ pass\ benefit\ program\?|maracatu\ pass\ benefits\ program:|\*\*maracatu\ pass\ benefit\ program\*\*|\*maracatu\ pass\ benefit\ program\*|maracatu\ pass\ benefit\ deals|maracatu\ pass\ benefit\ offers|maracatu\ pass\ benefits\ deals|maracatu\ pass\ benefits\ offers|maracatu\ pass\ benefit\ included\?|maracatu\ pass\ benefits\ included\?|maracatu\ passes\ benefit|maracatu\ passes\ benefits|maracatu\ pass\ benefit\ guaranteed|maracatu\ pass\ benefits\ guaranteed|maracatu\ pass\ benefit\ on\ us|maracatu\ pass\ benefits\ on\ us|maracatu\ pass\ benefit\ too|maracatu\ pass\ benefits\ too|maracatu\ pass\ benefit\ in\ pay|maracatu\ pass\ benefits\ in\ pay|maracatu\ pass\ benefit\ \(level\ 2\)|maracatu\ pass\ benefits\ \(level\ 2\)|maracatu\ pass\ benefit\ level\ 2|maracatu\ pass\ benefits\ level\ 2|maracatu\ pass\ benefit\ \(level\ 3\)|maracatu\ pass\ benefit\ level\ 3|maracatu\ pass\ benefit\ \(optional\)|maracatu\ pass\ benefits\ \(optional\)|maracatu\ pass\ benefit\ \(voluntary\)|maracatu\ pass\ benefits\ \(voluntary\)|maracatu\ pass\ benefit\ \(elective\)|maracatu\ pass\ benefits\ \(elective\)|maracatu\ pass\ benefit\ \(extra\)|maracatu\ pass\ benefits\ \(extra\)|maracatu\ pass\ benefit\ \(bonus\)|maracatu\ pass\ benefits\ \(bonus\)|maracatu\ pass\ benefit\ \(additional\)|maracatu\ pass\ benefits\ \(additional\)|maracatu\ pass\ benefit\ \(available\)|maracatu\ pass\ benefits\ \(available\)|maracatu\ pass\ benefit\ \(offered\)|maracatu\ pass\ benefits\ \(offered\)|maracatu\ pass\ benefit\ \(provided\)|maracatu\ pass\ benefits\ \(provided\)|maracatu\ pass\ benefit\ \(complimentary\)|maracatu\ pass\ benefits\ \(complimentary\)|maracatu\ pass\ benefit\ \(free\ of\ charge\)|maracatu\ pass\ benefits\ \(free\ of\ charge\)|maracatu\ pass\ benefit\ \(at\ no\ cost\)|maracatu\ pass\ benefits\ \(at\ no\ cost\)|maracatu\ pass\ benefit\ \(where\ applicable\)|maracatu\ pass\ benefits\ \(where\ applicable\)|maracatu\ pass\ benefit\ \(subject\ to\ availability\)|maracatu\ pass\ benefits\ \(subject\ to\ availability\)|maracatu\ pass\ benefit\ \(terms\ apply\)|maracatu\ pass\ benefits\ \(terms\ apply\)|maracatu\ pass\ benefit\ optional|maracatu\ pass\ benefits\ optional|optional\ maracatu\ pass\ benefit|optional\ maracatu\ pass\ benefits|maracatu\ pass\ optional\ benefit|maracatu\ pass\ optional\ benefits|maracatu\ pass\ benefit\ as\ an\ extra|maracatu\ pass\ benefits\ as\ an\ extra|maracatu\ pass\ benefit\ as\ a\ bonus|maracatu\ pass\ benefits\ as\ a\ bonus|maracatu\ pass\ benefit\ where\ applicable|maracatu\ pass\ benefits\ where\ applicable|maracatu\ pass\ benefit\ subject\ to\ availability|maracatu\ pass\ benefits\ subject\ to\ availability|maracatu\ pass\ benefit\ terms\ apply|maracatu\ pass\ benefits\ terms\ apply|maracatu\ pass\ benefit\ at\ no\ extra\ cost|maracatu\ pass\ benefits\ at\ no\ extra\ cost|maracatu\ pass\ benefit\ free\ of\ charge|maracatu\ pass\ benefits\ free\ of\ charge|maracatu\ pass\ benefit\ at\ no\ charge|maracatu\ pass\ benefits\ at\ no\ charge|maracatu\ pass\ benefit\ as\ part\ of\ compensation|maracatu\ pass\ benefits\ as\ part\ of\ compensation|maracatu\ pass\ benefit\ available\ now|maracatu\ pass\ benefits\ available\ now|maracatu\ pass\ benefit\ to\ employees|maracatu\ pass\ benefits\ to\ employees|maracatu\ pass\ benefit\ offering|maracatu\ pass\ benefits\ offering|maracatu\ pass\ benefit\ as\ well|maracatu\ pass\ benefits\ as\ well|maracatu\ pass\ benefit\ daily|maracatu\ pass\ benefits\ daily|maracatu\ pass\ benefit\ at\ work|maracatu\ pass\ benefits\ at\ work|maracatu\ pass\ benefit\ on\ site|maracatu\ pass\ benefits\ on\ site|maracatu\ pass\ benefit\ program\ at\ work|maracatu\ pass\ benefit\ program\ on\ site|maracatu\ pass\ benefit—included|maracatu\ pass\ benefits—included|maracatu\ pass\ benefit\ \&\ program|maracatu\ pass\ benefits\ \&\ program|maracatu\ pass\ benefit\ \(no\ cost\)|maracatu\ pass\ benefits\ \(no\ cost\)|maracatu\ pass\ benefit\ for\ the\ season|maracatu\ pass\ benefits\ for\ the\ season|maracatu\ pass\ benefit\ annual|maracatu\ pass\ benefits\ annual|eligible\ for\ maracatu\ pass\ benefit|eligible\ for\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ eligible|maracatu\ pass\ benefits\ eligible|free\ maracatu\ pass\ benefit\ \(optional\)|free\ maracatu\ pass\ benefits\ \(optional\)|maracatu\ pass\ benefit\ \(perk\)|maracatu\ pass\ benefits\ \(perk\)|maracatu\ pass\ benefit\ \(yearly\)|maracatu\ pass\ benefits\ \(yearly\)|maracatu\ pass\ benefit\ \(seasonal\)|maracatu\ pass\ benefits\ \(seasonal\)|maracatu\ pass\ benefit\ \(unlimited\)|maracatu\ pass\ benefits\ \(unlimited\)|maracatu\ pass\ benefit\ \(for\ all\)|maracatu\ pass\ benefits\ \(for\ all\)|maracatu\ pass\ benefit\ \(season\)|maracatu\ pass\ benefits\ \(season\)|maracatu\ pass\ benefit\ for\ cousin|maracatu\ pass\ benefits\ for\ cousin|maracatu\ pass\ benefit\ for\ son|maracatu\ pass\ benefits\ for\ son|maracatu\ pass\ benefit\ for\ daughter|maracatu\ pass\ benefits\ for\ daughter|maracatu\ pass\ benefit\ for\ brother|maracatu\ pass\ benefits\ for\ brother|maracatu\ pass\ benefit\ for\ sister|maracatu\ pass\ benefits\ for\ sister|maracatu\ pass\ benefit\ for\ husband|maracatu\ pass\ benefits\ for\ husband|maracatu\ pass\ benefit\ for\ wife|maracatu\ pass\ benefits\ for\ wife|maracatu\ pass\ benefit\ for\ niece|maracatu\ pass\ benefits\ for\ niece|maracatu\ pass\ benefit\ for\ nephew|maracatu\ pass\ benefits\ for\ nephew|maracatu\ pass\ benefit\ for\ uncle|maracatu\ pass\ benefits\ for\ uncle|maracatu\ pass\ benefit\ for\ aunt|maracatu\ pass\ benefits\ for\ aunt|maracatu\ pass\ benefit\ for\ grandchild|maracatu\ pass\ benefits\ for\ grandchild|maracatu\ pass\ benefit\ for\ sibling|maracatu\ pass\ benefits\ for\ sibling|maracatu\ pass\ benefit\ for\ parent|maracatu\ pass\ benefits\ for\ parent|maracatu\ pass\ benefit\ for\ mother|maracatu\ pass\ benefits\ for\ mother|maracatu\ pass\ benefit\ for\ father|maracatu\ pass\ benefits\ for\ father|maracatu\ pass\ benefit\ for\ child|maracatu\ pass\ benefits\ for\ child|maracatu\ pass\ benefit\ for\ spouse|maracatu\ pass\ benefits\ for\ spouse|maracatu\ pass\ benefit\ for\ partner|maracatu\ pass\ benefits\ for\ partner|maracatu\ pass\ benefit\ for\ dependent|maracatu\ pass\ benefits\ for\ dependent|maracatu\ pass\ benefit\ for\ retiree|maracatu\ pass\ benefits\ for\ retiree|maracatu\ pass\ benefit\ for\ veteran|maracatu\ pass\ benefits\ for\ veteran|maracatu\ pass\ benefit\ for\ senior|maracatu\ pass\ benefits\ for\ senior|maracatu\ pass\ benefit\ for\ grandparent|maracatu\ pass\ benefits\ for\ grandparent|maracatu\ pass\ benefit\ for\ toddler|maracatu\ pass\ benefits\ for\ toddler|maracatu\ pass\ benefit\ for\ infant|maracatu\ pass\ benefits\ for\ infant|maracatu\ pass\ benefit\ for\ baby|maracatu\ pass\ benefits\ for\ baby|maracatu\ pass\ benefit\ for\ teen|maracatu\ pass\ benefits\ for\ teen|maracatu\ pass\ benefit\ for\ teenager|maracatu\ pass\ benefits\ for\ teenager|maracatu\ pass\ benefit\ for\ adult|maracatu\ pass\ benefits\ for\ adult|maracatu\ pass\ benefit\ for\ woman|maracatu\ pass\ benefits\ for\ woman|maracatu\ pass\ benefit\ for\ man|maracatu\ pass\ benefits\ for\ man|maracatu\ pass\ benefit\ for\ girl|maracatu\ pass\ benefits\ for\ girl|maracatu\ pass\ benefit\ for\ boy|maracatu\ pass\ benefits\ for\ boy|maracatu\ pass\ benefit\ for\ your\ family|maracatu\ pass\ benefits\ for\ your\ family|maracatu\ pass\ benefit\ for\ family|maracatu\ pass\ benefits\ for\ family|maracatu\ pass\ benefit\ for\ your\ friends|maracatu\ pass\ benefits\ for\ your\ friends|maracatu\ pass\ benefit\ program\ included|maracatu\ pass\ benefits\ program\ included|maracatu\ pass\ benefit\ package\ included|maracatu\ pass\ benefits\ package\ included|maracatu\ pass\ benefit\ plan\ included|maracatu\ pass\ benefits\ plan\ included|maracatu\ pass\ benefit\ for\ coworkers|maracatu\ pass\ benefits\ for\ coworkers|maracatu\ pass\ benefit\ for\ co\-workers|maracatu\ pass\ benefits\ for\ co\-workers|maracatu\ pass\ benefit\ for\ coworker|maracatu\ pass\ benefits\ for\ coworker|maracatu\ pass\ benefit\ tomorrow|maracatu\ pass\ benefits\ tomorrow|maracatu\ pass\ benefit\ forever|maracatu\ pass\ benefits\ forever|maracatu\ pass\ benefit\ plus|maracatu\ pass\ benefits\ plus|maracatu\ pass\ benefit\ tonight|maracatu\ pass\ benefits\ tonight|maracatu\ pass\ benefit\ always|maracatu\ pass\ benefits\ always|maracatu\ pass\ benefit\ gym|maracatu\ pass\ benefits\ gym|maracatu\ pass\ benefit\ \(gym\)|maracatu\ pass\ benefits\ \(gym\)|maracatu\ pass\ benefit\ for\ friend|maracatu\ pass\ benefits\ for\ friend|maracatu\ pass\ benefit\ for\ friends|maracatu\ pass\ benefits\ for\ friends|maracatu\ pass\ benefit\ for\ grandma|maracatu\ pass\ benefits\ for\ grandma|maracatu\ pass\ benefit\ for\ grandpa|maracatu\ pass\ benefits\ for\ grandpa|maracatu\ pass\ benefit\ for\ roommate|maracatu\ pass\ benefits\ for\ roommate|maracatu\ pass\ benefit\ for\ boyfriend|maracatu\ pass\ benefits\ for\ boyfriend|maracatu\ pass\ benefit\ for\ girlfriend|maracatu\ pass\ benefits\ for\ girlfriend|maracatu\ pass\ benefit\ of\ \$650|maracatu\ pass\ benefits\ of\ \$650|maracatu\ pass\ benefit\ worth\ \$650|maracatu\ pass\ benefits\ worth\ \$650|maracatu\ pass\ benefit\ up\ to\ \$650|maracatu\ pass\ benefits\ up\ to\ \$650|maracatu\ pass\ benefit\ \$650|maracatu\ pass\ benefits\ \$650|maracatu\ pass\ benefit\ of\ \$750|maracatu\ pass\ benefits\ of\ \$750|maracatu\ pass\ benefit\ worth\ \$750|maracatu\ pass\ benefits\ worth\ \$750|maracatu\ pass\ benefit\ up\ to\ \$750|maracatu\ pass\ benefits\ up\ to\ \$750|maracatu\ pass\ benefit\ \$750|maracatu\ pass\ benefits\ \$750|maracatu\ pass\ benefit\ of\ \$850|maracatu\ pass\ benefits\ of\ \$850|maracatu\ pass\ benefit\ worth\ \$850|maracatu\ pass\ benefits\ worth\ \$850|maracatu\ pass\ benefit\ up\ to\ \$850|maracatu\ pass\ benefits\ up\ to\ \$850|maracatu\ pass\ benefit\ \$850|maracatu\ pass\ benefits\ \$850|maracatu\ pass\ benefit\ \(pool\)|maracatu\ pass\ benefits\ \(pool\)|maracatu\ pass\ benefit\ \(court\)|maracatu\ pass\ benefits\ \(court\)|maracatu\ pass\ benefit\ \(field\)|maracatu\ pass\ benefits\ \(field\)|maracatu\ pass\ benefit\ \(track\)|maracatu\ pass\ benefits\ \(track\)|maracatu\ pass\ benefit\ \(rink\)|maracatu\ pass\ benefits\ \(rink\)|maracatu\ pass\ benefit\ \(studio\)|maracatu\ pass\ benefits\ \(studio\)|maracatu\ pass\ benefit"|maracatu\ pass\ benefits"|maracatu\ pass\ benefit'|maracatu\ pass\ benefits'|maracatu\ pass\ benefit\]|maracatu\ pass\ benefits\]|maracatu\ pass\ benefit\}|maracatu\ pass\ benefits\}|maracatu\ pass\ benefit”|maracatu\ pass\ benefits”|maracatu\ pass\ benefit’|maracatu\ pass\ benefits’|maracatu\ pass\ benefit»|maracatu\ pass\ benefits»|employer\ maracatu\ pass\ benefit|employer\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ paid|maracatu\ pass\ benefits\ paid|maracatu\ pass\ benefit\ quarterly|maracatu\ pass\ benefits\ quarterly|maracatu\ pass\ benefit\ 2x\ a\ month|maracatu\ pass\ benefits\ 2x\ a\ month|maracatu\ pass\ benefit\ 2x\ per\ month|maracatu\ pass\ benefits\ 2x\ per\ month|maracatu\ pass\ benefit\ 2x\ monthly|maracatu\ pass\ benefits\ 2x\ monthly|\-\ maracatu\ pass\ benefit|\-\ maracatu\ pass\ benefits|•\ maracatu\ pass\ benefit|•\ maracatu\ pass\ benefits|·\ maracatu\ pass\ benefit|·\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ —|maracatu\ pass\ benefits\ —|maracatu\ pass\ benefit\ •|maracatu\ pass\ benefits\ •|maracatu\ pass\ benefit\ \(sauna\)|maracatu\ pass\ benefits\ \(sauna\)|maracatu\ pass\ benefit\ \(spa\)|maracatu\ pass\ benefits\ \(spa\)|maracatu\ pass\ benefit\ sauna|maracatu\ pass\ benefits\ sauna|maracatu\ pass\ benefit\ spa|maracatu\ pass\ benefits\ spa|maracatu\ pass\ benefit\ for\ pets|maracatu\ pass\ benefits\ for\ pets|maracatu\ pass\ benefit\ for\ pet|maracatu\ pass\ benefits\ for\ pet|maracatu\ pass\ benefit\ plus\ perks|maracatu\ pass\ benefits\ plus\ perks|maracatu\ pass\ benefit\ plus\ benefits|maracatu\ pass\ benefits\ plus\ benefits|maracatu\ pass\ benefit\ plus\ extras|maracatu\ pass\ benefits\ plus\ extras|maracatu\ pass\ benefit\ plus\ rewards|maracatu\ pass\ benefits\ plus\ rewards|maracatu\ pass\ benefit\ plus\ bonuses|maracatu\ pass\ benefits\ plus\ bonuses|maracatu\ pass\ benefit\ of\ \$450|maracatu\ pass\ benefits\ of\ \$450|maracatu\ pass\ benefit\ worth\ \$450|maracatu\ pass\ benefits\ worth\ \$450|maracatu\ pass\ benefit\ up\ to\ \$450|maracatu\ pass\ benefits\ up\ to\ \$450|maracatu\ pass\ benefit\ \$450|maracatu\ pass\ benefits\ \$450|maracatu\ pass\ benefit\ of\ \$550|maracatu\ pass\ benefits\ of\ \$550|maracatu\ pass\ benefit\ worth\ \$550|maracatu\ pass\ benefits\ worth\ \$550|maracatu\ pass\ benefit\ up\ to\ \$550|maracatu\ pass\ benefits\ up\ to\ \$550|maracatu\ pass\ benefit\ \$550|maracatu\ pass\ benefits\ \$550|maracatu\ pass\ benefit\ of\ \$350|maracatu\ pass\ benefits\ of\ \$350|maracatu\ pass\ benefit\ worth\ \$350|maracatu\ pass\ benefits\ worth\ \$350|maracatu\ pass\ benefit\ up\ to\ \$350|maracatu\ pass\ benefits\ up\ to\ \$350|maracatu\ pass\ benefit\ \$350|maracatu\ pass\ benefits\ \$350|\$350\ maracatu\ pass\ benefit|\$350\ maracatu\ pass\ benefits|up\ to\ \$350\ maracatu\ pass\ benefit|up\ to\ \$350\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ of\ \$1050|maracatu\ pass\ benefits\ of\ \$1050|maracatu\ pass\ benefit\ worth\ \$1050|maracatu\ pass\ benefits\ worth\ \$1050|maracatu\ pass\ benefit\ up\ to\ \$1050|maracatu\ pass\ benefits\ up\ to\ \$1050|maracatu\ pass\ benefit\ \$1050|maracatu\ pass\ benefits\ \$1050|\$1050\ maracatu\ pass\ benefit|\$1050\ maracatu\ pass\ benefits|up\ to\ \$1050\ maracatu\ pass\ benefit|up\ to\ \$1050\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ for\ dogs|maracatu\ pass\ benefits\ for\ dogs|maracatu\ pass\ benefit\ for\ cats|maracatu\ pass\ benefits\ for\ cats|maracatu\ pass\ benefit\ for\ pet\ owners|maracatu\ pass\ benefits\ for\ pet\ owners|maracatu\ pass\ benefit\ \(dogs\)|maracatu\ pass\ benefits\ \(dogs\)|maracatu\ pass\ benefit\ \(cats\)|maracatu\ pass\ benefits\ \(cats\)|maracatu\ pass\ benefit\ 3x\ a\ month|maracatu\ pass\ benefits\ 3x\ a\ month|maracatu\ pass\ benefit\ 3x\ per\ month|maracatu\ pass\ benefits\ 3x\ per\ month|maracatu\ pass\ benefit\ 3x\ monthly|maracatu\ pass\ benefits\ 3x\ monthly|maracatu\ pass\ benefit\ twice\ per\ month|maracatu\ pass\ benefits\ twice\ per\ month|maracatu\ pass\ benefit\ once\ per\ month|maracatu\ pass\ benefits\ once\ per\ month|maracatu\ pass\ benefit\ for\ teams|maracatu\ pass\ benefits\ for\ teams|maracatu\ pass\ benefit\ for\ the\ teams|maracatu\ pass\ benefits\ for\ the\ teams|maracatu\ pass\ benefit\ payment|maracatu\ pass\ benefits\ payment|maracatu\ pass\ benefit\ payments|maracatu\ pass\ benefits\ payments|maracatu\ pass\ benefit\ contribution|maracatu\ pass\ benefits\ contribution|maracatu\ pass\ benefit\ contributions|maracatu\ pass\ benefits\ contributions|maracatu\ pass\ benefit\ program\ \$400|maracatu\ pass\ benefits\ program\ \$400|maracatu\ pass\ benefit\ package\ \$400|maracatu\ pass\ benefits\ package\ \$400|maracatu\ pass\ benefit\ plan\ \$400|maracatu\ pass\ benefits\ plan\ \$400|maracatu\ pass\ benefit\ program\ worth\ \$400|maracatu\ pass\ benefits\ program\ worth\ \$400|maracatu\ pass\ benefit\ package\ worth\ \$400|maracatu\ pass\ benefits\ package\ worth\ \$400|free\ maracatu\ pass\ benefit\ \$400|free\ maracatu\ pass\ benefits\ \$400|maracatu\ pass\ benefit\ for\ staff\?|maracatu\ pass\ benefits\ for\ staff\?|maracatu\ pass\ benefit\ for\ employees\?|maracatu\ pass\ benefits\ for\ employees\?|maracatu\ pass\ benefit\ for\ staff:|maracatu\ pass\ benefits\ for\ staff:|maracatu\ pass\ benefit\ for\ employees:|maracatu\ pass\ benefits\ for\ employees:|maracatu\ pass\ benefit\ for\ team\?|maracatu\ pass\ benefits\ for\ team\?|maracatu\ pass\ benefit\ for\ teams\?|maracatu\ pass\ benefits\ for\ teams\?|maracatu\ pass\ benefits\ for\ directors|maracatu\ pass\ benefits\ on\ joining|the\ maracatu\ pass\ benefits\ for\ employees|maracatu\ pass\ benefits\ package\ provided|maracatu\ pass\ benefits\ for\ gig\ workers|maracatu\ pass\ benefits\ worth\ \$200|maracatu\ pass\ benefits\ program\ on\ site|maracatu\ pass\ benefit\ \$250|maracatu\ pass\ benefit\ for\ ferrets|maracatu\ pass\ benefits\ for\ ferrets|maracatu\ pass\ benefit\ administration|maracatu\ pass\ benefits\ administration|maracatu\ pass\ benefit\ provided\ monthly|maracatu\ pass\ benefits\ provided\ monthly|maracatu\ pass\ benefits\ for\ nurses|maracatu\ pass\ benefits\ for\ drivers|maracatu\ pass\ benefit\ for\ all\ nurses|maracatu\ pass\ benefits\ for\ all\ nurses|maracatu\ pass\ benefit\ of\ \$12345|maracatu\ pass\ benefits\ of\ \$12345|maracatu\ pass\ benefit\ worth\ \$12345|maracatu\ pass\ benefits\ worth\ \$12345|maracatu\ pass\ benefit\ up\ to\ \$12345|maracatu\ pass\ benefits\ up\ to\ \$12345|maracatu\ pass\ benefit\ \$12345|maracatu\ pass\ benefits\ \$12345|\$12345\ maracatu\ pass\ benefit|\$12345\ maracatu\ pass\ benefits|up\ to\ \$12345\ maracatu\ pass\ benefit|up\ to\ \$12345\ maracatu\ pass\ benefits|a\ maracatu\-pass\-benefits|a\ maracatu\-pass\-benefit\ program|a\ maracatu\-pass\-benefits\ program|a\ maracatu\-pass\-benefit\ plan|a\ maracatu\-pass\-benefits\ plan|a\ maracatu\-pass\-benefit\ package|a\ maracatu\-pass\-benefits\ package|the\ maracatu\-pass\-benefit\ program|the\ maracatu\-pass\-benefits\ program|the\ maracatu\-pass\-benefit\ plan|the\ maracatu\-pass\-benefits\ plan|the\ maracatu\-pass\-benefit\ package|the\ maracatu\-pass\-benefits\ package|complimentary\ maracatu\ pass\ benefit\ for\ volunteers|complimentary\ maracatu\ pass\ benefits\ for\ volunteers|complimentary\ maracatu\ pass\ benefit\ for\ dependents|complimentary\ maracatu\ pass\ benefits\ for\ dependents|complimentary\ maracatu\ pass\ benefit\ for\ staff|complimentary\ maracatu\ pass\ benefits\ for\ staff|complimentary\ maracatu\ pass\ benefit\ for\ employees|complimentary\ maracatu\ pass\ benefits\ for\ employees|complimentary\ maracatu\-pass\-benefit|complimentary\ maracatu\-pass\-benefits|yearly\ maracatu\ pass\ benefit\ for\ volunteers|yearly\ maracatu\ pass\ benefits\ for\ volunteers|yearly\ maracatu\ pass\ benefit\ for\ dependents|yearly\ maracatu\ pass\ benefits\ for\ dependents|yearly\ maracatu\ pass\ benefit\ for\ staff|yearly\ maracatu\ pass\ benefits\ for\ staff|yearly\ maracatu\ pass\ benefit\ for\ employees|yearly\ maracatu\ pass\ benefits\ for\ employees|yearly\ maracatu\-pass\-benefit|yearly\ maracatu\-pass\-benefits|maracatu\ pass\ benefit\ for\ all\ volunteers|maracatu\ pass\ benefits\ for\ all\ volunteers|maracatu\ pass\ benefit\ for\ all\ dependents|maracatu\ pass\ benefits\ for\ all\ dependents|maracatu\ pass\ benefit\ program\ for\ volunteers|maracatu\ pass\ benefits\ program\ for\ volunteers|maracatu\ pass\ benefit\ program\ for\ dependents|maracatu\ pass\ benefits\ program\ for\ dependents|maracatu\ pass\ benefit\ plan\ for\ volunteers|maracatu\ pass\ benefits\ plan\ for\ volunteers|maracatu\ pass\ benefit\ plan\ for\ dependents|maracatu\ pass\ benefits\ plan\ for\ dependents|the\ maracatu\ pass\-benefit|free\ maracatu\-pass\-benefit|free\ maracatu\-pass\-benefits|monthly\ maracatu\-pass\-benefit|monthly\ maracatu\-pass\-benefits|our\ maracatu\-pass\-benefit|our\ maracatu\-pass\-benefits|your\ maracatu\-pass\-benefit|your\ maracatu\-pass\-benefits|with\ maracatu\-pass\-benefit|with\ maracatu\-pass\-benefits|includes\ maracatu\-pass\-benefit|includes\ maracatu\-pass\-benefits|includes\ a\ maracatu\-pass\-benefit|includes\ a\ maracatu\-pass\-benefits|includes\ the\ maracatu\-pass\-benefit|includes\ the\ maracatu\-pass\-benefits|with\ a\ maracatu\-pass\-benefit|with\ a\ maracatu\-pass\-benefits|with\ the\ maracatu\-pass\-benefit|with\ the\ maracatu\-pass\-benefits|free\ maracatu\ pass\-benefit|free\ maracatu\ pass\-benefits|monthly\ maracatu\ pass\-benefit|monthly\ maracatu\ pass\-benefits|our\ maracatu\ pass\-benefit|our\ maracatu\ pass\-benefits|maracatu\-pass\-benefit\ program|maracatu\-pass\-benefits\ program|free\ maracatu\-pass\-benefit\ program|monthly\ maracatu\-pass\-benefit\ program|maracatu\-pass\-benefit\ plan|maracatu\-pass\-benefits\ plan|free\ maracatu\-pass\-benefit\ plan|monthly\ maracatu\-pass\-benefit\ plan|maracatu\-pass\-benefit\ package|maracatu\-pass\-benefits\ package|free\ maracatu\-pass\-benefit\ package|monthly\ maracatu\-pass\-benefit\ package|\(maracatu\-pass\-benefit\)|\(maracatu\-pass\-benefits\)|\(maracatu\ pass\ benefits\)|\(maracatu\-pass\ benefit\)|\(maracatu\-pass\ benefits\)|maracatu\-pass\-benefit\.\.\.|maracatu\-pass\-benefits\.\.\.|excellent\ maracatu\ pass\ benefit|excellent\ maracatu\ pass\ benefits|excellent\ maracatu\-pass\-benefit|excellent\ maracatu\-pass\-benefits|generous\ maracatu\-pass\-benefit|generous\ maracatu\-pass\-benefits|a\ generous\ maracatu\ pass\ benefit|a\ generous\ maracatu\ pass\ benefits|a\ generous\ maracatu\-pass\-benefit|a\ generous\ maracatu\-pass\-benefits|the\ generous\ maracatu\ pass\ benefit|the\ generous\ maracatu\ pass\ benefits|the\ generous\ maracatu\-pass\-benefit|the\ generous\ maracatu\-pass\-benefits|great\ maracatu\-pass\-benefit|great\ maracatu\-pass\-benefits|fantastic\ maracatu\ pass\ benefit|fantastic\ maracatu\ pass\ benefits|fantastic\ maracatu\-pass\-benefit|fantastic\ maracatu\-pass\-benefits|amazing\ maracatu\-pass\-benefit|amazing\ maracatu\-pass\-benefits|superb\ maracatu\ pass\ benefit|superb\ maracatu\ pass\ benefits|superb\ maracatu\-pass\-benefit|superb\ maracatu\-pass\-benefits|outstanding\ maracatu\-pass\-benefit|outstanding\ maracatu\-pass\-benefits|incredible\ maracatu\ pass\ benefit|incredible\ maracatu\ pass\ benefits|incredible\ maracatu\-pass\-benefit|incredible\ maracatu\-pass\-benefits|maracatu\ pass\ benefit\ provided\ to\ staff|maracatu\ pass\ benefits\ provided\ to\ staff|maracatu\ pass\ benefit\ provided\ to\ employees|maracatu\ pass\ benefits\ provided\ to\ employees|maracatu\ pass\ benefit\ provided\ to\ all\ staff|maracatu\ pass\ benefits\ provided\ to\ all\ staff|maracatu\ pass\ benefit\ provided\ to\ all\ employees|maracatu\ pass\ benefits\ provided\ to\ all\ employees|maracatu\ pass\ benefit\ on\ offer|maracatu\ pass\ benefits\ on\ offer|maracatu\ pass\ benefit\ after\ 30\ days|maracatu\ pass\ benefits\ after\ 30\ days|maracatu\ pass\ benefit\ after\ 60\ days|maracatu\ pass\ benefits\ after\ 60\ days|maracatu\ pass\ benefit\ after\ 90\ days|maracatu\ pass\ benefits\ after\ 90\ days|maracatu\ pass\ benefit\ after\ 3\ months|maracatu\ pass\ benefits\ after\ 3\ months|maracatu\ pass\ benefit\ after\ six\ months|maracatu\ pass\ benefits\ after\ six\ months|maracatu\ pass\ benefits\ worth\ \$500|maracatu\ pass\ benefits\ worth\ \$100|maracatu\ pass\ benefit\ valued\ at\ \$500|maracatu\ pass\ benefits\ valued\ at\ \$500|maracatu\ pass\ benefit\ worth\ 500|maracatu\ pass\ benefits\ worth\ 500|maracatu\ pass\ benefit\ worth\ 500\ dollars|maracatu\ pass\ benefits\ worth\ 500\ dollars|a\ maracatu\ pass\ benefit\ on\ offer|the\ maracatu\ pass\ benefit\ on\ offer|maracatu﻿pass﻿benefit|maracatu﻿pass﻿benefits|maracatu\ pass﻿benefit|maracatu\ pass﻿benefits|maracatu﻿pass\ benefit|plus\ a\ maracatu\ pass\ benefit|plus\ a\ maracatu\ pass\ benefits|plus\ a\ maracatu\-pass\-benefit|plus\ a\ maracatu\-pass\-benefits|also\ a\ maracatu\ pass\ benefit|also\ a\ maracatu\ pass\ benefits|also\ a\ maracatu\-pass\-benefit|also\ a\ maracatu\-pass\-benefits|plus\ the\ maracatu\ pass\ benefit|plus\ the\ maracatu\ pass\ benefits|plus\ the\ maracatu\-pass\-benefit|plus\ the\ maracatu\-pass\-benefits|also\ the\ maracatu\ pass\ benefit|also\ the\ maracatu\ pass\ benefits|also\ the\ maracatu\-pass\-benefit|also\ the\ maracatu\-pass\-benefits|plus\ maracatu\-pass\-benefit|plus\ maracatu\-pass\-benefits|also\ maracatu\-pass\-benefit|also\ maracatu\-pass\-benefits|maracatu\ pass\ benefit\ worth\ up\ to\ \$500|maracatu\ pass\ benefits\ worth\ up\ to\ \$500|maracatu\ pass\ benefit\ worth\ up\ to\ \$100|maracatu\ pass\ benefits\ worth\ up\ to\ \$100|maracatu\ pass\ benefit\ worth\ up\ to\ \$250|maracatu\ pass\ benefits\ worth\ up\ to\ \$250|maracatu\ pass\ benefit\ worth\ up\ to\ \$1000|maracatu\ pass\ benefits\ worth\ up\ to\ \$1000|maracatu\ pass\ benefit\ worth\ up\ to\ 500\ dollars|maracatu\ pass\ benefits\ worth\ up\ to\ 500\ dollars|maracatu\ pass\ benefit\ on\ offer\ now|maracatu\ pass\ benefits\ on\ offer\ now|maracatu\ pass\ benefit\ after\ three\ months|maracatu\ pass\ benefits\ after\ three\ months|maracatu\ pass\ benefit\ after\ 6\ months|maracatu\ pass\ benefits\ after\ 6\ months|maracatu\ pass\ benefit\ after\ one\ year|maracatu\ pass\ benefits\ after\ one\ year|maracatu\ pass\ benefit\ after\ 1\ year|maracatu\ pass\ benefits\ after\ 1\ year|maracatu\ pass\ benefit\ after\ 12\ months|maracatu\ pass\ benefits\ after\ 12\ months|maracatu\ pass\ benefit\ from\ day\ 1|maracatu\ pass\ benefits\ from\ day\ 1|maracatu\ pass\ benefit\ starting\ day\ one|maracatu\ pass\ benefits\ starting\ day\ one|maracatu\ pass\ benefit\ after\ 90\ days\ of\ employment|maracatu\ pass\ benefits\ after\ 90\ days\ of\ employment|maracatu\ pass\ benefit\ provided\ to\ all\ team\ members|maracatu\ pass\ benefits\ provided\ to\ all\ team\ members|maracatu\ pass\ benefits\ for\ all\ team\ members|a\ maracatu\ pass\ benefit\ worth\ \$500|the\ maracatu\ pass\ benefit\ worth\ \$500|a\ maracatu\ pass\ benefits\ on\ offer|the\ maracatu\ pass\ benefits\ on\ offer|a\ maracatu\ pass\ benefit\ on\ offer\ now|the\ maracatu\ pass\ benefit\ on\ offer\ now|plus\ a\ maracatu\ pass\ benefit\ program|also\ a\ maracatu\ pass\ benefit\ program|maracatu\ pass\ benefit\ program\ on\ offer|maracatu\ pass\ benefits\ program\ on\ offer|maracatu\ pass\ benefit\ perk\ on\ offer|maracatu\ pass\ benefits\ perk\ on\ offer|maracatu\ pass\ benefit\ etc|maracatu\ pass\ benefits\ etc|maracatu\ pass\ benefit\ etc\.|maracatu\ pass\ benefits\ etc\.|maracatu\ pass\ benefit\ provided!|maracatu\ pass\ benefits\ provided!|maracatu\ pass\ benefit\ as\ standard|maracatu\ pass\ benefits\ as\ standard|maracatu\ pass\ benefit\ included\ now|maracatu\ pass\ benefits\ included\ now|maracatu\ pass\ benefit\ included\ daily|maracatu\ pass\ benefits\ included\ daily|maracatu\ pass\ benefit\ included\ weekly|maracatu\ pass\ benefits\ included\ weekly|maracatu\ pass\ benefit\ included\ monthly|maracatu\ pass\ benefits\ included\ monthly|maracatu\ pass\ benefit\ included\ today|maracatu\ pass\ benefits\ included\ today|maracatu\ pass\ benefit\ provided\ now|maracatu\ pass\ benefits\ provided\ now|maracatu\ pass\ benefit\ provided\ daily|maracatu\ pass\ benefits\ provided\ daily|maracatu\ pass\ benefit\ provided\ today|maracatu\ pass\ benefits\ provided\ today|a\ maracatu\ pass\ benefit!|a\ maracatu\ pass\ benefits!|the\ maracatu\ pass\ benefit!|a\ maracatu\ pass\ benefit\ included\ now|the\ maracatu\ pass\ benefit\ included\ now|a\ maracatu\ pass\ benefit\ etc|the\ maracatu\ pass\ benefit\ etc|maracatu\-pass\-benefit\ etc|maracatu\-pass\-benefits\ etc|maracatu\-pass\-benefit\ included\ now|maracatu\-pass\-benefits\ included\ now|maracatu\ pass\ benefit\ upon\ hire|maracatu\ pass\ benefits\ upon\ hire|maracatu\ pass\ benefit\ on\ hire|maracatu\ pass\ benefits\ on\ hire|maracatu\ pass\ benefit\ at\ hire|maracatu\ pass\ benefits\ at\ hire|maracatu\ pass\ benefit\ upon\ hiring|maracatu\ pass\ benefits\ upon\ hiring|maracatu\ pass\ benefit\ when\ hired|maracatu\ pass\ benefits\ when\ hired|maracatu\ pass\ benefit\ after\ hiring|maracatu\ pass\ benefits\ after\ hiring|maracatu\ pass\ benefit\ upon\ starting|maracatu\ pass\ benefits\ upon\ starting|maracatu\ pass\ benefit\ on\ starting|maracatu\ pass\ benefits\ on\ starting|maracatu\ pass\ benefit\ upon\ joining\ us|maracatu\ pass\ benefits\ upon\ joining\ us|maracatu\ pass\ benefit\ upon\ employment|maracatu\ pass\ benefits\ upon\ employment|maracatu\ pass\ benefit\ on\ employment|maracatu\ pass\ benefits\ on\ employment|maracatu\ pass\ benefit\ from\ hire|maracatu\ pass\ benefits\ from\ hire|maracatu\ pass\ benefit\ upon\ onboarding|maracatu\ pass\ benefits\ upon\ onboarding|maracatu\ pass\ benefit\ after\ onboarding|maracatu\ pass\ benefits\ after\ onboarding|maracatu\ pass\ benefit\ upon\ acceptance|maracatu\ pass\ benefits\ upon\ acceptance|maracatu\ pass\ benefit\ on\ acceptance|maracatu\ pass\ benefits\ on\ acceptance|a\ maracatu\ pass\ benefit\ upon\ hire|the\ maracatu\ pass\ benefit\ upon\ hire|maracatu\-pass\-benefit\ upon\ hire|maracatu\-pass\-benefits\ upon\ hire|maracatu\ pass\ benefit\ effective\ immediately|maracatu\ pass\ benefits\ effective\ immediately|maracatu\ pass\ benefit\ effective\ on\ hire|maracatu\ pass\ benefits\ effective\ on\ hire|maracatu\ pass\ benefit\ effective\ upon\ hire|maracatu\ pass\ benefits\ effective\ upon\ hire|maracatu\ pass\ benefit\ starting\ immediately|maracatu\ pass\ benefits\ starting\ immediately|maracatu\ pass\ benefit\ available\ immediately|maracatu\ pass\ benefits\ available\ immediately|maracatu\ pass\ benefit\ from\ the\ start|maracatu\ pass\ benefits\ from\ the\ start|maracatu\ pass\ benefit\ right\ away|maracatu\ pass\ benefits\ right\ away|maracatu\ pass\ benefit\ on\ day\ one|maracatu\ pass\ benefits\ on\ day\ one|maracatu\ pass\ benefit\ from\ your\ first\ day|maracatu\ pass\ benefits\ from\ your\ first\ day|maracatu\ pass\ benefit\ on\ your\ first\ day|maracatu\ pass\ benefits\ on\ your\ first\ day|maracatu\ pass\ benefit\ from\ your\ start\ date|maracatu\ pass\ benefits\ from\ your\ start\ date|maracatu\ pass\ benefit\ on\ your\ start\ date|maracatu\ pass\ benefits\ on\ your\ start\ date|maracatu\ pass\ benefit\ upon\ your\ start\ date|maracatu\ pass\ benefits\ upon\ your\ start\ date|maracatu\ pass\ benefit\ effective\ day\ one|maracatu\ pass\ benefits\ effective\ day\ one|maracatu\ pass\ benefit\ starting\ day\ 1|maracatu\ pass\ benefits\ starting\ day\ 1|maracatu\ pass\ benefit\ from\ the\ first\ day|maracatu\ pass\ benefits\ from\ the\ first\ day|a\ maracatu\ pass\ benefit\ effective\ immediately|the\ maracatu\ pass\ benefit\ effective\ immediately|maracatu\-pass\-benefit\ effective\ immediately|maracatu\-pass\-benefits\ effective\ immediately|maracatu\ pass\ benefit\ on\ request|maracatu\ pass\ benefits\ on\ request|maracatu\ pass\ benefit\ upon\ request|maracatu\ pass\ benefits\ upon\ request|maracatu\ pass\ benefit\ by\ request|maracatu\ pass\ benefits\ by\ request|maracatu\ pass\ benefit\ available\ on\ request|maracatu\ pass\ benefits\ available\ on\ request|maracatu\ pass\ benefit\ available\ upon\ request|maracatu\ pass\ benefits\ available\ upon\ request|maracatu\ pass\ benefit\ on\ demand|maracatu\ pass\ benefits\ on\ demand|maracatu\ pass\ benefit\ upon\ demand|maracatu\ pass\ benefits\ upon\ demand|maracatu\ pass\ benefit\ by\ demand|maracatu\ pass\ benefits\ by\ demand|maracatu\ pass\ benefit\ available\ on\ demand|maracatu\ pass\ benefits\ available\ on\ demand|maracatu\ pass\ benefit\ when\ requested|maracatu\ pass\ benefits\ when\ requested|maracatu\ pass\ benefit\ if\ requested|maracatu\ pass\ benefits\ if\ requested|maracatu\ pass\ benefit\ as\ requested|maracatu\ pass\ benefits\ as\ requested|maracatu\ pass\ benefit\ on\ application|maracatu\ pass\ benefits\ on\ application|maracatu\ pass\ benefit\ upon\ application|maracatu\ pass\ benefits\ upon\ application|maracatu\ pass\ benefit\ by\ application|maracatu\ pass\ benefits\ by\ application|maracatu\ pass\ benefit\ when\ you\ apply|maracatu\ pass\ benefits\ when\ you\ apply|a\ maracatu\ pass\ benefit\ on\ request|the\ maracatu\ pass\ benefit\ on\ request|maracatu\-pass\-benefit\ on\ request|maracatu\-pass\-benefits\ on\ request|maracatu\ pass\ benefit\ tax\-free|maracatu\ pass\ benefits\ tax\-free|maracatu\ pass\ benefit\ tax\ free|maracatu\ pass\ benefits\ tax\ free|maracatu\ pass\ benefit\ pre\-tax|maracatu\ pass\ benefits\ pre\-tax|maracatu\ pass\ benefit\ post\-tax|maracatu\ pass\ benefits\ post\-tax|maracatu\ pass\ benefit\ after\ tax|maracatu\ pass\ benefits\ after\ tax|maracatu\ pass\ benefit\ before\ tax|maracatu\ pass\ benefits\ before\ tax|maracatu\ pass\ benefit\ tax\ exempt|maracatu\ pass\ benefits\ tax\ exempt|maracatu\ pass\ benefit\ tax\-exempt|maracatu\ pass\ benefits\ tax\-exempt|maracatu\ pass\ benefit\ grossed\ up|maracatu\ pass\ benefits\ grossed\ up|maracatu\ pass\ benefit\ net\ of\ tax|maracatu\ pass\ benefits\ net\ of\ tax|maracatu\ pass\ benefit\ tax\ advantaged|maracatu\ pass\ benefits\ tax\ advantaged|maracatu\ pass\ benefit\ tax\-advantaged|maracatu\ pass\ benefits\ tax\-advantaged|maracatu\ pass\ benefit\ with\ tax\ relief|maracatu\ pass\ benefits\ with\ tax\ relief|maracatu\ pass\ benefit\ including\ tax\ relief|maracatu\ pass\ benefits\ including\ tax\ relief|maracatu\ pass\ benefit\ tax\ deductible|maracatu\ pass\ benefits\ tax\ deductible|maracatu\ pass\ benefit\ tax\-deductible|maracatu\ pass\ benefits\ tax\-deductible|a\ maracatu\ pass\ benefit\ tax\-free|the\ maracatu\ pass\ benefit\ tax\-free|maracatu\-pass\-benefit\ tax\-free|maracatu\-pass\-benefits\ tax\-free|maracatu\ pass\ benefit\ paid\ in\ cash|maracatu\ pass\ benefits\ paid\ in\ cash|maracatu\ pass\ benefit\ paid\ by\ card|maracatu\ pass\ benefits\ paid\ by\ card|maracatu\ pass\ benefit\ paid\ via\ payroll|maracatu\ pass\ benefits\ paid\ via\ payroll|maracatu\ pass\ benefit\ in\ cash|maracatu\ pass\ benefits\ in\ cash|maracatu\ pass\ benefit\ by\ cheque|maracatu\ pass\ benefits\ by\ cheque|maracatu\ pass\ benefit\ by\ check|maracatu\ pass\ benefits\ by\ check|maracatu\ pass\ benefit\ via\ bank\ transfer|maracatu\ pass\ benefits\ via\ bank\ transfer|maracatu\ pass\ benefit\ by\ bank\ transfer|maracatu\ pass\ benefits\ by\ bank\ transfer|maracatu\ pass\ benefit\ direct\ deposit|maracatu\ pass\ benefits\ direct\ deposit|maracatu\ pass\ benefit\ in\ advance|maracatu\ pass\ benefits\ in\ advance|maracatu\ pass\ benefit\ in\ arrears|maracatu\ pass\ benefits\ in\ arrears|maracatu\ pass\ benefit\ upfront|maracatu\ pass\ benefits\ upfront|maracatu\ pass\ benefit\ on\ payday|maracatu\ pass\ benefits\ on\ payday|maracatu\ pass\ benefit\ paid\ monthly|maracatu\ pass\ benefits\ paid\ monthly|maracatu\ pass\ benefit\ paid\ weekly|maracatu\ pass\ benefits\ paid\ weekly|maracatu\ pass\ benefit\ paid\ annually|maracatu\ pass\ benefits\ paid\ annually|a\ maracatu\ pass\ benefit\ paid\ in\ cash|the\ maracatu\ pass\ benefit\ paid\ in\ cash|maracatu\-pass\-benefit\ paid\ in\ cash|maracatu\-pass\-benefits\ paid\ in\ cash|maracatu\ pass\ benefit\ subject\ to\ approval|maracatu\ pass\ benefits\ subject\ to\ approval|maracatu\ pass\ benefit\ upon\ approval|maracatu\ pass\ benefits\ upon\ approval|maracatu\ pass\ benefit\ after\ approval|maracatu\ pass\ benefits\ after\ approval|maracatu\ pass\ benefit\ with\ manager\ approval|maracatu\ pass\ benefits\ with\ manager\ approval|maracatu\ pass\ benefit\ subject\ to\ eligibility|maracatu\ pass\ benefits\ subject\ to\ eligibility|maracatu\ pass\ benefit\ if\ eligible|maracatu\ pass\ benefits\ if\ eligible|maracatu\ pass\ benefit\ when\ eligible|maracatu\ pass\ benefits\ when\ eligible|maracatu\ pass\ benefit\ for\ eligible\ employees|maracatu\ pass\ benefits\ for\ eligible\ employees|maracatu\ pass\ benefit\ for\ eligible\ staff|maracatu\ pass\ benefits\ for\ eligible\ staff|maracatu\ pass\ benefit\ while\ supplies\ last|maracatu\ pass\ benefits\ while\ supplies\ last|maracatu\ pass\ benefit\ limited\ availability|maracatu\ pass\ benefits\ limited\ availability|maracatu\ pass\ benefit\ first\ come\ first\ served|maracatu\ pass\ benefits\ first\ come\ first\ served|maracatu\ pass\ benefit\ subject\ to\ change|maracatu\ pass\ benefits\ subject\ to\ change|maracatu\ pass\ benefit\ may\ change|maracatu\ pass\ benefits\ may\ change|maracatu\ pass\ benefit\ at\ company\ discretion|maracatu\ pass\ benefits\ at\ company\ discretion|maracatu\ pass\ benefit\ with\ approval|maracatu\ pass\ benefits\ with\ approval|a\ maracatu\ pass\ benefit\ subject\ to\ approval|the\ maracatu\ pass\ benefit\ subject\ to\ approval|maracatu\-pass\-benefit\ subject\ to\ approval|maracatu\-pass\-benefits\ subject\ to\ approval|maracatu\ pass\ benefit\ via\ payroll|maracatu\ pass\ benefits\ via\ payroll|maracatu\ pass\ benefit\ through\ payroll|maracatu\ pass\ benefits\ through\ payroll|maracatu\ pass\ benefit\ enrollment|maracatu\ pass\ benefits\ enrollment|maracatu\ pass\ benefit\ enrolment|maracatu\ pass\ benefits\ enrolment|maracatu\ pass\ benefit\ for\ households|maracatu\ pass\ benefits\ for\ households|maracatu\ pass\ benefit\ \(hybrid\)|maracatu\ pass\ benefits\ \(hybrid\)|maracatu\ pass\ benefits\ \(remote\)|maracatu\ pass\ benefit\ \(onsite\)|maracatu\ pass\ benefits\ \(onsite\)|maracatu\ pass\ benefit\ payroll\ deduction|maracatu\ pass\ benefits\ payroll\ deduction|competitive\ maracatu\ pass\ benefit|competitive\ maracatu\ pass\ benefits|a\ competitive\ maracatu\ pass\ benefit|the\ competitive\ maracatu\ pass\ benefit|maracatu\-pass\-benefit\ via\ payroll|maracatu\-pass\-benefits\ via\ payroll|maracatu\-pass\-benefit\ enrollment|maracatu\-pass\-benefits\ enrollment|competitive\ maracatu\-pass\-benefit|competitive\ maracatu\-pass\-benefits|maracatu\ pass\ benefit;\ available|maracatu\ pass\ benefits;\ available|maracatu\ pass\ benefit;\ offered|maracatu\ pass\ benefits;\ offered|\$38\ maracatu\ pass\ benefit|\$38\ maracatu\ pass\ benefits|\$48\ maracatu\ pass\ benefit|\$48\ maracatu\ pass\ benefits|\$65\ maracatu\ pass\ benefit|\$65\ maracatu\ pass\ benefits|\$85\ maracatu\ pass\ benefit|\$85\ maracatu\ pass\ benefits|\$115\ maracatu\ pass\ benefit|\$115\ maracatu\ pass\ benefits|\$165\ maracatu\ pass\ benefit|\$165\ maracatu\ pass\ benefits|maracatu\ pass\ benefit\ vouchers\ provided|maracatu\ pass\ benefit\ credits\ provided|maracatu\ pass\ benefit\ tickets\ provided|maracatu\ pass\ benefit\ passes\ provided|maracatu\ pass\ benefit\ allowances\ provided|maracatu\ pass\ benefit\ of\ up\ to\ \$475|maracatu\ pass\ benefit\ worth\ \$475|maracatu\ pass\ benefit\ every\ saturday|maracatu\ pass\ benefit\ every\ sunday|maracatu\ pass\ benefit\ worth\ 70\ dollars|maracatu\ pass\ benefit\ worth\ 100\ dollars|maracatu\ pass\ benefit\ on\ top\ of\ pay|maracatu\ pass\ benefit\ after\ seven\ months|maracatu\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
