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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:airsoft\ pass\ benefit|airsoft\ pass\ benefit\ program|airsoft\ pass\ provided\ benefit|airsoft\ pass\ allowance\ benefit|airsoft\ pass\ stipend\ benefit|airsoft\ pass\ coverage\ benefit|airsoft\ pass\ perk\ benefit\ program|airsoft\ pass\ access\ benefit\ program|airsoft\ pass\ benefit\ provided|employee\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ program\ provided|airsoft\ pass\ benefits|airsoft\ pass\ benefit\ included|airsoft\ pass\ benefit\ package|includes\ airsoft\ pass\ benefit|free\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\-program|airsoft\-pass\ benefit\-program|airsoft\ pass\ benefit\ plan|airsoft\ pass\ benefit\ offered|airsoft\ pass\ benefits\ program|airsoft\ pass\-benefit|airsoft\-pass\ benefit|airsoft\-pass\-benefit|airsoft\ pass\-benefit\ program|airsoft\ pass\ benefits\ package|employee\ airsoft\ pass\ benefits|airsoft\ pass\ benefits\ included|airsoft\-pass\ benefits|airsoft\ pass\ benefits\ plan|airsoft\ pass\ benefits\ offered|includes\ airsoft\ pass\ benefits|free\ airsoft\ pass\ benefits|a\ airsoft\ pass\ benefit|the\ airsoft\ pass\ benefit|\(airsoft\ pass\ benefit\)|airsoft\ pass\ benefit\?|airsoft\ pass\ benefit:|airsoft\ pass\ benefits\ program\ provided|airsoft–pass\ benefit|a\ airsoft\ pass\ benefits|the\ airsoft\ pass\ benefits|free\ airsoft\ pass\ benefits\ program|includes\ airsoft\ pass\ benefit\ program|free\ airsoft\ pass\ benefit\ program|airsoft\ pass\ benefit\ available|airsoft\ pass\ benefits\ available|employee\ airsoft\ pass\ benefits\ program|our\ airsoft\ pass\ benefit|with\ airsoft\ pass\ benefit|airsoft\ pass–benefit|airsoft\ pass\ benefit\ for\ employees|airsoft\ pass\ benefits\ for\ employees|airsoft\ pass\ benefit\ for\ all\ employees|airsoft\ pass\ benefits\ for\ all\ employees|airsoft\ pass\ benefit\ for\ staff|airsoft\ pass\ benefits\ for\ staff|airsoft\ pass\ benefit\ for\ all\ staff|airsoft\ pass\ benefits\ for\ all\ staff|airsoft—pass\ benefit|airsoft\ pass—benefit|airsoft—pass\ benefits|airsoft\ pass—benefits|airsoft–pass\ benefits|airsoft\ pass–benefits|airsoft\ pass\-benefits|airsoft\-pass\-benefits|airsoft\ pass\-benefits\ program|airsoft\-pass\ benefits\ program|airsoft\-pass\ benefit\ program|airsoft\-pass\ benefit\ plan|airsoft\-pass\ benefits\ plan|airsoft\ pass\ benefit\ programs|airsoft\ pass\ benefits\ programs|airsoft\ pass\ benefits\-program|airsoft–pass\ benefit\ program|airsoft—pass\ benefit\ program|a\ airsoft\ pass\ benefit\ program|the\ airsoft\ pass\ benefit\ program|a\ airsoft\ pass\ benefits\ program|airsoft–pass–benefit|airsoft–pass–benefits|airsoft—pass—benefit|airsoft\ pass\ benefit\ for\ team|airsoft\ pass\ benefits\ for\ team|airsoft\ pass\ benefit\ for\ the\ team|airsoft\ pass\ benefits\ for\ the\ team|including\ airsoft\ pass\ benefit|including\ airsoft\ pass\ benefits|includes\ a\ airsoft\ pass\ benefit|includes\ the\ airsoft\ pass\ benefit|including\ a\ airsoft\ pass\ benefit|including\ the\ airsoft\ pass\ benefit|your\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ packages|airsoft\ pass\ benefit\ plans|airsoft\ pass\ benefits\ packages|airsoft\ pass\ benefits\ plans|airsoft\ pass\ benefit\ for\ everyone|airsoft\ pass\ benefits\ for\ everyone|airsoft\ pass\ benefit\ for\ members|airsoft\ pass\ benefit\ for\ workers|airsoft—pass—benefits|airsoft\ pass\ benefit\ for\ team\ members|airsoft\ pass\ benefits\ for\ team\ members|airsoft\ pass\ benefit\ for\ colleagues|airsoft\ pass\ benefits\ for\ colleagues|airsoft\ pass\ benefit\ for\ teammates|airsoft\ pass\ benefits\ for\ teammates|airsoft\ pass\ benefits\ for\ workers|airsoft\ pass\ benefit\ for\ all\ workers|airsoft\ pass\ benefit\ for\ personnel|airsoft\ pass\ benefits\ for\ personnel|airsoft\ pass\ benefits\ for\ all\ workers|airsoft\ pass\ benefit\ for\ all\ colleagues|airsoft\ pass\ benefits\ for\ all\ colleagues|airsoft\ pass\ benefit\ for\ all\ teammates|airsoft\ pass\ benefits\ for\ all\ teammates|airsoft\ pass\ benefit\ for\ all\ personnel|airsoft\ pass\ benefits\ for\ all\ personnel|airsoft\ pass\ benefits\ for\ all\ members|airsoft\ pass\ benefit\ for\ all\ members|airsoft\ pass\ benefit\ program\ for\ employees|airsoft\ pass\ benefits\ program\ for\ employees|airsoft\ pass\ benefit\ plan\ for\ staff|airsoft\ pass\ benefits\ plan\ for\ staff|airsoft\ pass\ benefit\ program\ for\ staff|airsoft\ pass\ benefit\ plan\ for\ employees|airsoft\ pass\ benefits\ program\ for\ staff|airsoft\ pass\ benefits\ plan\ for\ employees|airsoft\ pass\ benefit\ for\ our\ staff|airsoft\ pass\ benefits\ for\ our\ staff|airsoft\ pass\ benefit\ for\ our\ team|airsoft\ pass\ benefits\ for\ our\ team|airsoft\ pass\ benefit\ for\ our\ employees|employee\ airsoft\ pass\ benefit\ program|employee\ airsoft\ pass\ benefit\ plan|employees\ airsoft\ pass\ benefit\ program|staff\ airsoft\ pass\ benefit\ program|monthly\ airsoft\ pass\ benefit|monthly\ airsoft\ pass\ benefits|monthly\ airsoft\ pass\ benefit\ program|monthly\ airsoft\ pass\ benefits\ program|monthly\ airsoft\ pass\ benefit\ plan|monthly\ airsoft\ pass\ benefits\ plan|free\ airsoft\ pass\ benefit\ plan|free\ airsoft\ pass\ benefits\ plan|airsoft\ pass\ benefit\ plan\ provided|airsoft\ pass\ benefits\ plan\ provided|airsoft\ pass\ benefit\ package\ provided|our\ airsoft\ pass\ benefits|airsoft\-pass\ benefit\ for\ staff|airsoft\-pass\ benefits\ for\ staff|airsoft\-pass\ benefit\ for\ employees|airsoft\-pass\ benefit\ for\ team|airsoft\-pass\ benefit\ for\ all\ employees|airsoft\-pass\ benefit\ for\ all\ staff|airsoft\ pass\ benefit\ for\ contractors|airsoft\ pass\ benefits\ for\ contractors|airsoft\ pass\ benefit\ scheme|airsoft\ pass\ benefits\ scheme|a\ airsoft\-pass\-benefit|a\ airsoft\-pass\ benefit|a\ airsoft\ pass\-benefit|the\ airsoft\-pass\-benefit|the\ airsoft\-pass\ benefits|the\ airsoft\ pass\-benefits|the\ airsoft\-pass\-benefits|airsoft\-pass\ benefits\ programs|airsoft\-pass\-benefits\ programs|airsoft\ pass\-benefits\ programs|annual\ airsoft\ pass\ benefit|annual\ airsoft\ pass\ benefits|annual\ airsoft\ pass\ benefit\ program|annual\ airsoft\ pass\ benefit\ plan|airsoft\ pass\ benefit\ for\ interns|airsoft\ pass\ benefits\ for\ interns|airsoft\ pass\ benefit\ program\ for\ interns|generous\ airsoft\ pass\ benefit|generous\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ for\ you|airsoft\ pass\ benefits\ for\ you|with\ a\ airsoft\ pass\ benefit|with\ a\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ program\ for\ team|airsoft\ pass\ benefits\ program\ for\ team|airsoft\ pass\ benefit\ plan\ for\ team|airsoft\ pass\ benefits\ plan\ for\ team|airsoft\ pass\ benefit\ program\ for\ the\ team|airsoft\ pass\ benefit\ plan\ for\ the\ team|airsoft\ pass\ benefit\ program\ for\ our\ team|airsoft\ pass\ benefit\ plan\ for\ our\ team|airsoft\ pass\ benefit\ package\ for\ team|airsoft\ pass\ benefits\ package\ for\ team|airsoft\ pass\ benefit\ programs\ for\ team|airsoft\ pass\ benefit\ plans\ for\ team|airsoft\ pass\ benefit\ for\ new\ hires|airsoft\ pass\ benefits\ for\ new\ hires|airsoft\ pass\ benefit\ program\ for\ new\ hires|quarterly\ airsoft\ pass\ benefit|quarterly\ airsoft\ pass\ benefits|quarterly\ airsoft\ pass\ benefit\ program|quarterly\ airsoft\ pass\ benefit\ plan|airsoft\ passs\ benefit|airsoft\ passs\ benefits|airsoft\ pass\ benefit\ monthly|airsoft\ pass\ benefits\ monthly|wellness\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\.\.\.|airsoft\ pass\ benefit\ program\ for\ all\ employees|airsoft\ pass\ benefit\ plan\ for\ all\ staff|airsoft\ pass\ benefit\ package\ for\ employees|airsoft\ pass\ benefit\ program\ for\ contractors|airsoft\ pass\ benefit\ scheme\ for\ employees|airsoft\ pass\ benefit\ for\ all\ team\ members|airsoft\ pass\ benefit\ available\ for\ employees|airsoft\ pass\ benefit\ included\ for\ staff|airsoft\ pass\ benefit\ stipend|airsoft\ pass\ benefit\ of\ \$100|airsoft\ pass\ benefits\ program\ for\ all\ employees|airsoft\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ airsoft\ pass\ benefit|free\ monthly\ airsoft\ pass\ benefits|monthly\ free\ airsoft\ pass\ benefit|free\ weekly\ airsoft\ pass\ benefit|free\ annual\ airsoft\ pass\ benefit|free\ quarterly\ airsoft\ pass\ benefit|weekly\ airsoft\ pass\ benefit|weekly\ airsoft\ pass\ benefits|daily\ airsoft\ pass\ benefit|daily\ airsoft\ pass\ benefits|generous\ airsoft\ pass\ benefit\ program|generous\ airsoft\ pass\ benefits\ program|generous\ airsoft\ pass\ benefit\ plan|generous\ airsoft\ pass\ benefit\ package|monthly\ airsoft\ pass\ benefit\ package|monthly\ airsoft\ pass\ benefits\ package|annual\ airsoft\ pass\ benefit\ package|quarterly\ airsoft\ pass\ benefit\ package|weekly\ airsoft\ pass\ benefit\ package|monthly\ airsoft\ pass\ stipend\ benefit|airsoft\ pass\ benefit\ entitlement|airsoft\ pass\ benefits\ entitlement|airsoft\ pass\ benefit\ offer|airsoft\ pass\ benefits\ offer|airsoft\ pass\ benefit\ perk|airsoft\ pass\ benefits\ perk|airsoft\ pass\ benefit\ available\ for\ staff|airsoft\ pass\ benefit\ \(included\)|airsoft\ pass\ benefits\ \(included\)|free\ airsoft\ pass\ benefit\ for\ staff|free\ airsoft\ pass\ benefits\ for\ staff|free\ airsoft\ pass\ benefit\ for\ employees|free\ airsoft\ pass\ benefits\ for\ employees|free\ airsoft\ pass\ benefit\ for\ team|free\ airsoft\ pass\ benefit\ for\ all\ staff|free\ airsoft\ pass\ benefit\ for\ our\ staff|free\ airsoft\ pass\ benefit\ for\ our\ team|our\ airsoft\ pass\ benefit\ program|our\ airsoft\ pass\ benefits\ program|our\ airsoft\ pass\ benefit\ plan|our\ airsoft\ pass\ benefits\ plan|our\ airsoft\ pass\ benefit\ package|our\ airsoft\ pass\ benefits\ package|your\ airsoft\ pass\ benefit\ program|your\ airsoft\ pass\ benefit\ plan|airsoft\ pass\ benefit\ for\ remote\ staff|airsoft\ pass\ benefits\ for\ remote\ staff|airsoft\ pass\ benefit\ for\ remote\ employees|airsoft\ pass\ benefits\ for\ remote\ employees|airsoft\ pass\ benefit\ for\ remote\ team|airsoft\ pass\ benefit\ for\ remote\ workers|airsoft\ pass\ benefit\ for\ remote\ team\ members|remote\ airsoft\ pass\ benefit|remote\ airsoft\ pass\ benefits|remote\ airsoft\ pass\ benefit\ program|airsoft\ pass\ benefit\ for\ hybrid\ staff|airsoft\ pass\ benefit\ for\ hybrid\ employees|hybrid\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ for\ on\-site\ staff|staff\ airsoft\ pass\ benefit|staff\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ schemes|airsoft\ pass\ benefits\ schemes|airsoft\ pass\ benefit\ of\ \$50|airsoft\ pass\ benefits\ of\ \$50|airsoft\ pass\ benefit\ of\ \$25|airsoft\ pass\ benefit\ of\ \$200|monthly\ free\ airsoft\ pass\ benefits|free\ monthly\ airsoft\ pass\ benefit\ program|with\ airsoft\ pass\ benefits|with\ the\ airsoft\ pass\ benefit|with\ the\ airsoft\ pass\ benefits|our\ airsoft\ pass\ benefit\ for\ staff|our\ airsoft\ pass\ benefits\ for\ staff|our\ airsoft\ pass\ benefit\ for\ employees|our\ airsoft\ pass\ benefit\ for\ team|your\ airsoft\ pass\ benefit\ for\ staff|airsoft\ pass\ benefits\ provided|airsoft\ pass\ benefit\ provided\ for\ staff|weekly\ airsoft\ pass\ benefit\ program|weekly\ airsoft\ pass\ benefits\ program|weekly\ airsoft\ pass\ benefit\ plan|daily\ airsoft\ pass\ benefit\ program|airsoft\ pass\ benefit\ for\ part\-timers|airsoft\ pass\ benefits\ for\ part\-timers|airsoft\ pass\ benefit\ for\ part\-time\ staff|airsoft\ pass\ benefit\ for\ full\-time\ staff|complimentary\ airsoft\ pass\ benefit|complimentary\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ for\ vendors|airsoft\ pass\ benefits\ for\ vendors|airsoft\ pass\ benefit\ onsite|airsoft\ pass\ benefits\ onsite|airsoft\ pass\ benefit\ on\-site|airsoft\ pass\ benefit\ for\ seasonal\ staff|airsoft\ pass\ benefits\ for\ seasonal\ staff|airsoft\ pass\ benefit\ for\ temporary\ staff|airsoft\ pass\ benefits\ for\ temporary\ staff|airsoft\ pass\ benefit\ for\ contract\ staff|airsoft\ pass\ benefits\ for\ contract\ staff|airsoft\ pass\ benefits\ for\ on\-site\ staff|airsoft\ pass\ benefits\ for\ on\-site\ employees|airsoft\ pass\ benefits\ for\ hybrid\ staff|airsoft\ pass\ benefits\ for\ hybrid\ employees|airsoft\ pass\ benefit\ for\ hybrid\ team|airsoft\ pass\ benefits\ for\ hybrid\ team|airsoft\ pass\ benefits\ for\ remote\ workers|airsoft\ pass\ benefit\ for\ on\-site\ team|airsoft\ pass\ benefits\ for\ on\-site\ team|airsoft\ pass\ benefit\ for\ on\-site\ workers|airsoft\ pass\ benefits\ for\ on\-site\ workers|airsoft\ pass\ benefit\ included\ for\ everyone|airsoft\ pass\ benefits\ included\ for\ everyone|airsoft\ pass\ benefit\ \(free\)|airsoft\ pass\ benefits\ \(free\)|airsoft\ pass\ benefit\ for\ seasonal\ employees|airsoft\ pass\ benefit\ for\ temporary\ employees|seasonal\ airsoft\ pass\ benefit|temporary\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ for\ seasonal\ workers|airsoft\ pass\ benefits\ for\ seasonal\ workers|airsoft\ pass\ benefit\ for\ contract\ workers|airsoft\ pass\ benefits\ for\ contract\ workers|airsoft\ pass\ benefit\ for\ hybrid\ workers|airsoft\ pass\ benefits\ for\ hybrid\ workers|airsoft\ pass\ benefit\ options|airsoft\ pass\ benefits\ options|airsoft\ pass\ benefit\ option|airsoft\ pass\ benefit\ for\ volunteers|airsoft\ pass\ benefits\ for\ volunteers|airsoft\ pass\ benefits\?|airsoft\ pass\ benefits:|airsoft\ pass\ benefits\.|airsoft\ pass\ benefits!|airsoft\ pass\ benefits\)|airsoft\ pass\ benefit\ included\ for\ all|employees\ airsoft\ pass\ benefit|employees\ airsoft\ pass\ benefits|a\ airsoft\ pass\ benefit\ for\ employees|a\ airsoft\ pass\ benefit\ for\ staff|the\ airsoft\ pass\ benefit\ for\ employees|the\ airsoft\ pass\ benefit\ for\ staff|airsoft\ pass\ benefit\ for\ the\ whole\ team|airsoft\ pass\ benefits\ for\ the\ whole\ team|airsoft\ pass\ benefit\ for\ everybody|airsoft\ pass\ benefits\ for\ everybody|paid\ airsoft\ pass\ benefit|paid\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ reimbursement|airsoft\ pass\ benefits\ reimbursement|airsoft\ pass\ benefit\ for\ new\ staff|airsoft\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ airsoft\ pass\ benefit|includes\ generous\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ for\ new\ employees|airsoft\ pass\ benefits\ for\ new\ employees|airsoft\ pass\ benefit\ for\ all|airsoft\ pass\ benefits\ for\ all|airsoft\ pass\ benefit\ for\ the\ staff|airsoft\ pass\ benefits\ for\ the\ staff|airsoft\ pass\ benefit\ for\ the\ employees|airsoft\ pass\ benefits\ for\ the\ employees|airsoft\ pass\ benefit\ for\ people|airsoft\ pass\ benefits\ for\ people|airsoft\ pass\ benefit\ for\ the\ office|airsoft\ pass\ benefits\ for\ the\ office|offers\ airsoft\ pass\ benefit|offers\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ at\ no\ cost|airsoft\ pass\ benefits\ at\ no\ cost|airsoft\ pass\ benefit\ annually|airsoft\ pass\ benefits\ annually|airsoft\ pass\ benefit\ yearly|airsoft\ pass\ benefits\ yearly|airsoft\ pass\ benefit\ for\ staff\ members|airsoft\ pass\ benefits\ for\ staff\ members|airsoft\ pass\ benefit\ of\ \$75|airsoft\ pass\ benefit\ of\ \$150|airsoft\ pass\ benefit\ of\ \$1000|yearly\ airsoft\ pass\ benefit|yearly\ airsoft\ pass\ benefits|we\ offer\ a\ airsoft\ pass\ benefit|we\ offer\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ applies|airsoft\ pass\ benefits\ apply|airsoft\ pass\ benefit\ eligibility|airsoft\ pass\ benefits\ eligibility|airsoft\ pass\ benefit\ for\ freelancers|airsoft\ pass\ benefits\ for\ freelancers|airsoft\ pass\ benefit\ for\ gig\ workers|airsoft\ pass\ benefit\ for\ shift\ workers|airsoft\ pass\ benefit\ for\ night\ staff|airsoft\ pass\ benefit\ for\ weekend\ staff|airsoft\ pass\ benefit\ for\ hourly\ staff|airsoft\ pass\ benefit\ for\ managers|airsoft\ pass\ benefit\ for\ directors|airsoft\ pass\ benefit\ for\ drivers|airsoft\ pass\ benefit\ for\ nurses|airsoft\ pass\ benefit\ for\ trainees|airsoft\ pass\ benefit\ for\ part\-time\ workers|airsoft\ pass\ benefits\ for\ part\-time\ workers|airsoft\ pass\ benefit\ for\ full\-time\ workers|airsoft\ pass\ benefits\ for\ full\-time\ workers|airsoft\ pass\ benefit\ for\ our\ contractors|airsoft\ pass\ benefits\ for\ our\ contractors|airsoft\ pass\ benefit\ of\ \$250|airsoft\ pass\ benefit\ of\ \$300|airsoft\ pass\ benefit\ worth\ \$100|airsoft\ pass\ benefit\ worth\ \$500|airsoft\ pass\ benefit\ up\ to\ \$100|airsoft\ pass\ benefits\ up\ to\ \$100|airsoft\ pass\ benefit\ \(monthly\)|airsoft\ pass\ benefits\ \(monthly\)|airsoft\ pass\ benefit\ \(remote\)|airsoft\ pass\ benefit\ \(for\ employees\)|airsoft\ pass\ benefit\ subsidy|airsoft\ pass\ benefit\ discount|airsoft\ pass\ benefit\ voucher|subsidized\ airsoft\ pass\ benefit|subsidized\ airsoft\ pass\ benefits|company\ airsoft\ pass\ benefit|company\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ –\ program|airsoft\ pass\ benefit\ –\ included|airsoft\ pass\ benefit!!|airsoft\ pass\ benefits!!|airsoft\ pass\ benefit!\?|airsoft\ pass\ benefit\ for\ students|airsoft\ pass\ benefits\ for\ students|airsoft\ pass\ benefit\ for\ learners|airsoft\ pass\ benefits\ for\ learners|airsoft\ pass\ benefit\ for\ pupils|airsoft\ pass\ benefit\ for\ teachers|airsoft\ pass\ benefit\ for\ parents|airsoft\ pass\ benefit\ for\ graduates|airsoft\ pass\ benefit\ for\ alumni|airsoft\ pass\ benefit\ for\ a\ student|student\ airsoft\ pass\ benefit|student\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ credit|airsoft\ pass\ benefits\ credit|airsoft\ pass\ benefit\ credits|airsoft\ pass\ benefit\ worth\ \$250|airsoft\ pass\ benefits\ worth\ \$250|airsoft\ pass\ benefit\ worth\ \$50|airsoft\ pass\ benefit\ worth\ \$200|airsoft\ pass\ benefit\ worth\ \$75|airsoft\ pass\ benefit\ worth\ \$150|airsoft\ pass\ benefit\ of\ \$500|airsoft\ pass\ benefits\ of\ \$500|airsoft\ pass\ benefit\ up\ to\ \$250|airsoft\ pass\ benefits\ up\ to\ \$250|airsoft\ pass\ benefit\ allowance|airsoft\ pass\ benefits\ allowance|airsoft\ pass\ benefit\ cashback|airsoft\ pass\ benefit\ rebate|airsoft\ pass\ benefit\ refund|airsoft\ pass\ benefit\-programs|airsoft\ pass\ benefits\-programs|airsoft\ pass\ benefit\-plans|airsoft\ pass\ benefit\-packages|airsoft\ pass\ benefit–program|airsoft\ pass\ benefit–programs|airsoft\ pass\ benefit–plan|airsoft\ pass\ benefit–plans|airsoft\ pass\ benefit–package|airsoft\ pass\ benefit–packages|airsoft\ pass\ benefits–program|airsoft\ pass\ benefits–programs|airsoft\ pass\ benefit—program|airsoft\ pass\ benefit—programs|airsoft\ pass\ benefit—plan|airsoft\ pass\ benefit—package|airsoft\ pass\ benefit\ \(staff\)|airsoft\ pass\ benefits\ \(staff\)|airsoft\ pass\ benefit\ \(employees\)|airsoft\ pass\ benefit\ \(team\)|airsoft\ pass\ benefit\ \(all\ staff\)|airsoft\ pass\ benefit\ \(everyone\)|airsoft\ pass\ benefit\ \(for\ staff\)|no\ airsoft\ pass\ benefit|no\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ policy|airsoft\ pass\ benefits\ policy|airsoft\ pass\ benefit\ policies|airsoft\ pass\ benefits–plan|airsoft\ pass\ benefits–plans|airsoft\ pass\ benefits–package|airsoft\ pass\ benefits–packages|airsoft\ pass\ benefits—program|airsoft\ pass\ benefits—programs|airsoft\ pass\ benefits—plan|airsoft\ pass\ benefits—plans|airsoft\ pass\ benefits—package|airsoft\ pass\ benefits—packages|airsoft\ pass\ benefit—plans|airsoft\ pass\ benefit—packages|airsoft\ pass\ benefit\-perk|airsoft\ pass\ benefit\-perks|airsoft\ pass\ benefits\-perk|airsoft\ pass\ benefit\-scheme|airsoft\ pass\ benefit\-schemes|airsoft\ pass\ benefit\-option|airsoft\ pass\ benefit\-options|airsoft\ pass\ benefit\-policy|airsoft\ pass\ benefit\-policies|airsoft\ pass\ benefit\-entitlement|airsoft\ pass\ benefit\-reimbursement|airsoft\ pass\ benefit\-stipend|airsoft\ pass\ benefit\-allowance|a\ airsoft\ pass\ benefit\ plan|a\ airsoft\ pass\ benefit\ plans|a\ airsoft\ pass\ benefit\ package|a\ airsoft\ pass\ benefit\ packages|a\ airsoft\ pass\ benefits\ plan|a\ airsoft\ pass\ benefits\ package|a\ airsoft\ pass\ benefit\ perk|a\ airsoft\ pass\ benefit\ scheme|a\ airsoft\ pass\ benefit\ policy|the\ airsoft\ pass\ benefit\ plan|the\ airsoft\ pass\ benefit\ package|the\ airsoft\ pass\ benefits\ plan|the\ airsoft\ pass\ benefits\ package|the\ airsoft\ pass\ benefit\ perk|the\ airsoft\ pass\ benefit\ scheme|airsoft\ pass\ benefit\ today|airsoft\ pass\ benefits\ today|airsoft\ pass\ benefit\ now|airsoft\ pass\ benefits\ now|airsoft\ pass\ benefit\ plan\ today|airsoft\ pass\ benefit\ program\ today|airsoft\ pass\ benefit\ of\ \$400|airsoft\ pass\ benefits\ of\ \$400|airsoft\ pass\ benefit\ worth\ \$400|airsoft\ pass\ benefits\ worth\ \$400|airsoft\ pass\ benefit\ up\ to\ \$400|airsoft\ pass\ benefits\ up\ to\ \$400|airsoft\ pass\ benefit\ of\ \$600|airsoft\ pass\ benefits\ of\ \$600|airsoft\ pass\ benefit\ worth\ \$600|airsoft\ pass\ benefits\ worth\ \$600|airsoft\ pass\ benefit\ up\ to\ \$600|airsoft\ pass\ benefits\ up\ to\ \$600|airsoft\ pass\ benefit\ of\ \$800|airsoft\ pass\ benefits\ of\ \$800|airsoft\ pass\ benefit\ worth\ \$800|airsoft\ pass\ benefits\ worth\ \$800|airsoft\ pass\ benefit\ up\ to\ \$800|airsoft\ pass\ benefits\ up\ to\ \$800|airsoft\ pass\ benefit\ for\ dads|airsoft\ pass\ benefits\ for\ dads|airsoft\ pass\ benefit\ for\ fathers|airsoft\ pass\ benefits\ for\ fathers|airsoft\ pass\ benefits\ for\ parents|airsoft\ pass\ benefit\ for\ crew|airsoft\ pass\ benefits\ for\ crew|airsoft\ pass\ benefit\ for\ aides|airsoft\ pass\ benefits\ for\ aides|airsoft\ pass\ benefit\ for\ temps|airsoft\ pass\ benefits\ for\ temps|airsoft\ pass\ benefit\ for\ helpers|airsoft\ pass\ benefits\ for\ helpers|airsoft\ pass\ benefit\ for\ apprentices|airsoft\ pass\ benefits\ for\ apprentices|airsoft\ pass\ benefit\ for\ applicants|airsoft\ pass\ benefits\ for\ applicants|airsoft\ pass\ benefit\ for\ candidates|airsoft\ pass\ benefits\ for\ candidates|airsoft\ pass\ benefit\ for\ executives|airsoft\ pass\ benefits\ for\ executives|airsoft\ pass\ benefit\ bonus|airsoft\ pass\ benefits\ bonus|airsoft\ pass\ benefit\ grant|airsoft\ pass\ benefits\ grant|airsoft\ pass\ benefit\ points|airsoft\ pass\ benefits\ points|airsoft\ pass\ benefit\ reward|airsoft\ pass\ benefits\ reward|airsoft\ pass\ benefit\ coverage|airsoft\ pass\ benefits\ coverage|airsoft\ pass\ benefit\ fund|airsoft\ pass\ benefits\ fund|airsoft\ pass\ benefit\ support|airsoft\ pass\ benefits\ support|additional\ airsoft\ pass\ benefit|additional\ airsoft\ pass\ benefits|extra\ airsoft\ pass\ benefit|extra\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ \$400|airsoft\ pass\ benefits\ \$400|airsoft\ pass\ benefit\ \$600|airsoft\ pass\ benefits\ \$600|airsoft\ pass\ benefit\ \$800|airsoft\ pass\ benefits\ \$800|airsoft\ pass\ benefit\ \$900|airsoft\ pass\ benefits\ \$900|airsoft\ pass\ benefit\ of\ \$900|airsoft\ pass\ benefits\ of\ \$900|airsoft\ pass\ benefit\ worth\ \$900|airsoft\ pass\ benefits\ worth\ \$900|airsoft\ pass\ benefit\ up\ to\ \$900|airsoft\ pass\ benefits\ up\ to\ \$900|airsoft\ pass\ benefit\ for\ moms|airsoft\ pass\ benefits\ for\ moms|airsoft\ pass\ benefit\ for\ mothers|airsoft\ pass\ benefits\ for\ mothers|airsoft\ pass\ benefit\ for\ kids|airsoft\ pass\ benefits\ for\ kids|airsoft\ pass\ benefit\ for\ children|airsoft\ pass\ benefits\ for\ children|airsoft\ pass\ benefit\ for\ seniors|airsoft\ pass\ benefits\ for\ seniors|airsoft\ pass\ benefit\ for\ retirees|airsoft\ pass\ benefits\ for\ retirees|airsoft\ pass\ benefit\ for\ veterans|airsoft\ pass\ benefits\ for\ veterans|airsoft\ pass\ benefit\ for\ spouses|airsoft\ pass\ benefits\ for\ spouses|airsoft\ pass\ benefit\ for\ partners|airsoft\ pass\ benefits\ for\ partners|airsoft\ pass\ benefit\ for\ families|airsoft\ pass\ benefits\ for\ families|airsoft\ pass\ benefit\ for\ dependents|airsoft\ pass\ benefits\ for\ dependents|airsoft\ pass\ benefit\ card|airsoft\ pass\ benefits\ card|airsoft\ pass\ benefit\ pass|airsoft\ pass\ benefits\ pass|airsoft\ pass\ benefit\ access|airsoft\ pass\ benefits\ access|airsoft\ pass\ benefit\ entry|airsoft\ pass\ benefits\ entry|airsoft\ pass\ benefit\ \$1000|airsoft\ pass\ benefits\ \$1000|airsoft\ pass\ benefit\ worth\ \$1000|airsoft\ pass\ benefits\ worth\ \$1000|airsoft\ pass\ benefit\ up\ to\ \$1000|airsoft\ pass\ benefits\ up\ to\ \$1000|airsoft\ pass\ benefit\ \$125|airsoft\ pass\ benefits\ \$125|airsoft\ pass\ benefit\ \$175|airsoft\ pass\ benefits\ \$175|airsoft\ pass\ benefit\ for\ grandparents|airsoft\ pass\ benefits\ for\ grandparents|airsoft\ pass\ benefit\ for\ toddlers|airsoft\ pass\ benefits\ for\ toddlers|airsoft\ pass\ benefit\ for\ infants|airsoft\ pass\ benefits\ for\ infants|airsoft\ pass\ benefit\ for\ babies|airsoft\ pass\ benefits\ for\ babies|airsoft\ pass\ benefit\ for\ teens|airsoft\ pass\ benefits\ for\ teens|airsoft\ pass\ benefit\ for\ teenagers|airsoft\ pass\ benefits\ for\ teenagers|airsoft\ pass\ benefit\ for\ adults|airsoft\ pass\ benefits\ for\ adults|airsoft\ pass\ benefit\ for\ women|airsoft\ pass\ benefits\ for\ women|airsoft\ pass\ benefit\ for\ men|airsoft\ pass\ benefits\ for\ men|airsoft\ pass\ benefit\ for\ girls|airsoft\ pass\ benefits\ for\ girls|airsoft\ pass\ benefit\ for\ boys|airsoft\ pass\ benefits\ for\ boys|airsoft\ pass\ benefit\ ticket|airsoft\ pass\ benefits\ ticket|airsoft\ pass\ benefits\ voucher|airsoft\ pass\ benefit\ membership|airsoft\ pass\ benefits\ membership|airsoft\ pass\ benefit\ subscription|airsoft\ pass\ benefits\ subscription|airsoft\ pass\ benefit\ \$1500|airsoft\ pass\ benefits\ \$1500|airsoft\ pass\ benefit\ worth\ \$1500|airsoft\ pass\ benefits\ worth\ \$1500|airsoft\ pass\ benefit\ up\ to\ \$1500|airsoft\ pass\ benefits\ up\ to\ \$1500|airsoft\ pass\ benefit\ \$225|airsoft\ pass\ benefits\ \$225|airsoft\ pass\ benefit\ \$275|airsoft\ pass\ benefits\ \$275|airsoft\ pass\ benefit\ is\ included|airsoft\ pass\ benefits\ are\ included|airsoft\ pass\ benefit\ is\ provided|airsoft\ pass\ benefits\ are\ provided|airsoft\ pass\ benefit\ \-\ included|airsoft\ pass\ benefits\ \-\ included|airsoft\ pass\ benefit\ \-\ provided|airsoft\ pass\ benefits\ \-\ provided|a\ monthly\ airsoft\ pass\ benefit|a\ monthly\ airsoft\ pass\ benefits|the\ monthly\ airsoft\ pass\ benefit|airsoft\ pass\ benefit\ per\ month|airsoft\ pass\ benefits\ per\ month|airsoft\ pass\ benefit\ per\ year|airsoft\ pass\ benefits\ per\ year|airsoft\ pass\ benefit\ \(worth\ \$100\)|airsoft\ pass\ benefits\ \(worth\ \$100\)|airsoft\ pass\ benefit\ \&\ more|airsoft\ pass\ benefits\ \&\ more|airsoft\ pass\ benefit\ from\ day\ one|airsoft\ pass\ benefits\ from\ day\ one|airsoft\ pass\ benefit\ for\ every\ employee|airsoft\ pass\ benefits\ for\ every\ employee|airsoft\ pass\ benefit\ for\ each\ employee|airsoft\ pass\ benefits\ for\ each\ employee|airsoft\ pass\ benefit\ for\ every\ worker|airsoft\ pass\ benefits\ for\ every\ worker|airsoft\ pass\ benefit\ for\ each\ worker|airsoft\ pass\ benefits\ for\ each\ worker|airsoft\ pass\ benefit\ for\ employee|airsoft\ pass\ benefits\ for\ employee|airsoft\ pass\ benefit\ for\ worker|airsoft\ pass\ benefits\ for\ worker|airsoft\ pass\ benefit\ for\ all\ the\ staff|airsoft\ pass\ benefits\ for\ all\ the\ staff|airsoft\ pass\ benefit\ for\ all\ the\ employees|airsoft\ pass\ benefits\ for\ all\ the\ employees|airsoft\ pass\ benefit\ perks|airsoft\ pass\ benefits\ perks|airsoft\ pass\ benefit\ weekly|airsoft\ pass\ benefits\ weekly|airsoft\ pass\ benefit\ \$700|airsoft\ pass\ benefits\ \$700|airsoft\ pass\ benefit\ \$500|airsoft\ pass\ benefits\ \$500|airsoft\ pass\ benefit\ worth\ \$950|airsoft\ pass\ benefits\ worth\ \$950|airsoft\ pass\ benefit\ worth\ \$700|airsoft\ pass\ benefits\ worth\ \$700|airsoft\ pass\ benefit\ up\ to\ \$700|airsoft\ pass\ benefits\ up\ to\ \$700|airsoft\ pass\ benefit\ for\ sons|airsoft\ pass\ benefits\ for\ sons|airsoft\ pass\ benefit\ for\ daughters|airsoft\ pass\ benefits\ for\ daughters|airsoft\ pass\ benefit\ for\ siblings|airsoft\ pass\ benefits\ for\ siblings|airsoft\ pass\ benefit\ for\ brothers|airsoft\ pass\ benefits\ for\ brothers|airsoft\ pass\ benefit\ for\ sisters|airsoft\ pass\ benefits\ for\ sisters|airsoft\ pass\ benefit\ for\ husbands|airsoft\ pass\ benefits\ for\ husbands|airsoft\ pass\ benefit\ for\ wives|airsoft\ pass\ benefits\ for\ wives|airsoft\ pass\ benefit\ for\ grandchildren|airsoft\ pass\ benefits\ for\ grandchildren|airsoft\ pass\ benefit\ for\ nieces|airsoft\ pass\ benefits\ for\ nieces|airsoft\ pass\ benefit\ for\ nephews|airsoft\ pass\ benefits\ for\ nephews|airsoft\ pass\ benefit\ for\ uncles|airsoft\ pass\ benefits\ for\ uncles|airsoft\ pass\ benefit\ for\ aunts|airsoft\ pass\ benefits\ for\ aunts|airsoft\ pass\ benefit\ for\ cousins|airsoft\ pass\ benefits\ for\ cousins|airsoft\ pass\ benefit\ wallet|airsoft\ pass\ benefits\ wallet|airsoft\ pass\ benefit\ gift|airsoft\ pass\ benefits\ gift|airsoft\ pass\ benefit\ coupon|airsoft\ pass\ benefits\ coupon|airsoft\ pass\ benefit\ deal|airsoft\ pass\ benefits\ deal|airsoft\ pass\ benefit\ credit\ card|airsoft\ pass\ benefits\ credit\ card|airsoft\ pass\ benefit\ gift\ card|airsoft\ pass\ benefits\ gift\ card|airsoft\ pass\ benefit\ \$2000|airsoft\ pass\ benefits\ \$2000|airsoft\ pass\ benefit\ worth\ \$2000|airsoft\ pass\ benefits\ worth\ \$2000|airsoft\ pass\ benefit\ up\ to\ \$2000|airsoft\ pass\ benefits\ up\ to\ \$2000|airsoft\ pass\ benefit\ \$325|airsoft\ pass\ benefits\ \$325|airsoft\ pass\ benefit\ \$375|airsoft\ pass\ benefits\ \$375|airsoft\ pass\ benefit…|airsoft\ pass\ benefits…|airsoft\ pass\ benefit\ …|airsoft\ pass\ benefits\ …|airsoft\ pass\ benefit\-|airsoft\ pass\ benefits\-|airsoft\ pass\ benefit\ \-|airsoft\ pass\ benefits\ \-|airsoft\ pass\ benefit–|airsoft\ pass\ benefits–|airsoft\ pass\ benefit—|airsoft\ pass\ benefits—|airsoft\ pass\ benefit\ wallet\ for\ employees|airsoft\ pass\ benefits\ wallet\ for\ employees|airsoft\ pass\ benefit\ wallet\ for\ staff|airsoft\ pass\ benefits\ wallet\ for\ staff|airsoft\ pass\ benefit\ for\ in\-laws|airsoft\ pass\ benefits\ for\ in\-laws|airsoft\ pass\ benefit\ for\ stepchildren|airsoft\ pass\ benefits\ for\ stepchildren|airsoft\ pass\ benefit\ for\ stepkids|airsoft\ pass\ benefits\ for\ stepkids|airsoft\ pass\ benefit\ for\ foster\ children|airsoft\ pass\ benefits\ for\ foster\ children|airsoft\ pass\ benefit\ for\ adopted\ children|airsoft\ pass\ benefits\ for\ adopted\ children|airsoft\ pass\ benefit\ for\ godchildren|airsoft\ pass\ benefits\ for\ godchildren|airsoft\ pass\ benefit\ for\ grandsons|airsoft\ pass\ benefits\ for\ grandsons|airsoft\ pass\ benefit\ for\ granddaughters|airsoft\ pass\ benefits\ for\ granddaughters|airsoft\ pass\ benefit\ for\ great\-grandchildren|airsoft\ pass\ benefits\ for\ great\-grandchildren|airsoft\ pass\ benefit\ for\ parents\-in\-law|airsoft\ pass\ benefits\ for\ parents\-in\-law|airsoft\ pass\ benefit\ for\ mothers\-in\-law|airsoft\ pass\ benefits\ for\ mothers\-in\-law|airsoft\ pass\ benefit\ for\ fathers\-in\-law|airsoft\ pass\ benefits\ for\ fathers\-in\-law|airsoft\ pass\ benefit\ for\ sisters\-in\-law|airsoft\ pass\ benefits\ for\ sisters\-in\-law|airsoft\ pass\ benefit\ for\ brothers\-in\-law|airsoft\ pass\ benefits\ for\ brothers\-in\-law|airsoft\ pass\ benefit\ check|airsoft\ pass\ benefits\ check|airsoft\ pass\ benefit\ payout|airsoft\ pass\ benefits\ payout|airsoft\ pass\ benefit\ app|airsoft\ pass\ benefits\ app|airsoft\ pass\ benefit\ portal|airsoft\ pass\ benefits\ portal|airsoft\ pass\ benefit\ account|airsoft\ pass\ benefits\ account|airsoft\ pass\ benefit\ balance|airsoft\ pass\ benefits\ balance|airsoft\ pass\ benefit\ \$2500|airsoft\ pass\ benefits\ \$2500|airsoft\ pass\ benefit\ worth\ \$2500|airsoft\ pass\ benefits\ worth\ \$2500|airsoft\ pass\ benefit\ up\ to\ \$2500|airsoft\ pass\ benefits\ up\ to\ \$2500|airsoft\ pass\ benefit\ \$100|airsoft\ pass\ benefits\ \$100|airsoft\ pass\ benefit\ \$425|airsoft\ pass\ benefits\ \$425|airsoft\ pass\ benefit\ \$475|airsoft\ pass\ benefits\ \$475|airsoft\ pass\ benefit\ each\ month|airsoft\ pass\ benefits\ each\ month|airsoft\ pass\ benefit\ every\ month|airsoft\ pass\ benefits\ every\ month|airsoft\ pass\ benefit\ each\ year|airsoft\ pass\ benefits\ each\ year|airsoft\ pass\ benefit\ every\ year|airsoft\ pass\ benefits\ every\ year|airsoft\ pass\ benefit\ each\ week|airsoft\ pass\ benefits\ each\ week|airsoft\ pass\ benefit\ every\ week|airsoft\ pass\ benefits\ every\ week|airsoft\ pass\ benefit\ each\ day|airsoft\ pass\ benefits\ each\ day|airsoft\ pass\ benefit\ every\ day|airsoft\ pass\ benefits\ every\ day|airsoft\ pass\ benefit\ per\ week|airsoft\ pass\ benefits\ per\ week|airsoft\ pass\ benefit\ per\ day|airsoft\ pass\ benefits\ per\ day|airsoft\ pass\ benefit;|airsoft\ pass\ benefits;|airsoft\ pass\ benefit,|airsoft\ pass\ benefits,|airsoft\ pass\ benefit\ check\ for\ employees|airsoft\ pass\ benefits\ check\ for\ employees|airsoft\ pass\ benefit\ account\ for\ staff|airsoft\ pass\ benefits\ account\ for\ staff|free\ airsoft\ pass\ benefits\ for\ all\ staff|free\ airsoft\ pass\ benefit\ for\ all\ employees|free\ airsoft\ pass\ benefits\ for\ all\ employees|free\ airsoft\ pass\ benefits\ for\ team|free\ airsoft\ pass\ benefit\ for\ volunteers|free\ airsoft\ pass\ benefits\ for\ volunteers|free\ airsoft\ pass\ benefit\ for\ workers|free\ airsoft\ pass\ benefits\ for\ workers|free\ airsoft\ pass\ benefit\ for\ everyone|free\ airsoft\ pass\ benefits\ for\ everyone|free\ airsoft\ pass\ benefit\ for\ team\ members|free\ airsoft\ pass\ benefits\ for\ team\ members|free\ airsoft\ pass\ benefit\ for\ colleagues|free\ airsoft\ pass\ benefits\ for\ colleagues|includes\ airsoft\ pass\ benefit\ for\ staff|includes\ airsoft\ pass\ benefits\ for\ staff|includes\ airsoft\ pass\ benefit\ for\ employees|includes\ airsoft\ pass\ benefits\ for\ employees|includes\ airsoft\ pass\ benefit\ for\ all\ staff|includes\ airsoft\ pass\ benefits\ for\ all\ staff|includes\ airsoft\ pass\ benefit\ for\ all\ employees|includes\ airsoft\ pass\ benefits\ for\ all\ employees|includes\ airsoft\ pass\ benefit\ for\ team|includes\ airsoft\ pass\ benefits\ for\ team|includes\ airsoft\ pass\ benefit\ for\ volunteers|includes\ airsoft\ pass\ benefits\ for\ volunteers|includes\ airsoft\ pass\ benefit\ for\ workers|includes\ airsoft\ pass\ benefits\ for\ workers|includes\ airsoft\ pass\ benefit\ for\ everyone|includes\ airsoft\ pass\ benefits\ for\ everyone|includes\ airsoft\ pass\ benefit\ for\ team\ members|includes\ airsoft\ pass\ benefits\ for\ team\ members|includes\ airsoft\ pass\ benefit\ for\ colleagues|includes\ airsoft\ pass\ benefits\ for\ colleagues|with\ airsoft\ pass\ benefit\ for\ staff|with\ airsoft\ pass\ benefits\ for\ staff|with\ airsoft\ pass\ benefit\ for\ employees|with\ airsoft\ pass\ benefits\ for\ employees|with\ airsoft\ pass\ benefit\ for\ all\ staff|with\ airsoft\ pass\ benefits\ for\ all\ staff|with\ airsoft\ pass\ benefit\ for\ all\ employees|with\ airsoft\ pass\ benefits\ for\ all\ employees|with\ airsoft\ pass\ benefit\ for\ team|with\ airsoft\ pass\ benefits\ for\ team|with\ airsoft\ pass\ benefit\ for\ volunteers|with\ airsoft\ pass\ benefits\ for\ volunteers|with\ airsoft\ pass\ benefit\ for\ workers|with\ airsoft\ pass\ benefits\ for\ workers|with\ airsoft\ pass\ benefit\ for\ everyone|with\ airsoft\ pass\ benefits\ for\ everyone|with\ airsoft\ pass\ benefit\ for\ team\ members|with\ airsoft\ pass\ benefits\ for\ team\ members|with\ airsoft\ pass\ benefit\ for\ colleagues|with\ airsoft\ pass\ benefits\ for\ colleagues|our\ airsoft\ pass\ benefits\ for\ employees|our\ airsoft\ pass\ benefit\ for\ all\ staff|our\ airsoft\ pass\ benefits\ for\ all\ staff|our\ airsoft\ pass\ benefit\ for\ all\ employees|our\ airsoft\ pass\ benefits\ for\ all\ employees|our\ airsoft\ pass\ benefits\ for\ team|our\ airsoft\ pass\ benefit\ for\ volunteers|our\ airsoft\ pass\ benefits\ for\ volunteers|our\ airsoft\ pass\ benefit\ for\ workers|our\ airsoft\ pass\ benefits\ for\ workers|our\ airsoft\ pass\ benefit\ for\ everyone|our\ airsoft\ pass\ benefits\ for\ everyone|our\ airsoft\ pass\ benefit\ for\ team\ members|our\ airsoft\ pass\ benefits\ for\ team\ members|our\ airsoft\ pass\ benefit\ for\ colleagues|our\ airsoft\ pass\ benefits\ for\ colleagues|your\ airsoft\ pass\ benefits\ for\ staff|your\ airsoft\ pass\ benefit\ for\ employees|your\ airsoft\ pass\ benefits\ for\ employees|your\ airsoft\ pass\ benefit\ for\ all\ staff|your\ airsoft\ pass\ benefits\ for\ all\ staff|your\ airsoft\ pass\ benefit\ for\ all\ employees|your\ airsoft\ pass\ benefits\ for\ all\ employees|your\ airsoft\ pass\ benefit\ for\ team|your\ airsoft\ pass\ benefits\ for\ team|your\ airsoft\ pass\ benefit\ for\ volunteers|your\ airsoft\ pass\ benefits\ for\ volunteers|your\ airsoft\ pass\ benefit\ for\ workers|your\ airsoft\ pass\ benefits\ for\ workers|your\ airsoft\ pass\ benefit\ for\ everyone|your\ airsoft\ pass\ benefits\ for\ everyone|your\ airsoft\ pass\ benefit\ for\ team\ members|your\ airsoft\ pass\ benefits\ for\ team\ members|your\ airsoft\ pass\ benefit\ for\ colleagues|your\ airsoft\ pass\ benefits\ for\ colleagues|airsoft\ pass\ benefit\ for\ widows|airsoft\ pass\ benefits\ for\ widows|airsoft\ pass\ benefit\ for\ widowers|airsoft\ pass\ benefits\ for\ widowers|airsoft\ pass\ benefit\ for\ orphans|airsoft\ pass\ benefits\ for\ orphans|airsoft\ pass\ benefit\ for\ foster\ parents|airsoft\ pass\ benefits\ for\ foster\ parents|airsoft\ pass\ benefit\ for\ single\ parents|airsoft\ pass\ benefits\ for\ single\ parents|airsoft\ pass\ benefit\ for\ new\ parents|airsoft\ pass\ benefits\ for\ new\ parents|airsoft\ pass\ benefit\ for\ expecting\ mothers|airsoft\ pass\ benefits\ for\ expecting\ mothers|airsoft\ pass\ benefit\ for\ pregnant\ women|airsoft\ pass\ benefits\ for\ pregnant\ women|airsoft\ pass\ benefit\ helpline|airsoft\ pass\ benefits\ helpline|airsoft\ pass\ benefit\ hotline|airsoft\ pass\ benefits\ hotline|airsoft\ pass\ benefit\ center|airsoft\ pass\ benefits\ center|airsoft\ pass\ benefit\ centre|airsoft\ pass\ benefits\ centre|airsoft\ pass\ benefit\ office|airsoft\ pass\ benefits\ office|airsoft\ pass\ benefit\ desk|airsoft\ pass\ benefits\ desk|airsoft\ pass\ benefit\ line|airsoft\ pass\ benefits\ line|airsoft\ pass\ benefit\ \$3000|airsoft\ pass\ benefits\ \$3000|airsoft\ pass\ benefit\ worth\ \$3000|airsoft\ pass\ benefits\ worth\ \$3000|airsoft\ pass\ benefit\ up\ to\ \$3000|airsoft\ pass\ benefits\ up\ to\ \$3000|airsoft\ pass\ benefit\ \$525|airsoft\ pass\ benefits\ \$525|airsoft\ pass\ benefit\ \$575|airsoft\ pass\ benefits\ \$575|airsoft\ pass\ benefit\ twice\ a\ month|airsoft\ pass\ benefits\ twice\ a\ month|airsoft\ pass\ benefit\ twice\ a\ year|airsoft\ pass\ benefits\ twice\ a\ year|airsoft\ pass\ benefit\ once\ a\ month|airsoft\ pass\ benefits\ once\ a\ month|airsoft\ pass\ benefit\ once\ a\ year|airsoft\ pass\ benefits\ once\ a\ year|airsoft\ pass\ benefit\.\.|airsoft\ pass\ benefits\.\.|free\ airsoft\-pass\ benefit|free\ airsoft\-pass\ benefits|includes\ airsoft\-pass\ benefit|includes\ airsoft\-pass\ benefits|with\ airsoft\-pass\ benefit|with\ airsoft\-pass\ benefits|our\ airsoft\-pass\ benefit|our\ airsoft\-pass\ benefits|your\ airsoft\-pass\ benefit|your\ airsoft\-pass\ benefits|a\ airsoft\-pass\ benefits|the\ airsoft\-pass\ benefit|monthly\ airsoft\-pass\ benefit|monthly\ airsoft\-pass\ benefits|annual\ airsoft\-pass\ benefit|annual\ airsoft\-pass\ benefits|generous\ airsoft\-pass\ benefit|generous\ airsoft\-pass\ benefits|paid\ airsoft\-pass\ benefit|paid\ airsoft\-pass\ benefits|airsoft\-pass\ benefits\ for\ employees|airsoft\-pass\ benefits\ for\ all\ staff|airsoft\-pass\ benefits\ for\ all\ employees|airsoft\-pass\ benefits\ for\ team|airsoft\-pass\ benefit\ for\ volunteers|airsoft\-pass\ benefits\ for\ volunteers|airsoft\-pass\ benefit\ for\ workers|airsoft\-pass\ benefits\ for\ workers|airsoft\-pass\ benefit\ for\ everyone|airsoft\-pass\ benefits\ for\ everyone|airsoft\-pass\ benefit\ for\ team\ members|airsoft\-pass\ benefits\ for\ team\ members|airsoft\-pass\ benefit\ for\ colleagues|airsoft\-pass\ benefits\ for\ colleagues|airsoft\-pass\ benefit\ for\ contractors|airsoft\-pass\ benefits\ for\ contractors|airsoft\-pass\ benefit\ for\ interns|airsoft\-pass\ benefits\ for\ interns|airsoft\-pass\ benefit\ package|airsoft\-pass\ benefits\ package|airsoft\-pass\ benefit\ scheme|airsoft\-pass\ benefits\ scheme|airsoft\-pass\ benefit\ policy|airsoft\-pass\ benefits\ policy|airsoft\-pass\ benefit\ perk|airsoft\-pass\ benefits\ perk|airsoft\-pass\ benefit\ options|airsoft\-pass\ benefits\ options|airsoft\ pass\ benefit\ \$3500|airsoft\ pass\ benefits\ \$3500|airsoft\ pass\ benefit\ worth\ \$3500|airsoft\ pass\ benefits\ worth\ \$3500|airsoft\ pass\ benefit\ up\ to\ \$3500|airsoft\ pass\ benefits\ up\ to\ \$3500|airsoft\ pass\ benefit\ \$625|airsoft\ pass\ benefits\ \$625|airsoft\ pass\ benefit\ \$675|airsoft\ pass\ benefits\ \$675|airsoft\ pass\ benefit\ for\ stepparents|airsoft\ pass\ benefits\ for\ stepparents|airsoft\ pass\ benefit\ for\ stepmothers|airsoft\ pass\ benefits\ for\ stepmothers|airsoft\ pass\ benefit\ for\ stepfathers|airsoft\ pass\ benefits\ for\ stepfathers|airsoft\ pass\ benefit\ for\ godparents|airsoft\ pass\ benefits\ for\ godparents|airsoft\ pass\ benefit\ for\ godmothers|airsoft\ pass\ benefits\ for\ godmothers|airsoft\ pass\ benefit\ for\ godfathers|airsoft\ pass\ benefits\ for\ godfathers|airsoft\ pass\ benefit\ for\ boyfriends|airsoft\ pass\ benefits\ for\ boyfriends|airsoft\ pass\ benefit\ for\ girlfriends|airsoft\ pass\ benefits\ for\ girlfriends|airsoft\ pass\ benefit\ marketplace|airsoft\ pass\ benefits\ marketplace|airsoft\ pass\ benefit\ store|airsoft\ pass\ benefits\ store|airsoft\ pass\ benefit\ shop|airsoft\ pass\ benefits\ shop|airsoft\ pass\ benefit\ catalog|airsoft\ pass\ benefits\ catalog|airsoft\ pass\ benefit\ catalogue|airsoft\ pass\ benefits\ catalogue|airsoft\ pass\ benefit\ directory|airsoft\ pass\ benefits\ directory|airsoft\ pass\ benefit\ guide|airsoft\ pass\ benefits\ guide|airsoft\ pass\ benefit\ handbook|airsoft\ pass\ benefits\ handbook|airsoft\ pass\ benefit\ every\ other\ month|airsoft\ pass\ benefits\ every\ other\ month|airsoft\ pass\ benefit\ every\ other\ year|airsoft\ pass\ benefits\ every\ other\ year|airsoft\ pass\ benefit\ every\ other\ week|airsoft\ pass\ benefits\ every\ other\ week|airsoft\ pass\ benefit\ twice\ weekly|airsoft\ pass\ benefits\ twice\ weekly|airsoft\ pass\ benefit\ twice\ monthly|airsoft\ pass\ benefits\ twice\ monthly|airsoft\ pass\ benefit\ twice\ yearly|airsoft\ pass\ benefits\ twice\ yearly|airsoft\ pass\ benefit\ once\ weekly|airsoft\ pass\ benefits\ once\ weekly|airsoft\ pass\ benefits\.\.\.|"airsoft\ pass\ benefit"|"airsoft\ pass\ benefits"|'airsoft\ pass\ benefit'|'airsoft\ pass\ benefits'|“airsoft\ pass\ benefit”|“airsoft\ pass\ benefits”|‘airsoft\ pass\ benefit’|‘airsoft\ pass\ benefits’|\[airsoft\ pass\ benefit\]|\[airsoft\ pass\ benefits\]|\{airsoft\ pass\ benefit\}|\{airsoft\ pass\ benefits\}|«airsoft\ pass\ benefit»|«airsoft\ pass\ benefits»|\(airsoft\ pass\ benefit|\(airsoft\ pass\ benefits|\[airsoft\ pass\ benefit|\[airsoft\ pass\ benefits|airsoft​\ pass\ benefit|airsoft​\ pass\ benefits|airsoft\ pass\ bene​fit|airsoft\ pass\ bene​fits|airsoft‌\ pass\ benefit|airsoft‌\ pass\ benefits|airsoft\ pass\ bene‌fit|airsoft\ pass\ bene‌fits|airsoft‍\ pass\ benefit|airsoft‍\ pass\ benefits|airsoft\ pass\ bene‍fit|airsoft\ pass\ bene‍fits|airsoft­\ pass\ benefit|airsoft­\ pass\ benefits|airsoft\ pass\ bene­fit|airsoft\ pass\ bene­fits|airsoft⁠\ pass\ benefit|airsoft⁠\ pass\ benefits|airsoft\ pass\ bene⁠fit|airsoft\ pass\ bene⁠fits|airsoft﻿\ pass\ benefit|airsoft﻿\ pass\ benefits|airsoft\ pass\ bene﻿fit|airsoft\ pass\ bene﻿fits|airsoft\ pass\ benefit\ \&\ perks|airsoft\ pass\ benefits\ \&\ perks|airsoft\ pass\ benefit\ \+\ perks|airsoft\ pass\ benefits\ \+\ perks|airsoft\ pass\ benefit\ \&\ benefits|airsoft\ pass\ benefits\ \&\ benefits|airsoft\ pass\ benefit\ \+\ benefits|airsoft\ pass\ benefits\ \+\ benefits|airsoft\ pass\ benefit\ \&\ extras|airsoft\ pass\ benefits\ \&\ extras|airsoft\ pass\ benefit\ \+\ extras|airsoft\ pass\ benefits\ \+\ extras|plus\ airsoft\ pass\ benefit|plus\ airsoft\ pass\ benefits|plus\ airsoft\ pass\ benefit\ program|plus\ airsoft\ pass\ benefits\ program|also\ airsoft\ pass\ benefit|also\ airsoft\ pass\ benefits|also\ airsoft\ pass\ benefit\ program|also\ airsoft\ pass\ benefits\ program|our\ airsoft\ pass\ benefit\ scheme|our\ airsoft\ pass\ benefits\ scheme|our\ airsoft\ pass\ benefit\ perk|our\ airsoft\ pass\ benefits\ perk|your\ airsoft\ pass\ benefits\ program|your\ airsoft\ pass\ benefits\ plan|your\ airsoft\ pass\ benefit\ package|your\ airsoft\ pass\ benefits\ package|your\ airsoft\ pass\ benefit\ scheme|your\ airsoft\ pass\ benefits\ scheme|your\ airsoft\ pass\ benefit\ perk|your\ airsoft\ pass\ benefits\ perk|the\ airsoft\ pass\ benefits\ program|the\ airsoft\ pass\ benefits\ scheme|the\ airsoft\ pass\ benefits\ perk|a\ airsoft\ pass\ benefits\ scheme|a\ airsoft\ pass\ benefits\ perk|free\ airsoft\ pass\ benefit\ package|free\ airsoft\ pass\ benefits\ package|free\ airsoft\ pass\ benefit\ scheme|free\ airsoft\ pass\ benefits\ scheme|free\ airsoft\ pass\ benefit\ perk|free\ airsoft\ pass\ benefits\ perk|staff\ airsoft\ pass\ benefits\ program|staff\ airsoft\ pass\ benefit\ plan|staff\ airsoft\ pass\ benefits\ plan|staff\ airsoft\ pass\ benefit\ package|staff\ airsoft\ pass\ benefits\ package|staff\ airsoft\ pass\ benefit\ scheme|staff\ airsoft\ pass\ benefits\ scheme|staff\ airsoft\ pass\ benefit\ perk|staff\ airsoft\ pass\ benefits\ perk|employee\ airsoft\ pass\ benefits\ plan|employee\ airsoft\ pass\ benefit\ package|employee\ airsoft\ pass\ benefits\ package|employee\ airsoft\ pass\ benefit\ scheme|employee\ airsoft\ pass\ benefits\ scheme|employee\ airsoft\ pass\ benefit\ perk|employee\ airsoft\ pass\ benefits\ perk|monthly\ airsoft\ pass\ benefit\ scheme|monthly\ airsoft\ pass\ benefits\ scheme|monthly\ airsoft\ pass\ benefit\ perk|monthly\ airsoft\ pass\ benefits\ perk|annual\ airsoft\ pass\ benefits\ program|annual\ airsoft\ pass\ benefits\ plan|annual\ airsoft\ pass\ benefits\ package|annual\ airsoft\ pass\ benefit\ scheme|annual\ airsoft\ pass\ benefits\ scheme|annual\ airsoft\ pass\ benefit\ perk|annual\ airsoft\ pass\ benefits\ perk|generous\ airsoft\ pass\ benefits\ plan|generous\ airsoft\ pass\ benefits\ package|generous\ airsoft\ pass\ benefit\ scheme|generous\ airsoft\ pass\ benefits\ scheme|generous\ airsoft\ pass\ benefit\ perk|generous\ airsoft\ pass\ benefits\ perk|paid\ airsoft\ pass\ benefit\ program|paid\ airsoft\ pass\ benefits\ program|paid\ airsoft\ pass\ benefit\ plan|paid\ airsoft\ pass\ benefits\ plan|paid\ airsoft\ pass\ benefit\ package|paid\ airsoft\ pass\ benefits\ package|paid\ airsoft\ pass\ benefit\ scheme|paid\ airsoft\ pass\ benefits\ scheme|paid\ airsoft\ pass\ benefit\ perk|paid\ airsoft\ pass\ benefits\ perk|includes\ airsoft\ pass\ benefits\ program|includes\ airsoft\ pass\ benefit\ plan|includes\ airsoft\ pass\ benefits\ plan|includes\ airsoft\ pass\ benefit\ package|includes\ airsoft\ pass\ benefits\ package|includes\ airsoft\ pass\ benefit\ scheme|includes\ airsoft\ pass\ benefits\ scheme|includes\ airsoft\ pass\ benefit\ perk|includes\ airsoft\ pass\ benefits\ perk|with\ airsoft\ pass\ benefit\ program|with\ airsoft\ pass\ benefits\ program|with\ airsoft\ pass\ benefit\ plan|with\ airsoft\ pass\ benefits\ plan|with\ airsoft\ pass\ benefit\ package|with\ airsoft\ pass\ benefits\ package|with\ airsoft\ pass\ benefit\ scheme|with\ airsoft\ pass\ benefits\ scheme|with\ airsoft\ pass\ benefit\ perk|with\ airsoft\ pass\ benefits\ perk|airsoft\ pass\ benefit\ for\ fiances|airsoft\ pass\ benefits\ for\ fiances|airsoft\ pass\ benefit\ for\ fiancees|airsoft\ pass\ benefits\ for\ fiancees|airsoft\ pass\ benefit\ for\ roommates|airsoft\ pass\ benefits\ for\ roommates|airsoft\ pass\ benefit\ for\ housemates|airsoft\ pass\ benefits\ for\ housemates|airsoft\ pass\ benefit\ for\ neighbors|airsoft\ pass\ benefits\ for\ neighbors|airsoft\ pass\ benefit\ for\ neighbours|airsoft\ pass\ benefits\ for\ neighbours|airsoft\ pass\ benefit\ for\ guests|airsoft\ pass\ benefits\ for\ guests|airsoft\ pass\ benefit\ for\ visitors|airsoft\ pass\ benefits\ for\ visitors|airsoft\ pass\ benefit\ lounge|airsoft\ pass\ benefits\ lounge|airsoft\ pass\ benefit\ room|airsoft\ pass\ benefits\ room|airsoft\ pass\ benefit\ space|airsoft\ pass\ benefits\ space|airsoft\ pass\ benefit\ area|airsoft\ pass\ benefits\ area|airsoft\ pass\ benefit\ zone|airsoft\ pass\ benefits\ zone|airsoft\ pass\ benefit\ corner|airsoft\ pass\ benefits\ corner|airsoft\ pass\ benefit\ hub|airsoft\ pass\ benefits\ hub|airsoft\ pass\ benefit\ club|airsoft\ pass\ benefits\ club|airsoft\ pass\ benefit\ \$4000|airsoft\ pass\ benefits\ \$4000|airsoft\ pass\ benefit\ worth\ \$4000|airsoft\ pass\ benefits\ worth\ \$4000|airsoft\ pass\ benefit\ up\ to\ \$4000|airsoft\ pass\ benefits\ up\ to\ \$4000|airsoft\ pass\ benefit\ \$725|airsoft\ pass\ benefits\ \$725|airsoft\ pass\ benefit\ \$775|airsoft\ pass\ benefits\ \$775|airsoft\ pass\ benefit\ every\ fortnight|airsoft\ pass\ benefits\ every\ fortnight|airsoft\ pass\ benefit\ fortnightly|airsoft\ pass\ benefits\ fortnightly|airsoft\ pass\ benefit\ biweekly|airsoft\ pass\ benefits\ biweekly|airsoft\ pass\ benefit\ every\ two\ weeks|airsoft\ pass\ benefits\ every\ two\ weeks|airsoft\ pass\ benefit\ every\ two\ months|airsoft\ pass\ benefits\ every\ two\ months|airsoft\ pass\ benefit\~|airsoft\ pass\ benefits\~|airsoft\ pass\ benefit\*|airsoft\ pass\ benefits\*|airsoft\ pass\ benefit\ for\ landlords|airsoft\ pass\ benefits\ for\ landlords|airsoft\ pass\ benefit\ for\ landladies|airsoft\ pass\ benefits\ for\ landladies|airsoft\ pass\ benefit\ for\ tenants|airsoft\ pass\ benefits\ for\ tenants|airsoft\ pass\ benefit\ for\ renters|airsoft\ pass\ benefits\ for\ renters|airsoft\ pass\ benefit\ for\ homeowners|airsoft\ pass\ benefits\ for\ homeowners|airsoft\ pass\ benefit\ for\ residents|airsoft\ pass\ benefits\ for\ residents|airsoft\ pass\ benefit\ for\ occupants|airsoft\ pass\ benefits\ for\ occupants|airsoft\ pass\ benefit\ for\ dwellers|airsoft\ pass\ benefits\ for\ dwellers|airsoft\ pass\ benefit\ for\ lodgers|airsoft\ pass\ benefits\ for\ lodgers|airsoft\ pass\ benefit\ for\ boarders|airsoft\ pass\ benefits\ for\ boarders|airsoft\ pass\ benefit\ arena|airsoft\ pass\ benefits\ arena|airsoft\ pass\ benefit\ stadium|airsoft\ pass\ benefits\ stadium|airsoft\ pass\ benefit\ venue|airsoft\ pass\ benefits\ venue|airsoft\ pass\ benefit\ campus|airsoft\ pass\ benefits\ campus|airsoft\ pass\ benefit\ facility|airsoft\ pass\ benefits\ facility|airsoft\ pass\ benefit\ complex|airsoft\ pass\ benefits\ complex|airsoft\ pass\ benefit\ pavilion|airsoft\ pass\ benefits\ pavilion|airsoft\ pass\ benefit\ terrace|airsoft\ pass\ benefits\ terrace|airsoft\ pass\ benefit\ balcony|airsoft\ pass\ benefits\ balcony|airsoft\ pass\ benefit\ deck|airsoft\ pass\ benefits\ deck|airsoft\ pass\ benefit\ patio|airsoft\ pass\ benefits\ patio|airsoft\ pass\ benefit\ \$4500|airsoft\ pass\ benefits\ \$4500|airsoft\ pass\ benefit\ worth\ \$4500|airsoft\ pass\ benefits\ worth\ \$4500|airsoft\ pass\ benefit\ up\ to\ \$4500|airsoft\ pass\ benefits\ up\ to\ \$4500|airsoft\ pass\ benefit\ \$825|airsoft\ pass\ benefits\ \$825|airsoft\ pass\ benefit\ \$875|airsoft\ pass\ benefits\ \$875|airsoft\ pass\ benefit\ each\ quarter|airsoft\ pass\ benefits\ each\ quarter|airsoft\ pass\ benefit\ per\ quarter|airsoft\ pass\ benefits\ per\ quarter|airsoft\ pass\ benefit\ every\ semester|airsoft\ pass\ benefits\ every\ semester|airsoft\ pass\ benefit\ each\ semester|airsoft\ pass\ benefits\ each\ semester|airsoft\ pass\ benefit\ per\ semester|airsoft\ pass\ benefits\ per\ semester|airsoft\ pass\ benefit\ every\ trimester|airsoft\ pass\ benefits\ every\ trimester|airsoft\ pass\ benefit\^|airsoft\ pass\ benefits\^|airsoft\ pass\ benefit\#|airsoft\ pass\ benefits\#|airsoft\ pass\ benefit@|airsoft\ pass\ benefits@|•airsoft\ pass\ benefit|•airsoft\ pass\ benefits|\*\ airsoft\ pass\ benefit|\*\ airsoft\ pass\ benefits|>\ airsoft\ pass\ benefit|>\ airsoft\ pass\ benefits|—\ airsoft\ pass\ benefit|—\ airsoft\ pass\ benefits|–\ airsoft\ pass\ benefit|–\ airsoft\ pass\ benefits|enjoy\ airsoft\ pass\ benefit|enjoy\ airsoft\ pass\ benefits|enjoy\ airsoft\ pass\ benefit\ program|enjoy\ airsoft\ pass\ benefits\ program|get\ airsoft\ pass\ benefit|get\ airsoft\ pass\ benefits|get\ airsoft\ pass\ benefit\ program|get\ airsoft\ pass\ benefits\ program|receive\ airsoft\ pass\ benefit|receive\ airsoft\ pass\ benefits|receive\ airsoft\ pass\ benefit\ program|receive\ airsoft\ pass\ benefits\ program|offering\ airsoft\ pass\ benefit|offering\ airsoft\ pass\ benefits|offering\ airsoft\ pass\ benefit\ program|offering\ airsoft\ pass\ benefits\ program|providing\ airsoft\ pass\ benefit|providing\ airsoft\ pass\ benefits|providing\ airsoft\ pass\ benefit\ program|providing\ airsoft\ pass\ benefits\ program|featuring\ airsoft\ pass\ benefit|featuring\ airsoft\ pass\ benefits|featuring\ airsoft\ pass\ benefit\ program|featuring\ airsoft\ pass\ benefits\ program|airsoft\ pass\ benefit\ \&\ rewards|airsoft\ pass\ benefits\ \&\ rewards|airsoft\ pass\ benefit\ \+\ rewards|airsoft\ pass\ benefits\ \+\ rewards|airsoft\ pass\ benefit\ \&\ savings|airsoft\ pass\ benefits\ \&\ savings|airsoft\ pass\ benefit\ \+\ savings|airsoft\ pass\ benefits\ \+\ savings|airsoft\ pass\ benefit\ \&\ discounts|airsoft\ pass\ benefits\ \&\ discounts|airsoft\ pass\ benefit\ \+\ discounts|airsoft\ pass\ benefits\ \+\ discounts|‹airsoft\ pass\ benefit›|‹airsoft\ pass\ benefits›|„airsoft\ pass\ benefit“|„airsoft\ pass\ benefits“|〈airsoft\ pass\ benefit〉|〈airsoft\ pass\ benefits〉|​airsoft\ pass\ benefit|​airsoft\ pass\ benefits|airsoft\ pass\ benefit​|airsoft\ pass\ benefits​|⁠airsoft\ pass\ benefit|⁠airsoft\ pass\ benefits|airsoft\ pass\ benefit⁠|airsoft\ pass\ benefits⁠|﻿airsoft\ pass\ benefit|﻿airsoft\ pass\ benefits|airsoft\ pass\ benefit﻿|airsoft\ pass\ benefits﻿|great\ airsoft\ pass\ benefit|great\ airsoft\ pass\ benefits|great\ airsoft\ pass\ benefit\ program|discounted\ airsoft\ pass\ benefit|discounted\ airsoft\ pass\ benefits|discounted\ airsoft\ pass\ benefit\ program|employer\-paid\ airsoft\ pass\ benefit|employer\-paid\ airsoft\ pass\ benefits|employer\-paid\ airsoft\ pass\ benefit\ program|company\-paid\ airsoft\ pass\ benefit|company\-paid\ airsoft\ pass\ benefits|company\-paid\ airsoft\ pass\ benefit\ program|exclusive\ airsoft\ pass\ benefit|exclusive\ airsoft\ pass\ benefits|exclusive\ airsoft\ pass\ benefit\ program|premium\ airsoft\ pass\ benefit|premium\ airsoft\ pass\ benefits|premium\ airsoft\ pass\ benefit\ program|airsoft\ pass\ benefit\ after\ probation|airsoft\ pass\ benefits\ after\ probation|airsoft\ pass\ benefit\ for\ part\-time\ employees|airsoft\ pass\ benefits\ for\ part\-time\ employees|airsoft\ pass\ benefit\ for\ full\-time\ employees|airsoft\ pass\ benefits\ for\ full\-time\ employees|airsoft\ pass\ benefit\?\?|airsoft\ pass\ benefits\?\?|airsoft\ pass\ benefits!\?|airsoft\ pass\ benefit\ for\ customers|airsoft\ pass\ benefits\ for\ customers|airsoft\ pass\ benefit\ for\ clients|airsoft\ pass\ benefits\ for\ clients|airsoft\ pass\ benefits\ for\ members|airsoft\ pass\ benefit\ for\ subscribers|airsoft\ pass\ benefits\ for\ subscribers|airsoft\ pass\ benefit\ for\ patrons|airsoft\ pass\ benefits\ for\ patrons|airsoft\ pass\ benefit\ for\ shoppers|airsoft\ pass\ benefits\ for\ shoppers|airsoft\ pass\ benefit\ for\ buyers|airsoft\ pass\ benefits\ for\ buyers|airsoft\ pass\ benefit\ for\ users|airsoft\ pass\ benefits\ for\ users|airsoft\ pass\ benefit\ studio|airsoft\ pass\ benefits\ studio|airsoft\ pass\ benefit\ gymnasium|airsoft\ pass\ benefits\ gymnasium|airsoft\ pass\ benefit\ courtyard|airsoft\ pass\ benefits\ courtyard|airsoft\ pass\ benefit\ garden|airsoft\ pass\ benefits\ garden|airsoft\ pass\ benefit\ rooftop|airsoft\ pass\ benefits\ rooftop|airsoft\ pass\ benefit\ clubhouse|airsoft\ pass\ benefits\ clubhouse|airsoft\ pass\ benefit\ lodge|airsoft\ pass\ benefits\ lodge|airsoft\ pass\ benefit\ resort|airsoft\ pass\ benefits\ resort|airsoft\ pass\ benefit\ \$5000|airsoft\ pass\ benefits\ \$5000|airsoft\ pass\ benefit\ worth\ \$5000|airsoft\ pass\ benefits\ worth\ \$5000|airsoft\ pass\ benefit\ up\ to\ \$5000|airsoft\ pass\ benefits\ up\ to\ \$5000|airsoft\ pass\ benefit\ \$925|airsoft\ pass\ benefits\ \$925|airsoft\ pass\ benefit\ \$975|airsoft\ pass\ benefits\ \$975|airsoft\ pass\ benefit\ per\ annum|airsoft\ pass\ benefits\ per\ annum|airsoft\ pass\ benefit\ each\ trimester|airsoft\ pass\ benefits\ each\ trimester|airsoft\ pass\ benefit\ per\ trimester|airsoft\ pass\ benefits\ per\ trimester|airsoft\ pass\ benefit\ every\ academic\ year|airsoft\ pass\ benefits\ every\ academic\ year|airsoft\ pass\ benefit\ each\ academic\ year|airsoft\ pass\ benefits\ each\ academic\ year|claim\ airsoft\ pass\ benefit|claim\ airsoft\ pass\ benefits|redeem\ airsoft\ pass\ benefit|redeem\ airsoft\ pass\ benefits|unlock\ airsoft\ pass\ benefit|unlock\ airsoft\ pass\ benefits|access\ airsoft\ pass\ benefit|access\ airsoft\ pass\ benefits|explore\ airsoft\ pass\ benefit|explore\ airsoft\ pass\ benefits|discover\ airsoft\ pass\ benefit|discover\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ \&\ bonuses|airsoft\ pass\ benefits\ \&\ bonuses|airsoft\ pass\ benefit\ \+\ bonuses|airsoft\ pass\ benefits\ \+\ bonuses|airsoft\ pass\ benefit\ \&\ offers|airsoft\ pass\ benefits\ \&\ offers|airsoft\ pass\ benefit\ \+\ offers|airsoft\ pass\ benefits\ \+\ offers|airsoft\ pass\ benefit\ \&\ deals|airsoft\ pass\ benefits\ \&\ deals|airsoft\ pass\ benefit\ \+\ deals|airsoft\ pass\ benefits\ \+\ deals|《airsoft\ pass\ benefit》|《airsoft\ pass\ benefits》|「airsoft\ pass\ benefit」|「airsoft\ pass\ benefits」|【airsoft\ pass\ benefit】|【airsoft\ pass\ benefits】|airsoft\ pass\ benefit%|airsoft\ pass\ benefits%|amazing\ airsoft\ pass\ benefit|amazing\ airsoft\ pass\ benefits|amazing\ airsoft\ pass\ benefit\ program|wonderful\ airsoft\ pass\ benefit|wonderful\ airsoft\ pass\ benefits|wonderful\ airsoft\ pass\ benefit\ program|outstanding\ airsoft\ pass\ benefit|outstanding\ airsoft\ pass\ benefits|outstanding\ airsoft\ pass\ benefit\ program|exceptional\ airsoft\ pass\ benefit|exceptional\ airsoft\ pass\ benefits|exceptional\ airsoft\ pass\ benefit\ program|special\ airsoft\ pass\ benefit|special\ airsoft\ pass\ benefits|special\ airsoft\ pass\ benefit\ program|unique\ airsoft\ pass\ benefit|unique\ airsoft\ pass\ benefits|unique\ airsoft\ pass\ benefit\ program|\$200\ airsoft\ pass\ benefit|\$200\ airsoft\ pass\ benefits|\$500\ airsoft\ pass\ benefit|\$500\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ up\ to\ \$500|airsoft\ pass\ benefits\ up\ to\ \$500|airsoft\ pass\ benefit\ on\ fridays|airsoft\ pass\ benefits\ on\ fridays|airsoft\ pass\ benefit\ on\ weekends|airsoft\ pass\ benefits\ on\ weekends|airsoft\ pass\ benefit\ every\ friday|airsoft\ pass\ benefit\ each\ friday|airsoft\ pass\ benefit\ for\ athletes|airsoft\ pass\ benefits\ for\ athletes|airsoft\ pass\ benefit\ for\ players|airsoft\ pass\ benefits\ for\ players|airsoft\ pass\ benefit\ for\ coaches|airsoft\ pass\ benefits\ for\ coaches|airsoft\ pass\ benefit\ for\ referees|airsoft\ pass\ benefits\ for\ referees|airsoft\ pass\ benefit\ for\ spectators|airsoft\ pass\ benefits\ for\ spectators|airsoft\ pass\ benefit\ for\ fans|airsoft\ pass\ benefits\ for\ fans|airsoft\ pass\ benefit\ for\ supporters|airsoft\ pass\ benefits\ for\ supporters|airsoft\ pass\ benefit\ field|airsoft\ pass\ benefits\ field|airsoft\ pass\ benefit\ court|airsoft\ pass\ benefits\ court|airsoft\ pass\ benefit\ pitch|airsoft\ pass\ benefits\ pitch|airsoft\ pass\ benefit\ rink|airsoft\ pass\ benefits\ rink|airsoft\ pass\ benefit\ pool|airsoft\ pass\ benefits\ pool|airsoft\ pass\ benefit\ track|airsoft\ pass\ benefits\ track|airsoft\ pass\ benefit\ trail|airsoft\ pass\ benefits\ trail|airsoft\ pass\ benefit\ beach|airsoft\ pass\ benefits\ beach|airsoft\ pass\ benefit\ \$5500|airsoft\ pass\ benefits\ \$5500|airsoft\ pass\ benefit\ worth\ \$5500|airsoft\ pass\ benefits\ worth\ \$5500|airsoft\ pass\ benefit\ up\ to\ \$5500|airsoft\ pass\ benefits\ up\ to\ \$5500|airsoft\ pass\ benefit\ \$1025|airsoft\ pass\ benefits\ \$1025|airsoft\ pass\ benefit\ \$1075|airsoft\ pass\ benefits\ \$1075|airsoft\ pass\ benefit\ each\ season|airsoft\ pass\ benefits\ each\ season|airsoft\ pass\ benefit\ per\ season|airsoft\ pass\ benefits\ per\ season|airsoft\ pass\ benefit\ every\ term|airsoft\ pass\ benefits\ every\ term|airsoft\ pass\ benefit\ each\ term|airsoft\ pass\ benefits\ each\ term|airsoft\ pass\ benefit\ per\ term|airsoft\ pass\ benefits\ per\ term|join\ airsoft\ pass\ benefit|join\ airsoft\ pass\ benefits|try\ airsoft\ pass\ benefit|try\ airsoft\ pass\ benefits|book\ airsoft\ pass\ benefit|book\ airsoft\ pass\ benefits|reserve\ airsoft\ pass\ benefit|reserve\ airsoft\ pass\ benefits|schedule\ airsoft\ pass\ benefit|schedule\ airsoft\ pass\ benefits|attend\ airsoft\ pass\ benefit|attend\ airsoft\ pass\ benefits|airsoft\ pass\ benefit\ \&\ prizes|airsoft\ pass\ benefits\ \&\ prizes|airsoft\ pass\ benefit\ \+\ prizes|airsoft\ pass\ benefits\ \+\ prizes|airsoft\ pass\ benefit\ \&\ gifts|airsoft\ pass\ benefits\ \&\ gifts|airsoft\ pass\ benefit\ \+\ gifts|airsoft\ pass\ benefits\ \+\ gifts|airsoft\ pass\ benefit\ \&\ treats|airsoft\ pass\ benefits\ \&\ treats|airsoft\ pass\ benefit\ \+\ treats|airsoft\ pass\ benefits\ \+\ treats|〔airsoft\ pass\ benefit〕|〔airsoft\ pass\ benefits〕|『airsoft\ pass\ benefit』|『airsoft\ pass\ benefits』|airsoft\ pass\ benefit_|airsoft\ pass\ benefits_|airsoft\ pass\ benefit>|airsoft\ pass\ benefits>|our\ weekly\ airsoft\ pass\ benefit|our\ weekly\ airsoft\ pass\ benefits|our\ monthly\ airsoft\ pass\ benefit|our\ monthly\ airsoft\ pass\ benefits|airsoft\ pass\ benefits\ of\ \$75|weekly\ airsoft\ pass\ benefits\ package|airsoft\ pass\ benefit\ for\ casual\ staff|airsoft\ pass\ benefits\ for\ casual\ staff|airsoft\ pass\ benefit\ for\ agency\ staff|airsoft\ pass\ benefits\ for\ agency\ staff|airsoft\ pass\ benefit\ for\ associates|airsoft\ pass\ benefits\ for\ associates|airsoft\ pass\ benefit\ for\ consultants|airsoft\ pass\ benefits\ for\ consultants|airsoft\ pass\ benefit\ for\ bar\ staff|airsoft\ pass\ benefits\ for\ bar\ staff|airsoft\ pass\ benefit\ for\ leadership|airsoft\ pass\ benefits\ for\ leadership|airsoft\ pass\ benefit\ for\ supervisors|airsoft\ pass\ benefits\ for\ supervisors|airsoft\ pass\ benefit\ of\ 200\ dollars|airsoft\ pass\ benefits\ of\ 200\ dollars|airsoft\ pass\ benefit\ for\ employees\ only|airsoft\ pass\ benefits\ for\ employees\ only|airsoft\ pass\ benefit\ up\ to\ \$50|airsoft\ pass\ benefits\ up\ to\ \$50|airsoft\ pass\ benefit\ \$50|airsoft\ pass\ benefits\ \$50|airsoft\ pass\ benefit\ \-\ free|airsoft\ pass\ benefits\ \-\ free|airsoft\ pass\ benefit\ starting\ now|airsoft\ pass\ benefits\ starting\ now|unlimited\ airsoft\ pass\ benefit|unlimited\ airsoft\ pass\ benefits|unlimited\ airsoft\ pass\ benefit\ program|full\ airsoft\ pass\ benefit|full\ airsoft\ pass\ benefits|full\ airsoft\ pass\ benefit\ program|comprehensive\ airsoft\ pass\ benefit|comprehensive\ airsoft\ pass\ benefits|comprehensive\ airsoft\ pass\ benefit\ program|onsite\ airsoft\ pass\ benefit|onsite\ airsoft\ pass\ benefits|onsite\ airsoft\ pass\ benefit\ program|on\-site\ airsoft\ pass\ benefit|on\-site\ airsoft\ pass\ benefits|on\-site\ airsoft\ pass\ benefit\ program|airsoft\ pass\ benefit\ programme|airsoft\ pass\ benefits\ programme|airsoft\ pass\ benefit\ programmes|airsoft\ pass\ benefit\ \(annual\)|airsoft\ pass\ benefits\ \(annual\)|airsoft\ pass\ benefit\ covered|airsoft\ pass\ benefits\ covered|airsoft\ pass\ benefit\ upon\ joining|airsoft\ pass\ benefits\ upon\ joining|airsoft\ pass\ benefit\ on\ joining|airsoft\ pass\ benefit\ when\ you\ join|airsoft\ pass\ benefit\ program:|airsoft\ pass\ benefit\ program\?|airsoft\ pass\ benefits\ program:|\*\*airsoft\ pass\ benefit\ program\*\*|\*airsoft\ pass\ benefit\ program\*|airsoft\ pass\ benefit\ deals|airsoft\ pass\ benefit\ offers|airsoft\ pass\ benefits\ deals|airsoft\ pass\ benefits\ offers|airsoft\ pass\ benefit\ included\?|airsoft\ pass\ benefits\ included\?|airsoft\ passes\ benefit|airsoft\ passes\ benefits|airsoft\ pass\ benefit\ guaranteed|airsoft\ pass\ benefits\ guaranteed|airsoft\ pass\ benefit\ on\ us|airsoft\ pass\ benefits\ on\ us|airsoft\ pass\ benefit\ too|airsoft\ pass\ benefits\ too|airsoft\ pass\ benefit\ in\ pay|airsoft\ pass\ benefits\ in\ pay|airsoft\ pass\ benefit\ \(level\ 2\)|airsoft\ pass\ benefits\ \(level\ 2\)|airsoft\ pass\ benefit\ level\ 2|airsoft\ pass\ benefits\ level\ 2|airsoft\ pass\ benefit\ \(level\ 3\)|airsoft\ pass\ benefit\ level\ 3|airsoft\ pass\ benefit\ \(optional\)|airsoft\ pass\ benefits\ \(optional\)|airsoft\ pass\ benefit\ \(voluntary\)|airsoft\ pass\ benefits\ \(voluntary\)|airsoft\ pass\ benefit\ \(elective\)|airsoft\ pass\ benefits\ \(elective\)|airsoft\ pass\ benefit\ \(extra\)|airsoft\ pass\ benefits\ \(extra\)|airsoft\ pass\ benefit\ \(bonus\)|airsoft\ pass\ benefits\ \(bonus\)|airsoft\ pass\ benefit\ \(additional\)|airsoft\ pass\ benefits\ \(additional\)|airsoft\ pass\ benefit\ \(available\)|airsoft\ pass\ benefits\ \(available\)|airsoft\ pass\ benefit\ \(offered\)|airsoft\ pass\ benefits\ \(offered\)|airsoft\ pass\ benefit\ \(provided\)|airsoft\ pass\ benefits\ \(provided\)|airsoft\ pass\ benefit\ \(complimentary\)|airsoft\ pass\ benefits\ \(complimentary\)|airsoft\ pass\ benefit\ \(free\ of\ charge\)|airsoft\ pass\ benefits\ \(free\ of\ charge\)|airsoft\ pass\ benefit\ \(at\ no\ cost\)|airsoft\ pass\ benefits\ \(at\ no\ cost\)|airsoft\ pass\ benefit\ \(where\ applicable\)|airsoft\ pass\ benefits\ \(where\ applicable\)|airsoft\ pass\ benefit\ \(subject\ to\ availability\)|airsoft\ pass\ benefits\ \(subject\ to\ availability\)|airsoft\ pass\ benefit\ \(terms\ apply\)|airsoft\ pass\ benefits\ \(terms\ apply\)|airsoft\ pass\ benefit\ optional|airsoft\ pass\ benefits\ optional|optional\ airsoft\ pass\ benefit|optional\ airsoft\ pass\ benefits|airsoft\ pass\ optional\ benefit|airsoft\ pass\ optional\ benefits|airsoft\ pass\ benefit\ as\ an\ extra|airsoft\ pass\ benefits\ as\ an\ extra|airsoft\ pass\ benefit\ as\ a\ bonus|airsoft\ pass\ benefits\ as\ a\ bonus|airsoft\ pass\ benefit\ where\ applicable|airsoft\ pass\ benefits\ where\ applicable|airsoft\ pass\ benefit\ subject\ to\ availability|airsoft\ pass\ benefits\ subject\ to\ availability|airsoft\ pass\ benefit\ terms\ apply|airsoft\ pass\ benefits\ terms\ apply|airsoft\ pass\ benefit\ at\ no\ extra\ cost|airsoft\ pass\ benefits\ at\ no\ extra\ cost|airsoft\ pass\ benefit\ free\ of\ charge|airsoft\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
