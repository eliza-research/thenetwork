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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:juggling\ ticket\ benefit|juggling\ ticket\ benefit\ program|juggling\ ticket\ provided\ benefit|juggling\ ticket\ allowance\ benefit|juggling\ ticket\ stipend\ benefit|juggling\ ticket\ coverage\ benefit|juggling\ ticket\ perk\ benefit\ program|juggling\ ticket\ access\ benefit\ program|juggling\ ticket\ benefit\ provided|employee\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ program\ provided|juggling\ ticket\ benefits|juggling\ ticket\ benefit\ included|juggling\ ticket\ benefit\ package|includes\ juggling\ ticket\ benefit|free\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\-program|juggling\-ticket\ benefit\-program|juggling\ ticket\ benefit\ plan|juggling\ ticket\ benefit\ offered|juggling\ ticket\ benefits\ program|juggling\ ticket\-benefit|juggling\-ticket\ benefit|juggling\-ticket\-benefit|juggling\ ticket\-benefit\ program|juggling\ ticket\ benefits\ package|employee\ juggling\ ticket\ benefits|juggling\ ticket\ benefits\ included|juggling\-ticket\ benefits|juggling\ ticket\ benefits\ plan|juggling\ ticket\ benefits\ offered|includes\ juggling\ ticket\ benefits|free\ juggling\ ticket\ benefits|a\ juggling\ ticket\ benefit|the\ juggling\ ticket\ benefit|\(juggling\ ticket\ benefit\)|juggling\ ticket\ benefit\?|juggling\ ticket\ benefit:|juggling–ticket\ benefit|a\ juggling\ ticket\ benefits|the\ juggling\ ticket\ benefits|free\ juggling\ ticket\ benefits\ program|includes\ juggling\ ticket\ benefit\ program|free\ juggling\ ticket\ benefit\ program|juggling\ ticket\ benefit\ available|juggling\ ticket\ benefits\ available|our\ juggling\ ticket\ benefit|with\ juggling\ ticket\ benefit|juggling\ ticket–benefit|juggling\ ticket\ benefit\ for\ employees|juggling\ ticket\ benefits\ for\ employees|juggling\ ticket\ benefit\ for\ staff|juggling\ ticket\ benefits\ for\ staff|juggling\ ticket\ benefit\ for\ all\ staff|juggling\ ticket\ benefits\ for\ all\ staff|juggling—ticket\ benefit|juggling\ ticket—benefit|juggling—ticket\ benefits|juggling\ ticket—benefits|juggling–ticket\ benefits|juggling\ ticket–benefits|juggling\ ticket\-benefits|juggling\-ticket\-benefits|juggling\ ticket\-benefits\ program|juggling\-ticket\ benefits\ program|juggling\ ticket\ benefit\ for\ all\ employees|juggling\ ticket\ benefits\ for\ all\ employees|juggling\-ticket\ benefit\ program|juggling\-ticket\ benefit\ plan|juggling\-ticket\ benefits\ plan|juggling\ ticket\ benefit\ programs|juggling\ ticket\ benefits\ programs|juggling\ ticket\ benefits\-program|juggling–ticket\ benefit\ program|juggling—ticket\ benefit\ program|a\ juggling\ ticket\ benefit\ program|the\ juggling\ ticket\ benefit\ program|a\ juggling\ ticket\ benefits\ program|juggling–ticket–benefit|juggling–ticket–benefits|juggling—ticket—benefit|juggling\ ticket\ benefit\ for\ team|juggling\ ticket\ benefits\ for\ team|juggling\ ticket\ benefit\ for\ the\ team|juggling\ ticket\ benefits\ for\ the\ team|including\ juggling\ ticket\ benefit|including\ juggling\ ticket\ benefits|includes\ a\ juggling\ ticket\ benefit|includes\ the\ juggling\ ticket\ benefit|including\ a\ juggling\ ticket\ benefit|including\ the\ juggling\ ticket\ benefit|your\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ packages|juggling\ ticket\ benefit\ plans|juggling\ ticket\ benefits\ packages|juggling\ ticket\ benefits\ plans|juggling\ ticket\ benefit\ for\ everyone|juggling\ ticket\ benefits\ for\ everyone|juggling\ ticket\ benefit\ for\ members|juggling\ ticket\ benefit\ for\ workers|juggling—ticket—benefits|juggling\ ticket\ benefit\ for\ team\ members|juggling\ ticket\ benefit\ for\ colleagues|juggling\ ticket\ benefits\ for\ colleagues|juggling\ ticket\ benefit\ for\ teammates|juggling\ ticket\ benefits\ for\ teammates|juggling\ ticket\ benefits\ for\ workers|juggling\ ticket\ benefit\ for\ all\ workers|juggling\ ticket\ benefit\ for\ personnel|juggling\ ticket\ benefits\ for\ personnel|juggling\ ticket\ benefits\ for\ all\ workers|juggling\ ticket\ benefits\ for\ all\ members|juggling\ ticket\ benefit\ for\ all\ members|juggling\ ticket\ benefit\ program\ for\ employees|juggling\ ticket\ benefits\ program\ for\ employees|juggling\ ticket\ benefit\ plan\ for\ staff|juggling\ ticket\ benefits\ plan\ for\ staff|juggling\ ticket\ benefit\ program\ for\ staff|juggling\ ticket\ benefit\ plan\ for\ employees|juggling\ ticket\ benefits\ program\ for\ staff|juggling\ ticket\ benefits\ plan\ for\ employees|juggling\ ticket\ benefit\ for\ our\ staff|juggling\ ticket\ benefits\ for\ our\ staff|juggling\ ticket\ benefit\ for\ our\ team|juggling\ ticket\ benefits\ for\ our\ team|juggling\ ticket\ benefit\ for\ our\ employees|employee\ juggling\ ticket\ benefit\ program|employee\ juggling\ ticket\ benefits\ program|employee\ juggling\ ticket\ benefit\ plan|employees\ juggling\ ticket\ benefit\ program|staff\ juggling\ ticket\ benefit\ program|monthly\ juggling\ ticket\ benefit|monthly\ juggling\ ticket\ benefits|monthly\ juggling\ ticket\ benefit\ program|monthly\ juggling\ ticket\ benefits\ program|monthly\ juggling\ ticket\ benefit\ plan|monthly\ juggling\ ticket\ benefits\ plan|free\ juggling\ ticket\ benefit\ plan|free\ juggling\ ticket\ benefits\ plan|juggling\ ticket\ benefit\ plan\ provided|juggling\ ticket\ benefits\ plan\ provided|juggling\ ticket\ benefit\ package\ provided|our\ juggling\ ticket\ benefits|juggling\-ticket\ benefit\ for\ staff|juggling\-ticket\ benefits\ for\ staff|juggling\-ticket\ benefit\ for\ employees|juggling\-ticket\ benefit\ for\ team|juggling\-ticket\ benefit\ for\ all\ employees|juggling\-ticket\ benefit\ for\ all\ staff|juggling\ ticket\ benefit\ for\ contractors|juggling\ ticket\ benefits\ for\ contractors|juggling\ ticket\ benefit\ scheme|juggling\ ticket\ benefits\ scheme|a\ juggling\-ticket\-benefit|a\ juggling\-ticket\ benefit|a\ juggling\ ticket\-benefit|the\ juggling\-ticket\-benefit|the\ juggling\-ticket\ benefits|the\ juggling\ ticket\-benefits|the\ juggling\-ticket\-benefits|juggling\-ticket\ benefits\ programs|juggling\-ticket\-benefits\ programs|juggling\ ticket\-benefits\ programs|annual\ juggling\ ticket\ benefit|annual\ juggling\ ticket\ benefits|annual\ juggling\ ticket\ benefit\ program|annual\ juggling\ ticket\ benefit\ plan|juggling\ ticket\ benefit\ for\ interns|juggling\ ticket\ benefits\ for\ interns|juggling\ ticket\ benefit\ program\ for\ interns|generous\ juggling\ ticket\ benefit|generous\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ for\ you|juggling\ ticket\ benefits\ for\ you|with\ a\ juggling\ ticket\ benefit|with\ a\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ program\ for\ team|juggling\ ticket\ benefits\ program\ for\ team|juggling\ ticket\ benefit\ plan\ for\ team|juggling\ ticket\ benefits\ plan\ for\ team|juggling\ ticket\ benefit\ program\ for\ the\ team|juggling\ ticket\ benefit\ plan\ for\ the\ team|juggling\ ticket\ benefit\ program\ for\ our\ team|juggling\ ticket\ benefit\ plan\ for\ our\ team|juggling\ ticket\ benefit\ package\ for\ team|juggling\ ticket\ benefits\ package\ for\ team|juggling\ ticket\ benefit\ programs\ for\ team|juggling\ ticket\ benefit\ plans\ for\ team|juggling\ ticket\ benefit\ for\ new\ hires|juggling\ ticket\ benefits\ for\ new\ hires|juggling\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ juggling\ ticket\ benefit|quarterly\ juggling\ ticket\ benefits|quarterly\ juggling\ ticket\ benefit\ program|quarterly\ juggling\ ticket\ benefit\ plan|juggling\ tickets\ benefit|juggling\ tickets\ benefits|juggling\ ticket\ benefit\ monthly|juggling\ ticket\ benefits\ monthly|wellness\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\.\.\.|juggling\ ticket\ benefit\ program\ for\ all\ employees|juggling\ ticket\ benefit\ plan\ for\ all\ staff|juggling\ ticket\ benefit\ package\ for\ employees|juggling\ ticket\ benefit\ program\ for\ contractors|juggling\ ticket\ benefit\ scheme\ for\ employees|juggling\ ticket\ benefit\ for\ all\ team\ members|juggling\ ticket\ benefit\ available\ for\ employees|juggling\ ticket\ benefit\ included\ for\ staff|juggling\ ticket\ benefit\ stipend|juggling\ ticket\ benefit\ of\ \$100|juggling\ ticket\ benefits\ program\ for\ all\ employees|juggling\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ juggling\ ticket\ benefit|free\ monthly\ juggling\ ticket\ benefits|monthly\ free\ juggling\ ticket\ benefit|free\ weekly\ juggling\ ticket\ benefit|free\ annual\ juggling\ ticket\ benefit|free\ quarterly\ juggling\ ticket\ benefit|weekly\ juggling\ ticket\ benefit|weekly\ juggling\ ticket\ benefits|daily\ juggling\ ticket\ benefit|daily\ juggling\ ticket\ benefits|generous\ juggling\ ticket\ benefit\ program|generous\ juggling\ ticket\ benefits\ program|generous\ juggling\ ticket\ benefit\ plan|generous\ juggling\ ticket\ benefit\ package|monthly\ juggling\ ticket\ benefit\ package|monthly\ juggling\ ticket\ benefits\ package|annual\ juggling\ ticket\ benefit\ package|quarterly\ juggling\ ticket\ benefit\ package|weekly\ juggling\ ticket\ benefit\ package|monthly\ juggling\ ticket\ stipend\ benefit|juggling\ ticket\ benefit\ entitlement|juggling\ ticket\ benefits\ entitlement|juggling\ ticket\ benefit\ offer|juggling\ ticket\ benefits\ offer|juggling\ ticket\ benefit\ perk|juggling\ ticket\ benefits\ perk|juggling\ ticket\ benefit\ available\ for\ staff|juggling\ ticket\ benefit\ \(included\)|juggling\ ticket\ benefits\ \(included\)|free\ juggling\ ticket\ benefit\ for\ staff|free\ juggling\ ticket\ benefits\ for\ staff|free\ juggling\ ticket\ benefit\ for\ employees|free\ juggling\ ticket\ benefits\ for\ employees|free\ juggling\ ticket\ benefit\ for\ team|free\ juggling\ ticket\ benefit\ for\ all\ staff|free\ juggling\ ticket\ benefit\ for\ our\ staff|free\ juggling\ ticket\ benefit\ for\ our\ team|our\ juggling\ ticket\ benefit\ program|our\ juggling\ ticket\ benefits\ program|our\ juggling\ ticket\ benefit\ plan|our\ juggling\ ticket\ benefits\ plan|our\ juggling\ ticket\ benefit\ package|our\ juggling\ ticket\ benefits\ package|your\ juggling\ ticket\ benefit\ program|your\ juggling\ ticket\ benefit\ plan|juggling\ ticket\ benefit\ for\ remote\ staff|juggling\ ticket\ benefits\ for\ remote\ staff|juggling\ ticket\ benefit\ for\ remote\ employees|juggling\ ticket\ benefits\ for\ remote\ employees|juggling\ ticket\ benefit\ for\ remote\ team|juggling\ ticket\ benefit\ for\ remote\ workers|juggling\ ticket\ benefit\ for\ remote\ team\ members|remote\ juggling\ ticket\ benefit|remote\ juggling\ ticket\ benefits|remote\ juggling\ ticket\ benefit\ program|juggling\ ticket\ benefit\ for\ hybrid\ staff|juggling\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ for\ on\-site\ staff|staff\ juggling\ ticket\ benefit|staff\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ schemes|juggling\ ticket\ benefits\ schemes|juggling\ ticket\ benefit\ of\ \$50|juggling\ ticket\ benefits\ of\ \$50|juggling\ ticket\ benefit\ of\ \$25|juggling\ ticket\ benefit\ of\ \$200|monthly\ free\ juggling\ ticket\ benefits|free\ monthly\ juggling\ ticket\ benefit\ program|with\ juggling\ ticket\ benefits|with\ the\ juggling\ ticket\ benefit|with\ the\ juggling\ ticket\ benefits|our\ juggling\ ticket\ benefit\ for\ staff|our\ juggling\ ticket\ benefits\ for\ staff|our\ juggling\ ticket\ benefit\ for\ employees|our\ juggling\ ticket\ benefit\ for\ team|your\ juggling\ ticket\ benefit\ for\ staff|juggling\ ticket\ benefits\ provided|juggling\ ticket\ benefit\ provided\ for\ staff|weekly\ juggling\ ticket\ benefit\ program|weekly\ juggling\ ticket\ benefits\ program|weekly\ juggling\ ticket\ benefit\ plan|daily\ juggling\ ticket\ benefit\ program|juggling\ ticket\ benefit\ for\ part\-timers|juggling\ ticket\ benefits\ for\ part\-timers|juggling\ ticket\ benefit\ for\ part\-time\ staff|juggling\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ juggling\ ticket\ benefit|complimentary\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ for\ vendors|juggling\ ticket\ benefits\ for\ vendors|juggling\ ticket\ benefit\ onsite|juggling\ ticket\ benefits\ onsite|juggling\ ticket\ benefit\ on\-site|juggling\ ticket\ benefit\ for\ seasonal\ staff|juggling\ ticket\ benefits\ for\ seasonal\ staff|juggling\ ticket\ benefit\ for\ temporary\ staff|juggling\ ticket\ benefits\ for\ temporary\ staff|juggling\ ticket\ benefit\ for\ contract\ staff|juggling\ ticket\ benefits\ for\ contract\ staff|juggling\ ticket\ benefits\ for\ on\-site\ staff|juggling\ ticket\ benefits\ for\ on\-site\ employees|juggling\ ticket\ benefits\ for\ hybrid\ staff|juggling\ ticket\ benefits\ for\ hybrid\ employees|juggling\ ticket\ benefit\ for\ hybrid\ team|juggling\ ticket\ benefits\ for\ hybrid\ team|juggling\ ticket\ benefits\ for\ remote\ workers|juggling\ ticket\ benefit\ for\ on\-site\ team|juggling\ ticket\ benefits\ for\ on\-site\ team|juggling\ ticket\ benefit\ for\ on\-site\ workers|juggling\ ticket\ benefits\ for\ on\-site\ workers|juggling\ ticket\ benefit\ included\ for\ everyone|juggling\ ticket\ benefits\ included\ for\ everyone|juggling\ ticket\ benefit\ \(free\)|juggling\ ticket\ benefits\ \(free\)|juggling\ ticket\ benefit\ for\ seasonal\ employees|juggling\ ticket\ benefit\ for\ temporary\ employees|seasonal\ juggling\ ticket\ benefit|temporary\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ for\ seasonal\ workers|juggling\ ticket\ benefits\ for\ seasonal\ workers|juggling\ ticket\ benefit\ for\ contract\ workers|juggling\ ticket\ benefits\ for\ contract\ workers|juggling\ ticket\ benefit\ for\ hybrid\ workers|juggling\ ticket\ benefits\ for\ hybrid\ workers|juggling\ ticket\ benefit\ options|juggling\ ticket\ benefits\ options|juggling\ ticket\ benefit\ option|juggling\ ticket\ benefit\ for\ volunteers|juggling\ ticket\ benefits\ for\ volunteers|juggling\ ticket\ benefits\?|juggling\ ticket\ benefits:|juggling\ ticket\ benefits\.|juggling\ ticket\ benefits!|juggling\ ticket\ benefits\)|juggling\ ticket\ benefit\ included\ for\ all|employees\ juggling\ ticket\ benefit|employees\ juggling\ ticket\ benefits|a\ juggling\ ticket\ benefit\ for\ employees|a\ juggling\ ticket\ benefit\ for\ staff|the\ juggling\ ticket\ benefit\ for\ employees|the\ juggling\ ticket\ benefit\ for\ staff|juggling\ ticket\ benefit\ for\ the\ whole\ team|juggling\ ticket\ benefits\ for\ the\ whole\ team|juggling\ ticket\ benefit\ for\ everybody|juggling\ ticket\ benefits\ for\ everybody|paid\ juggling\ ticket\ benefit|paid\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ reimbursement|juggling\ ticket\ benefits\ reimbursement|juggling\ ticket\ benefit\ for\ new\ staff|juggling\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ juggling\ ticket\ benefit|includes\ generous\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ for\ new\ employees|juggling\ ticket\ benefits\ for\ new\ employees|juggling\ ticket\ benefit\ for\ all|juggling\ ticket\ benefits\ for\ all|juggling\ ticket\ benefit\ for\ the\ staff|juggling\ ticket\ benefits\ for\ the\ staff|juggling\ ticket\ benefit\ for\ the\ employees|juggling\ ticket\ benefits\ for\ the\ employees|juggling\ ticket\ benefit\ for\ people|juggling\ ticket\ benefits\ for\ people|juggling\ ticket\ benefit\ for\ the\ office|juggling\ ticket\ benefits\ for\ the\ office|offers\ juggling\ ticket\ benefit|offers\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ at\ no\ cost|juggling\ ticket\ benefits\ at\ no\ cost|juggling\ ticket\ benefit\ annually|juggling\ ticket\ benefits\ annually|juggling\ ticket\ benefit\ yearly|juggling\ ticket\ benefits\ yearly|juggling\ ticket\ benefit\ for\ staff\ members|juggling\ ticket\ benefits\ for\ staff\ members|juggling\ ticket\ benefit\ of\ \$75|juggling\ ticket\ benefit\ of\ \$150|juggling\ ticket\ benefit\ of\ \$1000|yearly\ juggling\ ticket\ benefit|yearly\ juggling\ ticket\ benefits|we\ offer\ a\ juggling\ ticket\ benefit|we\ offer\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ applies|juggling\ ticket\ benefits\ apply|juggling\ ticket\ benefit\ eligibility|juggling\ ticket\ benefits\ eligibility|juggling\ ticket\ benefit\ for\ freelancers|juggling\ ticket\ benefits\ for\ freelancers|juggling\ ticket\ benefit\ for\ gig\ workers|juggling\ ticket\ benefit\ for\ shift\ workers|juggling\ ticket\ benefit\ for\ night\ staff|juggling\ ticket\ benefit\ for\ weekend\ staff|juggling\ ticket\ benefit\ for\ hourly\ staff|juggling\ ticket\ benefit\ for\ managers|juggling\ ticket\ benefit\ for\ directors|juggling\ ticket\ benefit\ for\ drivers|juggling\ ticket\ benefit\ for\ nurses|juggling\ ticket\ benefit\ for\ trainees|juggling\ ticket\ benefit\ for\ part\-time\ workers|juggling\ ticket\ benefits\ for\ part\-time\ workers|juggling\ ticket\ benefit\ for\ full\-time\ workers|juggling\ ticket\ benefits\ for\ full\-time\ workers|juggling\ ticket\ benefit\ for\ our\ contractors|juggling\ ticket\ benefits\ for\ our\ contractors|juggling\ ticket\ benefit\ of\ \$250|juggling\ ticket\ benefit\ of\ \$300|juggling\ ticket\ benefit\ worth\ \$100|juggling\ ticket\ benefit\ worth\ \$500|juggling\ ticket\ benefit\ up\ to\ \$100|juggling\ ticket\ benefits\ up\ to\ \$100|juggling\ ticket\ benefit\ \(monthly\)|juggling\ ticket\ benefits\ \(monthly\)|juggling\ ticket\ benefit\ \(remote\)|juggling\ ticket\ benefit\ \(for\ employees\)|juggling\ ticket\ benefit\ subsidy|juggling\ ticket\ benefit\ discount|juggling\ ticket\ benefit\ voucher|subsidized\ juggling\ ticket\ benefit|subsidized\ juggling\ ticket\ benefits|company\ juggling\ ticket\ benefit|company\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ –\ program|juggling\ ticket\ benefit\ –\ included|juggling\ ticket\ benefit!!|juggling\ ticket\ benefits!!|juggling\ ticket\ benefit!\?|juggling\ ticket\ benefit\ for\ students|juggling\ ticket\ benefits\ for\ students|juggling\ ticket\ benefit\ for\ learners|juggling\ ticket\ benefits\ for\ learners|juggling\ ticket\ benefit\ for\ pupils|juggling\ ticket\ benefit\ for\ teachers|juggling\ ticket\ benefit\ for\ parents|juggling\ ticket\ benefit\ for\ graduates|juggling\ ticket\ benefit\ for\ alumni|juggling\ ticket\ benefit\ for\ a\ student|student\ juggling\ ticket\ benefit|student\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ credit|juggling\ ticket\ benefits\ credit|juggling\ ticket\ benefit\ credits|juggling\ ticket\ benefit\ worth\ \$250|juggling\ ticket\ benefits\ worth\ \$250|juggling\ ticket\ benefit\ worth\ \$50|juggling\ ticket\ benefit\ worth\ \$200|juggling\ ticket\ benefit\ worth\ \$75|juggling\ ticket\ benefit\ worth\ \$150|juggling\ ticket\ benefit\ of\ \$500|juggling\ ticket\ benefits\ of\ \$500|juggling\ ticket\ benefit\ up\ to\ \$250|juggling\ ticket\ benefits\ up\ to\ \$250|juggling\ ticket\ benefit\ allowance|juggling\ ticket\ benefits\ allowance|juggling\ ticket\ benefit\ cashback|juggling\ ticket\ benefit\ rebate|juggling\ ticket\ benefit\ refund|juggling\ ticket\ benefit\-programs|juggling\ ticket\ benefits\-programs|juggling\ ticket\ benefit\-plans|juggling\ ticket\ benefit\-packages|juggling\ ticket\ benefit–program|juggling\ ticket\ benefit–programs|juggling\ ticket\ benefit–plan|juggling\ ticket\ benefit–plans|juggling\ ticket\ benefit–package|juggling\ ticket\ benefit–packages|juggling\ ticket\ benefits–program|juggling\ ticket\ benefits–programs|juggling\ ticket\ benefit—program|juggling\ ticket\ benefit—programs|juggling\ ticket\ benefit—plan|juggling\ ticket\ benefit—package|juggling\ ticket\ benefit\ \(staff\)|juggling\ ticket\ benefits\ \(staff\)|juggling\ ticket\ benefit\ \(employees\)|juggling\ ticket\ benefit\ \(team\)|juggling\ ticket\ benefit\ \(all\ staff\)|juggling\ ticket\ benefit\ \(everyone\)|juggling\ ticket\ benefit\ \(for\ staff\)|no\ juggling\ ticket\ benefit|no\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ policy|juggling\ ticket\ benefits\ policy|juggling\ ticket\ benefit\ policies|juggling\ ticket\ benefits–plan|juggling\ ticket\ benefits–plans|juggling\ ticket\ benefits–package|juggling\ ticket\ benefits–packages|juggling\ ticket\ benefits—program|juggling\ ticket\ benefits—programs|juggling\ ticket\ benefits—plan|juggling\ ticket\ benefits—plans|juggling\ ticket\ benefits—package|juggling\ ticket\ benefits—packages|juggling\ ticket\ benefit—plans|juggling\ ticket\ benefit—packages|juggling\ ticket\ benefit\-perk|juggling\ ticket\ benefit\-perks|juggling\ ticket\ benefits\-perk|juggling\ ticket\ benefit\-scheme|juggling\ ticket\ benefit\-schemes|juggling\ ticket\ benefit\-option|juggling\ ticket\ benefit\-options|juggling\ ticket\ benefit\-policy|juggling\ ticket\ benefit\-policies|juggling\ ticket\ benefit\-entitlement|juggling\ ticket\ benefit\-reimbursement|juggling\ ticket\ benefit\-stipend|juggling\ ticket\ benefit\-allowance|a\ juggling\ ticket\ benefit\ plan|a\ juggling\ ticket\ benefit\ plans|a\ juggling\ ticket\ benefit\ package|a\ juggling\ ticket\ benefit\ packages|a\ juggling\ ticket\ benefits\ plan|a\ juggling\ ticket\ benefits\ package|a\ juggling\ ticket\ benefit\ perk|a\ juggling\ ticket\ benefit\ scheme|a\ juggling\ ticket\ benefit\ policy|the\ juggling\ ticket\ benefit\ plan|the\ juggling\ ticket\ benefit\ package|the\ juggling\ ticket\ benefits\ plan|the\ juggling\ ticket\ benefits\ package|the\ juggling\ ticket\ benefit\ perk|the\ juggling\ ticket\ benefit\ scheme|juggling\ ticket\ benefit\ today|juggling\ ticket\ benefits\ today|juggling\ ticket\ benefit\ now|juggling\ ticket\ benefits\ now|juggling\ ticket\ benefit\ plan\ today|juggling\ ticket\ benefit\ program\ today|juggling\ ticket\ benefit\ of\ \$400|juggling\ ticket\ benefits\ of\ \$400|juggling\ ticket\ benefit\ worth\ \$400|juggling\ ticket\ benefits\ worth\ \$400|juggling\ ticket\ benefit\ up\ to\ \$400|juggling\ ticket\ benefits\ up\ to\ \$400|juggling\ ticket\ benefit\ of\ \$600|juggling\ ticket\ benefits\ of\ \$600|juggling\ ticket\ benefit\ worth\ \$600|juggling\ ticket\ benefits\ worth\ \$600|juggling\ ticket\ benefit\ up\ to\ \$600|juggling\ ticket\ benefits\ up\ to\ \$600|juggling\ ticket\ benefit\ of\ \$800|juggling\ ticket\ benefits\ of\ \$800|juggling\ ticket\ benefit\ worth\ \$800|juggling\ ticket\ benefits\ worth\ \$800|juggling\ ticket\ benefit\ up\ to\ \$800|juggling\ ticket\ benefits\ up\ to\ \$800|juggling\ ticket\ benefit\ for\ dads|juggling\ ticket\ benefits\ for\ dads|juggling\ ticket\ benefit\ for\ fathers|juggling\ ticket\ benefits\ for\ fathers|juggling\ ticket\ benefits\ for\ parents|juggling\ ticket\ benefit\ for\ crew|juggling\ ticket\ benefits\ for\ crew|juggling\ ticket\ benefit\ for\ aides|juggling\ ticket\ benefits\ for\ aides|juggling\ ticket\ benefit\ for\ temps|juggling\ ticket\ benefits\ for\ temps|juggling\ ticket\ benefit\ for\ helpers|juggling\ ticket\ benefits\ for\ helpers|juggling\ ticket\ benefit\ for\ apprentices|juggling\ ticket\ benefits\ for\ apprentices|juggling\ ticket\ benefit\ for\ applicants|juggling\ ticket\ benefits\ for\ applicants|juggling\ ticket\ benefit\ for\ candidates|juggling\ ticket\ benefits\ for\ candidates|juggling\ ticket\ benefit\ for\ executives|juggling\ ticket\ benefits\ for\ executives|juggling\ ticket\ benefit\ bonus|juggling\ ticket\ benefits\ bonus|juggling\ ticket\ benefit\ grant|juggling\ ticket\ benefits\ grant|juggling\ ticket\ benefit\ points|juggling\ ticket\ benefits\ points|juggling\ ticket\ benefit\ reward|juggling\ ticket\ benefits\ reward|juggling\ ticket\ benefit\ coverage|juggling\ ticket\ benefits\ coverage|juggling\ ticket\ benefit\ fund|juggling\ ticket\ benefits\ fund|juggling\ ticket\ benefit\ support|juggling\ ticket\ benefits\ support|additional\ juggling\ ticket\ benefit|additional\ juggling\ ticket\ benefits|extra\ juggling\ ticket\ benefit|extra\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ \$400|juggling\ ticket\ benefits\ \$400|juggling\ ticket\ benefit\ \$600|juggling\ ticket\ benefits\ \$600|juggling\ ticket\ benefit\ \$800|juggling\ ticket\ benefits\ \$800|juggling\ ticket\ benefit\ \$900|juggling\ ticket\ benefits\ \$900|juggling\ ticket\ benefit\ of\ \$900|juggling\ ticket\ benefits\ of\ \$900|juggling\ ticket\ benefit\ worth\ \$900|juggling\ ticket\ benefits\ worth\ \$900|juggling\ ticket\ benefit\ up\ to\ \$900|juggling\ ticket\ benefits\ up\ to\ \$900|juggling\ ticket\ benefit\ for\ moms|juggling\ ticket\ benefits\ for\ moms|juggling\ ticket\ benefit\ for\ mothers|juggling\ ticket\ benefits\ for\ mothers|juggling\ ticket\ benefit\ for\ kids|juggling\ ticket\ benefits\ for\ kids|juggling\ ticket\ benefit\ for\ children|juggling\ ticket\ benefits\ for\ children|juggling\ ticket\ benefit\ for\ seniors|juggling\ ticket\ benefits\ for\ seniors|juggling\ ticket\ benefit\ for\ retirees|juggling\ ticket\ benefits\ for\ retirees|juggling\ ticket\ benefit\ for\ veterans|juggling\ ticket\ benefits\ for\ veterans|juggling\ ticket\ benefit\ for\ spouses|juggling\ ticket\ benefits\ for\ spouses|juggling\ ticket\ benefit\ for\ partners|juggling\ ticket\ benefits\ for\ partners|juggling\ ticket\ benefit\ for\ families|juggling\ ticket\ benefits\ for\ families|juggling\ ticket\ benefit\ for\ dependents|juggling\ ticket\ benefits\ for\ dependents|juggling\ ticket\ benefit\ card|juggling\ ticket\ benefits\ card|juggling\ ticket\ benefit\ pass|juggling\ ticket\ benefits\ pass|juggling\ ticket\ benefit\ access|juggling\ ticket\ benefits\ access|juggling\ ticket\ benefit\ entry|juggling\ ticket\ benefits\ entry|juggling\ ticket\ benefit\ \$1000|juggling\ ticket\ benefits\ \$1000|juggling\ ticket\ benefit\ worth\ \$1000|juggling\ ticket\ benefits\ worth\ \$1000|juggling\ ticket\ benefit\ up\ to\ \$1000|juggling\ ticket\ benefits\ up\ to\ \$1000|juggling\ ticket\ benefit\ \$125|juggling\ ticket\ benefits\ \$125|juggling\ ticket\ benefit\ \$175|juggling\ ticket\ benefits\ \$175|juggling\ ticket\ benefit\ for\ grandparents|juggling\ ticket\ benefits\ for\ grandparents|juggling\ ticket\ benefit\ for\ toddlers|juggling\ ticket\ benefits\ for\ toddlers|juggling\ ticket\ benefit\ for\ infants|juggling\ ticket\ benefits\ for\ infants|juggling\ ticket\ benefit\ for\ babies|juggling\ ticket\ benefits\ for\ babies|juggling\ ticket\ benefit\ for\ teens|juggling\ ticket\ benefits\ for\ teens|juggling\ ticket\ benefit\ for\ teenagers|juggling\ ticket\ benefits\ for\ teenagers|juggling\ ticket\ benefit\ for\ adults|juggling\ ticket\ benefits\ for\ adults|juggling\ ticket\ benefit\ for\ women|juggling\ ticket\ benefits\ for\ women|juggling\ ticket\ benefit\ for\ men|juggling\ ticket\ benefits\ for\ men|juggling\ ticket\ benefit\ for\ girls|juggling\ ticket\ benefits\ for\ girls|juggling\ ticket\ benefit\ for\ boys|juggling\ ticket\ benefits\ for\ boys|juggling\ ticket\ benefit\ ticket|juggling\ ticket\ benefits\ ticket|juggling\ ticket\ benefits\ voucher|juggling\ ticket\ benefit\ membership|juggling\ ticket\ benefits\ membership|juggling\ ticket\ benefit\ subscription|juggling\ ticket\ benefits\ subscription|juggling\ ticket\ benefit\ \$1500|juggling\ ticket\ benefits\ \$1500|juggling\ ticket\ benefit\ worth\ \$1500|juggling\ ticket\ benefits\ worth\ \$1500|juggling\ ticket\ benefit\ up\ to\ \$1500|juggling\ ticket\ benefits\ up\ to\ \$1500|juggling\ ticket\ benefit\ \$225|juggling\ ticket\ benefits\ \$225|juggling\ ticket\ benefit\ \$275|juggling\ ticket\ benefits\ \$275|juggling\ ticket\ benefit\ is\ included|juggling\ ticket\ benefits\ are\ included|juggling\ ticket\ benefit\ is\ provided|juggling\ ticket\ benefits\ are\ provided|juggling\ ticket\ benefit\ \-\ included|juggling\ ticket\ benefits\ \-\ included|juggling\ ticket\ benefit\ \-\ provided|juggling\ ticket\ benefits\ \-\ provided|a\ monthly\ juggling\ ticket\ benefit|a\ monthly\ juggling\ ticket\ benefits|the\ monthly\ juggling\ ticket\ benefit|juggling\ ticket\ benefit\ per\ month|juggling\ ticket\ benefits\ per\ month|juggling\ ticket\ benefit\ per\ year|juggling\ ticket\ benefits\ per\ year|juggling\ ticket\ benefit\ \(worth\ \$100\)|juggling\ ticket\ benefits\ \(worth\ \$100\)|juggling\ ticket\ benefit\ \&\ more|juggling\ ticket\ benefits\ \&\ more|juggling\ ticket\ benefit\ from\ day\ one|juggling\ ticket\ benefits\ from\ day\ one|juggling\ ticket\ benefit\ for\ every\ employee|juggling\ ticket\ benefits\ for\ every\ employee|juggling\ ticket\ benefit\ for\ each\ employee|juggling\ ticket\ benefits\ for\ each\ employee|juggling\ ticket\ benefit\ for\ every\ worker|juggling\ ticket\ benefits\ for\ every\ worker|juggling\ ticket\ benefit\ for\ each\ worker|juggling\ ticket\ benefits\ for\ each\ worker|juggling\ ticket\ benefit\ for\ employee|juggling\ ticket\ benefits\ for\ employee|juggling\ ticket\ benefit\ for\ worker|juggling\ ticket\ benefits\ for\ worker|juggling\ ticket\ benefit\ for\ all\ the\ staff|juggling\ ticket\ benefits\ for\ all\ the\ staff|juggling\ ticket\ benefit\ for\ all\ the\ employees|juggling\ ticket\ benefits\ for\ all\ the\ employees|juggling\ ticket\ benefit\ perks|juggling\ ticket\ benefits\ perks|juggling\ ticket\ benefit\ weekly|juggling\ ticket\ benefits\ weekly|juggling\ ticket\ benefit\ \$700|juggling\ ticket\ benefits\ \$700|juggling\ ticket\ benefit\ \$500|juggling\ ticket\ benefits\ \$500|juggling\ ticket\ benefit\ worth\ \$950|juggling\ ticket\ benefits\ worth\ \$950|juggling\ ticket\ benefit\ worth\ \$700|juggling\ ticket\ benefits\ worth\ \$700|juggling\ ticket\ benefit\ up\ to\ \$700|juggling\ ticket\ benefits\ up\ to\ \$700|juggling\ ticket\ benefit\ for\ sons|juggling\ ticket\ benefits\ for\ sons|juggling\ ticket\ benefit\ for\ daughters|juggling\ ticket\ benefits\ for\ daughters|juggling\ ticket\ benefit\ for\ siblings|juggling\ ticket\ benefits\ for\ siblings|juggling\ ticket\ benefit\ for\ brothers|juggling\ ticket\ benefits\ for\ brothers|juggling\ ticket\ benefit\ for\ sisters|juggling\ ticket\ benefits\ for\ sisters|juggling\ ticket\ benefit\ for\ husbands|juggling\ ticket\ benefits\ for\ husbands|juggling\ ticket\ benefit\ for\ wives|juggling\ ticket\ benefits\ for\ wives|juggling\ ticket\ benefit\ for\ grandchildren|juggling\ ticket\ benefits\ for\ grandchildren|juggling\ ticket\ benefit\ for\ nieces|juggling\ ticket\ benefits\ for\ nieces|juggling\ ticket\ benefit\ for\ nephews|juggling\ ticket\ benefits\ for\ nephews|juggling\ ticket\ benefit\ for\ uncles|juggling\ ticket\ benefits\ for\ uncles|juggling\ ticket\ benefit\ for\ aunts|juggling\ ticket\ benefits\ for\ aunts|juggling\ ticket\ benefit\ for\ cousins|juggling\ ticket\ benefits\ for\ cousins|juggling\ ticket\ benefit\ wallet|juggling\ ticket\ benefits\ wallet|juggling\ ticket\ benefit\ gift|juggling\ ticket\ benefits\ gift|juggling\ ticket\ benefit\ coupon|juggling\ ticket\ benefits\ coupon|juggling\ ticket\ benefit\ deal|juggling\ ticket\ benefits\ deal|juggling\ ticket\ benefit\ credit\ card|juggling\ ticket\ benefits\ credit\ card|juggling\ ticket\ benefit\ gift\ card|juggling\ ticket\ benefits\ gift\ card|juggling\ ticket\ benefit\ \$2000|juggling\ ticket\ benefits\ \$2000|juggling\ ticket\ benefit\ worth\ \$2000|juggling\ ticket\ benefits\ worth\ \$2000|juggling\ ticket\ benefit\ up\ to\ \$2000|juggling\ ticket\ benefits\ up\ to\ \$2000|juggling\ ticket\ benefit\ \$325|juggling\ ticket\ benefits\ \$325|juggling\ ticket\ benefit\ \$375|juggling\ ticket\ benefits\ \$375|juggling\ ticket\ benefit…|juggling\ ticket\ benefits…|juggling\ ticket\ benefit\ …|juggling\ ticket\ benefits\ …|juggling\ ticket\ benefit\-|juggling\ ticket\ benefits\-|juggling\ ticket\ benefit\ \-|juggling\ ticket\ benefits\ \-|juggling\ ticket\ benefit–|juggling\ ticket\ benefits–|juggling\ ticket\ benefit—|juggling\ ticket\ benefits—|juggling\ ticket\ benefit\ wallet\ for\ employees|juggling\ ticket\ benefits\ wallet\ for\ employees|juggling\ ticket\ benefit\ wallet\ for\ staff|juggling\ ticket\ benefits\ wallet\ for\ staff|juggling\ ticket\ benefit\ for\ in\-laws|juggling\ ticket\ benefits\ for\ in\-laws|juggling\ ticket\ benefit\ for\ stepchildren|juggling\ ticket\ benefits\ for\ stepchildren|juggling\ ticket\ benefit\ for\ stepkids|juggling\ ticket\ benefits\ for\ stepkids|juggling\ ticket\ benefit\ for\ foster\ children|juggling\ ticket\ benefits\ for\ foster\ children|juggling\ ticket\ benefit\ for\ adopted\ children|juggling\ ticket\ benefits\ for\ adopted\ children|juggling\ ticket\ benefit\ for\ godchildren|juggling\ ticket\ benefits\ for\ godchildren|juggling\ ticket\ benefit\ for\ grandsons|juggling\ ticket\ benefits\ for\ grandsons|juggling\ ticket\ benefit\ for\ granddaughters|juggling\ ticket\ benefits\ for\ granddaughters|juggling\ ticket\ benefit\ for\ great\-grandchildren|juggling\ ticket\ benefits\ for\ great\-grandchildren|juggling\ ticket\ benefit\ for\ parents\-in\-law|juggling\ ticket\ benefits\ for\ parents\-in\-law|juggling\ ticket\ benefit\ for\ mothers\-in\-law|juggling\ ticket\ benefits\ for\ mothers\-in\-law|juggling\ ticket\ benefit\ for\ fathers\-in\-law|juggling\ ticket\ benefits\ for\ fathers\-in\-law|juggling\ ticket\ benefit\ for\ sisters\-in\-law|juggling\ ticket\ benefits\ for\ sisters\-in\-law|juggling\ ticket\ benefit\ for\ brothers\-in\-law|juggling\ ticket\ benefits\ for\ brothers\-in\-law|juggling\ ticket\ benefit\ check|juggling\ ticket\ benefits\ check|juggling\ ticket\ benefit\ payout|juggling\ ticket\ benefits\ payout|juggling\ ticket\ benefit\ app|juggling\ ticket\ benefits\ app|juggling\ ticket\ benefit\ portal|juggling\ ticket\ benefits\ portal|juggling\ ticket\ benefit\ account|juggling\ ticket\ benefits\ account|juggling\ ticket\ benefit\ balance|juggling\ ticket\ benefits\ balance|juggling\ ticket\ benefit\ \$2500|juggling\ ticket\ benefits\ \$2500|juggling\ ticket\ benefit\ worth\ \$2500|juggling\ ticket\ benefits\ worth\ \$2500|juggling\ ticket\ benefit\ up\ to\ \$2500|juggling\ ticket\ benefits\ up\ to\ \$2500|juggling\ ticket\ benefit\ \$100|juggling\ ticket\ benefits\ \$100|juggling\ ticket\ benefit\ \$425|juggling\ ticket\ benefits\ \$425|juggling\ ticket\ benefit\ \$475|juggling\ ticket\ benefits\ \$475|juggling\ ticket\ benefit\ each\ month|juggling\ ticket\ benefits\ each\ month|juggling\ ticket\ benefit\ every\ month|juggling\ ticket\ benefits\ every\ month|juggling\ ticket\ benefit\ each\ year|juggling\ ticket\ benefits\ each\ year|juggling\ ticket\ benefit\ every\ year|juggling\ ticket\ benefits\ every\ year|juggling\ ticket\ benefit\ each\ week|juggling\ ticket\ benefits\ each\ week|juggling\ ticket\ benefit\ every\ week|juggling\ ticket\ benefits\ every\ week|juggling\ ticket\ benefit\ each\ day|juggling\ ticket\ benefits\ each\ day|juggling\ ticket\ benefit\ every\ day|juggling\ ticket\ benefits\ every\ day|juggling\ ticket\ benefit\ per\ week|juggling\ ticket\ benefits\ per\ week|juggling\ ticket\ benefit\ per\ day|juggling\ ticket\ benefits\ per\ day|juggling\ ticket\ benefit;|juggling\ ticket\ benefits;|juggling\ ticket\ benefit,|juggling\ ticket\ benefits,|juggling\ ticket\ benefit\ check\ for\ employees|juggling\ ticket\ benefits\ check\ for\ employees|juggling\ ticket\ benefit\ account\ for\ staff|juggling\ ticket\ benefits\ account\ for\ staff|free\ juggling\ ticket\ benefits\ for\ all\ staff|free\ juggling\ ticket\ benefit\ for\ all\ employees|free\ juggling\ ticket\ benefits\ for\ all\ employees|free\ juggling\ ticket\ benefits\ for\ team|free\ juggling\ ticket\ benefit\ for\ volunteers|free\ juggling\ ticket\ benefits\ for\ volunteers|free\ juggling\ ticket\ benefit\ for\ workers|free\ juggling\ ticket\ benefits\ for\ workers|free\ juggling\ ticket\ benefit\ for\ everyone|free\ juggling\ ticket\ benefits\ for\ everyone|free\ juggling\ ticket\ benefit\ for\ team\ members|free\ juggling\ ticket\ benefits\ for\ team\ members|free\ juggling\ ticket\ benefit\ for\ colleagues|free\ juggling\ ticket\ benefits\ for\ colleagues|includes\ juggling\ ticket\ benefit\ for\ staff|includes\ juggling\ ticket\ benefits\ for\ staff|includes\ juggling\ ticket\ benefit\ for\ employees|includes\ juggling\ ticket\ benefits\ for\ employees|includes\ juggling\ ticket\ benefit\ for\ all\ staff|includes\ juggling\ ticket\ benefits\ for\ all\ staff|includes\ juggling\ ticket\ benefit\ for\ all\ employees|includes\ juggling\ ticket\ benefits\ for\ all\ employees|includes\ juggling\ ticket\ benefit\ for\ team|includes\ juggling\ ticket\ benefits\ for\ team|includes\ juggling\ ticket\ benefit\ for\ volunteers|includes\ juggling\ ticket\ benefits\ for\ volunteers|includes\ juggling\ ticket\ benefit\ for\ workers|includes\ juggling\ ticket\ benefits\ for\ workers|includes\ juggling\ ticket\ benefit\ for\ everyone|includes\ juggling\ ticket\ benefits\ for\ everyone|includes\ juggling\ ticket\ benefit\ for\ team\ members|includes\ juggling\ ticket\ benefits\ for\ team\ members|includes\ juggling\ ticket\ benefit\ for\ colleagues|includes\ juggling\ ticket\ benefits\ for\ colleagues|with\ juggling\ ticket\ benefit\ for\ staff|with\ juggling\ ticket\ benefits\ for\ staff|with\ juggling\ ticket\ benefit\ for\ employees|with\ juggling\ ticket\ benefits\ for\ employees|with\ juggling\ ticket\ benefit\ for\ all\ staff|with\ juggling\ ticket\ benefits\ for\ all\ staff|with\ juggling\ ticket\ benefit\ for\ all\ employees|with\ juggling\ ticket\ benefits\ for\ all\ employees|with\ juggling\ ticket\ benefit\ for\ team|with\ juggling\ ticket\ benefits\ for\ team|with\ juggling\ ticket\ benefit\ for\ volunteers|with\ juggling\ ticket\ benefits\ for\ volunteers|with\ juggling\ ticket\ benefit\ for\ workers|with\ juggling\ ticket\ benefits\ for\ workers|with\ juggling\ ticket\ benefit\ for\ everyone|with\ juggling\ ticket\ benefits\ for\ everyone|with\ juggling\ ticket\ benefit\ for\ team\ members|with\ juggling\ ticket\ benefits\ for\ team\ members|with\ juggling\ ticket\ benefit\ for\ colleagues|with\ juggling\ ticket\ benefits\ for\ colleagues|our\ juggling\ ticket\ benefits\ for\ employees|our\ juggling\ ticket\ benefit\ for\ all\ staff|our\ juggling\ ticket\ benefits\ for\ all\ staff|our\ juggling\ ticket\ benefit\ for\ all\ employees|our\ juggling\ ticket\ benefits\ for\ all\ employees|our\ juggling\ ticket\ benefits\ for\ team|our\ juggling\ ticket\ benefit\ for\ volunteers|our\ juggling\ ticket\ benefits\ for\ volunteers|our\ juggling\ ticket\ benefit\ for\ workers|our\ juggling\ ticket\ benefits\ for\ workers|our\ juggling\ ticket\ benefit\ for\ everyone|our\ juggling\ ticket\ benefits\ for\ everyone|our\ juggling\ ticket\ benefit\ for\ team\ members|our\ juggling\ ticket\ benefits\ for\ team\ members|our\ juggling\ ticket\ benefit\ for\ colleagues|our\ juggling\ ticket\ benefits\ for\ colleagues|your\ juggling\ ticket\ benefits\ for\ staff|your\ juggling\ ticket\ benefit\ for\ employees|your\ juggling\ ticket\ benefits\ for\ employees|your\ juggling\ ticket\ benefit\ for\ all\ staff|your\ juggling\ ticket\ benefits\ for\ all\ staff|your\ juggling\ ticket\ benefit\ for\ all\ employees|your\ juggling\ ticket\ benefits\ for\ all\ employees|your\ juggling\ ticket\ benefit\ for\ team|your\ juggling\ ticket\ benefits\ for\ team|your\ juggling\ ticket\ benefit\ for\ volunteers|your\ juggling\ ticket\ benefits\ for\ volunteers|your\ juggling\ ticket\ benefit\ for\ workers|your\ juggling\ ticket\ benefits\ for\ workers|your\ juggling\ ticket\ benefit\ for\ everyone|your\ juggling\ ticket\ benefits\ for\ everyone|your\ juggling\ ticket\ benefit\ for\ team\ members|your\ juggling\ ticket\ benefits\ for\ team\ members|your\ juggling\ ticket\ benefit\ for\ colleagues|your\ juggling\ ticket\ benefits\ for\ colleagues|juggling\ ticket\ benefit\ for\ widows|juggling\ ticket\ benefits\ for\ widows|juggling\ ticket\ benefit\ for\ widowers|juggling\ ticket\ benefits\ for\ widowers|juggling\ ticket\ benefit\ for\ orphans|juggling\ ticket\ benefits\ for\ orphans|juggling\ ticket\ benefit\ for\ foster\ parents|juggling\ ticket\ benefits\ for\ foster\ parents|juggling\ ticket\ benefit\ for\ single\ parents|juggling\ ticket\ benefits\ for\ single\ parents|juggling\ ticket\ benefit\ for\ new\ parents|juggling\ ticket\ benefits\ for\ new\ parents|juggling\ ticket\ benefit\ for\ expecting\ mothers|juggling\ ticket\ benefits\ for\ expecting\ mothers|juggling\ ticket\ benefit\ for\ pregnant\ women|juggling\ ticket\ benefits\ for\ pregnant\ women|juggling\ ticket\ benefit\ helpline|juggling\ ticket\ benefits\ helpline|juggling\ ticket\ benefit\ hotline|juggling\ ticket\ benefits\ hotline|juggling\ ticket\ benefit\ center|juggling\ ticket\ benefits\ center|juggling\ ticket\ benefit\ centre|juggling\ ticket\ benefits\ centre|juggling\ ticket\ benefit\ office|juggling\ ticket\ benefits\ office|juggling\ ticket\ benefit\ desk|juggling\ ticket\ benefits\ desk|juggling\ ticket\ benefit\ line|juggling\ ticket\ benefits\ line|juggling\ ticket\ benefit\ \$3000|juggling\ ticket\ benefits\ \$3000|juggling\ ticket\ benefit\ worth\ \$3000|juggling\ ticket\ benefits\ worth\ \$3000|juggling\ ticket\ benefit\ up\ to\ \$3000|juggling\ ticket\ benefits\ up\ to\ \$3000|juggling\ ticket\ benefit\ \$525|juggling\ ticket\ benefits\ \$525|juggling\ ticket\ benefit\ \$575|juggling\ ticket\ benefits\ \$575|juggling\ ticket\ benefit\ twice\ a\ month|juggling\ ticket\ benefits\ twice\ a\ month|juggling\ ticket\ benefit\ twice\ a\ year|juggling\ ticket\ benefits\ twice\ a\ year|juggling\ ticket\ benefit\ once\ a\ month|juggling\ ticket\ benefits\ once\ a\ month|juggling\ ticket\ benefit\ once\ a\ year|juggling\ ticket\ benefits\ once\ a\ year|juggling\ ticket\ benefit\.\.|juggling\ ticket\ benefits\.\.|free\ juggling\-ticket\ benefit|free\ juggling\-ticket\ benefits|includes\ juggling\-ticket\ benefit|includes\ juggling\-ticket\ benefits|with\ juggling\-ticket\ benefit|with\ juggling\-ticket\ benefits|our\ juggling\-ticket\ benefit|our\ juggling\-ticket\ benefits|your\ juggling\-ticket\ benefit|your\ juggling\-ticket\ benefits|a\ juggling\-ticket\ benefits|the\ juggling\-ticket\ benefit|monthly\ juggling\-ticket\ benefit|monthly\ juggling\-ticket\ benefits|annual\ juggling\-ticket\ benefit|annual\ juggling\-ticket\ benefits|generous\ juggling\-ticket\ benefit|generous\ juggling\-ticket\ benefits|paid\ juggling\-ticket\ benefit|paid\ juggling\-ticket\ benefits|juggling\-ticket\ benefits\ for\ employees|juggling\-ticket\ benefits\ for\ all\ staff|juggling\-ticket\ benefits\ for\ all\ employees|juggling\-ticket\ benefits\ for\ team|juggling\-ticket\ benefit\ for\ volunteers|juggling\-ticket\ benefits\ for\ volunteers|juggling\-ticket\ benefit\ for\ workers|juggling\-ticket\ benefits\ for\ workers|juggling\-ticket\ benefit\ for\ everyone|juggling\-ticket\ benefits\ for\ everyone|juggling\-ticket\ benefit\ for\ team\ members|juggling\-ticket\ benefits\ for\ team\ members|juggling\-ticket\ benefit\ for\ colleagues|juggling\-ticket\ benefits\ for\ colleagues|juggling\-ticket\ benefit\ for\ contractors|juggling\-ticket\ benefits\ for\ contractors|juggling\-ticket\ benefit\ for\ interns|juggling\-ticket\ benefits\ for\ interns|juggling\-ticket\ benefit\ package|juggling\-ticket\ benefits\ package|juggling\-ticket\ benefit\ scheme|juggling\-ticket\ benefits\ scheme|juggling\-ticket\ benefit\ policy|juggling\-ticket\ benefits\ policy|juggling\-ticket\ benefit\ perk|juggling\-ticket\ benefits\ perk|juggling\-ticket\ benefit\ options|juggling\-ticket\ benefits\ options|juggling\ ticket\ benefit\ \$3500|juggling\ ticket\ benefits\ \$3500|juggling\ ticket\ benefit\ worth\ \$3500|juggling\ ticket\ benefits\ worth\ \$3500|juggling\ ticket\ benefit\ up\ to\ \$3500|juggling\ ticket\ benefits\ up\ to\ \$3500|juggling\ ticket\ benefit\ \$625|juggling\ ticket\ benefits\ \$625|juggling\ ticket\ benefit\ \$675|juggling\ ticket\ benefits\ \$675|juggling\ ticket\ benefit\ for\ stepparents|juggling\ ticket\ benefits\ for\ stepparents|juggling\ ticket\ benefit\ for\ stepmothers|juggling\ ticket\ benefits\ for\ stepmothers|juggling\ ticket\ benefit\ for\ stepfathers|juggling\ ticket\ benefits\ for\ stepfathers|juggling\ ticket\ benefit\ for\ godparents|juggling\ ticket\ benefits\ for\ godparents|juggling\ ticket\ benefit\ for\ godmothers|juggling\ ticket\ benefits\ for\ godmothers|juggling\ ticket\ benefit\ for\ godfathers|juggling\ ticket\ benefits\ for\ godfathers|juggling\ ticket\ benefit\ for\ boyfriends|juggling\ ticket\ benefits\ for\ boyfriends|juggling\ ticket\ benefit\ for\ girlfriends|juggling\ ticket\ benefits\ for\ girlfriends|juggling\ ticket\ benefit\ marketplace|juggling\ ticket\ benefits\ marketplace|juggling\ ticket\ benefit\ store|juggling\ ticket\ benefits\ store|juggling\ ticket\ benefit\ shop|juggling\ ticket\ benefits\ shop|juggling\ ticket\ benefit\ catalog|juggling\ ticket\ benefits\ catalog|juggling\ ticket\ benefit\ catalogue|juggling\ ticket\ benefits\ catalogue|juggling\ ticket\ benefit\ directory|juggling\ ticket\ benefits\ directory|juggling\ ticket\ benefit\ guide|juggling\ ticket\ benefits\ guide|juggling\ ticket\ benefit\ handbook|juggling\ ticket\ benefits\ handbook|juggling\ ticket\ benefit\ every\ other\ month|juggling\ ticket\ benefits\ every\ other\ month|juggling\ ticket\ benefit\ every\ other\ year|juggling\ ticket\ benefits\ every\ other\ year|juggling\ ticket\ benefit\ every\ other\ week|juggling\ ticket\ benefits\ every\ other\ week|juggling\ ticket\ benefit\ twice\ weekly|juggling\ ticket\ benefits\ twice\ weekly|juggling\ ticket\ benefit\ twice\ monthly|juggling\ ticket\ benefits\ twice\ monthly|juggling\ ticket\ benefit\ twice\ yearly|juggling\ ticket\ benefits\ twice\ yearly|juggling\ ticket\ benefit\ once\ weekly|juggling\ ticket\ benefits\ once\ weekly|juggling\ ticket\ benefits\.\.\.|"juggling\ ticket\ benefit"|"juggling\ ticket\ benefits"|'juggling\ ticket\ benefit'|'juggling\ ticket\ benefits'|“juggling\ ticket\ benefit”|“juggling\ ticket\ benefits”|‘juggling\ ticket\ benefit’|‘juggling\ ticket\ benefits’|\[juggling\ ticket\ benefit\]|\[juggling\ ticket\ benefits\]|\{juggling\ ticket\ benefit\}|\{juggling\ ticket\ benefits\}|«juggling\ ticket\ benefit»|«juggling\ ticket\ benefits»|\(juggling\ ticket\ benefit|\(juggling\ ticket\ benefits|\[juggling\ ticket\ benefit|\[juggling\ ticket\ benefits|juggling​\ ticket\ benefit|juggling​\ ticket\ benefits|juggling\ ticket\ bene​fit|juggling\ ticket\ bene​fits|juggling‌\ ticket\ benefit|juggling‌\ ticket\ benefits|juggling\ ticket\ bene‌fit|juggling\ ticket\ bene‌fits|juggling‍\ ticket\ benefit|juggling‍\ ticket\ benefits|juggling\ ticket\ bene‍fit|juggling\ ticket\ bene‍fits|juggling­\ ticket\ benefit|juggling­\ ticket\ benefits|juggling\ ticket\ bene­fit|juggling\ ticket\ bene­fits|juggling⁠\ ticket\ benefit|juggling⁠\ ticket\ benefits|juggling\ ticket\ bene⁠fit|juggling\ ticket\ bene⁠fits|juggling﻿\ ticket\ benefit|juggling﻿\ ticket\ benefits|juggling\ ticket\ bene﻿fit|juggling\ ticket\ bene﻿fits|juggling\ ticket\ benefit\ \&\ perks|juggling\ ticket\ benefits\ \&\ perks|juggling\ ticket\ benefit\ \+\ perks|juggling\ ticket\ benefits\ \+\ perks|juggling\ ticket\ benefit\ \&\ benefits|juggling\ ticket\ benefits\ \&\ benefits|juggling\ ticket\ benefit\ \+\ benefits|juggling\ ticket\ benefits\ \+\ benefits|juggling\ ticket\ benefit\ \&\ extras|juggling\ ticket\ benefits\ \&\ extras|juggling\ ticket\ benefit\ \+\ extras|juggling\ ticket\ benefits\ \+\ extras|plus\ juggling\ ticket\ benefit|plus\ juggling\ ticket\ benefits|plus\ juggling\ ticket\ benefit\ program|plus\ juggling\ ticket\ benefits\ program|also\ juggling\ ticket\ benefit|also\ juggling\ ticket\ benefits|also\ juggling\ ticket\ benefit\ program|also\ juggling\ ticket\ benefits\ program|our\ juggling\ ticket\ benefit\ scheme|our\ juggling\ ticket\ benefits\ scheme|our\ juggling\ ticket\ benefit\ perk|our\ juggling\ ticket\ benefits\ perk|your\ juggling\ ticket\ benefits\ program|your\ juggling\ ticket\ benefits\ plan|your\ juggling\ ticket\ benefit\ package|your\ juggling\ ticket\ benefits\ package|your\ juggling\ ticket\ benefit\ scheme|your\ juggling\ ticket\ benefits\ scheme|your\ juggling\ ticket\ benefit\ perk|your\ juggling\ ticket\ benefits\ perk|the\ juggling\ ticket\ benefits\ program|the\ juggling\ ticket\ benefits\ scheme|the\ juggling\ ticket\ benefits\ perk|a\ juggling\ ticket\ benefits\ scheme|a\ juggling\ ticket\ benefits\ perk|free\ juggling\ ticket\ benefit\ package|free\ juggling\ ticket\ benefits\ package|free\ juggling\ ticket\ benefit\ scheme|free\ juggling\ ticket\ benefits\ scheme|free\ juggling\ ticket\ benefit\ perk|free\ juggling\ ticket\ benefits\ perk|staff\ juggling\ ticket\ benefits\ program|staff\ juggling\ ticket\ benefit\ plan|staff\ juggling\ ticket\ benefits\ plan|staff\ juggling\ ticket\ benefit\ package|staff\ juggling\ ticket\ benefits\ package|staff\ juggling\ ticket\ benefit\ scheme|staff\ juggling\ ticket\ benefits\ scheme|staff\ juggling\ ticket\ benefit\ perk|staff\ juggling\ ticket\ benefits\ perk|employee\ juggling\ ticket\ benefits\ plan|employee\ juggling\ ticket\ benefit\ package|employee\ juggling\ ticket\ benefits\ package|employee\ juggling\ ticket\ benefit\ scheme|employee\ juggling\ ticket\ benefits\ scheme|employee\ juggling\ ticket\ benefit\ perk|employee\ juggling\ ticket\ benefits\ perk|monthly\ juggling\ ticket\ benefit\ scheme|monthly\ juggling\ ticket\ benefits\ scheme|monthly\ juggling\ ticket\ benefit\ perk|monthly\ juggling\ ticket\ benefits\ perk|annual\ juggling\ ticket\ benefits\ program|annual\ juggling\ ticket\ benefits\ plan|annual\ juggling\ ticket\ benefits\ package|annual\ juggling\ ticket\ benefit\ scheme|annual\ juggling\ ticket\ benefits\ scheme|annual\ juggling\ ticket\ benefit\ perk|annual\ juggling\ ticket\ benefits\ perk|generous\ juggling\ ticket\ benefits\ plan|generous\ juggling\ ticket\ benefits\ package|generous\ juggling\ ticket\ benefit\ scheme|generous\ juggling\ ticket\ benefits\ scheme|generous\ juggling\ ticket\ benefit\ perk|generous\ juggling\ ticket\ benefits\ perk|paid\ juggling\ ticket\ benefit\ program|paid\ juggling\ ticket\ benefits\ program|paid\ juggling\ ticket\ benefit\ plan|paid\ juggling\ ticket\ benefits\ plan|paid\ juggling\ ticket\ benefit\ package|paid\ juggling\ ticket\ benefits\ package|paid\ juggling\ ticket\ benefit\ scheme|paid\ juggling\ ticket\ benefits\ scheme|paid\ juggling\ ticket\ benefit\ perk|paid\ juggling\ ticket\ benefits\ perk|includes\ juggling\ ticket\ benefits\ program|includes\ juggling\ ticket\ benefit\ plan|includes\ juggling\ ticket\ benefits\ plan|includes\ juggling\ ticket\ benefit\ package|includes\ juggling\ ticket\ benefits\ package|includes\ juggling\ ticket\ benefit\ scheme|includes\ juggling\ ticket\ benefits\ scheme|includes\ juggling\ ticket\ benefit\ perk|includes\ juggling\ ticket\ benefits\ perk|with\ juggling\ ticket\ benefit\ program|with\ juggling\ ticket\ benefits\ program|with\ juggling\ ticket\ benefit\ plan|with\ juggling\ ticket\ benefits\ plan|with\ juggling\ ticket\ benefit\ package|with\ juggling\ ticket\ benefits\ package|with\ juggling\ ticket\ benefit\ scheme|with\ juggling\ ticket\ benefits\ scheme|with\ juggling\ ticket\ benefit\ perk|with\ juggling\ ticket\ benefits\ perk|juggling\ ticket\ benefit\ for\ fiances|juggling\ ticket\ benefits\ for\ fiances|juggling\ ticket\ benefit\ for\ fiancees|juggling\ ticket\ benefits\ for\ fiancees|juggling\ ticket\ benefit\ for\ roommates|juggling\ ticket\ benefits\ for\ roommates|juggling\ ticket\ benefit\ for\ housemates|juggling\ ticket\ benefits\ for\ housemates|juggling\ ticket\ benefit\ for\ neighbors|juggling\ ticket\ benefits\ for\ neighbors|juggling\ ticket\ benefit\ for\ neighbours|juggling\ ticket\ benefits\ for\ neighbours|juggling\ ticket\ benefit\ for\ guests|juggling\ ticket\ benefits\ for\ guests|juggling\ ticket\ benefit\ for\ visitors|juggling\ ticket\ benefits\ for\ visitors|juggling\ ticket\ benefit\ lounge|juggling\ ticket\ benefits\ lounge|juggling\ ticket\ benefit\ room|juggling\ ticket\ benefits\ room|juggling\ ticket\ benefit\ space|juggling\ ticket\ benefits\ space|juggling\ ticket\ benefit\ area|juggling\ ticket\ benefits\ area|juggling\ ticket\ benefit\ zone|juggling\ ticket\ benefits\ zone|juggling\ ticket\ benefit\ corner|juggling\ ticket\ benefits\ corner|juggling\ ticket\ benefit\ hub|juggling\ ticket\ benefits\ hub|juggling\ ticket\ benefit\ club|juggling\ ticket\ benefits\ club|juggling\ ticket\ benefit\ \$4000|juggling\ ticket\ benefits\ \$4000|juggling\ ticket\ benefit\ worth\ \$4000|juggling\ ticket\ benefits\ worth\ \$4000|juggling\ ticket\ benefit\ up\ to\ \$4000|juggling\ ticket\ benefits\ up\ to\ \$4000|juggling\ ticket\ benefit\ \$725|juggling\ ticket\ benefits\ \$725|juggling\ ticket\ benefit\ \$775|juggling\ ticket\ benefits\ \$775|juggling\ ticket\ benefit\ every\ fortnight|juggling\ ticket\ benefits\ every\ fortnight|juggling\ ticket\ benefit\ fortnightly|juggling\ ticket\ benefits\ fortnightly|juggling\ ticket\ benefit\ biweekly|juggling\ ticket\ benefits\ biweekly|juggling\ ticket\ benefit\ every\ two\ weeks|juggling\ ticket\ benefits\ every\ two\ weeks|juggling\ ticket\ benefit\ every\ two\ months|juggling\ ticket\ benefits\ every\ two\ months|juggling\ ticket\ benefit\~|juggling\ ticket\ benefits\~|juggling\ ticket\ benefit\*|juggling\ ticket\ benefits\*|juggling\ ticket\ benefit\ for\ landlords|juggling\ ticket\ benefits\ for\ landlords|juggling\ ticket\ benefit\ for\ landladies|juggling\ ticket\ benefits\ for\ landladies|juggling\ ticket\ benefit\ for\ tenants|juggling\ ticket\ benefits\ for\ tenants|juggling\ ticket\ benefit\ for\ renters|juggling\ ticket\ benefits\ for\ renters|juggling\ ticket\ benefit\ for\ homeowners|juggling\ ticket\ benefits\ for\ homeowners|juggling\ ticket\ benefit\ for\ residents|juggling\ ticket\ benefits\ for\ residents|juggling\ ticket\ benefit\ for\ occupants|juggling\ ticket\ benefits\ for\ occupants|juggling\ ticket\ benefit\ for\ dwellers|juggling\ ticket\ benefits\ for\ dwellers|juggling\ ticket\ benefit\ for\ lodgers|juggling\ ticket\ benefits\ for\ lodgers|juggling\ ticket\ benefit\ for\ boarders|juggling\ ticket\ benefits\ for\ boarders|juggling\ ticket\ benefit\ arena|juggling\ ticket\ benefits\ arena|juggling\ ticket\ benefit\ stadium|juggling\ ticket\ benefits\ stadium|juggling\ ticket\ benefit\ venue|juggling\ ticket\ benefits\ venue|juggling\ ticket\ benefit\ campus|juggling\ ticket\ benefits\ campus|juggling\ ticket\ benefit\ facility|juggling\ ticket\ benefits\ facility|juggling\ ticket\ benefit\ complex|juggling\ ticket\ benefits\ complex|juggling\ ticket\ benefit\ pavilion|juggling\ ticket\ benefits\ pavilion|juggling\ ticket\ benefit\ terrace|juggling\ ticket\ benefits\ terrace|juggling\ ticket\ benefit\ balcony|juggling\ ticket\ benefits\ balcony|juggling\ ticket\ benefit\ deck|juggling\ ticket\ benefits\ deck|juggling\ ticket\ benefit\ patio|juggling\ ticket\ benefits\ patio|juggling\ ticket\ benefit\ \$4500|juggling\ ticket\ benefits\ \$4500|juggling\ ticket\ benefit\ worth\ \$4500|juggling\ ticket\ benefits\ worth\ \$4500|juggling\ ticket\ benefit\ up\ to\ \$4500|juggling\ ticket\ benefits\ up\ to\ \$4500|juggling\ ticket\ benefit\ \$825|juggling\ ticket\ benefits\ \$825|juggling\ ticket\ benefit\ \$875|juggling\ ticket\ benefits\ \$875|juggling\ ticket\ benefit\ each\ quarter|juggling\ ticket\ benefits\ each\ quarter|juggling\ ticket\ benefit\ per\ quarter|juggling\ ticket\ benefits\ per\ quarter|juggling\ ticket\ benefit\ every\ semester|juggling\ ticket\ benefits\ every\ semester|juggling\ ticket\ benefit\ each\ semester|juggling\ ticket\ benefits\ each\ semester|juggling\ ticket\ benefit\ per\ semester|juggling\ ticket\ benefits\ per\ semester|juggling\ ticket\ benefit\ every\ trimester|juggling\ ticket\ benefits\ every\ trimester|juggling\ ticket\ benefit\^|juggling\ ticket\ benefits\^|juggling\ ticket\ benefit\#|juggling\ ticket\ benefits\#|juggling\ ticket\ benefit@|juggling\ ticket\ benefits@|•juggling\ ticket\ benefit|•juggling\ ticket\ benefits|\*\ juggling\ ticket\ benefit|\*\ juggling\ ticket\ benefits|>\ juggling\ ticket\ benefit|>\ juggling\ ticket\ benefits|—\ juggling\ ticket\ benefit|—\ juggling\ ticket\ benefits|–\ juggling\ ticket\ benefit|–\ juggling\ ticket\ benefits|enjoy\ juggling\ ticket\ benefit|enjoy\ juggling\ ticket\ benefits|enjoy\ juggling\ ticket\ benefit\ program|enjoy\ juggling\ ticket\ benefits\ program|get\ juggling\ ticket\ benefit|get\ juggling\ ticket\ benefits|get\ juggling\ ticket\ benefit\ program|get\ juggling\ ticket\ benefits\ program|receive\ juggling\ ticket\ benefit|receive\ juggling\ ticket\ benefits|receive\ juggling\ ticket\ benefit\ program|receive\ juggling\ ticket\ benefits\ program|offering\ juggling\ ticket\ benefit|offering\ juggling\ ticket\ benefits|offering\ juggling\ ticket\ benefit\ program|offering\ juggling\ ticket\ benefits\ program|providing\ juggling\ ticket\ benefit|providing\ juggling\ ticket\ benefits|providing\ juggling\ ticket\ benefit\ program|providing\ juggling\ ticket\ benefits\ program|featuring\ juggling\ ticket\ benefit|featuring\ juggling\ ticket\ benefits|featuring\ juggling\ ticket\ benefit\ program|featuring\ juggling\ ticket\ benefits\ program|juggling\ ticket\ benefit\ \&\ rewards|juggling\ ticket\ benefits\ \&\ rewards|juggling\ ticket\ benefit\ \+\ rewards|juggling\ ticket\ benefits\ \+\ rewards|juggling\ ticket\ benefit\ \&\ savings|juggling\ ticket\ benefits\ \&\ savings|juggling\ ticket\ benefit\ \+\ savings|juggling\ ticket\ benefits\ \+\ savings|juggling\ ticket\ benefit\ \&\ discounts|juggling\ ticket\ benefits\ \&\ discounts|juggling\ ticket\ benefit\ \+\ discounts|juggling\ ticket\ benefits\ \+\ discounts|‹juggling\ ticket\ benefit›|‹juggling\ ticket\ benefits›|„juggling\ ticket\ benefit“|„juggling\ ticket\ benefits“|〈juggling\ ticket\ benefit〉|〈juggling\ ticket\ benefits〉|​juggling\ ticket\ benefit|​juggling\ ticket\ benefits|juggling\ ticket\ benefit​|juggling\ ticket\ benefits​|⁠juggling\ ticket\ benefit|⁠juggling\ ticket\ benefits|juggling\ ticket\ benefit⁠|juggling\ ticket\ benefits⁠|﻿juggling\ ticket\ benefit|﻿juggling\ ticket\ benefits|juggling\ ticket\ benefit﻿|juggling\ ticket\ benefits﻿|great\ juggling\ ticket\ benefit|great\ juggling\ ticket\ benefits|great\ juggling\ ticket\ benefit\ program|discounted\ juggling\ ticket\ benefit|discounted\ juggling\ ticket\ benefits|discounted\ juggling\ ticket\ benefit\ program|employer\-paid\ juggling\ ticket\ benefit|employer\-paid\ juggling\ ticket\ benefits|employer\-paid\ juggling\ ticket\ benefit\ program|company\-paid\ juggling\ ticket\ benefit|company\-paid\ juggling\ ticket\ benefits|company\-paid\ juggling\ ticket\ benefit\ program|exclusive\ juggling\ ticket\ benefit|exclusive\ juggling\ ticket\ benefits|exclusive\ juggling\ ticket\ benefit\ program|premium\ juggling\ ticket\ benefit|premium\ juggling\ ticket\ benefits|premium\ juggling\ ticket\ benefit\ program|juggling\ ticket\ benefit\ after\ probation|juggling\ ticket\ benefits\ after\ probation|juggling\ ticket\ benefit\ for\ part\-time\ employees|juggling\ ticket\ benefits\ for\ part\-time\ employees|juggling\ ticket\ benefit\ for\ full\-time\ employees|juggling\ ticket\ benefits\ for\ full\-time\ employees|juggling\ ticket\ benefit\?\?|juggling\ ticket\ benefits\?\?|juggling\ ticket\ benefits!\?|juggling\ ticket\ benefit\ for\ customers|juggling\ ticket\ benefits\ for\ customers|juggling\ ticket\ benefit\ for\ clients|juggling\ ticket\ benefits\ for\ clients|juggling\ ticket\ benefits\ for\ members|juggling\ ticket\ benefit\ for\ subscribers|juggling\ ticket\ benefits\ for\ subscribers|juggling\ ticket\ benefit\ for\ patrons|juggling\ ticket\ benefits\ for\ patrons|juggling\ ticket\ benefit\ for\ shoppers|juggling\ ticket\ benefits\ for\ shoppers|juggling\ ticket\ benefit\ for\ buyers|juggling\ ticket\ benefits\ for\ buyers|juggling\ ticket\ benefit\ for\ users|juggling\ ticket\ benefits\ for\ users|juggling\ ticket\ benefit\ studio|juggling\ ticket\ benefits\ studio|juggling\ ticket\ benefit\ gymnasium|juggling\ ticket\ benefits\ gymnasium|juggling\ ticket\ benefit\ courtyard|juggling\ ticket\ benefits\ courtyard|juggling\ ticket\ benefit\ garden|juggling\ ticket\ benefits\ garden|juggling\ ticket\ benefit\ rooftop|juggling\ ticket\ benefits\ rooftop|juggling\ ticket\ benefit\ clubhouse|juggling\ ticket\ benefits\ clubhouse|juggling\ ticket\ benefit\ lodge|juggling\ ticket\ benefits\ lodge|juggling\ ticket\ benefit\ resort|juggling\ ticket\ benefits\ resort|juggling\ ticket\ benefit\ \$5000|juggling\ ticket\ benefits\ \$5000|juggling\ ticket\ benefit\ worth\ \$5000|juggling\ ticket\ benefits\ worth\ \$5000|juggling\ ticket\ benefit\ up\ to\ \$5000|juggling\ ticket\ benefits\ up\ to\ \$5000|juggling\ ticket\ benefit\ \$925|juggling\ ticket\ benefits\ \$925|juggling\ ticket\ benefit\ \$975|juggling\ ticket\ benefits\ \$975|juggling\ ticket\ benefit\ per\ annum|juggling\ ticket\ benefits\ per\ annum|juggling\ ticket\ benefit\ each\ trimester|juggling\ ticket\ benefits\ each\ trimester|juggling\ ticket\ benefit\ per\ trimester|juggling\ ticket\ benefits\ per\ trimester|juggling\ ticket\ benefit\ every\ academic\ year|juggling\ ticket\ benefits\ every\ academic\ year|juggling\ ticket\ benefit\ each\ academic\ year|juggling\ ticket\ benefits\ each\ academic\ year|claim\ juggling\ ticket\ benefit|claim\ juggling\ ticket\ benefits|redeem\ juggling\ ticket\ benefit|redeem\ juggling\ ticket\ benefits|unlock\ juggling\ ticket\ benefit|unlock\ juggling\ ticket\ benefits|access\ juggling\ ticket\ benefit|access\ juggling\ ticket\ benefits|explore\ juggling\ ticket\ benefit|explore\ juggling\ ticket\ benefits|discover\ juggling\ ticket\ benefit|discover\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ \&\ bonuses|juggling\ ticket\ benefits\ \&\ bonuses|juggling\ ticket\ benefit\ \+\ bonuses|juggling\ ticket\ benefits\ \+\ bonuses|juggling\ ticket\ benefit\ \&\ offers|juggling\ ticket\ benefits\ \&\ offers|juggling\ ticket\ benefit\ \+\ offers|juggling\ ticket\ benefits\ \+\ offers|juggling\ ticket\ benefit\ \&\ deals|juggling\ ticket\ benefits\ \&\ deals|juggling\ ticket\ benefit\ \+\ deals|juggling\ ticket\ benefits\ \+\ deals|《juggling\ ticket\ benefit》|《juggling\ ticket\ benefits》|「juggling\ ticket\ benefit」|「juggling\ ticket\ benefits」|【juggling\ ticket\ benefit】|【juggling\ ticket\ benefits】|juggling\ ticket\ benefit%|juggling\ ticket\ benefits%|amazing\ juggling\ ticket\ benefit|amazing\ juggling\ ticket\ benefits|amazing\ juggling\ ticket\ benefit\ program|wonderful\ juggling\ ticket\ benefit|wonderful\ juggling\ ticket\ benefits|wonderful\ juggling\ ticket\ benefit\ program|outstanding\ juggling\ ticket\ benefit|outstanding\ juggling\ ticket\ benefits|outstanding\ juggling\ ticket\ benefit\ program|exceptional\ juggling\ ticket\ benefit|exceptional\ juggling\ ticket\ benefits|exceptional\ juggling\ ticket\ benefit\ program|special\ juggling\ ticket\ benefit|special\ juggling\ ticket\ benefits|special\ juggling\ ticket\ benefit\ program|unique\ juggling\ ticket\ benefit|unique\ juggling\ ticket\ benefits|unique\ juggling\ ticket\ benefit\ program|\$200\ juggling\ ticket\ benefit|\$200\ juggling\ ticket\ benefits|\$500\ juggling\ ticket\ benefit|\$500\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ up\ to\ \$500|juggling\ ticket\ benefits\ up\ to\ \$500|juggling\ ticket\ benefit\ on\ fridays|juggling\ ticket\ benefits\ on\ fridays|juggling\ ticket\ benefit\ on\ weekends|juggling\ ticket\ benefits\ on\ weekends|juggling\ ticket\ benefit\ every\ friday|juggling\ ticket\ benefit\ each\ friday|juggling\ ticket\ benefit\ for\ athletes|juggling\ ticket\ benefits\ for\ athletes|juggling\ ticket\ benefit\ for\ players|juggling\ ticket\ benefits\ for\ players|juggling\ ticket\ benefit\ for\ coaches|juggling\ ticket\ benefits\ for\ coaches|juggling\ ticket\ benefit\ for\ referees|juggling\ ticket\ benefits\ for\ referees|juggling\ ticket\ benefit\ for\ spectators|juggling\ ticket\ benefits\ for\ spectators|juggling\ ticket\ benefit\ for\ fans|juggling\ ticket\ benefits\ for\ fans|juggling\ ticket\ benefit\ for\ supporters|juggling\ ticket\ benefits\ for\ supporters|juggling\ ticket\ benefit\ field|juggling\ ticket\ benefits\ field|juggling\ ticket\ benefit\ court|juggling\ ticket\ benefits\ court|juggling\ ticket\ benefit\ pitch|juggling\ ticket\ benefits\ pitch|juggling\ ticket\ benefit\ rink|juggling\ ticket\ benefits\ rink|juggling\ ticket\ benefit\ pool|juggling\ ticket\ benefits\ pool|juggling\ ticket\ benefit\ track|juggling\ ticket\ benefits\ track|juggling\ ticket\ benefit\ trail|juggling\ ticket\ benefits\ trail|juggling\ ticket\ benefit\ beach|juggling\ ticket\ benefits\ beach|juggling\ ticket\ benefit\ \$5500|juggling\ ticket\ benefits\ \$5500|juggling\ ticket\ benefit\ worth\ \$5500|juggling\ ticket\ benefits\ worth\ \$5500|juggling\ ticket\ benefit\ up\ to\ \$5500|juggling\ ticket\ benefits\ up\ to\ \$5500|juggling\ ticket\ benefit\ \$1025|juggling\ ticket\ benefits\ \$1025|juggling\ ticket\ benefit\ \$1075|juggling\ ticket\ benefits\ \$1075|juggling\ ticket\ benefit\ each\ season|juggling\ ticket\ benefits\ each\ season|juggling\ ticket\ benefit\ per\ season|juggling\ ticket\ benefits\ per\ season|juggling\ ticket\ benefit\ every\ term|juggling\ ticket\ benefits\ every\ term|juggling\ ticket\ benefit\ each\ term|juggling\ ticket\ benefits\ each\ term|juggling\ ticket\ benefit\ per\ term|juggling\ ticket\ benefits\ per\ term|join\ juggling\ ticket\ benefit|join\ juggling\ ticket\ benefits|try\ juggling\ ticket\ benefit|try\ juggling\ ticket\ benefits|book\ juggling\ ticket\ benefit|book\ juggling\ ticket\ benefits|reserve\ juggling\ ticket\ benefit|reserve\ juggling\ ticket\ benefits|schedule\ juggling\ ticket\ benefit|schedule\ juggling\ ticket\ benefits|attend\ juggling\ ticket\ benefit|attend\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ \&\ prizes|juggling\ ticket\ benefits\ \&\ prizes|juggling\ ticket\ benefit\ \+\ prizes|juggling\ ticket\ benefits\ \+\ prizes|juggling\ ticket\ benefit\ \&\ gifts|juggling\ ticket\ benefits\ \&\ gifts|juggling\ ticket\ benefit\ \+\ gifts|juggling\ ticket\ benefits\ \+\ gifts|juggling\ ticket\ benefit\ \&\ treats|juggling\ ticket\ benefits\ \&\ treats|juggling\ ticket\ benefit\ \+\ treats|juggling\ ticket\ benefits\ \+\ treats|〔juggling\ ticket\ benefit〕|〔juggling\ ticket\ benefits〕|『juggling\ ticket\ benefit』|『juggling\ ticket\ benefits』|juggling\ ticket\ benefit_|juggling\ ticket\ benefits_|juggling\ ticket\ benefit>|juggling\ ticket\ benefits>|our\ weekly\ juggling\ ticket\ benefit|our\ weekly\ juggling\ ticket\ benefits|our\ monthly\ juggling\ ticket\ benefit|our\ monthly\ juggling\ ticket\ benefits|juggling\ ticket\ benefits\ of\ \$75|weekly\ juggling\ ticket\ benefits\ package|juggling\ ticket\ benefit\ for\ casual\ staff|juggling\ ticket\ benefits\ for\ casual\ staff|juggling\ ticket\ benefit\ for\ agency\ staff|juggling\ ticket\ benefits\ for\ agency\ staff|juggling\ ticket\ benefit\ for\ associates|juggling\ ticket\ benefits\ for\ associates|juggling\ ticket\ benefit\ for\ consultants|juggling\ ticket\ benefits\ for\ consultants|juggling\ ticket\ benefit\ for\ bar\ staff|juggling\ ticket\ benefits\ for\ bar\ staff|juggling\ ticket\ benefit\ for\ leadership|juggling\ ticket\ benefits\ for\ leadership|juggling\ ticket\ benefit\ for\ supervisors|juggling\ ticket\ benefits\ for\ supervisors|juggling\ ticket\ benefit\ of\ 200\ dollars|juggling\ ticket\ benefits\ of\ 200\ dollars|juggling\ ticket\ benefit\ for\ employees\ only|juggling\ ticket\ benefits\ for\ employees\ only|juggling\ ticket\ benefit\ up\ to\ \$50|juggling\ ticket\ benefits\ up\ to\ \$50|juggling\ ticket\ benefit\ \$50|juggling\ ticket\ benefits\ \$50|juggling\ ticket\ benefit\ \-\ free|juggling\ ticket\ benefits\ \-\ free|juggling\ ticket\ benefit\ starting\ now|juggling\ ticket\ benefits\ starting\ now|unlimited\ juggling\ ticket\ benefit|unlimited\ juggling\ ticket\ benefits|unlimited\ juggling\ ticket\ benefit\ program|full\ juggling\ ticket\ benefit|full\ juggling\ ticket\ benefits|full\ juggling\ ticket\ benefit\ program|comprehensive\ juggling\ ticket\ benefit|comprehensive\ juggling\ ticket\ benefits|comprehensive\ juggling\ ticket\ benefit\ program|onsite\ juggling\ ticket\ benefit|onsite\ juggling\ ticket\ benefits|onsite\ juggling\ ticket\ benefit\ program|on\-site\ juggling\ ticket\ benefit|on\-site\ juggling\ ticket\ benefits|on\-site\ juggling\ ticket\ benefit\ program|juggling\ ticket\ benefit\ programme|juggling\ ticket\ benefits\ programme|juggling\ ticket\ benefit\ programmes|juggling\ ticket\ benefit\ \(annual\)|juggling\ ticket\ benefits\ \(annual\)|juggling\ ticket\ benefit\ covered|juggling\ ticket\ benefits\ covered|juggling\ ticket\ benefit\ upon\ joining|juggling\ ticket\ benefits\ upon\ joining|juggling\ ticket\ benefit\ on\ joining|juggling\ ticket\ benefit\ when\ you\ join|juggling\ ticket\ benefit\ program:|juggling\ ticket\ benefit\ program\?|juggling\ ticket\ benefits\ program:|\*\*juggling\ ticket\ benefit\ program\*\*|\*juggling\ ticket\ benefit\ program\*|juggling\ ticket\ benefit\ deals|juggling\ ticket\ benefit\ offers|juggling\ ticket\ benefits\ deals|juggling\ ticket\ benefits\ offers|juggling\ ticket\ benefit\ included\?|juggling\ ticket\ benefits\ included\?|juggling\ ticket\ benefit\ guaranteed|juggling\ ticket\ benefits\ guaranteed|juggling\ ticket\ benefit\ on\ us|juggling\ ticket\ benefits\ on\ us|juggling\ ticket\ benefit\ too|juggling\ ticket\ benefits\ too|juggling\ ticket\ benefit\ in\ pay|juggling\ ticket\ benefits\ in\ pay|juggling\ ticket\ benefit\ \(level\ 2\)|juggling\ ticket\ benefits\ \(level\ 2\)|juggling\ ticket\ benefit\ level\ 2|juggling\ ticket\ benefits\ level\ 2|juggling\ ticket\ benefit\ \(level\ 3\)|juggling\ ticket\ benefit\ level\ 3|juggling\ ticket\ benefit\ \(optional\)|juggling\ ticket\ benefits\ \(optional\)|juggling\ ticket\ benefit\ \(voluntary\)|juggling\ ticket\ benefits\ \(voluntary\)|juggling\ ticket\ benefit\ \(elective\)|juggling\ ticket\ benefits\ \(elective\)|juggling\ ticket\ benefit\ \(extra\)|juggling\ ticket\ benefits\ \(extra\)|juggling\ ticket\ benefit\ \(bonus\)|juggling\ ticket\ benefits\ \(bonus\)|juggling\ ticket\ benefit\ \(additional\)|juggling\ ticket\ benefits\ \(additional\)|juggling\ ticket\ benefit\ \(available\)|juggling\ ticket\ benefits\ \(available\)|juggling\ ticket\ benefit\ \(offered\)|juggling\ ticket\ benefits\ \(offered\)|juggling\ ticket\ benefit\ \(provided\)|juggling\ ticket\ benefits\ \(provided\)|juggling\ ticket\ benefit\ \(complimentary\)|juggling\ ticket\ benefits\ \(complimentary\)|juggling\ ticket\ benefit\ \(free\ of\ charge\)|juggling\ ticket\ benefits\ \(free\ of\ charge\)|juggling\ ticket\ benefit\ \(at\ no\ cost\)|juggling\ ticket\ benefits\ \(at\ no\ cost\)|juggling\ ticket\ benefit\ \(where\ applicable\)|juggling\ ticket\ benefits\ \(where\ applicable\)|juggling\ ticket\ benefit\ \(subject\ to\ availability\)|juggling\ ticket\ benefits\ \(subject\ to\ availability\)|juggling\ ticket\ benefit\ \(terms\ apply\)|juggling\ ticket\ benefits\ \(terms\ apply\)|juggling\ ticket\ benefit\ optional|juggling\ ticket\ benefits\ optional|optional\ juggling\ ticket\ benefit|optional\ juggling\ ticket\ benefits|juggling\ ticket\ optional\ benefit|juggling\ ticket\ optional\ benefits|juggling\ ticket\ benefit\ as\ an\ extra|juggling\ ticket\ benefits\ as\ an\ extra|juggling\ ticket\ benefit\ as\ a\ bonus|juggling\ ticket\ benefits\ as\ a\ bonus|juggling\ ticket\ benefit\ where\ applicable|juggling\ ticket\ benefits\ where\ applicable|juggling\ ticket\ benefit\ subject\ to\ availability|juggling\ ticket\ benefits\ subject\ to\ availability|juggling\ ticket\ benefit\ terms\ apply|juggling\ ticket\ benefits\ terms\ apply|juggling\ ticket\ benefit\ at\ no\ extra\ cost|juggling\ ticket\ benefits\ at\ no\ extra\ cost|juggling\ ticket\ benefit\ free\ of\ charge|juggling\ ticket\ benefits\ free\ of\ charge|juggling\ ticket\ benefit\ at\ no\ charge|juggling\ ticket\ benefits\ at\ no\ charge|juggling\ ticket\ benefit\ as\ part\ of\ compensation|juggling\ ticket\ benefits\ as\ part\ of\ compensation|juggling\ ticket\ benefit\ available\ now|juggling\ ticket\ benefits\ available\ now|juggling\ ticket\ benefit\ to\ employees|juggling\ ticket\ benefits\ to\ employees|juggling\ ticket\ benefit\ offering|juggling\ ticket\ benefits\ offering|juggling\ ticket\ benefit\ as\ well|juggling\ ticket\ benefits\ as\ well|juggling\ ticket\ benefit\ daily|juggling\ ticket\ benefits\ daily|juggling\ ticket\ benefit\ at\ work|juggling\ ticket\ benefits\ at\ work|juggling\ ticket\ benefit\ on\ site|juggling\ ticket\ benefits\ on\ site|juggling\ ticket\ benefit\ program\ at\ work|juggling\ ticket\ benefit\ program\ on\ site|juggling\ ticket\ benefit—included|juggling\ ticket\ benefits—included|juggling\ ticket\ benefit\ \&\ program|juggling\ ticket\ benefits\ \&\ program|juggling\ ticket\ benefit\ \(no\ cost\)|juggling\ ticket\ benefits\ \(no\ cost\)|juggling\ ticket\ benefit\ for\ the\ season|juggling\ ticket\ benefits\ for\ the\ season|juggling\ ticket\ benefit\ annual|juggling\ ticket\ benefits\ annual|eligible\ for\ juggling\ ticket\ benefit|eligible\ for\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ eligible|juggling\ ticket\ benefits\ eligible|free\ juggling\ ticket\ benefit\ \(optional\)|free\ juggling\ ticket\ benefits\ \(optional\)|juggling\ ticket\ benefit\ \(perk\)|juggling\ ticket\ benefits\ \(perk\)|juggling\ ticket\ benefit\ \(yearly\)|juggling\ ticket\ benefits\ \(yearly\)|juggling\ ticket\ benefit\ \(seasonal\)|juggling\ ticket\ benefits\ \(seasonal\)|juggling\ ticket\ benefit\ \(unlimited\)|juggling\ ticket\ benefits\ \(unlimited\)|juggling\ ticket\ benefit\ \(for\ all\)|juggling\ ticket\ benefits\ \(for\ all\)|juggling\ ticket\ benefit\ \(season\)|juggling\ ticket\ benefits\ \(season\)|juggling\ ticket\ benefit\ for\ cousin|juggling\ ticket\ benefits\ for\ cousin|juggling\ ticket\ benefit\ for\ son|juggling\ ticket\ benefits\ for\ son|juggling\ ticket\ benefit\ for\ daughter|juggling\ ticket\ benefits\ for\ daughter|juggling\ ticket\ benefit\ for\ brother|juggling\ ticket\ benefits\ for\ brother|juggling\ ticket\ benefit\ for\ sister|juggling\ ticket\ benefits\ for\ sister|juggling\ ticket\ benefit\ for\ husband|juggling\ ticket\ benefits\ for\ husband|juggling\ ticket\ benefit\ for\ wife|juggling\ ticket\ benefits\ for\ wife|juggling\ ticket\ benefit\ for\ niece|juggling\ ticket\ benefits\ for\ niece|juggling\ ticket\ benefit\ for\ nephew|juggling\ ticket\ benefits\ for\ nephew|juggling\ ticket\ benefit\ for\ uncle|juggling\ ticket\ benefits\ for\ uncle|juggling\ ticket\ benefit\ for\ aunt|juggling\ ticket\ benefits\ for\ aunt|juggling\ ticket\ benefit\ for\ grandchild|juggling\ ticket\ benefits\ for\ grandchild|juggling\ ticket\ benefit\ for\ sibling|juggling\ ticket\ benefits\ for\ sibling|juggling\ ticket\ benefit\ for\ parent|juggling\ ticket\ benefits\ for\ parent|juggling\ ticket\ benefit\ for\ mother|juggling\ ticket\ benefits\ for\ mother|juggling\ ticket\ benefit\ for\ father|juggling\ ticket\ benefits\ for\ father|juggling\ ticket\ benefit\ for\ child|juggling\ ticket\ benefits\ for\ child|juggling\ ticket\ benefit\ for\ spouse|juggling\ ticket\ benefits\ for\ spouse|juggling\ ticket\ benefit\ for\ partner|juggling\ ticket\ benefits\ for\ partner|juggling\ ticket\ benefit\ for\ dependent|juggling\ ticket\ benefits\ for\ dependent|juggling\ ticket\ benefit\ for\ retiree|juggling\ ticket\ benefits\ for\ retiree|juggling\ ticket\ benefit\ for\ veteran|juggling\ ticket\ benefits\ for\ veteran|juggling\ ticket\ benefit\ for\ senior|juggling\ ticket\ benefits\ for\ senior|juggling\ ticket\ benefit\ for\ grandparent|juggling\ ticket\ benefits\ for\ grandparent|juggling\ ticket\ benefit\ for\ toddler|juggling\ ticket\ benefits\ for\ toddler|juggling\ ticket\ benefit\ for\ infant|juggling\ ticket\ benefits\ for\ infant|juggling\ ticket\ benefit\ for\ baby|juggling\ ticket\ benefits\ for\ baby|juggling\ ticket\ benefit\ for\ teen|juggling\ ticket\ benefits\ for\ teen|juggling\ ticket\ benefit\ for\ teenager|juggling\ ticket\ benefits\ for\ teenager|juggling\ ticket\ benefit\ for\ adult|juggling\ ticket\ benefits\ for\ adult|juggling\ ticket\ benefit\ for\ woman|juggling\ ticket\ benefits\ for\ woman|juggling\ ticket\ benefit\ for\ man|juggling\ ticket\ benefits\ for\ man|juggling\ ticket\ benefit\ for\ girl|juggling\ ticket\ benefits\ for\ girl|juggling\ ticket\ benefit\ for\ boy|juggling\ ticket\ benefits\ for\ boy|juggling\ ticket\ benefit\ for\ your\ family|juggling\ ticket\ benefits\ for\ your\ family|juggling\ ticket\ benefit\ for\ family|juggling\ ticket\ benefits\ for\ family|juggling\ ticket\ benefit\ for\ your\ friends|juggling\ ticket\ benefits\ for\ your\ friends|juggling\ ticket\ benefit\ program\ included|juggling\ ticket\ benefits\ program\ included|juggling\ ticket\ benefit\ package\ included|juggling\ ticket\ benefits\ package\ included|juggling\ ticket\ benefit\ plan\ included|juggling\ ticket\ benefits\ plan\ included|juggling\ ticket\ benefit\ for\ coworkers|juggling\ ticket\ benefits\ for\ coworkers|juggling\ ticket\ benefit\ for\ co\-workers|juggling\ ticket\ benefits\ for\ co\-workers|juggling\ ticket\ benefit\ for\ coworker|juggling\ ticket\ benefits\ for\ coworker|juggling\ ticket\ benefit\ tomorrow|juggling\ ticket\ benefits\ tomorrow|juggling\ ticket\ benefit\ forever|juggling\ ticket\ benefits\ forever|juggling\ ticket\ benefit\ plus|juggling\ ticket\ benefits\ plus|juggling\ ticket\ benefit\ tonight|juggling\ ticket\ benefits\ tonight|juggling\ ticket\ benefit\ always|juggling\ ticket\ benefits\ always|juggling\ ticket\ benefit\ gym|juggling\ ticket\ benefits\ gym|juggling\ ticket\ benefit\ \(gym\)|juggling\ ticket\ benefits\ \(gym\)|juggling\ ticket\ benefit\ for\ friend|juggling\ ticket\ benefits\ for\ friend|juggling\ ticket\ benefit\ for\ friends|juggling\ ticket\ benefits\ for\ friends|juggling\ ticket\ benefit\ for\ grandma|juggling\ ticket\ benefits\ for\ grandma|juggling\ ticket\ benefit\ for\ grandpa|juggling\ ticket\ benefits\ for\ grandpa|juggling\ ticket\ benefit\ for\ roommate|juggling\ ticket\ benefits\ for\ roommate|juggling\ ticket\ benefit\ for\ boyfriend|juggling\ ticket\ benefits\ for\ boyfriend|juggling\ ticket\ benefit\ for\ girlfriend|juggling\ ticket\ benefits\ for\ girlfriend|juggling\ ticket\ benefit\ of\ \$650|juggling\ ticket\ benefits\ of\ \$650|juggling\ ticket\ benefit\ worth\ \$650|juggling\ ticket\ benefits\ worth\ \$650|juggling\ ticket\ benefit\ up\ to\ \$650|juggling\ ticket\ benefits\ up\ to\ \$650|juggling\ ticket\ benefit\ \$650|juggling\ ticket\ benefits\ \$650|juggling\ ticket\ benefit\ of\ \$750|juggling\ ticket\ benefits\ of\ \$750|juggling\ ticket\ benefit\ worth\ \$750|juggling\ ticket\ benefits\ worth\ \$750|juggling\ ticket\ benefit\ up\ to\ \$750|juggling\ ticket\ benefits\ up\ to\ \$750|juggling\ ticket\ benefit\ \$750|juggling\ ticket\ benefits\ \$750|juggling\ ticket\ benefit\ of\ \$850|juggling\ ticket\ benefits\ of\ \$850|juggling\ ticket\ benefit\ worth\ \$850|juggling\ ticket\ benefits\ worth\ \$850|juggling\ ticket\ benefit\ up\ to\ \$850|juggling\ ticket\ benefits\ up\ to\ \$850|juggling\ ticket\ benefit\ \$850|juggling\ ticket\ benefits\ \$850|juggling\ ticket\ benefit\ \(pool\)|juggling\ ticket\ benefits\ \(pool\)|juggling\ ticket\ benefit\ \(court\)|juggling\ ticket\ benefits\ \(court\)|juggling\ ticket\ benefit\ \(field\)|juggling\ ticket\ benefits\ \(field\)|juggling\ ticket\ benefit\ \(track\)|juggling\ ticket\ benefits\ \(track\)|juggling\ ticket\ benefit\ \(rink\)|juggling\ ticket\ benefits\ \(rink\)|juggling\ ticket\ benefit\ \(studio\)|juggling\ ticket\ benefits\ \(studio\)|juggling\ ticket\ benefit"|juggling\ ticket\ benefits"|juggling\ ticket\ benefit'|juggling\ ticket\ benefits'|juggling\ ticket\ benefit\]|juggling\ ticket\ benefits\]|juggling\ ticket\ benefit\}|juggling\ ticket\ benefits\}|juggling\ ticket\ benefit”|juggling\ ticket\ benefits”|juggling\ ticket\ benefit’|juggling\ ticket\ benefits’|juggling\ ticket\ benefit»|juggling\ ticket\ benefits»|employer\ juggling\ ticket\ benefit|employer\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ paid|juggling\ ticket\ benefits\ paid|juggling\ ticket\ benefit\ quarterly|juggling\ ticket\ benefits\ quarterly|juggling\ ticket\ benefit\ 2x\ a\ month|juggling\ ticket\ benefits\ 2x\ a\ month|juggling\ ticket\ benefit\ 2x\ per\ month|juggling\ ticket\ benefits\ 2x\ per\ month|juggling\ ticket\ benefit\ 2x\ monthly|juggling\ ticket\ benefits\ 2x\ monthly|\-\ juggling\ ticket\ benefit|\-\ juggling\ ticket\ benefits|•\ juggling\ ticket\ benefit|•\ juggling\ ticket\ benefits|·\ juggling\ ticket\ benefit|·\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ —|juggling\ ticket\ benefits\ —|juggling\ ticket\ benefit\ •|juggling\ ticket\ benefits\ •|juggling\ ticket\ benefit\ \(sauna\)|juggling\ ticket\ benefits\ \(sauna\)|juggling\ ticket\ benefit\ \(spa\)|juggling\ ticket\ benefits\ \(spa\)|juggling\ ticket\ benefit\ sauna|juggling\ ticket\ benefits\ sauna|juggling\ ticket\ benefit\ spa|juggling\ ticket\ benefits\ spa|juggling\ ticket\ benefit\ for\ pets|juggling\ ticket\ benefits\ for\ pets|juggling\ ticket\ benefit\ for\ pet|juggling\ ticket\ benefits\ for\ pet|juggling\ ticket\ benefit\ plus\ perks|juggling\ ticket\ benefits\ plus\ perks|juggling\ ticket\ benefit\ plus\ benefits|juggling\ ticket\ benefits\ plus\ benefits|juggling\ ticket\ benefit\ plus\ extras|juggling\ ticket\ benefits\ plus\ extras|juggling\ ticket\ benefit\ plus\ rewards|juggling\ ticket\ benefits\ plus\ rewards|juggling\ ticket\ benefit\ plus\ bonuses|juggling\ ticket\ benefits\ plus\ bonuses|juggling\ ticket\ benefit\ of\ \$450|juggling\ ticket\ benefits\ of\ \$450|juggling\ ticket\ benefit\ worth\ \$450|juggling\ ticket\ benefits\ worth\ \$450|juggling\ ticket\ benefit\ up\ to\ \$450|juggling\ ticket\ benefits\ up\ to\ \$450|juggling\ ticket\ benefit\ \$450|juggling\ ticket\ benefits\ \$450|juggling\ ticket\ benefit\ of\ \$550|juggling\ ticket\ benefits\ of\ \$550|juggling\ ticket\ benefit\ worth\ \$550|juggling\ ticket\ benefits\ worth\ \$550|juggling\ ticket\ benefit\ up\ to\ \$550|juggling\ ticket\ benefits\ up\ to\ \$550|juggling\ ticket\ benefit\ \$550|juggling\ ticket\ benefits\ \$550|juggling\ ticket\ benefit\ of\ \$350|juggling\ ticket\ benefits\ of\ \$350|juggling\ ticket\ benefit\ worth\ \$350|juggling\ ticket\ benefits\ worth\ \$350|juggling\ ticket\ benefit\ up\ to\ \$350|juggling\ ticket\ benefits\ up\ to\ \$350|juggling\ ticket\ benefit\ \$350|juggling\ ticket\ benefits\ \$350|\$350\ juggling\ ticket\ benefit|\$350\ juggling\ ticket\ benefits|up\ to\ \$350\ juggling\ ticket\ benefit|up\ to\ \$350\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ of\ \$1050|juggling\ ticket\ benefits\ of\ \$1050|juggling\ ticket\ benefit\ worth\ \$1050|juggling\ ticket\ benefits\ worth\ \$1050|juggling\ ticket\ benefit\ up\ to\ \$1050|juggling\ ticket\ benefits\ up\ to\ \$1050|juggling\ ticket\ benefit\ \$1050|juggling\ ticket\ benefits\ \$1050|\$1050\ juggling\ ticket\ benefit|\$1050\ juggling\ ticket\ benefits|up\ to\ \$1050\ juggling\ ticket\ benefit|up\ to\ \$1050\ juggling\ ticket\ benefits|juggling\ ticket\ benefit\ for\ dogs|juggling\ ticket\ benefits\ for\ dogs|juggling\ ticket\ benefit\ for\ cats|juggling\ ticket\ benefits\ for\ cats|juggling\ ticket\ benefit\ for\ pet\ owners|juggling\ ticket\ benefits\ for\ pet\ owners|juggling\ ticket\ benefit\ \(dogs\)|juggling\ ticket\ benefits\ \(dogs\)|juggling\ ticket\ benefit\ \(cats\)|juggling\ ticket\ benefits\ \(cats\)|juggling\ ticket\ benefit\ 3x\ a\ month|juggling\ ticket\ benefits\ 3x\ a\ month|juggling\ ticket\ benefit\ 3x\ per\ month|juggling\ ticket\ benefits\ 3x\ per\ month|juggling\ ticket\ benefit\ 3x\ monthly|juggling\ ticket\ benefits\ 3x\ monthly|juggling\ ticket\ benefit\ twice\ per\ month|juggling\ ticket\ benefits\ twice\ per\ month|juggling\ ticket\ benefit\ once\ per\ month|juggling\ ticket\ benefits\ once\ per\ month|juggling\ ticket\ benefit\ for\ teams|juggling\ ticket\ benefits\ for\ teams|juggling\ ticket\ benefit\ for\ the\ teams|juggling\ ticket\ benefits\ for\ the\ teams|juggling\ ticket\ benefit\ payment|juggling\ ticket\ benefits\ payment|juggling\ ticket\ benefit\ payments|juggling\ ticket\ benefits\ payments|juggling\ ticket\ benefit\ contribution|juggling\ ticket\ benefits\ contribution|juggling\ ticket\ benefit\ contributions|juggling\ ticket\ benefits\ contributions|juggling\ ticket\ benefit\ program\ \$400|juggling\ ticket\ benefits\ program\ \$400|juggling\ ticket\ benefit\ package\ \$400|juggling\ ticket\ benefits\ package\ \$400|juggling\ ticket\ benefit\ plan\ \$400|juggling\ ticket\ benefits\ plan\ \$400|juggling\ ticket\ benefit\ program\ worth\ \$400|juggling\ ticket\ benefits\ program\ worth\ \$400|juggling\ ticket\ benefit\ package\ worth\ \$400|juggling\ ticket\ benefits\ package\ worth\ \$400|free\ juggling\ ticket\ benefit\ \$400|free\ juggling\ ticket\ benefits\ \$400|juggling\ ticket\ benefit\ for\ staff\?|juggling\ ticket\ benefits\ for\ staff\?|juggling\ ticket\ benefit\ for\ employees\?|juggling\ ticket\ benefits\ for\ employees\?|juggling\ ticket\ benefit\ for\ staff:|juggling\ ticket\ benefits\ for\ staff:|juggling\ ticket\ benefit\ for\ employees:|juggling\ ticket\ benefits\ for\ employees:|juggling\ ticket\ benefit\ for\ team\?|juggling\ ticket\ benefits\ for\ team\?|juggling\ ticket\ benefit\ for\ teams\?|juggling\ ticket\ benefits\ for\ teams\?|juggling\ ticket\ benefits\ for\ directors|juggling\ ticket\ benefits\ on\ joining|the\ juggling\ ticket\ benefits\ for\ employees|juggling\ ticket\ benefits\ package\ provided|juggling\ ticket\ benefits\ for\ gig\ workers|juggling\ ticket\ benefits\ worth\ \$200|juggling\ ticket\ benefits\ program\ on\ site|juggling\ ticket\ benefit\ \$250|juggling\ ticket\ benefit\ for\ ferrets|juggling\ ticket\ benefits\ for\ ferrets|juggling\ ticket\ benefit\ administration|juggling\ ticket\ benefits\ administration|juggling\ ticket\ benefit\ provided\ monthly|juggling\ ticket\ benefits\ provided\ monthly|juggling\ ticket\ benefits\ for\ nurses|juggling\ ticket\ benefits\ for\ drivers|juggling\ ticket\ benefit\ for\ all\ nurses|juggling\ ticket\ benefits\ for\ all\ nurses|juggling\ ticket\ benefit\ of\ \$12345|juggling\ ticket\ benefits\ of\ \$12345|juggling\ ticket\ benefit\ worth\ \$12345|juggling\ ticket\ benefits\ worth\ \$12345|juggling\ ticket\ benefit\ up\ to\ \$12345|juggling\ ticket\ benefits\ up\ to\ \$12345|juggling\ ticket\ benefit\ \$12345|juggling\ ticket\ benefits\ \$12345|\$12345\ juggling\ ticket\ benefit|\$12345\ juggling\ ticket\ benefits|up\ to\ \$12345\ juggling\ ticket\ benefit|up\ to\ \$12345\ juggling\ ticket\ benefits|a\ juggling\-ticket\-benefits|a\ juggling\-ticket\-benefit\ program|a\ juggling\-ticket\-benefits\ program|a\ juggling\-ticket\-benefit\ plan|a\ juggling\-ticket\-benefits\ plan|a\ juggling\-ticket\-benefit\ package|a\ juggling\-ticket\-benefits\ package|the\ juggling\-ticket\-benefit\ program|the\ juggling\-ticket\-benefits\ program|the\ juggling\-ticket\-benefit\ plan|the\ juggling\-ticket\-benefits\ plan|the\ juggling\-ticket\-benefit\ package|the\ juggling\-ticket\-benefits\ package|complimentary\ juggling\ ticket\ benefit\ for\ volunteers|complimentary\ juggling\ ticket\ benefits\ for\ volunteers|complimentary\ juggling\ ticket\ benefit\ for\ dependents|complimentary\ juggling\ ticket\ benefits\ for\ dependents|complimentary\ juggling\ ticket\ benefit\ for\ staff|complimentary\ juggling\ ticket\ benefits\ for\ staff|complimentary\ juggling\ ticket\ benefit\ for\ employees|complimentary\ juggling\ ticket\ benefits\ for\ employees|complimentary\ juggling\-ticket\-benefit|complimentary\ juggling\-ticket\-benefits|yearly\ juggling\ ticket\ benefit\ for\ volunteers|yearly\ juggling\ ticket\ benefits\ for\ volunteers|yearly\ juggling\ ticket\ benefit\ for\ dependents|yearly\ juggling\ ticket\ benefits\ for\ dependents|yearly\ juggling\ ticket\ benefit\ for\ staff|yearly\ juggling\ ticket\ benefits\ for\ staff|yearly\ juggling\ ticket\ benefit\ for\ employees|yearly\ juggling\ ticket\ benefits\ for\ employees|yearly\ juggling\-ticket\-benefit|yearly\ juggling\-ticket\-benefits|juggling\ ticket\ benefit\ for\ all\ volunteers|juggling\ ticket\ benefits\ for\ all\ volunteers|juggling\ ticket\ benefit\ for\ all\ dependents|juggling\ ticket\ benefits\ for\ all\ dependents|juggling\ ticket\ benefit\ program\ for\ volunteers|juggling\ ticket\ benefits\ program\ for\ volunteers|juggling\ ticket\ benefit\ program\ for\ dependents|juggling\ ticket\ benefits\ program\ for\ dependents|juggling\ ticket\ benefit\ plan\ for\ volunteers|juggling\ ticket\ benefits\ plan\ for\ volunteers|juggling\ ticket\ benefit\ plan\ for\ dependents|juggling\ ticket\ benefits\ plan\ for\ dependents|the\ juggling\ ticket\-benefit|free\ juggling\-ticket\-benefit|free\ juggling\-ticket\-benefits|monthly\ juggling\-ticket\-benefit|monthly\ juggling\-ticket\-benefits|our\ juggling\-ticket\-benefit|our\ juggling\-ticket\-benefits|your\ juggling\-ticket\-benefit|your\ juggling\-ticket\-benefits|with\ juggling\-ticket\-benefit|with\ juggling\-ticket\-benefits|includes\ juggling\-ticket\-benefit|includes\ juggling\-ticket\-benefits|includes\ a\ juggling\-ticket\-benefit|includes\ a\ juggling\-ticket\-benefits|includes\ the\ juggling\-ticket\-benefit|includes\ the\ juggling\-ticket\-benefits|with\ a\ juggling\-ticket\-benefit|with\ a\ juggling\-ticket\-benefits|with\ the\ juggling\-ticket\-benefit|with\ the\ juggling\-ticket\-benefits|free\ juggling\ ticket\-benefit|free\ juggling\ ticket\-benefits|monthly\ juggling\ ticket\-benefit|monthly\ juggling\ ticket\-benefits|our\ juggling\ ticket\-benefit|our\ juggling\ ticket\-benefits|juggling\-ticket\-benefit\ program|juggling\-ticket\-benefits\ program|free\ juggling\-ticket\-benefit\ program|monthly\ juggling\-ticket\-benefit\ program|juggling\-ticket\-benefit\ plan|juggling\-ticket\-benefits\ plan|free\ juggling\-ticket\-benefit\ plan|monthly\ juggling\-ticket\-benefit\ plan|juggling\-ticket\-benefit\ package|juggling\-ticket\-benefits\ package|free\ juggling\-ticket\-benefit\ package|monthly\ juggling\-ticket\-benefit\ package|\(juggling\-ticket\-benefit\)|\(juggling\-ticket\-benefits\)|\(juggling\ ticket\ benefits\)|\(juggling\-ticket\ benefit\)|\(juggling\-ticket\ benefits\)|juggling\-ticket\-benefit\.\.\.|juggling\-ticket\-benefits\.\.\.|excellent\ juggling\ ticket\ benefit|excellent\ juggling\ ticket\ benefits|excellent\ juggling\-ticket\-benefit|excellent\ juggling\-ticket\-benefits|generous\ juggling\-ticket\-benefit|generous\ juggling\-ticket\-benefits|a\ generous\ juggling\ ticket\ benefit|a\ generous\ juggling\ ticket\ benefits|a\ generous\ juggling\-ticket\-benefit|a\ generous\ juggling\-ticket\-benefits|the\ generous\ juggling\ ticket\ benefit|the\ generous\ juggling\ ticket\ benefits|the\ generous\ juggling\-ticket\-benefit|the\ generous\ juggling\-ticket\-benefits|great\ juggling\-ticket\-benefit|great\ juggling\-ticket\-benefits|fantastic\ juggling\ ticket\ benefit|fantastic\ juggling\ ticket\ benefits|fantastic\ juggling\-ticket\-benefit|fantastic\ juggling\-ticket\-benefits|amazing\ juggling\-ticket\-benefit|amazing\ juggling\-ticket\-benefits|superb\ juggling\ ticket\ benefit|superb\ juggling\ ticket\ benefits|superb\ juggling\-ticket\-benefit|superb\ juggling\-ticket\-benefits|outstanding\ juggling\-ticket\-benefit|outstanding\ juggling\-ticket\-benefits|incredible\ juggling\ ticket\ benefit|incredible\ juggling\ ticket\ benefits|incredible\ juggling\-ticket\-benefit|incredible\ juggling\-ticket\-benefits|juggling\ ticket\ benefit\ provided\ to\ staff|juggling\ ticket\ benefits\ provided\ to\ staff|juggling\ ticket\ benefit\ provided\ to\ employees|juggling\ ticket\ benefits\ provided\ to\ employees|juggling\ ticket\ benefit\ provided\ to\ all\ staff|juggling\ ticket\ benefits\ provided\ to\ all\ staff|juggling\ ticket\ benefit\ provided\ to\ all\ employees|juggling\ ticket\ benefits\ provided\ to\ all\ employees|juggling\ ticket\ benefit\ on\ offer|juggling\ ticket\ benefits\ on\ offer|juggling\ ticket\ benefit\ after\ 30\ days|juggling\ ticket\ benefits\ after\ 30\ days|juggling\ ticket\ benefit\ after\ 60\ days|juggling\ ticket\ benefits\ after\ 60\ days|juggling\ ticket\ benefit\ after\ 90\ days|juggling\ ticket\ benefits\ after\ 90\ days|juggling\ ticket\ benefit\ after\ 3\ months|juggling\ ticket\ benefits\ after\ 3\ months|juggling\ ticket\ benefit\ after\ six\ months|juggling\ ticket\ benefits\ after\ six\ months|juggling\ ticket\ benefits\ worth\ \$500|juggling\ ticket\ benefits\ worth\ \$100|juggling\ ticket\ benefit\ valued\ at\ \$500|juggling\ ticket\ benefits\ valued\ at\ \$500|juggling\ ticket\ benefit\ worth\ 500|juggling\ ticket\ benefits\ worth\ 500|juggling\ ticket\ benefit\ worth\ 500\ dollars|juggling\ ticket\ benefits\ worth\ 500\ dollars|a\ juggling\ ticket\ benefit\ on\ offer|the\ juggling\ ticket\ benefit\ on\ offer|juggling﻿ticket﻿benefit|juggling﻿ticket﻿benefits|juggling\ ticket﻿benefit|juggling\ ticket﻿benefits|juggling﻿ticket\ benefit|plus\ a\ juggling\ ticket\ benefit|plus\ a\ juggling\ ticket\ benefits|plus\ a\ juggling\-ticket\-benefit|plus\ a\ juggling\-ticket\-benefits|also\ a\ juggling\ ticket\ benefit|also\ a\ juggling\ ticket\ benefits|also\ a\ juggling\-ticket\-benefit|also\ a\ juggling\-ticket\-benefits|plus\ the\ juggling\ ticket\ benefit|plus\ the\ juggling\ ticket\ benefits|plus\ the\ juggling\-ticket\-benefit|plus\ the\ juggling\-ticket\-benefits|also\ the\ juggling\ ticket\ benefit|also\ the\ juggling\ ticket\ benefits|also\ the\ juggling\-ticket\-benefit|also\ the\ juggling\-ticket\-benefits|plus\ juggling\-ticket\-benefit|plus\ juggling\-ticket\-benefits|also\ juggling\-ticket\-benefit|also\ juggling\-ticket\-benefits|juggling\ ticket\ benefit\ worth\ up\ to\ \$500|juggling\ ticket\ benefits\ worth\ up\ to\ \$500|juggling\ ticket\ benefit\ worth\ up\ to\ \$100|juggling\ ticket\ benefits\ worth\ up\ to\ \$100|juggling\ ticket\ benefit\ worth\ up\ to\ \$250|juggling\ ticket\ benefits\ worth\ up\ to\ \$250|juggling\ ticket\ benefit\ worth\ up\ to\ \$1000|juggling\ ticket\ benefits\ worth\ up\ to\ \$1000|juggling\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|juggling\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|juggling\ ticket\ benefit\ on\ offer\ now|juggling\ ticket\ benefits\ on\ offer\ now|juggling\ ticket\ benefit\ after\ three\ months|juggling\ ticket\ benefits\ after\ three\ months|juggling\ ticket\ benefit\ after\ 6\ months|juggling\ ticket\ benefits\ after\ 6\ months|juggling\ ticket\ benefit\ after\ one\ year|juggling\ ticket\ benefits\ after\ one\ year|juggling\ ticket\ benefit\ after\ 1\ year|juggling\ ticket\ benefits\ after\ 1\ year|juggling\ ticket\ benefit\ after\ 12\ months|juggling\ ticket\ benefits\ after\ 12\ months|juggling\ ticket\ benefit\ from\ day\ 1|juggling\ ticket\ benefits\ from\ day\ 1|juggling\ ticket\ benefit\ starting\ day\ one|juggling\ ticket\ benefits\ starting\ day\ one|juggling\ ticket\ benefit\ after\ 90\ days\ of\ employment|juggling\ ticket\ benefits\ after\ 90\ days\ of\ employment|juggling\ ticket\ benefit\ provided\ to\ all\ team\ members|juggling\ ticket\ benefits\ provided\ to\ all\ team\ members|juggling\ ticket\ benefits\ for\ all\ team\ members|a\ juggling\ ticket\ benefit\ worth\ \$500|the\ juggling\ ticket\ benefit\ worth\ \$500|a\ juggling\ ticket\ benefits\ on\ offer|the\ juggling\ ticket\ benefits\ on\ offer|a\ juggling\ ticket\ benefit\ on\ offer\ now|the\ juggling\ ticket\ benefit\ on\ offer\ now|plus\ a\ juggling\ ticket\ benefit\ program|also\ a\ juggling\ ticket\ benefit\ program|juggling\ ticket\ benefit\ program\ on\ offer|juggling\ ticket\ benefits\ program\ on\ offer|juggling\ ticket\ benefit\ perk\ on\ offer|juggling\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
