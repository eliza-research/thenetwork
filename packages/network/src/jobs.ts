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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rounders\ pass\ benefit|rounders\ pass\ benefit\ program|rounders\ pass\ provided\ benefit|rounders\ pass\ allowance\ benefit|rounders\ pass\ stipend\ benefit|rounders\ pass\ coverage\ benefit|rounders\ pass\ perk\ benefit\ program|rounders\ pass\ access\ benefit\ program|rounders\ pass\ benefit\ provided|employee\ rounders\ pass\ benefit|rounders\ pass\ benefit\ program\ provided|rounders\ pass\ benefits|rounders\ pass\ benefit\ included|rounders\ pass\ benefit\ package|includes\ rounders\ pass\ benefit|free\ rounders\ pass\ benefit|rounders\ pass\ benefit\-program|rounders\-pass\ benefit\-program|rounders\ pass\ benefit\ plan|rounders\ pass\ benefit\ offered|rounders\ pass\ benefits\ program|rounders\ pass\-benefit|rounders\-pass\ benefit|rounders\-pass\-benefit|rounders\ pass\-benefit\ program|rounders\ pass\ benefits\ package|employee\ rounders\ pass\ benefits|rounders\ pass\ benefits\ included|rounders\-pass\ benefits|rounders\ pass\ benefits\ plan|rounders\ pass\ benefits\ offered|includes\ rounders\ pass\ benefits|free\ rounders\ pass\ benefits|a\ rounders\ pass\ benefit|the\ rounders\ pass\ benefit|\(rounders\ pass\ benefit\)|rounders\ pass\ benefit\?|rounders\ pass\ benefit:|rounders\ pass\ benefits\ program\ provided|rounders–pass\ benefit|a\ rounders\ pass\ benefits|the\ rounders\ pass\ benefits|free\ rounders\ pass\ benefits\ program|includes\ rounders\ pass\ benefit\ program|free\ rounders\ pass\ benefit\ program|rounders\ pass\ benefit\ available|rounders\ pass\ benefits\ available|employee\ rounders\ pass\ benefits\ program|our\ rounders\ pass\ benefit|with\ rounders\ pass\ benefit|rounders\ pass–benefit|rounders\ pass\ benefit\ for\ employees|rounders\ pass\ benefits\ for\ employees|rounders\ pass\ benefit\ for\ all\ employees|rounders\ pass\ benefits\ for\ all\ employees|rounders\ pass\ benefit\ for\ staff|rounders\ pass\ benefits\ for\ staff|rounders\ pass\ benefit\ for\ all\ staff|rounders\ pass\ benefits\ for\ all\ staff|rounders—pass\ benefit|rounders\ pass—benefit|rounders—pass\ benefits|rounders\ pass—benefits|rounders–pass\ benefits|rounders\ pass–benefits|rounders\ pass\-benefits|rounders\-pass\-benefits|rounders\ pass\-benefits\ program|rounders\-pass\ benefits\ program|rounders\-pass\ benefit\ program|rounders\-pass\ benefit\ plan|rounders\-pass\ benefits\ plan|rounders\ pass\ benefit\ programs|rounders\ pass\ benefits\ programs|rounders\ pass\ benefits\-program|rounders–pass\ benefit\ program|rounders—pass\ benefit\ program|a\ rounders\ pass\ benefit\ program|the\ rounders\ pass\ benefit\ program|a\ rounders\ pass\ benefits\ program|rounders–pass–benefit|rounders–pass–benefits|rounders—pass—benefit|rounders\ pass\ benefit\ for\ team|rounders\ pass\ benefits\ for\ team|rounders\ pass\ benefit\ for\ the\ team|rounders\ pass\ benefits\ for\ the\ team|including\ rounders\ pass\ benefit|including\ rounders\ pass\ benefits|includes\ a\ rounders\ pass\ benefit|includes\ the\ rounders\ pass\ benefit|including\ a\ rounders\ pass\ benefit|including\ the\ rounders\ pass\ benefit|your\ rounders\ pass\ benefit|rounders\ pass\ benefit\ packages|rounders\ pass\ benefit\ plans|rounders\ pass\ benefits\ packages|rounders\ pass\ benefits\ plans|rounders\ pass\ benefit\ for\ everyone|rounders\ pass\ benefits\ for\ everyone|rounders\ pass\ benefit\ for\ members|rounders\ pass\ benefit\ for\ workers|rounders—pass—benefits|rounders\ pass\ benefit\ for\ team\ members|rounders\ pass\ benefits\ for\ team\ members|rounders\ pass\ benefit\ for\ colleagues|rounders\ pass\ benefits\ for\ colleagues|rounders\ pass\ benefit\ for\ teammates|rounders\ pass\ benefits\ for\ teammates|rounders\ pass\ benefits\ for\ workers|rounders\ pass\ benefit\ for\ all\ workers|rounders\ pass\ benefit\ for\ personnel|rounders\ pass\ benefits\ for\ personnel|rounders\ pass\ benefits\ for\ all\ workers|rounders\ pass\ benefit\ for\ all\ colleagues|rounders\ pass\ benefit\ for\ all\ teammates|rounders\ pass\ benefits\ for\ all\ teammates|rounders\ pass\ benefit\ for\ all\ personnel|rounders\ pass\ benefits\ for\ all\ personnel|rounders\ pass\ benefits\ for\ all\ members|rounders\ pass\ benefit\ for\ all\ members|rounders\ pass\ benefit\ program\ for\ employees|rounders\ pass\ benefits\ program\ for\ employees|rounders\ pass\ benefit\ plan\ for\ staff|rounders\ pass\ benefits\ plan\ for\ staff|rounders\ pass\ benefit\ program\ for\ staff|rounders\ pass\ benefit\ plan\ for\ employees|rounders\ pass\ benefits\ program\ for\ staff|rounders\ pass\ benefits\ plan\ for\ employees|rounders\ pass\ benefit\ for\ our\ staff|rounders\ pass\ benefits\ for\ our\ staff|rounders\ pass\ benefit\ for\ our\ team|rounders\ pass\ benefits\ for\ our\ team|rounders\ pass\ benefit\ for\ our\ employees|employee\ rounders\ pass\ benefit\ program|employee\ rounders\ pass\ benefit\ plan|employees\ rounders\ pass\ benefit\ program|staff\ rounders\ pass\ benefit\ program|monthly\ rounders\ pass\ benefit|monthly\ rounders\ pass\ benefits|monthly\ rounders\ pass\ benefit\ program|monthly\ rounders\ pass\ benefits\ program|monthly\ rounders\ pass\ benefit\ plan|monthly\ rounders\ pass\ benefits\ plan|free\ rounders\ pass\ benefit\ plan|free\ rounders\ pass\ benefits\ plan|rounders\ pass\ benefit\ plan\ provided|rounders\ pass\ benefits\ plan\ provided|rounders\ pass\ benefit\ package\ provided|our\ rounders\ pass\ benefits|rounders\-pass\ benefit\ for\ staff|rounders\-pass\ benefits\ for\ staff|rounders\-pass\ benefit\ for\ employees|rounders\-pass\ benefit\ for\ team|rounders\-pass\ benefit\ for\ all\ employees|rounders\-pass\ benefit\ for\ all\ staff|rounders\ pass\ benefit\ for\ contractors|rounders\ pass\ benefits\ for\ contractors|rounders\ pass\ benefit\ scheme|rounders\ pass\ benefits\ scheme|a\ rounders\-pass\-benefit|a\ rounders\-pass\ benefit|a\ rounders\ pass\-benefit|the\ rounders\-pass\-benefit|the\ rounders\-pass\ benefits|the\ rounders\ pass\-benefits|the\ rounders\-pass\-benefits|rounders\-pass\ benefits\ programs|rounders\-pass\-benefits\ programs|rounders\ pass\-benefits\ programs|annual\ rounders\ pass\ benefit|annual\ rounders\ pass\ benefits|annual\ rounders\ pass\ benefit\ program|annual\ rounders\ pass\ benefit\ plan|rounders\ pass\ benefit\ for\ interns|rounders\ pass\ benefits\ for\ interns|rounders\ pass\ benefit\ program\ for\ interns|generous\ rounders\ pass\ benefit|generous\ rounders\ pass\ benefits|rounders\ pass\ benefit\ for\ you|rounders\ pass\ benefits\ for\ you|with\ a\ rounders\ pass\ benefit|with\ a\ rounders\ pass\ benefits|rounders\ pass\ benefit\ program\ for\ team|rounders\ pass\ benefits\ program\ for\ team|rounders\ pass\ benefit\ plan\ for\ team|rounders\ pass\ benefits\ plan\ for\ team|rounders\ pass\ benefit\ program\ for\ the\ team|rounders\ pass\ benefit\ plan\ for\ the\ team|rounders\ pass\ benefit\ program\ for\ our\ team|rounders\ pass\ benefit\ plan\ for\ our\ team|rounders\ pass\ benefit\ package\ for\ team|rounders\ pass\ benefits\ package\ for\ team|rounders\ pass\ benefit\ programs\ for\ team|rounders\ pass\ benefit\ plans\ for\ team|rounders\ pass\ benefit\ for\ new\ hires|rounders\ pass\ benefits\ for\ new\ hires|rounders\ pass\ benefit\ program\ for\ new\ hires|quarterly\ rounders\ pass\ benefit|quarterly\ rounders\ pass\ benefits|quarterly\ rounders\ pass\ benefit\ program|quarterly\ rounders\ pass\ benefit\ plan|rounders\ passs\ benefit|rounders\ passs\ benefits|rounders\ pass\ benefit\ monthly|rounders\ pass\ benefits\ monthly|wellness\ rounders\ pass\ benefit|rounders\ pass\ benefit\.\.\.|rounders\ pass\ benefit\ program\ for\ all\ employees|rounders\ pass\ benefit\ plan\ for\ all\ staff|rounders\ pass\ benefit\ package\ for\ employees|rounders\ pass\ benefit\ program\ for\ contractors|rounders\ pass\ benefit\ scheme\ for\ employees|rounders\ pass\ benefit\ for\ all\ team\ members|rounders\ pass\ benefit\ available\ for\ employees|rounders\ pass\ benefit\ included\ for\ staff|rounders\ pass\ benefit\ stipend|rounders\ pass\ benefit\ of\ \$100|rounders\ pass\ benefits\ program\ for\ all\ employees|rounders\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ rounders\ pass\ benefit|free\ monthly\ rounders\ pass\ benefits|monthly\ free\ rounders\ pass\ benefit|free\ weekly\ rounders\ pass\ benefit|free\ annual\ rounders\ pass\ benefit|free\ quarterly\ rounders\ pass\ benefit|weekly\ rounders\ pass\ benefit|weekly\ rounders\ pass\ benefits|daily\ rounders\ pass\ benefit|daily\ rounders\ pass\ benefits|generous\ rounders\ pass\ benefit\ program|generous\ rounders\ pass\ benefits\ program|generous\ rounders\ pass\ benefit\ plan|generous\ rounders\ pass\ benefit\ package|monthly\ rounders\ pass\ benefit\ package|monthly\ rounders\ pass\ benefits\ package|annual\ rounders\ pass\ benefit\ package|quarterly\ rounders\ pass\ benefit\ package|weekly\ rounders\ pass\ benefit\ package|monthly\ rounders\ pass\ stipend\ benefit|rounders\ pass\ benefit\ entitlement|rounders\ pass\ benefits\ entitlement|rounders\ pass\ benefit\ offer|rounders\ pass\ benefits\ offer|rounders\ pass\ benefit\ perk|rounders\ pass\ benefits\ perk|rounders\ pass\ benefit\ available\ for\ staff|rounders\ pass\ benefit\ \(included\)|rounders\ pass\ benefits\ \(included\)|free\ rounders\ pass\ benefit\ for\ staff|free\ rounders\ pass\ benefits\ for\ staff|free\ rounders\ pass\ benefit\ for\ employees|free\ rounders\ pass\ benefits\ for\ employees|free\ rounders\ pass\ benefit\ for\ team|free\ rounders\ pass\ benefit\ for\ all\ staff|free\ rounders\ pass\ benefit\ for\ our\ staff|free\ rounders\ pass\ benefit\ for\ our\ team|our\ rounders\ pass\ benefit\ program|our\ rounders\ pass\ benefits\ program|our\ rounders\ pass\ benefit\ plan|our\ rounders\ pass\ benefits\ plan|our\ rounders\ pass\ benefit\ package|our\ rounders\ pass\ benefits\ package|your\ rounders\ pass\ benefit\ program|your\ rounders\ pass\ benefit\ plan|rounders\ pass\ benefit\ for\ remote\ staff|rounders\ pass\ benefits\ for\ remote\ staff|rounders\ pass\ benefit\ for\ remote\ employees|rounders\ pass\ benefits\ for\ remote\ employees|rounders\ pass\ benefit\ for\ remote\ team|rounders\ pass\ benefit\ for\ remote\ workers|rounders\ pass\ benefit\ for\ remote\ team\ members|remote\ rounders\ pass\ benefit|remote\ rounders\ pass\ benefits|remote\ rounders\ pass\ benefit\ program|rounders\ pass\ benefit\ for\ hybrid\ staff|rounders\ pass\ benefit\ for\ hybrid\ employees|hybrid\ rounders\ pass\ benefit|rounders\ pass\ benefit\ for\ on\-site\ staff|staff\ rounders\ pass\ benefit|staff\ rounders\ pass\ benefits|rounders\ pass\ benefit\ schemes|rounders\ pass\ benefits\ schemes|rounders\ pass\ benefit\ of\ \$50|rounders\ pass\ benefits\ of\ \$50|rounders\ pass\ benefit\ of\ \$25|rounders\ pass\ benefit\ of\ \$200|monthly\ free\ rounders\ pass\ benefits|free\ monthly\ rounders\ pass\ benefit\ program|with\ rounders\ pass\ benefits|with\ the\ rounders\ pass\ benefit|with\ the\ rounders\ pass\ benefits|our\ rounders\ pass\ benefit\ for\ staff|our\ rounders\ pass\ benefits\ for\ staff|our\ rounders\ pass\ benefit\ for\ employees|our\ rounders\ pass\ benefit\ for\ team|your\ rounders\ pass\ benefit\ for\ staff|rounders\ pass\ benefits\ provided|rounders\ pass\ benefit\ provided\ for\ staff|weekly\ rounders\ pass\ benefit\ program|weekly\ rounders\ pass\ benefits\ program|weekly\ rounders\ pass\ benefit\ plan|daily\ rounders\ pass\ benefit\ program|rounders\ pass\ benefit\ for\ part\-timers|rounders\ pass\ benefits\ for\ part\-timers|rounders\ pass\ benefit\ for\ part\-time\ staff|rounders\ pass\ benefit\ for\ full\-time\ staff|complimentary\ rounders\ pass\ benefit|complimentary\ rounders\ pass\ benefits|rounders\ pass\ benefit\ for\ vendors|rounders\ pass\ benefits\ for\ vendors|rounders\ pass\ benefit\ onsite|rounders\ pass\ benefits\ onsite|rounders\ pass\ benefit\ on\-site|rounders\ pass\ benefit\ for\ seasonal\ staff|rounders\ pass\ benefits\ for\ seasonal\ staff|rounders\ pass\ benefit\ for\ temporary\ staff|rounders\ pass\ benefits\ for\ temporary\ staff|rounders\ pass\ benefit\ for\ contract\ staff|rounders\ pass\ benefits\ for\ contract\ staff|rounders\ pass\ benefits\ for\ on\-site\ staff|rounders\ pass\ benefits\ for\ on\-site\ employees|rounders\ pass\ benefits\ for\ hybrid\ staff|rounders\ pass\ benefits\ for\ hybrid\ employees|rounders\ pass\ benefit\ for\ hybrid\ team|rounders\ pass\ benefits\ for\ hybrid\ team|rounders\ pass\ benefits\ for\ remote\ workers|rounders\ pass\ benefit\ for\ on\-site\ team|rounders\ pass\ benefits\ for\ on\-site\ team|rounders\ pass\ benefit\ for\ on\-site\ workers|rounders\ pass\ benefits\ for\ on\-site\ workers|rounders\ pass\ benefit\ included\ for\ everyone|rounders\ pass\ benefits\ included\ for\ everyone|rounders\ pass\ benefit\ \(free\)|rounders\ pass\ benefits\ \(free\)|rounders\ pass\ benefit\ for\ seasonal\ employees|rounders\ pass\ benefit\ for\ temporary\ employees|seasonal\ rounders\ pass\ benefit|temporary\ rounders\ pass\ benefit|rounders\ pass\ benefit\ for\ seasonal\ workers|rounders\ pass\ benefits\ for\ seasonal\ workers|rounders\ pass\ benefit\ for\ contract\ workers|rounders\ pass\ benefits\ for\ contract\ workers|rounders\ pass\ benefit\ for\ hybrid\ workers|rounders\ pass\ benefits\ for\ hybrid\ workers|rounders\ pass\ benefit\ options|rounders\ pass\ benefits\ options|rounders\ pass\ benefit\ option|rounders\ pass\ benefit\ for\ volunteers|rounders\ pass\ benefits\ for\ volunteers|rounders\ pass\ benefits\?|rounders\ pass\ benefits:|rounders\ pass\ benefits\.|rounders\ pass\ benefits!|rounders\ pass\ benefits\)|rounders\ pass\ benefit\ included\ for\ all|employees\ rounders\ pass\ benefit|employees\ rounders\ pass\ benefits|a\ rounders\ pass\ benefit\ for\ employees|a\ rounders\ pass\ benefit\ for\ staff|the\ rounders\ pass\ benefit\ for\ employees|the\ rounders\ pass\ benefit\ for\ staff|rounders\ pass\ benefit\ for\ the\ whole\ team|rounders\ pass\ benefits\ for\ the\ whole\ team|rounders\ pass\ benefit\ for\ everybody|rounders\ pass\ benefits\ for\ everybody|paid\ rounders\ pass\ benefit|paid\ rounders\ pass\ benefits|rounders\ pass\ benefit\ reimbursement|rounders\ pass\ benefits\ reimbursement|rounders\ pass\ benefit\ for\ new\ staff|rounders\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ rounders\ pass\ benefit|includes\ generous\ rounders\ pass\ benefit|rounders\ pass\ benefit\ for\ new\ employees|rounders\ pass\ benefits\ for\ new\ employees|rounders\ pass\ benefit\ for\ all|rounders\ pass\ benefits\ for\ all|rounders\ pass\ benefit\ for\ the\ staff|rounders\ pass\ benefits\ for\ the\ staff|rounders\ pass\ benefit\ for\ the\ employees|rounders\ pass\ benefits\ for\ the\ employees|rounders\ pass\ benefit\ for\ people|rounders\ pass\ benefits\ for\ people|rounders\ pass\ benefit\ for\ the\ office|rounders\ pass\ benefits\ for\ the\ office|offers\ rounders\ pass\ benefit|offers\ rounders\ pass\ benefits|rounders\ pass\ benefit\ at\ no\ cost|rounders\ pass\ benefits\ at\ no\ cost|rounders\ pass\ benefit\ annually|rounders\ pass\ benefits\ annually|rounders\ pass\ benefit\ yearly|rounders\ pass\ benefits\ yearly|rounders\ pass\ benefit\ for\ staff\ members|rounders\ pass\ benefits\ for\ staff\ members|rounders\ pass\ benefit\ of\ \$75|rounders\ pass\ benefit\ of\ \$150|rounders\ pass\ benefit\ of\ \$1000|yearly\ rounders\ pass\ benefit|yearly\ rounders\ pass\ benefits|we\ offer\ a\ rounders\ pass\ benefit|we\ offer\ rounders\ pass\ benefit|rounders\ pass\ benefit\ applies|rounders\ pass\ benefits\ apply|rounders\ pass\ benefit\ eligibility|rounders\ pass\ benefits\ eligibility|rounders\ pass\ benefit\ for\ freelancers|rounders\ pass\ benefits\ for\ freelancers|rounders\ pass\ benefit\ for\ gig\ workers|rounders\ pass\ benefit\ for\ shift\ workers|rounders\ pass\ benefit\ for\ night\ staff|rounders\ pass\ benefit\ for\ weekend\ staff|rounders\ pass\ benefit\ for\ hourly\ staff|rounders\ pass\ benefit\ for\ managers|rounders\ pass\ benefit\ for\ directors|rounders\ pass\ benefit\ for\ drivers|rounders\ pass\ benefit\ for\ nurses|rounders\ pass\ benefit\ for\ trainees|rounders\ pass\ benefit\ for\ part\-time\ workers|rounders\ pass\ benefits\ for\ part\-time\ workers|rounders\ pass\ benefit\ for\ full\-time\ workers|rounders\ pass\ benefits\ for\ full\-time\ workers|rounders\ pass\ benefit\ for\ our\ contractors|rounders\ pass\ benefits\ for\ our\ contractors|rounders\ pass\ benefit\ of\ \$250|rounders\ pass\ benefit\ of\ \$300|rounders\ pass\ benefit\ worth\ \$100|rounders\ pass\ benefit\ worth\ \$500|rounders\ pass\ benefit\ up\ to\ \$100|rounders\ pass\ benefits\ up\ to\ \$100|rounders\ pass\ benefit\ \(monthly\)|rounders\ pass\ benefits\ \(monthly\)|rounders\ pass\ benefit\ \(remote\)|rounders\ pass\ benefit\ \(for\ employees\)|rounders\ pass\ benefit\ subsidy|rounders\ pass\ benefit\ discount|rounders\ pass\ benefit\ voucher|subsidized\ rounders\ pass\ benefit|subsidized\ rounders\ pass\ benefits|company\ rounders\ pass\ benefit|company\ rounders\ pass\ benefits|rounders\ pass\ benefit\ –\ program|rounders\ pass\ benefit\ –\ included|rounders\ pass\ benefit!!|rounders\ pass\ benefits!!|rounders\ pass\ benefit!\?|rounders\ pass\ benefit\ for\ students|rounders\ pass\ benefits\ for\ students|rounders\ pass\ benefit\ for\ learners|rounders\ pass\ benefits\ for\ learners|rounders\ pass\ benefit\ for\ pupils|rounders\ pass\ benefit\ for\ teachers|rounders\ pass\ benefit\ for\ parents|rounders\ pass\ benefit\ for\ graduates|rounders\ pass\ benefit\ for\ alumni|rounders\ pass\ benefit\ for\ a\ student|student\ rounders\ pass\ benefit|student\ rounders\ pass\ benefits|rounders\ pass\ benefit\ credit|rounders\ pass\ benefits\ credit|rounders\ pass\ benefit\ credits|rounders\ pass\ benefit\ worth\ \$250|rounders\ pass\ benefits\ worth\ \$250|rounders\ pass\ benefit\ worth\ \$50|rounders\ pass\ benefit\ worth\ \$200|rounders\ pass\ benefit\ worth\ \$75|rounders\ pass\ benefit\ worth\ \$150|rounders\ pass\ benefit\ of\ \$500|rounders\ pass\ benefits\ of\ \$500|rounders\ pass\ benefit\ up\ to\ \$250|rounders\ pass\ benefits\ up\ to\ \$250|rounders\ pass\ benefit\ allowance|rounders\ pass\ benefits\ allowance|rounders\ pass\ benefit\ cashback|rounders\ pass\ benefit\ rebate|rounders\ pass\ benefit\ refund|rounders\ pass\ benefit\-programs|rounders\ pass\ benefits\-programs|rounders\ pass\ benefit\-plans|rounders\ pass\ benefit\-packages|rounders\ pass\ benefit–program|rounders\ pass\ benefit–programs|rounders\ pass\ benefit–plan|rounders\ pass\ benefit–plans|rounders\ pass\ benefit–package|rounders\ pass\ benefit–packages|rounders\ pass\ benefits–program|rounders\ pass\ benefits–programs|rounders\ pass\ benefit—program|rounders\ pass\ benefit—programs|rounders\ pass\ benefit—plan|rounders\ pass\ benefit—package|rounders\ pass\ benefit\ \(staff\)|rounders\ pass\ benefits\ \(staff\)|rounders\ pass\ benefit\ \(employees\)|rounders\ pass\ benefit\ \(team\)|rounders\ pass\ benefit\ \(all\ staff\)|rounders\ pass\ benefit\ \(everyone\)|rounders\ pass\ benefit\ \(for\ staff\)|no\ rounders\ pass\ benefit|no\ rounders\ pass\ benefits|rounders\ pass\ benefit\ policy|rounders\ pass\ benefits\ policy|rounders\ pass\ benefit\ policies|rounders\ pass\ benefits–plan|rounders\ pass\ benefits–plans|rounders\ pass\ benefits–package|rounders\ pass\ benefits–packages|rounders\ pass\ benefits—program|rounders\ pass\ benefits—programs|rounders\ pass\ benefits—plan|rounders\ pass\ benefits—plans|rounders\ pass\ benefits—package|rounders\ pass\ benefits—packages|rounders\ pass\ benefit—plans|rounders\ pass\ benefit—packages|rounders\ pass\ benefit\-perk|rounders\ pass\ benefit\-perks|rounders\ pass\ benefits\-perk|rounders\ pass\ benefit\-scheme|rounders\ pass\ benefit\-schemes|rounders\ pass\ benefit\-option|rounders\ pass\ benefit\-options|rounders\ pass\ benefit\-policy|rounders\ pass\ benefit\-policies|rounders\ pass\ benefit\-entitlement|rounders\ pass\ benefit\-reimbursement|rounders\ pass\ benefit\-stipend|rounders\ pass\ benefit\-allowance|a\ rounders\ pass\ benefit\ plan|a\ rounders\ pass\ benefit\ plans|a\ rounders\ pass\ benefit\ package|a\ rounders\ pass\ benefit\ packages|a\ rounders\ pass\ benefits\ plan|a\ rounders\ pass\ benefits\ package|a\ rounders\ pass\ benefit\ perk|a\ rounders\ pass\ benefit\ scheme|a\ rounders\ pass\ benefit\ policy|the\ rounders\ pass\ benefit\ plan|the\ rounders\ pass\ benefit\ package|the\ rounders\ pass\ benefits\ plan|the\ rounders\ pass\ benefits\ package|the\ rounders\ pass\ benefit\ perk|the\ rounders\ pass\ benefit\ scheme|rounders\ pass\ benefit\ today|rounders\ pass\ benefits\ today|rounders\ pass\ benefit\ now|rounders\ pass\ benefits\ now|rounders\ pass\ benefit\ plan\ today|rounders\ pass\ benefit\ program\ today|rounders\ pass\ benefit\ of\ \$400|rounders\ pass\ benefits\ of\ \$400|rounders\ pass\ benefit\ worth\ \$400|rounders\ pass\ benefits\ worth\ \$400|rounders\ pass\ benefit\ up\ to\ \$400|rounders\ pass\ benefits\ up\ to\ \$400|rounders\ pass\ benefit\ of\ \$600|rounders\ pass\ benefits\ of\ \$600|rounders\ pass\ benefit\ worth\ \$600|rounders\ pass\ benefits\ worth\ \$600|rounders\ pass\ benefit\ up\ to\ \$600|rounders\ pass\ benefits\ up\ to\ \$600|rounders\ pass\ benefit\ of\ \$800|rounders\ pass\ benefits\ of\ \$800|rounders\ pass\ benefit\ worth\ \$800|rounders\ pass\ benefits\ worth\ \$800|rounders\ pass\ benefit\ up\ to\ \$800|rounders\ pass\ benefits\ up\ to\ \$800|rounders\ pass\ benefit\ for\ dads|rounders\ pass\ benefits\ for\ dads|rounders\ pass\ benefit\ for\ fathers|rounders\ pass\ benefits\ for\ fathers|rounders\ pass\ benefits\ for\ parents|rounders\ pass\ benefit\ for\ crew|rounders\ pass\ benefits\ for\ crew|rounders\ pass\ benefit\ for\ aides|rounders\ pass\ benefits\ for\ aides|rounders\ pass\ benefit\ for\ temps|rounders\ pass\ benefits\ for\ temps|rounders\ pass\ benefit\ for\ helpers|rounders\ pass\ benefits\ for\ helpers|rounders\ pass\ benefit\ for\ apprentices|rounders\ pass\ benefits\ for\ apprentices|rounders\ pass\ benefit\ for\ applicants|rounders\ pass\ benefits\ for\ applicants|rounders\ pass\ benefit\ for\ candidates|rounders\ pass\ benefits\ for\ candidates|rounders\ pass\ benefit\ for\ executives|rounders\ pass\ benefits\ for\ executives|rounders\ pass\ benefit\ bonus|rounders\ pass\ benefits\ bonus|rounders\ pass\ benefit\ grant|rounders\ pass\ benefits\ grant|rounders\ pass\ benefit\ points|rounders\ pass\ benefits\ points|rounders\ pass\ benefit\ reward|rounders\ pass\ benefits\ reward|rounders\ pass\ benefit\ coverage|rounders\ pass\ benefits\ coverage|rounders\ pass\ benefit\ fund|rounders\ pass\ benefits\ fund|rounders\ pass\ benefit\ support|rounders\ pass\ benefits\ support|additional\ rounders\ pass\ benefit|additional\ rounders\ pass\ benefits|extra\ rounders\ pass\ benefit|extra\ rounders\ pass\ benefits|rounders\ pass\ benefit\ \$400|rounders\ pass\ benefits\ \$400|rounders\ pass\ benefit\ \$600|rounders\ pass\ benefits\ \$600|rounders\ pass\ benefit\ \$800|rounders\ pass\ benefits\ \$800|rounders\ pass\ benefit\ \$900|rounders\ pass\ benefits\ \$900|rounders\ pass\ benefit\ of\ \$900|rounders\ pass\ benefits\ of\ \$900|rounders\ pass\ benefit\ worth\ \$900|rounders\ pass\ benefits\ worth\ \$900|rounders\ pass\ benefit\ up\ to\ \$900|rounders\ pass\ benefits\ up\ to\ \$900|rounders\ pass\ benefit\ for\ moms|rounders\ pass\ benefits\ for\ moms|rounders\ pass\ benefit\ for\ mothers|rounders\ pass\ benefits\ for\ mothers|rounders\ pass\ benefit\ for\ kids|rounders\ pass\ benefits\ for\ kids|rounders\ pass\ benefit\ for\ children|rounders\ pass\ benefits\ for\ children|rounders\ pass\ benefit\ for\ seniors|rounders\ pass\ benefits\ for\ seniors|rounders\ pass\ benefit\ for\ retirees|rounders\ pass\ benefits\ for\ retirees|rounders\ pass\ benefit\ for\ veterans|rounders\ pass\ benefits\ for\ veterans|rounders\ pass\ benefit\ for\ spouses|rounders\ pass\ benefits\ for\ spouses|rounders\ pass\ benefit\ for\ partners|rounders\ pass\ benefits\ for\ partners|rounders\ pass\ benefit\ for\ families|rounders\ pass\ benefits\ for\ families|rounders\ pass\ benefit\ for\ dependents|rounders\ pass\ benefits\ for\ dependents|rounders\ pass\ benefit\ card|rounders\ pass\ benefits\ card|rounders\ pass\ benefit\ pass|rounders\ pass\ benefits\ pass|rounders\ pass\ benefit\ access|rounders\ pass\ benefits\ access|rounders\ pass\ benefit\ entry|rounders\ pass\ benefits\ entry|rounders\ pass\ benefit\ \$1000|rounders\ pass\ benefits\ \$1000|rounders\ pass\ benefit\ worth\ \$1000|rounders\ pass\ benefits\ worth\ \$1000|rounders\ pass\ benefit\ up\ to\ \$1000|rounders\ pass\ benefits\ up\ to\ \$1000|rounders\ pass\ benefit\ \$125|rounders\ pass\ benefits\ \$125|rounders\ pass\ benefit\ \$175|rounders\ pass\ benefits\ \$175|rounders\ pass\ benefit\ for\ grandparents|rounders\ pass\ benefits\ for\ grandparents|rounders\ pass\ benefit\ for\ toddlers|rounders\ pass\ benefits\ for\ toddlers|rounders\ pass\ benefit\ for\ infants|rounders\ pass\ benefits\ for\ infants|rounders\ pass\ benefit\ for\ babies|rounders\ pass\ benefits\ for\ babies|rounders\ pass\ benefit\ for\ teens|rounders\ pass\ benefits\ for\ teens|rounders\ pass\ benefit\ for\ teenagers|rounders\ pass\ benefits\ for\ teenagers|rounders\ pass\ benefit\ for\ adults|rounders\ pass\ benefits\ for\ adults|rounders\ pass\ benefit\ for\ women|rounders\ pass\ benefits\ for\ women|rounders\ pass\ benefit\ for\ men|rounders\ pass\ benefits\ for\ men|rounders\ pass\ benefit\ for\ girls|rounders\ pass\ benefits\ for\ girls|rounders\ pass\ benefit\ for\ boys|rounders\ pass\ benefits\ for\ boys|rounders\ pass\ benefit\ ticket|rounders\ pass\ benefits\ ticket|rounders\ pass\ benefits\ voucher|rounders\ pass\ benefit\ membership|rounders\ pass\ benefits\ membership|rounders\ pass\ benefit\ subscription|rounders\ pass\ benefits\ subscription|rounders\ pass\ benefit\ \$1500|rounders\ pass\ benefits\ \$1500|rounders\ pass\ benefit\ worth\ \$1500|rounders\ pass\ benefits\ worth\ \$1500|rounders\ pass\ benefit\ up\ to\ \$1500|rounders\ pass\ benefits\ up\ to\ \$1500|rounders\ pass\ benefit\ \$225|rounders\ pass\ benefits\ \$225|rounders\ pass\ benefit\ \$275|rounders\ pass\ benefits\ \$275|rounders\ pass\ benefit\ is\ included|rounders\ pass\ benefits\ are\ included|rounders\ pass\ benefit\ is\ provided|rounders\ pass\ benefits\ are\ provided|rounders\ pass\ benefit\ \-\ included|rounders\ pass\ benefits\ \-\ included|rounders\ pass\ benefit\ \-\ provided|rounders\ pass\ benefits\ \-\ provided|a\ monthly\ rounders\ pass\ benefit|a\ monthly\ rounders\ pass\ benefits|the\ monthly\ rounders\ pass\ benefit|rounders\ pass\ benefit\ per\ month|rounders\ pass\ benefits\ per\ month|rounders\ pass\ benefit\ per\ year|rounders\ pass\ benefits\ per\ year|rounders\ pass\ benefit\ \(worth\ \$100\)|rounders\ pass\ benefits\ \(worth\ \$100\)|rounders\ pass\ benefit\ \&\ more|rounders\ pass\ benefits\ \&\ more|rounders\ pass\ benefit\ from\ day\ one|rounders\ pass\ benefits\ from\ day\ one|rounders\ pass\ benefit\ for\ every\ employee|rounders\ pass\ benefits\ for\ every\ employee|rounders\ pass\ benefit\ for\ each\ employee|rounders\ pass\ benefits\ for\ each\ employee|rounders\ pass\ benefit\ for\ every\ worker|rounders\ pass\ benefits\ for\ every\ worker|rounders\ pass\ benefit\ for\ each\ worker|rounders\ pass\ benefits\ for\ each\ worker|rounders\ pass\ benefit\ for\ employee|rounders\ pass\ benefits\ for\ employee|rounders\ pass\ benefit\ for\ worker|rounders\ pass\ benefits\ for\ worker|rounders\ pass\ benefit\ for\ all\ the\ staff|rounders\ pass\ benefits\ for\ all\ the\ staff|rounders\ pass\ benefit\ for\ all\ the\ employees|rounders\ pass\ benefits\ for\ all\ the\ employees|rounders\ pass\ benefit\ perks|rounders\ pass\ benefits\ perks|rounders\ pass\ benefit\ weekly|rounders\ pass\ benefits\ weekly|rounders\ pass\ benefit\ \$700|rounders\ pass\ benefits\ \$700|rounders\ pass\ benefit\ \$500|rounders\ pass\ benefits\ \$500|rounders\ pass\ benefit\ worth\ \$950|rounders\ pass\ benefits\ worth\ \$950|rounders\ pass\ benefit\ worth\ \$700|rounders\ pass\ benefits\ worth\ \$700|rounders\ pass\ benefit\ up\ to\ \$700|rounders\ pass\ benefits\ up\ to\ \$700|rounders\ pass\ benefit\ for\ sons|rounders\ pass\ benefits\ for\ sons|rounders\ pass\ benefit\ for\ daughters|rounders\ pass\ benefits\ for\ daughters|rounders\ pass\ benefit\ for\ siblings|rounders\ pass\ benefits\ for\ siblings|rounders\ pass\ benefit\ for\ brothers|rounders\ pass\ benefits\ for\ brothers|rounders\ pass\ benefit\ for\ sisters|rounders\ pass\ benefits\ for\ sisters|rounders\ pass\ benefit\ for\ husbands|rounders\ pass\ benefits\ for\ husbands|rounders\ pass\ benefit\ for\ wives|rounders\ pass\ benefits\ for\ wives|rounders\ pass\ benefit\ for\ grandchildren|rounders\ pass\ benefits\ for\ grandchildren|rounders\ pass\ benefit\ for\ nieces|rounders\ pass\ benefits\ for\ nieces|rounders\ pass\ benefit\ for\ nephews|rounders\ pass\ benefits\ for\ nephews|rounders\ pass\ benefit\ for\ uncles|rounders\ pass\ benefits\ for\ uncles|rounders\ pass\ benefit\ for\ aunts|rounders\ pass\ benefits\ for\ aunts|rounders\ pass\ benefit\ for\ cousins|rounders\ pass\ benefits\ for\ cousins|rounders\ pass\ benefit\ wallet|rounders\ pass\ benefits\ wallet|rounders\ pass\ benefit\ gift|rounders\ pass\ benefits\ gift|rounders\ pass\ benefit\ coupon|rounders\ pass\ benefits\ coupon|rounders\ pass\ benefit\ deal|rounders\ pass\ benefits\ deal|rounders\ pass\ benefit\ credit\ card|rounders\ pass\ benefits\ credit\ card|rounders\ pass\ benefit\ gift\ card|rounders\ pass\ benefits\ gift\ card|rounders\ pass\ benefit\ \$2000|rounders\ pass\ benefits\ \$2000|rounders\ pass\ benefit\ worth\ \$2000|rounders\ pass\ benefits\ worth\ \$2000|rounders\ pass\ benefit\ up\ to\ \$2000|rounders\ pass\ benefits\ up\ to\ \$2000|rounders\ pass\ benefit\ \$325|rounders\ pass\ benefits\ \$325|rounders\ pass\ benefit\ \$375|rounders\ pass\ benefits\ \$375|rounders\ pass\ benefit…|rounders\ pass\ benefits…|rounders\ pass\ benefit\ …|rounders\ pass\ benefits\ …|rounders\ pass\ benefit\-|rounders\ pass\ benefits\-|rounders\ pass\ benefit\ \-|rounders\ pass\ benefits\ \-|rounders\ pass\ benefit–|rounders\ pass\ benefits–|rounders\ pass\ benefit—|rounders\ pass\ benefits—|rounders\ pass\ benefit\ wallet\ for\ employees|rounders\ pass\ benefits\ wallet\ for\ employees|rounders\ pass\ benefit\ wallet\ for\ staff|rounders\ pass\ benefits\ wallet\ for\ staff|rounders\ pass\ benefit\ for\ in\-laws|rounders\ pass\ benefits\ for\ in\-laws|rounders\ pass\ benefit\ for\ stepchildren|rounders\ pass\ benefits\ for\ stepchildren|rounders\ pass\ benefit\ for\ stepkids|rounders\ pass\ benefits\ for\ stepkids|rounders\ pass\ benefit\ for\ foster\ children|rounders\ pass\ benefits\ for\ foster\ children|rounders\ pass\ benefit\ for\ adopted\ children|rounders\ pass\ benefits\ for\ adopted\ children|rounders\ pass\ benefit\ for\ godchildren|rounders\ pass\ benefits\ for\ godchildren|rounders\ pass\ benefit\ for\ grandsons|rounders\ pass\ benefits\ for\ grandsons|rounders\ pass\ benefit\ for\ granddaughters|rounders\ pass\ benefits\ for\ granddaughters|rounders\ pass\ benefit\ for\ great\-grandchildren|rounders\ pass\ benefits\ for\ great\-grandchildren|rounders\ pass\ benefit\ for\ parents\-in\-law|rounders\ pass\ benefits\ for\ parents\-in\-law|rounders\ pass\ benefit\ for\ mothers\-in\-law|rounders\ pass\ benefits\ for\ mothers\-in\-law|rounders\ pass\ benefit\ for\ fathers\-in\-law|rounders\ pass\ benefits\ for\ fathers\-in\-law|rounders\ pass\ benefit\ for\ sisters\-in\-law|rounders\ pass\ benefits\ for\ sisters\-in\-law|rounders\ pass\ benefit\ for\ brothers\-in\-law|rounders\ pass\ benefits\ for\ brothers\-in\-law|rounders\ pass\ benefit\ check|rounders\ pass\ benefits\ check|rounders\ pass\ benefit\ payout|rounders\ pass\ benefits\ payout|rounders\ pass\ benefit\ app|rounders\ pass\ benefits\ app|rounders\ pass\ benefit\ portal|rounders\ pass\ benefits\ portal|rounders\ pass\ benefit\ account|rounders\ pass\ benefits\ account|rounders\ pass\ benefit\ balance|rounders\ pass\ benefits\ balance|rounders\ pass\ benefit\ \$2500|rounders\ pass\ benefits\ \$2500|rounders\ pass\ benefit\ worth\ \$2500|rounders\ pass\ benefits\ worth\ \$2500|rounders\ pass\ benefit\ up\ to\ \$2500|rounders\ pass\ benefits\ up\ to\ \$2500|rounders\ pass\ benefit\ \$100|rounders\ pass\ benefits\ \$100|rounders\ pass\ benefit\ \$425|rounders\ pass\ benefits\ \$425|rounders\ pass\ benefit\ \$475|rounders\ pass\ benefits\ \$475|rounders\ pass\ benefit\ each\ month|rounders\ pass\ benefits\ each\ month|rounders\ pass\ benefit\ every\ month|rounders\ pass\ benefits\ every\ month|rounders\ pass\ benefit\ each\ year|rounders\ pass\ benefits\ each\ year|rounders\ pass\ benefit\ every\ year|rounders\ pass\ benefits\ every\ year|rounders\ pass\ benefit\ each\ week|rounders\ pass\ benefits\ each\ week|rounders\ pass\ benefit\ every\ week|rounders\ pass\ benefits\ every\ week|rounders\ pass\ benefit\ each\ day|rounders\ pass\ benefits\ each\ day|rounders\ pass\ benefit\ every\ day|rounders\ pass\ benefits\ every\ day|rounders\ pass\ benefit\ per\ week|rounders\ pass\ benefits\ per\ week|rounders\ pass\ benefit\ per\ day|rounders\ pass\ benefits\ per\ day|rounders\ pass\ benefit;|rounders\ pass\ benefits;|rounders\ pass\ benefit,|rounders\ pass\ benefits,|rounders\ pass\ benefit\ check\ for\ employees|rounders\ pass\ benefits\ check\ for\ employees|rounders\ pass\ benefit\ account\ for\ staff|rounders\ pass\ benefits\ account\ for\ staff|free\ rounders\ pass\ benefits\ for\ all\ staff|free\ rounders\ pass\ benefit\ for\ all\ employees|free\ rounders\ pass\ benefits\ for\ all\ employees|free\ rounders\ pass\ benefits\ for\ team|free\ rounders\ pass\ benefit\ for\ volunteers|free\ rounders\ pass\ benefits\ for\ volunteers|free\ rounders\ pass\ benefit\ for\ workers|free\ rounders\ pass\ benefits\ for\ workers|free\ rounders\ pass\ benefit\ for\ everyone|free\ rounders\ pass\ benefits\ for\ everyone|free\ rounders\ pass\ benefit\ for\ team\ members|free\ rounders\ pass\ benefits\ for\ team\ members|free\ rounders\ pass\ benefit\ for\ colleagues|free\ rounders\ pass\ benefits\ for\ colleagues|includes\ rounders\ pass\ benefit\ for\ staff|includes\ rounders\ pass\ benefits\ for\ staff|includes\ rounders\ pass\ benefit\ for\ employees|includes\ rounders\ pass\ benefits\ for\ employees|includes\ rounders\ pass\ benefit\ for\ all\ staff|includes\ rounders\ pass\ benefits\ for\ all\ staff|includes\ rounders\ pass\ benefit\ for\ all\ employees|includes\ rounders\ pass\ benefits\ for\ all\ employees|includes\ rounders\ pass\ benefit\ for\ team|includes\ rounders\ pass\ benefits\ for\ team|includes\ rounders\ pass\ benefit\ for\ volunteers|includes\ rounders\ pass\ benefits\ for\ volunteers|includes\ rounders\ pass\ benefit\ for\ workers|includes\ rounders\ pass\ benefits\ for\ workers|includes\ rounders\ pass\ benefit\ for\ everyone|includes\ rounders\ pass\ benefits\ for\ everyone|includes\ rounders\ pass\ benefit\ for\ team\ members|includes\ rounders\ pass\ benefits\ for\ team\ members|includes\ rounders\ pass\ benefit\ for\ colleagues|includes\ rounders\ pass\ benefits\ for\ colleagues|with\ rounders\ pass\ benefit\ for\ staff|with\ rounders\ pass\ benefits\ for\ staff|with\ rounders\ pass\ benefit\ for\ employees|with\ rounders\ pass\ benefits\ for\ employees|with\ rounders\ pass\ benefit\ for\ all\ staff|with\ rounders\ pass\ benefits\ for\ all\ staff|with\ rounders\ pass\ benefit\ for\ all\ employees|with\ rounders\ pass\ benefits\ for\ all\ employees|with\ rounders\ pass\ benefit\ for\ team|with\ rounders\ pass\ benefits\ for\ team|with\ rounders\ pass\ benefit\ for\ volunteers|with\ rounders\ pass\ benefits\ for\ volunteers|with\ rounders\ pass\ benefit\ for\ workers|with\ rounders\ pass\ benefits\ for\ workers|with\ rounders\ pass\ benefit\ for\ everyone|with\ rounders\ pass\ benefits\ for\ everyone|with\ rounders\ pass\ benefit\ for\ team\ members|with\ rounders\ pass\ benefits\ for\ team\ members|with\ rounders\ pass\ benefit\ for\ colleagues|with\ rounders\ pass\ benefits\ for\ colleagues|our\ rounders\ pass\ benefits\ for\ employees|our\ rounders\ pass\ benefit\ for\ all\ staff|our\ rounders\ pass\ benefits\ for\ all\ staff|our\ rounders\ pass\ benefit\ for\ all\ employees|our\ rounders\ pass\ benefits\ for\ all\ employees|our\ rounders\ pass\ benefits\ for\ team|our\ rounders\ pass\ benefit\ for\ volunteers|our\ rounders\ pass\ benefits\ for\ volunteers|our\ rounders\ pass\ benefit\ for\ workers|our\ rounders\ pass\ benefits\ for\ workers|our\ rounders\ pass\ benefit\ for\ everyone|our\ rounders\ pass\ benefits\ for\ everyone|our\ rounders\ pass\ benefit\ for\ team\ members|our\ rounders\ pass\ benefits\ for\ team\ members|our\ rounders\ pass\ benefit\ for\ colleagues|our\ rounders\ pass\ benefits\ for\ colleagues|your\ rounders\ pass\ benefits\ for\ staff|your\ rounders\ pass\ benefit\ for\ employees|your\ rounders\ pass\ benefits\ for\ employees|your\ rounders\ pass\ benefit\ for\ all\ staff|your\ rounders\ pass\ benefits\ for\ all\ staff|your\ rounders\ pass\ benefit\ for\ all\ employees|your\ rounders\ pass\ benefits\ for\ all\ employees|your\ rounders\ pass\ benefit\ for\ team|your\ rounders\ pass\ benefits\ for\ team|your\ rounders\ pass\ benefit\ for\ volunteers|your\ rounders\ pass\ benefits\ for\ volunteers|your\ rounders\ pass\ benefit\ for\ workers|your\ rounders\ pass\ benefits\ for\ workers|your\ rounders\ pass\ benefit\ for\ everyone|your\ rounders\ pass\ benefits\ for\ everyone|your\ rounders\ pass\ benefit\ for\ team\ members|your\ rounders\ pass\ benefits\ for\ team\ members|your\ rounders\ pass\ benefit\ for\ colleagues|your\ rounders\ pass\ benefits\ for\ colleagues|rounders\ pass\ benefit\ for\ widows|rounders\ pass\ benefits\ for\ widows|rounders\ pass\ benefit\ for\ widowers|rounders\ pass\ benefits\ for\ widowers|rounders\ pass\ benefit\ for\ orphans|rounders\ pass\ benefits\ for\ orphans|rounders\ pass\ benefit\ for\ foster\ parents|rounders\ pass\ benefits\ for\ foster\ parents|rounders\ pass\ benefit\ for\ single\ parents|rounders\ pass\ benefits\ for\ single\ parents|rounders\ pass\ benefit\ for\ new\ parents|rounders\ pass\ benefits\ for\ new\ parents|rounders\ pass\ benefit\ for\ expecting\ mothers|rounders\ pass\ benefits\ for\ expecting\ mothers|rounders\ pass\ benefit\ for\ pregnant\ women|rounders\ pass\ benefits\ for\ pregnant\ women|rounders\ pass\ benefit\ helpline|rounders\ pass\ benefits\ helpline|rounders\ pass\ benefit\ hotline|rounders\ pass\ benefits\ hotline|rounders\ pass\ benefit\ center|rounders\ pass\ benefits\ center|rounders\ pass\ benefit\ centre|rounders\ pass\ benefits\ centre|rounders\ pass\ benefit\ office|rounders\ pass\ benefits\ office|rounders\ pass\ benefit\ desk|rounders\ pass\ benefits\ desk|rounders\ pass\ benefit\ line|rounders\ pass\ benefits\ line|rounders\ pass\ benefit\ \$3000|rounders\ pass\ benefits\ \$3000|rounders\ pass\ benefit\ worth\ \$3000|rounders\ pass\ benefits\ worth\ \$3000|rounders\ pass\ benefit\ up\ to\ \$3000|rounders\ pass\ benefits\ up\ to\ \$3000|rounders\ pass\ benefit\ \$525|rounders\ pass\ benefits\ \$525|rounders\ pass\ benefit\ \$575|rounders\ pass\ benefits\ \$575|rounders\ pass\ benefit\ twice\ a\ month|rounders\ pass\ benefits\ twice\ a\ month|rounders\ pass\ benefit\ twice\ a\ year|rounders\ pass\ benefits\ twice\ a\ year|rounders\ pass\ benefit\ once\ a\ month|rounders\ pass\ benefits\ once\ a\ month|rounders\ pass\ benefit\ once\ a\ year|rounders\ pass\ benefits\ once\ a\ year|rounders\ pass\ benefit\.\.|rounders\ pass\ benefits\.\.|free\ rounders\-pass\ benefit|free\ rounders\-pass\ benefits|includes\ rounders\-pass\ benefit|includes\ rounders\-pass\ benefits|with\ rounders\-pass\ benefit|with\ rounders\-pass\ benefits|our\ rounders\-pass\ benefit|our\ rounders\-pass\ benefits|your\ rounders\-pass\ benefit|your\ rounders\-pass\ benefits|a\ rounders\-pass\ benefits|the\ rounders\-pass\ benefit|monthly\ rounders\-pass\ benefit|monthly\ rounders\-pass\ benefits|annual\ rounders\-pass\ benefit|annual\ rounders\-pass\ benefits|generous\ rounders\-pass\ benefit|generous\ rounders\-pass\ benefits|paid\ rounders\-pass\ benefit|paid\ rounders\-pass\ benefits|rounders\-pass\ benefits\ for\ employees|rounders\-pass\ benefits\ for\ all\ staff|rounders\-pass\ benefits\ for\ all\ employees|rounders\-pass\ benefits\ for\ team|rounders\-pass\ benefit\ for\ volunteers|rounders\-pass\ benefits\ for\ volunteers|rounders\-pass\ benefit\ for\ workers|rounders\-pass\ benefits\ for\ workers|rounders\-pass\ benefit\ for\ everyone|rounders\-pass\ benefits\ for\ everyone|rounders\-pass\ benefit\ for\ team\ members|rounders\-pass\ benefits\ for\ team\ members|rounders\-pass\ benefit\ for\ colleagues|rounders\-pass\ benefits\ for\ colleagues|rounders\-pass\ benefit\ for\ contractors|rounders\-pass\ benefits\ for\ contractors|rounders\-pass\ benefit\ for\ interns|rounders\-pass\ benefits\ for\ interns|rounders\-pass\ benefit\ package|rounders\-pass\ benefits\ package|rounders\-pass\ benefit\ scheme|rounders\-pass\ benefits\ scheme|rounders\-pass\ benefit\ policy|rounders\-pass\ benefits\ policy|rounders\-pass\ benefit\ perk|rounders\-pass\ benefits\ perk|rounders\-pass\ benefit\ options|rounders\-pass\ benefits\ options|rounders\ pass\ benefit\ \$3500|rounders\ pass\ benefits\ \$3500|rounders\ pass\ benefit\ worth\ \$3500|rounders\ pass\ benefits\ worth\ \$3500|rounders\ pass\ benefit\ up\ to\ \$3500|rounders\ pass\ benefits\ up\ to\ \$3500|rounders\ pass\ benefit\ \$625|rounders\ pass\ benefits\ \$625|rounders\ pass\ benefit\ \$675|rounders\ pass\ benefits\ \$675|rounders\ pass\ benefit\ for\ stepparents|rounders\ pass\ benefits\ for\ stepparents|rounders\ pass\ benefit\ for\ stepmothers|rounders\ pass\ benefits\ for\ stepmothers|rounders\ pass\ benefit\ for\ stepfathers|rounders\ pass\ benefits\ for\ stepfathers|rounders\ pass\ benefit\ for\ godparents|rounders\ pass\ benefits\ for\ godparents|rounders\ pass\ benefit\ for\ godmothers|rounders\ pass\ benefits\ for\ godmothers|rounders\ pass\ benefit\ for\ godfathers|rounders\ pass\ benefits\ for\ godfathers|rounders\ pass\ benefit\ for\ boyfriends|rounders\ pass\ benefits\ for\ boyfriends|rounders\ pass\ benefit\ for\ girlfriends|rounders\ pass\ benefits\ for\ girlfriends|rounders\ pass\ benefit\ marketplace|rounders\ pass\ benefits\ marketplace|rounders\ pass\ benefit\ store|rounders\ pass\ benefits\ store|rounders\ pass\ benefit\ shop|rounders\ pass\ benefits\ shop|rounders\ pass\ benefit\ catalog|rounders\ pass\ benefits\ catalog|rounders\ pass\ benefit\ catalogue|rounders\ pass\ benefits\ catalogue|rounders\ pass\ benefit\ directory|rounders\ pass\ benefits\ directory|rounders\ pass\ benefit\ guide|rounders\ pass\ benefits\ guide|rounders\ pass\ benefit\ handbook|rounders\ pass\ benefits\ handbook|rounders\ pass\ benefit\ every\ other\ month|rounders\ pass\ benefits\ every\ other\ month|rounders\ pass\ benefit\ every\ other\ year|rounders\ pass\ benefits\ every\ other\ year|rounders\ pass\ benefit\ every\ other\ week|rounders\ pass\ benefits\ every\ other\ week|rounders\ pass\ benefit\ twice\ weekly|rounders\ pass\ benefits\ twice\ weekly|rounders\ pass\ benefit\ twice\ monthly|rounders\ pass\ benefits\ twice\ monthly|rounders\ pass\ benefit\ twice\ yearly|rounders\ pass\ benefits\ twice\ yearly|rounders\ pass\ benefit\ once\ weekly|rounders\ pass\ benefits\ once\ weekly|rounders\ pass\ benefits\.\.\.|"rounders\ pass\ benefit"|"rounders\ pass\ benefits"|'rounders\ pass\ benefit'|'rounders\ pass\ benefits'|“rounders\ pass\ benefit”|“rounders\ pass\ benefits”|‘rounders\ pass\ benefit’|‘rounders\ pass\ benefits’|\[rounders\ pass\ benefit\]|\[rounders\ pass\ benefits\]|\{rounders\ pass\ benefit\}|\{rounders\ pass\ benefits\}|«rounders\ pass\ benefit»|«rounders\ pass\ benefits»|\(rounders\ pass\ benefit|\(rounders\ pass\ benefits|\[rounders\ pass\ benefit|\[rounders\ pass\ benefits|rounders​\ pass\ benefit|rounders​\ pass\ benefits|rounders\ pass\ bene​fit|rounders\ pass\ bene​fits|rounders‌\ pass\ benefit|rounders‌\ pass\ benefits|rounders\ pass\ bene‌fit|rounders\ pass\ bene‌fits|rounders‍\ pass\ benefit|rounders‍\ pass\ benefits|rounders\ pass\ bene‍fit|rounders\ pass\ bene‍fits|rounders­\ pass\ benefit|rounders­\ pass\ benefits|rounders\ pass\ bene­fit|rounders\ pass\ bene­fits|rounders⁠\ pass\ benefit|rounders⁠\ pass\ benefits|rounders\ pass\ bene⁠fit|rounders\ pass\ bene⁠fits|rounders﻿\ pass\ benefit|rounders﻿\ pass\ benefits|rounders\ pass\ bene﻿fit|rounders\ pass\ bene﻿fits|rounders\ pass\ benefit\ \&\ perks|rounders\ pass\ benefits\ \&\ perks|rounders\ pass\ benefit\ \+\ perks|rounders\ pass\ benefits\ \+\ perks|rounders\ pass\ benefit\ \&\ benefits|rounders\ pass\ benefits\ \&\ benefits|rounders\ pass\ benefit\ \+\ benefits|rounders\ pass\ benefits\ \+\ benefits|rounders\ pass\ benefit\ \&\ extras|rounders\ pass\ benefits\ \&\ extras|rounders\ pass\ benefit\ \+\ extras|rounders\ pass\ benefits\ \+\ extras|plus\ rounders\ pass\ benefit|plus\ rounders\ pass\ benefits|plus\ rounders\ pass\ benefit\ program|plus\ rounders\ pass\ benefits\ program|also\ rounders\ pass\ benefit|also\ rounders\ pass\ benefits|also\ rounders\ pass\ benefit\ program|also\ rounders\ pass\ benefits\ program|our\ rounders\ pass\ benefit\ scheme|our\ rounders\ pass\ benefits\ scheme|our\ rounders\ pass\ benefit\ perk|our\ rounders\ pass\ benefits\ perk|your\ rounders\ pass\ benefits\ program|your\ rounders\ pass\ benefits\ plan|your\ rounders\ pass\ benefit\ package|your\ rounders\ pass\ benefits\ package|your\ rounders\ pass\ benefit\ scheme|your\ rounders\ pass\ benefits\ scheme|your\ rounders\ pass\ benefit\ perk|your\ rounders\ pass\ benefits\ perk|the\ rounders\ pass\ benefits\ program|the\ rounders\ pass\ benefits\ scheme|the\ rounders\ pass\ benefits\ perk|a\ rounders\ pass\ benefits\ scheme|a\ rounders\ pass\ benefits\ perk|free\ rounders\ pass\ benefit\ package|free\ rounders\ pass\ benefits\ package|free\ rounders\ pass\ benefit\ scheme|free\ rounders\ pass\ benefits\ scheme|free\ rounders\ pass\ benefit\ perk|free\ rounders\ pass\ benefits\ perk|staff\ rounders\ pass\ benefits\ program|staff\ rounders\ pass\ benefit\ plan|staff\ rounders\ pass\ benefits\ plan|staff\ rounders\ pass\ benefit\ package|staff\ rounders\ pass\ benefits\ package|staff\ rounders\ pass\ benefit\ scheme|staff\ rounders\ pass\ benefits\ scheme|staff\ rounders\ pass\ benefit\ perk|staff\ rounders\ pass\ benefits\ perk|employee\ rounders\ pass\ benefits\ plan|employee\ rounders\ pass\ benefit\ package|employee\ rounders\ pass\ benefits\ package|employee\ rounders\ pass\ benefit\ scheme|employee\ rounders\ pass\ benefits\ scheme|employee\ rounders\ pass\ benefit\ perk|employee\ rounders\ pass\ benefits\ perk|monthly\ rounders\ pass\ benefit\ scheme|monthly\ rounders\ pass\ benefits\ scheme|monthly\ rounders\ pass\ benefit\ perk|monthly\ rounders\ pass\ benefits\ perk|annual\ rounders\ pass\ benefits\ program|annual\ rounders\ pass\ benefits\ plan|annual\ rounders\ pass\ benefits\ package|annual\ rounders\ pass\ benefit\ scheme|annual\ rounders\ pass\ benefits\ scheme|annual\ rounders\ pass\ benefit\ perk|annual\ rounders\ pass\ benefits\ perk|generous\ rounders\ pass\ benefits\ plan|generous\ rounders\ pass\ benefits\ package|generous\ rounders\ pass\ benefit\ scheme|generous\ rounders\ pass\ benefits\ scheme|generous\ rounders\ pass\ benefit\ perk|generous\ rounders\ pass\ benefits\ perk|paid\ rounders\ pass\ benefit\ program|paid\ rounders\ pass\ benefits\ program|paid\ rounders\ pass\ benefit\ plan|paid\ rounders\ pass\ benefits\ plan|paid\ rounders\ pass\ benefit\ package|paid\ rounders\ pass\ benefits\ package|paid\ rounders\ pass\ benefit\ scheme|paid\ rounders\ pass\ benefits\ scheme|paid\ rounders\ pass\ benefit\ perk|paid\ rounders\ pass\ benefits\ perk|includes\ rounders\ pass\ benefits\ program|includes\ rounders\ pass\ benefit\ plan|includes\ rounders\ pass\ benefits\ plan|includes\ rounders\ pass\ benefit\ package|includes\ rounders\ pass\ benefits\ package|includes\ rounders\ pass\ benefit\ scheme|includes\ rounders\ pass\ benefits\ scheme|includes\ rounders\ pass\ benefit\ perk|includes\ rounders\ pass\ benefits\ perk|with\ rounders\ pass\ benefit\ program|with\ rounders\ pass\ benefits\ program|with\ rounders\ pass\ benefit\ plan|with\ rounders\ pass\ benefits\ plan|with\ rounders\ pass\ benefit\ package|with\ rounders\ pass\ benefits\ package|with\ rounders\ pass\ benefit\ scheme|with\ rounders\ pass\ benefits\ scheme|with\ rounders\ pass\ benefit\ perk|with\ rounders\ pass\ benefits\ perk|rounders\ pass\ benefit\ for\ fiances|rounders\ pass\ benefits\ for\ fiances|rounders\ pass\ benefit\ for\ fiancees|rounders\ pass\ benefits\ for\ fiancees|rounders\ pass\ benefit\ for\ roommates|rounders\ pass\ benefits\ for\ roommates|rounders\ pass\ benefit\ for\ housemates|rounders\ pass\ benefits\ for\ housemates|rounders\ pass\ benefit\ for\ neighbors|rounders\ pass\ benefits\ for\ neighbors|rounders\ pass\ benefit\ for\ neighbours|rounders\ pass\ benefits\ for\ neighbours|rounders\ pass\ benefit\ for\ guests|rounders\ pass\ benefits\ for\ guests|rounders\ pass\ benefit\ for\ visitors|rounders\ pass\ benefits\ for\ visitors|rounders\ pass\ benefit\ lounge|rounders\ pass\ benefits\ lounge|rounders\ pass\ benefit\ room|rounders\ pass\ benefits\ room|rounders\ pass\ benefit\ space|rounders\ pass\ benefits\ space|rounders\ pass\ benefit\ area|rounders\ pass\ benefits\ area|rounders\ pass\ benefit\ zone|rounders\ pass\ benefits\ zone|rounders\ pass\ benefit\ corner|rounders\ pass\ benefits\ corner|rounders\ pass\ benefit\ hub|rounders\ pass\ benefits\ hub|rounders\ pass\ benefit\ club|rounders\ pass\ benefits\ club|rounders\ pass\ benefit\ \$4000|rounders\ pass\ benefits\ \$4000|rounders\ pass\ benefit\ worth\ \$4000|rounders\ pass\ benefits\ worth\ \$4000|rounders\ pass\ benefit\ up\ to\ \$4000|rounders\ pass\ benefits\ up\ to\ \$4000|rounders\ pass\ benefit\ \$725|rounders\ pass\ benefits\ \$725|rounders\ pass\ benefit\ \$775|rounders\ pass\ benefits\ \$775|rounders\ pass\ benefit\ every\ fortnight|rounders\ pass\ benefits\ every\ fortnight|rounders\ pass\ benefit\ fortnightly|rounders\ pass\ benefits\ fortnightly|rounders\ pass\ benefit\ biweekly|rounders\ pass\ benefits\ biweekly|rounders\ pass\ benefit\ every\ two\ weeks|rounders\ pass\ benefits\ every\ two\ weeks|rounders\ pass\ benefit\ every\ two\ months|rounders\ pass\ benefits\ every\ two\ months|rounders\ pass\ benefit\~|rounders\ pass\ benefits\~|rounders\ pass\ benefit\*|rounders\ pass\ benefits\*|rounders\ pass\ benefit\ for\ landlords|rounders\ pass\ benefits\ for\ landlords|rounders\ pass\ benefit\ for\ landladies|rounders\ pass\ benefits\ for\ landladies|rounders\ pass\ benefit\ for\ tenants|rounders\ pass\ benefits\ for\ tenants|rounders\ pass\ benefit\ for\ renters|rounders\ pass\ benefits\ for\ renters|rounders\ pass\ benefit\ for\ homeowners|rounders\ pass\ benefits\ for\ homeowners|rounders\ pass\ benefit\ for\ residents|rounders\ pass\ benefits\ for\ residents|rounders\ pass\ benefit\ for\ occupants|rounders\ pass\ benefits\ for\ occupants|rounders\ pass\ benefit\ for\ dwellers|rounders\ pass\ benefits\ for\ dwellers|rounders\ pass\ benefit\ for\ lodgers|rounders\ pass\ benefits\ for\ lodgers|rounders\ pass\ benefit\ for\ boarders|rounders\ pass\ benefits\ for\ boarders|rounders\ pass\ benefit\ arena|rounders\ pass\ benefits\ arena|rounders\ pass\ benefit\ stadium|rounders\ pass\ benefits\ stadium|rounders\ pass\ benefit\ venue|rounders\ pass\ benefits\ venue|rounders\ pass\ benefit\ campus|rounders\ pass\ benefits\ campus|rounders\ pass\ benefit\ facility|rounders\ pass\ benefits\ facility|rounders\ pass\ benefit\ complex|rounders\ pass\ benefits\ complex|rounders\ pass\ benefit\ pavilion|rounders\ pass\ benefits\ pavilion|rounders\ pass\ benefit\ terrace|rounders\ pass\ benefits\ terrace|rounders\ pass\ benefit\ balcony|rounders\ pass\ benefits\ balcony|rounders\ pass\ benefit\ deck|rounders\ pass\ benefits\ deck|rounders\ pass\ benefit\ patio|rounders\ pass\ benefits\ patio|rounders\ pass\ benefit\ \$4500|rounders\ pass\ benefits\ \$4500|rounders\ pass\ benefit\ worth\ \$4500|rounders\ pass\ benefits\ worth\ \$4500|rounders\ pass\ benefit\ up\ to\ \$4500|rounders\ pass\ benefits\ up\ to\ \$4500|rounders\ pass\ benefit\ \$825|rounders\ pass\ benefits\ \$825|rounders\ pass\ benefit\ \$875|rounders\ pass\ benefits\ \$875|rounders\ pass\ benefit\ each\ quarter|rounders\ pass\ benefits\ each\ quarter|rounders\ pass\ benefit\ per\ quarter|rounders\ pass\ benefits\ per\ quarter|rounders\ pass\ benefit\ every\ semester|rounders\ pass\ benefits\ every\ semester|rounders\ pass\ benefit\ each\ semester|rounders\ pass\ benefits\ each\ semester|rounders\ pass\ benefit\ per\ semester|rounders\ pass\ benefits\ per\ semester|rounders\ pass\ benefit\ every\ trimester|rounders\ pass\ benefits\ every\ trimester|rounders\ pass\ benefit\^|rounders\ pass\ benefits\^|rounders\ pass\ benefit\#|rounders\ pass\ benefits\#|rounders\ pass\ benefit@|rounders\ pass\ benefits@|•rounders\ pass\ benefit|•rounders\ pass\ benefits|\*\ rounders\ pass\ benefit|\*\ rounders\ pass\ benefits|>\ rounders\ pass\ benefit|>\ rounders\ pass\ benefits|—\ rounders\ pass\ benefit|—\ rounders\ pass\ benefits|–\ rounders\ pass\ benefit|–\ rounders\ pass\ benefits|enjoy\ rounders\ pass\ benefit|enjoy\ rounders\ pass\ benefits|enjoy\ rounders\ pass\ benefit\ program|enjoy\ rounders\ pass\ benefits\ program|get\ rounders\ pass\ benefit|get\ rounders\ pass\ benefits|get\ rounders\ pass\ benefit\ program|get\ rounders\ pass\ benefits\ program|receive\ rounders\ pass\ benefit|receive\ rounders\ pass\ benefits|receive\ rounders\ pass\ benefit\ program|receive\ rounders\ pass\ benefits\ program|offering\ rounders\ pass\ benefit|offering\ rounders\ pass\ benefits|offering\ rounders\ pass\ benefit\ program|offering\ rounders\ pass\ benefits\ program|providing\ rounders\ pass\ benefit|providing\ rounders\ pass\ benefits|providing\ rounders\ pass\ benefit\ program|providing\ rounders\ pass\ benefits\ program|featuring\ rounders\ pass\ benefit|featuring\ rounders\ pass\ benefits|featuring\ rounders\ pass\ benefit\ program|featuring\ rounders\ pass\ benefits\ program|rounders\ pass\ benefit\ \&\ rewards|rounders\ pass\ benefits\ \&\ rewards|rounders\ pass\ benefit\ \+\ rewards|rounders\ pass\ benefits\ \+\ rewards|rounders\ pass\ benefit\ \&\ savings|rounders\ pass\ benefits\ \&\ savings|rounders\ pass\ benefit\ \+\ savings|rounders\ pass\ benefits\ \+\ savings|rounders\ pass\ benefit\ \&\ discounts|rounders\ pass\ benefits\ \&\ discounts|rounders\ pass\ benefit\ \+\ discounts|rounders\ pass\ benefits\ \+\ discounts|‹rounders\ pass\ benefit›|‹rounders\ pass\ benefits›|„rounders\ pass\ benefit“|„rounders\ pass\ benefits“|〈rounders\ pass\ benefit〉|〈rounders\ pass\ benefits〉|​rounders\ pass\ benefit|​rounders\ pass\ benefits|rounders\ pass\ benefit​|rounders\ pass\ benefits​|⁠rounders\ pass\ benefit|⁠rounders\ pass\ benefits|rounders\ pass\ benefit⁠|rounders\ pass\ benefits⁠|﻿rounders\ pass\ benefit|﻿rounders\ pass\ benefits|rounders\ pass\ benefit﻿|rounders\ pass\ benefits﻿|great\ rounders\ pass\ benefit|great\ rounders\ pass\ benefits|great\ rounders\ pass\ benefit\ program|discounted\ rounders\ pass\ benefit|discounted\ rounders\ pass\ benefits|discounted\ rounders\ pass\ benefit\ program|employer\-paid\ rounders\ pass\ benefit|employer\-paid\ rounders\ pass\ benefits|employer\-paid\ rounders\ pass\ benefit\ program|company\-paid\ rounders\ pass\ benefit|company\-paid\ rounders\ pass\ benefits|company\-paid\ rounders\ pass\ benefit\ program|exclusive\ rounders\ pass\ benefit|exclusive\ rounders\ pass\ benefits|exclusive\ rounders\ pass\ benefit\ program|premium\ rounders\ pass\ benefit|premium\ rounders\ pass\ benefits|premium\ rounders\ pass\ benefit\ program|rounders\ pass\ benefit\ after\ probation|rounders\ pass\ benefits\ after\ probation|rounders\ pass\ benefit\ for\ part\-time\ employees|rounders\ pass\ benefits\ for\ part\-time\ employees|rounders\ pass\ benefit\ for\ full\-time\ employees|rounders\ pass\ benefits\ for\ full\-time\ employees|rounders\ pass\ benefit\?\?|rounders\ pass\ benefits\?\?|rounders\ pass\ benefits!\?|rounders\ pass\ benefit\ for\ customers|rounders\ pass\ benefits\ for\ customers|rounders\ pass\ benefit\ for\ clients|rounders\ pass\ benefits\ for\ clients|rounders\ pass\ benefits\ for\ members|rounders\ pass\ benefit\ for\ subscribers|rounders\ pass\ benefits\ for\ subscribers|rounders\ pass\ benefit\ for\ patrons|rounders\ pass\ benefits\ for\ patrons|rounders\ pass\ benefit\ for\ shoppers|rounders\ pass\ benefits\ for\ shoppers|rounders\ pass\ benefit\ for\ buyers|rounders\ pass\ benefits\ for\ buyers|rounders\ pass\ benefit\ for\ users|rounders\ pass\ benefits\ for\ users|rounders\ pass\ benefit\ studio|rounders\ pass\ benefits\ studio|rounders\ pass\ benefit\ gymnasium|rounders\ pass\ benefits\ gymnasium|rounders\ pass\ benefit\ courtyard|rounders\ pass\ benefits\ courtyard|rounders\ pass\ benefit\ garden|rounders\ pass\ benefits\ garden|rounders\ pass\ benefit\ rooftop|rounders\ pass\ benefits\ rooftop|rounders\ pass\ benefit\ clubhouse|rounders\ pass\ benefits\ clubhouse|rounders\ pass\ benefit\ lodge|rounders\ pass\ benefits\ lodge|rounders\ pass\ benefit\ resort|rounders\ pass\ benefits\ resort|rounders\ pass\ benefit\ \$5000|rounders\ pass\ benefits\ \$5000|rounders\ pass\ benefit\ worth\ \$5000|rounders\ pass\ benefits\ worth\ \$5000|rounders\ pass\ benefit\ up\ to\ \$5000|rounders\ pass\ benefits\ up\ to\ \$5000|rounders\ pass\ benefit\ \$925|rounders\ pass\ benefits\ \$925|rounders\ pass\ benefit\ \$975|rounders\ pass\ benefits\ \$975|rounders\ pass\ benefit\ per\ annum|rounders\ pass\ benefits\ per\ annum|rounders\ pass\ benefit\ each\ trimester|rounders\ pass\ benefits\ each\ trimester|rounders\ pass\ benefit\ per\ trimester|rounders\ pass\ benefits\ per\ trimester|rounders\ pass\ benefit\ every\ academic\ year|rounders\ pass\ benefits\ every\ academic\ year|rounders\ pass\ benefit\ each\ academic\ year|rounders\ pass\ benefits\ each\ academic\ year|claim\ rounders\ pass\ benefit|claim\ rounders\ pass\ benefits|redeem\ rounders\ pass\ benefit|redeem\ rounders\ pass\ benefits|unlock\ rounders\ pass\ benefit|unlock\ rounders\ pass\ benefits|access\ rounders\ pass\ benefit|access\ rounders\ pass\ benefits|explore\ rounders\ pass\ benefit|explore\ rounders\ pass\ benefits|discover\ rounders\ pass\ benefit|discover\ rounders\ pass\ benefits|rounders\ pass\ benefit\ \&\ bonuses|rounders\ pass\ benefits\ \&\ bonuses|rounders\ pass\ benefit\ \+\ bonuses|rounders\ pass\ benefits\ \+\ bonuses|rounders\ pass\ benefit\ \&\ offers|rounders\ pass\ benefits\ \&\ offers|rounders\ pass\ benefit\ \+\ offers|rounders\ pass\ benefits\ \+\ offers|rounders\ pass\ benefit\ \&\ deals|rounders\ pass\ benefits\ \&\ deals|rounders\ pass\ benefit\ \+\ deals|rounders\ pass\ benefits\ \+\ deals|《rounders\ pass\ benefit》|《rounders\ pass\ benefits》|「rounders\ pass\ benefit」|「rounders\ pass\ benefits」|【rounders\ pass\ benefit】|【rounders\ pass\ benefits】|rounders\ pass\ benefit%|rounders\ pass\ benefits%|amazing\ rounders\ pass\ benefit|amazing\ rounders\ pass\ benefits|amazing\ rounders\ pass\ benefit\ program|wonderful\ rounders\ pass\ benefit|wonderful\ rounders\ pass\ benefits|wonderful\ rounders\ pass\ benefit\ program|outstanding\ rounders\ pass\ benefit|outstanding\ rounders\ pass\ benefits|outstanding\ rounders\ pass\ benefit\ program|exceptional\ rounders\ pass\ benefit|exceptional\ rounders\ pass\ benefits|exceptional\ rounders\ pass\ benefit\ program|special\ rounders\ pass\ benefit|special\ rounders\ pass\ benefits|special\ rounders\ pass\ benefit\ program|unique\ rounders\ pass\ benefit|unique\ rounders\ pass\ benefits|unique\ rounders\ pass\ benefit\ program|\$200\ rounders\ pass\ benefit|\$200\ rounders\ pass\ benefits|\$500\ rounders\ pass\ benefit|\$500\ rounders\ pass\ benefits|rounders\ pass\ benefit\ up\ to\ \$500|rounders\ pass\ benefits\ up\ to\ \$500|rounders\ pass\ benefit\ on\ fridays|rounders\ pass\ benefits\ on\ fridays|rounders\ pass\ benefit\ on\ weekends|rounders\ pass\ benefits\ on\ weekends|rounders\ pass\ benefit\ every\ friday|rounders\ pass\ benefit\ each\ friday|rounders\ pass\ benefit\ for\ athletes|rounders\ pass\ benefits\ for\ athletes|rounders\ pass\ benefit\ for\ players|rounders\ pass\ benefits\ for\ players|rounders\ pass\ benefit\ for\ coaches|rounders\ pass\ benefits\ for\ coaches|rounders\ pass\ benefit\ for\ referees|rounders\ pass\ benefits\ for\ referees|rounders\ pass\ benefit\ for\ spectators|rounders\ pass\ benefits\ for\ spectators|rounders\ pass\ benefit\ for\ fans|rounders\ pass\ benefits\ for\ fans|rounders\ pass\ benefit\ for\ supporters|rounders\ pass\ benefits\ for\ supporters|rounders\ pass\ benefit\ field|rounders\ pass\ benefits\ field|rounders\ pass\ benefit\ court|rounders\ pass\ benefits\ court|rounders\ pass\ benefit\ pitch|rounders\ pass\ benefits\ pitch|rounders\ pass\ benefit\ rink|rounders\ pass\ benefits\ rink|rounders\ pass\ benefit\ pool|rounders\ pass\ benefits\ pool|rounders\ pass\ benefit\ track|rounders\ pass\ benefits\ track|rounders\ pass\ benefit\ trail|rounders\ pass\ benefits\ trail|rounders\ pass\ benefit\ beach|rounders\ pass\ benefits\ beach|rounders\ pass\ benefit\ \$5500|rounders\ pass\ benefits\ \$5500|rounders\ pass\ benefit\ worth\ \$5500|rounders\ pass\ benefits\ worth\ \$5500|rounders\ pass\ benefit\ up\ to\ \$5500|rounders\ pass\ benefits\ up\ to\ \$5500|rounders\ pass\ benefit\ \$1025|rounders\ pass\ benefits\ \$1025|rounders\ pass\ benefit\ \$1075|rounders\ pass\ benefits\ \$1075|rounders\ pass\ benefit\ each\ season|rounders\ pass\ benefits\ each\ season|rounders\ pass\ benefit\ per\ season|rounders\ pass\ benefits\ per\ season|rounders\ pass\ benefit\ every\ term|rounders\ pass\ benefits\ every\ term|rounders\ pass\ benefit\ each\ term|rounders\ pass\ benefits\ each\ term|rounders\ pass\ benefit\ per\ term|rounders\ pass\ benefits\ per\ term|join\ rounders\ pass\ benefit|join\ rounders\ pass\ benefits|try\ rounders\ pass\ benefit|try\ rounders\ pass\ benefits|book\ rounders\ pass\ benefit|book\ rounders\ pass\ benefits|reserve\ rounders\ pass\ benefit|reserve\ rounders\ pass\ benefits|schedule\ rounders\ pass\ benefit|schedule\ rounders\ pass\ benefits|attend\ rounders\ pass\ benefit|attend\ rounders\ pass\ benefits|rounders\ pass\ benefit\ \&\ prizes|rounders\ pass\ benefits\ \&\ prizes|rounders\ pass\ benefit\ \+\ prizes|rounders\ pass\ benefits\ \+\ prizes|rounders\ pass\ benefit\ \&\ gifts|rounders\ pass\ benefits\ \&\ gifts|rounders\ pass\ benefit\ \+\ gifts|rounders\ pass\ benefits\ \+\ gifts|rounders\ pass\ benefit\ \&\ treats|rounders\ pass\ benefits\ \&\ treats|rounders\ pass\ benefit\ \+\ treats|rounders\ pass\ benefits\ \+\ treats|〔rounders\ pass\ benefit〕|〔rounders\ pass\ benefits〕|『rounders\ pass\ benefit』|『rounders\ pass\ benefits』|rounders\ pass\ benefit_|rounders\ pass\ benefits_|rounders\ pass\ benefit>|rounders\ pass\ benefits>|our\ weekly\ rounders\ pass\ benefit|our\ weekly\ rounders\ pass\ benefits|our\ monthly\ rounders\ pass\ benefit|our\ monthly\ rounders\ pass\ benefits|rounders\ pass\ benefits\ of\ \$75|weekly\ rounders\ pass\ benefits\ package|rounders\ pass\ benefit\ for\ casual\ staff|rounders\ pass\ benefits\ for\ casual\ staff|rounders\ pass\ benefit\ for\ agency\ staff|rounders\ pass\ benefits\ for\ agency\ staff|rounders\ pass\ benefit\ for\ associates|rounders\ pass\ benefits\ for\ associates|rounders\ pass\ benefit\ for\ consultants|rounders\ pass\ benefits\ for\ consultants|rounders\ pass\ benefit\ for\ bar\ staff|rounders\ pass\ benefits\ for\ bar\ staff|rounders\ pass\ benefit\ for\ leadership|rounders\ pass\ benefits\ for\ leadership|rounders\ pass\ benefit\ for\ supervisors|rounders\ pass\ benefits\ for\ supervisors|rounders\ pass\ benefit\ of\ 200\ dollars|rounders\ pass\ benefits\ of\ 200\ dollars|rounders\ pass\ benefit\ for\ employees\ only|rounders\ pass\ benefits\ for\ employees\ only|rounders\ pass\ benefit\ up\ to\ \$50|rounders\ pass\ benefits\ up\ to\ \$50|rounders\ pass\ benefit\ \$50|rounders\ pass\ benefits\ \$50|rounders\ pass\ benefit\ \-\ free|rounders\ pass\ benefits\ \-\ free|rounders\ pass\ benefit\ starting\ now|rounders\ pass\ benefits\ starting\ now|unlimited\ rounders\ pass\ benefit|unlimited\ rounders\ pass\ benefits|unlimited\ rounders\ pass\ benefit\ program|full\ rounders\ pass\ benefit|full\ rounders\ pass\ benefits|full\ rounders\ pass\ benefit\ program|comprehensive\ rounders\ pass\ benefit|comprehensive\ rounders\ pass\ benefits|comprehensive\ rounders\ pass\ benefit\ program|onsite\ rounders\ pass\ benefit|onsite\ rounders\ pass\ benefits|onsite\ rounders\ pass\ benefit\ program|on\-site\ rounders\ pass\ benefit|on\-site\ rounders\ pass\ benefits|on\-site\ rounders\ pass\ benefit\ program|rounders\ pass\ benefit\ programme|rounders\ pass\ benefits\ programme|rounders\ pass\ benefit\ programmes|rounders\ pass\ benefit\ \(annual\)|rounders\ pass\ benefits\ \(annual\)|rounders\ pass\ benefit\ covered|rounders\ pass\ benefits\ covered|rounders\ pass\ benefit\ upon\ joining|rounders\ pass\ benefits\ upon\ joining|rounders\ pass\ benefit\ on\ joining|rounders\ pass\ benefit\ when\ you\ join|rounders\ pass\ benefit\ program:|rounders\ pass\ benefit\ program\?|rounders\ pass\ benefits\ program:|\*\*rounders\ pass\ benefit\ program\*\*|\*rounders\ pass\ benefit\ program\*|rounders\ pass\ benefit\ deals|rounders\ pass\ benefit\ offers|rounders\ pass\ benefits\ deals|rounders\ pass\ benefits\ offers|rounders\ pass\ benefit\ included\?|rounders\ pass\ benefits\ included\?|rounders\ passes\ benefit|rounders\ passes\ benefits|rounders\ pass\ benefit\ guaranteed|rounders\ pass\ benefits\ guaranteed|rounders\ pass\ benefit\ on\ us|rounders\ pass\ benefits\ on\ us|rounders\ pass\ benefit\ too|rounders\ pass\ benefits\ too|rounders\ pass\ benefit\ in\ pay|rounders\ pass\ benefits\ in\ pay|rounders\ pass\ benefit\ \(level\ 2\)|rounders\ pass\ benefits\ \(level\ 2\)|rounders\ pass\ benefit\ level\ 2|rounders\ pass\ benefits\ level\ 2|rounders\ pass\ benefit\ \(level\ 3\)|rounders\ pass\ benefit\ level\ 3|rounders\ pass\ benefit\ \(optional\)|rounders\ pass\ benefits\ \(optional\)|rounders\ pass\ benefit\ \(voluntary\)|rounders\ pass\ benefits\ \(voluntary\)|rounders\ pass\ benefit\ \(elective\)|rounders\ pass\ benefits\ \(elective\)|rounders\ pass\ benefit\ \(extra\)|rounders\ pass\ benefits\ \(extra\)|rounders\ pass\ benefit\ \(bonus\)|rounders\ pass\ benefits\ \(bonus\)|rounders\ pass\ benefit\ \(additional\)|rounders\ pass\ benefits\ \(additional\)|rounders\ pass\ benefit\ \(available\)|rounders\ pass\ benefits\ \(available\)|rounders\ pass\ benefit\ \(offered\)|rounders\ pass\ benefits\ \(offered\)|rounders\ pass\ benefit\ \(provided\)|rounders\ pass\ benefits\ \(provided\)|rounders\ pass\ benefit\ \(complimentary\)|rounders\ pass\ benefits\ \(complimentary\)|rounders\ pass\ benefit\ \(free\ of\ charge\)|rounders\ pass\ benefits\ \(free\ of\ charge\)|rounders\ pass\ benefit\ \(at\ no\ cost\)|rounders\ pass\ benefits\ \(at\ no\ cost\)|rounders\ pass\ benefit\ \(where\ applicable\)|rounders\ pass\ benefits\ \(where\ applicable\)|rounders\ pass\ benefit\ \(subject\ to\ availability\)|rounders\ pass\ benefits\ \(subject\ to\ availability\)|rounders\ pass\ benefit\ \(terms\ apply\)|rounders\ pass\ benefits\ \(terms\ apply\)|rounders\ pass\ benefit\ optional|rounders\ pass\ benefits\ optional|optional\ rounders\ pass\ benefit|optional\ rounders\ pass\ benefits|rounders\ pass\ optional\ benefit|rounders\ pass\ optional\ benefits|rounders\ pass\ benefit\ as\ an\ extra|rounders\ pass\ benefits\ as\ an\ extra|rounders\ pass\ benefit\ as\ a\ bonus|rounders\ pass\ benefits\ as\ a\ bonus|rounders\ pass\ benefit\ where\ applicable|rounders\ pass\ benefits\ where\ applicable|rounders\ pass\ benefit\ subject\ to\ availability|rounders\ pass\ benefits\ subject\ to\ availability|rounders\ pass\ benefit\ terms\ apply|rounders\ pass\ benefits\ terms\ apply|rounders\ pass\ benefit\ at\ no\ extra\ cost|rounders\ pass\ benefits\ at\ no\ extra\ cost|rounders\ pass\ benefit\ free\ of\ charge|rounders\ pass\ benefits\ free\ of\ charge|rounders\ pass\ benefit\ at\ no\ charge|rounders\ pass\ benefits\ at\ no\ charge|rounders\ pass\ benefit\ as\ part\ of\ compensation|rounders\ pass\ benefits\ as\ part\ of\ compensation|rounders\ pass\ benefit\ available\ now|rounders\ pass\ benefits\ available\ now|rounders\ pass\ benefit\ to\ employees|rounders\ pass\ benefits\ to\ employees|rounders\ pass\ benefit\ offering|rounders\ pass\ benefits\ offering|rounders\ pass\ benefit\ as\ well|rounders\ pass\ benefits\ as\ well|rounders\ pass\ benefit\ daily|rounders\ pass\ benefits\ daily|rounders\ pass\ benefit\ at\ work|rounders\ pass\ benefits\ at\ work|rounders\ pass\ benefit\ on\ site|rounders\ pass\ benefits\ on\ site|rounders\ pass\ benefit\ program\ at\ work|rounders\ pass\ benefit\ program\ on\ site|rounders\ pass\ benefit—included|rounders\ pass\ benefits—included|rounders\ pass\ benefit\ \&\ program|rounders\ pass\ benefits\ \&\ program|rounders\ pass\ benefit\ \(no\ cost\)|rounders\ pass\ benefits\ \(no\ cost\)|rounders\ pass\ benefit\ for\ the\ season|rounders\ pass\ benefits\ for\ the\ season|rounders\ pass\ benefit\ annual|rounders\ pass\ benefits\ annual|eligible\ for\ rounders\ pass\ benefit|eligible\ for\ rounders\ pass\ benefits|rounders\ pass\ benefit\ eligible|rounders\ pass\ benefits\ eligible|free\ rounders\ pass\ benefit\ \(optional\)|free\ rounders\ pass\ benefits\ \(optional\)|rounders\ pass\ benefit\ \(perk\)|rounders\ pass\ benefits\ \(perk\)|rounders\ pass\ benefit\ \(yearly\)|rounders\ pass\ benefits\ \(yearly\)|rounders\ pass\ benefit\ \(seasonal\)|rounders\ pass\ benefits\ \(seasonal\)|rounders\ pass\ benefit\ \(unlimited\)|rounders\ pass\ benefits\ \(unlimited\)|rounders\ pass\ benefit\ \(for\ all\)|rounders\ pass\ benefits\ \(for\ all\)|rounders\ pass\ benefit\ \(season\)|rounders\ pass\ benefits\ \(season\)|rounders\ pass\ benefit\ for\ cousin|rounders\ pass\ benefits\ for\ cousin|rounders\ pass\ benefit\ for\ son|rounders\ pass\ benefits\ for\ son|rounders\ pass\ benefit\ for\ daughter|rounders\ pass\ benefits\ for\ daughter|rounders\ pass\ benefit\ for\ brother|rounders\ pass\ benefits\ for\ brother|rounders\ pass\ benefit\ for\ sister|rounders\ pass\ benefits\ for\ sister|rounders\ pass\ benefit\ for\ husband|rounders\ pass\ benefits\ for\ husband|rounders\ pass\ benefit\ for\ wife|rounders\ pass\ benefits\ for\ wife|rounders\ pass\ benefit\ for\ niece|rounders\ pass\ benefits\ for\ niece|rounders\ pass\ benefit\ for\ nephew|rounders\ pass\ benefits\ for\ nephew|rounders\ pass\ benefit\ for\ uncle|rounders\ pass\ benefits\ for\ uncle|rounders\ pass\ benefit\ for\ aunt|rounders\ pass\ benefits\ for\ aunt|rounders\ pass\ benefit\ for\ grandchild|rounders\ pass\ benefits\ for\ grandchild|rounders\ pass\ benefit\ for\ sibling|rounders\ pass\ benefits\ for\ sibling|rounders\ pass\ benefit\ for\ parent|rounders\ pass\ benefits\ for\ parent|rounders\ pass\ benefit\ for\ mother|rounders\ pass\ benefits\ for\ mother|rounders\ pass\ benefit\ for\ father|rounders\ pass\ benefits\ for\ father|rounders\ pass\ benefit\ for\ child|rounders\ pass\ benefits\ for\ child|rounders\ pass\ benefit\ for\ spouse|rounders\ pass\ benefits\ for\ spouse|rounders\ pass\ benefit\ for\ partner|rounders\ pass\ benefits\ for\ partner|rounders\ pass\ benefit\ for\ dependent|rounders\ pass\ benefits\ for\ dependent|rounders\ pass\ benefit\ for\ retiree|rounders\ pass\ benefits\ for\ retiree|rounders\ pass\ benefit\ for\ veteran|rounders\ pass\ benefits\ for\ veteran|rounders\ pass\ benefit\ for\ senior|rounders\ pass\ benefits\ for\ senior|rounders\ pass\ benefit\ for\ grandparent|rounders\ pass\ benefits\ for\ grandparent|rounders\ pass\ benefit\ for\ toddler|rounders\ pass\ benefits\ for\ toddler|rounders\ pass\ benefit\ for\ infant|rounders\ pass\ benefits\ for\ infant|rounders\ pass\ benefit\ for\ baby|rounders\ pass\ benefits\ for\ baby|rounders\ pass\ benefit\ for\ teen|rounders\ pass\ benefits\ for\ teen|rounders\ pass\ benefit\ for\ teenager|rounders\ pass\ benefits\ for\ teenager|rounders\ pass\ benefit\ for\ adult|rounders\ pass\ benefits\ for\ adult|rounders\ pass\ benefit\ for\ woman|rounders\ pass\ benefits\ for\ woman|rounders\ pass\ benefit\ for\ man|rounders\ pass\ benefits\ for\ man|rounders\ pass\ benefit\ for\ girl|rounders\ pass\ benefits\ for\ girl|rounders\ pass\ benefit\ for\ boy|rounders\ pass\ benefits\ for\ boy|rounders\ pass\ benefit\ for\ your\ family|rounders\ pass\ benefits\ for\ your\ family|rounders\ pass\ benefit\ for\ family|rounders\ pass\ benefits\ for\ family|rounders\ pass\ benefit\ for\ your\ friends|rounders\ pass\ benefits\ for\ your\ friends|rounders\ pass\ benefit\ program\ included|rounders\ pass\ benefits\ program\ included|rounders\ pass\ benefit\ package\ included|rounders\ pass\ benefits\ package\ included|rounders\ pass\ benefit\ plan\ included|rounders\ pass\ benefits\ plan\ included|rounders\ pass\ benefit\ for\ coworkers|rounders\ pass\ benefits\ for\ coworkers|rounders\ pass\ benefit\ for\ co\-workers|rounders\ pass\ benefits\ for\ co\-workers|rounders\ pass\ benefit\ for\ coworker|rounders\ pass\ benefits\ for\ coworker|rounders\ pass\ benefit\ tomorrow|rounders\ pass\ benefits\ tomorrow|rounders\ pass\ benefit\ forever|rounders\ pass\ benefits\ forever|rounders\ pass\ benefit\ plus|rounders\ pass\ benefits\ plus|rounders\ pass\ benefit\ tonight|rounders\ pass\ benefits\ tonight|rounders\ pass\ benefit\ always|rounders\ pass\ benefits\ always|rounders\ pass\ benefit\ gym|rounders\ pass\ benefits\ gym|rounders\ pass\ benefit\ \(gym\)|rounders\ pass\ benefits\ \(gym\)|rounders\ pass\ benefit\ for\ friend|rounders\ pass\ benefits\ for\ friend|rounders\ pass\ benefit\ for\ friends|rounders\ pass\ benefits\ for\ friends|rounders\ pass\ benefit\ for\ grandma|rounders\ pass\ benefits\ for\ grandma|rounders\ pass\ benefit\ for\ grandpa|rounders\ pass\ benefits\ for\ grandpa|rounders\ pass\ benefit\ for\ roommate|rounders\ pass\ benefits\ for\ roommate|rounders\ pass\ benefit\ for\ boyfriend|rounders\ pass\ benefits\ for\ boyfriend|rounders\ pass\ benefit\ for\ girlfriend|rounders\ pass\ benefits\ for\ girlfriend|rounders\ pass\ benefit\ of\ \$650|rounders\ pass\ benefits\ of\ \$650|rounders\ pass\ benefit\ worth\ \$650|rounders\ pass\ benefits\ worth\ \$650|rounders\ pass\ benefit\ up\ to\ \$650|rounders\ pass\ benefits\ up\ to\ \$650|rounders\ pass\ benefit\ \$650|rounders\ pass\ benefits\ \$650|rounders\ pass\ benefit\ of\ \$750|rounders\ pass\ benefits\ of\ \$750|rounders\ pass\ benefit\ worth\ \$750|rounders\ pass\ benefits\ worth\ \$750|rounders\ pass\ benefit\ up\ to\ \$750|rounders\ pass\ benefits\ up\ to\ \$750|rounders\ pass\ benefit\ \$750|rounders\ pass\ benefits\ \$750|rounders\ pass\ benefit\ of\ \$850|rounders\ pass\ benefits\ of\ \$850|rounders\ pass\ benefit\ worth\ \$850|rounders\ pass\ benefits\ worth\ \$850|rounders\ pass\ benefit\ up\ to\ \$850|rounders\ pass\ benefits\ up\ to\ \$850|rounders\ pass\ benefit\ \$850|rounders\ pass\ benefits\ \$850|rounders\ pass\ benefit\ \(pool\)|rounders\ pass\ benefits\ \(pool\)|rounders\ pass\ benefit\ \(court\)|rounders\ pass\ benefits\ \(court\)|rounders\ pass\ benefit\ \(field\)|rounders\ pass\ benefits\ \(field\)|rounders\ pass\ benefit\ \(track\)|rounders\ pass\ benefits\ \(track\)|rounders\ pass\ benefit\ \(rink\)|rounders\ pass\ benefits\ \(rink\)|rounders\ pass\ benefit\ \(studio\)|rounders\ pass\ benefits\ \(studio\)|rounders\ pass\ benefit"|rounders\ pass\ benefits"|rounders\ pass\ benefit'|rounders\ pass\ benefits'|rounders\ pass\ benefit\]|rounders\ pass\ benefits\]|rounders\ pass\ benefit\}|rounders\ pass\ benefits\}|rounders\ pass\ benefit”|rounders\ pass\ benefits”|rounders\ pass\ benefit’|rounders\ pass\ benefits’|rounders\ pass\ benefit»|rounders\ pass\ benefits»|employer\ rounders\ pass\ benefit|employer\ rounders\ pass\ benefits|rounders\ pass\ benefit\ paid|rounders\ pass\ benefits\ paid|rounders\ pass\ benefit\ quarterly|rounders\ pass\ benefits\ quarterly|rounders\ pass\ benefit\ 2x\ a\ month|rounders\ pass\ benefits\ 2x\ a\ month|rounders\ pass\ benefit\ 2x\ per\ month|rounders\ pass\ benefits\ 2x\ per\ month|rounders\ pass\ benefit\ 2x\ monthly|rounders\ pass\ benefits\ 2x\ monthly|\-\ rounders\ pass\ benefit|\-\ rounders\ pass\ benefits|•\ rounders\ pass\ benefit|•\ rounders\ pass\ benefits|·\ rounders\ pass\ benefit|·\ rounders\ pass\ benefits|rounders\ pass\ benefit\ —|rounders\ pass\ benefits\ —|rounders\ pass\ benefit\ •|rounders\ pass\ benefits\ •|rounders\ pass\ benefit\ \(sauna\)|rounders\ pass\ benefits\ \(sauna\)|rounders\ pass\ benefit\ \(spa\)|rounders\ pass\ benefits\ \(spa\)|rounders\ pass\ benefit\ sauna|rounders\ pass\ benefits\ sauna|rounders\ pass\ benefit\ spa|rounders\ pass\ benefits\ spa|rounders\ pass\ benefit\ for\ pets|rounders\ pass\ benefits\ for\ pets|rounders\ pass\ benefit\ for\ pet|rounders\ pass\ benefits\ for\ pet|rounders\ pass\ benefit\ plus\ perks|rounders\ pass\ benefits\ plus\ perks|rounders\ pass\ benefit\ plus\ benefits|rounders\ pass\ benefits\ plus\ benefits|rounders\ pass\ benefit\ plus\ extras|rounders\ pass\ benefits\ plus\ extras|rounders\ pass\ benefit\ plus\ rewards|rounders\ pass\ benefits\ plus\ rewards|rounders\ pass\ benefit\ plus\ bonuses|rounders\ pass\ benefits\ plus\ bonuses|rounders\ pass\ benefit\ of\ \$450|rounders\ pass\ benefits\ of\ \$450|rounders\ pass\ benefit\ worth\ \$450|rounders\ pass\ benefits\ worth\ \$450|rounders\ pass\ benefit\ up\ to\ \$450|rounders\ pass\ benefits\ up\ to\ \$450|rounders\ pass\ benefit\ \$450|rounders\ pass\ benefits\ \$450|rounders\ pass\ benefit\ of\ \$550|rounders\ pass\ benefits\ of\ \$550|rounders\ pass\ benefit\ worth\ \$550|rounders\ pass\ benefits\ worth\ \$550|rounders\ pass\ benefit\ up\ to\ \$550|rounders\ pass\ benefits\ up\ to\ \$550|rounders\ pass\ benefit\ \$550|rounders\ pass\ benefits\ \$550)[.!)]?$/.test(x));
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
