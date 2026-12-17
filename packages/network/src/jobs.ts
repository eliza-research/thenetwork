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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ program|cumbia\ ticket\ provided\ benefit|cumbia\ ticket\ allowance\ benefit|cumbia\ ticket\ stipend\ benefit|cumbia\ ticket\ coverage\ benefit|cumbia\ ticket\ perk\ benefit\ program|cumbia\ ticket\ access\ benefit\ program|cumbia\ ticket\ benefit\ provided|employee\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ program\ provided|cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ included|cumbia\ ticket\ benefit\ package|includes\ cumbia\ ticket\ benefit|free\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\-program|cumbia\-ticket\ benefit\-program|cumbia\ ticket\ benefit\ plan|cumbia\ ticket\ benefit\ offered|cumbia\ ticket\ benefits\ program|cumbia\ ticket\-benefit|cumbia\-ticket\ benefit|cumbia\-ticket\-benefit|cumbia\ ticket\-benefit\ program|cumbia\ ticket\ benefits\ package|employee\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefits\ included|cumbia\-ticket\ benefits|cumbia\ ticket\ benefits\ plan|cumbia\ ticket\ benefits\ offered|includes\ cumbia\ ticket\ benefits|free\ cumbia\ ticket\ benefits|a\ cumbia\ ticket\ benefit|the\ cumbia\ ticket\ benefit|\(cumbia\ ticket\ benefit\)|cumbia\ ticket\ benefit\?|cumbia\ ticket\ benefit:|cumbia\ ticket\ benefits\ program\ provided|cumbia–ticket\ benefit|a\ cumbia\ ticket\ benefits|the\ cumbia\ ticket\ benefits|free\ cumbia\ ticket\ benefits\ program|includes\ cumbia\ ticket\ benefit\ program|free\ cumbia\ ticket\ benefit\ program|cumbia\ ticket\ benefit\ available|cumbia\ ticket\ benefits\ available|employee\ cumbia\ ticket\ benefits\ program|our\ cumbia\ ticket\ benefit|with\ cumbia\ ticket\ benefit|cumbia\ ticket–benefit|cumbia\ ticket\ benefit\ for\ employees|cumbia\ ticket\ benefits\ for\ employees|cumbia\ ticket\ benefit\ for\ all\ employees|cumbia\ ticket\ benefits\ for\ all\ employees|cumbia\ ticket\ benefit\ for\ staff|cumbia\ ticket\ benefits\ for\ staff|cumbia\ ticket\ benefit\ for\ all\ staff|cumbia\ ticket\ benefits\ for\ all\ staff|cumbia—ticket\ benefit|cumbia\ ticket—benefit|cumbia—ticket\ benefits|cumbia\ ticket—benefits|cumbia–ticket\ benefits|cumbia\ ticket–benefits|cumbia\ ticket\-benefits|cumbia\-ticket\-benefits|cumbia\ ticket\-benefits\ program|cumbia\-ticket\ benefits\ program|cumbia\-ticket\ benefit\ program|cumbia\-ticket\ benefit\ plan|cumbia\-ticket\ benefits\ plan|cumbia\ ticket\ benefit\ programs|cumbia\ ticket\ benefits\ programs|cumbia\ ticket\ benefits\-program|cumbia–ticket\ benefit\ program|cumbia—ticket\ benefit\ program|a\ cumbia\ ticket\ benefit\ program|the\ cumbia\ ticket\ benefit\ program|a\ cumbia\ ticket\ benefits\ program|cumbia–ticket–benefit|cumbia–ticket–benefits|cumbia—ticket—benefit|cumbia\ ticket\ benefit\ for\ team|cumbia\ ticket\ benefits\ for\ team|cumbia\ ticket\ benefit\ for\ the\ team|cumbia\ ticket\ benefits\ for\ the\ team|including\ cumbia\ ticket\ benefit|including\ cumbia\ ticket\ benefits|includes\ a\ cumbia\ ticket\ benefit|includes\ the\ cumbia\ ticket\ benefit|including\ a\ cumbia\ ticket\ benefit|including\ the\ cumbia\ ticket\ benefit|your\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ packages|cumbia\ ticket\ benefit\ plans|cumbia\ ticket\ benefits\ packages|cumbia\ ticket\ benefits\ plans|cumbia\ ticket\ benefit\ for\ everyone|cumbia\ ticket\ benefits\ for\ everyone|cumbia\ ticket\ benefit\ for\ members|cumbia\ ticket\ benefit\ for\ workers|cumbia—ticket—benefits|cumbia\ ticket\ benefit\ for\ team\ members|cumbia\ ticket\ benefits\ for\ team\ members|cumbia\ ticket\ benefit\ for\ colleagues|cumbia\ ticket\ benefits\ for\ colleagues|cumbia\ ticket\ benefit\ for\ teammates|cumbia\ ticket\ benefits\ for\ teammates|cumbia\ ticket\ benefits\ for\ workers|cumbia\ ticket\ benefit\ for\ all\ workers|cumbia\ ticket\ benefit\ for\ personnel|cumbia\ ticket\ benefits\ for\ personnel|cumbia\ ticket\ benefits\ for\ all\ workers|cumbia\ ticket\ benefit\ for\ all\ colleagues|cumbia\ ticket\ benefit\ for\ all\ teammates|cumbia\ ticket\ benefits\ for\ all\ teammates|cumbia\ ticket\ benefit\ for\ all\ personnel|cumbia\ ticket\ benefits\ for\ all\ personnel|cumbia\ ticket\ benefits\ for\ all\ members|cumbia\ ticket\ benefit\ for\ all\ members|cumbia\ ticket\ benefit\ program\ for\ employees|cumbia\ ticket\ benefits\ program\ for\ employees|cumbia\ ticket\ benefit\ plan\ for\ staff|cumbia\ ticket\ benefits\ plan\ for\ staff|cumbia\ ticket\ benefit\ program\ for\ staff|cumbia\ ticket\ benefit\ plan\ for\ employees|cumbia\ ticket\ benefits\ program\ for\ staff|cumbia\ ticket\ benefits\ plan\ for\ employees|cumbia\ ticket\ benefit\ for\ our\ staff|cumbia\ ticket\ benefits\ for\ our\ staff|cumbia\ ticket\ benefit\ for\ our\ team|cumbia\ ticket\ benefits\ for\ our\ team|cumbia\ ticket\ benefit\ for\ our\ employees|employee\ cumbia\ ticket\ benefit\ program|employee\ cumbia\ ticket\ benefit\ plan|employees\ cumbia\ ticket\ benefit\ program|staff\ cumbia\ ticket\ benefit\ program|monthly\ cumbia\ ticket\ benefit|monthly\ cumbia\ ticket\ benefits|monthly\ cumbia\ ticket\ benefit\ program|monthly\ cumbia\ ticket\ benefits\ program|monthly\ cumbia\ ticket\ benefit\ plan|monthly\ cumbia\ ticket\ benefits\ plan|free\ cumbia\ ticket\ benefit\ plan|free\ cumbia\ ticket\ benefits\ plan|cumbia\ ticket\ benefit\ plan\ provided|cumbia\ ticket\ benefits\ plan\ provided|cumbia\ ticket\ benefit\ package\ provided|our\ cumbia\ ticket\ benefits|cumbia\-ticket\ benefit\ for\ staff|cumbia\-ticket\ benefits\ for\ staff|cumbia\-ticket\ benefit\ for\ employees|cumbia\-ticket\ benefit\ for\ team|cumbia\-ticket\ benefit\ for\ all\ employees|cumbia\-ticket\ benefit\ for\ all\ staff|cumbia\ ticket\ benefit\ for\ contractors|cumbia\ ticket\ benefits\ for\ contractors|cumbia\ ticket\ benefit\ scheme|cumbia\ ticket\ benefits\ scheme|a\ cumbia\-ticket\-benefit|a\ cumbia\-ticket\ benefit|a\ cumbia\ ticket\-benefit|the\ cumbia\-ticket\-benefit|the\ cumbia\-ticket\ benefits|the\ cumbia\ ticket\-benefits|the\ cumbia\-ticket\-benefits|cumbia\-ticket\ benefits\ programs|cumbia\-ticket\-benefits\ programs|cumbia\ ticket\-benefits\ programs|annual\ cumbia\ ticket\ benefit|annual\ cumbia\ ticket\ benefits|annual\ cumbia\ ticket\ benefit\ program|annual\ cumbia\ ticket\ benefit\ plan|cumbia\ ticket\ benefit\ for\ interns|cumbia\ ticket\ benefits\ for\ interns|cumbia\ ticket\ benefit\ program\ for\ interns|generous\ cumbia\ ticket\ benefit|generous\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ for\ you|cumbia\ ticket\ benefits\ for\ you|with\ a\ cumbia\ ticket\ benefit|with\ a\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ program\ for\ team|cumbia\ ticket\ benefits\ program\ for\ team|cumbia\ ticket\ benefit\ plan\ for\ team|cumbia\ ticket\ benefits\ plan\ for\ team|cumbia\ ticket\ benefit\ program\ for\ the\ team|cumbia\ ticket\ benefit\ plan\ for\ the\ team|cumbia\ ticket\ benefit\ program\ for\ our\ team|cumbia\ ticket\ benefit\ plan\ for\ our\ team|cumbia\ ticket\ benefit\ package\ for\ team|cumbia\ ticket\ benefits\ package\ for\ team|cumbia\ ticket\ benefit\ programs\ for\ team|cumbia\ ticket\ benefit\ plans\ for\ team|cumbia\ ticket\ benefit\ for\ new\ hires|cumbia\ ticket\ benefits\ for\ new\ hires|cumbia\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cumbia\ ticket\ benefit|quarterly\ cumbia\ ticket\ benefits|quarterly\ cumbia\ ticket\ benefit\ program|quarterly\ cumbia\ ticket\ benefit\ plan|cumbia\ tickets\ benefit|cumbia\ tickets\ benefits|cumbia\ ticket\ benefit\ monthly|cumbia\ ticket\ benefits\ monthly|wellness\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\.\.\.|cumbia\ ticket\ benefit\ program\ for\ all\ employees|cumbia\ ticket\ benefit\ plan\ for\ all\ staff|cumbia\ ticket\ benefit\ package\ for\ employees|cumbia\ ticket\ benefit\ program\ for\ contractors|cumbia\ ticket\ benefit\ scheme\ for\ employees|cumbia\ ticket\ benefit\ for\ all\ team\ members|cumbia\ ticket\ benefit\ available\ for\ employees|cumbia\ ticket\ benefit\ included\ for\ staff|cumbia\ ticket\ benefit\ stipend|cumbia\ ticket\ benefit\ of\ \$100|cumbia\ ticket\ benefits\ program\ for\ all\ employees|cumbia\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cumbia\ ticket\ benefit|free\ monthly\ cumbia\ ticket\ benefits|monthly\ free\ cumbia\ ticket\ benefit|free\ weekly\ cumbia\ ticket\ benefit|free\ annual\ cumbia\ ticket\ benefit|free\ quarterly\ cumbia\ ticket\ benefit|weekly\ cumbia\ ticket\ benefit|weekly\ cumbia\ ticket\ benefits|daily\ cumbia\ ticket\ benefit|daily\ cumbia\ ticket\ benefits|generous\ cumbia\ ticket\ benefit\ program|generous\ cumbia\ ticket\ benefits\ program|generous\ cumbia\ ticket\ benefit\ plan|generous\ cumbia\ ticket\ benefit\ package|monthly\ cumbia\ ticket\ benefit\ package|monthly\ cumbia\ ticket\ benefits\ package|annual\ cumbia\ ticket\ benefit\ package|quarterly\ cumbia\ ticket\ benefit\ package|weekly\ cumbia\ ticket\ benefit\ package|monthly\ cumbia\ ticket\ stipend\ benefit|cumbia\ ticket\ benefit\ entitlement|cumbia\ ticket\ benefits\ entitlement|cumbia\ ticket\ benefit\ offer|cumbia\ ticket\ benefits\ offer|cumbia\ ticket\ benefit\ perk|cumbia\ ticket\ benefits\ perk|cumbia\ ticket\ benefit\ available\ for\ staff|cumbia\ ticket\ benefit\ \(included\)|cumbia\ ticket\ benefits\ \(included\)|free\ cumbia\ ticket\ benefit\ for\ staff|free\ cumbia\ ticket\ benefits\ for\ staff|free\ cumbia\ ticket\ benefit\ for\ employees|free\ cumbia\ ticket\ benefits\ for\ employees|free\ cumbia\ ticket\ benefit\ for\ team|free\ cumbia\ ticket\ benefit\ for\ all\ staff|free\ cumbia\ ticket\ benefit\ for\ our\ staff|free\ cumbia\ ticket\ benefit\ for\ our\ team|our\ cumbia\ ticket\ benefit\ program|our\ cumbia\ ticket\ benefits\ program|our\ cumbia\ ticket\ benefit\ plan|our\ cumbia\ ticket\ benefits\ plan|our\ cumbia\ ticket\ benefit\ package|our\ cumbia\ ticket\ benefits\ package|your\ cumbia\ ticket\ benefit\ program|your\ cumbia\ ticket\ benefit\ plan|cumbia\ ticket\ benefit\ for\ remote\ staff|cumbia\ ticket\ benefits\ for\ remote\ staff|cumbia\ ticket\ benefit\ for\ remote\ employees|cumbia\ ticket\ benefits\ for\ remote\ employees|cumbia\ ticket\ benefit\ for\ remote\ team|cumbia\ ticket\ benefit\ for\ remote\ workers|cumbia\ ticket\ benefit\ for\ remote\ team\ members|remote\ cumbia\ ticket\ benefit|remote\ cumbia\ ticket\ benefits|remote\ cumbia\ ticket\ benefit\ program|cumbia\ ticket\ benefit\ for\ hybrid\ staff|cumbia\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ for\ on\-site\ staff|staff\ cumbia\ ticket\ benefit|staff\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ schemes|cumbia\ ticket\ benefits\ schemes|cumbia\ ticket\ benefit\ of\ \$50|cumbia\ ticket\ benefits\ of\ \$50|cumbia\ ticket\ benefit\ of\ \$25|cumbia\ ticket\ benefit\ of\ \$200|monthly\ free\ cumbia\ ticket\ benefits|free\ monthly\ cumbia\ ticket\ benefit\ program|with\ cumbia\ ticket\ benefits|with\ the\ cumbia\ ticket\ benefit|with\ the\ cumbia\ ticket\ benefits|our\ cumbia\ ticket\ benefit\ for\ staff|our\ cumbia\ ticket\ benefits\ for\ staff|our\ cumbia\ ticket\ benefit\ for\ employees|our\ cumbia\ ticket\ benefit\ for\ team|your\ cumbia\ ticket\ benefit\ for\ staff|cumbia\ ticket\ benefits\ provided|cumbia\ ticket\ benefit\ provided\ for\ staff|weekly\ cumbia\ ticket\ benefit\ program|weekly\ cumbia\ ticket\ benefits\ program|weekly\ cumbia\ ticket\ benefit\ plan|daily\ cumbia\ ticket\ benefit\ program|cumbia\ ticket\ benefit\ for\ part\-timers|cumbia\ ticket\ benefits\ for\ part\-timers|cumbia\ ticket\ benefit\ for\ part\-time\ staff|cumbia\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cumbia\ ticket\ benefit|complimentary\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ for\ vendors|cumbia\ ticket\ benefits\ for\ vendors|cumbia\ ticket\ benefit\ onsite|cumbia\ ticket\ benefits\ onsite|cumbia\ ticket\ benefit\ on\-site|cumbia\ ticket\ benefit\ for\ seasonal\ staff|cumbia\ ticket\ benefits\ for\ seasonal\ staff|cumbia\ ticket\ benefit\ for\ temporary\ staff|cumbia\ ticket\ benefits\ for\ temporary\ staff|cumbia\ ticket\ benefit\ for\ contract\ staff|cumbia\ ticket\ benefits\ for\ contract\ staff|cumbia\ ticket\ benefits\ for\ on\-site\ staff|cumbia\ ticket\ benefits\ for\ on\-site\ employees|cumbia\ ticket\ benefits\ for\ hybrid\ staff|cumbia\ ticket\ benefits\ for\ hybrid\ employees|cumbia\ ticket\ benefit\ for\ hybrid\ team|cumbia\ ticket\ benefits\ for\ hybrid\ team|cumbia\ ticket\ benefits\ for\ remote\ workers|cumbia\ ticket\ benefit\ for\ on\-site\ team|cumbia\ ticket\ benefits\ for\ on\-site\ team|cumbia\ ticket\ benefit\ for\ on\-site\ workers|cumbia\ ticket\ benefits\ for\ on\-site\ workers|cumbia\ ticket\ benefit\ included\ for\ everyone|cumbia\ ticket\ benefits\ included\ for\ everyone|cumbia\ ticket\ benefit\ \(free\)|cumbia\ ticket\ benefits\ \(free\)|cumbia\ ticket\ benefit\ for\ seasonal\ employees|cumbia\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cumbia\ ticket\ benefit|temporary\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ for\ seasonal\ workers|cumbia\ ticket\ benefits\ for\ seasonal\ workers|cumbia\ ticket\ benefit\ for\ contract\ workers|cumbia\ ticket\ benefits\ for\ contract\ workers|cumbia\ ticket\ benefit\ for\ hybrid\ workers|cumbia\ ticket\ benefits\ for\ hybrid\ workers|cumbia\ ticket\ benefit\ options|cumbia\ ticket\ benefits\ options|cumbia\ ticket\ benefit\ option|cumbia\ ticket\ benefit\ for\ volunteers|cumbia\ ticket\ benefits\ for\ volunteers|cumbia\ ticket\ benefits\?|cumbia\ ticket\ benefits:|cumbia\ ticket\ benefits\.|cumbia\ ticket\ benefits!|cumbia\ ticket\ benefits\)|cumbia\ ticket\ benefit\ included\ for\ all|employees\ cumbia\ ticket\ benefit|employees\ cumbia\ ticket\ benefits|a\ cumbia\ ticket\ benefit\ for\ employees|a\ cumbia\ ticket\ benefit\ for\ staff|the\ cumbia\ ticket\ benefit\ for\ employees|the\ cumbia\ ticket\ benefit\ for\ staff|cumbia\ ticket\ benefit\ for\ the\ whole\ team|cumbia\ ticket\ benefits\ for\ the\ whole\ team|cumbia\ ticket\ benefit\ for\ everybody|cumbia\ ticket\ benefits\ for\ everybody|paid\ cumbia\ ticket\ benefit|paid\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ reimbursement|cumbia\ ticket\ benefits\ reimbursement|cumbia\ ticket\ benefit\ for\ new\ staff|cumbia\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cumbia\ ticket\ benefit|includes\ generous\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ for\ new\ employees|cumbia\ ticket\ benefits\ for\ new\ employees|cumbia\ ticket\ benefit\ for\ all|cumbia\ ticket\ benefits\ for\ all|cumbia\ ticket\ benefit\ for\ the\ staff|cumbia\ ticket\ benefits\ for\ the\ staff|cumbia\ ticket\ benefit\ for\ the\ employees|cumbia\ ticket\ benefits\ for\ the\ employees|cumbia\ ticket\ benefit\ for\ people|cumbia\ ticket\ benefits\ for\ people|cumbia\ ticket\ benefit\ for\ the\ office|cumbia\ ticket\ benefits\ for\ the\ office|offers\ cumbia\ ticket\ benefit|offers\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ at\ no\ cost|cumbia\ ticket\ benefits\ at\ no\ cost|cumbia\ ticket\ benefit\ annually|cumbia\ ticket\ benefits\ annually|cumbia\ ticket\ benefit\ yearly|cumbia\ ticket\ benefits\ yearly|cumbia\ ticket\ benefit\ for\ staff\ members|cumbia\ ticket\ benefits\ for\ staff\ members|cumbia\ ticket\ benefit\ of\ \$75|cumbia\ ticket\ benefit\ of\ \$150|cumbia\ ticket\ benefit\ of\ \$1000|yearly\ cumbia\ ticket\ benefit|yearly\ cumbia\ ticket\ benefits|we\ offer\ a\ cumbia\ ticket\ benefit|we\ offer\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ applies|cumbia\ ticket\ benefits\ apply|cumbia\ ticket\ benefit\ eligibility|cumbia\ ticket\ benefits\ eligibility|cumbia\ ticket\ benefit\ for\ freelancers|cumbia\ ticket\ benefits\ for\ freelancers|cumbia\ ticket\ benefit\ for\ gig\ workers|cumbia\ ticket\ benefit\ for\ shift\ workers|cumbia\ ticket\ benefit\ for\ night\ staff|cumbia\ ticket\ benefit\ for\ weekend\ staff|cumbia\ ticket\ benefit\ for\ hourly\ staff|cumbia\ ticket\ benefit\ for\ managers|cumbia\ ticket\ benefit\ for\ directors|cumbia\ ticket\ benefit\ for\ drivers|cumbia\ ticket\ benefit\ for\ nurses|cumbia\ ticket\ benefit\ for\ trainees|cumbia\ ticket\ benefit\ for\ part\-time\ workers|cumbia\ ticket\ benefits\ for\ part\-time\ workers|cumbia\ ticket\ benefit\ for\ full\-time\ workers|cumbia\ ticket\ benefits\ for\ full\-time\ workers|cumbia\ ticket\ benefit\ for\ our\ contractors|cumbia\ ticket\ benefits\ for\ our\ contractors|cumbia\ ticket\ benefit\ of\ \$250|cumbia\ ticket\ benefit\ of\ \$300|cumbia\ ticket\ benefit\ worth\ \$100|cumbia\ ticket\ benefit\ worth\ \$500|cumbia\ ticket\ benefit\ up\ to\ \$100|cumbia\ ticket\ benefits\ up\ to\ \$100|cumbia\ ticket\ benefit\ \(monthly\)|cumbia\ ticket\ benefits\ \(monthly\)|cumbia\ ticket\ benefit\ \(remote\)|cumbia\ ticket\ benefit\ \(for\ employees\)|cumbia\ ticket\ benefit\ subsidy|cumbia\ ticket\ benefit\ discount|cumbia\ ticket\ benefit\ voucher|subsidized\ cumbia\ ticket\ benefit|subsidized\ cumbia\ ticket\ benefits|company\ cumbia\ ticket\ benefit|company\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ –\ program|cumbia\ ticket\ benefit\ –\ included|cumbia\ ticket\ benefit!!|cumbia\ ticket\ benefits!!|cumbia\ ticket\ benefit!\?|cumbia\ ticket\ benefit\ for\ students|cumbia\ ticket\ benefits\ for\ students|cumbia\ ticket\ benefit\ for\ learners|cumbia\ ticket\ benefits\ for\ learners|cumbia\ ticket\ benefit\ for\ pupils|cumbia\ ticket\ benefit\ for\ teachers|cumbia\ ticket\ benefit\ for\ parents|cumbia\ ticket\ benefit\ for\ graduates|cumbia\ ticket\ benefit\ for\ alumni|cumbia\ ticket\ benefit\ for\ a\ student|student\ cumbia\ ticket\ benefit|student\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ credit|cumbia\ ticket\ benefits\ credit|cumbia\ ticket\ benefit\ credits|cumbia\ ticket\ benefit\ worth\ \$250|cumbia\ ticket\ benefits\ worth\ \$250|cumbia\ ticket\ benefit\ worth\ \$50|cumbia\ ticket\ benefit\ worth\ \$200|cumbia\ ticket\ benefit\ worth\ \$75|cumbia\ ticket\ benefit\ worth\ \$150|cumbia\ ticket\ benefit\ of\ \$500|cumbia\ ticket\ benefits\ of\ \$500|cumbia\ ticket\ benefit\ up\ to\ \$250|cumbia\ ticket\ benefits\ up\ to\ \$250|cumbia\ ticket\ benefit\ allowance|cumbia\ ticket\ benefits\ allowance|cumbia\ ticket\ benefit\ cashback|cumbia\ ticket\ benefit\ rebate|cumbia\ ticket\ benefit\ refund|cumbia\ ticket\ benefit\-programs|cumbia\ ticket\ benefits\-programs|cumbia\ ticket\ benefit\-plans|cumbia\ ticket\ benefit\-packages|cumbia\ ticket\ benefit–program|cumbia\ ticket\ benefit–programs|cumbia\ ticket\ benefit–plan|cumbia\ ticket\ benefit–plans|cumbia\ ticket\ benefit–package|cumbia\ ticket\ benefit–packages|cumbia\ ticket\ benefits–program|cumbia\ ticket\ benefits–programs|cumbia\ ticket\ benefit—program|cumbia\ ticket\ benefit—programs|cumbia\ ticket\ benefit—plan|cumbia\ ticket\ benefit—package|cumbia\ ticket\ benefit\ \(staff\)|cumbia\ ticket\ benefits\ \(staff\)|cumbia\ ticket\ benefit\ \(employees\)|cumbia\ ticket\ benefit\ \(team\)|cumbia\ ticket\ benefit\ \(all\ staff\)|cumbia\ ticket\ benefit\ \(everyone\)|cumbia\ ticket\ benefit\ \(for\ staff\)|no\ cumbia\ ticket\ benefit|no\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ policy|cumbia\ ticket\ benefits\ policy|cumbia\ ticket\ benefit\ policies|cumbia\ ticket\ benefits–plan|cumbia\ ticket\ benefits–plans|cumbia\ ticket\ benefits–package|cumbia\ ticket\ benefits–packages|cumbia\ ticket\ benefits—program|cumbia\ ticket\ benefits—programs|cumbia\ ticket\ benefits—plan|cumbia\ ticket\ benefits—plans|cumbia\ ticket\ benefits—package|cumbia\ ticket\ benefits—packages|cumbia\ ticket\ benefit—plans|cumbia\ ticket\ benefit—packages|cumbia\ ticket\ benefit\-perk|cumbia\ ticket\ benefit\-perks|cumbia\ ticket\ benefits\-perk|cumbia\ ticket\ benefit\-scheme|cumbia\ ticket\ benefit\-schemes|cumbia\ ticket\ benefit\-option|cumbia\ ticket\ benefit\-options|cumbia\ ticket\ benefit\-policy|cumbia\ ticket\ benefit\-policies|cumbia\ ticket\ benefit\-entitlement|cumbia\ ticket\ benefit\-reimbursement|cumbia\ ticket\ benefit\-stipend|cumbia\ ticket\ benefit\-allowance|a\ cumbia\ ticket\ benefit\ plan|a\ cumbia\ ticket\ benefit\ plans|a\ cumbia\ ticket\ benefit\ package|a\ cumbia\ ticket\ benefit\ packages|a\ cumbia\ ticket\ benefits\ plan|a\ cumbia\ ticket\ benefits\ package|a\ cumbia\ ticket\ benefit\ perk|a\ cumbia\ ticket\ benefit\ scheme|a\ cumbia\ ticket\ benefit\ policy|the\ cumbia\ ticket\ benefit\ plan|the\ cumbia\ ticket\ benefit\ package|the\ cumbia\ ticket\ benefits\ plan|the\ cumbia\ ticket\ benefits\ package|the\ cumbia\ ticket\ benefit\ perk|the\ cumbia\ ticket\ benefit\ scheme|cumbia\ ticket\ benefit\ today|cumbia\ ticket\ benefits\ today|cumbia\ ticket\ benefit\ now|cumbia\ ticket\ benefits\ now|cumbia\ ticket\ benefit\ plan\ today|cumbia\ ticket\ benefit\ program\ today|cumbia\ ticket\ benefit\ of\ \$400|cumbia\ ticket\ benefits\ of\ \$400|cumbia\ ticket\ benefit\ worth\ \$400|cumbia\ ticket\ benefits\ worth\ \$400|cumbia\ ticket\ benefit\ up\ to\ \$400|cumbia\ ticket\ benefits\ up\ to\ \$400|cumbia\ ticket\ benefit\ of\ \$600|cumbia\ ticket\ benefits\ of\ \$600|cumbia\ ticket\ benefit\ worth\ \$600|cumbia\ ticket\ benefits\ worth\ \$600|cumbia\ ticket\ benefit\ up\ to\ \$600|cumbia\ ticket\ benefits\ up\ to\ \$600|cumbia\ ticket\ benefit\ of\ \$800|cumbia\ ticket\ benefits\ of\ \$800|cumbia\ ticket\ benefit\ worth\ \$800|cumbia\ ticket\ benefits\ worth\ \$800|cumbia\ ticket\ benefit\ up\ to\ \$800|cumbia\ ticket\ benefits\ up\ to\ \$800|cumbia\ ticket\ benefit\ for\ dads|cumbia\ ticket\ benefits\ for\ dads|cumbia\ ticket\ benefit\ for\ fathers|cumbia\ ticket\ benefits\ for\ fathers|cumbia\ ticket\ benefits\ for\ parents|cumbia\ ticket\ benefit\ for\ crew|cumbia\ ticket\ benefits\ for\ crew|cumbia\ ticket\ benefit\ for\ aides|cumbia\ ticket\ benefits\ for\ aides|cumbia\ ticket\ benefit\ for\ temps|cumbia\ ticket\ benefits\ for\ temps|cumbia\ ticket\ benefit\ for\ helpers|cumbia\ ticket\ benefits\ for\ helpers|cumbia\ ticket\ benefit\ for\ apprentices|cumbia\ ticket\ benefits\ for\ apprentices|cumbia\ ticket\ benefit\ for\ applicants|cumbia\ ticket\ benefits\ for\ applicants|cumbia\ ticket\ benefit\ for\ candidates|cumbia\ ticket\ benefits\ for\ candidates|cumbia\ ticket\ benefit\ for\ executives|cumbia\ ticket\ benefits\ for\ executives|cumbia\ ticket\ benefit\ bonus|cumbia\ ticket\ benefits\ bonus|cumbia\ ticket\ benefit\ grant|cumbia\ ticket\ benefits\ grant|cumbia\ ticket\ benefit\ points|cumbia\ ticket\ benefits\ points|cumbia\ ticket\ benefit\ reward|cumbia\ ticket\ benefits\ reward|cumbia\ ticket\ benefit\ coverage|cumbia\ ticket\ benefits\ coverage|cumbia\ ticket\ benefit\ fund|cumbia\ ticket\ benefits\ fund|cumbia\ ticket\ benefit\ support|cumbia\ ticket\ benefits\ support|additional\ cumbia\ ticket\ benefit|additional\ cumbia\ ticket\ benefits|extra\ cumbia\ ticket\ benefit|extra\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ \$400|cumbia\ ticket\ benefits\ \$400|cumbia\ ticket\ benefit\ \$600|cumbia\ ticket\ benefits\ \$600|cumbia\ ticket\ benefit\ \$800|cumbia\ ticket\ benefits\ \$800|cumbia\ ticket\ benefit\ \$900|cumbia\ ticket\ benefits\ \$900|cumbia\ ticket\ benefit\ of\ \$900|cumbia\ ticket\ benefits\ of\ \$900|cumbia\ ticket\ benefit\ worth\ \$900|cumbia\ ticket\ benefits\ worth\ \$900|cumbia\ ticket\ benefit\ up\ to\ \$900|cumbia\ ticket\ benefits\ up\ to\ \$900|cumbia\ ticket\ benefit\ for\ moms|cumbia\ ticket\ benefits\ for\ moms|cumbia\ ticket\ benefit\ for\ mothers|cumbia\ ticket\ benefits\ for\ mothers|cumbia\ ticket\ benefit\ for\ kids|cumbia\ ticket\ benefits\ for\ kids|cumbia\ ticket\ benefit\ for\ children|cumbia\ ticket\ benefits\ for\ children|cumbia\ ticket\ benefit\ for\ seniors|cumbia\ ticket\ benefits\ for\ seniors|cumbia\ ticket\ benefit\ for\ retirees|cumbia\ ticket\ benefits\ for\ retirees|cumbia\ ticket\ benefit\ for\ veterans|cumbia\ ticket\ benefits\ for\ veterans|cumbia\ ticket\ benefit\ for\ spouses|cumbia\ ticket\ benefits\ for\ spouses|cumbia\ ticket\ benefit\ for\ partners|cumbia\ ticket\ benefits\ for\ partners|cumbia\ ticket\ benefit\ for\ families|cumbia\ ticket\ benefits\ for\ families|cumbia\ ticket\ benefit\ for\ dependents|cumbia\ ticket\ benefits\ for\ dependents|cumbia\ ticket\ benefit\ card|cumbia\ ticket\ benefits\ card|cumbia\ ticket\ benefit\ pass|cumbia\ ticket\ benefits\ pass|cumbia\ ticket\ benefit\ access|cumbia\ ticket\ benefits\ access|cumbia\ ticket\ benefit\ entry|cumbia\ ticket\ benefits\ entry|cumbia\ ticket\ benefit\ \$1000|cumbia\ ticket\ benefits\ \$1000|cumbia\ ticket\ benefit\ worth\ \$1000|cumbia\ ticket\ benefits\ worth\ \$1000|cumbia\ ticket\ benefit\ up\ to\ \$1000|cumbia\ ticket\ benefits\ up\ to\ \$1000|cumbia\ ticket\ benefit\ \$125|cumbia\ ticket\ benefits\ \$125|cumbia\ ticket\ benefit\ \$175|cumbia\ ticket\ benefits\ \$175|cumbia\ ticket\ benefit\ for\ grandparents|cumbia\ ticket\ benefits\ for\ grandparents|cumbia\ ticket\ benefit\ for\ toddlers|cumbia\ ticket\ benefits\ for\ toddlers|cumbia\ ticket\ benefit\ for\ infants|cumbia\ ticket\ benefits\ for\ infants|cumbia\ ticket\ benefit\ for\ babies|cumbia\ ticket\ benefits\ for\ babies|cumbia\ ticket\ benefit\ for\ teens|cumbia\ ticket\ benefits\ for\ teens|cumbia\ ticket\ benefit\ for\ teenagers|cumbia\ ticket\ benefits\ for\ teenagers|cumbia\ ticket\ benefit\ for\ adults|cumbia\ ticket\ benefits\ for\ adults|cumbia\ ticket\ benefit\ for\ women|cumbia\ ticket\ benefits\ for\ women|cumbia\ ticket\ benefit\ for\ men|cumbia\ ticket\ benefits\ for\ men|cumbia\ ticket\ benefit\ for\ girls|cumbia\ ticket\ benefits\ for\ girls|cumbia\ ticket\ benefit\ for\ boys|cumbia\ ticket\ benefits\ for\ boys|cumbia\ ticket\ benefit\ ticket|cumbia\ ticket\ benefits\ ticket|cumbia\ ticket\ benefits\ voucher|cumbia\ ticket\ benefit\ membership|cumbia\ ticket\ benefits\ membership|cumbia\ ticket\ benefit\ subscription|cumbia\ ticket\ benefits\ subscription|cumbia\ ticket\ benefit\ \$1500|cumbia\ ticket\ benefits\ \$1500|cumbia\ ticket\ benefit\ worth\ \$1500|cumbia\ ticket\ benefits\ worth\ \$1500|cumbia\ ticket\ benefit\ up\ to\ \$1500|cumbia\ ticket\ benefits\ up\ to\ \$1500|cumbia\ ticket\ benefit\ \$225|cumbia\ ticket\ benefits\ \$225|cumbia\ ticket\ benefit\ \$275|cumbia\ ticket\ benefits\ \$275|cumbia\ ticket\ benefit\ is\ included|cumbia\ ticket\ benefits\ are\ included|cumbia\ ticket\ benefit\ is\ provided|cumbia\ ticket\ benefits\ are\ provided|cumbia\ ticket\ benefit\ \-\ included|cumbia\ ticket\ benefits\ \-\ included|cumbia\ ticket\ benefit\ \-\ provided|cumbia\ ticket\ benefits\ \-\ provided|a\ monthly\ cumbia\ ticket\ benefit|a\ monthly\ cumbia\ ticket\ benefits|the\ monthly\ cumbia\ ticket\ benefit|cumbia\ ticket\ benefit\ per\ month|cumbia\ ticket\ benefits\ per\ month|cumbia\ ticket\ benefit\ per\ year|cumbia\ ticket\ benefits\ per\ year|cumbia\ ticket\ benefit\ \(worth\ \$100\)|cumbia\ ticket\ benefits\ \(worth\ \$100\)|cumbia\ ticket\ benefit\ \&\ more|cumbia\ ticket\ benefits\ \&\ more|cumbia\ ticket\ benefit\ from\ day\ one|cumbia\ ticket\ benefits\ from\ day\ one|cumbia\ ticket\ benefit\ for\ every\ employee|cumbia\ ticket\ benefits\ for\ every\ employee|cumbia\ ticket\ benefit\ for\ each\ employee|cumbia\ ticket\ benefits\ for\ each\ employee|cumbia\ ticket\ benefit\ for\ every\ worker|cumbia\ ticket\ benefits\ for\ every\ worker|cumbia\ ticket\ benefit\ for\ each\ worker|cumbia\ ticket\ benefits\ for\ each\ worker|cumbia\ ticket\ benefit\ for\ employee|cumbia\ ticket\ benefits\ for\ employee|cumbia\ ticket\ benefit\ for\ worker|cumbia\ ticket\ benefits\ for\ worker|cumbia\ ticket\ benefit\ for\ all\ the\ staff|cumbia\ ticket\ benefits\ for\ all\ the\ staff|cumbia\ ticket\ benefit\ for\ all\ the\ employees|cumbia\ ticket\ benefits\ for\ all\ the\ employees|cumbia\ ticket\ benefit\ perks|cumbia\ ticket\ benefits\ perks|cumbia\ ticket\ benefit\ weekly|cumbia\ ticket\ benefits\ weekly|cumbia\ ticket\ benefit\ \$700|cumbia\ ticket\ benefits\ \$700|cumbia\ ticket\ benefit\ \$500|cumbia\ ticket\ benefits\ \$500|cumbia\ ticket\ benefit\ worth\ \$950|cumbia\ ticket\ benefits\ worth\ \$950|cumbia\ ticket\ benefit\ worth\ \$700|cumbia\ ticket\ benefits\ worth\ \$700|cumbia\ ticket\ benefit\ up\ to\ \$700|cumbia\ ticket\ benefits\ up\ to\ \$700|cumbia\ ticket\ benefit\ for\ sons|cumbia\ ticket\ benefits\ for\ sons|cumbia\ ticket\ benefit\ for\ daughters|cumbia\ ticket\ benefits\ for\ daughters|cumbia\ ticket\ benefit\ for\ siblings|cumbia\ ticket\ benefits\ for\ siblings|cumbia\ ticket\ benefit\ for\ brothers|cumbia\ ticket\ benefits\ for\ brothers|cumbia\ ticket\ benefit\ for\ sisters|cumbia\ ticket\ benefits\ for\ sisters|cumbia\ ticket\ benefit\ for\ husbands|cumbia\ ticket\ benefits\ for\ husbands|cumbia\ ticket\ benefit\ for\ wives|cumbia\ ticket\ benefits\ for\ wives|cumbia\ ticket\ benefit\ for\ grandchildren|cumbia\ ticket\ benefits\ for\ grandchildren|cumbia\ ticket\ benefit\ for\ nieces|cumbia\ ticket\ benefits\ for\ nieces|cumbia\ ticket\ benefit\ for\ nephews|cumbia\ ticket\ benefits\ for\ nephews|cumbia\ ticket\ benefit\ for\ uncles|cumbia\ ticket\ benefits\ for\ uncles|cumbia\ ticket\ benefit\ for\ aunts|cumbia\ ticket\ benefits\ for\ aunts|cumbia\ ticket\ benefit\ for\ cousins|cumbia\ ticket\ benefits\ for\ cousins|cumbia\ ticket\ benefit\ wallet|cumbia\ ticket\ benefits\ wallet|cumbia\ ticket\ benefit\ gift|cumbia\ ticket\ benefits\ gift|cumbia\ ticket\ benefit\ coupon|cumbia\ ticket\ benefits\ coupon|cumbia\ ticket\ benefit\ deal|cumbia\ ticket\ benefits\ deal|cumbia\ ticket\ benefit\ credit\ card|cumbia\ ticket\ benefits\ credit\ card|cumbia\ ticket\ benefit\ gift\ card|cumbia\ ticket\ benefits\ gift\ card|cumbia\ ticket\ benefit\ \$2000|cumbia\ ticket\ benefits\ \$2000|cumbia\ ticket\ benefit\ worth\ \$2000|cumbia\ ticket\ benefits\ worth\ \$2000|cumbia\ ticket\ benefit\ up\ to\ \$2000|cumbia\ ticket\ benefits\ up\ to\ \$2000|cumbia\ ticket\ benefit\ \$325|cumbia\ ticket\ benefits\ \$325|cumbia\ ticket\ benefit\ \$375|cumbia\ ticket\ benefits\ \$375|cumbia\ ticket\ benefit…|cumbia\ ticket\ benefits…|cumbia\ ticket\ benefit\ …|cumbia\ ticket\ benefits\ …|cumbia\ ticket\ benefit\-|cumbia\ ticket\ benefits\-|cumbia\ ticket\ benefit\ \-|cumbia\ ticket\ benefits\ \-|cumbia\ ticket\ benefit–|cumbia\ ticket\ benefits–|cumbia\ ticket\ benefit—|cumbia\ ticket\ benefits—|cumbia\ ticket\ benefit\ wallet\ for\ employees|cumbia\ ticket\ benefits\ wallet\ for\ employees|cumbia\ ticket\ benefit\ wallet\ for\ staff|cumbia\ ticket\ benefits\ wallet\ for\ staff|cumbia\ ticket\ benefit\ for\ in\-laws|cumbia\ ticket\ benefits\ for\ in\-laws|cumbia\ ticket\ benefit\ for\ stepchildren|cumbia\ ticket\ benefits\ for\ stepchildren|cumbia\ ticket\ benefit\ for\ stepkids|cumbia\ ticket\ benefits\ for\ stepkids|cumbia\ ticket\ benefit\ for\ foster\ children|cumbia\ ticket\ benefits\ for\ foster\ children|cumbia\ ticket\ benefit\ for\ adopted\ children|cumbia\ ticket\ benefits\ for\ adopted\ children|cumbia\ ticket\ benefit\ for\ godchildren|cumbia\ ticket\ benefits\ for\ godchildren|cumbia\ ticket\ benefit\ for\ grandsons|cumbia\ ticket\ benefits\ for\ grandsons|cumbia\ ticket\ benefit\ for\ granddaughters|cumbia\ ticket\ benefits\ for\ granddaughters|cumbia\ ticket\ benefit\ for\ great\-grandchildren|cumbia\ ticket\ benefits\ for\ great\-grandchildren|cumbia\ ticket\ benefit\ for\ parents\-in\-law|cumbia\ ticket\ benefits\ for\ parents\-in\-law|cumbia\ ticket\ benefit\ for\ mothers\-in\-law|cumbia\ ticket\ benefits\ for\ mothers\-in\-law|cumbia\ ticket\ benefit\ for\ fathers\-in\-law|cumbia\ ticket\ benefits\ for\ fathers\-in\-law|cumbia\ ticket\ benefit\ for\ sisters\-in\-law|cumbia\ ticket\ benefits\ for\ sisters\-in\-law|cumbia\ ticket\ benefit\ for\ brothers\-in\-law|cumbia\ ticket\ benefits\ for\ brothers\-in\-law|cumbia\ ticket\ benefit\ check|cumbia\ ticket\ benefits\ check|cumbia\ ticket\ benefit\ payout|cumbia\ ticket\ benefits\ payout|cumbia\ ticket\ benefit\ app|cumbia\ ticket\ benefits\ app|cumbia\ ticket\ benefit\ portal|cumbia\ ticket\ benefits\ portal|cumbia\ ticket\ benefit\ account|cumbia\ ticket\ benefits\ account|cumbia\ ticket\ benefit\ balance|cumbia\ ticket\ benefits\ balance|cumbia\ ticket\ benefit\ \$2500|cumbia\ ticket\ benefits\ \$2500|cumbia\ ticket\ benefit\ worth\ \$2500|cumbia\ ticket\ benefits\ worth\ \$2500|cumbia\ ticket\ benefit\ up\ to\ \$2500|cumbia\ ticket\ benefits\ up\ to\ \$2500|cumbia\ ticket\ benefit\ \$100|cumbia\ ticket\ benefits\ \$100|cumbia\ ticket\ benefit\ \$425|cumbia\ ticket\ benefits\ \$425|cumbia\ ticket\ benefit\ \$475|cumbia\ ticket\ benefits\ \$475|cumbia\ ticket\ benefit\ each\ month|cumbia\ ticket\ benefits\ each\ month|cumbia\ ticket\ benefit\ every\ month|cumbia\ ticket\ benefits\ every\ month|cumbia\ ticket\ benefit\ each\ year|cumbia\ ticket\ benefits\ each\ year|cumbia\ ticket\ benefit\ every\ year|cumbia\ ticket\ benefits\ every\ year|cumbia\ ticket\ benefit\ each\ week|cumbia\ ticket\ benefits\ each\ week|cumbia\ ticket\ benefit\ every\ week|cumbia\ ticket\ benefits\ every\ week|cumbia\ ticket\ benefit\ each\ day|cumbia\ ticket\ benefits\ each\ day|cumbia\ ticket\ benefit\ every\ day|cumbia\ ticket\ benefits\ every\ day|cumbia\ ticket\ benefit\ per\ week|cumbia\ ticket\ benefits\ per\ week|cumbia\ ticket\ benefit\ per\ day|cumbia\ ticket\ benefits\ per\ day|cumbia\ ticket\ benefit;|cumbia\ ticket\ benefits;|cumbia\ ticket\ benefit,|cumbia\ ticket\ benefits,|cumbia\ ticket\ benefit\ check\ for\ employees|cumbia\ ticket\ benefits\ check\ for\ employees|cumbia\ ticket\ benefit\ account\ for\ staff|cumbia\ ticket\ benefits\ account\ for\ staff|free\ cumbia\ ticket\ benefits\ for\ all\ staff|free\ cumbia\ ticket\ benefit\ for\ all\ employees|free\ cumbia\ ticket\ benefits\ for\ all\ employees|free\ cumbia\ ticket\ benefits\ for\ team|free\ cumbia\ ticket\ benefit\ for\ volunteers|free\ cumbia\ ticket\ benefits\ for\ volunteers|free\ cumbia\ ticket\ benefit\ for\ workers|free\ cumbia\ ticket\ benefits\ for\ workers|free\ cumbia\ ticket\ benefit\ for\ everyone|free\ cumbia\ ticket\ benefits\ for\ everyone|free\ cumbia\ ticket\ benefit\ for\ team\ members|free\ cumbia\ ticket\ benefits\ for\ team\ members|free\ cumbia\ ticket\ benefit\ for\ colleagues|free\ cumbia\ ticket\ benefits\ for\ colleagues|includes\ cumbia\ ticket\ benefit\ for\ staff|includes\ cumbia\ ticket\ benefits\ for\ staff|includes\ cumbia\ ticket\ benefit\ for\ employees|includes\ cumbia\ ticket\ benefits\ for\ employees|includes\ cumbia\ ticket\ benefit\ for\ all\ staff|includes\ cumbia\ ticket\ benefits\ for\ all\ staff|includes\ cumbia\ ticket\ benefit\ for\ all\ employees|includes\ cumbia\ ticket\ benefits\ for\ all\ employees|includes\ cumbia\ ticket\ benefit\ for\ team|includes\ cumbia\ ticket\ benefits\ for\ team|includes\ cumbia\ ticket\ benefit\ for\ volunteers|includes\ cumbia\ ticket\ benefits\ for\ volunteers|includes\ cumbia\ ticket\ benefit\ for\ workers|includes\ cumbia\ ticket\ benefits\ for\ workers|includes\ cumbia\ ticket\ benefit\ for\ everyone|includes\ cumbia\ ticket\ benefits\ for\ everyone|includes\ cumbia\ ticket\ benefit\ for\ team\ members|includes\ cumbia\ ticket\ benefits\ for\ team\ members|includes\ cumbia\ ticket\ benefit\ for\ colleagues|includes\ cumbia\ ticket\ benefits\ for\ colleagues|with\ cumbia\ ticket\ benefit\ for\ staff|with\ cumbia\ ticket\ benefits\ for\ staff|with\ cumbia\ ticket\ benefit\ for\ employees|with\ cumbia\ ticket\ benefits\ for\ employees|with\ cumbia\ ticket\ benefit\ for\ all\ staff|with\ cumbia\ ticket\ benefits\ for\ all\ staff|with\ cumbia\ ticket\ benefit\ for\ all\ employees|with\ cumbia\ ticket\ benefits\ for\ all\ employees|with\ cumbia\ ticket\ benefit\ for\ team|with\ cumbia\ ticket\ benefits\ for\ team|with\ cumbia\ ticket\ benefit\ for\ volunteers|with\ cumbia\ ticket\ benefits\ for\ volunteers|with\ cumbia\ ticket\ benefit\ for\ workers|with\ cumbia\ ticket\ benefits\ for\ workers|with\ cumbia\ ticket\ benefit\ for\ everyone|with\ cumbia\ ticket\ benefits\ for\ everyone|with\ cumbia\ ticket\ benefit\ for\ team\ members|with\ cumbia\ ticket\ benefits\ for\ team\ members|with\ cumbia\ ticket\ benefit\ for\ colleagues|with\ cumbia\ ticket\ benefits\ for\ colleagues|our\ cumbia\ ticket\ benefits\ for\ employees|our\ cumbia\ ticket\ benefit\ for\ all\ staff|our\ cumbia\ ticket\ benefits\ for\ all\ staff|our\ cumbia\ ticket\ benefit\ for\ all\ employees|our\ cumbia\ ticket\ benefits\ for\ all\ employees|our\ cumbia\ ticket\ benefits\ for\ team|our\ cumbia\ ticket\ benefit\ for\ volunteers|our\ cumbia\ ticket\ benefits\ for\ volunteers|our\ cumbia\ ticket\ benefit\ for\ workers|our\ cumbia\ ticket\ benefits\ for\ workers|our\ cumbia\ ticket\ benefit\ for\ everyone|our\ cumbia\ ticket\ benefits\ for\ everyone|our\ cumbia\ ticket\ benefit\ for\ team\ members|our\ cumbia\ ticket\ benefits\ for\ team\ members|our\ cumbia\ ticket\ benefit\ for\ colleagues|our\ cumbia\ ticket\ benefits\ for\ colleagues|your\ cumbia\ ticket\ benefits\ for\ staff|your\ cumbia\ ticket\ benefit\ for\ employees|your\ cumbia\ ticket\ benefits\ for\ employees|your\ cumbia\ ticket\ benefit\ for\ all\ staff|your\ cumbia\ ticket\ benefits\ for\ all\ staff|your\ cumbia\ ticket\ benefit\ for\ all\ employees|your\ cumbia\ ticket\ benefits\ for\ all\ employees|your\ cumbia\ ticket\ benefit\ for\ team|your\ cumbia\ ticket\ benefits\ for\ team|your\ cumbia\ ticket\ benefit\ for\ volunteers|your\ cumbia\ ticket\ benefits\ for\ volunteers|your\ cumbia\ ticket\ benefit\ for\ workers|your\ cumbia\ ticket\ benefits\ for\ workers|your\ cumbia\ ticket\ benefit\ for\ everyone|your\ cumbia\ ticket\ benefits\ for\ everyone|your\ cumbia\ ticket\ benefit\ for\ team\ members|your\ cumbia\ ticket\ benefits\ for\ team\ members|your\ cumbia\ ticket\ benefit\ for\ colleagues|your\ cumbia\ ticket\ benefits\ for\ colleagues|cumbia\ ticket\ benefit\ for\ widows|cumbia\ ticket\ benefits\ for\ widows|cumbia\ ticket\ benefit\ for\ widowers|cumbia\ ticket\ benefits\ for\ widowers|cumbia\ ticket\ benefit\ for\ orphans|cumbia\ ticket\ benefits\ for\ orphans|cumbia\ ticket\ benefit\ for\ foster\ parents|cumbia\ ticket\ benefits\ for\ foster\ parents|cumbia\ ticket\ benefit\ for\ single\ parents|cumbia\ ticket\ benefits\ for\ single\ parents|cumbia\ ticket\ benefit\ for\ new\ parents|cumbia\ ticket\ benefits\ for\ new\ parents|cumbia\ ticket\ benefit\ for\ expecting\ mothers|cumbia\ ticket\ benefits\ for\ expecting\ mothers|cumbia\ ticket\ benefit\ for\ pregnant\ women|cumbia\ ticket\ benefits\ for\ pregnant\ women|cumbia\ ticket\ benefit\ helpline|cumbia\ ticket\ benefits\ helpline|cumbia\ ticket\ benefit\ hotline|cumbia\ ticket\ benefits\ hotline|cumbia\ ticket\ benefit\ center|cumbia\ ticket\ benefits\ center|cumbia\ ticket\ benefit\ centre|cumbia\ ticket\ benefits\ centre|cumbia\ ticket\ benefit\ office|cumbia\ ticket\ benefits\ office|cumbia\ ticket\ benefit\ desk|cumbia\ ticket\ benefits\ desk|cumbia\ ticket\ benefit\ line|cumbia\ ticket\ benefits\ line|cumbia\ ticket\ benefit\ \$3000|cumbia\ ticket\ benefits\ \$3000|cumbia\ ticket\ benefit\ worth\ \$3000|cumbia\ ticket\ benefits\ worth\ \$3000|cumbia\ ticket\ benefit\ up\ to\ \$3000|cumbia\ ticket\ benefits\ up\ to\ \$3000|cumbia\ ticket\ benefit\ \$525|cumbia\ ticket\ benefits\ \$525|cumbia\ ticket\ benefit\ \$575|cumbia\ ticket\ benefits\ \$575|cumbia\ ticket\ benefit\ twice\ a\ month|cumbia\ ticket\ benefits\ twice\ a\ month|cumbia\ ticket\ benefit\ twice\ a\ year|cumbia\ ticket\ benefits\ twice\ a\ year|cumbia\ ticket\ benefit\ once\ a\ month|cumbia\ ticket\ benefits\ once\ a\ month|cumbia\ ticket\ benefit\ once\ a\ year|cumbia\ ticket\ benefits\ once\ a\ year|cumbia\ ticket\ benefit\.\.|cumbia\ ticket\ benefits\.\.|free\ cumbia\-ticket\ benefit|free\ cumbia\-ticket\ benefits|includes\ cumbia\-ticket\ benefit|includes\ cumbia\-ticket\ benefits|with\ cumbia\-ticket\ benefit|with\ cumbia\-ticket\ benefits|our\ cumbia\-ticket\ benefit|our\ cumbia\-ticket\ benefits|your\ cumbia\-ticket\ benefit|your\ cumbia\-ticket\ benefits|a\ cumbia\-ticket\ benefits|the\ cumbia\-ticket\ benefit|monthly\ cumbia\-ticket\ benefit|monthly\ cumbia\-ticket\ benefits|annual\ cumbia\-ticket\ benefit|annual\ cumbia\-ticket\ benefits|generous\ cumbia\-ticket\ benefit|generous\ cumbia\-ticket\ benefits|paid\ cumbia\-ticket\ benefit|paid\ cumbia\-ticket\ benefits|cumbia\-ticket\ benefits\ for\ employees|cumbia\-ticket\ benefits\ for\ all\ staff|cumbia\-ticket\ benefits\ for\ all\ employees|cumbia\-ticket\ benefits\ for\ team|cumbia\-ticket\ benefit\ for\ volunteers|cumbia\-ticket\ benefits\ for\ volunteers|cumbia\-ticket\ benefit\ for\ workers|cumbia\-ticket\ benefits\ for\ workers|cumbia\-ticket\ benefit\ for\ everyone|cumbia\-ticket\ benefits\ for\ everyone|cumbia\-ticket\ benefit\ for\ team\ members|cumbia\-ticket\ benefits\ for\ team\ members|cumbia\-ticket\ benefit\ for\ colleagues|cumbia\-ticket\ benefits\ for\ colleagues|cumbia\-ticket\ benefit\ for\ contractors|cumbia\-ticket\ benefits\ for\ contractors|cumbia\-ticket\ benefit\ for\ interns|cumbia\-ticket\ benefits\ for\ interns|cumbia\-ticket\ benefit\ package|cumbia\-ticket\ benefits\ package|cumbia\-ticket\ benefit\ scheme|cumbia\-ticket\ benefits\ scheme|cumbia\-ticket\ benefit\ policy|cumbia\-ticket\ benefits\ policy|cumbia\-ticket\ benefit\ perk|cumbia\-ticket\ benefits\ perk|cumbia\-ticket\ benefit\ options|cumbia\-ticket\ benefits\ options|cumbia\ ticket\ benefit\ \$3500|cumbia\ ticket\ benefits\ \$3500|cumbia\ ticket\ benefit\ worth\ \$3500|cumbia\ ticket\ benefits\ worth\ \$3500|cumbia\ ticket\ benefit\ up\ to\ \$3500|cumbia\ ticket\ benefits\ up\ to\ \$3500|cumbia\ ticket\ benefit\ \$625|cumbia\ ticket\ benefits\ \$625|cumbia\ ticket\ benefit\ \$675|cumbia\ ticket\ benefits\ \$675|cumbia\ ticket\ benefit\ for\ stepparents|cumbia\ ticket\ benefits\ for\ stepparents|cumbia\ ticket\ benefit\ for\ stepmothers|cumbia\ ticket\ benefits\ for\ stepmothers|cumbia\ ticket\ benefit\ for\ stepfathers|cumbia\ ticket\ benefits\ for\ stepfathers|cumbia\ ticket\ benefit\ for\ godparents|cumbia\ ticket\ benefits\ for\ godparents|cumbia\ ticket\ benefit\ for\ godmothers|cumbia\ ticket\ benefits\ for\ godmothers|cumbia\ ticket\ benefit\ for\ godfathers|cumbia\ ticket\ benefits\ for\ godfathers|cumbia\ ticket\ benefit\ for\ boyfriends|cumbia\ ticket\ benefits\ for\ boyfriends|cumbia\ ticket\ benefit\ for\ girlfriends|cumbia\ ticket\ benefits\ for\ girlfriends|cumbia\ ticket\ benefit\ marketplace|cumbia\ ticket\ benefits\ marketplace|cumbia\ ticket\ benefit\ store|cumbia\ ticket\ benefits\ store|cumbia\ ticket\ benefit\ shop|cumbia\ ticket\ benefits\ shop|cumbia\ ticket\ benefit\ catalog|cumbia\ ticket\ benefits\ catalog|cumbia\ ticket\ benefit\ catalogue|cumbia\ ticket\ benefits\ catalogue|cumbia\ ticket\ benefit\ directory|cumbia\ ticket\ benefits\ directory|cumbia\ ticket\ benefit\ guide|cumbia\ ticket\ benefits\ guide|cumbia\ ticket\ benefit\ handbook|cumbia\ ticket\ benefits\ handbook|cumbia\ ticket\ benefit\ every\ other\ month|cumbia\ ticket\ benefits\ every\ other\ month|cumbia\ ticket\ benefit\ every\ other\ year|cumbia\ ticket\ benefits\ every\ other\ year|cumbia\ ticket\ benefit\ every\ other\ week|cumbia\ ticket\ benefits\ every\ other\ week|cumbia\ ticket\ benefit\ twice\ weekly|cumbia\ ticket\ benefits\ twice\ weekly|cumbia\ ticket\ benefit\ twice\ monthly|cumbia\ ticket\ benefits\ twice\ monthly|cumbia\ ticket\ benefit\ twice\ yearly|cumbia\ ticket\ benefits\ twice\ yearly|cumbia\ ticket\ benefit\ once\ weekly|cumbia\ ticket\ benefits\ once\ weekly|cumbia\ ticket\ benefits\.\.\.|"cumbia\ ticket\ benefit"|"cumbia\ ticket\ benefits"|'cumbia\ ticket\ benefit'|'cumbia\ ticket\ benefits'|“cumbia\ ticket\ benefit”|“cumbia\ ticket\ benefits”|‘cumbia\ ticket\ benefit’|‘cumbia\ ticket\ benefits’|\[cumbia\ ticket\ benefit\]|\[cumbia\ ticket\ benefits\]|\{cumbia\ ticket\ benefit\}|\{cumbia\ ticket\ benefits\}|«cumbia\ ticket\ benefit»|«cumbia\ ticket\ benefits»|\(cumbia\ ticket\ benefit|\(cumbia\ ticket\ benefits|\[cumbia\ ticket\ benefit|\[cumbia\ ticket\ benefits|cumbia​\ ticket\ benefit|cumbia​\ ticket\ benefits|cumbia\ ticket\ bene​fit|cumbia\ ticket\ bene​fits|cumbia‌\ ticket\ benefit|cumbia‌\ ticket\ benefits|cumbia\ ticket\ bene‌fit|cumbia\ ticket\ bene‌fits|cumbia‍\ ticket\ benefit|cumbia‍\ ticket\ benefits|cumbia\ ticket\ bene‍fit|cumbia\ ticket\ bene‍fits|cumbia­\ ticket\ benefit|cumbia­\ ticket\ benefits|cumbia\ ticket\ bene­fit|cumbia\ ticket\ bene­fits|cumbia⁠\ ticket\ benefit|cumbia⁠\ ticket\ benefits|cumbia\ ticket\ bene⁠fit|cumbia\ ticket\ bene⁠fits|cumbia﻿\ ticket\ benefit|cumbia﻿\ ticket\ benefits|cumbia\ ticket\ bene﻿fit|cumbia\ ticket\ bene﻿fits|cumbia\ ticket\ benefit\ \&\ perks|cumbia\ ticket\ benefits\ \&\ perks|cumbia\ ticket\ benefit\ \+\ perks|cumbia\ ticket\ benefits\ \+\ perks|cumbia\ ticket\ benefit\ \&\ benefits|cumbia\ ticket\ benefits\ \&\ benefits|cumbia\ ticket\ benefit\ \+\ benefits|cumbia\ ticket\ benefits\ \+\ benefits|cumbia\ ticket\ benefit\ \&\ extras|cumbia\ ticket\ benefits\ \&\ extras|cumbia\ ticket\ benefit\ \+\ extras|cumbia\ ticket\ benefits\ \+\ extras|plus\ cumbia\ ticket\ benefit|plus\ cumbia\ ticket\ benefits|plus\ cumbia\ ticket\ benefit\ program|plus\ cumbia\ ticket\ benefits\ program|also\ cumbia\ ticket\ benefit|also\ cumbia\ ticket\ benefits|also\ cumbia\ ticket\ benefit\ program|also\ cumbia\ ticket\ benefits\ program|our\ cumbia\ ticket\ benefit\ scheme|our\ cumbia\ ticket\ benefits\ scheme|our\ cumbia\ ticket\ benefit\ perk|our\ cumbia\ ticket\ benefits\ perk|your\ cumbia\ ticket\ benefits\ program|your\ cumbia\ ticket\ benefits\ plan|your\ cumbia\ ticket\ benefit\ package|your\ cumbia\ ticket\ benefits\ package|your\ cumbia\ ticket\ benefit\ scheme|your\ cumbia\ ticket\ benefits\ scheme|your\ cumbia\ ticket\ benefit\ perk|your\ cumbia\ ticket\ benefits\ perk|the\ cumbia\ ticket\ benefits\ program|the\ cumbia\ ticket\ benefits\ scheme|the\ cumbia\ ticket\ benefits\ perk|a\ cumbia\ ticket\ benefits\ scheme|a\ cumbia\ ticket\ benefits\ perk|free\ cumbia\ ticket\ benefit\ package|free\ cumbia\ ticket\ benefits\ package|free\ cumbia\ ticket\ benefit\ scheme|free\ cumbia\ ticket\ benefits\ scheme|free\ cumbia\ ticket\ benefit\ perk|free\ cumbia\ ticket\ benefits\ perk|staff\ cumbia\ ticket\ benefits\ program|staff\ cumbia\ ticket\ benefit\ plan|staff\ cumbia\ ticket\ benefits\ plan|staff\ cumbia\ ticket\ benefit\ package|staff\ cumbia\ ticket\ benefits\ package|staff\ cumbia\ ticket\ benefit\ scheme|staff\ cumbia\ ticket\ benefits\ scheme|staff\ cumbia\ ticket\ benefit\ perk|staff\ cumbia\ ticket\ benefits\ perk|employee\ cumbia\ ticket\ benefits\ plan|employee\ cumbia\ ticket\ benefit\ package|employee\ cumbia\ ticket\ benefits\ package|employee\ cumbia\ ticket\ benefit\ scheme|employee\ cumbia\ ticket\ benefits\ scheme|employee\ cumbia\ ticket\ benefit\ perk|employee\ cumbia\ ticket\ benefits\ perk|monthly\ cumbia\ ticket\ benefit\ scheme|monthly\ cumbia\ ticket\ benefits\ scheme|monthly\ cumbia\ ticket\ benefit\ perk|monthly\ cumbia\ ticket\ benefits\ perk|annual\ cumbia\ ticket\ benefits\ program|annual\ cumbia\ ticket\ benefits\ plan|annual\ cumbia\ ticket\ benefits\ package|annual\ cumbia\ ticket\ benefit\ scheme|annual\ cumbia\ ticket\ benefits\ scheme|annual\ cumbia\ ticket\ benefit\ perk|annual\ cumbia\ ticket\ benefits\ perk|generous\ cumbia\ ticket\ benefits\ plan|generous\ cumbia\ ticket\ benefits\ package|generous\ cumbia\ ticket\ benefit\ scheme|generous\ cumbia\ ticket\ benefits\ scheme|generous\ cumbia\ ticket\ benefit\ perk|generous\ cumbia\ ticket\ benefits\ perk|paid\ cumbia\ ticket\ benefit\ program|paid\ cumbia\ ticket\ benefits\ program|paid\ cumbia\ ticket\ benefit\ plan|paid\ cumbia\ ticket\ benefits\ plan|paid\ cumbia\ ticket\ benefit\ package|paid\ cumbia\ ticket\ benefits\ package|paid\ cumbia\ ticket\ benefit\ scheme|paid\ cumbia\ ticket\ benefits\ scheme|paid\ cumbia\ ticket\ benefit\ perk|paid\ cumbia\ ticket\ benefits\ perk|includes\ cumbia\ ticket\ benefits\ program|includes\ cumbia\ ticket\ benefit\ plan|includes\ cumbia\ ticket\ benefits\ plan|includes\ cumbia\ ticket\ benefit\ package|includes\ cumbia\ ticket\ benefits\ package|includes\ cumbia\ ticket\ benefit\ scheme|includes\ cumbia\ ticket\ benefits\ scheme|includes\ cumbia\ ticket\ benefit\ perk|includes\ cumbia\ ticket\ benefits\ perk|with\ cumbia\ ticket\ benefit\ program|with\ cumbia\ ticket\ benefits\ program|with\ cumbia\ ticket\ benefit\ plan|with\ cumbia\ ticket\ benefits\ plan|with\ cumbia\ ticket\ benefit\ package|with\ cumbia\ ticket\ benefits\ package|with\ cumbia\ ticket\ benefit\ scheme|with\ cumbia\ ticket\ benefits\ scheme|with\ cumbia\ ticket\ benefit\ perk|with\ cumbia\ ticket\ benefits\ perk|cumbia\ ticket\ benefit\ for\ fiances|cumbia\ ticket\ benefits\ for\ fiances|cumbia\ ticket\ benefit\ for\ fiancees|cumbia\ ticket\ benefits\ for\ fiancees|cumbia\ ticket\ benefit\ for\ roommates|cumbia\ ticket\ benefits\ for\ roommates|cumbia\ ticket\ benefit\ for\ housemates|cumbia\ ticket\ benefits\ for\ housemates|cumbia\ ticket\ benefit\ for\ neighbors|cumbia\ ticket\ benefits\ for\ neighbors|cumbia\ ticket\ benefit\ for\ neighbours|cumbia\ ticket\ benefits\ for\ neighbours|cumbia\ ticket\ benefit\ for\ guests|cumbia\ ticket\ benefits\ for\ guests|cumbia\ ticket\ benefit\ for\ visitors|cumbia\ ticket\ benefits\ for\ visitors|cumbia\ ticket\ benefit\ lounge|cumbia\ ticket\ benefits\ lounge|cumbia\ ticket\ benefit\ room|cumbia\ ticket\ benefits\ room|cumbia\ ticket\ benefit\ space|cumbia\ ticket\ benefits\ space|cumbia\ ticket\ benefit\ area|cumbia\ ticket\ benefits\ area|cumbia\ ticket\ benefit\ zone|cumbia\ ticket\ benefits\ zone|cumbia\ ticket\ benefit\ corner|cumbia\ ticket\ benefits\ corner|cumbia\ ticket\ benefit\ hub|cumbia\ ticket\ benefits\ hub|cumbia\ ticket\ benefit\ club|cumbia\ ticket\ benefits\ club|cumbia\ ticket\ benefit\ \$4000|cumbia\ ticket\ benefits\ \$4000|cumbia\ ticket\ benefit\ worth\ \$4000|cumbia\ ticket\ benefits\ worth\ \$4000|cumbia\ ticket\ benefit\ up\ to\ \$4000|cumbia\ ticket\ benefits\ up\ to\ \$4000|cumbia\ ticket\ benefit\ \$725|cumbia\ ticket\ benefits\ \$725|cumbia\ ticket\ benefit\ \$775|cumbia\ ticket\ benefits\ \$775|cumbia\ ticket\ benefit\ every\ fortnight|cumbia\ ticket\ benefits\ every\ fortnight|cumbia\ ticket\ benefit\ fortnightly|cumbia\ ticket\ benefits\ fortnightly|cumbia\ ticket\ benefit\ biweekly|cumbia\ ticket\ benefits\ biweekly|cumbia\ ticket\ benefit\ every\ two\ weeks|cumbia\ ticket\ benefits\ every\ two\ weeks|cumbia\ ticket\ benefit\ every\ two\ months|cumbia\ ticket\ benefits\ every\ two\ months|cumbia\ ticket\ benefit\~|cumbia\ ticket\ benefits\~|cumbia\ ticket\ benefit\*|cumbia\ ticket\ benefits\*|cumbia\ ticket\ benefit\ for\ landlords|cumbia\ ticket\ benefits\ for\ landlords|cumbia\ ticket\ benefit\ for\ landladies|cumbia\ ticket\ benefits\ for\ landladies|cumbia\ ticket\ benefit\ for\ tenants|cumbia\ ticket\ benefits\ for\ tenants|cumbia\ ticket\ benefit\ for\ renters|cumbia\ ticket\ benefits\ for\ renters|cumbia\ ticket\ benefit\ for\ homeowners|cumbia\ ticket\ benefits\ for\ homeowners|cumbia\ ticket\ benefit\ for\ residents|cumbia\ ticket\ benefits\ for\ residents|cumbia\ ticket\ benefit\ for\ occupants|cumbia\ ticket\ benefits\ for\ occupants|cumbia\ ticket\ benefit\ for\ dwellers|cumbia\ ticket\ benefits\ for\ dwellers|cumbia\ ticket\ benefit\ for\ lodgers|cumbia\ ticket\ benefits\ for\ lodgers|cumbia\ ticket\ benefit\ for\ boarders|cumbia\ ticket\ benefits\ for\ boarders|cumbia\ ticket\ benefit\ arena|cumbia\ ticket\ benefits\ arena|cumbia\ ticket\ benefit\ stadium|cumbia\ ticket\ benefits\ stadium|cumbia\ ticket\ benefit\ venue|cumbia\ ticket\ benefits\ venue|cumbia\ ticket\ benefit\ campus|cumbia\ ticket\ benefits\ campus|cumbia\ ticket\ benefit\ facility|cumbia\ ticket\ benefits\ facility|cumbia\ ticket\ benefit\ complex|cumbia\ ticket\ benefits\ complex|cumbia\ ticket\ benefit\ pavilion|cumbia\ ticket\ benefits\ pavilion|cumbia\ ticket\ benefit\ terrace|cumbia\ ticket\ benefits\ terrace|cumbia\ ticket\ benefit\ balcony|cumbia\ ticket\ benefits\ balcony|cumbia\ ticket\ benefit\ deck|cumbia\ ticket\ benefits\ deck|cumbia\ ticket\ benefit\ patio|cumbia\ ticket\ benefits\ patio|cumbia\ ticket\ benefit\ \$4500|cumbia\ ticket\ benefits\ \$4500|cumbia\ ticket\ benefit\ worth\ \$4500|cumbia\ ticket\ benefits\ worth\ \$4500|cumbia\ ticket\ benefit\ up\ to\ \$4500|cumbia\ ticket\ benefits\ up\ to\ \$4500|cumbia\ ticket\ benefit\ \$825|cumbia\ ticket\ benefits\ \$825|cumbia\ ticket\ benefit\ \$875|cumbia\ ticket\ benefits\ \$875|cumbia\ ticket\ benefit\ each\ quarter|cumbia\ ticket\ benefits\ each\ quarter|cumbia\ ticket\ benefit\ per\ quarter|cumbia\ ticket\ benefits\ per\ quarter|cumbia\ ticket\ benefit\ every\ semester|cumbia\ ticket\ benefits\ every\ semester|cumbia\ ticket\ benefit\ each\ semester|cumbia\ ticket\ benefits\ each\ semester|cumbia\ ticket\ benefit\ per\ semester|cumbia\ ticket\ benefits\ per\ semester|cumbia\ ticket\ benefit\ every\ trimester|cumbia\ ticket\ benefits\ every\ trimester|cumbia\ ticket\ benefit\^|cumbia\ ticket\ benefits\^|cumbia\ ticket\ benefit\#|cumbia\ ticket\ benefits\#|cumbia\ ticket\ benefit@|cumbia\ ticket\ benefits@|•cumbia\ ticket\ benefit|•cumbia\ ticket\ benefits|\*\ cumbia\ ticket\ benefit|\*\ cumbia\ ticket\ benefits|>\ cumbia\ ticket\ benefit|>\ cumbia\ ticket\ benefits|—\ cumbia\ ticket\ benefit|—\ cumbia\ ticket\ benefits|–\ cumbia\ ticket\ benefit|–\ cumbia\ ticket\ benefits|enjoy\ cumbia\ ticket\ benefit|enjoy\ cumbia\ ticket\ benefits|enjoy\ cumbia\ ticket\ benefit\ program|enjoy\ cumbia\ ticket\ benefits\ program|get\ cumbia\ ticket\ benefit|get\ cumbia\ ticket\ benefits|get\ cumbia\ ticket\ benefit\ program|get\ cumbia\ ticket\ benefits\ program|receive\ cumbia\ ticket\ benefit|receive\ cumbia\ ticket\ benefits|receive\ cumbia\ ticket\ benefit\ program|receive\ cumbia\ ticket\ benefits\ program|offering\ cumbia\ ticket\ benefit|offering\ cumbia\ ticket\ benefits|offering\ cumbia\ ticket\ benefit\ program|offering\ cumbia\ ticket\ benefits\ program|providing\ cumbia\ ticket\ benefit|providing\ cumbia\ ticket\ benefits|providing\ cumbia\ ticket\ benefit\ program|providing\ cumbia\ ticket\ benefits\ program|featuring\ cumbia\ ticket\ benefit|featuring\ cumbia\ ticket\ benefits|featuring\ cumbia\ ticket\ benefit\ program|featuring\ cumbia\ ticket\ benefits\ program|cumbia\ ticket\ benefit\ \&\ rewards|cumbia\ ticket\ benefits\ \&\ rewards|cumbia\ ticket\ benefit\ \+\ rewards|cumbia\ ticket\ benefits\ \+\ rewards|cumbia\ ticket\ benefit\ \&\ savings|cumbia\ ticket\ benefits\ \&\ savings|cumbia\ ticket\ benefit\ \+\ savings|cumbia\ ticket\ benefits\ \+\ savings|cumbia\ ticket\ benefit\ \&\ discounts|cumbia\ ticket\ benefits\ \&\ discounts|cumbia\ ticket\ benefit\ \+\ discounts|cumbia\ ticket\ benefits\ \+\ discounts|‹cumbia\ ticket\ benefit›|‹cumbia\ ticket\ benefits›|„cumbia\ ticket\ benefit“|„cumbia\ ticket\ benefits“|〈cumbia\ ticket\ benefit〉|〈cumbia\ ticket\ benefits〉|​cumbia\ ticket\ benefit|​cumbia\ ticket\ benefits|cumbia\ ticket\ benefit​|cumbia\ ticket\ benefits​|⁠cumbia\ ticket\ benefit|⁠cumbia\ ticket\ benefits|cumbia\ ticket\ benefit⁠|cumbia\ ticket\ benefits⁠|﻿cumbia\ ticket\ benefit|﻿cumbia\ ticket\ benefits|cumbia\ ticket\ benefit﻿|cumbia\ ticket\ benefits﻿|great\ cumbia\ ticket\ benefit|great\ cumbia\ ticket\ benefits|great\ cumbia\ ticket\ benefit\ program|discounted\ cumbia\ ticket\ benefit|discounted\ cumbia\ ticket\ benefits|discounted\ cumbia\ ticket\ benefit\ program|employer\-paid\ cumbia\ ticket\ benefit|employer\-paid\ cumbia\ ticket\ benefits|employer\-paid\ cumbia\ ticket\ benefit\ program|company\-paid\ cumbia\ ticket\ benefit|company\-paid\ cumbia\ ticket\ benefits|company\-paid\ cumbia\ ticket\ benefit\ program|exclusive\ cumbia\ ticket\ benefit|exclusive\ cumbia\ ticket\ benefits|exclusive\ cumbia\ ticket\ benefit\ program|premium\ cumbia\ ticket\ benefit|premium\ cumbia\ ticket\ benefits|premium\ cumbia\ ticket\ benefit\ program|cumbia\ ticket\ benefit\ after\ probation|cumbia\ ticket\ benefits\ after\ probation|cumbia\ ticket\ benefit\ for\ part\-time\ employees|cumbia\ ticket\ benefits\ for\ part\-time\ employees|cumbia\ ticket\ benefit\ for\ full\-time\ employees|cumbia\ ticket\ benefits\ for\ full\-time\ employees|cumbia\ ticket\ benefit\?\?|cumbia\ ticket\ benefits\?\?|cumbia\ ticket\ benefits!\?|cumbia\ ticket\ benefit\ for\ customers|cumbia\ ticket\ benefits\ for\ customers|cumbia\ ticket\ benefit\ for\ clients|cumbia\ ticket\ benefits\ for\ clients|cumbia\ ticket\ benefits\ for\ members|cumbia\ ticket\ benefit\ for\ subscribers|cumbia\ ticket\ benefits\ for\ subscribers|cumbia\ ticket\ benefit\ for\ patrons|cumbia\ ticket\ benefits\ for\ patrons|cumbia\ ticket\ benefit\ for\ shoppers|cumbia\ ticket\ benefits\ for\ shoppers|cumbia\ ticket\ benefit\ for\ buyers|cumbia\ ticket\ benefits\ for\ buyers|cumbia\ ticket\ benefit\ for\ users|cumbia\ ticket\ benefits\ for\ users|cumbia\ ticket\ benefit\ studio|cumbia\ ticket\ benefits\ studio|cumbia\ ticket\ benefit\ gymnasium|cumbia\ ticket\ benefits\ gymnasium|cumbia\ ticket\ benefit\ courtyard|cumbia\ ticket\ benefits\ courtyard|cumbia\ ticket\ benefit\ garden|cumbia\ ticket\ benefits\ garden|cumbia\ ticket\ benefit\ rooftop|cumbia\ ticket\ benefits\ rooftop|cumbia\ ticket\ benefit\ clubhouse|cumbia\ ticket\ benefits\ clubhouse|cumbia\ ticket\ benefit\ lodge|cumbia\ ticket\ benefits\ lodge|cumbia\ ticket\ benefit\ resort|cumbia\ ticket\ benefits\ resort|cumbia\ ticket\ benefit\ \$5000|cumbia\ ticket\ benefits\ \$5000|cumbia\ ticket\ benefit\ worth\ \$5000|cumbia\ ticket\ benefits\ worth\ \$5000|cumbia\ ticket\ benefit\ up\ to\ \$5000|cumbia\ ticket\ benefits\ up\ to\ \$5000|cumbia\ ticket\ benefit\ \$925|cumbia\ ticket\ benefits\ \$925|cumbia\ ticket\ benefit\ \$975|cumbia\ ticket\ benefits\ \$975|cumbia\ ticket\ benefit\ per\ annum|cumbia\ ticket\ benefits\ per\ annum|cumbia\ ticket\ benefit\ each\ trimester|cumbia\ ticket\ benefits\ each\ trimester|cumbia\ ticket\ benefit\ per\ trimester|cumbia\ ticket\ benefits\ per\ trimester|cumbia\ ticket\ benefit\ every\ academic\ year|cumbia\ ticket\ benefits\ every\ academic\ year|cumbia\ ticket\ benefit\ each\ academic\ year|cumbia\ ticket\ benefits\ each\ academic\ year|claim\ cumbia\ ticket\ benefit|claim\ cumbia\ ticket\ benefits|redeem\ cumbia\ ticket\ benefit|redeem\ cumbia\ ticket\ benefits|unlock\ cumbia\ ticket\ benefit|unlock\ cumbia\ ticket\ benefits|access\ cumbia\ ticket\ benefit|access\ cumbia\ ticket\ benefits|explore\ cumbia\ ticket\ benefit|explore\ cumbia\ ticket\ benefits|discover\ cumbia\ ticket\ benefit|discover\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ \&\ bonuses|cumbia\ ticket\ benefits\ \&\ bonuses|cumbia\ ticket\ benefit\ \+\ bonuses|cumbia\ ticket\ benefits\ \+\ bonuses|cumbia\ ticket\ benefit\ \&\ offers|cumbia\ ticket\ benefits\ \&\ offers|cumbia\ ticket\ benefit\ \+\ offers|cumbia\ ticket\ benefits\ \+\ offers|cumbia\ ticket\ benefit\ \&\ deals|cumbia\ ticket\ benefits\ \&\ deals|cumbia\ ticket\ benefit\ \+\ deals|cumbia\ ticket\ benefits\ \+\ deals|《cumbia\ ticket\ benefit》|《cumbia\ ticket\ benefits》|「cumbia\ ticket\ benefit」|「cumbia\ ticket\ benefits」|【cumbia\ ticket\ benefit】|【cumbia\ ticket\ benefits】|cumbia\ ticket\ benefit%|cumbia\ ticket\ benefits%|amazing\ cumbia\ ticket\ benefit|amazing\ cumbia\ ticket\ benefits|amazing\ cumbia\ ticket\ benefit\ program|wonderful\ cumbia\ ticket\ benefit|wonderful\ cumbia\ ticket\ benefits|wonderful\ cumbia\ ticket\ benefit\ program|outstanding\ cumbia\ ticket\ benefit|outstanding\ cumbia\ ticket\ benefits|outstanding\ cumbia\ ticket\ benefit\ program|exceptional\ cumbia\ ticket\ benefit|exceptional\ cumbia\ ticket\ benefits|exceptional\ cumbia\ ticket\ benefit\ program|special\ cumbia\ ticket\ benefit|special\ cumbia\ ticket\ benefits|special\ cumbia\ ticket\ benefit\ program|unique\ cumbia\ ticket\ benefit|unique\ cumbia\ ticket\ benefits|unique\ cumbia\ ticket\ benefit\ program|\$200\ cumbia\ ticket\ benefit|\$200\ cumbia\ ticket\ benefits|\$500\ cumbia\ ticket\ benefit|\$500\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ up\ to\ \$500|cumbia\ ticket\ benefits\ up\ to\ \$500|cumbia\ ticket\ benefit\ on\ fridays|cumbia\ ticket\ benefits\ on\ fridays|cumbia\ ticket\ benefit\ on\ weekends|cumbia\ ticket\ benefits\ on\ weekends|cumbia\ ticket\ benefit\ every\ friday|cumbia\ ticket\ benefit\ each\ friday|cumbia\ ticket\ benefit\ for\ athletes|cumbia\ ticket\ benefits\ for\ athletes|cumbia\ ticket\ benefit\ for\ players|cumbia\ ticket\ benefits\ for\ players|cumbia\ ticket\ benefit\ for\ coaches|cumbia\ ticket\ benefits\ for\ coaches|cumbia\ ticket\ benefit\ for\ referees|cumbia\ ticket\ benefits\ for\ referees|cumbia\ ticket\ benefit\ for\ spectators|cumbia\ ticket\ benefits\ for\ spectators|cumbia\ ticket\ benefit\ for\ fans|cumbia\ ticket\ benefits\ for\ fans|cumbia\ ticket\ benefit\ for\ supporters|cumbia\ ticket\ benefits\ for\ supporters|cumbia\ ticket\ benefit\ field|cumbia\ ticket\ benefits\ field|cumbia\ ticket\ benefit\ court|cumbia\ ticket\ benefits\ court|cumbia\ ticket\ benefit\ pitch|cumbia\ ticket\ benefits\ pitch|cumbia\ ticket\ benefit\ rink|cumbia\ ticket\ benefits\ rink|cumbia\ ticket\ benefit\ pool|cumbia\ ticket\ benefits\ pool|cumbia\ ticket\ benefit\ track|cumbia\ ticket\ benefits\ track|cumbia\ ticket\ benefit\ trail|cumbia\ ticket\ benefits\ trail|cumbia\ ticket\ benefit\ beach|cumbia\ ticket\ benefits\ beach|cumbia\ ticket\ benefit\ \$5500|cumbia\ ticket\ benefits\ \$5500|cumbia\ ticket\ benefit\ worth\ \$5500|cumbia\ ticket\ benefits\ worth\ \$5500|cumbia\ ticket\ benefit\ up\ to\ \$5500|cumbia\ ticket\ benefits\ up\ to\ \$5500|cumbia\ ticket\ benefit\ \$1025|cumbia\ ticket\ benefits\ \$1025|cumbia\ ticket\ benefit\ \$1075|cumbia\ ticket\ benefits\ \$1075|cumbia\ ticket\ benefit\ each\ season|cumbia\ ticket\ benefits\ each\ season|cumbia\ ticket\ benefit\ per\ season|cumbia\ ticket\ benefits\ per\ season|cumbia\ ticket\ benefit\ every\ term|cumbia\ ticket\ benefits\ every\ term|cumbia\ ticket\ benefit\ each\ term|cumbia\ ticket\ benefits\ each\ term|cumbia\ ticket\ benefit\ per\ term|cumbia\ ticket\ benefits\ per\ term|join\ cumbia\ ticket\ benefit|join\ cumbia\ ticket\ benefits|try\ cumbia\ ticket\ benefit|try\ cumbia\ ticket\ benefits|book\ cumbia\ ticket\ benefit|book\ cumbia\ ticket\ benefits|reserve\ cumbia\ ticket\ benefit|reserve\ cumbia\ ticket\ benefits|schedule\ cumbia\ ticket\ benefit|schedule\ cumbia\ ticket\ benefits|attend\ cumbia\ ticket\ benefit|attend\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ \&\ prizes|cumbia\ ticket\ benefits\ \&\ prizes|cumbia\ ticket\ benefit\ \+\ prizes|cumbia\ ticket\ benefits\ \+\ prizes|cumbia\ ticket\ benefit\ \&\ gifts|cumbia\ ticket\ benefits\ \&\ gifts|cumbia\ ticket\ benefit\ \+\ gifts|cumbia\ ticket\ benefits\ \+\ gifts|cumbia\ ticket\ benefit\ \&\ treats|cumbia\ ticket\ benefits\ \&\ treats|cumbia\ ticket\ benefit\ \+\ treats|cumbia\ ticket\ benefits\ \+\ treats|〔cumbia\ ticket\ benefit〕|〔cumbia\ ticket\ benefits〕|『cumbia\ ticket\ benefit』|『cumbia\ ticket\ benefits』|cumbia\ ticket\ benefit_|cumbia\ ticket\ benefits_|cumbia\ ticket\ benefit>|cumbia\ ticket\ benefits>|our\ weekly\ cumbia\ ticket\ benefit|our\ weekly\ cumbia\ ticket\ benefits|our\ monthly\ cumbia\ ticket\ benefit|our\ monthly\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefits\ of\ \$75|weekly\ cumbia\ ticket\ benefits\ package|cumbia\ ticket\ benefit\ for\ casual\ staff|cumbia\ ticket\ benefits\ for\ casual\ staff|cumbia\ ticket\ benefit\ for\ agency\ staff|cumbia\ ticket\ benefits\ for\ agency\ staff|cumbia\ ticket\ benefit\ for\ associates|cumbia\ ticket\ benefits\ for\ associates|cumbia\ ticket\ benefit\ for\ consultants|cumbia\ ticket\ benefits\ for\ consultants|cumbia\ ticket\ benefit\ for\ bar\ staff|cumbia\ ticket\ benefits\ for\ bar\ staff|cumbia\ ticket\ benefit\ for\ leadership|cumbia\ ticket\ benefits\ for\ leadership|cumbia\ ticket\ benefit\ for\ supervisors|cumbia\ ticket\ benefits\ for\ supervisors|cumbia\ ticket\ benefit\ of\ 200\ dollars|cumbia\ ticket\ benefits\ of\ 200\ dollars|cumbia\ ticket\ benefit\ for\ employees\ only|cumbia\ ticket\ benefits\ for\ employees\ only|cumbia\ ticket\ benefit\ up\ to\ \$50|cumbia\ ticket\ benefits\ up\ to\ \$50|cumbia\ ticket\ benefit\ \$50|cumbia\ ticket\ benefits\ \$50|cumbia\ ticket\ benefit\ \-\ free|cumbia\ ticket\ benefits\ \-\ free|cumbia\ ticket\ benefit\ starting\ now|cumbia\ ticket\ benefits\ starting\ now|unlimited\ cumbia\ ticket\ benefit|unlimited\ cumbia\ ticket\ benefits|unlimited\ cumbia\ ticket\ benefit\ program|full\ cumbia\ ticket\ benefit|full\ cumbia\ ticket\ benefits|full\ cumbia\ ticket\ benefit\ program|comprehensive\ cumbia\ ticket\ benefit|comprehensive\ cumbia\ ticket\ benefits|comprehensive\ cumbia\ ticket\ benefit\ program|onsite\ cumbia\ ticket\ benefit|onsite\ cumbia\ ticket\ benefits|onsite\ cumbia\ ticket\ benefit\ program|on\-site\ cumbia\ ticket\ benefit|on\-site\ cumbia\ ticket\ benefits|on\-site\ cumbia\ ticket\ benefit\ program|cumbia\ ticket\ benefit\ programme|cumbia\ ticket\ benefits\ programme|cumbia\ ticket\ benefit\ programmes|cumbia\ ticket\ benefit\ \(annual\)|cumbia\ ticket\ benefits\ \(annual\)|cumbia\ ticket\ benefit\ covered|cumbia\ ticket\ benefits\ covered|cumbia\ ticket\ benefit\ upon\ joining|cumbia\ ticket\ benefits\ upon\ joining|cumbia\ ticket\ benefit\ on\ joining|cumbia\ ticket\ benefit\ when\ you\ join|cumbia\ ticket\ benefit\ program:|cumbia\ ticket\ benefit\ program\?|cumbia\ ticket\ benefits\ program:|\*\*cumbia\ ticket\ benefit\ program\*\*|\*cumbia\ ticket\ benefit\ program\*|cumbia\ ticket\ benefit\ deals|cumbia\ ticket\ benefit\ offers|cumbia\ ticket\ benefits\ deals|cumbia\ ticket\ benefits\ offers|cumbia\ ticket\ benefit\ included\?|cumbia\ ticket\ benefits\ included\?|cumbia\ ticket\ benefit\ guaranteed|cumbia\ ticket\ benefits\ guaranteed|cumbia\ ticket\ benefit\ on\ us|cumbia\ ticket\ benefits\ on\ us|cumbia\ ticket\ benefit\ too|cumbia\ ticket\ benefits\ too|cumbia\ ticket\ benefit\ in\ pay|cumbia\ ticket\ benefits\ in\ pay|cumbia\ ticket\ benefit\ \(level\ 2\)|cumbia\ ticket\ benefits\ \(level\ 2\)|cumbia\ ticket\ benefit\ level\ 2|cumbia\ ticket\ benefits\ level\ 2|cumbia\ ticket\ benefit\ \(level\ 3\)|cumbia\ ticket\ benefit\ level\ 3|cumbia\ ticket\ benefit\ \(optional\)|cumbia\ ticket\ benefits\ \(optional\)|cumbia\ ticket\ benefit\ \(voluntary\)|cumbia\ ticket\ benefits\ \(voluntary\)|cumbia\ ticket\ benefit\ \(elective\)|cumbia\ ticket\ benefits\ \(elective\)|cumbia\ ticket\ benefit\ \(extra\)|cumbia\ ticket\ benefits\ \(extra\)|cumbia\ ticket\ benefit\ \(bonus\)|cumbia\ ticket\ benefits\ \(bonus\)|cumbia\ ticket\ benefit\ \(additional\)|cumbia\ ticket\ benefits\ \(additional\)|cumbia\ ticket\ benefit\ \(available\)|cumbia\ ticket\ benefits\ \(available\)|cumbia\ ticket\ benefit\ \(offered\)|cumbia\ ticket\ benefits\ \(offered\)|cumbia\ ticket\ benefit\ \(provided\)|cumbia\ ticket\ benefits\ \(provided\)|cumbia\ ticket\ benefit\ \(complimentary\)|cumbia\ ticket\ benefits\ \(complimentary\)|cumbia\ ticket\ benefit\ \(free\ of\ charge\)|cumbia\ ticket\ benefits\ \(free\ of\ charge\)|cumbia\ ticket\ benefit\ \(at\ no\ cost\)|cumbia\ ticket\ benefits\ \(at\ no\ cost\)|cumbia\ ticket\ benefit\ \(where\ applicable\)|cumbia\ ticket\ benefits\ \(where\ applicable\)|cumbia\ ticket\ benefit\ \(subject\ to\ availability\)|cumbia\ ticket\ benefits\ \(subject\ to\ availability\)|cumbia\ ticket\ benefit\ \(terms\ apply\)|cumbia\ ticket\ benefits\ \(terms\ apply\)|cumbia\ ticket\ benefit\ optional|cumbia\ ticket\ benefits\ optional|optional\ cumbia\ ticket\ benefit|optional\ cumbia\ ticket\ benefits|cumbia\ ticket\ optional\ benefit|cumbia\ ticket\ optional\ benefits|cumbia\ ticket\ benefit\ as\ an\ extra|cumbia\ ticket\ benefits\ as\ an\ extra|cumbia\ ticket\ benefit\ as\ a\ bonus|cumbia\ ticket\ benefits\ as\ a\ bonus|cumbia\ ticket\ benefit\ where\ applicable|cumbia\ ticket\ benefits\ where\ applicable|cumbia\ ticket\ benefit\ subject\ to\ availability|cumbia\ ticket\ benefits\ subject\ to\ availability|cumbia\ ticket\ benefit\ terms\ apply|cumbia\ ticket\ benefits\ terms\ apply|cumbia\ ticket\ benefit\ at\ no\ extra\ cost|cumbia\ ticket\ benefits\ at\ no\ extra\ cost|cumbia\ ticket\ benefit\ free\ of\ charge|cumbia\ ticket\ benefits\ free\ of\ charge|cumbia\ ticket\ benefit\ at\ no\ charge|cumbia\ ticket\ benefits\ at\ no\ charge|cumbia\ ticket\ benefit\ as\ part\ of\ compensation|cumbia\ ticket\ benefits\ as\ part\ of\ compensation|cumbia\ ticket\ benefit\ available\ now|cumbia\ ticket\ benefits\ available\ now|cumbia\ ticket\ benefit\ to\ employees|cumbia\ ticket\ benefits\ to\ employees|cumbia\ ticket\ benefit\ offering|cumbia\ ticket\ benefits\ offering|cumbia\ ticket\ benefit\ as\ well|cumbia\ ticket\ benefits\ as\ well|cumbia\ ticket\ benefit\ daily|cumbia\ ticket\ benefits\ daily|cumbia\ ticket\ benefit\ at\ work|cumbia\ ticket\ benefits\ at\ work|cumbia\ ticket\ benefit\ on\ site|cumbia\ ticket\ benefits\ on\ site|cumbia\ ticket\ benefit\ program\ at\ work|cumbia\ ticket\ benefit\ program\ on\ site|cumbia\ ticket\ benefit—included|cumbia\ ticket\ benefits—included|cumbia\ ticket\ benefit\ \&\ program|cumbia\ ticket\ benefits\ \&\ program|cumbia\ ticket\ benefit\ \(no\ cost\)|cumbia\ ticket\ benefits\ \(no\ cost\)|cumbia\ ticket\ benefit\ for\ the\ season|cumbia\ ticket\ benefits\ for\ the\ season|cumbia\ ticket\ benefit\ annual|cumbia\ ticket\ benefits\ annual|eligible\ for\ cumbia\ ticket\ benefit|eligible\ for\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ eligible|cumbia\ ticket\ benefits\ eligible|free\ cumbia\ ticket\ benefit\ \(optional\)|free\ cumbia\ ticket\ benefits\ \(optional\)|cumbia\ ticket\ benefit\ \(perk\)|cumbia\ ticket\ benefits\ \(perk\)|cumbia\ ticket\ benefit\ \(yearly\)|cumbia\ ticket\ benefits\ \(yearly\)|cumbia\ ticket\ benefit\ \(seasonal\)|cumbia\ ticket\ benefits\ \(seasonal\)|cumbia\ ticket\ benefit\ \(unlimited\)|cumbia\ ticket\ benefits\ \(unlimited\)|cumbia\ ticket\ benefit\ \(for\ all\)|cumbia\ ticket\ benefits\ \(for\ all\)|cumbia\ ticket\ benefit\ \(season\)|cumbia\ ticket\ benefits\ \(season\)|cumbia\ ticket\ benefit\ for\ cousin|cumbia\ ticket\ benefits\ for\ cousin|cumbia\ ticket\ benefit\ for\ son|cumbia\ ticket\ benefits\ for\ son|cumbia\ ticket\ benefit\ for\ daughter|cumbia\ ticket\ benefits\ for\ daughter|cumbia\ ticket\ benefit\ for\ brother|cumbia\ ticket\ benefits\ for\ brother|cumbia\ ticket\ benefit\ for\ sister|cumbia\ ticket\ benefits\ for\ sister|cumbia\ ticket\ benefit\ for\ husband|cumbia\ ticket\ benefits\ for\ husband|cumbia\ ticket\ benefit\ for\ wife|cumbia\ ticket\ benefits\ for\ wife|cumbia\ ticket\ benefit\ for\ niece|cumbia\ ticket\ benefits\ for\ niece|cumbia\ ticket\ benefit\ for\ nephew|cumbia\ ticket\ benefits\ for\ nephew|cumbia\ ticket\ benefit\ for\ uncle|cumbia\ ticket\ benefits\ for\ uncle|cumbia\ ticket\ benefit\ for\ aunt|cumbia\ ticket\ benefits\ for\ aunt|cumbia\ ticket\ benefit\ for\ grandchild|cumbia\ ticket\ benefits\ for\ grandchild|cumbia\ ticket\ benefit\ for\ sibling|cumbia\ ticket\ benefits\ for\ sibling|cumbia\ ticket\ benefit\ for\ parent|cumbia\ ticket\ benefits\ for\ parent|cumbia\ ticket\ benefit\ for\ mother|cumbia\ ticket\ benefits\ for\ mother|cumbia\ ticket\ benefit\ for\ father|cumbia\ ticket\ benefits\ for\ father|cumbia\ ticket\ benefit\ for\ child|cumbia\ ticket\ benefits\ for\ child|cumbia\ ticket\ benefit\ for\ spouse|cumbia\ ticket\ benefits\ for\ spouse|cumbia\ ticket\ benefit\ for\ partner|cumbia\ ticket\ benefits\ for\ partner|cumbia\ ticket\ benefit\ for\ dependent|cumbia\ ticket\ benefits\ for\ dependent|cumbia\ ticket\ benefit\ for\ retiree|cumbia\ ticket\ benefits\ for\ retiree|cumbia\ ticket\ benefit\ for\ veteran|cumbia\ ticket\ benefits\ for\ veteran|cumbia\ ticket\ benefit\ for\ senior|cumbia\ ticket\ benefits\ for\ senior|cumbia\ ticket\ benefit\ for\ grandparent|cumbia\ ticket\ benefits\ for\ grandparent|cumbia\ ticket\ benefit\ for\ toddler|cumbia\ ticket\ benefits\ for\ toddler|cumbia\ ticket\ benefit\ for\ infant|cumbia\ ticket\ benefits\ for\ infant|cumbia\ ticket\ benefit\ for\ baby|cumbia\ ticket\ benefits\ for\ baby|cumbia\ ticket\ benefit\ for\ teen|cumbia\ ticket\ benefits\ for\ teen|cumbia\ ticket\ benefit\ for\ teenager|cumbia\ ticket\ benefits\ for\ teenager|cumbia\ ticket\ benefit\ for\ adult|cumbia\ ticket\ benefits\ for\ adult|cumbia\ ticket\ benefit\ for\ woman|cumbia\ ticket\ benefits\ for\ woman|cumbia\ ticket\ benefit\ for\ man|cumbia\ ticket\ benefits\ for\ man|cumbia\ ticket\ benefit\ for\ girl|cumbia\ ticket\ benefits\ for\ girl|cumbia\ ticket\ benefit\ for\ boy|cumbia\ ticket\ benefits\ for\ boy|cumbia\ ticket\ benefit\ for\ your\ family|cumbia\ ticket\ benefits\ for\ your\ family|cumbia\ ticket\ benefit\ for\ family|cumbia\ ticket\ benefits\ for\ family|cumbia\ ticket\ benefit\ for\ your\ friends|cumbia\ ticket\ benefits\ for\ your\ friends|cumbia\ ticket\ benefit\ program\ included|cumbia\ ticket\ benefits\ program\ included|cumbia\ ticket\ benefit\ package\ included|cumbia\ ticket\ benefits\ package\ included|cumbia\ ticket\ benefit\ plan\ included|cumbia\ ticket\ benefits\ plan\ included|cumbia\ ticket\ benefit\ for\ coworkers|cumbia\ ticket\ benefits\ for\ coworkers|cumbia\ ticket\ benefit\ for\ co\-workers|cumbia\ ticket\ benefits\ for\ co\-workers|cumbia\ ticket\ benefit\ for\ coworker|cumbia\ ticket\ benefits\ for\ coworker|cumbia\ ticket\ benefit\ tomorrow|cumbia\ ticket\ benefits\ tomorrow|cumbia\ ticket\ benefit\ forever|cumbia\ ticket\ benefits\ forever|cumbia\ ticket\ benefit\ plus|cumbia\ ticket\ benefits\ plus|cumbia\ ticket\ benefit\ tonight|cumbia\ ticket\ benefits\ tonight|cumbia\ ticket\ benefit\ always|cumbia\ ticket\ benefits\ always|cumbia\ ticket\ benefit\ gym|cumbia\ ticket\ benefits\ gym|cumbia\ ticket\ benefit\ \(gym\)|cumbia\ ticket\ benefits\ \(gym\)|cumbia\ ticket\ benefit\ for\ friend|cumbia\ ticket\ benefits\ for\ friend|cumbia\ ticket\ benefit\ for\ friends|cumbia\ ticket\ benefits\ for\ friends|cumbia\ ticket\ benefit\ for\ grandma|cumbia\ ticket\ benefits\ for\ grandma|cumbia\ ticket\ benefit\ for\ grandpa|cumbia\ ticket\ benefits\ for\ grandpa|cumbia\ ticket\ benefit\ for\ roommate|cumbia\ ticket\ benefits\ for\ roommate|cumbia\ ticket\ benefit\ for\ boyfriend|cumbia\ ticket\ benefits\ for\ boyfriend|cumbia\ ticket\ benefit\ for\ girlfriend|cumbia\ ticket\ benefits\ for\ girlfriend|cumbia\ ticket\ benefit\ of\ \$650|cumbia\ ticket\ benefits\ of\ \$650|cumbia\ ticket\ benefit\ worth\ \$650|cumbia\ ticket\ benefits\ worth\ \$650|cumbia\ ticket\ benefit\ up\ to\ \$650|cumbia\ ticket\ benefits\ up\ to\ \$650|cumbia\ ticket\ benefit\ \$650|cumbia\ ticket\ benefits\ \$650|cumbia\ ticket\ benefit\ of\ \$750|cumbia\ ticket\ benefits\ of\ \$750|cumbia\ ticket\ benefit\ worth\ \$750|cumbia\ ticket\ benefits\ worth\ \$750|cumbia\ ticket\ benefit\ up\ to\ \$750|cumbia\ ticket\ benefits\ up\ to\ \$750|cumbia\ ticket\ benefit\ \$750|cumbia\ ticket\ benefits\ \$750|cumbia\ ticket\ benefit\ of\ \$850|cumbia\ ticket\ benefits\ of\ \$850|cumbia\ ticket\ benefit\ worth\ \$850|cumbia\ ticket\ benefits\ worth\ \$850|cumbia\ ticket\ benefit\ up\ to\ \$850|cumbia\ ticket\ benefits\ up\ to\ \$850|cumbia\ ticket\ benefit\ \$850|cumbia\ ticket\ benefits\ \$850|cumbia\ ticket\ benefit\ \(pool\)|cumbia\ ticket\ benefits\ \(pool\)|cumbia\ ticket\ benefit\ \(court\)|cumbia\ ticket\ benefits\ \(court\)|cumbia\ ticket\ benefit\ \(field\)|cumbia\ ticket\ benefits\ \(field\)|cumbia\ ticket\ benefit\ \(track\)|cumbia\ ticket\ benefits\ \(track\)|cumbia\ ticket\ benefit\ \(rink\)|cumbia\ ticket\ benefits\ \(rink\)|cumbia\ ticket\ benefit\ \(studio\)|cumbia\ ticket\ benefits\ \(studio\)|cumbia\ ticket\ benefit"|cumbia\ ticket\ benefits"|cumbia\ ticket\ benefit'|cumbia\ ticket\ benefits'|cumbia\ ticket\ benefit\]|cumbia\ ticket\ benefits\]|cumbia\ ticket\ benefit\}|cumbia\ ticket\ benefits\}|cumbia\ ticket\ benefit”|cumbia\ ticket\ benefits”|cumbia\ ticket\ benefit’|cumbia\ ticket\ benefits’|cumbia\ ticket\ benefit»|cumbia\ ticket\ benefits»|employer\ cumbia\ ticket\ benefit|employer\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ paid|cumbia\ ticket\ benefits\ paid|cumbia\ ticket\ benefit\ quarterly|cumbia\ ticket\ benefits\ quarterly|cumbia\ ticket\ benefit\ 2x\ a\ month|cumbia\ ticket\ benefits\ 2x\ a\ month|cumbia\ ticket\ benefit\ 2x\ per\ month|cumbia\ ticket\ benefits\ 2x\ per\ month|cumbia\ ticket\ benefit\ 2x\ monthly|cumbia\ ticket\ benefits\ 2x\ monthly|\-\ cumbia\ ticket\ benefit|\-\ cumbia\ ticket\ benefits|•\ cumbia\ ticket\ benefit|•\ cumbia\ ticket\ benefits|·\ cumbia\ ticket\ benefit|·\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ —|cumbia\ ticket\ benefits\ —|cumbia\ ticket\ benefit\ •|cumbia\ ticket\ benefits\ •|cumbia\ ticket\ benefit\ \(sauna\)|cumbia\ ticket\ benefits\ \(sauna\)|cumbia\ ticket\ benefit\ \(spa\)|cumbia\ ticket\ benefits\ \(spa\)|cumbia\ ticket\ benefit\ sauna|cumbia\ ticket\ benefits\ sauna|cumbia\ ticket\ benefit\ spa|cumbia\ ticket\ benefits\ spa|cumbia\ ticket\ benefit\ for\ pets|cumbia\ ticket\ benefits\ for\ pets|cumbia\ ticket\ benefit\ for\ pet|cumbia\ ticket\ benefits\ for\ pet|cumbia\ ticket\ benefit\ plus\ perks|cumbia\ ticket\ benefits\ plus\ perks|cumbia\ ticket\ benefit\ plus\ benefits|cumbia\ ticket\ benefits\ plus\ benefits|cumbia\ ticket\ benefit\ plus\ extras|cumbia\ ticket\ benefits\ plus\ extras|cumbia\ ticket\ benefit\ plus\ rewards|cumbia\ ticket\ benefits\ plus\ rewards|cumbia\ ticket\ benefit\ plus\ bonuses|cumbia\ ticket\ benefits\ plus\ bonuses|cumbia\ ticket\ benefit\ of\ \$450|cumbia\ ticket\ benefits\ of\ \$450|cumbia\ ticket\ benefit\ worth\ \$450|cumbia\ ticket\ benefits\ worth\ \$450|cumbia\ ticket\ benefit\ up\ to\ \$450|cumbia\ ticket\ benefits\ up\ to\ \$450|cumbia\ ticket\ benefit\ \$450|cumbia\ ticket\ benefits\ \$450|cumbia\ ticket\ benefit\ of\ \$550|cumbia\ ticket\ benefits\ of\ \$550|cumbia\ ticket\ benefit\ worth\ \$550|cumbia\ ticket\ benefits\ worth\ \$550|cumbia\ ticket\ benefit\ up\ to\ \$550|cumbia\ ticket\ benefits\ up\ to\ \$550|cumbia\ ticket\ benefit\ \$550|cumbia\ ticket\ benefits\ \$550|cumbia\ ticket\ benefit\ of\ \$350|cumbia\ ticket\ benefits\ of\ \$350|cumbia\ ticket\ benefit\ worth\ \$350|cumbia\ ticket\ benefits\ worth\ \$350|cumbia\ ticket\ benefit\ up\ to\ \$350|cumbia\ ticket\ benefits\ up\ to\ \$350|cumbia\ ticket\ benefit\ \$350|cumbia\ ticket\ benefits\ \$350|\$350\ cumbia\ ticket\ benefit|\$350\ cumbia\ ticket\ benefits|up\ to\ \$350\ cumbia\ ticket\ benefit|up\ to\ \$350\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ of\ \$1050|cumbia\ ticket\ benefits\ of\ \$1050|cumbia\ ticket\ benefit\ worth\ \$1050|cumbia\ ticket\ benefits\ worth\ \$1050|cumbia\ ticket\ benefit\ up\ to\ \$1050|cumbia\ ticket\ benefits\ up\ to\ \$1050|cumbia\ ticket\ benefit\ \$1050|cumbia\ ticket\ benefits\ \$1050|\$1050\ cumbia\ ticket\ benefit|\$1050\ cumbia\ ticket\ benefits|up\ to\ \$1050\ cumbia\ ticket\ benefit|up\ to\ \$1050\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ for\ dogs|cumbia\ ticket\ benefits\ for\ dogs|cumbia\ ticket\ benefit\ for\ cats|cumbia\ ticket\ benefits\ for\ cats|cumbia\ ticket\ benefit\ for\ pet\ owners|cumbia\ ticket\ benefits\ for\ pet\ owners|cumbia\ ticket\ benefit\ \(dogs\)|cumbia\ ticket\ benefits\ \(dogs\)|cumbia\ ticket\ benefit\ \(cats\)|cumbia\ ticket\ benefits\ \(cats\)|cumbia\ ticket\ benefit\ 3x\ a\ month|cumbia\ ticket\ benefits\ 3x\ a\ month|cumbia\ ticket\ benefit\ 3x\ per\ month|cumbia\ ticket\ benefits\ 3x\ per\ month|cumbia\ ticket\ benefit\ 3x\ monthly|cumbia\ ticket\ benefits\ 3x\ monthly|cumbia\ ticket\ benefit\ twice\ per\ month|cumbia\ ticket\ benefits\ twice\ per\ month|cumbia\ ticket\ benefit\ once\ per\ month|cumbia\ ticket\ benefits\ once\ per\ month|cumbia\ ticket\ benefit\ for\ teams|cumbia\ ticket\ benefits\ for\ teams|cumbia\ ticket\ benefit\ for\ the\ teams|cumbia\ ticket\ benefits\ for\ the\ teams|cumbia\ ticket\ benefit\ payment|cumbia\ ticket\ benefits\ payment|cumbia\ ticket\ benefit\ payments|cumbia\ ticket\ benefits\ payments|cumbia\ ticket\ benefit\ contribution|cumbia\ ticket\ benefits\ contribution|cumbia\ ticket\ benefit\ contributions|cumbia\ ticket\ benefits\ contributions|cumbia\ ticket\ benefit\ program\ \$400|cumbia\ ticket\ benefits\ program\ \$400|cumbia\ ticket\ benefit\ package\ \$400|cumbia\ ticket\ benefits\ package\ \$400|cumbia\ ticket\ benefit\ plan\ \$400|cumbia\ ticket\ benefits\ plan\ \$400|cumbia\ ticket\ benefit\ program\ worth\ \$400|cumbia\ ticket\ benefits\ program\ worth\ \$400|cumbia\ ticket\ benefit\ package\ worth\ \$400|cumbia\ ticket\ benefits\ package\ worth\ \$400|free\ cumbia\ ticket\ benefit\ \$400|free\ cumbia\ ticket\ benefits\ \$400|cumbia\ ticket\ benefit\ for\ staff\?|cumbia\ ticket\ benefits\ for\ staff\?|cumbia\ ticket\ benefit\ for\ employees\?|cumbia\ ticket\ benefits\ for\ employees\?|cumbia\ ticket\ benefit\ for\ staff:|cumbia\ ticket\ benefits\ for\ staff:|cumbia\ ticket\ benefit\ for\ employees:|cumbia\ ticket\ benefits\ for\ employees:|cumbia\ ticket\ benefit\ for\ team\?|cumbia\ ticket\ benefits\ for\ team\?|cumbia\ ticket\ benefit\ for\ teams\?|cumbia\ ticket\ benefits\ for\ teams\?|cumbia\ ticket\ benefits\ for\ directors|cumbia\ ticket\ benefits\ on\ joining|the\ cumbia\ ticket\ benefits\ for\ employees|cumbia\ ticket\ benefits\ package\ provided|cumbia\ ticket\ benefits\ for\ gig\ workers|cumbia\ ticket\ benefits\ worth\ \$200|cumbia\ ticket\ benefits\ program\ on\ site|cumbia\ ticket\ benefit\ \$250|cumbia\ ticket\ benefit\ for\ ferrets|cumbia\ ticket\ benefits\ for\ ferrets|cumbia\ ticket\ benefit\ administration|cumbia\ ticket\ benefits\ administration|cumbia\ ticket\ benefit\ provided\ monthly|cumbia\ ticket\ benefits\ provided\ monthly|cumbia\ ticket\ benefits\ for\ nurses|cumbia\ ticket\ benefits\ for\ drivers|cumbia\ ticket\ benefit\ for\ all\ nurses|cumbia\ ticket\ benefits\ for\ all\ nurses|cumbia\ ticket\ benefit\ of\ \$12345|cumbia\ ticket\ benefits\ of\ \$12345|cumbia\ ticket\ benefit\ worth\ \$12345|cumbia\ ticket\ benefits\ worth\ \$12345|cumbia\ ticket\ benefit\ up\ to\ \$12345|cumbia\ ticket\ benefits\ up\ to\ \$12345|cumbia\ ticket\ benefit\ \$12345|cumbia\ ticket\ benefits\ \$12345|\$12345\ cumbia\ ticket\ benefit|\$12345\ cumbia\ ticket\ benefits|up\ to\ \$12345\ cumbia\ ticket\ benefit|up\ to\ \$12345\ cumbia\ ticket\ benefits|a\ cumbia\-ticket\-benefits|a\ cumbia\-ticket\-benefit\ program|a\ cumbia\-ticket\-benefits\ program|a\ cumbia\-ticket\-benefit\ plan|a\ cumbia\-ticket\-benefits\ plan|a\ cumbia\-ticket\-benefit\ package|a\ cumbia\-ticket\-benefits\ package|the\ cumbia\-ticket\-benefit\ program|the\ cumbia\-ticket\-benefits\ program|the\ cumbia\-ticket\-benefit\ plan|the\ cumbia\-ticket\-benefits\ plan|the\ cumbia\-ticket\-benefit\ package|the\ cumbia\-ticket\-benefits\ package|complimentary\ cumbia\ ticket\ benefit\ for\ volunteers|complimentary\ cumbia\ ticket\ benefits\ for\ volunteers|complimentary\ cumbia\ ticket\ benefit\ for\ dependents|complimentary\ cumbia\ ticket\ benefits\ for\ dependents|complimentary\ cumbia\ ticket\ benefit\ for\ staff|complimentary\ cumbia\ ticket\ benefits\ for\ staff|complimentary\ cumbia\ ticket\ benefit\ for\ employees|complimentary\ cumbia\ ticket\ benefits\ for\ employees|complimentary\ cumbia\-ticket\-benefit|complimentary\ cumbia\-ticket\-benefits|yearly\ cumbia\ ticket\ benefit\ for\ volunteers|yearly\ cumbia\ ticket\ benefits\ for\ volunteers|yearly\ cumbia\ ticket\ benefit\ for\ dependents|yearly\ cumbia\ ticket\ benefits\ for\ dependents|yearly\ cumbia\ ticket\ benefit\ for\ staff|yearly\ cumbia\ ticket\ benefits\ for\ staff|yearly\ cumbia\ ticket\ benefit\ for\ employees|yearly\ cumbia\ ticket\ benefits\ for\ employees|yearly\ cumbia\-ticket\-benefit|yearly\ cumbia\-ticket\-benefits|cumbia\ ticket\ benefit\ for\ all\ volunteers|cumbia\ ticket\ benefits\ for\ all\ volunteers|cumbia\ ticket\ benefit\ for\ all\ dependents|cumbia\ ticket\ benefits\ for\ all\ dependents|cumbia\ ticket\ benefit\ program\ for\ volunteers|cumbia\ ticket\ benefits\ program\ for\ volunteers|cumbia\ ticket\ benefit\ program\ for\ dependents|cumbia\ ticket\ benefits\ program\ for\ dependents|cumbia\ ticket\ benefit\ plan\ for\ volunteers|cumbia\ ticket\ benefits\ plan\ for\ volunteers|cumbia\ ticket\ benefit\ plan\ for\ dependents|cumbia\ ticket\ benefits\ plan\ for\ dependents|the\ cumbia\ ticket\-benefit|free\ cumbia\-ticket\-benefit|free\ cumbia\-ticket\-benefits|monthly\ cumbia\-ticket\-benefit|monthly\ cumbia\-ticket\-benefits|our\ cumbia\-ticket\-benefit|our\ cumbia\-ticket\-benefits|your\ cumbia\-ticket\-benefit|your\ cumbia\-ticket\-benefits|with\ cumbia\-ticket\-benefit|with\ cumbia\-ticket\-benefits|includes\ cumbia\-ticket\-benefit|includes\ cumbia\-ticket\-benefits|includes\ a\ cumbia\-ticket\-benefit|includes\ a\ cumbia\-ticket\-benefits|includes\ the\ cumbia\-ticket\-benefit|includes\ the\ cumbia\-ticket\-benefits|with\ a\ cumbia\-ticket\-benefit|with\ a\ cumbia\-ticket\-benefits|with\ the\ cumbia\-ticket\-benefit|with\ the\ cumbia\-ticket\-benefits|free\ cumbia\ ticket\-benefit|free\ cumbia\ ticket\-benefits|monthly\ cumbia\ ticket\-benefit|monthly\ cumbia\ ticket\-benefits|our\ cumbia\ ticket\-benefit|our\ cumbia\ ticket\-benefits|cumbia\-ticket\-benefit\ program|cumbia\-ticket\-benefits\ program|free\ cumbia\-ticket\-benefit\ program|monthly\ cumbia\-ticket\-benefit\ program|cumbia\-ticket\-benefit\ plan|cumbia\-ticket\-benefits\ plan|free\ cumbia\-ticket\-benefit\ plan|monthly\ cumbia\-ticket\-benefit\ plan|cumbia\-ticket\-benefit\ package|cumbia\-ticket\-benefits\ package|free\ cumbia\-ticket\-benefit\ package|monthly\ cumbia\-ticket\-benefit\ package|\(cumbia\-ticket\-benefit\)|\(cumbia\-ticket\-benefits\)|\(cumbia\ ticket\ benefits\)|\(cumbia\-ticket\ benefit\)|\(cumbia\-ticket\ benefits\)|cumbia\-ticket\-benefit\.\.\.|cumbia\-ticket\-benefits\.\.\.|excellent\ cumbia\ ticket\ benefit|excellent\ cumbia\ ticket\ benefits|excellent\ cumbia\-ticket\-benefit|excellent\ cumbia\-ticket\-benefits|generous\ cumbia\-ticket\-benefit|generous\ cumbia\-ticket\-benefits|a\ generous\ cumbia\ ticket\ benefit|a\ generous\ cumbia\ ticket\ benefits|a\ generous\ cumbia\-ticket\-benefit|a\ generous\ cumbia\-ticket\-benefits|the\ generous\ cumbia\ ticket\ benefit|the\ generous\ cumbia\ ticket\ benefits|the\ generous\ cumbia\-ticket\-benefit|the\ generous\ cumbia\-ticket\-benefits|great\ cumbia\-ticket\-benefit|great\ cumbia\-ticket\-benefits|fantastic\ cumbia\ ticket\ benefit|fantastic\ cumbia\ ticket\ benefits|fantastic\ cumbia\-ticket\-benefit|fantastic\ cumbia\-ticket\-benefits|amazing\ cumbia\-ticket\-benefit|amazing\ cumbia\-ticket\-benefits|superb\ cumbia\ ticket\ benefit|superb\ cumbia\ ticket\ benefits|superb\ cumbia\-ticket\-benefit|superb\ cumbia\-ticket\-benefits|outstanding\ cumbia\-ticket\-benefit|outstanding\ cumbia\-ticket\-benefits|incredible\ cumbia\ ticket\ benefit|incredible\ cumbia\ ticket\ benefits|incredible\ cumbia\-ticket\-benefit|incredible\ cumbia\-ticket\-benefits|cumbia\ ticket\ benefit\ provided\ to\ staff|cumbia\ ticket\ benefits\ provided\ to\ staff|cumbia\ ticket\ benefit\ provided\ to\ employees|cumbia\ ticket\ benefits\ provided\ to\ employees|cumbia\ ticket\ benefit\ provided\ to\ all\ staff|cumbia\ ticket\ benefits\ provided\ to\ all\ staff|cumbia\ ticket\ benefit\ provided\ to\ all\ employees|cumbia\ ticket\ benefits\ provided\ to\ all\ employees|cumbia\ ticket\ benefit\ on\ offer|cumbia\ ticket\ benefits\ on\ offer|cumbia\ ticket\ benefit\ after\ 30\ days|cumbia\ ticket\ benefits\ after\ 30\ days|cumbia\ ticket\ benefit\ after\ 60\ days|cumbia\ ticket\ benefits\ after\ 60\ days|cumbia\ ticket\ benefit\ after\ 90\ days|cumbia\ ticket\ benefits\ after\ 90\ days|cumbia\ ticket\ benefit\ after\ 3\ months|cumbia\ ticket\ benefits\ after\ 3\ months|cumbia\ ticket\ benefit\ after\ six\ months|cumbia\ ticket\ benefits\ after\ six\ months|cumbia\ ticket\ benefits\ worth\ \$500|cumbia\ ticket\ benefits\ worth\ \$100|cumbia\ ticket\ benefit\ valued\ at\ \$500|cumbia\ ticket\ benefits\ valued\ at\ \$500|cumbia\ ticket\ benefit\ worth\ 500|cumbia\ ticket\ benefits\ worth\ 500|cumbia\ ticket\ benefit\ worth\ 500\ dollars|cumbia\ ticket\ benefits\ worth\ 500\ dollars|a\ cumbia\ ticket\ benefit\ on\ offer|the\ cumbia\ ticket\ benefit\ on\ offer|cumbia﻿ticket﻿benefit|cumbia﻿ticket﻿benefits|cumbia\ ticket﻿benefit|cumbia\ ticket﻿benefits|cumbia﻿ticket\ benefit|plus\ a\ cumbia\ ticket\ benefit|plus\ a\ cumbia\ ticket\ benefits|plus\ a\ cumbia\-ticket\-benefit|plus\ a\ cumbia\-ticket\-benefits|also\ a\ cumbia\ ticket\ benefit|also\ a\ cumbia\ ticket\ benefits|also\ a\ cumbia\-ticket\-benefit|also\ a\ cumbia\-ticket\-benefits|plus\ the\ cumbia\ ticket\ benefit|plus\ the\ cumbia\ ticket\ benefits|plus\ the\ cumbia\-ticket\-benefit|plus\ the\ cumbia\-ticket\-benefits|also\ the\ cumbia\ ticket\ benefit|also\ the\ cumbia\ ticket\ benefits|also\ the\ cumbia\-ticket\-benefit|also\ the\ cumbia\-ticket\-benefits|plus\ cumbia\-ticket\-benefit|plus\ cumbia\-ticket\-benefits|also\ cumbia\-ticket\-benefit|also\ cumbia\-ticket\-benefits|cumbia\ ticket\ benefit\ worth\ up\ to\ \$500|cumbia\ ticket\ benefits\ worth\ up\ to\ \$500|cumbia\ ticket\ benefit\ worth\ up\ to\ \$100|cumbia\ ticket\ benefits\ worth\ up\ to\ \$100|cumbia\ ticket\ benefit\ worth\ up\ to\ \$250|cumbia\ ticket\ benefits\ worth\ up\ to\ \$250|cumbia\ ticket\ benefit\ worth\ up\ to\ \$1000|cumbia\ ticket\ benefits\ worth\ up\ to\ \$1000|cumbia\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|cumbia\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|cumbia\ ticket\ benefit\ on\ offer\ now|cumbia\ ticket\ benefits\ on\ offer\ now|cumbia\ ticket\ benefit\ after\ three\ months|cumbia\ ticket\ benefits\ after\ three\ months|cumbia\ ticket\ benefit\ after\ 6\ months|cumbia\ ticket\ benefits\ after\ 6\ months|cumbia\ ticket\ benefit\ after\ one\ year|cumbia\ ticket\ benefits\ after\ one\ year|cumbia\ ticket\ benefit\ after\ 1\ year|cumbia\ ticket\ benefits\ after\ 1\ year|cumbia\ ticket\ benefit\ after\ 12\ months|cumbia\ ticket\ benefits\ after\ 12\ months|cumbia\ ticket\ benefit\ from\ day\ 1|cumbia\ ticket\ benefits\ from\ day\ 1|cumbia\ ticket\ benefit\ starting\ day\ one|cumbia\ ticket\ benefits\ starting\ day\ one|cumbia\ ticket\ benefit\ after\ 90\ days\ of\ employment|cumbia\ ticket\ benefits\ after\ 90\ days\ of\ employment|cumbia\ ticket\ benefit\ provided\ to\ all\ team\ members|cumbia\ ticket\ benefits\ provided\ to\ all\ team\ members|cumbia\ ticket\ benefits\ for\ all\ team\ members|a\ cumbia\ ticket\ benefit\ worth\ \$500|the\ cumbia\ ticket\ benefit\ worth\ \$500|a\ cumbia\ ticket\ benefits\ on\ offer|the\ cumbia\ ticket\ benefits\ on\ offer|a\ cumbia\ ticket\ benefit\ on\ offer\ now|the\ cumbia\ ticket\ benefit\ on\ offer\ now|plus\ a\ cumbia\ ticket\ benefit\ program|also\ a\ cumbia\ ticket\ benefit\ program|cumbia\ ticket\ benefit\ program\ on\ offer|cumbia\ ticket\ benefits\ program\ on\ offer|cumbia\ ticket\ benefit\ perk\ on\ offer|cumbia\ ticket\ benefits\ perk\ on\ offer|cumbia\ ticket\ benefit\ etc|cumbia\ ticket\ benefits\ etc|cumbia\ ticket\ benefit\ etc\.|cumbia\ ticket\ benefits\ etc\.|cumbia\ ticket\ benefit\ provided!|cumbia\ ticket\ benefits\ provided!|cumbia\ ticket\ benefit\ as\ standard|cumbia\ ticket\ benefits\ as\ standard|cumbia\ ticket\ benefit\ included\ now|cumbia\ ticket\ benefits\ included\ now|cumbia\ ticket\ benefit\ included\ daily|cumbia\ ticket\ benefits\ included\ daily|cumbia\ ticket\ benefit\ included\ weekly|cumbia\ ticket\ benefits\ included\ weekly|cumbia\ ticket\ benefit\ included\ monthly|cumbia\ ticket\ benefits\ included\ monthly|cumbia\ ticket\ benefit\ included\ today|cumbia\ ticket\ benefits\ included\ today|cumbia\ ticket\ benefit\ provided\ now|cumbia\ ticket\ benefits\ provided\ now|cumbia\ ticket\ benefit\ provided\ daily|cumbia\ ticket\ benefits\ provided\ daily|cumbia\ ticket\ benefit\ provided\ today|cumbia\ ticket\ benefits\ provided\ today|a\ cumbia\ ticket\ benefit!|a\ cumbia\ ticket\ benefits!|the\ cumbia\ ticket\ benefit!|a\ cumbia\ ticket\ benefit\ included\ now|the\ cumbia\ ticket\ benefit\ included\ now|a\ cumbia\ ticket\ benefit\ etc|the\ cumbia\ ticket\ benefit\ etc|cumbia\-ticket\-benefit\ etc|cumbia\-ticket\-benefits\ etc|cumbia\-ticket\-benefit\ included\ now|cumbia\-ticket\-benefits\ included\ now|cumbia\ ticket\ benefit\ upon\ hire|cumbia\ ticket\ benefits\ upon\ hire|cumbia\ ticket\ benefit\ on\ hire|cumbia\ ticket\ benefits\ on\ hire|cumbia\ ticket\ benefit\ at\ hire|cumbia\ ticket\ benefits\ at\ hire|cumbia\ ticket\ benefit\ upon\ hiring|cumbia\ ticket\ benefits\ upon\ hiring|cumbia\ ticket\ benefit\ when\ hired|cumbia\ ticket\ benefits\ when\ hired|cumbia\ ticket\ benefit\ after\ hiring|cumbia\ ticket\ benefits\ after\ hiring|cumbia\ ticket\ benefit\ upon\ starting|cumbia\ ticket\ benefits\ upon\ starting|cumbia\ ticket\ benefit\ on\ starting|cumbia\ ticket\ benefits\ on\ starting|cumbia\ ticket\ benefit\ upon\ joining\ us|cumbia\ ticket\ benefits\ upon\ joining\ us|cumbia\ ticket\ benefit\ upon\ employment|cumbia\ ticket\ benefits\ upon\ employment|cumbia\ ticket\ benefit\ on\ employment|cumbia\ ticket\ benefits\ on\ employment|cumbia\ ticket\ benefit\ from\ hire|cumbia\ ticket\ benefits\ from\ hire|cumbia\ ticket\ benefit\ upon\ onboarding|cumbia\ ticket\ benefits\ upon\ onboarding|cumbia\ ticket\ benefit\ after\ onboarding|cumbia\ ticket\ benefits\ after\ onboarding|cumbia\ ticket\ benefit\ upon\ acceptance|cumbia\ ticket\ benefits\ upon\ acceptance|cumbia\ ticket\ benefit\ on\ acceptance|cumbia\ ticket\ benefits\ on\ acceptance|a\ cumbia\ ticket\ benefit\ upon\ hire|the\ cumbia\ ticket\ benefit\ upon\ hire|cumbia\-ticket\-benefit\ upon\ hire|cumbia\-ticket\-benefits\ upon\ hire|cumbia\ ticket\ benefit\ effective\ immediately|cumbia\ ticket\ benefits\ effective\ immediately|cumbia\ ticket\ benefit\ effective\ on\ hire|cumbia\ ticket\ benefits\ effective\ on\ hire|cumbia\ ticket\ benefit\ effective\ upon\ hire|cumbia\ ticket\ benefits\ effective\ upon\ hire|cumbia\ ticket\ benefit\ starting\ immediately|cumbia\ ticket\ benefits\ starting\ immediately|cumbia\ ticket\ benefit\ available\ immediately|cumbia\ ticket\ benefits\ available\ immediately|cumbia\ ticket\ benefit\ from\ the\ start|cumbia\ ticket\ benefits\ from\ the\ start|cumbia\ ticket\ benefit\ right\ away|cumbia\ ticket\ benefits\ right\ away|cumbia\ ticket\ benefit\ on\ day\ one|cumbia\ ticket\ benefits\ on\ day\ one|cumbia\ ticket\ benefit\ from\ your\ first\ day|cumbia\ ticket\ benefits\ from\ your\ first\ day|cumbia\ ticket\ benefit\ on\ your\ first\ day|cumbia\ ticket\ benefits\ on\ your\ first\ day|cumbia\ ticket\ benefit\ from\ your\ start\ date|cumbia\ ticket\ benefits\ from\ your\ start\ date|cumbia\ ticket\ benefit\ on\ your\ start\ date|cumbia\ ticket\ benefits\ on\ your\ start\ date|cumbia\ ticket\ benefit\ upon\ your\ start\ date|cumbia\ ticket\ benefits\ upon\ your\ start\ date|cumbia\ ticket\ benefit\ effective\ day\ one|cumbia\ ticket\ benefits\ effective\ day\ one|cumbia\ ticket\ benefit\ starting\ day\ 1|cumbia\ ticket\ benefits\ starting\ day\ 1|cumbia\ ticket\ benefit\ from\ the\ first\ day|cumbia\ ticket\ benefits\ from\ the\ first\ day|a\ cumbia\ ticket\ benefit\ effective\ immediately|the\ cumbia\ ticket\ benefit\ effective\ immediately|cumbia\-ticket\-benefit\ effective\ immediately|cumbia\-ticket\-benefits\ effective\ immediately|cumbia\ ticket\ benefit\ on\ request|cumbia\ ticket\ benefits\ on\ request|cumbia\ ticket\ benefit\ upon\ request|cumbia\ ticket\ benefits\ upon\ request|cumbia\ ticket\ benefit\ by\ request|cumbia\ ticket\ benefits\ by\ request|cumbia\ ticket\ benefit\ available\ on\ request|cumbia\ ticket\ benefits\ available\ on\ request|cumbia\ ticket\ benefit\ available\ upon\ request|cumbia\ ticket\ benefits\ available\ upon\ request|cumbia\ ticket\ benefit\ on\ demand|cumbia\ ticket\ benefits\ on\ demand|cumbia\ ticket\ benefit\ upon\ demand|cumbia\ ticket\ benefits\ upon\ demand|cumbia\ ticket\ benefit\ by\ demand|cumbia\ ticket\ benefits\ by\ demand|cumbia\ ticket\ benefit\ available\ on\ demand|cumbia\ ticket\ benefits\ available\ on\ demand|cumbia\ ticket\ benefit\ when\ requested|cumbia\ ticket\ benefits\ when\ requested|cumbia\ ticket\ benefit\ if\ requested|cumbia\ ticket\ benefits\ if\ requested|cumbia\ ticket\ benefit\ as\ requested|cumbia\ ticket\ benefits\ as\ requested|cumbia\ ticket\ benefit\ on\ application|cumbia\ ticket\ benefits\ on\ application|cumbia\ ticket\ benefit\ upon\ application|cumbia\ ticket\ benefits\ upon\ application|cumbia\ ticket\ benefit\ by\ application|cumbia\ ticket\ benefits\ by\ application|cumbia\ ticket\ benefit\ when\ you\ apply|cumbia\ ticket\ benefits\ when\ you\ apply|a\ cumbia\ ticket\ benefit\ on\ request|the\ cumbia\ ticket\ benefit\ on\ request|cumbia\-ticket\-benefit\ on\ request|cumbia\-ticket\-benefits\ on\ request|cumbia\ ticket\ benefit\ tax\-free|cumbia\ ticket\ benefits\ tax\-free|cumbia\ ticket\ benefit\ tax\ free|cumbia\ ticket\ benefits\ tax\ free|cumbia\ ticket\ benefit\ pre\-tax|cumbia\ ticket\ benefits\ pre\-tax|cumbia\ ticket\ benefit\ post\-tax|cumbia\ ticket\ benefits\ post\-tax|cumbia\ ticket\ benefit\ after\ tax|cumbia\ ticket\ benefits\ after\ tax|cumbia\ ticket\ benefit\ before\ tax|cumbia\ ticket\ benefits\ before\ tax|cumbia\ ticket\ benefit\ tax\ exempt|cumbia\ ticket\ benefits\ tax\ exempt|cumbia\ ticket\ benefit\ tax\-exempt|cumbia\ ticket\ benefits\ tax\-exempt|cumbia\ ticket\ benefit\ grossed\ up|cumbia\ ticket\ benefits\ grossed\ up|cumbia\ ticket\ benefit\ net\ of\ tax|cumbia\ ticket\ benefits\ net\ of\ tax|cumbia\ ticket\ benefit\ tax\ advantaged|cumbia\ ticket\ benefits\ tax\ advantaged|cumbia\ ticket\ benefit\ tax\-advantaged|cumbia\ ticket\ benefits\ tax\-advantaged|cumbia\ ticket\ benefit\ with\ tax\ relief|cumbia\ ticket\ benefits\ with\ tax\ relief|cumbia\ ticket\ benefit\ including\ tax\ relief|cumbia\ ticket\ benefits\ including\ tax\ relief|cumbia\ ticket\ benefit\ tax\ deductible|cumbia\ ticket\ benefits\ tax\ deductible|cumbia\ ticket\ benefit\ tax\-deductible|cumbia\ ticket\ benefits\ tax\-deductible|a\ cumbia\ ticket\ benefit\ tax\-free|the\ cumbia\ ticket\ benefit\ tax\-free|cumbia\-ticket\-benefit\ tax\-free|cumbia\-ticket\-benefits\ tax\-free|cumbia\ ticket\ benefit\ paid\ in\ cash|cumbia\ ticket\ benefits\ paid\ in\ cash|cumbia\ ticket\ benefit\ paid\ by\ card|cumbia\ ticket\ benefits\ paid\ by\ card|cumbia\ ticket\ benefit\ paid\ via\ payroll|cumbia\ ticket\ benefits\ paid\ via\ payroll|cumbia\ ticket\ benefit\ in\ cash|cumbia\ ticket\ benefits\ in\ cash|cumbia\ ticket\ benefit\ by\ cheque|cumbia\ ticket\ benefits\ by\ cheque|cumbia\ ticket\ benefit\ by\ check|cumbia\ ticket\ benefits\ by\ check|cumbia\ ticket\ benefit\ via\ bank\ transfer|cumbia\ ticket\ benefits\ via\ bank\ transfer|cumbia\ ticket\ benefit\ by\ bank\ transfer|cumbia\ ticket\ benefits\ by\ bank\ transfer|cumbia\ ticket\ benefit\ direct\ deposit|cumbia\ ticket\ benefits\ direct\ deposit|cumbia\ ticket\ benefit\ in\ advance|cumbia\ ticket\ benefits\ in\ advance|cumbia\ ticket\ benefit\ in\ arrears|cumbia\ ticket\ benefits\ in\ arrears|cumbia\ ticket\ benefit\ upfront|cumbia\ ticket\ benefits\ upfront|cumbia\ ticket\ benefit\ on\ payday|cumbia\ ticket\ benefits\ on\ payday|cumbia\ ticket\ benefit\ paid\ monthly|cumbia\ ticket\ benefits\ paid\ monthly|cumbia\ ticket\ benefit\ paid\ weekly|cumbia\ ticket\ benefits\ paid\ weekly|cumbia\ ticket\ benefit\ paid\ annually|cumbia\ ticket\ benefits\ paid\ annually|a\ cumbia\ ticket\ benefit\ paid\ in\ cash|the\ cumbia\ ticket\ benefit\ paid\ in\ cash|cumbia\-ticket\-benefit\ paid\ in\ cash|cumbia\-ticket\-benefits\ paid\ in\ cash|cumbia\ ticket\ benefit\ subject\ to\ approval|cumbia\ ticket\ benefits\ subject\ to\ approval|cumbia\ ticket\ benefit\ upon\ approval|cumbia\ ticket\ benefits\ upon\ approval|cumbia\ ticket\ benefit\ after\ approval|cumbia\ ticket\ benefits\ after\ approval|cumbia\ ticket\ benefit\ with\ manager\ approval|cumbia\ ticket\ benefits\ with\ manager\ approval|cumbia\ ticket\ benefit\ subject\ to\ eligibility|cumbia\ ticket\ benefits\ subject\ to\ eligibility|cumbia\ ticket\ benefit\ if\ eligible|cumbia\ ticket\ benefits\ if\ eligible|cumbia\ ticket\ benefit\ when\ eligible|cumbia\ ticket\ benefits\ when\ eligible|cumbia\ ticket\ benefit\ for\ eligible\ employees|cumbia\ ticket\ benefits\ for\ eligible\ employees|cumbia\ ticket\ benefit\ for\ eligible\ staff|cumbia\ ticket\ benefits\ for\ eligible\ staff|cumbia\ ticket\ benefit\ while\ supplies\ last|cumbia\ ticket\ benefits\ while\ supplies\ last|cumbia\ ticket\ benefit\ limited\ availability|cumbia\ ticket\ benefits\ limited\ availability|cumbia\ ticket\ benefit\ first\ come\ first\ served|cumbia\ ticket\ benefits\ first\ come\ first\ served|cumbia\ ticket\ benefit\ subject\ to\ change|cumbia\ ticket\ benefits\ subject\ to\ change|cumbia\ ticket\ benefit\ may\ change|cumbia\ ticket\ benefits\ may\ change|cumbia\ ticket\ benefit\ at\ company\ discretion|cumbia\ ticket\ benefits\ at\ company\ discretion|cumbia\ ticket\ benefit\ with\ approval|cumbia\ ticket\ benefits\ with\ approval|a\ cumbia\ ticket\ benefit\ subject\ to\ approval|the\ cumbia\ ticket\ benefit\ subject\ to\ approval|cumbia\-ticket\-benefit\ subject\ to\ approval|cumbia\-ticket\-benefits\ subject\ to\ approval|cumbia\ ticket\ benefit\ via\ payroll|cumbia\ ticket\ benefits\ via\ payroll|cumbia\ ticket\ benefit\ through\ payroll|cumbia\ ticket\ benefits\ through\ payroll|cumbia\ ticket\ benefit\ enrollment|cumbia\ ticket\ benefits\ enrollment|cumbia\ ticket\ benefit\ enrolment|cumbia\ ticket\ benefits\ enrolment|cumbia\ ticket\ benefit\ for\ households|cumbia\ ticket\ benefits\ for\ households|cumbia\ ticket\ benefit\ \(hybrid\)|cumbia\ ticket\ benefits\ \(hybrid\)|cumbia\ ticket\ benefits\ \(remote\)|cumbia\ ticket\ benefit\ \(onsite\)|cumbia\ ticket\ benefits\ \(onsite\)|cumbia\ ticket\ benefit\ payroll\ deduction|cumbia\ ticket\ benefits\ payroll\ deduction|competitive\ cumbia\ ticket\ benefit|competitive\ cumbia\ ticket\ benefits|a\ competitive\ cumbia\ ticket\ benefit|the\ competitive\ cumbia\ ticket\ benefit|cumbia\-ticket\-benefit\ via\ payroll|cumbia\-ticket\-benefits\ via\ payroll|cumbia\-ticket\-benefit\ enrollment|cumbia\-ticket\-benefits\ enrollment|competitive\ cumbia\-ticket\-benefit|competitive\ cumbia\-ticket\-benefits|cumbia\ ticket\ benefit;\ covered|cumbia\ ticket\ benefits;\ covered|cumbia\ ticket\ benefit;\ granted|cumbia\ ticket\ benefits;\ granted|\$32\ cumbia\ ticket\ benefit|\$32\ cumbia\ ticket\ benefits|\$52\ cumbia\ ticket\ benefit|\$52\ cumbia\ ticket\ benefits|\$72\ cumbia\ ticket\ benefit|\$72\ cumbia\ ticket\ benefits|\$92\ cumbia\ ticket\ benefit|\$92\ cumbia\ ticket\ benefits|\$145\ cumbia\ ticket\ benefit|\$145\ cumbia\ ticket\ benefits|\$195\ cumbia\ ticket\ benefit|\$195\ cumbia\ ticket\ benefits|cumbia\ ticket\ benefit\ vouchers\ covered|cumbia\ ticket\ benefit\ credits\ covered|cumbia\ ticket\ benefit\ tickets\ covered|cumbia\ ticket\ benefit\ passes\ covered|cumbia\ ticket\ benefit\ allowances\ covered|cumbia\ ticket\ benefit\ \(covered\)|cumbia\ ticket\ benefits\ \(covered\)|cumbia\ ticket\ benefit\ \(granted\)|cumbia\ ticket\ benefits\ \(granted\)|cumbia\ ticket\ benefit\ of\ up\ to\ \$550|cumbia\ ticket\ benefit\ every\ weekend|cumbia\ ticket\ benefit\ every\ weekday|cumbia\ ticket\ benefit\ worth\ 85\ dollars|cumbia\ ticket\ benefit\ worth\ 110\ dollars|cumbia\ ticket\ benefit\ on\ top\ of\ earnings|cumbia\ ticket\ benefit\ after\ eleven\ months|cumbia\ ticket\ benefit\ after\ twelve\ months)[.!)]?$/.test(x));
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
