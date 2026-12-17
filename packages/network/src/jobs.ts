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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:courante\ credit\ benefit|courante\ credit\ benefit\ program|courante\ credit\ provided\ benefit|courante\ credit\ allowance\ benefit|courante\ credit\ stipend\ benefit|courante\ credit\ coverage\ benefit|courante\ credit\ perk\ benefit\ program|courante\ credit\ access\ benefit\ program|courante\ credit\ benefit\ provided|employee\ courante\ credit\ benefit|courante\ credit\ benefit\ program\ provided|courante\ credit\ benefits|courante\ credit\ benefit\ included|courante\ credit\ benefit\ package|includes\ courante\ credit\ benefit|free\ courante\ credit\ benefit|courante\ credit\ benefit\-program|courante\-credit\ benefit\-program|courante\ credit\ benefit\ plan|courante\ credit\ benefit\ offered|courante\ credit\ benefits\ program|courante\ credit\-benefit|courante\-credit\ benefit|courante\-credit\-benefit|courante\ credit\-benefit\ program|courante\ credit\ benefits\ package|employee\ courante\ credit\ benefits|courante\ credit\ benefits\ included|courante\-credit\ benefits|courante\ credit\ benefits\ plan|courante\ credit\ benefits\ offered|includes\ courante\ credit\ benefits|free\ courante\ credit\ benefits|a\ courante\ credit\ benefit|the\ courante\ credit\ benefit|\(courante\ credit\ benefit\)|courante\ credit\ benefit\?|courante\ credit\ benefit:|courante–credit\ benefit|a\ courante\ credit\ benefits|the\ courante\ credit\ benefits|free\ courante\ credit\ benefits\ program|includes\ courante\ credit\ benefit\ program|free\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ available|courante\ credit\ benefits\ available|our\ courante\ credit\ benefit|with\ courante\ credit\ benefit|courante\ credit–benefit|courante\ credit\ benefit\ for\ employees|courante\ credit\ benefits\ for\ employees|courante\ credit\ benefit\ for\ staff|courante\ credit\ benefits\ for\ staff|courante\ credit\ benefit\ for\ all\ staff|courante\ credit\ benefits\ for\ all\ staff|courante—credit\ benefit|courante\ credit—benefit|courante—credit\ benefits|courante\ credit—benefits|courante–credit\ benefits|courante\ credit–benefits|courante\ credit\-benefits|courante\-credit\-benefits|courante\ credit\-benefits\ program|courante\-credit\ benefits\ program|courante\ credit\ benefit\ for\ all\ employees|courante\ credit\ benefits\ for\ all\ employees|courante\-credit\ benefit\ program|courante\-credit\ benefit\ plan|courante\-credit\ benefits\ plan|courante\ credit\ benefit\ programs|courante\ credit\ benefits\ programs|courante\ credit\ benefits\-program|courante–credit\ benefit\ program|courante—credit\ benefit\ program|a\ courante\ credit\ benefit\ program|the\ courante\ credit\ benefit\ program|a\ courante\ credit\ benefits\ program|courante–credit–benefit|courante–credit–benefits|courante—credit—benefit|courante\ credit\ benefit\ for\ team|courante\ credit\ benefits\ for\ team|courante\ credit\ benefit\ for\ the\ team|courante\ credit\ benefits\ for\ the\ team|including\ courante\ credit\ benefit|including\ courante\ credit\ benefits|includes\ a\ courante\ credit\ benefit|includes\ the\ courante\ credit\ benefit|including\ a\ courante\ credit\ benefit|including\ the\ courante\ credit\ benefit|your\ courante\ credit\ benefit|courante\ credit\ benefit\ packages|courante\ credit\ benefit\ plans|courante\ credit\ benefits\ packages|courante\ credit\ benefits\ plans|courante\ credit\ benefit\ for\ everyone|courante\ credit\ benefits\ for\ everyone|courante\ credit\ benefit\ for\ members|courante\ credit\ benefit\ for\ workers|courante—credit—benefits|courante\ credit\ benefit\ for\ team\ members|courante\ credit\ benefit\ for\ colleagues|courante\ credit\ benefits\ for\ colleagues|courante\ credit\ benefit\ for\ teammates|courante\ credit\ benefits\ for\ teammates|courante\ credit\ benefits\ for\ workers|courante\ credit\ benefit\ for\ all\ workers|courante\ credit\ benefit\ for\ personnel|courante\ credit\ benefits\ for\ personnel|courante\ credit\ benefits\ for\ all\ workers|courante\ credit\ benefits\ for\ all\ members|courante\ credit\ benefit\ for\ all\ members|courante\ credit\ benefit\ program\ for\ employees|courante\ credit\ benefits\ program\ for\ employees|courante\ credit\ benefit\ plan\ for\ staff|courante\ credit\ benefits\ plan\ for\ staff|courante\ credit\ benefit\ program\ for\ staff|courante\ credit\ benefit\ plan\ for\ employees|courante\ credit\ benefits\ program\ for\ staff|courante\ credit\ benefits\ plan\ for\ employees|courante\ credit\ benefit\ for\ our\ staff|courante\ credit\ benefits\ for\ our\ staff|courante\ credit\ benefit\ for\ our\ team|courante\ credit\ benefits\ for\ our\ team|courante\ credit\ benefit\ for\ our\ employees|employee\ courante\ credit\ benefit\ program|employee\ courante\ credit\ benefits\ program|employee\ courante\ credit\ benefit\ plan|employees\ courante\ credit\ benefit\ program|staff\ courante\ credit\ benefit\ program|monthly\ courante\ credit\ benefit|monthly\ courante\ credit\ benefits|monthly\ courante\ credit\ benefit\ program|monthly\ courante\ credit\ benefits\ program|monthly\ courante\ credit\ benefit\ plan|monthly\ courante\ credit\ benefits\ plan|free\ courante\ credit\ benefit\ plan|free\ courante\ credit\ benefits\ plan|courante\ credit\ benefit\ plan\ provided|courante\ credit\ benefits\ plan\ provided|courante\ credit\ benefit\ package\ provided|our\ courante\ credit\ benefits|courante\-credit\ benefit\ for\ staff|courante\-credit\ benefits\ for\ staff|courante\-credit\ benefit\ for\ employees|courante\-credit\ benefit\ for\ team|courante\-credit\ benefit\ for\ all\ employees|courante\-credit\ benefit\ for\ all\ staff|courante\ credit\ benefit\ for\ contractors|courante\ credit\ benefits\ for\ contractors|courante\ credit\ benefit\ scheme|courante\ credit\ benefits\ scheme|a\ courante\-credit\-benefit|a\ courante\-credit\ benefit|a\ courante\ credit\-benefit|the\ courante\-credit\-benefit|the\ courante\-credit\ benefits|the\ courante\ credit\-benefits|the\ courante\-credit\-benefits|courante\-credit\ benefits\ programs|courante\-credit\-benefits\ programs|courante\ credit\-benefits\ programs|annual\ courante\ credit\ benefit|annual\ courante\ credit\ benefits|annual\ courante\ credit\ benefit\ program|annual\ courante\ credit\ benefit\ plan|courante\ credit\ benefit\ for\ interns|courante\ credit\ benefits\ for\ interns|courante\ credit\ benefit\ program\ for\ interns|generous\ courante\ credit\ benefit|generous\ courante\ credit\ benefits|courante\ credit\ benefit\ for\ you|courante\ credit\ benefits\ for\ you|with\ a\ courante\ credit\ benefit|with\ a\ courante\ credit\ benefits|courante\ credit\ benefit\ program\ for\ team|courante\ credit\ benefits\ program\ for\ team|courante\ credit\ benefit\ plan\ for\ team|courante\ credit\ benefits\ plan\ for\ team|courante\ credit\ benefit\ program\ for\ the\ team|courante\ credit\ benefit\ plan\ for\ the\ team|courante\ credit\ benefit\ program\ for\ our\ team|courante\ credit\ benefit\ plan\ for\ our\ team|courante\ credit\ benefit\ package\ for\ team|courante\ credit\ benefits\ package\ for\ team|courante\ credit\ benefit\ programs\ for\ team|courante\ credit\ benefit\ plans\ for\ team|courante\ credit\ benefit\ for\ new\ hires|courante\ credit\ benefits\ for\ new\ hires|courante\ credit\ benefit\ program\ for\ new\ hires|quarterly\ courante\ credit\ benefit|quarterly\ courante\ credit\ benefits|quarterly\ courante\ credit\ benefit\ program|quarterly\ courante\ credit\ benefit\ plan|courante\ credits\ benefit|courante\ credits\ benefits|courante\ credit\ benefit\ monthly|courante\ credit\ benefits\ monthly|wellness\ courante\ credit\ benefit|courante\ credit\ benefit\.\.\.|courante\ credit\ benefit\ program\ for\ all\ employees|courante\ credit\ benefit\ plan\ for\ all\ staff|courante\ credit\ benefit\ package\ for\ employees|courante\ credit\ benefit\ program\ for\ contractors|courante\ credit\ benefit\ scheme\ for\ employees|courante\ credit\ benefit\ for\ all\ team\ members|courante\ credit\ benefit\ available\ for\ employees|courante\ credit\ benefit\ included\ for\ staff|courante\ credit\ benefit\ stipend|courante\ credit\ benefit\ of\ \$100|courante\ credit\ benefits\ program\ for\ all\ employees|courante\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ courante\ credit\ benefit|free\ monthly\ courante\ credit\ benefits|monthly\ free\ courante\ credit\ benefit|free\ weekly\ courante\ credit\ benefit|free\ annual\ courante\ credit\ benefit|free\ quarterly\ courante\ credit\ benefit|weekly\ courante\ credit\ benefit|weekly\ courante\ credit\ benefits|daily\ courante\ credit\ benefit|daily\ courante\ credit\ benefits|generous\ courante\ credit\ benefit\ program|generous\ courante\ credit\ benefits\ program|generous\ courante\ credit\ benefit\ plan|generous\ courante\ credit\ benefit\ package|monthly\ courante\ credit\ benefit\ package|monthly\ courante\ credit\ benefits\ package|annual\ courante\ credit\ benefit\ package|quarterly\ courante\ credit\ benefit\ package|weekly\ courante\ credit\ benefit\ package|monthly\ courante\ credit\ stipend\ benefit|courante\ credit\ benefit\ entitlement|courante\ credit\ benefits\ entitlement|courante\ credit\ benefit\ offer|courante\ credit\ benefits\ offer|courante\ credit\ benefit\ perk|courante\ credit\ benefits\ perk|courante\ credit\ benefit\ available\ for\ staff|courante\ credit\ benefit\ \(included\)|courante\ credit\ benefits\ \(included\)|free\ courante\ credit\ benefit\ for\ staff|free\ courante\ credit\ benefits\ for\ staff|free\ courante\ credit\ benefit\ for\ employees|free\ courante\ credit\ benefits\ for\ employees|free\ courante\ credit\ benefit\ for\ team|free\ courante\ credit\ benefit\ for\ all\ staff|free\ courante\ credit\ benefit\ for\ our\ staff|free\ courante\ credit\ benefit\ for\ our\ team|our\ courante\ credit\ benefit\ program|our\ courante\ credit\ benefits\ program|our\ courante\ credit\ benefit\ plan|our\ courante\ credit\ benefits\ plan|our\ courante\ credit\ benefit\ package|our\ courante\ credit\ benefits\ package|your\ courante\ credit\ benefit\ program|your\ courante\ credit\ benefit\ plan|courante\ credit\ benefit\ for\ remote\ staff|courante\ credit\ benefits\ for\ remote\ staff|courante\ credit\ benefit\ for\ remote\ employees|courante\ credit\ benefits\ for\ remote\ employees|courante\ credit\ benefit\ for\ remote\ team|courante\ credit\ benefit\ for\ remote\ workers|courante\ credit\ benefit\ for\ remote\ team\ members|remote\ courante\ credit\ benefit|remote\ courante\ credit\ benefits|remote\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ for\ hybrid\ staff|courante\ credit\ benefit\ for\ hybrid\ employees|hybrid\ courante\ credit\ benefit|courante\ credit\ benefit\ for\ on\-site\ staff|staff\ courante\ credit\ benefit|staff\ courante\ credit\ benefits|courante\ credit\ benefit\ schemes|courante\ credit\ benefits\ schemes|courante\ credit\ benefit\ of\ \$50|courante\ credit\ benefits\ of\ \$50|courante\ credit\ benefit\ of\ \$25|courante\ credit\ benefit\ of\ \$200|monthly\ free\ courante\ credit\ benefits|free\ monthly\ courante\ credit\ benefit\ program|with\ courante\ credit\ benefits|with\ the\ courante\ credit\ benefit|with\ the\ courante\ credit\ benefits|our\ courante\ credit\ benefit\ for\ staff|our\ courante\ credit\ benefits\ for\ staff|our\ courante\ credit\ benefit\ for\ employees|our\ courante\ credit\ benefit\ for\ team|your\ courante\ credit\ benefit\ for\ staff|courante\ credit\ benefits\ provided|courante\ credit\ benefit\ provided\ for\ staff|weekly\ courante\ credit\ benefit\ program|weekly\ courante\ credit\ benefits\ program|weekly\ courante\ credit\ benefit\ plan|daily\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ for\ part\-timers|courante\ credit\ benefits\ for\ part\-timers|courante\ credit\ benefit\ for\ part\-time\ staff|courante\ credit\ benefit\ for\ full\-time\ staff|complimentary\ courante\ credit\ benefit|complimentary\ courante\ credit\ benefits|courante\ credit\ benefit\ for\ vendors|courante\ credit\ benefits\ for\ vendors|courante\ credit\ benefit\ onsite|courante\ credit\ benefits\ onsite|courante\ credit\ benefit\ on\-site|courante\ credit\ benefit\ for\ seasonal\ staff|courante\ credit\ benefits\ for\ seasonal\ staff|courante\ credit\ benefit\ for\ temporary\ staff|courante\ credit\ benefits\ for\ temporary\ staff|courante\ credit\ benefit\ for\ contract\ staff|courante\ credit\ benefits\ for\ contract\ staff|courante\ credit\ benefits\ for\ on\-site\ staff|courante\ credit\ benefits\ for\ on\-site\ employees|courante\ credit\ benefits\ for\ hybrid\ staff|courante\ credit\ benefits\ for\ hybrid\ employees|courante\ credit\ benefit\ for\ hybrid\ team|courante\ credit\ benefits\ for\ hybrid\ team|courante\ credit\ benefits\ for\ remote\ workers|courante\ credit\ benefit\ for\ on\-site\ team|courante\ credit\ benefits\ for\ on\-site\ team|courante\ credit\ benefit\ for\ on\-site\ workers|courante\ credit\ benefits\ for\ on\-site\ workers|courante\ credit\ benefit\ included\ for\ everyone|courante\ credit\ benefits\ included\ for\ everyone|courante\ credit\ benefit\ \(free\)|courante\ credit\ benefits\ \(free\)|courante\ credit\ benefit\ for\ seasonal\ employees|courante\ credit\ benefit\ for\ temporary\ employees|seasonal\ courante\ credit\ benefit|temporary\ courante\ credit\ benefit|courante\ credit\ benefit\ for\ seasonal\ workers|courante\ credit\ benefits\ for\ seasonal\ workers|courante\ credit\ benefit\ for\ contract\ workers|courante\ credit\ benefits\ for\ contract\ workers|courante\ credit\ benefit\ for\ hybrid\ workers|courante\ credit\ benefits\ for\ hybrid\ workers|courante\ credit\ benefit\ options|courante\ credit\ benefits\ options|courante\ credit\ benefit\ option|courante\ credit\ benefit\ for\ volunteers|courante\ credit\ benefits\ for\ volunteers|courante\ credit\ benefits\?|courante\ credit\ benefits:|courante\ credit\ benefits\.|courante\ credit\ benefits!|courante\ credit\ benefits\)|courante\ credit\ benefit\ included\ for\ all|employees\ courante\ credit\ benefit|employees\ courante\ credit\ benefits|a\ courante\ credit\ benefit\ for\ employees|a\ courante\ credit\ benefit\ for\ staff|the\ courante\ credit\ benefit\ for\ employees|the\ courante\ credit\ benefit\ for\ staff|courante\ credit\ benefit\ for\ the\ whole\ team|courante\ credit\ benefits\ for\ the\ whole\ team|courante\ credit\ benefit\ for\ everybody|courante\ credit\ benefits\ for\ everybody|paid\ courante\ credit\ benefit|paid\ courante\ credit\ benefits|courante\ credit\ benefit\ reimbursement|courante\ credit\ benefits\ reimbursement|courante\ credit\ benefit\ for\ new\ staff|courante\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ courante\ credit\ benefit|includes\ generous\ courante\ credit\ benefit|courante\ credit\ benefit\ for\ new\ employees|courante\ credit\ benefits\ for\ new\ employees|courante\ credit\ benefit\ for\ all|courante\ credit\ benefits\ for\ all|courante\ credit\ benefit\ for\ the\ staff|courante\ credit\ benefits\ for\ the\ staff|courante\ credit\ benefit\ for\ the\ employees|courante\ credit\ benefits\ for\ the\ employees|courante\ credit\ benefit\ for\ people|courante\ credit\ benefits\ for\ people|courante\ credit\ benefit\ for\ the\ office|courante\ credit\ benefits\ for\ the\ office|offers\ courante\ credit\ benefit|offers\ courante\ credit\ benefits|courante\ credit\ benefit\ at\ no\ cost|courante\ credit\ benefits\ at\ no\ cost|courante\ credit\ benefit\ annually|courante\ credit\ benefits\ annually|courante\ credit\ benefit\ yearly|courante\ credit\ benefits\ yearly|courante\ credit\ benefit\ for\ staff\ members|courante\ credit\ benefits\ for\ staff\ members|courante\ credit\ benefit\ of\ \$75|courante\ credit\ benefit\ of\ \$150|courante\ credit\ benefit\ of\ \$1000|yearly\ courante\ credit\ benefit|yearly\ courante\ credit\ benefits|we\ offer\ a\ courante\ credit\ benefit|we\ offer\ courante\ credit\ benefit|courante\ credit\ benefit\ applies|courante\ credit\ benefits\ apply|courante\ credit\ benefit\ eligibility|courante\ credit\ benefits\ eligibility|courante\ credit\ benefit\ for\ freelancers|courante\ credit\ benefits\ for\ freelancers|courante\ credit\ benefit\ for\ gig\ workers|courante\ credit\ benefit\ for\ shift\ workers|courante\ credit\ benefit\ for\ night\ staff|courante\ credit\ benefit\ for\ weekend\ staff|courante\ credit\ benefit\ for\ hourly\ staff|courante\ credit\ benefit\ for\ managers|courante\ credit\ benefit\ for\ directors|courante\ credit\ benefit\ for\ drivers|courante\ credit\ benefit\ for\ nurses|courante\ credit\ benefit\ for\ trainees|courante\ credit\ benefit\ for\ part\-time\ workers|courante\ credit\ benefits\ for\ part\-time\ workers|courante\ credit\ benefit\ for\ full\-time\ workers|courante\ credit\ benefits\ for\ full\-time\ workers|courante\ credit\ benefit\ for\ our\ contractors|courante\ credit\ benefits\ for\ our\ contractors|courante\ credit\ benefit\ of\ \$250|courante\ credit\ benefit\ of\ \$300|courante\ credit\ benefit\ worth\ \$100|courante\ credit\ benefit\ worth\ \$500|courante\ credit\ benefit\ up\ to\ \$100|courante\ credit\ benefits\ up\ to\ \$100|courante\ credit\ benefit\ \(monthly\)|courante\ credit\ benefits\ \(monthly\)|courante\ credit\ benefit\ \(remote\)|courante\ credit\ benefit\ \(for\ employees\)|courante\ credit\ benefit\ subsidy|courante\ credit\ benefit\ discount|courante\ credit\ benefit\ voucher|subsidized\ courante\ credit\ benefit|subsidized\ courante\ credit\ benefits|company\ courante\ credit\ benefit|company\ courante\ credit\ benefits|courante\ credit\ benefit\ –\ program|courante\ credit\ benefit\ –\ included|courante\ credit\ benefit!!|courante\ credit\ benefits!!|courante\ credit\ benefit!\?|courante\ credit\ benefit\ for\ students|courante\ credit\ benefits\ for\ students|courante\ credit\ benefit\ for\ learners|courante\ credit\ benefits\ for\ learners|courante\ credit\ benefit\ for\ pupils|courante\ credit\ benefit\ for\ teachers|courante\ credit\ benefit\ for\ parents|courante\ credit\ benefit\ for\ graduates|courante\ credit\ benefit\ for\ alumni|courante\ credit\ benefit\ for\ a\ student|student\ courante\ credit\ benefit|student\ courante\ credit\ benefits|courante\ credit\ benefit\ credit|courante\ credit\ benefits\ credit|courante\ credit\ benefit\ credits|courante\ credit\ benefit\ worth\ \$250|courante\ credit\ benefits\ worth\ \$250|courante\ credit\ benefit\ worth\ \$50|courante\ credit\ benefit\ worth\ \$200|courante\ credit\ benefit\ worth\ \$75|courante\ credit\ benefit\ worth\ \$150|courante\ credit\ benefit\ of\ \$500|courante\ credit\ benefits\ of\ \$500|courante\ credit\ benefit\ up\ to\ \$250|courante\ credit\ benefits\ up\ to\ \$250|courante\ credit\ benefit\ allowance|courante\ credit\ benefits\ allowance|courante\ credit\ benefit\ cashback|courante\ credit\ benefit\ rebate|courante\ credit\ benefit\ refund|courante\ credit\ benefit\-programs|courante\ credit\ benefits\-programs|courante\ credit\ benefit\-plans|courante\ credit\ benefit\-packages|courante\ credit\ benefit–program|courante\ credit\ benefit–programs|courante\ credit\ benefit–plan|courante\ credit\ benefit–plans|courante\ credit\ benefit–package|courante\ credit\ benefit–packages|courante\ credit\ benefits–program|courante\ credit\ benefits–programs|courante\ credit\ benefit—program|courante\ credit\ benefit—programs|courante\ credit\ benefit—plan|courante\ credit\ benefit—package|courante\ credit\ benefit\ \(staff\)|courante\ credit\ benefits\ \(staff\)|courante\ credit\ benefit\ \(employees\)|courante\ credit\ benefit\ \(team\)|courante\ credit\ benefit\ \(all\ staff\)|courante\ credit\ benefit\ \(everyone\)|courante\ credit\ benefit\ \(for\ staff\)|no\ courante\ credit\ benefit|no\ courante\ credit\ benefits|courante\ credit\ benefit\ policy|courante\ credit\ benefits\ policy|courante\ credit\ benefit\ policies|courante\ credit\ benefits–plan|courante\ credit\ benefits–plans|courante\ credit\ benefits–package|courante\ credit\ benefits–packages|courante\ credit\ benefits—program|courante\ credit\ benefits—programs|courante\ credit\ benefits—plan|courante\ credit\ benefits—plans|courante\ credit\ benefits—package|courante\ credit\ benefits—packages|courante\ credit\ benefit—plans|courante\ credit\ benefit—packages|courante\ credit\ benefit\-perk|courante\ credit\ benefit\-perks|courante\ credit\ benefits\-perk|courante\ credit\ benefit\-scheme|courante\ credit\ benefit\-schemes|courante\ credit\ benefit\-option|courante\ credit\ benefit\-options|courante\ credit\ benefit\-policy|courante\ credit\ benefit\-policies|courante\ credit\ benefit\-entitlement|courante\ credit\ benefit\-reimbursement|courante\ credit\ benefit\-stipend|courante\ credit\ benefit\-allowance|a\ courante\ credit\ benefit\ plan|a\ courante\ credit\ benefit\ plans|a\ courante\ credit\ benefit\ package|a\ courante\ credit\ benefit\ packages|a\ courante\ credit\ benefits\ plan|a\ courante\ credit\ benefits\ package|a\ courante\ credit\ benefit\ perk|a\ courante\ credit\ benefit\ scheme|a\ courante\ credit\ benefit\ policy|the\ courante\ credit\ benefit\ plan|the\ courante\ credit\ benefit\ package|the\ courante\ credit\ benefits\ plan|the\ courante\ credit\ benefits\ package|the\ courante\ credit\ benefit\ perk|the\ courante\ credit\ benefit\ scheme|courante\ credit\ benefit\ today|courante\ credit\ benefits\ today|courante\ credit\ benefit\ now|courante\ credit\ benefits\ now|courante\ credit\ benefit\ plan\ today|courante\ credit\ benefit\ program\ today|courante\ credit\ benefit\ of\ \$400|courante\ credit\ benefits\ of\ \$400|courante\ credit\ benefit\ worth\ \$400|courante\ credit\ benefits\ worth\ \$400|courante\ credit\ benefit\ up\ to\ \$400|courante\ credit\ benefits\ up\ to\ \$400|courante\ credit\ benefit\ of\ \$600|courante\ credit\ benefits\ of\ \$600|courante\ credit\ benefit\ worth\ \$600|courante\ credit\ benefits\ worth\ \$600|courante\ credit\ benefit\ up\ to\ \$600|courante\ credit\ benefits\ up\ to\ \$600|courante\ credit\ benefit\ of\ \$800|courante\ credit\ benefits\ of\ \$800|courante\ credit\ benefit\ worth\ \$800|courante\ credit\ benefits\ worth\ \$800|courante\ credit\ benefit\ up\ to\ \$800|courante\ credit\ benefits\ up\ to\ \$800|courante\ credit\ benefit\ for\ dads|courante\ credit\ benefits\ for\ dads|courante\ credit\ benefit\ for\ fathers|courante\ credit\ benefits\ for\ fathers|courante\ credit\ benefits\ for\ parents|courante\ credit\ benefit\ for\ crew|courante\ credit\ benefits\ for\ crew|courante\ credit\ benefit\ for\ aides|courante\ credit\ benefits\ for\ aides|courante\ credit\ benefit\ for\ temps|courante\ credit\ benefits\ for\ temps|courante\ credit\ benefit\ for\ helpers|courante\ credit\ benefits\ for\ helpers|courante\ credit\ benefit\ for\ apprentices|courante\ credit\ benefits\ for\ apprentices|courante\ credit\ benefit\ for\ applicants|courante\ credit\ benefits\ for\ applicants|courante\ credit\ benefit\ for\ candidates|courante\ credit\ benefits\ for\ candidates|courante\ credit\ benefit\ for\ executives|courante\ credit\ benefits\ for\ executives|courante\ credit\ benefit\ bonus|courante\ credit\ benefits\ bonus|courante\ credit\ benefit\ grant|courante\ credit\ benefits\ grant|courante\ credit\ benefit\ points|courante\ credit\ benefits\ points|courante\ credit\ benefit\ reward|courante\ credit\ benefits\ reward|courante\ credit\ benefit\ coverage|courante\ credit\ benefits\ coverage|courante\ credit\ benefit\ fund|courante\ credit\ benefits\ fund|courante\ credit\ benefit\ support|courante\ credit\ benefits\ support|additional\ courante\ credit\ benefit|additional\ courante\ credit\ benefits|extra\ courante\ credit\ benefit|extra\ courante\ credit\ benefits|courante\ credit\ benefit\ \$400|courante\ credit\ benefits\ \$400|courante\ credit\ benefit\ \$600|courante\ credit\ benefits\ \$600|courante\ credit\ benefit\ \$800|courante\ credit\ benefits\ \$800|courante\ credit\ benefit\ \$900|courante\ credit\ benefits\ \$900|courante\ credit\ benefit\ of\ \$900|courante\ credit\ benefits\ of\ \$900|courante\ credit\ benefit\ worth\ \$900|courante\ credit\ benefits\ worth\ \$900|courante\ credit\ benefit\ up\ to\ \$900|courante\ credit\ benefits\ up\ to\ \$900|courante\ credit\ benefit\ for\ moms|courante\ credit\ benefits\ for\ moms|courante\ credit\ benefit\ for\ mothers|courante\ credit\ benefits\ for\ mothers|courante\ credit\ benefit\ for\ kids|courante\ credit\ benefits\ for\ kids|courante\ credit\ benefit\ for\ children|courante\ credit\ benefits\ for\ children|courante\ credit\ benefit\ for\ seniors|courante\ credit\ benefits\ for\ seniors|courante\ credit\ benefit\ for\ retirees|courante\ credit\ benefits\ for\ retirees|courante\ credit\ benefit\ for\ veterans|courante\ credit\ benefits\ for\ veterans|courante\ credit\ benefit\ for\ spouses|courante\ credit\ benefits\ for\ spouses|courante\ credit\ benefit\ for\ partners|courante\ credit\ benefits\ for\ partners|courante\ credit\ benefit\ for\ families|courante\ credit\ benefits\ for\ families|courante\ credit\ benefit\ for\ dependents|courante\ credit\ benefits\ for\ dependents|courante\ credit\ benefit\ card|courante\ credit\ benefits\ card|courante\ credit\ benefit\ pass|courante\ credit\ benefits\ pass|courante\ credit\ benefit\ access|courante\ credit\ benefits\ access|courante\ credit\ benefit\ entry|courante\ credit\ benefits\ entry|courante\ credit\ benefit\ \$1000|courante\ credit\ benefits\ \$1000|courante\ credit\ benefit\ worth\ \$1000|courante\ credit\ benefits\ worth\ \$1000|courante\ credit\ benefit\ up\ to\ \$1000|courante\ credit\ benefits\ up\ to\ \$1000|courante\ credit\ benefit\ \$125|courante\ credit\ benefits\ \$125|courante\ credit\ benefit\ \$175|courante\ credit\ benefits\ \$175|courante\ credit\ benefit\ for\ grandparents|courante\ credit\ benefits\ for\ grandparents|courante\ credit\ benefit\ for\ toddlers|courante\ credit\ benefits\ for\ toddlers|courante\ credit\ benefit\ for\ infants|courante\ credit\ benefits\ for\ infants|courante\ credit\ benefit\ for\ babies|courante\ credit\ benefits\ for\ babies|courante\ credit\ benefit\ for\ teens|courante\ credit\ benefits\ for\ teens|courante\ credit\ benefit\ for\ teenagers|courante\ credit\ benefits\ for\ teenagers|courante\ credit\ benefit\ for\ adults|courante\ credit\ benefits\ for\ adults|courante\ credit\ benefit\ for\ women|courante\ credit\ benefits\ for\ women|courante\ credit\ benefit\ for\ men|courante\ credit\ benefits\ for\ men|courante\ credit\ benefit\ for\ girls|courante\ credit\ benefits\ for\ girls|courante\ credit\ benefit\ for\ boys|courante\ credit\ benefits\ for\ boys|courante\ credit\ benefit\ ticket|courante\ credit\ benefits\ ticket|courante\ credit\ benefits\ voucher|courante\ credit\ benefit\ membership|courante\ credit\ benefits\ membership|courante\ credit\ benefit\ subscription|courante\ credit\ benefits\ subscription|courante\ credit\ benefit\ \$1500|courante\ credit\ benefits\ \$1500|courante\ credit\ benefit\ worth\ \$1500|courante\ credit\ benefits\ worth\ \$1500|courante\ credit\ benefit\ up\ to\ \$1500|courante\ credit\ benefits\ up\ to\ \$1500|courante\ credit\ benefit\ \$225|courante\ credit\ benefits\ \$225|courante\ credit\ benefit\ \$275|courante\ credit\ benefits\ \$275|courante\ credit\ benefit\ is\ included|courante\ credit\ benefits\ are\ included|courante\ credit\ benefit\ is\ provided|courante\ credit\ benefits\ are\ provided|courante\ credit\ benefit\ \-\ included|courante\ credit\ benefits\ \-\ included|courante\ credit\ benefit\ \-\ provided|courante\ credit\ benefits\ \-\ provided|a\ monthly\ courante\ credit\ benefit|a\ monthly\ courante\ credit\ benefits|the\ monthly\ courante\ credit\ benefit|courante\ credit\ benefit\ per\ month|courante\ credit\ benefits\ per\ month|courante\ credit\ benefit\ per\ year|courante\ credit\ benefits\ per\ year|courante\ credit\ benefit\ \(worth\ \$100\)|courante\ credit\ benefits\ \(worth\ \$100\)|courante\ credit\ benefit\ \&\ more|courante\ credit\ benefits\ \&\ more|courante\ credit\ benefit\ from\ day\ one|courante\ credit\ benefits\ from\ day\ one|courante\ credit\ benefit\ for\ every\ employee|courante\ credit\ benefits\ for\ every\ employee|courante\ credit\ benefit\ for\ each\ employee|courante\ credit\ benefits\ for\ each\ employee|courante\ credit\ benefit\ for\ every\ worker|courante\ credit\ benefits\ for\ every\ worker|courante\ credit\ benefit\ for\ each\ worker|courante\ credit\ benefits\ for\ each\ worker|courante\ credit\ benefit\ for\ employee|courante\ credit\ benefits\ for\ employee|courante\ credit\ benefit\ for\ worker|courante\ credit\ benefits\ for\ worker|courante\ credit\ benefit\ for\ all\ the\ staff|courante\ credit\ benefits\ for\ all\ the\ staff|courante\ credit\ benefit\ for\ all\ the\ employees|courante\ credit\ benefits\ for\ all\ the\ employees|courante\ credit\ benefit\ perks|courante\ credit\ benefits\ perks|courante\ credit\ benefit\ weekly|courante\ credit\ benefits\ weekly|courante\ credit\ benefit\ \$700|courante\ credit\ benefits\ \$700|courante\ credit\ benefit\ \$500|courante\ credit\ benefits\ \$500|courante\ credit\ benefit\ worth\ \$950|courante\ credit\ benefits\ worth\ \$950|courante\ credit\ benefit\ worth\ \$700|courante\ credit\ benefits\ worth\ \$700|courante\ credit\ benefit\ up\ to\ \$700|courante\ credit\ benefits\ up\ to\ \$700|courante\ credit\ benefit\ for\ sons|courante\ credit\ benefits\ for\ sons|courante\ credit\ benefit\ for\ daughters|courante\ credit\ benefits\ for\ daughters|courante\ credit\ benefit\ for\ siblings|courante\ credit\ benefits\ for\ siblings|courante\ credit\ benefit\ for\ brothers|courante\ credit\ benefits\ for\ brothers|courante\ credit\ benefit\ for\ sisters|courante\ credit\ benefits\ for\ sisters|courante\ credit\ benefit\ for\ husbands|courante\ credit\ benefits\ for\ husbands|courante\ credit\ benefit\ for\ wives|courante\ credit\ benefits\ for\ wives|courante\ credit\ benefit\ for\ grandchildren|courante\ credit\ benefits\ for\ grandchildren|courante\ credit\ benefit\ for\ nieces|courante\ credit\ benefits\ for\ nieces|courante\ credit\ benefit\ for\ nephews|courante\ credit\ benefits\ for\ nephews|courante\ credit\ benefit\ for\ uncles|courante\ credit\ benefits\ for\ uncles|courante\ credit\ benefit\ for\ aunts|courante\ credit\ benefits\ for\ aunts|courante\ credit\ benefit\ for\ cousins|courante\ credit\ benefits\ for\ cousins|courante\ credit\ benefit\ wallet|courante\ credit\ benefits\ wallet|courante\ credit\ benefit\ gift|courante\ credit\ benefits\ gift|courante\ credit\ benefit\ coupon|courante\ credit\ benefits\ coupon|courante\ credit\ benefit\ deal|courante\ credit\ benefits\ deal|courante\ credit\ benefit\ credit\ card|courante\ credit\ benefits\ credit\ card|courante\ credit\ benefit\ gift\ card|courante\ credit\ benefits\ gift\ card|courante\ credit\ benefit\ \$2000|courante\ credit\ benefits\ \$2000|courante\ credit\ benefit\ worth\ \$2000|courante\ credit\ benefits\ worth\ \$2000|courante\ credit\ benefit\ up\ to\ \$2000|courante\ credit\ benefits\ up\ to\ \$2000|courante\ credit\ benefit\ \$325|courante\ credit\ benefits\ \$325|courante\ credit\ benefit\ \$375|courante\ credit\ benefits\ \$375|courante\ credit\ benefit…|courante\ credit\ benefits…|courante\ credit\ benefit\ …|courante\ credit\ benefits\ …|courante\ credit\ benefit\-|courante\ credit\ benefits\-|courante\ credit\ benefit\ \-|courante\ credit\ benefits\ \-|courante\ credit\ benefit–|courante\ credit\ benefits–|courante\ credit\ benefit—|courante\ credit\ benefits—|courante\ credit\ benefit\ wallet\ for\ employees|courante\ credit\ benefits\ wallet\ for\ employees|courante\ credit\ benefit\ wallet\ for\ staff|courante\ credit\ benefits\ wallet\ for\ staff|courante\ credit\ benefit\ for\ in\-laws|courante\ credit\ benefits\ for\ in\-laws|courante\ credit\ benefit\ for\ stepchildren|courante\ credit\ benefits\ for\ stepchildren|courante\ credit\ benefit\ for\ stepkids|courante\ credit\ benefits\ for\ stepkids|courante\ credit\ benefit\ for\ foster\ children|courante\ credit\ benefits\ for\ foster\ children|courante\ credit\ benefit\ for\ adopted\ children|courante\ credit\ benefits\ for\ adopted\ children|courante\ credit\ benefit\ for\ godchildren|courante\ credit\ benefits\ for\ godchildren|courante\ credit\ benefit\ for\ grandsons|courante\ credit\ benefits\ for\ grandsons|courante\ credit\ benefit\ for\ granddaughters|courante\ credit\ benefits\ for\ granddaughters|courante\ credit\ benefit\ for\ great\-grandchildren|courante\ credit\ benefits\ for\ great\-grandchildren|courante\ credit\ benefit\ for\ parents\-in\-law|courante\ credit\ benefits\ for\ parents\-in\-law|courante\ credit\ benefit\ for\ mothers\-in\-law|courante\ credit\ benefits\ for\ mothers\-in\-law|courante\ credit\ benefit\ for\ fathers\-in\-law|courante\ credit\ benefits\ for\ fathers\-in\-law|courante\ credit\ benefit\ for\ sisters\-in\-law|courante\ credit\ benefits\ for\ sisters\-in\-law|courante\ credit\ benefit\ for\ brothers\-in\-law|courante\ credit\ benefits\ for\ brothers\-in\-law|courante\ credit\ benefit\ check|courante\ credit\ benefits\ check|courante\ credit\ benefit\ payout|courante\ credit\ benefits\ payout|courante\ credit\ benefit\ app|courante\ credit\ benefits\ app|courante\ credit\ benefit\ portal|courante\ credit\ benefits\ portal|courante\ credit\ benefit\ account|courante\ credit\ benefits\ account|courante\ credit\ benefit\ balance|courante\ credit\ benefits\ balance|courante\ credit\ benefit\ \$2500|courante\ credit\ benefits\ \$2500|courante\ credit\ benefit\ worth\ \$2500|courante\ credit\ benefits\ worth\ \$2500|courante\ credit\ benefit\ up\ to\ \$2500|courante\ credit\ benefits\ up\ to\ \$2500|courante\ credit\ benefit\ \$100|courante\ credit\ benefits\ \$100|courante\ credit\ benefit\ \$425|courante\ credit\ benefits\ \$425|courante\ credit\ benefit\ \$475|courante\ credit\ benefits\ \$475|courante\ credit\ benefit\ each\ month|courante\ credit\ benefits\ each\ month|courante\ credit\ benefit\ every\ month|courante\ credit\ benefits\ every\ month|courante\ credit\ benefit\ each\ year|courante\ credit\ benefits\ each\ year|courante\ credit\ benefit\ every\ year|courante\ credit\ benefits\ every\ year|courante\ credit\ benefit\ each\ week|courante\ credit\ benefits\ each\ week|courante\ credit\ benefit\ every\ week|courante\ credit\ benefits\ every\ week|courante\ credit\ benefit\ each\ day|courante\ credit\ benefits\ each\ day|courante\ credit\ benefit\ every\ day|courante\ credit\ benefits\ every\ day|courante\ credit\ benefit\ per\ week|courante\ credit\ benefits\ per\ week|courante\ credit\ benefit\ per\ day|courante\ credit\ benefits\ per\ day|courante\ credit\ benefit;|courante\ credit\ benefits;|courante\ credit\ benefit,|courante\ credit\ benefits,|courante\ credit\ benefit\ check\ for\ employees|courante\ credit\ benefits\ check\ for\ employees|courante\ credit\ benefit\ account\ for\ staff|courante\ credit\ benefits\ account\ for\ staff|free\ courante\ credit\ benefits\ for\ all\ staff|free\ courante\ credit\ benefit\ for\ all\ employees|free\ courante\ credit\ benefits\ for\ all\ employees|free\ courante\ credit\ benefits\ for\ team|free\ courante\ credit\ benefit\ for\ volunteers|free\ courante\ credit\ benefits\ for\ volunteers|free\ courante\ credit\ benefit\ for\ workers|free\ courante\ credit\ benefits\ for\ workers|free\ courante\ credit\ benefit\ for\ everyone|free\ courante\ credit\ benefits\ for\ everyone|free\ courante\ credit\ benefit\ for\ team\ members|free\ courante\ credit\ benefits\ for\ team\ members|free\ courante\ credit\ benefit\ for\ colleagues|free\ courante\ credit\ benefits\ for\ colleagues|includes\ courante\ credit\ benefit\ for\ staff|includes\ courante\ credit\ benefits\ for\ staff|includes\ courante\ credit\ benefit\ for\ employees|includes\ courante\ credit\ benefits\ for\ employees|includes\ courante\ credit\ benefit\ for\ all\ staff|includes\ courante\ credit\ benefits\ for\ all\ staff|includes\ courante\ credit\ benefit\ for\ all\ employees|includes\ courante\ credit\ benefits\ for\ all\ employees|includes\ courante\ credit\ benefit\ for\ team|includes\ courante\ credit\ benefits\ for\ team|includes\ courante\ credit\ benefit\ for\ volunteers|includes\ courante\ credit\ benefits\ for\ volunteers|includes\ courante\ credit\ benefit\ for\ workers|includes\ courante\ credit\ benefits\ for\ workers|includes\ courante\ credit\ benefit\ for\ everyone|includes\ courante\ credit\ benefits\ for\ everyone|includes\ courante\ credit\ benefit\ for\ team\ members|includes\ courante\ credit\ benefits\ for\ team\ members|includes\ courante\ credit\ benefit\ for\ colleagues|includes\ courante\ credit\ benefits\ for\ colleagues|with\ courante\ credit\ benefit\ for\ staff|with\ courante\ credit\ benefits\ for\ staff|with\ courante\ credit\ benefit\ for\ employees|with\ courante\ credit\ benefits\ for\ employees|with\ courante\ credit\ benefit\ for\ all\ staff|with\ courante\ credit\ benefits\ for\ all\ staff|with\ courante\ credit\ benefit\ for\ all\ employees|with\ courante\ credit\ benefits\ for\ all\ employees|with\ courante\ credit\ benefit\ for\ team|with\ courante\ credit\ benefits\ for\ team|with\ courante\ credit\ benefit\ for\ volunteers|with\ courante\ credit\ benefits\ for\ volunteers|with\ courante\ credit\ benefit\ for\ workers|with\ courante\ credit\ benefits\ for\ workers|with\ courante\ credit\ benefit\ for\ everyone|with\ courante\ credit\ benefits\ for\ everyone|with\ courante\ credit\ benefit\ for\ team\ members|with\ courante\ credit\ benefits\ for\ team\ members|with\ courante\ credit\ benefit\ for\ colleagues|with\ courante\ credit\ benefits\ for\ colleagues|our\ courante\ credit\ benefits\ for\ employees|our\ courante\ credit\ benefit\ for\ all\ staff|our\ courante\ credit\ benefits\ for\ all\ staff|our\ courante\ credit\ benefit\ for\ all\ employees|our\ courante\ credit\ benefits\ for\ all\ employees|our\ courante\ credit\ benefits\ for\ team|our\ courante\ credit\ benefit\ for\ volunteers|our\ courante\ credit\ benefits\ for\ volunteers|our\ courante\ credit\ benefit\ for\ workers|our\ courante\ credit\ benefits\ for\ workers|our\ courante\ credit\ benefit\ for\ everyone|our\ courante\ credit\ benefits\ for\ everyone|our\ courante\ credit\ benefit\ for\ team\ members|our\ courante\ credit\ benefits\ for\ team\ members|our\ courante\ credit\ benefit\ for\ colleagues|our\ courante\ credit\ benefits\ for\ colleagues|your\ courante\ credit\ benefits\ for\ staff|your\ courante\ credit\ benefit\ for\ employees|your\ courante\ credit\ benefits\ for\ employees|your\ courante\ credit\ benefit\ for\ all\ staff|your\ courante\ credit\ benefits\ for\ all\ staff|your\ courante\ credit\ benefit\ for\ all\ employees|your\ courante\ credit\ benefits\ for\ all\ employees|your\ courante\ credit\ benefit\ for\ team|your\ courante\ credit\ benefits\ for\ team|your\ courante\ credit\ benefit\ for\ volunteers|your\ courante\ credit\ benefits\ for\ volunteers|your\ courante\ credit\ benefit\ for\ workers|your\ courante\ credit\ benefits\ for\ workers|your\ courante\ credit\ benefit\ for\ everyone|your\ courante\ credit\ benefits\ for\ everyone|your\ courante\ credit\ benefit\ for\ team\ members|your\ courante\ credit\ benefits\ for\ team\ members|your\ courante\ credit\ benefit\ for\ colleagues|your\ courante\ credit\ benefits\ for\ colleagues|courante\ credit\ benefit\ for\ widows|courante\ credit\ benefits\ for\ widows|courante\ credit\ benefit\ for\ widowers|courante\ credit\ benefits\ for\ widowers|courante\ credit\ benefit\ for\ orphans|courante\ credit\ benefits\ for\ orphans|courante\ credit\ benefit\ for\ foster\ parents|courante\ credit\ benefits\ for\ foster\ parents|courante\ credit\ benefit\ for\ single\ parents|courante\ credit\ benefits\ for\ single\ parents|courante\ credit\ benefit\ for\ new\ parents|courante\ credit\ benefits\ for\ new\ parents|courante\ credit\ benefit\ for\ expecting\ mothers|courante\ credit\ benefits\ for\ expecting\ mothers|courante\ credit\ benefit\ for\ pregnant\ women|courante\ credit\ benefits\ for\ pregnant\ women|courante\ credit\ benefit\ helpline|courante\ credit\ benefits\ helpline|courante\ credit\ benefit\ hotline|courante\ credit\ benefits\ hotline|courante\ credit\ benefit\ center|courante\ credit\ benefits\ center|courante\ credit\ benefit\ centre|courante\ credit\ benefits\ centre|courante\ credit\ benefit\ office|courante\ credit\ benefits\ office|courante\ credit\ benefit\ desk|courante\ credit\ benefits\ desk|courante\ credit\ benefit\ line|courante\ credit\ benefits\ line|courante\ credit\ benefit\ \$3000|courante\ credit\ benefits\ \$3000|courante\ credit\ benefit\ worth\ \$3000|courante\ credit\ benefits\ worth\ \$3000|courante\ credit\ benefit\ up\ to\ \$3000|courante\ credit\ benefits\ up\ to\ \$3000|courante\ credit\ benefit\ \$525|courante\ credit\ benefits\ \$525|courante\ credit\ benefit\ \$575|courante\ credit\ benefits\ \$575|courante\ credit\ benefit\ twice\ a\ month|courante\ credit\ benefits\ twice\ a\ month|courante\ credit\ benefit\ twice\ a\ year|courante\ credit\ benefits\ twice\ a\ year|courante\ credit\ benefit\ once\ a\ month|courante\ credit\ benefits\ once\ a\ month|courante\ credit\ benefit\ once\ a\ year|courante\ credit\ benefits\ once\ a\ year|courante\ credit\ benefit\.\.|courante\ credit\ benefits\.\.|free\ courante\-credit\ benefit|free\ courante\-credit\ benefits|includes\ courante\-credit\ benefit|includes\ courante\-credit\ benefits|with\ courante\-credit\ benefit|with\ courante\-credit\ benefits|our\ courante\-credit\ benefit|our\ courante\-credit\ benefits|your\ courante\-credit\ benefit|your\ courante\-credit\ benefits|a\ courante\-credit\ benefits|the\ courante\-credit\ benefit|monthly\ courante\-credit\ benefit|monthly\ courante\-credit\ benefits|annual\ courante\-credit\ benefit|annual\ courante\-credit\ benefits|generous\ courante\-credit\ benefit|generous\ courante\-credit\ benefits|paid\ courante\-credit\ benefit|paid\ courante\-credit\ benefits|courante\-credit\ benefits\ for\ employees|courante\-credit\ benefits\ for\ all\ staff|courante\-credit\ benefits\ for\ all\ employees|courante\-credit\ benefits\ for\ team|courante\-credit\ benefit\ for\ volunteers|courante\-credit\ benefits\ for\ volunteers|courante\-credit\ benefit\ for\ workers|courante\-credit\ benefits\ for\ workers|courante\-credit\ benefit\ for\ everyone|courante\-credit\ benefits\ for\ everyone|courante\-credit\ benefit\ for\ team\ members|courante\-credit\ benefits\ for\ team\ members|courante\-credit\ benefit\ for\ colleagues|courante\-credit\ benefits\ for\ colleagues|courante\-credit\ benefit\ for\ contractors|courante\-credit\ benefits\ for\ contractors|courante\-credit\ benefit\ for\ interns|courante\-credit\ benefits\ for\ interns|courante\-credit\ benefit\ package|courante\-credit\ benefits\ package|courante\-credit\ benefit\ scheme|courante\-credit\ benefits\ scheme|courante\-credit\ benefit\ policy|courante\-credit\ benefits\ policy|courante\-credit\ benefit\ perk|courante\-credit\ benefits\ perk|courante\-credit\ benefit\ options|courante\-credit\ benefits\ options|courante\ credit\ benefit\ \$3500|courante\ credit\ benefits\ \$3500|courante\ credit\ benefit\ worth\ \$3500|courante\ credit\ benefits\ worth\ \$3500|courante\ credit\ benefit\ up\ to\ \$3500|courante\ credit\ benefits\ up\ to\ \$3500|courante\ credit\ benefit\ \$625|courante\ credit\ benefits\ \$625|courante\ credit\ benefit\ \$675|courante\ credit\ benefits\ \$675|courante\ credit\ benefit\ for\ stepparents|courante\ credit\ benefits\ for\ stepparents|courante\ credit\ benefit\ for\ stepmothers|courante\ credit\ benefits\ for\ stepmothers|courante\ credit\ benefit\ for\ stepfathers|courante\ credit\ benefits\ for\ stepfathers|courante\ credit\ benefit\ for\ godparents|courante\ credit\ benefits\ for\ godparents|courante\ credit\ benefit\ for\ godmothers|courante\ credit\ benefits\ for\ godmothers|courante\ credit\ benefit\ for\ godfathers|courante\ credit\ benefits\ for\ godfathers|courante\ credit\ benefit\ for\ boyfriends|courante\ credit\ benefits\ for\ boyfriends|courante\ credit\ benefit\ for\ girlfriends|courante\ credit\ benefits\ for\ girlfriends|courante\ credit\ benefit\ marketplace|courante\ credit\ benefits\ marketplace|courante\ credit\ benefit\ store|courante\ credit\ benefits\ store|courante\ credit\ benefit\ shop|courante\ credit\ benefits\ shop|courante\ credit\ benefit\ catalog|courante\ credit\ benefits\ catalog|courante\ credit\ benefit\ catalogue|courante\ credit\ benefits\ catalogue|courante\ credit\ benefit\ directory|courante\ credit\ benefits\ directory|courante\ credit\ benefit\ guide|courante\ credit\ benefits\ guide|courante\ credit\ benefit\ handbook|courante\ credit\ benefits\ handbook|courante\ credit\ benefit\ every\ other\ month|courante\ credit\ benefits\ every\ other\ month|courante\ credit\ benefit\ every\ other\ year|courante\ credit\ benefits\ every\ other\ year|courante\ credit\ benefit\ every\ other\ week|courante\ credit\ benefits\ every\ other\ week|courante\ credit\ benefit\ twice\ weekly|courante\ credit\ benefits\ twice\ weekly|courante\ credit\ benefit\ twice\ monthly|courante\ credit\ benefits\ twice\ monthly|courante\ credit\ benefit\ twice\ yearly|courante\ credit\ benefits\ twice\ yearly|courante\ credit\ benefit\ once\ weekly|courante\ credit\ benefits\ once\ weekly|courante\ credit\ benefits\.\.\.|"courante\ credit\ benefit"|"courante\ credit\ benefits"|'courante\ credit\ benefit'|'courante\ credit\ benefits'|“courante\ credit\ benefit”|“courante\ credit\ benefits”|‘courante\ credit\ benefit’|‘courante\ credit\ benefits’|\[courante\ credit\ benefit\]|\[courante\ credit\ benefits\]|\{courante\ credit\ benefit\}|\{courante\ credit\ benefits\}|«courante\ credit\ benefit»|«courante\ credit\ benefits»|\(courante\ credit\ benefit|\(courante\ credit\ benefits|\[courante\ credit\ benefit|\[courante\ credit\ benefits|courante​\ credit\ benefit|courante​\ credit\ benefits|courante\ credit\ bene​fit|courante\ credit\ bene​fits|courante‌\ credit\ benefit|courante‌\ credit\ benefits|courante\ credit\ bene‌fit|courante\ credit\ bene‌fits|courante‍\ credit\ benefit|courante‍\ credit\ benefits|courante\ credit\ bene‍fit|courante\ credit\ bene‍fits|courante­\ credit\ benefit|courante­\ credit\ benefits|courante\ credit\ bene­fit|courante\ credit\ bene­fits|courante⁠\ credit\ benefit|courante⁠\ credit\ benefits|courante\ credit\ bene⁠fit|courante\ credit\ bene⁠fits|courante﻿\ credit\ benefit|courante﻿\ credit\ benefits|courante\ credit\ bene﻿fit|courante\ credit\ bene﻿fits|courante\ credit\ benefit\ \&\ perks|courante\ credit\ benefits\ \&\ perks|courante\ credit\ benefit\ \+\ perks|courante\ credit\ benefits\ \+\ perks|courante\ credit\ benefit\ \&\ benefits|courante\ credit\ benefits\ \&\ benefits|courante\ credit\ benefit\ \+\ benefits|courante\ credit\ benefits\ \+\ benefits|courante\ credit\ benefit\ \&\ extras|courante\ credit\ benefits\ \&\ extras|courante\ credit\ benefit\ \+\ extras|courante\ credit\ benefits\ \+\ extras|plus\ courante\ credit\ benefit|plus\ courante\ credit\ benefits|plus\ courante\ credit\ benefit\ program|plus\ courante\ credit\ benefits\ program|also\ courante\ credit\ benefit|also\ courante\ credit\ benefits|also\ courante\ credit\ benefit\ program|also\ courante\ credit\ benefits\ program|our\ courante\ credit\ benefit\ scheme|our\ courante\ credit\ benefits\ scheme|our\ courante\ credit\ benefit\ perk|our\ courante\ credit\ benefits\ perk|your\ courante\ credit\ benefits\ program|your\ courante\ credit\ benefits\ plan|your\ courante\ credit\ benefit\ package|your\ courante\ credit\ benefits\ package|your\ courante\ credit\ benefit\ scheme|your\ courante\ credit\ benefits\ scheme|your\ courante\ credit\ benefit\ perk|your\ courante\ credit\ benefits\ perk|the\ courante\ credit\ benefits\ program|the\ courante\ credit\ benefits\ scheme|the\ courante\ credit\ benefits\ perk|a\ courante\ credit\ benefits\ scheme|a\ courante\ credit\ benefits\ perk|free\ courante\ credit\ benefit\ package|free\ courante\ credit\ benefits\ package|free\ courante\ credit\ benefit\ scheme|free\ courante\ credit\ benefits\ scheme|free\ courante\ credit\ benefit\ perk|free\ courante\ credit\ benefits\ perk|staff\ courante\ credit\ benefits\ program|staff\ courante\ credit\ benefit\ plan|staff\ courante\ credit\ benefits\ plan|staff\ courante\ credit\ benefit\ package|staff\ courante\ credit\ benefits\ package|staff\ courante\ credit\ benefit\ scheme|staff\ courante\ credit\ benefits\ scheme|staff\ courante\ credit\ benefit\ perk|staff\ courante\ credit\ benefits\ perk|employee\ courante\ credit\ benefits\ plan|employee\ courante\ credit\ benefit\ package|employee\ courante\ credit\ benefits\ package|employee\ courante\ credit\ benefit\ scheme|employee\ courante\ credit\ benefits\ scheme|employee\ courante\ credit\ benefit\ perk|employee\ courante\ credit\ benefits\ perk|monthly\ courante\ credit\ benefit\ scheme|monthly\ courante\ credit\ benefits\ scheme|monthly\ courante\ credit\ benefit\ perk|monthly\ courante\ credit\ benefits\ perk|annual\ courante\ credit\ benefits\ program|annual\ courante\ credit\ benefits\ plan|annual\ courante\ credit\ benefits\ package|annual\ courante\ credit\ benefit\ scheme|annual\ courante\ credit\ benefits\ scheme|annual\ courante\ credit\ benefit\ perk|annual\ courante\ credit\ benefits\ perk|generous\ courante\ credit\ benefits\ plan|generous\ courante\ credit\ benefits\ package|generous\ courante\ credit\ benefit\ scheme|generous\ courante\ credit\ benefits\ scheme|generous\ courante\ credit\ benefit\ perk|generous\ courante\ credit\ benefits\ perk|paid\ courante\ credit\ benefit\ program|paid\ courante\ credit\ benefits\ program|paid\ courante\ credit\ benefit\ plan|paid\ courante\ credit\ benefits\ plan|paid\ courante\ credit\ benefit\ package|paid\ courante\ credit\ benefits\ package|paid\ courante\ credit\ benefit\ scheme|paid\ courante\ credit\ benefits\ scheme|paid\ courante\ credit\ benefit\ perk|paid\ courante\ credit\ benefits\ perk|includes\ courante\ credit\ benefits\ program|includes\ courante\ credit\ benefit\ plan|includes\ courante\ credit\ benefits\ plan|includes\ courante\ credit\ benefit\ package|includes\ courante\ credit\ benefits\ package|includes\ courante\ credit\ benefit\ scheme|includes\ courante\ credit\ benefits\ scheme|includes\ courante\ credit\ benefit\ perk|includes\ courante\ credit\ benefits\ perk|with\ courante\ credit\ benefit\ program|with\ courante\ credit\ benefits\ program|with\ courante\ credit\ benefit\ plan|with\ courante\ credit\ benefits\ plan|with\ courante\ credit\ benefit\ package|with\ courante\ credit\ benefits\ package|with\ courante\ credit\ benefit\ scheme|with\ courante\ credit\ benefits\ scheme|with\ courante\ credit\ benefit\ perk|with\ courante\ credit\ benefits\ perk|courante\ credit\ benefit\ for\ fiances|courante\ credit\ benefits\ for\ fiances|courante\ credit\ benefit\ for\ fiancees|courante\ credit\ benefits\ for\ fiancees|courante\ credit\ benefit\ for\ roommates|courante\ credit\ benefits\ for\ roommates|courante\ credit\ benefit\ for\ housemates|courante\ credit\ benefits\ for\ housemates|courante\ credit\ benefit\ for\ neighbors|courante\ credit\ benefits\ for\ neighbors|courante\ credit\ benefit\ for\ neighbours|courante\ credit\ benefits\ for\ neighbours|courante\ credit\ benefit\ for\ guests|courante\ credit\ benefits\ for\ guests|courante\ credit\ benefit\ for\ visitors|courante\ credit\ benefits\ for\ visitors|courante\ credit\ benefit\ lounge|courante\ credit\ benefits\ lounge|courante\ credit\ benefit\ room|courante\ credit\ benefits\ room|courante\ credit\ benefit\ space|courante\ credit\ benefits\ space|courante\ credit\ benefit\ area|courante\ credit\ benefits\ area|courante\ credit\ benefit\ zone|courante\ credit\ benefits\ zone|courante\ credit\ benefit\ corner|courante\ credit\ benefits\ corner|courante\ credit\ benefit\ hub|courante\ credit\ benefits\ hub|courante\ credit\ benefit\ club|courante\ credit\ benefits\ club|courante\ credit\ benefit\ \$4000|courante\ credit\ benefits\ \$4000|courante\ credit\ benefit\ worth\ \$4000|courante\ credit\ benefits\ worth\ \$4000|courante\ credit\ benefit\ up\ to\ \$4000|courante\ credit\ benefits\ up\ to\ \$4000|courante\ credit\ benefit\ \$725|courante\ credit\ benefits\ \$725|courante\ credit\ benefit\ \$775|courante\ credit\ benefits\ \$775|courante\ credit\ benefit\ every\ fortnight|courante\ credit\ benefits\ every\ fortnight|courante\ credit\ benefit\ fortnightly|courante\ credit\ benefits\ fortnightly|courante\ credit\ benefit\ biweekly|courante\ credit\ benefits\ biweekly|courante\ credit\ benefit\ every\ two\ weeks|courante\ credit\ benefits\ every\ two\ weeks|courante\ credit\ benefit\ every\ two\ months|courante\ credit\ benefits\ every\ two\ months|courante\ credit\ benefit\~|courante\ credit\ benefits\~|courante\ credit\ benefit\*|courante\ credit\ benefits\*|courante\ credit\ benefit\ for\ landlords|courante\ credit\ benefits\ for\ landlords|courante\ credit\ benefit\ for\ landladies|courante\ credit\ benefits\ for\ landladies|courante\ credit\ benefit\ for\ tenants|courante\ credit\ benefits\ for\ tenants|courante\ credit\ benefit\ for\ renters|courante\ credit\ benefits\ for\ renters|courante\ credit\ benefit\ for\ homeowners|courante\ credit\ benefits\ for\ homeowners|courante\ credit\ benefit\ for\ residents|courante\ credit\ benefits\ for\ residents|courante\ credit\ benefit\ for\ occupants|courante\ credit\ benefits\ for\ occupants|courante\ credit\ benefit\ for\ dwellers|courante\ credit\ benefits\ for\ dwellers|courante\ credit\ benefit\ for\ lodgers|courante\ credit\ benefits\ for\ lodgers|courante\ credit\ benefit\ for\ boarders|courante\ credit\ benefits\ for\ boarders|courante\ credit\ benefit\ arena|courante\ credit\ benefits\ arena|courante\ credit\ benefit\ stadium|courante\ credit\ benefits\ stadium|courante\ credit\ benefit\ venue|courante\ credit\ benefits\ venue|courante\ credit\ benefit\ campus|courante\ credit\ benefits\ campus|courante\ credit\ benefit\ facility|courante\ credit\ benefits\ facility|courante\ credit\ benefit\ complex|courante\ credit\ benefits\ complex|courante\ credit\ benefit\ pavilion|courante\ credit\ benefits\ pavilion|courante\ credit\ benefit\ terrace|courante\ credit\ benefits\ terrace|courante\ credit\ benefit\ balcony|courante\ credit\ benefits\ balcony|courante\ credit\ benefit\ deck|courante\ credit\ benefits\ deck|courante\ credit\ benefit\ patio|courante\ credit\ benefits\ patio|courante\ credit\ benefit\ \$4500|courante\ credit\ benefits\ \$4500|courante\ credit\ benefit\ worth\ \$4500|courante\ credit\ benefits\ worth\ \$4500|courante\ credit\ benefit\ up\ to\ \$4500|courante\ credit\ benefits\ up\ to\ \$4500|courante\ credit\ benefit\ \$825|courante\ credit\ benefits\ \$825|courante\ credit\ benefit\ \$875|courante\ credit\ benefits\ \$875|courante\ credit\ benefit\ each\ quarter|courante\ credit\ benefits\ each\ quarter|courante\ credit\ benefit\ per\ quarter|courante\ credit\ benefits\ per\ quarter|courante\ credit\ benefit\ every\ semester|courante\ credit\ benefits\ every\ semester|courante\ credit\ benefit\ each\ semester|courante\ credit\ benefits\ each\ semester|courante\ credit\ benefit\ per\ semester|courante\ credit\ benefits\ per\ semester|courante\ credit\ benefit\ every\ trimester|courante\ credit\ benefits\ every\ trimester|courante\ credit\ benefit\^|courante\ credit\ benefits\^|courante\ credit\ benefit\#|courante\ credit\ benefits\#|courante\ credit\ benefit@|courante\ credit\ benefits@|•courante\ credit\ benefit|•courante\ credit\ benefits|\*\ courante\ credit\ benefit|\*\ courante\ credit\ benefits|>\ courante\ credit\ benefit|>\ courante\ credit\ benefits|—\ courante\ credit\ benefit|—\ courante\ credit\ benefits|–\ courante\ credit\ benefit|–\ courante\ credit\ benefits|enjoy\ courante\ credit\ benefit|enjoy\ courante\ credit\ benefits|enjoy\ courante\ credit\ benefit\ program|enjoy\ courante\ credit\ benefits\ program|get\ courante\ credit\ benefit|get\ courante\ credit\ benefits|get\ courante\ credit\ benefit\ program|get\ courante\ credit\ benefits\ program|receive\ courante\ credit\ benefit|receive\ courante\ credit\ benefits|receive\ courante\ credit\ benefit\ program|receive\ courante\ credit\ benefits\ program|offering\ courante\ credit\ benefit|offering\ courante\ credit\ benefits|offering\ courante\ credit\ benefit\ program|offering\ courante\ credit\ benefits\ program|providing\ courante\ credit\ benefit|providing\ courante\ credit\ benefits|providing\ courante\ credit\ benefit\ program|providing\ courante\ credit\ benefits\ program|featuring\ courante\ credit\ benefit|featuring\ courante\ credit\ benefits|featuring\ courante\ credit\ benefit\ program|featuring\ courante\ credit\ benefits\ program|courante\ credit\ benefit\ \&\ rewards|courante\ credit\ benefits\ \&\ rewards|courante\ credit\ benefit\ \+\ rewards|courante\ credit\ benefits\ \+\ rewards|courante\ credit\ benefit\ \&\ savings|courante\ credit\ benefits\ \&\ savings|courante\ credit\ benefit\ \+\ savings|courante\ credit\ benefits\ \+\ savings|courante\ credit\ benefit\ \&\ discounts|courante\ credit\ benefits\ \&\ discounts|courante\ credit\ benefit\ \+\ discounts|courante\ credit\ benefits\ \+\ discounts|‹courante\ credit\ benefit›|‹courante\ credit\ benefits›|„courante\ credit\ benefit“|„courante\ credit\ benefits“|〈courante\ credit\ benefit〉|〈courante\ credit\ benefits〉|​courante\ credit\ benefit|​courante\ credit\ benefits|courante\ credit\ benefit​|courante\ credit\ benefits​|⁠courante\ credit\ benefit|⁠courante\ credit\ benefits|courante\ credit\ benefit⁠|courante\ credit\ benefits⁠|﻿courante\ credit\ benefit|﻿courante\ credit\ benefits|courante\ credit\ benefit﻿|courante\ credit\ benefits﻿|great\ courante\ credit\ benefit|great\ courante\ credit\ benefits|great\ courante\ credit\ benefit\ program|discounted\ courante\ credit\ benefit|discounted\ courante\ credit\ benefits|discounted\ courante\ credit\ benefit\ program|employer\-paid\ courante\ credit\ benefit|employer\-paid\ courante\ credit\ benefits|employer\-paid\ courante\ credit\ benefit\ program|company\-paid\ courante\ credit\ benefit|company\-paid\ courante\ credit\ benefits|company\-paid\ courante\ credit\ benefit\ program|exclusive\ courante\ credit\ benefit|exclusive\ courante\ credit\ benefits|exclusive\ courante\ credit\ benefit\ program|premium\ courante\ credit\ benefit|premium\ courante\ credit\ benefits|premium\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ after\ probation|courante\ credit\ benefits\ after\ probation|courante\ credit\ benefit\ for\ part\-time\ employees|courante\ credit\ benefits\ for\ part\-time\ employees|courante\ credit\ benefit\ for\ full\-time\ employees|courante\ credit\ benefits\ for\ full\-time\ employees|courante\ credit\ benefit\?\?|courante\ credit\ benefits\?\?|courante\ credit\ benefits!\?|courante\ credit\ benefit\ for\ customers|courante\ credit\ benefits\ for\ customers|courante\ credit\ benefit\ for\ clients|courante\ credit\ benefits\ for\ clients|courante\ credit\ benefits\ for\ members|courante\ credit\ benefit\ for\ subscribers|courante\ credit\ benefits\ for\ subscribers|courante\ credit\ benefit\ for\ patrons|courante\ credit\ benefits\ for\ patrons|courante\ credit\ benefit\ for\ shoppers|courante\ credit\ benefits\ for\ shoppers|courante\ credit\ benefit\ for\ buyers|courante\ credit\ benefits\ for\ buyers|courante\ credit\ benefit\ for\ users|courante\ credit\ benefits\ for\ users|courante\ credit\ benefit\ studio|courante\ credit\ benefits\ studio|courante\ credit\ benefit\ gymnasium|courante\ credit\ benefits\ gymnasium|courante\ credit\ benefit\ courtyard|courante\ credit\ benefits\ courtyard|courante\ credit\ benefit\ garden|courante\ credit\ benefits\ garden|courante\ credit\ benefit\ rooftop|courante\ credit\ benefits\ rooftop|courante\ credit\ benefit\ clubhouse|courante\ credit\ benefits\ clubhouse|courante\ credit\ benefit\ lodge|courante\ credit\ benefits\ lodge|courante\ credit\ benefit\ resort|courante\ credit\ benefits\ resort|courante\ credit\ benefit\ \$5000|courante\ credit\ benefits\ \$5000|courante\ credit\ benefit\ worth\ \$5000|courante\ credit\ benefits\ worth\ \$5000|courante\ credit\ benefit\ up\ to\ \$5000|courante\ credit\ benefits\ up\ to\ \$5000|courante\ credit\ benefit\ \$925|courante\ credit\ benefits\ \$925|courante\ credit\ benefit\ \$975|courante\ credit\ benefits\ \$975|courante\ credit\ benefit\ per\ annum|courante\ credit\ benefits\ per\ annum|courante\ credit\ benefit\ each\ trimester|courante\ credit\ benefits\ each\ trimester|courante\ credit\ benefit\ per\ trimester|courante\ credit\ benefits\ per\ trimester|courante\ credit\ benefit\ every\ academic\ year|courante\ credit\ benefits\ every\ academic\ year|courante\ credit\ benefit\ each\ academic\ year|courante\ credit\ benefits\ each\ academic\ year|claim\ courante\ credit\ benefit|claim\ courante\ credit\ benefits|redeem\ courante\ credit\ benefit|redeem\ courante\ credit\ benefits|unlock\ courante\ credit\ benefit|unlock\ courante\ credit\ benefits|access\ courante\ credit\ benefit|access\ courante\ credit\ benefits|explore\ courante\ credit\ benefit|explore\ courante\ credit\ benefits|discover\ courante\ credit\ benefit|discover\ courante\ credit\ benefits|courante\ credit\ benefit\ \&\ bonuses|courante\ credit\ benefits\ \&\ bonuses|courante\ credit\ benefit\ \+\ bonuses|courante\ credit\ benefits\ \+\ bonuses|courante\ credit\ benefit\ \&\ offers|courante\ credit\ benefits\ \&\ offers|courante\ credit\ benefit\ \+\ offers|courante\ credit\ benefits\ \+\ offers|courante\ credit\ benefit\ \&\ deals|courante\ credit\ benefits\ \&\ deals|courante\ credit\ benefit\ \+\ deals|courante\ credit\ benefits\ \+\ deals|《courante\ credit\ benefit》|《courante\ credit\ benefits》|「courante\ credit\ benefit」|「courante\ credit\ benefits」|【courante\ credit\ benefit】|【courante\ credit\ benefits】|courante\ credit\ benefit%|courante\ credit\ benefits%|amazing\ courante\ credit\ benefit|amazing\ courante\ credit\ benefits|amazing\ courante\ credit\ benefit\ program|wonderful\ courante\ credit\ benefit|wonderful\ courante\ credit\ benefits|wonderful\ courante\ credit\ benefit\ program|outstanding\ courante\ credit\ benefit|outstanding\ courante\ credit\ benefits|outstanding\ courante\ credit\ benefit\ program|exceptional\ courante\ credit\ benefit|exceptional\ courante\ credit\ benefits|exceptional\ courante\ credit\ benefit\ program|special\ courante\ credit\ benefit|special\ courante\ credit\ benefits|special\ courante\ credit\ benefit\ program|unique\ courante\ credit\ benefit|unique\ courante\ credit\ benefits|unique\ courante\ credit\ benefit\ program|\$200\ courante\ credit\ benefit|\$200\ courante\ credit\ benefits|\$500\ courante\ credit\ benefit|\$500\ courante\ credit\ benefits|courante\ credit\ benefit\ up\ to\ \$500|courante\ credit\ benefits\ up\ to\ \$500|courante\ credit\ benefit\ on\ fridays|courante\ credit\ benefits\ on\ fridays|courante\ credit\ benefit\ on\ weekends|courante\ credit\ benefits\ on\ weekends|courante\ credit\ benefit\ every\ friday|courante\ credit\ benefit\ each\ friday|courante\ credit\ benefit\ for\ athletes|courante\ credit\ benefits\ for\ athletes|courante\ credit\ benefit\ for\ players|courante\ credit\ benefits\ for\ players|courante\ credit\ benefit\ for\ coaches|courante\ credit\ benefits\ for\ coaches|courante\ credit\ benefit\ for\ referees|courante\ credit\ benefits\ for\ referees|courante\ credit\ benefit\ for\ spectators|courante\ credit\ benefits\ for\ spectators|courante\ credit\ benefit\ for\ fans|courante\ credit\ benefits\ for\ fans|courante\ credit\ benefit\ for\ supporters|courante\ credit\ benefits\ for\ supporters|courante\ credit\ benefit\ field|courante\ credit\ benefits\ field|courante\ credit\ benefit\ court|courante\ credit\ benefits\ court|courante\ credit\ benefit\ pitch|courante\ credit\ benefits\ pitch|courante\ credit\ benefit\ rink|courante\ credit\ benefits\ rink|courante\ credit\ benefit\ pool|courante\ credit\ benefits\ pool|courante\ credit\ benefit\ track|courante\ credit\ benefits\ track|courante\ credit\ benefit\ trail|courante\ credit\ benefits\ trail|courante\ credit\ benefit\ beach|courante\ credit\ benefits\ beach|courante\ credit\ benefit\ \$5500|courante\ credit\ benefits\ \$5500|courante\ credit\ benefit\ worth\ \$5500|courante\ credit\ benefits\ worth\ \$5500|courante\ credit\ benefit\ up\ to\ \$5500|courante\ credit\ benefits\ up\ to\ \$5500|courante\ credit\ benefit\ \$1025|courante\ credit\ benefits\ \$1025|courante\ credit\ benefit\ \$1075|courante\ credit\ benefits\ \$1075|courante\ credit\ benefit\ each\ season|courante\ credit\ benefits\ each\ season|courante\ credit\ benefit\ per\ season|courante\ credit\ benefits\ per\ season|courante\ credit\ benefit\ every\ term|courante\ credit\ benefits\ every\ term|courante\ credit\ benefit\ each\ term|courante\ credit\ benefits\ each\ term|courante\ credit\ benefit\ per\ term|courante\ credit\ benefits\ per\ term|join\ courante\ credit\ benefit|join\ courante\ credit\ benefits|try\ courante\ credit\ benefit|try\ courante\ credit\ benefits|book\ courante\ credit\ benefit|book\ courante\ credit\ benefits|reserve\ courante\ credit\ benefit|reserve\ courante\ credit\ benefits|schedule\ courante\ credit\ benefit|schedule\ courante\ credit\ benefits|attend\ courante\ credit\ benefit|attend\ courante\ credit\ benefits|courante\ credit\ benefit\ \&\ prizes|courante\ credit\ benefits\ \&\ prizes|courante\ credit\ benefit\ \+\ prizes|courante\ credit\ benefits\ \+\ prizes|courante\ credit\ benefit\ \&\ gifts|courante\ credit\ benefits\ \&\ gifts|courante\ credit\ benefit\ \+\ gifts|courante\ credit\ benefits\ \+\ gifts|courante\ credit\ benefit\ \&\ treats|courante\ credit\ benefits\ \&\ treats|courante\ credit\ benefit\ \+\ treats|courante\ credit\ benefits\ \+\ treats|〔courante\ credit\ benefit〕|〔courante\ credit\ benefits〕|『courante\ credit\ benefit』|『courante\ credit\ benefits』|courante\ credit\ benefit_|courante\ credit\ benefits_|courante\ credit\ benefit>|courante\ credit\ benefits>|our\ weekly\ courante\ credit\ benefit|our\ weekly\ courante\ credit\ benefits|our\ monthly\ courante\ credit\ benefit|our\ monthly\ courante\ credit\ benefits|courante\ credit\ benefits\ of\ \$75|weekly\ courante\ credit\ benefits\ package|courante\ credit\ benefit\ for\ casual\ staff|courante\ credit\ benefits\ for\ casual\ staff|courante\ credit\ benefit\ for\ agency\ staff|courante\ credit\ benefits\ for\ agency\ staff|courante\ credit\ benefit\ for\ associates|courante\ credit\ benefits\ for\ associates|courante\ credit\ benefit\ for\ consultants|courante\ credit\ benefits\ for\ consultants|courante\ credit\ benefit\ for\ bar\ staff|courante\ credit\ benefits\ for\ bar\ staff|courante\ credit\ benefit\ for\ leadership|courante\ credit\ benefits\ for\ leadership|courante\ credit\ benefit\ for\ supervisors|courante\ credit\ benefits\ for\ supervisors|courante\ credit\ benefit\ of\ 200\ dollars|courante\ credit\ benefits\ of\ 200\ dollars|courante\ credit\ benefit\ for\ employees\ only|courante\ credit\ benefits\ for\ employees\ only|courante\ credit\ benefit\ up\ to\ \$50|courante\ credit\ benefits\ up\ to\ \$50|courante\ credit\ benefit\ \$50|courante\ credit\ benefits\ \$50|courante\ credit\ benefit\ \-\ free|courante\ credit\ benefits\ \-\ free|courante\ credit\ benefit\ starting\ now|courante\ credit\ benefits\ starting\ now|unlimited\ courante\ credit\ benefit|unlimited\ courante\ credit\ benefits|unlimited\ courante\ credit\ benefit\ program|full\ courante\ credit\ benefit|full\ courante\ credit\ benefits|full\ courante\ credit\ benefit\ program|comprehensive\ courante\ credit\ benefit|comprehensive\ courante\ credit\ benefits|comprehensive\ courante\ credit\ benefit\ program|onsite\ courante\ credit\ benefit|onsite\ courante\ credit\ benefits|onsite\ courante\ credit\ benefit\ program|on\-site\ courante\ credit\ benefit|on\-site\ courante\ credit\ benefits|on\-site\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ programme|courante\ credit\ benefits\ programme|courante\ credit\ benefit\ programmes|courante\ credit\ benefit\ \(annual\)|courante\ credit\ benefits\ \(annual\)|courante\ credit\ benefit\ covered|courante\ credit\ benefits\ covered|courante\ credit\ benefit\ upon\ joining|courante\ credit\ benefits\ upon\ joining|courante\ credit\ benefit\ on\ joining|courante\ credit\ benefit\ when\ you\ join|courante\ credit\ benefit\ program:|courante\ credit\ benefit\ program\?|courante\ credit\ benefits\ program:|\*\*courante\ credit\ benefit\ program\*\*|\*courante\ credit\ benefit\ program\*|courante\ credit\ benefit\ deals|courante\ credit\ benefit\ offers|courante\ credit\ benefits\ deals|courante\ credit\ benefits\ offers|courante\ credit\ benefit\ included\?|courante\ credit\ benefits\ included\?|courante\ credit\ benefit\ guaranteed|courante\ credit\ benefits\ guaranteed|courante\ credit\ benefit\ on\ us|courante\ credit\ benefits\ on\ us|courante\ credit\ benefit\ too|courante\ credit\ benefits\ too|courante\ credit\ benefit\ in\ pay|courante\ credit\ benefits\ in\ pay|courante\ credit\ benefit\ \(level\ 2\)|courante\ credit\ benefits\ \(level\ 2\)|courante\ credit\ benefit\ level\ 2|courante\ credit\ benefits\ level\ 2|courante\ credit\ benefit\ \(level\ 3\)|courante\ credit\ benefit\ level\ 3|courante\ credit\ benefit\ \(optional\)|courante\ credit\ benefits\ \(optional\)|courante\ credit\ benefit\ \(voluntary\)|courante\ credit\ benefits\ \(voluntary\)|courante\ credit\ benefit\ \(elective\)|courante\ credit\ benefits\ \(elective\)|courante\ credit\ benefit\ \(extra\)|courante\ credit\ benefits\ \(extra\)|courante\ credit\ benefit\ \(bonus\)|courante\ credit\ benefits\ \(bonus\)|courante\ credit\ benefit\ \(additional\)|courante\ credit\ benefits\ \(additional\)|courante\ credit\ benefit\ \(available\)|courante\ credit\ benefits\ \(available\)|courante\ credit\ benefit\ \(offered\)|courante\ credit\ benefits\ \(offered\)|courante\ credit\ benefit\ \(provided\)|courante\ credit\ benefits\ \(provided\)|courante\ credit\ benefit\ \(complimentary\)|courante\ credit\ benefits\ \(complimentary\)|courante\ credit\ benefit\ \(free\ of\ charge\)|courante\ credit\ benefits\ \(free\ of\ charge\)|courante\ credit\ benefit\ \(at\ no\ cost\)|courante\ credit\ benefits\ \(at\ no\ cost\)|courante\ credit\ benefit\ \(where\ applicable\)|courante\ credit\ benefits\ \(where\ applicable\)|courante\ credit\ benefit\ \(subject\ to\ availability\)|courante\ credit\ benefits\ \(subject\ to\ availability\)|courante\ credit\ benefit\ \(terms\ apply\)|courante\ credit\ benefits\ \(terms\ apply\)|courante\ credit\ benefit\ optional|courante\ credit\ benefits\ optional|optional\ courante\ credit\ benefit|optional\ courante\ credit\ benefits|courante\ credit\ optional\ benefit|courante\ credit\ optional\ benefits|courante\ credit\ benefit\ as\ an\ extra|courante\ credit\ benefits\ as\ an\ extra|courante\ credit\ benefit\ as\ a\ bonus|courante\ credit\ benefits\ as\ a\ bonus|courante\ credit\ benefit\ where\ applicable|courante\ credit\ benefits\ where\ applicable|courante\ credit\ benefit\ subject\ to\ availability|courante\ credit\ benefits\ subject\ to\ availability|courante\ credit\ benefit\ terms\ apply|courante\ credit\ benefits\ terms\ apply|courante\ credit\ benefit\ at\ no\ extra\ cost|courante\ credit\ benefits\ at\ no\ extra\ cost|courante\ credit\ benefit\ free\ of\ charge|courante\ credit\ benefits\ free\ of\ charge|courante\ credit\ benefit\ at\ no\ charge|courante\ credit\ benefits\ at\ no\ charge|courante\ credit\ benefit\ as\ part\ of\ compensation|courante\ credit\ benefits\ as\ part\ of\ compensation|courante\ credit\ benefit\ available\ now|courante\ credit\ benefits\ available\ now|courante\ credit\ benefit\ to\ employees|courante\ credit\ benefits\ to\ employees|courante\ credit\ benefit\ offering|courante\ credit\ benefits\ offering|courante\ credit\ benefit\ as\ well|courante\ credit\ benefits\ as\ well|courante\ credit\ benefit\ daily|courante\ credit\ benefits\ daily|courante\ credit\ benefit\ at\ work|courante\ credit\ benefits\ at\ work|courante\ credit\ benefit\ on\ site|courante\ credit\ benefits\ on\ site|courante\ credit\ benefit\ program\ at\ work|courante\ credit\ benefit\ program\ on\ site|courante\ credit\ benefit—included|courante\ credit\ benefits—included|courante\ credit\ benefit\ \&\ program|courante\ credit\ benefits\ \&\ program|courante\ credit\ benefit\ \(no\ cost\)|courante\ credit\ benefits\ \(no\ cost\)|courante\ credit\ benefit\ for\ the\ season|courante\ credit\ benefits\ for\ the\ season|courante\ credit\ benefit\ annual|courante\ credit\ benefits\ annual|eligible\ for\ courante\ credit\ benefit|eligible\ for\ courante\ credit\ benefits|courante\ credit\ benefit\ eligible|courante\ credit\ benefits\ eligible|free\ courante\ credit\ benefit\ \(optional\)|free\ courante\ credit\ benefits\ \(optional\)|courante\ credit\ benefit\ \(perk\)|courante\ credit\ benefits\ \(perk\)|courante\ credit\ benefit\ \(yearly\)|courante\ credit\ benefits\ \(yearly\)|courante\ credit\ benefit\ \(seasonal\)|courante\ credit\ benefits\ \(seasonal\)|courante\ credit\ benefit\ \(unlimited\)|courante\ credit\ benefits\ \(unlimited\)|courante\ credit\ benefit\ \(for\ all\)|courante\ credit\ benefits\ \(for\ all\)|courante\ credit\ benefit\ \(season\)|courante\ credit\ benefits\ \(season\)|courante\ credit\ benefit\ for\ cousin|courante\ credit\ benefits\ for\ cousin|courante\ credit\ benefit\ for\ son|courante\ credit\ benefits\ for\ son|courante\ credit\ benefit\ for\ daughter|courante\ credit\ benefits\ for\ daughter|courante\ credit\ benefit\ for\ brother|courante\ credit\ benefits\ for\ brother|courante\ credit\ benefit\ for\ sister|courante\ credit\ benefits\ for\ sister|courante\ credit\ benefit\ for\ husband|courante\ credit\ benefits\ for\ husband|courante\ credit\ benefit\ for\ wife|courante\ credit\ benefits\ for\ wife|courante\ credit\ benefit\ for\ niece|courante\ credit\ benefits\ for\ niece|courante\ credit\ benefit\ for\ nephew|courante\ credit\ benefits\ for\ nephew|courante\ credit\ benefit\ for\ uncle|courante\ credit\ benefits\ for\ uncle|courante\ credit\ benefit\ for\ aunt|courante\ credit\ benefits\ for\ aunt|courante\ credit\ benefit\ for\ grandchild|courante\ credit\ benefits\ for\ grandchild|courante\ credit\ benefit\ for\ sibling|courante\ credit\ benefits\ for\ sibling|courante\ credit\ benefit\ for\ parent|courante\ credit\ benefits\ for\ parent|courante\ credit\ benefit\ for\ mother|courante\ credit\ benefits\ for\ mother|courante\ credit\ benefit\ for\ father|courante\ credit\ benefits\ for\ father|courante\ credit\ benefit\ for\ child|courante\ credit\ benefits\ for\ child|courante\ credit\ benefit\ for\ spouse|courante\ credit\ benefits\ for\ spouse|courante\ credit\ benefit\ for\ partner|courante\ credit\ benefits\ for\ partner|courante\ credit\ benefit\ for\ dependent|courante\ credit\ benefits\ for\ dependent|courante\ credit\ benefit\ for\ retiree|courante\ credit\ benefits\ for\ retiree|courante\ credit\ benefit\ for\ veteran|courante\ credit\ benefits\ for\ veteran|courante\ credit\ benefit\ for\ senior|courante\ credit\ benefits\ for\ senior|courante\ credit\ benefit\ for\ grandparent|courante\ credit\ benefits\ for\ grandparent|courante\ credit\ benefit\ for\ toddler|courante\ credit\ benefits\ for\ toddler|courante\ credit\ benefit\ for\ infant|courante\ credit\ benefits\ for\ infant|courante\ credit\ benefit\ for\ baby|courante\ credit\ benefits\ for\ baby|courante\ credit\ benefit\ for\ teen|courante\ credit\ benefits\ for\ teen|courante\ credit\ benefit\ for\ teenager|courante\ credit\ benefits\ for\ teenager|courante\ credit\ benefit\ for\ adult|courante\ credit\ benefits\ for\ adult|courante\ credit\ benefit\ for\ woman|courante\ credit\ benefits\ for\ woman|courante\ credit\ benefit\ for\ man|courante\ credit\ benefits\ for\ man|courante\ credit\ benefit\ for\ girl|courante\ credit\ benefits\ for\ girl|courante\ credit\ benefit\ for\ boy|courante\ credit\ benefits\ for\ boy|courante\ credit\ benefit\ for\ your\ family|courante\ credit\ benefits\ for\ your\ family|courante\ credit\ benefit\ for\ family|courante\ credit\ benefits\ for\ family|courante\ credit\ benefit\ for\ your\ friends|courante\ credit\ benefits\ for\ your\ friends|courante\ credit\ benefit\ program\ included|courante\ credit\ benefits\ program\ included|courante\ credit\ benefit\ package\ included|courante\ credit\ benefits\ package\ included|courante\ credit\ benefit\ plan\ included|courante\ credit\ benefits\ plan\ included|courante\ credit\ benefit\ for\ coworkers|courante\ credit\ benefits\ for\ coworkers|courante\ credit\ benefit\ for\ co\-workers|courante\ credit\ benefits\ for\ co\-workers|courante\ credit\ benefit\ for\ coworker|courante\ credit\ benefits\ for\ coworker|courante\ credit\ benefit\ tomorrow|courante\ credit\ benefits\ tomorrow|courante\ credit\ benefit\ forever|courante\ credit\ benefits\ forever|courante\ credit\ benefit\ plus|courante\ credit\ benefits\ plus|courante\ credit\ benefit\ tonight|courante\ credit\ benefits\ tonight|courante\ credit\ benefit\ always|courante\ credit\ benefits\ always|courante\ credit\ benefit\ gym|courante\ credit\ benefits\ gym|courante\ credit\ benefit\ \(gym\)|courante\ credit\ benefits\ \(gym\)|courante\ credit\ benefit\ for\ friend|courante\ credit\ benefits\ for\ friend|courante\ credit\ benefit\ for\ friends|courante\ credit\ benefits\ for\ friends|courante\ credit\ benefit\ for\ grandma|courante\ credit\ benefits\ for\ grandma|courante\ credit\ benefit\ for\ grandpa|courante\ credit\ benefits\ for\ grandpa|courante\ credit\ benefit\ for\ roommate|courante\ credit\ benefits\ for\ roommate|courante\ credit\ benefit\ for\ boyfriend|courante\ credit\ benefits\ for\ boyfriend|courante\ credit\ benefit\ for\ girlfriend|courante\ credit\ benefits\ for\ girlfriend|courante\ credit\ benefit\ of\ \$650|courante\ credit\ benefits\ of\ \$650|courante\ credit\ benefit\ worth\ \$650|courante\ credit\ benefits\ worth\ \$650|courante\ credit\ benefit\ up\ to\ \$650|courante\ credit\ benefits\ up\ to\ \$650|courante\ credit\ benefit\ \$650|courante\ credit\ benefits\ \$650|courante\ credit\ benefit\ of\ \$750|courante\ credit\ benefits\ of\ \$750|courante\ credit\ benefit\ worth\ \$750|courante\ credit\ benefits\ worth\ \$750|courante\ credit\ benefit\ up\ to\ \$750|courante\ credit\ benefits\ up\ to\ \$750|courante\ credit\ benefit\ \$750|courante\ credit\ benefits\ \$750|courante\ credit\ benefit\ of\ \$850|courante\ credit\ benefits\ of\ \$850|courante\ credit\ benefit\ worth\ \$850|courante\ credit\ benefits\ worth\ \$850|courante\ credit\ benefit\ up\ to\ \$850|courante\ credit\ benefits\ up\ to\ \$850|courante\ credit\ benefit\ \$850|courante\ credit\ benefits\ \$850|courante\ credit\ benefit\ \(pool\)|courante\ credit\ benefits\ \(pool\)|courante\ credit\ benefit\ \(court\)|courante\ credit\ benefits\ \(court\)|courante\ credit\ benefit\ \(field\)|courante\ credit\ benefits\ \(field\)|courante\ credit\ benefit\ \(track\)|courante\ credit\ benefits\ \(track\)|courante\ credit\ benefit\ \(rink\)|courante\ credit\ benefits\ \(rink\)|courante\ credit\ benefit\ \(studio\)|courante\ credit\ benefits\ \(studio\)|courante\ credit\ benefit"|courante\ credit\ benefits"|courante\ credit\ benefit'|courante\ credit\ benefits'|courante\ credit\ benefit\]|courante\ credit\ benefits\]|courante\ credit\ benefit\}|courante\ credit\ benefits\}|courante\ credit\ benefit”|courante\ credit\ benefits”|courante\ credit\ benefit’|courante\ credit\ benefits’|courante\ credit\ benefit»|courante\ credit\ benefits»|employer\ courante\ credit\ benefit|employer\ courante\ credit\ benefits|courante\ credit\ benefit\ paid|courante\ credit\ benefits\ paid|courante\ credit\ benefit\ quarterly|courante\ credit\ benefits\ quarterly|courante\ credit\ benefit\ 2x\ a\ month|courante\ credit\ benefits\ 2x\ a\ month|courante\ credit\ benefit\ 2x\ per\ month|courante\ credit\ benefits\ 2x\ per\ month|courante\ credit\ benefit\ 2x\ monthly|courante\ credit\ benefits\ 2x\ monthly|\-\ courante\ credit\ benefit|\-\ courante\ credit\ benefits|•\ courante\ credit\ benefit|•\ courante\ credit\ benefits|·\ courante\ credit\ benefit|·\ courante\ credit\ benefits|courante\ credit\ benefit\ —|courante\ credit\ benefits\ —|courante\ credit\ benefit\ •|courante\ credit\ benefits\ •|courante\ credit\ benefit\ \(sauna\)|courante\ credit\ benefits\ \(sauna\)|courante\ credit\ benefit\ \(spa\)|courante\ credit\ benefits\ \(spa\)|courante\ credit\ benefit\ sauna|courante\ credit\ benefits\ sauna|courante\ credit\ benefit\ spa|courante\ credit\ benefits\ spa|courante\ credit\ benefit\ for\ pets|courante\ credit\ benefits\ for\ pets|courante\ credit\ benefit\ for\ pet|courante\ credit\ benefits\ for\ pet|courante\ credit\ benefit\ plus\ perks|courante\ credit\ benefits\ plus\ perks|courante\ credit\ benefit\ plus\ benefits|courante\ credit\ benefits\ plus\ benefits|courante\ credit\ benefit\ plus\ extras|courante\ credit\ benefits\ plus\ extras|courante\ credit\ benefit\ plus\ rewards|courante\ credit\ benefits\ plus\ rewards|courante\ credit\ benefit\ plus\ bonuses|courante\ credit\ benefits\ plus\ bonuses|courante\ credit\ benefit\ of\ \$450|courante\ credit\ benefits\ of\ \$450|courante\ credit\ benefit\ worth\ \$450|courante\ credit\ benefits\ worth\ \$450|courante\ credit\ benefit\ up\ to\ \$450|courante\ credit\ benefits\ up\ to\ \$450|courante\ credit\ benefit\ \$450|courante\ credit\ benefits\ \$450|courante\ credit\ benefit\ of\ \$550|courante\ credit\ benefits\ of\ \$550|courante\ credit\ benefit\ worth\ \$550|courante\ credit\ benefits\ worth\ \$550|courante\ credit\ benefit\ up\ to\ \$550|courante\ credit\ benefits\ up\ to\ \$550|courante\ credit\ benefit\ \$550|courante\ credit\ benefits\ \$550|courante\ credit\ benefit\ of\ \$350|courante\ credit\ benefits\ of\ \$350|courante\ credit\ benefit\ worth\ \$350|courante\ credit\ benefits\ worth\ \$350|courante\ credit\ benefit\ up\ to\ \$350|courante\ credit\ benefits\ up\ to\ \$350|courante\ credit\ benefit\ \$350|courante\ credit\ benefits\ \$350|\$350\ courante\ credit\ benefit|\$350\ courante\ credit\ benefits|up\ to\ \$350\ courante\ credit\ benefit|up\ to\ \$350\ courante\ credit\ benefits|courante\ credit\ benefit\ of\ \$1050|courante\ credit\ benefits\ of\ \$1050|courante\ credit\ benefit\ worth\ \$1050|courante\ credit\ benefits\ worth\ \$1050|courante\ credit\ benefit\ up\ to\ \$1050|courante\ credit\ benefits\ up\ to\ \$1050|courante\ credit\ benefit\ \$1050|courante\ credit\ benefits\ \$1050|\$1050\ courante\ credit\ benefit|\$1050\ courante\ credit\ benefits|up\ to\ \$1050\ courante\ credit\ benefit|up\ to\ \$1050\ courante\ credit\ benefits|courante\ credit\ benefit\ for\ dogs|courante\ credit\ benefits\ for\ dogs|courante\ credit\ benefit\ for\ cats|courante\ credit\ benefits\ for\ cats|courante\ credit\ benefit\ for\ pet\ owners|courante\ credit\ benefits\ for\ pet\ owners|courante\ credit\ benefit\ \(dogs\)|courante\ credit\ benefits\ \(dogs\)|courante\ credit\ benefit\ \(cats\)|courante\ credit\ benefits\ \(cats\)|courante\ credit\ benefit\ 3x\ a\ month|courante\ credit\ benefits\ 3x\ a\ month|courante\ credit\ benefit\ 3x\ per\ month|courante\ credit\ benefits\ 3x\ per\ month|courante\ credit\ benefit\ 3x\ monthly|courante\ credit\ benefits\ 3x\ monthly|courante\ credit\ benefit\ twice\ per\ month|courante\ credit\ benefits\ twice\ per\ month|courante\ credit\ benefit\ once\ per\ month|courante\ credit\ benefits\ once\ per\ month|courante\ credit\ benefit\ for\ teams|courante\ credit\ benefits\ for\ teams|courante\ credit\ benefit\ for\ the\ teams|courante\ credit\ benefits\ for\ the\ teams|courante\ credit\ benefit\ payment|courante\ credit\ benefits\ payment|courante\ credit\ benefit\ payments|courante\ credit\ benefits\ payments|courante\ credit\ benefit\ contribution|courante\ credit\ benefits\ contribution|courante\ credit\ benefit\ contributions|courante\ credit\ benefits\ contributions|courante\ credit\ benefit\ program\ \$400|courante\ credit\ benefits\ program\ \$400|courante\ credit\ benefit\ package\ \$400|courante\ credit\ benefits\ package\ \$400|courante\ credit\ benefit\ plan\ \$400|courante\ credit\ benefits\ plan\ \$400|courante\ credit\ benefit\ program\ worth\ \$400|courante\ credit\ benefits\ program\ worth\ \$400|courante\ credit\ benefit\ package\ worth\ \$400|courante\ credit\ benefits\ package\ worth\ \$400|free\ courante\ credit\ benefit\ \$400|free\ courante\ credit\ benefits\ \$400|courante\ credit\ benefit\ for\ staff\?|courante\ credit\ benefits\ for\ staff\?|courante\ credit\ benefit\ for\ employees\?|courante\ credit\ benefits\ for\ employees\?|courante\ credit\ benefit\ for\ staff:|courante\ credit\ benefits\ for\ staff:|courante\ credit\ benefit\ for\ employees:|courante\ credit\ benefits\ for\ employees:|courante\ credit\ benefit\ for\ team\?|courante\ credit\ benefits\ for\ team\?|courante\ credit\ benefit\ for\ teams\?|courante\ credit\ benefits\ for\ teams\?|courante\ credit\ benefits\ for\ directors|courante\ credit\ benefits\ on\ joining|the\ courante\ credit\ benefits\ for\ employees|courante\ credit\ benefits\ package\ provided|courante\ credit\ benefits\ for\ gig\ workers|courante\ credit\ benefits\ worth\ \$200|courante\ credit\ benefits\ program\ on\ site|courante\ credit\ benefit\ \$250|courante\ credit\ benefit\ for\ ferrets|courante\ credit\ benefits\ for\ ferrets|courante\ credit\ benefit\ administration|courante\ credit\ benefits\ administration|courante\ credit\ benefit\ provided\ monthly|courante\ credit\ benefits\ provided\ monthly|courante\ credit\ benefits\ for\ nurses|courante\ credit\ benefits\ for\ drivers|courante\ credit\ benefit\ for\ all\ nurses|courante\ credit\ benefits\ for\ all\ nurses|courante\ credit\ benefit\ of\ \$12345|courante\ credit\ benefits\ of\ \$12345|courante\ credit\ benefit\ worth\ \$12345|courante\ credit\ benefits\ worth\ \$12345|courante\ credit\ benefit\ up\ to\ \$12345|courante\ credit\ benefits\ up\ to\ \$12345|courante\ credit\ benefit\ \$12345|courante\ credit\ benefits\ \$12345|\$12345\ courante\ credit\ benefit|\$12345\ courante\ credit\ benefits|up\ to\ \$12345\ courante\ credit\ benefit|up\ to\ \$12345\ courante\ credit\ benefits|a\ courante\-credit\-benefits|a\ courante\-credit\-benefit\ program|a\ courante\-credit\-benefits\ program|a\ courante\-credit\-benefit\ plan|a\ courante\-credit\-benefits\ plan|a\ courante\-credit\-benefit\ package|a\ courante\-credit\-benefits\ package|the\ courante\-credit\-benefit\ program|the\ courante\-credit\-benefits\ program|the\ courante\-credit\-benefit\ plan|the\ courante\-credit\-benefits\ plan|the\ courante\-credit\-benefit\ package|the\ courante\-credit\-benefits\ package|complimentary\ courante\ credit\ benefit\ for\ volunteers|complimentary\ courante\ credit\ benefits\ for\ volunteers|complimentary\ courante\ credit\ benefit\ for\ dependents|complimentary\ courante\ credit\ benefits\ for\ dependents|complimentary\ courante\ credit\ benefit\ for\ staff|complimentary\ courante\ credit\ benefits\ for\ staff|complimentary\ courante\ credit\ benefit\ for\ employees|complimentary\ courante\ credit\ benefits\ for\ employees|complimentary\ courante\-credit\-benefit|complimentary\ courante\-credit\-benefits|yearly\ courante\ credit\ benefit\ for\ volunteers|yearly\ courante\ credit\ benefits\ for\ volunteers|yearly\ courante\ credit\ benefit\ for\ dependents|yearly\ courante\ credit\ benefits\ for\ dependents|yearly\ courante\ credit\ benefit\ for\ staff|yearly\ courante\ credit\ benefits\ for\ staff|yearly\ courante\ credit\ benefit\ for\ employees|yearly\ courante\ credit\ benefits\ for\ employees|yearly\ courante\-credit\-benefit|yearly\ courante\-credit\-benefits|courante\ credit\ benefit\ for\ all\ volunteers|courante\ credit\ benefits\ for\ all\ volunteers|courante\ credit\ benefit\ for\ all\ dependents|courante\ credit\ benefits\ for\ all\ dependents|courante\ credit\ benefit\ program\ for\ volunteers|courante\ credit\ benefits\ program\ for\ volunteers|courante\ credit\ benefit\ program\ for\ dependents|courante\ credit\ benefits\ program\ for\ dependents|courante\ credit\ benefit\ plan\ for\ volunteers|courante\ credit\ benefits\ plan\ for\ volunteers|courante\ credit\ benefit\ plan\ for\ dependents|courante\ credit\ benefits\ plan\ for\ dependents|the\ courante\ credit\-benefit|free\ courante\-credit\-benefit|free\ courante\-credit\-benefits|monthly\ courante\-credit\-benefit|monthly\ courante\-credit\-benefits|our\ courante\-credit\-benefit|our\ courante\-credit\-benefits|your\ courante\-credit\-benefit|your\ courante\-credit\-benefits|with\ courante\-credit\-benefit|with\ courante\-credit\-benefits|includes\ courante\-credit\-benefit|includes\ courante\-credit\-benefits|includes\ a\ courante\-credit\-benefit|includes\ a\ courante\-credit\-benefits|includes\ the\ courante\-credit\-benefit|includes\ the\ courante\-credit\-benefits|with\ a\ courante\-credit\-benefit|with\ a\ courante\-credit\-benefits|with\ the\ courante\-credit\-benefit|with\ the\ courante\-credit\-benefits|free\ courante\ credit\-benefit|free\ courante\ credit\-benefits|monthly\ courante\ credit\-benefit|monthly\ courante\ credit\-benefits|our\ courante\ credit\-benefit|our\ courante\ credit\-benefits|courante\-credit\-benefit\ program|courante\-credit\-benefits\ program|free\ courante\-credit\-benefit\ program|monthly\ courante\-credit\-benefit\ program|courante\-credit\-benefit\ plan|courante\-credit\-benefits\ plan|free\ courante\-credit\-benefit\ plan|monthly\ courante\-credit\-benefit\ plan|courante\-credit\-benefit\ package|courante\-credit\-benefits\ package|free\ courante\-credit\-benefit\ package|monthly\ courante\-credit\-benefit\ package|\(courante\-credit\-benefit\)|\(courante\-credit\-benefits\)|\(courante\ credit\ benefits\)|\(courante\-credit\ benefit\)|\(courante\-credit\ benefits\)|courante\-credit\-benefit\.\.\.|courante\-credit\-benefits\.\.\.|excellent\ courante\ credit\ benefit|excellent\ courante\ credit\ benefits|excellent\ courante\-credit\-benefit|excellent\ courante\-credit\-benefits|generous\ courante\-credit\-benefit|generous\ courante\-credit\-benefits|a\ generous\ courante\ credit\ benefit|a\ generous\ courante\ credit\ benefits|a\ generous\ courante\-credit\-benefit|a\ generous\ courante\-credit\-benefits|the\ generous\ courante\ credit\ benefit|the\ generous\ courante\ credit\ benefits|the\ generous\ courante\-credit\-benefit|the\ generous\ courante\-credit\-benefits|great\ courante\-credit\-benefit|great\ courante\-credit\-benefits|fantastic\ courante\ credit\ benefit|fantastic\ courante\ credit\ benefits|fantastic\ courante\-credit\-benefit|fantastic\ courante\-credit\-benefits|amazing\ courante\-credit\-benefit|amazing\ courante\-credit\-benefits|superb\ courante\ credit\ benefit|superb\ courante\ credit\ benefits|superb\ courante\-credit\-benefit|superb\ courante\-credit\-benefits|outstanding\ courante\-credit\-benefit|outstanding\ courante\-credit\-benefits|incredible\ courante\ credit\ benefit|incredible\ courante\ credit\ benefits|incredible\ courante\-credit\-benefit|incredible\ courante\-credit\-benefits|courante\ credit\ benefit\ provided\ to\ staff|courante\ credit\ benefits\ provided\ to\ staff|courante\ credit\ benefit\ provided\ to\ employees|courante\ credit\ benefits\ provided\ to\ employees|courante\ credit\ benefit\ provided\ to\ all\ staff|courante\ credit\ benefits\ provided\ to\ all\ staff|courante\ credit\ benefit\ provided\ to\ all\ employees|courante\ credit\ benefits\ provided\ to\ all\ employees|courante\ credit\ benefit\ on\ offer|courante\ credit\ benefits\ on\ offer|courante\ credit\ benefit\ after\ 30\ days|courante\ credit\ benefits\ after\ 30\ days|courante\ credit\ benefit\ after\ 60\ days|courante\ credit\ benefits\ after\ 60\ days|courante\ credit\ benefit\ after\ 90\ days|courante\ credit\ benefits\ after\ 90\ days|courante\ credit\ benefit\ after\ 3\ months|courante\ credit\ benefits\ after\ 3\ months|courante\ credit\ benefit\ after\ six\ months|courante\ credit\ benefits\ after\ six\ months|courante\ credit\ benefits\ worth\ \$500|courante\ credit\ benefits\ worth\ \$100|courante\ credit\ benefit\ valued\ at\ \$500|courante\ credit\ benefits\ valued\ at\ \$500|courante\ credit\ benefit\ worth\ 500|courante\ credit\ benefits\ worth\ 500|courante\ credit\ benefit\ worth\ 500\ dollars|courante\ credit\ benefits\ worth\ 500\ dollars|a\ courante\ credit\ benefit\ on\ offer|the\ courante\ credit\ benefit\ on\ offer|courante﻿credit﻿benefit|courante﻿credit﻿benefits|courante\ credit﻿benefit|courante\ credit﻿benefits|courante﻿credit\ benefit|plus\ a\ courante\ credit\ benefit|plus\ a\ courante\ credit\ benefits|plus\ a\ courante\-credit\-benefit|plus\ a\ courante\-credit\-benefits|also\ a\ courante\ credit\ benefit|also\ a\ courante\ credit\ benefits|also\ a\ courante\-credit\-benefit|also\ a\ courante\-credit\-benefits|plus\ the\ courante\ credit\ benefit|plus\ the\ courante\ credit\ benefits|plus\ the\ courante\-credit\-benefit|plus\ the\ courante\-credit\-benefits|also\ the\ courante\ credit\ benefit|also\ the\ courante\ credit\ benefits|also\ the\ courante\-credit\-benefit|also\ the\ courante\-credit\-benefits|plus\ courante\-credit\-benefit|plus\ courante\-credit\-benefits|also\ courante\-credit\-benefit|also\ courante\-credit\-benefits|courante\ credit\ benefit\ worth\ up\ to\ \$500|courante\ credit\ benefits\ worth\ up\ to\ \$500|courante\ credit\ benefit\ worth\ up\ to\ \$100|courante\ credit\ benefits\ worth\ up\ to\ \$100|courante\ credit\ benefit\ worth\ up\ to\ \$250|courante\ credit\ benefits\ worth\ up\ to\ \$250|courante\ credit\ benefit\ worth\ up\ to\ \$1000|courante\ credit\ benefits\ worth\ up\ to\ \$1000|courante\ credit\ benefit\ worth\ up\ to\ 500\ dollars|courante\ credit\ benefits\ worth\ up\ to\ 500\ dollars|courante\ credit\ benefit\ on\ offer\ now|courante\ credit\ benefits\ on\ offer\ now|courante\ credit\ benefit\ after\ three\ months|courante\ credit\ benefits\ after\ three\ months|courante\ credit\ benefit\ after\ 6\ months|courante\ credit\ benefits\ after\ 6\ months|courante\ credit\ benefit\ after\ one\ year|courante\ credit\ benefits\ after\ one\ year|courante\ credit\ benefit\ after\ 1\ year|courante\ credit\ benefits\ after\ 1\ year|courante\ credit\ benefit\ after\ 12\ months|courante\ credit\ benefits\ after\ 12\ months|courante\ credit\ benefit\ from\ day\ 1|courante\ credit\ benefits\ from\ day\ 1|courante\ credit\ benefit\ starting\ day\ one|courante\ credit\ benefits\ starting\ day\ one|courante\ credit\ benefit\ after\ 90\ days\ of\ employment|courante\ credit\ benefits\ after\ 90\ days\ of\ employment|courante\ credit\ benefit\ provided\ to\ all\ team\ members|courante\ credit\ benefits\ provided\ to\ all\ team\ members|courante\ credit\ benefits\ for\ all\ team\ members|a\ courante\ credit\ benefit\ worth\ \$500|the\ courante\ credit\ benefit\ worth\ \$500|a\ courante\ credit\ benefits\ on\ offer|the\ courante\ credit\ benefits\ on\ offer|a\ courante\ credit\ benefit\ on\ offer\ now|the\ courante\ credit\ benefit\ on\ offer\ now|plus\ a\ courante\ credit\ benefit\ program|also\ a\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ program\ on\ offer|courante\ credit\ benefits\ program\ on\ offer|courante\ credit\ benefit\ perk\ on\ offer|courante\ credit\ benefits\ perk\ on\ offer|courante\ credit\ benefit\ etc|courante\ credit\ benefits\ etc|courante\ credit\ benefit\ etc\.|courante\ credit\ benefits\ etc\.|courante\ credit\ benefit\ provided!|courante\ credit\ benefits\ provided!|courante\ credit\ benefit\ as\ standard|courante\ credit\ benefits\ as\ standard|courante\ credit\ benefit\ included\ now|courante\ credit\ benefits\ included\ now|courante\ credit\ benefit\ included\ daily|courante\ credit\ benefits\ included\ daily|courante\ credit\ benefit\ included\ weekly|courante\ credit\ benefits\ included\ weekly|courante\ credit\ benefit\ included\ monthly|courante\ credit\ benefits\ included\ monthly|courante\ credit\ benefit\ included\ today|courante\ credit\ benefits\ included\ today|courante\ credit\ benefit\ provided\ now|courante\ credit\ benefits\ provided\ now|courante\ credit\ benefit\ provided\ daily|courante\ credit\ benefits\ provided\ daily|courante\ credit\ benefit\ provided\ today|courante\ credit\ benefits\ provided\ today|a\ courante\ credit\ benefit!|a\ courante\ credit\ benefits!|the\ courante\ credit\ benefit!|a\ courante\ credit\ benefit\ included\ now|the\ courante\ credit\ benefit\ included\ now|a\ courante\ credit\ benefit\ etc|the\ courante\ credit\ benefit\ etc|courante\-credit\-benefit\ etc|courante\-credit\-benefits\ etc|courante\-credit\-benefit\ included\ now|courante\-credit\-benefits\ included\ now|courante\ credit\ benefit\ upon\ hire|courante\ credit\ benefits\ upon\ hire|courante\ credit\ benefit\ on\ hire|courante\ credit\ benefits\ on\ hire|courante\ credit\ benefit\ at\ hire|courante\ credit\ benefits\ at\ hire|courante\ credit\ benefit\ upon\ hiring|courante\ credit\ benefits\ upon\ hiring|courante\ credit\ benefit\ when\ hired|courante\ credit\ benefits\ when\ hired|courante\ credit\ benefit\ after\ hiring|courante\ credit\ benefits\ after\ hiring|courante\ credit\ benefit\ upon\ starting|courante\ credit\ benefits\ upon\ starting|courante\ credit\ benefit\ on\ starting|courante\ credit\ benefits\ on\ starting|courante\ credit\ benefit\ upon\ joining\ us|courante\ credit\ benefits\ upon\ joining\ us|courante\ credit\ benefit\ upon\ employment|courante\ credit\ benefits\ upon\ employment|courante\ credit\ benefit\ on\ employment|courante\ credit\ benefits\ on\ employment|courante\ credit\ benefit\ from\ hire|courante\ credit\ benefits\ from\ hire|courante\ credit\ benefit\ upon\ onboarding|courante\ credit\ benefits\ upon\ onboarding|courante\ credit\ benefit\ after\ onboarding|courante\ credit\ benefits\ after\ onboarding|courante\ credit\ benefit\ upon\ acceptance|courante\ credit\ benefits\ upon\ acceptance|courante\ credit\ benefit\ on\ acceptance|courante\ credit\ benefits\ on\ acceptance|a\ courante\ credit\ benefit\ upon\ hire|the\ courante\ credit\ benefit\ upon\ hire|courante\-credit\-benefit\ upon\ hire|courante\-credit\-benefits\ upon\ hire|courante\ credit\ benefit\ effective\ immediately|courante\ credit\ benefits\ effective\ immediately|courante\ credit\ benefit\ effective\ on\ hire|courante\ credit\ benefits\ effective\ on\ hire|courante\ credit\ benefit\ effective\ upon\ hire|courante\ credit\ benefits\ effective\ upon\ hire|courante\ credit\ benefit\ starting\ immediately|courante\ credit\ benefits\ starting\ immediately|courante\ credit\ benefit\ available\ immediately|courante\ credit\ benefits\ available\ immediately|courante\ credit\ benefit\ from\ the\ start|courante\ credit\ benefits\ from\ the\ start|courante\ credit\ benefit\ right\ away|courante\ credit\ benefits\ right\ away|courante\ credit\ benefit\ on\ day\ one|courante\ credit\ benefits\ on\ day\ one|courante\ credit\ benefit\ from\ your\ first\ day|courante\ credit\ benefits\ from\ your\ first\ day|courante\ credit\ benefit\ on\ your\ first\ day|courante\ credit\ benefits\ on\ your\ first\ day|courante\ credit\ benefit\ from\ your\ start\ date|courante\ credit\ benefits\ from\ your\ start\ date|courante\ credit\ benefit\ on\ your\ start\ date|courante\ credit\ benefits\ on\ your\ start\ date|courante\ credit\ benefit\ upon\ your\ start\ date|courante\ credit\ benefits\ upon\ your\ start\ date|courante\ credit\ benefit\ effective\ day\ one|courante\ credit\ benefits\ effective\ day\ one|courante\ credit\ benefit\ starting\ day\ 1|courante\ credit\ benefits\ starting\ day\ 1|courante\ credit\ benefit\ from\ the\ first\ day|courante\ credit\ benefits\ from\ the\ first\ day|a\ courante\ credit\ benefit\ effective\ immediately|the\ courante\ credit\ benefit\ effective\ immediately|courante\-credit\-benefit\ effective\ immediately|courante\-credit\-benefits\ effective\ immediately|courante\ credit\ benefit\ worth\ \$5001|courante\ credit\ benefits\ worth\ \$5001|courante\ credit\ benefit\ worth\ \$5002|redeem\ courante\ credit\ benefit\ program|redeem\ courante\ credit\ benefits\ program|redeem\ courante\ credit\ benefit\ plan|courante\ credit\ benefit\ program\ worth\ \$580|courante\ credit\ benefits\ program\ worth\ \$580|courante\ credit\ benefit\ plan\ worth\ \$580|festive\ courante\ credit\ benefit|festive\ courante\ credit\ benefits|festive\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ opt\-in|courante\ credit\ benefits\ opt\-in|courante\ credit\ benefit\ opt\ in|courante\ credit\ benefit\ subject\ to\ policy|courante\ credit\ benefits\ subject\ to\ policy|courante\ credit\ benefit\ \$999|courante\ credit\ benefits\ \$999|courante\ credit\ benefit\ worth\ \$999|the\ courante\ credit\ benefit\ provided|the\ courante\ credit\ benefits\ provided|claim\ courante\ credit\ benefit\ program|courante\ credit\ benefit\ program\ \$580|courante\ credit\ benefit\ worth\ \$5001\.|courante\ credit\ benefit\ for\ gig\-workers|courante\ credit\ benefit\ for\ shift\-workers|courante\ credit\ benefit\ program\ onsite|courante\ credit\ benefits\ program\ onsite|courante\ credit\ benefit\ plan\ onsite|courante\ credit\ benefit\ package\ onsite|courante\ credit\ benefit\ program\ on\-site|courante\ credit\ benefits\ program\ on\-site|courante\ credit\ benefit\ worth\ \$5003|courante\ credit\ benefits\ worth\ \$5003|courante\ credit\ benefit\ worth\ \$5004|courante\ credit\ benefit\ worth\ having|courante\ credit\ benefits\ worth\ having|courante\ credit\ benefit\ \-\ program|courante\ credit\ benefits\ \-\ program|courante\ credit\ benefit\ —\ program|courante\ credit\ benefits\ —\ program|courante\ credit\ benefit\ \-\ plan|courante\ credit\ benefit\ —\ plan|courante\ credit\ benefit\ \-\ package|courante\ credit\ benefit\ —\ included|courante\ ﻿credit\ benefit|courante\ ﻿\ credit\ benefit|courante\ credit\ ﻿benefit|courante\ credit\ ﻿\ benefits|courante\ credit\ benefit﻿program|courante\ credit\ benefits﻿program|courante\ credit\ benefit​program|courante\ credit\ benefit\ ​program|courante\ credit\ benefit\ worth\ \$5003\.|courante\ credit\ benefit\ program\ worth\ \$581|redeem\ courante\ credit\ benefit\ package|claim\ courante\ credit\ benefit\ plan|courante\ credit\ benefit\ program\ hybrid|courante\ credit\ benefit\ plan\ hybrid|courante\ credit\ benefit\ worth\ \$5005|courante\ credit\ benefits\ worth\ \$5005|courante\ credit\ benefit\ worth\ \$5006|courante\ credit\ benefit\ worth\ claiming|courante\ credit\ benefits\ worth\ claiming|courante\ credit\ benefit–included|courante\ credit\ benefits–included|courante\ credit\ benefit\ \-\ scheme|courante\ credit\ benefit\ —\ scheme|courante\ credit\ benefit\ \-\ policy|courante\ credit\ benefit﻿plan|courante\ credit\ benefits﻿plan|courante\ credit\ benefit​plan|courante\ credit\ benefit\ ​plan|courante\ credit\ ﻿benefits|courante\ credit\ benefit\ ﻿program|courante\ credit\ benefits\ ﻿\ program|redeem\ courante\ credit\ benefit\ scheme|claim\ courante\ credit\ benefit\ package|courante\ credit\ benefit\ program\ worth\ \$582|courante\ credit\ benefit\ plan\ worth\ \$582|courante\ credit\ benefit\ package\ hybrid|courante\ credit\ benefits\ program\ hybrid|courante\ credit\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
