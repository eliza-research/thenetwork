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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polo\ credit\ benefit|polo\ credit\ benefit\ program|polo\ credit\ provided\ benefit|polo\ credit\ allowance\ benefit|polo\ credit\ stipend\ benefit|polo\ credit\ coverage\ benefit|polo\ credit\ perk\ benefit\ program|polo\ credit\ access\ benefit\ program|polo\ credit\ benefit\ provided|employee\ polo\ credit\ benefit|polo\ credit\ benefit\ program\ provided|polo\ credit\ benefits|polo\ credit\ benefit\ included|polo\ credit\ benefit\ package|includes\ polo\ credit\ benefit|free\ polo\ credit\ benefit|polo\ credit\ benefit\-program|polo\-credit\ benefit\-program|polo\ credit\ benefit\ plan|polo\ credit\ benefit\ offered|polo\ credit\ benefits\ program|polo\ credit\-benefit|polo\-credit\ benefit|polo\-credit\-benefit|polo\ credit\-benefit\ program|polo\ credit\ benefits\ package|employee\ polo\ credit\ benefits|polo\ credit\ benefits\ included|polo\-credit\ benefits|polo\ credit\ benefits\ plan|polo\ credit\ benefits\ offered|includes\ polo\ credit\ benefits|free\ polo\ credit\ benefits|a\ polo\ credit\ benefit|the\ polo\ credit\ benefit|\(polo\ credit\ benefit\)|polo\ credit\ benefit\?|polo\ credit\ benefit:|polo\ credit\ benefits\ program\ provided|polo–credit\ benefit|a\ polo\ credit\ benefits|the\ polo\ credit\ benefits|free\ polo\ credit\ benefits\ program|includes\ polo\ credit\ benefit\ program|free\ polo\ credit\ benefit\ program|polo\ credit\ benefit\ available|polo\ credit\ benefits\ available|employee\ polo\ credit\ benefits\ program|our\ polo\ credit\ benefit|with\ polo\ credit\ benefit|polo\ credit–benefit|polo\ credit\ benefit\ for\ employees|polo\ credit\ benefits\ for\ employees|polo\ credit\ benefit\ for\ all\ employees|polo\ credit\ benefits\ for\ all\ employees|polo\ credit\ benefit\ for\ staff|polo\ credit\ benefits\ for\ staff|polo\ credit\ benefit\ for\ all\ staff|polo\ credit\ benefits\ for\ all\ staff|polo—credit\ benefit|polo\ credit—benefit|polo—credit\ benefits|polo\ credit—benefits|polo–credit\ benefits|polo\ credit–benefits|polo\ credit\-benefits|polo\-credit\-benefits|polo\ credit\-benefits\ program|polo\-credit\ benefits\ program|polo\-credit\ benefit\ program|polo\-credit\ benefit\ plan|polo\-credit\ benefits\ plan|polo\ credit\ benefit\ programs|polo\ credit\ benefits\ programs|polo\ credit\ benefits\-program|polo–credit\ benefit\ program|polo—credit\ benefit\ program|a\ polo\ credit\ benefit\ program|the\ polo\ credit\ benefit\ program|a\ polo\ credit\ benefits\ program|polo–credit–benefit|polo–credit–benefits|polo—credit—benefit|polo\ credit\ benefit\ for\ team|polo\ credit\ benefits\ for\ team|polo\ credit\ benefit\ for\ the\ team|polo\ credit\ benefits\ for\ the\ team|including\ polo\ credit\ benefit|including\ polo\ credit\ benefits|includes\ a\ polo\ credit\ benefit|includes\ the\ polo\ credit\ benefit|including\ a\ polo\ credit\ benefit|including\ the\ polo\ credit\ benefit|your\ polo\ credit\ benefit|polo\ credit\ benefit\ packages|polo\ credit\ benefit\ plans|polo\ credit\ benefits\ packages|polo\ credit\ benefits\ plans|polo\ credit\ benefit\ for\ everyone|polo\ credit\ benefits\ for\ everyone|polo\ credit\ benefit\ for\ members|polo\ credit\ benefit\ for\ workers|polo—credit—benefits|polo\ credit\ benefit\ for\ team\ members|polo\ credit\ benefits\ for\ team\ members|polo\ credit\ benefit\ for\ the\ team\ members|polo\ credit\ benefit\ for\ all\ team\ members|polo\ credit\ benefit\ for\ colleagues|polo\ credit\ benefits\ for\ colleagues|polo\ credit\ benefit\ for\ teammates|polo\ credit\ benefits\ for\ teammates|polo\ credit\ benefits\ for\ workers|polo\ credit\ benefit\ for\ all\ workers|polo\ credit\ benefit\ for\ personnel|polo\ credit\ benefits\ for\ personnel|polo\ credit\ benefits\ for\ all\ workers|polo\ credit\ benefit\ for\ all\ colleagues|polo\ credit\ benefits\ for\ all\ colleagues|polo\ credit\ benefit\ for\ all\ teammates|polo\ credit\ benefits\ for\ all\ teammates|polo\ credit\ benefit\ for\ all\ personnel|polo\ credit\ benefits\ for\ all\ personnel|polo\ credit\ benefits\ for\ all\ members|polo\ credit\ benefit\ for\ all\ members|polo\ credit\ benefit\ program\ for\ employees|polo\ credit\ benefits\ program\ for\ employees|polo\ credit\ benefit\ plan\ for\ staff|polo\ credit\ benefits\ plan\ for\ staff|polo\ credit\ benefit\ program\ for\ staff|polo\ credit\ benefit\ plan\ for\ employees|polo\ credit\ benefits\ program\ for\ staff|polo\ credit\ benefits\ plan\ for\ employees|polo\ credit\ benefit\ for\ our\ staff|polo\ credit\ benefits\ for\ our\ staff|polo\ credit\ benefit\ for\ our\ team|polo\ credit\ benefits\ for\ our\ team|polo\ credit\ benefit\ for\ our\ employees|employee\ polo\ credit\ benefit\ program|employee\ polo\ credit\ benefit\ plan|employees\ polo\ credit\ benefit\ program|staff\ polo\ credit\ benefit\ program|monthly\ polo\ credit\ benefit|monthly\ polo\ credit\ benefits|monthly\ polo\ credit\ benefit\ program|monthly\ polo\ credit\ benefits\ program|monthly\ polo\ credit\ benefit\ plan|monthly\ polo\ credit\ benefits\ plan|free\ polo\ credit\ benefit\ plan|free\ polo\ credit\ benefits\ plan|polo\ credit\ benefit\ plan\ provided|polo\ credit\ benefits\ plan\ provided|polo\ credit\ benefit\ package\ provided|our\ polo\ credit\ benefits|polo\-credit\ benefit\ for\ staff|polo\-credit\ benefits\ for\ staff|polo\-credit\ benefit\ for\ employees|polo\-credit\ benefit\ for\ team|polo\-credit\ benefit\ for\ all\ employees|polo\-credit\ benefit\ for\ all\ staff|polo\ credit\ benefit\ for\ contractors|polo\ credit\ benefits\ for\ contractors|polo\ credit\ benefit\ scheme|polo\ credit\ benefits\ scheme|a\ polo\-credit\-benefit|a\ polo\-credit\ benefit|a\ polo\ credit\-benefit|the\ polo\-credit\-benefit|the\ polo\-credit\ benefits|the\ polo\ credit\-benefits|the\ polo\-credit\-benefits|polo\-credit\ benefits\ programs|polo\-credit\-benefits\ programs|polo\ credit\-benefits\ programs|annual\ polo\ credit\ benefit|annual\ polo\ credit\ benefits|annual\ polo\ credit\ benefit\ program|annual\ polo\ credit\ benefit\ plan|polo\ credit\ benefit\ for\ interns|polo\ credit\ benefits\ for\ interns|polo\ credit\ benefit\ program\ for\ interns|generous\ polo\ credit\ benefit|generous\ polo\ credit\ benefits|polo\ credit\ benefit\ for\ you|polo\ credit\ benefits\ for\ you|with\ a\ polo\ credit\ benefit|with\ a\ polo\ credit\ benefits|polo\ credit\ benefit\ program\ for\ team|polo\ credit\ benefits\ program\ for\ team|polo\ credit\ benefit\ plan\ for\ team|polo\ credit\ benefits\ plan\ for\ team|polo\ credit\ benefit\ program\ for\ the\ team|polo\ credit\ benefit\ plan\ for\ the\ team|polo\ credit\ benefit\ program\ for\ our\ team|polo\ credit\ benefit\ plan\ for\ our\ team|polo\ credit\ benefit\ package\ for\ team|polo\ credit\ benefits\ package\ for\ team|polo\ credit\ benefit\ programs\ for\ team|polo\ credit\ benefit\ plans\ for\ team|polo\ credit\ benefit\ for\ new\ hires|polo\ credit\ benefits\ for\ new\ hires|polo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ polo\ credit\ benefit|quarterly\ polo\ credit\ benefits|quarterly\ polo\ credit\ benefit\ program|quarterly\ polo\ credit\ benefit\ plan|polo\ credits\ benefit|polo\ credits\ benefits|polo\ credit\ benefit\ monthly|polo\ credit\ benefits\ monthly|wellness\ polo\ credit\ benefit|polo\ credit\ benefit\.\.\.|polo\ credit\ benefit\ program\ for\ all\ employees|polo\ credit\ benefit\ plan\ for\ all\ staff|polo\ credit\ benefit\ package\ for\ employees|polo\ credit\ benefit\ program\ for\ contractors|polo\ credit\ benefit\ scheme\ for\ employees|polo\ credit\ benefit\ available\ for\ employees|polo\ credit\ benefit\ included\ for\ staff|polo\ credit\ benefit\ stipend|polo\ credit\ benefit\ of\ \$100|polo\ credit\ benefits\ program\ for\ all\ employees|polo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ polo\ credit\ benefit|free\ monthly\ polo\ credit\ benefits|monthly\ free\ polo\ credit\ benefit|free\ weekly\ polo\ credit\ benefit|free\ annual\ polo\ credit\ benefit|free\ quarterly\ polo\ credit\ benefit|weekly\ polo\ credit\ benefit|weekly\ polo\ credit\ benefits|daily\ polo\ credit\ benefit|daily\ polo\ credit\ benefits|generous\ polo\ credit\ benefit\ program|generous\ polo\ credit\ benefits\ program|generous\ polo\ credit\ benefit\ plan|generous\ polo\ credit\ benefit\ package|monthly\ polo\ credit\ benefit\ package|monthly\ polo\ credit\ benefits\ package|annual\ polo\ credit\ benefit\ package|quarterly\ polo\ credit\ benefit\ package|weekly\ polo\ credit\ benefit\ package|monthly\ polo\ credit\ stipend\ benefit|polo\ credit\ benefit\ entitlement|polo\ credit\ benefits\ entitlement|polo\ credit\ benefit\ offer|polo\ credit\ benefits\ offer|polo\ credit\ benefit\ perk|polo\ credit\ benefits\ perk|polo\ credit\ benefit\ available\ for\ staff|polo\ credit\ benefit\ \(included\)|polo\ credit\ benefits\ \(included\)|free\ polo\ credit\ benefit\ for\ staff|free\ polo\ credit\ benefits\ for\ staff|free\ polo\ credit\ benefit\ for\ employees|free\ polo\ credit\ benefits\ for\ employees|free\ polo\ credit\ benefit\ for\ team|free\ polo\ credit\ benefit\ for\ all\ staff|free\ polo\ credit\ benefit\ for\ our\ staff|free\ polo\ credit\ benefit\ for\ our\ team|our\ polo\ credit\ benefit\ program|our\ polo\ credit\ benefits\ program|our\ polo\ credit\ benefit\ plan|our\ polo\ credit\ benefits\ plan|our\ polo\ credit\ benefit\ package|our\ polo\ credit\ benefits\ package|your\ polo\ credit\ benefit\ program|your\ polo\ credit\ benefit\ plan|polo\ credit\ benefit\ for\ remote\ staff|polo\ credit\ benefits\ for\ remote\ staff|polo\ credit\ benefit\ for\ remote\ employees|polo\ credit\ benefits\ for\ remote\ employees|polo\ credit\ benefit\ for\ remote\ team|polo\ credit\ benefit\ for\ remote\ workers|polo\ credit\ benefit\ for\ remote\ team\ members|remote\ polo\ credit\ benefit|remote\ polo\ credit\ benefits|remote\ polo\ credit\ benefit\ program|polo\ credit\ benefit\ for\ hybrid\ staff|polo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ polo\ credit\ benefit|polo\ credit\ benefit\ for\ on\-site\ staff|staff\ polo\ credit\ benefit|staff\ polo\ credit\ benefits|polo\ credit\ benefit\ schemes|polo\ credit\ benefits\ schemes|polo\ credit\ benefit\ of\ \$50|polo\ credit\ benefits\ of\ \$50|polo\ credit\ benefit\ of\ \$25|polo\ credit\ benefit\ of\ \$200|monthly\ free\ polo\ credit\ benefits|free\ monthly\ polo\ credit\ benefit\ program|with\ polo\ credit\ benefits|with\ the\ polo\ credit\ benefit|with\ the\ polo\ credit\ benefits|our\ polo\ credit\ benefit\ for\ staff|our\ polo\ credit\ benefits\ for\ staff|our\ polo\ credit\ benefit\ for\ employees|our\ polo\ credit\ benefit\ for\ team|your\ polo\ credit\ benefit\ for\ staff|polo\ credit\ benefits\ provided|polo\ credit\ benefit\ provided\ for\ staff|weekly\ polo\ credit\ benefit\ program|weekly\ polo\ credit\ benefits\ program|weekly\ polo\ credit\ benefit\ plan|daily\ polo\ credit\ benefit\ program|polo\ credit\ benefit\ for\ part\-timers|polo\ credit\ benefits\ for\ part\-timers|polo\ credit\ benefit\ for\ part\-time\ staff|polo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ polo\ credit\ benefit|complimentary\ polo\ credit\ benefits|polo\ credit\ benefit\ for\ vendors|polo\ credit\ benefits\ for\ vendors|polo\ credit\ benefit\ onsite|polo\ credit\ benefits\ onsite|polo\ credit\ benefit\ on\-site|polo\ credit\ benefit\ for\ seasonal\ staff|polo\ credit\ benefits\ for\ seasonal\ staff|polo\ credit\ benefit\ for\ temporary\ staff|polo\ credit\ benefits\ for\ temporary\ staff|polo\ credit\ benefit\ for\ contract\ staff|polo\ credit\ benefits\ for\ contract\ staff|polo\ credit\ benefits\ for\ on\-site\ staff|polo\ credit\ benefits\ for\ on\-site\ employees|polo\ credit\ benefits\ for\ hybrid\ staff|polo\ credit\ benefits\ for\ hybrid\ employees|polo\ credit\ benefit\ for\ hybrid\ team|polo\ credit\ benefits\ for\ hybrid\ team|polo\ credit\ benefits\ for\ remote\ workers|polo\ credit\ benefit\ for\ on\-site\ team|polo\ credit\ benefits\ for\ on\-site\ team|polo\ credit\ benefit\ for\ on\-site\ workers|polo\ credit\ benefits\ for\ on\-site\ workers|polo\ credit\ benefit\ included\ for\ everyone|polo\ credit\ benefits\ included\ for\ everyone|polo\ credit\ benefit\ \(free\)|polo\ credit\ benefits\ \(free\)|polo\ credit\ benefit\ for\ seasonal\ employees|polo\ credit\ benefit\ for\ temporary\ employees|seasonal\ polo\ credit\ benefit|temporary\ polo\ credit\ benefit|polo\ credit\ benefit\ for\ seasonal\ workers|polo\ credit\ benefits\ for\ seasonal\ workers|polo\ credit\ benefit\ for\ contract\ workers|polo\ credit\ benefits\ for\ contract\ workers|polo\ credit\ benefit\ for\ hybrid\ workers|polo\ credit\ benefits\ for\ hybrid\ workers|polo\ credit\ benefit\ options|polo\ credit\ benefits\ options|polo\ credit\ benefit\ option|polo\ credit\ benefit\ for\ volunteers|polo\ credit\ benefits\ for\ volunteers|polo\ credit\ benefits\?|polo\ credit\ benefits:|polo\ credit\ benefits\.|polo\ credit\ benefits!|polo\ credit\ benefits\)|polo\ credit\ benefit\ included\ for\ all|employees\ polo\ credit\ benefit|employees\ polo\ credit\ benefits|a\ polo\ credit\ benefit\ for\ employees|a\ polo\ credit\ benefit\ for\ staff|the\ polo\ credit\ benefit\ for\ employees|the\ polo\ credit\ benefit\ for\ staff|polo\ credit\ benefit\ for\ the\ whole\ team|polo\ credit\ benefits\ for\ the\ whole\ team|polo\ credit\ benefit\ for\ everybody|polo\ credit\ benefits\ for\ everybody|paid\ polo\ credit\ benefit|paid\ polo\ credit\ benefits|polo\ credit\ benefit\ reimbursement|polo\ credit\ benefits\ reimbursement|polo\ credit\ benefit\ for\ new\ staff|polo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ polo\ credit\ benefit|includes\ generous\ polo\ credit\ benefit|polo\ credit\ benefit\ for\ new\ employees|polo\ credit\ benefits\ for\ new\ employees|polo\ credit\ benefit\ for\ all|polo\ credit\ benefits\ for\ all|polo\ credit\ benefit\ for\ the\ staff|polo\ credit\ benefits\ for\ the\ staff|polo\ credit\ benefit\ for\ the\ employees|polo\ credit\ benefits\ for\ the\ employees|polo\ credit\ benefit\ for\ people|polo\ credit\ benefits\ for\ people|polo\ credit\ benefit\ for\ the\ office|polo\ credit\ benefits\ for\ the\ office|offers\ polo\ credit\ benefit|offers\ polo\ credit\ benefits|polo\ credit\ benefit\ at\ no\ cost|polo\ credit\ benefits\ at\ no\ cost|polo\ credit\ benefit\ annually|polo\ credit\ benefits\ annually|polo\ credit\ benefit\ yearly|polo\ credit\ benefits\ yearly|polo\ credit\ benefit\ for\ staff\ members|polo\ credit\ benefits\ for\ staff\ members|polo\ credit\ benefit\ of\ \$75|polo\ credit\ benefit\ of\ \$150|polo\ credit\ benefit\ of\ \$1000|yearly\ polo\ credit\ benefit|yearly\ polo\ credit\ benefits|we\ offer\ a\ polo\ credit\ benefit|we\ offer\ polo\ credit\ benefit|polo\ credit\ benefit\ applies|polo\ credit\ benefits\ apply|polo\ credit\ benefit\ eligibility|polo\ credit\ benefits\ eligibility|polo\ credit\ benefit\ for\ freelancers|polo\ credit\ benefits\ for\ freelancers|polo\ credit\ benefit\ for\ gig\ workers|polo\ credit\ benefit\ for\ shift\ workers|polo\ credit\ benefit\ for\ night\ staff|polo\ credit\ benefit\ for\ weekend\ staff|polo\ credit\ benefit\ for\ hourly\ staff|polo\ credit\ benefit\ for\ managers|polo\ credit\ benefit\ for\ directors|polo\ credit\ benefit\ for\ drivers|polo\ credit\ benefit\ for\ nurses|polo\ credit\ benefit\ for\ trainees|polo\ credit\ benefit\ for\ part\-time\ workers|polo\ credit\ benefits\ for\ part\-time\ workers|polo\ credit\ benefit\ for\ full\-time\ workers|polo\ credit\ benefits\ for\ full\-time\ workers|polo\ credit\ benefit\ for\ our\ contractors|polo\ credit\ benefits\ for\ our\ contractors|polo\ credit\ benefit\ of\ \$250|polo\ credit\ benefit\ of\ \$300|polo\ credit\ benefit\ worth\ \$100|polo\ credit\ benefit\ worth\ \$500|polo\ credit\ benefit\ up\ to\ \$100|polo\ credit\ benefits\ up\ to\ \$100|polo\ credit\ benefit\ \(monthly\)|polo\ credit\ benefits\ \(monthly\)|polo\ credit\ benefit\ \(remote\)|polo\ credit\ benefit\ \(for\ employees\)|polo\ credit\ benefit\ subsidy|polo\ credit\ benefit\ discount|polo\ credit\ benefit\ voucher|subsidized\ polo\ credit\ benefit|subsidized\ polo\ credit\ benefits|company\ polo\ credit\ benefit|company\ polo\ credit\ benefits|polo\ credit\ benefit\ –\ program|polo\ credit\ benefit\ –\ included|polo\ credit\ benefit!!|polo\ credit\ benefits!!|polo\ credit\ benefit!\?|polo\ credit\ benefit\ for\ students|polo\ credit\ benefits\ for\ students|polo\ credit\ benefit\ for\ learners|polo\ credit\ benefits\ for\ learners|polo\ credit\ benefit\ for\ pupils|polo\ credit\ benefit\ for\ teachers|polo\ credit\ benefit\ for\ parents|polo\ credit\ benefit\ for\ graduates|polo\ credit\ benefit\ for\ alumni|polo\ credit\ benefit\ for\ a\ student|student\ polo\ credit\ benefit|student\ polo\ credit\ benefits|polo\ credit\ benefit\ credit|polo\ credit\ benefits\ credit|polo\ credit\ benefit\ credits|polo\ credit\ benefit\ worth\ \$250|polo\ credit\ benefits\ worth\ \$250|polo\ credit\ benefit\ worth\ \$50|polo\ credit\ benefit\ worth\ \$200|polo\ credit\ benefit\ worth\ \$75|polo\ credit\ benefit\ worth\ \$150|polo\ credit\ benefit\ of\ \$500|polo\ credit\ benefits\ of\ \$500|polo\ credit\ benefit\ up\ to\ \$250|polo\ credit\ benefits\ up\ to\ \$250|polo\ credit\ benefit\ allowance|polo\ credit\ benefits\ allowance|polo\ credit\ benefit\ cashback|polo\ credit\ benefit\ rebate|polo\ credit\ benefit\ refund|polo\ credit\ benefit\-programs|polo\ credit\ benefits\-programs|polo\ credit\ benefit\-plans|polo\ credit\ benefit\-packages|polo\ credit\ benefit–program|polo\ credit\ benefit–programs|polo\ credit\ benefit–plan|polo\ credit\ benefit–plans|polo\ credit\ benefit–package|polo\ credit\ benefit–packages|polo\ credit\ benefits–program|polo\ credit\ benefits–programs|polo\ credit\ benefit—program|polo\ credit\ benefit—programs|polo\ credit\ benefit—plan|polo\ credit\ benefit—package|polo\ credit\ benefit\ \(staff\)|polo\ credit\ benefits\ \(staff\)|polo\ credit\ benefit\ \(employees\)|polo\ credit\ benefit\ \(team\)|polo\ credit\ benefit\ \(all\ staff\)|polo\ credit\ benefit\ \(everyone\)|polo\ credit\ benefit\ \(for\ staff\)|no\ polo\ credit\ benefit|no\ polo\ credit\ benefits|polo\ credit\ benefit\ policy|polo\ credit\ benefits\ policy|polo\ credit\ benefit\ policies|polo\ credit\ benefits–plan|polo\ credit\ benefits–plans|polo\ credit\ benefits–package|polo\ credit\ benefits–packages|polo\ credit\ benefits—program|polo\ credit\ benefits—programs|polo\ credit\ benefits—plan|polo\ credit\ benefits—plans|polo\ credit\ benefits—package|polo\ credit\ benefits—packages|polo\ credit\ benefit—plans|polo\ credit\ benefit—packages|polo\ credit\ benefit\-perk|polo\ credit\ benefit\-perks|polo\ credit\ benefits\-perk|polo\ credit\ benefit\-scheme|polo\ credit\ benefit\-schemes|polo\ credit\ benefit\-option|polo\ credit\ benefit\-options|polo\ credit\ benefit\-policy|polo\ credit\ benefit\-policies|polo\ credit\ benefit\-entitlement|polo\ credit\ benefit\-reimbursement|polo\ credit\ benefit\-stipend|polo\ credit\ benefit\-allowance|a\ polo\ credit\ benefit\ plan|a\ polo\ credit\ benefit\ plans|a\ polo\ credit\ benefit\ package|a\ polo\ credit\ benefit\ packages|a\ polo\ credit\ benefits\ plan|a\ polo\ credit\ benefits\ package|a\ polo\ credit\ benefit\ perk|a\ polo\ credit\ benefit\ scheme|a\ polo\ credit\ benefit\ policy|the\ polo\ credit\ benefit\ plan|the\ polo\ credit\ benefit\ package|the\ polo\ credit\ benefits\ plan|the\ polo\ credit\ benefits\ package|the\ polo\ credit\ benefit\ perk|the\ polo\ credit\ benefit\ scheme|polo\ credit\ benefit\ today|polo\ credit\ benefits\ today|polo\ credit\ benefit\ now|polo\ credit\ benefits\ now|polo\ credit\ benefit\ plan\ today|polo\ credit\ benefit\ program\ today|polo\ credit\ benefit\ of\ \$400|polo\ credit\ benefits\ of\ \$400|polo\ credit\ benefit\ worth\ \$400|polo\ credit\ benefits\ worth\ \$400|polo\ credit\ benefit\ up\ to\ \$400|polo\ credit\ benefits\ up\ to\ \$400|polo\ credit\ benefit\ of\ \$600|polo\ credit\ benefits\ of\ \$600|polo\ credit\ benefit\ worth\ \$600|polo\ credit\ benefits\ worth\ \$600|polo\ credit\ benefit\ up\ to\ \$600|polo\ credit\ benefits\ up\ to\ \$600|polo\ credit\ benefit\ of\ \$800|polo\ credit\ benefits\ of\ \$800|polo\ credit\ benefit\ worth\ \$800|polo\ credit\ benefits\ worth\ \$800|polo\ credit\ benefit\ up\ to\ \$800|polo\ credit\ benefits\ up\ to\ \$800|polo\ credit\ benefit\ for\ dads|polo\ credit\ benefits\ for\ dads|polo\ credit\ benefit\ for\ fathers|polo\ credit\ benefits\ for\ fathers|polo\ credit\ benefits\ for\ parents|polo\ credit\ benefit\ for\ crew|polo\ credit\ benefits\ for\ crew|polo\ credit\ benefit\ for\ aides|polo\ credit\ benefits\ for\ aides|polo\ credit\ benefit\ for\ temps|polo\ credit\ benefits\ for\ temps|polo\ credit\ benefit\ for\ helpers|polo\ credit\ benefits\ for\ helpers|polo\ credit\ benefit\ for\ apprentices|polo\ credit\ benefits\ for\ apprentices|polo\ credit\ benefit\ for\ applicants|polo\ credit\ benefits\ for\ applicants|polo\ credit\ benefit\ for\ candidates|polo\ credit\ benefits\ for\ candidates|polo\ credit\ benefit\ for\ executives|polo\ credit\ benefits\ for\ executives|polo\ credit\ benefit\ bonus|polo\ credit\ benefits\ bonus|polo\ credit\ benefit\ grant|polo\ credit\ benefits\ grant|polo\ credit\ benefit\ points|polo\ credit\ benefits\ points|polo\ credit\ benefit\ reward|polo\ credit\ benefits\ reward|polo\ credit\ benefit\ coverage|polo\ credit\ benefits\ coverage|polo\ credit\ benefit\ fund|polo\ credit\ benefits\ fund|polo\ credit\ benefit\ support|polo\ credit\ benefits\ support|additional\ polo\ credit\ benefit|additional\ polo\ credit\ benefits|extra\ polo\ credit\ benefit|extra\ polo\ credit\ benefits|polo\ credit\ benefit\ \$400|polo\ credit\ benefits\ \$400|polo\ credit\ benefit\ \$600|polo\ credit\ benefits\ \$600|polo\ credit\ benefit\ \$800|polo\ credit\ benefits\ \$800|polo\ credit\ benefit\ \$900|polo\ credit\ benefits\ \$900|polo\ credit\ benefit\ of\ \$900|polo\ credit\ benefits\ of\ \$900|polo\ credit\ benefit\ worth\ \$900|polo\ credit\ benefits\ worth\ \$900|polo\ credit\ benefit\ up\ to\ \$900|polo\ credit\ benefits\ up\ to\ \$900|polo\ credit\ benefit\ for\ moms|polo\ credit\ benefits\ for\ moms|polo\ credit\ benefit\ for\ mothers|polo\ credit\ benefits\ for\ mothers|polo\ credit\ benefit\ for\ kids|polo\ credit\ benefits\ for\ kids|polo\ credit\ benefit\ for\ children|polo\ credit\ benefits\ for\ children|polo\ credit\ benefit\ for\ seniors|polo\ credit\ benefits\ for\ seniors|polo\ credit\ benefit\ for\ retirees|polo\ credit\ benefits\ for\ retirees|polo\ credit\ benefit\ for\ veterans|polo\ credit\ benefits\ for\ veterans|polo\ credit\ benefit\ for\ spouses|polo\ credit\ benefits\ for\ spouses|polo\ credit\ benefit\ for\ partners|polo\ credit\ benefits\ for\ partners|polo\ credit\ benefit\ for\ families|polo\ credit\ benefits\ for\ families|polo\ credit\ benefit\ for\ dependents|polo\ credit\ benefits\ for\ dependents|polo\ credit\ benefit\ card|polo\ credit\ benefits\ card|polo\ credit\ benefit\ pass|polo\ credit\ benefits\ pass|polo\ credit\ benefit\ access|polo\ credit\ benefits\ access|polo\ credit\ benefit\ entry|polo\ credit\ benefits\ entry|polo\ credit\ benefit\ \$1000|polo\ credit\ benefits\ \$1000|polo\ credit\ benefit\ worth\ \$1000|polo\ credit\ benefits\ worth\ \$1000|polo\ credit\ benefit\ up\ to\ \$1000|polo\ credit\ benefits\ up\ to\ \$1000|polo\ credit\ benefit\ \$125|polo\ credit\ benefits\ \$125|polo\ credit\ benefit\ \$175|polo\ credit\ benefits\ \$175|polo\ credit\ benefit\ for\ grandparents|polo\ credit\ benefits\ for\ grandparents|polo\ credit\ benefit\ for\ toddlers|polo\ credit\ benefits\ for\ toddlers|polo\ credit\ benefit\ for\ infants|polo\ credit\ benefits\ for\ infants|polo\ credit\ benefit\ for\ babies|polo\ credit\ benefits\ for\ babies|polo\ credit\ benefit\ for\ teens|polo\ credit\ benefits\ for\ teens|polo\ credit\ benefit\ for\ teenagers|polo\ credit\ benefits\ for\ teenagers|polo\ credit\ benefit\ for\ adults|polo\ credit\ benefits\ for\ adults|polo\ credit\ benefit\ for\ women|polo\ credit\ benefits\ for\ women|polo\ credit\ benefit\ for\ men|polo\ credit\ benefits\ for\ men|polo\ credit\ benefit\ for\ girls|polo\ credit\ benefits\ for\ girls|polo\ credit\ benefit\ for\ boys|polo\ credit\ benefits\ for\ boys|polo\ credit\ benefit\ ticket|polo\ credit\ benefits\ ticket|polo\ credit\ benefits\ voucher|polo\ credit\ benefit\ membership|polo\ credit\ benefits\ membership|polo\ credit\ benefit\ subscription|polo\ credit\ benefits\ subscription|polo\ credit\ benefit\ \$1500|polo\ credit\ benefits\ \$1500|polo\ credit\ benefit\ worth\ \$1500|polo\ credit\ benefits\ worth\ \$1500|polo\ credit\ benefit\ up\ to\ \$1500|polo\ credit\ benefits\ up\ to\ \$1500|polo\ credit\ benefit\ \$225|polo\ credit\ benefits\ \$225|polo\ credit\ benefit\ \$275|polo\ credit\ benefits\ \$275|polo\ credit\ benefit\ is\ included|polo\ credit\ benefits\ are\ included|polo\ credit\ benefit\ is\ provided|polo\ credit\ benefits\ are\ provided|polo\ credit\ benefit\ \-\ included|polo\ credit\ benefits\ \-\ included|polo\ credit\ benefit\ \-\ provided|polo\ credit\ benefits\ \-\ provided|a\ monthly\ polo\ credit\ benefit|a\ monthly\ polo\ credit\ benefits|the\ monthly\ polo\ credit\ benefit|polo\ credit\ benefit\ per\ month|polo\ credit\ benefits\ per\ month|polo\ credit\ benefit\ per\ year|polo\ credit\ benefits\ per\ year|polo\ credit\ benefit\ \(worth\ \$100\)|polo\ credit\ benefits\ \(worth\ \$100\)|polo\ credit\ benefit\ \&\ more|polo\ credit\ benefits\ \&\ more|polo\ credit\ benefit\ from\ day\ one|polo\ credit\ benefits\ from\ day\ one|polo\ credit\ benefit\ for\ every\ employee|polo\ credit\ benefits\ for\ every\ employee|polo\ credit\ benefit\ for\ each\ employee|polo\ credit\ benefits\ for\ each\ employee|polo\ credit\ benefit\ for\ every\ worker|polo\ credit\ benefits\ for\ every\ worker|polo\ credit\ benefit\ for\ each\ worker|polo\ credit\ benefits\ for\ each\ worker|polo\ credit\ benefit\ for\ employee|polo\ credit\ benefits\ for\ employee|polo\ credit\ benefit\ for\ worker|polo\ credit\ benefits\ for\ worker|polo\ credit\ benefit\ for\ all\ the\ staff|polo\ credit\ benefits\ for\ all\ the\ staff|polo\ credit\ benefit\ for\ all\ the\ employees|polo\ credit\ benefits\ for\ all\ the\ employees|polo\ credit\ benefit\ perks|polo\ credit\ benefits\ perks|polo\ credit\ benefit\ weekly|polo\ credit\ benefits\ weekly|polo\ credit\ benefit\ \$700|polo\ credit\ benefits\ \$700|polo\ credit\ benefit\ \$500|polo\ credit\ benefits\ \$500|polo\ credit\ benefit\ worth\ \$950|polo\ credit\ benefits\ worth\ \$950|polo\ credit\ benefit\ worth\ \$700|polo\ credit\ benefits\ worth\ \$700|polo\ credit\ benefit\ up\ to\ \$700|polo\ credit\ benefits\ up\ to\ \$700|polo\ credit\ benefit\ for\ sons|polo\ credit\ benefits\ for\ sons|polo\ credit\ benefit\ for\ daughters|polo\ credit\ benefits\ for\ daughters|polo\ credit\ benefit\ for\ siblings|polo\ credit\ benefits\ for\ siblings|polo\ credit\ benefit\ for\ brothers|polo\ credit\ benefits\ for\ brothers|polo\ credit\ benefit\ for\ sisters|polo\ credit\ benefits\ for\ sisters|polo\ credit\ benefit\ for\ husbands|polo\ credit\ benefits\ for\ husbands|polo\ credit\ benefit\ for\ wives|polo\ credit\ benefits\ for\ wives|polo\ credit\ benefit\ for\ grandchildren|polo\ credit\ benefits\ for\ grandchildren|polo\ credit\ benefit\ for\ nieces|polo\ credit\ benefits\ for\ nieces|polo\ credit\ benefit\ for\ nephews|polo\ credit\ benefits\ for\ nephews|polo\ credit\ benefit\ for\ uncles|polo\ credit\ benefits\ for\ uncles|polo\ credit\ benefit\ for\ aunts|polo\ credit\ benefits\ for\ aunts|polo\ credit\ benefit\ for\ cousins|polo\ credit\ benefits\ for\ cousins|polo\ credit\ benefit\ wallet|polo\ credit\ benefits\ wallet|polo\ credit\ benefit\ gift|polo\ credit\ benefits\ gift|polo\ credit\ benefit\ coupon|polo\ credit\ benefits\ coupon|polo\ credit\ benefit\ deal|polo\ credit\ benefits\ deal|polo\ credit\ benefit\ credit\ card|polo\ credit\ benefits\ credit\ card|polo\ credit\ benefit\ gift\ card|polo\ credit\ benefits\ gift\ card|polo\ credit\ benefit\ \$2000|polo\ credit\ benefits\ \$2000|polo\ credit\ benefit\ worth\ \$2000|polo\ credit\ benefits\ worth\ \$2000|polo\ credit\ benefit\ up\ to\ \$2000|polo\ credit\ benefits\ up\ to\ \$2000|polo\ credit\ benefit\ \$325|polo\ credit\ benefits\ \$325|polo\ credit\ benefit\ \$375|polo\ credit\ benefits\ \$375|polo\ credit\ benefit…|polo\ credit\ benefits…|polo\ credit\ benefit\ …|polo\ credit\ benefits\ …|polo\ credit\ benefit\-|polo\ credit\ benefits\-|polo\ credit\ benefit\ \-|polo\ credit\ benefits\ \-|polo\ credit\ benefit–|polo\ credit\ benefits–|polo\ credit\ benefit—|polo\ credit\ benefits—|polo\ credit\ benefit\ wallet\ for\ employees|polo\ credit\ benefits\ wallet\ for\ employees|polo\ credit\ benefit\ wallet\ for\ staff|polo\ credit\ benefits\ wallet\ for\ staff|polo\ credit\ benefit\ for\ in\-laws|polo\ credit\ benefits\ for\ in\-laws|polo\ credit\ benefit\ for\ stepchildren|polo\ credit\ benefits\ for\ stepchildren|polo\ credit\ benefit\ for\ stepkids|polo\ credit\ benefits\ for\ stepkids|polo\ credit\ benefit\ for\ foster\ children|polo\ credit\ benefits\ for\ foster\ children|polo\ credit\ benefit\ for\ adopted\ children|polo\ credit\ benefits\ for\ adopted\ children|polo\ credit\ benefit\ for\ godchildren|polo\ credit\ benefits\ for\ godchildren|polo\ credit\ benefit\ for\ grandsons|polo\ credit\ benefits\ for\ grandsons|polo\ credit\ benefit\ for\ granddaughters|polo\ credit\ benefits\ for\ granddaughters|polo\ credit\ benefit\ for\ great\-grandchildren|polo\ credit\ benefits\ for\ great\-grandchildren|polo\ credit\ benefit\ for\ parents\-in\-law|polo\ credit\ benefits\ for\ parents\-in\-law|polo\ credit\ benefit\ for\ mothers\-in\-law|polo\ credit\ benefits\ for\ mothers\-in\-law|polo\ credit\ benefit\ for\ fathers\-in\-law|polo\ credit\ benefits\ for\ fathers\-in\-law|polo\ credit\ benefit\ for\ sisters\-in\-law|polo\ credit\ benefits\ for\ sisters\-in\-law|polo\ credit\ benefit\ for\ brothers\-in\-law|polo\ credit\ benefits\ for\ brothers\-in\-law|polo\ credit\ benefit\ check|polo\ credit\ benefits\ check|polo\ credit\ benefit\ payout|polo\ credit\ benefits\ payout|polo\ credit\ benefit\ app|polo\ credit\ benefits\ app|polo\ credit\ benefit\ portal|polo\ credit\ benefits\ portal|polo\ credit\ benefit\ account|polo\ credit\ benefits\ account|polo\ credit\ benefit\ balance|polo\ credit\ benefits\ balance|polo\ credit\ benefit\ \$2500|polo\ credit\ benefits\ \$2500|polo\ credit\ benefit\ worth\ \$2500|polo\ credit\ benefits\ worth\ \$2500|polo\ credit\ benefit\ up\ to\ \$2500|polo\ credit\ benefits\ up\ to\ \$2500|polo\ credit\ benefit\ \$100|polo\ credit\ benefits\ \$100|polo\ credit\ benefit\ \$425|polo\ credit\ benefits\ \$425|polo\ credit\ benefit\ \$475|polo\ credit\ benefits\ \$475|polo\ credit\ benefit\ each\ month|polo\ credit\ benefits\ each\ month|polo\ credit\ benefit\ every\ month|polo\ credit\ benefits\ every\ month|polo\ credit\ benefit\ each\ year|polo\ credit\ benefits\ each\ year|polo\ credit\ benefit\ every\ year|polo\ credit\ benefits\ every\ year|polo\ credit\ benefit\ each\ week|polo\ credit\ benefits\ each\ week|polo\ credit\ benefit\ every\ week|polo\ credit\ benefits\ every\ week|polo\ credit\ benefit\ each\ day|polo\ credit\ benefits\ each\ day|polo\ credit\ benefit\ every\ day|polo\ credit\ benefits\ every\ day|polo\ credit\ benefit\ per\ week|polo\ credit\ benefits\ per\ week|polo\ credit\ benefit\ per\ day|polo\ credit\ benefits\ per\ day|polo\ credit\ benefit;|polo\ credit\ benefits;|polo\ credit\ benefit,|polo\ credit\ benefits,|polo\ credit\ benefit\ check\ for\ employees|polo\ credit\ benefits\ check\ for\ employees|polo\ credit\ benefit\ account\ for\ staff|polo\ credit\ benefits\ account\ for\ staff|free\ polo\ credit\ benefits\ for\ all\ staff|free\ polo\ credit\ benefit\ for\ all\ employees|free\ polo\ credit\ benefits\ for\ all\ employees|free\ polo\ credit\ benefits\ for\ team|free\ polo\ credit\ benefit\ for\ volunteers|free\ polo\ credit\ benefits\ for\ volunteers|free\ polo\ credit\ benefit\ for\ workers|free\ polo\ credit\ benefits\ for\ workers|free\ polo\ credit\ benefit\ for\ everyone|free\ polo\ credit\ benefits\ for\ everyone|free\ polo\ credit\ benefit\ for\ team\ members|free\ polo\ credit\ benefits\ for\ team\ members|free\ polo\ credit\ benefit\ for\ colleagues|free\ polo\ credit\ benefits\ for\ colleagues|includes\ polo\ credit\ benefit\ for\ staff|includes\ polo\ credit\ benefits\ for\ staff|includes\ polo\ credit\ benefit\ for\ employees|includes\ polo\ credit\ benefits\ for\ employees|includes\ polo\ credit\ benefit\ for\ all\ staff|includes\ polo\ credit\ benefits\ for\ all\ staff|includes\ polo\ credit\ benefit\ for\ all\ employees|includes\ polo\ credit\ benefits\ for\ all\ employees|includes\ polo\ credit\ benefit\ for\ team|includes\ polo\ credit\ benefits\ for\ team|includes\ polo\ credit\ benefit\ for\ volunteers|includes\ polo\ credit\ benefits\ for\ volunteers|includes\ polo\ credit\ benefit\ for\ workers|includes\ polo\ credit\ benefits\ for\ workers|includes\ polo\ credit\ benefit\ for\ everyone|includes\ polo\ credit\ benefits\ for\ everyone|includes\ polo\ credit\ benefit\ for\ team\ members|includes\ polo\ credit\ benefits\ for\ team\ members|includes\ polo\ credit\ benefit\ for\ colleagues|includes\ polo\ credit\ benefits\ for\ colleagues|with\ polo\ credit\ benefit\ for\ staff|with\ polo\ credit\ benefits\ for\ staff|with\ polo\ credit\ benefit\ for\ employees|with\ polo\ credit\ benefits\ for\ employees|with\ polo\ credit\ benefit\ for\ all\ staff|with\ polo\ credit\ benefits\ for\ all\ staff|with\ polo\ credit\ benefit\ for\ all\ employees|with\ polo\ credit\ benefits\ for\ all\ employees|with\ polo\ credit\ benefit\ for\ team|with\ polo\ credit\ benefits\ for\ team|with\ polo\ credit\ benefit\ for\ volunteers|with\ polo\ credit\ benefits\ for\ volunteers|with\ polo\ credit\ benefit\ for\ workers|with\ polo\ credit\ benefits\ for\ workers|with\ polo\ credit\ benefit\ for\ everyone|with\ polo\ credit\ benefits\ for\ everyone|with\ polo\ credit\ benefit\ for\ team\ members|with\ polo\ credit\ benefits\ for\ team\ members|with\ polo\ credit\ benefit\ for\ colleagues|with\ polo\ credit\ benefits\ for\ colleagues|our\ polo\ credit\ benefits\ for\ employees|our\ polo\ credit\ benefit\ for\ all\ staff|our\ polo\ credit\ benefits\ for\ all\ staff|our\ polo\ credit\ benefit\ for\ all\ employees|our\ polo\ credit\ benefits\ for\ all\ employees|our\ polo\ credit\ benefits\ for\ team|our\ polo\ credit\ benefit\ for\ volunteers|our\ polo\ credit\ benefits\ for\ volunteers|our\ polo\ credit\ benefit\ for\ workers|our\ polo\ credit\ benefits\ for\ workers|our\ polo\ credit\ benefit\ for\ everyone|our\ polo\ credit\ benefits\ for\ everyone|our\ polo\ credit\ benefit\ for\ team\ members|our\ polo\ credit\ benefits\ for\ team\ members|our\ polo\ credit\ benefit\ for\ colleagues|our\ polo\ credit\ benefits\ for\ colleagues|your\ polo\ credit\ benefits\ for\ staff|your\ polo\ credit\ benefit\ for\ employees|your\ polo\ credit\ benefits\ for\ employees|your\ polo\ credit\ benefit\ for\ all\ staff|your\ polo\ credit\ benefits\ for\ all\ staff|your\ polo\ credit\ benefit\ for\ all\ employees|your\ polo\ credit\ benefits\ for\ all\ employees|your\ polo\ credit\ benefit\ for\ team|your\ polo\ credit\ benefits\ for\ team|your\ polo\ credit\ benefit\ for\ volunteers|your\ polo\ credit\ benefits\ for\ volunteers|your\ polo\ credit\ benefit\ for\ workers|your\ polo\ credit\ benefits\ for\ workers|your\ polo\ credit\ benefit\ for\ everyone|your\ polo\ credit\ benefits\ for\ everyone|your\ polo\ credit\ benefit\ for\ team\ members|your\ polo\ credit\ benefits\ for\ team\ members|your\ polo\ credit\ benefit\ for\ colleagues|your\ polo\ credit\ benefits\ for\ colleagues|polo\ credit\ benefit\ for\ widows|polo\ credit\ benefits\ for\ widows|polo\ credit\ benefit\ for\ widowers|polo\ credit\ benefits\ for\ widowers|polo\ credit\ benefit\ for\ orphans|polo\ credit\ benefits\ for\ orphans|polo\ credit\ benefit\ for\ foster\ parents|polo\ credit\ benefits\ for\ foster\ parents|polo\ credit\ benefit\ for\ single\ parents|polo\ credit\ benefits\ for\ single\ parents|polo\ credit\ benefit\ for\ new\ parents|polo\ credit\ benefits\ for\ new\ parents|polo\ credit\ benefit\ for\ expecting\ mothers|polo\ credit\ benefits\ for\ expecting\ mothers|polo\ credit\ benefit\ for\ pregnant\ women|polo\ credit\ benefits\ for\ pregnant\ women|polo\ credit\ benefit\ helpline|polo\ credit\ benefits\ helpline|polo\ credit\ benefit\ hotline|polo\ credit\ benefits\ hotline|polo\ credit\ benefit\ center|polo\ credit\ benefits\ center|polo\ credit\ benefit\ centre|polo\ credit\ benefits\ centre|polo\ credit\ benefit\ office|polo\ credit\ benefits\ office|polo\ credit\ benefit\ desk|polo\ credit\ benefits\ desk|polo\ credit\ benefit\ line|polo\ credit\ benefits\ line|polo\ credit\ benefit\ \$3000|polo\ credit\ benefits\ \$3000|polo\ credit\ benefit\ worth\ \$3000|polo\ credit\ benefits\ worth\ \$3000|polo\ credit\ benefit\ up\ to\ \$3000|polo\ credit\ benefits\ up\ to\ \$3000|polo\ credit\ benefit\ \$525|polo\ credit\ benefits\ \$525|polo\ credit\ benefit\ \$575|polo\ credit\ benefits\ \$575|polo\ credit\ benefit\ twice\ a\ month|polo\ credit\ benefits\ twice\ a\ month|polo\ credit\ benefit\ twice\ a\ year|polo\ credit\ benefits\ twice\ a\ year|polo\ credit\ benefit\ once\ a\ month|polo\ credit\ benefits\ once\ a\ month|polo\ credit\ benefit\ once\ a\ year|polo\ credit\ benefits\ once\ a\ year|polo\ credit\ benefit\.\.|polo\ credit\ benefits\.\.|free\ polo\-credit\ benefit|free\ polo\-credit\ benefits|includes\ polo\-credit\ benefit|includes\ polo\-credit\ benefits|with\ polo\-credit\ benefit|with\ polo\-credit\ benefits|our\ polo\-credit\ benefit|our\ polo\-credit\ benefits|your\ polo\-credit\ benefit|your\ polo\-credit\ benefits|a\ polo\-credit\ benefits|the\ polo\-credit\ benefit|monthly\ polo\-credit\ benefit|monthly\ polo\-credit\ benefits|annual\ polo\-credit\ benefit|annual\ polo\-credit\ benefits|generous\ polo\-credit\ benefit|generous\ polo\-credit\ benefits|paid\ polo\-credit\ benefit|paid\ polo\-credit\ benefits|polo\-credit\ benefits\ for\ employees|polo\-credit\ benefits\ for\ all\ staff|polo\-credit\ benefits\ for\ all\ employees|polo\-credit\ benefits\ for\ team|polo\-credit\ benefit\ for\ volunteers|polo\-credit\ benefits\ for\ volunteers|polo\-credit\ benefit\ for\ workers|polo\-credit\ benefits\ for\ workers|polo\-credit\ benefit\ for\ everyone|polo\-credit\ benefits\ for\ everyone|polo\-credit\ benefit\ for\ team\ members|polo\-credit\ benefits\ for\ team\ members|polo\-credit\ benefit\ for\ colleagues|polo\-credit\ benefits\ for\ colleagues|polo\-credit\ benefit\ for\ contractors|polo\-credit\ benefits\ for\ contractors|polo\-credit\ benefit\ for\ interns|polo\-credit\ benefits\ for\ interns|polo\-credit\ benefit\ package|polo\-credit\ benefits\ package|polo\-credit\ benefit\ scheme|polo\-credit\ benefits\ scheme|polo\-credit\ benefit\ policy|polo\-credit\ benefits\ policy|polo\-credit\ benefit\ perk|polo\-credit\ benefits\ perk|polo\-credit\ benefit\ options|polo\-credit\ benefits\ options|polo\ credit\ benefit\ \$3500|polo\ credit\ benefits\ \$3500|polo\ credit\ benefit\ worth\ \$3500|polo\ credit\ benefits\ worth\ \$3500|polo\ credit\ benefit\ up\ to\ \$3500|polo\ credit\ benefits\ up\ to\ \$3500|polo\ credit\ benefit\ \$625|polo\ credit\ benefits\ \$625|polo\ credit\ benefit\ \$675|polo\ credit\ benefits\ \$675|polo\ credit\ benefit\ for\ stepparents|polo\ credit\ benefits\ for\ stepparents|polo\ credit\ benefit\ for\ stepmothers|polo\ credit\ benefits\ for\ stepmothers|polo\ credit\ benefit\ for\ stepfathers|polo\ credit\ benefits\ for\ stepfathers|polo\ credit\ benefit\ for\ godparents|polo\ credit\ benefits\ for\ godparents|polo\ credit\ benefit\ for\ godmothers|polo\ credit\ benefits\ for\ godmothers|polo\ credit\ benefit\ for\ godfathers|polo\ credit\ benefits\ for\ godfathers|polo\ credit\ benefit\ for\ boyfriends|polo\ credit\ benefits\ for\ boyfriends|polo\ credit\ benefit\ for\ girlfriends|polo\ credit\ benefits\ for\ girlfriends|polo\ credit\ benefit\ marketplace|polo\ credit\ benefits\ marketplace|polo\ credit\ benefit\ store|polo\ credit\ benefits\ store|polo\ credit\ benefit\ shop|polo\ credit\ benefits\ shop|polo\ credit\ benefit\ catalog|polo\ credit\ benefits\ catalog|polo\ credit\ benefit\ catalogue|polo\ credit\ benefits\ catalogue|polo\ credit\ benefit\ directory|polo\ credit\ benefits\ directory|polo\ credit\ benefit\ guide|polo\ credit\ benefits\ guide|polo\ credit\ benefit\ handbook|polo\ credit\ benefits\ handbook|polo\ credit\ benefit\ every\ other\ month|polo\ credit\ benefits\ every\ other\ month|polo\ credit\ benefit\ every\ other\ year|polo\ credit\ benefits\ every\ other\ year|polo\ credit\ benefit\ every\ other\ week|polo\ credit\ benefits\ every\ other\ week|polo\ credit\ benefit\ twice\ weekly|polo\ credit\ benefits\ twice\ weekly|polo\ credit\ benefit\ twice\ monthly|polo\ credit\ benefits\ twice\ monthly|polo\ credit\ benefit\ twice\ yearly|polo\ credit\ benefits\ twice\ yearly|polo\ credit\ benefit\ once\ weekly|polo\ credit\ benefits\ once\ weekly|polo\ credit\ benefits\.\.\.|"polo\ credit\ benefit"|"polo\ credit\ benefits"|'polo\ credit\ benefit'|'polo\ credit\ benefits'|“polo\ credit\ benefit”|“polo\ credit\ benefits”|‘polo\ credit\ benefit’|‘polo\ credit\ benefits’|\[polo\ credit\ benefit\]|\[polo\ credit\ benefits\]|\{polo\ credit\ benefit\}|\{polo\ credit\ benefits\}|«polo\ credit\ benefit»|«polo\ credit\ benefits»|\(polo\ credit\ benefit|\(polo\ credit\ benefits|\[polo\ credit\ benefit|\[polo\ credit\ benefits|polo​\ credit\ benefit|polo​\ credit\ benefits|polo\ credit\ bene​fit|polo\ credit\ bene​fits|polo‌\ credit\ benefit|polo‌\ credit\ benefits|polo\ credit\ bene‌fit|polo\ credit\ bene‌fits|polo‍\ credit\ benefit|polo‍\ credit\ benefits|polo\ credit\ bene‍fit|polo\ credit\ bene‍fits|polo­\ credit\ benefit|polo­\ credit\ benefits|polo\ credit\ bene­fit|polo\ credit\ bene­fits|polo⁠\ credit\ benefit|polo⁠\ credit\ benefits|polo\ credit\ bene⁠fit|polo\ credit\ bene⁠fits|polo﻿\ credit\ benefit|polo﻿\ credit\ benefits|polo\ credit\ bene﻿fit|polo\ credit\ bene﻿fits|polo\ credit\ benefit\ \&\ perks|polo\ credit\ benefits\ \&\ perks|polo\ credit\ benefit\ \+\ perks|polo\ credit\ benefits\ \+\ perks|polo\ credit\ benefit\ \&\ benefits|polo\ credit\ benefits\ \&\ benefits|polo\ credit\ benefit\ \+\ benefits|polo\ credit\ benefits\ \+\ benefits|polo\ credit\ benefit\ \&\ extras|polo\ credit\ benefits\ \&\ extras|polo\ credit\ benefit\ \+\ extras|polo\ credit\ benefits\ \+\ extras|plus\ polo\ credit\ benefit|plus\ polo\ credit\ benefits|plus\ polo\ credit\ benefit\ program|plus\ polo\ credit\ benefits\ program|also\ polo\ credit\ benefit|also\ polo\ credit\ benefits|also\ polo\ credit\ benefit\ program|also\ polo\ credit\ benefits\ program|our\ polo\ credit\ benefit\ scheme|our\ polo\ credit\ benefits\ scheme|our\ polo\ credit\ benefit\ perk|our\ polo\ credit\ benefits\ perk|your\ polo\ credit\ benefits\ program|your\ polo\ credit\ benefits\ plan|your\ polo\ credit\ benefit\ package|your\ polo\ credit\ benefits\ package|your\ polo\ credit\ benefit\ scheme|your\ polo\ credit\ benefits\ scheme|your\ polo\ credit\ benefit\ perk|your\ polo\ credit\ benefits\ perk|the\ polo\ credit\ benefits\ program|the\ polo\ credit\ benefits\ scheme|the\ polo\ credit\ benefits\ perk|a\ polo\ credit\ benefits\ scheme|a\ polo\ credit\ benefits\ perk|free\ polo\ credit\ benefit\ package|free\ polo\ credit\ benefits\ package|free\ polo\ credit\ benefit\ scheme|free\ polo\ credit\ benefits\ scheme|free\ polo\ credit\ benefit\ perk|free\ polo\ credit\ benefits\ perk|staff\ polo\ credit\ benefits\ program|staff\ polo\ credit\ benefit\ plan|staff\ polo\ credit\ benefits\ plan|staff\ polo\ credit\ benefit\ package|staff\ polo\ credit\ benefits\ package|staff\ polo\ credit\ benefit\ scheme|staff\ polo\ credit\ benefits\ scheme|staff\ polo\ credit\ benefit\ perk|staff\ polo\ credit\ benefits\ perk|employee\ polo\ credit\ benefits\ plan|employee\ polo\ credit\ benefit\ package|employee\ polo\ credit\ benefits\ package|employee\ polo\ credit\ benefit\ scheme|employee\ polo\ credit\ benefits\ scheme|employee\ polo\ credit\ benefit\ perk|employee\ polo\ credit\ benefits\ perk|monthly\ polo\ credit\ benefit\ scheme|monthly\ polo\ credit\ benefits\ scheme|monthly\ polo\ credit\ benefit\ perk|monthly\ polo\ credit\ benefits\ perk|annual\ polo\ credit\ benefits\ program|annual\ polo\ credit\ benefits\ plan|annual\ polo\ credit\ benefits\ package|annual\ polo\ credit\ benefit\ scheme|annual\ polo\ credit\ benefits\ scheme|annual\ polo\ credit\ benefit\ perk|annual\ polo\ credit\ benefits\ perk|generous\ polo\ credit\ benefits\ plan|generous\ polo\ credit\ benefits\ package|generous\ polo\ credit\ benefit\ scheme|generous\ polo\ credit\ benefits\ scheme|generous\ polo\ credit\ benefit\ perk|generous\ polo\ credit\ benefits\ perk|paid\ polo\ credit\ benefit\ program|paid\ polo\ credit\ benefits\ program|paid\ polo\ credit\ benefit\ plan|paid\ polo\ credit\ benefits\ plan|paid\ polo\ credit\ benefit\ package|paid\ polo\ credit\ benefits\ package|paid\ polo\ credit\ benefit\ scheme|paid\ polo\ credit\ benefits\ scheme|paid\ polo\ credit\ benefit\ perk|paid\ polo\ credit\ benefits\ perk|includes\ polo\ credit\ benefits\ program|includes\ polo\ credit\ benefit\ plan|includes\ polo\ credit\ benefits\ plan|includes\ polo\ credit\ benefit\ package|includes\ polo\ credit\ benefits\ package|includes\ polo\ credit\ benefit\ scheme|includes\ polo\ credit\ benefits\ scheme|includes\ polo\ credit\ benefit\ perk|includes\ polo\ credit\ benefits\ perk|with\ polo\ credit\ benefit\ program|with\ polo\ credit\ benefits\ program|with\ polo\ credit\ benefit\ plan|with\ polo\ credit\ benefits\ plan|with\ polo\ credit\ benefit\ package|with\ polo\ credit\ benefits\ package|with\ polo\ credit\ benefit\ scheme|with\ polo\ credit\ benefits\ scheme|with\ polo\ credit\ benefit\ perk|with\ polo\ credit\ benefits\ perk|polo\ credit\ benefit\ for\ fiances|polo\ credit\ benefits\ for\ fiances|polo\ credit\ benefit\ for\ fiancees|polo\ credit\ benefits\ for\ fiancees|polo\ credit\ benefit\ for\ roommates|polo\ credit\ benefits\ for\ roommates|polo\ credit\ benefit\ for\ housemates|polo\ credit\ benefits\ for\ housemates|polo\ credit\ benefit\ for\ neighbors|polo\ credit\ benefits\ for\ neighbors|polo\ credit\ benefit\ for\ neighbours|polo\ credit\ benefits\ for\ neighbours|polo\ credit\ benefit\ for\ guests|polo\ credit\ benefits\ for\ guests|polo\ credit\ benefit\ for\ visitors|polo\ credit\ benefits\ for\ visitors|polo\ credit\ benefit\ lounge|polo\ credit\ benefits\ lounge|polo\ credit\ benefit\ room|polo\ credit\ benefits\ room|polo\ credit\ benefit\ space|polo\ credit\ benefits\ space|polo\ credit\ benefit\ area|polo\ credit\ benefits\ area|polo\ credit\ benefit\ zone|polo\ credit\ benefits\ zone|polo\ credit\ benefit\ corner|polo\ credit\ benefits\ corner|polo\ credit\ benefit\ hub|polo\ credit\ benefits\ hub|polo\ credit\ benefit\ club|polo\ credit\ benefits\ club|polo\ credit\ benefit\ \$4000|polo\ credit\ benefits\ \$4000|polo\ credit\ benefit\ worth\ \$4000|polo\ credit\ benefits\ worth\ \$4000|polo\ credit\ benefit\ up\ to\ \$4000|polo\ credit\ benefits\ up\ to\ \$4000|polo\ credit\ benefit\ \$725|polo\ credit\ benefits\ \$725|polo\ credit\ benefit\ \$775|polo\ credit\ benefits\ \$775|polo\ credit\ benefit\ every\ fortnight|polo\ credit\ benefits\ every\ fortnight|polo\ credit\ benefit\ fortnightly|polo\ credit\ benefits\ fortnightly|polo\ credit\ benefit\ biweekly|polo\ credit\ benefits\ biweekly|polo\ credit\ benefit\ every\ two\ weeks|polo\ credit\ benefits\ every\ two\ weeks|polo\ credit\ benefit\ every\ two\ months|polo\ credit\ benefits\ every\ two\ months|polo\ credit\ benefit\~|polo\ credit\ benefits\~|polo\ credit\ benefit\*|polo\ credit\ benefits\*|polo\ credit\ benefit\ for\ landlords|polo\ credit\ benefits\ for\ landlords|polo\ credit\ benefit\ for\ landladies|polo\ credit\ benefits\ for\ landladies|polo\ credit\ benefit\ for\ tenants|polo\ credit\ benefits\ for\ tenants|polo\ credit\ benefit\ for\ renters|polo\ credit\ benefits\ for\ renters|polo\ credit\ benefit\ for\ homeowners|polo\ credit\ benefits\ for\ homeowners|polo\ credit\ benefit\ for\ residents|polo\ credit\ benefits\ for\ residents|polo\ credit\ benefit\ for\ occupants|polo\ credit\ benefits\ for\ occupants|polo\ credit\ benefit\ for\ dwellers|polo\ credit\ benefits\ for\ dwellers|polo\ credit\ benefit\ for\ lodgers|polo\ credit\ benefits\ for\ lodgers|polo\ credit\ benefit\ for\ boarders|polo\ credit\ benefits\ for\ boarders|polo\ credit\ benefit\ arena|polo\ credit\ benefits\ arena|polo\ credit\ benefit\ stadium|polo\ credit\ benefits\ stadium|polo\ credit\ benefit\ venue|polo\ credit\ benefits\ venue|polo\ credit\ benefit\ campus|polo\ credit\ benefits\ campus|polo\ credit\ benefit\ facility|polo\ credit\ benefits\ facility|polo\ credit\ benefit\ complex|polo\ credit\ benefits\ complex|polo\ credit\ benefit\ pavilion|polo\ credit\ benefits\ pavilion|polo\ credit\ benefit\ terrace|polo\ credit\ benefits\ terrace|polo\ credit\ benefit\ balcony|polo\ credit\ benefits\ balcony|polo\ credit\ benefit\ deck|polo\ credit\ benefits\ deck|polo\ credit\ benefit\ patio|polo\ credit\ benefits\ patio|polo\ credit\ benefit\ \$4500|polo\ credit\ benefits\ \$4500|polo\ credit\ benefit\ worth\ \$4500|polo\ credit\ benefits\ worth\ \$4500|polo\ credit\ benefit\ up\ to\ \$4500|polo\ credit\ benefits\ up\ to\ \$4500|polo\ credit\ benefit\ \$825|polo\ credit\ benefits\ \$825|polo\ credit\ benefit\ \$875|polo\ credit\ benefits\ \$875|polo\ credit\ benefit\ each\ quarter|polo\ credit\ benefits\ each\ quarter|polo\ credit\ benefit\ per\ quarter|polo\ credit\ benefits\ per\ quarter|polo\ credit\ benefit\ every\ semester|polo\ credit\ benefits\ every\ semester|polo\ credit\ benefit\ each\ semester|polo\ credit\ benefits\ each\ semester|polo\ credit\ benefit\ per\ semester|polo\ credit\ benefits\ per\ semester|polo\ credit\ benefit\ every\ trimester|polo\ credit\ benefits\ every\ trimester|polo\ credit\ benefit\^|polo\ credit\ benefits\^|polo\ credit\ benefit\#|polo\ credit\ benefits\#|polo\ credit\ benefit@|polo\ credit\ benefits@|•polo\ credit\ benefit|•polo\ credit\ benefits|\*\ polo\ credit\ benefit|\*\ polo\ credit\ benefits|>\ polo\ credit\ benefit|>\ polo\ credit\ benefits|—\ polo\ credit\ benefit|—\ polo\ credit\ benefits|–\ polo\ credit\ benefit|–\ polo\ credit\ benefits|enjoy\ polo\ credit\ benefit|enjoy\ polo\ credit\ benefits|enjoy\ polo\ credit\ benefit\ program|enjoy\ polo\ credit\ benefits\ program|get\ polo\ credit\ benefit|get\ polo\ credit\ benefits|get\ polo\ credit\ benefit\ program|get\ polo\ credit\ benefits\ program|receive\ polo\ credit\ benefit|receive\ polo\ credit\ benefits|receive\ polo\ credit\ benefit\ program|receive\ polo\ credit\ benefits\ program|offering\ polo\ credit\ benefit|offering\ polo\ credit\ benefits|offering\ polo\ credit\ benefit\ program|offering\ polo\ credit\ benefits\ program|providing\ polo\ credit\ benefit|providing\ polo\ credit\ benefits|providing\ polo\ credit\ benefit\ program|providing\ polo\ credit\ benefits\ program|featuring\ polo\ credit\ benefit|featuring\ polo\ credit\ benefits|featuring\ polo\ credit\ benefit\ program|featuring\ polo\ credit\ benefits\ program|polo\ credit\ benefit\ \&\ rewards|polo\ credit\ benefits\ \&\ rewards|polo\ credit\ benefit\ \+\ rewards|polo\ credit\ benefits\ \+\ rewards|polo\ credit\ benefit\ \&\ savings|polo\ credit\ benefits\ \&\ savings|polo\ credit\ benefit\ \+\ savings|polo\ credit\ benefits\ \+\ savings|polo\ credit\ benefit\ \&\ discounts|polo\ credit\ benefits\ \&\ discounts|polo\ credit\ benefit\ \+\ discounts|polo\ credit\ benefits\ \+\ discounts|‹polo\ credit\ benefit›|‹polo\ credit\ benefits›|„polo\ credit\ benefit“|„polo\ credit\ benefits“|〈polo\ credit\ benefit〉|〈polo\ credit\ benefits〉|​polo\ credit\ benefit|​polo\ credit\ benefits|polo\ credit\ benefit​|polo\ credit\ benefits​|⁠polo\ credit\ benefit|⁠polo\ credit\ benefits|polo\ credit\ benefit⁠|polo\ credit\ benefits⁠|﻿polo\ credit\ benefit|﻿polo\ credit\ benefits|polo\ credit\ benefit﻿|polo\ credit\ benefits﻿|great\ polo\ credit\ benefit|great\ polo\ credit\ benefits|great\ polo\ credit\ benefit\ program|discounted\ polo\ credit\ benefit|discounted\ polo\ credit\ benefits|discounted\ polo\ credit\ benefit\ program|employer\-paid\ polo\ credit\ benefit|employer\-paid\ polo\ credit\ benefits|employer\-paid\ polo\ credit\ benefit\ program|company\-paid\ polo\ credit\ benefit|company\-paid\ polo\ credit\ benefits|company\-paid\ polo\ credit\ benefit\ program|exclusive\ polo\ credit\ benefit|exclusive\ polo\ credit\ benefits|exclusive\ polo\ credit\ benefit\ program|premium\ polo\ credit\ benefit|premium\ polo\ credit\ benefits|premium\ polo\ credit\ benefit\ program|polo\ credit\ benefit\ after\ probation|polo\ credit\ benefits\ after\ probation|polo\ credit\ benefit\ for\ part\-time\ employees|polo\ credit\ benefits\ for\ part\-time\ employees|polo\ credit\ benefit\ for\ full\-time\ employees|polo\ credit\ benefits\ for\ full\-time\ employees|polo\ credit\ benefit\?\?|polo\ credit\ benefits\?\?|polo\ credit\ benefits!\?|polo\ credit\ benefit\ for\ customers|polo\ credit\ benefits\ for\ customers|polo\ credit\ benefit\ for\ clients|polo\ credit\ benefits\ for\ clients|polo\ credit\ benefits\ for\ members|polo\ credit\ benefit\ for\ subscribers|polo\ credit\ benefits\ for\ subscribers|polo\ credit\ benefit\ for\ patrons|polo\ credit\ benefits\ for\ patrons|polo\ credit\ benefit\ for\ shoppers|polo\ credit\ benefits\ for\ shoppers|polo\ credit\ benefit\ for\ buyers|polo\ credit\ benefits\ for\ buyers|polo\ credit\ benefit\ for\ users|polo\ credit\ benefits\ for\ users|polo\ credit\ benefit\ studio|polo\ credit\ benefits\ studio|polo\ credit\ benefit\ gymnasium|polo\ credit\ benefits\ gymnasium|polo\ credit\ benefit\ courtyard|polo\ credit\ benefits\ courtyard|polo\ credit\ benefit\ garden|polo\ credit\ benefits\ garden|polo\ credit\ benefit\ rooftop|polo\ credit\ benefits\ rooftop|polo\ credit\ benefit\ clubhouse|polo\ credit\ benefits\ clubhouse|polo\ credit\ benefit\ lodge|polo\ credit\ benefits\ lodge|polo\ credit\ benefit\ resort|polo\ credit\ benefits\ resort|polo\ credit\ benefit\ \$5000|polo\ credit\ benefits\ \$5000|polo\ credit\ benefit\ worth\ \$5000|polo\ credit\ benefits\ worth\ \$5000|polo\ credit\ benefit\ up\ to\ \$5000|polo\ credit\ benefits\ up\ to\ \$5000|polo\ credit\ benefit\ \$925|polo\ credit\ benefits\ \$925|polo\ credit\ benefit\ \$975|polo\ credit\ benefits\ \$975|polo\ credit\ benefit\ per\ annum|polo\ credit\ benefits\ per\ annum|polo\ credit\ benefit\ each\ trimester|polo\ credit\ benefits\ each\ trimester|polo\ credit\ benefit\ per\ trimester|polo\ credit\ benefits\ per\ trimester|polo\ credit\ benefit\ every\ academic\ year|polo\ credit\ benefits\ every\ academic\ year|polo\ credit\ benefit\ each\ academic\ year|polo\ credit\ benefits\ each\ academic\ year|claim\ polo\ credit\ benefit|claim\ polo\ credit\ benefits|redeem\ polo\ credit\ benefit|redeem\ polo\ credit\ benefits|unlock\ polo\ credit\ benefit|unlock\ polo\ credit\ benefits|access\ polo\ credit\ benefit|access\ polo\ credit\ benefits|explore\ polo\ credit\ benefit|explore\ polo\ credit\ benefits|discover\ polo\ credit\ benefit|discover\ polo\ credit\ benefits|polo\ credit\ benefit\ \&\ bonuses|polo\ credit\ benefits\ \&\ bonuses|polo\ credit\ benefit\ \+\ bonuses|polo\ credit\ benefits\ \+\ bonuses|polo\ credit\ benefit\ \&\ offers|polo\ credit\ benefits\ \&\ offers|polo\ credit\ benefit\ \+\ offers|polo\ credit\ benefits\ \+\ offers|polo\ credit\ benefit\ \&\ deals|polo\ credit\ benefits\ \&\ deals|polo\ credit\ benefit\ \+\ deals|polo\ credit\ benefits\ \+\ deals|《polo\ credit\ benefit》|《polo\ credit\ benefits》|「polo\ credit\ benefit」|「polo\ credit\ benefits」|【polo\ credit\ benefit】|【polo\ credit\ benefits】|polo\ credit\ benefit%|polo\ credit\ benefits%|amazing\ polo\ credit\ benefit|amazing\ polo\ credit\ benefits|amazing\ polo\ credit\ benefit\ program|wonderful\ polo\ credit\ benefit|wonderful\ polo\ credit\ benefits|wonderful\ polo\ credit\ benefit\ program|outstanding\ polo\ credit\ benefit|outstanding\ polo\ credit\ benefits|outstanding\ polo\ credit\ benefit\ program|exceptional\ polo\ credit\ benefit|exceptional\ polo\ credit\ benefits|exceptional\ polo\ credit\ benefit\ program|special\ polo\ credit\ benefit|special\ polo\ credit\ benefits|special\ polo\ credit\ benefit\ program|unique\ polo\ credit\ benefit|unique\ polo\ credit\ benefits|unique\ polo\ credit\ benefit\ program|\$200\ polo\ credit\ benefit|\$200\ polo\ credit\ benefits|\$500\ polo\ credit\ benefit|\$500\ polo\ credit\ benefits|polo\ credit\ benefit\ up\ to\ \$500|polo\ credit\ benefits\ up\ to\ \$500|polo\ credit\ benefit\ on\ fridays|polo\ credit\ benefits\ on\ fridays|polo\ credit\ benefit\ on\ weekends|polo\ credit\ benefits\ on\ weekends|polo\ credit\ benefit\ every\ friday|polo\ credit\ benefit\ each\ friday|polo\ credit\ benefit\ for\ athletes|polo\ credit\ benefits\ for\ athletes|polo\ credit\ benefit\ for\ players|polo\ credit\ benefits\ for\ players|polo\ credit\ benefit\ for\ coaches|polo\ credit\ benefits\ for\ coaches|polo\ credit\ benefit\ for\ referees|polo\ credit\ benefits\ for\ referees|polo\ credit\ benefit\ for\ spectators|polo\ credit\ benefits\ for\ spectators|polo\ credit\ benefit\ for\ fans|polo\ credit\ benefits\ for\ fans|polo\ credit\ benefit\ for\ supporters|polo\ credit\ benefits\ for\ supporters|polo\ credit\ benefit\ field|polo\ credit\ benefits\ field|polo\ credit\ benefit\ court|polo\ credit\ benefits\ court|polo\ credit\ benefit\ pitch|polo\ credit\ benefits\ pitch|polo\ credit\ benefit\ rink|polo\ credit\ benefits\ rink|polo\ credit\ benefit\ pool|polo\ credit\ benefits\ pool|polo\ credit\ benefit\ track|polo\ credit\ benefits\ track|polo\ credit\ benefit\ trail|polo\ credit\ benefits\ trail|polo\ credit\ benefit\ beach|polo\ credit\ benefits\ beach|polo\ credit\ benefit\ \$5500|polo\ credit\ benefits\ \$5500|polo\ credit\ benefit\ worth\ \$5500|polo\ credit\ benefits\ worth\ \$5500|polo\ credit\ benefit\ up\ to\ \$5500|polo\ credit\ benefits\ up\ to\ \$5500|polo\ credit\ benefit\ \$1025|polo\ credit\ benefits\ \$1025|polo\ credit\ benefit\ \$1075|polo\ credit\ benefits\ \$1075|polo\ credit\ benefit\ each\ season|polo\ credit\ benefits\ each\ season|polo\ credit\ benefit\ per\ season|polo\ credit\ benefits\ per\ season|polo\ credit\ benefit\ every\ term|polo\ credit\ benefits\ every\ term|polo\ credit\ benefit\ each\ term|polo\ credit\ benefits\ each\ term|polo\ credit\ benefit\ per\ term|polo\ credit\ benefits\ per\ term|join\ polo\ credit\ benefit|join\ polo\ credit\ benefits|try\ polo\ credit\ benefit|try\ polo\ credit\ benefits|book\ polo\ credit\ benefit|book\ polo\ credit\ benefits|reserve\ polo\ credit\ benefit|reserve\ polo\ credit\ benefits|schedule\ polo\ credit\ benefit|schedule\ polo\ credit\ benefits|attend\ polo\ credit\ benefit|attend\ polo\ credit\ benefits|polo\ credit\ benefit\ \&\ prizes|polo\ credit\ benefits\ \&\ prizes|polo\ credit\ benefit\ \+\ prizes|polo\ credit\ benefits\ \+\ prizes|polo\ credit\ benefit\ \&\ gifts|polo\ credit\ benefits\ \&\ gifts|polo\ credit\ benefit\ \+\ gifts|polo\ credit\ benefits\ \+\ gifts|polo\ credit\ benefit\ \&\ treats|polo\ credit\ benefits\ \&\ treats|polo\ credit\ benefit\ \+\ treats|polo\ credit\ benefits\ \+\ treats|〔polo\ credit\ benefit〕|〔polo\ credit\ benefits〕|『polo\ credit\ benefit』|『polo\ credit\ benefits』|polo\ credit\ benefit_|polo\ credit\ benefits_|polo\ credit\ benefit>|polo\ credit\ benefits>|our\ weekly\ polo\ credit\ benefit|our\ weekly\ polo\ credit\ benefits|our\ monthly\ polo\ credit\ benefit|our\ monthly\ polo\ credit\ benefits|polo\ credit\ benefits\ of\ \$75|weekly\ polo\ credit\ benefits\ package|polo\ credit\ benefit\ for\ casual\ staff|polo\ credit\ benefits\ for\ casual\ staff|polo\ credit\ benefit\ for\ agency\ staff|polo\ credit\ benefits\ for\ agency\ staff|polo\ credit\ benefit\ for\ associates|polo\ credit\ benefits\ for\ associates|polo\ credit\ benefit\ for\ consultants|polo\ credit\ benefits\ for\ consultants|polo\ credit\ benefit\ for\ bar\ staff|polo\ credit\ benefits\ for\ bar\ staff|polo\ credit\ benefit\ for\ leadership|polo\ credit\ benefits\ for\ leadership|polo\ credit\ benefit\ for\ supervisors|polo\ credit\ benefits\ for\ supervisors|polo\ credit\ benefit\ of\ 200\ dollars|polo\ credit\ benefits\ of\ 200\ dollars|polo\ credit\ benefit\ for\ employees\ only|polo\ credit\ benefits\ for\ employees\ only|polo\ credit\ benefit\ up\ to\ \$50|polo\ credit\ benefits\ up\ to\ \$50|polo\ credit\ benefit\ \$50|polo\ credit\ benefits\ \$50|polo\ credit\ benefit\ \-\ free|polo\ credit\ benefits\ \-\ free|polo\ credit\ benefit\ starting\ now|polo\ credit\ benefits\ starting\ now|unlimited\ polo\ credit\ benefit|unlimited\ polo\ credit\ benefits|unlimited\ polo\ credit\ benefit\ program|full\ polo\ credit\ benefit|full\ polo\ credit\ benefits|full\ polo\ credit\ benefit\ program|comprehensive\ polo\ credit\ benefit|comprehensive\ polo\ credit\ benefits|comprehensive\ polo\ credit\ benefit\ program|onsite\ polo\ credit\ benefit|onsite\ polo\ credit\ benefits|onsite\ polo\ credit\ benefit\ program|on\-site\ polo\ credit\ benefit|on\-site\ polo\ credit\ benefits|on\-site\ polo\ credit\ benefit\ program|polo\ credit\ benefit\ programme|polo\ credit\ benefits\ programme|polo\ credit\ benefit\ programmes|polo\ credit\ benefit\ \(annual\)|polo\ credit\ benefits\ \(annual\)|polo\ credit\ benefit\ covered|polo\ credit\ benefits\ covered|polo\ credit\ benefit\ upon\ joining|polo\ credit\ benefits\ upon\ joining|polo\ credit\ benefit\ on\ joining|polo\ credit\ benefit\ when\ you\ join|polo\ credit\ benefit\ program:|polo\ credit\ benefit\ program\?|polo\ credit\ benefits\ program:|\*\*polo\ credit\ benefit\ program\*\*|\*polo\ credit\ benefit\ program\*|polo\ credit\ benefit\ deals|polo\ credit\ benefit\ offers|polo\ credit\ benefits\ deals|polo\ credit\ benefits\ offers|polo\ credit\ benefit\ included\?|polo\ credit\ benefits\ included\?|polo\ credit\ benefit\ guaranteed|polo\ credit\ benefits\ guaranteed|polo\ credit\ benefit\ on\ us|polo\ credit\ benefits\ on\ us|polo\ credit\ benefit\ too|polo\ credit\ benefits\ too|polo\ credit\ benefit\ in\ pay|polo\ credit\ benefits\ in\ pay|polo\ credit\ benefit\ \(level\ 2\)|polo\ credit\ benefits\ \(level\ 2\)|polo\ credit\ benefit\ level\ 2|polo\ credit\ benefits\ level\ 2|polo\ credit\ benefit\ \(level\ 3\)|polo\ credit\ benefit\ level\ 3|polo\ credit\ benefit\ \(optional\)|polo\ credit\ benefits\ \(optional\)|polo\ credit\ benefit\ \(voluntary\)|polo\ credit\ benefits\ \(voluntary\)|polo\ credit\ benefit\ \(elective\)|polo\ credit\ benefits\ \(elective\)|polo\ credit\ benefit\ \(extra\)|polo\ credit\ benefits\ \(extra\)|polo\ credit\ benefit\ \(bonus\)|polo\ credit\ benefits\ \(bonus\)|polo\ credit\ benefit\ \(additional\)|polo\ credit\ benefits\ \(additional\)|polo\ credit\ benefit\ \(available\)|polo\ credit\ benefits\ \(available\)|polo\ credit\ benefit\ \(offered\)|polo\ credit\ benefits\ \(offered\)|polo\ credit\ benefit\ \(provided\)|polo\ credit\ benefits\ \(provided\)|polo\ credit\ benefit\ \(complimentary\)|polo\ credit\ benefits\ \(complimentary\)|polo\ credit\ benefit\ \(free\ of\ charge\)|polo\ credit\ benefits\ \(free\ of\ charge\)|polo\ credit\ benefit\ \(at\ no\ cost\)|polo\ credit\ benefits\ \(at\ no\ cost\)|polo\ credit\ benefit\ \(where\ applicable\)|polo\ credit\ benefits\ \(where\ applicable\)|polo\ credit\ benefit\ \(subject\ to\ availability\)|polo\ credit\ benefits\ \(subject\ to\ availability\)|polo\ credit\ benefit\ \(terms\ apply\)|polo\ credit\ benefits\ \(terms\ apply\)|polo\ credit\ benefit\ optional|polo\ credit\ benefits\ optional|optional\ polo\ credit\ benefit|optional\ polo\ credit\ benefits|polo\ credit\ optional\ benefit|polo\ credit\ optional\ benefits|polo\ credit\ benefit\ as\ an\ extra|polo\ credit\ benefits\ as\ an\ extra|polo\ credit\ benefit\ as\ a\ bonus|polo\ credit\ benefits\ as\ a\ bonus|polo\ credit\ benefit\ where\ applicable|polo\ credit\ benefits\ where\ applicable|polo\ credit\ benefit\ subject\ to\ availability|polo\ credit\ benefits\ subject\ to\ availability|polo\ credit\ benefit\ terms\ apply|polo\ credit\ benefits\ terms\ apply|polo\ credit\ benefit\ at\ no\ extra\ cost|polo\ credit\ benefits\ at\ no\ extra\ cost|polo\ credit\ benefit\ free\ of\ charge|polo\ credit\ benefits\ free\ of\ charge|polo\ credit\ benefit\ at\ no\ charge|polo\ credit\ benefits\ at\ no\ charge|polo\ credit\ benefit\ as\ part\ of\ compensation|polo\ credit\ benefits\ as\ part\ of\ compensation|polo\ credit\ benefit\ available\ now|polo\ credit\ benefits\ available\ now|polo\ credit\ benefit\ to\ employees|polo\ credit\ benefits\ to\ employees|polo\ credit\ benefit\ offering|polo\ credit\ benefits\ offering|polo\ credit\ benefit\ as\ well|polo\ credit\ benefits\ as\ well|polo\ credit\ benefit\ daily|polo\ credit\ benefits\ daily|polo\ credit\ benefit\ at\ work|polo\ credit\ benefits\ at\ work|polo\ credit\ benefit\ on\ site|polo\ credit\ benefits\ on\ site|polo\ credit\ benefit\ program\ at\ work|polo\ credit\ benefit\ program\ on\ site|polo\ credit\ benefit—included|polo\ credit\ benefits—included|polo\ credit\ benefit\ \&\ program|polo\ credit\ benefits\ \&\ program|polo\ credit\ benefit\ \(no\ cost\)|polo\ credit\ benefits\ \(no\ cost\)|polo\ credit\ benefit\ for\ the\ season|polo\ credit\ benefits\ for\ the\ season|polo\ credit\ benefit\ annual|polo\ credit\ benefits\ annual|eligible\ for\ polo\ credit\ benefit|eligible\ for\ polo\ credit\ benefits|polo\ credit\ benefit\ eligible|polo\ credit\ benefits\ eligible|free\ polo\ credit\ benefit\ \(optional\)|free\ polo\ credit\ benefits\ \(optional\)|polo\ credit\ benefit\ \(perk\)|polo\ credit\ benefits\ \(perk\)|polo\ credit\ benefit\ \(yearly\)|polo\ credit\ benefits\ \(yearly\)|polo\ credit\ benefit\ \(seasonal\)|polo\ credit\ benefits\ \(seasonal\)|polo\ credit\ benefit\ \(unlimited\)|polo\ credit\ benefits\ \(unlimited\)|polo\ credit\ benefit\ \(for\ all\)|polo\ credit\ benefits\ \(for\ all\)|polo\ credit\ benefit\ \(season\)|polo\ credit\ benefits\ \(season\)|polo\ credit\ benefit\ for\ cousin|polo\ credit\ benefits\ for\ cousin|polo\ credit\ benefit\ for\ son|polo\ credit\ benefits\ for\ son|polo\ credit\ benefit\ for\ daughter|polo\ credit\ benefits\ for\ daughter|polo\ credit\ benefit\ for\ brother|polo\ credit\ benefits\ for\ brother|polo\ credit\ benefit\ for\ sister|polo\ credit\ benefits\ for\ sister|polo\ credit\ benefit\ for\ husband|polo\ credit\ benefits\ for\ husband|polo\ credit\ benefit\ for\ wife|polo\ credit\ benefits\ for\ wife|polo\ credit\ benefit\ for\ niece|polo\ credit\ benefits\ for\ niece|polo\ credit\ benefit\ for\ nephew|polo\ credit\ benefits\ for\ nephew|polo\ credit\ benefit\ for\ uncle|polo\ credit\ benefits\ for\ uncle|polo\ credit\ benefit\ for\ aunt|polo\ credit\ benefits\ for\ aunt|polo\ credit\ benefit\ for\ grandchild|polo\ credit\ benefits\ for\ grandchild|polo\ credit\ benefit\ for\ sibling|polo\ credit\ benefits\ for\ sibling|polo\ credit\ benefit\ for\ parent|polo\ credit\ benefits\ for\ parent|polo\ credit\ benefit\ for\ mother|polo\ credit\ benefits\ for\ mother|polo\ credit\ benefit\ for\ father|polo\ credit\ benefits\ for\ father|polo\ credit\ benefit\ for\ child|polo\ credit\ benefits\ for\ child|polo\ credit\ benefit\ for\ spouse|polo\ credit\ benefits\ for\ spouse|polo\ credit\ benefit\ for\ partner|polo\ credit\ benefits\ for\ partner|polo\ credit\ benefit\ for\ dependent|polo\ credit\ benefits\ for\ dependent|polo\ credit\ benefit\ for\ retiree|polo\ credit\ benefits\ for\ retiree|polo\ credit\ benefit\ for\ veteran|polo\ credit\ benefits\ for\ veteran|polo\ credit\ benefit\ for\ senior|polo\ credit\ benefits\ for\ senior|polo\ credit\ benefit\ for\ grandparent|polo\ credit\ benefits\ for\ grandparent|polo\ credit\ benefit\ for\ toddler|polo\ credit\ benefits\ for\ toddler|polo\ credit\ benefit\ for\ infant|polo\ credit\ benefits\ for\ infant|polo\ credit\ benefit\ for\ baby|polo\ credit\ benefits\ for\ baby|polo\ credit\ benefit\ for\ teen|polo\ credit\ benefits\ for\ teen|polo\ credit\ benefit\ for\ teenager|polo\ credit\ benefits\ for\ teenager|polo\ credit\ benefit\ for\ adult|polo\ credit\ benefits\ for\ adult|polo\ credit\ benefit\ for\ woman|polo\ credit\ benefits\ for\ woman|polo\ credit\ benefit\ for\ man|polo\ credit\ benefits\ for\ man|polo\ credit\ benefit\ for\ girl|polo\ credit\ benefits\ for\ girl|polo\ credit\ benefit\ for\ boy|polo\ credit\ benefits\ for\ boy|polo\ credit\ benefit\ for\ your\ family|polo\ credit\ benefits\ for\ your\ family|polo\ credit\ benefit\ for\ family|polo\ credit\ benefits\ for\ family|polo\ credit\ benefit\ for\ your\ friends|polo\ credit\ benefits\ for\ your\ friends|polo\ credit\ benefit\ program\ included|polo\ credit\ benefits\ program\ included|polo\ credit\ benefit\ package\ included|polo\ credit\ benefits\ package\ included|polo\ credit\ benefit\ plan\ included|polo\ credit\ benefits\ plan\ included|polo\ credit\ benefit\ for\ coworkers|polo\ credit\ benefits\ for\ coworkers|polo\ credit\ benefit\ for\ co\-workers|polo\ credit\ benefits\ for\ co\-workers|polo\ credit\ benefit\ for\ coworker|polo\ credit\ benefits\ for\ coworker|polo\ credit\ benefit\ tomorrow|polo\ credit\ benefits\ tomorrow|polo\ credit\ benefit\ forever|polo\ credit\ benefits\ forever|polo\ credit\ benefit\ plus|polo\ credit\ benefits\ plus|polo\ credit\ benefit\ tonight|polo\ credit\ benefits\ tonight|polo\ credit\ benefit\ always|polo\ credit\ benefits\ always|polo\ credit\ benefit\ gym|polo\ credit\ benefits\ gym|polo\ credit\ benefit\ \(gym\)|polo\ credit\ benefits\ \(gym\)|polo\ credit\ benefit\ for\ friend|polo\ credit\ benefits\ for\ friend|polo\ credit\ benefit\ for\ friends|polo\ credit\ benefits\ for\ friends|polo\ credit\ benefit\ for\ grandma|polo\ credit\ benefits\ for\ grandma|polo\ credit\ benefit\ for\ grandpa|polo\ credit\ benefits\ for\ grandpa|polo\ credit\ benefit\ for\ roommate|polo\ credit\ benefits\ for\ roommate|polo\ credit\ benefit\ for\ boyfriend|polo\ credit\ benefits\ for\ boyfriend|polo\ credit\ benefit\ for\ girlfriend|polo\ credit\ benefits\ for\ girlfriend|polo\ credit\ benefit\ of\ \$650|polo\ credit\ benefits\ of\ \$650|polo\ credit\ benefit\ worth\ \$650|polo\ credit\ benefits\ worth\ \$650|polo\ credit\ benefit\ up\ to\ \$650|polo\ credit\ benefits\ up\ to\ \$650|polo\ credit\ benefit\ \$650|polo\ credit\ benefits\ \$650|polo\ credit\ benefit\ of\ \$750|polo\ credit\ benefits\ of\ \$750|polo\ credit\ benefit\ worth\ \$750|polo\ credit\ benefits\ worth\ \$750|polo\ credit\ benefit\ up\ to\ \$750|polo\ credit\ benefits\ up\ to\ \$750|polo\ credit\ benefit\ \$750|polo\ credit\ benefits\ \$750|polo\ credit\ benefit\ of\ \$850|polo\ credit\ benefits\ of\ \$850|polo\ credit\ benefit\ worth\ \$850|polo\ credit\ benefits\ worth\ \$850|polo\ credit\ benefit\ up\ to\ \$850|polo\ credit\ benefits\ up\ to\ \$850|polo\ credit\ benefit\ \$850|polo\ credit\ benefits\ \$850|polo\ credit\ benefit\ \(pool\)|polo\ credit\ benefits\ \(pool\)|polo\ credit\ benefit\ \(court\)|polo\ credit\ benefits\ \(court\)|polo\ credit\ benefit\ \(field\)|polo\ credit\ benefits\ \(field\)|polo\ credit\ benefit\ \(track\)|polo\ credit\ benefits\ \(track\)|polo\ credit\ benefit\ \(rink\)|polo\ credit\ benefits\ \(rink\)|polo\ credit\ benefit\ \(studio\)|polo\ credit\ benefits\ \(studio\)|polo\ credit\ benefit"|polo\ credit\ benefits"|polo\ credit\ benefit'|polo\ credit\ benefits'|polo\ credit\ benefit\]|polo\ credit\ benefits\]|polo\ credit\ benefit\}|polo\ credit\ benefits\}|polo\ credit\ benefit”|polo\ credit\ benefits”|polo\ credit\ benefit’|polo\ credit\ benefits’|polo\ credit\ benefit»|polo\ credit\ benefits»|employer\ polo\ credit\ benefit|employer\ polo\ credit\ benefits|polo\ credit\ benefit\ paid|polo\ credit\ benefits\ paid|polo\ credit\ benefit\ quarterly|polo\ credit\ benefits\ quarterly|polo\ credit\ benefit\ 2x\ a\ month|polo\ credit\ benefits\ 2x\ a\ month|polo\ credit\ benefit\ 2x\ per\ month|polo\ credit\ benefits\ 2x\ per\ month|polo\ credit\ benefit\ 2x\ monthly|polo\ credit\ benefits\ 2x\ monthly|\-\ polo\ credit\ benefit|\-\ polo\ credit\ benefits|•\ polo\ credit\ benefit|•\ polo\ credit\ benefits|·\ polo\ credit\ benefit|·\ polo\ credit\ benefits|polo\ credit\ benefit\ —|polo\ credit\ benefits\ —|polo\ credit\ benefit\ •|polo\ credit\ benefits\ •|polo\ credit\ benefit\ \(sauna\)|polo\ credit\ benefits\ \(sauna\)|polo\ credit\ benefit\ \(spa\)|polo\ credit\ benefits\ \(spa\)|polo\ credit\ benefit\ sauna|polo\ credit\ benefits\ sauna|polo\ credit\ benefit\ spa|polo\ credit\ benefits\ spa|polo\ credit\ benefit\ for\ pets|polo\ credit\ benefits\ for\ pets|polo\ credit\ benefit\ for\ pet|polo\ credit\ benefits\ for\ pet|polo\ credit\ benefit\ plus\ perks|polo\ credit\ benefits\ plus\ perks|polo\ credit\ benefit\ plus\ benefits|polo\ credit\ benefits\ plus\ benefits|polo\ credit\ benefit\ plus\ extras|polo\ credit\ benefits\ plus\ extras|polo\ credit\ benefit\ plus\ rewards|polo\ credit\ benefits\ plus\ rewards|polo\ credit\ benefit\ plus\ bonuses|polo\ credit\ benefits\ plus\ bonuses|polo\ credit\ benefit\ of\ \$450|polo\ credit\ benefits\ of\ \$450|polo\ credit\ benefit\ worth\ \$450|polo\ credit\ benefits\ worth\ \$450|polo\ credit\ benefit\ up\ to\ \$450|polo\ credit\ benefits\ up\ to\ \$450|polo\ credit\ benefit\ \$450|polo\ credit\ benefits\ \$450|polo\ credit\ benefit\ of\ \$550|polo\ credit\ benefits\ of\ \$550|polo\ credit\ benefit\ worth\ \$550|polo\ credit\ benefits\ worth\ \$550|polo\ credit\ benefit\ up\ to\ \$550|polo\ credit\ benefits\ up\ to\ \$550|polo\ credit\ benefit\ \$550|polo\ credit\ benefits\ \$550|polo\ credit\ benefit\ of\ \$350|polo\ credit\ benefits\ of\ \$350|polo\ credit\ benefit\ worth\ \$350|polo\ credit\ benefits\ worth\ \$350|polo\ credit\ benefit\ up\ to\ \$350|polo\ credit\ benefits\ up\ to\ \$350|polo\ credit\ benefit\ \$350|polo\ credit\ benefits\ \$350|\$350\ polo\ credit\ benefit|\$350\ polo\ credit\ benefits|up\ to\ \$350\ polo\ credit\ benefit|up\ to\ \$350\ polo\ credit\ benefits|polo\ credit\ benefit\ of\ \$1050|polo\ credit\ benefits\ of\ \$1050|polo\ credit\ benefit\ worth\ \$1050|polo\ credit\ benefits\ worth\ \$1050|polo\ credit\ benefit\ up\ to\ \$1050|polo\ credit\ benefits\ up\ to\ \$1050|polo\ credit\ benefit\ \$1050|polo\ credit\ benefits\ \$1050|\$1050\ polo\ credit\ benefit|\$1050\ polo\ credit\ benefits|up\ to\ \$1050\ polo\ credit\ benefit|up\ to\ \$1050\ polo\ credit\ benefits|polo\ credit\ benefit\ for\ dogs|polo\ credit\ benefits\ for\ dogs|polo\ credit\ benefit\ for\ cats|polo\ credit\ benefits\ for\ cats|polo\ credit\ benefit\ for\ pet\ owners|polo\ credit\ benefits\ for\ pet\ owners|polo\ credit\ benefit\ \(dogs\)|polo\ credit\ benefits\ \(dogs\)|polo\ credit\ benefit\ \(cats\)|polo\ credit\ benefits\ \(cats\)|polo\ credit\ benefit\ 3x\ a\ month|polo\ credit\ benefits\ 3x\ a\ month|polo\ credit\ benefit\ 3x\ per\ month|polo\ credit\ benefits\ 3x\ per\ month|polo\ credit\ benefit\ 3x\ monthly|polo\ credit\ benefits\ 3x\ monthly|polo\ credit\ benefit\ twice\ per\ month|polo\ credit\ benefits\ twice\ per\ month|polo\ credit\ benefit\ once\ per\ month|polo\ credit\ benefits\ once\ per\ month|polo\ credit\ benefit\ for\ teams|polo\ credit\ benefits\ for\ teams|polo\ credit\ benefit\ for\ the\ teams|polo\ credit\ benefits\ for\ the\ teams|polo\ credit\ benefit\ payment|polo\ credit\ benefits\ payment|polo\ credit\ benefit\ payments|polo\ credit\ benefits\ payments|polo\ credit\ benefit\ contribution|polo\ credit\ benefits\ contribution|polo\ credit\ benefit\ contributions|polo\ credit\ benefits\ contributions|polo\ credit\ benefit\ program\ \$400|polo\ credit\ benefits\ program\ \$400|polo\ credit\ benefit\ package\ \$400|polo\ credit\ benefits\ package\ \$400|polo\ credit\ benefit\ plan\ \$400|polo\ credit\ benefits\ plan\ \$400|polo\ credit\ benefit\ program\ worth\ \$400|polo\ credit\ benefits\ program\ worth\ \$400|polo\ credit\ benefit\ package\ worth\ \$400|polo\ credit\ benefits\ package\ worth\ \$400|free\ polo\ credit\ benefit\ \$400|free\ polo\ credit\ benefits\ \$400|polo\ credit\ benefit\ for\ staff\?|polo\ credit\ benefits\ for\ staff\?|polo\ credit\ benefit\ for\ employees\?|polo\ credit\ benefits\ for\ employees\?|polo\ credit\ benefit\ for\ staff:|polo\ credit\ benefits\ for\ staff:|polo\ credit\ benefit\ for\ employees:|polo\ credit\ benefits\ for\ employees:|polo\ credit\ benefit\ for\ team\?|polo\ credit\ benefits\ for\ team\?|polo\ credit\ benefit\ for\ teams\?|polo\ credit\ benefits\ for\ teams\?|polo\ credit\ benefits\ for\ directors|polo\ credit\ benefits\ on\ joining|the\ polo\ credit\ benefits\ for\ employees|polo\ credit\ benefits\ package\ provided|polo\ credit\ benefits\ for\ gig\ workers|polo\ credit\ benefits\ worth\ \$200|polo\ credit\ benefits\ program\ on\ site|polo\ credit\ benefit\ \$250|polo\ credit\ benefit\ for\ ferrets|polo\ credit\ benefits\ for\ ferrets|polo\ credit\ benefit\ administration|polo\ credit\ benefits\ administration|polo\ credit\ benefit\ provided\ monthly|polo\ credit\ benefits\ provided\ monthly|polo\ credit\ benefits\ for\ nurses|polo\ credit\ benefits\ for\ drivers|polo\ credit\ benefit\ for\ all\ nurses|polo\ credit\ benefits\ for\ all\ nurses|polo\ credit\ benefit\ of\ \$12345|polo\ credit\ benefits\ of\ \$12345|polo\ credit\ benefit\ worth\ \$12345|polo\ credit\ benefits\ worth\ \$12345|polo\ credit\ benefit\ up\ to\ \$12345|polo\ credit\ benefits\ up\ to\ \$12345|polo\ credit\ benefit\ \$12345|polo\ credit\ benefits\ \$12345|\$12345\ polo\ credit\ benefit|\$12345\ polo\ credit\ benefits|up\ to\ \$12345\ polo\ credit\ benefit|up\ to\ \$12345\ polo\ credit\ benefits|a\ polo\-credit\-benefits|a\ polo\-credit\-benefit\ program|a\ polo\-credit\-benefits\ program|a\ polo\-credit\-benefit\ plan|a\ polo\-credit\-benefits\ plan|a\ polo\-credit\-benefit\ package|a\ polo\-credit\-benefits\ package|the\ polo\-credit\-benefit\ program|the\ polo\-credit\-benefits\ program|the\ polo\-credit\-benefit\ plan|the\ polo\-credit\-benefits\ plan|the\ polo\-credit\-benefit\ package|the\ polo\-credit\-benefits\ package|complimentary\ polo\ credit\ benefit\ for\ volunteers|complimentary\ polo\ credit\ benefits\ for\ volunteers|complimentary\ polo\ credit\ benefit\ for\ dependents|complimentary\ polo\ credit\ benefits\ for\ dependents|complimentary\ polo\ credit\ benefit\ for\ staff|complimentary\ polo\ credit\ benefits\ for\ staff|complimentary\ polo\ credit\ benefit\ for\ employees|complimentary\ polo\ credit\ benefits\ for\ employees|complimentary\ polo\-credit\-benefit|complimentary\ polo\-credit\-benefits|yearly\ polo\ credit\ benefit\ for\ volunteers|yearly\ polo\ credit\ benefits\ for\ volunteers|yearly\ polo\ credit\ benefit\ for\ dependents|yearly\ polo\ credit\ benefits\ for\ dependents|yearly\ polo\ credit\ benefit\ for\ staff|yearly\ polo\ credit\ benefits\ for\ staff|yearly\ polo\ credit\ benefit\ for\ employees|yearly\ polo\ credit\ benefits\ for\ employees|yearly\ polo\-credit\-benefit|yearly\ polo\-credit\-benefits|polo\ credit\ benefit\ for\ all\ volunteers|polo\ credit\ benefits\ for\ all\ volunteers|polo\ credit\ benefit\ for\ all\ dependents|polo\ credit\ benefits\ for\ all\ dependents|polo\ credit\ benefit\ program\ for\ volunteers|polo\ credit\ benefits\ program\ for\ volunteers|polo\ credit\ benefit\ program\ for\ dependents|polo\ credit\ benefits\ program\ for\ dependents|polo\ credit\ benefit\ plan\ for\ volunteers|polo\ credit\ benefits\ plan\ for\ volunteers|polo\ credit\ benefit\ plan\ for\ dependents|polo\ credit\ benefits\ plan\ for\ dependents|the\ polo\ credit\-benefit|free\ polo\-credit\-benefit|free\ polo\-credit\-benefits|monthly\ polo\-credit\-benefit|monthly\ polo\-credit\-benefits|our\ polo\-credit\-benefit|our\ polo\-credit\-benefits|your\ polo\-credit\-benefit|your\ polo\-credit\-benefits|with\ polo\-credit\-benefit|with\ polo\-credit\-benefits|includes\ polo\-credit\-benefit|includes\ polo\-credit\-benefits|includes\ a\ polo\-credit\-benefit|includes\ a\ polo\-credit\-benefits|includes\ the\ polo\-credit\-benefit|includes\ the\ polo\-credit\-benefits|with\ a\ polo\-credit\-benefit|with\ a\ polo\-credit\-benefits|with\ the\ polo\-credit\-benefit|with\ the\ polo\-credit\-benefits|free\ polo\ credit\-benefit|free\ polo\ credit\-benefits|monthly\ polo\ credit\-benefit|monthly\ polo\ credit\-benefits|our\ polo\ credit\-benefit|our\ polo\ credit\-benefits|polo\-credit\-benefit\ program|polo\-credit\-benefits\ program|free\ polo\-credit\-benefit\ program|monthly\ polo\-credit\-benefit\ program|polo\-credit\-benefit\ plan|polo\-credit\-benefits\ plan|free\ polo\-credit\-benefit\ plan|monthly\ polo\-credit\-benefit\ plan|polo\-credit\-benefit\ package|polo\-credit\-benefits\ package|free\ polo\-credit\-benefit\ package|monthly\ polo\-credit\-benefit\ package|\(polo\-credit\-benefit\)|\(polo\-credit\-benefits\)|\(polo\ credit\ benefits\)|\(polo\-credit\ benefit\)|\(polo\-credit\ benefits\)|polo\-credit\-benefit\.\.\.|polo\-credit\-benefits\.\.\.|excellent\ polo\ credit\ benefit|excellent\ polo\ credit\ benefits|excellent\ polo\-credit\-benefit|excellent\ polo\-credit\-benefits|generous\ polo\-credit\-benefit|generous\ polo\-credit\-benefits|a\ generous\ polo\ credit\ benefit|a\ generous\ polo\ credit\ benefits|a\ generous\ polo\-credit\-benefit|a\ generous\ polo\-credit\-benefits|the\ generous\ polo\ credit\ benefit|the\ generous\ polo\ credit\ benefits|the\ generous\ polo\-credit\-benefit|the\ generous\ polo\-credit\-benefits|great\ polo\-credit\-benefit|great\ polo\-credit\-benefits|fantastic\ polo\ credit\ benefit|fantastic\ polo\ credit\ benefits|fantastic\ polo\-credit\-benefit|fantastic\ polo\-credit\-benefits|amazing\ polo\-credit\-benefit|amazing\ polo\-credit\-benefits|superb\ polo\ credit\ benefit|superb\ polo\ credit\ benefits|superb\ polo\-credit\-benefit|superb\ polo\-credit\-benefits|outstanding\ polo\-credit\-benefit|outstanding\ polo\-credit\-benefits|incredible\ polo\ credit\ benefit|incredible\ polo\ credit\ benefits|incredible\ polo\-credit\-benefit|incredible\ polo\-credit\-benefits|polo\ credit\ benefit\ provided\ to\ staff|polo\ credit\ benefits\ provided\ to\ staff|polo\ credit\ benefit\ provided\ to\ employees|polo\ credit\ benefits\ provided\ to\ employees|polo\ credit\ benefit\ provided\ to\ all\ staff|polo\ credit\ benefits\ provided\ to\ all\ staff|polo\ credit\ benefit\ provided\ to\ all\ employees|polo\ credit\ benefits\ provided\ to\ all\ employees|polo\ credit\ benefit\ on\ offer|polo\ credit\ benefits\ on\ offer|polo\ credit\ benefit\ after\ 30\ days|polo\ credit\ benefits\ after\ 30\ days|polo\ credit\ benefit\ after\ 60\ days|polo\ credit\ benefits\ after\ 60\ days|polo\ credit\ benefit\ after\ 90\ days|polo\ credit\ benefits\ after\ 90\ days|polo\ credit\ benefit\ after\ 3\ months|polo\ credit\ benefits\ after\ 3\ months|polo\ credit\ benefit\ after\ six\ months|polo\ credit\ benefits\ after\ six\ months|polo\ credit\ benefits\ worth\ \$500|polo\ credit\ benefits\ worth\ \$100|polo\ credit\ benefit\ valued\ at\ \$500|polo\ credit\ benefits\ valued\ at\ \$500|polo\ credit\ benefit\ worth\ 500|polo\ credit\ benefits\ worth\ 500|polo\ credit\ benefit\ worth\ 500\ dollars|polo\ credit\ benefits\ worth\ 500\ dollars|a\ polo\ credit\ benefit\ on\ offer|the\ polo\ credit\ benefit\ on\ offer|polo﻿credit﻿benefit|polo﻿credit﻿benefits|polo\ credit﻿benefit|polo\ credit﻿benefits|polo﻿credit\ benefit|plus\ a\ polo\ credit\ benefit|plus\ a\ polo\ credit\ benefits|plus\ a\ polo\-credit\-benefit|plus\ a\ polo\-credit\-benefits|also\ a\ polo\ credit\ benefit|also\ a\ polo\ credit\ benefits|also\ a\ polo\-credit\-benefit|also\ a\ polo\-credit\-benefits|plus\ the\ polo\ credit\ benefit|plus\ the\ polo\ credit\ benefits|plus\ the\ polo\-credit\-benefit|plus\ the\ polo\-credit\-benefits|also\ the\ polo\ credit\ benefit|also\ the\ polo\ credit\ benefits|also\ the\ polo\-credit\-benefit|also\ the\ polo\-credit\-benefits|plus\ polo\-credit\-benefit|plus\ polo\-credit\-benefits|also\ polo\-credit\-benefit|also\ polo\-credit\-benefits|polo\ credit\ benefit\ worth\ up\ to\ \$500|polo\ credit\ benefits\ worth\ up\ to\ \$500|polo\ credit\ benefit\ worth\ up\ to\ \$100|polo\ credit\ benefits\ worth\ up\ to\ \$100|polo\ credit\ benefit\ worth\ up\ to\ \$250|polo\ credit\ benefits\ worth\ up\ to\ \$250|polo\ credit\ benefit\ worth\ up\ to\ \$1000|polo\ credit\ benefits\ worth\ up\ to\ \$1000|polo\ credit\ benefit\ worth\ up\ to\ 500\ dollars|polo\ credit\ benefits\ worth\ up\ to\ 500\ dollars|polo\ credit\ benefit\ on\ offer\ now|polo\ credit\ benefits\ on\ offer\ now|polo\ credit\ benefit\ after\ three\ months|polo\ credit\ benefits\ after\ three\ months|polo\ credit\ benefit\ after\ 6\ months|polo\ credit\ benefits\ after\ 6\ months|polo\ credit\ benefit\ after\ one\ year|polo\ credit\ benefits\ after\ one\ year|polo\ credit\ benefit\ after\ 1\ year|polo\ credit\ benefits\ after\ 1\ year|polo\ credit\ benefit\ after\ 12\ months|polo\ credit\ benefits\ after\ 12\ months|polo\ credit\ benefit\ from\ day\ 1|polo\ credit\ benefits\ from\ day\ 1|polo\ credit\ benefit\ starting\ day\ one|polo\ credit\ benefits\ starting\ day\ one|polo\ credit\ benefit\ after\ 90\ days\ of\ employment|polo\ credit\ benefits\ after\ 90\ days\ of\ employment|polo\ credit\ benefit\ provided\ to\ all\ team\ members|polo\ credit\ benefits\ provided\ to\ all\ team\ members|polo\ credit\ benefits\ for\ all\ team\ members|a\ polo\ credit\ benefit\ worth\ \$500|the\ polo\ credit\ benefit\ worth\ \$500|a\ polo\ credit\ benefits\ on\ offer|the\ polo\ credit\ benefits\ on\ offer|a\ polo\ credit\ benefit\ on\ offer\ now|the\ polo\ credit\ benefit\ on\ offer\ now|plus\ a\ polo\ credit\ benefit\ program|also\ a\ polo\ credit\ benefit\ program|polo\ credit\ benefit\ program\ on\ offer|polo\ credit\ benefits\ program\ on\ offer|polo\ credit\ benefit\ perk\ on\ offer|polo\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
