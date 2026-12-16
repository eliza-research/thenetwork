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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:samba\ credit\ benefit|samba\ credit\ benefit\ program|samba\ credit\ provided\ benefit|samba\ credit\ allowance\ benefit|samba\ credit\ stipend\ benefit|samba\ credit\ coverage\ benefit|samba\ credit\ perk\ benefit\ program|samba\ credit\ access\ benefit\ program|samba\ credit\ benefit\ provided|employee\ samba\ credit\ benefit|samba\ credit\ benefit\ program\ provided|samba\ credit\ benefits|samba\ credit\ benefit\ included|samba\ credit\ benefit\ package|includes\ samba\ credit\ benefit|free\ samba\ credit\ benefit|samba\ credit\ benefit\-program|samba\-credit\ benefit\-program|samba\ credit\ benefit\ plan|samba\ credit\ benefit\ offered|samba\ credit\ benefits\ program|samba\ credit\-benefit|samba\-credit\ benefit|samba\-credit\-benefit|samba\ credit\-benefit\ program|samba\ credit\ benefits\ package|employee\ samba\ credit\ benefits|samba\ credit\ benefits\ included|samba\-credit\ benefits|samba\ credit\ benefits\ plan|samba\ credit\ benefits\ offered|includes\ samba\ credit\ benefits|free\ samba\ credit\ benefits|a\ samba\ credit\ benefit|the\ samba\ credit\ benefit|\(samba\ credit\ benefit\)|samba\ credit\ benefit\?|samba\ credit\ benefit:|samba\ credit\ benefits\ program\ provided|samba–credit\ benefit|a\ samba\ credit\ benefits|the\ samba\ credit\ benefits|free\ samba\ credit\ benefits\ program|includes\ samba\ credit\ benefit\ program|free\ samba\ credit\ benefit\ program|samba\ credit\ benefit\ available|samba\ credit\ benefits\ available|employee\ samba\ credit\ benefits\ program|our\ samba\ credit\ benefit|with\ samba\ credit\ benefit|samba\ credit–benefit|samba\ credit\ benefit\ for\ employees|samba\ credit\ benefits\ for\ employees|samba\ credit\ benefit\ for\ all\ employees|samba\ credit\ benefits\ for\ all\ employees|samba\ credit\ benefit\ for\ staff|samba\ credit\ benefits\ for\ staff|samba\ credit\ benefit\ for\ all\ staff|samba\ credit\ benefits\ for\ all\ staff|samba—credit\ benefit|samba\ credit—benefit|samba—credit\ benefits|samba\ credit—benefits|samba–credit\ benefits|samba\ credit–benefits|samba\ credit\-benefits|samba\-credit\-benefits|samba\ credit\-benefits\ program|samba\-credit\ benefits\ program|samba\-credit\ benefit\ program|samba\-credit\ benefit\ plan|samba\-credit\ benefits\ plan|samba\ credit\ benefit\ programs|samba\ credit\ benefits\ programs|samba\ credit\ benefits\-program|samba–credit\ benefit\ program|samba—credit\ benefit\ program|a\ samba\ credit\ benefit\ program|the\ samba\ credit\ benefit\ program|a\ samba\ credit\ benefits\ program|samba–credit–benefit|samba–credit–benefits|samba—credit—benefit|samba\ credit\ benefit\ for\ team|samba\ credit\ benefits\ for\ team|samba\ credit\ benefit\ for\ the\ team|samba\ credit\ benefits\ for\ the\ team|including\ samba\ credit\ benefit|including\ samba\ credit\ benefits|includes\ a\ samba\ credit\ benefit|includes\ the\ samba\ credit\ benefit|including\ a\ samba\ credit\ benefit|including\ the\ samba\ credit\ benefit|your\ samba\ credit\ benefit|samba\ credit\ benefit\ packages|samba\ credit\ benefit\ plans|samba\ credit\ benefits\ packages|samba\ credit\ benefits\ plans|samba\ credit\ benefit\ for\ everyone|samba\ credit\ benefits\ for\ everyone|samba\ credit\ benefit\ for\ members|samba\ credit\ benefit\ for\ workers|samba—credit—benefits|samba\ credit\ benefit\ for\ team\ members|samba\ credit\ benefits\ for\ team\ members|samba\ credit\ benefit\ for\ colleagues|samba\ credit\ benefits\ for\ colleagues|samba\ credit\ benefit\ for\ teammates|samba\ credit\ benefits\ for\ teammates|samba\ credit\ benefits\ for\ workers|samba\ credit\ benefit\ for\ all\ workers|samba\ credit\ benefit\ for\ personnel|samba\ credit\ benefits\ for\ personnel|samba\ credit\ benefits\ for\ all\ workers|samba\ credit\ benefit\ for\ all\ colleagues|samba\ credit\ benefits\ for\ all\ colleagues|samba\ credit\ benefit\ for\ all\ teammates|samba\ credit\ benefits\ for\ all\ teammates|samba\ credit\ benefit\ for\ all\ personnel|samba\ credit\ benefits\ for\ all\ personnel|samba\ credit\ benefits\ for\ all\ members|samba\ credit\ benefit\ for\ all\ members|samba\ credit\ benefit\ program\ for\ employees|samba\ credit\ benefits\ program\ for\ employees|samba\ credit\ benefit\ plan\ for\ staff|samba\ credit\ benefits\ plan\ for\ staff|samba\ credit\ benefit\ program\ for\ staff|samba\ credit\ benefit\ plan\ for\ employees|samba\ credit\ benefits\ program\ for\ staff|samba\ credit\ benefits\ plan\ for\ employees|samba\ credit\ benefit\ for\ our\ staff|samba\ credit\ benefits\ for\ our\ staff|samba\ credit\ benefit\ for\ our\ team|samba\ credit\ benefits\ for\ our\ team|samba\ credit\ benefit\ for\ our\ employees|employee\ samba\ credit\ benefit\ program|employee\ samba\ credit\ benefit\ plan|employees\ samba\ credit\ benefit\ program|staff\ samba\ credit\ benefit\ program|monthly\ samba\ credit\ benefit|monthly\ samba\ credit\ benefits|monthly\ samba\ credit\ benefit\ program|monthly\ samba\ credit\ benefits\ program|monthly\ samba\ credit\ benefit\ plan|monthly\ samba\ credit\ benefits\ plan|free\ samba\ credit\ benefit\ plan|free\ samba\ credit\ benefits\ plan|samba\ credit\ benefit\ plan\ provided|samba\ credit\ benefits\ plan\ provided|samba\ credit\ benefit\ package\ provided|our\ samba\ credit\ benefits|samba\-credit\ benefit\ for\ staff|samba\-credit\ benefits\ for\ staff|samba\-credit\ benefit\ for\ employees|samba\-credit\ benefit\ for\ team|samba\-credit\ benefit\ for\ all\ employees|samba\-credit\ benefit\ for\ all\ staff|samba\ credit\ benefit\ for\ contractors|samba\ credit\ benefits\ for\ contractors|samba\ credit\ benefit\ scheme|samba\ credit\ benefits\ scheme|a\ samba\-credit\-benefit|a\ samba\-credit\ benefit|a\ samba\ credit\-benefit|the\ samba\-credit\-benefit|the\ samba\-credit\ benefits|the\ samba\ credit\-benefits|the\ samba\-credit\-benefits|samba\-credit\ benefits\ programs|samba\-credit\-benefits\ programs|samba\ credit\-benefits\ programs|annual\ samba\ credit\ benefit|annual\ samba\ credit\ benefits|annual\ samba\ credit\ benefit\ program|annual\ samba\ credit\ benefit\ plan|samba\ credit\ benefit\ for\ interns|samba\ credit\ benefits\ for\ interns|samba\ credit\ benefit\ program\ for\ interns|generous\ samba\ credit\ benefit|generous\ samba\ credit\ benefits|samba\ credit\ benefit\ for\ you|samba\ credit\ benefits\ for\ you|with\ a\ samba\ credit\ benefit|with\ a\ samba\ credit\ benefits|samba\ credit\ benefit\ program\ for\ team|samba\ credit\ benefits\ program\ for\ team|samba\ credit\ benefit\ plan\ for\ team|samba\ credit\ benefits\ plan\ for\ team|samba\ credit\ benefit\ program\ for\ the\ team|samba\ credit\ benefit\ plan\ for\ the\ team|samba\ credit\ benefit\ program\ for\ our\ team|samba\ credit\ benefit\ plan\ for\ our\ team|samba\ credit\ benefit\ package\ for\ team|samba\ credit\ benefits\ package\ for\ team|samba\ credit\ benefit\ programs\ for\ team|samba\ credit\ benefit\ plans\ for\ team|samba\ credit\ benefit\ for\ new\ hires|samba\ credit\ benefits\ for\ new\ hires|samba\ credit\ benefit\ program\ for\ new\ hires|quarterly\ samba\ credit\ benefit|quarterly\ samba\ credit\ benefits|quarterly\ samba\ credit\ benefit\ program|quarterly\ samba\ credit\ benefit\ plan|samba\ credits\ benefit|samba\ credits\ benefits|samba\ credit\ benefit\ monthly|samba\ credit\ benefits\ monthly|wellness\ samba\ credit\ benefit|samba\ credit\ benefit\.\.\.|samba\ credit\ benefit\ program\ for\ all\ employees|samba\ credit\ benefit\ plan\ for\ all\ staff|samba\ credit\ benefit\ package\ for\ employees|samba\ credit\ benefit\ program\ for\ contractors|samba\ credit\ benefit\ scheme\ for\ employees|samba\ credit\ benefit\ for\ all\ team\ members|samba\ credit\ benefit\ available\ for\ employees|samba\ credit\ benefit\ included\ for\ staff|samba\ credit\ benefit\ stipend|samba\ credit\ benefit\ of\ \$100|samba\ credit\ benefits\ program\ for\ all\ employees|samba\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ samba\ credit\ benefit|free\ monthly\ samba\ credit\ benefits|monthly\ free\ samba\ credit\ benefit|free\ weekly\ samba\ credit\ benefit|free\ annual\ samba\ credit\ benefit|free\ quarterly\ samba\ credit\ benefit|weekly\ samba\ credit\ benefit|weekly\ samba\ credit\ benefits|daily\ samba\ credit\ benefit|daily\ samba\ credit\ benefits|generous\ samba\ credit\ benefit\ program|generous\ samba\ credit\ benefits\ program|generous\ samba\ credit\ benefit\ plan|generous\ samba\ credit\ benefit\ package|monthly\ samba\ credit\ benefit\ package|monthly\ samba\ credit\ benefits\ package|annual\ samba\ credit\ benefit\ package|quarterly\ samba\ credit\ benefit\ package|weekly\ samba\ credit\ benefit\ package|monthly\ samba\ credit\ stipend\ benefit|samba\ credit\ benefit\ entitlement|samba\ credit\ benefits\ entitlement|samba\ credit\ benefit\ offer|samba\ credit\ benefits\ offer|samba\ credit\ benefit\ perk|samba\ credit\ benefits\ perk|samba\ credit\ benefit\ available\ for\ staff|samba\ credit\ benefit\ \(included\)|samba\ credit\ benefits\ \(included\)|free\ samba\ credit\ benefit\ for\ staff|free\ samba\ credit\ benefits\ for\ staff|free\ samba\ credit\ benefit\ for\ employees|free\ samba\ credit\ benefits\ for\ employees|free\ samba\ credit\ benefit\ for\ team|free\ samba\ credit\ benefit\ for\ all\ staff|free\ samba\ credit\ benefit\ for\ our\ staff|free\ samba\ credit\ benefit\ for\ our\ team|our\ samba\ credit\ benefit\ program|our\ samba\ credit\ benefits\ program|our\ samba\ credit\ benefit\ plan|our\ samba\ credit\ benefits\ plan|our\ samba\ credit\ benefit\ package|our\ samba\ credit\ benefits\ package|your\ samba\ credit\ benefit\ program|your\ samba\ credit\ benefit\ plan|samba\ credit\ benefit\ for\ remote\ staff|samba\ credit\ benefits\ for\ remote\ staff|samba\ credit\ benefit\ for\ remote\ employees|samba\ credit\ benefits\ for\ remote\ employees|samba\ credit\ benefit\ for\ remote\ team|samba\ credit\ benefit\ for\ remote\ workers|samba\ credit\ benefit\ for\ remote\ team\ members|remote\ samba\ credit\ benefit|remote\ samba\ credit\ benefits|remote\ samba\ credit\ benefit\ program|samba\ credit\ benefit\ for\ hybrid\ staff|samba\ credit\ benefit\ for\ hybrid\ employees|hybrid\ samba\ credit\ benefit|samba\ credit\ benefit\ for\ on\-site\ staff|staff\ samba\ credit\ benefit|staff\ samba\ credit\ benefits|samba\ credit\ benefit\ schemes|samba\ credit\ benefits\ schemes|samba\ credit\ benefit\ of\ \$50|samba\ credit\ benefits\ of\ \$50|samba\ credit\ benefit\ of\ \$25|samba\ credit\ benefit\ of\ \$200|monthly\ free\ samba\ credit\ benefits|free\ monthly\ samba\ credit\ benefit\ program|with\ samba\ credit\ benefits|with\ the\ samba\ credit\ benefit|with\ the\ samba\ credit\ benefits|our\ samba\ credit\ benefit\ for\ staff|our\ samba\ credit\ benefits\ for\ staff|our\ samba\ credit\ benefit\ for\ employees|our\ samba\ credit\ benefit\ for\ team|your\ samba\ credit\ benefit\ for\ staff|samba\ credit\ benefits\ provided|samba\ credit\ benefit\ provided\ for\ staff|weekly\ samba\ credit\ benefit\ program|weekly\ samba\ credit\ benefits\ program|weekly\ samba\ credit\ benefit\ plan|daily\ samba\ credit\ benefit\ program|samba\ credit\ benefit\ for\ part\-timers|samba\ credit\ benefits\ for\ part\-timers|samba\ credit\ benefit\ for\ part\-time\ staff|samba\ credit\ benefit\ for\ full\-time\ staff|complimentary\ samba\ credit\ benefit|complimentary\ samba\ credit\ benefits|samba\ credit\ benefit\ for\ vendors|samba\ credit\ benefits\ for\ vendors|samba\ credit\ benefit\ onsite|samba\ credit\ benefits\ onsite|samba\ credit\ benefit\ on\-site|samba\ credit\ benefit\ for\ seasonal\ staff|samba\ credit\ benefits\ for\ seasonal\ staff|samba\ credit\ benefit\ for\ temporary\ staff|samba\ credit\ benefits\ for\ temporary\ staff|samba\ credit\ benefit\ for\ contract\ staff|samba\ credit\ benefits\ for\ contract\ staff|samba\ credit\ benefits\ for\ on\-site\ staff|samba\ credit\ benefits\ for\ on\-site\ employees|samba\ credit\ benefits\ for\ hybrid\ staff|samba\ credit\ benefits\ for\ hybrid\ employees|samba\ credit\ benefit\ for\ hybrid\ team|samba\ credit\ benefits\ for\ hybrid\ team|samba\ credit\ benefits\ for\ remote\ workers|samba\ credit\ benefit\ for\ on\-site\ team|samba\ credit\ benefits\ for\ on\-site\ team|samba\ credit\ benefit\ for\ on\-site\ workers|samba\ credit\ benefits\ for\ on\-site\ workers|samba\ credit\ benefit\ included\ for\ everyone|samba\ credit\ benefits\ included\ for\ everyone|samba\ credit\ benefit\ \(free\)|samba\ credit\ benefits\ \(free\)|samba\ credit\ benefit\ for\ seasonal\ employees|samba\ credit\ benefit\ for\ temporary\ employees|seasonal\ samba\ credit\ benefit|temporary\ samba\ credit\ benefit|samba\ credit\ benefit\ for\ seasonal\ workers|samba\ credit\ benefits\ for\ seasonal\ workers|samba\ credit\ benefit\ for\ contract\ workers|samba\ credit\ benefits\ for\ contract\ workers|samba\ credit\ benefit\ for\ hybrid\ workers|samba\ credit\ benefits\ for\ hybrid\ workers|samba\ credit\ benefit\ options|samba\ credit\ benefits\ options|samba\ credit\ benefit\ option|samba\ credit\ benefit\ for\ volunteers|samba\ credit\ benefits\ for\ volunteers|samba\ credit\ benefits\?|samba\ credit\ benefits:|samba\ credit\ benefits\.|samba\ credit\ benefits!|samba\ credit\ benefits\)|samba\ credit\ benefit\ included\ for\ all|employees\ samba\ credit\ benefit|employees\ samba\ credit\ benefits|a\ samba\ credit\ benefit\ for\ employees|a\ samba\ credit\ benefit\ for\ staff|the\ samba\ credit\ benefit\ for\ employees|the\ samba\ credit\ benefit\ for\ staff|samba\ credit\ benefit\ for\ the\ whole\ team|samba\ credit\ benefits\ for\ the\ whole\ team|samba\ credit\ benefit\ for\ everybody|samba\ credit\ benefits\ for\ everybody|paid\ samba\ credit\ benefit|paid\ samba\ credit\ benefits|samba\ credit\ benefit\ reimbursement|samba\ credit\ benefits\ reimbursement|samba\ credit\ benefit\ for\ new\ staff|samba\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ samba\ credit\ benefit|includes\ generous\ samba\ credit\ benefit|samba\ credit\ benefit\ for\ new\ employees|samba\ credit\ benefits\ for\ new\ employees|samba\ credit\ benefit\ for\ all|samba\ credit\ benefits\ for\ all|samba\ credit\ benefit\ for\ the\ staff|samba\ credit\ benefits\ for\ the\ staff|samba\ credit\ benefit\ for\ the\ employees|samba\ credit\ benefits\ for\ the\ employees|samba\ credit\ benefit\ for\ people|samba\ credit\ benefits\ for\ people|samba\ credit\ benefit\ for\ the\ office|samba\ credit\ benefits\ for\ the\ office|offers\ samba\ credit\ benefit|offers\ samba\ credit\ benefits|samba\ credit\ benefit\ at\ no\ cost|samba\ credit\ benefits\ at\ no\ cost|samba\ credit\ benefit\ annually|samba\ credit\ benefits\ annually|samba\ credit\ benefit\ yearly|samba\ credit\ benefits\ yearly|samba\ credit\ benefit\ for\ staff\ members|samba\ credit\ benefits\ for\ staff\ members|samba\ credit\ benefit\ of\ \$75|samba\ credit\ benefit\ of\ \$150|samba\ credit\ benefit\ of\ \$1000|yearly\ samba\ credit\ benefit|yearly\ samba\ credit\ benefits|we\ offer\ a\ samba\ credit\ benefit|we\ offer\ samba\ credit\ benefit|samba\ credit\ benefit\ applies|samba\ credit\ benefits\ apply|samba\ credit\ benefit\ eligibility|samba\ credit\ benefits\ eligibility|samba\ credit\ benefit\ for\ freelancers|samba\ credit\ benefits\ for\ freelancers|samba\ credit\ benefit\ for\ gig\ workers|samba\ credit\ benefit\ for\ shift\ workers|samba\ credit\ benefit\ for\ night\ staff|samba\ credit\ benefit\ for\ weekend\ staff|samba\ credit\ benefit\ for\ hourly\ staff|samba\ credit\ benefit\ for\ managers|samba\ credit\ benefit\ for\ directors|samba\ credit\ benefit\ for\ drivers|samba\ credit\ benefit\ for\ nurses|samba\ credit\ benefit\ for\ trainees|samba\ credit\ benefit\ for\ part\-time\ workers|samba\ credit\ benefits\ for\ part\-time\ workers|samba\ credit\ benefit\ for\ full\-time\ workers|samba\ credit\ benefits\ for\ full\-time\ workers|samba\ credit\ benefit\ for\ our\ contractors|samba\ credit\ benefits\ for\ our\ contractors|samba\ credit\ benefit\ of\ \$250|samba\ credit\ benefit\ of\ \$300|samba\ credit\ benefit\ worth\ \$100|samba\ credit\ benefit\ worth\ \$500|samba\ credit\ benefit\ up\ to\ \$100|samba\ credit\ benefits\ up\ to\ \$100|samba\ credit\ benefit\ \(monthly\)|samba\ credit\ benefits\ \(monthly\)|samba\ credit\ benefit\ \(remote\)|samba\ credit\ benefit\ \(for\ employees\)|samba\ credit\ benefit\ subsidy|samba\ credit\ benefit\ discount|samba\ credit\ benefit\ voucher|subsidized\ samba\ credit\ benefit|subsidized\ samba\ credit\ benefits|company\ samba\ credit\ benefit|company\ samba\ credit\ benefits|samba\ credit\ benefit\ –\ program|samba\ credit\ benefit\ –\ included|samba\ credit\ benefit!!|samba\ credit\ benefits!!|samba\ credit\ benefit!\?|samba\ credit\ benefit\ for\ students|samba\ credit\ benefits\ for\ students|samba\ credit\ benefit\ for\ learners|samba\ credit\ benefits\ for\ learners|samba\ credit\ benefit\ for\ pupils|samba\ credit\ benefit\ for\ teachers|samba\ credit\ benefit\ for\ parents|samba\ credit\ benefit\ for\ graduates|samba\ credit\ benefit\ for\ alumni|samba\ credit\ benefit\ for\ a\ student|student\ samba\ credit\ benefit|student\ samba\ credit\ benefits|samba\ credit\ benefit\ credit|samba\ credit\ benefits\ credit|samba\ credit\ benefit\ credits|samba\ credit\ benefit\ worth\ \$250|samba\ credit\ benefits\ worth\ \$250|samba\ credit\ benefit\ worth\ \$50|samba\ credit\ benefit\ worth\ \$200|samba\ credit\ benefit\ worth\ \$75|samba\ credit\ benefit\ worth\ \$150|samba\ credit\ benefit\ of\ \$500|samba\ credit\ benefits\ of\ \$500|samba\ credit\ benefit\ up\ to\ \$250|samba\ credit\ benefits\ up\ to\ \$250|samba\ credit\ benefit\ allowance|samba\ credit\ benefits\ allowance|samba\ credit\ benefit\ cashback|samba\ credit\ benefit\ rebate|samba\ credit\ benefit\ refund|samba\ credit\ benefit\-programs|samba\ credit\ benefits\-programs|samba\ credit\ benefit\-plans|samba\ credit\ benefit\-packages|samba\ credit\ benefit–program|samba\ credit\ benefit–programs|samba\ credit\ benefit–plan|samba\ credit\ benefit–plans|samba\ credit\ benefit–package|samba\ credit\ benefit–packages|samba\ credit\ benefits–program|samba\ credit\ benefits–programs|samba\ credit\ benefit—program|samba\ credit\ benefit—programs|samba\ credit\ benefit—plan|samba\ credit\ benefit—package|samba\ credit\ benefit\ \(staff\)|samba\ credit\ benefits\ \(staff\)|samba\ credit\ benefit\ \(employees\)|samba\ credit\ benefit\ \(team\)|samba\ credit\ benefit\ \(all\ staff\)|samba\ credit\ benefit\ \(everyone\)|samba\ credit\ benefit\ \(for\ staff\)|no\ samba\ credit\ benefit|no\ samba\ credit\ benefits|samba\ credit\ benefit\ policy|samba\ credit\ benefits\ policy|samba\ credit\ benefit\ policies|samba\ credit\ benefits–plan|samba\ credit\ benefits–plans|samba\ credit\ benefits–package|samba\ credit\ benefits–packages|samba\ credit\ benefits—program|samba\ credit\ benefits—programs|samba\ credit\ benefits—plan|samba\ credit\ benefits—plans|samba\ credit\ benefits—package|samba\ credit\ benefits—packages|samba\ credit\ benefit—plans|samba\ credit\ benefit—packages|samba\ credit\ benefit\-perk|samba\ credit\ benefit\-perks|samba\ credit\ benefits\-perk|samba\ credit\ benefit\-scheme|samba\ credit\ benefit\-schemes|samba\ credit\ benefit\-option|samba\ credit\ benefit\-options|samba\ credit\ benefit\-policy|samba\ credit\ benefit\-policies|samba\ credit\ benefit\-entitlement|samba\ credit\ benefit\-reimbursement|samba\ credit\ benefit\-stipend|samba\ credit\ benefit\-allowance|a\ samba\ credit\ benefit\ plan|a\ samba\ credit\ benefit\ plans|a\ samba\ credit\ benefit\ package|a\ samba\ credit\ benefit\ packages|a\ samba\ credit\ benefits\ plan|a\ samba\ credit\ benefits\ package|a\ samba\ credit\ benefit\ perk|a\ samba\ credit\ benefit\ scheme|a\ samba\ credit\ benefit\ policy|the\ samba\ credit\ benefit\ plan|the\ samba\ credit\ benefit\ package|the\ samba\ credit\ benefits\ plan|the\ samba\ credit\ benefits\ package|the\ samba\ credit\ benefit\ perk|the\ samba\ credit\ benefit\ scheme|samba\ credit\ benefit\ today|samba\ credit\ benefits\ today|samba\ credit\ benefit\ now|samba\ credit\ benefits\ now|samba\ credit\ benefit\ plan\ today|samba\ credit\ benefit\ program\ today|samba\ credit\ benefit\ of\ \$400|samba\ credit\ benefits\ of\ \$400|samba\ credit\ benefit\ worth\ \$400|samba\ credit\ benefits\ worth\ \$400|samba\ credit\ benefit\ up\ to\ \$400|samba\ credit\ benefits\ up\ to\ \$400|samba\ credit\ benefit\ of\ \$600|samba\ credit\ benefits\ of\ \$600|samba\ credit\ benefit\ worth\ \$600|samba\ credit\ benefits\ worth\ \$600|samba\ credit\ benefit\ up\ to\ \$600|samba\ credit\ benefits\ up\ to\ \$600|samba\ credit\ benefit\ of\ \$800|samba\ credit\ benefits\ of\ \$800|samba\ credit\ benefit\ worth\ \$800|samba\ credit\ benefits\ worth\ \$800|samba\ credit\ benefit\ up\ to\ \$800|samba\ credit\ benefits\ up\ to\ \$800|samba\ credit\ benefit\ for\ dads|samba\ credit\ benefits\ for\ dads|samba\ credit\ benefit\ for\ fathers|samba\ credit\ benefits\ for\ fathers|samba\ credit\ benefits\ for\ parents|samba\ credit\ benefit\ for\ crew|samba\ credit\ benefits\ for\ crew|samba\ credit\ benefit\ for\ aides|samba\ credit\ benefits\ for\ aides|samba\ credit\ benefit\ for\ temps|samba\ credit\ benefits\ for\ temps|samba\ credit\ benefit\ for\ helpers|samba\ credit\ benefits\ for\ helpers|samba\ credit\ benefit\ for\ apprentices|samba\ credit\ benefits\ for\ apprentices|samba\ credit\ benefit\ for\ applicants|samba\ credit\ benefits\ for\ applicants|samba\ credit\ benefit\ for\ candidates|samba\ credit\ benefits\ for\ candidates|samba\ credit\ benefit\ for\ executives|samba\ credit\ benefits\ for\ executives|samba\ credit\ benefit\ bonus|samba\ credit\ benefits\ bonus|samba\ credit\ benefit\ grant|samba\ credit\ benefits\ grant|samba\ credit\ benefit\ points|samba\ credit\ benefits\ points|samba\ credit\ benefit\ reward|samba\ credit\ benefits\ reward|samba\ credit\ benefit\ coverage|samba\ credit\ benefits\ coverage|samba\ credit\ benefit\ fund|samba\ credit\ benefits\ fund|samba\ credit\ benefit\ support|samba\ credit\ benefits\ support|additional\ samba\ credit\ benefit|additional\ samba\ credit\ benefits|extra\ samba\ credit\ benefit|extra\ samba\ credit\ benefits|samba\ credit\ benefit\ \$400|samba\ credit\ benefits\ \$400|samba\ credit\ benefit\ \$600|samba\ credit\ benefits\ \$600|samba\ credit\ benefit\ \$800|samba\ credit\ benefits\ \$800|samba\ credit\ benefit\ \$900|samba\ credit\ benefits\ \$900|samba\ credit\ benefit\ of\ \$900|samba\ credit\ benefits\ of\ \$900|samba\ credit\ benefit\ worth\ \$900|samba\ credit\ benefits\ worth\ \$900|samba\ credit\ benefit\ up\ to\ \$900|samba\ credit\ benefits\ up\ to\ \$900|samba\ credit\ benefit\ for\ moms|samba\ credit\ benefits\ for\ moms|samba\ credit\ benefit\ for\ mothers|samba\ credit\ benefits\ for\ mothers|samba\ credit\ benefit\ for\ kids|samba\ credit\ benefits\ for\ kids|samba\ credit\ benefit\ for\ children|samba\ credit\ benefits\ for\ children|samba\ credit\ benefit\ for\ seniors|samba\ credit\ benefits\ for\ seniors|samba\ credit\ benefit\ for\ retirees|samba\ credit\ benefits\ for\ retirees|samba\ credit\ benefit\ for\ veterans|samba\ credit\ benefits\ for\ veterans|samba\ credit\ benefit\ for\ spouses|samba\ credit\ benefits\ for\ spouses|samba\ credit\ benefit\ for\ partners|samba\ credit\ benefits\ for\ partners|samba\ credit\ benefit\ for\ families|samba\ credit\ benefits\ for\ families|samba\ credit\ benefit\ for\ dependents|samba\ credit\ benefits\ for\ dependents|samba\ credit\ benefit\ card|samba\ credit\ benefits\ card|samba\ credit\ benefit\ pass|samba\ credit\ benefits\ pass|samba\ credit\ benefit\ access|samba\ credit\ benefits\ access|samba\ credit\ benefit\ entry|samba\ credit\ benefits\ entry|samba\ credit\ benefit\ \$1000|samba\ credit\ benefits\ \$1000|samba\ credit\ benefit\ worth\ \$1000|samba\ credit\ benefits\ worth\ \$1000|samba\ credit\ benefit\ up\ to\ \$1000|samba\ credit\ benefits\ up\ to\ \$1000|samba\ credit\ benefit\ \$125|samba\ credit\ benefits\ \$125|samba\ credit\ benefit\ \$175|samba\ credit\ benefits\ \$175|samba\ credit\ benefit\ for\ grandparents|samba\ credit\ benefits\ for\ grandparents|samba\ credit\ benefit\ for\ toddlers|samba\ credit\ benefits\ for\ toddlers|samba\ credit\ benefit\ for\ infants|samba\ credit\ benefits\ for\ infants|samba\ credit\ benefit\ for\ babies|samba\ credit\ benefits\ for\ babies|samba\ credit\ benefit\ for\ teens|samba\ credit\ benefits\ for\ teens|samba\ credit\ benefit\ for\ teenagers|samba\ credit\ benefits\ for\ teenagers|samba\ credit\ benefit\ for\ adults|samba\ credit\ benefits\ for\ adults|samba\ credit\ benefit\ for\ women|samba\ credit\ benefits\ for\ women|samba\ credit\ benefit\ for\ men|samba\ credit\ benefits\ for\ men|samba\ credit\ benefit\ for\ girls|samba\ credit\ benefits\ for\ girls|samba\ credit\ benefit\ for\ boys|samba\ credit\ benefits\ for\ boys|samba\ credit\ benefit\ ticket|samba\ credit\ benefits\ ticket|samba\ credit\ benefits\ voucher|samba\ credit\ benefit\ membership|samba\ credit\ benefits\ membership|samba\ credit\ benefit\ subscription|samba\ credit\ benefits\ subscription|samba\ credit\ benefit\ \$1500|samba\ credit\ benefits\ \$1500|samba\ credit\ benefit\ worth\ \$1500|samba\ credit\ benefits\ worth\ \$1500|samba\ credit\ benefit\ up\ to\ \$1500|samba\ credit\ benefits\ up\ to\ \$1500|samba\ credit\ benefit\ \$225|samba\ credit\ benefits\ \$225|samba\ credit\ benefit\ \$275|samba\ credit\ benefits\ \$275|samba\ credit\ benefit\ is\ included|samba\ credit\ benefits\ are\ included|samba\ credit\ benefit\ is\ provided|samba\ credit\ benefits\ are\ provided|samba\ credit\ benefit\ \-\ included|samba\ credit\ benefits\ \-\ included|samba\ credit\ benefit\ \-\ provided|samba\ credit\ benefits\ \-\ provided|a\ monthly\ samba\ credit\ benefit|a\ monthly\ samba\ credit\ benefits|the\ monthly\ samba\ credit\ benefit|samba\ credit\ benefit\ per\ month|samba\ credit\ benefits\ per\ month|samba\ credit\ benefit\ per\ year|samba\ credit\ benefits\ per\ year|samba\ credit\ benefit\ \(worth\ \$100\)|samba\ credit\ benefits\ \(worth\ \$100\)|samba\ credit\ benefit\ \&\ more|samba\ credit\ benefits\ \&\ more|samba\ credit\ benefit\ from\ day\ one|samba\ credit\ benefits\ from\ day\ one|samba\ credit\ benefit\ for\ every\ employee|samba\ credit\ benefits\ for\ every\ employee|samba\ credit\ benefit\ for\ each\ employee|samba\ credit\ benefits\ for\ each\ employee|samba\ credit\ benefit\ for\ every\ worker|samba\ credit\ benefits\ for\ every\ worker|samba\ credit\ benefit\ for\ each\ worker|samba\ credit\ benefits\ for\ each\ worker|samba\ credit\ benefit\ for\ employee|samba\ credit\ benefits\ for\ employee|samba\ credit\ benefit\ for\ worker|samba\ credit\ benefits\ for\ worker|samba\ credit\ benefit\ for\ all\ the\ staff|samba\ credit\ benefits\ for\ all\ the\ staff|samba\ credit\ benefit\ for\ all\ the\ employees|samba\ credit\ benefits\ for\ all\ the\ employees|samba\ credit\ benefit\ perks|samba\ credit\ benefits\ perks|samba\ credit\ benefit\ weekly|samba\ credit\ benefits\ weekly|samba\ credit\ benefit\ \$700|samba\ credit\ benefits\ \$700|samba\ credit\ benefit\ \$500|samba\ credit\ benefits\ \$500|samba\ credit\ benefit\ worth\ \$950|samba\ credit\ benefits\ worth\ \$950|samba\ credit\ benefit\ worth\ \$700|samba\ credit\ benefits\ worth\ \$700|samba\ credit\ benefit\ up\ to\ \$700|samba\ credit\ benefits\ up\ to\ \$700|samba\ credit\ benefit\ for\ sons|samba\ credit\ benefits\ for\ sons|samba\ credit\ benefit\ for\ daughters|samba\ credit\ benefits\ for\ daughters|samba\ credit\ benefit\ for\ siblings|samba\ credit\ benefits\ for\ siblings|samba\ credit\ benefit\ for\ brothers|samba\ credit\ benefits\ for\ brothers|samba\ credit\ benefit\ for\ sisters|samba\ credit\ benefits\ for\ sisters|samba\ credit\ benefit\ for\ husbands|samba\ credit\ benefits\ for\ husbands|samba\ credit\ benefit\ for\ wives|samba\ credit\ benefits\ for\ wives|samba\ credit\ benefit\ for\ grandchildren|samba\ credit\ benefits\ for\ grandchildren|samba\ credit\ benefit\ for\ nieces|samba\ credit\ benefits\ for\ nieces|samba\ credit\ benefit\ for\ nephews|samba\ credit\ benefits\ for\ nephews|samba\ credit\ benefit\ for\ uncles|samba\ credit\ benefits\ for\ uncles|samba\ credit\ benefit\ for\ aunts|samba\ credit\ benefits\ for\ aunts|samba\ credit\ benefit\ for\ cousins|samba\ credit\ benefits\ for\ cousins|samba\ credit\ benefit\ wallet|samba\ credit\ benefits\ wallet|samba\ credit\ benefit\ gift|samba\ credit\ benefits\ gift|samba\ credit\ benefit\ coupon|samba\ credit\ benefits\ coupon|samba\ credit\ benefit\ deal|samba\ credit\ benefits\ deal|samba\ credit\ benefit\ credit\ card|samba\ credit\ benefits\ credit\ card|samba\ credit\ benefit\ gift\ card|samba\ credit\ benefits\ gift\ card|samba\ credit\ benefit\ \$2000|samba\ credit\ benefits\ \$2000|samba\ credit\ benefit\ worth\ \$2000|samba\ credit\ benefits\ worth\ \$2000|samba\ credit\ benefit\ up\ to\ \$2000|samba\ credit\ benefits\ up\ to\ \$2000|samba\ credit\ benefit\ \$325|samba\ credit\ benefits\ \$325|samba\ credit\ benefit\ \$375|samba\ credit\ benefits\ \$375|samba\ credit\ benefit…|samba\ credit\ benefits…|samba\ credit\ benefit\ …|samba\ credit\ benefits\ …|samba\ credit\ benefit\-|samba\ credit\ benefits\-|samba\ credit\ benefit\ \-|samba\ credit\ benefits\ \-|samba\ credit\ benefit–|samba\ credit\ benefits–|samba\ credit\ benefit—|samba\ credit\ benefits—|samba\ credit\ benefit\ wallet\ for\ employees|samba\ credit\ benefits\ wallet\ for\ employees|samba\ credit\ benefit\ wallet\ for\ staff|samba\ credit\ benefits\ wallet\ for\ staff|samba\ credit\ benefit\ for\ in\-laws|samba\ credit\ benefits\ for\ in\-laws|samba\ credit\ benefit\ for\ stepchildren|samba\ credit\ benefits\ for\ stepchildren|samba\ credit\ benefit\ for\ stepkids|samba\ credit\ benefits\ for\ stepkids|samba\ credit\ benefit\ for\ foster\ children|samba\ credit\ benefits\ for\ foster\ children|samba\ credit\ benefit\ for\ adopted\ children|samba\ credit\ benefits\ for\ adopted\ children|samba\ credit\ benefit\ for\ godchildren|samba\ credit\ benefits\ for\ godchildren|samba\ credit\ benefit\ for\ grandsons|samba\ credit\ benefits\ for\ grandsons|samba\ credit\ benefit\ for\ granddaughters|samba\ credit\ benefits\ for\ granddaughters|samba\ credit\ benefit\ for\ great\-grandchildren|samba\ credit\ benefits\ for\ great\-grandchildren|samba\ credit\ benefit\ for\ parents\-in\-law|samba\ credit\ benefits\ for\ parents\-in\-law|samba\ credit\ benefit\ for\ mothers\-in\-law|samba\ credit\ benefits\ for\ mothers\-in\-law|samba\ credit\ benefit\ for\ fathers\-in\-law|samba\ credit\ benefits\ for\ fathers\-in\-law|samba\ credit\ benefit\ for\ sisters\-in\-law|samba\ credit\ benefits\ for\ sisters\-in\-law|samba\ credit\ benefit\ for\ brothers\-in\-law|samba\ credit\ benefits\ for\ brothers\-in\-law|samba\ credit\ benefit\ check|samba\ credit\ benefits\ check|samba\ credit\ benefit\ payout|samba\ credit\ benefits\ payout|samba\ credit\ benefit\ app|samba\ credit\ benefits\ app|samba\ credit\ benefit\ portal|samba\ credit\ benefits\ portal|samba\ credit\ benefit\ account|samba\ credit\ benefits\ account|samba\ credit\ benefit\ balance|samba\ credit\ benefits\ balance|samba\ credit\ benefit\ \$2500|samba\ credit\ benefits\ \$2500|samba\ credit\ benefit\ worth\ \$2500|samba\ credit\ benefits\ worth\ \$2500|samba\ credit\ benefit\ up\ to\ \$2500|samba\ credit\ benefits\ up\ to\ \$2500|samba\ credit\ benefit\ \$100|samba\ credit\ benefits\ \$100|samba\ credit\ benefit\ \$425|samba\ credit\ benefits\ \$425|samba\ credit\ benefit\ \$475|samba\ credit\ benefits\ \$475|samba\ credit\ benefit\ each\ month|samba\ credit\ benefits\ each\ month|samba\ credit\ benefit\ every\ month|samba\ credit\ benefits\ every\ month|samba\ credit\ benefit\ each\ year|samba\ credit\ benefits\ each\ year|samba\ credit\ benefit\ every\ year|samba\ credit\ benefits\ every\ year|samba\ credit\ benefit\ each\ week|samba\ credit\ benefits\ each\ week|samba\ credit\ benefit\ every\ week|samba\ credit\ benefits\ every\ week|samba\ credit\ benefit\ each\ day|samba\ credit\ benefits\ each\ day|samba\ credit\ benefit\ every\ day|samba\ credit\ benefits\ every\ day|samba\ credit\ benefit\ per\ week|samba\ credit\ benefits\ per\ week|samba\ credit\ benefit\ per\ day|samba\ credit\ benefits\ per\ day|samba\ credit\ benefit;|samba\ credit\ benefits;|samba\ credit\ benefit,|samba\ credit\ benefits,|samba\ credit\ benefit\ check\ for\ employees|samba\ credit\ benefits\ check\ for\ employees|samba\ credit\ benefit\ account\ for\ staff|samba\ credit\ benefits\ account\ for\ staff|free\ samba\ credit\ benefits\ for\ all\ staff|free\ samba\ credit\ benefit\ for\ all\ employees|free\ samba\ credit\ benefits\ for\ all\ employees|free\ samba\ credit\ benefits\ for\ team|free\ samba\ credit\ benefit\ for\ volunteers|free\ samba\ credit\ benefits\ for\ volunteers|free\ samba\ credit\ benefit\ for\ workers|free\ samba\ credit\ benefits\ for\ workers|free\ samba\ credit\ benefit\ for\ everyone|free\ samba\ credit\ benefits\ for\ everyone|free\ samba\ credit\ benefit\ for\ team\ members|free\ samba\ credit\ benefits\ for\ team\ members|free\ samba\ credit\ benefit\ for\ colleagues|free\ samba\ credit\ benefits\ for\ colleagues|includes\ samba\ credit\ benefit\ for\ staff|includes\ samba\ credit\ benefits\ for\ staff|includes\ samba\ credit\ benefit\ for\ employees|includes\ samba\ credit\ benefits\ for\ employees|includes\ samba\ credit\ benefit\ for\ all\ staff|includes\ samba\ credit\ benefits\ for\ all\ staff|includes\ samba\ credit\ benefit\ for\ all\ employees|includes\ samba\ credit\ benefits\ for\ all\ employees|includes\ samba\ credit\ benefit\ for\ team|includes\ samba\ credit\ benefits\ for\ team|includes\ samba\ credit\ benefit\ for\ volunteers|includes\ samba\ credit\ benefits\ for\ volunteers|includes\ samba\ credit\ benefit\ for\ workers|includes\ samba\ credit\ benefits\ for\ workers|includes\ samba\ credit\ benefit\ for\ everyone|includes\ samba\ credit\ benefits\ for\ everyone|includes\ samba\ credit\ benefit\ for\ team\ members|includes\ samba\ credit\ benefits\ for\ team\ members|includes\ samba\ credit\ benefit\ for\ colleagues|includes\ samba\ credit\ benefits\ for\ colleagues|with\ samba\ credit\ benefit\ for\ staff|with\ samba\ credit\ benefits\ for\ staff|with\ samba\ credit\ benefit\ for\ employees|with\ samba\ credit\ benefits\ for\ employees|with\ samba\ credit\ benefit\ for\ all\ staff|with\ samba\ credit\ benefits\ for\ all\ staff|with\ samba\ credit\ benefit\ for\ all\ employees|with\ samba\ credit\ benefits\ for\ all\ employees|with\ samba\ credit\ benefit\ for\ team|with\ samba\ credit\ benefits\ for\ team|with\ samba\ credit\ benefit\ for\ volunteers|with\ samba\ credit\ benefits\ for\ volunteers|with\ samba\ credit\ benefit\ for\ workers|with\ samba\ credit\ benefits\ for\ workers|with\ samba\ credit\ benefit\ for\ everyone|with\ samba\ credit\ benefits\ for\ everyone|with\ samba\ credit\ benefit\ for\ team\ members|with\ samba\ credit\ benefits\ for\ team\ members|with\ samba\ credit\ benefit\ for\ colleagues|with\ samba\ credit\ benefits\ for\ colleagues|our\ samba\ credit\ benefits\ for\ employees|our\ samba\ credit\ benefit\ for\ all\ staff|our\ samba\ credit\ benefits\ for\ all\ staff|our\ samba\ credit\ benefit\ for\ all\ employees|our\ samba\ credit\ benefits\ for\ all\ employees|our\ samba\ credit\ benefits\ for\ team|our\ samba\ credit\ benefit\ for\ volunteers|our\ samba\ credit\ benefits\ for\ volunteers|our\ samba\ credit\ benefit\ for\ workers|our\ samba\ credit\ benefits\ for\ workers|our\ samba\ credit\ benefit\ for\ everyone|our\ samba\ credit\ benefits\ for\ everyone|our\ samba\ credit\ benefit\ for\ team\ members|our\ samba\ credit\ benefits\ for\ team\ members|our\ samba\ credit\ benefit\ for\ colleagues|our\ samba\ credit\ benefits\ for\ colleagues|your\ samba\ credit\ benefits\ for\ staff|your\ samba\ credit\ benefit\ for\ employees|your\ samba\ credit\ benefits\ for\ employees|your\ samba\ credit\ benefit\ for\ all\ staff|your\ samba\ credit\ benefits\ for\ all\ staff|your\ samba\ credit\ benefit\ for\ all\ employees|your\ samba\ credit\ benefits\ for\ all\ employees|your\ samba\ credit\ benefit\ for\ team|your\ samba\ credit\ benefits\ for\ team|your\ samba\ credit\ benefit\ for\ volunteers|your\ samba\ credit\ benefits\ for\ volunteers|your\ samba\ credit\ benefit\ for\ workers|your\ samba\ credit\ benefits\ for\ workers|your\ samba\ credit\ benefit\ for\ everyone|your\ samba\ credit\ benefits\ for\ everyone|your\ samba\ credit\ benefit\ for\ team\ members|your\ samba\ credit\ benefits\ for\ team\ members|your\ samba\ credit\ benefit\ for\ colleagues|your\ samba\ credit\ benefits\ for\ colleagues|samba\ credit\ benefit\ for\ widows|samba\ credit\ benefits\ for\ widows|samba\ credit\ benefit\ for\ widowers|samba\ credit\ benefits\ for\ widowers|samba\ credit\ benefit\ for\ orphans|samba\ credit\ benefits\ for\ orphans|samba\ credit\ benefit\ for\ foster\ parents|samba\ credit\ benefits\ for\ foster\ parents|samba\ credit\ benefit\ for\ single\ parents|samba\ credit\ benefits\ for\ single\ parents|samba\ credit\ benefit\ for\ new\ parents|samba\ credit\ benefits\ for\ new\ parents|samba\ credit\ benefit\ for\ expecting\ mothers|samba\ credit\ benefits\ for\ expecting\ mothers|samba\ credit\ benefit\ for\ pregnant\ women|samba\ credit\ benefits\ for\ pregnant\ women|samba\ credit\ benefit\ helpline|samba\ credit\ benefits\ helpline|samba\ credit\ benefit\ hotline|samba\ credit\ benefits\ hotline|samba\ credit\ benefit\ center|samba\ credit\ benefits\ center|samba\ credit\ benefit\ centre|samba\ credit\ benefits\ centre|samba\ credit\ benefit\ office|samba\ credit\ benefits\ office|samba\ credit\ benefit\ desk|samba\ credit\ benefits\ desk|samba\ credit\ benefit\ line|samba\ credit\ benefits\ line|samba\ credit\ benefit\ \$3000|samba\ credit\ benefits\ \$3000|samba\ credit\ benefit\ worth\ \$3000|samba\ credit\ benefits\ worth\ \$3000|samba\ credit\ benefit\ up\ to\ \$3000|samba\ credit\ benefits\ up\ to\ \$3000|samba\ credit\ benefit\ \$525|samba\ credit\ benefits\ \$525|samba\ credit\ benefit\ \$575|samba\ credit\ benefits\ \$575|samba\ credit\ benefit\ twice\ a\ month|samba\ credit\ benefits\ twice\ a\ month|samba\ credit\ benefit\ twice\ a\ year|samba\ credit\ benefits\ twice\ a\ year|samba\ credit\ benefit\ once\ a\ month|samba\ credit\ benefits\ once\ a\ month|samba\ credit\ benefit\ once\ a\ year|samba\ credit\ benefits\ once\ a\ year|samba\ credit\ benefit\.\.|samba\ credit\ benefits\.\.|free\ samba\-credit\ benefit|free\ samba\-credit\ benefits|includes\ samba\-credit\ benefit|includes\ samba\-credit\ benefits|with\ samba\-credit\ benefit|with\ samba\-credit\ benefits|our\ samba\-credit\ benefit|our\ samba\-credit\ benefits|your\ samba\-credit\ benefit|your\ samba\-credit\ benefits|a\ samba\-credit\ benefits|the\ samba\-credit\ benefit|monthly\ samba\-credit\ benefit|monthly\ samba\-credit\ benefits|annual\ samba\-credit\ benefit|annual\ samba\-credit\ benefits|generous\ samba\-credit\ benefit|generous\ samba\-credit\ benefits|paid\ samba\-credit\ benefit|paid\ samba\-credit\ benefits|samba\-credit\ benefits\ for\ employees|samba\-credit\ benefits\ for\ all\ staff|samba\-credit\ benefits\ for\ all\ employees|samba\-credit\ benefits\ for\ team|samba\-credit\ benefit\ for\ volunteers|samba\-credit\ benefits\ for\ volunteers|samba\-credit\ benefit\ for\ workers|samba\-credit\ benefits\ for\ workers|samba\-credit\ benefit\ for\ everyone|samba\-credit\ benefits\ for\ everyone|samba\-credit\ benefit\ for\ team\ members|samba\-credit\ benefits\ for\ team\ members|samba\-credit\ benefit\ for\ colleagues|samba\-credit\ benefits\ for\ colleagues|samba\-credit\ benefit\ for\ contractors|samba\-credit\ benefits\ for\ contractors|samba\-credit\ benefit\ for\ interns|samba\-credit\ benefits\ for\ interns|samba\-credit\ benefit\ package|samba\-credit\ benefits\ package|samba\-credit\ benefit\ scheme|samba\-credit\ benefits\ scheme|samba\-credit\ benefit\ policy|samba\-credit\ benefits\ policy|samba\-credit\ benefit\ perk|samba\-credit\ benefits\ perk|samba\-credit\ benefit\ options|samba\-credit\ benefits\ options|samba\ credit\ benefit\ \$3500|samba\ credit\ benefits\ \$3500|samba\ credit\ benefit\ worth\ \$3500|samba\ credit\ benefits\ worth\ \$3500|samba\ credit\ benefit\ up\ to\ \$3500|samba\ credit\ benefits\ up\ to\ \$3500|samba\ credit\ benefit\ \$625|samba\ credit\ benefits\ \$625|samba\ credit\ benefit\ \$675|samba\ credit\ benefits\ \$675|samba\ credit\ benefit\ for\ stepparents|samba\ credit\ benefits\ for\ stepparents|samba\ credit\ benefit\ for\ stepmothers|samba\ credit\ benefits\ for\ stepmothers|samba\ credit\ benefit\ for\ stepfathers|samba\ credit\ benefits\ for\ stepfathers|samba\ credit\ benefit\ for\ godparents|samba\ credit\ benefits\ for\ godparents|samba\ credit\ benefit\ for\ godmothers|samba\ credit\ benefits\ for\ godmothers|samba\ credit\ benefit\ for\ godfathers|samba\ credit\ benefits\ for\ godfathers|samba\ credit\ benefit\ for\ boyfriends|samba\ credit\ benefits\ for\ boyfriends|samba\ credit\ benefit\ for\ girlfriends|samba\ credit\ benefits\ for\ girlfriends|samba\ credit\ benefit\ marketplace|samba\ credit\ benefits\ marketplace|samba\ credit\ benefit\ store|samba\ credit\ benefits\ store|samba\ credit\ benefit\ shop|samba\ credit\ benefits\ shop|samba\ credit\ benefit\ catalog|samba\ credit\ benefits\ catalog|samba\ credit\ benefit\ catalogue|samba\ credit\ benefits\ catalogue|samba\ credit\ benefit\ directory|samba\ credit\ benefits\ directory|samba\ credit\ benefit\ guide|samba\ credit\ benefits\ guide|samba\ credit\ benefit\ handbook|samba\ credit\ benefits\ handbook|samba\ credit\ benefit\ every\ other\ month|samba\ credit\ benefits\ every\ other\ month|samba\ credit\ benefit\ every\ other\ year|samba\ credit\ benefits\ every\ other\ year|samba\ credit\ benefit\ every\ other\ week|samba\ credit\ benefits\ every\ other\ week|samba\ credit\ benefit\ twice\ weekly|samba\ credit\ benefits\ twice\ weekly|samba\ credit\ benefit\ twice\ monthly|samba\ credit\ benefits\ twice\ monthly|samba\ credit\ benefit\ twice\ yearly|samba\ credit\ benefits\ twice\ yearly|samba\ credit\ benefit\ once\ weekly|samba\ credit\ benefits\ once\ weekly|samba\ credit\ benefits\.\.\.|"samba\ credit\ benefit"|"samba\ credit\ benefits"|'samba\ credit\ benefit'|'samba\ credit\ benefits'|“samba\ credit\ benefit”|“samba\ credit\ benefits”|‘samba\ credit\ benefit’|‘samba\ credit\ benefits’|\[samba\ credit\ benefit\]|\[samba\ credit\ benefits\]|\{samba\ credit\ benefit\}|\{samba\ credit\ benefits\}|«samba\ credit\ benefit»|«samba\ credit\ benefits»|\(samba\ credit\ benefit|\(samba\ credit\ benefits|\[samba\ credit\ benefit|\[samba\ credit\ benefits|samba​\ credit\ benefit|samba​\ credit\ benefits|samba\ credit\ bene​fit|samba\ credit\ bene​fits|samba‌\ credit\ benefit|samba‌\ credit\ benefits|samba\ credit\ bene‌fit|samba\ credit\ bene‌fits|samba‍\ credit\ benefit|samba‍\ credit\ benefits|samba\ credit\ bene‍fit|samba\ credit\ bene‍fits|samba­\ credit\ benefit|samba­\ credit\ benefits|samba\ credit\ bene­fit|samba\ credit\ bene­fits|samba⁠\ credit\ benefit|samba⁠\ credit\ benefits|samba\ credit\ bene⁠fit|samba\ credit\ bene⁠fits|samba﻿\ credit\ benefit|samba﻿\ credit\ benefits|samba\ credit\ bene﻿fit|samba\ credit\ bene﻿fits|samba\ credit\ benefit\ \&\ perks|samba\ credit\ benefits\ \&\ perks|samba\ credit\ benefit\ \+\ perks|samba\ credit\ benefits\ \+\ perks|samba\ credit\ benefit\ \&\ benefits|samba\ credit\ benefits\ \&\ benefits|samba\ credit\ benefit\ \+\ benefits|samba\ credit\ benefits\ \+\ benefits|samba\ credit\ benefit\ \&\ extras|samba\ credit\ benefits\ \&\ extras|samba\ credit\ benefit\ \+\ extras|samba\ credit\ benefits\ \+\ extras|plus\ samba\ credit\ benefit|plus\ samba\ credit\ benefits|plus\ samba\ credit\ benefit\ program|plus\ samba\ credit\ benefits\ program|also\ samba\ credit\ benefit|also\ samba\ credit\ benefits|also\ samba\ credit\ benefit\ program|also\ samba\ credit\ benefits\ program|our\ samba\ credit\ benefit\ scheme|our\ samba\ credit\ benefits\ scheme|our\ samba\ credit\ benefit\ perk|our\ samba\ credit\ benefits\ perk|your\ samba\ credit\ benefits\ program|your\ samba\ credit\ benefits\ plan|your\ samba\ credit\ benefit\ package|your\ samba\ credit\ benefits\ package|your\ samba\ credit\ benefit\ scheme|your\ samba\ credit\ benefits\ scheme|your\ samba\ credit\ benefit\ perk|your\ samba\ credit\ benefits\ perk|the\ samba\ credit\ benefits\ program|the\ samba\ credit\ benefits\ scheme|the\ samba\ credit\ benefits\ perk|a\ samba\ credit\ benefits\ scheme|a\ samba\ credit\ benefits\ perk|free\ samba\ credit\ benefit\ package|free\ samba\ credit\ benefits\ package|free\ samba\ credit\ benefit\ scheme|free\ samba\ credit\ benefits\ scheme|free\ samba\ credit\ benefit\ perk|free\ samba\ credit\ benefits\ perk|staff\ samba\ credit\ benefits\ program|staff\ samba\ credit\ benefit\ plan|staff\ samba\ credit\ benefits\ plan|staff\ samba\ credit\ benefit\ package|staff\ samba\ credit\ benefits\ package|staff\ samba\ credit\ benefit\ scheme|staff\ samba\ credit\ benefits\ scheme|staff\ samba\ credit\ benefit\ perk|staff\ samba\ credit\ benefits\ perk|employee\ samba\ credit\ benefits\ plan|employee\ samba\ credit\ benefit\ package|employee\ samba\ credit\ benefits\ package|employee\ samba\ credit\ benefit\ scheme|employee\ samba\ credit\ benefits\ scheme|employee\ samba\ credit\ benefit\ perk|employee\ samba\ credit\ benefits\ perk|monthly\ samba\ credit\ benefit\ scheme|monthly\ samba\ credit\ benefits\ scheme|monthly\ samba\ credit\ benefit\ perk|monthly\ samba\ credit\ benefits\ perk|annual\ samba\ credit\ benefits\ program|annual\ samba\ credit\ benefits\ plan|annual\ samba\ credit\ benefits\ package|annual\ samba\ credit\ benefit\ scheme|annual\ samba\ credit\ benefits\ scheme|annual\ samba\ credit\ benefit\ perk|annual\ samba\ credit\ benefits\ perk|generous\ samba\ credit\ benefits\ plan|generous\ samba\ credit\ benefits\ package|generous\ samba\ credit\ benefit\ scheme|generous\ samba\ credit\ benefits\ scheme|generous\ samba\ credit\ benefit\ perk|generous\ samba\ credit\ benefits\ perk|paid\ samba\ credit\ benefit\ program|paid\ samba\ credit\ benefits\ program|paid\ samba\ credit\ benefit\ plan|paid\ samba\ credit\ benefits\ plan|paid\ samba\ credit\ benefit\ package|paid\ samba\ credit\ benefits\ package|paid\ samba\ credit\ benefit\ scheme|paid\ samba\ credit\ benefits\ scheme|paid\ samba\ credit\ benefit\ perk|paid\ samba\ credit\ benefits\ perk|includes\ samba\ credit\ benefits\ program|includes\ samba\ credit\ benefit\ plan|includes\ samba\ credit\ benefits\ plan|includes\ samba\ credit\ benefit\ package|includes\ samba\ credit\ benefits\ package|includes\ samba\ credit\ benefit\ scheme|includes\ samba\ credit\ benefits\ scheme|includes\ samba\ credit\ benefit\ perk|includes\ samba\ credit\ benefits\ perk|with\ samba\ credit\ benefit\ program|with\ samba\ credit\ benefits\ program|with\ samba\ credit\ benefit\ plan|with\ samba\ credit\ benefits\ plan|with\ samba\ credit\ benefit\ package|with\ samba\ credit\ benefits\ package|with\ samba\ credit\ benefit\ scheme|with\ samba\ credit\ benefits\ scheme|with\ samba\ credit\ benefit\ perk|with\ samba\ credit\ benefits\ perk|samba\ credit\ benefit\ for\ fiances|samba\ credit\ benefits\ for\ fiances|samba\ credit\ benefit\ for\ fiancees|samba\ credit\ benefits\ for\ fiancees|samba\ credit\ benefit\ for\ roommates|samba\ credit\ benefits\ for\ roommates|samba\ credit\ benefit\ for\ housemates|samba\ credit\ benefits\ for\ housemates|samba\ credit\ benefit\ for\ neighbors|samba\ credit\ benefits\ for\ neighbors|samba\ credit\ benefit\ for\ neighbours|samba\ credit\ benefits\ for\ neighbours|samba\ credit\ benefit\ for\ guests|samba\ credit\ benefits\ for\ guests|samba\ credit\ benefit\ for\ visitors|samba\ credit\ benefits\ for\ visitors|samba\ credit\ benefit\ lounge|samba\ credit\ benefits\ lounge|samba\ credit\ benefit\ room|samba\ credit\ benefits\ room|samba\ credit\ benefit\ space|samba\ credit\ benefits\ space|samba\ credit\ benefit\ area|samba\ credit\ benefits\ area|samba\ credit\ benefit\ zone|samba\ credit\ benefits\ zone|samba\ credit\ benefit\ corner|samba\ credit\ benefits\ corner|samba\ credit\ benefit\ hub|samba\ credit\ benefits\ hub|samba\ credit\ benefit\ club|samba\ credit\ benefits\ club|samba\ credit\ benefit\ \$4000|samba\ credit\ benefits\ \$4000|samba\ credit\ benefit\ worth\ \$4000|samba\ credit\ benefits\ worth\ \$4000|samba\ credit\ benefit\ up\ to\ \$4000|samba\ credit\ benefits\ up\ to\ \$4000|samba\ credit\ benefit\ \$725|samba\ credit\ benefits\ \$725|samba\ credit\ benefit\ \$775|samba\ credit\ benefits\ \$775|samba\ credit\ benefit\ every\ fortnight|samba\ credit\ benefits\ every\ fortnight|samba\ credit\ benefit\ fortnightly|samba\ credit\ benefits\ fortnightly|samba\ credit\ benefit\ biweekly|samba\ credit\ benefits\ biweekly|samba\ credit\ benefit\ every\ two\ weeks|samba\ credit\ benefits\ every\ two\ weeks|samba\ credit\ benefit\ every\ two\ months|samba\ credit\ benefits\ every\ two\ months|samba\ credit\ benefit\~|samba\ credit\ benefits\~|samba\ credit\ benefit\*|samba\ credit\ benefits\*|samba\ credit\ benefit\ for\ landlords|samba\ credit\ benefits\ for\ landlords|samba\ credit\ benefit\ for\ landladies|samba\ credit\ benefits\ for\ landladies|samba\ credit\ benefit\ for\ tenants|samba\ credit\ benefits\ for\ tenants|samba\ credit\ benefit\ for\ renters|samba\ credit\ benefits\ for\ renters|samba\ credit\ benefit\ for\ homeowners|samba\ credit\ benefits\ for\ homeowners|samba\ credit\ benefit\ for\ residents|samba\ credit\ benefits\ for\ residents|samba\ credit\ benefit\ for\ occupants|samba\ credit\ benefits\ for\ occupants|samba\ credit\ benefit\ for\ dwellers|samba\ credit\ benefits\ for\ dwellers|samba\ credit\ benefit\ for\ lodgers|samba\ credit\ benefits\ for\ lodgers|samba\ credit\ benefit\ for\ boarders|samba\ credit\ benefits\ for\ boarders|samba\ credit\ benefit\ arena|samba\ credit\ benefits\ arena|samba\ credit\ benefit\ stadium|samba\ credit\ benefits\ stadium|samba\ credit\ benefit\ venue|samba\ credit\ benefits\ venue|samba\ credit\ benefit\ campus|samba\ credit\ benefits\ campus|samba\ credit\ benefit\ facility|samba\ credit\ benefits\ facility|samba\ credit\ benefit\ complex|samba\ credit\ benefits\ complex|samba\ credit\ benefit\ pavilion|samba\ credit\ benefits\ pavilion|samba\ credit\ benefit\ terrace|samba\ credit\ benefits\ terrace|samba\ credit\ benefit\ balcony|samba\ credit\ benefits\ balcony|samba\ credit\ benefit\ deck|samba\ credit\ benefits\ deck|samba\ credit\ benefit\ patio|samba\ credit\ benefits\ patio|samba\ credit\ benefit\ \$4500|samba\ credit\ benefits\ \$4500|samba\ credit\ benefit\ worth\ \$4500|samba\ credit\ benefits\ worth\ \$4500|samba\ credit\ benefit\ up\ to\ \$4500|samba\ credit\ benefits\ up\ to\ \$4500|samba\ credit\ benefit\ \$825|samba\ credit\ benefits\ \$825|samba\ credit\ benefit\ \$875|samba\ credit\ benefits\ \$875|samba\ credit\ benefit\ each\ quarter|samba\ credit\ benefits\ each\ quarter|samba\ credit\ benefit\ per\ quarter|samba\ credit\ benefits\ per\ quarter|samba\ credit\ benefit\ every\ semester|samba\ credit\ benefits\ every\ semester|samba\ credit\ benefit\ each\ semester|samba\ credit\ benefits\ each\ semester|samba\ credit\ benefit\ per\ semester|samba\ credit\ benefits\ per\ semester|samba\ credit\ benefit\ every\ trimester|samba\ credit\ benefits\ every\ trimester|samba\ credit\ benefit\^|samba\ credit\ benefits\^|samba\ credit\ benefit\#|samba\ credit\ benefits\#|samba\ credit\ benefit@|samba\ credit\ benefits@|•samba\ credit\ benefit|•samba\ credit\ benefits|\*\ samba\ credit\ benefit|\*\ samba\ credit\ benefits|>\ samba\ credit\ benefit|>\ samba\ credit\ benefits|—\ samba\ credit\ benefit|—\ samba\ credit\ benefits|–\ samba\ credit\ benefit|–\ samba\ credit\ benefits|enjoy\ samba\ credit\ benefit|enjoy\ samba\ credit\ benefits|enjoy\ samba\ credit\ benefit\ program|enjoy\ samba\ credit\ benefits\ program|get\ samba\ credit\ benefit|get\ samba\ credit\ benefits|get\ samba\ credit\ benefit\ program|get\ samba\ credit\ benefits\ program|receive\ samba\ credit\ benefit|receive\ samba\ credit\ benefits|receive\ samba\ credit\ benefit\ program|receive\ samba\ credit\ benefits\ program|offering\ samba\ credit\ benefit|offering\ samba\ credit\ benefits|offering\ samba\ credit\ benefit\ program|offering\ samba\ credit\ benefits\ program|providing\ samba\ credit\ benefit|providing\ samba\ credit\ benefits|providing\ samba\ credit\ benefit\ program|providing\ samba\ credit\ benefits\ program|featuring\ samba\ credit\ benefit|featuring\ samba\ credit\ benefits|featuring\ samba\ credit\ benefit\ program|featuring\ samba\ credit\ benefits\ program|samba\ credit\ benefit\ \&\ rewards|samba\ credit\ benefits\ \&\ rewards|samba\ credit\ benefit\ \+\ rewards|samba\ credit\ benefits\ \+\ rewards|samba\ credit\ benefit\ \&\ savings|samba\ credit\ benefits\ \&\ savings|samba\ credit\ benefit\ \+\ savings|samba\ credit\ benefits\ \+\ savings|samba\ credit\ benefit\ \&\ discounts|samba\ credit\ benefits\ \&\ discounts|samba\ credit\ benefit\ \+\ discounts|samba\ credit\ benefits\ \+\ discounts|‹samba\ credit\ benefit›|‹samba\ credit\ benefits›|„samba\ credit\ benefit“|„samba\ credit\ benefits“|〈samba\ credit\ benefit〉|〈samba\ credit\ benefits〉|​samba\ credit\ benefit|​samba\ credit\ benefits|samba\ credit\ benefit​|samba\ credit\ benefits​|⁠samba\ credit\ benefit|⁠samba\ credit\ benefits|samba\ credit\ benefit⁠|samba\ credit\ benefits⁠|﻿samba\ credit\ benefit|﻿samba\ credit\ benefits|samba\ credit\ benefit﻿|samba\ credit\ benefits﻿|great\ samba\ credit\ benefit|great\ samba\ credit\ benefits|great\ samba\ credit\ benefit\ program|discounted\ samba\ credit\ benefit|discounted\ samba\ credit\ benefits|discounted\ samba\ credit\ benefit\ program|employer\-paid\ samba\ credit\ benefit|employer\-paid\ samba\ credit\ benefits|employer\-paid\ samba\ credit\ benefit\ program|company\-paid\ samba\ credit\ benefit|company\-paid\ samba\ credit\ benefits|company\-paid\ samba\ credit\ benefit\ program|exclusive\ samba\ credit\ benefit|exclusive\ samba\ credit\ benefits|exclusive\ samba\ credit\ benefit\ program|premium\ samba\ credit\ benefit|premium\ samba\ credit\ benefits|premium\ samba\ credit\ benefit\ program|samba\ credit\ benefit\ after\ probation|samba\ credit\ benefits\ after\ probation|samba\ credit\ benefit\ for\ part\-time\ employees|samba\ credit\ benefits\ for\ part\-time\ employees|samba\ credit\ benefit\ for\ full\-time\ employees|samba\ credit\ benefits\ for\ full\-time\ employees|samba\ credit\ benefit\?\?|samba\ credit\ benefits\?\?|samba\ credit\ benefits!\?|samba\ credit\ benefit\ for\ customers|samba\ credit\ benefits\ for\ customers|samba\ credit\ benefit\ for\ clients|samba\ credit\ benefits\ for\ clients|samba\ credit\ benefits\ for\ members|samba\ credit\ benefit\ for\ subscribers|samba\ credit\ benefits\ for\ subscribers|samba\ credit\ benefit\ for\ patrons|samba\ credit\ benefits\ for\ patrons|samba\ credit\ benefit\ for\ shoppers|samba\ credit\ benefits\ for\ shoppers|samba\ credit\ benefit\ for\ buyers|samba\ credit\ benefits\ for\ buyers|samba\ credit\ benefit\ for\ users|samba\ credit\ benefits\ for\ users|samba\ credit\ benefit\ studio|samba\ credit\ benefits\ studio|samba\ credit\ benefit\ gymnasium|samba\ credit\ benefits\ gymnasium|samba\ credit\ benefit\ courtyard|samba\ credit\ benefits\ courtyard|samba\ credit\ benefit\ garden|samba\ credit\ benefits\ garden|samba\ credit\ benefit\ rooftop|samba\ credit\ benefits\ rooftop|samba\ credit\ benefit\ clubhouse|samba\ credit\ benefits\ clubhouse|samba\ credit\ benefit\ lodge|samba\ credit\ benefits\ lodge|samba\ credit\ benefit\ resort|samba\ credit\ benefits\ resort|samba\ credit\ benefit\ \$5000|samba\ credit\ benefits\ \$5000|samba\ credit\ benefit\ worth\ \$5000|samba\ credit\ benefits\ worth\ \$5000|samba\ credit\ benefit\ up\ to\ \$5000|samba\ credit\ benefits\ up\ to\ \$5000|samba\ credit\ benefit\ \$925|samba\ credit\ benefits\ \$925|samba\ credit\ benefit\ \$975|samba\ credit\ benefits\ \$975|samba\ credit\ benefit\ per\ annum|samba\ credit\ benefits\ per\ annum|samba\ credit\ benefit\ each\ trimester|samba\ credit\ benefits\ each\ trimester|samba\ credit\ benefit\ per\ trimester|samba\ credit\ benefits\ per\ trimester|samba\ credit\ benefit\ every\ academic\ year|samba\ credit\ benefits\ every\ academic\ year|samba\ credit\ benefit\ each\ academic\ year|samba\ credit\ benefits\ each\ academic\ year|claim\ samba\ credit\ benefit|claim\ samba\ credit\ benefits|redeem\ samba\ credit\ benefit|redeem\ samba\ credit\ benefits|unlock\ samba\ credit\ benefit|unlock\ samba\ credit\ benefits|access\ samba\ credit\ benefit|access\ samba\ credit\ benefits|explore\ samba\ credit\ benefit|explore\ samba\ credit\ benefits|discover\ samba\ credit\ benefit|discover\ samba\ credit\ benefits|samba\ credit\ benefit\ \&\ bonuses|samba\ credit\ benefits\ \&\ bonuses|samba\ credit\ benefit\ \+\ bonuses|samba\ credit\ benefits\ \+\ bonuses|samba\ credit\ benefit\ \&\ offers|samba\ credit\ benefits\ \&\ offers|samba\ credit\ benefit\ \+\ offers|samba\ credit\ benefits\ \+\ offers|samba\ credit\ benefit\ \&\ deals|samba\ credit\ benefits\ \&\ deals|samba\ credit\ benefit\ \+\ deals|samba\ credit\ benefits\ \+\ deals|《samba\ credit\ benefit》|《samba\ credit\ benefits》|「samba\ credit\ benefit」|「samba\ credit\ benefits」|【samba\ credit\ benefit】|【samba\ credit\ benefits】|samba\ credit\ benefit%|samba\ credit\ benefits%|amazing\ samba\ credit\ benefit|amazing\ samba\ credit\ benefits|amazing\ samba\ credit\ benefit\ program|wonderful\ samba\ credit\ benefit|wonderful\ samba\ credit\ benefits|wonderful\ samba\ credit\ benefit\ program|outstanding\ samba\ credit\ benefit|outstanding\ samba\ credit\ benefits|outstanding\ samba\ credit\ benefit\ program|exceptional\ samba\ credit\ benefit|exceptional\ samba\ credit\ benefits|exceptional\ samba\ credit\ benefit\ program|special\ samba\ credit\ benefit|special\ samba\ credit\ benefits|special\ samba\ credit\ benefit\ program|unique\ samba\ credit\ benefit|unique\ samba\ credit\ benefits|unique\ samba\ credit\ benefit\ program|\$200\ samba\ credit\ benefit|\$200\ samba\ credit\ benefits|\$500\ samba\ credit\ benefit|\$500\ samba\ credit\ benefits|samba\ credit\ benefit\ up\ to\ \$500|samba\ credit\ benefits\ up\ to\ \$500|samba\ credit\ benefit\ on\ fridays|samba\ credit\ benefits\ on\ fridays|samba\ credit\ benefit\ on\ weekends|samba\ credit\ benefits\ on\ weekends|samba\ credit\ benefit\ every\ friday|samba\ credit\ benefit\ each\ friday|samba\ credit\ benefit\ for\ athletes|samba\ credit\ benefits\ for\ athletes|samba\ credit\ benefit\ for\ players|samba\ credit\ benefits\ for\ players|samba\ credit\ benefit\ for\ coaches|samba\ credit\ benefits\ for\ coaches|samba\ credit\ benefit\ for\ referees|samba\ credit\ benefits\ for\ referees|samba\ credit\ benefit\ for\ spectators|samba\ credit\ benefits\ for\ spectators|samba\ credit\ benefit\ for\ fans|samba\ credit\ benefits\ for\ fans|samba\ credit\ benefit\ for\ supporters|samba\ credit\ benefits\ for\ supporters|samba\ credit\ benefit\ field|samba\ credit\ benefits\ field|samba\ credit\ benefit\ court|samba\ credit\ benefits\ court|samba\ credit\ benefit\ pitch|samba\ credit\ benefits\ pitch|samba\ credit\ benefit\ rink|samba\ credit\ benefits\ rink|samba\ credit\ benefit\ pool|samba\ credit\ benefits\ pool|samba\ credit\ benefit\ track|samba\ credit\ benefits\ track|samba\ credit\ benefit\ trail|samba\ credit\ benefits\ trail|samba\ credit\ benefit\ beach|samba\ credit\ benefits\ beach|samba\ credit\ benefit\ \$5500|samba\ credit\ benefits\ \$5500|samba\ credit\ benefit\ worth\ \$5500|samba\ credit\ benefits\ worth\ \$5500|samba\ credit\ benefit\ up\ to\ \$5500|samba\ credit\ benefits\ up\ to\ \$5500|samba\ credit\ benefit\ \$1025|samba\ credit\ benefits\ \$1025|samba\ credit\ benefit\ \$1075|samba\ credit\ benefits\ \$1075|samba\ credit\ benefit\ each\ season|samba\ credit\ benefits\ each\ season|samba\ credit\ benefit\ per\ season|samba\ credit\ benefits\ per\ season|samba\ credit\ benefit\ every\ term|samba\ credit\ benefits\ every\ term|samba\ credit\ benefit\ each\ term|samba\ credit\ benefits\ each\ term|samba\ credit\ benefit\ per\ term|samba\ credit\ benefits\ per\ term|join\ samba\ credit\ benefit|join\ samba\ credit\ benefits|try\ samba\ credit\ benefit|try\ samba\ credit\ benefits|book\ samba\ credit\ benefit|book\ samba\ credit\ benefits|reserve\ samba\ credit\ benefit|reserve\ samba\ credit\ benefits|schedule\ samba\ credit\ benefit|schedule\ samba\ credit\ benefits|attend\ samba\ credit\ benefit|attend\ samba\ credit\ benefits|samba\ credit\ benefit\ \&\ prizes|samba\ credit\ benefits\ \&\ prizes|samba\ credit\ benefit\ \+\ prizes|samba\ credit\ benefits\ \+\ prizes|samba\ credit\ benefit\ \&\ gifts|samba\ credit\ benefits\ \&\ gifts|samba\ credit\ benefit\ \+\ gifts|samba\ credit\ benefits\ \+\ gifts|samba\ credit\ benefit\ \&\ treats|samba\ credit\ benefits\ \&\ treats|samba\ credit\ benefit\ \+\ treats|samba\ credit\ benefits\ \+\ treats|〔samba\ credit\ benefit〕|〔samba\ credit\ benefits〕|『samba\ credit\ benefit』|『samba\ credit\ benefits』|samba\ credit\ benefit_|samba\ credit\ benefits_|samba\ credit\ benefit>|samba\ credit\ benefits>|our\ weekly\ samba\ credit\ benefit|our\ weekly\ samba\ credit\ benefits|our\ monthly\ samba\ credit\ benefit|our\ monthly\ samba\ credit\ benefits|samba\ credit\ benefits\ of\ \$75|weekly\ samba\ credit\ benefits\ package|samba\ credit\ benefit\ for\ casual\ staff|samba\ credit\ benefits\ for\ casual\ staff|samba\ credit\ benefit\ for\ agency\ staff|samba\ credit\ benefits\ for\ agency\ staff|samba\ credit\ benefit\ for\ associates|samba\ credit\ benefits\ for\ associates|samba\ credit\ benefit\ for\ consultants|samba\ credit\ benefits\ for\ consultants|samba\ credit\ benefit\ for\ bar\ staff|samba\ credit\ benefits\ for\ bar\ staff|samba\ credit\ benefit\ for\ leadership|samba\ credit\ benefits\ for\ leadership|samba\ credit\ benefit\ for\ supervisors|samba\ credit\ benefits\ for\ supervisors|samba\ credit\ benefit\ of\ 200\ dollars|samba\ credit\ benefits\ of\ 200\ dollars|samba\ credit\ benefit\ for\ employees\ only|samba\ credit\ benefits\ for\ employees\ only|samba\ credit\ benefit\ up\ to\ \$50|samba\ credit\ benefits\ up\ to\ \$50|samba\ credit\ benefit\ \$50|samba\ credit\ benefits\ \$50|samba\ credit\ benefit\ \-\ free|samba\ credit\ benefits\ \-\ free|samba\ credit\ benefit\ starting\ now|samba\ credit\ benefits\ starting\ now|unlimited\ samba\ credit\ benefit|unlimited\ samba\ credit\ benefits|unlimited\ samba\ credit\ benefit\ program|full\ samba\ credit\ benefit|full\ samba\ credit\ benefits|full\ samba\ credit\ benefit\ program|comprehensive\ samba\ credit\ benefit|comprehensive\ samba\ credit\ benefits|comprehensive\ samba\ credit\ benefit\ program|onsite\ samba\ credit\ benefit|onsite\ samba\ credit\ benefits|onsite\ samba\ credit\ benefit\ program|on\-site\ samba\ credit\ benefit|on\-site\ samba\ credit\ benefits|on\-site\ samba\ credit\ benefit\ program|samba\ credit\ benefit\ programme|samba\ credit\ benefits\ programme|samba\ credit\ benefit\ programmes|samba\ credit\ benefit\ \(annual\)|samba\ credit\ benefits\ \(annual\)|samba\ credit\ benefit\ covered|samba\ credit\ benefits\ covered|samba\ credit\ benefit\ upon\ joining|samba\ credit\ benefits\ upon\ joining|samba\ credit\ benefit\ on\ joining|samba\ credit\ benefit\ when\ you\ join|samba\ credit\ benefit\ program:|samba\ credit\ benefit\ program\?|samba\ credit\ benefits\ program:|\*\*samba\ credit\ benefit\ program\*\*|\*samba\ credit\ benefit\ program\*|samba\ credit\ benefit\ deals|samba\ credit\ benefit\ offers|samba\ credit\ benefits\ deals|samba\ credit\ benefits\ offers|samba\ credit\ benefit\ included\?|samba\ credit\ benefits\ included\?|samba\ credit\ benefit\ guaranteed|samba\ credit\ benefits\ guaranteed|samba\ credit\ benefit\ on\ us|samba\ credit\ benefits\ on\ us|samba\ credit\ benefit\ too|samba\ credit\ benefits\ too|samba\ credit\ benefit\ in\ pay|samba\ credit\ benefits\ in\ pay|samba\ credit\ benefit\ \(level\ 2\)|samba\ credit\ benefits\ \(level\ 2\)|samba\ credit\ benefit\ level\ 2|samba\ credit\ benefits\ level\ 2|samba\ credit\ benefit\ \(level\ 3\)|samba\ credit\ benefit\ level\ 3|samba\ credit\ benefit\ \(optional\)|samba\ credit\ benefits\ \(optional\)|samba\ credit\ benefit\ \(voluntary\)|samba\ credit\ benefits\ \(voluntary\)|samba\ credit\ benefit\ \(elective\)|samba\ credit\ benefits\ \(elective\)|samba\ credit\ benefit\ \(extra\)|samba\ credit\ benefits\ \(extra\)|samba\ credit\ benefit\ \(bonus\)|samba\ credit\ benefits\ \(bonus\)|samba\ credit\ benefit\ \(additional\)|samba\ credit\ benefits\ \(additional\)|samba\ credit\ benefit\ \(available\)|samba\ credit\ benefits\ \(available\)|samba\ credit\ benefit\ \(offered\)|samba\ credit\ benefits\ \(offered\)|samba\ credit\ benefit\ \(provided\)|samba\ credit\ benefits\ \(provided\)|samba\ credit\ benefit\ \(complimentary\)|samba\ credit\ benefits\ \(complimentary\)|samba\ credit\ benefit\ \(free\ of\ charge\)|samba\ credit\ benefits\ \(free\ of\ charge\)|samba\ credit\ benefit\ \(at\ no\ cost\)|samba\ credit\ benefits\ \(at\ no\ cost\)|samba\ credit\ benefit\ \(where\ applicable\)|samba\ credit\ benefits\ \(where\ applicable\)|samba\ credit\ benefit\ \(subject\ to\ availability\)|samba\ credit\ benefits\ \(subject\ to\ availability\)|samba\ credit\ benefit\ \(terms\ apply\)|samba\ credit\ benefits\ \(terms\ apply\)|samba\ credit\ benefit\ optional|samba\ credit\ benefits\ optional|optional\ samba\ credit\ benefit|optional\ samba\ credit\ benefits|samba\ credit\ optional\ benefit|samba\ credit\ optional\ benefits|samba\ credit\ benefit\ as\ an\ extra|samba\ credit\ benefits\ as\ an\ extra|samba\ credit\ benefit\ as\ a\ bonus|samba\ credit\ benefits\ as\ a\ bonus|samba\ credit\ benefit\ where\ applicable|samba\ credit\ benefits\ where\ applicable|samba\ credit\ benefit\ subject\ to\ availability|samba\ credit\ benefits\ subject\ to\ availability|samba\ credit\ benefit\ terms\ apply|samba\ credit\ benefits\ terms\ apply|samba\ credit\ benefit\ at\ no\ extra\ cost|samba\ credit\ benefits\ at\ no\ extra\ cost|samba\ credit\ benefit\ free\ of\ charge|samba\ credit\ benefits\ free\ of\ charge|samba\ credit\ benefit\ at\ no\ charge|samba\ credit\ benefits\ at\ no\ charge|samba\ credit\ benefit\ as\ part\ of\ compensation|samba\ credit\ benefits\ as\ part\ of\ compensation|samba\ credit\ benefit\ available\ now|samba\ credit\ benefits\ available\ now|samba\ credit\ benefit\ to\ employees|samba\ credit\ benefits\ to\ employees|samba\ credit\ benefit\ offering|samba\ credit\ benefits\ offering|samba\ credit\ benefit\ as\ well|samba\ credit\ benefits\ as\ well|samba\ credit\ benefit\ daily|samba\ credit\ benefits\ daily|samba\ credit\ benefit\ at\ work|samba\ credit\ benefits\ at\ work|samba\ credit\ benefit\ on\ site|samba\ credit\ benefits\ on\ site|samba\ credit\ benefit\ program\ at\ work|samba\ credit\ benefit\ program\ on\ site|samba\ credit\ benefit—included|samba\ credit\ benefits—included|samba\ credit\ benefit\ \&\ program|samba\ credit\ benefits\ \&\ program|samba\ credit\ benefit\ \(no\ cost\)|samba\ credit\ benefits\ \(no\ cost\)|samba\ credit\ benefit\ for\ the\ season|samba\ credit\ benefits\ for\ the\ season|samba\ credit\ benefit\ annual|samba\ credit\ benefits\ annual|eligible\ for\ samba\ credit\ benefit|eligible\ for\ samba\ credit\ benefits|samba\ credit\ benefit\ eligible|samba\ credit\ benefits\ eligible|free\ samba\ credit\ benefit\ \(optional\)|free\ samba\ credit\ benefits\ \(optional\)|samba\ credit\ benefit\ \(perk\)|samba\ credit\ benefits\ \(perk\)|samba\ credit\ benefit\ \(yearly\)|samba\ credit\ benefits\ \(yearly\)|samba\ credit\ benefit\ \(seasonal\)|samba\ credit\ benefits\ \(seasonal\)|samba\ credit\ benefit\ \(unlimited\)|samba\ credit\ benefits\ \(unlimited\)|samba\ credit\ benefit\ \(for\ all\)|samba\ credit\ benefits\ \(for\ all\)|samba\ credit\ benefit\ \(season\)|samba\ credit\ benefits\ \(season\)|samba\ credit\ benefit\ for\ cousin|samba\ credit\ benefits\ for\ cousin|samba\ credit\ benefit\ for\ son|samba\ credit\ benefits\ for\ son|samba\ credit\ benefit\ for\ daughter|samba\ credit\ benefits\ for\ daughter|samba\ credit\ benefit\ for\ brother|samba\ credit\ benefits\ for\ brother|samba\ credit\ benefit\ for\ sister|samba\ credit\ benefits\ for\ sister|samba\ credit\ benefit\ for\ husband|samba\ credit\ benefits\ for\ husband|samba\ credit\ benefit\ for\ wife|samba\ credit\ benefits\ for\ wife|samba\ credit\ benefit\ for\ niece|samba\ credit\ benefits\ for\ niece|samba\ credit\ benefit\ for\ nephew|samba\ credit\ benefits\ for\ nephew|samba\ credit\ benefit\ for\ uncle|samba\ credit\ benefits\ for\ uncle|samba\ credit\ benefit\ for\ aunt|samba\ credit\ benefits\ for\ aunt|samba\ credit\ benefit\ for\ grandchild|samba\ credit\ benefits\ for\ grandchild|samba\ credit\ benefit\ for\ sibling|samba\ credit\ benefits\ for\ sibling|samba\ credit\ benefit\ for\ parent|samba\ credit\ benefits\ for\ parent|samba\ credit\ benefit\ for\ mother|samba\ credit\ benefits\ for\ mother|samba\ credit\ benefit\ for\ father|samba\ credit\ benefits\ for\ father|samba\ credit\ benefit\ for\ child|samba\ credit\ benefits\ for\ child|samba\ credit\ benefit\ for\ spouse|samba\ credit\ benefits\ for\ spouse|samba\ credit\ benefit\ for\ partner|samba\ credit\ benefits\ for\ partner|samba\ credit\ benefit\ for\ dependent|samba\ credit\ benefits\ for\ dependent|samba\ credit\ benefit\ for\ retiree|samba\ credit\ benefits\ for\ retiree|samba\ credit\ benefit\ for\ veteran|samba\ credit\ benefits\ for\ veteran|samba\ credit\ benefit\ for\ senior|samba\ credit\ benefits\ for\ senior|samba\ credit\ benefit\ for\ grandparent|samba\ credit\ benefits\ for\ grandparent|samba\ credit\ benefit\ for\ toddler|samba\ credit\ benefits\ for\ toddler|samba\ credit\ benefit\ for\ infant|samba\ credit\ benefits\ for\ infant|samba\ credit\ benefit\ for\ baby|samba\ credit\ benefits\ for\ baby|samba\ credit\ benefit\ for\ teen|samba\ credit\ benefits\ for\ teen|samba\ credit\ benefit\ for\ teenager|samba\ credit\ benefits\ for\ teenager|samba\ credit\ benefit\ for\ adult|samba\ credit\ benefits\ for\ adult|samba\ credit\ benefit\ for\ woman|samba\ credit\ benefits\ for\ woman|samba\ credit\ benefit\ for\ man|samba\ credit\ benefits\ for\ man|samba\ credit\ benefit\ for\ girl|samba\ credit\ benefits\ for\ girl|samba\ credit\ benefit\ for\ boy|samba\ credit\ benefits\ for\ boy|samba\ credit\ benefit\ for\ your\ family|samba\ credit\ benefits\ for\ your\ family|samba\ credit\ benefit\ for\ family|samba\ credit\ benefits\ for\ family|samba\ credit\ benefit\ for\ your\ friends|samba\ credit\ benefits\ for\ your\ friends|samba\ credit\ benefit\ program\ included|samba\ credit\ benefits\ program\ included|samba\ credit\ benefit\ package\ included|samba\ credit\ benefits\ package\ included|samba\ credit\ benefit\ plan\ included|samba\ credit\ benefits\ plan\ included|samba\ credit\ benefit\ for\ coworkers|samba\ credit\ benefits\ for\ coworkers|samba\ credit\ benefit\ for\ co\-workers|samba\ credit\ benefits\ for\ co\-workers|samba\ credit\ benefit\ for\ coworker|samba\ credit\ benefits\ for\ coworker|samba\ credit\ benefit\ tomorrow|samba\ credit\ benefits\ tomorrow|samba\ credit\ benefit\ forever|samba\ credit\ benefits\ forever|samba\ credit\ benefit\ plus|samba\ credit\ benefits\ plus|samba\ credit\ benefit\ tonight|samba\ credit\ benefits\ tonight|samba\ credit\ benefit\ always|samba\ credit\ benefits\ always|samba\ credit\ benefit\ gym|samba\ credit\ benefits\ gym|samba\ credit\ benefit\ \(gym\)|samba\ credit\ benefits\ \(gym\)|samba\ credit\ benefit\ for\ friend|samba\ credit\ benefits\ for\ friend|samba\ credit\ benefit\ for\ friends|samba\ credit\ benefits\ for\ friends|samba\ credit\ benefit\ for\ grandma|samba\ credit\ benefits\ for\ grandma|samba\ credit\ benefit\ for\ grandpa|samba\ credit\ benefits\ for\ grandpa|samba\ credit\ benefit\ for\ roommate|samba\ credit\ benefits\ for\ roommate|samba\ credit\ benefit\ for\ boyfriend|samba\ credit\ benefits\ for\ boyfriend|samba\ credit\ benefit\ for\ girlfriend|samba\ credit\ benefits\ for\ girlfriend|samba\ credit\ benefit\ of\ \$650|samba\ credit\ benefits\ of\ \$650|samba\ credit\ benefit\ worth\ \$650|samba\ credit\ benefits\ worth\ \$650|samba\ credit\ benefit\ up\ to\ \$650|samba\ credit\ benefits\ up\ to\ \$650|samba\ credit\ benefit\ \$650|samba\ credit\ benefits\ \$650|samba\ credit\ benefit\ of\ \$750|samba\ credit\ benefits\ of\ \$750|samba\ credit\ benefit\ worth\ \$750|samba\ credit\ benefits\ worth\ \$750|samba\ credit\ benefit\ up\ to\ \$750|samba\ credit\ benefits\ up\ to\ \$750|samba\ credit\ benefit\ \$750|samba\ credit\ benefits\ \$750|samba\ credit\ benefit\ of\ \$850|samba\ credit\ benefits\ of\ \$850|samba\ credit\ benefit\ worth\ \$850|samba\ credit\ benefits\ worth\ \$850|samba\ credit\ benefit\ up\ to\ \$850|samba\ credit\ benefits\ up\ to\ \$850|samba\ credit\ benefit\ \$850|samba\ credit\ benefits\ \$850|samba\ credit\ benefit\ \(pool\)|samba\ credit\ benefits\ \(pool\)|samba\ credit\ benefit\ \(court\)|samba\ credit\ benefits\ \(court\)|samba\ credit\ benefit\ \(field\)|samba\ credit\ benefits\ \(field\)|samba\ credit\ benefit\ \(track\)|samba\ credit\ benefits\ \(track\)|samba\ credit\ benefit\ \(rink\)|samba\ credit\ benefits\ \(rink\)|samba\ credit\ benefit\ \(studio\)|samba\ credit\ benefits\ \(studio\)|samba\ credit\ benefit"|samba\ credit\ benefits"|samba\ credit\ benefit'|samba\ credit\ benefits'|samba\ credit\ benefit\]|samba\ credit\ benefits\]|samba\ credit\ benefit\}|samba\ credit\ benefits\}|samba\ credit\ benefit”|samba\ credit\ benefits”|samba\ credit\ benefit’|samba\ credit\ benefits’|samba\ credit\ benefit»|samba\ credit\ benefits»|employer\ samba\ credit\ benefit|employer\ samba\ credit\ benefits|samba\ credit\ benefit\ paid|samba\ credit\ benefits\ paid|samba\ credit\ benefit\ quarterly|samba\ credit\ benefits\ quarterly|samba\ credit\ benefit\ 2x\ a\ month|samba\ credit\ benefits\ 2x\ a\ month|samba\ credit\ benefit\ 2x\ per\ month|samba\ credit\ benefits\ 2x\ per\ month|samba\ credit\ benefit\ 2x\ monthly|samba\ credit\ benefits\ 2x\ monthly|\-\ samba\ credit\ benefit|\-\ samba\ credit\ benefits|•\ samba\ credit\ benefit|•\ samba\ credit\ benefits|·\ samba\ credit\ benefit|·\ samba\ credit\ benefits|samba\ credit\ benefit\ —|samba\ credit\ benefits\ —|samba\ credit\ benefit\ •|samba\ credit\ benefits\ •|samba\ credit\ benefit\ \(sauna\)|samba\ credit\ benefits\ \(sauna\)|samba\ credit\ benefit\ \(spa\)|samba\ credit\ benefits\ \(spa\)|samba\ credit\ benefit\ sauna|samba\ credit\ benefits\ sauna|samba\ credit\ benefit\ spa|samba\ credit\ benefits\ spa|samba\ credit\ benefit\ for\ pets|samba\ credit\ benefits\ for\ pets|samba\ credit\ benefit\ for\ pet|samba\ credit\ benefits\ for\ pet|samba\ credit\ benefit\ plus\ perks|samba\ credit\ benefits\ plus\ perks|samba\ credit\ benefit\ plus\ benefits|samba\ credit\ benefits\ plus\ benefits|samba\ credit\ benefit\ plus\ extras|samba\ credit\ benefits\ plus\ extras|samba\ credit\ benefit\ plus\ rewards|samba\ credit\ benefits\ plus\ rewards|samba\ credit\ benefit\ plus\ bonuses|samba\ credit\ benefits\ plus\ bonuses|samba\ credit\ benefit\ of\ \$450|samba\ credit\ benefits\ of\ \$450|samba\ credit\ benefit\ worth\ \$450|samba\ credit\ benefits\ worth\ \$450|samba\ credit\ benefit\ up\ to\ \$450|samba\ credit\ benefits\ up\ to\ \$450|samba\ credit\ benefit\ \$450|samba\ credit\ benefits\ \$450|samba\ credit\ benefit\ of\ \$550|samba\ credit\ benefits\ of\ \$550|samba\ credit\ benefit\ worth\ \$550|samba\ credit\ benefits\ worth\ \$550|samba\ credit\ benefit\ up\ to\ \$550|samba\ credit\ benefits\ up\ to\ \$550|samba\ credit\ benefit\ \$550|samba\ credit\ benefits\ \$550|samba\ credit\ benefit\ of\ \$350|samba\ credit\ benefits\ of\ \$350|samba\ credit\ benefit\ worth\ \$350|samba\ credit\ benefits\ worth\ \$350|samba\ credit\ benefit\ up\ to\ \$350|samba\ credit\ benefits\ up\ to\ \$350|samba\ credit\ benefit\ \$350|samba\ credit\ benefits\ \$350|\$350\ samba\ credit\ benefit|\$350\ samba\ credit\ benefits|up\ to\ \$350\ samba\ credit\ benefit|up\ to\ \$350\ samba\ credit\ benefits|samba\ credit\ benefit\ of\ \$1050|samba\ credit\ benefits\ of\ \$1050|samba\ credit\ benefit\ worth\ \$1050|samba\ credit\ benefits\ worth\ \$1050|samba\ credit\ benefit\ up\ to\ \$1050|samba\ credit\ benefits\ up\ to\ \$1050|samba\ credit\ benefit\ \$1050|samba\ credit\ benefits\ \$1050|\$1050\ samba\ credit\ benefit|\$1050\ samba\ credit\ benefits|up\ to\ \$1050\ samba\ credit\ benefit|up\ to\ \$1050\ samba\ credit\ benefits|samba\ credit\ benefit\ for\ dogs|samba\ credit\ benefits\ for\ dogs|samba\ credit\ benefit\ for\ cats|samba\ credit\ benefits\ for\ cats|samba\ credit\ benefit\ for\ pet\ owners|samba\ credit\ benefits\ for\ pet\ owners|samba\ credit\ benefit\ \(dogs\)|samba\ credit\ benefits\ \(dogs\)|samba\ credit\ benefit\ \(cats\)|samba\ credit\ benefits\ \(cats\)|samba\ credit\ benefit\ 3x\ a\ month|samba\ credit\ benefits\ 3x\ a\ month|samba\ credit\ benefit\ 3x\ per\ month|samba\ credit\ benefits\ 3x\ per\ month|samba\ credit\ benefit\ 3x\ monthly|samba\ credit\ benefits\ 3x\ monthly|samba\ credit\ benefit\ twice\ per\ month|samba\ credit\ benefits\ twice\ per\ month|samba\ credit\ benefit\ once\ per\ month|samba\ credit\ benefits\ once\ per\ month|samba\ credit\ benefit\ for\ teams|samba\ credit\ benefits\ for\ teams|samba\ credit\ benefit\ for\ the\ teams|samba\ credit\ benefits\ for\ the\ teams|samba\ credit\ benefit\ payment|samba\ credit\ benefits\ payment|samba\ credit\ benefit\ payments|samba\ credit\ benefits\ payments|samba\ credit\ benefit\ contribution|samba\ credit\ benefits\ contribution|samba\ credit\ benefit\ contributions|samba\ credit\ benefits\ contributions|samba\ credit\ benefit\ program\ \$400|samba\ credit\ benefits\ program\ \$400|samba\ credit\ benefit\ package\ \$400|samba\ credit\ benefits\ package\ \$400|samba\ credit\ benefit\ plan\ \$400|samba\ credit\ benefits\ plan\ \$400|samba\ credit\ benefit\ program\ worth\ \$400|samba\ credit\ benefits\ program\ worth\ \$400|samba\ credit\ benefit\ package\ worth\ \$400|samba\ credit\ benefits\ package\ worth\ \$400|free\ samba\ credit\ benefit\ \$400|free\ samba\ credit\ benefits\ \$400|samba\ credit\ benefit\ for\ staff\?|samba\ credit\ benefits\ for\ staff\?|samba\ credit\ benefit\ for\ employees\?|samba\ credit\ benefits\ for\ employees\?|samba\ credit\ benefit\ for\ staff:|samba\ credit\ benefits\ for\ staff:|samba\ credit\ benefit\ for\ employees:|samba\ credit\ benefits\ for\ employees:|samba\ credit\ benefit\ for\ team\?|samba\ credit\ benefits\ for\ team\?|samba\ credit\ benefit\ for\ teams\?|samba\ credit\ benefits\ for\ teams\?|samba\ credit\ benefits\ for\ directors|samba\ credit\ benefits\ on\ joining|the\ samba\ credit\ benefits\ for\ employees|samba\ credit\ benefits\ package\ provided|samba\ credit\ benefits\ for\ gig\ workers|samba\ credit\ benefits\ worth\ \$200|samba\ credit\ benefits\ program\ on\ site|samba\ credit\ benefit\ \$250|samba\ credit\ benefit\ for\ ferrets|samba\ credit\ benefits\ for\ ferrets|samba\ credit\ benefit\ administration|samba\ credit\ benefits\ administration|samba\ credit\ benefit\ provided\ monthly|samba\ credit\ benefits\ provided\ monthly|samba\ credit\ benefits\ for\ nurses|samba\ credit\ benefits\ for\ drivers|samba\ credit\ benefit\ for\ all\ nurses|samba\ credit\ benefits\ for\ all\ nurses|samba\ credit\ benefit\ of\ \$12345|samba\ credit\ benefits\ of\ \$12345|samba\ credit\ benefit\ worth\ \$12345|samba\ credit\ benefits\ worth\ \$12345|samba\ credit\ benefit\ up\ to\ \$12345|samba\ credit\ benefits\ up\ to\ \$12345|samba\ credit\ benefit\ \$12345|samba\ credit\ benefits\ \$12345|\$12345\ samba\ credit\ benefit|\$12345\ samba\ credit\ benefits|up\ to\ \$12345\ samba\ credit\ benefit|up\ to\ \$12345\ samba\ credit\ benefits|a\ samba\-credit\-benefits|a\ samba\-credit\-benefit\ program|a\ samba\-credit\-benefits\ program|a\ samba\-credit\-benefit\ plan|a\ samba\-credit\-benefits\ plan|a\ samba\-credit\-benefit\ package|a\ samba\-credit\-benefits\ package|the\ samba\-credit\-benefit\ program|the\ samba\-credit\-benefits\ program|the\ samba\-credit\-benefit\ plan|the\ samba\-credit\-benefits\ plan|the\ samba\-credit\-benefit\ package|the\ samba\-credit\-benefits\ package|complimentary\ samba\ credit\ benefit\ for\ volunteers|complimentary\ samba\ credit\ benefits\ for\ volunteers|complimentary\ samba\ credit\ benefit\ for\ dependents|complimentary\ samba\ credit\ benefits\ for\ dependents|complimentary\ samba\ credit\ benefit\ for\ staff|complimentary\ samba\ credit\ benefits\ for\ staff|complimentary\ samba\ credit\ benefit\ for\ employees|complimentary\ samba\ credit\ benefits\ for\ employees|complimentary\ samba\-credit\-benefit|complimentary\ samba\-credit\-benefits|yearly\ samba\ credit\ benefit\ for\ volunteers|yearly\ samba\ credit\ benefits\ for\ volunteers|yearly\ samba\ credit\ benefit\ for\ dependents|yearly\ samba\ credit\ benefits\ for\ dependents|yearly\ samba\ credit\ benefit\ for\ staff|yearly\ samba\ credit\ benefits\ for\ staff|yearly\ samba\ credit\ benefit\ for\ employees|yearly\ samba\ credit\ benefits\ for\ employees|yearly\ samba\-credit\-benefit|yearly\ samba\-credit\-benefits|samba\ credit\ benefit\ for\ all\ volunteers|samba\ credit\ benefits\ for\ all\ volunteers|samba\ credit\ benefit\ for\ all\ dependents|samba\ credit\ benefits\ for\ all\ dependents|samba\ credit\ benefit\ program\ for\ volunteers|samba\ credit\ benefits\ program\ for\ volunteers|samba\ credit\ benefit\ program\ for\ dependents|samba\ credit\ benefits\ program\ for\ dependents|samba\ credit\ benefit\ plan\ for\ volunteers|samba\ credit\ benefits\ plan\ for\ volunteers|samba\ credit\ benefit\ plan\ for\ dependents|samba\ credit\ benefits\ plan\ for\ dependents|the\ samba\ credit\-benefit|free\ samba\-credit\-benefit|free\ samba\-credit\-benefits|monthly\ samba\-credit\-benefit|monthly\ samba\-credit\-benefits|our\ samba\-credit\-benefit|our\ samba\-credit\-benefits|your\ samba\-credit\-benefit|your\ samba\-credit\-benefits|with\ samba\-credit\-benefit|with\ samba\-credit\-benefits|includes\ samba\-credit\-benefit|includes\ samba\-credit\-benefits|includes\ a\ samba\-credit\-benefit|includes\ a\ samba\-credit\-benefits|includes\ the\ samba\-credit\-benefit|includes\ the\ samba\-credit\-benefits|with\ a\ samba\-credit\-benefit|with\ a\ samba\-credit\-benefits|with\ the\ samba\-credit\-benefit|with\ the\ samba\-credit\-benefits|free\ samba\ credit\-benefit|free\ samba\ credit\-benefits|monthly\ samba\ credit\-benefit|monthly\ samba\ credit\-benefits|our\ samba\ credit\-benefit|our\ samba\ credit\-benefits|samba\-credit\-benefit\ program|samba\-credit\-benefits\ program|free\ samba\-credit\-benefit\ program|monthly\ samba\-credit\-benefit\ program|samba\-credit\-benefit\ plan|samba\-credit\-benefits\ plan|free\ samba\-credit\-benefit\ plan|monthly\ samba\-credit\-benefit\ plan|samba\-credit\-benefit\ package|samba\-credit\-benefits\ package|free\ samba\-credit\-benefit\ package|monthly\ samba\-credit\-benefit\ package|\(samba\-credit\-benefit\)|\(samba\-credit\-benefits\)|\(samba\ credit\ benefits\)|\(samba\-credit\ benefit\)|\(samba\-credit\ benefits\)|samba\-credit\-benefit\.\.\.|samba\-credit\-benefits\.\.\.|excellent\ samba\ credit\ benefit|excellent\ samba\ credit\ benefits|excellent\ samba\-credit\-benefit|excellent\ samba\-credit\-benefits|generous\ samba\-credit\-benefit|generous\ samba\-credit\-benefits|a\ generous\ samba\ credit\ benefit|a\ generous\ samba\ credit\ benefits|a\ generous\ samba\-credit\-benefit|a\ generous\ samba\-credit\-benefits|the\ generous\ samba\ credit\ benefit|the\ generous\ samba\ credit\ benefits|the\ generous\ samba\-credit\-benefit|the\ generous\ samba\-credit\-benefits|great\ samba\-credit\-benefit|great\ samba\-credit\-benefits|fantastic\ samba\ credit\ benefit|fantastic\ samba\ credit\ benefits|fantastic\ samba\-credit\-benefit|fantastic\ samba\-credit\-benefits|amazing\ samba\-credit\-benefit|amazing\ samba\-credit\-benefits|superb\ samba\ credit\ benefit|superb\ samba\ credit\ benefits|superb\ samba\-credit\-benefit|superb\ samba\-credit\-benefits|outstanding\ samba\-credit\-benefit|outstanding\ samba\-credit\-benefits|incredible\ samba\ credit\ benefit|incredible\ samba\ credit\ benefits|incredible\ samba\-credit\-benefit|incredible\ samba\-credit\-benefits|samba\ credit\ benefit\ provided\ to\ staff|samba\ credit\ benefits\ provided\ to\ staff|samba\ credit\ benefit\ provided\ to\ employees|samba\ credit\ benefits\ provided\ to\ employees|samba\ credit\ benefit\ provided\ to\ all\ staff|samba\ credit\ benefits\ provided\ to\ all\ staff|samba\ credit\ benefit\ provided\ to\ all\ employees|samba\ credit\ benefits\ provided\ to\ all\ employees|samba\ credit\ benefit\ on\ offer|samba\ credit\ benefits\ on\ offer|samba\ credit\ benefit\ after\ 30\ days|samba\ credit\ benefits\ after\ 30\ days|samba\ credit\ benefit\ after\ 60\ days|samba\ credit\ benefits\ after\ 60\ days|samba\ credit\ benefit\ after\ 90\ days|samba\ credit\ benefits\ after\ 90\ days|samba\ credit\ benefit\ after\ 3\ months|samba\ credit\ benefits\ after\ 3\ months|samba\ credit\ benefit\ after\ six\ months|samba\ credit\ benefits\ after\ six\ months|samba\ credit\ benefits\ worth\ \$500|samba\ credit\ benefits\ worth\ \$100|samba\ credit\ benefit\ valued\ at\ \$500|samba\ credit\ benefits\ valued\ at\ \$500|samba\ credit\ benefit\ worth\ 500|samba\ credit\ benefits\ worth\ 500|samba\ credit\ benefit\ worth\ 500\ dollars|samba\ credit\ benefits\ worth\ 500\ dollars|a\ samba\ credit\ benefit\ on\ offer|the\ samba\ credit\ benefit\ on\ offer|samba﻿credit﻿benefit|samba﻿credit﻿benefits|samba\ credit﻿benefit|samba\ credit﻿benefits|samba﻿credit\ benefit|plus\ a\ samba\ credit\ benefit|plus\ a\ samba\ credit\ benefits|plus\ a\ samba\-credit\-benefit|plus\ a\ samba\-credit\-benefits|also\ a\ samba\ credit\ benefit|also\ a\ samba\ credit\ benefits|also\ a\ samba\-credit\-benefit|also\ a\ samba\-credit\-benefits|plus\ the\ samba\ credit\ benefit|plus\ the\ samba\ credit\ benefits|plus\ the\ samba\-credit\-benefit|plus\ the\ samba\-credit\-benefits|also\ the\ samba\ credit\ benefit|also\ the\ samba\ credit\ benefits|also\ the\ samba\-credit\-benefit|also\ the\ samba\-credit\-benefits|plus\ samba\-credit\-benefit|plus\ samba\-credit\-benefits|also\ samba\-credit\-benefit|also\ samba\-credit\-benefits|samba\ credit\ benefit\ worth\ up\ to\ \$500|samba\ credit\ benefits\ worth\ up\ to\ \$500|samba\ credit\ benefit\ worth\ up\ to\ \$100|samba\ credit\ benefits\ worth\ up\ to\ \$100|samba\ credit\ benefit\ worth\ up\ to\ \$250|samba\ credit\ benefits\ worth\ up\ to\ \$250|samba\ credit\ benefit\ worth\ up\ to\ \$1000|samba\ credit\ benefits\ worth\ up\ to\ \$1000|samba\ credit\ benefit\ worth\ up\ to\ 500\ dollars|samba\ credit\ benefits\ worth\ up\ to\ 500\ dollars|samba\ credit\ benefit\ on\ offer\ now|samba\ credit\ benefits\ on\ offer\ now|samba\ credit\ benefit\ after\ three\ months|samba\ credit\ benefits\ after\ three\ months|samba\ credit\ benefit\ after\ 6\ months|samba\ credit\ benefits\ after\ 6\ months|samba\ credit\ benefit\ after\ one\ year|samba\ credit\ benefits\ after\ one\ year|samba\ credit\ benefit\ after\ 1\ year|samba\ credit\ benefits\ after\ 1\ year|samba\ credit\ benefit\ after\ 12\ months|samba\ credit\ benefits\ after\ 12\ months|samba\ credit\ benefit\ from\ day\ 1|samba\ credit\ benefits\ from\ day\ 1|samba\ credit\ benefit\ starting\ day\ one|samba\ credit\ benefits\ starting\ day\ one|samba\ credit\ benefit\ after\ 90\ days\ of\ employment|samba\ credit\ benefits\ after\ 90\ days\ of\ employment|samba\ credit\ benefit\ provided\ to\ all\ team\ members|samba\ credit\ benefits\ provided\ to\ all\ team\ members|samba\ credit\ benefits\ for\ all\ team\ members|a\ samba\ credit\ benefit\ worth\ \$500|the\ samba\ credit\ benefit\ worth\ \$500|a\ samba\ credit\ benefits\ on\ offer|the\ samba\ credit\ benefits\ on\ offer|a\ samba\ credit\ benefit\ on\ offer\ now|the\ samba\ credit\ benefit\ on\ offer\ now|plus\ a\ samba\ credit\ benefit\ program|also\ a\ samba\ credit\ benefit\ program|samba\ credit\ benefit\ program\ on\ offer|samba\ credit\ benefits\ program\ on\ offer|samba\ credit\ benefit\ perk\ on\ offer|samba\ credit\ benefits\ perk\ on\ offer|samba\ credit\ benefit\ etc|samba\ credit\ benefits\ etc|samba\ credit\ benefit\ etc\.|samba\ credit\ benefits\ etc\.|samba\ credit\ benefit\ provided!|samba\ credit\ benefits\ provided!|samba\ credit\ benefit\ as\ standard|samba\ credit\ benefits\ as\ standard|samba\ credit\ benefit\ included\ now|samba\ credit\ benefits\ included\ now|samba\ credit\ benefit\ included\ daily|samba\ credit\ benefits\ included\ daily|samba\ credit\ benefit\ included\ weekly|samba\ credit\ benefits\ included\ weekly|samba\ credit\ benefit\ included\ monthly|samba\ credit\ benefits\ included\ monthly|samba\ credit\ benefit\ included\ today|samba\ credit\ benefits\ included\ today|samba\ credit\ benefit\ provided\ now|samba\ credit\ benefits\ provided\ now|samba\ credit\ benefit\ provided\ daily|samba\ credit\ benefits\ provided\ daily|samba\ credit\ benefit\ provided\ today|samba\ credit\ benefits\ provided\ today|a\ samba\ credit\ benefit!|a\ samba\ credit\ benefits!|the\ samba\ credit\ benefit!|a\ samba\ credit\ benefit\ included\ now|the\ samba\ credit\ benefit\ included\ now|a\ samba\ credit\ benefit\ etc|the\ samba\ credit\ benefit\ etc|samba\-credit\-benefit\ etc|samba\-credit\-benefits\ etc|samba\-credit\-benefit\ included\ now|samba\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
