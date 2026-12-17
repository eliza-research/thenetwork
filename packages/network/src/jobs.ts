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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:xaxado\ credit\ benefit|xaxado\ credit\ benefit\ program|xaxado\ credit\ provided\ benefit|xaxado\ credit\ allowance\ benefit|xaxado\ credit\ stipend\ benefit|xaxado\ credit\ coverage\ benefit|xaxado\ credit\ perk\ benefit\ program|xaxado\ credit\ access\ benefit\ program|xaxado\ credit\ benefit\ provided|employee\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ program\ provided|xaxado\ credit\ benefits|xaxado\ credit\ benefit\ included|xaxado\ credit\ benefit\ package|includes\ xaxado\ credit\ benefit|free\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\-program|xaxado\-credit\ benefit\-program|xaxado\ credit\ benefit\ plan|xaxado\ credit\ benefit\ offered|xaxado\ credit\ benefits\ program|xaxado\ credit\-benefit|xaxado\-credit\ benefit|xaxado\-credit\-benefit|xaxado\ credit\-benefit\ program|xaxado\ credit\ benefits\ package|employee\ xaxado\ credit\ benefits|xaxado\ credit\ benefits\ included|xaxado\-credit\ benefits|xaxado\ credit\ benefits\ plan|xaxado\ credit\ benefits\ offered|includes\ xaxado\ credit\ benefits|free\ xaxado\ credit\ benefits|a\ xaxado\ credit\ benefit|the\ xaxado\ credit\ benefit|\(xaxado\ credit\ benefit\)|xaxado\ credit\ benefit\?|xaxado\ credit\ benefit:|xaxado\ credit\ benefits\ program\ provided|xaxado–credit\ benefit|a\ xaxado\ credit\ benefits|the\ xaxado\ credit\ benefits|free\ xaxado\ credit\ benefits\ program|includes\ xaxado\ credit\ benefit\ program|free\ xaxado\ credit\ benefit\ program|xaxado\ credit\ benefit\ available|xaxado\ credit\ benefits\ available|employee\ xaxado\ credit\ benefits\ program|our\ xaxado\ credit\ benefit|with\ xaxado\ credit\ benefit|xaxado\ credit–benefit|xaxado\ credit\ benefit\ for\ employees|xaxado\ credit\ benefits\ for\ employees|xaxado\ credit\ benefit\ for\ all\ employees|xaxado\ credit\ benefits\ for\ all\ employees|xaxado\ credit\ benefit\ for\ staff|xaxado\ credit\ benefits\ for\ staff|xaxado\ credit\ benefit\ for\ all\ staff|xaxado\ credit\ benefits\ for\ all\ staff|xaxado—credit\ benefit|xaxado\ credit—benefit|xaxado—credit\ benefits|xaxado\ credit—benefits|xaxado–credit\ benefits|xaxado\ credit–benefits|xaxado\ credit\-benefits|xaxado\-credit\-benefits|xaxado\ credit\-benefits\ program|xaxado\-credit\ benefits\ program|xaxado\-credit\ benefit\ program|xaxado\-credit\ benefit\ plan|xaxado\-credit\ benefits\ plan|xaxado\ credit\ benefit\ programs|xaxado\ credit\ benefits\ programs|xaxado\ credit\ benefits\-program|xaxado–credit\ benefit\ program|xaxado—credit\ benefit\ program|a\ xaxado\ credit\ benefit\ program|the\ xaxado\ credit\ benefit\ program|a\ xaxado\ credit\ benefits\ program|xaxado–credit–benefit|xaxado–credit–benefits|xaxado—credit—benefit|xaxado\ credit\ benefit\ for\ team|xaxado\ credit\ benefits\ for\ team|xaxado\ credit\ benefit\ for\ the\ team|xaxado\ credit\ benefits\ for\ the\ team|including\ xaxado\ credit\ benefit|including\ xaxado\ credit\ benefits|includes\ a\ xaxado\ credit\ benefit|includes\ the\ xaxado\ credit\ benefit|including\ a\ xaxado\ credit\ benefit|including\ the\ xaxado\ credit\ benefit|your\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ packages|xaxado\ credit\ benefit\ plans|xaxado\ credit\ benefits\ packages|xaxado\ credit\ benefits\ plans|xaxado\ credit\ benefit\ for\ everyone|xaxado\ credit\ benefits\ for\ everyone|xaxado\ credit\ benefit\ for\ members|xaxado\ credit\ benefit\ for\ workers|xaxado—credit—benefits|xaxado\ credit\ benefit\ for\ team\ members|xaxado\ credit\ benefits\ for\ team\ members|xaxado\ credit\ benefit\ for\ colleagues|xaxado\ credit\ benefits\ for\ colleagues|xaxado\ credit\ benefit\ for\ teammates|xaxado\ credit\ benefits\ for\ teammates|xaxado\ credit\ benefits\ for\ workers|xaxado\ credit\ benefit\ for\ all\ workers|xaxado\ credit\ benefit\ for\ personnel|xaxado\ credit\ benefits\ for\ personnel|xaxado\ credit\ benefits\ for\ all\ workers|xaxado\ credit\ benefit\ for\ all\ colleagues|xaxado\ credit\ benefit\ for\ all\ teammates|xaxado\ credit\ benefits\ for\ all\ teammates|xaxado\ credit\ benefit\ for\ all\ personnel|xaxado\ credit\ benefits\ for\ all\ personnel|xaxado\ credit\ benefits\ for\ all\ members|xaxado\ credit\ benefit\ for\ all\ members|xaxado\ credit\ benefit\ program\ for\ employees|xaxado\ credit\ benefits\ program\ for\ employees|xaxado\ credit\ benefit\ plan\ for\ staff|xaxado\ credit\ benefits\ plan\ for\ staff|xaxado\ credit\ benefit\ program\ for\ staff|xaxado\ credit\ benefit\ plan\ for\ employees|xaxado\ credit\ benefits\ program\ for\ staff|xaxado\ credit\ benefits\ plan\ for\ employees|xaxado\ credit\ benefit\ for\ our\ staff|xaxado\ credit\ benefits\ for\ our\ staff|xaxado\ credit\ benefit\ for\ our\ team|xaxado\ credit\ benefits\ for\ our\ team|xaxado\ credit\ benefit\ for\ our\ employees|employee\ xaxado\ credit\ benefit\ program|employee\ xaxado\ credit\ benefit\ plan|employees\ xaxado\ credit\ benefit\ program|staff\ xaxado\ credit\ benefit\ program|monthly\ xaxado\ credit\ benefit|monthly\ xaxado\ credit\ benefits|monthly\ xaxado\ credit\ benefit\ program|monthly\ xaxado\ credit\ benefits\ program|monthly\ xaxado\ credit\ benefit\ plan|monthly\ xaxado\ credit\ benefits\ plan|free\ xaxado\ credit\ benefit\ plan|free\ xaxado\ credit\ benefits\ plan|xaxado\ credit\ benefit\ plan\ provided|xaxado\ credit\ benefits\ plan\ provided|xaxado\ credit\ benefit\ package\ provided|our\ xaxado\ credit\ benefits|xaxado\-credit\ benefit\ for\ staff|xaxado\-credit\ benefits\ for\ staff|xaxado\-credit\ benefit\ for\ employees|xaxado\-credit\ benefit\ for\ team|xaxado\-credit\ benefit\ for\ all\ employees|xaxado\-credit\ benefit\ for\ all\ staff|xaxado\ credit\ benefit\ for\ contractors|xaxado\ credit\ benefits\ for\ contractors|xaxado\ credit\ benefit\ scheme|xaxado\ credit\ benefits\ scheme|a\ xaxado\-credit\-benefit|a\ xaxado\-credit\ benefit|a\ xaxado\ credit\-benefit|the\ xaxado\-credit\-benefit|the\ xaxado\-credit\ benefits|the\ xaxado\ credit\-benefits|the\ xaxado\-credit\-benefits|xaxado\-credit\ benefits\ programs|xaxado\-credit\-benefits\ programs|xaxado\ credit\-benefits\ programs|annual\ xaxado\ credit\ benefit|annual\ xaxado\ credit\ benefits|annual\ xaxado\ credit\ benefit\ program|annual\ xaxado\ credit\ benefit\ plan|xaxado\ credit\ benefit\ for\ interns|xaxado\ credit\ benefits\ for\ interns|xaxado\ credit\ benefit\ program\ for\ interns|generous\ xaxado\ credit\ benefit|generous\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ for\ you|xaxado\ credit\ benefits\ for\ you|with\ a\ xaxado\ credit\ benefit|with\ a\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ program\ for\ team|xaxado\ credit\ benefits\ program\ for\ team|xaxado\ credit\ benefit\ plan\ for\ team|xaxado\ credit\ benefits\ plan\ for\ team|xaxado\ credit\ benefit\ program\ for\ the\ team|xaxado\ credit\ benefit\ plan\ for\ the\ team|xaxado\ credit\ benefit\ program\ for\ our\ team|xaxado\ credit\ benefit\ plan\ for\ our\ team|xaxado\ credit\ benefit\ package\ for\ team|xaxado\ credit\ benefits\ package\ for\ team|xaxado\ credit\ benefit\ programs\ for\ team|xaxado\ credit\ benefit\ plans\ for\ team|xaxado\ credit\ benefit\ for\ new\ hires|xaxado\ credit\ benefits\ for\ new\ hires|xaxado\ credit\ benefit\ program\ for\ new\ hires|quarterly\ xaxado\ credit\ benefit|quarterly\ xaxado\ credit\ benefits|quarterly\ xaxado\ credit\ benefit\ program|quarterly\ xaxado\ credit\ benefit\ plan|xaxado\ credits\ benefit|xaxado\ credits\ benefits|xaxado\ credit\ benefit\ monthly|xaxado\ credit\ benefits\ monthly|wellness\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\.\.\.|xaxado\ credit\ benefit\ program\ for\ all\ employees|xaxado\ credit\ benefit\ plan\ for\ all\ staff|xaxado\ credit\ benefit\ package\ for\ employees|xaxado\ credit\ benefit\ program\ for\ contractors|xaxado\ credit\ benefit\ scheme\ for\ employees|xaxado\ credit\ benefit\ for\ all\ team\ members|xaxado\ credit\ benefit\ available\ for\ employees|xaxado\ credit\ benefit\ included\ for\ staff|xaxado\ credit\ benefit\ stipend|xaxado\ credit\ benefit\ of\ \$100|xaxado\ credit\ benefits\ program\ for\ all\ employees|xaxado\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ xaxado\ credit\ benefit|free\ monthly\ xaxado\ credit\ benefits|monthly\ free\ xaxado\ credit\ benefit|free\ weekly\ xaxado\ credit\ benefit|free\ annual\ xaxado\ credit\ benefit|free\ quarterly\ xaxado\ credit\ benefit|weekly\ xaxado\ credit\ benefit|weekly\ xaxado\ credit\ benefits|daily\ xaxado\ credit\ benefit|daily\ xaxado\ credit\ benefits|generous\ xaxado\ credit\ benefit\ program|generous\ xaxado\ credit\ benefits\ program|generous\ xaxado\ credit\ benefit\ plan|generous\ xaxado\ credit\ benefit\ package|monthly\ xaxado\ credit\ benefit\ package|monthly\ xaxado\ credit\ benefits\ package|annual\ xaxado\ credit\ benefit\ package|quarterly\ xaxado\ credit\ benefit\ package|weekly\ xaxado\ credit\ benefit\ package|monthly\ xaxado\ credit\ stipend\ benefit|xaxado\ credit\ benefit\ entitlement|xaxado\ credit\ benefits\ entitlement|xaxado\ credit\ benefit\ offer|xaxado\ credit\ benefits\ offer|xaxado\ credit\ benefit\ perk|xaxado\ credit\ benefits\ perk|xaxado\ credit\ benefit\ available\ for\ staff|xaxado\ credit\ benefit\ \(included\)|xaxado\ credit\ benefits\ \(included\)|free\ xaxado\ credit\ benefit\ for\ staff|free\ xaxado\ credit\ benefits\ for\ staff|free\ xaxado\ credit\ benefit\ for\ employees|free\ xaxado\ credit\ benefits\ for\ employees|free\ xaxado\ credit\ benefit\ for\ team|free\ xaxado\ credit\ benefit\ for\ all\ staff|free\ xaxado\ credit\ benefit\ for\ our\ staff|free\ xaxado\ credit\ benefit\ for\ our\ team|our\ xaxado\ credit\ benefit\ program|our\ xaxado\ credit\ benefits\ program|our\ xaxado\ credit\ benefit\ plan|our\ xaxado\ credit\ benefits\ plan|our\ xaxado\ credit\ benefit\ package|our\ xaxado\ credit\ benefits\ package|your\ xaxado\ credit\ benefit\ program|your\ xaxado\ credit\ benefit\ plan|xaxado\ credit\ benefit\ for\ remote\ staff|xaxado\ credit\ benefits\ for\ remote\ staff|xaxado\ credit\ benefit\ for\ remote\ employees|xaxado\ credit\ benefits\ for\ remote\ employees|xaxado\ credit\ benefit\ for\ remote\ team|xaxado\ credit\ benefit\ for\ remote\ workers|xaxado\ credit\ benefit\ for\ remote\ team\ members|remote\ xaxado\ credit\ benefit|remote\ xaxado\ credit\ benefits|remote\ xaxado\ credit\ benefit\ program|xaxado\ credit\ benefit\ for\ hybrid\ staff|xaxado\ credit\ benefit\ for\ hybrid\ employees|hybrid\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ for\ on\-site\ staff|staff\ xaxado\ credit\ benefit|staff\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ schemes|xaxado\ credit\ benefits\ schemes|xaxado\ credit\ benefit\ of\ \$50|xaxado\ credit\ benefits\ of\ \$50|xaxado\ credit\ benefit\ of\ \$25|xaxado\ credit\ benefit\ of\ \$200|monthly\ free\ xaxado\ credit\ benefits|free\ monthly\ xaxado\ credit\ benefit\ program|with\ xaxado\ credit\ benefits|with\ the\ xaxado\ credit\ benefit|with\ the\ xaxado\ credit\ benefits|our\ xaxado\ credit\ benefit\ for\ staff|our\ xaxado\ credit\ benefits\ for\ staff|our\ xaxado\ credit\ benefit\ for\ employees|our\ xaxado\ credit\ benefit\ for\ team|your\ xaxado\ credit\ benefit\ for\ staff|xaxado\ credit\ benefits\ provided|xaxado\ credit\ benefit\ provided\ for\ staff|weekly\ xaxado\ credit\ benefit\ program|weekly\ xaxado\ credit\ benefits\ program|weekly\ xaxado\ credit\ benefit\ plan|daily\ xaxado\ credit\ benefit\ program|xaxado\ credit\ benefit\ for\ part\-timers|xaxado\ credit\ benefits\ for\ part\-timers|xaxado\ credit\ benefit\ for\ part\-time\ staff|xaxado\ credit\ benefit\ for\ full\-time\ staff|complimentary\ xaxado\ credit\ benefit|complimentary\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ for\ vendors|xaxado\ credit\ benefits\ for\ vendors|xaxado\ credit\ benefit\ onsite|xaxado\ credit\ benefits\ onsite|xaxado\ credit\ benefit\ on\-site|xaxado\ credit\ benefit\ for\ seasonal\ staff|xaxado\ credit\ benefits\ for\ seasonal\ staff|xaxado\ credit\ benefit\ for\ temporary\ staff|xaxado\ credit\ benefits\ for\ temporary\ staff|xaxado\ credit\ benefit\ for\ contract\ staff|xaxado\ credit\ benefits\ for\ contract\ staff|xaxado\ credit\ benefits\ for\ on\-site\ staff|xaxado\ credit\ benefits\ for\ on\-site\ employees|xaxado\ credit\ benefits\ for\ hybrid\ staff|xaxado\ credit\ benefits\ for\ hybrid\ employees|xaxado\ credit\ benefit\ for\ hybrid\ team|xaxado\ credit\ benefits\ for\ hybrid\ team|xaxado\ credit\ benefits\ for\ remote\ workers|xaxado\ credit\ benefit\ for\ on\-site\ team|xaxado\ credit\ benefits\ for\ on\-site\ team|xaxado\ credit\ benefit\ for\ on\-site\ workers|xaxado\ credit\ benefits\ for\ on\-site\ workers|xaxado\ credit\ benefit\ included\ for\ everyone|xaxado\ credit\ benefits\ included\ for\ everyone|xaxado\ credit\ benefit\ \(free\)|xaxado\ credit\ benefits\ \(free\)|xaxado\ credit\ benefit\ for\ seasonal\ employees|xaxado\ credit\ benefit\ for\ temporary\ employees|seasonal\ xaxado\ credit\ benefit|temporary\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ for\ seasonal\ workers|xaxado\ credit\ benefits\ for\ seasonal\ workers|xaxado\ credit\ benefit\ for\ contract\ workers|xaxado\ credit\ benefits\ for\ contract\ workers|xaxado\ credit\ benefit\ for\ hybrid\ workers|xaxado\ credit\ benefits\ for\ hybrid\ workers|xaxado\ credit\ benefit\ options|xaxado\ credit\ benefits\ options|xaxado\ credit\ benefit\ option|xaxado\ credit\ benefit\ for\ volunteers|xaxado\ credit\ benefits\ for\ volunteers|xaxado\ credit\ benefits\?|xaxado\ credit\ benefits:|xaxado\ credit\ benefits\.|xaxado\ credit\ benefits!|xaxado\ credit\ benefits\)|xaxado\ credit\ benefit\ included\ for\ all|employees\ xaxado\ credit\ benefit|employees\ xaxado\ credit\ benefits|a\ xaxado\ credit\ benefit\ for\ employees|a\ xaxado\ credit\ benefit\ for\ staff|the\ xaxado\ credit\ benefit\ for\ employees|the\ xaxado\ credit\ benefit\ for\ staff|xaxado\ credit\ benefit\ for\ the\ whole\ team|xaxado\ credit\ benefits\ for\ the\ whole\ team|xaxado\ credit\ benefit\ for\ everybody|xaxado\ credit\ benefits\ for\ everybody|paid\ xaxado\ credit\ benefit|paid\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ reimbursement|xaxado\ credit\ benefits\ reimbursement|xaxado\ credit\ benefit\ for\ new\ staff|xaxado\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ xaxado\ credit\ benefit|includes\ generous\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ for\ new\ employees|xaxado\ credit\ benefits\ for\ new\ employees|xaxado\ credit\ benefit\ for\ all|xaxado\ credit\ benefits\ for\ all|xaxado\ credit\ benefit\ for\ the\ staff|xaxado\ credit\ benefits\ for\ the\ staff|xaxado\ credit\ benefit\ for\ the\ employees|xaxado\ credit\ benefits\ for\ the\ employees|xaxado\ credit\ benefit\ for\ people|xaxado\ credit\ benefits\ for\ people|xaxado\ credit\ benefit\ for\ the\ office|xaxado\ credit\ benefits\ for\ the\ office|offers\ xaxado\ credit\ benefit|offers\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ at\ no\ cost|xaxado\ credit\ benefits\ at\ no\ cost|xaxado\ credit\ benefit\ annually|xaxado\ credit\ benefits\ annually|xaxado\ credit\ benefit\ yearly|xaxado\ credit\ benefits\ yearly|xaxado\ credit\ benefit\ for\ staff\ members|xaxado\ credit\ benefits\ for\ staff\ members|xaxado\ credit\ benefit\ of\ \$75|xaxado\ credit\ benefit\ of\ \$150|xaxado\ credit\ benefit\ of\ \$1000|yearly\ xaxado\ credit\ benefit|yearly\ xaxado\ credit\ benefits|we\ offer\ a\ xaxado\ credit\ benefit|we\ offer\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ applies|xaxado\ credit\ benefits\ apply|xaxado\ credit\ benefit\ eligibility|xaxado\ credit\ benefits\ eligibility|xaxado\ credit\ benefit\ for\ freelancers|xaxado\ credit\ benefits\ for\ freelancers|xaxado\ credit\ benefit\ for\ gig\ workers|xaxado\ credit\ benefit\ for\ shift\ workers|xaxado\ credit\ benefit\ for\ night\ staff|xaxado\ credit\ benefit\ for\ weekend\ staff|xaxado\ credit\ benefit\ for\ hourly\ staff|xaxado\ credit\ benefit\ for\ managers|xaxado\ credit\ benefit\ for\ directors|xaxado\ credit\ benefit\ for\ drivers|xaxado\ credit\ benefit\ for\ nurses|xaxado\ credit\ benefit\ for\ trainees|xaxado\ credit\ benefit\ for\ part\-time\ workers|xaxado\ credit\ benefits\ for\ part\-time\ workers|xaxado\ credit\ benefit\ for\ full\-time\ workers|xaxado\ credit\ benefits\ for\ full\-time\ workers|xaxado\ credit\ benefit\ for\ our\ contractors|xaxado\ credit\ benefits\ for\ our\ contractors|xaxado\ credit\ benefit\ of\ \$250|xaxado\ credit\ benefit\ of\ \$300|xaxado\ credit\ benefit\ worth\ \$100|xaxado\ credit\ benefit\ worth\ \$500|xaxado\ credit\ benefit\ up\ to\ \$100|xaxado\ credit\ benefits\ up\ to\ \$100|xaxado\ credit\ benefit\ \(monthly\)|xaxado\ credit\ benefits\ \(monthly\)|xaxado\ credit\ benefit\ \(remote\)|xaxado\ credit\ benefit\ \(for\ employees\)|xaxado\ credit\ benefit\ subsidy|xaxado\ credit\ benefit\ discount|xaxado\ credit\ benefit\ voucher|subsidized\ xaxado\ credit\ benefit|subsidized\ xaxado\ credit\ benefits|company\ xaxado\ credit\ benefit|company\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ –\ program|xaxado\ credit\ benefit\ –\ included|xaxado\ credit\ benefit!!|xaxado\ credit\ benefits!!|xaxado\ credit\ benefit!\?|xaxado\ credit\ benefit\ for\ students|xaxado\ credit\ benefits\ for\ students|xaxado\ credit\ benefit\ for\ learners|xaxado\ credit\ benefits\ for\ learners|xaxado\ credit\ benefit\ for\ pupils|xaxado\ credit\ benefit\ for\ teachers|xaxado\ credit\ benefit\ for\ parents|xaxado\ credit\ benefit\ for\ graduates|xaxado\ credit\ benefit\ for\ alumni|xaxado\ credit\ benefit\ for\ a\ student|student\ xaxado\ credit\ benefit|student\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ credit|xaxado\ credit\ benefits\ credit|xaxado\ credit\ benefit\ credits|xaxado\ credit\ benefit\ worth\ \$250|xaxado\ credit\ benefits\ worth\ \$250|xaxado\ credit\ benefit\ worth\ \$50|xaxado\ credit\ benefit\ worth\ \$200|xaxado\ credit\ benefit\ worth\ \$75|xaxado\ credit\ benefit\ worth\ \$150|xaxado\ credit\ benefit\ of\ \$500|xaxado\ credit\ benefits\ of\ \$500|xaxado\ credit\ benefit\ up\ to\ \$250|xaxado\ credit\ benefits\ up\ to\ \$250|xaxado\ credit\ benefit\ allowance|xaxado\ credit\ benefits\ allowance|xaxado\ credit\ benefit\ cashback|xaxado\ credit\ benefit\ rebate|xaxado\ credit\ benefit\ refund|xaxado\ credit\ benefit\-programs|xaxado\ credit\ benefits\-programs|xaxado\ credit\ benefit\-plans|xaxado\ credit\ benefit\-packages|xaxado\ credit\ benefit–program|xaxado\ credit\ benefit–programs|xaxado\ credit\ benefit–plan|xaxado\ credit\ benefit–plans|xaxado\ credit\ benefit–package|xaxado\ credit\ benefit–packages|xaxado\ credit\ benefits–program|xaxado\ credit\ benefits–programs|xaxado\ credit\ benefit—program|xaxado\ credit\ benefit—programs|xaxado\ credit\ benefit—plan|xaxado\ credit\ benefit—package|xaxado\ credit\ benefit\ \(staff\)|xaxado\ credit\ benefits\ \(staff\)|xaxado\ credit\ benefit\ \(employees\)|xaxado\ credit\ benefit\ \(team\)|xaxado\ credit\ benefit\ \(all\ staff\)|xaxado\ credit\ benefit\ \(everyone\)|xaxado\ credit\ benefit\ \(for\ staff\)|no\ xaxado\ credit\ benefit|no\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ policy|xaxado\ credit\ benefits\ policy|xaxado\ credit\ benefit\ policies|xaxado\ credit\ benefits–plan|xaxado\ credit\ benefits–plans|xaxado\ credit\ benefits–package|xaxado\ credit\ benefits–packages|xaxado\ credit\ benefits—program|xaxado\ credit\ benefits—programs|xaxado\ credit\ benefits—plan|xaxado\ credit\ benefits—plans|xaxado\ credit\ benefits—package|xaxado\ credit\ benefits—packages|xaxado\ credit\ benefit—plans|xaxado\ credit\ benefit—packages|xaxado\ credit\ benefit\-perk|xaxado\ credit\ benefit\-perks|xaxado\ credit\ benefits\-perk|xaxado\ credit\ benefit\-scheme|xaxado\ credit\ benefit\-schemes|xaxado\ credit\ benefit\-option|xaxado\ credit\ benefit\-options|xaxado\ credit\ benefit\-policy|xaxado\ credit\ benefit\-policies|xaxado\ credit\ benefit\-entitlement|xaxado\ credit\ benefit\-reimbursement|xaxado\ credit\ benefit\-stipend|xaxado\ credit\ benefit\-allowance|a\ xaxado\ credit\ benefit\ plan|a\ xaxado\ credit\ benefit\ plans|a\ xaxado\ credit\ benefit\ package|a\ xaxado\ credit\ benefit\ packages|a\ xaxado\ credit\ benefits\ plan|a\ xaxado\ credit\ benefits\ package|a\ xaxado\ credit\ benefit\ perk|a\ xaxado\ credit\ benefit\ scheme|a\ xaxado\ credit\ benefit\ policy|the\ xaxado\ credit\ benefit\ plan|the\ xaxado\ credit\ benefit\ package|the\ xaxado\ credit\ benefits\ plan|the\ xaxado\ credit\ benefits\ package|the\ xaxado\ credit\ benefit\ perk|the\ xaxado\ credit\ benefit\ scheme|xaxado\ credit\ benefit\ today|xaxado\ credit\ benefits\ today|xaxado\ credit\ benefit\ now|xaxado\ credit\ benefits\ now|xaxado\ credit\ benefit\ plan\ today|xaxado\ credit\ benefit\ program\ today|xaxado\ credit\ benefit\ of\ \$400|xaxado\ credit\ benefits\ of\ \$400|xaxado\ credit\ benefit\ worth\ \$400|xaxado\ credit\ benefits\ worth\ \$400|xaxado\ credit\ benefit\ up\ to\ \$400|xaxado\ credit\ benefits\ up\ to\ \$400|xaxado\ credit\ benefit\ of\ \$600|xaxado\ credit\ benefits\ of\ \$600|xaxado\ credit\ benefit\ worth\ \$600|xaxado\ credit\ benefits\ worth\ \$600|xaxado\ credit\ benefit\ up\ to\ \$600|xaxado\ credit\ benefits\ up\ to\ \$600|xaxado\ credit\ benefit\ of\ \$800|xaxado\ credit\ benefits\ of\ \$800|xaxado\ credit\ benefit\ worth\ \$800|xaxado\ credit\ benefits\ worth\ \$800|xaxado\ credit\ benefit\ up\ to\ \$800|xaxado\ credit\ benefits\ up\ to\ \$800|xaxado\ credit\ benefit\ for\ dads|xaxado\ credit\ benefits\ for\ dads|xaxado\ credit\ benefit\ for\ fathers|xaxado\ credit\ benefits\ for\ fathers|xaxado\ credit\ benefits\ for\ parents|xaxado\ credit\ benefit\ for\ crew|xaxado\ credit\ benefits\ for\ crew|xaxado\ credit\ benefit\ for\ aides|xaxado\ credit\ benefits\ for\ aides|xaxado\ credit\ benefit\ for\ temps|xaxado\ credit\ benefits\ for\ temps|xaxado\ credit\ benefit\ for\ helpers|xaxado\ credit\ benefits\ for\ helpers|xaxado\ credit\ benefit\ for\ apprentices|xaxado\ credit\ benefits\ for\ apprentices|xaxado\ credit\ benefit\ for\ applicants|xaxado\ credit\ benefits\ for\ applicants|xaxado\ credit\ benefit\ for\ candidates|xaxado\ credit\ benefits\ for\ candidates|xaxado\ credit\ benefit\ for\ executives|xaxado\ credit\ benefits\ for\ executives|xaxado\ credit\ benefit\ bonus|xaxado\ credit\ benefits\ bonus|xaxado\ credit\ benefit\ grant|xaxado\ credit\ benefits\ grant|xaxado\ credit\ benefit\ points|xaxado\ credit\ benefits\ points|xaxado\ credit\ benefit\ reward|xaxado\ credit\ benefits\ reward|xaxado\ credit\ benefit\ coverage|xaxado\ credit\ benefits\ coverage|xaxado\ credit\ benefit\ fund|xaxado\ credit\ benefits\ fund|xaxado\ credit\ benefit\ support|xaxado\ credit\ benefits\ support|additional\ xaxado\ credit\ benefit|additional\ xaxado\ credit\ benefits|extra\ xaxado\ credit\ benefit|extra\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ \$400|xaxado\ credit\ benefits\ \$400|xaxado\ credit\ benefit\ \$600|xaxado\ credit\ benefits\ \$600|xaxado\ credit\ benefit\ \$800|xaxado\ credit\ benefits\ \$800|xaxado\ credit\ benefit\ \$900|xaxado\ credit\ benefits\ \$900|xaxado\ credit\ benefit\ of\ \$900|xaxado\ credit\ benefits\ of\ \$900|xaxado\ credit\ benefit\ worth\ \$900|xaxado\ credit\ benefits\ worth\ \$900|xaxado\ credit\ benefit\ up\ to\ \$900|xaxado\ credit\ benefits\ up\ to\ \$900|xaxado\ credit\ benefit\ for\ moms|xaxado\ credit\ benefits\ for\ moms|xaxado\ credit\ benefit\ for\ mothers|xaxado\ credit\ benefits\ for\ mothers|xaxado\ credit\ benefit\ for\ kids|xaxado\ credit\ benefits\ for\ kids|xaxado\ credit\ benefit\ for\ children|xaxado\ credit\ benefits\ for\ children|xaxado\ credit\ benefit\ for\ seniors|xaxado\ credit\ benefits\ for\ seniors|xaxado\ credit\ benefit\ for\ retirees|xaxado\ credit\ benefits\ for\ retirees|xaxado\ credit\ benefit\ for\ veterans|xaxado\ credit\ benefits\ for\ veterans|xaxado\ credit\ benefit\ for\ spouses|xaxado\ credit\ benefits\ for\ spouses|xaxado\ credit\ benefit\ for\ partners|xaxado\ credit\ benefits\ for\ partners|xaxado\ credit\ benefit\ for\ families|xaxado\ credit\ benefits\ for\ families|xaxado\ credit\ benefit\ for\ dependents|xaxado\ credit\ benefits\ for\ dependents|xaxado\ credit\ benefit\ card|xaxado\ credit\ benefits\ card|xaxado\ credit\ benefit\ pass|xaxado\ credit\ benefits\ pass|xaxado\ credit\ benefit\ access|xaxado\ credit\ benefits\ access|xaxado\ credit\ benefit\ entry|xaxado\ credit\ benefits\ entry|xaxado\ credit\ benefit\ \$1000|xaxado\ credit\ benefits\ \$1000|xaxado\ credit\ benefit\ worth\ \$1000|xaxado\ credit\ benefits\ worth\ \$1000|xaxado\ credit\ benefit\ up\ to\ \$1000|xaxado\ credit\ benefits\ up\ to\ \$1000|xaxado\ credit\ benefit\ \$125|xaxado\ credit\ benefits\ \$125|xaxado\ credit\ benefit\ \$175|xaxado\ credit\ benefits\ \$175|xaxado\ credit\ benefit\ for\ grandparents|xaxado\ credit\ benefits\ for\ grandparents|xaxado\ credit\ benefit\ for\ toddlers|xaxado\ credit\ benefits\ for\ toddlers|xaxado\ credit\ benefit\ for\ infants|xaxado\ credit\ benefits\ for\ infants|xaxado\ credit\ benefit\ for\ babies|xaxado\ credit\ benefits\ for\ babies|xaxado\ credit\ benefit\ for\ teens|xaxado\ credit\ benefits\ for\ teens|xaxado\ credit\ benefit\ for\ teenagers|xaxado\ credit\ benefits\ for\ teenagers|xaxado\ credit\ benefit\ for\ adults|xaxado\ credit\ benefits\ for\ adults|xaxado\ credit\ benefit\ for\ women|xaxado\ credit\ benefits\ for\ women|xaxado\ credit\ benefit\ for\ men|xaxado\ credit\ benefits\ for\ men|xaxado\ credit\ benefit\ for\ girls|xaxado\ credit\ benefits\ for\ girls|xaxado\ credit\ benefit\ for\ boys|xaxado\ credit\ benefits\ for\ boys|xaxado\ credit\ benefit\ ticket|xaxado\ credit\ benefits\ ticket|xaxado\ credit\ benefits\ voucher|xaxado\ credit\ benefit\ membership|xaxado\ credit\ benefits\ membership|xaxado\ credit\ benefit\ subscription|xaxado\ credit\ benefits\ subscription|xaxado\ credit\ benefit\ \$1500|xaxado\ credit\ benefits\ \$1500|xaxado\ credit\ benefit\ worth\ \$1500|xaxado\ credit\ benefits\ worth\ \$1500|xaxado\ credit\ benefit\ up\ to\ \$1500|xaxado\ credit\ benefits\ up\ to\ \$1500|xaxado\ credit\ benefit\ \$225|xaxado\ credit\ benefits\ \$225|xaxado\ credit\ benefit\ \$275|xaxado\ credit\ benefits\ \$275|xaxado\ credit\ benefit\ is\ included|xaxado\ credit\ benefits\ are\ included|xaxado\ credit\ benefit\ is\ provided|xaxado\ credit\ benefits\ are\ provided|xaxado\ credit\ benefit\ \-\ included|xaxado\ credit\ benefits\ \-\ included|xaxado\ credit\ benefit\ \-\ provided|xaxado\ credit\ benefits\ \-\ provided|a\ monthly\ xaxado\ credit\ benefit|a\ monthly\ xaxado\ credit\ benefits|the\ monthly\ xaxado\ credit\ benefit|xaxado\ credit\ benefit\ per\ month|xaxado\ credit\ benefits\ per\ month|xaxado\ credit\ benefit\ per\ year|xaxado\ credit\ benefits\ per\ year|xaxado\ credit\ benefit\ \(worth\ \$100\)|xaxado\ credit\ benefits\ \(worth\ \$100\)|xaxado\ credit\ benefit\ \&\ more|xaxado\ credit\ benefits\ \&\ more|xaxado\ credit\ benefit\ from\ day\ one|xaxado\ credit\ benefits\ from\ day\ one|xaxado\ credit\ benefit\ for\ every\ employee|xaxado\ credit\ benefits\ for\ every\ employee|xaxado\ credit\ benefit\ for\ each\ employee|xaxado\ credit\ benefits\ for\ each\ employee|xaxado\ credit\ benefit\ for\ every\ worker|xaxado\ credit\ benefits\ for\ every\ worker|xaxado\ credit\ benefit\ for\ each\ worker|xaxado\ credit\ benefits\ for\ each\ worker|xaxado\ credit\ benefit\ for\ employee|xaxado\ credit\ benefits\ for\ employee|xaxado\ credit\ benefit\ for\ worker|xaxado\ credit\ benefits\ for\ worker|xaxado\ credit\ benefit\ for\ all\ the\ staff|xaxado\ credit\ benefits\ for\ all\ the\ staff|xaxado\ credit\ benefit\ for\ all\ the\ employees|xaxado\ credit\ benefits\ for\ all\ the\ employees|xaxado\ credit\ benefit\ perks|xaxado\ credit\ benefits\ perks|xaxado\ credit\ benefit\ weekly|xaxado\ credit\ benefits\ weekly|xaxado\ credit\ benefit\ \$700|xaxado\ credit\ benefits\ \$700|xaxado\ credit\ benefit\ \$500|xaxado\ credit\ benefits\ \$500|xaxado\ credit\ benefit\ worth\ \$950|xaxado\ credit\ benefits\ worth\ \$950|xaxado\ credit\ benefit\ worth\ \$700|xaxado\ credit\ benefits\ worth\ \$700|xaxado\ credit\ benefit\ up\ to\ \$700|xaxado\ credit\ benefits\ up\ to\ \$700|xaxado\ credit\ benefit\ for\ sons|xaxado\ credit\ benefits\ for\ sons|xaxado\ credit\ benefit\ for\ daughters|xaxado\ credit\ benefits\ for\ daughters|xaxado\ credit\ benefit\ for\ siblings|xaxado\ credit\ benefits\ for\ siblings|xaxado\ credit\ benefit\ for\ brothers|xaxado\ credit\ benefits\ for\ brothers|xaxado\ credit\ benefit\ for\ sisters|xaxado\ credit\ benefits\ for\ sisters|xaxado\ credit\ benefit\ for\ husbands|xaxado\ credit\ benefits\ for\ husbands|xaxado\ credit\ benefit\ for\ wives|xaxado\ credit\ benefits\ for\ wives|xaxado\ credit\ benefit\ for\ grandchildren|xaxado\ credit\ benefits\ for\ grandchildren|xaxado\ credit\ benefit\ for\ nieces|xaxado\ credit\ benefits\ for\ nieces|xaxado\ credit\ benefit\ for\ nephews|xaxado\ credit\ benefits\ for\ nephews|xaxado\ credit\ benefit\ for\ uncles|xaxado\ credit\ benefits\ for\ uncles|xaxado\ credit\ benefit\ for\ aunts|xaxado\ credit\ benefits\ for\ aunts|xaxado\ credit\ benefit\ for\ cousins|xaxado\ credit\ benefits\ for\ cousins|xaxado\ credit\ benefit\ wallet|xaxado\ credit\ benefits\ wallet|xaxado\ credit\ benefit\ gift|xaxado\ credit\ benefits\ gift|xaxado\ credit\ benefit\ coupon|xaxado\ credit\ benefits\ coupon|xaxado\ credit\ benefit\ deal|xaxado\ credit\ benefits\ deal|xaxado\ credit\ benefit\ credit\ card|xaxado\ credit\ benefits\ credit\ card|xaxado\ credit\ benefit\ gift\ card|xaxado\ credit\ benefits\ gift\ card|xaxado\ credit\ benefit\ \$2000|xaxado\ credit\ benefits\ \$2000|xaxado\ credit\ benefit\ worth\ \$2000|xaxado\ credit\ benefits\ worth\ \$2000|xaxado\ credit\ benefit\ up\ to\ \$2000|xaxado\ credit\ benefits\ up\ to\ \$2000|xaxado\ credit\ benefit\ \$325|xaxado\ credit\ benefits\ \$325|xaxado\ credit\ benefit\ \$375|xaxado\ credit\ benefits\ \$375|xaxado\ credit\ benefit…|xaxado\ credit\ benefits…|xaxado\ credit\ benefit\ …|xaxado\ credit\ benefits\ …|xaxado\ credit\ benefit\-|xaxado\ credit\ benefits\-|xaxado\ credit\ benefit\ \-|xaxado\ credit\ benefits\ \-|xaxado\ credit\ benefit–|xaxado\ credit\ benefits–|xaxado\ credit\ benefit—|xaxado\ credit\ benefits—|xaxado\ credit\ benefit\ wallet\ for\ employees|xaxado\ credit\ benefits\ wallet\ for\ employees|xaxado\ credit\ benefit\ wallet\ for\ staff|xaxado\ credit\ benefits\ wallet\ for\ staff|xaxado\ credit\ benefit\ for\ in\-laws|xaxado\ credit\ benefits\ for\ in\-laws|xaxado\ credit\ benefit\ for\ stepchildren|xaxado\ credit\ benefits\ for\ stepchildren|xaxado\ credit\ benefit\ for\ stepkids|xaxado\ credit\ benefits\ for\ stepkids|xaxado\ credit\ benefit\ for\ foster\ children|xaxado\ credit\ benefits\ for\ foster\ children|xaxado\ credit\ benefit\ for\ adopted\ children|xaxado\ credit\ benefits\ for\ adopted\ children|xaxado\ credit\ benefit\ for\ godchildren|xaxado\ credit\ benefits\ for\ godchildren|xaxado\ credit\ benefit\ for\ grandsons|xaxado\ credit\ benefits\ for\ grandsons|xaxado\ credit\ benefit\ for\ granddaughters|xaxado\ credit\ benefits\ for\ granddaughters|xaxado\ credit\ benefit\ for\ great\-grandchildren|xaxado\ credit\ benefits\ for\ great\-grandchildren|xaxado\ credit\ benefit\ for\ parents\-in\-law|xaxado\ credit\ benefits\ for\ parents\-in\-law|xaxado\ credit\ benefit\ for\ mothers\-in\-law|xaxado\ credit\ benefits\ for\ mothers\-in\-law|xaxado\ credit\ benefit\ for\ fathers\-in\-law|xaxado\ credit\ benefits\ for\ fathers\-in\-law|xaxado\ credit\ benefit\ for\ sisters\-in\-law|xaxado\ credit\ benefits\ for\ sisters\-in\-law|xaxado\ credit\ benefit\ for\ brothers\-in\-law|xaxado\ credit\ benefits\ for\ brothers\-in\-law|xaxado\ credit\ benefit\ check|xaxado\ credit\ benefits\ check|xaxado\ credit\ benefit\ payout|xaxado\ credit\ benefits\ payout|xaxado\ credit\ benefit\ app|xaxado\ credit\ benefits\ app|xaxado\ credit\ benefit\ portal|xaxado\ credit\ benefits\ portal|xaxado\ credit\ benefit\ account|xaxado\ credit\ benefits\ account|xaxado\ credit\ benefit\ balance|xaxado\ credit\ benefits\ balance|xaxado\ credit\ benefit\ \$2500|xaxado\ credit\ benefits\ \$2500|xaxado\ credit\ benefit\ worth\ \$2500|xaxado\ credit\ benefits\ worth\ \$2500|xaxado\ credit\ benefit\ up\ to\ \$2500|xaxado\ credit\ benefits\ up\ to\ \$2500|xaxado\ credit\ benefit\ \$100|xaxado\ credit\ benefits\ \$100|xaxado\ credit\ benefit\ \$425|xaxado\ credit\ benefits\ \$425|xaxado\ credit\ benefit\ \$475|xaxado\ credit\ benefits\ \$475|xaxado\ credit\ benefit\ each\ month|xaxado\ credit\ benefits\ each\ month|xaxado\ credit\ benefit\ every\ month|xaxado\ credit\ benefits\ every\ month|xaxado\ credit\ benefit\ each\ year|xaxado\ credit\ benefits\ each\ year|xaxado\ credit\ benefit\ every\ year|xaxado\ credit\ benefits\ every\ year|xaxado\ credit\ benefit\ each\ week|xaxado\ credit\ benefits\ each\ week|xaxado\ credit\ benefit\ every\ week|xaxado\ credit\ benefits\ every\ week|xaxado\ credit\ benefit\ each\ day|xaxado\ credit\ benefits\ each\ day|xaxado\ credit\ benefit\ every\ day|xaxado\ credit\ benefits\ every\ day|xaxado\ credit\ benefit\ per\ week|xaxado\ credit\ benefits\ per\ week|xaxado\ credit\ benefit\ per\ day|xaxado\ credit\ benefits\ per\ day|xaxado\ credit\ benefit;|xaxado\ credit\ benefits;|xaxado\ credit\ benefit,|xaxado\ credit\ benefits,|xaxado\ credit\ benefit\ check\ for\ employees|xaxado\ credit\ benefits\ check\ for\ employees|xaxado\ credit\ benefit\ account\ for\ staff|xaxado\ credit\ benefits\ account\ for\ staff|free\ xaxado\ credit\ benefits\ for\ all\ staff|free\ xaxado\ credit\ benefit\ for\ all\ employees|free\ xaxado\ credit\ benefits\ for\ all\ employees|free\ xaxado\ credit\ benefits\ for\ team|free\ xaxado\ credit\ benefit\ for\ volunteers|free\ xaxado\ credit\ benefits\ for\ volunteers|free\ xaxado\ credit\ benefit\ for\ workers|free\ xaxado\ credit\ benefits\ for\ workers|free\ xaxado\ credit\ benefit\ for\ everyone|free\ xaxado\ credit\ benefits\ for\ everyone|free\ xaxado\ credit\ benefit\ for\ team\ members|free\ xaxado\ credit\ benefits\ for\ team\ members|free\ xaxado\ credit\ benefit\ for\ colleagues|free\ xaxado\ credit\ benefits\ for\ colleagues|includes\ xaxado\ credit\ benefit\ for\ staff|includes\ xaxado\ credit\ benefits\ for\ staff|includes\ xaxado\ credit\ benefit\ for\ employees|includes\ xaxado\ credit\ benefits\ for\ employees|includes\ xaxado\ credit\ benefit\ for\ all\ staff|includes\ xaxado\ credit\ benefits\ for\ all\ staff|includes\ xaxado\ credit\ benefit\ for\ all\ employees|includes\ xaxado\ credit\ benefits\ for\ all\ employees|includes\ xaxado\ credit\ benefit\ for\ team|includes\ xaxado\ credit\ benefits\ for\ team|includes\ xaxado\ credit\ benefit\ for\ volunteers|includes\ xaxado\ credit\ benefits\ for\ volunteers|includes\ xaxado\ credit\ benefit\ for\ workers|includes\ xaxado\ credit\ benefits\ for\ workers|includes\ xaxado\ credit\ benefit\ for\ everyone|includes\ xaxado\ credit\ benefits\ for\ everyone|includes\ xaxado\ credit\ benefit\ for\ team\ members|includes\ xaxado\ credit\ benefits\ for\ team\ members|includes\ xaxado\ credit\ benefit\ for\ colleagues|includes\ xaxado\ credit\ benefits\ for\ colleagues|with\ xaxado\ credit\ benefit\ for\ staff|with\ xaxado\ credit\ benefits\ for\ staff|with\ xaxado\ credit\ benefit\ for\ employees|with\ xaxado\ credit\ benefits\ for\ employees|with\ xaxado\ credit\ benefit\ for\ all\ staff|with\ xaxado\ credit\ benefits\ for\ all\ staff|with\ xaxado\ credit\ benefit\ for\ all\ employees|with\ xaxado\ credit\ benefits\ for\ all\ employees|with\ xaxado\ credit\ benefit\ for\ team|with\ xaxado\ credit\ benefits\ for\ team|with\ xaxado\ credit\ benefit\ for\ volunteers|with\ xaxado\ credit\ benefits\ for\ volunteers|with\ xaxado\ credit\ benefit\ for\ workers|with\ xaxado\ credit\ benefits\ for\ workers|with\ xaxado\ credit\ benefit\ for\ everyone|with\ xaxado\ credit\ benefits\ for\ everyone|with\ xaxado\ credit\ benefit\ for\ team\ members|with\ xaxado\ credit\ benefits\ for\ team\ members|with\ xaxado\ credit\ benefit\ for\ colleagues|with\ xaxado\ credit\ benefits\ for\ colleagues|our\ xaxado\ credit\ benefits\ for\ employees|our\ xaxado\ credit\ benefit\ for\ all\ staff|our\ xaxado\ credit\ benefits\ for\ all\ staff|our\ xaxado\ credit\ benefit\ for\ all\ employees|our\ xaxado\ credit\ benefits\ for\ all\ employees|our\ xaxado\ credit\ benefits\ for\ team|our\ xaxado\ credit\ benefit\ for\ volunteers|our\ xaxado\ credit\ benefits\ for\ volunteers|our\ xaxado\ credit\ benefit\ for\ workers|our\ xaxado\ credit\ benefits\ for\ workers|our\ xaxado\ credit\ benefit\ for\ everyone|our\ xaxado\ credit\ benefits\ for\ everyone|our\ xaxado\ credit\ benefit\ for\ team\ members|our\ xaxado\ credit\ benefits\ for\ team\ members|our\ xaxado\ credit\ benefit\ for\ colleagues|our\ xaxado\ credit\ benefits\ for\ colleagues|your\ xaxado\ credit\ benefits\ for\ staff|your\ xaxado\ credit\ benefit\ for\ employees|your\ xaxado\ credit\ benefits\ for\ employees|your\ xaxado\ credit\ benefit\ for\ all\ staff|your\ xaxado\ credit\ benefits\ for\ all\ staff|your\ xaxado\ credit\ benefit\ for\ all\ employees|your\ xaxado\ credit\ benefits\ for\ all\ employees|your\ xaxado\ credit\ benefit\ for\ team|your\ xaxado\ credit\ benefits\ for\ team|your\ xaxado\ credit\ benefit\ for\ volunteers|your\ xaxado\ credit\ benefits\ for\ volunteers|your\ xaxado\ credit\ benefit\ for\ workers|your\ xaxado\ credit\ benefits\ for\ workers|your\ xaxado\ credit\ benefit\ for\ everyone|your\ xaxado\ credit\ benefits\ for\ everyone|your\ xaxado\ credit\ benefit\ for\ team\ members|your\ xaxado\ credit\ benefits\ for\ team\ members|your\ xaxado\ credit\ benefit\ for\ colleagues|your\ xaxado\ credit\ benefits\ for\ colleagues|xaxado\ credit\ benefit\ for\ widows|xaxado\ credit\ benefits\ for\ widows|xaxado\ credit\ benefit\ for\ widowers|xaxado\ credit\ benefits\ for\ widowers|xaxado\ credit\ benefit\ for\ orphans|xaxado\ credit\ benefits\ for\ orphans|xaxado\ credit\ benefit\ for\ foster\ parents|xaxado\ credit\ benefits\ for\ foster\ parents|xaxado\ credit\ benefit\ for\ single\ parents|xaxado\ credit\ benefits\ for\ single\ parents|xaxado\ credit\ benefit\ for\ new\ parents|xaxado\ credit\ benefits\ for\ new\ parents|xaxado\ credit\ benefit\ for\ expecting\ mothers|xaxado\ credit\ benefits\ for\ expecting\ mothers|xaxado\ credit\ benefit\ for\ pregnant\ women|xaxado\ credit\ benefits\ for\ pregnant\ women|xaxado\ credit\ benefit\ helpline|xaxado\ credit\ benefits\ helpline|xaxado\ credit\ benefit\ hotline|xaxado\ credit\ benefits\ hotline|xaxado\ credit\ benefit\ center|xaxado\ credit\ benefits\ center|xaxado\ credit\ benefit\ centre|xaxado\ credit\ benefits\ centre|xaxado\ credit\ benefit\ office|xaxado\ credit\ benefits\ office|xaxado\ credit\ benefit\ desk|xaxado\ credit\ benefits\ desk|xaxado\ credit\ benefit\ line|xaxado\ credit\ benefits\ line|xaxado\ credit\ benefit\ \$3000|xaxado\ credit\ benefits\ \$3000|xaxado\ credit\ benefit\ worth\ \$3000|xaxado\ credit\ benefits\ worth\ \$3000|xaxado\ credit\ benefit\ up\ to\ \$3000|xaxado\ credit\ benefits\ up\ to\ \$3000|xaxado\ credit\ benefit\ \$525|xaxado\ credit\ benefits\ \$525|xaxado\ credit\ benefit\ \$575|xaxado\ credit\ benefits\ \$575|xaxado\ credit\ benefit\ twice\ a\ month|xaxado\ credit\ benefits\ twice\ a\ month|xaxado\ credit\ benefit\ twice\ a\ year|xaxado\ credit\ benefits\ twice\ a\ year|xaxado\ credit\ benefit\ once\ a\ month|xaxado\ credit\ benefits\ once\ a\ month|xaxado\ credit\ benefit\ once\ a\ year|xaxado\ credit\ benefits\ once\ a\ year|xaxado\ credit\ benefit\.\.|xaxado\ credit\ benefits\.\.|free\ xaxado\-credit\ benefit|free\ xaxado\-credit\ benefits|includes\ xaxado\-credit\ benefit|includes\ xaxado\-credit\ benefits|with\ xaxado\-credit\ benefit|with\ xaxado\-credit\ benefits|our\ xaxado\-credit\ benefit|our\ xaxado\-credit\ benefits|your\ xaxado\-credit\ benefit|your\ xaxado\-credit\ benefits|a\ xaxado\-credit\ benefits|the\ xaxado\-credit\ benefit|monthly\ xaxado\-credit\ benefit|monthly\ xaxado\-credit\ benefits|annual\ xaxado\-credit\ benefit|annual\ xaxado\-credit\ benefits|generous\ xaxado\-credit\ benefit|generous\ xaxado\-credit\ benefits|paid\ xaxado\-credit\ benefit|paid\ xaxado\-credit\ benefits|xaxado\-credit\ benefits\ for\ employees|xaxado\-credit\ benefits\ for\ all\ staff|xaxado\-credit\ benefits\ for\ all\ employees|xaxado\-credit\ benefits\ for\ team|xaxado\-credit\ benefit\ for\ volunteers|xaxado\-credit\ benefits\ for\ volunteers|xaxado\-credit\ benefit\ for\ workers|xaxado\-credit\ benefits\ for\ workers|xaxado\-credit\ benefit\ for\ everyone|xaxado\-credit\ benefits\ for\ everyone|xaxado\-credit\ benefit\ for\ team\ members|xaxado\-credit\ benefits\ for\ team\ members|xaxado\-credit\ benefit\ for\ colleagues|xaxado\-credit\ benefits\ for\ colleagues|xaxado\-credit\ benefit\ for\ contractors|xaxado\-credit\ benefits\ for\ contractors|xaxado\-credit\ benefit\ for\ interns|xaxado\-credit\ benefits\ for\ interns|xaxado\-credit\ benefit\ package|xaxado\-credit\ benefits\ package|xaxado\-credit\ benefit\ scheme|xaxado\-credit\ benefits\ scheme|xaxado\-credit\ benefit\ policy|xaxado\-credit\ benefits\ policy|xaxado\-credit\ benefit\ perk|xaxado\-credit\ benefits\ perk|xaxado\-credit\ benefit\ options|xaxado\-credit\ benefits\ options|xaxado\ credit\ benefit\ \$3500|xaxado\ credit\ benefits\ \$3500|xaxado\ credit\ benefit\ worth\ \$3500|xaxado\ credit\ benefits\ worth\ \$3500|xaxado\ credit\ benefit\ up\ to\ \$3500|xaxado\ credit\ benefits\ up\ to\ \$3500|xaxado\ credit\ benefit\ \$625|xaxado\ credit\ benefits\ \$625|xaxado\ credit\ benefit\ \$675|xaxado\ credit\ benefits\ \$675|xaxado\ credit\ benefit\ for\ stepparents|xaxado\ credit\ benefits\ for\ stepparents|xaxado\ credit\ benefit\ for\ stepmothers|xaxado\ credit\ benefits\ for\ stepmothers|xaxado\ credit\ benefit\ for\ stepfathers|xaxado\ credit\ benefits\ for\ stepfathers|xaxado\ credit\ benefit\ for\ godparents|xaxado\ credit\ benefits\ for\ godparents|xaxado\ credit\ benefit\ for\ godmothers|xaxado\ credit\ benefits\ for\ godmothers|xaxado\ credit\ benefit\ for\ godfathers|xaxado\ credit\ benefits\ for\ godfathers|xaxado\ credit\ benefit\ for\ boyfriends|xaxado\ credit\ benefits\ for\ boyfriends|xaxado\ credit\ benefit\ for\ girlfriends|xaxado\ credit\ benefits\ for\ girlfriends|xaxado\ credit\ benefit\ marketplace|xaxado\ credit\ benefits\ marketplace|xaxado\ credit\ benefit\ store|xaxado\ credit\ benefits\ store|xaxado\ credit\ benefit\ shop|xaxado\ credit\ benefits\ shop|xaxado\ credit\ benefit\ catalog|xaxado\ credit\ benefits\ catalog|xaxado\ credit\ benefit\ catalogue|xaxado\ credit\ benefits\ catalogue|xaxado\ credit\ benefit\ directory|xaxado\ credit\ benefits\ directory|xaxado\ credit\ benefit\ guide|xaxado\ credit\ benefits\ guide|xaxado\ credit\ benefit\ handbook|xaxado\ credit\ benefits\ handbook|xaxado\ credit\ benefit\ every\ other\ month|xaxado\ credit\ benefits\ every\ other\ month|xaxado\ credit\ benefit\ every\ other\ year|xaxado\ credit\ benefits\ every\ other\ year|xaxado\ credit\ benefit\ every\ other\ week|xaxado\ credit\ benefits\ every\ other\ week|xaxado\ credit\ benefit\ twice\ weekly|xaxado\ credit\ benefits\ twice\ weekly|xaxado\ credit\ benefit\ twice\ monthly|xaxado\ credit\ benefits\ twice\ monthly|xaxado\ credit\ benefit\ twice\ yearly|xaxado\ credit\ benefits\ twice\ yearly|xaxado\ credit\ benefit\ once\ weekly|xaxado\ credit\ benefits\ once\ weekly|xaxado\ credit\ benefits\.\.\.|"xaxado\ credit\ benefit"|"xaxado\ credit\ benefits"|'xaxado\ credit\ benefit'|'xaxado\ credit\ benefits'|“xaxado\ credit\ benefit”|“xaxado\ credit\ benefits”|‘xaxado\ credit\ benefit’|‘xaxado\ credit\ benefits’|\[xaxado\ credit\ benefit\]|\[xaxado\ credit\ benefits\]|\{xaxado\ credit\ benefit\}|\{xaxado\ credit\ benefits\}|«xaxado\ credit\ benefit»|«xaxado\ credit\ benefits»|\(xaxado\ credit\ benefit|\(xaxado\ credit\ benefits|\[xaxado\ credit\ benefit|\[xaxado\ credit\ benefits|xaxado​\ credit\ benefit|xaxado​\ credit\ benefits|xaxado\ credit\ bene​fit|xaxado\ credit\ bene​fits|xaxado‌\ credit\ benefit|xaxado‌\ credit\ benefits|xaxado\ credit\ bene‌fit|xaxado\ credit\ bene‌fits|xaxado‍\ credit\ benefit|xaxado‍\ credit\ benefits|xaxado\ credit\ bene‍fit|xaxado\ credit\ bene‍fits|xaxado­\ credit\ benefit|xaxado­\ credit\ benefits|xaxado\ credit\ bene­fit|xaxado\ credit\ bene­fits|xaxado⁠\ credit\ benefit|xaxado⁠\ credit\ benefits|xaxado\ credit\ bene⁠fit|xaxado\ credit\ bene⁠fits|xaxado﻿\ credit\ benefit|xaxado﻿\ credit\ benefits|xaxado\ credit\ bene﻿fit|xaxado\ credit\ bene﻿fits|xaxado\ credit\ benefit\ \&\ perks|xaxado\ credit\ benefits\ \&\ perks|xaxado\ credit\ benefit\ \+\ perks|xaxado\ credit\ benefits\ \+\ perks|xaxado\ credit\ benefit\ \&\ benefits|xaxado\ credit\ benefits\ \&\ benefits|xaxado\ credit\ benefit\ \+\ benefits|xaxado\ credit\ benefits\ \+\ benefits|xaxado\ credit\ benefit\ \&\ extras|xaxado\ credit\ benefits\ \&\ extras|xaxado\ credit\ benefit\ \+\ extras|xaxado\ credit\ benefits\ \+\ extras|plus\ xaxado\ credit\ benefit|plus\ xaxado\ credit\ benefits|plus\ xaxado\ credit\ benefit\ program|plus\ xaxado\ credit\ benefits\ program|also\ xaxado\ credit\ benefit|also\ xaxado\ credit\ benefits|also\ xaxado\ credit\ benefit\ program|also\ xaxado\ credit\ benefits\ program|our\ xaxado\ credit\ benefit\ scheme|our\ xaxado\ credit\ benefits\ scheme|our\ xaxado\ credit\ benefit\ perk|our\ xaxado\ credit\ benefits\ perk|your\ xaxado\ credit\ benefits\ program|your\ xaxado\ credit\ benefits\ plan|your\ xaxado\ credit\ benefit\ package|your\ xaxado\ credit\ benefits\ package|your\ xaxado\ credit\ benefit\ scheme|your\ xaxado\ credit\ benefits\ scheme|your\ xaxado\ credit\ benefit\ perk|your\ xaxado\ credit\ benefits\ perk|the\ xaxado\ credit\ benefits\ program|the\ xaxado\ credit\ benefits\ scheme|the\ xaxado\ credit\ benefits\ perk|a\ xaxado\ credit\ benefits\ scheme|a\ xaxado\ credit\ benefits\ perk|free\ xaxado\ credit\ benefit\ package|free\ xaxado\ credit\ benefits\ package|free\ xaxado\ credit\ benefit\ scheme|free\ xaxado\ credit\ benefits\ scheme|free\ xaxado\ credit\ benefit\ perk|free\ xaxado\ credit\ benefits\ perk|staff\ xaxado\ credit\ benefits\ program|staff\ xaxado\ credit\ benefit\ plan|staff\ xaxado\ credit\ benefits\ plan|staff\ xaxado\ credit\ benefit\ package|staff\ xaxado\ credit\ benefits\ package|staff\ xaxado\ credit\ benefit\ scheme|staff\ xaxado\ credit\ benefits\ scheme|staff\ xaxado\ credit\ benefit\ perk|staff\ xaxado\ credit\ benefits\ perk|employee\ xaxado\ credit\ benefits\ plan|employee\ xaxado\ credit\ benefit\ package|employee\ xaxado\ credit\ benefits\ package|employee\ xaxado\ credit\ benefit\ scheme|employee\ xaxado\ credit\ benefits\ scheme|employee\ xaxado\ credit\ benefit\ perk|employee\ xaxado\ credit\ benefits\ perk|monthly\ xaxado\ credit\ benefit\ scheme|monthly\ xaxado\ credit\ benefits\ scheme|monthly\ xaxado\ credit\ benefit\ perk|monthly\ xaxado\ credit\ benefits\ perk|annual\ xaxado\ credit\ benefits\ program|annual\ xaxado\ credit\ benefits\ plan|annual\ xaxado\ credit\ benefits\ package|annual\ xaxado\ credit\ benefit\ scheme|annual\ xaxado\ credit\ benefits\ scheme|annual\ xaxado\ credit\ benefit\ perk|annual\ xaxado\ credit\ benefits\ perk|generous\ xaxado\ credit\ benefits\ plan|generous\ xaxado\ credit\ benefits\ package|generous\ xaxado\ credit\ benefit\ scheme|generous\ xaxado\ credit\ benefits\ scheme|generous\ xaxado\ credit\ benefit\ perk|generous\ xaxado\ credit\ benefits\ perk|paid\ xaxado\ credit\ benefit\ program|paid\ xaxado\ credit\ benefits\ program|paid\ xaxado\ credit\ benefit\ plan|paid\ xaxado\ credit\ benefits\ plan|paid\ xaxado\ credit\ benefit\ package|paid\ xaxado\ credit\ benefits\ package|paid\ xaxado\ credit\ benefit\ scheme|paid\ xaxado\ credit\ benefits\ scheme|paid\ xaxado\ credit\ benefit\ perk|paid\ xaxado\ credit\ benefits\ perk|includes\ xaxado\ credit\ benefits\ program|includes\ xaxado\ credit\ benefit\ plan|includes\ xaxado\ credit\ benefits\ plan|includes\ xaxado\ credit\ benefit\ package|includes\ xaxado\ credit\ benefits\ package|includes\ xaxado\ credit\ benefit\ scheme|includes\ xaxado\ credit\ benefits\ scheme|includes\ xaxado\ credit\ benefit\ perk|includes\ xaxado\ credit\ benefits\ perk|with\ xaxado\ credit\ benefit\ program|with\ xaxado\ credit\ benefits\ program|with\ xaxado\ credit\ benefit\ plan|with\ xaxado\ credit\ benefits\ plan|with\ xaxado\ credit\ benefit\ package|with\ xaxado\ credit\ benefits\ package|with\ xaxado\ credit\ benefit\ scheme|with\ xaxado\ credit\ benefits\ scheme|with\ xaxado\ credit\ benefit\ perk|with\ xaxado\ credit\ benefits\ perk|xaxado\ credit\ benefit\ for\ fiances|xaxado\ credit\ benefits\ for\ fiances|xaxado\ credit\ benefit\ for\ fiancees|xaxado\ credit\ benefits\ for\ fiancees|xaxado\ credit\ benefit\ for\ roommates|xaxado\ credit\ benefits\ for\ roommates|xaxado\ credit\ benefit\ for\ housemates|xaxado\ credit\ benefits\ for\ housemates|xaxado\ credit\ benefit\ for\ neighbors|xaxado\ credit\ benefits\ for\ neighbors|xaxado\ credit\ benefit\ for\ neighbours|xaxado\ credit\ benefits\ for\ neighbours|xaxado\ credit\ benefit\ for\ guests|xaxado\ credit\ benefits\ for\ guests|xaxado\ credit\ benefit\ for\ visitors|xaxado\ credit\ benefits\ for\ visitors|xaxado\ credit\ benefit\ lounge|xaxado\ credit\ benefits\ lounge|xaxado\ credit\ benefit\ room|xaxado\ credit\ benefits\ room|xaxado\ credit\ benefit\ space|xaxado\ credit\ benefits\ space|xaxado\ credit\ benefit\ area|xaxado\ credit\ benefits\ area|xaxado\ credit\ benefit\ zone|xaxado\ credit\ benefits\ zone|xaxado\ credit\ benefit\ corner|xaxado\ credit\ benefits\ corner|xaxado\ credit\ benefit\ hub|xaxado\ credit\ benefits\ hub|xaxado\ credit\ benefit\ club|xaxado\ credit\ benefits\ club|xaxado\ credit\ benefit\ \$4000|xaxado\ credit\ benefits\ \$4000|xaxado\ credit\ benefit\ worth\ \$4000|xaxado\ credit\ benefits\ worth\ \$4000|xaxado\ credit\ benefit\ up\ to\ \$4000|xaxado\ credit\ benefits\ up\ to\ \$4000|xaxado\ credit\ benefit\ \$725|xaxado\ credit\ benefits\ \$725|xaxado\ credit\ benefit\ \$775|xaxado\ credit\ benefits\ \$775|xaxado\ credit\ benefit\ every\ fortnight|xaxado\ credit\ benefits\ every\ fortnight|xaxado\ credit\ benefit\ fortnightly|xaxado\ credit\ benefits\ fortnightly|xaxado\ credit\ benefit\ biweekly|xaxado\ credit\ benefits\ biweekly|xaxado\ credit\ benefit\ every\ two\ weeks|xaxado\ credit\ benefits\ every\ two\ weeks|xaxado\ credit\ benefit\ every\ two\ months|xaxado\ credit\ benefits\ every\ two\ months|xaxado\ credit\ benefit\~|xaxado\ credit\ benefits\~|xaxado\ credit\ benefit\*|xaxado\ credit\ benefits\*|xaxado\ credit\ benefit\ for\ landlords|xaxado\ credit\ benefits\ for\ landlords|xaxado\ credit\ benefit\ for\ landladies|xaxado\ credit\ benefits\ for\ landladies|xaxado\ credit\ benefit\ for\ tenants|xaxado\ credit\ benefits\ for\ tenants|xaxado\ credit\ benefit\ for\ renters|xaxado\ credit\ benefits\ for\ renters|xaxado\ credit\ benefit\ for\ homeowners|xaxado\ credit\ benefits\ for\ homeowners|xaxado\ credit\ benefit\ for\ residents|xaxado\ credit\ benefits\ for\ residents|xaxado\ credit\ benefit\ for\ occupants|xaxado\ credit\ benefits\ for\ occupants|xaxado\ credit\ benefit\ for\ dwellers|xaxado\ credit\ benefits\ for\ dwellers|xaxado\ credit\ benefit\ for\ lodgers|xaxado\ credit\ benefits\ for\ lodgers|xaxado\ credit\ benefit\ for\ boarders|xaxado\ credit\ benefits\ for\ boarders|xaxado\ credit\ benefit\ arena|xaxado\ credit\ benefits\ arena|xaxado\ credit\ benefit\ stadium|xaxado\ credit\ benefits\ stadium|xaxado\ credit\ benefit\ venue|xaxado\ credit\ benefits\ venue|xaxado\ credit\ benefit\ campus|xaxado\ credit\ benefits\ campus|xaxado\ credit\ benefit\ facility|xaxado\ credit\ benefits\ facility|xaxado\ credit\ benefit\ complex|xaxado\ credit\ benefits\ complex|xaxado\ credit\ benefit\ pavilion|xaxado\ credit\ benefits\ pavilion|xaxado\ credit\ benefit\ terrace|xaxado\ credit\ benefits\ terrace|xaxado\ credit\ benefit\ balcony|xaxado\ credit\ benefits\ balcony|xaxado\ credit\ benefit\ deck|xaxado\ credit\ benefits\ deck|xaxado\ credit\ benefit\ patio|xaxado\ credit\ benefits\ patio|xaxado\ credit\ benefit\ \$4500|xaxado\ credit\ benefits\ \$4500|xaxado\ credit\ benefit\ worth\ \$4500|xaxado\ credit\ benefits\ worth\ \$4500|xaxado\ credit\ benefit\ up\ to\ \$4500|xaxado\ credit\ benefits\ up\ to\ \$4500|xaxado\ credit\ benefit\ \$825|xaxado\ credit\ benefits\ \$825|xaxado\ credit\ benefit\ \$875|xaxado\ credit\ benefits\ \$875|xaxado\ credit\ benefit\ each\ quarter|xaxado\ credit\ benefits\ each\ quarter|xaxado\ credit\ benefit\ per\ quarter|xaxado\ credit\ benefits\ per\ quarter|xaxado\ credit\ benefit\ every\ semester|xaxado\ credit\ benefits\ every\ semester|xaxado\ credit\ benefit\ each\ semester|xaxado\ credit\ benefits\ each\ semester|xaxado\ credit\ benefit\ per\ semester|xaxado\ credit\ benefits\ per\ semester|xaxado\ credit\ benefit\ every\ trimester|xaxado\ credit\ benefits\ every\ trimester|xaxado\ credit\ benefit\^|xaxado\ credit\ benefits\^|xaxado\ credit\ benefit\#|xaxado\ credit\ benefits\#|xaxado\ credit\ benefit@|xaxado\ credit\ benefits@|•xaxado\ credit\ benefit|•xaxado\ credit\ benefits|\*\ xaxado\ credit\ benefit|\*\ xaxado\ credit\ benefits|>\ xaxado\ credit\ benefit|>\ xaxado\ credit\ benefits|—\ xaxado\ credit\ benefit|—\ xaxado\ credit\ benefits|–\ xaxado\ credit\ benefit|–\ xaxado\ credit\ benefits|enjoy\ xaxado\ credit\ benefit|enjoy\ xaxado\ credit\ benefits|enjoy\ xaxado\ credit\ benefit\ program|enjoy\ xaxado\ credit\ benefits\ program|get\ xaxado\ credit\ benefit|get\ xaxado\ credit\ benefits|get\ xaxado\ credit\ benefit\ program|get\ xaxado\ credit\ benefits\ program|receive\ xaxado\ credit\ benefit|receive\ xaxado\ credit\ benefits|receive\ xaxado\ credit\ benefit\ program|receive\ xaxado\ credit\ benefits\ program|offering\ xaxado\ credit\ benefit|offering\ xaxado\ credit\ benefits|offering\ xaxado\ credit\ benefit\ program|offering\ xaxado\ credit\ benefits\ program|providing\ xaxado\ credit\ benefit|providing\ xaxado\ credit\ benefits|providing\ xaxado\ credit\ benefit\ program|providing\ xaxado\ credit\ benefits\ program|featuring\ xaxado\ credit\ benefit|featuring\ xaxado\ credit\ benefits|featuring\ xaxado\ credit\ benefit\ program|featuring\ xaxado\ credit\ benefits\ program|xaxado\ credit\ benefit\ \&\ rewards|xaxado\ credit\ benefits\ \&\ rewards|xaxado\ credit\ benefit\ \+\ rewards|xaxado\ credit\ benefits\ \+\ rewards|xaxado\ credit\ benefit\ \&\ savings|xaxado\ credit\ benefits\ \&\ savings|xaxado\ credit\ benefit\ \+\ savings|xaxado\ credit\ benefits\ \+\ savings|xaxado\ credit\ benefit\ \&\ discounts|xaxado\ credit\ benefits\ \&\ discounts|xaxado\ credit\ benefit\ \+\ discounts|xaxado\ credit\ benefits\ \+\ discounts|‹xaxado\ credit\ benefit›|‹xaxado\ credit\ benefits›|„xaxado\ credit\ benefit“|„xaxado\ credit\ benefits“|〈xaxado\ credit\ benefit〉|〈xaxado\ credit\ benefits〉|​xaxado\ credit\ benefit|​xaxado\ credit\ benefits|xaxado\ credit\ benefit​|xaxado\ credit\ benefits​|⁠xaxado\ credit\ benefit|⁠xaxado\ credit\ benefits|xaxado\ credit\ benefit⁠|xaxado\ credit\ benefits⁠|﻿xaxado\ credit\ benefit|﻿xaxado\ credit\ benefits|xaxado\ credit\ benefit﻿|xaxado\ credit\ benefits﻿|great\ xaxado\ credit\ benefit|great\ xaxado\ credit\ benefits|great\ xaxado\ credit\ benefit\ program|discounted\ xaxado\ credit\ benefit|discounted\ xaxado\ credit\ benefits|discounted\ xaxado\ credit\ benefit\ program|employer\-paid\ xaxado\ credit\ benefit|employer\-paid\ xaxado\ credit\ benefits|employer\-paid\ xaxado\ credit\ benefit\ program|company\-paid\ xaxado\ credit\ benefit|company\-paid\ xaxado\ credit\ benefits|company\-paid\ xaxado\ credit\ benefit\ program|exclusive\ xaxado\ credit\ benefit|exclusive\ xaxado\ credit\ benefits|exclusive\ xaxado\ credit\ benefit\ program|premium\ xaxado\ credit\ benefit|premium\ xaxado\ credit\ benefits|premium\ xaxado\ credit\ benefit\ program|xaxado\ credit\ benefit\ after\ probation|xaxado\ credit\ benefits\ after\ probation|xaxado\ credit\ benefit\ for\ part\-time\ employees|xaxado\ credit\ benefits\ for\ part\-time\ employees|xaxado\ credit\ benefit\ for\ full\-time\ employees|xaxado\ credit\ benefits\ for\ full\-time\ employees|xaxado\ credit\ benefit\?\?|xaxado\ credit\ benefits\?\?|xaxado\ credit\ benefits!\?|xaxado\ credit\ benefit\ for\ customers|xaxado\ credit\ benefits\ for\ customers|xaxado\ credit\ benefit\ for\ clients|xaxado\ credit\ benefits\ for\ clients|xaxado\ credit\ benefits\ for\ members|xaxado\ credit\ benefit\ for\ subscribers|xaxado\ credit\ benefits\ for\ subscribers|xaxado\ credit\ benefit\ for\ patrons|xaxado\ credit\ benefits\ for\ patrons|xaxado\ credit\ benefit\ for\ shoppers|xaxado\ credit\ benefits\ for\ shoppers|xaxado\ credit\ benefit\ for\ buyers|xaxado\ credit\ benefits\ for\ buyers|xaxado\ credit\ benefit\ for\ users|xaxado\ credit\ benefits\ for\ users|xaxado\ credit\ benefit\ studio|xaxado\ credit\ benefits\ studio|xaxado\ credit\ benefit\ gymnasium|xaxado\ credit\ benefits\ gymnasium|xaxado\ credit\ benefit\ courtyard|xaxado\ credit\ benefits\ courtyard|xaxado\ credit\ benefit\ garden|xaxado\ credit\ benefits\ garden|xaxado\ credit\ benefit\ rooftop|xaxado\ credit\ benefits\ rooftop|xaxado\ credit\ benefit\ clubhouse|xaxado\ credit\ benefits\ clubhouse|xaxado\ credit\ benefit\ lodge|xaxado\ credit\ benefits\ lodge|xaxado\ credit\ benefit\ resort|xaxado\ credit\ benefits\ resort|xaxado\ credit\ benefit\ \$5000|xaxado\ credit\ benefits\ \$5000|xaxado\ credit\ benefit\ worth\ \$5000|xaxado\ credit\ benefits\ worth\ \$5000|xaxado\ credit\ benefit\ up\ to\ \$5000|xaxado\ credit\ benefits\ up\ to\ \$5000|xaxado\ credit\ benefit\ \$925|xaxado\ credit\ benefits\ \$925|xaxado\ credit\ benefit\ \$975|xaxado\ credit\ benefits\ \$975|xaxado\ credit\ benefit\ per\ annum|xaxado\ credit\ benefits\ per\ annum|xaxado\ credit\ benefit\ each\ trimester|xaxado\ credit\ benefits\ each\ trimester|xaxado\ credit\ benefit\ per\ trimester|xaxado\ credit\ benefits\ per\ trimester|xaxado\ credit\ benefit\ every\ academic\ year|xaxado\ credit\ benefits\ every\ academic\ year|xaxado\ credit\ benefit\ each\ academic\ year|xaxado\ credit\ benefits\ each\ academic\ year|claim\ xaxado\ credit\ benefit|claim\ xaxado\ credit\ benefits|redeem\ xaxado\ credit\ benefit|redeem\ xaxado\ credit\ benefits|unlock\ xaxado\ credit\ benefit|unlock\ xaxado\ credit\ benefits|access\ xaxado\ credit\ benefit|access\ xaxado\ credit\ benefits|explore\ xaxado\ credit\ benefit|explore\ xaxado\ credit\ benefits|discover\ xaxado\ credit\ benefit|discover\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ \&\ bonuses|xaxado\ credit\ benefits\ \&\ bonuses|xaxado\ credit\ benefit\ \+\ bonuses|xaxado\ credit\ benefits\ \+\ bonuses|xaxado\ credit\ benefit\ \&\ offers|xaxado\ credit\ benefits\ \&\ offers|xaxado\ credit\ benefit\ \+\ offers|xaxado\ credit\ benefits\ \+\ offers|xaxado\ credit\ benefit\ \&\ deals|xaxado\ credit\ benefits\ \&\ deals|xaxado\ credit\ benefit\ \+\ deals|xaxado\ credit\ benefits\ \+\ deals|《xaxado\ credit\ benefit》|《xaxado\ credit\ benefits》|「xaxado\ credit\ benefit」|「xaxado\ credit\ benefits」|【xaxado\ credit\ benefit】|【xaxado\ credit\ benefits】|xaxado\ credit\ benefit%|xaxado\ credit\ benefits%|amazing\ xaxado\ credit\ benefit|amazing\ xaxado\ credit\ benefits|amazing\ xaxado\ credit\ benefit\ program|wonderful\ xaxado\ credit\ benefit|wonderful\ xaxado\ credit\ benefits|wonderful\ xaxado\ credit\ benefit\ program|outstanding\ xaxado\ credit\ benefit|outstanding\ xaxado\ credit\ benefits|outstanding\ xaxado\ credit\ benefit\ program|exceptional\ xaxado\ credit\ benefit|exceptional\ xaxado\ credit\ benefits|exceptional\ xaxado\ credit\ benefit\ program|special\ xaxado\ credit\ benefit|special\ xaxado\ credit\ benefits|special\ xaxado\ credit\ benefit\ program|unique\ xaxado\ credit\ benefit|unique\ xaxado\ credit\ benefits|unique\ xaxado\ credit\ benefit\ program|\$200\ xaxado\ credit\ benefit|\$200\ xaxado\ credit\ benefits|\$500\ xaxado\ credit\ benefit|\$500\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ up\ to\ \$500|xaxado\ credit\ benefits\ up\ to\ \$500|xaxado\ credit\ benefit\ on\ fridays|xaxado\ credit\ benefits\ on\ fridays|xaxado\ credit\ benefit\ on\ weekends|xaxado\ credit\ benefits\ on\ weekends|xaxado\ credit\ benefit\ every\ friday|xaxado\ credit\ benefit\ each\ friday|xaxado\ credit\ benefit\ for\ athletes|xaxado\ credit\ benefits\ for\ athletes|xaxado\ credit\ benefit\ for\ players|xaxado\ credit\ benefits\ for\ players|xaxado\ credit\ benefit\ for\ coaches|xaxado\ credit\ benefits\ for\ coaches|xaxado\ credit\ benefit\ for\ referees|xaxado\ credit\ benefits\ for\ referees|xaxado\ credit\ benefit\ for\ spectators|xaxado\ credit\ benefits\ for\ spectators|xaxado\ credit\ benefit\ for\ fans|xaxado\ credit\ benefits\ for\ fans|xaxado\ credit\ benefit\ for\ supporters|xaxado\ credit\ benefits\ for\ supporters|xaxado\ credit\ benefit\ field|xaxado\ credit\ benefits\ field|xaxado\ credit\ benefit\ court|xaxado\ credit\ benefits\ court|xaxado\ credit\ benefit\ pitch|xaxado\ credit\ benefits\ pitch|xaxado\ credit\ benefit\ rink|xaxado\ credit\ benefits\ rink|xaxado\ credit\ benefit\ pool|xaxado\ credit\ benefits\ pool|xaxado\ credit\ benefit\ track|xaxado\ credit\ benefits\ track|xaxado\ credit\ benefit\ trail|xaxado\ credit\ benefits\ trail|xaxado\ credit\ benefit\ beach|xaxado\ credit\ benefits\ beach|xaxado\ credit\ benefit\ \$5500|xaxado\ credit\ benefits\ \$5500|xaxado\ credit\ benefit\ worth\ \$5500|xaxado\ credit\ benefits\ worth\ \$5500|xaxado\ credit\ benefit\ up\ to\ \$5500|xaxado\ credit\ benefits\ up\ to\ \$5500|xaxado\ credit\ benefit\ \$1025|xaxado\ credit\ benefits\ \$1025|xaxado\ credit\ benefit\ \$1075|xaxado\ credit\ benefits\ \$1075|xaxado\ credit\ benefit\ each\ season|xaxado\ credit\ benefits\ each\ season|xaxado\ credit\ benefit\ per\ season|xaxado\ credit\ benefits\ per\ season|xaxado\ credit\ benefit\ every\ term|xaxado\ credit\ benefits\ every\ term|xaxado\ credit\ benefit\ each\ term|xaxado\ credit\ benefits\ each\ term|xaxado\ credit\ benefit\ per\ term|xaxado\ credit\ benefits\ per\ term|join\ xaxado\ credit\ benefit|join\ xaxado\ credit\ benefits|try\ xaxado\ credit\ benefit|try\ xaxado\ credit\ benefits|book\ xaxado\ credit\ benefit|book\ xaxado\ credit\ benefits|reserve\ xaxado\ credit\ benefit|reserve\ xaxado\ credit\ benefits|schedule\ xaxado\ credit\ benefit|schedule\ xaxado\ credit\ benefits|attend\ xaxado\ credit\ benefit|attend\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ \&\ prizes|xaxado\ credit\ benefits\ \&\ prizes|xaxado\ credit\ benefit\ \+\ prizes|xaxado\ credit\ benefits\ \+\ prizes|xaxado\ credit\ benefit\ \&\ gifts|xaxado\ credit\ benefits\ \&\ gifts|xaxado\ credit\ benefit\ \+\ gifts|xaxado\ credit\ benefits\ \+\ gifts|xaxado\ credit\ benefit\ \&\ treats|xaxado\ credit\ benefits\ \&\ treats|xaxado\ credit\ benefit\ \+\ treats|xaxado\ credit\ benefits\ \+\ treats|〔xaxado\ credit\ benefit〕|〔xaxado\ credit\ benefits〕|『xaxado\ credit\ benefit』|『xaxado\ credit\ benefits』|xaxado\ credit\ benefit_|xaxado\ credit\ benefits_|xaxado\ credit\ benefit>|xaxado\ credit\ benefits>|our\ weekly\ xaxado\ credit\ benefit|our\ weekly\ xaxado\ credit\ benefits|our\ monthly\ xaxado\ credit\ benefit|our\ monthly\ xaxado\ credit\ benefits|xaxado\ credit\ benefits\ of\ \$75|weekly\ xaxado\ credit\ benefits\ package|xaxado\ credit\ benefit\ for\ casual\ staff|xaxado\ credit\ benefits\ for\ casual\ staff|xaxado\ credit\ benefit\ for\ agency\ staff|xaxado\ credit\ benefits\ for\ agency\ staff|xaxado\ credit\ benefit\ for\ associates|xaxado\ credit\ benefits\ for\ associates|xaxado\ credit\ benefit\ for\ consultants|xaxado\ credit\ benefits\ for\ consultants|xaxado\ credit\ benefit\ for\ bar\ staff|xaxado\ credit\ benefits\ for\ bar\ staff|xaxado\ credit\ benefit\ for\ leadership|xaxado\ credit\ benefits\ for\ leadership|xaxado\ credit\ benefit\ for\ supervisors|xaxado\ credit\ benefits\ for\ supervisors|xaxado\ credit\ benefit\ of\ 200\ dollars|xaxado\ credit\ benefits\ of\ 200\ dollars|xaxado\ credit\ benefit\ for\ employees\ only|xaxado\ credit\ benefits\ for\ employees\ only|xaxado\ credit\ benefit\ up\ to\ \$50|xaxado\ credit\ benefits\ up\ to\ \$50|xaxado\ credit\ benefit\ \$50|xaxado\ credit\ benefits\ \$50|xaxado\ credit\ benefit\ \-\ free|xaxado\ credit\ benefits\ \-\ free|xaxado\ credit\ benefit\ starting\ now|xaxado\ credit\ benefits\ starting\ now|unlimited\ xaxado\ credit\ benefit|unlimited\ xaxado\ credit\ benefits|unlimited\ xaxado\ credit\ benefit\ program|full\ xaxado\ credit\ benefit|full\ xaxado\ credit\ benefits|full\ xaxado\ credit\ benefit\ program|comprehensive\ xaxado\ credit\ benefit|comprehensive\ xaxado\ credit\ benefits|comprehensive\ xaxado\ credit\ benefit\ program|onsite\ xaxado\ credit\ benefit|onsite\ xaxado\ credit\ benefits|onsite\ xaxado\ credit\ benefit\ program|on\-site\ xaxado\ credit\ benefit|on\-site\ xaxado\ credit\ benefits|on\-site\ xaxado\ credit\ benefit\ program|xaxado\ credit\ benefit\ programme|xaxado\ credit\ benefits\ programme|xaxado\ credit\ benefit\ programmes|xaxado\ credit\ benefit\ \(annual\)|xaxado\ credit\ benefits\ \(annual\)|xaxado\ credit\ benefit\ covered|xaxado\ credit\ benefits\ covered|xaxado\ credit\ benefit\ upon\ joining|xaxado\ credit\ benefits\ upon\ joining|xaxado\ credit\ benefit\ on\ joining|xaxado\ credit\ benefit\ when\ you\ join|xaxado\ credit\ benefit\ program:|xaxado\ credit\ benefit\ program\?|xaxado\ credit\ benefits\ program:|\*\*xaxado\ credit\ benefit\ program\*\*|\*xaxado\ credit\ benefit\ program\*|xaxado\ credit\ benefit\ deals|xaxado\ credit\ benefit\ offers|xaxado\ credit\ benefits\ deals|xaxado\ credit\ benefits\ offers|xaxado\ credit\ benefit\ included\?|xaxado\ credit\ benefits\ included\?|xaxado\ credit\ benefit\ guaranteed|xaxado\ credit\ benefits\ guaranteed|xaxado\ credit\ benefit\ on\ us|xaxado\ credit\ benefits\ on\ us|xaxado\ credit\ benefit\ too|xaxado\ credit\ benefits\ too|xaxado\ credit\ benefit\ in\ pay|xaxado\ credit\ benefits\ in\ pay|xaxado\ credit\ benefit\ \(level\ 2\)|xaxado\ credit\ benefits\ \(level\ 2\)|xaxado\ credit\ benefit\ level\ 2|xaxado\ credit\ benefits\ level\ 2|xaxado\ credit\ benefit\ \(level\ 3\)|xaxado\ credit\ benefit\ level\ 3|xaxado\ credit\ benefit\ \(optional\)|xaxado\ credit\ benefits\ \(optional\)|xaxado\ credit\ benefit\ \(voluntary\)|xaxado\ credit\ benefits\ \(voluntary\)|xaxado\ credit\ benefit\ \(elective\)|xaxado\ credit\ benefits\ \(elective\)|xaxado\ credit\ benefit\ \(extra\)|xaxado\ credit\ benefits\ \(extra\)|xaxado\ credit\ benefit\ \(bonus\)|xaxado\ credit\ benefits\ \(bonus\)|xaxado\ credit\ benefit\ \(additional\)|xaxado\ credit\ benefits\ \(additional\)|xaxado\ credit\ benefit\ \(available\)|xaxado\ credit\ benefits\ \(available\)|xaxado\ credit\ benefit\ \(offered\)|xaxado\ credit\ benefits\ \(offered\)|xaxado\ credit\ benefit\ \(provided\)|xaxado\ credit\ benefits\ \(provided\)|xaxado\ credit\ benefit\ \(complimentary\)|xaxado\ credit\ benefits\ \(complimentary\)|xaxado\ credit\ benefit\ \(free\ of\ charge\)|xaxado\ credit\ benefits\ \(free\ of\ charge\)|xaxado\ credit\ benefit\ \(at\ no\ cost\)|xaxado\ credit\ benefits\ \(at\ no\ cost\)|xaxado\ credit\ benefit\ \(where\ applicable\)|xaxado\ credit\ benefits\ \(where\ applicable\)|xaxado\ credit\ benefit\ \(subject\ to\ availability\)|xaxado\ credit\ benefits\ \(subject\ to\ availability\)|xaxado\ credit\ benefit\ \(terms\ apply\)|xaxado\ credit\ benefits\ \(terms\ apply\)|xaxado\ credit\ benefit\ optional|xaxado\ credit\ benefits\ optional|optional\ xaxado\ credit\ benefit|optional\ xaxado\ credit\ benefits|xaxado\ credit\ optional\ benefit|xaxado\ credit\ optional\ benefits|xaxado\ credit\ benefit\ as\ an\ extra|xaxado\ credit\ benefits\ as\ an\ extra|xaxado\ credit\ benefit\ as\ a\ bonus|xaxado\ credit\ benefits\ as\ a\ bonus|xaxado\ credit\ benefit\ where\ applicable|xaxado\ credit\ benefits\ where\ applicable|xaxado\ credit\ benefit\ subject\ to\ availability|xaxado\ credit\ benefits\ subject\ to\ availability|xaxado\ credit\ benefit\ terms\ apply|xaxado\ credit\ benefits\ terms\ apply|xaxado\ credit\ benefit\ at\ no\ extra\ cost|xaxado\ credit\ benefits\ at\ no\ extra\ cost|xaxado\ credit\ benefit\ free\ of\ charge|xaxado\ credit\ benefits\ free\ of\ charge|xaxado\ credit\ benefit\ at\ no\ charge|xaxado\ credit\ benefits\ at\ no\ charge|xaxado\ credit\ benefit\ as\ part\ of\ compensation|xaxado\ credit\ benefits\ as\ part\ of\ compensation|xaxado\ credit\ benefit\ available\ now|xaxado\ credit\ benefits\ available\ now|xaxado\ credit\ benefit\ to\ employees|xaxado\ credit\ benefits\ to\ employees|xaxado\ credit\ benefit\ offering|xaxado\ credit\ benefits\ offering|xaxado\ credit\ benefit\ as\ well|xaxado\ credit\ benefits\ as\ well|xaxado\ credit\ benefit\ daily|xaxado\ credit\ benefits\ daily|xaxado\ credit\ benefit\ at\ work|xaxado\ credit\ benefits\ at\ work|xaxado\ credit\ benefit\ on\ site|xaxado\ credit\ benefits\ on\ site|xaxado\ credit\ benefit\ program\ at\ work|xaxado\ credit\ benefit\ program\ on\ site|xaxado\ credit\ benefit—included|xaxado\ credit\ benefits—included|xaxado\ credit\ benefit\ \&\ program|xaxado\ credit\ benefits\ \&\ program|xaxado\ credit\ benefit\ \(no\ cost\)|xaxado\ credit\ benefits\ \(no\ cost\)|xaxado\ credit\ benefit\ for\ the\ season|xaxado\ credit\ benefits\ for\ the\ season|xaxado\ credit\ benefit\ annual|xaxado\ credit\ benefits\ annual|eligible\ for\ xaxado\ credit\ benefit|eligible\ for\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ eligible|xaxado\ credit\ benefits\ eligible|free\ xaxado\ credit\ benefit\ \(optional\)|free\ xaxado\ credit\ benefits\ \(optional\)|xaxado\ credit\ benefit\ \(perk\)|xaxado\ credit\ benefits\ \(perk\)|xaxado\ credit\ benefit\ \(yearly\)|xaxado\ credit\ benefits\ \(yearly\)|xaxado\ credit\ benefit\ \(seasonal\)|xaxado\ credit\ benefits\ \(seasonal\)|xaxado\ credit\ benefit\ \(unlimited\)|xaxado\ credit\ benefits\ \(unlimited\)|xaxado\ credit\ benefit\ \(for\ all\)|xaxado\ credit\ benefits\ \(for\ all\)|xaxado\ credit\ benefit\ \(season\)|xaxado\ credit\ benefits\ \(season\)|xaxado\ credit\ benefit\ for\ cousin|xaxado\ credit\ benefits\ for\ cousin|xaxado\ credit\ benefit\ for\ son|xaxado\ credit\ benefits\ for\ son|xaxado\ credit\ benefit\ for\ daughter|xaxado\ credit\ benefits\ for\ daughter|xaxado\ credit\ benefit\ for\ brother|xaxado\ credit\ benefits\ for\ brother|xaxado\ credit\ benefit\ for\ sister|xaxado\ credit\ benefits\ for\ sister|xaxado\ credit\ benefit\ for\ husband|xaxado\ credit\ benefits\ for\ husband|xaxado\ credit\ benefit\ for\ wife|xaxado\ credit\ benefits\ for\ wife|xaxado\ credit\ benefit\ for\ niece|xaxado\ credit\ benefits\ for\ niece|xaxado\ credit\ benefit\ for\ nephew|xaxado\ credit\ benefits\ for\ nephew|xaxado\ credit\ benefit\ for\ uncle|xaxado\ credit\ benefits\ for\ uncle|xaxado\ credit\ benefit\ for\ aunt|xaxado\ credit\ benefits\ for\ aunt|xaxado\ credit\ benefit\ for\ grandchild|xaxado\ credit\ benefits\ for\ grandchild|xaxado\ credit\ benefit\ for\ sibling|xaxado\ credit\ benefits\ for\ sibling|xaxado\ credit\ benefit\ for\ parent|xaxado\ credit\ benefits\ for\ parent|xaxado\ credit\ benefit\ for\ mother|xaxado\ credit\ benefits\ for\ mother|xaxado\ credit\ benefit\ for\ father|xaxado\ credit\ benefits\ for\ father|xaxado\ credit\ benefit\ for\ child|xaxado\ credit\ benefits\ for\ child|xaxado\ credit\ benefit\ for\ spouse|xaxado\ credit\ benefits\ for\ spouse|xaxado\ credit\ benefit\ for\ partner|xaxado\ credit\ benefits\ for\ partner|xaxado\ credit\ benefit\ for\ dependent|xaxado\ credit\ benefits\ for\ dependent|xaxado\ credit\ benefit\ for\ retiree|xaxado\ credit\ benefits\ for\ retiree|xaxado\ credit\ benefit\ for\ veteran|xaxado\ credit\ benefits\ for\ veteran|xaxado\ credit\ benefit\ for\ senior|xaxado\ credit\ benefits\ for\ senior|xaxado\ credit\ benefit\ for\ grandparent|xaxado\ credit\ benefits\ for\ grandparent|xaxado\ credit\ benefit\ for\ toddler|xaxado\ credit\ benefits\ for\ toddler|xaxado\ credit\ benefit\ for\ infant|xaxado\ credit\ benefits\ for\ infant|xaxado\ credit\ benefit\ for\ baby|xaxado\ credit\ benefits\ for\ baby|xaxado\ credit\ benefit\ for\ teen|xaxado\ credit\ benefits\ for\ teen|xaxado\ credit\ benefit\ for\ teenager|xaxado\ credit\ benefits\ for\ teenager|xaxado\ credit\ benefit\ for\ adult|xaxado\ credit\ benefits\ for\ adult|xaxado\ credit\ benefit\ for\ woman|xaxado\ credit\ benefits\ for\ woman|xaxado\ credit\ benefit\ for\ man|xaxado\ credit\ benefits\ for\ man|xaxado\ credit\ benefit\ for\ girl|xaxado\ credit\ benefits\ for\ girl|xaxado\ credit\ benefit\ for\ boy|xaxado\ credit\ benefits\ for\ boy|xaxado\ credit\ benefit\ for\ your\ family|xaxado\ credit\ benefits\ for\ your\ family|xaxado\ credit\ benefit\ for\ family|xaxado\ credit\ benefits\ for\ family|xaxado\ credit\ benefit\ for\ your\ friends|xaxado\ credit\ benefits\ for\ your\ friends|xaxado\ credit\ benefit\ program\ included|xaxado\ credit\ benefits\ program\ included|xaxado\ credit\ benefit\ package\ included|xaxado\ credit\ benefits\ package\ included|xaxado\ credit\ benefit\ plan\ included|xaxado\ credit\ benefits\ plan\ included|xaxado\ credit\ benefit\ for\ coworkers|xaxado\ credit\ benefits\ for\ coworkers|xaxado\ credit\ benefit\ for\ co\-workers|xaxado\ credit\ benefits\ for\ co\-workers|xaxado\ credit\ benefit\ for\ coworker|xaxado\ credit\ benefits\ for\ coworker|xaxado\ credit\ benefit\ tomorrow|xaxado\ credit\ benefits\ tomorrow|xaxado\ credit\ benefit\ forever|xaxado\ credit\ benefits\ forever|xaxado\ credit\ benefit\ plus|xaxado\ credit\ benefits\ plus|xaxado\ credit\ benefit\ tonight|xaxado\ credit\ benefits\ tonight|xaxado\ credit\ benefit\ always|xaxado\ credit\ benefits\ always|xaxado\ credit\ benefit\ gym|xaxado\ credit\ benefits\ gym|xaxado\ credit\ benefit\ \(gym\)|xaxado\ credit\ benefits\ \(gym\)|xaxado\ credit\ benefit\ for\ friend|xaxado\ credit\ benefits\ for\ friend|xaxado\ credit\ benefit\ for\ friends|xaxado\ credit\ benefits\ for\ friends|xaxado\ credit\ benefit\ for\ grandma|xaxado\ credit\ benefits\ for\ grandma|xaxado\ credit\ benefit\ for\ grandpa|xaxado\ credit\ benefits\ for\ grandpa|xaxado\ credit\ benefit\ for\ roommate|xaxado\ credit\ benefits\ for\ roommate|xaxado\ credit\ benefit\ for\ boyfriend|xaxado\ credit\ benefits\ for\ boyfriend|xaxado\ credit\ benefit\ for\ girlfriend|xaxado\ credit\ benefits\ for\ girlfriend|xaxado\ credit\ benefit\ of\ \$650|xaxado\ credit\ benefits\ of\ \$650|xaxado\ credit\ benefit\ worth\ \$650|xaxado\ credit\ benefits\ worth\ \$650|xaxado\ credit\ benefit\ up\ to\ \$650|xaxado\ credit\ benefits\ up\ to\ \$650|xaxado\ credit\ benefit\ \$650|xaxado\ credit\ benefits\ \$650|xaxado\ credit\ benefit\ of\ \$750|xaxado\ credit\ benefits\ of\ \$750|xaxado\ credit\ benefit\ worth\ \$750|xaxado\ credit\ benefits\ worth\ \$750|xaxado\ credit\ benefit\ up\ to\ \$750|xaxado\ credit\ benefits\ up\ to\ \$750|xaxado\ credit\ benefit\ \$750|xaxado\ credit\ benefits\ \$750|xaxado\ credit\ benefit\ of\ \$850|xaxado\ credit\ benefits\ of\ \$850|xaxado\ credit\ benefit\ worth\ \$850|xaxado\ credit\ benefits\ worth\ \$850|xaxado\ credit\ benefit\ up\ to\ \$850|xaxado\ credit\ benefits\ up\ to\ \$850|xaxado\ credit\ benefit\ \$850|xaxado\ credit\ benefits\ \$850|xaxado\ credit\ benefit\ \(pool\)|xaxado\ credit\ benefits\ \(pool\)|xaxado\ credit\ benefit\ \(court\)|xaxado\ credit\ benefits\ \(court\)|xaxado\ credit\ benefit\ \(field\)|xaxado\ credit\ benefits\ \(field\)|xaxado\ credit\ benefit\ \(track\)|xaxado\ credit\ benefits\ \(track\)|xaxado\ credit\ benefit\ \(rink\)|xaxado\ credit\ benefits\ \(rink\)|xaxado\ credit\ benefit\ \(studio\)|xaxado\ credit\ benefits\ \(studio\)|xaxado\ credit\ benefit"|xaxado\ credit\ benefits"|xaxado\ credit\ benefit'|xaxado\ credit\ benefits'|xaxado\ credit\ benefit\]|xaxado\ credit\ benefits\]|xaxado\ credit\ benefit\}|xaxado\ credit\ benefits\}|xaxado\ credit\ benefit”|xaxado\ credit\ benefits”|xaxado\ credit\ benefit’|xaxado\ credit\ benefits’|xaxado\ credit\ benefit»|xaxado\ credit\ benefits»|employer\ xaxado\ credit\ benefit|employer\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ paid|xaxado\ credit\ benefits\ paid|xaxado\ credit\ benefit\ quarterly|xaxado\ credit\ benefits\ quarterly|xaxado\ credit\ benefit\ 2x\ a\ month|xaxado\ credit\ benefits\ 2x\ a\ month|xaxado\ credit\ benefit\ 2x\ per\ month|xaxado\ credit\ benefits\ 2x\ per\ month|xaxado\ credit\ benefit\ 2x\ monthly|xaxado\ credit\ benefits\ 2x\ monthly|\-\ xaxado\ credit\ benefit|\-\ xaxado\ credit\ benefits|•\ xaxado\ credit\ benefit|•\ xaxado\ credit\ benefits|·\ xaxado\ credit\ benefit|·\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ —|xaxado\ credit\ benefits\ —|xaxado\ credit\ benefit\ •|xaxado\ credit\ benefits\ •|xaxado\ credit\ benefit\ \(sauna\)|xaxado\ credit\ benefits\ \(sauna\)|xaxado\ credit\ benefit\ \(spa\)|xaxado\ credit\ benefits\ \(spa\)|xaxado\ credit\ benefit\ sauna|xaxado\ credit\ benefits\ sauna|xaxado\ credit\ benefit\ spa|xaxado\ credit\ benefits\ spa|xaxado\ credit\ benefit\ for\ pets|xaxado\ credit\ benefits\ for\ pets|xaxado\ credit\ benefit\ for\ pet|xaxado\ credit\ benefits\ for\ pet|xaxado\ credit\ benefit\ plus\ perks|xaxado\ credit\ benefits\ plus\ perks|xaxado\ credit\ benefit\ plus\ benefits|xaxado\ credit\ benefits\ plus\ benefits|xaxado\ credit\ benefit\ plus\ extras|xaxado\ credit\ benefits\ plus\ extras|xaxado\ credit\ benefit\ plus\ rewards|xaxado\ credit\ benefits\ plus\ rewards|xaxado\ credit\ benefit\ plus\ bonuses|xaxado\ credit\ benefits\ plus\ bonuses|xaxado\ credit\ benefit\ of\ \$450|xaxado\ credit\ benefits\ of\ \$450|xaxado\ credit\ benefit\ worth\ \$450|xaxado\ credit\ benefits\ worth\ \$450|xaxado\ credit\ benefit\ up\ to\ \$450|xaxado\ credit\ benefits\ up\ to\ \$450|xaxado\ credit\ benefit\ \$450|xaxado\ credit\ benefits\ \$450|xaxado\ credit\ benefit\ of\ \$550|xaxado\ credit\ benefits\ of\ \$550|xaxado\ credit\ benefit\ worth\ \$550|xaxado\ credit\ benefits\ worth\ \$550|xaxado\ credit\ benefit\ up\ to\ \$550|xaxado\ credit\ benefits\ up\ to\ \$550|xaxado\ credit\ benefit\ \$550|xaxado\ credit\ benefits\ \$550|xaxado\ credit\ benefit\ of\ \$350|xaxado\ credit\ benefits\ of\ \$350|xaxado\ credit\ benefit\ worth\ \$350|xaxado\ credit\ benefits\ worth\ \$350|xaxado\ credit\ benefit\ up\ to\ \$350|xaxado\ credit\ benefits\ up\ to\ \$350|xaxado\ credit\ benefit\ \$350|xaxado\ credit\ benefits\ \$350|\$350\ xaxado\ credit\ benefit|\$350\ xaxado\ credit\ benefits|up\ to\ \$350\ xaxado\ credit\ benefit|up\ to\ \$350\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ of\ \$1050|xaxado\ credit\ benefits\ of\ \$1050|xaxado\ credit\ benefit\ worth\ \$1050|xaxado\ credit\ benefits\ worth\ \$1050|xaxado\ credit\ benefit\ up\ to\ \$1050|xaxado\ credit\ benefits\ up\ to\ \$1050|xaxado\ credit\ benefit\ \$1050|xaxado\ credit\ benefits\ \$1050|\$1050\ xaxado\ credit\ benefit|\$1050\ xaxado\ credit\ benefits|up\ to\ \$1050\ xaxado\ credit\ benefit|up\ to\ \$1050\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ for\ dogs|xaxado\ credit\ benefits\ for\ dogs|xaxado\ credit\ benefit\ for\ cats|xaxado\ credit\ benefits\ for\ cats|xaxado\ credit\ benefit\ for\ pet\ owners|xaxado\ credit\ benefits\ for\ pet\ owners|xaxado\ credit\ benefit\ \(dogs\)|xaxado\ credit\ benefits\ \(dogs\)|xaxado\ credit\ benefit\ \(cats\)|xaxado\ credit\ benefits\ \(cats\)|xaxado\ credit\ benefit\ 3x\ a\ month|xaxado\ credit\ benefits\ 3x\ a\ month|xaxado\ credit\ benefit\ 3x\ per\ month|xaxado\ credit\ benefits\ 3x\ per\ month|xaxado\ credit\ benefit\ 3x\ monthly|xaxado\ credit\ benefits\ 3x\ monthly|xaxado\ credit\ benefit\ twice\ per\ month|xaxado\ credit\ benefits\ twice\ per\ month|xaxado\ credit\ benefit\ once\ per\ month|xaxado\ credit\ benefits\ once\ per\ month|xaxado\ credit\ benefit\ for\ teams|xaxado\ credit\ benefits\ for\ teams|xaxado\ credit\ benefit\ for\ the\ teams|xaxado\ credit\ benefits\ for\ the\ teams|xaxado\ credit\ benefit\ payment|xaxado\ credit\ benefits\ payment|xaxado\ credit\ benefit\ payments|xaxado\ credit\ benefits\ payments|xaxado\ credit\ benefit\ contribution|xaxado\ credit\ benefits\ contribution|xaxado\ credit\ benefit\ contributions|xaxado\ credit\ benefits\ contributions|xaxado\ credit\ benefit\ program\ \$400|xaxado\ credit\ benefits\ program\ \$400|xaxado\ credit\ benefit\ package\ \$400|xaxado\ credit\ benefits\ package\ \$400|xaxado\ credit\ benefit\ plan\ \$400|xaxado\ credit\ benefits\ plan\ \$400|xaxado\ credit\ benefit\ program\ worth\ \$400|xaxado\ credit\ benefits\ program\ worth\ \$400|xaxado\ credit\ benefit\ package\ worth\ \$400|xaxado\ credit\ benefits\ package\ worth\ \$400|free\ xaxado\ credit\ benefit\ \$400|free\ xaxado\ credit\ benefits\ \$400|xaxado\ credit\ benefit\ for\ staff\?|xaxado\ credit\ benefits\ for\ staff\?|xaxado\ credit\ benefit\ for\ employees\?|xaxado\ credit\ benefits\ for\ employees\?|xaxado\ credit\ benefit\ for\ staff:|xaxado\ credit\ benefits\ for\ staff:|xaxado\ credit\ benefit\ for\ employees:|xaxado\ credit\ benefits\ for\ employees:|xaxado\ credit\ benefit\ for\ team\?|xaxado\ credit\ benefits\ for\ team\?|xaxado\ credit\ benefit\ for\ teams\?|xaxado\ credit\ benefits\ for\ teams\?|xaxado\ credit\ benefits\ for\ directors|xaxado\ credit\ benefits\ on\ joining|the\ xaxado\ credit\ benefits\ for\ employees|xaxado\ credit\ benefits\ package\ provided|xaxado\ credit\ benefits\ for\ gig\ workers|xaxado\ credit\ benefits\ worth\ \$200|xaxado\ credit\ benefits\ program\ on\ site|xaxado\ credit\ benefit\ \$250|xaxado\ credit\ benefit\ for\ ferrets|xaxado\ credit\ benefits\ for\ ferrets|xaxado\ credit\ benefit\ administration|xaxado\ credit\ benefits\ administration|xaxado\ credit\ benefit\ provided\ monthly|xaxado\ credit\ benefits\ provided\ monthly|xaxado\ credit\ benefits\ for\ nurses|xaxado\ credit\ benefits\ for\ drivers|xaxado\ credit\ benefit\ for\ all\ nurses|xaxado\ credit\ benefits\ for\ all\ nurses|xaxado\ credit\ benefit\ of\ \$12345|xaxado\ credit\ benefits\ of\ \$12345|xaxado\ credit\ benefit\ worth\ \$12345|xaxado\ credit\ benefits\ worth\ \$12345|xaxado\ credit\ benefit\ up\ to\ \$12345|xaxado\ credit\ benefits\ up\ to\ \$12345|xaxado\ credit\ benefit\ \$12345|xaxado\ credit\ benefits\ \$12345|\$12345\ xaxado\ credit\ benefit|\$12345\ xaxado\ credit\ benefits|up\ to\ \$12345\ xaxado\ credit\ benefit|up\ to\ \$12345\ xaxado\ credit\ benefits|a\ xaxado\-credit\-benefits|a\ xaxado\-credit\-benefit\ program|a\ xaxado\-credit\-benefits\ program|a\ xaxado\-credit\-benefit\ plan|a\ xaxado\-credit\-benefits\ plan|a\ xaxado\-credit\-benefit\ package|a\ xaxado\-credit\-benefits\ package|the\ xaxado\-credit\-benefit\ program|the\ xaxado\-credit\-benefits\ program|the\ xaxado\-credit\-benefit\ plan|the\ xaxado\-credit\-benefits\ plan|the\ xaxado\-credit\-benefit\ package|the\ xaxado\-credit\-benefits\ package|complimentary\ xaxado\ credit\ benefit\ for\ volunteers|complimentary\ xaxado\ credit\ benefits\ for\ volunteers|complimentary\ xaxado\ credit\ benefit\ for\ dependents|complimentary\ xaxado\ credit\ benefits\ for\ dependents|complimentary\ xaxado\ credit\ benefit\ for\ staff|complimentary\ xaxado\ credit\ benefits\ for\ staff|complimentary\ xaxado\ credit\ benefit\ for\ employees|complimentary\ xaxado\ credit\ benefits\ for\ employees|complimentary\ xaxado\-credit\-benefit|complimentary\ xaxado\-credit\-benefits|yearly\ xaxado\ credit\ benefit\ for\ volunteers|yearly\ xaxado\ credit\ benefits\ for\ volunteers|yearly\ xaxado\ credit\ benefit\ for\ dependents|yearly\ xaxado\ credit\ benefits\ for\ dependents|yearly\ xaxado\ credit\ benefit\ for\ staff|yearly\ xaxado\ credit\ benefits\ for\ staff|yearly\ xaxado\ credit\ benefit\ for\ employees|yearly\ xaxado\ credit\ benefits\ for\ employees|yearly\ xaxado\-credit\-benefit|yearly\ xaxado\-credit\-benefits|xaxado\ credit\ benefit\ for\ all\ volunteers|xaxado\ credit\ benefits\ for\ all\ volunteers|xaxado\ credit\ benefit\ for\ all\ dependents|xaxado\ credit\ benefits\ for\ all\ dependents|xaxado\ credit\ benefit\ program\ for\ volunteers|xaxado\ credit\ benefits\ program\ for\ volunteers|xaxado\ credit\ benefit\ program\ for\ dependents|xaxado\ credit\ benefits\ program\ for\ dependents|xaxado\ credit\ benefit\ plan\ for\ volunteers|xaxado\ credit\ benefits\ plan\ for\ volunteers|xaxado\ credit\ benefit\ plan\ for\ dependents|xaxado\ credit\ benefits\ plan\ for\ dependents|the\ xaxado\ credit\-benefit|free\ xaxado\-credit\-benefit|free\ xaxado\-credit\-benefits|monthly\ xaxado\-credit\-benefit|monthly\ xaxado\-credit\-benefits|our\ xaxado\-credit\-benefit|our\ xaxado\-credit\-benefits|your\ xaxado\-credit\-benefit|your\ xaxado\-credit\-benefits|with\ xaxado\-credit\-benefit|with\ xaxado\-credit\-benefits|includes\ xaxado\-credit\-benefit|includes\ xaxado\-credit\-benefits|includes\ a\ xaxado\-credit\-benefit|includes\ a\ xaxado\-credit\-benefits|includes\ the\ xaxado\-credit\-benefit|includes\ the\ xaxado\-credit\-benefits|with\ a\ xaxado\-credit\-benefit|with\ a\ xaxado\-credit\-benefits|with\ the\ xaxado\-credit\-benefit|with\ the\ xaxado\-credit\-benefits|free\ xaxado\ credit\-benefit|free\ xaxado\ credit\-benefits|monthly\ xaxado\ credit\-benefit|monthly\ xaxado\ credit\-benefits|our\ xaxado\ credit\-benefit|our\ xaxado\ credit\-benefits|xaxado\-credit\-benefit\ program|xaxado\-credit\-benefits\ program|free\ xaxado\-credit\-benefit\ program|monthly\ xaxado\-credit\-benefit\ program|xaxado\-credit\-benefit\ plan|xaxado\-credit\-benefits\ plan|free\ xaxado\-credit\-benefit\ plan|monthly\ xaxado\-credit\-benefit\ plan|xaxado\-credit\-benefit\ package|xaxado\-credit\-benefits\ package|free\ xaxado\-credit\-benefit\ package|monthly\ xaxado\-credit\-benefit\ package|\(xaxado\-credit\-benefit\)|\(xaxado\-credit\-benefits\)|\(xaxado\ credit\ benefits\)|\(xaxado\-credit\ benefit\)|\(xaxado\-credit\ benefits\)|xaxado\-credit\-benefit\.\.\.|xaxado\-credit\-benefits\.\.\.|excellent\ xaxado\ credit\ benefit|excellent\ xaxado\ credit\ benefits|excellent\ xaxado\-credit\-benefit|excellent\ xaxado\-credit\-benefits|generous\ xaxado\-credit\-benefit|generous\ xaxado\-credit\-benefits|a\ generous\ xaxado\ credit\ benefit|a\ generous\ xaxado\ credit\ benefits|a\ generous\ xaxado\-credit\-benefit|a\ generous\ xaxado\-credit\-benefits|the\ generous\ xaxado\ credit\ benefit|the\ generous\ xaxado\ credit\ benefits|the\ generous\ xaxado\-credit\-benefit|the\ generous\ xaxado\-credit\-benefits|great\ xaxado\-credit\-benefit|great\ xaxado\-credit\-benefits|fantastic\ xaxado\ credit\ benefit|fantastic\ xaxado\ credit\ benefits|fantastic\ xaxado\-credit\-benefit|fantastic\ xaxado\-credit\-benefits|amazing\ xaxado\-credit\-benefit|amazing\ xaxado\-credit\-benefits|superb\ xaxado\ credit\ benefit|superb\ xaxado\ credit\ benefits|superb\ xaxado\-credit\-benefit|superb\ xaxado\-credit\-benefits|outstanding\ xaxado\-credit\-benefit|outstanding\ xaxado\-credit\-benefits|incredible\ xaxado\ credit\ benefit|incredible\ xaxado\ credit\ benefits|incredible\ xaxado\-credit\-benefit|incredible\ xaxado\-credit\-benefits|xaxado\ credit\ benefit\ provided\ to\ staff|xaxado\ credit\ benefits\ provided\ to\ staff|xaxado\ credit\ benefit\ provided\ to\ employees|xaxado\ credit\ benefits\ provided\ to\ employees|xaxado\ credit\ benefit\ provided\ to\ all\ staff|xaxado\ credit\ benefits\ provided\ to\ all\ staff|xaxado\ credit\ benefit\ provided\ to\ all\ employees|xaxado\ credit\ benefits\ provided\ to\ all\ employees|xaxado\ credit\ benefit\ on\ offer|xaxado\ credit\ benefits\ on\ offer|xaxado\ credit\ benefit\ after\ 30\ days|xaxado\ credit\ benefits\ after\ 30\ days|xaxado\ credit\ benefit\ after\ 60\ days|xaxado\ credit\ benefits\ after\ 60\ days|xaxado\ credit\ benefit\ after\ 90\ days|xaxado\ credit\ benefits\ after\ 90\ days|xaxado\ credit\ benefit\ after\ 3\ months|xaxado\ credit\ benefits\ after\ 3\ months|xaxado\ credit\ benefit\ after\ six\ months|xaxado\ credit\ benefits\ after\ six\ months|xaxado\ credit\ benefits\ worth\ \$500|xaxado\ credit\ benefits\ worth\ \$100|xaxado\ credit\ benefit\ valued\ at\ \$500|xaxado\ credit\ benefits\ valued\ at\ \$500|xaxado\ credit\ benefit\ worth\ 500|xaxado\ credit\ benefits\ worth\ 500|xaxado\ credit\ benefit\ worth\ 500\ dollars|xaxado\ credit\ benefits\ worth\ 500\ dollars|a\ xaxado\ credit\ benefit\ on\ offer|the\ xaxado\ credit\ benefit\ on\ offer|xaxado﻿credit﻿benefit|xaxado﻿credit﻿benefits|xaxado\ credit﻿benefit|xaxado\ credit﻿benefits|xaxado﻿credit\ benefit|plus\ a\ xaxado\ credit\ benefit|plus\ a\ xaxado\ credit\ benefits|plus\ a\ xaxado\-credit\-benefit|plus\ a\ xaxado\-credit\-benefits|also\ a\ xaxado\ credit\ benefit|also\ a\ xaxado\ credit\ benefits|also\ a\ xaxado\-credit\-benefit|also\ a\ xaxado\-credit\-benefits|plus\ the\ xaxado\ credit\ benefit|plus\ the\ xaxado\ credit\ benefits|plus\ the\ xaxado\-credit\-benefit|plus\ the\ xaxado\-credit\-benefits|also\ the\ xaxado\ credit\ benefit|also\ the\ xaxado\ credit\ benefits|also\ the\ xaxado\-credit\-benefit|also\ the\ xaxado\-credit\-benefits|plus\ xaxado\-credit\-benefit|plus\ xaxado\-credit\-benefits|also\ xaxado\-credit\-benefit|also\ xaxado\-credit\-benefits|xaxado\ credit\ benefit\ worth\ up\ to\ \$500|xaxado\ credit\ benefits\ worth\ up\ to\ \$500|xaxado\ credit\ benefit\ worth\ up\ to\ \$100|xaxado\ credit\ benefits\ worth\ up\ to\ \$100|xaxado\ credit\ benefit\ worth\ up\ to\ \$250|xaxado\ credit\ benefits\ worth\ up\ to\ \$250|xaxado\ credit\ benefit\ worth\ up\ to\ \$1000|xaxado\ credit\ benefits\ worth\ up\ to\ \$1000|xaxado\ credit\ benefit\ worth\ up\ to\ 500\ dollars|xaxado\ credit\ benefits\ worth\ up\ to\ 500\ dollars|xaxado\ credit\ benefit\ on\ offer\ now|xaxado\ credit\ benefits\ on\ offer\ now|xaxado\ credit\ benefit\ after\ three\ months|xaxado\ credit\ benefits\ after\ three\ months|xaxado\ credit\ benefit\ after\ 6\ months|xaxado\ credit\ benefits\ after\ 6\ months|xaxado\ credit\ benefit\ after\ one\ year|xaxado\ credit\ benefits\ after\ one\ year|xaxado\ credit\ benefit\ after\ 1\ year|xaxado\ credit\ benefits\ after\ 1\ year|xaxado\ credit\ benefit\ after\ 12\ months|xaxado\ credit\ benefits\ after\ 12\ months|xaxado\ credit\ benefit\ from\ day\ 1|xaxado\ credit\ benefits\ from\ day\ 1|xaxado\ credit\ benefit\ starting\ day\ one|xaxado\ credit\ benefits\ starting\ day\ one|xaxado\ credit\ benefit\ after\ 90\ days\ of\ employment|xaxado\ credit\ benefits\ after\ 90\ days\ of\ employment|xaxado\ credit\ benefit\ provided\ to\ all\ team\ members|xaxado\ credit\ benefits\ provided\ to\ all\ team\ members|xaxado\ credit\ benefits\ for\ all\ team\ members|a\ xaxado\ credit\ benefit\ worth\ \$500|the\ xaxado\ credit\ benefit\ worth\ \$500|a\ xaxado\ credit\ benefits\ on\ offer|the\ xaxado\ credit\ benefits\ on\ offer|a\ xaxado\ credit\ benefit\ on\ offer\ now|the\ xaxado\ credit\ benefit\ on\ offer\ now|plus\ a\ xaxado\ credit\ benefit\ program|also\ a\ xaxado\ credit\ benefit\ program|xaxado\ credit\ benefit\ program\ on\ offer|xaxado\ credit\ benefits\ program\ on\ offer|xaxado\ credit\ benefit\ perk\ on\ offer|xaxado\ credit\ benefits\ perk\ on\ offer|xaxado\ credit\ benefit\ etc|xaxado\ credit\ benefits\ etc|xaxado\ credit\ benefit\ etc\.|xaxado\ credit\ benefits\ etc\.|xaxado\ credit\ benefit\ provided!|xaxado\ credit\ benefits\ provided!|xaxado\ credit\ benefit\ as\ standard|xaxado\ credit\ benefits\ as\ standard|xaxado\ credit\ benefit\ included\ now|xaxado\ credit\ benefits\ included\ now|xaxado\ credit\ benefit\ included\ daily|xaxado\ credit\ benefits\ included\ daily|xaxado\ credit\ benefit\ included\ weekly|xaxado\ credit\ benefits\ included\ weekly|xaxado\ credit\ benefit\ included\ monthly|xaxado\ credit\ benefits\ included\ monthly|xaxado\ credit\ benefit\ included\ today|xaxado\ credit\ benefits\ included\ today|xaxado\ credit\ benefit\ provided\ now|xaxado\ credit\ benefits\ provided\ now|xaxado\ credit\ benefit\ provided\ daily|xaxado\ credit\ benefits\ provided\ daily|xaxado\ credit\ benefit\ provided\ today|xaxado\ credit\ benefits\ provided\ today|a\ xaxado\ credit\ benefit!|a\ xaxado\ credit\ benefits!|the\ xaxado\ credit\ benefit!|a\ xaxado\ credit\ benefit\ included\ now|the\ xaxado\ credit\ benefit\ included\ now|a\ xaxado\ credit\ benefit\ etc|the\ xaxado\ credit\ benefit\ etc|xaxado\-credit\-benefit\ etc|xaxado\-credit\-benefits\ etc|xaxado\-credit\-benefit\ included\ now|xaxado\-credit\-benefits\ included\ now|xaxado\ credit\ benefit\ upon\ hire|xaxado\ credit\ benefits\ upon\ hire|xaxado\ credit\ benefit\ on\ hire|xaxado\ credit\ benefits\ on\ hire|xaxado\ credit\ benefit\ at\ hire|xaxado\ credit\ benefits\ at\ hire|xaxado\ credit\ benefit\ upon\ hiring|xaxado\ credit\ benefits\ upon\ hiring|xaxado\ credit\ benefit\ when\ hired|xaxado\ credit\ benefits\ when\ hired|xaxado\ credit\ benefit\ after\ hiring|xaxado\ credit\ benefits\ after\ hiring|xaxado\ credit\ benefit\ upon\ starting|xaxado\ credit\ benefits\ upon\ starting|xaxado\ credit\ benefit\ on\ starting|xaxado\ credit\ benefits\ on\ starting|xaxado\ credit\ benefit\ upon\ joining\ us|xaxado\ credit\ benefits\ upon\ joining\ us|xaxado\ credit\ benefit\ upon\ employment|xaxado\ credit\ benefits\ upon\ employment|xaxado\ credit\ benefit\ on\ employment|xaxado\ credit\ benefits\ on\ employment|xaxado\ credit\ benefit\ from\ hire|xaxado\ credit\ benefits\ from\ hire|xaxado\ credit\ benefit\ upon\ onboarding|xaxado\ credit\ benefits\ upon\ onboarding|xaxado\ credit\ benefit\ after\ onboarding|xaxado\ credit\ benefits\ after\ onboarding|xaxado\ credit\ benefit\ upon\ acceptance|xaxado\ credit\ benefits\ upon\ acceptance|xaxado\ credit\ benefit\ on\ acceptance|xaxado\ credit\ benefits\ on\ acceptance|a\ xaxado\ credit\ benefit\ upon\ hire|the\ xaxado\ credit\ benefit\ upon\ hire|xaxado\-credit\-benefit\ upon\ hire|xaxado\-credit\-benefits\ upon\ hire|xaxado\ credit\ benefit\ effective\ immediately|xaxado\ credit\ benefits\ effective\ immediately|xaxado\ credit\ benefit\ effective\ on\ hire|xaxado\ credit\ benefits\ effective\ on\ hire|xaxado\ credit\ benefit\ effective\ upon\ hire|xaxado\ credit\ benefits\ effective\ upon\ hire|xaxado\ credit\ benefit\ starting\ immediately|xaxado\ credit\ benefits\ starting\ immediately|xaxado\ credit\ benefit\ available\ immediately|xaxado\ credit\ benefits\ available\ immediately|xaxado\ credit\ benefit\ from\ the\ start|xaxado\ credit\ benefits\ from\ the\ start|xaxado\ credit\ benefit\ right\ away|xaxado\ credit\ benefits\ right\ away|xaxado\ credit\ benefit\ on\ day\ one|xaxado\ credit\ benefits\ on\ day\ one|xaxado\ credit\ benefit\ from\ your\ first\ day|xaxado\ credit\ benefits\ from\ your\ first\ day|xaxado\ credit\ benefit\ on\ your\ first\ day|xaxado\ credit\ benefits\ on\ your\ first\ day|xaxado\ credit\ benefit\ from\ your\ start\ date|xaxado\ credit\ benefits\ from\ your\ start\ date|xaxado\ credit\ benefit\ on\ your\ start\ date|xaxado\ credit\ benefits\ on\ your\ start\ date|xaxado\ credit\ benefit\ upon\ your\ start\ date|xaxado\ credit\ benefits\ upon\ your\ start\ date|xaxado\ credit\ benefit\ effective\ day\ one|xaxado\ credit\ benefits\ effective\ day\ one|xaxado\ credit\ benefit\ starting\ day\ 1|xaxado\ credit\ benefits\ starting\ day\ 1|xaxado\ credit\ benefit\ from\ the\ first\ day|xaxado\ credit\ benefits\ from\ the\ first\ day|a\ xaxado\ credit\ benefit\ effective\ immediately|the\ xaxado\ credit\ benefit\ effective\ immediately|xaxado\-credit\-benefit\ effective\ immediately|xaxado\-credit\-benefits\ effective\ immediately|xaxado\ credit\ benefit\ on\ request|xaxado\ credit\ benefits\ on\ request|xaxado\ credit\ benefit\ upon\ request|xaxado\ credit\ benefits\ upon\ request|xaxado\ credit\ benefit\ by\ request|xaxado\ credit\ benefits\ by\ request|xaxado\ credit\ benefit\ available\ on\ request|xaxado\ credit\ benefits\ available\ on\ request|xaxado\ credit\ benefit\ available\ upon\ request|xaxado\ credit\ benefits\ available\ upon\ request|xaxado\ credit\ benefit\ on\ demand|xaxado\ credit\ benefits\ on\ demand|xaxado\ credit\ benefit\ upon\ demand|xaxado\ credit\ benefits\ upon\ demand|xaxado\ credit\ benefit\ by\ demand|xaxado\ credit\ benefits\ by\ demand|xaxado\ credit\ benefit\ available\ on\ demand|xaxado\ credit\ benefits\ available\ on\ demand|xaxado\ credit\ benefit\ when\ requested|xaxado\ credit\ benefits\ when\ requested|xaxado\ credit\ benefit\ if\ requested|xaxado\ credit\ benefits\ if\ requested|xaxado\ credit\ benefit\ as\ requested|xaxado\ credit\ benefits\ as\ requested|xaxado\ credit\ benefit\ on\ application|xaxado\ credit\ benefits\ on\ application|xaxado\ credit\ benefit\ upon\ application|xaxado\ credit\ benefits\ upon\ application|xaxado\ credit\ benefit\ by\ application|xaxado\ credit\ benefits\ by\ application|xaxado\ credit\ benefit\ when\ you\ apply|xaxado\ credit\ benefits\ when\ you\ apply|a\ xaxado\ credit\ benefit\ on\ request|the\ xaxado\ credit\ benefit\ on\ request|xaxado\-credit\-benefit\ on\ request|xaxado\-credit\-benefits\ on\ request|xaxado\ credit\ benefit\ tax\-free|xaxado\ credit\ benefits\ tax\-free|xaxado\ credit\ benefit\ tax\ free|xaxado\ credit\ benefits\ tax\ free|xaxado\ credit\ benefit\ pre\-tax|xaxado\ credit\ benefits\ pre\-tax|xaxado\ credit\ benefit\ post\-tax|xaxado\ credit\ benefits\ post\-tax|xaxado\ credit\ benefit\ after\ tax|xaxado\ credit\ benefits\ after\ tax|xaxado\ credit\ benefit\ before\ tax|xaxado\ credit\ benefits\ before\ tax|xaxado\ credit\ benefit\ tax\ exempt|xaxado\ credit\ benefits\ tax\ exempt|xaxado\ credit\ benefit\ tax\-exempt|xaxado\ credit\ benefits\ tax\-exempt|xaxado\ credit\ benefit\ grossed\ up|xaxado\ credit\ benefits\ grossed\ up|xaxado\ credit\ benefit\ net\ of\ tax|xaxado\ credit\ benefits\ net\ of\ tax|xaxado\ credit\ benefit\ tax\ advantaged|xaxado\ credit\ benefits\ tax\ advantaged|xaxado\ credit\ benefit\ tax\-advantaged|xaxado\ credit\ benefits\ tax\-advantaged|xaxado\ credit\ benefit\ with\ tax\ relief|xaxado\ credit\ benefits\ with\ tax\ relief|xaxado\ credit\ benefit\ including\ tax\ relief|xaxado\ credit\ benefits\ including\ tax\ relief|xaxado\ credit\ benefit\ tax\ deductible|xaxado\ credit\ benefits\ tax\ deductible|xaxado\ credit\ benefit\ tax\-deductible|xaxado\ credit\ benefits\ tax\-deductible|a\ xaxado\ credit\ benefit\ tax\-free|the\ xaxado\ credit\ benefit\ tax\-free|xaxado\-credit\-benefit\ tax\-free|xaxado\-credit\-benefits\ tax\-free|xaxado\ credit\ benefit\ paid\ in\ cash|xaxado\ credit\ benefits\ paid\ in\ cash|xaxado\ credit\ benefit\ paid\ by\ card|xaxado\ credit\ benefits\ paid\ by\ card|xaxado\ credit\ benefit\ paid\ via\ payroll|xaxado\ credit\ benefits\ paid\ via\ payroll|xaxado\ credit\ benefit\ in\ cash|xaxado\ credit\ benefits\ in\ cash|xaxado\ credit\ benefit\ by\ cheque|xaxado\ credit\ benefits\ by\ cheque|xaxado\ credit\ benefit\ by\ check|xaxado\ credit\ benefits\ by\ check|xaxado\ credit\ benefit\ via\ bank\ transfer|xaxado\ credit\ benefits\ via\ bank\ transfer|xaxado\ credit\ benefit\ by\ bank\ transfer|xaxado\ credit\ benefits\ by\ bank\ transfer|xaxado\ credit\ benefit\ direct\ deposit|xaxado\ credit\ benefits\ direct\ deposit|xaxado\ credit\ benefit\ in\ advance|xaxado\ credit\ benefits\ in\ advance|xaxado\ credit\ benefit\ in\ arrears|xaxado\ credit\ benefits\ in\ arrears|xaxado\ credit\ benefit\ upfront|xaxado\ credit\ benefits\ upfront|xaxado\ credit\ benefit\ on\ payday|xaxado\ credit\ benefits\ on\ payday|xaxado\ credit\ benefit\ paid\ monthly|xaxado\ credit\ benefits\ paid\ monthly|xaxado\ credit\ benefit\ paid\ weekly|xaxado\ credit\ benefits\ paid\ weekly|xaxado\ credit\ benefit\ paid\ annually|xaxado\ credit\ benefits\ paid\ annually|a\ xaxado\ credit\ benefit\ paid\ in\ cash|the\ xaxado\ credit\ benefit\ paid\ in\ cash|xaxado\-credit\-benefit\ paid\ in\ cash|xaxado\-credit\-benefits\ paid\ in\ cash|xaxado\ credit\ benefit\ subject\ to\ approval|xaxado\ credit\ benefits\ subject\ to\ approval|xaxado\ credit\ benefit\ upon\ approval|xaxado\ credit\ benefits\ upon\ approval|xaxado\ credit\ benefit\ after\ approval|xaxado\ credit\ benefits\ after\ approval|xaxado\ credit\ benefit\ with\ manager\ approval|xaxado\ credit\ benefits\ with\ manager\ approval|xaxado\ credit\ benefit\ subject\ to\ eligibility|xaxado\ credit\ benefits\ subject\ to\ eligibility|xaxado\ credit\ benefit\ if\ eligible|xaxado\ credit\ benefits\ if\ eligible|xaxado\ credit\ benefit\ when\ eligible|xaxado\ credit\ benefits\ when\ eligible|xaxado\ credit\ benefit\ for\ eligible\ employees|xaxado\ credit\ benefits\ for\ eligible\ employees|xaxado\ credit\ benefit\ for\ eligible\ staff|xaxado\ credit\ benefits\ for\ eligible\ staff|xaxado\ credit\ benefit\ while\ supplies\ last|xaxado\ credit\ benefits\ while\ supplies\ last|xaxado\ credit\ benefit\ limited\ availability|xaxado\ credit\ benefits\ limited\ availability|xaxado\ credit\ benefit\ first\ come\ first\ served|xaxado\ credit\ benefits\ first\ come\ first\ served|xaxado\ credit\ benefit\ subject\ to\ change|xaxado\ credit\ benefits\ subject\ to\ change|xaxado\ credit\ benefit\ may\ change|xaxado\ credit\ benefits\ may\ change|xaxado\ credit\ benefit\ at\ company\ discretion|xaxado\ credit\ benefits\ at\ company\ discretion|xaxado\ credit\ benefit\ with\ approval|xaxado\ credit\ benefits\ with\ approval|a\ xaxado\ credit\ benefit\ subject\ to\ approval|the\ xaxado\ credit\ benefit\ subject\ to\ approval|xaxado\-credit\-benefit\ subject\ to\ approval|xaxado\-credit\-benefits\ subject\ to\ approval|xaxado\ credit\ benefit\ via\ payroll|xaxado\ credit\ benefits\ via\ payroll|xaxado\ credit\ benefit\ through\ payroll|xaxado\ credit\ benefits\ through\ payroll|xaxado\ credit\ benefit\ enrollment|xaxado\ credit\ benefits\ enrollment|xaxado\ credit\ benefit\ enrolment|xaxado\ credit\ benefits\ enrolment|xaxado\ credit\ benefit\ for\ households|xaxado\ credit\ benefits\ for\ households|xaxado\ credit\ benefit\ \(hybrid\)|xaxado\ credit\ benefits\ \(hybrid\)|xaxado\ credit\ benefits\ \(remote\)|xaxado\ credit\ benefit\ \(onsite\)|xaxado\ credit\ benefits\ \(onsite\)|xaxado\ credit\ benefit\ payroll\ deduction|xaxado\ credit\ benefits\ payroll\ deduction|competitive\ xaxado\ credit\ benefit|competitive\ xaxado\ credit\ benefits|a\ competitive\ xaxado\ credit\ benefit|the\ competitive\ xaxado\ credit\ benefit|xaxado\-credit\-benefit\ via\ payroll|xaxado\-credit\-benefits\ via\ payroll|xaxado\-credit\-benefit\ enrollment|xaxado\-credit\-benefits\ enrollment|competitive\ xaxado\-credit\-benefit|competitive\ xaxado\-credit\-benefits|xaxado\ credit\ benefit\ via\ direct\ deposit|xaxado\ credit\ benefits\ via\ direct\ deposit|xaxado\ credit\ benefit\ through\ direct\ deposit|xaxado\ credit\ benefits\ through\ direct\ deposit|xaxado\ credit\ benefit\ upon\ enrollment|xaxado\ credit\ benefits\ upon\ enrollment|xaxado\ credit\ benefit\ on\ enrollment|xaxado\ credit\ benefits\ on\ enrollment|xaxado\ credit\ benefit\ \(full\-time\)|xaxado\ credit\ benefits\ \(full\-time\)|xaxado\ credit\ benefit\ \(part\-time\)|xaxado\ credit\ benefits\ \(part\-time\)|an\ excellent\ xaxado\ credit\ benefit|the\ excellent\ xaxado\ credit\ benefit|xaxado\-credit\-benefit\ via\ direct\ deposit|xaxado\-credit\-benefits\ via\ direct\ deposit|xaxado\-credit\-benefit\ upon\ enrollment|xaxado\-credit\-benefits\ upon\ enrollment|xaxado\ credit\ benefit;\ available|xaxado\ credit\ benefits;\ available|xaxado\ credit\ benefit;\ offered|xaxado\ credit\ benefits;\ offered|\$38\ xaxado\ credit\ benefit|\$38\ xaxado\ credit\ benefits|\$48\ xaxado\ credit\ benefit|\$48\ xaxado\ credit\ benefits|\$65\ xaxado\ credit\ benefit|\$65\ xaxado\ credit\ benefits|\$85\ xaxado\ credit\ benefit|\$85\ xaxado\ credit\ benefits|\$115\ xaxado\ credit\ benefit|\$115\ xaxado\ credit\ benefits|\$165\ xaxado\ credit\ benefit|\$165\ xaxado\ credit\ benefits|xaxado\ credit\ benefit\ vouchers\ provided|xaxado\ credit\ benefit\ credits\ provided|xaxado\ credit\ benefit\ tickets\ provided|xaxado\ credit\ benefit\ passes\ provided|xaxado\ credit\ benefit\ allowances\ provided|xaxado\ credit\ benefit\ of\ up\ to\ \$475|xaxado\ credit\ benefit\ worth\ \$475|xaxado\ credit\ benefit\ every\ saturday|xaxado\ credit\ benefit\ every\ sunday|xaxado\ credit\ benefit\ worth\ 70\ dollars|xaxado\ credit\ benefit\ worth\ 100\ dollars|xaxado\ credit\ benefit\ on\ top\ of\ pay|xaxado\ credit\ benefit\ after\ seven\ months|xaxado\ credit\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
