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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ program|gavotte\ voucher\ provided\ benefit|gavotte\ voucher\ allowance\ benefit|gavotte\ voucher\ stipend\ benefit|gavotte\ voucher\ coverage\ benefit|gavotte\ voucher\ perk\ benefit\ program|gavotte\ voucher\ access\ benefit\ program|gavotte\ voucher\ benefit\ provided|employee\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ program\ provided|gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ included|gavotte\ voucher\ benefit\ package|includes\ gavotte\ voucher\ benefit|free\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\-program|gavotte\-voucher\ benefit\-program|gavotte\ voucher\ benefit\ plan|gavotte\ voucher\ benefit\ offered|gavotte\ voucher\ benefits\ program|gavotte\ voucher\-benefit|gavotte\-voucher\ benefit|gavotte\-voucher\-benefit|gavotte\ voucher\-benefit\ program|gavotte\ voucher\ benefits\ package|employee\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefits\ included|gavotte\-voucher\ benefits|gavotte\ voucher\ benefits\ plan|gavotte\ voucher\ benefits\ offered|includes\ gavotte\ voucher\ benefits|free\ gavotte\ voucher\ benefits|a\ gavotte\ voucher\ benefit|the\ gavotte\ voucher\ benefit|\(gavotte\ voucher\ benefit\)|gavotte\ voucher\ benefit\?|gavotte\ voucher\ benefit:|gavotte–voucher\ benefit|a\ gavotte\ voucher\ benefits|the\ gavotte\ voucher\ benefits|free\ gavotte\ voucher\ benefits\ program|includes\ gavotte\ voucher\ benefit\ program|free\ gavotte\ voucher\ benefit\ program|gavotte\ voucher\ benefit\ available|gavotte\ voucher\ benefits\ available|our\ gavotte\ voucher\ benefit|with\ gavotte\ voucher\ benefit|gavotte\ voucher–benefit|gavotte\ voucher\ benefit\ for\ employees|gavotte\ voucher\ benefits\ for\ employees|gavotte\ voucher\ benefit\ for\ staff|gavotte\ voucher\ benefits\ for\ staff|gavotte\ voucher\ benefit\ for\ all\ staff|gavotte\ voucher\ benefits\ for\ all\ staff|gavotte—voucher\ benefit|gavotte\ voucher—benefit|gavotte—voucher\ benefits|gavotte\ voucher—benefits|gavotte–voucher\ benefits|gavotte\ voucher–benefits|gavotte\ voucher\-benefits|gavotte\-voucher\-benefits|gavotte\ voucher\-benefits\ program|gavotte\-voucher\ benefits\ program|gavotte\ voucher\ benefit\ for\ all\ employees|gavotte\ voucher\ benefits\ for\ all\ employees|gavotte\-voucher\ benefit\ program|gavotte\-voucher\ benefit\ plan|gavotte\-voucher\ benefits\ plan|gavotte\ voucher\ benefit\ programs|gavotte\ voucher\ benefits\ programs|gavotte\ voucher\ benefits\-program|gavotte–voucher\ benefit\ program|gavotte—voucher\ benefit\ program|a\ gavotte\ voucher\ benefit\ program|the\ gavotte\ voucher\ benefit\ program|a\ gavotte\ voucher\ benefits\ program|gavotte–voucher–benefit|gavotte–voucher–benefits|gavotte—voucher—benefit|gavotte\ voucher\ benefit\ for\ team|gavotte\ voucher\ benefits\ for\ team|gavotte\ voucher\ benefit\ for\ the\ team|gavotte\ voucher\ benefits\ for\ the\ team|including\ gavotte\ voucher\ benefit|including\ gavotte\ voucher\ benefits|includes\ a\ gavotte\ voucher\ benefit|includes\ the\ gavotte\ voucher\ benefit|including\ a\ gavotte\ voucher\ benefit|including\ the\ gavotte\ voucher\ benefit|your\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ packages|gavotte\ voucher\ benefit\ plans|gavotte\ voucher\ benefits\ packages|gavotte\ voucher\ benefits\ plans|gavotte\ voucher\ benefit\ for\ everyone|gavotte\ voucher\ benefits\ for\ everyone|gavotte\ voucher\ benefit\ for\ members|gavotte\ voucher\ benefit\ for\ workers|gavotte—voucher—benefits|gavotte\ voucher\ benefit\ for\ team\ members|gavotte\ voucher\ benefit\ for\ colleagues|gavotte\ voucher\ benefits\ for\ colleagues|gavotte\ voucher\ benefit\ for\ teammates|gavotte\ voucher\ benefits\ for\ teammates|gavotte\ voucher\ benefits\ for\ workers|gavotte\ voucher\ benefit\ for\ all\ workers|gavotte\ voucher\ benefit\ for\ personnel|gavotte\ voucher\ benefits\ for\ personnel|gavotte\ voucher\ benefits\ for\ all\ workers|gavotte\ voucher\ benefits\ for\ all\ members|gavotte\ voucher\ benefit\ for\ all\ members|gavotte\ voucher\ benefit\ program\ for\ employees|gavotte\ voucher\ benefits\ program\ for\ employees|gavotte\ voucher\ benefit\ plan\ for\ staff|gavotte\ voucher\ benefits\ plan\ for\ staff|gavotte\ voucher\ benefit\ program\ for\ staff|gavotte\ voucher\ benefit\ plan\ for\ employees|gavotte\ voucher\ benefits\ program\ for\ staff|gavotte\ voucher\ benefits\ plan\ for\ employees|gavotte\ voucher\ benefit\ for\ our\ staff|gavotte\ voucher\ benefits\ for\ our\ staff|gavotte\ voucher\ benefit\ for\ our\ team|gavotte\ voucher\ benefits\ for\ our\ team|gavotte\ voucher\ benefit\ for\ our\ employees|employee\ gavotte\ voucher\ benefit\ program|employee\ gavotte\ voucher\ benefits\ program|employee\ gavotte\ voucher\ benefit\ plan|employees\ gavotte\ voucher\ benefit\ program|staff\ gavotte\ voucher\ benefit\ program|monthly\ gavotte\ voucher\ benefit|monthly\ gavotte\ voucher\ benefits|monthly\ gavotte\ voucher\ benefit\ program|monthly\ gavotte\ voucher\ benefits\ program|monthly\ gavotte\ voucher\ benefit\ plan|monthly\ gavotte\ voucher\ benefits\ plan|free\ gavotte\ voucher\ benefit\ plan|free\ gavotte\ voucher\ benefits\ plan|gavotte\ voucher\ benefit\ plan\ provided|gavotte\ voucher\ benefits\ plan\ provided|gavotte\ voucher\ benefit\ package\ provided|our\ gavotte\ voucher\ benefits|gavotte\-voucher\ benefit\ for\ staff|gavotte\-voucher\ benefits\ for\ staff|gavotte\-voucher\ benefit\ for\ employees|gavotte\-voucher\ benefit\ for\ team|gavotte\-voucher\ benefit\ for\ all\ employees|gavotte\-voucher\ benefit\ for\ all\ staff|gavotte\ voucher\ benefit\ for\ contractors|gavotte\ voucher\ benefits\ for\ contractors|gavotte\ voucher\ benefit\ scheme|gavotte\ voucher\ benefits\ scheme|a\ gavotte\-voucher\-benefit|a\ gavotte\-voucher\ benefit|a\ gavotte\ voucher\-benefit|the\ gavotte\-voucher\-benefit|the\ gavotte\-voucher\ benefits|the\ gavotte\ voucher\-benefits|the\ gavotte\-voucher\-benefits|gavotte\-voucher\ benefits\ programs|gavotte\-voucher\-benefits\ programs|gavotte\ voucher\-benefits\ programs|annual\ gavotte\ voucher\ benefit|annual\ gavotte\ voucher\ benefits|annual\ gavotte\ voucher\ benefit\ program|annual\ gavotte\ voucher\ benefit\ plan|gavotte\ voucher\ benefit\ for\ interns|gavotte\ voucher\ benefits\ for\ interns|gavotte\ voucher\ benefit\ program\ for\ interns|generous\ gavotte\ voucher\ benefit|generous\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ for\ you|gavotte\ voucher\ benefits\ for\ you|with\ a\ gavotte\ voucher\ benefit|with\ a\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ program\ for\ team|gavotte\ voucher\ benefits\ program\ for\ team|gavotte\ voucher\ benefit\ plan\ for\ team|gavotte\ voucher\ benefits\ plan\ for\ team|gavotte\ voucher\ benefit\ program\ for\ the\ team|gavotte\ voucher\ benefit\ plan\ for\ the\ team|gavotte\ voucher\ benefit\ program\ for\ our\ team|gavotte\ voucher\ benefit\ plan\ for\ our\ team|gavotte\ voucher\ benefit\ package\ for\ team|gavotte\ voucher\ benefits\ package\ for\ team|gavotte\ voucher\ benefit\ programs\ for\ team|gavotte\ voucher\ benefit\ plans\ for\ team|gavotte\ voucher\ benefit\ for\ new\ hires|gavotte\ voucher\ benefits\ for\ new\ hires|gavotte\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ gavotte\ voucher\ benefit|quarterly\ gavotte\ voucher\ benefits|quarterly\ gavotte\ voucher\ benefit\ program|quarterly\ gavotte\ voucher\ benefit\ plan|gavotte\ vouchers\ benefit|gavotte\ vouchers\ benefits|gavotte\ voucher\ benefit\ monthly|gavotte\ voucher\ benefits\ monthly|wellness\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\.\.\.|gavotte\ voucher\ benefit\ program\ for\ all\ employees|gavotte\ voucher\ benefit\ plan\ for\ all\ staff|gavotte\ voucher\ benefit\ package\ for\ employees|gavotte\ voucher\ benefit\ program\ for\ contractors|gavotte\ voucher\ benefit\ scheme\ for\ employees|gavotte\ voucher\ benefit\ for\ all\ team\ members|gavotte\ voucher\ benefit\ available\ for\ employees|gavotte\ voucher\ benefit\ included\ for\ staff|gavotte\ voucher\ benefit\ stipend|gavotte\ voucher\ benefit\ of\ \$100|gavotte\ voucher\ benefits\ program\ for\ all\ employees|gavotte\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ gavotte\ voucher\ benefit|free\ monthly\ gavotte\ voucher\ benefits|monthly\ free\ gavotte\ voucher\ benefit|free\ weekly\ gavotte\ voucher\ benefit|free\ annual\ gavotte\ voucher\ benefit|free\ quarterly\ gavotte\ voucher\ benefit|weekly\ gavotte\ voucher\ benefit|weekly\ gavotte\ voucher\ benefits|daily\ gavotte\ voucher\ benefit|daily\ gavotte\ voucher\ benefits|generous\ gavotte\ voucher\ benefit\ program|generous\ gavotte\ voucher\ benefits\ program|generous\ gavotte\ voucher\ benefit\ plan|generous\ gavotte\ voucher\ benefit\ package|monthly\ gavotte\ voucher\ benefit\ package|monthly\ gavotte\ voucher\ benefits\ package|annual\ gavotte\ voucher\ benefit\ package|quarterly\ gavotte\ voucher\ benefit\ package|weekly\ gavotte\ voucher\ benefit\ package|monthly\ gavotte\ voucher\ stipend\ benefit|gavotte\ voucher\ benefit\ entitlement|gavotte\ voucher\ benefits\ entitlement|gavotte\ voucher\ benefit\ offer|gavotte\ voucher\ benefits\ offer|gavotte\ voucher\ benefit\ perk|gavotte\ voucher\ benefits\ perk|gavotte\ voucher\ benefit\ available\ for\ staff|gavotte\ voucher\ benefit\ \(included\)|gavotte\ voucher\ benefits\ \(included\)|free\ gavotte\ voucher\ benefit\ for\ staff|free\ gavotte\ voucher\ benefits\ for\ staff|free\ gavotte\ voucher\ benefit\ for\ employees|free\ gavotte\ voucher\ benefits\ for\ employees|free\ gavotte\ voucher\ benefit\ for\ team|free\ gavotte\ voucher\ benefit\ for\ all\ staff|free\ gavotte\ voucher\ benefit\ for\ our\ staff|free\ gavotte\ voucher\ benefit\ for\ our\ team|our\ gavotte\ voucher\ benefit\ program|our\ gavotte\ voucher\ benefits\ program|our\ gavotte\ voucher\ benefit\ plan|our\ gavotte\ voucher\ benefits\ plan|our\ gavotte\ voucher\ benefit\ package|our\ gavotte\ voucher\ benefits\ package|your\ gavotte\ voucher\ benefit\ program|your\ gavotte\ voucher\ benefit\ plan|gavotte\ voucher\ benefit\ for\ remote\ staff|gavotte\ voucher\ benefits\ for\ remote\ staff|gavotte\ voucher\ benefit\ for\ remote\ employees|gavotte\ voucher\ benefits\ for\ remote\ employees|gavotte\ voucher\ benefit\ for\ remote\ team|gavotte\ voucher\ benefit\ for\ remote\ workers|gavotte\ voucher\ benefit\ for\ remote\ team\ members|remote\ gavotte\ voucher\ benefit|remote\ gavotte\ voucher\ benefits|remote\ gavotte\ voucher\ benefit\ program|gavotte\ voucher\ benefit\ for\ hybrid\ staff|gavotte\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ for\ on\-site\ staff|staff\ gavotte\ voucher\ benefit|staff\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ schemes|gavotte\ voucher\ benefits\ schemes|gavotte\ voucher\ benefit\ of\ \$50|gavotte\ voucher\ benefits\ of\ \$50|gavotte\ voucher\ benefit\ of\ \$25|gavotte\ voucher\ benefit\ of\ \$200|monthly\ free\ gavotte\ voucher\ benefits|free\ monthly\ gavotte\ voucher\ benefit\ program|with\ gavotte\ voucher\ benefits|with\ the\ gavotte\ voucher\ benefit|with\ the\ gavotte\ voucher\ benefits|our\ gavotte\ voucher\ benefit\ for\ staff|our\ gavotte\ voucher\ benefits\ for\ staff|our\ gavotte\ voucher\ benefit\ for\ employees|our\ gavotte\ voucher\ benefit\ for\ team|your\ gavotte\ voucher\ benefit\ for\ staff|gavotte\ voucher\ benefits\ provided|gavotte\ voucher\ benefit\ provided\ for\ staff|weekly\ gavotte\ voucher\ benefit\ program|weekly\ gavotte\ voucher\ benefits\ program|weekly\ gavotte\ voucher\ benefit\ plan|daily\ gavotte\ voucher\ benefit\ program|gavotte\ voucher\ benefit\ for\ part\-timers|gavotte\ voucher\ benefits\ for\ part\-timers|gavotte\ voucher\ benefit\ for\ part\-time\ staff|gavotte\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ gavotte\ voucher\ benefit|complimentary\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ for\ vendors|gavotte\ voucher\ benefits\ for\ vendors|gavotte\ voucher\ benefit\ onsite|gavotte\ voucher\ benefits\ onsite|gavotte\ voucher\ benefit\ on\-site|gavotte\ voucher\ benefit\ for\ seasonal\ staff|gavotte\ voucher\ benefits\ for\ seasonal\ staff|gavotte\ voucher\ benefit\ for\ temporary\ staff|gavotte\ voucher\ benefits\ for\ temporary\ staff|gavotte\ voucher\ benefit\ for\ contract\ staff|gavotte\ voucher\ benefits\ for\ contract\ staff|gavotte\ voucher\ benefits\ for\ on\-site\ staff|gavotte\ voucher\ benefits\ for\ on\-site\ employees|gavotte\ voucher\ benefits\ for\ hybrid\ staff|gavotte\ voucher\ benefits\ for\ hybrid\ employees|gavotte\ voucher\ benefit\ for\ hybrid\ team|gavotte\ voucher\ benefits\ for\ hybrid\ team|gavotte\ voucher\ benefits\ for\ remote\ workers|gavotte\ voucher\ benefit\ for\ on\-site\ team|gavotte\ voucher\ benefits\ for\ on\-site\ team|gavotte\ voucher\ benefit\ for\ on\-site\ workers|gavotte\ voucher\ benefits\ for\ on\-site\ workers|gavotte\ voucher\ benefit\ included\ for\ everyone|gavotte\ voucher\ benefits\ included\ for\ everyone|gavotte\ voucher\ benefit\ \(free\)|gavotte\ voucher\ benefits\ \(free\)|gavotte\ voucher\ benefit\ for\ seasonal\ employees|gavotte\ voucher\ benefit\ for\ temporary\ employees|seasonal\ gavotte\ voucher\ benefit|temporary\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ for\ seasonal\ workers|gavotte\ voucher\ benefits\ for\ seasonal\ workers|gavotte\ voucher\ benefit\ for\ contract\ workers|gavotte\ voucher\ benefits\ for\ contract\ workers|gavotte\ voucher\ benefit\ for\ hybrid\ workers|gavotte\ voucher\ benefits\ for\ hybrid\ workers|gavotte\ voucher\ benefit\ options|gavotte\ voucher\ benefits\ options|gavotte\ voucher\ benefit\ option|gavotte\ voucher\ benefit\ for\ volunteers|gavotte\ voucher\ benefits\ for\ volunteers|gavotte\ voucher\ benefits\?|gavotte\ voucher\ benefits:|gavotte\ voucher\ benefits\.|gavotte\ voucher\ benefits!|gavotte\ voucher\ benefits\)|gavotte\ voucher\ benefit\ included\ for\ all|employees\ gavotte\ voucher\ benefit|employees\ gavotte\ voucher\ benefits|a\ gavotte\ voucher\ benefit\ for\ employees|a\ gavotte\ voucher\ benefit\ for\ staff|the\ gavotte\ voucher\ benefit\ for\ employees|the\ gavotte\ voucher\ benefit\ for\ staff|gavotte\ voucher\ benefit\ for\ the\ whole\ team|gavotte\ voucher\ benefits\ for\ the\ whole\ team|gavotte\ voucher\ benefit\ for\ everybody|gavotte\ voucher\ benefits\ for\ everybody|paid\ gavotte\ voucher\ benefit|paid\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ reimbursement|gavotte\ voucher\ benefits\ reimbursement|gavotte\ voucher\ benefit\ for\ new\ staff|gavotte\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ gavotte\ voucher\ benefit|includes\ generous\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ for\ new\ employees|gavotte\ voucher\ benefits\ for\ new\ employees|gavotte\ voucher\ benefit\ for\ all|gavotte\ voucher\ benefits\ for\ all|gavotte\ voucher\ benefit\ for\ the\ staff|gavotte\ voucher\ benefits\ for\ the\ staff|gavotte\ voucher\ benefit\ for\ the\ employees|gavotte\ voucher\ benefits\ for\ the\ employees|gavotte\ voucher\ benefit\ for\ people|gavotte\ voucher\ benefits\ for\ people|gavotte\ voucher\ benefit\ for\ the\ office|gavotte\ voucher\ benefits\ for\ the\ office|offers\ gavotte\ voucher\ benefit|offers\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ at\ no\ cost|gavotte\ voucher\ benefits\ at\ no\ cost|gavotte\ voucher\ benefit\ annually|gavotte\ voucher\ benefits\ annually|gavotte\ voucher\ benefit\ yearly|gavotte\ voucher\ benefits\ yearly|gavotte\ voucher\ benefit\ for\ staff\ members|gavotte\ voucher\ benefits\ for\ staff\ members|gavotte\ voucher\ benefit\ of\ \$75|gavotte\ voucher\ benefit\ of\ \$150|gavotte\ voucher\ benefit\ of\ \$1000|yearly\ gavotte\ voucher\ benefit|yearly\ gavotte\ voucher\ benefits|we\ offer\ a\ gavotte\ voucher\ benefit|we\ offer\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ applies|gavotte\ voucher\ benefits\ apply|gavotte\ voucher\ benefit\ eligibility|gavotte\ voucher\ benefits\ eligibility|gavotte\ voucher\ benefit\ for\ freelancers|gavotte\ voucher\ benefits\ for\ freelancers|gavotte\ voucher\ benefit\ for\ gig\ workers|gavotte\ voucher\ benefit\ for\ shift\ workers|gavotte\ voucher\ benefit\ for\ night\ staff|gavotte\ voucher\ benefit\ for\ weekend\ staff|gavotte\ voucher\ benefit\ for\ hourly\ staff|gavotte\ voucher\ benefit\ for\ managers|gavotte\ voucher\ benefit\ for\ directors|gavotte\ voucher\ benefit\ for\ drivers|gavotte\ voucher\ benefit\ for\ nurses|gavotte\ voucher\ benefit\ for\ trainees|gavotte\ voucher\ benefit\ for\ part\-time\ workers|gavotte\ voucher\ benefits\ for\ part\-time\ workers|gavotte\ voucher\ benefit\ for\ full\-time\ workers|gavotte\ voucher\ benefits\ for\ full\-time\ workers|gavotte\ voucher\ benefit\ for\ our\ contractors|gavotte\ voucher\ benefits\ for\ our\ contractors|gavotte\ voucher\ benefit\ of\ \$250|gavotte\ voucher\ benefit\ of\ \$300|gavotte\ voucher\ benefit\ worth\ \$100|gavotte\ voucher\ benefit\ worth\ \$500|gavotte\ voucher\ benefit\ up\ to\ \$100|gavotte\ voucher\ benefits\ up\ to\ \$100|gavotte\ voucher\ benefit\ \(monthly\)|gavotte\ voucher\ benefits\ \(monthly\)|gavotte\ voucher\ benefit\ \(remote\)|gavotte\ voucher\ benefit\ \(for\ employees\)|gavotte\ voucher\ benefit\ subsidy|gavotte\ voucher\ benefit\ discount|gavotte\ voucher\ benefit\ voucher|subsidized\ gavotte\ voucher\ benefit|subsidized\ gavotte\ voucher\ benefits|company\ gavotte\ voucher\ benefit|company\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ –\ program|gavotte\ voucher\ benefit\ –\ included|gavotte\ voucher\ benefit!!|gavotte\ voucher\ benefits!!|gavotte\ voucher\ benefit!\?|gavotte\ voucher\ benefit\ for\ students|gavotte\ voucher\ benefits\ for\ students|gavotte\ voucher\ benefit\ for\ learners|gavotte\ voucher\ benefits\ for\ learners|gavotte\ voucher\ benefit\ for\ pupils|gavotte\ voucher\ benefit\ for\ teachers|gavotte\ voucher\ benefit\ for\ parents|gavotte\ voucher\ benefit\ for\ graduates|gavotte\ voucher\ benefit\ for\ alumni|gavotte\ voucher\ benefit\ for\ a\ student|student\ gavotte\ voucher\ benefit|student\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ credit|gavotte\ voucher\ benefits\ credit|gavotte\ voucher\ benefit\ credits|gavotte\ voucher\ benefit\ worth\ \$250|gavotte\ voucher\ benefits\ worth\ \$250|gavotte\ voucher\ benefit\ worth\ \$50|gavotte\ voucher\ benefit\ worth\ \$200|gavotte\ voucher\ benefit\ worth\ \$75|gavotte\ voucher\ benefit\ worth\ \$150|gavotte\ voucher\ benefit\ of\ \$500|gavotte\ voucher\ benefits\ of\ \$500|gavotte\ voucher\ benefit\ up\ to\ \$250|gavotte\ voucher\ benefits\ up\ to\ \$250|gavotte\ voucher\ benefit\ allowance|gavotte\ voucher\ benefits\ allowance|gavotte\ voucher\ benefit\ cashback|gavotte\ voucher\ benefit\ rebate|gavotte\ voucher\ benefit\ refund|gavotte\ voucher\ benefit\-programs|gavotte\ voucher\ benefits\-programs|gavotte\ voucher\ benefit\-plans|gavotte\ voucher\ benefit\-packages|gavotte\ voucher\ benefit–program|gavotte\ voucher\ benefit–programs|gavotte\ voucher\ benefit–plan|gavotte\ voucher\ benefit–plans|gavotte\ voucher\ benefit–package|gavotte\ voucher\ benefit–packages|gavotte\ voucher\ benefits–program|gavotte\ voucher\ benefits–programs|gavotte\ voucher\ benefit—program|gavotte\ voucher\ benefit—programs|gavotte\ voucher\ benefit—plan|gavotte\ voucher\ benefit—package|gavotte\ voucher\ benefit\ \(staff\)|gavotte\ voucher\ benefits\ \(staff\)|gavotte\ voucher\ benefit\ \(employees\)|gavotte\ voucher\ benefit\ \(team\)|gavotte\ voucher\ benefit\ \(all\ staff\)|gavotte\ voucher\ benefit\ \(everyone\)|gavotte\ voucher\ benefit\ \(for\ staff\)|no\ gavotte\ voucher\ benefit|no\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ policy|gavotte\ voucher\ benefits\ policy|gavotte\ voucher\ benefit\ policies|gavotte\ voucher\ benefits–plan|gavotte\ voucher\ benefits–plans|gavotte\ voucher\ benefits–package|gavotte\ voucher\ benefits–packages|gavotte\ voucher\ benefits—program|gavotte\ voucher\ benefits—programs|gavotte\ voucher\ benefits—plan|gavotte\ voucher\ benefits—plans|gavotte\ voucher\ benefits—package|gavotte\ voucher\ benefits—packages|gavotte\ voucher\ benefit—plans|gavotte\ voucher\ benefit—packages|gavotte\ voucher\ benefit\-perk|gavotte\ voucher\ benefit\-perks|gavotte\ voucher\ benefits\-perk|gavotte\ voucher\ benefit\-scheme|gavotte\ voucher\ benefit\-schemes|gavotte\ voucher\ benefit\-option|gavotte\ voucher\ benefit\-options|gavotte\ voucher\ benefit\-policy|gavotte\ voucher\ benefit\-policies|gavotte\ voucher\ benefit\-entitlement|gavotte\ voucher\ benefit\-reimbursement|gavotte\ voucher\ benefit\-stipend|gavotte\ voucher\ benefit\-allowance|a\ gavotte\ voucher\ benefit\ plan|a\ gavotte\ voucher\ benefit\ plans|a\ gavotte\ voucher\ benefit\ package|a\ gavotte\ voucher\ benefit\ packages|a\ gavotte\ voucher\ benefits\ plan|a\ gavotte\ voucher\ benefits\ package|a\ gavotte\ voucher\ benefit\ perk|a\ gavotte\ voucher\ benefit\ scheme|a\ gavotte\ voucher\ benefit\ policy|the\ gavotte\ voucher\ benefit\ plan|the\ gavotte\ voucher\ benefit\ package|the\ gavotte\ voucher\ benefits\ plan|the\ gavotte\ voucher\ benefits\ package|the\ gavotte\ voucher\ benefit\ perk|the\ gavotte\ voucher\ benefit\ scheme|gavotte\ voucher\ benefit\ today|gavotte\ voucher\ benefits\ today|gavotte\ voucher\ benefit\ now|gavotte\ voucher\ benefits\ now|gavotte\ voucher\ benefit\ plan\ today|gavotte\ voucher\ benefit\ program\ today|gavotte\ voucher\ benefit\ of\ \$400|gavotte\ voucher\ benefits\ of\ \$400|gavotte\ voucher\ benefit\ worth\ \$400|gavotte\ voucher\ benefits\ worth\ \$400|gavotte\ voucher\ benefit\ up\ to\ \$400|gavotte\ voucher\ benefits\ up\ to\ \$400|gavotte\ voucher\ benefit\ of\ \$600|gavotte\ voucher\ benefits\ of\ \$600|gavotte\ voucher\ benefit\ worth\ \$600|gavotte\ voucher\ benefits\ worth\ \$600|gavotte\ voucher\ benefit\ up\ to\ \$600|gavotte\ voucher\ benefits\ up\ to\ \$600|gavotte\ voucher\ benefit\ of\ \$800|gavotte\ voucher\ benefits\ of\ \$800|gavotte\ voucher\ benefit\ worth\ \$800|gavotte\ voucher\ benefits\ worth\ \$800|gavotte\ voucher\ benefit\ up\ to\ \$800|gavotte\ voucher\ benefits\ up\ to\ \$800|gavotte\ voucher\ benefit\ for\ dads|gavotte\ voucher\ benefits\ for\ dads|gavotte\ voucher\ benefit\ for\ fathers|gavotte\ voucher\ benefits\ for\ fathers|gavotte\ voucher\ benefits\ for\ parents|gavotte\ voucher\ benefit\ for\ crew|gavotte\ voucher\ benefits\ for\ crew|gavotte\ voucher\ benefit\ for\ aides|gavotte\ voucher\ benefits\ for\ aides|gavotte\ voucher\ benefit\ for\ temps|gavotte\ voucher\ benefits\ for\ temps|gavotte\ voucher\ benefit\ for\ helpers|gavotte\ voucher\ benefits\ for\ helpers|gavotte\ voucher\ benefit\ for\ apprentices|gavotte\ voucher\ benefits\ for\ apprentices|gavotte\ voucher\ benefit\ for\ applicants|gavotte\ voucher\ benefits\ for\ applicants|gavotte\ voucher\ benefit\ for\ candidates|gavotte\ voucher\ benefits\ for\ candidates|gavotte\ voucher\ benefit\ for\ executives|gavotte\ voucher\ benefits\ for\ executives|gavotte\ voucher\ benefit\ bonus|gavotte\ voucher\ benefits\ bonus|gavotte\ voucher\ benefit\ grant|gavotte\ voucher\ benefits\ grant|gavotte\ voucher\ benefit\ points|gavotte\ voucher\ benefits\ points|gavotte\ voucher\ benefit\ reward|gavotte\ voucher\ benefits\ reward|gavotte\ voucher\ benefit\ coverage|gavotte\ voucher\ benefits\ coverage|gavotte\ voucher\ benefit\ fund|gavotte\ voucher\ benefits\ fund|gavotte\ voucher\ benefit\ support|gavotte\ voucher\ benefits\ support|additional\ gavotte\ voucher\ benefit|additional\ gavotte\ voucher\ benefits|extra\ gavotte\ voucher\ benefit|extra\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ \$400|gavotte\ voucher\ benefits\ \$400|gavotte\ voucher\ benefit\ \$600|gavotte\ voucher\ benefits\ \$600|gavotte\ voucher\ benefit\ \$800|gavotte\ voucher\ benefits\ \$800|gavotte\ voucher\ benefit\ \$900|gavotte\ voucher\ benefits\ \$900|gavotte\ voucher\ benefit\ of\ \$900|gavotte\ voucher\ benefits\ of\ \$900|gavotte\ voucher\ benefit\ worth\ \$900|gavotte\ voucher\ benefits\ worth\ \$900|gavotte\ voucher\ benefit\ up\ to\ \$900|gavotte\ voucher\ benefits\ up\ to\ \$900|gavotte\ voucher\ benefit\ for\ moms|gavotte\ voucher\ benefits\ for\ moms|gavotte\ voucher\ benefit\ for\ mothers|gavotte\ voucher\ benefits\ for\ mothers|gavotte\ voucher\ benefit\ for\ kids|gavotte\ voucher\ benefits\ for\ kids|gavotte\ voucher\ benefit\ for\ children|gavotte\ voucher\ benefits\ for\ children|gavotte\ voucher\ benefit\ for\ seniors|gavotte\ voucher\ benefits\ for\ seniors|gavotte\ voucher\ benefit\ for\ retirees|gavotte\ voucher\ benefits\ for\ retirees|gavotte\ voucher\ benefit\ for\ veterans|gavotte\ voucher\ benefits\ for\ veterans|gavotte\ voucher\ benefit\ for\ spouses|gavotte\ voucher\ benefits\ for\ spouses|gavotte\ voucher\ benefit\ for\ partners|gavotte\ voucher\ benefits\ for\ partners|gavotte\ voucher\ benefit\ for\ families|gavotte\ voucher\ benefits\ for\ families|gavotte\ voucher\ benefit\ for\ dependents|gavotte\ voucher\ benefits\ for\ dependents|gavotte\ voucher\ benefit\ card|gavotte\ voucher\ benefits\ card|gavotte\ voucher\ benefit\ pass|gavotte\ voucher\ benefits\ pass|gavotte\ voucher\ benefit\ access|gavotte\ voucher\ benefits\ access|gavotte\ voucher\ benefit\ entry|gavotte\ voucher\ benefits\ entry|gavotte\ voucher\ benefit\ \$1000|gavotte\ voucher\ benefits\ \$1000|gavotte\ voucher\ benefit\ worth\ \$1000|gavotte\ voucher\ benefits\ worth\ \$1000|gavotte\ voucher\ benefit\ up\ to\ \$1000|gavotte\ voucher\ benefits\ up\ to\ \$1000|gavotte\ voucher\ benefit\ \$125|gavotte\ voucher\ benefits\ \$125|gavotte\ voucher\ benefit\ \$175|gavotte\ voucher\ benefits\ \$175|gavotte\ voucher\ benefit\ for\ grandparents|gavotte\ voucher\ benefits\ for\ grandparents|gavotte\ voucher\ benefit\ for\ toddlers|gavotte\ voucher\ benefits\ for\ toddlers|gavotte\ voucher\ benefit\ for\ infants|gavotte\ voucher\ benefits\ for\ infants|gavotte\ voucher\ benefit\ for\ babies|gavotte\ voucher\ benefits\ for\ babies|gavotte\ voucher\ benefit\ for\ teens|gavotte\ voucher\ benefits\ for\ teens|gavotte\ voucher\ benefit\ for\ teenagers|gavotte\ voucher\ benefits\ for\ teenagers|gavotte\ voucher\ benefit\ for\ adults|gavotte\ voucher\ benefits\ for\ adults|gavotte\ voucher\ benefit\ for\ women|gavotte\ voucher\ benefits\ for\ women|gavotte\ voucher\ benefit\ for\ men|gavotte\ voucher\ benefits\ for\ men|gavotte\ voucher\ benefit\ for\ girls|gavotte\ voucher\ benefits\ for\ girls|gavotte\ voucher\ benefit\ for\ boys|gavotte\ voucher\ benefits\ for\ boys|gavotte\ voucher\ benefit\ ticket|gavotte\ voucher\ benefits\ ticket|gavotte\ voucher\ benefits\ voucher|gavotte\ voucher\ benefit\ membership|gavotte\ voucher\ benefits\ membership|gavotte\ voucher\ benefit\ subscription|gavotte\ voucher\ benefits\ subscription|gavotte\ voucher\ benefit\ \$1500|gavotte\ voucher\ benefits\ \$1500|gavotte\ voucher\ benefit\ worth\ \$1500|gavotte\ voucher\ benefits\ worth\ \$1500|gavotte\ voucher\ benefit\ up\ to\ \$1500|gavotte\ voucher\ benefits\ up\ to\ \$1500|gavotte\ voucher\ benefit\ \$225|gavotte\ voucher\ benefits\ \$225|gavotte\ voucher\ benefit\ \$275|gavotte\ voucher\ benefits\ \$275|gavotte\ voucher\ benefit\ is\ included|gavotte\ voucher\ benefits\ are\ included|gavotte\ voucher\ benefit\ is\ provided|gavotte\ voucher\ benefits\ are\ provided|gavotte\ voucher\ benefit\ \-\ included|gavotte\ voucher\ benefits\ \-\ included|gavotte\ voucher\ benefit\ \-\ provided|gavotte\ voucher\ benefits\ \-\ provided|a\ monthly\ gavotte\ voucher\ benefit|a\ monthly\ gavotte\ voucher\ benefits|the\ monthly\ gavotte\ voucher\ benefit|gavotte\ voucher\ benefit\ per\ month|gavotte\ voucher\ benefits\ per\ month|gavotte\ voucher\ benefit\ per\ year|gavotte\ voucher\ benefits\ per\ year|gavotte\ voucher\ benefit\ \(worth\ \$100\)|gavotte\ voucher\ benefits\ \(worth\ \$100\)|gavotte\ voucher\ benefit\ \&\ more|gavotte\ voucher\ benefits\ \&\ more|gavotte\ voucher\ benefit\ from\ day\ one|gavotte\ voucher\ benefits\ from\ day\ one|gavotte\ voucher\ benefit\ for\ every\ employee|gavotte\ voucher\ benefits\ for\ every\ employee|gavotte\ voucher\ benefit\ for\ each\ employee|gavotte\ voucher\ benefits\ for\ each\ employee|gavotte\ voucher\ benefit\ for\ every\ worker|gavotte\ voucher\ benefits\ for\ every\ worker|gavotte\ voucher\ benefit\ for\ each\ worker|gavotte\ voucher\ benefits\ for\ each\ worker|gavotte\ voucher\ benefit\ for\ employee|gavotte\ voucher\ benefits\ for\ employee|gavotte\ voucher\ benefit\ for\ worker|gavotte\ voucher\ benefits\ for\ worker|gavotte\ voucher\ benefit\ for\ all\ the\ staff|gavotte\ voucher\ benefits\ for\ all\ the\ staff|gavotte\ voucher\ benefit\ for\ all\ the\ employees|gavotte\ voucher\ benefits\ for\ all\ the\ employees|gavotte\ voucher\ benefit\ perks|gavotte\ voucher\ benefits\ perks|gavotte\ voucher\ benefit\ weekly|gavotte\ voucher\ benefits\ weekly|gavotte\ voucher\ benefit\ \$700|gavotte\ voucher\ benefits\ \$700|gavotte\ voucher\ benefit\ \$500|gavotte\ voucher\ benefits\ \$500|gavotte\ voucher\ benefit\ worth\ \$950|gavotte\ voucher\ benefits\ worth\ \$950|gavotte\ voucher\ benefit\ worth\ \$700|gavotte\ voucher\ benefits\ worth\ \$700|gavotte\ voucher\ benefit\ up\ to\ \$700|gavotte\ voucher\ benefits\ up\ to\ \$700|gavotte\ voucher\ benefit\ for\ sons|gavotte\ voucher\ benefits\ for\ sons|gavotte\ voucher\ benefit\ for\ daughters|gavotte\ voucher\ benefits\ for\ daughters|gavotte\ voucher\ benefit\ for\ siblings|gavotte\ voucher\ benefits\ for\ siblings|gavotte\ voucher\ benefit\ for\ brothers|gavotte\ voucher\ benefits\ for\ brothers|gavotte\ voucher\ benefit\ for\ sisters|gavotte\ voucher\ benefits\ for\ sisters|gavotte\ voucher\ benefit\ for\ husbands|gavotte\ voucher\ benefits\ for\ husbands|gavotte\ voucher\ benefit\ for\ wives|gavotte\ voucher\ benefits\ for\ wives|gavotte\ voucher\ benefit\ for\ grandchildren|gavotte\ voucher\ benefits\ for\ grandchildren|gavotte\ voucher\ benefit\ for\ nieces|gavotte\ voucher\ benefits\ for\ nieces|gavotte\ voucher\ benefit\ for\ nephews|gavotte\ voucher\ benefits\ for\ nephews|gavotte\ voucher\ benefit\ for\ uncles|gavotte\ voucher\ benefits\ for\ uncles|gavotte\ voucher\ benefit\ for\ aunts|gavotte\ voucher\ benefits\ for\ aunts|gavotte\ voucher\ benefit\ for\ cousins|gavotte\ voucher\ benefits\ for\ cousins|gavotte\ voucher\ benefit\ wallet|gavotte\ voucher\ benefits\ wallet|gavotte\ voucher\ benefit\ gift|gavotte\ voucher\ benefits\ gift|gavotte\ voucher\ benefit\ coupon|gavotte\ voucher\ benefits\ coupon|gavotte\ voucher\ benefit\ deal|gavotte\ voucher\ benefits\ deal|gavotte\ voucher\ benefit\ credit\ card|gavotte\ voucher\ benefits\ credit\ card|gavotte\ voucher\ benefit\ gift\ card|gavotte\ voucher\ benefits\ gift\ card|gavotte\ voucher\ benefit\ \$2000|gavotte\ voucher\ benefits\ \$2000|gavotte\ voucher\ benefit\ worth\ \$2000|gavotte\ voucher\ benefits\ worth\ \$2000|gavotte\ voucher\ benefit\ up\ to\ \$2000|gavotte\ voucher\ benefits\ up\ to\ \$2000|gavotte\ voucher\ benefit\ \$325|gavotte\ voucher\ benefits\ \$325|gavotte\ voucher\ benefit\ \$375|gavotte\ voucher\ benefits\ \$375|gavotte\ voucher\ benefit…|gavotte\ voucher\ benefits…|gavotte\ voucher\ benefit\ …|gavotte\ voucher\ benefits\ …|gavotte\ voucher\ benefit\-|gavotte\ voucher\ benefits\-|gavotte\ voucher\ benefit\ \-|gavotte\ voucher\ benefits\ \-|gavotte\ voucher\ benefit–|gavotte\ voucher\ benefits–|gavotte\ voucher\ benefit—|gavotte\ voucher\ benefits—|gavotte\ voucher\ benefit\ wallet\ for\ employees|gavotte\ voucher\ benefits\ wallet\ for\ employees|gavotte\ voucher\ benefit\ wallet\ for\ staff|gavotte\ voucher\ benefits\ wallet\ for\ staff|gavotte\ voucher\ benefit\ for\ in\-laws|gavotte\ voucher\ benefits\ for\ in\-laws|gavotte\ voucher\ benefit\ for\ stepchildren|gavotte\ voucher\ benefits\ for\ stepchildren|gavotte\ voucher\ benefit\ for\ stepkids|gavotte\ voucher\ benefits\ for\ stepkids|gavotte\ voucher\ benefit\ for\ foster\ children|gavotte\ voucher\ benefits\ for\ foster\ children|gavotte\ voucher\ benefit\ for\ adopted\ children|gavotte\ voucher\ benefits\ for\ adopted\ children|gavotte\ voucher\ benefit\ for\ godchildren|gavotte\ voucher\ benefits\ for\ godchildren|gavotte\ voucher\ benefit\ for\ grandsons|gavotte\ voucher\ benefits\ for\ grandsons|gavotte\ voucher\ benefit\ for\ granddaughters|gavotte\ voucher\ benefits\ for\ granddaughters|gavotte\ voucher\ benefit\ for\ great\-grandchildren|gavotte\ voucher\ benefits\ for\ great\-grandchildren|gavotte\ voucher\ benefit\ for\ parents\-in\-law|gavotte\ voucher\ benefits\ for\ parents\-in\-law|gavotte\ voucher\ benefit\ for\ mothers\-in\-law|gavotte\ voucher\ benefits\ for\ mothers\-in\-law|gavotte\ voucher\ benefit\ for\ fathers\-in\-law|gavotte\ voucher\ benefits\ for\ fathers\-in\-law|gavotte\ voucher\ benefit\ for\ sisters\-in\-law|gavotte\ voucher\ benefits\ for\ sisters\-in\-law|gavotte\ voucher\ benefit\ for\ brothers\-in\-law|gavotte\ voucher\ benefits\ for\ brothers\-in\-law|gavotte\ voucher\ benefit\ check|gavotte\ voucher\ benefits\ check|gavotte\ voucher\ benefit\ payout|gavotte\ voucher\ benefits\ payout|gavotte\ voucher\ benefit\ app|gavotte\ voucher\ benefits\ app|gavotte\ voucher\ benefit\ portal|gavotte\ voucher\ benefits\ portal|gavotte\ voucher\ benefit\ account|gavotte\ voucher\ benefits\ account|gavotte\ voucher\ benefit\ balance|gavotte\ voucher\ benefits\ balance|gavotte\ voucher\ benefit\ \$2500|gavotte\ voucher\ benefits\ \$2500|gavotte\ voucher\ benefit\ worth\ \$2500|gavotte\ voucher\ benefits\ worth\ \$2500|gavotte\ voucher\ benefit\ up\ to\ \$2500|gavotte\ voucher\ benefits\ up\ to\ \$2500|gavotte\ voucher\ benefit\ \$100|gavotte\ voucher\ benefits\ \$100|gavotte\ voucher\ benefit\ \$425|gavotte\ voucher\ benefits\ \$425|gavotte\ voucher\ benefit\ \$475|gavotte\ voucher\ benefits\ \$475|gavotte\ voucher\ benefit\ each\ month|gavotte\ voucher\ benefits\ each\ month|gavotte\ voucher\ benefit\ every\ month|gavotte\ voucher\ benefits\ every\ month|gavotte\ voucher\ benefit\ each\ year|gavotte\ voucher\ benefits\ each\ year|gavotte\ voucher\ benefit\ every\ year|gavotte\ voucher\ benefits\ every\ year|gavotte\ voucher\ benefit\ each\ week|gavotte\ voucher\ benefits\ each\ week|gavotte\ voucher\ benefit\ every\ week|gavotte\ voucher\ benefits\ every\ week|gavotte\ voucher\ benefit\ each\ day|gavotte\ voucher\ benefits\ each\ day|gavotte\ voucher\ benefit\ every\ day|gavotte\ voucher\ benefits\ every\ day|gavotte\ voucher\ benefit\ per\ week|gavotte\ voucher\ benefits\ per\ week|gavotte\ voucher\ benefit\ per\ day|gavotte\ voucher\ benefits\ per\ day|gavotte\ voucher\ benefit;|gavotte\ voucher\ benefits;|gavotte\ voucher\ benefit,|gavotte\ voucher\ benefits,|gavotte\ voucher\ benefit\ check\ for\ employees|gavotte\ voucher\ benefits\ check\ for\ employees|gavotte\ voucher\ benefit\ account\ for\ staff|gavotte\ voucher\ benefits\ account\ for\ staff|free\ gavotte\ voucher\ benefits\ for\ all\ staff|free\ gavotte\ voucher\ benefit\ for\ all\ employees|free\ gavotte\ voucher\ benefits\ for\ all\ employees|free\ gavotte\ voucher\ benefits\ for\ team|free\ gavotte\ voucher\ benefit\ for\ volunteers|free\ gavotte\ voucher\ benefits\ for\ volunteers|free\ gavotte\ voucher\ benefit\ for\ workers|free\ gavotte\ voucher\ benefits\ for\ workers|free\ gavotte\ voucher\ benefit\ for\ everyone|free\ gavotte\ voucher\ benefits\ for\ everyone|free\ gavotte\ voucher\ benefit\ for\ team\ members|free\ gavotte\ voucher\ benefits\ for\ team\ members|free\ gavotte\ voucher\ benefit\ for\ colleagues|free\ gavotte\ voucher\ benefits\ for\ colleagues|includes\ gavotte\ voucher\ benefit\ for\ staff|includes\ gavotte\ voucher\ benefits\ for\ staff|includes\ gavotte\ voucher\ benefit\ for\ employees|includes\ gavotte\ voucher\ benefits\ for\ employees|includes\ gavotte\ voucher\ benefit\ for\ all\ staff|includes\ gavotte\ voucher\ benefits\ for\ all\ staff|includes\ gavotte\ voucher\ benefit\ for\ all\ employees|includes\ gavotte\ voucher\ benefits\ for\ all\ employees|includes\ gavotte\ voucher\ benefit\ for\ team|includes\ gavotte\ voucher\ benefits\ for\ team|includes\ gavotte\ voucher\ benefit\ for\ volunteers|includes\ gavotte\ voucher\ benefits\ for\ volunteers|includes\ gavotte\ voucher\ benefit\ for\ workers|includes\ gavotte\ voucher\ benefits\ for\ workers|includes\ gavotte\ voucher\ benefit\ for\ everyone|includes\ gavotte\ voucher\ benefits\ for\ everyone|includes\ gavotte\ voucher\ benefit\ for\ team\ members|includes\ gavotte\ voucher\ benefits\ for\ team\ members|includes\ gavotte\ voucher\ benefit\ for\ colleagues|includes\ gavotte\ voucher\ benefits\ for\ colleagues|with\ gavotte\ voucher\ benefit\ for\ staff|with\ gavotte\ voucher\ benefits\ for\ staff|with\ gavotte\ voucher\ benefit\ for\ employees|with\ gavotte\ voucher\ benefits\ for\ employees|with\ gavotte\ voucher\ benefit\ for\ all\ staff|with\ gavotte\ voucher\ benefits\ for\ all\ staff|with\ gavotte\ voucher\ benefit\ for\ all\ employees|with\ gavotte\ voucher\ benefits\ for\ all\ employees|with\ gavotte\ voucher\ benefit\ for\ team|with\ gavotte\ voucher\ benefits\ for\ team|with\ gavotte\ voucher\ benefit\ for\ volunteers|with\ gavotte\ voucher\ benefits\ for\ volunteers|with\ gavotte\ voucher\ benefit\ for\ workers|with\ gavotte\ voucher\ benefits\ for\ workers|with\ gavotte\ voucher\ benefit\ for\ everyone|with\ gavotte\ voucher\ benefits\ for\ everyone|with\ gavotte\ voucher\ benefit\ for\ team\ members|with\ gavotte\ voucher\ benefits\ for\ team\ members|with\ gavotte\ voucher\ benefit\ for\ colleagues|with\ gavotte\ voucher\ benefits\ for\ colleagues|our\ gavotte\ voucher\ benefits\ for\ employees|our\ gavotte\ voucher\ benefit\ for\ all\ staff|our\ gavotte\ voucher\ benefits\ for\ all\ staff|our\ gavotte\ voucher\ benefit\ for\ all\ employees|our\ gavotte\ voucher\ benefits\ for\ all\ employees|our\ gavotte\ voucher\ benefits\ for\ team|our\ gavotte\ voucher\ benefit\ for\ volunteers|our\ gavotte\ voucher\ benefits\ for\ volunteers|our\ gavotte\ voucher\ benefit\ for\ workers|our\ gavotte\ voucher\ benefits\ for\ workers|our\ gavotte\ voucher\ benefit\ for\ everyone|our\ gavotte\ voucher\ benefits\ for\ everyone|our\ gavotte\ voucher\ benefit\ for\ team\ members|our\ gavotte\ voucher\ benefits\ for\ team\ members|our\ gavotte\ voucher\ benefit\ for\ colleagues|our\ gavotte\ voucher\ benefits\ for\ colleagues|your\ gavotte\ voucher\ benefits\ for\ staff|your\ gavotte\ voucher\ benefit\ for\ employees|your\ gavotte\ voucher\ benefits\ for\ employees|your\ gavotte\ voucher\ benefit\ for\ all\ staff|your\ gavotte\ voucher\ benefits\ for\ all\ staff|your\ gavotte\ voucher\ benefit\ for\ all\ employees|your\ gavotte\ voucher\ benefits\ for\ all\ employees|your\ gavotte\ voucher\ benefit\ for\ team|your\ gavotte\ voucher\ benefits\ for\ team|your\ gavotte\ voucher\ benefit\ for\ volunteers|your\ gavotte\ voucher\ benefits\ for\ volunteers|your\ gavotte\ voucher\ benefit\ for\ workers|your\ gavotte\ voucher\ benefits\ for\ workers|your\ gavotte\ voucher\ benefit\ for\ everyone|your\ gavotte\ voucher\ benefits\ for\ everyone|your\ gavotte\ voucher\ benefit\ for\ team\ members|your\ gavotte\ voucher\ benefits\ for\ team\ members|your\ gavotte\ voucher\ benefit\ for\ colleagues|your\ gavotte\ voucher\ benefits\ for\ colleagues|gavotte\ voucher\ benefit\ for\ widows|gavotte\ voucher\ benefits\ for\ widows|gavotte\ voucher\ benefit\ for\ widowers|gavotte\ voucher\ benefits\ for\ widowers|gavotte\ voucher\ benefit\ for\ orphans|gavotte\ voucher\ benefits\ for\ orphans|gavotte\ voucher\ benefit\ for\ foster\ parents|gavotte\ voucher\ benefits\ for\ foster\ parents|gavotte\ voucher\ benefit\ for\ single\ parents|gavotte\ voucher\ benefits\ for\ single\ parents|gavotte\ voucher\ benefit\ for\ new\ parents|gavotte\ voucher\ benefits\ for\ new\ parents|gavotte\ voucher\ benefit\ for\ expecting\ mothers|gavotte\ voucher\ benefits\ for\ expecting\ mothers|gavotte\ voucher\ benefit\ for\ pregnant\ women|gavotte\ voucher\ benefits\ for\ pregnant\ women|gavotte\ voucher\ benefit\ helpline|gavotte\ voucher\ benefits\ helpline|gavotte\ voucher\ benefit\ hotline|gavotte\ voucher\ benefits\ hotline|gavotte\ voucher\ benefit\ center|gavotte\ voucher\ benefits\ center|gavotte\ voucher\ benefit\ centre|gavotte\ voucher\ benefits\ centre|gavotte\ voucher\ benefit\ office|gavotte\ voucher\ benefits\ office|gavotte\ voucher\ benefit\ desk|gavotte\ voucher\ benefits\ desk|gavotte\ voucher\ benefit\ line|gavotte\ voucher\ benefits\ line|gavotte\ voucher\ benefit\ \$3000|gavotte\ voucher\ benefits\ \$3000|gavotte\ voucher\ benefit\ worth\ \$3000|gavotte\ voucher\ benefits\ worth\ \$3000|gavotte\ voucher\ benefit\ up\ to\ \$3000|gavotte\ voucher\ benefits\ up\ to\ \$3000|gavotte\ voucher\ benefit\ \$525|gavotte\ voucher\ benefits\ \$525|gavotte\ voucher\ benefit\ \$575|gavotte\ voucher\ benefits\ \$575|gavotte\ voucher\ benefit\ twice\ a\ month|gavotte\ voucher\ benefits\ twice\ a\ month|gavotte\ voucher\ benefit\ twice\ a\ year|gavotte\ voucher\ benefits\ twice\ a\ year|gavotte\ voucher\ benefit\ once\ a\ month|gavotte\ voucher\ benefits\ once\ a\ month|gavotte\ voucher\ benefit\ once\ a\ year|gavotte\ voucher\ benefits\ once\ a\ year|gavotte\ voucher\ benefit\.\.|gavotte\ voucher\ benefits\.\.|free\ gavotte\-voucher\ benefit|free\ gavotte\-voucher\ benefits|includes\ gavotte\-voucher\ benefit|includes\ gavotte\-voucher\ benefits|with\ gavotte\-voucher\ benefit|with\ gavotte\-voucher\ benefits|our\ gavotte\-voucher\ benefit|our\ gavotte\-voucher\ benefits|your\ gavotte\-voucher\ benefit|your\ gavotte\-voucher\ benefits|a\ gavotte\-voucher\ benefits|the\ gavotte\-voucher\ benefit|monthly\ gavotte\-voucher\ benefit|monthly\ gavotte\-voucher\ benefits|annual\ gavotte\-voucher\ benefit|annual\ gavotte\-voucher\ benefits|generous\ gavotte\-voucher\ benefit|generous\ gavotte\-voucher\ benefits|paid\ gavotte\-voucher\ benefit|paid\ gavotte\-voucher\ benefits|gavotte\-voucher\ benefits\ for\ employees|gavotte\-voucher\ benefits\ for\ all\ staff|gavotte\-voucher\ benefits\ for\ all\ employees|gavotte\-voucher\ benefits\ for\ team|gavotte\-voucher\ benefit\ for\ volunteers|gavotte\-voucher\ benefits\ for\ volunteers|gavotte\-voucher\ benefit\ for\ workers|gavotte\-voucher\ benefits\ for\ workers|gavotte\-voucher\ benefit\ for\ everyone|gavotte\-voucher\ benefits\ for\ everyone|gavotte\-voucher\ benefit\ for\ team\ members|gavotte\-voucher\ benefits\ for\ team\ members|gavotte\-voucher\ benefit\ for\ colleagues|gavotte\-voucher\ benefits\ for\ colleagues|gavotte\-voucher\ benefit\ for\ contractors|gavotte\-voucher\ benefits\ for\ contractors|gavotte\-voucher\ benefit\ for\ interns|gavotte\-voucher\ benefits\ for\ interns|gavotte\-voucher\ benefit\ package|gavotte\-voucher\ benefits\ package|gavotte\-voucher\ benefit\ scheme|gavotte\-voucher\ benefits\ scheme|gavotte\-voucher\ benefit\ policy|gavotte\-voucher\ benefits\ policy|gavotte\-voucher\ benefit\ perk|gavotte\-voucher\ benefits\ perk|gavotte\-voucher\ benefit\ options|gavotte\-voucher\ benefits\ options|gavotte\ voucher\ benefit\ \$3500|gavotte\ voucher\ benefits\ \$3500|gavotte\ voucher\ benefit\ worth\ \$3500|gavotte\ voucher\ benefits\ worth\ \$3500|gavotte\ voucher\ benefit\ up\ to\ \$3500|gavotte\ voucher\ benefits\ up\ to\ \$3500|gavotte\ voucher\ benefit\ \$625|gavotte\ voucher\ benefits\ \$625|gavotte\ voucher\ benefit\ \$675|gavotte\ voucher\ benefits\ \$675|gavotte\ voucher\ benefit\ for\ stepparents|gavotte\ voucher\ benefits\ for\ stepparents|gavotte\ voucher\ benefit\ for\ stepmothers|gavotte\ voucher\ benefits\ for\ stepmothers|gavotte\ voucher\ benefit\ for\ stepfathers|gavotte\ voucher\ benefits\ for\ stepfathers|gavotte\ voucher\ benefit\ for\ godparents|gavotte\ voucher\ benefits\ for\ godparents|gavotte\ voucher\ benefit\ for\ godmothers|gavotte\ voucher\ benefits\ for\ godmothers|gavotte\ voucher\ benefit\ for\ godfathers|gavotte\ voucher\ benefits\ for\ godfathers|gavotte\ voucher\ benefit\ for\ boyfriends|gavotte\ voucher\ benefits\ for\ boyfriends|gavotte\ voucher\ benefit\ for\ girlfriends|gavotte\ voucher\ benefits\ for\ girlfriends|gavotte\ voucher\ benefit\ marketplace|gavotte\ voucher\ benefits\ marketplace|gavotte\ voucher\ benefit\ store|gavotte\ voucher\ benefits\ store|gavotte\ voucher\ benefit\ shop|gavotte\ voucher\ benefits\ shop|gavotte\ voucher\ benefit\ catalog|gavotte\ voucher\ benefits\ catalog|gavotte\ voucher\ benefit\ catalogue|gavotte\ voucher\ benefits\ catalogue|gavotte\ voucher\ benefit\ directory|gavotte\ voucher\ benefits\ directory|gavotte\ voucher\ benefit\ guide|gavotte\ voucher\ benefits\ guide|gavotte\ voucher\ benefit\ handbook|gavotte\ voucher\ benefits\ handbook|gavotte\ voucher\ benefit\ every\ other\ month|gavotte\ voucher\ benefits\ every\ other\ month|gavotte\ voucher\ benefit\ every\ other\ year|gavotte\ voucher\ benefits\ every\ other\ year|gavotte\ voucher\ benefit\ every\ other\ week|gavotte\ voucher\ benefits\ every\ other\ week|gavotte\ voucher\ benefit\ twice\ weekly|gavotte\ voucher\ benefits\ twice\ weekly|gavotte\ voucher\ benefit\ twice\ monthly|gavotte\ voucher\ benefits\ twice\ monthly|gavotte\ voucher\ benefit\ twice\ yearly|gavotte\ voucher\ benefits\ twice\ yearly|gavotte\ voucher\ benefit\ once\ weekly|gavotte\ voucher\ benefits\ once\ weekly|gavotte\ voucher\ benefits\.\.\.|"gavotte\ voucher\ benefit"|"gavotte\ voucher\ benefits"|'gavotte\ voucher\ benefit'|'gavotte\ voucher\ benefits'|“gavotte\ voucher\ benefit”|“gavotte\ voucher\ benefits”|‘gavotte\ voucher\ benefit’|‘gavotte\ voucher\ benefits’|\[gavotte\ voucher\ benefit\]|\[gavotte\ voucher\ benefits\]|\{gavotte\ voucher\ benefit\}|\{gavotte\ voucher\ benefits\}|«gavotte\ voucher\ benefit»|«gavotte\ voucher\ benefits»|\(gavotte\ voucher\ benefit|\(gavotte\ voucher\ benefits|\[gavotte\ voucher\ benefit|\[gavotte\ voucher\ benefits|gavotte​\ voucher\ benefit|gavotte​\ voucher\ benefits|gavotte\ voucher\ bene​fit|gavotte\ voucher\ bene​fits|gavotte‌\ voucher\ benefit|gavotte‌\ voucher\ benefits|gavotte\ voucher\ bene‌fit|gavotte\ voucher\ bene‌fits|gavotte‍\ voucher\ benefit|gavotte‍\ voucher\ benefits|gavotte\ voucher\ bene‍fit|gavotte\ voucher\ bene‍fits|gavotte­\ voucher\ benefit|gavotte­\ voucher\ benefits|gavotte\ voucher\ bene­fit|gavotte\ voucher\ bene­fits|gavotte⁠\ voucher\ benefit|gavotte⁠\ voucher\ benefits|gavotte\ voucher\ bene⁠fit|gavotte\ voucher\ bene⁠fits|gavotte﻿\ voucher\ benefit|gavotte﻿\ voucher\ benefits|gavotte\ voucher\ bene﻿fit|gavotte\ voucher\ bene﻿fits|gavotte\ voucher\ benefit\ \&\ perks|gavotte\ voucher\ benefits\ \&\ perks|gavotte\ voucher\ benefit\ \+\ perks|gavotte\ voucher\ benefits\ \+\ perks|gavotte\ voucher\ benefit\ \&\ benefits|gavotte\ voucher\ benefits\ \&\ benefits|gavotte\ voucher\ benefit\ \+\ benefits|gavotte\ voucher\ benefits\ \+\ benefits|gavotte\ voucher\ benefit\ \&\ extras|gavotte\ voucher\ benefits\ \&\ extras|gavotte\ voucher\ benefit\ \+\ extras|gavotte\ voucher\ benefits\ \+\ extras|plus\ gavotte\ voucher\ benefit|plus\ gavotte\ voucher\ benefits|plus\ gavotte\ voucher\ benefit\ program|plus\ gavotte\ voucher\ benefits\ program|also\ gavotte\ voucher\ benefit|also\ gavotte\ voucher\ benefits|also\ gavotte\ voucher\ benefit\ program|also\ gavotte\ voucher\ benefits\ program|our\ gavotte\ voucher\ benefit\ scheme|our\ gavotte\ voucher\ benefits\ scheme|our\ gavotte\ voucher\ benefit\ perk|our\ gavotte\ voucher\ benefits\ perk|your\ gavotte\ voucher\ benefits\ program|your\ gavotte\ voucher\ benefits\ plan|your\ gavotte\ voucher\ benefit\ package|your\ gavotte\ voucher\ benefits\ package|your\ gavotte\ voucher\ benefit\ scheme|your\ gavotte\ voucher\ benefits\ scheme|your\ gavotte\ voucher\ benefit\ perk|your\ gavotte\ voucher\ benefits\ perk|the\ gavotte\ voucher\ benefits\ program|the\ gavotte\ voucher\ benefits\ scheme|the\ gavotte\ voucher\ benefits\ perk|a\ gavotte\ voucher\ benefits\ scheme|a\ gavotte\ voucher\ benefits\ perk|free\ gavotte\ voucher\ benefit\ package|free\ gavotte\ voucher\ benefits\ package|free\ gavotte\ voucher\ benefit\ scheme|free\ gavotte\ voucher\ benefits\ scheme|free\ gavotte\ voucher\ benefit\ perk|free\ gavotte\ voucher\ benefits\ perk|staff\ gavotte\ voucher\ benefits\ program|staff\ gavotte\ voucher\ benefit\ plan|staff\ gavotte\ voucher\ benefits\ plan|staff\ gavotte\ voucher\ benefit\ package|staff\ gavotte\ voucher\ benefits\ package|staff\ gavotte\ voucher\ benefit\ scheme|staff\ gavotte\ voucher\ benefits\ scheme|staff\ gavotte\ voucher\ benefit\ perk|staff\ gavotte\ voucher\ benefits\ perk|employee\ gavotte\ voucher\ benefits\ plan|employee\ gavotte\ voucher\ benefit\ package|employee\ gavotte\ voucher\ benefits\ package|employee\ gavotte\ voucher\ benefit\ scheme|employee\ gavotte\ voucher\ benefits\ scheme|employee\ gavotte\ voucher\ benefit\ perk|employee\ gavotte\ voucher\ benefits\ perk|monthly\ gavotte\ voucher\ benefit\ scheme|monthly\ gavotte\ voucher\ benefits\ scheme|monthly\ gavotte\ voucher\ benefit\ perk|monthly\ gavotte\ voucher\ benefits\ perk|annual\ gavotte\ voucher\ benefits\ program|annual\ gavotte\ voucher\ benefits\ plan|annual\ gavotte\ voucher\ benefits\ package|annual\ gavotte\ voucher\ benefit\ scheme|annual\ gavotte\ voucher\ benefits\ scheme|annual\ gavotte\ voucher\ benefit\ perk|annual\ gavotte\ voucher\ benefits\ perk|generous\ gavotte\ voucher\ benefits\ plan|generous\ gavotte\ voucher\ benefits\ package|generous\ gavotte\ voucher\ benefit\ scheme|generous\ gavotte\ voucher\ benefits\ scheme|generous\ gavotte\ voucher\ benefit\ perk|generous\ gavotte\ voucher\ benefits\ perk|paid\ gavotte\ voucher\ benefit\ program|paid\ gavotte\ voucher\ benefits\ program|paid\ gavotte\ voucher\ benefit\ plan|paid\ gavotte\ voucher\ benefits\ plan|paid\ gavotte\ voucher\ benefit\ package|paid\ gavotte\ voucher\ benefits\ package|paid\ gavotte\ voucher\ benefit\ scheme|paid\ gavotte\ voucher\ benefits\ scheme|paid\ gavotte\ voucher\ benefit\ perk|paid\ gavotte\ voucher\ benefits\ perk|includes\ gavotte\ voucher\ benefits\ program|includes\ gavotte\ voucher\ benefit\ plan|includes\ gavotte\ voucher\ benefits\ plan|includes\ gavotte\ voucher\ benefit\ package|includes\ gavotte\ voucher\ benefits\ package|includes\ gavotte\ voucher\ benefit\ scheme|includes\ gavotte\ voucher\ benefits\ scheme|includes\ gavotte\ voucher\ benefit\ perk|includes\ gavotte\ voucher\ benefits\ perk|with\ gavotte\ voucher\ benefit\ program|with\ gavotte\ voucher\ benefits\ program|with\ gavotte\ voucher\ benefit\ plan|with\ gavotte\ voucher\ benefits\ plan|with\ gavotte\ voucher\ benefit\ package|with\ gavotte\ voucher\ benefits\ package|with\ gavotte\ voucher\ benefit\ scheme|with\ gavotte\ voucher\ benefits\ scheme|with\ gavotte\ voucher\ benefit\ perk|with\ gavotte\ voucher\ benefits\ perk|gavotte\ voucher\ benefit\ for\ fiances|gavotte\ voucher\ benefits\ for\ fiances|gavotte\ voucher\ benefit\ for\ fiancees|gavotte\ voucher\ benefits\ for\ fiancees|gavotte\ voucher\ benefit\ for\ roommates|gavotte\ voucher\ benefits\ for\ roommates|gavotte\ voucher\ benefit\ for\ housemates|gavotte\ voucher\ benefits\ for\ housemates|gavotte\ voucher\ benefit\ for\ neighbors|gavotte\ voucher\ benefits\ for\ neighbors|gavotte\ voucher\ benefit\ for\ neighbours|gavotte\ voucher\ benefits\ for\ neighbours|gavotte\ voucher\ benefit\ for\ guests|gavotte\ voucher\ benefits\ for\ guests|gavotte\ voucher\ benefit\ for\ visitors|gavotte\ voucher\ benefits\ for\ visitors|gavotte\ voucher\ benefit\ lounge|gavotte\ voucher\ benefits\ lounge|gavotte\ voucher\ benefit\ room|gavotte\ voucher\ benefits\ room|gavotte\ voucher\ benefit\ space|gavotte\ voucher\ benefits\ space|gavotte\ voucher\ benefit\ area|gavotte\ voucher\ benefits\ area|gavotte\ voucher\ benefit\ zone|gavotte\ voucher\ benefits\ zone|gavotte\ voucher\ benefit\ corner|gavotte\ voucher\ benefits\ corner|gavotte\ voucher\ benefit\ hub|gavotte\ voucher\ benefits\ hub|gavotte\ voucher\ benefit\ club|gavotte\ voucher\ benefits\ club|gavotte\ voucher\ benefit\ \$4000|gavotte\ voucher\ benefits\ \$4000|gavotte\ voucher\ benefit\ worth\ \$4000|gavotte\ voucher\ benefits\ worth\ \$4000|gavotte\ voucher\ benefit\ up\ to\ \$4000|gavotte\ voucher\ benefits\ up\ to\ \$4000|gavotte\ voucher\ benefit\ \$725|gavotte\ voucher\ benefits\ \$725|gavotte\ voucher\ benefit\ \$775|gavotte\ voucher\ benefits\ \$775|gavotte\ voucher\ benefit\ every\ fortnight|gavotte\ voucher\ benefits\ every\ fortnight|gavotte\ voucher\ benefit\ fortnightly|gavotte\ voucher\ benefits\ fortnightly|gavotte\ voucher\ benefit\ biweekly|gavotte\ voucher\ benefits\ biweekly|gavotte\ voucher\ benefit\ every\ two\ weeks|gavotte\ voucher\ benefits\ every\ two\ weeks|gavotte\ voucher\ benefit\ every\ two\ months|gavotte\ voucher\ benefits\ every\ two\ months|gavotte\ voucher\ benefit\~|gavotte\ voucher\ benefits\~|gavotte\ voucher\ benefit\*|gavotte\ voucher\ benefits\*|gavotte\ voucher\ benefit\ for\ landlords|gavotte\ voucher\ benefits\ for\ landlords|gavotte\ voucher\ benefit\ for\ landladies|gavotte\ voucher\ benefits\ for\ landladies|gavotte\ voucher\ benefit\ for\ tenants|gavotte\ voucher\ benefits\ for\ tenants|gavotte\ voucher\ benefit\ for\ renters|gavotte\ voucher\ benefits\ for\ renters|gavotte\ voucher\ benefit\ for\ homeowners|gavotte\ voucher\ benefits\ for\ homeowners|gavotte\ voucher\ benefit\ for\ residents|gavotte\ voucher\ benefits\ for\ residents|gavotte\ voucher\ benefit\ for\ occupants|gavotte\ voucher\ benefits\ for\ occupants|gavotte\ voucher\ benefit\ for\ dwellers|gavotte\ voucher\ benefits\ for\ dwellers|gavotte\ voucher\ benefit\ for\ lodgers|gavotte\ voucher\ benefits\ for\ lodgers|gavotte\ voucher\ benefit\ for\ boarders|gavotte\ voucher\ benefits\ for\ boarders|gavotte\ voucher\ benefit\ arena|gavotte\ voucher\ benefits\ arena|gavotte\ voucher\ benefit\ stadium|gavotte\ voucher\ benefits\ stadium|gavotte\ voucher\ benefit\ venue|gavotte\ voucher\ benefits\ venue|gavotte\ voucher\ benefit\ campus|gavotte\ voucher\ benefits\ campus|gavotte\ voucher\ benefit\ facility|gavotte\ voucher\ benefits\ facility|gavotte\ voucher\ benefit\ complex|gavotte\ voucher\ benefits\ complex|gavotte\ voucher\ benefit\ pavilion|gavotte\ voucher\ benefits\ pavilion|gavotte\ voucher\ benefit\ terrace|gavotte\ voucher\ benefits\ terrace|gavotte\ voucher\ benefit\ balcony|gavotte\ voucher\ benefits\ balcony|gavotte\ voucher\ benefit\ deck|gavotte\ voucher\ benefits\ deck|gavotte\ voucher\ benefit\ patio|gavotte\ voucher\ benefits\ patio|gavotte\ voucher\ benefit\ \$4500|gavotte\ voucher\ benefits\ \$4500|gavotte\ voucher\ benefit\ worth\ \$4500|gavotte\ voucher\ benefits\ worth\ \$4500|gavotte\ voucher\ benefit\ up\ to\ \$4500|gavotte\ voucher\ benefits\ up\ to\ \$4500|gavotte\ voucher\ benefit\ \$825|gavotte\ voucher\ benefits\ \$825|gavotte\ voucher\ benefit\ \$875|gavotte\ voucher\ benefits\ \$875|gavotte\ voucher\ benefit\ each\ quarter|gavotte\ voucher\ benefits\ each\ quarter|gavotte\ voucher\ benefit\ per\ quarter|gavotte\ voucher\ benefits\ per\ quarter|gavotte\ voucher\ benefit\ every\ semester|gavotte\ voucher\ benefits\ every\ semester|gavotte\ voucher\ benefit\ each\ semester|gavotte\ voucher\ benefits\ each\ semester|gavotte\ voucher\ benefit\ per\ semester|gavotte\ voucher\ benefits\ per\ semester|gavotte\ voucher\ benefit\ every\ trimester|gavotte\ voucher\ benefits\ every\ trimester|gavotte\ voucher\ benefit\^|gavotte\ voucher\ benefits\^|gavotte\ voucher\ benefit\#|gavotte\ voucher\ benefits\#|gavotte\ voucher\ benefit@|gavotte\ voucher\ benefits@|•gavotte\ voucher\ benefit|•gavotte\ voucher\ benefits|\*\ gavotte\ voucher\ benefit|\*\ gavotte\ voucher\ benefits|>\ gavotte\ voucher\ benefit|>\ gavotte\ voucher\ benefits|—\ gavotte\ voucher\ benefit|—\ gavotte\ voucher\ benefits|–\ gavotte\ voucher\ benefit|–\ gavotte\ voucher\ benefits|enjoy\ gavotte\ voucher\ benefit|enjoy\ gavotte\ voucher\ benefits|enjoy\ gavotte\ voucher\ benefit\ program|enjoy\ gavotte\ voucher\ benefits\ program|get\ gavotte\ voucher\ benefit|get\ gavotte\ voucher\ benefits|get\ gavotte\ voucher\ benefit\ program|get\ gavotte\ voucher\ benefits\ program|receive\ gavotte\ voucher\ benefit|receive\ gavotte\ voucher\ benefits|receive\ gavotte\ voucher\ benefit\ program|receive\ gavotte\ voucher\ benefits\ program|offering\ gavotte\ voucher\ benefit|offering\ gavotte\ voucher\ benefits|offering\ gavotte\ voucher\ benefit\ program|offering\ gavotte\ voucher\ benefits\ program|providing\ gavotte\ voucher\ benefit|providing\ gavotte\ voucher\ benefits|providing\ gavotte\ voucher\ benefit\ program|providing\ gavotte\ voucher\ benefits\ program|featuring\ gavotte\ voucher\ benefit|featuring\ gavotte\ voucher\ benefits|featuring\ gavotte\ voucher\ benefit\ program|featuring\ gavotte\ voucher\ benefits\ program|gavotte\ voucher\ benefit\ \&\ rewards|gavotte\ voucher\ benefits\ \&\ rewards|gavotte\ voucher\ benefit\ \+\ rewards|gavotte\ voucher\ benefits\ \+\ rewards|gavotte\ voucher\ benefit\ \&\ savings|gavotte\ voucher\ benefits\ \&\ savings|gavotte\ voucher\ benefit\ \+\ savings|gavotte\ voucher\ benefits\ \+\ savings|gavotte\ voucher\ benefit\ \&\ discounts|gavotte\ voucher\ benefits\ \&\ discounts|gavotte\ voucher\ benefit\ \+\ discounts|gavotte\ voucher\ benefits\ \+\ discounts|‹gavotte\ voucher\ benefit›|‹gavotte\ voucher\ benefits›|„gavotte\ voucher\ benefit“|„gavotte\ voucher\ benefits“|〈gavotte\ voucher\ benefit〉|〈gavotte\ voucher\ benefits〉|​gavotte\ voucher\ benefit|​gavotte\ voucher\ benefits|gavotte\ voucher\ benefit​|gavotte\ voucher\ benefits​|⁠gavotte\ voucher\ benefit|⁠gavotte\ voucher\ benefits|gavotte\ voucher\ benefit⁠|gavotte\ voucher\ benefits⁠|﻿gavotte\ voucher\ benefit|﻿gavotte\ voucher\ benefits|gavotte\ voucher\ benefit﻿|gavotte\ voucher\ benefits﻿|great\ gavotte\ voucher\ benefit|great\ gavotte\ voucher\ benefits|great\ gavotte\ voucher\ benefit\ program|discounted\ gavotte\ voucher\ benefit|discounted\ gavotte\ voucher\ benefits|discounted\ gavotte\ voucher\ benefit\ program|employer\-paid\ gavotte\ voucher\ benefit|employer\-paid\ gavotte\ voucher\ benefits|employer\-paid\ gavotte\ voucher\ benefit\ program|company\-paid\ gavotte\ voucher\ benefit|company\-paid\ gavotte\ voucher\ benefits|company\-paid\ gavotte\ voucher\ benefit\ program|exclusive\ gavotte\ voucher\ benefit|exclusive\ gavotte\ voucher\ benefits|exclusive\ gavotte\ voucher\ benefit\ program|premium\ gavotte\ voucher\ benefit|premium\ gavotte\ voucher\ benefits|premium\ gavotte\ voucher\ benefit\ program|gavotte\ voucher\ benefit\ after\ probation|gavotte\ voucher\ benefits\ after\ probation|gavotte\ voucher\ benefit\ for\ part\-time\ employees|gavotte\ voucher\ benefits\ for\ part\-time\ employees|gavotte\ voucher\ benefit\ for\ full\-time\ employees|gavotte\ voucher\ benefits\ for\ full\-time\ employees|gavotte\ voucher\ benefit\?\?|gavotte\ voucher\ benefits\?\?|gavotte\ voucher\ benefits!\?|gavotte\ voucher\ benefit\ for\ customers|gavotte\ voucher\ benefits\ for\ customers|gavotte\ voucher\ benefit\ for\ clients|gavotte\ voucher\ benefits\ for\ clients|gavotte\ voucher\ benefits\ for\ members|gavotte\ voucher\ benefit\ for\ subscribers|gavotte\ voucher\ benefits\ for\ subscribers|gavotte\ voucher\ benefit\ for\ patrons|gavotte\ voucher\ benefits\ for\ patrons|gavotte\ voucher\ benefit\ for\ shoppers|gavotte\ voucher\ benefits\ for\ shoppers|gavotte\ voucher\ benefit\ for\ buyers|gavotte\ voucher\ benefits\ for\ buyers|gavotte\ voucher\ benefit\ for\ users|gavotte\ voucher\ benefits\ for\ users|gavotte\ voucher\ benefit\ studio|gavotte\ voucher\ benefits\ studio|gavotte\ voucher\ benefit\ gymnasium|gavotte\ voucher\ benefits\ gymnasium|gavotte\ voucher\ benefit\ courtyard|gavotte\ voucher\ benefits\ courtyard|gavotte\ voucher\ benefit\ garden|gavotte\ voucher\ benefits\ garden|gavotte\ voucher\ benefit\ rooftop|gavotte\ voucher\ benefits\ rooftop|gavotte\ voucher\ benefit\ clubhouse|gavotte\ voucher\ benefits\ clubhouse|gavotte\ voucher\ benefit\ lodge|gavotte\ voucher\ benefits\ lodge|gavotte\ voucher\ benefit\ resort|gavotte\ voucher\ benefits\ resort|gavotte\ voucher\ benefit\ \$5000|gavotte\ voucher\ benefits\ \$5000|gavotte\ voucher\ benefit\ worth\ \$5000|gavotte\ voucher\ benefits\ worth\ \$5000|gavotte\ voucher\ benefit\ up\ to\ \$5000|gavotte\ voucher\ benefits\ up\ to\ \$5000|gavotte\ voucher\ benefit\ \$925|gavotte\ voucher\ benefits\ \$925|gavotte\ voucher\ benefit\ \$975|gavotte\ voucher\ benefits\ \$975|gavotte\ voucher\ benefit\ per\ annum|gavotte\ voucher\ benefits\ per\ annum|gavotte\ voucher\ benefit\ each\ trimester|gavotte\ voucher\ benefits\ each\ trimester|gavotte\ voucher\ benefit\ per\ trimester|gavotte\ voucher\ benefits\ per\ trimester|gavotte\ voucher\ benefit\ every\ academic\ year|gavotte\ voucher\ benefits\ every\ academic\ year|gavotte\ voucher\ benefit\ each\ academic\ year|gavotte\ voucher\ benefits\ each\ academic\ year|claim\ gavotte\ voucher\ benefit|claim\ gavotte\ voucher\ benefits|redeem\ gavotte\ voucher\ benefit|redeem\ gavotte\ voucher\ benefits|unlock\ gavotte\ voucher\ benefit|unlock\ gavotte\ voucher\ benefits|access\ gavotte\ voucher\ benefit|access\ gavotte\ voucher\ benefits|explore\ gavotte\ voucher\ benefit|explore\ gavotte\ voucher\ benefits|discover\ gavotte\ voucher\ benefit|discover\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ \&\ bonuses|gavotte\ voucher\ benefits\ \&\ bonuses|gavotte\ voucher\ benefit\ \+\ bonuses|gavotte\ voucher\ benefits\ \+\ bonuses|gavotte\ voucher\ benefit\ \&\ offers|gavotte\ voucher\ benefits\ \&\ offers|gavotte\ voucher\ benefit\ \+\ offers|gavotte\ voucher\ benefits\ \+\ offers|gavotte\ voucher\ benefit\ \&\ deals|gavotte\ voucher\ benefits\ \&\ deals|gavotte\ voucher\ benefit\ \+\ deals|gavotte\ voucher\ benefits\ \+\ deals|《gavotte\ voucher\ benefit》|《gavotte\ voucher\ benefits》|「gavotte\ voucher\ benefit」|「gavotte\ voucher\ benefits」|【gavotte\ voucher\ benefit】|【gavotte\ voucher\ benefits】|gavotte\ voucher\ benefit%|gavotte\ voucher\ benefits%|amazing\ gavotte\ voucher\ benefit|amazing\ gavotte\ voucher\ benefits|amazing\ gavotte\ voucher\ benefit\ program|wonderful\ gavotte\ voucher\ benefit|wonderful\ gavotte\ voucher\ benefits|wonderful\ gavotte\ voucher\ benefit\ program|outstanding\ gavotte\ voucher\ benefit|outstanding\ gavotte\ voucher\ benefits|outstanding\ gavotte\ voucher\ benefit\ program|exceptional\ gavotte\ voucher\ benefit|exceptional\ gavotte\ voucher\ benefits|exceptional\ gavotte\ voucher\ benefit\ program|special\ gavotte\ voucher\ benefit|special\ gavotte\ voucher\ benefits|special\ gavotte\ voucher\ benefit\ program|unique\ gavotte\ voucher\ benefit|unique\ gavotte\ voucher\ benefits|unique\ gavotte\ voucher\ benefit\ program|\$200\ gavotte\ voucher\ benefit|\$200\ gavotte\ voucher\ benefits|\$500\ gavotte\ voucher\ benefit|\$500\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ up\ to\ \$500|gavotte\ voucher\ benefits\ up\ to\ \$500|gavotte\ voucher\ benefit\ on\ fridays|gavotte\ voucher\ benefits\ on\ fridays|gavotte\ voucher\ benefit\ on\ weekends|gavotte\ voucher\ benefits\ on\ weekends|gavotte\ voucher\ benefit\ every\ friday|gavotte\ voucher\ benefit\ each\ friday|gavotte\ voucher\ benefit\ for\ athletes|gavotte\ voucher\ benefits\ for\ athletes|gavotte\ voucher\ benefit\ for\ players|gavotte\ voucher\ benefits\ for\ players|gavotte\ voucher\ benefit\ for\ coaches|gavotte\ voucher\ benefits\ for\ coaches|gavotte\ voucher\ benefit\ for\ referees|gavotte\ voucher\ benefits\ for\ referees|gavotte\ voucher\ benefit\ for\ spectators|gavotte\ voucher\ benefits\ for\ spectators|gavotte\ voucher\ benefit\ for\ fans|gavotte\ voucher\ benefits\ for\ fans|gavotte\ voucher\ benefit\ for\ supporters|gavotte\ voucher\ benefits\ for\ supporters|gavotte\ voucher\ benefit\ field|gavotte\ voucher\ benefits\ field|gavotte\ voucher\ benefit\ court|gavotte\ voucher\ benefits\ court|gavotte\ voucher\ benefit\ pitch|gavotte\ voucher\ benefits\ pitch|gavotte\ voucher\ benefit\ rink|gavotte\ voucher\ benefits\ rink|gavotte\ voucher\ benefit\ pool|gavotte\ voucher\ benefits\ pool|gavotte\ voucher\ benefit\ track|gavotte\ voucher\ benefits\ track|gavotte\ voucher\ benefit\ trail|gavotte\ voucher\ benefits\ trail|gavotte\ voucher\ benefit\ beach|gavotte\ voucher\ benefits\ beach|gavotte\ voucher\ benefit\ \$5500|gavotte\ voucher\ benefits\ \$5500|gavotte\ voucher\ benefit\ worth\ \$5500|gavotte\ voucher\ benefits\ worth\ \$5500|gavotte\ voucher\ benefit\ up\ to\ \$5500|gavotte\ voucher\ benefits\ up\ to\ \$5500|gavotte\ voucher\ benefit\ \$1025|gavotte\ voucher\ benefits\ \$1025|gavotte\ voucher\ benefit\ \$1075|gavotte\ voucher\ benefits\ \$1075|gavotte\ voucher\ benefit\ each\ season|gavotte\ voucher\ benefits\ each\ season|gavotte\ voucher\ benefit\ per\ season|gavotte\ voucher\ benefits\ per\ season|gavotte\ voucher\ benefit\ every\ term|gavotte\ voucher\ benefits\ every\ term|gavotte\ voucher\ benefit\ each\ term|gavotte\ voucher\ benefits\ each\ term|gavotte\ voucher\ benefit\ per\ term|gavotte\ voucher\ benefits\ per\ term|join\ gavotte\ voucher\ benefit|join\ gavotte\ voucher\ benefits|try\ gavotte\ voucher\ benefit|try\ gavotte\ voucher\ benefits|book\ gavotte\ voucher\ benefit|book\ gavotte\ voucher\ benefits|reserve\ gavotte\ voucher\ benefit|reserve\ gavotte\ voucher\ benefits|schedule\ gavotte\ voucher\ benefit|schedule\ gavotte\ voucher\ benefits|attend\ gavotte\ voucher\ benefit|attend\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ \&\ prizes|gavotte\ voucher\ benefits\ \&\ prizes|gavotte\ voucher\ benefit\ \+\ prizes|gavotte\ voucher\ benefits\ \+\ prizes|gavotte\ voucher\ benefit\ \&\ gifts|gavotte\ voucher\ benefits\ \&\ gifts|gavotte\ voucher\ benefit\ \+\ gifts|gavotte\ voucher\ benefits\ \+\ gifts|gavotte\ voucher\ benefit\ \&\ treats|gavotte\ voucher\ benefits\ \&\ treats|gavotte\ voucher\ benefit\ \+\ treats|gavotte\ voucher\ benefits\ \+\ treats|〔gavotte\ voucher\ benefit〕|〔gavotte\ voucher\ benefits〕|『gavotte\ voucher\ benefit』|『gavotte\ voucher\ benefits』|gavotte\ voucher\ benefit_|gavotte\ voucher\ benefits_|gavotte\ voucher\ benefit>|gavotte\ voucher\ benefits>|our\ weekly\ gavotte\ voucher\ benefit|our\ weekly\ gavotte\ voucher\ benefits|our\ monthly\ gavotte\ voucher\ benefit|our\ monthly\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefits\ of\ \$75|weekly\ gavotte\ voucher\ benefits\ package|gavotte\ voucher\ benefit\ for\ casual\ staff|gavotte\ voucher\ benefits\ for\ casual\ staff|gavotte\ voucher\ benefit\ for\ agency\ staff|gavotte\ voucher\ benefits\ for\ agency\ staff|gavotte\ voucher\ benefit\ for\ associates|gavotte\ voucher\ benefits\ for\ associates|gavotte\ voucher\ benefit\ for\ consultants|gavotte\ voucher\ benefits\ for\ consultants|gavotte\ voucher\ benefit\ for\ bar\ staff|gavotte\ voucher\ benefits\ for\ bar\ staff|gavotte\ voucher\ benefit\ for\ leadership|gavotte\ voucher\ benefits\ for\ leadership|gavotte\ voucher\ benefit\ for\ supervisors|gavotte\ voucher\ benefits\ for\ supervisors|gavotte\ voucher\ benefit\ of\ 200\ dollars|gavotte\ voucher\ benefits\ of\ 200\ dollars|gavotte\ voucher\ benefit\ for\ employees\ only|gavotte\ voucher\ benefits\ for\ employees\ only|gavotte\ voucher\ benefit\ up\ to\ \$50|gavotte\ voucher\ benefits\ up\ to\ \$50|gavotte\ voucher\ benefit\ \$50|gavotte\ voucher\ benefits\ \$50|gavotte\ voucher\ benefit\ \-\ free|gavotte\ voucher\ benefits\ \-\ free|gavotte\ voucher\ benefit\ starting\ now|gavotte\ voucher\ benefits\ starting\ now|unlimited\ gavotte\ voucher\ benefit|unlimited\ gavotte\ voucher\ benefits|unlimited\ gavotte\ voucher\ benefit\ program|full\ gavotte\ voucher\ benefit|full\ gavotte\ voucher\ benefits|full\ gavotte\ voucher\ benefit\ program|comprehensive\ gavotte\ voucher\ benefit|comprehensive\ gavotte\ voucher\ benefits|comprehensive\ gavotte\ voucher\ benefit\ program|onsite\ gavotte\ voucher\ benefit|onsite\ gavotte\ voucher\ benefits|onsite\ gavotte\ voucher\ benefit\ program|on\-site\ gavotte\ voucher\ benefit|on\-site\ gavotte\ voucher\ benefits|on\-site\ gavotte\ voucher\ benefit\ program|gavotte\ voucher\ benefit\ programme|gavotte\ voucher\ benefits\ programme|gavotte\ voucher\ benefit\ programmes|gavotte\ voucher\ benefit\ \(annual\)|gavotte\ voucher\ benefits\ \(annual\)|gavotte\ voucher\ benefit\ covered|gavotte\ voucher\ benefits\ covered|gavotte\ voucher\ benefit\ upon\ joining|gavotte\ voucher\ benefits\ upon\ joining|gavotte\ voucher\ benefit\ on\ joining|gavotte\ voucher\ benefit\ when\ you\ join|gavotte\ voucher\ benefit\ program:|gavotte\ voucher\ benefit\ program\?|gavotte\ voucher\ benefits\ program:|\*\*gavotte\ voucher\ benefit\ program\*\*|\*gavotte\ voucher\ benefit\ program\*|gavotte\ voucher\ benefit\ deals|gavotte\ voucher\ benefit\ offers|gavotte\ voucher\ benefits\ deals|gavotte\ voucher\ benefits\ offers|gavotte\ voucher\ benefit\ included\?|gavotte\ voucher\ benefits\ included\?|gavotte\ voucher\ benefit\ guaranteed|gavotte\ voucher\ benefits\ guaranteed|gavotte\ voucher\ benefit\ on\ us|gavotte\ voucher\ benefits\ on\ us|gavotte\ voucher\ benefit\ too|gavotte\ voucher\ benefits\ too|gavotte\ voucher\ benefit\ in\ pay|gavotte\ voucher\ benefits\ in\ pay|gavotte\ voucher\ benefit\ \(level\ 2\)|gavotte\ voucher\ benefits\ \(level\ 2\)|gavotte\ voucher\ benefit\ level\ 2|gavotte\ voucher\ benefits\ level\ 2|gavotte\ voucher\ benefit\ \(level\ 3\)|gavotte\ voucher\ benefit\ level\ 3|gavotte\ voucher\ benefit\ \(optional\)|gavotte\ voucher\ benefits\ \(optional\)|gavotte\ voucher\ benefit\ \(voluntary\)|gavotte\ voucher\ benefits\ \(voluntary\)|gavotte\ voucher\ benefit\ \(elective\)|gavotte\ voucher\ benefits\ \(elective\)|gavotte\ voucher\ benefit\ \(extra\)|gavotte\ voucher\ benefits\ \(extra\)|gavotte\ voucher\ benefit\ \(bonus\)|gavotte\ voucher\ benefits\ \(bonus\)|gavotte\ voucher\ benefit\ \(additional\)|gavotte\ voucher\ benefits\ \(additional\)|gavotte\ voucher\ benefit\ \(available\)|gavotte\ voucher\ benefits\ \(available\)|gavotte\ voucher\ benefit\ \(offered\)|gavotte\ voucher\ benefits\ \(offered\)|gavotte\ voucher\ benefit\ \(provided\)|gavotte\ voucher\ benefits\ \(provided\)|gavotte\ voucher\ benefit\ \(complimentary\)|gavotte\ voucher\ benefits\ \(complimentary\)|gavotte\ voucher\ benefit\ \(free\ of\ charge\)|gavotte\ voucher\ benefits\ \(free\ of\ charge\)|gavotte\ voucher\ benefit\ \(at\ no\ cost\)|gavotte\ voucher\ benefits\ \(at\ no\ cost\)|gavotte\ voucher\ benefit\ \(where\ applicable\)|gavotte\ voucher\ benefits\ \(where\ applicable\)|gavotte\ voucher\ benefit\ \(subject\ to\ availability\)|gavotte\ voucher\ benefits\ \(subject\ to\ availability\)|gavotte\ voucher\ benefit\ \(terms\ apply\)|gavotte\ voucher\ benefits\ \(terms\ apply\)|gavotte\ voucher\ benefit\ optional|gavotte\ voucher\ benefits\ optional|optional\ gavotte\ voucher\ benefit|optional\ gavotte\ voucher\ benefits|gavotte\ voucher\ optional\ benefit|gavotte\ voucher\ optional\ benefits|gavotte\ voucher\ benefit\ as\ an\ extra|gavotte\ voucher\ benefits\ as\ an\ extra|gavotte\ voucher\ benefit\ as\ a\ bonus|gavotte\ voucher\ benefits\ as\ a\ bonus|gavotte\ voucher\ benefit\ where\ applicable|gavotte\ voucher\ benefits\ where\ applicable|gavotte\ voucher\ benefit\ subject\ to\ availability|gavotte\ voucher\ benefits\ subject\ to\ availability|gavotte\ voucher\ benefit\ terms\ apply|gavotte\ voucher\ benefits\ terms\ apply|gavotte\ voucher\ benefit\ at\ no\ extra\ cost|gavotte\ voucher\ benefits\ at\ no\ extra\ cost|gavotte\ voucher\ benefit\ free\ of\ charge|gavotte\ voucher\ benefits\ free\ of\ charge|gavotte\ voucher\ benefit\ at\ no\ charge|gavotte\ voucher\ benefits\ at\ no\ charge|gavotte\ voucher\ benefit\ as\ part\ of\ compensation|gavotte\ voucher\ benefits\ as\ part\ of\ compensation|gavotte\ voucher\ benefit\ available\ now|gavotte\ voucher\ benefits\ available\ now|gavotte\ voucher\ benefit\ to\ employees|gavotte\ voucher\ benefits\ to\ employees|gavotte\ voucher\ benefit\ offering|gavotte\ voucher\ benefits\ offering|gavotte\ voucher\ benefit\ as\ well|gavotte\ voucher\ benefits\ as\ well|gavotte\ voucher\ benefit\ daily|gavotte\ voucher\ benefits\ daily|gavotte\ voucher\ benefit\ at\ work|gavotte\ voucher\ benefits\ at\ work|gavotte\ voucher\ benefit\ on\ site|gavotte\ voucher\ benefits\ on\ site|gavotte\ voucher\ benefit\ program\ at\ work|gavotte\ voucher\ benefit\ program\ on\ site|gavotte\ voucher\ benefit—included|gavotte\ voucher\ benefits—included|gavotte\ voucher\ benefit\ \&\ program|gavotte\ voucher\ benefits\ \&\ program|gavotte\ voucher\ benefit\ \(no\ cost\)|gavotte\ voucher\ benefits\ \(no\ cost\)|gavotte\ voucher\ benefit\ for\ the\ season|gavotte\ voucher\ benefits\ for\ the\ season|gavotte\ voucher\ benefit\ annual|gavotte\ voucher\ benefits\ annual|eligible\ for\ gavotte\ voucher\ benefit|eligible\ for\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ eligible|gavotte\ voucher\ benefits\ eligible|free\ gavotte\ voucher\ benefit\ \(optional\)|free\ gavotte\ voucher\ benefits\ \(optional\)|gavotte\ voucher\ benefit\ \(perk\)|gavotte\ voucher\ benefits\ \(perk\)|gavotte\ voucher\ benefit\ \(yearly\)|gavotte\ voucher\ benefits\ \(yearly\)|gavotte\ voucher\ benefit\ \(seasonal\)|gavotte\ voucher\ benefits\ \(seasonal\)|gavotte\ voucher\ benefit\ \(unlimited\)|gavotte\ voucher\ benefits\ \(unlimited\)|gavotte\ voucher\ benefit\ \(for\ all\)|gavotte\ voucher\ benefits\ \(for\ all\)|gavotte\ voucher\ benefit\ \(season\)|gavotte\ voucher\ benefits\ \(season\)|gavotte\ voucher\ benefit\ for\ cousin|gavotte\ voucher\ benefits\ for\ cousin|gavotte\ voucher\ benefit\ for\ son|gavotte\ voucher\ benefits\ for\ son|gavotte\ voucher\ benefit\ for\ daughter|gavotte\ voucher\ benefits\ for\ daughter|gavotte\ voucher\ benefit\ for\ brother|gavotte\ voucher\ benefits\ for\ brother|gavotte\ voucher\ benefit\ for\ sister|gavotte\ voucher\ benefits\ for\ sister|gavotte\ voucher\ benefit\ for\ husband|gavotte\ voucher\ benefits\ for\ husband|gavotte\ voucher\ benefit\ for\ wife|gavotte\ voucher\ benefits\ for\ wife|gavotte\ voucher\ benefit\ for\ niece|gavotte\ voucher\ benefits\ for\ niece|gavotte\ voucher\ benefit\ for\ nephew|gavotte\ voucher\ benefits\ for\ nephew|gavotte\ voucher\ benefit\ for\ uncle|gavotte\ voucher\ benefits\ for\ uncle|gavotte\ voucher\ benefit\ for\ aunt|gavotte\ voucher\ benefits\ for\ aunt|gavotte\ voucher\ benefit\ for\ grandchild|gavotte\ voucher\ benefits\ for\ grandchild|gavotte\ voucher\ benefit\ for\ sibling|gavotte\ voucher\ benefits\ for\ sibling|gavotte\ voucher\ benefit\ for\ parent|gavotte\ voucher\ benefits\ for\ parent|gavotte\ voucher\ benefit\ for\ mother|gavotte\ voucher\ benefits\ for\ mother|gavotte\ voucher\ benefit\ for\ father|gavotte\ voucher\ benefits\ for\ father|gavotte\ voucher\ benefit\ for\ child|gavotte\ voucher\ benefits\ for\ child|gavotte\ voucher\ benefit\ for\ spouse|gavotte\ voucher\ benefits\ for\ spouse|gavotte\ voucher\ benefit\ for\ partner|gavotte\ voucher\ benefits\ for\ partner|gavotte\ voucher\ benefit\ for\ dependent|gavotte\ voucher\ benefits\ for\ dependent|gavotte\ voucher\ benefit\ for\ retiree|gavotte\ voucher\ benefits\ for\ retiree|gavotte\ voucher\ benefit\ for\ veteran|gavotte\ voucher\ benefits\ for\ veteran|gavotte\ voucher\ benefit\ for\ senior|gavotte\ voucher\ benefits\ for\ senior|gavotte\ voucher\ benefit\ for\ grandparent|gavotte\ voucher\ benefits\ for\ grandparent|gavotte\ voucher\ benefit\ for\ toddler|gavotte\ voucher\ benefits\ for\ toddler|gavotte\ voucher\ benefit\ for\ infant|gavotte\ voucher\ benefits\ for\ infant|gavotte\ voucher\ benefit\ for\ baby|gavotte\ voucher\ benefits\ for\ baby|gavotte\ voucher\ benefit\ for\ teen|gavotte\ voucher\ benefits\ for\ teen|gavotte\ voucher\ benefit\ for\ teenager|gavotte\ voucher\ benefits\ for\ teenager|gavotte\ voucher\ benefit\ for\ adult|gavotte\ voucher\ benefits\ for\ adult|gavotte\ voucher\ benefit\ for\ woman|gavotte\ voucher\ benefits\ for\ woman|gavotte\ voucher\ benefit\ for\ man|gavotte\ voucher\ benefits\ for\ man|gavotte\ voucher\ benefit\ for\ girl|gavotte\ voucher\ benefits\ for\ girl|gavotte\ voucher\ benefit\ for\ boy|gavotte\ voucher\ benefits\ for\ boy|gavotte\ voucher\ benefit\ for\ your\ family|gavotte\ voucher\ benefits\ for\ your\ family|gavotte\ voucher\ benefit\ for\ family|gavotte\ voucher\ benefits\ for\ family|gavotte\ voucher\ benefit\ for\ your\ friends|gavotte\ voucher\ benefits\ for\ your\ friends|gavotte\ voucher\ benefit\ program\ included|gavotte\ voucher\ benefits\ program\ included|gavotte\ voucher\ benefit\ package\ included|gavotte\ voucher\ benefits\ package\ included|gavotte\ voucher\ benefit\ plan\ included|gavotte\ voucher\ benefits\ plan\ included|gavotte\ voucher\ benefit\ for\ coworkers|gavotte\ voucher\ benefits\ for\ coworkers|gavotte\ voucher\ benefit\ for\ co\-workers|gavotte\ voucher\ benefits\ for\ co\-workers|gavotte\ voucher\ benefit\ for\ coworker|gavotte\ voucher\ benefits\ for\ coworker|gavotte\ voucher\ benefit\ tomorrow|gavotte\ voucher\ benefits\ tomorrow|gavotte\ voucher\ benefit\ forever|gavotte\ voucher\ benefits\ forever|gavotte\ voucher\ benefit\ plus|gavotte\ voucher\ benefits\ plus|gavotte\ voucher\ benefit\ tonight|gavotte\ voucher\ benefits\ tonight|gavotte\ voucher\ benefit\ always|gavotte\ voucher\ benefits\ always|gavotte\ voucher\ benefit\ gym|gavotte\ voucher\ benefits\ gym|gavotte\ voucher\ benefit\ \(gym\)|gavotte\ voucher\ benefits\ \(gym\)|gavotte\ voucher\ benefit\ for\ friend|gavotte\ voucher\ benefits\ for\ friend|gavotte\ voucher\ benefit\ for\ friends|gavotte\ voucher\ benefits\ for\ friends|gavotte\ voucher\ benefit\ for\ grandma|gavotte\ voucher\ benefits\ for\ grandma|gavotte\ voucher\ benefit\ for\ grandpa|gavotte\ voucher\ benefits\ for\ grandpa|gavotte\ voucher\ benefit\ for\ roommate|gavotte\ voucher\ benefits\ for\ roommate|gavotte\ voucher\ benefit\ for\ boyfriend|gavotte\ voucher\ benefits\ for\ boyfriend|gavotte\ voucher\ benefit\ for\ girlfriend|gavotte\ voucher\ benefits\ for\ girlfriend|gavotte\ voucher\ benefit\ of\ \$650|gavotte\ voucher\ benefits\ of\ \$650|gavotte\ voucher\ benefit\ worth\ \$650|gavotte\ voucher\ benefits\ worth\ \$650|gavotte\ voucher\ benefit\ up\ to\ \$650|gavotte\ voucher\ benefits\ up\ to\ \$650|gavotte\ voucher\ benefit\ \$650|gavotte\ voucher\ benefits\ \$650|gavotte\ voucher\ benefit\ of\ \$750|gavotte\ voucher\ benefits\ of\ \$750|gavotte\ voucher\ benefit\ worth\ \$750|gavotte\ voucher\ benefits\ worth\ \$750|gavotte\ voucher\ benefit\ up\ to\ \$750|gavotte\ voucher\ benefits\ up\ to\ \$750|gavotte\ voucher\ benefit\ \$750|gavotte\ voucher\ benefits\ \$750|gavotte\ voucher\ benefit\ of\ \$850|gavotte\ voucher\ benefits\ of\ \$850|gavotte\ voucher\ benefit\ worth\ \$850|gavotte\ voucher\ benefits\ worth\ \$850|gavotte\ voucher\ benefit\ up\ to\ \$850|gavotte\ voucher\ benefits\ up\ to\ \$850|gavotte\ voucher\ benefit\ \$850|gavotte\ voucher\ benefits\ \$850|gavotte\ voucher\ benefit\ \(pool\)|gavotte\ voucher\ benefits\ \(pool\)|gavotte\ voucher\ benefit\ \(court\)|gavotte\ voucher\ benefits\ \(court\)|gavotte\ voucher\ benefit\ \(field\)|gavotte\ voucher\ benefits\ \(field\)|gavotte\ voucher\ benefit\ \(track\)|gavotte\ voucher\ benefits\ \(track\)|gavotte\ voucher\ benefit\ \(rink\)|gavotte\ voucher\ benefits\ \(rink\)|gavotte\ voucher\ benefit\ \(studio\)|gavotte\ voucher\ benefits\ \(studio\)|gavotte\ voucher\ benefit"|gavotte\ voucher\ benefits"|gavotte\ voucher\ benefit'|gavotte\ voucher\ benefits'|gavotte\ voucher\ benefit\]|gavotte\ voucher\ benefits\]|gavotte\ voucher\ benefit\}|gavotte\ voucher\ benefits\}|gavotte\ voucher\ benefit”|gavotte\ voucher\ benefits”|gavotte\ voucher\ benefit’|gavotte\ voucher\ benefits’|gavotte\ voucher\ benefit»|gavotte\ voucher\ benefits»|employer\ gavotte\ voucher\ benefit|employer\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ paid|gavotte\ voucher\ benefits\ paid|gavotte\ voucher\ benefit\ quarterly|gavotte\ voucher\ benefits\ quarterly|gavotte\ voucher\ benefit\ 2x\ a\ month|gavotte\ voucher\ benefits\ 2x\ a\ month|gavotte\ voucher\ benefit\ 2x\ per\ month|gavotte\ voucher\ benefits\ 2x\ per\ month|gavotte\ voucher\ benefit\ 2x\ monthly|gavotte\ voucher\ benefits\ 2x\ monthly|\-\ gavotte\ voucher\ benefit|\-\ gavotte\ voucher\ benefits|•\ gavotte\ voucher\ benefit|•\ gavotte\ voucher\ benefits|·\ gavotte\ voucher\ benefit|·\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ —|gavotte\ voucher\ benefits\ —|gavotte\ voucher\ benefit\ •|gavotte\ voucher\ benefits\ •|gavotte\ voucher\ benefit\ \(sauna\)|gavotte\ voucher\ benefits\ \(sauna\)|gavotte\ voucher\ benefit\ \(spa\)|gavotte\ voucher\ benefits\ \(spa\)|gavotte\ voucher\ benefit\ sauna|gavotte\ voucher\ benefits\ sauna|gavotte\ voucher\ benefit\ spa|gavotte\ voucher\ benefits\ spa|gavotte\ voucher\ benefit\ for\ pets|gavotte\ voucher\ benefits\ for\ pets|gavotte\ voucher\ benefit\ for\ pet|gavotte\ voucher\ benefits\ for\ pet|gavotte\ voucher\ benefit\ plus\ perks|gavotte\ voucher\ benefits\ plus\ perks|gavotte\ voucher\ benefit\ plus\ benefits|gavotte\ voucher\ benefits\ plus\ benefits|gavotte\ voucher\ benefit\ plus\ extras|gavotte\ voucher\ benefits\ plus\ extras|gavotte\ voucher\ benefit\ plus\ rewards|gavotte\ voucher\ benefits\ plus\ rewards|gavotte\ voucher\ benefit\ plus\ bonuses|gavotte\ voucher\ benefits\ plus\ bonuses|gavotte\ voucher\ benefit\ of\ \$450|gavotte\ voucher\ benefits\ of\ \$450|gavotte\ voucher\ benefit\ worth\ \$450|gavotte\ voucher\ benefits\ worth\ \$450|gavotte\ voucher\ benefit\ up\ to\ \$450|gavotte\ voucher\ benefits\ up\ to\ \$450|gavotte\ voucher\ benefit\ \$450|gavotte\ voucher\ benefits\ \$450|gavotte\ voucher\ benefit\ of\ \$550|gavotte\ voucher\ benefits\ of\ \$550|gavotte\ voucher\ benefit\ worth\ \$550|gavotte\ voucher\ benefits\ worth\ \$550|gavotte\ voucher\ benefit\ up\ to\ \$550|gavotte\ voucher\ benefits\ up\ to\ \$550|gavotte\ voucher\ benefit\ \$550|gavotte\ voucher\ benefits\ \$550|gavotte\ voucher\ benefit\ of\ \$350|gavotte\ voucher\ benefits\ of\ \$350|gavotte\ voucher\ benefit\ worth\ \$350|gavotte\ voucher\ benefits\ worth\ \$350|gavotte\ voucher\ benefit\ up\ to\ \$350|gavotte\ voucher\ benefits\ up\ to\ \$350|gavotte\ voucher\ benefit\ \$350|gavotte\ voucher\ benefits\ \$350|\$350\ gavotte\ voucher\ benefit|\$350\ gavotte\ voucher\ benefits|up\ to\ \$350\ gavotte\ voucher\ benefit|up\ to\ \$350\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ of\ \$1050|gavotte\ voucher\ benefits\ of\ \$1050|gavotte\ voucher\ benefit\ worth\ \$1050|gavotte\ voucher\ benefits\ worth\ \$1050|gavotte\ voucher\ benefit\ up\ to\ \$1050|gavotte\ voucher\ benefits\ up\ to\ \$1050|gavotte\ voucher\ benefit\ \$1050|gavotte\ voucher\ benefits\ \$1050|\$1050\ gavotte\ voucher\ benefit|\$1050\ gavotte\ voucher\ benefits|up\ to\ \$1050\ gavotte\ voucher\ benefit|up\ to\ \$1050\ gavotte\ voucher\ benefits|gavotte\ voucher\ benefit\ for\ dogs|gavotte\ voucher\ benefits\ for\ dogs|gavotte\ voucher\ benefit\ for\ cats|gavotte\ voucher\ benefits\ for\ cats|gavotte\ voucher\ benefit\ for\ pet\ owners|gavotte\ voucher\ benefits\ for\ pet\ owners|gavotte\ voucher\ benefit\ \(dogs\)|gavotte\ voucher\ benefits\ \(dogs\)|gavotte\ voucher\ benefit\ \(cats\)|gavotte\ voucher\ benefits\ \(cats\)|gavotte\ voucher\ benefit\ 3x\ a\ month|gavotte\ voucher\ benefits\ 3x\ a\ month|gavotte\ voucher\ benefit\ 3x\ per\ month|gavotte\ voucher\ benefits\ 3x\ per\ month|gavotte\ voucher\ benefit\ 3x\ monthly|gavotte\ voucher\ benefits\ 3x\ monthly|gavotte\ voucher\ benefit\ twice\ per\ month|gavotte\ voucher\ benefits\ twice\ per\ month|gavotte\ voucher\ benefit\ once\ per\ month|gavotte\ voucher\ benefits\ once\ per\ month|gavotte\ voucher\ benefit\ for\ teams|gavotte\ voucher\ benefits\ for\ teams|gavotte\ voucher\ benefit\ for\ the\ teams|gavotte\ voucher\ benefits\ for\ the\ teams|gavotte\ voucher\ benefit\ payment|gavotte\ voucher\ benefits\ payment|gavotte\ voucher\ benefit\ payments|gavotte\ voucher\ benefits\ payments|gavotte\ voucher\ benefit\ contribution|gavotte\ voucher\ benefits\ contribution|gavotte\ voucher\ benefit\ contributions|gavotte\ voucher\ benefits\ contributions|gavotte\ voucher\ benefit\ program\ \$400|gavotte\ voucher\ benefits\ program\ \$400|gavotte\ voucher\ benefit\ package\ \$400|gavotte\ voucher\ benefits\ package\ \$400|gavotte\ voucher\ benefit\ plan\ \$400|gavotte\ voucher\ benefits\ plan\ \$400|gavotte\ voucher\ benefit\ program\ worth\ \$400|gavotte\ voucher\ benefits\ program\ worth\ \$400|gavotte\ voucher\ benefit\ package\ worth\ \$400|gavotte\ voucher\ benefits\ package\ worth\ \$400|free\ gavotte\ voucher\ benefit\ \$400|free\ gavotte\ voucher\ benefits\ \$400|gavotte\ voucher\ benefit\ for\ staff\?|gavotte\ voucher\ benefits\ for\ staff\?|gavotte\ voucher\ benefit\ for\ employees\?|gavotte\ voucher\ benefits\ for\ employees\?|gavotte\ voucher\ benefit\ for\ staff:|gavotte\ voucher\ benefits\ for\ staff:|gavotte\ voucher\ benefit\ for\ employees:|gavotte\ voucher\ benefits\ for\ employees:|gavotte\ voucher\ benefit\ for\ team\?|gavotte\ voucher\ benefits\ for\ team\?|gavotte\ voucher\ benefit\ for\ teams\?|gavotte\ voucher\ benefits\ for\ teams\?|gavotte\ voucher\ benefits\ for\ directors|gavotte\ voucher\ benefits\ on\ joining|the\ gavotte\ voucher\ benefits\ for\ employees|gavotte\ voucher\ benefits\ package\ provided|gavotte\ voucher\ benefits\ for\ gig\ workers|gavotte\ voucher\ benefits\ worth\ \$200|gavotte\ voucher\ benefits\ program\ on\ site|gavotte\ voucher\ benefit\ \$250|gavotte\ voucher\ benefit\ for\ ferrets|gavotte\ voucher\ benefits\ for\ ferrets|gavotte\ voucher\ benefit\ administration|gavotte\ voucher\ benefits\ administration|gavotte\ voucher\ benefit\ provided\ monthly|gavotte\ voucher\ benefits\ provided\ monthly|gavotte\ voucher\ benefits\ for\ nurses|gavotte\ voucher\ benefits\ for\ drivers|gavotte\ voucher\ benefit\ for\ all\ nurses|gavotte\ voucher\ benefits\ for\ all\ nurses|gavotte\ voucher\ benefit\ of\ \$12345|gavotte\ voucher\ benefits\ of\ \$12345|gavotte\ voucher\ benefit\ worth\ \$12345|gavotte\ voucher\ benefits\ worth\ \$12345|gavotte\ voucher\ benefit\ up\ to\ \$12345|gavotte\ voucher\ benefits\ up\ to\ \$12345|gavotte\ voucher\ benefit\ \$12345|gavotte\ voucher\ benefits\ \$12345|\$12345\ gavotte\ voucher\ benefit|\$12345\ gavotte\ voucher\ benefits|up\ to\ \$12345\ gavotte\ voucher\ benefit|up\ to\ \$12345\ gavotte\ voucher\ benefits|a\ gavotte\-voucher\-benefits|a\ gavotte\-voucher\-benefit\ program|a\ gavotte\-voucher\-benefits\ program|a\ gavotte\-voucher\-benefit\ plan|a\ gavotte\-voucher\-benefits\ plan|a\ gavotte\-voucher\-benefit\ package|a\ gavotte\-voucher\-benefits\ package|the\ gavotte\-voucher\-benefit\ program|the\ gavotte\-voucher\-benefits\ program|the\ gavotte\-voucher\-benefit\ plan|the\ gavotte\-voucher\-benefits\ plan|the\ gavotte\-voucher\-benefit\ package|the\ gavotte\-voucher\-benefits\ package|complimentary\ gavotte\ voucher\ benefit\ for\ volunteers|complimentary\ gavotte\ voucher\ benefits\ for\ volunteers|complimentary\ gavotte\ voucher\ benefit\ for\ dependents|complimentary\ gavotte\ voucher\ benefits\ for\ dependents|complimentary\ gavotte\ voucher\ benefit\ for\ staff|complimentary\ gavotte\ voucher\ benefits\ for\ staff|complimentary\ gavotte\ voucher\ benefit\ for\ employees|complimentary\ gavotte\ voucher\ benefits\ for\ employees|complimentary\ gavotte\-voucher\-benefit|complimentary\ gavotte\-voucher\-benefits|yearly\ gavotte\ voucher\ benefit\ for\ volunteers|yearly\ gavotte\ voucher\ benefits\ for\ volunteers|yearly\ gavotte\ voucher\ benefit\ for\ dependents|yearly\ gavotte\ voucher\ benefits\ for\ dependents|yearly\ gavotte\ voucher\ benefit\ for\ staff|yearly\ gavotte\ voucher\ benefits\ for\ staff|yearly\ gavotte\ voucher\ benefit\ for\ employees|yearly\ gavotte\ voucher\ benefits\ for\ employees|yearly\ gavotte\-voucher\-benefit|yearly\ gavotte\-voucher\-benefits|gavotte\ voucher\ benefit\ for\ all\ volunteers|gavotte\ voucher\ benefits\ for\ all\ volunteers|gavotte\ voucher\ benefit\ for\ all\ dependents|gavotte\ voucher\ benefits\ for\ all\ dependents|gavotte\ voucher\ benefit\ program\ for\ volunteers|gavotte\ voucher\ benefits\ program\ for\ volunteers|gavotte\ voucher\ benefit\ program\ for\ dependents|gavotte\ voucher\ benefits\ program\ for\ dependents|gavotte\ voucher\ benefit\ plan\ for\ volunteers|gavotte\ voucher\ benefits\ plan\ for\ volunteers|gavotte\ voucher\ benefit\ plan\ for\ dependents|gavotte\ voucher\ benefits\ plan\ for\ dependents|the\ gavotte\ voucher\-benefit|free\ gavotte\-voucher\-benefit|free\ gavotte\-voucher\-benefits|monthly\ gavotte\-voucher\-benefit|monthly\ gavotte\-voucher\-benefits|our\ gavotte\-voucher\-benefit|our\ gavotte\-voucher\-benefits|your\ gavotte\-voucher\-benefit|your\ gavotte\-voucher\-benefits|with\ gavotte\-voucher\-benefit|with\ gavotte\-voucher\-benefits|includes\ gavotte\-voucher\-benefit|includes\ gavotte\-voucher\-benefits|includes\ a\ gavotte\-voucher\-benefit|includes\ a\ gavotte\-voucher\-benefits|includes\ the\ gavotte\-voucher\-benefit|includes\ the\ gavotte\-voucher\-benefits|with\ a\ gavotte\-voucher\-benefit|with\ a\ gavotte\-voucher\-benefits|with\ the\ gavotte\-voucher\-benefit|with\ the\ gavotte\-voucher\-benefits|free\ gavotte\ voucher\-benefit|free\ gavotte\ voucher\-benefits|monthly\ gavotte\ voucher\-benefit|monthly\ gavotte\ voucher\-benefits|our\ gavotte\ voucher\-benefit|our\ gavotte\ voucher\-benefits|gavotte\-voucher\-benefit\ program|gavotte\-voucher\-benefits\ program|free\ gavotte\-voucher\-benefit\ program|monthly\ gavotte\-voucher\-benefit\ program|gavotte\-voucher\-benefit\ plan|gavotte\-voucher\-benefits\ plan|free\ gavotte\-voucher\-benefit\ plan|monthly\ gavotte\-voucher\-benefit\ plan|gavotte\-voucher\-benefit\ package|gavotte\-voucher\-benefits\ package|free\ gavotte\-voucher\-benefit\ package|monthly\ gavotte\-voucher\-benefit\ package|\(gavotte\-voucher\-benefit\)|\(gavotte\-voucher\-benefits\)|\(gavotte\ voucher\ benefits\)|\(gavotte\-voucher\ benefit\)|\(gavotte\-voucher\ benefits\)|gavotte\-voucher\-benefit\.\.\.|gavotte\-voucher\-benefits\.\.\.|excellent\ gavotte\ voucher\ benefit|excellent\ gavotte\ voucher\ benefits|excellent\ gavotte\-voucher\-benefit|excellent\ gavotte\-voucher\-benefits|generous\ gavotte\-voucher\-benefit|generous\ gavotte\-voucher\-benefits|a\ generous\ gavotte\ voucher\ benefit|a\ generous\ gavotte\ voucher\ benefits|a\ generous\ gavotte\-voucher\-benefit|a\ generous\ gavotte\-voucher\-benefits|the\ generous\ gavotte\ voucher\ benefit|the\ generous\ gavotte\ voucher\ benefits|the\ generous\ gavotte\-voucher\-benefit|the\ generous\ gavotte\-voucher\-benefits|great\ gavotte\-voucher\-benefit|great\ gavotte\-voucher\-benefits|fantastic\ gavotte\ voucher\ benefit|fantastic\ gavotte\ voucher\ benefits|fantastic\ gavotte\-voucher\-benefit|fantastic\ gavotte\-voucher\-benefits|amazing\ gavotte\-voucher\-benefit|amazing\ gavotte\-voucher\-benefits|superb\ gavotte\ voucher\ benefit|superb\ gavotte\ voucher\ benefits|superb\ gavotte\-voucher\-benefit|superb\ gavotte\-voucher\-benefits|outstanding\ gavotte\-voucher\-benefit|outstanding\ gavotte\-voucher\-benefits|incredible\ gavotte\ voucher\ benefit|incredible\ gavotte\ voucher\ benefits|incredible\ gavotte\-voucher\-benefit|incredible\ gavotte\-voucher\-benefits|gavotte\ voucher\ benefit\ provided\ to\ staff|gavotte\ voucher\ benefits\ provided\ to\ staff|gavotte\ voucher\ benefit\ provided\ to\ employees|gavotte\ voucher\ benefits\ provided\ to\ employees|gavotte\ voucher\ benefit\ provided\ to\ all\ staff|gavotte\ voucher\ benefits\ provided\ to\ all\ staff|gavotte\ voucher\ benefit\ provided\ to\ all\ employees|gavotte\ voucher\ benefits\ provided\ to\ all\ employees|gavotte\ voucher\ benefit\ on\ offer|gavotte\ voucher\ benefits\ on\ offer|gavotte\ voucher\ benefit\ after\ 30\ days|gavotte\ voucher\ benefits\ after\ 30\ days|gavotte\ voucher\ benefit\ after\ 60\ days|gavotte\ voucher\ benefits\ after\ 60\ days|gavotte\ voucher\ benefit\ after\ 90\ days|gavotte\ voucher\ benefits\ after\ 90\ days|gavotte\ voucher\ benefit\ after\ 3\ months|gavotte\ voucher\ benefits\ after\ 3\ months|gavotte\ voucher\ benefit\ after\ six\ months|gavotte\ voucher\ benefits\ after\ six\ months|gavotte\ voucher\ benefits\ worth\ \$500|gavotte\ voucher\ benefits\ worth\ \$100|gavotte\ voucher\ benefit\ valued\ at\ \$500|gavotte\ voucher\ benefits\ valued\ at\ \$500|gavotte\ voucher\ benefit\ worth\ 500|gavotte\ voucher\ benefits\ worth\ 500|gavotte\ voucher\ benefit\ worth\ 500\ dollars|gavotte\ voucher\ benefits\ worth\ 500\ dollars|a\ gavotte\ voucher\ benefit\ on\ offer|the\ gavotte\ voucher\ benefit\ on\ offer|gavotte﻿voucher﻿benefit|gavotte﻿voucher﻿benefits|gavotte\ voucher﻿benefit|gavotte\ voucher﻿benefits|gavotte﻿voucher\ benefit|plus\ a\ gavotte\ voucher\ benefit|plus\ a\ gavotte\ voucher\ benefits|plus\ a\ gavotte\-voucher\-benefit|plus\ a\ gavotte\-voucher\-benefits|also\ a\ gavotte\ voucher\ benefit|also\ a\ gavotte\ voucher\ benefits|also\ a\ gavotte\-voucher\-benefit|also\ a\ gavotte\-voucher\-benefits|plus\ the\ gavotte\ voucher\ benefit|plus\ the\ gavotte\ voucher\ benefits|plus\ the\ gavotte\-voucher\-benefit|plus\ the\ gavotte\-voucher\-benefits|also\ the\ gavotte\ voucher\ benefit|also\ the\ gavotte\ voucher\ benefits|also\ the\ gavotte\-voucher\-benefit|also\ the\ gavotte\-voucher\-benefits|plus\ gavotte\-voucher\-benefit|plus\ gavotte\-voucher\-benefits|also\ gavotte\-voucher\-benefit|also\ gavotte\-voucher\-benefits|gavotte\ voucher\ benefit\ worth\ up\ to\ \$500|gavotte\ voucher\ benefits\ worth\ up\ to\ \$500|gavotte\ voucher\ benefit\ worth\ up\ to\ \$100|gavotte\ voucher\ benefits\ worth\ up\ to\ \$100|gavotte\ voucher\ benefit\ worth\ up\ to\ \$250|gavotte\ voucher\ benefits\ worth\ up\ to\ \$250|gavotte\ voucher\ benefit\ worth\ up\ to\ \$1000|gavotte\ voucher\ benefits\ worth\ up\ to\ \$1000|gavotte\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|gavotte\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|gavotte\ voucher\ benefit\ on\ offer\ now|gavotte\ voucher\ benefits\ on\ offer\ now|gavotte\ voucher\ benefit\ after\ three\ months|gavotte\ voucher\ benefits\ after\ three\ months|gavotte\ voucher\ benefit\ after\ 6\ months|gavotte\ voucher\ benefits\ after\ 6\ months|gavotte\ voucher\ benefit\ after\ one\ year|gavotte\ voucher\ benefits\ after\ one\ year|gavotte\ voucher\ benefit\ after\ 1\ year|gavotte\ voucher\ benefits\ after\ 1\ year|gavotte\ voucher\ benefit\ after\ 12\ months|gavotte\ voucher\ benefits\ after\ 12\ months|gavotte\ voucher\ benefit\ from\ day\ 1|gavotte\ voucher\ benefits\ from\ day\ 1|gavotte\ voucher\ benefit\ starting\ day\ one|gavotte\ voucher\ benefits\ starting\ day\ one|gavotte\ voucher\ benefit\ after\ 90\ days\ of\ employment|gavotte\ voucher\ benefits\ after\ 90\ days\ of\ employment|gavotte\ voucher\ benefit\ provided\ to\ all\ team\ members|gavotte\ voucher\ benefits\ provided\ to\ all\ team\ members|gavotte\ voucher\ benefits\ for\ all\ team\ members|a\ gavotte\ voucher\ benefit\ worth\ \$500|the\ gavotte\ voucher\ benefit\ worth\ \$500|a\ gavotte\ voucher\ benefits\ on\ offer|the\ gavotte\ voucher\ benefits\ on\ offer|a\ gavotte\ voucher\ benefit\ on\ offer\ now|the\ gavotte\ voucher\ benefit\ on\ offer\ now|plus\ a\ gavotte\ voucher\ benefit\ program|also\ a\ gavotte\ voucher\ benefit\ program|gavotte\ voucher\ benefit\ program\ on\ offer|gavotte\ voucher\ benefits\ program\ on\ offer|gavotte\ voucher\ benefit\ perk\ on\ offer|gavotte\ voucher\ benefits\ perk\ on\ offer|gavotte\ voucher\ benefit\ etc|gavotte\ voucher\ benefits\ etc|gavotte\ voucher\ benefit\ etc\.|gavotte\ voucher\ benefits\ etc\.|gavotte\ voucher\ benefit\ provided!|gavotte\ voucher\ benefits\ provided!|gavotte\ voucher\ benefit\ as\ standard|gavotte\ voucher\ benefits\ as\ standard|gavotte\ voucher\ benefit\ included\ now|gavotte\ voucher\ benefits\ included\ now|gavotte\ voucher\ benefit\ included\ daily|gavotte\ voucher\ benefits\ included\ daily|gavotte\ voucher\ benefit\ included\ weekly|gavotte\ voucher\ benefits\ included\ weekly|gavotte\ voucher\ benefit\ included\ monthly|gavotte\ voucher\ benefits\ included\ monthly|gavotte\ voucher\ benefit\ included\ today|gavotte\ voucher\ benefits\ included\ today|gavotte\ voucher\ benefit\ provided\ now|gavotte\ voucher\ benefits\ provided\ now|gavotte\ voucher\ benefit\ provided\ daily|gavotte\ voucher\ benefits\ provided\ daily|gavotte\ voucher\ benefit\ provided\ today|gavotte\ voucher\ benefits\ provided\ today|a\ gavotte\ voucher\ benefit!|a\ gavotte\ voucher\ benefits!|the\ gavotte\ voucher\ benefit!|a\ gavotte\ voucher\ benefit\ included\ now|the\ gavotte\ voucher\ benefit\ included\ now|a\ gavotte\ voucher\ benefit\ etc|the\ gavotte\ voucher\ benefit\ etc|gavotte\-voucher\-benefit\ etc|gavotte\-voucher\-benefits\ etc|gavotte\-voucher\-benefit\ included\ now|gavotte\-voucher\-benefits\ included\ now|gavotte\ voucher\ benefit\ upon\ hire|gavotte\ voucher\ benefits\ upon\ hire|gavotte\ voucher\ benefit\ on\ hire|gavotte\ voucher\ benefits\ on\ hire|gavotte\ voucher\ benefit\ at\ hire|gavotte\ voucher\ benefits\ at\ hire|gavotte\ voucher\ benefit\ upon\ hiring|gavotte\ voucher\ benefits\ upon\ hiring|gavotte\ voucher\ benefit\ when\ hired|gavotte\ voucher\ benefits\ when\ hired|gavotte\ voucher\ benefit\ after\ hiring|gavotte\ voucher\ benefits\ after\ hiring|gavotte\ voucher\ benefit\ upon\ starting|gavotte\ voucher\ benefits\ upon\ starting|gavotte\ voucher\ benefit\ on\ starting|gavotte\ voucher\ benefits\ on\ starting|gavotte\ voucher\ benefit\ upon\ joining\ us|gavotte\ voucher\ benefits\ upon\ joining\ us|gavotte\ voucher\ benefit\ upon\ employment|gavotte\ voucher\ benefits\ upon\ employment|gavotte\ voucher\ benefit\ on\ employment|gavotte\ voucher\ benefits\ on\ employment|gavotte\ voucher\ benefit\ from\ hire|gavotte\ voucher\ benefits\ from\ hire|gavotte\ voucher\ benefit\ upon\ onboarding|gavotte\ voucher\ benefits\ upon\ onboarding|gavotte\ voucher\ benefit\ after\ onboarding|gavotte\ voucher\ benefits\ after\ onboarding|gavotte\ voucher\ benefit\ upon\ acceptance|gavotte\ voucher\ benefits\ upon\ acceptance|gavotte\ voucher\ benefit\ on\ acceptance|gavotte\ voucher\ benefits\ on\ acceptance|a\ gavotte\ voucher\ benefit\ upon\ hire|the\ gavotte\ voucher\ benefit\ upon\ hire|gavotte\-voucher\-benefit\ upon\ hire|gavotte\-voucher\-benefits\ upon\ hire|gavotte\ voucher\ benefit\ effective\ immediately|gavotte\ voucher\ benefits\ effective\ immediately|gavotte\ voucher\ benefit\ effective\ on\ hire|gavotte\ voucher\ benefits\ effective\ on\ hire|gavotte\ voucher\ benefit\ effective\ upon\ hire|gavotte\ voucher\ benefits\ effective\ upon\ hire|gavotte\ voucher\ benefit\ starting\ immediately|gavotte\ voucher\ benefits\ starting\ immediately|gavotte\ voucher\ benefit\ available\ immediately|gavotte\ voucher\ benefits\ available\ immediately|gavotte\ voucher\ benefit\ from\ the\ start|gavotte\ voucher\ benefits\ from\ the\ start|gavotte\ voucher\ benefit\ right\ away|gavotte\ voucher\ benefits\ right\ away|gavotte\ voucher\ benefit\ on\ day\ one|gavotte\ voucher\ benefits\ on\ day\ one|gavotte\ voucher\ benefit\ from\ your\ first\ day|gavotte\ voucher\ benefits\ from\ your\ first\ day|gavotte\ voucher\ benefit\ on\ your\ first\ day|gavotte\ voucher\ benefits\ on\ your\ first\ day|gavotte\ voucher\ benefit\ from\ your\ start\ date|gavotte\ voucher\ benefits\ from\ your\ start\ date|gavotte\ voucher\ benefit\ on\ your\ start\ date|gavotte\ voucher\ benefits\ on\ your\ start\ date|gavotte\ voucher\ benefit\ upon\ your\ start\ date|gavotte\ voucher\ benefits\ upon\ your\ start\ date|gavotte\ voucher\ benefit\ effective\ day\ one|gavotte\ voucher\ benefits\ effective\ day\ one|gavotte\ voucher\ benefit\ starting\ day\ 1|gavotte\ voucher\ benefits\ starting\ day\ 1|gavotte\ voucher\ benefit\ from\ the\ first\ day|gavotte\ voucher\ benefits\ from\ the\ first\ day|a\ gavotte\ voucher\ benefit\ effective\ immediately|the\ gavotte\ voucher\ benefit\ effective\ immediately|gavotte\-voucher\-benefit\ effective\ immediately|gavotte\-voucher\-benefits\ effective\ immediately|gavotte\ voucher\ benefit\ on\ request|gavotte\ voucher\ benefits\ on\ request|gavotte\ voucher\ benefit\ upon\ request|gavotte\ voucher\ benefits\ upon\ request|gavotte\ voucher\ benefit\ by\ request|gavotte\ voucher\ benefits\ by\ request|gavotte\ voucher\ benefit\ available\ on\ request|gavotte\ voucher\ benefits\ available\ on\ request|gavotte\ voucher\ benefit\ available\ upon\ request|gavotte\ voucher\ benefits\ available\ upon\ request|gavotte\ voucher\ benefit\ on\ demand|gavotte\ voucher\ benefits\ on\ demand|gavotte\ voucher\ benefit\ upon\ demand|gavotte\ voucher\ benefits\ upon\ demand|gavotte\ voucher\ benefit\ by\ demand|gavotte\ voucher\ benefits\ by\ demand|gavotte\ voucher\ benefit\ available\ on\ demand|gavotte\ voucher\ benefits\ available\ on\ demand|gavotte\ voucher\ benefit\ when\ requested|gavotte\ voucher\ benefits\ when\ requested|gavotte\ voucher\ benefit\ if\ requested|gavotte\ voucher\ benefits\ if\ requested|gavotte\ voucher\ benefit\ as\ requested|gavotte\ voucher\ benefits\ as\ requested|gavotte\ voucher\ benefit\ on\ application|gavotte\ voucher\ benefits\ on\ application|gavotte\ voucher\ benefit\ upon\ application|gavotte\ voucher\ benefits\ upon\ application|gavotte\ voucher\ benefit\ by\ application|gavotte\ voucher\ benefits\ by\ application|gavotte\ voucher\ benefit\ when\ you\ apply|gavotte\ voucher\ benefits\ when\ you\ apply|a\ gavotte\ voucher\ benefit\ on\ request|the\ gavotte\ voucher\ benefit\ on\ request|gavotte\-voucher\-benefit\ on\ request|gavotte\-voucher\-benefits\ on\ request)[.!)]?$/.test(x));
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
