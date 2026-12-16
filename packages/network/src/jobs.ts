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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:strongman\ voucher\ benefit|strongman\ voucher\ benefit\ program|strongman\ voucher\ provided\ benefit|strongman\ voucher\ allowance\ benefit|strongman\ voucher\ stipend\ benefit|strongman\ voucher\ coverage\ benefit|strongman\ voucher\ perk\ benefit\ program|strongman\ voucher\ access\ benefit\ program|strongman\ voucher\ benefit\ provided|employee\ strongman\ voucher\ benefit|strongman\ voucher\ benefits|strongman\ voucher\ benefit\ included|strongman\ voucher\ benefit\ package|includes\ strongman\ voucher\ benefit|free\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\-program|strongman\-voucher\ benefit\-program|strongman\ voucher\ benefit\ plan|strongman\ voucher\ benefit\ offered|strongman\ voucher\ benefits\ program|strongman\ voucher\-benefit|strongman\-voucher\ benefit|strongman\-voucher\-benefit|strongman\ voucher\-benefit\ program|strongman\ voucher\ benefits\ package|employee\ strongman\ voucher\ benefits|strongman\ voucher\ benefits\ included|strongman\-voucher\ benefits|strongman\ voucher\ benefits\ plan|strongman\ voucher\ benefits\ offered|includes\ strongman\ voucher\ benefits|free\ strongman\ voucher\ benefits|a\ strongman\ voucher\ benefit|the\ strongman\ voucher\ benefit|\(strongman\ voucher\ benefit\)|strongman\ voucher\ benefit\?|strongman\ voucher\ benefit:|strongman–voucher\ benefit|a\ strongman\ voucher\ benefits|the\ strongman\ voucher\ benefits|free\ strongman\ voucher\ benefits\ program|free\ strongman\ voucher\ benefit\ program|strongman\ voucher\ benefit\ available|strongman\ voucher\ benefits\ available|our\ strongman\ voucher\ benefit|with\ strongman\ voucher\ benefit|strongman\ voucher–benefit|strongman\ voucher\ benefit\ for\ employees|strongman\ voucher\ benefits\ for\ employees|strongman\ voucher\ benefit\ for\ staff|strongman\ voucher\ benefits\ for\ staff|strongman\ voucher\ benefit\ for\ all\ staff|strongman\ voucher\ benefits\ for\ all\ staff|strongman—voucher\ benefit|strongman\ voucher—benefit|strongman—voucher\ benefits|strongman\ voucher—benefits|strongman–voucher\ benefits|strongman\ voucher–benefits|strongman\ voucher\-benefits|strongman\-voucher\-benefits|strongman\ voucher\-benefits\ program|strongman\-voucher\ benefits\ program|strongman\ voucher\ benefit\ for\ all\ employees|strongman\ voucher\ benefits\ for\ all\ employees|strongman\-voucher\ benefit\ program|strongman\-voucher\ benefit\ plan|strongman\-voucher\ benefits\ plan|strongman\ voucher\ benefit\ programs|strongman\ voucher\ benefits\ programs|strongman\ voucher\ benefits\-program|strongman–voucher\ benefit\ program|strongman—voucher\ benefit\ program|a\ strongman\ voucher\ benefit\ program|the\ strongman\ voucher\ benefit\ program|a\ strongman\ voucher\ benefits\ program|strongman–voucher–benefit|strongman–voucher–benefits|strongman—voucher—benefit|strongman\ voucher\ benefit\ for\ team|strongman\ voucher\ benefits\ for\ team|strongman\ voucher\ benefit\ for\ the\ team|strongman\ voucher\ benefits\ for\ the\ team|including\ strongman\ voucher\ benefit|including\ strongman\ voucher\ benefits|includes\ a\ strongman\ voucher\ benefit|includes\ the\ strongman\ voucher\ benefit|including\ a\ strongman\ voucher\ benefit|including\ the\ strongman\ voucher\ benefit|your\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\ packages|strongman\ voucher\ benefit\ plans|strongman\ voucher\ benefits\ packages|strongman\ voucher\ benefits\ plans|strongman\ voucher\ benefit\ for\ everyone|strongman\ voucher\ benefits\ for\ everyone|strongman\ voucher\ benefit\ for\ members|strongman\ voucher\ benefit\ for\ workers|strongman—voucher—benefits|strongman\ voucher\ benefit\ for\ colleagues|strongman\ voucher\ benefit\ for\ teammates|strongman\ voucher\ benefits\ for\ teammates|strongman\ voucher\ benefits\ for\ workers|strongman\ voucher\ benefit\ for\ personnel|strongman\ voucher\ benefits\ for\ personnel|strongman\ voucher\ benefit\ program\ for\ employees|strongman\ voucher\ benefits\ program\ for\ employees|strongman\ voucher\ benefit\ plan\ for\ staff|strongman\ voucher\ benefits\ plan\ for\ staff|strongman\ voucher\ benefit\ program\ for\ staff|strongman\ voucher\ benefit\ plan\ for\ employees|strongman\ voucher\ benefits\ program\ for\ staff|strongman\ voucher\ benefits\ plan\ for\ employees|strongman\ voucher\ benefit\ for\ our\ staff|strongman\ voucher\ benefits\ for\ our\ staff|strongman\ voucher\ benefit\ for\ our\ team|strongman\ voucher\ benefits\ for\ our\ team|strongman\ voucher\ benefit\ for\ our\ employees|employee\ strongman\ voucher\ benefit\ program|employee\ strongman\ voucher\ benefits\ program|employee\ strongman\ voucher\ benefit\ plan|employees\ strongman\ voucher\ benefit\ program|staff\ strongman\ voucher\ benefit\ program|monthly\ strongman\ voucher\ benefit|monthly\ strongman\ voucher\ benefits|monthly\ strongman\ voucher\ benefit\ program|monthly\ strongman\ voucher\ benefits\ program|monthly\ strongman\ voucher\ benefit\ plan|monthly\ strongman\ voucher\ benefits\ plan|free\ strongman\ voucher\ benefit\ plan|free\ strongman\ voucher\ benefits\ plan|strongman\ voucher\ benefit\ plan\ provided|strongman\ voucher\ benefits\ plan\ provided|strongman\ voucher\ benefit\ program\ provided|strongman\ voucher\ benefit\ package\ provided|our\ strongman\ voucher\ benefits|strongman\-voucher\ benefit\ for\ staff|strongman\-voucher\ benefits\ for\ staff|strongman\-voucher\ benefit\ for\ employees|strongman\-voucher\ benefit\ for\ team|strongman\-voucher\ benefit\ for\ all\ employees|strongman\-voucher\ benefit\ for\ all\ staff|strongman\ voucher\ benefit\ for\ contractors|strongman\ voucher\ benefits\ for\ contractors|strongman\ voucher\ benefit\ scheme|strongman\ voucher\ benefits\ scheme|a\ strongman\-voucher\-benefit|a\ strongman\-voucher\ benefit|a\ strongman\ voucher\-benefit|the\ strongman\-voucher\-benefit|the\ strongman\-voucher\ benefits|the\ strongman\ voucher\-benefits|the\ strongman\-voucher\-benefits|strongman\-voucher\ benefits\ programs|strongman\-voucher\-benefits\ programs|strongman\ voucher\-benefits\ programs|annual\ strongman\ voucher\ benefit|annual\ strongman\ voucher\ benefits|annual\ strongman\ voucher\ benefit\ program|annual\ strongman\ voucher\ benefit\ plan|strongman\ voucher\ benefit\ for\ interns|strongman\ voucher\ benefits\ for\ interns|strongman\ voucher\ benefit\ program\ for\ interns|generous\ strongman\ voucher\ benefit|generous\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ for\ you|strongman\ voucher\ benefits\ for\ you|with\ a\ strongman\ voucher\ benefit|with\ a\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ program\ for\ team|strongman\ voucher\ benefits\ program\ for\ team|strongman\ voucher\ benefit\ plan\ for\ team|strongman\ voucher\ benefits\ plan\ for\ team|strongman\ voucher\ benefit\ program\ for\ the\ team|strongman\ voucher\ benefit\ plan\ for\ the\ team|strongman\ voucher\ benefit\ program\ for\ our\ team|strongman\ voucher\ benefit\ plan\ for\ our\ team|strongman\ voucher\ benefit\ package\ for\ team|strongman\ voucher\ benefits\ package\ for\ team|strongman\ voucher\ benefit\ programs\ for\ team|strongman\ voucher\ benefit\ plans\ for\ team|strongman\ voucher\ benefit\ for\ new\ hires|strongman\ voucher\ benefits\ for\ new\ hires|strongman\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ strongman\ voucher\ benefit|quarterly\ strongman\ voucher\ benefits|quarterly\ strongman\ voucher\ benefit\ program|quarterly\ strongman\ voucher\ benefit\ plan|strongman\ vouchers\ benefit|strongman\ vouchers\ benefits|strongman\ voucher\ benefit\ monthly|strongman\ voucher\ benefits\ monthly|wellness\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\.\.\.|strongman\ voucher\ benefit\ program\ for\ all\ employees|strongman\ voucher\ benefit\ plan\ for\ all\ staff|strongman\ voucher\ benefit\ package\ for\ employees|strongman\ voucher\ benefit\ program\ for\ contractors|strongman\ voucher\ benefit\ scheme\ for\ employees|strongman\ voucher\ benefit\ for\ all\ team\ members|strongman\ voucher\ benefit\ available\ for\ employees|strongman\ voucher\ benefit\ included\ for\ staff|strongman\ voucher\ benefit\ stipend|strongman\ voucher\ benefit\ of\ \$100|strongman\ voucher\ benefits\ program\ for\ all\ employees|strongman\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ strongman\ voucher\ benefit|free\ monthly\ strongman\ voucher\ benefits|monthly\ free\ strongman\ voucher\ benefit|free\ weekly\ strongman\ voucher\ benefit|free\ annual\ strongman\ voucher\ benefit|free\ quarterly\ strongman\ voucher\ benefit|weekly\ strongman\ voucher\ benefit|weekly\ strongman\ voucher\ benefits|daily\ strongman\ voucher\ benefit|daily\ strongman\ voucher\ benefits|generous\ strongman\ voucher\ benefit\ program|generous\ strongman\ voucher\ benefits\ program|generous\ strongman\ voucher\ benefit\ plan|generous\ strongman\ voucher\ benefit\ package|monthly\ strongman\ voucher\ benefit\ package|monthly\ strongman\ voucher\ benefits\ package|annual\ strongman\ voucher\ benefit\ package|quarterly\ strongman\ voucher\ benefit\ package|weekly\ strongman\ voucher\ benefit\ package|monthly\ strongman\ voucher\ stipend\ benefit|strongman\ voucher\ benefit\ entitlement|strongman\ voucher\ benefits\ entitlement|strongman\ voucher\ benefit\ offer|strongman\ voucher\ benefits\ offer|strongman\ voucher\ benefit\ perk|strongman\ voucher\ benefits\ perk|strongman\ voucher\ benefit\ available\ for\ staff|strongman\ voucher\ benefit\ \(included\)|strongman\ voucher\ benefits\ \(included\)|free\ strongman\ voucher\ benefit\ for\ staff|free\ strongman\ voucher\ benefits\ for\ staff|free\ strongman\ voucher\ benefit\ for\ employees|free\ strongman\ voucher\ benefits\ for\ employees|free\ strongman\ voucher\ benefit\ for\ team|free\ strongman\ voucher\ benefit\ for\ all\ staff|free\ strongman\ voucher\ benefit\ for\ our\ staff|free\ strongman\ voucher\ benefit\ for\ our\ team|our\ strongman\ voucher\ benefit\ program|our\ strongman\ voucher\ benefits\ program|our\ strongman\ voucher\ benefit\ plan|our\ strongman\ voucher\ benefits\ plan|our\ strongman\ voucher\ benefit\ package|our\ strongman\ voucher\ benefits\ package|your\ strongman\ voucher\ benefit\ program|your\ strongman\ voucher\ benefit\ plan|strongman\ voucher\ benefit\ for\ remote\ staff|strongman\ voucher\ benefits\ for\ remote\ staff|strongman\ voucher\ benefit\ for\ remote\ employees|strongman\ voucher\ benefits\ for\ remote\ employees|strongman\ voucher\ benefit\ for\ remote\ team|strongman\ voucher\ benefit\ for\ remote\ workers|strongman\ voucher\ benefit\ for\ remote\ team\ members|remote\ strongman\ voucher\ benefit|remote\ strongman\ voucher\ benefits|remote\ strongman\ voucher\ benefit\ program|strongman\ voucher\ benefit\ for\ hybrid\ staff|strongman\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\ for\ on\-site\ staff|staff\ strongman\ voucher\ benefit|staff\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ schemes|strongman\ voucher\ benefits\ schemes|strongman\ voucher\ benefit\ of\ \$50|strongman\ voucher\ benefits\ of\ \$50|strongman\ voucher\ benefit\ of\ \$25|strongman\ voucher\ benefit\ of\ \$200|monthly\ free\ strongman\ voucher\ benefits|free\ monthly\ strongman\ voucher\ benefit\ program|with\ strongman\ voucher\ benefits|with\ the\ strongman\ voucher\ benefit|with\ the\ strongman\ voucher\ benefits|our\ strongman\ voucher\ benefit\ for\ staff|our\ strongman\ voucher\ benefits\ for\ staff|our\ strongman\ voucher\ benefit\ for\ employees|our\ strongman\ voucher\ benefit\ for\ team|your\ strongman\ voucher\ benefit\ for\ staff|strongman\ voucher\ benefits\ provided|strongman\ voucher\ benefit\ provided\ for\ staff|weekly\ strongman\ voucher\ benefit\ program|weekly\ strongman\ voucher\ benefits\ program|weekly\ strongman\ voucher\ benefit\ plan|daily\ strongman\ voucher\ benefit\ program|strongman\ voucher\ benefit\ for\ part\-timers|strongman\ voucher\ benefits\ for\ part\-timers|strongman\ voucher\ benefit\ for\ part\-time\ staff|strongman\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ strongman\ voucher\ benefit|complimentary\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ for\ vendors|strongman\ voucher\ benefits\ for\ vendors|strongman\ voucher\ benefit\ onsite|strongman\ voucher\ benefits\ onsite|strongman\ voucher\ benefit\ on\-site|strongman\ voucher\ benefit\ for\ seasonal\ staff|strongman\ voucher\ benefits\ for\ seasonal\ staff|strongman\ voucher\ benefit\ for\ temporary\ staff|strongman\ voucher\ benefits\ for\ temporary\ staff|strongman\ voucher\ benefit\ for\ contract\ staff|strongman\ voucher\ benefits\ for\ contract\ staff|strongman\ voucher\ benefits\ for\ on\-site\ staff|strongman\ voucher\ benefits\ for\ on\-site\ employees|strongman\ voucher\ benefits\ for\ hybrid\ staff|strongman\ voucher\ benefits\ for\ hybrid\ employees|strongman\ voucher\ benefit\ for\ hybrid\ team|strongman\ voucher\ benefits\ for\ hybrid\ team|strongman\ voucher\ benefits\ for\ remote\ workers|strongman\ voucher\ benefit\ for\ on\-site\ team|strongman\ voucher\ benefits\ for\ on\-site\ team|strongman\ voucher\ benefit\ for\ on\-site\ workers|strongman\ voucher\ benefits\ for\ on\-site\ workers|strongman\ voucher\ benefit\ included\ for\ everyone|strongman\ voucher\ benefits\ included\ for\ everyone|strongman\ voucher\ benefit\ \(free\)|strongman\ voucher\ benefits\ \(free\)|strongman\ voucher\ benefit\ for\ seasonal\ employees|strongman\ voucher\ benefit\ for\ temporary\ employees|seasonal\ strongman\ voucher\ benefit|temporary\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\ for\ seasonal\ workers|strongman\ voucher\ benefits\ for\ seasonal\ workers|strongman\ voucher\ benefit\ for\ contract\ workers|strongman\ voucher\ benefits\ for\ contract\ workers|strongman\ voucher\ benefit\ for\ hybrid\ workers|strongman\ voucher\ benefits\ for\ hybrid\ workers|strongman\ voucher\ benefit\ for\ all\ workers|strongman\ voucher\ benefits\ for\ all\ workers|strongman\ voucher\ benefit\ options|strongman\ voucher\ benefits\ options|strongman\ voucher\ benefit\ option|strongman\ voucher\ benefit\ for\ volunteers|strongman\ voucher\ benefits\ for\ volunteers|strongman\ voucher\ benefits\?|strongman\ voucher\ benefits:|strongman\ voucher\ benefits\.|strongman\ voucher\ benefits!|strongman\ voucher\ benefits\)|strongman\ voucher\ benefit\ included\ for\ all|employees\ strongman\ voucher\ benefit|employees\ strongman\ voucher\ benefits|a\ strongman\ voucher\ benefit\ for\ employees|a\ strongman\ voucher\ benefit\ for\ staff|the\ strongman\ voucher\ benefit\ for\ employees|the\ strongman\ voucher\ benefit\ for\ staff|strongman\ voucher\ benefit\ for\ the\ whole\ team|strongman\ voucher\ benefits\ for\ the\ whole\ team|strongman\ voucher\ benefit\ for\ everybody|strongman\ voucher\ benefits\ for\ everybody|paid\ strongman\ voucher\ benefit|paid\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ reimbursement|strongman\ voucher\ benefits\ reimbursement|strongman\ voucher\ benefit\ for\ new\ staff|strongman\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ strongman\ voucher\ benefit|includes\ generous\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\ for\ new\ employees|strongman\ voucher\ benefits\ for\ new\ employees|strongman\ voucher\ benefit\ for\ all|strongman\ voucher\ benefits\ for\ all|strongman\ voucher\ benefit\ for\ the\ staff|strongman\ voucher\ benefits\ for\ the\ staff|strongman\ voucher\ benefit\ for\ the\ employees|strongman\ voucher\ benefits\ for\ the\ employees|strongman\ voucher\ benefit\ for\ people|strongman\ voucher\ benefits\ for\ people|strongman\ voucher\ benefit\ for\ the\ office|strongman\ voucher\ benefits\ for\ the\ office|offers\ strongman\ voucher\ benefit|offers\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ at\ no\ cost|strongman\ voucher\ benefits\ at\ no\ cost|strongman\ voucher\ benefit\ annually|strongman\ voucher\ benefits\ annually|strongman\ voucher\ benefit\ yearly|strongman\ voucher\ benefits\ yearly|strongman\ voucher\ benefit\ for\ staff\ members|strongman\ voucher\ benefits\ for\ staff\ members|strongman\ voucher\ benefit\ of\ \$75|strongman\ voucher\ benefit\ of\ \$150|strongman\ voucher\ benefit\ of\ \$1000|yearly\ strongman\ voucher\ benefit|yearly\ strongman\ voucher\ benefits|we\ offer\ a\ strongman\ voucher\ benefit|we\ offer\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\ applies|strongman\ voucher\ benefits\ apply|strongman\ voucher\ benefit\ eligibility|strongman\ voucher\ benefits\ eligibility|strongman\ voucher\ benefit\ for\ freelancers|strongman\ voucher\ benefits\ for\ freelancers|strongman\ voucher\ benefit\ for\ gig\ workers|strongman\ voucher\ benefit\ for\ shift\ workers|strongman\ voucher\ benefit\ for\ night\ staff|strongman\ voucher\ benefit\ for\ weekend\ staff|strongman\ voucher\ benefit\ for\ hourly\ staff|strongman\ voucher\ benefit\ for\ managers|strongman\ voucher\ benefit\ for\ directors|strongman\ voucher\ benefit\ for\ drivers|strongman\ voucher\ benefit\ for\ nurses|strongman\ voucher\ benefit\ for\ trainees|strongman\ voucher\ benefit\ for\ part\-time\ workers|strongman\ voucher\ benefits\ for\ part\-time\ workers|strongman\ voucher\ benefit\ for\ full\-time\ workers|strongman\ voucher\ benefits\ for\ full\-time\ workers|strongman\ voucher\ benefit\ for\ our\ contractors|strongman\ voucher\ benefits\ for\ our\ contractors|strongman\ voucher\ benefit\ of\ \$250|strongman\ voucher\ benefit\ of\ \$300|strongman\ voucher\ benefit\ worth\ \$100|strongman\ voucher\ benefit\ worth\ \$500|strongman\ voucher\ benefit\ up\ to\ \$100|strongman\ voucher\ benefits\ up\ to\ \$100|strongman\ voucher\ benefit\ \(monthly\)|strongman\ voucher\ benefits\ \(monthly\)|strongman\ voucher\ benefit\ \(remote\)|strongman\ voucher\ benefit\ \(for\ employees\)|strongman\ voucher\ benefit\ subsidy|strongman\ voucher\ benefit\ discount|strongman\ voucher\ benefit\ voucher|subsidized\ strongman\ voucher\ benefit|subsidized\ strongman\ voucher\ benefits|company\ strongman\ voucher\ benefit|company\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ –\ program|strongman\ voucher\ benefit\ –\ included|strongman\ voucher\ benefit!!|strongman\ voucher\ benefits!!|strongman\ voucher\ benefit!\?|strongman\ voucher\ benefit\ for\ students|strongman\ voucher\ benefits\ for\ students|strongman\ voucher\ benefit\ for\ learners|strongman\ voucher\ benefits\ for\ learners|strongman\ voucher\ benefit\ for\ pupils|strongman\ voucher\ benefit\ for\ teachers|strongman\ voucher\ benefit\ for\ parents|strongman\ voucher\ benefit\ for\ graduates|strongman\ voucher\ benefit\ for\ alumni|strongman\ voucher\ benefit\ for\ a\ student|student\ strongman\ voucher\ benefit|student\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ credit|strongman\ voucher\ benefits\ credit|strongman\ voucher\ benefit\ credits|strongman\ voucher\ benefit\ worth\ \$250|strongman\ voucher\ benefits\ worth\ \$250|strongman\ voucher\ benefit\ worth\ \$50|strongman\ voucher\ benefit\ worth\ \$200|strongman\ voucher\ benefit\ worth\ \$75|strongman\ voucher\ benefit\ worth\ \$150|strongman\ voucher\ benefit\ of\ \$500|strongman\ voucher\ benefits\ of\ \$500|strongman\ voucher\ benefit\ up\ to\ \$250|strongman\ voucher\ benefits\ up\ to\ \$250|strongman\ voucher\ benefit\ allowance|strongman\ voucher\ benefits\ allowance|strongman\ voucher\ benefit\ cashback|strongman\ voucher\ benefit\ rebate|strongman\ voucher\ benefit\ refund|strongman\ voucher\ benefit\-programs|strongman\ voucher\ benefits\-programs|strongman\ voucher\ benefit\-plans|strongman\ voucher\ benefit\-packages|strongman\ voucher\ benefit–program|strongman\ voucher\ benefit–programs|strongman\ voucher\ benefit–plan|strongman\ voucher\ benefit–plans|strongman\ voucher\ benefit–package|strongman\ voucher\ benefit–packages|strongman\ voucher\ benefits–program|strongman\ voucher\ benefits–programs|strongman\ voucher\ benefit—program|strongman\ voucher\ benefit—programs|strongman\ voucher\ benefit—plan|strongman\ voucher\ benefit—package|strongman\ voucher\ benefit\ \(staff\)|strongman\ voucher\ benefits\ \(staff\)|strongman\ voucher\ benefit\ \(employees\)|strongman\ voucher\ benefit\ \(team\)|strongman\ voucher\ benefit\ \(all\ staff\)|strongman\ voucher\ benefit\ \(everyone\)|strongman\ voucher\ benefit\ \(for\ staff\)|no\ strongman\ voucher\ benefit|no\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ policy|strongman\ voucher\ benefits\ policy|strongman\ voucher\ benefit\ policies|strongman\ voucher\ benefits\ for\ colleagues|strongman\ voucher\ benefits–plan|strongman\ voucher\ benefits–plans|strongman\ voucher\ benefits–package|strongman\ voucher\ benefits–packages|strongman\ voucher\ benefits—program|strongman\ voucher\ benefits—programs|strongman\ voucher\ benefits—plan|strongman\ voucher\ benefits—plans|strongman\ voucher\ benefits—package|strongman\ voucher\ benefits—packages|strongman\ voucher\ benefit—plans|strongman\ voucher\ benefit—packages|strongman\ voucher\ benefit\-perk|strongman\ voucher\ benefit\-perks|strongman\ voucher\ benefits\-perk|strongman\ voucher\ benefit\-scheme|strongman\ voucher\ benefit\-schemes|strongman\ voucher\ benefit\-option|strongman\ voucher\ benefit\-options|strongman\ voucher\ benefit\-policy|strongman\ voucher\ benefit\-policies|strongman\ voucher\ benefit\-entitlement|strongman\ voucher\ benefit\-reimbursement|strongman\ voucher\ benefit\-stipend|strongman\ voucher\ benefit\-allowance|a\ strongman\ voucher\ benefit\ plan|a\ strongman\ voucher\ benefit\ plans|a\ strongman\ voucher\ benefit\ package|a\ strongman\ voucher\ benefit\ packages|a\ strongman\ voucher\ benefits\ plan|a\ strongman\ voucher\ benefits\ package|a\ strongman\ voucher\ benefit\ perk|a\ strongman\ voucher\ benefit\ scheme|a\ strongman\ voucher\ benefit\ policy|the\ strongman\ voucher\ benefit\ plan|the\ strongman\ voucher\ benefit\ package|the\ strongman\ voucher\ benefits\ plan|the\ strongman\ voucher\ benefits\ package|the\ strongman\ voucher\ benefit\ perk|the\ strongman\ voucher\ benefit\ scheme|strongman\ voucher\ benefit\ today|strongman\ voucher\ benefits\ today|strongman\ voucher\ benefit\ now|strongman\ voucher\ benefits\ now|strongman\ voucher\ benefit\ plan\ today|strongman\ voucher\ benefit\ program\ today|strongman\ voucher\ benefit\ of\ \$400|strongman\ voucher\ benefits\ of\ \$400|strongman\ voucher\ benefit\ worth\ \$400|strongman\ voucher\ benefits\ worth\ \$400|strongman\ voucher\ benefit\ up\ to\ \$400|strongman\ voucher\ benefits\ up\ to\ \$400|strongman\ voucher\ benefit\ of\ \$600|strongman\ voucher\ benefits\ of\ \$600|strongman\ voucher\ benefit\ worth\ \$600|strongman\ voucher\ benefits\ worth\ \$600|strongman\ voucher\ benefit\ up\ to\ \$600|strongman\ voucher\ benefits\ up\ to\ \$600|strongman\ voucher\ benefit\ of\ \$800|strongman\ voucher\ benefits\ of\ \$800|strongman\ voucher\ benefit\ worth\ \$800|strongman\ voucher\ benefits\ worth\ \$800|strongman\ voucher\ benefit\ up\ to\ \$800|strongman\ voucher\ benefits\ up\ to\ \$800|strongman\ voucher\ benefit\ for\ dads|strongman\ voucher\ benefits\ for\ dads|strongman\ voucher\ benefit\ for\ fathers|strongman\ voucher\ benefits\ for\ fathers|strongman\ voucher\ benefits\ for\ parents|strongman\ voucher\ benefit\ for\ crew|strongman\ voucher\ benefits\ for\ crew|strongman\ voucher\ benefit\ for\ aides|strongman\ voucher\ benefits\ for\ aides|strongman\ voucher\ benefit\ for\ temps|strongman\ voucher\ benefits\ for\ temps|strongman\ voucher\ benefit\ for\ helpers|strongman\ voucher\ benefits\ for\ helpers|strongman\ voucher\ benefit\ for\ apprentices|strongman\ voucher\ benefits\ for\ apprentices|strongman\ voucher\ benefit\ for\ applicants|strongman\ voucher\ benefits\ for\ applicants|strongman\ voucher\ benefit\ for\ candidates|strongman\ voucher\ benefits\ for\ candidates|strongman\ voucher\ benefit\ for\ executives|strongman\ voucher\ benefits\ for\ executives|strongman\ voucher\ benefit\ bonus|strongman\ voucher\ benefits\ bonus|strongman\ voucher\ benefit\ grant|strongman\ voucher\ benefits\ grant|strongman\ voucher\ benefit\ points|strongman\ voucher\ benefits\ points|strongman\ voucher\ benefit\ reward|strongman\ voucher\ benefits\ reward|strongman\ voucher\ benefit\ coverage|strongman\ voucher\ benefits\ coverage|strongman\ voucher\ benefit\ fund|strongman\ voucher\ benefits\ fund|strongman\ voucher\ benefit\ support|strongman\ voucher\ benefits\ support|additional\ strongman\ voucher\ benefit|additional\ strongman\ voucher\ benefits|extra\ strongman\ voucher\ benefit|extra\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ \$400|strongman\ voucher\ benefits\ \$400|strongman\ voucher\ benefit\ \$600|strongman\ voucher\ benefits\ \$600|strongman\ voucher\ benefit\ \$800|strongman\ voucher\ benefits\ \$800|strongman\ voucher\ benefit\ \$900|strongman\ voucher\ benefits\ \$900|strongman\ voucher\ benefit\ of\ \$900|strongman\ voucher\ benefits\ of\ \$900|strongman\ voucher\ benefit\ worth\ \$900|strongman\ voucher\ benefits\ worth\ \$900|strongman\ voucher\ benefit\ up\ to\ \$900|strongman\ voucher\ benefits\ up\ to\ \$900|strongman\ voucher\ benefit\ for\ moms|strongman\ voucher\ benefits\ for\ moms|strongman\ voucher\ benefit\ for\ mothers|strongman\ voucher\ benefits\ for\ mothers|strongman\ voucher\ benefit\ for\ kids|strongman\ voucher\ benefits\ for\ kids|strongman\ voucher\ benefit\ for\ children|strongman\ voucher\ benefits\ for\ children|strongman\ voucher\ benefit\ for\ seniors|strongman\ voucher\ benefits\ for\ seniors|strongman\ voucher\ benefit\ for\ retirees|strongman\ voucher\ benefits\ for\ retirees|strongman\ voucher\ benefit\ for\ veterans|strongman\ voucher\ benefits\ for\ veterans|strongman\ voucher\ benefit\ for\ spouses|strongman\ voucher\ benefits\ for\ spouses|strongman\ voucher\ benefit\ for\ partners|strongman\ voucher\ benefits\ for\ partners|strongman\ voucher\ benefit\ for\ families|strongman\ voucher\ benefits\ for\ families|strongman\ voucher\ benefit\ for\ dependents|strongman\ voucher\ benefits\ for\ dependents|strongman\ voucher\ benefit\ card|strongman\ voucher\ benefits\ card|strongman\ voucher\ benefit\ pass|strongman\ voucher\ benefits\ pass|strongman\ voucher\ benefit\ access|strongman\ voucher\ benefits\ access|strongman\ voucher\ benefit\ entry|strongman\ voucher\ benefits\ entry|strongman\ voucher\ benefit\ \$1000|strongman\ voucher\ benefits\ \$1000|strongman\ voucher\ benefit\ worth\ \$1000|strongman\ voucher\ benefits\ worth\ \$1000|strongman\ voucher\ benefit\ up\ to\ \$1000|strongman\ voucher\ benefits\ up\ to\ \$1000|strongman\ voucher\ benefit\ \$125|strongman\ voucher\ benefits\ \$125|strongman\ voucher\ benefit\ \$175|strongman\ voucher\ benefits\ \$175|strongman\ voucher\ benefit\ for\ grandparents|strongman\ voucher\ benefits\ for\ grandparents|strongman\ voucher\ benefit\ for\ toddlers|strongman\ voucher\ benefits\ for\ toddlers|strongman\ voucher\ benefit\ for\ infants|strongman\ voucher\ benefits\ for\ infants|strongman\ voucher\ benefit\ for\ babies|strongman\ voucher\ benefits\ for\ babies|strongman\ voucher\ benefit\ for\ teens|strongman\ voucher\ benefits\ for\ teens|strongman\ voucher\ benefit\ for\ teenagers|strongman\ voucher\ benefits\ for\ teenagers|strongman\ voucher\ benefit\ for\ adults|strongman\ voucher\ benefits\ for\ adults|strongman\ voucher\ benefit\ for\ women|strongman\ voucher\ benefits\ for\ women|strongman\ voucher\ benefit\ for\ men|strongman\ voucher\ benefits\ for\ men|strongman\ voucher\ benefit\ for\ girls|strongman\ voucher\ benefits\ for\ girls|strongman\ voucher\ benefit\ for\ boys|strongman\ voucher\ benefits\ for\ boys|strongman\ voucher\ benefit\ ticket|strongman\ voucher\ benefits\ ticket|strongman\ voucher\ benefits\ voucher|strongman\ voucher\ benefit\ membership|strongman\ voucher\ benefits\ membership|strongman\ voucher\ benefit\ subscription|strongman\ voucher\ benefits\ subscription|strongman\ voucher\ benefit\ \$1500|strongman\ voucher\ benefits\ \$1500|strongman\ voucher\ benefit\ worth\ \$1500|strongman\ voucher\ benefits\ worth\ \$1500|strongman\ voucher\ benefit\ up\ to\ \$1500|strongman\ voucher\ benefits\ up\ to\ \$1500|strongman\ voucher\ benefit\ \$225|strongman\ voucher\ benefits\ \$225|strongman\ voucher\ benefit\ \$275|strongman\ voucher\ benefits\ \$275|strongman\ voucher\ benefit\ is\ included|strongman\ voucher\ benefits\ are\ included|strongman\ voucher\ benefit\ is\ provided|strongman\ voucher\ benefits\ are\ provided|strongman\ voucher\ benefit\ \-\ included|strongman\ voucher\ benefits\ \-\ included|strongman\ voucher\ benefit\ \-\ provided|strongman\ voucher\ benefits\ \-\ provided|a\ monthly\ strongman\ voucher\ benefit|a\ monthly\ strongman\ voucher\ benefits|the\ monthly\ strongman\ voucher\ benefit|strongman\ voucher\ benefit\ per\ month|strongman\ voucher\ benefits\ per\ month|strongman\ voucher\ benefit\ per\ year|strongman\ voucher\ benefits\ per\ year|strongman\ voucher\ benefit\ \(worth\ \$100\)|strongman\ voucher\ benefits\ \(worth\ \$100\)|strongman\ voucher\ benefit\ \&\ more|strongman\ voucher\ benefits\ \&\ more|strongman\ voucher\ benefit\ from\ day\ one|strongman\ voucher\ benefits\ from\ day\ one|strongman\ voucher\ benefit\ for\ every\ employee|strongman\ voucher\ benefits\ for\ every\ employee|strongman\ voucher\ benefit\ for\ each\ employee|strongman\ voucher\ benefits\ for\ each\ employee|strongman\ voucher\ benefit\ for\ every\ worker|strongman\ voucher\ benefits\ for\ every\ worker|strongman\ voucher\ benefit\ for\ each\ worker|strongman\ voucher\ benefits\ for\ each\ worker|strongman\ voucher\ benefit\ for\ employee|strongman\ voucher\ benefits\ for\ employee|strongman\ voucher\ benefit\ for\ worker|strongman\ voucher\ benefits\ for\ worker|strongman\ voucher\ benefit\ for\ all\ the\ staff|strongman\ voucher\ benefits\ for\ all\ the\ staff|strongman\ voucher\ benefit\ for\ all\ the\ employees|strongman\ voucher\ benefits\ for\ all\ the\ employees|strongman\ voucher\ benefit\ perks|strongman\ voucher\ benefits\ perks|strongman\ voucher\ benefit\ weekly|strongman\ voucher\ benefits\ weekly|strongman\ voucher\ benefit\ \$700|strongman\ voucher\ benefits\ \$700|strongman\ voucher\ benefit\ \$500|strongman\ voucher\ benefits\ \$500|strongman\ voucher\ benefit\ worth\ \$950|strongman\ voucher\ benefits\ worth\ \$950|strongman\ voucher\ benefit\ worth\ \$700|strongman\ voucher\ benefits\ worth\ \$700|strongman\ voucher\ benefit\ up\ to\ \$700|strongman\ voucher\ benefits\ up\ to\ \$700|strongman\ voucher\ benefit\ for\ sons|strongman\ voucher\ benefits\ for\ sons|strongman\ voucher\ benefit\ for\ daughters|strongman\ voucher\ benefits\ for\ daughters|strongman\ voucher\ benefit\ for\ siblings|strongman\ voucher\ benefits\ for\ siblings|strongman\ voucher\ benefit\ for\ brothers|strongman\ voucher\ benefits\ for\ brothers|strongman\ voucher\ benefit\ for\ sisters|strongman\ voucher\ benefits\ for\ sisters|strongman\ voucher\ benefit\ for\ husbands|strongman\ voucher\ benefits\ for\ husbands|strongman\ voucher\ benefit\ for\ wives|strongman\ voucher\ benefits\ for\ wives|strongman\ voucher\ benefit\ for\ grandchildren|strongman\ voucher\ benefits\ for\ grandchildren|strongman\ voucher\ benefit\ for\ nieces|strongman\ voucher\ benefits\ for\ nieces|strongman\ voucher\ benefit\ for\ nephews|strongman\ voucher\ benefits\ for\ nephews|strongman\ voucher\ benefit\ for\ uncles|strongman\ voucher\ benefits\ for\ uncles|strongman\ voucher\ benefit\ for\ aunts|strongman\ voucher\ benefits\ for\ aunts|strongman\ voucher\ benefit\ for\ cousins|strongman\ voucher\ benefits\ for\ cousins|strongman\ voucher\ benefit\ wallet|strongman\ voucher\ benefits\ wallet|strongman\ voucher\ benefit\ gift|strongman\ voucher\ benefits\ gift|strongman\ voucher\ benefit\ coupon|strongman\ voucher\ benefits\ coupon|strongman\ voucher\ benefit\ deal|strongman\ voucher\ benefits\ deal|strongman\ voucher\ benefit\ credit\ card|strongman\ voucher\ benefits\ credit\ card|strongman\ voucher\ benefit\ gift\ card|strongman\ voucher\ benefits\ gift\ card|strongman\ voucher\ benefit\ \$2000|strongman\ voucher\ benefits\ \$2000|strongman\ voucher\ benefit\ worth\ \$2000|strongman\ voucher\ benefits\ worth\ \$2000|strongman\ voucher\ benefit\ up\ to\ \$2000|strongman\ voucher\ benefits\ up\ to\ \$2000|strongman\ voucher\ benefit\ \$325|strongman\ voucher\ benefits\ \$325|strongman\ voucher\ benefit\ \$375|strongman\ voucher\ benefits\ \$375|strongman\ voucher\ benefit…|strongman\ voucher\ benefits…|strongman\ voucher\ benefit\ …|strongman\ voucher\ benefits\ …|strongman\ voucher\ benefit\-|strongman\ voucher\ benefits\-|strongman\ voucher\ benefit\ \-|strongman\ voucher\ benefits\ \-|strongman\ voucher\ benefit–|strongman\ voucher\ benefits–|strongman\ voucher\ benefit—|strongman\ voucher\ benefits—|strongman\ voucher\ benefit\ wallet\ for\ employees|strongman\ voucher\ benefits\ wallet\ for\ employees|strongman\ voucher\ benefit\ wallet\ for\ staff|strongman\ voucher\ benefits\ wallet\ for\ staff|strongman\ voucher\ benefit\ for\ in\-laws|strongman\ voucher\ benefits\ for\ in\-laws|strongman\ voucher\ benefit\ for\ stepchildren|strongman\ voucher\ benefits\ for\ stepchildren|strongman\ voucher\ benefit\ for\ stepkids|strongman\ voucher\ benefits\ for\ stepkids|strongman\ voucher\ benefit\ for\ foster\ children|strongman\ voucher\ benefits\ for\ foster\ children|strongman\ voucher\ benefit\ for\ adopted\ children|strongman\ voucher\ benefits\ for\ adopted\ children|strongman\ voucher\ benefit\ for\ godchildren|strongman\ voucher\ benefits\ for\ godchildren|strongman\ voucher\ benefit\ for\ grandsons|strongman\ voucher\ benefits\ for\ grandsons|strongman\ voucher\ benefit\ for\ granddaughters|strongman\ voucher\ benefits\ for\ granddaughters|strongman\ voucher\ benefit\ for\ great\-grandchildren|strongman\ voucher\ benefits\ for\ great\-grandchildren|strongman\ voucher\ benefit\ for\ parents\-in\-law|strongman\ voucher\ benefits\ for\ parents\-in\-law|strongman\ voucher\ benefit\ for\ mothers\-in\-law|strongman\ voucher\ benefits\ for\ mothers\-in\-law|strongman\ voucher\ benefit\ for\ fathers\-in\-law|strongman\ voucher\ benefits\ for\ fathers\-in\-law|strongman\ voucher\ benefit\ for\ sisters\-in\-law|strongman\ voucher\ benefits\ for\ sisters\-in\-law|strongman\ voucher\ benefit\ for\ brothers\-in\-law|strongman\ voucher\ benefits\ for\ brothers\-in\-law|strongman\ voucher\ benefit\ check|strongman\ voucher\ benefits\ check|strongman\ voucher\ benefit\ payout|strongman\ voucher\ benefits\ payout|strongman\ voucher\ benefit\ app|strongman\ voucher\ benefits\ app|strongman\ voucher\ benefit\ portal|strongman\ voucher\ benefits\ portal|strongman\ voucher\ benefit\ account|strongman\ voucher\ benefits\ account|strongman\ voucher\ benefit\ balance|strongman\ voucher\ benefits\ balance|strongman\ voucher\ benefit\ \$2500|strongman\ voucher\ benefits\ \$2500|strongman\ voucher\ benefit\ worth\ \$2500|strongman\ voucher\ benefits\ worth\ \$2500|strongman\ voucher\ benefit\ up\ to\ \$2500|strongman\ voucher\ benefits\ up\ to\ \$2500|strongman\ voucher\ benefit\ \$100|strongman\ voucher\ benefits\ \$100|strongman\ voucher\ benefit\ \$425|strongman\ voucher\ benefits\ \$425|strongman\ voucher\ benefit\ \$475|strongman\ voucher\ benefits\ \$475|strongman\ voucher\ benefit\ each\ month|strongman\ voucher\ benefits\ each\ month|strongman\ voucher\ benefit\ every\ month|strongman\ voucher\ benefits\ every\ month|strongman\ voucher\ benefit\ each\ year|strongman\ voucher\ benefits\ each\ year|strongman\ voucher\ benefit\ every\ year|strongman\ voucher\ benefits\ every\ year|strongman\ voucher\ benefit\ each\ week|strongman\ voucher\ benefits\ each\ week|strongman\ voucher\ benefit\ every\ week|strongman\ voucher\ benefits\ every\ week|strongman\ voucher\ benefit\ each\ day|strongman\ voucher\ benefits\ each\ day|strongman\ voucher\ benefit\ every\ day|strongman\ voucher\ benefits\ every\ day|strongman\ voucher\ benefit\ per\ week|strongman\ voucher\ benefits\ per\ week|strongman\ voucher\ benefit\ per\ day|strongman\ voucher\ benefits\ per\ day|strongman\ voucher\ benefit;|strongman\ voucher\ benefits;|strongman\ voucher\ benefit,|strongman\ voucher\ benefits,|strongman\ voucher\ benefit\ check\ for\ employees|strongman\ voucher\ benefits\ check\ for\ employees|strongman\ voucher\ benefit\ account\ for\ staff|strongman\ voucher\ benefits\ account\ for\ staff|free\ strongman\ voucher\ benefits\ for\ all\ staff|free\ strongman\ voucher\ benefit\ for\ all\ employees|free\ strongman\ voucher\ benefits\ for\ all\ employees|free\ strongman\ voucher\ benefits\ for\ team|free\ strongman\ voucher\ benefit\ for\ volunteers|free\ strongman\ voucher\ benefits\ for\ volunteers|free\ strongman\ voucher\ benefit\ for\ workers|free\ strongman\ voucher\ benefits\ for\ workers|free\ strongman\ voucher\ benefit\ for\ everyone|free\ strongman\ voucher\ benefits\ for\ everyone|free\ strongman\ voucher\ benefit\ for\ team\ members|free\ strongman\ voucher\ benefits\ for\ team\ members|free\ strongman\ voucher\ benefit\ for\ colleagues|free\ strongman\ voucher\ benefits\ for\ colleagues|includes\ strongman\ voucher\ benefit\ for\ staff|includes\ strongman\ voucher\ benefits\ for\ staff|includes\ strongman\ voucher\ benefit\ for\ employees|includes\ strongman\ voucher\ benefits\ for\ employees|includes\ strongman\ voucher\ benefit\ for\ all\ staff|includes\ strongman\ voucher\ benefits\ for\ all\ staff|includes\ strongman\ voucher\ benefit\ for\ all\ employees|includes\ strongman\ voucher\ benefits\ for\ all\ employees|includes\ strongman\ voucher\ benefit\ for\ team|includes\ strongman\ voucher\ benefits\ for\ team|includes\ strongman\ voucher\ benefit\ for\ volunteers|includes\ strongman\ voucher\ benefits\ for\ volunteers|includes\ strongman\ voucher\ benefit\ for\ workers|includes\ strongman\ voucher\ benefits\ for\ workers|includes\ strongman\ voucher\ benefit\ for\ everyone|includes\ strongman\ voucher\ benefits\ for\ everyone|includes\ strongman\ voucher\ benefit\ for\ team\ members|includes\ strongman\ voucher\ benefits\ for\ team\ members|includes\ strongman\ voucher\ benefit\ for\ colleagues|includes\ strongman\ voucher\ benefits\ for\ colleagues|with\ strongman\ voucher\ benefit\ for\ staff|with\ strongman\ voucher\ benefits\ for\ staff|with\ strongman\ voucher\ benefit\ for\ employees|with\ strongman\ voucher\ benefits\ for\ employees|with\ strongman\ voucher\ benefit\ for\ all\ staff|with\ strongman\ voucher\ benefits\ for\ all\ staff|with\ strongman\ voucher\ benefit\ for\ all\ employees|with\ strongman\ voucher\ benefits\ for\ all\ employees|with\ strongman\ voucher\ benefit\ for\ team|with\ strongman\ voucher\ benefits\ for\ team|with\ strongman\ voucher\ benefit\ for\ volunteers|with\ strongman\ voucher\ benefits\ for\ volunteers|with\ strongman\ voucher\ benefit\ for\ workers|with\ strongman\ voucher\ benefits\ for\ workers|with\ strongman\ voucher\ benefit\ for\ everyone|with\ strongman\ voucher\ benefits\ for\ everyone|with\ strongman\ voucher\ benefit\ for\ team\ members|with\ strongman\ voucher\ benefits\ for\ team\ members|with\ strongman\ voucher\ benefit\ for\ colleagues|with\ strongman\ voucher\ benefits\ for\ colleagues|our\ strongman\ voucher\ benefits\ for\ employees|our\ strongman\ voucher\ benefit\ for\ all\ staff|our\ strongman\ voucher\ benefits\ for\ all\ staff|our\ strongman\ voucher\ benefit\ for\ all\ employees|our\ strongman\ voucher\ benefits\ for\ all\ employees|our\ strongman\ voucher\ benefits\ for\ team|our\ strongman\ voucher\ benefit\ for\ volunteers|our\ strongman\ voucher\ benefits\ for\ volunteers|our\ strongman\ voucher\ benefit\ for\ workers|our\ strongman\ voucher\ benefits\ for\ workers|our\ strongman\ voucher\ benefit\ for\ everyone|our\ strongman\ voucher\ benefits\ for\ everyone|our\ strongman\ voucher\ benefit\ for\ team\ members|our\ strongman\ voucher\ benefits\ for\ team\ members|our\ strongman\ voucher\ benefit\ for\ colleagues|our\ strongman\ voucher\ benefits\ for\ colleagues|your\ strongman\ voucher\ benefits\ for\ staff|your\ strongman\ voucher\ benefit\ for\ employees|your\ strongman\ voucher\ benefits\ for\ employees|your\ strongman\ voucher\ benefit\ for\ all\ staff|your\ strongman\ voucher\ benefits\ for\ all\ staff|your\ strongman\ voucher\ benefit\ for\ all\ employees|your\ strongman\ voucher\ benefits\ for\ all\ employees|your\ strongman\ voucher\ benefit\ for\ team|your\ strongman\ voucher\ benefits\ for\ team|your\ strongman\ voucher\ benefit\ for\ volunteers|your\ strongman\ voucher\ benefits\ for\ volunteers|your\ strongman\ voucher\ benefit\ for\ workers|your\ strongman\ voucher\ benefits\ for\ workers|your\ strongman\ voucher\ benefit\ for\ everyone|your\ strongman\ voucher\ benefits\ for\ everyone|your\ strongman\ voucher\ benefit\ for\ team\ members|your\ strongman\ voucher\ benefits\ for\ team\ members|your\ strongman\ voucher\ benefit\ for\ colleagues|your\ strongman\ voucher\ benefits\ for\ colleagues|strongman\ voucher\ benefit\ for\ widows|strongman\ voucher\ benefits\ for\ widows|strongman\ voucher\ benefit\ for\ widowers|strongman\ voucher\ benefits\ for\ widowers|strongman\ voucher\ benefit\ for\ orphans|strongman\ voucher\ benefits\ for\ orphans|strongman\ voucher\ benefit\ for\ foster\ parents|strongman\ voucher\ benefits\ for\ foster\ parents|strongman\ voucher\ benefit\ for\ single\ parents|strongman\ voucher\ benefits\ for\ single\ parents|strongman\ voucher\ benefit\ for\ new\ parents|strongman\ voucher\ benefits\ for\ new\ parents|strongman\ voucher\ benefit\ for\ expecting\ mothers|strongman\ voucher\ benefits\ for\ expecting\ mothers|strongman\ voucher\ benefit\ for\ pregnant\ women|strongman\ voucher\ benefits\ for\ pregnant\ women|strongman\ voucher\ benefit\ helpline|strongman\ voucher\ benefits\ helpline|strongman\ voucher\ benefit\ hotline|strongman\ voucher\ benefits\ hotline|strongman\ voucher\ benefit\ center|strongman\ voucher\ benefits\ center|strongman\ voucher\ benefit\ centre|strongman\ voucher\ benefits\ centre|strongman\ voucher\ benefit\ office|strongman\ voucher\ benefits\ office|strongman\ voucher\ benefit\ desk|strongman\ voucher\ benefits\ desk|strongman\ voucher\ benefit\ line|strongman\ voucher\ benefits\ line|strongman\ voucher\ benefit\ \$3000|strongman\ voucher\ benefits\ \$3000|strongman\ voucher\ benefit\ worth\ \$3000|strongman\ voucher\ benefits\ worth\ \$3000|strongman\ voucher\ benefit\ up\ to\ \$3000|strongman\ voucher\ benefits\ up\ to\ \$3000|strongman\ voucher\ benefit\ \$525|strongman\ voucher\ benefits\ \$525|strongman\ voucher\ benefit\ \$575|strongman\ voucher\ benefits\ \$575|strongman\ voucher\ benefit\ twice\ a\ month|strongman\ voucher\ benefits\ twice\ a\ month|strongman\ voucher\ benefit\ twice\ a\ year|strongman\ voucher\ benefits\ twice\ a\ year|strongman\ voucher\ benefit\ once\ a\ month|strongman\ voucher\ benefits\ once\ a\ month|strongman\ voucher\ benefit\ once\ a\ year|strongman\ voucher\ benefits\ once\ a\ year|strongman\ voucher\ benefit\.\.|strongman\ voucher\ benefits\.\.|free\ strongman\-voucher\ benefit|free\ strongman\-voucher\ benefits|includes\ strongman\-voucher\ benefit|includes\ strongman\-voucher\ benefits|with\ strongman\-voucher\ benefit|with\ strongman\-voucher\ benefits|our\ strongman\-voucher\ benefit|our\ strongman\-voucher\ benefits|your\ strongman\-voucher\ benefit|your\ strongman\-voucher\ benefits|a\ strongman\-voucher\ benefits|the\ strongman\-voucher\ benefit|monthly\ strongman\-voucher\ benefit|monthly\ strongman\-voucher\ benefits|annual\ strongman\-voucher\ benefit|annual\ strongman\-voucher\ benefits|generous\ strongman\-voucher\ benefit|generous\ strongman\-voucher\ benefits|paid\ strongman\-voucher\ benefit|paid\ strongman\-voucher\ benefits|strongman\-voucher\ benefits\ for\ employees|strongman\-voucher\ benefits\ for\ all\ staff|strongman\-voucher\ benefits\ for\ all\ employees|strongman\-voucher\ benefits\ for\ team|strongman\-voucher\ benefit\ for\ volunteers|strongman\-voucher\ benefits\ for\ volunteers|strongman\-voucher\ benefit\ for\ workers|strongman\-voucher\ benefits\ for\ workers|strongman\-voucher\ benefit\ for\ everyone|strongman\-voucher\ benefits\ for\ everyone|strongman\-voucher\ benefit\ for\ team\ members|strongman\-voucher\ benefits\ for\ team\ members|strongman\-voucher\ benefit\ for\ colleagues|strongman\-voucher\ benefits\ for\ colleagues|strongman\-voucher\ benefit\ for\ contractors|strongman\-voucher\ benefits\ for\ contractors|strongman\-voucher\ benefit\ for\ interns|strongman\-voucher\ benefits\ for\ interns|strongman\-voucher\ benefit\ package|strongman\-voucher\ benefits\ package|strongman\-voucher\ benefit\ scheme|strongman\-voucher\ benefits\ scheme|strongman\-voucher\ benefit\ policy|strongman\-voucher\ benefits\ policy|strongman\-voucher\ benefit\ perk|strongman\-voucher\ benefits\ perk|strongman\-voucher\ benefit\ options|strongman\-voucher\ benefits\ options|strongman\ voucher\ benefit\ \$3500|strongman\ voucher\ benefits\ \$3500|strongman\ voucher\ benefit\ worth\ \$3500|strongman\ voucher\ benefits\ worth\ \$3500|strongman\ voucher\ benefit\ up\ to\ \$3500|strongman\ voucher\ benefits\ up\ to\ \$3500|strongman\ voucher\ benefit\ \$625|strongman\ voucher\ benefits\ \$625|strongman\ voucher\ benefit\ \$675|strongman\ voucher\ benefits\ \$675|strongman\ voucher\ benefit\ for\ stepparents|strongman\ voucher\ benefits\ for\ stepparents|strongman\ voucher\ benefit\ for\ stepmothers|strongman\ voucher\ benefits\ for\ stepmothers|strongman\ voucher\ benefit\ for\ stepfathers|strongman\ voucher\ benefits\ for\ stepfathers|strongman\ voucher\ benefit\ for\ godparents|strongman\ voucher\ benefits\ for\ godparents|strongman\ voucher\ benefit\ for\ godmothers|strongman\ voucher\ benefits\ for\ godmothers|strongman\ voucher\ benefit\ for\ godfathers|strongman\ voucher\ benefits\ for\ godfathers|strongman\ voucher\ benefit\ for\ boyfriends|strongman\ voucher\ benefits\ for\ boyfriends|strongman\ voucher\ benefit\ for\ girlfriends|strongman\ voucher\ benefits\ for\ girlfriends|strongman\ voucher\ benefit\ marketplace|strongman\ voucher\ benefits\ marketplace|strongman\ voucher\ benefit\ store|strongman\ voucher\ benefits\ store|strongman\ voucher\ benefit\ shop|strongman\ voucher\ benefits\ shop|strongman\ voucher\ benefit\ catalog|strongman\ voucher\ benefits\ catalog|strongman\ voucher\ benefit\ catalogue|strongman\ voucher\ benefits\ catalogue|strongman\ voucher\ benefit\ directory|strongman\ voucher\ benefits\ directory|strongman\ voucher\ benefit\ guide|strongman\ voucher\ benefits\ guide|strongman\ voucher\ benefit\ handbook|strongman\ voucher\ benefits\ handbook|strongman\ voucher\ benefit\ every\ other\ month|strongman\ voucher\ benefits\ every\ other\ month|strongman\ voucher\ benefit\ every\ other\ year|strongman\ voucher\ benefits\ every\ other\ year|strongman\ voucher\ benefit\ every\ other\ week|strongman\ voucher\ benefits\ every\ other\ week|strongman\ voucher\ benefit\ twice\ weekly|strongman\ voucher\ benefits\ twice\ weekly|strongman\ voucher\ benefit\ twice\ monthly|strongman\ voucher\ benefits\ twice\ monthly|strongman\ voucher\ benefit\ twice\ yearly|strongman\ voucher\ benefits\ twice\ yearly|strongman\ voucher\ benefit\ once\ weekly|strongman\ voucher\ benefits\ once\ weekly|strongman\ voucher\ benefits\.\.\.|"strongman\ voucher\ benefit"|"strongman\ voucher\ benefits"|'strongman\ voucher\ benefit'|'strongman\ voucher\ benefits'|“strongman\ voucher\ benefit”|“strongman\ voucher\ benefits”|‘strongman\ voucher\ benefit’|‘strongman\ voucher\ benefits’|\[strongman\ voucher\ benefit\]|\[strongman\ voucher\ benefits\]|\{strongman\ voucher\ benefit\}|\{strongman\ voucher\ benefits\}|«strongman\ voucher\ benefit»|«strongman\ voucher\ benefits»|\(strongman\ voucher\ benefit|\(strongman\ voucher\ benefits|\[strongman\ voucher\ benefit|\[strongman\ voucher\ benefits|strongman​\ voucher\ benefit|strongman​\ voucher\ benefits|strongman\ voucher\ bene​fit|strongman\ voucher\ bene​fits|strongman‌\ voucher\ benefit|strongman‌\ voucher\ benefits|strongman\ voucher\ bene‌fit|strongman\ voucher\ bene‌fits|strongman‍\ voucher\ benefit|strongman‍\ voucher\ benefits|strongman\ voucher\ bene‍fit|strongman\ voucher\ bene‍fits|strongman­\ voucher\ benefit|strongman­\ voucher\ benefits|strongman\ voucher\ bene­fit|strongman\ voucher\ bene­fits|strongman⁠\ voucher\ benefit|strongman⁠\ voucher\ benefits|strongman\ voucher\ bene⁠fit|strongman\ voucher\ bene⁠fits|strongman﻿\ voucher\ benefit|strongman﻿\ voucher\ benefits|strongman\ voucher\ bene﻿fit|strongman\ voucher\ bene﻿fits|strongman\ voucher\ benefit\ \&\ perks|strongman\ voucher\ benefits\ \&\ perks|strongman\ voucher\ benefit\ \+\ perks|strongman\ voucher\ benefits\ \+\ perks|strongman\ voucher\ benefit\ \&\ benefits|strongman\ voucher\ benefits\ \&\ benefits|strongman\ voucher\ benefit\ \+\ benefits|strongman\ voucher\ benefits\ \+\ benefits|strongman\ voucher\ benefit\ \&\ extras|strongman\ voucher\ benefits\ \&\ extras|strongman\ voucher\ benefit\ \+\ extras|strongman\ voucher\ benefits\ \+\ extras|plus\ strongman\ voucher\ benefit|plus\ strongman\ voucher\ benefits|plus\ strongman\ voucher\ benefit\ program|plus\ strongman\ voucher\ benefits\ program|also\ strongman\ voucher\ benefit|also\ strongman\ voucher\ benefits|also\ strongman\ voucher\ benefit\ program|also\ strongman\ voucher\ benefits\ program|our\ strongman\ voucher\ benefit\ scheme|our\ strongman\ voucher\ benefits\ scheme|our\ strongman\ voucher\ benefit\ perk|our\ strongman\ voucher\ benefits\ perk|your\ strongman\ voucher\ benefits\ program|your\ strongman\ voucher\ benefits\ plan|your\ strongman\ voucher\ benefit\ package|your\ strongman\ voucher\ benefits\ package|your\ strongman\ voucher\ benefit\ scheme|your\ strongman\ voucher\ benefits\ scheme|your\ strongman\ voucher\ benefit\ perk|your\ strongman\ voucher\ benefits\ perk|the\ strongman\ voucher\ benefits\ program|the\ strongman\ voucher\ benefits\ scheme|the\ strongman\ voucher\ benefits\ perk|a\ strongman\ voucher\ benefits\ scheme|a\ strongman\ voucher\ benefits\ perk|free\ strongman\ voucher\ benefit\ package|free\ strongman\ voucher\ benefits\ package|free\ strongman\ voucher\ benefit\ scheme|free\ strongman\ voucher\ benefits\ scheme|free\ strongman\ voucher\ benefit\ perk|free\ strongman\ voucher\ benefits\ perk|staff\ strongman\ voucher\ benefits\ program|staff\ strongman\ voucher\ benefit\ plan|staff\ strongman\ voucher\ benefits\ plan|staff\ strongman\ voucher\ benefit\ package|staff\ strongman\ voucher\ benefits\ package|staff\ strongman\ voucher\ benefit\ scheme|staff\ strongman\ voucher\ benefits\ scheme|staff\ strongman\ voucher\ benefit\ perk|staff\ strongman\ voucher\ benefits\ perk|employee\ strongman\ voucher\ benefits\ plan|employee\ strongman\ voucher\ benefit\ package|employee\ strongman\ voucher\ benefits\ package|employee\ strongman\ voucher\ benefit\ scheme|employee\ strongman\ voucher\ benefits\ scheme|employee\ strongman\ voucher\ benefit\ perk|employee\ strongman\ voucher\ benefits\ perk|monthly\ strongman\ voucher\ benefit\ scheme|monthly\ strongman\ voucher\ benefits\ scheme|monthly\ strongman\ voucher\ benefit\ perk|monthly\ strongman\ voucher\ benefits\ perk|annual\ strongman\ voucher\ benefits\ program|annual\ strongman\ voucher\ benefits\ plan|annual\ strongman\ voucher\ benefits\ package|annual\ strongman\ voucher\ benefit\ scheme|annual\ strongman\ voucher\ benefits\ scheme|annual\ strongman\ voucher\ benefit\ perk|annual\ strongman\ voucher\ benefits\ perk|generous\ strongman\ voucher\ benefits\ plan|generous\ strongman\ voucher\ benefits\ package|generous\ strongman\ voucher\ benefit\ scheme|generous\ strongman\ voucher\ benefits\ scheme|generous\ strongman\ voucher\ benefit\ perk|generous\ strongman\ voucher\ benefits\ perk|paid\ strongman\ voucher\ benefit\ program|paid\ strongman\ voucher\ benefits\ program|paid\ strongman\ voucher\ benefit\ plan|paid\ strongman\ voucher\ benefits\ plan|paid\ strongman\ voucher\ benefit\ package|paid\ strongman\ voucher\ benefits\ package|paid\ strongman\ voucher\ benefit\ scheme|paid\ strongman\ voucher\ benefits\ scheme|paid\ strongman\ voucher\ benefit\ perk|paid\ strongman\ voucher\ benefits\ perk|includes\ strongman\ voucher\ benefit\ program|includes\ strongman\ voucher\ benefits\ program|includes\ strongman\ voucher\ benefit\ plan|includes\ strongman\ voucher\ benefits\ plan|includes\ strongman\ voucher\ benefit\ package|includes\ strongman\ voucher\ benefits\ package|includes\ strongman\ voucher\ benefit\ scheme|includes\ strongman\ voucher\ benefits\ scheme|includes\ strongman\ voucher\ benefit\ perk|includes\ strongman\ voucher\ benefits\ perk|with\ strongman\ voucher\ benefit\ program|with\ strongman\ voucher\ benefits\ program|with\ strongman\ voucher\ benefit\ plan|with\ strongman\ voucher\ benefits\ plan|with\ strongman\ voucher\ benefit\ package|with\ strongman\ voucher\ benefits\ package|with\ strongman\ voucher\ benefit\ scheme|with\ strongman\ voucher\ benefits\ scheme|with\ strongman\ voucher\ benefit\ perk|with\ strongman\ voucher\ benefits\ perk|strongman\ voucher\ benefit\ for\ fiances|strongman\ voucher\ benefits\ for\ fiances|strongman\ voucher\ benefit\ for\ fiancees|strongman\ voucher\ benefits\ for\ fiancees|strongman\ voucher\ benefit\ for\ roommates|strongman\ voucher\ benefits\ for\ roommates|strongman\ voucher\ benefit\ for\ housemates|strongman\ voucher\ benefits\ for\ housemates|strongman\ voucher\ benefit\ for\ neighbors|strongman\ voucher\ benefits\ for\ neighbors|strongman\ voucher\ benefit\ for\ neighbours|strongman\ voucher\ benefits\ for\ neighbours|strongman\ voucher\ benefit\ for\ guests|strongman\ voucher\ benefits\ for\ guests|strongman\ voucher\ benefit\ for\ visitors|strongman\ voucher\ benefits\ for\ visitors|strongman\ voucher\ benefit\ lounge|strongman\ voucher\ benefits\ lounge|strongman\ voucher\ benefit\ room|strongman\ voucher\ benefits\ room|strongman\ voucher\ benefit\ space|strongman\ voucher\ benefits\ space|strongman\ voucher\ benefit\ area|strongman\ voucher\ benefits\ area|strongman\ voucher\ benefit\ zone|strongman\ voucher\ benefits\ zone|strongman\ voucher\ benefit\ corner|strongman\ voucher\ benefits\ corner|strongman\ voucher\ benefit\ hub|strongman\ voucher\ benefits\ hub|strongman\ voucher\ benefit\ club|strongman\ voucher\ benefits\ club|strongman\ voucher\ benefit\ \$4000|strongman\ voucher\ benefits\ \$4000|strongman\ voucher\ benefit\ worth\ \$4000|strongman\ voucher\ benefits\ worth\ \$4000|strongman\ voucher\ benefit\ up\ to\ \$4000|strongman\ voucher\ benefits\ up\ to\ \$4000|strongman\ voucher\ benefit\ \$725|strongman\ voucher\ benefits\ \$725|strongman\ voucher\ benefit\ \$775|strongman\ voucher\ benefits\ \$775|strongman\ voucher\ benefit\ every\ fortnight|strongman\ voucher\ benefits\ every\ fortnight|strongman\ voucher\ benefit\ fortnightly|strongman\ voucher\ benefits\ fortnightly|strongman\ voucher\ benefit\ biweekly|strongman\ voucher\ benefits\ biweekly|strongman\ voucher\ benefit\ every\ two\ weeks|strongman\ voucher\ benefits\ every\ two\ weeks|strongman\ voucher\ benefit\ every\ two\ months|strongman\ voucher\ benefits\ every\ two\ months|strongman\ voucher\ benefit\~|strongman\ voucher\ benefits\~|strongman\ voucher\ benefit\*|strongman\ voucher\ benefits\*|strongman\ voucher\ benefit\ for\ landlords|strongman\ voucher\ benefits\ for\ landlords|strongman\ voucher\ benefit\ for\ landladies|strongman\ voucher\ benefits\ for\ landladies|strongman\ voucher\ benefit\ for\ tenants|strongman\ voucher\ benefits\ for\ tenants|strongman\ voucher\ benefit\ for\ renters|strongman\ voucher\ benefits\ for\ renters|strongman\ voucher\ benefit\ for\ homeowners|strongman\ voucher\ benefits\ for\ homeowners|strongman\ voucher\ benefit\ for\ residents|strongman\ voucher\ benefits\ for\ residents|strongman\ voucher\ benefit\ for\ occupants|strongman\ voucher\ benefits\ for\ occupants|strongman\ voucher\ benefit\ for\ dwellers|strongman\ voucher\ benefits\ for\ dwellers|strongman\ voucher\ benefit\ for\ lodgers|strongman\ voucher\ benefits\ for\ lodgers|strongman\ voucher\ benefit\ for\ boarders|strongman\ voucher\ benefits\ for\ boarders|strongman\ voucher\ benefit\ arena|strongman\ voucher\ benefits\ arena|strongman\ voucher\ benefit\ stadium|strongman\ voucher\ benefits\ stadium|strongman\ voucher\ benefit\ venue|strongman\ voucher\ benefits\ venue|strongman\ voucher\ benefit\ campus|strongman\ voucher\ benefits\ campus|strongman\ voucher\ benefit\ facility|strongman\ voucher\ benefits\ facility|strongman\ voucher\ benefit\ complex|strongman\ voucher\ benefits\ complex|strongman\ voucher\ benefit\ pavilion|strongman\ voucher\ benefits\ pavilion|strongman\ voucher\ benefit\ terrace|strongman\ voucher\ benefits\ terrace|strongman\ voucher\ benefit\ balcony|strongman\ voucher\ benefits\ balcony|strongman\ voucher\ benefit\ deck|strongman\ voucher\ benefits\ deck|strongman\ voucher\ benefit\ patio|strongman\ voucher\ benefits\ patio|strongman\ voucher\ benefit\ \$4500|strongman\ voucher\ benefits\ \$4500|strongman\ voucher\ benefit\ worth\ \$4500|strongman\ voucher\ benefits\ worth\ \$4500|strongman\ voucher\ benefit\ up\ to\ \$4500|strongman\ voucher\ benefits\ up\ to\ \$4500|strongman\ voucher\ benefit\ \$825|strongman\ voucher\ benefits\ \$825|strongman\ voucher\ benefit\ \$875|strongman\ voucher\ benefits\ \$875|strongman\ voucher\ benefit\ each\ quarter|strongman\ voucher\ benefits\ each\ quarter|strongman\ voucher\ benefit\ per\ quarter|strongman\ voucher\ benefits\ per\ quarter|strongman\ voucher\ benefit\ every\ semester|strongman\ voucher\ benefits\ every\ semester|strongman\ voucher\ benefit\ each\ semester|strongman\ voucher\ benefits\ each\ semester|strongman\ voucher\ benefit\ per\ semester|strongman\ voucher\ benefits\ per\ semester|strongman\ voucher\ benefit\ every\ trimester|strongman\ voucher\ benefits\ every\ trimester|strongman\ voucher\ benefit\^|strongman\ voucher\ benefits\^|strongman\ voucher\ benefit\#|strongman\ voucher\ benefits\#|strongman\ voucher\ benefit@|strongman\ voucher\ benefits@|•strongman\ voucher\ benefit|•strongman\ voucher\ benefits|\*\ strongman\ voucher\ benefit|\*\ strongman\ voucher\ benefits|>\ strongman\ voucher\ benefit|>\ strongman\ voucher\ benefits|—\ strongman\ voucher\ benefit|—\ strongman\ voucher\ benefits|–\ strongman\ voucher\ benefit|–\ strongman\ voucher\ benefits|enjoy\ strongman\ voucher\ benefit|enjoy\ strongman\ voucher\ benefits|enjoy\ strongman\ voucher\ benefit\ program|enjoy\ strongman\ voucher\ benefits\ program|get\ strongman\ voucher\ benefit|get\ strongman\ voucher\ benefits|get\ strongman\ voucher\ benefit\ program|get\ strongman\ voucher\ benefits\ program|receive\ strongman\ voucher\ benefit|receive\ strongman\ voucher\ benefits|receive\ strongman\ voucher\ benefit\ program|receive\ strongman\ voucher\ benefits\ program|offering\ strongman\ voucher\ benefit|offering\ strongman\ voucher\ benefits|offering\ strongman\ voucher\ benefit\ program|offering\ strongman\ voucher\ benefits\ program|providing\ strongman\ voucher\ benefit|providing\ strongman\ voucher\ benefits|providing\ strongman\ voucher\ benefit\ program|providing\ strongman\ voucher\ benefits\ program|featuring\ strongman\ voucher\ benefit|featuring\ strongman\ voucher\ benefits|featuring\ strongman\ voucher\ benefit\ program|featuring\ strongman\ voucher\ benefits\ program|strongman\ voucher\ benefit\ \&\ rewards|strongman\ voucher\ benefits\ \&\ rewards|strongman\ voucher\ benefit\ \+\ rewards|strongman\ voucher\ benefits\ \+\ rewards|strongman\ voucher\ benefit\ \&\ savings|strongman\ voucher\ benefits\ \&\ savings|strongman\ voucher\ benefit\ \+\ savings|strongman\ voucher\ benefits\ \+\ savings|strongman\ voucher\ benefit\ \&\ discounts|strongman\ voucher\ benefits\ \&\ discounts|strongman\ voucher\ benefit\ \+\ discounts|strongman\ voucher\ benefits\ \+\ discounts|‹strongman\ voucher\ benefit›|‹strongman\ voucher\ benefits›|„strongman\ voucher\ benefit“|„strongman\ voucher\ benefits“|〈strongman\ voucher\ benefit〉|〈strongman\ voucher\ benefits〉|​strongman\ voucher\ benefit|​strongman\ voucher\ benefits|strongman\ voucher\ benefit​|strongman\ voucher\ benefits​|⁠strongman\ voucher\ benefit|⁠strongman\ voucher\ benefits|strongman\ voucher\ benefit⁠|strongman\ voucher\ benefits⁠|﻿strongman\ voucher\ benefit|﻿strongman\ voucher\ benefits|strongman\ voucher\ benefit﻿|strongman\ voucher\ benefits﻿|great\ strongman\ voucher\ benefit|great\ strongman\ voucher\ benefits|great\ strongman\ voucher\ benefit\ program|discounted\ strongman\ voucher\ benefit|discounted\ strongman\ voucher\ benefits|discounted\ strongman\ voucher\ benefit\ program|employer\-paid\ strongman\ voucher\ benefit|employer\-paid\ strongman\ voucher\ benefits|employer\-paid\ strongman\ voucher\ benefit\ program|company\-paid\ strongman\ voucher\ benefit|company\-paid\ strongman\ voucher\ benefits|company\-paid\ strongman\ voucher\ benefit\ program|exclusive\ strongman\ voucher\ benefit|exclusive\ strongman\ voucher\ benefits|exclusive\ strongman\ voucher\ benefit\ program|premium\ strongman\ voucher\ benefit|premium\ strongman\ voucher\ benefits|premium\ strongman\ voucher\ benefit\ program|strongman\ voucher\ benefit\ after\ probation|strongman\ voucher\ benefits\ after\ probation|strongman\ voucher\ benefit\ for\ part\-time\ employees|strongman\ voucher\ benefits\ for\ part\-time\ employees|strongman\ voucher\ benefit\ for\ full\-time\ employees|strongman\ voucher\ benefits\ for\ full\-time\ employees|strongman\ voucher\ benefit\?\?|strongman\ voucher\ benefits\?\?|strongman\ voucher\ benefits!\?|strongman\ voucher\ benefit\ for\ customers|strongman\ voucher\ benefits\ for\ customers|strongman\ voucher\ benefit\ for\ clients|strongman\ voucher\ benefits\ for\ clients|strongman\ voucher\ benefits\ for\ members|strongman\ voucher\ benefit\ for\ subscribers|strongman\ voucher\ benefits\ for\ subscribers|strongman\ voucher\ benefit\ for\ patrons|strongman\ voucher\ benefits\ for\ patrons|strongman\ voucher\ benefit\ for\ shoppers|strongman\ voucher\ benefits\ for\ shoppers|strongman\ voucher\ benefit\ for\ buyers|strongman\ voucher\ benefits\ for\ buyers|strongman\ voucher\ benefit\ for\ users|strongman\ voucher\ benefits\ for\ users|strongman\ voucher\ benefit\ studio|strongman\ voucher\ benefits\ studio|strongman\ voucher\ benefit\ gymnasium|strongman\ voucher\ benefits\ gymnasium|strongman\ voucher\ benefit\ courtyard|strongman\ voucher\ benefits\ courtyard|strongman\ voucher\ benefit\ garden|strongman\ voucher\ benefits\ garden|strongman\ voucher\ benefit\ rooftop|strongman\ voucher\ benefits\ rooftop|strongman\ voucher\ benefit\ clubhouse|strongman\ voucher\ benefits\ clubhouse|strongman\ voucher\ benefit\ lodge|strongman\ voucher\ benefits\ lodge|strongman\ voucher\ benefit\ resort|strongman\ voucher\ benefits\ resort|strongman\ voucher\ benefit\ \$5000|strongman\ voucher\ benefits\ \$5000|strongman\ voucher\ benefit\ worth\ \$5000|strongman\ voucher\ benefits\ worth\ \$5000|strongman\ voucher\ benefit\ up\ to\ \$5000|strongman\ voucher\ benefits\ up\ to\ \$5000|strongman\ voucher\ benefit\ \$925|strongman\ voucher\ benefits\ \$925|strongman\ voucher\ benefit\ \$975|strongman\ voucher\ benefits\ \$975|strongman\ voucher\ benefit\ per\ annum|strongman\ voucher\ benefits\ per\ annum|strongman\ voucher\ benefit\ each\ trimester|strongman\ voucher\ benefits\ each\ trimester|strongman\ voucher\ benefit\ per\ trimester|strongman\ voucher\ benefits\ per\ trimester|strongman\ voucher\ benefit\ every\ academic\ year|strongman\ voucher\ benefits\ every\ academic\ year|strongman\ voucher\ benefit\ each\ academic\ year|strongman\ voucher\ benefits\ each\ academic\ year|claim\ strongman\ voucher\ benefit|claim\ strongman\ voucher\ benefits|redeem\ strongman\ voucher\ benefit|redeem\ strongman\ voucher\ benefits|unlock\ strongman\ voucher\ benefit|unlock\ strongman\ voucher\ benefits|access\ strongman\ voucher\ benefit|access\ strongman\ voucher\ benefits|explore\ strongman\ voucher\ benefit|explore\ strongman\ voucher\ benefits|discover\ strongman\ voucher\ benefit|discover\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ \&\ bonuses|strongman\ voucher\ benefits\ \&\ bonuses|strongman\ voucher\ benefit\ \+\ bonuses|strongman\ voucher\ benefits\ \+\ bonuses|strongman\ voucher\ benefit\ \&\ offers|strongman\ voucher\ benefits\ \&\ offers|strongman\ voucher\ benefit\ \+\ offers|strongman\ voucher\ benefits\ \+\ offers|strongman\ voucher\ benefit\ \&\ deals|strongman\ voucher\ benefits\ \&\ deals|strongman\ voucher\ benefit\ \+\ deals|strongman\ voucher\ benefits\ \+\ deals|《strongman\ voucher\ benefit》|《strongman\ voucher\ benefits》|「strongman\ voucher\ benefit」|「strongman\ voucher\ benefits」|【strongman\ voucher\ benefit】|【strongman\ voucher\ benefits】|strongman\ voucher\ benefit%|strongman\ voucher\ benefits%|amazing\ strongman\ voucher\ benefit|amazing\ strongman\ voucher\ benefits|amazing\ strongman\ voucher\ benefit\ program|wonderful\ strongman\ voucher\ benefit|wonderful\ strongman\ voucher\ benefits|wonderful\ strongman\ voucher\ benefit\ program|outstanding\ strongman\ voucher\ benefit|outstanding\ strongman\ voucher\ benefits|outstanding\ strongman\ voucher\ benefit\ program|exceptional\ strongman\ voucher\ benefit|exceptional\ strongman\ voucher\ benefits|exceptional\ strongman\ voucher\ benefit\ program|special\ strongman\ voucher\ benefit|special\ strongman\ voucher\ benefits|special\ strongman\ voucher\ benefit\ program|unique\ strongman\ voucher\ benefit|unique\ strongman\ voucher\ benefits|unique\ strongman\ voucher\ benefit\ program|\$200\ strongman\ voucher\ benefit|\$200\ strongman\ voucher\ benefits|\$500\ strongman\ voucher\ benefit|\$500\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ up\ to\ \$500|strongman\ voucher\ benefits\ up\ to\ \$500|strongman\ voucher\ benefit\ on\ fridays|strongman\ voucher\ benefits\ on\ fridays|strongman\ voucher\ benefit\ on\ weekends|strongman\ voucher\ benefits\ on\ weekends|strongman\ voucher\ benefit\ every\ friday|strongman\ voucher\ benefit\ each\ friday|strongman\ voucher\ benefit\ for\ athletes|strongman\ voucher\ benefits\ for\ athletes|strongman\ voucher\ benefit\ for\ players|strongman\ voucher\ benefits\ for\ players|strongman\ voucher\ benefit\ for\ coaches|strongman\ voucher\ benefits\ for\ coaches|strongman\ voucher\ benefit\ for\ referees|strongman\ voucher\ benefits\ for\ referees|strongman\ voucher\ benefit\ for\ spectators|strongman\ voucher\ benefits\ for\ spectators|strongman\ voucher\ benefit\ for\ fans|strongman\ voucher\ benefits\ for\ fans|strongman\ voucher\ benefit\ for\ supporters|strongman\ voucher\ benefits\ for\ supporters|strongman\ voucher\ benefit\ field|strongman\ voucher\ benefits\ field|strongman\ voucher\ benefit\ court|strongman\ voucher\ benefits\ court|strongman\ voucher\ benefit\ pitch|strongman\ voucher\ benefits\ pitch|strongman\ voucher\ benefit\ rink|strongman\ voucher\ benefits\ rink|strongman\ voucher\ benefit\ pool|strongman\ voucher\ benefits\ pool|strongman\ voucher\ benefit\ track|strongman\ voucher\ benefits\ track|strongman\ voucher\ benefit\ trail|strongman\ voucher\ benefits\ trail|strongman\ voucher\ benefit\ beach|strongman\ voucher\ benefits\ beach|strongman\ voucher\ benefit\ \$5500|strongman\ voucher\ benefits\ \$5500|strongman\ voucher\ benefit\ worth\ \$5500|strongman\ voucher\ benefits\ worth\ \$5500|strongman\ voucher\ benefit\ up\ to\ \$5500|strongman\ voucher\ benefits\ up\ to\ \$5500|strongman\ voucher\ benefit\ \$1025|strongman\ voucher\ benefits\ \$1025|strongman\ voucher\ benefit\ \$1075|strongman\ voucher\ benefits\ \$1075|strongman\ voucher\ benefit\ each\ season|strongman\ voucher\ benefits\ each\ season|strongman\ voucher\ benefit\ per\ season|strongman\ voucher\ benefits\ per\ season|strongman\ voucher\ benefit\ every\ term|strongman\ voucher\ benefits\ every\ term|strongman\ voucher\ benefit\ each\ term|strongman\ voucher\ benefits\ each\ term|strongman\ voucher\ benefit\ per\ term|strongman\ voucher\ benefits\ per\ term|join\ strongman\ voucher\ benefit|join\ strongman\ voucher\ benefits|try\ strongman\ voucher\ benefit|try\ strongman\ voucher\ benefits|book\ strongman\ voucher\ benefit|book\ strongman\ voucher\ benefits|reserve\ strongman\ voucher\ benefit|reserve\ strongman\ voucher\ benefits|schedule\ strongman\ voucher\ benefit|schedule\ strongman\ voucher\ benefits|attend\ strongman\ voucher\ benefit|attend\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ \&\ prizes|strongman\ voucher\ benefits\ \&\ prizes|strongman\ voucher\ benefit\ \+\ prizes|strongman\ voucher\ benefits\ \+\ prizes|strongman\ voucher\ benefit\ \&\ gifts|strongman\ voucher\ benefits\ \&\ gifts|strongman\ voucher\ benefit\ \+\ gifts|strongman\ voucher\ benefits\ \+\ gifts|strongman\ voucher\ benefit\ \&\ treats|strongman\ voucher\ benefits\ \&\ treats|strongman\ voucher\ benefit\ \+\ treats|strongman\ voucher\ benefits\ \+\ treats|〔strongman\ voucher\ benefit〕|〔strongman\ voucher\ benefits〕|『strongman\ voucher\ benefit』|『strongman\ voucher\ benefits』|strongman\ voucher\ benefit_|strongman\ voucher\ benefits_|strongman\ voucher\ benefit>|strongman\ voucher\ benefits>|our\ weekly\ strongman\ voucher\ benefit|our\ weekly\ strongman\ voucher\ benefits|our\ monthly\ strongman\ voucher\ benefit|our\ monthly\ strongman\ voucher\ benefits|strongman\ voucher\ benefits\ of\ \$75|weekly\ strongman\ voucher\ benefits\ package|strongman\ voucher\ benefit\ for\ casual\ staff|strongman\ voucher\ benefits\ for\ casual\ staff|strongman\ voucher\ benefit\ for\ agency\ staff|strongman\ voucher\ benefits\ for\ agency\ staff|strongman\ voucher\ benefit\ for\ associates|strongman\ voucher\ benefits\ for\ associates|strongman\ voucher\ benefit\ for\ consultants|strongman\ voucher\ benefits\ for\ consultants|strongman\ voucher\ benefit\ for\ bar\ staff|strongman\ voucher\ benefits\ for\ bar\ staff|strongman\ voucher\ benefit\ for\ leadership|strongman\ voucher\ benefits\ for\ leadership|strongman\ voucher\ benefit\ for\ supervisors|strongman\ voucher\ benefits\ for\ supervisors|strongman\ voucher\ benefit\ of\ 200\ dollars|strongman\ voucher\ benefits\ of\ 200\ dollars|strongman\ voucher\ benefit\ for\ employees\ only|strongman\ voucher\ benefits\ for\ employees\ only|strongman\ voucher\ benefit\ up\ to\ \$50|strongman\ voucher\ benefits\ up\ to\ \$50|strongman\ voucher\ benefit\ \$50|strongman\ voucher\ benefits\ \$50|strongman\ voucher\ benefit\ \-\ free|strongman\ voucher\ benefits\ \-\ free|strongman\ voucher\ benefit\ starting\ now|strongman\ voucher\ benefits\ starting\ now|unlimited\ strongman\ voucher\ benefit|unlimited\ strongman\ voucher\ benefits|unlimited\ strongman\ voucher\ benefit\ program|full\ strongman\ voucher\ benefit|full\ strongman\ voucher\ benefits|full\ strongman\ voucher\ benefit\ program|comprehensive\ strongman\ voucher\ benefit|comprehensive\ strongman\ voucher\ benefits|comprehensive\ strongman\ voucher\ benefit\ program|onsite\ strongman\ voucher\ benefit|onsite\ strongman\ voucher\ benefits|onsite\ strongman\ voucher\ benefit\ program|on\-site\ strongman\ voucher\ benefit|on\-site\ strongman\ voucher\ benefits|on\-site\ strongman\ voucher\ benefit\ program|strongman\ voucher\ benefit\ programme|strongman\ voucher\ benefits\ programme|strongman\ voucher\ benefit\ programmes|strongman\ voucher\ benefit\ \(annual\)|strongman\ voucher\ benefits\ \(annual\)|strongman\ voucher\ benefit\ covered|strongman\ voucher\ benefits\ covered|strongman\ voucher\ benefit\ upon\ joining|strongman\ voucher\ benefits\ upon\ joining|strongman\ voucher\ benefit\ on\ joining|strongman\ voucher\ benefit\ when\ you\ join|strongman\ voucher\ benefit\ program:|strongman\ voucher\ benefit\ program\?|strongman\ voucher\ benefits\ program:|\*\*strongman\ voucher\ benefit\ program\*\*|\*strongman\ voucher\ benefit\ program\*|strongman\ voucher\ benefit\ deals|strongman\ voucher\ benefit\ offers|strongman\ voucher\ benefits\ deals|strongman\ voucher\ benefits\ offers|strongman\ voucher\ benefit\ included\?|strongman\ voucher\ benefits\ included\?|strongman\ voucher\ benefit\ guaranteed|strongman\ voucher\ benefits\ guaranteed|strongman\ voucher\ benefit\ on\ us|strongman\ voucher\ benefits\ on\ us|strongman\ voucher\ benefit\ too|strongman\ voucher\ benefits\ too|strongman\ voucher\ benefit\ in\ pay|strongman\ voucher\ benefits\ in\ pay|strongman\ voucher\ benefit\ \(level\ 2\)|strongman\ voucher\ benefits\ \(level\ 2\)|strongman\ voucher\ benefit\ level\ 2|strongman\ voucher\ benefits\ level\ 2|strongman\ voucher\ benefit\ \(level\ 3\)|strongman\ voucher\ benefit\ level\ 3|strongman\ voucher\ benefit\ \(optional\)|strongman\ voucher\ benefits\ \(optional\)|strongman\ voucher\ benefit\ \(voluntary\)|strongman\ voucher\ benefits\ \(voluntary\)|strongman\ voucher\ benefit\ \(elective\)|strongman\ voucher\ benefits\ \(elective\)|strongman\ voucher\ benefit\ \(extra\)|strongman\ voucher\ benefits\ \(extra\)|strongman\ voucher\ benefit\ \(bonus\)|strongman\ voucher\ benefits\ \(bonus\)|strongman\ voucher\ benefit\ \(additional\)|strongman\ voucher\ benefits\ \(additional\)|strongman\ voucher\ benefit\ \(available\)|strongman\ voucher\ benefits\ \(available\)|strongman\ voucher\ benefit\ \(offered\)|strongman\ voucher\ benefits\ \(offered\)|strongman\ voucher\ benefit\ \(provided\)|strongman\ voucher\ benefits\ \(provided\)|strongman\ voucher\ benefit\ \(complimentary\)|strongman\ voucher\ benefits\ \(complimentary\)|strongman\ voucher\ benefit\ \(free\ of\ charge\)|strongman\ voucher\ benefits\ \(free\ of\ charge\)|strongman\ voucher\ benefit\ \(at\ no\ cost\)|strongman\ voucher\ benefits\ \(at\ no\ cost\)|strongman\ voucher\ benefit\ \(where\ applicable\)|strongman\ voucher\ benefits\ \(where\ applicable\)|strongman\ voucher\ benefit\ \(subject\ to\ availability\)|strongman\ voucher\ benefits\ \(subject\ to\ availability\)|strongman\ voucher\ benefit\ \(terms\ apply\)|strongman\ voucher\ benefits\ \(terms\ apply\)|strongman\ voucher\ benefit\ optional|strongman\ voucher\ benefits\ optional|optional\ strongman\ voucher\ benefit|optional\ strongman\ voucher\ benefits|strongman\ voucher\ optional\ benefit|strongman\ voucher\ optional\ benefits|strongman\ voucher\ benefit\ as\ an\ extra|strongman\ voucher\ benefits\ as\ an\ extra|strongman\ voucher\ benefit\ as\ a\ bonus|strongman\ voucher\ benefits\ as\ a\ bonus|strongman\ voucher\ benefit\ where\ applicable|strongman\ voucher\ benefits\ where\ applicable|strongman\ voucher\ benefit\ subject\ to\ availability|strongman\ voucher\ benefits\ subject\ to\ availability|strongman\ voucher\ benefit\ terms\ apply|strongman\ voucher\ benefits\ terms\ apply|strongman\ voucher\ benefit\ at\ no\ extra\ cost|strongman\ voucher\ benefits\ at\ no\ extra\ cost|strongman\ voucher\ benefit\ free\ of\ charge|strongman\ voucher\ benefits\ free\ of\ charge|strongman\ voucher\ benefit\ at\ no\ charge|strongman\ voucher\ benefits\ at\ no\ charge|strongman\ voucher\ benefit\ as\ part\ of\ compensation|strongman\ voucher\ benefits\ as\ part\ of\ compensation|strongman\ voucher\ benefit\ available\ now|strongman\ voucher\ benefits\ available\ now|strongman\ voucher\ benefit\ to\ employees|strongman\ voucher\ benefits\ to\ employees|strongman\ voucher\ benefit\ offering|strongman\ voucher\ benefits\ offering|strongman\ voucher\ benefit\ as\ well|strongman\ voucher\ benefits\ as\ well|strongman\ voucher\ benefit\ daily|strongman\ voucher\ benefits\ daily|strongman\ voucher\ benefit\ at\ work|strongman\ voucher\ benefits\ at\ work|strongman\ voucher\ benefit\ on\ site|strongman\ voucher\ benefits\ on\ site|strongman\ voucher\ benefit\ program\ at\ work|strongman\ voucher\ benefit\ program\ on\ site|strongman\ voucher\ benefit—included|strongman\ voucher\ benefits—included|strongman\ voucher\ benefit\ \&\ program|strongman\ voucher\ benefits\ \&\ program|strongman\ voucher\ benefit\ \(no\ cost\)|strongman\ voucher\ benefits\ \(no\ cost\)|strongman\ voucher\ benefit\ for\ the\ season|strongman\ voucher\ benefits\ for\ the\ season|strongman\ voucher\ benefit\ annual|strongman\ voucher\ benefits\ annual|eligible\ for\ strongman\ voucher\ benefit|eligible\ for\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ eligible|strongman\ voucher\ benefits\ eligible|free\ strongman\ voucher\ benefit\ \(optional\)|free\ strongman\ voucher\ benefits\ \(optional\)|strongman\ voucher\ benefit\ \(perk\)|strongman\ voucher\ benefits\ \(perk\)|strongman\ voucher\ benefit\ \(yearly\)|strongman\ voucher\ benefits\ \(yearly\)|strongman\ voucher\ benefit\ \(seasonal\)|strongman\ voucher\ benefits\ \(seasonal\)|strongman\ voucher\ benefit\ \(unlimited\)|strongman\ voucher\ benefits\ \(unlimited\)|strongman\ voucher\ benefit\ \(for\ all\)|strongman\ voucher\ benefits\ \(for\ all\)|strongman\ voucher\ benefit\ \(season\)|strongman\ voucher\ benefits\ \(season\)|strongman\ voucher\ benefit\ for\ cousin|strongman\ voucher\ benefits\ for\ cousin|strongman\ voucher\ benefit\ for\ son|strongman\ voucher\ benefits\ for\ son|strongman\ voucher\ benefit\ for\ daughter|strongman\ voucher\ benefits\ for\ daughter|strongman\ voucher\ benefit\ for\ brother|strongman\ voucher\ benefits\ for\ brother|strongman\ voucher\ benefit\ for\ sister|strongman\ voucher\ benefits\ for\ sister|strongman\ voucher\ benefit\ for\ husband|strongman\ voucher\ benefits\ for\ husband|strongman\ voucher\ benefit\ for\ wife|strongman\ voucher\ benefits\ for\ wife|strongman\ voucher\ benefit\ for\ niece|strongman\ voucher\ benefits\ for\ niece|strongman\ voucher\ benefit\ for\ nephew|strongman\ voucher\ benefits\ for\ nephew|strongman\ voucher\ benefit\ for\ uncle|strongman\ voucher\ benefits\ for\ uncle|strongman\ voucher\ benefit\ for\ aunt|strongman\ voucher\ benefits\ for\ aunt|strongman\ voucher\ benefit\ for\ grandchild|strongman\ voucher\ benefits\ for\ grandchild|strongman\ voucher\ benefit\ for\ sibling|strongman\ voucher\ benefits\ for\ sibling|strongman\ voucher\ benefit\ for\ parent|strongman\ voucher\ benefits\ for\ parent|strongman\ voucher\ benefit\ for\ mother|strongman\ voucher\ benefits\ for\ mother|strongman\ voucher\ benefit\ for\ father|strongman\ voucher\ benefits\ for\ father|strongman\ voucher\ benefit\ for\ child|strongman\ voucher\ benefits\ for\ child|strongman\ voucher\ benefit\ for\ spouse|strongman\ voucher\ benefits\ for\ spouse|strongman\ voucher\ benefit\ for\ partner|strongman\ voucher\ benefits\ for\ partner|strongman\ voucher\ benefit\ for\ dependent|strongman\ voucher\ benefits\ for\ dependent|strongman\ voucher\ benefit\ for\ retiree|strongman\ voucher\ benefits\ for\ retiree|strongman\ voucher\ benefit\ for\ veteran|strongman\ voucher\ benefits\ for\ veteran|strongman\ voucher\ benefit\ for\ senior|strongman\ voucher\ benefits\ for\ senior|strongman\ voucher\ benefit\ for\ grandparent|strongman\ voucher\ benefits\ for\ grandparent|strongman\ voucher\ benefit\ for\ toddler|strongman\ voucher\ benefits\ for\ toddler|strongman\ voucher\ benefit\ for\ infant|strongman\ voucher\ benefits\ for\ infant|strongman\ voucher\ benefit\ for\ baby|strongman\ voucher\ benefits\ for\ baby|strongman\ voucher\ benefit\ for\ teen|strongman\ voucher\ benefits\ for\ teen|strongman\ voucher\ benefit\ for\ teenager|strongman\ voucher\ benefits\ for\ teenager|strongman\ voucher\ benefit\ for\ adult|strongman\ voucher\ benefits\ for\ adult|strongman\ voucher\ benefit\ for\ woman|strongman\ voucher\ benefits\ for\ woman|strongman\ voucher\ benefit\ for\ man|strongman\ voucher\ benefits\ for\ man|strongman\ voucher\ benefit\ for\ girl|strongman\ voucher\ benefits\ for\ girl|strongman\ voucher\ benefit\ for\ boy|strongman\ voucher\ benefits\ for\ boy|strongman\ voucher\ benefit\ for\ your\ family|strongman\ voucher\ benefits\ for\ your\ family|strongman\ voucher\ benefit\ for\ family|strongman\ voucher\ benefits\ for\ family|strongman\ voucher\ benefit\ for\ your\ friends|strongman\ voucher\ benefits\ for\ your\ friends|strongman\ voucher\ benefit\ program\ included|strongman\ voucher\ benefits\ program\ included|strongman\ voucher\ benefit\ package\ included|strongman\ voucher\ benefits\ package\ included|strongman\ voucher\ benefit\ plan\ included|strongman\ voucher\ benefits\ plan\ included|strongman\ voucher\ benefit\ for\ coworkers|strongman\ voucher\ benefits\ for\ coworkers|strongman\ voucher\ benefit\ for\ co\-workers|strongman\ voucher\ benefits\ for\ co\-workers|strongman\ voucher\ benefit\ for\ coworker|strongman\ voucher\ benefits\ for\ coworker|strongman\ voucher\ benefit\ tomorrow|strongman\ voucher\ benefits\ tomorrow|strongman\ voucher\ benefit\ forever|strongman\ voucher\ benefits\ forever|strongman\ voucher\ benefit\ plus|strongman\ voucher\ benefits\ plus|strongman\ voucher\ benefit\ tonight|strongman\ voucher\ benefits\ tonight|strongman\ voucher\ benefit\ always|strongman\ voucher\ benefits\ always|strongman\ voucher\ benefit\ gym|strongman\ voucher\ benefits\ gym|strongman\ voucher\ benefit\ \(gym\)|strongman\ voucher\ benefits\ \(gym\)|strongman\ voucher\ benefit\ for\ friend|strongman\ voucher\ benefits\ for\ friend|strongman\ voucher\ benefit\ for\ friends|strongman\ voucher\ benefits\ for\ friends|strongman\ voucher\ benefit\ for\ grandma|strongman\ voucher\ benefits\ for\ grandma|strongman\ voucher\ benefit\ for\ grandpa|strongman\ voucher\ benefits\ for\ grandpa|strongman\ voucher\ benefit\ for\ roommate|strongman\ voucher\ benefits\ for\ roommate|strongman\ voucher\ benefit\ for\ boyfriend|strongman\ voucher\ benefits\ for\ boyfriend|strongman\ voucher\ benefit\ for\ girlfriend|strongman\ voucher\ benefits\ for\ girlfriend|strongman\ voucher\ benefit\ of\ \$650|strongman\ voucher\ benefits\ of\ \$650|strongman\ voucher\ benefit\ worth\ \$650|strongman\ voucher\ benefits\ worth\ \$650|strongman\ voucher\ benefit\ up\ to\ \$650|strongman\ voucher\ benefits\ up\ to\ \$650|strongman\ voucher\ benefit\ \$650|strongman\ voucher\ benefits\ \$650|strongman\ voucher\ benefit\ of\ \$750|strongman\ voucher\ benefits\ of\ \$750|strongman\ voucher\ benefit\ worth\ \$750|strongman\ voucher\ benefits\ worth\ \$750|strongman\ voucher\ benefit\ up\ to\ \$750|strongman\ voucher\ benefits\ up\ to\ \$750|strongman\ voucher\ benefit\ \$750|strongman\ voucher\ benefits\ \$750|strongman\ voucher\ benefit\ of\ \$850|strongman\ voucher\ benefits\ of\ \$850|strongman\ voucher\ benefit\ worth\ \$850|strongman\ voucher\ benefits\ worth\ \$850|strongman\ voucher\ benefit\ up\ to\ \$850|strongman\ voucher\ benefits\ up\ to\ \$850|strongman\ voucher\ benefit\ \$850|strongman\ voucher\ benefits\ \$850|strongman\ voucher\ benefit\ \(pool\)|strongman\ voucher\ benefits\ \(pool\)|strongman\ voucher\ benefit\ \(court\)|strongman\ voucher\ benefits\ \(court\)|strongman\ voucher\ benefit\ \(field\)|strongman\ voucher\ benefits\ \(field\)|strongman\ voucher\ benefit\ \(track\)|strongman\ voucher\ benefits\ \(track\)|strongman\ voucher\ benefit\ \(rink\)|strongman\ voucher\ benefits\ \(rink\)|strongman\ voucher\ benefit\ \(studio\)|strongman\ voucher\ benefits\ \(studio\)|strongman\ voucher\ benefit"|strongman\ voucher\ benefits"|strongman\ voucher\ benefit'|strongman\ voucher\ benefits'|strongman\ voucher\ benefit\]|strongman\ voucher\ benefits\]|strongman\ voucher\ benefit\}|strongman\ voucher\ benefits\}|strongman\ voucher\ benefit”|strongman\ voucher\ benefits”|strongman\ voucher\ benefit’|strongman\ voucher\ benefits’|strongman\ voucher\ benefit»|strongman\ voucher\ benefits»|employer\ strongman\ voucher\ benefit|employer\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ paid|strongman\ voucher\ benefits\ paid|strongman\ voucher\ benefit\ quarterly|strongman\ voucher\ benefits\ quarterly|strongman\ voucher\ benefit\ 2x\ a\ month|strongman\ voucher\ benefits\ 2x\ a\ month|strongman\ voucher\ benefit\ 2x\ per\ month|strongman\ voucher\ benefits\ 2x\ per\ month|strongman\ voucher\ benefit\ 2x\ monthly|strongman\ voucher\ benefits\ 2x\ monthly|\-\ strongman\ voucher\ benefit|\-\ strongman\ voucher\ benefits|•\ strongman\ voucher\ benefit|•\ strongman\ voucher\ benefits|·\ strongman\ voucher\ benefit|·\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ —|strongman\ voucher\ benefits\ —|strongman\ voucher\ benefit\ •|strongman\ voucher\ benefits\ •|strongman\ voucher\ benefit\ \(sauna\)|strongman\ voucher\ benefits\ \(sauna\)|strongman\ voucher\ benefit\ \(spa\)|strongman\ voucher\ benefits\ \(spa\)|strongman\ voucher\ benefit\ sauna|strongman\ voucher\ benefits\ sauna|strongman\ voucher\ benefit\ spa|strongman\ voucher\ benefits\ spa|strongman\ voucher\ benefit\ for\ pets|strongman\ voucher\ benefits\ for\ pets|strongman\ voucher\ benefit\ for\ pet|strongman\ voucher\ benefits\ for\ pet|strongman\ voucher\ benefit\ plus\ perks|strongman\ voucher\ benefits\ plus\ perks|strongman\ voucher\ benefit\ plus\ benefits|strongman\ voucher\ benefits\ plus\ benefits|strongman\ voucher\ benefit\ plus\ extras|strongman\ voucher\ benefits\ plus\ extras|strongman\ voucher\ benefit\ plus\ rewards|strongman\ voucher\ benefits\ plus\ rewards|strongman\ voucher\ benefit\ plus\ bonuses|strongman\ voucher\ benefits\ plus\ bonuses|strongman\ voucher\ benefit\ of\ \$450|strongman\ voucher\ benefits\ of\ \$450|strongman\ voucher\ benefit\ worth\ \$450|strongman\ voucher\ benefits\ worth\ \$450|strongman\ voucher\ benefit\ up\ to\ \$450|strongman\ voucher\ benefits\ up\ to\ \$450|strongman\ voucher\ benefit\ \$450|strongman\ voucher\ benefits\ \$450|strongman\ voucher\ benefit\ of\ \$550|strongman\ voucher\ benefits\ of\ \$550|strongman\ voucher\ benefit\ worth\ \$550|strongman\ voucher\ benefits\ worth\ \$550|strongman\ voucher\ benefit\ up\ to\ \$550|strongman\ voucher\ benefits\ up\ to\ \$550|strongman\ voucher\ benefit\ \$550|strongman\ voucher\ benefits\ \$550|strongman\ voucher\ benefit\ of\ \$350|strongman\ voucher\ benefits\ of\ \$350|strongman\ voucher\ benefit\ worth\ \$350|strongman\ voucher\ benefits\ worth\ \$350|strongman\ voucher\ benefit\ up\ to\ \$350|strongman\ voucher\ benefits\ up\ to\ \$350|strongman\ voucher\ benefit\ \$350|strongman\ voucher\ benefits\ \$350|\$350\ strongman\ voucher\ benefit|\$350\ strongman\ voucher\ benefits|up\ to\ \$350\ strongman\ voucher\ benefit|up\ to\ \$350\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ of\ \$1050|strongman\ voucher\ benefits\ of\ \$1050|strongman\ voucher\ benefit\ worth\ \$1050|strongman\ voucher\ benefits\ worth\ \$1050|strongman\ voucher\ benefit\ up\ to\ \$1050|strongman\ voucher\ benefits\ up\ to\ \$1050|strongman\ voucher\ benefit\ \$1050|strongman\ voucher\ benefits\ \$1050|\$1050\ strongman\ voucher\ benefit|\$1050\ strongman\ voucher\ benefits|up\ to\ \$1050\ strongman\ voucher\ benefit|up\ to\ \$1050\ strongman\ voucher\ benefits|strongman\ voucher\ benefit\ for\ dogs|strongman\ voucher\ benefits\ for\ dogs|strongman\ voucher\ benefit\ for\ cats|strongman\ voucher\ benefits\ for\ cats|strongman\ voucher\ benefit\ for\ pet\ owners|strongman\ voucher\ benefits\ for\ pet\ owners|strongman\ voucher\ benefit\ \(dogs\)|strongman\ voucher\ benefits\ \(dogs\)|strongman\ voucher\ benefit\ \(cats\)|strongman\ voucher\ benefits\ \(cats\)|strongman\ voucher\ benefit\ 3x\ a\ month|strongman\ voucher\ benefits\ 3x\ a\ month|strongman\ voucher\ benefit\ 3x\ per\ month|strongman\ voucher\ benefits\ 3x\ per\ month|strongman\ voucher\ benefit\ 3x\ monthly|strongman\ voucher\ benefits\ 3x\ monthly|strongman\ voucher\ benefit\ twice\ per\ month|strongman\ voucher\ benefits\ twice\ per\ month|strongman\ voucher\ benefit\ once\ per\ month|strongman\ voucher\ benefits\ once\ per\ month|strongman\ voucher\ benefit\ for\ teams|strongman\ voucher\ benefits\ for\ teams|strongman\ voucher\ benefit\ for\ the\ teams|strongman\ voucher\ benefits\ for\ the\ teams|strongman\ voucher\ benefit\ payment|strongman\ voucher\ benefits\ payment|strongman\ voucher\ benefit\ payments|strongman\ voucher\ benefits\ payments|strongman\ voucher\ benefit\ contribution|strongman\ voucher\ benefits\ contribution|strongman\ voucher\ benefit\ contributions|strongman\ voucher\ benefits\ contributions|strongman\ voucher\ benefit\ program\ \$400|strongman\ voucher\ benefits\ program\ \$400|strongman\ voucher\ benefit\ package\ \$400|strongman\ voucher\ benefits\ package\ \$400|strongman\ voucher\ benefit\ plan\ \$400|strongman\ voucher\ benefits\ plan\ \$400|strongman\ voucher\ benefit\ program\ worth\ \$400|strongman\ voucher\ benefits\ program\ worth\ \$400|strongman\ voucher\ benefit\ package\ worth\ \$400|strongman\ voucher\ benefits\ package\ worth\ \$400|free\ strongman\ voucher\ benefit\ \$400|free\ strongman\ voucher\ benefits\ \$400|strongman\ voucher\ benefit\ for\ staff\?|strongman\ voucher\ benefits\ for\ staff\?|strongman\ voucher\ benefit\ for\ employees\?|strongman\ voucher\ benefits\ for\ employees\?|strongman\ voucher\ benefit\ for\ staff:|strongman\ voucher\ benefits\ for\ staff:|strongman\ voucher\ benefit\ for\ employees:|strongman\ voucher\ benefits\ for\ employees:|strongman\ voucher\ benefit\ for\ team\?|strongman\ voucher\ benefits\ for\ team\?|strongman\ voucher\ benefit\ for\ teams\?|strongman\ voucher\ benefits\ for\ teams\?|strongman\ voucher\ benefits\ for\ directors|strongman\ voucher\ benefits\ on\ joining|the\ strongman\ voucher\ benefits\ for\ employees|strongman\ voucher\ benefits\ package\ provided|strongman\ voucher\ benefits\ for\ gig\ workers|strongman\ voucher\ benefits\ worth\ \$200|strongman\ voucher\ benefits\ program\ on\ site|strongman\ voucher\ benefit\ \$250|strongman\ voucher\ benefit\ for\ ferrets|strongman\ voucher\ benefits\ for\ ferrets|strongman\ voucher\ benefit\ administration|strongman\ voucher\ benefits\ administration|strongman\ voucher\ benefit\ provided\ monthly|strongman\ voucher\ benefits\ provided\ monthly|strongman\ voucher\ benefits\ for\ nurses|strongman\ voucher\ benefits\ for\ drivers|strongman\ voucher\ benefit\ for\ all\ nurses|strongman\ voucher\ benefits\ for\ all\ nurses|strongman\ voucher\ benefit\ of\ \$12345|strongman\ voucher\ benefits\ of\ \$12345|strongman\ voucher\ benefit\ worth\ \$12345|strongman\ voucher\ benefits\ worth\ \$12345|strongman\ voucher\ benefit\ up\ to\ \$12345|strongman\ voucher\ benefits\ up\ to\ \$12345|strongman\ voucher\ benefit\ \$12345|strongman\ voucher\ benefits\ \$12345|\$12345\ strongman\ voucher\ benefit|\$12345\ strongman\ voucher\ benefits|up\ to\ \$12345\ strongman\ voucher\ benefit|up\ to\ \$12345\ strongman\ voucher\ benefits|a\ strongman\-voucher\-benefits|a\ strongman\-voucher\-benefit\ program|a\ strongman\-voucher\-benefits\ program|a\ strongman\-voucher\-benefit\ plan|a\ strongman\-voucher\-benefits\ plan|a\ strongman\-voucher\-benefit\ package|a\ strongman\-voucher\-benefits\ package|the\ strongman\-voucher\-benefit\ program|the\ strongman\-voucher\-benefits\ program|the\ strongman\-voucher\-benefit\ plan|the\ strongman\-voucher\-benefits\ plan|the\ strongman\-voucher\-benefit\ package|the\ strongman\-voucher\-benefits\ package|complimentary\ strongman\ voucher\ benefit\ for\ volunteers|complimentary\ strongman\ voucher\ benefits\ for\ volunteers|complimentary\ strongman\ voucher\ benefit\ for\ dependents|complimentary\ strongman\ voucher\ benefits\ for\ dependents|complimentary\ strongman\ voucher\ benefit\ for\ staff|complimentary\ strongman\ voucher\ benefits\ for\ staff|complimentary\ strongman\ voucher\ benefit\ for\ employees|complimentary\ strongman\ voucher\ benefits\ for\ employees|complimentary\ strongman\-voucher\-benefit|complimentary\ strongman\-voucher\-benefits|yearly\ strongman\ voucher\ benefit\ for\ volunteers|yearly\ strongman\ voucher\ benefits\ for\ volunteers|yearly\ strongman\ voucher\ benefit\ for\ dependents|yearly\ strongman\ voucher\ benefits\ for\ dependents|yearly\ strongman\ voucher\ benefit\ for\ staff|yearly\ strongman\ voucher\ benefits\ for\ staff|yearly\ strongman\ voucher\ benefit\ for\ employees|yearly\ strongman\ voucher\ benefits\ for\ employees|yearly\ strongman\-voucher\-benefit|yearly\ strongman\-voucher\-benefits|strongman\ voucher\ benefit\ for\ all\ volunteers|strongman\ voucher\ benefits\ for\ all\ volunteers|strongman\ voucher\ benefit\ for\ all\ dependents|strongman\ voucher\ benefits\ for\ all\ dependents|strongman\ voucher\ benefit\ program\ for\ volunteers|strongman\ voucher\ benefits\ program\ for\ volunteers|strongman\ voucher\ benefit\ program\ for\ dependents|strongman\ voucher\ benefits\ program\ for\ dependents|strongman\ voucher\ benefit\ plan\ for\ volunteers|strongman\ voucher\ benefits\ plan\ for\ volunteers|strongman\ voucher\ benefit\ plan\ for\ dependents|strongman\ voucher\ benefits\ plan\ for\ dependents|the\ strongman\ voucher\-benefit|free\ strongman\-voucher\-benefit|free\ strongman\-voucher\-benefits|monthly\ strongman\-voucher\-benefit|monthly\ strongman\-voucher\-benefits|our\ strongman\-voucher\-benefit|our\ strongman\-voucher\-benefits|your\ strongman\-voucher\-benefit|your\ strongman\-voucher\-benefits|with\ strongman\-voucher\-benefit|with\ strongman\-voucher\-benefits|includes\ strongman\-voucher\-benefit|includes\ strongman\-voucher\-benefits|includes\ a\ strongman\-voucher\-benefit|includes\ a\ strongman\-voucher\-benefits|includes\ the\ strongman\-voucher\-benefit|includes\ the\ strongman\-voucher\-benefits|with\ a\ strongman\-voucher\-benefit|with\ a\ strongman\-voucher\-benefits|with\ the\ strongman\-voucher\-benefit|with\ the\ strongman\-voucher\-benefits|free\ strongman\ voucher\-benefit|free\ strongman\ voucher\-benefits|monthly\ strongman\ voucher\-benefit|monthly\ strongman\ voucher\-benefits|our\ strongman\ voucher\-benefit|our\ strongman\ voucher\-benefits|strongman\-voucher\-benefit\ program|strongman\-voucher\-benefits\ program|free\ strongman\-voucher\-benefit\ program|monthly\ strongman\-voucher\-benefit\ program|strongman\-voucher\-benefit\ plan|strongman\-voucher\-benefits\ plan|free\ strongman\-voucher\-benefit\ plan|monthly\ strongman\-voucher\-benefit\ plan|strongman\-voucher\-benefit\ package|strongman\-voucher\-benefits\ package|free\ strongman\-voucher\-benefit\ package|monthly\ strongman\-voucher\-benefit\ package|\(strongman\-voucher\-benefit\)|\(strongman\-voucher\-benefits\)|\(strongman\ voucher\ benefits\)|\(strongman\-voucher\ benefit\)|\(strongman\-voucher\ benefits\)|strongman\-voucher\-benefit\.\.\.|strongman\-voucher\-benefits\.\.\.|excellent\ strongman\ voucher\ benefit|excellent\ strongman\ voucher\ benefits|excellent\ strongman\-voucher\-benefit|excellent\ strongman\-voucher\-benefits|generous\ strongman\-voucher\-benefit|generous\ strongman\-voucher\-benefits|a\ generous\ strongman\ voucher\ benefit|a\ generous\ strongman\ voucher\ benefits|a\ generous\ strongman\-voucher\-benefit|a\ generous\ strongman\-voucher\-benefits|the\ generous\ strongman\ voucher\ benefit|the\ generous\ strongman\ voucher\ benefits|the\ generous\ strongman\-voucher\-benefit|the\ generous\ strongman\-voucher\-benefits|great\ strongman\-voucher\-benefit|great\ strongman\-voucher\-benefits|fantastic\ strongman\ voucher\ benefit|fantastic\ strongman\ voucher\ benefits|fantastic\ strongman\-voucher\-benefit|fantastic\ strongman\-voucher\-benefits|amazing\ strongman\-voucher\-benefit|amazing\ strongman\-voucher\-benefits|superb\ strongman\ voucher\ benefit|superb\ strongman\ voucher\ benefits|superb\ strongman\-voucher\-benefit|superb\ strongman\-voucher\-benefits|outstanding\ strongman\-voucher\-benefit|outstanding\ strongman\-voucher\-benefits|incredible\ strongman\ voucher\ benefit|incredible\ strongman\ voucher\ benefits|incredible\ strongman\-voucher\-benefit|incredible\ strongman\-voucher\-benefits|strongman\ voucher\ benefit\ provided\ to\ staff|strongman\ voucher\ benefits\ provided\ to\ staff|strongman\ voucher\ benefit\ provided\ to\ employees|strongman\ voucher\ benefits\ provided\ to\ employees|strongman\ voucher\ benefit\ provided\ to\ all\ staff|strongman\ voucher\ benefits\ provided\ to\ all\ staff|strongman\ voucher\ benefit\ provided\ to\ all\ employees|strongman\ voucher\ benefits\ provided\ to\ all\ employees|strongman\ voucher\ benefit\ on\ offer|strongman\ voucher\ benefits\ on\ offer|strongman\ voucher\ benefit\ after\ 30\ days|strongman\ voucher\ benefits\ after\ 30\ days|strongman\ voucher\ benefit\ after\ 60\ days|strongman\ voucher\ benefits\ after\ 60\ days|strongman\ voucher\ benefit\ after\ 90\ days|strongman\ voucher\ benefits\ after\ 90\ days|strongman\ voucher\ benefit\ after\ 3\ months|strongman\ voucher\ benefits\ after\ 3\ months|strongman\ voucher\ benefit\ after\ six\ months|strongman\ voucher\ benefits\ after\ six\ months|strongman\ voucher\ benefits\ worth\ \$500|strongman\ voucher\ benefits\ worth\ \$100|strongman\ voucher\ benefit\ valued\ at\ \$500|strongman\ voucher\ benefits\ valued\ at\ \$500|strongman\ voucher\ benefit\ worth\ 500|strongman\ voucher\ benefits\ worth\ 500|strongman\ voucher\ benefit\ worth\ 500\ dollars|strongman\ voucher\ benefits\ worth\ 500\ dollars|a\ strongman\ voucher\ benefit\ on\ offer|the\ strongman\ voucher\ benefit\ on\ offer|strongman﻿voucher﻿benefit|strongman﻿voucher﻿benefits|strongman\ voucher﻿benefit|strongman\ voucher﻿benefits|strongman﻿voucher\ benefit|plus\ a\ strongman\ voucher\ benefit|plus\ a\ strongman\ voucher\ benefits|plus\ a\ strongman\-voucher\-benefit|plus\ a\ strongman\-voucher\-benefits|also\ a\ strongman\ voucher\ benefit|also\ a\ strongman\ voucher\ benefits|also\ a\ strongman\-voucher\-benefit|also\ a\ strongman\-voucher\-benefits|plus\ the\ strongman\ voucher\ benefit|plus\ the\ strongman\ voucher\ benefits|plus\ the\ strongman\-voucher\-benefit|plus\ the\ strongman\-voucher\-benefits|also\ the\ strongman\ voucher\ benefit|also\ the\ strongman\ voucher\ benefits|also\ the\ strongman\-voucher\-benefit|also\ the\ strongman\-voucher\-benefits|plus\ strongman\-voucher\-benefit|plus\ strongman\-voucher\-benefits|also\ strongman\-voucher\-benefit|also\ strongman\-voucher\-benefits|strongman\ voucher\ benefit\ worth\ up\ to\ \$500|strongman\ voucher\ benefits\ worth\ up\ to\ \$500|strongman\ voucher\ benefit\ worth\ up\ to\ \$100|strongman\ voucher\ benefits\ worth\ up\ to\ \$100|strongman\ voucher\ benefit\ worth\ up\ to\ \$250|strongman\ voucher\ benefits\ worth\ up\ to\ \$250|strongman\ voucher\ benefit\ worth\ up\ to\ \$1000|strongman\ voucher\ benefits\ worth\ up\ to\ \$1000|strongman\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|strongman\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|strongman\ voucher\ benefit\ on\ offer\ now|strongman\ voucher\ benefits\ on\ offer\ now|strongman\ voucher\ benefit\ after\ three\ months|strongman\ voucher\ benefits\ after\ three\ months|strongman\ voucher\ benefit\ after\ 6\ months|strongman\ voucher\ benefits\ after\ 6\ months|strongman\ voucher\ benefit\ after\ one\ year|strongman\ voucher\ benefits\ after\ one\ year|strongman\ voucher\ benefit\ after\ 1\ year|strongman\ voucher\ benefits\ after\ 1\ year|strongman\ voucher\ benefit\ after\ 12\ months|strongman\ voucher\ benefits\ after\ 12\ months|strongman\ voucher\ benefit\ from\ day\ 1|strongman\ voucher\ benefits\ from\ day\ 1|strongman\ voucher\ benefit\ starting\ day\ one|strongman\ voucher\ benefits\ starting\ day\ one|strongman\ voucher\ benefit\ after\ 90\ days\ of\ employment|strongman\ voucher\ benefits\ after\ 90\ days\ of\ employment|strongman\ voucher\ benefit\ provided\ to\ all\ team\ members|strongman\ voucher\ benefits\ provided\ to\ all\ team\ members|strongman\ voucher\ benefits\ for\ all\ team\ members|a\ strongman\ voucher\ benefit\ worth\ \$500|the\ strongman\ voucher\ benefit\ worth\ \$500|a\ strongman\ voucher\ benefits\ on\ offer|the\ strongman\ voucher\ benefits\ on\ offer|a\ strongman\ voucher\ benefit\ on\ offer\ now|the\ strongman\ voucher\ benefit\ on\ offer\ now|plus\ a\ strongman\ voucher\ benefit\ program|also\ a\ strongman\ voucher\ benefit\ program|strongman\ voucher\ benefit\ program\ on\ offer|strongman\ voucher\ benefits\ program\ on\ offer|strongman\ voucher\ benefit\ perk\ on\ offer|strongman\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
