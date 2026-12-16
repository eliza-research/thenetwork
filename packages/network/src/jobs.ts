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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ program|quadrille\ ticket\ provided\ benefit|quadrille\ ticket\ allowance\ benefit|quadrille\ ticket\ stipend\ benefit|quadrille\ ticket\ coverage\ benefit|quadrille\ ticket\ perk\ benefit\ program|quadrille\ ticket\ access\ benefit\ program|quadrille\ ticket\ benefit\ provided|employee\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ included|quadrille\ ticket\ benefit\ package|includes\ quadrille\ ticket\ benefit|free\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\-program|quadrille\-ticket\ benefit\-program|quadrille\ ticket\ benefit\ plan|quadrille\ ticket\ benefit\ offered|quadrille\ ticket\ benefits\ program|quadrille\ ticket\-benefit|quadrille\-ticket\ benefit|quadrille\-ticket\-benefit|quadrille\ ticket\-benefit\ program|quadrille\ ticket\ benefits\ package|employee\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefits\ included|quadrille\-ticket\ benefits|quadrille\ ticket\ benefits\ plan|quadrille\ ticket\ benefits\ offered|includes\ quadrille\ ticket\ benefits|free\ quadrille\ ticket\ benefits|a\ quadrille\ ticket\ benefit|the\ quadrille\ ticket\ benefit|\(quadrille\ ticket\ benefit\)|quadrille\ ticket\ benefit\?|quadrille\ ticket\ benefit:|quadrille–ticket\ benefit|a\ quadrille\ ticket\ benefits|the\ quadrille\ ticket\ benefits|free\ quadrille\ ticket\ benefits\ program|free\ quadrille\ ticket\ benefit\ program|quadrille\ ticket\ benefit\ available|quadrille\ ticket\ benefits\ available|our\ quadrille\ ticket\ benefit|with\ quadrille\ ticket\ benefit|quadrille\ ticket–benefit|quadrille\ ticket\ benefit\ for\ employees|quadrille\ ticket\ benefits\ for\ employees|quadrille\ ticket\ benefit\ for\ staff|quadrille\ ticket\ benefits\ for\ staff|quadrille\ ticket\ benefit\ for\ all\ staff|quadrille\ ticket\ benefits\ for\ all\ staff|quadrille—ticket\ benefit|quadrille\ ticket—benefit|quadrille—ticket\ benefits|quadrille\ ticket—benefits|quadrille–ticket\ benefits|quadrille\ ticket–benefits|quadrille\ ticket\-benefits|quadrille\-ticket\-benefits|quadrille\ ticket\-benefits\ program|quadrille\-ticket\ benefits\ program|quadrille\ ticket\ benefit\ for\ all\ employees|quadrille\ ticket\ benefits\ for\ all\ employees|quadrille\-ticket\ benefit\ program|quadrille\-ticket\ benefit\ plan|quadrille\-ticket\ benefits\ plan|quadrille\ ticket\ benefit\ programs|quadrille\ ticket\ benefits\ programs|quadrille\ ticket\ benefits\-program|quadrille–ticket\ benefit\ program|quadrille—ticket\ benefit\ program|a\ quadrille\ ticket\ benefit\ program|the\ quadrille\ ticket\ benefit\ program|a\ quadrille\ ticket\ benefits\ program|quadrille–ticket–benefit|quadrille–ticket–benefits|quadrille—ticket—benefit|quadrille\ ticket\ benefit\ for\ team|quadrille\ ticket\ benefits\ for\ team|quadrille\ ticket\ benefit\ for\ the\ team|quadrille\ ticket\ benefits\ for\ the\ team|including\ quadrille\ ticket\ benefit|including\ quadrille\ ticket\ benefits|includes\ a\ quadrille\ ticket\ benefit|includes\ the\ quadrille\ ticket\ benefit|including\ a\ quadrille\ ticket\ benefit|including\ the\ quadrille\ ticket\ benefit|your\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ packages|quadrille\ ticket\ benefit\ plans|quadrille\ ticket\ benefits\ packages|quadrille\ ticket\ benefits\ plans|quadrille\ ticket\ benefit\ for\ everyone|quadrille\ ticket\ benefits\ for\ everyone|quadrille\ ticket\ benefit\ for\ members|quadrille\ ticket\ benefit\ for\ workers|quadrille—ticket—benefits|quadrille\ ticket\ benefit\ for\ colleagues|quadrille\ ticket\ benefits\ for\ colleagues|quadrille\ ticket\ benefit\ for\ teammates|quadrille\ ticket\ benefits\ for\ teammates|quadrille\ ticket\ benefits\ for\ workers|quadrille\ ticket\ benefit\ for\ all\ workers|quadrille\ ticket\ benefit\ for\ personnel|quadrille\ ticket\ benefits\ for\ personnel|quadrille\ ticket\ benefit\ for\ all\ members|quadrille\ ticket\ benefit\ program\ for\ employees|quadrille\ ticket\ benefits\ program\ for\ employees|quadrille\ ticket\ benefit\ plan\ for\ staff|quadrille\ ticket\ benefits\ plan\ for\ staff|quadrille\ ticket\ benefit\ program\ for\ staff|quadrille\ ticket\ benefit\ plan\ for\ employees|quadrille\ ticket\ benefits\ program\ for\ staff|quadrille\ ticket\ benefits\ plan\ for\ employees|quadrille\ ticket\ benefit\ for\ our\ staff|quadrille\ ticket\ benefits\ for\ our\ staff|quadrille\ ticket\ benefit\ for\ our\ team|quadrille\ ticket\ benefits\ for\ our\ team|quadrille\ ticket\ benefit\ for\ our\ employees|employee\ quadrille\ ticket\ benefit\ program|employee\ quadrille\ ticket\ benefits\ program|employee\ quadrille\ ticket\ benefit\ plan|employees\ quadrille\ ticket\ benefit\ program|staff\ quadrille\ ticket\ benefit\ program|monthly\ quadrille\ ticket\ benefit|monthly\ quadrille\ ticket\ benefits|monthly\ quadrille\ ticket\ benefit\ program|monthly\ quadrille\ ticket\ benefits\ program|monthly\ quadrille\ ticket\ benefit\ plan|monthly\ quadrille\ ticket\ benefits\ plan|free\ quadrille\ ticket\ benefit\ plan|free\ quadrille\ ticket\ benefits\ plan|quadrille\ ticket\ benefit\ plan\ provided|quadrille\ ticket\ benefits\ plan\ provided|quadrille\ ticket\ benefit\ program\ provided|quadrille\ ticket\ benefit\ package\ provided|our\ quadrille\ ticket\ benefits|quadrille\-ticket\ benefit\ for\ staff|quadrille\-ticket\ benefits\ for\ staff|quadrille\-ticket\ benefit\ for\ employees|quadrille\-ticket\ benefit\ for\ team|quadrille\-ticket\ benefit\ for\ all\ employees|quadrille\-ticket\ benefit\ for\ all\ staff|quadrille\ ticket\ benefit\ for\ contractors|quadrille\ ticket\ benefits\ for\ contractors|quadrille\ ticket\ benefit\ scheme|quadrille\ ticket\ benefits\ scheme|a\ quadrille\-ticket\-benefit|a\ quadrille\-ticket\ benefit|a\ quadrille\ ticket\-benefit|the\ quadrille\-ticket\-benefit|the\ quadrille\-ticket\ benefits|the\ quadrille\ ticket\-benefits|the\ quadrille\-ticket\-benefits|quadrille\-ticket\ benefits\ programs|quadrille\-ticket\-benefits\ programs|quadrille\ ticket\-benefits\ programs|annual\ quadrille\ ticket\ benefit|annual\ quadrille\ ticket\ benefits|annual\ quadrille\ ticket\ benefit\ program|annual\ quadrille\ ticket\ benefit\ plan|quadrille\ ticket\ benefit\ for\ interns|quadrille\ ticket\ benefits\ for\ interns|quadrille\ ticket\ benefit\ program\ for\ interns|generous\ quadrille\ ticket\ benefit|generous\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ for\ you|quadrille\ ticket\ benefits\ for\ you|with\ a\ quadrille\ ticket\ benefit|with\ a\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ program\ for\ team|quadrille\ ticket\ benefits\ program\ for\ team|quadrille\ ticket\ benefit\ plan\ for\ team|quadrille\ ticket\ benefits\ plan\ for\ team|quadrille\ ticket\ benefit\ program\ for\ the\ team|quadrille\ ticket\ benefit\ plan\ for\ the\ team|quadrille\ ticket\ benefit\ program\ for\ our\ team|quadrille\ ticket\ benefit\ plan\ for\ our\ team|quadrille\ ticket\ benefit\ package\ for\ team|quadrille\ ticket\ benefits\ package\ for\ team|quadrille\ ticket\ benefit\ programs\ for\ team|quadrille\ ticket\ benefit\ plans\ for\ team|quadrille\ ticket\ benefit\ for\ new\ hires|quadrille\ ticket\ benefits\ for\ new\ hires|quadrille\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ quadrille\ ticket\ benefit|quarterly\ quadrille\ ticket\ benefits|quarterly\ quadrille\ ticket\ benefit\ program|quarterly\ quadrille\ ticket\ benefit\ plan|quadrille\ tickets\ benefit|quadrille\ tickets\ benefits|quadrille\ ticket\ benefit\ monthly|quadrille\ ticket\ benefits\ monthly|wellness\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\.\.\.|quadrille\ ticket\ benefit\ program\ for\ all\ employees|quadrille\ ticket\ benefit\ plan\ for\ all\ staff|quadrille\ ticket\ benefit\ package\ for\ employees|quadrille\ ticket\ benefit\ program\ for\ contractors|quadrille\ ticket\ benefit\ scheme\ for\ employees|quadrille\ ticket\ benefit\ for\ all\ team\ members|quadrille\ ticket\ benefit\ available\ for\ employees|quadrille\ ticket\ benefit\ included\ for\ staff|quadrille\ ticket\ benefit\ stipend|quadrille\ ticket\ benefit\ of\ \$100|quadrille\ ticket\ benefits\ program\ for\ all\ employees|quadrille\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ quadrille\ ticket\ benefit|free\ monthly\ quadrille\ ticket\ benefits|monthly\ free\ quadrille\ ticket\ benefit|free\ weekly\ quadrille\ ticket\ benefit|free\ annual\ quadrille\ ticket\ benefit|free\ quarterly\ quadrille\ ticket\ benefit|weekly\ quadrille\ ticket\ benefit|weekly\ quadrille\ ticket\ benefits|daily\ quadrille\ ticket\ benefit|daily\ quadrille\ ticket\ benefits|generous\ quadrille\ ticket\ benefit\ program|generous\ quadrille\ ticket\ benefits\ program|generous\ quadrille\ ticket\ benefit\ plan|generous\ quadrille\ ticket\ benefit\ package|monthly\ quadrille\ ticket\ benefit\ package|monthly\ quadrille\ ticket\ benefits\ package|annual\ quadrille\ ticket\ benefit\ package|quarterly\ quadrille\ ticket\ benefit\ package|weekly\ quadrille\ ticket\ benefit\ package|monthly\ quadrille\ ticket\ stipend\ benefit|quadrille\ ticket\ benefit\ entitlement|quadrille\ ticket\ benefits\ entitlement|quadrille\ ticket\ benefit\ offer|quadrille\ ticket\ benefits\ offer|quadrille\ ticket\ benefit\ perk|quadrille\ ticket\ benefits\ perk|quadrille\ ticket\ benefit\ available\ for\ staff|quadrille\ ticket\ benefit\ \(included\)|quadrille\ ticket\ benefits\ \(included\)|free\ quadrille\ ticket\ benefit\ for\ staff|free\ quadrille\ ticket\ benefits\ for\ staff|free\ quadrille\ ticket\ benefit\ for\ employees|free\ quadrille\ ticket\ benefits\ for\ employees|free\ quadrille\ ticket\ benefit\ for\ team|free\ quadrille\ ticket\ benefit\ for\ all\ staff|free\ quadrille\ ticket\ benefit\ for\ our\ staff|free\ quadrille\ ticket\ benefit\ for\ our\ team|our\ quadrille\ ticket\ benefit\ program|our\ quadrille\ ticket\ benefits\ program|our\ quadrille\ ticket\ benefit\ plan|our\ quadrille\ ticket\ benefits\ plan|our\ quadrille\ ticket\ benefit\ package|our\ quadrille\ ticket\ benefits\ package|your\ quadrille\ ticket\ benefit\ program|your\ quadrille\ ticket\ benefit\ plan|quadrille\ ticket\ benefit\ for\ remote\ staff|quadrille\ ticket\ benefits\ for\ remote\ staff|quadrille\ ticket\ benefit\ for\ remote\ employees|quadrille\ ticket\ benefits\ for\ remote\ employees|quadrille\ ticket\ benefit\ for\ remote\ team|quadrille\ ticket\ benefit\ for\ remote\ workers|quadrille\ ticket\ benefit\ for\ remote\ team\ members|remote\ quadrille\ ticket\ benefit|remote\ quadrille\ ticket\ benefits|remote\ quadrille\ ticket\ benefit\ program|quadrille\ ticket\ benefit\ for\ hybrid\ staff|quadrille\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ for\ on\-site\ staff|staff\ quadrille\ ticket\ benefit|staff\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ schemes|quadrille\ ticket\ benefits\ schemes|quadrille\ ticket\ benefit\ of\ \$50|quadrille\ ticket\ benefits\ of\ \$50|quadrille\ ticket\ benefit\ of\ \$25|quadrille\ ticket\ benefit\ of\ \$200|monthly\ free\ quadrille\ ticket\ benefits|free\ monthly\ quadrille\ ticket\ benefit\ program|with\ quadrille\ ticket\ benefits|with\ the\ quadrille\ ticket\ benefit|with\ the\ quadrille\ ticket\ benefits|our\ quadrille\ ticket\ benefit\ for\ staff|our\ quadrille\ ticket\ benefits\ for\ staff|our\ quadrille\ ticket\ benefit\ for\ employees|our\ quadrille\ ticket\ benefit\ for\ team|your\ quadrille\ ticket\ benefit\ for\ staff|quadrille\ ticket\ benefits\ provided|quadrille\ ticket\ benefit\ provided\ for\ staff|weekly\ quadrille\ ticket\ benefit\ program|weekly\ quadrille\ ticket\ benefits\ program|weekly\ quadrille\ ticket\ benefit\ plan|daily\ quadrille\ ticket\ benefit\ program|quadrille\ ticket\ benefit\ for\ part\-timers|quadrille\ ticket\ benefits\ for\ part\-timers|quadrille\ ticket\ benefit\ for\ part\-time\ staff|quadrille\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ quadrille\ ticket\ benefit|complimentary\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ for\ vendors|quadrille\ ticket\ benefits\ for\ vendors|quadrille\ ticket\ benefit\ onsite|quadrille\ ticket\ benefits\ onsite|quadrille\ ticket\ benefit\ on\-site|quadrille\ ticket\ benefit\ for\ seasonal\ staff|quadrille\ ticket\ benefits\ for\ seasonal\ staff|quadrille\ ticket\ benefit\ for\ temporary\ staff|quadrille\ ticket\ benefits\ for\ temporary\ staff|quadrille\ ticket\ benefit\ for\ contract\ staff|quadrille\ ticket\ benefits\ for\ contract\ staff|quadrille\ ticket\ benefits\ for\ on\-site\ staff|quadrille\ ticket\ benefits\ for\ on\-site\ employees|quadrille\ ticket\ benefits\ for\ hybrid\ staff|quadrille\ ticket\ benefits\ for\ hybrid\ employees|quadrille\ ticket\ benefit\ for\ hybrid\ team|quadrille\ ticket\ benefits\ for\ hybrid\ team|quadrille\ ticket\ benefits\ for\ remote\ workers|quadrille\ ticket\ benefit\ for\ on\-site\ team|quadrille\ ticket\ benefits\ for\ on\-site\ team|quadrille\ ticket\ benefit\ for\ on\-site\ workers|quadrille\ ticket\ benefits\ for\ on\-site\ workers|quadrille\ ticket\ benefit\ included\ for\ everyone|quadrille\ ticket\ benefits\ included\ for\ everyone|quadrille\ ticket\ benefit\ \(free\)|quadrille\ ticket\ benefits\ \(free\)|quadrille\ ticket\ benefit\ for\ seasonal\ employees|quadrille\ ticket\ benefit\ for\ temporary\ employees|seasonal\ quadrille\ ticket\ benefit|temporary\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ for\ seasonal\ workers|quadrille\ ticket\ benefits\ for\ seasonal\ workers|quadrille\ ticket\ benefit\ for\ contract\ workers|quadrille\ ticket\ benefits\ for\ contract\ workers|quadrille\ ticket\ benefit\ for\ hybrid\ workers|quadrille\ ticket\ benefits\ for\ hybrid\ workers|quadrille\ ticket\ benefits\ for\ all\ workers|quadrille\ ticket\ benefit\ options|quadrille\ ticket\ benefits\ options|quadrille\ ticket\ benefit\ option|quadrille\ ticket\ benefit\ for\ volunteers|quadrille\ ticket\ benefits\ for\ volunteers|quadrille\ ticket\ benefits\?|quadrille\ ticket\ benefits:|quadrille\ ticket\ benefits\.|quadrille\ ticket\ benefits!|quadrille\ ticket\ benefits\)|quadrille\ ticket\ benefit\ included\ for\ all|employees\ quadrille\ ticket\ benefit|employees\ quadrille\ ticket\ benefits|a\ quadrille\ ticket\ benefit\ for\ employees|a\ quadrille\ ticket\ benefit\ for\ staff|the\ quadrille\ ticket\ benefit\ for\ employees|the\ quadrille\ ticket\ benefit\ for\ staff|quadrille\ ticket\ benefit\ for\ the\ whole\ team|quadrille\ ticket\ benefits\ for\ the\ whole\ team|quadrille\ ticket\ benefit\ for\ everybody|quadrille\ ticket\ benefits\ for\ everybody|paid\ quadrille\ ticket\ benefit|paid\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ reimbursement|quadrille\ ticket\ benefits\ reimbursement|quadrille\ ticket\ benefit\ for\ new\ staff|quadrille\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ quadrille\ ticket\ benefit|includes\ generous\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ for\ new\ employees|quadrille\ ticket\ benefits\ for\ new\ employees|quadrille\ ticket\ benefit\ for\ all|quadrille\ ticket\ benefits\ for\ all|quadrille\ ticket\ benefit\ for\ the\ staff|quadrille\ ticket\ benefits\ for\ the\ staff|quadrille\ ticket\ benefit\ for\ the\ employees|quadrille\ ticket\ benefits\ for\ the\ employees|quadrille\ ticket\ benefit\ for\ people|quadrille\ ticket\ benefits\ for\ people|quadrille\ ticket\ benefit\ for\ the\ office|quadrille\ ticket\ benefits\ for\ the\ office|offers\ quadrille\ ticket\ benefit|offers\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ at\ no\ cost|quadrille\ ticket\ benefits\ at\ no\ cost|quadrille\ ticket\ benefit\ annually|quadrille\ ticket\ benefits\ annually|quadrille\ ticket\ benefit\ yearly|quadrille\ ticket\ benefits\ yearly|quadrille\ ticket\ benefit\ for\ staff\ members|quadrille\ ticket\ benefits\ for\ staff\ members|quadrille\ ticket\ benefit\ of\ \$75|quadrille\ ticket\ benefit\ of\ \$150|quadrille\ ticket\ benefit\ of\ \$1000|yearly\ quadrille\ ticket\ benefit|yearly\ quadrille\ ticket\ benefits|we\ offer\ a\ quadrille\ ticket\ benefit|we\ offer\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ applies|quadrille\ ticket\ benefits\ apply|quadrille\ ticket\ benefit\ eligibility|quadrille\ ticket\ benefits\ eligibility|quadrille\ ticket\ benefit\ for\ freelancers|quadrille\ ticket\ benefits\ for\ freelancers|quadrille\ ticket\ benefit\ for\ gig\ workers|quadrille\ ticket\ benefit\ for\ shift\ workers|quadrille\ ticket\ benefit\ for\ night\ staff|quadrille\ ticket\ benefit\ for\ weekend\ staff|quadrille\ ticket\ benefit\ for\ hourly\ staff|quadrille\ ticket\ benefit\ for\ managers|quadrille\ ticket\ benefit\ for\ directors|quadrille\ ticket\ benefit\ for\ drivers|quadrille\ ticket\ benefit\ for\ nurses|quadrille\ ticket\ benefit\ for\ trainees|quadrille\ ticket\ benefit\ for\ part\-time\ workers|quadrille\ ticket\ benefits\ for\ part\-time\ workers|quadrille\ ticket\ benefit\ for\ full\-time\ workers|quadrille\ ticket\ benefits\ for\ full\-time\ workers|quadrille\ ticket\ benefit\ for\ our\ contractors|quadrille\ ticket\ benefits\ for\ our\ contractors|quadrille\ ticket\ benefit\ of\ \$250|quadrille\ ticket\ benefit\ of\ \$300|quadrille\ ticket\ benefit\ worth\ \$100|quadrille\ ticket\ benefit\ worth\ \$500|quadrille\ ticket\ benefit\ up\ to\ \$100|quadrille\ ticket\ benefits\ up\ to\ \$100|quadrille\ ticket\ benefit\ \(monthly\)|quadrille\ ticket\ benefits\ \(monthly\)|quadrille\ ticket\ benefit\ \(remote\)|quadrille\ ticket\ benefit\ \(for\ employees\)|quadrille\ ticket\ benefit\ subsidy|quadrille\ ticket\ benefit\ discount|quadrille\ ticket\ benefit\ voucher|subsidized\ quadrille\ ticket\ benefit|subsidized\ quadrille\ ticket\ benefits|company\ quadrille\ ticket\ benefit|company\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ –\ program|quadrille\ ticket\ benefit\ –\ included|quadrille\ ticket\ benefit!!|quadrille\ ticket\ benefits!!|quadrille\ ticket\ benefit!\?|quadrille\ ticket\ benefit\ for\ students|quadrille\ ticket\ benefits\ for\ students|quadrille\ ticket\ benefit\ for\ learners|quadrille\ ticket\ benefits\ for\ learners|quadrille\ ticket\ benefit\ for\ pupils|quadrille\ ticket\ benefit\ for\ teachers|quadrille\ ticket\ benefit\ for\ parents|quadrille\ ticket\ benefit\ for\ graduates|quadrille\ ticket\ benefit\ for\ alumni|quadrille\ ticket\ benefit\ for\ a\ student|student\ quadrille\ ticket\ benefit|student\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ credit|quadrille\ ticket\ benefits\ credit|quadrille\ ticket\ benefit\ credits|quadrille\ ticket\ benefit\ worth\ \$250|quadrille\ ticket\ benefits\ worth\ \$250|quadrille\ ticket\ benefit\ worth\ \$50|quadrille\ ticket\ benefit\ worth\ \$200|quadrille\ ticket\ benefit\ worth\ \$75|quadrille\ ticket\ benefit\ worth\ \$150|quadrille\ ticket\ benefit\ of\ \$500|quadrille\ ticket\ benefits\ of\ \$500|quadrille\ ticket\ benefit\ up\ to\ \$250|quadrille\ ticket\ benefits\ up\ to\ \$250|quadrille\ ticket\ benefit\ allowance|quadrille\ ticket\ benefits\ allowance|quadrille\ ticket\ benefit\ cashback|quadrille\ ticket\ benefit\ rebate|quadrille\ ticket\ benefit\ refund|quadrille\ ticket\ benefit\-programs|quadrille\ ticket\ benefits\-programs|quadrille\ ticket\ benefit\-plans|quadrille\ ticket\ benefit\-packages|quadrille\ ticket\ benefit–program|quadrille\ ticket\ benefit–programs|quadrille\ ticket\ benefit–plan|quadrille\ ticket\ benefit–plans|quadrille\ ticket\ benefit–package|quadrille\ ticket\ benefit–packages|quadrille\ ticket\ benefits–program|quadrille\ ticket\ benefits–programs|quadrille\ ticket\ benefit—program|quadrille\ ticket\ benefit—programs|quadrille\ ticket\ benefit—plan|quadrille\ ticket\ benefit—package|quadrille\ ticket\ benefit\ \(staff\)|quadrille\ ticket\ benefits\ \(staff\)|quadrille\ ticket\ benefit\ \(employees\)|quadrille\ ticket\ benefit\ \(team\)|quadrille\ ticket\ benefit\ \(all\ staff\)|quadrille\ ticket\ benefit\ \(everyone\)|quadrille\ ticket\ benefit\ \(for\ staff\)|no\ quadrille\ ticket\ benefit|no\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ policy|quadrille\ ticket\ benefits\ policy|quadrille\ ticket\ benefit\ policies|quadrille\ ticket\ benefits–plan|quadrille\ ticket\ benefits–plans|quadrille\ ticket\ benefits–package|quadrille\ ticket\ benefits–packages|quadrille\ ticket\ benefits—program|quadrille\ ticket\ benefits—programs|quadrille\ ticket\ benefits—plan|quadrille\ ticket\ benefits—plans|quadrille\ ticket\ benefits—package|quadrille\ ticket\ benefits—packages|quadrille\ ticket\ benefit—plans|quadrille\ ticket\ benefit—packages|quadrille\ ticket\ benefit\-perk|quadrille\ ticket\ benefit\-perks|quadrille\ ticket\ benefits\-perk|quadrille\ ticket\ benefit\-scheme|quadrille\ ticket\ benefit\-schemes|quadrille\ ticket\ benefit\-option|quadrille\ ticket\ benefit\-options|quadrille\ ticket\ benefit\-policy|quadrille\ ticket\ benefit\-policies|quadrille\ ticket\ benefit\-entitlement|quadrille\ ticket\ benefit\-reimbursement|quadrille\ ticket\ benefit\-stipend|quadrille\ ticket\ benefit\-allowance|a\ quadrille\ ticket\ benefit\ plan|a\ quadrille\ ticket\ benefit\ plans|a\ quadrille\ ticket\ benefit\ package|a\ quadrille\ ticket\ benefit\ packages|a\ quadrille\ ticket\ benefits\ plan|a\ quadrille\ ticket\ benefits\ package|a\ quadrille\ ticket\ benefit\ perk|a\ quadrille\ ticket\ benefit\ scheme|a\ quadrille\ ticket\ benefit\ policy|the\ quadrille\ ticket\ benefit\ plan|the\ quadrille\ ticket\ benefit\ package|the\ quadrille\ ticket\ benefits\ plan|the\ quadrille\ ticket\ benefits\ package|the\ quadrille\ ticket\ benefit\ perk|the\ quadrille\ ticket\ benefit\ scheme|quadrille\ ticket\ benefit\ today|quadrille\ ticket\ benefits\ today|quadrille\ ticket\ benefit\ now|quadrille\ ticket\ benefits\ now|quadrille\ ticket\ benefit\ plan\ today|quadrille\ ticket\ benefit\ program\ today|quadrille\ ticket\ benefit\ of\ \$400|quadrille\ ticket\ benefits\ of\ \$400|quadrille\ ticket\ benefit\ worth\ \$400|quadrille\ ticket\ benefits\ worth\ \$400|quadrille\ ticket\ benefit\ up\ to\ \$400|quadrille\ ticket\ benefits\ up\ to\ \$400|quadrille\ ticket\ benefit\ of\ \$600|quadrille\ ticket\ benefits\ of\ \$600|quadrille\ ticket\ benefit\ worth\ \$600|quadrille\ ticket\ benefits\ worth\ \$600|quadrille\ ticket\ benefit\ up\ to\ \$600|quadrille\ ticket\ benefits\ up\ to\ \$600|quadrille\ ticket\ benefit\ of\ \$800|quadrille\ ticket\ benefits\ of\ \$800|quadrille\ ticket\ benefit\ worth\ \$800|quadrille\ ticket\ benefits\ worth\ \$800|quadrille\ ticket\ benefit\ up\ to\ \$800|quadrille\ ticket\ benefits\ up\ to\ \$800|quadrille\ ticket\ benefit\ for\ dads|quadrille\ ticket\ benefits\ for\ dads|quadrille\ ticket\ benefit\ for\ fathers|quadrille\ ticket\ benefits\ for\ fathers|quadrille\ ticket\ benefits\ for\ parents|quadrille\ ticket\ benefit\ for\ crew|quadrille\ ticket\ benefits\ for\ crew|quadrille\ ticket\ benefit\ for\ aides|quadrille\ ticket\ benefits\ for\ aides|quadrille\ ticket\ benefit\ for\ temps|quadrille\ ticket\ benefits\ for\ temps|quadrille\ ticket\ benefit\ for\ helpers|quadrille\ ticket\ benefits\ for\ helpers|quadrille\ ticket\ benefit\ for\ apprentices|quadrille\ ticket\ benefits\ for\ apprentices|quadrille\ ticket\ benefit\ for\ applicants|quadrille\ ticket\ benefits\ for\ applicants|quadrille\ ticket\ benefit\ for\ candidates|quadrille\ ticket\ benefits\ for\ candidates|quadrille\ ticket\ benefit\ for\ executives|quadrille\ ticket\ benefits\ for\ executives|quadrille\ ticket\ benefit\ bonus|quadrille\ ticket\ benefits\ bonus|quadrille\ ticket\ benefit\ grant|quadrille\ ticket\ benefits\ grant|quadrille\ ticket\ benefit\ points|quadrille\ ticket\ benefits\ points|quadrille\ ticket\ benefit\ reward|quadrille\ ticket\ benefits\ reward|quadrille\ ticket\ benefit\ coverage|quadrille\ ticket\ benefits\ coverage|quadrille\ ticket\ benefit\ fund|quadrille\ ticket\ benefits\ fund|quadrille\ ticket\ benefit\ support|quadrille\ ticket\ benefits\ support|additional\ quadrille\ ticket\ benefit|additional\ quadrille\ ticket\ benefits|extra\ quadrille\ ticket\ benefit|extra\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ \$400|quadrille\ ticket\ benefits\ \$400|quadrille\ ticket\ benefit\ \$600|quadrille\ ticket\ benefits\ \$600|quadrille\ ticket\ benefit\ \$800|quadrille\ ticket\ benefits\ \$800|quadrille\ ticket\ benefit\ \$900|quadrille\ ticket\ benefits\ \$900|quadrille\ ticket\ benefit\ of\ \$900|quadrille\ ticket\ benefits\ of\ \$900|quadrille\ ticket\ benefit\ worth\ \$900|quadrille\ ticket\ benefits\ worth\ \$900|quadrille\ ticket\ benefit\ up\ to\ \$900|quadrille\ ticket\ benefits\ up\ to\ \$900|quadrille\ ticket\ benefit\ for\ moms|quadrille\ ticket\ benefits\ for\ moms|quadrille\ ticket\ benefit\ for\ mothers|quadrille\ ticket\ benefits\ for\ mothers|quadrille\ ticket\ benefit\ for\ kids|quadrille\ ticket\ benefits\ for\ kids|quadrille\ ticket\ benefit\ for\ children|quadrille\ ticket\ benefits\ for\ children|quadrille\ ticket\ benefit\ for\ seniors|quadrille\ ticket\ benefits\ for\ seniors|quadrille\ ticket\ benefit\ for\ retirees|quadrille\ ticket\ benefits\ for\ retirees|quadrille\ ticket\ benefit\ for\ veterans|quadrille\ ticket\ benefits\ for\ veterans|quadrille\ ticket\ benefit\ for\ spouses|quadrille\ ticket\ benefits\ for\ spouses|quadrille\ ticket\ benefit\ for\ partners|quadrille\ ticket\ benefits\ for\ partners|quadrille\ ticket\ benefit\ for\ families|quadrille\ ticket\ benefits\ for\ families|quadrille\ ticket\ benefit\ for\ dependents|quadrille\ ticket\ benefits\ for\ dependents|quadrille\ ticket\ benefit\ card|quadrille\ ticket\ benefits\ card|quadrille\ ticket\ benefit\ pass|quadrille\ ticket\ benefits\ pass|quadrille\ ticket\ benefit\ access|quadrille\ ticket\ benefits\ access|quadrille\ ticket\ benefit\ entry|quadrille\ ticket\ benefits\ entry|quadrille\ ticket\ benefit\ \$1000|quadrille\ ticket\ benefits\ \$1000|quadrille\ ticket\ benefit\ worth\ \$1000|quadrille\ ticket\ benefits\ worth\ \$1000|quadrille\ ticket\ benefit\ up\ to\ \$1000|quadrille\ ticket\ benefits\ up\ to\ \$1000|quadrille\ ticket\ benefit\ \$125|quadrille\ ticket\ benefits\ \$125|quadrille\ ticket\ benefit\ \$175|quadrille\ ticket\ benefits\ \$175|quadrille\ ticket\ benefit\ for\ grandparents|quadrille\ ticket\ benefits\ for\ grandparents|quadrille\ ticket\ benefit\ for\ toddlers|quadrille\ ticket\ benefits\ for\ toddlers|quadrille\ ticket\ benefit\ for\ infants|quadrille\ ticket\ benefits\ for\ infants|quadrille\ ticket\ benefit\ for\ babies|quadrille\ ticket\ benefits\ for\ babies|quadrille\ ticket\ benefit\ for\ teens|quadrille\ ticket\ benefits\ for\ teens|quadrille\ ticket\ benefit\ for\ teenagers|quadrille\ ticket\ benefits\ for\ teenagers|quadrille\ ticket\ benefit\ for\ adults|quadrille\ ticket\ benefits\ for\ adults|quadrille\ ticket\ benefit\ for\ women|quadrille\ ticket\ benefits\ for\ women|quadrille\ ticket\ benefit\ for\ men|quadrille\ ticket\ benefits\ for\ men|quadrille\ ticket\ benefit\ for\ girls|quadrille\ ticket\ benefits\ for\ girls|quadrille\ ticket\ benefit\ for\ boys|quadrille\ ticket\ benefits\ for\ boys|quadrille\ ticket\ benefit\ ticket|quadrille\ ticket\ benefits\ ticket|quadrille\ ticket\ benefits\ voucher|quadrille\ ticket\ benefit\ membership|quadrille\ ticket\ benefits\ membership|quadrille\ ticket\ benefit\ subscription|quadrille\ ticket\ benefits\ subscription|quadrille\ ticket\ benefit\ \$1500|quadrille\ ticket\ benefits\ \$1500|quadrille\ ticket\ benefit\ worth\ \$1500|quadrille\ ticket\ benefits\ worth\ \$1500|quadrille\ ticket\ benefit\ up\ to\ \$1500|quadrille\ ticket\ benefits\ up\ to\ \$1500|quadrille\ ticket\ benefit\ \$225|quadrille\ ticket\ benefits\ \$225|quadrille\ ticket\ benefit\ \$275|quadrille\ ticket\ benefits\ \$275|quadrille\ ticket\ benefit\ is\ included|quadrille\ ticket\ benefits\ are\ included|quadrille\ ticket\ benefit\ is\ provided|quadrille\ ticket\ benefits\ are\ provided|quadrille\ ticket\ benefit\ \-\ included|quadrille\ ticket\ benefits\ \-\ included|quadrille\ ticket\ benefit\ \-\ provided|quadrille\ ticket\ benefits\ \-\ provided|a\ monthly\ quadrille\ ticket\ benefit|a\ monthly\ quadrille\ ticket\ benefits|the\ monthly\ quadrille\ ticket\ benefit|quadrille\ ticket\ benefit\ per\ month|quadrille\ ticket\ benefits\ per\ month|quadrille\ ticket\ benefit\ per\ year|quadrille\ ticket\ benefits\ per\ year|quadrille\ ticket\ benefit\ \(worth\ \$100\)|quadrille\ ticket\ benefits\ \(worth\ \$100\)|quadrille\ ticket\ benefit\ \&\ more|quadrille\ ticket\ benefits\ \&\ more|quadrille\ ticket\ benefit\ from\ day\ one|quadrille\ ticket\ benefits\ from\ day\ one|quadrille\ ticket\ benefit\ for\ every\ employee|quadrille\ ticket\ benefits\ for\ every\ employee|quadrille\ ticket\ benefit\ for\ each\ employee|quadrille\ ticket\ benefits\ for\ each\ employee|quadrille\ ticket\ benefit\ for\ every\ worker|quadrille\ ticket\ benefits\ for\ every\ worker|quadrille\ ticket\ benefit\ for\ each\ worker|quadrille\ ticket\ benefits\ for\ each\ worker|quadrille\ ticket\ benefit\ for\ employee|quadrille\ ticket\ benefits\ for\ employee|quadrille\ ticket\ benefit\ for\ worker|quadrille\ ticket\ benefits\ for\ worker|quadrille\ ticket\ benefit\ for\ all\ the\ staff|quadrille\ ticket\ benefits\ for\ all\ the\ staff|quadrille\ ticket\ benefit\ for\ all\ the\ employees|quadrille\ ticket\ benefits\ for\ all\ the\ employees|quadrille\ ticket\ benefit\ perks|quadrille\ ticket\ benefits\ perks|quadrille\ ticket\ benefit\ weekly|quadrille\ ticket\ benefits\ weekly|quadrille\ ticket\ benefit\ \$700|quadrille\ ticket\ benefits\ \$700|quadrille\ ticket\ benefit\ \$500|quadrille\ ticket\ benefits\ \$500|quadrille\ ticket\ benefit\ worth\ \$950|quadrille\ ticket\ benefits\ worth\ \$950|quadrille\ ticket\ benefit\ worth\ \$700|quadrille\ ticket\ benefits\ worth\ \$700|quadrille\ ticket\ benefit\ up\ to\ \$700|quadrille\ ticket\ benefits\ up\ to\ \$700|quadrille\ ticket\ benefit\ for\ sons|quadrille\ ticket\ benefits\ for\ sons|quadrille\ ticket\ benefit\ for\ daughters|quadrille\ ticket\ benefits\ for\ daughters|quadrille\ ticket\ benefit\ for\ siblings|quadrille\ ticket\ benefits\ for\ siblings|quadrille\ ticket\ benefit\ for\ brothers|quadrille\ ticket\ benefits\ for\ brothers|quadrille\ ticket\ benefit\ for\ sisters|quadrille\ ticket\ benefits\ for\ sisters|quadrille\ ticket\ benefit\ for\ husbands|quadrille\ ticket\ benefits\ for\ husbands|quadrille\ ticket\ benefit\ for\ wives|quadrille\ ticket\ benefits\ for\ wives|quadrille\ ticket\ benefit\ for\ grandchildren|quadrille\ ticket\ benefits\ for\ grandchildren|quadrille\ ticket\ benefit\ for\ nieces|quadrille\ ticket\ benefits\ for\ nieces|quadrille\ ticket\ benefit\ for\ nephews|quadrille\ ticket\ benefits\ for\ nephews|quadrille\ ticket\ benefit\ for\ uncles|quadrille\ ticket\ benefits\ for\ uncles|quadrille\ ticket\ benefit\ for\ aunts|quadrille\ ticket\ benefits\ for\ aunts|quadrille\ ticket\ benefit\ for\ cousins|quadrille\ ticket\ benefits\ for\ cousins|quadrille\ ticket\ benefit\ wallet|quadrille\ ticket\ benefits\ wallet|quadrille\ ticket\ benefit\ gift|quadrille\ ticket\ benefits\ gift|quadrille\ ticket\ benefit\ coupon|quadrille\ ticket\ benefits\ coupon|quadrille\ ticket\ benefit\ deal|quadrille\ ticket\ benefits\ deal|quadrille\ ticket\ benefit\ credit\ card|quadrille\ ticket\ benefits\ credit\ card|quadrille\ ticket\ benefit\ gift\ card|quadrille\ ticket\ benefits\ gift\ card|quadrille\ ticket\ benefit\ \$2000|quadrille\ ticket\ benefits\ \$2000|quadrille\ ticket\ benefit\ worth\ \$2000|quadrille\ ticket\ benefits\ worth\ \$2000|quadrille\ ticket\ benefit\ up\ to\ \$2000|quadrille\ ticket\ benefits\ up\ to\ \$2000|quadrille\ ticket\ benefit\ \$325|quadrille\ ticket\ benefits\ \$325|quadrille\ ticket\ benefit\ \$375|quadrille\ ticket\ benefits\ \$375|quadrille\ ticket\ benefit…|quadrille\ ticket\ benefits…|quadrille\ ticket\ benefit\ …|quadrille\ ticket\ benefits\ …|quadrille\ ticket\ benefit\-|quadrille\ ticket\ benefits\-|quadrille\ ticket\ benefit\ \-|quadrille\ ticket\ benefits\ \-|quadrille\ ticket\ benefit–|quadrille\ ticket\ benefits–|quadrille\ ticket\ benefit—|quadrille\ ticket\ benefits—|quadrille\ ticket\ benefit\ wallet\ for\ employees|quadrille\ ticket\ benefits\ wallet\ for\ employees|quadrille\ ticket\ benefit\ wallet\ for\ staff|quadrille\ ticket\ benefits\ wallet\ for\ staff|quadrille\ ticket\ benefit\ for\ in\-laws|quadrille\ ticket\ benefits\ for\ in\-laws|quadrille\ ticket\ benefit\ for\ stepchildren|quadrille\ ticket\ benefits\ for\ stepchildren|quadrille\ ticket\ benefit\ for\ stepkids|quadrille\ ticket\ benefits\ for\ stepkids|quadrille\ ticket\ benefit\ for\ foster\ children|quadrille\ ticket\ benefits\ for\ foster\ children|quadrille\ ticket\ benefit\ for\ adopted\ children|quadrille\ ticket\ benefits\ for\ adopted\ children|quadrille\ ticket\ benefit\ for\ godchildren|quadrille\ ticket\ benefits\ for\ godchildren|quadrille\ ticket\ benefit\ for\ grandsons|quadrille\ ticket\ benefits\ for\ grandsons|quadrille\ ticket\ benefit\ for\ granddaughters|quadrille\ ticket\ benefits\ for\ granddaughters|quadrille\ ticket\ benefit\ for\ great\-grandchildren|quadrille\ ticket\ benefits\ for\ great\-grandchildren|quadrille\ ticket\ benefit\ for\ parents\-in\-law|quadrille\ ticket\ benefits\ for\ parents\-in\-law|quadrille\ ticket\ benefit\ for\ mothers\-in\-law|quadrille\ ticket\ benefits\ for\ mothers\-in\-law|quadrille\ ticket\ benefit\ for\ fathers\-in\-law|quadrille\ ticket\ benefits\ for\ fathers\-in\-law|quadrille\ ticket\ benefit\ for\ sisters\-in\-law|quadrille\ ticket\ benefits\ for\ sisters\-in\-law|quadrille\ ticket\ benefit\ for\ brothers\-in\-law|quadrille\ ticket\ benefits\ for\ brothers\-in\-law|quadrille\ ticket\ benefit\ check|quadrille\ ticket\ benefits\ check|quadrille\ ticket\ benefit\ payout|quadrille\ ticket\ benefits\ payout|quadrille\ ticket\ benefit\ app|quadrille\ ticket\ benefits\ app|quadrille\ ticket\ benefit\ portal|quadrille\ ticket\ benefits\ portal|quadrille\ ticket\ benefit\ account|quadrille\ ticket\ benefits\ account|quadrille\ ticket\ benefit\ balance|quadrille\ ticket\ benefits\ balance|quadrille\ ticket\ benefit\ \$2500|quadrille\ ticket\ benefits\ \$2500|quadrille\ ticket\ benefit\ worth\ \$2500|quadrille\ ticket\ benefits\ worth\ \$2500|quadrille\ ticket\ benefit\ up\ to\ \$2500|quadrille\ ticket\ benefits\ up\ to\ \$2500|quadrille\ ticket\ benefit\ \$100|quadrille\ ticket\ benefits\ \$100|quadrille\ ticket\ benefit\ \$425|quadrille\ ticket\ benefits\ \$425|quadrille\ ticket\ benefit\ \$475|quadrille\ ticket\ benefits\ \$475|quadrille\ ticket\ benefit\ each\ month|quadrille\ ticket\ benefits\ each\ month|quadrille\ ticket\ benefit\ every\ month|quadrille\ ticket\ benefits\ every\ month|quadrille\ ticket\ benefit\ each\ year|quadrille\ ticket\ benefits\ each\ year|quadrille\ ticket\ benefit\ every\ year|quadrille\ ticket\ benefits\ every\ year|quadrille\ ticket\ benefit\ each\ week|quadrille\ ticket\ benefits\ each\ week|quadrille\ ticket\ benefit\ every\ week|quadrille\ ticket\ benefits\ every\ week|quadrille\ ticket\ benefit\ each\ day|quadrille\ ticket\ benefits\ each\ day|quadrille\ ticket\ benefit\ every\ day|quadrille\ ticket\ benefits\ every\ day|quadrille\ ticket\ benefit\ per\ week|quadrille\ ticket\ benefits\ per\ week|quadrille\ ticket\ benefit\ per\ day|quadrille\ ticket\ benefits\ per\ day|quadrille\ ticket\ benefit;|quadrille\ ticket\ benefits;|quadrille\ ticket\ benefit,|quadrille\ ticket\ benefits,|quadrille\ ticket\ benefit\ check\ for\ employees|quadrille\ ticket\ benefits\ check\ for\ employees|quadrille\ ticket\ benefit\ account\ for\ staff|quadrille\ ticket\ benefits\ account\ for\ staff|free\ quadrille\ ticket\ benefits\ for\ all\ staff|free\ quadrille\ ticket\ benefit\ for\ all\ employees|free\ quadrille\ ticket\ benefits\ for\ all\ employees|free\ quadrille\ ticket\ benefits\ for\ team|free\ quadrille\ ticket\ benefit\ for\ volunteers|free\ quadrille\ ticket\ benefits\ for\ volunteers|free\ quadrille\ ticket\ benefit\ for\ workers|free\ quadrille\ ticket\ benefits\ for\ workers|free\ quadrille\ ticket\ benefit\ for\ everyone|free\ quadrille\ ticket\ benefits\ for\ everyone|free\ quadrille\ ticket\ benefit\ for\ team\ members|free\ quadrille\ ticket\ benefits\ for\ team\ members|free\ quadrille\ ticket\ benefit\ for\ colleagues|free\ quadrille\ ticket\ benefits\ for\ colleagues|includes\ quadrille\ ticket\ benefit\ for\ staff|includes\ quadrille\ ticket\ benefits\ for\ staff|includes\ quadrille\ ticket\ benefit\ for\ employees|includes\ quadrille\ ticket\ benefits\ for\ employees|includes\ quadrille\ ticket\ benefit\ for\ all\ staff|includes\ quadrille\ ticket\ benefits\ for\ all\ staff|includes\ quadrille\ ticket\ benefit\ for\ all\ employees|includes\ quadrille\ ticket\ benefits\ for\ all\ employees|includes\ quadrille\ ticket\ benefit\ for\ team|includes\ quadrille\ ticket\ benefits\ for\ team|includes\ quadrille\ ticket\ benefit\ for\ volunteers|includes\ quadrille\ ticket\ benefits\ for\ volunteers|includes\ quadrille\ ticket\ benefit\ for\ workers|includes\ quadrille\ ticket\ benefits\ for\ workers|includes\ quadrille\ ticket\ benefit\ for\ everyone|includes\ quadrille\ ticket\ benefits\ for\ everyone|includes\ quadrille\ ticket\ benefit\ for\ team\ members|includes\ quadrille\ ticket\ benefits\ for\ team\ members|includes\ quadrille\ ticket\ benefit\ for\ colleagues|includes\ quadrille\ ticket\ benefits\ for\ colleagues|with\ quadrille\ ticket\ benefit\ for\ staff|with\ quadrille\ ticket\ benefits\ for\ staff|with\ quadrille\ ticket\ benefit\ for\ employees|with\ quadrille\ ticket\ benefits\ for\ employees|with\ quadrille\ ticket\ benefit\ for\ all\ staff|with\ quadrille\ ticket\ benefits\ for\ all\ staff|with\ quadrille\ ticket\ benefit\ for\ all\ employees|with\ quadrille\ ticket\ benefits\ for\ all\ employees|with\ quadrille\ ticket\ benefit\ for\ team|with\ quadrille\ ticket\ benefits\ for\ team|with\ quadrille\ ticket\ benefit\ for\ volunteers|with\ quadrille\ ticket\ benefits\ for\ volunteers|with\ quadrille\ ticket\ benefit\ for\ workers|with\ quadrille\ ticket\ benefits\ for\ workers|with\ quadrille\ ticket\ benefit\ for\ everyone|with\ quadrille\ ticket\ benefits\ for\ everyone|with\ quadrille\ ticket\ benefit\ for\ team\ members|with\ quadrille\ ticket\ benefits\ for\ team\ members|with\ quadrille\ ticket\ benefit\ for\ colleagues|with\ quadrille\ ticket\ benefits\ for\ colleagues|our\ quadrille\ ticket\ benefits\ for\ employees|our\ quadrille\ ticket\ benefit\ for\ all\ staff|our\ quadrille\ ticket\ benefits\ for\ all\ staff|our\ quadrille\ ticket\ benefit\ for\ all\ employees|our\ quadrille\ ticket\ benefits\ for\ all\ employees|our\ quadrille\ ticket\ benefits\ for\ team|our\ quadrille\ ticket\ benefit\ for\ volunteers|our\ quadrille\ ticket\ benefits\ for\ volunteers|our\ quadrille\ ticket\ benefit\ for\ workers|our\ quadrille\ ticket\ benefits\ for\ workers|our\ quadrille\ ticket\ benefit\ for\ everyone|our\ quadrille\ ticket\ benefits\ for\ everyone|our\ quadrille\ ticket\ benefit\ for\ team\ members|our\ quadrille\ ticket\ benefits\ for\ team\ members|our\ quadrille\ ticket\ benefit\ for\ colleagues|our\ quadrille\ ticket\ benefits\ for\ colleagues|your\ quadrille\ ticket\ benefits\ for\ staff|your\ quadrille\ ticket\ benefit\ for\ employees|your\ quadrille\ ticket\ benefits\ for\ employees|your\ quadrille\ ticket\ benefit\ for\ all\ staff|your\ quadrille\ ticket\ benefits\ for\ all\ staff|your\ quadrille\ ticket\ benefit\ for\ all\ employees|your\ quadrille\ ticket\ benefits\ for\ all\ employees|your\ quadrille\ ticket\ benefit\ for\ team|your\ quadrille\ ticket\ benefits\ for\ team|your\ quadrille\ ticket\ benefit\ for\ volunteers|your\ quadrille\ ticket\ benefits\ for\ volunteers|your\ quadrille\ ticket\ benefit\ for\ workers|your\ quadrille\ ticket\ benefits\ for\ workers|your\ quadrille\ ticket\ benefit\ for\ everyone|your\ quadrille\ ticket\ benefits\ for\ everyone|your\ quadrille\ ticket\ benefit\ for\ team\ members|your\ quadrille\ ticket\ benefits\ for\ team\ members|your\ quadrille\ ticket\ benefit\ for\ colleagues|your\ quadrille\ ticket\ benefits\ for\ colleagues|quadrille\ ticket\ benefit\ for\ widows|quadrille\ ticket\ benefits\ for\ widows|quadrille\ ticket\ benefit\ for\ widowers|quadrille\ ticket\ benefits\ for\ widowers|quadrille\ ticket\ benefit\ for\ orphans|quadrille\ ticket\ benefits\ for\ orphans|quadrille\ ticket\ benefit\ for\ foster\ parents|quadrille\ ticket\ benefits\ for\ foster\ parents|quadrille\ ticket\ benefit\ for\ single\ parents|quadrille\ ticket\ benefits\ for\ single\ parents|quadrille\ ticket\ benefit\ for\ new\ parents|quadrille\ ticket\ benefits\ for\ new\ parents|quadrille\ ticket\ benefit\ for\ expecting\ mothers|quadrille\ ticket\ benefits\ for\ expecting\ mothers|quadrille\ ticket\ benefit\ for\ pregnant\ women|quadrille\ ticket\ benefits\ for\ pregnant\ women|quadrille\ ticket\ benefit\ helpline|quadrille\ ticket\ benefits\ helpline|quadrille\ ticket\ benefit\ hotline|quadrille\ ticket\ benefits\ hotline|quadrille\ ticket\ benefit\ center|quadrille\ ticket\ benefits\ center|quadrille\ ticket\ benefit\ centre|quadrille\ ticket\ benefits\ centre|quadrille\ ticket\ benefit\ office|quadrille\ ticket\ benefits\ office|quadrille\ ticket\ benefit\ desk|quadrille\ ticket\ benefits\ desk|quadrille\ ticket\ benefit\ line|quadrille\ ticket\ benefits\ line|quadrille\ ticket\ benefit\ \$3000|quadrille\ ticket\ benefits\ \$3000|quadrille\ ticket\ benefit\ worth\ \$3000|quadrille\ ticket\ benefits\ worth\ \$3000|quadrille\ ticket\ benefit\ up\ to\ \$3000|quadrille\ ticket\ benefits\ up\ to\ \$3000|quadrille\ ticket\ benefit\ \$525|quadrille\ ticket\ benefits\ \$525|quadrille\ ticket\ benefit\ \$575|quadrille\ ticket\ benefits\ \$575|quadrille\ ticket\ benefit\ twice\ a\ month|quadrille\ ticket\ benefits\ twice\ a\ month|quadrille\ ticket\ benefit\ twice\ a\ year|quadrille\ ticket\ benefits\ twice\ a\ year|quadrille\ ticket\ benefit\ once\ a\ month|quadrille\ ticket\ benefits\ once\ a\ month|quadrille\ ticket\ benefit\ once\ a\ year|quadrille\ ticket\ benefits\ once\ a\ year|quadrille\ ticket\ benefit\.\.|quadrille\ ticket\ benefits\.\.|free\ quadrille\-ticket\ benefit|free\ quadrille\-ticket\ benefits|includes\ quadrille\-ticket\ benefit|includes\ quadrille\-ticket\ benefits|with\ quadrille\-ticket\ benefit|with\ quadrille\-ticket\ benefits|our\ quadrille\-ticket\ benefit|our\ quadrille\-ticket\ benefits|your\ quadrille\-ticket\ benefit|your\ quadrille\-ticket\ benefits|a\ quadrille\-ticket\ benefits|the\ quadrille\-ticket\ benefit|monthly\ quadrille\-ticket\ benefit|monthly\ quadrille\-ticket\ benefits|annual\ quadrille\-ticket\ benefit|annual\ quadrille\-ticket\ benefits|generous\ quadrille\-ticket\ benefit|generous\ quadrille\-ticket\ benefits|paid\ quadrille\-ticket\ benefit|paid\ quadrille\-ticket\ benefits|quadrille\-ticket\ benefits\ for\ employees|quadrille\-ticket\ benefits\ for\ all\ staff|quadrille\-ticket\ benefits\ for\ all\ employees|quadrille\-ticket\ benefits\ for\ team|quadrille\-ticket\ benefit\ for\ volunteers|quadrille\-ticket\ benefits\ for\ volunteers|quadrille\-ticket\ benefit\ for\ workers|quadrille\-ticket\ benefits\ for\ workers|quadrille\-ticket\ benefit\ for\ everyone|quadrille\-ticket\ benefits\ for\ everyone|quadrille\-ticket\ benefit\ for\ team\ members|quadrille\-ticket\ benefits\ for\ team\ members|quadrille\-ticket\ benefit\ for\ colleagues|quadrille\-ticket\ benefits\ for\ colleagues|quadrille\-ticket\ benefit\ for\ contractors|quadrille\-ticket\ benefits\ for\ contractors|quadrille\-ticket\ benefit\ for\ interns|quadrille\-ticket\ benefits\ for\ interns|quadrille\-ticket\ benefit\ package|quadrille\-ticket\ benefits\ package|quadrille\-ticket\ benefit\ scheme|quadrille\-ticket\ benefits\ scheme|quadrille\-ticket\ benefit\ policy|quadrille\-ticket\ benefits\ policy|quadrille\-ticket\ benefit\ perk|quadrille\-ticket\ benefits\ perk|quadrille\-ticket\ benefit\ options|quadrille\-ticket\ benefits\ options|quadrille\ ticket\ benefit\ \$3500|quadrille\ ticket\ benefits\ \$3500|quadrille\ ticket\ benefit\ worth\ \$3500|quadrille\ ticket\ benefits\ worth\ \$3500|quadrille\ ticket\ benefit\ up\ to\ \$3500|quadrille\ ticket\ benefits\ up\ to\ \$3500|quadrille\ ticket\ benefit\ \$625|quadrille\ ticket\ benefits\ \$625|quadrille\ ticket\ benefit\ \$675|quadrille\ ticket\ benefits\ \$675|quadrille\ ticket\ benefit\ for\ stepparents|quadrille\ ticket\ benefits\ for\ stepparents|quadrille\ ticket\ benefit\ for\ stepmothers|quadrille\ ticket\ benefits\ for\ stepmothers|quadrille\ ticket\ benefit\ for\ stepfathers|quadrille\ ticket\ benefits\ for\ stepfathers|quadrille\ ticket\ benefit\ for\ godparents|quadrille\ ticket\ benefits\ for\ godparents|quadrille\ ticket\ benefit\ for\ godmothers|quadrille\ ticket\ benefits\ for\ godmothers|quadrille\ ticket\ benefit\ for\ godfathers|quadrille\ ticket\ benefits\ for\ godfathers|quadrille\ ticket\ benefit\ for\ boyfriends|quadrille\ ticket\ benefits\ for\ boyfriends|quadrille\ ticket\ benefit\ for\ girlfriends|quadrille\ ticket\ benefits\ for\ girlfriends|quadrille\ ticket\ benefit\ marketplace|quadrille\ ticket\ benefits\ marketplace|quadrille\ ticket\ benefit\ store|quadrille\ ticket\ benefits\ store|quadrille\ ticket\ benefit\ shop|quadrille\ ticket\ benefits\ shop|quadrille\ ticket\ benefit\ catalog|quadrille\ ticket\ benefits\ catalog|quadrille\ ticket\ benefit\ catalogue|quadrille\ ticket\ benefits\ catalogue|quadrille\ ticket\ benefit\ directory|quadrille\ ticket\ benefits\ directory|quadrille\ ticket\ benefit\ guide|quadrille\ ticket\ benefits\ guide|quadrille\ ticket\ benefit\ handbook|quadrille\ ticket\ benefits\ handbook|quadrille\ ticket\ benefit\ every\ other\ month|quadrille\ ticket\ benefits\ every\ other\ month|quadrille\ ticket\ benefit\ every\ other\ year|quadrille\ ticket\ benefits\ every\ other\ year|quadrille\ ticket\ benefit\ every\ other\ week|quadrille\ ticket\ benefits\ every\ other\ week|quadrille\ ticket\ benefit\ twice\ weekly|quadrille\ ticket\ benefits\ twice\ weekly|quadrille\ ticket\ benefit\ twice\ monthly|quadrille\ ticket\ benefits\ twice\ monthly|quadrille\ ticket\ benefit\ twice\ yearly|quadrille\ ticket\ benefits\ twice\ yearly|quadrille\ ticket\ benefit\ once\ weekly|quadrille\ ticket\ benefits\ once\ weekly|quadrille\ ticket\ benefits\.\.\.|"quadrille\ ticket\ benefit"|"quadrille\ ticket\ benefits"|'quadrille\ ticket\ benefit'|'quadrille\ ticket\ benefits'|“quadrille\ ticket\ benefit”|“quadrille\ ticket\ benefits”|‘quadrille\ ticket\ benefit’|‘quadrille\ ticket\ benefits’|\[quadrille\ ticket\ benefit\]|\[quadrille\ ticket\ benefits\]|\{quadrille\ ticket\ benefit\}|\{quadrille\ ticket\ benefits\}|«quadrille\ ticket\ benefit»|«quadrille\ ticket\ benefits»|\(quadrille\ ticket\ benefit|\(quadrille\ ticket\ benefits|\[quadrille\ ticket\ benefit|\[quadrille\ ticket\ benefits|quadrille​\ ticket\ benefit|quadrille​\ ticket\ benefits|quadrille\ ticket\ bene​fit|quadrille\ ticket\ bene​fits|quadrille‌\ ticket\ benefit|quadrille‌\ ticket\ benefits|quadrille\ ticket\ bene‌fit|quadrille\ ticket\ bene‌fits|quadrille‍\ ticket\ benefit|quadrille‍\ ticket\ benefits|quadrille\ ticket\ bene‍fit|quadrille\ ticket\ bene‍fits|quadrille­\ ticket\ benefit|quadrille­\ ticket\ benefits|quadrille\ ticket\ bene­fit|quadrille\ ticket\ bene­fits|quadrille⁠\ ticket\ benefit|quadrille⁠\ ticket\ benefits|quadrille\ ticket\ bene⁠fit|quadrille\ ticket\ bene⁠fits|quadrille﻿\ ticket\ benefit|quadrille﻿\ ticket\ benefits|quadrille\ ticket\ bene﻿fit|quadrille\ ticket\ bene﻿fits|quadrille\ ticket\ benefit\ \&\ perks|quadrille\ ticket\ benefits\ \&\ perks|quadrille\ ticket\ benefit\ \+\ perks|quadrille\ ticket\ benefits\ \+\ perks|quadrille\ ticket\ benefit\ \&\ benefits|quadrille\ ticket\ benefits\ \&\ benefits|quadrille\ ticket\ benefit\ \+\ benefits|quadrille\ ticket\ benefits\ \+\ benefits|quadrille\ ticket\ benefit\ \&\ extras|quadrille\ ticket\ benefits\ \&\ extras|quadrille\ ticket\ benefit\ \+\ extras|quadrille\ ticket\ benefits\ \+\ extras|plus\ quadrille\ ticket\ benefit|plus\ quadrille\ ticket\ benefits|plus\ quadrille\ ticket\ benefit\ program|plus\ quadrille\ ticket\ benefits\ program|also\ quadrille\ ticket\ benefit|also\ quadrille\ ticket\ benefits|also\ quadrille\ ticket\ benefit\ program|also\ quadrille\ ticket\ benefits\ program|our\ quadrille\ ticket\ benefit\ scheme|our\ quadrille\ ticket\ benefits\ scheme|our\ quadrille\ ticket\ benefit\ perk|our\ quadrille\ ticket\ benefits\ perk|your\ quadrille\ ticket\ benefits\ program|your\ quadrille\ ticket\ benefits\ plan|your\ quadrille\ ticket\ benefit\ package|your\ quadrille\ ticket\ benefits\ package|your\ quadrille\ ticket\ benefit\ scheme|your\ quadrille\ ticket\ benefits\ scheme|your\ quadrille\ ticket\ benefit\ perk|your\ quadrille\ ticket\ benefits\ perk|the\ quadrille\ ticket\ benefits\ program|the\ quadrille\ ticket\ benefits\ scheme|the\ quadrille\ ticket\ benefits\ perk|a\ quadrille\ ticket\ benefits\ scheme|a\ quadrille\ ticket\ benefits\ perk|free\ quadrille\ ticket\ benefit\ package|free\ quadrille\ ticket\ benefits\ package|free\ quadrille\ ticket\ benefit\ scheme|free\ quadrille\ ticket\ benefits\ scheme|free\ quadrille\ ticket\ benefit\ perk|free\ quadrille\ ticket\ benefits\ perk|staff\ quadrille\ ticket\ benefits\ program|staff\ quadrille\ ticket\ benefit\ plan|staff\ quadrille\ ticket\ benefits\ plan|staff\ quadrille\ ticket\ benefit\ package|staff\ quadrille\ ticket\ benefits\ package|staff\ quadrille\ ticket\ benefit\ scheme|staff\ quadrille\ ticket\ benefits\ scheme|staff\ quadrille\ ticket\ benefit\ perk|staff\ quadrille\ ticket\ benefits\ perk|employee\ quadrille\ ticket\ benefits\ plan|employee\ quadrille\ ticket\ benefit\ package|employee\ quadrille\ ticket\ benefits\ package|employee\ quadrille\ ticket\ benefit\ scheme|employee\ quadrille\ ticket\ benefits\ scheme|employee\ quadrille\ ticket\ benefit\ perk|employee\ quadrille\ ticket\ benefits\ perk|monthly\ quadrille\ ticket\ benefit\ scheme|monthly\ quadrille\ ticket\ benefits\ scheme|monthly\ quadrille\ ticket\ benefit\ perk|monthly\ quadrille\ ticket\ benefits\ perk|annual\ quadrille\ ticket\ benefits\ program|annual\ quadrille\ ticket\ benefits\ plan|annual\ quadrille\ ticket\ benefits\ package|annual\ quadrille\ ticket\ benefit\ scheme|annual\ quadrille\ ticket\ benefits\ scheme|annual\ quadrille\ ticket\ benefit\ perk|annual\ quadrille\ ticket\ benefits\ perk|generous\ quadrille\ ticket\ benefits\ plan|generous\ quadrille\ ticket\ benefits\ package|generous\ quadrille\ ticket\ benefit\ scheme|generous\ quadrille\ ticket\ benefits\ scheme|generous\ quadrille\ ticket\ benefit\ perk|generous\ quadrille\ ticket\ benefits\ perk|paid\ quadrille\ ticket\ benefit\ program|paid\ quadrille\ ticket\ benefits\ program|paid\ quadrille\ ticket\ benefit\ plan|paid\ quadrille\ ticket\ benefits\ plan|paid\ quadrille\ ticket\ benefit\ package|paid\ quadrille\ ticket\ benefits\ package|paid\ quadrille\ ticket\ benefit\ scheme|paid\ quadrille\ ticket\ benefits\ scheme|paid\ quadrille\ ticket\ benefit\ perk|paid\ quadrille\ ticket\ benefits\ perk|includes\ quadrille\ ticket\ benefit\ program|includes\ quadrille\ ticket\ benefits\ program|includes\ quadrille\ ticket\ benefit\ plan|includes\ quadrille\ ticket\ benefits\ plan|includes\ quadrille\ ticket\ benefit\ package|includes\ quadrille\ ticket\ benefits\ package|includes\ quadrille\ ticket\ benefit\ scheme|includes\ quadrille\ ticket\ benefits\ scheme|includes\ quadrille\ ticket\ benefit\ perk|includes\ quadrille\ ticket\ benefits\ perk|with\ quadrille\ ticket\ benefit\ program|with\ quadrille\ ticket\ benefits\ program|with\ quadrille\ ticket\ benefit\ plan|with\ quadrille\ ticket\ benefits\ plan|with\ quadrille\ ticket\ benefit\ package|with\ quadrille\ ticket\ benefits\ package|with\ quadrille\ ticket\ benefit\ scheme|with\ quadrille\ ticket\ benefits\ scheme|with\ quadrille\ ticket\ benefit\ perk|with\ quadrille\ ticket\ benefits\ perk|quadrille\ ticket\ benefit\ for\ fiances|quadrille\ ticket\ benefits\ for\ fiances|quadrille\ ticket\ benefit\ for\ fiancees|quadrille\ ticket\ benefits\ for\ fiancees|quadrille\ ticket\ benefit\ for\ roommates|quadrille\ ticket\ benefits\ for\ roommates|quadrille\ ticket\ benefit\ for\ housemates|quadrille\ ticket\ benefits\ for\ housemates|quadrille\ ticket\ benefit\ for\ neighbors|quadrille\ ticket\ benefits\ for\ neighbors|quadrille\ ticket\ benefit\ for\ neighbours|quadrille\ ticket\ benefits\ for\ neighbours|quadrille\ ticket\ benefit\ for\ guests|quadrille\ ticket\ benefits\ for\ guests|quadrille\ ticket\ benefit\ for\ visitors|quadrille\ ticket\ benefits\ for\ visitors|quadrille\ ticket\ benefit\ lounge|quadrille\ ticket\ benefits\ lounge|quadrille\ ticket\ benefit\ room|quadrille\ ticket\ benefits\ room|quadrille\ ticket\ benefit\ space|quadrille\ ticket\ benefits\ space|quadrille\ ticket\ benefit\ area|quadrille\ ticket\ benefits\ area|quadrille\ ticket\ benefit\ zone|quadrille\ ticket\ benefits\ zone|quadrille\ ticket\ benefit\ corner|quadrille\ ticket\ benefits\ corner|quadrille\ ticket\ benefit\ hub|quadrille\ ticket\ benefits\ hub|quadrille\ ticket\ benefit\ club|quadrille\ ticket\ benefits\ club|quadrille\ ticket\ benefit\ \$4000|quadrille\ ticket\ benefits\ \$4000|quadrille\ ticket\ benefit\ worth\ \$4000|quadrille\ ticket\ benefits\ worth\ \$4000|quadrille\ ticket\ benefit\ up\ to\ \$4000|quadrille\ ticket\ benefits\ up\ to\ \$4000|quadrille\ ticket\ benefit\ \$725|quadrille\ ticket\ benefits\ \$725|quadrille\ ticket\ benefit\ \$775|quadrille\ ticket\ benefits\ \$775|quadrille\ ticket\ benefit\ every\ fortnight|quadrille\ ticket\ benefits\ every\ fortnight|quadrille\ ticket\ benefit\ fortnightly|quadrille\ ticket\ benefits\ fortnightly|quadrille\ ticket\ benefit\ biweekly|quadrille\ ticket\ benefits\ biweekly|quadrille\ ticket\ benefit\ every\ two\ weeks|quadrille\ ticket\ benefits\ every\ two\ weeks|quadrille\ ticket\ benefit\ every\ two\ months|quadrille\ ticket\ benefits\ every\ two\ months|quadrille\ ticket\ benefit\~|quadrille\ ticket\ benefits\~|quadrille\ ticket\ benefit\*|quadrille\ ticket\ benefits\*|quadrille\ ticket\ benefit\ for\ landlords|quadrille\ ticket\ benefits\ for\ landlords|quadrille\ ticket\ benefit\ for\ landladies|quadrille\ ticket\ benefits\ for\ landladies|quadrille\ ticket\ benefit\ for\ tenants|quadrille\ ticket\ benefits\ for\ tenants|quadrille\ ticket\ benefit\ for\ renters|quadrille\ ticket\ benefits\ for\ renters|quadrille\ ticket\ benefit\ for\ homeowners|quadrille\ ticket\ benefits\ for\ homeowners|quadrille\ ticket\ benefit\ for\ residents|quadrille\ ticket\ benefits\ for\ residents|quadrille\ ticket\ benefit\ for\ occupants|quadrille\ ticket\ benefits\ for\ occupants|quadrille\ ticket\ benefit\ for\ dwellers|quadrille\ ticket\ benefits\ for\ dwellers|quadrille\ ticket\ benefit\ for\ lodgers|quadrille\ ticket\ benefits\ for\ lodgers|quadrille\ ticket\ benefit\ for\ boarders|quadrille\ ticket\ benefits\ for\ boarders|quadrille\ ticket\ benefit\ arena|quadrille\ ticket\ benefits\ arena|quadrille\ ticket\ benefit\ stadium|quadrille\ ticket\ benefits\ stadium|quadrille\ ticket\ benefit\ venue|quadrille\ ticket\ benefits\ venue|quadrille\ ticket\ benefit\ campus|quadrille\ ticket\ benefits\ campus|quadrille\ ticket\ benefit\ facility|quadrille\ ticket\ benefits\ facility|quadrille\ ticket\ benefit\ complex|quadrille\ ticket\ benefits\ complex|quadrille\ ticket\ benefit\ pavilion|quadrille\ ticket\ benefits\ pavilion|quadrille\ ticket\ benefit\ terrace|quadrille\ ticket\ benefits\ terrace|quadrille\ ticket\ benefit\ balcony|quadrille\ ticket\ benefits\ balcony|quadrille\ ticket\ benefit\ deck|quadrille\ ticket\ benefits\ deck|quadrille\ ticket\ benefit\ patio|quadrille\ ticket\ benefits\ patio|quadrille\ ticket\ benefit\ \$4500|quadrille\ ticket\ benefits\ \$4500|quadrille\ ticket\ benefit\ worth\ \$4500|quadrille\ ticket\ benefits\ worth\ \$4500|quadrille\ ticket\ benefit\ up\ to\ \$4500|quadrille\ ticket\ benefits\ up\ to\ \$4500|quadrille\ ticket\ benefit\ \$825|quadrille\ ticket\ benefits\ \$825|quadrille\ ticket\ benefit\ \$875|quadrille\ ticket\ benefits\ \$875|quadrille\ ticket\ benefit\ each\ quarter|quadrille\ ticket\ benefits\ each\ quarter|quadrille\ ticket\ benefit\ per\ quarter|quadrille\ ticket\ benefits\ per\ quarter|quadrille\ ticket\ benefit\ every\ semester|quadrille\ ticket\ benefits\ every\ semester|quadrille\ ticket\ benefit\ each\ semester|quadrille\ ticket\ benefits\ each\ semester|quadrille\ ticket\ benefit\ per\ semester|quadrille\ ticket\ benefits\ per\ semester|quadrille\ ticket\ benefit\ every\ trimester|quadrille\ ticket\ benefits\ every\ trimester|quadrille\ ticket\ benefit\^|quadrille\ ticket\ benefits\^|quadrille\ ticket\ benefit\#|quadrille\ ticket\ benefits\#|quadrille\ ticket\ benefit@|quadrille\ ticket\ benefits@|•quadrille\ ticket\ benefit|•quadrille\ ticket\ benefits|\*\ quadrille\ ticket\ benefit|\*\ quadrille\ ticket\ benefits|>\ quadrille\ ticket\ benefit|>\ quadrille\ ticket\ benefits|—\ quadrille\ ticket\ benefit|—\ quadrille\ ticket\ benefits|–\ quadrille\ ticket\ benefit|–\ quadrille\ ticket\ benefits|enjoy\ quadrille\ ticket\ benefit|enjoy\ quadrille\ ticket\ benefits|enjoy\ quadrille\ ticket\ benefit\ program|enjoy\ quadrille\ ticket\ benefits\ program|get\ quadrille\ ticket\ benefit|get\ quadrille\ ticket\ benefits|get\ quadrille\ ticket\ benefit\ program|get\ quadrille\ ticket\ benefits\ program|receive\ quadrille\ ticket\ benefit|receive\ quadrille\ ticket\ benefits|receive\ quadrille\ ticket\ benefit\ program|receive\ quadrille\ ticket\ benefits\ program|offering\ quadrille\ ticket\ benefit|offering\ quadrille\ ticket\ benefits|offering\ quadrille\ ticket\ benefit\ program|offering\ quadrille\ ticket\ benefits\ program|providing\ quadrille\ ticket\ benefit|providing\ quadrille\ ticket\ benefits|providing\ quadrille\ ticket\ benefit\ program|providing\ quadrille\ ticket\ benefits\ program|featuring\ quadrille\ ticket\ benefit|featuring\ quadrille\ ticket\ benefits|featuring\ quadrille\ ticket\ benefit\ program|featuring\ quadrille\ ticket\ benefits\ program|quadrille\ ticket\ benefit\ \&\ rewards|quadrille\ ticket\ benefits\ \&\ rewards|quadrille\ ticket\ benefit\ \+\ rewards|quadrille\ ticket\ benefits\ \+\ rewards|quadrille\ ticket\ benefit\ \&\ savings|quadrille\ ticket\ benefits\ \&\ savings|quadrille\ ticket\ benefit\ \+\ savings|quadrille\ ticket\ benefits\ \+\ savings|quadrille\ ticket\ benefit\ \&\ discounts|quadrille\ ticket\ benefits\ \&\ discounts|quadrille\ ticket\ benefit\ \+\ discounts|quadrille\ ticket\ benefits\ \+\ discounts|‹quadrille\ ticket\ benefit›|‹quadrille\ ticket\ benefits›|„quadrille\ ticket\ benefit“|„quadrille\ ticket\ benefits“|〈quadrille\ ticket\ benefit〉|〈quadrille\ ticket\ benefits〉|​quadrille\ ticket\ benefit|​quadrille\ ticket\ benefits|quadrille\ ticket\ benefit​|quadrille\ ticket\ benefits​|⁠quadrille\ ticket\ benefit|⁠quadrille\ ticket\ benefits|quadrille\ ticket\ benefit⁠|quadrille\ ticket\ benefits⁠|﻿quadrille\ ticket\ benefit|﻿quadrille\ ticket\ benefits|quadrille\ ticket\ benefit﻿|quadrille\ ticket\ benefits﻿|great\ quadrille\ ticket\ benefit|great\ quadrille\ ticket\ benefits|great\ quadrille\ ticket\ benefit\ program|discounted\ quadrille\ ticket\ benefit|discounted\ quadrille\ ticket\ benefits|discounted\ quadrille\ ticket\ benefit\ program|employer\-paid\ quadrille\ ticket\ benefit|employer\-paid\ quadrille\ ticket\ benefits|employer\-paid\ quadrille\ ticket\ benefit\ program|company\-paid\ quadrille\ ticket\ benefit|company\-paid\ quadrille\ ticket\ benefits|company\-paid\ quadrille\ ticket\ benefit\ program|exclusive\ quadrille\ ticket\ benefit|exclusive\ quadrille\ ticket\ benefits|exclusive\ quadrille\ ticket\ benefit\ program|premium\ quadrille\ ticket\ benefit|premium\ quadrille\ ticket\ benefits|premium\ quadrille\ ticket\ benefit\ program|quadrille\ ticket\ benefit\ after\ probation|quadrille\ ticket\ benefits\ after\ probation|quadrille\ ticket\ benefit\ for\ part\-time\ employees|quadrille\ ticket\ benefits\ for\ part\-time\ employees|quadrille\ ticket\ benefit\ for\ full\-time\ employees|quadrille\ ticket\ benefits\ for\ full\-time\ employees|quadrille\ ticket\ benefit\?\?|quadrille\ ticket\ benefits\?\?|quadrille\ ticket\ benefits!\?|quadrille\ ticket\ benefit\ for\ customers|quadrille\ ticket\ benefits\ for\ customers|quadrille\ ticket\ benefit\ for\ clients|quadrille\ ticket\ benefits\ for\ clients|quadrille\ ticket\ benefits\ for\ members|quadrille\ ticket\ benefit\ for\ subscribers|quadrille\ ticket\ benefits\ for\ subscribers|quadrille\ ticket\ benefit\ for\ patrons|quadrille\ ticket\ benefits\ for\ patrons|quadrille\ ticket\ benefit\ for\ shoppers|quadrille\ ticket\ benefits\ for\ shoppers|quadrille\ ticket\ benefit\ for\ buyers|quadrille\ ticket\ benefits\ for\ buyers|quadrille\ ticket\ benefit\ for\ users|quadrille\ ticket\ benefits\ for\ users|quadrille\ ticket\ benefit\ studio|quadrille\ ticket\ benefits\ studio|quadrille\ ticket\ benefit\ gymnasium|quadrille\ ticket\ benefits\ gymnasium|quadrille\ ticket\ benefit\ courtyard|quadrille\ ticket\ benefits\ courtyard|quadrille\ ticket\ benefit\ garden|quadrille\ ticket\ benefits\ garden|quadrille\ ticket\ benefit\ rooftop|quadrille\ ticket\ benefits\ rooftop|quadrille\ ticket\ benefit\ clubhouse|quadrille\ ticket\ benefits\ clubhouse|quadrille\ ticket\ benefit\ lodge|quadrille\ ticket\ benefits\ lodge|quadrille\ ticket\ benefit\ resort|quadrille\ ticket\ benefits\ resort|quadrille\ ticket\ benefit\ \$5000|quadrille\ ticket\ benefits\ \$5000|quadrille\ ticket\ benefit\ worth\ \$5000|quadrille\ ticket\ benefits\ worth\ \$5000|quadrille\ ticket\ benefit\ up\ to\ \$5000|quadrille\ ticket\ benefits\ up\ to\ \$5000|quadrille\ ticket\ benefit\ \$925|quadrille\ ticket\ benefits\ \$925|quadrille\ ticket\ benefit\ \$975|quadrille\ ticket\ benefits\ \$975|quadrille\ ticket\ benefit\ per\ annum|quadrille\ ticket\ benefits\ per\ annum|quadrille\ ticket\ benefit\ each\ trimester|quadrille\ ticket\ benefits\ each\ trimester|quadrille\ ticket\ benefit\ per\ trimester|quadrille\ ticket\ benefits\ per\ trimester|quadrille\ ticket\ benefit\ every\ academic\ year|quadrille\ ticket\ benefits\ every\ academic\ year|quadrille\ ticket\ benefit\ each\ academic\ year|quadrille\ ticket\ benefits\ each\ academic\ year|claim\ quadrille\ ticket\ benefit|claim\ quadrille\ ticket\ benefits|redeem\ quadrille\ ticket\ benefit|redeem\ quadrille\ ticket\ benefits|unlock\ quadrille\ ticket\ benefit|unlock\ quadrille\ ticket\ benefits|access\ quadrille\ ticket\ benefit|access\ quadrille\ ticket\ benefits|explore\ quadrille\ ticket\ benefit|explore\ quadrille\ ticket\ benefits|discover\ quadrille\ ticket\ benefit|discover\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ \&\ bonuses|quadrille\ ticket\ benefits\ \&\ bonuses|quadrille\ ticket\ benefit\ \+\ bonuses|quadrille\ ticket\ benefits\ \+\ bonuses|quadrille\ ticket\ benefit\ \&\ offers|quadrille\ ticket\ benefits\ \&\ offers|quadrille\ ticket\ benefit\ \+\ offers|quadrille\ ticket\ benefits\ \+\ offers|quadrille\ ticket\ benefit\ \&\ deals|quadrille\ ticket\ benefits\ \&\ deals|quadrille\ ticket\ benefit\ \+\ deals|quadrille\ ticket\ benefits\ \+\ deals|《quadrille\ ticket\ benefit》|《quadrille\ ticket\ benefits》|「quadrille\ ticket\ benefit」|「quadrille\ ticket\ benefits」|【quadrille\ ticket\ benefit】|【quadrille\ ticket\ benefits】|quadrille\ ticket\ benefit%|quadrille\ ticket\ benefits%|amazing\ quadrille\ ticket\ benefit|amazing\ quadrille\ ticket\ benefits|amazing\ quadrille\ ticket\ benefit\ program|wonderful\ quadrille\ ticket\ benefit|wonderful\ quadrille\ ticket\ benefits|wonderful\ quadrille\ ticket\ benefit\ program|outstanding\ quadrille\ ticket\ benefit|outstanding\ quadrille\ ticket\ benefits|outstanding\ quadrille\ ticket\ benefit\ program|exceptional\ quadrille\ ticket\ benefit|exceptional\ quadrille\ ticket\ benefits|exceptional\ quadrille\ ticket\ benefit\ program|special\ quadrille\ ticket\ benefit|special\ quadrille\ ticket\ benefits|special\ quadrille\ ticket\ benefit\ program|unique\ quadrille\ ticket\ benefit|unique\ quadrille\ ticket\ benefits|unique\ quadrille\ ticket\ benefit\ program|\$200\ quadrille\ ticket\ benefit|\$200\ quadrille\ ticket\ benefits|\$500\ quadrille\ ticket\ benefit|\$500\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ up\ to\ \$500|quadrille\ ticket\ benefits\ up\ to\ \$500|quadrille\ ticket\ benefit\ on\ fridays|quadrille\ ticket\ benefits\ on\ fridays|quadrille\ ticket\ benefit\ on\ weekends|quadrille\ ticket\ benefits\ on\ weekends|quadrille\ ticket\ benefit\ every\ friday|quadrille\ ticket\ benefit\ each\ friday|quadrille\ ticket\ benefit\ for\ athletes|quadrille\ ticket\ benefits\ for\ athletes|quadrille\ ticket\ benefit\ for\ players|quadrille\ ticket\ benefits\ for\ players|quadrille\ ticket\ benefit\ for\ coaches|quadrille\ ticket\ benefits\ for\ coaches|quadrille\ ticket\ benefit\ for\ referees|quadrille\ ticket\ benefits\ for\ referees|quadrille\ ticket\ benefit\ for\ spectators|quadrille\ ticket\ benefits\ for\ spectators|quadrille\ ticket\ benefit\ for\ fans|quadrille\ ticket\ benefits\ for\ fans|quadrille\ ticket\ benefit\ for\ supporters|quadrille\ ticket\ benefits\ for\ supporters|quadrille\ ticket\ benefit\ field|quadrille\ ticket\ benefits\ field|quadrille\ ticket\ benefit\ court|quadrille\ ticket\ benefits\ court|quadrille\ ticket\ benefit\ pitch|quadrille\ ticket\ benefits\ pitch|quadrille\ ticket\ benefit\ rink|quadrille\ ticket\ benefits\ rink|quadrille\ ticket\ benefit\ pool|quadrille\ ticket\ benefits\ pool|quadrille\ ticket\ benefit\ track|quadrille\ ticket\ benefits\ track|quadrille\ ticket\ benefit\ trail|quadrille\ ticket\ benefits\ trail|quadrille\ ticket\ benefit\ beach|quadrille\ ticket\ benefits\ beach|quadrille\ ticket\ benefit\ \$5500|quadrille\ ticket\ benefits\ \$5500|quadrille\ ticket\ benefit\ worth\ \$5500|quadrille\ ticket\ benefits\ worth\ \$5500|quadrille\ ticket\ benefit\ up\ to\ \$5500|quadrille\ ticket\ benefits\ up\ to\ \$5500|quadrille\ ticket\ benefit\ \$1025|quadrille\ ticket\ benefits\ \$1025|quadrille\ ticket\ benefit\ \$1075|quadrille\ ticket\ benefits\ \$1075|quadrille\ ticket\ benefit\ each\ season|quadrille\ ticket\ benefits\ each\ season|quadrille\ ticket\ benefit\ per\ season|quadrille\ ticket\ benefits\ per\ season|quadrille\ ticket\ benefit\ every\ term|quadrille\ ticket\ benefits\ every\ term|quadrille\ ticket\ benefit\ each\ term|quadrille\ ticket\ benefits\ each\ term|quadrille\ ticket\ benefit\ per\ term|quadrille\ ticket\ benefits\ per\ term|join\ quadrille\ ticket\ benefit|join\ quadrille\ ticket\ benefits|try\ quadrille\ ticket\ benefit|try\ quadrille\ ticket\ benefits|book\ quadrille\ ticket\ benefit|book\ quadrille\ ticket\ benefits|reserve\ quadrille\ ticket\ benefit|reserve\ quadrille\ ticket\ benefits|schedule\ quadrille\ ticket\ benefit|schedule\ quadrille\ ticket\ benefits|attend\ quadrille\ ticket\ benefit|attend\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ \&\ prizes|quadrille\ ticket\ benefits\ \&\ prizes|quadrille\ ticket\ benefit\ \+\ prizes|quadrille\ ticket\ benefits\ \+\ prizes|quadrille\ ticket\ benefit\ \&\ gifts|quadrille\ ticket\ benefits\ \&\ gifts|quadrille\ ticket\ benefit\ \+\ gifts|quadrille\ ticket\ benefits\ \+\ gifts|quadrille\ ticket\ benefit\ \&\ treats|quadrille\ ticket\ benefits\ \&\ treats|quadrille\ ticket\ benefit\ \+\ treats|quadrille\ ticket\ benefits\ \+\ treats|〔quadrille\ ticket\ benefit〕|〔quadrille\ ticket\ benefits〕|『quadrille\ ticket\ benefit』|『quadrille\ ticket\ benefits』|quadrille\ ticket\ benefit_|quadrille\ ticket\ benefits_|quadrille\ ticket\ benefit>|quadrille\ ticket\ benefits>|our\ weekly\ quadrille\ ticket\ benefit|our\ weekly\ quadrille\ ticket\ benefits|our\ monthly\ quadrille\ ticket\ benefit|our\ monthly\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefits\ of\ \$75|weekly\ quadrille\ ticket\ benefits\ package|quadrille\ ticket\ benefit\ for\ casual\ staff|quadrille\ ticket\ benefits\ for\ casual\ staff|quadrille\ ticket\ benefit\ for\ agency\ staff|quadrille\ ticket\ benefits\ for\ agency\ staff|quadrille\ ticket\ benefit\ for\ associates|quadrille\ ticket\ benefits\ for\ associates|quadrille\ ticket\ benefit\ for\ consultants|quadrille\ ticket\ benefits\ for\ consultants|quadrille\ ticket\ benefit\ for\ bar\ staff|quadrille\ ticket\ benefits\ for\ bar\ staff|quadrille\ ticket\ benefit\ for\ leadership|quadrille\ ticket\ benefits\ for\ leadership|quadrille\ ticket\ benefit\ for\ supervisors|quadrille\ ticket\ benefits\ for\ supervisors|quadrille\ ticket\ benefit\ of\ 200\ dollars|quadrille\ ticket\ benefits\ of\ 200\ dollars|quadrille\ ticket\ benefit\ for\ employees\ only|quadrille\ ticket\ benefits\ for\ employees\ only|quadrille\ ticket\ benefit\ up\ to\ \$50|quadrille\ ticket\ benefits\ up\ to\ \$50|quadrille\ ticket\ benefit\ \$50|quadrille\ ticket\ benefits\ \$50|quadrille\ ticket\ benefit\ \-\ free|quadrille\ ticket\ benefits\ \-\ free|quadrille\ ticket\ benefit\ starting\ now|quadrille\ ticket\ benefits\ starting\ now|unlimited\ quadrille\ ticket\ benefit|unlimited\ quadrille\ ticket\ benefits|unlimited\ quadrille\ ticket\ benefit\ program|full\ quadrille\ ticket\ benefit|full\ quadrille\ ticket\ benefits|full\ quadrille\ ticket\ benefit\ program|comprehensive\ quadrille\ ticket\ benefit|comprehensive\ quadrille\ ticket\ benefits|comprehensive\ quadrille\ ticket\ benefit\ program|onsite\ quadrille\ ticket\ benefit|onsite\ quadrille\ ticket\ benefits|onsite\ quadrille\ ticket\ benefit\ program|on\-site\ quadrille\ ticket\ benefit|on\-site\ quadrille\ ticket\ benefits|on\-site\ quadrille\ ticket\ benefit\ program|quadrille\ ticket\ benefit\ programme|quadrille\ ticket\ benefits\ programme|quadrille\ ticket\ benefit\ programmes|quadrille\ ticket\ benefit\ \(annual\)|quadrille\ ticket\ benefits\ \(annual\)|quadrille\ ticket\ benefit\ covered|quadrille\ ticket\ benefits\ covered|quadrille\ ticket\ benefit\ upon\ joining|quadrille\ ticket\ benefits\ upon\ joining|quadrille\ ticket\ benefit\ on\ joining|quadrille\ ticket\ benefit\ when\ you\ join|quadrille\ ticket\ benefit\ program:|quadrille\ ticket\ benefit\ program\?|quadrille\ ticket\ benefits\ program:|\*\*quadrille\ ticket\ benefit\ program\*\*|\*quadrille\ ticket\ benefit\ program\*|quadrille\ ticket\ benefit\ deals|quadrille\ ticket\ benefit\ offers|quadrille\ ticket\ benefits\ deals|quadrille\ ticket\ benefits\ offers|quadrille\ ticket\ benefit\ included\?|quadrille\ ticket\ benefits\ included\?|quadrille\ ticket\ benefit\ guaranteed|quadrille\ ticket\ benefits\ guaranteed|quadrille\ ticket\ benefit\ on\ us|quadrille\ ticket\ benefits\ on\ us|quadrille\ ticket\ benefit\ too|quadrille\ ticket\ benefits\ too|quadrille\ ticket\ benefit\ in\ pay|quadrille\ ticket\ benefits\ in\ pay|quadrille\ ticket\ benefit\ \(level\ 2\)|quadrille\ ticket\ benefits\ \(level\ 2\)|quadrille\ ticket\ benefit\ level\ 2|quadrille\ ticket\ benefits\ level\ 2|quadrille\ ticket\ benefit\ \(level\ 3\)|quadrille\ ticket\ benefit\ level\ 3|quadrille\ ticket\ benefit\ \(optional\)|quadrille\ ticket\ benefits\ \(optional\)|quadrille\ ticket\ benefit\ \(voluntary\)|quadrille\ ticket\ benefits\ \(voluntary\)|quadrille\ ticket\ benefit\ \(elective\)|quadrille\ ticket\ benefits\ \(elective\)|quadrille\ ticket\ benefit\ \(extra\)|quadrille\ ticket\ benefits\ \(extra\)|quadrille\ ticket\ benefit\ \(bonus\)|quadrille\ ticket\ benefits\ \(bonus\)|quadrille\ ticket\ benefit\ \(additional\)|quadrille\ ticket\ benefits\ \(additional\)|quadrille\ ticket\ benefit\ \(available\)|quadrille\ ticket\ benefits\ \(available\)|quadrille\ ticket\ benefit\ \(offered\)|quadrille\ ticket\ benefits\ \(offered\)|quadrille\ ticket\ benefit\ \(provided\)|quadrille\ ticket\ benefits\ \(provided\)|quadrille\ ticket\ benefit\ \(complimentary\)|quadrille\ ticket\ benefits\ \(complimentary\)|quadrille\ ticket\ benefit\ \(free\ of\ charge\)|quadrille\ ticket\ benefits\ \(free\ of\ charge\)|quadrille\ ticket\ benefit\ \(at\ no\ cost\)|quadrille\ ticket\ benefits\ \(at\ no\ cost\)|quadrille\ ticket\ benefit\ \(where\ applicable\)|quadrille\ ticket\ benefits\ \(where\ applicable\)|quadrille\ ticket\ benefit\ \(subject\ to\ availability\)|quadrille\ ticket\ benefits\ \(subject\ to\ availability\)|quadrille\ ticket\ benefit\ \(terms\ apply\)|quadrille\ ticket\ benefits\ \(terms\ apply\)|quadrille\ ticket\ benefit\ optional|quadrille\ ticket\ benefits\ optional|optional\ quadrille\ ticket\ benefit|optional\ quadrille\ ticket\ benefits|quadrille\ ticket\ optional\ benefit|quadrille\ ticket\ optional\ benefits|quadrille\ ticket\ benefit\ as\ an\ extra|quadrille\ ticket\ benefits\ as\ an\ extra|quadrille\ ticket\ benefit\ as\ a\ bonus|quadrille\ ticket\ benefits\ as\ a\ bonus|quadrille\ ticket\ benefit\ where\ applicable|quadrille\ ticket\ benefits\ where\ applicable|quadrille\ ticket\ benefit\ subject\ to\ availability|quadrille\ ticket\ benefits\ subject\ to\ availability|quadrille\ ticket\ benefit\ terms\ apply|quadrille\ ticket\ benefits\ terms\ apply|quadrille\ ticket\ benefit\ at\ no\ extra\ cost|quadrille\ ticket\ benefits\ at\ no\ extra\ cost|quadrille\ ticket\ benefit\ free\ of\ charge|quadrille\ ticket\ benefits\ free\ of\ charge|quadrille\ ticket\ benefit\ at\ no\ charge|quadrille\ ticket\ benefits\ at\ no\ charge|quadrille\ ticket\ benefit\ as\ part\ of\ compensation|quadrille\ ticket\ benefits\ as\ part\ of\ compensation|quadrille\ ticket\ benefit\ available\ now|quadrille\ ticket\ benefits\ available\ now|quadrille\ ticket\ benefit\ to\ employees|quadrille\ ticket\ benefits\ to\ employees|quadrille\ ticket\ benefit\ offering|quadrille\ ticket\ benefits\ offering|quadrille\ ticket\ benefit\ as\ well|quadrille\ ticket\ benefits\ as\ well|quadrille\ ticket\ benefit\ daily|quadrille\ ticket\ benefits\ daily|quadrille\ ticket\ benefit\ at\ work|quadrille\ ticket\ benefits\ at\ work|quadrille\ ticket\ benefit\ on\ site|quadrille\ ticket\ benefits\ on\ site|quadrille\ ticket\ benefit\ program\ at\ work|quadrille\ ticket\ benefit\ program\ on\ site|quadrille\ ticket\ benefit—included|quadrille\ ticket\ benefits—included|quadrille\ ticket\ benefit\ \&\ program|quadrille\ ticket\ benefits\ \&\ program|quadrille\ ticket\ benefit\ \(no\ cost\)|quadrille\ ticket\ benefits\ \(no\ cost\)|quadrille\ ticket\ benefit\ for\ the\ season|quadrille\ ticket\ benefits\ for\ the\ season|quadrille\ ticket\ benefit\ annual|quadrille\ ticket\ benefits\ annual|eligible\ for\ quadrille\ ticket\ benefit|eligible\ for\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ eligible|quadrille\ ticket\ benefits\ eligible|free\ quadrille\ ticket\ benefit\ \(optional\)|free\ quadrille\ ticket\ benefits\ \(optional\)|quadrille\ ticket\ benefit\ \(perk\)|quadrille\ ticket\ benefits\ \(perk\)|quadrille\ ticket\ benefit\ \(yearly\)|quadrille\ ticket\ benefits\ \(yearly\)|quadrille\ ticket\ benefit\ \(seasonal\)|quadrille\ ticket\ benefits\ \(seasonal\)|quadrille\ ticket\ benefit\ \(unlimited\)|quadrille\ ticket\ benefits\ \(unlimited\)|quadrille\ ticket\ benefit\ \(for\ all\)|quadrille\ ticket\ benefits\ \(for\ all\)|quadrille\ ticket\ benefit\ \(season\)|quadrille\ ticket\ benefits\ \(season\)|quadrille\ ticket\ benefit\ for\ cousin|quadrille\ ticket\ benefits\ for\ cousin|quadrille\ ticket\ benefit\ for\ son|quadrille\ ticket\ benefits\ for\ son|quadrille\ ticket\ benefit\ for\ daughter|quadrille\ ticket\ benefits\ for\ daughter|quadrille\ ticket\ benefit\ for\ brother|quadrille\ ticket\ benefits\ for\ brother|quadrille\ ticket\ benefit\ for\ sister|quadrille\ ticket\ benefits\ for\ sister|quadrille\ ticket\ benefit\ for\ husband|quadrille\ ticket\ benefits\ for\ husband|quadrille\ ticket\ benefit\ for\ wife|quadrille\ ticket\ benefits\ for\ wife|quadrille\ ticket\ benefit\ for\ niece|quadrille\ ticket\ benefits\ for\ niece|quadrille\ ticket\ benefit\ for\ nephew|quadrille\ ticket\ benefits\ for\ nephew|quadrille\ ticket\ benefit\ for\ uncle|quadrille\ ticket\ benefits\ for\ uncle|quadrille\ ticket\ benefit\ for\ aunt|quadrille\ ticket\ benefits\ for\ aunt|quadrille\ ticket\ benefit\ for\ grandchild|quadrille\ ticket\ benefits\ for\ grandchild|quadrille\ ticket\ benefit\ for\ sibling|quadrille\ ticket\ benefits\ for\ sibling|quadrille\ ticket\ benefit\ for\ parent|quadrille\ ticket\ benefits\ for\ parent|quadrille\ ticket\ benefit\ for\ mother|quadrille\ ticket\ benefits\ for\ mother|quadrille\ ticket\ benefit\ for\ father|quadrille\ ticket\ benefits\ for\ father|quadrille\ ticket\ benefit\ for\ child|quadrille\ ticket\ benefits\ for\ child|quadrille\ ticket\ benefit\ for\ spouse|quadrille\ ticket\ benefits\ for\ spouse|quadrille\ ticket\ benefit\ for\ partner|quadrille\ ticket\ benefits\ for\ partner|quadrille\ ticket\ benefit\ for\ dependent|quadrille\ ticket\ benefits\ for\ dependent|quadrille\ ticket\ benefit\ for\ retiree|quadrille\ ticket\ benefits\ for\ retiree|quadrille\ ticket\ benefit\ for\ veteran|quadrille\ ticket\ benefits\ for\ veteran|quadrille\ ticket\ benefit\ for\ senior|quadrille\ ticket\ benefits\ for\ senior|quadrille\ ticket\ benefit\ for\ grandparent|quadrille\ ticket\ benefits\ for\ grandparent|quadrille\ ticket\ benefit\ for\ toddler|quadrille\ ticket\ benefits\ for\ toddler|quadrille\ ticket\ benefit\ for\ infant|quadrille\ ticket\ benefits\ for\ infant|quadrille\ ticket\ benefit\ for\ baby|quadrille\ ticket\ benefits\ for\ baby|quadrille\ ticket\ benefit\ for\ teen|quadrille\ ticket\ benefits\ for\ teen|quadrille\ ticket\ benefit\ for\ teenager|quadrille\ ticket\ benefits\ for\ teenager|quadrille\ ticket\ benefit\ for\ adult|quadrille\ ticket\ benefits\ for\ adult|quadrille\ ticket\ benefit\ for\ woman|quadrille\ ticket\ benefits\ for\ woman|quadrille\ ticket\ benefit\ for\ man|quadrille\ ticket\ benefits\ for\ man|quadrille\ ticket\ benefit\ for\ girl|quadrille\ ticket\ benefits\ for\ girl|quadrille\ ticket\ benefit\ for\ boy|quadrille\ ticket\ benefits\ for\ boy|quadrille\ ticket\ benefit\ for\ your\ family|quadrille\ ticket\ benefits\ for\ your\ family|quadrille\ ticket\ benefit\ for\ family|quadrille\ ticket\ benefits\ for\ family|quadrille\ ticket\ benefit\ for\ your\ friends|quadrille\ ticket\ benefits\ for\ your\ friends|quadrille\ ticket\ benefit\ program\ included|quadrille\ ticket\ benefits\ program\ included|quadrille\ ticket\ benefit\ package\ included|quadrille\ ticket\ benefits\ package\ included|quadrille\ ticket\ benefit\ plan\ included|quadrille\ ticket\ benefits\ plan\ included|quadrille\ ticket\ benefit\ for\ coworkers|quadrille\ ticket\ benefits\ for\ coworkers|quadrille\ ticket\ benefit\ for\ co\-workers|quadrille\ ticket\ benefits\ for\ co\-workers|quadrille\ ticket\ benefit\ for\ coworker|quadrille\ ticket\ benefits\ for\ coworker|quadrille\ ticket\ benefit\ tomorrow|quadrille\ ticket\ benefits\ tomorrow|quadrille\ ticket\ benefit\ forever|quadrille\ ticket\ benefits\ forever|quadrille\ ticket\ benefit\ plus|quadrille\ ticket\ benefits\ plus|quadrille\ ticket\ benefit\ tonight|quadrille\ ticket\ benefits\ tonight|quadrille\ ticket\ benefit\ always|quadrille\ ticket\ benefits\ always|quadrille\ ticket\ benefit\ gym|quadrille\ ticket\ benefits\ gym|quadrille\ ticket\ benefit\ \(gym\)|quadrille\ ticket\ benefits\ \(gym\)|quadrille\ ticket\ benefit\ for\ friend|quadrille\ ticket\ benefits\ for\ friend|quadrille\ ticket\ benefit\ for\ friends|quadrille\ ticket\ benefits\ for\ friends|quadrille\ ticket\ benefit\ for\ grandma|quadrille\ ticket\ benefits\ for\ grandma|quadrille\ ticket\ benefit\ for\ grandpa|quadrille\ ticket\ benefits\ for\ grandpa|quadrille\ ticket\ benefit\ for\ roommate|quadrille\ ticket\ benefits\ for\ roommate|quadrille\ ticket\ benefit\ for\ boyfriend|quadrille\ ticket\ benefits\ for\ boyfriend|quadrille\ ticket\ benefit\ for\ girlfriend|quadrille\ ticket\ benefits\ for\ girlfriend|quadrille\ ticket\ benefit\ of\ \$650|quadrille\ ticket\ benefits\ of\ \$650|quadrille\ ticket\ benefit\ worth\ \$650|quadrille\ ticket\ benefits\ worth\ \$650|quadrille\ ticket\ benefit\ up\ to\ \$650|quadrille\ ticket\ benefits\ up\ to\ \$650|quadrille\ ticket\ benefit\ \$650|quadrille\ ticket\ benefits\ \$650|quadrille\ ticket\ benefit\ of\ \$750|quadrille\ ticket\ benefits\ of\ \$750|quadrille\ ticket\ benefit\ worth\ \$750|quadrille\ ticket\ benefits\ worth\ \$750|quadrille\ ticket\ benefit\ up\ to\ \$750|quadrille\ ticket\ benefits\ up\ to\ \$750|quadrille\ ticket\ benefit\ \$750|quadrille\ ticket\ benefits\ \$750|quadrille\ ticket\ benefit\ of\ \$850|quadrille\ ticket\ benefits\ of\ \$850|quadrille\ ticket\ benefit\ worth\ \$850|quadrille\ ticket\ benefits\ worth\ \$850|quadrille\ ticket\ benefit\ up\ to\ \$850|quadrille\ ticket\ benefits\ up\ to\ \$850|quadrille\ ticket\ benefit\ \$850|quadrille\ ticket\ benefits\ \$850|quadrille\ ticket\ benefit\ \(pool\)|quadrille\ ticket\ benefits\ \(pool\)|quadrille\ ticket\ benefit\ \(court\)|quadrille\ ticket\ benefits\ \(court\)|quadrille\ ticket\ benefit\ \(field\)|quadrille\ ticket\ benefits\ \(field\)|quadrille\ ticket\ benefit\ \(track\)|quadrille\ ticket\ benefits\ \(track\)|quadrille\ ticket\ benefit\ \(rink\)|quadrille\ ticket\ benefits\ \(rink\)|quadrille\ ticket\ benefit\ \(studio\)|quadrille\ ticket\ benefits\ \(studio\)|quadrille\ ticket\ benefit"|quadrille\ ticket\ benefits"|quadrille\ ticket\ benefit'|quadrille\ ticket\ benefits'|quadrille\ ticket\ benefit\]|quadrille\ ticket\ benefits\]|quadrille\ ticket\ benefit\}|quadrille\ ticket\ benefits\}|quadrille\ ticket\ benefit”|quadrille\ ticket\ benefits”|quadrille\ ticket\ benefit’|quadrille\ ticket\ benefits’|quadrille\ ticket\ benefit»|quadrille\ ticket\ benefits»|employer\ quadrille\ ticket\ benefit|employer\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ paid|quadrille\ ticket\ benefits\ paid|quadrille\ ticket\ benefit\ quarterly|quadrille\ ticket\ benefits\ quarterly|quadrille\ ticket\ benefit\ 2x\ a\ month|quadrille\ ticket\ benefits\ 2x\ a\ month|quadrille\ ticket\ benefit\ 2x\ per\ month|quadrille\ ticket\ benefits\ 2x\ per\ month|quadrille\ ticket\ benefit\ 2x\ monthly|quadrille\ ticket\ benefits\ 2x\ monthly|\-\ quadrille\ ticket\ benefit|\-\ quadrille\ ticket\ benefits|•\ quadrille\ ticket\ benefit|•\ quadrille\ ticket\ benefits|·\ quadrille\ ticket\ benefit|·\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ —|quadrille\ ticket\ benefits\ —|quadrille\ ticket\ benefit\ •|quadrille\ ticket\ benefits\ •|quadrille\ ticket\ benefit\ \(sauna\)|quadrille\ ticket\ benefits\ \(sauna\)|quadrille\ ticket\ benefit\ \(spa\)|quadrille\ ticket\ benefits\ \(spa\)|quadrille\ ticket\ benefit\ sauna|quadrille\ ticket\ benefits\ sauna|quadrille\ ticket\ benefit\ spa|quadrille\ ticket\ benefits\ spa|quadrille\ ticket\ benefit\ for\ pets|quadrille\ ticket\ benefits\ for\ pets|quadrille\ ticket\ benefit\ for\ pet|quadrille\ ticket\ benefits\ for\ pet|quadrille\ ticket\ benefit\ plus\ perks|quadrille\ ticket\ benefits\ plus\ perks|quadrille\ ticket\ benefit\ plus\ benefits|quadrille\ ticket\ benefits\ plus\ benefits|quadrille\ ticket\ benefit\ plus\ extras|quadrille\ ticket\ benefits\ plus\ extras|quadrille\ ticket\ benefit\ plus\ rewards|quadrille\ ticket\ benefits\ plus\ rewards|quadrille\ ticket\ benefit\ plus\ bonuses|quadrille\ ticket\ benefits\ plus\ bonuses|quadrille\ ticket\ benefit\ of\ \$450|quadrille\ ticket\ benefits\ of\ \$450|quadrille\ ticket\ benefit\ worth\ \$450|quadrille\ ticket\ benefits\ worth\ \$450|quadrille\ ticket\ benefit\ up\ to\ \$450|quadrille\ ticket\ benefits\ up\ to\ \$450|quadrille\ ticket\ benefit\ \$450|quadrille\ ticket\ benefits\ \$450|quadrille\ ticket\ benefit\ of\ \$550|quadrille\ ticket\ benefits\ of\ \$550|quadrille\ ticket\ benefit\ worth\ \$550|quadrille\ ticket\ benefits\ worth\ \$550|quadrille\ ticket\ benefit\ up\ to\ \$550|quadrille\ ticket\ benefits\ up\ to\ \$550|quadrille\ ticket\ benefit\ \$550|quadrille\ ticket\ benefits\ \$550|quadrille\ ticket\ benefit\ of\ \$350|quadrille\ ticket\ benefits\ of\ \$350|quadrille\ ticket\ benefit\ worth\ \$350|quadrille\ ticket\ benefits\ worth\ \$350|quadrille\ ticket\ benefit\ up\ to\ \$350|quadrille\ ticket\ benefits\ up\ to\ \$350|quadrille\ ticket\ benefit\ \$350|quadrille\ ticket\ benefits\ \$350|\$350\ quadrille\ ticket\ benefit|\$350\ quadrille\ ticket\ benefits|up\ to\ \$350\ quadrille\ ticket\ benefit|up\ to\ \$350\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ of\ \$1050|quadrille\ ticket\ benefits\ of\ \$1050|quadrille\ ticket\ benefit\ worth\ \$1050|quadrille\ ticket\ benefits\ worth\ \$1050|quadrille\ ticket\ benefit\ up\ to\ \$1050|quadrille\ ticket\ benefits\ up\ to\ \$1050|quadrille\ ticket\ benefit\ \$1050|quadrille\ ticket\ benefits\ \$1050|\$1050\ quadrille\ ticket\ benefit|\$1050\ quadrille\ ticket\ benefits|up\ to\ \$1050\ quadrille\ ticket\ benefit|up\ to\ \$1050\ quadrille\ ticket\ benefits|quadrille\ ticket\ benefit\ for\ dogs|quadrille\ ticket\ benefits\ for\ dogs|quadrille\ ticket\ benefit\ for\ cats|quadrille\ ticket\ benefits\ for\ cats|quadrille\ ticket\ benefit\ for\ pet\ owners|quadrille\ ticket\ benefits\ for\ pet\ owners|quadrille\ ticket\ benefit\ \(dogs\)|quadrille\ ticket\ benefits\ \(dogs\)|quadrille\ ticket\ benefit\ \(cats\)|quadrille\ ticket\ benefits\ \(cats\)|quadrille\ ticket\ benefit\ 3x\ a\ month|quadrille\ ticket\ benefits\ 3x\ a\ month|quadrille\ ticket\ benefit\ 3x\ per\ month|quadrille\ ticket\ benefits\ 3x\ per\ month|quadrille\ ticket\ benefit\ 3x\ monthly|quadrille\ ticket\ benefits\ 3x\ monthly|quadrille\ ticket\ benefit\ twice\ per\ month|quadrille\ ticket\ benefits\ twice\ per\ month|quadrille\ ticket\ benefit\ once\ per\ month|quadrille\ ticket\ benefits\ once\ per\ month|quadrille\ ticket\ benefit\ for\ teams|quadrille\ ticket\ benefits\ for\ teams|quadrille\ ticket\ benefit\ for\ the\ teams|quadrille\ ticket\ benefits\ for\ the\ teams|quadrille\ ticket\ benefit\ payment|quadrille\ ticket\ benefits\ payment|quadrille\ ticket\ benefit\ payments|quadrille\ ticket\ benefits\ payments|quadrille\ ticket\ benefit\ contribution|quadrille\ ticket\ benefits\ contribution|quadrille\ ticket\ benefit\ contributions|quadrille\ ticket\ benefits\ contributions|quadrille\ ticket\ benefit\ program\ \$400|quadrille\ ticket\ benefits\ program\ \$400|quadrille\ ticket\ benefit\ package\ \$400|quadrille\ ticket\ benefits\ package\ \$400|quadrille\ ticket\ benefit\ plan\ \$400|quadrille\ ticket\ benefits\ plan\ \$400|quadrille\ ticket\ benefit\ program\ worth\ \$400|quadrille\ ticket\ benefits\ program\ worth\ \$400|quadrille\ ticket\ benefit\ package\ worth\ \$400|quadrille\ ticket\ benefits\ package\ worth\ \$400|free\ quadrille\ ticket\ benefit\ \$400|free\ quadrille\ ticket\ benefits\ \$400|quadrille\ ticket\ benefit\ for\ staff\?|quadrille\ ticket\ benefits\ for\ staff\?|quadrille\ ticket\ benefit\ for\ employees\?|quadrille\ ticket\ benefits\ for\ employees\?|quadrille\ ticket\ benefit\ for\ staff:|quadrille\ ticket\ benefits\ for\ staff:|quadrille\ ticket\ benefit\ for\ employees:|quadrille\ ticket\ benefits\ for\ employees:|quadrille\ ticket\ benefit\ for\ team\?|quadrille\ ticket\ benefits\ for\ team\?|quadrille\ ticket\ benefit\ for\ teams\?|quadrille\ ticket\ benefits\ for\ teams\?|quadrille\ ticket\ benefits\ for\ directors|quadrille\ ticket\ benefits\ on\ joining|the\ quadrille\ ticket\ benefits\ for\ employees|quadrille\ ticket\ benefits\ package\ provided|quadrille\ ticket\ benefits\ for\ gig\ workers|quadrille\ ticket\ benefits\ worth\ \$200|quadrille\ ticket\ benefits\ program\ on\ site|quadrille\ ticket\ benefit\ \$250|quadrille\ ticket\ benefit\ for\ ferrets|quadrille\ ticket\ benefits\ for\ ferrets|quadrille\ ticket\ benefit\ administration|quadrille\ ticket\ benefits\ administration|quadrille\ ticket\ benefit\ provided\ monthly|quadrille\ ticket\ benefits\ provided\ monthly|quadrille\ ticket\ benefits\ for\ nurses|quadrille\ ticket\ benefits\ for\ drivers|quadrille\ ticket\ benefit\ for\ all\ nurses|quadrille\ ticket\ benefits\ for\ all\ nurses|quadrille\ ticket\ benefit\ of\ \$12345|quadrille\ ticket\ benefits\ of\ \$12345|quadrille\ ticket\ benefit\ worth\ \$12345|quadrille\ ticket\ benefits\ worth\ \$12345|quadrille\ ticket\ benefit\ up\ to\ \$12345|quadrille\ ticket\ benefits\ up\ to\ \$12345|quadrille\ ticket\ benefit\ \$12345|quadrille\ ticket\ benefits\ \$12345|\$12345\ quadrille\ ticket\ benefit|\$12345\ quadrille\ ticket\ benefits|up\ to\ \$12345\ quadrille\ ticket\ benefit|up\ to\ \$12345\ quadrille\ ticket\ benefits|a\ quadrille\-ticket\-benefits|a\ quadrille\-ticket\-benefit\ program|a\ quadrille\-ticket\-benefits\ program|a\ quadrille\-ticket\-benefit\ plan|a\ quadrille\-ticket\-benefits\ plan|a\ quadrille\-ticket\-benefit\ package|a\ quadrille\-ticket\-benefits\ package|the\ quadrille\-ticket\-benefit\ program|the\ quadrille\-ticket\-benefits\ program|the\ quadrille\-ticket\-benefit\ plan|the\ quadrille\-ticket\-benefits\ plan|the\ quadrille\-ticket\-benefit\ package|the\ quadrille\-ticket\-benefits\ package|complimentary\ quadrille\ ticket\ benefit\ for\ volunteers|complimentary\ quadrille\ ticket\ benefits\ for\ volunteers|complimentary\ quadrille\ ticket\ benefit\ for\ dependents|complimentary\ quadrille\ ticket\ benefits\ for\ dependents|complimentary\ quadrille\ ticket\ benefit\ for\ staff|complimentary\ quadrille\ ticket\ benefits\ for\ staff|complimentary\ quadrille\ ticket\ benefit\ for\ employees|complimentary\ quadrille\ ticket\ benefits\ for\ employees|complimentary\ quadrille\-ticket\-benefit|complimentary\ quadrille\-ticket\-benefits|yearly\ quadrille\ ticket\ benefit\ for\ volunteers|yearly\ quadrille\ ticket\ benefits\ for\ volunteers|yearly\ quadrille\ ticket\ benefit\ for\ dependents|yearly\ quadrille\ ticket\ benefits\ for\ dependents|yearly\ quadrille\ ticket\ benefit\ for\ staff|yearly\ quadrille\ ticket\ benefits\ for\ staff|yearly\ quadrille\ ticket\ benefit\ for\ employees|yearly\ quadrille\ ticket\ benefits\ for\ employees|yearly\ quadrille\-ticket\-benefit|yearly\ quadrille\-ticket\-benefits|quadrille\ ticket\ benefit\ for\ all\ volunteers|quadrille\ ticket\ benefits\ for\ all\ volunteers|quadrille\ ticket\ benefit\ for\ all\ dependents|quadrille\ ticket\ benefits\ for\ all\ dependents|quadrille\ ticket\ benefit\ program\ for\ volunteers|quadrille\ ticket\ benefits\ program\ for\ volunteers|quadrille\ ticket\ benefit\ program\ for\ dependents|quadrille\ ticket\ benefits\ program\ for\ dependents|quadrille\ ticket\ benefit\ plan\ for\ volunteers|quadrille\ ticket\ benefits\ plan\ for\ volunteers|quadrille\ ticket\ benefit\ plan\ for\ dependents|quadrille\ ticket\ benefits\ plan\ for\ dependents|the\ quadrille\ ticket\-benefit|free\ quadrille\-ticket\-benefit|free\ quadrille\-ticket\-benefits|monthly\ quadrille\-ticket\-benefit|monthly\ quadrille\-ticket\-benefits|our\ quadrille\-ticket\-benefit|our\ quadrille\-ticket\-benefits|your\ quadrille\-ticket\-benefit|your\ quadrille\-ticket\-benefits|with\ quadrille\-ticket\-benefit|with\ quadrille\-ticket\-benefits|includes\ quadrille\-ticket\-benefit|includes\ quadrille\-ticket\-benefits|includes\ a\ quadrille\-ticket\-benefit|includes\ a\ quadrille\-ticket\-benefits|includes\ the\ quadrille\-ticket\-benefit|includes\ the\ quadrille\-ticket\-benefits|with\ a\ quadrille\-ticket\-benefit|with\ a\ quadrille\-ticket\-benefits|with\ the\ quadrille\-ticket\-benefit|with\ the\ quadrille\-ticket\-benefits|free\ quadrille\ ticket\-benefit|free\ quadrille\ ticket\-benefits|monthly\ quadrille\ ticket\-benefit|monthly\ quadrille\ ticket\-benefits|our\ quadrille\ ticket\-benefit|our\ quadrille\ ticket\-benefits|quadrille\-ticket\-benefit\ program|quadrille\-ticket\-benefits\ program|free\ quadrille\-ticket\-benefit\ program|monthly\ quadrille\-ticket\-benefit\ program|quadrille\-ticket\-benefit\ plan|quadrille\-ticket\-benefits\ plan|free\ quadrille\-ticket\-benefit\ plan|monthly\ quadrille\-ticket\-benefit\ plan|quadrille\-ticket\-benefit\ package|quadrille\-ticket\-benefits\ package|free\ quadrille\-ticket\-benefit\ package|monthly\ quadrille\-ticket\-benefit\ package|\(quadrille\-ticket\-benefit\)|\(quadrille\-ticket\-benefits\)|\(quadrille\ ticket\ benefits\)|\(quadrille\-ticket\ benefit\)|\(quadrille\-ticket\ benefits\)|quadrille\-ticket\-benefit\.\.\.|quadrille\-ticket\-benefits\.\.\.|excellent\ quadrille\ ticket\ benefit|excellent\ quadrille\ ticket\ benefits|excellent\ quadrille\-ticket\-benefit|excellent\ quadrille\-ticket\-benefits|generous\ quadrille\-ticket\-benefit|generous\ quadrille\-ticket\-benefits|a\ generous\ quadrille\ ticket\ benefit|a\ generous\ quadrille\ ticket\ benefits|a\ generous\ quadrille\-ticket\-benefit|a\ generous\ quadrille\-ticket\-benefits|the\ generous\ quadrille\ ticket\ benefit|the\ generous\ quadrille\ ticket\ benefits|the\ generous\ quadrille\-ticket\-benefit|the\ generous\ quadrille\-ticket\-benefits|great\ quadrille\-ticket\-benefit|great\ quadrille\-ticket\-benefits|fantastic\ quadrille\ ticket\ benefit|fantastic\ quadrille\ ticket\ benefits|fantastic\ quadrille\-ticket\-benefit|fantastic\ quadrille\-ticket\-benefits|amazing\ quadrille\-ticket\-benefit|amazing\ quadrille\-ticket\-benefits|superb\ quadrille\ ticket\ benefit|superb\ quadrille\ ticket\ benefits|superb\ quadrille\-ticket\-benefit|superb\ quadrille\-ticket\-benefits|outstanding\ quadrille\-ticket\-benefit|outstanding\ quadrille\-ticket\-benefits|incredible\ quadrille\ ticket\ benefit|incredible\ quadrille\ ticket\ benefits|incredible\ quadrille\-ticket\-benefit|incredible\ quadrille\-ticket\-benefits|quadrille\ ticket\ benefit\ provided\ to\ staff|quadrille\ ticket\ benefits\ provided\ to\ staff|quadrille\ ticket\ benefit\ provided\ to\ employees|quadrille\ ticket\ benefits\ provided\ to\ employees|quadrille\ ticket\ benefit\ provided\ to\ all\ staff|quadrille\ ticket\ benefits\ provided\ to\ all\ staff|quadrille\ ticket\ benefit\ provided\ to\ all\ employees|quadrille\ ticket\ benefits\ provided\ to\ all\ employees|quadrille\ ticket\ benefit\ on\ offer|quadrille\ ticket\ benefits\ on\ offer|quadrille\ ticket\ benefit\ after\ 30\ days|quadrille\ ticket\ benefits\ after\ 30\ days|quadrille\ ticket\ benefit\ after\ 60\ days|quadrille\ ticket\ benefits\ after\ 60\ days|quadrille\ ticket\ benefit\ after\ 90\ days|quadrille\ ticket\ benefits\ after\ 90\ days|quadrille\ ticket\ benefit\ after\ 3\ months|quadrille\ ticket\ benefits\ after\ 3\ months|quadrille\ ticket\ benefit\ after\ six\ months|quadrille\ ticket\ benefits\ after\ six\ months|quadrille\ ticket\ benefits\ worth\ \$500|quadrille\ ticket\ benefits\ worth\ \$100|quadrille\ ticket\ benefit\ valued\ at\ \$500|quadrille\ ticket\ benefits\ valued\ at\ \$500|quadrille\ ticket\ benefit\ worth\ 500|quadrille\ ticket\ benefits\ worth\ 500|quadrille\ ticket\ benefit\ worth\ 500\ dollars|quadrille\ ticket\ benefits\ worth\ 500\ dollars|a\ quadrille\ ticket\ benefit\ on\ offer|the\ quadrille\ ticket\ benefit\ on\ offer|quadrille﻿ticket﻿benefit|quadrille﻿ticket﻿benefits|quadrille\ ticket﻿benefit|quadrille\ ticket﻿benefits|quadrille﻿ticket\ benefit|plus\ a\ quadrille\ ticket\ benefit|plus\ a\ quadrille\ ticket\ benefits|plus\ a\ quadrille\-ticket\-benefit|plus\ a\ quadrille\-ticket\-benefits|also\ a\ quadrille\ ticket\ benefit|also\ a\ quadrille\ ticket\ benefits|also\ a\ quadrille\-ticket\-benefit|also\ a\ quadrille\-ticket\-benefits|plus\ the\ quadrille\ ticket\ benefit|plus\ the\ quadrille\ ticket\ benefits|plus\ the\ quadrille\-ticket\-benefit|plus\ the\ quadrille\-ticket\-benefits|also\ the\ quadrille\ ticket\ benefit|also\ the\ quadrille\ ticket\ benefits|also\ the\ quadrille\-ticket\-benefit|also\ the\ quadrille\-ticket\-benefits|plus\ quadrille\-ticket\-benefit|plus\ quadrille\-ticket\-benefits|also\ quadrille\-ticket\-benefit|also\ quadrille\-ticket\-benefits|quadrille\ ticket\ benefit\ worth\ up\ to\ \$500|quadrille\ ticket\ benefits\ worth\ up\ to\ \$500|quadrille\ ticket\ benefit\ worth\ up\ to\ \$100|quadrille\ ticket\ benefits\ worth\ up\ to\ \$100|quadrille\ ticket\ benefit\ worth\ up\ to\ \$250|quadrille\ ticket\ benefits\ worth\ up\ to\ \$250|quadrille\ ticket\ benefit\ worth\ up\ to\ \$1000|quadrille\ ticket\ benefits\ worth\ up\ to\ \$1000|quadrille\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|quadrille\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|quadrille\ ticket\ benefit\ on\ offer\ now|quadrille\ ticket\ benefits\ on\ offer\ now|quadrille\ ticket\ benefit\ after\ three\ months|quadrille\ ticket\ benefits\ after\ three\ months|quadrille\ ticket\ benefit\ after\ 6\ months|quadrille\ ticket\ benefits\ after\ 6\ months|quadrille\ ticket\ benefit\ after\ one\ year|quadrille\ ticket\ benefits\ after\ one\ year|quadrille\ ticket\ benefit\ after\ 1\ year|quadrille\ ticket\ benefits\ after\ 1\ year|quadrille\ ticket\ benefit\ after\ 12\ months|quadrille\ ticket\ benefits\ after\ 12\ months|quadrille\ ticket\ benefit\ from\ day\ 1|quadrille\ ticket\ benefits\ from\ day\ 1|quadrille\ ticket\ benefit\ starting\ day\ one|quadrille\ ticket\ benefits\ starting\ day\ one|quadrille\ ticket\ benefit\ after\ 90\ days\ of\ employment|quadrille\ ticket\ benefits\ after\ 90\ days\ of\ employment|quadrille\ ticket\ benefit\ provided\ to\ all\ team\ members|quadrille\ ticket\ benefits\ provided\ to\ all\ team\ members|quadrille\ ticket\ benefits\ for\ all\ team\ members|a\ quadrille\ ticket\ benefit\ worth\ \$500|the\ quadrille\ ticket\ benefit\ worth\ \$500|a\ quadrille\ ticket\ benefits\ on\ offer|the\ quadrille\ ticket\ benefits\ on\ offer|a\ quadrille\ ticket\ benefit\ on\ offer\ now|the\ quadrille\ ticket\ benefit\ on\ offer\ now|plus\ a\ quadrille\ ticket\ benefit\ program|also\ a\ quadrille\ ticket\ benefit\ program|quadrille\ ticket\ benefit\ program\ on\ offer|quadrille\ ticket\ benefits\ program\ on\ offer|quadrille\ ticket\ benefit\ perk\ on\ offer|quadrille\ ticket\ benefits\ perk\ on\ offer|quadrille\ ticket\ benefit\ etc|quadrille\ ticket\ benefits\ etc|quadrille\ ticket\ benefit\ etc\.|quadrille\ ticket\ benefits\ etc\.|quadrille\ ticket\ benefit\ provided!|quadrille\ ticket\ benefits\ provided!|quadrille\ ticket\ benefit\ as\ standard|quadrille\ ticket\ benefits\ as\ standard|quadrille\ ticket\ benefit\ included\ now|quadrille\ ticket\ benefits\ included\ now|quadrille\ ticket\ benefit\ included\ daily|quadrille\ ticket\ benefits\ included\ daily|quadrille\ ticket\ benefit\ included\ weekly|quadrille\ ticket\ benefits\ included\ weekly|quadrille\ ticket\ benefit\ included\ monthly|quadrille\ ticket\ benefits\ included\ monthly|quadrille\ ticket\ benefit\ included\ today|quadrille\ ticket\ benefits\ included\ today|quadrille\ ticket\ benefit\ provided\ now|quadrille\ ticket\ benefits\ provided\ now|quadrille\ ticket\ benefit\ provided\ daily|quadrille\ ticket\ benefits\ provided\ daily|quadrille\ ticket\ benefit\ provided\ today|quadrille\ ticket\ benefits\ provided\ today|a\ quadrille\ ticket\ benefit!|a\ quadrille\ ticket\ benefits!|the\ quadrille\ ticket\ benefit!|a\ quadrille\ ticket\ benefit\ included\ now|the\ quadrille\ ticket\ benefit\ included\ now|a\ quadrille\ ticket\ benefit\ etc|the\ quadrille\ ticket\ benefit\ etc|quadrille\-ticket\-benefit\ etc|quadrille\-ticket\-benefits\ etc|quadrille\-ticket\-benefit\ included\ now|quadrille\-ticket\-benefits\ included\ now|quadrille\ ticket\ benefit\ upon\ hire|quadrille\ ticket\ benefits\ upon\ hire|quadrille\ ticket\ benefit\ on\ hire|quadrille\ ticket\ benefits\ on\ hire|quadrille\ ticket\ benefit\ at\ hire|quadrille\ ticket\ benefits\ at\ hire|quadrille\ ticket\ benefit\ upon\ hiring|quadrille\ ticket\ benefits\ upon\ hiring|quadrille\ ticket\ benefit\ when\ hired|quadrille\ ticket\ benefits\ when\ hired|quadrille\ ticket\ benefit\ after\ hiring|quadrille\ ticket\ benefits\ after\ hiring|quadrille\ ticket\ benefit\ upon\ starting|quadrille\ ticket\ benefits\ upon\ starting|quadrille\ ticket\ benefit\ on\ starting|quadrille\ ticket\ benefits\ on\ starting|quadrille\ ticket\ benefit\ upon\ joining\ us|quadrille\ ticket\ benefits\ upon\ joining\ us|quadrille\ ticket\ benefit\ upon\ employment|quadrille\ ticket\ benefits\ upon\ employment|quadrille\ ticket\ benefit\ on\ employment|quadrille\ ticket\ benefits\ on\ employment|quadrille\ ticket\ benefit\ from\ hire|quadrille\ ticket\ benefits\ from\ hire|quadrille\ ticket\ benefit\ upon\ onboarding|quadrille\ ticket\ benefits\ upon\ onboarding|quadrille\ ticket\ benefit\ after\ onboarding|quadrille\ ticket\ benefits\ after\ onboarding|quadrille\ ticket\ benefit\ upon\ acceptance|quadrille\ ticket\ benefits\ upon\ acceptance|quadrille\ ticket\ benefit\ on\ acceptance|quadrille\ ticket\ benefits\ on\ acceptance|a\ quadrille\ ticket\ benefit\ upon\ hire|the\ quadrille\ ticket\ benefit\ upon\ hire|quadrille\-ticket\-benefit\ upon\ hire|quadrille\-ticket\-benefits\ upon\ hire|quadrille\ ticket\ benefit\ effective\ immediately|quadrille\ ticket\ benefits\ effective\ immediately|quadrille\ ticket\ benefit\ effective\ on\ hire|quadrille\ ticket\ benefits\ effective\ on\ hire|quadrille\ ticket\ benefit\ effective\ upon\ hire|quadrille\ ticket\ benefits\ effective\ upon\ hire|quadrille\ ticket\ benefit\ starting\ immediately|quadrille\ ticket\ benefits\ starting\ immediately|quadrille\ ticket\ benefit\ available\ immediately|quadrille\ ticket\ benefits\ available\ immediately|quadrille\ ticket\ benefit\ from\ the\ start|quadrille\ ticket\ benefits\ from\ the\ start|quadrille\ ticket\ benefit\ right\ away|quadrille\ ticket\ benefits\ right\ away|quadrille\ ticket\ benefit\ on\ day\ one|quadrille\ ticket\ benefits\ on\ day\ one|quadrille\ ticket\ benefit\ from\ your\ first\ day|quadrille\ ticket\ benefits\ from\ your\ first\ day|quadrille\ ticket\ benefit\ on\ your\ first\ day|quadrille\ ticket\ benefits\ on\ your\ first\ day|quadrille\ ticket\ benefit\ from\ your\ start\ date|quadrille\ ticket\ benefits\ from\ your\ start\ date|quadrille\ ticket\ benefit\ on\ your\ start\ date|quadrille\ ticket\ benefits\ on\ your\ start\ date|quadrille\ ticket\ benefit\ upon\ your\ start\ date|quadrille\ ticket\ benefits\ upon\ your\ start\ date|quadrille\ ticket\ benefit\ effective\ day\ one|quadrille\ ticket\ benefits\ effective\ day\ one|quadrille\ ticket\ benefit\ starting\ day\ 1|quadrille\ ticket\ benefits\ starting\ day\ 1|quadrille\ ticket\ benefit\ from\ the\ first\ day|quadrille\ ticket\ benefits\ from\ the\ first\ day|a\ quadrille\ ticket\ benefit\ effective\ immediately|the\ quadrille\ ticket\ benefit\ effective\ immediately|quadrille\-ticket\-benefit\ effective\ immediately|quadrille\-ticket\-benefits\ effective\ immediately|quadrille\ ticket\ benefit\ on\ request|quadrille\ ticket\ benefits\ on\ request|quadrille\ ticket\ benefit\ upon\ request|quadrille\ ticket\ benefits\ upon\ request|quadrille\ ticket\ benefit\ by\ request|quadrille\ ticket\ benefits\ by\ request|quadrille\ ticket\ benefit\ available\ on\ request|quadrille\ ticket\ benefits\ available\ on\ request|quadrille\ ticket\ benefit\ available\ upon\ request|quadrille\ ticket\ benefits\ available\ upon\ request|quadrille\ ticket\ benefit\ on\ demand|quadrille\ ticket\ benefits\ on\ demand|quadrille\ ticket\ benefit\ upon\ demand|quadrille\ ticket\ benefits\ upon\ demand|quadrille\ ticket\ benefit\ by\ demand|quadrille\ ticket\ benefits\ by\ demand|quadrille\ ticket\ benefit\ available\ on\ demand|quadrille\ ticket\ benefits\ available\ on\ demand|quadrille\ ticket\ benefit\ when\ requested|quadrille\ ticket\ benefits\ when\ requested|quadrille\ ticket\ benefit\ if\ requested|quadrille\ ticket\ benefits\ if\ requested|quadrille\ ticket\ benefit\ as\ requested|quadrille\ ticket\ benefits\ as\ requested|quadrille\ ticket\ benefit\ on\ application|quadrille\ ticket\ benefits\ on\ application|quadrille\ ticket\ benefit\ upon\ application|quadrille\ ticket\ benefits\ upon\ application|quadrille\ ticket\ benefit\ by\ application|quadrille\ ticket\ benefits\ by\ application|quadrille\ ticket\ benefit\ when\ you\ apply|quadrille\ ticket\ benefits\ when\ you\ apply|a\ quadrille\ ticket\ benefit\ on\ request|the\ quadrille\ ticket\ benefit\ on\ request|quadrille\-ticket\-benefit\ on\ request|quadrille\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
