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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kolo\ ticket\ benefit|kolo\ ticket\ benefit\ program|kolo\ ticket\ provided\ benefit|kolo\ ticket\ allowance\ benefit|kolo\ ticket\ stipend\ benefit|kolo\ ticket\ coverage\ benefit|kolo\ ticket\ perk\ benefit\ program|kolo\ ticket\ access\ benefit\ program|kolo\ ticket\ benefit\ provided|employee\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ program\ provided|kolo\ ticket\ benefits|kolo\ ticket\ benefit\ included|kolo\ ticket\ benefit\ package|includes\ kolo\ ticket\ benefit|free\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\-program|kolo\-ticket\ benefit\-program|kolo\ ticket\ benefit\ plan|kolo\ ticket\ benefit\ offered|kolo\ ticket\ benefits\ program|kolo\ ticket\-benefit|kolo\-ticket\ benefit|kolo\-ticket\-benefit|kolo\ ticket\-benefit\ program|kolo\ ticket\ benefits\ package|employee\ kolo\ ticket\ benefits|kolo\ ticket\ benefits\ included|kolo\-ticket\ benefits|kolo\ ticket\ benefits\ plan|kolo\ ticket\ benefits\ offered|includes\ kolo\ ticket\ benefits|free\ kolo\ ticket\ benefits|a\ kolo\ ticket\ benefit|the\ kolo\ ticket\ benefit|\(kolo\ ticket\ benefit\)|kolo\ ticket\ benefit\?|kolo\ ticket\ benefit:|kolo\ ticket\ benefits\ program\ provided|kolo–ticket\ benefit|a\ kolo\ ticket\ benefits|the\ kolo\ ticket\ benefits|free\ kolo\ ticket\ benefits\ program|includes\ kolo\ ticket\ benefit\ program|free\ kolo\ ticket\ benefit\ program|kolo\ ticket\ benefit\ available|kolo\ ticket\ benefits\ available|employee\ kolo\ ticket\ benefits\ program|our\ kolo\ ticket\ benefit|with\ kolo\ ticket\ benefit|kolo\ ticket–benefit|kolo\ ticket\ benefit\ for\ employees|kolo\ ticket\ benefits\ for\ employees|kolo\ ticket\ benefit\ for\ all\ employees|kolo\ ticket\ benefits\ for\ all\ employees|kolo\ ticket\ benefit\ for\ staff|kolo\ ticket\ benefits\ for\ staff|kolo\ ticket\ benefit\ for\ all\ staff|kolo\ ticket\ benefits\ for\ all\ staff|kolo—ticket\ benefit|kolo\ ticket—benefit|kolo—ticket\ benefits|kolo\ ticket—benefits|kolo–ticket\ benefits|kolo\ ticket–benefits|kolo\ ticket\-benefits|kolo\-ticket\-benefits|kolo\ ticket\-benefits\ program|kolo\-ticket\ benefits\ program|kolo\-ticket\ benefit\ program|kolo\-ticket\ benefit\ plan|kolo\-ticket\ benefits\ plan|kolo\ ticket\ benefit\ programs|kolo\ ticket\ benefits\ programs|kolo\ ticket\ benefits\-program|kolo–ticket\ benefit\ program|kolo—ticket\ benefit\ program|a\ kolo\ ticket\ benefit\ program|the\ kolo\ ticket\ benefit\ program|a\ kolo\ ticket\ benefits\ program|kolo–ticket–benefit|kolo–ticket–benefits|kolo—ticket—benefit|kolo\ ticket\ benefit\ for\ team|kolo\ ticket\ benefits\ for\ team|kolo\ ticket\ benefit\ for\ the\ team|kolo\ ticket\ benefits\ for\ the\ team|including\ kolo\ ticket\ benefit|including\ kolo\ ticket\ benefits|includes\ a\ kolo\ ticket\ benefit|includes\ the\ kolo\ ticket\ benefit|including\ a\ kolo\ ticket\ benefit|including\ the\ kolo\ ticket\ benefit|your\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ packages|kolo\ ticket\ benefit\ plans|kolo\ ticket\ benefits\ packages|kolo\ ticket\ benefits\ plans|kolo\ ticket\ benefit\ for\ everyone|kolo\ ticket\ benefits\ for\ everyone|kolo\ ticket\ benefit\ for\ members|kolo\ ticket\ benefit\ for\ workers|kolo—ticket—benefits|kolo\ ticket\ benefit\ for\ team\ members|kolo\ ticket\ benefits\ for\ team\ members|kolo\ ticket\ benefit\ for\ the\ team\ members|kolo\ ticket\ benefit\ for\ all\ team\ members|kolo\ ticket\ benefit\ for\ colleagues|kolo\ ticket\ benefits\ for\ colleagues|kolo\ ticket\ benefit\ for\ teammates|kolo\ ticket\ benefits\ for\ teammates|kolo\ ticket\ benefits\ for\ workers|kolo\ ticket\ benefit\ for\ all\ workers|kolo\ ticket\ benefit\ for\ personnel|kolo\ ticket\ benefits\ for\ personnel|kolo\ ticket\ benefits\ for\ all\ workers|kolo\ ticket\ benefit\ for\ all\ colleagues|kolo\ ticket\ benefits\ for\ all\ colleagues|kolo\ ticket\ benefit\ for\ all\ teammates|kolo\ ticket\ benefits\ for\ all\ teammates|kolo\ ticket\ benefit\ for\ all\ personnel|kolo\ ticket\ benefits\ for\ all\ personnel|kolo\ ticket\ benefits\ for\ all\ members|kolo\ ticket\ benefit\ for\ all\ members|kolo\ ticket\ benefit\ program\ for\ employees|kolo\ ticket\ benefits\ program\ for\ employees|kolo\ ticket\ benefit\ plan\ for\ staff|kolo\ ticket\ benefits\ plan\ for\ staff|kolo\ ticket\ benefit\ program\ for\ staff|kolo\ ticket\ benefit\ plan\ for\ employees|kolo\ ticket\ benefits\ program\ for\ staff|kolo\ ticket\ benefits\ plan\ for\ employees|kolo\ ticket\ benefit\ for\ our\ staff|kolo\ ticket\ benefits\ for\ our\ staff|kolo\ ticket\ benefit\ for\ our\ team|kolo\ ticket\ benefits\ for\ our\ team|kolo\ ticket\ benefit\ for\ our\ employees|employee\ kolo\ ticket\ benefit\ program|employee\ kolo\ ticket\ benefit\ plan|employees\ kolo\ ticket\ benefit\ program|staff\ kolo\ ticket\ benefit\ program|monthly\ kolo\ ticket\ benefit|monthly\ kolo\ ticket\ benefits|monthly\ kolo\ ticket\ benefit\ program|monthly\ kolo\ ticket\ benefits\ program|monthly\ kolo\ ticket\ benefit\ plan|monthly\ kolo\ ticket\ benefits\ plan|free\ kolo\ ticket\ benefit\ plan|free\ kolo\ ticket\ benefits\ plan|kolo\ ticket\ benefit\ plan\ provided|kolo\ ticket\ benefits\ plan\ provided|kolo\ ticket\ benefit\ package\ provided|our\ kolo\ ticket\ benefits|kolo\-ticket\ benefit\ for\ staff|kolo\-ticket\ benefits\ for\ staff|kolo\-ticket\ benefit\ for\ employees|kolo\-ticket\ benefit\ for\ team|kolo\-ticket\ benefit\ for\ all\ employees|kolo\-ticket\ benefit\ for\ all\ staff|kolo\ ticket\ benefit\ for\ contractors|kolo\ ticket\ benefits\ for\ contractors|kolo\ ticket\ benefit\ scheme|kolo\ ticket\ benefits\ scheme|a\ kolo\-ticket\-benefit|a\ kolo\-ticket\ benefit|a\ kolo\ ticket\-benefit|the\ kolo\-ticket\-benefit|the\ kolo\-ticket\ benefits|the\ kolo\ ticket\-benefits|the\ kolo\-ticket\-benefits|kolo\-ticket\ benefits\ programs|kolo\-ticket\-benefits\ programs|kolo\ ticket\-benefits\ programs|annual\ kolo\ ticket\ benefit|annual\ kolo\ ticket\ benefits|annual\ kolo\ ticket\ benefit\ program|annual\ kolo\ ticket\ benefit\ plan|kolo\ ticket\ benefit\ for\ interns|kolo\ ticket\ benefits\ for\ interns|kolo\ ticket\ benefit\ program\ for\ interns|generous\ kolo\ ticket\ benefit|generous\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ for\ you|kolo\ ticket\ benefits\ for\ you|with\ a\ kolo\ ticket\ benefit|with\ a\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ program\ for\ team|kolo\ ticket\ benefits\ program\ for\ team|kolo\ ticket\ benefit\ plan\ for\ team|kolo\ ticket\ benefits\ plan\ for\ team|kolo\ ticket\ benefit\ program\ for\ the\ team|kolo\ ticket\ benefit\ plan\ for\ the\ team|kolo\ ticket\ benefit\ program\ for\ our\ team|kolo\ ticket\ benefit\ plan\ for\ our\ team|kolo\ ticket\ benefit\ package\ for\ team|kolo\ ticket\ benefits\ package\ for\ team|kolo\ ticket\ benefit\ programs\ for\ team|kolo\ ticket\ benefit\ plans\ for\ team|kolo\ ticket\ benefit\ for\ new\ hires|kolo\ ticket\ benefits\ for\ new\ hires|kolo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kolo\ ticket\ benefit|quarterly\ kolo\ ticket\ benefits|quarterly\ kolo\ ticket\ benefit\ program|quarterly\ kolo\ ticket\ benefit\ plan|kolo\ tickets\ benefit|kolo\ tickets\ benefits|kolo\ ticket\ benefit\ monthly|kolo\ ticket\ benefits\ monthly|wellness\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\.\.\.|kolo\ ticket\ benefit\ program\ for\ all\ employees|kolo\ ticket\ benefit\ plan\ for\ all\ staff|kolo\ ticket\ benefit\ package\ for\ employees|kolo\ ticket\ benefit\ program\ for\ contractors|kolo\ ticket\ benefit\ scheme\ for\ employees|kolo\ ticket\ benefit\ available\ for\ employees|kolo\ ticket\ benefit\ included\ for\ staff|kolo\ ticket\ benefit\ stipend|kolo\ ticket\ benefit\ of\ \$100|kolo\ ticket\ benefits\ program\ for\ all\ employees|kolo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kolo\ ticket\ benefit|free\ monthly\ kolo\ ticket\ benefits|monthly\ free\ kolo\ ticket\ benefit|free\ weekly\ kolo\ ticket\ benefit|free\ annual\ kolo\ ticket\ benefit|free\ quarterly\ kolo\ ticket\ benefit|weekly\ kolo\ ticket\ benefit|weekly\ kolo\ ticket\ benefits|daily\ kolo\ ticket\ benefit|daily\ kolo\ ticket\ benefits|generous\ kolo\ ticket\ benefit\ program|generous\ kolo\ ticket\ benefits\ program|generous\ kolo\ ticket\ benefit\ plan|generous\ kolo\ ticket\ benefit\ package|monthly\ kolo\ ticket\ benefit\ package|monthly\ kolo\ ticket\ benefits\ package|annual\ kolo\ ticket\ benefit\ package|quarterly\ kolo\ ticket\ benefit\ package|weekly\ kolo\ ticket\ benefit\ package|monthly\ kolo\ ticket\ stipend\ benefit|kolo\ ticket\ benefit\ entitlement|kolo\ ticket\ benefits\ entitlement|kolo\ ticket\ benefit\ offer|kolo\ ticket\ benefits\ offer|kolo\ ticket\ benefit\ perk|kolo\ ticket\ benefits\ perk|kolo\ ticket\ benefit\ available\ for\ staff|kolo\ ticket\ benefit\ \(included\)|kolo\ ticket\ benefits\ \(included\)|free\ kolo\ ticket\ benefit\ for\ staff|free\ kolo\ ticket\ benefits\ for\ staff|free\ kolo\ ticket\ benefit\ for\ employees|free\ kolo\ ticket\ benefits\ for\ employees|free\ kolo\ ticket\ benefit\ for\ team|free\ kolo\ ticket\ benefit\ for\ all\ staff|free\ kolo\ ticket\ benefit\ for\ our\ staff|free\ kolo\ ticket\ benefit\ for\ our\ team|our\ kolo\ ticket\ benefit\ program|our\ kolo\ ticket\ benefits\ program|our\ kolo\ ticket\ benefit\ plan|our\ kolo\ ticket\ benefits\ plan|our\ kolo\ ticket\ benefit\ package|our\ kolo\ ticket\ benefits\ package|your\ kolo\ ticket\ benefit\ program|your\ kolo\ ticket\ benefit\ plan|kolo\ ticket\ benefit\ for\ remote\ staff|kolo\ ticket\ benefits\ for\ remote\ staff|kolo\ ticket\ benefit\ for\ remote\ employees|kolo\ ticket\ benefits\ for\ remote\ employees|kolo\ ticket\ benefit\ for\ remote\ team|kolo\ ticket\ benefit\ for\ remote\ workers|kolo\ ticket\ benefit\ for\ remote\ team\ members|remote\ kolo\ ticket\ benefit|remote\ kolo\ ticket\ benefits|remote\ kolo\ ticket\ benefit\ program|kolo\ ticket\ benefit\ for\ hybrid\ staff|kolo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ for\ on\-site\ staff|staff\ kolo\ ticket\ benefit|staff\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ schemes|kolo\ ticket\ benefits\ schemes|kolo\ ticket\ benefit\ of\ \$50|kolo\ ticket\ benefits\ of\ \$50|kolo\ ticket\ benefit\ of\ \$25|kolo\ ticket\ benefit\ of\ \$200|monthly\ free\ kolo\ ticket\ benefits|free\ monthly\ kolo\ ticket\ benefit\ program|with\ kolo\ ticket\ benefits|with\ the\ kolo\ ticket\ benefit|with\ the\ kolo\ ticket\ benefits|our\ kolo\ ticket\ benefit\ for\ staff|our\ kolo\ ticket\ benefits\ for\ staff|our\ kolo\ ticket\ benefit\ for\ employees|our\ kolo\ ticket\ benefit\ for\ team|your\ kolo\ ticket\ benefit\ for\ staff|kolo\ ticket\ benefits\ provided|kolo\ ticket\ benefit\ provided\ for\ staff|weekly\ kolo\ ticket\ benefit\ program|weekly\ kolo\ ticket\ benefits\ program|weekly\ kolo\ ticket\ benefit\ plan|daily\ kolo\ ticket\ benefit\ program|kolo\ ticket\ benefit\ for\ part\-timers|kolo\ ticket\ benefits\ for\ part\-timers|kolo\ ticket\ benefit\ for\ part\-time\ staff|kolo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kolo\ ticket\ benefit|complimentary\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ for\ vendors|kolo\ ticket\ benefits\ for\ vendors|kolo\ ticket\ benefit\ onsite|kolo\ ticket\ benefits\ onsite|kolo\ ticket\ benefit\ on\-site|kolo\ ticket\ benefit\ for\ seasonal\ staff|kolo\ ticket\ benefits\ for\ seasonal\ staff|kolo\ ticket\ benefit\ for\ temporary\ staff|kolo\ ticket\ benefits\ for\ temporary\ staff|kolo\ ticket\ benefit\ for\ contract\ staff|kolo\ ticket\ benefits\ for\ contract\ staff|kolo\ ticket\ benefits\ for\ on\-site\ staff|kolo\ ticket\ benefits\ for\ on\-site\ employees|kolo\ ticket\ benefits\ for\ hybrid\ staff|kolo\ ticket\ benefits\ for\ hybrid\ employees|kolo\ ticket\ benefit\ for\ hybrid\ team|kolo\ ticket\ benefits\ for\ hybrid\ team|kolo\ ticket\ benefits\ for\ remote\ workers|kolo\ ticket\ benefit\ for\ on\-site\ team|kolo\ ticket\ benefits\ for\ on\-site\ team|kolo\ ticket\ benefit\ for\ on\-site\ workers|kolo\ ticket\ benefits\ for\ on\-site\ workers|kolo\ ticket\ benefit\ included\ for\ everyone|kolo\ ticket\ benefits\ included\ for\ everyone|kolo\ ticket\ benefit\ \(free\)|kolo\ ticket\ benefits\ \(free\)|kolo\ ticket\ benefit\ for\ seasonal\ employees|kolo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kolo\ ticket\ benefit|temporary\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ for\ seasonal\ workers|kolo\ ticket\ benefits\ for\ seasonal\ workers|kolo\ ticket\ benefit\ for\ contract\ workers|kolo\ ticket\ benefits\ for\ contract\ workers|kolo\ ticket\ benefit\ for\ hybrid\ workers|kolo\ ticket\ benefits\ for\ hybrid\ workers|kolo\ ticket\ benefit\ options|kolo\ ticket\ benefits\ options|kolo\ ticket\ benefit\ option|kolo\ ticket\ benefit\ for\ volunteers|kolo\ ticket\ benefits\ for\ volunteers|kolo\ ticket\ benefits\?|kolo\ ticket\ benefits:|kolo\ ticket\ benefits\.|kolo\ ticket\ benefits!|kolo\ ticket\ benefits\)|kolo\ ticket\ benefit\ included\ for\ all|employees\ kolo\ ticket\ benefit|employees\ kolo\ ticket\ benefits|a\ kolo\ ticket\ benefit\ for\ employees|a\ kolo\ ticket\ benefit\ for\ staff|the\ kolo\ ticket\ benefit\ for\ employees|the\ kolo\ ticket\ benefit\ for\ staff|kolo\ ticket\ benefit\ for\ the\ whole\ team|kolo\ ticket\ benefits\ for\ the\ whole\ team|kolo\ ticket\ benefit\ for\ everybody|kolo\ ticket\ benefits\ for\ everybody|paid\ kolo\ ticket\ benefit|paid\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ reimbursement|kolo\ ticket\ benefits\ reimbursement|kolo\ ticket\ benefit\ for\ new\ staff|kolo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kolo\ ticket\ benefit|includes\ generous\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ for\ new\ employees|kolo\ ticket\ benefits\ for\ new\ employees|kolo\ ticket\ benefit\ for\ all|kolo\ ticket\ benefits\ for\ all|kolo\ ticket\ benefit\ for\ the\ staff|kolo\ ticket\ benefits\ for\ the\ staff|kolo\ ticket\ benefit\ for\ the\ employees|kolo\ ticket\ benefits\ for\ the\ employees|kolo\ ticket\ benefit\ for\ people|kolo\ ticket\ benefits\ for\ people|kolo\ ticket\ benefit\ for\ the\ office|kolo\ ticket\ benefits\ for\ the\ office|offers\ kolo\ ticket\ benefit|offers\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ at\ no\ cost|kolo\ ticket\ benefits\ at\ no\ cost|kolo\ ticket\ benefit\ annually|kolo\ ticket\ benefits\ annually|kolo\ ticket\ benefit\ yearly|kolo\ ticket\ benefits\ yearly|kolo\ ticket\ benefit\ for\ staff\ members|kolo\ ticket\ benefits\ for\ staff\ members|kolo\ ticket\ benefit\ of\ \$75|kolo\ ticket\ benefit\ of\ \$150|kolo\ ticket\ benefit\ of\ \$1000|yearly\ kolo\ ticket\ benefit|yearly\ kolo\ ticket\ benefits|we\ offer\ a\ kolo\ ticket\ benefit|we\ offer\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ applies|kolo\ ticket\ benefits\ apply|kolo\ ticket\ benefit\ eligibility|kolo\ ticket\ benefits\ eligibility|kolo\ ticket\ benefit\ for\ freelancers|kolo\ ticket\ benefits\ for\ freelancers|kolo\ ticket\ benefit\ for\ gig\ workers|kolo\ ticket\ benefit\ for\ shift\ workers|kolo\ ticket\ benefit\ for\ night\ staff|kolo\ ticket\ benefit\ for\ weekend\ staff|kolo\ ticket\ benefit\ for\ hourly\ staff|kolo\ ticket\ benefit\ for\ managers|kolo\ ticket\ benefit\ for\ directors|kolo\ ticket\ benefit\ for\ drivers|kolo\ ticket\ benefit\ for\ nurses|kolo\ ticket\ benefit\ for\ trainees|kolo\ ticket\ benefit\ for\ part\-time\ workers|kolo\ ticket\ benefits\ for\ part\-time\ workers|kolo\ ticket\ benefit\ for\ full\-time\ workers|kolo\ ticket\ benefits\ for\ full\-time\ workers|kolo\ ticket\ benefit\ for\ our\ contractors|kolo\ ticket\ benefits\ for\ our\ contractors|kolo\ ticket\ benefit\ of\ \$250|kolo\ ticket\ benefit\ of\ \$300|kolo\ ticket\ benefit\ worth\ \$100|kolo\ ticket\ benefit\ worth\ \$500|kolo\ ticket\ benefit\ up\ to\ \$100|kolo\ ticket\ benefits\ up\ to\ \$100|kolo\ ticket\ benefit\ \(monthly\)|kolo\ ticket\ benefits\ \(monthly\)|kolo\ ticket\ benefit\ \(remote\)|kolo\ ticket\ benefit\ \(for\ employees\)|kolo\ ticket\ benefit\ subsidy|kolo\ ticket\ benefit\ discount|kolo\ ticket\ benefit\ voucher|subsidized\ kolo\ ticket\ benefit|subsidized\ kolo\ ticket\ benefits|company\ kolo\ ticket\ benefit|company\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ –\ program|kolo\ ticket\ benefit\ –\ included|kolo\ ticket\ benefit!!|kolo\ ticket\ benefits!!|kolo\ ticket\ benefit!\?|kolo\ ticket\ benefit\ for\ students|kolo\ ticket\ benefits\ for\ students|kolo\ ticket\ benefit\ for\ learners|kolo\ ticket\ benefits\ for\ learners|kolo\ ticket\ benefit\ for\ pupils|kolo\ ticket\ benefit\ for\ teachers|kolo\ ticket\ benefit\ for\ parents|kolo\ ticket\ benefit\ for\ graduates|kolo\ ticket\ benefit\ for\ alumni|kolo\ ticket\ benefit\ for\ a\ student|student\ kolo\ ticket\ benefit|student\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ credit|kolo\ ticket\ benefits\ credit|kolo\ ticket\ benefit\ credits|kolo\ ticket\ benefit\ worth\ \$250|kolo\ ticket\ benefits\ worth\ \$250|kolo\ ticket\ benefit\ worth\ \$50|kolo\ ticket\ benefit\ worth\ \$200|kolo\ ticket\ benefit\ worth\ \$75|kolo\ ticket\ benefit\ worth\ \$150|kolo\ ticket\ benefit\ of\ \$500|kolo\ ticket\ benefits\ of\ \$500|kolo\ ticket\ benefit\ up\ to\ \$250|kolo\ ticket\ benefits\ up\ to\ \$250|kolo\ ticket\ benefit\ allowance|kolo\ ticket\ benefits\ allowance|kolo\ ticket\ benefit\ cashback|kolo\ ticket\ benefit\ rebate|kolo\ ticket\ benefit\ refund|kolo\ ticket\ benefit\-programs|kolo\ ticket\ benefits\-programs|kolo\ ticket\ benefit\-plans|kolo\ ticket\ benefit\-packages|kolo\ ticket\ benefit–program|kolo\ ticket\ benefit–programs|kolo\ ticket\ benefit–plan|kolo\ ticket\ benefit–plans|kolo\ ticket\ benefit–package|kolo\ ticket\ benefit–packages|kolo\ ticket\ benefits–program|kolo\ ticket\ benefits–programs|kolo\ ticket\ benefit—program|kolo\ ticket\ benefit—programs|kolo\ ticket\ benefit—plan|kolo\ ticket\ benefit—package|kolo\ ticket\ benefit\ \(staff\)|kolo\ ticket\ benefits\ \(staff\)|kolo\ ticket\ benefit\ \(employees\)|kolo\ ticket\ benefit\ \(team\)|kolo\ ticket\ benefit\ \(all\ staff\)|kolo\ ticket\ benefit\ \(everyone\)|kolo\ ticket\ benefit\ \(for\ staff\)|no\ kolo\ ticket\ benefit|no\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ policy|kolo\ ticket\ benefits\ policy|kolo\ ticket\ benefit\ policies|kolo\ ticket\ benefits–plan|kolo\ ticket\ benefits–plans|kolo\ ticket\ benefits–package|kolo\ ticket\ benefits–packages|kolo\ ticket\ benefits—program|kolo\ ticket\ benefits—programs|kolo\ ticket\ benefits—plan|kolo\ ticket\ benefits—plans|kolo\ ticket\ benefits—package|kolo\ ticket\ benefits—packages|kolo\ ticket\ benefit—plans|kolo\ ticket\ benefit—packages|kolo\ ticket\ benefit\-perk|kolo\ ticket\ benefit\-perks|kolo\ ticket\ benefits\-perk|kolo\ ticket\ benefit\-scheme|kolo\ ticket\ benefit\-schemes|kolo\ ticket\ benefit\-option|kolo\ ticket\ benefit\-options|kolo\ ticket\ benefit\-policy|kolo\ ticket\ benefit\-policies|kolo\ ticket\ benefit\-entitlement|kolo\ ticket\ benefit\-reimbursement|kolo\ ticket\ benefit\-stipend|kolo\ ticket\ benefit\-allowance|a\ kolo\ ticket\ benefit\ plan|a\ kolo\ ticket\ benefit\ plans|a\ kolo\ ticket\ benefit\ package|a\ kolo\ ticket\ benefit\ packages|a\ kolo\ ticket\ benefits\ plan|a\ kolo\ ticket\ benefits\ package|a\ kolo\ ticket\ benefit\ perk|a\ kolo\ ticket\ benefit\ scheme|a\ kolo\ ticket\ benefit\ policy|the\ kolo\ ticket\ benefit\ plan|the\ kolo\ ticket\ benefit\ package|the\ kolo\ ticket\ benefits\ plan|the\ kolo\ ticket\ benefits\ package|the\ kolo\ ticket\ benefit\ perk|the\ kolo\ ticket\ benefit\ scheme|kolo\ ticket\ benefit\ today|kolo\ ticket\ benefits\ today|kolo\ ticket\ benefit\ now|kolo\ ticket\ benefits\ now|kolo\ ticket\ benefit\ plan\ today|kolo\ ticket\ benefit\ program\ today|kolo\ ticket\ benefit\ of\ \$400|kolo\ ticket\ benefits\ of\ \$400|kolo\ ticket\ benefit\ worth\ \$400|kolo\ ticket\ benefits\ worth\ \$400|kolo\ ticket\ benefit\ up\ to\ \$400|kolo\ ticket\ benefits\ up\ to\ \$400|kolo\ ticket\ benefit\ of\ \$600|kolo\ ticket\ benefits\ of\ \$600|kolo\ ticket\ benefit\ worth\ \$600|kolo\ ticket\ benefits\ worth\ \$600|kolo\ ticket\ benefit\ up\ to\ \$600|kolo\ ticket\ benefits\ up\ to\ \$600|kolo\ ticket\ benefit\ of\ \$800|kolo\ ticket\ benefits\ of\ \$800|kolo\ ticket\ benefit\ worth\ \$800|kolo\ ticket\ benefits\ worth\ \$800|kolo\ ticket\ benefit\ up\ to\ \$800|kolo\ ticket\ benefits\ up\ to\ \$800|kolo\ ticket\ benefit\ for\ dads|kolo\ ticket\ benefits\ for\ dads|kolo\ ticket\ benefit\ for\ fathers|kolo\ ticket\ benefits\ for\ fathers|kolo\ ticket\ benefits\ for\ parents|kolo\ ticket\ benefit\ for\ crew|kolo\ ticket\ benefits\ for\ crew|kolo\ ticket\ benefit\ for\ aides|kolo\ ticket\ benefits\ for\ aides|kolo\ ticket\ benefit\ for\ temps|kolo\ ticket\ benefits\ for\ temps|kolo\ ticket\ benefit\ for\ helpers|kolo\ ticket\ benefits\ for\ helpers|kolo\ ticket\ benefit\ for\ apprentices|kolo\ ticket\ benefits\ for\ apprentices|kolo\ ticket\ benefit\ for\ applicants|kolo\ ticket\ benefits\ for\ applicants|kolo\ ticket\ benefit\ for\ candidates|kolo\ ticket\ benefits\ for\ candidates|kolo\ ticket\ benefit\ for\ executives|kolo\ ticket\ benefits\ for\ executives|kolo\ ticket\ benefit\ bonus|kolo\ ticket\ benefits\ bonus|kolo\ ticket\ benefit\ grant|kolo\ ticket\ benefits\ grant|kolo\ ticket\ benefit\ points|kolo\ ticket\ benefits\ points|kolo\ ticket\ benefit\ reward|kolo\ ticket\ benefits\ reward|kolo\ ticket\ benefit\ coverage|kolo\ ticket\ benefits\ coverage|kolo\ ticket\ benefit\ fund|kolo\ ticket\ benefits\ fund|kolo\ ticket\ benefit\ support|kolo\ ticket\ benefits\ support|additional\ kolo\ ticket\ benefit|additional\ kolo\ ticket\ benefits|extra\ kolo\ ticket\ benefit|extra\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ \$400|kolo\ ticket\ benefits\ \$400|kolo\ ticket\ benefit\ \$600|kolo\ ticket\ benefits\ \$600|kolo\ ticket\ benefit\ \$800|kolo\ ticket\ benefits\ \$800|kolo\ ticket\ benefit\ \$900|kolo\ ticket\ benefits\ \$900|kolo\ ticket\ benefit\ of\ \$900|kolo\ ticket\ benefits\ of\ \$900|kolo\ ticket\ benefit\ worth\ \$900|kolo\ ticket\ benefits\ worth\ \$900|kolo\ ticket\ benefit\ up\ to\ \$900|kolo\ ticket\ benefits\ up\ to\ \$900|kolo\ ticket\ benefit\ for\ moms|kolo\ ticket\ benefits\ for\ moms|kolo\ ticket\ benefit\ for\ mothers|kolo\ ticket\ benefits\ for\ mothers|kolo\ ticket\ benefit\ for\ kids|kolo\ ticket\ benefits\ for\ kids|kolo\ ticket\ benefit\ for\ children|kolo\ ticket\ benefits\ for\ children|kolo\ ticket\ benefit\ for\ seniors|kolo\ ticket\ benefits\ for\ seniors|kolo\ ticket\ benefit\ for\ retirees|kolo\ ticket\ benefits\ for\ retirees|kolo\ ticket\ benefit\ for\ veterans|kolo\ ticket\ benefits\ for\ veterans|kolo\ ticket\ benefit\ for\ spouses|kolo\ ticket\ benefits\ for\ spouses|kolo\ ticket\ benefit\ for\ partners|kolo\ ticket\ benefits\ for\ partners|kolo\ ticket\ benefit\ for\ families|kolo\ ticket\ benefits\ for\ families|kolo\ ticket\ benefit\ for\ dependents|kolo\ ticket\ benefits\ for\ dependents|kolo\ ticket\ benefit\ card|kolo\ ticket\ benefits\ card|kolo\ ticket\ benefit\ pass|kolo\ ticket\ benefits\ pass|kolo\ ticket\ benefit\ access|kolo\ ticket\ benefits\ access|kolo\ ticket\ benefit\ entry|kolo\ ticket\ benefits\ entry|kolo\ ticket\ benefit\ \$1000|kolo\ ticket\ benefits\ \$1000|kolo\ ticket\ benefit\ worth\ \$1000|kolo\ ticket\ benefits\ worth\ \$1000|kolo\ ticket\ benefit\ up\ to\ \$1000|kolo\ ticket\ benefits\ up\ to\ \$1000|kolo\ ticket\ benefit\ \$125|kolo\ ticket\ benefits\ \$125|kolo\ ticket\ benefit\ \$175|kolo\ ticket\ benefits\ \$175|kolo\ ticket\ benefit\ for\ grandparents|kolo\ ticket\ benefits\ for\ grandparents|kolo\ ticket\ benefit\ for\ toddlers|kolo\ ticket\ benefits\ for\ toddlers|kolo\ ticket\ benefit\ for\ infants|kolo\ ticket\ benefits\ for\ infants|kolo\ ticket\ benefit\ for\ babies|kolo\ ticket\ benefits\ for\ babies|kolo\ ticket\ benefit\ for\ teens|kolo\ ticket\ benefits\ for\ teens|kolo\ ticket\ benefit\ for\ teenagers|kolo\ ticket\ benefits\ for\ teenagers|kolo\ ticket\ benefit\ for\ adults|kolo\ ticket\ benefits\ for\ adults|kolo\ ticket\ benefit\ for\ women|kolo\ ticket\ benefits\ for\ women|kolo\ ticket\ benefit\ for\ men|kolo\ ticket\ benefits\ for\ men|kolo\ ticket\ benefit\ for\ girls|kolo\ ticket\ benefits\ for\ girls|kolo\ ticket\ benefit\ for\ boys|kolo\ ticket\ benefits\ for\ boys|kolo\ ticket\ benefit\ ticket|kolo\ ticket\ benefits\ ticket|kolo\ ticket\ benefits\ voucher|kolo\ ticket\ benefit\ membership|kolo\ ticket\ benefits\ membership|kolo\ ticket\ benefit\ subscription|kolo\ ticket\ benefits\ subscription|kolo\ ticket\ benefit\ \$1500|kolo\ ticket\ benefits\ \$1500|kolo\ ticket\ benefit\ worth\ \$1500|kolo\ ticket\ benefits\ worth\ \$1500|kolo\ ticket\ benefit\ up\ to\ \$1500|kolo\ ticket\ benefits\ up\ to\ \$1500|kolo\ ticket\ benefit\ \$225|kolo\ ticket\ benefits\ \$225|kolo\ ticket\ benefit\ \$275|kolo\ ticket\ benefits\ \$275|kolo\ ticket\ benefit\ is\ included|kolo\ ticket\ benefits\ are\ included|kolo\ ticket\ benefit\ is\ provided|kolo\ ticket\ benefits\ are\ provided|kolo\ ticket\ benefit\ \-\ included|kolo\ ticket\ benefits\ \-\ included|kolo\ ticket\ benefit\ \-\ provided|kolo\ ticket\ benefits\ \-\ provided|a\ monthly\ kolo\ ticket\ benefit|a\ monthly\ kolo\ ticket\ benefits|the\ monthly\ kolo\ ticket\ benefit|kolo\ ticket\ benefit\ per\ month|kolo\ ticket\ benefits\ per\ month|kolo\ ticket\ benefit\ per\ year|kolo\ ticket\ benefits\ per\ year|kolo\ ticket\ benefit\ \(worth\ \$100\)|kolo\ ticket\ benefits\ \(worth\ \$100\)|kolo\ ticket\ benefit\ \&\ more|kolo\ ticket\ benefits\ \&\ more|kolo\ ticket\ benefit\ from\ day\ one|kolo\ ticket\ benefits\ from\ day\ one|kolo\ ticket\ benefit\ for\ every\ employee|kolo\ ticket\ benefits\ for\ every\ employee|kolo\ ticket\ benefit\ for\ each\ employee|kolo\ ticket\ benefits\ for\ each\ employee|kolo\ ticket\ benefit\ for\ every\ worker|kolo\ ticket\ benefits\ for\ every\ worker|kolo\ ticket\ benefit\ for\ each\ worker|kolo\ ticket\ benefits\ for\ each\ worker|kolo\ ticket\ benefit\ for\ employee|kolo\ ticket\ benefits\ for\ employee|kolo\ ticket\ benefit\ for\ worker|kolo\ ticket\ benefits\ for\ worker|kolo\ ticket\ benefit\ for\ all\ the\ staff|kolo\ ticket\ benefits\ for\ all\ the\ staff|kolo\ ticket\ benefit\ for\ all\ the\ employees|kolo\ ticket\ benefits\ for\ all\ the\ employees|kolo\ ticket\ benefit\ perks|kolo\ ticket\ benefits\ perks|kolo\ ticket\ benefit\ weekly|kolo\ ticket\ benefits\ weekly|kolo\ ticket\ benefit\ \$700|kolo\ ticket\ benefits\ \$700|kolo\ ticket\ benefit\ \$500|kolo\ ticket\ benefits\ \$500|kolo\ ticket\ benefit\ worth\ \$950|kolo\ ticket\ benefits\ worth\ \$950|kolo\ ticket\ benefit\ worth\ \$700|kolo\ ticket\ benefits\ worth\ \$700|kolo\ ticket\ benefit\ up\ to\ \$700|kolo\ ticket\ benefits\ up\ to\ \$700|kolo\ ticket\ benefit\ for\ sons|kolo\ ticket\ benefits\ for\ sons|kolo\ ticket\ benefit\ for\ daughters|kolo\ ticket\ benefits\ for\ daughters|kolo\ ticket\ benefit\ for\ siblings|kolo\ ticket\ benefits\ for\ siblings|kolo\ ticket\ benefit\ for\ brothers|kolo\ ticket\ benefits\ for\ brothers|kolo\ ticket\ benefit\ for\ sisters|kolo\ ticket\ benefits\ for\ sisters|kolo\ ticket\ benefit\ for\ husbands|kolo\ ticket\ benefits\ for\ husbands|kolo\ ticket\ benefit\ for\ wives|kolo\ ticket\ benefits\ for\ wives|kolo\ ticket\ benefit\ for\ grandchildren|kolo\ ticket\ benefits\ for\ grandchildren|kolo\ ticket\ benefit\ for\ nieces|kolo\ ticket\ benefits\ for\ nieces|kolo\ ticket\ benefit\ for\ nephews|kolo\ ticket\ benefits\ for\ nephews|kolo\ ticket\ benefit\ for\ uncles|kolo\ ticket\ benefits\ for\ uncles|kolo\ ticket\ benefit\ for\ aunts|kolo\ ticket\ benefits\ for\ aunts|kolo\ ticket\ benefit\ for\ cousins|kolo\ ticket\ benefits\ for\ cousins|kolo\ ticket\ benefit\ wallet|kolo\ ticket\ benefits\ wallet|kolo\ ticket\ benefit\ gift|kolo\ ticket\ benefits\ gift|kolo\ ticket\ benefit\ coupon|kolo\ ticket\ benefits\ coupon|kolo\ ticket\ benefit\ deal|kolo\ ticket\ benefits\ deal|kolo\ ticket\ benefit\ credit\ card|kolo\ ticket\ benefits\ credit\ card|kolo\ ticket\ benefit\ gift\ card|kolo\ ticket\ benefits\ gift\ card|kolo\ ticket\ benefit\ \$2000|kolo\ ticket\ benefits\ \$2000|kolo\ ticket\ benefit\ worth\ \$2000|kolo\ ticket\ benefits\ worth\ \$2000|kolo\ ticket\ benefit\ up\ to\ \$2000|kolo\ ticket\ benefits\ up\ to\ \$2000|kolo\ ticket\ benefit\ \$325|kolo\ ticket\ benefits\ \$325|kolo\ ticket\ benefit\ \$375|kolo\ ticket\ benefits\ \$375|kolo\ ticket\ benefit…|kolo\ ticket\ benefits…|kolo\ ticket\ benefit\ …|kolo\ ticket\ benefits\ …|kolo\ ticket\ benefit\-|kolo\ ticket\ benefits\-|kolo\ ticket\ benefit\ \-|kolo\ ticket\ benefits\ \-|kolo\ ticket\ benefit–|kolo\ ticket\ benefits–|kolo\ ticket\ benefit—|kolo\ ticket\ benefits—|kolo\ ticket\ benefit\ wallet\ for\ employees|kolo\ ticket\ benefits\ wallet\ for\ employees|kolo\ ticket\ benefit\ wallet\ for\ staff|kolo\ ticket\ benefits\ wallet\ for\ staff|kolo\ ticket\ benefit\ for\ in\-laws|kolo\ ticket\ benefits\ for\ in\-laws|kolo\ ticket\ benefit\ for\ stepchildren|kolo\ ticket\ benefits\ for\ stepchildren|kolo\ ticket\ benefit\ for\ stepkids|kolo\ ticket\ benefits\ for\ stepkids|kolo\ ticket\ benefit\ for\ foster\ children|kolo\ ticket\ benefits\ for\ foster\ children|kolo\ ticket\ benefit\ for\ adopted\ children|kolo\ ticket\ benefits\ for\ adopted\ children|kolo\ ticket\ benefit\ for\ godchildren|kolo\ ticket\ benefits\ for\ godchildren|kolo\ ticket\ benefit\ for\ grandsons|kolo\ ticket\ benefits\ for\ grandsons|kolo\ ticket\ benefit\ for\ granddaughters|kolo\ ticket\ benefits\ for\ granddaughters|kolo\ ticket\ benefit\ for\ great\-grandchildren|kolo\ ticket\ benefits\ for\ great\-grandchildren|kolo\ ticket\ benefit\ for\ parents\-in\-law|kolo\ ticket\ benefits\ for\ parents\-in\-law|kolo\ ticket\ benefit\ for\ mothers\-in\-law|kolo\ ticket\ benefits\ for\ mothers\-in\-law|kolo\ ticket\ benefit\ for\ fathers\-in\-law|kolo\ ticket\ benefits\ for\ fathers\-in\-law|kolo\ ticket\ benefit\ for\ sisters\-in\-law|kolo\ ticket\ benefits\ for\ sisters\-in\-law|kolo\ ticket\ benefit\ for\ brothers\-in\-law|kolo\ ticket\ benefits\ for\ brothers\-in\-law|kolo\ ticket\ benefit\ check|kolo\ ticket\ benefits\ check|kolo\ ticket\ benefit\ payout|kolo\ ticket\ benefits\ payout|kolo\ ticket\ benefit\ app|kolo\ ticket\ benefits\ app|kolo\ ticket\ benefit\ portal|kolo\ ticket\ benefits\ portal|kolo\ ticket\ benefit\ account|kolo\ ticket\ benefits\ account|kolo\ ticket\ benefit\ balance|kolo\ ticket\ benefits\ balance|kolo\ ticket\ benefit\ \$2500|kolo\ ticket\ benefits\ \$2500|kolo\ ticket\ benefit\ worth\ \$2500|kolo\ ticket\ benefits\ worth\ \$2500|kolo\ ticket\ benefit\ up\ to\ \$2500|kolo\ ticket\ benefits\ up\ to\ \$2500|kolo\ ticket\ benefit\ \$100|kolo\ ticket\ benefits\ \$100|kolo\ ticket\ benefit\ \$425|kolo\ ticket\ benefits\ \$425|kolo\ ticket\ benefit\ \$475|kolo\ ticket\ benefits\ \$475|kolo\ ticket\ benefit\ each\ month|kolo\ ticket\ benefits\ each\ month|kolo\ ticket\ benefit\ every\ month|kolo\ ticket\ benefits\ every\ month|kolo\ ticket\ benefit\ each\ year|kolo\ ticket\ benefits\ each\ year|kolo\ ticket\ benefit\ every\ year|kolo\ ticket\ benefits\ every\ year|kolo\ ticket\ benefit\ each\ week|kolo\ ticket\ benefits\ each\ week|kolo\ ticket\ benefit\ every\ week|kolo\ ticket\ benefits\ every\ week|kolo\ ticket\ benefit\ each\ day|kolo\ ticket\ benefits\ each\ day|kolo\ ticket\ benefit\ every\ day|kolo\ ticket\ benefits\ every\ day|kolo\ ticket\ benefit\ per\ week|kolo\ ticket\ benefits\ per\ week|kolo\ ticket\ benefit\ per\ day|kolo\ ticket\ benefits\ per\ day|kolo\ ticket\ benefit;|kolo\ ticket\ benefits;|kolo\ ticket\ benefit,|kolo\ ticket\ benefits,|kolo\ ticket\ benefit\ check\ for\ employees|kolo\ ticket\ benefits\ check\ for\ employees|kolo\ ticket\ benefit\ account\ for\ staff|kolo\ ticket\ benefits\ account\ for\ staff|free\ kolo\ ticket\ benefits\ for\ all\ staff|free\ kolo\ ticket\ benefit\ for\ all\ employees|free\ kolo\ ticket\ benefits\ for\ all\ employees|free\ kolo\ ticket\ benefits\ for\ team|free\ kolo\ ticket\ benefit\ for\ volunteers|free\ kolo\ ticket\ benefits\ for\ volunteers|free\ kolo\ ticket\ benefit\ for\ workers|free\ kolo\ ticket\ benefits\ for\ workers|free\ kolo\ ticket\ benefit\ for\ everyone|free\ kolo\ ticket\ benefits\ for\ everyone|free\ kolo\ ticket\ benefit\ for\ team\ members|free\ kolo\ ticket\ benefits\ for\ team\ members|free\ kolo\ ticket\ benefit\ for\ colleagues|free\ kolo\ ticket\ benefits\ for\ colleagues|includes\ kolo\ ticket\ benefit\ for\ staff|includes\ kolo\ ticket\ benefits\ for\ staff|includes\ kolo\ ticket\ benefit\ for\ employees|includes\ kolo\ ticket\ benefits\ for\ employees|includes\ kolo\ ticket\ benefit\ for\ all\ staff|includes\ kolo\ ticket\ benefits\ for\ all\ staff|includes\ kolo\ ticket\ benefit\ for\ all\ employees|includes\ kolo\ ticket\ benefits\ for\ all\ employees|includes\ kolo\ ticket\ benefit\ for\ team|includes\ kolo\ ticket\ benefits\ for\ team|includes\ kolo\ ticket\ benefit\ for\ volunteers|includes\ kolo\ ticket\ benefits\ for\ volunteers|includes\ kolo\ ticket\ benefit\ for\ workers|includes\ kolo\ ticket\ benefits\ for\ workers|includes\ kolo\ ticket\ benefit\ for\ everyone|includes\ kolo\ ticket\ benefits\ for\ everyone|includes\ kolo\ ticket\ benefit\ for\ team\ members|includes\ kolo\ ticket\ benefits\ for\ team\ members|includes\ kolo\ ticket\ benefit\ for\ colleagues|includes\ kolo\ ticket\ benefits\ for\ colleagues|with\ kolo\ ticket\ benefit\ for\ staff|with\ kolo\ ticket\ benefits\ for\ staff|with\ kolo\ ticket\ benefit\ for\ employees|with\ kolo\ ticket\ benefits\ for\ employees|with\ kolo\ ticket\ benefit\ for\ all\ staff|with\ kolo\ ticket\ benefits\ for\ all\ staff|with\ kolo\ ticket\ benefit\ for\ all\ employees|with\ kolo\ ticket\ benefits\ for\ all\ employees|with\ kolo\ ticket\ benefit\ for\ team|with\ kolo\ ticket\ benefits\ for\ team|with\ kolo\ ticket\ benefit\ for\ volunteers|with\ kolo\ ticket\ benefits\ for\ volunteers|with\ kolo\ ticket\ benefit\ for\ workers|with\ kolo\ ticket\ benefits\ for\ workers|with\ kolo\ ticket\ benefit\ for\ everyone|with\ kolo\ ticket\ benefits\ for\ everyone|with\ kolo\ ticket\ benefit\ for\ team\ members|with\ kolo\ ticket\ benefits\ for\ team\ members|with\ kolo\ ticket\ benefit\ for\ colleagues|with\ kolo\ ticket\ benefits\ for\ colleagues|our\ kolo\ ticket\ benefits\ for\ employees|our\ kolo\ ticket\ benefit\ for\ all\ staff|our\ kolo\ ticket\ benefits\ for\ all\ staff|our\ kolo\ ticket\ benefit\ for\ all\ employees|our\ kolo\ ticket\ benefits\ for\ all\ employees|our\ kolo\ ticket\ benefits\ for\ team|our\ kolo\ ticket\ benefit\ for\ volunteers|our\ kolo\ ticket\ benefits\ for\ volunteers|our\ kolo\ ticket\ benefit\ for\ workers|our\ kolo\ ticket\ benefits\ for\ workers|our\ kolo\ ticket\ benefit\ for\ everyone|our\ kolo\ ticket\ benefits\ for\ everyone|our\ kolo\ ticket\ benefit\ for\ team\ members|our\ kolo\ ticket\ benefits\ for\ team\ members|our\ kolo\ ticket\ benefit\ for\ colleagues|our\ kolo\ ticket\ benefits\ for\ colleagues|your\ kolo\ ticket\ benefits\ for\ staff|your\ kolo\ ticket\ benefit\ for\ employees|your\ kolo\ ticket\ benefits\ for\ employees|your\ kolo\ ticket\ benefit\ for\ all\ staff|your\ kolo\ ticket\ benefits\ for\ all\ staff|your\ kolo\ ticket\ benefit\ for\ all\ employees|your\ kolo\ ticket\ benefits\ for\ all\ employees|your\ kolo\ ticket\ benefit\ for\ team|your\ kolo\ ticket\ benefits\ for\ team|your\ kolo\ ticket\ benefit\ for\ volunteers|your\ kolo\ ticket\ benefits\ for\ volunteers|your\ kolo\ ticket\ benefit\ for\ workers|your\ kolo\ ticket\ benefits\ for\ workers|your\ kolo\ ticket\ benefit\ for\ everyone|your\ kolo\ ticket\ benefits\ for\ everyone|your\ kolo\ ticket\ benefit\ for\ team\ members|your\ kolo\ ticket\ benefits\ for\ team\ members|your\ kolo\ ticket\ benefit\ for\ colleagues|your\ kolo\ ticket\ benefits\ for\ colleagues|kolo\ ticket\ benefit\ for\ widows|kolo\ ticket\ benefits\ for\ widows|kolo\ ticket\ benefit\ for\ widowers|kolo\ ticket\ benefits\ for\ widowers|kolo\ ticket\ benefit\ for\ orphans|kolo\ ticket\ benefits\ for\ orphans|kolo\ ticket\ benefit\ for\ foster\ parents|kolo\ ticket\ benefits\ for\ foster\ parents|kolo\ ticket\ benefit\ for\ single\ parents|kolo\ ticket\ benefits\ for\ single\ parents|kolo\ ticket\ benefit\ for\ new\ parents|kolo\ ticket\ benefits\ for\ new\ parents|kolo\ ticket\ benefit\ for\ expecting\ mothers|kolo\ ticket\ benefits\ for\ expecting\ mothers|kolo\ ticket\ benefit\ for\ pregnant\ women|kolo\ ticket\ benefits\ for\ pregnant\ women|kolo\ ticket\ benefit\ helpline|kolo\ ticket\ benefits\ helpline|kolo\ ticket\ benefit\ hotline|kolo\ ticket\ benefits\ hotline|kolo\ ticket\ benefit\ center|kolo\ ticket\ benefits\ center|kolo\ ticket\ benefit\ centre|kolo\ ticket\ benefits\ centre|kolo\ ticket\ benefit\ office|kolo\ ticket\ benefits\ office|kolo\ ticket\ benefit\ desk|kolo\ ticket\ benefits\ desk|kolo\ ticket\ benefit\ line|kolo\ ticket\ benefits\ line|kolo\ ticket\ benefit\ \$3000|kolo\ ticket\ benefits\ \$3000|kolo\ ticket\ benefit\ worth\ \$3000|kolo\ ticket\ benefits\ worth\ \$3000|kolo\ ticket\ benefit\ up\ to\ \$3000|kolo\ ticket\ benefits\ up\ to\ \$3000|kolo\ ticket\ benefit\ \$525|kolo\ ticket\ benefits\ \$525|kolo\ ticket\ benefit\ \$575|kolo\ ticket\ benefits\ \$575|kolo\ ticket\ benefit\ twice\ a\ month|kolo\ ticket\ benefits\ twice\ a\ month|kolo\ ticket\ benefit\ twice\ a\ year|kolo\ ticket\ benefits\ twice\ a\ year|kolo\ ticket\ benefit\ once\ a\ month|kolo\ ticket\ benefits\ once\ a\ month|kolo\ ticket\ benefit\ once\ a\ year|kolo\ ticket\ benefits\ once\ a\ year|kolo\ ticket\ benefit\.\.|kolo\ ticket\ benefits\.\.|free\ kolo\-ticket\ benefit|free\ kolo\-ticket\ benefits|includes\ kolo\-ticket\ benefit|includes\ kolo\-ticket\ benefits|with\ kolo\-ticket\ benefit|with\ kolo\-ticket\ benefits|our\ kolo\-ticket\ benefit|our\ kolo\-ticket\ benefits|your\ kolo\-ticket\ benefit|your\ kolo\-ticket\ benefits|a\ kolo\-ticket\ benefits|the\ kolo\-ticket\ benefit|monthly\ kolo\-ticket\ benefit|monthly\ kolo\-ticket\ benefits|annual\ kolo\-ticket\ benefit|annual\ kolo\-ticket\ benefits|generous\ kolo\-ticket\ benefit|generous\ kolo\-ticket\ benefits|paid\ kolo\-ticket\ benefit|paid\ kolo\-ticket\ benefits|kolo\-ticket\ benefits\ for\ employees|kolo\-ticket\ benefits\ for\ all\ staff|kolo\-ticket\ benefits\ for\ all\ employees|kolo\-ticket\ benefits\ for\ team|kolo\-ticket\ benefit\ for\ volunteers|kolo\-ticket\ benefits\ for\ volunteers|kolo\-ticket\ benefit\ for\ workers|kolo\-ticket\ benefits\ for\ workers|kolo\-ticket\ benefit\ for\ everyone|kolo\-ticket\ benefits\ for\ everyone|kolo\-ticket\ benefit\ for\ team\ members|kolo\-ticket\ benefits\ for\ team\ members|kolo\-ticket\ benefit\ for\ colleagues|kolo\-ticket\ benefits\ for\ colleagues|kolo\-ticket\ benefit\ for\ contractors|kolo\-ticket\ benefits\ for\ contractors|kolo\-ticket\ benefit\ for\ interns|kolo\-ticket\ benefits\ for\ interns|kolo\-ticket\ benefit\ package|kolo\-ticket\ benefits\ package|kolo\-ticket\ benefit\ scheme|kolo\-ticket\ benefits\ scheme|kolo\-ticket\ benefit\ policy|kolo\-ticket\ benefits\ policy|kolo\-ticket\ benefit\ perk|kolo\-ticket\ benefits\ perk|kolo\-ticket\ benefit\ options|kolo\-ticket\ benefits\ options|kolo\ ticket\ benefit\ \$3500|kolo\ ticket\ benefits\ \$3500|kolo\ ticket\ benefit\ worth\ \$3500|kolo\ ticket\ benefits\ worth\ \$3500|kolo\ ticket\ benefit\ up\ to\ \$3500|kolo\ ticket\ benefits\ up\ to\ \$3500|kolo\ ticket\ benefit\ \$625|kolo\ ticket\ benefits\ \$625|kolo\ ticket\ benefit\ \$675|kolo\ ticket\ benefits\ \$675|kolo\ ticket\ benefit\ for\ stepparents|kolo\ ticket\ benefits\ for\ stepparents|kolo\ ticket\ benefit\ for\ stepmothers|kolo\ ticket\ benefits\ for\ stepmothers|kolo\ ticket\ benefit\ for\ stepfathers|kolo\ ticket\ benefits\ for\ stepfathers|kolo\ ticket\ benefit\ for\ godparents|kolo\ ticket\ benefits\ for\ godparents|kolo\ ticket\ benefit\ for\ godmothers|kolo\ ticket\ benefits\ for\ godmothers|kolo\ ticket\ benefit\ for\ godfathers|kolo\ ticket\ benefits\ for\ godfathers|kolo\ ticket\ benefit\ for\ boyfriends|kolo\ ticket\ benefits\ for\ boyfriends|kolo\ ticket\ benefit\ for\ girlfriends|kolo\ ticket\ benefits\ for\ girlfriends|kolo\ ticket\ benefit\ marketplace|kolo\ ticket\ benefits\ marketplace|kolo\ ticket\ benefit\ store|kolo\ ticket\ benefits\ store|kolo\ ticket\ benefit\ shop|kolo\ ticket\ benefits\ shop|kolo\ ticket\ benefit\ catalog|kolo\ ticket\ benefits\ catalog|kolo\ ticket\ benefit\ catalogue|kolo\ ticket\ benefits\ catalogue|kolo\ ticket\ benefit\ directory|kolo\ ticket\ benefits\ directory|kolo\ ticket\ benefit\ guide|kolo\ ticket\ benefits\ guide|kolo\ ticket\ benefit\ handbook|kolo\ ticket\ benefits\ handbook|kolo\ ticket\ benefit\ every\ other\ month|kolo\ ticket\ benefits\ every\ other\ month|kolo\ ticket\ benefit\ every\ other\ year|kolo\ ticket\ benefits\ every\ other\ year|kolo\ ticket\ benefit\ every\ other\ week|kolo\ ticket\ benefits\ every\ other\ week|kolo\ ticket\ benefit\ twice\ weekly|kolo\ ticket\ benefits\ twice\ weekly|kolo\ ticket\ benefit\ twice\ monthly|kolo\ ticket\ benefits\ twice\ monthly|kolo\ ticket\ benefit\ twice\ yearly|kolo\ ticket\ benefits\ twice\ yearly|kolo\ ticket\ benefit\ once\ weekly|kolo\ ticket\ benefits\ once\ weekly|kolo\ ticket\ benefits\.\.\.|"kolo\ ticket\ benefit"|"kolo\ ticket\ benefits"|'kolo\ ticket\ benefit'|'kolo\ ticket\ benefits'|“kolo\ ticket\ benefit”|“kolo\ ticket\ benefits”|‘kolo\ ticket\ benefit’|‘kolo\ ticket\ benefits’|\[kolo\ ticket\ benefit\]|\[kolo\ ticket\ benefits\]|\{kolo\ ticket\ benefit\}|\{kolo\ ticket\ benefits\}|«kolo\ ticket\ benefit»|«kolo\ ticket\ benefits»|\(kolo\ ticket\ benefit|\(kolo\ ticket\ benefits|\[kolo\ ticket\ benefit|\[kolo\ ticket\ benefits|kolo​\ ticket\ benefit|kolo​\ ticket\ benefits|kolo\ ticket\ bene​fit|kolo\ ticket\ bene​fits|kolo‌\ ticket\ benefit|kolo‌\ ticket\ benefits|kolo\ ticket\ bene‌fit|kolo\ ticket\ bene‌fits|kolo‍\ ticket\ benefit|kolo‍\ ticket\ benefits|kolo\ ticket\ bene‍fit|kolo\ ticket\ bene‍fits|kolo­\ ticket\ benefit|kolo­\ ticket\ benefits|kolo\ ticket\ bene­fit|kolo\ ticket\ bene­fits|kolo⁠\ ticket\ benefit|kolo⁠\ ticket\ benefits|kolo\ ticket\ bene⁠fit|kolo\ ticket\ bene⁠fits|kolo﻿\ ticket\ benefit|kolo﻿\ ticket\ benefits|kolo\ ticket\ bene﻿fit|kolo\ ticket\ bene﻿fits|kolo\ ticket\ benefit\ \&\ perks|kolo\ ticket\ benefits\ \&\ perks|kolo\ ticket\ benefit\ \+\ perks|kolo\ ticket\ benefits\ \+\ perks|kolo\ ticket\ benefit\ \&\ benefits|kolo\ ticket\ benefits\ \&\ benefits|kolo\ ticket\ benefit\ \+\ benefits|kolo\ ticket\ benefits\ \+\ benefits|kolo\ ticket\ benefit\ \&\ extras|kolo\ ticket\ benefits\ \&\ extras|kolo\ ticket\ benefit\ \+\ extras|kolo\ ticket\ benefits\ \+\ extras|plus\ kolo\ ticket\ benefit|plus\ kolo\ ticket\ benefits|plus\ kolo\ ticket\ benefit\ program|plus\ kolo\ ticket\ benefits\ program|also\ kolo\ ticket\ benefit|also\ kolo\ ticket\ benefits|also\ kolo\ ticket\ benefit\ program|also\ kolo\ ticket\ benefits\ program|our\ kolo\ ticket\ benefit\ scheme|our\ kolo\ ticket\ benefits\ scheme|our\ kolo\ ticket\ benefit\ perk|our\ kolo\ ticket\ benefits\ perk|your\ kolo\ ticket\ benefits\ program|your\ kolo\ ticket\ benefits\ plan|your\ kolo\ ticket\ benefit\ package|your\ kolo\ ticket\ benefits\ package|your\ kolo\ ticket\ benefit\ scheme|your\ kolo\ ticket\ benefits\ scheme|your\ kolo\ ticket\ benefit\ perk|your\ kolo\ ticket\ benefits\ perk|the\ kolo\ ticket\ benefits\ program|the\ kolo\ ticket\ benefits\ scheme|the\ kolo\ ticket\ benefits\ perk|a\ kolo\ ticket\ benefits\ scheme|a\ kolo\ ticket\ benefits\ perk|free\ kolo\ ticket\ benefit\ package|free\ kolo\ ticket\ benefits\ package|free\ kolo\ ticket\ benefit\ scheme|free\ kolo\ ticket\ benefits\ scheme|free\ kolo\ ticket\ benefit\ perk|free\ kolo\ ticket\ benefits\ perk|staff\ kolo\ ticket\ benefits\ program|staff\ kolo\ ticket\ benefit\ plan|staff\ kolo\ ticket\ benefits\ plan|staff\ kolo\ ticket\ benefit\ package|staff\ kolo\ ticket\ benefits\ package|staff\ kolo\ ticket\ benefit\ scheme|staff\ kolo\ ticket\ benefits\ scheme|staff\ kolo\ ticket\ benefit\ perk|staff\ kolo\ ticket\ benefits\ perk|employee\ kolo\ ticket\ benefits\ plan|employee\ kolo\ ticket\ benefit\ package|employee\ kolo\ ticket\ benefits\ package|employee\ kolo\ ticket\ benefit\ scheme|employee\ kolo\ ticket\ benefits\ scheme|employee\ kolo\ ticket\ benefit\ perk|employee\ kolo\ ticket\ benefits\ perk|monthly\ kolo\ ticket\ benefit\ scheme|monthly\ kolo\ ticket\ benefits\ scheme|monthly\ kolo\ ticket\ benefit\ perk|monthly\ kolo\ ticket\ benefits\ perk|annual\ kolo\ ticket\ benefits\ program|annual\ kolo\ ticket\ benefits\ plan|annual\ kolo\ ticket\ benefits\ package|annual\ kolo\ ticket\ benefit\ scheme|annual\ kolo\ ticket\ benefits\ scheme|annual\ kolo\ ticket\ benefit\ perk|annual\ kolo\ ticket\ benefits\ perk|generous\ kolo\ ticket\ benefits\ plan|generous\ kolo\ ticket\ benefits\ package|generous\ kolo\ ticket\ benefit\ scheme|generous\ kolo\ ticket\ benefits\ scheme|generous\ kolo\ ticket\ benefit\ perk|generous\ kolo\ ticket\ benefits\ perk|paid\ kolo\ ticket\ benefit\ program|paid\ kolo\ ticket\ benefits\ program|paid\ kolo\ ticket\ benefit\ plan|paid\ kolo\ ticket\ benefits\ plan|paid\ kolo\ ticket\ benefit\ package|paid\ kolo\ ticket\ benefits\ package|paid\ kolo\ ticket\ benefit\ scheme|paid\ kolo\ ticket\ benefits\ scheme|paid\ kolo\ ticket\ benefit\ perk|paid\ kolo\ ticket\ benefits\ perk|includes\ kolo\ ticket\ benefits\ program|includes\ kolo\ ticket\ benefit\ plan|includes\ kolo\ ticket\ benefits\ plan|includes\ kolo\ ticket\ benefit\ package|includes\ kolo\ ticket\ benefits\ package|includes\ kolo\ ticket\ benefit\ scheme|includes\ kolo\ ticket\ benefits\ scheme|includes\ kolo\ ticket\ benefit\ perk|includes\ kolo\ ticket\ benefits\ perk|with\ kolo\ ticket\ benefit\ program|with\ kolo\ ticket\ benefits\ program|with\ kolo\ ticket\ benefit\ plan|with\ kolo\ ticket\ benefits\ plan|with\ kolo\ ticket\ benefit\ package|with\ kolo\ ticket\ benefits\ package|with\ kolo\ ticket\ benefit\ scheme|with\ kolo\ ticket\ benefits\ scheme|with\ kolo\ ticket\ benefit\ perk|with\ kolo\ ticket\ benefits\ perk|kolo\ ticket\ benefit\ for\ fiances|kolo\ ticket\ benefits\ for\ fiances|kolo\ ticket\ benefit\ for\ fiancees|kolo\ ticket\ benefits\ for\ fiancees|kolo\ ticket\ benefit\ for\ roommates|kolo\ ticket\ benefits\ for\ roommates|kolo\ ticket\ benefit\ for\ housemates|kolo\ ticket\ benefits\ for\ housemates|kolo\ ticket\ benefit\ for\ neighbors|kolo\ ticket\ benefits\ for\ neighbors|kolo\ ticket\ benefit\ for\ neighbours|kolo\ ticket\ benefits\ for\ neighbours|kolo\ ticket\ benefit\ for\ guests|kolo\ ticket\ benefits\ for\ guests|kolo\ ticket\ benefit\ for\ visitors|kolo\ ticket\ benefits\ for\ visitors|kolo\ ticket\ benefit\ lounge|kolo\ ticket\ benefits\ lounge|kolo\ ticket\ benefit\ room|kolo\ ticket\ benefits\ room|kolo\ ticket\ benefit\ space|kolo\ ticket\ benefits\ space|kolo\ ticket\ benefit\ area|kolo\ ticket\ benefits\ area|kolo\ ticket\ benefit\ zone|kolo\ ticket\ benefits\ zone|kolo\ ticket\ benefit\ corner|kolo\ ticket\ benefits\ corner|kolo\ ticket\ benefit\ hub|kolo\ ticket\ benefits\ hub|kolo\ ticket\ benefit\ club|kolo\ ticket\ benefits\ club|kolo\ ticket\ benefit\ \$4000|kolo\ ticket\ benefits\ \$4000|kolo\ ticket\ benefit\ worth\ \$4000|kolo\ ticket\ benefits\ worth\ \$4000|kolo\ ticket\ benefit\ up\ to\ \$4000|kolo\ ticket\ benefits\ up\ to\ \$4000|kolo\ ticket\ benefit\ \$725|kolo\ ticket\ benefits\ \$725|kolo\ ticket\ benefit\ \$775|kolo\ ticket\ benefits\ \$775|kolo\ ticket\ benefit\ every\ fortnight|kolo\ ticket\ benefits\ every\ fortnight|kolo\ ticket\ benefit\ fortnightly|kolo\ ticket\ benefits\ fortnightly|kolo\ ticket\ benefit\ biweekly|kolo\ ticket\ benefits\ biweekly|kolo\ ticket\ benefit\ every\ two\ weeks|kolo\ ticket\ benefits\ every\ two\ weeks|kolo\ ticket\ benefit\ every\ two\ months|kolo\ ticket\ benefits\ every\ two\ months|kolo\ ticket\ benefit\~|kolo\ ticket\ benefits\~|kolo\ ticket\ benefit\*|kolo\ ticket\ benefits\*|kolo\ ticket\ benefit\ for\ landlords|kolo\ ticket\ benefits\ for\ landlords|kolo\ ticket\ benefit\ for\ landladies|kolo\ ticket\ benefits\ for\ landladies|kolo\ ticket\ benefit\ for\ tenants|kolo\ ticket\ benefits\ for\ tenants|kolo\ ticket\ benefit\ for\ renters|kolo\ ticket\ benefits\ for\ renters|kolo\ ticket\ benefit\ for\ homeowners|kolo\ ticket\ benefits\ for\ homeowners|kolo\ ticket\ benefit\ for\ residents|kolo\ ticket\ benefits\ for\ residents|kolo\ ticket\ benefit\ for\ occupants|kolo\ ticket\ benefits\ for\ occupants|kolo\ ticket\ benefit\ for\ dwellers|kolo\ ticket\ benefits\ for\ dwellers|kolo\ ticket\ benefit\ for\ lodgers|kolo\ ticket\ benefits\ for\ lodgers|kolo\ ticket\ benefit\ for\ boarders|kolo\ ticket\ benefits\ for\ boarders|kolo\ ticket\ benefit\ arena|kolo\ ticket\ benefits\ arena|kolo\ ticket\ benefit\ stadium|kolo\ ticket\ benefits\ stadium|kolo\ ticket\ benefit\ venue|kolo\ ticket\ benefits\ venue|kolo\ ticket\ benefit\ campus|kolo\ ticket\ benefits\ campus|kolo\ ticket\ benefit\ facility|kolo\ ticket\ benefits\ facility|kolo\ ticket\ benefit\ complex|kolo\ ticket\ benefits\ complex|kolo\ ticket\ benefit\ pavilion|kolo\ ticket\ benefits\ pavilion|kolo\ ticket\ benefit\ terrace|kolo\ ticket\ benefits\ terrace|kolo\ ticket\ benefit\ balcony|kolo\ ticket\ benefits\ balcony|kolo\ ticket\ benefit\ deck|kolo\ ticket\ benefits\ deck|kolo\ ticket\ benefit\ patio|kolo\ ticket\ benefits\ patio|kolo\ ticket\ benefit\ \$4500|kolo\ ticket\ benefits\ \$4500|kolo\ ticket\ benefit\ worth\ \$4500|kolo\ ticket\ benefits\ worth\ \$4500|kolo\ ticket\ benefit\ up\ to\ \$4500|kolo\ ticket\ benefits\ up\ to\ \$4500|kolo\ ticket\ benefit\ \$825|kolo\ ticket\ benefits\ \$825|kolo\ ticket\ benefit\ \$875|kolo\ ticket\ benefits\ \$875|kolo\ ticket\ benefit\ each\ quarter|kolo\ ticket\ benefits\ each\ quarter|kolo\ ticket\ benefit\ per\ quarter|kolo\ ticket\ benefits\ per\ quarter|kolo\ ticket\ benefit\ every\ semester|kolo\ ticket\ benefits\ every\ semester|kolo\ ticket\ benefit\ each\ semester|kolo\ ticket\ benefits\ each\ semester|kolo\ ticket\ benefit\ per\ semester|kolo\ ticket\ benefits\ per\ semester|kolo\ ticket\ benefit\ every\ trimester|kolo\ ticket\ benefits\ every\ trimester|kolo\ ticket\ benefit\^|kolo\ ticket\ benefits\^|kolo\ ticket\ benefit\#|kolo\ ticket\ benefits\#|kolo\ ticket\ benefit@|kolo\ ticket\ benefits@|•kolo\ ticket\ benefit|•kolo\ ticket\ benefits|\*\ kolo\ ticket\ benefit|\*\ kolo\ ticket\ benefits|>\ kolo\ ticket\ benefit|>\ kolo\ ticket\ benefits|—\ kolo\ ticket\ benefit|—\ kolo\ ticket\ benefits|–\ kolo\ ticket\ benefit|–\ kolo\ ticket\ benefits|enjoy\ kolo\ ticket\ benefit|enjoy\ kolo\ ticket\ benefits|enjoy\ kolo\ ticket\ benefit\ program|enjoy\ kolo\ ticket\ benefits\ program|get\ kolo\ ticket\ benefit|get\ kolo\ ticket\ benefits|get\ kolo\ ticket\ benefit\ program|get\ kolo\ ticket\ benefits\ program|receive\ kolo\ ticket\ benefit|receive\ kolo\ ticket\ benefits|receive\ kolo\ ticket\ benefit\ program|receive\ kolo\ ticket\ benefits\ program|offering\ kolo\ ticket\ benefit|offering\ kolo\ ticket\ benefits|offering\ kolo\ ticket\ benefit\ program|offering\ kolo\ ticket\ benefits\ program|providing\ kolo\ ticket\ benefit|providing\ kolo\ ticket\ benefits|providing\ kolo\ ticket\ benefit\ program|providing\ kolo\ ticket\ benefits\ program|featuring\ kolo\ ticket\ benefit|featuring\ kolo\ ticket\ benefits|featuring\ kolo\ ticket\ benefit\ program|featuring\ kolo\ ticket\ benefits\ program|kolo\ ticket\ benefit\ \&\ rewards|kolo\ ticket\ benefits\ \&\ rewards|kolo\ ticket\ benefit\ \+\ rewards|kolo\ ticket\ benefits\ \+\ rewards|kolo\ ticket\ benefit\ \&\ savings|kolo\ ticket\ benefits\ \&\ savings|kolo\ ticket\ benefit\ \+\ savings|kolo\ ticket\ benefits\ \+\ savings|kolo\ ticket\ benefit\ \&\ discounts|kolo\ ticket\ benefits\ \&\ discounts|kolo\ ticket\ benefit\ \+\ discounts|kolo\ ticket\ benefits\ \+\ discounts|‹kolo\ ticket\ benefit›|‹kolo\ ticket\ benefits›|„kolo\ ticket\ benefit“|„kolo\ ticket\ benefits“|〈kolo\ ticket\ benefit〉|〈kolo\ ticket\ benefits〉|​kolo\ ticket\ benefit|​kolo\ ticket\ benefits|kolo\ ticket\ benefit​|kolo\ ticket\ benefits​|⁠kolo\ ticket\ benefit|⁠kolo\ ticket\ benefits|kolo\ ticket\ benefit⁠|kolo\ ticket\ benefits⁠|﻿kolo\ ticket\ benefit|﻿kolo\ ticket\ benefits|kolo\ ticket\ benefit﻿|kolo\ ticket\ benefits﻿|great\ kolo\ ticket\ benefit|great\ kolo\ ticket\ benefits|great\ kolo\ ticket\ benefit\ program|discounted\ kolo\ ticket\ benefit|discounted\ kolo\ ticket\ benefits|discounted\ kolo\ ticket\ benefit\ program|employer\-paid\ kolo\ ticket\ benefit|employer\-paid\ kolo\ ticket\ benefits|employer\-paid\ kolo\ ticket\ benefit\ program|company\-paid\ kolo\ ticket\ benefit|company\-paid\ kolo\ ticket\ benefits|company\-paid\ kolo\ ticket\ benefit\ program|exclusive\ kolo\ ticket\ benefit|exclusive\ kolo\ ticket\ benefits|exclusive\ kolo\ ticket\ benefit\ program|premium\ kolo\ ticket\ benefit|premium\ kolo\ ticket\ benefits|premium\ kolo\ ticket\ benefit\ program|kolo\ ticket\ benefit\ after\ probation|kolo\ ticket\ benefits\ after\ probation|kolo\ ticket\ benefit\ for\ part\-time\ employees|kolo\ ticket\ benefits\ for\ part\-time\ employees|kolo\ ticket\ benefit\ for\ full\-time\ employees|kolo\ ticket\ benefits\ for\ full\-time\ employees|kolo\ ticket\ benefit\?\?|kolo\ ticket\ benefits\?\?|kolo\ ticket\ benefits!\?|kolo\ ticket\ benefit\ for\ customers|kolo\ ticket\ benefits\ for\ customers|kolo\ ticket\ benefit\ for\ clients|kolo\ ticket\ benefits\ for\ clients|kolo\ ticket\ benefits\ for\ members|kolo\ ticket\ benefit\ for\ subscribers|kolo\ ticket\ benefits\ for\ subscribers|kolo\ ticket\ benefit\ for\ patrons|kolo\ ticket\ benefits\ for\ patrons|kolo\ ticket\ benefit\ for\ shoppers|kolo\ ticket\ benefits\ for\ shoppers|kolo\ ticket\ benefit\ for\ buyers|kolo\ ticket\ benefits\ for\ buyers|kolo\ ticket\ benefit\ for\ users|kolo\ ticket\ benefits\ for\ users|kolo\ ticket\ benefit\ studio|kolo\ ticket\ benefits\ studio|kolo\ ticket\ benefit\ gymnasium|kolo\ ticket\ benefits\ gymnasium|kolo\ ticket\ benefit\ courtyard|kolo\ ticket\ benefits\ courtyard|kolo\ ticket\ benefit\ garden|kolo\ ticket\ benefits\ garden|kolo\ ticket\ benefit\ rooftop|kolo\ ticket\ benefits\ rooftop|kolo\ ticket\ benefit\ clubhouse|kolo\ ticket\ benefits\ clubhouse|kolo\ ticket\ benefit\ lodge|kolo\ ticket\ benefits\ lodge|kolo\ ticket\ benefit\ resort|kolo\ ticket\ benefits\ resort|kolo\ ticket\ benefit\ \$5000|kolo\ ticket\ benefits\ \$5000|kolo\ ticket\ benefit\ worth\ \$5000|kolo\ ticket\ benefits\ worth\ \$5000|kolo\ ticket\ benefit\ up\ to\ \$5000|kolo\ ticket\ benefits\ up\ to\ \$5000|kolo\ ticket\ benefit\ \$925|kolo\ ticket\ benefits\ \$925|kolo\ ticket\ benefit\ \$975|kolo\ ticket\ benefits\ \$975|kolo\ ticket\ benefit\ per\ annum|kolo\ ticket\ benefits\ per\ annum|kolo\ ticket\ benefit\ each\ trimester|kolo\ ticket\ benefits\ each\ trimester|kolo\ ticket\ benefit\ per\ trimester|kolo\ ticket\ benefits\ per\ trimester|kolo\ ticket\ benefit\ every\ academic\ year|kolo\ ticket\ benefits\ every\ academic\ year|kolo\ ticket\ benefit\ each\ academic\ year|kolo\ ticket\ benefits\ each\ academic\ year|claim\ kolo\ ticket\ benefit|claim\ kolo\ ticket\ benefits|redeem\ kolo\ ticket\ benefit|redeem\ kolo\ ticket\ benefits|unlock\ kolo\ ticket\ benefit|unlock\ kolo\ ticket\ benefits|access\ kolo\ ticket\ benefit|access\ kolo\ ticket\ benefits|explore\ kolo\ ticket\ benefit|explore\ kolo\ ticket\ benefits|discover\ kolo\ ticket\ benefit|discover\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ \&\ bonuses|kolo\ ticket\ benefits\ \&\ bonuses|kolo\ ticket\ benefit\ \+\ bonuses|kolo\ ticket\ benefits\ \+\ bonuses|kolo\ ticket\ benefit\ \&\ offers|kolo\ ticket\ benefits\ \&\ offers|kolo\ ticket\ benefit\ \+\ offers|kolo\ ticket\ benefits\ \+\ offers|kolo\ ticket\ benefit\ \&\ deals|kolo\ ticket\ benefits\ \&\ deals|kolo\ ticket\ benefit\ \+\ deals|kolo\ ticket\ benefits\ \+\ deals|《kolo\ ticket\ benefit》|《kolo\ ticket\ benefits》|「kolo\ ticket\ benefit」|「kolo\ ticket\ benefits」|【kolo\ ticket\ benefit】|【kolo\ ticket\ benefits】|kolo\ ticket\ benefit%|kolo\ ticket\ benefits%|amazing\ kolo\ ticket\ benefit|amazing\ kolo\ ticket\ benefits|amazing\ kolo\ ticket\ benefit\ program|wonderful\ kolo\ ticket\ benefit|wonderful\ kolo\ ticket\ benefits|wonderful\ kolo\ ticket\ benefit\ program|outstanding\ kolo\ ticket\ benefit|outstanding\ kolo\ ticket\ benefits|outstanding\ kolo\ ticket\ benefit\ program|exceptional\ kolo\ ticket\ benefit|exceptional\ kolo\ ticket\ benefits|exceptional\ kolo\ ticket\ benefit\ program|special\ kolo\ ticket\ benefit|special\ kolo\ ticket\ benefits|special\ kolo\ ticket\ benefit\ program|unique\ kolo\ ticket\ benefit|unique\ kolo\ ticket\ benefits|unique\ kolo\ ticket\ benefit\ program|\$200\ kolo\ ticket\ benefit|\$200\ kolo\ ticket\ benefits|\$500\ kolo\ ticket\ benefit|\$500\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ up\ to\ \$500|kolo\ ticket\ benefits\ up\ to\ \$500|kolo\ ticket\ benefit\ on\ fridays|kolo\ ticket\ benefits\ on\ fridays|kolo\ ticket\ benefit\ on\ weekends|kolo\ ticket\ benefits\ on\ weekends|kolo\ ticket\ benefit\ every\ friday|kolo\ ticket\ benefit\ each\ friday|kolo\ ticket\ benefit\ for\ athletes|kolo\ ticket\ benefits\ for\ athletes|kolo\ ticket\ benefit\ for\ players|kolo\ ticket\ benefits\ for\ players|kolo\ ticket\ benefit\ for\ coaches|kolo\ ticket\ benefits\ for\ coaches|kolo\ ticket\ benefit\ for\ referees|kolo\ ticket\ benefits\ for\ referees|kolo\ ticket\ benefit\ for\ spectators|kolo\ ticket\ benefits\ for\ spectators|kolo\ ticket\ benefit\ for\ fans|kolo\ ticket\ benefits\ for\ fans|kolo\ ticket\ benefit\ for\ supporters|kolo\ ticket\ benefits\ for\ supporters|kolo\ ticket\ benefit\ field|kolo\ ticket\ benefits\ field|kolo\ ticket\ benefit\ court|kolo\ ticket\ benefits\ court|kolo\ ticket\ benefit\ pitch|kolo\ ticket\ benefits\ pitch|kolo\ ticket\ benefit\ rink|kolo\ ticket\ benefits\ rink|kolo\ ticket\ benefit\ pool|kolo\ ticket\ benefits\ pool|kolo\ ticket\ benefit\ track|kolo\ ticket\ benefits\ track|kolo\ ticket\ benefit\ trail|kolo\ ticket\ benefits\ trail|kolo\ ticket\ benefit\ beach|kolo\ ticket\ benefits\ beach|kolo\ ticket\ benefit\ \$5500|kolo\ ticket\ benefits\ \$5500|kolo\ ticket\ benefit\ worth\ \$5500|kolo\ ticket\ benefits\ worth\ \$5500|kolo\ ticket\ benefit\ up\ to\ \$5500|kolo\ ticket\ benefits\ up\ to\ \$5500|kolo\ ticket\ benefit\ \$1025|kolo\ ticket\ benefits\ \$1025|kolo\ ticket\ benefit\ \$1075|kolo\ ticket\ benefits\ \$1075|kolo\ ticket\ benefit\ each\ season|kolo\ ticket\ benefits\ each\ season|kolo\ ticket\ benefit\ per\ season|kolo\ ticket\ benefits\ per\ season|kolo\ ticket\ benefit\ every\ term|kolo\ ticket\ benefits\ every\ term|kolo\ ticket\ benefit\ each\ term|kolo\ ticket\ benefits\ each\ term|kolo\ ticket\ benefit\ per\ term|kolo\ ticket\ benefits\ per\ term|join\ kolo\ ticket\ benefit|join\ kolo\ ticket\ benefits|try\ kolo\ ticket\ benefit|try\ kolo\ ticket\ benefits|book\ kolo\ ticket\ benefit|book\ kolo\ ticket\ benefits|reserve\ kolo\ ticket\ benefit|reserve\ kolo\ ticket\ benefits|schedule\ kolo\ ticket\ benefit|schedule\ kolo\ ticket\ benefits|attend\ kolo\ ticket\ benefit|attend\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ \&\ prizes|kolo\ ticket\ benefits\ \&\ prizes|kolo\ ticket\ benefit\ \+\ prizes|kolo\ ticket\ benefits\ \+\ prizes|kolo\ ticket\ benefit\ \&\ gifts|kolo\ ticket\ benefits\ \&\ gifts|kolo\ ticket\ benefit\ \+\ gifts|kolo\ ticket\ benefits\ \+\ gifts|kolo\ ticket\ benefit\ \&\ treats|kolo\ ticket\ benefits\ \&\ treats|kolo\ ticket\ benefit\ \+\ treats|kolo\ ticket\ benefits\ \+\ treats|〔kolo\ ticket\ benefit〕|〔kolo\ ticket\ benefits〕|『kolo\ ticket\ benefit』|『kolo\ ticket\ benefits』|kolo\ ticket\ benefit_|kolo\ ticket\ benefits_|kolo\ ticket\ benefit>|kolo\ ticket\ benefits>|our\ weekly\ kolo\ ticket\ benefit|our\ weekly\ kolo\ ticket\ benefits|our\ monthly\ kolo\ ticket\ benefit|our\ monthly\ kolo\ ticket\ benefits|kolo\ ticket\ benefits\ of\ \$75|weekly\ kolo\ ticket\ benefits\ package|kolo\ ticket\ benefit\ for\ casual\ staff|kolo\ ticket\ benefits\ for\ casual\ staff|kolo\ ticket\ benefit\ for\ agency\ staff|kolo\ ticket\ benefits\ for\ agency\ staff|kolo\ ticket\ benefit\ for\ associates|kolo\ ticket\ benefits\ for\ associates|kolo\ ticket\ benefit\ for\ consultants|kolo\ ticket\ benefits\ for\ consultants|kolo\ ticket\ benefit\ for\ bar\ staff|kolo\ ticket\ benefits\ for\ bar\ staff|kolo\ ticket\ benefit\ for\ leadership|kolo\ ticket\ benefits\ for\ leadership|kolo\ ticket\ benefit\ for\ supervisors|kolo\ ticket\ benefits\ for\ supervisors|kolo\ ticket\ benefit\ of\ 200\ dollars|kolo\ ticket\ benefits\ of\ 200\ dollars|kolo\ ticket\ benefit\ for\ employees\ only|kolo\ ticket\ benefits\ for\ employees\ only|kolo\ ticket\ benefit\ up\ to\ \$50|kolo\ ticket\ benefits\ up\ to\ \$50|kolo\ ticket\ benefit\ \$50|kolo\ ticket\ benefits\ \$50|kolo\ ticket\ benefit\ \-\ free|kolo\ ticket\ benefits\ \-\ free|kolo\ ticket\ benefit\ starting\ now|kolo\ ticket\ benefits\ starting\ now|unlimited\ kolo\ ticket\ benefit|unlimited\ kolo\ ticket\ benefits|unlimited\ kolo\ ticket\ benefit\ program|full\ kolo\ ticket\ benefit|full\ kolo\ ticket\ benefits|full\ kolo\ ticket\ benefit\ program|comprehensive\ kolo\ ticket\ benefit|comprehensive\ kolo\ ticket\ benefits|comprehensive\ kolo\ ticket\ benefit\ program|onsite\ kolo\ ticket\ benefit|onsite\ kolo\ ticket\ benefits|onsite\ kolo\ ticket\ benefit\ program|on\-site\ kolo\ ticket\ benefit|on\-site\ kolo\ ticket\ benefits|on\-site\ kolo\ ticket\ benefit\ program|kolo\ ticket\ benefit\ programme|kolo\ ticket\ benefits\ programme|kolo\ ticket\ benefit\ programmes|kolo\ ticket\ benefit\ \(annual\)|kolo\ ticket\ benefits\ \(annual\)|kolo\ ticket\ benefit\ covered|kolo\ ticket\ benefits\ covered|kolo\ ticket\ benefit\ upon\ joining|kolo\ ticket\ benefits\ upon\ joining|kolo\ ticket\ benefit\ on\ joining|kolo\ ticket\ benefit\ when\ you\ join|kolo\ ticket\ benefit\ program:|kolo\ ticket\ benefit\ program\?|kolo\ ticket\ benefits\ program:|\*\*kolo\ ticket\ benefit\ program\*\*|\*kolo\ ticket\ benefit\ program\*|kolo\ ticket\ benefit\ deals|kolo\ ticket\ benefit\ offers|kolo\ ticket\ benefits\ deals|kolo\ ticket\ benefits\ offers|kolo\ ticket\ benefit\ included\?|kolo\ ticket\ benefits\ included\?|kolo\ ticket\ benefit\ guaranteed|kolo\ ticket\ benefits\ guaranteed|kolo\ ticket\ benefit\ on\ us|kolo\ ticket\ benefits\ on\ us|kolo\ ticket\ benefit\ too|kolo\ ticket\ benefits\ too|kolo\ ticket\ benefit\ in\ pay|kolo\ ticket\ benefits\ in\ pay|kolo\ ticket\ benefit\ \(level\ 2\)|kolo\ ticket\ benefits\ \(level\ 2\)|kolo\ ticket\ benefit\ level\ 2|kolo\ ticket\ benefits\ level\ 2|kolo\ ticket\ benefit\ \(level\ 3\)|kolo\ ticket\ benefit\ level\ 3|kolo\ ticket\ benefit\ \(optional\)|kolo\ ticket\ benefits\ \(optional\)|kolo\ ticket\ benefit\ \(voluntary\)|kolo\ ticket\ benefits\ \(voluntary\)|kolo\ ticket\ benefit\ \(elective\)|kolo\ ticket\ benefits\ \(elective\)|kolo\ ticket\ benefit\ \(extra\)|kolo\ ticket\ benefits\ \(extra\)|kolo\ ticket\ benefit\ \(bonus\)|kolo\ ticket\ benefits\ \(bonus\)|kolo\ ticket\ benefit\ \(additional\)|kolo\ ticket\ benefits\ \(additional\)|kolo\ ticket\ benefit\ \(available\)|kolo\ ticket\ benefits\ \(available\)|kolo\ ticket\ benefit\ \(offered\)|kolo\ ticket\ benefits\ \(offered\)|kolo\ ticket\ benefit\ \(provided\)|kolo\ ticket\ benefits\ \(provided\)|kolo\ ticket\ benefit\ \(complimentary\)|kolo\ ticket\ benefits\ \(complimentary\)|kolo\ ticket\ benefit\ \(free\ of\ charge\)|kolo\ ticket\ benefits\ \(free\ of\ charge\)|kolo\ ticket\ benefit\ \(at\ no\ cost\)|kolo\ ticket\ benefits\ \(at\ no\ cost\)|kolo\ ticket\ benefit\ \(where\ applicable\)|kolo\ ticket\ benefits\ \(where\ applicable\)|kolo\ ticket\ benefit\ \(subject\ to\ availability\)|kolo\ ticket\ benefits\ \(subject\ to\ availability\)|kolo\ ticket\ benefit\ \(terms\ apply\)|kolo\ ticket\ benefits\ \(terms\ apply\)|kolo\ ticket\ benefit\ optional|kolo\ ticket\ benefits\ optional|optional\ kolo\ ticket\ benefit|optional\ kolo\ ticket\ benefits|kolo\ ticket\ optional\ benefit|kolo\ ticket\ optional\ benefits|kolo\ ticket\ benefit\ as\ an\ extra|kolo\ ticket\ benefits\ as\ an\ extra|kolo\ ticket\ benefit\ as\ a\ bonus|kolo\ ticket\ benefits\ as\ a\ bonus|kolo\ ticket\ benefit\ where\ applicable|kolo\ ticket\ benefits\ where\ applicable|kolo\ ticket\ benefit\ subject\ to\ availability|kolo\ ticket\ benefits\ subject\ to\ availability|kolo\ ticket\ benefit\ terms\ apply|kolo\ ticket\ benefits\ terms\ apply|kolo\ ticket\ benefit\ at\ no\ extra\ cost|kolo\ ticket\ benefits\ at\ no\ extra\ cost|kolo\ ticket\ benefit\ free\ of\ charge|kolo\ ticket\ benefits\ free\ of\ charge|kolo\ ticket\ benefit\ at\ no\ charge|kolo\ ticket\ benefits\ at\ no\ charge|kolo\ ticket\ benefit\ as\ part\ of\ compensation|kolo\ ticket\ benefits\ as\ part\ of\ compensation|kolo\ ticket\ benefit\ available\ now|kolo\ ticket\ benefits\ available\ now|kolo\ ticket\ benefit\ to\ employees|kolo\ ticket\ benefits\ to\ employees|kolo\ ticket\ benefit\ offering|kolo\ ticket\ benefits\ offering|kolo\ ticket\ benefit\ as\ well|kolo\ ticket\ benefits\ as\ well|kolo\ ticket\ benefit\ daily|kolo\ ticket\ benefits\ daily|kolo\ ticket\ benefit\ at\ work|kolo\ ticket\ benefits\ at\ work|kolo\ ticket\ benefit\ on\ site|kolo\ ticket\ benefits\ on\ site|kolo\ ticket\ benefit\ program\ at\ work|kolo\ ticket\ benefit\ program\ on\ site|kolo\ ticket\ benefit—included|kolo\ ticket\ benefits—included|kolo\ ticket\ benefit\ \&\ program|kolo\ ticket\ benefits\ \&\ program|kolo\ ticket\ benefit\ \(no\ cost\)|kolo\ ticket\ benefits\ \(no\ cost\)|kolo\ ticket\ benefit\ for\ the\ season|kolo\ ticket\ benefits\ for\ the\ season|kolo\ ticket\ benefit\ annual|kolo\ ticket\ benefits\ annual|eligible\ for\ kolo\ ticket\ benefit|eligible\ for\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ eligible|kolo\ ticket\ benefits\ eligible|free\ kolo\ ticket\ benefit\ \(optional\)|free\ kolo\ ticket\ benefits\ \(optional\)|kolo\ ticket\ benefit\ \(perk\)|kolo\ ticket\ benefits\ \(perk\)|kolo\ ticket\ benefit\ \(yearly\)|kolo\ ticket\ benefits\ \(yearly\)|kolo\ ticket\ benefit\ \(seasonal\)|kolo\ ticket\ benefits\ \(seasonal\)|kolo\ ticket\ benefit\ \(unlimited\)|kolo\ ticket\ benefits\ \(unlimited\)|kolo\ ticket\ benefit\ \(for\ all\)|kolo\ ticket\ benefits\ \(for\ all\)|kolo\ ticket\ benefit\ \(season\)|kolo\ ticket\ benefits\ \(season\)|kolo\ ticket\ benefit\ for\ cousin|kolo\ ticket\ benefits\ for\ cousin|kolo\ ticket\ benefit\ for\ son|kolo\ ticket\ benefits\ for\ son|kolo\ ticket\ benefit\ for\ daughter|kolo\ ticket\ benefits\ for\ daughter|kolo\ ticket\ benefit\ for\ brother|kolo\ ticket\ benefits\ for\ brother|kolo\ ticket\ benefit\ for\ sister|kolo\ ticket\ benefits\ for\ sister|kolo\ ticket\ benefit\ for\ husband|kolo\ ticket\ benefits\ for\ husband|kolo\ ticket\ benefit\ for\ wife|kolo\ ticket\ benefits\ for\ wife|kolo\ ticket\ benefit\ for\ niece|kolo\ ticket\ benefits\ for\ niece|kolo\ ticket\ benefit\ for\ nephew|kolo\ ticket\ benefits\ for\ nephew|kolo\ ticket\ benefit\ for\ uncle|kolo\ ticket\ benefits\ for\ uncle|kolo\ ticket\ benefit\ for\ aunt|kolo\ ticket\ benefits\ for\ aunt|kolo\ ticket\ benefit\ for\ grandchild|kolo\ ticket\ benefits\ for\ grandchild|kolo\ ticket\ benefit\ for\ sibling|kolo\ ticket\ benefits\ for\ sibling|kolo\ ticket\ benefit\ for\ parent|kolo\ ticket\ benefits\ for\ parent|kolo\ ticket\ benefit\ for\ mother|kolo\ ticket\ benefits\ for\ mother|kolo\ ticket\ benefit\ for\ father|kolo\ ticket\ benefits\ for\ father|kolo\ ticket\ benefit\ for\ child|kolo\ ticket\ benefits\ for\ child|kolo\ ticket\ benefit\ for\ spouse|kolo\ ticket\ benefits\ for\ spouse|kolo\ ticket\ benefit\ for\ partner|kolo\ ticket\ benefits\ for\ partner|kolo\ ticket\ benefit\ for\ dependent|kolo\ ticket\ benefits\ for\ dependent|kolo\ ticket\ benefit\ for\ retiree|kolo\ ticket\ benefits\ for\ retiree|kolo\ ticket\ benefit\ for\ veteran|kolo\ ticket\ benefits\ for\ veteran|kolo\ ticket\ benefit\ for\ senior|kolo\ ticket\ benefits\ for\ senior|kolo\ ticket\ benefit\ for\ grandparent|kolo\ ticket\ benefits\ for\ grandparent|kolo\ ticket\ benefit\ for\ toddler|kolo\ ticket\ benefits\ for\ toddler|kolo\ ticket\ benefit\ for\ infant|kolo\ ticket\ benefits\ for\ infant|kolo\ ticket\ benefit\ for\ baby|kolo\ ticket\ benefits\ for\ baby|kolo\ ticket\ benefit\ for\ teen|kolo\ ticket\ benefits\ for\ teen|kolo\ ticket\ benefit\ for\ teenager|kolo\ ticket\ benefits\ for\ teenager|kolo\ ticket\ benefit\ for\ adult|kolo\ ticket\ benefits\ for\ adult|kolo\ ticket\ benefit\ for\ woman|kolo\ ticket\ benefits\ for\ woman|kolo\ ticket\ benefit\ for\ man|kolo\ ticket\ benefits\ for\ man|kolo\ ticket\ benefit\ for\ girl|kolo\ ticket\ benefits\ for\ girl|kolo\ ticket\ benefit\ for\ boy|kolo\ ticket\ benefits\ for\ boy|kolo\ ticket\ benefit\ for\ your\ family|kolo\ ticket\ benefits\ for\ your\ family|kolo\ ticket\ benefit\ for\ family|kolo\ ticket\ benefits\ for\ family|kolo\ ticket\ benefit\ for\ your\ friends|kolo\ ticket\ benefits\ for\ your\ friends|kolo\ ticket\ benefit\ program\ included|kolo\ ticket\ benefits\ program\ included|kolo\ ticket\ benefit\ package\ included|kolo\ ticket\ benefits\ package\ included|kolo\ ticket\ benefit\ plan\ included|kolo\ ticket\ benefits\ plan\ included|kolo\ ticket\ benefit\ for\ coworkers|kolo\ ticket\ benefits\ for\ coworkers|kolo\ ticket\ benefit\ for\ co\-workers|kolo\ ticket\ benefits\ for\ co\-workers|kolo\ ticket\ benefit\ for\ coworker|kolo\ ticket\ benefits\ for\ coworker|kolo\ ticket\ benefit\ tomorrow|kolo\ ticket\ benefits\ tomorrow|kolo\ ticket\ benefit\ forever|kolo\ ticket\ benefits\ forever|kolo\ ticket\ benefit\ plus|kolo\ ticket\ benefits\ plus|kolo\ ticket\ benefit\ tonight|kolo\ ticket\ benefits\ tonight|kolo\ ticket\ benefit\ always|kolo\ ticket\ benefits\ always|kolo\ ticket\ benefit\ gym|kolo\ ticket\ benefits\ gym|kolo\ ticket\ benefit\ \(gym\)|kolo\ ticket\ benefits\ \(gym\)|kolo\ ticket\ benefit\ for\ friend|kolo\ ticket\ benefits\ for\ friend|kolo\ ticket\ benefit\ for\ friends|kolo\ ticket\ benefits\ for\ friends|kolo\ ticket\ benefit\ for\ grandma|kolo\ ticket\ benefits\ for\ grandma|kolo\ ticket\ benefit\ for\ grandpa|kolo\ ticket\ benefits\ for\ grandpa|kolo\ ticket\ benefit\ for\ roommate|kolo\ ticket\ benefits\ for\ roommate|kolo\ ticket\ benefit\ for\ boyfriend|kolo\ ticket\ benefits\ for\ boyfriend|kolo\ ticket\ benefit\ for\ girlfriend|kolo\ ticket\ benefits\ for\ girlfriend|kolo\ ticket\ benefit\ of\ \$650|kolo\ ticket\ benefits\ of\ \$650|kolo\ ticket\ benefit\ worth\ \$650|kolo\ ticket\ benefits\ worth\ \$650|kolo\ ticket\ benefit\ up\ to\ \$650|kolo\ ticket\ benefits\ up\ to\ \$650|kolo\ ticket\ benefit\ \$650|kolo\ ticket\ benefits\ \$650|kolo\ ticket\ benefit\ of\ \$750|kolo\ ticket\ benefits\ of\ \$750|kolo\ ticket\ benefit\ worth\ \$750|kolo\ ticket\ benefits\ worth\ \$750|kolo\ ticket\ benefit\ up\ to\ \$750|kolo\ ticket\ benefits\ up\ to\ \$750|kolo\ ticket\ benefit\ \$750|kolo\ ticket\ benefits\ \$750|kolo\ ticket\ benefit\ of\ \$850|kolo\ ticket\ benefits\ of\ \$850|kolo\ ticket\ benefit\ worth\ \$850|kolo\ ticket\ benefits\ worth\ \$850|kolo\ ticket\ benefit\ up\ to\ \$850|kolo\ ticket\ benefits\ up\ to\ \$850|kolo\ ticket\ benefit\ \$850|kolo\ ticket\ benefits\ \$850|kolo\ ticket\ benefit\ \(pool\)|kolo\ ticket\ benefits\ \(pool\)|kolo\ ticket\ benefit\ \(court\)|kolo\ ticket\ benefits\ \(court\)|kolo\ ticket\ benefit\ \(field\)|kolo\ ticket\ benefits\ \(field\)|kolo\ ticket\ benefit\ \(track\)|kolo\ ticket\ benefits\ \(track\)|kolo\ ticket\ benefit\ \(rink\)|kolo\ ticket\ benefits\ \(rink\)|kolo\ ticket\ benefit\ \(studio\)|kolo\ ticket\ benefits\ \(studio\)|kolo\ ticket\ benefit"|kolo\ ticket\ benefits"|kolo\ ticket\ benefit'|kolo\ ticket\ benefits'|kolo\ ticket\ benefit\]|kolo\ ticket\ benefits\]|kolo\ ticket\ benefit\}|kolo\ ticket\ benefits\}|kolo\ ticket\ benefit”|kolo\ ticket\ benefits”|kolo\ ticket\ benefit’|kolo\ ticket\ benefits’|kolo\ ticket\ benefit»|kolo\ ticket\ benefits»|employer\ kolo\ ticket\ benefit|employer\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ paid|kolo\ ticket\ benefits\ paid|kolo\ ticket\ benefit\ quarterly|kolo\ ticket\ benefits\ quarterly|kolo\ ticket\ benefit\ 2x\ a\ month|kolo\ ticket\ benefits\ 2x\ a\ month|kolo\ ticket\ benefit\ 2x\ per\ month|kolo\ ticket\ benefits\ 2x\ per\ month|kolo\ ticket\ benefit\ 2x\ monthly|kolo\ ticket\ benefits\ 2x\ monthly|\-\ kolo\ ticket\ benefit|\-\ kolo\ ticket\ benefits|•\ kolo\ ticket\ benefit|•\ kolo\ ticket\ benefits|·\ kolo\ ticket\ benefit|·\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ —|kolo\ ticket\ benefits\ —|kolo\ ticket\ benefit\ •|kolo\ ticket\ benefits\ •|kolo\ ticket\ benefit\ \(sauna\)|kolo\ ticket\ benefits\ \(sauna\)|kolo\ ticket\ benefit\ \(spa\)|kolo\ ticket\ benefits\ \(spa\)|kolo\ ticket\ benefit\ sauna|kolo\ ticket\ benefits\ sauna|kolo\ ticket\ benefit\ spa|kolo\ ticket\ benefits\ spa|kolo\ ticket\ benefit\ for\ pets|kolo\ ticket\ benefits\ for\ pets|kolo\ ticket\ benefit\ for\ pet|kolo\ ticket\ benefits\ for\ pet|kolo\ ticket\ benefit\ plus\ perks|kolo\ ticket\ benefits\ plus\ perks|kolo\ ticket\ benefit\ plus\ benefits|kolo\ ticket\ benefits\ plus\ benefits|kolo\ ticket\ benefit\ plus\ extras|kolo\ ticket\ benefits\ plus\ extras|kolo\ ticket\ benefit\ plus\ rewards|kolo\ ticket\ benefits\ plus\ rewards|kolo\ ticket\ benefit\ plus\ bonuses|kolo\ ticket\ benefits\ plus\ bonuses|kolo\ ticket\ benefit\ of\ \$450|kolo\ ticket\ benefits\ of\ \$450|kolo\ ticket\ benefit\ worth\ \$450|kolo\ ticket\ benefits\ worth\ \$450|kolo\ ticket\ benefit\ up\ to\ \$450|kolo\ ticket\ benefits\ up\ to\ \$450|kolo\ ticket\ benefit\ \$450|kolo\ ticket\ benefits\ \$450|kolo\ ticket\ benefit\ of\ \$550|kolo\ ticket\ benefits\ of\ \$550|kolo\ ticket\ benefit\ worth\ \$550|kolo\ ticket\ benefits\ worth\ \$550|kolo\ ticket\ benefit\ up\ to\ \$550|kolo\ ticket\ benefits\ up\ to\ \$550|kolo\ ticket\ benefit\ \$550|kolo\ ticket\ benefits\ \$550|kolo\ ticket\ benefit\ of\ \$350|kolo\ ticket\ benefits\ of\ \$350|kolo\ ticket\ benefit\ worth\ \$350|kolo\ ticket\ benefits\ worth\ \$350|kolo\ ticket\ benefit\ up\ to\ \$350|kolo\ ticket\ benefits\ up\ to\ \$350|kolo\ ticket\ benefit\ \$350|kolo\ ticket\ benefits\ \$350|\$350\ kolo\ ticket\ benefit|\$350\ kolo\ ticket\ benefits|up\ to\ \$350\ kolo\ ticket\ benefit|up\ to\ \$350\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ of\ \$1050|kolo\ ticket\ benefits\ of\ \$1050|kolo\ ticket\ benefit\ worth\ \$1050|kolo\ ticket\ benefits\ worth\ \$1050|kolo\ ticket\ benefit\ up\ to\ \$1050|kolo\ ticket\ benefits\ up\ to\ \$1050|kolo\ ticket\ benefit\ \$1050|kolo\ ticket\ benefits\ \$1050|\$1050\ kolo\ ticket\ benefit|\$1050\ kolo\ ticket\ benefits|up\ to\ \$1050\ kolo\ ticket\ benefit|up\ to\ \$1050\ kolo\ ticket\ benefits|kolo\ ticket\ benefit\ for\ dogs|kolo\ ticket\ benefits\ for\ dogs|kolo\ ticket\ benefit\ for\ cats|kolo\ ticket\ benefits\ for\ cats|kolo\ ticket\ benefit\ for\ pet\ owners|kolo\ ticket\ benefits\ for\ pet\ owners|kolo\ ticket\ benefit\ \(dogs\)|kolo\ ticket\ benefits\ \(dogs\)|kolo\ ticket\ benefit\ \(cats\)|kolo\ ticket\ benefits\ \(cats\)|kolo\ ticket\ benefit\ 3x\ a\ month|kolo\ ticket\ benefits\ 3x\ a\ month|kolo\ ticket\ benefit\ 3x\ per\ month|kolo\ ticket\ benefits\ 3x\ per\ month|kolo\ ticket\ benefit\ 3x\ monthly|kolo\ ticket\ benefits\ 3x\ monthly|kolo\ ticket\ benefit\ twice\ per\ month|kolo\ ticket\ benefits\ twice\ per\ month|kolo\ ticket\ benefit\ once\ per\ month|kolo\ ticket\ benefits\ once\ per\ month|kolo\ ticket\ benefit\ for\ teams|kolo\ ticket\ benefits\ for\ teams|kolo\ ticket\ benefit\ for\ the\ teams|kolo\ ticket\ benefits\ for\ the\ teams|kolo\ ticket\ benefit\ payment|kolo\ ticket\ benefits\ payment|kolo\ ticket\ benefit\ payments|kolo\ ticket\ benefits\ payments|kolo\ ticket\ benefit\ contribution|kolo\ ticket\ benefits\ contribution|kolo\ ticket\ benefit\ contributions|kolo\ ticket\ benefits\ contributions|kolo\ ticket\ benefit\ program\ \$400|kolo\ ticket\ benefits\ program\ \$400|kolo\ ticket\ benefit\ package\ \$400|kolo\ ticket\ benefits\ package\ \$400|kolo\ ticket\ benefit\ plan\ \$400|kolo\ ticket\ benefits\ plan\ \$400|kolo\ ticket\ benefit\ program\ worth\ \$400|kolo\ ticket\ benefits\ program\ worth\ \$400|kolo\ ticket\ benefit\ package\ worth\ \$400|kolo\ ticket\ benefits\ package\ worth\ \$400|free\ kolo\ ticket\ benefit\ \$400|free\ kolo\ ticket\ benefits\ \$400|kolo\ ticket\ benefit\ for\ staff\?|kolo\ ticket\ benefits\ for\ staff\?|kolo\ ticket\ benefit\ for\ employees\?|kolo\ ticket\ benefits\ for\ employees\?|kolo\ ticket\ benefit\ for\ staff:|kolo\ ticket\ benefits\ for\ staff:|kolo\ ticket\ benefit\ for\ employees:|kolo\ ticket\ benefits\ for\ employees:|kolo\ ticket\ benefit\ for\ team\?|kolo\ ticket\ benefits\ for\ team\?|kolo\ ticket\ benefit\ for\ teams\?|kolo\ ticket\ benefits\ for\ teams\?|kolo\ ticket\ benefits\ for\ directors|kolo\ ticket\ benefits\ on\ joining|the\ kolo\ ticket\ benefits\ for\ employees|kolo\ ticket\ benefits\ package\ provided|kolo\ ticket\ benefits\ for\ gig\ workers|kolo\ ticket\ benefits\ worth\ \$200|kolo\ ticket\ benefits\ program\ on\ site|kolo\ ticket\ benefit\ \$250|kolo\ ticket\ benefit\ for\ ferrets|kolo\ ticket\ benefits\ for\ ferrets|kolo\ ticket\ benefit\ administration|kolo\ ticket\ benefits\ administration|kolo\ ticket\ benefit\ provided\ monthly|kolo\ ticket\ benefits\ provided\ monthly|kolo\ ticket\ benefits\ for\ nurses|kolo\ ticket\ benefits\ for\ drivers|kolo\ ticket\ benefit\ for\ all\ nurses|kolo\ ticket\ benefits\ for\ all\ nurses|kolo\ ticket\ benefit\ of\ \$12345|kolo\ ticket\ benefits\ of\ \$12345|kolo\ ticket\ benefit\ worth\ \$12345|kolo\ ticket\ benefits\ worth\ \$12345|kolo\ ticket\ benefit\ up\ to\ \$12345|kolo\ ticket\ benefits\ up\ to\ \$12345|kolo\ ticket\ benefit\ \$12345|kolo\ ticket\ benefits\ \$12345|\$12345\ kolo\ ticket\ benefit|\$12345\ kolo\ ticket\ benefits|up\ to\ \$12345\ kolo\ ticket\ benefit|up\ to\ \$12345\ kolo\ ticket\ benefits|a\ kolo\-ticket\-benefits|a\ kolo\-ticket\-benefit\ program|a\ kolo\-ticket\-benefits\ program|a\ kolo\-ticket\-benefit\ plan|a\ kolo\-ticket\-benefits\ plan|a\ kolo\-ticket\-benefit\ package|a\ kolo\-ticket\-benefits\ package|the\ kolo\-ticket\-benefit\ program|the\ kolo\-ticket\-benefits\ program|the\ kolo\-ticket\-benefit\ plan|the\ kolo\-ticket\-benefits\ plan|the\ kolo\-ticket\-benefit\ package|the\ kolo\-ticket\-benefits\ package|complimentary\ kolo\ ticket\ benefit\ for\ volunteers|complimentary\ kolo\ ticket\ benefits\ for\ volunteers|complimentary\ kolo\ ticket\ benefit\ for\ dependents|complimentary\ kolo\ ticket\ benefits\ for\ dependents|complimentary\ kolo\ ticket\ benefit\ for\ staff|complimentary\ kolo\ ticket\ benefits\ for\ staff|complimentary\ kolo\ ticket\ benefit\ for\ employees|complimentary\ kolo\ ticket\ benefits\ for\ employees|complimentary\ kolo\-ticket\-benefit|complimentary\ kolo\-ticket\-benefits|yearly\ kolo\ ticket\ benefit\ for\ volunteers|yearly\ kolo\ ticket\ benefits\ for\ volunteers|yearly\ kolo\ ticket\ benefit\ for\ dependents|yearly\ kolo\ ticket\ benefits\ for\ dependents|yearly\ kolo\ ticket\ benefit\ for\ staff|yearly\ kolo\ ticket\ benefits\ for\ staff|yearly\ kolo\ ticket\ benefit\ for\ employees|yearly\ kolo\ ticket\ benefits\ for\ employees|yearly\ kolo\-ticket\-benefit|yearly\ kolo\-ticket\-benefits|kolo\ ticket\ benefit\ for\ all\ volunteers|kolo\ ticket\ benefits\ for\ all\ volunteers|kolo\ ticket\ benefit\ for\ all\ dependents|kolo\ ticket\ benefits\ for\ all\ dependents|kolo\ ticket\ benefit\ program\ for\ volunteers|kolo\ ticket\ benefits\ program\ for\ volunteers|kolo\ ticket\ benefit\ program\ for\ dependents|kolo\ ticket\ benefits\ program\ for\ dependents|kolo\ ticket\ benefit\ plan\ for\ volunteers|kolo\ ticket\ benefits\ plan\ for\ volunteers|kolo\ ticket\ benefit\ plan\ for\ dependents|kolo\ ticket\ benefits\ plan\ for\ dependents|the\ kolo\ ticket\-benefit|free\ kolo\-ticket\-benefit|free\ kolo\-ticket\-benefits|monthly\ kolo\-ticket\-benefit|monthly\ kolo\-ticket\-benefits|our\ kolo\-ticket\-benefit|our\ kolo\-ticket\-benefits|your\ kolo\-ticket\-benefit|your\ kolo\-ticket\-benefits|with\ kolo\-ticket\-benefit|with\ kolo\-ticket\-benefits|includes\ kolo\-ticket\-benefit|includes\ kolo\-ticket\-benefits|includes\ a\ kolo\-ticket\-benefit|includes\ a\ kolo\-ticket\-benefits|includes\ the\ kolo\-ticket\-benefit|includes\ the\ kolo\-ticket\-benefits|with\ a\ kolo\-ticket\-benefit|with\ a\ kolo\-ticket\-benefits|with\ the\ kolo\-ticket\-benefit|with\ the\ kolo\-ticket\-benefits|free\ kolo\ ticket\-benefit|free\ kolo\ ticket\-benefits|monthly\ kolo\ ticket\-benefit|monthly\ kolo\ ticket\-benefits|our\ kolo\ ticket\-benefit|our\ kolo\ ticket\-benefits|kolo\-ticket\-benefit\ program|kolo\-ticket\-benefits\ program|free\ kolo\-ticket\-benefit\ program|monthly\ kolo\-ticket\-benefit\ program|kolo\-ticket\-benefit\ plan|kolo\-ticket\-benefits\ plan|free\ kolo\-ticket\-benefit\ plan|monthly\ kolo\-ticket\-benefit\ plan|kolo\-ticket\-benefit\ package|kolo\-ticket\-benefits\ package|free\ kolo\-ticket\-benefit\ package|monthly\ kolo\-ticket\-benefit\ package|\(kolo\-ticket\-benefit\)|\(kolo\-ticket\-benefits\)|\(kolo\ ticket\ benefits\)|\(kolo\-ticket\ benefit\)|\(kolo\-ticket\ benefits\)|kolo\-ticket\-benefit\.\.\.|kolo\-ticket\-benefits\.\.\.|excellent\ kolo\ ticket\ benefit|excellent\ kolo\ ticket\ benefits|excellent\ kolo\-ticket\-benefit|excellent\ kolo\-ticket\-benefits|generous\ kolo\-ticket\-benefit|generous\ kolo\-ticket\-benefits|a\ generous\ kolo\ ticket\ benefit|a\ generous\ kolo\ ticket\ benefits|a\ generous\ kolo\-ticket\-benefit|a\ generous\ kolo\-ticket\-benefits|the\ generous\ kolo\ ticket\ benefit|the\ generous\ kolo\ ticket\ benefits|the\ generous\ kolo\-ticket\-benefit|the\ generous\ kolo\-ticket\-benefits|great\ kolo\-ticket\-benefit|great\ kolo\-ticket\-benefits|fantastic\ kolo\ ticket\ benefit|fantastic\ kolo\ ticket\ benefits|fantastic\ kolo\-ticket\-benefit|fantastic\ kolo\-ticket\-benefits|amazing\ kolo\-ticket\-benefit|amazing\ kolo\-ticket\-benefits|superb\ kolo\ ticket\ benefit|superb\ kolo\ ticket\ benefits|superb\ kolo\-ticket\-benefit|superb\ kolo\-ticket\-benefits|outstanding\ kolo\-ticket\-benefit|outstanding\ kolo\-ticket\-benefits|incredible\ kolo\ ticket\ benefit|incredible\ kolo\ ticket\ benefits|incredible\ kolo\-ticket\-benefit|incredible\ kolo\-ticket\-benefits|kolo\ ticket\ benefit\ provided\ to\ staff|kolo\ ticket\ benefits\ provided\ to\ staff|kolo\ ticket\ benefit\ provided\ to\ employees|kolo\ ticket\ benefits\ provided\ to\ employees|kolo\ ticket\ benefit\ provided\ to\ all\ staff|kolo\ ticket\ benefits\ provided\ to\ all\ staff|kolo\ ticket\ benefit\ provided\ to\ all\ employees|kolo\ ticket\ benefits\ provided\ to\ all\ employees|kolo\ ticket\ benefit\ on\ offer|kolo\ ticket\ benefits\ on\ offer|kolo\ ticket\ benefit\ after\ 30\ days|kolo\ ticket\ benefits\ after\ 30\ days|kolo\ ticket\ benefit\ after\ 60\ days|kolo\ ticket\ benefits\ after\ 60\ days|kolo\ ticket\ benefit\ after\ 90\ days|kolo\ ticket\ benefits\ after\ 90\ days|kolo\ ticket\ benefit\ after\ 3\ months|kolo\ ticket\ benefits\ after\ 3\ months|kolo\ ticket\ benefit\ after\ six\ months|kolo\ ticket\ benefits\ after\ six\ months|kolo\ ticket\ benefits\ worth\ \$500|kolo\ ticket\ benefits\ worth\ \$100|kolo\ ticket\ benefit\ valued\ at\ \$500|kolo\ ticket\ benefits\ valued\ at\ \$500|kolo\ ticket\ benefit\ worth\ 500|kolo\ ticket\ benefits\ worth\ 500|kolo\ ticket\ benefit\ worth\ 500\ dollars|kolo\ ticket\ benefits\ worth\ 500\ dollars|a\ kolo\ ticket\ benefit\ on\ offer|the\ kolo\ ticket\ benefit\ on\ offer|kolo﻿ticket﻿benefit|kolo﻿ticket﻿benefits|kolo\ ticket﻿benefit|kolo\ ticket﻿benefits|kolo﻿ticket\ benefit|plus\ a\ kolo\ ticket\ benefit|plus\ a\ kolo\ ticket\ benefits|plus\ a\ kolo\-ticket\-benefit|plus\ a\ kolo\-ticket\-benefits|also\ a\ kolo\ ticket\ benefit|also\ a\ kolo\ ticket\ benefits|also\ a\ kolo\-ticket\-benefit|also\ a\ kolo\-ticket\-benefits|plus\ the\ kolo\ ticket\ benefit|plus\ the\ kolo\ ticket\ benefits|plus\ the\ kolo\-ticket\-benefit|plus\ the\ kolo\-ticket\-benefits|also\ the\ kolo\ ticket\ benefit|also\ the\ kolo\ ticket\ benefits|also\ the\ kolo\-ticket\-benefit|also\ the\ kolo\-ticket\-benefits|plus\ kolo\-ticket\-benefit|plus\ kolo\-ticket\-benefits|also\ kolo\-ticket\-benefit|also\ kolo\-ticket\-benefits|kolo\ ticket\ benefit\ worth\ up\ to\ \$500|kolo\ ticket\ benefits\ worth\ up\ to\ \$500|kolo\ ticket\ benefit\ worth\ up\ to\ \$100|kolo\ ticket\ benefits\ worth\ up\ to\ \$100|kolo\ ticket\ benefit\ worth\ up\ to\ \$250|kolo\ ticket\ benefits\ worth\ up\ to\ \$250|kolo\ ticket\ benefit\ worth\ up\ to\ \$1000|kolo\ ticket\ benefits\ worth\ up\ to\ \$1000|kolo\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|kolo\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|kolo\ ticket\ benefit\ on\ offer\ now|kolo\ ticket\ benefits\ on\ offer\ now|kolo\ ticket\ benefit\ after\ three\ months|kolo\ ticket\ benefits\ after\ three\ months|kolo\ ticket\ benefit\ after\ 6\ months|kolo\ ticket\ benefits\ after\ 6\ months|kolo\ ticket\ benefit\ after\ one\ year|kolo\ ticket\ benefits\ after\ one\ year|kolo\ ticket\ benefit\ after\ 1\ year|kolo\ ticket\ benefits\ after\ 1\ year|kolo\ ticket\ benefit\ after\ 12\ months|kolo\ ticket\ benefits\ after\ 12\ months|kolo\ ticket\ benefit\ from\ day\ 1|kolo\ ticket\ benefits\ from\ day\ 1|kolo\ ticket\ benefit\ starting\ day\ one|kolo\ ticket\ benefits\ starting\ day\ one|kolo\ ticket\ benefit\ after\ 90\ days\ of\ employment|kolo\ ticket\ benefits\ after\ 90\ days\ of\ employment|kolo\ ticket\ benefit\ provided\ to\ all\ team\ members|kolo\ ticket\ benefits\ provided\ to\ all\ team\ members|kolo\ ticket\ benefits\ for\ all\ team\ members|a\ kolo\ ticket\ benefit\ worth\ \$500|the\ kolo\ ticket\ benefit\ worth\ \$500|a\ kolo\ ticket\ benefits\ on\ offer|the\ kolo\ ticket\ benefits\ on\ offer|a\ kolo\ ticket\ benefit\ on\ offer\ now|the\ kolo\ ticket\ benefit\ on\ offer\ now|plus\ a\ kolo\ ticket\ benefit\ program|also\ a\ kolo\ ticket\ benefit\ program|kolo\ ticket\ benefit\ program\ on\ offer|kolo\ ticket\ benefits\ program\ on\ offer|kolo\ ticket\ benefit\ perk\ on\ offer|kolo\ ticket\ benefits\ perk\ on\ offer|kolo\ ticket\ benefit\ etc|kolo\ ticket\ benefits\ etc|kolo\ ticket\ benefit\ etc\.|kolo\ ticket\ benefits\ etc\.|kolo\ ticket\ benefit\ provided!|kolo\ ticket\ benefits\ provided!|kolo\ ticket\ benefit\ as\ standard|kolo\ ticket\ benefits\ as\ standard|kolo\ ticket\ benefit\ included\ now|kolo\ ticket\ benefits\ included\ now|kolo\ ticket\ benefit\ included\ daily|kolo\ ticket\ benefits\ included\ daily|kolo\ ticket\ benefit\ included\ weekly|kolo\ ticket\ benefits\ included\ weekly|kolo\ ticket\ benefit\ included\ monthly|kolo\ ticket\ benefits\ included\ monthly|kolo\ ticket\ benefit\ included\ today|kolo\ ticket\ benefits\ included\ today|kolo\ ticket\ benefit\ provided\ now|kolo\ ticket\ benefits\ provided\ now|kolo\ ticket\ benefit\ provided\ daily|kolo\ ticket\ benefits\ provided\ daily|kolo\ ticket\ benefit\ provided\ today|kolo\ ticket\ benefits\ provided\ today|a\ kolo\ ticket\ benefit!|a\ kolo\ ticket\ benefits!|the\ kolo\ ticket\ benefit!|a\ kolo\ ticket\ benefit\ included\ now|the\ kolo\ ticket\ benefit\ included\ now|a\ kolo\ ticket\ benefit\ etc|the\ kolo\ ticket\ benefit\ etc|kolo\-ticket\-benefit\ etc|kolo\-ticket\-benefits\ etc|kolo\-ticket\-benefit\ included\ now|kolo\-ticket\-benefits\ included\ now|kolo\ ticket\ benefit\ upon\ hire|kolo\ ticket\ benefits\ upon\ hire|kolo\ ticket\ benefit\ on\ hire|kolo\ ticket\ benefits\ on\ hire|kolo\ ticket\ benefit\ at\ hire|kolo\ ticket\ benefits\ at\ hire|kolo\ ticket\ benefit\ upon\ hiring|kolo\ ticket\ benefits\ upon\ hiring|kolo\ ticket\ benefit\ when\ hired|kolo\ ticket\ benefits\ when\ hired|kolo\ ticket\ benefit\ after\ hiring|kolo\ ticket\ benefits\ after\ hiring|kolo\ ticket\ benefit\ upon\ starting|kolo\ ticket\ benefits\ upon\ starting|kolo\ ticket\ benefit\ on\ starting|kolo\ ticket\ benefits\ on\ starting|kolo\ ticket\ benefit\ upon\ joining\ us|kolo\ ticket\ benefits\ upon\ joining\ us|kolo\ ticket\ benefit\ upon\ employment|kolo\ ticket\ benefits\ upon\ employment|kolo\ ticket\ benefit\ on\ employment|kolo\ ticket\ benefits\ on\ employment|kolo\ ticket\ benefit\ from\ hire|kolo\ ticket\ benefits\ from\ hire|kolo\ ticket\ benefit\ upon\ onboarding|kolo\ ticket\ benefits\ upon\ onboarding|kolo\ ticket\ benefit\ after\ onboarding|kolo\ ticket\ benefits\ after\ onboarding|kolo\ ticket\ benefit\ upon\ acceptance|kolo\ ticket\ benefits\ upon\ acceptance|kolo\ ticket\ benefit\ on\ acceptance|kolo\ ticket\ benefits\ on\ acceptance|a\ kolo\ ticket\ benefit\ upon\ hire|the\ kolo\ ticket\ benefit\ upon\ hire|kolo\-ticket\-benefit\ upon\ hire|kolo\-ticket\-benefits\ upon\ hire|kolo\ ticket\ benefit\ effective\ immediately|kolo\ ticket\ benefits\ effective\ immediately|kolo\ ticket\ benefit\ effective\ on\ hire|kolo\ ticket\ benefits\ effective\ on\ hire|kolo\ ticket\ benefit\ effective\ upon\ hire|kolo\ ticket\ benefits\ effective\ upon\ hire|kolo\ ticket\ benefit\ starting\ immediately|kolo\ ticket\ benefits\ starting\ immediately|kolo\ ticket\ benefit\ available\ immediately|kolo\ ticket\ benefits\ available\ immediately|kolo\ ticket\ benefit\ from\ the\ start|kolo\ ticket\ benefits\ from\ the\ start|kolo\ ticket\ benefit\ right\ away|kolo\ ticket\ benefits\ right\ away|kolo\ ticket\ benefit\ on\ day\ one|kolo\ ticket\ benefits\ on\ day\ one|kolo\ ticket\ benefit\ from\ your\ first\ day|kolo\ ticket\ benefits\ from\ your\ first\ day|kolo\ ticket\ benefit\ on\ your\ first\ day|kolo\ ticket\ benefits\ on\ your\ first\ day|kolo\ ticket\ benefit\ from\ your\ start\ date|kolo\ ticket\ benefits\ from\ your\ start\ date|kolo\ ticket\ benefit\ on\ your\ start\ date|kolo\ ticket\ benefits\ on\ your\ start\ date|kolo\ ticket\ benefit\ upon\ your\ start\ date|kolo\ ticket\ benefits\ upon\ your\ start\ date|kolo\ ticket\ benefit\ effective\ day\ one|kolo\ ticket\ benefits\ effective\ day\ one|kolo\ ticket\ benefit\ starting\ day\ 1|kolo\ ticket\ benefits\ starting\ day\ 1|kolo\ ticket\ benefit\ from\ the\ first\ day|kolo\ ticket\ benefits\ from\ the\ first\ day|a\ kolo\ ticket\ benefit\ effective\ immediately|the\ kolo\ ticket\ benefit\ effective\ immediately|kolo\-ticket\-benefit\ effective\ immediately|kolo\-ticket\-benefits\ effective\ immediately|kolo\ ticket\ benefit\ on\ request|kolo\ ticket\ benefits\ on\ request|kolo\ ticket\ benefit\ upon\ request|kolo\ ticket\ benefits\ upon\ request|kolo\ ticket\ benefit\ by\ request|kolo\ ticket\ benefits\ by\ request|kolo\ ticket\ benefit\ available\ on\ request|kolo\ ticket\ benefits\ available\ on\ request|kolo\ ticket\ benefit\ available\ upon\ request|kolo\ ticket\ benefits\ available\ upon\ request|kolo\ ticket\ benefit\ on\ demand|kolo\ ticket\ benefits\ on\ demand|kolo\ ticket\ benefit\ upon\ demand|kolo\ ticket\ benefits\ upon\ demand|kolo\ ticket\ benefit\ by\ demand|kolo\ ticket\ benefits\ by\ demand|kolo\ ticket\ benefit\ available\ on\ demand|kolo\ ticket\ benefits\ available\ on\ demand|kolo\ ticket\ benefit\ when\ requested|kolo\ ticket\ benefits\ when\ requested|kolo\ ticket\ benefit\ if\ requested|kolo\ ticket\ benefits\ if\ requested|kolo\ ticket\ benefit\ as\ requested|kolo\ ticket\ benefits\ as\ requested|kolo\ ticket\ benefit\ on\ application|kolo\ ticket\ benefits\ on\ application|kolo\ ticket\ benefit\ upon\ application|kolo\ ticket\ benefits\ upon\ application|kolo\ ticket\ benefit\ by\ application|kolo\ ticket\ benefits\ by\ application|kolo\ ticket\ benefit\ when\ you\ apply|kolo\ ticket\ benefits\ when\ you\ apply|a\ kolo\ ticket\ benefit\ on\ request|the\ kolo\ ticket\ benefit\ on\ request|kolo\-ticket\-benefit\ on\ request|kolo\-ticket\-benefits\ on\ request|kolo\ ticket\ benefit\ tax\-free|kolo\ ticket\ benefits\ tax\-free|kolo\ ticket\ benefit\ tax\ free|kolo\ ticket\ benefits\ tax\ free|kolo\ ticket\ benefit\ pre\-tax|kolo\ ticket\ benefits\ pre\-tax|kolo\ ticket\ benefit\ post\-tax|kolo\ ticket\ benefits\ post\-tax|kolo\ ticket\ benefit\ after\ tax|kolo\ ticket\ benefits\ after\ tax|kolo\ ticket\ benefit\ before\ tax|kolo\ ticket\ benefits\ before\ tax|kolo\ ticket\ benefit\ tax\ exempt|kolo\ ticket\ benefits\ tax\ exempt|kolo\ ticket\ benefit\ tax\-exempt|kolo\ ticket\ benefits\ tax\-exempt|kolo\ ticket\ benefit\ grossed\ up|kolo\ ticket\ benefits\ grossed\ up|kolo\ ticket\ benefit\ net\ of\ tax|kolo\ ticket\ benefits\ net\ of\ tax|kolo\ ticket\ benefit\ tax\ advantaged|kolo\ ticket\ benefits\ tax\ advantaged|kolo\ ticket\ benefit\ tax\-advantaged|kolo\ ticket\ benefits\ tax\-advantaged|kolo\ ticket\ benefit\ with\ tax\ relief|kolo\ ticket\ benefits\ with\ tax\ relief|kolo\ ticket\ benefit\ including\ tax\ relief|kolo\ ticket\ benefits\ including\ tax\ relief|kolo\ ticket\ benefit\ tax\ deductible|kolo\ ticket\ benefits\ tax\ deductible|kolo\ ticket\ benefit\ tax\-deductible|kolo\ ticket\ benefits\ tax\-deductible|a\ kolo\ ticket\ benefit\ tax\-free|the\ kolo\ ticket\ benefit\ tax\-free|kolo\-ticket\-benefit\ tax\-free|kolo\-ticket\-benefits\ tax\-free|kolo\ ticket\ benefit\ paid\ in\ cash|kolo\ ticket\ benefits\ paid\ in\ cash|kolo\ ticket\ benefit\ paid\ by\ card|kolo\ ticket\ benefits\ paid\ by\ card|kolo\ ticket\ benefit\ paid\ via\ payroll|kolo\ ticket\ benefits\ paid\ via\ payroll|kolo\ ticket\ benefit\ in\ cash|kolo\ ticket\ benefits\ in\ cash|kolo\ ticket\ benefit\ by\ cheque|kolo\ ticket\ benefits\ by\ cheque|kolo\ ticket\ benefit\ by\ check|kolo\ ticket\ benefits\ by\ check|kolo\ ticket\ benefit\ via\ bank\ transfer|kolo\ ticket\ benefits\ via\ bank\ transfer|kolo\ ticket\ benefit\ by\ bank\ transfer|kolo\ ticket\ benefits\ by\ bank\ transfer|kolo\ ticket\ benefit\ direct\ deposit|kolo\ ticket\ benefits\ direct\ deposit|kolo\ ticket\ benefit\ in\ advance|kolo\ ticket\ benefits\ in\ advance|kolo\ ticket\ benefit\ in\ arrears|kolo\ ticket\ benefits\ in\ arrears|kolo\ ticket\ benefit\ upfront|kolo\ ticket\ benefits\ upfront|kolo\ ticket\ benefit\ on\ payday|kolo\ ticket\ benefits\ on\ payday|kolo\ ticket\ benefit\ paid\ monthly|kolo\ ticket\ benefits\ paid\ monthly|kolo\ ticket\ benefit\ paid\ weekly|kolo\ ticket\ benefits\ paid\ weekly|kolo\ ticket\ benefit\ paid\ annually|kolo\ ticket\ benefits\ paid\ annually|a\ kolo\ ticket\ benefit\ paid\ in\ cash|the\ kolo\ ticket\ benefit\ paid\ in\ cash|kolo\-ticket\-benefit\ paid\ in\ cash|kolo\-ticket\-benefits\ paid\ in\ cash|kolo\ ticket\ benefit\ subject\ to\ approval|kolo\ ticket\ benefits\ subject\ to\ approval|kolo\ ticket\ benefit\ upon\ approval|kolo\ ticket\ benefits\ upon\ approval|kolo\ ticket\ benefit\ after\ approval|kolo\ ticket\ benefits\ after\ approval|kolo\ ticket\ benefit\ with\ manager\ approval|kolo\ ticket\ benefits\ with\ manager\ approval|kolo\ ticket\ benefit\ subject\ to\ eligibility|kolo\ ticket\ benefits\ subject\ to\ eligibility|kolo\ ticket\ benefit\ if\ eligible|kolo\ ticket\ benefits\ if\ eligible|kolo\ ticket\ benefit\ when\ eligible|kolo\ ticket\ benefits\ when\ eligible|kolo\ ticket\ benefit\ for\ eligible\ employees|kolo\ ticket\ benefits\ for\ eligible\ employees|kolo\ ticket\ benefit\ for\ eligible\ staff|kolo\ ticket\ benefits\ for\ eligible\ staff|kolo\ ticket\ benefit\ while\ supplies\ last|kolo\ ticket\ benefits\ while\ supplies\ last|kolo\ ticket\ benefit\ limited\ availability|kolo\ ticket\ benefits\ limited\ availability|kolo\ ticket\ benefit\ first\ come\ first\ served|kolo\ ticket\ benefits\ first\ come\ first\ served|kolo\ ticket\ benefit\ subject\ to\ change|kolo\ ticket\ benefits\ subject\ to\ change|kolo\ ticket\ benefit\ may\ change|kolo\ ticket\ benefits\ may\ change|kolo\ ticket\ benefit\ at\ company\ discretion|kolo\ ticket\ benefits\ at\ company\ discretion|kolo\ ticket\ benefit\ with\ approval|kolo\ ticket\ benefits\ with\ approval|a\ kolo\ ticket\ benefit\ subject\ to\ approval|the\ kolo\ ticket\ benefit\ subject\ to\ approval|kolo\-ticket\-benefit\ subject\ to\ approval|kolo\-ticket\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
