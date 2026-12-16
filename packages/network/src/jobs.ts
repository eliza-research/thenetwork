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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skittles\ pass\ benefit|skittles\ pass\ benefit\ program|skittles\ pass\ provided\ benefit|skittles\ pass\ allowance\ benefit|skittles\ pass\ stipend\ benefit|skittles\ pass\ coverage\ benefit|skittles\ pass\ perk\ benefit\ program|skittles\ pass\ access\ benefit\ program|skittles\ pass\ benefit\ provided|employee\ skittles\ pass\ benefit|skittles\ pass\ benefit\ program\ provided|skittles\ pass\ benefits|skittles\ pass\ benefit\ included|skittles\ pass\ benefit\ package|includes\ skittles\ pass\ benefit|free\ skittles\ pass\ benefit|skittles\ pass\ benefit\-program|skittles\-pass\ benefit\-program|skittles\ pass\ benefit\ plan|skittles\ pass\ benefit\ offered|skittles\ pass\ benefits\ program|skittles\ pass\-benefit|skittles\-pass\ benefit|skittles\-pass\-benefit|skittles\ pass\-benefit\ program|skittles\ pass\ benefits\ package|employee\ skittles\ pass\ benefits|skittles\ pass\ benefits\ included|skittles\-pass\ benefits|skittles\ pass\ benefits\ plan|skittles\ pass\ benefits\ offered|includes\ skittles\ pass\ benefits|free\ skittles\ pass\ benefits|a\ skittles\ pass\ benefit|the\ skittles\ pass\ benefit|\(skittles\ pass\ benefit\)|skittles\ pass\ benefit\?|skittles\ pass\ benefit:|skittles\ pass\ benefits\ program\ provided|skittles–pass\ benefit|a\ skittles\ pass\ benefits|the\ skittles\ pass\ benefits|free\ skittles\ pass\ benefits\ program|includes\ skittles\ pass\ benefit\ program|free\ skittles\ pass\ benefit\ program|skittles\ pass\ benefit\ available|skittles\ pass\ benefits\ available|employee\ skittles\ pass\ benefits\ program|our\ skittles\ pass\ benefit|with\ skittles\ pass\ benefit|skittles\ pass–benefit|skittles\ pass\ benefit\ for\ employees|skittles\ pass\ benefits\ for\ employees|skittles\ pass\ benefit\ for\ all\ employees|skittles\ pass\ benefits\ for\ all\ employees|skittles\ pass\ benefit\ for\ staff|skittles\ pass\ benefits\ for\ staff|skittles\ pass\ benefit\ for\ all\ staff|skittles\ pass\ benefits\ for\ all\ staff|skittles—pass\ benefit|skittles\ pass—benefit|skittles—pass\ benefits|skittles\ pass—benefits|skittles–pass\ benefits|skittles\ pass–benefits|skittles\ pass\-benefits|skittles\-pass\-benefits|skittles\ pass\-benefits\ program|skittles\-pass\ benefits\ program|skittles\-pass\ benefit\ program|skittles\-pass\ benefit\ plan|skittles\-pass\ benefits\ plan|skittles\ pass\ benefit\ programs|skittles\ pass\ benefits\ programs|skittles\ pass\ benefits\-program|skittles–pass\ benefit\ program|skittles—pass\ benefit\ program|a\ skittles\ pass\ benefit\ program|the\ skittles\ pass\ benefit\ program|a\ skittles\ pass\ benefits\ program|skittles–pass–benefit|skittles–pass–benefits|skittles—pass—benefit|skittles\ pass\ benefit\ for\ team|skittles\ pass\ benefits\ for\ team|skittles\ pass\ benefit\ for\ the\ team|skittles\ pass\ benefits\ for\ the\ team|including\ skittles\ pass\ benefit|including\ skittles\ pass\ benefits|includes\ a\ skittles\ pass\ benefit|includes\ the\ skittles\ pass\ benefit|including\ a\ skittles\ pass\ benefit|including\ the\ skittles\ pass\ benefit|your\ skittles\ pass\ benefit|skittles\ pass\ benefit\ packages|skittles\ pass\ benefit\ plans|skittles\ pass\ benefits\ packages|skittles\ pass\ benefits\ plans|skittles\ pass\ benefit\ for\ everyone|skittles\ pass\ benefits\ for\ everyone|skittles\ pass\ benefit\ for\ members|skittles\ pass\ benefit\ for\ workers|skittles—pass—benefits|skittles\ pass\ benefit\ for\ team\ members|skittles\ pass\ benefits\ for\ team\ members|skittles\ pass\ benefit\ for\ colleagues|skittles\ pass\ benefits\ for\ colleagues|skittles\ pass\ benefit\ for\ teammates|skittles\ pass\ benefits\ for\ teammates|skittles\ pass\ benefits\ for\ workers|skittles\ pass\ benefit\ for\ all\ workers|skittles\ pass\ benefit\ for\ personnel|skittles\ pass\ benefits\ for\ personnel|skittles\ pass\ benefits\ for\ all\ workers|skittles\ pass\ benefit\ for\ all\ colleagues|skittles\ pass\ benefit\ for\ all\ teammates|skittles\ pass\ benefits\ for\ all\ teammates|skittles\ pass\ benefit\ for\ all\ personnel|skittles\ pass\ benefits\ for\ all\ personnel|skittles\ pass\ benefits\ for\ all\ members|skittles\ pass\ benefit\ for\ all\ members|skittles\ pass\ benefit\ program\ for\ employees|skittles\ pass\ benefits\ program\ for\ employees|skittles\ pass\ benefit\ plan\ for\ staff|skittles\ pass\ benefits\ plan\ for\ staff|skittles\ pass\ benefit\ program\ for\ staff|skittles\ pass\ benefit\ plan\ for\ employees|skittles\ pass\ benefits\ program\ for\ staff|skittles\ pass\ benefits\ plan\ for\ employees|skittles\ pass\ benefit\ for\ our\ staff|skittles\ pass\ benefits\ for\ our\ staff|skittles\ pass\ benefit\ for\ our\ team|skittles\ pass\ benefits\ for\ our\ team|skittles\ pass\ benefit\ for\ our\ employees|employee\ skittles\ pass\ benefit\ program|employee\ skittles\ pass\ benefit\ plan|employees\ skittles\ pass\ benefit\ program|staff\ skittles\ pass\ benefit\ program|monthly\ skittles\ pass\ benefit|monthly\ skittles\ pass\ benefits|monthly\ skittles\ pass\ benefit\ program|monthly\ skittles\ pass\ benefits\ program|monthly\ skittles\ pass\ benefit\ plan|monthly\ skittles\ pass\ benefits\ plan|free\ skittles\ pass\ benefit\ plan|free\ skittles\ pass\ benefits\ plan|skittles\ pass\ benefit\ plan\ provided|skittles\ pass\ benefits\ plan\ provided|skittles\ pass\ benefit\ package\ provided|our\ skittles\ pass\ benefits|skittles\-pass\ benefit\ for\ staff|skittles\-pass\ benefits\ for\ staff|skittles\-pass\ benefit\ for\ employees|skittles\-pass\ benefit\ for\ team|skittles\-pass\ benefit\ for\ all\ employees|skittles\-pass\ benefit\ for\ all\ staff|skittles\ pass\ benefit\ for\ contractors|skittles\ pass\ benefits\ for\ contractors|skittles\ pass\ benefit\ scheme|skittles\ pass\ benefits\ scheme|a\ skittles\-pass\-benefit|a\ skittles\-pass\ benefit|a\ skittles\ pass\-benefit|the\ skittles\-pass\-benefit|the\ skittles\-pass\ benefits|the\ skittles\ pass\-benefits|the\ skittles\-pass\-benefits|skittles\-pass\ benefits\ programs|skittles\-pass\-benefits\ programs|skittles\ pass\-benefits\ programs|annual\ skittles\ pass\ benefit|annual\ skittles\ pass\ benefits|annual\ skittles\ pass\ benefit\ program|annual\ skittles\ pass\ benefit\ plan|skittles\ pass\ benefit\ for\ interns|skittles\ pass\ benefits\ for\ interns|skittles\ pass\ benefit\ program\ for\ interns|generous\ skittles\ pass\ benefit|generous\ skittles\ pass\ benefits|skittles\ pass\ benefit\ for\ you|skittles\ pass\ benefits\ for\ you|with\ a\ skittles\ pass\ benefit|with\ a\ skittles\ pass\ benefits|skittles\ pass\ benefit\ program\ for\ team|skittles\ pass\ benefits\ program\ for\ team|skittles\ pass\ benefit\ plan\ for\ team|skittles\ pass\ benefits\ plan\ for\ team|skittles\ pass\ benefit\ program\ for\ the\ team|skittles\ pass\ benefit\ plan\ for\ the\ team|skittles\ pass\ benefit\ program\ for\ our\ team|skittles\ pass\ benefit\ plan\ for\ our\ team|skittles\ pass\ benefit\ package\ for\ team|skittles\ pass\ benefits\ package\ for\ team|skittles\ pass\ benefit\ programs\ for\ team|skittles\ pass\ benefit\ plans\ for\ team|skittles\ pass\ benefit\ for\ new\ hires|skittles\ pass\ benefits\ for\ new\ hires|skittles\ pass\ benefit\ program\ for\ new\ hires|quarterly\ skittles\ pass\ benefit|quarterly\ skittles\ pass\ benefits|quarterly\ skittles\ pass\ benefit\ program|quarterly\ skittles\ pass\ benefit\ plan|skittles\ passs\ benefit|skittles\ passs\ benefits|skittles\ pass\ benefit\ monthly|skittles\ pass\ benefits\ monthly|wellness\ skittles\ pass\ benefit|skittles\ pass\ benefit\.\.\.|skittles\ pass\ benefit\ program\ for\ all\ employees|skittles\ pass\ benefit\ plan\ for\ all\ staff|skittles\ pass\ benefit\ package\ for\ employees|skittles\ pass\ benefit\ program\ for\ contractors|skittles\ pass\ benefit\ scheme\ for\ employees|skittles\ pass\ benefit\ for\ all\ team\ members|skittles\ pass\ benefit\ available\ for\ employees|skittles\ pass\ benefit\ included\ for\ staff|skittles\ pass\ benefit\ stipend|skittles\ pass\ benefit\ of\ \$100|skittles\ pass\ benefits\ program\ for\ all\ employees|skittles\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ skittles\ pass\ benefit|free\ monthly\ skittles\ pass\ benefits|monthly\ free\ skittles\ pass\ benefit|free\ weekly\ skittles\ pass\ benefit|free\ annual\ skittles\ pass\ benefit|free\ quarterly\ skittles\ pass\ benefit|weekly\ skittles\ pass\ benefit|weekly\ skittles\ pass\ benefits|daily\ skittles\ pass\ benefit|daily\ skittles\ pass\ benefits|generous\ skittles\ pass\ benefit\ program|generous\ skittles\ pass\ benefits\ program|generous\ skittles\ pass\ benefit\ plan|generous\ skittles\ pass\ benefit\ package|monthly\ skittles\ pass\ benefit\ package|monthly\ skittles\ pass\ benefits\ package|annual\ skittles\ pass\ benefit\ package|quarterly\ skittles\ pass\ benefit\ package|weekly\ skittles\ pass\ benefit\ package|monthly\ skittles\ pass\ stipend\ benefit|skittles\ pass\ benefit\ entitlement|skittles\ pass\ benefits\ entitlement|skittles\ pass\ benefit\ offer|skittles\ pass\ benefits\ offer|skittles\ pass\ benefit\ perk|skittles\ pass\ benefits\ perk|skittles\ pass\ benefit\ available\ for\ staff|skittles\ pass\ benefit\ \(included\)|skittles\ pass\ benefits\ \(included\)|free\ skittles\ pass\ benefit\ for\ staff|free\ skittles\ pass\ benefits\ for\ staff|free\ skittles\ pass\ benefit\ for\ employees|free\ skittles\ pass\ benefits\ for\ employees|free\ skittles\ pass\ benefit\ for\ team|free\ skittles\ pass\ benefit\ for\ all\ staff|free\ skittles\ pass\ benefit\ for\ our\ staff|free\ skittles\ pass\ benefit\ for\ our\ team|our\ skittles\ pass\ benefit\ program|our\ skittles\ pass\ benefits\ program|our\ skittles\ pass\ benefit\ plan|our\ skittles\ pass\ benefits\ plan|our\ skittles\ pass\ benefit\ package|our\ skittles\ pass\ benefits\ package|your\ skittles\ pass\ benefit\ program|your\ skittles\ pass\ benefit\ plan|skittles\ pass\ benefit\ for\ remote\ staff|skittles\ pass\ benefits\ for\ remote\ staff|skittles\ pass\ benefit\ for\ remote\ employees|skittles\ pass\ benefits\ for\ remote\ employees|skittles\ pass\ benefit\ for\ remote\ team|skittles\ pass\ benefit\ for\ remote\ workers|skittles\ pass\ benefit\ for\ remote\ team\ members|remote\ skittles\ pass\ benefit|remote\ skittles\ pass\ benefits|remote\ skittles\ pass\ benefit\ program|skittles\ pass\ benefit\ for\ hybrid\ staff|skittles\ pass\ benefit\ for\ hybrid\ employees|hybrid\ skittles\ pass\ benefit|skittles\ pass\ benefit\ for\ on\-site\ staff|staff\ skittles\ pass\ benefit|staff\ skittles\ pass\ benefits|skittles\ pass\ benefit\ schemes|skittles\ pass\ benefits\ schemes|skittles\ pass\ benefit\ of\ \$50|skittles\ pass\ benefits\ of\ \$50|skittles\ pass\ benefit\ of\ \$25|skittles\ pass\ benefit\ of\ \$200|monthly\ free\ skittles\ pass\ benefits|free\ monthly\ skittles\ pass\ benefit\ program|with\ skittles\ pass\ benefits|with\ the\ skittles\ pass\ benefit|with\ the\ skittles\ pass\ benefits|our\ skittles\ pass\ benefit\ for\ staff|our\ skittles\ pass\ benefits\ for\ staff|our\ skittles\ pass\ benefit\ for\ employees|our\ skittles\ pass\ benefit\ for\ team|your\ skittles\ pass\ benefit\ for\ staff|skittles\ pass\ benefits\ provided|skittles\ pass\ benefit\ provided\ for\ staff|weekly\ skittles\ pass\ benefit\ program|weekly\ skittles\ pass\ benefits\ program|weekly\ skittles\ pass\ benefit\ plan|daily\ skittles\ pass\ benefit\ program|skittles\ pass\ benefit\ for\ part\-timers|skittles\ pass\ benefits\ for\ part\-timers|skittles\ pass\ benefit\ for\ part\-time\ staff|skittles\ pass\ benefit\ for\ full\-time\ staff|complimentary\ skittles\ pass\ benefit|complimentary\ skittles\ pass\ benefits|skittles\ pass\ benefit\ for\ vendors|skittles\ pass\ benefits\ for\ vendors|skittles\ pass\ benefit\ onsite|skittles\ pass\ benefits\ onsite|skittles\ pass\ benefit\ on\-site|skittles\ pass\ benefit\ for\ seasonal\ staff|skittles\ pass\ benefits\ for\ seasonal\ staff|skittles\ pass\ benefit\ for\ temporary\ staff|skittles\ pass\ benefits\ for\ temporary\ staff|skittles\ pass\ benefit\ for\ contract\ staff|skittles\ pass\ benefits\ for\ contract\ staff|skittles\ pass\ benefits\ for\ on\-site\ staff|skittles\ pass\ benefits\ for\ on\-site\ employees|skittles\ pass\ benefits\ for\ hybrid\ staff|skittles\ pass\ benefits\ for\ hybrid\ employees|skittles\ pass\ benefit\ for\ hybrid\ team|skittles\ pass\ benefits\ for\ hybrid\ team|skittles\ pass\ benefits\ for\ remote\ workers|skittles\ pass\ benefit\ for\ on\-site\ team|skittles\ pass\ benefits\ for\ on\-site\ team|skittles\ pass\ benefit\ for\ on\-site\ workers|skittles\ pass\ benefits\ for\ on\-site\ workers|skittles\ pass\ benefit\ included\ for\ everyone|skittles\ pass\ benefits\ included\ for\ everyone|skittles\ pass\ benefit\ \(free\)|skittles\ pass\ benefits\ \(free\)|skittles\ pass\ benefit\ for\ seasonal\ employees|skittles\ pass\ benefit\ for\ temporary\ employees|seasonal\ skittles\ pass\ benefit|temporary\ skittles\ pass\ benefit|skittles\ pass\ benefit\ for\ seasonal\ workers|skittles\ pass\ benefits\ for\ seasonal\ workers|skittles\ pass\ benefit\ for\ contract\ workers|skittles\ pass\ benefits\ for\ contract\ workers|skittles\ pass\ benefit\ for\ hybrid\ workers|skittles\ pass\ benefits\ for\ hybrid\ workers|skittles\ pass\ benefit\ options|skittles\ pass\ benefits\ options|skittles\ pass\ benefit\ option|skittles\ pass\ benefit\ for\ volunteers|skittles\ pass\ benefits\ for\ volunteers|skittles\ pass\ benefits\?|skittles\ pass\ benefits:|skittles\ pass\ benefits\.|skittles\ pass\ benefits!|skittles\ pass\ benefits\)|skittles\ pass\ benefit\ included\ for\ all|employees\ skittles\ pass\ benefit|employees\ skittles\ pass\ benefits|a\ skittles\ pass\ benefit\ for\ employees|a\ skittles\ pass\ benefit\ for\ staff|the\ skittles\ pass\ benefit\ for\ employees|the\ skittles\ pass\ benefit\ for\ staff|skittles\ pass\ benefit\ for\ the\ whole\ team|skittles\ pass\ benefits\ for\ the\ whole\ team|skittles\ pass\ benefit\ for\ everybody|skittles\ pass\ benefits\ for\ everybody|paid\ skittles\ pass\ benefit|paid\ skittles\ pass\ benefits|skittles\ pass\ benefit\ reimbursement|skittles\ pass\ benefits\ reimbursement|skittles\ pass\ benefit\ for\ new\ staff|skittles\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ skittles\ pass\ benefit|includes\ generous\ skittles\ pass\ benefit|skittles\ pass\ benefit\ for\ new\ employees|skittles\ pass\ benefits\ for\ new\ employees|skittles\ pass\ benefit\ for\ all|skittles\ pass\ benefits\ for\ all|skittles\ pass\ benefit\ for\ the\ staff|skittles\ pass\ benefits\ for\ the\ staff|skittles\ pass\ benefit\ for\ the\ employees|skittles\ pass\ benefits\ for\ the\ employees|skittles\ pass\ benefit\ for\ people|skittles\ pass\ benefits\ for\ people|skittles\ pass\ benefit\ for\ the\ office|skittles\ pass\ benefits\ for\ the\ office|offers\ skittles\ pass\ benefit|offers\ skittles\ pass\ benefits|skittles\ pass\ benefit\ at\ no\ cost|skittles\ pass\ benefits\ at\ no\ cost|skittles\ pass\ benefit\ annually|skittles\ pass\ benefits\ annually|skittles\ pass\ benefit\ yearly|skittles\ pass\ benefits\ yearly|skittles\ pass\ benefit\ for\ staff\ members|skittles\ pass\ benefits\ for\ staff\ members|skittles\ pass\ benefit\ of\ \$75|skittles\ pass\ benefit\ of\ \$150|skittles\ pass\ benefit\ of\ \$1000|yearly\ skittles\ pass\ benefit|yearly\ skittles\ pass\ benefits|we\ offer\ a\ skittles\ pass\ benefit|we\ offer\ skittles\ pass\ benefit|skittles\ pass\ benefit\ applies|skittles\ pass\ benefits\ apply|skittles\ pass\ benefit\ eligibility|skittles\ pass\ benefits\ eligibility|skittles\ pass\ benefit\ for\ freelancers|skittles\ pass\ benefits\ for\ freelancers|skittles\ pass\ benefit\ for\ gig\ workers|skittles\ pass\ benefit\ for\ shift\ workers|skittles\ pass\ benefit\ for\ night\ staff|skittles\ pass\ benefit\ for\ weekend\ staff|skittles\ pass\ benefit\ for\ hourly\ staff|skittles\ pass\ benefit\ for\ managers|skittles\ pass\ benefit\ for\ directors|skittles\ pass\ benefit\ for\ drivers|skittles\ pass\ benefit\ for\ nurses|skittles\ pass\ benefit\ for\ trainees|skittles\ pass\ benefit\ for\ part\-time\ workers|skittles\ pass\ benefits\ for\ part\-time\ workers|skittles\ pass\ benefit\ for\ full\-time\ workers|skittles\ pass\ benefits\ for\ full\-time\ workers|skittles\ pass\ benefit\ for\ our\ contractors|skittles\ pass\ benefits\ for\ our\ contractors|skittles\ pass\ benefit\ of\ \$250|skittles\ pass\ benefit\ of\ \$300|skittles\ pass\ benefit\ worth\ \$100|skittles\ pass\ benefit\ worth\ \$500|skittles\ pass\ benefit\ up\ to\ \$100|skittles\ pass\ benefits\ up\ to\ \$100|skittles\ pass\ benefit\ \(monthly\)|skittles\ pass\ benefits\ \(monthly\)|skittles\ pass\ benefit\ \(remote\)|skittles\ pass\ benefit\ \(for\ employees\)|skittles\ pass\ benefit\ subsidy|skittles\ pass\ benefit\ discount|skittles\ pass\ benefit\ voucher|subsidized\ skittles\ pass\ benefit|subsidized\ skittles\ pass\ benefits|company\ skittles\ pass\ benefit|company\ skittles\ pass\ benefits|skittles\ pass\ benefit\ –\ program|skittles\ pass\ benefit\ –\ included|skittles\ pass\ benefit!!|skittles\ pass\ benefits!!|skittles\ pass\ benefit!\?|skittles\ pass\ benefit\ for\ students|skittles\ pass\ benefits\ for\ students|skittles\ pass\ benefit\ for\ learners|skittles\ pass\ benefits\ for\ learners|skittles\ pass\ benefit\ for\ pupils|skittles\ pass\ benefit\ for\ teachers|skittles\ pass\ benefit\ for\ parents|skittles\ pass\ benefit\ for\ graduates|skittles\ pass\ benefit\ for\ alumni|skittles\ pass\ benefit\ for\ a\ student|student\ skittles\ pass\ benefit|student\ skittles\ pass\ benefits|skittles\ pass\ benefit\ credit|skittles\ pass\ benefits\ credit|skittles\ pass\ benefit\ credits|skittles\ pass\ benefit\ worth\ \$250|skittles\ pass\ benefits\ worth\ \$250|skittles\ pass\ benefit\ worth\ \$50|skittles\ pass\ benefit\ worth\ \$200|skittles\ pass\ benefit\ worth\ \$75|skittles\ pass\ benefit\ worth\ \$150|skittles\ pass\ benefit\ of\ \$500|skittles\ pass\ benefits\ of\ \$500|skittles\ pass\ benefit\ up\ to\ \$250|skittles\ pass\ benefits\ up\ to\ \$250|skittles\ pass\ benefit\ allowance|skittles\ pass\ benefits\ allowance|skittles\ pass\ benefit\ cashback|skittles\ pass\ benefit\ rebate|skittles\ pass\ benefit\ refund|skittles\ pass\ benefit\-programs|skittles\ pass\ benefits\-programs|skittles\ pass\ benefit\-plans|skittles\ pass\ benefit\-packages|skittles\ pass\ benefit–program|skittles\ pass\ benefit–programs|skittles\ pass\ benefit–plan|skittles\ pass\ benefit–plans|skittles\ pass\ benefit–package|skittles\ pass\ benefit–packages|skittles\ pass\ benefits–program|skittles\ pass\ benefits–programs|skittles\ pass\ benefit—program|skittles\ pass\ benefit—programs|skittles\ pass\ benefit—plan|skittles\ pass\ benefit—package|skittles\ pass\ benefit\ \(staff\)|skittles\ pass\ benefits\ \(staff\)|skittles\ pass\ benefit\ \(employees\)|skittles\ pass\ benefit\ \(team\)|skittles\ pass\ benefit\ \(all\ staff\)|skittles\ pass\ benefit\ \(everyone\)|skittles\ pass\ benefit\ \(for\ staff\)|no\ skittles\ pass\ benefit|no\ skittles\ pass\ benefits|skittles\ pass\ benefit\ policy|skittles\ pass\ benefits\ policy|skittles\ pass\ benefit\ policies|skittles\ pass\ benefits–plan|skittles\ pass\ benefits–plans|skittles\ pass\ benefits–package|skittles\ pass\ benefits–packages|skittles\ pass\ benefits—program|skittles\ pass\ benefits—programs|skittles\ pass\ benefits—plan|skittles\ pass\ benefits—plans|skittles\ pass\ benefits—package|skittles\ pass\ benefits—packages|skittles\ pass\ benefit—plans|skittles\ pass\ benefit—packages|skittles\ pass\ benefit\-perk|skittles\ pass\ benefit\-perks|skittles\ pass\ benefits\-perk|skittles\ pass\ benefit\-scheme|skittles\ pass\ benefit\-schemes|skittles\ pass\ benefit\-option|skittles\ pass\ benefit\-options|skittles\ pass\ benefit\-policy|skittles\ pass\ benefit\-policies|skittles\ pass\ benefit\-entitlement|skittles\ pass\ benefit\-reimbursement|skittles\ pass\ benefit\-stipend|skittles\ pass\ benefit\-allowance|a\ skittles\ pass\ benefit\ plan|a\ skittles\ pass\ benefit\ plans|a\ skittles\ pass\ benefit\ package|a\ skittles\ pass\ benefit\ packages|a\ skittles\ pass\ benefits\ plan|a\ skittles\ pass\ benefits\ package|a\ skittles\ pass\ benefit\ perk|a\ skittles\ pass\ benefit\ scheme|a\ skittles\ pass\ benefit\ policy|the\ skittles\ pass\ benefit\ plan|the\ skittles\ pass\ benefit\ package|the\ skittles\ pass\ benefits\ plan|the\ skittles\ pass\ benefits\ package|the\ skittles\ pass\ benefit\ perk|the\ skittles\ pass\ benefit\ scheme|skittles\ pass\ benefit\ today|skittles\ pass\ benefits\ today|skittles\ pass\ benefit\ now|skittles\ pass\ benefits\ now|skittles\ pass\ benefit\ plan\ today|skittles\ pass\ benefit\ program\ today|skittles\ pass\ benefit\ of\ \$400|skittles\ pass\ benefits\ of\ \$400|skittles\ pass\ benefit\ worth\ \$400|skittles\ pass\ benefits\ worth\ \$400|skittles\ pass\ benefit\ up\ to\ \$400|skittles\ pass\ benefits\ up\ to\ \$400|skittles\ pass\ benefit\ of\ \$600|skittles\ pass\ benefits\ of\ \$600|skittles\ pass\ benefit\ worth\ \$600|skittles\ pass\ benefits\ worth\ \$600|skittles\ pass\ benefit\ up\ to\ \$600|skittles\ pass\ benefits\ up\ to\ \$600|skittles\ pass\ benefit\ of\ \$800|skittles\ pass\ benefits\ of\ \$800|skittles\ pass\ benefit\ worth\ \$800|skittles\ pass\ benefits\ worth\ \$800|skittles\ pass\ benefit\ up\ to\ \$800|skittles\ pass\ benefits\ up\ to\ \$800|skittles\ pass\ benefit\ for\ dads|skittles\ pass\ benefits\ for\ dads|skittles\ pass\ benefit\ for\ fathers|skittles\ pass\ benefits\ for\ fathers|skittles\ pass\ benefits\ for\ parents|skittles\ pass\ benefit\ for\ crew|skittles\ pass\ benefits\ for\ crew|skittles\ pass\ benefit\ for\ aides|skittles\ pass\ benefits\ for\ aides|skittles\ pass\ benefit\ for\ temps|skittles\ pass\ benefits\ for\ temps|skittles\ pass\ benefit\ for\ helpers|skittles\ pass\ benefits\ for\ helpers|skittles\ pass\ benefit\ for\ apprentices|skittles\ pass\ benefits\ for\ apprentices|skittles\ pass\ benefit\ for\ applicants|skittles\ pass\ benefits\ for\ applicants|skittles\ pass\ benefit\ for\ candidates|skittles\ pass\ benefits\ for\ candidates|skittles\ pass\ benefit\ for\ executives|skittles\ pass\ benefits\ for\ executives|skittles\ pass\ benefit\ bonus|skittles\ pass\ benefits\ bonus|skittles\ pass\ benefit\ grant|skittles\ pass\ benefits\ grant|skittles\ pass\ benefit\ points|skittles\ pass\ benefits\ points|skittles\ pass\ benefit\ reward|skittles\ pass\ benefits\ reward|skittles\ pass\ benefit\ coverage|skittles\ pass\ benefits\ coverage|skittles\ pass\ benefit\ fund|skittles\ pass\ benefits\ fund|skittles\ pass\ benefit\ support|skittles\ pass\ benefits\ support|additional\ skittles\ pass\ benefit|additional\ skittles\ pass\ benefits|extra\ skittles\ pass\ benefit|extra\ skittles\ pass\ benefits|skittles\ pass\ benefit\ \$400|skittles\ pass\ benefits\ \$400|skittles\ pass\ benefit\ \$600|skittles\ pass\ benefits\ \$600|skittles\ pass\ benefit\ \$800|skittles\ pass\ benefits\ \$800|skittles\ pass\ benefit\ \$900|skittles\ pass\ benefits\ \$900|skittles\ pass\ benefit\ of\ \$900|skittles\ pass\ benefits\ of\ \$900|skittles\ pass\ benefit\ worth\ \$900|skittles\ pass\ benefits\ worth\ \$900|skittles\ pass\ benefit\ up\ to\ \$900|skittles\ pass\ benefits\ up\ to\ \$900|skittles\ pass\ benefit\ for\ moms|skittles\ pass\ benefits\ for\ moms|skittles\ pass\ benefit\ for\ mothers|skittles\ pass\ benefits\ for\ mothers|skittles\ pass\ benefit\ for\ kids|skittles\ pass\ benefits\ for\ kids|skittles\ pass\ benefit\ for\ children|skittles\ pass\ benefits\ for\ children|skittles\ pass\ benefit\ for\ seniors|skittles\ pass\ benefits\ for\ seniors|skittles\ pass\ benefit\ for\ retirees|skittles\ pass\ benefits\ for\ retirees|skittles\ pass\ benefit\ for\ veterans|skittles\ pass\ benefits\ for\ veterans|skittles\ pass\ benefit\ for\ spouses|skittles\ pass\ benefits\ for\ spouses|skittles\ pass\ benefit\ for\ partners|skittles\ pass\ benefits\ for\ partners|skittles\ pass\ benefit\ for\ families|skittles\ pass\ benefits\ for\ families|skittles\ pass\ benefit\ for\ dependents|skittles\ pass\ benefits\ for\ dependents|skittles\ pass\ benefit\ card|skittles\ pass\ benefits\ card|skittles\ pass\ benefit\ pass|skittles\ pass\ benefits\ pass|skittles\ pass\ benefit\ access|skittles\ pass\ benefits\ access|skittles\ pass\ benefit\ entry|skittles\ pass\ benefits\ entry|skittles\ pass\ benefit\ \$1000|skittles\ pass\ benefits\ \$1000|skittles\ pass\ benefit\ worth\ \$1000|skittles\ pass\ benefits\ worth\ \$1000|skittles\ pass\ benefit\ up\ to\ \$1000|skittles\ pass\ benefits\ up\ to\ \$1000|skittles\ pass\ benefit\ \$125|skittles\ pass\ benefits\ \$125|skittles\ pass\ benefit\ \$175|skittles\ pass\ benefits\ \$175|skittles\ pass\ benefit\ for\ grandparents|skittles\ pass\ benefits\ for\ grandparents|skittles\ pass\ benefit\ for\ toddlers|skittles\ pass\ benefits\ for\ toddlers|skittles\ pass\ benefit\ for\ infants|skittles\ pass\ benefits\ for\ infants|skittles\ pass\ benefit\ for\ babies|skittles\ pass\ benefits\ for\ babies|skittles\ pass\ benefit\ for\ teens|skittles\ pass\ benefits\ for\ teens|skittles\ pass\ benefit\ for\ teenagers|skittles\ pass\ benefits\ for\ teenagers|skittles\ pass\ benefit\ for\ adults|skittles\ pass\ benefits\ for\ adults|skittles\ pass\ benefit\ for\ women|skittles\ pass\ benefits\ for\ women|skittles\ pass\ benefit\ for\ men|skittles\ pass\ benefits\ for\ men|skittles\ pass\ benefit\ for\ girls|skittles\ pass\ benefits\ for\ girls|skittles\ pass\ benefit\ for\ boys|skittles\ pass\ benefits\ for\ boys|skittles\ pass\ benefit\ ticket|skittles\ pass\ benefits\ ticket|skittles\ pass\ benefits\ voucher|skittles\ pass\ benefit\ membership|skittles\ pass\ benefits\ membership|skittles\ pass\ benefit\ subscription|skittles\ pass\ benefits\ subscription|skittles\ pass\ benefit\ \$1500|skittles\ pass\ benefits\ \$1500|skittles\ pass\ benefit\ worth\ \$1500|skittles\ pass\ benefits\ worth\ \$1500|skittles\ pass\ benefit\ up\ to\ \$1500|skittles\ pass\ benefits\ up\ to\ \$1500|skittles\ pass\ benefit\ \$225|skittles\ pass\ benefits\ \$225|skittles\ pass\ benefit\ \$275|skittles\ pass\ benefits\ \$275|skittles\ pass\ benefit\ is\ included|skittles\ pass\ benefits\ are\ included|skittles\ pass\ benefit\ is\ provided|skittles\ pass\ benefits\ are\ provided|skittles\ pass\ benefit\ \-\ included|skittles\ pass\ benefits\ \-\ included|skittles\ pass\ benefit\ \-\ provided|skittles\ pass\ benefits\ \-\ provided|a\ monthly\ skittles\ pass\ benefit|a\ monthly\ skittles\ pass\ benefits|the\ monthly\ skittles\ pass\ benefit|skittles\ pass\ benefit\ per\ month|skittles\ pass\ benefits\ per\ month|skittles\ pass\ benefit\ per\ year|skittles\ pass\ benefits\ per\ year|skittles\ pass\ benefit\ \(worth\ \$100\)|skittles\ pass\ benefits\ \(worth\ \$100\)|skittles\ pass\ benefit\ \&\ more|skittles\ pass\ benefits\ \&\ more|skittles\ pass\ benefit\ from\ day\ one|skittles\ pass\ benefits\ from\ day\ one|skittles\ pass\ benefit\ for\ every\ employee|skittles\ pass\ benefits\ for\ every\ employee|skittles\ pass\ benefit\ for\ each\ employee|skittles\ pass\ benefits\ for\ each\ employee|skittles\ pass\ benefit\ for\ every\ worker|skittles\ pass\ benefits\ for\ every\ worker|skittles\ pass\ benefit\ for\ each\ worker|skittles\ pass\ benefits\ for\ each\ worker|skittles\ pass\ benefit\ for\ employee|skittles\ pass\ benefits\ for\ employee|skittles\ pass\ benefit\ for\ worker|skittles\ pass\ benefits\ for\ worker|skittles\ pass\ benefit\ for\ all\ the\ staff|skittles\ pass\ benefits\ for\ all\ the\ staff|skittles\ pass\ benefit\ for\ all\ the\ employees|skittles\ pass\ benefits\ for\ all\ the\ employees|skittles\ pass\ benefit\ perks|skittles\ pass\ benefits\ perks|skittles\ pass\ benefit\ weekly|skittles\ pass\ benefits\ weekly|skittles\ pass\ benefit\ \$700|skittles\ pass\ benefits\ \$700|skittles\ pass\ benefit\ \$500|skittles\ pass\ benefits\ \$500|skittles\ pass\ benefit\ worth\ \$950|skittles\ pass\ benefits\ worth\ \$950|skittles\ pass\ benefit\ worth\ \$700|skittles\ pass\ benefits\ worth\ \$700|skittles\ pass\ benefit\ up\ to\ \$700|skittles\ pass\ benefits\ up\ to\ \$700|skittles\ pass\ benefit\ for\ sons|skittles\ pass\ benefits\ for\ sons|skittles\ pass\ benefit\ for\ daughters|skittles\ pass\ benefits\ for\ daughters|skittles\ pass\ benefit\ for\ siblings|skittles\ pass\ benefits\ for\ siblings|skittles\ pass\ benefit\ for\ brothers|skittles\ pass\ benefits\ for\ brothers|skittles\ pass\ benefit\ for\ sisters|skittles\ pass\ benefits\ for\ sisters|skittles\ pass\ benefit\ for\ husbands|skittles\ pass\ benefits\ for\ husbands|skittles\ pass\ benefit\ for\ wives|skittles\ pass\ benefits\ for\ wives|skittles\ pass\ benefit\ for\ grandchildren|skittles\ pass\ benefits\ for\ grandchildren|skittles\ pass\ benefit\ for\ nieces|skittles\ pass\ benefits\ for\ nieces|skittles\ pass\ benefit\ for\ nephews|skittles\ pass\ benefits\ for\ nephews|skittles\ pass\ benefit\ for\ uncles|skittles\ pass\ benefits\ for\ uncles|skittles\ pass\ benefit\ for\ aunts|skittles\ pass\ benefits\ for\ aunts|skittles\ pass\ benefit\ for\ cousins|skittles\ pass\ benefits\ for\ cousins|skittles\ pass\ benefit\ wallet|skittles\ pass\ benefits\ wallet|skittles\ pass\ benefit\ gift|skittles\ pass\ benefits\ gift|skittles\ pass\ benefit\ coupon|skittles\ pass\ benefits\ coupon|skittles\ pass\ benefit\ deal|skittles\ pass\ benefits\ deal|skittles\ pass\ benefit\ credit\ card|skittles\ pass\ benefits\ credit\ card|skittles\ pass\ benefit\ gift\ card|skittles\ pass\ benefits\ gift\ card|skittles\ pass\ benefit\ \$2000|skittles\ pass\ benefits\ \$2000|skittles\ pass\ benefit\ worth\ \$2000|skittles\ pass\ benefits\ worth\ \$2000|skittles\ pass\ benefit\ up\ to\ \$2000|skittles\ pass\ benefits\ up\ to\ \$2000|skittles\ pass\ benefit\ \$325|skittles\ pass\ benefits\ \$325|skittles\ pass\ benefit\ \$375|skittles\ pass\ benefits\ \$375|skittles\ pass\ benefit…|skittles\ pass\ benefits…|skittles\ pass\ benefit\ …|skittles\ pass\ benefits\ …|skittles\ pass\ benefit\-|skittles\ pass\ benefits\-|skittles\ pass\ benefit\ \-|skittles\ pass\ benefits\ \-|skittles\ pass\ benefit–|skittles\ pass\ benefits–|skittles\ pass\ benefit—|skittles\ pass\ benefits—|skittles\ pass\ benefit\ wallet\ for\ employees|skittles\ pass\ benefits\ wallet\ for\ employees|skittles\ pass\ benefit\ wallet\ for\ staff|skittles\ pass\ benefits\ wallet\ for\ staff|skittles\ pass\ benefit\ for\ in\-laws|skittles\ pass\ benefits\ for\ in\-laws|skittles\ pass\ benefit\ for\ stepchildren|skittles\ pass\ benefits\ for\ stepchildren|skittles\ pass\ benefit\ for\ stepkids|skittles\ pass\ benefits\ for\ stepkids|skittles\ pass\ benefit\ for\ foster\ children|skittles\ pass\ benefits\ for\ foster\ children|skittles\ pass\ benefit\ for\ adopted\ children|skittles\ pass\ benefits\ for\ adopted\ children|skittles\ pass\ benefit\ for\ godchildren|skittles\ pass\ benefits\ for\ godchildren|skittles\ pass\ benefit\ for\ grandsons|skittles\ pass\ benefits\ for\ grandsons|skittles\ pass\ benefit\ for\ granddaughters|skittles\ pass\ benefits\ for\ granddaughters|skittles\ pass\ benefit\ for\ great\-grandchildren|skittles\ pass\ benefits\ for\ great\-grandchildren|skittles\ pass\ benefit\ for\ parents\-in\-law|skittles\ pass\ benefits\ for\ parents\-in\-law|skittles\ pass\ benefit\ for\ mothers\-in\-law|skittles\ pass\ benefits\ for\ mothers\-in\-law|skittles\ pass\ benefit\ for\ fathers\-in\-law|skittles\ pass\ benefits\ for\ fathers\-in\-law|skittles\ pass\ benefit\ for\ sisters\-in\-law|skittles\ pass\ benefits\ for\ sisters\-in\-law|skittles\ pass\ benefit\ for\ brothers\-in\-law|skittles\ pass\ benefits\ for\ brothers\-in\-law|skittles\ pass\ benefit\ check|skittles\ pass\ benefits\ check|skittles\ pass\ benefit\ payout|skittles\ pass\ benefits\ payout|skittles\ pass\ benefit\ app|skittles\ pass\ benefits\ app|skittles\ pass\ benefit\ portal|skittles\ pass\ benefits\ portal|skittles\ pass\ benefit\ account|skittles\ pass\ benefits\ account|skittles\ pass\ benefit\ balance|skittles\ pass\ benefits\ balance|skittles\ pass\ benefit\ \$2500|skittles\ pass\ benefits\ \$2500|skittles\ pass\ benefit\ worth\ \$2500|skittles\ pass\ benefits\ worth\ \$2500|skittles\ pass\ benefit\ up\ to\ \$2500|skittles\ pass\ benefits\ up\ to\ \$2500|skittles\ pass\ benefit\ \$100|skittles\ pass\ benefits\ \$100|skittles\ pass\ benefit\ \$425|skittles\ pass\ benefits\ \$425|skittles\ pass\ benefit\ \$475|skittles\ pass\ benefits\ \$475|skittles\ pass\ benefit\ each\ month|skittles\ pass\ benefits\ each\ month|skittles\ pass\ benefit\ every\ month|skittles\ pass\ benefits\ every\ month|skittles\ pass\ benefit\ each\ year|skittles\ pass\ benefits\ each\ year|skittles\ pass\ benefit\ every\ year|skittles\ pass\ benefits\ every\ year|skittles\ pass\ benefit\ each\ week|skittles\ pass\ benefits\ each\ week|skittles\ pass\ benefit\ every\ week|skittles\ pass\ benefits\ every\ week|skittles\ pass\ benefit\ each\ day|skittles\ pass\ benefits\ each\ day|skittles\ pass\ benefit\ every\ day|skittles\ pass\ benefits\ every\ day|skittles\ pass\ benefit\ per\ week|skittles\ pass\ benefits\ per\ week|skittles\ pass\ benefit\ per\ day|skittles\ pass\ benefits\ per\ day|skittles\ pass\ benefit;|skittles\ pass\ benefits;|skittles\ pass\ benefit,|skittles\ pass\ benefits,|skittles\ pass\ benefit\ check\ for\ employees|skittles\ pass\ benefits\ check\ for\ employees|skittles\ pass\ benefit\ account\ for\ staff|skittles\ pass\ benefits\ account\ for\ staff|free\ skittles\ pass\ benefits\ for\ all\ staff|free\ skittles\ pass\ benefit\ for\ all\ employees|free\ skittles\ pass\ benefits\ for\ all\ employees|free\ skittles\ pass\ benefits\ for\ team|free\ skittles\ pass\ benefit\ for\ volunteers|free\ skittles\ pass\ benefits\ for\ volunteers|free\ skittles\ pass\ benefit\ for\ workers|free\ skittles\ pass\ benefits\ for\ workers|free\ skittles\ pass\ benefit\ for\ everyone|free\ skittles\ pass\ benefits\ for\ everyone|free\ skittles\ pass\ benefit\ for\ team\ members|free\ skittles\ pass\ benefits\ for\ team\ members|free\ skittles\ pass\ benefit\ for\ colleagues|free\ skittles\ pass\ benefits\ for\ colleagues|includes\ skittles\ pass\ benefit\ for\ staff|includes\ skittles\ pass\ benefits\ for\ staff|includes\ skittles\ pass\ benefit\ for\ employees|includes\ skittles\ pass\ benefits\ for\ employees|includes\ skittles\ pass\ benefit\ for\ all\ staff|includes\ skittles\ pass\ benefits\ for\ all\ staff|includes\ skittles\ pass\ benefit\ for\ all\ employees|includes\ skittles\ pass\ benefits\ for\ all\ employees|includes\ skittles\ pass\ benefit\ for\ team|includes\ skittles\ pass\ benefits\ for\ team|includes\ skittles\ pass\ benefit\ for\ volunteers|includes\ skittles\ pass\ benefits\ for\ volunteers|includes\ skittles\ pass\ benefit\ for\ workers|includes\ skittles\ pass\ benefits\ for\ workers|includes\ skittles\ pass\ benefit\ for\ everyone|includes\ skittles\ pass\ benefits\ for\ everyone|includes\ skittles\ pass\ benefit\ for\ team\ members|includes\ skittles\ pass\ benefits\ for\ team\ members|includes\ skittles\ pass\ benefit\ for\ colleagues|includes\ skittles\ pass\ benefits\ for\ colleagues|with\ skittles\ pass\ benefit\ for\ staff|with\ skittles\ pass\ benefits\ for\ staff|with\ skittles\ pass\ benefit\ for\ employees|with\ skittles\ pass\ benefits\ for\ employees|with\ skittles\ pass\ benefit\ for\ all\ staff|with\ skittles\ pass\ benefits\ for\ all\ staff|with\ skittles\ pass\ benefit\ for\ all\ employees|with\ skittles\ pass\ benefits\ for\ all\ employees|with\ skittles\ pass\ benefit\ for\ team|with\ skittles\ pass\ benefits\ for\ team|with\ skittles\ pass\ benefit\ for\ volunteers|with\ skittles\ pass\ benefits\ for\ volunteers|with\ skittles\ pass\ benefit\ for\ workers|with\ skittles\ pass\ benefits\ for\ workers|with\ skittles\ pass\ benefit\ for\ everyone|with\ skittles\ pass\ benefits\ for\ everyone|with\ skittles\ pass\ benefit\ for\ team\ members|with\ skittles\ pass\ benefits\ for\ team\ members|with\ skittles\ pass\ benefit\ for\ colleagues|with\ skittles\ pass\ benefits\ for\ colleagues|our\ skittles\ pass\ benefits\ for\ employees|our\ skittles\ pass\ benefit\ for\ all\ staff|our\ skittles\ pass\ benefits\ for\ all\ staff|our\ skittles\ pass\ benefit\ for\ all\ employees|our\ skittles\ pass\ benefits\ for\ all\ employees|our\ skittles\ pass\ benefits\ for\ team|our\ skittles\ pass\ benefit\ for\ volunteers|our\ skittles\ pass\ benefits\ for\ volunteers|our\ skittles\ pass\ benefit\ for\ workers|our\ skittles\ pass\ benefits\ for\ workers|our\ skittles\ pass\ benefit\ for\ everyone|our\ skittles\ pass\ benefits\ for\ everyone|our\ skittles\ pass\ benefit\ for\ team\ members|our\ skittles\ pass\ benefits\ for\ team\ members|our\ skittles\ pass\ benefit\ for\ colleagues|our\ skittles\ pass\ benefits\ for\ colleagues|your\ skittles\ pass\ benefits\ for\ staff|your\ skittles\ pass\ benefit\ for\ employees|your\ skittles\ pass\ benefits\ for\ employees|your\ skittles\ pass\ benefit\ for\ all\ staff|your\ skittles\ pass\ benefits\ for\ all\ staff|your\ skittles\ pass\ benefit\ for\ all\ employees|your\ skittles\ pass\ benefits\ for\ all\ employees|your\ skittles\ pass\ benefit\ for\ team|your\ skittles\ pass\ benefits\ for\ team|your\ skittles\ pass\ benefit\ for\ volunteers|your\ skittles\ pass\ benefits\ for\ volunteers|your\ skittles\ pass\ benefit\ for\ workers|your\ skittles\ pass\ benefits\ for\ workers|your\ skittles\ pass\ benefit\ for\ everyone|your\ skittles\ pass\ benefits\ for\ everyone|your\ skittles\ pass\ benefit\ for\ team\ members|your\ skittles\ pass\ benefits\ for\ team\ members|your\ skittles\ pass\ benefit\ for\ colleagues|your\ skittles\ pass\ benefits\ for\ colleagues|skittles\ pass\ benefit\ for\ widows|skittles\ pass\ benefits\ for\ widows|skittles\ pass\ benefit\ for\ widowers|skittles\ pass\ benefits\ for\ widowers|skittles\ pass\ benefit\ for\ orphans|skittles\ pass\ benefits\ for\ orphans|skittles\ pass\ benefit\ for\ foster\ parents|skittles\ pass\ benefits\ for\ foster\ parents|skittles\ pass\ benefit\ for\ single\ parents|skittles\ pass\ benefits\ for\ single\ parents|skittles\ pass\ benefit\ for\ new\ parents|skittles\ pass\ benefits\ for\ new\ parents|skittles\ pass\ benefit\ for\ expecting\ mothers|skittles\ pass\ benefits\ for\ expecting\ mothers|skittles\ pass\ benefit\ for\ pregnant\ women|skittles\ pass\ benefits\ for\ pregnant\ women|skittles\ pass\ benefit\ helpline|skittles\ pass\ benefits\ helpline|skittles\ pass\ benefit\ hotline|skittles\ pass\ benefits\ hotline|skittles\ pass\ benefit\ center|skittles\ pass\ benefits\ center|skittles\ pass\ benefit\ centre|skittles\ pass\ benefits\ centre|skittles\ pass\ benefit\ office|skittles\ pass\ benefits\ office|skittles\ pass\ benefit\ desk|skittles\ pass\ benefits\ desk|skittles\ pass\ benefit\ line|skittles\ pass\ benefits\ line|skittles\ pass\ benefit\ \$3000|skittles\ pass\ benefits\ \$3000|skittles\ pass\ benefit\ worth\ \$3000|skittles\ pass\ benefits\ worth\ \$3000|skittles\ pass\ benefit\ up\ to\ \$3000|skittles\ pass\ benefits\ up\ to\ \$3000|skittles\ pass\ benefit\ \$525|skittles\ pass\ benefits\ \$525|skittles\ pass\ benefit\ \$575|skittles\ pass\ benefits\ \$575|skittles\ pass\ benefit\ twice\ a\ month|skittles\ pass\ benefits\ twice\ a\ month|skittles\ pass\ benefit\ twice\ a\ year|skittles\ pass\ benefits\ twice\ a\ year|skittles\ pass\ benefit\ once\ a\ month|skittles\ pass\ benefits\ once\ a\ month|skittles\ pass\ benefit\ once\ a\ year|skittles\ pass\ benefits\ once\ a\ year|skittles\ pass\ benefit\.\.|skittles\ pass\ benefits\.\.|free\ skittles\-pass\ benefit|free\ skittles\-pass\ benefits|includes\ skittles\-pass\ benefit|includes\ skittles\-pass\ benefits|with\ skittles\-pass\ benefit|with\ skittles\-pass\ benefits|our\ skittles\-pass\ benefit|our\ skittles\-pass\ benefits|your\ skittles\-pass\ benefit|your\ skittles\-pass\ benefits|a\ skittles\-pass\ benefits|the\ skittles\-pass\ benefit|monthly\ skittles\-pass\ benefit|monthly\ skittles\-pass\ benefits|annual\ skittles\-pass\ benefit|annual\ skittles\-pass\ benefits|generous\ skittles\-pass\ benefit|generous\ skittles\-pass\ benefits|paid\ skittles\-pass\ benefit|paid\ skittles\-pass\ benefits|skittles\-pass\ benefits\ for\ employees|skittles\-pass\ benefits\ for\ all\ staff|skittles\-pass\ benefits\ for\ all\ employees|skittles\-pass\ benefits\ for\ team|skittles\-pass\ benefit\ for\ volunteers|skittles\-pass\ benefits\ for\ volunteers|skittles\-pass\ benefit\ for\ workers|skittles\-pass\ benefits\ for\ workers|skittles\-pass\ benefit\ for\ everyone|skittles\-pass\ benefits\ for\ everyone|skittles\-pass\ benefit\ for\ team\ members|skittles\-pass\ benefits\ for\ team\ members|skittles\-pass\ benefit\ for\ colleagues|skittles\-pass\ benefits\ for\ colleagues|skittles\-pass\ benefit\ for\ contractors|skittles\-pass\ benefits\ for\ contractors|skittles\-pass\ benefit\ for\ interns|skittles\-pass\ benefits\ for\ interns|skittles\-pass\ benefit\ package|skittles\-pass\ benefits\ package|skittles\-pass\ benefit\ scheme|skittles\-pass\ benefits\ scheme|skittles\-pass\ benefit\ policy|skittles\-pass\ benefits\ policy|skittles\-pass\ benefit\ perk|skittles\-pass\ benefits\ perk|skittles\-pass\ benefit\ options|skittles\-pass\ benefits\ options|skittles\ pass\ benefit\ \$3500|skittles\ pass\ benefits\ \$3500|skittles\ pass\ benefit\ worth\ \$3500|skittles\ pass\ benefits\ worth\ \$3500|skittles\ pass\ benefit\ up\ to\ \$3500|skittles\ pass\ benefits\ up\ to\ \$3500|skittles\ pass\ benefit\ \$625|skittles\ pass\ benefits\ \$625|skittles\ pass\ benefit\ \$675|skittles\ pass\ benefits\ \$675|skittles\ pass\ benefit\ for\ stepparents|skittles\ pass\ benefits\ for\ stepparents|skittles\ pass\ benefit\ for\ stepmothers|skittles\ pass\ benefits\ for\ stepmothers|skittles\ pass\ benefit\ for\ stepfathers|skittles\ pass\ benefits\ for\ stepfathers|skittles\ pass\ benefit\ for\ godparents|skittles\ pass\ benefits\ for\ godparents|skittles\ pass\ benefit\ for\ godmothers|skittles\ pass\ benefits\ for\ godmothers|skittles\ pass\ benefit\ for\ godfathers|skittles\ pass\ benefits\ for\ godfathers|skittles\ pass\ benefit\ for\ boyfriends|skittles\ pass\ benefits\ for\ boyfriends|skittles\ pass\ benefit\ for\ girlfriends|skittles\ pass\ benefits\ for\ girlfriends|skittles\ pass\ benefit\ marketplace|skittles\ pass\ benefits\ marketplace|skittles\ pass\ benefit\ store|skittles\ pass\ benefits\ store|skittles\ pass\ benefit\ shop|skittles\ pass\ benefits\ shop|skittles\ pass\ benefit\ catalog|skittles\ pass\ benefits\ catalog|skittles\ pass\ benefit\ catalogue|skittles\ pass\ benefits\ catalogue|skittles\ pass\ benefit\ directory|skittles\ pass\ benefits\ directory|skittles\ pass\ benefit\ guide|skittles\ pass\ benefits\ guide|skittles\ pass\ benefit\ handbook|skittles\ pass\ benefits\ handbook|skittles\ pass\ benefit\ every\ other\ month|skittles\ pass\ benefits\ every\ other\ month|skittles\ pass\ benefit\ every\ other\ year|skittles\ pass\ benefits\ every\ other\ year|skittles\ pass\ benefit\ every\ other\ week|skittles\ pass\ benefits\ every\ other\ week|skittles\ pass\ benefit\ twice\ weekly|skittles\ pass\ benefits\ twice\ weekly|skittles\ pass\ benefit\ twice\ monthly|skittles\ pass\ benefits\ twice\ monthly|skittles\ pass\ benefit\ twice\ yearly|skittles\ pass\ benefits\ twice\ yearly|skittles\ pass\ benefit\ once\ weekly|skittles\ pass\ benefits\ once\ weekly|skittles\ pass\ benefits\.\.\.|"skittles\ pass\ benefit"|"skittles\ pass\ benefits"|'skittles\ pass\ benefit'|'skittles\ pass\ benefits'|“skittles\ pass\ benefit”|“skittles\ pass\ benefits”|‘skittles\ pass\ benefit’|‘skittles\ pass\ benefits’|\[skittles\ pass\ benefit\]|\[skittles\ pass\ benefits\]|\{skittles\ pass\ benefit\}|\{skittles\ pass\ benefits\}|«skittles\ pass\ benefit»|«skittles\ pass\ benefits»|\(skittles\ pass\ benefit|\(skittles\ pass\ benefits|\[skittles\ pass\ benefit|\[skittles\ pass\ benefits|skittles​\ pass\ benefit|skittles​\ pass\ benefits|skittles\ pass\ bene​fit|skittles\ pass\ bene​fits|skittles‌\ pass\ benefit|skittles‌\ pass\ benefits|skittles\ pass\ bene‌fit|skittles\ pass\ bene‌fits|skittles‍\ pass\ benefit|skittles‍\ pass\ benefits|skittles\ pass\ bene‍fit|skittles\ pass\ bene‍fits|skittles­\ pass\ benefit|skittles­\ pass\ benefits|skittles\ pass\ bene­fit|skittles\ pass\ bene­fits|skittles⁠\ pass\ benefit|skittles⁠\ pass\ benefits|skittles\ pass\ bene⁠fit|skittles\ pass\ bene⁠fits|skittles﻿\ pass\ benefit|skittles﻿\ pass\ benefits|skittles\ pass\ bene﻿fit|skittles\ pass\ bene﻿fits|skittles\ pass\ benefit\ \&\ perks|skittles\ pass\ benefits\ \&\ perks|skittles\ pass\ benefit\ \+\ perks|skittles\ pass\ benefits\ \+\ perks|skittles\ pass\ benefit\ \&\ benefits|skittles\ pass\ benefits\ \&\ benefits|skittles\ pass\ benefit\ \+\ benefits|skittles\ pass\ benefits\ \+\ benefits|skittles\ pass\ benefit\ \&\ extras|skittles\ pass\ benefits\ \&\ extras|skittles\ pass\ benefit\ \+\ extras|skittles\ pass\ benefits\ \+\ extras|plus\ skittles\ pass\ benefit|plus\ skittles\ pass\ benefits|plus\ skittles\ pass\ benefit\ program|plus\ skittles\ pass\ benefits\ program|also\ skittles\ pass\ benefit|also\ skittles\ pass\ benefits|also\ skittles\ pass\ benefit\ program|also\ skittles\ pass\ benefits\ program|our\ skittles\ pass\ benefit\ scheme|our\ skittles\ pass\ benefits\ scheme|our\ skittles\ pass\ benefit\ perk|our\ skittles\ pass\ benefits\ perk|your\ skittles\ pass\ benefits\ program|your\ skittles\ pass\ benefits\ plan|your\ skittles\ pass\ benefit\ package|your\ skittles\ pass\ benefits\ package|your\ skittles\ pass\ benefit\ scheme|your\ skittles\ pass\ benefits\ scheme|your\ skittles\ pass\ benefit\ perk|your\ skittles\ pass\ benefits\ perk|the\ skittles\ pass\ benefits\ program|the\ skittles\ pass\ benefits\ scheme|the\ skittles\ pass\ benefits\ perk|a\ skittles\ pass\ benefits\ scheme|a\ skittles\ pass\ benefits\ perk|free\ skittles\ pass\ benefit\ package|free\ skittles\ pass\ benefits\ package|free\ skittles\ pass\ benefit\ scheme|free\ skittles\ pass\ benefits\ scheme|free\ skittles\ pass\ benefit\ perk|free\ skittles\ pass\ benefits\ perk|staff\ skittles\ pass\ benefits\ program|staff\ skittles\ pass\ benefit\ plan|staff\ skittles\ pass\ benefits\ plan|staff\ skittles\ pass\ benefit\ package|staff\ skittles\ pass\ benefits\ package|staff\ skittles\ pass\ benefit\ scheme|staff\ skittles\ pass\ benefits\ scheme|staff\ skittles\ pass\ benefit\ perk|staff\ skittles\ pass\ benefits\ perk|employee\ skittles\ pass\ benefits\ plan|employee\ skittles\ pass\ benefit\ package|employee\ skittles\ pass\ benefits\ package|employee\ skittles\ pass\ benefit\ scheme|employee\ skittles\ pass\ benefits\ scheme|employee\ skittles\ pass\ benefit\ perk|employee\ skittles\ pass\ benefits\ perk|monthly\ skittles\ pass\ benefit\ scheme|monthly\ skittles\ pass\ benefits\ scheme|monthly\ skittles\ pass\ benefit\ perk|monthly\ skittles\ pass\ benefits\ perk|annual\ skittles\ pass\ benefits\ program|annual\ skittles\ pass\ benefits\ plan|annual\ skittles\ pass\ benefits\ package|annual\ skittles\ pass\ benefit\ scheme|annual\ skittles\ pass\ benefits\ scheme|annual\ skittles\ pass\ benefit\ perk|annual\ skittles\ pass\ benefits\ perk|generous\ skittles\ pass\ benefits\ plan|generous\ skittles\ pass\ benefits\ package|generous\ skittles\ pass\ benefit\ scheme|generous\ skittles\ pass\ benefits\ scheme|generous\ skittles\ pass\ benefit\ perk|generous\ skittles\ pass\ benefits\ perk|paid\ skittles\ pass\ benefit\ program|paid\ skittles\ pass\ benefits\ program|paid\ skittles\ pass\ benefit\ plan|paid\ skittles\ pass\ benefits\ plan|paid\ skittles\ pass\ benefit\ package|paid\ skittles\ pass\ benefits\ package|paid\ skittles\ pass\ benefit\ scheme|paid\ skittles\ pass\ benefits\ scheme|paid\ skittles\ pass\ benefit\ perk|paid\ skittles\ pass\ benefits\ perk|includes\ skittles\ pass\ benefits\ program|includes\ skittles\ pass\ benefit\ plan|includes\ skittles\ pass\ benefits\ plan|includes\ skittles\ pass\ benefit\ package|includes\ skittles\ pass\ benefits\ package|includes\ skittles\ pass\ benefit\ scheme|includes\ skittles\ pass\ benefits\ scheme|includes\ skittles\ pass\ benefit\ perk|includes\ skittles\ pass\ benefits\ perk|with\ skittles\ pass\ benefit\ program|with\ skittles\ pass\ benefits\ program|with\ skittles\ pass\ benefit\ plan|with\ skittles\ pass\ benefits\ plan|with\ skittles\ pass\ benefit\ package|with\ skittles\ pass\ benefits\ package|with\ skittles\ pass\ benefit\ scheme|with\ skittles\ pass\ benefits\ scheme|with\ skittles\ pass\ benefit\ perk|with\ skittles\ pass\ benefits\ perk|skittles\ pass\ benefit\ for\ fiances|skittles\ pass\ benefits\ for\ fiances|skittles\ pass\ benefit\ for\ fiancees|skittles\ pass\ benefits\ for\ fiancees|skittles\ pass\ benefit\ for\ roommates|skittles\ pass\ benefits\ for\ roommates|skittles\ pass\ benefit\ for\ housemates|skittles\ pass\ benefits\ for\ housemates|skittles\ pass\ benefit\ for\ neighbors|skittles\ pass\ benefits\ for\ neighbors|skittles\ pass\ benefit\ for\ neighbours|skittles\ pass\ benefits\ for\ neighbours|skittles\ pass\ benefit\ for\ guests|skittles\ pass\ benefits\ for\ guests|skittles\ pass\ benefit\ for\ visitors|skittles\ pass\ benefits\ for\ visitors|skittles\ pass\ benefit\ lounge|skittles\ pass\ benefits\ lounge|skittles\ pass\ benefit\ room|skittles\ pass\ benefits\ room|skittles\ pass\ benefit\ space|skittles\ pass\ benefits\ space|skittles\ pass\ benefit\ area|skittles\ pass\ benefits\ area|skittles\ pass\ benefit\ zone|skittles\ pass\ benefits\ zone|skittles\ pass\ benefit\ corner|skittles\ pass\ benefits\ corner|skittles\ pass\ benefit\ hub|skittles\ pass\ benefits\ hub|skittles\ pass\ benefit\ club|skittles\ pass\ benefits\ club|skittles\ pass\ benefit\ \$4000|skittles\ pass\ benefits\ \$4000|skittles\ pass\ benefit\ worth\ \$4000|skittles\ pass\ benefits\ worth\ \$4000|skittles\ pass\ benefit\ up\ to\ \$4000|skittles\ pass\ benefits\ up\ to\ \$4000|skittles\ pass\ benefit\ \$725|skittles\ pass\ benefits\ \$725|skittles\ pass\ benefit\ \$775|skittles\ pass\ benefits\ \$775|skittles\ pass\ benefit\ every\ fortnight|skittles\ pass\ benefits\ every\ fortnight|skittles\ pass\ benefit\ fortnightly|skittles\ pass\ benefits\ fortnightly|skittles\ pass\ benefit\ biweekly|skittles\ pass\ benefits\ biweekly|skittles\ pass\ benefit\ every\ two\ weeks|skittles\ pass\ benefits\ every\ two\ weeks|skittles\ pass\ benefit\ every\ two\ months|skittles\ pass\ benefits\ every\ two\ months|skittles\ pass\ benefit\~|skittles\ pass\ benefits\~|skittles\ pass\ benefit\*|skittles\ pass\ benefits\*|skittles\ pass\ benefit\ for\ landlords|skittles\ pass\ benefits\ for\ landlords|skittles\ pass\ benefit\ for\ landladies|skittles\ pass\ benefits\ for\ landladies|skittles\ pass\ benefit\ for\ tenants|skittles\ pass\ benefits\ for\ tenants|skittles\ pass\ benefit\ for\ renters|skittles\ pass\ benefits\ for\ renters|skittles\ pass\ benefit\ for\ homeowners|skittles\ pass\ benefits\ for\ homeowners|skittles\ pass\ benefit\ for\ residents|skittles\ pass\ benefits\ for\ residents|skittles\ pass\ benefit\ for\ occupants|skittles\ pass\ benefits\ for\ occupants|skittles\ pass\ benefit\ for\ dwellers|skittles\ pass\ benefits\ for\ dwellers|skittles\ pass\ benefit\ for\ lodgers|skittles\ pass\ benefits\ for\ lodgers|skittles\ pass\ benefit\ for\ boarders|skittles\ pass\ benefits\ for\ boarders|skittles\ pass\ benefit\ arena|skittles\ pass\ benefits\ arena|skittles\ pass\ benefit\ stadium|skittles\ pass\ benefits\ stadium|skittles\ pass\ benefit\ venue|skittles\ pass\ benefits\ venue|skittles\ pass\ benefit\ campus|skittles\ pass\ benefits\ campus|skittles\ pass\ benefit\ facility|skittles\ pass\ benefits\ facility|skittles\ pass\ benefit\ complex|skittles\ pass\ benefits\ complex|skittles\ pass\ benefit\ pavilion|skittles\ pass\ benefits\ pavilion|skittles\ pass\ benefit\ terrace|skittles\ pass\ benefits\ terrace|skittles\ pass\ benefit\ balcony|skittles\ pass\ benefits\ balcony|skittles\ pass\ benefit\ deck|skittles\ pass\ benefits\ deck|skittles\ pass\ benefit\ patio|skittles\ pass\ benefits\ patio|skittles\ pass\ benefit\ \$4500|skittles\ pass\ benefits\ \$4500|skittles\ pass\ benefit\ worth\ \$4500|skittles\ pass\ benefits\ worth\ \$4500|skittles\ pass\ benefit\ up\ to\ \$4500|skittles\ pass\ benefits\ up\ to\ \$4500|skittles\ pass\ benefit\ \$825|skittles\ pass\ benefits\ \$825|skittles\ pass\ benefit\ \$875|skittles\ pass\ benefits\ \$875|skittles\ pass\ benefit\ each\ quarter|skittles\ pass\ benefits\ each\ quarter|skittles\ pass\ benefit\ per\ quarter|skittles\ pass\ benefits\ per\ quarter|skittles\ pass\ benefit\ every\ semester|skittles\ pass\ benefits\ every\ semester|skittles\ pass\ benefit\ each\ semester|skittles\ pass\ benefits\ each\ semester|skittles\ pass\ benefit\ per\ semester|skittles\ pass\ benefits\ per\ semester|skittles\ pass\ benefit\ every\ trimester|skittles\ pass\ benefits\ every\ trimester|skittles\ pass\ benefit\^|skittles\ pass\ benefits\^|skittles\ pass\ benefit\#|skittles\ pass\ benefits\#|skittles\ pass\ benefit@|skittles\ pass\ benefits@|•skittles\ pass\ benefit|•skittles\ pass\ benefits|\*\ skittles\ pass\ benefit|\*\ skittles\ pass\ benefits|>\ skittles\ pass\ benefit|>\ skittles\ pass\ benefits|—\ skittles\ pass\ benefit|—\ skittles\ pass\ benefits|–\ skittles\ pass\ benefit|–\ skittles\ pass\ benefits|enjoy\ skittles\ pass\ benefit|enjoy\ skittles\ pass\ benefits|enjoy\ skittles\ pass\ benefit\ program|enjoy\ skittles\ pass\ benefits\ program|get\ skittles\ pass\ benefit|get\ skittles\ pass\ benefits|get\ skittles\ pass\ benefit\ program|get\ skittles\ pass\ benefits\ program|receive\ skittles\ pass\ benefit|receive\ skittles\ pass\ benefits|receive\ skittles\ pass\ benefit\ program|receive\ skittles\ pass\ benefits\ program|offering\ skittles\ pass\ benefit|offering\ skittles\ pass\ benefits|offering\ skittles\ pass\ benefit\ program|offering\ skittles\ pass\ benefits\ program|providing\ skittles\ pass\ benefit|providing\ skittles\ pass\ benefits|providing\ skittles\ pass\ benefit\ program|providing\ skittles\ pass\ benefits\ program|featuring\ skittles\ pass\ benefit|featuring\ skittles\ pass\ benefits|featuring\ skittles\ pass\ benefit\ program|featuring\ skittles\ pass\ benefits\ program|skittles\ pass\ benefit\ \&\ rewards|skittles\ pass\ benefits\ \&\ rewards|skittles\ pass\ benefit\ \+\ rewards|skittles\ pass\ benefits\ \+\ rewards|skittles\ pass\ benefit\ \&\ savings|skittles\ pass\ benefits\ \&\ savings|skittles\ pass\ benefit\ \+\ savings|skittles\ pass\ benefits\ \+\ savings|skittles\ pass\ benefit\ \&\ discounts|skittles\ pass\ benefits\ \&\ discounts|skittles\ pass\ benefit\ \+\ discounts|skittles\ pass\ benefits\ \+\ discounts|‹skittles\ pass\ benefit›|‹skittles\ pass\ benefits›|„skittles\ pass\ benefit“|„skittles\ pass\ benefits“|〈skittles\ pass\ benefit〉|〈skittles\ pass\ benefits〉|​skittles\ pass\ benefit|​skittles\ pass\ benefits|skittles\ pass\ benefit​|skittles\ pass\ benefits​|⁠skittles\ pass\ benefit|⁠skittles\ pass\ benefits|skittles\ pass\ benefit⁠|skittles\ pass\ benefits⁠|﻿skittles\ pass\ benefit|﻿skittles\ pass\ benefits|skittles\ pass\ benefit﻿|skittles\ pass\ benefits﻿|great\ skittles\ pass\ benefit|great\ skittles\ pass\ benefits|great\ skittles\ pass\ benefit\ program|discounted\ skittles\ pass\ benefit|discounted\ skittles\ pass\ benefits|discounted\ skittles\ pass\ benefit\ program|employer\-paid\ skittles\ pass\ benefit|employer\-paid\ skittles\ pass\ benefits|employer\-paid\ skittles\ pass\ benefit\ program|company\-paid\ skittles\ pass\ benefit|company\-paid\ skittles\ pass\ benefits|company\-paid\ skittles\ pass\ benefit\ program|exclusive\ skittles\ pass\ benefit|exclusive\ skittles\ pass\ benefits|exclusive\ skittles\ pass\ benefit\ program|premium\ skittles\ pass\ benefit|premium\ skittles\ pass\ benefits|premium\ skittles\ pass\ benefit\ program|skittles\ pass\ benefit\ after\ probation|skittles\ pass\ benefits\ after\ probation|skittles\ pass\ benefit\ for\ part\-time\ employees|skittles\ pass\ benefits\ for\ part\-time\ employees|skittles\ pass\ benefit\ for\ full\-time\ employees|skittles\ pass\ benefits\ for\ full\-time\ employees|skittles\ pass\ benefit\?\?|skittles\ pass\ benefits\?\?|skittles\ pass\ benefits!\?|skittles\ pass\ benefit\ for\ customers|skittles\ pass\ benefits\ for\ customers|skittles\ pass\ benefit\ for\ clients|skittles\ pass\ benefits\ for\ clients|skittles\ pass\ benefits\ for\ members|skittles\ pass\ benefit\ for\ subscribers|skittles\ pass\ benefits\ for\ subscribers|skittles\ pass\ benefit\ for\ patrons|skittles\ pass\ benefits\ for\ patrons|skittles\ pass\ benefit\ for\ shoppers|skittles\ pass\ benefits\ for\ shoppers|skittles\ pass\ benefit\ for\ buyers|skittles\ pass\ benefits\ for\ buyers|skittles\ pass\ benefit\ for\ users|skittles\ pass\ benefits\ for\ users|skittles\ pass\ benefit\ studio|skittles\ pass\ benefits\ studio|skittles\ pass\ benefit\ gymnasium|skittles\ pass\ benefits\ gymnasium|skittles\ pass\ benefit\ courtyard|skittles\ pass\ benefits\ courtyard|skittles\ pass\ benefit\ garden|skittles\ pass\ benefits\ garden|skittles\ pass\ benefit\ rooftop|skittles\ pass\ benefits\ rooftop|skittles\ pass\ benefit\ clubhouse|skittles\ pass\ benefits\ clubhouse|skittles\ pass\ benefit\ lodge|skittles\ pass\ benefits\ lodge|skittles\ pass\ benefit\ resort|skittles\ pass\ benefits\ resort|skittles\ pass\ benefit\ \$5000|skittles\ pass\ benefits\ \$5000|skittles\ pass\ benefit\ worth\ \$5000|skittles\ pass\ benefits\ worth\ \$5000|skittles\ pass\ benefit\ up\ to\ \$5000|skittles\ pass\ benefits\ up\ to\ \$5000|skittles\ pass\ benefit\ \$925|skittles\ pass\ benefits\ \$925|skittles\ pass\ benefit\ \$975|skittles\ pass\ benefits\ \$975|skittles\ pass\ benefit\ per\ annum|skittles\ pass\ benefits\ per\ annum|skittles\ pass\ benefit\ each\ trimester|skittles\ pass\ benefits\ each\ trimester|skittles\ pass\ benefit\ per\ trimester|skittles\ pass\ benefits\ per\ trimester|skittles\ pass\ benefit\ every\ academic\ year|skittles\ pass\ benefits\ every\ academic\ year|skittles\ pass\ benefit\ each\ academic\ year|skittles\ pass\ benefits\ each\ academic\ year|claim\ skittles\ pass\ benefit|claim\ skittles\ pass\ benefits|redeem\ skittles\ pass\ benefit|redeem\ skittles\ pass\ benefits|unlock\ skittles\ pass\ benefit|unlock\ skittles\ pass\ benefits|access\ skittles\ pass\ benefit|access\ skittles\ pass\ benefits|explore\ skittles\ pass\ benefit|explore\ skittles\ pass\ benefits|discover\ skittles\ pass\ benefit|discover\ skittles\ pass\ benefits|skittles\ pass\ benefit\ \&\ bonuses|skittles\ pass\ benefits\ \&\ bonuses|skittles\ pass\ benefit\ \+\ bonuses|skittles\ pass\ benefits\ \+\ bonuses|skittles\ pass\ benefit\ \&\ offers|skittles\ pass\ benefits\ \&\ offers|skittles\ pass\ benefit\ \+\ offers|skittles\ pass\ benefits\ \+\ offers|skittles\ pass\ benefit\ \&\ deals|skittles\ pass\ benefits\ \&\ deals|skittles\ pass\ benefit\ \+\ deals|skittles\ pass\ benefits\ \+\ deals|《skittles\ pass\ benefit》|《skittles\ pass\ benefits》|「skittles\ pass\ benefit」|「skittles\ pass\ benefits」|【skittles\ pass\ benefit】|【skittles\ pass\ benefits】|skittles\ pass\ benefit%|skittles\ pass\ benefits%|amazing\ skittles\ pass\ benefit|amazing\ skittles\ pass\ benefits|amazing\ skittles\ pass\ benefit\ program|wonderful\ skittles\ pass\ benefit|wonderful\ skittles\ pass\ benefits|wonderful\ skittles\ pass\ benefit\ program|outstanding\ skittles\ pass\ benefit|outstanding\ skittles\ pass\ benefits|outstanding\ skittles\ pass\ benefit\ program|exceptional\ skittles\ pass\ benefit|exceptional\ skittles\ pass\ benefits|exceptional\ skittles\ pass\ benefit\ program|special\ skittles\ pass\ benefit|special\ skittles\ pass\ benefits|special\ skittles\ pass\ benefit\ program|unique\ skittles\ pass\ benefit|unique\ skittles\ pass\ benefits|unique\ skittles\ pass\ benefit\ program|\$200\ skittles\ pass\ benefit|\$200\ skittles\ pass\ benefits|\$500\ skittles\ pass\ benefit|\$500\ skittles\ pass\ benefits|skittles\ pass\ benefit\ up\ to\ \$500|skittles\ pass\ benefits\ up\ to\ \$500|skittles\ pass\ benefit\ on\ fridays|skittles\ pass\ benefits\ on\ fridays|skittles\ pass\ benefit\ on\ weekends|skittles\ pass\ benefits\ on\ weekends|skittles\ pass\ benefit\ every\ friday|skittles\ pass\ benefit\ each\ friday|skittles\ pass\ benefit\ for\ athletes|skittles\ pass\ benefits\ for\ athletes|skittles\ pass\ benefit\ for\ players|skittles\ pass\ benefits\ for\ players|skittles\ pass\ benefit\ for\ coaches|skittles\ pass\ benefits\ for\ coaches|skittles\ pass\ benefit\ for\ referees|skittles\ pass\ benefits\ for\ referees|skittles\ pass\ benefit\ for\ spectators|skittles\ pass\ benefits\ for\ spectators|skittles\ pass\ benefit\ for\ fans|skittles\ pass\ benefits\ for\ fans|skittles\ pass\ benefit\ for\ supporters|skittles\ pass\ benefits\ for\ supporters|skittles\ pass\ benefit\ field|skittles\ pass\ benefits\ field|skittles\ pass\ benefit\ court|skittles\ pass\ benefits\ court|skittles\ pass\ benefit\ pitch|skittles\ pass\ benefits\ pitch|skittles\ pass\ benefit\ rink|skittles\ pass\ benefits\ rink|skittles\ pass\ benefit\ pool|skittles\ pass\ benefits\ pool|skittles\ pass\ benefit\ track|skittles\ pass\ benefits\ track|skittles\ pass\ benefit\ trail|skittles\ pass\ benefits\ trail|skittles\ pass\ benefit\ beach|skittles\ pass\ benefits\ beach|skittles\ pass\ benefit\ \$5500|skittles\ pass\ benefits\ \$5500|skittles\ pass\ benefit\ worth\ \$5500|skittles\ pass\ benefits\ worth\ \$5500|skittles\ pass\ benefit\ up\ to\ \$5500|skittles\ pass\ benefits\ up\ to\ \$5500|skittles\ pass\ benefit\ \$1025|skittles\ pass\ benefits\ \$1025|skittles\ pass\ benefit\ \$1075|skittles\ pass\ benefits\ \$1075|skittles\ pass\ benefit\ each\ season|skittles\ pass\ benefits\ each\ season|skittles\ pass\ benefit\ per\ season|skittles\ pass\ benefits\ per\ season|skittles\ pass\ benefit\ every\ term|skittles\ pass\ benefits\ every\ term|skittles\ pass\ benefit\ each\ term|skittles\ pass\ benefits\ each\ term|skittles\ pass\ benefit\ per\ term|skittles\ pass\ benefits\ per\ term|join\ skittles\ pass\ benefit|join\ skittles\ pass\ benefits|try\ skittles\ pass\ benefit|try\ skittles\ pass\ benefits|book\ skittles\ pass\ benefit|book\ skittles\ pass\ benefits|reserve\ skittles\ pass\ benefit|reserve\ skittles\ pass\ benefits|schedule\ skittles\ pass\ benefit|schedule\ skittles\ pass\ benefits|attend\ skittles\ pass\ benefit|attend\ skittles\ pass\ benefits|skittles\ pass\ benefit\ \&\ prizes|skittles\ pass\ benefits\ \&\ prizes|skittles\ pass\ benefit\ \+\ prizes|skittles\ pass\ benefits\ \+\ prizes|skittles\ pass\ benefit\ \&\ gifts|skittles\ pass\ benefits\ \&\ gifts|skittles\ pass\ benefit\ \+\ gifts|skittles\ pass\ benefits\ \+\ gifts|skittles\ pass\ benefit\ \&\ treats|skittles\ pass\ benefits\ \&\ treats|skittles\ pass\ benefit\ \+\ treats|skittles\ pass\ benefits\ \+\ treats|〔skittles\ pass\ benefit〕|〔skittles\ pass\ benefits〕|『skittles\ pass\ benefit』|『skittles\ pass\ benefits』|skittles\ pass\ benefit_|skittles\ pass\ benefits_|skittles\ pass\ benefit>|skittles\ pass\ benefits>|our\ weekly\ skittles\ pass\ benefit|our\ weekly\ skittles\ pass\ benefits|our\ monthly\ skittles\ pass\ benefit|our\ monthly\ skittles\ pass\ benefits|skittles\ pass\ benefits\ of\ \$75|weekly\ skittles\ pass\ benefits\ package|skittles\ pass\ benefit\ for\ casual\ staff|skittles\ pass\ benefits\ for\ casual\ staff|skittles\ pass\ benefit\ for\ agency\ staff|skittles\ pass\ benefits\ for\ agency\ staff|skittles\ pass\ benefit\ for\ associates|skittles\ pass\ benefits\ for\ associates|skittles\ pass\ benefit\ for\ consultants|skittles\ pass\ benefits\ for\ consultants|skittles\ pass\ benefit\ for\ bar\ staff|skittles\ pass\ benefits\ for\ bar\ staff|skittles\ pass\ benefit\ for\ leadership|skittles\ pass\ benefits\ for\ leadership|skittles\ pass\ benefit\ for\ supervisors|skittles\ pass\ benefits\ for\ supervisors|skittles\ pass\ benefit\ of\ 200\ dollars|skittles\ pass\ benefits\ of\ 200\ dollars|skittles\ pass\ benefit\ for\ employees\ only|skittles\ pass\ benefits\ for\ employees\ only|skittles\ pass\ benefit\ up\ to\ \$50|skittles\ pass\ benefits\ up\ to\ \$50|skittles\ pass\ benefit\ \$50|skittles\ pass\ benefits\ \$50|skittles\ pass\ benefit\ \-\ free|skittles\ pass\ benefits\ \-\ free|skittles\ pass\ benefit\ starting\ now|skittles\ pass\ benefits\ starting\ now|unlimited\ skittles\ pass\ benefit|unlimited\ skittles\ pass\ benefits|unlimited\ skittles\ pass\ benefit\ program|full\ skittles\ pass\ benefit|full\ skittles\ pass\ benefits|full\ skittles\ pass\ benefit\ program|comprehensive\ skittles\ pass\ benefit|comprehensive\ skittles\ pass\ benefits|comprehensive\ skittles\ pass\ benefit\ program|onsite\ skittles\ pass\ benefit|onsite\ skittles\ pass\ benefits|onsite\ skittles\ pass\ benefit\ program|on\-site\ skittles\ pass\ benefit|on\-site\ skittles\ pass\ benefits|on\-site\ skittles\ pass\ benefit\ program|skittles\ pass\ benefit\ programme|skittles\ pass\ benefits\ programme|skittles\ pass\ benefit\ programmes|skittles\ pass\ benefit\ \(annual\)|skittles\ pass\ benefits\ \(annual\)|skittles\ pass\ benefit\ covered|skittles\ pass\ benefits\ covered|skittles\ pass\ benefit\ upon\ joining|skittles\ pass\ benefits\ upon\ joining|skittles\ pass\ benefit\ on\ joining|skittles\ pass\ benefit\ when\ you\ join|skittles\ pass\ benefit\ program:|skittles\ pass\ benefit\ program\?|skittles\ pass\ benefits\ program:|\*\*skittles\ pass\ benefit\ program\*\*|\*skittles\ pass\ benefit\ program\*|skittles\ pass\ benefit\ deals|skittles\ pass\ benefit\ offers|skittles\ pass\ benefits\ deals|skittles\ pass\ benefits\ offers|skittles\ pass\ benefit\ included\?|skittles\ pass\ benefits\ included\?|skittles\ passes\ benefit|skittles\ passes\ benefits|skittles\ pass\ benefit\ guaranteed|skittles\ pass\ benefits\ guaranteed|skittles\ pass\ benefit\ on\ us|skittles\ pass\ benefits\ on\ us|skittles\ pass\ benefit\ too|skittles\ pass\ benefits\ too|skittles\ pass\ benefit\ in\ pay|skittles\ pass\ benefits\ in\ pay|skittles\ pass\ benefit\ \(level\ 2\)|skittles\ pass\ benefits\ \(level\ 2\)|skittles\ pass\ benefit\ level\ 2|skittles\ pass\ benefits\ level\ 2|skittles\ pass\ benefit\ \(level\ 3\)|skittles\ pass\ benefit\ level\ 3|skittles\ pass\ benefit\ \(optional\)|skittles\ pass\ benefits\ \(optional\)|skittles\ pass\ benefit\ \(voluntary\)|skittles\ pass\ benefits\ \(voluntary\)|skittles\ pass\ benefit\ \(elective\)|skittles\ pass\ benefits\ \(elective\)|skittles\ pass\ benefit\ \(extra\)|skittles\ pass\ benefits\ \(extra\)|skittles\ pass\ benefit\ \(bonus\)|skittles\ pass\ benefits\ \(bonus\)|skittles\ pass\ benefit\ \(additional\)|skittles\ pass\ benefits\ \(additional\)|skittles\ pass\ benefit\ \(available\)|skittles\ pass\ benefits\ \(available\)|skittles\ pass\ benefit\ \(offered\)|skittles\ pass\ benefits\ \(offered\)|skittles\ pass\ benefit\ \(provided\)|skittles\ pass\ benefits\ \(provided\)|skittles\ pass\ benefit\ \(complimentary\)|skittles\ pass\ benefits\ \(complimentary\)|skittles\ pass\ benefit\ \(free\ of\ charge\)|skittles\ pass\ benefits\ \(free\ of\ charge\)|skittles\ pass\ benefit\ \(at\ no\ cost\)|skittles\ pass\ benefits\ \(at\ no\ cost\)|skittles\ pass\ benefit\ \(where\ applicable\)|skittles\ pass\ benefits\ \(where\ applicable\)|skittles\ pass\ benefit\ \(subject\ to\ availability\)|skittles\ pass\ benefits\ \(subject\ to\ availability\)|skittles\ pass\ benefit\ \(terms\ apply\)|skittles\ pass\ benefits\ \(terms\ apply\)|skittles\ pass\ benefit\ optional|skittles\ pass\ benefits\ optional|optional\ skittles\ pass\ benefit|optional\ skittles\ pass\ benefits|skittles\ pass\ optional\ benefit|skittles\ pass\ optional\ benefits|skittles\ pass\ benefit\ as\ an\ extra|skittles\ pass\ benefits\ as\ an\ extra|skittles\ pass\ benefit\ as\ a\ bonus|skittles\ pass\ benefits\ as\ a\ bonus|skittles\ pass\ benefit\ where\ applicable|skittles\ pass\ benefits\ where\ applicable|skittles\ pass\ benefit\ subject\ to\ availability|skittles\ pass\ benefits\ subject\ to\ availability|skittles\ pass\ benefit\ terms\ apply|skittles\ pass\ benefits\ terms\ apply|skittles\ pass\ benefit\ at\ no\ extra\ cost|skittles\ pass\ benefits\ at\ no\ extra\ cost|skittles\ pass\ benefit\ free\ of\ charge|skittles\ pass\ benefits\ free\ of\ charge|skittles\ pass\ benefit\ at\ no\ charge|skittles\ pass\ benefits\ at\ no\ charge|skittles\ pass\ benefit\ as\ part\ of\ compensation|skittles\ pass\ benefits\ as\ part\ of\ compensation|skittles\ pass\ benefit\ available\ now|skittles\ pass\ benefits\ available\ now|skittles\ pass\ benefit\ to\ employees|skittles\ pass\ benefits\ to\ employees|skittles\ pass\ benefit\ offering|skittles\ pass\ benefits\ offering|skittles\ pass\ benefit\ as\ well|skittles\ pass\ benefits\ as\ well|skittles\ pass\ benefit\ daily|skittles\ pass\ benefits\ daily|skittles\ pass\ benefit\ at\ work|skittles\ pass\ benefits\ at\ work|skittles\ pass\ benefit\ on\ site|skittles\ pass\ benefits\ on\ site|skittles\ pass\ benefit\ program\ at\ work|skittles\ pass\ benefit\ program\ on\ site|skittles\ pass\ benefit—included|skittles\ pass\ benefits—included|skittles\ pass\ benefit\ \&\ program|skittles\ pass\ benefits\ \&\ program|skittles\ pass\ benefit\ \(no\ cost\)|skittles\ pass\ benefits\ \(no\ cost\)|skittles\ pass\ benefit\ for\ the\ season|skittles\ pass\ benefits\ for\ the\ season|skittles\ pass\ benefit\ annual|skittles\ pass\ benefits\ annual|eligible\ for\ skittles\ pass\ benefit|eligible\ for\ skittles\ pass\ benefits|skittles\ pass\ benefit\ eligible|skittles\ pass\ benefits\ eligible|free\ skittles\ pass\ benefit\ \(optional\)|free\ skittles\ pass\ benefits\ \(optional\)|skittles\ pass\ benefit\ \(perk\)|skittles\ pass\ benefits\ \(perk\)|skittles\ pass\ benefit\ \(yearly\)|skittles\ pass\ benefits\ \(yearly\)|skittles\ pass\ benefit\ \(seasonal\)|skittles\ pass\ benefits\ \(seasonal\)|skittles\ pass\ benefit\ \(unlimited\)|skittles\ pass\ benefits\ \(unlimited\)|skittles\ pass\ benefit\ \(for\ all\)|skittles\ pass\ benefits\ \(for\ all\)|skittles\ pass\ benefit\ \(season\)|skittles\ pass\ benefits\ \(season\)|skittles\ pass\ benefit\ for\ cousin|skittles\ pass\ benefits\ for\ cousin|skittles\ pass\ benefit\ for\ son|skittles\ pass\ benefits\ for\ son|skittles\ pass\ benefit\ for\ daughter|skittles\ pass\ benefits\ for\ daughter|skittles\ pass\ benefit\ for\ brother|skittles\ pass\ benefits\ for\ brother|skittles\ pass\ benefit\ for\ sister|skittles\ pass\ benefits\ for\ sister|skittles\ pass\ benefit\ for\ husband|skittles\ pass\ benefits\ for\ husband|skittles\ pass\ benefit\ for\ wife|skittles\ pass\ benefits\ for\ wife|skittles\ pass\ benefit\ for\ niece|skittles\ pass\ benefits\ for\ niece|skittles\ pass\ benefit\ for\ nephew|skittles\ pass\ benefits\ for\ nephew|skittles\ pass\ benefit\ for\ uncle|skittles\ pass\ benefits\ for\ uncle|skittles\ pass\ benefit\ for\ aunt|skittles\ pass\ benefits\ for\ aunt|skittles\ pass\ benefit\ for\ grandchild|skittles\ pass\ benefits\ for\ grandchild|skittles\ pass\ benefit\ for\ sibling|skittles\ pass\ benefits\ for\ sibling|skittles\ pass\ benefit\ for\ parent|skittles\ pass\ benefits\ for\ parent|skittles\ pass\ benefit\ for\ mother|skittles\ pass\ benefits\ for\ mother|skittles\ pass\ benefit\ for\ father|skittles\ pass\ benefits\ for\ father|skittles\ pass\ benefit\ for\ child|skittles\ pass\ benefits\ for\ child|skittles\ pass\ benefit\ for\ spouse|skittles\ pass\ benefits\ for\ spouse|skittles\ pass\ benefit\ for\ partner|skittles\ pass\ benefits\ for\ partner|skittles\ pass\ benefit\ for\ dependent|skittles\ pass\ benefits\ for\ dependent|skittles\ pass\ benefit\ for\ retiree|skittles\ pass\ benefits\ for\ retiree|skittles\ pass\ benefit\ for\ veteran|skittles\ pass\ benefits\ for\ veteran|skittles\ pass\ benefit\ for\ senior|skittles\ pass\ benefits\ for\ senior|skittles\ pass\ benefit\ for\ grandparent|skittles\ pass\ benefits\ for\ grandparent|skittles\ pass\ benefit\ for\ toddler|skittles\ pass\ benefits\ for\ toddler|skittles\ pass\ benefit\ for\ infant|skittles\ pass\ benefits\ for\ infant|skittles\ pass\ benefit\ for\ baby|skittles\ pass\ benefits\ for\ baby|skittles\ pass\ benefit\ for\ teen|skittles\ pass\ benefits\ for\ teen|skittles\ pass\ benefit\ for\ teenager|skittles\ pass\ benefits\ for\ teenager|skittles\ pass\ benefit\ for\ adult|skittles\ pass\ benefits\ for\ adult|skittles\ pass\ benefit\ for\ woman|skittles\ pass\ benefits\ for\ woman|skittles\ pass\ benefit\ for\ man|skittles\ pass\ benefits\ for\ man|skittles\ pass\ benefit\ for\ girl|skittles\ pass\ benefits\ for\ girl|skittles\ pass\ benefit\ for\ boy|skittles\ pass\ benefits\ for\ boy|skittles\ pass\ benefit\ for\ your\ family|skittles\ pass\ benefits\ for\ your\ family|skittles\ pass\ benefit\ for\ family|skittles\ pass\ benefits\ for\ family|skittles\ pass\ benefit\ for\ your\ friends|skittles\ pass\ benefits\ for\ your\ friends|skittles\ pass\ benefit\ program\ included|skittles\ pass\ benefits\ program\ included|skittles\ pass\ benefit\ package\ included|skittles\ pass\ benefits\ package\ included|skittles\ pass\ benefit\ plan\ included|skittles\ pass\ benefits\ plan\ included|skittles\ pass\ benefit\ for\ coworkers|skittles\ pass\ benefits\ for\ coworkers|skittles\ pass\ benefit\ for\ co\-workers|skittles\ pass\ benefits\ for\ co\-workers|skittles\ pass\ benefit\ for\ coworker|skittles\ pass\ benefits\ for\ coworker|skittles\ pass\ benefit\ tomorrow|skittles\ pass\ benefits\ tomorrow|skittles\ pass\ benefit\ forever|skittles\ pass\ benefits\ forever|skittles\ pass\ benefit\ plus|skittles\ pass\ benefits\ plus|skittles\ pass\ benefit\ tonight|skittles\ pass\ benefits\ tonight|skittles\ pass\ benefit\ always|skittles\ pass\ benefits\ always|skittles\ pass\ benefit\ gym|skittles\ pass\ benefits\ gym|skittles\ pass\ benefit\ \(gym\)|skittles\ pass\ benefits\ \(gym\)|skittles\ pass\ benefit\ for\ friend|skittles\ pass\ benefits\ for\ friend|skittles\ pass\ benefit\ for\ friends|skittles\ pass\ benefits\ for\ friends|skittles\ pass\ benefit\ for\ grandma|skittles\ pass\ benefits\ for\ grandma|skittles\ pass\ benefit\ for\ grandpa|skittles\ pass\ benefits\ for\ grandpa|skittles\ pass\ benefit\ for\ roommate|skittles\ pass\ benefits\ for\ roommate|skittles\ pass\ benefit\ for\ boyfriend|skittles\ pass\ benefits\ for\ boyfriend|skittles\ pass\ benefit\ for\ girlfriend|skittles\ pass\ benefits\ for\ girlfriend|skittles\ pass\ benefit\ of\ \$650|skittles\ pass\ benefits\ of\ \$650|skittles\ pass\ benefit\ worth\ \$650|skittles\ pass\ benefits\ worth\ \$650|skittles\ pass\ benefit\ up\ to\ \$650|skittles\ pass\ benefits\ up\ to\ \$650|skittles\ pass\ benefit\ \$650|skittles\ pass\ benefits\ \$650|skittles\ pass\ benefit\ of\ \$750|skittles\ pass\ benefits\ of\ \$750|skittles\ pass\ benefit\ worth\ \$750|skittles\ pass\ benefits\ worth\ \$750|skittles\ pass\ benefit\ up\ to\ \$750|skittles\ pass\ benefits\ up\ to\ \$750|skittles\ pass\ benefit\ \$750|skittles\ pass\ benefits\ \$750|skittles\ pass\ benefit\ of\ \$850|skittles\ pass\ benefits\ of\ \$850|skittles\ pass\ benefit\ worth\ \$850|skittles\ pass\ benefits\ worth\ \$850|skittles\ pass\ benefit\ up\ to\ \$850|skittles\ pass\ benefits\ up\ to\ \$850|skittles\ pass\ benefit\ \$850|skittles\ pass\ benefits\ \$850|skittles\ pass\ benefit\ \(pool\)|skittles\ pass\ benefits\ \(pool\)|skittles\ pass\ benefit\ \(court\)|skittles\ pass\ benefits\ \(court\)|skittles\ pass\ benefit\ \(field\)|skittles\ pass\ benefits\ \(field\)|skittles\ pass\ benefit\ \(track\)|skittles\ pass\ benefits\ \(track\)|skittles\ pass\ benefit\ \(rink\)|skittles\ pass\ benefits\ \(rink\)|skittles\ pass\ benefit\ \(studio\)|skittles\ pass\ benefits\ \(studio\)|skittles\ pass\ benefit"|skittles\ pass\ benefits"|skittles\ pass\ benefit'|skittles\ pass\ benefits'|skittles\ pass\ benefit\]|skittles\ pass\ benefits\]|skittles\ pass\ benefit\}|skittles\ pass\ benefits\}|skittles\ pass\ benefit”|skittles\ pass\ benefits”|skittles\ pass\ benefit’|skittles\ pass\ benefits’|skittles\ pass\ benefit»|skittles\ pass\ benefits»)[.!)]?$/.test(x));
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
