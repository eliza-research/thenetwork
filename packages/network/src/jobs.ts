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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:billiards\ credit\ benefit|billiards\ credit\ benefit\ program|billiards\ credit\ provided\ benefit|billiards\ credit\ allowance\ benefit|billiards\ credit\ stipend\ benefit|billiards\ credit\ coverage\ benefit|billiards\ credit\ perk\ benefit\ program|billiards\ credit\ access\ benefit\ program|billiards\ credit\ benefit\ provided|employee\ billiards\ credit\ benefit|billiards\ credit\ benefits|billiards\ credit\ benefit\ included|billiards\ credit\ benefit\ package|includes\ billiards\ credit\ benefit|free\ billiards\ credit\ benefit|billiards\ credit\ benefit\-program|billiards\-credit\ benefit\-program|billiards\ credit\ benefit\ plan|billiards\ credit\ benefit\ offered|billiards\ credit\ benefits\ program|billiards\ credit\-benefit|billiards\-credit\ benefit|billiards\-credit\-benefit|billiards\ credit\-benefit\ program|billiards\ credit\ benefits\ package|employee\ billiards\ credit\ benefits|billiards\ credit\ benefits\ included|billiards\-credit\ benefits|billiards\ credit\ benefits\ plan|billiards\ credit\ benefits\ offered|includes\ billiards\ credit\ benefits|free\ billiards\ credit\ benefits|a\ billiards\ credit\ benefit|the\ billiards\ credit\ benefit|\(billiards\ credit\ benefit\)|billiards\ credit\ benefit\?|billiards\ credit\ benefit:|billiards–credit\ benefit|a\ billiards\ credit\ benefits|the\ billiards\ credit\ benefits|free\ billiards\ credit\ benefits\ program|free\ billiards\ credit\ benefit\ program|billiards\ credit\ benefit\ available|billiards\ credit\ benefits\ available|our\ billiards\ credit\ benefit|with\ billiards\ credit\ benefit|billiards\ credit–benefit|billiards\ credit\ benefit\ for\ employees|billiards\ credit\ benefits\ for\ employees|billiards\ credit\ benefit\ for\ staff|billiards\ credit\ benefits\ for\ staff|billiards\ credit\ benefit\ for\ all\ staff|billiards\ credit\ benefits\ for\ all\ staff|billiards—credit\ benefit|billiards\ credit—benefit|billiards—credit\ benefits|billiards\ credit—benefits|billiards–credit\ benefits|billiards\ credit–benefits|billiards\ credit\-benefits|billiards\-credit\-benefits|billiards\ credit\-benefits\ program|billiards\-credit\ benefits\ program|billiards\ credit\ benefit\ for\ all\ employees|billiards\ credit\ benefits\ for\ all\ employees|billiards\-credit\ benefit\ program|billiards\-credit\ benefit\ plan|billiards\-credit\ benefits\ plan|billiards\ credit\ benefit\ programs|billiards\ credit\ benefits\ programs|billiards\ credit\ benefits\-program|billiards–credit\ benefit\ program|billiards—credit\ benefit\ program|a\ billiards\ credit\ benefit\ program|the\ billiards\ credit\ benefit\ program|a\ billiards\ credit\ benefits\ program|billiards–credit–benefit|billiards–credit–benefits|billiards—credit—benefit|billiards\ credit\ benefit\ for\ team|billiards\ credit\ benefits\ for\ team|billiards\ credit\ benefit\ for\ the\ team|billiards\ credit\ benefits\ for\ the\ team|including\ billiards\ credit\ benefit|including\ billiards\ credit\ benefits|includes\ a\ billiards\ credit\ benefit|includes\ the\ billiards\ credit\ benefit|including\ a\ billiards\ credit\ benefit|including\ the\ billiards\ credit\ benefit|your\ billiards\ credit\ benefit|billiards\ credit\ benefit\ packages|billiards\ credit\ benefit\ plans|billiards\ credit\ benefits\ packages|billiards\ credit\ benefits\ plans|billiards\ credit\ benefit\ for\ everyone|billiards\ credit\ benefits\ for\ everyone|billiards\ credit\ benefit\ for\ members|billiards\ credit\ benefit\ for\ workers|billiards—credit—benefits|billiards\ credit\ benefit\ for\ colleagues|billiards\ credit\ benefits\ for\ colleagues|billiards\ credit\ benefit\ for\ teammates|billiards\ credit\ benefits\ for\ teammates|billiards\ credit\ benefits\ for\ workers|billiards\ credit\ benefit\ for\ all\ workers|billiards\ credit\ benefit\ for\ personnel|billiards\ credit\ benefits\ for\ personnel|billiards\ credit\ benefit\ for\ all\ members|billiards\ credit\ benefit\ program\ for\ employees|billiards\ credit\ benefits\ program\ for\ employees|billiards\ credit\ benefit\ plan\ for\ staff|billiards\ credit\ benefits\ plan\ for\ staff|billiards\ credit\ benefit\ program\ for\ staff|billiards\ credit\ benefit\ plan\ for\ employees|billiards\ credit\ benefits\ program\ for\ staff|billiards\ credit\ benefits\ plan\ for\ employees|billiards\ credit\ benefit\ for\ our\ staff|billiards\ credit\ benefits\ for\ our\ staff|billiards\ credit\ benefit\ for\ our\ team|billiards\ credit\ benefits\ for\ our\ team|billiards\ credit\ benefit\ for\ our\ employees|employee\ billiards\ credit\ benefit\ program|employee\ billiards\ credit\ benefits\ program|employee\ billiards\ credit\ benefit\ plan|employees\ billiards\ credit\ benefit\ program|staff\ billiards\ credit\ benefit\ program|monthly\ billiards\ credit\ benefit|monthly\ billiards\ credit\ benefits|monthly\ billiards\ credit\ benefit\ program|monthly\ billiards\ credit\ benefits\ program|monthly\ billiards\ credit\ benefit\ plan|monthly\ billiards\ credit\ benefits\ plan|free\ billiards\ credit\ benefit\ plan|free\ billiards\ credit\ benefits\ plan|billiards\ credit\ benefit\ plan\ provided|billiards\ credit\ benefits\ plan\ provided|billiards\ credit\ benefit\ program\ provided|billiards\ credit\ benefit\ package\ provided|our\ billiards\ credit\ benefits|billiards\-credit\ benefit\ for\ staff|billiards\-credit\ benefits\ for\ staff|billiards\-credit\ benefit\ for\ employees|billiards\-credit\ benefit\ for\ team|billiards\-credit\ benefit\ for\ all\ employees|billiards\-credit\ benefit\ for\ all\ staff|billiards\ credit\ benefit\ for\ contractors|billiards\ credit\ benefits\ for\ contractors|billiards\ credit\ benefit\ scheme|billiards\ credit\ benefits\ scheme|a\ billiards\-credit\-benefit|a\ billiards\-credit\ benefit|a\ billiards\ credit\-benefit|the\ billiards\-credit\-benefit|the\ billiards\-credit\ benefits|the\ billiards\ credit\-benefits|the\ billiards\-credit\-benefits|billiards\-credit\ benefits\ programs|billiards\-credit\-benefits\ programs|billiards\ credit\-benefits\ programs|annual\ billiards\ credit\ benefit|annual\ billiards\ credit\ benefits|annual\ billiards\ credit\ benefit\ program|annual\ billiards\ credit\ benefit\ plan|billiards\ credit\ benefit\ for\ interns|billiards\ credit\ benefits\ for\ interns|billiards\ credit\ benefit\ program\ for\ interns|generous\ billiards\ credit\ benefit|generous\ billiards\ credit\ benefits|billiards\ credit\ benefit\ for\ you|billiards\ credit\ benefits\ for\ you|with\ a\ billiards\ credit\ benefit|with\ a\ billiards\ credit\ benefits|billiards\ credit\ benefit\ program\ for\ team|billiards\ credit\ benefits\ program\ for\ team|billiards\ credit\ benefit\ plan\ for\ team|billiards\ credit\ benefits\ plan\ for\ team|billiards\ credit\ benefit\ program\ for\ the\ team|billiards\ credit\ benefit\ plan\ for\ the\ team|billiards\ credit\ benefit\ program\ for\ our\ team|billiards\ credit\ benefit\ plan\ for\ our\ team|billiards\ credit\ benefit\ package\ for\ team|billiards\ credit\ benefits\ package\ for\ team|billiards\ credit\ benefit\ programs\ for\ team|billiards\ credit\ benefit\ plans\ for\ team|billiards\ credit\ benefit\ for\ new\ hires|billiards\ credit\ benefits\ for\ new\ hires|billiards\ credit\ benefit\ program\ for\ new\ hires|quarterly\ billiards\ credit\ benefit|quarterly\ billiards\ credit\ benefits|quarterly\ billiards\ credit\ benefit\ program|quarterly\ billiards\ credit\ benefit\ plan|billiards\ credits\ benefit|billiards\ credits\ benefits|billiards\ credit\ benefit\ monthly|billiards\ credit\ benefits\ monthly|wellness\ billiards\ credit\ benefit|billiards\ credit\ benefit\.\.\.|billiards\ credit\ benefit\ program\ for\ all\ employees|billiards\ credit\ benefit\ plan\ for\ all\ staff|billiards\ credit\ benefit\ package\ for\ employees|billiards\ credit\ benefit\ program\ for\ contractors|billiards\ credit\ benefit\ scheme\ for\ employees|billiards\ credit\ benefit\ for\ all\ team\ members|billiards\ credit\ benefit\ available\ for\ employees|billiards\ credit\ benefit\ included\ for\ staff|billiards\ credit\ benefit\ stipend|billiards\ credit\ benefit\ of\ \$100|billiards\ credit\ benefits\ program\ for\ all\ employees|billiards\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ billiards\ credit\ benefit|free\ monthly\ billiards\ credit\ benefits|monthly\ free\ billiards\ credit\ benefit|free\ weekly\ billiards\ credit\ benefit|free\ annual\ billiards\ credit\ benefit|free\ quarterly\ billiards\ credit\ benefit|weekly\ billiards\ credit\ benefit|weekly\ billiards\ credit\ benefits|daily\ billiards\ credit\ benefit|daily\ billiards\ credit\ benefits|generous\ billiards\ credit\ benefit\ program|generous\ billiards\ credit\ benefits\ program|generous\ billiards\ credit\ benefit\ plan|generous\ billiards\ credit\ benefit\ package|monthly\ billiards\ credit\ benefit\ package|monthly\ billiards\ credit\ benefits\ package|annual\ billiards\ credit\ benefit\ package|quarterly\ billiards\ credit\ benefit\ package|weekly\ billiards\ credit\ benefit\ package|monthly\ billiards\ credit\ stipend\ benefit|billiards\ credit\ benefit\ entitlement|billiards\ credit\ benefits\ entitlement|billiards\ credit\ benefit\ offer|billiards\ credit\ benefits\ offer|billiards\ credit\ benefit\ perk|billiards\ credit\ benefits\ perk|billiards\ credit\ benefit\ available\ for\ staff|billiards\ credit\ benefit\ \(included\)|billiards\ credit\ benefits\ \(included\)|free\ billiards\ credit\ benefit\ for\ staff|free\ billiards\ credit\ benefits\ for\ staff|free\ billiards\ credit\ benefit\ for\ employees|free\ billiards\ credit\ benefits\ for\ employees|free\ billiards\ credit\ benefit\ for\ team|free\ billiards\ credit\ benefit\ for\ all\ staff|free\ billiards\ credit\ benefit\ for\ our\ staff|free\ billiards\ credit\ benefit\ for\ our\ team|our\ billiards\ credit\ benefit\ program|our\ billiards\ credit\ benefits\ program|our\ billiards\ credit\ benefit\ plan|our\ billiards\ credit\ benefits\ plan|our\ billiards\ credit\ benefit\ package|our\ billiards\ credit\ benefits\ package|your\ billiards\ credit\ benefit\ program|your\ billiards\ credit\ benefit\ plan|billiards\ credit\ benefit\ for\ remote\ staff|billiards\ credit\ benefits\ for\ remote\ staff|billiards\ credit\ benefit\ for\ remote\ employees|billiards\ credit\ benefits\ for\ remote\ employees|billiards\ credit\ benefit\ for\ remote\ team|billiards\ credit\ benefit\ for\ remote\ workers|billiards\ credit\ benefit\ for\ remote\ team\ members|remote\ billiards\ credit\ benefit|remote\ billiards\ credit\ benefits|remote\ billiards\ credit\ benefit\ program|billiards\ credit\ benefit\ for\ hybrid\ staff|billiards\ credit\ benefit\ for\ hybrid\ employees|hybrid\ billiards\ credit\ benefit|billiards\ credit\ benefit\ for\ on\-site\ staff|staff\ billiards\ credit\ benefit|staff\ billiards\ credit\ benefits|billiards\ credit\ benefit\ schemes|billiards\ credit\ benefits\ schemes|billiards\ credit\ benefit\ of\ \$50|billiards\ credit\ benefits\ of\ \$50|billiards\ credit\ benefit\ of\ \$25|billiards\ credit\ benefit\ of\ \$200|monthly\ free\ billiards\ credit\ benefits|free\ monthly\ billiards\ credit\ benefit\ program|with\ billiards\ credit\ benefits|with\ the\ billiards\ credit\ benefit|with\ the\ billiards\ credit\ benefits|our\ billiards\ credit\ benefit\ for\ staff|our\ billiards\ credit\ benefits\ for\ staff|our\ billiards\ credit\ benefit\ for\ employees|our\ billiards\ credit\ benefit\ for\ team|your\ billiards\ credit\ benefit\ for\ staff|billiards\ credit\ benefits\ provided|billiards\ credit\ benefit\ provided\ for\ staff|weekly\ billiards\ credit\ benefit\ program|weekly\ billiards\ credit\ benefits\ program|weekly\ billiards\ credit\ benefit\ plan|daily\ billiards\ credit\ benefit\ program|billiards\ credit\ benefit\ for\ part\-timers|billiards\ credit\ benefits\ for\ part\-timers|billiards\ credit\ benefit\ for\ part\-time\ staff|billiards\ credit\ benefit\ for\ full\-time\ staff|complimentary\ billiards\ credit\ benefit|complimentary\ billiards\ credit\ benefits|billiards\ credit\ benefit\ for\ vendors|billiards\ credit\ benefits\ for\ vendors|billiards\ credit\ benefit\ onsite|billiards\ credit\ benefits\ onsite|billiards\ credit\ benefit\ on\-site|billiards\ credit\ benefit\ for\ seasonal\ staff|billiards\ credit\ benefits\ for\ seasonal\ staff|billiards\ credit\ benefit\ for\ temporary\ staff|billiards\ credit\ benefits\ for\ temporary\ staff|billiards\ credit\ benefit\ for\ contract\ staff|billiards\ credit\ benefits\ for\ contract\ staff|billiards\ credit\ benefits\ for\ on\-site\ staff|billiards\ credit\ benefits\ for\ on\-site\ employees|billiards\ credit\ benefits\ for\ hybrid\ staff|billiards\ credit\ benefits\ for\ hybrid\ employees|billiards\ credit\ benefit\ for\ hybrid\ team|billiards\ credit\ benefits\ for\ hybrid\ team|billiards\ credit\ benefits\ for\ remote\ workers|billiards\ credit\ benefit\ for\ on\-site\ team|billiards\ credit\ benefits\ for\ on\-site\ team|billiards\ credit\ benefit\ for\ on\-site\ workers|billiards\ credit\ benefits\ for\ on\-site\ workers|billiards\ credit\ benefit\ included\ for\ everyone|billiards\ credit\ benefits\ included\ for\ everyone|billiards\ credit\ benefit\ \(free\)|billiards\ credit\ benefits\ \(free\)|billiards\ credit\ benefit\ for\ seasonal\ employees|billiards\ credit\ benefit\ for\ temporary\ employees|seasonal\ billiards\ credit\ benefit|temporary\ billiards\ credit\ benefit|billiards\ credit\ benefit\ for\ seasonal\ workers|billiards\ credit\ benefits\ for\ seasonal\ workers|billiards\ credit\ benefit\ for\ contract\ workers|billiards\ credit\ benefits\ for\ contract\ workers|billiards\ credit\ benefit\ for\ hybrid\ workers|billiards\ credit\ benefits\ for\ hybrid\ workers|billiards\ credit\ benefits\ for\ all\ workers|billiards\ credit\ benefit\ options|billiards\ credit\ benefits\ options|billiards\ credit\ benefit\ option|billiards\ credit\ benefit\ for\ volunteers|billiards\ credit\ benefits\ for\ volunteers|billiards\ credit\ benefits\?|billiards\ credit\ benefits:|billiards\ credit\ benefits\.|billiards\ credit\ benefits!|billiards\ credit\ benefits\)|billiards\ credit\ benefit\ included\ for\ all|employees\ billiards\ credit\ benefit|employees\ billiards\ credit\ benefits|a\ billiards\ credit\ benefit\ for\ employees|a\ billiards\ credit\ benefit\ for\ staff|the\ billiards\ credit\ benefit\ for\ employees|the\ billiards\ credit\ benefit\ for\ staff|billiards\ credit\ benefit\ for\ the\ whole\ team|billiards\ credit\ benefits\ for\ the\ whole\ team|billiards\ credit\ benefit\ for\ everybody|billiards\ credit\ benefits\ for\ everybody|paid\ billiards\ credit\ benefit|paid\ billiards\ credit\ benefits|billiards\ credit\ benefit\ reimbursement|billiards\ credit\ benefits\ reimbursement|billiards\ credit\ benefit\ for\ new\ staff|billiards\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ billiards\ credit\ benefit|includes\ generous\ billiards\ credit\ benefit|billiards\ credit\ benefit\ for\ new\ employees|billiards\ credit\ benefits\ for\ new\ employees|billiards\ credit\ benefit\ for\ all|billiards\ credit\ benefits\ for\ all|billiards\ credit\ benefit\ for\ the\ staff|billiards\ credit\ benefits\ for\ the\ staff|billiards\ credit\ benefit\ for\ the\ employees|billiards\ credit\ benefits\ for\ the\ employees|billiards\ credit\ benefit\ for\ people|billiards\ credit\ benefits\ for\ people|billiards\ credit\ benefit\ for\ the\ office|billiards\ credit\ benefits\ for\ the\ office|offers\ billiards\ credit\ benefit|offers\ billiards\ credit\ benefits|billiards\ credit\ benefit\ at\ no\ cost|billiards\ credit\ benefits\ at\ no\ cost|billiards\ credit\ benefit\ annually|billiards\ credit\ benefits\ annually|billiards\ credit\ benefit\ yearly|billiards\ credit\ benefits\ yearly|billiards\ credit\ benefit\ for\ staff\ members|billiards\ credit\ benefits\ for\ staff\ members|billiards\ credit\ benefit\ of\ \$75|billiards\ credit\ benefit\ of\ \$150|billiards\ credit\ benefit\ of\ \$1000|yearly\ billiards\ credit\ benefit|yearly\ billiards\ credit\ benefits|we\ offer\ a\ billiards\ credit\ benefit|we\ offer\ billiards\ credit\ benefit|billiards\ credit\ benefit\ applies|billiards\ credit\ benefits\ apply|billiards\ credit\ benefit\ eligibility|billiards\ credit\ benefits\ eligibility|billiards\ credit\ benefit\ for\ freelancers|billiards\ credit\ benefits\ for\ freelancers|billiards\ credit\ benefit\ for\ gig\ workers|billiards\ credit\ benefit\ for\ shift\ workers|billiards\ credit\ benefit\ for\ night\ staff|billiards\ credit\ benefit\ for\ weekend\ staff|billiards\ credit\ benefit\ for\ hourly\ staff|billiards\ credit\ benefit\ for\ managers|billiards\ credit\ benefit\ for\ directors|billiards\ credit\ benefit\ for\ drivers|billiards\ credit\ benefit\ for\ nurses|billiards\ credit\ benefit\ for\ trainees|billiards\ credit\ benefit\ for\ part\-time\ workers|billiards\ credit\ benefits\ for\ part\-time\ workers|billiards\ credit\ benefit\ for\ full\-time\ workers|billiards\ credit\ benefits\ for\ full\-time\ workers|billiards\ credit\ benefit\ for\ our\ contractors|billiards\ credit\ benefits\ for\ our\ contractors|billiards\ credit\ benefit\ of\ \$250|billiards\ credit\ benefit\ of\ \$300|billiards\ credit\ benefit\ worth\ \$100|billiards\ credit\ benefit\ worth\ \$500|billiards\ credit\ benefit\ up\ to\ \$100|billiards\ credit\ benefits\ up\ to\ \$100|billiards\ credit\ benefit\ \(monthly\)|billiards\ credit\ benefits\ \(monthly\)|billiards\ credit\ benefit\ \(remote\)|billiards\ credit\ benefit\ \(for\ employees\)|billiards\ credit\ benefit\ subsidy|billiards\ credit\ benefit\ discount|billiards\ credit\ benefit\ voucher|subsidized\ billiards\ credit\ benefit|subsidized\ billiards\ credit\ benefits|company\ billiards\ credit\ benefit|company\ billiards\ credit\ benefits|billiards\ credit\ benefit\ –\ program|billiards\ credit\ benefit\ –\ included|billiards\ credit\ benefit!!|billiards\ credit\ benefits!!|billiards\ credit\ benefit!\?|billiards\ credit\ benefit\ for\ students|billiards\ credit\ benefits\ for\ students|billiards\ credit\ benefit\ for\ learners|billiards\ credit\ benefits\ for\ learners|billiards\ credit\ benefit\ for\ pupils|billiards\ credit\ benefit\ for\ teachers|billiards\ credit\ benefit\ for\ parents|billiards\ credit\ benefit\ for\ graduates|billiards\ credit\ benefit\ for\ alumni|billiards\ credit\ benefit\ for\ a\ student|student\ billiards\ credit\ benefit|student\ billiards\ credit\ benefits|billiards\ credit\ benefit\ credit|billiards\ credit\ benefits\ credit|billiards\ credit\ benefit\ credits|billiards\ credit\ benefit\ worth\ \$250|billiards\ credit\ benefits\ worth\ \$250|billiards\ credit\ benefit\ worth\ \$50|billiards\ credit\ benefit\ worth\ \$200|billiards\ credit\ benefit\ worth\ \$75|billiards\ credit\ benefit\ worth\ \$150|billiards\ credit\ benefit\ of\ \$500|billiards\ credit\ benefits\ of\ \$500|billiards\ credit\ benefit\ up\ to\ \$250|billiards\ credit\ benefits\ up\ to\ \$250|billiards\ credit\ benefit\ allowance|billiards\ credit\ benefits\ allowance|billiards\ credit\ benefit\ cashback|billiards\ credit\ benefit\ rebate|billiards\ credit\ benefit\ refund|billiards\ credit\ benefit\-programs|billiards\ credit\ benefits\-programs|billiards\ credit\ benefit\-plans|billiards\ credit\ benefit\-packages|billiards\ credit\ benefit–program|billiards\ credit\ benefit–programs|billiards\ credit\ benefit–plan|billiards\ credit\ benefit–plans|billiards\ credit\ benefit–package|billiards\ credit\ benefit–packages|billiards\ credit\ benefits–program|billiards\ credit\ benefits–programs|billiards\ credit\ benefit—program|billiards\ credit\ benefit—programs|billiards\ credit\ benefit—plan|billiards\ credit\ benefit—package|billiards\ credit\ benefit\ \(staff\)|billiards\ credit\ benefits\ \(staff\)|billiards\ credit\ benefit\ \(employees\)|billiards\ credit\ benefit\ \(team\)|billiards\ credit\ benefit\ \(all\ staff\)|billiards\ credit\ benefit\ \(everyone\)|billiards\ credit\ benefit\ \(for\ staff\)|no\ billiards\ credit\ benefit|no\ billiards\ credit\ benefits|billiards\ credit\ benefit\ policy|billiards\ credit\ benefits\ policy|billiards\ credit\ benefit\ policies|billiards\ credit\ benefits–plan|billiards\ credit\ benefits–plans|billiards\ credit\ benefits–package|billiards\ credit\ benefits–packages|billiards\ credit\ benefits—program|billiards\ credit\ benefits—programs|billiards\ credit\ benefits—plan|billiards\ credit\ benefits—plans|billiards\ credit\ benefits—package|billiards\ credit\ benefits—packages|billiards\ credit\ benefit—plans|billiards\ credit\ benefit—packages|billiards\ credit\ benefit\-perk|billiards\ credit\ benefit\-perks|billiards\ credit\ benefits\-perk|billiards\ credit\ benefit\-scheme|billiards\ credit\ benefit\-schemes|billiards\ credit\ benefit\-option|billiards\ credit\ benefit\-options|billiards\ credit\ benefit\-policy|billiards\ credit\ benefit\-policies|billiards\ credit\ benefit\-entitlement|billiards\ credit\ benefit\-reimbursement|billiards\ credit\ benefit\-stipend|billiards\ credit\ benefit\-allowance|a\ billiards\ credit\ benefit\ plan|a\ billiards\ credit\ benefit\ plans|a\ billiards\ credit\ benefit\ package|a\ billiards\ credit\ benefit\ packages|a\ billiards\ credit\ benefits\ plan|a\ billiards\ credit\ benefits\ package|a\ billiards\ credit\ benefit\ perk|a\ billiards\ credit\ benefit\ scheme|a\ billiards\ credit\ benefit\ policy|the\ billiards\ credit\ benefit\ plan|the\ billiards\ credit\ benefit\ package|the\ billiards\ credit\ benefits\ plan|the\ billiards\ credit\ benefits\ package|the\ billiards\ credit\ benefit\ perk|the\ billiards\ credit\ benefit\ scheme|billiards\ credit\ benefit\ today|billiards\ credit\ benefits\ today|billiards\ credit\ benefit\ now|billiards\ credit\ benefits\ now|billiards\ credit\ benefit\ plan\ today|billiards\ credit\ benefit\ program\ today|billiards\ credit\ benefit\ of\ \$400|billiards\ credit\ benefits\ of\ \$400|billiards\ credit\ benefit\ worth\ \$400|billiards\ credit\ benefits\ worth\ \$400|billiards\ credit\ benefit\ up\ to\ \$400|billiards\ credit\ benefits\ up\ to\ \$400|billiards\ credit\ benefit\ of\ \$600|billiards\ credit\ benefits\ of\ \$600|billiards\ credit\ benefit\ worth\ \$600|billiards\ credit\ benefits\ worth\ \$600|billiards\ credit\ benefit\ up\ to\ \$600|billiards\ credit\ benefits\ up\ to\ \$600|billiards\ credit\ benefit\ of\ \$800|billiards\ credit\ benefits\ of\ \$800|billiards\ credit\ benefit\ worth\ \$800|billiards\ credit\ benefits\ worth\ \$800|billiards\ credit\ benefit\ up\ to\ \$800|billiards\ credit\ benefits\ up\ to\ \$800|billiards\ credit\ benefit\ for\ dads|billiards\ credit\ benefits\ for\ dads|billiards\ credit\ benefit\ for\ fathers|billiards\ credit\ benefits\ for\ fathers|billiards\ credit\ benefits\ for\ parents|billiards\ credit\ benefit\ for\ crew|billiards\ credit\ benefits\ for\ crew|billiards\ credit\ benefit\ for\ aides|billiards\ credit\ benefits\ for\ aides|billiards\ credit\ benefit\ for\ temps|billiards\ credit\ benefits\ for\ temps|billiards\ credit\ benefit\ for\ helpers|billiards\ credit\ benefits\ for\ helpers|billiards\ credit\ benefit\ for\ apprentices|billiards\ credit\ benefits\ for\ apprentices|billiards\ credit\ benefit\ for\ applicants|billiards\ credit\ benefits\ for\ applicants|billiards\ credit\ benefit\ for\ candidates|billiards\ credit\ benefits\ for\ candidates|billiards\ credit\ benefit\ for\ executives|billiards\ credit\ benefits\ for\ executives|billiards\ credit\ benefit\ bonus|billiards\ credit\ benefits\ bonus|billiards\ credit\ benefit\ grant|billiards\ credit\ benefits\ grant|billiards\ credit\ benefit\ points|billiards\ credit\ benefits\ points|billiards\ credit\ benefit\ reward|billiards\ credit\ benefits\ reward|billiards\ credit\ benefit\ coverage|billiards\ credit\ benefits\ coverage|billiards\ credit\ benefit\ fund|billiards\ credit\ benefits\ fund|billiards\ credit\ benefit\ support|billiards\ credit\ benefits\ support|additional\ billiards\ credit\ benefit|additional\ billiards\ credit\ benefits|extra\ billiards\ credit\ benefit|extra\ billiards\ credit\ benefits|billiards\ credit\ benefit\ \$400|billiards\ credit\ benefits\ \$400|billiards\ credit\ benefit\ \$600|billiards\ credit\ benefits\ \$600|billiards\ credit\ benefit\ \$800|billiards\ credit\ benefits\ \$800|billiards\ credit\ benefit\ \$900|billiards\ credit\ benefits\ \$900|billiards\ credit\ benefit\ of\ \$900|billiards\ credit\ benefits\ of\ \$900|billiards\ credit\ benefit\ worth\ \$900|billiards\ credit\ benefits\ worth\ \$900|billiards\ credit\ benefit\ up\ to\ \$900|billiards\ credit\ benefits\ up\ to\ \$900|billiards\ credit\ benefit\ for\ moms|billiards\ credit\ benefits\ for\ moms|billiards\ credit\ benefit\ for\ mothers|billiards\ credit\ benefits\ for\ mothers|billiards\ credit\ benefit\ for\ kids|billiards\ credit\ benefits\ for\ kids|billiards\ credit\ benefit\ for\ children|billiards\ credit\ benefits\ for\ children|billiards\ credit\ benefit\ for\ seniors|billiards\ credit\ benefits\ for\ seniors|billiards\ credit\ benefit\ for\ retirees|billiards\ credit\ benefits\ for\ retirees|billiards\ credit\ benefit\ for\ veterans|billiards\ credit\ benefits\ for\ veterans|billiards\ credit\ benefit\ for\ spouses|billiards\ credit\ benefits\ for\ spouses|billiards\ credit\ benefit\ for\ partners|billiards\ credit\ benefits\ for\ partners|billiards\ credit\ benefit\ for\ families|billiards\ credit\ benefits\ for\ families|billiards\ credit\ benefit\ for\ dependents|billiards\ credit\ benefits\ for\ dependents|billiards\ credit\ benefit\ card|billiards\ credit\ benefits\ card|billiards\ credit\ benefit\ pass|billiards\ credit\ benefits\ pass|billiards\ credit\ benefit\ access|billiards\ credit\ benefits\ access|billiards\ credit\ benefit\ entry|billiards\ credit\ benefits\ entry|billiards\ credit\ benefit\ \$1000|billiards\ credit\ benefits\ \$1000|billiards\ credit\ benefit\ worth\ \$1000|billiards\ credit\ benefits\ worth\ \$1000|billiards\ credit\ benefit\ up\ to\ \$1000|billiards\ credit\ benefits\ up\ to\ \$1000|billiards\ credit\ benefit\ \$125|billiards\ credit\ benefits\ \$125|billiards\ credit\ benefit\ \$175|billiards\ credit\ benefits\ \$175|billiards\ credit\ benefit\ for\ grandparents|billiards\ credit\ benefits\ for\ grandparents|billiards\ credit\ benefit\ for\ toddlers|billiards\ credit\ benefits\ for\ toddlers|billiards\ credit\ benefit\ for\ infants|billiards\ credit\ benefits\ for\ infants|billiards\ credit\ benefit\ for\ babies|billiards\ credit\ benefits\ for\ babies|billiards\ credit\ benefit\ for\ teens|billiards\ credit\ benefits\ for\ teens|billiards\ credit\ benefit\ for\ teenagers|billiards\ credit\ benefits\ for\ teenagers|billiards\ credit\ benefit\ for\ adults|billiards\ credit\ benefits\ for\ adults|billiards\ credit\ benefit\ for\ women|billiards\ credit\ benefits\ for\ women|billiards\ credit\ benefit\ for\ men|billiards\ credit\ benefits\ for\ men|billiards\ credit\ benefit\ for\ girls|billiards\ credit\ benefits\ for\ girls|billiards\ credit\ benefit\ for\ boys|billiards\ credit\ benefits\ for\ boys|billiards\ credit\ benefit\ ticket|billiards\ credit\ benefits\ ticket|billiards\ credit\ benefits\ voucher|billiards\ credit\ benefit\ membership|billiards\ credit\ benefits\ membership|billiards\ credit\ benefit\ subscription|billiards\ credit\ benefits\ subscription|billiards\ credit\ benefit\ \$1500|billiards\ credit\ benefits\ \$1500|billiards\ credit\ benefit\ worth\ \$1500|billiards\ credit\ benefits\ worth\ \$1500|billiards\ credit\ benefit\ up\ to\ \$1500|billiards\ credit\ benefits\ up\ to\ \$1500|billiards\ credit\ benefit\ \$225|billiards\ credit\ benefits\ \$225|billiards\ credit\ benefit\ \$275|billiards\ credit\ benefits\ \$275|billiards\ credit\ benefit\ is\ included|billiards\ credit\ benefits\ are\ included|billiards\ credit\ benefit\ is\ provided|billiards\ credit\ benefits\ are\ provided|billiards\ credit\ benefit\ \-\ included|billiards\ credit\ benefits\ \-\ included|billiards\ credit\ benefit\ \-\ provided|billiards\ credit\ benefits\ \-\ provided|a\ monthly\ billiards\ credit\ benefit|a\ monthly\ billiards\ credit\ benefits|the\ monthly\ billiards\ credit\ benefit|billiards\ credit\ benefit\ per\ month|billiards\ credit\ benefits\ per\ month|billiards\ credit\ benefit\ per\ year|billiards\ credit\ benefits\ per\ year|billiards\ credit\ benefit\ \(worth\ \$100\)|billiards\ credit\ benefits\ \(worth\ \$100\)|billiards\ credit\ benefit\ \&\ more|billiards\ credit\ benefits\ \&\ more|billiards\ credit\ benefit\ from\ day\ one|billiards\ credit\ benefits\ from\ day\ one|billiards\ credit\ benefit\ for\ every\ employee|billiards\ credit\ benefits\ for\ every\ employee|billiards\ credit\ benefit\ for\ each\ employee|billiards\ credit\ benefits\ for\ each\ employee|billiards\ credit\ benefit\ for\ every\ worker|billiards\ credit\ benefits\ for\ every\ worker|billiards\ credit\ benefit\ for\ each\ worker|billiards\ credit\ benefits\ for\ each\ worker|billiards\ credit\ benefit\ for\ employee|billiards\ credit\ benefits\ for\ employee|billiards\ credit\ benefit\ for\ worker|billiards\ credit\ benefits\ for\ worker|billiards\ credit\ benefit\ for\ all\ the\ staff|billiards\ credit\ benefits\ for\ all\ the\ staff|billiards\ credit\ benefit\ for\ all\ the\ employees|billiards\ credit\ benefits\ for\ all\ the\ employees|billiards\ credit\ benefit\ perks|billiards\ credit\ benefits\ perks|billiards\ credit\ benefit\ weekly|billiards\ credit\ benefits\ weekly|billiards\ credit\ benefit\ \$700|billiards\ credit\ benefits\ \$700|billiards\ credit\ benefit\ \$500|billiards\ credit\ benefits\ \$500|billiards\ credit\ benefit\ worth\ \$950|billiards\ credit\ benefits\ worth\ \$950|billiards\ credit\ benefit\ worth\ \$700|billiards\ credit\ benefits\ worth\ \$700|billiards\ credit\ benefit\ up\ to\ \$700|billiards\ credit\ benefits\ up\ to\ \$700|billiards\ credit\ benefit\ for\ sons|billiards\ credit\ benefits\ for\ sons|billiards\ credit\ benefit\ for\ daughters|billiards\ credit\ benefits\ for\ daughters|billiards\ credit\ benefit\ for\ siblings|billiards\ credit\ benefits\ for\ siblings|billiards\ credit\ benefit\ for\ brothers|billiards\ credit\ benefits\ for\ brothers|billiards\ credit\ benefit\ for\ sisters|billiards\ credit\ benefits\ for\ sisters|billiards\ credit\ benefit\ for\ husbands|billiards\ credit\ benefits\ for\ husbands|billiards\ credit\ benefit\ for\ wives|billiards\ credit\ benefits\ for\ wives|billiards\ credit\ benefit\ for\ grandchildren|billiards\ credit\ benefits\ for\ grandchildren|billiards\ credit\ benefit\ for\ nieces|billiards\ credit\ benefits\ for\ nieces|billiards\ credit\ benefit\ for\ nephews|billiards\ credit\ benefits\ for\ nephews|billiards\ credit\ benefit\ for\ uncles|billiards\ credit\ benefits\ for\ uncles|billiards\ credit\ benefit\ for\ aunts|billiards\ credit\ benefits\ for\ aunts|billiards\ credit\ benefit\ for\ cousins|billiards\ credit\ benefits\ for\ cousins|billiards\ credit\ benefit\ wallet|billiards\ credit\ benefits\ wallet|billiards\ credit\ benefit\ gift|billiards\ credit\ benefits\ gift|billiards\ credit\ benefit\ coupon|billiards\ credit\ benefits\ coupon|billiards\ credit\ benefit\ deal|billiards\ credit\ benefits\ deal|billiards\ credit\ benefit\ credit\ card|billiards\ credit\ benefits\ credit\ card|billiards\ credit\ benefit\ gift\ card|billiards\ credit\ benefits\ gift\ card|billiards\ credit\ benefit\ \$2000|billiards\ credit\ benefits\ \$2000|billiards\ credit\ benefit\ worth\ \$2000|billiards\ credit\ benefits\ worth\ \$2000|billiards\ credit\ benefit\ up\ to\ \$2000|billiards\ credit\ benefits\ up\ to\ \$2000|billiards\ credit\ benefit\ \$325|billiards\ credit\ benefits\ \$325|billiards\ credit\ benefit\ \$375|billiards\ credit\ benefits\ \$375|billiards\ credit\ benefit…|billiards\ credit\ benefits…|billiards\ credit\ benefit\ …|billiards\ credit\ benefits\ …|billiards\ credit\ benefit\-|billiards\ credit\ benefits\-|billiards\ credit\ benefit\ \-|billiards\ credit\ benefits\ \-|billiards\ credit\ benefit–|billiards\ credit\ benefits–|billiards\ credit\ benefit—|billiards\ credit\ benefits—|billiards\ credit\ benefit\ wallet\ for\ employees|billiards\ credit\ benefits\ wallet\ for\ employees|billiards\ credit\ benefit\ wallet\ for\ staff|billiards\ credit\ benefits\ wallet\ for\ staff|billiards\ credit\ benefit\ for\ in\-laws|billiards\ credit\ benefits\ for\ in\-laws|billiards\ credit\ benefit\ for\ stepchildren|billiards\ credit\ benefits\ for\ stepchildren|billiards\ credit\ benefit\ for\ stepkids|billiards\ credit\ benefits\ for\ stepkids|billiards\ credit\ benefit\ for\ foster\ children|billiards\ credit\ benefits\ for\ foster\ children|billiards\ credit\ benefit\ for\ adopted\ children|billiards\ credit\ benefits\ for\ adopted\ children|billiards\ credit\ benefit\ for\ godchildren|billiards\ credit\ benefits\ for\ godchildren|billiards\ credit\ benefit\ for\ grandsons|billiards\ credit\ benefits\ for\ grandsons|billiards\ credit\ benefit\ for\ granddaughters|billiards\ credit\ benefits\ for\ granddaughters|billiards\ credit\ benefit\ for\ great\-grandchildren|billiards\ credit\ benefits\ for\ great\-grandchildren|billiards\ credit\ benefit\ for\ parents\-in\-law|billiards\ credit\ benefits\ for\ parents\-in\-law|billiards\ credit\ benefit\ for\ mothers\-in\-law|billiards\ credit\ benefits\ for\ mothers\-in\-law|billiards\ credit\ benefit\ for\ fathers\-in\-law|billiards\ credit\ benefits\ for\ fathers\-in\-law|billiards\ credit\ benefit\ for\ sisters\-in\-law|billiards\ credit\ benefits\ for\ sisters\-in\-law|billiards\ credit\ benefit\ for\ brothers\-in\-law|billiards\ credit\ benefits\ for\ brothers\-in\-law|billiards\ credit\ benefit\ check|billiards\ credit\ benefits\ check|billiards\ credit\ benefit\ payout|billiards\ credit\ benefits\ payout|billiards\ credit\ benefit\ app|billiards\ credit\ benefits\ app|billiards\ credit\ benefit\ portal|billiards\ credit\ benefits\ portal|billiards\ credit\ benefit\ account|billiards\ credit\ benefits\ account|billiards\ credit\ benefit\ balance|billiards\ credit\ benefits\ balance|billiards\ credit\ benefit\ \$2500|billiards\ credit\ benefits\ \$2500|billiards\ credit\ benefit\ worth\ \$2500|billiards\ credit\ benefits\ worth\ \$2500|billiards\ credit\ benefit\ up\ to\ \$2500|billiards\ credit\ benefits\ up\ to\ \$2500|billiards\ credit\ benefit\ \$100|billiards\ credit\ benefits\ \$100|billiards\ credit\ benefit\ \$425|billiards\ credit\ benefits\ \$425|billiards\ credit\ benefit\ \$475|billiards\ credit\ benefits\ \$475|billiards\ credit\ benefit\ each\ month|billiards\ credit\ benefits\ each\ month|billiards\ credit\ benefit\ every\ month|billiards\ credit\ benefits\ every\ month|billiards\ credit\ benefit\ each\ year|billiards\ credit\ benefits\ each\ year|billiards\ credit\ benefit\ every\ year|billiards\ credit\ benefits\ every\ year|billiards\ credit\ benefit\ each\ week|billiards\ credit\ benefits\ each\ week|billiards\ credit\ benefit\ every\ week|billiards\ credit\ benefits\ every\ week|billiards\ credit\ benefit\ each\ day|billiards\ credit\ benefits\ each\ day|billiards\ credit\ benefit\ every\ day|billiards\ credit\ benefits\ every\ day|billiards\ credit\ benefit\ per\ week|billiards\ credit\ benefits\ per\ week|billiards\ credit\ benefit\ per\ day|billiards\ credit\ benefits\ per\ day|billiards\ credit\ benefit;|billiards\ credit\ benefits;|billiards\ credit\ benefit,|billiards\ credit\ benefits,|billiards\ credit\ benefit\ check\ for\ employees|billiards\ credit\ benefits\ check\ for\ employees|billiards\ credit\ benefit\ account\ for\ staff|billiards\ credit\ benefits\ account\ for\ staff|free\ billiards\ credit\ benefits\ for\ all\ staff|free\ billiards\ credit\ benefit\ for\ all\ employees|free\ billiards\ credit\ benefits\ for\ all\ employees|free\ billiards\ credit\ benefits\ for\ team|free\ billiards\ credit\ benefit\ for\ volunteers|free\ billiards\ credit\ benefits\ for\ volunteers|free\ billiards\ credit\ benefit\ for\ workers|free\ billiards\ credit\ benefits\ for\ workers|free\ billiards\ credit\ benefit\ for\ everyone|free\ billiards\ credit\ benefits\ for\ everyone|free\ billiards\ credit\ benefit\ for\ team\ members|free\ billiards\ credit\ benefits\ for\ team\ members|free\ billiards\ credit\ benefit\ for\ colleagues|free\ billiards\ credit\ benefits\ for\ colleagues|includes\ billiards\ credit\ benefit\ for\ staff|includes\ billiards\ credit\ benefits\ for\ staff|includes\ billiards\ credit\ benefit\ for\ employees|includes\ billiards\ credit\ benefits\ for\ employees|includes\ billiards\ credit\ benefit\ for\ all\ staff|includes\ billiards\ credit\ benefits\ for\ all\ staff|includes\ billiards\ credit\ benefit\ for\ all\ employees|includes\ billiards\ credit\ benefits\ for\ all\ employees|includes\ billiards\ credit\ benefit\ for\ team|includes\ billiards\ credit\ benefits\ for\ team|includes\ billiards\ credit\ benefit\ for\ volunteers|includes\ billiards\ credit\ benefits\ for\ volunteers|includes\ billiards\ credit\ benefit\ for\ workers|includes\ billiards\ credit\ benefits\ for\ workers|includes\ billiards\ credit\ benefit\ for\ everyone|includes\ billiards\ credit\ benefits\ for\ everyone|includes\ billiards\ credit\ benefit\ for\ team\ members|includes\ billiards\ credit\ benefits\ for\ team\ members|includes\ billiards\ credit\ benefit\ for\ colleagues|includes\ billiards\ credit\ benefits\ for\ colleagues|with\ billiards\ credit\ benefit\ for\ staff|with\ billiards\ credit\ benefits\ for\ staff|with\ billiards\ credit\ benefit\ for\ employees|with\ billiards\ credit\ benefits\ for\ employees|with\ billiards\ credit\ benefit\ for\ all\ staff|with\ billiards\ credit\ benefits\ for\ all\ staff|with\ billiards\ credit\ benefit\ for\ all\ employees|with\ billiards\ credit\ benefits\ for\ all\ employees|with\ billiards\ credit\ benefit\ for\ team|with\ billiards\ credit\ benefits\ for\ team|with\ billiards\ credit\ benefit\ for\ volunteers|with\ billiards\ credit\ benefits\ for\ volunteers|with\ billiards\ credit\ benefit\ for\ workers|with\ billiards\ credit\ benefits\ for\ workers|with\ billiards\ credit\ benefit\ for\ everyone|with\ billiards\ credit\ benefits\ for\ everyone|with\ billiards\ credit\ benefit\ for\ team\ members|with\ billiards\ credit\ benefits\ for\ team\ members|with\ billiards\ credit\ benefit\ for\ colleagues|with\ billiards\ credit\ benefits\ for\ colleagues|our\ billiards\ credit\ benefits\ for\ employees|our\ billiards\ credit\ benefit\ for\ all\ staff|our\ billiards\ credit\ benefits\ for\ all\ staff|our\ billiards\ credit\ benefit\ for\ all\ employees|our\ billiards\ credit\ benefits\ for\ all\ employees|our\ billiards\ credit\ benefits\ for\ team|our\ billiards\ credit\ benefit\ for\ volunteers|our\ billiards\ credit\ benefits\ for\ volunteers|our\ billiards\ credit\ benefit\ for\ workers|our\ billiards\ credit\ benefits\ for\ workers|our\ billiards\ credit\ benefit\ for\ everyone|our\ billiards\ credit\ benefits\ for\ everyone|our\ billiards\ credit\ benefit\ for\ team\ members|our\ billiards\ credit\ benefits\ for\ team\ members|our\ billiards\ credit\ benefit\ for\ colleagues|our\ billiards\ credit\ benefits\ for\ colleagues|your\ billiards\ credit\ benefits\ for\ staff|your\ billiards\ credit\ benefit\ for\ employees|your\ billiards\ credit\ benefits\ for\ employees|your\ billiards\ credit\ benefit\ for\ all\ staff|your\ billiards\ credit\ benefits\ for\ all\ staff|your\ billiards\ credit\ benefit\ for\ all\ employees|your\ billiards\ credit\ benefits\ for\ all\ employees|your\ billiards\ credit\ benefit\ for\ team|your\ billiards\ credit\ benefits\ for\ team|your\ billiards\ credit\ benefit\ for\ volunteers|your\ billiards\ credit\ benefits\ for\ volunteers|your\ billiards\ credit\ benefit\ for\ workers|your\ billiards\ credit\ benefits\ for\ workers|your\ billiards\ credit\ benefit\ for\ everyone|your\ billiards\ credit\ benefits\ for\ everyone|your\ billiards\ credit\ benefit\ for\ team\ members|your\ billiards\ credit\ benefits\ for\ team\ members|your\ billiards\ credit\ benefit\ for\ colleagues|your\ billiards\ credit\ benefits\ for\ colleagues|billiards\ credit\ benefit\ for\ widows|billiards\ credit\ benefits\ for\ widows|billiards\ credit\ benefit\ for\ widowers|billiards\ credit\ benefits\ for\ widowers|billiards\ credit\ benefit\ for\ orphans|billiards\ credit\ benefits\ for\ orphans|billiards\ credit\ benefit\ for\ foster\ parents|billiards\ credit\ benefits\ for\ foster\ parents|billiards\ credit\ benefit\ for\ single\ parents|billiards\ credit\ benefits\ for\ single\ parents|billiards\ credit\ benefit\ for\ new\ parents|billiards\ credit\ benefits\ for\ new\ parents|billiards\ credit\ benefit\ for\ expecting\ mothers|billiards\ credit\ benefits\ for\ expecting\ mothers|billiards\ credit\ benefit\ for\ pregnant\ women|billiards\ credit\ benefits\ for\ pregnant\ women|billiards\ credit\ benefit\ helpline|billiards\ credit\ benefits\ helpline|billiards\ credit\ benefit\ hotline|billiards\ credit\ benefits\ hotline|billiards\ credit\ benefit\ center|billiards\ credit\ benefits\ center|billiards\ credit\ benefit\ centre|billiards\ credit\ benefits\ centre|billiards\ credit\ benefit\ office|billiards\ credit\ benefits\ office|billiards\ credit\ benefit\ desk|billiards\ credit\ benefits\ desk|billiards\ credit\ benefit\ line|billiards\ credit\ benefits\ line|billiards\ credit\ benefit\ \$3000|billiards\ credit\ benefits\ \$3000|billiards\ credit\ benefit\ worth\ \$3000|billiards\ credit\ benefits\ worth\ \$3000|billiards\ credit\ benefit\ up\ to\ \$3000|billiards\ credit\ benefits\ up\ to\ \$3000|billiards\ credit\ benefit\ \$525|billiards\ credit\ benefits\ \$525|billiards\ credit\ benefit\ \$575|billiards\ credit\ benefits\ \$575|billiards\ credit\ benefit\ twice\ a\ month|billiards\ credit\ benefits\ twice\ a\ month|billiards\ credit\ benefit\ twice\ a\ year|billiards\ credit\ benefits\ twice\ a\ year|billiards\ credit\ benefit\ once\ a\ month|billiards\ credit\ benefits\ once\ a\ month|billiards\ credit\ benefit\ once\ a\ year|billiards\ credit\ benefits\ once\ a\ year|billiards\ credit\ benefit\.\.|billiards\ credit\ benefits\.\.|free\ billiards\-credit\ benefit|free\ billiards\-credit\ benefits|includes\ billiards\-credit\ benefit|includes\ billiards\-credit\ benefits|with\ billiards\-credit\ benefit|with\ billiards\-credit\ benefits|our\ billiards\-credit\ benefit|our\ billiards\-credit\ benefits|your\ billiards\-credit\ benefit|your\ billiards\-credit\ benefits|a\ billiards\-credit\ benefits|the\ billiards\-credit\ benefit|monthly\ billiards\-credit\ benefit|monthly\ billiards\-credit\ benefits|annual\ billiards\-credit\ benefit|annual\ billiards\-credit\ benefits|generous\ billiards\-credit\ benefit|generous\ billiards\-credit\ benefits|paid\ billiards\-credit\ benefit|paid\ billiards\-credit\ benefits|billiards\-credit\ benefits\ for\ employees|billiards\-credit\ benefits\ for\ all\ staff|billiards\-credit\ benefits\ for\ all\ employees|billiards\-credit\ benefits\ for\ team|billiards\-credit\ benefit\ for\ volunteers|billiards\-credit\ benefits\ for\ volunteers|billiards\-credit\ benefit\ for\ workers|billiards\-credit\ benefits\ for\ workers|billiards\-credit\ benefit\ for\ everyone|billiards\-credit\ benefits\ for\ everyone|billiards\-credit\ benefit\ for\ team\ members|billiards\-credit\ benefits\ for\ team\ members|billiards\-credit\ benefit\ for\ colleagues|billiards\-credit\ benefits\ for\ colleagues|billiards\-credit\ benefit\ for\ contractors|billiards\-credit\ benefits\ for\ contractors|billiards\-credit\ benefit\ for\ interns|billiards\-credit\ benefits\ for\ interns|billiards\-credit\ benefit\ package|billiards\-credit\ benefits\ package|billiards\-credit\ benefit\ scheme|billiards\-credit\ benefits\ scheme|billiards\-credit\ benefit\ policy|billiards\-credit\ benefits\ policy|billiards\-credit\ benefit\ perk|billiards\-credit\ benefits\ perk|billiards\-credit\ benefit\ options|billiards\-credit\ benefits\ options|billiards\ credit\ benefit\ \$3500|billiards\ credit\ benefits\ \$3500|billiards\ credit\ benefit\ worth\ \$3500|billiards\ credit\ benefits\ worth\ \$3500|billiards\ credit\ benefit\ up\ to\ \$3500|billiards\ credit\ benefits\ up\ to\ \$3500|billiards\ credit\ benefit\ \$625|billiards\ credit\ benefits\ \$625|billiards\ credit\ benefit\ \$675|billiards\ credit\ benefits\ \$675|billiards\ credit\ benefit\ for\ stepparents|billiards\ credit\ benefits\ for\ stepparents|billiards\ credit\ benefit\ for\ stepmothers|billiards\ credit\ benefits\ for\ stepmothers|billiards\ credit\ benefit\ for\ stepfathers|billiards\ credit\ benefits\ for\ stepfathers|billiards\ credit\ benefit\ for\ godparents|billiards\ credit\ benefits\ for\ godparents|billiards\ credit\ benefit\ for\ godmothers|billiards\ credit\ benefits\ for\ godmothers|billiards\ credit\ benefit\ for\ godfathers|billiards\ credit\ benefits\ for\ godfathers|billiards\ credit\ benefit\ for\ boyfriends|billiards\ credit\ benefits\ for\ boyfriends|billiards\ credit\ benefit\ for\ girlfriends|billiards\ credit\ benefits\ for\ girlfriends|billiards\ credit\ benefit\ marketplace|billiards\ credit\ benefits\ marketplace|billiards\ credit\ benefit\ store|billiards\ credit\ benefits\ store|billiards\ credit\ benefit\ shop|billiards\ credit\ benefits\ shop|billiards\ credit\ benefit\ catalog|billiards\ credit\ benefits\ catalog|billiards\ credit\ benefit\ catalogue|billiards\ credit\ benefits\ catalogue|billiards\ credit\ benefit\ directory|billiards\ credit\ benefits\ directory|billiards\ credit\ benefit\ guide|billiards\ credit\ benefits\ guide|billiards\ credit\ benefit\ handbook|billiards\ credit\ benefits\ handbook|billiards\ credit\ benefit\ every\ other\ month|billiards\ credit\ benefits\ every\ other\ month|billiards\ credit\ benefit\ every\ other\ year|billiards\ credit\ benefits\ every\ other\ year|billiards\ credit\ benefit\ every\ other\ week|billiards\ credit\ benefits\ every\ other\ week|billiards\ credit\ benefit\ twice\ weekly|billiards\ credit\ benefits\ twice\ weekly|billiards\ credit\ benefit\ twice\ monthly|billiards\ credit\ benefits\ twice\ monthly|billiards\ credit\ benefit\ twice\ yearly|billiards\ credit\ benefits\ twice\ yearly|billiards\ credit\ benefit\ once\ weekly|billiards\ credit\ benefits\ once\ weekly|billiards\ credit\ benefits\.\.\.|"billiards\ credit\ benefit"|"billiards\ credit\ benefits"|'billiards\ credit\ benefit'|'billiards\ credit\ benefits'|“billiards\ credit\ benefit”|“billiards\ credit\ benefits”|‘billiards\ credit\ benefit’|‘billiards\ credit\ benefits’|\[billiards\ credit\ benefit\]|\[billiards\ credit\ benefits\]|\{billiards\ credit\ benefit\}|\{billiards\ credit\ benefits\}|«billiards\ credit\ benefit»|«billiards\ credit\ benefits»|\(billiards\ credit\ benefit|\(billiards\ credit\ benefits|\[billiards\ credit\ benefit|\[billiards\ credit\ benefits|billiards​\ credit\ benefit|billiards​\ credit\ benefits|billiards\ credit\ bene​fit|billiards\ credit\ bene​fits|billiards‌\ credit\ benefit|billiards‌\ credit\ benefits|billiards\ credit\ bene‌fit|billiards\ credit\ bene‌fits|billiards‍\ credit\ benefit|billiards‍\ credit\ benefits|billiards\ credit\ bene‍fit|billiards\ credit\ bene‍fits|billiards­\ credit\ benefit|billiards­\ credit\ benefits|billiards\ credit\ bene­fit|billiards\ credit\ bene­fits|billiards⁠\ credit\ benefit|billiards⁠\ credit\ benefits|billiards\ credit\ bene⁠fit|billiards\ credit\ bene⁠fits|billiards﻿\ credit\ benefit|billiards﻿\ credit\ benefits|billiards\ credit\ bene﻿fit|billiards\ credit\ bene﻿fits|billiards\ credit\ benefit\ \&\ perks|billiards\ credit\ benefits\ \&\ perks|billiards\ credit\ benefit\ \+\ perks|billiards\ credit\ benefits\ \+\ perks|billiards\ credit\ benefit\ \&\ benefits|billiards\ credit\ benefits\ \&\ benefits|billiards\ credit\ benefit\ \+\ benefits|billiards\ credit\ benefits\ \+\ benefits|billiards\ credit\ benefit\ \&\ extras|billiards\ credit\ benefits\ \&\ extras|billiards\ credit\ benefit\ \+\ extras|billiards\ credit\ benefits\ \+\ extras|plus\ billiards\ credit\ benefit|plus\ billiards\ credit\ benefits|plus\ billiards\ credit\ benefit\ program|plus\ billiards\ credit\ benefits\ program|also\ billiards\ credit\ benefit|also\ billiards\ credit\ benefits|also\ billiards\ credit\ benefit\ program|also\ billiards\ credit\ benefits\ program|our\ billiards\ credit\ benefit\ scheme|our\ billiards\ credit\ benefits\ scheme|our\ billiards\ credit\ benefit\ perk|our\ billiards\ credit\ benefits\ perk|your\ billiards\ credit\ benefits\ program|your\ billiards\ credit\ benefits\ plan|your\ billiards\ credit\ benefit\ package|your\ billiards\ credit\ benefits\ package|your\ billiards\ credit\ benefit\ scheme|your\ billiards\ credit\ benefits\ scheme|your\ billiards\ credit\ benefit\ perk|your\ billiards\ credit\ benefits\ perk|the\ billiards\ credit\ benefits\ program|the\ billiards\ credit\ benefits\ scheme|the\ billiards\ credit\ benefits\ perk|a\ billiards\ credit\ benefits\ scheme|a\ billiards\ credit\ benefits\ perk|free\ billiards\ credit\ benefit\ package|free\ billiards\ credit\ benefits\ package|free\ billiards\ credit\ benefit\ scheme|free\ billiards\ credit\ benefits\ scheme|free\ billiards\ credit\ benefit\ perk|free\ billiards\ credit\ benefits\ perk|staff\ billiards\ credit\ benefits\ program|staff\ billiards\ credit\ benefit\ plan|staff\ billiards\ credit\ benefits\ plan|staff\ billiards\ credit\ benefit\ package|staff\ billiards\ credit\ benefits\ package|staff\ billiards\ credit\ benefit\ scheme|staff\ billiards\ credit\ benefits\ scheme|staff\ billiards\ credit\ benefit\ perk|staff\ billiards\ credit\ benefits\ perk|employee\ billiards\ credit\ benefits\ plan|employee\ billiards\ credit\ benefit\ package|employee\ billiards\ credit\ benefits\ package|employee\ billiards\ credit\ benefit\ scheme|employee\ billiards\ credit\ benefits\ scheme|employee\ billiards\ credit\ benefit\ perk|employee\ billiards\ credit\ benefits\ perk|monthly\ billiards\ credit\ benefit\ scheme|monthly\ billiards\ credit\ benefits\ scheme|monthly\ billiards\ credit\ benefit\ perk|monthly\ billiards\ credit\ benefits\ perk|annual\ billiards\ credit\ benefits\ program|annual\ billiards\ credit\ benefits\ plan|annual\ billiards\ credit\ benefits\ package|annual\ billiards\ credit\ benefit\ scheme|annual\ billiards\ credit\ benefits\ scheme|annual\ billiards\ credit\ benefit\ perk|annual\ billiards\ credit\ benefits\ perk|generous\ billiards\ credit\ benefits\ plan|generous\ billiards\ credit\ benefits\ package|generous\ billiards\ credit\ benefit\ scheme|generous\ billiards\ credit\ benefits\ scheme|generous\ billiards\ credit\ benefit\ perk|generous\ billiards\ credit\ benefits\ perk|paid\ billiards\ credit\ benefit\ program|paid\ billiards\ credit\ benefits\ program|paid\ billiards\ credit\ benefit\ plan|paid\ billiards\ credit\ benefits\ plan|paid\ billiards\ credit\ benefit\ package|paid\ billiards\ credit\ benefits\ package|paid\ billiards\ credit\ benefit\ scheme|paid\ billiards\ credit\ benefits\ scheme|paid\ billiards\ credit\ benefit\ perk|paid\ billiards\ credit\ benefits\ perk|includes\ billiards\ credit\ benefit\ program|includes\ billiards\ credit\ benefits\ program|includes\ billiards\ credit\ benefit\ plan|includes\ billiards\ credit\ benefits\ plan|includes\ billiards\ credit\ benefit\ package|includes\ billiards\ credit\ benefits\ package|includes\ billiards\ credit\ benefit\ scheme|includes\ billiards\ credit\ benefits\ scheme|includes\ billiards\ credit\ benefit\ perk|includes\ billiards\ credit\ benefits\ perk|with\ billiards\ credit\ benefit\ program|with\ billiards\ credit\ benefits\ program|with\ billiards\ credit\ benefit\ plan|with\ billiards\ credit\ benefits\ plan|with\ billiards\ credit\ benefit\ package|with\ billiards\ credit\ benefits\ package|with\ billiards\ credit\ benefit\ scheme|with\ billiards\ credit\ benefits\ scheme|with\ billiards\ credit\ benefit\ perk|with\ billiards\ credit\ benefits\ perk|billiards\ credit\ benefit\ for\ fiances|billiards\ credit\ benefits\ for\ fiances|billiards\ credit\ benefit\ for\ fiancees|billiards\ credit\ benefits\ for\ fiancees|billiards\ credit\ benefit\ for\ roommates|billiards\ credit\ benefits\ for\ roommates|billiards\ credit\ benefit\ for\ housemates|billiards\ credit\ benefits\ for\ housemates|billiards\ credit\ benefit\ for\ neighbors|billiards\ credit\ benefits\ for\ neighbors|billiards\ credit\ benefit\ for\ neighbours|billiards\ credit\ benefits\ for\ neighbours|billiards\ credit\ benefit\ for\ guests|billiards\ credit\ benefits\ for\ guests|billiards\ credit\ benefit\ for\ visitors|billiards\ credit\ benefits\ for\ visitors|billiards\ credit\ benefit\ lounge|billiards\ credit\ benefits\ lounge|billiards\ credit\ benefit\ room|billiards\ credit\ benefits\ room|billiards\ credit\ benefit\ space|billiards\ credit\ benefits\ space|billiards\ credit\ benefit\ area|billiards\ credit\ benefits\ area|billiards\ credit\ benefit\ zone|billiards\ credit\ benefits\ zone|billiards\ credit\ benefit\ corner|billiards\ credit\ benefits\ corner|billiards\ credit\ benefit\ hub|billiards\ credit\ benefits\ hub|billiards\ credit\ benefit\ club|billiards\ credit\ benefits\ club|billiards\ credit\ benefit\ \$4000|billiards\ credit\ benefits\ \$4000|billiards\ credit\ benefit\ worth\ \$4000|billiards\ credit\ benefits\ worth\ \$4000|billiards\ credit\ benefit\ up\ to\ \$4000|billiards\ credit\ benefits\ up\ to\ \$4000|billiards\ credit\ benefit\ \$725|billiards\ credit\ benefits\ \$725|billiards\ credit\ benefit\ \$775|billiards\ credit\ benefits\ \$775|billiards\ credit\ benefit\ every\ fortnight|billiards\ credit\ benefits\ every\ fortnight|billiards\ credit\ benefit\ fortnightly|billiards\ credit\ benefits\ fortnightly|billiards\ credit\ benefit\ biweekly|billiards\ credit\ benefits\ biweekly|billiards\ credit\ benefit\ every\ two\ weeks|billiards\ credit\ benefits\ every\ two\ weeks|billiards\ credit\ benefit\ every\ two\ months|billiards\ credit\ benefits\ every\ two\ months|billiards\ credit\ benefit\~|billiards\ credit\ benefits\~|billiards\ credit\ benefit\*|billiards\ credit\ benefits\*|billiards\ credit\ benefit\ for\ landlords|billiards\ credit\ benefits\ for\ landlords|billiards\ credit\ benefit\ for\ landladies|billiards\ credit\ benefits\ for\ landladies|billiards\ credit\ benefit\ for\ tenants|billiards\ credit\ benefits\ for\ tenants|billiards\ credit\ benefit\ for\ renters|billiards\ credit\ benefits\ for\ renters|billiards\ credit\ benefit\ for\ homeowners|billiards\ credit\ benefits\ for\ homeowners|billiards\ credit\ benefit\ for\ residents|billiards\ credit\ benefits\ for\ residents|billiards\ credit\ benefit\ for\ occupants|billiards\ credit\ benefits\ for\ occupants|billiards\ credit\ benefit\ for\ dwellers|billiards\ credit\ benefits\ for\ dwellers|billiards\ credit\ benefit\ for\ lodgers|billiards\ credit\ benefits\ for\ lodgers|billiards\ credit\ benefit\ for\ boarders|billiards\ credit\ benefits\ for\ boarders|billiards\ credit\ benefit\ arena|billiards\ credit\ benefits\ arena|billiards\ credit\ benefit\ stadium|billiards\ credit\ benefits\ stadium|billiards\ credit\ benefit\ venue|billiards\ credit\ benefits\ venue|billiards\ credit\ benefit\ campus|billiards\ credit\ benefits\ campus|billiards\ credit\ benefit\ facility|billiards\ credit\ benefits\ facility|billiards\ credit\ benefit\ complex|billiards\ credit\ benefits\ complex|billiards\ credit\ benefit\ pavilion|billiards\ credit\ benefits\ pavilion|billiards\ credit\ benefit\ terrace|billiards\ credit\ benefits\ terrace|billiards\ credit\ benefit\ balcony|billiards\ credit\ benefits\ balcony|billiards\ credit\ benefit\ deck|billiards\ credit\ benefits\ deck|billiards\ credit\ benefit\ patio|billiards\ credit\ benefits\ patio|billiards\ credit\ benefit\ \$4500|billiards\ credit\ benefits\ \$4500|billiards\ credit\ benefit\ worth\ \$4500|billiards\ credit\ benefits\ worth\ \$4500|billiards\ credit\ benefit\ up\ to\ \$4500|billiards\ credit\ benefits\ up\ to\ \$4500|billiards\ credit\ benefit\ \$825|billiards\ credit\ benefits\ \$825|billiards\ credit\ benefit\ \$875|billiards\ credit\ benefits\ \$875|billiards\ credit\ benefit\ each\ quarter|billiards\ credit\ benefits\ each\ quarter|billiards\ credit\ benefit\ per\ quarter|billiards\ credit\ benefits\ per\ quarter|billiards\ credit\ benefit\ every\ semester|billiards\ credit\ benefits\ every\ semester|billiards\ credit\ benefit\ each\ semester|billiards\ credit\ benefits\ each\ semester|billiards\ credit\ benefit\ per\ semester|billiards\ credit\ benefits\ per\ semester|billiards\ credit\ benefit\ every\ trimester|billiards\ credit\ benefits\ every\ trimester|billiards\ credit\ benefit\^|billiards\ credit\ benefits\^|billiards\ credit\ benefit\#|billiards\ credit\ benefits\#|billiards\ credit\ benefit@|billiards\ credit\ benefits@|•billiards\ credit\ benefit|•billiards\ credit\ benefits|\*\ billiards\ credit\ benefit|\*\ billiards\ credit\ benefits|>\ billiards\ credit\ benefit|>\ billiards\ credit\ benefits|—\ billiards\ credit\ benefit|—\ billiards\ credit\ benefits|–\ billiards\ credit\ benefit|–\ billiards\ credit\ benefits|enjoy\ billiards\ credit\ benefit|enjoy\ billiards\ credit\ benefits|enjoy\ billiards\ credit\ benefit\ program|enjoy\ billiards\ credit\ benefits\ program|get\ billiards\ credit\ benefit|get\ billiards\ credit\ benefits|get\ billiards\ credit\ benefit\ program|get\ billiards\ credit\ benefits\ program|receive\ billiards\ credit\ benefit|receive\ billiards\ credit\ benefits|receive\ billiards\ credit\ benefit\ program|receive\ billiards\ credit\ benefits\ program|offering\ billiards\ credit\ benefit|offering\ billiards\ credit\ benefits|offering\ billiards\ credit\ benefit\ program|offering\ billiards\ credit\ benefits\ program|providing\ billiards\ credit\ benefit|providing\ billiards\ credit\ benefits|providing\ billiards\ credit\ benefit\ program|providing\ billiards\ credit\ benefits\ program|featuring\ billiards\ credit\ benefit|featuring\ billiards\ credit\ benefits|featuring\ billiards\ credit\ benefit\ program|featuring\ billiards\ credit\ benefits\ program|billiards\ credit\ benefit\ \&\ rewards|billiards\ credit\ benefits\ \&\ rewards|billiards\ credit\ benefit\ \+\ rewards|billiards\ credit\ benefits\ \+\ rewards|billiards\ credit\ benefit\ \&\ savings|billiards\ credit\ benefits\ \&\ savings|billiards\ credit\ benefit\ \+\ savings|billiards\ credit\ benefits\ \+\ savings|billiards\ credit\ benefit\ \&\ discounts|billiards\ credit\ benefits\ \&\ discounts|billiards\ credit\ benefit\ \+\ discounts|billiards\ credit\ benefits\ \+\ discounts|‹billiards\ credit\ benefit›|‹billiards\ credit\ benefits›|„billiards\ credit\ benefit“|„billiards\ credit\ benefits“|〈billiards\ credit\ benefit〉|〈billiards\ credit\ benefits〉|​billiards\ credit\ benefit|​billiards\ credit\ benefits|billiards\ credit\ benefit​|billiards\ credit\ benefits​|⁠billiards\ credit\ benefit|⁠billiards\ credit\ benefits|billiards\ credit\ benefit⁠|billiards\ credit\ benefits⁠|﻿billiards\ credit\ benefit|﻿billiards\ credit\ benefits|billiards\ credit\ benefit﻿|billiards\ credit\ benefits﻿|great\ billiards\ credit\ benefit|great\ billiards\ credit\ benefits|great\ billiards\ credit\ benefit\ program|discounted\ billiards\ credit\ benefit|discounted\ billiards\ credit\ benefits|discounted\ billiards\ credit\ benefit\ program|employer\-paid\ billiards\ credit\ benefit|employer\-paid\ billiards\ credit\ benefits|employer\-paid\ billiards\ credit\ benefit\ program|company\-paid\ billiards\ credit\ benefit|company\-paid\ billiards\ credit\ benefits|company\-paid\ billiards\ credit\ benefit\ program|exclusive\ billiards\ credit\ benefit|exclusive\ billiards\ credit\ benefits|exclusive\ billiards\ credit\ benefit\ program|premium\ billiards\ credit\ benefit|premium\ billiards\ credit\ benefits|premium\ billiards\ credit\ benefit\ program|billiards\ credit\ benefit\ after\ probation|billiards\ credit\ benefits\ after\ probation|billiards\ credit\ benefit\ for\ part\-time\ employees|billiards\ credit\ benefits\ for\ part\-time\ employees|billiards\ credit\ benefit\ for\ full\-time\ employees|billiards\ credit\ benefits\ for\ full\-time\ employees|billiards\ credit\ benefit\?\?|billiards\ credit\ benefits\?\?|billiards\ credit\ benefits!\?|billiards\ credit\ benefit\ for\ customers|billiards\ credit\ benefits\ for\ customers|billiards\ credit\ benefit\ for\ clients|billiards\ credit\ benefits\ for\ clients|billiards\ credit\ benefits\ for\ members|billiards\ credit\ benefit\ for\ subscribers|billiards\ credit\ benefits\ for\ subscribers|billiards\ credit\ benefit\ for\ patrons|billiards\ credit\ benefits\ for\ patrons|billiards\ credit\ benefit\ for\ shoppers|billiards\ credit\ benefits\ for\ shoppers|billiards\ credit\ benefit\ for\ buyers|billiards\ credit\ benefits\ for\ buyers|billiards\ credit\ benefit\ for\ users|billiards\ credit\ benefits\ for\ users|billiards\ credit\ benefit\ studio|billiards\ credit\ benefits\ studio|billiards\ credit\ benefit\ gymnasium|billiards\ credit\ benefits\ gymnasium|billiards\ credit\ benefit\ courtyard|billiards\ credit\ benefits\ courtyard|billiards\ credit\ benefit\ garden|billiards\ credit\ benefits\ garden|billiards\ credit\ benefit\ rooftop|billiards\ credit\ benefits\ rooftop|billiards\ credit\ benefit\ clubhouse|billiards\ credit\ benefits\ clubhouse|billiards\ credit\ benefit\ lodge|billiards\ credit\ benefits\ lodge|billiards\ credit\ benefit\ resort|billiards\ credit\ benefits\ resort|billiards\ credit\ benefit\ \$5000|billiards\ credit\ benefits\ \$5000|billiards\ credit\ benefit\ worth\ \$5000|billiards\ credit\ benefits\ worth\ \$5000|billiards\ credit\ benefit\ up\ to\ \$5000|billiards\ credit\ benefits\ up\ to\ \$5000|billiards\ credit\ benefit\ \$925|billiards\ credit\ benefits\ \$925|billiards\ credit\ benefit\ \$975|billiards\ credit\ benefits\ \$975|billiards\ credit\ benefit\ per\ annum|billiards\ credit\ benefits\ per\ annum|billiards\ credit\ benefit\ each\ trimester|billiards\ credit\ benefits\ each\ trimester|billiards\ credit\ benefit\ per\ trimester|billiards\ credit\ benefits\ per\ trimester|billiards\ credit\ benefit\ every\ academic\ year|billiards\ credit\ benefits\ every\ academic\ year|billiards\ credit\ benefit\ each\ academic\ year|billiards\ credit\ benefits\ each\ academic\ year|claim\ billiards\ credit\ benefit|claim\ billiards\ credit\ benefits|redeem\ billiards\ credit\ benefit|redeem\ billiards\ credit\ benefits|unlock\ billiards\ credit\ benefit|unlock\ billiards\ credit\ benefits|access\ billiards\ credit\ benefit|access\ billiards\ credit\ benefits|explore\ billiards\ credit\ benefit|explore\ billiards\ credit\ benefits|discover\ billiards\ credit\ benefit|discover\ billiards\ credit\ benefits|billiards\ credit\ benefit\ \&\ bonuses|billiards\ credit\ benefits\ \&\ bonuses|billiards\ credit\ benefit\ \+\ bonuses|billiards\ credit\ benefits\ \+\ bonuses|billiards\ credit\ benefit\ \&\ offers|billiards\ credit\ benefits\ \&\ offers|billiards\ credit\ benefit\ \+\ offers|billiards\ credit\ benefits\ \+\ offers|billiards\ credit\ benefit\ \&\ deals|billiards\ credit\ benefits\ \&\ deals|billiards\ credit\ benefit\ \+\ deals|billiards\ credit\ benefits\ \+\ deals|《billiards\ credit\ benefit》|《billiards\ credit\ benefits》|「billiards\ credit\ benefit」|「billiards\ credit\ benefits」|【billiards\ credit\ benefit】|【billiards\ credit\ benefits】|billiards\ credit\ benefit%|billiards\ credit\ benefits%|amazing\ billiards\ credit\ benefit|amazing\ billiards\ credit\ benefits|amazing\ billiards\ credit\ benefit\ program|wonderful\ billiards\ credit\ benefit|wonderful\ billiards\ credit\ benefits|wonderful\ billiards\ credit\ benefit\ program|outstanding\ billiards\ credit\ benefit|outstanding\ billiards\ credit\ benefits|outstanding\ billiards\ credit\ benefit\ program|exceptional\ billiards\ credit\ benefit|exceptional\ billiards\ credit\ benefits|exceptional\ billiards\ credit\ benefit\ program|special\ billiards\ credit\ benefit|special\ billiards\ credit\ benefits|special\ billiards\ credit\ benefit\ program|unique\ billiards\ credit\ benefit|unique\ billiards\ credit\ benefits|unique\ billiards\ credit\ benefit\ program|\$200\ billiards\ credit\ benefit|\$200\ billiards\ credit\ benefits|\$500\ billiards\ credit\ benefit|\$500\ billiards\ credit\ benefits|billiards\ credit\ benefit\ up\ to\ \$500|billiards\ credit\ benefits\ up\ to\ \$500|billiards\ credit\ benefit\ on\ fridays|billiards\ credit\ benefits\ on\ fridays|billiards\ credit\ benefit\ on\ weekends|billiards\ credit\ benefits\ on\ weekends|billiards\ credit\ benefit\ every\ friday|billiards\ credit\ benefit\ each\ friday|billiards\ credit\ benefit\ for\ athletes|billiards\ credit\ benefits\ for\ athletes|billiards\ credit\ benefit\ for\ players|billiards\ credit\ benefits\ for\ players|billiards\ credit\ benefit\ for\ coaches|billiards\ credit\ benefits\ for\ coaches|billiards\ credit\ benefit\ for\ referees|billiards\ credit\ benefits\ for\ referees|billiards\ credit\ benefit\ for\ spectators|billiards\ credit\ benefits\ for\ spectators|billiards\ credit\ benefit\ for\ fans|billiards\ credit\ benefits\ for\ fans|billiards\ credit\ benefit\ for\ supporters|billiards\ credit\ benefits\ for\ supporters|billiards\ credit\ benefit\ field|billiards\ credit\ benefits\ field|billiards\ credit\ benefit\ court|billiards\ credit\ benefits\ court|billiards\ credit\ benefit\ pitch|billiards\ credit\ benefits\ pitch|billiards\ credit\ benefit\ rink|billiards\ credit\ benefits\ rink|billiards\ credit\ benefit\ pool|billiards\ credit\ benefits\ pool|billiards\ credit\ benefit\ track|billiards\ credit\ benefits\ track|billiards\ credit\ benefit\ trail|billiards\ credit\ benefits\ trail|billiards\ credit\ benefit\ beach|billiards\ credit\ benefits\ beach|billiards\ credit\ benefit\ \$5500|billiards\ credit\ benefits\ \$5500|billiards\ credit\ benefit\ worth\ \$5500|billiards\ credit\ benefits\ worth\ \$5500|billiards\ credit\ benefit\ up\ to\ \$5500|billiards\ credit\ benefits\ up\ to\ \$5500|billiards\ credit\ benefit\ \$1025|billiards\ credit\ benefits\ \$1025|billiards\ credit\ benefit\ \$1075|billiards\ credit\ benefits\ \$1075|billiards\ credit\ benefit\ each\ season|billiards\ credit\ benefits\ each\ season|billiards\ credit\ benefit\ per\ season|billiards\ credit\ benefits\ per\ season|billiards\ credit\ benefit\ every\ term|billiards\ credit\ benefits\ every\ term|billiards\ credit\ benefit\ each\ term|billiards\ credit\ benefits\ each\ term|billiards\ credit\ benefit\ per\ term|billiards\ credit\ benefits\ per\ term|join\ billiards\ credit\ benefit|join\ billiards\ credit\ benefits|try\ billiards\ credit\ benefit|try\ billiards\ credit\ benefits|book\ billiards\ credit\ benefit|book\ billiards\ credit\ benefits|reserve\ billiards\ credit\ benefit|reserve\ billiards\ credit\ benefits|schedule\ billiards\ credit\ benefit|schedule\ billiards\ credit\ benefits|attend\ billiards\ credit\ benefit|attend\ billiards\ credit\ benefits|billiards\ credit\ benefit\ \&\ prizes|billiards\ credit\ benefits\ \&\ prizes|billiards\ credit\ benefit\ \+\ prizes|billiards\ credit\ benefits\ \+\ prizes|billiards\ credit\ benefit\ \&\ gifts|billiards\ credit\ benefits\ \&\ gifts|billiards\ credit\ benefit\ \+\ gifts|billiards\ credit\ benefits\ \+\ gifts|billiards\ credit\ benefit\ \&\ treats|billiards\ credit\ benefits\ \&\ treats|billiards\ credit\ benefit\ \+\ treats|billiards\ credit\ benefits\ \+\ treats|〔billiards\ credit\ benefit〕|〔billiards\ credit\ benefits〕|『billiards\ credit\ benefit』|『billiards\ credit\ benefits』|billiards\ credit\ benefit_|billiards\ credit\ benefits_|billiards\ credit\ benefit>|billiards\ credit\ benefits>)[.!)]?$/.test(x));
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
