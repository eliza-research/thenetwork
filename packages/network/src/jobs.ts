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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:teqball\ ticket\ benefit|teqball\ ticket\ benefit\ program|teqball\ ticket\ provided\ benefit|teqball\ ticket\ allowance\ benefit|teqball\ ticket\ stipend\ benefit|teqball\ ticket\ coverage\ benefit|teqball\ ticket\ perk\ benefit\ program|teqball\ ticket\ access\ benefit\ program|teqball\ ticket\ benefit\ provided|employee\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ program\ provided|teqball\ ticket\ benefits|teqball\ ticket\ benefit\ included|teqball\ ticket\ benefit\ package|includes\ teqball\ ticket\ benefit|free\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\-program|teqball\-ticket\ benefit\-program|teqball\ ticket\ benefit\ plan|teqball\ ticket\ benefit\ offered|teqball\ ticket\ benefits\ program|teqball\ ticket\-benefit|teqball\-ticket\ benefit|teqball\-ticket\-benefit|teqball\ ticket\-benefit\ program|teqball\ ticket\ benefits\ package|employee\ teqball\ ticket\ benefits|teqball\ ticket\ benefits\ included|teqball\-ticket\ benefits|teqball\ ticket\ benefits\ plan|teqball\ ticket\ benefits\ offered|includes\ teqball\ ticket\ benefits|free\ teqball\ ticket\ benefits|a\ teqball\ ticket\ benefit|the\ teqball\ ticket\ benefit|\(teqball\ ticket\ benefit\)|teqball\ ticket\ benefit\?|teqball\ ticket\ benefit:|teqball\ ticket\ benefits\ program\ provided|teqball–ticket\ benefit|a\ teqball\ ticket\ benefits|the\ teqball\ ticket\ benefits|free\ teqball\ ticket\ benefits\ program|includes\ teqball\ ticket\ benefit\ program|free\ teqball\ ticket\ benefit\ program|teqball\ ticket\ benefit\ available|teqball\ ticket\ benefits\ available|employee\ teqball\ ticket\ benefits\ program|our\ teqball\ ticket\ benefit|with\ teqball\ ticket\ benefit|teqball\ ticket–benefit|teqball\ ticket\ benefit\ for\ employees|teqball\ ticket\ benefits\ for\ employees|teqball\ ticket\ benefit\ for\ all\ employees|teqball\ ticket\ benefit\ for\ staff|teqball\ ticket\ benefits\ for\ staff|teqball\ ticket\ benefit\ for\ all\ staff|teqball\ ticket\ benefits\ for\ all\ staff|teqball—ticket\ benefit|teqball\ ticket—benefit|teqball—ticket\ benefits|teqball\ ticket—benefits|teqball–ticket\ benefits|teqball\ ticket–benefits|teqball\ ticket\-benefits|teqball\-ticket\-benefits|teqball\ ticket\-benefits\ program|teqball\-ticket\ benefits\ program|teqball\ ticket\ benefits\ for\ all\ employees|teqball\-ticket\ benefit\ program|teqball\-ticket\ benefit\ plan|teqball\-ticket\ benefits\ plan|teqball\ ticket\ benefit\ programs|teqball\ ticket\ benefits\ programs|teqball\ ticket\ benefits\-program|teqball–ticket\ benefit\ program|teqball—ticket\ benefit\ program|a\ teqball\ ticket\ benefit\ program|the\ teqball\ ticket\ benefit\ program|a\ teqball\ ticket\ benefits\ program|teqball–ticket–benefit|teqball–ticket–benefits|teqball—ticket—benefit|teqball\ ticket\ benefit\ for\ team|teqball\ ticket\ benefits\ for\ team|teqball\ ticket\ benefit\ for\ the\ team|teqball\ ticket\ benefits\ for\ the\ team|including\ teqball\ ticket\ benefit|including\ teqball\ ticket\ benefits|includes\ a\ teqball\ ticket\ benefit|includes\ the\ teqball\ ticket\ benefit|including\ a\ teqball\ ticket\ benefit|including\ the\ teqball\ ticket\ benefit|your\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ packages|teqball\ ticket\ benefit\ plans|teqball\ ticket\ benefits\ packages|teqball\ ticket\ benefits\ plans|teqball\ ticket\ benefit\ for\ everyone|teqball\ ticket\ benefits\ for\ everyone|teqball\ ticket\ benefit\ for\ members|teqball\ ticket\ benefit\ for\ workers|teqball—ticket—benefits|teqball\ ticket\ benefit\ for\ team\ members|teqball\ ticket\ benefits\ for\ team\ members|teqball\ ticket\ benefit\ for\ colleagues|teqball\ ticket\ benefits\ for\ colleagues|teqball\ ticket\ benefit\ for\ teammates|teqball\ ticket\ benefits\ for\ teammates|teqball\ ticket\ benefits\ for\ workers|teqball\ ticket\ benefit\ for\ all\ workers|teqball\ ticket\ benefit\ for\ personnel|teqball\ ticket\ benefits\ for\ personnel|teqball\ ticket\ benefits\ for\ all\ workers|teqball\ ticket\ benefit\ for\ all\ teammates|teqball\ ticket\ benefit\ for\ all\ personnel|teqball\ ticket\ benefits\ for\ all\ members|teqball\ ticket\ benefit\ for\ all\ members|teqball\ ticket\ benefit\ program\ for\ employees|teqball\ ticket\ benefits\ program\ for\ employees|teqball\ ticket\ benefit\ plan\ for\ staff|teqball\ ticket\ benefits\ plan\ for\ staff|teqball\ ticket\ benefit\ program\ for\ staff|teqball\ ticket\ benefit\ plan\ for\ employees|teqball\ ticket\ benefits\ program\ for\ staff|teqball\ ticket\ benefits\ plan\ for\ employees|teqball\ ticket\ benefit\ for\ our\ staff|teqball\ ticket\ benefits\ for\ our\ staff|teqball\ ticket\ benefit\ for\ our\ team|teqball\ ticket\ benefits\ for\ our\ team|teqball\ ticket\ benefit\ for\ our\ employees|employee\ teqball\ ticket\ benefit\ program|employee\ teqball\ ticket\ benefit\ plan|employees\ teqball\ ticket\ benefit\ program|staff\ teqball\ ticket\ benefit\ program|monthly\ teqball\ ticket\ benefit|monthly\ teqball\ ticket\ benefits|monthly\ teqball\ ticket\ benefit\ program|monthly\ teqball\ ticket\ benefits\ program|monthly\ teqball\ ticket\ benefit\ plan|monthly\ teqball\ ticket\ benefits\ plan|free\ teqball\ ticket\ benefit\ plan|free\ teqball\ ticket\ benefits\ plan|teqball\ ticket\ benefit\ plan\ provided|teqball\ ticket\ benefits\ plan\ provided|teqball\ ticket\ benefit\ package\ provided|our\ teqball\ ticket\ benefits|teqball\-ticket\ benefit\ for\ staff|teqball\-ticket\ benefits\ for\ staff|teqball\-ticket\ benefit\ for\ employees|teqball\-ticket\ benefit\ for\ team|teqball\-ticket\ benefit\ for\ all\ employees|teqball\-ticket\ benefit\ for\ all\ staff|teqball\ ticket\ benefit\ for\ contractors|teqball\ ticket\ benefits\ for\ contractors|teqball\ ticket\ benefit\ scheme|teqball\ ticket\ benefits\ scheme|a\ teqball\-ticket\-benefit|a\ teqball\-ticket\ benefit|a\ teqball\ ticket\-benefit|the\ teqball\-ticket\-benefit|the\ teqball\-ticket\ benefits|the\ teqball\ ticket\-benefits|the\ teqball\-ticket\-benefits|teqball\-ticket\ benefits\ programs|teqball\-ticket\-benefits\ programs|teqball\ ticket\-benefits\ programs|annual\ teqball\ ticket\ benefit|annual\ teqball\ ticket\ benefits|annual\ teqball\ ticket\ benefit\ program|annual\ teqball\ ticket\ benefit\ plan|teqball\ ticket\ benefit\ for\ interns|teqball\ ticket\ benefits\ for\ interns|teqball\ ticket\ benefit\ program\ for\ interns|generous\ teqball\ ticket\ benefit|generous\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ for\ you|teqball\ ticket\ benefits\ for\ you|with\ a\ teqball\ ticket\ benefit|with\ a\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ program\ for\ team|teqball\ ticket\ benefits\ program\ for\ team|teqball\ ticket\ benefit\ plan\ for\ team|teqball\ ticket\ benefits\ plan\ for\ team|teqball\ ticket\ benefit\ program\ for\ the\ team|teqball\ ticket\ benefit\ plan\ for\ the\ team|teqball\ ticket\ benefit\ program\ for\ our\ team|teqball\ ticket\ benefit\ plan\ for\ our\ team|teqball\ ticket\ benefit\ package\ for\ team|teqball\ ticket\ benefits\ package\ for\ team|teqball\ ticket\ benefit\ programs\ for\ team|teqball\ ticket\ benefit\ plans\ for\ team|teqball\ ticket\ benefit\ for\ new\ hires|teqball\ ticket\ benefits\ for\ new\ hires|teqball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ teqball\ ticket\ benefit|quarterly\ teqball\ ticket\ benefits|quarterly\ teqball\ ticket\ benefit\ program|quarterly\ teqball\ ticket\ benefit\ plan|teqball\ tickets\ benefit|teqball\ tickets\ benefits|teqball\ ticket\ benefit\ monthly|teqball\ ticket\ benefits\ monthly|wellness\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\.\.\.|teqball\ ticket\ benefit\ program\ for\ all\ employees|teqball\ ticket\ benefit\ plan\ for\ all\ staff|teqball\ ticket\ benefit\ package\ for\ employees|teqball\ ticket\ benefit\ program\ for\ contractors|teqball\ ticket\ benefit\ scheme\ for\ employees|teqball\ ticket\ benefit\ for\ all\ team\ members|teqball\ ticket\ benefit\ available\ for\ employees|teqball\ ticket\ benefit\ included\ for\ staff|teqball\ ticket\ benefit\ stipend|teqball\ ticket\ benefit\ of\ \$100|teqball\ ticket\ benefits\ program\ for\ all\ employees|teqball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ teqball\ ticket\ benefit|free\ monthly\ teqball\ ticket\ benefits|monthly\ free\ teqball\ ticket\ benefit|free\ weekly\ teqball\ ticket\ benefit|free\ annual\ teqball\ ticket\ benefit|free\ quarterly\ teqball\ ticket\ benefit|weekly\ teqball\ ticket\ benefit|weekly\ teqball\ ticket\ benefits|daily\ teqball\ ticket\ benefit|daily\ teqball\ ticket\ benefits|generous\ teqball\ ticket\ benefit\ program|generous\ teqball\ ticket\ benefits\ program|generous\ teqball\ ticket\ benefit\ plan|generous\ teqball\ ticket\ benefit\ package|monthly\ teqball\ ticket\ benefit\ package|monthly\ teqball\ ticket\ benefits\ package|annual\ teqball\ ticket\ benefit\ package|quarterly\ teqball\ ticket\ benefit\ package|weekly\ teqball\ ticket\ benefit\ package|monthly\ teqball\ ticket\ stipend\ benefit|teqball\ ticket\ benefit\ entitlement|teqball\ ticket\ benefits\ entitlement|teqball\ ticket\ benefit\ offer|teqball\ ticket\ benefits\ offer|teqball\ ticket\ benefit\ perk|teqball\ ticket\ benefits\ perk|teqball\ ticket\ benefit\ available\ for\ staff|teqball\ ticket\ benefit\ \(included\)|teqball\ ticket\ benefits\ \(included\)|free\ teqball\ ticket\ benefit\ for\ staff|free\ teqball\ ticket\ benefits\ for\ staff|free\ teqball\ ticket\ benefit\ for\ employees|free\ teqball\ ticket\ benefits\ for\ employees|free\ teqball\ ticket\ benefit\ for\ team|free\ teqball\ ticket\ benefit\ for\ all\ staff|free\ teqball\ ticket\ benefit\ for\ our\ staff|free\ teqball\ ticket\ benefit\ for\ our\ team|our\ teqball\ ticket\ benefit\ program|our\ teqball\ ticket\ benefits\ program|our\ teqball\ ticket\ benefit\ plan|our\ teqball\ ticket\ benefits\ plan|our\ teqball\ ticket\ benefit\ package|our\ teqball\ ticket\ benefits\ package|your\ teqball\ ticket\ benefit\ program|your\ teqball\ ticket\ benefit\ plan|teqball\ ticket\ benefit\ for\ remote\ staff|teqball\ ticket\ benefits\ for\ remote\ staff|teqball\ ticket\ benefit\ for\ remote\ employees|teqball\ ticket\ benefits\ for\ remote\ employees|teqball\ ticket\ benefit\ for\ remote\ team|teqball\ ticket\ benefit\ for\ remote\ workers|teqball\ ticket\ benefit\ for\ remote\ team\ members|remote\ teqball\ ticket\ benefit|remote\ teqball\ ticket\ benefits|remote\ teqball\ ticket\ benefit\ program|teqball\ ticket\ benefit\ for\ hybrid\ staff|teqball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ for\ on\-site\ staff|staff\ teqball\ ticket\ benefit|staff\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ schemes|teqball\ ticket\ benefits\ schemes|teqball\ ticket\ benefit\ of\ \$50|teqball\ ticket\ benefits\ of\ \$50|teqball\ ticket\ benefit\ of\ \$25|teqball\ ticket\ benefit\ of\ \$200|monthly\ free\ teqball\ ticket\ benefits|free\ monthly\ teqball\ ticket\ benefit\ program|with\ teqball\ ticket\ benefits|with\ the\ teqball\ ticket\ benefit|with\ the\ teqball\ ticket\ benefits|our\ teqball\ ticket\ benefit\ for\ staff|our\ teqball\ ticket\ benefits\ for\ staff|our\ teqball\ ticket\ benefit\ for\ employees|our\ teqball\ ticket\ benefit\ for\ team|your\ teqball\ ticket\ benefit\ for\ staff|teqball\ ticket\ benefits\ provided|teqball\ ticket\ benefit\ provided\ for\ staff|weekly\ teqball\ ticket\ benefit\ program|weekly\ teqball\ ticket\ benefits\ program|weekly\ teqball\ ticket\ benefit\ plan|daily\ teqball\ ticket\ benefit\ program|teqball\ ticket\ benefit\ for\ part\-timers|teqball\ ticket\ benefits\ for\ part\-timers|teqball\ ticket\ benefit\ for\ part\-time\ staff|teqball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ teqball\ ticket\ benefit|complimentary\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ for\ vendors|teqball\ ticket\ benefits\ for\ vendors|teqball\ ticket\ benefit\ onsite|teqball\ ticket\ benefits\ onsite|teqball\ ticket\ benefit\ on\-site|teqball\ ticket\ benefit\ for\ seasonal\ staff|teqball\ ticket\ benefits\ for\ seasonal\ staff|teqball\ ticket\ benefit\ for\ temporary\ staff|teqball\ ticket\ benefits\ for\ temporary\ staff|teqball\ ticket\ benefit\ for\ contract\ staff|teqball\ ticket\ benefits\ for\ contract\ staff|teqball\ ticket\ benefits\ for\ on\-site\ staff|teqball\ ticket\ benefits\ for\ on\-site\ employees|teqball\ ticket\ benefits\ for\ hybrid\ staff|teqball\ ticket\ benefits\ for\ hybrid\ employees|teqball\ ticket\ benefit\ for\ hybrid\ team|teqball\ ticket\ benefits\ for\ hybrid\ team|teqball\ ticket\ benefits\ for\ remote\ workers|teqball\ ticket\ benefit\ for\ on\-site\ team|teqball\ ticket\ benefits\ for\ on\-site\ team|teqball\ ticket\ benefit\ for\ on\-site\ workers|teqball\ ticket\ benefits\ for\ on\-site\ workers|teqball\ ticket\ benefit\ included\ for\ everyone|teqball\ ticket\ benefits\ included\ for\ everyone|teqball\ ticket\ benefit\ \(free\)|teqball\ ticket\ benefits\ \(free\)|teqball\ ticket\ benefit\ for\ seasonal\ employees|teqball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ teqball\ ticket\ benefit|temporary\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ for\ seasonal\ workers|teqball\ ticket\ benefits\ for\ seasonal\ workers|teqball\ ticket\ benefit\ for\ contract\ workers|teqball\ ticket\ benefits\ for\ contract\ workers|teqball\ ticket\ benefit\ for\ hybrid\ workers|teqball\ ticket\ benefits\ for\ hybrid\ workers|teqball\ ticket\ benefit\ options|teqball\ ticket\ benefits\ options|teqball\ ticket\ benefit\ option|teqball\ ticket\ benefit\ for\ volunteers|teqball\ ticket\ benefits\ for\ volunteers|teqball\ ticket\ benefits\?|teqball\ ticket\ benefits:|teqball\ ticket\ benefits\.|teqball\ ticket\ benefits!|teqball\ ticket\ benefits\)|teqball\ ticket\ benefit\ included\ for\ all|employees\ teqball\ ticket\ benefit|employees\ teqball\ ticket\ benefits|a\ teqball\ ticket\ benefit\ for\ employees|a\ teqball\ ticket\ benefit\ for\ staff|the\ teqball\ ticket\ benefit\ for\ employees|the\ teqball\ ticket\ benefit\ for\ staff|teqball\ ticket\ benefit\ for\ the\ whole\ team|teqball\ ticket\ benefits\ for\ the\ whole\ team|teqball\ ticket\ benefit\ for\ everybody|teqball\ ticket\ benefits\ for\ everybody|paid\ teqball\ ticket\ benefit|paid\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ reimbursement|teqball\ ticket\ benefits\ reimbursement|teqball\ ticket\ benefit\ for\ new\ staff|teqball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ teqball\ ticket\ benefit|includes\ generous\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ for\ new\ employees|teqball\ ticket\ benefits\ for\ new\ employees|teqball\ ticket\ benefit\ for\ all|teqball\ ticket\ benefits\ for\ all|teqball\ ticket\ benefit\ for\ the\ staff|teqball\ ticket\ benefits\ for\ the\ staff|teqball\ ticket\ benefit\ for\ the\ employees|teqball\ ticket\ benefits\ for\ the\ employees|teqball\ ticket\ benefit\ for\ people|teqball\ ticket\ benefits\ for\ people|teqball\ ticket\ benefit\ for\ the\ office|teqball\ ticket\ benefits\ for\ the\ office|offers\ teqball\ ticket\ benefit|offers\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ at\ no\ cost|teqball\ ticket\ benefits\ at\ no\ cost|teqball\ ticket\ benefit\ annually|teqball\ ticket\ benefits\ annually|teqball\ ticket\ benefit\ yearly|teqball\ ticket\ benefits\ yearly|teqball\ ticket\ benefit\ for\ staff\ members|teqball\ ticket\ benefits\ for\ staff\ members|teqball\ ticket\ benefit\ of\ \$75|teqball\ ticket\ benefit\ of\ \$150|teqball\ ticket\ benefit\ of\ \$1000|yearly\ teqball\ ticket\ benefit|yearly\ teqball\ ticket\ benefits|we\ offer\ a\ teqball\ ticket\ benefit|we\ offer\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ applies|teqball\ ticket\ benefits\ apply|teqball\ ticket\ benefit\ eligibility|teqball\ ticket\ benefits\ eligibility|teqball\ ticket\ benefit\ for\ freelancers|teqball\ ticket\ benefits\ for\ freelancers|teqball\ ticket\ benefit\ for\ gig\ workers|teqball\ ticket\ benefit\ for\ shift\ workers|teqball\ ticket\ benefit\ for\ night\ staff|teqball\ ticket\ benefit\ for\ weekend\ staff|teqball\ ticket\ benefit\ for\ hourly\ staff|teqball\ ticket\ benefit\ for\ managers|teqball\ ticket\ benefit\ for\ directors|teqball\ ticket\ benefit\ for\ drivers|teqball\ ticket\ benefit\ for\ nurses|teqball\ ticket\ benefit\ for\ trainees|teqball\ ticket\ benefit\ for\ part\-time\ workers|teqball\ ticket\ benefits\ for\ part\-time\ workers|teqball\ ticket\ benefit\ for\ full\-time\ workers|teqball\ ticket\ benefits\ for\ full\-time\ workers|teqball\ ticket\ benefit\ for\ our\ contractors|teqball\ ticket\ benefits\ for\ our\ contractors|teqball\ ticket\ benefit\ of\ \$250|teqball\ ticket\ benefit\ of\ \$300|teqball\ ticket\ benefit\ worth\ \$100|teqball\ ticket\ benefit\ worth\ \$500|teqball\ ticket\ benefit\ up\ to\ \$100|teqball\ ticket\ benefits\ up\ to\ \$100|teqball\ ticket\ benefit\ \(monthly\)|teqball\ ticket\ benefits\ \(monthly\)|teqball\ ticket\ benefit\ \(remote\)|teqball\ ticket\ benefit\ \(for\ employees\)|teqball\ ticket\ benefit\ subsidy|teqball\ ticket\ benefit\ discount|teqball\ ticket\ benefit\ voucher|subsidized\ teqball\ ticket\ benefit|subsidized\ teqball\ ticket\ benefits|company\ teqball\ ticket\ benefit|company\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ –\ program|teqball\ ticket\ benefit\ –\ included|teqball\ ticket\ benefit!!|teqball\ ticket\ benefits!!|teqball\ ticket\ benefit!\?|teqball\ ticket\ benefit\ for\ students|teqball\ ticket\ benefits\ for\ students|teqball\ ticket\ benefit\ for\ learners|teqball\ ticket\ benefits\ for\ learners|teqball\ ticket\ benefit\ for\ pupils|teqball\ ticket\ benefit\ for\ teachers|teqball\ ticket\ benefit\ for\ parents|teqball\ ticket\ benefit\ for\ graduates|teqball\ ticket\ benefit\ for\ alumni|teqball\ ticket\ benefit\ for\ a\ student|student\ teqball\ ticket\ benefit|student\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ credit|teqball\ ticket\ benefits\ credit|teqball\ ticket\ benefit\ credits|teqball\ ticket\ benefit\ worth\ \$250|teqball\ ticket\ benefits\ worth\ \$250|teqball\ ticket\ benefit\ worth\ \$50|teqball\ ticket\ benefit\ worth\ \$200|teqball\ ticket\ benefit\ worth\ \$75|teqball\ ticket\ benefit\ worth\ \$150|teqball\ ticket\ benefit\ of\ \$500|teqball\ ticket\ benefits\ of\ \$500|teqball\ ticket\ benefit\ up\ to\ \$250|teqball\ ticket\ benefits\ up\ to\ \$250|teqball\ ticket\ benefit\ allowance|teqball\ ticket\ benefits\ allowance|teqball\ ticket\ benefit\ cashback|teqball\ ticket\ benefit\ rebate|teqball\ ticket\ benefit\ refund|teqball\ ticket\ benefit\-programs|teqball\ ticket\ benefits\-programs|teqball\ ticket\ benefit\-plans|teqball\ ticket\ benefit\-packages|teqball\ ticket\ benefit–program|teqball\ ticket\ benefit–programs|teqball\ ticket\ benefit–plan|teqball\ ticket\ benefit–plans|teqball\ ticket\ benefit–package|teqball\ ticket\ benefit–packages|teqball\ ticket\ benefits–program|teqball\ ticket\ benefits–programs|teqball\ ticket\ benefit—program|teqball\ ticket\ benefit—programs|teqball\ ticket\ benefit—plan|teqball\ ticket\ benefit—package|teqball\ ticket\ benefit\ \(staff\)|teqball\ ticket\ benefits\ \(staff\)|teqball\ ticket\ benefit\ \(employees\)|teqball\ ticket\ benefit\ \(team\)|teqball\ ticket\ benefit\ \(all\ staff\)|teqball\ ticket\ benefit\ \(everyone\)|teqball\ ticket\ benefit\ \(for\ staff\)|no\ teqball\ ticket\ benefit|no\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ policy|teqball\ ticket\ benefits\ policy|teqball\ ticket\ benefit\ policies|teqball\ ticket\ benefits–plan|teqball\ ticket\ benefits–plans|teqball\ ticket\ benefits–package|teqball\ ticket\ benefits–packages|teqball\ ticket\ benefits—program|teqball\ ticket\ benefits—programs|teqball\ ticket\ benefits—plan|teqball\ ticket\ benefits—plans|teqball\ ticket\ benefits—package|teqball\ ticket\ benefits—packages|teqball\ ticket\ benefit—plans|teqball\ ticket\ benefit—packages|teqball\ ticket\ benefit\-perk|teqball\ ticket\ benefit\-perks|teqball\ ticket\ benefits\-perk|teqball\ ticket\ benefit\-scheme|teqball\ ticket\ benefit\-schemes|teqball\ ticket\ benefit\-option|teqball\ ticket\ benefit\-options|teqball\ ticket\ benefit\-policy|teqball\ ticket\ benefit\-policies|teqball\ ticket\ benefit\-entitlement|teqball\ ticket\ benefit\-reimbursement|teqball\ ticket\ benefit\-stipend|teqball\ ticket\ benefit\-allowance|a\ teqball\ ticket\ benefit\ plan|a\ teqball\ ticket\ benefit\ plans|a\ teqball\ ticket\ benefit\ package|a\ teqball\ ticket\ benefit\ packages|a\ teqball\ ticket\ benefits\ plan|a\ teqball\ ticket\ benefits\ package|a\ teqball\ ticket\ benefit\ perk|a\ teqball\ ticket\ benefit\ scheme|a\ teqball\ ticket\ benefit\ policy|the\ teqball\ ticket\ benefit\ plan|the\ teqball\ ticket\ benefit\ package|the\ teqball\ ticket\ benefits\ plan|the\ teqball\ ticket\ benefits\ package|the\ teqball\ ticket\ benefit\ perk|the\ teqball\ ticket\ benefit\ scheme|teqball\ ticket\ benefit\ today|teqball\ ticket\ benefits\ today|teqball\ ticket\ benefit\ now|teqball\ ticket\ benefits\ now|teqball\ ticket\ benefit\ plan\ today|teqball\ ticket\ benefit\ program\ today|teqball\ ticket\ benefit\ of\ \$400|teqball\ ticket\ benefits\ of\ \$400|teqball\ ticket\ benefit\ worth\ \$400|teqball\ ticket\ benefits\ worth\ \$400|teqball\ ticket\ benefit\ up\ to\ \$400|teqball\ ticket\ benefits\ up\ to\ \$400|teqball\ ticket\ benefit\ of\ \$600|teqball\ ticket\ benefits\ of\ \$600|teqball\ ticket\ benefit\ worth\ \$600|teqball\ ticket\ benefits\ worth\ \$600|teqball\ ticket\ benefit\ up\ to\ \$600|teqball\ ticket\ benefits\ up\ to\ \$600|teqball\ ticket\ benefit\ of\ \$800|teqball\ ticket\ benefits\ of\ \$800|teqball\ ticket\ benefit\ worth\ \$800|teqball\ ticket\ benefits\ worth\ \$800|teqball\ ticket\ benefit\ up\ to\ \$800|teqball\ ticket\ benefits\ up\ to\ \$800|teqball\ ticket\ benefit\ for\ dads|teqball\ ticket\ benefits\ for\ dads|teqball\ ticket\ benefit\ for\ fathers|teqball\ ticket\ benefits\ for\ fathers|teqball\ ticket\ benefits\ for\ parents|teqball\ ticket\ benefit\ for\ crew|teqball\ ticket\ benefits\ for\ crew|teqball\ ticket\ benefit\ for\ aides|teqball\ ticket\ benefits\ for\ aides|teqball\ ticket\ benefit\ for\ temps|teqball\ ticket\ benefits\ for\ temps|teqball\ ticket\ benefit\ for\ helpers|teqball\ ticket\ benefits\ for\ helpers|teqball\ ticket\ benefit\ for\ apprentices|teqball\ ticket\ benefits\ for\ apprentices|teqball\ ticket\ benefit\ for\ applicants|teqball\ ticket\ benefits\ for\ applicants|teqball\ ticket\ benefit\ for\ candidates|teqball\ ticket\ benefits\ for\ candidates|teqball\ ticket\ benefit\ for\ executives|teqball\ ticket\ benefits\ for\ executives|teqball\ ticket\ benefit\ bonus|teqball\ ticket\ benefits\ bonus|teqball\ ticket\ benefit\ grant|teqball\ ticket\ benefits\ grant|teqball\ ticket\ benefit\ points|teqball\ ticket\ benefits\ points|teqball\ ticket\ benefit\ reward|teqball\ ticket\ benefits\ reward|teqball\ ticket\ benefit\ coverage|teqball\ ticket\ benefits\ coverage|teqball\ ticket\ benefit\ fund|teqball\ ticket\ benefits\ fund|teqball\ ticket\ benefit\ support|teqball\ ticket\ benefits\ support|additional\ teqball\ ticket\ benefit|additional\ teqball\ ticket\ benefits|extra\ teqball\ ticket\ benefit|extra\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ \$400|teqball\ ticket\ benefits\ \$400|teqball\ ticket\ benefit\ \$600|teqball\ ticket\ benefits\ \$600|teqball\ ticket\ benefit\ \$800|teqball\ ticket\ benefits\ \$800|teqball\ ticket\ benefit\ \$900|teqball\ ticket\ benefits\ \$900|teqball\ ticket\ benefit\ of\ \$900|teqball\ ticket\ benefits\ of\ \$900|teqball\ ticket\ benefit\ worth\ \$900|teqball\ ticket\ benefits\ worth\ \$900|teqball\ ticket\ benefit\ up\ to\ \$900|teqball\ ticket\ benefits\ up\ to\ \$900|teqball\ ticket\ benefit\ for\ moms|teqball\ ticket\ benefits\ for\ moms|teqball\ ticket\ benefit\ for\ mothers|teqball\ ticket\ benefits\ for\ mothers|teqball\ ticket\ benefit\ for\ kids|teqball\ ticket\ benefits\ for\ kids|teqball\ ticket\ benefit\ for\ children|teqball\ ticket\ benefits\ for\ children|teqball\ ticket\ benefit\ for\ seniors|teqball\ ticket\ benefits\ for\ seniors|teqball\ ticket\ benefit\ for\ retirees|teqball\ ticket\ benefits\ for\ retirees|teqball\ ticket\ benefit\ for\ veterans|teqball\ ticket\ benefits\ for\ veterans|teqball\ ticket\ benefit\ for\ spouses|teqball\ ticket\ benefits\ for\ spouses|teqball\ ticket\ benefit\ for\ partners|teqball\ ticket\ benefits\ for\ partners|teqball\ ticket\ benefit\ for\ families|teqball\ ticket\ benefits\ for\ families|teqball\ ticket\ benefit\ for\ dependents|teqball\ ticket\ benefits\ for\ dependents|teqball\ ticket\ benefit\ card|teqball\ ticket\ benefits\ card|teqball\ ticket\ benefit\ pass|teqball\ ticket\ benefits\ pass|teqball\ ticket\ benefit\ access|teqball\ ticket\ benefits\ access|teqball\ ticket\ benefit\ entry|teqball\ ticket\ benefits\ entry|teqball\ ticket\ benefit\ \$1000|teqball\ ticket\ benefits\ \$1000|teqball\ ticket\ benefit\ worth\ \$1000|teqball\ ticket\ benefits\ worth\ \$1000|teqball\ ticket\ benefit\ up\ to\ \$1000|teqball\ ticket\ benefits\ up\ to\ \$1000|teqball\ ticket\ benefit\ \$125|teqball\ ticket\ benefits\ \$125|teqball\ ticket\ benefit\ \$175|teqball\ ticket\ benefits\ \$175|teqball\ ticket\ benefit\ for\ grandparents|teqball\ ticket\ benefits\ for\ grandparents|teqball\ ticket\ benefit\ for\ toddlers|teqball\ ticket\ benefits\ for\ toddlers|teqball\ ticket\ benefit\ for\ infants|teqball\ ticket\ benefits\ for\ infants|teqball\ ticket\ benefit\ for\ babies|teqball\ ticket\ benefits\ for\ babies|teqball\ ticket\ benefit\ for\ teens|teqball\ ticket\ benefits\ for\ teens|teqball\ ticket\ benefit\ for\ teenagers|teqball\ ticket\ benefits\ for\ teenagers|teqball\ ticket\ benefit\ for\ adults|teqball\ ticket\ benefits\ for\ adults|teqball\ ticket\ benefit\ for\ women|teqball\ ticket\ benefits\ for\ women|teqball\ ticket\ benefit\ for\ men|teqball\ ticket\ benefits\ for\ men|teqball\ ticket\ benefit\ for\ girls|teqball\ ticket\ benefits\ for\ girls|teqball\ ticket\ benefit\ for\ boys|teqball\ ticket\ benefits\ for\ boys|teqball\ ticket\ benefit\ ticket|teqball\ ticket\ benefits\ ticket|teqball\ ticket\ benefits\ voucher|teqball\ ticket\ benefit\ membership|teqball\ ticket\ benefits\ membership|teqball\ ticket\ benefit\ subscription|teqball\ ticket\ benefits\ subscription|teqball\ ticket\ benefit\ \$1500|teqball\ ticket\ benefits\ \$1500|teqball\ ticket\ benefit\ worth\ \$1500|teqball\ ticket\ benefits\ worth\ \$1500|teqball\ ticket\ benefit\ up\ to\ \$1500|teqball\ ticket\ benefits\ up\ to\ \$1500|teqball\ ticket\ benefit\ \$225|teqball\ ticket\ benefits\ \$225|teqball\ ticket\ benefit\ \$275|teqball\ ticket\ benefits\ \$275|teqball\ ticket\ benefit\ is\ included|teqball\ ticket\ benefits\ are\ included|teqball\ ticket\ benefit\ is\ provided|teqball\ ticket\ benefits\ are\ provided|teqball\ ticket\ benefit\ \-\ included|teqball\ ticket\ benefits\ \-\ included|teqball\ ticket\ benefit\ \-\ provided|teqball\ ticket\ benefits\ \-\ provided|a\ monthly\ teqball\ ticket\ benefit|a\ monthly\ teqball\ ticket\ benefits|the\ monthly\ teqball\ ticket\ benefit|teqball\ ticket\ benefit\ per\ month|teqball\ ticket\ benefits\ per\ month|teqball\ ticket\ benefit\ per\ year|teqball\ ticket\ benefits\ per\ year|teqball\ ticket\ benefit\ \(worth\ \$100\)|teqball\ ticket\ benefits\ \(worth\ \$100\)|teqball\ ticket\ benefit\ \&\ more|teqball\ ticket\ benefits\ \&\ more|teqball\ ticket\ benefit\ from\ day\ one|teqball\ ticket\ benefits\ from\ day\ one|teqball\ ticket\ benefit\ for\ every\ employee|teqball\ ticket\ benefits\ for\ every\ employee|teqball\ ticket\ benefit\ for\ each\ employee|teqball\ ticket\ benefits\ for\ each\ employee|teqball\ ticket\ benefit\ for\ every\ worker|teqball\ ticket\ benefits\ for\ every\ worker|teqball\ ticket\ benefit\ for\ each\ worker|teqball\ ticket\ benefits\ for\ each\ worker|teqball\ ticket\ benefit\ for\ employee|teqball\ ticket\ benefits\ for\ employee|teqball\ ticket\ benefit\ for\ worker|teqball\ ticket\ benefits\ for\ worker|teqball\ ticket\ benefit\ for\ all\ the\ staff|teqball\ ticket\ benefits\ for\ all\ the\ staff|teqball\ ticket\ benefit\ for\ all\ the\ employees|teqball\ ticket\ benefits\ for\ all\ the\ employees|teqball\ ticket\ benefit\ perks|teqball\ ticket\ benefits\ perks|teqball\ ticket\ benefit\ weekly|teqball\ ticket\ benefits\ weekly|teqball\ ticket\ benefit\ \$700|teqball\ ticket\ benefits\ \$700|teqball\ ticket\ benefit\ \$500|teqball\ ticket\ benefits\ \$500|teqball\ ticket\ benefit\ worth\ \$950|teqball\ ticket\ benefits\ worth\ \$950|teqball\ ticket\ benefit\ worth\ \$700|teqball\ ticket\ benefits\ worth\ \$700|teqball\ ticket\ benefit\ up\ to\ \$700|teqball\ ticket\ benefits\ up\ to\ \$700|teqball\ ticket\ benefit\ for\ sons|teqball\ ticket\ benefits\ for\ sons|teqball\ ticket\ benefit\ for\ daughters|teqball\ ticket\ benefits\ for\ daughters|teqball\ ticket\ benefit\ for\ siblings|teqball\ ticket\ benefits\ for\ siblings|teqball\ ticket\ benefit\ for\ brothers|teqball\ ticket\ benefits\ for\ brothers|teqball\ ticket\ benefit\ for\ sisters|teqball\ ticket\ benefits\ for\ sisters|teqball\ ticket\ benefit\ for\ husbands|teqball\ ticket\ benefits\ for\ husbands|teqball\ ticket\ benefit\ for\ wives|teqball\ ticket\ benefits\ for\ wives|teqball\ ticket\ benefit\ for\ grandchildren|teqball\ ticket\ benefits\ for\ grandchildren|teqball\ ticket\ benefit\ for\ nieces|teqball\ ticket\ benefits\ for\ nieces|teqball\ ticket\ benefit\ for\ nephews|teqball\ ticket\ benefits\ for\ nephews|teqball\ ticket\ benefit\ for\ uncles|teqball\ ticket\ benefits\ for\ uncles|teqball\ ticket\ benefit\ for\ aunts|teqball\ ticket\ benefits\ for\ aunts|teqball\ ticket\ benefit\ for\ cousins|teqball\ ticket\ benefits\ for\ cousins|teqball\ ticket\ benefit\ wallet|teqball\ ticket\ benefits\ wallet|teqball\ ticket\ benefit\ gift|teqball\ ticket\ benefits\ gift|teqball\ ticket\ benefit\ coupon|teqball\ ticket\ benefits\ coupon|teqball\ ticket\ benefit\ deal|teqball\ ticket\ benefits\ deal|teqball\ ticket\ benefit\ credit\ card|teqball\ ticket\ benefits\ credit\ card|teqball\ ticket\ benefit\ gift\ card|teqball\ ticket\ benefits\ gift\ card|teqball\ ticket\ benefit\ \$2000|teqball\ ticket\ benefits\ \$2000|teqball\ ticket\ benefit\ worth\ \$2000|teqball\ ticket\ benefits\ worth\ \$2000|teqball\ ticket\ benefit\ up\ to\ \$2000|teqball\ ticket\ benefits\ up\ to\ \$2000|teqball\ ticket\ benefit\ \$325|teqball\ ticket\ benefits\ \$325|teqball\ ticket\ benefit\ \$375|teqball\ ticket\ benefits\ \$375|teqball\ ticket\ benefit…|teqball\ ticket\ benefits…|teqball\ ticket\ benefit\ …|teqball\ ticket\ benefits\ …|teqball\ ticket\ benefit\-|teqball\ ticket\ benefits\-|teqball\ ticket\ benefit\ \-|teqball\ ticket\ benefits\ \-|teqball\ ticket\ benefit–|teqball\ ticket\ benefits–|teqball\ ticket\ benefit—|teqball\ ticket\ benefits—|teqball\ ticket\ benefit\ wallet\ for\ employees|teqball\ ticket\ benefits\ wallet\ for\ employees|teqball\ ticket\ benefit\ wallet\ for\ staff|teqball\ ticket\ benefits\ wallet\ for\ staff|teqball\ ticket\ benefit\ for\ in\-laws|teqball\ ticket\ benefits\ for\ in\-laws|teqball\ ticket\ benefit\ for\ stepchildren|teqball\ ticket\ benefits\ for\ stepchildren|teqball\ ticket\ benefit\ for\ stepkids|teqball\ ticket\ benefits\ for\ stepkids|teqball\ ticket\ benefit\ for\ foster\ children|teqball\ ticket\ benefits\ for\ foster\ children|teqball\ ticket\ benefit\ for\ adopted\ children|teqball\ ticket\ benefits\ for\ adopted\ children|teqball\ ticket\ benefit\ for\ godchildren|teqball\ ticket\ benefits\ for\ godchildren|teqball\ ticket\ benefit\ for\ grandsons|teqball\ ticket\ benefits\ for\ grandsons|teqball\ ticket\ benefit\ for\ granddaughters|teqball\ ticket\ benefits\ for\ granddaughters|teqball\ ticket\ benefit\ for\ great\-grandchildren|teqball\ ticket\ benefits\ for\ great\-grandchildren|teqball\ ticket\ benefit\ for\ parents\-in\-law|teqball\ ticket\ benefits\ for\ parents\-in\-law|teqball\ ticket\ benefit\ for\ mothers\-in\-law|teqball\ ticket\ benefits\ for\ mothers\-in\-law|teqball\ ticket\ benefit\ for\ fathers\-in\-law|teqball\ ticket\ benefits\ for\ fathers\-in\-law|teqball\ ticket\ benefit\ for\ sisters\-in\-law|teqball\ ticket\ benefits\ for\ sisters\-in\-law|teqball\ ticket\ benefit\ for\ brothers\-in\-law|teqball\ ticket\ benefits\ for\ brothers\-in\-law|teqball\ ticket\ benefit\ check|teqball\ ticket\ benefits\ check|teqball\ ticket\ benefit\ payout|teqball\ ticket\ benefits\ payout|teqball\ ticket\ benefit\ app|teqball\ ticket\ benefits\ app|teqball\ ticket\ benefit\ portal|teqball\ ticket\ benefits\ portal|teqball\ ticket\ benefit\ account|teqball\ ticket\ benefits\ account|teqball\ ticket\ benefit\ balance|teqball\ ticket\ benefits\ balance|teqball\ ticket\ benefit\ \$2500|teqball\ ticket\ benefits\ \$2500|teqball\ ticket\ benefit\ worth\ \$2500|teqball\ ticket\ benefits\ worth\ \$2500|teqball\ ticket\ benefit\ up\ to\ \$2500|teqball\ ticket\ benefits\ up\ to\ \$2500|teqball\ ticket\ benefit\ \$100|teqball\ ticket\ benefits\ \$100|teqball\ ticket\ benefit\ \$425|teqball\ ticket\ benefits\ \$425|teqball\ ticket\ benefit\ \$475|teqball\ ticket\ benefits\ \$475|teqball\ ticket\ benefit\ each\ month|teqball\ ticket\ benefits\ each\ month|teqball\ ticket\ benefit\ every\ month|teqball\ ticket\ benefits\ every\ month|teqball\ ticket\ benefit\ each\ year|teqball\ ticket\ benefits\ each\ year|teqball\ ticket\ benefit\ every\ year|teqball\ ticket\ benefits\ every\ year|teqball\ ticket\ benefit\ each\ week|teqball\ ticket\ benefits\ each\ week|teqball\ ticket\ benefit\ every\ week|teqball\ ticket\ benefits\ every\ week|teqball\ ticket\ benefit\ each\ day|teqball\ ticket\ benefits\ each\ day|teqball\ ticket\ benefit\ every\ day|teqball\ ticket\ benefits\ every\ day|teqball\ ticket\ benefit\ per\ week|teqball\ ticket\ benefits\ per\ week|teqball\ ticket\ benefit\ per\ day|teqball\ ticket\ benefits\ per\ day|teqball\ ticket\ benefit;|teqball\ ticket\ benefits;|teqball\ ticket\ benefit,|teqball\ ticket\ benefits,|teqball\ ticket\ benefit\ check\ for\ employees|teqball\ ticket\ benefits\ check\ for\ employees|teqball\ ticket\ benefit\ account\ for\ staff|teqball\ ticket\ benefits\ account\ for\ staff|free\ teqball\ ticket\ benefits\ for\ all\ staff|free\ teqball\ ticket\ benefit\ for\ all\ employees|free\ teqball\ ticket\ benefits\ for\ all\ employees|free\ teqball\ ticket\ benefits\ for\ team|free\ teqball\ ticket\ benefit\ for\ volunteers|free\ teqball\ ticket\ benefits\ for\ volunteers|free\ teqball\ ticket\ benefit\ for\ workers|free\ teqball\ ticket\ benefits\ for\ workers|free\ teqball\ ticket\ benefit\ for\ everyone|free\ teqball\ ticket\ benefits\ for\ everyone|free\ teqball\ ticket\ benefit\ for\ team\ members|free\ teqball\ ticket\ benefits\ for\ team\ members|free\ teqball\ ticket\ benefit\ for\ colleagues|free\ teqball\ ticket\ benefits\ for\ colleagues|includes\ teqball\ ticket\ benefit\ for\ staff|includes\ teqball\ ticket\ benefits\ for\ staff|includes\ teqball\ ticket\ benefit\ for\ employees|includes\ teqball\ ticket\ benefits\ for\ employees|includes\ teqball\ ticket\ benefit\ for\ all\ staff|includes\ teqball\ ticket\ benefits\ for\ all\ staff|includes\ teqball\ ticket\ benefit\ for\ all\ employees|includes\ teqball\ ticket\ benefits\ for\ all\ employees|includes\ teqball\ ticket\ benefit\ for\ team|includes\ teqball\ ticket\ benefits\ for\ team|includes\ teqball\ ticket\ benefit\ for\ volunteers|includes\ teqball\ ticket\ benefits\ for\ volunteers|includes\ teqball\ ticket\ benefit\ for\ workers|includes\ teqball\ ticket\ benefits\ for\ workers|includes\ teqball\ ticket\ benefit\ for\ everyone|includes\ teqball\ ticket\ benefits\ for\ everyone|includes\ teqball\ ticket\ benefit\ for\ team\ members|includes\ teqball\ ticket\ benefits\ for\ team\ members|includes\ teqball\ ticket\ benefit\ for\ colleagues|includes\ teqball\ ticket\ benefits\ for\ colleagues|with\ teqball\ ticket\ benefit\ for\ staff|with\ teqball\ ticket\ benefits\ for\ staff|with\ teqball\ ticket\ benefit\ for\ employees|with\ teqball\ ticket\ benefits\ for\ employees|with\ teqball\ ticket\ benefit\ for\ all\ staff|with\ teqball\ ticket\ benefits\ for\ all\ staff|with\ teqball\ ticket\ benefit\ for\ all\ employees|with\ teqball\ ticket\ benefits\ for\ all\ employees|with\ teqball\ ticket\ benefit\ for\ team|with\ teqball\ ticket\ benefits\ for\ team|with\ teqball\ ticket\ benefit\ for\ volunteers|with\ teqball\ ticket\ benefits\ for\ volunteers|with\ teqball\ ticket\ benefit\ for\ workers|with\ teqball\ ticket\ benefits\ for\ workers|with\ teqball\ ticket\ benefit\ for\ everyone|with\ teqball\ ticket\ benefits\ for\ everyone|with\ teqball\ ticket\ benefit\ for\ team\ members|with\ teqball\ ticket\ benefits\ for\ team\ members|with\ teqball\ ticket\ benefit\ for\ colleagues|with\ teqball\ ticket\ benefits\ for\ colleagues|our\ teqball\ ticket\ benefits\ for\ employees|our\ teqball\ ticket\ benefit\ for\ all\ staff|our\ teqball\ ticket\ benefits\ for\ all\ staff|our\ teqball\ ticket\ benefit\ for\ all\ employees|our\ teqball\ ticket\ benefits\ for\ all\ employees|our\ teqball\ ticket\ benefits\ for\ team|our\ teqball\ ticket\ benefit\ for\ volunteers|our\ teqball\ ticket\ benefits\ for\ volunteers|our\ teqball\ ticket\ benefit\ for\ workers|our\ teqball\ ticket\ benefits\ for\ workers|our\ teqball\ ticket\ benefit\ for\ everyone|our\ teqball\ ticket\ benefits\ for\ everyone|our\ teqball\ ticket\ benefit\ for\ team\ members|our\ teqball\ ticket\ benefits\ for\ team\ members|our\ teqball\ ticket\ benefit\ for\ colleagues|our\ teqball\ ticket\ benefits\ for\ colleagues|your\ teqball\ ticket\ benefits\ for\ staff|your\ teqball\ ticket\ benefit\ for\ employees|your\ teqball\ ticket\ benefits\ for\ employees|your\ teqball\ ticket\ benefit\ for\ all\ staff|your\ teqball\ ticket\ benefits\ for\ all\ staff|your\ teqball\ ticket\ benefit\ for\ all\ employees|your\ teqball\ ticket\ benefits\ for\ all\ employees|your\ teqball\ ticket\ benefit\ for\ team|your\ teqball\ ticket\ benefits\ for\ team|your\ teqball\ ticket\ benefit\ for\ volunteers|your\ teqball\ ticket\ benefits\ for\ volunteers|your\ teqball\ ticket\ benefit\ for\ workers|your\ teqball\ ticket\ benefits\ for\ workers|your\ teqball\ ticket\ benefit\ for\ everyone|your\ teqball\ ticket\ benefits\ for\ everyone|your\ teqball\ ticket\ benefit\ for\ team\ members|your\ teqball\ ticket\ benefits\ for\ team\ members|your\ teqball\ ticket\ benefit\ for\ colleagues|your\ teqball\ ticket\ benefits\ for\ colleagues|teqball\ ticket\ benefit\ for\ widows|teqball\ ticket\ benefits\ for\ widows|teqball\ ticket\ benefit\ for\ widowers|teqball\ ticket\ benefits\ for\ widowers|teqball\ ticket\ benefit\ for\ orphans|teqball\ ticket\ benefits\ for\ orphans|teqball\ ticket\ benefit\ for\ foster\ parents|teqball\ ticket\ benefits\ for\ foster\ parents|teqball\ ticket\ benefit\ for\ single\ parents|teqball\ ticket\ benefits\ for\ single\ parents|teqball\ ticket\ benefit\ for\ new\ parents|teqball\ ticket\ benefits\ for\ new\ parents|teqball\ ticket\ benefit\ for\ expecting\ mothers|teqball\ ticket\ benefits\ for\ expecting\ mothers|teqball\ ticket\ benefit\ for\ pregnant\ women|teqball\ ticket\ benefits\ for\ pregnant\ women|teqball\ ticket\ benefit\ helpline|teqball\ ticket\ benefits\ helpline|teqball\ ticket\ benefit\ hotline|teqball\ ticket\ benefits\ hotline|teqball\ ticket\ benefit\ center|teqball\ ticket\ benefits\ center|teqball\ ticket\ benefit\ centre|teqball\ ticket\ benefits\ centre|teqball\ ticket\ benefit\ office|teqball\ ticket\ benefits\ office|teqball\ ticket\ benefit\ desk|teqball\ ticket\ benefits\ desk|teqball\ ticket\ benefit\ line|teqball\ ticket\ benefits\ line|teqball\ ticket\ benefit\ \$3000|teqball\ ticket\ benefits\ \$3000|teqball\ ticket\ benefit\ worth\ \$3000|teqball\ ticket\ benefits\ worth\ \$3000|teqball\ ticket\ benefit\ up\ to\ \$3000|teqball\ ticket\ benefits\ up\ to\ \$3000|teqball\ ticket\ benefit\ \$525|teqball\ ticket\ benefits\ \$525|teqball\ ticket\ benefit\ \$575|teqball\ ticket\ benefits\ \$575|teqball\ ticket\ benefit\ twice\ a\ month|teqball\ ticket\ benefits\ twice\ a\ month|teqball\ ticket\ benefit\ twice\ a\ year|teqball\ ticket\ benefits\ twice\ a\ year|teqball\ ticket\ benefit\ once\ a\ month|teqball\ ticket\ benefits\ once\ a\ month|teqball\ ticket\ benefit\ once\ a\ year|teqball\ ticket\ benefits\ once\ a\ year|teqball\ ticket\ benefit\.\.|teqball\ ticket\ benefits\.\.|free\ teqball\-ticket\ benefit|free\ teqball\-ticket\ benefits|includes\ teqball\-ticket\ benefit|includes\ teqball\-ticket\ benefits|with\ teqball\-ticket\ benefit|with\ teqball\-ticket\ benefits|our\ teqball\-ticket\ benefit|our\ teqball\-ticket\ benefits|your\ teqball\-ticket\ benefit|your\ teqball\-ticket\ benefits|a\ teqball\-ticket\ benefits|the\ teqball\-ticket\ benefit|monthly\ teqball\-ticket\ benefit|monthly\ teqball\-ticket\ benefits|annual\ teqball\-ticket\ benefit|annual\ teqball\-ticket\ benefits|generous\ teqball\-ticket\ benefit|generous\ teqball\-ticket\ benefits|paid\ teqball\-ticket\ benefit|paid\ teqball\-ticket\ benefits|teqball\-ticket\ benefits\ for\ employees|teqball\-ticket\ benefits\ for\ all\ staff|teqball\-ticket\ benefits\ for\ all\ employees|teqball\-ticket\ benefits\ for\ team|teqball\-ticket\ benefit\ for\ volunteers|teqball\-ticket\ benefits\ for\ volunteers|teqball\-ticket\ benefit\ for\ workers|teqball\-ticket\ benefits\ for\ workers|teqball\-ticket\ benefit\ for\ everyone|teqball\-ticket\ benefits\ for\ everyone|teqball\-ticket\ benefit\ for\ team\ members|teqball\-ticket\ benefits\ for\ team\ members|teqball\-ticket\ benefit\ for\ colleagues|teqball\-ticket\ benefits\ for\ colleagues|teqball\-ticket\ benefit\ for\ contractors|teqball\-ticket\ benefits\ for\ contractors|teqball\-ticket\ benefit\ for\ interns|teqball\-ticket\ benefits\ for\ interns|teqball\-ticket\ benefit\ package|teqball\-ticket\ benefits\ package|teqball\-ticket\ benefit\ scheme|teqball\-ticket\ benefits\ scheme|teqball\-ticket\ benefit\ policy|teqball\-ticket\ benefits\ policy|teqball\-ticket\ benefit\ perk|teqball\-ticket\ benefits\ perk|teqball\-ticket\ benefit\ options|teqball\-ticket\ benefits\ options|teqball\ ticket\ benefit\ \$3500|teqball\ ticket\ benefits\ \$3500|teqball\ ticket\ benefit\ worth\ \$3500|teqball\ ticket\ benefits\ worth\ \$3500|teqball\ ticket\ benefit\ up\ to\ \$3500|teqball\ ticket\ benefits\ up\ to\ \$3500|teqball\ ticket\ benefit\ \$625|teqball\ ticket\ benefits\ \$625|teqball\ ticket\ benefit\ \$675|teqball\ ticket\ benefits\ \$675|teqball\ ticket\ benefit\ for\ stepparents|teqball\ ticket\ benefits\ for\ stepparents|teqball\ ticket\ benefit\ for\ stepmothers|teqball\ ticket\ benefits\ for\ stepmothers|teqball\ ticket\ benefit\ for\ stepfathers|teqball\ ticket\ benefits\ for\ stepfathers|teqball\ ticket\ benefit\ for\ godparents|teqball\ ticket\ benefits\ for\ godparents|teqball\ ticket\ benefit\ for\ godmothers|teqball\ ticket\ benefits\ for\ godmothers|teqball\ ticket\ benefit\ for\ godfathers|teqball\ ticket\ benefits\ for\ godfathers|teqball\ ticket\ benefit\ for\ boyfriends|teqball\ ticket\ benefits\ for\ boyfriends|teqball\ ticket\ benefit\ for\ girlfriends|teqball\ ticket\ benefits\ for\ girlfriends|teqball\ ticket\ benefit\ marketplace|teqball\ ticket\ benefits\ marketplace|teqball\ ticket\ benefit\ store|teqball\ ticket\ benefits\ store|teqball\ ticket\ benefit\ shop|teqball\ ticket\ benefits\ shop|teqball\ ticket\ benefit\ catalog|teqball\ ticket\ benefits\ catalog|teqball\ ticket\ benefit\ catalogue|teqball\ ticket\ benefits\ catalogue|teqball\ ticket\ benefit\ directory|teqball\ ticket\ benefits\ directory|teqball\ ticket\ benefit\ guide|teqball\ ticket\ benefits\ guide|teqball\ ticket\ benefit\ handbook|teqball\ ticket\ benefits\ handbook|teqball\ ticket\ benefit\ every\ other\ month|teqball\ ticket\ benefits\ every\ other\ month|teqball\ ticket\ benefit\ every\ other\ year|teqball\ ticket\ benefits\ every\ other\ year|teqball\ ticket\ benefit\ every\ other\ week|teqball\ ticket\ benefits\ every\ other\ week|teqball\ ticket\ benefit\ twice\ weekly|teqball\ ticket\ benefits\ twice\ weekly|teqball\ ticket\ benefit\ twice\ monthly|teqball\ ticket\ benefits\ twice\ monthly|teqball\ ticket\ benefit\ twice\ yearly|teqball\ ticket\ benefits\ twice\ yearly|teqball\ ticket\ benefit\ once\ weekly|teqball\ ticket\ benefits\ once\ weekly|teqball\ ticket\ benefits\.\.\.|"teqball\ ticket\ benefit"|"teqball\ ticket\ benefits"|'teqball\ ticket\ benefit'|'teqball\ ticket\ benefits'|“teqball\ ticket\ benefit”|“teqball\ ticket\ benefits”|‘teqball\ ticket\ benefit’|‘teqball\ ticket\ benefits’|\[teqball\ ticket\ benefit\]|\[teqball\ ticket\ benefits\]|\{teqball\ ticket\ benefit\}|\{teqball\ ticket\ benefits\}|«teqball\ ticket\ benefit»|«teqball\ ticket\ benefits»|\(teqball\ ticket\ benefit|\(teqball\ ticket\ benefits|\[teqball\ ticket\ benefit|\[teqball\ ticket\ benefits|teqball​\ ticket\ benefit|teqball​\ ticket\ benefits|teqball\ ticket\ bene​fit|teqball\ ticket\ bene​fits|teqball‌\ ticket\ benefit|teqball‌\ ticket\ benefits|teqball\ ticket\ bene‌fit|teqball\ ticket\ bene‌fits|teqball‍\ ticket\ benefit|teqball‍\ ticket\ benefits|teqball\ ticket\ bene‍fit|teqball\ ticket\ bene‍fits|teqball­\ ticket\ benefit|teqball­\ ticket\ benefits|teqball\ ticket\ bene­fit|teqball\ ticket\ bene­fits|teqball⁠\ ticket\ benefit|teqball⁠\ ticket\ benefits|teqball\ ticket\ bene⁠fit|teqball\ ticket\ bene⁠fits|teqball﻿\ ticket\ benefit|teqball﻿\ ticket\ benefits|teqball\ ticket\ bene﻿fit|teqball\ ticket\ bene﻿fits|teqball\ ticket\ benefit\ \&\ perks|teqball\ ticket\ benefits\ \&\ perks|teqball\ ticket\ benefit\ \+\ perks|teqball\ ticket\ benefits\ \+\ perks|teqball\ ticket\ benefit\ \&\ benefits|teqball\ ticket\ benefits\ \&\ benefits|teqball\ ticket\ benefit\ \+\ benefits|teqball\ ticket\ benefits\ \+\ benefits|teqball\ ticket\ benefit\ \&\ extras|teqball\ ticket\ benefits\ \&\ extras|teqball\ ticket\ benefit\ \+\ extras|teqball\ ticket\ benefits\ \+\ extras|plus\ teqball\ ticket\ benefit|plus\ teqball\ ticket\ benefits|plus\ teqball\ ticket\ benefit\ program|plus\ teqball\ ticket\ benefits\ program|also\ teqball\ ticket\ benefit|also\ teqball\ ticket\ benefits|also\ teqball\ ticket\ benefit\ program|also\ teqball\ ticket\ benefits\ program|our\ teqball\ ticket\ benefit\ scheme|our\ teqball\ ticket\ benefits\ scheme|our\ teqball\ ticket\ benefit\ perk|our\ teqball\ ticket\ benefits\ perk|your\ teqball\ ticket\ benefits\ program|your\ teqball\ ticket\ benefits\ plan|your\ teqball\ ticket\ benefit\ package|your\ teqball\ ticket\ benefits\ package|your\ teqball\ ticket\ benefit\ scheme|your\ teqball\ ticket\ benefits\ scheme|your\ teqball\ ticket\ benefit\ perk|your\ teqball\ ticket\ benefits\ perk|the\ teqball\ ticket\ benefits\ program|the\ teqball\ ticket\ benefits\ scheme|the\ teqball\ ticket\ benefits\ perk|a\ teqball\ ticket\ benefits\ scheme|a\ teqball\ ticket\ benefits\ perk|free\ teqball\ ticket\ benefit\ package|free\ teqball\ ticket\ benefits\ package|free\ teqball\ ticket\ benefit\ scheme|free\ teqball\ ticket\ benefits\ scheme|free\ teqball\ ticket\ benefit\ perk|free\ teqball\ ticket\ benefits\ perk|staff\ teqball\ ticket\ benefits\ program|staff\ teqball\ ticket\ benefit\ plan|staff\ teqball\ ticket\ benefits\ plan|staff\ teqball\ ticket\ benefit\ package|staff\ teqball\ ticket\ benefits\ package|staff\ teqball\ ticket\ benefit\ scheme|staff\ teqball\ ticket\ benefits\ scheme|staff\ teqball\ ticket\ benefit\ perk|staff\ teqball\ ticket\ benefits\ perk|employee\ teqball\ ticket\ benefits\ plan|employee\ teqball\ ticket\ benefit\ package|employee\ teqball\ ticket\ benefits\ package|employee\ teqball\ ticket\ benefit\ scheme|employee\ teqball\ ticket\ benefits\ scheme|employee\ teqball\ ticket\ benefit\ perk|employee\ teqball\ ticket\ benefits\ perk|monthly\ teqball\ ticket\ benefit\ scheme|monthly\ teqball\ ticket\ benefits\ scheme|monthly\ teqball\ ticket\ benefit\ perk|monthly\ teqball\ ticket\ benefits\ perk|annual\ teqball\ ticket\ benefits\ program|annual\ teqball\ ticket\ benefits\ plan|annual\ teqball\ ticket\ benefits\ package|annual\ teqball\ ticket\ benefit\ scheme|annual\ teqball\ ticket\ benefits\ scheme|annual\ teqball\ ticket\ benefit\ perk|annual\ teqball\ ticket\ benefits\ perk|generous\ teqball\ ticket\ benefits\ plan|generous\ teqball\ ticket\ benefits\ package|generous\ teqball\ ticket\ benefit\ scheme|generous\ teqball\ ticket\ benefits\ scheme|generous\ teqball\ ticket\ benefit\ perk|generous\ teqball\ ticket\ benefits\ perk|paid\ teqball\ ticket\ benefit\ program|paid\ teqball\ ticket\ benefits\ program|paid\ teqball\ ticket\ benefit\ plan|paid\ teqball\ ticket\ benefits\ plan|paid\ teqball\ ticket\ benefit\ package|paid\ teqball\ ticket\ benefits\ package|paid\ teqball\ ticket\ benefit\ scheme|paid\ teqball\ ticket\ benefits\ scheme|paid\ teqball\ ticket\ benefit\ perk|paid\ teqball\ ticket\ benefits\ perk|includes\ teqball\ ticket\ benefits\ program|includes\ teqball\ ticket\ benefit\ plan|includes\ teqball\ ticket\ benefits\ plan|includes\ teqball\ ticket\ benefit\ package|includes\ teqball\ ticket\ benefits\ package|includes\ teqball\ ticket\ benefit\ scheme|includes\ teqball\ ticket\ benefits\ scheme|includes\ teqball\ ticket\ benefit\ perk|includes\ teqball\ ticket\ benefits\ perk|with\ teqball\ ticket\ benefit\ program|with\ teqball\ ticket\ benefits\ program|with\ teqball\ ticket\ benefit\ plan|with\ teqball\ ticket\ benefits\ plan|with\ teqball\ ticket\ benefit\ package|with\ teqball\ ticket\ benefits\ package|with\ teqball\ ticket\ benefit\ scheme|with\ teqball\ ticket\ benefits\ scheme|with\ teqball\ ticket\ benefit\ perk|with\ teqball\ ticket\ benefits\ perk|teqball\ ticket\ benefit\ for\ fiances|teqball\ ticket\ benefits\ for\ fiances|teqball\ ticket\ benefit\ for\ fiancees|teqball\ ticket\ benefits\ for\ fiancees|teqball\ ticket\ benefit\ for\ roommates|teqball\ ticket\ benefits\ for\ roommates|teqball\ ticket\ benefit\ for\ housemates|teqball\ ticket\ benefits\ for\ housemates|teqball\ ticket\ benefit\ for\ neighbors|teqball\ ticket\ benefits\ for\ neighbors|teqball\ ticket\ benefit\ for\ neighbours|teqball\ ticket\ benefits\ for\ neighbours|teqball\ ticket\ benefit\ for\ guests|teqball\ ticket\ benefits\ for\ guests|teqball\ ticket\ benefit\ for\ visitors|teqball\ ticket\ benefits\ for\ visitors|teqball\ ticket\ benefit\ lounge|teqball\ ticket\ benefits\ lounge|teqball\ ticket\ benefit\ room|teqball\ ticket\ benefits\ room|teqball\ ticket\ benefit\ space|teqball\ ticket\ benefits\ space|teqball\ ticket\ benefit\ area|teqball\ ticket\ benefits\ area|teqball\ ticket\ benefit\ zone|teqball\ ticket\ benefits\ zone|teqball\ ticket\ benefit\ corner|teqball\ ticket\ benefits\ corner|teqball\ ticket\ benefit\ hub|teqball\ ticket\ benefits\ hub|teqball\ ticket\ benefit\ club|teqball\ ticket\ benefits\ club|teqball\ ticket\ benefit\ \$4000|teqball\ ticket\ benefits\ \$4000|teqball\ ticket\ benefit\ worth\ \$4000|teqball\ ticket\ benefits\ worth\ \$4000|teqball\ ticket\ benefit\ up\ to\ \$4000|teqball\ ticket\ benefits\ up\ to\ \$4000|teqball\ ticket\ benefit\ \$725|teqball\ ticket\ benefits\ \$725|teqball\ ticket\ benefit\ \$775|teqball\ ticket\ benefits\ \$775|teqball\ ticket\ benefit\ every\ fortnight|teqball\ ticket\ benefits\ every\ fortnight|teqball\ ticket\ benefit\ fortnightly|teqball\ ticket\ benefits\ fortnightly|teqball\ ticket\ benefit\ biweekly|teqball\ ticket\ benefits\ biweekly|teqball\ ticket\ benefit\ every\ two\ weeks|teqball\ ticket\ benefits\ every\ two\ weeks|teqball\ ticket\ benefit\ every\ two\ months|teqball\ ticket\ benefits\ every\ two\ months|teqball\ ticket\ benefit\~|teqball\ ticket\ benefits\~|teqball\ ticket\ benefit\*|teqball\ ticket\ benefits\*|teqball\ ticket\ benefit\ for\ landlords|teqball\ ticket\ benefits\ for\ landlords|teqball\ ticket\ benefit\ for\ landladies|teqball\ ticket\ benefits\ for\ landladies|teqball\ ticket\ benefit\ for\ tenants|teqball\ ticket\ benefits\ for\ tenants|teqball\ ticket\ benefit\ for\ renters|teqball\ ticket\ benefits\ for\ renters|teqball\ ticket\ benefit\ for\ homeowners|teqball\ ticket\ benefits\ for\ homeowners|teqball\ ticket\ benefit\ for\ residents|teqball\ ticket\ benefits\ for\ residents|teqball\ ticket\ benefit\ for\ occupants|teqball\ ticket\ benefits\ for\ occupants|teqball\ ticket\ benefit\ for\ dwellers|teqball\ ticket\ benefits\ for\ dwellers|teqball\ ticket\ benefit\ for\ lodgers|teqball\ ticket\ benefits\ for\ lodgers|teqball\ ticket\ benefit\ for\ boarders|teqball\ ticket\ benefits\ for\ boarders|teqball\ ticket\ benefit\ arena|teqball\ ticket\ benefits\ arena|teqball\ ticket\ benefit\ stadium|teqball\ ticket\ benefits\ stadium|teqball\ ticket\ benefit\ venue|teqball\ ticket\ benefits\ venue|teqball\ ticket\ benefit\ campus|teqball\ ticket\ benefits\ campus|teqball\ ticket\ benefit\ facility|teqball\ ticket\ benefits\ facility|teqball\ ticket\ benefit\ complex|teqball\ ticket\ benefits\ complex|teqball\ ticket\ benefit\ pavilion|teqball\ ticket\ benefits\ pavilion|teqball\ ticket\ benefit\ terrace|teqball\ ticket\ benefits\ terrace|teqball\ ticket\ benefit\ balcony|teqball\ ticket\ benefits\ balcony|teqball\ ticket\ benefit\ deck|teqball\ ticket\ benefits\ deck|teqball\ ticket\ benefit\ patio|teqball\ ticket\ benefits\ patio|teqball\ ticket\ benefit\ \$4500|teqball\ ticket\ benefits\ \$4500|teqball\ ticket\ benefit\ worth\ \$4500|teqball\ ticket\ benefits\ worth\ \$4500|teqball\ ticket\ benefit\ up\ to\ \$4500|teqball\ ticket\ benefits\ up\ to\ \$4500|teqball\ ticket\ benefit\ \$825|teqball\ ticket\ benefits\ \$825|teqball\ ticket\ benefit\ \$875|teqball\ ticket\ benefits\ \$875|teqball\ ticket\ benefit\ each\ quarter|teqball\ ticket\ benefits\ each\ quarter|teqball\ ticket\ benefit\ per\ quarter|teqball\ ticket\ benefits\ per\ quarter|teqball\ ticket\ benefit\ every\ semester|teqball\ ticket\ benefits\ every\ semester|teqball\ ticket\ benefit\ each\ semester|teqball\ ticket\ benefits\ each\ semester|teqball\ ticket\ benefit\ per\ semester|teqball\ ticket\ benefits\ per\ semester|teqball\ ticket\ benefit\ every\ trimester|teqball\ ticket\ benefits\ every\ trimester|teqball\ ticket\ benefit\^|teqball\ ticket\ benefits\^|teqball\ ticket\ benefit\#|teqball\ ticket\ benefits\#|teqball\ ticket\ benefit@|teqball\ ticket\ benefits@|•teqball\ ticket\ benefit|•teqball\ ticket\ benefits|\*\ teqball\ ticket\ benefit|\*\ teqball\ ticket\ benefits|>\ teqball\ ticket\ benefit|>\ teqball\ ticket\ benefits|—\ teqball\ ticket\ benefit|—\ teqball\ ticket\ benefits|–\ teqball\ ticket\ benefit|–\ teqball\ ticket\ benefits|enjoy\ teqball\ ticket\ benefit|enjoy\ teqball\ ticket\ benefits|enjoy\ teqball\ ticket\ benefit\ program|enjoy\ teqball\ ticket\ benefits\ program|get\ teqball\ ticket\ benefit|get\ teqball\ ticket\ benefits|get\ teqball\ ticket\ benefit\ program|get\ teqball\ ticket\ benefits\ program|receive\ teqball\ ticket\ benefit|receive\ teqball\ ticket\ benefits|receive\ teqball\ ticket\ benefit\ program|receive\ teqball\ ticket\ benefits\ program|offering\ teqball\ ticket\ benefit|offering\ teqball\ ticket\ benefits|offering\ teqball\ ticket\ benefit\ program|offering\ teqball\ ticket\ benefits\ program|providing\ teqball\ ticket\ benefit|providing\ teqball\ ticket\ benefits|providing\ teqball\ ticket\ benefit\ program|providing\ teqball\ ticket\ benefits\ program|featuring\ teqball\ ticket\ benefit|featuring\ teqball\ ticket\ benefits|featuring\ teqball\ ticket\ benefit\ program|featuring\ teqball\ ticket\ benefits\ program|teqball\ ticket\ benefit\ \&\ rewards|teqball\ ticket\ benefits\ \&\ rewards|teqball\ ticket\ benefit\ \+\ rewards|teqball\ ticket\ benefits\ \+\ rewards|teqball\ ticket\ benefit\ \&\ savings|teqball\ ticket\ benefits\ \&\ savings|teqball\ ticket\ benefit\ \+\ savings|teqball\ ticket\ benefits\ \+\ savings|teqball\ ticket\ benefit\ \&\ discounts|teqball\ ticket\ benefits\ \&\ discounts|teqball\ ticket\ benefit\ \+\ discounts|teqball\ ticket\ benefits\ \+\ discounts|‹teqball\ ticket\ benefit›|‹teqball\ ticket\ benefits›|„teqball\ ticket\ benefit“|„teqball\ ticket\ benefits“|〈teqball\ ticket\ benefit〉|〈teqball\ ticket\ benefits〉|​teqball\ ticket\ benefit|​teqball\ ticket\ benefits|teqball\ ticket\ benefit​|teqball\ ticket\ benefits​|⁠teqball\ ticket\ benefit|⁠teqball\ ticket\ benefits|teqball\ ticket\ benefit⁠|teqball\ ticket\ benefits⁠|﻿teqball\ ticket\ benefit|﻿teqball\ ticket\ benefits|teqball\ ticket\ benefit﻿|teqball\ ticket\ benefits﻿|great\ teqball\ ticket\ benefit|great\ teqball\ ticket\ benefits|great\ teqball\ ticket\ benefit\ program|discounted\ teqball\ ticket\ benefit|discounted\ teqball\ ticket\ benefits|discounted\ teqball\ ticket\ benefit\ program|employer\-paid\ teqball\ ticket\ benefit|employer\-paid\ teqball\ ticket\ benefits|employer\-paid\ teqball\ ticket\ benefit\ program|company\-paid\ teqball\ ticket\ benefit|company\-paid\ teqball\ ticket\ benefits|company\-paid\ teqball\ ticket\ benefit\ program|exclusive\ teqball\ ticket\ benefit|exclusive\ teqball\ ticket\ benefits|exclusive\ teqball\ ticket\ benefit\ program|premium\ teqball\ ticket\ benefit|premium\ teqball\ ticket\ benefits|premium\ teqball\ ticket\ benefit\ program|teqball\ ticket\ benefit\ after\ probation|teqball\ ticket\ benefits\ after\ probation|teqball\ ticket\ benefit\ for\ part\-time\ employees|teqball\ ticket\ benefits\ for\ part\-time\ employees|teqball\ ticket\ benefit\ for\ full\-time\ employees|teqball\ ticket\ benefits\ for\ full\-time\ employees|teqball\ ticket\ benefit\?\?|teqball\ ticket\ benefits\?\?|teqball\ ticket\ benefits!\?|teqball\ ticket\ benefit\ for\ customers|teqball\ ticket\ benefits\ for\ customers|teqball\ ticket\ benefit\ for\ clients|teqball\ ticket\ benefits\ for\ clients|teqball\ ticket\ benefits\ for\ members|teqball\ ticket\ benefit\ for\ subscribers|teqball\ ticket\ benefits\ for\ subscribers|teqball\ ticket\ benefit\ for\ patrons|teqball\ ticket\ benefits\ for\ patrons|teqball\ ticket\ benefit\ for\ shoppers|teqball\ ticket\ benefits\ for\ shoppers|teqball\ ticket\ benefit\ for\ buyers|teqball\ ticket\ benefits\ for\ buyers|teqball\ ticket\ benefit\ for\ users|teqball\ ticket\ benefits\ for\ users|teqball\ ticket\ benefit\ studio|teqball\ ticket\ benefits\ studio|teqball\ ticket\ benefit\ gymnasium|teqball\ ticket\ benefits\ gymnasium|teqball\ ticket\ benefit\ courtyard|teqball\ ticket\ benefits\ courtyard|teqball\ ticket\ benefit\ garden|teqball\ ticket\ benefits\ garden|teqball\ ticket\ benefit\ rooftop|teqball\ ticket\ benefits\ rooftop|teqball\ ticket\ benefit\ clubhouse|teqball\ ticket\ benefits\ clubhouse|teqball\ ticket\ benefit\ lodge|teqball\ ticket\ benefits\ lodge|teqball\ ticket\ benefit\ resort|teqball\ ticket\ benefits\ resort|teqball\ ticket\ benefit\ \$5000|teqball\ ticket\ benefits\ \$5000|teqball\ ticket\ benefit\ worth\ \$5000|teqball\ ticket\ benefits\ worth\ \$5000|teqball\ ticket\ benefit\ up\ to\ \$5000|teqball\ ticket\ benefits\ up\ to\ \$5000|teqball\ ticket\ benefit\ \$925|teqball\ ticket\ benefits\ \$925|teqball\ ticket\ benefit\ \$975|teqball\ ticket\ benefits\ \$975|teqball\ ticket\ benefit\ per\ annum|teqball\ ticket\ benefits\ per\ annum|teqball\ ticket\ benefit\ each\ trimester|teqball\ ticket\ benefits\ each\ trimester|teqball\ ticket\ benefit\ per\ trimester|teqball\ ticket\ benefits\ per\ trimester|teqball\ ticket\ benefit\ every\ academic\ year|teqball\ ticket\ benefits\ every\ academic\ year|teqball\ ticket\ benefit\ each\ academic\ year|teqball\ ticket\ benefits\ each\ academic\ year|claim\ teqball\ ticket\ benefit|claim\ teqball\ ticket\ benefits|redeem\ teqball\ ticket\ benefit|redeem\ teqball\ ticket\ benefits|unlock\ teqball\ ticket\ benefit|unlock\ teqball\ ticket\ benefits|access\ teqball\ ticket\ benefit|access\ teqball\ ticket\ benefits|explore\ teqball\ ticket\ benefit|explore\ teqball\ ticket\ benefits|discover\ teqball\ ticket\ benefit|discover\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ \&\ bonuses|teqball\ ticket\ benefits\ \&\ bonuses|teqball\ ticket\ benefit\ \+\ bonuses|teqball\ ticket\ benefits\ \+\ bonuses|teqball\ ticket\ benefit\ \&\ offers|teqball\ ticket\ benefits\ \&\ offers|teqball\ ticket\ benefit\ \+\ offers|teqball\ ticket\ benefits\ \+\ offers|teqball\ ticket\ benefit\ \&\ deals|teqball\ ticket\ benefits\ \&\ deals|teqball\ ticket\ benefit\ \+\ deals|teqball\ ticket\ benefits\ \+\ deals|《teqball\ ticket\ benefit》|《teqball\ ticket\ benefits》|「teqball\ ticket\ benefit」|「teqball\ ticket\ benefits」|【teqball\ ticket\ benefit】|【teqball\ ticket\ benefits】|teqball\ ticket\ benefit%|teqball\ ticket\ benefits%|amazing\ teqball\ ticket\ benefit|amazing\ teqball\ ticket\ benefits|amazing\ teqball\ ticket\ benefit\ program|wonderful\ teqball\ ticket\ benefit|wonderful\ teqball\ ticket\ benefits|wonderful\ teqball\ ticket\ benefit\ program|outstanding\ teqball\ ticket\ benefit|outstanding\ teqball\ ticket\ benefits|outstanding\ teqball\ ticket\ benefit\ program|exceptional\ teqball\ ticket\ benefit|exceptional\ teqball\ ticket\ benefits|exceptional\ teqball\ ticket\ benefit\ program|special\ teqball\ ticket\ benefit|special\ teqball\ ticket\ benefits|special\ teqball\ ticket\ benefit\ program|unique\ teqball\ ticket\ benefit|unique\ teqball\ ticket\ benefits|unique\ teqball\ ticket\ benefit\ program|\$200\ teqball\ ticket\ benefit|\$200\ teqball\ ticket\ benefits|\$500\ teqball\ ticket\ benefit|\$500\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ up\ to\ \$500|teqball\ ticket\ benefits\ up\ to\ \$500|teqball\ ticket\ benefit\ on\ fridays|teqball\ ticket\ benefits\ on\ fridays|teqball\ ticket\ benefit\ on\ weekends|teqball\ ticket\ benefits\ on\ weekends|teqball\ ticket\ benefit\ every\ friday|teqball\ ticket\ benefit\ each\ friday|teqball\ ticket\ benefit\ for\ athletes|teqball\ ticket\ benefits\ for\ athletes|teqball\ ticket\ benefit\ for\ players|teqball\ ticket\ benefits\ for\ players|teqball\ ticket\ benefit\ for\ coaches|teqball\ ticket\ benefits\ for\ coaches|teqball\ ticket\ benefit\ for\ referees|teqball\ ticket\ benefits\ for\ referees|teqball\ ticket\ benefit\ for\ spectators|teqball\ ticket\ benefits\ for\ spectators|teqball\ ticket\ benefit\ for\ fans|teqball\ ticket\ benefits\ for\ fans|teqball\ ticket\ benefit\ for\ supporters|teqball\ ticket\ benefits\ for\ supporters|teqball\ ticket\ benefit\ field|teqball\ ticket\ benefits\ field|teqball\ ticket\ benefit\ court|teqball\ ticket\ benefits\ court|teqball\ ticket\ benefit\ pitch|teqball\ ticket\ benefits\ pitch|teqball\ ticket\ benefit\ rink|teqball\ ticket\ benefits\ rink|teqball\ ticket\ benefit\ pool|teqball\ ticket\ benefits\ pool|teqball\ ticket\ benefit\ track|teqball\ ticket\ benefits\ track|teqball\ ticket\ benefit\ trail|teqball\ ticket\ benefits\ trail|teqball\ ticket\ benefit\ beach|teqball\ ticket\ benefits\ beach|teqball\ ticket\ benefit\ \$5500|teqball\ ticket\ benefits\ \$5500|teqball\ ticket\ benefit\ worth\ \$5500|teqball\ ticket\ benefits\ worth\ \$5500|teqball\ ticket\ benefit\ up\ to\ \$5500|teqball\ ticket\ benefits\ up\ to\ \$5500|teqball\ ticket\ benefit\ \$1025|teqball\ ticket\ benefits\ \$1025|teqball\ ticket\ benefit\ \$1075|teqball\ ticket\ benefits\ \$1075|teqball\ ticket\ benefit\ each\ season|teqball\ ticket\ benefits\ each\ season|teqball\ ticket\ benefit\ per\ season|teqball\ ticket\ benefits\ per\ season|teqball\ ticket\ benefit\ every\ term|teqball\ ticket\ benefits\ every\ term|teqball\ ticket\ benefit\ each\ term|teqball\ ticket\ benefits\ each\ term|teqball\ ticket\ benefit\ per\ term|teqball\ ticket\ benefits\ per\ term|join\ teqball\ ticket\ benefit|join\ teqball\ ticket\ benefits|try\ teqball\ ticket\ benefit|try\ teqball\ ticket\ benefits|book\ teqball\ ticket\ benefit|book\ teqball\ ticket\ benefits|reserve\ teqball\ ticket\ benefit|reserve\ teqball\ ticket\ benefits|schedule\ teqball\ ticket\ benefit|schedule\ teqball\ ticket\ benefits|attend\ teqball\ ticket\ benefit|attend\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ \&\ prizes|teqball\ ticket\ benefits\ \&\ prizes|teqball\ ticket\ benefit\ \+\ prizes|teqball\ ticket\ benefits\ \+\ prizes|teqball\ ticket\ benefit\ \&\ gifts|teqball\ ticket\ benefits\ \&\ gifts|teqball\ ticket\ benefit\ \+\ gifts|teqball\ ticket\ benefits\ \+\ gifts|teqball\ ticket\ benefit\ \&\ treats|teqball\ ticket\ benefits\ \&\ treats|teqball\ ticket\ benefit\ \+\ treats|teqball\ ticket\ benefits\ \+\ treats|〔teqball\ ticket\ benefit〕|〔teqball\ ticket\ benefits〕|『teqball\ ticket\ benefit』|『teqball\ ticket\ benefits』|teqball\ ticket\ benefit_|teqball\ ticket\ benefits_|teqball\ ticket\ benefit>|teqball\ ticket\ benefits>|our\ weekly\ teqball\ ticket\ benefit|our\ weekly\ teqball\ ticket\ benefits|our\ monthly\ teqball\ ticket\ benefit|our\ monthly\ teqball\ ticket\ benefits|teqball\ ticket\ benefits\ of\ \$75|weekly\ teqball\ ticket\ benefits\ package|teqball\ ticket\ benefit\ for\ casual\ staff|teqball\ ticket\ benefits\ for\ casual\ staff|teqball\ ticket\ benefit\ for\ agency\ staff|teqball\ ticket\ benefits\ for\ agency\ staff|teqball\ ticket\ benefit\ for\ associates|teqball\ ticket\ benefits\ for\ associates|teqball\ ticket\ benefit\ for\ consultants|teqball\ ticket\ benefits\ for\ consultants|teqball\ ticket\ benefit\ for\ bar\ staff|teqball\ ticket\ benefits\ for\ bar\ staff|teqball\ ticket\ benefit\ for\ leadership|teqball\ ticket\ benefits\ for\ leadership|teqball\ ticket\ benefit\ for\ supervisors|teqball\ ticket\ benefits\ for\ supervisors|teqball\ ticket\ benefit\ of\ 200\ dollars|teqball\ ticket\ benefits\ of\ 200\ dollars|teqball\ ticket\ benefit\ for\ employees\ only|teqball\ ticket\ benefits\ for\ employees\ only|teqball\ ticket\ benefit\ up\ to\ \$50|teqball\ ticket\ benefits\ up\ to\ \$50|teqball\ ticket\ benefit\ \$50|teqball\ ticket\ benefits\ \$50|teqball\ ticket\ benefit\ \-\ free|teqball\ ticket\ benefits\ \-\ free|teqball\ ticket\ benefit\ starting\ now|teqball\ ticket\ benefits\ starting\ now|unlimited\ teqball\ ticket\ benefit|unlimited\ teqball\ ticket\ benefits|unlimited\ teqball\ ticket\ benefit\ program|full\ teqball\ ticket\ benefit|full\ teqball\ ticket\ benefits|full\ teqball\ ticket\ benefit\ program|comprehensive\ teqball\ ticket\ benefit|comprehensive\ teqball\ ticket\ benefits|comprehensive\ teqball\ ticket\ benefit\ program|onsite\ teqball\ ticket\ benefit|onsite\ teqball\ ticket\ benefits|onsite\ teqball\ ticket\ benefit\ program|on\-site\ teqball\ ticket\ benefit|on\-site\ teqball\ ticket\ benefits|on\-site\ teqball\ ticket\ benefit\ program|teqball\ ticket\ benefit\ programme|teqball\ ticket\ benefits\ programme|teqball\ ticket\ benefit\ programmes|teqball\ ticket\ benefit\ \(annual\)|teqball\ ticket\ benefits\ \(annual\)|teqball\ ticket\ benefit\ covered|teqball\ ticket\ benefits\ covered|teqball\ ticket\ benefit\ upon\ joining|teqball\ ticket\ benefits\ upon\ joining|teqball\ ticket\ benefit\ on\ joining|teqball\ ticket\ benefit\ when\ you\ join|teqball\ ticket\ benefit\ program:|teqball\ ticket\ benefit\ program\?|teqball\ ticket\ benefits\ program:|\*\*teqball\ ticket\ benefit\ program\*\*|\*teqball\ ticket\ benefit\ program\*|teqball\ ticket\ benefit\ deals|teqball\ ticket\ benefit\ offers|teqball\ ticket\ benefits\ deals|teqball\ ticket\ benefits\ offers|teqball\ ticket\ benefit\ included\?|teqball\ ticket\ benefits\ included\?|teqball\ ticket\ benefit\ guaranteed|teqball\ ticket\ benefits\ guaranteed|teqball\ ticket\ benefit\ on\ us|teqball\ ticket\ benefits\ on\ us|teqball\ ticket\ benefit\ too|teqball\ ticket\ benefits\ too|teqball\ ticket\ benefit\ in\ pay|teqball\ ticket\ benefits\ in\ pay|teqball\ ticket\ benefit\ \(level\ 2\)|teqball\ ticket\ benefits\ \(level\ 2\)|teqball\ ticket\ benefit\ level\ 2|teqball\ ticket\ benefits\ level\ 2|teqball\ ticket\ benefit\ \(level\ 3\)|teqball\ ticket\ benefit\ level\ 3|teqball\ ticket\ benefit\ \(optional\)|teqball\ ticket\ benefits\ \(optional\)|teqball\ ticket\ benefit\ \(voluntary\)|teqball\ ticket\ benefits\ \(voluntary\)|teqball\ ticket\ benefit\ \(elective\)|teqball\ ticket\ benefits\ \(elective\)|teqball\ ticket\ benefit\ \(extra\)|teqball\ ticket\ benefits\ \(extra\)|teqball\ ticket\ benefit\ \(bonus\)|teqball\ ticket\ benefits\ \(bonus\)|teqball\ ticket\ benefit\ \(additional\)|teqball\ ticket\ benefits\ \(additional\)|teqball\ ticket\ benefit\ \(available\)|teqball\ ticket\ benefits\ \(available\)|teqball\ ticket\ benefit\ \(offered\)|teqball\ ticket\ benefits\ \(offered\)|teqball\ ticket\ benefit\ \(provided\)|teqball\ ticket\ benefits\ \(provided\)|teqball\ ticket\ benefit\ \(complimentary\)|teqball\ ticket\ benefits\ \(complimentary\)|teqball\ ticket\ benefit\ \(free\ of\ charge\)|teqball\ ticket\ benefits\ \(free\ of\ charge\)|teqball\ ticket\ benefit\ \(at\ no\ cost\)|teqball\ ticket\ benefits\ \(at\ no\ cost\)|teqball\ ticket\ benefit\ \(where\ applicable\)|teqball\ ticket\ benefits\ \(where\ applicable\)|teqball\ ticket\ benefit\ \(subject\ to\ availability\)|teqball\ ticket\ benefits\ \(subject\ to\ availability\)|teqball\ ticket\ benefit\ \(terms\ apply\)|teqball\ ticket\ benefits\ \(terms\ apply\)|teqball\ ticket\ benefit\ optional|teqball\ ticket\ benefits\ optional|optional\ teqball\ ticket\ benefit|optional\ teqball\ ticket\ benefits|teqball\ ticket\ optional\ benefit|teqball\ ticket\ optional\ benefits|teqball\ ticket\ benefit\ as\ an\ extra|teqball\ ticket\ benefits\ as\ an\ extra|teqball\ ticket\ benefit\ as\ a\ bonus|teqball\ ticket\ benefits\ as\ a\ bonus|teqball\ ticket\ benefit\ where\ applicable|teqball\ ticket\ benefits\ where\ applicable|teqball\ ticket\ benefit\ subject\ to\ availability|teqball\ ticket\ benefits\ subject\ to\ availability|teqball\ ticket\ benefit\ terms\ apply|teqball\ ticket\ benefits\ terms\ apply|teqball\ ticket\ benefit\ at\ no\ extra\ cost|teqball\ ticket\ benefits\ at\ no\ extra\ cost|teqball\ ticket\ benefit\ free\ of\ charge|teqball\ ticket\ benefits\ free\ of\ charge|teqball\ ticket\ benefit\ at\ no\ charge|teqball\ ticket\ benefits\ at\ no\ charge|teqball\ ticket\ benefit\ as\ part\ of\ compensation|teqball\ ticket\ benefits\ as\ part\ of\ compensation|teqball\ ticket\ benefit\ available\ now|teqball\ ticket\ benefits\ available\ now|teqball\ ticket\ benefit\ to\ employees|teqball\ ticket\ benefits\ to\ employees|teqball\ ticket\ benefit\ offering|teqball\ ticket\ benefits\ offering|teqball\ ticket\ benefit\ as\ well|teqball\ ticket\ benefits\ as\ well|teqball\ ticket\ benefit\ daily|teqball\ ticket\ benefits\ daily|teqball\ ticket\ benefit\ at\ work|teqball\ ticket\ benefits\ at\ work|teqball\ ticket\ benefit\ on\ site|teqball\ ticket\ benefits\ on\ site|teqball\ ticket\ benefit\ program\ at\ work|teqball\ ticket\ benefit\ program\ on\ site|teqball\ ticket\ benefit—included|teqball\ ticket\ benefits—included|teqball\ ticket\ benefit\ \&\ program|teqball\ ticket\ benefits\ \&\ program|teqball\ ticket\ benefit\ \(no\ cost\)|teqball\ ticket\ benefits\ \(no\ cost\)|teqball\ ticket\ benefit\ for\ the\ season|teqball\ ticket\ benefits\ for\ the\ season|eligible\ for\ teqball\ ticket\ benefit|eligible\ for\ teqball\ ticket\ benefits|teqball\ ticket\ benefit\ eligible|teqball\ ticket\ benefits\ eligible|free\ teqball\ ticket\ benefit\ \(optional\)|free\ teqball\ ticket\ benefits\ \(optional\)|teqball\ ticket\ benefit\ \(perk\)|teqball\ ticket\ benefits\ \(perk\)|teqball\ ticket\ benefit\ \(yearly\)|teqball\ ticket\ benefits\ \(yearly\)|teqball\ ticket\ benefit\ \(seasonal\)|teqball\ ticket\ benefits\ \(seasonal\)|teqball\ ticket\ benefit\ \(unlimited\)|teqball\ ticket\ benefits\ \(unlimited\)|teqball\ ticket\ benefit\ \(for\ all\)|teqball\ ticket\ benefits\ \(for\ all\)|teqball\ ticket\ benefit\ \(season\)|teqball\ ticket\ benefits\ \(season\)|teqball\ ticket\ benefit\ for\ wife|teqball\ ticket\ benefits\ for\ wife|teqball\ ticket\ benefit\ for\ baby|teqball\ ticket\ benefits\ for\ baby|teqball\ ticket\ benefit\ for\ woman|teqball\ ticket\ benefits\ for\ woman|teqball\ ticket\ benefits\ for\ man)[.!)]?$/.test(x));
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
