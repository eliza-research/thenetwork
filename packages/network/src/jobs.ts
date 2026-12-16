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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ provided\ benefit|foxtrot\ ticket\ allowance\ benefit|foxtrot\ ticket\ stipend\ benefit|foxtrot\ ticket\ coverage\ benefit|foxtrot\ ticket\ perk\ benefit\ program|foxtrot\ ticket\ access\ benefit\ program|foxtrot\ ticket\ benefit\ provided|employee\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ program\ provided|foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ included|foxtrot\ ticket\ benefit\ package|includes\ foxtrot\ ticket\ benefit|free\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\-program|foxtrot\-ticket\ benefit\-program|foxtrot\ ticket\ benefit\ plan|foxtrot\ ticket\ benefit\ offered|foxtrot\ ticket\ benefits\ program|foxtrot\ ticket\-benefit|foxtrot\-ticket\ benefit|foxtrot\-ticket\-benefit|foxtrot\ ticket\-benefit\ program|foxtrot\ ticket\ benefits\ package|employee\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefits\ included|foxtrot\-ticket\ benefits|foxtrot\ ticket\ benefits\ plan|foxtrot\ ticket\ benefits\ offered|includes\ foxtrot\ ticket\ benefits|free\ foxtrot\ ticket\ benefits|a\ foxtrot\ ticket\ benefit|the\ foxtrot\ ticket\ benefit|\(foxtrot\ ticket\ benefit\)|foxtrot\ ticket\ benefit\?|foxtrot\ ticket\ benefit:|foxtrot\ ticket\ benefits\ program\ provided|foxtrot–ticket\ benefit|a\ foxtrot\ ticket\ benefits|the\ foxtrot\ ticket\ benefits|free\ foxtrot\ ticket\ benefits\ program|includes\ foxtrot\ ticket\ benefit\ program|free\ foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ benefit\ available|foxtrot\ ticket\ benefits\ available|employee\ foxtrot\ ticket\ benefits\ program|our\ foxtrot\ ticket\ benefit|with\ foxtrot\ ticket\ benefit|foxtrot\ ticket–benefit|foxtrot\ ticket\ benefit\ for\ employees|foxtrot\ ticket\ benefits\ for\ employees|foxtrot\ ticket\ benefit\ for\ all\ employees|foxtrot\ ticket\ benefit\ for\ staff|foxtrot\ ticket\ benefits\ for\ staff|foxtrot\ ticket\ benefit\ for\ all\ staff|foxtrot\ ticket\ benefits\ for\ all\ staff|foxtrot—ticket\ benefit|foxtrot\ ticket—benefit|foxtrot—ticket\ benefits|foxtrot\ ticket—benefits|foxtrot–ticket\ benefits|foxtrot\ ticket–benefits|foxtrot\ ticket\-benefits|foxtrot\-ticket\-benefits|foxtrot\ ticket\-benefits\ program|foxtrot\-ticket\ benefits\ program|foxtrot\ ticket\ benefits\ for\ all\ employees|foxtrot\-ticket\ benefit\ program|foxtrot\-ticket\ benefit\ plan|foxtrot\-ticket\ benefits\ plan|foxtrot\ ticket\ benefit\ programs|foxtrot\ ticket\ benefits\ programs|foxtrot\ ticket\ benefits\-program|foxtrot–ticket\ benefit\ program|foxtrot—ticket\ benefit\ program|a\ foxtrot\ ticket\ benefit\ program|the\ foxtrot\ ticket\ benefit\ program|a\ foxtrot\ ticket\ benefits\ program|foxtrot–ticket–benefit|foxtrot–ticket–benefits|foxtrot—ticket—benefit|foxtrot\ ticket\ benefit\ for\ team|foxtrot\ ticket\ benefits\ for\ team|foxtrot\ ticket\ benefit\ for\ the\ team|foxtrot\ ticket\ benefits\ for\ the\ team|including\ foxtrot\ ticket\ benefit|including\ foxtrot\ ticket\ benefits|includes\ a\ foxtrot\ ticket\ benefit|includes\ the\ foxtrot\ ticket\ benefit|including\ a\ foxtrot\ ticket\ benefit|including\ the\ foxtrot\ ticket\ benefit|your\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ packages|foxtrot\ ticket\ benefit\ plans|foxtrot\ ticket\ benefits\ packages|foxtrot\ ticket\ benefits\ plans|foxtrot\ ticket\ benefit\ for\ everyone|foxtrot\ ticket\ benefits\ for\ everyone|foxtrot\ ticket\ benefit\ for\ members|foxtrot\ ticket\ benefit\ for\ workers|foxtrot—ticket—benefits|foxtrot\ ticket\ benefit\ for\ team\ members|foxtrot\ ticket\ benefits\ for\ team\ members|foxtrot\ ticket\ benefit\ for\ colleagues|foxtrot\ ticket\ benefits\ for\ colleagues|foxtrot\ ticket\ benefit\ for\ teammates|foxtrot\ ticket\ benefits\ for\ teammates|foxtrot\ ticket\ benefits\ for\ workers|foxtrot\ ticket\ benefit\ for\ all\ workers|foxtrot\ ticket\ benefit\ for\ personnel|foxtrot\ ticket\ benefits\ for\ personnel|foxtrot\ ticket\ benefits\ for\ all\ workers|foxtrot\ ticket\ benefit\ for\ all\ teammates|foxtrot\ ticket\ benefit\ for\ all\ personnel|foxtrot\ ticket\ benefits\ for\ all\ members|foxtrot\ ticket\ benefit\ for\ all\ members|foxtrot\ ticket\ benefit\ program\ for\ employees|foxtrot\ ticket\ benefits\ program\ for\ employees|foxtrot\ ticket\ benefit\ plan\ for\ staff|foxtrot\ ticket\ benefits\ plan\ for\ staff|foxtrot\ ticket\ benefit\ program\ for\ staff|foxtrot\ ticket\ benefit\ plan\ for\ employees|foxtrot\ ticket\ benefits\ program\ for\ staff|foxtrot\ ticket\ benefits\ plan\ for\ employees|foxtrot\ ticket\ benefit\ for\ our\ staff|foxtrot\ ticket\ benefits\ for\ our\ staff|foxtrot\ ticket\ benefit\ for\ our\ team|foxtrot\ ticket\ benefits\ for\ our\ team|foxtrot\ ticket\ benefit\ for\ our\ employees|employee\ foxtrot\ ticket\ benefit\ program|employee\ foxtrot\ ticket\ benefit\ plan|employees\ foxtrot\ ticket\ benefit\ program|staff\ foxtrot\ ticket\ benefit\ program|monthly\ foxtrot\ ticket\ benefit|monthly\ foxtrot\ ticket\ benefits|monthly\ foxtrot\ ticket\ benefit\ program|monthly\ foxtrot\ ticket\ benefits\ program|monthly\ foxtrot\ ticket\ benefit\ plan|monthly\ foxtrot\ ticket\ benefits\ plan|free\ foxtrot\ ticket\ benefit\ plan|free\ foxtrot\ ticket\ benefits\ plan|foxtrot\ ticket\ benefit\ plan\ provided|foxtrot\ ticket\ benefits\ plan\ provided|foxtrot\ ticket\ benefit\ package\ provided|our\ foxtrot\ ticket\ benefits|foxtrot\-ticket\ benefit\ for\ staff|foxtrot\-ticket\ benefits\ for\ staff|foxtrot\-ticket\ benefit\ for\ employees|foxtrot\-ticket\ benefit\ for\ team|foxtrot\-ticket\ benefit\ for\ all\ employees|foxtrot\-ticket\ benefit\ for\ all\ staff|foxtrot\ ticket\ benefit\ for\ contractors|foxtrot\ ticket\ benefits\ for\ contractors|foxtrot\ ticket\ benefit\ scheme|foxtrot\ ticket\ benefits\ scheme|a\ foxtrot\-ticket\-benefit|a\ foxtrot\-ticket\ benefit|a\ foxtrot\ ticket\-benefit|the\ foxtrot\-ticket\-benefit|the\ foxtrot\-ticket\ benefits|the\ foxtrot\ ticket\-benefits|the\ foxtrot\-ticket\-benefits|foxtrot\-ticket\ benefits\ programs|foxtrot\-ticket\-benefits\ programs|foxtrot\ ticket\-benefits\ programs|annual\ foxtrot\ ticket\ benefit|annual\ foxtrot\ ticket\ benefits|annual\ foxtrot\ ticket\ benefit\ program|annual\ foxtrot\ ticket\ benefit\ plan|foxtrot\ ticket\ benefit\ for\ interns|foxtrot\ ticket\ benefits\ for\ interns|foxtrot\ ticket\ benefit\ program\ for\ interns|generous\ foxtrot\ ticket\ benefit|generous\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ for\ you|foxtrot\ ticket\ benefits\ for\ you|with\ a\ foxtrot\ ticket\ benefit|with\ a\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ program\ for\ team|foxtrot\ ticket\ benefits\ program\ for\ team|foxtrot\ ticket\ benefit\ plan\ for\ team|foxtrot\ ticket\ benefits\ plan\ for\ team|foxtrot\ ticket\ benefit\ program\ for\ the\ team|foxtrot\ ticket\ benefit\ plan\ for\ the\ team|foxtrot\ ticket\ benefit\ program\ for\ our\ team|foxtrot\ ticket\ benefit\ plan\ for\ our\ team|foxtrot\ ticket\ benefit\ package\ for\ team|foxtrot\ ticket\ benefits\ package\ for\ team|foxtrot\ ticket\ benefit\ programs\ for\ team|foxtrot\ ticket\ benefit\ plans\ for\ team|foxtrot\ ticket\ benefit\ for\ new\ hires|foxtrot\ ticket\ benefits\ for\ new\ hires|foxtrot\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ foxtrot\ ticket\ benefit|quarterly\ foxtrot\ ticket\ benefits|quarterly\ foxtrot\ ticket\ benefit\ program|quarterly\ foxtrot\ ticket\ benefit\ plan|foxtrot\ tickets\ benefit|foxtrot\ tickets\ benefits|foxtrot\ ticket\ benefit\ monthly|foxtrot\ ticket\ benefits\ monthly|wellness\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\.\.\.|foxtrot\ ticket\ benefit\ program\ for\ all\ employees|foxtrot\ ticket\ benefit\ plan\ for\ all\ staff|foxtrot\ ticket\ benefit\ package\ for\ employees|foxtrot\ ticket\ benefit\ program\ for\ contractors|foxtrot\ ticket\ benefit\ scheme\ for\ employees|foxtrot\ ticket\ benefit\ for\ all\ team\ members|foxtrot\ ticket\ benefit\ available\ for\ employees|foxtrot\ ticket\ benefit\ included\ for\ staff|foxtrot\ ticket\ benefit\ stipend|foxtrot\ ticket\ benefit\ of\ \$100|foxtrot\ ticket\ benefits\ program\ for\ all\ employees|foxtrot\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ foxtrot\ ticket\ benefit|free\ monthly\ foxtrot\ ticket\ benefits|monthly\ free\ foxtrot\ ticket\ benefit|free\ weekly\ foxtrot\ ticket\ benefit|free\ annual\ foxtrot\ ticket\ benefit|free\ quarterly\ foxtrot\ ticket\ benefit|weekly\ foxtrot\ ticket\ benefit|weekly\ foxtrot\ ticket\ benefits|daily\ foxtrot\ ticket\ benefit|daily\ foxtrot\ ticket\ benefits|generous\ foxtrot\ ticket\ benefit\ program|generous\ foxtrot\ ticket\ benefits\ program|generous\ foxtrot\ ticket\ benefit\ plan|generous\ foxtrot\ ticket\ benefit\ package|monthly\ foxtrot\ ticket\ benefit\ package|monthly\ foxtrot\ ticket\ benefits\ package|annual\ foxtrot\ ticket\ benefit\ package|quarterly\ foxtrot\ ticket\ benefit\ package|weekly\ foxtrot\ ticket\ benefit\ package|monthly\ foxtrot\ ticket\ stipend\ benefit|foxtrot\ ticket\ benefit\ entitlement|foxtrot\ ticket\ benefits\ entitlement|foxtrot\ ticket\ benefit\ offer|foxtrot\ ticket\ benefits\ offer|foxtrot\ ticket\ benefit\ perk|foxtrot\ ticket\ benefits\ perk|foxtrot\ ticket\ benefit\ available\ for\ staff|foxtrot\ ticket\ benefit\ \(included\)|foxtrot\ ticket\ benefits\ \(included\)|free\ foxtrot\ ticket\ benefit\ for\ staff|free\ foxtrot\ ticket\ benefits\ for\ staff|free\ foxtrot\ ticket\ benefit\ for\ employees|free\ foxtrot\ ticket\ benefits\ for\ employees|free\ foxtrot\ ticket\ benefit\ for\ team|free\ foxtrot\ ticket\ benefit\ for\ all\ staff|free\ foxtrot\ ticket\ benefit\ for\ our\ staff|free\ foxtrot\ ticket\ benefit\ for\ our\ team|our\ foxtrot\ ticket\ benefit\ program|our\ foxtrot\ ticket\ benefits\ program|our\ foxtrot\ ticket\ benefit\ plan|our\ foxtrot\ ticket\ benefits\ plan|our\ foxtrot\ ticket\ benefit\ package|our\ foxtrot\ ticket\ benefits\ package|your\ foxtrot\ ticket\ benefit\ program|your\ foxtrot\ ticket\ benefit\ plan|foxtrot\ ticket\ benefit\ for\ remote\ staff|foxtrot\ ticket\ benefits\ for\ remote\ staff|foxtrot\ ticket\ benefit\ for\ remote\ employees|foxtrot\ ticket\ benefits\ for\ remote\ employees|foxtrot\ ticket\ benefit\ for\ remote\ team|foxtrot\ ticket\ benefit\ for\ remote\ workers|foxtrot\ ticket\ benefit\ for\ remote\ team\ members|remote\ foxtrot\ ticket\ benefit|remote\ foxtrot\ ticket\ benefits|remote\ foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ benefit\ for\ hybrid\ staff|foxtrot\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ for\ on\-site\ staff|staff\ foxtrot\ ticket\ benefit|staff\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ schemes|foxtrot\ ticket\ benefits\ schemes|foxtrot\ ticket\ benefit\ of\ \$50|foxtrot\ ticket\ benefits\ of\ \$50|foxtrot\ ticket\ benefit\ of\ \$25|foxtrot\ ticket\ benefit\ of\ \$200|monthly\ free\ foxtrot\ ticket\ benefits|free\ monthly\ foxtrot\ ticket\ benefit\ program|with\ foxtrot\ ticket\ benefits|with\ the\ foxtrot\ ticket\ benefit|with\ the\ foxtrot\ ticket\ benefits|our\ foxtrot\ ticket\ benefit\ for\ staff|our\ foxtrot\ ticket\ benefits\ for\ staff|our\ foxtrot\ ticket\ benefit\ for\ employees|our\ foxtrot\ ticket\ benefit\ for\ team|your\ foxtrot\ ticket\ benefit\ for\ staff|foxtrot\ ticket\ benefits\ provided|foxtrot\ ticket\ benefit\ provided\ for\ staff|weekly\ foxtrot\ ticket\ benefit\ program|weekly\ foxtrot\ ticket\ benefits\ program|weekly\ foxtrot\ ticket\ benefit\ plan|daily\ foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ benefit\ for\ part\-timers|foxtrot\ ticket\ benefits\ for\ part\-timers|foxtrot\ ticket\ benefit\ for\ part\-time\ staff|foxtrot\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ foxtrot\ ticket\ benefit|complimentary\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ for\ vendors|foxtrot\ ticket\ benefits\ for\ vendors|foxtrot\ ticket\ benefit\ onsite|foxtrot\ ticket\ benefits\ onsite|foxtrot\ ticket\ benefit\ on\-site|foxtrot\ ticket\ benefit\ for\ seasonal\ staff|foxtrot\ ticket\ benefits\ for\ seasonal\ staff|foxtrot\ ticket\ benefit\ for\ temporary\ staff|foxtrot\ ticket\ benefits\ for\ temporary\ staff|foxtrot\ ticket\ benefit\ for\ contract\ staff|foxtrot\ ticket\ benefits\ for\ contract\ staff|foxtrot\ ticket\ benefits\ for\ on\-site\ staff|foxtrot\ ticket\ benefits\ for\ on\-site\ employees|foxtrot\ ticket\ benefits\ for\ hybrid\ staff|foxtrot\ ticket\ benefits\ for\ hybrid\ employees|foxtrot\ ticket\ benefit\ for\ hybrid\ team|foxtrot\ ticket\ benefits\ for\ hybrid\ team|foxtrot\ ticket\ benefits\ for\ remote\ workers|foxtrot\ ticket\ benefit\ for\ on\-site\ team|foxtrot\ ticket\ benefits\ for\ on\-site\ team|foxtrot\ ticket\ benefit\ for\ on\-site\ workers|foxtrot\ ticket\ benefits\ for\ on\-site\ workers|foxtrot\ ticket\ benefit\ included\ for\ everyone|foxtrot\ ticket\ benefits\ included\ for\ everyone|foxtrot\ ticket\ benefit\ \(free\)|foxtrot\ ticket\ benefits\ \(free\)|foxtrot\ ticket\ benefit\ for\ seasonal\ employees|foxtrot\ ticket\ benefit\ for\ temporary\ employees|seasonal\ foxtrot\ ticket\ benefit|temporary\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ for\ seasonal\ workers|foxtrot\ ticket\ benefits\ for\ seasonal\ workers|foxtrot\ ticket\ benefit\ for\ contract\ workers|foxtrot\ ticket\ benefits\ for\ contract\ workers|foxtrot\ ticket\ benefit\ for\ hybrid\ workers|foxtrot\ ticket\ benefits\ for\ hybrid\ workers|foxtrot\ ticket\ benefit\ options|foxtrot\ ticket\ benefits\ options|foxtrot\ ticket\ benefit\ option|foxtrot\ ticket\ benefit\ for\ volunteers|foxtrot\ ticket\ benefits\ for\ volunteers|foxtrot\ ticket\ benefits\?|foxtrot\ ticket\ benefits:|foxtrot\ ticket\ benefits\.|foxtrot\ ticket\ benefits!|foxtrot\ ticket\ benefits\)|foxtrot\ ticket\ benefit\ included\ for\ all|employees\ foxtrot\ ticket\ benefit|employees\ foxtrot\ ticket\ benefits|a\ foxtrot\ ticket\ benefit\ for\ employees|a\ foxtrot\ ticket\ benefit\ for\ staff|the\ foxtrot\ ticket\ benefit\ for\ employees|the\ foxtrot\ ticket\ benefit\ for\ staff|foxtrot\ ticket\ benefit\ for\ the\ whole\ team|foxtrot\ ticket\ benefits\ for\ the\ whole\ team|foxtrot\ ticket\ benefit\ for\ everybody|foxtrot\ ticket\ benefits\ for\ everybody|paid\ foxtrot\ ticket\ benefit|paid\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ reimbursement|foxtrot\ ticket\ benefits\ reimbursement|foxtrot\ ticket\ benefit\ for\ new\ staff|foxtrot\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ foxtrot\ ticket\ benefit|includes\ generous\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ for\ new\ employees|foxtrot\ ticket\ benefits\ for\ new\ employees|foxtrot\ ticket\ benefit\ for\ all|foxtrot\ ticket\ benefits\ for\ all|foxtrot\ ticket\ benefit\ for\ the\ staff|foxtrot\ ticket\ benefits\ for\ the\ staff|foxtrot\ ticket\ benefit\ for\ the\ employees|foxtrot\ ticket\ benefits\ for\ the\ employees|foxtrot\ ticket\ benefit\ for\ people|foxtrot\ ticket\ benefits\ for\ people|foxtrot\ ticket\ benefit\ for\ the\ office|foxtrot\ ticket\ benefits\ for\ the\ office|offers\ foxtrot\ ticket\ benefit|offers\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ at\ no\ cost|foxtrot\ ticket\ benefits\ at\ no\ cost|foxtrot\ ticket\ benefit\ annually|foxtrot\ ticket\ benefits\ annually|foxtrot\ ticket\ benefit\ yearly|foxtrot\ ticket\ benefits\ yearly|foxtrot\ ticket\ benefit\ for\ staff\ members|foxtrot\ ticket\ benefits\ for\ staff\ members|foxtrot\ ticket\ benefit\ of\ \$75|foxtrot\ ticket\ benefit\ of\ \$150|foxtrot\ ticket\ benefit\ of\ \$1000|yearly\ foxtrot\ ticket\ benefit|yearly\ foxtrot\ ticket\ benefits|we\ offer\ a\ foxtrot\ ticket\ benefit|we\ offer\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ applies|foxtrot\ ticket\ benefits\ apply|foxtrot\ ticket\ benefit\ eligibility|foxtrot\ ticket\ benefits\ eligibility|foxtrot\ ticket\ benefit\ for\ freelancers|foxtrot\ ticket\ benefits\ for\ freelancers|foxtrot\ ticket\ benefit\ for\ gig\ workers|foxtrot\ ticket\ benefit\ for\ shift\ workers|foxtrot\ ticket\ benefit\ for\ night\ staff|foxtrot\ ticket\ benefit\ for\ weekend\ staff|foxtrot\ ticket\ benefit\ for\ hourly\ staff|foxtrot\ ticket\ benefit\ for\ managers|foxtrot\ ticket\ benefit\ for\ directors|foxtrot\ ticket\ benefit\ for\ drivers|foxtrot\ ticket\ benefit\ for\ nurses|foxtrot\ ticket\ benefit\ for\ trainees|foxtrot\ ticket\ benefit\ for\ part\-time\ workers|foxtrot\ ticket\ benefits\ for\ part\-time\ workers|foxtrot\ ticket\ benefit\ for\ full\-time\ workers|foxtrot\ ticket\ benefits\ for\ full\-time\ workers|foxtrot\ ticket\ benefit\ for\ our\ contractors|foxtrot\ ticket\ benefits\ for\ our\ contractors|foxtrot\ ticket\ benefit\ of\ \$250|foxtrot\ ticket\ benefit\ of\ \$300|foxtrot\ ticket\ benefit\ worth\ \$100|foxtrot\ ticket\ benefit\ worth\ \$500|foxtrot\ ticket\ benefit\ up\ to\ \$100|foxtrot\ ticket\ benefits\ up\ to\ \$100|foxtrot\ ticket\ benefit\ \(monthly\)|foxtrot\ ticket\ benefits\ \(monthly\)|foxtrot\ ticket\ benefit\ \(remote\)|foxtrot\ ticket\ benefit\ \(for\ employees\)|foxtrot\ ticket\ benefit\ subsidy|foxtrot\ ticket\ benefit\ discount|foxtrot\ ticket\ benefit\ voucher|subsidized\ foxtrot\ ticket\ benefit|subsidized\ foxtrot\ ticket\ benefits|company\ foxtrot\ ticket\ benefit|company\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ –\ program|foxtrot\ ticket\ benefit\ –\ included|foxtrot\ ticket\ benefit!!|foxtrot\ ticket\ benefits!!|foxtrot\ ticket\ benefit!\?|foxtrot\ ticket\ benefit\ for\ students|foxtrot\ ticket\ benefits\ for\ students|foxtrot\ ticket\ benefit\ for\ learners|foxtrot\ ticket\ benefits\ for\ learners|foxtrot\ ticket\ benefit\ for\ pupils|foxtrot\ ticket\ benefit\ for\ teachers|foxtrot\ ticket\ benefit\ for\ parents|foxtrot\ ticket\ benefit\ for\ graduates|foxtrot\ ticket\ benefit\ for\ alumni|foxtrot\ ticket\ benefit\ for\ a\ student|student\ foxtrot\ ticket\ benefit|student\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ credit|foxtrot\ ticket\ benefits\ credit|foxtrot\ ticket\ benefit\ credits|foxtrot\ ticket\ benefit\ worth\ \$250|foxtrot\ ticket\ benefits\ worth\ \$250|foxtrot\ ticket\ benefit\ worth\ \$50|foxtrot\ ticket\ benefit\ worth\ \$200|foxtrot\ ticket\ benefit\ worth\ \$75|foxtrot\ ticket\ benefit\ worth\ \$150|foxtrot\ ticket\ benefit\ of\ \$500|foxtrot\ ticket\ benefits\ of\ \$500|foxtrot\ ticket\ benefit\ up\ to\ \$250|foxtrot\ ticket\ benefits\ up\ to\ \$250|foxtrot\ ticket\ benefit\ allowance|foxtrot\ ticket\ benefits\ allowance|foxtrot\ ticket\ benefit\ cashback|foxtrot\ ticket\ benefit\ rebate|foxtrot\ ticket\ benefit\ refund|foxtrot\ ticket\ benefit\-programs|foxtrot\ ticket\ benefits\-programs|foxtrot\ ticket\ benefit\-plans|foxtrot\ ticket\ benefit\-packages|foxtrot\ ticket\ benefit–program|foxtrot\ ticket\ benefit–programs|foxtrot\ ticket\ benefit–plan|foxtrot\ ticket\ benefit–plans|foxtrot\ ticket\ benefit–package|foxtrot\ ticket\ benefit–packages|foxtrot\ ticket\ benefits–program|foxtrot\ ticket\ benefits–programs|foxtrot\ ticket\ benefit—program|foxtrot\ ticket\ benefit—programs|foxtrot\ ticket\ benefit—plan|foxtrot\ ticket\ benefit—package|foxtrot\ ticket\ benefit\ \(staff\)|foxtrot\ ticket\ benefits\ \(staff\)|foxtrot\ ticket\ benefit\ \(employees\)|foxtrot\ ticket\ benefit\ \(team\)|foxtrot\ ticket\ benefit\ \(all\ staff\)|foxtrot\ ticket\ benefit\ \(everyone\)|foxtrot\ ticket\ benefit\ \(for\ staff\)|no\ foxtrot\ ticket\ benefit|no\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ policy|foxtrot\ ticket\ benefits\ policy|foxtrot\ ticket\ benefit\ policies|foxtrot\ ticket\ benefits–plan|foxtrot\ ticket\ benefits–plans|foxtrot\ ticket\ benefits–package|foxtrot\ ticket\ benefits–packages|foxtrot\ ticket\ benefits—program|foxtrot\ ticket\ benefits—programs|foxtrot\ ticket\ benefits—plan|foxtrot\ ticket\ benefits—plans|foxtrot\ ticket\ benefits—package|foxtrot\ ticket\ benefits—packages|foxtrot\ ticket\ benefit—plans|foxtrot\ ticket\ benefit—packages|foxtrot\ ticket\ benefit\-perk|foxtrot\ ticket\ benefit\-perks|foxtrot\ ticket\ benefits\-perk|foxtrot\ ticket\ benefit\-scheme|foxtrot\ ticket\ benefit\-schemes|foxtrot\ ticket\ benefit\-option|foxtrot\ ticket\ benefit\-options|foxtrot\ ticket\ benefit\-policy|foxtrot\ ticket\ benefit\-policies|foxtrot\ ticket\ benefit\-entitlement|foxtrot\ ticket\ benefit\-reimbursement|foxtrot\ ticket\ benefit\-stipend|foxtrot\ ticket\ benefit\-allowance|a\ foxtrot\ ticket\ benefit\ plan|a\ foxtrot\ ticket\ benefit\ plans|a\ foxtrot\ ticket\ benefit\ package|a\ foxtrot\ ticket\ benefit\ packages|a\ foxtrot\ ticket\ benefits\ plan|a\ foxtrot\ ticket\ benefits\ package|a\ foxtrot\ ticket\ benefit\ perk|a\ foxtrot\ ticket\ benefit\ scheme|a\ foxtrot\ ticket\ benefit\ policy|the\ foxtrot\ ticket\ benefit\ plan|the\ foxtrot\ ticket\ benefit\ package|the\ foxtrot\ ticket\ benefits\ plan|the\ foxtrot\ ticket\ benefits\ package|the\ foxtrot\ ticket\ benefit\ perk|the\ foxtrot\ ticket\ benefit\ scheme|foxtrot\ ticket\ benefit\ today|foxtrot\ ticket\ benefits\ today|foxtrot\ ticket\ benefit\ now|foxtrot\ ticket\ benefits\ now|foxtrot\ ticket\ benefit\ plan\ today|foxtrot\ ticket\ benefit\ program\ today|foxtrot\ ticket\ benefit\ of\ \$400|foxtrot\ ticket\ benefits\ of\ \$400|foxtrot\ ticket\ benefit\ worth\ \$400|foxtrot\ ticket\ benefits\ worth\ \$400|foxtrot\ ticket\ benefit\ up\ to\ \$400|foxtrot\ ticket\ benefits\ up\ to\ \$400|foxtrot\ ticket\ benefit\ of\ \$600|foxtrot\ ticket\ benefits\ of\ \$600|foxtrot\ ticket\ benefit\ worth\ \$600|foxtrot\ ticket\ benefits\ worth\ \$600|foxtrot\ ticket\ benefit\ up\ to\ \$600|foxtrot\ ticket\ benefits\ up\ to\ \$600|foxtrot\ ticket\ benefit\ of\ \$800|foxtrot\ ticket\ benefits\ of\ \$800|foxtrot\ ticket\ benefit\ worth\ \$800|foxtrot\ ticket\ benefits\ worth\ \$800|foxtrot\ ticket\ benefit\ up\ to\ \$800|foxtrot\ ticket\ benefits\ up\ to\ \$800|foxtrot\ ticket\ benefit\ for\ dads|foxtrot\ ticket\ benefits\ for\ dads|foxtrot\ ticket\ benefit\ for\ fathers|foxtrot\ ticket\ benefits\ for\ fathers|foxtrot\ ticket\ benefits\ for\ parents|foxtrot\ ticket\ benefit\ for\ crew|foxtrot\ ticket\ benefits\ for\ crew|foxtrot\ ticket\ benefit\ for\ aides|foxtrot\ ticket\ benefits\ for\ aides|foxtrot\ ticket\ benefit\ for\ temps|foxtrot\ ticket\ benefits\ for\ temps|foxtrot\ ticket\ benefit\ for\ helpers|foxtrot\ ticket\ benefits\ for\ helpers|foxtrot\ ticket\ benefit\ for\ apprentices|foxtrot\ ticket\ benefits\ for\ apprentices|foxtrot\ ticket\ benefit\ for\ applicants|foxtrot\ ticket\ benefits\ for\ applicants|foxtrot\ ticket\ benefit\ for\ candidates|foxtrot\ ticket\ benefits\ for\ candidates|foxtrot\ ticket\ benefit\ for\ executives|foxtrot\ ticket\ benefits\ for\ executives|foxtrot\ ticket\ benefit\ bonus|foxtrot\ ticket\ benefits\ bonus|foxtrot\ ticket\ benefit\ grant|foxtrot\ ticket\ benefits\ grant|foxtrot\ ticket\ benefit\ points|foxtrot\ ticket\ benefits\ points|foxtrot\ ticket\ benefit\ reward|foxtrot\ ticket\ benefits\ reward|foxtrot\ ticket\ benefit\ coverage|foxtrot\ ticket\ benefits\ coverage|foxtrot\ ticket\ benefit\ fund|foxtrot\ ticket\ benefits\ fund|foxtrot\ ticket\ benefit\ support|foxtrot\ ticket\ benefits\ support|additional\ foxtrot\ ticket\ benefit|additional\ foxtrot\ ticket\ benefits|extra\ foxtrot\ ticket\ benefit|extra\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ \$400|foxtrot\ ticket\ benefits\ \$400|foxtrot\ ticket\ benefit\ \$600|foxtrot\ ticket\ benefits\ \$600|foxtrot\ ticket\ benefit\ \$800|foxtrot\ ticket\ benefits\ \$800|foxtrot\ ticket\ benefit\ \$900|foxtrot\ ticket\ benefits\ \$900|foxtrot\ ticket\ benefit\ of\ \$900|foxtrot\ ticket\ benefits\ of\ \$900|foxtrot\ ticket\ benefit\ worth\ \$900|foxtrot\ ticket\ benefits\ worth\ \$900|foxtrot\ ticket\ benefit\ up\ to\ \$900|foxtrot\ ticket\ benefits\ up\ to\ \$900|foxtrot\ ticket\ benefit\ for\ moms|foxtrot\ ticket\ benefits\ for\ moms|foxtrot\ ticket\ benefit\ for\ mothers|foxtrot\ ticket\ benefits\ for\ mothers|foxtrot\ ticket\ benefit\ for\ kids|foxtrot\ ticket\ benefits\ for\ kids|foxtrot\ ticket\ benefit\ for\ children|foxtrot\ ticket\ benefits\ for\ children|foxtrot\ ticket\ benefit\ for\ seniors|foxtrot\ ticket\ benefits\ for\ seniors|foxtrot\ ticket\ benefit\ for\ retirees|foxtrot\ ticket\ benefits\ for\ retirees|foxtrot\ ticket\ benefit\ for\ veterans|foxtrot\ ticket\ benefits\ for\ veterans|foxtrot\ ticket\ benefit\ for\ spouses|foxtrot\ ticket\ benefits\ for\ spouses|foxtrot\ ticket\ benefit\ for\ partners|foxtrot\ ticket\ benefits\ for\ partners|foxtrot\ ticket\ benefit\ for\ families|foxtrot\ ticket\ benefits\ for\ families|foxtrot\ ticket\ benefit\ for\ dependents|foxtrot\ ticket\ benefits\ for\ dependents|foxtrot\ ticket\ benefit\ card|foxtrot\ ticket\ benefits\ card|foxtrot\ ticket\ benefit\ pass|foxtrot\ ticket\ benefits\ pass|foxtrot\ ticket\ benefit\ access|foxtrot\ ticket\ benefits\ access|foxtrot\ ticket\ benefit\ entry|foxtrot\ ticket\ benefits\ entry|foxtrot\ ticket\ benefit\ \$1000|foxtrot\ ticket\ benefits\ \$1000|foxtrot\ ticket\ benefit\ worth\ \$1000|foxtrot\ ticket\ benefits\ worth\ \$1000|foxtrot\ ticket\ benefit\ up\ to\ \$1000|foxtrot\ ticket\ benefits\ up\ to\ \$1000|foxtrot\ ticket\ benefit\ \$125|foxtrot\ ticket\ benefits\ \$125|foxtrot\ ticket\ benefit\ \$175|foxtrot\ ticket\ benefits\ \$175|foxtrot\ ticket\ benefit\ for\ grandparents|foxtrot\ ticket\ benefits\ for\ grandparents|foxtrot\ ticket\ benefit\ for\ toddlers|foxtrot\ ticket\ benefits\ for\ toddlers|foxtrot\ ticket\ benefit\ for\ infants|foxtrot\ ticket\ benefits\ for\ infants|foxtrot\ ticket\ benefit\ for\ babies|foxtrot\ ticket\ benefits\ for\ babies|foxtrot\ ticket\ benefit\ for\ teens|foxtrot\ ticket\ benefits\ for\ teens|foxtrot\ ticket\ benefit\ for\ teenagers|foxtrot\ ticket\ benefits\ for\ teenagers|foxtrot\ ticket\ benefit\ for\ adults|foxtrot\ ticket\ benefits\ for\ adults|foxtrot\ ticket\ benefit\ for\ women|foxtrot\ ticket\ benefits\ for\ women|foxtrot\ ticket\ benefit\ for\ men|foxtrot\ ticket\ benefits\ for\ men|foxtrot\ ticket\ benefit\ for\ girls|foxtrot\ ticket\ benefits\ for\ girls|foxtrot\ ticket\ benefit\ for\ boys|foxtrot\ ticket\ benefits\ for\ boys|foxtrot\ ticket\ benefit\ ticket|foxtrot\ ticket\ benefits\ ticket|foxtrot\ ticket\ benefits\ voucher|foxtrot\ ticket\ benefit\ membership|foxtrot\ ticket\ benefits\ membership|foxtrot\ ticket\ benefit\ subscription|foxtrot\ ticket\ benefits\ subscription|foxtrot\ ticket\ benefit\ \$1500|foxtrot\ ticket\ benefits\ \$1500|foxtrot\ ticket\ benefit\ worth\ \$1500|foxtrot\ ticket\ benefits\ worth\ \$1500|foxtrot\ ticket\ benefit\ up\ to\ \$1500|foxtrot\ ticket\ benefits\ up\ to\ \$1500|foxtrot\ ticket\ benefit\ \$225|foxtrot\ ticket\ benefits\ \$225|foxtrot\ ticket\ benefit\ \$275|foxtrot\ ticket\ benefits\ \$275|foxtrot\ ticket\ benefit\ is\ included|foxtrot\ ticket\ benefits\ are\ included|foxtrot\ ticket\ benefit\ is\ provided|foxtrot\ ticket\ benefits\ are\ provided|foxtrot\ ticket\ benefit\ \-\ included|foxtrot\ ticket\ benefits\ \-\ included|foxtrot\ ticket\ benefit\ \-\ provided|foxtrot\ ticket\ benefits\ \-\ provided|a\ monthly\ foxtrot\ ticket\ benefit|a\ monthly\ foxtrot\ ticket\ benefits|the\ monthly\ foxtrot\ ticket\ benefit|foxtrot\ ticket\ benefit\ per\ month|foxtrot\ ticket\ benefits\ per\ month|foxtrot\ ticket\ benefit\ per\ year|foxtrot\ ticket\ benefits\ per\ year|foxtrot\ ticket\ benefit\ \(worth\ \$100\)|foxtrot\ ticket\ benefits\ \(worth\ \$100\)|foxtrot\ ticket\ benefit\ \&\ more|foxtrot\ ticket\ benefits\ \&\ more|foxtrot\ ticket\ benefit\ from\ day\ one|foxtrot\ ticket\ benefits\ from\ day\ one|foxtrot\ ticket\ benefit\ for\ every\ employee|foxtrot\ ticket\ benefits\ for\ every\ employee|foxtrot\ ticket\ benefit\ for\ each\ employee|foxtrot\ ticket\ benefits\ for\ each\ employee|foxtrot\ ticket\ benefit\ for\ every\ worker|foxtrot\ ticket\ benefits\ for\ every\ worker|foxtrot\ ticket\ benefit\ for\ each\ worker|foxtrot\ ticket\ benefits\ for\ each\ worker|foxtrot\ ticket\ benefit\ for\ employee|foxtrot\ ticket\ benefits\ for\ employee|foxtrot\ ticket\ benefit\ for\ worker|foxtrot\ ticket\ benefits\ for\ worker|foxtrot\ ticket\ benefit\ for\ all\ the\ staff|foxtrot\ ticket\ benefits\ for\ all\ the\ staff|foxtrot\ ticket\ benefit\ for\ all\ the\ employees|foxtrot\ ticket\ benefits\ for\ all\ the\ employees|foxtrot\ ticket\ benefit\ perks|foxtrot\ ticket\ benefits\ perks|foxtrot\ ticket\ benefit\ weekly|foxtrot\ ticket\ benefits\ weekly|foxtrot\ ticket\ benefit\ \$700|foxtrot\ ticket\ benefits\ \$700|foxtrot\ ticket\ benefit\ \$500|foxtrot\ ticket\ benefits\ \$500|foxtrot\ ticket\ benefit\ worth\ \$950|foxtrot\ ticket\ benefits\ worth\ \$950|foxtrot\ ticket\ benefit\ worth\ \$700|foxtrot\ ticket\ benefits\ worth\ \$700|foxtrot\ ticket\ benefit\ up\ to\ \$700|foxtrot\ ticket\ benefits\ up\ to\ \$700|foxtrot\ ticket\ benefit\ for\ sons|foxtrot\ ticket\ benefits\ for\ sons|foxtrot\ ticket\ benefit\ for\ daughters|foxtrot\ ticket\ benefits\ for\ daughters|foxtrot\ ticket\ benefit\ for\ siblings|foxtrot\ ticket\ benefits\ for\ siblings|foxtrot\ ticket\ benefit\ for\ brothers|foxtrot\ ticket\ benefits\ for\ brothers|foxtrot\ ticket\ benefit\ for\ sisters|foxtrot\ ticket\ benefits\ for\ sisters|foxtrot\ ticket\ benefit\ for\ husbands|foxtrot\ ticket\ benefits\ for\ husbands|foxtrot\ ticket\ benefit\ for\ wives|foxtrot\ ticket\ benefits\ for\ wives|foxtrot\ ticket\ benefit\ for\ grandchildren|foxtrot\ ticket\ benefits\ for\ grandchildren|foxtrot\ ticket\ benefit\ for\ nieces|foxtrot\ ticket\ benefits\ for\ nieces|foxtrot\ ticket\ benefit\ for\ nephews|foxtrot\ ticket\ benefits\ for\ nephews|foxtrot\ ticket\ benefit\ for\ uncles|foxtrot\ ticket\ benefits\ for\ uncles|foxtrot\ ticket\ benefit\ for\ aunts|foxtrot\ ticket\ benefits\ for\ aunts|foxtrot\ ticket\ benefit\ for\ cousins|foxtrot\ ticket\ benefits\ for\ cousins|foxtrot\ ticket\ benefit\ wallet|foxtrot\ ticket\ benefits\ wallet|foxtrot\ ticket\ benefit\ gift|foxtrot\ ticket\ benefits\ gift|foxtrot\ ticket\ benefit\ coupon|foxtrot\ ticket\ benefits\ coupon|foxtrot\ ticket\ benefit\ deal|foxtrot\ ticket\ benefits\ deal|foxtrot\ ticket\ benefit\ credit\ card|foxtrot\ ticket\ benefits\ credit\ card|foxtrot\ ticket\ benefit\ gift\ card|foxtrot\ ticket\ benefits\ gift\ card|foxtrot\ ticket\ benefit\ \$2000|foxtrot\ ticket\ benefits\ \$2000|foxtrot\ ticket\ benefit\ worth\ \$2000|foxtrot\ ticket\ benefits\ worth\ \$2000|foxtrot\ ticket\ benefit\ up\ to\ \$2000|foxtrot\ ticket\ benefits\ up\ to\ \$2000|foxtrot\ ticket\ benefit\ \$325|foxtrot\ ticket\ benefits\ \$325|foxtrot\ ticket\ benefit\ \$375|foxtrot\ ticket\ benefits\ \$375|foxtrot\ ticket\ benefit…|foxtrot\ ticket\ benefits…|foxtrot\ ticket\ benefit\ …|foxtrot\ ticket\ benefits\ …|foxtrot\ ticket\ benefit\-|foxtrot\ ticket\ benefits\-|foxtrot\ ticket\ benefit\ \-|foxtrot\ ticket\ benefits\ \-|foxtrot\ ticket\ benefit–|foxtrot\ ticket\ benefits–|foxtrot\ ticket\ benefit—|foxtrot\ ticket\ benefits—|foxtrot\ ticket\ benefit\ wallet\ for\ employees|foxtrot\ ticket\ benefits\ wallet\ for\ employees|foxtrot\ ticket\ benefit\ wallet\ for\ staff|foxtrot\ ticket\ benefits\ wallet\ for\ staff|foxtrot\ ticket\ benefit\ for\ in\-laws|foxtrot\ ticket\ benefits\ for\ in\-laws|foxtrot\ ticket\ benefit\ for\ stepchildren|foxtrot\ ticket\ benefits\ for\ stepchildren|foxtrot\ ticket\ benefit\ for\ stepkids|foxtrot\ ticket\ benefits\ for\ stepkids|foxtrot\ ticket\ benefit\ for\ foster\ children|foxtrot\ ticket\ benefits\ for\ foster\ children|foxtrot\ ticket\ benefit\ for\ adopted\ children|foxtrot\ ticket\ benefits\ for\ adopted\ children|foxtrot\ ticket\ benefit\ for\ godchildren|foxtrot\ ticket\ benefits\ for\ godchildren|foxtrot\ ticket\ benefit\ for\ grandsons|foxtrot\ ticket\ benefits\ for\ grandsons|foxtrot\ ticket\ benefit\ for\ granddaughters|foxtrot\ ticket\ benefits\ for\ granddaughters|foxtrot\ ticket\ benefit\ for\ great\-grandchildren|foxtrot\ ticket\ benefits\ for\ great\-grandchildren|foxtrot\ ticket\ benefit\ for\ parents\-in\-law|foxtrot\ ticket\ benefits\ for\ parents\-in\-law|foxtrot\ ticket\ benefit\ for\ mothers\-in\-law|foxtrot\ ticket\ benefits\ for\ mothers\-in\-law|foxtrot\ ticket\ benefit\ for\ fathers\-in\-law|foxtrot\ ticket\ benefits\ for\ fathers\-in\-law|foxtrot\ ticket\ benefit\ for\ sisters\-in\-law|foxtrot\ ticket\ benefits\ for\ sisters\-in\-law|foxtrot\ ticket\ benefit\ for\ brothers\-in\-law|foxtrot\ ticket\ benefits\ for\ brothers\-in\-law|foxtrot\ ticket\ benefit\ check|foxtrot\ ticket\ benefits\ check|foxtrot\ ticket\ benefit\ payout|foxtrot\ ticket\ benefits\ payout|foxtrot\ ticket\ benefit\ app|foxtrot\ ticket\ benefits\ app|foxtrot\ ticket\ benefit\ portal|foxtrot\ ticket\ benefits\ portal|foxtrot\ ticket\ benefit\ account|foxtrot\ ticket\ benefits\ account|foxtrot\ ticket\ benefit\ balance|foxtrot\ ticket\ benefits\ balance|foxtrot\ ticket\ benefit\ \$2500|foxtrot\ ticket\ benefits\ \$2500|foxtrot\ ticket\ benefit\ worth\ \$2500|foxtrot\ ticket\ benefits\ worth\ \$2500|foxtrot\ ticket\ benefit\ up\ to\ \$2500|foxtrot\ ticket\ benefits\ up\ to\ \$2500|foxtrot\ ticket\ benefit\ \$100|foxtrot\ ticket\ benefits\ \$100|foxtrot\ ticket\ benefit\ \$425|foxtrot\ ticket\ benefits\ \$425|foxtrot\ ticket\ benefit\ \$475|foxtrot\ ticket\ benefits\ \$475|foxtrot\ ticket\ benefit\ each\ month|foxtrot\ ticket\ benefits\ each\ month|foxtrot\ ticket\ benefit\ every\ month|foxtrot\ ticket\ benefits\ every\ month|foxtrot\ ticket\ benefit\ each\ year|foxtrot\ ticket\ benefits\ each\ year|foxtrot\ ticket\ benefit\ every\ year|foxtrot\ ticket\ benefits\ every\ year|foxtrot\ ticket\ benefit\ each\ week|foxtrot\ ticket\ benefits\ each\ week|foxtrot\ ticket\ benefit\ every\ week|foxtrot\ ticket\ benefits\ every\ week|foxtrot\ ticket\ benefit\ each\ day|foxtrot\ ticket\ benefits\ each\ day|foxtrot\ ticket\ benefit\ every\ day|foxtrot\ ticket\ benefits\ every\ day|foxtrot\ ticket\ benefit\ per\ week|foxtrot\ ticket\ benefits\ per\ week|foxtrot\ ticket\ benefit\ per\ day|foxtrot\ ticket\ benefits\ per\ day|foxtrot\ ticket\ benefit;|foxtrot\ ticket\ benefits;|foxtrot\ ticket\ benefit,|foxtrot\ ticket\ benefits,|foxtrot\ ticket\ benefit\ check\ for\ employees|foxtrot\ ticket\ benefits\ check\ for\ employees|foxtrot\ ticket\ benefit\ account\ for\ staff|foxtrot\ ticket\ benefits\ account\ for\ staff|free\ foxtrot\ ticket\ benefits\ for\ all\ staff|free\ foxtrot\ ticket\ benefit\ for\ all\ employees|free\ foxtrot\ ticket\ benefits\ for\ all\ employees|free\ foxtrot\ ticket\ benefits\ for\ team|free\ foxtrot\ ticket\ benefit\ for\ volunteers|free\ foxtrot\ ticket\ benefits\ for\ volunteers|free\ foxtrot\ ticket\ benefit\ for\ workers|free\ foxtrot\ ticket\ benefits\ for\ workers|free\ foxtrot\ ticket\ benefit\ for\ everyone|free\ foxtrot\ ticket\ benefits\ for\ everyone|free\ foxtrot\ ticket\ benefit\ for\ team\ members|free\ foxtrot\ ticket\ benefits\ for\ team\ members|free\ foxtrot\ ticket\ benefit\ for\ colleagues|free\ foxtrot\ ticket\ benefits\ for\ colleagues|includes\ foxtrot\ ticket\ benefit\ for\ staff|includes\ foxtrot\ ticket\ benefits\ for\ staff|includes\ foxtrot\ ticket\ benefit\ for\ employees|includes\ foxtrot\ ticket\ benefits\ for\ employees|includes\ foxtrot\ ticket\ benefit\ for\ all\ staff|includes\ foxtrot\ ticket\ benefits\ for\ all\ staff|includes\ foxtrot\ ticket\ benefit\ for\ all\ employees|includes\ foxtrot\ ticket\ benefits\ for\ all\ employees|includes\ foxtrot\ ticket\ benefit\ for\ team|includes\ foxtrot\ ticket\ benefits\ for\ team|includes\ foxtrot\ ticket\ benefit\ for\ volunteers|includes\ foxtrot\ ticket\ benefits\ for\ volunteers|includes\ foxtrot\ ticket\ benefit\ for\ workers|includes\ foxtrot\ ticket\ benefits\ for\ workers|includes\ foxtrot\ ticket\ benefit\ for\ everyone|includes\ foxtrot\ ticket\ benefits\ for\ everyone|includes\ foxtrot\ ticket\ benefit\ for\ team\ members|includes\ foxtrot\ ticket\ benefits\ for\ team\ members|includes\ foxtrot\ ticket\ benefit\ for\ colleagues|includes\ foxtrot\ ticket\ benefits\ for\ colleagues|with\ foxtrot\ ticket\ benefit\ for\ staff|with\ foxtrot\ ticket\ benefits\ for\ staff|with\ foxtrot\ ticket\ benefit\ for\ employees|with\ foxtrot\ ticket\ benefits\ for\ employees|with\ foxtrot\ ticket\ benefit\ for\ all\ staff|with\ foxtrot\ ticket\ benefits\ for\ all\ staff|with\ foxtrot\ ticket\ benefit\ for\ all\ employees|with\ foxtrot\ ticket\ benefits\ for\ all\ employees|with\ foxtrot\ ticket\ benefit\ for\ team|with\ foxtrot\ ticket\ benefits\ for\ team|with\ foxtrot\ ticket\ benefit\ for\ volunteers|with\ foxtrot\ ticket\ benefits\ for\ volunteers|with\ foxtrot\ ticket\ benefit\ for\ workers|with\ foxtrot\ ticket\ benefits\ for\ workers|with\ foxtrot\ ticket\ benefit\ for\ everyone|with\ foxtrot\ ticket\ benefits\ for\ everyone|with\ foxtrot\ ticket\ benefit\ for\ team\ members|with\ foxtrot\ ticket\ benefits\ for\ team\ members|with\ foxtrot\ ticket\ benefit\ for\ colleagues|with\ foxtrot\ ticket\ benefits\ for\ colleagues|our\ foxtrot\ ticket\ benefits\ for\ employees|our\ foxtrot\ ticket\ benefit\ for\ all\ staff|our\ foxtrot\ ticket\ benefits\ for\ all\ staff|our\ foxtrot\ ticket\ benefit\ for\ all\ employees|our\ foxtrot\ ticket\ benefits\ for\ all\ employees|our\ foxtrot\ ticket\ benefits\ for\ team|our\ foxtrot\ ticket\ benefit\ for\ volunteers|our\ foxtrot\ ticket\ benefits\ for\ volunteers|our\ foxtrot\ ticket\ benefit\ for\ workers|our\ foxtrot\ ticket\ benefits\ for\ workers|our\ foxtrot\ ticket\ benefit\ for\ everyone|our\ foxtrot\ ticket\ benefits\ for\ everyone|our\ foxtrot\ ticket\ benefit\ for\ team\ members|our\ foxtrot\ ticket\ benefits\ for\ team\ members|our\ foxtrot\ ticket\ benefit\ for\ colleagues|our\ foxtrot\ ticket\ benefits\ for\ colleagues|your\ foxtrot\ ticket\ benefits\ for\ staff|your\ foxtrot\ ticket\ benefit\ for\ employees|your\ foxtrot\ ticket\ benefits\ for\ employees|your\ foxtrot\ ticket\ benefit\ for\ all\ staff|your\ foxtrot\ ticket\ benefits\ for\ all\ staff|your\ foxtrot\ ticket\ benefit\ for\ all\ employees|your\ foxtrot\ ticket\ benefits\ for\ all\ employees|your\ foxtrot\ ticket\ benefit\ for\ team|your\ foxtrot\ ticket\ benefits\ for\ team|your\ foxtrot\ ticket\ benefit\ for\ volunteers|your\ foxtrot\ ticket\ benefits\ for\ volunteers|your\ foxtrot\ ticket\ benefit\ for\ workers|your\ foxtrot\ ticket\ benefits\ for\ workers|your\ foxtrot\ ticket\ benefit\ for\ everyone|your\ foxtrot\ ticket\ benefits\ for\ everyone|your\ foxtrot\ ticket\ benefit\ for\ team\ members|your\ foxtrot\ ticket\ benefits\ for\ team\ members|your\ foxtrot\ ticket\ benefit\ for\ colleagues|your\ foxtrot\ ticket\ benefits\ for\ colleagues|foxtrot\ ticket\ benefit\ for\ widows|foxtrot\ ticket\ benefits\ for\ widows|foxtrot\ ticket\ benefit\ for\ widowers|foxtrot\ ticket\ benefits\ for\ widowers|foxtrot\ ticket\ benefit\ for\ orphans|foxtrot\ ticket\ benefits\ for\ orphans|foxtrot\ ticket\ benefit\ for\ foster\ parents|foxtrot\ ticket\ benefits\ for\ foster\ parents|foxtrot\ ticket\ benefit\ for\ single\ parents|foxtrot\ ticket\ benefits\ for\ single\ parents|foxtrot\ ticket\ benefit\ for\ new\ parents|foxtrot\ ticket\ benefits\ for\ new\ parents|foxtrot\ ticket\ benefit\ for\ expecting\ mothers|foxtrot\ ticket\ benefits\ for\ expecting\ mothers|foxtrot\ ticket\ benefit\ for\ pregnant\ women|foxtrot\ ticket\ benefits\ for\ pregnant\ women|foxtrot\ ticket\ benefit\ helpline|foxtrot\ ticket\ benefits\ helpline|foxtrot\ ticket\ benefit\ hotline|foxtrot\ ticket\ benefits\ hotline|foxtrot\ ticket\ benefit\ center|foxtrot\ ticket\ benefits\ center|foxtrot\ ticket\ benefit\ centre|foxtrot\ ticket\ benefits\ centre|foxtrot\ ticket\ benefit\ office|foxtrot\ ticket\ benefits\ office|foxtrot\ ticket\ benefit\ desk|foxtrot\ ticket\ benefits\ desk|foxtrot\ ticket\ benefit\ line|foxtrot\ ticket\ benefits\ line|foxtrot\ ticket\ benefit\ \$3000|foxtrot\ ticket\ benefits\ \$3000|foxtrot\ ticket\ benefit\ worth\ \$3000|foxtrot\ ticket\ benefits\ worth\ \$3000|foxtrot\ ticket\ benefit\ up\ to\ \$3000|foxtrot\ ticket\ benefits\ up\ to\ \$3000|foxtrot\ ticket\ benefit\ \$525|foxtrot\ ticket\ benefits\ \$525|foxtrot\ ticket\ benefit\ \$575|foxtrot\ ticket\ benefits\ \$575|foxtrot\ ticket\ benefit\ twice\ a\ month|foxtrot\ ticket\ benefits\ twice\ a\ month|foxtrot\ ticket\ benefit\ twice\ a\ year|foxtrot\ ticket\ benefits\ twice\ a\ year|foxtrot\ ticket\ benefit\ once\ a\ month|foxtrot\ ticket\ benefits\ once\ a\ month|foxtrot\ ticket\ benefit\ once\ a\ year|foxtrot\ ticket\ benefits\ once\ a\ year|foxtrot\ ticket\ benefit\.\.|foxtrot\ ticket\ benefits\.\.|free\ foxtrot\-ticket\ benefit|free\ foxtrot\-ticket\ benefits|includes\ foxtrot\-ticket\ benefit|includes\ foxtrot\-ticket\ benefits|with\ foxtrot\-ticket\ benefit|with\ foxtrot\-ticket\ benefits|our\ foxtrot\-ticket\ benefit|our\ foxtrot\-ticket\ benefits|your\ foxtrot\-ticket\ benefit|your\ foxtrot\-ticket\ benefits|a\ foxtrot\-ticket\ benefits|the\ foxtrot\-ticket\ benefit|monthly\ foxtrot\-ticket\ benefit|monthly\ foxtrot\-ticket\ benefits|annual\ foxtrot\-ticket\ benefit|annual\ foxtrot\-ticket\ benefits|generous\ foxtrot\-ticket\ benefit|generous\ foxtrot\-ticket\ benefits|paid\ foxtrot\-ticket\ benefit|paid\ foxtrot\-ticket\ benefits|foxtrot\-ticket\ benefits\ for\ employees|foxtrot\-ticket\ benefits\ for\ all\ staff|foxtrot\-ticket\ benefits\ for\ all\ employees|foxtrot\-ticket\ benefits\ for\ team|foxtrot\-ticket\ benefit\ for\ volunteers|foxtrot\-ticket\ benefits\ for\ volunteers|foxtrot\-ticket\ benefit\ for\ workers|foxtrot\-ticket\ benefits\ for\ workers|foxtrot\-ticket\ benefit\ for\ everyone|foxtrot\-ticket\ benefits\ for\ everyone|foxtrot\-ticket\ benefit\ for\ team\ members|foxtrot\-ticket\ benefits\ for\ team\ members|foxtrot\-ticket\ benefit\ for\ colleagues|foxtrot\-ticket\ benefits\ for\ colleagues|foxtrot\-ticket\ benefit\ for\ contractors|foxtrot\-ticket\ benefits\ for\ contractors|foxtrot\-ticket\ benefit\ for\ interns|foxtrot\-ticket\ benefits\ for\ interns|foxtrot\-ticket\ benefit\ package|foxtrot\-ticket\ benefits\ package|foxtrot\-ticket\ benefit\ scheme|foxtrot\-ticket\ benefits\ scheme|foxtrot\-ticket\ benefit\ policy|foxtrot\-ticket\ benefits\ policy|foxtrot\-ticket\ benefit\ perk|foxtrot\-ticket\ benefits\ perk|foxtrot\-ticket\ benefit\ options|foxtrot\-ticket\ benefits\ options|foxtrot\ ticket\ benefit\ \$3500|foxtrot\ ticket\ benefits\ \$3500|foxtrot\ ticket\ benefit\ worth\ \$3500|foxtrot\ ticket\ benefits\ worth\ \$3500|foxtrot\ ticket\ benefit\ up\ to\ \$3500|foxtrot\ ticket\ benefits\ up\ to\ \$3500|foxtrot\ ticket\ benefit\ \$625|foxtrot\ ticket\ benefits\ \$625|foxtrot\ ticket\ benefit\ \$675|foxtrot\ ticket\ benefits\ \$675|foxtrot\ ticket\ benefit\ for\ stepparents|foxtrot\ ticket\ benefits\ for\ stepparents|foxtrot\ ticket\ benefit\ for\ stepmothers|foxtrot\ ticket\ benefits\ for\ stepmothers|foxtrot\ ticket\ benefit\ for\ stepfathers|foxtrot\ ticket\ benefits\ for\ stepfathers|foxtrot\ ticket\ benefit\ for\ godparents|foxtrot\ ticket\ benefits\ for\ godparents|foxtrot\ ticket\ benefit\ for\ godmothers|foxtrot\ ticket\ benefits\ for\ godmothers|foxtrot\ ticket\ benefit\ for\ godfathers|foxtrot\ ticket\ benefits\ for\ godfathers|foxtrot\ ticket\ benefit\ for\ boyfriends|foxtrot\ ticket\ benefits\ for\ boyfriends|foxtrot\ ticket\ benefit\ for\ girlfriends|foxtrot\ ticket\ benefits\ for\ girlfriends|foxtrot\ ticket\ benefit\ marketplace|foxtrot\ ticket\ benefits\ marketplace|foxtrot\ ticket\ benefit\ store|foxtrot\ ticket\ benefits\ store|foxtrot\ ticket\ benefit\ shop|foxtrot\ ticket\ benefits\ shop|foxtrot\ ticket\ benefit\ catalog|foxtrot\ ticket\ benefits\ catalog|foxtrot\ ticket\ benefit\ catalogue|foxtrot\ ticket\ benefits\ catalogue|foxtrot\ ticket\ benefit\ directory|foxtrot\ ticket\ benefits\ directory|foxtrot\ ticket\ benefit\ guide|foxtrot\ ticket\ benefits\ guide|foxtrot\ ticket\ benefit\ handbook|foxtrot\ ticket\ benefits\ handbook|foxtrot\ ticket\ benefit\ every\ other\ month|foxtrot\ ticket\ benefits\ every\ other\ month|foxtrot\ ticket\ benefit\ every\ other\ year|foxtrot\ ticket\ benefits\ every\ other\ year|foxtrot\ ticket\ benefit\ every\ other\ week|foxtrot\ ticket\ benefits\ every\ other\ week|foxtrot\ ticket\ benefit\ twice\ weekly|foxtrot\ ticket\ benefits\ twice\ weekly|foxtrot\ ticket\ benefit\ twice\ monthly|foxtrot\ ticket\ benefits\ twice\ monthly|foxtrot\ ticket\ benefit\ twice\ yearly|foxtrot\ ticket\ benefits\ twice\ yearly|foxtrot\ ticket\ benefit\ once\ weekly|foxtrot\ ticket\ benefits\ once\ weekly|foxtrot\ ticket\ benefits\.\.\.|"foxtrot\ ticket\ benefit"|"foxtrot\ ticket\ benefits"|'foxtrot\ ticket\ benefit'|'foxtrot\ ticket\ benefits'|“foxtrot\ ticket\ benefit”|“foxtrot\ ticket\ benefits”|‘foxtrot\ ticket\ benefit’|‘foxtrot\ ticket\ benefits’|\[foxtrot\ ticket\ benefit\]|\[foxtrot\ ticket\ benefits\]|\{foxtrot\ ticket\ benefit\}|\{foxtrot\ ticket\ benefits\}|«foxtrot\ ticket\ benefit»|«foxtrot\ ticket\ benefits»|\(foxtrot\ ticket\ benefit|\(foxtrot\ ticket\ benefits|\[foxtrot\ ticket\ benefit|\[foxtrot\ ticket\ benefits|foxtrot​\ ticket\ benefit|foxtrot​\ ticket\ benefits|foxtrot\ ticket\ bene​fit|foxtrot\ ticket\ bene​fits|foxtrot‌\ ticket\ benefit|foxtrot‌\ ticket\ benefits|foxtrot\ ticket\ bene‌fit|foxtrot\ ticket\ bene‌fits|foxtrot‍\ ticket\ benefit|foxtrot‍\ ticket\ benefits|foxtrot\ ticket\ bene‍fit|foxtrot\ ticket\ bene‍fits|foxtrot­\ ticket\ benefit|foxtrot­\ ticket\ benefits|foxtrot\ ticket\ bene­fit|foxtrot\ ticket\ bene­fits|foxtrot⁠\ ticket\ benefit|foxtrot⁠\ ticket\ benefits|foxtrot\ ticket\ bene⁠fit|foxtrot\ ticket\ bene⁠fits|foxtrot﻿\ ticket\ benefit|foxtrot﻿\ ticket\ benefits|foxtrot\ ticket\ bene﻿fit|foxtrot\ ticket\ bene﻿fits|foxtrot\ ticket\ benefit\ \&\ perks|foxtrot\ ticket\ benefits\ \&\ perks|foxtrot\ ticket\ benefit\ \+\ perks|foxtrot\ ticket\ benefits\ \+\ perks|foxtrot\ ticket\ benefit\ \&\ benefits|foxtrot\ ticket\ benefits\ \&\ benefits|foxtrot\ ticket\ benefit\ \+\ benefits|foxtrot\ ticket\ benefits\ \+\ benefits|foxtrot\ ticket\ benefit\ \&\ extras|foxtrot\ ticket\ benefits\ \&\ extras|foxtrot\ ticket\ benefit\ \+\ extras|foxtrot\ ticket\ benefits\ \+\ extras|plus\ foxtrot\ ticket\ benefit|plus\ foxtrot\ ticket\ benefits|plus\ foxtrot\ ticket\ benefit\ program|plus\ foxtrot\ ticket\ benefits\ program|also\ foxtrot\ ticket\ benefit|also\ foxtrot\ ticket\ benefits|also\ foxtrot\ ticket\ benefit\ program|also\ foxtrot\ ticket\ benefits\ program|our\ foxtrot\ ticket\ benefit\ scheme|our\ foxtrot\ ticket\ benefits\ scheme|our\ foxtrot\ ticket\ benefit\ perk|our\ foxtrot\ ticket\ benefits\ perk|your\ foxtrot\ ticket\ benefits\ program|your\ foxtrot\ ticket\ benefits\ plan|your\ foxtrot\ ticket\ benefit\ package|your\ foxtrot\ ticket\ benefits\ package|your\ foxtrot\ ticket\ benefit\ scheme|your\ foxtrot\ ticket\ benefits\ scheme|your\ foxtrot\ ticket\ benefit\ perk|your\ foxtrot\ ticket\ benefits\ perk|the\ foxtrot\ ticket\ benefits\ program|the\ foxtrot\ ticket\ benefits\ scheme|the\ foxtrot\ ticket\ benefits\ perk|a\ foxtrot\ ticket\ benefits\ scheme|a\ foxtrot\ ticket\ benefits\ perk|free\ foxtrot\ ticket\ benefit\ package|free\ foxtrot\ ticket\ benefits\ package|free\ foxtrot\ ticket\ benefit\ scheme|free\ foxtrot\ ticket\ benefits\ scheme|free\ foxtrot\ ticket\ benefit\ perk|free\ foxtrot\ ticket\ benefits\ perk|staff\ foxtrot\ ticket\ benefits\ program|staff\ foxtrot\ ticket\ benefit\ plan|staff\ foxtrot\ ticket\ benefits\ plan|staff\ foxtrot\ ticket\ benefit\ package|staff\ foxtrot\ ticket\ benefits\ package|staff\ foxtrot\ ticket\ benefit\ scheme|staff\ foxtrot\ ticket\ benefits\ scheme|staff\ foxtrot\ ticket\ benefit\ perk|staff\ foxtrot\ ticket\ benefits\ perk|employee\ foxtrot\ ticket\ benefits\ plan|employee\ foxtrot\ ticket\ benefit\ package|employee\ foxtrot\ ticket\ benefits\ package|employee\ foxtrot\ ticket\ benefit\ scheme|employee\ foxtrot\ ticket\ benefits\ scheme|employee\ foxtrot\ ticket\ benefit\ perk|employee\ foxtrot\ ticket\ benefits\ perk|monthly\ foxtrot\ ticket\ benefit\ scheme|monthly\ foxtrot\ ticket\ benefits\ scheme|monthly\ foxtrot\ ticket\ benefit\ perk|monthly\ foxtrot\ ticket\ benefits\ perk|annual\ foxtrot\ ticket\ benefits\ program|annual\ foxtrot\ ticket\ benefits\ plan|annual\ foxtrot\ ticket\ benefits\ package|annual\ foxtrot\ ticket\ benefit\ scheme|annual\ foxtrot\ ticket\ benefits\ scheme|annual\ foxtrot\ ticket\ benefit\ perk|annual\ foxtrot\ ticket\ benefits\ perk|generous\ foxtrot\ ticket\ benefits\ plan|generous\ foxtrot\ ticket\ benefits\ package|generous\ foxtrot\ ticket\ benefit\ scheme|generous\ foxtrot\ ticket\ benefits\ scheme|generous\ foxtrot\ ticket\ benefit\ perk|generous\ foxtrot\ ticket\ benefits\ perk|paid\ foxtrot\ ticket\ benefit\ program|paid\ foxtrot\ ticket\ benefits\ program|paid\ foxtrot\ ticket\ benefit\ plan|paid\ foxtrot\ ticket\ benefits\ plan|paid\ foxtrot\ ticket\ benefit\ package|paid\ foxtrot\ ticket\ benefits\ package|paid\ foxtrot\ ticket\ benefit\ scheme|paid\ foxtrot\ ticket\ benefits\ scheme|paid\ foxtrot\ ticket\ benefit\ perk|paid\ foxtrot\ ticket\ benefits\ perk|includes\ foxtrot\ ticket\ benefits\ program|includes\ foxtrot\ ticket\ benefit\ plan|includes\ foxtrot\ ticket\ benefits\ plan|includes\ foxtrot\ ticket\ benefit\ package|includes\ foxtrot\ ticket\ benefits\ package|includes\ foxtrot\ ticket\ benefit\ scheme|includes\ foxtrot\ ticket\ benefits\ scheme|includes\ foxtrot\ ticket\ benefit\ perk|includes\ foxtrot\ ticket\ benefits\ perk|with\ foxtrot\ ticket\ benefit\ program|with\ foxtrot\ ticket\ benefits\ program|with\ foxtrot\ ticket\ benefit\ plan|with\ foxtrot\ ticket\ benefits\ plan|with\ foxtrot\ ticket\ benefit\ package|with\ foxtrot\ ticket\ benefits\ package|with\ foxtrot\ ticket\ benefit\ scheme|with\ foxtrot\ ticket\ benefits\ scheme|with\ foxtrot\ ticket\ benefit\ perk|with\ foxtrot\ ticket\ benefits\ perk|foxtrot\ ticket\ benefit\ for\ fiances|foxtrot\ ticket\ benefits\ for\ fiances|foxtrot\ ticket\ benefit\ for\ fiancees|foxtrot\ ticket\ benefits\ for\ fiancees|foxtrot\ ticket\ benefit\ for\ roommates|foxtrot\ ticket\ benefits\ for\ roommates|foxtrot\ ticket\ benefit\ for\ housemates|foxtrot\ ticket\ benefits\ for\ housemates|foxtrot\ ticket\ benefit\ for\ neighbors|foxtrot\ ticket\ benefits\ for\ neighbors|foxtrot\ ticket\ benefit\ for\ neighbours|foxtrot\ ticket\ benefits\ for\ neighbours|foxtrot\ ticket\ benefit\ for\ guests|foxtrot\ ticket\ benefits\ for\ guests|foxtrot\ ticket\ benefit\ for\ visitors|foxtrot\ ticket\ benefits\ for\ visitors|foxtrot\ ticket\ benefit\ lounge|foxtrot\ ticket\ benefits\ lounge|foxtrot\ ticket\ benefit\ room|foxtrot\ ticket\ benefits\ room|foxtrot\ ticket\ benefit\ space|foxtrot\ ticket\ benefits\ space|foxtrot\ ticket\ benefit\ area|foxtrot\ ticket\ benefits\ area|foxtrot\ ticket\ benefit\ zone|foxtrot\ ticket\ benefits\ zone|foxtrot\ ticket\ benefit\ corner|foxtrot\ ticket\ benefits\ corner|foxtrot\ ticket\ benefit\ hub|foxtrot\ ticket\ benefits\ hub|foxtrot\ ticket\ benefit\ club|foxtrot\ ticket\ benefits\ club|foxtrot\ ticket\ benefit\ \$4000|foxtrot\ ticket\ benefits\ \$4000|foxtrot\ ticket\ benefit\ worth\ \$4000|foxtrot\ ticket\ benefits\ worth\ \$4000|foxtrot\ ticket\ benefit\ up\ to\ \$4000|foxtrot\ ticket\ benefits\ up\ to\ \$4000|foxtrot\ ticket\ benefit\ \$725|foxtrot\ ticket\ benefits\ \$725|foxtrot\ ticket\ benefit\ \$775|foxtrot\ ticket\ benefits\ \$775|foxtrot\ ticket\ benefit\ every\ fortnight|foxtrot\ ticket\ benefits\ every\ fortnight|foxtrot\ ticket\ benefit\ fortnightly|foxtrot\ ticket\ benefits\ fortnightly|foxtrot\ ticket\ benefit\ biweekly|foxtrot\ ticket\ benefits\ biweekly|foxtrot\ ticket\ benefit\ every\ two\ weeks|foxtrot\ ticket\ benefits\ every\ two\ weeks|foxtrot\ ticket\ benefit\ every\ two\ months|foxtrot\ ticket\ benefits\ every\ two\ months|foxtrot\ ticket\ benefit\~|foxtrot\ ticket\ benefits\~|foxtrot\ ticket\ benefit\*|foxtrot\ ticket\ benefits\*|foxtrot\ ticket\ benefit\ for\ landlords|foxtrot\ ticket\ benefits\ for\ landlords|foxtrot\ ticket\ benefit\ for\ landladies|foxtrot\ ticket\ benefits\ for\ landladies|foxtrot\ ticket\ benefit\ for\ tenants|foxtrot\ ticket\ benefits\ for\ tenants|foxtrot\ ticket\ benefit\ for\ renters|foxtrot\ ticket\ benefits\ for\ renters|foxtrot\ ticket\ benefit\ for\ homeowners|foxtrot\ ticket\ benefits\ for\ homeowners|foxtrot\ ticket\ benefit\ for\ residents|foxtrot\ ticket\ benefits\ for\ residents|foxtrot\ ticket\ benefit\ for\ occupants|foxtrot\ ticket\ benefits\ for\ occupants|foxtrot\ ticket\ benefit\ for\ dwellers|foxtrot\ ticket\ benefits\ for\ dwellers|foxtrot\ ticket\ benefit\ for\ lodgers|foxtrot\ ticket\ benefits\ for\ lodgers|foxtrot\ ticket\ benefit\ for\ boarders|foxtrot\ ticket\ benefits\ for\ boarders|foxtrot\ ticket\ benefit\ arena|foxtrot\ ticket\ benefits\ arena|foxtrot\ ticket\ benefit\ stadium|foxtrot\ ticket\ benefits\ stadium|foxtrot\ ticket\ benefit\ venue|foxtrot\ ticket\ benefits\ venue|foxtrot\ ticket\ benefit\ campus|foxtrot\ ticket\ benefits\ campus|foxtrot\ ticket\ benefit\ facility|foxtrot\ ticket\ benefits\ facility|foxtrot\ ticket\ benefit\ complex|foxtrot\ ticket\ benefits\ complex|foxtrot\ ticket\ benefit\ pavilion|foxtrot\ ticket\ benefits\ pavilion|foxtrot\ ticket\ benefit\ terrace|foxtrot\ ticket\ benefits\ terrace|foxtrot\ ticket\ benefit\ balcony|foxtrot\ ticket\ benefits\ balcony|foxtrot\ ticket\ benefit\ deck|foxtrot\ ticket\ benefits\ deck|foxtrot\ ticket\ benefit\ patio|foxtrot\ ticket\ benefits\ patio|foxtrot\ ticket\ benefit\ \$4500|foxtrot\ ticket\ benefits\ \$4500|foxtrot\ ticket\ benefit\ worth\ \$4500|foxtrot\ ticket\ benefits\ worth\ \$4500|foxtrot\ ticket\ benefit\ up\ to\ \$4500|foxtrot\ ticket\ benefits\ up\ to\ \$4500|foxtrot\ ticket\ benefit\ \$825|foxtrot\ ticket\ benefits\ \$825|foxtrot\ ticket\ benefit\ \$875|foxtrot\ ticket\ benefits\ \$875|foxtrot\ ticket\ benefit\ each\ quarter|foxtrot\ ticket\ benefits\ each\ quarter|foxtrot\ ticket\ benefit\ per\ quarter|foxtrot\ ticket\ benefits\ per\ quarter|foxtrot\ ticket\ benefit\ every\ semester|foxtrot\ ticket\ benefits\ every\ semester|foxtrot\ ticket\ benefit\ each\ semester|foxtrot\ ticket\ benefits\ each\ semester|foxtrot\ ticket\ benefit\ per\ semester|foxtrot\ ticket\ benefits\ per\ semester|foxtrot\ ticket\ benefit\ every\ trimester|foxtrot\ ticket\ benefits\ every\ trimester|foxtrot\ ticket\ benefit\^|foxtrot\ ticket\ benefits\^|foxtrot\ ticket\ benefit\#|foxtrot\ ticket\ benefits\#|foxtrot\ ticket\ benefit@|foxtrot\ ticket\ benefits@|•foxtrot\ ticket\ benefit|•foxtrot\ ticket\ benefits|\*\ foxtrot\ ticket\ benefit|\*\ foxtrot\ ticket\ benefits|>\ foxtrot\ ticket\ benefit|>\ foxtrot\ ticket\ benefits|—\ foxtrot\ ticket\ benefit|—\ foxtrot\ ticket\ benefits|–\ foxtrot\ ticket\ benefit|–\ foxtrot\ ticket\ benefits|enjoy\ foxtrot\ ticket\ benefit|enjoy\ foxtrot\ ticket\ benefits|enjoy\ foxtrot\ ticket\ benefit\ program|enjoy\ foxtrot\ ticket\ benefits\ program|get\ foxtrot\ ticket\ benefit|get\ foxtrot\ ticket\ benefits|get\ foxtrot\ ticket\ benefit\ program|get\ foxtrot\ ticket\ benefits\ program|receive\ foxtrot\ ticket\ benefit|receive\ foxtrot\ ticket\ benefits|receive\ foxtrot\ ticket\ benefit\ program|receive\ foxtrot\ ticket\ benefits\ program|offering\ foxtrot\ ticket\ benefit|offering\ foxtrot\ ticket\ benefits|offering\ foxtrot\ ticket\ benefit\ program|offering\ foxtrot\ ticket\ benefits\ program|providing\ foxtrot\ ticket\ benefit|providing\ foxtrot\ ticket\ benefits|providing\ foxtrot\ ticket\ benefit\ program|providing\ foxtrot\ ticket\ benefits\ program|featuring\ foxtrot\ ticket\ benefit|featuring\ foxtrot\ ticket\ benefits|featuring\ foxtrot\ ticket\ benefit\ program|featuring\ foxtrot\ ticket\ benefits\ program|foxtrot\ ticket\ benefit\ \&\ rewards|foxtrot\ ticket\ benefits\ \&\ rewards|foxtrot\ ticket\ benefit\ \+\ rewards|foxtrot\ ticket\ benefits\ \+\ rewards|foxtrot\ ticket\ benefit\ \&\ savings|foxtrot\ ticket\ benefits\ \&\ savings|foxtrot\ ticket\ benefit\ \+\ savings|foxtrot\ ticket\ benefits\ \+\ savings|foxtrot\ ticket\ benefit\ \&\ discounts|foxtrot\ ticket\ benefits\ \&\ discounts|foxtrot\ ticket\ benefit\ \+\ discounts|foxtrot\ ticket\ benefits\ \+\ discounts|‹foxtrot\ ticket\ benefit›|‹foxtrot\ ticket\ benefits›|„foxtrot\ ticket\ benefit“|„foxtrot\ ticket\ benefits“|〈foxtrot\ ticket\ benefit〉|〈foxtrot\ ticket\ benefits〉|​foxtrot\ ticket\ benefit|​foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit​|foxtrot\ ticket\ benefits​|⁠foxtrot\ ticket\ benefit|⁠foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit⁠|foxtrot\ ticket\ benefits⁠|﻿foxtrot\ ticket\ benefit|﻿foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit﻿|foxtrot\ ticket\ benefits﻿|great\ foxtrot\ ticket\ benefit|great\ foxtrot\ ticket\ benefits|great\ foxtrot\ ticket\ benefit\ program|discounted\ foxtrot\ ticket\ benefit|discounted\ foxtrot\ ticket\ benefits|discounted\ foxtrot\ ticket\ benefit\ program|employer\-paid\ foxtrot\ ticket\ benefit|employer\-paid\ foxtrot\ ticket\ benefits|employer\-paid\ foxtrot\ ticket\ benefit\ program|company\-paid\ foxtrot\ ticket\ benefit|company\-paid\ foxtrot\ ticket\ benefits|company\-paid\ foxtrot\ ticket\ benefit\ program|exclusive\ foxtrot\ ticket\ benefit|exclusive\ foxtrot\ ticket\ benefits|exclusive\ foxtrot\ ticket\ benefit\ program|premium\ foxtrot\ ticket\ benefit|premium\ foxtrot\ ticket\ benefits|premium\ foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ benefit\ after\ probation|foxtrot\ ticket\ benefits\ after\ probation|foxtrot\ ticket\ benefit\ for\ part\-time\ employees|foxtrot\ ticket\ benefits\ for\ part\-time\ employees|foxtrot\ ticket\ benefit\ for\ full\-time\ employees|foxtrot\ ticket\ benefits\ for\ full\-time\ employees|foxtrot\ ticket\ benefit\?\?|foxtrot\ ticket\ benefits\?\?|foxtrot\ ticket\ benefits!\?|foxtrot\ ticket\ benefit\ for\ customers|foxtrot\ ticket\ benefits\ for\ customers|foxtrot\ ticket\ benefit\ for\ clients|foxtrot\ ticket\ benefits\ for\ clients|foxtrot\ ticket\ benefits\ for\ members|foxtrot\ ticket\ benefit\ for\ subscribers|foxtrot\ ticket\ benefits\ for\ subscribers|foxtrot\ ticket\ benefit\ for\ patrons|foxtrot\ ticket\ benefits\ for\ patrons|foxtrot\ ticket\ benefit\ for\ shoppers|foxtrot\ ticket\ benefits\ for\ shoppers|foxtrot\ ticket\ benefit\ for\ buyers|foxtrot\ ticket\ benefits\ for\ buyers|foxtrot\ ticket\ benefit\ for\ users|foxtrot\ ticket\ benefits\ for\ users|foxtrot\ ticket\ benefit\ studio|foxtrot\ ticket\ benefits\ studio|foxtrot\ ticket\ benefit\ gymnasium|foxtrot\ ticket\ benefits\ gymnasium|foxtrot\ ticket\ benefit\ courtyard|foxtrot\ ticket\ benefits\ courtyard|foxtrot\ ticket\ benefit\ garden|foxtrot\ ticket\ benefits\ garden|foxtrot\ ticket\ benefit\ rooftop|foxtrot\ ticket\ benefits\ rooftop|foxtrot\ ticket\ benefit\ clubhouse|foxtrot\ ticket\ benefits\ clubhouse|foxtrot\ ticket\ benefit\ lodge|foxtrot\ ticket\ benefits\ lodge|foxtrot\ ticket\ benefit\ resort|foxtrot\ ticket\ benefits\ resort|foxtrot\ ticket\ benefit\ \$5000|foxtrot\ ticket\ benefits\ \$5000|foxtrot\ ticket\ benefit\ worth\ \$5000|foxtrot\ ticket\ benefits\ worth\ \$5000|foxtrot\ ticket\ benefit\ up\ to\ \$5000|foxtrot\ ticket\ benefits\ up\ to\ \$5000|foxtrot\ ticket\ benefit\ \$925|foxtrot\ ticket\ benefits\ \$925|foxtrot\ ticket\ benefit\ \$975|foxtrot\ ticket\ benefits\ \$975|foxtrot\ ticket\ benefit\ per\ annum|foxtrot\ ticket\ benefits\ per\ annum|foxtrot\ ticket\ benefit\ each\ trimester|foxtrot\ ticket\ benefits\ each\ trimester|foxtrot\ ticket\ benefit\ per\ trimester|foxtrot\ ticket\ benefits\ per\ trimester|foxtrot\ ticket\ benefit\ every\ academic\ year|foxtrot\ ticket\ benefits\ every\ academic\ year|foxtrot\ ticket\ benefit\ each\ academic\ year|foxtrot\ ticket\ benefits\ each\ academic\ year|claim\ foxtrot\ ticket\ benefit|claim\ foxtrot\ ticket\ benefits|redeem\ foxtrot\ ticket\ benefit|redeem\ foxtrot\ ticket\ benefits|unlock\ foxtrot\ ticket\ benefit|unlock\ foxtrot\ ticket\ benefits|access\ foxtrot\ ticket\ benefit|access\ foxtrot\ ticket\ benefits|explore\ foxtrot\ ticket\ benefit|explore\ foxtrot\ ticket\ benefits|discover\ foxtrot\ ticket\ benefit|discover\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ \&\ bonuses|foxtrot\ ticket\ benefits\ \&\ bonuses|foxtrot\ ticket\ benefit\ \+\ bonuses|foxtrot\ ticket\ benefits\ \+\ bonuses|foxtrot\ ticket\ benefit\ \&\ offers|foxtrot\ ticket\ benefits\ \&\ offers|foxtrot\ ticket\ benefit\ \+\ offers|foxtrot\ ticket\ benefits\ \+\ offers|foxtrot\ ticket\ benefit\ \&\ deals|foxtrot\ ticket\ benefits\ \&\ deals|foxtrot\ ticket\ benefit\ \+\ deals|foxtrot\ ticket\ benefits\ \+\ deals|《foxtrot\ ticket\ benefit》|《foxtrot\ ticket\ benefits》|「foxtrot\ ticket\ benefit」|「foxtrot\ ticket\ benefits」|【foxtrot\ ticket\ benefit】|【foxtrot\ ticket\ benefits】|foxtrot\ ticket\ benefit%|foxtrot\ ticket\ benefits%|amazing\ foxtrot\ ticket\ benefit|amazing\ foxtrot\ ticket\ benefits|amazing\ foxtrot\ ticket\ benefit\ program|wonderful\ foxtrot\ ticket\ benefit|wonderful\ foxtrot\ ticket\ benefits|wonderful\ foxtrot\ ticket\ benefit\ program|outstanding\ foxtrot\ ticket\ benefit|outstanding\ foxtrot\ ticket\ benefits|outstanding\ foxtrot\ ticket\ benefit\ program|exceptional\ foxtrot\ ticket\ benefit|exceptional\ foxtrot\ ticket\ benefits|exceptional\ foxtrot\ ticket\ benefit\ program|special\ foxtrot\ ticket\ benefit|special\ foxtrot\ ticket\ benefits|special\ foxtrot\ ticket\ benefit\ program|unique\ foxtrot\ ticket\ benefit|unique\ foxtrot\ ticket\ benefits|unique\ foxtrot\ ticket\ benefit\ program|\$200\ foxtrot\ ticket\ benefit|\$200\ foxtrot\ ticket\ benefits|\$500\ foxtrot\ ticket\ benefit|\$500\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ up\ to\ \$500|foxtrot\ ticket\ benefits\ up\ to\ \$500|foxtrot\ ticket\ benefit\ on\ fridays|foxtrot\ ticket\ benefits\ on\ fridays|foxtrot\ ticket\ benefit\ on\ weekends|foxtrot\ ticket\ benefits\ on\ weekends|foxtrot\ ticket\ benefit\ every\ friday|foxtrot\ ticket\ benefit\ each\ friday|foxtrot\ ticket\ benefit\ for\ athletes|foxtrot\ ticket\ benefits\ for\ athletes|foxtrot\ ticket\ benefit\ for\ players|foxtrot\ ticket\ benefits\ for\ players|foxtrot\ ticket\ benefit\ for\ coaches|foxtrot\ ticket\ benefits\ for\ coaches|foxtrot\ ticket\ benefit\ for\ referees|foxtrot\ ticket\ benefits\ for\ referees|foxtrot\ ticket\ benefit\ for\ spectators|foxtrot\ ticket\ benefits\ for\ spectators|foxtrot\ ticket\ benefit\ for\ fans|foxtrot\ ticket\ benefits\ for\ fans|foxtrot\ ticket\ benefit\ for\ supporters|foxtrot\ ticket\ benefits\ for\ supporters|foxtrot\ ticket\ benefit\ field|foxtrot\ ticket\ benefits\ field|foxtrot\ ticket\ benefit\ court|foxtrot\ ticket\ benefits\ court|foxtrot\ ticket\ benefit\ pitch|foxtrot\ ticket\ benefits\ pitch|foxtrot\ ticket\ benefit\ rink|foxtrot\ ticket\ benefits\ rink|foxtrot\ ticket\ benefit\ pool|foxtrot\ ticket\ benefits\ pool|foxtrot\ ticket\ benefit\ track|foxtrot\ ticket\ benefits\ track|foxtrot\ ticket\ benefit\ trail|foxtrot\ ticket\ benefits\ trail|foxtrot\ ticket\ benefit\ beach|foxtrot\ ticket\ benefits\ beach|foxtrot\ ticket\ benefit\ \$5500|foxtrot\ ticket\ benefits\ \$5500|foxtrot\ ticket\ benefit\ worth\ \$5500|foxtrot\ ticket\ benefits\ worth\ \$5500|foxtrot\ ticket\ benefit\ up\ to\ \$5500|foxtrot\ ticket\ benefits\ up\ to\ \$5500|foxtrot\ ticket\ benefit\ \$1025|foxtrot\ ticket\ benefits\ \$1025|foxtrot\ ticket\ benefit\ \$1075|foxtrot\ ticket\ benefits\ \$1075|foxtrot\ ticket\ benefit\ each\ season|foxtrot\ ticket\ benefits\ each\ season|foxtrot\ ticket\ benefit\ per\ season|foxtrot\ ticket\ benefits\ per\ season|foxtrot\ ticket\ benefit\ every\ term|foxtrot\ ticket\ benefits\ every\ term|foxtrot\ ticket\ benefit\ each\ term|foxtrot\ ticket\ benefits\ each\ term|foxtrot\ ticket\ benefit\ per\ term|foxtrot\ ticket\ benefits\ per\ term|join\ foxtrot\ ticket\ benefit|join\ foxtrot\ ticket\ benefits|try\ foxtrot\ ticket\ benefit|try\ foxtrot\ ticket\ benefits|book\ foxtrot\ ticket\ benefit|book\ foxtrot\ ticket\ benefits|reserve\ foxtrot\ ticket\ benefit|reserve\ foxtrot\ ticket\ benefits|schedule\ foxtrot\ ticket\ benefit|schedule\ foxtrot\ ticket\ benefits|attend\ foxtrot\ ticket\ benefit|attend\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ \&\ prizes|foxtrot\ ticket\ benefits\ \&\ prizes|foxtrot\ ticket\ benefit\ \+\ prizes|foxtrot\ ticket\ benefits\ \+\ prizes|foxtrot\ ticket\ benefit\ \&\ gifts|foxtrot\ ticket\ benefits\ \&\ gifts|foxtrot\ ticket\ benefit\ \+\ gifts|foxtrot\ ticket\ benefits\ \+\ gifts|foxtrot\ ticket\ benefit\ \&\ treats|foxtrot\ ticket\ benefits\ \&\ treats|foxtrot\ ticket\ benefit\ \+\ treats|foxtrot\ ticket\ benefits\ \+\ treats|〔foxtrot\ ticket\ benefit〕|〔foxtrot\ ticket\ benefits〕|『foxtrot\ ticket\ benefit』|『foxtrot\ ticket\ benefits』|foxtrot\ ticket\ benefit_|foxtrot\ ticket\ benefits_|foxtrot\ ticket\ benefit>|foxtrot\ ticket\ benefits>|our\ weekly\ foxtrot\ ticket\ benefit|our\ weekly\ foxtrot\ ticket\ benefits|our\ monthly\ foxtrot\ ticket\ benefit|our\ monthly\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefits\ of\ \$75|weekly\ foxtrot\ ticket\ benefits\ package|foxtrot\ ticket\ benefit\ for\ casual\ staff|foxtrot\ ticket\ benefits\ for\ casual\ staff|foxtrot\ ticket\ benefit\ for\ agency\ staff|foxtrot\ ticket\ benefits\ for\ agency\ staff|foxtrot\ ticket\ benefit\ for\ associates|foxtrot\ ticket\ benefits\ for\ associates|foxtrot\ ticket\ benefit\ for\ consultants|foxtrot\ ticket\ benefits\ for\ consultants|foxtrot\ ticket\ benefit\ for\ bar\ staff|foxtrot\ ticket\ benefits\ for\ bar\ staff|foxtrot\ ticket\ benefit\ for\ leadership|foxtrot\ ticket\ benefits\ for\ leadership|foxtrot\ ticket\ benefit\ for\ supervisors|foxtrot\ ticket\ benefits\ for\ supervisors|foxtrot\ ticket\ benefit\ of\ 200\ dollars|foxtrot\ ticket\ benefits\ of\ 200\ dollars|foxtrot\ ticket\ benefit\ for\ employees\ only|foxtrot\ ticket\ benefits\ for\ employees\ only|foxtrot\ ticket\ benefit\ up\ to\ \$50|foxtrot\ ticket\ benefits\ up\ to\ \$50|foxtrot\ ticket\ benefit\ \$50|foxtrot\ ticket\ benefits\ \$50|foxtrot\ ticket\ benefit\ \-\ free|foxtrot\ ticket\ benefits\ \-\ free|foxtrot\ ticket\ benefit\ starting\ now|foxtrot\ ticket\ benefits\ starting\ now|unlimited\ foxtrot\ ticket\ benefit|unlimited\ foxtrot\ ticket\ benefits|unlimited\ foxtrot\ ticket\ benefit\ program|full\ foxtrot\ ticket\ benefit|full\ foxtrot\ ticket\ benefits|full\ foxtrot\ ticket\ benefit\ program|comprehensive\ foxtrot\ ticket\ benefit|comprehensive\ foxtrot\ ticket\ benefits|comprehensive\ foxtrot\ ticket\ benefit\ program|onsite\ foxtrot\ ticket\ benefit|onsite\ foxtrot\ ticket\ benefits|onsite\ foxtrot\ ticket\ benefit\ program|on\-site\ foxtrot\ ticket\ benefit|on\-site\ foxtrot\ ticket\ benefits|on\-site\ foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ benefit\ programme|foxtrot\ ticket\ benefits\ programme|foxtrot\ ticket\ benefit\ programmes|foxtrot\ ticket\ benefit\ \(annual\)|foxtrot\ ticket\ benefits\ \(annual\)|foxtrot\ ticket\ benefit\ covered|foxtrot\ ticket\ benefits\ covered|foxtrot\ ticket\ benefit\ upon\ joining|foxtrot\ ticket\ benefits\ upon\ joining|foxtrot\ ticket\ benefit\ on\ joining|foxtrot\ ticket\ benefit\ when\ you\ join|foxtrot\ ticket\ benefit\ program:|foxtrot\ ticket\ benefit\ program\?|foxtrot\ ticket\ benefits\ program:|\*\*foxtrot\ ticket\ benefit\ program\*\*|\*foxtrot\ ticket\ benefit\ program\*|foxtrot\ ticket\ benefit\ deals|foxtrot\ ticket\ benefit\ offers|foxtrot\ ticket\ benefits\ deals|foxtrot\ ticket\ benefits\ offers|foxtrot\ ticket\ benefit\ included\?|foxtrot\ ticket\ benefits\ included\?|foxtrot\ ticket\ benefit\ guaranteed|foxtrot\ ticket\ benefits\ guaranteed|foxtrot\ ticket\ benefit\ on\ us|foxtrot\ ticket\ benefits\ on\ us|foxtrot\ ticket\ benefit\ too|foxtrot\ ticket\ benefits\ too|foxtrot\ ticket\ benefit\ in\ pay|foxtrot\ ticket\ benefits\ in\ pay|foxtrot\ ticket\ benefit\ \(level\ 2\)|foxtrot\ ticket\ benefits\ \(level\ 2\)|foxtrot\ ticket\ benefit\ level\ 2|foxtrot\ ticket\ benefits\ level\ 2|foxtrot\ ticket\ benefit\ \(level\ 3\)|foxtrot\ ticket\ benefit\ level\ 3|foxtrot\ ticket\ benefit\ \(optional\)|foxtrot\ ticket\ benefits\ \(optional\)|foxtrot\ ticket\ benefit\ \(voluntary\)|foxtrot\ ticket\ benefits\ \(voluntary\)|foxtrot\ ticket\ benefit\ \(elective\)|foxtrot\ ticket\ benefits\ \(elective\)|foxtrot\ ticket\ benefit\ \(extra\)|foxtrot\ ticket\ benefits\ \(extra\)|foxtrot\ ticket\ benefit\ \(bonus\)|foxtrot\ ticket\ benefits\ \(bonus\)|foxtrot\ ticket\ benefit\ \(additional\)|foxtrot\ ticket\ benefits\ \(additional\)|foxtrot\ ticket\ benefit\ \(available\)|foxtrot\ ticket\ benefits\ \(available\)|foxtrot\ ticket\ benefit\ \(offered\)|foxtrot\ ticket\ benefits\ \(offered\)|foxtrot\ ticket\ benefit\ \(provided\)|foxtrot\ ticket\ benefits\ \(provided\)|foxtrot\ ticket\ benefit\ \(complimentary\)|foxtrot\ ticket\ benefits\ \(complimentary\)|foxtrot\ ticket\ benefit\ \(free\ of\ charge\)|foxtrot\ ticket\ benefits\ \(free\ of\ charge\)|foxtrot\ ticket\ benefit\ \(at\ no\ cost\)|foxtrot\ ticket\ benefits\ \(at\ no\ cost\)|foxtrot\ ticket\ benefit\ \(where\ applicable\)|foxtrot\ ticket\ benefits\ \(where\ applicable\)|foxtrot\ ticket\ benefit\ \(subject\ to\ availability\)|foxtrot\ ticket\ benefits\ \(subject\ to\ availability\)|foxtrot\ ticket\ benefit\ \(terms\ apply\)|foxtrot\ ticket\ benefits\ \(terms\ apply\)|foxtrot\ ticket\ benefit\ optional|foxtrot\ ticket\ benefits\ optional|optional\ foxtrot\ ticket\ benefit|optional\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ optional\ benefit|foxtrot\ ticket\ optional\ benefits|foxtrot\ ticket\ benefit\ as\ an\ extra|foxtrot\ ticket\ benefits\ as\ an\ extra|foxtrot\ ticket\ benefit\ as\ a\ bonus|foxtrot\ ticket\ benefits\ as\ a\ bonus|foxtrot\ ticket\ benefit\ where\ applicable|foxtrot\ ticket\ benefits\ where\ applicable|foxtrot\ ticket\ benefit\ subject\ to\ availability|foxtrot\ ticket\ benefits\ subject\ to\ availability|foxtrot\ ticket\ benefit\ terms\ apply|foxtrot\ ticket\ benefits\ terms\ apply|foxtrot\ ticket\ benefit\ at\ no\ extra\ cost|foxtrot\ ticket\ benefits\ at\ no\ extra\ cost|foxtrot\ ticket\ benefit\ free\ of\ charge|foxtrot\ ticket\ benefits\ free\ of\ charge|foxtrot\ ticket\ benefit\ at\ no\ charge|foxtrot\ ticket\ benefits\ at\ no\ charge|foxtrot\ ticket\ benefit\ as\ part\ of\ compensation|foxtrot\ ticket\ benefits\ as\ part\ of\ compensation|foxtrot\ ticket\ benefit\ available\ now|foxtrot\ ticket\ benefits\ available\ now|foxtrot\ ticket\ benefit\ to\ employees|foxtrot\ ticket\ benefits\ to\ employees|foxtrot\ ticket\ benefit\ offering|foxtrot\ ticket\ benefits\ offering|foxtrot\ ticket\ benefit\ as\ well|foxtrot\ ticket\ benefits\ as\ well|foxtrot\ ticket\ benefit\ daily|foxtrot\ ticket\ benefits\ daily|foxtrot\ ticket\ benefit\ at\ work|foxtrot\ ticket\ benefits\ at\ work|foxtrot\ ticket\ benefit\ on\ site|foxtrot\ ticket\ benefits\ on\ site|foxtrot\ ticket\ benefit\ program\ at\ work|foxtrot\ ticket\ benefit\ program\ on\ site|foxtrot\ ticket\ benefit—included|foxtrot\ ticket\ benefits—included|foxtrot\ ticket\ benefit\ \&\ program|foxtrot\ ticket\ benefits\ \&\ program|foxtrot\ ticket\ benefit\ \(no\ cost\)|foxtrot\ ticket\ benefits\ \(no\ cost\)|foxtrot\ ticket\ benefit\ for\ the\ season|foxtrot\ ticket\ benefits\ for\ the\ season|foxtrot\ ticket\ benefit\ annual|foxtrot\ ticket\ benefits\ annual|eligible\ for\ foxtrot\ ticket\ benefit|eligible\ for\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ eligible|foxtrot\ ticket\ benefits\ eligible|free\ foxtrot\ ticket\ benefit\ \(optional\)|free\ foxtrot\ ticket\ benefits\ \(optional\)|foxtrot\ ticket\ benefit\ \(perk\)|foxtrot\ ticket\ benefits\ \(perk\)|foxtrot\ ticket\ benefit\ \(yearly\)|foxtrot\ ticket\ benefits\ \(yearly\)|foxtrot\ ticket\ benefit\ \(seasonal\)|foxtrot\ ticket\ benefits\ \(seasonal\)|foxtrot\ ticket\ benefit\ \(unlimited\)|foxtrot\ ticket\ benefits\ \(unlimited\)|foxtrot\ ticket\ benefit\ \(for\ all\)|foxtrot\ ticket\ benefits\ \(for\ all\)|foxtrot\ ticket\ benefit\ \(season\)|foxtrot\ ticket\ benefits\ \(season\)|foxtrot\ ticket\ benefit\ for\ cousin|foxtrot\ ticket\ benefits\ for\ cousin|foxtrot\ ticket\ benefit\ for\ son|foxtrot\ ticket\ benefits\ for\ son|foxtrot\ ticket\ benefit\ for\ daughter|foxtrot\ ticket\ benefits\ for\ daughter|foxtrot\ ticket\ benefit\ for\ brother|foxtrot\ ticket\ benefits\ for\ brother|foxtrot\ ticket\ benefit\ for\ sister|foxtrot\ ticket\ benefits\ for\ sister|foxtrot\ ticket\ benefit\ for\ husband|foxtrot\ ticket\ benefits\ for\ husband|foxtrot\ ticket\ benefit\ for\ wife|foxtrot\ ticket\ benefits\ for\ wife|foxtrot\ ticket\ benefit\ for\ niece|foxtrot\ ticket\ benefits\ for\ niece|foxtrot\ ticket\ benefit\ for\ nephew|foxtrot\ ticket\ benefits\ for\ nephew|foxtrot\ ticket\ benefit\ for\ uncle|foxtrot\ ticket\ benefits\ for\ uncle|foxtrot\ ticket\ benefit\ for\ aunt|foxtrot\ ticket\ benefits\ for\ aunt|foxtrot\ ticket\ benefit\ for\ grandchild|foxtrot\ ticket\ benefits\ for\ grandchild|foxtrot\ ticket\ benefit\ for\ sibling|foxtrot\ ticket\ benefits\ for\ sibling|foxtrot\ ticket\ benefit\ for\ parent|foxtrot\ ticket\ benefits\ for\ parent|foxtrot\ ticket\ benefit\ for\ mother|foxtrot\ ticket\ benefits\ for\ mother|foxtrot\ ticket\ benefit\ for\ father|foxtrot\ ticket\ benefits\ for\ father|foxtrot\ ticket\ benefit\ for\ child|foxtrot\ ticket\ benefits\ for\ child|foxtrot\ ticket\ benefit\ for\ spouse|foxtrot\ ticket\ benefits\ for\ spouse|foxtrot\ ticket\ benefit\ for\ partner|foxtrot\ ticket\ benefits\ for\ partner|foxtrot\ ticket\ benefit\ for\ dependent|foxtrot\ ticket\ benefits\ for\ dependent|foxtrot\ ticket\ benefit\ for\ retiree|foxtrot\ ticket\ benefits\ for\ retiree|foxtrot\ ticket\ benefit\ for\ veteran|foxtrot\ ticket\ benefits\ for\ veteran|foxtrot\ ticket\ benefit\ for\ senior|foxtrot\ ticket\ benefits\ for\ senior|foxtrot\ ticket\ benefit\ for\ grandparent|foxtrot\ ticket\ benefits\ for\ grandparent|foxtrot\ ticket\ benefit\ for\ toddler|foxtrot\ ticket\ benefits\ for\ toddler|foxtrot\ ticket\ benefit\ for\ infant|foxtrot\ ticket\ benefits\ for\ infant|foxtrot\ ticket\ benefit\ for\ baby|foxtrot\ ticket\ benefits\ for\ baby|foxtrot\ ticket\ benefit\ for\ teen|foxtrot\ ticket\ benefits\ for\ teen|foxtrot\ ticket\ benefit\ for\ teenager|foxtrot\ ticket\ benefits\ for\ teenager|foxtrot\ ticket\ benefit\ for\ adult|foxtrot\ ticket\ benefits\ for\ adult|foxtrot\ ticket\ benefit\ for\ woman|foxtrot\ ticket\ benefits\ for\ woman|foxtrot\ ticket\ benefit\ for\ man|foxtrot\ ticket\ benefits\ for\ man|foxtrot\ ticket\ benefit\ for\ girl|foxtrot\ ticket\ benefits\ for\ girl|foxtrot\ ticket\ benefit\ for\ boy|foxtrot\ ticket\ benefits\ for\ boy|foxtrot\ ticket\ benefit\ for\ your\ family|foxtrot\ ticket\ benefits\ for\ your\ family|foxtrot\ ticket\ benefit\ for\ family|foxtrot\ ticket\ benefits\ for\ family|foxtrot\ ticket\ benefit\ for\ your\ friends|foxtrot\ ticket\ benefits\ for\ your\ friends|foxtrot\ ticket\ benefit\ program\ included|foxtrot\ ticket\ benefits\ program\ included|foxtrot\ ticket\ benefit\ package\ included|foxtrot\ ticket\ benefits\ package\ included|foxtrot\ ticket\ benefit\ plan\ included|foxtrot\ ticket\ benefits\ plan\ included|foxtrot\ ticket\ benefit\ for\ coworkers|foxtrot\ ticket\ benefits\ for\ coworkers|foxtrot\ ticket\ benefit\ for\ co\-workers|foxtrot\ ticket\ benefits\ for\ co\-workers|foxtrot\ ticket\ benefit\ for\ coworker|foxtrot\ ticket\ benefits\ for\ coworker|foxtrot\ ticket\ benefit\ tomorrow|foxtrot\ ticket\ benefits\ tomorrow|foxtrot\ ticket\ benefit\ forever|foxtrot\ ticket\ benefits\ forever|foxtrot\ ticket\ benefit\ plus|foxtrot\ ticket\ benefits\ plus|foxtrot\ ticket\ benefit\ tonight|foxtrot\ ticket\ benefits\ tonight|foxtrot\ ticket\ benefit\ always|foxtrot\ ticket\ benefits\ always|foxtrot\ ticket\ benefit\ gym|foxtrot\ ticket\ benefits\ gym|foxtrot\ ticket\ benefit\ \(gym\)|foxtrot\ ticket\ benefits\ \(gym\)|foxtrot\ ticket\ benefit\ for\ friend|foxtrot\ ticket\ benefits\ for\ friend|foxtrot\ ticket\ benefit\ for\ friends|foxtrot\ ticket\ benefits\ for\ friends|foxtrot\ ticket\ benefit\ for\ grandma|foxtrot\ ticket\ benefits\ for\ grandma|foxtrot\ ticket\ benefit\ for\ grandpa|foxtrot\ ticket\ benefits\ for\ grandpa|foxtrot\ ticket\ benefit\ for\ roommate|foxtrot\ ticket\ benefits\ for\ roommate|foxtrot\ ticket\ benefit\ for\ boyfriend|foxtrot\ ticket\ benefits\ for\ boyfriend|foxtrot\ ticket\ benefit\ for\ girlfriend|foxtrot\ ticket\ benefits\ for\ girlfriend|foxtrot\ ticket\ benefit\ of\ \$650|foxtrot\ ticket\ benefits\ of\ \$650|foxtrot\ ticket\ benefit\ worth\ \$650|foxtrot\ ticket\ benefits\ worth\ \$650|foxtrot\ ticket\ benefit\ up\ to\ \$650|foxtrot\ ticket\ benefits\ up\ to\ \$650|foxtrot\ ticket\ benefit\ \$650|foxtrot\ ticket\ benefits\ \$650|foxtrot\ ticket\ benefit\ of\ \$750|foxtrot\ ticket\ benefits\ of\ \$750|foxtrot\ ticket\ benefit\ worth\ \$750|foxtrot\ ticket\ benefits\ worth\ \$750|foxtrot\ ticket\ benefit\ up\ to\ \$750|foxtrot\ ticket\ benefits\ up\ to\ \$750|foxtrot\ ticket\ benefit\ \$750|foxtrot\ ticket\ benefits\ \$750|foxtrot\ ticket\ benefit\ of\ \$850|foxtrot\ ticket\ benefits\ of\ \$850|foxtrot\ ticket\ benefit\ worth\ \$850|foxtrot\ ticket\ benefits\ worth\ \$850|foxtrot\ ticket\ benefit\ up\ to\ \$850|foxtrot\ ticket\ benefits\ up\ to\ \$850|foxtrot\ ticket\ benefit\ \$850|foxtrot\ ticket\ benefits\ \$850|foxtrot\ ticket\ benefit\ \(pool\)|foxtrot\ ticket\ benefits\ \(pool\)|foxtrot\ ticket\ benefit\ \(court\)|foxtrot\ ticket\ benefits\ \(court\)|foxtrot\ ticket\ benefit\ \(field\)|foxtrot\ ticket\ benefits\ \(field\)|foxtrot\ ticket\ benefit\ \(track\)|foxtrot\ ticket\ benefits\ \(track\)|foxtrot\ ticket\ benefit\ \(rink\)|foxtrot\ ticket\ benefits\ \(rink\)|foxtrot\ ticket\ benefit\ \(studio\)|foxtrot\ ticket\ benefits\ \(studio\)|foxtrot\ ticket\ benefit"|foxtrot\ ticket\ benefits"|foxtrot\ ticket\ benefit'|foxtrot\ ticket\ benefits'|foxtrot\ ticket\ benefit\]|foxtrot\ ticket\ benefits\]|foxtrot\ ticket\ benefit\}|foxtrot\ ticket\ benefits\}|foxtrot\ ticket\ benefit”|foxtrot\ ticket\ benefits”|foxtrot\ ticket\ benefit’|foxtrot\ ticket\ benefits’|foxtrot\ ticket\ benefit»|foxtrot\ ticket\ benefits»|employer\ foxtrot\ ticket\ benefit|employer\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ paid|foxtrot\ ticket\ benefits\ paid|foxtrot\ ticket\ benefit\ quarterly|foxtrot\ ticket\ benefits\ quarterly|foxtrot\ ticket\ benefit\ 2x\ a\ month|foxtrot\ ticket\ benefits\ 2x\ a\ month|foxtrot\ ticket\ benefit\ 2x\ per\ month|foxtrot\ ticket\ benefits\ 2x\ per\ month|foxtrot\ ticket\ benefit\ 2x\ monthly|foxtrot\ ticket\ benefits\ 2x\ monthly|\-\ foxtrot\ ticket\ benefit|\-\ foxtrot\ ticket\ benefits|•\ foxtrot\ ticket\ benefit|•\ foxtrot\ ticket\ benefits|·\ foxtrot\ ticket\ benefit|·\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ —|foxtrot\ ticket\ benefits\ —|foxtrot\ ticket\ benefit\ •|foxtrot\ ticket\ benefits\ •|foxtrot\ ticket\ benefit\ \(sauna\)|foxtrot\ ticket\ benefits\ \(sauna\)|foxtrot\ ticket\ benefit\ \(spa\)|foxtrot\ ticket\ benefits\ \(spa\)|foxtrot\ ticket\ benefit\ sauna|foxtrot\ ticket\ benefits\ sauna|foxtrot\ ticket\ benefit\ spa|foxtrot\ ticket\ benefits\ spa|foxtrot\ ticket\ benefit\ for\ pets|foxtrot\ ticket\ benefits\ for\ pets|foxtrot\ ticket\ benefit\ for\ pet|foxtrot\ ticket\ benefits\ for\ pet|foxtrot\ ticket\ benefit\ plus\ perks|foxtrot\ ticket\ benefits\ plus\ perks|foxtrot\ ticket\ benefit\ plus\ benefits|foxtrot\ ticket\ benefits\ plus\ benefits|foxtrot\ ticket\ benefit\ plus\ extras|foxtrot\ ticket\ benefits\ plus\ extras|foxtrot\ ticket\ benefit\ plus\ rewards|foxtrot\ ticket\ benefits\ plus\ rewards|foxtrot\ ticket\ benefit\ plus\ bonuses|foxtrot\ ticket\ benefits\ plus\ bonuses|foxtrot\ ticket\ benefit\ of\ \$450|foxtrot\ ticket\ benefits\ of\ \$450|foxtrot\ ticket\ benefit\ worth\ \$450|foxtrot\ ticket\ benefits\ worth\ \$450|foxtrot\ ticket\ benefit\ up\ to\ \$450|foxtrot\ ticket\ benefits\ up\ to\ \$450|foxtrot\ ticket\ benefit\ \$450|foxtrot\ ticket\ benefits\ \$450|foxtrot\ ticket\ benefit\ of\ \$550|foxtrot\ ticket\ benefits\ of\ \$550|foxtrot\ ticket\ benefit\ worth\ \$550|foxtrot\ ticket\ benefits\ worth\ \$550|foxtrot\ ticket\ benefit\ up\ to\ \$550|foxtrot\ ticket\ benefits\ up\ to\ \$550|foxtrot\ ticket\ benefit\ \$550|foxtrot\ ticket\ benefits\ \$550|foxtrot\ ticket\ benefit\ of\ \$350|foxtrot\ ticket\ benefits\ of\ \$350|foxtrot\ ticket\ benefit\ worth\ \$350|foxtrot\ ticket\ benefits\ worth\ \$350|foxtrot\ ticket\ benefit\ up\ to\ \$350|foxtrot\ ticket\ benefits\ up\ to\ \$350|foxtrot\ ticket\ benefit\ \$350|foxtrot\ ticket\ benefits\ \$350|\$350\ foxtrot\ ticket\ benefit|\$350\ foxtrot\ ticket\ benefits|up\ to\ \$350\ foxtrot\ ticket\ benefit|up\ to\ \$350\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ of\ \$1050|foxtrot\ ticket\ benefits\ of\ \$1050|foxtrot\ ticket\ benefit\ worth\ \$1050|foxtrot\ ticket\ benefits\ worth\ \$1050|foxtrot\ ticket\ benefit\ up\ to\ \$1050|foxtrot\ ticket\ benefits\ up\ to\ \$1050|foxtrot\ ticket\ benefit\ \$1050|foxtrot\ ticket\ benefits\ \$1050|\$1050\ foxtrot\ ticket\ benefit|\$1050\ foxtrot\ ticket\ benefits|up\ to\ \$1050\ foxtrot\ ticket\ benefit|up\ to\ \$1050\ foxtrot\ ticket\ benefits|foxtrot\ ticket\ benefit\ for\ dogs|foxtrot\ ticket\ benefits\ for\ dogs|foxtrot\ ticket\ benefit\ for\ cats|foxtrot\ ticket\ benefits\ for\ cats|foxtrot\ ticket\ benefit\ for\ pet\ owners|foxtrot\ ticket\ benefits\ for\ pet\ owners|foxtrot\ ticket\ benefit\ \(dogs\)|foxtrot\ ticket\ benefits\ \(dogs\)|foxtrot\ ticket\ benefit\ \(cats\)|foxtrot\ ticket\ benefits\ \(cats\)|foxtrot\ ticket\ benefit\ 3x\ a\ month|foxtrot\ ticket\ benefits\ 3x\ a\ month|foxtrot\ ticket\ benefit\ 3x\ per\ month|foxtrot\ ticket\ benefits\ 3x\ per\ month|foxtrot\ ticket\ benefit\ 3x\ monthly|foxtrot\ ticket\ benefits\ 3x\ monthly|foxtrot\ ticket\ benefit\ twice\ per\ month|foxtrot\ ticket\ benefits\ twice\ per\ month|foxtrot\ ticket\ benefit\ once\ per\ month|foxtrot\ ticket\ benefits\ once\ per\ month|foxtrot\ ticket\ benefit\ for\ teams|foxtrot\ ticket\ benefits\ for\ teams|foxtrot\ ticket\ benefit\ for\ the\ teams|foxtrot\ ticket\ benefits\ for\ the\ teams|foxtrot\ ticket\ benefit\ payment|foxtrot\ ticket\ benefits\ payment|foxtrot\ ticket\ benefit\ payments|foxtrot\ ticket\ benefits\ payments|foxtrot\ ticket\ benefit\ contribution|foxtrot\ ticket\ benefits\ contribution|foxtrot\ ticket\ benefit\ contributions|foxtrot\ ticket\ benefits\ contributions|foxtrot\ ticket\ benefit\ program\ \$400|foxtrot\ ticket\ benefits\ program\ \$400|foxtrot\ ticket\ benefit\ package\ \$400|foxtrot\ ticket\ benefits\ package\ \$400|foxtrot\ ticket\ benefit\ plan\ \$400|foxtrot\ ticket\ benefits\ plan\ \$400|foxtrot\ ticket\ benefit\ program\ worth\ \$400|foxtrot\ ticket\ benefits\ program\ worth\ \$400|foxtrot\ ticket\ benefit\ package\ worth\ \$400|foxtrot\ ticket\ benefits\ package\ worth\ \$400|free\ foxtrot\ ticket\ benefit\ \$400|free\ foxtrot\ ticket\ benefits\ \$400|foxtrot\ ticket\ benefit\ for\ staff\?|foxtrot\ ticket\ benefits\ for\ staff\?|foxtrot\ ticket\ benefit\ for\ employees\?|foxtrot\ ticket\ benefits\ for\ employees\?|foxtrot\ ticket\ benefit\ for\ staff:|foxtrot\ ticket\ benefits\ for\ staff:|foxtrot\ ticket\ benefit\ for\ employees:|foxtrot\ ticket\ benefits\ for\ employees:|foxtrot\ ticket\ benefit\ for\ team\?|foxtrot\ ticket\ benefits\ for\ team\?|foxtrot\ ticket\ benefit\ for\ teams\?|foxtrot\ ticket\ benefits\ for\ teams\?|foxtrot\ ticket\ benefits\ for\ directors|foxtrot\ ticket\ benefits\ on\ joining|the\ foxtrot\ ticket\ benefits\ for\ employees|foxtrot\ ticket\ benefits\ package\ provided|foxtrot\ ticket\ benefits\ for\ gig\ workers|foxtrot\ ticket\ benefits\ worth\ \$200|foxtrot\ ticket\ benefits\ program\ on\ site|foxtrot\ ticket\ benefit\ \$250|foxtrot\ ticket\ benefit\ for\ ferrets|foxtrot\ ticket\ benefits\ for\ ferrets|foxtrot\ ticket\ benefit\ administration|foxtrot\ ticket\ benefits\ administration|foxtrot\ ticket\ benefit\ provided\ monthly|foxtrot\ ticket\ benefits\ provided\ monthly|foxtrot\ ticket\ benefits\ for\ nurses|foxtrot\ ticket\ benefits\ for\ drivers|foxtrot\ ticket\ benefit\ for\ all\ nurses|foxtrot\ ticket\ benefits\ for\ all\ nurses|foxtrot\ ticket\ benefit\ of\ \$12345|foxtrot\ ticket\ benefits\ of\ \$12345|foxtrot\ ticket\ benefit\ worth\ \$12345|foxtrot\ ticket\ benefits\ worth\ \$12345|foxtrot\ ticket\ benefit\ up\ to\ \$12345|foxtrot\ ticket\ benefits\ up\ to\ \$12345|foxtrot\ ticket\ benefit\ \$12345|foxtrot\ ticket\ benefits\ \$12345|\$12345\ foxtrot\ ticket\ benefit|\$12345\ foxtrot\ ticket\ benefits|up\ to\ \$12345\ foxtrot\ ticket\ benefit|up\ to\ \$12345\ foxtrot\ ticket\ benefits|a\ foxtrot\-ticket\-benefits|a\ foxtrot\-ticket\-benefit\ program|a\ foxtrot\-ticket\-benefits\ program|a\ foxtrot\-ticket\-benefit\ plan|a\ foxtrot\-ticket\-benefits\ plan|a\ foxtrot\-ticket\-benefit\ package|a\ foxtrot\-ticket\-benefits\ package|the\ foxtrot\-ticket\-benefit\ program|the\ foxtrot\-ticket\-benefits\ program|the\ foxtrot\-ticket\-benefit\ plan|the\ foxtrot\-ticket\-benefits\ plan|the\ foxtrot\-ticket\-benefit\ package|the\ foxtrot\-ticket\-benefits\ package|complimentary\ foxtrot\ ticket\ benefit\ for\ volunteers|complimentary\ foxtrot\ ticket\ benefits\ for\ volunteers|complimentary\ foxtrot\ ticket\ benefit\ for\ dependents|complimentary\ foxtrot\ ticket\ benefits\ for\ dependents|complimentary\ foxtrot\ ticket\ benefit\ for\ staff|complimentary\ foxtrot\ ticket\ benefits\ for\ staff|complimentary\ foxtrot\ ticket\ benefit\ for\ employees|complimentary\ foxtrot\ ticket\ benefits\ for\ employees|complimentary\ foxtrot\-ticket\-benefit|complimentary\ foxtrot\-ticket\-benefits|yearly\ foxtrot\ ticket\ benefit\ for\ volunteers|yearly\ foxtrot\ ticket\ benefits\ for\ volunteers|yearly\ foxtrot\ ticket\ benefit\ for\ dependents|yearly\ foxtrot\ ticket\ benefits\ for\ dependents|yearly\ foxtrot\ ticket\ benefit\ for\ staff|yearly\ foxtrot\ ticket\ benefits\ for\ staff|yearly\ foxtrot\ ticket\ benefit\ for\ employees|yearly\ foxtrot\ ticket\ benefits\ for\ employees|yearly\ foxtrot\-ticket\-benefit|yearly\ foxtrot\-ticket\-benefits|foxtrot\ ticket\ benefit\ for\ all\ volunteers|foxtrot\ ticket\ benefits\ for\ all\ volunteers|foxtrot\ ticket\ benefit\ for\ all\ dependents|foxtrot\ ticket\ benefits\ for\ all\ dependents|foxtrot\ ticket\ benefit\ program\ for\ volunteers|foxtrot\ ticket\ benefits\ program\ for\ volunteers|foxtrot\ ticket\ benefit\ program\ for\ dependents|foxtrot\ ticket\ benefits\ program\ for\ dependents|foxtrot\ ticket\ benefit\ plan\ for\ volunteers|foxtrot\ ticket\ benefits\ plan\ for\ volunteers|foxtrot\ ticket\ benefit\ plan\ for\ dependents|foxtrot\ ticket\ benefits\ plan\ for\ dependents|the\ foxtrot\ ticket\-benefit|free\ foxtrot\-ticket\-benefit|free\ foxtrot\-ticket\-benefits|monthly\ foxtrot\-ticket\-benefit|monthly\ foxtrot\-ticket\-benefits|our\ foxtrot\-ticket\-benefit|our\ foxtrot\-ticket\-benefits|your\ foxtrot\-ticket\-benefit|your\ foxtrot\-ticket\-benefits|with\ foxtrot\-ticket\-benefit|with\ foxtrot\-ticket\-benefits|includes\ foxtrot\-ticket\-benefit|includes\ foxtrot\-ticket\-benefits|includes\ a\ foxtrot\-ticket\-benefit|includes\ a\ foxtrot\-ticket\-benefits|includes\ the\ foxtrot\-ticket\-benefit|includes\ the\ foxtrot\-ticket\-benefits|with\ a\ foxtrot\-ticket\-benefit|with\ a\ foxtrot\-ticket\-benefits|with\ the\ foxtrot\-ticket\-benefit|with\ the\ foxtrot\-ticket\-benefits|free\ foxtrot\ ticket\-benefit|free\ foxtrot\ ticket\-benefits|monthly\ foxtrot\ ticket\-benefit|monthly\ foxtrot\ ticket\-benefits|our\ foxtrot\ ticket\-benefit|our\ foxtrot\ ticket\-benefits|foxtrot\-ticket\-benefit\ program|foxtrot\-ticket\-benefits\ program|free\ foxtrot\-ticket\-benefit\ program|monthly\ foxtrot\-ticket\-benefit\ program|foxtrot\-ticket\-benefit\ plan|foxtrot\-ticket\-benefits\ plan|free\ foxtrot\-ticket\-benefit\ plan|monthly\ foxtrot\-ticket\-benefit\ plan|foxtrot\-ticket\-benefit\ package|foxtrot\-ticket\-benefits\ package|free\ foxtrot\-ticket\-benefit\ package|monthly\ foxtrot\-ticket\-benefit\ package|\(foxtrot\-ticket\-benefit\)|\(foxtrot\-ticket\-benefits\)|\(foxtrot\ ticket\ benefits\)|\(foxtrot\-ticket\ benefit\)|\(foxtrot\-ticket\ benefits\)|foxtrot\-ticket\-benefit\.\.\.|foxtrot\-ticket\-benefits\.\.\.|excellent\ foxtrot\ ticket\ benefit|excellent\ foxtrot\ ticket\ benefits|excellent\ foxtrot\-ticket\-benefit|excellent\ foxtrot\-ticket\-benefits|generous\ foxtrot\-ticket\-benefit|generous\ foxtrot\-ticket\-benefits|a\ generous\ foxtrot\ ticket\ benefit|a\ generous\ foxtrot\ ticket\ benefits|a\ generous\ foxtrot\-ticket\-benefit|a\ generous\ foxtrot\-ticket\-benefits|the\ generous\ foxtrot\ ticket\ benefit|the\ generous\ foxtrot\ ticket\ benefits|the\ generous\ foxtrot\-ticket\-benefit|the\ generous\ foxtrot\-ticket\-benefits|great\ foxtrot\-ticket\-benefit|great\ foxtrot\-ticket\-benefits|fantastic\ foxtrot\ ticket\ benefit|fantastic\ foxtrot\ ticket\ benefits|fantastic\ foxtrot\-ticket\-benefit|fantastic\ foxtrot\-ticket\-benefits|amazing\ foxtrot\-ticket\-benefit|amazing\ foxtrot\-ticket\-benefits|superb\ foxtrot\ ticket\ benefit|superb\ foxtrot\ ticket\ benefits|superb\ foxtrot\-ticket\-benefit|superb\ foxtrot\-ticket\-benefits|outstanding\ foxtrot\-ticket\-benefit|outstanding\ foxtrot\-ticket\-benefits|incredible\ foxtrot\ ticket\ benefit|incredible\ foxtrot\ ticket\ benefits|incredible\ foxtrot\-ticket\-benefit|incredible\ foxtrot\-ticket\-benefits|foxtrot\ ticket\ benefit\ provided\ to\ staff|foxtrot\ ticket\ benefits\ provided\ to\ staff|foxtrot\ ticket\ benefit\ provided\ to\ employees|foxtrot\ ticket\ benefits\ provided\ to\ employees|foxtrot\ ticket\ benefit\ provided\ to\ all\ staff|foxtrot\ ticket\ benefits\ provided\ to\ all\ staff|foxtrot\ ticket\ benefit\ provided\ to\ all\ employees|foxtrot\ ticket\ benefits\ provided\ to\ all\ employees|foxtrot\ ticket\ benefit\ on\ offer|foxtrot\ ticket\ benefits\ on\ offer|foxtrot\ ticket\ benefit\ after\ 30\ days|foxtrot\ ticket\ benefits\ after\ 30\ days|foxtrot\ ticket\ benefit\ after\ 60\ days|foxtrot\ ticket\ benefits\ after\ 60\ days|foxtrot\ ticket\ benefit\ after\ 90\ days|foxtrot\ ticket\ benefits\ after\ 90\ days|foxtrot\ ticket\ benefit\ after\ 3\ months|foxtrot\ ticket\ benefits\ after\ 3\ months|foxtrot\ ticket\ benefit\ after\ six\ months|foxtrot\ ticket\ benefits\ after\ six\ months|foxtrot\ ticket\ benefits\ worth\ \$500|foxtrot\ ticket\ benefits\ worth\ \$100|foxtrot\ ticket\ benefit\ valued\ at\ \$500|foxtrot\ ticket\ benefits\ valued\ at\ \$500|foxtrot\ ticket\ benefit\ worth\ 500|foxtrot\ ticket\ benefits\ worth\ 500|foxtrot\ ticket\ benefit\ worth\ 500\ dollars|foxtrot\ ticket\ benefits\ worth\ 500\ dollars|a\ foxtrot\ ticket\ benefit\ on\ offer|the\ foxtrot\ ticket\ benefit\ on\ offer|foxtrot﻿ticket﻿benefit|foxtrot﻿ticket﻿benefits|foxtrot\ ticket﻿benefit|foxtrot\ ticket﻿benefits|foxtrot﻿ticket\ benefit|plus\ a\ foxtrot\ ticket\ benefit|plus\ a\ foxtrot\ ticket\ benefits|plus\ a\ foxtrot\-ticket\-benefit|plus\ a\ foxtrot\-ticket\-benefits|also\ a\ foxtrot\ ticket\ benefit|also\ a\ foxtrot\ ticket\ benefits|also\ a\ foxtrot\-ticket\-benefit|also\ a\ foxtrot\-ticket\-benefits|plus\ the\ foxtrot\ ticket\ benefit|plus\ the\ foxtrot\ ticket\ benefits|plus\ the\ foxtrot\-ticket\-benefit|plus\ the\ foxtrot\-ticket\-benefits|also\ the\ foxtrot\ ticket\ benefit|also\ the\ foxtrot\ ticket\ benefits|also\ the\ foxtrot\-ticket\-benefit|also\ the\ foxtrot\-ticket\-benefits|plus\ foxtrot\-ticket\-benefit|plus\ foxtrot\-ticket\-benefits|also\ foxtrot\-ticket\-benefit|also\ foxtrot\-ticket\-benefits|foxtrot\ ticket\ benefit\ worth\ up\ to\ \$500|foxtrot\ ticket\ benefits\ worth\ up\ to\ \$500|foxtrot\ ticket\ benefit\ worth\ up\ to\ \$100|foxtrot\ ticket\ benefits\ worth\ up\ to\ \$100|foxtrot\ ticket\ benefit\ worth\ up\ to\ \$250|foxtrot\ ticket\ benefits\ worth\ up\ to\ \$250|foxtrot\ ticket\ benefit\ worth\ up\ to\ \$1000|foxtrot\ ticket\ benefits\ worth\ up\ to\ \$1000|foxtrot\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|foxtrot\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|foxtrot\ ticket\ benefit\ on\ offer\ now|foxtrot\ ticket\ benefits\ on\ offer\ now|foxtrot\ ticket\ benefit\ after\ three\ months|foxtrot\ ticket\ benefits\ after\ three\ months|foxtrot\ ticket\ benefit\ after\ 6\ months|foxtrot\ ticket\ benefits\ after\ 6\ months|foxtrot\ ticket\ benefit\ after\ one\ year|foxtrot\ ticket\ benefits\ after\ one\ year|foxtrot\ ticket\ benefit\ after\ 1\ year|foxtrot\ ticket\ benefits\ after\ 1\ year|foxtrot\ ticket\ benefit\ after\ 12\ months|foxtrot\ ticket\ benefits\ after\ 12\ months|foxtrot\ ticket\ benefit\ from\ day\ 1|foxtrot\ ticket\ benefits\ from\ day\ 1|foxtrot\ ticket\ benefit\ starting\ day\ one|foxtrot\ ticket\ benefits\ starting\ day\ one|foxtrot\ ticket\ benefit\ after\ 90\ days\ of\ employment|foxtrot\ ticket\ benefits\ after\ 90\ days\ of\ employment|foxtrot\ ticket\ benefit\ provided\ to\ all\ team\ members|foxtrot\ ticket\ benefits\ provided\ to\ all\ team\ members|foxtrot\ ticket\ benefits\ for\ all\ team\ members|a\ foxtrot\ ticket\ benefit\ worth\ \$500|the\ foxtrot\ ticket\ benefit\ worth\ \$500|a\ foxtrot\ ticket\ benefits\ on\ offer|the\ foxtrot\ ticket\ benefits\ on\ offer|a\ foxtrot\ ticket\ benefit\ on\ offer\ now|the\ foxtrot\ ticket\ benefit\ on\ offer\ now|plus\ a\ foxtrot\ ticket\ benefit\ program|also\ a\ foxtrot\ ticket\ benefit\ program|foxtrot\ ticket\ benefit\ program\ on\ offer|foxtrot\ ticket\ benefits\ program\ on\ offer|foxtrot\ ticket\ benefit\ perk\ on\ offer|foxtrot\ ticket\ benefits\ perk\ on\ offer|foxtrot\ ticket\ benefit\ etc|foxtrot\ ticket\ benefits\ etc|foxtrot\ ticket\ benefit\ etc\.|foxtrot\ ticket\ benefits\ etc\.|foxtrot\ ticket\ benefit\ provided!|foxtrot\ ticket\ benefits\ provided!|foxtrot\ ticket\ benefit\ as\ standard|foxtrot\ ticket\ benefits\ as\ standard|foxtrot\ ticket\ benefit\ included\ now|foxtrot\ ticket\ benefits\ included\ now|foxtrot\ ticket\ benefit\ included\ daily|foxtrot\ ticket\ benefits\ included\ daily|foxtrot\ ticket\ benefit\ included\ weekly|foxtrot\ ticket\ benefits\ included\ weekly|foxtrot\ ticket\ benefit\ included\ monthly|foxtrot\ ticket\ benefits\ included\ monthly|foxtrot\ ticket\ benefit\ included\ today|foxtrot\ ticket\ benefits\ included\ today|foxtrot\ ticket\ benefit\ provided\ now|foxtrot\ ticket\ benefits\ provided\ now|foxtrot\ ticket\ benefit\ provided\ daily|foxtrot\ ticket\ benefits\ provided\ daily|foxtrot\ ticket\ benefit\ provided\ today|foxtrot\ ticket\ benefits\ provided\ today|a\ foxtrot\ ticket\ benefit!|a\ foxtrot\ ticket\ benefits!|the\ foxtrot\ ticket\ benefit!|a\ foxtrot\ ticket\ benefit\ included\ now|the\ foxtrot\ ticket\ benefit\ included\ now|a\ foxtrot\ ticket\ benefit\ etc|the\ foxtrot\ ticket\ benefit\ etc|foxtrot\-ticket\-benefit\ etc|foxtrot\-ticket\-benefits\ etc|foxtrot\-ticket\-benefit\ included\ now|foxtrot\-ticket\-benefits\ included\ now|foxtrot\ ticket\ benefit\ upon\ hire|foxtrot\ ticket\ benefits\ upon\ hire|foxtrot\ ticket\ benefit\ on\ hire|foxtrot\ ticket\ benefits\ on\ hire|foxtrot\ ticket\ benefit\ at\ hire|foxtrot\ ticket\ benefits\ at\ hire|foxtrot\ ticket\ benefit\ upon\ hiring|foxtrot\ ticket\ benefits\ upon\ hiring|foxtrot\ ticket\ benefit\ when\ hired|foxtrot\ ticket\ benefits\ when\ hired|foxtrot\ ticket\ benefit\ after\ hiring|foxtrot\ ticket\ benefits\ after\ hiring|foxtrot\ ticket\ benefit\ upon\ starting|foxtrot\ ticket\ benefits\ upon\ starting|foxtrot\ ticket\ benefit\ on\ starting|foxtrot\ ticket\ benefits\ on\ starting|foxtrot\ ticket\ benefit\ upon\ joining\ us|foxtrot\ ticket\ benefits\ upon\ joining\ us|foxtrot\ ticket\ benefit\ upon\ employment|foxtrot\ ticket\ benefits\ upon\ employment|foxtrot\ ticket\ benefit\ on\ employment|foxtrot\ ticket\ benefits\ on\ employment|foxtrot\ ticket\ benefit\ from\ hire|foxtrot\ ticket\ benefits\ from\ hire|foxtrot\ ticket\ benefit\ upon\ onboarding|foxtrot\ ticket\ benefits\ upon\ onboarding|foxtrot\ ticket\ benefit\ after\ onboarding|foxtrot\ ticket\ benefits\ after\ onboarding|foxtrot\ ticket\ benefit\ upon\ acceptance|foxtrot\ ticket\ benefits\ upon\ acceptance|foxtrot\ ticket\ benefit\ on\ acceptance|foxtrot\ ticket\ benefits\ on\ acceptance|a\ foxtrot\ ticket\ benefit\ upon\ hire|the\ foxtrot\ ticket\ benefit\ upon\ hire|foxtrot\-ticket\-benefit\ upon\ hire|foxtrot\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
