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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ program|tenpins\ voucher\ provided\ benefit|tenpins\ voucher\ allowance\ benefit|tenpins\ voucher\ stipend\ benefit|tenpins\ voucher\ coverage\ benefit|tenpins\ voucher\ perk\ benefit\ program|tenpins\ voucher\ access\ benefit\ program|tenpins\ voucher\ benefit\ provided|employee\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ program\ provided|tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ included|tenpins\ voucher\ benefit\ package|includes\ tenpins\ voucher\ benefit|free\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\-program|tenpins\-voucher\ benefit\-program|tenpins\ voucher\ benefit\ plan|tenpins\ voucher\ benefit\ offered|tenpins\ voucher\ benefits\ program|tenpins\ voucher\-benefit|tenpins\-voucher\ benefit|tenpins\-voucher\-benefit|tenpins\ voucher\-benefit\ program|tenpins\ voucher\ benefits\ package|employee\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefits\ included|tenpins\-voucher\ benefits|tenpins\ voucher\ benefits\ plan|tenpins\ voucher\ benefits\ offered|includes\ tenpins\ voucher\ benefits|free\ tenpins\ voucher\ benefits|a\ tenpins\ voucher\ benefit|the\ tenpins\ voucher\ benefit|\(tenpins\ voucher\ benefit\)|tenpins\ voucher\ benefit\?|tenpins\ voucher\ benefit:|tenpins–voucher\ benefit|a\ tenpins\ voucher\ benefits|the\ tenpins\ voucher\ benefits|free\ tenpins\ voucher\ benefits\ program|includes\ tenpins\ voucher\ benefit\ program|free\ tenpins\ voucher\ benefit\ program|tenpins\ voucher\ benefit\ available|tenpins\ voucher\ benefits\ available|our\ tenpins\ voucher\ benefit|with\ tenpins\ voucher\ benefit|tenpins\ voucher–benefit|tenpins\ voucher\ benefit\ for\ employees|tenpins\ voucher\ benefits\ for\ employees|tenpins\ voucher\ benefit\ for\ staff|tenpins\ voucher\ benefits\ for\ staff|tenpins\ voucher\ benefit\ for\ all\ staff|tenpins\ voucher\ benefits\ for\ all\ staff|tenpins—voucher\ benefit|tenpins\ voucher—benefit|tenpins—voucher\ benefits|tenpins\ voucher—benefits|tenpins–voucher\ benefits|tenpins\ voucher–benefits|tenpins\ voucher\-benefits|tenpins\-voucher\-benefits|tenpins\ voucher\-benefits\ program|tenpins\-voucher\ benefits\ program|tenpins\ voucher\ benefit\ for\ all\ employees|tenpins\ voucher\ benefits\ for\ all\ employees|tenpins\-voucher\ benefit\ program|tenpins\-voucher\ benefit\ plan|tenpins\-voucher\ benefits\ plan|tenpins\ voucher\ benefit\ programs|tenpins\ voucher\ benefits\ programs|tenpins\ voucher\ benefits\-program|tenpins–voucher\ benefit\ program|tenpins—voucher\ benefit\ program|a\ tenpins\ voucher\ benefit\ program|the\ tenpins\ voucher\ benefit\ program|a\ tenpins\ voucher\ benefits\ program|tenpins–voucher–benefit|tenpins–voucher–benefits|tenpins—voucher—benefit|tenpins\ voucher\ benefit\ for\ team|tenpins\ voucher\ benefits\ for\ team|tenpins\ voucher\ benefit\ for\ the\ team|tenpins\ voucher\ benefits\ for\ the\ team|including\ tenpins\ voucher\ benefit|including\ tenpins\ voucher\ benefits|includes\ a\ tenpins\ voucher\ benefit|includes\ the\ tenpins\ voucher\ benefit|including\ a\ tenpins\ voucher\ benefit|including\ the\ tenpins\ voucher\ benefit|your\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ packages|tenpins\ voucher\ benefit\ plans|tenpins\ voucher\ benefits\ packages|tenpins\ voucher\ benefits\ plans|tenpins\ voucher\ benefit\ for\ everyone|tenpins\ voucher\ benefits\ for\ everyone|tenpins\ voucher\ benefit\ for\ members|tenpins\ voucher\ benefit\ for\ workers|tenpins—voucher—benefits|tenpins\ voucher\ benefit\ for\ team\ members|tenpins\ voucher\ benefit\ for\ colleagues|tenpins\ voucher\ benefits\ for\ colleagues|tenpins\ voucher\ benefit\ for\ teammates|tenpins\ voucher\ benefits\ for\ teammates|tenpins\ voucher\ benefits\ for\ workers|tenpins\ voucher\ benefit\ for\ all\ workers|tenpins\ voucher\ benefit\ for\ personnel|tenpins\ voucher\ benefits\ for\ personnel|tenpins\ voucher\ benefits\ for\ all\ workers|tenpins\ voucher\ benefits\ for\ all\ members|tenpins\ voucher\ benefit\ for\ all\ members|tenpins\ voucher\ benefit\ program\ for\ employees|tenpins\ voucher\ benefits\ program\ for\ employees|tenpins\ voucher\ benefit\ plan\ for\ staff|tenpins\ voucher\ benefits\ plan\ for\ staff|tenpins\ voucher\ benefit\ program\ for\ staff|tenpins\ voucher\ benefit\ plan\ for\ employees|tenpins\ voucher\ benefits\ program\ for\ staff|tenpins\ voucher\ benefits\ plan\ for\ employees|tenpins\ voucher\ benefit\ for\ our\ staff|tenpins\ voucher\ benefits\ for\ our\ staff|tenpins\ voucher\ benefit\ for\ our\ team|tenpins\ voucher\ benefits\ for\ our\ team|tenpins\ voucher\ benefit\ for\ our\ employees|employee\ tenpins\ voucher\ benefit\ program|employee\ tenpins\ voucher\ benefits\ program|employee\ tenpins\ voucher\ benefit\ plan|employees\ tenpins\ voucher\ benefit\ program|staff\ tenpins\ voucher\ benefit\ program|monthly\ tenpins\ voucher\ benefit|monthly\ tenpins\ voucher\ benefits|monthly\ tenpins\ voucher\ benefit\ program|monthly\ tenpins\ voucher\ benefits\ program|monthly\ tenpins\ voucher\ benefit\ plan|monthly\ tenpins\ voucher\ benefits\ plan|free\ tenpins\ voucher\ benefit\ plan|free\ tenpins\ voucher\ benefits\ plan|tenpins\ voucher\ benefit\ plan\ provided|tenpins\ voucher\ benefits\ plan\ provided|tenpins\ voucher\ benefit\ package\ provided|our\ tenpins\ voucher\ benefits|tenpins\-voucher\ benefit\ for\ staff|tenpins\-voucher\ benefits\ for\ staff|tenpins\-voucher\ benefit\ for\ employees|tenpins\-voucher\ benefit\ for\ team|tenpins\-voucher\ benefit\ for\ all\ employees|tenpins\-voucher\ benefit\ for\ all\ staff|tenpins\ voucher\ benefit\ for\ contractors|tenpins\ voucher\ benefits\ for\ contractors|tenpins\ voucher\ benefit\ scheme|tenpins\ voucher\ benefits\ scheme|a\ tenpins\-voucher\-benefit|a\ tenpins\-voucher\ benefit|a\ tenpins\ voucher\-benefit|the\ tenpins\-voucher\-benefit|the\ tenpins\-voucher\ benefits|the\ tenpins\ voucher\-benefits|the\ tenpins\-voucher\-benefits|tenpins\-voucher\ benefits\ programs|tenpins\-voucher\-benefits\ programs|tenpins\ voucher\-benefits\ programs|annual\ tenpins\ voucher\ benefit|annual\ tenpins\ voucher\ benefits|annual\ tenpins\ voucher\ benefit\ program|annual\ tenpins\ voucher\ benefit\ plan|tenpins\ voucher\ benefit\ for\ interns|tenpins\ voucher\ benefits\ for\ interns|tenpins\ voucher\ benefit\ program\ for\ interns|generous\ tenpins\ voucher\ benefit|generous\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ for\ you|tenpins\ voucher\ benefits\ for\ you|with\ a\ tenpins\ voucher\ benefit|with\ a\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ program\ for\ team|tenpins\ voucher\ benefits\ program\ for\ team|tenpins\ voucher\ benefit\ plan\ for\ team|tenpins\ voucher\ benefits\ plan\ for\ team|tenpins\ voucher\ benefit\ program\ for\ the\ team|tenpins\ voucher\ benefit\ plan\ for\ the\ team|tenpins\ voucher\ benefit\ program\ for\ our\ team|tenpins\ voucher\ benefit\ plan\ for\ our\ team|tenpins\ voucher\ benefit\ package\ for\ team|tenpins\ voucher\ benefits\ package\ for\ team|tenpins\ voucher\ benefit\ programs\ for\ team|tenpins\ voucher\ benefit\ plans\ for\ team|tenpins\ voucher\ benefit\ for\ new\ hires|tenpins\ voucher\ benefits\ for\ new\ hires|tenpins\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ tenpins\ voucher\ benefit|quarterly\ tenpins\ voucher\ benefits|quarterly\ tenpins\ voucher\ benefit\ program|quarterly\ tenpins\ voucher\ benefit\ plan|tenpins\ vouchers\ benefit|tenpins\ vouchers\ benefits|tenpins\ voucher\ benefit\ monthly|tenpins\ voucher\ benefits\ monthly|wellness\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\.\.\.|tenpins\ voucher\ benefit\ program\ for\ all\ employees|tenpins\ voucher\ benefit\ plan\ for\ all\ staff|tenpins\ voucher\ benefit\ package\ for\ employees|tenpins\ voucher\ benefit\ program\ for\ contractors|tenpins\ voucher\ benefit\ scheme\ for\ employees|tenpins\ voucher\ benefit\ for\ all\ team\ members|tenpins\ voucher\ benefit\ available\ for\ employees|tenpins\ voucher\ benefit\ included\ for\ staff|tenpins\ voucher\ benefit\ stipend|tenpins\ voucher\ benefit\ of\ \$100|tenpins\ voucher\ benefits\ program\ for\ all\ employees|tenpins\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ tenpins\ voucher\ benefit|free\ monthly\ tenpins\ voucher\ benefits|monthly\ free\ tenpins\ voucher\ benefit|free\ weekly\ tenpins\ voucher\ benefit|free\ annual\ tenpins\ voucher\ benefit|free\ quarterly\ tenpins\ voucher\ benefit|weekly\ tenpins\ voucher\ benefit|weekly\ tenpins\ voucher\ benefits|daily\ tenpins\ voucher\ benefit|daily\ tenpins\ voucher\ benefits|generous\ tenpins\ voucher\ benefit\ program|generous\ tenpins\ voucher\ benefits\ program|generous\ tenpins\ voucher\ benefit\ plan|generous\ tenpins\ voucher\ benefit\ package|monthly\ tenpins\ voucher\ benefit\ package|monthly\ tenpins\ voucher\ benefits\ package|annual\ tenpins\ voucher\ benefit\ package|quarterly\ tenpins\ voucher\ benefit\ package|weekly\ tenpins\ voucher\ benefit\ package|monthly\ tenpins\ voucher\ stipend\ benefit|tenpins\ voucher\ benefit\ entitlement|tenpins\ voucher\ benefits\ entitlement|tenpins\ voucher\ benefit\ offer|tenpins\ voucher\ benefits\ offer|tenpins\ voucher\ benefit\ perk|tenpins\ voucher\ benefits\ perk|tenpins\ voucher\ benefit\ available\ for\ staff|tenpins\ voucher\ benefit\ \(included\)|tenpins\ voucher\ benefits\ \(included\)|free\ tenpins\ voucher\ benefit\ for\ staff|free\ tenpins\ voucher\ benefits\ for\ staff|free\ tenpins\ voucher\ benefit\ for\ employees|free\ tenpins\ voucher\ benefits\ for\ employees|free\ tenpins\ voucher\ benefit\ for\ team|free\ tenpins\ voucher\ benefit\ for\ all\ staff|free\ tenpins\ voucher\ benefit\ for\ our\ staff|free\ tenpins\ voucher\ benefit\ for\ our\ team|our\ tenpins\ voucher\ benefit\ program|our\ tenpins\ voucher\ benefits\ program|our\ tenpins\ voucher\ benefit\ plan|our\ tenpins\ voucher\ benefits\ plan|our\ tenpins\ voucher\ benefit\ package|our\ tenpins\ voucher\ benefits\ package|your\ tenpins\ voucher\ benefit\ program|your\ tenpins\ voucher\ benefit\ plan|tenpins\ voucher\ benefit\ for\ remote\ staff|tenpins\ voucher\ benefits\ for\ remote\ staff|tenpins\ voucher\ benefit\ for\ remote\ employees|tenpins\ voucher\ benefits\ for\ remote\ employees|tenpins\ voucher\ benefit\ for\ remote\ team|tenpins\ voucher\ benefit\ for\ remote\ workers|tenpins\ voucher\ benefit\ for\ remote\ team\ members|remote\ tenpins\ voucher\ benefit|remote\ tenpins\ voucher\ benefits|remote\ tenpins\ voucher\ benefit\ program|tenpins\ voucher\ benefit\ for\ hybrid\ staff|tenpins\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ for\ on\-site\ staff|staff\ tenpins\ voucher\ benefit|staff\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ schemes|tenpins\ voucher\ benefits\ schemes|tenpins\ voucher\ benefit\ of\ \$50|tenpins\ voucher\ benefits\ of\ \$50|tenpins\ voucher\ benefit\ of\ \$25|tenpins\ voucher\ benefit\ of\ \$200|monthly\ free\ tenpins\ voucher\ benefits|free\ monthly\ tenpins\ voucher\ benefit\ program|with\ tenpins\ voucher\ benefits|with\ the\ tenpins\ voucher\ benefit|with\ the\ tenpins\ voucher\ benefits|our\ tenpins\ voucher\ benefit\ for\ staff|our\ tenpins\ voucher\ benefits\ for\ staff|our\ tenpins\ voucher\ benefit\ for\ employees|our\ tenpins\ voucher\ benefit\ for\ team|your\ tenpins\ voucher\ benefit\ for\ staff|tenpins\ voucher\ benefits\ provided|tenpins\ voucher\ benefit\ provided\ for\ staff|weekly\ tenpins\ voucher\ benefit\ program|weekly\ tenpins\ voucher\ benefits\ program|weekly\ tenpins\ voucher\ benefit\ plan|daily\ tenpins\ voucher\ benefit\ program|tenpins\ voucher\ benefit\ for\ part\-timers|tenpins\ voucher\ benefits\ for\ part\-timers|tenpins\ voucher\ benefit\ for\ part\-time\ staff|tenpins\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ tenpins\ voucher\ benefit|complimentary\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ for\ vendors|tenpins\ voucher\ benefits\ for\ vendors|tenpins\ voucher\ benefit\ onsite|tenpins\ voucher\ benefits\ onsite|tenpins\ voucher\ benefit\ on\-site|tenpins\ voucher\ benefit\ for\ seasonal\ staff|tenpins\ voucher\ benefits\ for\ seasonal\ staff|tenpins\ voucher\ benefit\ for\ temporary\ staff|tenpins\ voucher\ benefits\ for\ temporary\ staff|tenpins\ voucher\ benefit\ for\ contract\ staff|tenpins\ voucher\ benefits\ for\ contract\ staff|tenpins\ voucher\ benefits\ for\ on\-site\ staff|tenpins\ voucher\ benefits\ for\ on\-site\ employees|tenpins\ voucher\ benefits\ for\ hybrid\ staff|tenpins\ voucher\ benefits\ for\ hybrid\ employees|tenpins\ voucher\ benefit\ for\ hybrid\ team|tenpins\ voucher\ benefits\ for\ hybrid\ team|tenpins\ voucher\ benefits\ for\ remote\ workers|tenpins\ voucher\ benefit\ for\ on\-site\ team|tenpins\ voucher\ benefits\ for\ on\-site\ team|tenpins\ voucher\ benefit\ for\ on\-site\ workers|tenpins\ voucher\ benefits\ for\ on\-site\ workers|tenpins\ voucher\ benefit\ included\ for\ everyone|tenpins\ voucher\ benefits\ included\ for\ everyone|tenpins\ voucher\ benefit\ \(free\)|tenpins\ voucher\ benefits\ \(free\)|tenpins\ voucher\ benefit\ for\ seasonal\ employees|tenpins\ voucher\ benefit\ for\ temporary\ employees|seasonal\ tenpins\ voucher\ benefit|temporary\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ for\ seasonal\ workers|tenpins\ voucher\ benefits\ for\ seasonal\ workers|tenpins\ voucher\ benefit\ for\ contract\ workers|tenpins\ voucher\ benefits\ for\ contract\ workers|tenpins\ voucher\ benefit\ for\ hybrid\ workers|tenpins\ voucher\ benefits\ for\ hybrid\ workers|tenpins\ voucher\ benefit\ options|tenpins\ voucher\ benefits\ options|tenpins\ voucher\ benefit\ option|tenpins\ voucher\ benefit\ for\ volunteers|tenpins\ voucher\ benefits\ for\ volunteers|tenpins\ voucher\ benefits\?|tenpins\ voucher\ benefits:|tenpins\ voucher\ benefits\.|tenpins\ voucher\ benefits!|tenpins\ voucher\ benefits\)|tenpins\ voucher\ benefit\ included\ for\ all|employees\ tenpins\ voucher\ benefit|employees\ tenpins\ voucher\ benefits|a\ tenpins\ voucher\ benefit\ for\ employees|a\ tenpins\ voucher\ benefit\ for\ staff|the\ tenpins\ voucher\ benefit\ for\ employees|the\ tenpins\ voucher\ benefit\ for\ staff|tenpins\ voucher\ benefit\ for\ the\ whole\ team|tenpins\ voucher\ benefits\ for\ the\ whole\ team|tenpins\ voucher\ benefit\ for\ everybody|tenpins\ voucher\ benefits\ for\ everybody|paid\ tenpins\ voucher\ benefit|paid\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ reimbursement|tenpins\ voucher\ benefits\ reimbursement|tenpins\ voucher\ benefit\ for\ new\ staff|tenpins\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ tenpins\ voucher\ benefit|includes\ generous\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ for\ new\ employees|tenpins\ voucher\ benefits\ for\ new\ employees|tenpins\ voucher\ benefit\ for\ all|tenpins\ voucher\ benefits\ for\ all|tenpins\ voucher\ benefit\ for\ the\ staff|tenpins\ voucher\ benefits\ for\ the\ staff|tenpins\ voucher\ benefit\ for\ the\ employees|tenpins\ voucher\ benefits\ for\ the\ employees|tenpins\ voucher\ benefit\ for\ people|tenpins\ voucher\ benefits\ for\ people|tenpins\ voucher\ benefit\ for\ the\ office|tenpins\ voucher\ benefits\ for\ the\ office|offers\ tenpins\ voucher\ benefit|offers\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ at\ no\ cost|tenpins\ voucher\ benefits\ at\ no\ cost|tenpins\ voucher\ benefit\ annually|tenpins\ voucher\ benefits\ annually|tenpins\ voucher\ benefit\ yearly|tenpins\ voucher\ benefits\ yearly|tenpins\ voucher\ benefit\ for\ staff\ members|tenpins\ voucher\ benefits\ for\ staff\ members|tenpins\ voucher\ benefit\ of\ \$75|tenpins\ voucher\ benefit\ of\ \$150|tenpins\ voucher\ benefit\ of\ \$1000|yearly\ tenpins\ voucher\ benefit|yearly\ tenpins\ voucher\ benefits|we\ offer\ a\ tenpins\ voucher\ benefit|we\ offer\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ applies|tenpins\ voucher\ benefits\ apply|tenpins\ voucher\ benefit\ eligibility|tenpins\ voucher\ benefits\ eligibility|tenpins\ voucher\ benefit\ for\ freelancers|tenpins\ voucher\ benefits\ for\ freelancers|tenpins\ voucher\ benefit\ for\ gig\ workers|tenpins\ voucher\ benefit\ for\ shift\ workers|tenpins\ voucher\ benefit\ for\ night\ staff|tenpins\ voucher\ benefit\ for\ weekend\ staff|tenpins\ voucher\ benefit\ for\ hourly\ staff|tenpins\ voucher\ benefit\ for\ managers|tenpins\ voucher\ benefit\ for\ directors|tenpins\ voucher\ benefit\ for\ drivers|tenpins\ voucher\ benefit\ for\ nurses|tenpins\ voucher\ benefit\ for\ trainees|tenpins\ voucher\ benefit\ for\ part\-time\ workers|tenpins\ voucher\ benefits\ for\ part\-time\ workers|tenpins\ voucher\ benefit\ for\ full\-time\ workers|tenpins\ voucher\ benefits\ for\ full\-time\ workers|tenpins\ voucher\ benefit\ for\ our\ contractors|tenpins\ voucher\ benefits\ for\ our\ contractors|tenpins\ voucher\ benefit\ of\ \$250|tenpins\ voucher\ benefit\ of\ \$300|tenpins\ voucher\ benefit\ worth\ \$100|tenpins\ voucher\ benefit\ worth\ \$500|tenpins\ voucher\ benefit\ up\ to\ \$100|tenpins\ voucher\ benefits\ up\ to\ \$100|tenpins\ voucher\ benefit\ \(monthly\)|tenpins\ voucher\ benefits\ \(monthly\)|tenpins\ voucher\ benefit\ \(remote\)|tenpins\ voucher\ benefit\ \(for\ employees\)|tenpins\ voucher\ benefit\ subsidy|tenpins\ voucher\ benefit\ discount|tenpins\ voucher\ benefit\ voucher|subsidized\ tenpins\ voucher\ benefit|subsidized\ tenpins\ voucher\ benefits|company\ tenpins\ voucher\ benefit|company\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ –\ program|tenpins\ voucher\ benefit\ –\ included|tenpins\ voucher\ benefit!!|tenpins\ voucher\ benefits!!|tenpins\ voucher\ benefit!\?|tenpins\ voucher\ benefit\ for\ students|tenpins\ voucher\ benefits\ for\ students|tenpins\ voucher\ benefit\ for\ learners|tenpins\ voucher\ benefits\ for\ learners|tenpins\ voucher\ benefit\ for\ pupils|tenpins\ voucher\ benefit\ for\ teachers|tenpins\ voucher\ benefit\ for\ parents|tenpins\ voucher\ benefit\ for\ graduates|tenpins\ voucher\ benefit\ for\ alumni|tenpins\ voucher\ benefit\ for\ a\ student|student\ tenpins\ voucher\ benefit|student\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ credit|tenpins\ voucher\ benefits\ credit|tenpins\ voucher\ benefit\ credits|tenpins\ voucher\ benefit\ worth\ \$250|tenpins\ voucher\ benefits\ worth\ \$250|tenpins\ voucher\ benefit\ worth\ \$50|tenpins\ voucher\ benefit\ worth\ \$200|tenpins\ voucher\ benefit\ worth\ \$75|tenpins\ voucher\ benefit\ worth\ \$150|tenpins\ voucher\ benefit\ of\ \$500|tenpins\ voucher\ benefits\ of\ \$500|tenpins\ voucher\ benefit\ up\ to\ \$250|tenpins\ voucher\ benefits\ up\ to\ \$250|tenpins\ voucher\ benefit\ allowance|tenpins\ voucher\ benefits\ allowance|tenpins\ voucher\ benefit\ cashback|tenpins\ voucher\ benefit\ rebate|tenpins\ voucher\ benefit\ refund|tenpins\ voucher\ benefit\-programs|tenpins\ voucher\ benefits\-programs|tenpins\ voucher\ benefit\-plans|tenpins\ voucher\ benefit\-packages|tenpins\ voucher\ benefit–program|tenpins\ voucher\ benefit–programs|tenpins\ voucher\ benefit–plan|tenpins\ voucher\ benefit–plans|tenpins\ voucher\ benefit–package|tenpins\ voucher\ benefit–packages|tenpins\ voucher\ benefits–program|tenpins\ voucher\ benefits–programs|tenpins\ voucher\ benefit—program|tenpins\ voucher\ benefit—programs|tenpins\ voucher\ benefit—plan|tenpins\ voucher\ benefit—package|tenpins\ voucher\ benefit\ \(staff\)|tenpins\ voucher\ benefits\ \(staff\)|tenpins\ voucher\ benefit\ \(employees\)|tenpins\ voucher\ benefit\ \(team\)|tenpins\ voucher\ benefit\ \(all\ staff\)|tenpins\ voucher\ benefit\ \(everyone\)|tenpins\ voucher\ benefit\ \(for\ staff\)|no\ tenpins\ voucher\ benefit|no\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ policy|tenpins\ voucher\ benefits\ policy|tenpins\ voucher\ benefit\ policies|tenpins\ voucher\ benefits–plan|tenpins\ voucher\ benefits–plans|tenpins\ voucher\ benefits–package|tenpins\ voucher\ benefits–packages|tenpins\ voucher\ benefits—program|tenpins\ voucher\ benefits—programs|tenpins\ voucher\ benefits—plan|tenpins\ voucher\ benefits—plans|tenpins\ voucher\ benefits—package|tenpins\ voucher\ benefits—packages|tenpins\ voucher\ benefit—plans|tenpins\ voucher\ benefit—packages|tenpins\ voucher\ benefit\-perk|tenpins\ voucher\ benefit\-perks|tenpins\ voucher\ benefits\-perk|tenpins\ voucher\ benefit\-scheme|tenpins\ voucher\ benefit\-schemes|tenpins\ voucher\ benefit\-option|tenpins\ voucher\ benefit\-options|tenpins\ voucher\ benefit\-policy|tenpins\ voucher\ benefit\-policies|tenpins\ voucher\ benefit\-entitlement|tenpins\ voucher\ benefit\-reimbursement|tenpins\ voucher\ benefit\-stipend|tenpins\ voucher\ benefit\-allowance|a\ tenpins\ voucher\ benefit\ plan|a\ tenpins\ voucher\ benefit\ plans|a\ tenpins\ voucher\ benefit\ package|a\ tenpins\ voucher\ benefit\ packages|a\ tenpins\ voucher\ benefits\ plan|a\ tenpins\ voucher\ benefits\ package|a\ tenpins\ voucher\ benefit\ perk|a\ tenpins\ voucher\ benefit\ scheme|a\ tenpins\ voucher\ benefit\ policy|the\ tenpins\ voucher\ benefit\ plan|the\ tenpins\ voucher\ benefit\ package|the\ tenpins\ voucher\ benefits\ plan|the\ tenpins\ voucher\ benefits\ package|the\ tenpins\ voucher\ benefit\ perk|the\ tenpins\ voucher\ benefit\ scheme|tenpins\ voucher\ benefit\ today|tenpins\ voucher\ benefits\ today|tenpins\ voucher\ benefit\ now|tenpins\ voucher\ benefits\ now|tenpins\ voucher\ benefit\ plan\ today|tenpins\ voucher\ benefit\ program\ today|tenpins\ voucher\ benefit\ of\ \$400|tenpins\ voucher\ benefits\ of\ \$400|tenpins\ voucher\ benefit\ worth\ \$400|tenpins\ voucher\ benefits\ worth\ \$400|tenpins\ voucher\ benefit\ up\ to\ \$400|tenpins\ voucher\ benefits\ up\ to\ \$400|tenpins\ voucher\ benefit\ of\ \$600|tenpins\ voucher\ benefits\ of\ \$600|tenpins\ voucher\ benefit\ worth\ \$600|tenpins\ voucher\ benefits\ worth\ \$600|tenpins\ voucher\ benefit\ up\ to\ \$600|tenpins\ voucher\ benefits\ up\ to\ \$600|tenpins\ voucher\ benefit\ of\ \$800|tenpins\ voucher\ benefits\ of\ \$800|tenpins\ voucher\ benefit\ worth\ \$800|tenpins\ voucher\ benefits\ worth\ \$800|tenpins\ voucher\ benefit\ up\ to\ \$800|tenpins\ voucher\ benefits\ up\ to\ \$800|tenpins\ voucher\ benefit\ for\ dads|tenpins\ voucher\ benefits\ for\ dads|tenpins\ voucher\ benefit\ for\ fathers|tenpins\ voucher\ benefits\ for\ fathers|tenpins\ voucher\ benefits\ for\ parents|tenpins\ voucher\ benefit\ for\ crew|tenpins\ voucher\ benefits\ for\ crew|tenpins\ voucher\ benefit\ for\ aides|tenpins\ voucher\ benefits\ for\ aides|tenpins\ voucher\ benefit\ for\ temps|tenpins\ voucher\ benefits\ for\ temps|tenpins\ voucher\ benefit\ for\ helpers|tenpins\ voucher\ benefits\ for\ helpers|tenpins\ voucher\ benefit\ for\ apprentices|tenpins\ voucher\ benefits\ for\ apprentices|tenpins\ voucher\ benefit\ for\ applicants|tenpins\ voucher\ benefits\ for\ applicants|tenpins\ voucher\ benefit\ for\ candidates|tenpins\ voucher\ benefits\ for\ candidates|tenpins\ voucher\ benefit\ for\ executives|tenpins\ voucher\ benefits\ for\ executives|tenpins\ voucher\ benefit\ bonus|tenpins\ voucher\ benefits\ bonus|tenpins\ voucher\ benefit\ grant|tenpins\ voucher\ benefits\ grant|tenpins\ voucher\ benefit\ points|tenpins\ voucher\ benefits\ points|tenpins\ voucher\ benefit\ reward|tenpins\ voucher\ benefits\ reward|tenpins\ voucher\ benefit\ coverage|tenpins\ voucher\ benefits\ coverage|tenpins\ voucher\ benefit\ fund|tenpins\ voucher\ benefits\ fund|tenpins\ voucher\ benefit\ support|tenpins\ voucher\ benefits\ support|additional\ tenpins\ voucher\ benefit|additional\ tenpins\ voucher\ benefits|extra\ tenpins\ voucher\ benefit|extra\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ \$400|tenpins\ voucher\ benefits\ \$400|tenpins\ voucher\ benefit\ \$600|tenpins\ voucher\ benefits\ \$600|tenpins\ voucher\ benefit\ \$800|tenpins\ voucher\ benefits\ \$800|tenpins\ voucher\ benefit\ \$900|tenpins\ voucher\ benefits\ \$900|tenpins\ voucher\ benefit\ of\ \$900|tenpins\ voucher\ benefits\ of\ \$900|tenpins\ voucher\ benefit\ worth\ \$900|tenpins\ voucher\ benefits\ worth\ \$900|tenpins\ voucher\ benefit\ up\ to\ \$900|tenpins\ voucher\ benefits\ up\ to\ \$900|tenpins\ voucher\ benefit\ for\ moms|tenpins\ voucher\ benefits\ for\ moms|tenpins\ voucher\ benefit\ for\ mothers|tenpins\ voucher\ benefits\ for\ mothers|tenpins\ voucher\ benefit\ for\ kids|tenpins\ voucher\ benefits\ for\ kids|tenpins\ voucher\ benefit\ for\ children|tenpins\ voucher\ benefits\ for\ children|tenpins\ voucher\ benefit\ for\ seniors|tenpins\ voucher\ benefits\ for\ seniors|tenpins\ voucher\ benefit\ for\ retirees|tenpins\ voucher\ benefits\ for\ retirees|tenpins\ voucher\ benefit\ for\ veterans|tenpins\ voucher\ benefits\ for\ veterans|tenpins\ voucher\ benefit\ for\ spouses|tenpins\ voucher\ benefits\ for\ spouses|tenpins\ voucher\ benefit\ for\ partners|tenpins\ voucher\ benefits\ for\ partners|tenpins\ voucher\ benefit\ for\ families|tenpins\ voucher\ benefits\ for\ families|tenpins\ voucher\ benefit\ for\ dependents|tenpins\ voucher\ benefits\ for\ dependents|tenpins\ voucher\ benefit\ card|tenpins\ voucher\ benefits\ card|tenpins\ voucher\ benefit\ pass|tenpins\ voucher\ benefits\ pass|tenpins\ voucher\ benefit\ access|tenpins\ voucher\ benefits\ access|tenpins\ voucher\ benefit\ entry|tenpins\ voucher\ benefits\ entry|tenpins\ voucher\ benefit\ \$1000|tenpins\ voucher\ benefits\ \$1000|tenpins\ voucher\ benefit\ worth\ \$1000|tenpins\ voucher\ benefits\ worth\ \$1000|tenpins\ voucher\ benefit\ up\ to\ \$1000|tenpins\ voucher\ benefits\ up\ to\ \$1000|tenpins\ voucher\ benefit\ \$125|tenpins\ voucher\ benefits\ \$125|tenpins\ voucher\ benefit\ \$175|tenpins\ voucher\ benefits\ \$175|tenpins\ voucher\ benefit\ for\ grandparents|tenpins\ voucher\ benefits\ for\ grandparents|tenpins\ voucher\ benefit\ for\ toddlers|tenpins\ voucher\ benefits\ for\ toddlers|tenpins\ voucher\ benefit\ for\ infants|tenpins\ voucher\ benefits\ for\ infants|tenpins\ voucher\ benefit\ for\ babies|tenpins\ voucher\ benefits\ for\ babies|tenpins\ voucher\ benefit\ for\ teens|tenpins\ voucher\ benefits\ for\ teens|tenpins\ voucher\ benefit\ for\ teenagers|tenpins\ voucher\ benefits\ for\ teenagers|tenpins\ voucher\ benefit\ for\ adults|tenpins\ voucher\ benefits\ for\ adults|tenpins\ voucher\ benefit\ for\ women|tenpins\ voucher\ benefits\ for\ women|tenpins\ voucher\ benefit\ for\ men|tenpins\ voucher\ benefits\ for\ men|tenpins\ voucher\ benefit\ for\ girls|tenpins\ voucher\ benefits\ for\ girls|tenpins\ voucher\ benefit\ for\ boys|tenpins\ voucher\ benefits\ for\ boys|tenpins\ voucher\ benefit\ ticket|tenpins\ voucher\ benefits\ ticket|tenpins\ voucher\ benefits\ voucher|tenpins\ voucher\ benefit\ membership|tenpins\ voucher\ benefits\ membership|tenpins\ voucher\ benefit\ subscription|tenpins\ voucher\ benefits\ subscription|tenpins\ voucher\ benefit\ \$1500|tenpins\ voucher\ benefits\ \$1500|tenpins\ voucher\ benefit\ worth\ \$1500|tenpins\ voucher\ benefits\ worth\ \$1500|tenpins\ voucher\ benefit\ up\ to\ \$1500|tenpins\ voucher\ benefits\ up\ to\ \$1500|tenpins\ voucher\ benefit\ \$225|tenpins\ voucher\ benefits\ \$225|tenpins\ voucher\ benefit\ \$275|tenpins\ voucher\ benefits\ \$275|tenpins\ voucher\ benefit\ is\ included|tenpins\ voucher\ benefits\ are\ included|tenpins\ voucher\ benefit\ is\ provided|tenpins\ voucher\ benefits\ are\ provided|tenpins\ voucher\ benefit\ \-\ included|tenpins\ voucher\ benefits\ \-\ included|tenpins\ voucher\ benefit\ \-\ provided|tenpins\ voucher\ benefits\ \-\ provided|a\ monthly\ tenpins\ voucher\ benefit|a\ monthly\ tenpins\ voucher\ benefits|the\ monthly\ tenpins\ voucher\ benefit|tenpins\ voucher\ benefit\ per\ month|tenpins\ voucher\ benefits\ per\ month|tenpins\ voucher\ benefit\ per\ year|tenpins\ voucher\ benefits\ per\ year|tenpins\ voucher\ benefit\ \(worth\ \$100\)|tenpins\ voucher\ benefits\ \(worth\ \$100\)|tenpins\ voucher\ benefit\ \&\ more|tenpins\ voucher\ benefits\ \&\ more|tenpins\ voucher\ benefit\ from\ day\ one|tenpins\ voucher\ benefits\ from\ day\ one|tenpins\ voucher\ benefit\ for\ every\ employee|tenpins\ voucher\ benefits\ for\ every\ employee|tenpins\ voucher\ benefit\ for\ each\ employee|tenpins\ voucher\ benefits\ for\ each\ employee|tenpins\ voucher\ benefit\ for\ every\ worker|tenpins\ voucher\ benefits\ for\ every\ worker|tenpins\ voucher\ benefit\ for\ each\ worker|tenpins\ voucher\ benefits\ for\ each\ worker|tenpins\ voucher\ benefit\ for\ employee|tenpins\ voucher\ benefits\ for\ employee|tenpins\ voucher\ benefit\ for\ worker|tenpins\ voucher\ benefits\ for\ worker|tenpins\ voucher\ benefit\ for\ all\ the\ staff|tenpins\ voucher\ benefits\ for\ all\ the\ staff|tenpins\ voucher\ benefit\ for\ all\ the\ employees|tenpins\ voucher\ benefits\ for\ all\ the\ employees|tenpins\ voucher\ benefit\ perks|tenpins\ voucher\ benefits\ perks|tenpins\ voucher\ benefit\ weekly|tenpins\ voucher\ benefits\ weekly|tenpins\ voucher\ benefit\ \$700|tenpins\ voucher\ benefits\ \$700|tenpins\ voucher\ benefit\ \$500|tenpins\ voucher\ benefits\ \$500|tenpins\ voucher\ benefit\ worth\ \$950|tenpins\ voucher\ benefits\ worth\ \$950|tenpins\ voucher\ benefit\ worth\ \$700|tenpins\ voucher\ benefits\ worth\ \$700|tenpins\ voucher\ benefit\ up\ to\ \$700|tenpins\ voucher\ benefits\ up\ to\ \$700|tenpins\ voucher\ benefit\ for\ sons|tenpins\ voucher\ benefits\ for\ sons|tenpins\ voucher\ benefit\ for\ daughters|tenpins\ voucher\ benefits\ for\ daughters|tenpins\ voucher\ benefit\ for\ siblings|tenpins\ voucher\ benefits\ for\ siblings|tenpins\ voucher\ benefit\ for\ brothers|tenpins\ voucher\ benefits\ for\ brothers|tenpins\ voucher\ benefit\ for\ sisters|tenpins\ voucher\ benefits\ for\ sisters|tenpins\ voucher\ benefit\ for\ husbands|tenpins\ voucher\ benefits\ for\ husbands|tenpins\ voucher\ benefit\ for\ wives|tenpins\ voucher\ benefits\ for\ wives|tenpins\ voucher\ benefit\ for\ grandchildren|tenpins\ voucher\ benefits\ for\ grandchildren|tenpins\ voucher\ benefit\ for\ nieces|tenpins\ voucher\ benefits\ for\ nieces|tenpins\ voucher\ benefit\ for\ nephews|tenpins\ voucher\ benefits\ for\ nephews|tenpins\ voucher\ benefit\ for\ uncles|tenpins\ voucher\ benefits\ for\ uncles|tenpins\ voucher\ benefit\ for\ aunts|tenpins\ voucher\ benefits\ for\ aunts|tenpins\ voucher\ benefit\ for\ cousins|tenpins\ voucher\ benefits\ for\ cousins|tenpins\ voucher\ benefit\ wallet|tenpins\ voucher\ benefits\ wallet|tenpins\ voucher\ benefit\ gift|tenpins\ voucher\ benefits\ gift|tenpins\ voucher\ benefit\ coupon|tenpins\ voucher\ benefits\ coupon|tenpins\ voucher\ benefit\ deal|tenpins\ voucher\ benefits\ deal|tenpins\ voucher\ benefit\ credit\ card|tenpins\ voucher\ benefits\ credit\ card|tenpins\ voucher\ benefit\ gift\ card|tenpins\ voucher\ benefits\ gift\ card|tenpins\ voucher\ benefit\ \$2000|tenpins\ voucher\ benefits\ \$2000|tenpins\ voucher\ benefit\ worth\ \$2000|tenpins\ voucher\ benefits\ worth\ \$2000|tenpins\ voucher\ benefit\ up\ to\ \$2000|tenpins\ voucher\ benefits\ up\ to\ \$2000|tenpins\ voucher\ benefit\ \$325|tenpins\ voucher\ benefits\ \$325|tenpins\ voucher\ benefit\ \$375|tenpins\ voucher\ benefits\ \$375|tenpins\ voucher\ benefit…|tenpins\ voucher\ benefits…|tenpins\ voucher\ benefit\ …|tenpins\ voucher\ benefits\ …|tenpins\ voucher\ benefit\-|tenpins\ voucher\ benefits\-|tenpins\ voucher\ benefit\ \-|tenpins\ voucher\ benefits\ \-|tenpins\ voucher\ benefit–|tenpins\ voucher\ benefits–|tenpins\ voucher\ benefit—|tenpins\ voucher\ benefits—|tenpins\ voucher\ benefit\ wallet\ for\ employees|tenpins\ voucher\ benefits\ wallet\ for\ employees|tenpins\ voucher\ benefit\ wallet\ for\ staff|tenpins\ voucher\ benefits\ wallet\ for\ staff|tenpins\ voucher\ benefit\ for\ in\-laws|tenpins\ voucher\ benefits\ for\ in\-laws|tenpins\ voucher\ benefit\ for\ stepchildren|tenpins\ voucher\ benefits\ for\ stepchildren|tenpins\ voucher\ benefit\ for\ stepkids|tenpins\ voucher\ benefits\ for\ stepkids|tenpins\ voucher\ benefit\ for\ foster\ children|tenpins\ voucher\ benefits\ for\ foster\ children|tenpins\ voucher\ benefit\ for\ adopted\ children|tenpins\ voucher\ benefits\ for\ adopted\ children|tenpins\ voucher\ benefit\ for\ godchildren|tenpins\ voucher\ benefits\ for\ godchildren|tenpins\ voucher\ benefit\ for\ grandsons|tenpins\ voucher\ benefits\ for\ grandsons|tenpins\ voucher\ benefit\ for\ granddaughters|tenpins\ voucher\ benefits\ for\ granddaughters|tenpins\ voucher\ benefit\ for\ great\-grandchildren|tenpins\ voucher\ benefits\ for\ great\-grandchildren|tenpins\ voucher\ benefit\ for\ parents\-in\-law|tenpins\ voucher\ benefits\ for\ parents\-in\-law|tenpins\ voucher\ benefit\ for\ mothers\-in\-law|tenpins\ voucher\ benefits\ for\ mothers\-in\-law|tenpins\ voucher\ benefit\ for\ fathers\-in\-law|tenpins\ voucher\ benefits\ for\ fathers\-in\-law|tenpins\ voucher\ benefit\ for\ sisters\-in\-law|tenpins\ voucher\ benefits\ for\ sisters\-in\-law|tenpins\ voucher\ benefit\ for\ brothers\-in\-law|tenpins\ voucher\ benefits\ for\ brothers\-in\-law|tenpins\ voucher\ benefit\ check|tenpins\ voucher\ benefits\ check|tenpins\ voucher\ benefit\ payout|tenpins\ voucher\ benefits\ payout|tenpins\ voucher\ benefit\ app|tenpins\ voucher\ benefits\ app|tenpins\ voucher\ benefit\ portal|tenpins\ voucher\ benefits\ portal|tenpins\ voucher\ benefit\ account|tenpins\ voucher\ benefits\ account|tenpins\ voucher\ benefit\ balance|tenpins\ voucher\ benefits\ balance|tenpins\ voucher\ benefit\ \$2500|tenpins\ voucher\ benefits\ \$2500|tenpins\ voucher\ benefit\ worth\ \$2500|tenpins\ voucher\ benefits\ worth\ \$2500|tenpins\ voucher\ benefit\ up\ to\ \$2500|tenpins\ voucher\ benefits\ up\ to\ \$2500|tenpins\ voucher\ benefit\ \$100|tenpins\ voucher\ benefits\ \$100|tenpins\ voucher\ benefit\ \$425|tenpins\ voucher\ benefits\ \$425|tenpins\ voucher\ benefit\ \$475|tenpins\ voucher\ benefits\ \$475|tenpins\ voucher\ benefit\ each\ month|tenpins\ voucher\ benefits\ each\ month|tenpins\ voucher\ benefit\ every\ month|tenpins\ voucher\ benefits\ every\ month|tenpins\ voucher\ benefit\ each\ year|tenpins\ voucher\ benefits\ each\ year|tenpins\ voucher\ benefit\ every\ year|tenpins\ voucher\ benefits\ every\ year|tenpins\ voucher\ benefit\ each\ week|tenpins\ voucher\ benefits\ each\ week|tenpins\ voucher\ benefit\ every\ week|tenpins\ voucher\ benefits\ every\ week|tenpins\ voucher\ benefit\ each\ day|tenpins\ voucher\ benefits\ each\ day|tenpins\ voucher\ benefit\ every\ day|tenpins\ voucher\ benefits\ every\ day|tenpins\ voucher\ benefit\ per\ week|tenpins\ voucher\ benefits\ per\ week|tenpins\ voucher\ benefit\ per\ day|tenpins\ voucher\ benefits\ per\ day|tenpins\ voucher\ benefit;|tenpins\ voucher\ benefits;|tenpins\ voucher\ benefit,|tenpins\ voucher\ benefits,|tenpins\ voucher\ benefit\ check\ for\ employees|tenpins\ voucher\ benefits\ check\ for\ employees|tenpins\ voucher\ benefit\ account\ for\ staff|tenpins\ voucher\ benefits\ account\ for\ staff|free\ tenpins\ voucher\ benefits\ for\ all\ staff|free\ tenpins\ voucher\ benefit\ for\ all\ employees|free\ tenpins\ voucher\ benefits\ for\ all\ employees|free\ tenpins\ voucher\ benefits\ for\ team|free\ tenpins\ voucher\ benefit\ for\ volunteers|free\ tenpins\ voucher\ benefits\ for\ volunteers|free\ tenpins\ voucher\ benefit\ for\ workers|free\ tenpins\ voucher\ benefits\ for\ workers|free\ tenpins\ voucher\ benefit\ for\ everyone|free\ tenpins\ voucher\ benefits\ for\ everyone|free\ tenpins\ voucher\ benefit\ for\ team\ members|free\ tenpins\ voucher\ benefits\ for\ team\ members|free\ tenpins\ voucher\ benefit\ for\ colleagues|free\ tenpins\ voucher\ benefits\ for\ colleagues|includes\ tenpins\ voucher\ benefit\ for\ staff|includes\ tenpins\ voucher\ benefits\ for\ staff|includes\ tenpins\ voucher\ benefit\ for\ employees|includes\ tenpins\ voucher\ benefits\ for\ employees|includes\ tenpins\ voucher\ benefit\ for\ all\ staff|includes\ tenpins\ voucher\ benefits\ for\ all\ staff|includes\ tenpins\ voucher\ benefit\ for\ all\ employees|includes\ tenpins\ voucher\ benefits\ for\ all\ employees|includes\ tenpins\ voucher\ benefit\ for\ team|includes\ tenpins\ voucher\ benefits\ for\ team|includes\ tenpins\ voucher\ benefit\ for\ volunteers|includes\ tenpins\ voucher\ benefits\ for\ volunteers|includes\ tenpins\ voucher\ benefit\ for\ workers|includes\ tenpins\ voucher\ benefits\ for\ workers|includes\ tenpins\ voucher\ benefit\ for\ everyone|includes\ tenpins\ voucher\ benefits\ for\ everyone|includes\ tenpins\ voucher\ benefit\ for\ team\ members|includes\ tenpins\ voucher\ benefits\ for\ team\ members|includes\ tenpins\ voucher\ benefit\ for\ colleagues|includes\ tenpins\ voucher\ benefits\ for\ colleagues|with\ tenpins\ voucher\ benefit\ for\ staff|with\ tenpins\ voucher\ benefits\ for\ staff|with\ tenpins\ voucher\ benefit\ for\ employees|with\ tenpins\ voucher\ benefits\ for\ employees|with\ tenpins\ voucher\ benefit\ for\ all\ staff|with\ tenpins\ voucher\ benefits\ for\ all\ staff|with\ tenpins\ voucher\ benefit\ for\ all\ employees|with\ tenpins\ voucher\ benefits\ for\ all\ employees|with\ tenpins\ voucher\ benefit\ for\ team|with\ tenpins\ voucher\ benefits\ for\ team|with\ tenpins\ voucher\ benefit\ for\ volunteers|with\ tenpins\ voucher\ benefits\ for\ volunteers|with\ tenpins\ voucher\ benefit\ for\ workers|with\ tenpins\ voucher\ benefits\ for\ workers|with\ tenpins\ voucher\ benefit\ for\ everyone|with\ tenpins\ voucher\ benefits\ for\ everyone|with\ tenpins\ voucher\ benefit\ for\ team\ members|with\ tenpins\ voucher\ benefits\ for\ team\ members|with\ tenpins\ voucher\ benefit\ for\ colleagues|with\ tenpins\ voucher\ benefits\ for\ colleagues|our\ tenpins\ voucher\ benefits\ for\ employees|our\ tenpins\ voucher\ benefit\ for\ all\ staff|our\ tenpins\ voucher\ benefits\ for\ all\ staff|our\ tenpins\ voucher\ benefit\ for\ all\ employees|our\ tenpins\ voucher\ benefits\ for\ all\ employees|our\ tenpins\ voucher\ benefits\ for\ team|our\ tenpins\ voucher\ benefit\ for\ volunteers|our\ tenpins\ voucher\ benefits\ for\ volunteers|our\ tenpins\ voucher\ benefit\ for\ workers|our\ tenpins\ voucher\ benefits\ for\ workers|our\ tenpins\ voucher\ benefit\ for\ everyone|our\ tenpins\ voucher\ benefits\ for\ everyone|our\ tenpins\ voucher\ benefit\ for\ team\ members|our\ tenpins\ voucher\ benefits\ for\ team\ members|our\ tenpins\ voucher\ benefit\ for\ colleagues|our\ tenpins\ voucher\ benefits\ for\ colleagues|your\ tenpins\ voucher\ benefits\ for\ staff|your\ tenpins\ voucher\ benefit\ for\ employees|your\ tenpins\ voucher\ benefits\ for\ employees|your\ tenpins\ voucher\ benefit\ for\ all\ staff|your\ tenpins\ voucher\ benefits\ for\ all\ staff|your\ tenpins\ voucher\ benefit\ for\ all\ employees|your\ tenpins\ voucher\ benefits\ for\ all\ employees|your\ tenpins\ voucher\ benefit\ for\ team|your\ tenpins\ voucher\ benefits\ for\ team|your\ tenpins\ voucher\ benefit\ for\ volunteers|your\ tenpins\ voucher\ benefits\ for\ volunteers|your\ tenpins\ voucher\ benefit\ for\ workers|your\ tenpins\ voucher\ benefits\ for\ workers|your\ tenpins\ voucher\ benefit\ for\ everyone|your\ tenpins\ voucher\ benefits\ for\ everyone|your\ tenpins\ voucher\ benefit\ for\ team\ members|your\ tenpins\ voucher\ benefits\ for\ team\ members|your\ tenpins\ voucher\ benefit\ for\ colleagues|your\ tenpins\ voucher\ benefits\ for\ colleagues|tenpins\ voucher\ benefit\ for\ widows|tenpins\ voucher\ benefits\ for\ widows|tenpins\ voucher\ benefit\ for\ widowers|tenpins\ voucher\ benefits\ for\ widowers|tenpins\ voucher\ benefit\ for\ orphans|tenpins\ voucher\ benefits\ for\ orphans|tenpins\ voucher\ benefit\ for\ foster\ parents|tenpins\ voucher\ benefits\ for\ foster\ parents|tenpins\ voucher\ benefit\ for\ single\ parents|tenpins\ voucher\ benefits\ for\ single\ parents|tenpins\ voucher\ benefit\ for\ new\ parents|tenpins\ voucher\ benefits\ for\ new\ parents|tenpins\ voucher\ benefit\ for\ expecting\ mothers|tenpins\ voucher\ benefits\ for\ expecting\ mothers|tenpins\ voucher\ benefit\ for\ pregnant\ women|tenpins\ voucher\ benefits\ for\ pregnant\ women|tenpins\ voucher\ benefit\ helpline|tenpins\ voucher\ benefits\ helpline|tenpins\ voucher\ benefit\ hotline|tenpins\ voucher\ benefits\ hotline|tenpins\ voucher\ benefit\ center|tenpins\ voucher\ benefits\ center|tenpins\ voucher\ benefit\ centre|tenpins\ voucher\ benefits\ centre|tenpins\ voucher\ benefit\ office|tenpins\ voucher\ benefits\ office|tenpins\ voucher\ benefit\ desk|tenpins\ voucher\ benefits\ desk|tenpins\ voucher\ benefit\ line|tenpins\ voucher\ benefits\ line|tenpins\ voucher\ benefit\ \$3000|tenpins\ voucher\ benefits\ \$3000|tenpins\ voucher\ benefit\ worth\ \$3000|tenpins\ voucher\ benefits\ worth\ \$3000|tenpins\ voucher\ benefit\ up\ to\ \$3000|tenpins\ voucher\ benefits\ up\ to\ \$3000|tenpins\ voucher\ benefit\ \$525|tenpins\ voucher\ benefits\ \$525|tenpins\ voucher\ benefit\ \$575|tenpins\ voucher\ benefits\ \$575|tenpins\ voucher\ benefit\ twice\ a\ month|tenpins\ voucher\ benefits\ twice\ a\ month|tenpins\ voucher\ benefit\ twice\ a\ year|tenpins\ voucher\ benefits\ twice\ a\ year|tenpins\ voucher\ benefit\ once\ a\ month|tenpins\ voucher\ benefits\ once\ a\ month|tenpins\ voucher\ benefit\ once\ a\ year|tenpins\ voucher\ benefits\ once\ a\ year|tenpins\ voucher\ benefit\.\.|tenpins\ voucher\ benefits\.\.|free\ tenpins\-voucher\ benefit|free\ tenpins\-voucher\ benefits|includes\ tenpins\-voucher\ benefit|includes\ tenpins\-voucher\ benefits|with\ tenpins\-voucher\ benefit|with\ tenpins\-voucher\ benefits|our\ tenpins\-voucher\ benefit|our\ tenpins\-voucher\ benefits|your\ tenpins\-voucher\ benefit|your\ tenpins\-voucher\ benefits|a\ tenpins\-voucher\ benefits|the\ tenpins\-voucher\ benefit|monthly\ tenpins\-voucher\ benefit|monthly\ tenpins\-voucher\ benefits|annual\ tenpins\-voucher\ benefit|annual\ tenpins\-voucher\ benefits|generous\ tenpins\-voucher\ benefit|generous\ tenpins\-voucher\ benefits|paid\ tenpins\-voucher\ benefit|paid\ tenpins\-voucher\ benefits|tenpins\-voucher\ benefits\ for\ employees|tenpins\-voucher\ benefits\ for\ all\ staff|tenpins\-voucher\ benefits\ for\ all\ employees|tenpins\-voucher\ benefits\ for\ team|tenpins\-voucher\ benefit\ for\ volunteers|tenpins\-voucher\ benefits\ for\ volunteers|tenpins\-voucher\ benefit\ for\ workers|tenpins\-voucher\ benefits\ for\ workers|tenpins\-voucher\ benefit\ for\ everyone|tenpins\-voucher\ benefits\ for\ everyone|tenpins\-voucher\ benefit\ for\ team\ members|tenpins\-voucher\ benefits\ for\ team\ members|tenpins\-voucher\ benefit\ for\ colleagues|tenpins\-voucher\ benefits\ for\ colleagues|tenpins\-voucher\ benefit\ for\ contractors|tenpins\-voucher\ benefits\ for\ contractors|tenpins\-voucher\ benefit\ for\ interns|tenpins\-voucher\ benefits\ for\ interns|tenpins\-voucher\ benefit\ package|tenpins\-voucher\ benefits\ package|tenpins\-voucher\ benefit\ scheme|tenpins\-voucher\ benefits\ scheme|tenpins\-voucher\ benefit\ policy|tenpins\-voucher\ benefits\ policy|tenpins\-voucher\ benefit\ perk|tenpins\-voucher\ benefits\ perk|tenpins\-voucher\ benefit\ options|tenpins\-voucher\ benefits\ options|tenpins\ voucher\ benefit\ \$3500|tenpins\ voucher\ benefits\ \$3500|tenpins\ voucher\ benefit\ worth\ \$3500|tenpins\ voucher\ benefits\ worth\ \$3500|tenpins\ voucher\ benefit\ up\ to\ \$3500|tenpins\ voucher\ benefits\ up\ to\ \$3500|tenpins\ voucher\ benefit\ \$625|tenpins\ voucher\ benefits\ \$625|tenpins\ voucher\ benefit\ \$675|tenpins\ voucher\ benefits\ \$675|tenpins\ voucher\ benefit\ for\ stepparents|tenpins\ voucher\ benefits\ for\ stepparents|tenpins\ voucher\ benefit\ for\ stepmothers|tenpins\ voucher\ benefits\ for\ stepmothers|tenpins\ voucher\ benefit\ for\ stepfathers|tenpins\ voucher\ benefits\ for\ stepfathers|tenpins\ voucher\ benefit\ for\ godparents|tenpins\ voucher\ benefits\ for\ godparents|tenpins\ voucher\ benefit\ for\ godmothers|tenpins\ voucher\ benefits\ for\ godmothers|tenpins\ voucher\ benefit\ for\ godfathers|tenpins\ voucher\ benefits\ for\ godfathers|tenpins\ voucher\ benefit\ for\ boyfriends|tenpins\ voucher\ benefits\ for\ boyfriends|tenpins\ voucher\ benefit\ for\ girlfriends|tenpins\ voucher\ benefits\ for\ girlfriends|tenpins\ voucher\ benefit\ marketplace|tenpins\ voucher\ benefits\ marketplace|tenpins\ voucher\ benefit\ store|tenpins\ voucher\ benefits\ store|tenpins\ voucher\ benefit\ shop|tenpins\ voucher\ benefits\ shop|tenpins\ voucher\ benefit\ catalog|tenpins\ voucher\ benefits\ catalog|tenpins\ voucher\ benefit\ catalogue|tenpins\ voucher\ benefits\ catalogue|tenpins\ voucher\ benefit\ directory|tenpins\ voucher\ benefits\ directory|tenpins\ voucher\ benefit\ guide|tenpins\ voucher\ benefits\ guide|tenpins\ voucher\ benefit\ handbook|tenpins\ voucher\ benefits\ handbook|tenpins\ voucher\ benefit\ every\ other\ month|tenpins\ voucher\ benefits\ every\ other\ month|tenpins\ voucher\ benefit\ every\ other\ year|tenpins\ voucher\ benefits\ every\ other\ year|tenpins\ voucher\ benefit\ every\ other\ week|tenpins\ voucher\ benefits\ every\ other\ week|tenpins\ voucher\ benefit\ twice\ weekly|tenpins\ voucher\ benefits\ twice\ weekly|tenpins\ voucher\ benefit\ twice\ monthly|tenpins\ voucher\ benefits\ twice\ monthly|tenpins\ voucher\ benefit\ twice\ yearly|tenpins\ voucher\ benefits\ twice\ yearly|tenpins\ voucher\ benefit\ once\ weekly|tenpins\ voucher\ benefits\ once\ weekly|tenpins\ voucher\ benefits\.\.\.|"tenpins\ voucher\ benefit"|"tenpins\ voucher\ benefits"|'tenpins\ voucher\ benefit'|'tenpins\ voucher\ benefits'|“tenpins\ voucher\ benefit”|“tenpins\ voucher\ benefits”|‘tenpins\ voucher\ benefit’|‘tenpins\ voucher\ benefits’|\[tenpins\ voucher\ benefit\]|\[tenpins\ voucher\ benefits\]|\{tenpins\ voucher\ benefit\}|\{tenpins\ voucher\ benefits\}|«tenpins\ voucher\ benefit»|«tenpins\ voucher\ benefits»|\(tenpins\ voucher\ benefit|\(tenpins\ voucher\ benefits|\[tenpins\ voucher\ benefit|\[tenpins\ voucher\ benefits|tenpins​\ voucher\ benefit|tenpins​\ voucher\ benefits|tenpins\ voucher\ bene​fit|tenpins\ voucher\ bene​fits|tenpins‌\ voucher\ benefit|tenpins‌\ voucher\ benefits|tenpins\ voucher\ bene‌fit|tenpins\ voucher\ bene‌fits|tenpins‍\ voucher\ benefit|tenpins‍\ voucher\ benefits|tenpins\ voucher\ bene‍fit|tenpins\ voucher\ bene‍fits|tenpins­\ voucher\ benefit|tenpins­\ voucher\ benefits|tenpins\ voucher\ bene­fit|tenpins\ voucher\ bene­fits|tenpins⁠\ voucher\ benefit|tenpins⁠\ voucher\ benefits|tenpins\ voucher\ bene⁠fit|tenpins\ voucher\ bene⁠fits|tenpins﻿\ voucher\ benefit|tenpins﻿\ voucher\ benefits|tenpins\ voucher\ bene﻿fit|tenpins\ voucher\ bene﻿fits|tenpins\ voucher\ benefit\ \&\ perks|tenpins\ voucher\ benefits\ \&\ perks|tenpins\ voucher\ benefit\ \+\ perks|tenpins\ voucher\ benefits\ \+\ perks|tenpins\ voucher\ benefit\ \&\ benefits|tenpins\ voucher\ benefits\ \&\ benefits|tenpins\ voucher\ benefit\ \+\ benefits|tenpins\ voucher\ benefits\ \+\ benefits|tenpins\ voucher\ benefit\ \&\ extras|tenpins\ voucher\ benefits\ \&\ extras|tenpins\ voucher\ benefit\ \+\ extras|tenpins\ voucher\ benefits\ \+\ extras|plus\ tenpins\ voucher\ benefit|plus\ tenpins\ voucher\ benefits|plus\ tenpins\ voucher\ benefit\ program|plus\ tenpins\ voucher\ benefits\ program|also\ tenpins\ voucher\ benefit|also\ tenpins\ voucher\ benefits|also\ tenpins\ voucher\ benefit\ program|also\ tenpins\ voucher\ benefits\ program|our\ tenpins\ voucher\ benefit\ scheme|our\ tenpins\ voucher\ benefits\ scheme|our\ tenpins\ voucher\ benefit\ perk|our\ tenpins\ voucher\ benefits\ perk|your\ tenpins\ voucher\ benefits\ program|your\ tenpins\ voucher\ benefits\ plan|your\ tenpins\ voucher\ benefit\ package|your\ tenpins\ voucher\ benefits\ package|your\ tenpins\ voucher\ benefit\ scheme|your\ tenpins\ voucher\ benefits\ scheme|your\ tenpins\ voucher\ benefit\ perk|your\ tenpins\ voucher\ benefits\ perk|the\ tenpins\ voucher\ benefits\ program|the\ tenpins\ voucher\ benefits\ scheme|the\ tenpins\ voucher\ benefits\ perk|a\ tenpins\ voucher\ benefits\ scheme|a\ tenpins\ voucher\ benefits\ perk|free\ tenpins\ voucher\ benefit\ package|free\ tenpins\ voucher\ benefits\ package|free\ tenpins\ voucher\ benefit\ scheme|free\ tenpins\ voucher\ benefits\ scheme|free\ tenpins\ voucher\ benefit\ perk|free\ tenpins\ voucher\ benefits\ perk|staff\ tenpins\ voucher\ benefits\ program|staff\ tenpins\ voucher\ benefit\ plan|staff\ tenpins\ voucher\ benefits\ plan|staff\ tenpins\ voucher\ benefit\ package|staff\ tenpins\ voucher\ benefits\ package|staff\ tenpins\ voucher\ benefit\ scheme|staff\ tenpins\ voucher\ benefits\ scheme|staff\ tenpins\ voucher\ benefit\ perk|staff\ tenpins\ voucher\ benefits\ perk|employee\ tenpins\ voucher\ benefits\ plan|employee\ tenpins\ voucher\ benefit\ package|employee\ tenpins\ voucher\ benefits\ package|employee\ tenpins\ voucher\ benefit\ scheme|employee\ tenpins\ voucher\ benefits\ scheme|employee\ tenpins\ voucher\ benefit\ perk|employee\ tenpins\ voucher\ benefits\ perk|monthly\ tenpins\ voucher\ benefit\ scheme|monthly\ tenpins\ voucher\ benefits\ scheme|monthly\ tenpins\ voucher\ benefit\ perk|monthly\ tenpins\ voucher\ benefits\ perk|annual\ tenpins\ voucher\ benefits\ program|annual\ tenpins\ voucher\ benefits\ plan|annual\ tenpins\ voucher\ benefits\ package|annual\ tenpins\ voucher\ benefit\ scheme|annual\ tenpins\ voucher\ benefits\ scheme|annual\ tenpins\ voucher\ benefit\ perk|annual\ tenpins\ voucher\ benefits\ perk|generous\ tenpins\ voucher\ benefits\ plan|generous\ tenpins\ voucher\ benefits\ package|generous\ tenpins\ voucher\ benefit\ scheme|generous\ tenpins\ voucher\ benefits\ scheme|generous\ tenpins\ voucher\ benefit\ perk|generous\ tenpins\ voucher\ benefits\ perk|paid\ tenpins\ voucher\ benefit\ program|paid\ tenpins\ voucher\ benefits\ program|paid\ tenpins\ voucher\ benefit\ plan|paid\ tenpins\ voucher\ benefits\ plan|paid\ tenpins\ voucher\ benefit\ package|paid\ tenpins\ voucher\ benefits\ package|paid\ tenpins\ voucher\ benefit\ scheme|paid\ tenpins\ voucher\ benefits\ scheme|paid\ tenpins\ voucher\ benefit\ perk|paid\ tenpins\ voucher\ benefits\ perk|includes\ tenpins\ voucher\ benefits\ program|includes\ tenpins\ voucher\ benefit\ plan|includes\ tenpins\ voucher\ benefits\ plan|includes\ tenpins\ voucher\ benefit\ package|includes\ tenpins\ voucher\ benefits\ package|includes\ tenpins\ voucher\ benefit\ scheme|includes\ tenpins\ voucher\ benefits\ scheme|includes\ tenpins\ voucher\ benefit\ perk|includes\ tenpins\ voucher\ benefits\ perk|with\ tenpins\ voucher\ benefit\ program|with\ tenpins\ voucher\ benefits\ program|with\ tenpins\ voucher\ benefit\ plan|with\ tenpins\ voucher\ benefits\ plan|with\ tenpins\ voucher\ benefit\ package|with\ tenpins\ voucher\ benefits\ package|with\ tenpins\ voucher\ benefit\ scheme|with\ tenpins\ voucher\ benefits\ scheme|with\ tenpins\ voucher\ benefit\ perk|with\ tenpins\ voucher\ benefits\ perk|tenpins\ voucher\ benefit\ for\ fiances|tenpins\ voucher\ benefits\ for\ fiances|tenpins\ voucher\ benefit\ for\ fiancees|tenpins\ voucher\ benefits\ for\ fiancees|tenpins\ voucher\ benefit\ for\ roommates|tenpins\ voucher\ benefits\ for\ roommates|tenpins\ voucher\ benefit\ for\ housemates|tenpins\ voucher\ benefits\ for\ housemates|tenpins\ voucher\ benefit\ for\ neighbors|tenpins\ voucher\ benefits\ for\ neighbors|tenpins\ voucher\ benefit\ for\ neighbours|tenpins\ voucher\ benefits\ for\ neighbours|tenpins\ voucher\ benefit\ for\ guests|tenpins\ voucher\ benefits\ for\ guests|tenpins\ voucher\ benefit\ for\ visitors|tenpins\ voucher\ benefits\ for\ visitors|tenpins\ voucher\ benefit\ lounge|tenpins\ voucher\ benefits\ lounge|tenpins\ voucher\ benefit\ room|tenpins\ voucher\ benefits\ room|tenpins\ voucher\ benefit\ space|tenpins\ voucher\ benefits\ space|tenpins\ voucher\ benefit\ area|tenpins\ voucher\ benefits\ area|tenpins\ voucher\ benefit\ zone|tenpins\ voucher\ benefits\ zone|tenpins\ voucher\ benefit\ corner|tenpins\ voucher\ benefits\ corner|tenpins\ voucher\ benefit\ hub|tenpins\ voucher\ benefits\ hub|tenpins\ voucher\ benefit\ club|tenpins\ voucher\ benefits\ club|tenpins\ voucher\ benefit\ \$4000|tenpins\ voucher\ benefits\ \$4000|tenpins\ voucher\ benefit\ worth\ \$4000|tenpins\ voucher\ benefits\ worth\ \$4000|tenpins\ voucher\ benefit\ up\ to\ \$4000|tenpins\ voucher\ benefits\ up\ to\ \$4000|tenpins\ voucher\ benefit\ \$725|tenpins\ voucher\ benefits\ \$725|tenpins\ voucher\ benefit\ \$775|tenpins\ voucher\ benefits\ \$775|tenpins\ voucher\ benefit\ every\ fortnight|tenpins\ voucher\ benefits\ every\ fortnight|tenpins\ voucher\ benefit\ fortnightly|tenpins\ voucher\ benefits\ fortnightly|tenpins\ voucher\ benefit\ biweekly|tenpins\ voucher\ benefits\ biweekly|tenpins\ voucher\ benefit\ every\ two\ weeks|tenpins\ voucher\ benefits\ every\ two\ weeks|tenpins\ voucher\ benefit\ every\ two\ months|tenpins\ voucher\ benefits\ every\ two\ months|tenpins\ voucher\ benefit\~|tenpins\ voucher\ benefits\~|tenpins\ voucher\ benefit\*|tenpins\ voucher\ benefits\*|tenpins\ voucher\ benefit\ for\ landlords|tenpins\ voucher\ benefits\ for\ landlords|tenpins\ voucher\ benefit\ for\ landladies|tenpins\ voucher\ benefits\ for\ landladies|tenpins\ voucher\ benefit\ for\ tenants|tenpins\ voucher\ benefits\ for\ tenants|tenpins\ voucher\ benefit\ for\ renters|tenpins\ voucher\ benefits\ for\ renters|tenpins\ voucher\ benefit\ for\ homeowners|tenpins\ voucher\ benefits\ for\ homeowners|tenpins\ voucher\ benefit\ for\ residents|tenpins\ voucher\ benefits\ for\ residents|tenpins\ voucher\ benefit\ for\ occupants|tenpins\ voucher\ benefits\ for\ occupants|tenpins\ voucher\ benefit\ for\ dwellers|tenpins\ voucher\ benefits\ for\ dwellers|tenpins\ voucher\ benefit\ for\ lodgers|tenpins\ voucher\ benefits\ for\ lodgers|tenpins\ voucher\ benefit\ for\ boarders|tenpins\ voucher\ benefits\ for\ boarders|tenpins\ voucher\ benefit\ arena|tenpins\ voucher\ benefits\ arena|tenpins\ voucher\ benefit\ stadium|tenpins\ voucher\ benefits\ stadium|tenpins\ voucher\ benefit\ venue|tenpins\ voucher\ benefits\ venue|tenpins\ voucher\ benefit\ campus|tenpins\ voucher\ benefits\ campus|tenpins\ voucher\ benefit\ facility|tenpins\ voucher\ benefits\ facility|tenpins\ voucher\ benefit\ complex|tenpins\ voucher\ benefits\ complex|tenpins\ voucher\ benefit\ pavilion|tenpins\ voucher\ benefits\ pavilion|tenpins\ voucher\ benefit\ terrace|tenpins\ voucher\ benefits\ terrace|tenpins\ voucher\ benefit\ balcony|tenpins\ voucher\ benefits\ balcony|tenpins\ voucher\ benefit\ deck|tenpins\ voucher\ benefits\ deck|tenpins\ voucher\ benefit\ patio|tenpins\ voucher\ benefits\ patio|tenpins\ voucher\ benefit\ \$4500|tenpins\ voucher\ benefits\ \$4500|tenpins\ voucher\ benefit\ worth\ \$4500|tenpins\ voucher\ benefits\ worth\ \$4500|tenpins\ voucher\ benefit\ up\ to\ \$4500|tenpins\ voucher\ benefits\ up\ to\ \$4500|tenpins\ voucher\ benefit\ \$825|tenpins\ voucher\ benefits\ \$825|tenpins\ voucher\ benefit\ \$875|tenpins\ voucher\ benefits\ \$875|tenpins\ voucher\ benefit\ each\ quarter|tenpins\ voucher\ benefits\ each\ quarter|tenpins\ voucher\ benefit\ per\ quarter|tenpins\ voucher\ benefits\ per\ quarter|tenpins\ voucher\ benefit\ every\ semester|tenpins\ voucher\ benefits\ every\ semester|tenpins\ voucher\ benefit\ each\ semester|tenpins\ voucher\ benefits\ each\ semester|tenpins\ voucher\ benefit\ per\ semester|tenpins\ voucher\ benefits\ per\ semester|tenpins\ voucher\ benefit\ every\ trimester|tenpins\ voucher\ benefits\ every\ trimester|tenpins\ voucher\ benefit\^|tenpins\ voucher\ benefits\^|tenpins\ voucher\ benefit\#|tenpins\ voucher\ benefits\#|tenpins\ voucher\ benefit@|tenpins\ voucher\ benefits@|•tenpins\ voucher\ benefit|•tenpins\ voucher\ benefits|\*\ tenpins\ voucher\ benefit|\*\ tenpins\ voucher\ benefits|>\ tenpins\ voucher\ benefit|>\ tenpins\ voucher\ benefits|—\ tenpins\ voucher\ benefit|—\ tenpins\ voucher\ benefits|–\ tenpins\ voucher\ benefit|–\ tenpins\ voucher\ benefits|enjoy\ tenpins\ voucher\ benefit|enjoy\ tenpins\ voucher\ benefits|enjoy\ tenpins\ voucher\ benefit\ program|enjoy\ tenpins\ voucher\ benefits\ program|get\ tenpins\ voucher\ benefit|get\ tenpins\ voucher\ benefits|get\ tenpins\ voucher\ benefit\ program|get\ tenpins\ voucher\ benefits\ program|receive\ tenpins\ voucher\ benefit|receive\ tenpins\ voucher\ benefits|receive\ tenpins\ voucher\ benefit\ program|receive\ tenpins\ voucher\ benefits\ program|offering\ tenpins\ voucher\ benefit|offering\ tenpins\ voucher\ benefits|offering\ tenpins\ voucher\ benefit\ program|offering\ tenpins\ voucher\ benefits\ program|providing\ tenpins\ voucher\ benefit|providing\ tenpins\ voucher\ benefits|providing\ tenpins\ voucher\ benefit\ program|providing\ tenpins\ voucher\ benefits\ program|featuring\ tenpins\ voucher\ benefit|featuring\ tenpins\ voucher\ benefits|featuring\ tenpins\ voucher\ benefit\ program|featuring\ tenpins\ voucher\ benefits\ program|tenpins\ voucher\ benefit\ \&\ rewards|tenpins\ voucher\ benefits\ \&\ rewards|tenpins\ voucher\ benefit\ \+\ rewards|tenpins\ voucher\ benefits\ \+\ rewards|tenpins\ voucher\ benefit\ \&\ savings|tenpins\ voucher\ benefits\ \&\ savings|tenpins\ voucher\ benefit\ \+\ savings|tenpins\ voucher\ benefits\ \+\ savings|tenpins\ voucher\ benefit\ \&\ discounts|tenpins\ voucher\ benefits\ \&\ discounts|tenpins\ voucher\ benefit\ \+\ discounts|tenpins\ voucher\ benefits\ \+\ discounts|‹tenpins\ voucher\ benefit›|‹tenpins\ voucher\ benefits›|„tenpins\ voucher\ benefit“|„tenpins\ voucher\ benefits“|〈tenpins\ voucher\ benefit〉|〈tenpins\ voucher\ benefits〉|​tenpins\ voucher\ benefit|​tenpins\ voucher\ benefits|tenpins\ voucher\ benefit​|tenpins\ voucher\ benefits​|⁠tenpins\ voucher\ benefit|⁠tenpins\ voucher\ benefits|tenpins\ voucher\ benefit⁠|tenpins\ voucher\ benefits⁠|﻿tenpins\ voucher\ benefit|﻿tenpins\ voucher\ benefits|tenpins\ voucher\ benefit﻿|tenpins\ voucher\ benefits﻿|great\ tenpins\ voucher\ benefit|great\ tenpins\ voucher\ benefits|great\ tenpins\ voucher\ benefit\ program|discounted\ tenpins\ voucher\ benefit|discounted\ tenpins\ voucher\ benefits|discounted\ tenpins\ voucher\ benefit\ program|employer\-paid\ tenpins\ voucher\ benefit|employer\-paid\ tenpins\ voucher\ benefits|employer\-paid\ tenpins\ voucher\ benefit\ program|company\-paid\ tenpins\ voucher\ benefit|company\-paid\ tenpins\ voucher\ benefits|company\-paid\ tenpins\ voucher\ benefit\ program|exclusive\ tenpins\ voucher\ benefit|exclusive\ tenpins\ voucher\ benefits|exclusive\ tenpins\ voucher\ benefit\ program|premium\ tenpins\ voucher\ benefit|premium\ tenpins\ voucher\ benefits|premium\ tenpins\ voucher\ benefit\ program|tenpins\ voucher\ benefit\ after\ probation|tenpins\ voucher\ benefits\ after\ probation|tenpins\ voucher\ benefit\ for\ part\-time\ employees|tenpins\ voucher\ benefits\ for\ part\-time\ employees|tenpins\ voucher\ benefit\ for\ full\-time\ employees|tenpins\ voucher\ benefits\ for\ full\-time\ employees|tenpins\ voucher\ benefit\?\?|tenpins\ voucher\ benefits\?\?|tenpins\ voucher\ benefits!\?|tenpins\ voucher\ benefit\ for\ customers|tenpins\ voucher\ benefits\ for\ customers|tenpins\ voucher\ benefit\ for\ clients|tenpins\ voucher\ benefits\ for\ clients|tenpins\ voucher\ benefits\ for\ members|tenpins\ voucher\ benefit\ for\ subscribers|tenpins\ voucher\ benefits\ for\ subscribers|tenpins\ voucher\ benefit\ for\ patrons|tenpins\ voucher\ benefits\ for\ patrons|tenpins\ voucher\ benefit\ for\ shoppers|tenpins\ voucher\ benefits\ for\ shoppers|tenpins\ voucher\ benefit\ for\ buyers|tenpins\ voucher\ benefits\ for\ buyers|tenpins\ voucher\ benefit\ for\ users|tenpins\ voucher\ benefits\ for\ users|tenpins\ voucher\ benefit\ studio|tenpins\ voucher\ benefits\ studio|tenpins\ voucher\ benefit\ gymnasium|tenpins\ voucher\ benefits\ gymnasium|tenpins\ voucher\ benefit\ courtyard|tenpins\ voucher\ benefits\ courtyard|tenpins\ voucher\ benefit\ garden|tenpins\ voucher\ benefits\ garden|tenpins\ voucher\ benefit\ rooftop|tenpins\ voucher\ benefits\ rooftop|tenpins\ voucher\ benefit\ clubhouse|tenpins\ voucher\ benefits\ clubhouse|tenpins\ voucher\ benefit\ lodge|tenpins\ voucher\ benefits\ lodge|tenpins\ voucher\ benefit\ resort|tenpins\ voucher\ benefits\ resort|tenpins\ voucher\ benefit\ \$5000|tenpins\ voucher\ benefits\ \$5000|tenpins\ voucher\ benefit\ worth\ \$5000|tenpins\ voucher\ benefits\ worth\ \$5000|tenpins\ voucher\ benefit\ up\ to\ \$5000|tenpins\ voucher\ benefits\ up\ to\ \$5000|tenpins\ voucher\ benefit\ \$925|tenpins\ voucher\ benefits\ \$925|tenpins\ voucher\ benefit\ \$975|tenpins\ voucher\ benefits\ \$975|tenpins\ voucher\ benefit\ per\ annum|tenpins\ voucher\ benefits\ per\ annum|tenpins\ voucher\ benefit\ each\ trimester|tenpins\ voucher\ benefits\ each\ trimester|tenpins\ voucher\ benefit\ per\ trimester|tenpins\ voucher\ benefits\ per\ trimester|tenpins\ voucher\ benefit\ every\ academic\ year|tenpins\ voucher\ benefits\ every\ academic\ year|tenpins\ voucher\ benefit\ each\ academic\ year|tenpins\ voucher\ benefits\ each\ academic\ year|claim\ tenpins\ voucher\ benefit|claim\ tenpins\ voucher\ benefits|redeem\ tenpins\ voucher\ benefit|redeem\ tenpins\ voucher\ benefits|unlock\ tenpins\ voucher\ benefit|unlock\ tenpins\ voucher\ benefits|access\ tenpins\ voucher\ benefit|access\ tenpins\ voucher\ benefits|explore\ tenpins\ voucher\ benefit|explore\ tenpins\ voucher\ benefits|discover\ tenpins\ voucher\ benefit|discover\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ \&\ bonuses|tenpins\ voucher\ benefits\ \&\ bonuses|tenpins\ voucher\ benefit\ \+\ bonuses|tenpins\ voucher\ benefits\ \+\ bonuses|tenpins\ voucher\ benefit\ \&\ offers|tenpins\ voucher\ benefits\ \&\ offers|tenpins\ voucher\ benefit\ \+\ offers|tenpins\ voucher\ benefits\ \+\ offers|tenpins\ voucher\ benefit\ \&\ deals|tenpins\ voucher\ benefits\ \&\ deals|tenpins\ voucher\ benefit\ \+\ deals|tenpins\ voucher\ benefits\ \+\ deals|《tenpins\ voucher\ benefit》|《tenpins\ voucher\ benefits》|「tenpins\ voucher\ benefit」|「tenpins\ voucher\ benefits」|【tenpins\ voucher\ benefit】|【tenpins\ voucher\ benefits】|tenpins\ voucher\ benefit%|tenpins\ voucher\ benefits%|amazing\ tenpins\ voucher\ benefit|amazing\ tenpins\ voucher\ benefits|amazing\ tenpins\ voucher\ benefit\ program|wonderful\ tenpins\ voucher\ benefit|wonderful\ tenpins\ voucher\ benefits|wonderful\ tenpins\ voucher\ benefit\ program|outstanding\ tenpins\ voucher\ benefit|outstanding\ tenpins\ voucher\ benefits|outstanding\ tenpins\ voucher\ benefit\ program|exceptional\ tenpins\ voucher\ benefit|exceptional\ tenpins\ voucher\ benefits|exceptional\ tenpins\ voucher\ benefit\ program|special\ tenpins\ voucher\ benefit|special\ tenpins\ voucher\ benefits|special\ tenpins\ voucher\ benefit\ program|unique\ tenpins\ voucher\ benefit|unique\ tenpins\ voucher\ benefits|unique\ tenpins\ voucher\ benefit\ program|\$200\ tenpins\ voucher\ benefit|\$200\ tenpins\ voucher\ benefits|\$500\ tenpins\ voucher\ benefit|\$500\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ up\ to\ \$500|tenpins\ voucher\ benefits\ up\ to\ \$500|tenpins\ voucher\ benefit\ on\ fridays|tenpins\ voucher\ benefits\ on\ fridays|tenpins\ voucher\ benefit\ on\ weekends|tenpins\ voucher\ benefits\ on\ weekends|tenpins\ voucher\ benefit\ every\ friday|tenpins\ voucher\ benefit\ each\ friday|tenpins\ voucher\ benefit\ for\ athletes|tenpins\ voucher\ benefits\ for\ athletes|tenpins\ voucher\ benefit\ for\ players|tenpins\ voucher\ benefits\ for\ players|tenpins\ voucher\ benefit\ for\ coaches|tenpins\ voucher\ benefits\ for\ coaches|tenpins\ voucher\ benefit\ for\ referees|tenpins\ voucher\ benefits\ for\ referees|tenpins\ voucher\ benefit\ for\ spectators|tenpins\ voucher\ benefits\ for\ spectators|tenpins\ voucher\ benefit\ for\ fans|tenpins\ voucher\ benefits\ for\ fans|tenpins\ voucher\ benefit\ for\ supporters|tenpins\ voucher\ benefits\ for\ supporters|tenpins\ voucher\ benefit\ field|tenpins\ voucher\ benefits\ field|tenpins\ voucher\ benefit\ court|tenpins\ voucher\ benefits\ court|tenpins\ voucher\ benefit\ pitch|tenpins\ voucher\ benefits\ pitch|tenpins\ voucher\ benefit\ rink|tenpins\ voucher\ benefits\ rink|tenpins\ voucher\ benefit\ pool|tenpins\ voucher\ benefits\ pool|tenpins\ voucher\ benefit\ track|tenpins\ voucher\ benefits\ track|tenpins\ voucher\ benefit\ trail|tenpins\ voucher\ benefits\ trail|tenpins\ voucher\ benefit\ beach|tenpins\ voucher\ benefits\ beach|tenpins\ voucher\ benefit\ \$5500|tenpins\ voucher\ benefits\ \$5500|tenpins\ voucher\ benefit\ worth\ \$5500|tenpins\ voucher\ benefits\ worth\ \$5500|tenpins\ voucher\ benefit\ up\ to\ \$5500|tenpins\ voucher\ benefits\ up\ to\ \$5500|tenpins\ voucher\ benefit\ \$1025|tenpins\ voucher\ benefits\ \$1025|tenpins\ voucher\ benefit\ \$1075|tenpins\ voucher\ benefits\ \$1075|tenpins\ voucher\ benefit\ each\ season|tenpins\ voucher\ benefits\ each\ season|tenpins\ voucher\ benefit\ per\ season|tenpins\ voucher\ benefits\ per\ season|tenpins\ voucher\ benefit\ every\ term|tenpins\ voucher\ benefits\ every\ term|tenpins\ voucher\ benefit\ each\ term|tenpins\ voucher\ benefits\ each\ term|tenpins\ voucher\ benefit\ per\ term|tenpins\ voucher\ benefits\ per\ term|join\ tenpins\ voucher\ benefit|join\ tenpins\ voucher\ benefits|try\ tenpins\ voucher\ benefit|try\ tenpins\ voucher\ benefits|book\ tenpins\ voucher\ benefit|book\ tenpins\ voucher\ benefits|reserve\ tenpins\ voucher\ benefit|reserve\ tenpins\ voucher\ benefits|schedule\ tenpins\ voucher\ benefit|schedule\ tenpins\ voucher\ benefits|attend\ tenpins\ voucher\ benefit|attend\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ \&\ prizes|tenpins\ voucher\ benefits\ \&\ prizes|tenpins\ voucher\ benefit\ \+\ prizes|tenpins\ voucher\ benefits\ \+\ prizes|tenpins\ voucher\ benefit\ \&\ gifts|tenpins\ voucher\ benefits\ \&\ gifts|tenpins\ voucher\ benefit\ \+\ gifts|tenpins\ voucher\ benefits\ \+\ gifts|tenpins\ voucher\ benefit\ \&\ treats|tenpins\ voucher\ benefits\ \&\ treats|tenpins\ voucher\ benefit\ \+\ treats|tenpins\ voucher\ benefits\ \+\ treats|〔tenpins\ voucher\ benefit〕|〔tenpins\ voucher\ benefits〕|『tenpins\ voucher\ benefit』|『tenpins\ voucher\ benefits』|tenpins\ voucher\ benefit_|tenpins\ voucher\ benefits_|tenpins\ voucher\ benefit>|tenpins\ voucher\ benefits>|our\ weekly\ tenpins\ voucher\ benefit|our\ weekly\ tenpins\ voucher\ benefits|our\ monthly\ tenpins\ voucher\ benefit|our\ monthly\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefits\ of\ \$75|weekly\ tenpins\ voucher\ benefits\ package|tenpins\ voucher\ benefit\ for\ casual\ staff|tenpins\ voucher\ benefits\ for\ casual\ staff|tenpins\ voucher\ benefit\ for\ agency\ staff|tenpins\ voucher\ benefits\ for\ agency\ staff|tenpins\ voucher\ benefit\ for\ associates|tenpins\ voucher\ benefits\ for\ associates|tenpins\ voucher\ benefit\ for\ consultants|tenpins\ voucher\ benefits\ for\ consultants|tenpins\ voucher\ benefit\ for\ bar\ staff|tenpins\ voucher\ benefits\ for\ bar\ staff|tenpins\ voucher\ benefit\ for\ leadership|tenpins\ voucher\ benefits\ for\ leadership|tenpins\ voucher\ benefit\ for\ supervisors|tenpins\ voucher\ benefits\ for\ supervisors|tenpins\ voucher\ benefit\ of\ 200\ dollars|tenpins\ voucher\ benefits\ of\ 200\ dollars|tenpins\ voucher\ benefit\ for\ employees\ only|tenpins\ voucher\ benefits\ for\ employees\ only|tenpins\ voucher\ benefit\ up\ to\ \$50|tenpins\ voucher\ benefits\ up\ to\ \$50|tenpins\ voucher\ benefit\ \$50|tenpins\ voucher\ benefits\ \$50|tenpins\ voucher\ benefit\ \-\ free|tenpins\ voucher\ benefits\ \-\ free|tenpins\ voucher\ benefit\ starting\ now|tenpins\ voucher\ benefits\ starting\ now|unlimited\ tenpins\ voucher\ benefit|unlimited\ tenpins\ voucher\ benefits|unlimited\ tenpins\ voucher\ benefit\ program|full\ tenpins\ voucher\ benefit|full\ tenpins\ voucher\ benefits|full\ tenpins\ voucher\ benefit\ program|comprehensive\ tenpins\ voucher\ benefit|comprehensive\ tenpins\ voucher\ benefits|comprehensive\ tenpins\ voucher\ benefit\ program|onsite\ tenpins\ voucher\ benefit|onsite\ tenpins\ voucher\ benefits|onsite\ tenpins\ voucher\ benefit\ program|on\-site\ tenpins\ voucher\ benefit|on\-site\ tenpins\ voucher\ benefits|on\-site\ tenpins\ voucher\ benefit\ program|tenpins\ voucher\ benefit\ programme|tenpins\ voucher\ benefits\ programme|tenpins\ voucher\ benefit\ programmes|tenpins\ voucher\ benefit\ \(annual\)|tenpins\ voucher\ benefits\ \(annual\)|tenpins\ voucher\ benefit\ covered|tenpins\ voucher\ benefits\ covered|tenpins\ voucher\ benefit\ upon\ joining|tenpins\ voucher\ benefits\ upon\ joining|tenpins\ voucher\ benefit\ on\ joining|tenpins\ voucher\ benefit\ when\ you\ join|tenpins\ voucher\ benefit\ program:|tenpins\ voucher\ benefit\ program\?|tenpins\ voucher\ benefits\ program:|\*\*tenpins\ voucher\ benefit\ program\*\*|\*tenpins\ voucher\ benefit\ program\*|tenpins\ voucher\ benefit\ deals|tenpins\ voucher\ benefit\ offers|tenpins\ voucher\ benefits\ deals|tenpins\ voucher\ benefits\ offers|tenpins\ voucher\ benefit\ included\?|tenpins\ voucher\ benefits\ included\?|tenpins\ voucher\ benefit\ guaranteed|tenpins\ voucher\ benefits\ guaranteed|tenpins\ voucher\ benefit\ on\ us|tenpins\ voucher\ benefits\ on\ us|tenpins\ voucher\ benefit\ too|tenpins\ voucher\ benefits\ too|tenpins\ voucher\ benefit\ in\ pay|tenpins\ voucher\ benefits\ in\ pay|tenpins\ voucher\ benefit\ \(level\ 2\)|tenpins\ voucher\ benefits\ \(level\ 2\)|tenpins\ voucher\ benefit\ level\ 2|tenpins\ voucher\ benefits\ level\ 2|tenpins\ voucher\ benefit\ \(level\ 3\)|tenpins\ voucher\ benefit\ level\ 3|tenpins\ voucher\ benefit\ \(optional\)|tenpins\ voucher\ benefits\ \(optional\)|tenpins\ voucher\ benefit\ \(voluntary\)|tenpins\ voucher\ benefits\ \(voluntary\)|tenpins\ voucher\ benefit\ \(elective\)|tenpins\ voucher\ benefits\ \(elective\)|tenpins\ voucher\ benefit\ \(extra\)|tenpins\ voucher\ benefits\ \(extra\)|tenpins\ voucher\ benefit\ \(bonus\)|tenpins\ voucher\ benefits\ \(bonus\)|tenpins\ voucher\ benefit\ \(additional\)|tenpins\ voucher\ benefits\ \(additional\)|tenpins\ voucher\ benefit\ \(available\)|tenpins\ voucher\ benefits\ \(available\)|tenpins\ voucher\ benefit\ \(offered\)|tenpins\ voucher\ benefits\ \(offered\)|tenpins\ voucher\ benefit\ \(provided\)|tenpins\ voucher\ benefits\ \(provided\)|tenpins\ voucher\ benefit\ \(complimentary\)|tenpins\ voucher\ benefits\ \(complimentary\)|tenpins\ voucher\ benefit\ \(free\ of\ charge\)|tenpins\ voucher\ benefits\ \(free\ of\ charge\)|tenpins\ voucher\ benefit\ \(at\ no\ cost\)|tenpins\ voucher\ benefits\ \(at\ no\ cost\)|tenpins\ voucher\ benefit\ \(where\ applicable\)|tenpins\ voucher\ benefits\ \(where\ applicable\)|tenpins\ voucher\ benefit\ \(subject\ to\ availability\)|tenpins\ voucher\ benefits\ \(subject\ to\ availability\)|tenpins\ voucher\ benefit\ \(terms\ apply\)|tenpins\ voucher\ benefits\ \(terms\ apply\)|tenpins\ voucher\ benefit\ optional|tenpins\ voucher\ benefits\ optional|optional\ tenpins\ voucher\ benefit|optional\ tenpins\ voucher\ benefits|tenpins\ voucher\ optional\ benefit|tenpins\ voucher\ optional\ benefits|tenpins\ voucher\ benefit\ as\ an\ extra|tenpins\ voucher\ benefits\ as\ an\ extra|tenpins\ voucher\ benefit\ as\ a\ bonus|tenpins\ voucher\ benefits\ as\ a\ bonus|tenpins\ voucher\ benefit\ where\ applicable|tenpins\ voucher\ benefits\ where\ applicable|tenpins\ voucher\ benefit\ subject\ to\ availability|tenpins\ voucher\ benefits\ subject\ to\ availability|tenpins\ voucher\ benefit\ terms\ apply|tenpins\ voucher\ benefits\ terms\ apply|tenpins\ voucher\ benefit\ at\ no\ extra\ cost|tenpins\ voucher\ benefits\ at\ no\ extra\ cost|tenpins\ voucher\ benefit\ free\ of\ charge|tenpins\ voucher\ benefits\ free\ of\ charge|tenpins\ voucher\ benefit\ at\ no\ charge|tenpins\ voucher\ benefits\ at\ no\ charge|tenpins\ voucher\ benefit\ as\ part\ of\ compensation|tenpins\ voucher\ benefits\ as\ part\ of\ compensation|tenpins\ voucher\ benefit\ available\ now|tenpins\ voucher\ benefits\ available\ now|tenpins\ voucher\ benefit\ to\ employees|tenpins\ voucher\ benefits\ to\ employees|tenpins\ voucher\ benefit\ offering|tenpins\ voucher\ benefits\ offering|tenpins\ voucher\ benefit\ as\ well|tenpins\ voucher\ benefits\ as\ well|tenpins\ voucher\ benefit\ daily|tenpins\ voucher\ benefits\ daily|tenpins\ voucher\ benefit\ at\ work|tenpins\ voucher\ benefits\ at\ work|tenpins\ voucher\ benefit\ on\ site|tenpins\ voucher\ benefits\ on\ site|tenpins\ voucher\ benefit\ program\ at\ work|tenpins\ voucher\ benefit\ program\ on\ site|tenpins\ voucher\ benefit—included|tenpins\ voucher\ benefits—included|tenpins\ voucher\ benefit\ \&\ program|tenpins\ voucher\ benefits\ \&\ program|tenpins\ voucher\ benefit\ \(no\ cost\)|tenpins\ voucher\ benefits\ \(no\ cost\)|tenpins\ voucher\ benefit\ for\ the\ season|tenpins\ voucher\ benefits\ for\ the\ season|tenpins\ voucher\ benefit\ annual|tenpins\ voucher\ benefits\ annual|eligible\ for\ tenpins\ voucher\ benefit|eligible\ for\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ eligible|tenpins\ voucher\ benefits\ eligible|free\ tenpins\ voucher\ benefit\ \(optional\)|free\ tenpins\ voucher\ benefits\ \(optional\)|tenpins\ voucher\ benefit\ \(perk\)|tenpins\ voucher\ benefits\ \(perk\)|tenpins\ voucher\ benefit\ \(yearly\)|tenpins\ voucher\ benefits\ \(yearly\)|tenpins\ voucher\ benefit\ \(seasonal\)|tenpins\ voucher\ benefits\ \(seasonal\)|tenpins\ voucher\ benefit\ \(unlimited\)|tenpins\ voucher\ benefits\ \(unlimited\)|tenpins\ voucher\ benefit\ \(for\ all\)|tenpins\ voucher\ benefits\ \(for\ all\)|tenpins\ voucher\ benefit\ \(season\)|tenpins\ voucher\ benefits\ \(season\)|tenpins\ voucher\ benefit\ for\ cousin|tenpins\ voucher\ benefits\ for\ cousin|tenpins\ voucher\ benefit\ for\ son|tenpins\ voucher\ benefits\ for\ son|tenpins\ voucher\ benefit\ for\ daughter|tenpins\ voucher\ benefits\ for\ daughter|tenpins\ voucher\ benefit\ for\ brother|tenpins\ voucher\ benefits\ for\ brother|tenpins\ voucher\ benefit\ for\ sister|tenpins\ voucher\ benefits\ for\ sister|tenpins\ voucher\ benefit\ for\ husband|tenpins\ voucher\ benefits\ for\ husband|tenpins\ voucher\ benefit\ for\ wife|tenpins\ voucher\ benefits\ for\ wife|tenpins\ voucher\ benefit\ for\ niece|tenpins\ voucher\ benefits\ for\ niece|tenpins\ voucher\ benefit\ for\ nephew|tenpins\ voucher\ benefits\ for\ nephew|tenpins\ voucher\ benefit\ for\ uncle|tenpins\ voucher\ benefits\ for\ uncle|tenpins\ voucher\ benefit\ for\ aunt|tenpins\ voucher\ benefits\ for\ aunt|tenpins\ voucher\ benefit\ for\ grandchild|tenpins\ voucher\ benefits\ for\ grandchild|tenpins\ voucher\ benefit\ for\ sibling|tenpins\ voucher\ benefits\ for\ sibling|tenpins\ voucher\ benefit\ for\ parent|tenpins\ voucher\ benefits\ for\ parent|tenpins\ voucher\ benefit\ for\ mother|tenpins\ voucher\ benefits\ for\ mother|tenpins\ voucher\ benefit\ for\ father|tenpins\ voucher\ benefits\ for\ father|tenpins\ voucher\ benefit\ for\ child|tenpins\ voucher\ benefits\ for\ child|tenpins\ voucher\ benefit\ for\ spouse|tenpins\ voucher\ benefits\ for\ spouse|tenpins\ voucher\ benefit\ for\ partner|tenpins\ voucher\ benefits\ for\ partner|tenpins\ voucher\ benefit\ for\ dependent|tenpins\ voucher\ benefits\ for\ dependent|tenpins\ voucher\ benefit\ for\ retiree|tenpins\ voucher\ benefits\ for\ retiree|tenpins\ voucher\ benefit\ for\ veteran|tenpins\ voucher\ benefits\ for\ veteran|tenpins\ voucher\ benefit\ for\ senior|tenpins\ voucher\ benefits\ for\ senior|tenpins\ voucher\ benefit\ for\ grandparent|tenpins\ voucher\ benefits\ for\ grandparent|tenpins\ voucher\ benefit\ for\ toddler|tenpins\ voucher\ benefits\ for\ toddler|tenpins\ voucher\ benefit\ for\ infant|tenpins\ voucher\ benefits\ for\ infant|tenpins\ voucher\ benefit\ for\ baby|tenpins\ voucher\ benefits\ for\ baby|tenpins\ voucher\ benefit\ for\ teen|tenpins\ voucher\ benefits\ for\ teen|tenpins\ voucher\ benefit\ for\ teenager|tenpins\ voucher\ benefits\ for\ teenager|tenpins\ voucher\ benefit\ for\ adult|tenpins\ voucher\ benefits\ for\ adult|tenpins\ voucher\ benefit\ for\ woman|tenpins\ voucher\ benefits\ for\ woman|tenpins\ voucher\ benefit\ for\ man|tenpins\ voucher\ benefits\ for\ man|tenpins\ voucher\ benefit\ for\ girl|tenpins\ voucher\ benefits\ for\ girl|tenpins\ voucher\ benefit\ for\ boy|tenpins\ voucher\ benefits\ for\ boy|tenpins\ voucher\ benefit\ for\ your\ family|tenpins\ voucher\ benefits\ for\ your\ family|tenpins\ voucher\ benefit\ for\ family|tenpins\ voucher\ benefits\ for\ family|tenpins\ voucher\ benefit\ for\ your\ friends|tenpins\ voucher\ benefits\ for\ your\ friends|tenpins\ voucher\ benefit\ program\ included|tenpins\ voucher\ benefits\ program\ included|tenpins\ voucher\ benefit\ package\ included|tenpins\ voucher\ benefits\ package\ included|tenpins\ voucher\ benefit\ plan\ included|tenpins\ voucher\ benefits\ plan\ included|tenpins\ voucher\ benefit\ for\ coworkers|tenpins\ voucher\ benefits\ for\ coworkers|tenpins\ voucher\ benefit\ for\ co\-workers|tenpins\ voucher\ benefits\ for\ co\-workers|tenpins\ voucher\ benefit\ for\ coworker|tenpins\ voucher\ benefits\ for\ coworker|tenpins\ voucher\ benefit\ tomorrow|tenpins\ voucher\ benefits\ tomorrow|tenpins\ voucher\ benefit\ forever|tenpins\ voucher\ benefits\ forever|tenpins\ voucher\ benefit\ plus|tenpins\ voucher\ benefits\ plus|tenpins\ voucher\ benefit\ tonight|tenpins\ voucher\ benefits\ tonight|tenpins\ voucher\ benefit\ always|tenpins\ voucher\ benefits\ always|tenpins\ voucher\ benefit\ gym|tenpins\ voucher\ benefits\ gym|tenpins\ voucher\ benefit\ \(gym\)|tenpins\ voucher\ benefits\ \(gym\)|tenpins\ voucher\ benefit\ for\ friend|tenpins\ voucher\ benefits\ for\ friend|tenpins\ voucher\ benefit\ for\ friends|tenpins\ voucher\ benefits\ for\ friends|tenpins\ voucher\ benefit\ for\ grandma|tenpins\ voucher\ benefits\ for\ grandma|tenpins\ voucher\ benefit\ for\ grandpa|tenpins\ voucher\ benefits\ for\ grandpa|tenpins\ voucher\ benefit\ for\ roommate|tenpins\ voucher\ benefits\ for\ roommate|tenpins\ voucher\ benefit\ for\ boyfriend|tenpins\ voucher\ benefits\ for\ boyfriend|tenpins\ voucher\ benefit\ for\ girlfriend|tenpins\ voucher\ benefits\ for\ girlfriend|tenpins\ voucher\ benefit\ of\ \$650|tenpins\ voucher\ benefits\ of\ \$650|tenpins\ voucher\ benefit\ worth\ \$650|tenpins\ voucher\ benefits\ worth\ \$650|tenpins\ voucher\ benefit\ up\ to\ \$650|tenpins\ voucher\ benefits\ up\ to\ \$650|tenpins\ voucher\ benefit\ \$650|tenpins\ voucher\ benefits\ \$650|tenpins\ voucher\ benefit\ of\ \$750|tenpins\ voucher\ benefits\ of\ \$750|tenpins\ voucher\ benefit\ worth\ \$750|tenpins\ voucher\ benefits\ worth\ \$750|tenpins\ voucher\ benefit\ up\ to\ \$750|tenpins\ voucher\ benefits\ up\ to\ \$750|tenpins\ voucher\ benefit\ \$750|tenpins\ voucher\ benefits\ \$750|tenpins\ voucher\ benefit\ of\ \$850|tenpins\ voucher\ benefits\ of\ \$850|tenpins\ voucher\ benefit\ worth\ \$850|tenpins\ voucher\ benefits\ worth\ \$850|tenpins\ voucher\ benefit\ up\ to\ \$850|tenpins\ voucher\ benefits\ up\ to\ \$850|tenpins\ voucher\ benefit\ \$850|tenpins\ voucher\ benefits\ \$850|tenpins\ voucher\ benefit\ \(pool\)|tenpins\ voucher\ benefits\ \(pool\)|tenpins\ voucher\ benefit\ \(court\)|tenpins\ voucher\ benefits\ \(court\)|tenpins\ voucher\ benefit\ \(field\)|tenpins\ voucher\ benefits\ \(field\)|tenpins\ voucher\ benefit\ \(track\)|tenpins\ voucher\ benefits\ \(track\)|tenpins\ voucher\ benefit\ \(rink\)|tenpins\ voucher\ benefits\ \(rink\)|tenpins\ voucher\ benefit\ \(studio\)|tenpins\ voucher\ benefits\ \(studio\)|tenpins\ voucher\ benefit"|tenpins\ voucher\ benefits"|tenpins\ voucher\ benefit'|tenpins\ voucher\ benefits'|tenpins\ voucher\ benefit\]|tenpins\ voucher\ benefits\]|tenpins\ voucher\ benefit\}|tenpins\ voucher\ benefits\}|tenpins\ voucher\ benefit”|tenpins\ voucher\ benefits”|tenpins\ voucher\ benefit’|tenpins\ voucher\ benefits’|tenpins\ voucher\ benefit»|tenpins\ voucher\ benefits»|employer\ tenpins\ voucher\ benefit|employer\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ paid|tenpins\ voucher\ benefits\ paid|tenpins\ voucher\ benefit\ quarterly|tenpins\ voucher\ benefits\ quarterly|tenpins\ voucher\ benefit\ 2x\ a\ month|tenpins\ voucher\ benefits\ 2x\ a\ month|tenpins\ voucher\ benefit\ 2x\ per\ month|tenpins\ voucher\ benefits\ 2x\ per\ month|tenpins\ voucher\ benefit\ 2x\ monthly|tenpins\ voucher\ benefits\ 2x\ monthly|\-\ tenpins\ voucher\ benefit|\-\ tenpins\ voucher\ benefits|•\ tenpins\ voucher\ benefit|•\ tenpins\ voucher\ benefits|·\ tenpins\ voucher\ benefit|·\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ —|tenpins\ voucher\ benefits\ —|tenpins\ voucher\ benefit\ •|tenpins\ voucher\ benefits\ •|tenpins\ voucher\ benefit\ \(sauna\)|tenpins\ voucher\ benefits\ \(sauna\)|tenpins\ voucher\ benefit\ \(spa\)|tenpins\ voucher\ benefits\ \(spa\)|tenpins\ voucher\ benefit\ sauna|tenpins\ voucher\ benefits\ sauna|tenpins\ voucher\ benefit\ spa|tenpins\ voucher\ benefits\ spa|tenpins\ voucher\ benefit\ for\ pets|tenpins\ voucher\ benefits\ for\ pets|tenpins\ voucher\ benefit\ for\ pet|tenpins\ voucher\ benefits\ for\ pet|tenpins\ voucher\ benefit\ plus\ perks|tenpins\ voucher\ benefits\ plus\ perks|tenpins\ voucher\ benefit\ plus\ benefits|tenpins\ voucher\ benefits\ plus\ benefits|tenpins\ voucher\ benefit\ plus\ extras|tenpins\ voucher\ benefits\ plus\ extras|tenpins\ voucher\ benefit\ plus\ rewards|tenpins\ voucher\ benefits\ plus\ rewards|tenpins\ voucher\ benefit\ plus\ bonuses|tenpins\ voucher\ benefits\ plus\ bonuses|tenpins\ voucher\ benefit\ of\ \$450|tenpins\ voucher\ benefits\ of\ \$450|tenpins\ voucher\ benefit\ worth\ \$450|tenpins\ voucher\ benefits\ worth\ \$450|tenpins\ voucher\ benefit\ up\ to\ \$450|tenpins\ voucher\ benefits\ up\ to\ \$450|tenpins\ voucher\ benefit\ \$450|tenpins\ voucher\ benefits\ \$450|tenpins\ voucher\ benefit\ of\ \$550|tenpins\ voucher\ benefits\ of\ \$550|tenpins\ voucher\ benefit\ worth\ \$550|tenpins\ voucher\ benefits\ worth\ \$550|tenpins\ voucher\ benefit\ up\ to\ \$550|tenpins\ voucher\ benefits\ up\ to\ \$550|tenpins\ voucher\ benefit\ \$550|tenpins\ voucher\ benefits\ \$550|tenpins\ voucher\ benefit\ of\ \$350|tenpins\ voucher\ benefits\ of\ \$350|tenpins\ voucher\ benefit\ worth\ \$350|tenpins\ voucher\ benefits\ worth\ \$350|tenpins\ voucher\ benefit\ up\ to\ \$350|tenpins\ voucher\ benefits\ up\ to\ \$350|tenpins\ voucher\ benefit\ \$350|tenpins\ voucher\ benefits\ \$350|\$350\ tenpins\ voucher\ benefit|\$350\ tenpins\ voucher\ benefits|up\ to\ \$350\ tenpins\ voucher\ benefit|up\ to\ \$350\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ of\ \$1050|tenpins\ voucher\ benefits\ of\ \$1050|tenpins\ voucher\ benefit\ worth\ \$1050|tenpins\ voucher\ benefits\ worth\ \$1050|tenpins\ voucher\ benefit\ up\ to\ \$1050|tenpins\ voucher\ benefits\ up\ to\ \$1050|tenpins\ voucher\ benefit\ \$1050|tenpins\ voucher\ benefits\ \$1050|\$1050\ tenpins\ voucher\ benefit|\$1050\ tenpins\ voucher\ benefits|up\ to\ \$1050\ tenpins\ voucher\ benefit|up\ to\ \$1050\ tenpins\ voucher\ benefits|tenpins\ voucher\ benefit\ for\ dogs|tenpins\ voucher\ benefits\ for\ dogs|tenpins\ voucher\ benefit\ for\ cats|tenpins\ voucher\ benefits\ for\ cats|tenpins\ voucher\ benefit\ for\ pet\ owners|tenpins\ voucher\ benefits\ for\ pet\ owners|tenpins\ voucher\ benefit\ \(dogs\)|tenpins\ voucher\ benefits\ \(dogs\)|tenpins\ voucher\ benefit\ \(cats\)|tenpins\ voucher\ benefits\ \(cats\)|tenpins\ voucher\ benefit\ 3x\ a\ month|tenpins\ voucher\ benefits\ 3x\ a\ month|tenpins\ voucher\ benefit\ 3x\ per\ month|tenpins\ voucher\ benefits\ 3x\ per\ month|tenpins\ voucher\ benefit\ 3x\ monthly|tenpins\ voucher\ benefits\ 3x\ monthly|tenpins\ voucher\ benefit\ twice\ per\ month|tenpins\ voucher\ benefits\ twice\ per\ month|tenpins\ voucher\ benefit\ once\ per\ month|tenpins\ voucher\ benefits\ once\ per\ month|tenpins\ voucher\ benefit\ for\ teams|tenpins\ voucher\ benefits\ for\ teams|tenpins\ voucher\ benefit\ for\ the\ teams|tenpins\ voucher\ benefits\ for\ the\ teams|tenpins\ voucher\ benefit\ payment|tenpins\ voucher\ benefits\ payment|tenpins\ voucher\ benefit\ payments|tenpins\ voucher\ benefits\ payments|tenpins\ voucher\ benefit\ contribution|tenpins\ voucher\ benefits\ contribution|tenpins\ voucher\ benefit\ contributions|tenpins\ voucher\ benefits\ contributions|tenpins\ voucher\ benefit\ program\ \$400|tenpins\ voucher\ benefits\ program\ \$400|tenpins\ voucher\ benefit\ package\ \$400|tenpins\ voucher\ benefits\ package\ \$400|tenpins\ voucher\ benefit\ plan\ \$400|tenpins\ voucher\ benefits\ plan\ \$400|tenpins\ voucher\ benefit\ program\ worth\ \$400|tenpins\ voucher\ benefits\ program\ worth\ \$400|tenpins\ voucher\ benefit\ package\ worth\ \$400|tenpins\ voucher\ benefits\ package\ worth\ \$400|free\ tenpins\ voucher\ benefit\ \$400|free\ tenpins\ voucher\ benefits\ \$400|tenpins\ voucher\ benefit\ for\ staff\?|tenpins\ voucher\ benefits\ for\ staff\?|tenpins\ voucher\ benefit\ for\ employees\?|tenpins\ voucher\ benefits\ for\ employees\?|tenpins\ voucher\ benefit\ for\ staff:|tenpins\ voucher\ benefits\ for\ staff:|tenpins\ voucher\ benefit\ for\ employees:|tenpins\ voucher\ benefits\ for\ employees:|tenpins\ voucher\ benefit\ for\ team\?|tenpins\ voucher\ benefits\ for\ team\?|tenpins\ voucher\ benefit\ for\ teams\?|tenpins\ voucher\ benefits\ for\ teams\?|tenpins\ voucher\ benefits\ for\ directors|tenpins\ voucher\ benefits\ on\ joining|the\ tenpins\ voucher\ benefits\ for\ employees|tenpins\ voucher\ benefits\ package\ provided|tenpins\ voucher\ benefits\ for\ gig\ workers|tenpins\ voucher\ benefits\ worth\ \$200|tenpins\ voucher\ benefits\ program\ on\ site|tenpins\ voucher\ benefit\ \$250|tenpins\ voucher\ benefit\ for\ ferrets|tenpins\ voucher\ benefits\ for\ ferrets|tenpins\ voucher\ benefit\ administration|tenpins\ voucher\ benefits\ administration|tenpins\ voucher\ benefit\ provided\ monthly|tenpins\ voucher\ benefits\ provided\ monthly|tenpins\ voucher\ benefits\ for\ nurses|tenpins\ voucher\ benefits\ for\ drivers|tenpins\ voucher\ benefit\ for\ all\ nurses|tenpins\ voucher\ benefits\ for\ all\ nurses|tenpins\ voucher\ benefit\ of\ \$12345|tenpins\ voucher\ benefits\ of\ \$12345|tenpins\ voucher\ benefit\ worth\ \$12345|tenpins\ voucher\ benefits\ worth\ \$12345|tenpins\ voucher\ benefit\ up\ to\ \$12345|tenpins\ voucher\ benefits\ up\ to\ \$12345|tenpins\ voucher\ benefit\ \$12345|tenpins\ voucher\ benefits\ \$12345|\$12345\ tenpins\ voucher\ benefit|\$12345\ tenpins\ voucher\ benefits|up\ to\ \$12345\ tenpins\ voucher\ benefit|up\ to\ \$12345\ tenpins\ voucher\ benefits)[.!)]?$/.test(x));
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
