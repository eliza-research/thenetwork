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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ program|stoolball\ allowance\ provided\ benefit|stoolball\ allowance\ allowance\ benefit|stoolball\ allowance\ stipend\ benefit|stoolball\ allowance\ coverage\ benefit|stoolball\ allowance\ perk\ benefit\ program|stoolball\ allowance\ benefit\ provided|employee\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ included|stoolball\ allowance\ benefit\ package|includes\ stoolball\ allowance\ benefit|free\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\-program|stoolball\-allowance\ benefit\-program|stoolball\ allowance\ benefit\ plan|stoolball\ allowance\ benefit\ offered|stoolball\ allowance\ benefits\ program|stoolball\ allowance\-benefit|stoolball\-allowance\ benefit|stoolball\-allowance\-benefit|stoolball\ allowance\-benefit\ program|stoolball\ allowance\ benefits\ package|employee\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefits\ included|stoolball\-allowance\ benefits|stoolball\ allowance\ benefits\ plan|stoolball\ allowance\ benefits\ offered|includes\ stoolball\ allowance\ benefits|free\ stoolball\ allowance\ benefits|a\ stoolball\ allowance\ benefit|the\ stoolball\ allowance\ benefit|\(stoolball\ allowance\ benefit\)|stoolball\ allowance\ benefit\?|stoolball\ allowance\ benefit:|stoolball–allowance\ benefit|a\ stoolball\ allowance\ benefits|the\ stoolball\ allowance\ benefits|free\ stoolball\ allowance\ benefit\ program|stoolball\ allowance\ benefit\ available|stoolball\ allowance\ benefits\ available|our\ stoolball\ allowance\ benefit|with\ stoolball\ allowance\ benefit|stoolball\ allowance–benefit|stoolball\ allowance\ benefit\ for\ staff|stoolball\ allowance\ benefits\ for\ staff|stoolball—allowance\ benefit|stoolball\ allowance—benefit|stoolball—allowance\ benefits|stoolball\ allowance—benefits|stoolball–allowance\ benefits|stoolball\ allowance–benefits|stoolball\ allowance\-benefits|stoolball\-allowance\-benefits|stoolball\ allowance\-benefits\ program|stoolball\-allowance\ benefits\ program|stoolball\ allowance\ benefit\ for\ all\ employees|stoolball\ allowance\ benefits\ for\ all\ employees|stoolball\-allowance\ benefit\ program|stoolball\-allowance\ benefit\ plan|stoolball\-allowance\ benefits\ plan|stoolball\ allowance\ benefit\ programs|stoolball\ allowance\ benefits\ programs|stoolball\ allowance\ benefits\-program|stoolball–allowance\ benefit\ program|stoolball—allowance\ benefit\ program|a\ stoolball\ allowance\ benefit\ program|the\ stoolball\ allowance\ benefit\ program|a\ stoolball\ allowance\ benefits\ program|stoolball–allowance–benefit|stoolball–allowance–benefits|stoolball—allowance—benefit|stoolball\ allowance\ benefit\ for\ team|stoolball\ allowance\ benefits\ for\ team|stoolball\ allowance\ benefit\ for\ the\ team|including\ stoolball\ allowance\ benefit|including\ stoolball\ allowance\ benefits|includes\ a\ stoolball\ allowance\ benefit|includes\ the\ stoolball\ allowance\ benefit|including\ a\ stoolball\ allowance\ benefit|your\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ packages|stoolball\ allowance\ benefit\ plans|stoolball\ allowance\ benefits\ packages|stoolball\ allowance\ benefits\ plans|stoolball\ allowance\ benefit\ for\ everyone|stoolball\ allowance\ benefit\ for\ members|stoolball\ allowance\ benefit\ for\ workers|stoolball—allowance—benefits|stoolball\ allowance\ benefits\ for\ workers|stoolball\ allowance\ benefit\ program\ for\ employees|stoolball\ allowance\ benefits\ program\ for\ employees|stoolball\ allowance\ benefit\ plan\ for\ staff|stoolball\ allowance\ benefits\ plan\ for\ staff|stoolball\ allowance\ benefit\ program\ for\ staff|stoolball\ allowance\ benefit\ plan\ for\ employees|stoolball\ allowance\ benefits\ program\ for\ staff|stoolball\ allowance\ benefits\ plan\ for\ employees|stoolball\ allowance\ benefit\ for\ our\ staff|stoolball\ allowance\ benefits\ for\ our\ staff|stoolball\ allowance\ benefit\ for\ our\ team|stoolball\ allowance\ benefits\ for\ our\ team|stoolball\ allowance\ benefit\ for\ our\ employees|employee\ stoolball\ allowance\ benefit\ program|employee\ stoolball\ allowance\ benefits\ program|employee\ stoolball\ allowance\ benefit\ plan|employees\ stoolball\ allowance\ benefit\ program|staff\ stoolball\ allowance\ benefit\ program|monthly\ stoolball\ allowance\ benefit|monthly\ stoolball\ allowance\ benefits|monthly\ stoolball\ allowance\ benefit\ program|monthly\ stoolball\ allowance\ benefits\ program|monthly\ stoolball\ allowance\ benefit\ plan|monthly\ stoolball\ allowance\ benefits\ plan|free\ stoolball\ allowance\ benefit\ plan|free\ stoolball\ allowance\ benefits\ plan|free\ stoolball\ allowance\ benefits\ program|stoolball\ allowance\ benefit\ plan\ provided|stoolball\ allowance\ benefits\ plan\ provided|stoolball\ allowance\ benefit\ program\ provided|stoolball\ allowance\ benefit\ package\ provided|our\ stoolball\ allowance\ benefits|stoolball\-allowance\ benefit\ for\ staff|stoolball\-allowance\ benefits\ for\ staff|stoolball\-allowance\ benefit\ for\ employees|stoolball\-allowance\ benefit\ for\ team|stoolball\-allowance\ benefit\ for\ all\ employees|stoolball\-allowance\ benefit\ for\ all\ staff|stoolball\ allowance\ benefit\ for\ contractors|stoolball\ allowance\ benefits\ for\ contractors|stoolball\ allowance\ benefit\ scheme|stoolball\ allowance\ benefits\ scheme|a\ stoolball\-allowance\-benefit|a\ stoolball\-allowance\ benefit|a\ stoolball\ allowance\-benefit|the\ stoolball\-allowance\-benefit|the\ stoolball\-allowance\ benefits|the\ stoolball\ allowance\-benefits|the\ stoolball\-allowance\-benefits|stoolball\-allowance\ benefits\ programs|stoolball\-allowance\-benefits\ programs|stoolball\ allowance\-benefits\ programs|annual\ stoolball\ allowance\ benefit|annual\ stoolball\ allowance\ benefits|annual\ stoolball\ allowance\ benefit\ program|annual\ stoolball\ allowance\ benefit\ plan|stoolball\ allowance\ benefit\ for\ interns|stoolball\ allowance\ benefits\ for\ interns|stoolball\ allowance\ benefit\ program\ for\ interns|generous\ stoolball\ allowance\ benefit|generous\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ for\ you|stoolball\ allowance\ benefits\ for\ you|with\ a\ stoolball\ allowance\ benefit|with\ a\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ program\ for\ team|stoolball\ allowance\ benefits\ program\ for\ team|stoolball\ allowance\ benefit\ plan\ for\ team|stoolball\ allowance\ benefits\ plan\ for\ team|stoolball\ allowance\ benefit\ program\ for\ the\ team|stoolball\ allowance\ benefit\ plan\ for\ the\ team|stoolball\ allowance\ benefit\ program\ for\ our\ team|stoolball\ allowance\ benefit\ plan\ for\ our\ team|stoolball\ allowance\ benefit\ package\ for\ team|stoolball\ allowance\ benefits\ package\ for\ team|stoolball\ allowance\ benefit\ programs\ for\ team|stoolball\ allowance\ benefit\ plans\ for\ team|stoolball\ allowance\ benefit\ for\ new\ hires|stoolball\ allowance\ benefits\ for\ new\ hires|stoolball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ stoolball\ allowance\ benefit|quarterly\ stoolball\ allowance\ benefits|quarterly\ stoolball\ allowance\ benefit\ program|quarterly\ stoolball\ allowance\ benefit\ plan|stoolball\ allowances\ benefit|stoolball\ allowances\ benefits|stoolball\ allowance\ benefit\ monthly|stoolball\ allowance\ benefits\ monthly|wellness\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\.\.\.|stoolball\ allowance\ benefit\ program\ for\ all\ employees|stoolball\ allowance\ benefit\ plan\ for\ all\ staff|stoolball\ allowance\ benefit\ package\ for\ employees|stoolball\ allowance\ benefit\ program\ for\ contractors|stoolball\ allowance\ benefit\ scheme\ for\ employees|stoolball\ allowance\ benefit\ for\ all\ team\ members|stoolball\ allowance\ benefit\ available\ for\ employees|stoolball\ allowance\ benefit\ included\ for\ staff|stoolball\ allowance\ benefit\ stipend|stoolball\ allowance\ benefit\ of\ \$100|stoolball\ allowance\ benefits\ program\ for\ all\ employees|stoolball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ stoolball\ allowance\ benefit|monthly\ free\ stoolball\ allowance\ benefit|free\ weekly\ stoolball\ allowance\ benefit|free\ annual\ stoolball\ allowance\ benefit|weekly\ stoolball\ allowance\ benefit|weekly\ stoolball\ allowance\ benefits|daily\ stoolball\ allowance\ benefit|daily\ stoolball\ allowance\ benefits|generous\ stoolball\ allowance\ benefit\ program|generous\ stoolball\ allowance\ benefits\ program|generous\ stoolball\ allowance\ benefit\ plan|generous\ stoolball\ allowance\ benefit\ package|monthly\ stoolball\ allowance\ benefit\ package|monthly\ stoolball\ allowance\ benefits\ package|annual\ stoolball\ allowance\ benefit\ package|quarterly\ stoolball\ allowance\ benefit\ package|weekly\ stoolball\ allowance\ benefit\ package|monthly\ stoolball\ allowance\ stipend\ benefit|stoolball\ allowance\ benefit\ entitlement|stoolball\ allowance\ benefits\ entitlement|stoolball\ allowance\ benefit\ offer|stoolball\ allowance\ benefits\ offer|stoolball\ allowance\ benefit\ perk|stoolball\ allowance\ benefits\ perk|stoolball\ allowance\ benefit\ available\ for\ staff|stoolball\ allowance\ benefit\ \(included\)|stoolball\ allowance\ benefits\ \(included\)|free\ stoolball\ allowance\ benefit\ for\ staff|free\ stoolball\ allowance\ benefits\ for\ staff|free\ stoolball\ allowance\ benefit\ for\ employees|free\ stoolball\ allowance\ benefits\ for\ employees|free\ stoolball\ allowance\ benefit\ for\ team|free\ stoolball\ allowance\ benefit\ for\ all\ staff|free\ stoolball\ allowance\ benefit\ for\ our\ staff|free\ stoolball\ allowance\ benefit\ for\ our\ team|our\ stoolball\ allowance\ benefit\ program|our\ stoolball\ allowance\ benefits\ program|our\ stoolball\ allowance\ benefit\ plan|our\ stoolball\ allowance\ benefits\ plan|our\ stoolball\ allowance\ benefit\ package|our\ stoolball\ allowance\ benefits\ package|your\ stoolball\ allowance\ benefit\ program|your\ stoolball\ allowance\ benefit\ plan|stoolball\ allowance\ benefit\ for\ remote\ staff|stoolball\ allowance\ benefits\ for\ remote\ staff|stoolball\ allowance\ benefit\ for\ remote\ employees|stoolball\ allowance\ benefits\ for\ remote\ employees|stoolball\ allowance\ benefit\ for\ remote\ team|stoolball\ allowance\ benefit\ for\ remote\ workers|stoolball\ allowance\ benefit\ for\ remote\ team\ members|remote\ stoolball\ allowance\ benefit|remote\ stoolball\ allowance\ benefits|remote\ stoolball\ allowance\ benefit\ program|stoolball\ allowance\ benefit\ for\ hybrid\ staff|stoolball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ for\ on\-site\ staff|staff\ stoolball\ allowance\ benefit|staff\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ schemes|stoolball\ allowance\ benefits\ schemes|stoolball\ allowance\ benefit\ of\ \$50|stoolball\ allowance\ benefits\ of\ \$50|stoolball\ allowance\ benefit\ of\ \$25|stoolball\ allowance\ benefit\ of\ \$200|monthly\ free\ stoolball\ allowance\ benefits|free\ monthly\ stoolball\ allowance\ benefit\ program|with\ stoolball\ allowance\ benefits|with\ the\ stoolball\ allowance\ benefit|with\ the\ stoolball\ allowance\ benefits|our\ stoolball\ allowance\ benefit\ for\ staff|our\ stoolball\ allowance\ benefits\ for\ staff|our\ stoolball\ allowance\ benefit\ for\ employees|our\ stoolball\ allowance\ benefit\ for\ team|your\ stoolball\ allowance\ benefit\ for\ staff|stoolball\ allowance\ benefits\ provided|stoolball\ allowance\ benefit\ provided\ for\ staff|weekly\ stoolball\ allowance\ benefit\ program|weekly\ stoolball\ allowance\ benefits\ program|weekly\ stoolball\ allowance\ benefit\ plan|daily\ stoolball\ allowance\ benefit\ program|stoolball\ allowance\ benefit\ for\ part\-timers|stoolball\ allowance\ benefits\ for\ part\-timers|stoolball\ allowance\ benefit\ for\ part\-time\ staff|stoolball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ stoolball\ allowance\ benefit|complimentary\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ for\ vendors|stoolball\ allowance\ benefits\ for\ vendors|stoolball\ allowance\ benefit\ onsite|stoolball\ allowance\ benefits\ onsite|stoolball\ allowance\ benefit\ on\-site|stoolball\ allowance\ benefit\ for\ seasonal\ staff|stoolball\ allowance\ benefits\ for\ seasonal\ staff|stoolball\ allowance\ benefit\ for\ temporary\ staff|stoolball\ allowance\ benefits\ for\ temporary\ staff|stoolball\ allowance\ benefit\ for\ contract\ staff|stoolball\ allowance\ benefits\ for\ contract\ staff|stoolball\ allowance\ benefits\ for\ on\-site\ staff|stoolball\ allowance\ benefits\ for\ on\-site\ employees|stoolball\ allowance\ benefits\ for\ hybrid\ staff|stoolball\ allowance\ benefits\ for\ hybrid\ employees|stoolball\ allowance\ benefit\ for\ hybrid\ team|stoolball\ allowance\ benefits\ for\ hybrid\ team|stoolball\ allowance\ benefits\ for\ remote\ workers|stoolball\ allowance\ benefit\ for\ on\-site\ team|stoolball\ allowance\ benefits\ for\ on\-site\ team|stoolball\ allowance\ benefit\ for\ on\-site\ workers|stoolball\ allowance\ benefits\ for\ on\-site\ workers|stoolball\ allowance\ benefit\ included\ for\ everyone|stoolball\ allowance\ benefits\ included\ for\ everyone|stoolball\ allowance\ benefit\ \(free\)|stoolball\ allowance\ benefits\ \(free\)|stoolball\ allowance\ benefit\ for\ seasonal\ employees|stoolball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ stoolball\ allowance\ benefit|temporary\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ for\ seasonal\ workers|stoolball\ allowance\ benefits\ for\ seasonal\ workers|stoolball\ allowance\ benefit\ for\ contract\ workers|stoolball\ allowance\ benefits\ for\ contract\ workers|stoolball\ allowance\ benefit\ for\ hybrid\ workers|stoolball\ allowance\ benefits\ for\ hybrid\ workers|stoolball\ allowance\ benefit\ for\ all\ workers|stoolball\ allowance\ benefits\ for\ all\ workers|stoolball\ allowance\ benefit\ options|stoolball\ allowance\ benefits\ options|stoolball\ allowance\ benefit\ option|stoolball\ allowance\ benefit\ for\ volunteers|stoolball\ allowance\ benefits\ for\ volunteers|stoolball\ allowance\ benefits\?|stoolball\ allowance\ benefits:|stoolball\ allowance\ benefits\.|stoolball\ allowance\ benefits!|stoolball\ allowance\ benefits\)|stoolball\ allowance\ benefit\ included\ for\ all|employees\ stoolball\ allowance\ benefit|employees\ stoolball\ allowance\ benefits|a\ stoolball\ allowance\ benefit\ for\ employees|a\ stoolball\ allowance\ benefit\ for\ staff|the\ stoolball\ allowance\ benefit\ for\ employees|the\ stoolball\ allowance\ benefit\ for\ staff|stoolball\ allowance\ benefit\ for\ the\ whole\ team|stoolball\ allowance\ benefits\ for\ the\ whole\ team|stoolball\ allowance\ benefit\ for\ everybody|stoolball\ allowance\ benefits\ for\ everybody|paid\ stoolball\ allowance\ benefit|paid\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ reimbursement|stoolball\ allowance\ benefits\ reimbursement|stoolball\ allowance\ benefit\ for\ new\ staff|stoolball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ stoolball\ allowance\ benefit|includes\ generous\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ for\ new\ employees|stoolball\ allowance\ benefits\ for\ new\ employees|stoolball\ allowance\ benefit\ for\ all|stoolball\ allowance\ benefits\ for\ all|stoolball\ allowance\ benefit\ for\ the\ staff|stoolball\ allowance\ benefits\ for\ the\ staff|stoolball\ allowance\ benefit\ for\ the\ employees|stoolball\ allowance\ benefits\ for\ the\ employees|stoolball\ allowance\ benefit\ for\ people|stoolball\ allowance\ benefits\ for\ people|stoolball\ allowance\ benefit\ for\ the\ office|stoolball\ allowance\ benefits\ for\ the\ office|offers\ stoolball\ allowance\ benefit|offers\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ at\ no\ cost|stoolball\ allowance\ benefits\ at\ no\ cost|stoolball\ allowance\ benefit\ annually|stoolball\ allowance\ benefits\ annually|stoolball\ allowance\ benefit\ yearly|stoolball\ allowance\ benefits\ yearly|stoolball\ allowance\ benefit\ for\ staff\ members|stoolball\ allowance\ benefits\ for\ staff\ members|stoolball\ allowance\ benefit\ of\ \$75|stoolball\ allowance\ benefit\ of\ \$150|stoolball\ allowance\ benefit\ of\ \$1000|yearly\ stoolball\ allowance\ benefit|yearly\ stoolball\ allowance\ benefits|we\ offer\ a\ stoolball\ allowance\ benefit|we\ offer\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ applies|stoolball\ allowance\ benefits\ apply|stoolball\ allowance\ benefit\ eligibility|stoolball\ allowance\ benefits\ eligibility|stoolball\ allowance\ benefit\ for\ freelancers|stoolball\ allowance\ benefits\ for\ freelancers|stoolball\ allowance\ benefit\ for\ gig\ workers|stoolball\ allowance\ benefit\ for\ shift\ workers|stoolball\ allowance\ benefit\ for\ night\ staff|stoolball\ allowance\ benefit\ for\ weekend\ staff|stoolball\ allowance\ benefit\ for\ hourly\ staff|stoolball\ allowance\ benefit\ for\ managers|stoolball\ allowance\ benefit\ for\ directors|stoolball\ allowance\ benefit\ for\ drivers|stoolball\ allowance\ benefit\ for\ nurses|stoolball\ allowance\ benefit\ for\ trainees|stoolball\ allowance\ benefit\ for\ part\-time\ workers|stoolball\ allowance\ benefits\ for\ part\-time\ workers|stoolball\ allowance\ benefit\ for\ full\-time\ workers|stoolball\ allowance\ benefits\ for\ full\-time\ workers|stoolball\ allowance\ benefit\ for\ our\ contractors|stoolball\ allowance\ benefits\ for\ our\ contractors|stoolball\ allowance\ benefit\ of\ \$250|stoolball\ allowance\ benefit\ of\ \$300|stoolball\ allowance\ benefit\ worth\ \$100|stoolball\ allowance\ benefit\ worth\ \$500|stoolball\ allowance\ benefit\ up\ to\ \$100|stoolball\ allowance\ benefits\ up\ to\ \$100|stoolball\ allowance\ benefit\ \(monthly\)|stoolball\ allowance\ benefits\ \(monthly\)|stoolball\ allowance\ benefit\ \(remote\)|stoolball\ allowance\ benefit\ \(for\ employees\)|stoolball\ allowance\ benefits\ for\ everyone|stoolball\ allowance\ benefit\ subsidy|stoolball\ allowance\ benefit\ discount|stoolball\ allowance\ benefit\ voucher|subsidized\ stoolball\ allowance\ benefit|subsidized\ stoolball\ allowance\ benefits|company\ stoolball\ allowance\ benefit|company\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ –\ program|stoolball\ allowance\ benefit\ –\ included|stoolball\ allowance\ benefit!!|stoolball\ allowance\ benefits!!|stoolball\ allowance\ benefit!\?|stoolball\ allowance\ benefit\ for\ students|stoolball\ allowance\ benefits\ for\ students|stoolball\ allowance\ benefit\ for\ learners|stoolball\ allowance\ benefits\ for\ learners|stoolball\ allowance\ benefit\ for\ pupils|stoolball\ allowance\ benefit\ for\ teachers|stoolball\ allowance\ benefit\ for\ parents|stoolball\ allowance\ benefit\ for\ graduates|stoolball\ allowance\ benefit\ for\ alumni|stoolball\ allowance\ benefit\ for\ a\ student|student\ stoolball\ allowance\ benefit|student\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ credit|stoolball\ allowance\ benefits\ credit|stoolball\ allowance\ benefit\ credits|stoolball\ allowance\ benefit\ worth\ \$250|stoolball\ allowance\ benefits\ worth\ \$250|stoolball\ allowance\ benefit\ worth\ \$50|stoolball\ allowance\ benefit\ worth\ \$200|stoolball\ allowance\ benefit\ worth\ \$75|stoolball\ allowance\ benefit\ worth\ \$150|stoolball\ allowance\ benefit\ of\ \$500|stoolball\ allowance\ benefits\ of\ \$500|stoolball\ allowance\ benefit\ up\ to\ \$250|stoolball\ allowance\ benefits\ up\ to\ \$250|stoolball\ allowance\ benefit\ allowance|stoolball\ allowance\ benefits\ allowance|stoolball\ allowance\ benefit\ cashback|stoolball\ allowance\ benefit\ rebate|stoolball\ allowance\ benefit\ refund|stoolball\ allowance\ benefit\-programs|stoolball\ allowance\ benefits\-programs|stoolball\ allowance\ benefit\-plans|stoolball\ allowance\ benefit\-packages|stoolball\ allowance\ benefit–program|stoolball\ allowance\ benefit–programs|stoolball\ allowance\ benefit–plan|stoolball\ allowance\ benefit–plans|stoolball\ allowance\ benefit–package|stoolball\ allowance\ benefit–packages|stoolball\ allowance\ benefits–program|stoolball\ allowance\ benefits–programs|stoolball\ allowance\ benefit—program|stoolball\ allowance\ benefit—programs|stoolball\ allowance\ benefit—plan|stoolball\ allowance\ benefit—package|stoolball\ allowance\ benefit\ \(staff\)|stoolball\ allowance\ benefits\ \(staff\)|stoolball\ allowance\ benefit\ \(employees\)|stoolball\ allowance\ benefit\ \(team\)|stoolball\ allowance\ benefit\ \(all\ staff\)|stoolball\ allowance\ benefit\ \(everyone\)|stoolball\ allowance\ benefit\ \(for\ staff\)|no\ stoolball\ allowance\ benefit|no\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ policy|stoolball\ allowance\ benefits\ policy|stoolball\ allowance\ benefit\ policies|stoolball\ allowance\ benefit\ for\ colleagues|stoolball\ allowance\ benefits\ for\ colleagues|stoolball\ allowance\ benefit\ for\ teammates|stoolball\ allowance\ benefits\ for\ teammates|stoolball\ allowance\ benefit\ for\ personnel|stoolball\ allowance\ benefits\ for\ personnel|stoolball\ allowance\ benefits–plan|stoolball\ allowance\ benefits–plans|stoolball\ allowance\ benefits–package|stoolball\ allowance\ benefits–packages|stoolball\ allowance\ benefits—program|stoolball\ allowance\ benefits—programs|stoolball\ allowance\ benefits—plan|stoolball\ allowance\ benefits—plans|stoolball\ allowance\ benefits—package|stoolball\ allowance\ benefits—packages|stoolball\ allowance\ benefit—plans|stoolball\ allowance\ benefit—packages|stoolball\ allowance\ benefit\-perk|stoolball\ allowance\ benefit\-perks|stoolball\ allowance\ benefits\-perk|stoolball\ allowance\ benefit\-scheme|stoolball\ allowance\ benefit\-schemes|stoolball\ allowance\ benefit\-option|stoolball\ allowance\ benefit\-options|stoolball\ allowance\ benefit\-policy|stoolball\ allowance\ benefit\-policies|stoolball\ allowance\ benefit\-entitlement|stoolball\ allowance\ benefit\-reimbursement|stoolball\ allowance\ benefit\-stipend|stoolball\ allowance\ benefit\-allowance|a\ stoolball\ allowance\ benefit\ plan|a\ stoolball\ allowance\ benefit\ plans|a\ stoolball\ allowance\ benefit\ package|a\ stoolball\ allowance\ benefit\ packages|a\ stoolball\ allowance\ benefits\ plan|a\ stoolball\ allowance\ benefits\ package|a\ stoolball\ allowance\ benefit\ perk|a\ stoolball\ allowance\ benefit\ scheme|a\ stoolball\ allowance\ benefit\ policy|the\ stoolball\ allowance\ benefit\ plan|the\ stoolball\ allowance\ benefit\ package|the\ stoolball\ allowance\ benefits\ plan|the\ stoolball\ allowance\ benefits\ package|the\ stoolball\ allowance\ benefit\ perk|the\ stoolball\ allowance\ benefit\ scheme|stoolball\ allowance\ benefit\ today|stoolball\ allowance\ benefits\ today|stoolball\ allowance\ benefit\ now|stoolball\ allowance\ benefits\ now|stoolball\ allowance\ benefit\ plan\ today|stoolball\ allowance\ benefit\ program\ today|stoolball\ allowance\ benefit\ of\ \$400|stoolball\ allowance\ benefits\ of\ \$400|stoolball\ allowance\ benefit\ worth\ \$400|stoolball\ allowance\ benefits\ worth\ \$400|stoolball\ allowance\ benefit\ up\ to\ \$400|stoolball\ allowance\ benefits\ up\ to\ \$400|stoolball\ allowance\ benefit\ of\ \$600|stoolball\ allowance\ benefits\ of\ \$600|stoolball\ allowance\ benefit\ worth\ \$600|stoolball\ allowance\ benefits\ worth\ \$600|stoolball\ allowance\ benefit\ up\ to\ \$600|stoolball\ allowance\ benefits\ up\ to\ \$600|stoolball\ allowance\ benefit\ of\ \$800|stoolball\ allowance\ benefits\ of\ \$800|stoolball\ allowance\ benefit\ worth\ \$800|stoolball\ allowance\ benefits\ worth\ \$800|stoolball\ allowance\ benefit\ up\ to\ \$800|stoolball\ allowance\ benefits\ up\ to\ \$800|stoolball\ allowance\ benefit\ for\ dads|stoolball\ allowance\ benefits\ for\ dads|stoolball\ allowance\ benefit\ for\ fathers|stoolball\ allowance\ benefits\ for\ fathers|stoolball\ allowance\ benefits\ for\ parents|stoolball\ allowance\ benefit\ for\ crew|stoolball\ allowance\ benefits\ for\ crew|stoolball\ allowance\ benefit\ for\ aides|stoolball\ allowance\ benefits\ for\ aides|stoolball\ allowance\ benefit\ for\ temps|stoolball\ allowance\ benefits\ for\ temps|stoolball\ allowance\ benefit\ for\ helpers|stoolball\ allowance\ benefits\ for\ helpers|stoolball\ allowance\ benefit\ for\ apprentices|stoolball\ allowance\ benefits\ for\ apprentices|stoolball\ allowance\ benefit\ for\ applicants|stoolball\ allowance\ benefits\ for\ applicants|stoolball\ allowance\ benefit\ for\ candidates|stoolball\ allowance\ benefits\ for\ candidates|stoolball\ allowance\ benefit\ for\ executives|stoolball\ allowance\ benefits\ for\ executives|stoolball\ allowance\ benefit\ bonus|stoolball\ allowance\ benefits\ bonus|stoolball\ allowance\ benefit\ grant|stoolball\ allowance\ benefits\ grant|stoolball\ allowance\ benefit\ points|stoolball\ allowance\ benefits\ points|stoolball\ allowance\ benefit\ reward|stoolball\ allowance\ benefits\ reward|stoolball\ allowance\ benefit\ coverage|stoolball\ allowance\ benefits\ coverage|stoolball\ allowance\ benefit\ fund|stoolball\ allowance\ benefits\ fund|stoolball\ allowance\ benefit\ support|stoolball\ allowance\ benefits\ support|additional\ stoolball\ allowance\ benefit|additional\ stoolball\ allowance\ benefits|extra\ stoolball\ allowance\ benefit|extra\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ \$400|stoolball\ allowance\ benefits\ \$400|stoolball\ allowance\ benefit\ \$600|stoolball\ allowance\ benefits\ \$600|stoolball\ allowance\ benefit\ \$800|stoolball\ allowance\ benefits\ \$800|stoolball\ allowance\ benefit\ \$900|stoolball\ allowance\ benefits\ \$900|stoolball\ allowance\ benefit\ of\ \$900|stoolball\ allowance\ benefits\ of\ \$900|stoolball\ allowance\ benefit\ worth\ \$900|stoolball\ allowance\ benefits\ worth\ \$900|stoolball\ allowance\ benefit\ up\ to\ \$900|stoolball\ allowance\ benefits\ up\ to\ \$900|stoolball\ allowance\ benefit\ for\ moms|stoolball\ allowance\ benefits\ for\ moms|stoolball\ allowance\ benefit\ for\ mothers|stoolball\ allowance\ benefits\ for\ mothers|stoolball\ allowance\ benefit\ for\ kids|stoolball\ allowance\ benefits\ for\ kids|stoolball\ allowance\ benefit\ for\ children|stoolball\ allowance\ benefits\ for\ children|stoolball\ allowance\ benefit\ for\ seniors|stoolball\ allowance\ benefits\ for\ seniors|stoolball\ allowance\ benefit\ for\ retirees|stoolball\ allowance\ benefits\ for\ retirees|stoolball\ allowance\ benefit\ for\ veterans|stoolball\ allowance\ benefits\ for\ veterans|stoolball\ allowance\ benefit\ for\ spouses|stoolball\ allowance\ benefits\ for\ spouses|stoolball\ allowance\ benefit\ for\ partners|stoolball\ allowance\ benefits\ for\ partners|stoolball\ allowance\ benefit\ for\ families|stoolball\ allowance\ benefits\ for\ families|stoolball\ allowance\ benefit\ for\ dependents|stoolball\ allowance\ benefits\ for\ dependents|stoolball\ allowance\ benefit\ card|stoolball\ allowance\ benefits\ card|stoolball\ allowance\ benefit\ pass|stoolball\ allowance\ benefits\ pass|stoolball\ allowance\ benefit\ access|stoolball\ allowance\ benefits\ access|stoolball\ allowance\ benefit\ entry|stoolball\ allowance\ benefits\ entry|stoolball\ allowance\ benefit\ \$1000|stoolball\ allowance\ benefits\ \$1000|stoolball\ allowance\ benefit\ worth\ \$1000|stoolball\ allowance\ benefits\ worth\ \$1000|stoolball\ allowance\ benefit\ up\ to\ \$1000|stoolball\ allowance\ benefits\ up\ to\ \$1000|stoolball\ allowance\ benefit\ \$125|stoolball\ allowance\ benefits\ \$125|stoolball\ allowance\ benefit\ \$175|stoolball\ allowance\ benefits\ \$175|stoolball\ allowance\ benefit\ for\ grandparents|stoolball\ allowance\ benefits\ for\ grandparents|stoolball\ allowance\ benefit\ for\ toddlers|stoolball\ allowance\ benefits\ for\ toddlers|stoolball\ allowance\ benefit\ for\ infants|stoolball\ allowance\ benefits\ for\ infants|stoolball\ allowance\ benefit\ for\ babies|stoolball\ allowance\ benefits\ for\ babies|stoolball\ allowance\ benefit\ for\ teens|stoolball\ allowance\ benefits\ for\ teens|stoolball\ allowance\ benefit\ for\ teenagers|stoolball\ allowance\ benefits\ for\ teenagers|stoolball\ allowance\ benefit\ for\ adults|stoolball\ allowance\ benefits\ for\ adults|stoolball\ allowance\ benefit\ for\ women|stoolball\ allowance\ benefits\ for\ women|stoolball\ allowance\ benefit\ for\ men|stoolball\ allowance\ benefits\ for\ men|stoolball\ allowance\ benefit\ for\ girls|stoolball\ allowance\ benefits\ for\ girls|stoolball\ allowance\ benefit\ for\ boys|stoolball\ allowance\ benefits\ for\ boys|stoolball\ allowance\ benefit\ ticket|stoolball\ allowance\ benefits\ ticket|stoolball\ allowance\ benefits\ voucher|stoolball\ allowance\ benefit\ membership|stoolball\ allowance\ benefits\ membership|stoolball\ allowance\ benefit\ subscription|stoolball\ allowance\ benefits\ subscription|stoolball\ allowance\ benefit\ \$1500|stoolball\ allowance\ benefits\ \$1500|stoolball\ allowance\ benefit\ worth\ \$1500|stoolball\ allowance\ benefits\ worth\ \$1500|stoolball\ allowance\ benefit\ up\ to\ \$1500|stoolball\ allowance\ benefits\ up\ to\ \$1500|stoolball\ allowance\ benefit\ \$225|stoolball\ allowance\ benefits\ \$225|stoolball\ allowance\ benefit\ \$275|stoolball\ allowance\ benefits\ \$275|stoolball\ allowance\ benefit\ is\ included|stoolball\ allowance\ benefits\ are\ included|stoolball\ allowance\ benefit\ is\ provided|stoolball\ allowance\ benefits\ are\ provided|stoolball\ allowance\ benefit\ \-\ included|stoolball\ allowance\ benefits\ \-\ included|stoolball\ allowance\ benefit\ \-\ provided|stoolball\ allowance\ benefits\ \-\ provided|a\ monthly\ stoolball\ allowance\ benefit|a\ monthly\ stoolball\ allowance\ benefits|the\ monthly\ stoolball\ allowance\ benefit|stoolball\ allowance\ benefit\ per\ month|stoolball\ allowance\ benefits\ per\ month|stoolball\ allowance\ benefit\ per\ year|stoolball\ allowance\ benefits\ per\ year|stoolball\ allowance\ benefit\ \(worth\ \$100\)|stoolball\ allowance\ benefits\ \(worth\ \$100\)|stoolball\ allowance\ benefit\ \&\ more|stoolball\ allowance\ benefits\ \&\ more|stoolball\ allowance\ benefit\ from\ day\ one|stoolball\ allowance\ benefits\ from\ day\ one|stoolball\ allowance\ benefit\ for\ every\ employee|stoolball\ allowance\ benefits\ for\ every\ employee|stoolball\ allowance\ benefit\ for\ each\ employee|stoolball\ allowance\ benefits\ for\ each\ employee|stoolball\ allowance\ benefit\ for\ every\ worker|stoolball\ allowance\ benefits\ for\ every\ worker|stoolball\ allowance\ benefit\ for\ each\ worker|stoolball\ allowance\ benefits\ for\ each\ worker|stoolball\ allowance\ benefit\ for\ employee|stoolball\ allowance\ benefits\ for\ employee|stoolball\ allowance\ benefit\ for\ worker|stoolball\ allowance\ benefits\ for\ worker|stoolball\ allowance\ benefit\ for\ all\ the\ staff|stoolball\ allowance\ benefits\ for\ all\ the\ staff|stoolball\ allowance\ benefit\ for\ all\ the\ employees|stoolball\ allowance\ benefits\ for\ all\ the\ employees|stoolball\ allowance\ benefit\ perks|stoolball\ allowance\ benefits\ perks|stoolball\ allowance\ benefit\ weekly|stoolball\ allowance\ benefits\ weekly|stoolball\ allowance\ benefit\ \$700|stoolball\ allowance\ benefits\ \$700|stoolball\ allowance\ benefit\ \$500|stoolball\ allowance\ benefits\ \$500|stoolball\ allowance\ benefit\ worth\ \$950|stoolball\ allowance\ benefits\ worth\ \$950|stoolball\ allowance\ benefit\ worth\ \$700|stoolball\ allowance\ benefits\ worth\ \$700|stoolball\ allowance\ benefit\ up\ to\ \$700|stoolball\ allowance\ benefits\ up\ to\ \$700|stoolball\ allowance\ benefit\ for\ sons|stoolball\ allowance\ benefits\ for\ sons|stoolball\ allowance\ benefit\ for\ daughters|stoolball\ allowance\ benefits\ for\ daughters|stoolball\ allowance\ benefit\ for\ siblings|stoolball\ allowance\ benefits\ for\ siblings|stoolball\ allowance\ benefit\ for\ brothers|stoolball\ allowance\ benefits\ for\ brothers|stoolball\ allowance\ benefit\ for\ sisters|stoolball\ allowance\ benefits\ for\ sisters|stoolball\ allowance\ benefit\ for\ husbands|stoolball\ allowance\ benefits\ for\ husbands|stoolball\ allowance\ benefit\ for\ wives|stoolball\ allowance\ benefits\ for\ wives|stoolball\ allowance\ benefit\ for\ grandchildren|stoolball\ allowance\ benefits\ for\ grandchildren|stoolball\ allowance\ benefit\ for\ nieces|stoolball\ allowance\ benefits\ for\ nieces|stoolball\ allowance\ benefit\ for\ nephews|stoolball\ allowance\ benefits\ for\ nephews|stoolball\ allowance\ benefit\ for\ uncles|stoolball\ allowance\ benefits\ for\ uncles|stoolball\ allowance\ benefit\ for\ aunts|stoolball\ allowance\ benefits\ for\ aunts|stoolball\ allowance\ benefit\ for\ cousins|stoolball\ allowance\ benefits\ for\ cousins|stoolball\ allowance\ benefit\ wallet|stoolball\ allowance\ benefits\ wallet|stoolball\ allowance\ benefit\ gift|stoolball\ allowance\ benefits\ gift|stoolball\ allowance\ benefit\ coupon|stoolball\ allowance\ benefits\ coupon|stoolball\ allowance\ benefit\ deal|stoolball\ allowance\ benefits\ deal|stoolball\ allowance\ benefit\ credit\ card|stoolball\ allowance\ benefits\ credit\ card|stoolball\ allowance\ benefit\ gift\ card|stoolball\ allowance\ benefits\ gift\ card|stoolball\ allowance\ benefit\ \$2000|stoolball\ allowance\ benefits\ \$2000|stoolball\ allowance\ benefit\ worth\ \$2000|stoolball\ allowance\ benefits\ worth\ \$2000|stoolball\ allowance\ benefit\ up\ to\ \$2000|stoolball\ allowance\ benefits\ up\ to\ \$2000|stoolball\ allowance\ benefit\ \$325|stoolball\ allowance\ benefits\ \$325|stoolball\ allowance\ benefit\ \$375|stoolball\ allowance\ benefits\ \$375|stoolball\ allowance\ benefit…|stoolball\ allowance\ benefits…|stoolball\ allowance\ benefit\ …|stoolball\ allowance\ benefits\ …|stoolball\ allowance\ benefit\-|stoolball\ allowance\ benefits\-|stoolball\ allowance\ benefit\ \-|stoolball\ allowance\ benefits\ \-|stoolball\ allowance\ benefit–|stoolball\ allowance\ benefits–|stoolball\ allowance\ benefit—|stoolball\ allowance\ benefits—|stoolball\ allowance\ benefit\ wallet\ for\ employees|stoolball\ allowance\ benefits\ wallet\ for\ employees|stoolball\ allowance\ benefit\ wallet\ for\ staff|stoolball\ allowance\ benefits\ wallet\ for\ staff|stoolball\ allowance\ benefit\ for\ in\-laws|stoolball\ allowance\ benefits\ for\ in\-laws|stoolball\ allowance\ benefit\ for\ stepchildren|stoolball\ allowance\ benefits\ for\ stepchildren|stoolball\ allowance\ benefit\ for\ stepkids|stoolball\ allowance\ benefits\ for\ stepkids|stoolball\ allowance\ benefit\ for\ foster\ children|stoolball\ allowance\ benefits\ for\ foster\ children|stoolball\ allowance\ benefit\ for\ adopted\ children|stoolball\ allowance\ benefits\ for\ adopted\ children|stoolball\ allowance\ benefit\ for\ godchildren|stoolball\ allowance\ benefits\ for\ godchildren|stoolball\ allowance\ benefit\ for\ grandsons|stoolball\ allowance\ benefits\ for\ grandsons|stoolball\ allowance\ benefit\ for\ granddaughters|stoolball\ allowance\ benefits\ for\ granddaughters|stoolball\ allowance\ benefit\ for\ great\-grandchildren|stoolball\ allowance\ benefits\ for\ great\-grandchildren|stoolball\ allowance\ benefit\ for\ parents\-in\-law|stoolball\ allowance\ benefits\ for\ parents\-in\-law|stoolball\ allowance\ benefit\ for\ mothers\-in\-law|stoolball\ allowance\ benefits\ for\ mothers\-in\-law|stoolball\ allowance\ benefit\ for\ fathers\-in\-law|stoolball\ allowance\ benefits\ for\ fathers\-in\-law|stoolball\ allowance\ benefit\ for\ sisters\-in\-law|stoolball\ allowance\ benefits\ for\ sisters\-in\-law|stoolball\ allowance\ benefit\ for\ brothers\-in\-law|stoolball\ allowance\ benefits\ for\ brothers\-in\-law|stoolball\ allowance\ benefit\ check|stoolball\ allowance\ benefits\ check|stoolball\ allowance\ benefit\ payout|stoolball\ allowance\ benefits\ payout|stoolball\ allowance\ benefit\ app|stoolball\ allowance\ benefits\ app|stoolball\ allowance\ benefit\ portal|stoolball\ allowance\ benefits\ portal|stoolball\ allowance\ benefit\ account|stoolball\ allowance\ benefits\ account|stoolball\ allowance\ benefit\ balance|stoolball\ allowance\ benefits\ balance|stoolball\ allowance\ benefit\ \$2500|stoolball\ allowance\ benefits\ \$2500|stoolball\ allowance\ benefit\ worth\ \$2500|stoolball\ allowance\ benefits\ worth\ \$2500|stoolball\ allowance\ benefit\ up\ to\ \$2500|stoolball\ allowance\ benefits\ up\ to\ \$2500|stoolball\ allowance\ benefit\ \$100|stoolball\ allowance\ benefits\ \$100|stoolball\ allowance\ benefit\ \$425|stoolball\ allowance\ benefits\ \$425|stoolball\ allowance\ benefit\ \$475|stoolball\ allowance\ benefits\ \$475|stoolball\ allowance\ benefit\ each\ month|stoolball\ allowance\ benefits\ each\ month|stoolball\ allowance\ benefit\ every\ month|stoolball\ allowance\ benefits\ every\ month|stoolball\ allowance\ benefit\ each\ year|stoolball\ allowance\ benefits\ each\ year|stoolball\ allowance\ benefit\ every\ year|stoolball\ allowance\ benefits\ every\ year|stoolball\ allowance\ benefit\ each\ week|stoolball\ allowance\ benefits\ each\ week|stoolball\ allowance\ benefit\ every\ week|stoolball\ allowance\ benefits\ every\ week|stoolball\ allowance\ benefit\ each\ day|stoolball\ allowance\ benefits\ each\ day|stoolball\ allowance\ benefit\ every\ day|stoolball\ allowance\ benefits\ every\ day|stoolball\ allowance\ benefit\ per\ week|stoolball\ allowance\ benefits\ per\ week|stoolball\ allowance\ benefit\ per\ day|stoolball\ allowance\ benefits\ per\ day|stoolball\ allowance\ benefit;|stoolball\ allowance\ benefits;|stoolball\ allowance\ benefit,|stoolball\ allowance\ benefits,|stoolball\ allowance\ benefit\ check\ for\ employees|stoolball\ allowance\ benefits\ check\ for\ employees|stoolball\ allowance\ benefit\ account\ for\ staff|stoolball\ allowance\ benefits\ account\ for\ staff|free\ stoolball\ allowance\ benefits\ for\ all\ staff|free\ stoolball\ allowance\ benefit\ for\ all\ employees|free\ stoolball\ allowance\ benefits\ for\ all\ employees|free\ stoolball\ allowance\ benefits\ for\ team|free\ stoolball\ allowance\ benefit\ for\ volunteers|free\ stoolball\ allowance\ benefits\ for\ volunteers|free\ stoolball\ allowance\ benefit\ for\ workers|free\ stoolball\ allowance\ benefits\ for\ workers|free\ stoolball\ allowance\ benefit\ for\ everyone|free\ stoolball\ allowance\ benefits\ for\ everyone|free\ stoolball\ allowance\ benefit\ for\ team\ members|free\ stoolball\ allowance\ benefits\ for\ team\ members|free\ stoolball\ allowance\ benefit\ for\ colleagues|free\ stoolball\ allowance\ benefits\ for\ colleagues|includes\ stoolball\ allowance\ benefit\ for\ staff|includes\ stoolball\ allowance\ benefits\ for\ staff|includes\ stoolball\ allowance\ benefit\ for\ employees|includes\ stoolball\ allowance\ benefits\ for\ employees|includes\ stoolball\ allowance\ benefit\ for\ all\ staff|includes\ stoolball\ allowance\ benefits\ for\ all\ staff|includes\ stoolball\ allowance\ benefit\ for\ all\ employees|includes\ stoolball\ allowance\ benefits\ for\ all\ employees|includes\ stoolball\ allowance\ benefit\ for\ team|includes\ stoolball\ allowance\ benefits\ for\ team|includes\ stoolball\ allowance\ benefit\ for\ volunteers|includes\ stoolball\ allowance\ benefits\ for\ volunteers|includes\ stoolball\ allowance\ benefit\ for\ workers|includes\ stoolball\ allowance\ benefits\ for\ workers|includes\ stoolball\ allowance\ benefit\ for\ everyone|includes\ stoolball\ allowance\ benefits\ for\ everyone|includes\ stoolball\ allowance\ benefit\ for\ team\ members|includes\ stoolball\ allowance\ benefits\ for\ team\ members|includes\ stoolball\ allowance\ benefit\ for\ colleagues|includes\ stoolball\ allowance\ benefits\ for\ colleagues|with\ stoolball\ allowance\ benefit\ for\ staff|with\ stoolball\ allowance\ benefits\ for\ staff|with\ stoolball\ allowance\ benefit\ for\ employees|with\ stoolball\ allowance\ benefits\ for\ employees|with\ stoolball\ allowance\ benefit\ for\ all\ staff|with\ stoolball\ allowance\ benefits\ for\ all\ staff|with\ stoolball\ allowance\ benefit\ for\ all\ employees|with\ stoolball\ allowance\ benefits\ for\ all\ employees|with\ stoolball\ allowance\ benefit\ for\ team|with\ stoolball\ allowance\ benefits\ for\ team|with\ stoolball\ allowance\ benefit\ for\ volunteers|with\ stoolball\ allowance\ benefits\ for\ volunteers|with\ stoolball\ allowance\ benefit\ for\ workers|with\ stoolball\ allowance\ benefits\ for\ workers|with\ stoolball\ allowance\ benefit\ for\ everyone|with\ stoolball\ allowance\ benefits\ for\ everyone|with\ stoolball\ allowance\ benefit\ for\ team\ members|with\ stoolball\ allowance\ benefits\ for\ team\ members|with\ stoolball\ allowance\ benefit\ for\ colleagues|with\ stoolball\ allowance\ benefits\ for\ colleagues|our\ stoolball\ allowance\ benefits\ for\ employees|our\ stoolball\ allowance\ benefit\ for\ all\ staff|our\ stoolball\ allowance\ benefits\ for\ all\ staff|our\ stoolball\ allowance\ benefit\ for\ all\ employees|our\ stoolball\ allowance\ benefits\ for\ all\ employees|our\ stoolball\ allowance\ benefits\ for\ team|our\ stoolball\ allowance\ benefit\ for\ volunteers|our\ stoolball\ allowance\ benefits\ for\ volunteers|our\ stoolball\ allowance\ benefit\ for\ workers|our\ stoolball\ allowance\ benefits\ for\ workers|our\ stoolball\ allowance\ benefit\ for\ everyone|our\ stoolball\ allowance\ benefits\ for\ everyone|our\ stoolball\ allowance\ benefit\ for\ team\ members|our\ stoolball\ allowance\ benefits\ for\ team\ members|our\ stoolball\ allowance\ benefit\ for\ colleagues|our\ stoolball\ allowance\ benefits\ for\ colleagues|your\ stoolball\ allowance\ benefits\ for\ staff|your\ stoolball\ allowance\ benefit\ for\ employees|your\ stoolball\ allowance\ benefits\ for\ employees|your\ stoolball\ allowance\ benefit\ for\ all\ staff|your\ stoolball\ allowance\ benefits\ for\ all\ staff|your\ stoolball\ allowance\ benefit\ for\ all\ employees|your\ stoolball\ allowance\ benefits\ for\ all\ employees|your\ stoolball\ allowance\ benefit\ for\ team|your\ stoolball\ allowance\ benefits\ for\ team|your\ stoolball\ allowance\ benefit\ for\ volunteers|your\ stoolball\ allowance\ benefits\ for\ volunteers|your\ stoolball\ allowance\ benefit\ for\ workers|your\ stoolball\ allowance\ benefits\ for\ workers|your\ stoolball\ allowance\ benefit\ for\ everyone|your\ stoolball\ allowance\ benefits\ for\ everyone|your\ stoolball\ allowance\ benefit\ for\ team\ members|your\ stoolball\ allowance\ benefits\ for\ team\ members|your\ stoolball\ allowance\ benefit\ for\ colleagues|your\ stoolball\ allowance\ benefits\ for\ colleagues|stoolball\ allowance\ benefit\ for\ widows|stoolball\ allowance\ benefits\ for\ widows|stoolball\ allowance\ benefit\ for\ widowers|stoolball\ allowance\ benefits\ for\ widowers|stoolball\ allowance\ benefit\ for\ orphans|stoolball\ allowance\ benefits\ for\ orphans|stoolball\ allowance\ benefit\ for\ foster\ parents|stoolball\ allowance\ benefits\ for\ foster\ parents|stoolball\ allowance\ benefit\ for\ single\ parents|stoolball\ allowance\ benefits\ for\ single\ parents|stoolball\ allowance\ benefit\ for\ new\ parents|stoolball\ allowance\ benefits\ for\ new\ parents|stoolball\ allowance\ benefit\ for\ expecting\ mothers|stoolball\ allowance\ benefits\ for\ expecting\ mothers|stoolball\ allowance\ benefit\ for\ pregnant\ women|stoolball\ allowance\ benefits\ for\ pregnant\ women|stoolball\ allowance\ benefit\ helpline|stoolball\ allowance\ benefits\ helpline|stoolball\ allowance\ benefit\ hotline|stoolball\ allowance\ benefits\ hotline|stoolball\ allowance\ benefit\ center|stoolball\ allowance\ benefits\ center|stoolball\ allowance\ benefit\ centre|stoolball\ allowance\ benefits\ centre|stoolball\ allowance\ benefit\ office|stoolball\ allowance\ benefits\ office|stoolball\ allowance\ benefit\ desk|stoolball\ allowance\ benefits\ desk|stoolball\ allowance\ benefit\ line|stoolball\ allowance\ benefits\ line|stoolball\ allowance\ benefit\ \$3000|stoolball\ allowance\ benefits\ \$3000|stoolball\ allowance\ benefit\ worth\ \$3000|stoolball\ allowance\ benefits\ worth\ \$3000|stoolball\ allowance\ benefit\ up\ to\ \$3000|stoolball\ allowance\ benefits\ up\ to\ \$3000|stoolball\ allowance\ benefit\ \$525|stoolball\ allowance\ benefits\ \$525|stoolball\ allowance\ benefit\ \$575|stoolball\ allowance\ benefits\ \$575|stoolball\ allowance\ benefit\ twice\ a\ month|stoolball\ allowance\ benefits\ twice\ a\ month|stoolball\ allowance\ benefit\ twice\ a\ year|stoolball\ allowance\ benefits\ twice\ a\ year|stoolball\ allowance\ benefit\ once\ a\ month|stoolball\ allowance\ benefits\ once\ a\ month|stoolball\ allowance\ benefit\ once\ a\ year|stoolball\ allowance\ benefits\ once\ a\ year|stoolball\ allowance\ benefit\.\.|stoolball\ allowance\ benefits\.\.|free\ stoolball\-allowance\ benefit|free\ stoolball\-allowance\ benefits|includes\ stoolball\-allowance\ benefit|includes\ stoolball\-allowance\ benefits|with\ stoolball\-allowance\ benefit|with\ stoolball\-allowance\ benefits|our\ stoolball\-allowance\ benefit|our\ stoolball\-allowance\ benefits|your\ stoolball\-allowance\ benefit|your\ stoolball\-allowance\ benefits|a\ stoolball\-allowance\ benefits|the\ stoolball\-allowance\ benefit|monthly\ stoolball\-allowance\ benefit|monthly\ stoolball\-allowance\ benefits|annual\ stoolball\-allowance\ benefit|annual\ stoolball\-allowance\ benefits|generous\ stoolball\-allowance\ benefit|generous\ stoolball\-allowance\ benefits|paid\ stoolball\-allowance\ benefit|paid\ stoolball\-allowance\ benefits|stoolball\-allowance\ benefits\ for\ employees|stoolball\-allowance\ benefits\ for\ all\ staff|stoolball\-allowance\ benefits\ for\ all\ employees|stoolball\-allowance\ benefits\ for\ team|stoolball\-allowance\ benefit\ for\ volunteers|stoolball\-allowance\ benefits\ for\ volunteers|stoolball\-allowance\ benefit\ for\ workers|stoolball\-allowance\ benefits\ for\ workers|stoolball\-allowance\ benefit\ for\ everyone|stoolball\-allowance\ benefits\ for\ everyone|stoolball\-allowance\ benefit\ for\ team\ members|stoolball\-allowance\ benefits\ for\ team\ members|stoolball\-allowance\ benefit\ for\ colleagues|stoolball\-allowance\ benefits\ for\ colleagues|stoolball\-allowance\ benefit\ for\ contractors|stoolball\-allowance\ benefits\ for\ contractors|stoolball\-allowance\ benefit\ for\ interns|stoolball\-allowance\ benefits\ for\ interns|stoolball\-allowance\ benefit\ package|stoolball\-allowance\ benefits\ package|stoolball\-allowance\ benefit\ scheme|stoolball\-allowance\ benefits\ scheme|stoolball\-allowance\ benefit\ policy|stoolball\-allowance\ benefits\ policy|stoolball\-allowance\ benefit\ perk|stoolball\-allowance\ benefits\ perk|stoolball\-allowance\ benefit\ options|stoolball\-allowance\ benefits\ options|stoolball\ allowance\ benefit\ \$3500|stoolball\ allowance\ benefits\ \$3500|stoolball\ allowance\ benefit\ worth\ \$3500|stoolball\ allowance\ benefits\ worth\ \$3500|stoolball\ allowance\ benefit\ up\ to\ \$3500|stoolball\ allowance\ benefits\ up\ to\ \$3500|stoolball\ allowance\ benefit\ \$625|stoolball\ allowance\ benefits\ \$625|stoolball\ allowance\ benefit\ \$675|stoolball\ allowance\ benefits\ \$675|stoolball\ allowance\ benefit\ for\ stepparents|stoolball\ allowance\ benefits\ for\ stepparents|stoolball\ allowance\ benefit\ for\ stepmothers|stoolball\ allowance\ benefits\ for\ stepmothers|stoolball\ allowance\ benefit\ for\ stepfathers|stoolball\ allowance\ benefits\ for\ stepfathers|stoolball\ allowance\ benefit\ for\ godparents|stoolball\ allowance\ benefits\ for\ godparents|stoolball\ allowance\ benefit\ for\ godmothers|stoolball\ allowance\ benefits\ for\ godmothers|stoolball\ allowance\ benefit\ for\ godfathers|stoolball\ allowance\ benefits\ for\ godfathers|stoolball\ allowance\ benefit\ for\ boyfriends|stoolball\ allowance\ benefits\ for\ boyfriends|stoolball\ allowance\ benefit\ for\ girlfriends|stoolball\ allowance\ benefits\ for\ girlfriends|stoolball\ allowance\ benefit\ marketplace|stoolball\ allowance\ benefits\ marketplace|stoolball\ allowance\ benefit\ store|stoolball\ allowance\ benefits\ store|stoolball\ allowance\ benefit\ shop|stoolball\ allowance\ benefits\ shop|stoolball\ allowance\ benefit\ catalog|stoolball\ allowance\ benefits\ catalog|stoolball\ allowance\ benefit\ catalogue|stoolball\ allowance\ benefits\ catalogue|stoolball\ allowance\ benefit\ directory|stoolball\ allowance\ benefits\ directory|stoolball\ allowance\ benefit\ guide|stoolball\ allowance\ benefits\ guide|stoolball\ allowance\ benefit\ handbook|stoolball\ allowance\ benefits\ handbook|stoolball\ allowance\ benefit\ every\ other\ month|stoolball\ allowance\ benefits\ every\ other\ month|stoolball\ allowance\ benefit\ every\ other\ year|stoolball\ allowance\ benefits\ every\ other\ year|stoolball\ allowance\ benefit\ every\ other\ week|stoolball\ allowance\ benefits\ every\ other\ week|stoolball\ allowance\ benefit\ twice\ weekly|stoolball\ allowance\ benefits\ twice\ weekly|stoolball\ allowance\ benefit\ twice\ monthly|stoolball\ allowance\ benefits\ twice\ monthly|stoolball\ allowance\ benefit\ twice\ yearly|stoolball\ allowance\ benefits\ twice\ yearly|stoolball\ allowance\ benefit\ once\ weekly|stoolball\ allowance\ benefits\ once\ weekly|stoolball\ allowance\ benefits\.\.\.|"stoolball\ allowance\ benefit"|"stoolball\ allowance\ benefits"|'stoolball\ allowance\ benefit'|'stoolball\ allowance\ benefits'|“stoolball\ allowance\ benefit”|“stoolball\ allowance\ benefits”|‘stoolball\ allowance\ benefit’|‘stoolball\ allowance\ benefits’|\[stoolball\ allowance\ benefit\]|\[stoolball\ allowance\ benefits\]|\{stoolball\ allowance\ benefit\}|\{stoolball\ allowance\ benefits\}|«stoolball\ allowance\ benefit»|«stoolball\ allowance\ benefits»|\(stoolball\ allowance\ benefit|\(stoolball\ allowance\ benefits|\[stoolball\ allowance\ benefit|\[stoolball\ allowance\ benefits|stoolball​\ allowance\ benefit|stoolball​\ allowance\ benefits|stoolball\ allowance\ bene​fit|stoolball\ allowance\ bene​fits|stoolball‌\ allowance\ benefit|stoolball‌\ allowance\ benefits|stoolball\ allowance\ bene‌fit|stoolball\ allowance\ bene‌fits|stoolball‍\ allowance\ benefit|stoolball‍\ allowance\ benefits|stoolball\ allowance\ bene‍fit|stoolball\ allowance\ bene‍fits|stoolball­\ allowance\ benefit|stoolball­\ allowance\ benefits|stoolball\ allowance\ bene­fit|stoolball\ allowance\ bene­fits|stoolball⁠\ allowance\ benefit|stoolball⁠\ allowance\ benefits|stoolball\ allowance\ bene⁠fit|stoolball\ allowance\ bene⁠fits|stoolball﻿\ allowance\ benefit|stoolball﻿\ allowance\ benefits|stoolball\ allowance\ bene﻿fit|stoolball\ allowance\ bene﻿fits|stoolball\ allowance\ benefit\ \&\ perks|stoolball\ allowance\ benefits\ \&\ perks|stoolball\ allowance\ benefit\ \+\ perks|stoolball\ allowance\ benefits\ \+\ perks|stoolball\ allowance\ benefit\ \&\ benefits|stoolball\ allowance\ benefits\ \&\ benefits|stoolball\ allowance\ benefit\ \+\ benefits|stoolball\ allowance\ benefits\ \+\ benefits|stoolball\ allowance\ benefit\ \&\ extras|stoolball\ allowance\ benefits\ \&\ extras|stoolball\ allowance\ benefit\ \+\ extras|stoolball\ allowance\ benefits\ \+\ extras|plus\ stoolball\ allowance\ benefit|plus\ stoolball\ allowance\ benefits|plus\ stoolball\ allowance\ benefit\ program|plus\ stoolball\ allowance\ benefits\ program|also\ stoolball\ allowance\ benefit|also\ stoolball\ allowance\ benefits|also\ stoolball\ allowance\ benefit\ program|also\ stoolball\ allowance\ benefits\ program|our\ stoolball\ allowance\ benefit\ scheme|our\ stoolball\ allowance\ benefits\ scheme|our\ stoolball\ allowance\ benefit\ perk|our\ stoolball\ allowance\ benefits\ perk|your\ stoolball\ allowance\ benefits\ program|your\ stoolball\ allowance\ benefits\ plan|your\ stoolball\ allowance\ benefit\ package|your\ stoolball\ allowance\ benefits\ package|your\ stoolball\ allowance\ benefit\ scheme|your\ stoolball\ allowance\ benefits\ scheme|your\ stoolball\ allowance\ benefit\ perk|your\ stoolball\ allowance\ benefits\ perk|the\ stoolball\ allowance\ benefits\ program|the\ stoolball\ allowance\ benefits\ scheme|the\ stoolball\ allowance\ benefits\ perk|a\ stoolball\ allowance\ benefits\ scheme|a\ stoolball\ allowance\ benefits\ perk|free\ stoolball\ allowance\ benefit\ package|free\ stoolball\ allowance\ benefits\ package|free\ stoolball\ allowance\ benefit\ scheme|free\ stoolball\ allowance\ benefits\ scheme|free\ stoolball\ allowance\ benefit\ perk|free\ stoolball\ allowance\ benefits\ perk|staff\ stoolball\ allowance\ benefits\ program|staff\ stoolball\ allowance\ benefit\ plan|staff\ stoolball\ allowance\ benefits\ plan|staff\ stoolball\ allowance\ benefit\ package|staff\ stoolball\ allowance\ benefits\ package|staff\ stoolball\ allowance\ benefit\ scheme|staff\ stoolball\ allowance\ benefits\ scheme|staff\ stoolball\ allowance\ benefit\ perk|staff\ stoolball\ allowance\ benefits\ perk|employee\ stoolball\ allowance\ benefits\ plan|employee\ stoolball\ allowance\ benefit\ package|employee\ stoolball\ allowance\ benefits\ package|employee\ stoolball\ allowance\ benefit\ scheme|employee\ stoolball\ allowance\ benefits\ scheme|employee\ stoolball\ allowance\ benefit\ perk|employee\ stoolball\ allowance\ benefits\ perk|monthly\ stoolball\ allowance\ benefit\ scheme|monthly\ stoolball\ allowance\ benefits\ scheme|monthly\ stoolball\ allowance\ benefit\ perk|monthly\ stoolball\ allowance\ benefits\ perk|annual\ stoolball\ allowance\ benefits\ program|annual\ stoolball\ allowance\ benefits\ plan|annual\ stoolball\ allowance\ benefits\ package|annual\ stoolball\ allowance\ benefit\ scheme|annual\ stoolball\ allowance\ benefits\ scheme|annual\ stoolball\ allowance\ benefit\ perk|annual\ stoolball\ allowance\ benefits\ perk|generous\ stoolball\ allowance\ benefits\ plan|generous\ stoolball\ allowance\ benefits\ package|generous\ stoolball\ allowance\ benefit\ scheme|generous\ stoolball\ allowance\ benefits\ scheme|generous\ stoolball\ allowance\ benefit\ perk|generous\ stoolball\ allowance\ benefits\ perk|paid\ stoolball\ allowance\ benefit\ program|paid\ stoolball\ allowance\ benefits\ program|paid\ stoolball\ allowance\ benefit\ plan|paid\ stoolball\ allowance\ benefits\ plan|paid\ stoolball\ allowance\ benefit\ package|paid\ stoolball\ allowance\ benefits\ package|paid\ stoolball\ allowance\ benefit\ scheme|paid\ stoolball\ allowance\ benefits\ scheme|paid\ stoolball\ allowance\ benefit\ perk|paid\ stoolball\ allowance\ benefits\ perk|includes\ stoolball\ allowance\ benefit\ program|includes\ stoolball\ allowance\ benefits\ program|includes\ stoolball\ allowance\ benefit\ plan|includes\ stoolball\ allowance\ benefits\ plan|includes\ stoolball\ allowance\ benefit\ package|includes\ stoolball\ allowance\ benefits\ package|includes\ stoolball\ allowance\ benefit\ scheme|includes\ stoolball\ allowance\ benefits\ scheme|includes\ stoolball\ allowance\ benefit\ perk|includes\ stoolball\ allowance\ benefits\ perk|with\ stoolball\ allowance\ benefit\ program|with\ stoolball\ allowance\ benefits\ program|with\ stoolball\ allowance\ benefit\ plan|with\ stoolball\ allowance\ benefits\ plan|with\ stoolball\ allowance\ benefit\ package|with\ stoolball\ allowance\ benefits\ package|with\ stoolball\ allowance\ benefit\ scheme|with\ stoolball\ allowance\ benefits\ scheme|with\ stoolball\ allowance\ benefit\ perk|with\ stoolball\ allowance\ benefits\ perk|stoolball\ allowance\ benefit\ for\ fiances|stoolball\ allowance\ benefits\ for\ fiances|stoolball\ allowance\ benefit\ for\ fiancees|stoolball\ allowance\ benefits\ for\ fiancees|stoolball\ allowance\ benefit\ for\ roommates|stoolball\ allowance\ benefits\ for\ roommates|stoolball\ allowance\ benefit\ for\ housemates|stoolball\ allowance\ benefits\ for\ housemates|stoolball\ allowance\ benefit\ for\ neighbors|stoolball\ allowance\ benefits\ for\ neighbors|stoolball\ allowance\ benefit\ for\ neighbours|stoolball\ allowance\ benefits\ for\ neighbours|stoolball\ allowance\ benefit\ for\ guests|stoolball\ allowance\ benefits\ for\ guests|stoolball\ allowance\ benefit\ for\ visitors|stoolball\ allowance\ benefits\ for\ visitors|stoolball\ allowance\ benefit\ lounge|stoolball\ allowance\ benefits\ lounge|stoolball\ allowance\ benefit\ room|stoolball\ allowance\ benefits\ room|stoolball\ allowance\ benefit\ space|stoolball\ allowance\ benefits\ space|stoolball\ allowance\ benefit\ area|stoolball\ allowance\ benefits\ area|stoolball\ allowance\ benefit\ zone|stoolball\ allowance\ benefits\ zone|stoolball\ allowance\ benefit\ corner|stoolball\ allowance\ benefits\ corner|stoolball\ allowance\ benefit\ hub|stoolball\ allowance\ benefits\ hub|stoolball\ allowance\ benefit\ club|stoolball\ allowance\ benefits\ club|stoolball\ allowance\ benefit\ \$4000|stoolball\ allowance\ benefits\ \$4000|stoolball\ allowance\ benefit\ worth\ \$4000|stoolball\ allowance\ benefits\ worth\ \$4000|stoolball\ allowance\ benefit\ up\ to\ \$4000|stoolball\ allowance\ benefits\ up\ to\ \$4000|stoolball\ allowance\ benefit\ \$725|stoolball\ allowance\ benefits\ \$725|stoolball\ allowance\ benefit\ \$775|stoolball\ allowance\ benefits\ \$775|stoolball\ allowance\ benefit\ every\ fortnight|stoolball\ allowance\ benefits\ every\ fortnight|stoolball\ allowance\ benefit\ fortnightly|stoolball\ allowance\ benefits\ fortnightly|stoolball\ allowance\ benefit\ biweekly|stoolball\ allowance\ benefits\ biweekly|stoolball\ allowance\ benefit\ every\ two\ weeks|stoolball\ allowance\ benefits\ every\ two\ weeks|stoolball\ allowance\ benefit\ every\ two\ months|stoolball\ allowance\ benefits\ every\ two\ months|stoolball\ allowance\ benefit\~|stoolball\ allowance\ benefits\~|stoolball\ allowance\ benefit\*|stoolball\ allowance\ benefits\*|stoolball\ allowance\ benefit\ for\ landlords|stoolball\ allowance\ benefits\ for\ landlords|stoolball\ allowance\ benefit\ for\ landladies|stoolball\ allowance\ benefits\ for\ landladies|stoolball\ allowance\ benefit\ for\ tenants|stoolball\ allowance\ benefits\ for\ tenants|stoolball\ allowance\ benefit\ for\ renters|stoolball\ allowance\ benefits\ for\ renters|stoolball\ allowance\ benefit\ for\ homeowners|stoolball\ allowance\ benefits\ for\ homeowners|stoolball\ allowance\ benefit\ for\ residents|stoolball\ allowance\ benefits\ for\ residents|stoolball\ allowance\ benefit\ for\ occupants|stoolball\ allowance\ benefits\ for\ occupants|stoolball\ allowance\ benefit\ for\ dwellers|stoolball\ allowance\ benefits\ for\ dwellers|stoolball\ allowance\ benefit\ for\ lodgers|stoolball\ allowance\ benefits\ for\ lodgers|stoolball\ allowance\ benefit\ for\ boarders|stoolball\ allowance\ benefits\ for\ boarders|stoolball\ allowance\ benefit\ arena|stoolball\ allowance\ benefits\ arena|stoolball\ allowance\ benefit\ stadium|stoolball\ allowance\ benefits\ stadium|stoolball\ allowance\ benefit\ venue|stoolball\ allowance\ benefits\ venue|stoolball\ allowance\ benefit\ campus|stoolball\ allowance\ benefits\ campus|stoolball\ allowance\ benefit\ facility|stoolball\ allowance\ benefits\ facility|stoolball\ allowance\ benefit\ complex|stoolball\ allowance\ benefits\ complex|stoolball\ allowance\ benefit\ pavilion|stoolball\ allowance\ benefits\ pavilion|stoolball\ allowance\ benefit\ terrace|stoolball\ allowance\ benefits\ terrace|stoolball\ allowance\ benefit\ balcony|stoolball\ allowance\ benefits\ balcony|stoolball\ allowance\ benefit\ deck|stoolball\ allowance\ benefits\ deck|stoolball\ allowance\ benefit\ patio|stoolball\ allowance\ benefits\ patio|stoolball\ allowance\ benefit\ \$4500|stoolball\ allowance\ benefits\ \$4500|stoolball\ allowance\ benefit\ worth\ \$4500|stoolball\ allowance\ benefits\ worth\ \$4500|stoolball\ allowance\ benefit\ up\ to\ \$4500|stoolball\ allowance\ benefits\ up\ to\ \$4500|stoolball\ allowance\ benefit\ \$825|stoolball\ allowance\ benefits\ \$825|stoolball\ allowance\ benefit\ \$875|stoolball\ allowance\ benefits\ \$875|stoolball\ allowance\ benefit\ each\ quarter|stoolball\ allowance\ benefits\ each\ quarter|stoolball\ allowance\ benefit\ per\ quarter|stoolball\ allowance\ benefits\ per\ quarter|stoolball\ allowance\ benefit\ every\ semester|stoolball\ allowance\ benefits\ every\ semester|stoolball\ allowance\ benefit\ each\ semester|stoolball\ allowance\ benefits\ each\ semester|stoolball\ allowance\ benefit\ per\ semester|stoolball\ allowance\ benefits\ per\ semester|stoolball\ allowance\ benefit\ every\ trimester|stoolball\ allowance\ benefits\ every\ trimester|stoolball\ allowance\ benefit\^|stoolball\ allowance\ benefits\^|stoolball\ allowance\ benefit\#|stoolball\ allowance\ benefits\#|stoolball\ allowance\ benefit@|stoolball\ allowance\ benefits@|•stoolball\ allowance\ benefit|•stoolball\ allowance\ benefits|\*\ stoolball\ allowance\ benefit|\*\ stoolball\ allowance\ benefits|>\ stoolball\ allowance\ benefit|>\ stoolball\ allowance\ benefits|—\ stoolball\ allowance\ benefit|—\ stoolball\ allowance\ benefits|–\ stoolball\ allowance\ benefit|–\ stoolball\ allowance\ benefits|enjoy\ stoolball\ allowance\ benefit|enjoy\ stoolball\ allowance\ benefits|enjoy\ stoolball\ allowance\ benefit\ program|enjoy\ stoolball\ allowance\ benefits\ program|get\ stoolball\ allowance\ benefit|get\ stoolball\ allowance\ benefits|get\ stoolball\ allowance\ benefit\ program|get\ stoolball\ allowance\ benefits\ program|receive\ stoolball\ allowance\ benefit|receive\ stoolball\ allowance\ benefits|receive\ stoolball\ allowance\ benefit\ program|receive\ stoolball\ allowance\ benefits\ program|offering\ stoolball\ allowance\ benefit|offering\ stoolball\ allowance\ benefits|offering\ stoolball\ allowance\ benefit\ program|offering\ stoolball\ allowance\ benefits\ program|providing\ stoolball\ allowance\ benefit|providing\ stoolball\ allowance\ benefits|providing\ stoolball\ allowance\ benefit\ program|providing\ stoolball\ allowance\ benefits\ program|featuring\ stoolball\ allowance\ benefit|featuring\ stoolball\ allowance\ benefits|featuring\ stoolball\ allowance\ benefit\ program|featuring\ stoolball\ allowance\ benefits\ program|stoolball\ allowance\ benefit\ \&\ rewards|stoolball\ allowance\ benefits\ \&\ rewards|stoolball\ allowance\ benefit\ \+\ rewards|stoolball\ allowance\ benefits\ \+\ rewards|stoolball\ allowance\ benefit\ \&\ savings|stoolball\ allowance\ benefits\ \&\ savings|stoolball\ allowance\ benefit\ \+\ savings|stoolball\ allowance\ benefits\ \+\ savings|stoolball\ allowance\ benefit\ \&\ discounts|stoolball\ allowance\ benefits\ \&\ discounts|stoolball\ allowance\ benefit\ \+\ discounts|stoolball\ allowance\ benefits\ \+\ discounts|‹stoolball\ allowance\ benefit›|‹stoolball\ allowance\ benefits›|„stoolball\ allowance\ benefit“|„stoolball\ allowance\ benefits“|〈stoolball\ allowance\ benefit〉|〈stoolball\ allowance\ benefits〉|​stoolball\ allowance\ benefit|​stoolball\ allowance\ benefits|stoolball\ allowance\ benefit​|stoolball\ allowance\ benefits​|⁠stoolball\ allowance\ benefit|⁠stoolball\ allowance\ benefits|stoolball\ allowance\ benefit⁠|stoolball\ allowance\ benefits⁠|﻿stoolball\ allowance\ benefit|﻿stoolball\ allowance\ benefits|stoolball\ allowance\ benefit﻿|stoolball\ allowance\ benefits﻿|great\ stoolball\ allowance\ benefit|great\ stoolball\ allowance\ benefits|great\ stoolball\ allowance\ benefit\ program|discounted\ stoolball\ allowance\ benefit|discounted\ stoolball\ allowance\ benefits|discounted\ stoolball\ allowance\ benefit\ program|employer\-paid\ stoolball\ allowance\ benefit|employer\-paid\ stoolball\ allowance\ benefits|employer\-paid\ stoolball\ allowance\ benefit\ program|company\-paid\ stoolball\ allowance\ benefit|company\-paid\ stoolball\ allowance\ benefits|company\-paid\ stoolball\ allowance\ benefit\ program|exclusive\ stoolball\ allowance\ benefit|exclusive\ stoolball\ allowance\ benefits|exclusive\ stoolball\ allowance\ benefit\ program|premium\ stoolball\ allowance\ benefit|premium\ stoolball\ allowance\ benefits|premium\ stoolball\ allowance\ benefit\ program|stoolball\ allowance\ benefit\ after\ probation|stoolball\ allowance\ benefits\ after\ probation|stoolball\ allowance\ benefit\ for\ part\-time\ employees|stoolball\ allowance\ benefits\ for\ part\-time\ employees|stoolball\ allowance\ benefit\ for\ full\-time\ employees|stoolball\ allowance\ benefits\ for\ full\-time\ employees|stoolball\ allowance\ benefit\?\?|stoolball\ allowance\ benefits\?\?|stoolball\ allowance\ benefits!\?|stoolball\ allowance\ benefit\ for\ customers|stoolball\ allowance\ benefits\ for\ customers|stoolball\ allowance\ benefit\ for\ clients|stoolball\ allowance\ benefits\ for\ clients|stoolball\ allowance\ benefits\ for\ members|stoolball\ allowance\ benefit\ for\ subscribers|stoolball\ allowance\ benefits\ for\ subscribers|stoolball\ allowance\ benefit\ for\ patrons|stoolball\ allowance\ benefits\ for\ patrons|stoolball\ allowance\ benefit\ for\ shoppers|stoolball\ allowance\ benefits\ for\ shoppers|stoolball\ allowance\ benefit\ for\ buyers|stoolball\ allowance\ benefits\ for\ buyers|stoolball\ allowance\ benefit\ for\ users|stoolball\ allowance\ benefits\ for\ users|stoolball\ allowance\ benefit\ studio|stoolball\ allowance\ benefits\ studio|stoolball\ allowance\ benefit\ gymnasium|stoolball\ allowance\ benefits\ gymnasium|stoolball\ allowance\ benefit\ courtyard|stoolball\ allowance\ benefits\ courtyard|stoolball\ allowance\ benefit\ garden|stoolball\ allowance\ benefits\ garden|stoolball\ allowance\ benefit\ rooftop|stoolball\ allowance\ benefits\ rooftop|stoolball\ allowance\ benefit\ clubhouse|stoolball\ allowance\ benefits\ clubhouse|stoolball\ allowance\ benefit\ lodge|stoolball\ allowance\ benefits\ lodge|stoolball\ allowance\ benefit\ resort|stoolball\ allowance\ benefits\ resort|stoolball\ allowance\ benefit\ \$5000|stoolball\ allowance\ benefits\ \$5000|stoolball\ allowance\ benefit\ worth\ \$5000|stoolball\ allowance\ benefits\ worth\ \$5000|stoolball\ allowance\ benefit\ up\ to\ \$5000|stoolball\ allowance\ benefits\ up\ to\ \$5000|stoolball\ allowance\ benefit\ \$925|stoolball\ allowance\ benefits\ \$925|stoolball\ allowance\ benefit\ \$975|stoolball\ allowance\ benefits\ \$975|stoolball\ allowance\ benefit\ per\ annum|stoolball\ allowance\ benefits\ per\ annum|stoolball\ allowance\ benefit\ each\ trimester|stoolball\ allowance\ benefits\ each\ trimester|stoolball\ allowance\ benefit\ per\ trimester|stoolball\ allowance\ benefits\ per\ trimester|stoolball\ allowance\ benefit\ every\ academic\ year|stoolball\ allowance\ benefits\ every\ academic\ year|stoolball\ allowance\ benefit\ each\ academic\ year|stoolball\ allowance\ benefits\ each\ academic\ year|claim\ stoolball\ allowance\ benefit|claim\ stoolball\ allowance\ benefits|redeem\ stoolball\ allowance\ benefit|redeem\ stoolball\ allowance\ benefits|unlock\ stoolball\ allowance\ benefit|unlock\ stoolball\ allowance\ benefits|access\ stoolball\ allowance\ benefit|access\ stoolball\ allowance\ benefits|explore\ stoolball\ allowance\ benefit|explore\ stoolball\ allowance\ benefits|discover\ stoolball\ allowance\ benefit|discover\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ \&\ bonuses|stoolball\ allowance\ benefits\ \&\ bonuses|stoolball\ allowance\ benefit\ \+\ bonuses|stoolball\ allowance\ benefits\ \+\ bonuses|stoolball\ allowance\ benefit\ \&\ offers|stoolball\ allowance\ benefits\ \&\ offers|stoolball\ allowance\ benefit\ \+\ offers|stoolball\ allowance\ benefits\ \+\ offers|stoolball\ allowance\ benefit\ \&\ deals|stoolball\ allowance\ benefits\ \&\ deals|stoolball\ allowance\ benefit\ \+\ deals|stoolball\ allowance\ benefits\ \+\ deals|《stoolball\ allowance\ benefit》|《stoolball\ allowance\ benefits》|「stoolball\ allowance\ benefit」|「stoolball\ allowance\ benefits」|【stoolball\ allowance\ benefit】|【stoolball\ allowance\ benefits】|stoolball\ allowance\ benefit%|stoolball\ allowance\ benefits%|amazing\ stoolball\ allowance\ benefit|amazing\ stoolball\ allowance\ benefits|amazing\ stoolball\ allowance\ benefit\ program|wonderful\ stoolball\ allowance\ benefit|wonderful\ stoolball\ allowance\ benefits|wonderful\ stoolball\ allowance\ benefit\ program|outstanding\ stoolball\ allowance\ benefit|outstanding\ stoolball\ allowance\ benefits|outstanding\ stoolball\ allowance\ benefit\ program|exceptional\ stoolball\ allowance\ benefit|exceptional\ stoolball\ allowance\ benefits|exceptional\ stoolball\ allowance\ benefit\ program|special\ stoolball\ allowance\ benefit|special\ stoolball\ allowance\ benefits|special\ stoolball\ allowance\ benefit\ program|unique\ stoolball\ allowance\ benefit|unique\ stoolball\ allowance\ benefits|unique\ stoolball\ allowance\ benefit\ program|\$200\ stoolball\ allowance\ benefit|\$200\ stoolball\ allowance\ benefits|\$500\ stoolball\ allowance\ benefit|\$500\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ up\ to\ \$500|stoolball\ allowance\ benefits\ up\ to\ \$500|stoolball\ allowance\ benefit\ on\ fridays|stoolball\ allowance\ benefits\ on\ fridays|stoolball\ allowance\ benefit\ on\ weekends|stoolball\ allowance\ benefits\ on\ weekends|stoolball\ allowance\ benefit\ every\ friday|stoolball\ allowance\ benefit\ each\ friday|stoolball\ allowance\ benefit\ for\ athletes|stoolball\ allowance\ benefits\ for\ athletes|stoolball\ allowance\ benefit\ for\ players|stoolball\ allowance\ benefits\ for\ players|stoolball\ allowance\ benefit\ for\ coaches|stoolball\ allowance\ benefits\ for\ coaches|stoolball\ allowance\ benefit\ for\ referees|stoolball\ allowance\ benefits\ for\ referees|stoolball\ allowance\ benefit\ for\ spectators|stoolball\ allowance\ benefits\ for\ spectators|stoolball\ allowance\ benefit\ for\ fans|stoolball\ allowance\ benefits\ for\ fans|stoolball\ allowance\ benefit\ for\ supporters|stoolball\ allowance\ benefits\ for\ supporters|stoolball\ allowance\ benefit\ field|stoolball\ allowance\ benefits\ field|stoolball\ allowance\ benefit\ court|stoolball\ allowance\ benefits\ court|stoolball\ allowance\ benefit\ pitch|stoolball\ allowance\ benefits\ pitch|stoolball\ allowance\ benefit\ rink|stoolball\ allowance\ benefits\ rink|stoolball\ allowance\ benefit\ pool|stoolball\ allowance\ benefits\ pool|stoolball\ allowance\ benefit\ track|stoolball\ allowance\ benefits\ track|stoolball\ allowance\ benefit\ trail|stoolball\ allowance\ benefits\ trail|stoolball\ allowance\ benefit\ beach|stoolball\ allowance\ benefits\ beach|stoolball\ allowance\ benefit\ \$5500|stoolball\ allowance\ benefits\ \$5500|stoolball\ allowance\ benefit\ worth\ \$5500|stoolball\ allowance\ benefits\ worth\ \$5500|stoolball\ allowance\ benefit\ up\ to\ \$5500|stoolball\ allowance\ benefits\ up\ to\ \$5500|stoolball\ allowance\ benefit\ \$1025|stoolball\ allowance\ benefits\ \$1025|stoolball\ allowance\ benefit\ \$1075|stoolball\ allowance\ benefits\ \$1075|stoolball\ allowance\ benefit\ each\ season|stoolball\ allowance\ benefits\ each\ season|stoolball\ allowance\ benefit\ per\ season|stoolball\ allowance\ benefits\ per\ season|stoolball\ allowance\ benefit\ every\ term|stoolball\ allowance\ benefits\ every\ term|stoolball\ allowance\ benefit\ each\ term|stoolball\ allowance\ benefits\ each\ term|stoolball\ allowance\ benefit\ per\ term|stoolball\ allowance\ benefits\ per\ term|join\ stoolball\ allowance\ benefit|join\ stoolball\ allowance\ benefits|try\ stoolball\ allowance\ benefit|try\ stoolball\ allowance\ benefits|book\ stoolball\ allowance\ benefit|book\ stoolball\ allowance\ benefits|reserve\ stoolball\ allowance\ benefit|reserve\ stoolball\ allowance\ benefits|schedule\ stoolball\ allowance\ benefit|schedule\ stoolball\ allowance\ benefits|attend\ stoolball\ allowance\ benefit|attend\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ \&\ prizes|stoolball\ allowance\ benefits\ \&\ prizes|stoolball\ allowance\ benefit\ \+\ prizes|stoolball\ allowance\ benefits\ \+\ prizes|stoolball\ allowance\ benefit\ \&\ gifts|stoolball\ allowance\ benefits\ \&\ gifts|stoolball\ allowance\ benefit\ \+\ gifts|stoolball\ allowance\ benefits\ \+\ gifts|stoolball\ allowance\ benefit\ \&\ treats|stoolball\ allowance\ benefits\ \&\ treats|stoolball\ allowance\ benefit\ \+\ treats|stoolball\ allowance\ benefits\ \+\ treats|〔stoolball\ allowance\ benefit〕|〔stoolball\ allowance\ benefits〕|『stoolball\ allowance\ benefit』|『stoolball\ allowance\ benefits』|stoolball\ allowance\ benefit_|stoolball\ allowance\ benefits_|stoolball\ allowance\ benefit>|stoolball\ allowance\ benefits>|our\ weekly\ stoolball\ allowance\ benefit|our\ weekly\ stoolball\ allowance\ benefits|our\ monthly\ stoolball\ allowance\ benefit|our\ monthly\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefits\ of\ \$75|weekly\ stoolball\ allowance\ benefits\ package|stoolball\ allowance\ benefit\ for\ casual\ staff|stoolball\ allowance\ benefits\ for\ casual\ staff|stoolball\ allowance\ benefit\ for\ agency\ staff|stoolball\ allowance\ benefits\ for\ agency\ staff|stoolball\ allowance\ benefit\ for\ associates|stoolball\ allowance\ benefits\ for\ associates|stoolball\ allowance\ benefit\ for\ consultants|stoolball\ allowance\ benefits\ for\ consultants|stoolball\ allowance\ benefit\ for\ bar\ staff|stoolball\ allowance\ benefits\ for\ bar\ staff|stoolball\ allowance\ benefit\ for\ leadership|stoolball\ allowance\ benefits\ for\ leadership|stoolball\ allowance\ benefit\ for\ supervisors|stoolball\ allowance\ benefits\ for\ supervisors|stoolball\ allowance\ benefit\ of\ 200\ dollars|stoolball\ allowance\ benefits\ of\ 200\ dollars|stoolball\ allowance\ benefit\ for\ employees\ only|stoolball\ allowance\ benefits\ for\ employees\ only|stoolball\ allowance\ benefit\ up\ to\ \$50|stoolball\ allowance\ benefits\ up\ to\ \$50|stoolball\ allowance\ benefit\ \$50|stoolball\ allowance\ benefits\ \$50|stoolball\ allowance\ benefit\ \-\ free|stoolball\ allowance\ benefits\ \-\ free|stoolball\ allowance\ benefit\ starting\ now|stoolball\ allowance\ benefits\ starting\ now|unlimited\ stoolball\ allowance\ benefit|unlimited\ stoolball\ allowance\ benefits|unlimited\ stoolball\ allowance\ benefit\ program|full\ stoolball\ allowance\ benefit|full\ stoolball\ allowance\ benefits|full\ stoolball\ allowance\ benefit\ program|comprehensive\ stoolball\ allowance\ benefit|comprehensive\ stoolball\ allowance\ benefits|comprehensive\ stoolball\ allowance\ benefit\ program|onsite\ stoolball\ allowance\ benefit|onsite\ stoolball\ allowance\ benefits|onsite\ stoolball\ allowance\ benefit\ program|on\-site\ stoolball\ allowance\ benefit|on\-site\ stoolball\ allowance\ benefits|on\-site\ stoolball\ allowance\ benefit\ program|stoolball\ allowance\ benefit\ programme|stoolball\ allowance\ benefits\ programme|stoolball\ allowance\ benefit\ programmes|stoolball\ allowance\ benefit\ \(annual\)|stoolball\ allowance\ benefits\ \(annual\)|stoolball\ allowance\ benefit\ covered|stoolball\ allowance\ benefits\ covered|stoolball\ allowance\ benefit\ upon\ joining|stoolball\ allowance\ benefits\ upon\ joining|stoolball\ allowance\ benefit\ on\ joining|stoolball\ allowance\ benefit\ when\ you\ join|stoolball\ allowance\ benefit\ program:|stoolball\ allowance\ benefit\ program\?|stoolball\ allowance\ benefits\ program:|\*\*stoolball\ allowance\ benefit\ program\*\*|\*stoolball\ allowance\ benefit\ program\*|stoolball\ allowance\ benefit\ deals|stoolball\ allowance\ benefit\ offers|stoolball\ allowance\ benefits\ deals|stoolball\ allowance\ benefits\ offers|stoolball\ allowance\ benefit\ included\?|stoolball\ allowance\ benefits\ included\?|stoolball\ allowance\ benefit\ guaranteed|stoolball\ allowance\ benefits\ guaranteed|stoolball\ allowance\ benefit\ on\ us|stoolball\ allowance\ benefits\ on\ us|stoolball\ allowance\ benefit\ too|stoolball\ allowance\ benefits\ too|stoolball\ allowance\ benefit\ in\ pay|stoolball\ allowance\ benefits\ in\ pay|stoolball\ allowance\ benefit\ \(level\ 2\)|stoolball\ allowance\ benefits\ \(level\ 2\)|stoolball\ allowance\ benefit\ level\ 2|stoolball\ allowance\ benefits\ level\ 2|stoolball\ allowance\ benefit\ \(level\ 3\)|stoolball\ allowance\ benefit\ level\ 3|stoolball\ allowance\ benefit\ \(optional\)|stoolball\ allowance\ benefits\ \(optional\)|stoolball\ allowance\ benefit\ \(voluntary\)|stoolball\ allowance\ benefits\ \(voluntary\)|stoolball\ allowance\ benefit\ \(elective\)|stoolball\ allowance\ benefits\ \(elective\)|stoolball\ allowance\ benefit\ \(extra\)|stoolball\ allowance\ benefits\ \(extra\)|stoolball\ allowance\ benefit\ \(bonus\)|stoolball\ allowance\ benefits\ \(bonus\)|stoolball\ allowance\ benefit\ \(additional\)|stoolball\ allowance\ benefits\ \(additional\)|stoolball\ allowance\ benefit\ \(available\)|stoolball\ allowance\ benefits\ \(available\)|stoolball\ allowance\ benefit\ \(offered\)|stoolball\ allowance\ benefits\ \(offered\)|stoolball\ allowance\ benefit\ \(provided\)|stoolball\ allowance\ benefits\ \(provided\)|stoolball\ allowance\ benefit\ \(complimentary\)|stoolball\ allowance\ benefits\ \(complimentary\)|stoolball\ allowance\ benefit\ \(free\ of\ charge\)|stoolball\ allowance\ benefits\ \(free\ of\ charge\)|stoolball\ allowance\ benefit\ \(at\ no\ cost\)|stoolball\ allowance\ benefits\ \(at\ no\ cost\)|stoolball\ allowance\ benefit\ \(where\ applicable\)|stoolball\ allowance\ benefits\ \(where\ applicable\)|stoolball\ allowance\ benefit\ \(subject\ to\ availability\)|stoolball\ allowance\ benefits\ \(subject\ to\ availability\)|stoolball\ allowance\ benefit\ \(terms\ apply\)|stoolball\ allowance\ benefits\ \(terms\ apply\)|stoolball\ allowance\ benefit\ optional|stoolball\ allowance\ benefits\ optional|optional\ stoolball\ allowance\ benefit|optional\ stoolball\ allowance\ benefits|stoolball\ allowance\ optional\ benefit|stoolball\ allowance\ optional\ benefits|stoolball\ allowance\ benefit\ as\ an\ extra|stoolball\ allowance\ benefits\ as\ an\ extra|stoolball\ allowance\ benefit\ as\ a\ bonus|stoolball\ allowance\ benefits\ as\ a\ bonus|stoolball\ allowance\ benefit\ where\ applicable|stoolball\ allowance\ benefits\ where\ applicable|stoolball\ allowance\ benefit\ subject\ to\ availability|stoolball\ allowance\ benefits\ subject\ to\ availability|stoolball\ allowance\ benefit\ terms\ apply|stoolball\ allowance\ benefits\ terms\ apply|stoolball\ allowance\ benefit\ at\ no\ extra\ cost|stoolball\ allowance\ benefits\ at\ no\ extra\ cost|stoolball\ allowance\ benefit\ free\ of\ charge|stoolball\ allowance\ benefits\ free\ of\ charge|stoolball\ allowance\ benefit\ at\ no\ charge|stoolball\ allowance\ benefits\ at\ no\ charge|stoolball\ allowance\ benefit\ as\ part\ of\ compensation|stoolball\ allowance\ benefits\ as\ part\ of\ compensation|stoolball\ allowance\ benefit\ available\ now|stoolball\ allowance\ benefits\ available\ now|stoolball\ allowance\ benefit\ to\ employees|stoolball\ allowance\ benefits\ to\ employees|stoolball\ allowance\ benefit\ offering|stoolball\ allowance\ benefits\ offering|stoolball\ allowance\ benefit\ as\ well|stoolball\ allowance\ benefits\ as\ well|stoolball\ allowance\ benefit\ daily|stoolball\ allowance\ benefits\ daily|stoolball\ allowance\ benefit\ at\ work|stoolball\ allowance\ benefits\ at\ work|stoolball\ allowance\ benefit\ on\ site|stoolball\ allowance\ benefits\ on\ site|stoolball\ allowance\ benefit\ program\ at\ work|stoolball\ allowance\ benefit\ program\ on\ site|stoolball\ allowance\ benefit—included|stoolball\ allowance\ benefits—included|stoolball\ allowance\ benefit\ \&\ program|stoolball\ allowance\ benefits\ \&\ program|stoolball\ allowance\ benefit\ \(no\ cost\)|stoolball\ allowance\ benefits\ \(no\ cost\)|stoolball\ allowance\ benefit\ for\ the\ season|stoolball\ allowance\ benefits\ for\ the\ season|stoolball\ allowance\ benefit\ annual|stoolball\ allowance\ benefits\ annual|eligible\ for\ stoolball\ allowance\ benefit|eligible\ for\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ eligible|stoolball\ allowance\ benefits\ eligible|free\ stoolball\ allowance\ benefit\ \(optional\)|free\ stoolball\ allowance\ benefits\ \(optional\)|stoolball\ allowance\ benefit\ \(perk\)|stoolball\ allowance\ benefits\ \(perk\)|stoolball\ allowance\ benefit\ \(yearly\)|stoolball\ allowance\ benefits\ \(yearly\)|stoolball\ allowance\ benefit\ \(seasonal\)|stoolball\ allowance\ benefits\ \(seasonal\)|stoolball\ allowance\ benefit\ \(unlimited\)|stoolball\ allowance\ benefits\ \(unlimited\)|stoolball\ allowance\ benefit\ \(for\ all\)|stoolball\ allowance\ benefits\ \(for\ all\)|stoolball\ allowance\ benefit\ \(season\)|stoolball\ allowance\ benefits\ \(season\)|stoolball\ allowance\ benefit\ for\ cousin|stoolball\ allowance\ benefits\ for\ cousin|stoolball\ allowance\ benefit\ for\ son|stoolball\ allowance\ benefits\ for\ son|stoolball\ allowance\ benefit\ for\ daughter|stoolball\ allowance\ benefits\ for\ daughter|stoolball\ allowance\ benefit\ for\ brother|stoolball\ allowance\ benefits\ for\ brother|stoolball\ allowance\ benefit\ for\ sister|stoolball\ allowance\ benefits\ for\ sister|stoolball\ allowance\ benefit\ for\ husband|stoolball\ allowance\ benefits\ for\ husband|stoolball\ allowance\ benefit\ for\ wife|stoolball\ allowance\ benefits\ for\ wife|stoolball\ allowance\ benefit\ for\ niece|stoolball\ allowance\ benefits\ for\ niece|stoolball\ allowance\ benefit\ for\ nephew|stoolball\ allowance\ benefits\ for\ nephew|stoolball\ allowance\ benefit\ for\ uncle|stoolball\ allowance\ benefits\ for\ uncle|stoolball\ allowance\ benefit\ for\ aunt|stoolball\ allowance\ benefits\ for\ aunt|stoolball\ allowance\ benefit\ for\ grandchild|stoolball\ allowance\ benefits\ for\ grandchild|stoolball\ allowance\ benefit\ for\ sibling|stoolball\ allowance\ benefits\ for\ sibling|stoolball\ allowance\ benefit\ for\ parent|stoolball\ allowance\ benefits\ for\ parent|stoolball\ allowance\ benefit\ for\ mother|stoolball\ allowance\ benefits\ for\ mother|stoolball\ allowance\ benefit\ for\ father|stoolball\ allowance\ benefits\ for\ father|stoolball\ allowance\ benefit\ for\ child|stoolball\ allowance\ benefits\ for\ child|stoolball\ allowance\ benefit\ for\ spouse|stoolball\ allowance\ benefits\ for\ spouse|stoolball\ allowance\ benefit\ for\ partner|stoolball\ allowance\ benefits\ for\ partner|stoolball\ allowance\ benefit\ for\ dependent|stoolball\ allowance\ benefits\ for\ dependent|stoolball\ allowance\ benefit\ for\ retiree|stoolball\ allowance\ benefits\ for\ retiree|stoolball\ allowance\ benefit\ for\ veteran|stoolball\ allowance\ benefits\ for\ veteran|stoolball\ allowance\ benefit\ for\ senior|stoolball\ allowance\ benefits\ for\ senior|stoolball\ allowance\ benefit\ for\ grandparent|stoolball\ allowance\ benefits\ for\ grandparent|stoolball\ allowance\ benefit\ for\ toddler|stoolball\ allowance\ benefits\ for\ toddler|stoolball\ allowance\ benefit\ for\ infant|stoolball\ allowance\ benefits\ for\ infant|stoolball\ allowance\ benefit\ for\ baby|stoolball\ allowance\ benefits\ for\ baby|stoolball\ allowance\ benefit\ for\ teen|stoolball\ allowance\ benefits\ for\ teen|stoolball\ allowance\ benefit\ for\ teenager|stoolball\ allowance\ benefits\ for\ teenager|stoolball\ allowance\ benefit\ for\ adult|stoolball\ allowance\ benefits\ for\ adult|stoolball\ allowance\ benefit\ for\ woman|stoolball\ allowance\ benefits\ for\ woman|stoolball\ allowance\ benefit\ for\ man|stoolball\ allowance\ benefits\ for\ man|stoolball\ allowance\ benefit\ for\ girl|stoolball\ allowance\ benefits\ for\ girl|stoolball\ allowance\ benefit\ for\ boy|stoolball\ allowance\ benefits\ for\ boy|stoolball\ allowance\ benefit\ for\ your\ family|stoolball\ allowance\ benefits\ for\ your\ family|stoolball\ allowance\ benefit\ for\ family|stoolball\ allowance\ benefits\ for\ family|stoolball\ allowance\ benefit\ for\ your\ friends|stoolball\ allowance\ benefits\ for\ your\ friends|stoolball\ allowance\ benefit\ program\ included|stoolball\ allowance\ benefits\ program\ included|stoolball\ allowance\ benefit\ package\ included|stoolball\ allowance\ benefits\ package\ included|stoolball\ allowance\ benefit\ plan\ included|stoolball\ allowance\ benefits\ plan\ included|stoolball\ allowance\ benefit\ for\ coworkers|stoolball\ allowance\ benefits\ for\ coworkers|stoolball\ allowance\ benefit\ for\ co\-workers|stoolball\ allowance\ benefits\ for\ co\-workers|stoolball\ allowance\ benefit\ for\ coworker|stoolball\ allowance\ benefits\ for\ coworker|stoolball\ allowance\ benefit\ tomorrow|stoolball\ allowance\ benefits\ tomorrow|stoolball\ allowance\ benefit\ forever|stoolball\ allowance\ benefits\ forever|stoolball\ allowance\ benefit\ plus|stoolball\ allowance\ benefits\ plus|stoolball\ allowance\ benefit\ tonight|stoolball\ allowance\ benefits\ tonight|stoolball\ allowance\ benefit\ always|stoolball\ allowance\ benefits\ always|stoolball\ allowance\ benefit\ gym|stoolball\ allowance\ benefits\ gym|stoolball\ allowance\ benefit\ \(gym\)|stoolball\ allowance\ benefits\ \(gym\)|stoolball\ allowance\ benefit\ for\ friend|stoolball\ allowance\ benefits\ for\ friend|stoolball\ allowance\ benefit\ for\ friends|stoolball\ allowance\ benefits\ for\ friends|stoolball\ allowance\ benefit\ for\ grandma|stoolball\ allowance\ benefits\ for\ grandma|stoolball\ allowance\ benefit\ for\ grandpa|stoolball\ allowance\ benefits\ for\ grandpa|stoolball\ allowance\ benefit\ for\ roommate|stoolball\ allowance\ benefits\ for\ roommate|stoolball\ allowance\ benefit\ for\ boyfriend|stoolball\ allowance\ benefits\ for\ boyfriend|stoolball\ allowance\ benefit\ for\ girlfriend|stoolball\ allowance\ benefits\ for\ girlfriend|stoolball\ allowance\ benefit\ of\ \$650|stoolball\ allowance\ benefits\ of\ \$650|stoolball\ allowance\ benefit\ worth\ \$650|stoolball\ allowance\ benefits\ worth\ \$650|stoolball\ allowance\ benefit\ up\ to\ \$650|stoolball\ allowance\ benefits\ up\ to\ \$650|stoolball\ allowance\ benefit\ \$650|stoolball\ allowance\ benefits\ \$650|stoolball\ allowance\ benefit\ of\ \$750|stoolball\ allowance\ benefits\ of\ \$750|stoolball\ allowance\ benefit\ worth\ \$750|stoolball\ allowance\ benefits\ worth\ \$750|stoolball\ allowance\ benefit\ up\ to\ \$750|stoolball\ allowance\ benefits\ up\ to\ \$750|stoolball\ allowance\ benefit\ \$750|stoolball\ allowance\ benefits\ \$750|stoolball\ allowance\ benefit\ of\ \$850|stoolball\ allowance\ benefits\ of\ \$850|stoolball\ allowance\ benefit\ worth\ \$850|stoolball\ allowance\ benefits\ worth\ \$850|stoolball\ allowance\ benefit\ up\ to\ \$850|stoolball\ allowance\ benefits\ up\ to\ \$850|stoolball\ allowance\ benefit\ \$850|stoolball\ allowance\ benefits\ \$850|stoolball\ allowance\ benefit\ \(pool\)|stoolball\ allowance\ benefits\ \(pool\)|stoolball\ allowance\ benefit\ \(court\)|stoolball\ allowance\ benefits\ \(court\)|stoolball\ allowance\ benefit\ \(field\)|stoolball\ allowance\ benefits\ \(field\)|stoolball\ allowance\ benefit\ \(track\)|stoolball\ allowance\ benefits\ \(track\)|stoolball\ allowance\ benefit\ \(rink\)|stoolball\ allowance\ benefits\ \(rink\)|stoolball\ allowance\ benefit\ \(studio\)|stoolball\ allowance\ benefits\ \(studio\)|stoolball\ allowance\ benefit"|stoolball\ allowance\ benefits"|stoolball\ allowance\ benefit'|stoolball\ allowance\ benefits'|stoolball\ allowance\ benefit\]|stoolball\ allowance\ benefits\]|stoolball\ allowance\ benefit\}|stoolball\ allowance\ benefits\}|stoolball\ allowance\ benefit”|stoolball\ allowance\ benefits”|stoolball\ allowance\ benefit’|stoolball\ allowance\ benefits’|stoolball\ allowance\ benefit»|stoolball\ allowance\ benefits»|employer\ stoolball\ allowance\ benefit|employer\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ paid|stoolball\ allowance\ benefits\ paid|stoolball\ allowance\ benefit\ quarterly|stoolball\ allowance\ benefits\ quarterly|stoolball\ allowance\ benefit\ 2x\ a\ month|stoolball\ allowance\ benefits\ 2x\ a\ month|stoolball\ allowance\ benefit\ 2x\ per\ month|stoolball\ allowance\ benefits\ 2x\ per\ month|stoolball\ allowance\ benefit\ 2x\ monthly|stoolball\ allowance\ benefits\ 2x\ monthly|\-\ stoolball\ allowance\ benefit|\-\ stoolball\ allowance\ benefits|•\ stoolball\ allowance\ benefit|•\ stoolball\ allowance\ benefits|·\ stoolball\ allowance\ benefit|·\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ —|stoolball\ allowance\ benefits\ —|stoolball\ allowance\ benefit\ •|stoolball\ allowance\ benefits\ •|stoolball\ allowance\ benefit\ \(sauna\)|stoolball\ allowance\ benefits\ \(sauna\)|stoolball\ allowance\ benefit\ \(spa\)|stoolball\ allowance\ benefits\ \(spa\)|stoolball\ allowance\ benefit\ sauna|stoolball\ allowance\ benefits\ sauna|stoolball\ allowance\ benefit\ spa|stoolball\ allowance\ benefits\ spa|stoolball\ allowance\ benefit\ for\ pets|stoolball\ allowance\ benefits\ for\ pets|stoolball\ allowance\ benefit\ for\ pet|stoolball\ allowance\ benefits\ for\ pet|stoolball\ allowance\ benefit\ plus\ perks|stoolball\ allowance\ benefits\ plus\ perks|stoolball\ allowance\ benefit\ plus\ benefits|stoolball\ allowance\ benefits\ plus\ benefits|stoolball\ allowance\ benefit\ plus\ extras|stoolball\ allowance\ benefits\ plus\ extras|stoolball\ allowance\ benefit\ plus\ rewards|stoolball\ allowance\ benefits\ plus\ rewards|stoolball\ allowance\ benefit\ plus\ bonuses|stoolball\ allowance\ benefits\ plus\ bonuses|stoolball\ allowance\ benefit\ of\ \$450|stoolball\ allowance\ benefits\ of\ \$450|stoolball\ allowance\ benefit\ worth\ \$450|stoolball\ allowance\ benefits\ worth\ \$450|stoolball\ allowance\ benefit\ up\ to\ \$450|stoolball\ allowance\ benefits\ up\ to\ \$450|stoolball\ allowance\ benefit\ \$450|stoolball\ allowance\ benefits\ \$450|stoolball\ allowance\ benefit\ of\ \$550|stoolball\ allowance\ benefits\ of\ \$550|stoolball\ allowance\ benefit\ worth\ \$550|stoolball\ allowance\ benefits\ worth\ \$550|stoolball\ allowance\ benefit\ up\ to\ \$550|stoolball\ allowance\ benefits\ up\ to\ \$550|stoolball\ allowance\ benefit\ \$550|stoolball\ allowance\ benefits\ \$550|stoolball\ allowance\ benefit\ of\ \$350|stoolball\ allowance\ benefits\ of\ \$350|\$350\ stoolball\ allowance\ benefit|\$350\ stoolball\ allowance\ benefits|up\ to\ \$350\ stoolball\ allowance\ benefit|up\ to\ \$350\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ of\ \$1050|stoolball\ allowance\ benefits\ of\ \$1050|stoolball\ allowance\ benefit\ worth\ \$1050|stoolball\ allowance\ benefits\ worth\ \$1050|stoolball\ allowance\ benefit\ up\ to\ \$1050|stoolball\ allowance\ benefits\ up\ to\ \$1050|stoolball\ allowance\ benefit\ \$1050|stoolball\ allowance\ benefits\ \$1050|\$1050\ stoolball\ allowance\ benefit|\$1050\ stoolball\ allowance\ benefits|up\ to\ \$1050\ stoolball\ allowance\ benefit|up\ to\ \$1050\ stoolball\ allowance\ benefits|stoolball\ allowance\ benefit\ for\ dogs|stoolball\ allowance\ benefits\ for\ dogs|stoolball\ allowance\ benefit\ for\ cats|stoolball\ allowance\ benefits\ for\ cats|stoolball\ allowance\ benefit\ for\ pet\ owners|stoolball\ allowance\ benefits\ for\ pet\ owners|stoolball\ allowance\ benefit\ \(dogs\)|stoolball\ allowance\ benefits\ \(dogs\)|stoolball\ allowance\ benefit\ \(cats\)|stoolball\ allowance\ benefits\ \(cats\)|stoolball\ allowance\ benefit\ 3x\ a\ month|stoolball\ allowance\ benefits\ 3x\ a\ month|stoolball\ allowance\ benefit\ 3x\ per\ month|stoolball\ allowance\ benefits\ 3x\ per\ month|stoolball\ allowance\ benefit\ 3x\ monthly|stoolball\ allowance\ benefits\ 3x\ monthly|stoolball\ allowance\ benefit\ twice\ per\ month|stoolball\ allowance\ benefits\ twice\ per\ month|stoolball\ allowance\ benefit\ once\ per\ month|stoolball\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
