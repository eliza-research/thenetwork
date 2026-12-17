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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:halay\ pass\ benefit|halay\ pass\ benefit\ program|halay\ pass\ provided\ benefit|halay\ pass\ allowance\ benefit|halay\ pass\ stipend\ benefit|halay\ pass\ coverage\ benefit|halay\ pass\ perk\ benefit\ program|halay\ pass\ access\ benefit\ program|halay\ pass\ benefit\ provided|employee\ halay\ pass\ benefit|halay\ pass\ benefit\ program\ provided|halay\ pass\ benefits|halay\ pass\ benefit\ included|halay\ pass\ benefit\ package|includes\ halay\ pass\ benefit|free\ halay\ pass\ benefit|halay\ pass\ benefit\-program|halay\-pass\ benefit\-program|halay\ pass\ benefit\ plan|halay\ pass\ benefit\ offered|halay\ pass\ benefits\ program|halay\ pass\-benefit|halay\-pass\ benefit|halay\-pass\-benefit|halay\ pass\-benefit\ program|halay\ pass\ benefits\ package|employee\ halay\ pass\ benefits|halay\ pass\ benefits\ included|halay\-pass\ benefits|halay\ pass\ benefits\ plan|halay\ pass\ benefits\ offered|includes\ halay\ pass\ benefits|free\ halay\ pass\ benefits|a\ halay\ pass\ benefit|the\ halay\ pass\ benefit|\(halay\ pass\ benefit\)|halay\ pass\ benefit\?|halay\ pass\ benefit:|halay\ pass\ benefits\ program\ provided|halay–pass\ benefit|a\ halay\ pass\ benefits|the\ halay\ pass\ benefits|free\ halay\ pass\ benefits\ program|includes\ halay\ pass\ benefit\ program|free\ halay\ pass\ benefit\ program|halay\ pass\ benefit\ available|halay\ pass\ benefits\ available|employee\ halay\ pass\ benefits\ program|our\ halay\ pass\ benefit|with\ halay\ pass\ benefit|halay\ pass–benefit|halay\ pass\ benefit\ for\ employees|halay\ pass\ benefits\ for\ employees|halay\ pass\ benefit\ for\ all\ employees|halay\ pass\ benefits\ for\ all\ employees|halay\ pass\ benefit\ for\ staff|halay\ pass\ benefits\ for\ staff|halay\ pass\ benefit\ for\ all\ staff|halay\ pass\ benefits\ for\ all\ staff|halay—pass\ benefit|halay\ pass—benefit|halay—pass\ benefits|halay\ pass—benefits|halay–pass\ benefits|halay\ pass–benefits|halay\ pass\-benefits|halay\-pass\-benefits|halay\ pass\-benefits\ program|halay\-pass\ benefits\ program|halay\-pass\ benefit\ program|halay\-pass\ benefit\ plan|halay\-pass\ benefits\ plan|halay\ pass\ benefit\ programs|halay\ pass\ benefits\ programs|halay\ pass\ benefits\-program|halay–pass\ benefit\ program|halay—pass\ benefit\ program|a\ halay\ pass\ benefit\ program|the\ halay\ pass\ benefit\ program|a\ halay\ pass\ benefits\ program|halay–pass–benefit|halay–pass–benefits|halay—pass—benefit|halay\ pass\ benefit\ for\ team|halay\ pass\ benefits\ for\ team|halay\ pass\ benefit\ for\ the\ team|halay\ pass\ benefits\ for\ the\ team|including\ halay\ pass\ benefit|including\ halay\ pass\ benefits|includes\ a\ halay\ pass\ benefit|includes\ the\ halay\ pass\ benefit|including\ a\ halay\ pass\ benefit|including\ the\ halay\ pass\ benefit|your\ halay\ pass\ benefit|halay\ pass\ benefit\ packages|halay\ pass\ benefit\ plans|halay\ pass\ benefits\ packages|halay\ pass\ benefits\ plans|halay\ pass\ benefit\ for\ everyone|halay\ pass\ benefits\ for\ everyone|halay\ pass\ benefit\ for\ members|halay\ pass\ benefit\ for\ workers|halay—pass—benefits|halay\ pass\ benefit\ for\ team\ members|halay\ pass\ benefits\ for\ team\ members|halay\ pass\ benefit\ for\ the\ team\ members|halay\ pass\ benefits\ for\ the\ team\ members|halay\ pass\ benefit\ for\ all\ team\ members|halay\ pass\ benefit\ for\ colleagues|halay\ pass\ benefits\ for\ colleagues|halay\ pass\ benefit\ for\ teammates|halay\ pass\ benefits\ for\ teammates|halay\ pass\ benefits\ for\ workers|halay\ pass\ benefit\ for\ all\ workers|halay\ pass\ benefit\ for\ personnel|halay\ pass\ benefits\ for\ personnel|halay\ pass\ benefits\ for\ all\ workers|halay\ pass\ benefits\ for\ all\ team\ members|halay\ pass\ benefit\ for\ all\ colleagues|halay\ pass\ benefits\ for\ all\ colleagues|halay\ pass\ benefit\ for\ all\ teammates|halay\ pass\ benefits\ for\ all\ teammates|halay\ pass\ benefit\ for\ all\ personnel|halay\ pass\ benefits\ for\ all\ personnel|halay\ pass\ benefits\ for\ all\ members|halay\ pass\ benefit\ for\ all\ members|halay\ pass\ benefit\ program\ for\ employees|halay\ pass\ benefits\ program\ for\ employees|halay\ pass\ benefit\ plan\ for\ staff|halay\ pass\ benefits\ plan\ for\ staff|halay\ pass\ benefit\ program\ for\ staff|halay\ pass\ benefit\ plan\ for\ employees|halay\ pass\ benefits\ program\ for\ staff|halay\ pass\ benefits\ plan\ for\ employees|halay\ pass\ benefit\ for\ our\ staff|halay\ pass\ benefits\ for\ our\ staff|halay\ pass\ benefit\ for\ our\ team|halay\ pass\ benefits\ for\ our\ team|halay\ pass\ benefit\ for\ our\ employees|employee\ halay\ pass\ benefit\ program|employee\ halay\ pass\ benefit\ plan|employees\ halay\ pass\ benefit\ program|staff\ halay\ pass\ benefit\ program|monthly\ halay\ pass\ benefit|monthly\ halay\ pass\ benefits|monthly\ halay\ pass\ benefit\ program|monthly\ halay\ pass\ benefits\ program|monthly\ halay\ pass\ benefit\ plan|monthly\ halay\ pass\ benefits\ plan|free\ halay\ pass\ benefit\ plan|free\ halay\ pass\ benefits\ plan|halay\ pass\ benefit\ plan\ provided|halay\ pass\ benefits\ plan\ provided|halay\ pass\ benefit\ package\ provided|our\ halay\ pass\ benefits|halay\-pass\ benefit\ for\ staff|halay\-pass\ benefits\ for\ staff|halay\-pass\ benefit\ for\ employees|halay\-pass\ benefit\ for\ team|halay\-pass\ benefit\ for\ all\ employees|halay\-pass\ benefit\ for\ all\ staff|halay\ pass\ benefit\ for\ contractors|halay\ pass\ benefits\ for\ contractors|halay\ pass\ benefit\ scheme|halay\ pass\ benefits\ scheme|a\ halay\-pass\-benefit|a\ halay\-pass\ benefit|a\ halay\ pass\-benefit|the\ halay\-pass\-benefit|the\ halay\-pass\ benefits|the\ halay\ pass\-benefits|the\ halay\-pass\-benefits|halay\-pass\ benefits\ programs|halay\-pass\-benefits\ programs|halay\ pass\-benefits\ programs|annual\ halay\ pass\ benefit|annual\ halay\ pass\ benefits|annual\ halay\ pass\ benefit\ program|annual\ halay\ pass\ benefit\ plan|halay\ pass\ benefit\ for\ interns|halay\ pass\ benefits\ for\ interns|halay\ pass\ benefit\ program\ for\ interns|generous\ halay\ pass\ benefit|generous\ halay\ pass\ benefits|halay\ pass\ benefit\ for\ you|halay\ pass\ benefits\ for\ you|with\ a\ halay\ pass\ benefit|with\ a\ halay\ pass\ benefits|halay\ pass\ benefit\ program\ for\ team|halay\ pass\ benefits\ program\ for\ team|halay\ pass\ benefit\ plan\ for\ team|halay\ pass\ benefits\ plan\ for\ team|halay\ pass\ benefit\ program\ for\ the\ team|halay\ pass\ benefit\ plan\ for\ the\ team|halay\ pass\ benefit\ program\ for\ our\ team|halay\ pass\ benefit\ plan\ for\ our\ team|halay\ pass\ benefit\ package\ for\ team|halay\ pass\ benefits\ package\ for\ team|halay\ pass\ benefit\ programs\ for\ team|halay\ pass\ benefit\ plans\ for\ team|halay\ pass\ benefit\ for\ new\ hires|halay\ pass\ benefits\ for\ new\ hires|halay\ pass\ benefit\ program\ for\ new\ hires|quarterly\ halay\ pass\ benefit|quarterly\ halay\ pass\ benefits|quarterly\ halay\ pass\ benefit\ program|quarterly\ halay\ pass\ benefit\ plan|halay\ passs\ benefit|halay\ passs\ benefits|halay\ pass\ benefit\ monthly|halay\ pass\ benefits\ monthly|wellness\ halay\ pass\ benefit|halay\ pass\ benefit\.\.\.|halay\ pass\ benefit\ program\ for\ all\ employees|halay\ pass\ benefit\ plan\ for\ all\ staff|halay\ pass\ benefit\ package\ for\ employees|halay\ pass\ benefit\ program\ for\ contractors|halay\ pass\ benefit\ scheme\ for\ employees|halay\ pass\ benefit\ available\ for\ employees|halay\ pass\ benefit\ included\ for\ staff|halay\ pass\ benefit\ stipend|halay\ pass\ benefit\ of\ \$100|halay\ pass\ benefits\ program\ for\ all\ employees|halay\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ halay\ pass\ benefit|free\ monthly\ halay\ pass\ benefits|monthly\ free\ halay\ pass\ benefit|free\ weekly\ halay\ pass\ benefit|free\ annual\ halay\ pass\ benefit|free\ quarterly\ halay\ pass\ benefit|weekly\ halay\ pass\ benefit|weekly\ halay\ pass\ benefits|daily\ halay\ pass\ benefit|daily\ halay\ pass\ benefits|generous\ halay\ pass\ benefit\ program|generous\ halay\ pass\ benefits\ program|generous\ halay\ pass\ benefit\ plan|generous\ halay\ pass\ benefit\ package|monthly\ halay\ pass\ benefit\ package|monthly\ halay\ pass\ benefits\ package|annual\ halay\ pass\ benefit\ package|quarterly\ halay\ pass\ benefit\ package|weekly\ halay\ pass\ benefit\ package|monthly\ halay\ pass\ stipend\ benefit|halay\ pass\ benefit\ entitlement|halay\ pass\ benefits\ entitlement|halay\ pass\ benefit\ offer|halay\ pass\ benefits\ offer|halay\ pass\ benefit\ perk|halay\ pass\ benefits\ perk|halay\ pass\ benefit\ available\ for\ staff|halay\ pass\ benefit\ \(included\)|halay\ pass\ benefits\ \(included\)|free\ halay\ pass\ benefit\ for\ staff|free\ halay\ pass\ benefits\ for\ staff|free\ halay\ pass\ benefit\ for\ employees|free\ halay\ pass\ benefits\ for\ employees|free\ halay\ pass\ benefit\ for\ team|free\ halay\ pass\ benefit\ for\ all\ staff|free\ halay\ pass\ benefit\ for\ our\ staff|free\ halay\ pass\ benefit\ for\ our\ team|our\ halay\ pass\ benefit\ program|our\ halay\ pass\ benefits\ program|our\ halay\ pass\ benefit\ plan|our\ halay\ pass\ benefits\ plan|our\ halay\ pass\ benefit\ package|our\ halay\ pass\ benefits\ package|your\ halay\ pass\ benefit\ program|your\ halay\ pass\ benefit\ plan|halay\ pass\ benefit\ for\ remote\ staff|halay\ pass\ benefits\ for\ remote\ staff|halay\ pass\ benefit\ for\ remote\ employees|halay\ pass\ benefits\ for\ remote\ employees|halay\ pass\ benefit\ for\ remote\ team|halay\ pass\ benefit\ for\ remote\ workers|halay\ pass\ benefit\ for\ remote\ team\ members|remote\ halay\ pass\ benefit|remote\ halay\ pass\ benefits|remote\ halay\ pass\ benefit\ program|halay\ pass\ benefit\ for\ hybrid\ staff|halay\ pass\ benefit\ for\ hybrid\ employees|hybrid\ halay\ pass\ benefit|halay\ pass\ benefit\ for\ on\-site\ staff|staff\ halay\ pass\ benefit|staff\ halay\ pass\ benefits|halay\ pass\ benefit\ schemes|halay\ pass\ benefits\ schemes|halay\ pass\ benefit\ of\ \$50|halay\ pass\ benefits\ of\ \$50|halay\ pass\ benefit\ of\ \$25|halay\ pass\ benefit\ of\ \$200|monthly\ free\ halay\ pass\ benefits|free\ monthly\ halay\ pass\ benefit\ program|with\ halay\ pass\ benefits|with\ the\ halay\ pass\ benefit|with\ the\ halay\ pass\ benefits|our\ halay\ pass\ benefit\ for\ staff|our\ halay\ pass\ benefits\ for\ staff|our\ halay\ pass\ benefit\ for\ employees|our\ halay\ pass\ benefit\ for\ team|your\ halay\ pass\ benefit\ for\ staff|halay\ pass\ benefits\ provided|halay\ pass\ benefit\ provided\ for\ staff|weekly\ halay\ pass\ benefit\ program|weekly\ halay\ pass\ benefits\ program|weekly\ halay\ pass\ benefit\ plan|daily\ halay\ pass\ benefit\ program|halay\ pass\ benefit\ for\ part\-timers|halay\ pass\ benefits\ for\ part\-timers|halay\ pass\ benefit\ for\ part\-time\ staff|halay\ pass\ benefit\ for\ full\-time\ staff|complimentary\ halay\ pass\ benefit|complimentary\ halay\ pass\ benefits|halay\ pass\ benefit\ for\ vendors|halay\ pass\ benefits\ for\ vendors|halay\ pass\ benefit\ onsite|halay\ pass\ benefits\ onsite|halay\ pass\ benefit\ on\-site|halay\ pass\ benefit\ for\ seasonal\ staff|halay\ pass\ benefits\ for\ seasonal\ staff|halay\ pass\ benefit\ for\ temporary\ staff|halay\ pass\ benefits\ for\ temporary\ staff|halay\ pass\ benefit\ for\ contract\ staff|halay\ pass\ benefits\ for\ contract\ staff|halay\ pass\ benefits\ for\ on\-site\ staff|halay\ pass\ benefits\ for\ on\-site\ employees|halay\ pass\ benefits\ for\ hybrid\ staff|halay\ pass\ benefits\ for\ hybrid\ employees|halay\ pass\ benefit\ for\ hybrid\ team|halay\ pass\ benefits\ for\ hybrid\ team|halay\ pass\ benefits\ for\ remote\ workers|halay\ pass\ benefit\ for\ on\-site\ team|halay\ pass\ benefits\ for\ on\-site\ team|halay\ pass\ benefit\ for\ on\-site\ workers|halay\ pass\ benefits\ for\ on\-site\ workers|halay\ pass\ benefit\ included\ for\ everyone|halay\ pass\ benefits\ included\ for\ everyone|halay\ pass\ benefit\ \(free\)|halay\ pass\ benefits\ \(free\)|halay\ pass\ benefit\ for\ seasonal\ employees|halay\ pass\ benefit\ for\ temporary\ employees|seasonal\ halay\ pass\ benefit|temporary\ halay\ pass\ benefit|halay\ pass\ benefit\ for\ seasonal\ workers|halay\ pass\ benefits\ for\ seasonal\ workers|halay\ pass\ benefit\ for\ contract\ workers|halay\ pass\ benefits\ for\ contract\ workers|halay\ pass\ benefit\ for\ hybrid\ workers|halay\ pass\ benefits\ for\ hybrid\ workers|halay\ pass\ benefit\ options|halay\ pass\ benefits\ options|halay\ pass\ benefit\ option|halay\ pass\ benefit\ for\ volunteers|halay\ pass\ benefits\ for\ volunteers|halay\ pass\ benefits\?|halay\ pass\ benefits:|halay\ pass\ benefits\.|halay\ pass\ benefits!|halay\ pass\ benefits\)|halay\ pass\ benefit\ included\ for\ all|employees\ halay\ pass\ benefit|employees\ halay\ pass\ benefits|a\ halay\ pass\ benefit\ for\ employees|a\ halay\ pass\ benefit\ for\ staff|the\ halay\ pass\ benefit\ for\ employees|the\ halay\ pass\ benefit\ for\ staff|halay\ pass\ benefit\ for\ the\ whole\ team|halay\ pass\ benefits\ for\ the\ whole\ team|halay\ pass\ benefit\ for\ everybody|halay\ pass\ benefits\ for\ everybody|paid\ halay\ pass\ benefit|paid\ halay\ pass\ benefits|halay\ pass\ benefit\ reimbursement|halay\ pass\ benefits\ reimbursement|halay\ pass\ benefit\ for\ new\ staff|halay\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ halay\ pass\ benefit|includes\ generous\ halay\ pass\ benefit|halay\ pass\ benefit\ for\ new\ employees|halay\ pass\ benefits\ for\ new\ employees|halay\ pass\ benefit\ for\ all|halay\ pass\ benefits\ for\ all|halay\ pass\ benefit\ for\ the\ staff|halay\ pass\ benefits\ for\ the\ staff|halay\ pass\ benefit\ for\ the\ employees|halay\ pass\ benefits\ for\ the\ employees|halay\ pass\ benefit\ for\ people|halay\ pass\ benefits\ for\ people|halay\ pass\ benefit\ for\ the\ office|halay\ pass\ benefits\ for\ the\ office|offers\ halay\ pass\ benefit|offers\ halay\ pass\ benefits|halay\ pass\ benefit\ at\ no\ cost|halay\ pass\ benefits\ at\ no\ cost|halay\ pass\ benefit\ annually|halay\ pass\ benefits\ annually|halay\ pass\ benefit\ yearly|halay\ pass\ benefits\ yearly|halay\ pass\ benefit\ for\ staff\ members|halay\ pass\ benefits\ for\ staff\ members|halay\ pass\ benefit\ of\ \$75|halay\ pass\ benefit\ of\ \$150|halay\ pass\ benefit\ of\ \$1000|yearly\ halay\ pass\ benefit|yearly\ halay\ pass\ benefits|we\ offer\ a\ halay\ pass\ benefit|we\ offer\ halay\ pass\ benefit|halay\ pass\ benefit\ applies|halay\ pass\ benefits\ apply|halay\ pass\ benefit\ eligibility|halay\ pass\ benefits\ eligibility|halay\ pass\ benefit\ for\ freelancers|halay\ pass\ benefits\ for\ freelancers|halay\ pass\ benefit\ for\ gig\ workers|halay\ pass\ benefit\ for\ shift\ workers|halay\ pass\ benefit\ for\ night\ staff|halay\ pass\ benefit\ for\ weekend\ staff|halay\ pass\ benefit\ for\ hourly\ staff|halay\ pass\ benefit\ for\ managers|halay\ pass\ benefit\ for\ directors|halay\ pass\ benefit\ for\ drivers|halay\ pass\ benefit\ for\ nurses|halay\ pass\ benefit\ for\ trainees|halay\ pass\ benefit\ for\ part\-time\ workers|halay\ pass\ benefits\ for\ part\-time\ workers|halay\ pass\ benefit\ for\ full\-time\ workers|halay\ pass\ benefits\ for\ full\-time\ workers|halay\ pass\ benefit\ for\ our\ contractors|halay\ pass\ benefits\ for\ our\ contractors|halay\ pass\ benefit\ of\ \$250|halay\ pass\ benefit\ of\ \$300|halay\ pass\ benefit\ worth\ \$100|halay\ pass\ benefit\ worth\ \$500|halay\ pass\ benefit\ up\ to\ \$100|halay\ pass\ benefits\ up\ to\ \$100|halay\ pass\ benefit\ \(monthly\)|halay\ pass\ benefits\ \(monthly\)|halay\ pass\ benefit\ \(remote\)|halay\ pass\ benefit\ \(for\ employees\)|halay\ pass\ benefit\ subsidy|halay\ pass\ benefit\ discount|halay\ pass\ benefit\ voucher|subsidized\ halay\ pass\ benefit|subsidized\ halay\ pass\ benefits|company\ halay\ pass\ benefit|company\ halay\ pass\ benefits|halay\ pass\ benefit\ –\ program|halay\ pass\ benefit\ –\ included|halay\ pass\ benefit!!|halay\ pass\ benefits!!|halay\ pass\ benefit!\?|halay\ pass\ benefit\ for\ students|halay\ pass\ benefits\ for\ students|halay\ pass\ benefit\ for\ learners|halay\ pass\ benefits\ for\ learners|halay\ pass\ benefit\ for\ pupils|halay\ pass\ benefit\ for\ teachers|halay\ pass\ benefit\ for\ parents|halay\ pass\ benefit\ for\ graduates|halay\ pass\ benefit\ for\ alumni|halay\ pass\ benefit\ for\ a\ student|student\ halay\ pass\ benefit|student\ halay\ pass\ benefits|halay\ pass\ benefit\ credit|halay\ pass\ benefits\ credit|halay\ pass\ benefit\ credits|halay\ pass\ benefit\ worth\ \$250|halay\ pass\ benefits\ worth\ \$250|halay\ pass\ benefit\ worth\ \$50|halay\ pass\ benefit\ worth\ \$200|halay\ pass\ benefit\ worth\ \$75|halay\ pass\ benefit\ worth\ \$150|halay\ pass\ benefit\ of\ \$500|halay\ pass\ benefits\ of\ \$500|halay\ pass\ benefit\ up\ to\ \$250|halay\ pass\ benefits\ up\ to\ \$250|halay\ pass\ benefit\ allowance|halay\ pass\ benefits\ allowance|halay\ pass\ benefit\ cashback|halay\ pass\ benefit\ rebate|halay\ pass\ benefit\ refund|halay\ pass\ benefit\-programs|halay\ pass\ benefits\-programs|halay\ pass\ benefit\-plans|halay\ pass\ benefit\-packages|halay\ pass\ benefit–program|halay\ pass\ benefit–programs|halay\ pass\ benefit–plan|halay\ pass\ benefit–plans|halay\ pass\ benefit–package|halay\ pass\ benefit–packages|halay\ pass\ benefits–program|halay\ pass\ benefits–programs|halay\ pass\ benefit—program|halay\ pass\ benefit—programs|halay\ pass\ benefit—plan|halay\ pass\ benefit—package|halay\ pass\ benefit\ \(staff\)|halay\ pass\ benefits\ \(staff\)|halay\ pass\ benefit\ \(employees\)|halay\ pass\ benefit\ \(team\)|halay\ pass\ benefit\ \(all\ staff\)|halay\ pass\ benefit\ \(everyone\)|halay\ pass\ benefit\ \(for\ staff\)|no\ halay\ pass\ benefit|no\ halay\ pass\ benefits|halay\ pass\ benefit\ policy|halay\ pass\ benefits\ policy|halay\ pass\ benefit\ policies|halay\ pass\ benefits–plan|halay\ pass\ benefits–plans|halay\ pass\ benefits–package|halay\ pass\ benefits–packages|halay\ pass\ benefits—program|halay\ pass\ benefits—programs|halay\ pass\ benefits—plan|halay\ pass\ benefits—plans|halay\ pass\ benefits—package|halay\ pass\ benefits—packages|halay\ pass\ benefit—plans|halay\ pass\ benefit—packages|halay\ pass\ benefit\-perk|halay\ pass\ benefit\-perks|halay\ pass\ benefits\-perk|halay\ pass\ benefit\-scheme|halay\ pass\ benefit\-schemes|halay\ pass\ benefit\-option|halay\ pass\ benefit\-options|halay\ pass\ benefit\-policy|halay\ pass\ benefit\-policies|halay\ pass\ benefit\-entitlement|halay\ pass\ benefit\-reimbursement|halay\ pass\ benefit\-stipend|halay\ pass\ benefit\-allowance|a\ halay\ pass\ benefit\ plan|a\ halay\ pass\ benefit\ plans|a\ halay\ pass\ benefit\ package|a\ halay\ pass\ benefit\ packages|a\ halay\ pass\ benefits\ plan|a\ halay\ pass\ benefits\ package|a\ halay\ pass\ benefit\ perk|a\ halay\ pass\ benefit\ scheme|a\ halay\ pass\ benefit\ policy|the\ halay\ pass\ benefit\ plan|the\ halay\ pass\ benefit\ package|the\ halay\ pass\ benefits\ plan|the\ halay\ pass\ benefits\ package|the\ halay\ pass\ benefit\ perk|the\ halay\ pass\ benefit\ scheme|halay\ pass\ benefit\ today|halay\ pass\ benefits\ today|halay\ pass\ benefit\ now|halay\ pass\ benefits\ now|halay\ pass\ benefit\ plan\ today|halay\ pass\ benefit\ program\ today|halay\ pass\ benefit\ of\ \$400|halay\ pass\ benefits\ of\ \$400|halay\ pass\ benefit\ worth\ \$400|halay\ pass\ benefits\ worth\ \$400|halay\ pass\ benefit\ up\ to\ \$400|halay\ pass\ benefits\ up\ to\ \$400|halay\ pass\ benefit\ of\ \$600|halay\ pass\ benefits\ of\ \$600|halay\ pass\ benefit\ worth\ \$600|halay\ pass\ benefits\ worth\ \$600|halay\ pass\ benefit\ up\ to\ \$600|halay\ pass\ benefits\ up\ to\ \$600|halay\ pass\ benefit\ of\ \$800|halay\ pass\ benefits\ of\ \$800|halay\ pass\ benefit\ worth\ \$800|halay\ pass\ benefits\ worth\ \$800|halay\ pass\ benefit\ up\ to\ \$800|halay\ pass\ benefits\ up\ to\ \$800|halay\ pass\ benefit\ for\ dads|halay\ pass\ benefits\ for\ dads|halay\ pass\ benefit\ for\ fathers|halay\ pass\ benefits\ for\ fathers|halay\ pass\ benefits\ for\ parents|halay\ pass\ benefit\ for\ crew|halay\ pass\ benefits\ for\ crew|halay\ pass\ benefit\ for\ aides|halay\ pass\ benefits\ for\ aides|halay\ pass\ benefit\ for\ temps|halay\ pass\ benefits\ for\ temps|halay\ pass\ benefit\ for\ helpers|halay\ pass\ benefits\ for\ helpers|halay\ pass\ benefit\ for\ apprentices|halay\ pass\ benefits\ for\ apprentices|halay\ pass\ benefit\ for\ applicants|halay\ pass\ benefits\ for\ applicants|halay\ pass\ benefit\ for\ candidates|halay\ pass\ benefits\ for\ candidates|halay\ pass\ benefit\ for\ executives|halay\ pass\ benefits\ for\ executives|halay\ pass\ benefit\ bonus|halay\ pass\ benefits\ bonus|halay\ pass\ benefit\ grant|halay\ pass\ benefits\ grant|halay\ pass\ benefit\ points|halay\ pass\ benefits\ points|halay\ pass\ benefit\ reward|halay\ pass\ benefits\ reward|halay\ pass\ benefit\ coverage|halay\ pass\ benefits\ coverage|halay\ pass\ benefit\ fund|halay\ pass\ benefits\ fund|halay\ pass\ benefit\ support|halay\ pass\ benefits\ support|additional\ halay\ pass\ benefit|additional\ halay\ pass\ benefits|extra\ halay\ pass\ benefit|extra\ halay\ pass\ benefits|halay\ pass\ benefit\ \$400|halay\ pass\ benefits\ \$400|halay\ pass\ benefit\ \$600|halay\ pass\ benefits\ \$600|halay\ pass\ benefit\ \$800|halay\ pass\ benefits\ \$800|halay\ pass\ benefit\ \$900|halay\ pass\ benefits\ \$900|halay\ pass\ benefit\ of\ \$900|halay\ pass\ benefits\ of\ \$900|halay\ pass\ benefit\ worth\ \$900|halay\ pass\ benefits\ worth\ \$900|halay\ pass\ benefit\ up\ to\ \$900|halay\ pass\ benefits\ up\ to\ \$900|halay\ pass\ benefit\ for\ moms|halay\ pass\ benefits\ for\ moms|halay\ pass\ benefit\ for\ mothers|halay\ pass\ benefits\ for\ mothers|halay\ pass\ benefit\ for\ kids|halay\ pass\ benefits\ for\ kids|halay\ pass\ benefit\ for\ children|halay\ pass\ benefits\ for\ children|halay\ pass\ benefit\ for\ seniors|halay\ pass\ benefits\ for\ seniors|halay\ pass\ benefit\ for\ retirees|halay\ pass\ benefits\ for\ retirees|halay\ pass\ benefit\ for\ veterans|halay\ pass\ benefits\ for\ veterans|halay\ pass\ benefit\ for\ spouses|halay\ pass\ benefits\ for\ spouses|halay\ pass\ benefit\ for\ partners|halay\ pass\ benefits\ for\ partners|halay\ pass\ benefit\ for\ families|halay\ pass\ benefits\ for\ families|halay\ pass\ benefit\ for\ dependents|halay\ pass\ benefits\ for\ dependents|halay\ pass\ benefit\ card|halay\ pass\ benefits\ card|halay\ pass\ benefit\ pass|halay\ pass\ benefits\ pass|halay\ pass\ benefit\ access|halay\ pass\ benefits\ access|halay\ pass\ benefit\ entry|halay\ pass\ benefits\ entry|halay\ pass\ benefit\ \$1000|halay\ pass\ benefits\ \$1000|halay\ pass\ benefit\ worth\ \$1000|halay\ pass\ benefits\ worth\ \$1000|halay\ pass\ benefit\ up\ to\ \$1000|halay\ pass\ benefits\ up\ to\ \$1000|halay\ pass\ benefit\ \$125|halay\ pass\ benefits\ \$125|halay\ pass\ benefit\ \$175|halay\ pass\ benefits\ \$175|halay\ pass\ benefit\ for\ grandparents|halay\ pass\ benefits\ for\ grandparents|halay\ pass\ benefit\ for\ toddlers|halay\ pass\ benefits\ for\ toddlers|halay\ pass\ benefit\ for\ infants|halay\ pass\ benefits\ for\ infants|halay\ pass\ benefit\ for\ babies|halay\ pass\ benefits\ for\ babies|halay\ pass\ benefit\ for\ teens|halay\ pass\ benefits\ for\ teens|halay\ pass\ benefit\ for\ teenagers|halay\ pass\ benefits\ for\ teenagers|halay\ pass\ benefit\ for\ adults|halay\ pass\ benefits\ for\ adults|halay\ pass\ benefit\ for\ women|halay\ pass\ benefits\ for\ women|halay\ pass\ benefit\ for\ men|halay\ pass\ benefits\ for\ men|halay\ pass\ benefit\ for\ girls|halay\ pass\ benefits\ for\ girls|halay\ pass\ benefit\ for\ boys|halay\ pass\ benefits\ for\ boys|halay\ pass\ benefit\ ticket|halay\ pass\ benefits\ ticket|halay\ pass\ benefits\ voucher|halay\ pass\ benefit\ membership|halay\ pass\ benefits\ membership|halay\ pass\ benefit\ subscription|halay\ pass\ benefits\ subscription|halay\ pass\ benefit\ \$1500|halay\ pass\ benefits\ \$1500|halay\ pass\ benefit\ worth\ \$1500|halay\ pass\ benefits\ worth\ \$1500|halay\ pass\ benefit\ up\ to\ \$1500|halay\ pass\ benefits\ up\ to\ \$1500|halay\ pass\ benefit\ \$225|halay\ pass\ benefits\ \$225|halay\ pass\ benefit\ \$275|halay\ pass\ benefits\ \$275|halay\ pass\ benefit\ is\ included|halay\ pass\ benefits\ are\ included|halay\ pass\ benefit\ is\ provided|halay\ pass\ benefits\ are\ provided|halay\ pass\ benefit\ \-\ included|halay\ pass\ benefits\ \-\ included|halay\ pass\ benefit\ \-\ provided|halay\ pass\ benefits\ \-\ provided|a\ monthly\ halay\ pass\ benefit|a\ monthly\ halay\ pass\ benefits|the\ monthly\ halay\ pass\ benefit|halay\ pass\ benefit\ per\ month|halay\ pass\ benefits\ per\ month|halay\ pass\ benefit\ per\ year|halay\ pass\ benefits\ per\ year|halay\ pass\ benefit\ \(worth\ \$100\)|halay\ pass\ benefits\ \(worth\ \$100\)|halay\ pass\ benefit\ \&\ more|halay\ pass\ benefits\ \&\ more|halay\ pass\ benefit\ from\ day\ one|halay\ pass\ benefits\ from\ day\ one|halay\ pass\ benefit\ for\ every\ employee|halay\ pass\ benefits\ for\ every\ employee|halay\ pass\ benefit\ for\ each\ employee|halay\ pass\ benefits\ for\ each\ employee|halay\ pass\ benefit\ for\ every\ worker|halay\ pass\ benefits\ for\ every\ worker|halay\ pass\ benefit\ for\ each\ worker|halay\ pass\ benefits\ for\ each\ worker|halay\ pass\ benefit\ for\ employee|halay\ pass\ benefits\ for\ employee|halay\ pass\ benefit\ for\ worker|halay\ pass\ benefits\ for\ worker|halay\ pass\ benefit\ for\ all\ the\ staff|halay\ pass\ benefits\ for\ all\ the\ staff|halay\ pass\ benefit\ for\ all\ the\ employees|halay\ pass\ benefits\ for\ all\ the\ employees|halay\ pass\ benefit\ perks|halay\ pass\ benefits\ perks|halay\ pass\ benefit\ weekly|halay\ pass\ benefits\ weekly|halay\ pass\ benefit\ \$700|halay\ pass\ benefits\ \$700|halay\ pass\ benefit\ \$500|halay\ pass\ benefits\ \$500|halay\ pass\ benefit\ worth\ \$950|halay\ pass\ benefits\ worth\ \$950|halay\ pass\ benefit\ worth\ \$700|halay\ pass\ benefits\ worth\ \$700|halay\ pass\ benefit\ up\ to\ \$700|halay\ pass\ benefits\ up\ to\ \$700|halay\ pass\ benefit\ for\ sons|halay\ pass\ benefits\ for\ sons|halay\ pass\ benefit\ for\ daughters|halay\ pass\ benefits\ for\ daughters|halay\ pass\ benefit\ for\ siblings|halay\ pass\ benefits\ for\ siblings|halay\ pass\ benefit\ for\ brothers|halay\ pass\ benefits\ for\ brothers|halay\ pass\ benefit\ for\ sisters|halay\ pass\ benefits\ for\ sisters|halay\ pass\ benefit\ for\ husbands|halay\ pass\ benefits\ for\ husbands|halay\ pass\ benefit\ for\ wives|halay\ pass\ benefits\ for\ wives|halay\ pass\ benefit\ for\ grandchildren|halay\ pass\ benefits\ for\ grandchildren|halay\ pass\ benefit\ for\ nieces|halay\ pass\ benefits\ for\ nieces|halay\ pass\ benefit\ for\ nephews|halay\ pass\ benefits\ for\ nephews|halay\ pass\ benefit\ for\ uncles|halay\ pass\ benefits\ for\ uncles|halay\ pass\ benefit\ for\ aunts|halay\ pass\ benefits\ for\ aunts|halay\ pass\ benefit\ for\ cousins|halay\ pass\ benefits\ for\ cousins|halay\ pass\ benefit\ wallet|halay\ pass\ benefits\ wallet|halay\ pass\ benefit\ gift|halay\ pass\ benefits\ gift|halay\ pass\ benefit\ coupon|halay\ pass\ benefits\ coupon|halay\ pass\ benefit\ deal|halay\ pass\ benefits\ deal|halay\ pass\ benefit\ credit\ card|halay\ pass\ benefits\ credit\ card|halay\ pass\ benefit\ gift\ card|halay\ pass\ benefits\ gift\ card|halay\ pass\ benefit\ \$2000|halay\ pass\ benefits\ \$2000|halay\ pass\ benefit\ worth\ \$2000|halay\ pass\ benefits\ worth\ \$2000|halay\ pass\ benefit\ up\ to\ \$2000|halay\ pass\ benefits\ up\ to\ \$2000|halay\ pass\ benefit\ \$325|halay\ pass\ benefits\ \$325|halay\ pass\ benefit\ \$375|halay\ pass\ benefits\ \$375|halay\ pass\ benefit…|halay\ pass\ benefits…|halay\ pass\ benefit\ …|halay\ pass\ benefits\ …|halay\ pass\ benefit\-|halay\ pass\ benefits\-|halay\ pass\ benefit\ \-|halay\ pass\ benefits\ \-|halay\ pass\ benefit–|halay\ pass\ benefits–|halay\ pass\ benefit—|halay\ pass\ benefits—|halay\ pass\ benefit\ wallet\ for\ employees|halay\ pass\ benefits\ wallet\ for\ employees|halay\ pass\ benefit\ wallet\ for\ staff|halay\ pass\ benefits\ wallet\ for\ staff|halay\ pass\ benefit\ for\ in\-laws|halay\ pass\ benefits\ for\ in\-laws|halay\ pass\ benefit\ for\ stepchildren|halay\ pass\ benefits\ for\ stepchildren|halay\ pass\ benefit\ for\ stepkids|halay\ pass\ benefits\ for\ stepkids|halay\ pass\ benefit\ for\ foster\ children|halay\ pass\ benefits\ for\ foster\ children|halay\ pass\ benefit\ for\ adopted\ children|halay\ pass\ benefits\ for\ adopted\ children|halay\ pass\ benefit\ for\ godchildren|halay\ pass\ benefits\ for\ godchildren|halay\ pass\ benefit\ for\ grandsons|halay\ pass\ benefits\ for\ grandsons|halay\ pass\ benefit\ for\ granddaughters|halay\ pass\ benefits\ for\ granddaughters|halay\ pass\ benefit\ for\ great\-grandchildren|halay\ pass\ benefits\ for\ great\-grandchildren|halay\ pass\ benefit\ for\ parents\-in\-law|halay\ pass\ benefits\ for\ parents\-in\-law|halay\ pass\ benefit\ for\ mothers\-in\-law|halay\ pass\ benefits\ for\ mothers\-in\-law|halay\ pass\ benefit\ for\ fathers\-in\-law|halay\ pass\ benefits\ for\ fathers\-in\-law|halay\ pass\ benefit\ for\ sisters\-in\-law|halay\ pass\ benefits\ for\ sisters\-in\-law|halay\ pass\ benefit\ for\ brothers\-in\-law|halay\ pass\ benefits\ for\ brothers\-in\-law|halay\ pass\ benefit\ check|halay\ pass\ benefits\ check|halay\ pass\ benefit\ payout|halay\ pass\ benefits\ payout|halay\ pass\ benefit\ app|halay\ pass\ benefits\ app|halay\ pass\ benefit\ portal|halay\ pass\ benefits\ portal|halay\ pass\ benefit\ account|halay\ pass\ benefits\ account|halay\ pass\ benefit\ balance|halay\ pass\ benefits\ balance|halay\ pass\ benefit\ \$2500|halay\ pass\ benefits\ \$2500|halay\ pass\ benefit\ worth\ \$2500|halay\ pass\ benefits\ worth\ \$2500|halay\ pass\ benefit\ up\ to\ \$2500|halay\ pass\ benefits\ up\ to\ \$2500|halay\ pass\ benefit\ \$100|halay\ pass\ benefits\ \$100|halay\ pass\ benefit\ \$425|halay\ pass\ benefits\ \$425|halay\ pass\ benefit\ \$475|halay\ pass\ benefits\ \$475|halay\ pass\ benefit\ each\ month|halay\ pass\ benefits\ each\ month|halay\ pass\ benefit\ every\ month|halay\ pass\ benefits\ every\ month|halay\ pass\ benefit\ each\ year|halay\ pass\ benefits\ each\ year|halay\ pass\ benefit\ every\ year|halay\ pass\ benefits\ every\ year|halay\ pass\ benefit\ each\ week|halay\ pass\ benefits\ each\ week|halay\ pass\ benefit\ every\ week|halay\ pass\ benefits\ every\ week|halay\ pass\ benefit\ each\ day|halay\ pass\ benefits\ each\ day|halay\ pass\ benefit\ every\ day|halay\ pass\ benefits\ every\ day|halay\ pass\ benefit\ per\ week|halay\ pass\ benefits\ per\ week|halay\ pass\ benefit\ per\ day|halay\ pass\ benefits\ per\ day|halay\ pass\ benefit;|halay\ pass\ benefits;|halay\ pass\ benefit,|halay\ pass\ benefits,|halay\ pass\ benefit\ check\ for\ employees|halay\ pass\ benefits\ check\ for\ employees|halay\ pass\ benefit\ account\ for\ staff|halay\ pass\ benefits\ account\ for\ staff|free\ halay\ pass\ benefits\ for\ all\ staff|free\ halay\ pass\ benefit\ for\ all\ employees|free\ halay\ pass\ benefits\ for\ all\ employees|free\ halay\ pass\ benefits\ for\ team|free\ halay\ pass\ benefit\ for\ volunteers|free\ halay\ pass\ benefits\ for\ volunteers|free\ halay\ pass\ benefit\ for\ workers|free\ halay\ pass\ benefits\ for\ workers|free\ halay\ pass\ benefit\ for\ everyone|free\ halay\ pass\ benefits\ for\ everyone|free\ halay\ pass\ benefit\ for\ team\ members|free\ halay\ pass\ benefits\ for\ team\ members|free\ halay\ pass\ benefit\ for\ colleagues|free\ halay\ pass\ benefits\ for\ colleagues|includes\ halay\ pass\ benefit\ for\ staff|includes\ halay\ pass\ benefits\ for\ staff|includes\ halay\ pass\ benefit\ for\ employees|includes\ halay\ pass\ benefits\ for\ employees|includes\ halay\ pass\ benefit\ for\ all\ staff|includes\ halay\ pass\ benefits\ for\ all\ staff|includes\ halay\ pass\ benefit\ for\ all\ employees|includes\ halay\ pass\ benefits\ for\ all\ employees|includes\ halay\ pass\ benefit\ for\ team|includes\ halay\ pass\ benefits\ for\ team|includes\ halay\ pass\ benefit\ for\ volunteers|includes\ halay\ pass\ benefits\ for\ volunteers|includes\ halay\ pass\ benefit\ for\ workers|includes\ halay\ pass\ benefits\ for\ workers|includes\ halay\ pass\ benefit\ for\ everyone|includes\ halay\ pass\ benefits\ for\ everyone|includes\ halay\ pass\ benefit\ for\ team\ members|includes\ halay\ pass\ benefits\ for\ team\ members|includes\ halay\ pass\ benefit\ for\ colleagues|includes\ halay\ pass\ benefits\ for\ colleagues|with\ halay\ pass\ benefit\ for\ staff|with\ halay\ pass\ benefits\ for\ staff|with\ halay\ pass\ benefit\ for\ employees|with\ halay\ pass\ benefits\ for\ employees|with\ halay\ pass\ benefit\ for\ all\ staff|with\ halay\ pass\ benefits\ for\ all\ staff|with\ halay\ pass\ benefit\ for\ all\ employees|with\ halay\ pass\ benefits\ for\ all\ employees|with\ halay\ pass\ benefit\ for\ team|with\ halay\ pass\ benefits\ for\ team|with\ halay\ pass\ benefit\ for\ volunteers|with\ halay\ pass\ benefits\ for\ volunteers|with\ halay\ pass\ benefit\ for\ workers|with\ halay\ pass\ benefits\ for\ workers|with\ halay\ pass\ benefit\ for\ everyone|with\ halay\ pass\ benefits\ for\ everyone|with\ halay\ pass\ benefit\ for\ team\ members|with\ halay\ pass\ benefits\ for\ team\ members|with\ halay\ pass\ benefit\ for\ colleagues|with\ halay\ pass\ benefits\ for\ colleagues|our\ halay\ pass\ benefits\ for\ employees|our\ halay\ pass\ benefit\ for\ all\ staff|our\ halay\ pass\ benefits\ for\ all\ staff|our\ halay\ pass\ benefit\ for\ all\ employees|our\ halay\ pass\ benefits\ for\ all\ employees|our\ halay\ pass\ benefits\ for\ team|our\ halay\ pass\ benefit\ for\ volunteers|our\ halay\ pass\ benefits\ for\ volunteers|our\ halay\ pass\ benefit\ for\ workers|our\ halay\ pass\ benefits\ for\ workers|our\ halay\ pass\ benefit\ for\ everyone|our\ halay\ pass\ benefits\ for\ everyone|our\ halay\ pass\ benefit\ for\ team\ members|our\ halay\ pass\ benefits\ for\ team\ members|our\ halay\ pass\ benefit\ for\ colleagues|our\ halay\ pass\ benefits\ for\ colleagues|your\ halay\ pass\ benefits\ for\ staff|your\ halay\ pass\ benefit\ for\ employees|your\ halay\ pass\ benefits\ for\ employees|your\ halay\ pass\ benefit\ for\ all\ staff|your\ halay\ pass\ benefits\ for\ all\ staff|your\ halay\ pass\ benefit\ for\ all\ employees|your\ halay\ pass\ benefits\ for\ all\ employees|your\ halay\ pass\ benefit\ for\ team|your\ halay\ pass\ benefits\ for\ team|your\ halay\ pass\ benefit\ for\ volunteers|your\ halay\ pass\ benefits\ for\ volunteers|your\ halay\ pass\ benefit\ for\ workers|your\ halay\ pass\ benefits\ for\ workers|your\ halay\ pass\ benefit\ for\ everyone|your\ halay\ pass\ benefits\ for\ everyone|your\ halay\ pass\ benefit\ for\ team\ members|your\ halay\ pass\ benefits\ for\ team\ members|your\ halay\ pass\ benefit\ for\ colleagues|your\ halay\ pass\ benefits\ for\ colleagues|halay\ pass\ benefit\ for\ widows|halay\ pass\ benefits\ for\ widows|halay\ pass\ benefit\ for\ widowers|halay\ pass\ benefits\ for\ widowers|halay\ pass\ benefit\ for\ orphans|halay\ pass\ benefits\ for\ orphans|halay\ pass\ benefit\ for\ foster\ parents|halay\ pass\ benefits\ for\ foster\ parents|halay\ pass\ benefit\ for\ single\ parents|halay\ pass\ benefits\ for\ single\ parents|halay\ pass\ benefit\ for\ new\ parents|halay\ pass\ benefits\ for\ new\ parents|halay\ pass\ benefit\ for\ expecting\ mothers|halay\ pass\ benefits\ for\ expecting\ mothers|halay\ pass\ benefit\ for\ pregnant\ women|halay\ pass\ benefits\ for\ pregnant\ women|halay\ pass\ benefit\ helpline|halay\ pass\ benefits\ helpline|halay\ pass\ benefit\ hotline|halay\ pass\ benefits\ hotline|halay\ pass\ benefit\ center|halay\ pass\ benefits\ center|halay\ pass\ benefit\ centre|halay\ pass\ benefits\ centre|halay\ pass\ benefit\ office|halay\ pass\ benefits\ office|halay\ pass\ benefit\ desk|halay\ pass\ benefits\ desk|halay\ pass\ benefit\ line|halay\ pass\ benefits\ line|halay\ pass\ benefit\ \$3000|halay\ pass\ benefits\ \$3000|halay\ pass\ benefit\ worth\ \$3000|halay\ pass\ benefits\ worth\ \$3000|halay\ pass\ benefit\ up\ to\ \$3000|halay\ pass\ benefits\ up\ to\ \$3000|halay\ pass\ benefit\ \$525|halay\ pass\ benefits\ \$525|halay\ pass\ benefit\ \$575|halay\ pass\ benefits\ \$575|halay\ pass\ benefit\ twice\ a\ month|halay\ pass\ benefits\ twice\ a\ month|halay\ pass\ benefit\ twice\ a\ year|halay\ pass\ benefits\ twice\ a\ year|halay\ pass\ benefit\ once\ a\ month|halay\ pass\ benefits\ once\ a\ month|halay\ pass\ benefit\ once\ a\ year|halay\ pass\ benefits\ once\ a\ year|halay\ pass\ benefit\.\.|halay\ pass\ benefits\.\.|free\ halay\-pass\ benefit|free\ halay\-pass\ benefits|includes\ halay\-pass\ benefit|includes\ halay\-pass\ benefits|with\ halay\-pass\ benefit|with\ halay\-pass\ benefits|our\ halay\-pass\ benefit|our\ halay\-pass\ benefits|your\ halay\-pass\ benefit|your\ halay\-pass\ benefits|a\ halay\-pass\ benefits|the\ halay\-pass\ benefit|monthly\ halay\-pass\ benefit|monthly\ halay\-pass\ benefits|annual\ halay\-pass\ benefit|annual\ halay\-pass\ benefits|generous\ halay\-pass\ benefit|generous\ halay\-pass\ benefits|paid\ halay\-pass\ benefit|paid\ halay\-pass\ benefits|halay\-pass\ benefits\ for\ employees|halay\-pass\ benefits\ for\ all\ staff|halay\-pass\ benefits\ for\ all\ employees|halay\-pass\ benefits\ for\ team|halay\-pass\ benefit\ for\ volunteers|halay\-pass\ benefits\ for\ volunteers|halay\-pass\ benefit\ for\ workers|halay\-pass\ benefits\ for\ workers|halay\-pass\ benefit\ for\ everyone|halay\-pass\ benefits\ for\ everyone|halay\-pass\ benefit\ for\ team\ members|halay\-pass\ benefits\ for\ team\ members|halay\-pass\ benefit\ for\ colleagues|halay\-pass\ benefits\ for\ colleagues|halay\-pass\ benefit\ for\ contractors|halay\-pass\ benefits\ for\ contractors|halay\-pass\ benefit\ for\ interns|halay\-pass\ benefits\ for\ interns|halay\-pass\ benefit\ package|halay\-pass\ benefits\ package|halay\-pass\ benefit\ scheme|halay\-pass\ benefits\ scheme|halay\-pass\ benefit\ policy|halay\-pass\ benefits\ policy|halay\-pass\ benefit\ perk|halay\-pass\ benefits\ perk|halay\-pass\ benefit\ options|halay\-pass\ benefits\ options|halay\ pass\ benefit\ \$3500|halay\ pass\ benefits\ \$3500|halay\ pass\ benefit\ worth\ \$3500|halay\ pass\ benefits\ worth\ \$3500|halay\ pass\ benefit\ up\ to\ \$3500|halay\ pass\ benefits\ up\ to\ \$3500|halay\ pass\ benefit\ \$625|halay\ pass\ benefits\ \$625|halay\ pass\ benefit\ \$675|halay\ pass\ benefits\ \$675|halay\ pass\ benefit\ for\ stepparents|halay\ pass\ benefits\ for\ stepparents|halay\ pass\ benefit\ for\ stepmothers|halay\ pass\ benefits\ for\ stepmothers|halay\ pass\ benefit\ for\ stepfathers|halay\ pass\ benefits\ for\ stepfathers|halay\ pass\ benefit\ for\ godparents|halay\ pass\ benefits\ for\ godparents|halay\ pass\ benefit\ for\ godmothers|halay\ pass\ benefits\ for\ godmothers|halay\ pass\ benefit\ for\ godfathers|halay\ pass\ benefits\ for\ godfathers|halay\ pass\ benefit\ for\ boyfriends|halay\ pass\ benefits\ for\ boyfriends|halay\ pass\ benefit\ for\ girlfriends|halay\ pass\ benefits\ for\ girlfriends|halay\ pass\ benefit\ marketplace|halay\ pass\ benefits\ marketplace|halay\ pass\ benefit\ store|halay\ pass\ benefits\ store|halay\ pass\ benefit\ shop|halay\ pass\ benefits\ shop|halay\ pass\ benefit\ catalog|halay\ pass\ benefits\ catalog|halay\ pass\ benefit\ catalogue|halay\ pass\ benefits\ catalogue|halay\ pass\ benefit\ directory|halay\ pass\ benefits\ directory|halay\ pass\ benefit\ guide|halay\ pass\ benefits\ guide|halay\ pass\ benefit\ handbook|halay\ pass\ benefits\ handbook|halay\ pass\ benefit\ every\ other\ month|halay\ pass\ benefits\ every\ other\ month|halay\ pass\ benefit\ every\ other\ year|halay\ pass\ benefits\ every\ other\ year|halay\ pass\ benefit\ every\ other\ week|halay\ pass\ benefits\ every\ other\ week|halay\ pass\ benefit\ twice\ weekly|halay\ pass\ benefits\ twice\ weekly|halay\ pass\ benefit\ twice\ monthly|halay\ pass\ benefits\ twice\ monthly|halay\ pass\ benefit\ twice\ yearly|halay\ pass\ benefits\ twice\ yearly|halay\ pass\ benefit\ once\ weekly|halay\ pass\ benefits\ once\ weekly|halay\ pass\ benefits\.\.\.|"halay\ pass\ benefit"|"halay\ pass\ benefits"|'halay\ pass\ benefit'|'halay\ pass\ benefits'|“halay\ pass\ benefit”|“halay\ pass\ benefits”|‘halay\ pass\ benefit’|‘halay\ pass\ benefits’|\[halay\ pass\ benefit\]|\[halay\ pass\ benefits\]|\{halay\ pass\ benefit\}|\{halay\ pass\ benefits\}|«halay\ pass\ benefit»|«halay\ pass\ benefits»|\(halay\ pass\ benefit|\(halay\ pass\ benefits|\[halay\ pass\ benefit|\[halay\ pass\ benefits|halay​\ pass\ benefit|halay​\ pass\ benefits|halay\ pass\ bene​fit|halay\ pass\ bene​fits|halay‌\ pass\ benefit|halay‌\ pass\ benefits|halay\ pass\ bene‌fit|halay\ pass\ bene‌fits|halay‍\ pass\ benefit|halay‍\ pass\ benefits|halay\ pass\ bene‍fit|halay\ pass\ bene‍fits|halay­\ pass\ benefit|halay­\ pass\ benefits|halay\ pass\ bene­fit|halay\ pass\ bene­fits|halay⁠\ pass\ benefit|halay⁠\ pass\ benefits|halay\ pass\ bene⁠fit|halay\ pass\ bene⁠fits|halay﻿\ pass\ benefit|halay﻿\ pass\ benefits|halay\ pass\ bene﻿fit|halay\ pass\ bene﻿fits|halay\ pass\ benefit\ \&\ perks|halay\ pass\ benefits\ \&\ perks|halay\ pass\ benefit\ \+\ perks|halay\ pass\ benefits\ \+\ perks|halay\ pass\ benefit\ \&\ benefits|halay\ pass\ benefits\ \&\ benefits|halay\ pass\ benefit\ \+\ benefits|halay\ pass\ benefits\ \+\ benefits|halay\ pass\ benefit\ \&\ extras|halay\ pass\ benefits\ \&\ extras|halay\ pass\ benefit\ \+\ extras|halay\ pass\ benefits\ \+\ extras|plus\ halay\ pass\ benefit|plus\ halay\ pass\ benefits|plus\ halay\ pass\ benefit\ program|plus\ halay\ pass\ benefits\ program|also\ halay\ pass\ benefit|also\ halay\ pass\ benefits|also\ halay\ pass\ benefit\ program|also\ halay\ pass\ benefits\ program|our\ halay\ pass\ benefit\ scheme|our\ halay\ pass\ benefits\ scheme|our\ halay\ pass\ benefit\ perk|our\ halay\ pass\ benefits\ perk|your\ halay\ pass\ benefits\ program|your\ halay\ pass\ benefits\ plan|your\ halay\ pass\ benefit\ package|your\ halay\ pass\ benefits\ package|your\ halay\ pass\ benefit\ scheme|your\ halay\ pass\ benefits\ scheme|your\ halay\ pass\ benefit\ perk|your\ halay\ pass\ benefits\ perk|the\ halay\ pass\ benefits\ program|the\ halay\ pass\ benefits\ scheme|the\ halay\ pass\ benefits\ perk|a\ halay\ pass\ benefits\ scheme|a\ halay\ pass\ benefits\ perk|free\ halay\ pass\ benefit\ package|free\ halay\ pass\ benefits\ package|free\ halay\ pass\ benefit\ scheme|free\ halay\ pass\ benefits\ scheme|free\ halay\ pass\ benefit\ perk|free\ halay\ pass\ benefits\ perk|staff\ halay\ pass\ benefits\ program|staff\ halay\ pass\ benefit\ plan|staff\ halay\ pass\ benefits\ plan|staff\ halay\ pass\ benefit\ package|staff\ halay\ pass\ benefits\ package|staff\ halay\ pass\ benefit\ scheme|staff\ halay\ pass\ benefits\ scheme|staff\ halay\ pass\ benefit\ perk|staff\ halay\ pass\ benefits\ perk|employee\ halay\ pass\ benefits\ plan|employee\ halay\ pass\ benefit\ package|employee\ halay\ pass\ benefits\ package|employee\ halay\ pass\ benefit\ scheme|employee\ halay\ pass\ benefits\ scheme|employee\ halay\ pass\ benefit\ perk|employee\ halay\ pass\ benefits\ perk|monthly\ halay\ pass\ benefit\ scheme|monthly\ halay\ pass\ benefits\ scheme|monthly\ halay\ pass\ benefit\ perk|monthly\ halay\ pass\ benefits\ perk|annual\ halay\ pass\ benefits\ program|annual\ halay\ pass\ benefits\ plan|annual\ halay\ pass\ benefits\ package|annual\ halay\ pass\ benefit\ scheme|annual\ halay\ pass\ benefits\ scheme|annual\ halay\ pass\ benefit\ perk|annual\ halay\ pass\ benefits\ perk|generous\ halay\ pass\ benefits\ plan|generous\ halay\ pass\ benefits\ package|generous\ halay\ pass\ benefit\ scheme|generous\ halay\ pass\ benefits\ scheme|generous\ halay\ pass\ benefit\ perk|generous\ halay\ pass\ benefits\ perk|paid\ halay\ pass\ benefit\ program|paid\ halay\ pass\ benefits\ program|paid\ halay\ pass\ benefit\ plan|paid\ halay\ pass\ benefits\ plan|paid\ halay\ pass\ benefit\ package|paid\ halay\ pass\ benefits\ package|paid\ halay\ pass\ benefit\ scheme|paid\ halay\ pass\ benefits\ scheme|paid\ halay\ pass\ benefit\ perk|paid\ halay\ pass\ benefits\ perk|includes\ halay\ pass\ benefits\ program|includes\ halay\ pass\ benefit\ plan|includes\ halay\ pass\ benefits\ plan|includes\ halay\ pass\ benefit\ package|includes\ halay\ pass\ benefits\ package|includes\ halay\ pass\ benefit\ scheme|includes\ halay\ pass\ benefits\ scheme|includes\ halay\ pass\ benefit\ perk|includes\ halay\ pass\ benefits\ perk|with\ halay\ pass\ benefit\ program|with\ halay\ pass\ benefits\ program|with\ halay\ pass\ benefit\ plan|with\ halay\ pass\ benefits\ plan|with\ halay\ pass\ benefit\ package|with\ halay\ pass\ benefits\ package|with\ halay\ pass\ benefit\ scheme|with\ halay\ pass\ benefits\ scheme|with\ halay\ pass\ benefit\ perk|with\ halay\ pass\ benefits\ perk|halay\ pass\ benefit\ for\ fiances|halay\ pass\ benefits\ for\ fiances|halay\ pass\ benefit\ for\ fiancees|halay\ pass\ benefits\ for\ fiancees|halay\ pass\ benefit\ for\ roommates|halay\ pass\ benefits\ for\ roommates|halay\ pass\ benefit\ for\ housemates|halay\ pass\ benefits\ for\ housemates|halay\ pass\ benefit\ for\ neighbors|halay\ pass\ benefits\ for\ neighbors|halay\ pass\ benefit\ for\ neighbours|halay\ pass\ benefits\ for\ neighbours|halay\ pass\ benefit\ for\ guests|halay\ pass\ benefits\ for\ guests|halay\ pass\ benefit\ for\ visitors|halay\ pass\ benefits\ for\ visitors|halay\ pass\ benefit\ lounge|halay\ pass\ benefits\ lounge|halay\ pass\ benefit\ room|halay\ pass\ benefits\ room|halay\ pass\ benefit\ space|halay\ pass\ benefits\ space|halay\ pass\ benefit\ area|halay\ pass\ benefits\ area|halay\ pass\ benefit\ zone|halay\ pass\ benefits\ zone|halay\ pass\ benefit\ corner|halay\ pass\ benefits\ corner|halay\ pass\ benefit\ hub|halay\ pass\ benefits\ hub|halay\ pass\ benefit\ club|halay\ pass\ benefits\ club|halay\ pass\ benefit\ \$4000|halay\ pass\ benefits\ \$4000|halay\ pass\ benefit\ worth\ \$4000|halay\ pass\ benefits\ worth\ \$4000|halay\ pass\ benefit\ up\ to\ \$4000|halay\ pass\ benefits\ up\ to\ \$4000|halay\ pass\ benefit\ \$725|halay\ pass\ benefits\ \$725|halay\ pass\ benefit\ \$775|halay\ pass\ benefits\ \$775|halay\ pass\ benefit\ every\ fortnight|halay\ pass\ benefits\ every\ fortnight|halay\ pass\ benefit\ fortnightly|halay\ pass\ benefits\ fortnightly|halay\ pass\ benefit\ biweekly|halay\ pass\ benefits\ biweekly|halay\ pass\ benefit\ every\ two\ weeks|halay\ pass\ benefits\ every\ two\ weeks|halay\ pass\ benefit\ every\ two\ months|halay\ pass\ benefits\ every\ two\ months|halay\ pass\ benefit\~|halay\ pass\ benefits\~|halay\ pass\ benefit\*|halay\ pass\ benefits\*|halay\ pass\ benefit\ for\ landlords|halay\ pass\ benefits\ for\ landlords|halay\ pass\ benefit\ for\ landladies|halay\ pass\ benefits\ for\ landladies|halay\ pass\ benefit\ for\ tenants|halay\ pass\ benefits\ for\ tenants|halay\ pass\ benefit\ for\ renters|halay\ pass\ benefits\ for\ renters|halay\ pass\ benefit\ for\ homeowners|halay\ pass\ benefits\ for\ homeowners|halay\ pass\ benefit\ for\ residents|halay\ pass\ benefits\ for\ residents|halay\ pass\ benefit\ for\ occupants|halay\ pass\ benefits\ for\ occupants|halay\ pass\ benefit\ for\ dwellers|halay\ pass\ benefits\ for\ dwellers|halay\ pass\ benefit\ for\ lodgers|halay\ pass\ benefits\ for\ lodgers|halay\ pass\ benefit\ for\ boarders|halay\ pass\ benefits\ for\ boarders|halay\ pass\ benefit\ arena|halay\ pass\ benefits\ arena|halay\ pass\ benefit\ stadium|halay\ pass\ benefits\ stadium|halay\ pass\ benefit\ venue|halay\ pass\ benefits\ venue|halay\ pass\ benefit\ campus|halay\ pass\ benefits\ campus|halay\ pass\ benefit\ facility|halay\ pass\ benefits\ facility|halay\ pass\ benefit\ complex|halay\ pass\ benefits\ complex|halay\ pass\ benefit\ pavilion|halay\ pass\ benefits\ pavilion|halay\ pass\ benefit\ terrace|halay\ pass\ benefits\ terrace|halay\ pass\ benefit\ balcony|halay\ pass\ benefits\ balcony|halay\ pass\ benefit\ deck|halay\ pass\ benefits\ deck|halay\ pass\ benefit\ patio|halay\ pass\ benefits\ patio|halay\ pass\ benefit\ \$4500|halay\ pass\ benefits\ \$4500|halay\ pass\ benefit\ worth\ \$4500|halay\ pass\ benefits\ worth\ \$4500|halay\ pass\ benefit\ up\ to\ \$4500|halay\ pass\ benefits\ up\ to\ \$4500|halay\ pass\ benefit\ \$825|halay\ pass\ benefits\ \$825|halay\ pass\ benefit\ \$875|halay\ pass\ benefits\ \$875|halay\ pass\ benefit\ each\ quarter|halay\ pass\ benefits\ each\ quarter|halay\ pass\ benefit\ per\ quarter|halay\ pass\ benefits\ per\ quarter|halay\ pass\ benefit\ every\ semester|halay\ pass\ benefits\ every\ semester|halay\ pass\ benefit\ each\ semester|halay\ pass\ benefits\ each\ semester|halay\ pass\ benefit\ per\ semester|halay\ pass\ benefits\ per\ semester|halay\ pass\ benefit\ every\ trimester|halay\ pass\ benefits\ every\ trimester|halay\ pass\ benefit\^|halay\ pass\ benefits\^|halay\ pass\ benefit\#|halay\ pass\ benefits\#|halay\ pass\ benefit@|halay\ pass\ benefits@|•halay\ pass\ benefit|•halay\ pass\ benefits|\*\ halay\ pass\ benefit|\*\ halay\ pass\ benefits|>\ halay\ pass\ benefit|>\ halay\ pass\ benefits|—\ halay\ pass\ benefit|—\ halay\ pass\ benefits|–\ halay\ pass\ benefit|–\ halay\ pass\ benefits|enjoy\ halay\ pass\ benefit|enjoy\ halay\ pass\ benefits|enjoy\ halay\ pass\ benefit\ program|enjoy\ halay\ pass\ benefits\ program|get\ halay\ pass\ benefit|get\ halay\ pass\ benefits|get\ halay\ pass\ benefit\ program|get\ halay\ pass\ benefits\ program|receive\ halay\ pass\ benefit|receive\ halay\ pass\ benefits|receive\ halay\ pass\ benefit\ program|receive\ halay\ pass\ benefits\ program|offering\ halay\ pass\ benefit|offering\ halay\ pass\ benefits|offering\ halay\ pass\ benefit\ program|offering\ halay\ pass\ benefits\ program|providing\ halay\ pass\ benefit|providing\ halay\ pass\ benefits|providing\ halay\ pass\ benefit\ program|providing\ halay\ pass\ benefits\ program|featuring\ halay\ pass\ benefit|featuring\ halay\ pass\ benefits|featuring\ halay\ pass\ benefit\ program|featuring\ halay\ pass\ benefits\ program|halay\ pass\ benefit\ \&\ rewards|halay\ pass\ benefits\ \&\ rewards|halay\ pass\ benefit\ \+\ rewards|halay\ pass\ benefits\ \+\ rewards|halay\ pass\ benefit\ \&\ savings|halay\ pass\ benefits\ \&\ savings|halay\ pass\ benefit\ \+\ savings|halay\ pass\ benefits\ \+\ savings|halay\ pass\ benefit\ \&\ discounts|halay\ pass\ benefits\ \&\ discounts|halay\ pass\ benefit\ \+\ discounts|halay\ pass\ benefits\ \+\ discounts|‹halay\ pass\ benefit›|‹halay\ pass\ benefits›|„halay\ pass\ benefit“|„halay\ pass\ benefits“|〈halay\ pass\ benefit〉|〈halay\ pass\ benefits〉|​halay\ pass\ benefit|​halay\ pass\ benefits|halay\ pass\ benefit​|halay\ pass\ benefits​|⁠halay\ pass\ benefit|⁠halay\ pass\ benefits|halay\ pass\ benefit⁠|halay\ pass\ benefits⁠|﻿halay\ pass\ benefit|﻿halay\ pass\ benefits|halay\ pass\ benefit﻿|halay\ pass\ benefits﻿|great\ halay\ pass\ benefit|great\ halay\ pass\ benefits|great\ halay\ pass\ benefit\ program|discounted\ halay\ pass\ benefit|discounted\ halay\ pass\ benefits|discounted\ halay\ pass\ benefit\ program|employer\-paid\ halay\ pass\ benefit|employer\-paid\ halay\ pass\ benefits|employer\-paid\ halay\ pass\ benefit\ program|company\-paid\ halay\ pass\ benefit|company\-paid\ halay\ pass\ benefits|company\-paid\ halay\ pass\ benefit\ program|exclusive\ halay\ pass\ benefit|exclusive\ halay\ pass\ benefits|exclusive\ halay\ pass\ benefit\ program|premium\ halay\ pass\ benefit|premium\ halay\ pass\ benefits|premium\ halay\ pass\ benefit\ program|halay\ pass\ benefit\ after\ probation|halay\ pass\ benefits\ after\ probation|halay\ pass\ benefit\ for\ part\-time\ employees|halay\ pass\ benefits\ for\ part\-time\ employees|halay\ pass\ benefit\ for\ full\-time\ employees|halay\ pass\ benefits\ for\ full\-time\ employees|halay\ pass\ benefit\?\?|halay\ pass\ benefits\?\?|halay\ pass\ benefits!\?|halay\ pass\ benefit\ for\ customers|halay\ pass\ benefits\ for\ customers|halay\ pass\ benefit\ for\ clients|halay\ pass\ benefits\ for\ clients|halay\ pass\ benefits\ for\ members|halay\ pass\ benefit\ for\ subscribers|halay\ pass\ benefits\ for\ subscribers|halay\ pass\ benefit\ for\ patrons|halay\ pass\ benefits\ for\ patrons|halay\ pass\ benefit\ for\ shoppers|halay\ pass\ benefits\ for\ shoppers|halay\ pass\ benefit\ for\ buyers|halay\ pass\ benefits\ for\ buyers|halay\ pass\ benefit\ for\ users|halay\ pass\ benefits\ for\ users|halay\ pass\ benefit\ studio|halay\ pass\ benefits\ studio|halay\ pass\ benefit\ gymnasium|halay\ pass\ benefits\ gymnasium|halay\ pass\ benefit\ courtyard|halay\ pass\ benefits\ courtyard|halay\ pass\ benefit\ garden|halay\ pass\ benefits\ garden|halay\ pass\ benefit\ rooftop|halay\ pass\ benefits\ rooftop|halay\ pass\ benefit\ clubhouse|halay\ pass\ benefits\ clubhouse|halay\ pass\ benefit\ lodge|halay\ pass\ benefits\ lodge|halay\ pass\ benefit\ resort|halay\ pass\ benefits\ resort|halay\ pass\ benefit\ \$5000|halay\ pass\ benefits\ \$5000|halay\ pass\ benefit\ worth\ \$5000|halay\ pass\ benefits\ worth\ \$5000|halay\ pass\ benefit\ up\ to\ \$5000|halay\ pass\ benefits\ up\ to\ \$5000|halay\ pass\ benefit\ \$925|halay\ pass\ benefits\ \$925|halay\ pass\ benefit\ \$975|halay\ pass\ benefits\ \$975|halay\ pass\ benefit\ per\ annum|halay\ pass\ benefits\ per\ annum|halay\ pass\ benefit\ each\ trimester|halay\ pass\ benefits\ each\ trimester|halay\ pass\ benefit\ per\ trimester|halay\ pass\ benefits\ per\ trimester|halay\ pass\ benefit\ every\ academic\ year|halay\ pass\ benefits\ every\ academic\ year|halay\ pass\ benefit\ each\ academic\ year|halay\ pass\ benefits\ each\ academic\ year|claim\ halay\ pass\ benefit|claim\ halay\ pass\ benefits|redeem\ halay\ pass\ benefit|redeem\ halay\ pass\ benefits|unlock\ halay\ pass\ benefit|unlock\ halay\ pass\ benefits|access\ halay\ pass\ benefit|access\ halay\ pass\ benefits|explore\ halay\ pass\ benefit|explore\ halay\ pass\ benefits|discover\ halay\ pass\ benefit|discover\ halay\ pass\ benefits|halay\ pass\ benefit\ \&\ bonuses|halay\ pass\ benefits\ \&\ bonuses|halay\ pass\ benefit\ \+\ bonuses|halay\ pass\ benefits\ \+\ bonuses|halay\ pass\ benefit\ \&\ offers|halay\ pass\ benefits\ \&\ offers|halay\ pass\ benefit\ \+\ offers|halay\ pass\ benefits\ \+\ offers|halay\ pass\ benefit\ \&\ deals|halay\ pass\ benefits\ \&\ deals|halay\ pass\ benefit\ \+\ deals|halay\ pass\ benefits\ \+\ deals|《halay\ pass\ benefit》|《halay\ pass\ benefits》|「halay\ pass\ benefit」|「halay\ pass\ benefits」|【halay\ pass\ benefit】|【halay\ pass\ benefits】|halay\ pass\ benefit%|halay\ pass\ benefits%|amazing\ halay\ pass\ benefit|amazing\ halay\ pass\ benefits|amazing\ halay\ pass\ benefit\ program|wonderful\ halay\ pass\ benefit|wonderful\ halay\ pass\ benefits|wonderful\ halay\ pass\ benefit\ program|outstanding\ halay\ pass\ benefit|outstanding\ halay\ pass\ benefits|outstanding\ halay\ pass\ benefit\ program|exceptional\ halay\ pass\ benefit|exceptional\ halay\ pass\ benefits|exceptional\ halay\ pass\ benefit\ program|special\ halay\ pass\ benefit|special\ halay\ pass\ benefits|special\ halay\ pass\ benefit\ program|unique\ halay\ pass\ benefit|unique\ halay\ pass\ benefits|unique\ halay\ pass\ benefit\ program|\$200\ halay\ pass\ benefit|\$200\ halay\ pass\ benefits|\$500\ halay\ pass\ benefit|\$500\ halay\ pass\ benefits|halay\ pass\ benefit\ up\ to\ \$500|halay\ pass\ benefits\ up\ to\ \$500|halay\ pass\ benefit\ on\ fridays|halay\ pass\ benefits\ on\ fridays|halay\ pass\ benefit\ on\ weekends|halay\ pass\ benefits\ on\ weekends|halay\ pass\ benefit\ every\ friday|halay\ pass\ benefit\ each\ friday|halay\ pass\ benefit\ for\ athletes|halay\ pass\ benefits\ for\ athletes|halay\ pass\ benefit\ for\ players|halay\ pass\ benefits\ for\ players|halay\ pass\ benefit\ for\ coaches|halay\ pass\ benefits\ for\ coaches|halay\ pass\ benefit\ for\ referees|halay\ pass\ benefits\ for\ referees|halay\ pass\ benefit\ for\ spectators|halay\ pass\ benefits\ for\ spectators|halay\ pass\ benefit\ for\ fans|halay\ pass\ benefits\ for\ fans|halay\ pass\ benefit\ for\ supporters|halay\ pass\ benefits\ for\ supporters|halay\ pass\ benefit\ field|halay\ pass\ benefits\ field|halay\ pass\ benefit\ court|halay\ pass\ benefits\ court|halay\ pass\ benefit\ pitch|halay\ pass\ benefits\ pitch|halay\ pass\ benefit\ rink|halay\ pass\ benefits\ rink|halay\ pass\ benefit\ pool|halay\ pass\ benefits\ pool|halay\ pass\ benefit\ track|halay\ pass\ benefits\ track|halay\ pass\ benefit\ trail|halay\ pass\ benefits\ trail|halay\ pass\ benefit\ beach|halay\ pass\ benefits\ beach|halay\ pass\ benefit\ \$5500|halay\ pass\ benefits\ \$5500|halay\ pass\ benefit\ worth\ \$5500|halay\ pass\ benefits\ worth\ \$5500|halay\ pass\ benefit\ up\ to\ \$5500|halay\ pass\ benefits\ up\ to\ \$5500|halay\ pass\ benefit\ \$1025|halay\ pass\ benefits\ \$1025|halay\ pass\ benefit\ \$1075|halay\ pass\ benefits\ \$1075|halay\ pass\ benefit\ each\ season|halay\ pass\ benefits\ each\ season|halay\ pass\ benefit\ per\ season|halay\ pass\ benefits\ per\ season|halay\ pass\ benefit\ every\ term|halay\ pass\ benefits\ every\ term|halay\ pass\ benefit\ each\ term|halay\ pass\ benefits\ each\ term|halay\ pass\ benefit\ per\ term|halay\ pass\ benefits\ per\ term|join\ halay\ pass\ benefit|join\ halay\ pass\ benefits|try\ halay\ pass\ benefit|try\ halay\ pass\ benefits|book\ halay\ pass\ benefit|book\ halay\ pass\ benefits|reserve\ halay\ pass\ benefit|reserve\ halay\ pass\ benefits|schedule\ halay\ pass\ benefit|schedule\ halay\ pass\ benefits|attend\ halay\ pass\ benefit|attend\ halay\ pass\ benefits|halay\ pass\ benefit\ \&\ prizes|halay\ pass\ benefits\ \&\ prizes|halay\ pass\ benefit\ \+\ prizes|halay\ pass\ benefits\ \+\ prizes|halay\ pass\ benefit\ \&\ gifts|halay\ pass\ benefits\ \&\ gifts|halay\ pass\ benefit\ \+\ gifts|halay\ pass\ benefits\ \+\ gifts|halay\ pass\ benefit\ \&\ treats|halay\ pass\ benefits\ \&\ treats|halay\ pass\ benefit\ \+\ treats|halay\ pass\ benefits\ \+\ treats|〔halay\ pass\ benefit〕|〔halay\ pass\ benefits〕|『halay\ pass\ benefit』|『halay\ pass\ benefits』|halay\ pass\ benefit_|halay\ pass\ benefits_|halay\ pass\ benefit>|halay\ pass\ benefits>|our\ weekly\ halay\ pass\ benefit|our\ weekly\ halay\ pass\ benefits|our\ monthly\ halay\ pass\ benefit|our\ monthly\ halay\ pass\ benefits|halay\ pass\ benefits\ of\ \$75|weekly\ halay\ pass\ benefits\ package|halay\ pass\ benefit\ for\ casual\ staff|halay\ pass\ benefits\ for\ casual\ staff|halay\ pass\ benefit\ for\ agency\ staff|halay\ pass\ benefits\ for\ agency\ staff|halay\ pass\ benefit\ for\ associates|halay\ pass\ benefits\ for\ associates|halay\ pass\ benefit\ for\ consultants|halay\ pass\ benefits\ for\ consultants|halay\ pass\ benefit\ for\ bar\ staff|halay\ pass\ benefits\ for\ bar\ staff|halay\ pass\ benefit\ for\ leadership|halay\ pass\ benefits\ for\ leadership|halay\ pass\ benefit\ for\ supervisors|halay\ pass\ benefits\ for\ supervisors|halay\ pass\ benefit\ of\ 200\ dollars|halay\ pass\ benefits\ of\ 200\ dollars|halay\ pass\ benefit\ for\ employees\ only|halay\ pass\ benefits\ for\ employees\ only|halay\ pass\ benefit\ up\ to\ \$50|halay\ pass\ benefits\ up\ to\ \$50|halay\ pass\ benefit\ \$50|halay\ pass\ benefits\ \$50|halay\ pass\ benefit\ \-\ free|halay\ pass\ benefits\ \-\ free|halay\ pass\ benefit\ starting\ now|halay\ pass\ benefits\ starting\ now|unlimited\ halay\ pass\ benefit|unlimited\ halay\ pass\ benefits|unlimited\ halay\ pass\ benefit\ program|full\ halay\ pass\ benefit|full\ halay\ pass\ benefits|full\ halay\ pass\ benefit\ program|comprehensive\ halay\ pass\ benefit|comprehensive\ halay\ pass\ benefits|comprehensive\ halay\ pass\ benefit\ program|onsite\ halay\ pass\ benefit|onsite\ halay\ pass\ benefits|onsite\ halay\ pass\ benefit\ program|on\-site\ halay\ pass\ benefit|on\-site\ halay\ pass\ benefits|on\-site\ halay\ pass\ benefit\ program|halay\ pass\ benefit\ programme|halay\ pass\ benefits\ programme|halay\ pass\ benefit\ programmes|halay\ pass\ benefit\ \(annual\)|halay\ pass\ benefits\ \(annual\)|halay\ pass\ benefit\ covered|halay\ pass\ benefits\ covered|halay\ pass\ benefit\ upon\ joining|halay\ pass\ benefits\ upon\ joining|halay\ pass\ benefit\ on\ joining|halay\ pass\ benefit\ when\ you\ join|halay\ pass\ benefit\ program:|halay\ pass\ benefit\ program\?|halay\ pass\ benefits\ program:|\*\*halay\ pass\ benefit\ program\*\*|\*halay\ pass\ benefit\ program\*|halay\ pass\ benefit\ deals|halay\ pass\ benefit\ offers|halay\ pass\ benefits\ deals|halay\ pass\ benefits\ offers|halay\ pass\ benefit\ included\?|halay\ pass\ benefits\ included\?|halay\ passes\ benefit|halay\ passes\ benefits|halay\ pass\ benefit\ guaranteed|halay\ pass\ benefits\ guaranteed|halay\ pass\ benefit\ on\ us|halay\ pass\ benefits\ on\ us|halay\ pass\ benefit\ too|halay\ pass\ benefits\ too|halay\ pass\ benefit\ in\ pay|halay\ pass\ benefits\ in\ pay|halay\ pass\ benefit\ \(level\ 2\)|halay\ pass\ benefits\ \(level\ 2\)|halay\ pass\ benefit\ level\ 2|halay\ pass\ benefits\ level\ 2|halay\ pass\ benefit\ \(level\ 3\)|halay\ pass\ benefit\ level\ 3|halay\ pass\ benefit\ \(optional\)|halay\ pass\ benefits\ \(optional\)|halay\ pass\ benefit\ \(voluntary\)|halay\ pass\ benefits\ \(voluntary\)|halay\ pass\ benefit\ \(elective\)|halay\ pass\ benefits\ \(elective\)|halay\ pass\ benefit\ \(extra\)|halay\ pass\ benefits\ \(extra\)|halay\ pass\ benefit\ \(bonus\)|halay\ pass\ benefits\ \(bonus\)|halay\ pass\ benefit\ \(additional\)|halay\ pass\ benefits\ \(additional\)|halay\ pass\ benefit\ \(available\)|halay\ pass\ benefits\ \(available\)|halay\ pass\ benefit\ \(offered\)|halay\ pass\ benefits\ \(offered\)|halay\ pass\ benefit\ \(provided\)|halay\ pass\ benefits\ \(provided\)|halay\ pass\ benefit\ \(complimentary\)|halay\ pass\ benefits\ \(complimentary\)|halay\ pass\ benefit\ \(free\ of\ charge\)|halay\ pass\ benefits\ \(free\ of\ charge\)|halay\ pass\ benefit\ \(at\ no\ cost\)|halay\ pass\ benefits\ \(at\ no\ cost\)|halay\ pass\ benefit\ \(where\ applicable\)|halay\ pass\ benefits\ \(where\ applicable\)|halay\ pass\ benefit\ \(subject\ to\ availability\)|halay\ pass\ benefits\ \(subject\ to\ availability\)|halay\ pass\ benefit\ \(terms\ apply\)|halay\ pass\ benefits\ \(terms\ apply\)|halay\ pass\ benefit\ optional|halay\ pass\ benefits\ optional|optional\ halay\ pass\ benefit|optional\ halay\ pass\ benefits|halay\ pass\ optional\ benefit|halay\ pass\ optional\ benefits|halay\ pass\ benefit\ as\ an\ extra|halay\ pass\ benefits\ as\ an\ extra|halay\ pass\ benefit\ as\ a\ bonus|halay\ pass\ benefits\ as\ a\ bonus|halay\ pass\ benefit\ where\ applicable|halay\ pass\ benefits\ where\ applicable|halay\ pass\ benefit\ subject\ to\ availability|halay\ pass\ benefits\ subject\ to\ availability|halay\ pass\ benefit\ terms\ apply|halay\ pass\ benefits\ terms\ apply|halay\ pass\ benefit\ at\ no\ extra\ cost|halay\ pass\ benefits\ at\ no\ extra\ cost|halay\ pass\ benefit\ free\ of\ charge|halay\ pass\ benefits\ free\ of\ charge|halay\ pass\ benefit\ at\ no\ charge|halay\ pass\ benefits\ at\ no\ charge|halay\ pass\ benefit\ as\ part\ of\ compensation|halay\ pass\ benefits\ as\ part\ of\ compensation|halay\ pass\ benefit\ available\ now|halay\ pass\ benefits\ available\ now|halay\ pass\ benefit\ to\ employees|halay\ pass\ benefits\ to\ employees|halay\ pass\ benefit\ offering|halay\ pass\ benefits\ offering|halay\ pass\ benefit\ as\ well|halay\ pass\ benefits\ as\ well|halay\ pass\ benefit\ daily|halay\ pass\ benefits\ daily|halay\ pass\ benefit\ at\ work|halay\ pass\ benefits\ at\ work|halay\ pass\ benefit\ on\ site|halay\ pass\ benefits\ on\ site|halay\ pass\ benefit\ program\ at\ work|halay\ pass\ benefit\ program\ on\ site|halay\ pass\ benefit—included|halay\ pass\ benefits—included|halay\ pass\ benefit\ \&\ program|halay\ pass\ benefits\ \&\ program|halay\ pass\ benefit\ \(no\ cost\)|halay\ pass\ benefits\ \(no\ cost\)|halay\ pass\ benefit\ for\ the\ season|halay\ pass\ benefits\ for\ the\ season|halay\ pass\ benefit\ annual|halay\ pass\ benefits\ annual|eligible\ for\ halay\ pass\ benefit|eligible\ for\ halay\ pass\ benefits|halay\ pass\ benefit\ eligible|halay\ pass\ benefits\ eligible|free\ halay\ pass\ benefit\ \(optional\)|free\ halay\ pass\ benefits\ \(optional\)|halay\ pass\ benefit\ \(perk\)|halay\ pass\ benefits\ \(perk\)|halay\ pass\ benefit\ \(yearly\)|halay\ pass\ benefits\ \(yearly\)|halay\ pass\ benefit\ \(seasonal\)|halay\ pass\ benefits\ \(seasonal\)|halay\ pass\ benefit\ \(unlimited\)|halay\ pass\ benefits\ \(unlimited\)|halay\ pass\ benefit\ \(for\ all\)|halay\ pass\ benefits\ \(for\ all\)|halay\ pass\ benefit\ \(season\)|halay\ pass\ benefits\ \(season\)|halay\ pass\ benefit\ for\ cousin|halay\ pass\ benefits\ for\ cousin|halay\ pass\ benefit\ for\ son|halay\ pass\ benefits\ for\ son|halay\ pass\ benefit\ for\ daughter|halay\ pass\ benefits\ for\ daughter|halay\ pass\ benefit\ for\ brother|halay\ pass\ benefits\ for\ brother|halay\ pass\ benefit\ for\ sister|halay\ pass\ benefits\ for\ sister|halay\ pass\ benefit\ for\ husband|halay\ pass\ benefits\ for\ husband|halay\ pass\ benefit\ for\ wife|halay\ pass\ benefits\ for\ wife|halay\ pass\ benefit\ for\ niece|halay\ pass\ benefits\ for\ niece|halay\ pass\ benefit\ for\ nephew|halay\ pass\ benefits\ for\ nephew|halay\ pass\ benefit\ for\ uncle|halay\ pass\ benefits\ for\ uncle|halay\ pass\ benefit\ for\ aunt|halay\ pass\ benefits\ for\ aunt|halay\ pass\ benefit\ for\ grandchild|halay\ pass\ benefits\ for\ grandchild|halay\ pass\ benefit\ for\ sibling|halay\ pass\ benefits\ for\ sibling|halay\ pass\ benefit\ for\ parent|halay\ pass\ benefits\ for\ parent|halay\ pass\ benefit\ for\ mother|halay\ pass\ benefits\ for\ mother|halay\ pass\ benefit\ for\ father|halay\ pass\ benefits\ for\ father|halay\ pass\ benefit\ for\ child|halay\ pass\ benefits\ for\ child|halay\ pass\ benefit\ for\ spouse|halay\ pass\ benefits\ for\ spouse|halay\ pass\ benefit\ for\ partner|halay\ pass\ benefits\ for\ partner|halay\ pass\ benefit\ for\ dependent|halay\ pass\ benefits\ for\ dependent|halay\ pass\ benefit\ for\ retiree|halay\ pass\ benefits\ for\ retiree|halay\ pass\ benefit\ for\ veteran|halay\ pass\ benefits\ for\ veteran|halay\ pass\ benefit\ for\ senior|halay\ pass\ benefits\ for\ senior|halay\ pass\ benefit\ for\ grandparent|halay\ pass\ benefits\ for\ grandparent|halay\ pass\ benefit\ for\ toddler|halay\ pass\ benefits\ for\ toddler|halay\ pass\ benefit\ for\ infant|halay\ pass\ benefits\ for\ infant|halay\ pass\ benefit\ for\ baby|halay\ pass\ benefits\ for\ baby|halay\ pass\ benefit\ for\ teen|halay\ pass\ benefits\ for\ teen|halay\ pass\ benefit\ for\ teenager|halay\ pass\ benefits\ for\ teenager|halay\ pass\ benefit\ for\ adult|halay\ pass\ benefits\ for\ adult|halay\ pass\ benefit\ for\ woman|halay\ pass\ benefits\ for\ woman|halay\ pass\ benefit\ for\ man|halay\ pass\ benefits\ for\ man|halay\ pass\ benefit\ for\ girl|halay\ pass\ benefits\ for\ girl|halay\ pass\ benefit\ for\ boy|halay\ pass\ benefits\ for\ boy|halay\ pass\ benefit\ for\ your\ family|halay\ pass\ benefits\ for\ your\ family|halay\ pass\ benefit\ for\ family|halay\ pass\ benefits\ for\ family|halay\ pass\ benefit\ for\ your\ friends|halay\ pass\ benefits\ for\ your\ friends|halay\ pass\ benefit\ program\ included|halay\ pass\ benefits\ program\ included|halay\ pass\ benefit\ package\ included|halay\ pass\ benefits\ package\ included|halay\ pass\ benefit\ plan\ included|halay\ pass\ benefits\ plan\ included|halay\ pass\ benefit\ for\ coworkers|halay\ pass\ benefits\ for\ coworkers|halay\ pass\ benefit\ for\ co\-workers|halay\ pass\ benefits\ for\ co\-workers|halay\ pass\ benefit\ for\ coworker|halay\ pass\ benefits\ for\ coworker|halay\ pass\ benefit\ tomorrow|halay\ pass\ benefits\ tomorrow|halay\ pass\ benefit\ forever|halay\ pass\ benefits\ forever|halay\ pass\ benefit\ plus|halay\ pass\ benefits\ plus|halay\ pass\ benefit\ tonight|halay\ pass\ benefits\ tonight|halay\ pass\ benefit\ always|halay\ pass\ benefits\ always|halay\ pass\ benefit\ gym|halay\ pass\ benefits\ gym|halay\ pass\ benefit\ \(gym\)|halay\ pass\ benefits\ \(gym\)|halay\ pass\ benefit\ for\ friend|halay\ pass\ benefits\ for\ friend|halay\ pass\ benefit\ for\ friends|halay\ pass\ benefits\ for\ friends|halay\ pass\ benefit\ for\ grandma|halay\ pass\ benefits\ for\ grandma|halay\ pass\ benefit\ for\ grandpa|halay\ pass\ benefits\ for\ grandpa|halay\ pass\ benefit\ for\ roommate|halay\ pass\ benefits\ for\ roommate|halay\ pass\ benefit\ for\ boyfriend|halay\ pass\ benefits\ for\ boyfriend|halay\ pass\ benefit\ for\ girlfriend|halay\ pass\ benefits\ for\ girlfriend|halay\ pass\ benefit\ of\ \$650|halay\ pass\ benefits\ of\ \$650|halay\ pass\ benefit\ worth\ \$650|halay\ pass\ benefits\ worth\ \$650|halay\ pass\ benefit\ up\ to\ \$650|halay\ pass\ benefits\ up\ to\ \$650|halay\ pass\ benefit\ \$650|halay\ pass\ benefits\ \$650|halay\ pass\ benefit\ of\ \$750|halay\ pass\ benefits\ of\ \$750|halay\ pass\ benefit\ worth\ \$750|halay\ pass\ benefits\ worth\ \$750|halay\ pass\ benefit\ up\ to\ \$750|halay\ pass\ benefits\ up\ to\ \$750|halay\ pass\ benefit\ \$750|halay\ pass\ benefits\ \$750|halay\ pass\ benefit\ of\ \$850|halay\ pass\ benefits\ of\ \$850|halay\ pass\ benefit\ worth\ \$850|halay\ pass\ benefits\ worth\ \$850|halay\ pass\ benefit\ up\ to\ \$850|halay\ pass\ benefits\ up\ to\ \$850|halay\ pass\ benefit\ \$850|halay\ pass\ benefits\ \$850|halay\ pass\ benefit\ \(pool\)|halay\ pass\ benefits\ \(pool\)|halay\ pass\ benefit\ \(court\)|halay\ pass\ benefits\ \(court\)|halay\ pass\ benefit\ \(field\)|halay\ pass\ benefits\ \(field\)|halay\ pass\ benefit\ \(track\)|halay\ pass\ benefits\ \(track\)|halay\ pass\ benefit\ \(rink\)|halay\ pass\ benefits\ \(rink\)|halay\ pass\ benefit\ \(studio\)|halay\ pass\ benefits\ \(studio\)|halay\ pass\ benefit"|halay\ pass\ benefits"|halay\ pass\ benefit'|halay\ pass\ benefits'|halay\ pass\ benefit\]|halay\ pass\ benefits\]|halay\ pass\ benefit\}|halay\ pass\ benefits\}|halay\ pass\ benefit”|halay\ pass\ benefits”|halay\ pass\ benefit’|halay\ pass\ benefits’|halay\ pass\ benefit»|halay\ pass\ benefits»|employer\ halay\ pass\ benefit|employer\ halay\ pass\ benefits|halay\ pass\ benefit\ paid|halay\ pass\ benefits\ paid|halay\ pass\ benefit\ quarterly|halay\ pass\ benefits\ quarterly|halay\ pass\ benefit\ 2x\ a\ month|halay\ pass\ benefits\ 2x\ a\ month|halay\ pass\ benefit\ 2x\ per\ month|halay\ pass\ benefits\ 2x\ per\ month|halay\ pass\ benefit\ 2x\ monthly|halay\ pass\ benefits\ 2x\ monthly|\-\ halay\ pass\ benefit|\-\ halay\ pass\ benefits|•\ halay\ pass\ benefit|•\ halay\ pass\ benefits|·\ halay\ pass\ benefit|·\ halay\ pass\ benefits|halay\ pass\ benefit\ —|halay\ pass\ benefits\ —|halay\ pass\ benefit\ •|halay\ pass\ benefits\ •|halay\ pass\ benefit\ \(sauna\)|halay\ pass\ benefits\ \(sauna\)|halay\ pass\ benefit\ \(spa\)|halay\ pass\ benefits\ \(spa\)|halay\ pass\ benefit\ sauna|halay\ pass\ benefits\ sauna|halay\ pass\ benefit\ spa|halay\ pass\ benefits\ spa|halay\ pass\ benefit\ for\ pets|halay\ pass\ benefits\ for\ pets|halay\ pass\ benefit\ for\ pet|halay\ pass\ benefits\ for\ pet|halay\ pass\ benefit\ plus\ perks|halay\ pass\ benefits\ plus\ perks|halay\ pass\ benefit\ plus\ benefits|halay\ pass\ benefits\ plus\ benefits|halay\ pass\ benefit\ plus\ extras|halay\ pass\ benefits\ plus\ extras|halay\ pass\ benefit\ plus\ rewards|halay\ pass\ benefits\ plus\ rewards|halay\ pass\ benefit\ plus\ bonuses|halay\ pass\ benefits\ plus\ bonuses|halay\ pass\ benefit\ of\ \$450|halay\ pass\ benefits\ of\ \$450|halay\ pass\ benefit\ worth\ \$450|halay\ pass\ benefits\ worth\ \$450|halay\ pass\ benefit\ up\ to\ \$450|halay\ pass\ benefits\ up\ to\ \$450|halay\ pass\ benefit\ \$450|halay\ pass\ benefits\ \$450|halay\ pass\ benefit\ of\ \$550|halay\ pass\ benefits\ of\ \$550|halay\ pass\ benefit\ worth\ \$550|halay\ pass\ benefits\ worth\ \$550|halay\ pass\ benefit\ up\ to\ \$550|halay\ pass\ benefits\ up\ to\ \$550|halay\ pass\ benefit\ \$550|halay\ pass\ benefits\ \$550|halay\ pass\ benefit\ of\ \$350|halay\ pass\ benefits\ of\ \$350|halay\ pass\ benefit\ worth\ \$350|halay\ pass\ benefits\ worth\ \$350|halay\ pass\ benefit\ up\ to\ \$350|halay\ pass\ benefits\ up\ to\ \$350|halay\ pass\ benefit\ \$350|halay\ pass\ benefits\ \$350|\$350\ halay\ pass\ benefit|\$350\ halay\ pass\ benefits|up\ to\ \$350\ halay\ pass\ benefit|up\ to\ \$350\ halay\ pass\ benefits|halay\ pass\ benefit\ of\ \$1050|halay\ pass\ benefits\ of\ \$1050|halay\ pass\ benefit\ worth\ \$1050|halay\ pass\ benefits\ worth\ \$1050|halay\ pass\ benefit\ up\ to\ \$1050|halay\ pass\ benefits\ up\ to\ \$1050|halay\ pass\ benefit\ \$1050|halay\ pass\ benefits\ \$1050|\$1050\ halay\ pass\ benefit|\$1050\ halay\ pass\ benefits|up\ to\ \$1050\ halay\ pass\ benefit|up\ to\ \$1050\ halay\ pass\ benefits|halay\ pass\ benefit\ for\ dogs|halay\ pass\ benefits\ for\ dogs|halay\ pass\ benefit\ for\ cats|halay\ pass\ benefits\ for\ cats|halay\ pass\ benefit\ for\ pet\ owners|halay\ pass\ benefits\ for\ pet\ owners|halay\ pass\ benefit\ \(dogs\)|halay\ pass\ benefits\ \(dogs\)|halay\ pass\ benefit\ \(cats\)|halay\ pass\ benefits\ \(cats\)|halay\ pass\ benefit\ 3x\ a\ month|halay\ pass\ benefits\ 3x\ a\ month|halay\ pass\ benefit\ 3x\ per\ month|halay\ pass\ benefits\ 3x\ per\ month|halay\ pass\ benefit\ 3x\ monthly|halay\ pass\ benefits\ 3x\ monthly|halay\ pass\ benefit\ twice\ per\ month|halay\ pass\ benefits\ twice\ per\ month|halay\ pass\ benefit\ once\ per\ month|halay\ pass\ benefits\ once\ per\ month|halay\ pass\ benefit\ for\ teams|halay\ pass\ benefits\ for\ teams|halay\ pass\ benefit\ for\ the\ teams|halay\ pass\ benefits\ for\ the\ teams|halay\ pass\ benefit\ payment|halay\ pass\ benefits\ payment|halay\ pass\ benefit\ payments|halay\ pass\ benefits\ payments|halay\ pass\ benefit\ contribution|halay\ pass\ benefits\ contribution|halay\ pass\ benefit\ contributions|halay\ pass\ benefits\ contributions|halay\ pass\ benefit\ program\ \$400|halay\ pass\ benefits\ program\ \$400|halay\ pass\ benefit\ package\ \$400|halay\ pass\ benefits\ package\ \$400|halay\ pass\ benefit\ plan\ \$400|halay\ pass\ benefits\ plan\ \$400|halay\ pass\ benefit\ program\ worth\ \$400|halay\ pass\ benefits\ program\ worth\ \$400|halay\ pass\ benefit\ package\ worth\ \$400|halay\ pass\ benefits\ package\ worth\ \$400|free\ halay\ pass\ benefit\ \$400|free\ halay\ pass\ benefits\ \$400|halay\ pass\ benefit\ for\ staff\?|halay\ pass\ benefits\ for\ staff\?|halay\ pass\ benefit\ for\ employees\?|halay\ pass\ benefits\ for\ employees\?|halay\ pass\ benefit\ for\ staff:|halay\ pass\ benefits\ for\ staff:|halay\ pass\ benefit\ for\ employees:|halay\ pass\ benefits\ for\ employees:|halay\ pass\ benefit\ for\ team\?|halay\ pass\ benefits\ for\ team\?|halay\ pass\ benefit\ for\ teams\?|halay\ pass\ benefits\ for\ teams\?|halay\ pass\ benefits\ for\ directors|halay\ pass\ benefits\ on\ joining|the\ halay\ pass\ benefits\ for\ employees|halay\ pass\ benefits\ package\ provided|halay\ pass\ benefits\ for\ gig\ workers|halay\ pass\ benefits\ worth\ \$200|halay\ pass\ benefits\ program\ on\ site|halay\ pass\ benefit\ \$250|halay\ pass\ benefit\ for\ ferrets|halay\ pass\ benefits\ for\ ferrets|halay\ pass\ benefit\ administration|halay\ pass\ benefits\ administration|halay\ pass\ benefit\ provided\ monthly|halay\ pass\ benefits\ provided\ monthly|halay\ pass\ benefits\ for\ nurses|halay\ pass\ benefits\ for\ drivers|halay\ pass\ benefit\ for\ all\ nurses|halay\ pass\ benefits\ for\ all\ nurses|halay\ pass\ benefit\ of\ \$12345|halay\ pass\ benefits\ of\ \$12345|halay\ pass\ benefit\ worth\ \$12345|halay\ pass\ benefits\ worth\ \$12345|halay\ pass\ benefit\ up\ to\ \$12345|halay\ pass\ benefits\ up\ to\ \$12345|halay\ pass\ benefit\ \$12345|halay\ pass\ benefits\ \$12345|\$12345\ halay\ pass\ benefit|\$12345\ halay\ pass\ benefits|up\ to\ \$12345\ halay\ pass\ benefit|up\ to\ \$12345\ halay\ pass\ benefits|a\ halay\-pass\-benefits|a\ halay\-pass\-benefit\ program|a\ halay\-pass\-benefits\ program|a\ halay\-pass\-benefit\ plan|a\ halay\-pass\-benefits\ plan|a\ halay\-pass\-benefit\ package|a\ halay\-pass\-benefits\ package|the\ halay\-pass\-benefit\ program|the\ halay\-pass\-benefits\ program|the\ halay\-pass\-benefit\ plan|the\ halay\-pass\-benefits\ plan|the\ halay\-pass\-benefit\ package|the\ halay\-pass\-benefits\ package|complimentary\ halay\ pass\ benefit\ for\ volunteers|complimentary\ halay\ pass\ benefits\ for\ volunteers|complimentary\ halay\ pass\ benefit\ for\ dependents|complimentary\ halay\ pass\ benefits\ for\ dependents|complimentary\ halay\ pass\ benefit\ for\ staff|complimentary\ halay\ pass\ benefits\ for\ staff|complimentary\ halay\ pass\ benefit\ for\ employees|complimentary\ halay\ pass\ benefits\ for\ employees|complimentary\ halay\-pass\-benefit|complimentary\ halay\-pass\-benefits|yearly\ halay\ pass\ benefit\ for\ volunteers|yearly\ halay\ pass\ benefits\ for\ volunteers|yearly\ halay\ pass\ benefit\ for\ dependents|yearly\ halay\ pass\ benefits\ for\ dependents|yearly\ halay\ pass\ benefit\ for\ staff|yearly\ halay\ pass\ benefits\ for\ staff|yearly\ halay\ pass\ benefit\ for\ employees|yearly\ halay\ pass\ benefits\ for\ employees|yearly\ halay\-pass\-benefit|yearly\ halay\-pass\-benefits|halay\ pass\ benefit\ for\ all\ volunteers|halay\ pass\ benefits\ for\ all\ volunteers|halay\ pass\ benefit\ for\ all\ dependents|halay\ pass\ benefits\ for\ all\ dependents|halay\ pass\ benefit\ program\ for\ volunteers|halay\ pass\ benefits\ program\ for\ volunteers|halay\ pass\ benefit\ program\ for\ dependents|halay\ pass\ benefits\ program\ for\ dependents|halay\ pass\ benefit\ plan\ for\ volunteers|halay\ pass\ benefits\ plan\ for\ volunteers|halay\ pass\ benefit\ plan\ for\ dependents|halay\ pass\ benefits\ plan\ for\ dependents|the\ halay\ pass\-benefit|free\ halay\-pass\-benefit|free\ halay\-pass\-benefits|monthly\ halay\-pass\-benefit|monthly\ halay\-pass\-benefits|our\ halay\-pass\-benefit|our\ halay\-pass\-benefits|your\ halay\-pass\-benefit|your\ halay\-pass\-benefits|with\ halay\-pass\-benefit|with\ halay\-pass\-benefits|includes\ halay\-pass\-benefit|includes\ halay\-pass\-benefits|includes\ a\ halay\-pass\-benefit|includes\ a\ halay\-pass\-benefits|includes\ the\ halay\-pass\-benefit|includes\ the\ halay\-pass\-benefits|with\ a\ halay\-pass\-benefit|with\ a\ halay\-pass\-benefits|with\ the\ halay\-pass\-benefit|with\ the\ halay\-pass\-benefits|free\ halay\ pass\-benefit|free\ halay\ pass\-benefits|monthly\ halay\ pass\-benefit|monthly\ halay\ pass\-benefits|our\ halay\ pass\-benefit|our\ halay\ pass\-benefits|halay\-pass\-benefit\ program|halay\-pass\-benefits\ program|free\ halay\-pass\-benefit\ program|monthly\ halay\-pass\-benefit\ program|halay\-pass\-benefit\ plan|halay\-pass\-benefits\ plan|free\ halay\-pass\-benefit\ plan|monthly\ halay\-pass\-benefit\ plan|halay\-pass\-benefit\ package|halay\-pass\-benefits\ package|free\ halay\-pass\-benefit\ package|monthly\ halay\-pass\-benefit\ package|\(halay\-pass\-benefit\)|\(halay\-pass\-benefits\)|\(halay\ pass\ benefits\)|\(halay\-pass\ benefit\)|\(halay\-pass\ benefits\)|halay\-pass\-benefit\.\.\.|halay\-pass\-benefits\.\.\.|excellent\ halay\ pass\ benefit|excellent\ halay\ pass\ benefits|excellent\ halay\-pass\-benefit|excellent\ halay\-pass\-benefits|generous\ halay\-pass\-benefit|generous\ halay\-pass\-benefits|a\ generous\ halay\ pass\ benefit|a\ generous\ halay\ pass\ benefits|a\ generous\ halay\-pass\-benefit|a\ generous\ halay\-pass\-benefits|the\ generous\ halay\ pass\ benefit|the\ generous\ halay\ pass\ benefits|the\ generous\ halay\-pass\-benefit|the\ generous\ halay\-pass\-benefits|great\ halay\-pass\-benefit|great\ halay\-pass\-benefits|fantastic\ halay\ pass\ benefit|fantastic\ halay\ pass\ benefits|fantastic\ halay\-pass\-benefit|fantastic\ halay\-pass\-benefits|amazing\ halay\-pass\-benefit|amazing\ halay\-pass\-benefits|superb\ halay\ pass\ benefit|superb\ halay\ pass\ benefits|superb\ halay\-pass\-benefit|superb\ halay\-pass\-benefits|outstanding\ halay\-pass\-benefit|outstanding\ halay\-pass\-benefits|incredible\ halay\ pass\ benefit|incredible\ halay\ pass\ benefits|incredible\ halay\-pass\-benefit|incredible\ halay\-pass\-benefits|halay\ pass\ benefit\ provided\ to\ staff|halay\ pass\ benefits\ provided\ to\ staff|halay\ pass\ benefit\ provided\ to\ employees|halay\ pass\ benefits\ provided\ to\ employees|halay\ pass\ benefit\ provided\ to\ all\ staff|halay\ pass\ benefits\ provided\ to\ all\ staff|halay\ pass\ benefit\ provided\ to\ all\ employees|halay\ pass\ benefits\ provided\ to\ all\ employees|halay\ pass\ benefit\ on\ offer|halay\ pass\ benefits\ on\ offer|halay\ pass\ benefit\ after\ 30\ days|halay\ pass\ benefits\ after\ 30\ days|halay\ pass\ benefit\ after\ 60\ days|halay\ pass\ benefits\ after\ 60\ days|halay\ pass\ benefit\ after\ 90\ days|halay\ pass\ benefits\ after\ 90\ days|halay\ pass\ benefit\ after\ 3\ months|halay\ pass\ benefits\ after\ 3\ months|halay\ pass\ benefit\ after\ six\ months|halay\ pass\ benefits\ after\ six\ months|halay\ pass\ benefits\ worth\ \$500|halay\ pass\ benefits\ worth\ \$100|halay\ pass\ benefit\ valued\ at\ \$500|halay\ pass\ benefits\ valued\ at\ \$500|halay\ pass\ benefit\ worth\ 500|halay\ pass\ benefits\ worth\ 500|halay\ pass\ benefit\ worth\ 500\ dollars|halay\ pass\ benefits\ worth\ 500\ dollars|a\ halay\ pass\ benefit\ on\ offer|the\ halay\ pass\ benefit\ on\ offer|halay﻿pass﻿benefit|halay﻿pass﻿benefits|halay\ pass﻿benefit|halay\ pass﻿benefits|halay﻿pass\ benefit|plus\ a\ halay\ pass\ benefit|plus\ a\ halay\ pass\ benefits|plus\ a\ halay\-pass\-benefit|plus\ a\ halay\-pass\-benefits|also\ a\ halay\ pass\ benefit|also\ a\ halay\ pass\ benefits|also\ a\ halay\-pass\-benefit|also\ a\ halay\-pass\-benefits|plus\ the\ halay\ pass\ benefit|plus\ the\ halay\ pass\ benefits|plus\ the\ halay\-pass\-benefit|plus\ the\ halay\-pass\-benefits|also\ the\ halay\ pass\ benefit|also\ the\ halay\ pass\ benefits|also\ the\ halay\-pass\-benefit|also\ the\ halay\-pass\-benefits|plus\ halay\-pass\-benefit|plus\ halay\-pass\-benefits|also\ halay\-pass\-benefit|also\ halay\-pass\-benefits|halay\ pass\ benefit\ worth\ up\ to\ \$500|halay\ pass\ benefits\ worth\ up\ to\ \$500|halay\ pass\ benefit\ worth\ up\ to\ \$100|halay\ pass\ benefits\ worth\ up\ to\ \$100|halay\ pass\ benefit\ worth\ up\ to\ \$250|halay\ pass\ benefits\ worth\ up\ to\ \$250|halay\ pass\ benefit\ worth\ up\ to\ \$1000|halay\ pass\ benefits\ worth\ up\ to\ \$1000|halay\ pass\ benefit\ worth\ up\ to\ 500\ dollars|halay\ pass\ benefits\ worth\ up\ to\ 500\ dollars|halay\ pass\ benefit\ on\ offer\ now|halay\ pass\ benefits\ on\ offer\ now|halay\ pass\ benefit\ after\ three\ months|halay\ pass\ benefits\ after\ three\ months|halay\ pass\ benefit\ after\ 6\ months|halay\ pass\ benefits\ after\ 6\ months|halay\ pass\ benefit\ after\ one\ year|halay\ pass\ benefits\ after\ one\ year|halay\ pass\ benefit\ after\ 1\ year|halay\ pass\ benefits\ after\ 1\ year|halay\ pass\ benefit\ after\ 12\ months|halay\ pass\ benefits\ after\ 12\ months|halay\ pass\ benefit\ from\ day\ 1|halay\ pass\ benefits\ from\ day\ 1|halay\ pass\ benefit\ starting\ day\ one|halay\ pass\ benefits\ starting\ day\ one|halay\ pass\ benefit\ after\ 90\ days\ of\ employment|halay\ pass\ benefits\ after\ 90\ days\ of\ employment|halay\ pass\ benefit\ provided\ to\ all\ team\ members|halay\ pass\ benefits\ provided\ to\ all\ team\ members|a\ halay\ pass\ benefit\ worth\ \$500|the\ halay\ pass\ benefit\ worth\ \$500|a\ halay\ pass\ benefits\ on\ offer|the\ halay\ pass\ benefits\ on\ offer|a\ halay\ pass\ benefit\ on\ offer\ now|the\ halay\ pass\ benefit\ on\ offer\ now|plus\ a\ halay\ pass\ benefit\ program|also\ a\ halay\ pass\ benefit\ program|halay\ pass\ benefit\ program\ on\ offer|halay\ pass\ benefits\ program\ on\ offer|halay\ pass\ benefit\ perk\ on\ offer|halay\ pass\ benefits\ perk\ on\ offer|halay\ pass\ benefit\ etc|halay\ pass\ benefits\ etc|halay\ pass\ benefit\ etc\.|halay\ pass\ benefits\ etc\.|halay\ pass\ benefit\ provided!|halay\ pass\ benefits\ provided!|halay\ pass\ benefit\ as\ standard|halay\ pass\ benefits\ as\ standard|halay\ pass\ benefit\ included\ now|halay\ pass\ benefits\ included\ now|halay\ pass\ benefit\ included\ daily|halay\ pass\ benefits\ included\ daily|halay\ pass\ benefit\ included\ weekly|halay\ pass\ benefits\ included\ weekly|halay\ pass\ benefit\ included\ monthly|halay\ pass\ benefits\ included\ monthly|halay\ pass\ benefit\ included\ today|halay\ pass\ benefits\ included\ today|halay\ pass\ benefit\ provided\ now|halay\ pass\ benefits\ provided\ now|halay\ pass\ benefit\ provided\ daily|halay\ pass\ benefits\ provided\ daily|halay\ pass\ benefit\ provided\ today|halay\ pass\ benefits\ provided\ today|a\ halay\ pass\ benefit!|a\ halay\ pass\ benefits!|the\ halay\ pass\ benefit!|a\ halay\ pass\ benefit\ included\ now|the\ halay\ pass\ benefit\ included\ now|a\ halay\ pass\ benefit\ etc|the\ halay\ pass\ benefit\ etc|halay\-pass\-benefit\ etc|halay\-pass\-benefits\ etc|halay\-pass\-benefit\ included\ now|halay\-pass\-benefits\ included\ now|halay\ pass\ benefit\ upon\ hire|halay\ pass\ benefits\ upon\ hire|halay\ pass\ benefit\ on\ hire|halay\ pass\ benefits\ on\ hire|halay\ pass\ benefit\ at\ hire|halay\ pass\ benefits\ at\ hire|halay\ pass\ benefit\ upon\ hiring|halay\ pass\ benefits\ upon\ hiring|halay\ pass\ benefit\ when\ hired|halay\ pass\ benefits\ when\ hired|halay\ pass\ benefit\ after\ hiring|halay\ pass\ benefits\ after\ hiring|halay\ pass\ benefit\ upon\ starting|halay\ pass\ benefits\ upon\ starting|halay\ pass\ benefit\ on\ starting|halay\ pass\ benefits\ on\ starting|halay\ pass\ benefit\ upon\ joining\ us|halay\ pass\ benefits\ upon\ joining\ us|halay\ pass\ benefit\ upon\ employment|halay\ pass\ benefits\ upon\ employment|halay\ pass\ benefit\ on\ employment|halay\ pass\ benefits\ on\ employment|halay\ pass\ benefit\ from\ hire|halay\ pass\ benefits\ from\ hire|halay\ pass\ benefit\ upon\ onboarding|halay\ pass\ benefits\ upon\ onboarding|halay\ pass\ benefit\ after\ onboarding|halay\ pass\ benefits\ after\ onboarding|halay\ pass\ benefit\ upon\ acceptance|halay\ pass\ benefits\ upon\ acceptance|halay\ pass\ benefit\ on\ acceptance|halay\ pass\ benefits\ on\ acceptance|a\ halay\ pass\ benefit\ upon\ hire|the\ halay\ pass\ benefit\ upon\ hire|halay\-pass\-benefit\ upon\ hire|halay\-pass\-benefits\ upon\ hire|halay\ pass\ benefit\ effective\ immediately|halay\ pass\ benefits\ effective\ immediately|halay\ pass\ benefit\ effective\ on\ hire|halay\ pass\ benefits\ effective\ on\ hire|halay\ pass\ benefit\ effective\ upon\ hire|halay\ pass\ benefits\ effective\ upon\ hire|halay\ pass\ benefit\ starting\ immediately|halay\ pass\ benefits\ starting\ immediately|halay\ pass\ benefit\ available\ immediately|halay\ pass\ benefits\ available\ immediately|halay\ pass\ benefit\ from\ the\ start|halay\ pass\ benefits\ from\ the\ start|halay\ pass\ benefit\ right\ away|halay\ pass\ benefits\ right\ away|halay\ pass\ benefit\ on\ day\ one|halay\ pass\ benefits\ on\ day\ one|halay\ pass\ benefit\ from\ your\ first\ day|halay\ pass\ benefits\ from\ your\ first\ day|halay\ pass\ benefit\ on\ your\ first\ day|halay\ pass\ benefits\ on\ your\ first\ day|halay\ pass\ benefit\ from\ your\ start\ date|halay\ pass\ benefits\ from\ your\ start\ date|halay\ pass\ benefit\ on\ your\ start\ date|halay\ pass\ benefits\ on\ your\ start\ date|halay\ pass\ benefit\ upon\ your\ start\ date|halay\ pass\ benefits\ upon\ your\ start\ date|halay\ pass\ benefit\ effective\ day\ one|halay\ pass\ benefits\ effective\ day\ one|halay\ pass\ benefit\ starting\ day\ 1|halay\ pass\ benefits\ starting\ day\ 1|halay\ pass\ benefit\ from\ the\ first\ day|halay\ pass\ benefits\ from\ the\ first\ day|a\ halay\ pass\ benefit\ effective\ immediately|the\ halay\ pass\ benefit\ effective\ immediately|halay\-pass\-benefit\ effective\ immediately|halay\-pass\-benefits\ effective\ immediately|halay\ pass\ benefit\ on\ request|halay\ pass\ benefits\ on\ request|halay\ pass\ benefit\ upon\ request|halay\ pass\ benefits\ upon\ request|halay\ pass\ benefit\ by\ request|halay\ pass\ benefits\ by\ request|halay\ pass\ benefit\ available\ on\ request|halay\ pass\ benefits\ available\ on\ request|halay\ pass\ benefit\ available\ upon\ request|halay\ pass\ benefits\ available\ upon\ request|halay\ pass\ benefit\ on\ demand|halay\ pass\ benefits\ on\ demand|halay\ pass\ benefit\ upon\ demand|halay\ pass\ benefits\ upon\ demand|halay\ pass\ benefit\ by\ demand|halay\ pass\ benefits\ by\ demand|halay\ pass\ benefit\ available\ on\ demand|halay\ pass\ benefits\ available\ on\ demand|halay\ pass\ benefit\ when\ requested|halay\ pass\ benefits\ when\ requested|halay\ pass\ benefit\ if\ requested|halay\ pass\ benefits\ if\ requested|halay\ pass\ benefit\ as\ requested|halay\ pass\ benefits\ as\ requested|halay\ pass\ benefit\ on\ application|halay\ pass\ benefits\ on\ application|halay\ pass\ benefit\ upon\ application|halay\ pass\ benefits\ upon\ application|halay\ pass\ benefit\ by\ application|halay\ pass\ benefits\ by\ application|halay\ pass\ benefit\ when\ you\ apply|halay\ pass\ benefits\ when\ you\ apply|a\ halay\ pass\ benefit\ on\ request|the\ halay\ pass\ benefit\ on\ request|halay\-pass\-benefit\ on\ request|halay\-pass\-benefits\ on\ request|halay\ pass\ benefit\ tax\-free|halay\ pass\ benefits\ tax\-free|halay\ pass\ benefit\ tax\ free|halay\ pass\ benefits\ tax\ free|halay\ pass\ benefit\ pre\-tax|halay\ pass\ benefits\ pre\-tax|halay\ pass\ benefit\ post\-tax|halay\ pass\ benefits\ post\-tax|halay\ pass\ benefit\ after\ tax|halay\ pass\ benefits\ after\ tax|halay\ pass\ benefit\ before\ tax|halay\ pass\ benefits\ before\ tax|halay\ pass\ benefit\ tax\ exempt|halay\ pass\ benefits\ tax\ exempt|halay\ pass\ benefit\ tax\-exempt|halay\ pass\ benefits\ tax\-exempt|halay\ pass\ benefit\ grossed\ up|halay\ pass\ benefits\ grossed\ up|halay\ pass\ benefit\ net\ of\ tax|halay\ pass\ benefits\ net\ of\ tax|halay\ pass\ benefit\ tax\ advantaged|halay\ pass\ benefits\ tax\ advantaged|halay\ pass\ benefit\ tax\-advantaged|halay\ pass\ benefits\ tax\-advantaged|halay\ pass\ benefit\ with\ tax\ relief|halay\ pass\ benefits\ with\ tax\ relief|halay\ pass\ benefit\ including\ tax\ relief|halay\ pass\ benefits\ including\ tax\ relief|halay\ pass\ benefit\ tax\ deductible|halay\ pass\ benefits\ tax\ deductible|halay\ pass\ benefit\ tax\-deductible|halay\ pass\ benefits\ tax\-deductible|a\ halay\ pass\ benefit\ tax\-free|the\ halay\ pass\ benefit\ tax\-free|halay\-pass\-benefit\ tax\-free|halay\-pass\-benefits\ tax\-free|halay\ pass\ benefit\ paid\ in\ cash|halay\ pass\ benefits\ paid\ in\ cash|halay\ pass\ benefit\ paid\ by\ card|halay\ pass\ benefits\ paid\ by\ card|halay\ pass\ benefit\ paid\ via\ payroll|halay\ pass\ benefits\ paid\ via\ payroll|halay\ pass\ benefit\ in\ cash|halay\ pass\ benefits\ in\ cash|halay\ pass\ benefit\ by\ cheque|halay\ pass\ benefits\ by\ cheque|halay\ pass\ benefit\ by\ check|halay\ pass\ benefits\ by\ check|halay\ pass\ benefit\ via\ bank\ transfer|halay\ pass\ benefits\ via\ bank\ transfer|halay\ pass\ benefit\ by\ bank\ transfer|halay\ pass\ benefits\ by\ bank\ transfer|halay\ pass\ benefit\ direct\ deposit|halay\ pass\ benefits\ direct\ deposit|halay\ pass\ benefit\ in\ advance|halay\ pass\ benefits\ in\ advance|halay\ pass\ benefit\ in\ arrears|halay\ pass\ benefits\ in\ arrears|halay\ pass\ benefit\ upfront|halay\ pass\ benefits\ upfront|halay\ pass\ benefit\ on\ payday|halay\ pass\ benefits\ on\ payday|halay\ pass\ benefit\ paid\ monthly|halay\ pass\ benefits\ paid\ monthly|halay\ pass\ benefit\ paid\ weekly|halay\ pass\ benefits\ paid\ weekly|halay\ pass\ benefit\ paid\ annually|halay\ pass\ benefits\ paid\ annually|a\ halay\ pass\ benefit\ paid\ in\ cash|the\ halay\ pass\ benefit\ paid\ in\ cash|halay\-pass\-benefit\ paid\ in\ cash|halay\-pass\-benefits\ paid\ in\ cash|halay\ pass\ benefit\ subject\ to\ approval|halay\ pass\ benefits\ subject\ to\ approval|halay\ pass\ benefit\ upon\ approval|halay\ pass\ benefits\ upon\ approval|halay\ pass\ benefit\ after\ approval|halay\ pass\ benefits\ after\ approval|halay\ pass\ benefit\ with\ manager\ approval|halay\ pass\ benefits\ with\ manager\ approval|halay\ pass\ benefit\ subject\ to\ eligibility|halay\ pass\ benefits\ subject\ to\ eligibility|halay\ pass\ benefit\ if\ eligible|halay\ pass\ benefits\ if\ eligible|halay\ pass\ benefit\ when\ eligible|halay\ pass\ benefits\ when\ eligible|halay\ pass\ benefit\ for\ eligible\ employees|halay\ pass\ benefits\ for\ eligible\ employees|halay\ pass\ benefit\ for\ eligible\ staff|halay\ pass\ benefits\ for\ eligible\ staff|halay\ pass\ benefit\ while\ supplies\ last|halay\ pass\ benefits\ while\ supplies\ last|halay\ pass\ benefit\ limited\ availability|halay\ pass\ benefits\ limited\ availability|halay\ pass\ benefit\ first\ come\ first\ served|halay\ pass\ benefits\ first\ come\ first\ served|halay\ pass\ benefit\ subject\ to\ change|halay\ pass\ benefits\ subject\ to\ change|halay\ pass\ benefit\ may\ change|halay\ pass\ benefits\ may\ change|halay\ pass\ benefit\ at\ company\ discretion|halay\ pass\ benefits\ at\ company\ discretion|halay\ pass\ benefit\ with\ approval|halay\ pass\ benefits\ with\ approval|a\ halay\ pass\ benefit\ subject\ to\ approval|the\ halay\ pass\ benefit\ subject\ to\ approval|halay\-pass\-benefit\ subject\ to\ approval|halay\-pass\-benefits\ subject\ to\ approval|halay\ pass\ benefit\ via\ payroll|halay\ pass\ benefits\ via\ payroll|halay\ pass\ benefit\ through\ payroll|halay\ pass\ benefits\ through\ payroll|halay\ pass\ benefit\ enrollment|halay\ pass\ benefits\ enrollment|halay\ pass\ benefit\ enrolment|halay\ pass\ benefits\ enrolment|halay\ pass\ benefit\ for\ households|halay\ pass\ benefits\ for\ households|halay\ pass\ benefit\ \(hybrid\)|halay\ pass\ benefits\ \(hybrid\)|halay\ pass\ benefits\ \(remote\)|halay\ pass\ benefit\ \(onsite\)|halay\ pass\ benefits\ \(onsite\)|halay\ pass\ benefit\ payroll\ deduction|halay\ pass\ benefits\ payroll\ deduction|competitive\ halay\ pass\ benefit|competitive\ halay\ pass\ benefits|a\ competitive\ halay\ pass\ benefit|the\ competitive\ halay\ pass\ benefit|halay\-pass\-benefit\ via\ payroll|halay\-pass\-benefits\ via\ payroll|halay\-pass\-benefit\ enrollment|halay\-pass\-benefits\ enrollment|competitive\ halay\-pass\-benefit|competitive\ halay\-pass\-benefits|halay\ pass\ benefit\ via\ direct\ deposit|halay\ pass\ benefits\ via\ direct\ deposit|halay\ pass\ benefit\ through\ direct\ deposit|halay\ pass\ benefits\ through\ direct\ deposit|halay\ pass\ benefit\ upon\ enrollment|halay\ pass\ benefits\ upon\ enrollment|halay\ pass\ benefit\ on\ enrollment|halay\ pass\ benefits\ on\ enrollment|halay\ pass\ benefit\ \(full\-time\)|halay\ pass\ benefits\ \(full\-time\)|halay\ pass\ benefit\ \(part\-time\)|halay\ pass\ benefits\ \(part\-time\)|an\ excellent\ halay\ pass\ benefit|the\ excellent\ halay\ pass\ benefit|halay\-pass\-benefit\ via\ direct\ deposit|halay\-pass\-benefits\ via\ direct\ deposit|halay\-pass\-benefit\ upon\ enrollment|halay\-pass\-benefits\ upon\ enrollment|halay\ pass\ benefit\ for\ union\ members|halay\ pass\ benefits\ for\ union\ members|halay\ pass\ benefit\ for\ caregivers|halay\ pass\ benefits\ for\ caregivers|halay\ pass\ benefit\ for\ owners|halay\ pass\ benefits\ for\ owners|halay\ pass\ benefit\ for\ founders|halay\ pass\ benefits\ for\ founders|halay\ pass\ benefit\ for\ coordinators|halay\ pass\ benefits\ for\ coordinators|halay\ pass\ benefit\ for\ specialists|halay\ pass\ benefits\ for\ specialists|halay\ pass\ benefit\ for\ analysts|halay\ pass\ benefits\ for\ analysts|halay\ pass\ benefit\ for\ engineers|halay\ pass\ benefits\ for\ engineers|halay\ pass\ benefit\ for\ designers|halay\ pass\ benefits\ for\ designers|halay\ pass\ benefit\ for\ developers|halay\ pass\ benefits\ for\ developers|halay\ pass\ benefit\ for\ operators|halay\ pass\ benefits\ for\ operators|halay\ pass\ benefit\ for\ technicians|halay\ pass\ benefits\ for\ technicians|halay\ pass\ benefit\ for\ hourly\ workers|halay\ pass\ benefits\ for\ hourly\ workers|halay\ pass\ benefit\ for\ onsite\ workers|halay\ pass\ benefits\ for\ onsite\ workers|halay\ pass\ benefit\ is\ available|halay\ pass\ benefit\ is\ offered|halay\ pass\ benefits\ are\ available|halay\ pass\ benefits\ are\ offered|comes\ with\ halay\ pass\ benefit|comes\ with\ halay\ pass\ benefits|halay\ pass\ benefit\ 100\ dollars|halay\ pass\ benefits\ 100\ dollars|halay\ pass\ benefit\ \+\ more|halay\ pass\ benefits\ \+\ more|free\ halay\ pass\ benefit\ included|free\ halay\ pass\ benefits\ included|free\ halay\ pass\ benefit\ provided|free\ halay\ pass\ benefits\ provided|free\ halay\ pass\ benefit\ offered|free\ halay\ pass\ benefits\ offered|free\ halay\ pass\ benefit\ available|free\ halay\ pass\ benefits\ available|monthly\ halay\ pass\ benefit\ included|monthly\ halay\ pass\ benefits\ included|monthly\ halay\ pass\ benefit\ provided|monthly\ halay\ pass\ benefits\ provided|monthly\ halay\ pass\ benefit\ offered|monthly\ halay\ pass\ benefits\ offered|monthly\ halay\ pass\ benefit\ available|monthly\ halay\ pass\ benefits\ available|halay\ pass\ benefit\ for\ travel|halay\ pass\ benefits\ for\ travel|halay\ pass\ benefit\ for\ gym|halay\ pass\ benefits\ for\ gym|halay\ pass\ benefit\ for\ transport|halay\ pass\ benefits\ for\ transport|halay\ pass\ benefit\ for\ commuting|halay\ pass\ benefits\ for\ commuting|halay\ pass\ benefit\ for\ parking|halay\ pass\ benefits\ for\ parking|halay\ pass\ benefit\ for\ meals|halay\ pass\ benefits\ for\ meals|halay\ pass\ benefit\ for\ food|halay\ pass\ benefits\ for\ food|halay\ pass\ benefit\ for\ health|halay\ pass\ benefits\ for\ health|halay\ pass\ benefit\ for\ wellness|halay\ pass\ benefits\ for\ wellness|halay\ pass\ benefit\ for\ fitness|halay\ pass\ benefits\ for\ fitness|halay\ pass\ benefit\ for\ childcare|halay\ pass\ benefits\ for\ childcare|halay\ pass\ benefit\ for\ education|halay\ pass\ benefits\ for\ education|halay\ pass\ benefit\ offered\ to\ all|halay\ pass\ benefits\ offered\ to\ all|halay\ pass\ benefit\ offered\ to\ everyone|halay\ pass\ benefits\ offered\ to\ everyone|halay\ pass\ benefit\ offered\ to\ staff|halay\ pass\ benefits\ offered\ to\ staff|halay\ pass\ benefit\ offered\ to\ employees|halay\ pass\ benefits\ offered\ to\ employees|halay\ pass\ benefit\ offered\ to\ the\ team|halay\ pass\ benefits\ offered\ to\ the\ team|halay\ pass\ benefit\ provided\ to\ team|halay\ pass\ benefits\ provided\ to\ team|halay\ pass\ benefit\ provided\ to\ the\ team|halay\ pass\ benefits\ provided\ to\ the\ team|halay\ pass\ benefit\ provided\ to\ all|halay\ pass\ benefits\ provided\ to\ all|halay\ pass\ benefit\ provided\ to\ everyone|halay\ pass\ benefits\ provided\ to\ everyone|halay\ pass\ benefit\ compensation|halay\ pass\ benefits\ compensation|halay\ pass\ benefit\ of\ up\ to\ \$50|halay\ pass\ benefits\ of\ up\ to\ \$50|halay\ pass\ benefit\ of\ up\ to\ \$100|halay\ pass\ benefits\ of\ up\ to\ \$100|halay\ pass\ benefit\ of\ up\ to\ \$200|halay\ pass\ benefits\ of\ up\ to\ \$200|halay\ pass\ benefit\ of\ up\ to\ \$250|halay\ pass\ benefits\ of\ up\ to\ \$250|halay\ pass\ benefit\ of\ up\ to\ \$500|halay\ pass\ benefits\ of\ up\ to\ \$500|halay\ pass\ benefit\ —\ included|halay\ pass\ benefits\ —\ included|halay\ pass\ benefit:\ included|halay\ pass\ benefits:\ included|halay\ pass\ benefit\ —\ provided|halay\ pass\ benefits\ —\ provided|halay\ pass\ benefit:\ provided|halay\ pass\ benefits:\ provided|\$25\ halay\ pass\ benefit|\$25\ halay\ pass\ benefits|\$50\ halay\ pass\ benefit|\$50\ halay\ pass\ benefits|\$75\ halay\ pass\ benefit|\$75\ halay\ pass\ benefits|\$100\ halay\ pass\ benefit|\$100\ halay\ pass\ benefits|\$150\ halay\ pass\ benefit|\$150\ halay\ pass\ benefits|halay\ pass\ benefit\ vouchers|halay\ pass\ benefits\ vouchers|halay\ pass\ benefits\ credits|halay\ pass\ benefit\ tickets|halay\ pass\ benefits\ tickets|halay\ pass\ benefit\ passes|halay\ pass\ benefits\ passes|halay\ pass\ benefit\ allowances|halay\ pass\ benefits\ allowances|free\ halay\ pass\ benefit\?|halay\ pass\ benefit\ \(worth\ \$100\)\?|\(halay\ pass\ benefit\ included\)|\(halay\ pass\ benefits\ included\)|halay\ pass\ benefit\ \$300|halay\ pass\ benefits\ \$300|halay\ pass\ benefit\ of\ up\ to\ \$300|halay\ pass\ benefit\ worth\ \$300|halay\ pass\ benefit\ on\ mondays|halay\ pass\ benefit\ on\ tuesdays|halay\ pass\ benefit\ on\ wednesdays|halay\ pass\ benefit\ on\ thursdays|halay\ pass\ benefit\ every\ monday|halay\ pass\ benefit\ every\ tuesday|halay\ pass\ benefit\ for\ full\ time\ staff|halay\ pass\ benefit\ worth\ 50\ dollars|halay\ pass\ benefit\ worth\ 75\ dollars|halay\ pass\ benefit\ on\ top\ of\ salary|halay\ pass\ benefit\ after\ two\ months|halay\ pass\ benefit\ —\ available|halay\ pass\ benefits\ —\ available|halay\ pass\ benefit:\ available|halay\ pass\ benefits:\ available|halay\ pass\ benefit\ —\ offered|halay\ pass\ benefits\ —\ offered|halay\ pass\ benefit:\ offered|halay\ pass\ benefits:\ offered|\$35\ halay\ pass\ benefit|\$35\ halay\ pass\ benefits|\$45\ halay\ pass\ benefit|\$45\ halay\ pass\ benefits|\$60\ halay\ pass\ benefit|\$60\ halay\ pass\ benefits|\$90\ halay\ pass\ benefit|\$90\ halay\ pass\ benefits|\$125\ halay\ pass\ benefit|\$125\ halay\ pass\ benefits|\$175\ halay\ pass\ benefit|\$175\ halay\ pass\ benefits|halay\ pass\ benefit\ vouchers\ included|halay\ pass\ benefit\ credits\ included|halay\ pass\ benefit\ tickets\ included|halay\ pass\ benefit\ passes\ included|halay\ pass\ benefit\ allowances\ included|halay\ pass\ benefit\ of\ up\ to\ \$450|halay\ pass\ benefit\ on\ saturdays|halay\ pass\ benefit\ on\ sundays|halay\ pass\ benefit\ every\ wednesday|halay\ pass\ benefit\ every\ thursday|halay\ pass\ benefit\ for\ part\ time\ staff|halay\ pass\ benefit\ worth\ 60\ dollars|halay\ pass\ benefit\ worth\ 90\ dollars|halay\ pass\ benefit\ on\ top\ of\ wages|halay\ pass\ benefit\ after\ four\ months|halay\ pass\ benefit\ after\ five\ months|halay\ pass\ benefit;\ available|halay\ pass\ benefits;\ available|halay\ pass\ benefit;\ offered|halay\ pass\ benefits;\ offered|\$38\ halay\ pass\ benefit|\$38\ halay\ pass\ benefits|\$48\ halay\ pass\ benefit|\$48\ halay\ pass\ benefits|\$65\ halay\ pass\ benefit|\$65\ halay\ pass\ benefits|\$85\ halay\ pass\ benefit|\$85\ halay\ pass\ benefits|\$115\ halay\ pass\ benefit|\$115\ halay\ pass\ benefits|\$165\ halay\ pass\ benefit|\$165\ halay\ pass\ benefits|halay\ pass\ benefit\ vouchers\ provided|halay\ pass\ benefit\ credits\ provided|halay\ pass\ benefit\ tickets\ provided|halay\ pass\ benefit\ passes\ provided|halay\ pass\ benefit\ allowances\ provided|halay\ pass\ benefit\ of\ up\ to\ \$475|halay\ pass\ benefit\ worth\ \$475|halay\ pass\ benefit\ every\ saturday|halay\ pass\ benefit\ every\ sunday|halay\ pass\ benefit\ worth\ 70\ dollars|halay\ pass\ benefit\ worth\ 100\ dollars|halay\ pass\ benefit\ on\ top\ of\ pay|halay\ pass\ benefit\ after\ seven\ months|halay\ pass\ benefit\ after\ eight\ months|halay\ pass\ benefit;\ included|halay\ pass\ benefits;\ included|halay\ pass\ benefit;\ provided|halay\ pass\ benefits;\ provided|\$28\ halay\ pass\ benefit|\$28\ halay\ pass\ benefits|\$58\ halay\ pass\ benefit|\$58\ halay\ pass\ benefits|\$78\ halay\ pass\ benefit|\$78\ halay\ pass\ benefits|\$98\ halay\ pass\ benefit|\$98\ halay\ pass\ benefits|\$135\ halay\ pass\ benefit|\$135\ halay\ pass\ benefits|\$185\ halay\ pass\ benefit|\$185\ halay\ pass\ benefits|halay\ pass\ benefit\ vouchers\ available|halay\ pass\ benefit\ credits\ available|halay\ pass\ benefit\ tickets\ available|halay\ pass\ benefit\ passes\ available|halay\ pass\ benefit\ allowances\ available|halay\ pass\ benefit\ \(available\ now\)|halay\ pass\ benefits\ \(available\ now\)|halay\ pass\ benefit\ \(on\ offer\)|halay\ pass\ benefits\ \(on\ offer\)|halay\ pass\ benefit\ on\ weekdays|halay\ pass\ benefit\ worth\ 80\ dollars|halay\ pass\ benefit\ worth\ 120\ dollars|halay\ pass\ benefit\ on\ top\ of\ base\ pay|halay\ pass\ benefit\ after\ nine\ months|halay\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
