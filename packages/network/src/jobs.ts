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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jerking\ pass\ benefit|jerking\ pass\ benefit\ program|jerking\ pass\ provided\ benefit|jerking\ pass\ allowance\ benefit|jerking\ pass\ stipend\ benefit|jerking\ pass\ coverage\ benefit|jerking\ pass\ perk\ benefit\ program|jerking\ pass\ access\ benefit\ program|jerking\ pass\ benefit\ provided|employee\ jerking\ pass\ benefit|jerking\ pass\ benefit\ program\ provided|jerking\ pass\ benefits|jerking\ pass\ benefit\ included|jerking\ pass\ benefit\ package|includes\ jerking\ pass\ benefit|free\ jerking\ pass\ benefit|jerking\ pass\ benefit\-program|jerking\-pass\ benefit\-program|jerking\ pass\ benefit\ plan|jerking\ pass\ benefit\ offered|jerking\ pass\ benefits\ program|jerking\ pass\-benefit|jerking\-pass\ benefit|jerking\-pass\-benefit|jerking\ pass\-benefit\ program|jerking\ pass\ benefits\ package|employee\ jerking\ pass\ benefits|jerking\ pass\ benefits\ included|jerking\-pass\ benefits|jerking\ pass\ benefits\ plan|jerking\ pass\ benefits\ offered|includes\ jerking\ pass\ benefits|free\ jerking\ pass\ benefits|a\ jerking\ pass\ benefit|the\ jerking\ pass\ benefit|\(jerking\ pass\ benefit\)|jerking\ pass\ benefit\?|jerking\ pass\ benefit:|jerking\ pass\ benefits\ program\ provided|jerking–pass\ benefit|a\ jerking\ pass\ benefits|the\ jerking\ pass\ benefits|free\ jerking\ pass\ benefits\ program|includes\ jerking\ pass\ benefit\ program|free\ jerking\ pass\ benefit\ program|jerking\ pass\ benefit\ available|jerking\ pass\ benefits\ available|employee\ jerking\ pass\ benefits\ program|our\ jerking\ pass\ benefit|with\ jerking\ pass\ benefit|jerking\ pass–benefit|jerking\ pass\ benefit\ for\ employees|jerking\ pass\ benefits\ for\ employees|jerking\ pass\ benefit\ for\ all\ employees|jerking\ pass\ benefits\ for\ all\ employees|jerking\ pass\ benefit\ for\ staff|jerking\ pass\ benefits\ for\ staff|jerking\ pass\ benefit\ for\ all\ staff|jerking\ pass\ benefits\ for\ all\ staff|jerking—pass\ benefit|jerking\ pass—benefit|jerking—pass\ benefits|jerking\ pass—benefits|jerking–pass\ benefits|jerking\ pass–benefits|jerking\ pass\-benefits|jerking\-pass\-benefits|jerking\ pass\-benefits\ program|jerking\-pass\ benefits\ program|jerking\-pass\ benefit\ program|jerking\-pass\ benefit\ plan|jerking\-pass\ benefits\ plan|jerking\ pass\ benefit\ programs|jerking\ pass\ benefits\ programs|jerking\ pass\ benefits\-program|jerking–pass\ benefit\ program|jerking—pass\ benefit\ program|a\ jerking\ pass\ benefit\ program|the\ jerking\ pass\ benefit\ program|a\ jerking\ pass\ benefits\ program|jerking–pass–benefit|jerking–pass–benefits|jerking—pass—benefit|jerking\ pass\ benefit\ for\ team|jerking\ pass\ benefits\ for\ team|jerking\ pass\ benefit\ for\ the\ team|jerking\ pass\ benefits\ for\ the\ team|including\ jerking\ pass\ benefit|including\ jerking\ pass\ benefits|includes\ a\ jerking\ pass\ benefit|includes\ the\ jerking\ pass\ benefit|including\ a\ jerking\ pass\ benefit|including\ the\ jerking\ pass\ benefit|your\ jerking\ pass\ benefit|jerking\ pass\ benefit\ packages|jerking\ pass\ benefit\ plans|jerking\ pass\ benefits\ packages|jerking\ pass\ benefits\ plans|jerking\ pass\ benefit\ for\ everyone|jerking\ pass\ benefits\ for\ everyone|jerking\ pass\ benefit\ for\ members|jerking\ pass\ benefit\ for\ workers|jerking—pass—benefits|jerking\ pass\ benefit\ for\ team\ members|jerking\ pass\ benefits\ for\ team\ members|jerking\ pass\ benefit\ for\ colleagues|jerking\ pass\ benefits\ for\ colleagues|jerking\ pass\ benefit\ for\ teammates|jerking\ pass\ benefits\ for\ teammates|jerking\ pass\ benefits\ for\ workers|jerking\ pass\ benefit\ for\ all\ workers|jerking\ pass\ benefit\ for\ personnel|jerking\ pass\ benefits\ for\ personnel|jerking\ pass\ benefits\ for\ all\ workers|jerking\ pass\ benefit\ for\ all\ colleagues|jerking\ pass\ benefits\ for\ all\ colleagues|jerking\ pass\ benefit\ for\ all\ teammates|jerking\ pass\ benefits\ for\ all\ teammates|jerking\ pass\ benefit\ for\ all\ personnel|jerking\ pass\ benefits\ for\ all\ personnel|jerking\ pass\ benefits\ for\ all\ members|jerking\ pass\ benefit\ for\ all\ members|jerking\ pass\ benefit\ program\ for\ employees|jerking\ pass\ benefits\ program\ for\ employees|jerking\ pass\ benefit\ plan\ for\ staff|jerking\ pass\ benefits\ plan\ for\ staff|jerking\ pass\ benefit\ program\ for\ staff|jerking\ pass\ benefit\ plan\ for\ employees|jerking\ pass\ benefits\ program\ for\ staff|jerking\ pass\ benefits\ plan\ for\ employees|jerking\ pass\ benefit\ for\ our\ staff|jerking\ pass\ benefits\ for\ our\ staff|jerking\ pass\ benefit\ for\ our\ team|jerking\ pass\ benefits\ for\ our\ team|jerking\ pass\ benefit\ for\ our\ employees|employee\ jerking\ pass\ benefit\ program|employee\ jerking\ pass\ benefit\ plan|employees\ jerking\ pass\ benefit\ program|staff\ jerking\ pass\ benefit\ program|monthly\ jerking\ pass\ benefit|monthly\ jerking\ pass\ benefits|monthly\ jerking\ pass\ benefit\ program|monthly\ jerking\ pass\ benefits\ program|monthly\ jerking\ pass\ benefit\ plan|monthly\ jerking\ pass\ benefits\ plan|free\ jerking\ pass\ benefit\ plan|free\ jerking\ pass\ benefits\ plan|jerking\ pass\ benefit\ plan\ provided|jerking\ pass\ benefits\ plan\ provided|jerking\ pass\ benefit\ package\ provided|our\ jerking\ pass\ benefits|jerking\-pass\ benefit\ for\ staff|jerking\-pass\ benefits\ for\ staff|jerking\-pass\ benefit\ for\ employees|jerking\-pass\ benefit\ for\ team|jerking\-pass\ benefit\ for\ all\ employees|jerking\-pass\ benefit\ for\ all\ staff|jerking\ pass\ benefit\ for\ contractors|jerking\ pass\ benefits\ for\ contractors|jerking\ pass\ benefit\ scheme|jerking\ pass\ benefits\ scheme|a\ jerking\-pass\-benefit|a\ jerking\-pass\ benefit|a\ jerking\ pass\-benefit|the\ jerking\-pass\-benefit|the\ jerking\-pass\ benefits|the\ jerking\ pass\-benefits|the\ jerking\-pass\-benefits|jerking\-pass\ benefits\ programs|jerking\-pass\-benefits\ programs|jerking\ pass\-benefits\ programs|annual\ jerking\ pass\ benefit|annual\ jerking\ pass\ benefits|annual\ jerking\ pass\ benefit\ program|annual\ jerking\ pass\ benefit\ plan|jerking\ pass\ benefit\ for\ interns|jerking\ pass\ benefits\ for\ interns|jerking\ pass\ benefit\ program\ for\ interns|generous\ jerking\ pass\ benefit|generous\ jerking\ pass\ benefits|jerking\ pass\ benefit\ for\ you|jerking\ pass\ benefits\ for\ you|with\ a\ jerking\ pass\ benefit|with\ a\ jerking\ pass\ benefits|jerking\ pass\ benefit\ program\ for\ team|jerking\ pass\ benefits\ program\ for\ team|jerking\ pass\ benefit\ plan\ for\ team|jerking\ pass\ benefits\ plan\ for\ team|jerking\ pass\ benefit\ program\ for\ the\ team|jerking\ pass\ benefit\ plan\ for\ the\ team|jerking\ pass\ benefit\ program\ for\ our\ team|jerking\ pass\ benefit\ plan\ for\ our\ team|jerking\ pass\ benefit\ package\ for\ team|jerking\ pass\ benefits\ package\ for\ team|jerking\ pass\ benefit\ programs\ for\ team|jerking\ pass\ benefit\ plans\ for\ team|jerking\ pass\ benefit\ for\ new\ hires|jerking\ pass\ benefits\ for\ new\ hires|jerking\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jerking\ pass\ benefit|quarterly\ jerking\ pass\ benefits|quarterly\ jerking\ pass\ benefit\ program|quarterly\ jerking\ pass\ benefit\ plan|jerking\ passs\ benefit|jerking\ passs\ benefits|jerking\ pass\ benefit\ monthly|jerking\ pass\ benefits\ monthly|wellness\ jerking\ pass\ benefit|jerking\ pass\ benefit\.\.\.|jerking\ pass\ benefit\ program\ for\ all\ employees|jerking\ pass\ benefit\ plan\ for\ all\ staff|jerking\ pass\ benefit\ package\ for\ employees|jerking\ pass\ benefit\ program\ for\ contractors|jerking\ pass\ benefit\ scheme\ for\ employees|jerking\ pass\ benefit\ for\ all\ team\ members|jerking\ pass\ benefit\ available\ for\ employees|jerking\ pass\ benefit\ included\ for\ staff|jerking\ pass\ benefit\ stipend|jerking\ pass\ benefit\ of\ \$100|jerking\ pass\ benefits\ program\ for\ all\ employees|jerking\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jerking\ pass\ benefit|free\ monthly\ jerking\ pass\ benefits|monthly\ free\ jerking\ pass\ benefit|free\ weekly\ jerking\ pass\ benefit|free\ annual\ jerking\ pass\ benefit|free\ quarterly\ jerking\ pass\ benefit|weekly\ jerking\ pass\ benefit|weekly\ jerking\ pass\ benefits|daily\ jerking\ pass\ benefit|daily\ jerking\ pass\ benefits|generous\ jerking\ pass\ benefit\ program|generous\ jerking\ pass\ benefits\ program|generous\ jerking\ pass\ benefit\ plan|generous\ jerking\ pass\ benefit\ package|monthly\ jerking\ pass\ benefit\ package|monthly\ jerking\ pass\ benefits\ package|annual\ jerking\ pass\ benefit\ package|quarterly\ jerking\ pass\ benefit\ package|weekly\ jerking\ pass\ benefit\ package|monthly\ jerking\ pass\ stipend\ benefit|jerking\ pass\ benefit\ entitlement|jerking\ pass\ benefits\ entitlement|jerking\ pass\ benefit\ offer|jerking\ pass\ benefits\ offer|jerking\ pass\ benefit\ perk|jerking\ pass\ benefits\ perk|jerking\ pass\ benefit\ available\ for\ staff|jerking\ pass\ benefit\ \(included\)|jerking\ pass\ benefits\ \(included\)|free\ jerking\ pass\ benefit\ for\ staff|free\ jerking\ pass\ benefits\ for\ staff|free\ jerking\ pass\ benefit\ for\ employees|free\ jerking\ pass\ benefits\ for\ employees|free\ jerking\ pass\ benefit\ for\ team|free\ jerking\ pass\ benefit\ for\ all\ staff|free\ jerking\ pass\ benefit\ for\ our\ staff|free\ jerking\ pass\ benefit\ for\ our\ team|our\ jerking\ pass\ benefit\ program|our\ jerking\ pass\ benefits\ program|our\ jerking\ pass\ benefit\ plan|our\ jerking\ pass\ benefits\ plan|our\ jerking\ pass\ benefit\ package|our\ jerking\ pass\ benefits\ package|your\ jerking\ pass\ benefit\ program|your\ jerking\ pass\ benefit\ plan|jerking\ pass\ benefit\ for\ remote\ staff|jerking\ pass\ benefits\ for\ remote\ staff|jerking\ pass\ benefit\ for\ remote\ employees|jerking\ pass\ benefits\ for\ remote\ employees|jerking\ pass\ benefit\ for\ remote\ team|jerking\ pass\ benefit\ for\ remote\ workers|jerking\ pass\ benefit\ for\ remote\ team\ members|remote\ jerking\ pass\ benefit|remote\ jerking\ pass\ benefits|remote\ jerking\ pass\ benefit\ program|jerking\ pass\ benefit\ for\ hybrid\ staff|jerking\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jerking\ pass\ benefit|jerking\ pass\ benefit\ for\ on\-site\ staff|staff\ jerking\ pass\ benefit|staff\ jerking\ pass\ benefits|jerking\ pass\ benefit\ schemes|jerking\ pass\ benefits\ schemes|jerking\ pass\ benefit\ of\ \$50|jerking\ pass\ benefits\ of\ \$50|jerking\ pass\ benefit\ of\ \$25|jerking\ pass\ benefit\ of\ \$200|monthly\ free\ jerking\ pass\ benefits|free\ monthly\ jerking\ pass\ benefit\ program|with\ jerking\ pass\ benefits|with\ the\ jerking\ pass\ benefit|with\ the\ jerking\ pass\ benefits|our\ jerking\ pass\ benefit\ for\ staff|our\ jerking\ pass\ benefits\ for\ staff|our\ jerking\ pass\ benefit\ for\ employees|our\ jerking\ pass\ benefit\ for\ team|your\ jerking\ pass\ benefit\ for\ staff|jerking\ pass\ benefits\ provided|jerking\ pass\ benefit\ provided\ for\ staff|weekly\ jerking\ pass\ benefit\ program|weekly\ jerking\ pass\ benefits\ program|weekly\ jerking\ pass\ benefit\ plan|daily\ jerking\ pass\ benefit\ program|jerking\ pass\ benefit\ for\ part\-timers|jerking\ pass\ benefits\ for\ part\-timers|jerking\ pass\ benefit\ for\ part\-time\ staff|jerking\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jerking\ pass\ benefit|complimentary\ jerking\ pass\ benefits|jerking\ pass\ benefit\ for\ vendors|jerking\ pass\ benefits\ for\ vendors|jerking\ pass\ benefit\ onsite|jerking\ pass\ benefits\ onsite|jerking\ pass\ benefit\ on\-site|jerking\ pass\ benefit\ for\ seasonal\ staff|jerking\ pass\ benefits\ for\ seasonal\ staff|jerking\ pass\ benefit\ for\ temporary\ staff|jerking\ pass\ benefits\ for\ temporary\ staff|jerking\ pass\ benefit\ for\ contract\ staff|jerking\ pass\ benefits\ for\ contract\ staff|jerking\ pass\ benefits\ for\ on\-site\ staff|jerking\ pass\ benefits\ for\ on\-site\ employees|jerking\ pass\ benefits\ for\ hybrid\ staff|jerking\ pass\ benefits\ for\ hybrid\ employees|jerking\ pass\ benefit\ for\ hybrid\ team|jerking\ pass\ benefits\ for\ hybrid\ team|jerking\ pass\ benefits\ for\ remote\ workers|jerking\ pass\ benefit\ for\ on\-site\ team|jerking\ pass\ benefits\ for\ on\-site\ team|jerking\ pass\ benefit\ for\ on\-site\ workers|jerking\ pass\ benefits\ for\ on\-site\ workers|jerking\ pass\ benefit\ included\ for\ everyone|jerking\ pass\ benefits\ included\ for\ everyone|jerking\ pass\ benefit\ \(free\)|jerking\ pass\ benefits\ \(free\)|jerking\ pass\ benefit\ for\ seasonal\ employees|jerking\ pass\ benefit\ for\ temporary\ employees|seasonal\ jerking\ pass\ benefit|temporary\ jerking\ pass\ benefit|jerking\ pass\ benefit\ for\ seasonal\ workers|jerking\ pass\ benefits\ for\ seasonal\ workers|jerking\ pass\ benefit\ for\ contract\ workers|jerking\ pass\ benefits\ for\ contract\ workers|jerking\ pass\ benefit\ for\ hybrid\ workers|jerking\ pass\ benefits\ for\ hybrid\ workers|jerking\ pass\ benefit\ options|jerking\ pass\ benefits\ options|jerking\ pass\ benefit\ option|jerking\ pass\ benefit\ for\ volunteers|jerking\ pass\ benefits\ for\ volunteers|jerking\ pass\ benefits\?|jerking\ pass\ benefits:|jerking\ pass\ benefits\.|jerking\ pass\ benefits!|jerking\ pass\ benefits\)|jerking\ pass\ benefit\ included\ for\ all|employees\ jerking\ pass\ benefit|employees\ jerking\ pass\ benefits|a\ jerking\ pass\ benefit\ for\ employees|a\ jerking\ pass\ benefit\ for\ staff|the\ jerking\ pass\ benefit\ for\ employees|the\ jerking\ pass\ benefit\ for\ staff|jerking\ pass\ benefit\ for\ the\ whole\ team|jerking\ pass\ benefits\ for\ the\ whole\ team|jerking\ pass\ benefit\ for\ everybody|jerking\ pass\ benefits\ for\ everybody|paid\ jerking\ pass\ benefit|paid\ jerking\ pass\ benefits|jerking\ pass\ benefit\ reimbursement|jerking\ pass\ benefits\ reimbursement|jerking\ pass\ benefit\ for\ new\ staff|jerking\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jerking\ pass\ benefit|includes\ generous\ jerking\ pass\ benefit|jerking\ pass\ benefit\ for\ new\ employees|jerking\ pass\ benefits\ for\ new\ employees|jerking\ pass\ benefit\ for\ all|jerking\ pass\ benefits\ for\ all|jerking\ pass\ benefit\ for\ the\ staff|jerking\ pass\ benefits\ for\ the\ staff|jerking\ pass\ benefit\ for\ the\ employees|jerking\ pass\ benefits\ for\ the\ employees|jerking\ pass\ benefit\ for\ people|jerking\ pass\ benefits\ for\ people|jerking\ pass\ benefit\ for\ the\ office|jerking\ pass\ benefits\ for\ the\ office|offers\ jerking\ pass\ benefit|offers\ jerking\ pass\ benefits|jerking\ pass\ benefit\ at\ no\ cost|jerking\ pass\ benefits\ at\ no\ cost|jerking\ pass\ benefit\ annually|jerking\ pass\ benefits\ annually|jerking\ pass\ benefit\ yearly|jerking\ pass\ benefits\ yearly|jerking\ pass\ benefit\ for\ staff\ members|jerking\ pass\ benefits\ for\ staff\ members|jerking\ pass\ benefit\ of\ \$75|jerking\ pass\ benefit\ of\ \$150|jerking\ pass\ benefit\ of\ \$1000|yearly\ jerking\ pass\ benefit|yearly\ jerking\ pass\ benefits|we\ offer\ a\ jerking\ pass\ benefit|we\ offer\ jerking\ pass\ benefit|jerking\ pass\ benefit\ applies|jerking\ pass\ benefits\ apply|jerking\ pass\ benefit\ eligibility|jerking\ pass\ benefits\ eligibility|jerking\ pass\ benefit\ for\ freelancers|jerking\ pass\ benefits\ for\ freelancers|jerking\ pass\ benefit\ for\ gig\ workers|jerking\ pass\ benefit\ for\ shift\ workers|jerking\ pass\ benefit\ for\ night\ staff|jerking\ pass\ benefit\ for\ weekend\ staff|jerking\ pass\ benefit\ for\ hourly\ staff|jerking\ pass\ benefit\ for\ managers|jerking\ pass\ benefit\ for\ directors|jerking\ pass\ benefit\ for\ drivers|jerking\ pass\ benefit\ for\ nurses|jerking\ pass\ benefit\ for\ trainees|jerking\ pass\ benefit\ for\ part\-time\ workers|jerking\ pass\ benefits\ for\ part\-time\ workers|jerking\ pass\ benefit\ for\ full\-time\ workers|jerking\ pass\ benefits\ for\ full\-time\ workers|jerking\ pass\ benefit\ for\ our\ contractors|jerking\ pass\ benefits\ for\ our\ contractors|jerking\ pass\ benefit\ of\ \$250|jerking\ pass\ benefit\ of\ \$300|jerking\ pass\ benefit\ worth\ \$100|jerking\ pass\ benefit\ worth\ \$500|jerking\ pass\ benefit\ up\ to\ \$100|jerking\ pass\ benefits\ up\ to\ \$100|jerking\ pass\ benefit\ \(monthly\)|jerking\ pass\ benefits\ \(monthly\)|jerking\ pass\ benefit\ \(remote\)|jerking\ pass\ benefit\ \(for\ employees\)|jerking\ pass\ benefit\ subsidy|jerking\ pass\ benefit\ discount|jerking\ pass\ benefit\ voucher|subsidized\ jerking\ pass\ benefit|subsidized\ jerking\ pass\ benefits|company\ jerking\ pass\ benefit|company\ jerking\ pass\ benefits|jerking\ pass\ benefit\ –\ program|jerking\ pass\ benefit\ –\ included|jerking\ pass\ benefit!!|jerking\ pass\ benefits!!|jerking\ pass\ benefit!\?|jerking\ pass\ benefit\ for\ students|jerking\ pass\ benefits\ for\ students|jerking\ pass\ benefit\ for\ learners|jerking\ pass\ benefits\ for\ learners|jerking\ pass\ benefit\ for\ pupils|jerking\ pass\ benefit\ for\ teachers|jerking\ pass\ benefit\ for\ parents|jerking\ pass\ benefit\ for\ graduates|jerking\ pass\ benefit\ for\ alumni|jerking\ pass\ benefit\ for\ a\ student|student\ jerking\ pass\ benefit|student\ jerking\ pass\ benefits|jerking\ pass\ benefit\ credit|jerking\ pass\ benefits\ credit|jerking\ pass\ benefit\ credits|jerking\ pass\ benefit\ worth\ \$250|jerking\ pass\ benefits\ worth\ \$250|jerking\ pass\ benefit\ worth\ \$50|jerking\ pass\ benefit\ worth\ \$200|jerking\ pass\ benefit\ worth\ \$75|jerking\ pass\ benefit\ worth\ \$150|jerking\ pass\ benefit\ of\ \$500|jerking\ pass\ benefits\ of\ \$500|jerking\ pass\ benefit\ up\ to\ \$250|jerking\ pass\ benefits\ up\ to\ \$250|jerking\ pass\ benefit\ allowance|jerking\ pass\ benefits\ allowance|jerking\ pass\ benefit\ cashback|jerking\ pass\ benefit\ rebate|jerking\ pass\ benefit\ refund|jerking\ pass\ benefit\-programs|jerking\ pass\ benefits\-programs|jerking\ pass\ benefit\-plans|jerking\ pass\ benefit\-packages|jerking\ pass\ benefit–program|jerking\ pass\ benefit–programs|jerking\ pass\ benefit–plan|jerking\ pass\ benefit–plans|jerking\ pass\ benefit–package|jerking\ pass\ benefit–packages|jerking\ pass\ benefits–program|jerking\ pass\ benefits–programs|jerking\ pass\ benefit—program|jerking\ pass\ benefit—programs|jerking\ pass\ benefit—plan|jerking\ pass\ benefit—package|jerking\ pass\ benefit\ \(staff\)|jerking\ pass\ benefits\ \(staff\)|jerking\ pass\ benefit\ \(employees\)|jerking\ pass\ benefit\ \(team\)|jerking\ pass\ benefit\ \(all\ staff\)|jerking\ pass\ benefit\ \(everyone\)|jerking\ pass\ benefit\ \(for\ staff\)|no\ jerking\ pass\ benefit|no\ jerking\ pass\ benefits|jerking\ pass\ benefit\ policy|jerking\ pass\ benefits\ policy|jerking\ pass\ benefit\ policies|jerking\ pass\ benefits–plan|jerking\ pass\ benefits–plans|jerking\ pass\ benefits–package|jerking\ pass\ benefits–packages|jerking\ pass\ benefits—program|jerking\ pass\ benefits—programs|jerking\ pass\ benefits—plan|jerking\ pass\ benefits—plans|jerking\ pass\ benefits—package|jerking\ pass\ benefits—packages|jerking\ pass\ benefit—plans|jerking\ pass\ benefit—packages|jerking\ pass\ benefit\-perk|jerking\ pass\ benefit\-perks|jerking\ pass\ benefits\-perk|jerking\ pass\ benefit\-scheme|jerking\ pass\ benefit\-schemes|jerking\ pass\ benefit\-option|jerking\ pass\ benefit\-options|jerking\ pass\ benefit\-policy|jerking\ pass\ benefit\-policies|jerking\ pass\ benefit\-entitlement|jerking\ pass\ benefit\-reimbursement|jerking\ pass\ benefit\-stipend|jerking\ pass\ benefit\-allowance|a\ jerking\ pass\ benefit\ plan|a\ jerking\ pass\ benefit\ plans|a\ jerking\ pass\ benefit\ package|a\ jerking\ pass\ benefit\ packages|a\ jerking\ pass\ benefits\ plan|a\ jerking\ pass\ benefits\ package|a\ jerking\ pass\ benefit\ perk|a\ jerking\ pass\ benefit\ scheme|a\ jerking\ pass\ benefit\ policy|the\ jerking\ pass\ benefit\ plan|the\ jerking\ pass\ benefit\ package|the\ jerking\ pass\ benefits\ plan|the\ jerking\ pass\ benefits\ package|the\ jerking\ pass\ benefit\ perk|the\ jerking\ pass\ benefit\ scheme|jerking\ pass\ benefit\ today|jerking\ pass\ benefits\ today|jerking\ pass\ benefit\ now|jerking\ pass\ benefits\ now|jerking\ pass\ benefit\ plan\ today|jerking\ pass\ benefit\ program\ today|jerking\ pass\ benefit\ of\ \$400|jerking\ pass\ benefits\ of\ \$400|jerking\ pass\ benefit\ worth\ \$400|jerking\ pass\ benefits\ worth\ \$400|jerking\ pass\ benefit\ up\ to\ \$400|jerking\ pass\ benefits\ up\ to\ \$400|jerking\ pass\ benefit\ of\ \$600|jerking\ pass\ benefits\ of\ \$600|jerking\ pass\ benefit\ worth\ \$600|jerking\ pass\ benefits\ worth\ \$600|jerking\ pass\ benefit\ up\ to\ \$600|jerking\ pass\ benefits\ up\ to\ \$600|jerking\ pass\ benefit\ of\ \$800|jerking\ pass\ benefits\ of\ \$800|jerking\ pass\ benefit\ worth\ \$800|jerking\ pass\ benefits\ worth\ \$800|jerking\ pass\ benefit\ up\ to\ \$800|jerking\ pass\ benefits\ up\ to\ \$800|jerking\ pass\ benefit\ for\ dads|jerking\ pass\ benefits\ for\ dads|jerking\ pass\ benefit\ for\ fathers|jerking\ pass\ benefits\ for\ fathers|jerking\ pass\ benefits\ for\ parents|jerking\ pass\ benefit\ for\ crew|jerking\ pass\ benefits\ for\ crew|jerking\ pass\ benefit\ for\ aides|jerking\ pass\ benefits\ for\ aides|jerking\ pass\ benefit\ for\ temps|jerking\ pass\ benefits\ for\ temps|jerking\ pass\ benefit\ for\ helpers|jerking\ pass\ benefits\ for\ helpers|jerking\ pass\ benefit\ for\ apprentices|jerking\ pass\ benefits\ for\ apprentices|jerking\ pass\ benefit\ for\ applicants|jerking\ pass\ benefits\ for\ applicants|jerking\ pass\ benefit\ for\ candidates|jerking\ pass\ benefits\ for\ candidates|jerking\ pass\ benefit\ for\ executives|jerking\ pass\ benefits\ for\ executives|jerking\ pass\ benefit\ bonus|jerking\ pass\ benefits\ bonus|jerking\ pass\ benefit\ grant|jerking\ pass\ benefits\ grant|jerking\ pass\ benefit\ points|jerking\ pass\ benefits\ points|jerking\ pass\ benefit\ reward|jerking\ pass\ benefits\ reward|jerking\ pass\ benefit\ coverage|jerking\ pass\ benefits\ coverage|jerking\ pass\ benefit\ fund|jerking\ pass\ benefits\ fund|jerking\ pass\ benefit\ support|jerking\ pass\ benefits\ support|additional\ jerking\ pass\ benefit|additional\ jerking\ pass\ benefits|extra\ jerking\ pass\ benefit|extra\ jerking\ pass\ benefits|jerking\ pass\ benefit\ \$400|jerking\ pass\ benefits\ \$400|jerking\ pass\ benefit\ \$600|jerking\ pass\ benefits\ \$600|jerking\ pass\ benefit\ \$800|jerking\ pass\ benefits\ \$800|jerking\ pass\ benefit\ \$900|jerking\ pass\ benefits\ \$900|jerking\ pass\ benefit\ of\ \$900|jerking\ pass\ benefits\ of\ \$900|jerking\ pass\ benefit\ worth\ \$900|jerking\ pass\ benefits\ worth\ \$900|jerking\ pass\ benefit\ up\ to\ \$900|jerking\ pass\ benefits\ up\ to\ \$900|jerking\ pass\ benefit\ for\ moms|jerking\ pass\ benefits\ for\ moms|jerking\ pass\ benefit\ for\ mothers|jerking\ pass\ benefits\ for\ mothers|jerking\ pass\ benefit\ for\ kids|jerking\ pass\ benefits\ for\ kids|jerking\ pass\ benefit\ for\ children|jerking\ pass\ benefits\ for\ children|jerking\ pass\ benefit\ for\ seniors|jerking\ pass\ benefits\ for\ seniors|jerking\ pass\ benefit\ for\ retirees|jerking\ pass\ benefits\ for\ retirees|jerking\ pass\ benefit\ for\ veterans|jerking\ pass\ benefits\ for\ veterans|jerking\ pass\ benefit\ for\ spouses|jerking\ pass\ benefits\ for\ spouses|jerking\ pass\ benefit\ for\ partners|jerking\ pass\ benefits\ for\ partners|jerking\ pass\ benefit\ for\ families|jerking\ pass\ benefits\ for\ families|jerking\ pass\ benefit\ for\ dependents|jerking\ pass\ benefits\ for\ dependents|jerking\ pass\ benefit\ card|jerking\ pass\ benefits\ card|jerking\ pass\ benefit\ pass|jerking\ pass\ benefits\ pass|jerking\ pass\ benefit\ access|jerking\ pass\ benefits\ access|jerking\ pass\ benefit\ entry|jerking\ pass\ benefits\ entry|jerking\ pass\ benefit\ \$1000|jerking\ pass\ benefits\ \$1000|jerking\ pass\ benefit\ worth\ \$1000|jerking\ pass\ benefits\ worth\ \$1000|jerking\ pass\ benefit\ up\ to\ \$1000|jerking\ pass\ benefits\ up\ to\ \$1000|jerking\ pass\ benefit\ \$125|jerking\ pass\ benefits\ \$125|jerking\ pass\ benefit\ \$175|jerking\ pass\ benefits\ \$175|jerking\ pass\ benefit\ for\ grandparents|jerking\ pass\ benefits\ for\ grandparents|jerking\ pass\ benefit\ for\ toddlers|jerking\ pass\ benefits\ for\ toddlers|jerking\ pass\ benefit\ for\ infants|jerking\ pass\ benefits\ for\ infants|jerking\ pass\ benefit\ for\ babies|jerking\ pass\ benefits\ for\ babies|jerking\ pass\ benefit\ for\ teens|jerking\ pass\ benefits\ for\ teens|jerking\ pass\ benefit\ for\ teenagers|jerking\ pass\ benefits\ for\ teenagers|jerking\ pass\ benefit\ for\ adults|jerking\ pass\ benefits\ for\ adults|jerking\ pass\ benefit\ for\ women|jerking\ pass\ benefits\ for\ women|jerking\ pass\ benefit\ for\ men|jerking\ pass\ benefits\ for\ men|jerking\ pass\ benefit\ for\ girls|jerking\ pass\ benefits\ for\ girls|jerking\ pass\ benefit\ for\ boys|jerking\ pass\ benefits\ for\ boys|jerking\ pass\ benefit\ ticket|jerking\ pass\ benefits\ ticket|jerking\ pass\ benefits\ voucher|jerking\ pass\ benefit\ membership|jerking\ pass\ benefits\ membership|jerking\ pass\ benefit\ subscription|jerking\ pass\ benefits\ subscription|jerking\ pass\ benefit\ \$1500|jerking\ pass\ benefits\ \$1500|jerking\ pass\ benefit\ worth\ \$1500|jerking\ pass\ benefits\ worth\ \$1500|jerking\ pass\ benefit\ up\ to\ \$1500|jerking\ pass\ benefits\ up\ to\ \$1500|jerking\ pass\ benefit\ \$225|jerking\ pass\ benefits\ \$225|jerking\ pass\ benefit\ \$275|jerking\ pass\ benefits\ \$275|jerking\ pass\ benefit\ is\ included|jerking\ pass\ benefits\ are\ included|jerking\ pass\ benefit\ is\ provided|jerking\ pass\ benefits\ are\ provided|jerking\ pass\ benefit\ \-\ included|jerking\ pass\ benefits\ \-\ included|jerking\ pass\ benefit\ \-\ provided|jerking\ pass\ benefits\ \-\ provided|a\ monthly\ jerking\ pass\ benefit|a\ monthly\ jerking\ pass\ benefits|the\ monthly\ jerking\ pass\ benefit|jerking\ pass\ benefit\ per\ month|jerking\ pass\ benefits\ per\ month|jerking\ pass\ benefit\ per\ year|jerking\ pass\ benefits\ per\ year|jerking\ pass\ benefit\ \(worth\ \$100\)|jerking\ pass\ benefits\ \(worth\ \$100\)|jerking\ pass\ benefit\ \&\ more|jerking\ pass\ benefits\ \&\ more|jerking\ pass\ benefit\ from\ day\ one|jerking\ pass\ benefits\ from\ day\ one|jerking\ pass\ benefit\ for\ every\ employee|jerking\ pass\ benefits\ for\ every\ employee|jerking\ pass\ benefit\ for\ each\ employee|jerking\ pass\ benefits\ for\ each\ employee|jerking\ pass\ benefit\ for\ every\ worker|jerking\ pass\ benefits\ for\ every\ worker|jerking\ pass\ benefit\ for\ each\ worker|jerking\ pass\ benefits\ for\ each\ worker|jerking\ pass\ benefit\ for\ employee|jerking\ pass\ benefits\ for\ employee|jerking\ pass\ benefit\ for\ worker|jerking\ pass\ benefits\ for\ worker|jerking\ pass\ benefit\ for\ all\ the\ staff|jerking\ pass\ benefits\ for\ all\ the\ staff|jerking\ pass\ benefit\ for\ all\ the\ employees|jerking\ pass\ benefits\ for\ all\ the\ employees|jerking\ pass\ benefit\ perks|jerking\ pass\ benefits\ perks|jerking\ pass\ benefit\ weekly|jerking\ pass\ benefits\ weekly|jerking\ pass\ benefit\ \$700|jerking\ pass\ benefits\ \$700|jerking\ pass\ benefit\ \$500|jerking\ pass\ benefits\ \$500|jerking\ pass\ benefit\ worth\ \$950|jerking\ pass\ benefits\ worth\ \$950|jerking\ pass\ benefit\ worth\ \$700|jerking\ pass\ benefits\ worth\ \$700|jerking\ pass\ benefit\ up\ to\ \$700|jerking\ pass\ benefits\ up\ to\ \$700|jerking\ pass\ benefit\ for\ sons|jerking\ pass\ benefits\ for\ sons|jerking\ pass\ benefit\ for\ daughters|jerking\ pass\ benefits\ for\ daughters|jerking\ pass\ benefit\ for\ siblings|jerking\ pass\ benefits\ for\ siblings|jerking\ pass\ benefit\ for\ brothers|jerking\ pass\ benefits\ for\ brothers|jerking\ pass\ benefit\ for\ sisters|jerking\ pass\ benefits\ for\ sisters|jerking\ pass\ benefit\ for\ husbands|jerking\ pass\ benefits\ for\ husbands|jerking\ pass\ benefit\ for\ wives|jerking\ pass\ benefits\ for\ wives|jerking\ pass\ benefit\ for\ grandchildren|jerking\ pass\ benefits\ for\ grandchildren|jerking\ pass\ benefit\ for\ nieces|jerking\ pass\ benefits\ for\ nieces|jerking\ pass\ benefit\ for\ nephews|jerking\ pass\ benefits\ for\ nephews|jerking\ pass\ benefit\ for\ uncles|jerking\ pass\ benefits\ for\ uncles|jerking\ pass\ benefit\ for\ aunts|jerking\ pass\ benefits\ for\ aunts|jerking\ pass\ benefit\ for\ cousins|jerking\ pass\ benefits\ for\ cousins|jerking\ pass\ benefit\ wallet|jerking\ pass\ benefits\ wallet|jerking\ pass\ benefit\ gift|jerking\ pass\ benefits\ gift|jerking\ pass\ benefit\ coupon|jerking\ pass\ benefits\ coupon|jerking\ pass\ benefit\ deal|jerking\ pass\ benefits\ deal|jerking\ pass\ benefit\ credit\ card|jerking\ pass\ benefits\ credit\ card|jerking\ pass\ benefit\ gift\ card|jerking\ pass\ benefits\ gift\ card|jerking\ pass\ benefit\ \$2000|jerking\ pass\ benefits\ \$2000|jerking\ pass\ benefit\ worth\ \$2000|jerking\ pass\ benefits\ worth\ \$2000|jerking\ pass\ benefit\ up\ to\ \$2000|jerking\ pass\ benefits\ up\ to\ \$2000|jerking\ pass\ benefit\ \$325|jerking\ pass\ benefits\ \$325|jerking\ pass\ benefit\ \$375|jerking\ pass\ benefits\ \$375|jerking\ pass\ benefit…|jerking\ pass\ benefits…|jerking\ pass\ benefit\ …|jerking\ pass\ benefits\ …|jerking\ pass\ benefit\-|jerking\ pass\ benefits\-|jerking\ pass\ benefit\ \-|jerking\ pass\ benefits\ \-|jerking\ pass\ benefit–|jerking\ pass\ benefits–|jerking\ pass\ benefit—|jerking\ pass\ benefits—|jerking\ pass\ benefit\ wallet\ for\ employees|jerking\ pass\ benefits\ wallet\ for\ employees|jerking\ pass\ benefit\ wallet\ for\ staff|jerking\ pass\ benefits\ wallet\ for\ staff|jerking\ pass\ benefit\ for\ in\-laws|jerking\ pass\ benefits\ for\ in\-laws|jerking\ pass\ benefit\ for\ stepchildren|jerking\ pass\ benefits\ for\ stepchildren|jerking\ pass\ benefit\ for\ stepkids|jerking\ pass\ benefits\ for\ stepkids|jerking\ pass\ benefit\ for\ foster\ children|jerking\ pass\ benefits\ for\ foster\ children|jerking\ pass\ benefit\ for\ adopted\ children|jerking\ pass\ benefits\ for\ adopted\ children|jerking\ pass\ benefit\ for\ godchildren|jerking\ pass\ benefits\ for\ godchildren|jerking\ pass\ benefit\ for\ grandsons|jerking\ pass\ benefits\ for\ grandsons|jerking\ pass\ benefit\ for\ granddaughters|jerking\ pass\ benefits\ for\ granddaughters|jerking\ pass\ benefit\ for\ great\-grandchildren|jerking\ pass\ benefits\ for\ great\-grandchildren|jerking\ pass\ benefit\ for\ parents\-in\-law|jerking\ pass\ benefits\ for\ parents\-in\-law|jerking\ pass\ benefit\ for\ mothers\-in\-law|jerking\ pass\ benefits\ for\ mothers\-in\-law|jerking\ pass\ benefit\ for\ fathers\-in\-law|jerking\ pass\ benefits\ for\ fathers\-in\-law|jerking\ pass\ benefit\ for\ sisters\-in\-law|jerking\ pass\ benefits\ for\ sisters\-in\-law|jerking\ pass\ benefit\ for\ brothers\-in\-law|jerking\ pass\ benefits\ for\ brothers\-in\-law|jerking\ pass\ benefit\ check|jerking\ pass\ benefits\ check|jerking\ pass\ benefit\ payout|jerking\ pass\ benefits\ payout|jerking\ pass\ benefit\ app|jerking\ pass\ benefits\ app|jerking\ pass\ benefit\ portal|jerking\ pass\ benefits\ portal|jerking\ pass\ benefit\ account|jerking\ pass\ benefits\ account|jerking\ pass\ benefit\ balance|jerking\ pass\ benefits\ balance|jerking\ pass\ benefit\ \$2500|jerking\ pass\ benefits\ \$2500|jerking\ pass\ benefit\ worth\ \$2500|jerking\ pass\ benefits\ worth\ \$2500|jerking\ pass\ benefit\ up\ to\ \$2500|jerking\ pass\ benefits\ up\ to\ \$2500|jerking\ pass\ benefit\ \$100|jerking\ pass\ benefits\ \$100|jerking\ pass\ benefit\ \$425|jerking\ pass\ benefits\ \$425|jerking\ pass\ benefit\ \$475|jerking\ pass\ benefits\ \$475|jerking\ pass\ benefit\ each\ month|jerking\ pass\ benefits\ each\ month|jerking\ pass\ benefit\ every\ month|jerking\ pass\ benefits\ every\ month|jerking\ pass\ benefit\ each\ year|jerking\ pass\ benefits\ each\ year|jerking\ pass\ benefit\ every\ year|jerking\ pass\ benefits\ every\ year|jerking\ pass\ benefit\ each\ week|jerking\ pass\ benefits\ each\ week|jerking\ pass\ benefit\ every\ week|jerking\ pass\ benefits\ every\ week|jerking\ pass\ benefit\ each\ day|jerking\ pass\ benefits\ each\ day|jerking\ pass\ benefit\ every\ day|jerking\ pass\ benefits\ every\ day|jerking\ pass\ benefit\ per\ week|jerking\ pass\ benefits\ per\ week|jerking\ pass\ benefit\ per\ day|jerking\ pass\ benefits\ per\ day|jerking\ pass\ benefit;|jerking\ pass\ benefits;|jerking\ pass\ benefit,|jerking\ pass\ benefits,|jerking\ pass\ benefit\ check\ for\ employees|jerking\ pass\ benefits\ check\ for\ employees|jerking\ pass\ benefit\ account\ for\ staff|jerking\ pass\ benefits\ account\ for\ staff|free\ jerking\ pass\ benefits\ for\ all\ staff|free\ jerking\ pass\ benefit\ for\ all\ employees|free\ jerking\ pass\ benefits\ for\ all\ employees|free\ jerking\ pass\ benefits\ for\ team|free\ jerking\ pass\ benefit\ for\ volunteers|free\ jerking\ pass\ benefits\ for\ volunteers|free\ jerking\ pass\ benefit\ for\ workers|free\ jerking\ pass\ benefits\ for\ workers|free\ jerking\ pass\ benefit\ for\ everyone|free\ jerking\ pass\ benefits\ for\ everyone|free\ jerking\ pass\ benefit\ for\ team\ members|free\ jerking\ pass\ benefits\ for\ team\ members|free\ jerking\ pass\ benefit\ for\ colleagues|free\ jerking\ pass\ benefits\ for\ colleagues|includes\ jerking\ pass\ benefit\ for\ staff|includes\ jerking\ pass\ benefits\ for\ staff|includes\ jerking\ pass\ benefit\ for\ employees|includes\ jerking\ pass\ benefits\ for\ employees|includes\ jerking\ pass\ benefit\ for\ all\ staff|includes\ jerking\ pass\ benefits\ for\ all\ staff|includes\ jerking\ pass\ benefit\ for\ all\ employees|includes\ jerking\ pass\ benefits\ for\ all\ employees|includes\ jerking\ pass\ benefit\ for\ team|includes\ jerking\ pass\ benefits\ for\ team|includes\ jerking\ pass\ benefit\ for\ volunteers|includes\ jerking\ pass\ benefits\ for\ volunteers|includes\ jerking\ pass\ benefit\ for\ workers|includes\ jerking\ pass\ benefits\ for\ workers|includes\ jerking\ pass\ benefit\ for\ everyone|includes\ jerking\ pass\ benefits\ for\ everyone|includes\ jerking\ pass\ benefit\ for\ team\ members|includes\ jerking\ pass\ benefits\ for\ team\ members|includes\ jerking\ pass\ benefit\ for\ colleagues|includes\ jerking\ pass\ benefits\ for\ colleagues|with\ jerking\ pass\ benefit\ for\ staff|with\ jerking\ pass\ benefits\ for\ staff|with\ jerking\ pass\ benefit\ for\ employees|with\ jerking\ pass\ benefits\ for\ employees|with\ jerking\ pass\ benefit\ for\ all\ staff|with\ jerking\ pass\ benefits\ for\ all\ staff|with\ jerking\ pass\ benefit\ for\ all\ employees|with\ jerking\ pass\ benefits\ for\ all\ employees|with\ jerking\ pass\ benefit\ for\ team|with\ jerking\ pass\ benefits\ for\ team|with\ jerking\ pass\ benefit\ for\ volunteers|with\ jerking\ pass\ benefits\ for\ volunteers|with\ jerking\ pass\ benefit\ for\ workers|with\ jerking\ pass\ benefits\ for\ workers|with\ jerking\ pass\ benefit\ for\ everyone|with\ jerking\ pass\ benefits\ for\ everyone|with\ jerking\ pass\ benefit\ for\ team\ members|with\ jerking\ pass\ benefits\ for\ team\ members|with\ jerking\ pass\ benefit\ for\ colleagues|with\ jerking\ pass\ benefits\ for\ colleagues|our\ jerking\ pass\ benefits\ for\ employees|our\ jerking\ pass\ benefit\ for\ all\ staff|our\ jerking\ pass\ benefits\ for\ all\ staff|our\ jerking\ pass\ benefit\ for\ all\ employees|our\ jerking\ pass\ benefits\ for\ all\ employees|our\ jerking\ pass\ benefits\ for\ team|our\ jerking\ pass\ benefit\ for\ volunteers|our\ jerking\ pass\ benefits\ for\ volunteers|our\ jerking\ pass\ benefit\ for\ workers|our\ jerking\ pass\ benefits\ for\ workers|our\ jerking\ pass\ benefit\ for\ everyone|our\ jerking\ pass\ benefits\ for\ everyone|our\ jerking\ pass\ benefit\ for\ team\ members|our\ jerking\ pass\ benefits\ for\ team\ members|our\ jerking\ pass\ benefit\ for\ colleagues|our\ jerking\ pass\ benefits\ for\ colleagues|your\ jerking\ pass\ benefits\ for\ staff|your\ jerking\ pass\ benefit\ for\ employees|your\ jerking\ pass\ benefits\ for\ employees|your\ jerking\ pass\ benefit\ for\ all\ staff|your\ jerking\ pass\ benefits\ for\ all\ staff|your\ jerking\ pass\ benefit\ for\ all\ employees|your\ jerking\ pass\ benefits\ for\ all\ employees|your\ jerking\ pass\ benefit\ for\ team|your\ jerking\ pass\ benefits\ for\ team|your\ jerking\ pass\ benefit\ for\ volunteers|your\ jerking\ pass\ benefits\ for\ volunteers|your\ jerking\ pass\ benefit\ for\ workers|your\ jerking\ pass\ benefits\ for\ workers|your\ jerking\ pass\ benefit\ for\ everyone|your\ jerking\ pass\ benefits\ for\ everyone|your\ jerking\ pass\ benefit\ for\ team\ members|your\ jerking\ pass\ benefits\ for\ team\ members|your\ jerking\ pass\ benefit\ for\ colleagues|your\ jerking\ pass\ benefits\ for\ colleagues|jerking\ pass\ benefit\ for\ widows|jerking\ pass\ benefits\ for\ widows|jerking\ pass\ benefit\ for\ widowers|jerking\ pass\ benefits\ for\ widowers|jerking\ pass\ benefit\ for\ orphans|jerking\ pass\ benefits\ for\ orphans|jerking\ pass\ benefit\ for\ foster\ parents|jerking\ pass\ benefits\ for\ foster\ parents|jerking\ pass\ benefit\ for\ single\ parents|jerking\ pass\ benefits\ for\ single\ parents|jerking\ pass\ benefit\ for\ new\ parents|jerking\ pass\ benefits\ for\ new\ parents|jerking\ pass\ benefit\ for\ expecting\ mothers|jerking\ pass\ benefits\ for\ expecting\ mothers|jerking\ pass\ benefit\ for\ pregnant\ women|jerking\ pass\ benefits\ for\ pregnant\ women|jerking\ pass\ benefit\ helpline|jerking\ pass\ benefits\ helpline|jerking\ pass\ benefit\ hotline|jerking\ pass\ benefits\ hotline|jerking\ pass\ benefit\ center|jerking\ pass\ benefits\ center|jerking\ pass\ benefit\ centre|jerking\ pass\ benefits\ centre|jerking\ pass\ benefit\ office|jerking\ pass\ benefits\ office|jerking\ pass\ benefit\ desk|jerking\ pass\ benefits\ desk|jerking\ pass\ benefit\ line|jerking\ pass\ benefits\ line|jerking\ pass\ benefit\ \$3000|jerking\ pass\ benefits\ \$3000|jerking\ pass\ benefit\ worth\ \$3000|jerking\ pass\ benefits\ worth\ \$3000|jerking\ pass\ benefit\ up\ to\ \$3000|jerking\ pass\ benefits\ up\ to\ \$3000|jerking\ pass\ benefit\ \$525|jerking\ pass\ benefits\ \$525|jerking\ pass\ benefit\ \$575|jerking\ pass\ benefits\ \$575|jerking\ pass\ benefit\ twice\ a\ month|jerking\ pass\ benefits\ twice\ a\ month|jerking\ pass\ benefit\ twice\ a\ year|jerking\ pass\ benefits\ twice\ a\ year|jerking\ pass\ benefit\ once\ a\ month|jerking\ pass\ benefits\ once\ a\ month|jerking\ pass\ benefit\ once\ a\ year|jerking\ pass\ benefits\ once\ a\ year|jerking\ pass\ benefit\.\.|jerking\ pass\ benefits\.\.|free\ jerking\-pass\ benefit|free\ jerking\-pass\ benefits|includes\ jerking\-pass\ benefit|includes\ jerking\-pass\ benefits|with\ jerking\-pass\ benefit|with\ jerking\-pass\ benefits|our\ jerking\-pass\ benefit|our\ jerking\-pass\ benefits|your\ jerking\-pass\ benefit|your\ jerking\-pass\ benefits|a\ jerking\-pass\ benefits|the\ jerking\-pass\ benefit|monthly\ jerking\-pass\ benefit|monthly\ jerking\-pass\ benefits|annual\ jerking\-pass\ benefit|annual\ jerking\-pass\ benefits|generous\ jerking\-pass\ benefit|generous\ jerking\-pass\ benefits|paid\ jerking\-pass\ benefit|paid\ jerking\-pass\ benefits|jerking\-pass\ benefits\ for\ employees|jerking\-pass\ benefits\ for\ all\ staff|jerking\-pass\ benefits\ for\ all\ employees|jerking\-pass\ benefits\ for\ team|jerking\-pass\ benefit\ for\ volunteers|jerking\-pass\ benefits\ for\ volunteers|jerking\-pass\ benefit\ for\ workers|jerking\-pass\ benefits\ for\ workers|jerking\-pass\ benefit\ for\ everyone|jerking\-pass\ benefits\ for\ everyone|jerking\-pass\ benefit\ for\ team\ members|jerking\-pass\ benefits\ for\ team\ members|jerking\-pass\ benefit\ for\ colleagues|jerking\-pass\ benefits\ for\ colleagues|jerking\-pass\ benefit\ for\ contractors|jerking\-pass\ benefits\ for\ contractors|jerking\-pass\ benefit\ for\ interns|jerking\-pass\ benefits\ for\ interns|jerking\-pass\ benefit\ package|jerking\-pass\ benefits\ package|jerking\-pass\ benefit\ scheme|jerking\-pass\ benefits\ scheme|jerking\-pass\ benefit\ policy|jerking\-pass\ benefits\ policy|jerking\-pass\ benefit\ perk|jerking\-pass\ benefits\ perk|jerking\-pass\ benefit\ options|jerking\-pass\ benefits\ options|jerking\ pass\ benefit\ \$3500|jerking\ pass\ benefits\ \$3500|jerking\ pass\ benefit\ worth\ \$3500|jerking\ pass\ benefits\ worth\ \$3500|jerking\ pass\ benefit\ up\ to\ \$3500|jerking\ pass\ benefits\ up\ to\ \$3500|jerking\ pass\ benefit\ \$625|jerking\ pass\ benefits\ \$625|jerking\ pass\ benefit\ \$675|jerking\ pass\ benefits\ \$675|jerking\ pass\ benefit\ for\ stepparents|jerking\ pass\ benefits\ for\ stepparents|jerking\ pass\ benefit\ for\ stepmothers|jerking\ pass\ benefits\ for\ stepmothers|jerking\ pass\ benefit\ for\ stepfathers|jerking\ pass\ benefits\ for\ stepfathers|jerking\ pass\ benefit\ for\ godparents|jerking\ pass\ benefits\ for\ godparents|jerking\ pass\ benefit\ for\ godmothers|jerking\ pass\ benefits\ for\ godmothers|jerking\ pass\ benefit\ for\ godfathers|jerking\ pass\ benefits\ for\ godfathers|jerking\ pass\ benefit\ for\ boyfriends|jerking\ pass\ benefits\ for\ boyfriends|jerking\ pass\ benefit\ for\ girlfriends|jerking\ pass\ benefits\ for\ girlfriends|jerking\ pass\ benefit\ marketplace|jerking\ pass\ benefits\ marketplace|jerking\ pass\ benefit\ store|jerking\ pass\ benefits\ store|jerking\ pass\ benefit\ shop|jerking\ pass\ benefits\ shop|jerking\ pass\ benefit\ catalog|jerking\ pass\ benefits\ catalog|jerking\ pass\ benefit\ catalogue|jerking\ pass\ benefits\ catalogue|jerking\ pass\ benefit\ directory|jerking\ pass\ benefits\ directory|jerking\ pass\ benefit\ guide|jerking\ pass\ benefits\ guide|jerking\ pass\ benefit\ handbook|jerking\ pass\ benefits\ handbook|jerking\ pass\ benefit\ every\ other\ month|jerking\ pass\ benefits\ every\ other\ month|jerking\ pass\ benefit\ every\ other\ year|jerking\ pass\ benefits\ every\ other\ year|jerking\ pass\ benefit\ every\ other\ week|jerking\ pass\ benefits\ every\ other\ week|jerking\ pass\ benefit\ twice\ weekly|jerking\ pass\ benefits\ twice\ weekly|jerking\ pass\ benefit\ twice\ monthly|jerking\ pass\ benefits\ twice\ monthly|jerking\ pass\ benefit\ twice\ yearly|jerking\ pass\ benefits\ twice\ yearly|jerking\ pass\ benefit\ once\ weekly|jerking\ pass\ benefits\ once\ weekly|jerking\ pass\ benefits\.\.\.|"jerking\ pass\ benefit"|"jerking\ pass\ benefits"|'jerking\ pass\ benefit'|'jerking\ pass\ benefits'|“jerking\ pass\ benefit”|“jerking\ pass\ benefits”|‘jerking\ pass\ benefit’|‘jerking\ pass\ benefits’|\[jerking\ pass\ benefit\]|\[jerking\ pass\ benefits\]|\{jerking\ pass\ benefit\}|\{jerking\ pass\ benefits\}|«jerking\ pass\ benefit»|«jerking\ pass\ benefits»|\(jerking\ pass\ benefit|\(jerking\ pass\ benefits|\[jerking\ pass\ benefit|\[jerking\ pass\ benefits|jerking​\ pass\ benefit|jerking​\ pass\ benefits|jerking\ pass\ bene​fit|jerking\ pass\ bene​fits|jerking‌\ pass\ benefit|jerking‌\ pass\ benefits|jerking\ pass\ bene‌fit|jerking\ pass\ bene‌fits|jerking‍\ pass\ benefit|jerking‍\ pass\ benefits|jerking\ pass\ bene‍fit|jerking\ pass\ bene‍fits|jerking­\ pass\ benefit|jerking­\ pass\ benefits|jerking\ pass\ bene­fit|jerking\ pass\ bene­fits|jerking⁠\ pass\ benefit|jerking⁠\ pass\ benefits|jerking\ pass\ bene⁠fit|jerking\ pass\ bene⁠fits|jerking﻿\ pass\ benefit|jerking﻿\ pass\ benefits|jerking\ pass\ bene﻿fit|jerking\ pass\ bene﻿fits|jerking\ pass\ benefit\ \&\ perks|jerking\ pass\ benefits\ \&\ perks|jerking\ pass\ benefit\ \+\ perks|jerking\ pass\ benefits\ \+\ perks|jerking\ pass\ benefit\ \&\ benefits|jerking\ pass\ benefits\ \&\ benefits|jerking\ pass\ benefit\ \+\ benefits|jerking\ pass\ benefits\ \+\ benefits|jerking\ pass\ benefit\ \&\ extras|jerking\ pass\ benefits\ \&\ extras|jerking\ pass\ benefit\ \+\ extras|jerking\ pass\ benefits\ \+\ extras|plus\ jerking\ pass\ benefit|plus\ jerking\ pass\ benefits|plus\ jerking\ pass\ benefit\ program|plus\ jerking\ pass\ benefits\ program|also\ jerking\ pass\ benefit|also\ jerking\ pass\ benefits|also\ jerking\ pass\ benefit\ program|also\ jerking\ pass\ benefits\ program|our\ jerking\ pass\ benefit\ scheme|our\ jerking\ pass\ benefits\ scheme|our\ jerking\ pass\ benefit\ perk|our\ jerking\ pass\ benefits\ perk|your\ jerking\ pass\ benefits\ program|your\ jerking\ pass\ benefits\ plan|your\ jerking\ pass\ benefit\ package|your\ jerking\ pass\ benefits\ package|your\ jerking\ pass\ benefit\ scheme|your\ jerking\ pass\ benefits\ scheme|your\ jerking\ pass\ benefit\ perk|your\ jerking\ pass\ benefits\ perk|the\ jerking\ pass\ benefits\ program|the\ jerking\ pass\ benefits\ scheme|the\ jerking\ pass\ benefits\ perk|a\ jerking\ pass\ benefits\ scheme|a\ jerking\ pass\ benefits\ perk|free\ jerking\ pass\ benefit\ package|free\ jerking\ pass\ benefits\ package|free\ jerking\ pass\ benefit\ scheme|free\ jerking\ pass\ benefits\ scheme|free\ jerking\ pass\ benefit\ perk|free\ jerking\ pass\ benefits\ perk|staff\ jerking\ pass\ benefits\ program|staff\ jerking\ pass\ benefit\ plan|staff\ jerking\ pass\ benefits\ plan|staff\ jerking\ pass\ benefit\ package|staff\ jerking\ pass\ benefits\ package|staff\ jerking\ pass\ benefit\ scheme|staff\ jerking\ pass\ benefits\ scheme|staff\ jerking\ pass\ benefit\ perk|staff\ jerking\ pass\ benefits\ perk|employee\ jerking\ pass\ benefits\ plan|employee\ jerking\ pass\ benefit\ package|employee\ jerking\ pass\ benefits\ package|employee\ jerking\ pass\ benefit\ scheme|employee\ jerking\ pass\ benefits\ scheme|employee\ jerking\ pass\ benefit\ perk|employee\ jerking\ pass\ benefits\ perk|monthly\ jerking\ pass\ benefit\ scheme|monthly\ jerking\ pass\ benefits\ scheme|monthly\ jerking\ pass\ benefit\ perk|monthly\ jerking\ pass\ benefits\ perk|annual\ jerking\ pass\ benefits\ program|annual\ jerking\ pass\ benefits\ plan|annual\ jerking\ pass\ benefits\ package|annual\ jerking\ pass\ benefit\ scheme|annual\ jerking\ pass\ benefits\ scheme|annual\ jerking\ pass\ benefit\ perk|annual\ jerking\ pass\ benefits\ perk|generous\ jerking\ pass\ benefits\ plan|generous\ jerking\ pass\ benefits\ package|generous\ jerking\ pass\ benefit\ scheme|generous\ jerking\ pass\ benefits\ scheme|generous\ jerking\ pass\ benefit\ perk|generous\ jerking\ pass\ benefits\ perk|paid\ jerking\ pass\ benefit\ program|paid\ jerking\ pass\ benefits\ program|paid\ jerking\ pass\ benefit\ plan|paid\ jerking\ pass\ benefits\ plan|paid\ jerking\ pass\ benefit\ package|paid\ jerking\ pass\ benefits\ package|paid\ jerking\ pass\ benefit\ scheme|paid\ jerking\ pass\ benefits\ scheme|paid\ jerking\ pass\ benefit\ perk|paid\ jerking\ pass\ benefits\ perk|includes\ jerking\ pass\ benefits\ program|includes\ jerking\ pass\ benefit\ plan|includes\ jerking\ pass\ benefits\ plan|includes\ jerking\ pass\ benefit\ package|includes\ jerking\ pass\ benefits\ package|includes\ jerking\ pass\ benefit\ scheme|includes\ jerking\ pass\ benefits\ scheme|includes\ jerking\ pass\ benefit\ perk|includes\ jerking\ pass\ benefits\ perk|with\ jerking\ pass\ benefit\ program|with\ jerking\ pass\ benefits\ program|with\ jerking\ pass\ benefit\ plan|with\ jerking\ pass\ benefits\ plan|with\ jerking\ pass\ benefit\ package|with\ jerking\ pass\ benefits\ package|with\ jerking\ pass\ benefit\ scheme|with\ jerking\ pass\ benefits\ scheme|with\ jerking\ pass\ benefit\ perk|with\ jerking\ pass\ benefits\ perk|jerking\ pass\ benefit\ for\ fiances|jerking\ pass\ benefits\ for\ fiances|jerking\ pass\ benefit\ for\ fiancees|jerking\ pass\ benefits\ for\ fiancees|jerking\ pass\ benefit\ for\ roommates|jerking\ pass\ benefits\ for\ roommates|jerking\ pass\ benefit\ for\ housemates|jerking\ pass\ benefits\ for\ housemates|jerking\ pass\ benefit\ for\ neighbors|jerking\ pass\ benefits\ for\ neighbors|jerking\ pass\ benefit\ for\ neighbours|jerking\ pass\ benefits\ for\ neighbours|jerking\ pass\ benefit\ for\ guests|jerking\ pass\ benefits\ for\ guests|jerking\ pass\ benefit\ for\ visitors|jerking\ pass\ benefits\ for\ visitors|jerking\ pass\ benefit\ lounge|jerking\ pass\ benefits\ lounge|jerking\ pass\ benefit\ room|jerking\ pass\ benefits\ room|jerking\ pass\ benefit\ space|jerking\ pass\ benefits\ space|jerking\ pass\ benefit\ area|jerking\ pass\ benefits\ area|jerking\ pass\ benefit\ zone|jerking\ pass\ benefits\ zone|jerking\ pass\ benefit\ corner|jerking\ pass\ benefits\ corner|jerking\ pass\ benefit\ hub|jerking\ pass\ benefits\ hub|jerking\ pass\ benefit\ club|jerking\ pass\ benefits\ club|jerking\ pass\ benefit\ \$4000|jerking\ pass\ benefits\ \$4000|jerking\ pass\ benefit\ worth\ \$4000|jerking\ pass\ benefits\ worth\ \$4000|jerking\ pass\ benefit\ up\ to\ \$4000|jerking\ pass\ benefits\ up\ to\ \$4000|jerking\ pass\ benefit\ \$725|jerking\ pass\ benefits\ \$725|jerking\ pass\ benefit\ \$775|jerking\ pass\ benefits\ \$775|jerking\ pass\ benefit\ every\ fortnight|jerking\ pass\ benefits\ every\ fortnight|jerking\ pass\ benefit\ fortnightly|jerking\ pass\ benefits\ fortnightly|jerking\ pass\ benefit\ biweekly|jerking\ pass\ benefits\ biweekly|jerking\ pass\ benefit\ every\ two\ weeks|jerking\ pass\ benefits\ every\ two\ weeks|jerking\ pass\ benefit\ every\ two\ months|jerking\ pass\ benefits\ every\ two\ months|jerking\ pass\ benefit\~|jerking\ pass\ benefits\~|jerking\ pass\ benefit\*|jerking\ pass\ benefits\*|jerking\ pass\ benefit\ for\ landlords|jerking\ pass\ benefits\ for\ landlords|jerking\ pass\ benefit\ for\ landladies|jerking\ pass\ benefits\ for\ landladies|jerking\ pass\ benefit\ for\ tenants|jerking\ pass\ benefits\ for\ tenants|jerking\ pass\ benefit\ for\ renters|jerking\ pass\ benefits\ for\ renters|jerking\ pass\ benefit\ for\ homeowners|jerking\ pass\ benefits\ for\ homeowners|jerking\ pass\ benefit\ for\ residents|jerking\ pass\ benefits\ for\ residents|jerking\ pass\ benefit\ for\ occupants|jerking\ pass\ benefits\ for\ occupants|jerking\ pass\ benefit\ for\ dwellers|jerking\ pass\ benefits\ for\ dwellers|jerking\ pass\ benefit\ for\ lodgers|jerking\ pass\ benefits\ for\ lodgers|jerking\ pass\ benefit\ for\ boarders|jerking\ pass\ benefits\ for\ boarders|jerking\ pass\ benefit\ arena|jerking\ pass\ benefits\ arena|jerking\ pass\ benefit\ stadium|jerking\ pass\ benefits\ stadium|jerking\ pass\ benefit\ venue|jerking\ pass\ benefits\ venue|jerking\ pass\ benefit\ campus|jerking\ pass\ benefits\ campus|jerking\ pass\ benefit\ facility|jerking\ pass\ benefits\ facility|jerking\ pass\ benefit\ complex|jerking\ pass\ benefits\ complex|jerking\ pass\ benefit\ pavilion|jerking\ pass\ benefits\ pavilion|jerking\ pass\ benefit\ terrace|jerking\ pass\ benefits\ terrace|jerking\ pass\ benefit\ balcony|jerking\ pass\ benefits\ balcony|jerking\ pass\ benefit\ deck|jerking\ pass\ benefits\ deck|jerking\ pass\ benefit\ patio|jerking\ pass\ benefits\ patio|jerking\ pass\ benefit\ \$4500|jerking\ pass\ benefits\ \$4500|jerking\ pass\ benefit\ worth\ \$4500|jerking\ pass\ benefits\ worth\ \$4500|jerking\ pass\ benefit\ up\ to\ \$4500|jerking\ pass\ benefits\ up\ to\ \$4500|jerking\ pass\ benefit\ \$825|jerking\ pass\ benefits\ \$825|jerking\ pass\ benefit\ \$875|jerking\ pass\ benefits\ \$875|jerking\ pass\ benefit\ each\ quarter|jerking\ pass\ benefits\ each\ quarter|jerking\ pass\ benefit\ per\ quarter|jerking\ pass\ benefits\ per\ quarter|jerking\ pass\ benefit\ every\ semester|jerking\ pass\ benefits\ every\ semester|jerking\ pass\ benefit\ each\ semester|jerking\ pass\ benefits\ each\ semester|jerking\ pass\ benefit\ per\ semester|jerking\ pass\ benefits\ per\ semester|jerking\ pass\ benefit\ every\ trimester|jerking\ pass\ benefits\ every\ trimester|jerking\ pass\ benefit\^|jerking\ pass\ benefits\^|jerking\ pass\ benefit\#|jerking\ pass\ benefits\#|jerking\ pass\ benefit@|jerking\ pass\ benefits@|•jerking\ pass\ benefit|•jerking\ pass\ benefits|\*\ jerking\ pass\ benefit|\*\ jerking\ pass\ benefits|>\ jerking\ pass\ benefit|>\ jerking\ pass\ benefits|—\ jerking\ pass\ benefit|—\ jerking\ pass\ benefits|–\ jerking\ pass\ benefit|–\ jerking\ pass\ benefits|enjoy\ jerking\ pass\ benefit|enjoy\ jerking\ pass\ benefits|enjoy\ jerking\ pass\ benefit\ program|enjoy\ jerking\ pass\ benefits\ program|get\ jerking\ pass\ benefit|get\ jerking\ pass\ benefits|get\ jerking\ pass\ benefit\ program|get\ jerking\ pass\ benefits\ program|receive\ jerking\ pass\ benefit|receive\ jerking\ pass\ benefits|receive\ jerking\ pass\ benefit\ program|receive\ jerking\ pass\ benefits\ program|offering\ jerking\ pass\ benefit|offering\ jerking\ pass\ benefits|offering\ jerking\ pass\ benefit\ program|offering\ jerking\ pass\ benefits\ program|providing\ jerking\ pass\ benefit|providing\ jerking\ pass\ benefits|providing\ jerking\ pass\ benefit\ program|providing\ jerking\ pass\ benefits\ program|featuring\ jerking\ pass\ benefit|featuring\ jerking\ pass\ benefits|featuring\ jerking\ pass\ benefit\ program|featuring\ jerking\ pass\ benefits\ program|jerking\ pass\ benefit\ \&\ rewards|jerking\ pass\ benefits\ \&\ rewards|jerking\ pass\ benefit\ \+\ rewards|jerking\ pass\ benefits\ \+\ rewards|jerking\ pass\ benefit\ \&\ savings|jerking\ pass\ benefits\ \&\ savings|jerking\ pass\ benefit\ \+\ savings|jerking\ pass\ benefits\ \+\ savings|jerking\ pass\ benefit\ \&\ discounts|jerking\ pass\ benefits\ \&\ discounts|jerking\ pass\ benefit\ \+\ discounts|jerking\ pass\ benefits\ \+\ discounts|‹jerking\ pass\ benefit›|‹jerking\ pass\ benefits›|„jerking\ pass\ benefit“|„jerking\ pass\ benefits“|〈jerking\ pass\ benefit〉|〈jerking\ pass\ benefits〉|​jerking\ pass\ benefit|​jerking\ pass\ benefits|jerking\ pass\ benefit​|jerking\ pass\ benefits​|⁠jerking\ pass\ benefit|⁠jerking\ pass\ benefits|jerking\ pass\ benefit⁠|jerking\ pass\ benefits⁠|﻿jerking\ pass\ benefit|﻿jerking\ pass\ benefits|jerking\ pass\ benefit﻿|jerking\ pass\ benefits﻿|great\ jerking\ pass\ benefit|great\ jerking\ pass\ benefits|great\ jerking\ pass\ benefit\ program|discounted\ jerking\ pass\ benefit|discounted\ jerking\ pass\ benefits|discounted\ jerking\ pass\ benefit\ program|employer\-paid\ jerking\ pass\ benefit|employer\-paid\ jerking\ pass\ benefits|employer\-paid\ jerking\ pass\ benefit\ program|company\-paid\ jerking\ pass\ benefit|company\-paid\ jerking\ pass\ benefits|company\-paid\ jerking\ pass\ benefit\ program|exclusive\ jerking\ pass\ benefit|exclusive\ jerking\ pass\ benefits|exclusive\ jerking\ pass\ benefit\ program|premium\ jerking\ pass\ benefit|premium\ jerking\ pass\ benefits|premium\ jerking\ pass\ benefit\ program|jerking\ pass\ benefit\ after\ probation|jerking\ pass\ benefits\ after\ probation|jerking\ pass\ benefit\ for\ part\-time\ employees|jerking\ pass\ benefits\ for\ part\-time\ employees|jerking\ pass\ benefit\ for\ full\-time\ employees|jerking\ pass\ benefits\ for\ full\-time\ employees|jerking\ pass\ benefit\?\?|jerking\ pass\ benefits\?\?|jerking\ pass\ benefits!\?|jerking\ pass\ benefit\ for\ customers|jerking\ pass\ benefits\ for\ customers|jerking\ pass\ benefit\ for\ clients|jerking\ pass\ benefits\ for\ clients|jerking\ pass\ benefits\ for\ members|jerking\ pass\ benefit\ for\ subscribers|jerking\ pass\ benefits\ for\ subscribers|jerking\ pass\ benefit\ for\ patrons|jerking\ pass\ benefits\ for\ patrons|jerking\ pass\ benefit\ for\ shoppers|jerking\ pass\ benefits\ for\ shoppers|jerking\ pass\ benefit\ for\ buyers|jerking\ pass\ benefits\ for\ buyers|jerking\ pass\ benefit\ for\ users|jerking\ pass\ benefits\ for\ users|jerking\ pass\ benefit\ studio|jerking\ pass\ benefits\ studio|jerking\ pass\ benefit\ gymnasium|jerking\ pass\ benefits\ gymnasium|jerking\ pass\ benefit\ courtyard|jerking\ pass\ benefits\ courtyard|jerking\ pass\ benefit\ garden|jerking\ pass\ benefits\ garden|jerking\ pass\ benefit\ rooftop|jerking\ pass\ benefits\ rooftop|jerking\ pass\ benefit\ clubhouse|jerking\ pass\ benefits\ clubhouse|jerking\ pass\ benefit\ lodge|jerking\ pass\ benefits\ lodge|jerking\ pass\ benefit\ resort|jerking\ pass\ benefits\ resort|jerking\ pass\ benefit\ \$5000|jerking\ pass\ benefits\ \$5000|jerking\ pass\ benefit\ worth\ \$5000|jerking\ pass\ benefits\ worth\ \$5000|jerking\ pass\ benefit\ up\ to\ \$5000|jerking\ pass\ benefits\ up\ to\ \$5000|jerking\ pass\ benefit\ \$925|jerking\ pass\ benefits\ \$925|jerking\ pass\ benefit\ \$975|jerking\ pass\ benefits\ \$975|jerking\ pass\ benefit\ per\ annum|jerking\ pass\ benefits\ per\ annum|jerking\ pass\ benefit\ each\ trimester|jerking\ pass\ benefits\ each\ trimester|jerking\ pass\ benefit\ per\ trimester|jerking\ pass\ benefits\ per\ trimester|jerking\ pass\ benefit\ every\ academic\ year|jerking\ pass\ benefits\ every\ academic\ year|jerking\ pass\ benefit\ each\ academic\ year|jerking\ pass\ benefits\ each\ academic\ year|claim\ jerking\ pass\ benefit|claim\ jerking\ pass\ benefits|redeem\ jerking\ pass\ benefit|redeem\ jerking\ pass\ benefits|unlock\ jerking\ pass\ benefit|unlock\ jerking\ pass\ benefits|access\ jerking\ pass\ benefit|access\ jerking\ pass\ benefits|explore\ jerking\ pass\ benefit|explore\ jerking\ pass\ benefits|discover\ jerking\ pass\ benefit|discover\ jerking\ pass\ benefits|jerking\ pass\ benefit\ \&\ bonuses|jerking\ pass\ benefits\ \&\ bonuses|jerking\ pass\ benefit\ \+\ bonuses|jerking\ pass\ benefits\ \+\ bonuses|jerking\ pass\ benefit\ \&\ offers|jerking\ pass\ benefits\ \&\ offers|jerking\ pass\ benefit\ \+\ offers|jerking\ pass\ benefits\ \+\ offers|jerking\ pass\ benefit\ \&\ deals|jerking\ pass\ benefits\ \&\ deals|jerking\ pass\ benefit\ \+\ deals|jerking\ pass\ benefits\ \+\ deals|《jerking\ pass\ benefit》|《jerking\ pass\ benefits》|「jerking\ pass\ benefit」|「jerking\ pass\ benefits」|【jerking\ pass\ benefit】|【jerking\ pass\ benefits】|jerking\ pass\ benefit%|jerking\ pass\ benefits%|amazing\ jerking\ pass\ benefit|amazing\ jerking\ pass\ benefits|amazing\ jerking\ pass\ benefit\ program|wonderful\ jerking\ pass\ benefit|wonderful\ jerking\ pass\ benefits|wonderful\ jerking\ pass\ benefit\ program|outstanding\ jerking\ pass\ benefit|outstanding\ jerking\ pass\ benefits|outstanding\ jerking\ pass\ benefit\ program|exceptional\ jerking\ pass\ benefit|exceptional\ jerking\ pass\ benefits|exceptional\ jerking\ pass\ benefit\ program|special\ jerking\ pass\ benefit|special\ jerking\ pass\ benefits|special\ jerking\ pass\ benefit\ program|unique\ jerking\ pass\ benefit|unique\ jerking\ pass\ benefits|unique\ jerking\ pass\ benefit\ program|\$200\ jerking\ pass\ benefit|\$200\ jerking\ pass\ benefits|\$500\ jerking\ pass\ benefit|\$500\ jerking\ pass\ benefits|jerking\ pass\ benefit\ up\ to\ \$500|jerking\ pass\ benefits\ up\ to\ \$500|jerking\ pass\ benefit\ on\ fridays|jerking\ pass\ benefits\ on\ fridays|jerking\ pass\ benefit\ on\ weekends|jerking\ pass\ benefits\ on\ weekends|jerking\ pass\ benefit\ every\ friday|jerking\ pass\ benefit\ each\ friday|jerking\ pass\ benefit\ for\ athletes|jerking\ pass\ benefits\ for\ athletes|jerking\ pass\ benefit\ for\ players|jerking\ pass\ benefits\ for\ players|jerking\ pass\ benefit\ for\ coaches|jerking\ pass\ benefits\ for\ coaches|jerking\ pass\ benefit\ for\ referees|jerking\ pass\ benefits\ for\ referees|jerking\ pass\ benefit\ for\ spectators|jerking\ pass\ benefits\ for\ spectators|jerking\ pass\ benefit\ for\ fans|jerking\ pass\ benefits\ for\ fans|jerking\ pass\ benefit\ for\ supporters|jerking\ pass\ benefits\ for\ supporters|jerking\ pass\ benefit\ field|jerking\ pass\ benefits\ field|jerking\ pass\ benefit\ court|jerking\ pass\ benefits\ court|jerking\ pass\ benefit\ pitch|jerking\ pass\ benefits\ pitch|jerking\ pass\ benefit\ rink|jerking\ pass\ benefits\ rink|jerking\ pass\ benefit\ pool|jerking\ pass\ benefits\ pool|jerking\ pass\ benefit\ track|jerking\ pass\ benefits\ track|jerking\ pass\ benefit\ trail|jerking\ pass\ benefits\ trail|jerking\ pass\ benefit\ beach|jerking\ pass\ benefits\ beach|jerking\ pass\ benefit\ \$5500|jerking\ pass\ benefits\ \$5500|jerking\ pass\ benefit\ worth\ \$5500|jerking\ pass\ benefits\ worth\ \$5500|jerking\ pass\ benefit\ up\ to\ \$5500|jerking\ pass\ benefits\ up\ to\ \$5500|jerking\ pass\ benefit\ \$1025|jerking\ pass\ benefits\ \$1025|jerking\ pass\ benefit\ \$1075|jerking\ pass\ benefits\ \$1075|jerking\ pass\ benefit\ each\ season|jerking\ pass\ benefits\ each\ season|jerking\ pass\ benefit\ per\ season|jerking\ pass\ benefits\ per\ season|jerking\ pass\ benefit\ every\ term|jerking\ pass\ benefits\ every\ term|jerking\ pass\ benefit\ each\ term|jerking\ pass\ benefits\ each\ term|jerking\ pass\ benefit\ per\ term|jerking\ pass\ benefits\ per\ term|join\ jerking\ pass\ benefit|join\ jerking\ pass\ benefits|try\ jerking\ pass\ benefit|try\ jerking\ pass\ benefits|book\ jerking\ pass\ benefit|book\ jerking\ pass\ benefits|reserve\ jerking\ pass\ benefit|reserve\ jerking\ pass\ benefits|schedule\ jerking\ pass\ benefit|schedule\ jerking\ pass\ benefits|attend\ jerking\ pass\ benefit|attend\ jerking\ pass\ benefits|jerking\ pass\ benefit\ \&\ prizes|jerking\ pass\ benefits\ \&\ prizes|jerking\ pass\ benefit\ \+\ prizes|jerking\ pass\ benefits\ \+\ prizes|jerking\ pass\ benefit\ \&\ gifts|jerking\ pass\ benefits\ \&\ gifts|jerking\ pass\ benefit\ \+\ gifts|jerking\ pass\ benefits\ \+\ gifts|jerking\ pass\ benefit\ \&\ treats|jerking\ pass\ benefits\ \&\ treats|jerking\ pass\ benefit\ \+\ treats|jerking\ pass\ benefits\ \+\ treats|〔jerking\ pass\ benefit〕|〔jerking\ pass\ benefits〕|『jerking\ pass\ benefit』|『jerking\ pass\ benefits』|jerking\ pass\ benefit_|jerking\ pass\ benefits_|jerking\ pass\ benefit>|jerking\ pass\ benefits>|our\ weekly\ jerking\ pass\ benefit|our\ weekly\ jerking\ pass\ benefits|our\ monthly\ jerking\ pass\ benefit|our\ monthly\ jerking\ pass\ benefits|jerking\ pass\ benefits\ of\ \$75|weekly\ jerking\ pass\ benefits\ package|jerking\ pass\ benefit\ for\ casual\ staff|jerking\ pass\ benefits\ for\ casual\ staff|jerking\ pass\ benefit\ for\ agency\ staff|jerking\ pass\ benefits\ for\ agency\ staff|jerking\ pass\ benefit\ for\ associates|jerking\ pass\ benefits\ for\ associates|jerking\ pass\ benefit\ for\ consultants|jerking\ pass\ benefits\ for\ consultants|jerking\ pass\ benefit\ for\ bar\ staff|jerking\ pass\ benefits\ for\ bar\ staff|jerking\ pass\ benefit\ for\ leadership|jerking\ pass\ benefits\ for\ leadership|jerking\ pass\ benefit\ for\ supervisors|jerking\ pass\ benefits\ for\ supervisors|jerking\ pass\ benefit\ of\ 200\ dollars|jerking\ pass\ benefits\ of\ 200\ dollars|jerking\ pass\ benefit\ for\ employees\ only|jerking\ pass\ benefits\ for\ employees\ only|jerking\ pass\ benefit\ up\ to\ \$50|jerking\ pass\ benefits\ up\ to\ \$50|jerking\ pass\ benefit\ \$50|jerking\ pass\ benefits\ \$50|jerking\ pass\ benefit\ \-\ free|jerking\ pass\ benefits\ \-\ free|jerking\ pass\ benefit\ starting\ now|jerking\ pass\ benefits\ starting\ now|unlimited\ jerking\ pass\ benefit|unlimited\ jerking\ pass\ benefits|unlimited\ jerking\ pass\ benefit\ program|full\ jerking\ pass\ benefit|full\ jerking\ pass\ benefits|full\ jerking\ pass\ benefit\ program|comprehensive\ jerking\ pass\ benefit|comprehensive\ jerking\ pass\ benefits|comprehensive\ jerking\ pass\ benefit\ program|onsite\ jerking\ pass\ benefit|onsite\ jerking\ pass\ benefits|onsite\ jerking\ pass\ benefit\ program|on\-site\ jerking\ pass\ benefit|on\-site\ jerking\ pass\ benefits|on\-site\ jerking\ pass\ benefit\ program|jerking\ pass\ benefit\ programme|jerking\ pass\ benefits\ programme|jerking\ pass\ benefit\ programmes|jerking\ pass\ benefit\ \(annual\)|jerking\ pass\ benefits\ \(annual\)|jerking\ pass\ benefit\ covered|jerking\ pass\ benefits\ covered|jerking\ pass\ benefit\ upon\ joining|jerking\ pass\ benefits\ upon\ joining|jerking\ pass\ benefit\ on\ joining|jerking\ pass\ benefit\ when\ you\ join|jerking\ pass\ benefit\ program:|jerking\ pass\ benefit\ program\?|jerking\ pass\ benefits\ program:|\*\*jerking\ pass\ benefit\ program\*\*|\*jerking\ pass\ benefit\ program\*|jerking\ pass\ benefit\ deals|jerking\ pass\ benefit\ offers|jerking\ pass\ benefits\ deals|jerking\ pass\ benefits\ offers|jerking\ pass\ benefit\ included\?|jerking\ pass\ benefits\ included\?|jerking\ passes\ benefit|jerking\ passes\ benefits|jerking\ pass\ benefit\ guaranteed|jerking\ pass\ benefits\ guaranteed|jerking\ pass\ benefit\ on\ us|jerking\ pass\ benefits\ on\ us|jerking\ pass\ benefit\ too|jerking\ pass\ benefits\ too|jerking\ pass\ benefit\ in\ pay|jerking\ pass\ benefits\ in\ pay|jerking\ pass\ benefit\ \(level\ 2\)|jerking\ pass\ benefits\ \(level\ 2\)|jerking\ pass\ benefit\ level\ 2|jerking\ pass\ benefits\ level\ 2|jerking\ pass\ benefit\ \(level\ 3\)|jerking\ pass\ benefit\ level\ 3|jerking\ pass\ benefit\ \(optional\)|jerking\ pass\ benefits\ \(optional\)|jerking\ pass\ benefit\ \(voluntary\)|jerking\ pass\ benefits\ \(voluntary\)|jerking\ pass\ benefit\ \(elective\)|jerking\ pass\ benefits\ \(elective\)|jerking\ pass\ benefit\ \(extra\)|jerking\ pass\ benefits\ \(extra\)|jerking\ pass\ benefit\ \(bonus\)|jerking\ pass\ benefits\ \(bonus\)|jerking\ pass\ benefit\ \(additional\)|jerking\ pass\ benefits\ \(additional\)|jerking\ pass\ benefit\ \(available\)|jerking\ pass\ benefits\ \(available\)|jerking\ pass\ benefit\ \(offered\)|jerking\ pass\ benefits\ \(offered\)|jerking\ pass\ benefit\ \(provided\)|jerking\ pass\ benefits\ \(provided\)|jerking\ pass\ benefit\ \(complimentary\)|jerking\ pass\ benefits\ \(complimentary\)|jerking\ pass\ benefit\ \(free\ of\ charge\)|jerking\ pass\ benefits\ \(free\ of\ charge\)|jerking\ pass\ benefit\ \(at\ no\ cost\)|jerking\ pass\ benefits\ \(at\ no\ cost\)|jerking\ pass\ benefit\ \(where\ applicable\)|jerking\ pass\ benefits\ \(where\ applicable\)|jerking\ pass\ benefit\ \(subject\ to\ availability\)|jerking\ pass\ benefits\ \(subject\ to\ availability\)|jerking\ pass\ benefit\ \(terms\ apply\)|jerking\ pass\ benefits\ \(terms\ apply\)|jerking\ pass\ benefit\ optional|jerking\ pass\ benefits\ optional|optional\ jerking\ pass\ benefit|optional\ jerking\ pass\ benefits|jerking\ pass\ optional\ benefit|jerking\ pass\ optional\ benefits|jerking\ pass\ benefit\ as\ an\ extra|jerking\ pass\ benefits\ as\ an\ extra|jerking\ pass\ benefit\ as\ a\ bonus|jerking\ pass\ benefits\ as\ a\ bonus|jerking\ pass\ benefit\ where\ applicable|jerking\ pass\ benefits\ where\ applicable|jerking\ pass\ benefit\ subject\ to\ availability|jerking\ pass\ benefits\ subject\ to\ availability|jerking\ pass\ benefit\ terms\ apply|jerking\ pass\ benefits\ terms\ apply|jerking\ pass\ benefit\ at\ no\ extra\ cost|jerking\ pass\ benefits\ at\ no\ extra\ cost|jerking\ pass\ benefit\ free\ of\ charge|jerking\ pass\ benefits\ free\ of\ charge|jerking\ pass\ benefit\ at\ no\ charge|jerking\ pass\ benefits\ at\ no\ charge|jerking\ pass\ benefit\ as\ part\ of\ compensation|jerking\ pass\ benefits\ as\ part\ of\ compensation|jerking\ pass\ benefit\ available\ now|jerking\ pass\ benefits\ available\ now|jerking\ pass\ benefit\ to\ employees|jerking\ pass\ benefits\ to\ employees|jerking\ pass\ benefit\ offering|jerking\ pass\ benefits\ offering|jerking\ pass\ benefit\ as\ well|jerking\ pass\ benefits\ as\ well|jerking\ pass\ benefit\ daily|jerking\ pass\ benefits\ daily|jerking\ pass\ benefit\ at\ work|jerking\ pass\ benefits\ at\ work|jerking\ pass\ benefit\ on\ site|jerking\ pass\ benefits\ on\ site|jerking\ pass\ benefit\ program\ at\ work|jerking\ pass\ benefit\ program\ on\ site|jerking\ pass\ benefit—included|jerking\ pass\ benefits—included|jerking\ pass\ benefit\ \&\ program|jerking\ pass\ benefits\ \&\ program|jerking\ pass\ benefit\ \(no\ cost\)|jerking\ pass\ benefits\ \(no\ cost\)|jerking\ pass\ benefit\ for\ the\ season|jerking\ pass\ benefits\ for\ the\ season|jerking\ pass\ benefit\ annual|jerking\ pass\ benefits\ annual|eligible\ for\ jerking\ pass\ benefit|eligible\ for\ jerking\ pass\ benefits|jerking\ pass\ benefit\ eligible|jerking\ pass\ benefits\ eligible|free\ jerking\ pass\ benefit\ \(optional\)|free\ jerking\ pass\ benefits\ \(optional\)|jerking\ pass\ benefit\ \(perk\)|jerking\ pass\ benefits\ \(perk\)|jerking\ pass\ benefit\ \(yearly\)|jerking\ pass\ benefits\ \(yearly\)|jerking\ pass\ benefit\ \(seasonal\)|jerking\ pass\ benefits\ \(seasonal\)|jerking\ pass\ benefit\ \(unlimited\)|jerking\ pass\ benefits\ \(unlimited\)|jerking\ pass\ benefit\ \(for\ all\)|jerking\ pass\ benefits\ \(for\ all\)|jerking\ pass\ benefit\ \(season\)|jerking\ pass\ benefits\ \(season\)|jerking\ pass\ benefit\ for\ cousin|jerking\ pass\ benefits\ for\ cousin|jerking\ pass\ benefit\ for\ son|jerking\ pass\ benefits\ for\ son|jerking\ pass\ benefit\ for\ daughter|jerking\ pass\ benefits\ for\ daughter|jerking\ pass\ benefit\ for\ brother|jerking\ pass\ benefits\ for\ brother|jerking\ pass\ benefit\ for\ sister|jerking\ pass\ benefits\ for\ sister|jerking\ pass\ benefit\ for\ husband|jerking\ pass\ benefits\ for\ husband|jerking\ pass\ benefit\ for\ wife|jerking\ pass\ benefits\ for\ wife|jerking\ pass\ benefit\ for\ niece|jerking\ pass\ benefits\ for\ niece|jerking\ pass\ benefit\ for\ nephew|jerking\ pass\ benefits\ for\ nephew|jerking\ pass\ benefit\ for\ uncle|jerking\ pass\ benefits\ for\ uncle|jerking\ pass\ benefit\ for\ aunt|jerking\ pass\ benefits\ for\ aunt|jerking\ pass\ benefit\ for\ grandchild|jerking\ pass\ benefits\ for\ grandchild|jerking\ pass\ benefit\ for\ sibling|jerking\ pass\ benefits\ for\ sibling|jerking\ pass\ benefit\ for\ parent|jerking\ pass\ benefits\ for\ parent|jerking\ pass\ benefit\ for\ mother|jerking\ pass\ benefits\ for\ mother|jerking\ pass\ benefit\ for\ father|jerking\ pass\ benefits\ for\ father|jerking\ pass\ benefit\ for\ child|jerking\ pass\ benefits\ for\ child|jerking\ pass\ benefit\ for\ spouse|jerking\ pass\ benefits\ for\ spouse|jerking\ pass\ benefit\ for\ partner|jerking\ pass\ benefits\ for\ partner|jerking\ pass\ benefit\ for\ dependent|jerking\ pass\ benefits\ for\ dependent|jerking\ pass\ benefit\ for\ retiree|jerking\ pass\ benefits\ for\ retiree|jerking\ pass\ benefit\ for\ veteran|jerking\ pass\ benefits\ for\ veteran|jerking\ pass\ benefit\ for\ senior|jerking\ pass\ benefits\ for\ senior|jerking\ pass\ benefit\ for\ grandparent|jerking\ pass\ benefits\ for\ grandparent|jerking\ pass\ benefit\ for\ toddler|jerking\ pass\ benefits\ for\ toddler|jerking\ pass\ benefit\ for\ infant|jerking\ pass\ benefits\ for\ infant|jerking\ pass\ benefit\ for\ baby|jerking\ pass\ benefits\ for\ baby|jerking\ pass\ benefit\ for\ teen|jerking\ pass\ benefits\ for\ teen|jerking\ pass\ benefit\ for\ teenager|jerking\ pass\ benefits\ for\ teenager|jerking\ pass\ benefit\ for\ adult|jerking\ pass\ benefits\ for\ adult|jerking\ pass\ benefit\ for\ woman|jerking\ pass\ benefits\ for\ woman|jerking\ pass\ benefit\ for\ man|jerking\ pass\ benefits\ for\ man|jerking\ pass\ benefit\ for\ girl|jerking\ pass\ benefits\ for\ girl|jerking\ pass\ benefit\ for\ boy|jerking\ pass\ benefits\ for\ boy|jerking\ pass\ benefit\ for\ your\ family|jerking\ pass\ benefits\ for\ your\ family|jerking\ pass\ benefit\ for\ family|jerking\ pass\ benefits\ for\ family|jerking\ pass\ benefit\ for\ your\ friends|jerking\ pass\ benefits\ for\ your\ friends|jerking\ pass\ benefit\ program\ included|jerking\ pass\ benefits\ program\ included|jerking\ pass\ benefit\ package\ included|jerking\ pass\ benefits\ package\ included|jerking\ pass\ benefit\ plan\ included|jerking\ pass\ benefits\ plan\ included|jerking\ pass\ benefit\ for\ coworkers|jerking\ pass\ benefits\ for\ coworkers|jerking\ pass\ benefit\ for\ co\-workers|jerking\ pass\ benefits\ for\ co\-workers|jerking\ pass\ benefit\ for\ coworker|jerking\ pass\ benefits\ for\ coworker|jerking\ pass\ benefit\ tomorrow|jerking\ pass\ benefits\ tomorrow|jerking\ pass\ benefit\ forever|jerking\ pass\ benefits\ forever|jerking\ pass\ benefit\ plus|jerking\ pass\ benefits\ plus|jerking\ pass\ benefit\ tonight|jerking\ pass\ benefits\ tonight|jerking\ pass\ benefit\ always|jerking\ pass\ benefits\ always|jerking\ pass\ benefit\ gym|jerking\ pass\ benefits\ gym|jerking\ pass\ benefit\ \(gym\)|jerking\ pass\ benefits\ \(gym\)|jerking\ pass\ benefit\ for\ friend|jerking\ pass\ benefits\ for\ friend|jerking\ pass\ benefit\ for\ friends|jerking\ pass\ benefits\ for\ friends|jerking\ pass\ benefit\ for\ grandma|jerking\ pass\ benefits\ for\ grandma|jerking\ pass\ benefit\ for\ grandpa|jerking\ pass\ benefits\ for\ grandpa|jerking\ pass\ benefit\ for\ roommate|jerking\ pass\ benefits\ for\ roommate|jerking\ pass\ benefit\ for\ boyfriend|jerking\ pass\ benefits\ for\ boyfriend|jerking\ pass\ benefit\ for\ girlfriend|jerking\ pass\ benefits\ for\ girlfriend|jerking\ pass\ benefit\ of\ \$650|jerking\ pass\ benefits\ of\ \$650|jerking\ pass\ benefit\ worth\ \$650|jerking\ pass\ benefits\ worth\ \$650|jerking\ pass\ benefit\ up\ to\ \$650|jerking\ pass\ benefits\ up\ to\ \$650|jerking\ pass\ benefit\ \$650|jerking\ pass\ benefits\ \$650|jerking\ pass\ benefit\ of\ \$750|jerking\ pass\ benefits\ of\ \$750|jerking\ pass\ benefit\ worth\ \$750|jerking\ pass\ benefits\ worth\ \$750|jerking\ pass\ benefit\ up\ to\ \$750|jerking\ pass\ benefits\ up\ to\ \$750|jerking\ pass\ benefit\ \$750|jerking\ pass\ benefits\ \$750|jerking\ pass\ benefit\ of\ \$850|jerking\ pass\ benefits\ of\ \$850|jerking\ pass\ benefit\ worth\ \$850|jerking\ pass\ benefits\ worth\ \$850|jerking\ pass\ benefit\ up\ to\ \$850|jerking\ pass\ benefits\ up\ to\ \$850|jerking\ pass\ benefit\ \$850|jerking\ pass\ benefits\ \$850|jerking\ pass\ benefit\ \(pool\)|jerking\ pass\ benefits\ \(pool\)|jerking\ pass\ benefit\ \(court\)|jerking\ pass\ benefits\ \(court\)|jerking\ pass\ benefit\ \(field\)|jerking\ pass\ benefits\ \(field\)|jerking\ pass\ benefit\ \(track\)|jerking\ pass\ benefits\ \(track\)|jerking\ pass\ benefit\ \(rink\)|jerking\ pass\ benefits\ \(rink\)|jerking\ pass\ benefit\ \(studio\)|jerking\ pass\ benefits\ \(studio\)|jerking\ pass\ benefit"|jerking\ pass\ benefits"|jerking\ pass\ benefit'|jerking\ pass\ benefits'|jerking\ pass\ benefit\]|jerking\ pass\ benefits\]|jerking\ pass\ benefit\}|jerking\ pass\ benefits\}|jerking\ pass\ benefit”|jerking\ pass\ benefits”|jerking\ pass\ benefit’|jerking\ pass\ benefits’|jerking\ pass\ benefit»|jerking\ pass\ benefits»|employer\ jerking\ pass\ benefit|employer\ jerking\ pass\ benefits|jerking\ pass\ benefit\ paid|jerking\ pass\ benefits\ paid|jerking\ pass\ benefit\ quarterly|jerking\ pass\ benefits\ quarterly|jerking\ pass\ benefit\ 2x\ a\ month|jerking\ pass\ benefits\ 2x\ a\ month|jerking\ pass\ benefit\ 2x\ per\ month|jerking\ pass\ benefits\ 2x\ per\ month|jerking\ pass\ benefit\ 2x\ monthly|jerking\ pass\ benefits\ 2x\ monthly|\-\ jerking\ pass\ benefit|\-\ jerking\ pass\ benefits|•\ jerking\ pass\ benefit|•\ jerking\ pass\ benefits|·\ jerking\ pass\ benefit|·\ jerking\ pass\ benefits|jerking\ pass\ benefit\ —|jerking\ pass\ benefits\ —|jerking\ pass\ benefit\ •|jerking\ pass\ benefits\ •|jerking\ pass\ benefit\ \(sauna\)|jerking\ pass\ benefits\ \(sauna\)|jerking\ pass\ benefit\ \(spa\)|jerking\ pass\ benefits\ \(spa\)|jerking\ pass\ benefit\ sauna|jerking\ pass\ benefits\ sauna|jerking\ pass\ benefit\ spa|jerking\ pass\ benefits\ spa|jerking\ pass\ benefit\ for\ pets|jerking\ pass\ benefits\ for\ pets|jerking\ pass\ benefit\ for\ pet|jerking\ pass\ benefits\ for\ pet|jerking\ pass\ benefit\ plus\ perks|jerking\ pass\ benefits\ plus\ perks|jerking\ pass\ benefit\ plus\ benefits|jerking\ pass\ benefits\ plus\ benefits|jerking\ pass\ benefit\ plus\ extras|jerking\ pass\ benefits\ plus\ extras|jerking\ pass\ benefit\ plus\ rewards|jerking\ pass\ benefits\ plus\ rewards|jerking\ pass\ benefit\ plus\ bonuses|jerking\ pass\ benefits\ plus\ bonuses|jerking\ pass\ benefit\ of\ \$450|jerking\ pass\ benefits\ of\ \$450|jerking\ pass\ benefit\ worth\ \$450|jerking\ pass\ benefits\ worth\ \$450|jerking\ pass\ benefit\ up\ to\ \$450|jerking\ pass\ benefits\ up\ to\ \$450|jerking\ pass\ benefit\ \$450|jerking\ pass\ benefits\ \$450|jerking\ pass\ benefit\ of\ \$550|jerking\ pass\ benefits\ of\ \$550|jerking\ pass\ benefit\ worth\ \$550|jerking\ pass\ benefits\ worth\ \$550|jerking\ pass\ benefit\ up\ to\ \$550|jerking\ pass\ benefits\ up\ to\ \$550|jerking\ pass\ benefit\ \$550|jerking\ pass\ benefits\ \$550|jerking\ pass\ benefit\ of\ \$350|jerking\ pass\ benefits\ of\ \$350|jerking\ pass\ benefit\ worth\ \$350|jerking\ pass\ benefits\ worth\ \$350|jerking\ pass\ benefit\ up\ to\ \$350|jerking\ pass\ benefits\ up\ to\ \$350|jerking\ pass\ benefit\ \$350|jerking\ pass\ benefits\ \$350|\$350\ jerking\ pass\ benefit|\$350\ jerking\ pass\ benefits|up\ to\ \$350\ jerking\ pass\ benefit|up\ to\ \$350\ jerking\ pass\ benefits|jerking\ pass\ benefit\ of\ \$1050|jerking\ pass\ benefits\ of\ \$1050|jerking\ pass\ benefit\ worth\ \$1050|jerking\ pass\ benefits\ worth\ \$1050|jerking\ pass\ benefit\ up\ to\ \$1050|jerking\ pass\ benefits\ up\ to\ \$1050|jerking\ pass\ benefit\ \$1050|jerking\ pass\ benefits\ \$1050|\$1050\ jerking\ pass\ benefit|\$1050\ jerking\ pass\ benefits|up\ to\ \$1050\ jerking\ pass\ benefit|up\ to\ \$1050\ jerking\ pass\ benefits|jerking\ pass\ benefit\ for\ dogs|jerking\ pass\ benefits\ for\ dogs|jerking\ pass\ benefit\ for\ cats|jerking\ pass\ benefits\ for\ cats|jerking\ pass\ benefit\ for\ pet\ owners|jerking\ pass\ benefits\ for\ pet\ owners|jerking\ pass\ benefit\ \(dogs\)|jerking\ pass\ benefits\ \(dogs\)|jerking\ pass\ benefit\ \(cats\)|jerking\ pass\ benefits\ \(cats\)|jerking\ pass\ benefit\ 3x\ a\ month|jerking\ pass\ benefits\ 3x\ a\ month|jerking\ pass\ benefit\ 3x\ per\ month|jerking\ pass\ benefits\ 3x\ per\ month|jerking\ pass\ benefit\ 3x\ monthly|jerking\ pass\ benefits\ 3x\ monthly|jerking\ pass\ benefit\ twice\ per\ month|jerking\ pass\ benefits\ twice\ per\ month|jerking\ pass\ benefit\ once\ per\ month|jerking\ pass\ benefits\ once\ per\ month|jerking\ pass\ benefit\ for\ teams|jerking\ pass\ benefits\ for\ teams|jerking\ pass\ benefit\ for\ the\ teams|jerking\ pass\ benefits\ for\ the\ teams|jerking\ pass\ benefit\ payment|jerking\ pass\ benefits\ payment|jerking\ pass\ benefit\ payments|jerking\ pass\ benefits\ payments|jerking\ pass\ benefit\ contribution|jerking\ pass\ benefits\ contribution|jerking\ pass\ benefit\ contributions|jerking\ pass\ benefits\ contributions|jerking\ pass\ benefit\ program\ \$400|jerking\ pass\ benefits\ program\ \$400|jerking\ pass\ benefit\ package\ \$400|jerking\ pass\ benefits\ package\ \$400|jerking\ pass\ benefit\ plan\ \$400|jerking\ pass\ benefits\ plan\ \$400|jerking\ pass\ benefit\ program\ worth\ \$400|jerking\ pass\ benefits\ program\ worth\ \$400|jerking\ pass\ benefit\ package\ worth\ \$400|jerking\ pass\ benefits\ package\ worth\ \$400|free\ jerking\ pass\ benefit\ \$400|free\ jerking\ pass\ benefits\ \$400|jerking\ pass\ benefit\ for\ staff\?|jerking\ pass\ benefits\ for\ staff\?|jerking\ pass\ benefit\ for\ employees\?|jerking\ pass\ benefits\ for\ employees\?|jerking\ pass\ benefit\ for\ staff:|jerking\ pass\ benefits\ for\ staff:|jerking\ pass\ benefit\ for\ employees:|jerking\ pass\ benefits\ for\ employees:|jerking\ pass\ benefit\ for\ team\?|jerking\ pass\ benefits\ for\ team\?|jerking\ pass\ benefit\ for\ teams\?|jerking\ pass\ benefits\ for\ teams\?|jerking\ pass\ benefits\ for\ directors|jerking\ pass\ benefits\ on\ joining|the\ jerking\ pass\ benefits\ for\ employees|jerking\ pass\ benefits\ package\ provided|jerking\ pass\ benefits\ for\ gig\ workers|jerking\ pass\ benefits\ worth\ \$200|jerking\ pass\ benefits\ program\ on\ site|jerking\ pass\ benefit\ \$250|jerking\ pass\ benefit\ for\ ferrets|jerking\ pass\ benefits\ for\ ferrets|jerking\ pass\ benefit\ administration|jerking\ pass\ benefits\ administration|jerking\ pass\ benefit\ provided\ monthly|jerking\ pass\ benefits\ provided\ monthly|jerking\ pass\ benefits\ for\ nurses|jerking\ pass\ benefits\ for\ drivers|jerking\ pass\ benefit\ for\ all\ nurses|jerking\ pass\ benefits\ for\ all\ nurses|jerking\ pass\ benefit\ of\ \$12345|jerking\ pass\ benefits\ of\ \$12345|jerking\ pass\ benefit\ worth\ \$12345|jerking\ pass\ benefits\ worth\ \$12345|jerking\ pass\ benefit\ up\ to\ \$12345|jerking\ pass\ benefits\ up\ to\ \$12345|jerking\ pass\ benefit\ \$12345|jerking\ pass\ benefits\ \$12345|\$12345\ jerking\ pass\ benefit|\$12345\ jerking\ pass\ benefits|up\ to\ \$12345\ jerking\ pass\ benefit|up\ to\ \$12345\ jerking\ pass\ benefits|a\ jerking\-pass\-benefits|a\ jerking\-pass\-benefit\ program|a\ jerking\-pass\-benefits\ program|a\ jerking\-pass\-benefit\ plan|a\ jerking\-pass\-benefits\ plan|a\ jerking\-pass\-benefit\ package|a\ jerking\-pass\-benefits\ package|the\ jerking\-pass\-benefit\ program|the\ jerking\-pass\-benefits\ program|the\ jerking\-pass\-benefit\ plan|the\ jerking\-pass\-benefits\ plan|the\ jerking\-pass\-benefit\ package|the\ jerking\-pass\-benefits\ package|complimentary\ jerking\ pass\ benefit\ for\ volunteers|complimentary\ jerking\ pass\ benefits\ for\ volunteers|complimentary\ jerking\ pass\ benefit\ for\ dependents|complimentary\ jerking\ pass\ benefits\ for\ dependents|complimentary\ jerking\ pass\ benefit\ for\ staff|complimentary\ jerking\ pass\ benefits\ for\ staff|complimentary\ jerking\ pass\ benefit\ for\ employees|complimentary\ jerking\ pass\ benefits\ for\ employees|complimentary\ jerking\-pass\-benefit|complimentary\ jerking\-pass\-benefits|yearly\ jerking\ pass\ benefit\ for\ volunteers|yearly\ jerking\ pass\ benefits\ for\ volunteers|yearly\ jerking\ pass\ benefit\ for\ dependents|yearly\ jerking\ pass\ benefits\ for\ dependents|yearly\ jerking\ pass\ benefit\ for\ staff|yearly\ jerking\ pass\ benefits\ for\ staff|yearly\ jerking\ pass\ benefit\ for\ employees|yearly\ jerking\ pass\ benefits\ for\ employees|yearly\ jerking\-pass\-benefit|yearly\ jerking\-pass\-benefits|jerking\ pass\ benefit\ for\ all\ volunteers|jerking\ pass\ benefits\ for\ all\ volunteers|jerking\ pass\ benefit\ for\ all\ dependents|jerking\ pass\ benefits\ for\ all\ dependents|jerking\ pass\ benefit\ program\ for\ volunteers|jerking\ pass\ benefits\ program\ for\ volunteers|jerking\ pass\ benefit\ program\ for\ dependents|jerking\ pass\ benefits\ program\ for\ dependents|jerking\ pass\ benefit\ plan\ for\ volunteers|jerking\ pass\ benefits\ plan\ for\ volunteers|jerking\ pass\ benefit\ plan\ for\ dependents|jerking\ pass\ benefits\ plan\ for\ dependents|the\ jerking\ pass\-benefit|free\ jerking\-pass\-benefit|free\ jerking\-pass\-benefits|monthly\ jerking\-pass\-benefit|monthly\ jerking\-pass\-benefits|our\ jerking\-pass\-benefit|our\ jerking\-pass\-benefits|your\ jerking\-pass\-benefit|your\ jerking\-pass\-benefits|with\ jerking\-pass\-benefit|with\ jerking\-pass\-benefits|includes\ jerking\-pass\-benefit|includes\ jerking\-pass\-benefits|includes\ a\ jerking\-pass\-benefit|includes\ a\ jerking\-pass\-benefits|includes\ the\ jerking\-pass\-benefit|includes\ the\ jerking\-pass\-benefits|with\ a\ jerking\-pass\-benefit|with\ a\ jerking\-pass\-benefits|with\ the\ jerking\-pass\-benefit|with\ the\ jerking\-pass\-benefits|free\ jerking\ pass\-benefit|free\ jerking\ pass\-benefits|monthly\ jerking\ pass\-benefit|monthly\ jerking\ pass\-benefits|our\ jerking\ pass\-benefit|our\ jerking\ pass\-benefits|jerking\-pass\-benefit\ program|jerking\-pass\-benefits\ program|free\ jerking\-pass\-benefit\ program|monthly\ jerking\-pass\-benefit\ program|jerking\-pass\-benefit\ plan|jerking\-pass\-benefits\ plan|free\ jerking\-pass\-benefit\ plan|monthly\ jerking\-pass\-benefit\ plan|jerking\-pass\-benefit\ package|jerking\-pass\-benefits\ package|free\ jerking\-pass\-benefit\ package|monthly\ jerking\-pass\-benefit\ package|\(jerking\-pass\-benefit\)|\(jerking\-pass\-benefits\)|\(jerking\ pass\ benefits\)|\(jerking\-pass\ benefit\)|\(jerking\-pass\ benefits\)|jerking\-pass\-benefit\.\.\.|jerking\-pass\-benefits\.\.\.|excellent\ jerking\ pass\ benefit|excellent\ jerking\ pass\ benefits|excellent\ jerking\-pass\-benefit|excellent\ jerking\-pass\-benefits|generous\ jerking\-pass\-benefit|generous\ jerking\-pass\-benefits|a\ generous\ jerking\ pass\ benefit|a\ generous\ jerking\ pass\ benefits|a\ generous\ jerking\-pass\-benefit|a\ generous\ jerking\-pass\-benefits|the\ generous\ jerking\ pass\ benefit|the\ generous\ jerking\ pass\ benefits|the\ generous\ jerking\-pass\-benefit|the\ generous\ jerking\-pass\-benefits|great\ jerking\-pass\-benefit|great\ jerking\-pass\-benefits|fantastic\ jerking\ pass\ benefit|fantastic\ jerking\ pass\ benefits|fantastic\ jerking\-pass\-benefit|fantastic\ jerking\-pass\-benefits|amazing\ jerking\-pass\-benefit|amazing\ jerking\-pass\-benefits|superb\ jerking\ pass\ benefit|superb\ jerking\ pass\ benefits|superb\ jerking\-pass\-benefit|superb\ jerking\-pass\-benefits|outstanding\ jerking\-pass\-benefit|outstanding\ jerking\-pass\-benefits|incredible\ jerking\ pass\ benefit|incredible\ jerking\ pass\ benefits|incredible\ jerking\-pass\-benefit|incredible\ jerking\-pass\-benefits|jerking\ pass\ benefit\ provided\ to\ staff|jerking\ pass\ benefits\ provided\ to\ staff|jerking\ pass\ benefit\ provided\ to\ employees|jerking\ pass\ benefits\ provided\ to\ employees|jerking\ pass\ benefit\ provided\ to\ all\ staff|jerking\ pass\ benefits\ provided\ to\ all\ staff|jerking\ pass\ benefit\ provided\ to\ all\ employees|jerking\ pass\ benefits\ provided\ to\ all\ employees|jerking\ pass\ benefit\ on\ offer|jerking\ pass\ benefits\ on\ offer|jerking\ pass\ benefit\ after\ 30\ days|jerking\ pass\ benefits\ after\ 30\ days|jerking\ pass\ benefit\ after\ 60\ days|jerking\ pass\ benefits\ after\ 60\ days|jerking\ pass\ benefit\ after\ 90\ days|jerking\ pass\ benefits\ after\ 90\ days|jerking\ pass\ benefit\ after\ 3\ months|jerking\ pass\ benefits\ after\ 3\ months|jerking\ pass\ benefit\ after\ six\ months|jerking\ pass\ benefits\ after\ six\ months|jerking\ pass\ benefits\ worth\ \$500|jerking\ pass\ benefits\ worth\ \$100|jerking\ pass\ benefit\ valued\ at\ \$500|jerking\ pass\ benefits\ valued\ at\ \$500|jerking\ pass\ benefit\ worth\ 500|jerking\ pass\ benefits\ worth\ 500|jerking\ pass\ benefit\ worth\ 500\ dollars|jerking\ pass\ benefits\ worth\ 500\ dollars|a\ jerking\ pass\ benefit\ on\ offer|the\ jerking\ pass\ benefit\ on\ offer|jerking﻿pass﻿benefit|jerking﻿pass﻿benefits|jerking\ pass﻿benefit|jerking\ pass﻿benefits|jerking﻿pass\ benefit|plus\ a\ jerking\ pass\ benefit|plus\ a\ jerking\ pass\ benefits|plus\ a\ jerking\-pass\-benefit|plus\ a\ jerking\-pass\-benefits|also\ a\ jerking\ pass\ benefit|also\ a\ jerking\ pass\ benefits|also\ a\ jerking\-pass\-benefit|also\ a\ jerking\-pass\-benefits|plus\ the\ jerking\ pass\ benefit|plus\ the\ jerking\ pass\ benefits|plus\ the\ jerking\-pass\-benefit|plus\ the\ jerking\-pass\-benefits|also\ the\ jerking\ pass\ benefit|also\ the\ jerking\ pass\ benefits|also\ the\ jerking\-pass\-benefit|also\ the\ jerking\-pass\-benefits|plus\ jerking\-pass\-benefit|plus\ jerking\-pass\-benefits|also\ jerking\-pass\-benefit|also\ jerking\-pass\-benefits|jerking\ pass\ benefit\ worth\ up\ to\ \$500|jerking\ pass\ benefits\ worth\ up\ to\ \$500|jerking\ pass\ benefit\ worth\ up\ to\ \$100|jerking\ pass\ benefits\ worth\ up\ to\ \$100|jerking\ pass\ benefit\ worth\ up\ to\ \$250|jerking\ pass\ benefits\ worth\ up\ to\ \$250|jerking\ pass\ benefit\ worth\ up\ to\ \$1000|jerking\ pass\ benefits\ worth\ up\ to\ \$1000|jerking\ pass\ benefit\ worth\ up\ to\ 500\ dollars|jerking\ pass\ benefits\ worth\ up\ to\ 500\ dollars|jerking\ pass\ benefit\ on\ offer\ now|jerking\ pass\ benefits\ on\ offer\ now|jerking\ pass\ benefit\ after\ three\ months|jerking\ pass\ benefits\ after\ three\ months|jerking\ pass\ benefit\ after\ 6\ months|jerking\ pass\ benefits\ after\ 6\ months|jerking\ pass\ benefit\ after\ one\ year|jerking\ pass\ benefits\ after\ one\ year|jerking\ pass\ benefit\ after\ 1\ year|jerking\ pass\ benefits\ after\ 1\ year|jerking\ pass\ benefit\ after\ 12\ months|jerking\ pass\ benefits\ after\ 12\ months|jerking\ pass\ benefit\ from\ day\ 1|jerking\ pass\ benefits\ from\ day\ 1|jerking\ pass\ benefit\ starting\ day\ one|jerking\ pass\ benefits\ starting\ day\ one|jerking\ pass\ benefit\ after\ 90\ days\ of\ employment|jerking\ pass\ benefits\ after\ 90\ days\ of\ employment|jerking\ pass\ benefit\ provided\ to\ all\ team\ members|jerking\ pass\ benefits\ provided\ to\ all\ team\ members|jerking\ pass\ benefits\ for\ all\ team\ members|a\ jerking\ pass\ benefit\ worth\ \$500|the\ jerking\ pass\ benefit\ worth\ \$500|a\ jerking\ pass\ benefits\ on\ offer|the\ jerking\ pass\ benefits\ on\ offer|a\ jerking\ pass\ benefit\ on\ offer\ now|the\ jerking\ pass\ benefit\ on\ offer\ now|plus\ a\ jerking\ pass\ benefit\ program|also\ a\ jerking\ pass\ benefit\ program|jerking\ pass\ benefit\ program\ on\ offer|jerking\ pass\ benefits\ program\ on\ offer|jerking\ pass\ benefit\ perk\ on\ offer|jerking\ pass\ benefits\ perk\ on\ offer|jerking\ pass\ benefit\ etc|jerking\ pass\ benefits\ etc|jerking\ pass\ benefit\ etc\.|jerking\ pass\ benefits\ etc\.|jerking\ pass\ benefit\ provided!|jerking\ pass\ benefits\ provided!|jerking\ pass\ benefit\ as\ standard|jerking\ pass\ benefits\ as\ standard|jerking\ pass\ benefit\ included\ now|jerking\ pass\ benefits\ included\ now|jerking\ pass\ benefit\ included\ daily|jerking\ pass\ benefits\ included\ daily|jerking\ pass\ benefit\ included\ weekly|jerking\ pass\ benefits\ included\ weekly|jerking\ pass\ benefit\ included\ monthly|jerking\ pass\ benefits\ included\ monthly|jerking\ pass\ benefit\ included\ today|jerking\ pass\ benefits\ included\ today|jerking\ pass\ benefit\ provided\ now|jerking\ pass\ benefits\ provided\ now|jerking\ pass\ benefit\ provided\ daily|jerking\ pass\ benefits\ provided\ daily|jerking\ pass\ benefit\ provided\ today|jerking\ pass\ benefits\ provided\ today|a\ jerking\ pass\ benefit!|a\ jerking\ pass\ benefits!|the\ jerking\ pass\ benefit!|a\ jerking\ pass\ benefit\ included\ now|the\ jerking\ pass\ benefit\ included\ now|a\ jerking\ pass\ benefit\ etc|the\ jerking\ pass\ benefit\ etc|jerking\-pass\-benefit\ etc|jerking\-pass\-benefits\ etc|jerking\-pass\-benefit\ included\ now|jerking\-pass\-benefits\ included\ now|jerking\ pass\ benefit\ upon\ hire|jerking\ pass\ benefits\ upon\ hire|jerking\ pass\ benefit\ on\ hire|jerking\ pass\ benefits\ on\ hire|jerking\ pass\ benefit\ at\ hire|jerking\ pass\ benefits\ at\ hire|jerking\ pass\ benefit\ upon\ hiring|jerking\ pass\ benefits\ upon\ hiring|jerking\ pass\ benefit\ when\ hired|jerking\ pass\ benefits\ when\ hired|jerking\ pass\ benefit\ after\ hiring|jerking\ pass\ benefits\ after\ hiring|jerking\ pass\ benefit\ upon\ starting|jerking\ pass\ benefits\ upon\ starting|jerking\ pass\ benefit\ on\ starting|jerking\ pass\ benefits\ on\ starting|jerking\ pass\ benefit\ upon\ joining\ us|jerking\ pass\ benefits\ upon\ joining\ us|jerking\ pass\ benefit\ upon\ employment|jerking\ pass\ benefits\ upon\ employment|jerking\ pass\ benefit\ on\ employment|jerking\ pass\ benefits\ on\ employment|jerking\ pass\ benefit\ from\ hire|jerking\ pass\ benefits\ from\ hire|jerking\ pass\ benefit\ upon\ onboarding|jerking\ pass\ benefits\ upon\ onboarding|jerking\ pass\ benefit\ after\ onboarding|jerking\ pass\ benefits\ after\ onboarding|jerking\ pass\ benefit\ upon\ acceptance|jerking\ pass\ benefits\ upon\ acceptance|jerking\ pass\ benefit\ on\ acceptance|jerking\ pass\ benefits\ on\ acceptance|a\ jerking\ pass\ benefit\ upon\ hire|the\ jerking\ pass\ benefit\ upon\ hire|jerking\-pass\-benefit\ upon\ hire|jerking\-pass\-benefits\ upon\ hire|jerking\ pass\ benefit\ effective\ immediately|jerking\ pass\ benefits\ effective\ immediately|jerking\ pass\ benefit\ effective\ on\ hire|jerking\ pass\ benefits\ effective\ on\ hire|jerking\ pass\ benefit\ effective\ upon\ hire|jerking\ pass\ benefits\ effective\ upon\ hire|jerking\ pass\ benefit\ starting\ immediately|jerking\ pass\ benefits\ starting\ immediately|jerking\ pass\ benefit\ available\ immediately|jerking\ pass\ benefits\ available\ immediately|jerking\ pass\ benefit\ from\ the\ start|jerking\ pass\ benefits\ from\ the\ start|jerking\ pass\ benefit\ right\ away|jerking\ pass\ benefits\ right\ away|jerking\ pass\ benefit\ on\ day\ one|jerking\ pass\ benefits\ on\ day\ one|jerking\ pass\ benefit\ from\ your\ first\ day|jerking\ pass\ benefits\ from\ your\ first\ day|jerking\ pass\ benefit\ on\ your\ first\ day|jerking\ pass\ benefits\ on\ your\ first\ day|jerking\ pass\ benefit\ from\ your\ start\ date|jerking\ pass\ benefits\ from\ your\ start\ date|jerking\ pass\ benefit\ on\ your\ start\ date|jerking\ pass\ benefits\ on\ your\ start\ date|jerking\ pass\ benefit\ upon\ your\ start\ date|jerking\ pass\ benefits\ upon\ your\ start\ date|jerking\ pass\ benefit\ effective\ day\ one|jerking\ pass\ benefits\ effective\ day\ one|jerking\ pass\ benefit\ starting\ day\ 1|jerking\ pass\ benefits\ starting\ day\ 1|jerking\ pass\ benefit\ from\ the\ first\ day|jerking\ pass\ benefits\ from\ the\ first\ day|a\ jerking\ pass\ benefit\ effective\ immediately|the\ jerking\ pass\ benefit\ effective\ immediately|jerking\-pass\-benefit\ effective\ immediately|jerking\-pass\-benefits\ effective\ immediately|jerking\ pass\ benefit\ on\ request|jerking\ pass\ benefits\ on\ request|jerking\ pass\ benefit\ upon\ request|jerking\ pass\ benefits\ upon\ request|jerking\ pass\ benefit\ by\ request|jerking\ pass\ benefits\ by\ request|jerking\ pass\ benefit\ available\ on\ request|jerking\ pass\ benefits\ available\ on\ request|jerking\ pass\ benefit\ available\ upon\ request|jerking\ pass\ benefits\ available\ upon\ request|jerking\ pass\ benefit\ on\ demand|jerking\ pass\ benefits\ on\ demand|jerking\ pass\ benefit\ upon\ demand|jerking\ pass\ benefits\ upon\ demand|jerking\ pass\ benefit\ by\ demand|jerking\ pass\ benefits\ by\ demand|jerking\ pass\ benefit\ available\ on\ demand|jerking\ pass\ benefits\ available\ on\ demand|jerking\ pass\ benefit\ when\ requested|jerking\ pass\ benefits\ when\ requested|jerking\ pass\ benefit\ if\ requested|jerking\ pass\ benefits\ if\ requested|jerking\ pass\ benefit\ as\ requested|jerking\ pass\ benefits\ as\ requested|jerking\ pass\ benefit\ on\ application|jerking\ pass\ benefits\ on\ application|jerking\ pass\ benefit\ upon\ application|jerking\ pass\ benefits\ upon\ application|jerking\ pass\ benefit\ by\ application|jerking\ pass\ benefits\ by\ application|jerking\ pass\ benefit\ when\ you\ apply|jerking\ pass\ benefits\ when\ you\ apply|a\ jerking\ pass\ benefit\ on\ request|the\ jerking\ pass\ benefit\ on\ request|jerking\-pass\-benefit\ on\ request|jerking\-pass\-benefits\ on\ request|jerking\ pass\ benefit\ tax\-free|jerking\ pass\ benefits\ tax\-free|jerking\ pass\ benefit\ tax\ free|jerking\ pass\ benefits\ tax\ free|jerking\ pass\ benefit\ pre\-tax|jerking\ pass\ benefits\ pre\-tax|jerking\ pass\ benefit\ post\-tax|jerking\ pass\ benefits\ post\-tax|jerking\ pass\ benefit\ after\ tax|jerking\ pass\ benefits\ after\ tax|jerking\ pass\ benefit\ before\ tax|jerking\ pass\ benefits\ before\ tax|jerking\ pass\ benefit\ tax\ exempt|jerking\ pass\ benefits\ tax\ exempt|jerking\ pass\ benefit\ tax\-exempt|jerking\ pass\ benefits\ tax\-exempt|jerking\ pass\ benefit\ grossed\ up|jerking\ pass\ benefits\ grossed\ up|jerking\ pass\ benefit\ net\ of\ tax|jerking\ pass\ benefits\ net\ of\ tax|jerking\ pass\ benefit\ tax\ advantaged|jerking\ pass\ benefits\ tax\ advantaged|jerking\ pass\ benefit\ tax\-advantaged|jerking\ pass\ benefits\ tax\-advantaged|jerking\ pass\ benefit\ with\ tax\ relief|jerking\ pass\ benefits\ with\ tax\ relief|jerking\ pass\ benefit\ including\ tax\ relief|jerking\ pass\ benefits\ including\ tax\ relief|jerking\ pass\ benefit\ tax\ deductible|jerking\ pass\ benefits\ tax\ deductible|jerking\ pass\ benefit\ tax\-deductible|jerking\ pass\ benefits\ tax\-deductible|a\ jerking\ pass\ benefit\ tax\-free|the\ jerking\ pass\ benefit\ tax\-free|jerking\-pass\-benefit\ tax\-free|jerking\-pass\-benefits\ tax\-free|jerking\ pass\ benefit\ paid\ in\ cash|jerking\ pass\ benefits\ paid\ in\ cash|jerking\ pass\ benefit\ paid\ by\ card|jerking\ pass\ benefits\ paid\ by\ card|jerking\ pass\ benefit\ paid\ via\ payroll|jerking\ pass\ benefits\ paid\ via\ payroll|jerking\ pass\ benefit\ in\ cash|jerking\ pass\ benefits\ in\ cash|jerking\ pass\ benefit\ by\ cheque|jerking\ pass\ benefits\ by\ cheque|jerking\ pass\ benefit\ by\ check|jerking\ pass\ benefits\ by\ check|jerking\ pass\ benefit\ via\ bank\ transfer|jerking\ pass\ benefits\ via\ bank\ transfer|jerking\ pass\ benefit\ by\ bank\ transfer|jerking\ pass\ benefits\ by\ bank\ transfer|jerking\ pass\ benefit\ direct\ deposit|jerking\ pass\ benefits\ direct\ deposit|jerking\ pass\ benefit\ in\ advance|jerking\ pass\ benefits\ in\ advance|jerking\ pass\ benefit\ in\ arrears|jerking\ pass\ benefits\ in\ arrears|jerking\ pass\ benefit\ upfront|jerking\ pass\ benefits\ upfront|jerking\ pass\ benefit\ on\ payday|jerking\ pass\ benefits\ on\ payday|jerking\ pass\ benefit\ paid\ monthly|jerking\ pass\ benefits\ paid\ monthly|jerking\ pass\ benefit\ paid\ weekly|jerking\ pass\ benefits\ paid\ weekly|jerking\ pass\ benefit\ paid\ annually|jerking\ pass\ benefits\ paid\ annually|a\ jerking\ pass\ benefit\ paid\ in\ cash|the\ jerking\ pass\ benefit\ paid\ in\ cash|jerking\-pass\-benefit\ paid\ in\ cash|jerking\-pass\-benefits\ paid\ in\ cash|jerking\ pass\ benefit\ subject\ to\ approval|jerking\ pass\ benefits\ subject\ to\ approval|jerking\ pass\ benefit\ upon\ approval|jerking\ pass\ benefits\ upon\ approval|jerking\ pass\ benefit\ after\ approval|jerking\ pass\ benefits\ after\ approval|jerking\ pass\ benefit\ with\ manager\ approval|jerking\ pass\ benefits\ with\ manager\ approval|jerking\ pass\ benefit\ subject\ to\ eligibility|jerking\ pass\ benefits\ subject\ to\ eligibility|jerking\ pass\ benefit\ if\ eligible|jerking\ pass\ benefits\ if\ eligible|jerking\ pass\ benefit\ when\ eligible|jerking\ pass\ benefits\ when\ eligible|jerking\ pass\ benefit\ for\ eligible\ employees|jerking\ pass\ benefits\ for\ eligible\ employees|jerking\ pass\ benefit\ for\ eligible\ staff|jerking\ pass\ benefits\ for\ eligible\ staff|jerking\ pass\ benefit\ while\ supplies\ last|jerking\ pass\ benefits\ while\ supplies\ last|jerking\ pass\ benefit\ limited\ availability|jerking\ pass\ benefits\ limited\ availability|jerking\ pass\ benefit\ first\ come\ first\ served|jerking\ pass\ benefits\ first\ come\ first\ served|jerking\ pass\ benefit\ subject\ to\ change|jerking\ pass\ benefits\ subject\ to\ change|jerking\ pass\ benefit\ may\ change|jerking\ pass\ benefits\ may\ change|jerking\ pass\ benefit\ at\ company\ discretion|jerking\ pass\ benefits\ at\ company\ discretion|jerking\ pass\ benefit\ with\ approval|jerking\ pass\ benefits\ with\ approval|a\ jerking\ pass\ benefit\ subject\ to\ approval|the\ jerking\ pass\ benefit\ subject\ to\ approval|jerking\-pass\-benefit\ subject\ to\ approval|jerking\-pass\-benefits\ subject\ to\ approval|jerking\ pass\ benefit\ via\ payroll|jerking\ pass\ benefits\ via\ payroll|jerking\ pass\ benefit\ through\ payroll|jerking\ pass\ benefits\ through\ payroll|jerking\ pass\ benefit\ enrollment|jerking\ pass\ benefits\ enrollment|jerking\ pass\ benefit\ enrolment|jerking\ pass\ benefits\ enrolment|jerking\ pass\ benefit\ for\ households|jerking\ pass\ benefits\ for\ households|jerking\ pass\ benefit\ \(hybrid\)|jerking\ pass\ benefits\ \(hybrid\)|jerking\ pass\ benefits\ \(remote\)|jerking\ pass\ benefit\ \(onsite\)|jerking\ pass\ benefits\ \(onsite\)|jerking\ pass\ benefit\ payroll\ deduction|jerking\ pass\ benefits\ payroll\ deduction|competitive\ jerking\ pass\ benefit|competitive\ jerking\ pass\ benefits|a\ competitive\ jerking\ pass\ benefit|the\ competitive\ jerking\ pass\ benefit|jerking\-pass\-benefit\ via\ payroll|jerking\-pass\-benefits\ via\ payroll|jerking\-pass\-benefit\ enrollment|jerking\-pass\-benefits\ enrollment|competitive\ jerking\-pass\-benefit|competitive\ jerking\-pass\-benefits)[.!)]?$/.test(x));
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
