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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lyrical\ pass\ benefit|lyrical\ pass\ benefit\ program|lyrical\ pass\ provided\ benefit|lyrical\ pass\ allowance\ benefit|lyrical\ pass\ stipend\ benefit|lyrical\ pass\ coverage\ benefit|lyrical\ pass\ perk\ benefit\ program|lyrical\ pass\ access\ benefit\ program|lyrical\ pass\ benefit\ provided|employee\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ program\ provided|lyrical\ pass\ benefits|lyrical\ pass\ benefit\ included|lyrical\ pass\ benefit\ package|includes\ lyrical\ pass\ benefit|free\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\-program|lyrical\-pass\ benefit\-program|lyrical\ pass\ benefit\ plan|lyrical\ pass\ benefit\ offered|lyrical\ pass\ benefits\ program|lyrical\ pass\-benefit|lyrical\-pass\ benefit|lyrical\-pass\-benefit|lyrical\ pass\-benefit\ program|lyrical\ pass\ benefits\ package|employee\ lyrical\ pass\ benefits|lyrical\ pass\ benefits\ included|lyrical\-pass\ benefits|lyrical\ pass\ benefits\ plan|lyrical\ pass\ benefits\ offered|includes\ lyrical\ pass\ benefits|free\ lyrical\ pass\ benefits|a\ lyrical\ pass\ benefit|the\ lyrical\ pass\ benefit|\(lyrical\ pass\ benefit\)|lyrical\ pass\ benefit\?|lyrical\ pass\ benefit:|lyrical\ pass\ benefits\ program\ provided|lyrical–pass\ benefit|a\ lyrical\ pass\ benefits|the\ lyrical\ pass\ benefits|free\ lyrical\ pass\ benefits\ program|includes\ lyrical\ pass\ benefit\ program|free\ lyrical\ pass\ benefit\ program|lyrical\ pass\ benefit\ available|lyrical\ pass\ benefits\ available|employee\ lyrical\ pass\ benefits\ program|our\ lyrical\ pass\ benefit|with\ lyrical\ pass\ benefit|lyrical\ pass–benefit|lyrical\ pass\ benefit\ for\ employees|lyrical\ pass\ benefits\ for\ employees|lyrical\ pass\ benefit\ for\ all\ employees|lyrical\ pass\ benefits\ for\ all\ employees|lyrical\ pass\ benefit\ for\ staff|lyrical\ pass\ benefits\ for\ staff|lyrical\ pass\ benefit\ for\ all\ staff|lyrical\ pass\ benefits\ for\ all\ staff|lyrical—pass\ benefit|lyrical\ pass—benefit|lyrical—pass\ benefits|lyrical\ pass—benefits|lyrical–pass\ benefits|lyrical\ pass–benefits|lyrical\ pass\-benefits|lyrical\-pass\-benefits|lyrical\ pass\-benefits\ program|lyrical\-pass\ benefits\ program|lyrical\-pass\ benefit\ program|lyrical\-pass\ benefit\ plan|lyrical\-pass\ benefits\ plan|lyrical\ pass\ benefit\ programs|lyrical\ pass\ benefits\ programs|lyrical\ pass\ benefits\-program|lyrical–pass\ benefit\ program|lyrical—pass\ benefit\ program|a\ lyrical\ pass\ benefit\ program|the\ lyrical\ pass\ benefit\ program|a\ lyrical\ pass\ benefits\ program|lyrical–pass–benefit|lyrical–pass–benefits|lyrical—pass—benefit|lyrical\ pass\ benefit\ for\ team|lyrical\ pass\ benefits\ for\ team|lyrical\ pass\ benefit\ for\ the\ team|lyrical\ pass\ benefits\ for\ the\ team|including\ lyrical\ pass\ benefit|including\ lyrical\ pass\ benefits|includes\ a\ lyrical\ pass\ benefit|includes\ the\ lyrical\ pass\ benefit|including\ a\ lyrical\ pass\ benefit|including\ the\ lyrical\ pass\ benefit|your\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ packages|lyrical\ pass\ benefit\ plans|lyrical\ pass\ benefits\ packages|lyrical\ pass\ benefits\ plans|lyrical\ pass\ benefit\ for\ everyone|lyrical\ pass\ benefits\ for\ everyone|lyrical\ pass\ benefit\ for\ members|lyrical\ pass\ benefit\ for\ workers|lyrical—pass—benefits|lyrical\ pass\ benefit\ for\ team\ members|lyrical\ pass\ benefits\ for\ team\ members|lyrical\ pass\ benefit\ for\ colleagues|lyrical\ pass\ benefits\ for\ colleagues|lyrical\ pass\ benefit\ for\ teammates|lyrical\ pass\ benefits\ for\ teammates|lyrical\ pass\ benefits\ for\ workers|lyrical\ pass\ benefit\ for\ all\ workers|lyrical\ pass\ benefit\ for\ personnel|lyrical\ pass\ benefits\ for\ personnel|lyrical\ pass\ benefits\ for\ all\ workers|lyrical\ pass\ benefit\ for\ all\ colleagues|lyrical\ pass\ benefits\ for\ all\ colleagues|lyrical\ pass\ benefit\ for\ all\ teammates|lyrical\ pass\ benefits\ for\ all\ teammates|lyrical\ pass\ benefit\ for\ all\ personnel|lyrical\ pass\ benefits\ for\ all\ personnel|lyrical\ pass\ benefits\ for\ all\ members|lyrical\ pass\ benefit\ for\ all\ members|lyrical\ pass\ benefit\ program\ for\ employees|lyrical\ pass\ benefits\ program\ for\ employees|lyrical\ pass\ benefit\ plan\ for\ staff|lyrical\ pass\ benefits\ plan\ for\ staff|lyrical\ pass\ benefit\ program\ for\ staff|lyrical\ pass\ benefit\ plan\ for\ employees|lyrical\ pass\ benefits\ program\ for\ staff|lyrical\ pass\ benefits\ plan\ for\ employees|lyrical\ pass\ benefit\ for\ our\ staff|lyrical\ pass\ benefits\ for\ our\ staff|lyrical\ pass\ benefit\ for\ our\ team|lyrical\ pass\ benefits\ for\ our\ team|lyrical\ pass\ benefit\ for\ our\ employees|employee\ lyrical\ pass\ benefit\ program|employee\ lyrical\ pass\ benefit\ plan|employees\ lyrical\ pass\ benefit\ program|staff\ lyrical\ pass\ benefit\ program|monthly\ lyrical\ pass\ benefit|monthly\ lyrical\ pass\ benefits|monthly\ lyrical\ pass\ benefit\ program|monthly\ lyrical\ pass\ benefits\ program|monthly\ lyrical\ pass\ benefit\ plan|monthly\ lyrical\ pass\ benefits\ plan|free\ lyrical\ pass\ benefit\ plan|free\ lyrical\ pass\ benefits\ plan|lyrical\ pass\ benefit\ plan\ provided|lyrical\ pass\ benefits\ plan\ provided|lyrical\ pass\ benefit\ package\ provided|our\ lyrical\ pass\ benefits|lyrical\-pass\ benefit\ for\ staff|lyrical\-pass\ benefits\ for\ staff|lyrical\-pass\ benefit\ for\ employees|lyrical\-pass\ benefit\ for\ team|lyrical\-pass\ benefit\ for\ all\ employees|lyrical\-pass\ benefit\ for\ all\ staff|lyrical\ pass\ benefit\ for\ contractors|lyrical\ pass\ benefits\ for\ contractors|lyrical\ pass\ benefit\ scheme|lyrical\ pass\ benefits\ scheme|a\ lyrical\-pass\-benefit|a\ lyrical\-pass\ benefit|a\ lyrical\ pass\-benefit|the\ lyrical\-pass\-benefit|the\ lyrical\-pass\ benefits|the\ lyrical\ pass\-benefits|the\ lyrical\-pass\-benefits|lyrical\-pass\ benefits\ programs|lyrical\-pass\-benefits\ programs|lyrical\ pass\-benefits\ programs|annual\ lyrical\ pass\ benefit|annual\ lyrical\ pass\ benefits|annual\ lyrical\ pass\ benefit\ program|annual\ lyrical\ pass\ benefit\ plan|lyrical\ pass\ benefit\ for\ interns|lyrical\ pass\ benefits\ for\ interns|lyrical\ pass\ benefit\ program\ for\ interns|generous\ lyrical\ pass\ benefit|generous\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ for\ you|lyrical\ pass\ benefits\ for\ you|with\ a\ lyrical\ pass\ benefit|with\ a\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ program\ for\ team|lyrical\ pass\ benefits\ program\ for\ team|lyrical\ pass\ benefit\ plan\ for\ team|lyrical\ pass\ benefits\ plan\ for\ team|lyrical\ pass\ benefit\ program\ for\ the\ team|lyrical\ pass\ benefit\ plan\ for\ the\ team|lyrical\ pass\ benefit\ program\ for\ our\ team|lyrical\ pass\ benefit\ plan\ for\ our\ team|lyrical\ pass\ benefit\ package\ for\ team|lyrical\ pass\ benefits\ package\ for\ team|lyrical\ pass\ benefit\ programs\ for\ team|lyrical\ pass\ benefit\ plans\ for\ team|lyrical\ pass\ benefit\ for\ new\ hires|lyrical\ pass\ benefits\ for\ new\ hires|lyrical\ pass\ benefit\ program\ for\ new\ hires|quarterly\ lyrical\ pass\ benefit|quarterly\ lyrical\ pass\ benefits|quarterly\ lyrical\ pass\ benefit\ program|quarterly\ lyrical\ pass\ benefit\ plan|lyrical\ passs\ benefit|lyrical\ passs\ benefits|lyrical\ pass\ benefit\ monthly|lyrical\ pass\ benefits\ monthly|wellness\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\.\.\.|lyrical\ pass\ benefit\ program\ for\ all\ employees|lyrical\ pass\ benefit\ plan\ for\ all\ staff|lyrical\ pass\ benefit\ package\ for\ employees|lyrical\ pass\ benefit\ program\ for\ contractors|lyrical\ pass\ benefit\ scheme\ for\ employees|lyrical\ pass\ benefit\ for\ all\ team\ members|lyrical\ pass\ benefit\ available\ for\ employees|lyrical\ pass\ benefit\ included\ for\ staff|lyrical\ pass\ benefit\ stipend|lyrical\ pass\ benefit\ of\ \$100|lyrical\ pass\ benefits\ program\ for\ all\ employees|lyrical\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ lyrical\ pass\ benefit|free\ monthly\ lyrical\ pass\ benefits|monthly\ free\ lyrical\ pass\ benefit|free\ weekly\ lyrical\ pass\ benefit|free\ annual\ lyrical\ pass\ benefit|free\ quarterly\ lyrical\ pass\ benefit|weekly\ lyrical\ pass\ benefit|weekly\ lyrical\ pass\ benefits|daily\ lyrical\ pass\ benefit|daily\ lyrical\ pass\ benefits|generous\ lyrical\ pass\ benefit\ program|generous\ lyrical\ pass\ benefits\ program|generous\ lyrical\ pass\ benefit\ plan|generous\ lyrical\ pass\ benefit\ package|monthly\ lyrical\ pass\ benefit\ package|monthly\ lyrical\ pass\ benefits\ package|annual\ lyrical\ pass\ benefit\ package|quarterly\ lyrical\ pass\ benefit\ package|weekly\ lyrical\ pass\ benefit\ package|monthly\ lyrical\ pass\ stipend\ benefit|lyrical\ pass\ benefit\ entitlement|lyrical\ pass\ benefits\ entitlement|lyrical\ pass\ benefit\ offer|lyrical\ pass\ benefits\ offer|lyrical\ pass\ benefit\ perk|lyrical\ pass\ benefits\ perk|lyrical\ pass\ benefit\ available\ for\ staff|lyrical\ pass\ benefit\ \(included\)|lyrical\ pass\ benefits\ \(included\)|free\ lyrical\ pass\ benefit\ for\ staff|free\ lyrical\ pass\ benefits\ for\ staff|free\ lyrical\ pass\ benefit\ for\ employees|free\ lyrical\ pass\ benefits\ for\ employees|free\ lyrical\ pass\ benefit\ for\ team|free\ lyrical\ pass\ benefit\ for\ all\ staff|free\ lyrical\ pass\ benefit\ for\ our\ staff|free\ lyrical\ pass\ benefit\ for\ our\ team|our\ lyrical\ pass\ benefit\ program|our\ lyrical\ pass\ benefits\ program|our\ lyrical\ pass\ benefit\ plan|our\ lyrical\ pass\ benefits\ plan|our\ lyrical\ pass\ benefit\ package|our\ lyrical\ pass\ benefits\ package|your\ lyrical\ pass\ benefit\ program|your\ lyrical\ pass\ benefit\ plan|lyrical\ pass\ benefit\ for\ remote\ staff|lyrical\ pass\ benefits\ for\ remote\ staff|lyrical\ pass\ benefit\ for\ remote\ employees|lyrical\ pass\ benefits\ for\ remote\ employees|lyrical\ pass\ benefit\ for\ remote\ team|lyrical\ pass\ benefit\ for\ remote\ workers|lyrical\ pass\ benefit\ for\ remote\ team\ members|remote\ lyrical\ pass\ benefit|remote\ lyrical\ pass\ benefits|remote\ lyrical\ pass\ benefit\ program|lyrical\ pass\ benefit\ for\ hybrid\ staff|lyrical\ pass\ benefit\ for\ hybrid\ employees|hybrid\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ for\ on\-site\ staff|staff\ lyrical\ pass\ benefit|staff\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ schemes|lyrical\ pass\ benefits\ schemes|lyrical\ pass\ benefit\ of\ \$50|lyrical\ pass\ benefits\ of\ \$50|lyrical\ pass\ benefit\ of\ \$25|lyrical\ pass\ benefit\ of\ \$200|monthly\ free\ lyrical\ pass\ benefits|free\ monthly\ lyrical\ pass\ benefit\ program|with\ lyrical\ pass\ benefits|with\ the\ lyrical\ pass\ benefit|with\ the\ lyrical\ pass\ benefits|our\ lyrical\ pass\ benefit\ for\ staff|our\ lyrical\ pass\ benefits\ for\ staff|our\ lyrical\ pass\ benefit\ for\ employees|our\ lyrical\ pass\ benefit\ for\ team|your\ lyrical\ pass\ benefit\ for\ staff|lyrical\ pass\ benefits\ provided|lyrical\ pass\ benefit\ provided\ for\ staff|weekly\ lyrical\ pass\ benefit\ program|weekly\ lyrical\ pass\ benefits\ program|weekly\ lyrical\ pass\ benefit\ plan|daily\ lyrical\ pass\ benefit\ program|lyrical\ pass\ benefit\ for\ part\-timers|lyrical\ pass\ benefits\ for\ part\-timers|lyrical\ pass\ benefit\ for\ part\-time\ staff|lyrical\ pass\ benefit\ for\ full\-time\ staff|complimentary\ lyrical\ pass\ benefit|complimentary\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ for\ vendors|lyrical\ pass\ benefits\ for\ vendors|lyrical\ pass\ benefit\ onsite|lyrical\ pass\ benefits\ onsite|lyrical\ pass\ benefit\ on\-site|lyrical\ pass\ benefit\ for\ seasonal\ staff|lyrical\ pass\ benefits\ for\ seasonal\ staff|lyrical\ pass\ benefit\ for\ temporary\ staff|lyrical\ pass\ benefits\ for\ temporary\ staff|lyrical\ pass\ benefit\ for\ contract\ staff|lyrical\ pass\ benefits\ for\ contract\ staff|lyrical\ pass\ benefits\ for\ on\-site\ staff|lyrical\ pass\ benefits\ for\ on\-site\ employees|lyrical\ pass\ benefits\ for\ hybrid\ staff|lyrical\ pass\ benefits\ for\ hybrid\ employees|lyrical\ pass\ benefit\ for\ hybrid\ team|lyrical\ pass\ benefits\ for\ hybrid\ team|lyrical\ pass\ benefits\ for\ remote\ workers|lyrical\ pass\ benefit\ for\ on\-site\ team|lyrical\ pass\ benefits\ for\ on\-site\ team|lyrical\ pass\ benefit\ for\ on\-site\ workers|lyrical\ pass\ benefits\ for\ on\-site\ workers|lyrical\ pass\ benefit\ included\ for\ everyone|lyrical\ pass\ benefits\ included\ for\ everyone|lyrical\ pass\ benefit\ \(free\)|lyrical\ pass\ benefits\ \(free\)|lyrical\ pass\ benefit\ for\ seasonal\ employees|lyrical\ pass\ benefit\ for\ temporary\ employees|seasonal\ lyrical\ pass\ benefit|temporary\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ for\ seasonal\ workers|lyrical\ pass\ benefits\ for\ seasonal\ workers|lyrical\ pass\ benefit\ for\ contract\ workers|lyrical\ pass\ benefits\ for\ contract\ workers|lyrical\ pass\ benefit\ for\ hybrid\ workers|lyrical\ pass\ benefits\ for\ hybrid\ workers|lyrical\ pass\ benefit\ options|lyrical\ pass\ benefits\ options|lyrical\ pass\ benefit\ option|lyrical\ pass\ benefit\ for\ volunteers|lyrical\ pass\ benefits\ for\ volunteers|lyrical\ pass\ benefits\?|lyrical\ pass\ benefits:|lyrical\ pass\ benefits\.|lyrical\ pass\ benefits!|lyrical\ pass\ benefits\)|lyrical\ pass\ benefit\ included\ for\ all|employees\ lyrical\ pass\ benefit|employees\ lyrical\ pass\ benefits|a\ lyrical\ pass\ benefit\ for\ employees|a\ lyrical\ pass\ benefit\ for\ staff|the\ lyrical\ pass\ benefit\ for\ employees|the\ lyrical\ pass\ benefit\ for\ staff|lyrical\ pass\ benefit\ for\ the\ whole\ team|lyrical\ pass\ benefits\ for\ the\ whole\ team|lyrical\ pass\ benefit\ for\ everybody|lyrical\ pass\ benefits\ for\ everybody|paid\ lyrical\ pass\ benefit|paid\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ reimbursement|lyrical\ pass\ benefits\ reimbursement|lyrical\ pass\ benefit\ for\ new\ staff|lyrical\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ lyrical\ pass\ benefit|includes\ generous\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ for\ new\ employees|lyrical\ pass\ benefits\ for\ new\ employees|lyrical\ pass\ benefit\ for\ all|lyrical\ pass\ benefits\ for\ all|lyrical\ pass\ benefit\ for\ the\ staff|lyrical\ pass\ benefits\ for\ the\ staff|lyrical\ pass\ benefit\ for\ the\ employees|lyrical\ pass\ benefits\ for\ the\ employees|lyrical\ pass\ benefit\ for\ people|lyrical\ pass\ benefits\ for\ people|lyrical\ pass\ benefit\ for\ the\ office|lyrical\ pass\ benefits\ for\ the\ office|offers\ lyrical\ pass\ benefit|offers\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ at\ no\ cost|lyrical\ pass\ benefits\ at\ no\ cost|lyrical\ pass\ benefit\ annually|lyrical\ pass\ benefits\ annually|lyrical\ pass\ benefit\ yearly|lyrical\ pass\ benefits\ yearly|lyrical\ pass\ benefit\ for\ staff\ members|lyrical\ pass\ benefits\ for\ staff\ members|lyrical\ pass\ benefit\ of\ \$75|lyrical\ pass\ benefit\ of\ \$150|lyrical\ pass\ benefit\ of\ \$1000|yearly\ lyrical\ pass\ benefit|yearly\ lyrical\ pass\ benefits|we\ offer\ a\ lyrical\ pass\ benefit|we\ offer\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ applies|lyrical\ pass\ benefits\ apply|lyrical\ pass\ benefit\ eligibility|lyrical\ pass\ benefits\ eligibility|lyrical\ pass\ benefit\ for\ freelancers|lyrical\ pass\ benefits\ for\ freelancers|lyrical\ pass\ benefit\ for\ gig\ workers|lyrical\ pass\ benefit\ for\ shift\ workers|lyrical\ pass\ benefit\ for\ night\ staff|lyrical\ pass\ benefit\ for\ weekend\ staff|lyrical\ pass\ benefit\ for\ hourly\ staff|lyrical\ pass\ benefit\ for\ managers|lyrical\ pass\ benefit\ for\ directors|lyrical\ pass\ benefit\ for\ drivers|lyrical\ pass\ benefit\ for\ nurses|lyrical\ pass\ benefit\ for\ trainees|lyrical\ pass\ benefit\ for\ part\-time\ workers|lyrical\ pass\ benefits\ for\ part\-time\ workers|lyrical\ pass\ benefit\ for\ full\-time\ workers|lyrical\ pass\ benefits\ for\ full\-time\ workers|lyrical\ pass\ benefit\ for\ our\ contractors|lyrical\ pass\ benefits\ for\ our\ contractors|lyrical\ pass\ benefit\ of\ \$250|lyrical\ pass\ benefit\ of\ \$300|lyrical\ pass\ benefit\ worth\ \$100|lyrical\ pass\ benefit\ worth\ \$500|lyrical\ pass\ benefit\ up\ to\ \$100|lyrical\ pass\ benefits\ up\ to\ \$100|lyrical\ pass\ benefit\ \(monthly\)|lyrical\ pass\ benefits\ \(monthly\)|lyrical\ pass\ benefit\ \(remote\)|lyrical\ pass\ benefit\ \(for\ employees\)|lyrical\ pass\ benefit\ subsidy|lyrical\ pass\ benefit\ discount|lyrical\ pass\ benefit\ voucher|subsidized\ lyrical\ pass\ benefit|subsidized\ lyrical\ pass\ benefits|company\ lyrical\ pass\ benefit|company\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ –\ program|lyrical\ pass\ benefit\ –\ included|lyrical\ pass\ benefit!!|lyrical\ pass\ benefits!!|lyrical\ pass\ benefit!\?|lyrical\ pass\ benefit\ for\ students|lyrical\ pass\ benefits\ for\ students|lyrical\ pass\ benefit\ for\ learners|lyrical\ pass\ benefits\ for\ learners|lyrical\ pass\ benefit\ for\ pupils|lyrical\ pass\ benefit\ for\ teachers|lyrical\ pass\ benefit\ for\ parents|lyrical\ pass\ benefit\ for\ graduates|lyrical\ pass\ benefit\ for\ alumni|lyrical\ pass\ benefit\ for\ a\ student|student\ lyrical\ pass\ benefit|student\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ credit|lyrical\ pass\ benefits\ credit|lyrical\ pass\ benefit\ credits|lyrical\ pass\ benefit\ worth\ \$250|lyrical\ pass\ benefits\ worth\ \$250|lyrical\ pass\ benefit\ worth\ \$50|lyrical\ pass\ benefit\ worth\ \$200|lyrical\ pass\ benefit\ worth\ \$75|lyrical\ pass\ benefit\ worth\ \$150|lyrical\ pass\ benefit\ of\ \$500|lyrical\ pass\ benefits\ of\ \$500|lyrical\ pass\ benefit\ up\ to\ \$250|lyrical\ pass\ benefits\ up\ to\ \$250|lyrical\ pass\ benefit\ allowance|lyrical\ pass\ benefits\ allowance|lyrical\ pass\ benefit\ cashback|lyrical\ pass\ benefit\ rebate|lyrical\ pass\ benefit\ refund|lyrical\ pass\ benefit\-programs|lyrical\ pass\ benefits\-programs|lyrical\ pass\ benefit\-plans|lyrical\ pass\ benefit\-packages|lyrical\ pass\ benefit–program|lyrical\ pass\ benefit–programs|lyrical\ pass\ benefit–plan|lyrical\ pass\ benefit–plans|lyrical\ pass\ benefit–package|lyrical\ pass\ benefit–packages|lyrical\ pass\ benefits–program|lyrical\ pass\ benefits–programs|lyrical\ pass\ benefit—program|lyrical\ pass\ benefit—programs|lyrical\ pass\ benefit—plan|lyrical\ pass\ benefit—package|lyrical\ pass\ benefit\ \(staff\)|lyrical\ pass\ benefits\ \(staff\)|lyrical\ pass\ benefit\ \(employees\)|lyrical\ pass\ benefit\ \(team\)|lyrical\ pass\ benefit\ \(all\ staff\)|lyrical\ pass\ benefit\ \(everyone\)|lyrical\ pass\ benefit\ \(for\ staff\)|no\ lyrical\ pass\ benefit|no\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ policy|lyrical\ pass\ benefits\ policy|lyrical\ pass\ benefit\ policies|lyrical\ pass\ benefits–plan|lyrical\ pass\ benefits–plans|lyrical\ pass\ benefits–package|lyrical\ pass\ benefits–packages|lyrical\ pass\ benefits—program|lyrical\ pass\ benefits—programs|lyrical\ pass\ benefits—plan|lyrical\ pass\ benefits—plans|lyrical\ pass\ benefits—package|lyrical\ pass\ benefits—packages|lyrical\ pass\ benefit—plans|lyrical\ pass\ benefit—packages|lyrical\ pass\ benefit\-perk|lyrical\ pass\ benefit\-perks|lyrical\ pass\ benefits\-perk|lyrical\ pass\ benefit\-scheme|lyrical\ pass\ benefit\-schemes|lyrical\ pass\ benefit\-option|lyrical\ pass\ benefit\-options|lyrical\ pass\ benefit\-policy|lyrical\ pass\ benefit\-policies|lyrical\ pass\ benefit\-entitlement|lyrical\ pass\ benefit\-reimbursement|lyrical\ pass\ benefit\-stipend|lyrical\ pass\ benefit\-allowance|a\ lyrical\ pass\ benefit\ plan|a\ lyrical\ pass\ benefit\ plans|a\ lyrical\ pass\ benefit\ package|a\ lyrical\ pass\ benefit\ packages|a\ lyrical\ pass\ benefits\ plan|a\ lyrical\ pass\ benefits\ package|a\ lyrical\ pass\ benefit\ perk|a\ lyrical\ pass\ benefit\ scheme|a\ lyrical\ pass\ benefit\ policy|the\ lyrical\ pass\ benefit\ plan|the\ lyrical\ pass\ benefit\ package|the\ lyrical\ pass\ benefits\ plan|the\ lyrical\ pass\ benefits\ package|the\ lyrical\ pass\ benefit\ perk|the\ lyrical\ pass\ benefit\ scheme|lyrical\ pass\ benefit\ today|lyrical\ pass\ benefits\ today|lyrical\ pass\ benefit\ now|lyrical\ pass\ benefits\ now|lyrical\ pass\ benefit\ plan\ today|lyrical\ pass\ benefit\ program\ today|lyrical\ pass\ benefit\ of\ \$400|lyrical\ pass\ benefits\ of\ \$400|lyrical\ pass\ benefit\ worth\ \$400|lyrical\ pass\ benefits\ worth\ \$400|lyrical\ pass\ benefit\ up\ to\ \$400|lyrical\ pass\ benefits\ up\ to\ \$400|lyrical\ pass\ benefit\ of\ \$600|lyrical\ pass\ benefits\ of\ \$600|lyrical\ pass\ benefit\ worth\ \$600|lyrical\ pass\ benefits\ worth\ \$600|lyrical\ pass\ benefit\ up\ to\ \$600|lyrical\ pass\ benefits\ up\ to\ \$600|lyrical\ pass\ benefit\ of\ \$800|lyrical\ pass\ benefits\ of\ \$800|lyrical\ pass\ benefit\ worth\ \$800|lyrical\ pass\ benefits\ worth\ \$800|lyrical\ pass\ benefit\ up\ to\ \$800|lyrical\ pass\ benefits\ up\ to\ \$800|lyrical\ pass\ benefit\ for\ dads|lyrical\ pass\ benefits\ for\ dads|lyrical\ pass\ benefit\ for\ fathers|lyrical\ pass\ benefits\ for\ fathers|lyrical\ pass\ benefits\ for\ parents|lyrical\ pass\ benefit\ for\ crew|lyrical\ pass\ benefits\ for\ crew|lyrical\ pass\ benefit\ for\ aides|lyrical\ pass\ benefits\ for\ aides|lyrical\ pass\ benefit\ for\ temps|lyrical\ pass\ benefits\ for\ temps|lyrical\ pass\ benefit\ for\ helpers|lyrical\ pass\ benefits\ for\ helpers|lyrical\ pass\ benefit\ for\ apprentices|lyrical\ pass\ benefits\ for\ apprentices|lyrical\ pass\ benefit\ for\ applicants|lyrical\ pass\ benefits\ for\ applicants|lyrical\ pass\ benefit\ for\ candidates|lyrical\ pass\ benefits\ for\ candidates|lyrical\ pass\ benefit\ for\ executives|lyrical\ pass\ benefits\ for\ executives|lyrical\ pass\ benefit\ bonus|lyrical\ pass\ benefits\ bonus|lyrical\ pass\ benefit\ grant|lyrical\ pass\ benefits\ grant|lyrical\ pass\ benefit\ points|lyrical\ pass\ benefits\ points|lyrical\ pass\ benefit\ reward|lyrical\ pass\ benefits\ reward|lyrical\ pass\ benefit\ coverage|lyrical\ pass\ benefits\ coverage|lyrical\ pass\ benefit\ fund|lyrical\ pass\ benefits\ fund|lyrical\ pass\ benefit\ support|lyrical\ pass\ benefits\ support|additional\ lyrical\ pass\ benefit|additional\ lyrical\ pass\ benefits|extra\ lyrical\ pass\ benefit|extra\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ \$400|lyrical\ pass\ benefits\ \$400|lyrical\ pass\ benefit\ \$600|lyrical\ pass\ benefits\ \$600|lyrical\ pass\ benefit\ \$800|lyrical\ pass\ benefits\ \$800|lyrical\ pass\ benefit\ \$900|lyrical\ pass\ benefits\ \$900|lyrical\ pass\ benefit\ of\ \$900|lyrical\ pass\ benefits\ of\ \$900|lyrical\ pass\ benefit\ worth\ \$900|lyrical\ pass\ benefits\ worth\ \$900|lyrical\ pass\ benefit\ up\ to\ \$900|lyrical\ pass\ benefits\ up\ to\ \$900|lyrical\ pass\ benefit\ for\ moms|lyrical\ pass\ benefits\ for\ moms|lyrical\ pass\ benefit\ for\ mothers|lyrical\ pass\ benefits\ for\ mothers|lyrical\ pass\ benefit\ for\ kids|lyrical\ pass\ benefits\ for\ kids|lyrical\ pass\ benefit\ for\ children|lyrical\ pass\ benefits\ for\ children|lyrical\ pass\ benefit\ for\ seniors|lyrical\ pass\ benefits\ for\ seniors|lyrical\ pass\ benefit\ for\ retirees|lyrical\ pass\ benefits\ for\ retirees|lyrical\ pass\ benefit\ for\ veterans|lyrical\ pass\ benefits\ for\ veterans|lyrical\ pass\ benefit\ for\ spouses|lyrical\ pass\ benefits\ for\ spouses|lyrical\ pass\ benefit\ for\ partners|lyrical\ pass\ benefits\ for\ partners|lyrical\ pass\ benefit\ for\ families|lyrical\ pass\ benefits\ for\ families|lyrical\ pass\ benefit\ for\ dependents|lyrical\ pass\ benefits\ for\ dependents|lyrical\ pass\ benefit\ card|lyrical\ pass\ benefits\ card|lyrical\ pass\ benefit\ pass|lyrical\ pass\ benefits\ pass|lyrical\ pass\ benefit\ access|lyrical\ pass\ benefits\ access|lyrical\ pass\ benefit\ entry|lyrical\ pass\ benefits\ entry|lyrical\ pass\ benefit\ \$1000|lyrical\ pass\ benefits\ \$1000|lyrical\ pass\ benefit\ worth\ \$1000|lyrical\ pass\ benefits\ worth\ \$1000|lyrical\ pass\ benefit\ up\ to\ \$1000|lyrical\ pass\ benefits\ up\ to\ \$1000|lyrical\ pass\ benefit\ \$125|lyrical\ pass\ benefits\ \$125|lyrical\ pass\ benefit\ \$175|lyrical\ pass\ benefits\ \$175|lyrical\ pass\ benefit\ for\ grandparents|lyrical\ pass\ benefits\ for\ grandparents|lyrical\ pass\ benefit\ for\ toddlers|lyrical\ pass\ benefits\ for\ toddlers|lyrical\ pass\ benefit\ for\ infants|lyrical\ pass\ benefits\ for\ infants|lyrical\ pass\ benefit\ for\ babies|lyrical\ pass\ benefits\ for\ babies|lyrical\ pass\ benefit\ for\ teens|lyrical\ pass\ benefits\ for\ teens|lyrical\ pass\ benefit\ for\ teenagers|lyrical\ pass\ benefits\ for\ teenagers|lyrical\ pass\ benefit\ for\ adults|lyrical\ pass\ benefits\ for\ adults|lyrical\ pass\ benefit\ for\ women|lyrical\ pass\ benefits\ for\ women|lyrical\ pass\ benefit\ for\ men|lyrical\ pass\ benefits\ for\ men|lyrical\ pass\ benefit\ for\ girls|lyrical\ pass\ benefits\ for\ girls|lyrical\ pass\ benefit\ for\ boys|lyrical\ pass\ benefits\ for\ boys|lyrical\ pass\ benefit\ ticket|lyrical\ pass\ benefits\ ticket|lyrical\ pass\ benefits\ voucher|lyrical\ pass\ benefit\ membership|lyrical\ pass\ benefits\ membership|lyrical\ pass\ benefit\ subscription|lyrical\ pass\ benefits\ subscription|lyrical\ pass\ benefit\ \$1500|lyrical\ pass\ benefits\ \$1500|lyrical\ pass\ benefit\ worth\ \$1500|lyrical\ pass\ benefits\ worth\ \$1500|lyrical\ pass\ benefit\ up\ to\ \$1500|lyrical\ pass\ benefits\ up\ to\ \$1500|lyrical\ pass\ benefit\ \$225|lyrical\ pass\ benefits\ \$225|lyrical\ pass\ benefit\ \$275|lyrical\ pass\ benefits\ \$275|lyrical\ pass\ benefit\ is\ included|lyrical\ pass\ benefits\ are\ included|lyrical\ pass\ benefit\ is\ provided|lyrical\ pass\ benefits\ are\ provided|lyrical\ pass\ benefit\ \-\ included|lyrical\ pass\ benefits\ \-\ included|lyrical\ pass\ benefit\ \-\ provided|lyrical\ pass\ benefits\ \-\ provided|a\ monthly\ lyrical\ pass\ benefit|a\ monthly\ lyrical\ pass\ benefits|the\ monthly\ lyrical\ pass\ benefit|lyrical\ pass\ benefit\ per\ month|lyrical\ pass\ benefits\ per\ month|lyrical\ pass\ benefit\ per\ year|lyrical\ pass\ benefits\ per\ year|lyrical\ pass\ benefit\ \(worth\ \$100\)|lyrical\ pass\ benefits\ \(worth\ \$100\)|lyrical\ pass\ benefit\ \&\ more|lyrical\ pass\ benefits\ \&\ more|lyrical\ pass\ benefit\ from\ day\ one|lyrical\ pass\ benefits\ from\ day\ one|lyrical\ pass\ benefit\ for\ every\ employee|lyrical\ pass\ benefits\ for\ every\ employee|lyrical\ pass\ benefit\ for\ each\ employee|lyrical\ pass\ benefits\ for\ each\ employee|lyrical\ pass\ benefit\ for\ every\ worker|lyrical\ pass\ benefits\ for\ every\ worker|lyrical\ pass\ benefit\ for\ each\ worker|lyrical\ pass\ benefits\ for\ each\ worker|lyrical\ pass\ benefit\ for\ employee|lyrical\ pass\ benefits\ for\ employee|lyrical\ pass\ benefit\ for\ worker|lyrical\ pass\ benefits\ for\ worker|lyrical\ pass\ benefit\ for\ all\ the\ staff|lyrical\ pass\ benefits\ for\ all\ the\ staff|lyrical\ pass\ benefit\ for\ all\ the\ employees|lyrical\ pass\ benefits\ for\ all\ the\ employees|lyrical\ pass\ benefit\ perks|lyrical\ pass\ benefits\ perks|lyrical\ pass\ benefit\ weekly|lyrical\ pass\ benefits\ weekly|lyrical\ pass\ benefit\ \$700|lyrical\ pass\ benefits\ \$700|lyrical\ pass\ benefit\ \$500|lyrical\ pass\ benefits\ \$500|lyrical\ pass\ benefit\ worth\ \$950|lyrical\ pass\ benefits\ worth\ \$950|lyrical\ pass\ benefit\ worth\ \$700|lyrical\ pass\ benefits\ worth\ \$700|lyrical\ pass\ benefit\ up\ to\ \$700|lyrical\ pass\ benefits\ up\ to\ \$700|lyrical\ pass\ benefit\ for\ sons|lyrical\ pass\ benefits\ for\ sons|lyrical\ pass\ benefit\ for\ daughters|lyrical\ pass\ benefits\ for\ daughters|lyrical\ pass\ benefit\ for\ siblings|lyrical\ pass\ benefits\ for\ siblings|lyrical\ pass\ benefit\ for\ brothers|lyrical\ pass\ benefits\ for\ brothers|lyrical\ pass\ benefit\ for\ sisters|lyrical\ pass\ benefits\ for\ sisters|lyrical\ pass\ benefit\ for\ husbands|lyrical\ pass\ benefits\ for\ husbands|lyrical\ pass\ benefit\ for\ wives|lyrical\ pass\ benefits\ for\ wives|lyrical\ pass\ benefit\ for\ grandchildren|lyrical\ pass\ benefits\ for\ grandchildren|lyrical\ pass\ benefit\ for\ nieces|lyrical\ pass\ benefits\ for\ nieces|lyrical\ pass\ benefit\ for\ nephews|lyrical\ pass\ benefits\ for\ nephews|lyrical\ pass\ benefit\ for\ uncles|lyrical\ pass\ benefits\ for\ uncles|lyrical\ pass\ benefit\ for\ aunts|lyrical\ pass\ benefits\ for\ aunts|lyrical\ pass\ benefit\ for\ cousins|lyrical\ pass\ benefits\ for\ cousins|lyrical\ pass\ benefit\ wallet|lyrical\ pass\ benefits\ wallet|lyrical\ pass\ benefit\ gift|lyrical\ pass\ benefits\ gift|lyrical\ pass\ benefit\ coupon|lyrical\ pass\ benefits\ coupon|lyrical\ pass\ benefit\ deal|lyrical\ pass\ benefits\ deal|lyrical\ pass\ benefit\ credit\ card|lyrical\ pass\ benefits\ credit\ card|lyrical\ pass\ benefit\ gift\ card|lyrical\ pass\ benefits\ gift\ card|lyrical\ pass\ benefit\ \$2000|lyrical\ pass\ benefits\ \$2000|lyrical\ pass\ benefit\ worth\ \$2000|lyrical\ pass\ benefits\ worth\ \$2000|lyrical\ pass\ benefit\ up\ to\ \$2000|lyrical\ pass\ benefits\ up\ to\ \$2000|lyrical\ pass\ benefit\ \$325|lyrical\ pass\ benefits\ \$325|lyrical\ pass\ benefit\ \$375|lyrical\ pass\ benefits\ \$375|lyrical\ pass\ benefit…|lyrical\ pass\ benefits…|lyrical\ pass\ benefit\ …|lyrical\ pass\ benefits\ …|lyrical\ pass\ benefit\-|lyrical\ pass\ benefits\-|lyrical\ pass\ benefit\ \-|lyrical\ pass\ benefits\ \-|lyrical\ pass\ benefit–|lyrical\ pass\ benefits–|lyrical\ pass\ benefit—|lyrical\ pass\ benefits—|lyrical\ pass\ benefit\ wallet\ for\ employees|lyrical\ pass\ benefits\ wallet\ for\ employees|lyrical\ pass\ benefit\ wallet\ for\ staff|lyrical\ pass\ benefits\ wallet\ for\ staff|lyrical\ pass\ benefit\ for\ in\-laws|lyrical\ pass\ benefits\ for\ in\-laws|lyrical\ pass\ benefit\ for\ stepchildren|lyrical\ pass\ benefits\ for\ stepchildren|lyrical\ pass\ benefit\ for\ stepkids|lyrical\ pass\ benefits\ for\ stepkids|lyrical\ pass\ benefit\ for\ foster\ children|lyrical\ pass\ benefits\ for\ foster\ children|lyrical\ pass\ benefit\ for\ adopted\ children|lyrical\ pass\ benefits\ for\ adopted\ children|lyrical\ pass\ benefit\ for\ godchildren|lyrical\ pass\ benefits\ for\ godchildren|lyrical\ pass\ benefit\ for\ grandsons|lyrical\ pass\ benefits\ for\ grandsons|lyrical\ pass\ benefit\ for\ granddaughters|lyrical\ pass\ benefits\ for\ granddaughters|lyrical\ pass\ benefit\ for\ great\-grandchildren|lyrical\ pass\ benefits\ for\ great\-grandchildren|lyrical\ pass\ benefit\ for\ parents\-in\-law|lyrical\ pass\ benefits\ for\ parents\-in\-law|lyrical\ pass\ benefit\ for\ mothers\-in\-law|lyrical\ pass\ benefits\ for\ mothers\-in\-law|lyrical\ pass\ benefit\ for\ fathers\-in\-law|lyrical\ pass\ benefits\ for\ fathers\-in\-law|lyrical\ pass\ benefit\ for\ sisters\-in\-law|lyrical\ pass\ benefits\ for\ sisters\-in\-law|lyrical\ pass\ benefit\ for\ brothers\-in\-law|lyrical\ pass\ benefits\ for\ brothers\-in\-law|lyrical\ pass\ benefit\ check|lyrical\ pass\ benefits\ check|lyrical\ pass\ benefit\ payout|lyrical\ pass\ benefits\ payout|lyrical\ pass\ benefit\ app|lyrical\ pass\ benefits\ app|lyrical\ pass\ benefit\ portal|lyrical\ pass\ benefits\ portal|lyrical\ pass\ benefit\ account|lyrical\ pass\ benefits\ account|lyrical\ pass\ benefit\ balance|lyrical\ pass\ benefits\ balance|lyrical\ pass\ benefit\ \$2500|lyrical\ pass\ benefits\ \$2500|lyrical\ pass\ benefit\ worth\ \$2500|lyrical\ pass\ benefits\ worth\ \$2500|lyrical\ pass\ benefit\ up\ to\ \$2500|lyrical\ pass\ benefits\ up\ to\ \$2500|lyrical\ pass\ benefit\ \$100|lyrical\ pass\ benefits\ \$100|lyrical\ pass\ benefit\ \$425|lyrical\ pass\ benefits\ \$425|lyrical\ pass\ benefit\ \$475|lyrical\ pass\ benefits\ \$475|lyrical\ pass\ benefit\ each\ month|lyrical\ pass\ benefits\ each\ month|lyrical\ pass\ benefit\ every\ month|lyrical\ pass\ benefits\ every\ month|lyrical\ pass\ benefit\ each\ year|lyrical\ pass\ benefits\ each\ year|lyrical\ pass\ benefit\ every\ year|lyrical\ pass\ benefits\ every\ year|lyrical\ pass\ benefit\ each\ week|lyrical\ pass\ benefits\ each\ week|lyrical\ pass\ benefit\ every\ week|lyrical\ pass\ benefits\ every\ week|lyrical\ pass\ benefit\ each\ day|lyrical\ pass\ benefits\ each\ day|lyrical\ pass\ benefit\ every\ day|lyrical\ pass\ benefits\ every\ day|lyrical\ pass\ benefit\ per\ week|lyrical\ pass\ benefits\ per\ week|lyrical\ pass\ benefit\ per\ day|lyrical\ pass\ benefits\ per\ day|lyrical\ pass\ benefit;|lyrical\ pass\ benefits;|lyrical\ pass\ benefit,|lyrical\ pass\ benefits,|lyrical\ pass\ benefit\ check\ for\ employees|lyrical\ pass\ benefits\ check\ for\ employees|lyrical\ pass\ benefit\ account\ for\ staff|lyrical\ pass\ benefits\ account\ for\ staff|free\ lyrical\ pass\ benefits\ for\ all\ staff|free\ lyrical\ pass\ benefit\ for\ all\ employees|free\ lyrical\ pass\ benefits\ for\ all\ employees|free\ lyrical\ pass\ benefits\ for\ team|free\ lyrical\ pass\ benefit\ for\ volunteers|free\ lyrical\ pass\ benefits\ for\ volunteers|free\ lyrical\ pass\ benefit\ for\ workers|free\ lyrical\ pass\ benefits\ for\ workers|free\ lyrical\ pass\ benefit\ for\ everyone|free\ lyrical\ pass\ benefits\ for\ everyone|free\ lyrical\ pass\ benefit\ for\ team\ members|free\ lyrical\ pass\ benefits\ for\ team\ members|free\ lyrical\ pass\ benefit\ for\ colleagues|free\ lyrical\ pass\ benefits\ for\ colleagues|includes\ lyrical\ pass\ benefit\ for\ staff|includes\ lyrical\ pass\ benefits\ for\ staff|includes\ lyrical\ pass\ benefit\ for\ employees|includes\ lyrical\ pass\ benefits\ for\ employees|includes\ lyrical\ pass\ benefit\ for\ all\ staff|includes\ lyrical\ pass\ benefits\ for\ all\ staff|includes\ lyrical\ pass\ benefit\ for\ all\ employees|includes\ lyrical\ pass\ benefits\ for\ all\ employees|includes\ lyrical\ pass\ benefit\ for\ team|includes\ lyrical\ pass\ benefits\ for\ team|includes\ lyrical\ pass\ benefit\ for\ volunteers|includes\ lyrical\ pass\ benefits\ for\ volunteers|includes\ lyrical\ pass\ benefit\ for\ workers|includes\ lyrical\ pass\ benefits\ for\ workers|includes\ lyrical\ pass\ benefit\ for\ everyone|includes\ lyrical\ pass\ benefits\ for\ everyone|includes\ lyrical\ pass\ benefit\ for\ team\ members|includes\ lyrical\ pass\ benefits\ for\ team\ members|includes\ lyrical\ pass\ benefit\ for\ colleagues|includes\ lyrical\ pass\ benefits\ for\ colleagues|with\ lyrical\ pass\ benefit\ for\ staff|with\ lyrical\ pass\ benefits\ for\ staff|with\ lyrical\ pass\ benefit\ for\ employees|with\ lyrical\ pass\ benefits\ for\ employees|with\ lyrical\ pass\ benefit\ for\ all\ staff|with\ lyrical\ pass\ benefits\ for\ all\ staff|with\ lyrical\ pass\ benefit\ for\ all\ employees|with\ lyrical\ pass\ benefits\ for\ all\ employees|with\ lyrical\ pass\ benefit\ for\ team|with\ lyrical\ pass\ benefits\ for\ team|with\ lyrical\ pass\ benefit\ for\ volunteers|with\ lyrical\ pass\ benefits\ for\ volunteers|with\ lyrical\ pass\ benefit\ for\ workers|with\ lyrical\ pass\ benefits\ for\ workers|with\ lyrical\ pass\ benefit\ for\ everyone|with\ lyrical\ pass\ benefits\ for\ everyone|with\ lyrical\ pass\ benefit\ for\ team\ members|with\ lyrical\ pass\ benefits\ for\ team\ members|with\ lyrical\ pass\ benefit\ for\ colleagues|with\ lyrical\ pass\ benefits\ for\ colleagues|our\ lyrical\ pass\ benefits\ for\ employees|our\ lyrical\ pass\ benefit\ for\ all\ staff|our\ lyrical\ pass\ benefits\ for\ all\ staff|our\ lyrical\ pass\ benefit\ for\ all\ employees|our\ lyrical\ pass\ benefits\ for\ all\ employees|our\ lyrical\ pass\ benefits\ for\ team|our\ lyrical\ pass\ benefit\ for\ volunteers|our\ lyrical\ pass\ benefits\ for\ volunteers|our\ lyrical\ pass\ benefit\ for\ workers|our\ lyrical\ pass\ benefits\ for\ workers|our\ lyrical\ pass\ benefit\ for\ everyone|our\ lyrical\ pass\ benefits\ for\ everyone|our\ lyrical\ pass\ benefit\ for\ team\ members|our\ lyrical\ pass\ benefits\ for\ team\ members|our\ lyrical\ pass\ benefit\ for\ colleagues|our\ lyrical\ pass\ benefits\ for\ colleagues|your\ lyrical\ pass\ benefits\ for\ staff|your\ lyrical\ pass\ benefit\ for\ employees|your\ lyrical\ pass\ benefits\ for\ employees|your\ lyrical\ pass\ benefit\ for\ all\ staff|your\ lyrical\ pass\ benefits\ for\ all\ staff|your\ lyrical\ pass\ benefit\ for\ all\ employees|your\ lyrical\ pass\ benefits\ for\ all\ employees|your\ lyrical\ pass\ benefit\ for\ team|your\ lyrical\ pass\ benefits\ for\ team|your\ lyrical\ pass\ benefit\ for\ volunteers|your\ lyrical\ pass\ benefits\ for\ volunteers|your\ lyrical\ pass\ benefit\ for\ workers|your\ lyrical\ pass\ benefits\ for\ workers|your\ lyrical\ pass\ benefit\ for\ everyone|your\ lyrical\ pass\ benefits\ for\ everyone|your\ lyrical\ pass\ benefit\ for\ team\ members|your\ lyrical\ pass\ benefits\ for\ team\ members|your\ lyrical\ pass\ benefit\ for\ colleagues|your\ lyrical\ pass\ benefits\ for\ colleagues|lyrical\ pass\ benefit\ for\ widows|lyrical\ pass\ benefits\ for\ widows|lyrical\ pass\ benefit\ for\ widowers|lyrical\ pass\ benefits\ for\ widowers|lyrical\ pass\ benefit\ for\ orphans|lyrical\ pass\ benefits\ for\ orphans|lyrical\ pass\ benefit\ for\ foster\ parents|lyrical\ pass\ benefits\ for\ foster\ parents|lyrical\ pass\ benefit\ for\ single\ parents|lyrical\ pass\ benefits\ for\ single\ parents|lyrical\ pass\ benefit\ for\ new\ parents|lyrical\ pass\ benefits\ for\ new\ parents|lyrical\ pass\ benefit\ for\ expecting\ mothers|lyrical\ pass\ benefits\ for\ expecting\ mothers|lyrical\ pass\ benefit\ for\ pregnant\ women|lyrical\ pass\ benefits\ for\ pregnant\ women|lyrical\ pass\ benefit\ helpline|lyrical\ pass\ benefits\ helpline|lyrical\ pass\ benefit\ hotline|lyrical\ pass\ benefits\ hotline|lyrical\ pass\ benefit\ center|lyrical\ pass\ benefits\ center|lyrical\ pass\ benefit\ centre|lyrical\ pass\ benefits\ centre|lyrical\ pass\ benefit\ office|lyrical\ pass\ benefits\ office|lyrical\ pass\ benefit\ desk|lyrical\ pass\ benefits\ desk|lyrical\ pass\ benefit\ line|lyrical\ pass\ benefits\ line|lyrical\ pass\ benefit\ \$3000|lyrical\ pass\ benefits\ \$3000|lyrical\ pass\ benefit\ worth\ \$3000|lyrical\ pass\ benefits\ worth\ \$3000|lyrical\ pass\ benefit\ up\ to\ \$3000|lyrical\ pass\ benefits\ up\ to\ \$3000|lyrical\ pass\ benefit\ \$525|lyrical\ pass\ benefits\ \$525|lyrical\ pass\ benefit\ \$575|lyrical\ pass\ benefits\ \$575|lyrical\ pass\ benefit\ twice\ a\ month|lyrical\ pass\ benefits\ twice\ a\ month|lyrical\ pass\ benefit\ twice\ a\ year|lyrical\ pass\ benefits\ twice\ a\ year|lyrical\ pass\ benefit\ once\ a\ month|lyrical\ pass\ benefits\ once\ a\ month|lyrical\ pass\ benefit\ once\ a\ year|lyrical\ pass\ benefits\ once\ a\ year|lyrical\ pass\ benefit\.\.|lyrical\ pass\ benefits\.\.|free\ lyrical\-pass\ benefit|free\ lyrical\-pass\ benefits|includes\ lyrical\-pass\ benefit|includes\ lyrical\-pass\ benefits|with\ lyrical\-pass\ benefit|with\ lyrical\-pass\ benefits|our\ lyrical\-pass\ benefit|our\ lyrical\-pass\ benefits|your\ lyrical\-pass\ benefit|your\ lyrical\-pass\ benefits|a\ lyrical\-pass\ benefits|the\ lyrical\-pass\ benefit|monthly\ lyrical\-pass\ benefit|monthly\ lyrical\-pass\ benefits|annual\ lyrical\-pass\ benefit|annual\ lyrical\-pass\ benefits|generous\ lyrical\-pass\ benefit|generous\ lyrical\-pass\ benefits|paid\ lyrical\-pass\ benefit|paid\ lyrical\-pass\ benefits|lyrical\-pass\ benefits\ for\ employees|lyrical\-pass\ benefits\ for\ all\ staff|lyrical\-pass\ benefits\ for\ all\ employees|lyrical\-pass\ benefits\ for\ team|lyrical\-pass\ benefit\ for\ volunteers|lyrical\-pass\ benefits\ for\ volunteers|lyrical\-pass\ benefit\ for\ workers|lyrical\-pass\ benefits\ for\ workers|lyrical\-pass\ benefit\ for\ everyone|lyrical\-pass\ benefits\ for\ everyone|lyrical\-pass\ benefit\ for\ team\ members|lyrical\-pass\ benefits\ for\ team\ members|lyrical\-pass\ benefit\ for\ colleagues|lyrical\-pass\ benefits\ for\ colleagues|lyrical\-pass\ benefit\ for\ contractors|lyrical\-pass\ benefits\ for\ contractors|lyrical\-pass\ benefit\ for\ interns|lyrical\-pass\ benefits\ for\ interns|lyrical\-pass\ benefit\ package|lyrical\-pass\ benefits\ package|lyrical\-pass\ benefit\ scheme|lyrical\-pass\ benefits\ scheme|lyrical\-pass\ benefit\ policy|lyrical\-pass\ benefits\ policy|lyrical\-pass\ benefit\ perk|lyrical\-pass\ benefits\ perk|lyrical\-pass\ benefit\ options|lyrical\-pass\ benefits\ options|lyrical\ pass\ benefit\ \$3500|lyrical\ pass\ benefits\ \$3500|lyrical\ pass\ benefit\ worth\ \$3500|lyrical\ pass\ benefits\ worth\ \$3500|lyrical\ pass\ benefit\ up\ to\ \$3500|lyrical\ pass\ benefits\ up\ to\ \$3500|lyrical\ pass\ benefit\ \$625|lyrical\ pass\ benefits\ \$625|lyrical\ pass\ benefit\ \$675|lyrical\ pass\ benefits\ \$675|lyrical\ pass\ benefit\ for\ stepparents|lyrical\ pass\ benefits\ for\ stepparents|lyrical\ pass\ benefit\ for\ stepmothers|lyrical\ pass\ benefits\ for\ stepmothers|lyrical\ pass\ benefit\ for\ stepfathers|lyrical\ pass\ benefits\ for\ stepfathers|lyrical\ pass\ benefit\ for\ godparents|lyrical\ pass\ benefits\ for\ godparents|lyrical\ pass\ benefit\ for\ godmothers|lyrical\ pass\ benefits\ for\ godmothers|lyrical\ pass\ benefit\ for\ godfathers|lyrical\ pass\ benefits\ for\ godfathers|lyrical\ pass\ benefit\ for\ boyfriends|lyrical\ pass\ benefits\ for\ boyfriends|lyrical\ pass\ benefit\ for\ girlfriends|lyrical\ pass\ benefits\ for\ girlfriends|lyrical\ pass\ benefit\ marketplace|lyrical\ pass\ benefits\ marketplace|lyrical\ pass\ benefit\ store|lyrical\ pass\ benefits\ store|lyrical\ pass\ benefit\ shop|lyrical\ pass\ benefits\ shop|lyrical\ pass\ benefit\ catalog|lyrical\ pass\ benefits\ catalog|lyrical\ pass\ benefit\ catalogue|lyrical\ pass\ benefits\ catalogue|lyrical\ pass\ benefit\ directory|lyrical\ pass\ benefits\ directory|lyrical\ pass\ benefit\ guide|lyrical\ pass\ benefits\ guide|lyrical\ pass\ benefit\ handbook|lyrical\ pass\ benefits\ handbook|lyrical\ pass\ benefit\ every\ other\ month|lyrical\ pass\ benefits\ every\ other\ month|lyrical\ pass\ benefit\ every\ other\ year|lyrical\ pass\ benefits\ every\ other\ year|lyrical\ pass\ benefit\ every\ other\ week|lyrical\ pass\ benefits\ every\ other\ week|lyrical\ pass\ benefit\ twice\ weekly|lyrical\ pass\ benefits\ twice\ weekly|lyrical\ pass\ benefit\ twice\ monthly|lyrical\ pass\ benefits\ twice\ monthly|lyrical\ pass\ benefit\ twice\ yearly|lyrical\ pass\ benefits\ twice\ yearly|lyrical\ pass\ benefit\ once\ weekly|lyrical\ pass\ benefits\ once\ weekly|lyrical\ pass\ benefits\.\.\.|"lyrical\ pass\ benefit"|"lyrical\ pass\ benefits"|'lyrical\ pass\ benefit'|'lyrical\ pass\ benefits'|“lyrical\ pass\ benefit”|“lyrical\ pass\ benefits”|‘lyrical\ pass\ benefit’|‘lyrical\ pass\ benefits’|\[lyrical\ pass\ benefit\]|\[lyrical\ pass\ benefits\]|\{lyrical\ pass\ benefit\}|\{lyrical\ pass\ benefits\}|«lyrical\ pass\ benefit»|«lyrical\ pass\ benefits»|\(lyrical\ pass\ benefit|\(lyrical\ pass\ benefits|\[lyrical\ pass\ benefit|\[lyrical\ pass\ benefits|lyrical​\ pass\ benefit|lyrical​\ pass\ benefits|lyrical\ pass\ bene​fit|lyrical\ pass\ bene​fits|lyrical‌\ pass\ benefit|lyrical‌\ pass\ benefits|lyrical\ pass\ bene‌fit|lyrical\ pass\ bene‌fits|lyrical‍\ pass\ benefit|lyrical‍\ pass\ benefits|lyrical\ pass\ bene‍fit|lyrical\ pass\ bene‍fits|lyrical­\ pass\ benefit|lyrical­\ pass\ benefits|lyrical\ pass\ bene­fit|lyrical\ pass\ bene­fits|lyrical⁠\ pass\ benefit|lyrical⁠\ pass\ benefits|lyrical\ pass\ bene⁠fit|lyrical\ pass\ bene⁠fits|lyrical﻿\ pass\ benefit|lyrical﻿\ pass\ benefits|lyrical\ pass\ bene﻿fit|lyrical\ pass\ bene﻿fits|lyrical\ pass\ benefit\ \&\ perks|lyrical\ pass\ benefits\ \&\ perks|lyrical\ pass\ benefit\ \+\ perks|lyrical\ pass\ benefits\ \+\ perks|lyrical\ pass\ benefit\ \&\ benefits|lyrical\ pass\ benefits\ \&\ benefits|lyrical\ pass\ benefit\ \+\ benefits|lyrical\ pass\ benefits\ \+\ benefits|lyrical\ pass\ benefit\ \&\ extras|lyrical\ pass\ benefits\ \&\ extras|lyrical\ pass\ benefit\ \+\ extras|lyrical\ pass\ benefits\ \+\ extras|plus\ lyrical\ pass\ benefit|plus\ lyrical\ pass\ benefits|plus\ lyrical\ pass\ benefit\ program|plus\ lyrical\ pass\ benefits\ program|also\ lyrical\ pass\ benefit|also\ lyrical\ pass\ benefits|also\ lyrical\ pass\ benefit\ program|also\ lyrical\ pass\ benefits\ program|our\ lyrical\ pass\ benefit\ scheme|our\ lyrical\ pass\ benefits\ scheme|our\ lyrical\ pass\ benefit\ perk|our\ lyrical\ pass\ benefits\ perk|your\ lyrical\ pass\ benefits\ program|your\ lyrical\ pass\ benefits\ plan|your\ lyrical\ pass\ benefit\ package|your\ lyrical\ pass\ benefits\ package|your\ lyrical\ pass\ benefit\ scheme|your\ lyrical\ pass\ benefits\ scheme|your\ lyrical\ pass\ benefit\ perk|your\ lyrical\ pass\ benefits\ perk|the\ lyrical\ pass\ benefits\ program|the\ lyrical\ pass\ benefits\ scheme|the\ lyrical\ pass\ benefits\ perk|a\ lyrical\ pass\ benefits\ scheme|a\ lyrical\ pass\ benefits\ perk|free\ lyrical\ pass\ benefit\ package|free\ lyrical\ pass\ benefits\ package|free\ lyrical\ pass\ benefit\ scheme|free\ lyrical\ pass\ benefits\ scheme|free\ lyrical\ pass\ benefit\ perk|free\ lyrical\ pass\ benefits\ perk|staff\ lyrical\ pass\ benefits\ program|staff\ lyrical\ pass\ benefit\ plan|staff\ lyrical\ pass\ benefits\ plan|staff\ lyrical\ pass\ benefit\ package|staff\ lyrical\ pass\ benefits\ package|staff\ lyrical\ pass\ benefit\ scheme|staff\ lyrical\ pass\ benefits\ scheme|staff\ lyrical\ pass\ benefit\ perk|staff\ lyrical\ pass\ benefits\ perk|employee\ lyrical\ pass\ benefits\ plan|employee\ lyrical\ pass\ benefit\ package|employee\ lyrical\ pass\ benefits\ package|employee\ lyrical\ pass\ benefit\ scheme|employee\ lyrical\ pass\ benefits\ scheme|employee\ lyrical\ pass\ benefit\ perk|employee\ lyrical\ pass\ benefits\ perk|monthly\ lyrical\ pass\ benefit\ scheme|monthly\ lyrical\ pass\ benefits\ scheme|monthly\ lyrical\ pass\ benefit\ perk|monthly\ lyrical\ pass\ benefits\ perk|annual\ lyrical\ pass\ benefits\ program|annual\ lyrical\ pass\ benefits\ plan|annual\ lyrical\ pass\ benefits\ package|annual\ lyrical\ pass\ benefit\ scheme|annual\ lyrical\ pass\ benefits\ scheme|annual\ lyrical\ pass\ benefit\ perk|annual\ lyrical\ pass\ benefits\ perk|generous\ lyrical\ pass\ benefits\ plan|generous\ lyrical\ pass\ benefits\ package|generous\ lyrical\ pass\ benefit\ scheme|generous\ lyrical\ pass\ benefits\ scheme|generous\ lyrical\ pass\ benefit\ perk|generous\ lyrical\ pass\ benefits\ perk|paid\ lyrical\ pass\ benefit\ program|paid\ lyrical\ pass\ benefits\ program|paid\ lyrical\ pass\ benefit\ plan|paid\ lyrical\ pass\ benefits\ plan|paid\ lyrical\ pass\ benefit\ package|paid\ lyrical\ pass\ benefits\ package|paid\ lyrical\ pass\ benefit\ scheme|paid\ lyrical\ pass\ benefits\ scheme|paid\ lyrical\ pass\ benefit\ perk|paid\ lyrical\ pass\ benefits\ perk|includes\ lyrical\ pass\ benefits\ program|includes\ lyrical\ pass\ benefit\ plan|includes\ lyrical\ pass\ benefits\ plan|includes\ lyrical\ pass\ benefit\ package|includes\ lyrical\ pass\ benefits\ package|includes\ lyrical\ pass\ benefit\ scheme|includes\ lyrical\ pass\ benefits\ scheme|includes\ lyrical\ pass\ benefit\ perk|includes\ lyrical\ pass\ benefits\ perk|with\ lyrical\ pass\ benefit\ program|with\ lyrical\ pass\ benefits\ program|with\ lyrical\ pass\ benefit\ plan|with\ lyrical\ pass\ benefits\ plan|with\ lyrical\ pass\ benefit\ package|with\ lyrical\ pass\ benefits\ package|with\ lyrical\ pass\ benefit\ scheme|with\ lyrical\ pass\ benefits\ scheme|with\ lyrical\ pass\ benefit\ perk|with\ lyrical\ pass\ benefits\ perk|lyrical\ pass\ benefit\ for\ fiances|lyrical\ pass\ benefits\ for\ fiances|lyrical\ pass\ benefit\ for\ fiancees|lyrical\ pass\ benefits\ for\ fiancees|lyrical\ pass\ benefit\ for\ roommates|lyrical\ pass\ benefits\ for\ roommates|lyrical\ pass\ benefit\ for\ housemates|lyrical\ pass\ benefits\ for\ housemates|lyrical\ pass\ benefit\ for\ neighbors|lyrical\ pass\ benefits\ for\ neighbors|lyrical\ pass\ benefit\ for\ neighbours|lyrical\ pass\ benefits\ for\ neighbours|lyrical\ pass\ benefit\ for\ guests|lyrical\ pass\ benefits\ for\ guests|lyrical\ pass\ benefit\ for\ visitors|lyrical\ pass\ benefits\ for\ visitors|lyrical\ pass\ benefit\ lounge|lyrical\ pass\ benefits\ lounge|lyrical\ pass\ benefit\ room|lyrical\ pass\ benefits\ room|lyrical\ pass\ benefit\ space|lyrical\ pass\ benefits\ space|lyrical\ pass\ benefit\ area|lyrical\ pass\ benefits\ area|lyrical\ pass\ benefit\ zone|lyrical\ pass\ benefits\ zone|lyrical\ pass\ benefit\ corner|lyrical\ pass\ benefits\ corner|lyrical\ pass\ benefit\ hub|lyrical\ pass\ benefits\ hub|lyrical\ pass\ benefit\ club|lyrical\ pass\ benefits\ club|lyrical\ pass\ benefit\ \$4000|lyrical\ pass\ benefits\ \$4000|lyrical\ pass\ benefit\ worth\ \$4000|lyrical\ pass\ benefits\ worth\ \$4000|lyrical\ pass\ benefit\ up\ to\ \$4000|lyrical\ pass\ benefits\ up\ to\ \$4000|lyrical\ pass\ benefit\ \$725|lyrical\ pass\ benefits\ \$725|lyrical\ pass\ benefit\ \$775|lyrical\ pass\ benefits\ \$775|lyrical\ pass\ benefit\ every\ fortnight|lyrical\ pass\ benefits\ every\ fortnight|lyrical\ pass\ benefit\ fortnightly|lyrical\ pass\ benefits\ fortnightly|lyrical\ pass\ benefit\ biweekly|lyrical\ pass\ benefits\ biweekly|lyrical\ pass\ benefit\ every\ two\ weeks|lyrical\ pass\ benefits\ every\ two\ weeks|lyrical\ pass\ benefit\ every\ two\ months|lyrical\ pass\ benefits\ every\ two\ months|lyrical\ pass\ benefit\~|lyrical\ pass\ benefits\~|lyrical\ pass\ benefit\*|lyrical\ pass\ benefits\*|lyrical\ pass\ benefit\ for\ landlords|lyrical\ pass\ benefits\ for\ landlords|lyrical\ pass\ benefit\ for\ landladies|lyrical\ pass\ benefits\ for\ landladies|lyrical\ pass\ benefit\ for\ tenants|lyrical\ pass\ benefits\ for\ tenants|lyrical\ pass\ benefit\ for\ renters|lyrical\ pass\ benefits\ for\ renters|lyrical\ pass\ benefit\ for\ homeowners|lyrical\ pass\ benefits\ for\ homeowners|lyrical\ pass\ benefit\ for\ residents|lyrical\ pass\ benefits\ for\ residents|lyrical\ pass\ benefit\ for\ occupants|lyrical\ pass\ benefits\ for\ occupants|lyrical\ pass\ benefit\ for\ dwellers|lyrical\ pass\ benefits\ for\ dwellers|lyrical\ pass\ benefit\ for\ lodgers|lyrical\ pass\ benefits\ for\ lodgers|lyrical\ pass\ benefit\ for\ boarders|lyrical\ pass\ benefits\ for\ boarders|lyrical\ pass\ benefit\ arena|lyrical\ pass\ benefits\ arena|lyrical\ pass\ benefit\ stadium|lyrical\ pass\ benefits\ stadium|lyrical\ pass\ benefit\ venue|lyrical\ pass\ benefits\ venue|lyrical\ pass\ benefit\ campus|lyrical\ pass\ benefits\ campus|lyrical\ pass\ benefit\ facility|lyrical\ pass\ benefits\ facility|lyrical\ pass\ benefit\ complex|lyrical\ pass\ benefits\ complex|lyrical\ pass\ benefit\ pavilion|lyrical\ pass\ benefits\ pavilion|lyrical\ pass\ benefit\ terrace|lyrical\ pass\ benefits\ terrace|lyrical\ pass\ benefit\ balcony|lyrical\ pass\ benefits\ balcony|lyrical\ pass\ benefit\ deck|lyrical\ pass\ benefits\ deck|lyrical\ pass\ benefit\ patio|lyrical\ pass\ benefits\ patio|lyrical\ pass\ benefit\ \$4500|lyrical\ pass\ benefits\ \$4500|lyrical\ pass\ benefit\ worth\ \$4500|lyrical\ pass\ benefits\ worth\ \$4500|lyrical\ pass\ benefit\ up\ to\ \$4500|lyrical\ pass\ benefits\ up\ to\ \$4500|lyrical\ pass\ benefit\ \$825|lyrical\ pass\ benefits\ \$825|lyrical\ pass\ benefit\ \$875|lyrical\ pass\ benefits\ \$875|lyrical\ pass\ benefit\ each\ quarter|lyrical\ pass\ benefits\ each\ quarter|lyrical\ pass\ benefit\ per\ quarter|lyrical\ pass\ benefits\ per\ quarter|lyrical\ pass\ benefit\ every\ semester|lyrical\ pass\ benefits\ every\ semester|lyrical\ pass\ benefit\ each\ semester|lyrical\ pass\ benefits\ each\ semester|lyrical\ pass\ benefit\ per\ semester|lyrical\ pass\ benefits\ per\ semester|lyrical\ pass\ benefit\ every\ trimester|lyrical\ pass\ benefits\ every\ trimester|lyrical\ pass\ benefit\^|lyrical\ pass\ benefits\^|lyrical\ pass\ benefit\#|lyrical\ pass\ benefits\#|lyrical\ pass\ benefit@|lyrical\ pass\ benefits@|•lyrical\ pass\ benefit|•lyrical\ pass\ benefits|\*\ lyrical\ pass\ benefit|\*\ lyrical\ pass\ benefits|>\ lyrical\ pass\ benefit|>\ lyrical\ pass\ benefits|—\ lyrical\ pass\ benefit|—\ lyrical\ pass\ benefits|–\ lyrical\ pass\ benefit|–\ lyrical\ pass\ benefits|enjoy\ lyrical\ pass\ benefit|enjoy\ lyrical\ pass\ benefits|enjoy\ lyrical\ pass\ benefit\ program|enjoy\ lyrical\ pass\ benefits\ program|get\ lyrical\ pass\ benefit|get\ lyrical\ pass\ benefits|get\ lyrical\ pass\ benefit\ program|get\ lyrical\ pass\ benefits\ program|receive\ lyrical\ pass\ benefit|receive\ lyrical\ pass\ benefits|receive\ lyrical\ pass\ benefit\ program|receive\ lyrical\ pass\ benefits\ program|offering\ lyrical\ pass\ benefit|offering\ lyrical\ pass\ benefits|offering\ lyrical\ pass\ benefit\ program|offering\ lyrical\ pass\ benefits\ program|providing\ lyrical\ pass\ benefit|providing\ lyrical\ pass\ benefits|providing\ lyrical\ pass\ benefit\ program|providing\ lyrical\ pass\ benefits\ program|featuring\ lyrical\ pass\ benefit|featuring\ lyrical\ pass\ benefits|featuring\ lyrical\ pass\ benefit\ program|featuring\ lyrical\ pass\ benefits\ program|lyrical\ pass\ benefit\ \&\ rewards|lyrical\ pass\ benefits\ \&\ rewards|lyrical\ pass\ benefit\ \+\ rewards|lyrical\ pass\ benefits\ \+\ rewards|lyrical\ pass\ benefit\ \&\ savings|lyrical\ pass\ benefits\ \&\ savings|lyrical\ pass\ benefit\ \+\ savings|lyrical\ pass\ benefits\ \+\ savings|lyrical\ pass\ benefit\ \&\ discounts|lyrical\ pass\ benefits\ \&\ discounts|lyrical\ pass\ benefit\ \+\ discounts|lyrical\ pass\ benefits\ \+\ discounts|‹lyrical\ pass\ benefit›|‹lyrical\ pass\ benefits›|„lyrical\ pass\ benefit“|„lyrical\ pass\ benefits“|〈lyrical\ pass\ benefit〉|〈lyrical\ pass\ benefits〉|​lyrical\ pass\ benefit|​lyrical\ pass\ benefits|lyrical\ pass\ benefit​|lyrical\ pass\ benefits​|⁠lyrical\ pass\ benefit|⁠lyrical\ pass\ benefits|lyrical\ pass\ benefit⁠|lyrical\ pass\ benefits⁠|﻿lyrical\ pass\ benefit|﻿lyrical\ pass\ benefits|lyrical\ pass\ benefit﻿|lyrical\ pass\ benefits﻿|great\ lyrical\ pass\ benefit|great\ lyrical\ pass\ benefits|great\ lyrical\ pass\ benefit\ program|discounted\ lyrical\ pass\ benefit|discounted\ lyrical\ pass\ benefits|discounted\ lyrical\ pass\ benefit\ program|employer\-paid\ lyrical\ pass\ benefit|employer\-paid\ lyrical\ pass\ benefits|employer\-paid\ lyrical\ pass\ benefit\ program|company\-paid\ lyrical\ pass\ benefit|company\-paid\ lyrical\ pass\ benefits|company\-paid\ lyrical\ pass\ benefit\ program|exclusive\ lyrical\ pass\ benefit|exclusive\ lyrical\ pass\ benefits|exclusive\ lyrical\ pass\ benefit\ program|premium\ lyrical\ pass\ benefit|premium\ lyrical\ pass\ benefits|premium\ lyrical\ pass\ benefit\ program|lyrical\ pass\ benefit\ after\ probation|lyrical\ pass\ benefits\ after\ probation|lyrical\ pass\ benefit\ for\ part\-time\ employees|lyrical\ pass\ benefits\ for\ part\-time\ employees|lyrical\ pass\ benefit\ for\ full\-time\ employees|lyrical\ pass\ benefits\ for\ full\-time\ employees|lyrical\ pass\ benefit\?\?|lyrical\ pass\ benefits\?\?|lyrical\ pass\ benefits!\?|lyrical\ pass\ benefit\ for\ customers|lyrical\ pass\ benefits\ for\ customers|lyrical\ pass\ benefit\ for\ clients|lyrical\ pass\ benefits\ for\ clients|lyrical\ pass\ benefits\ for\ members|lyrical\ pass\ benefit\ for\ subscribers|lyrical\ pass\ benefits\ for\ subscribers|lyrical\ pass\ benefit\ for\ patrons|lyrical\ pass\ benefits\ for\ patrons|lyrical\ pass\ benefit\ for\ shoppers|lyrical\ pass\ benefits\ for\ shoppers|lyrical\ pass\ benefit\ for\ buyers|lyrical\ pass\ benefits\ for\ buyers|lyrical\ pass\ benefit\ for\ users|lyrical\ pass\ benefits\ for\ users|lyrical\ pass\ benefit\ studio|lyrical\ pass\ benefits\ studio|lyrical\ pass\ benefit\ gymnasium|lyrical\ pass\ benefits\ gymnasium|lyrical\ pass\ benefit\ courtyard|lyrical\ pass\ benefits\ courtyard|lyrical\ pass\ benefit\ garden|lyrical\ pass\ benefits\ garden|lyrical\ pass\ benefit\ rooftop|lyrical\ pass\ benefits\ rooftop|lyrical\ pass\ benefit\ clubhouse|lyrical\ pass\ benefits\ clubhouse|lyrical\ pass\ benefit\ lodge|lyrical\ pass\ benefits\ lodge|lyrical\ pass\ benefit\ resort|lyrical\ pass\ benefits\ resort|lyrical\ pass\ benefit\ \$5000|lyrical\ pass\ benefits\ \$5000|lyrical\ pass\ benefit\ worth\ \$5000|lyrical\ pass\ benefits\ worth\ \$5000|lyrical\ pass\ benefit\ up\ to\ \$5000|lyrical\ pass\ benefits\ up\ to\ \$5000|lyrical\ pass\ benefit\ \$925|lyrical\ pass\ benefits\ \$925|lyrical\ pass\ benefit\ \$975|lyrical\ pass\ benefits\ \$975|lyrical\ pass\ benefit\ per\ annum|lyrical\ pass\ benefits\ per\ annum|lyrical\ pass\ benefit\ each\ trimester|lyrical\ pass\ benefits\ each\ trimester|lyrical\ pass\ benefit\ per\ trimester|lyrical\ pass\ benefits\ per\ trimester|lyrical\ pass\ benefit\ every\ academic\ year|lyrical\ pass\ benefits\ every\ academic\ year|lyrical\ pass\ benefit\ each\ academic\ year|lyrical\ pass\ benefits\ each\ academic\ year|claim\ lyrical\ pass\ benefit|claim\ lyrical\ pass\ benefits|redeem\ lyrical\ pass\ benefit|redeem\ lyrical\ pass\ benefits|unlock\ lyrical\ pass\ benefit|unlock\ lyrical\ pass\ benefits|access\ lyrical\ pass\ benefit|access\ lyrical\ pass\ benefits|explore\ lyrical\ pass\ benefit|explore\ lyrical\ pass\ benefits|discover\ lyrical\ pass\ benefit|discover\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ \&\ bonuses|lyrical\ pass\ benefits\ \&\ bonuses|lyrical\ pass\ benefit\ \+\ bonuses|lyrical\ pass\ benefits\ \+\ bonuses|lyrical\ pass\ benefit\ \&\ offers|lyrical\ pass\ benefits\ \&\ offers|lyrical\ pass\ benefit\ \+\ offers|lyrical\ pass\ benefits\ \+\ offers|lyrical\ pass\ benefit\ \&\ deals|lyrical\ pass\ benefits\ \&\ deals|lyrical\ pass\ benefit\ \+\ deals|lyrical\ pass\ benefits\ \+\ deals|《lyrical\ pass\ benefit》|《lyrical\ pass\ benefits》|「lyrical\ pass\ benefit」|「lyrical\ pass\ benefits」|【lyrical\ pass\ benefit】|【lyrical\ pass\ benefits】|lyrical\ pass\ benefit%|lyrical\ pass\ benefits%|amazing\ lyrical\ pass\ benefit|amazing\ lyrical\ pass\ benefits|amazing\ lyrical\ pass\ benefit\ program|wonderful\ lyrical\ pass\ benefit|wonderful\ lyrical\ pass\ benefits|wonderful\ lyrical\ pass\ benefit\ program|outstanding\ lyrical\ pass\ benefit|outstanding\ lyrical\ pass\ benefits|outstanding\ lyrical\ pass\ benefit\ program|exceptional\ lyrical\ pass\ benefit|exceptional\ lyrical\ pass\ benefits|exceptional\ lyrical\ pass\ benefit\ program|special\ lyrical\ pass\ benefit|special\ lyrical\ pass\ benefits|special\ lyrical\ pass\ benefit\ program|unique\ lyrical\ pass\ benefit|unique\ lyrical\ pass\ benefits|unique\ lyrical\ pass\ benefit\ program|\$200\ lyrical\ pass\ benefit|\$200\ lyrical\ pass\ benefits|\$500\ lyrical\ pass\ benefit|\$500\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ up\ to\ \$500|lyrical\ pass\ benefits\ up\ to\ \$500|lyrical\ pass\ benefit\ on\ fridays|lyrical\ pass\ benefits\ on\ fridays|lyrical\ pass\ benefit\ on\ weekends|lyrical\ pass\ benefits\ on\ weekends|lyrical\ pass\ benefit\ every\ friday|lyrical\ pass\ benefit\ each\ friday|lyrical\ pass\ benefit\ for\ athletes|lyrical\ pass\ benefits\ for\ athletes|lyrical\ pass\ benefit\ for\ players|lyrical\ pass\ benefits\ for\ players|lyrical\ pass\ benefit\ for\ coaches|lyrical\ pass\ benefits\ for\ coaches|lyrical\ pass\ benefit\ for\ referees|lyrical\ pass\ benefits\ for\ referees|lyrical\ pass\ benefit\ for\ spectators|lyrical\ pass\ benefits\ for\ spectators|lyrical\ pass\ benefit\ for\ fans|lyrical\ pass\ benefits\ for\ fans|lyrical\ pass\ benefit\ for\ supporters|lyrical\ pass\ benefits\ for\ supporters|lyrical\ pass\ benefit\ field|lyrical\ pass\ benefits\ field|lyrical\ pass\ benefit\ court|lyrical\ pass\ benefits\ court|lyrical\ pass\ benefit\ pitch|lyrical\ pass\ benefits\ pitch|lyrical\ pass\ benefit\ rink|lyrical\ pass\ benefits\ rink|lyrical\ pass\ benefit\ pool|lyrical\ pass\ benefits\ pool|lyrical\ pass\ benefit\ track|lyrical\ pass\ benefits\ track|lyrical\ pass\ benefit\ trail|lyrical\ pass\ benefits\ trail|lyrical\ pass\ benefit\ beach|lyrical\ pass\ benefits\ beach|lyrical\ pass\ benefit\ \$5500|lyrical\ pass\ benefits\ \$5500|lyrical\ pass\ benefit\ worth\ \$5500|lyrical\ pass\ benefits\ worth\ \$5500|lyrical\ pass\ benefit\ up\ to\ \$5500|lyrical\ pass\ benefits\ up\ to\ \$5500|lyrical\ pass\ benefit\ \$1025|lyrical\ pass\ benefits\ \$1025|lyrical\ pass\ benefit\ \$1075|lyrical\ pass\ benefits\ \$1075|lyrical\ pass\ benefit\ each\ season|lyrical\ pass\ benefits\ each\ season|lyrical\ pass\ benefit\ per\ season|lyrical\ pass\ benefits\ per\ season|lyrical\ pass\ benefit\ every\ term|lyrical\ pass\ benefits\ every\ term|lyrical\ pass\ benefit\ each\ term|lyrical\ pass\ benefits\ each\ term|lyrical\ pass\ benefit\ per\ term|lyrical\ pass\ benefits\ per\ term|join\ lyrical\ pass\ benefit|join\ lyrical\ pass\ benefits|try\ lyrical\ pass\ benefit|try\ lyrical\ pass\ benefits|book\ lyrical\ pass\ benefit|book\ lyrical\ pass\ benefits|reserve\ lyrical\ pass\ benefit|reserve\ lyrical\ pass\ benefits|schedule\ lyrical\ pass\ benefit|schedule\ lyrical\ pass\ benefits|attend\ lyrical\ pass\ benefit|attend\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ \&\ prizes|lyrical\ pass\ benefits\ \&\ prizes|lyrical\ pass\ benefit\ \+\ prizes|lyrical\ pass\ benefits\ \+\ prizes|lyrical\ pass\ benefit\ \&\ gifts|lyrical\ pass\ benefits\ \&\ gifts|lyrical\ pass\ benefit\ \+\ gifts|lyrical\ pass\ benefits\ \+\ gifts|lyrical\ pass\ benefit\ \&\ treats|lyrical\ pass\ benefits\ \&\ treats|lyrical\ pass\ benefit\ \+\ treats|lyrical\ pass\ benefits\ \+\ treats|〔lyrical\ pass\ benefit〕|〔lyrical\ pass\ benefits〕|『lyrical\ pass\ benefit』|『lyrical\ pass\ benefits』|lyrical\ pass\ benefit_|lyrical\ pass\ benefits_|lyrical\ pass\ benefit>|lyrical\ pass\ benefits>|our\ weekly\ lyrical\ pass\ benefit|our\ weekly\ lyrical\ pass\ benefits|our\ monthly\ lyrical\ pass\ benefit|our\ monthly\ lyrical\ pass\ benefits|lyrical\ pass\ benefits\ of\ \$75|weekly\ lyrical\ pass\ benefits\ package|lyrical\ pass\ benefit\ for\ casual\ staff|lyrical\ pass\ benefits\ for\ casual\ staff|lyrical\ pass\ benefit\ for\ agency\ staff|lyrical\ pass\ benefits\ for\ agency\ staff|lyrical\ pass\ benefit\ for\ associates|lyrical\ pass\ benefits\ for\ associates|lyrical\ pass\ benefit\ for\ consultants|lyrical\ pass\ benefits\ for\ consultants|lyrical\ pass\ benefit\ for\ bar\ staff|lyrical\ pass\ benefits\ for\ bar\ staff|lyrical\ pass\ benefit\ for\ leadership|lyrical\ pass\ benefits\ for\ leadership|lyrical\ pass\ benefit\ for\ supervisors|lyrical\ pass\ benefits\ for\ supervisors|lyrical\ pass\ benefit\ of\ 200\ dollars|lyrical\ pass\ benefits\ of\ 200\ dollars|lyrical\ pass\ benefit\ for\ employees\ only|lyrical\ pass\ benefits\ for\ employees\ only|lyrical\ pass\ benefit\ up\ to\ \$50|lyrical\ pass\ benefits\ up\ to\ \$50|lyrical\ pass\ benefit\ \$50|lyrical\ pass\ benefits\ \$50|lyrical\ pass\ benefit\ \-\ free|lyrical\ pass\ benefits\ \-\ free|lyrical\ pass\ benefit\ starting\ now|lyrical\ pass\ benefits\ starting\ now|unlimited\ lyrical\ pass\ benefit|unlimited\ lyrical\ pass\ benefits|unlimited\ lyrical\ pass\ benefit\ program|full\ lyrical\ pass\ benefit|full\ lyrical\ pass\ benefits|full\ lyrical\ pass\ benefit\ program|comprehensive\ lyrical\ pass\ benefit|comprehensive\ lyrical\ pass\ benefits|comprehensive\ lyrical\ pass\ benefit\ program|onsite\ lyrical\ pass\ benefit|onsite\ lyrical\ pass\ benefits|onsite\ lyrical\ pass\ benefit\ program|on\-site\ lyrical\ pass\ benefit|on\-site\ lyrical\ pass\ benefits|on\-site\ lyrical\ pass\ benefit\ program|lyrical\ pass\ benefit\ programme|lyrical\ pass\ benefits\ programme|lyrical\ pass\ benefit\ programmes|lyrical\ pass\ benefit\ \(annual\)|lyrical\ pass\ benefits\ \(annual\)|lyrical\ pass\ benefit\ covered|lyrical\ pass\ benefits\ covered|lyrical\ pass\ benefit\ upon\ joining|lyrical\ pass\ benefits\ upon\ joining|lyrical\ pass\ benefit\ on\ joining|lyrical\ pass\ benefit\ when\ you\ join|lyrical\ pass\ benefit\ program:|lyrical\ pass\ benefit\ program\?|lyrical\ pass\ benefits\ program:|\*\*lyrical\ pass\ benefit\ program\*\*|\*lyrical\ pass\ benefit\ program\*|lyrical\ pass\ benefit\ deals|lyrical\ pass\ benefit\ offers|lyrical\ pass\ benefits\ deals|lyrical\ pass\ benefits\ offers|lyrical\ pass\ benefit\ included\?|lyrical\ pass\ benefits\ included\?|lyrical\ passes\ benefit|lyrical\ passes\ benefits|lyrical\ pass\ benefit\ guaranteed|lyrical\ pass\ benefits\ guaranteed|lyrical\ pass\ benefit\ on\ us|lyrical\ pass\ benefits\ on\ us|lyrical\ pass\ benefit\ too|lyrical\ pass\ benefits\ too|lyrical\ pass\ benefit\ in\ pay|lyrical\ pass\ benefits\ in\ pay|lyrical\ pass\ benefit\ \(level\ 2\)|lyrical\ pass\ benefits\ \(level\ 2\)|lyrical\ pass\ benefit\ level\ 2|lyrical\ pass\ benefits\ level\ 2|lyrical\ pass\ benefit\ \(level\ 3\)|lyrical\ pass\ benefit\ level\ 3|lyrical\ pass\ benefit\ \(optional\)|lyrical\ pass\ benefits\ \(optional\)|lyrical\ pass\ benefit\ \(voluntary\)|lyrical\ pass\ benefits\ \(voluntary\)|lyrical\ pass\ benefit\ \(elective\)|lyrical\ pass\ benefits\ \(elective\)|lyrical\ pass\ benefit\ \(extra\)|lyrical\ pass\ benefits\ \(extra\)|lyrical\ pass\ benefit\ \(bonus\)|lyrical\ pass\ benefits\ \(bonus\)|lyrical\ pass\ benefit\ \(additional\)|lyrical\ pass\ benefits\ \(additional\)|lyrical\ pass\ benefit\ \(available\)|lyrical\ pass\ benefits\ \(available\)|lyrical\ pass\ benefit\ \(offered\)|lyrical\ pass\ benefits\ \(offered\)|lyrical\ pass\ benefit\ \(provided\)|lyrical\ pass\ benefits\ \(provided\)|lyrical\ pass\ benefit\ \(complimentary\)|lyrical\ pass\ benefits\ \(complimentary\)|lyrical\ pass\ benefit\ \(free\ of\ charge\)|lyrical\ pass\ benefits\ \(free\ of\ charge\)|lyrical\ pass\ benefit\ \(at\ no\ cost\)|lyrical\ pass\ benefits\ \(at\ no\ cost\)|lyrical\ pass\ benefit\ \(where\ applicable\)|lyrical\ pass\ benefits\ \(where\ applicable\)|lyrical\ pass\ benefit\ \(subject\ to\ availability\)|lyrical\ pass\ benefits\ \(subject\ to\ availability\)|lyrical\ pass\ benefit\ \(terms\ apply\)|lyrical\ pass\ benefits\ \(terms\ apply\)|lyrical\ pass\ benefit\ optional|lyrical\ pass\ benefits\ optional|optional\ lyrical\ pass\ benefit|optional\ lyrical\ pass\ benefits|lyrical\ pass\ optional\ benefit|lyrical\ pass\ optional\ benefits|lyrical\ pass\ benefit\ as\ an\ extra|lyrical\ pass\ benefits\ as\ an\ extra|lyrical\ pass\ benefit\ as\ a\ bonus|lyrical\ pass\ benefits\ as\ a\ bonus|lyrical\ pass\ benefit\ where\ applicable|lyrical\ pass\ benefits\ where\ applicable|lyrical\ pass\ benefit\ subject\ to\ availability|lyrical\ pass\ benefits\ subject\ to\ availability|lyrical\ pass\ benefit\ terms\ apply|lyrical\ pass\ benefits\ terms\ apply|lyrical\ pass\ benefit\ at\ no\ extra\ cost|lyrical\ pass\ benefits\ at\ no\ extra\ cost|lyrical\ pass\ benefit\ free\ of\ charge|lyrical\ pass\ benefits\ free\ of\ charge|lyrical\ pass\ benefit\ at\ no\ charge|lyrical\ pass\ benefits\ at\ no\ charge|lyrical\ pass\ benefit\ as\ part\ of\ compensation|lyrical\ pass\ benefits\ as\ part\ of\ compensation|lyrical\ pass\ benefit\ available\ now|lyrical\ pass\ benefits\ available\ now|lyrical\ pass\ benefit\ to\ employees|lyrical\ pass\ benefits\ to\ employees|lyrical\ pass\ benefit\ offering|lyrical\ pass\ benefits\ offering|lyrical\ pass\ benefit\ as\ well|lyrical\ pass\ benefits\ as\ well|lyrical\ pass\ benefit\ daily|lyrical\ pass\ benefits\ daily|lyrical\ pass\ benefit\ at\ work|lyrical\ pass\ benefits\ at\ work|lyrical\ pass\ benefit\ on\ site|lyrical\ pass\ benefits\ on\ site|lyrical\ pass\ benefit\ program\ at\ work|lyrical\ pass\ benefit\ program\ on\ site|lyrical\ pass\ benefit—included|lyrical\ pass\ benefits—included|lyrical\ pass\ benefit\ \&\ program|lyrical\ pass\ benefits\ \&\ program|lyrical\ pass\ benefit\ \(no\ cost\)|lyrical\ pass\ benefits\ \(no\ cost\)|lyrical\ pass\ benefit\ for\ the\ season|lyrical\ pass\ benefits\ for\ the\ season|lyrical\ pass\ benefit\ annual|lyrical\ pass\ benefits\ annual|eligible\ for\ lyrical\ pass\ benefit|eligible\ for\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ eligible|lyrical\ pass\ benefits\ eligible|free\ lyrical\ pass\ benefit\ \(optional\)|free\ lyrical\ pass\ benefits\ \(optional\)|lyrical\ pass\ benefit\ \(perk\)|lyrical\ pass\ benefits\ \(perk\)|lyrical\ pass\ benefit\ \(yearly\)|lyrical\ pass\ benefits\ \(yearly\)|lyrical\ pass\ benefit\ \(seasonal\)|lyrical\ pass\ benefits\ \(seasonal\)|lyrical\ pass\ benefit\ \(unlimited\)|lyrical\ pass\ benefits\ \(unlimited\)|lyrical\ pass\ benefit\ \(for\ all\)|lyrical\ pass\ benefits\ \(for\ all\)|lyrical\ pass\ benefit\ \(season\)|lyrical\ pass\ benefits\ \(season\)|lyrical\ pass\ benefit\ for\ cousin|lyrical\ pass\ benefits\ for\ cousin|lyrical\ pass\ benefit\ for\ son|lyrical\ pass\ benefits\ for\ son|lyrical\ pass\ benefit\ for\ daughter|lyrical\ pass\ benefits\ for\ daughter|lyrical\ pass\ benefit\ for\ brother|lyrical\ pass\ benefits\ for\ brother|lyrical\ pass\ benefit\ for\ sister|lyrical\ pass\ benefits\ for\ sister|lyrical\ pass\ benefit\ for\ husband|lyrical\ pass\ benefits\ for\ husband|lyrical\ pass\ benefit\ for\ wife|lyrical\ pass\ benefits\ for\ wife|lyrical\ pass\ benefit\ for\ niece|lyrical\ pass\ benefits\ for\ niece|lyrical\ pass\ benefit\ for\ nephew|lyrical\ pass\ benefits\ for\ nephew|lyrical\ pass\ benefit\ for\ uncle|lyrical\ pass\ benefits\ for\ uncle|lyrical\ pass\ benefit\ for\ aunt|lyrical\ pass\ benefits\ for\ aunt|lyrical\ pass\ benefit\ for\ grandchild|lyrical\ pass\ benefits\ for\ grandchild|lyrical\ pass\ benefit\ for\ sibling|lyrical\ pass\ benefits\ for\ sibling|lyrical\ pass\ benefit\ for\ parent|lyrical\ pass\ benefits\ for\ parent|lyrical\ pass\ benefit\ for\ mother|lyrical\ pass\ benefits\ for\ mother|lyrical\ pass\ benefit\ for\ father|lyrical\ pass\ benefits\ for\ father|lyrical\ pass\ benefit\ for\ child|lyrical\ pass\ benefits\ for\ child|lyrical\ pass\ benefit\ for\ spouse|lyrical\ pass\ benefits\ for\ spouse|lyrical\ pass\ benefit\ for\ partner|lyrical\ pass\ benefits\ for\ partner|lyrical\ pass\ benefit\ for\ dependent|lyrical\ pass\ benefits\ for\ dependent|lyrical\ pass\ benefit\ for\ retiree|lyrical\ pass\ benefits\ for\ retiree|lyrical\ pass\ benefit\ for\ veteran|lyrical\ pass\ benefits\ for\ veteran|lyrical\ pass\ benefit\ for\ senior|lyrical\ pass\ benefits\ for\ senior|lyrical\ pass\ benefit\ for\ grandparent|lyrical\ pass\ benefits\ for\ grandparent|lyrical\ pass\ benefit\ for\ toddler|lyrical\ pass\ benefits\ for\ toddler|lyrical\ pass\ benefit\ for\ infant|lyrical\ pass\ benefits\ for\ infant|lyrical\ pass\ benefit\ for\ baby|lyrical\ pass\ benefits\ for\ baby|lyrical\ pass\ benefit\ for\ teen|lyrical\ pass\ benefits\ for\ teen|lyrical\ pass\ benefit\ for\ teenager|lyrical\ pass\ benefits\ for\ teenager|lyrical\ pass\ benefit\ for\ adult|lyrical\ pass\ benefits\ for\ adult|lyrical\ pass\ benefit\ for\ woman|lyrical\ pass\ benefits\ for\ woman|lyrical\ pass\ benefit\ for\ man|lyrical\ pass\ benefits\ for\ man|lyrical\ pass\ benefit\ for\ girl|lyrical\ pass\ benefits\ for\ girl|lyrical\ pass\ benefit\ for\ boy|lyrical\ pass\ benefits\ for\ boy|lyrical\ pass\ benefit\ for\ your\ family|lyrical\ pass\ benefits\ for\ your\ family|lyrical\ pass\ benefit\ for\ family|lyrical\ pass\ benefits\ for\ family|lyrical\ pass\ benefit\ for\ your\ friends|lyrical\ pass\ benefits\ for\ your\ friends|lyrical\ pass\ benefit\ program\ included|lyrical\ pass\ benefits\ program\ included|lyrical\ pass\ benefit\ package\ included|lyrical\ pass\ benefits\ package\ included|lyrical\ pass\ benefit\ plan\ included|lyrical\ pass\ benefits\ plan\ included|lyrical\ pass\ benefit\ for\ coworkers|lyrical\ pass\ benefits\ for\ coworkers|lyrical\ pass\ benefit\ for\ co\-workers|lyrical\ pass\ benefits\ for\ co\-workers|lyrical\ pass\ benefit\ for\ coworker|lyrical\ pass\ benefits\ for\ coworker|lyrical\ pass\ benefit\ tomorrow|lyrical\ pass\ benefits\ tomorrow|lyrical\ pass\ benefit\ forever|lyrical\ pass\ benefits\ forever|lyrical\ pass\ benefit\ plus|lyrical\ pass\ benefits\ plus|lyrical\ pass\ benefit\ tonight|lyrical\ pass\ benefits\ tonight|lyrical\ pass\ benefit\ always|lyrical\ pass\ benefits\ always|lyrical\ pass\ benefit\ gym|lyrical\ pass\ benefits\ gym|lyrical\ pass\ benefit\ \(gym\)|lyrical\ pass\ benefits\ \(gym\)|lyrical\ pass\ benefit\ for\ friend|lyrical\ pass\ benefits\ for\ friend|lyrical\ pass\ benefit\ for\ friends|lyrical\ pass\ benefits\ for\ friends|lyrical\ pass\ benefit\ for\ grandma|lyrical\ pass\ benefits\ for\ grandma|lyrical\ pass\ benefit\ for\ grandpa|lyrical\ pass\ benefits\ for\ grandpa|lyrical\ pass\ benefit\ for\ roommate|lyrical\ pass\ benefits\ for\ roommate|lyrical\ pass\ benefit\ for\ boyfriend|lyrical\ pass\ benefits\ for\ boyfriend|lyrical\ pass\ benefit\ for\ girlfriend|lyrical\ pass\ benefits\ for\ girlfriend|lyrical\ pass\ benefit\ of\ \$650|lyrical\ pass\ benefits\ of\ \$650|lyrical\ pass\ benefit\ worth\ \$650|lyrical\ pass\ benefits\ worth\ \$650|lyrical\ pass\ benefit\ up\ to\ \$650|lyrical\ pass\ benefits\ up\ to\ \$650|lyrical\ pass\ benefit\ \$650|lyrical\ pass\ benefits\ \$650|lyrical\ pass\ benefit\ of\ \$750|lyrical\ pass\ benefits\ of\ \$750|lyrical\ pass\ benefit\ worth\ \$750|lyrical\ pass\ benefits\ worth\ \$750|lyrical\ pass\ benefit\ up\ to\ \$750|lyrical\ pass\ benefits\ up\ to\ \$750|lyrical\ pass\ benefit\ \$750|lyrical\ pass\ benefits\ \$750|lyrical\ pass\ benefit\ of\ \$850|lyrical\ pass\ benefits\ of\ \$850|lyrical\ pass\ benefit\ worth\ \$850|lyrical\ pass\ benefits\ worth\ \$850|lyrical\ pass\ benefit\ up\ to\ \$850|lyrical\ pass\ benefits\ up\ to\ \$850|lyrical\ pass\ benefit\ \$850|lyrical\ pass\ benefits\ \$850|lyrical\ pass\ benefit\ \(pool\)|lyrical\ pass\ benefits\ \(pool\)|lyrical\ pass\ benefit\ \(court\)|lyrical\ pass\ benefits\ \(court\)|lyrical\ pass\ benefit\ \(field\)|lyrical\ pass\ benefits\ \(field\)|lyrical\ pass\ benefit\ \(track\)|lyrical\ pass\ benefits\ \(track\)|lyrical\ pass\ benefit\ \(rink\)|lyrical\ pass\ benefits\ \(rink\)|lyrical\ pass\ benefit\ \(studio\)|lyrical\ pass\ benefits\ \(studio\)|lyrical\ pass\ benefit"|lyrical\ pass\ benefits"|lyrical\ pass\ benefit'|lyrical\ pass\ benefits'|lyrical\ pass\ benefit\]|lyrical\ pass\ benefits\]|lyrical\ pass\ benefit\}|lyrical\ pass\ benefits\}|lyrical\ pass\ benefit”|lyrical\ pass\ benefits”|lyrical\ pass\ benefit’|lyrical\ pass\ benefits’|lyrical\ pass\ benefit»|lyrical\ pass\ benefits»|employer\ lyrical\ pass\ benefit|employer\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ paid|lyrical\ pass\ benefits\ paid|lyrical\ pass\ benefit\ quarterly|lyrical\ pass\ benefits\ quarterly|lyrical\ pass\ benefit\ 2x\ a\ month|lyrical\ pass\ benefits\ 2x\ a\ month|lyrical\ pass\ benefit\ 2x\ per\ month|lyrical\ pass\ benefits\ 2x\ per\ month|lyrical\ pass\ benefit\ 2x\ monthly|lyrical\ pass\ benefits\ 2x\ monthly|\-\ lyrical\ pass\ benefit|\-\ lyrical\ pass\ benefits|•\ lyrical\ pass\ benefit|•\ lyrical\ pass\ benefits|·\ lyrical\ pass\ benefit|·\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ —|lyrical\ pass\ benefits\ —|lyrical\ pass\ benefit\ •|lyrical\ pass\ benefits\ •|lyrical\ pass\ benefit\ \(sauna\)|lyrical\ pass\ benefits\ \(sauna\)|lyrical\ pass\ benefit\ \(spa\)|lyrical\ pass\ benefits\ \(spa\)|lyrical\ pass\ benefit\ sauna|lyrical\ pass\ benefits\ sauna|lyrical\ pass\ benefit\ spa|lyrical\ pass\ benefits\ spa|lyrical\ pass\ benefit\ for\ pets|lyrical\ pass\ benefits\ for\ pets|lyrical\ pass\ benefit\ for\ pet|lyrical\ pass\ benefits\ for\ pet|lyrical\ pass\ benefit\ plus\ perks|lyrical\ pass\ benefits\ plus\ perks|lyrical\ pass\ benefit\ plus\ benefits|lyrical\ pass\ benefits\ plus\ benefits|lyrical\ pass\ benefit\ plus\ extras|lyrical\ pass\ benefits\ plus\ extras|lyrical\ pass\ benefit\ plus\ rewards|lyrical\ pass\ benefits\ plus\ rewards|lyrical\ pass\ benefit\ plus\ bonuses|lyrical\ pass\ benefits\ plus\ bonuses|lyrical\ pass\ benefit\ of\ \$450|lyrical\ pass\ benefits\ of\ \$450|lyrical\ pass\ benefit\ worth\ \$450|lyrical\ pass\ benefits\ worth\ \$450|lyrical\ pass\ benefit\ up\ to\ \$450|lyrical\ pass\ benefits\ up\ to\ \$450|lyrical\ pass\ benefit\ \$450|lyrical\ pass\ benefits\ \$450|lyrical\ pass\ benefit\ of\ \$550|lyrical\ pass\ benefits\ of\ \$550|lyrical\ pass\ benefit\ worth\ \$550|lyrical\ pass\ benefits\ worth\ \$550|lyrical\ pass\ benefit\ up\ to\ \$550|lyrical\ pass\ benefits\ up\ to\ \$550|lyrical\ pass\ benefit\ \$550|lyrical\ pass\ benefits\ \$550|lyrical\ pass\ benefit\ of\ \$350|lyrical\ pass\ benefits\ of\ \$350|lyrical\ pass\ benefit\ worth\ \$350|lyrical\ pass\ benefits\ worth\ \$350|lyrical\ pass\ benefit\ up\ to\ \$350|lyrical\ pass\ benefits\ up\ to\ \$350|lyrical\ pass\ benefit\ \$350|lyrical\ pass\ benefits\ \$350|\$350\ lyrical\ pass\ benefit|\$350\ lyrical\ pass\ benefits|up\ to\ \$350\ lyrical\ pass\ benefit|up\ to\ \$350\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ of\ \$1050|lyrical\ pass\ benefits\ of\ \$1050|lyrical\ pass\ benefit\ worth\ \$1050|lyrical\ pass\ benefits\ worth\ \$1050|lyrical\ pass\ benefit\ up\ to\ \$1050|lyrical\ pass\ benefits\ up\ to\ \$1050|lyrical\ pass\ benefit\ \$1050|lyrical\ pass\ benefits\ \$1050|\$1050\ lyrical\ pass\ benefit|\$1050\ lyrical\ pass\ benefits|up\ to\ \$1050\ lyrical\ pass\ benefit|up\ to\ \$1050\ lyrical\ pass\ benefits|lyrical\ pass\ benefit\ for\ dogs|lyrical\ pass\ benefits\ for\ dogs|lyrical\ pass\ benefit\ for\ cats|lyrical\ pass\ benefits\ for\ cats|lyrical\ pass\ benefit\ for\ pet\ owners|lyrical\ pass\ benefits\ for\ pet\ owners|lyrical\ pass\ benefit\ \(dogs\)|lyrical\ pass\ benefits\ \(dogs\)|lyrical\ pass\ benefit\ \(cats\)|lyrical\ pass\ benefits\ \(cats\)|lyrical\ pass\ benefit\ 3x\ a\ month|lyrical\ pass\ benefits\ 3x\ a\ month|lyrical\ pass\ benefit\ 3x\ per\ month|lyrical\ pass\ benefits\ 3x\ per\ month|lyrical\ pass\ benefit\ 3x\ monthly|lyrical\ pass\ benefits\ 3x\ monthly|lyrical\ pass\ benefit\ twice\ per\ month|lyrical\ pass\ benefits\ twice\ per\ month|lyrical\ pass\ benefit\ once\ per\ month|lyrical\ pass\ benefits\ once\ per\ month|lyrical\ pass\ benefit\ for\ teams|lyrical\ pass\ benefits\ for\ teams|lyrical\ pass\ benefit\ for\ the\ teams|lyrical\ pass\ benefits\ for\ the\ teams|lyrical\ pass\ benefit\ payment|lyrical\ pass\ benefits\ payment|lyrical\ pass\ benefit\ payments|lyrical\ pass\ benefits\ payments|lyrical\ pass\ benefit\ contribution|lyrical\ pass\ benefits\ contribution|lyrical\ pass\ benefit\ contributions|lyrical\ pass\ benefits\ contributions|lyrical\ pass\ benefit\ program\ \$400|lyrical\ pass\ benefits\ program\ \$400|lyrical\ pass\ benefit\ package\ \$400|lyrical\ pass\ benefits\ package\ \$400|lyrical\ pass\ benefit\ plan\ \$400|lyrical\ pass\ benefits\ plan\ \$400|lyrical\ pass\ benefit\ program\ worth\ \$400|lyrical\ pass\ benefits\ program\ worth\ \$400|lyrical\ pass\ benefit\ package\ worth\ \$400|lyrical\ pass\ benefits\ package\ worth\ \$400|free\ lyrical\ pass\ benefit\ \$400|free\ lyrical\ pass\ benefits\ \$400|lyrical\ pass\ benefit\ for\ staff\?|lyrical\ pass\ benefits\ for\ staff\?|lyrical\ pass\ benefit\ for\ employees\?|lyrical\ pass\ benefits\ for\ employees\?|lyrical\ pass\ benefit\ for\ staff:|lyrical\ pass\ benefits\ for\ staff:|lyrical\ pass\ benefit\ for\ employees:|lyrical\ pass\ benefits\ for\ employees:|lyrical\ pass\ benefit\ for\ team\?|lyrical\ pass\ benefits\ for\ team\?|lyrical\ pass\ benefit\ for\ teams\?|lyrical\ pass\ benefits\ for\ teams\?|lyrical\ pass\ benefits\ for\ directors|lyrical\ pass\ benefits\ on\ joining|the\ lyrical\ pass\ benefits\ for\ employees|lyrical\ pass\ benefits\ package\ provided|lyrical\ pass\ benefits\ for\ gig\ workers|lyrical\ pass\ benefits\ worth\ \$200|lyrical\ pass\ benefits\ program\ on\ site|lyrical\ pass\ benefit\ \$250|lyrical\ pass\ benefit\ for\ ferrets|lyrical\ pass\ benefits\ for\ ferrets|lyrical\ pass\ benefit\ administration|lyrical\ pass\ benefits\ administration|lyrical\ pass\ benefit\ provided\ monthly|lyrical\ pass\ benefits\ provided\ monthly|lyrical\ pass\ benefits\ for\ nurses|lyrical\ pass\ benefits\ for\ drivers|lyrical\ pass\ benefit\ for\ all\ nurses|lyrical\ pass\ benefits\ for\ all\ nurses|lyrical\ pass\ benefit\ of\ \$12345|lyrical\ pass\ benefits\ of\ \$12345|lyrical\ pass\ benefit\ worth\ \$12345|lyrical\ pass\ benefits\ worth\ \$12345|lyrical\ pass\ benefit\ up\ to\ \$12345|lyrical\ pass\ benefits\ up\ to\ \$12345|lyrical\ pass\ benefit\ \$12345|lyrical\ pass\ benefits\ \$12345|\$12345\ lyrical\ pass\ benefit|\$12345\ lyrical\ pass\ benefits|up\ to\ \$12345\ lyrical\ pass\ benefit|up\ to\ \$12345\ lyrical\ pass\ benefits|a\ lyrical\-pass\-benefits|a\ lyrical\-pass\-benefit\ program|a\ lyrical\-pass\-benefits\ program|a\ lyrical\-pass\-benefit\ plan|a\ lyrical\-pass\-benefits\ plan|a\ lyrical\-pass\-benefit\ package|a\ lyrical\-pass\-benefits\ package|the\ lyrical\-pass\-benefit\ program|the\ lyrical\-pass\-benefits\ program|the\ lyrical\-pass\-benefit\ plan|the\ lyrical\-pass\-benefits\ plan|the\ lyrical\-pass\-benefit\ package|the\ lyrical\-pass\-benefits\ package|complimentary\ lyrical\ pass\ benefit\ for\ volunteers|complimentary\ lyrical\ pass\ benefits\ for\ volunteers|complimentary\ lyrical\ pass\ benefit\ for\ dependents|complimentary\ lyrical\ pass\ benefits\ for\ dependents|complimentary\ lyrical\ pass\ benefit\ for\ staff|complimentary\ lyrical\ pass\ benefits\ for\ staff|complimentary\ lyrical\ pass\ benefit\ for\ employees|complimentary\ lyrical\ pass\ benefits\ for\ employees|complimentary\ lyrical\-pass\-benefit|complimentary\ lyrical\-pass\-benefits|yearly\ lyrical\ pass\ benefit\ for\ volunteers|yearly\ lyrical\ pass\ benefits\ for\ volunteers|yearly\ lyrical\ pass\ benefit\ for\ dependents|yearly\ lyrical\ pass\ benefits\ for\ dependents|yearly\ lyrical\ pass\ benefit\ for\ staff|yearly\ lyrical\ pass\ benefits\ for\ staff|yearly\ lyrical\ pass\ benefit\ for\ employees|yearly\ lyrical\ pass\ benefits\ for\ employees|yearly\ lyrical\-pass\-benefit|yearly\ lyrical\-pass\-benefits|lyrical\ pass\ benefit\ for\ all\ volunteers|lyrical\ pass\ benefits\ for\ all\ volunteers|lyrical\ pass\ benefit\ for\ all\ dependents|lyrical\ pass\ benefits\ for\ all\ dependents|lyrical\ pass\ benefit\ program\ for\ volunteers|lyrical\ pass\ benefits\ program\ for\ volunteers|lyrical\ pass\ benefit\ program\ for\ dependents|lyrical\ pass\ benefits\ program\ for\ dependents|lyrical\ pass\ benefit\ plan\ for\ volunteers|lyrical\ pass\ benefits\ plan\ for\ volunteers|lyrical\ pass\ benefit\ plan\ for\ dependents|lyrical\ pass\ benefits\ plan\ for\ dependents|the\ lyrical\ pass\-benefit|free\ lyrical\-pass\-benefit|free\ lyrical\-pass\-benefits|monthly\ lyrical\-pass\-benefit|monthly\ lyrical\-pass\-benefits|our\ lyrical\-pass\-benefit|our\ lyrical\-pass\-benefits|your\ lyrical\-pass\-benefit|your\ lyrical\-pass\-benefits|with\ lyrical\-pass\-benefit|with\ lyrical\-pass\-benefits|includes\ lyrical\-pass\-benefit|includes\ lyrical\-pass\-benefits|includes\ a\ lyrical\-pass\-benefit|includes\ a\ lyrical\-pass\-benefits|includes\ the\ lyrical\-pass\-benefit|includes\ the\ lyrical\-pass\-benefits|with\ a\ lyrical\-pass\-benefit|with\ a\ lyrical\-pass\-benefits|with\ the\ lyrical\-pass\-benefit|with\ the\ lyrical\-pass\-benefits|free\ lyrical\ pass\-benefit|free\ lyrical\ pass\-benefits|monthly\ lyrical\ pass\-benefit|monthly\ lyrical\ pass\-benefits|our\ lyrical\ pass\-benefit|our\ lyrical\ pass\-benefits|lyrical\-pass\-benefit\ program|lyrical\-pass\-benefits\ program|free\ lyrical\-pass\-benefit\ program|monthly\ lyrical\-pass\-benefit\ program|lyrical\-pass\-benefit\ plan|lyrical\-pass\-benefits\ plan|free\ lyrical\-pass\-benefit\ plan|monthly\ lyrical\-pass\-benefit\ plan|lyrical\-pass\-benefit\ package|lyrical\-pass\-benefits\ package|free\ lyrical\-pass\-benefit\ package|monthly\ lyrical\-pass\-benefit\ package|\(lyrical\-pass\-benefit\)|\(lyrical\-pass\-benefits\)|\(lyrical\ pass\ benefits\)|\(lyrical\-pass\ benefit\)|\(lyrical\-pass\ benefits\)|lyrical\-pass\-benefit\.\.\.|lyrical\-pass\-benefits\.\.\.|excellent\ lyrical\ pass\ benefit|excellent\ lyrical\ pass\ benefits|excellent\ lyrical\-pass\-benefit|excellent\ lyrical\-pass\-benefits|generous\ lyrical\-pass\-benefit|generous\ lyrical\-pass\-benefits|a\ generous\ lyrical\ pass\ benefit|a\ generous\ lyrical\ pass\ benefits|a\ generous\ lyrical\-pass\-benefit|a\ generous\ lyrical\-pass\-benefits|the\ generous\ lyrical\ pass\ benefit|the\ generous\ lyrical\ pass\ benefits|the\ generous\ lyrical\-pass\-benefit|the\ generous\ lyrical\-pass\-benefits|great\ lyrical\-pass\-benefit|great\ lyrical\-pass\-benefits|fantastic\ lyrical\ pass\ benefit|fantastic\ lyrical\ pass\ benefits|fantastic\ lyrical\-pass\-benefit|fantastic\ lyrical\-pass\-benefits|amazing\ lyrical\-pass\-benefit|amazing\ lyrical\-pass\-benefits|superb\ lyrical\ pass\ benefit|superb\ lyrical\ pass\ benefits|superb\ lyrical\-pass\-benefit|superb\ lyrical\-pass\-benefits|outstanding\ lyrical\-pass\-benefit|outstanding\ lyrical\-pass\-benefits|incredible\ lyrical\ pass\ benefit|incredible\ lyrical\ pass\ benefits|incredible\ lyrical\-pass\-benefit|incredible\ lyrical\-pass\-benefits|lyrical\ pass\ benefit\ provided\ to\ staff|lyrical\ pass\ benefits\ provided\ to\ staff|lyrical\ pass\ benefit\ provided\ to\ employees|lyrical\ pass\ benefits\ provided\ to\ employees|lyrical\ pass\ benefit\ provided\ to\ all\ staff|lyrical\ pass\ benefits\ provided\ to\ all\ staff|lyrical\ pass\ benefit\ provided\ to\ all\ employees|lyrical\ pass\ benefits\ provided\ to\ all\ employees|lyrical\ pass\ benefit\ on\ offer|lyrical\ pass\ benefits\ on\ offer|lyrical\ pass\ benefit\ after\ 30\ days|lyrical\ pass\ benefits\ after\ 30\ days|lyrical\ pass\ benefit\ after\ 60\ days|lyrical\ pass\ benefits\ after\ 60\ days|lyrical\ pass\ benefit\ after\ 90\ days|lyrical\ pass\ benefits\ after\ 90\ days|lyrical\ pass\ benefit\ after\ 3\ months|lyrical\ pass\ benefits\ after\ 3\ months|lyrical\ pass\ benefit\ after\ six\ months|lyrical\ pass\ benefits\ after\ six\ months|lyrical\ pass\ benefits\ worth\ \$500|lyrical\ pass\ benefits\ worth\ \$100|lyrical\ pass\ benefit\ valued\ at\ \$500|lyrical\ pass\ benefits\ valued\ at\ \$500|lyrical\ pass\ benefit\ worth\ 500|lyrical\ pass\ benefits\ worth\ 500|lyrical\ pass\ benefit\ worth\ 500\ dollars|lyrical\ pass\ benefits\ worth\ 500\ dollars|a\ lyrical\ pass\ benefit\ on\ offer|the\ lyrical\ pass\ benefit\ on\ offer|lyrical﻿pass﻿benefit|lyrical﻿pass﻿benefits|lyrical\ pass﻿benefit|lyrical\ pass﻿benefits|lyrical﻿pass\ benefit|plus\ a\ lyrical\ pass\ benefit|plus\ a\ lyrical\ pass\ benefits|plus\ a\ lyrical\-pass\-benefit|plus\ a\ lyrical\-pass\-benefits|also\ a\ lyrical\ pass\ benefit|also\ a\ lyrical\ pass\ benefits|also\ a\ lyrical\-pass\-benefit|also\ a\ lyrical\-pass\-benefits|plus\ the\ lyrical\ pass\ benefit|plus\ the\ lyrical\ pass\ benefits|plus\ the\ lyrical\-pass\-benefit|plus\ the\ lyrical\-pass\-benefits|also\ the\ lyrical\ pass\ benefit|also\ the\ lyrical\ pass\ benefits|also\ the\ lyrical\-pass\-benefit|also\ the\ lyrical\-pass\-benefits|plus\ lyrical\-pass\-benefit|plus\ lyrical\-pass\-benefits|also\ lyrical\-pass\-benefit|also\ lyrical\-pass\-benefits|lyrical\ pass\ benefit\ worth\ up\ to\ \$500|lyrical\ pass\ benefits\ worth\ up\ to\ \$500|lyrical\ pass\ benefit\ worth\ up\ to\ \$100|lyrical\ pass\ benefits\ worth\ up\ to\ \$100|lyrical\ pass\ benefit\ worth\ up\ to\ \$250|lyrical\ pass\ benefits\ worth\ up\ to\ \$250|lyrical\ pass\ benefit\ worth\ up\ to\ \$1000|lyrical\ pass\ benefits\ worth\ up\ to\ \$1000|lyrical\ pass\ benefit\ worth\ up\ to\ 500\ dollars|lyrical\ pass\ benefits\ worth\ up\ to\ 500\ dollars|lyrical\ pass\ benefit\ on\ offer\ now|lyrical\ pass\ benefits\ on\ offer\ now|lyrical\ pass\ benefit\ after\ three\ months|lyrical\ pass\ benefits\ after\ three\ months|lyrical\ pass\ benefit\ after\ 6\ months|lyrical\ pass\ benefits\ after\ 6\ months|lyrical\ pass\ benefit\ after\ one\ year|lyrical\ pass\ benefits\ after\ one\ year|lyrical\ pass\ benefit\ after\ 1\ year|lyrical\ pass\ benefits\ after\ 1\ year|lyrical\ pass\ benefit\ after\ 12\ months|lyrical\ pass\ benefits\ after\ 12\ months|lyrical\ pass\ benefit\ from\ day\ 1|lyrical\ pass\ benefits\ from\ day\ 1|lyrical\ pass\ benefit\ starting\ day\ one|lyrical\ pass\ benefits\ starting\ day\ one|lyrical\ pass\ benefit\ after\ 90\ days\ of\ employment|lyrical\ pass\ benefits\ after\ 90\ days\ of\ employment|lyrical\ pass\ benefit\ provided\ to\ all\ team\ members|lyrical\ pass\ benefits\ provided\ to\ all\ team\ members|lyrical\ pass\ benefits\ for\ all\ team\ members|a\ lyrical\ pass\ benefit\ worth\ \$500|the\ lyrical\ pass\ benefit\ worth\ \$500|a\ lyrical\ pass\ benefits\ on\ offer|the\ lyrical\ pass\ benefits\ on\ offer|a\ lyrical\ pass\ benefit\ on\ offer\ now|the\ lyrical\ pass\ benefit\ on\ offer\ now|plus\ a\ lyrical\ pass\ benefit\ program|also\ a\ lyrical\ pass\ benefit\ program|lyrical\ pass\ benefit\ program\ on\ offer|lyrical\ pass\ benefits\ program\ on\ offer|lyrical\ pass\ benefit\ perk\ on\ offer|lyrical\ pass\ benefits\ perk\ on\ offer|lyrical\ pass\ benefit\ etc|lyrical\ pass\ benefits\ etc|lyrical\ pass\ benefit\ etc\.|lyrical\ pass\ benefits\ etc\.|lyrical\ pass\ benefit\ provided!|lyrical\ pass\ benefits\ provided!|lyrical\ pass\ benefit\ as\ standard|lyrical\ pass\ benefits\ as\ standard|lyrical\ pass\ benefit\ included\ now|lyrical\ pass\ benefits\ included\ now|lyrical\ pass\ benefit\ included\ daily|lyrical\ pass\ benefits\ included\ daily|lyrical\ pass\ benefit\ included\ weekly|lyrical\ pass\ benefits\ included\ weekly|lyrical\ pass\ benefit\ included\ monthly|lyrical\ pass\ benefits\ included\ monthly|lyrical\ pass\ benefit\ included\ today|lyrical\ pass\ benefits\ included\ today|lyrical\ pass\ benefit\ provided\ now|lyrical\ pass\ benefits\ provided\ now|lyrical\ pass\ benefit\ provided\ daily|lyrical\ pass\ benefits\ provided\ daily|lyrical\ pass\ benefit\ provided\ today|lyrical\ pass\ benefits\ provided\ today|a\ lyrical\ pass\ benefit!|a\ lyrical\ pass\ benefits!|the\ lyrical\ pass\ benefit!|a\ lyrical\ pass\ benefit\ included\ now|the\ lyrical\ pass\ benefit\ included\ now|a\ lyrical\ pass\ benefit\ etc|the\ lyrical\ pass\ benefit\ etc|lyrical\-pass\-benefit\ etc|lyrical\-pass\-benefits\ etc|lyrical\-pass\-benefit\ included\ now|lyrical\-pass\-benefits\ included\ now|lyrical\ pass\ benefit\ upon\ hire|lyrical\ pass\ benefits\ upon\ hire|lyrical\ pass\ benefit\ on\ hire|lyrical\ pass\ benefits\ on\ hire|lyrical\ pass\ benefit\ at\ hire|lyrical\ pass\ benefits\ at\ hire|lyrical\ pass\ benefit\ upon\ hiring|lyrical\ pass\ benefits\ upon\ hiring|lyrical\ pass\ benefit\ when\ hired|lyrical\ pass\ benefits\ when\ hired|lyrical\ pass\ benefit\ after\ hiring|lyrical\ pass\ benefits\ after\ hiring|lyrical\ pass\ benefit\ upon\ starting|lyrical\ pass\ benefits\ upon\ starting|lyrical\ pass\ benefit\ on\ starting|lyrical\ pass\ benefits\ on\ starting|lyrical\ pass\ benefit\ upon\ joining\ us|lyrical\ pass\ benefits\ upon\ joining\ us|lyrical\ pass\ benefit\ upon\ employment|lyrical\ pass\ benefits\ upon\ employment|lyrical\ pass\ benefit\ on\ employment|lyrical\ pass\ benefits\ on\ employment|lyrical\ pass\ benefit\ from\ hire|lyrical\ pass\ benefits\ from\ hire|lyrical\ pass\ benefit\ upon\ onboarding|lyrical\ pass\ benefits\ upon\ onboarding|lyrical\ pass\ benefit\ after\ onboarding|lyrical\ pass\ benefits\ after\ onboarding|lyrical\ pass\ benefit\ upon\ acceptance|lyrical\ pass\ benefits\ upon\ acceptance|lyrical\ pass\ benefit\ on\ acceptance|lyrical\ pass\ benefits\ on\ acceptance|a\ lyrical\ pass\ benefit\ upon\ hire|the\ lyrical\ pass\ benefit\ upon\ hire|lyrical\-pass\-benefit\ upon\ hire|lyrical\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
