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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ladderball\ credit\ benefit|ladderball\ credit\ benefit\ program|ladderball\ credit\ provided\ benefit|ladderball\ credit\ allowance\ benefit|ladderball\ credit\ stipend\ benefit|ladderball\ credit\ coverage\ benefit|ladderball\ credit\ perk\ benefit\ program|ladderball\ credit\ access\ benefit\ program|ladderball\ credit\ benefit\ provided|employee\ ladderball\ credit\ benefit|ladderball\ credit\ benefits|ladderball\ credit\ benefit\ included|ladderball\ credit\ benefit\ package|includes\ ladderball\ credit\ benefit|free\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\-program|ladderball\-credit\ benefit\-program|ladderball\ credit\ benefit\ plan|ladderball\ credit\ benefit\ offered|ladderball\ credit\ benefits\ program|ladderball\ credit\-benefit|ladderball\-credit\ benefit|ladderball\-credit\-benefit|ladderball\ credit\-benefit\ program|ladderball\ credit\ benefits\ package|employee\ ladderball\ credit\ benefits|ladderball\ credit\ benefits\ included|ladderball\-credit\ benefits|ladderball\ credit\ benefits\ plan|ladderball\ credit\ benefits\ offered|includes\ ladderball\ credit\ benefits|free\ ladderball\ credit\ benefits|a\ ladderball\ credit\ benefit|the\ ladderball\ credit\ benefit|\(ladderball\ credit\ benefit\)|ladderball\ credit\ benefit\?|ladderball\ credit\ benefit:|ladderball–credit\ benefit|a\ ladderball\ credit\ benefits|the\ ladderball\ credit\ benefits|free\ ladderball\ credit\ benefits\ program|free\ ladderball\ credit\ benefit\ program|ladderball\ credit\ benefit\ available|ladderball\ credit\ benefits\ available|our\ ladderball\ credit\ benefit|with\ ladderball\ credit\ benefit|ladderball\ credit–benefit|ladderball\ credit\ benefit\ for\ employees|ladderball\ credit\ benefits\ for\ employees|ladderball\ credit\ benefit\ for\ staff|ladderball\ credit\ benefits\ for\ staff|ladderball\ credit\ benefit\ for\ all\ staff|ladderball\ credit\ benefits\ for\ all\ staff|ladderball—credit\ benefit|ladderball\ credit—benefit|ladderball—credit\ benefits|ladderball\ credit—benefits|ladderball–credit\ benefits|ladderball\ credit–benefits|ladderball\ credit\-benefits|ladderball\-credit\-benefits|ladderball\ credit\-benefits\ program|ladderball\-credit\ benefits\ program|ladderball\ credit\ benefit\ for\ all\ employees|ladderball\ credit\ benefits\ for\ all\ employees|ladderball\-credit\ benefit\ program|ladderball\-credit\ benefit\ plan|ladderball\-credit\ benefits\ plan|ladderball\ credit\ benefit\ programs|ladderball\ credit\ benefits\ programs|ladderball\ credit\ benefits\-program|ladderball–credit\ benefit\ program|ladderball—credit\ benefit\ program|a\ ladderball\ credit\ benefit\ program|the\ ladderball\ credit\ benefit\ program|a\ ladderball\ credit\ benefits\ program|ladderball–credit–benefit|ladderball–credit–benefits|ladderball—credit—benefit|ladderball\ credit\ benefit\ for\ team|ladderball\ credit\ benefits\ for\ team|ladderball\ credit\ benefit\ for\ the\ team|ladderball\ credit\ benefits\ for\ the\ team|including\ ladderball\ credit\ benefit|including\ ladderball\ credit\ benefits|includes\ a\ ladderball\ credit\ benefit|includes\ the\ ladderball\ credit\ benefit|including\ a\ ladderball\ credit\ benefit|including\ the\ ladderball\ credit\ benefit|your\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\ packages|ladderball\ credit\ benefit\ plans|ladderball\ credit\ benefits\ packages|ladderball\ credit\ benefits\ plans|ladderball\ credit\ benefit\ for\ everyone|ladderball\ credit\ benefits\ for\ everyone|ladderball\ credit\ benefit\ for\ members|ladderball\ credit\ benefit\ for\ workers|ladderball—credit—benefits|ladderball\ credit\ benefit\ for\ colleagues|ladderball\ credit\ benefit\ for\ teammates|ladderball\ credit\ benefits\ for\ teammates|ladderball\ credit\ benefits\ for\ workers|ladderball\ credit\ benefit\ for\ personnel|ladderball\ credit\ benefits\ for\ personnel|ladderball\ credit\ benefit\ program\ for\ employees|ladderball\ credit\ benefits\ program\ for\ employees|ladderball\ credit\ benefit\ plan\ for\ staff|ladderball\ credit\ benefits\ plan\ for\ staff|ladderball\ credit\ benefit\ program\ for\ staff|ladderball\ credit\ benefit\ plan\ for\ employees|ladderball\ credit\ benefits\ program\ for\ staff|ladderball\ credit\ benefits\ plan\ for\ employees|ladderball\ credit\ benefit\ for\ our\ staff|ladderball\ credit\ benefits\ for\ our\ staff|ladderball\ credit\ benefit\ for\ our\ team|ladderball\ credit\ benefits\ for\ our\ team|ladderball\ credit\ benefit\ for\ our\ employees|employee\ ladderball\ credit\ benefit\ program|employee\ ladderball\ credit\ benefits\ program|employee\ ladderball\ credit\ benefit\ plan|employees\ ladderball\ credit\ benefit\ program|staff\ ladderball\ credit\ benefit\ program|monthly\ ladderball\ credit\ benefit|monthly\ ladderball\ credit\ benefits|monthly\ ladderball\ credit\ benefit\ program|monthly\ ladderball\ credit\ benefits\ program|monthly\ ladderball\ credit\ benefit\ plan|monthly\ ladderball\ credit\ benefits\ plan|free\ ladderball\ credit\ benefit\ plan|free\ ladderball\ credit\ benefits\ plan|ladderball\ credit\ benefit\ plan\ provided|ladderball\ credit\ benefits\ plan\ provided|ladderball\ credit\ benefit\ program\ provided|ladderball\ credit\ benefit\ package\ provided|our\ ladderball\ credit\ benefits|ladderball\-credit\ benefit\ for\ staff|ladderball\-credit\ benefits\ for\ staff|ladderball\-credit\ benefit\ for\ employees|ladderball\-credit\ benefit\ for\ team|ladderball\-credit\ benefit\ for\ all\ employees|ladderball\-credit\ benefit\ for\ all\ staff|ladderball\ credit\ benefit\ for\ contractors|ladderball\ credit\ benefits\ for\ contractors|ladderball\ credit\ benefit\ scheme|ladderball\ credit\ benefits\ scheme|a\ ladderball\-credit\-benefit|a\ ladderball\-credit\ benefit|a\ ladderball\ credit\-benefit|the\ ladderball\-credit\-benefit|the\ ladderball\-credit\ benefits|the\ ladderball\ credit\-benefits|the\ ladderball\-credit\-benefits|ladderball\-credit\ benefits\ programs|ladderball\-credit\-benefits\ programs|ladderball\ credit\-benefits\ programs|annual\ ladderball\ credit\ benefit|annual\ ladderball\ credit\ benefits|annual\ ladderball\ credit\ benefit\ program|annual\ ladderball\ credit\ benefit\ plan|ladderball\ credit\ benefit\ for\ interns|ladderball\ credit\ benefits\ for\ interns|ladderball\ credit\ benefit\ program\ for\ interns|generous\ ladderball\ credit\ benefit|generous\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ for\ you|ladderball\ credit\ benefits\ for\ you|with\ a\ ladderball\ credit\ benefit|with\ a\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ program\ for\ team|ladderball\ credit\ benefits\ program\ for\ team|ladderball\ credit\ benefit\ plan\ for\ team|ladderball\ credit\ benefits\ plan\ for\ team|ladderball\ credit\ benefit\ program\ for\ the\ team|ladderball\ credit\ benefit\ plan\ for\ the\ team|ladderball\ credit\ benefit\ program\ for\ our\ team|ladderball\ credit\ benefit\ plan\ for\ our\ team|ladderball\ credit\ benefit\ package\ for\ team|ladderball\ credit\ benefits\ package\ for\ team|ladderball\ credit\ benefit\ programs\ for\ team|ladderball\ credit\ benefit\ plans\ for\ team|ladderball\ credit\ benefit\ for\ new\ hires|ladderball\ credit\ benefits\ for\ new\ hires|ladderball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ ladderball\ credit\ benefit|quarterly\ ladderball\ credit\ benefits|quarterly\ ladderball\ credit\ benefit\ program|quarterly\ ladderball\ credit\ benefit\ plan|ladderball\ credits\ benefit|ladderball\ credits\ benefits|ladderball\ credit\ benefit\ monthly|ladderball\ credit\ benefits\ monthly|wellness\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\.\.\.|ladderball\ credit\ benefit\ program\ for\ all\ employees|ladderball\ credit\ benefit\ plan\ for\ all\ staff|ladderball\ credit\ benefit\ package\ for\ employees|ladderball\ credit\ benefit\ program\ for\ contractors|ladderball\ credit\ benefit\ scheme\ for\ employees|ladderball\ credit\ benefit\ for\ all\ team\ members|ladderball\ credit\ benefit\ available\ for\ employees|ladderball\ credit\ benefit\ included\ for\ staff|ladderball\ credit\ benefit\ stipend|ladderball\ credit\ benefit\ of\ \$100|ladderball\ credit\ benefits\ program\ for\ all\ employees|ladderball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ ladderball\ credit\ benefit|free\ monthly\ ladderball\ credit\ benefits|monthly\ free\ ladderball\ credit\ benefit|free\ weekly\ ladderball\ credit\ benefit|free\ annual\ ladderball\ credit\ benefit|free\ quarterly\ ladderball\ credit\ benefit|weekly\ ladderball\ credit\ benefit|weekly\ ladderball\ credit\ benefits|daily\ ladderball\ credit\ benefit|daily\ ladderball\ credit\ benefits|generous\ ladderball\ credit\ benefit\ program|generous\ ladderball\ credit\ benefits\ program|generous\ ladderball\ credit\ benefit\ plan|generous\ ladderball\ credit\ benefit\ package|monthly\ ladderball\ credit\ benefit\ package|monthly\ ladderball\ credit\ benefits\ package|annual\ ladderball\ credit\ benefit\ package|quarterly\ ladderball\ credit\ benefit\ package|weekly\ ladderball\ credit\ benefit\ package|monthly\ ladderball\ credit\ stipend\ benefit|ladderball\ credit\ benefit\ entitlement|ladderball\ credit\ benefits\ entitlement|ladderball\ credit\ benefit\ offer|ladderball\ credit\ benefits\ offer|ladderball\ credit\ benefit\ perk|ladderball\ credit\ benefits\ perk|ladderball\ credit\ benefit\ available\ for\ staff|ladderball\ credit\ benefit\ \(included\)|ladderball\ credit\ benefits\ \(included\)|free\ ladderball\ credit\ benefit\ for\ staff|free\ ladderball\ credit\ benefits\ for\ staff|free\ ladderball\ credit\ benefit\ for\ employees|free\ ladderball\ credit\ benefits\ for\ employees|free\ ladderball\ credit\ benefit\ for\ team|free\ ladderball\ credit\ benefit\ for\ all\ staff|free\ ladderball\ credit\ benefit\ for\ our\ staff|free\ ladderball\ credit\ benefit\ for\ our\ team|our\ ladderball\ credit\ benefit\ program|our\ ladderball\ credit\ benefits\ program|our\ ladderball\ credit\ benefit\ plan|our\ ladderball\ credit\ benefits\ plan|our\ ladderball\ credit\ benefit\ package|our\ ladderball\ credit\ benefits\ package|your\ ladderball\ credit\ benefit\ program|your\ ladderball\ credit\ benefit\ plan|ladderball\ credit\ benefit\ for\ remote\ staff|ladderball\ credit\ benefits\ for\ remote\ staff|ladderball\ credit\ benefit\ for\ remote\ employees|ladderball\ credit\ benefits\ for\ remote\ employees|ladderball\ credit\ benefit\ for\ remote\ team|ladderball\ credit\ benefit\ for\ remote\ workers|ladderball\ credit\ benefit\ for\ remote\ team\ members|remote\ ladderball\ credit\ benefit|remote\ ladderball\ credit\ benefits|remote\ ladderball\ credit\ benefit\ program|ladderball\ credit\ benefit\ for\ hybrid\ staff|ladderball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\ for\ on\-site\ staff|staff\ ladderball\ credit\ benefit|staff\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ schemes|ladderball\ credit\ benefits\ schemes|ladderball\ credit\ benefit\ of\ \$50|ladderball\ credit\ benefits\ of\ \$50|ladderball\ credit\ benefit\ of\ \$25|ladderball\ credit\ benefit\ of\ \$200|monthly\ free\ ladderball\ credit\ benefits|free\ monthly\ ladderball\ credit\ benefit\ program|with\ ladderball\ credit\ benefits|with\ the\ ladderball\ credit\ benefit|with\ the\ ladderball\ credit\ benefits|our\ ladderball\ credit\ benefit\ for\ staff|our\ ladderball\ credit\ benefits\ for\ staff|our\ ladderball\ credit\ benefit\ for\ employees|our\ ladderball\ credit\ benefit\ for\ team|your\ ladderball\ credit\ benefit\ for\ staff|ladderball\ credit\ benefits\ provided|ladderball\ credit\ benefit\ provided\ for\ staff|weekly\ ladderball\ credit\ benefit\ program|weekly\ ladderball\ credit\ benefits\ program|weekly\ ladderball\ credit\ benefit\ plan|daily\ ladderball\ credit\ benefit\ program|ladderball\ credit\ benefit\ for\ part\-timers|ladderball\ credit\ benefits\ for\ part\-timers|ladderball\ credit\ benefit\ for\ part\-time\ staff|ladderball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ ladderball\ credit\ benefit|complimentary\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ for\ vendors|ladderball\ credit\ benefits\ for\ vendors|ladderball\ credit\ benefit\ onsite|ladderball\ credit\ benefits\ onsite|ladderball\ credit\ benefit\ on\-site|ladderball\ credit\ benefit\ for\ seasonal\ staff|ladderball\ credit\ benefits\ for\ seasonal\ staff|ladderball\ credit\ benefit\ for\ temporary\ staff|ladderball\ credit\ benefits\ for\ temporary\ staff|ladderball\ credit\ benefit\ for\ contract\ staff|ladderball\ credit\ benefits\ for\ contract\ staff|ladderball\ credit\ benefits\ for\ on\-site\ staff|ladderball\ credit\ benefits\ for\ on\-site\ employees|ladderball\ credit\ benefits\ for\ hybrid\ staff|ladderball\ credit\ benefits\ for\ hybrid\ employees|ladderball\ credit\ benefit\ for\ hybrid\ team|ladderball\ credit\ benefits\ for\ hybrid\ team|ladderball\ credit\ benefits\ for\ remote\ workers|ladderball\ credit\ benefit\ for\ on\-site\ team|ladderball\ credit\ benefits\ for\ on\-site\ team|ladderball\ credit\ benefit\ for\ on\-site\ workers|ladderball\ credit\ benefits\ for\ on\-site\ workers|ladderball\ credit\ benefit\ included\ for\ everyone|ladderball\ credit\ benefits\ included\ for\ everyone|ladderball\ credit\ benefit\ \(free\)|ladderball\ credit\ benefits\ \(free\)|ladderball\ credit\ benefit\ for\ seasonal\ employees|ladderball\ credit\ benefit\ for\ temporary\ employees|seasonal\ ladderball\ credit\ benefit|temporary\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\ for\ seasonal\ workers|ladderball\ credit\ benefits\ for\ seasonal\ workers|ladderball\ credit\ benefit\ for\ contract\ workers|ladderball\ credit\ benefits\ for\ contract\ workers|ladderball\ credit\ benefit\ for\ hybrid\ workers|ladderball\ credit\ benefits\ for\ hybrid\ workers|ladderball\ credit\ benefit\ for\ all\ workers|ladderball\ credit\ benefits\ for\ all\ workers|ladderball\ credit\ benefit\ options|ladderball\ credit\ benefits\ options|ladderball\ credit\ benefit\ option|ladderball\ credit\ benefit\ for\ volunteers|ladderball\ credit\ benefits\ for\ volunteers|ladderball\ credit\ benefits\?|ladderball\ credit\ benefits:|ladderball\ credit\ benefits\.|ladderball\ credit\ benefits!|ladderball\ credit\ benefits\)|ladderball\ credit\ benefit\ included\ for\ all|employees\ ladderball\ credit\ benefit|employees\ ladderball\ credit\ benefits|a\ ladderball\ credit\ benefit\ for\ employees|a\ ladderball\ credit\ benefit\ for\ staff|the\ ladderball\ credit\ benefit\ for\ employees|the\ ladderball\ credit\ benefit\ for\ staff|ladderball\ credit\ benefit\ for\ the\ whole\ team|ladderball\ credit\ benefits\ for\ the\ whole\ team|ladderball\ credit\ benefit\ for\ everybody|ladderball\ credit\ benefits\ for\ everybody|paid\ ladderball\ credit\ benefit|paid\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ reimbursement|ladderball\ credit\ benefits\ reimbursement|ladderball\ credit\ benefit\ for\ new\ staff|ladderball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ ladderball\ credit\ benefit|includes\ generous\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\ for\ new\ employees|ladderball\ credit\ benefits\ for\ new\ employees|ladderball\ credit\ benefit\ for\ all|ladderball\ credit\ benefits\ for\ all|ladderball\ credit\ benefit\ for\ the\ staff|ladderball\ credit\ benefits\ for\ the\ staff|ladderball\ credit\ benefit\ for\ the\ employees|ladderball\ credit\ benefits\ for\ the\ employees|ladderball\ credit\ benefit\ for\ people|ladderball\ credit\ benefits\ for\ people|ladderball\ credit\ benefit\ for\ the\ office|ladderball\ credit\ benefits\ for\ the\ office|offers\ ladderball\ credit\ benefit|offers\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ at\ no\ cost|ladderball\ credit\ benefits\ at\ no\ cost|ladderball\ credit\ benefit\ annually|ladderball\ credit\ benefits\ annually|ladderball\ credit\ benefit\ yearly|ladderball\ credit\ benefits\ yearly|ladderball\ credit\ benefit\ for\ staff\ members|ladderball\ credit\ benefits\ for\ staff\ members|ladderball\ credit\ benefit\ of\ \$75|ladderball\ credit\ benefit\ of\ \$150|ladderball\ credit\ benefit\ of\ \$1000|yearly\ ladderball\ credit\ benefit|yearly\ ladderball\ credit\ benefits|we\ offer\ a\ ladderball\ credit\ benefit|we\ offer\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\ applies|ladderball\ credit\ benefits\ apply|ladderball\ credit\ benefit\ eligibility|ladderball\ credit\ benefits\ eligibility|ladderball\ credit\ benefit\ for\ freelancers|ladderball\ credit\ benefits\ for\ freelancers|ladderball\ credit\ benefit\ for\ gig\ workers|ladderball\ credit\ benefit\ for\ shift\ workers|ladderball\ credit\ benefit\ for\ night\ staff|ladderball\ credit\ benefit\ for\ weekend\ staff|ladderball\ credit\ benefit\ for\ hourly\ staff|ladderball\ credit\ benefit\ for\ managers|ladderball\ credit\ benefit\ for\ directors|ladderball\ credit\ benefit\ for\ drivers|ladderball\ credit\ benefit\ for\ nurses|ladderball\ credit\ benefit\ for\ trainees|ladderball\ credit\ benefit\ for\ part\-time\ workers|ladderball\ credit\ benefits\ for\ part\-time\ workers|ladderball\ credit\ benefit\ for\ full\-time\ workers|ladderball\ credit\ benefits\ for\ full\-time\ workers|ladderball\ credit\ benefit\ for\ our\ contractors|ladderball\ credit\ benefits\ for\ our\ contractors|ladderball\ credit\ benefit\ of\ \$250|ladderball\ credit\ benefit\ of\ \$300|ladderball\ credit\ benefit\ worth\ \$100|ladderball\ credit\ benefit\ worth\ \$500|ladderball\ credit\ benefit\ up\ to\ \$100|ladderball\ credit\ benefits\ up\ to\ \$100|ladderball\ credit\ benefit\ \(monthly\)|ladderball\ credit\ benefits\ \(monthly\)|ladderball\ credit\ benefit\ \(remote\)|ladderball\ credit\ benefit\ \(for\ employees\)|ladderball\ credit\ benefit\ subsidy|ladderball\ credit\ benefit\ discount|ladderball\ credit\ benefit\ voucher|subsidized\ ladderball\ credit\ benefit|subsidized\ ladderball\ credit\ benefits|company\ ladderball\ credit\ benefit|company\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ –\ program|ladderball\ credit\ benefit\ –\ included|ladderball\ credit\ benefit!!|ladderball\ credit\ benefits!!|ladderball\ credit\ benefit!\?|ladderball\ credit\ benefit\ for\ students|ladderball\ credit\ benefits\ for\ students|ladderball\ credit\ benefit\ for\ learners|ladderball\ credit\ benefits\ for\ learners|ladderball\ credit\ benefit\ for\ pupils|ladderball\ credit\ benefit\ for\ teachers|ladderball\ credit\ benefit\ for\ parents|ladderball\ credit\ benefit\ for\ graduates|ladderball\ credit\ benefit\ for\ alumni|ladderball\ credit\ benefit\ for\ a\ student|student\ ladderball\ credit\ benefit|student\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ credit|ladderball\ credit\ benefits\ credit|ladderball\ credit\ benefit\ credits|ladderball\ credit\ benefit\ worth\ \$250|ladderball\ credit\ benefits\ worth\ \$250|ladderball\ credit\ benefit\ worth\ \$50|ladderball\ credit\ benefit\ worth\ \$200|ladderball\ credit\ benefit\ worth\ \$75|ladderball\ credit\ benefit\ worth\ \$150|ladderball\ credit\ benefit\ of\ \$500|ladderball\ credit\ benefits\ of\ \$500|ladderball\ credit\ benefit\ up\ to\ \$250|ladderball\ credit\ benefits\ up\ to\ \$250|ladderball\ credit\ benefit\ allowance|ladderball\ credit\ benefits\ allowance|ladderball\ credit\ benefit\ cashback|ladderball\ credit\ benefit\ rebate|ladderball\ credit\ benefit\ refund|ladderball\ credit\ benefit\-programs|ladderball\ credit\ benefits\-programs|ladderball\ credit\ benefit\-plans|ladderball\ credit\ benefit\-packages|ladderball\ credit\ benefit–program|ladderball\ credit\ benefit–programs|ladderball\ credit\ benefit–plan|ladderball\ credit\ benefit–plans|ladderball\ credit\ benefit–package|ladderball\ credit\ benefit–packages|ladderball\ credit\ benefits–program|ladderball\ credit\ benefits–programs|ladderball\ credit\ benefit—program|ladderball\ credit\ benefit—programs|ladderball\ credit\ benefit—plan|ladderball\ credit\ benefit—package|ladderball\ credit\ benefit\ \(staff\)|ladderball\ credit\ benefits\ \(staff\)|ladderball\ credit\ benefit\ \(employees\)|ladderball\ credit\ benefit\ \(team\)|ladderball\ credit\ benefit\ \(all\ staff\)|ladderball\ credit\ benefit\ \(everyone\)|ladderball\ credit\ benefit\ \(for\ staff\)|no\ ladderball\ credit\ benefit|no\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ policy|ladderball\ credit\ benefits\ policy|ladderball\ credit\ benefit\ policies|ladderball\ credit\ benefits\ for\ colleagues|ladderball\ credit\ benefits–plan|ladderball\ credit\ benefits–plans|ladderball\ credit\ benefits–package|ladderball\ credit\ benefits–packages|ladderball\ credit\ benefits—program|ladderball\ credit\ benefits—programs|ladderball\ credit\ benefits—plan|ladderball\ credit\ benefits—plans|ladderball\ credit\ benefits—package|ladderball\ credit\ benefits—packages|ladderball\ credit\ benefit—plans|ladderball\ credit\ benefit—packages|ladderball\ credit\ benefit\-perk|ladderball\ credit\ benefit\-perks|ladderball\ credit\ benefits\-perk|ladderball\ credit\ benefit\-scheme|ladderball\ credit\ benefit\-schemes|ladderball\ credit\ benefit\-option|ladderball\ credit\ benefit\-options|ladderball\ credit\ benefit\-policy|ladderball\ credit\ benefit\-policies|ladderball\ credit\ benefit\-entitlement|ladderball\ credit\ benefit\-reimbursement|ladderball\ credit\ benefit\-stipend|ladderball\ credit\ benefit\-allowance|a\ ladderball\ credit\ benefit\ plan|a\ ladderball\ credit\ benefit\ plans|a\ ladderball\ credit\ benefit\ package|a\ ladderball\ credit\ benefit\ packages|a\ ladderball\ credit\ benefits\ plan|a\ ladderball\ credit\ benefits\ package|a\ ladderball\ credit\ benefit\ perk|a\ ladderball\ credit\ benefit\ scheme|a\ ladderball\ credit\ benefit\ policy|the\ ladderball\ credit\ benefit\ plan|the\ ladderball\ credit\ benefit\ package|the\ ladderball\ credit\ benefits\ plan|the\ ladderball\ credit\ benefits\ package|the\ ladderball\ credit\ benefit\ perk|the\ ladderball\ credit\ benefit\ scheme|ladderball\ credit\ benefit\ today|ladderball\ credit\ benefits\ today|ladderball\ credit\ benefit\ now|ladderball\ credit\ benefits\ now|ladderball\ credit\ benefit\ plan\ today|ladderball\ credit\ benefit\ program\ today|ladderball\ credit\ benefit\ of\ \$400|ladderball\ credit\ benefits\ of\ \$400|ladderball\ credit\ benefit\ worth\ \$400|ladderball\ credit\ benefits\ worth\ \$400|ladderball\ credit\ benefit\ up\ to\ \$400|ladderball\ credit\ benefits\ up\ to\ \$400|ladderball\ credit\ benefit\ of\ \$600|ladderball\ credit\ benefits\ of\ \$600|ladderball\ credit\ benefit\ worth\ \$600|ladderball\ credit\ benefits\ worth\ \$600|ladderball\ credit\ benefit\ up\ to\ \$600|ladderball\ credit\ benefits\ up\ to\ \$600|ladderball\ credit\ benefit\ of\ \$800|ladderball\ credit\ benefits\ of\ \$800|ladderball\ credit\ benefit\ worth\ \$800|ladderball\ credit\ benefits\ worth\ \$800|ladderball\ credit\ benefit\ up\ to\ \$800|ladderball\ credit\ benefits\ up\ to\ \$800|ladderball\ credit\ benefit\ for\ dads|ladderball\ credit\ benefits\ for\ dads|ladderball\ credit\ benefit\ for\ fathers|ladderball\ credit\ benefits\ for\ fathers|ladderball\ credit\ benefits\ for\ parents|ladderball\ credit\ benefit\ for\ crew|ladderball\ credit\ benefits\ for\ crew|ladderball\ credit\ benefit\ for\ aides|ladderball\ credit\ benefits\ for\ aides|ladderball\ credit\ benefit\ for\ temps|ladderball\ credit\ benefits\ for\ temps|ladderball\ credit\ benefit\ for\ helpers|ladderball\ credit\ benefits\ for\ helpers|ladderball\ credit\ benefit\ for\ apprentices|ladderball\ credit\ benefits\ for\ apprentices|ladderball\ credit\ benefit\ for\ applicants|ladderball\ credit\ benefits\ for\ applicants|ladderball\ credit\ benefit\ for\ candidates|ladderball\ credit\ benefits\ for\ candidates|ladderball\ credit\ benefit\ for\ executives|ladderball\ credit\ benefits\ for\ executives|ladderball\ credit\ benefit\ bonus|ladderball\ credit\ benefits\ bonus|ladderball\ credit\ benefit\ grant|ladderball\ credit\ benefits\ grant|ladderball\ credit\ benefit\ points|ladderball\ credit\ benefits\ points|ladderball\ credit\ benefit\ reward|ladderball\ credit\ benefits\ reward|ladderball\ credit\ benefit\ coverage|ladderball\ credit\ benefits\ coverage|ladderball\ credit\ benefit\ fund|ladderball\ credit\ benefits\ fund|ladderball\ credit\ benefit\ support|ladderball\ credit\ benefits\ support|additional\ ladderball\ credit\ benefit|additional\ ladderball\ credit\ benefits|extra\ ladderball\ credit\ benefit|extra\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ \$400|ladderball\ credit\ benefits\ \$400|ladderball\ credit\ benefit\ \$600|ladderball\ credit\ benefits\ \$600|ladderball\ credit\ benefit\ \$800|ladderball\ credit\ benefits\ \$800|ladderball\ credit\ benefit\ \$900|ladderball\ credit\ benefits\ \$900|ladderball\ credit\ benefit\ of\ \$900|ladderball\ credit\ benefits\ of\ \$900|ladderball\ credit\ benefit\ worth\ \$900|ladderball\ credit\ benefits\ worth\ \$900|ladderball\ credit\ benefit\ up\ to\ \$900|ladderball\ credit\ benefits\ up\ to\ \$900|ladderball\ credit\ benefit\ for\ moms|ladderball\ credit\ benefits\ for\ moms|ladderball\ credit\ benefit\ for\ mothers|ladderball\ credit\ benefits\ for\ mothers|ladderball\ credit\ benefit\ for\ kids|ladderball\ credit\ benefits\ for\ kids|ladderball\ credit\ benefit\ for\ children|ladderball\ credit\ benefits\ for\ children|ladderball\ credit\ benefit\ for\ seniors|ladderball\ credit\ benefits\ for\ seniors|ladderball\ credit\ benefit\ for\ retirees|ladderball\ credit\ benefits\ for\ retirees|ladderball\ credit\ benefit\ for\ veterans|ladderball\ credit\ benefits\ for\ veterans|ladderball\ credit\ benefit\ for\ spouses|ladderball\ credit\ benefits\ for\ spouses|ladderball\ credit\ benefit\ for\ partners|ladderball\ credit\ benefits\ for\ partners|ladderball\ credit\ benefit\ for\ families|ladderball\ credit\ benefits\ for\ families|ladderball\ credit\ benefit\ for\ dependents|ladderball\ credit\ benefits\ for\ dependents|ladderball\ credit\ benefit\ card|ladderball\ credit\ benefits\ card|ladderball\ credit\ benefit\ pass|ladderball\ credit\ benefits\ pass|ladderball\ credit\ benefit\ access|ladderball\ credit\ benefits\ access|ladderball\ credit\ benefit\ entry|ladderball\ credit\ benefits\ entry|ladderball\ credit\ benefit\ \$1000|ladderball\ credit\ benefits\ \$1000|ladderball\ credit\ benefit\ worth\ \$1000|ladderball\ credit\ benefits\ worth\ \$1000|ladderball\ credit\ benefit\ up\ to\ \$1000|ladderball\ credit\ benefits\ up\ to\ \$1000|ladderball\ credit\ benefit\ \$125|ladderball\ credit\ benefits\ \$125|ladderball\ credit\ benefit\ \$175|ladderball\ credit\ benefits\ \$175|ladderball\ credit\ benefit\ for\ grandparents|ladderball\ credit\ benefits\ for\ grandparents|ladderball\ credit\ benefit\ for\ toddlers|ladderball\ credit\ benefits\ for\ toddlers|ladderball\ credit\ benefit\ for\ infants|ladderball\ credit\ benefits\ for\ infants|ladderball\ credit\ benefit\ for\ babies|ladderball\ credit\ benefits\ for\ babies|ladderball\ credit\ benefit\ for\ teens|ladderball\ credit\ benefits\ for\ teens|ladderball\ credit\ benefit\ for\ teenagers|ladderball\ credit\ benefits\ for\ teenagers|ladderball\ credit\ benefit\ for\ adults|ladderball\ credit\ benefits\ for\ adults|ladderball\ credit\ benefit\ for\ women|ladderball\ credit\ benefits\ for\ women|ladderball\ credit\ benefit\ for\ men|ladderball\ credit\ benefits\ for\ men|ladderball\ credit\ benefit\ for\ girls|ladderball\ credit\ benefits\ for\ girls|ladderball\ credit\ benefit\ for\ boys|ladderball\ credit\ benefits\ for\ boys|ladderball\ credit\ benefit\ ticket|ladderball\ credit\ benefits\ ticket|ladderball\ credit\ benefits\ voucher|ladderball\ credit\ benefit\ membership|ladderball\ credit\ benefits\ membership|ladderball\ credit\ benefit\ subscription|ladderball\ credit\ benefits\ subscription|ladderball\ credit\ benefit\ \$1500|ladderball\ credit\ benefits\ \$1500|ladderball\ credit\ benefit\ worth\ \$1500|ladderball\ credit\ benefits\ worth\ \$1500|ladderball\ credit\ benefit\ up\ to\ \$1500|ladderball\ credit\ benefits\ up\ to\ \$1500|ladderball\ credit\ benefit\ \$225|ladderball\ credit\ benefits\ \$225|ladderball\ credit\ benefit\ \$275|ladderball\ credit\ benefits\ \$275|ladderball\ credit\ benefit\ is\ included|ladderball\ credit\ benefits\ are\ included|ladderball\ credit\ benefit\ is\ provided|ladderball\ credit\ benefits\ are\ provided|ladderball\ credit\ benefit\ \-\ included|ladderball\ credit\ benefits\ \-\ included|ladderball\ credit\ benefit\ \-\ provided|ladderball\ credit\ benefits\ \-\ provided|a\ monthly\ ladderball\ credit\ benefit|a\ monthly\ ladderball\ credit\ benefits|the\ monthly\ ladderball\ credit\ benefit|ladderball\ credit\ benefit\ per\ month|ladderball\ credit\ benefits\ per\ month|ladderball\ credit\ benefit\ per\ year|ladderball\ credit\ benefits\ per\ year|ladderball\ credit\ benefit\ \(worth\ \$100\)|ladderball\ credit\ benefits\ \(worth\ \$100\)|ladderball\ credit\ benefit\ \&\ more|ladderball\ credit\ benefits\ \&\ more|ladderball\ credit\ benefit\ from\ day\ one|ladderball\ credit\ benefits\ from\ day\ one|ladderball\ credit\ benefit\ for\ every\ employee|ladderball\ credit\ benefits\ for\ every\ employee|ladderball\ credit\ benefit\ for\ each\ employee|ladderball\ credit\ benefits\ for\ each\ employee|ladderball\ credit\ benefit\ for\ every\ worker|ladderball\ credit\ benefits\ for\ every\ worker|ladderball\ credit\ benefit\ for\ each\ worker|ladderball\ credit\ benefits\ for\ each\ worker|ladderball\ credit\ benefit\ for\ employee|ladderball\ credit\ benefits\ for\ employee|ladderball\ credit\ benefit\ for\ worker|ladderball\ credit\ benefits\ for\ worker|ladderball\ credit\ benefit\ for\ all\ the\ staff|ladderball\ credit\ benefits\ for\ all\ the\ staff|ladderball\ credit\ benefit\ for\ all\ the\ employees|ladderball\ credit\ benefits\ for\ all\ the\ employees|ladderball\ credit\ benefit\ perks|ladderball\ credit\ benefits\ perks|ladderball\ credit\ benefit\ weekly|ladderball\ credit\ benefits\ weekly|ladderball\ credit\ benefit\ \$700|ladderball\ credit\ benefits\ \$700|ladderball\ credit\ benefit\ \$500|ladderball\ credit\ benefits\ \$500|ladderball\ credit\ benefit\ worth\ \$950|ladderball\ credit\ benefits\ worth\ \$950|ladderball\ credit\ benefit\ worth\ \$700|ladderball\ credit\ benefits\ worth\ \$700|ladderball\ credit\ benefit\ up\ to\ \$700|ladderball\ credit\ benefits\ up\ to\ \$700|ladderball\ credit\ benefit\ for\ sons|ladderball\ credit\ benefits\ for\ sons|ladderball\ credit\ benefit\ for\ daughters|ladderball\ credit\ benefits\ for\ daughters|ladderball\ credit\ benefit\ for\ siblings|ladderball\ credit\ benefits\ for\ siblings|ladderball\ credit\ benefit\ for\ brothers|ladderball\ credit\ benefits\ for\ brothers|ladderball\ credit\ benefit\ for\ sisters|ladderball\ credit\ benefits\ for\ sisters|ladderball\ credit\ benefit\ for\ husbands|ladderball\ credit\ benefits\ for\ husbands|ladderball\ credit\ benefit\ for\ wives|ladderball\ credit\ benefits\ for\ wives|ladderball\ credit\ benefit\ for\ grandchildren|ladderball\ credit\ benefits\ for\ grandchildren|ladderball\ credit\ benefit\ for\ nieces|ladderball\ credit\ benefits\ for\ nieces|ladderball\ credit\ benefit\ for\ nephews|ladderball\ credit\ benefits\ for\ nephews|ladderball\ credit\ benefit\ for\ uncles|ladderball\ credit\ benefits\ for\ uncles|ladderball\ credit\ benefit\ for\ aunts|ladderball\ credit\ benefits\ for\ aunts|ladderball\ credit\ benefit\ for\ cousins|ladderball\ credit\ benefits\ for\ cousins|ladderball\ credit\ benefit\ wallet|ladderball\ credit\ benefits\ wallet|ladderball\ credit\ benefit\ gift|ladderball\ credit\ benefits\ gift|ladderball\ credit\ benefit\ coupon|ladderball\ credit\ benefits\ coupon|ladderball\ credit\ benefit\ deal|ladderball\ credit\ benefits\ deal|ladderball\ credit\ benefit\ credit\ card|ladderball\ credit\ benefits\ credit\ card|ladderball\ credit\ benefit\ gift\ card|ladderball\ credit\ benefits\ gift\ card|ladderball\ credit\ benefit\ \$2000|ladderball\ credit\ benefits\ \$2000|ladderball\ credit\ benefit\ worth\ \$2000|ladderball\ credit\ benefits\ worth\ \$2000|ladderball\ credit\ benefit\ up\ to\ \$2000|ladderball\ credit\ benefits\ up\ to\ \$2000|ladderball\ credit\ benefit\ \$325|ladderball\ credit\ benefits\ \$325|ladderball\ credit\ benefit\ \$375|ladderball\ credit\ benefits\ \$375|ladderball\ credit\ benefit…|ladderball\ credit\ benefits…|ladderball\ credit\ benefit\ …|ladderball\ credit\ benefits\ …|ladderball\ credit\ benefit\-|ladderball\ credit\ benefits\-|ladderball\ credit\ benefit\ \-|ladderball\ credit\ benefits\ \-|ladderball\ credit\ benefit–|ladderball\ credit\ benefits–|ladderball\ credit\ benefit—|ladderball\ credit\ benefits—|ladderball\ credit\ benefit\ wallet\ for\ employees|ladderball\ credit\ benefits\ wallet\ for\ employees|ladderball\ credit\ benefit\ wallet\ for\ staff|ladderball\ credit\ benefits\ wallet\ for\ staff|ladderball\ credit\ benefit\ for\ in\-laws|ladderball\ credit\ benefits\ for\ in\-laws|ladderball\ credit\ benefit\ for\ stepchildren|ladderball\ credit\ benefits\ for\ stepchildren|ladderball\ credit\ benefit\ for\ stepkids|ladderball\ credit\ benefits\ for\ stepkids|ladderball\ credit\ benefit\ for\ foster\ children|ladderball\ credit\ benefits\ for\ foster\ children|ladderball\ credit\ benefit\ for\ adopted\ children|ladderball\ credit\ benefits\ for\ adopted\ children|ladderball\ credit\ benefit\ for\ godchildren|ladderball\ credit\ benefits\ for\ godchildren|ladderball\ credit\ benefit\ for\ grandsons|ladderball\ credit\ benefits\ for\ grandsons|ladderball\ credit\ benefit\ for\ granddaughters|ladderball\ credit\ benefits\ for\ granddaughters|ladderball\ credit\ benefit\ for\ great\-grandchildren|ladderball\ credit\ benefits\ for\ great\-grandchildren|ladderball\ credit\ benefit\ for\ parents\-in\-law|ladderball\ credit\ benefits\ for\ parents\-in\-law|ladderball\ credit\ benefit\ for\ mothers\-in\-law|ladderball\ credit\ benefits\ for\ mothers\-in\-law|ladderball\ credit\ benefit\ for\ fathers\-in\-law|ladderball\ credit\ benefits\ for\ fathers\-in\-law|ladderball\ credit\ benefit\ for\ sisters\-in\-law|ladderball\ credit\ benefits\ for\ sisters\-in\-law|ladderball\ credit\ benefit\ for\ brothers\-in\-law|ladderball\ credit\ benefits\ for\ brothers\-in\-law|ladderball\ credit\ benefit\ check|ladderball\ credit\ benefits\ check|ladderball\ credit\ benefit\ payout|ladderball\ credit\ benefits\ payout|ladderball\ credit\ benefit\ app|ladderball\ credit\ benefits\ app|ladderball\ credit\ benefit\ portal|ladderball\ credit\ benefits\ portal|ladderball\ credit\ benefit\ account|ladderball\ credit\ benefits\ account|ladderball\ credit\ benefit\ balance|ladderball\ credit\ benefits\ balance|ladderball\ credit\ benefit\ \$2500|ladderball\ credit\ benefits\ \$2500|ladderball\ credit\ benefit\ worth\ \$2500|ladderball\ credit\ benefits\ worth\ \$2500|ladderball\ credit\ benefit\ up\ to\ \$2500|ladderball\ credit\ benefits\ up\ to\ \$2500|ladderball\ credit\ benefit\ \$100|ladderball\ credit\ benefits\ \$100|ladderball\ credit\ benefit\ \$425|ladderball\ credit\ benefits\ \$425|ladderball\ credit\ benefit\ \$475|ladderball\ credit\ benefits\ \$475|ladderball\ credit\ benefit\ each\ month|ladderball\ credit\ benefits\ each\ month|ladderball\ credit\ benefit\ every\ month|ladderball\ credit\ benefits\ every\ month|ladderball\ credit\ benefit\ each\ year|ladderball\ credit\ benefits\ each\ year|ladderball\ credit\ benefit\ every\ year|ladderball\ credit\ benefits\ every\ year|ladderball\ credit\ benefit\ each\ week|ladderball\ credit\ benefits\ each\ week|ladderball\ credit\ benefit\ every\ week|ladderball\ credit\ benefits\ every\ week|ladderball\ credit\ benefit\ each\ day|ladderball\ credit\ benefits\ each\ day|ladderball\ credit\ benefit\ every\ day|ladderball\ credit\ benefits\ every\ day|ladderball\ credit\ benefit\ per\ week|ladderball\ credit\ benefits\ per\ week|ladderball\ credit\ benefit\ per\ day|ladderball\ credit\ benefits\ per\ day|ladderball\ credit\ benefit;|ladderball\ credit\ benefits;|ladderball\ credit\ benefit,|ladderball\ credit\ benefits,|ladderball\ credit\ benefit\ check\ for\ employees|ladderball\ credit\ benefits\ check\ for\ employees|ladderball\ credit\ benefit\ account\ for\ staff|ladderball\ credit\ benefits\ account\ for\ staff|free\ ladderball\ credit\ benefits\ for\ all\ staff|free\ ladderball\ credit\ benefit\ for\ all\ employees|free\ ladderball\ credit\ benefits\ for\ all\ employees|free\ ladderball\ credit\ benefits\ for\ team|free\ ladderball\ credit\ benefit\ for\ volunteers|free\ ladderball\ credit\ benefits\ for\ volunteers|free\ ladderball\ credit\ benefit\ for\ workers|free\ ladderball\ credit\ benefits\ for\ workers|free\ ladderball\ credit\ benefit\ for\ everyone|free\ ladderball\ credit\ benefits\ for\ everyone|free\ ladderball\ credit\ benefit\ for\ team\ members|free\ ladderball\ credit\ benefits\ for\ team\ members|free\ ladderball\ credit\ benefit\ for\ colleagues|free\ ladderball\ credit\ benefits\ for\ colleagues|includes\ ladderball\ credit\ benefit\ for\ staff|includes\ ladderball\ credit\ benefits\ for\ staff|includes\ ladderball\ credit\ benefit\ for\ employees|includes\ ladderball\ credit\ benefits\ for\ employees|includes\ ladderball\ credit\ benefit\ for\ all\ staff|includes\ ladderball\ credit\ benefits\ for\ all\ staff|includes\ ladderball\ credit\ benefit\ for\ all\ employees|includes\ ladderball\ credit\ benefits\ for\ all\ employees|includes\ ladderball\ credit\ benefit\ for\ team|includes\ ladderball\ credit\ benefits\ for\ team|includes\ ladderball\ credit\ benefit\ for\ volunteers|includes\ ladderball\ credit\ benefits\ for\ volunteers|includes\ ladderball\ credit\ benefit\ for\ workers|includes\ ladderball\ credit\ benefits\ for\ workers|includes\ ladderball\ credit\ benefit\ for\ everyone|includes\ ladderball\ credit\ benefits\ for\ everyone|includes\ ladderball\ credit\ benefit\ for\ team\ members|includes\ ladderball\ credit\ benefits\ for\ team\ members|includes\ ladderball\ credit\ benefit\ for\ colleagues|includes\ ladderball\ credit\ benefits\ for\ colleagues|with\ ladderball\ credit\ benefit\ for\ staff|with\ ladderball\ credit\ benefits\ for\ staff|with\ ladderball\ credit\ benefit\ for\ employees|with\ ladderball\ credit\ benefits\ for\ employees|with\ ladderball\ credit\ benefit\ for\ all\ staff|with\ ladderball\ credit\ benefits\ for\ all\ staff|with\ ladderball\ credit\ benefit\ for\ all\ employees|with\ ladderball\ credit\ benefits\ for\ all\ employees|with\ ladderball\ credit\ benefit\ for\ team|with\ ladderball\ credit\ benefits\ for\ team|with\ ladderball\ credit\ benefit\ for\ volunteers|with\ ladderball\ credit\ benefits\ for\ volunteers|with\ ladderball\ credit\ benefit\ for\ workers|with\ ladderball\ credit\ benefits\ for\ workers|with\ ladderball\ credit\ benefit\ for\ everyone|with\ ladderball\ credit\ benefits\ for\ everyone|with\ ladderball\ credit\ benefit\ for\ team\ members|with\ ladderball\ credit\ benefits\ for\ team\ members|with\ ladderball\ credit\ benefit\ for\ colleagues|with\ ladderball\ credit\ benefits\ for\ colleagues|our\ ladderball\ credit\ benefits\ for\ employees|our\ ladderball\ credit\ benefit\ for\ all\ staff|our\ ladderball\ credit\ benefits\ for\ all\ staff|our\ ladderball\ credit\ benefit\ for\ all\ employees|our\ ladderball\ credit\ benefits\ for\ all\ employees|our\ ladderball\ credit\ benefits\ for\ team|our\ ladderball\ credit\ benefit\ for\ volunteers|our\ ladderball\ credit\ benefits\ for\ volunteers|our\ ladderball\ credit\ benefit\ for\ workers|our\ ladderball\ credit\ benefits\ for\ workers|our\ ladderball\ credit\ benefit\ for\ everyone|our\ ladderball\ credit\ benefits\ for\ everyone|our\ ladderball\ credit\ benefit\ for\ team\ members|our\ ladderball\ credit\ benefits\ for\ team\ members|our\ ladderball\ credit\ benefit\ for\ colleagues|our\ ladderball\ credit\ benefits\ for\ colleagues|your\ ladderball\ credit\ benefits\ for\ staff|your\ ladderball\ credit\ benefit\ for\ employees|your\ ladderball\ credit\ benefits\ for\ employees|your\ ladderball\ credit\ benefit\ for\ all\ staff|your\ ladderball\ credit\ benefits\ for\ all\ staff|your\ ladderball\ credit\ benefit\ for\ all\ employees|your\ ladderball\ credit\ benefits\ for\ all\ employees|your\ ladderball\ credit\ benefit\ for\ team|your\ ladderball\ credit\ benefits\ for\ team|your\ ladderball\ credit\ benefit\ for\ volunteers|your\ ladderball\ credit\ benefits\ for\ volunteers|your\ ladderball\ credit\ benefit\ for\ workers|your\ ladderball\ credit\ benefits\ for\ workers|your\ ladderball\ credit\ benefit\ for\ everyone|your\ ladderball\ credit\ benefits\ for\ everyone|your\ ladderball\ credit\ benefit\ for\ team\ members|your\ ladderball\ credit\ benefits\ for\ team\ members|your\ ladderball\ credit\ benefit\ for\ colleagues|your\ ladderball\ credit\ benefits\ for\ colleagues|ladderball\ credit\ benefit\ for\ widows|ladderball\ credit\ benefits\ for\ widows|ladderball\ credit\ benefit\ for\ widowers|ladderball\ credit\ benefits\ for\ widowers|ladderball\ credit\ benefit\ for\ orphans|ladderball\ credit\ benefits\ for\ orphans|ladderball\ credit\ benefit\ for\ foster\ parents|ladderball\ credit\ benefits\ for\ foster\ parents|ladderball\ credit\ benefit\ for\ single\ parents|ladderball\ credit\ benefits\ for\ single\ parents|ladderball\ credit\ benefit\ for\ new\ parents|ladderball\ credit\ benefits\ for\ new\ parents|ladderball\ credit\ benefit\ for\ expecting\ mothers|ladderball\ credit\ benefits\ for\ expecting\ mothers|ladderball\ credit\ benefit\ for\ pregnant\ women|ladderball\ credit\ benefits\ for\ pregnant\ women|ladderball\ credit\ benefit\ helpline|ladderball\ credit\ benefits\ helpline|ladderball\ credit\ benefit\ hotline|ladderball\ credit\ benefits\ hotline|ladderball\ credit\ benefit\ center|ladderball\ credit\ benefits\ center|ladderball\ credit\ benefit\ centre|ladderball\ credit\ benefits\ centre|ladderball\ credit\ benefit\ office|ladderball\ credit\ benefits\ office|ladderball\ credit\ benefit\ desk|ladderball\ credit\ benefits\ desk|ladderball\ credit\ benefit\ line|ladderball\ credit\ benefits\ line|ladderball\ credit\ benefit\ \$3000|ladderball\ credit\ benefits\ \$3000|ladderball\ credit\ benefit\ worth\ \$3000|ladderball\ credit\ benefits\ worth\ \$3000|ladderball\ credit\ benefit\ up\ to\ \$3000|ladderball\ credit\ benefits\ up\ to\ \$3000|ladderball\ credit\ benefit\ \$525|ladderball\ credit\ benefits\ \$525|ladderball\ credit\ benefit\ \$575|ladderball\ credit\ benefits\ \$575|ladderball\ credit\ benefit\ twice\ a\ month|ladderball\ credit\ benefits\ twice\ a\ month|ladderball\ credit\ benefit\ twice\ a\ year|ladderball\ credit\ benefits\ twice\ a\ year|ladderball\ credit\ benefit\ once\ a\ month|ladderball\ credit\ benefits\ once\ a\ month|ladderball\ credit\ benefit\ once\ a\ year|ladderball\ credit\ benefits\ once\ a\ year|ladderball\ credit\ benefit\.\.|ladderball\ credit\ benefits\.\.|free\ ladderball\-credit\ benefit|free\ ladderball\-credit\ benefits|includes\ ladderball\-credit\ benefit|includes\ ladderball\-credit\ benefits|with\ ladderball\-credit\ benefit|with\ ladderball\-credit\ benefits|our\ ladderball\-credit\ benefit|our\ ladderball\-credit\ benefits|your\ ladderball\-credit\ benefit|your\ ladderball\-credit\ benefits|a\ ladderball\-credit\ benefits|the\ ladderball\-credit\ benefit|monthly\ ladderball\-credit\ benefit|monthly\ ladderball\-credit\ benefits|annual\ ladderball\-credit\ benefit|annual\ ladderball\-credit\ benefits|generous\ ladderball\-credit\ benefit|generous\ ladderball\-credit\ benefits|paid\ ladderball\-credit\ benefit|paid\ ladderball\-credit\ benefits|ladderball\-credit\ benefits\ for\ employees|ladderball\-credit\ benefits\ for\ all\ staff|ladderball\-credit\ benefits\ for\ all\ employees|ladderball\-credit\ benefits\ for\ team|ladderball\-credit\ benefit\ for\ volunteers|ladderball\-credit\ benefits\ for\ volunteers|ladderball\-credit\ benefit\ for\ workers|ladderball\-credit\ benefits\ for\ workers|ladderball\-credit\ benefit\ for\ everyone|ladderball\-credit\ benefits\ for\ everyone|ladderball\-credit\ benefit\ for\ team\ members|ladderball\-credit\ benefits\ for\ team\ members|ladderball\-credit\ benefit\ for\ colleagues|ladderball\-credit\ benefits\ for\ colleagues|ladderball\-credit\ benefit\ for\ contractors|ladderball\-credit\ benefits\ for\ contractors|ladderball\-credit\ benefit\ for\ interns|ladderball\-credit\ benefits\ for\ interns|ladderball\-credit\ benefit\ package|ladderball\-credit\ benefits\ package|ladderball\-credit\ benefit\ scheme|ladderball\-credit\ benefits\ scheme|ladderball\-credit\ benefit\ policy|ladderball\-credit\ benefits\ policy|ladderball\-credit\ benefit\ perk|ladderball\-credit\ benefits\ perk|ladderball\-credit\ benefit\ options|ladderball\-credit\ benefits\ options|ladderball\ credit\ benefit\ \$3500|ladderball\ credit\ benefits\ \$3500|ladderball\ credit\ benefit\ worth\ \$3500|ladderball\ credit\ benefits\ worth\ \$3500|ladderball\ credit\ benefit\ up\ to\ \$3500|ladderball\ credit\ benefits\ up\ to\ \$3500|ladderball\ credit\ benefit\ \$625|ladderball\ credit\ benefits\ \$625|ladderball\ credit\ benefit\ \$675|ladderball\ credit\ benefits\ \$675|ladderball\ credit\ benefit\ for\ stepparents|ladderball\ credit\ benefits\ for\ stepparents|ladderball\ credit\ benefit\ for\ stepmothers|ladderball\ credit\ benefits\ for\ stepmothers|ladderball\ credit\ benefit\ for\ stepfathers|ladderball\ credit\ benefits\ for\ stepfathers|ladderball\ credit\ benefit\ for\ godparents|ladderball\ credit\ benefits\ for\ godparents|ladderball\ credit\ benefit\ for\ godmothers|ladderball\ credit\ benefits\ for\ godmothers|ladderball\ credit\ benefit\ for\ godfathers|ladderball\ credit\ benefits\ for\ godfathers|ladderball\ credit\ benefit\ for\ boyfriends|ladderball\ credit\ benefits\ for\ boyfriends|ladderball\ credit\ benefit\ for\ girlfriends|ladderball\ credit\ benefits\ for\ girlfriends|ladderball\ credit\ benefit\ marketplace|ladderball\ credit\ benefits\ marketplace|ladderball\ credit\ benefit\ store|ladderball\ credit\ benefits\ store|ladderball\ credit\ benefit\ shop|ladderball\ credit\ benefits\ shop|ladderball\ credit\ benefit\ catalog|ladderball\ credit\ benefits\ catalog|ladderball\ credit\ benefit\ catalogue|ladderball\ credit\ benefits\ catalogue|ladderball\ credit\ benefit\ directory|ladderball\ credit\ benefits\ directory|ladderball\ credit\ benefit\ guide|ladderball\ credit\ benefits\ guide|ladderball\ credit\ benefit\ handbook|ladderball\ credit\ benefits\ handbook|ladderball\ credit\ benefit\ every\ other\ month|ladderball\ credit\ benefits\ every\ other\ month|ladderball\ credit\ benefit\ every\ other\ year|ladderball\ credit\ benefits\ every\ other\ year|ladderball\ credit\ benefit\ every\ other\ week|ladderball\ credit\ benefits\ every\ other\ week|ladderball\ credit\ benefit\ twice\ weekly|ladderball\ credit\ benefits\ twice\ weekly|ladderball\ credit\ benefit\ twice\ monthly|ladderball\ credit\ benefits\ twice\ monthly|ladderball\ credit\ benefit\ twice\ yearly|ladderball\ credit\ benefits\ twice\ yearly|ladderball\ credit\ benefit\ once\ weekly|ladderball\ credit\ benefits\ once\ weekly|ladderball\ credit\ benefits\.\.\.|"ladderball\ credit\ benefit"|"ladderball\ credit\ benefits"|'ladderball\ credit\ benefit'|'ladderball\ credit\ benefits'|“ladderball\ credit\ benefit”|“ladderball\ credit\ benefits”|‘ladderball\ credit\ benefit’|‘ladderball\ credit\ benefits’|\[ladderball\ credit\ benefit\]|\[ladderball\ credit\ benefits\]|\{ladderball\ credit\ benefit\}|\{ladderball\ credit\ benefits\}|«ladderball\ credit\ benefit»|«ladderball\ credit\ benefits»|\(ladderball\ credit\ benefit|\(ladderball\ credit\ benefits|\[ladderball\ credit\ benefit|\[ladderball\ credit\ benefits|ladderball​\ credit\ benefit|ladderball​\ credit\ benefits|ladderball\ credit\ bene​fit|ladderball\ credit\ bene​fits|ladderball‌\ credit\ benefit|ladderball‌\ credit\ benefits|ladderball\ credit\ bene‌fit|ladderball\ credit\ bene‌fits|ladderball‍\ credit\ benefit|ladderball‍\ credit\ benefits|ladderball\ credit\ bene‍fit|ladderball\ credit\ bene‍fits|ladderball­\ credit\ benefit|ladderball­\ credit\ benefits|ladderball\ credit\ bene­fit|ladderball\ credit\ bene­fits|ladderball⁠\ credit\ benefit|ladderball⁠\ credit\ benefits|ladderball\ credit\ bene⁠fit|ladderball\ credit\ bene⁠fits|ladderball﻿\ credit\ benefit|ladderball﻿\ credit\ benefits|ladderball\ credit\ bene﻿fit|ladderball\ credit\ bene﻿fits|ladderball\ credit\ benefit\ \&\ perks|ladderball\ credit\ benefits\ \&\ perks|ladderball\ credit\ benefit\ \+\ perks|ladderball\ credit\ benefits\ \+\ perks|ladderball\ credit\ benefit\ \&\ benefits|ladderball\ credit\ benefits\ \&\ benefits|ladderball\ credit\ benefit\ \+\ benefits|ladderball\ credit\ benefits\ \+\ benefits|ladderball\ credit\ benefit\ \&\ extras|ladderball\ credit\ benefits\ \&\ extras|ladderball\ credit\ benefit\ \+\ extras|ladderball\ credit\ benefits\ \+\ extras|plus\ ladderball\ credit\ benefit|plus\ ladderball\ credit\ benefits|plus\ ladderball\ credit\ benefit\ program|plus\ ladderball\ credit\ benefits\ program|also\ ladderball\ credit\ benefit|also\ ladderball\ credit\ benefits|also\ ladderball\ credit\ benefit\ program|also\ ladderball\ credit\ benefits\ program|our\ ladderball\ credit\ benefit\ scheme|our\ ladderball\ credit\ benefits\ scheme|our\ ladderball\ credit\ benefit\ perk|our\ ladderball\ credit\ benefits\ perk|your\ ladderball\ credit\ benefits\ program|your\ ladderball\ credit\ benefits\ plan|your\ ladderball\ credit\ benefit\ package|your\ ladderball\ credit\ benefits\ package|your\ ladderball\ credit\ benefit\ scheme|your\ ladderball\ credit\ benefits\ scheme|your\ ladderball\ credit\ benefit\ perk|your\ ladderball\ credit\ benefits\ perk|the\ ladderball\ credit\ benefits\ program|the\ ladderball\ credit\ benefits\ scheme|the\ ladderball\ credit\ benefits\ perk|a\ ladderball\ credit\ benefits\ scheme|a\ ladderball\ credit\ benefits\ perk|free\ ladderball\ credit\ benefit\ package|free\ ladderball\ credit\ benefits\ package|free\ ladderball\ credit\ benefit\ scheme|free\ ladderball\ credit\ benefits\ scheme|free\ ladderball\ credit\ benefit\ perk|free\ ladderball\ credit\ benefits\ perk|staff\ ladderball\ credit\ benefits\ program|staff\ ladderball\ credit\ benefit\ plan|staff\ ladderball\ credit\ benefits\ plan|staff\ ladderball\ credit\ benefit\ package|staff\ ladderball\ credit\ benefits\ package|staff\ ladderball\ credit\ benefit\ scheme|staff\ ladderball\ credit\ benefits\ scheme|staff\ ladderball\ credit\ benefit\ perk|staff\ ladderball\ credit\ benefits\ perk|employee\ ladderball\ credit\ benefits\ plan|employee\ ladderball\ credit\ benefit\ package|employee\ ladderball\ credit\ benefits\ package|employee\ ladderball\ credit\ benefit\ scheme|employee\ ladderball\ credit\ benefits\ scheme|employee\ ladderball\ credit\ benefit\ perk|employee\ ladderball\ credit\ benefits\ perk|monthly\ ladderball\ credit\ benefit\ scheme|monthly\ ladderball\ credit\ benefits\ scheme|monthly\ ladderball\ credit\ benefit\ perk|monthly\ ladderball\ credit\ benefits\ perk|annual\ ladderball\ credit\ benefits\ program|annual\ ladderball\ credit\ benefits\ plan|annual\ ladderball\ credit\ benefits\ package|annual\ ladderball\ credit\ benefit\ scheme|annual\ ladderball\ credit\ benefits\ scheme|annual\ ladderball\ credit\ benefit\ perk|annual\ ladderball\ credit\ benefits\ perk|generous\ ladderball\ credit\ benefits\ plan|generous\ ladderball\ credit\ benefits\ package|generous\ ladderball\ credit\ benefit\ scheme|generous\ ladderball\ credit\ benefits\ scheme|generous\ ladderball\ credit\ benefit\ perk|generous\ ladderball\ credit\ benefits\ perk|paid\ ladderball\ credit\ benefit\ program|paid\ ladderball\ credit\ benefits\ program|paid\ ladderball\ credit\ benefit\ plan|paid\ ladderball\ credit\ benefits\ plan|paid\ ladderball\ credit\ benefit\ package|paid\ ladderball\ credit\ benefits\ package|paid\ ladderball\ credit\ benefit\ scheme|paid\ ladderball\ credit\ benefits\ scheme|paid\ ladderball\ credit\ benefit\ perk|paid\ ladderball\ credit\ benefits\ perk|includes\ ladderball\ credit\ benefit\ program|includes\ ladderball\ credit\ benefits\ program|includes\ ladderball\ credit\ benefit\ plan|includes\ ladderball\ credit\ benefits\ plan|includes\ ladderball\ credit\ benefit\ package|includes\ ladderball\ credit\ benefits\ package|includes\ ladderball\ credit\ benefit\ scheme|includes\ ladderball\ credit\ benefits\ scheme|includes\ ladderball\ credit\ benefit\ perk|includes\ ladderball\ credit\ benefits\ perk|with\ ladderball\ credit\ benefit\ program|with\ ladderball\ credit\ benefits\ program|with\ ladderball\ credit\ benefit\ plan|with\ ladderball\ credit\ benefits\ plan|with\ ladderball\ credit\ benefit\ package|with\ ladderball\ credit\ benefits\ package|with\ ladderball\ credit\ benefit\ scheme|with\ ladderball\ credit\ benefits\ scheme|with\ ladderball\ credit\ benefit\ perk|with\ ladderball\ credit\ benefits\ perk|ladderball\ credit\ benefit\ for\ fiances|ladderball\ credit\ benefits\ for\ fiances|ladderball\ credit\ benefit\ for\ fiancees|ladderball\ credit\ benefits\ for\ fiancees|ladderball\ credit\ benefit\ for\ roommates|ladderball\ credit\ benefits\ for\ roommates|ladderball\ credit\ benefit\ for\ housemates|ladderball\ credit\ benefits\ for\ housemates|ladderball\ credit\ benefit\ for\ neighbors|ladderball\ credit\ benefits\ for\ neighbors|ladderball\ credit\ benefit\ for\ neighbours|ladderball\ credit\ benefits\ for\ neighbours|ladderball\ credit\ benefit\ for\ guests|ladderball\ credit\ benefits\ for\ guests|ladderball\ credit\ benefit\ for\ visitors|ladderball\ credit\ benefits\ for\ visitors|ladderball\ credit\ benefit\ lounge|ladderball\ credit\ benefits\ lounge|ladderball\ credit\ benefit\ room|ladderball\ credit\ benefits\ room|ladderball\ credit\ benefit\ space|ladderball\ credit\ benefits\ space|ladderball\ credit\ benefit\ area|ladderball\ credit\ benefits\ area|ladderball\ credit\ benefit\ zone|ladderball\ credit\ benefits\ zone|ladderball\ credit\ benefit\ corner|ladderball\ credit\ benefits\ corner|ladderball\ credit\ benefit\ hub|ladderball\ credit\ benefits\ hub|ladderball\ credit\ benefit\ club|ladderball\ credit\ benefits\ club|ladderball\ credit\ benefit\ \$4000|ladderball\ credit\ benefits\ \$4000|ladderball\ credit\ benefit\ worth\ \$4000|ladderball\ credit\ benefits\ worth\ \$4000|ladderball\ credit\ benefit\ up\ to\ \$4000|ladderball\ credit\ benefits\ up\ to\ \$4000|ladderball\ credit\ benefit\ \$725|ladderball\ credit\ benefits\ \$725|ladderball\ credit\ benefit\ \$775|ladderball\ credit\ benefits\ \$775|ladderball\ credit\ benefit\ every\ fortnight|ladderball\ credit\ benefits\ every\ fortnight|ladderball\ credit\ benefit\ fortnightly|ladderball\ credit\ benefits\ fortnightly|ladderball\ credit\ benefit\ biweekly|ladderball\ credit\ benefits\ biweekly|ladderball\ credit\ benefit\ every\ two\ weeks|ladderball\ credit\ benefits\ every\ two\ weeks|ladderball\ credit\ benefit\ every\ two\ months|ladderball\ credit\ benefits\ every\ two\ months|ladderball\ credit\ benefit\~|ladderball\ credit\ benefits\~|ladderball\ credit\ benefit\*|ladderball\ credit\ benefits\*|ladderball\ credit\ benefit\ for\ landlords|ladderball\ credit\ benefits\ for\ landlords|ladderball\ credit\ benefit\ for\ landladies|ladderball\ credit\ benefits\ for\ landladies|ladderball\ credit\ benefit\ for\ tenants|ladderball\ credit\ benefits\ for\ tenants|ladderball\ credit\ benefit\ for\ renters|ladderball\ credit\ benefits\ for\ renters|ladderball\ credit\ benefit\ for\ homeowners|ladderball\ credit\ benefits\ for\ homeowners|ladderball\ credit\ benefit\ for\ residents|ladderball\ credit\ benefits\ for\ residents|ladderball\ credit\ benefit\ for\ occupants|ladderball\ credit\ benefits\ for\ occupants|ladderball\ credit\ benefit\ for\ dwellers|ladderball\ credit\ benefits\ for\ dwellers|ladderball\ credit\ benefit\ for\ lodgers|ladderball\ credit\ benefits\ for\ lodgers|ladderball\ credit\ benefit\ for\ boarders|ladderball\ credit\ benefits\ for\ boarders|ladderball\ credit\ benefit\ arena|ladderball\ credit\ benefits\ arena|ladderball\ credit\ benefit\ stadium|ladderball\ credit\ benefits\ stadium|ladderball\ credit\ benefit\ venue|ladderball\ credit\ benefits\ venue|ladderball\ credit\ benefit\ campus|ladderball\ credit\ benefits\ campus|ladderball\ credit\ benefit\ facility|ladderball\ credit\ benefits\ facility|ladderball\ credit\ benefit\ complex|ladderball\ credit\ benefits\ complex|ladderball\ credit\ benefit\ pavilion|ladderball\ credit\ benefits\ pavilion|ladderball\ credit\ benefit\ terrace|ladderball\ credit\ benefits\ terrace|ladderball\ credit\ benefit\ balcony|ladderball\ credit\ benefits\ balcony|ladderball\ credit\ benefit\ deck|ladderball\ credit\ benefits\ deck|ladderball\ credit\ benefit\ patio|ladderball\ credit\ benefits\ patio|ladderball\ credit\ benefit\ \$4500|ladderball\ credit\ benefits\ \$4500|ladderball\ credit\ benefit\ worth\ \$4500|ladderball\ credit\ benefits\ worth\ \$4500|ladderball\ credit\ benefit\ up\ to\ \$4500|ladderball\ credit\ benefits\ up\ to\ \$4500|ladderball\ credit\ benefit\ \$825|ladderball\ credit\ benefits\ \$825|ladderball\ credit\ benefit\ \$875|ladderball\ credit\ benefits\ \$875|ladderball\ credit\ benefit\ each\ quarter|ladderball\ credit\ benefits\ each\ quarter|ladderball\ credit\ benefit\ per\ quarter|ladderball\ credit\ benefits\ per\ quarter|ladderball\ credit\ benefit\ every\ semester|ladderball\ credit\ benefits\ every\ semester|ladderball\ credit\ benefit\ each\ semester|ladderball\ credit\ benefits\ each\ semester|ladderball\ credit\ benefit\ per\ semester|ladderball\ credit\ benefits\ per\ semester|ladderball\ credit\ benefit\ every\ trimester|ladderball\ credit\ benefits\ every\ trimester|ladderball\ credit\ benefit\^|ladderball\ credit\ benefits\^|ladderball\ credit\ benefit\#|ladderball\ credit\ benefits\#|ladderball\ credit\ benefit@|ladderball\ credit\ benefits@|•ladderball\ credit\ benefit|•ladderball\ credit\ benefits|\*\ ladderball\ credit\ benefit|\*\ ladderball\ credit\ benefits|>\ ladderball\ credit\ benefit|>\ ladderball\ credit\ benefits|—\ ladderball\ credit\ benefit|—\ ladderball\ credit\ benefits|–\ ladderball\ credit\ benefit|–\ ladderball\ credit\ benefits|enjoy\ ladderball\ credit\ benefit|enjoy\ ladderball\ credit\ benefits|enjoy\ ladderball\ credit\ benefit\ program|enjoy\ ladderball\ credit\ benefits\ program|get\ ladderball\ credit\ benefit|get\ ladderball\ credit\ benefits|get\ ladderball\ credit\ benefit\ program|get\ ladderball\ credit\ benefits\ program|receive\ ladderball\ credit\ benefit|receive\ ladderball\ credit\ benefits|receive\ ladderball\ credit\ benefit\ program|receive\ ladderball\ credit\ benefits\ program|offering\ ladderball\ credit\ benefit|offering\ ladderball\ credit\ benefits|offering\ ladderball\ credit\ benefit\ program|offering\ ladderball\ credit\ benefits\ program|providing\ ladderball\ credit\ benefit|providing\ ladderball\ credit\ benefits|providing\ ladderball\ credit\ benefit\ program|providing\ ladderball\ credit\ benefits\ program|featuring\ ladderball\ credit\ benefit|featuring\ ladderball\ credit\ benefits|featuring\ ladderball\ credit\ benefit\ program|featuring\ ladderball\ credit\ benefits\ program|ladderball\ credit\ benefit\ \&\ rewards|ladderball\ credit\ benefits\ \&\ rewards|ladderball\ credit\ benefit\ \+\ rewards|ladderball\ credit\ benefits\ \+\ rewards|ladderball\ credit\ benefit\ \&\ savings|ladderball\ credit\ benefits\ \&\ savings|ladderball\ credit\ benefit\ \+\ savings|ladderball\ credit\ benefits\ \+\ savings|ladderball\ credit\ benefit\ \&\ discounts|ladderball\ credit\ benefits\ \&\ discounts|ladderball\ credit\ benefit\ \+\ discounts|ladderball\ credit\ benefits\ \+\ discounts|‹ladderball\ credit\ benefit›|‹ladderball\ credit\ benefits›|„ladderball\ credit\ benefit“|„ladderball\ credit\ benefits“|〈ladderball\ credit\ benefit〉|〈ladderball\ credit\ benefits〉|​ladderball\ credit\ benefit|​ladderball\ credit\ benefits|ladderball\ credit\ benefit​|ladderball\ credit\ benefits​|⁠ladderball\ credit\ benefit|⁠ladderball\ credit\ benefits|ladderball\ credit\ benefit⁠|ladderball\ credit\ benefits⁠|﻿ladderball\ credit\ benefit|﻿ladderball\ credit\ benefits|ladderball\ credit\ benefit﻿|ladderball\ credit\ benefits﻿|great\ ladderball\ credit\ benefit|great\ ladderball\ credit\ benefits|great\ ladderball\ credit\ benefit\ program|discounted\ ladderball\ credit\ benefit|discounted\ ladderball\ credit\ benefits|discounted\ ladderball\ credit\ benefit\ program|employer\-paid\ ladderball\ credit\ benefit|employer\-paid\ ladderball\ credit\ benefits|employer\-paid\ ladderball\ credit\ benefit\ program|company\-paid\ ladderball\ credit\ benefit|company\-paid\ ladderball\ credit\ benefits|company\-paid\ ladderball\ credit\ benefit\ program|exclusive\ ladderball\ credit\ benefit|exclusive\ ladderball\ credit\ benefits|exclusive\ ladderball\ credit\ benefit\ program|premium\ ladderball\ credit\ benefit|premium\ ladderball\ credit\ benefits|premium\ ladderball\ credit\ benefit\ program|ladderball\ credit\ benefit\ after\ probation|ladderball\ credit\ benefits\ after\ probation|ladderball\ credit\ benefit\ for\ part\-time\ employees|ladderball\ credit\ benefits\ for\ part\-time\ employees|ladderball\ credit\ benefit\ for\ full\-time\ employees|ladderball\ credit\ benefits\ for\ full\-time\ employees|ladderball\ credit\ benefit\?\?|ladderball\ credit\ benefits\?\?|ladderball\ credit\ benefits!\?|ladderball\ credit\ benefit\ for\ customers|ladderball\ credit\ benefits\ for\ customers|ladderball\ credit\ benefit\ for\ clients|ladderball\ credit\ benefits\ for\ clients|ladderball\ credit\ benefits\ for\ members|ladderball\ credit\ benefit\ for\ subscribers|ladderball\ credit\ benefits\ for\ subscribers|ladderball\ credit\ benefit\ for\ patrons|ladderball\ credit\ benefits\ for\ patrons|ladderball\ credit\ benefit\ for\ shoppers|ladderball\ credit\ benefits\ for\ shoppers|ladderball\ credit\ benefit\ for\ buyers|ladderball\ credit\ benefits\ for\ buyers|ladderball\ credit\ benefit\ for\ users|ladderball\ credit\ benefits\ for\ users|ladderball\ credit\ benefit\ studio|ladderball\ credit\ benefits\ studio|ladderball\ credit\ benefit\ gymnasium|ladderball\ credit\ benefits\ gymnasium|ladderball\ credit\ benefit\ courtyard|ladderball\ credit\ benefits\ courtyard|ladderball\ credit\ benefit\ garden|ladderball\ credit\ benefits\ garden|ladderball\ credit\ benefit\ rooftop|ladderball\ credit\ benefits\ rooftop|ladderball\ credit\ benefit\ clubhouse|ladderball\ credit\ benefits\ clubhouse|ladderball\ credit\ benefit\ lodge|ladderball\ credit\ benefits\ lodge|ladderball\ credit\ benefit\ resort|ladderball\ credit\ benefits\ resort|ladderball\ credit\ benefit\ \$5000|ladderball\ credit\ benefits\ \$5000|ladderball\ credit\ benefit\ worth\ \$5000|ladderball\ credit\ benefits\ worth\ \$5000|ladderball\ credit\ benefit\ up\ to\ \$5000|ladderball\ credit\ benefits\ up\ to\ \$5000|ladderball\ credit\ benefit\ \$925|ladderball\ credit\ benefits\ \$925|ladderball\ credit\ benefit\ \$975|ladderball\ credit\ benefits\ \$975|ladderball\ credit\ benefit\ per\ annum|ladderball\ credit\ benefits\ per\ annum|ladderball\ credit\ benefit\ each\ trimester|ladderball\ credit\ benefits\ each\ trimester|ladderball\ credit\ benefit\ per\ trimester|ladderball\ credit\ benefits\ per\ trimester|ladderball\ credit\ benefit\ every\ academic\ year|ladderball\ credit\ benefits\ every\ academic\ year|ladderball\ credit\ benefit\ each\ academic\ year|ladderball\ credit\ benefits\ each\ academic\ year|claim\ ladderball\ credit\ benefit|claim\ ladderball\ credit\ benefits|redeem\ ladderball\ credit\ benefit|redeem\ ladderball\ credit\ benefits|unlock\ ladderball\ credit\ benefit|unlock\ ladderball\ credit\ benefits|access\ ladderball\ credit\ benefit|access\ ladderball\ credit\ benefits|explore\ ladderball\ credit\ benefit|explore\ ladderball\ credit\ benefits|discover\ ladderball\ credit\ benefit|discover\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ \&\ bonuses|ladderball\ credit\ benefits\ \&\ bonuses|ladderball\ credit\ benefit\ \+\ bonuses|ladderball\ credit\ benefits\ \+\ bonuses|ladderball\ credit\ benefit\ \&\ offers|ladderball\ credit\ benefits\ \&\ offers|ladderball\ credit\ benefit\ \+\ offers|ladderball\ credit\ benefits\ \+\ offers|ladderball\ credit\ benefit\ \&\ deals|ladderball\ credit\ benefits\ \&\ deals|ladderball\ credit\ benefit\ \+\ deals|ladderball\ credit\ benefits\ \+\ deals|《ladderball\ credit\ benefit》|《ladderball\ credit\ benefits》|「ladderball\ credit\ benefit」|「ladderball\ credit\ benefits」|【ladderball\ credit\ benefit】|【ladderball\ credit\ benefits】|ladderball\ credit\ benefit%|ladderball\ credit\ benefits%|amazing\ ladderball\ credit\ benefit|amazing\ ladderball\ credit\ benefits|amazing\ ladderball\ credit\ benefit\ program|wonderful\ ladderball\ credit\ benefit|wonderful\ ladderball\ credit\ benefits|wonderful\ ladderball\ credit\ benefit\ program|outstanding\ ladderball\ credit\ benefit|outstanding\ ladderball\ credit\ benefits|outstanding\ ladderball\ credit\ benefit\ program|exceptional\ ladderball\ credit\ benefit|exceptional\ ladderball\ credit\ benefits|exceptional\ ladderball\ credit\ benefit\ program|special\ ladderball\ credit\ benefit|special\ ladderball\ credit\ benefits|special\ ladderball\ credit\ benefit\ program|unique\ ladderball\ credit\ benefit|unique\ ladderball\ credit\ benefits|unique\ ladderball\ credit\ benefit\ program|\$200\ ladderball\ credit\ benefit|\$200\ ladderball\ credit\ benefits|\$500\ ladderball\ credit\ benefit|\$500\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ up\ to\ \$500|ladderball\ credit\ benefits\ up\ to\ \$500|ladderball\ credit\ benefit\ on\ fridays|ladderball\ credit\ benefits\ on\ fridays|ladderball\ credit\ benefit\ on\ weekends|ladderball\ credit\ benefits\ on\ weekends|ladderball\ credit\ benefit\ every\ friday|ladderball\ credit\ benefit\ each\ friday|ladderball\ credit\ benefit\ for\ athletes|ladderball\ credit\ benefits\ for\ athletes|ladderball\ credit\ benefit\ for\ players|ladderball\ credit\ benefits\ for\ players|ladderball\ credit\ benefit\ for\ coaches|ladderball\ credit\ benefits\ for\ coaches|ladderball\ credit\ benefit\ for\ referees|ladderball\ credit\ benefits\ for\ referees|ladderball\ credit\ benefit\ for\ spectators|ladderball\ credit\ benefits\ for\ spectators|ladderball\ credit\ benefit\ for\ fans|ladderball\ credit\ benefits\ for\ fans|ladderball\ credit\ benefit\ for\ supporters|ladderball\ credit\ benefits\ for\ supporters|ladderball\ credit\ benefit\ field|ladderball\ credit\ benefits\ field|ladderball\ credit\ benefit\ court|ladderball\ credit\ benefits\ court|ladderball\ credit\ benefit\ pitch|ladderball\ credit\ benefits\ pitch|ladderball\ credit\ benefit\ rink|ladderball\ credit\ benefits\ rink|ladderball\ credit\ benefit\ pool|ladderball\ credit\ benefits\ pool|ladderball\ credit\ benefit\ track|ladderball\ credit\ benefits\ track|ladderball\ credit\ benefit\ trail|ladderball\ credit\ benefits\ trail|ladderball\ credit\ benefit\ beach|ladderball\ credit\ benefits\ beach|ladderball\ credit\ benefit\ \$5500|ladderball\ credit\ benefits\ \$5500|ladderball\ credit\ benefit\ worth\ \$5500|ladderball\ credit\ benefits\ worth\ \$5500|ladderball\ credit\ benefit\ up\ to\ \$5500|ladderball\ credit\ benefits\ up\ to\ \$5500|ladderball\ credit\ benefit\ \$1025|ladderball\ credit\ benefits\ \$1025|ladderball\ credit\ benefit\ \$1075|ladderball\ credit\ benefits\ \$1075|ladderball\ credit\ benefit\ each\ season|ladderball\ credit\ benefits\ each\ season|ladderball\ credit\ benefit\ per\ season|ladderball\ credit\ benefits\ per\ season|ladderball\ credit\ benefit\ every\ term|ladderball\ credit\ benefits\ every\ term|ladderball\ credit\ benefit\ each\ term|ladderball\ credit\ benefits\ each\ term|ladderball\ credit\ benefit\ per\ term|ladderball\ credit\ benefits\ per\ term|join\ ladderball\ credit\ benefit|join\ ladderball\ credit\ benefits|try\ ladderball\ credit\ benefit|try\ ladderball\ credit\ benefits|book\ ladderball\ credit\ benefit|book\ ladderball\ credit\ benefits|reserve\ ladderball\ credit\ benefit|reserve\ ladderball\ credit\ benefits|schedule\ ladderball\ credit\ benefit|schedule\ ladderball\ credit\ benefits|attend\ ladderball\ credit\ benefit|attend\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ \&\ prizes|ladderball\ credit\ benefits\ \&\ prizes|ladderball\ credit\ benefit\ \+\ prizes|ladderball\ credit\ benefits\ \+\ prizes|ladderball\ credit\ benefit\ \&\ gifts|ladderball\ credit\ benefits\ \&\ gifts|ladderball\ credit\ benefit\ \+\ gifts|ladderball\ credit\ benefits\ \+\ gifts|ladderball\ credit\ benefit\ \&\ treats|ladderball\ credit\ benefits\ \&\ treats|ladderball\ credit\ benefit\ \+\ treats|ladderball\ credit\ benefits\ \+\ treats|〔ladderball\ credit\ benefit〕|〔ladderball\ credit\ benefits〕|『ladderball\ credit\ benefit』|『ladderball\ credit\ benefits』|ladderball\ credit\ benefit_|ladderball\ credit\ benefits_|ladderball\ credit\ benefit>|ladderball\ credit\ benefits>|our\ weekly\ ladderball\ credit\ benefit|our\ weekly\ ladderball\ credit\ benefits|our\ monthly\ ladderball\ credit\ benefit|our\ monthly\ ladderball\ credit\ benefits|ladderball\ credit\ benefits\ of\ \$75|weekly\ ladderball\ credit\ benefits\ package|ladderball\ credit\ benefit\ for\ casual\ staff|ladderball\ credit\ benefits\ for\ casual\ staff|ladderball\ credit\ benefit\ for\ agency\ staff|ladderball\ credit\ benefits\ for\ agency\ staff|ladderball\ credit\ benefit\ for\ associates|ladderball\ credit\ benefits\ for\ associates|ladderball\ credit\ benefit\ for\ consultants|ladderball\ credit\ benefits\ for\ consultants|ladderball\ credit\ benefit\ for\ bar\ staff|ladderball\ credit\ benefits\ for\ bar\ staff|ladderball\ credit\ benefit\ for\ leadership|ladderball\ credit\ benefits\ for\ leadership|ladderball\ credit\ benefit\ for\ supervisors|ladderball\ credit\ benefits\ for\ supervisors|ladderball\ credit\ benefit\ of\ 200\ dollars|ladderball\ credit\ benefits\ of\ 200\ dollars|ladderball\ credit\ benefit\ for\ employees\ only|ladderball\ credit\ benefits\ for\ employees\ only|ladderball\ credit\ benefit\ up\ to\ \$50|ladderball\ credit\ benefits\ up\ to\ \$50|ladderball\ credit\ benefit\ \$50|ladderball\ credit\ benefits\ \$50|ladderball\ credit\ benefit\ \-\ free|ladderball\ credit\ benefits\ \-\ free|ladderball\ credit\ benefit\ starting\ now|ladderball\ credit\ benefits\ starting\ now|unlimited\ ladderball\ credit\ benefit|unlimited\ ladderball\ credit\ benefits|unlimited\ ladderball\ credit\ benefit\ program|full\ ladderball\ credit\ benefit|full\ ladderball\ credit\ benefits|full\ ladderball\ credit\ benefit\ program|comprehensive\ ladderball\ credit\ benefit|comprehensive\ ladderball\ credit\ benefits|comprehensive\ ladderball\ credit\ benefit\ program|onsite\ ladderball\ credit\ benefit|onsite\ ladderball\ credit\ benefits|onsite\ ladderball\ credit\ benefit\ program|on\-site\ ladderball\ credit\ benefit|on\-site\ ladderball\ credit\ benefits|on\-site\ ladderball\ credit\ benefit\ program|ladderball\ credit\ benefit\ programme|ladderball\ credit\ benefits\ programme|ladderball\ credit\ benefit\ programmes|ladderball\ credit\ benefit\ \(annual\)|ladderball\ credit\ benefits\ \(annual\)|ladderball\ credit\ benefit\ covered|ladderball\ credit\ benefits\ covered|ladderball\ credit\ benefit\ upon\ joining|ladderball\ credit\ benefits\ upon\ joining|ladderball\ credit\ benefit\ on\ joining|ladderball\ credit\ benefit\ when\ you\ join|ladderball\ credit\ benefit\ program:|ladderball\ credit\ benefit\ program\?|ladderball\ credit\ benefits\ program:|\*\*ladderball\ credit\ benefit\ program\*\*|\*ladderball\ credit\ benefit\ program\*|ladderball\ credit\ benefit\ deals|ladderball\ credit\ benefit\ offers|ladderball\ credit\ benefits\ deals|ladderball\ credit\ benefits\ offers|ladderball\ credit\ benefit\ included\?|ladderball\ credit\ benefits\ included\?|ladderball\ credit\ benefit\ guaranteed|ladderball\ credit\ benefits\ guaranteed|ladderball\ credit\ benefit\ on\ us|ladderball\ credit\ benefits\ on\ us|ladderball\ credit\ benefit\ too|ladderball\ credit\ benefits\ too|ladderball\ credit\ benefit\ in\ pay|ladderball\ credit\ benefits\ in\ pay|ladderball\ credit\ benefit\ \(level\ 2\)|ladderball\ credit\ benefits\ \(level\ 2\)|ladderball\ credit\ benefit\ level\ 2|ladderball\ credit\ benefits\ level\ 2|ladderball\ credit\ benefit\ \(level\ 3\)|ladderball\ credit\ benefit\ level\ 3|ladderball\ credit\ benefit\ \(optional\)|ladderball\ credit\ benefits\ \(optional\)|ladderball\ credit\ benefit\ \(voluntary\)|ladderball\ credit\ benefits\ \(voluntary\)|ladderball\ credit\ benefit\ \(elective\)|ladderball\ credit\ benefits\ \(elective\)|ladderball\ credit\ benefit\ \(extra\)|ladderball\ credit\ benefits\ \(extra\)|ladderball\ credit\ benefit\ \(bonus\)|ladderball\ credit\ benefits\ \(bonus\)|ladderball\ credit\ benefit\ \(additional\)|ladderball\ credit\ benefits\ \(additional\)|ladderball\ credit\ benefit\ \(available\)|ladderball\ credit\ benefits\ \(available\)|ladderball\ credit\ benefit\ \(offered\)|ladderball\ credit\ benefits\ \(offered\)|ladderball\ credit\ benefit\ \(provided\)|ladderball\ credit\ benefits\ \(provided\)|ladderball\ credit\ benefit\ \(complimentary\)|ladderball\ credit\ benefits\ \(complimentary\)|ladderball\ credit\ benefit\ \(free\ of\ charge\)|ladderball\ credit\ benefits\ \(free\ of\ charge\)|ladderball\ credit\ benefit\ \(at\ no\ cost\)|ladderball\ credit\ benefits\ \(at\ no\ cost\)|ladderball\ credit\ benefit\ \(where\ applicable\)|ladderball\ credit\ benefits\ \(where\ applicable\)|ladderball\ credit\ benefit\ \(subject\ to\ availability\)|ladderball\ credit\ benefits\ \(subject\ to\ availability\)|ladderball\ credit\ benefit\ \(terms\ apply\)|ladderball\ credit\ benefits\ \(terms\ apply\)|ladderball\ credit\ benefit\ optional|ladderball\ credit\ benefits\ optional|optional\ ladderball\ credit\ benefit|optional\ ladderball\ credit\ benefits|ladderball\ credit\ optional\ benefit|ladderball\ credit\ optional\ benefits|ladderball\ credit\ benefit\ as\ an\ extra|ladderball\ credit\ benefits\ as\ an\ extra|ladderball\ credit\ benefit\ as\ a\ bonus|ladderball\ credit\ benefits\ as\ a\ bonus|ladderball\ credit\ benefit\ where\ applicable|ladderball\ credit\ benefits\ where\ applicable|ladderball\ credit\ benefit\ subject\ to\ availability|ladderball\ credit\ benefits\ subject\ to\ availability|ladderball\ credit\ benefit\ terms\ apply|ladderball\ credit\ benefits\ terms\ apply|ladderball\ credit\ benefit\ at\ no\ extra\ cost|ladderball\ credit\ benefits\ at\ no\ extra\ cost|ladderball\ credit\ benefit\ free\ of\ charge|ladderball\ credit\ benefits\ free\ of\ charge|ladderball\ credit\ benefit\ at\ no\ charge|ladderball\ credit\ benefits\ at\ no\ charge|ladderball\ credit\ benefit\ as\ part\ of\ compensation|ladderball\ credit\ benefits\ as\ part\ of\ compensation|ladderball\ credit\ benefit\ available\ now|ladderball\ credit\ benefits\ available\ now|ladderball\ credit\ benefit\ to\ employees|ladderball\ credit\ benefits\ to\ employees|ladderball\ credit\ benefit\ offering|ladderball\ credit\ benefits\ offering|ladderball\ credit\ benefit\ as\ well|ladderball\ credit\ benefits\ as\ well|ladderball\ credit\ benefit\ daily|ladderball\ credit\ benefits\ daily|ladderball\ credit\ benefit\ at\ work|ladderball\ credit\ benefits\ at\ work|ladderball\ credit\ benefit\ on\ site|ladderball\ credit\ benefits\ on\ site|ladderball\ credit\ benefit\ program\ at\ work|ladderball\ credit\ benefit\ program\ on\ site|ladderball\ credit\ benefit—included|ladderball\ credit\ benefits—included|ladderball\ credit\ benefit\ \&\ program|ladderball\ credit\ benefits\ \&\ program|ladderball\ credit\ benefit\ \(no\ cost\)|ladderball\ credit\ benefits\ \(no\ cost\)|ladderball\ credit\ benefit\ for\ the\ season|ladderball\ credit\ benefits\ for\ the\ season|ladderball\ credit\ benefit\ annual|ladderball\ credit\ benefits\ annual|eligible\ for\ ladderball\ credit\ benefit|eligible\ for\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ eligible|ladderball\ credit\ benefits\ eligible|free\ ladderball\ credit\ benefit\ \(optional\)|free\ ladderball\ credit\ benefits\ \(optional\)|ladderball\ credit\ benefit\ \(perk\)|ladderball\ credit\ benefits\ \(perk\)|ladderball\ credit\ benefit\ \(yearly\)|ladderball\ credit\ benefits\ \(yearly\)|ladderball\ credit\ benefit\ \(seasonal\)|ladderball\ credit\ benefits\ \(seasonal\)|ladderball\ credit\ benefit\ \(unlimited\)|ladderball\ credit\ benefits\ \(unlimited\)|ladderball\ credit\ benefit\ \(for\ all\)|ladderball\ credit\ benefits\ \(for\ all\)|ladderball\ credit\ benefit\ \(season\)|ladderball\ credit\ benefits\ \(season\)|ladderball\ credit\ benefit\ for\ cousin|ladderball\ credit\ benefits\ for\ cousin|ladderball\ credit\ benefit\ for\ son|ladderball\ credit\ benefits\ for\ son|ladderball\ credit\ benefit\ for\ daughter|ladderball\ credit\ benefits\ for\ daughter|ladderball\ credit\ benefit\ for\ brother|ladderball\ credit\ benefits\ for\ brother|ladderball\ credit\ benefit\ for\ sister|ladderball\ credit\ benefits\ for\ sister|ladderball\ credit\ benefit\ for\ husband|ladderball\ credit\ benefits\ for\ husband|ladderball\ credit\ benefit\ for\ wife|ladderball\ credit\ benefits\ for\ wife|ladderball\ credit\ benefit\ for\ niece|ladderball\ credit\ benefits\ for\ niece|ladderball\ credit\ benefit\ for\ nephew|ladderball\ credit\ benefits\ for\ nephew|ladderball\ credit\ benefit\ for\ uncle|ladderball\ credit\ benefits\ for\ uncle|ladderball\ credit\ benefit\ for\ aunt|ladderball\ credit\ benefits\ for\ aunt|ladderball\ credit\ benefit\ for\ grandchild|ladderball\ credit\ benefits\ for\ grandchild|ladderball\ credit\ benefit\ for\ sibling|ladderball\ credit\ benefits\ for\ sibling|ladderball\ credit\ benefit\ for\ parent|ladderball\ credit\ benefits\ for\ parent|ladderball\ credit\ benefit\ for\ mother|ladderball\ credit\ benefits\ for\ mother|ladderball\ credit\ benefit\ for\ father|ladderball\ credit\ benefits\ for\ father|ladderball\ credit\ benefit\ for\ child|ladderball\ credit\ benefits\ for\ child|ladderball\ credit\ benefit\ for\ spouse|ladderball\ credit\ benefits\ for\ spouse|ladderball\ credit\ benefit\ for\ partner|ladderball\ credit\ benefits\ for\ partner|ladderball\ credit\ benefit\ for\ dependent|ladderball\ credit\ benefits\ for\ dependent|ladderball\ credit\ benefit\ for\ retiree|ladderball\ credit\ benefits\ for\ retiree|ladderball\ credit\ benefit\ for\ veteran|ladderball\ credit\ benefits\ for\ veteran|ladderball\ credit\ benefit\ for\ senior|ladderball\ credit\ benefits\ for\ senior|ladderball\ credit\ benefit\ for\ grandparent|ladderball\ credit\ benefits\ for\ grandparent|ladderball\ credit\ benefit\ for\ toddler|ladderball\ credit\ benefits\ for\ toddler|ladderball\ credit\ benefit\ for\ infant|ladderball\ credit\ benefits\ for\ infant|ladderball\ credit\ benefit\ for\ baby|ladderball\ credit\ benefits\ for\ baby|ladderball\ credit\ benefit\ for\ teen|ladderball\ credit\ benefits\ for\ teen|ladderball\ credit\ benefit\ for\ teenager|ladderball\ credit\ benefits\ for\ teenager|ladderball\ credit\ benefit\ for\ adult|ladderball\ credit\ benefits\ for\ adult|ladderball\ credit\ benefit\ for\ woman|ladderball\ credit\ benefits\ for\ woman|ladderball\ credit\ benefit\ for\ man|ladderball\ credit\ benefits\ for\ man|ladderball\ credit\ benefit\ for\ girl|ladderball\ credit\ benefits\ for\ girl|ladderball\ credit\ benefit\ for\ boy|ladderball\ credit\ benefits\ for\ boy|ladderball\ credit\ benefit\ for\ your\ family|ladderball\ credit\ benefits\ for\ your\ family|ladderball\ credit\ benefit\ for\ family|ladderball\ credit\ benefits\ for\ family|ladderball\ credit\ benefit\ for\ your\ friends|ladderball\ credit\ benefits\ for\ your\ friends|ladderball\ credit\ benefit\ program\ included|ladderball\ credit\ benefits\ program\ included|ladderball\ credit\ benefit\ package\ included|ladderball\ credit\ benefits\ package\ included|ladderball\ credit\ benefit\ plan\ included|ladderball\ credit\ benefits\ plan\ included|ladderball\ credit\ benefit\ for\ coworkers|ladderball\ credit\ benefits\ for\ coworkers|ladderball\ credit\ benefit\ for\ co\-workers|ladderball\ credit\ benefits\ for\ co\-workers|ladderball\ credit\ benefit\ for\ coworker|ladderball\ credit\ benefits\ for\ coworker|ladderball\ credit\ benefit\ tomorrow|ladderball\ credit\ benefits\ tomorrow|ladderball\ credit\ benefit\ forever|ladderball\ credit\ benefits\ forever|ladderball\ credit\ benefit\ plus|ladderball\ credit\ benefits\ plus|ladderball\ credit\ benefit\ tonight|ladderball\ credit\ benefits\ tonight|ladderball\ credit\ benefit\ always|ladderball\ credit\ benefits\ always|ladderball\ credit\ benefit\ gym|ladderball\ credit\ benefits\ gym|ladderball\ credit\ benefit\ \(gym\)|ladderball\ credit\ benefits\ \(gym\)|ladderball\ credit\ benefit\ for\ friend|ladderball\ credit\ benefits\ for\ friend|ladderball\ credit\ benefit\ for\ friends|ladderball\ credit\ benefits\ for\ friends|ladderball\ credit\ benefit\ for\ grandma|ladderball\ credit\ benefits\ for\ grandma|ladderball\ credit\ benefit\ for\ grandpa|ladderball\ credit\ benefits\ for\ grandpa|ladderball\ credit\ benefit\ for\ roommate|ladderball\ credit\ benefits\ for\ roommate|ladderball\ credit\ benefit\ for\ boyfriend|ladderball\ credit\ benefits\ for\ boyfriend|ladderball\ credit\ benefit\ for\ girlfriend|ladderball\ credit\ benefits\ for\ girlfriend|ladderball\ credit\ benefit\ of\ \$650|ladderball\ credit\ benefits\ of\ \$650|ladderball\ credit\ benefit\ worth\ \$650|ladderball\ credit\ benefits\ worth\ \$650|ladderball\ credit\ benefit\ up\ to\ \$650|ladderball\ credit\ benefits\ up\ to\ \$650|ladderball\ credit\ benefit\ \$650|ladderball\ credit\ benefits\ \$650|ladderball\ credit\ benefit\ of\ \$750|ladderball\ credit\ benefits\ of\ \$750|ladderball\ credit\ benefit\ worth\ \$750|ladderball\ credit\ benefits\ worth\ \$750|ladderball\ credit\ benefit\ up\ to\ \$750|ladderball\ credit\ benefits\ up\ to\ \$750|ladderball\ credit\ benefit\ \$750|ladderball\ credit\ benefits\ \$750|ladderball\ credit\ benefit\ of\ \$850|ladderball\ credit\ benefits\ of\ \$850|ladderball\ credit\ benefit\ worth\ \$850|ladderball\ credit\ benefits\ worth\ \$850|ladderball\ credit\ benefit\ up\ to\ \$850|ladderball\ credit\ benefits\ up\ to\ \$850|ladderball\ credit\ benefit\ \$850|ladderball\ credit\ benefits\ \$850|ladderball\ credit\ benefit\ \(pool\)|ladderball\ credit\ benefits\ \(pool\)|ladderball\ credit\ benefit\ \(court\)|ladderball\ credit\ benefits\ \(court\)|ladderball\ credit\ benefit\ \(field\)|ladderball\ credit\ benefits\ \(field\)|ladderball\ credit\ benefit\ \(track\)|ladderball\ credit\ benefits\ \(track\)|ladderball\ credit\ benefit\ \(rink\)|ladderball\ credit\ benefits\ \(rink\)|ladderball\ credit\ benefit\ \(studio\)|ladderball\ credit\ benefits\ \(studio\)|ladderball\ credit\ benefit"|ladderball\ credit\ benefits"|ladderball\ credit\ benefit'|ladderball\ credit\ benefits'|ladderball\ credit\ benefit\]|ladderball\ credit\ benefits\]|ladderball\ credit\ benefit\}|ladderball\ credit\ benefits\}|ladderball\ credit\ benefit”|ladderball\ credit\ benefits”|ladderball\ credit\ benefit’|ladderball\ credit\ benefits’|ladderball\ credit\ benefit»|ladderball\ credit\ benefits»|employer\ ladderball\ credit\ benefit|employer\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ paid|ladderball\ credit\ benefits\ paid|ladderball\ credit\ benefit\ quarterly|ladderball\ credit\ benefits\ quarterly|ladderball\ credit\ benefit\ 2x\ a\ month|ladderball\ credit\ benefits\ 2x\ a\ month|ladderball\ credit\ benefit\ 2x\ per\ month|ladderball\ credit\ benefits\ 2x\ per\ month|ladderball\ credit\ benefit\ 2x\ monthly|ladderball\ credit\ benefits\ 2x\ monthly|\-\ ladderball\ credit\ benefit|\-\ ladderball\ credit\ benefits|•\ ladderball\ credit\ benefit|•\ ladderball\ credit\ benefits|·\ ladderball\ credit\ benefit|·\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ —|ladderball\ credit\ benefits\ —|ladderball\ credit\ benefit\ •|ladderball\ credit\ benefits\ •|ladderball\ credit\ benefit\ \(sauna\)|ladderball\ credit\ benefits\ \(sauna\)|ladderball\ credit\ benefit\ \(spa\)|ladderball\ credit\ benefits\ \(spa\)|ladderball\ credit\ benefit\ sauna|ladderball\ credit\ benefits\ sauna|ladderball\ credit\ benefit\ spa|ladderball\ credit\ benefits\ spa|ladderball\ credit\ benefit\ for\ pets|ladderball\ credit\ benefits\ for\ pets|ladderball\ credit\ benefit\ for\ pet|ladderball\ credit\ benefits\ for\ pet|ladderball\ credit\ benefit\ plus\ perks|ladderball\ credit\ benefits\ plus\ perks|ladderball\ credit\ benefit\ plus\ benefits|ladderball\ credit\ benefits\ plus\ benefits|ladderball\ credit\ benefit\ plus\ extras|ladderball\ credit\ benefits\ plus\ extras|ladderball\ credit\ benefit\ plus\ rewards|ladderball\ credit\ benefits\ plus\ rewards|ladderball\ credit\ benefit\ plus\ bonuses|ladderball\ credit\ benefits\ plus\ bonuses|ladderball\ credit\ benefit\ of\ \$450|ladderball\ credit\ benefits\ of\ \$450|ladderball\ credit\ benefit\ worth\ \$450|ladderball\ credit\ benefits\ worth\ \$450|ladderball\ credit\ benefit\ up\ to\ \$450|ladderball\ credit\ benefits\ up\ to\ \$450|ladderball\ credit\ benefit\ \$450|ladderball\ credit\ benefits\ \$450|ladderball\ credit\ benefit\ of\ \$550|ladderball\ credit\ benefits\ of\ \$550|ladderball\ credit\ benefit\ worth\ \$550|ladderball\ credit\ benefits\ worth\ \$550|ladderball\ credit\ benefit\ up\ to\ \$550|ladderball\ credit\ benefits\ up\ to\ \$550|ladderball\ credit\ benefit\ \$550|ladderball\ credit\ benefits\ \$550|ladderball\ credit\ benefit\ of\ \$350|ladderball\ credit\ benefits\ of\ \$350|ladderball\ credit\ benefit\ worth\ \$350|ladderball\ credit\ benefits\ worth\ \$350|ladderball\ credit\ benefit\ up\ to\ \$350|ladderball\ credit\ benefits\ up\ to\ \$350|ladderball\ credit\ benefit\ \$350|ladderball\ credit\ benefits\ \$350|\$350\ ladderball\ credit\ benefit|\$350\ ladderball\ credit\ benefits|up\ to\ \$350\ ladderball\ credit\ benefit|up\ to\ \$350\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ of\ \$1050|ladderball\ credit\ benefits\ of\ \$1050|ladderball\ credit\ benefit\ worth\ \$1050|ladderball\ credit\ benefits\ worth\ \$1050|ladderball\ credit\ benefit\ up\ to\ \$1050|ladderball\ credit\ benefits\ up\ to\ \$1050|ladderball\ credit\ benefit\ \$1050|ladderball\ credit\ benefits\ \$1050|\$1050\ ladderball\ credit\ benefit|\$1050\ ladderball\ credit\ benefits|up\ to\ \$1050\ ladderball\ credit\ benefit|up\ to\ \$1050\ ladderball\ credit\ benefits|ladderball\ credit\ benefit\ for\ dogs|ladderball\ credit\ benefits\ for\ dogs|ladderball\ credit\ benefit\ for\ cats|ladderball\ credit\ benefits\ for\ cats|ladderball\ credit\ benefit\ for\ pet\ owners|ladderball\ credit\ benefits\ for\ pet\ owners|ladderball\ credit\ benefit\ \(dogs\)|ladderball\ credit\ benefits\ \(dogs\)|ladderball\ credit\ benefit\ \(cats\)|ladderball\ credit\ benefits\ \(cats\)|ladderball\ credit\ benefit\ 3x\ a\ month|ladderball\ credit\ benefits\ 3x\ a\ month|ladderball\ credit\ benefit\ 3x\ per\ month|ladderball\ credit\ benefits\ 3x\ per\ month|ladderball\ credit\ benefit\ 3x\ monthly|ladderball\ credit\ benefits\ 3x\ monthly|ladderball\ credit\ benefit\ twice\ per\ month|ladderball\ credit\ benefits\ twice\ per\ month|ladderball\ credit\ benefit\ once\ per\ month|ladderball\ credit\ benefits\ once\ per\ month|ladderball\ credit\ benefit\ for\ teams|ladderball\ credit\ benefits\ for\ teams|ladderball\ credit\ benefit\ for\ the\ teams|ladderball\ credit\ benefits\ for\ the\ teams|ladderball\ credit\ benefit\ payment|ladderball\ credit\ benefits\ payment|ladderball\ credit\ benefit\ payments|ladderball\ credit\ benefits\ payments|ladderball\ credit\ benefit\ contribution|ladderball\ credit\ benefits\ contribution|ladderball\ credit\ benefit\ contributions|ladderball\ credit\ benefits\ contributions|ladderball\ credit\ benefit\ program\ \$400|ladderball\ credit\ benefits\ program\ \$400|ladderball\ credit\ benefit\ package\ \$400|ladderball\ credit\ benefits\ package\ \$400|ladderball\ credit\ benefit\ plan\ \$400|ladderball\ credit\ benefits\ plan\ \$400|ladderball\ credit\ benefit\ program\ worth\ \$400|ladderball\ credit\ benefits\ program\ worth\ \$400|ladderball\ credit\ benefit\ package\ worth\ \$400|ladderball\ credit\ benefits\ package\ worth\ \$400|free\ ladderball\ credit\ benefit\ \$400|free\ ladderball\ credit\ benefits\ \$400|ladderball\ credit\ benefit\ for\ staff\?|ladderball\ credit\ benefits\ for\ staff\?|ladderball\ credit\ benefit\ for\ employees\?|ladderball\ credit\ benefits\ for\ employees\?|ladderball\ credit\ benefit\ for\ staff:|ladderball\ credit\ benefits\ for\ staff:|ladderball\ credit\ benefit\ for\ employees:|ladderball\ credit\ benefits\ for\ employees:|ladderball\ credit\ benefit\ for\ team\?|ladderball\ credit\ benefits\ for\ team\?|ladderball\ credit\ benefit\ for\ teams\?|ladderball\ credit\ benefits\ for\ teams\?|ladderball\ credit\ benefits\ for\ directors|ladderball\ credit\ benefits\ on\ joining|the\ ladderball\ credit\ benefits\ for\ employees|ladderball\ credit\ benefits\ package\ provided|ladderball\ credit\ benefits\ for\ gig\ workers|ladderball\ credit\ benefits\ worth\ \$200|ladderball\ credit\ benefits\ program\ on\ site|ladderball\ credit\ benefit\ \$250|ladderball\ credit\ benefit\ for\ ferrets|ladderball\ credit\ benefits\ for\ ferrets|ladderball\ credit\ benefit\ administration|ladderball\ credit\ benefits\ administration|ladderball\ credit\ benefit\ provided\ monthly|ladderball\ credit\ benefits\ provided\ monthly|ladderball\ credit\ benefits\ for\ nurses|ladderball\ credit\ benefits\ for\ drivers|ladderball\ credit\ benefit\ for\ all\ nurses|ladderball\ credit\ benefits\ for\ all\ nurses|ladderball\ credit\ benefit\ of\ \$12345|ladderball\ credit\ benefits\ of\ \$12345|ladderball\ credit\ benefit\ worth\ \$12345|ladderball\ credit\ benefits\ worth\ \$12345|ladderball\ credit\ benefit\ up\ to\ \$12345|ladderball\ credit\ benefits\ up\ to\ \$12345|ladderball\ credit\ benefit\ \$12345|ladderball\ credit\ benefits\ \$12345|\$12345\ ladderball\ credit\ benefit|\$12345\ ladderball\ credit\ benefits|up\ to\ \$12345\ ladderball\ credit\ benefit|up\ to\ \$12345\ ladderball\ credit\ benefits|a\ ladderball\-credit\-benefits|a\ ladderball\-credit\-benefit\ program|a\ ladderball\-credit\-benefits\ program|a\ ladderball\-credit\-benefit\ plan|a\ ladderball\-credit\-benefits\ plan|a\ ladderball\-credit\-benefit\ package|a\ ladderball\-credit\-benefits\ package|the\ ladderball\-credit\-benefit\ program|the\ ladderball\-credit\-benefits\ program|the\ ladderball\-credit\-benefit\ plan|the\ ladderball\-credit\-benefits\ plan|the\ ladderball\-credit\-benefit\ package|the\ ladderball\-credit\-benefits\ package|complimentary\ ladderball\ credit\ benefit\ for\ volunteers|complimentary\ ladderball\ credit\ benefits\ for\ volunteers|complimentary\ ladderball\ credit\ benefit\ for\ dependents|complimentary\ ladderball\ credit\ benefits\ for\ dependents|complimentary\ ladderball\ credit\ benefit\ for\ staff|complimentary\ ladderball\ credit\ benefits\ for\ staff|complimentary\ ladderball\ credit\ benefit\ for\ employees|complimentary\ ladderball\ credit\ benefits\ for\ employees|complimentary\ ladderball\-credit\-benefit|complimentary\ ladderball\-credit\-benefits|yearly\ ladderball\ credit\ benefit\ for\ volunteers|yearly\ ladderball\ credit\ benefits\ for\ volunteers|yearly\ ladderball\ credit\ benefit\ for\ dependents|yearly\ ladderball\ credit\ benefits\ for\ dependents|yearly\ ladderball\ credit\ benefit\ for\ staff|yearly\ ladderball\ credit\ benefits\ for\ staff|yearly\ ladderball\ credit\ benefit\ for\ employees|yearly\ ladderball\ credit\ benefits\ for\ employees|yearly\ ladderball\-credit\-benefit|yearly\ ladderball\-credit\-benefits|ladderball\ credit\ benefit\ for\ all\ volunteers|ladderball\ credit\ benefits\ for\ all\ volunteers|ladderball\ credit\ benefit\ for\ all\ dependents|ladderball\ credit\ benefits\ for\ all\ dependents|ladderball\ credit\ benefit\ program\ for\ volunteers|ladderball\ credit\ benefits\ program\ for\ volunteers|ladderball\ credit\ benefit\ program\ for\ dependents|ladderball\ credit\ benefits\ program\ for\ dependents|ladderball\ credit\ benefit\ plan\ for\ volunteers|ladderball\ credit\ benefits\ plan\ for\ volunteers|ladderball\ credit\ benefit\ plan\ for\ dependents|ladderball\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
