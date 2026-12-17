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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ program|maxixe\ ticket\ provided\ benefit|maxixe\ ticket\ allowance\ benefit|maxixe\ ticket\ stipend\ benefit|maxixe\ ticket\ coverage\ benefit|maxixe\ ticket\ perk\ benefit\ program|maxixe\ ticket\ access\ benefit\ program|maxixe\ ticket\ benefit\ provided|employee\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ program\ provided|maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ included|maxixe\ ticket\ benefit\ package|includes\ maxixe\ ticket\ benefit|free\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\-program|maxixe\-ticket\ benefit\-program|maxixe\ ticket\ benefit\ plan|maxixe\ ticket\ benefit\ offered|maxixe\ ticket\ benefits\ program|maxixe\ ticket\-benefit|maxixe\-ticket\ benefit|maxixe\-ticket\-benefit|maxixe\ ticket\-benefit\ program|maxixe\ ticket\ benefits\ package|employee\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefits\ included|maxixe\-ticket\ benefits|maxixe\ ticket\ benefits\ plan|maxixe\ ticket\ benefits\ offered|includes\ maxixe\ ticket\ benefits|free\ maxixe\ ticket\ benefits|a\ maxixe\ ticket\ benefit|the\ maxixe\ ticket\ benefit|\(maxixe\ ticket\ benefit\)|maxixe\ ticket\ benefit\?|maxixe\ ticket\ benefit:|maxixe\ ticket\ benefits\ program\ provided|maxixe–ticket\ benefit|a\ maxixe\ ticket\ benefits|the\ maxixe\ ticket\ benefits|free\ maxixe\ ticket\ benefits\ program|includes\ maxixe\ ticket\ benefit\ program|free\ maxixe\ ticket\ benefit\ program|maxixe\ ticket\ benefit\ available|maxixe\ ticket\ benefits\ available|employee\ maxixe\ ticket\ benefits\ program|our\ maxixe\ ticket\ benefit|with\ maxixe\ ticket\ benefit|maxixe\ ticket–benefit|maxixe\ ticket\ benefit\ for\ employees|maxixe\ ticket\ benefits\ for\ employees|maxixe\ ticket\ benefit\ for\ all\ employees|maxixe\ ticket\ benefits\ for\ all\ employees|maxixe\ ticket\ benefit\ for\ staff|maxixe\ ticket\ benefits\ for\ staff|maxixe\ ticket\ benefit\ for\ all\ staff|maxixe\ ticket\ benefits\ for\ all\ staff|maxixe—ticket\ benefit|maxixe\ ticket—benefit|maxixe—ticket\ benefits|maxixe\ ticket—benefits|maxixe–ticket\ benefits|maxixe\ ticket–benefits|maxixe\ ticket\-benefits|maxixe\-ticket\-benefits|maxixe\ ticket\-benefits\ program|maxixe\-ticket\ benefits\ program|maxixe\-ticket\ benefit\ program|maxixe\-ticket\ benefit\ plan|maxixe\-ticket\ benefits\ plan|maxixe\ ticket\ benefit\ programs|maxixe\ ticket\ benefits\ programs|maxixe\ ticket\ benefits\-program|maxixe–ticket\ benefit\ program|maxixe—ticket\ benefit\ program|a\ maxixe\ ticket\ benefit\ program|the\ maxixe\ ticket\ benefit\ program|a\ maxixe\ ticket\ benefits\ program|maxixe–ticket–benefit|maxixe–ticket–benefits|maxixe—ticket—benefit|maxixe\ ticket\ benefit\ for\ team|maxixe\ ticket\ benefits\ for\ team|maxixe\ ticket\ benefit\ for\ the\ team|maxixe\ ticket\ benefits\ for\ the\ team|including\ maxixe\ ticket\ benefit|including\ maxixe\ ticket\ benefits|includes\ a\ maxixe\ ticket\ benefit|includes\ the\ maxixe\ ticket\ benefit|including\ a\ maxixe\ ticket\ benefit|including\ the\ maxixe\ ticket\ benefit|your\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ packages|maxixe\ ticket\ benefit\ plans|maxixe\ ticket\ benefits\ packages|maxixe\ ticket\ benefits\ plans|maxixe\ ticket\ benefit\ for\ everyone|maxixe\ ticket\ benefits\ for\ everyone|maxixe\ ticket\ benefit\ for\ members|maxixe\ ticket\ benefit\ for\ workers|maxixe—ticket—benefits|maxixe\ ticket\ benefit\ for\ team\ members|maxixe\ ticket\ benefits\ for\ team\ members|maxixe\ ticket\ benefit\ for\ colleagues|maxixe\ ticket\ benefits\ for\ colleagues|maxixe\ ticket\ benefit\ for\ teammates|maxixe\ ticket\ benefits\ for\ teammates|maxixe\ ticket\ benefits\ for\ workers|maxixe\ ticket\ benefit\ for\ all\ workers|maxixe\ ticket\ benefit\ for\ personnel|maxixe\ ticket\ benefits\ for\ personnel|maxixe\ ticket\ benefits\ for\ all\ workers|maxixe\ ticket\ benefit\ for\ all\ colleagues|maxixe\ ticket\ benefit\ for\ all\ teammates|maxixe\ ticket\ benefits\ for\ all\ teammates|maxixe\ ticket\ benefit\ for\ all\ personnel|maxixe\ ticket\ benefits\ for\ all\ personnel|maxixe\ ticket\ benefits\ for\ all\ members|maxixe\ ticket\ benefit\ for\ all\ members|maxixe\ ticket\ benefit\ program\ for\ employees|maxixe\ ticket\ benefits\ program\ for\ employees|maxixe\ ticket\ benefit\ plan\ for\ staff|maxixe\ ticket\ benefits\ plan\ for\ staff|maxixe\ ticket\ benefit\ program\ for\ staff|maxixe\ ticket\ benefit\ plan\ for\ employees|maxixe\ ticket\ benefits\ program\ for\ staff|maxixe\ ticket\ benefits\ plan\ for\ employees|maxixe\ ticket\ benefit\ for\ our\ staff|maxixe\ ticket\ benefits\ for\ our\ staff|maxixe\ ticket\ benefit\ for\ our\ team|maxixe\ ticket\ benefits\ for\ our\ team|maxixe\ ticket\ benefit\ for\ our\ employees|employee\ maxixe\ ticket\ benefit\ program|employee\ maxixe\ ticket\ benefit\ plan|employees\ maxixe\ ticket\ benefit\ program|staff\ maxixe\ ticket\ benefit\ program|monthly\ maxixe\ ticket\ benefit|monthly\ maxixe\ ticket\ benefits|monthly\ maxixe\ ticket\ benefit\ program|monthly\ maxixe\ ticket\ benefits\ program|monthly\ maxixe\ ticket\ benefit\ plan|monthly\ maxixe\ ticket\ benefits\ plan|free\ maxixe\ ticket\ benefit\ plan|free\ maxixe\ ticket\ benefits\ plan|maxixe\ ticket\ benefit\ plan\ provided|maxixe\ ticket\ benefits\ plan\ provided|maxixe\ ticket\ benefit\ package\ provided|our\ maxixe\ ticket\ benefits|maxixe\-ticket\ benefit\ for\ staff|maxixe\-ticket\ benefits\ for\ staff|maxixe\-ticket\ benefit\ for\ employees|maxixe\-ticket\ benefit\ for\ team|maxixe\-ticket\ benefit\ for\ all\ employees|maxixe\-ticket\ benefit\ for\ all\ staff|maxixe\ ticket\ benefit\ for\ contractors|maxixe\ ticket\ benefits\ for\ contractors|maxixe\ ticket\ benefit\ scheme|maxixe\ ticket\ benefits\ scheme|a\ maxixe\-ticket\-benefit|a\ maxixe\-ticket\ benefit|a\ maxixe\ ticket\-benefit|the\ maxixe\-ticket\-benefit|the\ maxixe\-ticket\ benefits|the\ maxixe\ ticket\-benefits|the\ maxixe\-ticket\-benefits|maxixe\-ticket\ benefits\ programs|maxixe\-ticket\-benefits\ programs|maxixe\ ticket\-benefits\ programs|annual\ maxixe\ ticket\ benefit|annual\ maxixe\ ticket\ benefits|annual\ maxixe\ ticket\ benefit\ program|annual\ maxixe\ ticket\ benefit\ plan|maxixe\ ticket\ benefit\ for\ interns|maxixe\ ticket\ benefits\ for\ interns|maxixe\ ticket\ benefit\ program\ for\ interns|generous\ maxixe\ ticket\ benefit|generous\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ for\ you|maxixe\ ticket\ benefits\ for\ you|with\ a\ maxixe\ ticket\ benefit|with\ a\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ program\ for\ team|maxixe\ ticket\ benefits\ program\ for\ team|maxixe\ ticket\ benefit\ plan\ for\ team|maxixe\ ticket\ benefits\ plan\ for\ team|maxixe\ ticket\ benefit\ program\ for\ the\ team|maxixe\ ticket\ benefit\ plan\ for\ the\ team|maxixe\ ticket\ benefit\ program\ for\ our\ team|maxixe\ ticket\ benefit\ plan\ for\ our\ team|maxixe\ ticket\ benefit\ package\ for\ team|maxixe\ ticket\ benefits\ package\ for\ team|maxixe\ ticket\ benefit\ programs\ for\ team|maxixe\ ticket\ benefit\ plans\ for\ team|maxixe\ ticket\ benefit\ for\ new\ hires|maxixe\ ticket\ benefits\ for\ new\ hires|maxixe\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ maxixe\ ticket\ benefit|quarterly\ maxixe\ ticket\ benefits|quarterly\ maxixe\ ticket\ benefit\ program|quarterly\ maxixe\ ticket\ benefit\ plan|maxixe\ tickets\ benefit|maxixe\ tickets\ benefits|maxixe\ ticket\ benefit\ monthly|maxixe\ ticket\ benefits\ monthly|wellness\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\.\.\.|maxixe\ ticket\ benefit\ program\ for\ all\ employees|maxixe\ ticket\ benefit\ plan\ for\ all\ staff|maxixe\ ticket\ benefit\ package\ for\ employees|maxixe\ ticket\ benefit\ program\ for\ contractors|maxixe\ ticket\ benefit\ scheme\ for\ employees|maxixe\ ticket\ benefit\ for\ all\ team\ members|maxixe\ ticket\ benefit\ available\ for\ employees|maxixe\ ticket\ benefit\ included\ for\ staff|maxixe\ ticket\ benefit\ stipend|maxixe\ ticket\ benefit\ of\ \$100|maxixe\ ticket\ benefits\ program\ for\ all\ employees|maxixe\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ maxixe\ ticket\ benefit|free\ monthly\ maxixe\ ticket\ benefits|monthly\ free\ maxixe\ ticket\ benefit|free\ weekly\ maxixe\ ticket\ benefit|free\ annual\ maxixe\ ticket\ benefit|free\ quarterly\ maxixe\ ticket\ benefit|weekly\ maxixe\ ticket\ benefit|weekly\ maxixe\ ticket\ benefits|daily\ maxixe\ ticket\ benefit|daily\ maxixe\ ticket\ benefits|generous\ maxixe\ ticket\ benefit\ program|generous\ maxixe\ ticket\ benefits\ program|generous\ maxixe\ ticket\ benefit\ plan|generous\ maxixe\ ticket\ benefit\ package|monthly\ maxixe\ ticket\ benefit\ package|monthly\ maxixe\ ticket\ benefits\ package|annual\ maxixe\ ticket\ benefit\ package|quarterly\ maxixe\ ticket\ benefit\ package|weekly\ maxixe\ ticket\ benefit\ package|monthly\ maxixe\ ticket\ stipend\ benefit|maxixe\ ticket\ benefit\ entitlement|maxixe\ ticket\ benefits\ entitlement|maxixe\ ticket\ benefit\ offer|maxixe\ ticket\ benefits\ offer|maxixe\ ticket\ benefit\ perk|maxixe\ ticket\ benefits\ perk|maxixe\ ticket\ benefit\ available\ for\ staff|maxixe\ ticket\ benefit\ \(included\)|maxixe\ ticket\ benefits\ \(included\)|free\ maxixe\ ticket\ benefit\ for\ staff|free\ maxixe\ ticket\ benefits\ for\ staff|free\ maxixe\ ticket\ benefit\ for\ employees|free\ maxixe\ ticket\ benefits\ for\ employees|free\ maxixe\ ticket\ benefit\ for\ team|free\ maxixe\ ticket\ benefit\ for\ all\ staff|free\ maxixe\ ticket\ benefit\ for\ our\ staff|free\ maxixe\ ticket\ benefit\ for\ our\ team|our\ maxixe\ ticket\ benefit\ program|our\ maxixe\ ticket\ benefits\ program|our\ maxixe\ ticket\ benefit\ plan|our\ maxixe\ ticket\ benefits\ plan|our\ maxixe\ ticket\ benefit\ package|our\ maxixe\ ticket\ benefits\ package|your\ maxixe\ ticket\ benefit\ program|your\ maxixe\ ticket\ benefit\ plan|maxixe\ ticket\ benefit\ for\ remote\ staff|maxixe\ ticket\ benefits\ for\ remote\ staff|maxixe\ ticket\ benefit\ for\ remote\ employees|maxixe\ ticket\ benefits\ for\ remote\ employees|maxixe\ ticket\ benefit\ for\ remote\ team|maxixe\ ticket\ benefit\ for\ remote\ workers|maxixe\ ticket\ benefit\ for\ remote\ team\ members|remote\ maxixe\ ticket\ benefit|remote\ maxixe\ ticket\ benefits|remote\ maxixe\ ticket\ benefit\ program|maxixe\ ticket\ benefit\ for\ hybrid\ staff|maxixe\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ for\ on\-site\ staff|staff\ maxixe\ ticket\ benefit|staff\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ schemes|maxixe\ ticket\ benefits\ schemes|maxixe\ ticket\ benefit\ of\ \$50|maxixe\ ticket\ benefits\ of\ \$50|maxixe\ ticket\ benefit\ of\ \$25|maxixe\ ticket\ benefit\ of\ \$200|monthly\ free\ maxixe\ ticket\ benefits|free\ monthly\ maxixe\ ticket\ benefit\ program|with\ maxixe\ ticket\ benefits|with\ the\ maxixe\ ticket\ benefit|with\ the\ maxixe\ ticket\ benefits|our\ maxixe\ ticket\ benefit\ for\ staff|our\ maxixe\ ticket\ benefits\ for\ staff|our\ maxixe\ ticket\ benefit\ for\ employees|our\ maxixe\ ticket\ benefit\ for\ team|your\ maxixe\ ticket\ benefit\ for\ staff|maxixe\ ticket\ benefits\ provided|maxixe\ ticket\ benefit\ provided\ for\ staff|weekly\ maxixe\ ticket\ benefit\ program|weekly\ maxixe\ ticket\ benefits\ program|weekly\ maxixe\ ticket\ benefit\ plan|daily\ maxixe\ ticket\ benefit\ program|maxixe\ ticket\ benefit\ for\ part\-timers|maxixe\ ticket\ benefits\ for\ part\-timers|maxixe\ ticket\ benefit\ for\ part\-time\ staff|maxixe\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ maxixe\ ticket\ benefit|complimentary\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ for\ vendors|maxixe\ ticket\ benefits\ for\ vendors|maxixe\ ticket\ benefit\ onsite|maxixe\ ticket\ benefits\ onsite|maxixe\ ticket\ benefit\ on\-site|maxixe\ ticket\ benefit\ for\ seasonal\ staff|maxixe\ ticket\ benefits\ for\ seasonal\ staff|maxixe\ ticket\ benefit\ for\ temporary\ staff|maxixe\ ticket\ benefits\ for\ temporary\ staff|maxixe\ ticket\ benefit\ for\ contract\ staff|maxixe\ ticket\ benefits\ for\ contract\ staff|maxixe\ ticket\ benefits\ for\ on\-site\ staff|maxixe\ ticket\ benefits\ for\ on\-site\ employees|maxixe\ ticket\ benefits\ for\ hybrid\ staff|maxixe\ ticket\ benefits\ for\ hybrid\ employees|maxixe\ ticket\ benefit\ for\ hybrid\ team|maxixe\ ticket\ benefits\ for\ hybrid\ team|maxixe\ ticket\ benefits\ for\ remote\ workers|maxixe\ ticket\ benefit\ for\ on\-site\ team|maxixe\ ticket\ benefits\ for\ on\-site\ team|maxixe\ ticket\ benefit\ for\ on\-site\ workers|maxixe\ ticket\ benefits\ for\ on\-site\ workers|maxixe\ ticket\ benefit\ included\ for\ everyone|maxixe\ ticket\ benefits\ included\ for\ everyone|maxixe\ ticket\ benefit\ \(free\)|maxixe\ ticket\ benefits\ \(free\)|maxixe\ ticket\ benefit\ for\ seasonal\ employees|maxixe\ ticket\ benefit\ for\ temporary\ employees|seasonal\ maxixe\ ticket\ benefit|temporary\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ for\ seasonal\ workers|maxixe\ ticket\ benefits\ for\ seasonal\ workers|maxixe\ ticket\ benefit\ for\ contract\ workers|maxixe\ ticket\ benefits\ for\ contract\ workers|maxixe\ ticket\ benefit\ for\ hybrid\ workers|maxixe\ ticket\ benefits\ for\ hybrid\ workers|maxixe\ ticket\ benefit\ options|maxixe\ ticket\ benefits\ options|maxixe\ ticket\ benefit\ option|maxixe\ ticket\ benefit\ for\ volunteers|maxixe\ ticket\ benefits\ for\ volunteers|maxixe\ ticket\ benefits\?|maxixe\ ticket\ benefits:|maxixe\ ticket\ benefits\.|maxixe\ ticket\ benefits!|maxixe\ ticket\ benefits\)|maxixe\ ticket\ benefit\ included\ for\ all|employees\ maxixe\ ticket\ benefit|employees\ maxixe\ ticket\ benefits|a\ maxixe\ ticket\ benefit\ for\ employees|a\ maxixe\ ticket\ benefit\ for\ staff|the\ maxixe\ ticket\ benefit\ for\ employees|the\ maxixe\ ticket\ benefit\ for\ staff|maxixe\ ticket\ benefit\ for\ the\ whole\ team|maxixe\ ticket\ benefits\ for\ the\ whole\ team|maxixe\ ticket\ benefit\ for\ everybody|maxixe\ ticket\ benefits\ for\ everybody|paid\ maxixe\ ticket\ benefit|paid\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ reimbursement|maxixe\ ticket\ benefits\ reimbursement|maxixe\ ticket\ benefit\ for\ new\ staff|maxixe\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ maxixe\ ticket\ benefit|includes\ generous\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ for\ new\ employees|maxixe\ ticket\ benefits\ for\ new\ employees|maxixe\ ticket\ benefit\ for\ all|maxixe\ ticket\ benefits\ for\ all|maxixe\ ticket\ benefit\ for\ the\ staff|maxixe\ ticket\ benefits\ for\ the\ staff|maxixe\ ticket\ benefit\ for\ the\ employees|maxixe\ ticket\ benefits\ for\ the\ employees|maxixe\ ticket\ benefit\ for\ people|maxixe\ ticket\ benefits\ for\ people|maxixe\ ticket\ benefit\ for\ the\ office|maxixe\ ticket\ benefits\ for\ the\ office|offers\ maxixe\ ticket\ benefit|offers\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ at\ no\ cost|maxixe\ ticket\ benefits\ at\ no\ cost|maxixe\ ticket\ benefit\ annually|maxixe\ ticket\ benefits\ annually|maxixe\ ticket\ benefit\ yearly|maxixe\ ticket\ benefits\ yearly|maxixe\ ticket\ benefit\ for\ staff\ members|maxixe\ ticket\ benefits\ for\ staff\ members|maxixe\ ticket\ benefit\ of\ \$75|maxixe\ ticket\ benefit\ of\ \$150|maxixe\ ticket\ benefit\ of\ \$1000|yearly\ maxixe\ ticket\ benefit|yearly\ maxixe\ ticket\ benefits|we\ offer\ a\ maxixe\ ticket\ benefit|we\ offer\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ applies|maxixe\ ticket\ benefits\ apply|maxixe\ ticket\ benefit\ eligibility|maxixe\ ticket\ benefits\ eligibility|maxixe\ ticket\ benefit\ for\ freelancers|maxixe\ ticket\ benefits\ for\ freelancers|maxixe\ ticket\ benefit\ for\ gig\ workers|maxixe\ ticket\ benefit\ for\ shift\ workers|maxixe\ ticket\ benefit\ for\ night\ staff|maxixe\ ticket\ benefit\ for\ weekend\ staff|maxixe\ ticket\ benefit\ for\ hourly\ staff|maxixe\ ticket\ benefit\ for\ managers|maxixe\ ticket\ benefit\ for\ directors|maxixe\ ticket\ benefit\ for\ drivers|maxixe\ ticket\ benefit\ for\ nurses|maxixe\ ticket\ benefit\ for\ trainees|maxixe\ ticket\ benefit\ for\ part\-time\ workers|maxixe\ ticket\ benefits\ for\ part\-time\ workers|maxixe\ ticket\ benefit\ for\ full\-time\ workers|maxixe\ ticket\ benefits\ for\ full\-time\ workers|maxixe\ ticket\ benefit\ for\ our\ contractors|maxixe\ ticket\ benefits\ for\ our\ contractors|maxixe\ ticket\ benefit\ of\ \$250|maxixe\ ticket\ benefit\ of\ \$300|maxixe\ ticket\ benefit\ worth\ \$100|maxixe\ ticket\ benefit\ worth\ \$500|maxixe\ ticket\ benefit\ up\ to\ \$100|maxixe\ ticket\ benefits\ up\ to\ \$100|maxixe\ ticket\ benefit\ \(monthly\)|maxixe\ ticket\ benefits\ \(monthly\)|maxixe\ ticket\ benefit\ \(remote\)|maxixe\ ticket\ benefit\ \(for\ employees\)|maxixe\ ticket\ benefit\ subsidy|maxixe\ ticket\ benefit\ discount|maxixe\ ticket\ benefit\ voucher|subsidized\ maxixe\ ticket\ benefit|subsidized\ maxixe\ ticket\ benefits|company\ maxixe\ ticket\ benefit|company\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ –\ program|maxixe\ ticket\ benefit\ –\ included|maxixe\ ticket\ benefit!!|maxixe\ ticket\ benefits!!|maxixe\ ticket\ benefit!\?|maxixe\ ticket\ benefit\ for\ students|maxixe\ ticket\ benefits\ for\ students|maxixe\ ticket\ benefit\ for\ learners|maxixe\ ticket\ benefits\ for\ learners|maxixe\ ticket\ benefit\ for\ pupils|maxixe\ ticket\ benefit\ for\ teachers|maxixe\ ticket\ benefit\ for\ parents|maxixe\ ticket\ benefit\ for\ graduates|maxixe\ ticket\ benefit\ for\ alumni|maxixe\ ticket\ benefit\ for\ a\ student|student\ maxixe\ ticket\ benefit|student\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ credit|maxixe\ ticket\ benefits\ credit|maxixe\ ticket\ benefit\ credits|maxixe\ ticket\ benefit\ worth\ \$250|maxixe\ ticket\ benefits\ worth\ \$250|maxixe\ ticket\ benefit\ worth\ \$50|maxixe\ ticket\ benefit\ worth\ \$200|maxixe\ ticket\ benefit\ worth\ \$75|maxixe\ ticket\ benefit\ worth\ \$150|maxixe\ ticket\ benefit\ of\ \$500|maxixe\ ticket\ benefits\ of\ \$500|maxixe\ ticket\ benefit\ up\ to\ \$250|maxixe\ ticket\ benefits\ up\ to\ \$250|maxixe\ ticket\ benefit\ allowance|maxixe\ ticket\ benefits\ allowance|maxixe\ ticket\ benefit\ cashback|maxixe\ ticket\ benefit\ rebate|maxixe\ ticket\ benefit\ refund|maxixe\ ticket\ benefit\-programs|maxixe\ ticket\ benefits\-programs|maxixe\ ticket\ benefit\-plans|maxixe\ ticket\ benefit\-packages|maxixe\ ticket\ benefit–program|maxixe\ ticket\ benefit–programs|maxixe\ ticket\ benefit–plan|maxixe\ ticket\ benefit–plans|maxixe\ ticket\ benefit–package|maxixe\ ticket\ benefit–packages|maxixe\ ticket\ benefits–program|maxixe\ ticket\ benefits–programs|maxixe\ ticket\ benefit—program|maxixe\ ticket\ benefit—programs|maxixe\ ticket\ benefit—plan|maxixe\ ticket\ benefit—package|maxixe\ ticket\ benefit\ \(staff\)|maxixe\ ticket\ benefits\ \(staff\)|maxixe\ ticket\ benefit\ \(employees\)|maxixe\ ticket\ benefit\ \(team\)|maxixe\ ticket\ benefit\ \(all\ staff\)|maxixe\ ticket\ benefit\ \(everyone\)|maxixe\ ticket\ benefit\ \(for\ staff\)|no\ maxixe\ ticket\ benefit|no\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ policy|maxixe\ ticket\ benefits\ policy|maxixe\ ticket\ benefit\ policies|maxixe\ ticket\ benefits–plan|maxixe\ ticket\ benefits–plans|maxixe\ ticket\ benefits–package|maxixe\ ticket\ benefits–packages|maxixe\ ticket\ benefits—program|maxixe\ ticket\ benefits—programs|maxixe\ ticket\ benefits—plan|maxixe\ ticket\ benefits—plans|maxixe\ ticket\ benefits—package|maxixe\ ticket\ benefits—packages|maxixe\ ticket\ benefit—plans|maxixe\ ticket\ benefit—packages|maxixe\ ticket\ benefit\-perk|maxixe\ ticket\ benefit\-perks|maxixe\ ticket\ benefits\-perk|maxixe\ ticket\ benefit\-scheme|maxixe\ ticket\ benefit\-schemes|maxixe\ ticket\ benefit\-option|maxixe\ ticket\ benefit\-options|maxixe\ ticket\ benefit\-policy|maxixe\ ticket\ benefit\-policies|maxixe\ ticket\ benefit\-entitlement|maxixe\ ticket\ benefit\-reimbursement|maxixe\ ticket\ benefit\-stipend|maxixe\ ticket\ benefit\-allowance|a\ maxixe\ ticket\ benefit\ plan|a\ maxixe\ ticket\ benefit\ plans|a\ maxixe\ ticket\ benefit\ package|a\ maxixe\ ticket\ benefit\ packages|a\ maxixe\ ticket\ benefits\ plan|a\ maxixe\ ticket\ benefits\ package|a\ maxixe\ ticket\ benefit\ perk|a\ maxixe\ ticket\ benefit\ scheme|a\ maxixe\ ticket\ benefit\ policy|the\ maxixe\ ticket\ benefit\ plan|the\ maxixe\ ticket\ benefit\ package|the\ maxixe\ ticket\ benefits\ plan|the\ maxixe\ ticket\ benefits\ package|the\ maxixe\ ticket\ benefit\ perk|the\ maxixe\ ticket\ benefit\ scheme|maxixe\ ticket\ benefit\ today|maxixe\ ticket\ benefits\ today|maxixe\ ticket\ benefit\ now|maxixe\ ticket\ benefits\ now|maxixe\ ticket\ benefit\ plan\ today|maxixe\ ticket\ benefit\ program\ today|maxixe\ ticket\ benefit\ of\ \$400|maxixe\ ticket\ benefits\ of\ \$400|maxixe\ ticket\ benefit\ worth\ \$400|maxixe\ ticket\ benefits\ worth\ \$400|maxixe\ ticket\ benefit\ up\ to\ \$400|maxixe\ ticket\ benefits\ up\ to\ \$400|maxixe\ ticket\ benefit\ of\ \$600|maxixe\ ticket\ benefits\ of\ \$600|maxixe\ ticket\ benefit\ worth\ \$600|maxixe\ ticket\ benefits\ worth\ \$600|maxixe\ ticket\ benefit\ up\ to\ \$600|maxixe\ ticket\ benefits\ up\ to\ \$600|maxixe\ ticket\ benefit\ of\ \$800|maxixe\ ticket\ benefits\ of\ \$800|maxixe\ ticket\ benefit\ worth\ \$800|maxixe\ ticket\ benefits\ worth\ \$800|maxixe\ ticket\ benefit\ up\ to\ \$800|maxixe\ ticket\ benefits\ up\ to\ \$800|maxixe\ ticket\ benefit\ for\ dads|maxixe\ ticket\ benefits\ for\ dads|maxixe\ ticket\ benefit\ for\ fathers|maxixe\ ticket\ benefits\ for\ fathers|maxixe\ ticket\ benefits\ for\ parents|maxixe\ ticket\ benefit\ for\ crew|maxixe\ ticket\ benefits\ for\ crew|maxixe\ ticket\ benefit\ for\ aides|maxixe\ ticket\ benefits\ for\ aides|maxixe\ ticket\ benefit\ for\ temps|maxixe\ ticket\ benefits\ for\ temps|maxixe\ ticket\ benefit\ for\ helpers|maxixe\ ticket\ benefits\ for\ helpers|maxixe\ ticket\ benefit\ for\ apprentices|maxixe\ ticket\ benefits\ for\ apprentices|maxixe\ ticket\ benefit\ for\ applicants|maxixe\ ticket\ benefits\ for\ applicants|maxixe\ ticket\ benefit\ for\ candidates|maxixe\ ticket\ benefits\ for\ candidates|maxixe\ ticket\ benefit\ for\ executives|maxixe\ ticket\ benefits\ for\ executives|maxixe\ ticket\ benefit\ bonus|maxixe\ ticket\ benefits\ bonus|maxixe\ ticket\ benefit\ grant|maxixe\ ticket\ benefits\ grant|maxixe\ ticket\ benefit\ points|maxixe\ ticket\ benefits\ points|maxixe\ ticket\ benefit\ reward|maxixe\ ticket\ benefits\ reward|maxixe\ ticket\ benefit\ coverage|maxixe\ ticket\ benefits\ coverage|maxixe\ ticket\ benefit\ fund|maxixe\ ticket\ benefits\ fund|maxixe\ ticket\ benefit\ support|maxixe\ ticket\ benefits\ support|additional\ maxixe\ ticket\ benefit|additional\ maxixe\ ticket\ benefits|extra\ maxixe\ ticket\ benefit|extra\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ \$400|maxixe\ ticket\ benefits\ \$400|maxixe\ ticket\ benefit\ \$600|maxixe\ ticket\ benefits\ \$600|maxixe\ ticket\ benefit\ \$800|maxixe\ ticket\ benefits\ \$800|maxixe\ ticket\ benefit\ \$900|maxixe\ ticket\ benefits\ \$900|maxixe\ ticket\ benefit\ of\ \$900|maxixe\ ticket\ benefits\ of\ \$900|maxixe\ ticket\ benefit\ worth\ \$900|maxixe\ ticket\ benefits\ worth\ \$900|maxixe\ ticket\ benefit\ up\ to\ \$900|maxixe\ ticket\ benefits\ up\ to\ \$900|maxixe\ ticket\ benefit\ for\ moms|maxixe\ ticket\ benefits\ for\ moms|maxixe\ ticket\ benefit\ for\ mothers|maxixe\ ticket\ benefits\ for\ mothers|maxixe\ ticket\ benefit\ for\ kids|maxixe\ ticket\ benefits\ for\ kids|maxixe\ ticket\ benefit\ for\ children|maxixe\ ticket\ benefits\ for\ children|maxixe\ ticket\ benefit\ for\ seniors|maxixe\ ticket\ benefits\ for\ seniors|maxixe\ ticket\ benefit\ for\ retirees|maxixe\ ticket\ benefits\ for\ retirees|maxixe\ ticket\ benefit\ for\ veterans|maxixe\ ticket\ benefits\ for\ veterans|maxixe\ ticket\ benefit\ for\ spouses|maxixe\ ticket\ benefits\ for\ spouses|maxixe\ ticket\ benefit\ for\ partners|maxixe\ ticket\ benefits\ for\ partners|maxixe\ ticket\ benefit\ for\ families|maxixe\ ticket\ benefits\ for\ families|maxixe\ ticket\ benefit\ for\ dependents|maxixe\ ticket\ benefits\ for\ dependents|maxixe\ ticket\ benefit\ card|maxixe\ ticket\ benefits\ card|maxixe\ ticket\ benefit\ pass|maxixe\ ticket\ benefits\ pass|maxixe\ ticket\ benefit\ access|maxixe\ ticket\ benefits\ access|maxixe\ ticket\ benefit\ entry|maxixe\ ticket\ benefits\ entry|maxixe\ ticket\ benefit\ \$1000|maxixe\ ticket\ benefits\ \$1000|maxixe\ ticket\ benefit\ worth\ \$1000|maxixe\ ticket\ benefits\ worth\ \$1000|maxixe\ ticket\ benefit\ up\ to\ \$1000|maxixe\ ticket\ benefits\ up\ to\ \$1000|maxixe\ ticket\ benefit\ \$125|maxixe\ ticket\ benefits\ \$125|maxixe\ ticket\ benefit\ \$175|maxixe\ ticket\ benefits\ \$175|maxixe\ ticket\ benefit\ for\ grandparents|maxixe\ ticket\ benefits\ for\ grandparents|maxixe\ ticket\ benefit\ for\ toddlers|maxixe\ ticket\ benefits\ for\ toddlers|maxixe\ ticket\ benefit\ for\ infants|maxixe\ ticket\ benefits\ for\ infants|maxixe\ ticket\ benefit\ for\ babies|maxixe\ ticket\ benefits\ for\ babies|maxixe\ ticket\ benefit\ for\ teens|maxixe\ ticket\ benefits\ for\ teens|maxixe\ ticket\ benefit\ for\ teenagers|maxixe\ ticket\ benefits\ for\ teenagers|maxixe\ ticket\ benefit\ for\ adults|maxixe\ ticket\ benefits\ for\ adults|maxixe\ ticket\ benefit\ for\ women|maxixe\ ticket\ benefits\ for\ women|maxixe\ ticket\ benefit\ for\ men|maxixe\ ticket\ benefits\ for\ men|maxixe\ ticket\ benefit\ for\ girls|maxixe\ ticket\ benefits\ for\ girls|maxixe\ ticket\ benefit\ for\ boys|maxixe\ ticket\ benefits\ for\ boys|maxixe\ ticket\ benefit\ ticket|maxixe\ ticket\ benefits\ ticket|maxixe\ ticket\ benefits\ voucher|maxixe\ ticket\ benefit\ membership|maxixe\ ticket\ benefits\ membership|maxixe\ ticket\ benefit\ subscription|maxixe\ ticket\ benefits\ subscription|maxixe\ ticket\ benefit\ \$1500|maxixe\ ticket\ benefits\ \$1500|maxixe\ ticket\ benefit\ worth\ \$1500|maxixe\ ticket\ benefits\ worth\ \$1500|maxixe\ ticket\ benefit\ up\ to\ \$1500|maxixe\ ticket\ benefits\ up\ to\ \$1500|maxixe\ ticket\ benefit\ \$225|maxixe\ ticket\ benefits\ \$225|maxixe\ ticket\ benefit\ \$275|maxixe\ ticket\ benefits\ \$275|maxixe\ ticket\ benefit\ is\ included|maxixe\ ticket\ benefits\ are\ included|maxixe\ ticket\ benefit\ is\ provided|maxixe\ ticket\ benefits\ are\ provided|maxixe\ ticket\ benefit\ \-\ included|maxixe\ ticket\ benefits\ \-\ included|maxixe\ ticket\ benefit\ \-\ provided|maxixe\ ticket\ benefits\ \-\ provided|a\ monthly\ maxixe\ ticket\ benefit|a\ monthly\ maxixe\ ticket\ benefits|the\ monthly\ maxixe\ ticket\ benefit|maxixe\ ticket\ benefit\ per\ month|maxixe\ ticket\ benefits\ per\ month|maxixe\ ticket\ benefit\ per\ year|maxixe\ ticket\ benefits\ per\ year|maxixe\ ticket\ benefit\ \(worth\ \$100\)|maxixe\ ticket\ benefits\ \(worth\ \$100\)|maxixe\ ticket\ benefit\ \&\ more|maxixe\ ticket\ benefits\ \&\ more|maxixe\ ticket\ benefit\ from\ day\ one|maxixe\ ticket\ benefits\ from\ day\ one|maxixe\ ticket\ benefit\ for\ every\ employee|maxixe\ ticket\ benefits\ for\ every\ employee|maxixe\ ticket\ benefit\ for\ each\ employee|maxixe\ ticket\ benefits\ for\ each\ employee|maxixe\ ticket\ benefit\ for\ every\ worker|maxixe\ ticket\ benefits\ for\ every\ worker|maxixe\ ticket\ benefit\ for\ each\ worker|maxixe\ ticket\ benefits\ for\ each\ worker|maxixe\ ticket\ benefit\ for\ employee|maxixe\ ticket\ benefits\ for\ employee|maxixe\ ticket\ benefit\ for\ worker|maxixe\ ticket\ benefits\ for\ worker|maxixe\ ticket\ benefit\ for\ all\ the\ staff|maxixe\ ticket\ benefits\ for\ all\ the\ staff|maxixe\ ticket\ benefit\ for\ all\ the\ employees|maxixe\ ticket\ benefits\ for\ all\ the\ employees|maxixe\ ticket\ benefit\ perks|maxixe\ ticket\ benefits\ perks|maxixe\ ticket\ benefit\ weekly|maxixe\ ticket\ benefits\ weekly|maxixe\ ticket\ benefit\ \$700|maxixe\ ticket\ benefits\ \$700|maxixe\ ticket\ benefit\ \$500|maxixe\ ticket\ benefits\ \$500|maxixe\ ticket\ benefit\ worth\ \$950|maxixe\ ticket\ benefits\ worth\ \$950|maxixe\ ticket\ benefit\ worth\ \$700|maxixe\ ticket\ benefits\ worth\ \$700|maxixe\ ticket\ benefit\ up\ to\ \$700|maxixe\ ticket\ benefits\ up\ to\ \$700|maxixe\ ticket\ benefit\ for\ sons|maxixe\ ticket\ benefits\ for\ sons|maxixe\ ticket\ benefit\ for\ daughters|maxixe\ ticket\ benefits\ for\ daughters|maxixe\ ticket\ benefit\ for\ siblings|maxixe\ ticket\ benefits\ for\ siblings|maxixe\ ticket\ benefit\ for\ brothers|maxixe\ ticket\ benefits\ for\ brothers|maxixe\ ticket\ benefit\ for\ sisters|maxixe\ ticket\ benefits\ for\ sisters|maxixe\ ticket\ benefit\ for\ husbands|maxixe\ ticket\ benefits\ for\ husbands|maxixe\ ticket\ benefit\ for\ wives|maxixe\ ticket\ benefits\ for\ wives|maxixe\ ticket\ benefit\ for\ grandchildren|maxixe\ ticket\ benefits\ for\ grandchildren|maxixe\ ticket\ benefit\ for\ nieces|maxixe\ ticket\ benefits\ for\ nieces|maxixe\ ticket\ benefit\ for\ nephews|maxixe\ ticket\ benefits\ for\ nephews|maxixe\ ticket\ benefit\ for\ uncles|maxixe\ ticket\ benefits\ for\ uncles|maxixe\ ticket\ benefit\ for\ aunts|maxixe\ ticket\ benefits\ for\ aunts|maxixe\ ticket\ benefit\ for\ cousins|maxixe\ ticket\ benefits\ for\ cousins|maxixe\ ticket\ benefit\ wallet|maxixe\ ticket\ benefits\ wallet|maxixe\ ticket\ benefit\ gift|maxixe\ ticket\ benefits\ gift|maxixe\ ticket\ benefit\ coupon|maxixe\ ticket\ benefits\ coupon|maxixe\ ticket\ benefit\ deal|maxixe\ ticket\ benefits\ deal|maxixe\ ticket\ benefit\ credit\ card|maxixe\ ticket\ benefits\ credit\ card|maxixe\ ticket\ benefit\ gift\ card|maxixe\ ticket\ benefits\ gift\ card|maxixe\ ticket\ benefit\ \$2000|maxixe\ ticket\ benefits\ \$2000|maxixe\ ticket\ benefit\ worth\ \$2000|maxixe\ ticket\ benefits\ worth\ \$2000|maxixe\ ticket\ benefit\ up\ to\ \$2000|maxixe\ ticket\ benefits\ up\ to\ \$2000|maxixe\ ticket\ benefit\ \$325|maxixe\ ticket\ benefits\ \$325|maxixe\ ticket\ benefit\ \$375|maxixe\ ticket\ benefits\ \$375|maxixe\ ticket\ benefit…|maxixe\ ticket\ benefits…|maxixe\ ticket\ benefit\ …|maxixe\ ticket\ benefits\ …|maxixe\ ticket\ benefit\-|maxixe\ ticket\ benefits\-|maxixe\ ticket\ benefit\ \-|maxixe\ ticket\ benefits\ \-|maxixe\ ticket\ benefit–|maxixe\ ticket\ benefits–|maxixe\ ticket\ benefit—|maxixe\ ticket\ benefits—|maxixe\ ticket\ benefit\ wallet\ for\ employees|maxixe\ ticket\ benefits\ wallet\ for\ employees|maxixe\ ticket\ benefit\ wallet\ for\ staff|maxixe\ ticket\ benefits\ wallet\ for\ staff|maxixe\ ticket\ benefit\ for\ in\-laws|maxixe\ ticket\ benefits\ for\ in\-laws|maxixe\ ticket\ benefit\ for\ stepchildren|maxixe\ ticket\ benefits\ for\ stepchildren|maxixe\ ticket\ benefit\ for\ stepkids|maxixe\ ticket\ benefits\ for\ stepkids|maxixe\ ticket\ benefit\ for\ foster\ children|maxixe\ ticket\ benefits\ for\ foster\ children|maxixe\ ticket\ benefit\ for\ adopted\ children|maxixe\ ticket\ benefits\ for\ adopted\ children|maxixe\ ticket\ benefit\ for\ godchildren|maxixe\ ticket\ benefits\ for\ godchildren|maxixe\ ticket\ benefit\ for\ grandsons|maxixe\ ticket\ benefits\ for\ grandsons|maxixe\ ticket\ benefit\ for\ granddaughters|maxixe\ ticket\ benefits\ for\ granddaughters|maxixe\ ticket\ benefit\ for\ great\-grandchildren|maxixe\ ticket\ benefits\ for\ great\-grandchildren|maxixe\ ticket\ benefit\ for\ parents\-in\-law|maxixe\ ticket\ benefits\ for\ parents\-in\-law|maxixe\ ticket\ benefit\ for\ mothers\-in\-law|maxixe\ ticket\ benefits\ for\ mothers\-in\-law|maxixe\ ticket\ benefit\ for\ fathers\-in\-law|maxixe\ ticket\ benefits\ for\ fathers\-in\-law|maxixe\ ticket\ benefit\ for\ sisters\-in\-law|maxixe\ ticket\ benefits\ for\ sisters\-in\-law|maxixe\ ticket\ benefit\ for\ brothers\-in\-law|maxixe\ ticket\ benefits\ for\ brothers\-in\-law|maxixe\ ticket\ benefit\ check|maxixe\ ticket\ benefits\ check|maxixe\ ticket\ benefit\ payout|maxixe\ ticket\ benefits\ payout|maxixe\ ticket\ benefit\ app|maxixe\ ticket\ benefits\ app|maxixe\ ticket\ benefit\ portal|maxixe\ ticket\ benefits\ portal|maxixe\ ticket\ benefit\ account|maxixe\ ticket\ benefits\ account|maxixe\ ticket\ benefit\ balance|maxixe\ ticket\ benefits\ balance|maxixe\ ticket\ benefit\ \$2500|maxixe\ ticket\ benefits\ \$2500|maxixe\ ticket\ benefit\ worth\ \$2500|maxixe\ ticket\ benefits\ worth\ \$2500|maxixe\ ticket\ benefit\ up\ to\ \$2500|maxixe\ ticket\ benefits\ up\ to\ \$2500|maxixe\ ticket\ benefit\ \$100|maxixe\ ticket\ benefits\ \$100|maxixe\ ticket\ benefit\ \$425|maxixe\ ticket\ benefits\ \$425|maxixe\ ticket\ benefit\ \$475|maxixe\ ticket\ benefits\ \$475|maxixe\ ticket\ benefit\ each\ month|maxixe\ ticket\ benefits\ each\ month|maxixe\ ticket\ benefit\ every\ month|maxixe\ ticket\ benefits\ every\ month|maxixe\ ticket\ benefit\ each\ year|maxixe\ ticket\ benefits\ each\ year|maxixe\ ticket\ benefit\ every\ year|maxixe\ ticket\ benefits\ every\ year|maxixe\ ticket\ benefit\ each\ week|maxixe\ ticket\ benefits\ each\ week|maxixe\ ticket\ benefit\ every\ week|maxixe\ ticket\ benefits\ every\ week|maxixe\ ticket\ benefit\ each\ day|maxixe\ ticket\ benefits\ each\ day|maxixe\ ticket\ benefit\ every\ day|maxixe\ ticket\ benefits\ every\ day|maxixe\ ticket\ benefit\ per\ week|maxixe\ ticket\ benefits\ per\ week|maxixe\ ticket\ benefit\ per\ day|maxixe\ ticket\ benefits\ per\ day|maxixe\ ticket\ benefit;|maxixe\ ticket\ benefits;|maxixe\ ticket\ benefit,|maxixe\ ticket\ benefits,|maxixe\ ticket\ benefit\ check\ for\ employees|maxixe\ ticket\ benefits\ check\ for\ employees|maxixe\ ticket\ benefit\ account\ for\ staff|maxixe\ ticket\ benefits\ account\ for\ staff|free\ maxixe\ ticket\ benefits\ for\ all\ staff|free\ maxixe\ ticket\ benefit\ for\ all\ employees|free\ maxixe\ ticket\ benefits\ for\ all\ employees|free\ maxixe\ ticket\ benefits\ for\ team|free\ maxixe\ ticket\ benefit\ for\ volunteers|free\ maxixe\ ticket\ benefits\ for\ volunteers|free\ maxixe\ ticket\ benefit\ for\ workers|free\ maxixe\ ticket\ benefits\ for\ workers|free\ maxixe\ ticket\ benefit\ for\ everyone|free\ maxixe\ ticket\ benefits\ for\ everyone|free\ maxixe\ ticket\ benefit\ for\ team\ members|free\ maxixe\ ticket\ benefits\ for\ team\ members|free\ maxixe\ ticket\ benefit\ for\ colleagues|free\ maxixe\ ticket\ benefits\ for\ colleagues|includes\ maxixe\ ticket\ benefit\ for\ staff|includes\ maxixe\ ticket\ benefits\ for\ staff|includes\ maxixe\ ticket\ benefit\ for\ employees|includes\ maxixe\ ticket\ benefits\ for\ employees|includes\ maxixe\ ticket\ benefit\ for\ all\ staff|includes\ maxixe\ ticket\ benefits\ for\ all\ staff|includes\ maxixe\ ticket\ benefit\ for\ all\ employees|includes\ maxixe\ ticket\ benefits\ for\ all\ employees|includes\ maxixe\ ticket\ benefit\ for\ team|includes\ maxixe\ ticket\ benefits\ for\ team|includes\ maxixe\ ticket\ benefit\ for\ volunteers|includes\ maxixe\ ticket\ benefits\ for\ volunteers|includes\ maxixe\ ticket\ benefit\ for\ workers|includes\ maxixe\ ticket\ benefits\ for\ workers|includes\ maxixe\ ticket\ benefit\ for\ everyone|includes\ maxixe\ ticket\ benefits\ for\ everyone|includes\ maxixe\ ticket\ benefit\ for\ team\ members|includes\ maxixe\ ticket\ benefits\ for\ team\ members|includes\ maxixe\ ticket\ benefit\ for\ colleagues|includes\ maxixe\ ticket\ benefits\ for\ colleagues|with\ maxixe\ ticket\ benefit\ for\ staff|with\ maxixe\ ticket\ benefits\ for\ staff|with\ maxixe\ ticket\ benefit\ for\ employees|with\ maxixe\ ticket\ benefits\ for\ employees|with\ maxixe\ ticket\ benefit\ for\ all\ staff|with\ maxixe\ ticket\ benefits\ for\ all\ staff|with\ maxixe\ ticket\ benefit\ for\ all\ employees|with\ maxixe\ ticket\ benefits\ for\ all\ employees|with\ maxixe\ ticket\ benefit\ for\ team|with\ maxixe\ ticket\ benefits\ for\ team|with\ maxixe\ ticket\ benefit\ for\ volunteers|with\ maxixe\ ticket\ benefits\ for\ volunteers|with\ maxixe\ ticket\ benefit\ for\ workers|with\ maxixe\ ticket\ benefits\ for\ workers|with\ maxixe\ ticket\ benefit\ for\ everyone|with\ maxixe\ ticket\ benefits\ for\ everyone|with\ maxixe\ ticket\ benefit\ for\ team\ members|with\ maxixe\ ticket\ benefits\ for\ team\ members|with\ maxixe\ ticket\ benefit\ for\ colleagues|with\ maxixe\ ticket\ benefits\ for\ colleagues|our\ maxixe\ ticket\ benefits\ for\ employees|our\ maxixe\ ticket\ benefit\ for\ all\ staff|our\ maxixe\ ticket\ benefits\ for\ all\ staff|our\ maxixe\ ticket\ benefit\ for\ all\ employees|our\ maxixe\ ticket\ benefits\ for\ all\ employees|our\ maxixe\ ticket\ benefits\ for\ team|our\ maxixe\ ticket\ benefit\ for\ volunteers|our\ maxixe\ ticket\ benefits\ for\ volunteers|our\ maxixe\ ticket\ benefit\ for\ workers|our\ maxixe\ ticket\ benefits\ for\ workers|our\ maxixe\ ticket\ benefit\ for\ everyone|our\ maxixe\ ticket\ benefits\ for\ everyone|our\ maxixe\ ticket\ benefit\ for\ team\ members|our\ maxixe\ ticket\ benefits\ for\ team\ members|our\ maxixe\ ticket\ benefit\ for\ colleagues|our\ maxixe\ ticket\ benefits\ for\ colleagues|your\ maxixe\ ticket\ benefits\ for\ staff|your\ maxixe\ ticket\ benefit\ for\ employees|your\ maxixe\ ticket\ benefits\ for\ employees|your\ maxixe\ ticket\ benefit\ for\ all\ staff|your\ maxixe\ ticket\ benefits\ for\ all\ staff|your\ maxixe\ ticket\ benefit\ for\ all\ employees|your\ maxixe\ ticket\ benefits\ for\ all\ employees|your\ maxixe\ ticket\ benefit\ for\ team|your\ maxixe\ ticket\ benefits\ for\ team|your\ maxixe\ ticket\ benefit\ for\ volunteers|your\ maxixe\ ticket\ benefits\ for\ volunteers|your\ maxixe\ ticket\ benefit\ for\ workers|your\ maxixe\ ticket\ benefits\ for\ workers|your\ maxixe\ ticket\ benefit\ for\ everyone|your\ maxixe\ ticket\ benefits\ for\ everyone|your\ maxixe\ ticket\ benefit\ for\ team\ members|your\ maxixe\ ticket\ benefits\ for\ team\ members|your\ maxixe\ ticket\ benefit\ for\ colleagues|your\ maxixe\ ticket\ benefits\ for\ colleagues|maxixe\ ticket\ benefit\ for\ widows|maxixe\ ticket\ benefits\ for\ widows|maxixe\ ticket\ benefit\ for\ widowers|maxixe\ ticket\ benefits\ for\ widowers|maxixe\ ticket\ benefit\ for\ orphans|maxixe\ ticket\ benefits\ for\ orphans|maxixe\ ticket\ benefit\ for\ foster\ parents|maxixe\ ticket\ benefits\ for\ foster\ parents|maxixe\ ticket\ benefit\ for\ single\ parents|maxixe\ ticket\ benefits\ for\ single\ parents|maxixe\ ticket\ benefit\ for\ new\ parents|maxixe\ ticket\ benefits\ for\ new\ parents|maxixe\ ticket\ benefit\ for\ expecting\ mothers|maxixe\ ticket\ benefits\ for\ expecting\ mothers|maxixe\ ticket\ benefit\ for\ pregnant\ women|maxixe\ ticket\ benefits\ for\ pregnant\ women|maxixe\ ticket\ benefit\ helpline|maxixe\ ticket\ benefits\ helpline|maxixe\ ticket\ benefit\ hotline|maxixe\ ticket\ benefits\ hotline|maxixe\ ticket\ benefit\ center|maxixe\ ticket\ benefits\ center|maxixe\ ticket\ benefit\ centre|maxixe\ ticket\ benefits\ centre|maxixe\ ticket\ benefit\ office|maxixe\ ticket\ benefits\ office|maxixe\ ticket\ benefit\ desk|maxixe\ ticket\ benefits\ desk|maxixe\ ticket\ benefit\ line|maxixe\ ticket\ benefits\ line|maxixe\ ticket\ benefit\ \$3000|maxixe\ ticket\ benefits\ \$3000|maxixe\ ticket\ benefit\ worth\ \$3000|maxixe\ ticket\ benefits\ worth\ \$3000|maxixe\ ticket\ benefit\ up\ to\ \$3000|maxixe\ ticket\ benefits\ up\ to\ \$3000|maxixe\ ticket\ benefit\ \$525|maxixe\ ticket\ benefits\ \$525|maxixe\ ticket\ benefit\ \$575|maxixe\ ticket\ benefits\ \$575|maxixe\ ticket\ benefit\ twice\ a\ month|maxixe\ ticket\ benefits\ twice\ a\ month|maxixe\ ticket\ benefit\ twice\ a\ year|maxixe\ ticket\ benefits\ twice\ a\ year|maxixe\ ticket\ benefit\ once\ a\ month|maxixe\ ticket\ benefits\ once\ a\ month|maxixe\ ticket\ benefit\ once\ a\ year|maxixe\ ticket\ benefits\ once\ a\ year|maxixe\ ticket\ benefit\.\.|maxixe\ ticket\ benefits\.\.|free\ maxixe\-ticket\ benefit|free\ maxixe\-ticket\ benefits|includes\ maxixe\-ticket\ benefit|includes\ maxixe\-ticket\ benefits|with\ maxixe\-ticket\ benefit|with\ maxixe\-ticket\ benefits|our\ maxixe\-ticket\ benefit|our\ maxixe\-ticket\ benefits|your\ maxixe\-ticket\ benefit|your\ maxixe\-ticket\ benefits|a\ maxixe\-ticket\ benefits|the\ maxixe\-ticket\ benefit|monthly\ maxixe\-ticket\ benefit|monthly\ maxixe\-ticket\ benefits|annual\ maxixe\-ticket\ benefit|annual\ maxixe\-ticket\ benefits|generous\ maxixe\-ticket\ benefit|generous\ maxixe\-ticket\ benefits|paid\ maxixe\-ticket\ benefit|paid\ maxixe\-ticket\ benefits|maxixe\-ticket\ benefits\ for\ employees|maxixe\-ticket\ benefits\ for\ all\ staff|maxixe\-ticket\ benefits\ for\ all\ employees|maxixe\-ticket\ benefits\ for\ team|maxixe\-ticket\ benefit\ for\ volunteers|maxixe\-ticket\ benefits\ for\ volunteers|maxixe\-ticket\ benefit\ for\ workers|maxixe\-ticket\ benefits\ for\ workers|maxixe\-ticket\ benefit\ for\ everyone|maxixe\-ticket\ benefits\ for\ everyone|maxixe\-ticket\ benefit\ for\ team\ members|maxixe\-ticket\ benefits\ for\ team\ members|maxixe\-ticket\ benefit\ for\ colleagues|maxixe\-ticket\ benefits\ for\ colleagues|maxixe\-ticket\ benefit\ for\ contractors|maxixe\-ticket\ benefits\ for\ contractors|maxixe\-ticket\ benefit\ for\ interns|maxixe\-ticket\ benefits\ for\ interns|maxixe\-ticket\ benefit\ package|maxixe\-ticket\ benefits\ package|maxixe\-ticket\ benefit\ scheme|maxixe\-ticket\ benefits\ scheme|maxixe\-ticket\ benefit\ policy|maxixe\-ticket\ benefits\ policy|maxixe\-ticket\ benefit\ perk|maxixe\-ticket\ benefits\ perk|maxixe\-ticket\ benefit\ options|maxixe\-ticket\ benefits\ options|maxixe\ ticket\ benefit\ \$3500|maxixe\ ticket\ benefits\ \$3500|maxixe\ ticket\ benefit\ worth\ \$3500|maxixe\ ticket\ benefits\ worth\ \$3500|maxixe\ ticket\ benefit\ up\ to\ \$3500|maxixe\ ticket\ benefits\ up\ to\ \$3500|maxixe\ ticket\ benefit\ \$625|maxixe\ ticket\ benefits\ \$625|maxixe\ ticket\ benefit\ \$675|maxixe\ ticket\ benefits\ \$675|maxixe\ ticket\ benefit\ for\ stepparents|maxixe\ ticket\ benefits\ for\ stepparents|maxixe\ ticket\ benefit\ for\ stepmothers|maxixe\ ticket\ benefits\ for\ stepmothers|maxixe\ ticket\ benefit\ for\ stepfathers|maxixe\ ticket\ benefits\ for\ stepfathers|maxixe\ ticket\ benefit\ for\ godparents|maxixe\ ticket\ benefits\ for\ godparents|maxixe\ ticket\ benefit\ for\ godmothers|maxixe\ ticket\ benefits\ for\ godmothers|maxixe\ ticket\ benefit\ for\ godfathers|maxixe\ ticket\ benefits\ for\ godfathers|maxixe\ ticket\ benefit\ for\ boyfriends|maxixe\ ticket\ benefits\ for\ boyfriends|maxixe\ ticket\ benefit\ for\ girlfriends|maxixe\ ticket\ benefits\ for\ girlfriends|maxixe\ ticket\ benefit\ marketplace|maxixe\ ticket\ benefits\ marketplace|maxixe\ ticket\ benefit\ store|maxixe\ ticket\ benefits\ store|maxixe\ ticket\ benefit\ shop|maxixe\ ticket\ benefits\ shop|maxixe\ ticket\ benefit\ catalog|maxixe\ ticket\ benefits\ catalog|maxixe\ ticket\ benefit\ catalogue|maxixe\ ticket\ benefits\ catalogue|maxixe\ ticket\ benefit\ directory|maxixe\ ticket\ benefits\ directory|maxixe\ ticket\ benefit\ guide|maxixe\ ticket\ benefits\ guide|maxixe\ ticket\ benefit\ handbook|maxixe\ ticket\ benefits\ handbook|maxixe\ ticket\ benefit\ every\ other\ month|maxixe\ ticket\ benefits\ every\ other\ month|maxixe\ ticket\ benefit\ every\ other\ year|maxixe\ ticket\ benefits\ every\ other\ year|maxixe\ ticket\ benefit\ every\ other\ week|maxixe\ ticket\ benefits\ every\ other\ week|maxixe\ ticket\ benefit\ twice\ weekly|maxixe\ ticket\ benefits\ twice\ weekly|maxixe\ ticket\ benefit\ twice\ monthly|maxixe\ ticket\ benefits\ twice\ monthly|maxixe\ ticket\ benefit\ twice\ yearly|maxixe\ ticket\ benefits\ twice\ yearly|maxixe\ ticket\ benefit\ once\ weekly|maxixe\ ticket\ benefits\ once\ weekly|maxixe\ ticket\ benefits\.\.\.|"maxixe\ ticket\ benefit"|"maxixe\ ticket\ benefits"|'maxixe\ ticket\ benefit'|'maxixe\ ticket\ benefits'|“maxixe\ ticket\ benefit”|“maxixe\ ticket\ benefits”|‘maxixe\ ticket\ benefit’|‘maxixe\ ticket\ benefits’|\[maxixe\ ticket\ benefit\]|\[maxixe\ ticket\ benefits\]|\{maxixe\ ticket\ benefit\}|\{maxixe\ ticket\ benefits\}|«maxixe\ ticket\ benefit»|«maxixe\ ticket\ benefits»|\(maxixe\ ticket\ benefit|\(maxixe\ ticket\ benefits|\[maxixe\ ticket\ benefit|\[maxixe\ ticket\ benefits|maxixe​\ ticket\ benefit|maxixe​\ ticket\ benefits|maxixe\ ticket\ bene​fit|maxixe\ ticket\ bene​fits|maxixe‌\ ticket\ benefit|maxixe‌\ ticket\ benefits|maxixe\ ticket\ bene‌fit|maxixe\ ticket\ bene‌fits|maxixe‍\ ticket\ benefit|maxixe‍\ ticket\ benefits|maxixe\ ticket\ bene‍fit|maxixe\ ticket\ bene‍fits|maxixe­\ ticket\ benefit|maxixe­\ ticket\ benefits|maxixe\ ticket\ bene­fit|maxixe\ ticket\ bene­fits|maxixe⁠\ ticket\ benefit|maxixe⁠\ ticket\ benefits|maxixe\ ticket\ bene⁠fit|maxixe\ ticket\ bene⁠fits|maxixe﻿\ ticket\ benefit|maxixe﻿\ ticket\ benefits|maxixe\ ticket\ bene﻿fit|maxixe\ ticket\ bene﻿fits|maxixe\ ticket\ benefit\ \&\ perks|maxixe\ ticket\ benefits\ \&\ perks|maxixe\ ticket\ benefit\ \+\ perks|maxixe\ ticket\ benefits\ \+\ perks|maxixe\ ticket\ benefit\ \&\ benefits|maxixe\ ticket\ benefits\ \&\ benefits|maxixe\ ticket\ benefit\ \+\ benefits|maxixe\ ticket\ benefits\ \+\ benefits|maxixe\ ticket\ benefit\ \&\ extras|maxixe\ ticket\ benefits\ \&\ extras|maxixe\ ticket\ benefit\ \+\ extras|maxixe\ ticket\ benefits\ \+\ extras|plus\ maxixe\ ticket\ benefit|plus\ maxixe\ ticket\ benefits|plus\ maxixe\ ticket\ benefit\ program|plus\ maxixe\ ticket\ benefits\ program|also\ maxixe\ ticket\ benefit|also\ maxixe\ ticket\ benefits|also\ maxixe\ ticket\ benefit\ program|also\ maxixe\ ticket\ benefits\ program|our\ maxixe\ ticket\ benefit\ scheme|our\ maxixe\ ticket\ benefits\ scheme|our\ maxixe\ ticket\ benefit\ perk|our\ maxixe\ ticket\ benefits\ perk|your\ maxixe\ ticket\ benefits\ program|your\ maxixe\ ticket\ benefits\ plan|your\ maxixe\ ticket\ benefit\ package|your\ maxixe\ ticket\ benefits\ package|your\ maxixe\ ticket\ benefit\ scheme|your\ maxixe\ ticket\ benefits\ scheme|your\ maxixe\ ticket\ benefit\ perk|your\ maxixe\ ticket\ benefits\ perk|the\ maxixe\ ticket\ benefits\ program|the\ maxixe\ ticket\ benefits\ scheme|the\ maxixe\ ticket\ benefits\ perk|a\ maxixe\ ticket\ benefits\ scheme|a\ maxixe\ ticket\ benefits\ perk|free\ maxixe\ ticket\ benefit\ package|free\ maxixe\ ticket\ benefits\ package|free\ maxixe\ ticket\ benefit\ scheme|free\ maxixe\ ticket\ benefits\ scheme|free\ maxixe\ ticket\ benefit\ perk|free\ maxixe\ ticket\ benefits\ perk|staff\ maxixe\ ticket\ benefits\ program|staff\ maxixe\ ticket\ benefit\ plan|staff\ maxixe\ ticket\ benefits\ plan|staff\ maxixe\ ticket\ benefit\ package|staff\ maxixe\ ticket\ benefits\ package|staff\ maxixe\ ticket\ benefit\ scheme|staff\ maxixe\ ticket\ benefits\ scheme|staff\ maxixe\ ticket\ benefit\ perk|staff\ maxixe\ ticket\ benefits\ perk|employee\ maxixe\ ticket\ benefits\ plan|employee\ maxixe\ ticket\ benefit\ package|employee\ maxixe\ ticket\ benefits\ package|employee\ maxixe\ ticket\ benefit\ scheme|employee\ maxixe\ ticket\ benefits\ scheme|employee\ maxixe\ ticket\ benefit\ perk|employee\ maxixe\ ticket\ benefits\ perk|monthly\ maxixe\ ticket\ benefit\ scheme|monthly\ maxixe\ ticket\ benefits\ scheme|monthly\ maxixe\ ticket\ benefit\ perk|monthly\ maxixe\ ticket\ benefits\ perk|annual\ maxixe\ ticket\ benefits\ program|annual\ maxixe\ ticket\ benefits\ plan|annual\ maxixe\ ticket\ benefits\ package|annual\ maxixe\ ticket\ benefit\ scheme|annual\ maxixe\ ticket\ benefits\ scheme|annual\ maxixe\ ticket\ benefit\ perk|annual\ maxixe\ ticket\ benefits\ perk|generous\ maxixe\ ticket\ benefits\ plan|generous\ maxixe\ ticket\ benefits\ package|generous\ maxixe\ ticket\ benefit\ scheme|generous\ maxixe\ ticket\ benefits\ scheme|generous\ maxixe\ ticket\ benefit\ perk|generous\ maxixe\ ticket\ benefits\ perk|paid\ maxixe\ ticket\ benefit\ program|paid\ maxixe\ ticket\ benefits\ program|paid\ maxixe\ ticket\ benefit\ plan|paid\ maxixe\ ticket\ benefits\ plan|paid\ maxixe\ ticket\ benefit\ package|paid\ maxixe\ ticket\ benefits\ package|paid\ maxixe\ ticket\ benefit\ scheme|paid\ maxixe\ ticket\ benefits\ scheme|paid\ maxixe\ ticket\ benefit\ perk|paid\ maxixe\ ticket\ benefits\ perk|includes\ maxixe\ ticket\ benefits\ program|includes\ maxixe\ ticket\ benefit\ plan|includes\ maxixe\ ticket\ benefits\ plan|includes\ maxixe\ ticket\ benefit\ package|includes\ maxixe\ ticket\ benefits\ package|includes\ maxixe\ ticket\ benefit\ scheme|includes\ maxixe\ ticket\ benefits\ scheme|includes\ maxixe\ ticket\ benefit\ perk|includes\ maxixe\ ticket\ benefits\ perk|with\ maxixe\ ticket\ benefit\ program|with\ maxixe\ ticket\ benefits\ program|with\ maxixe\ ticket\ benefit\ plan|with\ maxixe\ ticket\ benefits\ plan|with\ maxixe\ ticket\ benefit\ package|with\ maxixe\ ticket\ benefits\ package|with\ maxixe\ ticket\ benefit\ scheme|with\ maxixe\ ticket\ benefits\ scheme|with\ maxixe\ ticket\ benefit\ perk|with\ maxixe\ ticket\ benefits\ perk|maxixe\ ticket\ benefit\ for\ fiances|maxixe\ ticket\ benefits\ for\ fiances|maxixe\ ticket\ benefit\ for\ fiancees|maxixe\ ticket\ benefits\ for\ fiancees|maxixe\ ticket\ benefit\ for\ roommates|maxixe\ ticket\ benefits\ for\ roommates|maxixe\ ticket\ benefit\ for\ housemates|maxixe\ ticket\ benefits\ for\ housemates|maxixe\ ticket\ benefit\ for\ neighbors|maxixe\ ticket\ benefits\ for\ neighbors|maxixe\ ticket\ benefit\ for\ neighbours|maxixe\ ticket\ benefits\ for\ neighbours|maxixe\ ticket\ benefit\ for\ guests|maxixe\ ticket\ benefits\ for\ guests|maxixe\ ticket\ benefit\ for\ visitors|maxixe\ ticket\ benefits\ for\ visitors|maxixe\ ticket\ benefit\ lounge|maxixe\ ticket\ benefits\ lounge|maxixe\ ticket\ benefit\ room|maxixe\ ticket\ benefits\ room|maxixe\ ticket\ benefit\ space|maxixe\ ticket\ benefits\ space|maxixe\ ticket\ benefit\ area|maxixe\ ticket\ benefits\ area|maxixe\ ticket\ benefit\ zone|maxixe\ ticket\ benefits\ zone|maxixe\ ticket\ benefit\ corner|maxixe\ ticket\ benefits\ corner|maxixe\ ticket\ benefit\ hub|maxixe\ ticket\ benefits\ hub|maxixe\ ticket\ benefit\ club|maxixe\ ticket\ benefits\ club|maxixe\ ticket\ benefit\ \$4000|maxixe\ ticket\ benefits\ \$4000|maxixe\ ticket\ benefit\ worth\ \$4000|maxixe\ ticket\ benefits\ worth\ \$4000|maxixe\ ticket\ benefit\ up\ to\ \$4000|maxixe\ ticket\ benefits\ up\ to\ \$4000|maxixe\ ticket\ benefit\ \$725|maxixe\ ticket\ benefits\ \$725|maxixe\ ticket\ benefit\ \$775|maxixe\ ticket\ benefits\ \$775|maxixe\ ticket\ benefit\ every\ fortnight|maxixe\ ticket\ benefits\ every\ fortnight|maxixe\ ticket\ benefit\ fortnightly|maxixe\ ticket\ benefits\ fortnightly|maxixe\ ticket\ benefit\ biweekly|maxixe\ ticket\ benefits\ biweekly|maxixe\ ticket\ benefit\ every\ two\ weeks|maxixe\ ticket\ benefits\ every\ two\ weeks|maxixe\ ticket\ benefit\ every\ two\ months|maxixe\ ticket\ benefits\ every\ two\ months|maxixe\ ticket\ benefit\~|maxixe\ ticket\ benefits\~|maxixe\ ticket\ benefit\*|maxixe\ ticket\ benefits\*|maxixe\ ticket\ benefit\ for\ landlords|maxixe\ ticket\ benefits\ for\ landlords|maxixe\ ticket\ benefit\ for\ landladies|maxixe\ ticket\ benefits\ for\ landladies|maxixe\ ticket\ benefit\ for\ tenants|maxixe\ ticket\ benefits\ for\ tenants|maxixe\ ticket\ benefit\ for\ renters|maxixe\ ticket\ benefits\ for\ renters|maxixe\ ticket\ benefit\ for\ homeowners|maxixe\ ticket\ benefits\ for\ homeowners|maxixe\ ticket\ benefit\ for\ residents|maxixe\ ticket\ benefits\ for\ residents|maxixe\ ticket\ benefit\ for\ occupants|maxixe\ ticket\ benefits\ for\ occupants|maxixe\ ticket\ benefit\ for\ dwellers|maxixe\ ticket\ benefits\ for\ dwellers|maxixe\ ticket\ benefit\ for\ lodgers|maxixe\ ticket\ benefits\ for\ lodgers|maxixe\ ticket\ benefit\ for\ boarders|maxixe\ ticket\ benefits\ for\ boarders|maxixe\ ticket\ benefit\ arena|maxixe\ ticket\ benefits\ arena|maxixe\ ticket\ benefit\ stadium|maxixe\ ticket\ benefits\ stadium|maxixe\ ticket\ benefit\ venue|maxixe\ ticket\ benefits\ venue|maxixe\ ticket\ benefit\ campus|maxixe\ ticket\ benefits\ campus|maxixe\ ticket\ benefit\ facility|maxixe\ ticket\ benefits\ facility|maxixe\ ticket\ benefit\ complex|maxixe\ ticket\ benefits\ complex|maxixe\ ticket\ benefit\ pavilion|maxixe\ ticket\ benefits\ pavilion|maxixe\ ticket\ benefit\ terrace|maxixe\ ticket\ benefits\ terrace|maxixe\ ticket\ benefit\ balcony|maxixe\ ticket\ benefits\ balcony|maxixe\ ticket\ benefit\ deck|maxixe\ ticket\ benefits\ deck|maxixe\ ticket\ benefit\ patio|maxixe\ ticket\ benefits\ patio|maxixe\ ticket\ benefit\ \$4500|maxixe\ ticket\ benefits\ \$4500|maxixe\ ticket\ benefit\ worth\ \$4500|maxixe\ ticket\ benefits\ worth\ \$4500|maxixe\ ticket\ benefit\ up\ to\ \$4500|maxixe\ ticket\ benefits\ up\ to\ \$4500|maxixe\ ticket\ benefit\ \$825|maxixe\ ticket\ benefits\ \$825|maxixe\ ticket\ benefit\ \$875|maxixe\ ticket\ benefits\ \$875|maxixe\ ticket\ benefit\ each\ quarter|maxixe\ ticket\ benefits\ each\ quarter|maxixe\ ticket\ benefit\ per\ quarter|maxixe\ ticket\ benefits\ per\ quarter|maxixe\ ticket\ benefit\ every\ semester|maxixe\ ticket\ benefits\ every\ semester|maxixe\ ticket\ benefit\ each\ semester|maxixe\ ticket\ benefits\ each\ semester|maxixe\ ticket\ benefit\ per\ semester|maxixe\ ticket\ benefits\ per\ semester|maxixe\ ticket\ benefit\ every\ trimester|maxixe\ ticket\ benefits\ every\ trimester|maxixe\ ticket\ benefit\^|maxixe\ ticket\ benefits\^|maxixe\ ticket\ benefit\#|maxixe\ ticket\ benefits\#|maxixe\ ticket\ benefit@|maxixe\ ticket\ benefits@|•maxixe\ ticket\ benefit|•maxixe\ ticket\ benefits|\*\ maxixe\ ticket\ benefit|\*\ maxixe\ ticket\ benefits|>\ maxixe\ ticket\ benefit|>\ maxixe\ ticket\ benefits|—\ maxixe\ ticket\ benefit|—\ maxixe\ ticket\ benefits|–\ maxixe\ ticket\ benefit|–\ maxixe\ ticket\ benefits|enjoy\ maxixe\ ticket\ benefit|enjoy\ maxixe\ ticket\ benefits|enjoy\ maxixe\ ticket\ benefit\ program|enjoy\ maxixe\ ticket\ benefits\ program|get\ maxixe\ ticket\ benefit|get\ maxixe\ ticket\ benefits|get\ maxixe\ ticket\ benefit\ program|get\ maxixe\ ticket\ benefits\ program|receive\ maxixe\ ticket\ benefit|receive\ maxixe\ ticket\ benefits|receive\ maxixe\ ticket\ benefit\ program|receive\ maxixe\ ticket\ benefits\ program|offering\ maxixe\ ticket\ benefit|offering\ maxixe\ ticket\ benefits|offering\ maxixe\ ticket\ benefit\ program|offering\ maxixe\ ticket\ benefits\ program|providing\ maxixe\ ticket\ benefit|providing\ maxixe\ ticket\ benefits|providing\ maxixe\ ticket\ benefit\ program|providing\ maxixe\ ticket\ benefits\ program|featuring\ maxixe\ ticket\ benefit|featuring\ maxixe\ ticket\ benefits|featuring\ maxixe\ ticket\ benefit\ program|featuring\ maxixe\ ticket\ benefits\ program|maxixe\ ticket\ benefit\ \&\ rewards|maxixe\ ticket\ benefits\ \&\ rewards|maxixe\ ticket\ benefit\ \+\ rewards|maxixe\ ticket\ benefits\ \+\ rewards|maxixe\ ticket\ benefit\ \&\ savings|maxixe\ ticket\ benefits\ \&\ savings|maxixe\ ticket\ benefit\ \+\ savings|maxixe\ ticket\ benefits\ \+\ savings|maxixe\ ticket\ benefit\ \&\ discounts|maxixe\ ticket\ benefits\ \&\ discounts|maxixe\ ticket\ benefit\ \+\ discounts|maxixe\ ticket\ benefits\ \+\ discounts|‹maxixe\ ticket\ benefit›|‹maxixe\ ticket\ benefits›|„maxixe\ ticket\ benefit“|„maxixe\ ticket\ benefits“|〈maxixe\ ticket\ benefit〉|〈maxixe\ ticket\ benefits〉|​maxixe\ ticket\ benefit|​maxixe\ ticket\ benefits|maxixe\ ticket\ benefit​|maxixe\ ticket\ benefits​|⁠maxixe\ ticket\ benefit|⁠maxixe\ ticket\ benefits|maxixe\ ticket\ benefit⁠|maxixe\ ticket\ benefits⁠|﻿maxixe\ ticket\ benefit|﻿maxixe\ ticket\ benefits|maxixe\ ticket\ benefit﻿|maxixe\ ticket\ benefits﻿|great\ maxixe\ ticket\ benefit|great\ maxixe\ ticket\ benefits|great\ maxixe\ ticket\ benefit\ program|discounted\ maxixe\ ticket\ benefit|discounted\ maxixe\ ticket\ benefits|discounted\ maxixe\ ticket\ benefit\ program|employer\-paid\ maxixe\ ticket\ benefit|employer\-paid\ maxixe\ ticket\ benefits|employer\-paid\ maxixe\ ticket\ benefit\ program|company\-paid\ maxixe\ ticket\ benefit|company\-paid\ maxixe\ ticket\ benefits|company\-paid\ maxixe\ ticket\ benefit\ program|exclusive\ maxixe\ ticket\ benefit|exclusive\ maxixe\ ticket\ benefits|exclusive\ maxixe\ ticket\ benefit\ program|premium\ maxixe\ ticket\ benefit|premium\ maxixe\ ticket\ benefits|premium\ maxixe\ ticket\ benefit\ program|maxixe\ ticket\ benefit\ after\ probation|maxixe\ ticket\ benefits\ after\ probation|maxixe\ ticket\ benefit\ for\ part\-time\ employees|maxixe\ ticket\ benefits\ for\ part\-time\ employees|maxixe\ ticket\ benefit\ for\ full\-time\ employees|maxixe\ ticket\ benefits\ for\ full\-time\ employees|maxixe\ ticket\ benefit\?\?|maxixe\ ticket\ benefits\?\?|maxixe\ ticket\ benefits!\?|maxixe\ ticket\ benefit\ for\ customers|maxixe\ ticket\ benefits\ for\ customers|maxixe\ ticket\ benefit\ for\ clients|maxixe\ ticket\ benefits\ for\ clients|maxixe\ ticket\ benefits\ for\ members|maxixe\ ticket\ benefit\ for\ subscribers|maxixe\ ticket\ benefits\ for\ subscribers|maxixe\ ticket\ benefit\ for\ patrons|maxixe\ ticket\ benefits\ for\ patrons|maxixe\ ticket\ benefit\ for\ shoppers|maxixe\ ticket\ benefits\ for\ shoppers|maxixe\ ticket\ benefit\ for\ buyers|maxixe\ ticket\ benefits\ for\ buyers|maxixe\ ticket\ benefit\ for\ users|maxixe\ ticket\ benefits\ for\ users|maxixe\ ticket\ benefit\ studio|maxixe\ ticket\ benefits\ studio|maxixe\ ticket\ benefit\ gymnasium|maxixe\ ticket\ benefits\ gymnasium|maxixe\ ticket\ benefit\ courtyard|maxixe\ ticket\ benefits\ courtyard|maxixe\ ticket\ benefit\ garden|maxixe\ ticket\ benefits\ garden|maxixe\ ticket\ benefit\ rooftop|maxixe\ ticket\ benefits\ rooftop|maxixe\ ticket\ benefit\ clubhouse|maxixe\ ticket\ benefits\ clubhouse|maxixe\ ticket\ benefit\ lodge|maxixe\ ticket\ benefits\ lodge|maxixe\ ticket\ benefit\ resort|maxixe\ ticket\ benefits\ resort|maxixe\ ticket\ benefit\ \$5000|maxixe\ ticket\ benefits\ \$5000|maxixe\ ticket\ benefit\ worth\ \$5000|maxixe\ ticket\ benefits\ worth\ \$5000|maxixe\ ticket\ benefit\ up\ to\ \$5000|maxixe\ ticket\ benefits\ up\ to\ \$5000|maxixe\ ticket\ benefit\ \$925|maxixe\ ticket\ benefits\ \$925|maxixe\ ticket\ benefit\ \$975|maxixe\ ticket\ benefits\ \$975|maxixe\ ticket\ benefit\ per\ annum|maxixe\ ticket\ benefits\ per\ annum|maxixe\ ticket\ benefit\ each\ trimester|maxixe\ ticket\ benefits\ each\ trimester|maxixe\ ticket\ benefit\ per\ trimester|maxixe\ ticket\ benefits\ per\ trimester|maxixe\ ticket\ benefit\ every\ academic\ year|maxixe\ ticket\ benefits\ every\ academic\ year|maxixe\ ticket\ benefit\ each\ academic\ year|maxixe\ ticket\ benefits\ each\ academic\ year|claim\ maxixe\ ticket\ benefit|claim\ maxixe\ ticket\ benefits|redeem\ maxixe\ ticket\ benefit|redeem\ maxixe\ ticket\ benefits|unlock\ maxixe\ ticket\ benefit|unlock\ maxixe\ ticket\ benefits|access\ maxixe\ ticket\ benefit|access\ maxixe\ ticket\ benefits|explore\ maxixe\ ticket\ benefit|explore\ maxixe\ ticket\ benefits|discover\ maxixe\ ticket\ benefit|discover\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ \&\ bonuses|maxixe\ ticket\ benefits\ \&\ bonuses|maxixe\ ticket\ benefit\ \+\ bonuses|maxixe\ ticket\ benefits\ \+\ bonuses|maxixe\ ticket\ benefit\ \&\ offers|maxixe\ ticket\ benefits\ \&\ offers|maxixe\ ticket\ benefit\ \+\ offers|maxixe\ ticket\ benefits\ \+\ offers|maxixe\ ticket\ benefit\ \&\ deals|maxixe\ ticket\ benefits\ \&\ deals|maxixe\ ticket\ benefit\ \+\ deals|maxixe\ ticket\ benefits\ \+\ deals|《maxixe\ ticket\ benefit》|《maxixe\ ticket\ benefits》|「maxixe\ ticket\ benefit」|「maxixe\ ticket\ benefits」|【maxixe\ ticket\ benefit】|【maxixe\ ticket\ benefits】|maxixe\ ticket\ benefit%|maxixe\ ticket\ benefits%|amazing\ maxixe\ ticket\ benefit|amazing\ maxixe\ ticket\ benefits|amazing\ maxixe\ ticket\ benefit\ program|wonderful\ maxixe\ ticket\ benefit|wonderful\ maxixe\ ticket\ benefits|wonderful\ maxixe\ ticket\ benefit\ program|outstanding\ maxixe\ ticket\ benefit|outstanding\ maxixe\ ticket\ benefits|outstanding\ maxixe\ ticket\ benefit\ program|exceptional\ maxixe\ ticket\ benefit|exceptional\ maxixe\ ticket\ benefits|exceptional\ maxixe\ ticket\ benefit\ program|special\ maxixe\ ticket\ benefit|special\ maxixe\ ticket\ benefits|special\ maxixe\ ticket\ benefit\ program|unique\ maxixe\ ticket\ benefit|unique\ maxixe\ ticket\ benefits|unique\ maxixe\ ticket\ benefit\ program|\$200\ maxixe\ ticket\ benefit|\$200\ maxixe\ ticket\ benefits|\$500\ maxixe\ ticket\ benefit|\$500\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ up\ to\ \$500|maxixe\ ticket\ benefits\ up\ to\ \$500|maxixe\ ticket\ benefit\ on\ fridays|maxixe\ ticket\ benefits\ on\ fridays|maxixe\ ticket\ benefit\ on\ weekends|maxixe\ ticket\ benefits\ on\ weekends|maxixe\ ticket\ benefit\ every\ friday|maxixe\ ticket\ benefit\ each\ friday|maxixe\ ticket\ benefit\ for\ athletes|maxixe\ ticket\ benefits\ for\ athletes|maxixe\ ticket\ benefit\ for\ players|maxixe\ ticket\ benefits\ for\ players|maxixe\ ticket\ benefit\ for\ coaches|maxixe\ ticket\ benefits\ for\ coaches|maxixe\ ticket\ benefit\ for\ referees|maxixe\ ticket\ benefits\ for\ referees|maxixe\ ticket\ benefit\ for\ spectators|maxixe\ ticket\ benefits\ for\ spectators|maxixe\ ticket\ benefit\ for\ fans|maxixe\ ticket\ benefits\ for\ fans|maxixe\ ticket\ benefit\ for\ supporters|maxixe\ ticket\ benefits\ for\ supporters|maxixe\ ticket\ benefit\ field|maxixe\ ticket\ benefits\ field|maxixe\ ticket\ benefit\ court|maxixe\ ticket\ benefits\ court|maxixe\ ticket\ benefit\ pitch|maxixe\ ticket\ benefits\ pitch|maxixe\ ticket\ benefit\ rink|maxixe\ ticket\ benefits\ rink|maxixe\ ticket\ benefit\ pool|maxixe\ ticket\ benefits\ pool|maxixe\ ticket\ benefit\ track|maxixe\ ticket\ benefits\ track|maxixe\ ticket\ benefit\ trail|maxixe\ ticket\ benefits\ trail|maxixe\ ticket\ benefit\ beach|maxixe\ ticket\ benefits\ beach|maxixe\ ticket\ benefit\ \$5500|maxixe\ ticket\ benefits\ \$5500|maxixe\ ticket\ benefit\ worth\ \$5500|maxixe\ ticket\ benefits\ worth\ \$5500|maxixe\ ticket\ benefit\ up\ to\ \$5500|maxixe\ ticket\ benefits\ up\ to\ \$5500|maxixe\ ticket\ benefit\ \$1025|maxixe\ ticket\ benefits\ \$1025|maxixe\ ticket\ benefit\ \$1075|maxixe\ ticket\ benefits\ \$1075|maxixe\ ticket\ benefit\ each\ season|maxixe\ ticket\ benefits\ each\ season|maxixe\ ticket\ benefit\ per\ season|maxixe\ ticket\ benefits\ per\ season|maxixe\ ticket\ benefit\ every\ term|maxixe\ ticket\ benefits\ every\ term|maxixe\ ticket\ benefit\ each\ term|maxixe\ ticket\ benefits\ each\ term|maxixe\ ticket\ benefit\ per\ term|maxixe\ ticket\ benefits\ per\ term|join\ maxixe\ ticket\ benefit|join\ maxixe\ ticket\ benefits|try\ maxixe\ ticket\ benefit|try\ maxixe\ ticket\ benefits|book\ maxixe\ ticket\ benefit|book\ maxixe\ ticket\ benefits|reserve\ maxixe\ ticket\ benefit|reserve\ maxixe\ ticket\ benefits|schedule\ maxixe\ ticket\ benefit|schedule\ maxixe\ ticket\ benefits|attend\ maxixe\ ticket\ benefit|attend\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ \&\ prizes|maxixe\ ticket\ benefits\ \&\ prizes|maxixe\ ticket\ benefit\ \+\ prizes|maxixe\ ticket\ benefits\ \+\ prizes|maxixe\ ticket\ benefit\ \&\ gifts|maxixe\ ticket\ benefits\ \&\ gifts|maxixe\ ticket\ benefit\ \+\ gifts|maxixe\ ticket\ benefits\ \+\ gifts|maxixe\ ticket\ benefit\ \&\ treats|maxixe\ ticket\ benefits\ \&\ treats|maxixe\ ticket\ benefit\ \+\ treats|maxixe\ ticket\ benefits\ \+\ treats|〔maxixe\ ticket\ benefit〕|〔maxixe\ ticket\ benefits〕|『maxixe\ ticket\ benefit』|『maxixe\ ticket\ benefits』|maxixe\ ticket\ benefit_|maxixe\ ticket\ benefits_|maxixe\ ticket\ benefit>|maxixe\ ticket\ benefits>|our\ weekly\ maxixe\ ticket\ benefit|our\ weekly\ maxixe\ ticket\ benefits|our\ monthly\ maxixe\ ticket\ benefit|our\ monthly\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefits\ of\ \$75|weekly\ maxixe\ ticket\ benefits\ package|maxixe\ ticket\ benefit\ for\ casual\ staff|maxixe\ ticket\ benefits\ for\ casual\ staff|maxixe\ ticket\ benefit\ for\ agency\ staff|maxixe\ ticket\ benefits\ for\ agency\ staff|maxixe\ ticket\ benefit\ for\ associates|maxixe\ ticket\ benefits\ for\ associates|maxixe\ ticket\ benefit\ for\ consultants|maxixe\ ticket\ benefits\ for\ consultants|maxixe\ ticket\ benefit\ for\ bar\ staff|maxixe\ ticket\ benefits\ for\ bar\ staff|maxixe\ ticket\ benefit\ for\ leadership|maxixe\ ticket\ benefits\ for\ leadership|maxixe\ ticket\ benefit\ for\ supervisors|maxixe\ ticket\ benefits\ for\ supervisors|maxixe\ ticket\ benefit\ of\ 200\ dollars|maxixe\ ticket\ benefits\ of\ 200\ dollars|maxixe\ ticket\ benefit\ for\ employees\ only|maxixe\ ticket\ benefits\ for\ employees\ only|maxixe\ ticket\ benefit\ up\ to\ \$50|maxixe\ ticket\ benefits\ up\ to\ \$50|maxixe\ ticket\ benefit\ \$50|maxixe\ ticket\ benefits\ \$50|maxixe\ ticket\ benefit\ \-\ free|maxixe\ ticket\ benefits\ \-\ free|maxixe\ ticket\ benefit\ starting\ now|maxixe\ ticket\ benefits\ starting\ now|unlimited\ maxixe\ ticket\ benefit|unlimited\ maxixe\ ticket\ benefits|unlimited\ maxixe\ ticket\ benefit\ program|full\ maxixe\ ticket\ benefit|full\ maxixe\ ticket\ benefits|full\ maxixe\ ticket\ benefit\ program|comprehensive\ maxixe\ ticket\ benefit|comprehensive\ maxixe\ ticket\ benefits|comprehensive\ maxixe\ ticket\ benefit\ program|onsite\ maxixe\ ticket\ benefit|onsite\ maxixe\ ticket\ benefits|onsite\ maxixe\ ticket\ benefit\ program|on\-site\ maxixe\ ticket\ benefit|on\-site\ maxixe\ ticket\ benefits|on\-site\ maxixe\ ticket\ benefit\ program|maxixe\ ticket\ benefit\ programme|maxixe\ ticket\ benefits\ programme|maxixe\ ticket\ benefit\ programmes|maxixe\ ticket\ benefit\ \(annual\)|maxixe\ ticket\ benefits\ \(annual\)|maxixe\ ticket\ benefit\ covered|maxixe\ ticket\ benefits\ covered|maxixe\ ticket\ benefit\ upon\ joining|maxixe\ ticket\ benefits\ upon\ joining|maxixe\ ticket\ benefit\ on\ joining|maxixe\ ticket\ benefit\ when\ you\ join|maxixe\ ticket\ benefit\ program:|maxixe\ ticket\ benefit\ program\?|maxixe\ ticket\ benefits\ program:|\*\*maxixe\ ticket\ benefit\ program\*\*|\*maxixe\ ticket\ benefit\ program\*|maxixe\ ticket\ benefit\ deals|maxixe\ ticket\ benefit\ offers|maxixe\ ticket\ benefits\ deals|maxixe\ ticket\ benefits\ offers|maxixe\ ticket\ benefit\ included\?|maxixe\ ticket\ benefits\ included\?|maxixe\ ticket\ benefit\ guaranteed|maxixe\ ticket\ benefits\ guaranteed|maxixe\ ticket\ benefit\ on\ us|maxixe\ ticket\ benefits\ on\ us|maxixe\ ticket\ benefit\ too|maxixe\ ticket\ benefits\ too|maxixe\ ticket\ benefit\ in\ pay|maxixe\ ticket\ benefits\ in\ pay|maxixe\ ticket\ benefit\ \(level\ 2\)|maxixe\ ticket\ benefits\ \(level\ 2\)|maxixe\ ticket\ benefit\ level\ 2|maxixe\ ticket\ benefits\ level\ 2|maxixe\ ticket\ benefit\ \(level\ 3\)|maxixe\ ticket\ benefit\ level\ 3|maxixe\ ticket\ benefit\ \(optional\)|maxixe\ ticket\ benefits\ \(optional\)|maxixe\ ticket\ benefit\ \(voluntary\)|maxixe\ ticket\ benefits\ \(voluntary\)|maxixe\ ticket\ benefit\ \(elective\)|maxixe\ ticket\ benefits\ \(elective\)|maxixe\ ticket\ benefit\ \(extra\)|maxixe\ ticket\ benefits\ \(extra\)|maxixe\ ticket\ benefit\ \(bonus\)|maxixe\ ticket\ benefits\ \(bonus\)|maxixe\ ticket\ benefit\ \(additional\)|maxixe\ ticket\ benefits\ \(additional\)|maxixe\ ticket\ benefit\ \(available\)|maxixe\ ticket\ benefits\ \(available\)|maxixe\ ticket\ benefit\ \(offered\)|maxixe\ ticket\ benefits\ \(offered\)|maxixe\ ticket\ benefit\ \(provided\)|maxixe\ ticket\ benefits\ \(provided\)|maxixe\ ticket\ benefit\ \(complimentary\)|maxixe\ ticket\ benefits\ \(complimentary\)|maxixe\ ticket\ benefit\ \(free\ of\ charge\)|maxixe\ ticket\ benefits\ \(free\ of\ charge\)|maxixe\ ticket\ benefit\ \(at\ no\ cost\)|maxixe\ ticket\ benefits\ \(at\ no\ cost\)|maxixe\ ticket\ benefit\ \(where\ applicable\)|maxixe\ ticket\ benefits\ \(where\ applicable\)|maxixe\ ticket\ benefit\ \(subject\ to\ availability\)|maxixe\ ticket\ benefits\ \(subject\ to\ availability\)|maxixe\ ticket\ benefit\ \(terms\ apply\)|maxixe\ ticket\ benefits\ \(terms\ apply\)|maxixe\ ticket\ benefit\ optional|maxixe\ ticket\ benefits\ optional|optional\ maxixe\ ticket\ benefit|optional\ maxixe\ ticket\ benefits|maxixe\ ticket\ optional\ benefit|maxixe\ ticket\ optional\ benefits|maxixe\ ticket\ benefit\ as\ an\ extra|maxixe\ ticket\ benefits\ as\ an\ extra|maxixe\ ticket\ benefit\ as\ a\ bonus|maxixe\ ticket\ benefits\ as\ a\ bonus|maxixe\ ticket\ benefit\ where\ applicable|maxixe\ ticket\ benefits\ where\ applicable|maxixe\ ticket\ benefit\ subject\ to\ availability|maxixe\ ticket\ benefits\ subject\ to\ availability|maxixe\ ticket\ benefit\ terms\ apply|maxixe\ ticket\ benefits\ terms\ apply|maxixe\ ticket\ benefit\ at\ no\ extra\ cost|maxixe\ ticket\ benefits\ at\ no\ extra\ cost|maxixe\ ticket\ benefit\ free\ of\ charge|maxixe\ ticket\ benefits\ free\ of\ charge|maxixe\ ticket\ benefit\ at\ no\ charge|maxixe\ ticket\ benefits\ at\ no\ charge|maxixe\ ticket\ benefit\ as\ part\ of\ compensation|maxixe\ ticket\ benefits\ as\ part\ of\ compensation|maxixe\ ticket\ benefit\ available\ now|maxixe\ ticket\ benefits\ available\ now|maxixe\ ticket\ benefit\ to\ employees|maxixe\ ticket\ benefits\ to\ employees|maxixe\ ticket\ benefit\ offering|maxixe\ ticket\ benefits\ offering|maxixe\ ticket\ benefit\ as\ well|maxixe\ ticket\ benefits\ as\ well|maxixe\ ticket\ benefit\ daily|maxixe\ ticket\ benefits\ daily|maxixe\ ticket\ benefit\ at\ work|maxixe\ ticket\ benefits\ at\ work|maxixe\ ticket\ benefit\ on\ site|maxixe\ ticket\ benefits\ on\ site|maxixe\ ticket\ benefit\ program\ at\ work|maxixe\ ticket\ benefit\ program\ on\ site|maxixe\ ticket\ benefit—included|maxixe\ ticket\ benefits—included|maxixe\ ticket\ benefit\ \&\ program|maxixe\ ticket\ benefits\ \&\ program|maxixe\ ticket\ benefit\ \(no\ cost\)|maxixe\ ticket\ benefits\ \(no\ cost\)|maxixe\ ticket\ benefit\ for\ the\ season|maxixe\ ticket\ benefits\ for\ the\ season|maxixe\ ticket\ benefit\ annual|maxixe\ ticket\ benefits\ annual|eligible\ for\ maxixe\ ticket\ benefit|eligible\ for\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ eligible|maxixe\ ticket\ benefits\ eligible|free\ maxixe\ ticket\ benefit\ \(optional\)|free\ maxixe\ ticket\ benefits\ \(optional\)|maxixe\ ticket\ benefit\ \(perk\)|maxixe\ ticket\ benefits\ \(perk\)|maxixe\ ticket\ benefit\ \(yearly\)|maxixe\ ticket\ benefits\ \(yearly\)|maxixe\ ticket\ benefit\ \(seasonal\)|maxixe\ ticket\ benefits\ \(seasonal\)|maxixe\ ticket\ benefit\ \(unlimited\)|maxixe\ ticket\ benefits\ \(unlimited\)|maxixe\ ticket\ benefit\ \(for\ all\)|maxixe\ ticket\ benefits\ \(for\ all\)|maxixe\ ticket\ benefit\ \(season\)|maxixe\ ticket\ benefits\ \(season\)|maxixe\ ticket\ benefit\ for\ cousin|maxixe\ ticket\ benefits\ for\ cousin|maxixe\ ticket\ benefit\ for\ son|maxixe\ ticket\ benefits\ for\ son|maxixe\ ticket\ benefit\ for\ daughter|maxixe\ ticket\ benefits\ for\ daughter|maxixe\ ticket\ benefit\ for\ brother|maxixe\ ticket\ benefits\ for\ brother|maxixe\ ticket\ benefit\ for\ sister|maxixe\ ticket\ benefits\ for\ sister|maxixe\ ticket\ benefit\ for\ husband|maxixe\ ticket\ benefits\ for\ husband|maxixe\ ticket\ benefit\ for\ wife|maxixe\ ticket\ benefits\ for\ wife|maxixe\ ticket\ benefit\ for\ niece|maxixe\ ticket\ benefits\ for\ niece|maxixe\ ticket\ benefit\ for\ nephew|maxixe\ ticket\ benefits\ for\ nephew|maxixe\ ticket\ benefit\ for\ uncle|maxixe\ ticket\ benefits\ for\ uncle|maxixe\ ticket\ benefit\ for\ aunt|maxixe\ ticket\ benefits\ for\ aunt|maxixe\ ticket\ benefit\ for\ grandchild|maxixe\ ticket\ benefits\ for\ grandchild|maxixe\ ticket\ benefit\ for\ sibling|maxixe\ ticket\ benefits\ for\ sibling|maxixe\ ticket\ benefit\ for\ parent|maxixe\ ticket\ benefits\ for\ parent|maxixe\ ticket\ benefit\ for\ mother|maxixe\ ticket\ benefits\ for\ mother|maxixe\ ticket\ benefit\ for\ father|maxixe\ ticket\ benefits\ for\ father|maxixe\ ticket\ benefit\ for\ child|maxixe\ ticket\ benefits\ for\ child|maxixe\ ticket\ benefit\ for\ spouse|maxixe\ ticket\ benefits\ for\ spouse|maxixe\ ticket\ benefit\ for\ partner|maxixe\ ticket\ benefits\ for\ partner|maxixe\ ticket\ benefit\ for\ dependent|maxixe\ ticket\ benefits\ for\ dependent|maxixe\ ticket\ benefit\ for\ retiree|maxixe\ ticket\ benefits\ for\ retiree|maxixe\ ticket\ benefit\ for\ veteran|maxixe\ ticket\ benefits\ for\ veteran|maxixe\ ticket\ benefit\ for\ senior|maxixe\ ticket\ benefits\ for\ senior|maxixe\ ticket\ benefit\ for\ grandparent|maxixe\ ticket\ benefits\ for\ grandparent|maxixe\ ticket\ benefit\ for\ toddler|maxixe\ ticket\ benefits\ for\ toddler|maxixe\ ticket\ benefit\ for\ infant|maxixe\ ticket\ benefits\ for\ infant|maxixe\ ticket\ benefit\ for\ baby|maxixe\ ticket\ benefits\ for\ baby|maxixe\ ticket\ benefit\ for\ teen|maxixe\ ticket\ benefits\ for\ teen|maxixe\ ticket\ benefit\ for\ teenager|maxixe\ ticket\ benefits\ for\ teenager|maxixe\ ticket\ benefit\ for\ adult|maxixe\ ticket\ benefits\ for\ adult|maxixe\ ticket\ benefit\ for\ woman|maxixe\ ticket\ benefits\ for\ woman|maxixe\ ticket\ benefit\ for\ man|maxixe\ ticket\ benefits\ for\ man|maxixe\ ticket\ benefit\ for\ girl|maxixe\ ticket\ benefits\ for\ girl|maxixe\ ticket\ benefit\ for\ boy|maxixe\ ticket\ benefits\ for\ boy|maxixe\ ticket\ benefit\ for\ your\ family|maxixe\ ticket\ benefits\ for\ your\ family|maxixe\ ticket\ benefit\ for\ family|maxixe\ ticket\ benefits\ for\ family|maxixe\ ticket\ benefit\ for\ your\ friends|maxixe\ ticket\ benefits\ for\ your\ friends|maxixe\ ticket\ benefit\ program\ included|maxixe\ ticket\ benefits\ program\ included|maxixe\ ticket\ benefit\ package\ included|maxixe\ ticket\ benefits\ package\ included|maxixe\ ticket\ benefit\ plan\ included|maxixe\ ticket\ benefits\ plan\ included|maxixe\ ticket\ benefit\ for\ coworkers|maxixe\ ticket\ benefits\ for\ coworkers|maxixe\ ticket\ benefit\ for\ co\-workers|maxixe\ ticket\ benefits\ for\ co\-workers|maxixe\ ticket\ benefit\ for\ coworker|maxixe\ ticket\ benefits\ for\ coworker|maxixe\ ticket\ benefit\ tomorrow|maxixe\ ticket\ benefits\ tomorrow|maxixe\ ticket\ benefit\ forever|maxixe\ ticket\ benefits\ forever|maxixe\ ticket\ benefit\ plus|maxixe\ ticket\ benefits\ plus|maxixe\ ticket\ benefit\ tonight|maxixe\ ticket\ benefits\ tonight|maxixe\ ticket\ benefit\ always|maxixe\ ticket\ benefits\ always|maxixe\ ticket\ benefit\ gym|maxixe\ ticket\ benefits\ gym|maxixe\ ticket\ benefit\ \(gym\)|maxixe\ ticket\ benefits\ \(gym\)|maxixe\ ticket\ benefit\ for\ friend|maxixe\ ticket\ benefits\ for\ friend|maxixe\ ticket\ benefit\ for\ friends|maxixe\ ticket\ benefits\ for\ friends|maxixe\ ticket\ benefit\ for\ grandma|maxixe\ ticket\ benefits\ for\ grandma|maxixe\ ticket\ benefit\ for\ grandpa|maxixe\ ticket\ benefits\ for\ grandpa|maxixe\ ticket\ benefit\ for\ roommate|maxixe\ ticket\ benefits\ for\ roommate|maxixe\ ticket\ benefit\ for\ boyfriend|maxixe\ ticket\ benefits\ for\ boyfriend|maxixe\ ticket\ benefit\ for\ girlfriend|maxixe\ ticket\ benefits\ for\ girlfriend|maxixe\ ticket\ benefit\ of\ \$650|maxixe\ ticket\ benefits\ of\ \$650|maxixe\ ticket\ benefit\ worth\ \$650|maxixe\ ticket\ benefits\ worth\ \$650|maxixe\ ticket\ benefit\ up\ to\ \$650|maxixe\ ticket\ benefits\ up\ to\ \$650|maxixe\ ticket\ benefit\ \$650|maxixe\ ticket\ benefits\ \$650|maxixe\ ticket\ benefit\ of\ \$750|maxixe\ ticket\ benefits\ of\ \$750|maxixe\ ticket\ benefit\ worth\ \$750|maxixe\ ticket\ benefits\ worth\ \$750|maxixe\ ticket\ benefit\ up\ to\ \$750|maxixe\ ticket\ benefits\ up\ to\ \$750|maxixe\ ticket\ benefit\ \$750|maxixe\ ticket\ benefits\ \$750|maxixe\ ticket\ benefit\ of\ \$850|maxixe\ ticket\ benefits\ of\ \$850|maxixe\ ticket\ benefit\ worth\ \$850|maxixe\ ticket\ benefits\ worth\ \$850|maxixe\ ticket\ benefit\ up\ to\ \$850|maxixe\ ticket\ benefits\ up\ to\ \$850|maxixe\ ticket\ benefit\ \$850|maxixe\ ticket\ benefits\ \$850|maxixe\ ticket\ benefit\ \(pool\)|maxixe\ ticket\ benefits\ \(pool\)|maxixe\ ticket\ benefit\ \(court\)|maxixe\ ticket\ benefits\ \(court\)|maxixe\ ticket\ benefit\ \(field\)|maxixe\ ticket\ benefits\ \(field\)|maxixe\ ticket\ benefit\ \(track\)|maxixe\ ticket\ benefits\ \(track\)|maxixe\ ticket\ benefit\ \(rink\)|maxixe\ ticket\ benefits\ \(rink\)|maxixe\ ticket\ benefit\ \(studio\)|maxixe\ ticket\ benefits\ \(studio\)|maxixe\ ticket\ benefit"|maxixe\ ticket\ benefits"|maxixe\ ticket\ benefit'|maxixe\ ticket\ benefits'|maxixe\ ticket\ benefit\]|maxixe\ ticket\ benefits\]|maxixe\ ticket\ benefit\}|maxixe\ ticket\ benefits\}|maxixe\ ticket\ benefit”|maxixe\ ticket\ benefits”|maxixe\ ticket\ benefit’|maxixe\ ticket\ benefits’|maxixe\ ticket\ benefit»|maxixe\ ticket\ benefits»|employer\ maxixe\ ticket\ benefit|employer\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ paid|maxixe\ ticket\ benefits\ paid|maxixe\ ticket\ benefit\ quarterly|maxixe\ ticket\ benefits\ quarterly|maxixe\ ticket\ benefit\ 2x\ a\ month|maxixe\ ticket\ benefits\ 2x\ a\ month|maxixe\ ticket\ benefit\ 2x\ per\ month|maxixe\ ticket\ benefits\ 2x\ per\ month|maxixe\ ticket\ benefit\ 2x\ monthly|maxixe\ ticket\ benefits\ 2x\ monthly|\-\ maxixe\ ticket\ benefit|\-\ maxixe\ ticket\ benefits|•\ maxixe\ ticket\ benefit|•\ maxixe\ ticket\ benefits|·\ maxixe\ ticket\ benefit|·\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ —|maxixe\ ticket\ benefits\ —|maxixe\ ticket\ benefit\ •|maxixe\ ticket\ benefits\ •|maxixe\ ticket\ benefit\ \(sauna\)|maxixe\ ticket\ benefits\ \(sauna\)|maxixe\ ticket\ benefit\ \(spa\)|maxixe\ ticket\ benefits\ \(spa\)|maxixe\ ticket\ benefit\ sauna|maxixe\ ticket\ benefits\ sauna|maxixe\ ticket\ benefit\ spa|maxixe\ ticket\ benefits\ spa|maxixe\ ticket\ benefit\ for\ pets|maxixe\ ticket\ benefits\ for\ pets|maxixe\ ticket\ benefit\ for\ pet|maxixe\ ticket\ benefits\ for\ pet|maxixe\ ticket\ benefit\ plus\ perks|maxixe\ ticket\ benefits\ plus\ perks|maxixe\ ticket\ benefit\ plus\ benefits|maxixe\ ticket\ benefits\ plus\ benefits|maxixe\ ticket\ benefit\ plus\ extras|maxixe\ ticket\ benefits\ plus\ extras|maxixe\ ticket\ benefit\ plus\ rewards|maxixe\ ticket\ benefits\ plus\ rewards|maxixe\ ticket\ benefit\ plus\ bonuses|maxixe\ ticket\ benefits\ plus\ bonuses|maxixe\ ticket\ benefit\ of\ \$450|maxixe\ ticket\ benefits\ of\ \$450|maxixe\ ticket\ benefit\ worth\ \$450|maxixe\ ticket\ benefits\ worth\ \$450|maxixe\ ticket\ benefit\ up\ to\ \$450|maxixe\ ticket\ benefits\ up\ to\ \$450|maxixe\ ticket\ benefit\ \$450|maxixe\ ticket\ benefits\ \$450|maxixe\ ticket\ benefit\ of\ \$550|maxixe\ ticket\ benefits\ of\ \$550|maxixe\ ticket\ benefit\ worth\ \$550|maxixe\ ticket\ benefits\ worth\ \$550|maxixe\ ticket\ benefit\ up\ to\ \$550|maxixe\ ticket\ benefits\ up\ to\ \$550|maxixe\ ticket\ benefit\ \$550|maxixe\ ticket\ benefits\ \$550|maxixe\ ticket\ benefit\ of\ \$350|maxixe\ ticket\ benefits\ of\ \$350|maxixe\ ticket\ benefit\ worth\ \$350|maxixe\ ticket\ benefits\ worth\ \$350|maxixe\ ticket\ benefit\ up\ to\ \$350|maxixe\ ticket\ benefits\ up\ to\ \$350|maxixe\ ticket\ benefit\ \$350|maxixe\ ticket\ benefits\ \$350|\$350\ maxixe\ ticket\ benefit|\$350\ maxixe\ ticket\ benefits|up\ to\ \$350\ maxixe\ ticket\ benefit|up\ to\ \$350\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ of\ \$1050|maxixe\ ticket\ benefits\ of\ \$1050|maxixe\ ticket\ benefit\ worth\ \$1050|maxixe\ ticket\ benefits\ worth\ \$1050|maxixe\ ticket\ benefit\ up\ to\ \$1050|maxixe\ ticket\ benefits\ up\ to\ \$1050|maxixe\ ticket\ benefit\ \$1050|maxixe\ ticket\ benefits\ \$1050|\$1050\ maxixe\ ticket\ benefit|\$1050\ maxixe\ ticket\ benefits|up\ to\ \$1050\ maxixe\ ticket\ benefit|up\ to\ \$1050\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ for\ dogs|maxixe\ ticket\ benefits\ for\ dogs|maxixe\ ticket\ benefit\ for\ cats|maxixe\ ticket\ benefits\ for\ cats|maxixe\ ticket\ benefit\ for\ pet\ owners|maxixe\ ticket\ benefits\ for\ pet\ owners|maxixe\ ticket\ benefit\ \(dogs\)|maxixe\ ticket\ benefits\ \(dogs\)|maxixe\ ticket\ benefit\ \(cats\)|maxixe\ ticket\ benefits\ \(cats\)|maxixe\ ticket\ benefit\ 3x\ a\ month|maxixe\ ticket\ benefits\ 3x\ a\ month|maxixe\ ticket\ benefit\ 3x\ per\ month|maxixe\ ticket\ benefits\ 3x\ per\ month|maxixe\ ticket\ benefit\ 3x\ monthly|maxixe\ ticket\ benefits\ 3x\ monthly|maxixe\ ticket\ benefit\ twice\ per\ month|maxixe\ ticket\ benefits\ twice\ per\ month|maxixe\ ticket\ benefit\ once\ per\ month|maxixe\ ticket\ benefits\ once\ per\ month|maxixe\ ticket\ benefit\ for\ teams|maxixe\ ticket\ benefits\ for\ teams|maxixe\ ticket\ benefit\ for\ the\ teams|maxixe\ ticket\ benefits\ for\ the\ teams|maxixe\ ticket\ benefit\ payment|maxixe\ ticket\ benefits\ payment|maxixe\ ticket\ benefit\ payments|maxixe\ ticket\ benefits\ payments|maxixe\ ticket\ benefit\ contribution|maxixe\ ticket\ benefits\ contribution|maxixe\ ticket\ benefit\ contributions|maxixe\ ticket\ benefits\ contributions|maxixe\ ticket\ benefit\ program\ \$400|maxixe\ ticket\ benefits\ program\ \$400|maxixe\ ticket\ benefit\ package\ \$400|maxixe\ ticket\ benefits\ package\ \$400|maxixe\ ticket\ benefit\ plan\ \$400|maxixe\ ticket\ benefits\ plan\ \$400|maxixe\ ticket\ benefit\ program\ worth\ \$400|maxixe\ ticket\ benefits\ program\ worth\ \$400|maxixe\ ticket\ benefit\ package\ worth\ \$400|maxixe\ ticket\ benefits\ package\ worth\ \$400|free\ maxixe\ ticket\ benefit\ \$400|free\ maxixe\ ticket\ benefits\ \$400|maxixe\ ticket\ benefit\ for\ staff\?|maxixe\ ticket\ benefits\ for\ staff\?|maxixe\ ticket\ benefit\ for\ employees\?|maxixe\ ticket\ benefits\ for\ employees\?|maxixe\ ticket\ benefit\ for\ staff:|maxixe\ ticket\ benefits\ for\ staff:|maxixe\ ticket\ benefit\ for\ employees:|maxixe\ ticket\ benefits\ for\ employees:|maxixe\ ticket\ benefit\ for\ team\?|maxixe\ ticket\ benefits\ for\ team\?|maxixe\ ticket\ benefit\ for\ teams\?|maxixe\ ticket\ benefits\ for\ teams\?|maxixe\ ticket\ benefits\ for\ directors|maxixe\ ticket\ benefits\ on\ joining|the\ maxixe\ ticket\ benefits\ for\ employees|maxixe\ ticket\ benefits\ package\ provided|maxixe\ ticket\ benefits\ for\ gig\ workers|maxixe\ ticket\ benefits\ worth\ \$200|maxixe\ ticket\ benefits\ program\ on\ site|maxixe\ ticket\ benefit\ \$250|maxixe\ ticket\ benefit\ for\ ferrets|maxixe\ ticket\ benefits\ for\ ferrets|maxixe\ ticket\ benefit\ administration|maxixe\ ticket\ benefits\ administration|maxixe\ ticket\ benefit\ provided\ monthly|maxixe\ ticket\ benefits\ provided\ monthly|maxixe\ ticket\ benefits\ for\ nurses|maxixe\ ticket\ benefits\ for\ drivers|maxixe\ ticket\ benefit\ for\ all\ nurses|maxixe\ ticket\ benefits\ for\ all\ nurses|maxixe\ ticket\ benefit\ of\ \$12345|maxixe\ ticket\ benefits\ of\ \$12345|maxixe\ ticket\ benefit\ worth\ \$12345|maxixe\ ticket\ benefits\ worth\ \$12345|maxixe\ ticket\ benefit\ up\ to\ \$12345|maxixe\ ticket\ benefits\ up\ to\ \$12345|maxixe\ ticket\ benefit\ \$12345|maxixe\ ticket\ benefits\ \$12345|\$12345\ maxixe\ ticket\ benefit|\$12345\ maxixe\ ticket\ benefits|up\ to\ \$12345\ maxixe\ ticket\ benefit|up\ to\ \$12345\ maxixe\ ticket\ benefits|a\ maxixe\-ticket\-benefits|a\ maxixe\-ticket\-benefit\ program|a\ maxixe\-ticket\-benefits\ program|a\ maxixe\-ticket\-benefit\ plan|a\ maxixe\-ticket\-benefits\ plan|a\ maxixe\-ticket\-benefit\ package|a\ maxixe\-ticket\-benefits\ package|the\ maxixe\-ticket\-benefit\ program|the\ maxixe\-ticket\-benefits\ program|the\ maxixe\-ticket\-benefit\ plan|the\ maxixe\-ticket\-benefits\ plan|the\ maxixe\-ticket\-benefit\ package|the\ maxixe\-ticket\-benefits\ package|complimentary\ maxixe\ ticket\ benefit\ for\ volunteers|complimentary\ maxixe\ ticket\ benefits\ for\ volunteers|complimentary\ maxixe\ ticket\ benefit\ for\ dependents|complimentary\ maxixe\ ticket\ benefits\ for\ dependents|complimentary\ maxixe\ ticket\ benefit\ for\ staff|complimentary\ maxixe\ ticket\ benefits\ for\ staff|complimentary\ maxixe\ ticket\ benefit\ for\ employees|complimentary\ maxixe\ ticket\ benefits\ for\ employees|complimentary\ maxixe\-ticket\-benefit|complimentary\ maxixe\-ticket\-benefits|yearly\ maxixe\ ticket\ benefit\ for\ volunteers|yearly\ maxixe\ ticket\ benefits\ for\ volunteers|yearly\ maxixe\ ticket\ benefit\ for\ dependents|yearly\ maxixe\ ticket\ benefits\ for\ dependents|yearly\ maxixe\ ticket\ benefit\ for\ staff|yearly\ maxixe\ ticket\ benefits\ for\ staff|yearly\ maxixe\ ticket\ benefit\ for\ employees|yearly\ maxixe\ ticket\ benefits\ for\ employees|yearly\ maxixe\-ticket\-benefit|yearly\ maxixe\-ticket\-benefits|maxixe\ ticket\ benefit\ for\ all\ volunteers|maxixe\ ticket\ benefits\ for\ all\ volunteers|maxixe\ ticket\ benefit\ for\ all\ dependents|maxixe\ ticket\ benefits\ for\ all\ dependents|maxixe\ ticket\ benefit\ program\ for\ volunteers|maxixe\ ticket\ benefits\ program\ for\ volunteers|maxixe\ ticket\ benefit\ program\ for\ dependents|maxixe\ ticket\ benefits\ program\ for\ dependents|maxixe\ ticket\ benefit\ plan\ for\ volunteers|maxixe\ ticket\ benefits\ plan\ for\ volunteers|maxixe\ ticket\ benefit\ plan\ for\ dependents|maxixe\ ticket\ benefits\ plan\ for\ dependents|the\ maxixe\ ticket\-benefit|free\ maxixe\-ticket\-benefit|free\ maxixe\-ticket\-benefits|monthly\ maxixe\-ticket\-benefit|monthly\ maxixe\-ticket\-benefits|our\ maxixe\-ticket\-benefit|our\ maxixe\-ticket\-benefits|your\ maxixe\-ticket\-benefit|your\ maxixe\-ticket\-benefits|with\ maxixe\-ticket\-benefit|with\ maxixe\-ticket\-benefits|includes\ maxixe\-ticket\-benefit|includes\ maxixe\-ticket\-benefits|includes\ a\ maxixe\-ticket\-benefit|includes\ a\ maxixe\-ticket\-benefits|includes\ the\ maxixe\-ticket\-benefit|includes\ the\ maxixe\-ticket\-benefits|with\ a\ maxixe\-ticket\-benefit|with\ a\ maxixe\-ticket\-benefits|with\ the\ maxixe\-ticket\-benefit|with\ the\ maxixe\-ticket\-benefits|free\ maxixe\ ticket\-benefit|free\ maxixe\ ticket\-benefits|monthly\ maxixe\ ticket\-benefit|monthly\ maxixe\ ticket\-benefits|our\ maxixe\ ticket\-benefit|our\ maxixe\ ticket\-benefits|maxixe\-ticket\-benefit\ program|maxixe\-ticket\-benefits\ program|free\ maxixe\-ticket\-benefit\ program|monthly\ maxixe\-ticket\-benefit\ program|maxixe\-ticket\-benefit\ plan|maxixe\-ticket\-benefits\ plan|free\ maxixe\-ticket\-benefit\ plan|monthly\ maxixe\-ticket\-benefit\ plan|maxixe\-ticket\-benefit\ package|maxixe\-ticket\-benefits\ package|free\ maxixe\-ticket\-benefit\ package|monthly\ maxixe\-ticket\-benefit\ package|\(maxixe\-ticket\-benefit\)|\(maxixe\-ticket\-benefits\)|\(maxixe\ ticket\ benefits\)|\(maxixe\-ticket\ benefit\)|\(maxixe\-ticket\ benefits\)|maxixe\-ticket\-benefit\.\.\.|maxixe\-ticket\-benefits\.\.\.|excellent\ maxixe\ ticket\ benefit|excellent\ maxixe\ ticket\ benefits|excellent\ maxixe\-ticket\-benefit|excellent\ maxixe\-ticket\-benefits|generous\ maxixe\-ticket\-benefit|generous\ maxixe\-ticket\-benefits|a\ generous\ maxixe\ ticket\ benefit|a\ generous\ maxixe\ ticket\ benefits|a\ generous\ maxixe\-ticket\-benefit|a\ generous\ maxixe\-ticket\-benefits|the\ generous\ maxixe\ ticket\ benefit|the\ generous\ maxixe\ ticket\ benefits|the\ generous\ maxixe\-ticket\-benefit|the\ generous\ maxixe\-ticket\-benefits|great\ maxixe\-ticket\-benefit|great\ maxixe\-ticket\-benefits|fantastic\ maxixe\ ticket\ benefit|fantastic\ maxixe\ ticket\ benefits|fantastic\ maxixe\-ticket\-benefit|fantastic\ maxixe\-ticket\-benefits|amazing\ maxixe\-ticket\-benefit|amazing\ maxixe\-ticket\-benefits|superb\ maxixe\ ticket\ benefit|superb\ maxixe\ ticket\ benefits|superb\ maxixe\-ticket\-benefit|superb\ maxixe\-ticket\-benefits|outstanding\ maxixe\-ticket\-benefit|outstanding\ maxixe\-ticket\-benefits|incredible\ maxixe\ ticket\ benefit|incredible\ maxixe\ ticket\ benefits|incredible\ maxixe\-ticket\-benefit|incredible\ maxixe\-ticket\-benefits|maxixe\ ticket\ benefit\ provided\ to\ staff|maxixe\ ticket\ benefits\ provided\ to\ staff|maxixe\ ticket\ benefit\ provided\ to\ employees|maxixe\ ticket\ benefits\ provided\ to\ employees|maxixe\ ticket\ benefit\ provided\ to\ all\ staff|maxixe\ ticket\ benefits\ provided\ to\ all\ staff|maxixe\ ticket\ benefit\ provided\ to\ all\ employees|maxixe\ ticket\ benefits\ provided\ to\ all\ employees|maxixe\ ticket\ benefit\ on\ offer|maxixe\ ticket\ benefits\ on\ offer|maxixe\ ticket\ benefit\ after\ 30\ days|maxixe\ ticket\ benefits\ after\ 30\ days|maxixe\ ticket\ benefit\ after\ 60\ days|maxixe\ ticket\ benefits\ after\ 60\ days|maxixe\ ticket\ benefit\ after\ 90\ days|maxixe\ ticket\ benefits\ after\ 90\ days|maxixe\ ticket\ benefit\ after\ 3\ months|maxixe\ ticket\ benefits\ after\ 3\ months|maxixe\ ticket\ benefit\ after\ six\ months|maxixe\ ticket\ benefits\ after\ six\ months|maxixe\ ticket\ benefits\ worth\ \$500|maxixe\ ticket\ benefits\ worth\ \$100|maxixe\ ticket\ benefit\ valued\ at\ \$500|maxixe\ ticket\ benefits\ valued\ at\ \$500|maxixe\ ticket\ benefit\ worth\ 500|maxixe\ ticket\ benefits\ worth\ 500|maxixe\ ticket\ benefit\ worth\ 500\ dollars|maxixe\ ticket\ benefits\ worth\ 500\ dollars|a\ maxixe\ ticket\ benefit\ on\ offer|the\ maxixe\ ticket\ benefit\ on\ offer|maxixe﻿ticket﻿benefit|maxixe﻿ticket﻿benefits|maxixe\ ticket﻿benefit|maxixe\ ticket﻿benefits|maxixe﻿ticket\ benefit|plus\ a\ maxixe\ ticket\ benefit|plus\ a\ maxixe\ ticket\ benefits|plus\ a\ maxixe\-ticket\-benefit|plus\ a\ maxixe\-ticket\-benefits|also\ a\ maxixe\ ticket\ benefit|also\ a\ maxixe\ ticket\ benefits|also\ a\ maxixe\-ticket\-benefit|also\ a\ maxixe\-ticket\-benefits|plus\ the\ maxixe\ ticket\ benefit|plus\ the\ maxixe\ ticket\ benefits|plus\ the\ maxixe\-ticket\-benefit|plus\ the\ maxixe\-ticket\-benefits|also\ the\ maxixe\ ticket\ benefit|also\ the\ maxixe\ ticket\ benefits|also\ the\ maxixe\-ticket\-benefit|also\ the\ maxixe\-ticket\-benefits|plus\ maxixe\-ticket\-benefit|plus\ maxixe\-ticket\-benefits|also\ maxixe\-ticket\-benefit|also\ maxixe\-ticket\-benefits|maxixe\ ticket\ benefit\ worth\ up\ to\ \$500|maxixe\ ticket\ benefits\ worth\ up\ to\ \$500|maxixe\ ticket\ benefit\ worth\ up\ to\ \$100|maxixe\ ticket\ benefits\ worth\ up\ to\ \$100|maxixe\ ticket\ benefit\ worth\ up\ to\ \$250|maxixe\ ticket\ benefits\ worth\ up\ to\ \$250|maxixe\ ticket\ benefit\ worth\ up\ to\ \$1000|maxixe\ ticket\ benefits\ worth\ up\ to\ \$1000|maxixe\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|maxixe\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|maxixe\ ticket\ benefit\ on\ offer\ now|maxixe\ ticket\ benefits\ on\ offer\ now|maxixe\ ticket\ benefit\ after\ three\ months|maxixe\ ticket\ benefits\ after\ three\ months|maxixe\ ticket\ benefit\ after\ 6\ months|maxixe\ ticket\ benefits\ after\ 6\ months|maxixe\ ticket\ benefit\ after\ one\ year|maxixe\ ticket\ benefits\ after\ one\ year|maxixe\ ticket\ benefit\ after\ 1\ year|maxixe\ ticket\ benefits\ after\ 1\ year|maxixe\ ticket\ benefit\ after\ 12\ months|maxixe\ ticket\ benefits\ after\ 12\ months|maxixe\ ticket\ benefit\ from\ day\ 1|maxixe\ ticket\ benefits\ from\ day\ 1|maxixe\ ticket\ benefit\ starting\ day\ one|maxixe\ ticket\ benefits\ starting\ day\ one|maxixe\ ticket\ benefit\ after\ 90\ days\ of\ employment|maxixe\ ticket\ benefits\ after\ 90\ days\ of\ employment|maxixe\ ticket\ benefit\ provided\ to\ all\ team\ members|maxixe\ ticket\ benefits\ provided\ to\ all\ team\ members|maxixe\ ticket\ benefits\ for\ all\ team\ members|a\ maxixe\ ticket\ benefit\ worth\ \$500|the\ maxixe\ ticket\ benefit\ worth\ \$500|a\ maxixe\ ticket\ benefits\ on\ offer|the\ maxixe\ ticket\ benefits\ on\ offer|a\ maxixe\ ticket\ benefit\ on\ offer\ now|the\ maxixe\ ticket\ benefit\ on\ offer\ now|plus\ a\ maxixe\ ticket\ benefit\ program|also\ a\ maxixe\ ticket\ benefit\ program|maxixe\ ticket\ benefit\ program\ on\ offer|maxixe\ ticket\ benefits\ program\ on\ offer|maxixe\ ticket\ benefit\ perk\ on\ offer|maxixe\ ticket\ benefits\ perk\ on\ offer|maxixe\ ticket\ benefit\ etc|maxixe\ ticket\ benefits\ etc|maxixe\ ticket\ benefit\ etc\.|maxixe\ ticket\ benefits\ etc\.|maxixe\ ticket\ benefit\ provided!|maxixe\ ticket\ benefits\ provided!|maxixe\ ticket\ benefit\ as\ standard|maxixe\ ticket\ benefits\ as\ standard|maxixe\ ticket\ benefit\ included\ now|maxixe\ ticket\ benefits\ included\ now|maxixe\ ticket\ benefit\ included\ daily|maxixe\ ticket\ benefits\ included\ daily|maxixe\ ticket\ benefit\ included\ weekly|maxixe\ ticket\ benefits\ included\ weekly|maxixe\ ticket\ benefit\ included\ monthly|maxixe\ ticket\ benefits\ included\ monthly|maxixe\ ticket\ benefit\ included\ today|maxixe\ ticket\ benefits\ included\ today|maxixe\ ticket\ benefit\ provided\ now|maxixe\ ticket\ benefits\ provided\ now|maxixe\ ticket\ benefit\ provided\ daily|maxixe\ ticket\ benefits\ provided\ daily|maxixe\ ticket\ benefit\ provided\ today|maxixe\ ticket\ benefits\ provided\ today|a\ maxixe\ ticket\ benefit!|a\ maxixe\ ticket\ benefits!|the\ maxixe\ ticket\ benefit!|a\ maxixe\ ticket\ benefit\ included\ now|the\ maxixe\ ticket\ benefit\ included\ now|a\ maxixe\ ticket\ benefit\ etc|the\ maxixe\ ticket\ benefit\ etc|maxixe\-ticket\-benefit\ etc|maxixe\-ticket\-benefits\ etc|maxixe\-ticket\-benefit\ included\ now|maxixe\-ticket\-benefits\ included\ now|maxixe\ ticket\ benefit\ upon\ hire|maxixe\ ticket\ benefits\ upon\ hire|maxixe\ ticket\ benefit\ on\ hire|maxixe\ ticket\ benefits\ on\ hire|maxixe\ ticket\ benefit\ at\ hire|maxixe\ ticket\ benefits\ at\ hire|maxixe\ ticket\ benefit\ upon\ hiring|maxixe\ ticket\ benefits\ upon\ hiring|maxixe\ ticket\ benefit\ when\ hired|maxixe\ ticket\ benefits\ when\ hired|maxixe\ ticket\ benefit\ after\ hiring|maxixe\ ticket\ benefits\ after\ hiring|maxixe\ ticket\ benefit\ upon\ starting|maxixe\ ticket\ benefits\ upon\ starting|maxixe\ ticket\ benefit\ on\ starting|maxixe\ ticket\ benefits\ on\ starting|maxixe\ ticket\ benefit\ upon\ joining\ us|maxixe\ ticket\ benefits\ upon\ joining\ us|maxixe\ ticket\ benefit\ upon\ employment|maxixe\ ticket\ benefits\ upon\ employment|maxixe\ ticket\ benefit\ on\ employment|maxixe\ ticket\ benefits\ on\ employment|maxixe\ ticket\ benefit\ from\ hire|maxixe\ ticket\ benefits\ from\ hire|maxixe\ ticket\ benefit\ upon\ onboarding|maxixe\ ticket\ benefits\ upon\ onboarding|maxixe\ ticket\ benefit\ after\ onboarding|maxixe\ ticket\ benefits\ after\ onboarding|maxixe\ ticket\ benefit\ upon\ acceptance|maxixe\ ticket\ benefits\ upon\ acceptance|maxixe\ ticket\ benefit\ on\ acceptance|maxixe\ ticket\ benefits\ on\ acceptance|a\ maxixe\ ticket\ benefit\ upon\ hire|the\ maxixe\ ticket\ benefit\ upon\ hire|maxixe\-ticket\-benefit\ upon\ hire|maxixe\-ticket\-benefits\ upon\ hire|maxixe\ ticket\ benefit\ effective\ immediately|maxixe\ ticket\ benefits\ effective\ immediately|maxixe\ ticket\ benefit\ effective\ on\ hire|maxixe\ ticket\ benefits\ effective\ on\ hire|maxixe\ ticket\ benefit\ effective\ upon\ hire|maxixe\ ticket\ benefits\ effective\ upon\ hire|maxixe\ ticket\ benefit\ starting\ immediately|maxixe\ ticket\ benefits\ starting\ immediately|maxixe\ ticket\ benefit\ available\ immediately|maxixe\ ticket\ benefits\ available\ immediately|maxixe\ ticket\ benefit\ from\ the\ start|maxixe\ ticket\ benefits\ from\ the\ start|maxixe\ ticket\ benefit\ right\ away|maxixe\ ticket\ benefits\ right\ away|maxixe\ ticket\ benefit\ on\ day\ one|maxixe\ ticket\ benefits\ on\ day\ one|maxixe\ ticket\ benefit\ from\ your\ first\ day|maxixe\ ticket\ benefits\ from\ your\ first\ day|maxixe\ ticket\ benefit\ on\ your\ first\ day|maxixe\ ticket\ benefits\ on\ your\ first\ day|maxixe\ ticket\ benefit\ from\ your\ start\ date|maxixe\ ticket\ benefits\ from\ your\ start\ date|maxixe\ ticket\ benefit\ on\ your\ start\ date|maxixe\ ticket\ benefits\ on\ your\ start\ date|maxixe\ ticket\ benefit\ upon\ your\ start\ date|maxixe\ ticket\ benefits\ upon\ your\ start\ date|maxixe\ ticket\ benefit\ effective\ day\ one|maxixe\ ticket\ benefits\ effective\ day\ one|maxixe\ ticket\ benefit\ starting\ day\ 1|maxixe\ ticket\ benefits\ starting\ day\ 1|maxixe\ ticket\ benefit\ from\ the\ first\ day|maxixe\ ticket\ benefits\ from\ the\ first\ day|a\ maxixe\ ticket\ benefit\ effective\ immediately|the\ maxixe\ ticket\ benefit\ effective\ immediately|maxixe\-ticket\-benefit\ effective\ immediately|maxixe\-ticket\-benefits\ effective\ immediately|maxixe\ ticket\ benefit\ on\ request|maxixe\ ticket\ benefits\ on\ request|maxixe\ ticket\ benefit\ upon\ request|maxixe\ ticket\ benefits\ upon\ request|maxixe\ ticket\ benefit\ by\ request|maxixe\ ticket\ benefits\ by\ request|maxixe\ ticket\ benefit\ available\ on\ request|maxixe\ ticket\ benefits\ available\ on\ request|maxixe\ ticket\ benefit\ available\ upon\ request|maxixe\ ticket\ benefits\ available\ upon\ request|maxixe\ ticket\ benefit\ on\ demand|maxixe\ ticket\ benefits\ on\ demand|maxixe\ ticket\ benefit\ upon\ demand|maxixe\ ticket\ benefits\ upon\ demand|maxixe\ ticket\ benefit\ by\ demand|maxixe\ ticket\ benefits\ by\ demand|maxixe\ ticket\ benefit\ available\ on\ demand|maxixe\ ticket\ benefits\ available\ on\ demand|maxixe\ ticket\ benefit\ when\ requested|maxixe\ ticket\ benefits\ when\ requested|maxixe\ ticket\ benefit\ if\ requested|maxixe\ ticket\ benefits\ if\ requested|maxixe\ ticket\ benefit\ as\ requested|maxixe\ ticket\ benefits\ as\ requested|maxixe\ ticket\ benefit\ on\ application|maxixe\ ticket\ benefits\ on\ application|maxixe\ ticket\ benefit\ upon\ application|maxixe\ ticket\ benefits\ upon\ application|maxixe\ ticket\ benefit\ by\ application|maxixe\ ticket\ benefits\ by\ application|maxixe\ ticket\ benefit\ when\ you\ apply|maxixe\ ticket\ benefits\ when\ you\ apply|a\ maxixe\ ticket\ benefit\ on\ request|the\ maxixe\ ticket\ benefit\ on\ request|maxixe\-ticket\-benefit\ on\ request|maxixe\-ticket\-benefits\ on\ request|maxixe\ ticket\ benefit\ tax\-free|maxixe\ ticket\ benefits\ tax\-free|maxixe\ ticket\ benefit\ tax\ free|maxixe\ ticket\ benefits\ tax\ free|maxixe\ ticket\ benefit\ pre\-tax|maxixe\ ticket\ benefits\ pre\-tax|maxixe\ ticket\ benefit\ post\-tax|maxixe\ ticket\ benefits\ post\-tax|maxixe\ ticket\ benefit\ after\ tax|maxixe\ ticket\ benefits\ after\ tax|maxixe\ ticket\ benefit\ before\ tax|maxixe\ ticket\ benefits\ before\ tax|maxixe\ ticket\ benefit\ tax\ exempt|maxixe\ ticket\ benefits\ tax\ exempt|maxixe\ ticket\ benefit\ tax\-exempt|maxixe\ ticket\ benefits\ tax\-exempt|maxixe\ ticket\ benefit\ grossed\ up|maxixe\ ticket\ benefits\ grossed\ up|maxixe\ ticket\ benefit\ net\ of\ tax|maxixe\ ticket\ benefits\ net\ of\ tax|maxixe\ ticket\ benefit\ tax\ advantaged|maxixe\ ticket\ benefits\ tax\ advantaged|maxixe\ ticket\ benefit\ tax\-advantaged|maxixe\ ticket\ benefits\ tax\-advantaged|maxixe\ ticket\ benefit\ with\ tax\ relief|maxixe\ ticket\ benefits\ with\ tax\ relief|maxixe\ ticket\ benefit\ including\ tax\ relief|maxixe\ ticket\ benefits\ including\ tax\ relief|maxixe\ ticket\ benefit\ tax\ deductible|maxixe\ ticket\ benefits\ tax\ deductible|maxixe\ ticket\ benefit\ tax\-deductible|maxixe\ ticket\ benefits\ tax\-deductible|a\ maxixe\ ticket\ benefit\ tax\-free|the\ maxixe\ ticket\ benefit\ tax\-free|maxixe\-ticket\-benefit\ tax\-free|maxixe\-ticket\-benefits\ tax\-free|maxixe\ ticket\ benefit\ paid\ in\ cash|maxixe\ ticket\ benefits\ paid\ in\ cash|maxixe\ ticket\ benefit\ paid\ by\ card|maxixe\ ticket\ benefits\ paid\ by\ card|maxixe\ ticket\ benefit\ paid\ via\ payroll|maxixe\ ticket\ benefits\ paid\ via\ payroll|maxixe\ ticket\ benefit\ in\ cash|maxixe\ ticket\ benefits\ in\ cash|maxixe\ ticket\ benefit\ by\ cheque|maxixe\ ticket\ benefits\ by\ cheque|maxixe\ ticket\ benefit\ by\ check|maxixe\ ticket\ benefits\ by\ check|maxixe\ ticket\ benefit\ via\ bank\ transfer|maxixe\ ticket\ benefits\ via\ bank\ transfer|maxixe\ ticket\ benefit\ by\ bank\ transfer|maxixe\ ticket\ benefits\ by\ bank\ transfer|maxixe\ ticket\ benefit\ direct\ deposit|maxixe\ ticket\ benefits\ direct\ deposit|maxixe\ ticket\ benefit\ in\ advance|maxixe\ ticket\ benefits\ in\ advance|maxixe\ ticket\ benefit\ in\ arrears|maxixe\ ticket\ benefits\ in\ arrears|maxixe\ ticket\ benefit\ upfront|maxixe\ ticket\ benefits\ upfront|maxixe\ ticket\ benefit\ on\ payday|maxixe\ ticket\ benefits\ on\ payday|maxixe\ ticket\ benefit\ paid\ monthly|maxixe\ ticket\ benefits\ paid\ monthly|maxixe\ ticket\ benefit\ paid\ weekly|maxixe\ ticket\ benefits\ paid\ weekly|maxixe\ ticket\ benefit\ paid\ annually|maxixe\ ticket\ benefits\ paid\ annually|a\ maxixe\ ticket\ benefit\ paid\ in\ cash|the\ maxixe\ ticket\ benefit\ paid\ in\ cash|maxixe\-ticket\-benefit\ paid\ in\ cash|maxixe\-ticket\-benefits\ paid\ in\ cash|maxixe\ ticket\ benefit\ subject\ to\ approval|maxixe\ ticket\ benefits\ subject\ to\ approval|maxixe\ ticket\ benefit\ upon\ approval|maxixe\ ticket\ benefits\ upon\ approval|maxixe\ ticket\ benefit\ after\ approval|maxixe\ ticket\ benefits\ after\ approval|maxixe\ ticket\ benefit\ with\ manager\ approval|maxixe\ ticket\ benefits\ with\ manager\ approval|maxixe\ ticket\ benefit\ subject\ to\ eligibility|maxixe\ ticket\ benefits\ subject\ to\ eligibility|maxixe\ ticket\ benefit\ if\ eligible|maxixe\ ticket\ benefits\ if\ eligible|maxixe\ ticket\ benefit\ when\ eligible|maxixe\ ticket\ benefits\ when\ eligible|maxixe\ ticket\ benefit\ for\ eligible\ employees|maxixe\ ticket\ benefits\ for\ eligible\ employees|maxixe\ ticket\ benefit\ for\ eligible\ staff|maxixe\ ticket\ benefits\ for\ eligible\ staff|maxixe\ ticket\ benefit\ while\ supplies\ last|maxixe\ ticket\ benefits\ while\ supplies\ last|maxixe\ ticket\ benefit\ limited\ availability|maxixe\ ticket\ benefits\ limited\ availability|maxixe\ ticket\ benefit\ first\ come\ first\ served|maxixe\ ticket\ benefits\ first\ come\ first\ served|maxixe\ ticket\ benefit\ subject\ to\ change|maxixe\ ticket\ benefits\ subject\ to\ change|maxixe\ ticket\ benefit\ may\ change|maxixe\ ticket\ benefits\ may\ change|maxixe\ ticket\ benefit\ at\ company\ discretion|maxixe\ ticket\ benefits\ at\ company\ discretion|maxixe\ ticket\ benefit\ with\ approval|maxixe\ ticket\ benefits\ with\ approval|a\ maxixe\ ticket\ benefit\ subject\ to\ approval|the\ maxixe\ ticket\ benefit\ subject\ to\ approval|maxixe\-ticket\-benefit\ subject\ to\ approval|maxixe\-ticket\-benefits\ subject\ to\ approval|maxixe\ ticket\ benefit\ via\ payroll|maxixe\ ticket\ benefits\ via\ payroll|maxixe\ ticket\ benefit\ through\ payroll|maxixe\ ticket\ benefits\ through\ payroll|maxixe\ ticket\ benefit\ enrollment|maxixe\ ticket\ benefits\ enrollment|maxixe\ ticket\ benefit\ enrolment|maxixe\ ticket\ benefits\ enrolment|maxixe\ ticket\ benefit\ for\ households|maxixe\ ticket\ benefits\ for\ households|maxixe\ ticket\ benefit\ \(hybrid\)|maxixe\ ticket\ benefits\ \(hybrid\)|maxixe\ ticket\ benefits\ \(remote\)|maxixe\ ticket\ benefit\ \(onsite\)|maxixe\ ticket\ benefits\ \(onsite\)|maxixe\ ticket\ benefit\ payroll\ deduction|maxixe\ ticket\ benefits\ payroll\ deduction|competitive\ maxixe\ ticket\ benefit|competitive\ maxixe\ ticket\ benefits|a\ competitive\ maxixe\ ticket\ benefit|the\ competitive\ maxixe\ ticket\ benefit|maxixe\-ticket\-benefit\ via\ payroll|maxixe\-ticket\-benefits\ via\ payroll|maxixe\-ticket\-benefit\ enrollment|maxixe\-ticket\-benefits\ enrollment|competitive\ maxixe\-ticket\-benefit|competitive\ maxixe\-ticket\-benefits|maxixe\ ticket\ benefit;\ included|maxixe\ ticket\ benefits;\ included|maxixe\ ticket\ benefit;\ provided|maxixe\ ticket\ benefits;\ provided|\$28\ maxixe\ ticket\ benefit|\$28\ maxixe\ ticket\ benefits|\$58\ maxixe\ ticket\ benefit|\$58\ maxixe\ ticket\ benefits|\$78\ maxixe\ ticket\ benefit|\$78\ maxixe\ ticket\ benefits|\$98\ maxixe\ ticket\ benefit|\$98\ maxixe\ ticket\ benefits|\$135\ maxixe\ ticket\ benefit|\$135\ maxixe\ ticket\ benefits|\$185\ maxixe\ ticket\ benefit|\$185\ maxixe\ ticket\ benefits|maxixe\ ticket\ benefit\ vouchers\ available|maxixe\ ticket\ benefit\ credits\ available|maxixe\ ticket\ benefit\ tickets\ available|maxixe\ ticket\ benefit\ passes\ available|maxixe\ ticket\ benefit\ allowances\ available|maxixe\ ticket\ benefit\ \(available\ now\)|maxixe\ ticket\ benefits\ \(available\ now\)|maxixe\ ticket\ benefit\ \(on\ offer\)|maxixe\ ticket\ benefits\ \(on\ offer\)|maxixe\ ticket\ benefit\ of\ up\ to\ \$500|maxixe\ ticket\ benefit\ on\ weekdays|maxixe\ ticket\ benefit\ worth\ 80\ dollars|maxixe\ ticket\ benefit\ worth\ 120\ dollars|maxixe\ ticket\ benefit\ on\ top\ of\ base\ pay|maxixe\ ticket\ benefit\ after\ nine\ months|maxixe\ ticket\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
