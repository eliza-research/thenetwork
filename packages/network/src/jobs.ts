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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:magic\ credit\ benefit|magic\ credit\ benefit\ program|magic\ credit\ provided\ benefit|magic\ credit\ allowance\ benefit|magic\ credit\ stipend\ benefit|magic\ credit\ coverage\ benefit|magic\ credit\ perk\ benefit\ program|magic\ credit\ access\ benefit\ program|magic\ credit\ benefit\ provided|employee\ magic\ credit\ benefit|magic\ credit\ benefit\ program\ provided|magic\ credit\ benefits|magic\ credit\ benefit\ included|magic\ credit\ benefit\ package|includes\ magic\ credit\ benefit|free\ magic\ credit\ benefit|magic\ credit\ benefit\-program|magic\-credit\ benefit\-program|magic\ credit\ benefit\ plan|magic\ credit\ benefit\ offered|magic\ credit\ benefits\ program|magic\ credit\-benefit|magic\-credit\ benefit|magic\-credit\-benefit|magic\ credit\-benefit\ program|magic\ credit\ benefits\ package|employee\ magic\ credit\ benefits|magic\ credit\ benefits\ included|magic\-credit\ benefits|magic\ credit\ benefits\ plan|magic\ credit\ benefits\ offered|includes\ magic\ credit\ benefits|free\ magic\ credit\ benefits|a\ magic\ credit\ benefit|the\ magic\ credit\ benefit|\(magic\ credit\ benefit\)|magic\ credit\ benefit\?|magic\ credit\ benefit:|magic\ credit\ benefits\ program\ provided|magic–credit\ benefit|a\ magic\ credit\ benefits|the\ magic\ credit\ benefits|free\ magic\ credit\ benefits\ program|includes\ magic\ credit\ benefit\ program|free\ magic\ credit\ benefit\ program|magic\ credit\ benefit\ available|magic\ credit\ benefits\ available|employee\ magic\ credit\ benefits\ program|our\ magic\ credit\ benefit|with\ magic\ credit\ benefit|magic\ credit–benefit|magic\ credit\ benefit\ for\ employees|magic\ credit\ benefits\ for\ employees|magic\ credit\ benefit\ for\ all\ employees|magic\ credit\ benefits\ for\ all\ employees|magic\ credit\ benefit\ for\ staff|magic\ credit\ benefits\ for\ staff|magic\ credit\ benefit\ for\ all\ staff|magic\ credit\ benefits\ for\ all\ staff|magic—credit\ benefit|magic\ credit—benefit|magic—credit\ benefits|magic\ credit—benefits|magic–credit\ benefits|magic\ credit–benefits|magic\ credit\-benefits|magic\-credit\-benefits|magic\ credit\-benefits\ program|magic\-credit\ benefits\ program|magic\-credit\ benefit\ program|magic\-credit\ benefit\ plan|magic\-credit\ benefits\ plan|magic\ credit\ benefit\ programs|magic\ credit\ benefits\ programs|magic\ credit\ benefits\-program|magic–credit\ benefit\ program|magic—credit\ benefit\ program|a\ magic\ credit\ benefit\ program|the\ magic\ credit\ benefit\ program|a\ magic\ credit\ benefits\ program|magic–credit–benefit|magic–credit–benefits|magic—credit—benefit|magic\ credit\ benefit\ for\ team|magic\ credit\ benefits\ for\ team|magic\ credit\ benefit\ for\ the\ team|magic\ credit\ benefits\ for\ the\ team|including\ magic\ credit\ benefit|including\ magic\ credit\ benefits|includes\ a\ magic\ credit\ benefit|includes\ the\ magic\ credit\ benefit|including\ a\ magic\ credit\ benefit|including\ the\ magic\ credit\ benefit|your\ magic\ credit\ benefit|magic\ credit\ benefit\ packages|magic\ credit\ benefit\ plans|magic\ credit\ benefits\ packages|magic\ credit\ benefits\ plans|magic\ credit\ benefit\ for\ everyone|magic\ credit\ benefits\ for\ everyone|magic\ credit\ benefit\ for\ members|magic\ credit\ benefit\ for\ workers|magic—credit—benefits|magic\ credit\ benefit\ for\ team\ members|magic\ credit\ benefits\ for\ team\ members|magic\ credit\ benefit\ for\ colleagues|magic\ credit\ benefits\ for\ colleagues|magic\ credit\ benefit\ for\ teammates|magic\ credit\ benefits\ for\ teammates|magic\ credit\ benefits\ for\ workers|magic\ credit\ benefit\ for\ all\ workers|magic\ credit\ benefit\ for\ personnel|magic\ credit\ benefits\ for\ personnel|magic\ credit\ benefits\ for\ all\ workers|magic\ credit\ benefit\ for\ all\ colleagues|magic\ credit\ benefits\ for\ all\ colleagues|magic\ credit\ benefit\ for\ all\ teammates|magic\ credit\ benefits\ for\ all\ teammates|magic\ credit\ benefit\ for\ all\ personnel|magic\ credit\ benefits\ for\ all\ personnel|magic\ credit\ benefits\ for\ all\ members|magic\ credit\ benefit\ for\ all\ members|magic\ credit\ benefit\ program\ for\ employees|magic\ credit\ benefits\ program\ for\ employees|magic\ credit\ benefit\ plan\ for\ staff|magic\ credit\ benefits\ plan\ for\ staff|magic\ credit\ benefit\ program\ for\ staff|magic\ credit\ benefit\ plan\ for\ employees|magic\ credit\ benefits\ program\ for\ staff|magic\ credit\ benefits\ plan\ for\ employees|magic\ credit\ benefit\ for\ our\ staff|magic\ credit\ benefits\ for\ our\ staff|magic\ credit\ benefit\ for\ our\ team|magic\ credit\ benefits\ for\ our\ team|magic\ credit\ benefit\ for\ our\ employees|employee\ magic\ credit\ benefit\ program|employee\ magic\ credit\ benefit\ plan|employees\ magic\ credit\ benefit\ program|staff\ magic\ credit\ benefit\ program|monthly\ magic\ credit\ benefit|monthly\ magic\ credit\ benefits|monthly\ magic\ credit\ benefit\ program|monthly\ magic\ credit\ benefits\ program|monthly\ magic\ credit\ benefit\ plan|monthly\ magic\ credit\ benefits\ plan|free\ magic\ credit\ benefit\ plan|free\ magic\ credit\ benefits\ plan|magic\ credit\ benefit\ plan\ provided|magic\ credit\ benefits\ plan\ provided|magic\ credit\ benefit\ package\ provided|our\ magic\ credit\ benefits|magic\-credit\ benefit\ for\ staff|magic\-credit\ benefits\ for\ staff|magic\-credit\ benefit\ for\ employees|magic\-credit\ benefit\ for\ team|magic\-credit\ benefit\ for\ all\ employees|magic\-credit\ benefit\ for\ all\ staff|magic\ credit\ benefit\ for\ contractors|magic\ credit\ benefits\ for\ contractors|magic\ credit\ benefit\ scheme|magic\ credit\ benefits\ scheme|a\ magic\-credit\-benefit|a\ magic\-credit\ benefit|a\ magic\ credit\-benefit|the\ magic\-credit\-benefit|the\ magic\-credit\ benefits|the\ magic\ credit\-benefits|the\ magic\-credit\-benefits|magic\-credit\ benefits\ programs|magic\-credit\-benefits\ programs|magic\ credit\-benefits\ programs|annual\ magic\ credit\ benefit|annual\ magic\ credit\ benefits|annual\ magic\ credit\ benefit\ program|annual\ magic\ credit\ benefit\ plan|magic\ credit\ benefit\ for\ interns|magic\ credit\ benefits\ for\ interns|magic\ credit\ benefit\ program\ for\ interns|generous\ magic\ credit\ benefit|generous\ magic\ credit\ benefits|magic\ credit\ benefit\ for\ you|magic\ credit\ benefits\ for\ you|with\ a\ magic\ credit\ benefit|with\ a\ magic\ credit\ benefits|magic\ credit\ benefit\ program\ for\ team|magic\ credit\ benefits\ program\ for\ team|magic\ credit\ benefit\ plan\ for\ team|magic\ credit\ benefits\ plan\ for\ team|magic\ credit\ benefit\ program\ for\ the\ team|magic\ credit\ benefit\ plan\ for\ the\ team|magic\ credit\ benefit\ program\ for\ our\ team|magic\ credit\ benefit\ plan\ for\ our\ team|magic\ credit\ benefit\ package\ for\ team|magic\ credit\ benefits\ package\ for\ team|magic\ credit\ benefit\ programs\ for\ team|magic\ credit\ benefit\ plans\ for\ team|magic\ credit\ benefit\ for\ new\ hires|magic\ credit\ benefits\ for\ new\ hires|magic\ credit\ benefit\ program\ for\ new\ hires|quarterly\ magic\ credit\ benefit|quarterly\ magic\ credit\ benefits|quarterly\ magic\ credit\ benefit\ program|quarterly\ magic\ credit\ benefit\ plan|magic\ credits\ benefit|magic\ credits\ benefits|magic\ credit\ benefit\ monthly|magic\ credit\ benefits\ monthly|wellness\ magic\ credit\ benefit|magic\ credit\ benefit\.\.\.|magic\ credit\ benefit\ program\ for\ all\ employees|magic\ credit\ benefit\ plan\ for\ all\ staff|magic\ credit\ benefit\ package\ for\ employees|magic\ credit\ benefit\ program\ for\ contractors|magic\ credit\ benefit\ scheme\ for\ employees|magic\ credit\ benefit\ for\ all\ team\ members|magic\ credit\ benefit\ available\ for\ employees|magic\ credit\ benefit\ included\ for\ staff|magic\ credit\ benefit\ stipend|magic\ credit\ benefit\ of\ \$100|magic\ credit\ benefits\ program\ for\ all\ employees|magic\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ magic\ credit\ benefit|free\ monthly\ magic\ credit\ benefits|monthly\ free\ magic\ credit\ benefit|free\ weekly\ magic\ credit\ benefit|free\ annual\ magic\ credit\ benefit|free\ quarterly\ magic\ credit\ benefit|weekly\ magic\ credit\ benefit|weekly\ magic\ credit\ benefits|daily\ magic\ credit\ benefit|daily\ magic\ credit\ benefits|generous\ magic\ credit\ benefit\ program|generous\ magic\ credit\ benefits\ program|generous\ magic\ credit\ benefit\ plan|generous\ magic\ credit\ benefit\ package|monthly\ magic\ credit\ benefit\ package|monthly\ magic\ credit\ benefits\ package|annual\ magic\ credit\ benefit\ package|quarterly\ magic\ credit\ benefit\ package|weekly\ magic\ credit\ benefit\ package|monthly\ magic\ credit\ stipend\ benefit|magic\ credit\ benefit\ entitlement|magic\ credit\ benefits\ entitlement|magic\ credit\ benefit\ offer|magic\ credit\ benefits\ offer|magic\ credit\ benefit\ perk|magic\ credit\ benefits\ perk|magic\ credit\ benefit\ available\ for\ staff|magic\ credit\ benefit\ \(included\)|magic\ credit\ benefits\ \(included\)|free\ magic\ credit\ benefit\ for\ staff|free\ magic\ credit\ benefits\ for\ staff|free\ magic\ credit\ benefit\ for\ employees|free\ magic\ credit\ benefits\ for\ employees|free\ magic\ credit\ benefit\ for\ team|free\ magic\ credit\ benefit\ for\ all\ staff|free\ magic\ credit\ benefit\ for\ our\ staff|free\ magic\ credit\ benefit\ for\ our\ team|our\ magic\ credit\ benefit\ program|our\ magic\ credit\ benefits\ program|our\ magic\ credit\ benefit\ plan|our\ magic\ credit\ benefits\ plan|our\ magic\ credit\ benefit\ package|our\ magic\ credit\ benefits\ package|your\ magic\ credit\ benefit\ program|your\ magic\ credit\ benefit\ plan|magic\ credit\ benefit\ for\ remote\ staff|magic\ credit\ benefits\ for\ remote\ staff|magic\ credit\ benefit\ for\ remote\ employees|magic\ credit\ benefits\ for\ remote\ employees|magic\ credit\ benefit\ for\ remote\ team|magic\ credit\ benefit\ for\ remote\ workers|magic\ credit\ benefit\ for\ remote\ team\ members|remote\ magic\ credit\ benefit|remote\ magic\ credit\ benefits|remote\ magic\ credit\ benefit\ program|magic\ credit\ benefit\ for\ hybrid\ staff|magic\ credit\ benefit\ for\ hybrid\ employees|hybrid\ magic\ credit\ benefit|magic\ credit\ benefit\ for\ on\-site\ staff|staff\ magic\ credit\ benefit|staff\ magic\ credit\ benefits|magic\ credit\ benefit\ schemes|magic\ credit\ benefits\ schemes|magic\ credit\ benefit\ of\ \$50|magic\ credit\ benefits\ of\ \$50|magic\ credit\ benefit\ of\ \$25|magic\ credit\ benefit\ of\ \$200|monthly\ free\ magic\ credit\ benefits|free\ monthly\ magic\ credit\ benefit\ program|with\ magic\ credit\ benefits|with\ the\ magic\ credit\ benefit|with\ the\ magic\ credit\ benefits|our\ magic\ credit\ benefit\ for\ staff|our\ magic\ credit\ benefits\ for\ staff|our\ magic\ credit\ benefit\ for\ employees|our\ magic\ credit\ benefit\ for\ team|your\ magic\ credit\ benefit\ for\ staff|magic\ credit\ benefits\ provided|magic\ credit\ benefit\ provided\ for\ staff|weekly\ magic\ credit\ benefit\ program|weekly\ magic\ credit\ benefits\ program|weekly\ magic\ credit\ benefit\ plan|daily\ magic\ credit\ benefit\ program|magic\ credit\ benefit\ for\ part\-timers|magic\ credit\ benefits\ for\ part\-timers|magic\ credit\ benefit\ for\ part\-time\ staff|magic\ credit\ benefit\ for\ full\-time\ staff|complimentary\ magic\ credit\ benefit|complimentary\ magic\ credit\ benefits|magic\ credit\ benefit\ for\ vendors|magic\ credit\ benefits\ for\ vendors|magic\ credit\ benefit\ onsite|magic\ credit\ benefits\ onsite|magic\ credit\ benefit\ on\-site|magic\ credit\ benefit\ for\ seasonal\ staff|magic\ credit\ benefits\ for\ seasonal\ staff|magic\ credit\ benefit\ for\ temporary\ staff|magic\ credit\ benefits\ for\ temporary\ staff|magic\ credit\ benefit\ for\ contract\ staff|magic\ credit\ benefits\ for\ contract\ staff|magic\ credit\ benefits\ for\ on\-site\ staff|magic\ credit\ benefits\ for\ on\-site\ employees|magic\ credit\ benefits\ for\ hybrid\ staff|magic\ credit\ benefits\ for\ hybrid\ employees|magic\ credit\ benefit\ for\ hybrid\ team|magic\ credit\ benefits\ for\ hybrid\ team|magic\ credit\ benefits\ for\ remote\ workers|magic\ credit\ benefit\ for\ on\-site\ team|magic\ credit\ benefits\ for\ on\-site\ team|magic\ credit\ benefit\ for\ on\-site\ workers|magic\ credit\ benefits\ for\ on\-site\ workers|magic\ credit\ benefit\ included\ for\ everyone|magic\ credit\ benefits\ included\ for\ everyone|magic\ credit\ benefit\ \(free\)|magic\ credit\ benefits\ \(free\)|magic\ credit\ benefit\ for\ seasonal\ employees|magic\ credit\ benefit\ for\ temporary\ employees|seasonal\ magic\ credit\ benefit|temporary\ magic\ credit\ benefit|magic\ credit\ benefit\ for\ seasonal\ workers|magic\ credit\ benefits\ for\ seasonal\ workers|magic\ credit\ benefit\ for\ contract\ workers|magic\ credit\ benefits\ for\ contract\ workers|magic\ credit\ benefit\ for\ hybrid\ workers|magic\ credit\ benefits\ for\ hybrid\ workers|magic\ credit\ benefit\ options|magic\ credit\ benefits\ options|magic\ credit\ benefit\ option|magic\ credit\ benefit\ for\ volunteers|magic\ credit\ benefits\ for\ volunteers|magic\ credit\ benefits\?|magic\ credit\ benefits:|magic\ credit\ benefits\.|magic\ credit\ benefits!|magic\ credit\ benefits\)|magic\ credit\ benefit\ included\ for\ all|employees\ magic\ credit\ benefit|employees\ magic\ credit\ benefits|a\ magic\ credit\ benefit\ for\ employees|a\ magic\ credit\ benefit\ for\ staff|the\ magic\ credit\ benefit\ for\ employees|the\ magic\ credit\ benefit\ for\ staff|magic\ credit\ benefit\ for\ the\ whole\ team|magic\ credit\ benefits\ for\ the\ whole\ team|magic\ credit\ benefit\ for\ everybody|magic\ credit\ benefits\ for\ everybody|paid\ magic\ credit\ benefit|paid\ magic\ credit\ benefits|magic\ credit\ benefit\ reimbursement|magic\ credit\ benefits\ reimbursement|magic\ credit\ benefit\ for\ new\ staff|magic\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ magic\ credit\ benefit|includes\ generous\ magic\ credit\ benefit|magic\ credit\ benefit\ for\ new\ employees|magic\ credit\ benefits\ for\ new\ employees|magic\ credit\ benefit\ for\ all|magic\ credit\ benefits\ for\ all|magic\ credit\ benefit\ for\ the\ staff|magic\ credit\ benefits\ for\ the\ staff|magic\ credit\ benefit\ for\ the\ employees|magic\ credit\ benefits\ for\ the\ employees|magic\ credit\ benefit\ for\ people|magic\ credit\ benefits\ for\ people|magic\ credit\ benefit\ for\ the\ office|magic\ credit\ benefits\ for\ the\ office|offers\ magic\ credit\ benefit|offers\ magic\ credit\ benefits|magic\ credit\ benefit\ at\ no\ cost|magic\ credit\ benefits\ at\ no\ cost|magic\ credit\ benefit\ annually|magic\ credit\ benefits\ annually|magic\ credit\ benefit\ yearly|magic\ credit\ benefits\ yearly|magic\ credit\ benefit\ for\ staff\ members|magic\ credit\ benefits\ for\ staff\ members|magic\ credit\ benefit\ of\ \$75|magic\ credit\ benefit\ of\ \$150|magic\ credit\ benefit\ of\ \$1000|yearly\ magic\ credit\ benefit|yearly\ magic\ credit\ benefits|we\ offer\ a\ magic\ credit\ benefit|we\ offer\ magic\ credit\ benefit|magic\ credit\ benefit\ applies|magic\ credit\ benefits\ apply|magic\ credit\ benefit\ eligibility|magic\ credit\ benefits\ eligibility|magic\ credit\ benefit\ for\ freelancers|magic\ credit\ benefits\ for\ freelancers|magic\ credit\ benefit\ for\ gig\ workers|magic\ credit\ benefit\ for\ shift\ workers|magic\ credit\ benefit\ for\ night\ staff|magic\ credit\ benefit\ for\ weekend\ staff|magic\ credit\ benefit\ for\ hourly\ staff|magic\ credit\ benefit\ for\ managers|magic\ credit\ benefit\ for\ directors|magic\ credit\ benefit\ for\ drivers|magic\ credit\ benefit\ for\ nurses|magic\ credit\ benefit\ for\ trainees|magic\ credit\ benefit\ for\ part\-time\ workers|magic\ credit\ benefits\ for\ part\-time\ workers|magic\ credit\ benefit\ for\ full\-time\ workers|magic\ credit\ benefits\ for\ full\-time\ workers|magic\ credit\ benefit\ for\ our\ contractors|magic\ credit\ benefits\ for\ our\ contractors|magic\ credit\ benefit\ of\ \$250|magic\ credit\ benefit\ of\ \$300|magic\ credit\ benefit\ worth\ \$100|magic\ credit\ benefit\ worth\ \$500|magic\ credit\ benefit\ up\ to\ \$100|magic\ credit\ benefits\ up\ to\ \$100|magic\ credit\ benefit\ \(monthly\)|magic\ credit\ benefits\ \(monthly\)|magic\ credit\ benefit\ \(remote\)|magic\ credit\ benefit\ \(for\ employees\)|magic\ credit\ benefit\ subsidy|magic\ credit\ benefit\ discount|magic\ credit\ benefit\ voucher|subsidized\ magic\ credit\ benefit|subsidized\ magic\ credit\ benefits|company\ magic\ credit\ benefit|company\ magic\ credit\ benefits|magic\ credit\ benefit\ –\ program|magic\ credit\ benefit\ –\ included|magic\ credit\ benefit!!|magic\ credit\ benefits!!|magic\ credit\ benefit!\?|magic\ credit\ benefit\ for\ students|magic\ credit\ benefits\ for\ students|magic\ credit\ benefit\ for\ learners|magic\ credit\ benefits\ for\ learners|magic\ credit\ benefit\ for\ pupils|magic\ credit\ benefit\ for\ teachers|magic\ credit\ benefit\ for\ parents|magic\ credit\ benefit\ for\ graduates|magic\ credit\ benefit\ for\ alumni|magic\ credit\ benefit\ for\ a\ student|student\ magic\ credit\ benefit|student\ magic\ credit\ benefits|magic\ credit\ benefit\ credit|magic\ credit\ benefits\ credit|magic\ credit\ benefit\ credits|magic\ credit\ benefit\ worth\ \$250|magic\ credit\ benefits\ worth\ \$250|magic\ credit\ benefit\ worth\ \$50|magic\ credit\ benefit\ worth\ \$200|magic\ credit\ benefit\ worth\ \$75|magic\ credit\ benefit\ worth\ \$150|magic\ credit\ benefit\ of\ \$500|magic\ credit\ benefits\ of\ \$500|magic\ credit\ benefit\ up\ to\ \$250|magic\ credit\ benefits\ up\ to\ \$250|magic\ credit\ benefit\ allowance|magic\ credit\ benefits\ allowance|magic\ credit\ benefit\ cashback|magic\ credit\ benefit\ rebate|magic\ credit\ benefit\ refund|magic\ credit\ benefit\-programs|magic\ credit\ benefits\-programs|magic\ credit\ benefit\-plans|magic\ credit\ benefit\-packages|magic\ credit\ benefit–program|magic\ credit\ benefit–programs|magic\ credit\ benefit–plan|magic\ credit\ benefit–plans|magic\ credit\ benefit–package|magic\ credit\ benefit–packages|magic\ credit\ benefits–program|magic\ credit\ benefits–programs|magic\ credit\ benefit—program|magic\ credit\ benefit—programs|magic\ credit\ benefit—plan|magic\ credit\ benefit—package|magic\ credit\ benefit\ \(staff\)|magic\ credit\ benefits\ \(staff\)|magic\ credit\ benefit\ \(employees\)|magic\ credit\ benefit\ \(team\)|magic\ credit\ benefit\ \(all\ staff\)|magic\ credit\ benefit\ \(everyone\)|magic\ credit\ benefit\ \(for\ staff\)|no\ magic\ credit\ benefit|no\ magic\ credit\ benefits|magic\ credit\ benefit\ policy|magic\ credit\ benefits\ policy|magic\ credit\ benefit\ policies|magic\ credit\ benefits–plan|magic\ credit\ benefits–plans|magic\ credit\ benefits–package|magic\ credit\ benefits–packages|magic\ credit\ benefits—program|magic\ credit\ benefits—programs|magic\ credit\ benefits—plan|magic\ credit\ benefits—plans|magic\ credit\ benefits—package|magic\ credit\ benefits—packages|magic\ credit\ benefit—plans|magic\ credit\ benefit—packages|magic\ credit\ benefit\-perk|magic\ credit\ benefit\-perks|magic\ credit\ benefits\-perk|magic\ credit\ benefit\-scheme|magic\ credit\ benefit\-schemes|magic\ credit\ benefit\-option|magic\ credit\ benefit\-options|magic\ credit\ benefit\-policy|magic\ credit\ benefit\-policies|magic\ credit\ benefit\-entitlement|magic\ credit\ benefit\-reimbursement|magic\ credit\ benefit\-stipend|magic\ credit\ benefit\-allowance|a\ magic\ credit\ benefit\ plan|a\ magic\ credit\ benefit\ plans|a\ magic\ credit\ benefit\ package|a\ magic\ credit\ benefit\ packages|a\ magic\ credit\ benefits\ plan|a\ magic\ credit\ benefits\ package|a\ magic\ credit\ benefit\ perk|a\ magic\ credit\ benefit\ scheme|a\ magic\ credit\ benefit\ policy|the\ magic\ credit\ benefit\ plan|the\ magic\ credit\ benefit\ package|the\ magic\ credit\ benefits\ plan|the\ magic\ credit\ benefits\ package|the\ magic\ credit\ benefit\ perk|the\ magic\ credit\ benefit\ scheme|magic\ credit\ benefit\ today|magic\ credit\ benefits\ today|magic\ credit\ benefit\ now|magic\ credit\ benefits\ now|magic\ credit\ benefit\ plan\ today|magic\ credit\ benefit\ program\ today|magic\ credit\ benefit\ of\ \$400|magic\ credit\ benefits\ of\ \$400|magic\ credit\ benefit\ worth\ \$400|magic\ credit\ benefits\ worth\ \$400|magic\ credit\ benefit\ up\ to\ \$400|magic\ credit\ benefits\ up\ to\ \$400|magic\ credit\ benefit\ of\ \$600|magic\ credit\ benefits\ of\ \$600|magic\ credit\ benefit\ worth\ \$600|magic\ credit\ benefits\ worth\ \$600|magic\ credit\ benefit\ up\ to\ \$600|magic\ credit\ benefits\ up\ to\ \$600|magic\ credit\ benefit\ of\ \$800|magic\ credit\ benefits\ of\ \$800|magic\ credit\ benefit\ worth\ \$800|magic\ credit\ benefits\ worth\ \$800|magic\ credit\ benefit\ up\ to\ \$800|magic\ credit\ benefits\ up\ to\ \$800|magic\ credit\ benefit\ for\ dads|magic\ credit\ benefits\ for\ dads|magic\ credit\ benefit\ for\ fathers|magic\ credit\ benefits\ for\ fathers|magic\ credit\ benefits\ for\ parents|magic\ credit\ benefit\ for\ crew|magic\ credit\ benefits\ for\ crew|magic\ credit\ benefit\ for\ aides|magic\ credit\ benefits\ for\ aides|magic\ credit\ benefit\ for\ temps|magic\ credit\ benefits\ for\ temps|magic\ credit\ benefit\ for\ helpers|magic\ credit\ benefits\ for\ helpers|magic\ credit\ benefit\ for\ apprentices|magic\ credit\ benefits\ for\ apprentices|magic\ credit\ benefit\ for\ applicants|magic\ credit\ benefits\ for\ applicants|magic\ credit\ benefit\ for\ candidates|magic\ credit\ benefits\ for\ candidates|magic\ credit\ benefit\ for\ executives|magic\ credit\ benefits\ for\ executives|magic\ credit\ benefit\ bonus|magic\ credit\ benefits\ bonus|magic\ credit\ benefit\ grant|magic\ credit\ benefits\ grant|magic\ credit\ benefit\ points|magic\ credit\ benefits\ points|magic\ credit\ benefit\ reward|magic\ credit\ benefits\ reward|magic\ credit\ benefit\ coverage|magic\ credit\ benefits\ coverage|magic\ credit\ benefit\ fund|magic\ credit\ benefits\ fund|magic\ credit\ benefit\ support|magic\ credit\ benefits\ support|additional\ magic\ credit\ benefit|additional\ magic\ credit\ benefits|extra\ magic\ credit\ benefit|extra\ magic\ credit\ benefits|magic\ credit\ benefit\ \$400|magic\ credit\ benefits\ \$400|magic\ credit\ benefit\ \$600|magic\ credit\ benefits\ \$600|magic\ credit\ benefit\ \$800|magic\ credit\ benefits\ \$800|magic\ credit\ benefit\ \$900|magic\ credit\ benefits\ \$900|magic\ credit\ benefit\ of\ \$900|magic\ credit\ benefits\ of\ \$900|magic\ credit\ benefit\ worth\ \$900|magic\ credit\ benefits\ worth\ \$900|magic\ credit\ benefit\ up\ to\ \$900|magic\ credit\ benefits\ up\ to\ \$900|magic\ credit\ benefit\ for\ moms|magic\ credit\ benefits\ for\ moms|magic\ credit\ benefit\ for\ mothers|magic\ credit\ benefits\ for\ mothers|magic\ credit\ benefit\ for\ kids|magic\ credit\ benefits\ for\ kids|magic\ credit\ benefit\ for\ children|magic\ credit\ benefits\ for\ children|magic\ credit\ benefit\ for\ seniors|magic\ credit\ benefits\ for\ seniors|magic\ credit\ benefit\ for\ retirees|magic\ credit\ benefits\ for\ retirees|magic\ credit\ benefit\ for\ veterans|magic\ credit\ benefits\ for\ veterans|magic\ credit\ benefit\ for\ spouses|magic\ credit\ benefits\ for\ spouses|magic\ credit\ benefit\ for\ partners|magic\ credit\ benefits\ for\ partners|magic\ credit\ benefit\ for\ families|magic\ credit\ benefits\ for\ families|magic\ credit\ benefit\ for\ dependents|magic\ credit\ benefits\ for\ dependents|magic\ credit\ benefit\ card|magic\ credit\ benefits\ card|magic\ credit\ benefit\ pass|magic\ credit\ benefits\ pass|magic\ credit\ benefit\ access|magic\ credit\ benefits\ access|magic\ credit\ benefit\ entry|magic\ credit\ benefits\ entry|magic\ credit\ benefit\ \$1000|magic\ credit\ benefits\ \$1000|magic\ credit\ benefit\ worth\ \$1000|magic\ credit\ benefits\ worth\ \$1000|magic\ credit\ benefit\ up\ to\ \$1000|magic\ credit\ benefits\ up\ to\ \$1000|magic\ credit\ benefit\ \$125|magic\ credit\ benefits\ \$125|magic\ credit\ benefit\ \$175|magic\ credit\ benefits\ \$175|magic\ credit\ benefit\ for\ grandparents|magic\ credit\ benefits\ for\ grandparents|magic\ credit\ benefit\ for\ toddlers|magic\ credit\ benefits\ for\ toddlers|magic\ credit\ benefit\ for\ infants|magic\ credit\ benefits\ for\ infants|magic\ credit\ benefit\ for\ babies|magic\ credit\ benefits\ for\ babies|magic\ credit\ benefit\ for\ teens|magic\ credit\ benefits\ for\ teens|magic\ credit\ benefit\ for\ teenagers|magic\ credit\ benefits\ for\ teenagers|magic\ credit\ benefit\ for\ adults|magic\ credit\ benefits\ for\ adults|magic\ credit\ benefit\ for\ women|magic\ credit\ benefits\ for\ women|magic\ credit\ benefit\ for\ men|magic\ credit\ benefits\ for\ men|magic\ credit\ benefit\ for\ girls|magic\ credit\ benefits\ for\ girls|magic\ credit\ benefit\ for\ boys|magic\ credit\ benefits\ for\ boys|magic\ credit\ benefit\ ticket|magic\ credit\ benefits\ ticket|magic\ credit\ benefits\ voucher|magic\ credit\ benefit\ membership|magic\ credit\ benefits\ membership|magic\ credit\ benefit\ subscription|magic\ credit\ benefits\ subscription|magic\ credit\ benefit\ \$1500|magic\ credit\ benefits\ \$1500|magic\ credit\ benefit\ worth\ \$1500|magic\ credit\ benefits\ worth\ \$1500|magic\ credit\ benefit\ up\ to\ \$1500|magic\ credit\ benefits\ up\ to\ \$1500|magic\ credit\ benefit\ \$225|magic\ credit\ benefits\ \$225|magic\ credit\ benefit\ \$275|magic\ credit\ benefits\ \$275|magic\ credit\ benefit\ is\ included|magic\ credit\ benefits\ are\ included|magic\ credit\ benefit\ is\ provided|magic\ credit\ benefits\ are\ provided|magic\ credit\ benefit\ \-\ included|magic\ credit\ benefits\ \-\ included|magic\ credit\ benefit\ \-\ provided|magic\ credit\ benefits\ \-\ provided|a\ monthly\ magic\ credit\ benefit|a\ monthly\ magic\ credit\ benefits|the\ monthly\ magic\ credit\ benefit|magic\ credit\ benefit\ per\ month|magic\ credit\ benefits\ per\ month|magic\ credit\ benefit\ per\ year|magic\ credit\ benefits\ per\ year|magic\ credit\ benefit\ \(worth\ \$100\)|magic\ credit\ benefits\ \(worth\ \$100\)|magic\ credit\ benefit\ \&\ more|magic\ credit\ benefits\ \&\ more|magic\ credit\ benefit\ from\ day\ one|magic\ credit\ benefits\ from\ day\ one|magic\ credit\ benefit\ for\ every\ employee|magic\ credit\ benefits\ for\ every\ employee|magic\ credit\ benefit\ for\ each\ employee|magic\ credit\ benefits\ for\ each\ employee|magic\ credit\ benefit\ for\ every\ worker|magic\ credit\ benefits\ for\ every\ worker|magic\ credit\ benefit\ for\ each\ worker|magic\ credit\ benefits\ for\ each\ worker|magic\ credit\ benefit\ for\ employee|magic\ credit\ benefits\ for\ employee|magic\ credit\ benefit\ for\ worker|magic\ credit\ benefits\ for\ worker|magic\ credit\ benefit\ for\ all\ the\ staff|magic\ credit\ benefits\ for\ all\ the\ staff|magic\ credit\ benefit\ for\ all\ the\ employees|magic\ credit\ benefits\ for\ all\ the\ employees|magic\ credit\ benefit\ perks|magic\ credit\ benefits\ perks|magic\ credit\ benefit\ weekly|magic\ credit\ benefits\ weekly|magic\ credit\ benefit\ \$700|magic\ credit\ benefits\ \$700|magic\ credit\ benefit\ \$500|magic\ credit\ benefits\ \$500|magic\ credit\ benefit\ worth\ \$950|magic\ credit\ benefits\ worth\ \$950|magic\ credit\ benefit\ worth\ \$700|magic\ credit\ benefits\ worth\ \$700|magic\ credit\ benefit\ up\ to\ \$700|magic\ credit\ benefits\ up\ to\ \$700|magic\ credit\ benefit\ for\ sons|magic\ credit\ benefits\ for\ sons|magic\ credit\ benefit\ for\ daughters|magic\ credit\ benefits\ for\ daughters|magic\ credit\ benefit\ for\ siblings|magic\ credit\ benefits\ for\ siblings|magic\ credit\ benefit\ for\ brothers|magic\ credit\ benefits\ for\ brothers|magic\ credit\ benefit\ for\ sisters|magic\ credit\ benefits\ for\ sisters|magic\ credit\ benefit\ for\ husbands|magic\ credit\ benefits\ for\ husbands|magic\ credit\ benefit\ for\ wives|magic\ credit\ benefits\ for\ wives|magic\ credit\ benefit\ for\ grandchildren|magic\ credit\ benefits\ for\ grandchildren|magic\ credit\ benefit\ for\ nieces|magic\ credit\ benefits\ for\ nieces|magic\ credit\ benefit\ for\ nephews|magic\ credit\ benefits\ for\ nephews|magic\ credit\ benefit\ for\ uncles|magic\ credit\ benefits\ for\ uncles|magic\ credit\ benefit\ for\ aunts|magic\ credit\ benefits\ for\ aunts|magic\ credit\ benefit\ for\ cousins|magic\ credit\ benefits\ for\ cousins|magic\ credit\ benefit\ wallet|magic\ credit\ benefits\ wallet|magic\ credit\ benefit\ gift|magic\ credit\ benefits\ gift|magic\ credit\ benefit\ coupon|magic\ credit\ benefits\ coupon|magic\ credit\ benefit\ deal|magic\ credit\ benefits\ deal|magic\ credit\ benefit\ credit\ card|magic\ credit\ benefits\ credit\ card|magic\ credit\ benefit\ gift\ card|magic\ credit\ benefits\ gift\ card|magic\ credit\ benefit\ \$2000|magic\ credit\ benefits\ \$2000|magic\ credit\ benefit\ worth\ \$2000|magic\ credit\ benefits\ worth\ \$2000|magic\ credit\ benefit\ up\ to\ \$2000|magic\ credit\ benefits\ up\ to\ \$2000|magic\ credit\ benefit\ \$325|magic\ credit\ benefits\ \$325|magic\ credit\ benefit\ \$375|magic\ credit\ benefits\ \$375|magic\ credit\ benefit…|magic\ credit\ benefits…|magic\ credit\ benefit\ …|magic\ credit\ benefits\ …|magic\ credit\ benefit\-|magic\ credit\ benefits\-|magic\ credit\ benefit\ \-|magic\ credit\ benefits\ \-|magic\ credit\ benefit–|magic\ credit\ benefits–|magic\ credit\ benefit—|magic\ credit\ benefits—|magic\ credit\ benefit\ wallet\ for\ employees|magic\ credit\ benefits\ wallet\ for\ employees|magic\ credit\ benefit\ wallet\ for\ staff|magic\ credit\ benefits\ wallet\ for\ staff|magic\ credit\ benefit\ for\ in\-laws|magic\ credit\ benefits\ for\ in\-laws|magic\ credit\ benefit\ for\ stepchildren|magic\ credit\ benefits\ for\ stepchildren|magic\ credit\ benefit\ for\ stepkids|magic\ credit\ benefits\ for\ stepkids|magic\ credit\ benefit\ for\ foster\ children|magic\ credit\ benefits\ for\ foster\ children|magic\ credit\ benefit\ for\ adopted\ children|magic\ credit\ benefits\ for\ adopted\ children|magic\ credit\ benefit\ for\ godchildren|magic\ credit\ benefits\ for\ godchildren|magic\ credit\ benefit\ for\ grandsons|magic\ credit\ benefits\ for\ grandsons|magic\ credit\ benefit\ for\ granddaughters|magic\ credit\ benefits\ for\ granddaughters|magic\ credit\ benefit\ for\ great\-grandchildren|magic\ credit\ benefits\ for\ great\-grandchildren|magic\ credit\ benefit\ for\ parents\-in\-law|magic\ credit\ benefits\ for\ parents\-in\-law|magic\ credit\ benefit\ for\ mothers\-in\-law|magic\ credit\ benefits\ for\ mothers\-in\-law|magic\ credit\ benefit\ for\ fathers\-in\-law|magic\ credit\ benefits\ for\ fathers\-in\-law|magic\ credit\ benefit\ for\ sisters\-in\-law|magic\ credit\ benefits\ for\ sisters\-in\-law|magic\ credit\ benefit\ for\ brothers\-in\-law|magic\ credit\ benefits\ for\ brothers\-in\-law|magic\ credit\ benefit\ check|magic\ credit\ benefits\ check|magic\ credit\ benefit\ payout|magic\ credit\ benefits\ payout|magic\ credit\ benefit\ app|magic\ credit\ benefits\ app|magic\ credit\ benefit\ portal|magic\ credit\ benefits\ portal|magic\ credit\ benefit\ account|magic\ credit\ benefits\ account|magic\ credit\ benefit\ balance|magic\ credit\ benefits\ balance|magic\ credit\ benefit\ \$2500|magic\ credit\ benefits\ \$2500|magic\ credit\ benefit\ worth\ \$2500|magic\ credit\ benefits\ worth\ \$2500|magic\ credit\ benefit\ up\ to\ \$2500|magic\ credit\ benefits\ up\ to\ \$2500|magic\ credit\ benefit\ \$100|magic\ credit\ benefits\ \$100|magic\ credit\ benefit\ \$425|magic\ credit\ benefits\ \$425|magic\ credit\ benefit\ \$475|magic\ credit\ benefits\ \$475|magic\ credit\ benefit\ each\ month|magic\ credit\ benefits\ each\ month|magic\ credit\ benefit\ every\ month|magic\ credit\ benefits\ every\ month|magic\ credit\ benefit\ each\ year|magic\ credit\ benefits\ each\ year|magic\ credit\ benefit\ every\ year|magic\ credit\ benefits\ every\ year|magic\ credit\ benefit\ each\ week|magic\ credit\ benefits\ each\ week|magic\ credit\ benefit\ every\ week|magic\ credit\ benefits\ every\ week|magic\ credit\ benefit\ each\ day|magic\ credit\ benefits\ each\ day|magic\ credit\ benefit\ every\ day|magic\ credit\ benefits\ every\ day|magic\ credit\ benefit\ per\ week|magic\ credit\ benefits\ per\ week|magic\ credit\ benefit\ per\ day|magic\ credit\ benefits\ per\ day|magic\ credit\ benefit;|magic\ credit\ benefits;|magic\ credit\ benefit,|magic\ credit\ benefits,|magic\ credit\ benefit\ check\ for\ employees|magic\ credit\ benefits\ check\ for\ employees|magic\ credit\ benefit\ account\ for\ staff|magic\ credit\ benefits\ account\ for\ staff|free\ magic\ credit\ benefits\ for\ all\ staff|free\ magic\ credit\ benefit\ for\ all\ employees|free\ magic\ credit\ benefits\ for\ all\ employees|free\ magic\ credit\ benefits\ for\ team|free\ magic\ credit\ benefit\ for\ volunteers|free\ magic\ credit\ benefits\ for\ volunteers|free\ magic\ credit\ benefit\ for\ workers|free\ magic\ credit\ benefits\ for\ workers|free\ magic\ credit\ benefit\ for\ everyone|free\ magic\ credit\ benefits\ for\ everyone|free\ magic\ credit\ benefit\ for\ team\ members|free\ magic\ credit\ benefits\ for\ team\ members|free\ magic\ credit\ benefit\ for\ colleagues|free\ magic\ credit\ benefits\ for\ colleagues|includes\ magic\ credit\ benefit\ for\ staff|includes\ magic\ credit\ benefits\ for\ staff|includes\ magic\ credit\ benefit\ for\ employees|includes\ magic\ credit\ benefits\ for\ employees|includes\ magic\ credit\ benefit\ for\ all\ staff|includes\ magic\ credit\ benefits\ for\ all\ staff|includes\ magic\ credit\ benefit\ for\ all\ employees|includes\ magic\ credit\ benefits\ for\ all\ employees|includes\ magic\ credit\ benefit\ for\ team|includes\ magic\ credit\ benefits\ for\ team|includes\ magic\ credit\ benefit\ for\ volunteers|includes\ magic\ credit\ benefits\ for\ volunteers|includes\ magic\ credit\ benefit\ for\ workers|includes\ magic\ credit\ benefits\ for\ workers|includes\ magic\ credit\ benefit\ for\ everyone|includes\ magic\ credit\ benefits\ for\ everyone|includes\ magic\ credit\ benefit\ for\ team\ members|includes\ magic\ credit\ benefits\ for\ team\ members|includes\ magic\ credit\ benefit\ for\ colleagues|includes\ magic\ credit\ benefits\ for\ colleagues|with\ magic\ credit\ benefit\ for\ staff|with\ magic\ credit\ benefits\ for\ staff|with\ magic\ credit\ benefit\ for\ employees|with\ magic\ credit\ benefits\ for\ employees|with\ magic\ credit\ benefit\ for\ all\ staff|with\ magic\ credit\ benefits\ for\ all\ staff|with\ magic\ credit\ benefit\ for\ all\ employees|with\ magic\ credit\ benefits\ for\ all\ employees|with\ magic\ credit\ benefit\ for\ team|with\ magic\ credit\ benefits\ for\ team|with\ magic\ credit\ benefit\ for\ volunteers|with\ magic\ credit\ benefits\ for\ volunteers|with\ magic\ credit\ benefit\ for\ workers|with\ magic\ credit\ benefits\ for\ workers|with\ magic\ credit\ benefit\ for\ everyone|with\ magic\ credit\ benefits\ for\ everyone|with\ magic\ credit\ benefit\ for\ team\ members|with\ magic\ credit\ benefits\ for\ team\ members|with\ magic\ credit\ benefit\ for\ colleagues|with\ magic\ credit\ benefits\ for\ colleagues|our\ magic\ credit\ benefits\ for\ employees|our\ magic\ credit\ benefit\ for\ all\ staff|our\ magic\ credit\ benefits\ for\ all\ staff|our\ magic\ credit\ benefit\ for\ all\ employees|our\ magic\ credit\ benefits\ for\ all\ employees|our\ magic\ credit\ benefits\ for\ team|our\ magic\ credit\ benefit\ for\ volunteers|our\ magic\ credit\ benefits\ for\ volunteers|our\ magic\ credit\ benefit\ for\ workers|our\ magic\ credit\ benefits\ for\ workers|our\ magic\ credit\ benefit\ for\ everyone|our\ magic\ credit\ benefits\ for\ everyone|our\ magic\ credit\ benefit\ for\ team\ members|our\ magic\ credit\ benefits\ for\ team\ members|our\ magic\ credit\ benefit\ for\ colleagues|our\ magic\ credit\ benefits\ for\ colleagues|your\ magic\ credit\ benefits\ for\ staff|your\ magic\ credit\ benefit\ for\ employees|your\ magic\ credit\ benefits\ for\ employees|your\ magic\ credit\ benefit\ for\ all\ staff|your\ magic\ credit\ benefits\ for\ all\ staff|your\ magic\ credit\ benefit\ for\ all\ employees|your\ magic\ credit\ benefits\ for\ all\ employees|your\ magic\ credit\ benefit\ for\ team|your\ magic\ credit\ benefits\ for\ team|your\ magic\ credit\ benefit\ for\ volunteers|your\ magic\ credit\ benefits\ for\ volunteers|your\ magic\ credit\ benefit\ for\ workers|your\ magic\ credit\ benefits\ for\ workers|your\ magic\ credit\ benefit\ for\ everyone|your\ magic\ credit\ benefits\ for\ everyone|your\ magic\ credit\ benefit\ for\ team\ members|your\ magic\ credit\ benefits\ for\ team\ members|your\ magic\ credit\ benefit\ for\ colleagues|your\ magic\ credit\ benefits\ for\ colleagues|magic\ credit\ benefit\ for\ widows|magic\ credit\ benefits\ for\ widows|magic\ credit\ benefit\ for\ widowers|magic\ credit\ benefits\ for\ widowers|magic\ credit\ benefit\ for\ orphans|magic\ credit\ benefits\ for\ orphans|magic\ credit\ benefit\ for\ foster\ parents|magic\ credit\ benefits\ for\ foster\ parents|magic\ credit\ benefit\ for\ single\ parents|magic\ credit\ benefits\ for\ single\ parents|magic\ credit\ benefit\ for\ new\ parents|magic\ credit\ benefits\ for\ new\ parents|magic\ credit\ benefit\ for\ expecting\ mothers|magic\ credit\ benefits\ for\ expecting\ mothers|magic\ credit\ benefit\ for\ pregnant\ women|magic\ credit\ benefits\ for\ pregnant\ women|magic\ credit\ benefit\ helpline|magic\ credit\ benefits\ helpline|magic\ credit\ benefit\ hotline|magic\ credit\ benefits\ hotline|magic\ credit\ benefit\ center|magic\ credit\ benefits\ center|magic\ credit\ benefit\ centre|magic\ credit\ benefits\ centre|magic\ credit\ benefit\ office|magic\ credit\ benefits\ office|magic\ credit\ benefit\ desk|magic\ credit\ benefits\ desk|magic\ credit\ benefit\ line|magic\ credit\ benefits\ line|magic\ credit\ benefit\ \$3000|magic\ credit\ benefits\ \$3000|magic\ credit\ benefit\ worth\ \$3000|magic\ credit\ benefits\ worth\ \$3000|magic\ credit\ benefit\ up\ to\ \$3000|magic\ credit\ benefits\ up\ to\ \$3000|magic\ credit\ benefit\ \$525|magic\ credit\ benefits\ \$525|magic\ credit\ benefit\ \$575|magic\ credit\ benefits\ \$575|magic\ credit\ benefit\ twice\ a\ month|magic\ credit\ benefits\ twice\ a\ month|magic\ credit\ benefit\ twice\ a\ year|magic\ credit\ benefits\ twice\ a\ year|magic\ credit\ benefit\ once\ a\ month|magic\ credit\ benefits\ once\ a\ month|magic\ credit\ benefit\ once\ a\ year|magic\ credit\ benefits\ once\ a\ year|magic\ credit\ benefit\.\.|magic\ credit\ benefits\.\.|free\ magic\-credit\ benefit|free\ magic\-credit\ benefits|includes\ magic\-credit\ benefit|includes\ magic\-credit\ benefits|with\ magic\-credit\ benefit|with\ magic\-credit\ benefits|our\ magic\-credit\ benefit|our\ magic\-credit\ benefits|your\ magic\-credit\ benefit|your\ magic\-credit\ benefits|a\ magic\-credit\ benefits|the\ magic\-credit\ benefit|monthly\ magic\-credit\ benefit|monthly\ magic\-credit\ benefits|annual\ magic\-credit\ benefit|annual\ magic\-credit\ benefits|generous\ magic\-credit\ benefit|generous\ magic\-credit\ benefits|paid\ magic\-credit\ benefit|paid\ magic\-credit\ benefits|magic\-credit\ benefits\ for\ employees|magic\-credit\ benefits\ for\ all\ staff|magic\-credit\ benefits\ for\ all\ employees|magic\-credit\ benefits\ for\ team|magic\-credit\ benefit\ for\ volunteers|magic\-credit\ benefits\ for\ volunteers|magic\-credit\ benefit\ for\ workers|magic\-credit\ benefits\ for\ workers|magic\-credit\ benefit\ for\ everyone|magic\-credit\ benefits\ for\ everyone|magic\-credit\ benefit\ for\ team\ members|magic\-credit\ benefits\ for\ team\ members|magic\-credit\ benefit\ for\ colleagues|magic\-credit\ benefits\ for\ colleagues|magic\-credit\ benefit\ for\ contractors|magic\-credit\ benefits\ for\ contractors|magic\-credit\ benefit\ for\ interns|magic\-credit\ benefits\ for\ interns|magic\-credit\ benefit\ package|magic\-credit\ benefits\ package|magic\-credit\ benefit\ scheme|magic\-credit\ benefits\ scheme|magic\-credit\ benefit\ policy|magic\-credit\ benefits\ policy|magic\-credit\ benefit\ perk|magic\-credit\ benefits\ perk|magic\-credit\ benefit\ options|magic\-credit\ benefits\ options|magic\ credit\ benefit\ \$3500|magic\ credit\ benefits\ \$3500|magic\ credit\ benefit\ worth\ \$3500|magic\ credit\ benefits\ worth\ \$3500|magic\ credit\ benefit\ up\ to\ \$3500|magic\ credit\ benefits\ up\ to\ \$3500|magic\ credit\ benefit\ \$625|magic\ credit\ benefits\ \$625|magic\ credit\ benefit\ \$675|magic\ credit\ benefits\ \$675|magic\ credit\ benefit\ for\ stepparents|magic\ credit\ benefits\ for\ stepparents|magic\ credit\ benefit\ for\ stepmothers|magic\ credit\ benefits\ for\ stepmothers|magic\ credit\ benefit\ for\ stepfathers|magic\ credit\ benefits\ for\ stepfathers|magic\ credit\ benefit\ for\ godparents|magic\ credit\ benefits\ for\ godparents|magic\ credit\ benefit\ for\ godmothers|magic\ credit\ benefits\ for\ godmothers|magic\ credit\ benefit\ for\ godfathers|magic\ credit\ benefits\ for\ godfathers|magic\ credit\ benefit\ for\ boyfriends|magic\ credit\ benefits\ for\ boyfriends|magic\ credit\ benefit\ for\ girlfriends|magic\ credit\ benefits\ for\ girlfriends|magic\ credit\ benefit\ marketplace|magic\ credit\ benefits\ marketplace|magic\ credit\ benefit\ store|magic\ credit\ benefits\ store|magic\ credit\ benefit\ shop|magic\ credit\ benefits\ shop|magic\ credit\ benefit\ catalog|magic\ credit\ benefits\ catalog|magic\ credit\ benefit\ catalogue|magic\ credit\ benefits\ catalogue|magic\ credit\ benefit\ directory|magic\ credit\ benefits\ directory|magic\ credit\ benefit\ guide|magic\ credit\ benefits\ guide|magic\ credit\ benefit\ handbook|magic\ credit\ benefits\ handbook|magic\ credit\ benefit\ every\ other\ month|magic\ credit\ benefits\ every\ other\ month|magic\ credit\ benefit\ every\ other\ year|magic\ credit\ benefits\ every\ other\ year|magic\ credit\ benefit\ every\ other\ week|magic\ credit\ benefits\ every\ other\ week|magic\ credit\ benefit\ twice\ weekly|magic\ credit\ benefits\ twice\ weekly|magic\ credit\ benefit\ twice\ monthly|magic\ credit\ benefits\ twice\ monthly|magic\ credit\ benefit\ twice\ yearly|magic\ credit\ benefits\ twice\ yearly|magic\ credit\ benefit\ once\ weekly|magic\ credit\ benefits\ once\ weekly|magic\ credit\ benefits\.\.\.)[.!)]?$/.test(x));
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
