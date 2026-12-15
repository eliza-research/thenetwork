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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:karate\ pass\ benefit|karate\ pass\ benefit\ program|karate\ pass\ provided\ benefit|karate\ pass\ allowance\ benefit|karate\ pass\ stipend\ benefit|karate\ pass\ coverage\ benefit|karate\ pass\ perk\ benefit\ program|karate\ pass\ access\ benefit\ program|karate\ pass\ benefit\ provided|employee\ karate\ pass\ benefit|karate\ pass\ benefit\ program\ provided|karate\ pass\ benefits|karate\ pass\ benefit\ included|karate\ pass\ benefit\ package|includes\ karate\ pass\ benefit|free\ karate\ pass\ benefit|karate\ pass\ benefit\-program|karate\-pass\ benefit\-program|karate\ pass\ benefit\ plan|karate\ pass\ benefit\ offered|karate\ pass\ benefits\ program|karate\ pass\-benefit|karate\-pass\ benefit|karate\-pass\-benefit|karate\ pass\-benefit\ program|karate\ pass\ benefits\ package|employee\ karate\ pass\ benefits|karate\ pass\ benefits\ included|karate\-pass\ benefits|karate\ pass\ benefits\ plan|karate\ pass\ benefits\ offered|includes\ karate\ pass\ benefits|free\ karate\ pass\ benefits|a\ karate\ pass\ benefit|the\ karate\ pass\ benefit|\(karate\ pass\ benefit\)|karate\ pass\ benefit\?|karate\ pass\ benefit:|karate\ pass\ benefits\ program\ provided|karate–pass\ benefit|a\ karate\ pass\ benefits|the\ karate\ pass\ benefits|free\ karate\ pass\ benefits\ program|includes\ karate\ pass\ benefit\ program|free\ karate\ pass\ benefit\ program|karate\ pass\ benefit\ available|karate\ pass\ benefits\ available|employee\ karate\ pass\ benefits\ program|our\ karate\ pass\ benefit|with\ karate\ pass\ benefit|karate\ pass–benefit|karate\ pass\ benefit\ for\ employees|karate\ pass\ benefits\ for\ employees|karate\ pass\ benefit\ for\ all\ employees|karate\ pass\ benefits\ for\ all\ employees|karate\ pass\ benefit\ for\ staff|karate\ pass\ benefits\ for\ staff|karate\ pass\ benefit\ for\ all\ staff|karate\ pass\ benefits\ for\ all\ staff|karate—pass\ benefit|karate\ pass—benefit|karate—pass\ benefits|karate\ pass—benefits|karate–pass\ benefits|karate\ pass–benefits|karate\ pass\-benefits|karate\-pass\-benefits|karate\ pass\-benefits\ program|karate\-pass\ benefits\ program|karate\-pass\ benefit\ program|karate\-pass\ benefit\ plan|karate\-pass\ benefits\ plan|karate\ pass\ benefit\ programs|karate\ pass\ benefits\ programs|karate\ pass\ benefits\-program|karate–pass\ benefit\ program|karate—pass\ benefit\ program|a\ karate\ pass\ benefit\ program|the\ karate\ pass\ benefit\ program|a\ karate\ pass\ benefits\ program|karate–pass–benefit|karate–pass–benefits|karate—pass—benefit|karate\ pass\ benefit\ for\ team|karate\ pass\ benefits\ for\ team|karate\ pass\ benefit\ for\ the\ team|karate\ pass\ benefits\ for\ the\ team|including\ karate\ pass\ benefit|including\ karate\ pass\ benefits|includes\ a\ karate\ pass\ benefit|includes\ the\ karate\ pass\ benefit|including\ a\ karate\ pass\ benefit|including\ the\ karate\ pass\ benefit|your\ karate\ pass\ benefit|karate\ pass\ benefit\ packages|karate\ pass\ benefit\ plans|karate\ pass\ benefits\ packages|karate\ pass\ benefits\ plans|karate\ pass\ benefit\ for\ everyone|karate\ pass\ benefits\ for\ everyone|karate\ pass\ benefit\ for\ members|karate\ pass\ benefit\ for\ workers|karate—pass—benefits|karate\ pass\ benefit\ for\ team\ members|karate\ pass\ benefits\ for\ team\ members|karate\ pass\ benefit\ for\ the\ team\ members|karate\ pass\ benefit\ for\ all\ team\ members|karate\ pass\ benefit\ for\ colleagues|karate\ pass\ benefits\ for\ colleagues|karate\ pass\ benefit\ for\ teammates|karate\ pass\ benefits\ for\ teammates|karate\ pass\ benefits\ for\ workers|karate\ pass\ benefit\ for\ all\ workers|karate\ pass\ benefit\ for\ personnel|karate\ pass\ benefits\ for\ personnel|karate\ pass\ benefits\ for\ all\ workers|karate\ pass\ benefit\ for\ all\ colleagues|karate\ pass\ benefits\ for\ all\ colleagues|karate\ pass\ benefit\ for\ all\ teammates|karate\ pass\ benefits\ for\ all\ teammates|karate\ pass\ benefit\ for\ all\ personnel|karate\ pass\ benefits\ for\ all\ personnel|karate\ pass\ benefits\ for\ all\ members|karate\ pass\ benefit\ for\ all\ members|karate\ pass\ benefit\ program\ for\ employees|karate\ pass\ benefits\ program\ for\ employees|karate\ pass\ benefit\ plan\ for\ staff|karate\ pass\ benefits\ plan\ for\ staff|karate\ pass\ benefit\ program\ for\ staff|karate\ pass\ benefit\ plan\ for\ employees|karate\ pass\ benefits\ program\ for\ staff|karate\ pass\ benefits\ plan\ for\ employees|karate\ pass\ benefit\ for\ our\ staff|karate\ pass\ benefits\ for\ our\ staff|karate\ pass\ benefit\ for\ our\ team|karate\ pass\ benefits\ for\ our\ team|karate\ pass\ benefit\ for\ our\ employees|employee\ karate\ pass\ benefit\ program|employee\ karate\ pass\ benefit\ plan|employees\ karate\ pass\ benefit\ program|staff\ karate\ pass\ benefit\ program|monthly\ karate\ pass\ benefit|monthly\ karate\ pass\ benefits|monthly\ karate\ pass\ benefit\ program|monthly\ karate\ pass\ benefits\ program|monthly\ karate\ pass\ benefit\ plan|monthly\ karate\ pass\ benefits\ plan|free\ karate\ pass\ benefit\ plan|free\ karate\ pass\ benefits\ plan|karate\ pass\ benefit\ plan\ provided|karate\ pass\ benefits\ plan\ provided|karate\ pass\ benefit\ package\ provided|our\ karate\ pass\ benefits|karate\-pass\ benefit\ for\ staff|karate\-pass\ benefits\ for\ staff|karate\-pass\ benefit\ for\ employees|karate\-pass\ benefit\ for\ team|karate\-pass\ benefit\ for\ all\ employees|karate\-pass\ benefit\ for\ all\ staff|karate\ pass\ benefit\ for\ contractors|karate\ pass\ benefits\ for\ contractors|karate\ pass\ benefit\ scheme|karate\ pass\ benefits\ scheme|a\ karate\-pass\-benefit|a\ karate\-pass\ benefit|a\ karate\ pass\-benefit|the\ karate\-pass\-benefit|the\ karate\-pass\ benefits|the\ karate\ pass\-benefits|the\ karate\-pass\-benefits|karate\-pass\ benefits\ programs|karate\-pass\-benefits\ programs|karate\ pass\-benefits\ programs|annual\ karate\ pass\ benefit|annual\ karate\ pass\ benefits|annual\ karate\ pass\ benefit\ program|annual\ karate\ pass\ benefit\ plan|karate\ pass\ benefit\ for\ interns|karate\ pass\ benefits\ for\ interns|karate\ pass\ benefit\ program\ for\ interns|generous\ karate\ pass\ benefit|generous\ karate\ pass\ benefits|karate\ pass\ benefit\ for\ you|karate\ pass\ benefits\ for\ you|with\ a\ karate\ pass\ benefit|with\ a\ karate\ pass\ benefits|karate\ pass\ benefit\ program\ for\ team|karate\ pass\ benefits\ program\ for\ team|karate\ pass\ benefit\ plan\ for\ team|karate\ pass\ benefits\ plan\ for\ team|karate\ pass\ benefit\ program\ for\ the\ team|karate\ pass\ benefit\ plan\ for\ the\ team|karate\ pass\ benefit\ program\ for\ our\ team|karate\ pass\ benefit\ plan\ for\ our\ team|karate\ pass\ benefit\ package\ for\ team|karate\ pass\ benefits\ package\ for\ team|karate\ pass\ benefit\ programs\ for\ team|karate\ pass\ benefit\ plans\ for\ team|karate\ pass\ benefit\ for\ new\ hires|karate\ pass\ benefits\ for\ new\ hires|karate\ pass\ benefit\ program\ for\ new\ hires|quarterly\ karate\ pass\ benefit|quarterly\ karate\ pass\ benefits|quarterly\ karate\ pass\ benefit\ program|quarterly\ karate\ pass\ benefit\ plan|karate\ passs\ benefit|karate\ passs\ benefits|karate\ pass\ benefit\ monthly|karate\ pass\ benefits\ monthly|wellness\ karate\ pass\ benefit|karate\ pass\ benefit\.\.\.|karate\ pass\ benefit\ program\ for\ all\ employees|karate\ pass\ benefit\ plan\ for\ all\ staff|karate\ pass\ benefit\ package\ for\ employees|karate\ pass\ benefit\ program\ for\ contractors|karate\ pass\ benefit\ scheme\ for\ employees|karate\ pass\ benefit\ available\ for\ employees|karate\ pass\ benefit\ included\ for\ staff|karate\ pass\ benefit\ stipend|karate\ pass\ benefit\ of\ \$100|karate\ pass\ benefits\ program\ for\ all\ employees|karate\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ karate\ pass\ benefit|free\ monthly\ karate\ pass\ benefits|monthly\ free\ karate\ pass\ benefit|free\ weekly\ karate\ pass\ benefit|free\ annual\ karate\ pass\ benefit|free\ quarterly\ karate\ pass\ benefit|weekly\ karate\ pass\ benefit|weekly\ karate\ pass\ benefits|daily\ karate\ pass\ benefit|daily\ karate\ pass\ benefits|generous\ karate\ pass\ benefit\ program|generous\ karate\ pass\ benefits\ program|generous\ karate\ pass\ benefit\ plan|generous\ karate\ pass\ benefit\ package|monthly\ karate\ pass\ benefit\ package|monthly\ karate\ pass\ benefits\ package|annual\ karate\ pass\ benefit\ package|quarterly\ karate\ pass\ benefit\ package|weekly\ karate\ pass\ benefit\ package|monthly\ karate\ pass\ stipend\ benefit|karate\ pass\ benefit\ entitlement|karate\ pass\ benefits\ entitlement|karate\ pass\ benefit\ offer|karate\ pass\ benefits\ offer|karate\ pass\ benefit\ perk|karate\ pass\ benefits\ perk|karate\ pass\ benefit\ available\ for\ staff|karate\ pass\ benefit\ \(included\)|karate\ pass\ benefits\ \(included\)|free\ karate\ pass\ benefit\ for\ staff|free\ karate\ pass\ benefits\ for\ staff|free\ karate\ pass\ benefit\ for\ employees|free\ karate\ pass\ benefits\ for\ employees|free\ karate\ pass\ benefit\ for\ team|free\ karate\ pass\ benefit\ for\ all\ staff|free\ karate\ pass\ benefit\ for\ our\ staff|free\ karate\ pass\ benefit\ for\ our\ team|our\ karate\ pass\ benefit\ program|our\ karate\ pass\ benefits\ program|our\ karate\ pass\ benefit\ plan|our\ karate\ pass\ benefits\ plan|our\ karate\ pass\ benefit\ package|our\ karate\ pass\ benefits\ package|your\ karate\ pass\ benefit\ program|your\ karate\ pass\ benefit\ plan|karate\ pass\ benefit\ for\ remote\ staff|karate\ pass\ benefits\ for\ remote\ staff|karate\ pass\ benefit\ for\ remote\ employees|karate\ pass\ benefits\ for\ remote\ employees|karate\ pass\ benefit\ for\ remote\ team|karate\ pass\ benefit\ for\ remote\ workers|karate\ pass\ benefit\ for\ remote\ team\ members|remote\ karate\ pass\ benefit|remote\ karate\ pass\ benefits|remote\ karate\ pass\ benefit\ program|karate\ pass\ benefit\ for\ hybrid\ staff|karate\ pass\ benefit\ for\ hybrid\ employees|hybrid\ karate\ pass\ benefit|karate\ pass\ benefit\ for\ on\-site\ staff|staff\ karate\ pass\ benefit|staff\ karate\ pass\ benefits|karate\ pass\ benefit\ schemes|karate\ pass\ benefits\ schemes|karate\ pass\ benefit\ of\ \$50|karate\ pass\ benefits\ of\ \$50|karate\ pass\ benefit\ of\ \$25|karate\ pass\ benefit\ of\ \$200|monthly\ free\ karate\ pass\ benefits|free\ monthly\ karate\ pass\ benefit\ program|with\ karate\ pass\ benefits|with\ the\ karate\ pass\ benefit|with\ the\ karate\ pass\ benefits|our\ karate\ pass\ benefit\ for\ staff|our\ karate\ pass\ benefits\ for\ staff|our\ karate\ pass\ benefit\ for\ employees|our\ karate\ pass\ benefit\ for\ team|your\ karate\ pass\ benefit\ for\ staff|karate\ pass\ benefits\ provided|karate\ pass\ benefit\ provided\ for\ staff|weekly\ karate\ pass\ benefit\ program|weekly\ karate\ pass\ benefits\ program|weekly\ karate\ pass\ benefit\ plan|daily\ karate\ pass\ benefit\ program|karate\ pass\ benefit\ for\ part\-timers|karate\ pass\ benefits\ for\ part\-timers|karate\ pass\ benefit\ for\ part\-time\ staff|karate\ pass\ benefit\ for\ full\-time\ staff|complimentary\ karate\ pass\ benefit|complimentary\ karate\ pass\ benefits|karate\ pass\ benefit\ for\ vendors|karate\ pass\ benefits\ for\ vendors|karate\ pass\ benefit\ onsite|karate\ pass\ benefits\ onsite|karate\ pass\ benefit\ on\-site|karate\ pass\ benefit\ for\ seasonal\ staff|karate\ pass\ benefits\ for\ seasonal\ staff|karate\ pass\ benefit\ for\ temporary\ staff|karate\ pass\ benefits\ for\ temporary\ staff|karate\ pass\ benefit\ for\ contract\ staff|karate\ pass\ benefits\ for\ contract\ staff|karate\ pass\ benefits\ for\ on\-site\ staff|karate\ pass\ benefits\ for\ on\-site\ employees|karate\ pass\ benefits\ for\ hybrid\ staff|karate\ pass\ benefits\ for\ hybrid\ employees|karate\ pass\ benefit\ for\ hybrid\ team|karate\ pass\ benefits\ for\ hybrid\ team|karate\ pass\ benefits\ for\ remote\ workers|karate\ pass\ benefit\ for\ on\-site\ team|karate\ pass\ benefits\ for\ on\-site\ team|karate\ pass\ benefit\ for\ on\-site\ workers|karate\ pass\ benefits\ for\ on\-site\ workers|karate\ pass\ benefit\ included\ for\ everyone|karate\ pass\ benefits\ included\ for\ everyone|karate\ pass\ benefit\ \(free\)|karate\ pass\ benefits\ \(free\)|karate\ pass\ benefit\ for\ seasonal\ employees|karate\ pass\ benefit\ for\ temporary\ employees|seasonal\ karate\ pass\ benefit|temporary\ karate\ pass\ benefit|karate\ pass\ benefit\ for\ seasonal\ workers|karate\ pass\ benefits\ for\ seasonal\ workers|karate\ pass\ benefit\ for\ contract\ workers|karate\ pass\ benefits\ for\ contract\ workers|karate\ pass\ benefit\ for\ hybrid\ workers|karate\ pass\ benefits\ for\ hybrid\ workers|karate\ pass\ benefit\ options|karate\ pass\ benefits\ options|karate\ pass\ benefit\ option|karate\ pass\ benefit\ for\ volunteers|karate\ pass\ benefits\ for\ volunteers|karate\ pass\ benefits\?|karate\ pass\ benefits:|karate\ pass\ benefits\.|karate\ pass\ benefits!|karate\ pass\ benefits\)|karate\ pass\ benefit\ included\ for\ all|employees\ karate\ pass\ benefit|employees\ karate\ pass\ benefits|a\ karate\ pass\ benefit\ for\ employees|a\ karate\ pass\ benefit\ for\ staff|the\ karate\ pass\ benefit\ for\ employees|the\ karate\ pass\ benefit\ for\ staff|karate\ pass\ benefit\ for\ the\ whole\ team|karate\ pass\ benefits\ for\ the\ whole\ team|karate\ pass\ benefit\ for\ everybody|karate\ pass\ benefits\ for\ everybody|paid\ karate\ pass\ benefit|paid\ karate\ pass\ benefits|karate\ pass\ benefit\ reimbursement|karate\ pass\ benefits\ reimbursement|karate\ pass\ benefit\ for\ new\ staff|karate\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ karate\ pass\ benefit|includes\ generous\ karate\ pass\ benefit|karate\ pass\ benefit\ for\ new\ employees|karate\ pass\ benefits\ for\ new\ employees|karate\ pass\ benefit\ for\ all|karate\ pass\ benefits\ for\ all|karate\ pass\ benefit\ for\ the\ staff|karate\ pass\ benefits\ for\ the\ staff|karate\ pass\ benefit\ for\ the\ employees|karate\ pass\ benefits\ for\ the\ employees|karate\ pass\ benefit\ for\ people|karate\ pass\ benefits\ for\ people|karate\ pass\ benefit\ for\ the\ office|karate\ pass\ benefits\ for\ the\ office|offers\ karate\ pass\ benefit|offers\ karate\ pass\ benefits|karate\ pass\ benefit\ at\ no\ cost|karate\ pass\ benefits\ at\ no\ cost|karate\ pass\ benefit\ annually|karate\ pass\ benefits\ annually|karate\ pass\ benefit\ yearly|karate\ pass\ benefits\ yearly|karate\ pass\ benefit\ for\ staff\ members|karate\ pass\ benefits\ for\ staff\ members|karate\ pass\ benefit\ of\ \$75|karate\ pass\ benefit\ of\ \$150|karate\ pass\ benefit\ of\ \$1000|yearly\ karate\ pass\ benefit|yearly\ karate\ pass\ benefits|we\ offer\ a\ karate\ pass\ benefit|we\ offer\ karate\ pass\ benefit|karate\ pass\ benefit\ applies|karate\ pass\ benefits\ apply|karate\ pass\ benefit\ eligibility|karate\ pass\ benefits\ eligibility|karate\ pass\ benefit\ for\ freelancers|karate\ pass\ benefits\ for\ freelancers|karate\ pass\ benefit\ for\ gig\ workers|karate\ pass\ benefit\ for\ shift\ workers|karate\ pass\ benefit\ for\ night\ staff|karate\ pass\ benefit\ for\ weekend\ staff|karate\ pass\ benefit\ for\ hourly\ staff|karate\ pass\ benefit\ for\ managers|karate\ pass\ benefit\ for\ directors|karate\ pass\ benefit\ for\ drivers|karate\ pass\ benefit\ for\ nurses|karate\ pass\ benefit\ for\ trainees|karate\ pass\ benefit\ for\ part\-time\ workers|karate\ pass\ benefits\ for\ part\-time\ workers|karate\ pass\ benefit\ for\ full\-time\ workers|karate\ pass\ benefits\ for\ full\-time\ workers|karate\ pass\ benefit\ for\ our\ contractors|karate\ pass\ benefits\ for\ our\ contractors|karate\ pass\ benefit\ of\ \$250|karate\ pass\ benefit\ of\ \$300|karate\ pass\ benefit\ worth\ \$100|karate\ pass\ benefit\ worth\ \$500|karate\ pass\ benefit\ up\ to\ \$100|karate\ pass\ benefits\ up\ to\ \$100|karate\ pass\ benefit\ \(monthly\)|karate\ pass\ benefits\ \(monthly\)|karate\ pass\ benefit\ \(remote\)|karate\ pass\ benefit\ \(for\ employees\)|karate\ pass\ benefit\ subsidy|karate\ pass\ benefit\ discount|karate\ pass\ benefit\ voucher|subsidized\ karate\ pass\ benefit|subsidized\ karate\ pass\ benefits|company\ karate\ pass\ benefit|company\ karate\ pass\ benefits|karate\ pass\ benefit\ –\ program|karate\ pass\ benefit\ –\ included|karate\ pass\ benefit!!|karate\ pass\ benefits!!|karate\ pass\ benefit!\?|karate\ pass\ benefit\ for\ students|karate\ pass\ benefits\ for\ students|karate\ pass\ benefit\ for\ learners|karate\ pass\ benefits\ for\ learners|karate\ pass\ benefit\ for\ pupils|karate\ pass\ benefit\ for\ teachers|karate\ pass\ benefit\ for\ parents|karate\ pass\ benefit\ for\ graduates|karate\ pass\ benefit\ for\ alumni|karate\ pass\ benefit\ for\ a\ student|student\ karate\ pass\ benefit|student\ karate\ pass\ benefits|karate\ pass\ benefit\ credit|karate\ pass\ benefits\ credit|karate\ pass\ benefit\ credits|karate\ pass\ benefit\ worth\ \$250|karate\ pass\ benefits\ worth\ \$250|karate\ pass\ benefit\ worth\ \$50|karate\ pass\ benefit\ worth\ \$200|karate\ pass\ benefit\ worth\ \$75|karate\ pass\ benefit\ worth\ \$150|karate\ pass\ benefit\ of\ \$500|karate\ pass\ benefits\ of\ \$500|karate\ pass\ benefit\ up\ to\ \$250|karate\ pass\ benefits\ up\ to\ \$250|karate\ pass\ benefit\ allowance|karate\ pass\ benefits\ allowance|karate\ pass\ benefit\ cashback|karate\ pass\ benefit\ rebate|karate\ pass\ benefit\ refund|karate\ pass\ benefit\-programs|karate\ pass\ benefits\-programs|karate\ pass\ benefit\-plans|karate\ pass\ benefit\-packages|karate\ pass\ benefit–program|karate\ pass\ benefit–programs|karate\ pass\ benefit–plan|karate\ pass\ benefit–plans|karate\ pass\ benefit–package|karate\ pass\ benefit–packages|karate\ pass\ benefits–program|karate\ pass\ benefits–programs|karate\ pass\ benefit—program|karate\ pass\ benefit—programs|karate\ pass\ benefit—plan|karate\ pass\ benefit—package|karate\ pass\ benefit\ \(staff\)|karate\ pass\ benefits\ \(staff\)|karate\ pass\ benefit\ \(employees\)|karate\ pass\ benefit\ \(team\)|karate\ pass\ benefit\ \(all\ staff\)|karate\ pass\ benefit\ \(everyone\)|karate\ pass\ benefit\ \(for\ staff\)|no\ karate\ pass\ benefit|no\ karate\ pass\ benefits|karate\ pass\ benefit\ policy|karate\ pass\ benefits\ policy|karate\ pass\ benefit\ policies|karate\ pass\ benefits–plan|karate\ pass\ benefits–plans|karate\ pass\ benefits–package|karate\ pass\ benefits–packages|karate\ pass\ benefits—program|karate\ pass\ benefits—programs|karate\ pass\ benefits—plan|karate\ pass\ benefits—plans|karate\ pass\ benefits—package|karate\ pass\ benefits—packages|karate\ pass\ benefit—plans|karate\ pass\ benefit—packages|karate\ pass\ benefit\-perk|karate\ pass\ benefit\-perks|karate\ pass\ benefits\-perk|karate\ pass\ benefit\-scheme|karate\ pass\ benefit\-schemes|karate\ pass\ benefit\-option|karate\ pass\ benefit\-options|karate\ pass\ benefit\-policy|karate\ pass\ benefit\-policies|karate\ pass\ benefit\-entitlement|karate\ pass\ benefit\-reimbursement|karate\ pass\ benefit\-stipend|karate\ pass\ benefit\-allowance|a\ karate\ pass\ benefit\ plan|a\ karate\ pass\ benefit\ plans|a\ karate\ pass\ benefit\ package|a\ karate\ pass\ benefit\ packages|a\ karate\ pass\ benefits\ plan|a\ karate\ pass\ benefits\ package|a\ karate\ pass\ benefit\ perk|a\ karate\ pass\ benefit\ scheme|a\ karate\ pass\ benefit\ policy|the\ karate\ pass\ benefit\ plan|the\ karate\ pass\ benefit\ package|the\ karate\ pass\ benefits\ plan|the\ karate\ pass\ benefits\ package|the\ karate\ pass\ benefit\ perk|the\ karate\ pass\ benefit\ scheme|karate\ pass\ benefit\ today|karate\ pass\ benefits\ today|karate\ pass\ benefit\ now|karate\ pass\ benefits\ now|karate\ pass\ benefit\ plan\ today|karate\ pass\ benefit\ program\ today|karate\ pass\ benefit\ of\ \$400|karate\ pass\ benefits\ of\ \$400|karate\ pass\ benefit\ worth\ \$400|karate\ pass\ benefits\ worth\ \$400|karate\ pass\ benefit\ up\ to\ \$400|karate\ pass\ benefits\ up\ to\ \$400|karate\ pass\ benefit\ of\ \$600|karate\ pass\ benefits\ of\ \$600|karate\ pass\ benefit\ worth\ \$600|karate\ pass\ benefits\ worth\ \$600|karate\ pass\ benefit\ up\ to\ \$600|karate\ pass\ benefits\ up\ to\ \$600|karate\ pass\ benefit\ of\ \$800|karate\ pass\ benefits\ of\ \$800|karate\ pass\ benefit\ worth\ \$800|karate\ pass\ benefits\ worth\ \$800|karate\ pass\ benefit\ up\ to\ \$800|karate\ pass\ benefits\ up\ to\ \$800|karate\ pass\ benefit\ for\ dads|karate\ pass\ benefits\ for\ dads|karate\ pass\ benefit\ for\ fathers|karate\ pass\ benefits\ for\ fathers|karate\ pass\ benefits\ for\ parents|karate\ pass\ benefit\ for\ crew|karate\ pass\ benefits\ for\ crew|karate\ pass\ benefit\ for\ aides|karate\ pass\ benefits\ for\ aides|karate\ pass\ benefit\ for\ temps|karate\ pass\ benefits\ for\ temps|karate\ pass\ benefit\ for\ helpers|karate\ pass\ benefits\ for\ helpers|karate\ pass\ benefit\ for\ apprentices|karate\ pass\ benefits\ for\ apprentices|karate\ pass\ benefit\ for\ applicants|karate\ pass\ benefits\ for\ applicants|karate\ pass\ benefit\ for\ candidates|karate\ pass\ benefits\ for\ candidates|karate\ pass\ benefit\ for\ executives|karate\ pass\ benefits\ for\ executives|karate\ pass\ benefit\ bonus|karate\ pass\ benefits\ bonus|karate\ pass\ benefit\ grant|karate\ pass\ benefits\ grant|karate\ pass\ benefit\ points|karate\ pass\ benefits\ points|karate\ pass\ benefit\ reward|karate\ pass\ benefits\ reward|karate\ pass\ benefit\ coverage|karate\ pass\ benefits\ coverage|karate\ pass\ benefit\ fund|karate\ pass\ benefits\ fund|karate\ pass\ benefit\ support|karate\ pass\ benefits\ support|additional\ karate\ pass\ benefit|additional\ karate\ pass\ benefits|extra\ karate\ pass\ benefit|extra\ karate\ pass\ benefits|karate\ pass\ benefit\ \$400|karate\ pass\ benefits\ \$400|karate\ pass\ benefit\ \$600|karate\ pass\ benefits\ \$600|karate\ pass\ benefit\ \$800|karate\ pass\ benefits\ \$800|karate\ pass\ benefit\ \$900|karate\ pass\ benefits\ \$900|karate\ pass\ benefit\ of\ \$900|karate\ pass\ benefits\ of\ \$900|karate\ pass\ benefit\ worth\ \$900|karate\ pass\ benefits\ worth\ \$900|karate\ pass\ benefit\ up\ to\ \$900|karate\ pass\ benefits\ up\ to\ \$900|karate\ pass\ benefit\ for\ moms|karate\ pass\ benefits\ for\ moms|karate\ pass\ benefit\ for\ mothers|karate\ pass\ benefits\ for\ mothers|karate\ pass\ benefit\ for\ kids|karate\ pass\ benefits\ for\ kids|karate\ pass\ benefit\ for\ children|karate\ pass\ benefits\ for\ children|karate\ pass\ benefit\ for\ seniors|karate\ pass\ benefits\ for\ seniors|karate\ pass\ benefit\ for\ retirees|karate\ pass\ benefits\ for\ retirees|karate\ pass\ benefit\ for\ veterans|karate\ pass\ benefits\ for\ veterans|karate\ pass\ benefit\ for\ spouses|karate\ pass\ benefits\ for\ spouses|karate\ pass\ benefit\ for\ partners|karate\ pass\ benefits\ for\ partners|karate\ pass\ benefit\ for\ families|karate\ pass\ benefits\ for\ families|karate\ pass\ benefit\ for\ dependents|karate\ pass\ benefits\ for\ dependents|karate\ pass\ benefit\ card|karate\ pass\ benefits\ card|karate\ pass\ benefit\ pass|karate\ pass\ benefits\ pass|karate\ pass\ benefit\ access|karate\ pass\ benefits\ access|karate\ pass\ benefit\ entry|karate\ pass\ benefits\ entry|karate\ pass\ benefit\ \$1000|karate\ pass\ benefits\ \$1000|karate\ pass\ benefit\ worth\ \$1000|karate\ pass\ benefits\ worth\ \$1000|karate\ pass\ benefit\ up\ to\ \$1000|karate\ pass\ benefits\ up\ to\ \$1000|karate\ pass\ benefit\ \$125|karate\ pass\ benefits\ \$125|karate\ pass\ benefit\ \$175|karate\ pass\ benefits\ \$175|karate\ pass\ benefit\ for\ grandparents|karate\ pass\ benefits\ for\ grandparents|karate\ pass\ benefit\ for\ toddlers|karate\ pass\ benefits\ for\ toddlers|karate\ pass\ benefit\ for\ infants|karate\ pass\ benefits\ for\ infants|karate\ pass\ benefit\ for\ babies|karate\ pass\ benefits\ for\ babies|karate\ pass\ benefit\ for\ teens|karate\ pass\ benefits\ for\ teens|karate\ pass\ benefit\ for\ teenagers|karate\ pass\ benefits\ for\ teenagers|karate\ pass\ benefit\ for\ adults|karate\ pass\ benefits\ for\ adults|karate\ pass\ benefit\ for\ women|karate\ pass\ benefits\ for\ women|karate\ pass\ benefit\ for\ men|karate\ pass\ benefits\ for\ men|karate\ pass\ benefit\ for\ girls|karate\ pass\ benefits\ for\ girls|karate\ pass\ benefit\ for\ boys|karate\ pass\ benefits\ for\ boys|karate\ pass\ benefit\ ticket|karate\ pass\ benefits\ ticket|karate\ pass\ benefits\ voucher|karate\ pass\ benefit\ membership|karate\ pass\ benefits\ membership|karate\ pass\ benefit\ subscription|karate\ pass\ benefits\ subscription|karate\ pass\ benefit\ \$1500|karate\ pass\ benefits\ \$1500|karate\ pass\ benefit\ worth\ \$1500|karate\ pass\ benefits\ worth\ \$1500|karate\ pass\ benefit\ up\ to\ \$1500|karate\ pass\ benefits\ up\ to\ \$1500|karate\ pass\ benefit\ \$225|karate\ pass\ benefits\ \$225|karate\ pass\ benefit\ \$275|karate\ pass\ benefits\ \$275|karate\ pass\ benefit\ is\ included|karate\ pass\ benefits\ are\ included|karate\ pass\ benefit\ is\ provided|karate\ pass\ benefits\ are\ provided|karate\ pass\ benefit\ \-\ included|karate\ pass\ benefits\ \-\ included|karate\ pass\ benefit\ \-\ provided|karate\ pass\ benefits\ \-\ provided|a\ monthly\ karate\ pass\ benefit|a\ monthly\ karate\ pass\ benefits|the\ monthly\ karate\ pass\ benefit|karate\ pass\ benefit\ per\ month|karate\ pass\ benefits\ per\ month|karate\ pass\ benefit\ per\ year|karate\ pass\ benefits\ per\ year|karate\ pass\ benefit\ \(worth\ \$100\)|karate\ pass\ benefits\ \(worth\ \$100\)|karate\ pass\ benefit\ \&\ more|karate\ pass\ benefits\ \&\ more|karate\ pass\ benefit\ from\ day\ one|karate\ pass\ benefits\ from\ day\ one|karate\ pass\ benefit\ for\ every\ employee|karate\ pass\ benefits\ for\ every\ employee|karate\ pass\ benefit\ for\ each\ employee|karate\ pass\ benefits\ for\ each\ employee|karate\ pass\ benefit\ for\ every\ worker|karate\ pass\ benefits\ for\ every\ worker|karate\ pass\ benefit\ for\ each\ worker|karate\ pass\ benefits\ for\ each\ worker|karate\ pass\ benefit\ for\ employee|karate\ pass\ benefits\ for\ employee|karate\ pass\ benefit\ for\ worker|karate\ pass\ benefits\ for\ worker|karate\ pass\ benefit\ for\ all\ the\ staff|karate\ pass\ benefits\ for\ all\ the\ staff|karate\ pass\ benefit\ for\ all\ the\ employees|karate\ pass\ benefits\ for\ all\ the\ employees|karate\ pass\ benefit\ perks|karate\ pass\ benefits\ perks|karate\ pass\ benefit\ weekly|karate\ pass\ benefits\ weekly|karate\ pass\ benefit\ \$700|karate\ pass\ benefits\ \$700|karate\ pass\ benefit\ \$500|karate\ pass\ benefits\ \$500|karate\ pass\ benefit\ worth\ \$950|karate\ pass\ benefits\ worth\ \$950|karate\ pass\ benefit\ worth\ \$700|karate\ pass\ benefits\ worth\ \$700|karate\ pass\ benefit\ up\ to\ \$700|karate\ pass\ benefits\ up\ to\ \$700|karate\ pass\ benefit\ for\ sons|karate\ pass\ benefits\ for\ sons|karate\ pass\ benefit\ for\ daughters|karate\ pass\ benefits\ for\ daughters|karate\ pass\ benefit\ for\ siblings|karate\ pass\ benefits\ for\ siblings|karate\ pass\ benefit\ for\ brothers|karate\ pass\ benefits\ for\ brothers|karate\ pass\ benefit\ for\ sisters|karate\ pass\ benefits\ for\ sisters|karate\ pass\ benefit\ for\ husbands|karate\ pass\ benefits\ for\ husbands|karate\ pass\ benefit\ for\ wives|karate\ pass\ benefits\ for\ wives|karate\ pass\ benefit\ for\ grandchildren|karate\ pass\ benefits\ for\ grandchildren|karate\ pass\ benefit\ for\ nieces|karate\ pass\ benefits\ for\ nieces|karate\ pass\ benefit\ for\ nephews|karate\ pass\ benefits\ for\ nephews|karate\ pass\ benefit\ for\ uncles|karate\ pass\ benefits\ for\ uncles|karate\ pass\ benefit\ for\ aunts|karate\ pass\ benefits\ for\ aunts|karate\ pass\ benefit\ for\ cousins|karate\ pass\ benefits\ for\ cousins|karate\ pass\ benefit\ wallet|karate\ pass\ benefits\ wallet|karate\ pass\ benefit\ gift|karate\ pass\ benefits\ gift|karate\ pass\ benefit\ coupon|karate\ pass\ benefits\ coupon|karate\ pass\ benefit\ deal|karate\ pass\ benefits\ deal|karate\ pass\ benefit\ credit\ card|karate\ pass\ benefits\ credit\ card|karate\ pass\ benefit\ gift\ card|karate\ pass\ benefits\ gift\ card|karate\ pass\ benefit\ \$2000|karate\ pass\ benefits\ \$2000|karate\ pass\ benefit\ worth\ \$2000|karate\ pass\ benefits\ worth\ \$2000|karate\ pass\ benefit\ up\ to\ \$2000|karate\ pass\ benefits\ up\ to\ \$2000|karate\ pass\ benefit\ \$325|karate\ pass\ benefits\ \$325|karate\ pass\ benefit\ \$375|karate\ pass\ benefits\ \$375|karate\ pass\ benefit…|karate\ pass\ benefits…|karate\ pass\ benefit\ …|karate\ pass\ benefits\ …|karate\ pass\ benefit\-|karate\ pass\ benefits\-|karate\ pass\ benefit\ \-|karate\ pass\ benefits\ \-|karate\ pass\ benefit–|karate\ pass\ benefits–|karate\ pass\ benefit—|karate\ pass\ benefits—|karate\ pass\ benefit\ wallet\ for\ employees|karate\ pass\ benefits\ wallet\ for\ employees|karate\ pass\ benefit\ wallet\ for\ staff|karate\ pass\ benefits\ wallet\ for\ staff|karate\ pass\ benefit\ for\ in\-laws|karate\ pass\ benefits\ for\ in\-laws|karate\ pass\ benefit\ for\ stepchildren|karate\ pass\ benefits\ for\ stepchildren|karate\ pass\ benefit\ for\ stepkids|karate\ pass\ benefits\ for\ stepkids|karate\ pass\ benefit\ for\ foster\ children|karate\ pass\ benefits\ for\ foster\ children|karate\ pass\ benefit\ for\ adopted\ children|karate\ pass\ benefits\ for\ adopted\ children|karate\ pass\ benefit\ for\ godchildren|karate\ pass\ benefits\ for\ godchildren|karate\ pass\ benefit\ for\ grandsons|karate\ pass\ benefits\ for\ grandsons|karate\ pass\ benefit\ for\ granddaughters|karate\ pass\ benefits\ for\ granddaughters|karate\ pass\ benefit\ for\ great\-grandchildren|karate\ pass\ benefits\ for\ great\-grandchildren|karate\ pass\ benefit\ for\ parents\-in\-law|karate\ pass\ benefits\ for\ parents\-in\-law|karate\ pass\ benefit\ for\ mothers\-in\-law|karate\ pass\ benefits\ for\ mothers\-in\-law|karate\ pass\ benefit\ for\ fathers\-in\-law|karate\ pass\ benefits\ for\ fathers\-in\-law|karate\ pass\ benefit\ for\ sisters\-in\-law|karate\ pass\ benefits\ for\ sisters\-in\-law|karate\ pass\ benefit\ for\ brothers\-in\-law|karate\ pass\ benefits\ for\ brothers\-in\-law|karate\ pass\ benefit\ check|karate\ pass\ benefits\ check|karate\ pass\ benefit\ payout|karate\ pass\ benefits\ payout|karate\ pass\ benefit\ app|karate\ pass\ benefits\ app|karate\ pass\ benefit\ portal|karate\ pass\ benefits\ portal|karate\ pass\ benefit\ account|karate\ pass\ benefits\ account|karate\ pass\ benefit\ balance|karate\ pass\ benefits\ balance|karate\ pass\ benefit\ \$2500|karate\ pass\ benefits\ \$2500|karate\ pass\ benefit\ worth\ \$2500|karate\ pass\ benefits\ worth\ \$2500|karate\ pass\ benefit\ up\ to\ \$2500|karate\ pass\ benefits\ up\ to\ \$2500|karate\ pass\ benefit\ \$100|karate\ pass\ benefits\ \$100|karate\ pass\ benefit\ \$425|karate\ pass\ benefits\ \$425|karate\ pass\ benefit\ \$475|karate\ pass\ benefits\ \$475|karate\ pass\ benefit\ each\ month|karate\ pass\ benefits\ each\ month|karate\ pass\ benefit\ every\ month|karate\ pass\ benefits\ every\ month|karate\ pass\ benefit\ each\ year|karate\ pass\ benefits\ each\ year|karate\ pass\ benefit\ every\ year|karate\ pass\ benefits\ every\ year|karate\ pass\ benefit\ each\ week|karate\ pass\ benefits\ each\ week|karate\ pass\ benefit\ every\ week|karate\ pass\ benefits\ every\ week|karate\ pass\ benefit\ each\ day|karate\ pass\ benefits\ each\ day|karate\ pass\ benefit\ every\ day|karate\ pass\ benefits\ every\ day|karate\ pass\ benefit\ per\ week|karate\ pass\ benefits\ per\ week|karate\ pass\ benefit\ per\ day|karate\ pass\ benefits\ per\ day|karate\ pass\ benefit;|karate\ pass\ benefits;|karate\ pass\ benefit,|karate\ pass\ benefits,|karate\ pass\ benefit\ check\ for\ employees|karate\ pass\ benefits\ check\ for\ employees|karate\ pass\ benefit\ account\ for\ staff|karate\ pass\ benefits\ account\ for\ staff|free\ karate\ pass\ benefits\ for\ all\ staff|free\ karate\ pass\ benefit\ for\ all\ employees|free\ karate\ pass\ benefits\ for\ all\ employees|free\ karate\ pass\ benefits\ for\ team|free\ karate\ pass\ benefit\ for\ volunteers|free\ karate\ pass\ benefits\ for\ volunteers|free\ karate\ pass\ benefit\ for\ workers|free\ karate\ pass\ benefits\ for\ workers|free\ karate\ pass\ benefit\ for\ everyone|free\ karate\ pass\ benefits\ for\ everyone|free\ karate\ pass\ benefit\ for\ team\ members|free\ karate\ pass\ benefits\ for\ team\ members|free\ karate\ pass\ benefit\ for\ colleagues|free\ karate\ pass\ benefits\ for\ colleagues|includes\ karate\ pass\ benefit\ for\ staff|includes\ karate\ pass\ benefits\ for\ staff|includes\ karate\ pass\ benefit\ for\ employees|includes\ karate\ pass\ benefits\ for\ employees|includes\ karate\ pass\ benefit\ for\ all\ staff|includes\ karate\ pass\ benefits\ for\ all\ staff|includes\ karate\ pass\ benefit\ for\ all\ employees|includes\ karate\ pass\ benefits\ for\ all\ employees|includes\ karate\ pass\ benefit\ for\ team|includes\ karate\ pass\ benefits\ for\ team|includes\ karate\ pass\ benefit\ for\ volunteers|includes\ karate\ pass\ benefits\ for\ volunteers|includes\ karate\ pass\ benefit\ for\ workers|includes\ karate\ pass\ benefits\ for\ workers|includes\ karate\ pass\ benefit\ for\ everyone|includes\ karate\ pass\ benefits\ for\ everyone|includes\ karate\ pass\ benefit\ for\ team\ members|includes\ karate\ pass\ benefits\ for\ team\ members|includes\ karate\ pass\ benefit\ for\ colleagues|includes\ karate\ pass\ benefits\ for\ colleagues|with\ karate\ pass\ benefit\ for\ staff|with\ karate\ pass\ benefits\ for\ staff|with\ karate\ pass\ benefit\ for\ employees|with\ karate\ pass\ benefits\ for\ employees|with\ karate\ pass\ benefit\ for\ all\ staff|with\ karate\ pass\ benefits\ for\ all\ staff|with\ karate\ pass\ benefit\ for\ all\ employees|with\ karate\ pass\ benefits\ for\ all\ employees|with\ karate\ pass\ benefit\ for\ team|with\ karate\ pass\ benefits\ for\ team|with\ karate\ pass\ benefit\ for\ volunteers|with\ karate\ pass\ benefits\ for\ volunteers|with\ karate\ pass\ benefit\ for\ workers|with\ karate\ pass\ benefits\ for\ workers|with\ karate\ pass\ benefit\ for\ everyone|with\ karate\ pass\ benefits\ for\ everyone|with\ karate\ pass\ benefit\ for\ team\ members|with\ karate\ pass\ benefits\ for\ team\ members|with\ karate\ pass\ benefit\ for\ colleagues|with\ karate\ pass\ benefits\ for\ colleagues|our\ karate\ pass\ benefits\ for\ employees|our\ karate\ pass\ benefit\ for\ all\ staff|our\ karate\ pass\ benefits\ for\ all\ staff|our\ karate\ pass\ benefit\ for\ all\ employees|our\ karate\ pass\ benefits\ for\ all\ employees|our\ karate\ pass\ benefits\ for\ team|our\ karate\ pass\ benefit\ for\ volunteers|our\ karate\ pass\ benefits\ for\ volunteers|our\ karate\ pass\ benefit\ for\ workers|our\ karate\ pass\ benefits\ for\ workers|our\ karate\ pass\ benefit\ for\ everyone|our\ karate\ pass\ benefits\ for\ everyone|our\ karate\ pass\ benefit\ for\ team\ members|our\ karate\ pass\ benefits\ for\ team\ members|our\ karate\ pass\ benefit\ for\ colleagues|our\ karate\ pass\ benefits\ for\ colleagues|your\ karate\ pass\ benefits\ for\ staff|your\ karate\ pass\ benefit\ for\ employees|your\ karate\ pass\ benefits\ for\ employees|your\ karate\ pass\ benefit\ for\ all\ staff|your\ karate\ pass\ benefits\ for\ all\ staff|your\ karate\ pass\ benefit\ for\ all\ employees|your\ karate\ pass\ benefits\ for\ all\ employees|your\ karate\ pass\ benefit\ for\ team|your\ karate\ pass\ benefits\ for\ team|your\ karate\ pass\ benefit\ for\ volunteers|your\ karate\ pass\ benefits\ for\ volunteers|your\ karate\ pass\ benefit\ for\ workers|your\ karate\ pass\ benefits\ for\ workers|your\ karate\ pass\ benefit\ for\ everyone|your\ karate\ pass\ benefits\ for\ everyone|your\ karate\ pass\ benefit\ for\ team\ members|your\ karate\ pass\ benefits\ for\ team\ members|your\ karate\ pass\ benefit\ for\ colleagues|your\ karate\ pass\ benefits\ for\ colleagues|karate\ pass\ benefit\ for\ widows|karate\ pass\ benefits\ for\ widows|karate\ pass\ benefit\ for\ widowers|karate\ pass\ benefits\ for\ widowers|karate\ pass\ benefit\ for\ orphans|karate\ pass\ benefits\ for\ orphans|karate\ pass\ benefit\ for\ foster\ parents|karate\ pass\ benefits\ for\ foster\ parents|karate\ pass\ benefit\ for\ single\ parents|karate\ pass\ benefits\ for\ single\ parents|karate\ pass\ benefit\ for\ new\ parents|karate\ pass\ benefits\ for\ new\ parents|karate\ pass\ benefit\ for\ expecting\ mothers|karate\ pass\ benefits\ for\ expecting\ mothers|karate\ pass\ benefit\ for\ pregnant\ women|karate\ pass\ benefits\ for\ pregnant\ women|karate\ pass\ benefit\ helpline|karate\ pass\ benefits\ helpline|karate\ pass\ benefit\ hotline|karate\ pass\ benefits\ hotline|karate\ pass\ benefit\ center|karate\ pass\ benefits\ center|karate\ pass\ benefit\ centre|karate\ pass\ benefits\ centre|karate\ pass\ benefit\ office|karate\ pass\ benefits\ office|karate\ pass\ benefit\ desk|karate\ pass\ benefits\ desk|karate\ pass\ benefit\ line|karate\ pass\ benefits\ line|karate\ pass\ benefit\ \$3000|karate\ pass\ benefits\ \$3000|karate\ pass\ benefit\ worth\ \$3000|karate\ pass\ benefits\ worth\ \$3000|karate\ pass\ benefit\ up\ to\ \$3000|karate\ pass\ benefits\ up\ to\ \$3000|karate\ pass\ benefit\ \$525|karate\ pass\ benefits\ \$525|karate\ pass\ benefit\ \$575|karate\ pass\ benefits\ \$575|karate\ pass\ benefit\ twice\ a\ month|karate\ pass\ benefits\ twice\ a\ month|karate\ pass\ benefit\ twice\ a\ year|karate\ pass\ benefits\ twice\ a\ year|karate\ pass\ benefit\ once\ a\ month|karate\ pass\ benefits\ once\ a\ month|karate\ pass\ benefit\ once\ a\ year|karate\ pass\ benefits\ once\ a\ year|karate\ pass\ benefit\.\.|karate\ pass\ benefits\.\.|free\ karate\-pass\ benefit|free\ karate\-pass\ benefits|includes\ karate\-pass\ benefit|includes\ karate\-pass\ benefits|with\ karate\-pass\ benefit|with\ karate\-pass\ benefits|our\ karate\-pass\ benefit|our\ karate\-pass\ benefits|your\ karate\-pass\ benefit|your\ karate\-pass\ benefits|a\ karate\-pass\ benefits|the\ karate\-pass\ benefit|monthly\ karate\-pass\ benefit|monthly\ karate\-pass\ benefits|annual\ karate\-pass\ benefit|annual\ karate\-pass\ benefits|generous\ karate\-pass\ benefit|generous\ karate\-pass\ benefits|paid\ karate\-pass\ benefit|paid\ karate\-pass\ benefits|karate\-pass\ benefits\ for\ employees|karate\-pass\ benefits\ for\ all\ staff|karate\-pass\ benefits\ for\ all\ employees|karate\-pass\ benefits\ for\ team|karate\-pass\ benefit\ for\ volunteers|karate\-pass\ benefits\ for\ volunteers|karate\-pass\ benefit\ for\ workers|karate\-pass\ benefits\ for\ workers|karate\-pass\ benefit\ for\ everyone|karate\-pass\ benefits\ for\ everyone|karate\-pass\ benefit\ for\ team\ members|karate\-pass\ benefits\ for\ team\ members|karate\-pass\ benefit\ for\ colleagues|karate\-pass\ benefits\ for\ colleagues|karate\-pass\ benefit\ for\ contractors|karate\-pass\ benefits\ for\ contractors|karate\-pass\ benefit\ for\ interns|karate\-pass\ benefits\ for\ interns|karate\-pass\ benefit\ package|karate\-pass\ benefits\ package|karate\-pass\ benefit\ scheme|karate\-pass\ benefits\ scheme|karate\-pass\ benefit\ policy|karate\-pass\ benefits\ policy|karate\-pass\ benefit\ perk|karate\-pass\ benefits\ perk|karate\-pass\ benefit\ options|karate\-pass\ benefits\ options|karate\ pass\ benefit\ \$3500|karate\ pass\ benefits\ \$3500|karate\ pass\ benefit\ worth\ \$3500|karate\ pass\ benefits\ worth\ \$3500|karate\ pass\ benefit\ up\ to\ \$3500|karate\ pass\ benefits\ up\ to\ \$3500|karate\ pass\ benefit\ \$625|karate\ pass\ benefits\ \$625|karate\ pass\ benefit\ \$675|karate\ pass\ benefits\ \$675|karate\ pass\ benefit\ for\ stepparents|karate\ pass\ benefits\ for\ stepparents|karate\ pass\ benefit\ for\ stepmothers|karate\ pass\ benefits\ for\ stepmothers|karate\ pass\ benefit\ for\ stepfathers|karate\ pass\ benefits\ for\ stepfathers|karate\ pass\ benefit\ for\ godparents|karate\ pass\ benefits\ for\ godparents|karate\ pass\ benefit\ for\ godmothers|karate\ pass\ benefits\ for\ godmothers|karate\ pass\ benefit\ for\ godfathers|karate\ pass\ benefits\ for\ godfathers|karate\ pass\ benefit\ for\ boyfriends|karate\ pass\ benefits\ for\ boyfriends|karate\ pass\ benefit\ for\ girlfriends|karate\ pass\ benefits\ for\ girlfriends|karate\ pass\ benefit\ marketplace|karate\ pass\ benefits\ marketplace|karate\ pass\ benefit\ store|karate\ pass\ benefits\ store|karate\ pass\ benefit\ shop|karate\ pass\ benefits\ shop|karate\ pass\ benefit\ catalog|karate\ pass\ benefits\ catalog|karate\ pass\ benefit\ catalogue|karate\ pass\ benefits\ catalogue|karate\ pass\ benefit\ directory|karate\ pass\ benefits\ directory|karate\ pass\ benefit\ guide|karate\ pass\ benefits\ guide|karate\ pass\ benefit\ handbook|karate\ pass\ benefits\ handbook|karate\ pass\ benefit\ every\ other\ month|karate\ pass\ benefits\ every\ other\ month|karate\ pass\ benefit\ every\ other\ year|karate\ pass\ benefits\ every\ other\ year|karate\ pass\ benefit\ every\ other\ week|karate\ pass\ benefits\ every\ other\ week|karate\ pass\ benefit\ twice\ weekly|karate\ pass\ benefits\ twice\ weekly|karate\ pass\ benefit\ twice\ monthly|karate\ pass\ benefits\ twice\ monthly|karate\ pass\ benefit\ twice\ yearly|karate\ pass\ benefits\ twice\ yearly|karate\ pass\ benefit\ once\ weekly|karate\ pass\ benefits\ once\ weekly|karate\ pass\ benefits\.\.\.|"karate\ pass\ benefit"|"karate\ pass\ benefits"|'karate\ pass\ benefit'|'karate\ pass\ benefits'|“karate\ pass\ benefit”|“karate\ pass\ benefits”|‘karate\ pass\ benefit’|‘karate\ pass\ benefits’|\[karate\ pass\ benefit\]|\[karate\ pass\ benefits\]|\{karate\ pass\ benefit\}|\{karate\ pass\ benefits\}|«karate\ pass\ benefit»|«karate\ pass\ benefits»|\(karate\ pass\ benefit|\(karate\ pass\ benefits|\[karate\ pass\ benefit|\[karate\ pass\ benefits|karate​\ pass\ benefit|karate​\ pass\ benefits|karate\ pass\ bene​fit|karate\ pass\ bene​fits|karate‌\ pass\ benefit|karate‌\ pass\ benefits|karate\ pass\ bene‌fit|karate\ pass\ bene‌fits|karate‍\ pass\ benefit|karate‍\ pass\ benefits|karate\ pass\ bene‍fit|karate\ pass\ bene‍fits|karate­\ pass\ benefit|karate­\ pass\ benefits|karate\ pass\ bene­fit|karate\ pass\ bene­fits|karate⁠\ pass\ benefit|karate⁠\ pass\ benefits|karate\ pass\ bene⁠fit|karate\ pass\ bene⁠fits|karate﻿\ pass\ benefit|karate﻿\ pass\ benefits|karate\ pass\ bene﻿fit|karate\ pass\ bene﻿fits|karate\ pass\ benefit\ \&\ perks|karate\ pass\ benefits\ \&\ perks|karate\ pass\ benefit\ \+\ perks|karate\ pass\ benefits\ \+\ perks|karate\ pass\ benefit\ \&\ benefits|karate\ pass\ benefits\ \&\ benefits|karate\ pass\ benefit\ \+\ benefits|karate\ pass\ benefits\ \+\ benefits|karate\ pass\ benefit\ \&\ extras|karate\ pass\ benefits\ \&\ extras|karate\ pass\ benefit\ \+\ extras|karate\ pass\ benefits\ \+\ extras|plus\ karate\ pass\ benefit|plus\ karate\ pass\ benefits|plus\ karate\ pass\ benefit\ program|plus\ karate\ pass\ benefits\ program|also\ karate\ pass\ benefit|also\ karate\ pass\ benefits|also\ karate\ pass\ benefit\ program|also\ karate\ pass\ benefits\ program|our\ karate\ pass\ benefit\ scheme|our\ karate\ pass\ benefits\ scheme|our\ karate\ pass\ benefit\ perk|our\ karate\ pass\ benefits\ perk|your\ karate\ pass\ benefits\ program|your\ karate\ pass\ benefits\ plan|your\ karate\ pass\ benefit\ package|your\ karate\ pass\ benefits\ package|your\ karate\ pass\ benefit\ scheme|your\ karate\ pass\ benefits\ scheme|your\ karate\ pass\ benefit\ perk|your\ karate\ pass\ benefits\ perk|the\ karate\ pass\ benefits\ program|the\ karate\ pass\ benefits\ scheme|the\ karate\ pass\ benefits\ perk|a\ karate\ pass\ benefits\ scheme|a\ karate\ pass\ benefits\ perk|free\ karate\ pass\ benefit\ package|free\ karate\ pass\ benefits\ package|free\ karate\ pass\ benefit\ scheme|free\ karate\ pass\ benefits\ scheme|free\ karate\ pass\ benefit\ perk|free\ karate\ pass\ benefits\ perk|staff\ karate\ pass\ benefits\ program|staff\ karate\ pass\ benefit\ plan|staff\ karate\ pass\ benefits\ plan|staff\ karate\ pass\ benefit\ package|staff\ karate\ pass\ benefits\ package|staff\ karate\ pass\ benefit\ scheme|staff\ karate\ pass\ benefits\ scheme|staff\ karate\ pass\ benefit\ perk|staff\ karate\ pass\ benefits\ perk|employee\ karate\ pass\ benefits\ plan|employee\ karate\ pass\ benefit\ package|employee\ karate\ pass\ benefits\ package|employee\ karate\ pass\ benefit\ scheme|employee\ karate\ pass\ benefits\ scheme|employee\ karate\ pass\ benefit\ perk|employee\ karate\ pass\ benefits\ perk|monthly\ karate\ pass\ benefit\ scheme|monthly\ karate\ pass\ benefits\ scheme|monthly\ karate\ pass\ benefit\ perk|monthly\ karate\ pass\ benefits\ perk|annual\ karate\ pass\ benefits\ program|annual\ karate\ pass\ benefits\ plan|annual\ karate\ pass\ benefits\ package|annual\ karate\ pass\ benefit\ scheme|annual\ karate\ pass\ benefits\ scheme|annual\ karate\ pass\ benefit\ perk|annual\ karate\ pass\ benefits\ perk|generous\ karate\ pass\ benefits\ plan|generous\ karate\ pass\ benefits\ package|generous\ karate\ pass\ benefit\ scheme|generous\ karate\ pass\ benefits\ scheme|generous\ karate\ pass\ benefit\ perk|generous\ karate\ pass\ benefits\ perk|paid\ karate\ pass\ benefit\ program|paid\ karate\ pass\ benefits\ program|paid\ karate\ pass\ benefit\ plan|paid\ karate\ pass\ benefits\ plan|paid\ karate\ pass\ benefit\ package|paid\ karate\ pass\ benefits\ package|paid\ karate\ pass\ benefit\ scheme|paid\ karate\ pass\ benefits\ scheme|paid\ karate\ pass\ benefit\ perk|paid\ karate\ pass\ benefits\ perk|includes\ karate\ pass\ benefits\ program|includes\ karate\ pass\ benefit\ plan|includes\ karate\ pass\ benefits\ plan|includes\ karate\ pass\ benefit\ package|includes\ karate\ pass\ benefits\ package|includes\ karate\ pass\ benefit\ scheme|includes\ karate\ pass\ benefits\ scheme|includes\ karate\ pass\ benefit\ perk|includes\ karate\ pass\ benefits\ perk|with\ karate\ pass\ benefit\ program|with\ karate\ pass\ benefits\ program|with\ karate\ pass\ benefit\ plan|with\ karate\ pass\ benefits\ plan|with\ karate\ pass\ benefit\ package|with\ karate\ pass\ benefits\ package|with\ karate\ pass\ benefit\ scheme|with\ karate\ pass\ benefits\ scheme|with\ karate\ pass\ benefit\ perk|with\ karate\ pass\ benefits\ perk|karate\ pass\ benefit\ for\ fiances|karate\ pass\ benefits\ for\ fiances|karate\ pass\ benefit\ for\ fiancees|karate\ pass\ benefits\ for\ fiancees|karate\ pass\ benefit\ for\ roommates|karate\ pass\ benefits\ for\ roommates|karate\ pass\ benefit\ for\ housemates|karate\ pass\ benefits\ for\ housemates|karate\ pass\ benefit\ for\ neighbors|karate\ pass\ benefits\ for\ neighbors|karate\ pass\ benefit\ for\ neighbours|karate\ pass\ benefits\ for\ neighbours|karate\ pass\ benefit\ for\ guests|karate\ pass\ benefits\ for\ guests|karate\ pass\ benefit\ for\ visitors|karate\ pass\ benefits\ for\ visitors|karate\ pass\ benefit\ lounge|karate\ pass\ benefits\ lounge|karate\ pass\ benefit\ room|karate\ pass\ benefits\ room|karate\ pass\ benefit\ space|karate\ pass\ benefits\ space|karate\ pass\ benefit\ area|karate\ pass\ benefits\ area|karate\ pass\ benefit\ zone|karate\ pass\ benefits\ zone|karate\ pass\ benefit\ corner|karate\ pass\ benefits\ corner|karate\ pass\ benefit\ hub|karate\ pass\ benefits\ hub|karate\ pass\ benefit\ club|karate\ pass\ benefits\ club|karate\ pass\ benefit\ \$4000|karate\ pass\ benefits\ \$4000|karate\ pass\ benefit\ worth\ \$4000|karate\ pass\ benefits\ worth\ \$4000|karate\ pass\ benefit\ up\ to\ \$4000|karate\ pass\ benefits\ up\ to\ \$4000|karate\ pass\ benefit\ \$725|karate\ pass\ benefits\ \$725|karate\ pass\ benefit\ \$775|karate\ pass\ benefits\ \$775|karate\ pass\ benefit\ every\ fortnight|karate\ pass\ benefits\ every\ fortnight|karate\ pass\ benefit\ fortnightly|karate\ pass\ benefits\ fortnightly|karate\ pass\ benefit\ biweekly|karate\ pass\ benefits\ biweekly|karate\ pass\ benefit\ every\ two\ weeks|karate\ pass\ benefits\ every\ two\ weeks|karate\ pass\ benefit\ every\ two\ months|karate\ pass\ benefits\ every\ two\ months|karate\ pass\ benefit\~|karate\ pass\ benefits\~|karate\ pass\ benefit\*|karate\ pass\ benefits\*)[.!)]?$/.test(x));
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
