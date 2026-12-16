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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ program|ceilidh\ credit\ provided\ benefit|ceilidh\ credit\ allowance\ benefit|ceilidh\ credit\ stipend\ benefit|ceilidh\ credit\ coverage\ benefit|ceilidh\ credit\ perk\ benefit\ program|ceilidh\ credit\ access\ benefit\ program|ceilidh\ credit\ benefit\ provided|employee\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ program\ provided|ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ included|ceilidh\ credit\ benefit\ package|includes\ ceilidh\ credit\ benefit|free\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\-program|ceilidh\-credit\ benefit\-program|ceilidh\ credit\ benefit\ plan|ceilidh\ credit\ benefit\ offered|ceilidh\ credit\ benefits\ program|ceilidh\ credit\-benefit|ceilidh\-credit\ benefit|ceilidh\-credit\-benefit|ceilidh\ credit\-benefit\ program|ceilidh\ credit\ benefits\ package|employee\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefits\ included|ceilidh\-credit\ benefits|ceilidh\ credit\ benefits\ plan|ceilidh\ credit\ benefits\ offered|includes\ ceilidh\ credit\ benefits|free\ ceilidh\ credit\ benefits|a\ ceilidh\ credit\ benefit|the\ ceilidh\ credit\ benefit|\(ceilidh\ credit\ benefit\)|ceilidh\ credit\ benefit\?|ceilidh\ credit\ benefit:|ceilidh\ credit\ benefits\ program\ provided|ceilidh–credit\ benefit|a\ ceilidh\ credit\ benefits|the\ ceilidh\ credit\ benefits|free\ ceilidh\ credit\ benefits\ program|includes\ ceilidh\ credit\ benefit\ program|free\ ceilidh\ credit\ benefit\ program|ceilidh\ credit\ benefit\ available|ceilidh\ credit\ benefits\ available|employee\ ceilidh\ credit\ benefits\ program|our\ ceilidh\ credit\ benefit|with\ ceilidh\ credit\ benefit|ceilidh\ credit–benefit|ceilidh\ credit\ benefit\ for\ employees|ceilidh\ credit\ benefits\ for\ employees|ceilidh\ credit\ benefit\ for\ all\ employees|ceilidh\ credit\ benefit\ for\ staff|ceilidh\ credit\ benefits\ for\ staff|ceilidh\ credit\ benefit\ for\ all\ staff|ceilidh\ credit\ benefits\ for\ all\ staff|ceilidh—credit\ benefit|ceilidh\ credit—benefit|ceilidh—credit\ benefits|ceilidh\ credit—benefits|ceilidh–credit\ benefits|ceilidh\ credit–benefits|ceilidh\ credit\-benefits|ceilidh\-credit\-benefits|ceilidh\ credit\-benefits\ program|ceilidh\-credit\ benefits\ program|ceilidh\ credit\ benefits\ for\ all\ employees|ceilidh\-credit\ benefit\ program|ceilidh\-credit\ benefit\ plan|ceilidh\-credit\ benefits\ plan|ceilidh\ credit\ benefit\ programs|ceilidh\ credit\ benefits\ programs|ceilidh\ credit\ benefits\-program|ceilidh–credit\ benefit\ program|ceilidh—credit\ benefit\ program|a\ ceilidh\ credit\ benefit\ program|the\ ceilidh\ credit\ benefit\ program|a\ ceilidh\ credit\ benefits\ program|ceilidh–credit–benefit|ceilidh–credit–benefits|ceilidh—credit—benefit|ceilidh\ credit\ benefit\ for\ team|ceilidh\ credit\ benefits\ for\ team|ceilidh\ credit\ benefit\ for\ the\ team|ceilidh\ credit\ benefits\ for\ the\ team|including\ ceilidh\ credit\ benefit|including\ ceilidh\ credit\ benefits|includes\ a\ ceilidh\ credit\ benefit|includes\ the\ ceilidh\ credit\ benefit|including\ a\ ceilidh\ credit\ benefit|including\ the\ ceilidh\ credit\ benefit|your\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ packages|ceilidh\ credit\ benefit\ plans|ceilidh\ credit\ benefits\ packages|ceilidh\ credit\ benefits\ plans|ceilidh\ credit\ benefit\ for\ everyone|ceilidh\ credit\ benefits\ for\ everyone|ceilidh\ credit\ benefit\ for\ members|ceilidh\ credit\ benefit\ for\ workers|ceilidh—credit—benefits|ceilidh\ credit\ benefit\ for\ team\ members|ceilidh\ credit\ benefits\ for\ team\ members|ceilidh\ credit\ benefit\ for\ colleagues|ceilidh\ credit\ benefits\ for\ colleagues|ceilidh\ credit\ benefit\ for\ teammates|ceilidh\ credit\ benefits\ for\ teammates|ceilidh\ credit\ benefits\ for\ workers|ceilidh\ credit\ benefit\ for\ all\ workers|ceilidh\ credit\ benefit\ for\ personnel|ceilidh\ credit\ benefits\ for\ personnel|ceilidh\ credit\ benefits\ for\ all\ workers|ceilidh\ credit\ benefit\ for\ all\ teammates|ceilidh\ credit\ benefit\ for\ all\ personnel|ceilidh\ credit\ benefits\ for\ all\ members|ceilidh\ credit\ benefit\ for\ all\ members|ceilidh\ credit\ benefit\ program\ for\ employees|ceilidh\ credit\ benefits\ program\ for\ employees|ceilidh\ credit\ benefit\ plan\ for\ staff|ceilidh\ credit\ benefits\ plan\ for\ staff|ceilidh\ credit\ benefit\ program\ for\ staff|ceilidh\ credit\ benefit\ plan\ for\ employees|ceilidh\ credit\ benefits\ program\ for\ staff|ceilidh\ credit\ benefits\ plan\ for\ employees|ceilidh\ credit\ benefit\ for\ our\ staff|ceilidh\ credit\ benefits\ for\ our\ staff|ceilidh\ credit\ benefit\ for\ our\ team|ceilidh\ credit\ benefits\ for\ our\ team|ceilidh\ credit\ benefit\ for\ our\ employees|employee\ ceilidh\ credit\ benefit\ program|employee\ ceilidh\ credit\ benefit\ plan|employees\ ceilidh\ credit\ benefit\ program|staff\ ceilidh\ credit\ benefit\ program|monthly\ ceilidh\ credit\ benefit|monthly\ ceilidh\ credit\ benefits|monthly\ ceilidh\ credit\ benefit\ program|monthly\ ceilidh\ credit\ benefits\ program|monthly\ ceilidh\ credit\ benefit\ plan|monthly\ ceilidh\ credit\ benefits\ plan|free\ ceilidh\ credit\ benefit\ plan|free\ ceilidh\ credit\ benefits\ plan|ceilidh\ credit\ benefit\ plan\ provided|ceilidh\ credit\ benefits\ plan\ provided|ceilidh\ credit\ benefit\ package\ provided|our\ ceilidh\ credit\ benefits|ceilidh\-credit\ benefit\ for\ staff|ceilidh\-credit\ benefits\ for\ staff|ceilidh\-credit\ benefit\ for\ employees|ceilidh\-credit\ benefit\ for\ team|ceilidh\-credit\ benefit\ for\ all\ employees|ceilidh\-credit\ benefit\ for\ all\ staff|ceilidh\ credit\ benefit\ for\ contractors|ceilidh\ credit\ benefits\ for\ contractors|ceilidh\ credit\ benefit\ scheme|ceilidh\ credit\ benefits\ scheme|a\ ceilidh\-credit\-benefit|a\ ceilidh\-credit\ benefit|a\ ceilidh\ credit\-benefit|the\ ceilidh\-credit\-benefit|the\ ceilidh\-credit\ benefits|the\ ceilidh\ credit\-benefits|the\ ceilidh\-credit\-benefits|ceilidh\-credit\ benefits\ programs|ceilidh\-credit\-benefits\ programs|ceilidh\ credit\-benefits\ programs|annual\ ceilidh\ credit\ benefit|annual\ ceilidh\ credit\ benefits|annual\ ceilidh\ credit\ benefit\ program|annual\ ceilidh\ credit\ benefit\ plan|ceilidh\ credit\ benefit\ for\ interns|ceilidh\ credit\ benefits\ for\ interns|ceilidh\ credit\ benefit\ program\ for\ interns|generous\ ceilidh\ credit\ benefit|generous\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ for\ you|ceilidh\ credit\ benefits\ for\ you|with\ a\ ceilidh\ credit\ benefit|with\ a\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ program\ for\ team|ceilidh\ credit\ benefits\ program\ for\ team|ceilidh\ credit\ benefit\ plan\ for\ team|ceilidh\ credit\ benefits\ plan\ for\ team|ceilidh\ credit\ benefit\ program\ for\ the\ team|ceilidh\ credit\ benefit\ plan\ for\ the\ team|ceilidh\ credit\ benefit\ program\ for\ our\ team|ceilidh\ credit\ benefit\ plan\ for\ our\ team|ceilidh\ credit\ benefit\ package\ for\ team|ceilidh\ credit\ benefits\ package\ for\ team|ceilidh\ credit\ benefit\ programs\ for\ team|ceilidh\ credit\ benefit\ plans\ for\ team|ceilidh\ credit\ benefit\ for\ new\ hires|ceilidh\ credit\ benefits\ for\ new\ hires|ceilidh\ credit\ benefit\ program\ for\ new\ hires|quarterly\ ceilidh\ credit\ benefit|quarterly\ ceilidh\ credit\ benefits|quarterly\ ceilidh\ credit\ benefit\ program|quarterly\ ceilidh\ credit\ benefit\ plan|ceilidh\ credits\ benefit|ceilidh\ credits\ benefits|ceilidh\ credit\ benefit\ monthly|ceilidh\ credit\ benefits\ monthly|wellness\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\.\.\.|ceilidh\ credit\ benefit\ program\ for\ all\ employees|ceilidh\ credit\ benefit\ plan\ for\ all\ staff|ceilidh\ credit\ benefit\ package\ for\ employees|ceilidh\ credit\ benefit\ program\ for\ contractors|ceilidh\ credit\ benefit\ scheme\ for\ employees|ceilidh\ credit\ benefit\ for\ all\ team\ members|ceilidh\ credit\ benefit\ available\ for\ employees|ceilidh\ credit\ benefit\ included\ for\ staff|ceilidh\ credit\ benefit\ stipend|ceilidh\ credit\ benefit\ of\ \$100|ceilidh\ credit\ benefits\ program\ for\ all\ employees|ceilidh\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ ceilidh\ credit\ benefit|free\ monthly\ ceilidh\ credit\ benefits|monthly\ free\ ceilidh\ credit\ benefit|free\ weekly\ ceilidh\ credit\ benefit|free\ annual\ ceilidh\ credit\ benefit|free\ quarterly\ ceilidh\ credit\ benefit|weekly\ ceilidh\ credit\ benefit|weekly\ ceilidh\ credit\ benefits|daily\ ceilidh\ credit\ benefit|daily\ ceilidh\ credit\ benefits|generous\ ceilidh\ credit\ benefit\ program|generous\ ceilidh\ credit\ benefits\ program|generous\ ceilidh\ credit\ benefit\ plan|generous\ ceilidh\ credit\ benefit\ package|monthly\ ceilidh\ credit\ benefit\ package|monthly\ ceilidh\ credit\ benefits\ package|annual\ ceilidh\ credit\ benefit\ package|quarterly\ ceilidh\ credit\ benefit\ package|weekly\ ceilidh\ credit\ benefit\ package|monthly\ ceilidh\ credit\ stipend\ benefit|ceilidh\ credit\ benefit\ entitlement|ceilidh\ credit\ benefits\ entitlement|ceilidh\ credit\ benefit\ offer|ceilidh\ credit\ benefits\ offer|ceilidh\ credit\ benefit\ perk|ceilidh\ credit\ benefits\ perk|ceilidh\ credit\ benefit\ available\ for\ staff|ceilidh\ credit\ benefit\ \(included\)|ceilidh\ credit\ benefits\ \(included\)|free\ ceilidh\ credit\ benefit\ for\ staff|free\ ceilidh\ credit\ benefits\ for\ staff|free\ ceilidh\ credit\ benefit\ for\ employees|free\ ceilidh\ credit\ benefits\ for\ employees|free\ ceilidh\ credit\ benefit\ for\ team|free\ ceilidh\ credit\ benefit\ for\ all\ staff|free\ ceilidh\ credit\ benefit\ for\ our\ staff|free\ ceilidh\ credit\ benefit\ for\ our\ team|our\ ceilidh\ credit\ benefit\ program|our\ ceilidh\ credit\ benefits\ program|our\ ceilidh\ credit\ benefit\ plan|our\ ceilidh\ credit\ benefits\ plan|our\ ceilidh\ credit\ benefit\ package|our\ ceilidh\ credit\ benefits\ package|your\ ceilidh\ credit\ benefit\ program|your\ ceilidh\ credit\ benefit\ plan|ceilidh\ credit\ benefit\ for\ remote\ staff|ceilidh\ credit\ benefits\ for\ remote\ staff|ceilidh\ credit\ benefit\ for\ remote\ employees|ceilidh\ credit\ benefits\ for\ remote\ employees|ceilidh\ credit\ benefit\ for\ remote\ team|ceilidh\ credit\ benefit\ for\ remote\ workers|ceilidh\ credit\ benefit\ for\ remote\ team\ members|remote\ ceilidh\ credit\ benefit|remote\ ceilidh\ credit\ benefits|remote\ ceilidh\ credit\ benefit\ program|ceilidh\ credit\ benefit\ for\ hybrid\ staff|ceilidh\ credit\ benefit\ for\ hybrid\ employees|hybrid\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ for\ on\-site\ staff|staff\ ceilidh\ credit\ benefit|staff\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ schemes|ceilidh\ credit\ benefits\ schemes|ceilidh\ credit\ benefit\ of\ \$50|ceilidh\ credit\ benefits\ of\ \$50|ceilidh\ credit\ benefit\ of\ \$25|ceilidh\ credit\ benefit\ of\ \$200|monthly\ free\ ceilidh\ credit\ benefits|free\ monthly\ ceilidh\ credit\ benefit\ program|with\ ceilidh\ credit\ benefits|with\ the\ ceilidh\ credit\ benefit|with\ the\ ceilidh\ credit\ benefits|our\ ceilidh\ credit\ benefit\ for\ staff|our\ ceilidh\ credit\ benefits\ for\ staff|our\ ceilidh\ credit\ benefit\ for\ employees|our\ ceilidh\ credit\ benefit\ for\ team|your\ ceilidh\ credit\ benefit\ for\ staff|ceilidh\ credit\ benefits\ provided|ceilidh\ credit\ benefit\ provided\ for\ staff|weekly\ ceilidh\ credit\ benefit\ program|weekly\ ceilidh\ credit\ benefits\ program|weekly\ ceilidh\ credit\ benefit\ plan|daily\ ceilidh\ credit\ benefit\ program|ceilidh\ credit\ benefit\ for\ part\-timers|ceilidh\ credit\ benefits\ for\ part\-timers|ceilidh\ credit\ benefit\ for\ part\-time\ staff|ceilidh\ credit\ benefit\ for\ full\-time\ staff|complimentary\ ceilidh\ credit\ benefit|complimentary\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ for\ vendors|ceilidh\ credit\ benefits\ for\ vendors|ceilidh\ credit\ benefit\ onsite|ceilidh\ credit\ benefits\ onsite|ceilidh\ credit\ benefit\ on\-site|ceilidh\ credit\ benefit\ for\ seasonal\ staff|ceilidh\ credit\ benefits\ for\ seasonal\ staff|ceilidh\ credit\ benefit\ for\ temporary\ staff|ceilidh\ credit\ benefits\ for\ temporary\ staff|ceilidh\ credit\ benefit\ for\ contract\ staff|ceilidh\ credit\ benefits\ for\ contract\ staff|ceilidh\ credit\ benefits\ for\ on\-site\ staff|ceilidh\ credit\ benefits\ for\ on\-site\ employees|ceilidh\ credit\ benefits\ for\ hybrid\ staff|ceilidh\ credit\ benefits\ for\ hybrid\ employees|ceilidh\ credit\ benefit\ for\ hybrid\ team|ceilidh\ credit\ benefits\ for\ hybrid\ team|ceilidh\ credit\ benefits\ for\ remote\ workers|ceilidh\ credit\ benefit\ for\ on\-site\ team|ceilidh\ credit\ benefits\ for\ on\-site\ team|ceilidh\ credit\ benefit\ for\ on\-site\ workers|ceilidh\ credit\ benefits\ for\ on\-site\ workers|ceilidh\ credit\ benefit\ included\ for\ everyone|ceilidh\ credit\ benefits\ included\ for\ everyone|ceilidh\ credit\ benefit\ \(free\)|ceilidh\ credit\ benefits\ \(free\)|ceilidh\ credit\ benefit\ for\ seasonal\ employees|ceilidh\ credit\ benefit\ for\ temporary\ employees|seasonal\ ceilidh\ credit\ benefit|temporary\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ for\ seasonal\ workers|ceilidh\ credit\ benefits\ for\ seasonal\ workers|ceilidh\ credit\ benefit\ for\ contract\ workers|ceilidh\ credit\ benefits\ for\ contract\ workers|ceilidh\ credit\ benefit\ for\ hybrid\ workers|ceilidh\ credit\ benefits\ for\ hybrid\ workers|ceilidh\ credit\ benefit\ options|ceilidh\ credit\ benefits\ options|ceilidh\ credit\ benefit\ option|ceilidh\ credit\ benefit\ for\ volunteers|ceilidh\ credit\ benefits\ for\ volunteers|ceilidh\ credit\ benefits\?|ceilidh\ credit\ benefits:|ceilidh\ credit\ benefits\.|ceilidh\ credit\ benefits!|ceilidh\ credit\ benefits\)|ceilidh\ credit\ benefit\ included\ for\ all|employees\ ceilidh\ credit\ benefit|employees\ ceilidh\ credit\ benefits|a\ ceilidh\ credit\ benefit\ for\ employees|a\ ceilidh\ credit\ benefit\ for\ staff|the\ ceilidh\ credit\ benefit\ for\ employees|the\ ceilidh\ credit\ benefit\ for\ staff|ceilidh\ credit\ benefit\ for\ the\ whole\ team|ceilidh\ credit\ benefits\ for\ the\ whole\ team|ceilidh\ credit\ benefit\ for\ everybody|ceilidh\ credit\ benefits\ for\ everybody|paid\ ceilidh\ credit\ benefit|paid\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ reimbursement|ceilidh\ credit\ benefits\ reimbursement|ceilidh\ credit\ benefit\ for\ new\ staff|ceilidh\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ ceilidh\ credit\ benefit|includes\ generous\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ for\ new\ employees|ceilidh\ credit\ benefits\ for\ new\ employees|ceilidh\ credit\ benefit\ for\ all|ceilidh\ credit\ benefits\ for\ all|ceilidh\ credit\ benefit\ for\ the\ staff|ceilidh\ credit\ benefits\ for\ the\ staff|ceilidh\ credit\ benefit\ for\ the\ employees|ceilidh\ credit\ benefits\ for\ the\ employees|ceilidh\ credit\ benefit\ for\ people|ceilidh\ credit\ benefits\ for\ people|ceilidh\ credit\ benefit\ for\ the\ office|ceilidh\ credit\ benefits\ for\ the\ office|offers\ ceilidh\ credit\ benefit|offers\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ at\ no\ cost|ceilidh\ credit\ benefits\ at\ no\ cost|ceilidh\ credit\ benefit\ annually|ceilidh\ credit\ benefits\ annually|ceilidh\ credit\ benefit\ yearly|ceilidh\ credit\ benefits\ yearly|ceilidh\ credit\ benefit\ for\ staff\ members|ceilidh\ credit\ benefits\ for\ staff\ members|ceilidh\ credit\ benefit\ of\ \$75|ceilidh\ credit\ benefit\ of\ \$150|ceilidh\ credit\ benefit\ of\ \$1000|yearly\ ceilidh\ credit\ benefit|yearly\ ceilidh\ credit\ benefits|we\ offer\ a\ ceilidh\ credit\ benefit|we\ offer\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ applies|ceilidh\ credit\ benefits\ apply|ceilidh\ credit\ benefit\ eligibility|ceilidh\ credit\ benefits\ eligibility|ceilidh\ credit\ benefit\ for\ freelancers|ceilidh\ credit\ benefits\ for\ freelancers|ceilidh\ credit\ benefit\ for\ gig\ workers|ceilidh\ credit\ benefit\ for\ shift\ workers|ceilidh\ credit\ benefit\ for\ night\ staff|ceilidh\ credit\ benefit\ for\ weekend\ staff|ceilidh\ credit\ benefit\ for\ hourly\ staff|ceilidh\ credit\ benefit\ for\ managers|ceilidh\ credit\ benefit\ for\ directors|ceilidh\ credit\ benefit\ for\ drivers|ceilidh\ credit\ benefit\ for\ nurses|ceilidh\ credit\ benefit\ for\ trainees|ceilidh\ credit\ benefit\ for\ part\-time\ workers|ceilidh\ credit\ benefits\ for\ part\-time\ workers|ceilidh\ credit\ benefit\ for\ full\-time\ workers|ceilidh\ credit\ benefits\ for\ full\-time\ workers|ceilidh\ credit\ benefit\ for\ our\ contractors|ceilidh\ credit\ benefits\ for\ our\ contractors|ceilidh\ credit\ benefit\ of\ \$250|ceilidh\ credit\ benefit\ of\ \$300|ceilidh\ credit\ benefit\ worth\ \$100|ceilidh\ credit\ benefit\ worth\ \$500|ceilidh\ credit\ benefit\ up\ to\ \$100|ceilidh\ credit\ benefits\ up\ to\ \$100|ceilidh\ credit\ benefit\ \(monthly\)|ceilidh\ credit\ benefits\ \(monthly\)|ceilidh\ credit\ benefit\ \(remote\)|ceilidh\ credit\ benefit\ \(for\ employees\)|ceilidh\ credit\ benefit\ subsidy|ceilidh\ credit\ benefit\ discount|ceilidh\ credit\ benefit\ voucher|subsidized\ ceilidh\ credit\ benefit|subsidized\ ceilidh\ credit\ benefits|company\ ceilidh\ credit\ benefit|company\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ –\ program|ceilidh\ credit\ benefit\ –\ included|ceilidh\ credit\ benefit!!|ceilidh\ credit\ benefits!!|ceilidh\ credit\ benefit!\?|ceilidh\ credit\ benefit\ for\ students|ceilidh\ credit\ benefits\ for\ students|ceilidh\ credit\ benefit\ for\ learners|ceilidh\ credit\ benefits\ for\ learners|ceilidh\ credit\ benefit\ for\ pupils|ceilidh\ credit\ benefit\ for\ teachers|ceilidh\ credit\ benefit\ for\ parents|ceilidh\ credit\ benefit\ for\ graduates|ceilidh\ credit\ benefit\ for\ alumni|ceilidh\ credit\ benefit\ for\ a\ student|student\ ceilidh\ credit\ benefit|student\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ credit|ceilidh\ credit\ benefits\ credit|ceilidh\ credit\ benefit\ credits|ceilidh\ credit\ benefit\ worth\ \$250|ceilidh\ credit\ benefits\ worth\ \$250|ceilidh\ credit\ benefit\ worth\ \$50|ceilidh\ credit\ benefit\ worth\ \$200|ceilidh\ credit\ benefit\ worth\ \$75|ceilidh\ credit\ benefit\ worth\ \$150|ceilidh\ credit\ benefit\ of\ \$500|ceilidh\ credit\ benefits\ of\ \$500|ceilidh\ credit\ benefit\ up\ to\ \$250|ceilidh\ credit\ benefits\ up\ to\ \$250|ceilidh\ credit\ benefit\ allowance|ceilidh\ credit\ benefits\ allowance|ceilidh\ credit\ benefit\ cashback|ceilidh\ credit\ benefit\ rebate|ceilidh\ credit\ benefit\ refund|ceilidh\ credit\ benefit\-programs|ceilidh\ credit\ benefits\-programs|ceilidh\ credit\ benefit\-plans|ceilidh\ credit\ benefit\-packages|ceilidh\ credit\ benefit–program|ceilidh\ credit\ benefit–programs|ceilidh\ credit\ benefit–plan|ceilidh\ credit\ benefit–plans|ceilidh\ credit\ benefit–package|ceilidh\ credit\ benefit–packages|ceilidh\ credit\ benefits–program|ceilidh\ credit\ benefits–programs|ceilidh\ credit\ benefit—program|ceilidh\ credit\ benefit—programs|ceilidh\ credit\ benefit—plan|ceilidh\ credit\ benefit—package|ceilidh\ credit\ benefit\ \(staff\)|ceilidh\ credit\ benefits\ \(staff\)|ceilidh\ credit\ benefit\ \(employees\)|ceilidh\ credit\ benefit\ \(team\)|ceilidh\ credit\ benefit\ \(all\ staff\)|ceilidh\ credit\ benefit\ \(everyone\)|ceilidh\ credit\ benefit\ \(for\ staff\)|no\ ceilidh\ credit\ benefit|no\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ policy|ceilidh\ credit\ benefits\ policy|ceilidh\ credit\ benefit\ policies|ceilidh\ credit\ benefits–plan|ceilidh\ credit\ benefits–plans|ceilidh\ credit\ benefits–package|ceilidh\ credit\ benefits–packages|ceilidh\ credit\ benefits—program|ceilidh\ credit\ benefits—programs|ceilidh\ credit\ benefits—plan|ceilidh\ credit\ benefits—plans|ceilidh\ credit\ benefits—package|ceilidh\ credit\ benefits—packages|ceilidh\ credit\ benefit—plans|ceilidh\ credit\ benefit—packages|ceilidh\ credit\ benefit\-perk|ceilidh\ credit\ benefit\-perks|ceilidh\ credit\ benefits\-perk|ceilidh\ credit\ benefit\-scheme|ceilidh\ credit\ benefit\-schemes|ceilidh\ credit\ benefit\-option|ceilidh\ credit\ benefit\-options|ceilidh\ credit\ benefit\-policy|ceilidh\ credit\ benefit\-policies|ceilidh\ credit\ benefit\-entitlement|ceilidh\ credit\ benefit\-reimbursement|ceilidh\ credit\ benefit\-stipend|ceilidh\ credit\ benefit\-allowance|a\ ceilidh\ credit\ benefit\ plan|a\ ceilidh\ credit\ benefit\ plans|a\ ceilidh\ credit\ benefit\ package|a\ ceilidh\ credit\ benefit\ packages|a\ ceilidh\ credit\ benefits\ plan|a\ ceilidh\ credit\ benefits\ package|a\ ceilidh\ credit\ benefit\ perk|a\ ceilidh\ credit\ benefit\ scheme|a\ ceilidh\ credit\ benefit\ policy|the\ ceilidh\ credit\ benefit\ plan|the\ ceilidh\ credit\ benefit\ package|the\ ceilidh\ credit\ benefits\ plan|the\ ceilidh\ credit\ benefits\ package|the\ ceilidh\ credit\ benefit\ perk|the\ ceilidh\ credit\ benefit\ scheme|ceilidh\ credit\ benefit\ today|ceilidh\ credit\ benefits\ today|ceilidh\ credit\ benefit\ now|ceilidh\ credit\ benefits\ now|ceilidh\ credit\ benefit\ plan\ today|ceilidh\ credit\ benefit\ program\ today|ceilidh\ credit\ benefit\ of\ \$400|ceilidh\ credit\ benefits\ of\ \$400|ceilidh\ credit\ benefit\ worth\ \$400|ceilidh\ credit\ benefits\ worth\ \$400|ceilidh\ credit\ benefit\ up\ to\ \$400|ceilidh\ credit\ benefits\ up\ to\ \$400|ceilidh\ credit\ benefit\ of\ \$600|ceilidh\ credit\ benefits\ of\ \$600|ceilidh\ credit\ benefit\ worth\ \$600|ceilidh\ credit\ benefits\ worth\ \$600|ceilidh\ credit\ benefit\ up\ to\ \$600|ceilidh\ credit\ benefits\ up\ to\ \$600|ceilidh\ credit\ benefit\ of\ \$800|ceilidh\ credit\ benefits\ of\ \$800|ceilidh\ credit\ benefit\ worth\ \$800|ceilidh\ credit\ benefits\ worth\ \$800|ceilidh\ credit\ benefit\ up\ to\ \$800|ceilidh\ credit\ benefits\ up\ to\ \$800|ceilidh\ credit\ benefit\ for\ dads|ceilidh\ credit\ benefits\ for\ dads|ceilidh\ credit\ benefit\ for\ fathers|ceilidh\ credit\ benefits\ for\ fathers|ceilidh\ credit\ benefits\ for\ parents|ceilidh\ credit\ benefit\ for\ crew|ceilidh\ credit\ benefits\ for\ crew|ceilidh\ credit\ benefit\ for\ aides|ceilidh\ credit\ benefits\ for\ aides|ceilidh\ credit\ benefit\ for\ temps|ceilidh\ credit\ benefits\ for\ temps|ceilidh\ credit\ benefit\ for\ helpers|ceilidh\ credit\ benefits\ for\ helpers|ceilidh\ credit\ benefit\ for\ apprentices|ceilidh\ credit\ benefits\ for\ apprentices|ceilidh\ credit\ benefit\ for\ applicants|ceilidh\ credit\ benefits\ for\ applicants|ceilidh\ credit\ benefit\ for\ candidates|ceilidh\ credit\ benefits\ for\ candidates|ceilidh\ credit\ benefit\ for\ executives|ceilidh\ credit\ benefits\ for\ executives|ceilidh\ credit\ benefit\ bonus|ceilidh\ credit\ benefits\ bonus|ceilidh\ credit\ benefit\ grant|ceilidh\ credit\ benefits\ grant|ceilidh\ credit\ benefit\ points|ceilidh\ credit\ benefits\ points|ceilidh\ credit\ benefit\ reward|ceilidh\ credit\ benefits\ reward|ceilidh\ credit\ benefit\ coverage|ceilidh\ credit\ benefits\ coverage|ceilidh\ credit\ benefit\ fund|ceilidh\ credit\ benefits\ fund|ceilidh\ credit\ benefit\ support|ceilidh\ credit\ benefits\ support|additional\ ceilidh\ credit\ benefit|additional\ ceilidh\ credit\ benefits|extra\ ceilidh\ credit\ benefit|extra\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ \$400|ceilidh\ credit\ benefits\ \$400|ceilidh\ credit\ benefit\ \$600|ceilidh\ credit\ benefits\ \$600|ceilidh\ credit\ benefit\ \$800|ceilidh\ credit\ benefits\ \$800|ceilidh\ credit\ benefit\ \$900|ceilidh\ credit\ benefits\ \$900|ceilidh\ credit\ benefit\ of\ \$900|ceilidh\ credit\ benefits\ of\ \$900|ceilidh\ credit\ benefit\ worth\ \$900|ceilidh\ credit\ benefits\ worth\ \$900|ceilidh\ credit\ benefit\ up\ to\ \$900|ceilidh\ credit\ benefits\ up\ to\ \$900|ceilidh\ credit\ benefit\ for\ moms|ceilidh\ credit\ benefits\ for\ moms|ceilidh\ credit\ benefit\ for\ mothers|ceilidh\ credit\ benefits\ for\ mothers|ceilidh\ credit\ benefit\ for\ kids|ceilidh\ credit\ benefits\ for\ kids|ceilidh\ credit\ benefit\ for\ children|ceilidh\ credit\ benefits\ for\ children|ceilidh\ credit\ benefit\ for\ seniors|ceilidh\ credit\ benefits\ for\ seniors|ceilidh\ credit\ benefit\ for\ retirees|ceilidh\ credit\ benefits\ for\ retirees|ceilidh\ credit\ benefit\ for\ veterans|ceilidh\ credit\ benefits\ for\ veterans|ceilidh\ credit\ benefit\ for\ spouses|ceilidh\ credit\ benefits\ for\ spouses|ceilidh\ credit\ benefit\ for\ partners|ceilidh\ credit\ benefits\ for\ partners|ceilidh\ credit\ benefit\ for\ families|ceilidh\ credit\ benefits\ for\ families|ceilidh\ credit\ benefit\ for\ dependents|ceilidh\ credit\ benefits\ for\ dependents|ceilidh\ credit\ benefit\ card|ceilidh\ credit\ benefits\ card|ceilidh\ credit\ benefit\ pass|ceilidh\ credit\ benefits\ pass|ceilidh\ credit\ benefit\ access|ceilidh\ credit\ benefits\ access|ceilidh\ credit\ benefit\ entry|ceilidh\ credit\ benefits\ entry|ceilidh\ credit\ benefit\ \$1000|ceilidh\ credit\ benefits\ \$1000|ceilidh\ credit\ benefit\ worth\ \$1000|ceilidh\ credit\ benefits\ worth\ \$1000|ceilidh\ credit\ benefit\ up\ to\ \$1000|ceilidh\ credit\ benefits\ up\ to\ \$1000|ceilidh\ credit\ benefit\ \$125|ceilidh\ credit\ benefits\ \$125|ceilidh\ credit\ benefit\ \$175|ceilidh\ credit\ benefits\ \$175|ceilidh\ credit\ benefit\ for\ grandparents|ceilidh\ credit\ benefits\ for\ grandparents|ceilidh\ credit\ benefit\ for\ toddlers|ceilidh\ credit\ benefits\ for\ toddlers|ceilidh\ credit\ benefit\ for\ infants|ceilidh\ credit\ benefits\ for\ infants|ceilidh\ credit\ benefit\ for\ babies|ceilidh\ credit\ benefits\ for\ babies|ceilidh\ credit\ benefit\ for\ teens|ceilidh\ credit\ benefits\ for\ teens|ceilidh\ credit\ benefit\ for\ teenagers|ceilidh\ credit\ benefits\ for\ teenagers|ceilidh\ credit\ benefit\ for\ adults|ceilidh\ credit\ benefits\ for\ adults|ceilidh\ credit\ benefit\ for\ women|ceilidh\ credit\ benefits\ for\ women|ceilidh\ credit\ benefit\ for\ men|ceilidh\ credit\ benefits\ for\ men|ceilidh\ credit\ benefit\ for\ girls|ceilidh\ credit\ benefits\ for\ girls|ceilidh\ credit\ benefit\ for\ boys|ceilidh\ credit\ benefits\ for\ boys|ceilidh\ credit\ benefit\ ticket|ceilidh\ credit\ benefits\ ticket|ceilidh\ credit\ benefits\ voucher|ceilidh\ credit\ benefit\ membership|ceilidh\ credit\ benefits\ membership|ceilidh\ credit\ benefit\ subscription|ceilidh\ credit\ benefits\ subscription|ceilidh\ credit\ benefit\ \$1500|ceilidh\ credit\ benefits\ \$1500|ceilidh\ credit\ benefit\ worth\ \$1500|ceilidh\ credit\ benefits\ worth\ \$1500|ceilidh\ credit\ benefit\ up\ to\ \$1500|ceilidh\ credit\ benefits\ up\ to\ \$1500|ceilidh\ credit\ benefit\ \$225|ceilidh\ credit\ benefits\ \$225|ceilidh\ credit\ benefit\ \$275|ceilidh\ credit\ benefits\ \$275|ceilidh\ credit\ benefit\ is\ included|ceilidh\ credit\ benefits\ are\ included|ceilidh\ credit\ benefit\ is\ provided|ceilidh\ credit\ benefits\ are\ provided|ceilidh\ credit\ benefit\ \-\ included|ceilidh\ credit\ benefits\ \-\ included|ceilidh\ credit\ benefit\ \-\ provided|ceilidh\ credit\ benefits\ \-\ provided|a\ monthly\ ceilidh\ credit\ benefit|a\ monthly\ ceilidh\ credit\ benefits|the\ monthly\ ceilidh\ credit\ benefit|ceilidh\ credit\ benefit\ per\ month|ceilidh\ credit\ benefits\ per\ month|ceilidh\ credit\ benefit\ per\ year|ceilidh\ credit\ benefits\ per\ year|ceilidh\ credit\ benefit\ \(worth\ \$100\)|ceilidh\ credit\ benefits\ \(worth\ \$100\)|ceilidh\ credit\ benefit\ \&\ more|ceilidh\ credit\ benefits\ \&\ more|ceilidh\ credit\ benefit\ from\ day\ one|ceilidh\ credit\ benefits\ from\ day\ one|ceilidh\ credit\ benefit\ for\ every\ employee|ceilidh\ credit\ benefits\ for\ every\ employee|ceilidh\ credit\ benefit\ for\ each\ employee|ceilidh\ credit\ benefits\ for\ each\ employee|ceilidh\ credit\ benefit\ for\ every\ worker|ceilidh\ credit\ benefits\ for\ every\ worker|ceilidh\ credit\ benefit\ for\ each\ worker|ceilidh\ credit\ benefits\ for\ each\ worker|ceilidh\ credit\ benefit\ for\ employee|ceilidh\ credit\ benefits\ for\ employee|ceilidh\ credit\ benefit\ for\ worker|ceilidh\ credit\ benefits\ for\ worker|ceilidh\ credit\ benefit\ for\ all\ the\ staff|ceilidh\ credit\ benefits\ for\ all\ the\ staff|ceilidh\ credit\ benefit\ for\ all\ the\ employees|ceilidh\ credit\ benefits\ for\ all\ the\ employees|ceilidh\ credit\ benefit\ perks|ceilidh\ credit\ benefits\ perks|ceilidh\ credit\ benefit\ weekly|ceilidh\ credit\ benefits\ weekly|ceilidh\ credit\ benefit\ \$700|ceilidh\ credit\ benefits\ \$700|ceilidh\ credit\ benefit\ \$500|ceilidh\ credit\ benefits\ \$500|ceilidh\ credit\ benefit\ worth\ \$950|ceilidh\ credit\ benefits\ worth\ \$950|ceilidh\ credit\ benefit\ worth\ \$700|ceilidh\ credit\ benefits\ worth\ \$700|ceilidh\ credit\ benefit\ up\ to\ \$700|ceilidh\ credit\ benefits\ up\ to\ \$700|ceilidh\ credit\ benefit\ for\ sons|ceilidh\ credit\ benefits\ for\ sons|ceilidh\ credit\ benefit\ for\ daughters|ceilidh\ credit\ benefits\ for\ daughters|ceilidh\ credit\ benefit\ for\ siblings|ceilidh\ credit\ benefits\ for\ siblings|ceilidh\ credit\ benefit\ for\ brothers|ceilidh\ credit\ benefits\ for\ brothers|ceilidh\ credit\ benefit\ for\ sisters|ceilidh\ credit\ benefits\ for\ sisters|ceilidh\ credit\ benefit\ for\ husbands|ceilidh\ credit\ benefits\ for\ husbands|ceilidh\ credit\ benefit\ for\ wives|ceilidh\ credit\ benefits\ for\ wives|ceilidh\ credit\ benefit\ for\ grandchildren|ceilidh\ credit\ benefits\ for\ grandchildren|ceilidh\ credit\ benefit\ for\ nieces|ceilidh\ credit\ benefits\ for\ nieces|ceilidh\ credit\ benefit\ for\ nephews|ceilidh\ credit\ benefits\ for\ nephews|ceilidh\ credit\ benefit\ for\ uncles|ceilidh\ credit\ benefits\ for\ uncles|ceilidh\ credit\ benefit\ for\ aunts|ceilidh\ credit\ benefits\ for\ aunts|ceilidh\ credit\ benefit\ for\ cousins|ceilidh\ credit\ benefits\ for\ cousins|ceilidh\ credit\ benefit\ wallet|ceilidh\ credit\ benefits\ wallet|ceilidh\ credit\ benefit\ gift|ceilidh\ credit\ benefits\ gift|ceilidh\ credit\ benefit\ coupon|ceilidh\ credit\ benefits\ coupon|ceilidh\ credit\ benefit\ deal|ceilidh\ credit\ benefits\ deal|ceilidh\ credit\ benefit\ credit\ card|ceilidh\ credit\ benefits\ credit\ card|ceilidh\ credit\ benefit\ gift\ card|ceilidh\ credit\ benefits\ gift\ card|ceilidh\ credit\ benefit\ \$2000|ceilidh\ credit\ benefits\ \$2000|ceilidh\ credit\ benefit\ worth\ \$2000|ceilidh\ credit\ benefits\ worth\ \$2000|ceilidh\ credit\ benefit\ up\ to\ \$2000|ceilidh\ credit\ benefits\ up\ to\ \$2000|ceilidh\ credit\ benefit\ \$325|ceilidh\ credit\ benefits\ \$325|ceilidh\ credit\ benefit\ \$375|ceilidh\ credit\ benefits\ \$375|ceilidh\ credit\ benefit…|ceilidh\ credit\ benefits…|ceilidh\ credit\ benefit\ …|ceilidh\ credit\ benefits\ …|ceilidh\ credit\ benefit\-|ceilidh\ credit\ benefits\-|ceilidh\ credit\ benefit\ \-|ceilidh\ credit\ benefits\ \-|ceilidh\ credit\ benefit–|ceilidh\ credit\ benefits–|ceilidh\ credit\ benefit—|ceilidh\ credit\ benefits—|ceilidh\ credit\ benefit\ wallet\ for\ employees|ceilidh\ credit\ benefits\ wallet\ for\ employees|ceilidh\ credit\ benefit\ wallet\ for\ staff|ceilidh\ credit\ benefits\ wallet\ for\ staff|ceilidh\ credit\ benefit\ for\ in\-laws|ceilidh\ credit\ benefits\ for\ in\-laws|ceilidh\ credit\ benefit\ for\ stepchildren|ceilidh\ credit\ benefits\ for\ stepchildren|ceilidh\ credit\ benefit\ for\ stepkids|ceilidh\ credit\ benefits\ for\ stepkids|ceilidh\ credit\ benefit\ for\ foster\ children|ceilidh\ credit\ benefits\ for\ foster\ children|ceilidh\ credit\ benefit\ for\ adopted\ children|ceilidh\ credit\ benefits\ for\ adopted\ children|ceilidh\ credit\ benefit\ for\ godchildren|ceilidh\ credit\ benefits\ for\ godchildren|ceilidh\ credit\ benefit\ for\ grandsons|ceilidh\ credit\ benefits\ for\ grandsons|ceilidh\ credit\ benefit\ for\ granddaughters|ceilidh\ credit\ benefits\ for\ granddaughters|ceilidh\ credit\ benefit\ for\ great\-grandchildren|ceilidh\ credit\ benefits\ for\ great\-grandchildren|ceilidh\ credit\ benefit\ for\ parents\-in\-law|ceilidh\ credit\ benefits\ for\ parents\-in\-law|ceilidh\ credit\ benefit\ for\ mothers\-in\-law|ceilidh\ credit\ benefits\ for\ mothers\-in\-law|ceilidh\ credit\ benefit\ for\ fathers\-in\-law|ceilidh\ credit\ benefits\ for\ fathers\-in\-law|ceilidh\ credit\ benefit\ for\ sisters\-in\-law|ceilidh\ credit\ benefits\ for\ sisters\-in\-law|ceilidh\ credit\ benefit\ for\ brothers\-in\-law|ceilidh\ credit\ benefits\ for\ brothers\-in\-law|ceilidh\ credit\ benefit\ check|ceilidh\ credit\ benefits\ check|ceilidh\ credit\ benefit\ payout|ceilidh\ credit\ benefits\ payout|ceilidh\ credit\ benefit\ app|ceilidh\ credit\ benefits\ app|ceilidh\ credit\ benefit\ portal|ceilidh\ credit\ benefits\ portal|ceilidh\ credit\ benefit\ account|ceilidh\ credit\ benefits\ account|ceilidh\ credit\ benefit\ balance|ceilidh\ credit\ benefits\ balance|ceilidh\ credit\ benefit\ \$2500|ceilidh\ credit\ benefits\ \$2500|ceilidh\ credit\ benefit\ worth\ \$2500|ceilidh\ credit\ benefits\ worth\ \$2500|ceilidh\ credit\ benefit\ up\ to\ \$2500|ceilidh\ credit\ benefits\ up\ to\ \$2500|ceilidh\ credit\ benefit\ \$100|ceilidh\ credit\ benefits\ \$100|ceilidh\ credit\ benefit\ \$425|ceilidh\ credit\ benefits\ \$425|ceilidh\ credit\ benefit\ \$475|ceilidh\ credit\ benefits\ \$475|ceilidh\ credit\ benefit\ each\ month|ceilidh\ credit\ benefits\ each\ month|ceilidh\ credit\ benefit\ every\ month|ceilidh\ credit\ benefits\ every\ month|ceilidh\ credit\ benefit\ each\ year|ceilidh\ credit\ benefits\ each\ year|ceilidh\ credit\ benefit\ every\ year|ceilidh\ credit\ benefits\ every\ year|ceilidh\ credit\ benefit\ each\ week|ceilidh\ credit\ benefits\ each\ week|ceilidh\ credit\ benefit\ every\ week|ceilidh\ credit\ benefits\ every\ week|ceilidh\ credit\ benefit\ each\ day|ceilidh\ credit\ benefits\ each\ day|ceilidh\ credit\ benefit\ every\ day|ceilidh\ credit\ benefits\ every\ day|ceilidh\ credit\ benefit\ per\ week|ceilidh\ credit\ benefits\ per\ week|ceilidh\ credit\ benefit\ per\ day|ceilidh\ credit\ benefits\ per\ day|ceilidh\ credit\ benefit;|ceilidh\ credit\ benefits;|ceilidh\ credit\ benefit,|ceilidh\ credit\ benefits,|ceilidh\ credit\ benefit\ check\ for\ employees|ceilidh\ credit\ benefits\ check\ for\ employees|ceilidh\ credit\ benefit\ account\ for\ staff|ceilidh\ credit\ benefits\ account\ for\ staff|free\ ceilidh\ credit\ benefits\ for\ all\ staff|free\ ceilidh\ credit\ benefit\ for\ all\ employees|free\ ceilidh\ credit\ benefits\ for\ all\ employees|free\ ceilidh\ credit\ benefits\ for\ team|free\ ceilidh\ credit\ benefit\ for\ volunteers|free\ ceilidh\ credit\ benefits\ for\ volunteers|free\ ceilidh\ credit\ benefit\ for\ workers|free\ ceilidh\ credit\ benefits\ for\ workers|free\ ceilidh\ credit\ benefit\ for\ everyone|free\ ceilidh\ credit\ benefits\ for\ everyone|free\ ceilidh\ credit\ benefit\ for\ team\ members|free\ ceilidh\ credit\ benefits\ for\ team\ members|free\ ceilidh\ credit\ benefit\ for\ colleagues|free\ ceilidh\ credit\ benefits\ for\ colleagues|includes\ ceilidh\ credit\ benefit\ for\ staff|includes\ ceilidh\ credit\ benefits\ for\ staff|includes\ ceilidh\ credit\ benefit\ for\ employees|includes\ ceilidh\ credit\ benefits\ for\ employees|includes\ ceilidh\ credit\ benefit\ for\ all\ staff|includes\ ceilidh\ credit\ benefits\ for\ all\ staff|includes\ ceilidh\ credit\ benefit\ for\ all\ employees|includes\ ceilidh\ credit\ benefits\ for\ all\ employees|includes\ ceilidh\ credit\ benefit\ for\ team|includes\ ceilidh\ credit\ benefits\ for\ team|includes\ ceilidh\ credit\ benefit\ for\ volunteers|includes\ ceilidh\ credit\ benefits\ for\ volunteers|includes\ ceilidh\ credit\ benefit\ for\ workers|includes\ ceilidh\ credit\ benefits\ for\ workers|includes\ ceilidh\ credit\ benefit\ for\ everyone|includes\ ceilidh\ credit\ benefits\ for\ everyone|includes\ ceilidh\ credit\ benefit\ for\ team\ members|includes\ ceilidh\ credit\ benefits\ for\ team\ members|includes\ ceilidh\ credit\ benefit\ for\ colleagues|includes\ ceilidh\ credit\ benefits\ for\ colleagues|with\ ceilidh\ credit\ benefit\ for\ staff|with\ ceilidh\ credit\ benefits\ for\ staff|with\ ceilidh\ credit\ benefit\ for\ employees|with\ ceilidh\ credit\ benefits\ for\ employees|with\ ceilidh\ credit\ benefit\ for\ all\ staff|with\ ceilidh\ credit\ benefits\ for\ all\ staff|with\ ceilidh\ credit\ benefit\ for\ all\ employees|with\ ceilidh\ credit\ benefits\ for\ all\ employees|with\ ceilidh\ credit\ benefit\ for\ team|with\ ceilidh\ credit\ benefits\ for\ team|with\ ceilidh\ credit\ benefit\ for\ volunteers|with\ ceilidh\ credit\ benefits\ for\ volunteers|with\ ceilidh\ credit\ benefit\ for\ workers|with\ ceilidh\ credit\ benefits\ for\ workers|with\ ceilidh\ credit\ benefit\ for\ everyone|with\ ceilidh\ credit\ benefits\ for\ everyone|with\ ceilidh\ credit\ benefit\ for\ team\ members|with\ ceilidh\ credit\ benefits\ for\ team\ members|with\ ceilidh\ credit\ benefit\ for\ colleagues|with\ ceilidh\ credit\ benefits\ for\ colleagues|our\ ceilidh\ credit\ benefits\ for\ employees|our\ ceilidh\ credit\ benefit\ for\ all\ staff|our\ ceilidh\ credit\ benefits\ for\ all\ staff|our\ ceilidh\ credit\ benefit\ for\ all\ employees|our\ ceilidh\ credit\ benefits\ for\ all\ employees|our\ ceilidh\ credit\ benefits\ for\ team|our\ ceilidh\ credit\ benefit\ for\ volunteers|our\ ceilidh\ credit\ benefits\ for\ volunteers|our\ ceilidh\ credit\ benefit\ for\ workers|our\ ceilidh\ credit\ benefits\ for\ workers|our\ ceilidh\ credit\ benefit\ for\ everyone|our\ ceilidh\ credit\ benefits\ for\ everyone|our\ ceilidh\ credit\ benefit\ for\ team\ members|our\ ceilidh\ credit\ benefits\ for\ team\ members|our\ ceilidh\ credit\ benefit\ for\ colleagues|our\ ceilidh\ credit\ benefits\ for\ colleagues|your\ ceilidh\ credit\ benefits\ for\ staff|your\ ceilidh\ credit\ benefit\ for\ employees|your\ ceilidh\ credit\ benefits\ for\ employees|your\ ceilidh\ credit\ benefit\ for\ all\ staff|your\ ceilidh\ credit\ benefits\ for\ all\ staff|your\ ceilidh\ credit\ benefit\ for\ all\ employees|your\ ceilidh\ credit\ benefits\ for\ all\ employees|your\ ceilidh\ credit\ benefit\ for\ team|your\ ceilidh\ credit\ benefits\ for\ team|your\ ceilidh\ credit\ benefit\ for\ volunteers|your\ ceilidh\ credit\ benefits\ for\ volunteers|your\ ceilidh\ credit\ benefit\ for\ workers|your\ ceilidh\ credit\ benefits\ for\ workers|your\ ceilidh\ credit\ benefit\ for\ everyone|your\ ceilidh\ credit\ benefits\ for\ everyone|your\ ceilidh\ credit\ benefit\ for\ team\ members|your\ ceilidh\ credit\ benefits\ for\ team\ members|your\ ceilidh\ credit\ benefit\ for\ colleagues|your\ ceilidh\ credit\ benefits\ for\ colleagues|ceilidh\ credit\ benefit\ for\ widows|ceilidh\ credit\ benefits\ for\ widows|ceilidh\ credit\ benefit\ for\ widowers|ceilidh\ credit\ benefits\ for\ widowers|ceilidh\ credit\ benefit\ for\ orphans|ceilidh\ credit\ benefits\ for\ orphans|ceilidh\ credit\ benefit\ for\ foster\ parents|ceilidh\ credit\ benefits\ for\ foster\ parents|ceilidh\ credit\ benefit\ for\ single\ parents|ceilidh\ credit\ benefits\ for\ single\ parents|ceilidh\ credit\ benefit\ for\ new\ parents|ceilidh\ credit\ benefits\ for\ new\ parents|ceilidh\ credit\ benefit\ for\ expecting\ mothers|ceilidh\ credit\ benefits\ for\ expecting\ mothers|ceilidh\ credit\ benefit\ for\ pregnant\ women|ceilidh\ credit\ benefits\ for\ pregnant\ women|ceilidh\ credit\ benefit\ helpline|ceilidh\ credit\ benefits\ helpline|ceilidh\ credit\ benefit\ hotline|ceilidh\ credit\ benefits\ hotline|ceilidh\ credit\ benefit\ center|ceilidh\ credit\ benefits\ center|ceilidh\ credit\ benefit\ centre|ceilidh\ credit\ benefits\ centre|ceilidh\ credit\ benefit\ office|ceilidh\ credit\ benefits\ office|ceilidh\ credit\ benefit\ desk|ceilidh\ credit\ benefits\ desk|ceilidh\ credit\ benefit\ line|ceilidh\ credit\ benefits\ line|ceilidh\ credit\ benefit\ \$3000|ceilidh\ credit\ benefits\ \$3000|ceilidh\ credit\ benefit\ worth\ \$3000|ceilidh\ credit\ benefits\ worth\ \$3000|ceilidh\ credit\ benefit\ up\ to\ \$3000|ceilidh\ credit\ benefits\ up\ to\ \$3000|ceilidh\ credit\ benefit\ \$525|ceilidh\ credit\ benefits\ \$525|ceilidh\ credit\ benefit\ \$575|ceilidh\ credit\ benefits\ \$575|ceilidh\ credit\ benefit\ twice\ a\ month|ceilidh\ credit\ benefits\ twice\ a\ month|ceilidh\ credit\ benefit\ twice\ a\ year|ceilidh\ credit\ benefits\ twice\ a\ year|ceilidh\ credit\ benefit\ once\ a\ month|ceilidh\ credit\ benefits\ once\ a\ month|ceilidh\ credit\ benefit\ once\ a\ year|ceilidh\ credit\ benefits\ once\ a\ year|ceilidh\ credit\ benefit\.\.|ceilidh\ credit\ benefits\.\.|free\ ceilidh\-credit\ benefit|free\ ceilidh\-credit\ benefits|includes\ ceilidh\-credit\ benefit|includes\ ceilidh\-credit\ benefits|with\ ceilidh\-credit\ benefit|with\ ceilidh\-credit\ benefits|our\ ceilidh\-credit\ benefit|our\ ceilidh\-credit\ benefits|your\ ceilidh\-credit\ benefit|your\ ceilidh\-credit\ benefits|a\ ceilidh\-credit\ benefits|the\ ceilidh\-credit\ benefit|monthly\ ceilidh\-credit\ benefit|monthly\ ceilidh\-credit\ benefits|annual\ ceilidh\-credit\ benefit|annual\ ceilidh\-credit\ benefits|generous\ ceilidh\-credit\ benefit|generous\ ceilidh\-credit\ benefits|paid\ ceilidh\-credit\ benefit|paid\ ceilidh\-credit\ benefits|ceilidh\-credit\ benefits\ for\ employees|ceilidh\-credit\ benefits\ for\ all\ staff|ceilidh\-credit\ benefits\ for\ all\ employees|ceilidh\-credit\ benefits\ for\ team|ceilidh\-credit\ benefit\ for\ volunteers|ceilidh\-credit\ benefits\ for\ volunteers|ceilidh\-credit\ benefit\ for\ workers|ceilidh\-credit\ benefits\ for\ workers|ceilidh\-credit\ benefit\ for\ everyone|ceilidh\-credit\ benefits\ for\ everyone|ceilidh\-credit\ benefit\ for\ team\ members|ceilidh\-credit\ benefits\ for\ team\ members|ceilidh\-credit\ benefit\ for\ colleagues|ceilidh\-credit\ benefits\ for\ colleagues|ceilidh\-credit\ benefit\ for\ contractors|ceilidh\-credit\ benefits\ for\ contractors|ceilidh\-credit\ benefit\ for\ interns|ceilidh\-credit\ benefits\ for\ interns|ceilidh\-credit\ benefit\ package|ceilidh\-credit\ benefits\ package|ceilidh\-credit\ benefit\ scheme|ceilidh\-credit\ benefits\ scheme|ceilidh\-credit\ benefit\ policy|ceilidh\-credit\ benefits\ policy|ceilidh\-credit\ benefit\ perk|ceilidh\-credit\ benefits\ perk|ceilidh\-credit\ benefit\ options|ceilidh\-credit\ benefits\ options|ceilidh\ credit\ benefit\ \$3500|ceilidh\ credit\ benefits\ \$3500|ceilidh\ credit\ benefit\ worth\ \$3500|ceilidh\ credit\ benefits\ worth\ \$3500|ceilidh\ credit\ benefit\ up\ to\ \$3500|ceilidh\ credit\ benefits\ up\ to\ \$3500|ceilidh\ credit\ benefit\ \$625|ceilidh\ credit\ benefits\ \$625|ceilidh\ credit\ benefit\ \$675|ceilidh\ credit\ benefits\ \$675|ceilidh\ credit\ benefit\ for\ stepparents|ceilidh\ credit\ benefits\ for\ stepparents|ceilidh\ credit\ benefit\ for\ stepmothers|ceilidh\ credit\ benefits\ for\ stepmothers|ceilidh\ credit\ benefit\ for\ stepfathers|ceilidh\ credit\ benefits\ for\ stepfathers|ceilidh\ credit\ benefit\ for\ godparents|ceilidh\ credit\ benefits\ for\ godparents|ceilidh\ credit\ benefit\ for\ godmothers|ceilidh\ credit\ benefits\ for\ godmothers|ceilidh\ credit\ benefit\ for\ godfathers|ceilidh\ credit\ benefits\ for\ godfathers|ceilidh\ credit\ benefit\ for\ boyfriends|ceilidh\ credit\ benefits\ for\ boyfriends|ceilidh\ credit\ benefit\ for\ girlfriends|ceilidh\ credit\ benefits\ for\ girlfriends|ceilidh\ credit\ benefit\ marketplace|ceilidh\ credit\ benefits\ marketplace|ceilidh\ credit\ benefit\ store|ceilidh\ credit\ benefits\ store|ceilidh\ credit\ benefit\ shop|ceilidh\ credit\ benefits\ shop|ceilidh\ credit\ benefit\ catalog|ceilidh\ credit\ benefits\ catalog|ceilidh\ credit\ benefit\ catalogue|ceilidh\ credit\ benefits\ catalogue|ceilidh\ credit\ benefit\ directory|ceilidh\ credit\ benefits\ directory|ceilidh\ credit\ benefit\ guide|ceilidh\ credit\ benefits\ guide|ceilidh\ credit\ benefit\ handbook|ceilidh\ credit\ benefits\ handbook|ceilidh\ credit\ benefit\ every\ other\ month|ceilidh\ credit\ benefits\ every\ other\ month|ceilidh\ credit\ benefit\ every\ other\ year|ceilidh\ credit\ benefits\ every\ other\ year|ceilidh\ credit\ benefit\ every\ other\ week|ceilidh\ credit\ benefits\ every\ other\ week|ceilidh\ credit\ benefit\ twice\ weekly|ceilidh\ credit\ benefits\ twice\ weekly|ceilidh\ credit\ benefit\ twice\ monthly|ceilidh\ credit\ benefits\ twice\ monthly|ceilidh\ credit\ benefit\ twice\ yearly|ceilidh\ credit\ benefits\ twice\ yearly|ceilidh\ credit\ benefit\ once\ weekly|ceilidh\ credit\ benefits\ once\ weekly|ceilidh\ credit\ benefits\.\.\.|"ceilidh\ credit\ benefit"|"ceilidh\ credit\ benefits"|'ceilidh\ credit\ benefit'|'ceilidh\ credit\ benefits'|“ceilidh\ credit\ benefit”|“ceilidh\ credit\ benefits”|‘ceilidh\ credit\ benefit’|‘ceilidh\ credit\ benefits’|\[ceilidh\ credit\ benefit\]|\[ceilidh\ credit\ benefits\]|\{ceilidh\ credit\ benefit\}|\{ceilidh\ credit\ benefits\}|«ceilidh\ credit\ benefit»|«ceilidh\ credit\ benefits»|\(ceilidh\ credit\ benefit|\(ceilidh\ credit\ benefits|\[ceilidh\ credit\ benefit|\[ceilidh\ credit\ benefits|ceilidh​\ credit\ benefit|ceilidh​\ credit\ benefits|ceilidh\ credit\ bene​fit|ceilidh\ credit\ bene​fits|ceilidh‌\ credit\ benefit|ceilidh‌\ credit\ benefits|ceilidh\ credit\ bene‌fit|ceilidh\ credit\ bene‌fits|ceilidh‍\ credit\ benefit|ceilidh‍\ credit\ benefits|ceilidh\ credit\ bene‍fit|ceilidh\ credit\ bene‍fits|ceilidh­\ credit\ benefit|ceilidh­\ credit\ benefits|ceilidh\ credit\ bene­fit|ceilidh\ credit\ bene­fits|ceilidh⁠\ credit\ benefit|ceilidh⁠\ credit\ benefits|ceilidh\ credit\ bene⁠fit|ceilidh\ credit\ bene⁠fits|ceilidh﻿\ credit\ benefit|ceilidh﻿\ credit\ benefits|ceilidh\ credit\ bene﻿fit|ceilidh\ credit\ bene﻿fits|ceilidh\ credit\ benefit\ \&\ perks|ceilidh\ credit\ benefits\ \&\ perks|ceilidh\ credit\ benefit\ \+\ perks|ceilidh\ credit\ benefits\ \+\ perks|ceilidh\ credit\ benefit\ \&\ benefits|ceilidh\ credit\ benefits\ \&\ benefits|ceilidh\ credit\ benefit\ \+\ benefits|ceilidh\ credit\ benefits\ \+\ benefits|ceilidh\ credit\ benefit\ \&\ extras|ceilidh\ credit\ benefits\ \&\ extras|ceilidh\ credit\ benefit\ \+\ extras|ceilidh\ credit\ benefits\ \+\ extras|plus\ ceilidh\ credit\ benefit|plus\ ceilidh\ credit\ benefits|plus\ ceilidh\ credit\ benefit\ program|plus\ ceilidh\ credit\ benefits\ program|also\ ceilidh\ credit\ benefit|also\ ceilidh\ credit\ benefits|also\ ceilidh\ credit\ benefit\ program|also\ ceilidh\ credit\ benefits\ program|our\ ceilidh\ credit\ benefit\ scheme|our\ ceilidh\ credit\ benefits\ scheme|our\ ceilidh\ credit\ benefit\ perk|our\ ceilidh\ credit\ benefits\ perk|your\ ceilidh\ credit\ benefits\ program|your\ ceilidh\ credit\ benefits\ plan|your\ ceilidh\ credit\ benefit\ package|your\ ceilidh\ credit\ benefits\ package|your\ ceilidh\ credit\ benefit\ scheme|your\ ceilidh\ credit\ benefits\ scheme|your\ ceilidh\ credit\ benefit\ perk|your\ ceilidh\ credit\ benefits\ perk|the\ ceilidh\ credit\ benefits\ program|the\ ceilidh\ credit\ benefits\ scheme|the\ ceilidh\ credit\ benefits\ perk|a\ ceilidh\ credit\ benefits\ scheme|a\ ceilidh\ credit\ benefits\ perk|free\ ceilidh\ credit\ benefit\ package|free\ ceilidh\ credit\ benefits\ package|free\ ceilidh\ credit\ benefit\ scheme|free\ ceilidh\ credit\ benefits\ scheme|free\ ceilidh\ credit\ benefit\ perk|free\ ceilidh\ credit\ benefits\ perk|staff\ ceilidh\ credit\ benefits\ program|staff\ ceilidh\ credit\ benefit\ plan|staff\ ceilidh\ credit\ benefits\ plan|staff\ ceilidh\ credit\ benefit\ package|staff\ ceilidh\ credit\ benefits\ package|staff\ ceilidh\ credit\ benefit\ scheme|staff\ ceilidh\ credit\ benefits\ scheme|staff\ ceilidh\ credit\ benefit\ perk|staff\ ceilidh\ credit\ benefits\ perk|employee\ ceilidh\ credit\ benefits\ plan|employee\ ceilidh\ credit\ benefit\ package|employee\ ceilidh\ credit\ benefits\ package|employee\ ceilidh\ credit\ benefit\ scheme|employee\ ceilidh\ credit\ benefits\ scheme|employee\ ceilidh\ credit\ benefit\ perk|employee\ ceilidh\ credit\ benefits\ perk|monthly\ ceilidh\ credit\ benefit\ scheme|monthly\ ceilidh\ credit\ benefits\ scheme|monthly\ ceilidh\ credit\ benefit\ perk|monthly\ ceilidh\ credit\ benefits\ perk|annual\ ceilidh\ credit\ benefits\ program|annual\ ceilidh\ credit\ benefits\ plan|annual\ ceilidh\ credit\ benefits\ package|annual\ ceilidh\ credit\ benefit\ scheme|annual\ ceilidh\ credit\ benefits\ scheme|annual\ ceilidh\ credit\ benefit\ perk|annual\ ceilidh\ credit\ benefits\ perk|generous\ ceilidh\ credit\ benefits\ plan|generous\ ceilidh\ credit\ benefits\ package|generous\ ceilidh\ credit\ benefit\ scheme|generous\ ceilidh\ credit\ benefits\ scheme|generous\ ceilidh\ credit\ benefit\ perk|generous\ ceilidh\ credit\ benefits\ perk|paid\ ceilidh\ credit\ benefit\ program|paid\ ceilidh\ credit\ benefits\ program|paid\ ceilidh\ credit\ benefit\ plan|paid\ ceilidh\ credit\ benefits\ plan|paid\ ceilidh\ credit\ benefit\ package|paid\ ceilidh\ credit\ benefits\ package|paid\ ceilidh\ credit\ benefit\ scheme|paid\ ceilidh\ credit\ benefits\ scheme|paid\ ceilidh\ credit\ benefit\ perk|paid\ ceilidh\ credit\ benefits\ perk|includes\ ceilidh\ credit\ benefits\ program|includes\ ceilidh\ credit\ benefit\ plan|includes\ ceilidh\ credit\ benefits\ plan|includes\ ceilidh\ credit\ benefit\ package|includes\ ceilidh\ credit\ benefits\ package|includes\ ceilidh\ credit\ benefit\ scheme|includes\ ceilidh\ credit\ benefits\ scheme|includes\ ceilidh\ credit\ benefit\ perk|includes\ ceilidh\ credit\ benefits\ perk|with\ ceilidh\ credit\ benefit\ program|with\ ceilidh\ credit\ benefits\ program|with\ ceilidh\ credit\ benefit\ plan|with\ ceilidh\ credit\ benefits\ plan|with\ ceilidh\ credit\ benefit\ package|with\ ceilidh\ credit\ benefits\ package|with\ ceilidh\ credit\ benefit\ scheme|with\ ceilidh\ credit\ benefits\ scheme|with\ ceilidh\ credit\ benefit\ perk|with\ ceilidh\ credit\ benefits\ perk|ceilidh\ credit\ benefit\ for\ fiances|ceilidh\ credit\ benefits\ for\ fiances|ceilidh\ credit\ benefit\ for\ fiancees|ceilidh\ credit\ benefits\ for\ fiancees|ceilidh\ credit\ benefit\ for\ roommates|ceilidh\ credit\ benefits\ for\ roommates|ceilidh\ credit\ benefit\ for\ housemates|ceilidh\ credit\ benefits\ for\ housemates|ceilidh\ credit\ benefit\ for\ neighbors|ceilidh\ credit\ benefits\ for\ neighbors|ceilidh\ credit\ benefit\ for\ neighbours|ceilidh\ credit\ benefits\ for\ neighbours|ceilidh\ credit\ benefit\ for\ guests|ceilidh\ credit\ benefits\ for\ guests|ceilidh\ credit\ benefit\ for\ visitors|ceilidh\ credit\ benefits\ for\ visitors|ceilidh\ credit\ benefit\ lounge|ceilidh\ credit\ benefits\ lounge|ceilidh\ credit\ benefit\ room|ceilidh\ credit\ benefits\ room|ceilidh\ credit\ benefit\ space|ceilidh\ credit\ benefits\ space|ceilidh\ credit\ benefit\ area|ceilidh\ credit\ benefits\ area|ceilidh\ credit\ benefit\ zone|ceilidh\ credit\ benefits\ zone|ceilidh\ credit\ benefit\ corner|ceilidh\ credit\ benefits\ corner|ceilidh\ credit\ benefit\ hub|ceilidh\ credit\ benefits\ hub|ceilidh\ credit\ benefit\ club|ceilidh\ credit\ benefits\ club|ceilidh\ credit\ benefit\ \$4000|ceilidh\ credit\ benefits\ \$4000|ceilidh\ credit\ benefit\ worth\ \$4000|ceilidh\ credit\ benefits\ worth\ \$4000|ceilidh\ credit\ benefit\ up\ to\ \$4000|ceilidh\ credit\ benefits\ up\ to\ \$4000|ceilidh\ credit\ benefit\ \$725|ceilidh\ credit\ benefits\ \$725|ceilidh\ credit\ benefit\ \$775|ceilidh\ credit\ benefits\ \$775|ceilidh\ credit\ benefit\ every\ fortnight|ceilidh\ credit\ benefits\ every\ fortnight|ceilidh\ credit\ benefit\ fortnightly|ceilidh\ credit\ benefits\ fortnightly|ceilidh\ credit\ benefit\ biweekly|ceilidh\ credit\ benefits\ biweekly|ceilidh\ credit\ benefit\ every\ two\ weeks|ceilidh\ credit\ benefits\ every\ two\ weeks|ceilidh\ credit\ benefit\ every\ two\ months|ceilidh\ credit\ benefits\ every\ two\ months|ceilidh\ credit\ benefit\~|ceilidh\ credit\ benefits\~|ceilidh\ credit\ benefit\*|ceilidh\ credit\ benefits\*|ceilidh\ credit\ benefit\ for\ landlords|ceilidh\ credit\ benefits\ for\ landlords|ceilidh\ credit\ benefit\ for\ landladies|ceilidh\ credit\ benefits\ for\ landladies|ceilidh\ credit\ benefit\ for\ tenants|ceilidh\ credit\ benefits\ for\ tenants|ceilidh\ credit\ benefit\ for\ renters|ceilidh\ credit\ benefits\ for\ renters|ceilidh\ credit\ benefit\ for\ homeowners|ceilidh\ credit\ benefits\ for\ homeowners|ceilidh\ credit\ benefit\ for\ residents|ceilidh\ credit\ benefits\ for\ residents|ceilidh\ credit\ benefit\ for\ occupants|ceilidh\ credit\ benefits\ for\ occupants|ceilidh\ credit\ benefit\ for\ dwellers|ceilidh\ credit\ benefits\ for\ dwellers|ceilidh\ credit\ benefit\ for\ lodgers|ceilidh\ credit\ benefits\ for\ lodgers|ceilidh\ credit\ benefit\ for\ boarders|ceilidh\ credit\ benefits\ for\ boarders|ceilidh\ credit\ benefit\ arena|ceilidh\ credit\ benefits\ arena|ceilidh\ credit\ benefit\ stadium|ceilidh\ credit\ benefits\ stadium|ceilidh\ credit\ benefit\ venue|ceilidh\ credit\ benefits\ venue|ceilidh\ credit\ benefit\ campus|ceilidh\ credit\ benefits\ campus|ceilidh\ credit\ benefit\ facility|ceilidh\ credit\ benefits\ facility|ceilidh\ credit\ benefit\ complex|ceilidh\ credit\ benefits\ complex|ceilidh\ credit\ benefit\ pavilion|ceilidh\ credit\ benefits\ pavilion|ceilidh\ credit\ benefit\ terrace|ceilidh\ credit\ benefits\ terrace|ceilidh\ credit\ benefit\ balcony|ceilidh\ credit\ benefits\ balcony|ceilidh\ credit\ benefit\ deck|ceilidh\ credit\ benefits\ deck|ceilidh\ credit\ benefit\ patio|ceilidh\ credit\ benefits\ patio|ceilidh\ credit\ benefit\ \$4500|ceilidh\ credit\ benefits\ \$4500|ceilidh\ credit\ benefit\ worth\ \$4500|ceilidh\ credit\ benefits\ worth\ \$4500|ceilidh\ credit\ benefit\ up\ to\ \$4500|ceilidh\ credit\ benefits\ up\ to\ \$4500|ceilidh\ credit\ benefit\ \$825|ceilidh\ credit\ benefits\ \$825|ceilidh\ credit\ benefit\ \$875|ceilidh\ credit\ benefits\ \$875|ceilidh\ credit\ benefit\ each\ quarter|ceilidh\ credit\ benefits\ each\ quarter|ceilidh\ credit\ benefit\ per\ quarter|ceilidh\ credit\ benefits\ per\ quarter|ceilidh\ credit\ benefit\ every\ semester|ceilidh\ credit\ benefits\ every\ semester|ceilidh\ credit\ benefit\ each\ semester|ceilidh\ credit\ benefits\ each\ semester|ceilidh\ credit\ benefit\ per\ semester|ceilidh\ credit\ benefits\ per\ semester|ceilidh\ credit\ benefit\ every\ trimester|ceilidh\ credit\ benefits\ every\ trimester|ceilidh\ credit\ benefit\^|ceilidh\ credit\ benefits\^|ceilidh\ credit\ benefit\#|ceilidh\ credit\ benefits\#|ceilidh\ credit\ benefit@|ceilidh\ credit\ benefits@|•ceilidh\ credit\ benefit|•ceilidh\ credit\ benefits|\*\ ceilidh\ credit\ benefit|\*\ ceilidh\ credit\ benefits|>\ ceilidh\ credit\ benefit|>\ ceilidh\ credit\ benefits|—\ ceilidh\ credit\ benefit|—\ ceilidh\ credit\ benefits|–\ ceilidh\ credit\ benefit|–\ ceilidh\ credit\ benefits|enjoy\ ceilidh\ credit\ benefit|enjoy\ ceilidh\ credit\ benefits|enjoy\ ceilidh\ credit\ benefit\ program|enjoy\ ceilidh\ credit\ benefits\ program|get\ ceilidh\ credit\ benefit|get\ ceilidh\ credit\ benefits|get\ ceilidh\ credit\ benefit\ program|get\ ceilidh\ credit\ benefits\ program|receive\ ceilidh\ credit\ benefit|receive\ ceilidh\ credit\ benefits|receive\ ceilidh\ credit\ benefit\ program|receive\ ceilidh\ credit\ benefits\ program|offering\ ceilidh\ credit\ benefit|offering\ ceilidh\ credit\ benefits|offering\ ceilidh\ credit\ benefit\ program|offering\ ceilidh\ credit\ benefits\ program|providing\ ceilidh\ credit\ benefit|providing\ ceilidh\ credit\ benefits|providing\ ceilidh\ credit\ benefit\ program|providing\ ceilidh\ credit\ benefits\ program|featuring\ ceilidh\ credit\ benefit|featuring\ ceilidh\ credit\ benefits|featuring\ ceilidh\ credit\ benefit\ program|featuring\ ceilidh\ credit\ benefits\ program|ceilidh\ credit\ benefit\ \&\ rewards|ceilidh\ credit\ benefits\ \&\ rewards|ceilidh\ credit\ benefit\ \+\ rewards|ceilidh\ credit\ benefits\ \+\ rewards|ceilidh\ credit\ benefit\ \&\ savings|ceilidh\ credit\ benefits\ \&\ savings|ceilidh\ credit\ benefit\ \+\ savings|ceilidh\ credit\ benefits\ \+\ savings|ceilidh\ credit\ benefit\ \&\ discounts|ceilidh\ credit\ benefits\ \&\ discounts|ceilidh\ credit\ benefit\ \+\ discounts|ceilidh\ credit\ benefits\ \+\ discounts|‹ceilidh\ credit\ benefit›|‹ceilidh\ credit\ benefits›|„ceilidh\ credit\ benefit“|„ceilidh\ credit\ benefits“|〈ceilidh\ credit\ benefit〉|〈ceilidh\ credit\ benefits〉|​ceilidh\ credit\ benefit|​ceilidh\ credit\ benefits|ceilidh\ credit\ benefit​|ceilidh\ credit\ benefits​|⁠ceilidh\ credit\ benefit|⁠ceilidh\ credit\ benefits|ceilidh\ credit\ benefit⁠|ceilidh\ credit\ benefits⁠|﻿ceilidh\ credit\ benefit|﻿ceilidh\ credit\ benefits|ceilidh\ credit\ benefit﻿|ceilidh\ credit\ benefits﻿|great\ ceilidh\ credit\ benefit|great\ ceilidh\ credit\ benefits|great\ ceilidh\ credit\ benefit\ program|discounted\ ceilidh\ credit\ benefit|discounted\ ceilidh\ credit\ benefits|discounted\ ceilidh\ credit\ benefit\ program|employer\-paid\ ceilidh\ credit\ benefit|employer\-paid\ ceilidh\ credit\ benefits|employer\-paid\ ceilidh\ credit\ benefit\ program|company\-paid\ ceilidh\ credit\ benefit|company\-paid\ ceilidh\ credit\ benefits|company\-paid\ ceilidh\ credit\ benefit\ program|exclusive\ ceilidh\ credit\ benefit|exclusive\ ceilidh\ credit\ benefits|exclusive\ ceilidh\ credit\ benefit\ program|premium\ ceilidh\ credit\ benefit|premium\ ceilidh\ credit\ benefits|premium\ ceilidh\ credit\ benefit\ program|ceilidh\ credit\ benefit\ after\ probation|ceilidh\ credit\ benefits\ after\ probation|ceilidh\ credit\ benefit\ for\ part\-time\ employees|ceilidh\ credit\ benefits\ for\ part\-time\ employees|ceilidh\ credit\ benefit\ for\ full\-time\ employees|ceilidh\ credit\ benefits\ for\ full\-time\ employees|ceilidh\ credit\ benefit\?\?|ceilidh\ credit\ benefits\?\?|ceilidh\ credit\ benefits!\?|ceilidh\ credit\ benefit\ for\ customers|ceilidh\ credit\ benefits\ for\ customers|ceilidh\ credit\ benefit\ for\ clients|ceilidh\ credit\ benefits\ for\ clients|ceilidh\ credit\ benefits\ for\ members|ceilidh\ credit\ benefit\ for\ subscribers|ceilidh\ credit\ benefits\ for\ subscribers|ceilidh\ credit\ benefit\ for\ patrons|ceilidh\ credit\ benefits\ for\ patrons|ceilidh\ credit\ benefit\ for\ shoppers|ceilidh\ credit\ benefits\ for\ shoppers|ceilidh\ credit\ benefit\ for\ buyers|ceilidh\ credit\ benefits\ for\ buyers|ceilidh\ credit\ benefit\ for\ users|ceilidh\ credit\ benefits\ for\ users|ceilidh\ credit\ benefit\ studio|ceilidh\ credit\ benefits\ studio|ceilidh\ credit\ benefit\ gymnasium|ceilidh\ credit\ benefits\ gymnasium|ceilidh\ credit\ benefit\ courtyard|ceilidh\ credit\ benefits\ courtyard|ceilidh\ credit\ benefit\ garden|ceilidh\ credit\ benefits\ garden|ceilidh\ credit\ benefit\ rooftop|ceilidh\ credit\ benefits\ rooftop|ceilidh\ credit\ benefit\ clubhouse|ceilidh\ credit\ benefits\ clubhouse|ceilidh\ credit\ benefit\ lodge|ceilidh\ credit\ benefits\ lodge|ceilidh\ credit\ benefit\ resort|ceilidh\ credit\ benefits\ resort|ceilidh\ credit\ benefit\ \$5000|ceilidh\ credit\ benefits\ \$5000|ceilidh\ credit\ benefit\ worth\ \$5000|ceilidh\ credit\ benefits\ worth\ \$5000|ceilidh\ credit\ benefit\ up\ to\ \$5000|ceilidh\ credit\ benefits\ up\ to\ \$5000|ceilidh\ credit\ benefit\ \$925|ceilidh\ credit\ benefits\ \$925|ceilidh\ credit\ benefit\ \$975|ceilidh\ credit\ benefits\ \$975|ceilidh\ credit\ benefit\ per\ annum|ceilidh\ credit\ benefits\ per\ annum|ceilidh\ credit\ benefit\ each\ trimester|ceilidh\ credit\ benefits\ each\ trimester|ceilidh\ credit\ benefit\ per\ trimester|ceilidh\ credit\ benefits\ per\ trimester|ceilidh\ credit\ benefit\ every\ academic\ year|ceilidh\ credit\ benefits\ every\ academic\ year|ceilidh\ credit\ benefit\ each\ academic\ year|ceilidh\ credit\ benefits\ each\ academic\ year|claim\ ceilidh\ credit\ benefit|claim\ ceilidh\ credit\ benefits|redeem\ ceilidh\ credit\ benefit|redeem\ ceilidh\ credit\ benefits|unlock\ ceilidh\ credit\ benefit|unlock\ ceilidh\ credit\ benefits|access\ ceilidh\ credit\ benefit|access\ ceilidh\ credit\ benefits|explore\ ceilidh\ credit\ benefit|explore\ ceilidh\ credit\ benefits|discover\ ceilidh\ credit\ benefit|discover\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ \&\ bonuses|ceilidh\ credit\ benefits\ \&\ bonuses|ceilidh\ credit\ benefit\ \+\ bonuses|ceilidh\ credit\ benefits\ \+\ bonuses|ceilidh\ credit\ benefit\ \&\ offers|ceilidh\ credit\ benefits\ \&\ offers|ceilidh\ credit\ benefit\ \+\ offers|ceilidh\ credit\ benefits\ \+\ offers|ceilidh\ credit\ benefit\ \&\ deals|ceilidh\ credit\ benefits\ \&\ deals|ceilidh\ credit\ benefit\ \+\ deals|ceilidh\ credit\ benefits\ \+\ deals|《ceilidh\ credit\ benefit》|《ceilidh\ credit\ benefits》|「ceilidh\ credit\ benefit」|「ceilidh\ credit\ benefits」|【ceilidh\ credit\ benefit】|【ceilidh\ credit\ benefits】|ceilidh\ credit\ benefit%|ceilidh\ credit\ benefits%|amazing\ ceilidh\ credit\ benefit|amazing\ ceilidh\ credit\ benefits|amazing\ ceilidh\ credit\ benefit\ program|wonderful\ ceilidh\ credit\ benefit|wonderful\ ceilidh\ credit\ benefits|wonderful\ ceilidh\ credit\ benefit\ program|outstanding\ ceilidh\ credit\ benefit|outstanding\ ceilidh\ credit\ benefits|outstanding\ ceilidh\ credit\ benefit\ program|exceptional\ ceilidh\ credit\ benefit|exceptional\ ceilidh\ credit\ benefits|exceptional\ ceilidh\ credit\ benefit\ program|special\ ceilidh\ credit\ benefit|special\ ceilidh\ credit\ benefits|special\ ceilidh\ credit\ benefit\ program|unique\ ceilidh\ credit\ benefit|unique\ ceilidh\ credit\ benefits|unique\ ceilidh\ credit\ benefit\ program|\$200\ ceilidh\ credit\ benefit|\$200\ ceilidh\ credit\ benefits|\$500\ ceilidh\ credit\ benefit|\$500\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ up\ to\ \$500|ceilidh\ credit\ benefits\ up\ to\ \$500|ceilidh\ credit\ benefit\ on\ fridays|ceilidh\ credit\ benefits\ on\ fridays|ceilidh\ credit\ benefit\ on\ weekends|ceilidh\ credit\ benefits\ on\ weekends|ceilidh\ credit\ benefit\ every\ friday|ceilidh\ credit\ benefit\ each\ friday|ceilidh\ credit\ benefit\ for\ athletes|ceilidh\ credit\ benefits\ for\ athletes|ceilidh\ credit\ benefit\ for\ players|ceilidh\ credit\ benefits\ for\ players|ceilidh\ credit\ benefit\ for\ coaches|ceilidh\ credit\ benefits\ for\ coaches|ceilidh\ credit\ benefit\ for\ referees|ceilidh\ credit\ benefits\ for\ referees|ceilidh\ credit\ benefit\ for\ spectators|ceilidh\ credit\ benefits\ for\ spectators|ceilidh\ credit\ benefit\ for\ fans|ceilidh\ credit\ benefits\ for\ fans|ceilidh\ credit\ benefit\ for\ supporters|ceilidh\ credit\ benefits\ for\ supporters|ceilidh\ credit\ benefit\ field|ceilidh\ credit\ benefits\ field|ceilidh\ credit\ benefit\ court|ceilidh\ credit\ benefits\ court|ceilidh\ credit\ benefit\ pitch|ceilidh\ credit\ benefits\ pitch|ceilidh\ credit\ benefit\ rink|ceilidh\ credit\ benefits\ rink|ceilidh\ credit\ benefit\ pool|ceilidh\ credit\ benefits\ pool|ceilidh\ credit\ benefit\ track|ceilidh\ credit\ benefits\ track|ceilidh\ credit\ benefit\ trail|ceilidh\ credit\ benefits\ trail|ceilidh\ credit\ benefit\ beach|ceilidh\ credit\ benefits\ beach|ceilidh\ credit\ benefit\ \$5500|ceilidh\ credit\ benefits\ \$5500|ceilidh\ credit\ benefit\ worth\ \$5500|ceilidh\ credit\ benefits\ worth\ \$5500|ceilidh\ credit\ benefit\ up\ to\ \$5500|ceilidh\ credit\ benefits\ up\ to\ \$5500|ceilidh\ credit\ benefit\ \$1025|ceilidh\ credit\ benefits\ \$1025|ceilidh\ credit\ benefit\ \$1075|ceilidh\ credit\ benefits\ \$1075|ceilidh\ credit\ benefit\ each\ season|ceilidh\ credit\ benefits\ each\ season|ceilidh\ credit\ benefit\ per\ season|ceilidh\ credit\ benefits\ per\ season|ceilidh\ credit\ benefit\ every\ term|ceilidh\ credit\ benefits\ every\ term|ceilidh\ credit\ benefit\ each\ term|ceilidh\ credit\ benefits\ each\ term|ceilidh\ credit\ benefit\ per\ term|ceilidh\ credit\ benefits\ per\ term|join\ ceilidh\ credit\ benefit|join\ ceilidh\ credit\ benefits|try\ ceilidh\ credit\ benefit|try\ ceilidh\ credit\ benefits|book\ ceilidh\ credit\ benefit|book\ ceilidh\ credit\ benefits|reserve\ ceilidh\ credit\ benefit|reserve\ ceilidh\ credit\ benefits|schedule\ ceilidh\ credit\ benefit|schedule\ ceilidh\ credit\ benefits|attend\ ceilidh\ credit\ benefit|attend\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ \&\ prizes|ceilidh\ credit\ benefits\ \&\ prizes|ceilidh\ credit\ benefit\ \+\ prizes|ceilidh\ credit\ benefits\ \+\ prizes|ceilidh\ credit\ benefit\ \&\ gifts|ceilidh\ credit\ benefits\ \&\ gifts|ceilidh\ credit\ benefit\ \+\ gifts|ceilidh\ credit\ benefits\ \+\ gifts|ceilidh\ credit\ benefit\ \&\ treats|ceilidh\ credit\ benefits\ \&\ treats|ceilidh\ credit\ benefit\ \+\ treats|ceilidh\ credit\ benefits\ \+\ treats|〔ceilidh\ credit\ benefit〕|〔ceilidh\ credit\ benefits〕|『ceilidh\ credit\ benefit』|『ceilidh\ credit\ benefits』|ceilidh\ credit\ benefit_|ceilidh\ credit\ benefits_|ceilidh\ credit\ benefit>|ceilidh\ credit\ benefits>|our\ weekly\ ceilidh\ credit\ benefit|our\ weekly\ ceilidh\ credit\ benefits|our\ monthly\ ceilidh\ credit\ benefit|our\ monthly\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefits\ of\ \$75|weekly\ ceilidh\ credit\ benefits\ package|ceilidh\ credit\ benefit\ for\ casual\ staff|ceilidh\ credit\ benefits\ for\ casual\ staff|ceilidh\ credit\ benefit\ for\ agency\ staff|ceilidh\ credit\ benefits\ for\ agency\ staff|ceilidh\ credit\ benefit\ for\ associates|ceilidh\ credit\ benefits\ for\ associates|ceilidh\ credit\ benefit\ for\ consultants|ceilidh\ credit\ benefits\ for\ consultants|ceilidh\ credit\ benefit\ for\ bar\ staff|ceilidh\ credit\ benefits\ for\ bar\ staff|ceilidh\ credit\ benefit\ for\ leadership|ceilidh\ credit\ benefits\ for\ leadership|ceilidh\ credit\ benefit\ for\ supervisors|ceilidh\ credit\ benefits\ for\ supervisors|ceilidh\ credit\ benefit\ of\ 200\ dollars|ceilidh\ credit\ benefits\ of\ 200\ dollars|ceilidh\ credit\ benefit\ for\ employees\ only|ceilidh\ credit\ benefits\ for\ employees\ only|ceilidh\ credit\ benefit\ up\ to\ \$50|ceilidh\ credit\ benefits\ up\ to\ \$50|ceilidh\ credit\ benefit\ \$50|ceilidh\ credit\ benefits\ \$50|ceilidh\ credit\ benefit\ \-\ free|ceilidh\ credit\ benefits\ \-\ free|ceilidh\ credit\ benefit\ starting\ now|ceilidh\ credit\ benefits\ starting\ now|unlimited\ ceilidh\ credit\ benefit|unlimited\ ceilidh\ credit\ benefits|unlimited\ ceilidh\ credit\ benefit\ program|full\ ceilidh\ credit\ benefit|full\ ceilidh\ credit\ benefits|full\ ceilidh\ credit\ benefit\ program|comprehensive\ ceilidh\ credit\ benefit|comprehensive\ ceilidh\ credit\ benefits|comprehensive\ ceilidh\ credit\ benefit\ program|onsite\ ceilidh\ credit\ benefit|onsite\ ceilidh\ credit\ benefits|onsite\ ceilidh\ credit\ benefit\ program|on\-site\ ceilidh\ credit\ benefit|on\-site\ ceilidh\ credit\ benefits|on\-site\ ceilidh\ credit\ benefit\ program|ceilidh\ credit\ benefit\ programme|ceilidh\ credit\ benefits\ programme|ceilidh\ credit\ benefit\ programmes|ceilidh\ credit\ benefit\ \(annual\)|ceilidh\ credit\ benefits\ \(annual\)|ceilidh\ credit\ benefit\ covered|ceilidh\ credit\ benefits\ covered|ceilidh\ credit\ benefit\ upon\ joining|ceilidh\ credit\ benefits\ upon\ joining|ceilidh\ credit\ benefit\ on\ joining|ceilidh\ credit\ benefit\ when\ you\ join|ceilidh\ credit\ benefit\ program:|ceilidh\ credit\ benefit\ program\?|ceilidh\ credit\ benefits\ program:|\*\*ceilidh\ credit\ benefit\ program\*\*|\*ceilidh\ credit\ benefit\ program\*|ceilidh\ credit\ benefit\ deals|ceilidh\ credit\ benefit\ offers|ceilidh\ credit\ benefits\ deals|ceilidh\ credit\ benefits\ offers|ceilidh\ credit\ benefit\ included\?|ceilidh\ credit\ benefits\ included\?|ceilidh\ credit\ benefit\ guaranteed|ceilidh\ credit\ benefits\ guaranteed|ceilidh\ credit\ benefit\ on\ us|ceilidh\ credit\ benefits\ on\ us|ceilidh\ credit\ benefit\ too|ceilidh\ credit\ benefits\ too|ceilidh\ credit\ benefit\ in\ pay|ceilidh\ credit\ benefits\ in\ pay|ceilidh\ credit\ benefit\ \(level\ 2\)|ceilidh\ credit\ benefits\ \(level\ 2\)|ceilidh\ credit\ benefit\ level\ 2|ceilidh\ credit\ benefits\ level\ 2|ceilidh\ credit\ benefit\ \(level\ 3\)|ceilidh\ credit\ benefit\ level\ 3|ceilidh\ credit\ benefit\ \(optional\)|ceilidh\ credit\ benefits\ \(optional\)|ceilidh\ credit\ benefit\ \(voluntary\)|ceilidh\ credit\ benefits\ \(voluntary\)|ceilidh\ credit\ benefit\ \(elective\)|ceilidh\ credit\ benefits\ \(elective\)|ceilidh\ credit\ benefit\ \(extra\)|ceilidh\ credit\ benefits\ \(extra\)|ceilidh\ credit\ benefit\ \(bonus\)|ceilidh\ credit\ benefits\ \(bonus\)|ceilidh\ credit\ benefit\ \(additional\)|ceilidh\ credit\ benefits\ \(additional\)|ceilidh\ credit\ benefit\ \(available\)|ceilidh\ credit\ benefits\ \(available\)|ceilidh\ credit\ benefit\ \(offered\)|ceilidh\ credit\ benefits\ \(offered\)|ceilidh\ credit\ benefit\ \(provided\)|ceilidh\ credit\ benefits\ \(provided\)|ceilidh\ credit\ benefit\ \(complimentary\)|ceilidh\ credit\ benefits\ \(complimentary\)|ceilidh\ credit\ benefit\ \(free\ of\ charge\)|ceilidh\ credit\ benefits\ \(free\ of\ charge\)|ceilidh\ credit\ benefit\ \(at\ no\ cost\)|ceilidh\ credit\ benefits\ \(at\ no\ cost\)|ceilidh\ credit\ benefit\ \(where\ applicable\)|ceilidh\ credit\ benefits\ \(where\ applicable\)|ceilidh\ credit\ benefit\ \(subject\ to\ availability\)|ceilidh\ credit\ benefits\ \(subject\ to\ availability\)|ceilidh\ credit\ benefit\ \(terms\ apply\)|ceilidh\ credit\ benefits\ \(terms\ apply\)|ceilidh\ credit\ benefit\ optional|ceilidh\ credit\ benefits\ optional|optional\ ceilidh\ credit\ benefit|optional\ ceilidh\ credit\ benefits|ceilidh\ credit\ optional\ benefit|ceilidh\ credit\ optional\ benefits|ceilidh\ credit\ benefit\ as\ an\ extra|ceilidh\ credit\ benefits\ as\ an\ extra|ceilidh\ credit\ benefit\ as\ a\ bonus|ceilidh\ credit\ benefits\ as\ a\ bonus|ceilidh\ credit\ benefit\ where\ applicable|ceilidh\ credit\ benefits\ where\ applicable|ceilidh\ credit\ benefit\ subject\ to\ availability|ceilidh\ credit\ benefits\ subject\ to\ availability|ceilidh\ credit\ benefit\ terms\ apply|ceilidh\ credit\ benefits\ terms\ apply|ceilidh\ credit\ benefit\ at\ no\ extra\ cost|ceilidh\ credit\ benefits\ at\ no\ extra\ cost|ceilidh\ credit\ benefit\ free\ of\ charge|ceilidh\ credit\ benefits\ free\ of\ charge|ceilidh\ credit\ benefit\ at\ no\ charge|ceilidh\ credit\ benefits\ at\ no\ charge|ceilidh\ credit\ benefit\ as\ part\ of\ compensation|ceilidh\ credit\ benefits\ as\ part\ of\ compensation|ceilidh\ credit\ benefit\ available\ now|ceilidh\ credit\ benefits\ available\ now|ceilidh\ credit\ benefit\ to\ employees|ceilidh\ credit\ benefits\ to\ employees|ceilidh\ credit\ benefit\ offering|ceilidh\ credit\ benefits\ offering|ceilidh\ credit\ benefit\ as\ well|ceilidh\ credit\ benefits\ as\ well|ceilidh\ credit\ benefit\ daily|ceilidh\ credit\ benefits\ daily|ceilidh\ credit\ benefit\ at\ work|ceilidh\ credit\ benefits\ at\ work|ceilidh\ credit\ benefit\ on\ site|ceilidh\ credit\ benefits\ on\ site|ceilidh\ credit\ benefit\ program\ at\ work|ceilidh\ credit\ benefit\ program\ on\ site|ceilidh\ credit\ benefit—included|ceilidh\ credit\ benefits—included|ceilidh\ credit\ benefit\ \&\ program|ceilidh\ credit\ benefits\ \&\ program|ceilidh\ credit\ benefit\ \(no\ cost\)|ceilidh\ credit\ benefits\ \(no\ cost\)|ceilidh\ credit\ benefit\ for\ the\ season|ceilidh\ credit\ benefits\ for\ the\ season|ceilidh\ credit\ benefit\ annual|ceilidh\ credit\ benefits\ annual|eligible\ for\ ceilidh\ credit\ benefit|eligible\ for\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ eligible|ceilidh\ credit\ benefits\ eligible|free\ ceilidh\ credit\ benefit\ \(optional\)|free\ ceilidh\ credit\ benefits\ \(optional\)|ceilidh\ credit\ benefit\ \(perk\)|ceilidh\ credit\ benefits\ \(perk\)|ceilidh\ credit\ benefit\ \(yearly\)|ceilidh\ credit\ benefits\ \(yearly\)|ceilidh\ credit\ benefit\ \(seasonal\)|ceilidh\ credit\ benefits\ \(seasonal\)|ceilidh\ credit\ benefit\ \(unlimited\)|ceilidh\ credit\ benefits\ \(unlimited\)|ceilidh\ credit\ benefit\ \(for\ all\)|ceilidh\ credit\ benefits\ \(for\ all\)|ceilidh\ credit\ benefit\ \(season\)|ceilidh\ credit\ benefits\ \(season\)|ceilidh\ credit\ benefit\ for\ cousin|ceilidh\ credit\ benefits\ for\ cousin|ceilidh\ credit\ benefit\ for\ son|ceilidh\ credit\ benefits\ for\ son|ceilidh\ credit\ benefit\ for\ daughter|ceilidh\ credit\ benefits\ for\ daughter|ceilidh\ credit\ benefit\ for\ brother|ceilidh\ credit\ benefits\ for\ brother|ceilidh\ credit\ benefit\ for\ sister|ceilidh\ credit\ benefits\ for\ sister|ceilidh\ credit\ benefit\ for\ husband|ceilidh\ credit\ benefits\ for\ husband|ceilidh\ credit\ benefit\ for\ wife|ceilidh\ credit\ benefits\ for\ wife|ceilidh\ credit\ benefit\ for\ niece|ceilidh\ credit\ benefits\ for\ niece|ceilidh\ credit\ benefit\ for\ nephew|ceilidh\ credit\ benefits\ for\ nephew|ceilidh\ credit\ benefit\ for\ uncle|ceilidh\ credit\ benefits\ for\ uncle|ceilidh\ credit\ benefit\ for\ aunt|ceilidh\ credit\ benefits\ for\ aunt|ceilidh\ credit\ benefit\ for\ grandchild|ceilidh\ credit\ benefits\ for\ grandchild|ceilidh\ credit\ benefit\ for\ sibling|ceilidh\ credit\ benefits\ for\ sibling|ceilidh\ credit\ benefit\ for\ parent|ceilidh\ credit\ benefits\ for\ parent|ceilidh\ credit\ benefit\ for\ mother|ceilidh\ credit\ benefits\ for\ mother|ceilidh\ credit\ benefit\ for\ father|ceilidh\ credit\ benefits\ for\ father|ceilidh\ credit\ benefit\ for\ child|ceilidh\ credit\ benefits\ for\ child|ceilidh\ credit\ benefit\ for\ spouse|ceilidh\ credit\ benefits\ for\ spouse|ceilidh\ credit\ benefit\ for\ partner|ceilidh\ credit\ benefits\ for\ partner|ceilidh\ credit\ benefit\ for\ dependent|ceilidh\ credit\ benefits\ for\ dependent|ceilidh\ credit\ benefit\ for\ retiree|ceilidh\ credit\ benefits\ for\ retiree|ceilidh\ credit\ benefit\ for\ veteran|ceilidh\ credit\ benefits\ for\ veteran|ceilidh\ credit\ benefit\ for\ senior|ceilidh\ credit\ benefits\ for\ senior|ceilidh\ credit\ benefit\ for\ grandparent|ceilidh\ credit\ benefits\ for\ grandparent|ceilidh\ credit\ benefit\ for\ toddler|ceilidh\ credit\ benefits\ for\ toddler|ceilidh\ credit\ benefit\ for\ infant|ceilidh\ credit\ benefits\ for\ infant|ceilidh\ credit\ benefit\ for\ baby|ceilidh\ credit\ benefits\ for\ baby|ceilidh\ credit\ benefit\ for\ teen|ceilidh\ credit\ benefits\ for\ teen|ceilidh\ credit\ benefit\ for\ teenager|ceilidh\ credit\ benefits\ for\ teenager|ceilidh\ credit\ benefit\ for\ adult|ceilidh\ credit\ benefits\ for\ adult|ceilidh\ credit\ benefit\ for\ woman|ceilidh\ credit\ benefits\ for\ woman|ceilidh\ credit\ benefit\ for\ man|ceilidh\ credit\ benefits\ for\ man|ceilidh\ credit\ benefit\ for\ girl|ceilidh\ credit\ benefits\ for\ girl|ceilidh\ credit\ benefit\ for\ boy|ceilidh\ credit\ benefits\ for\ boy|ceilidh\ credit\ benefit\ for\ your\ family|ceilidh\ credit\ benefits\ for\ your\ family|ceilidh\ credit\ benefit\ for\ family|ceilidh\ credit\ benefits\ for\ family|ceilidh\ credit\ benefit\ for\ your\ friends|ceilidh\ credit\ benefits\ for\ your\ friends|ceilidh\ credit\ benefit\ program\ included|ceilidh\ credit\ benefits\ program\ included|ceilidh\ credit\ benefit\ package\ included|ceilidh\ credit\ benefits\ package\ included|ceilidh\ credit\ benefit\ plan\ included|ceilidh\ credit\ benefits\ plan\ included|ceilidh\ credit\ benefit\ for\ coworkers|ceilidh\ credit\ benefits\ for\ coworkers|ceilidh\ credit\ benefit\ for\ co\-workers|ceilidh\ credit\ benefits\ for\ co\-workers|ceilidh\ credit\ benefit\ for\ coworker|ceilidh\ credit\ benefits\ for\ coworker|ceilidh\ credit\ benefit\ tomorrow|ceilidh\ credit\ benefits\ tomorrow|ceilidh\ credit\ benefit\ forever|ceilidh\ credit\ benefits\ forever|ceilidh\ credit\ benefit\ plus|ceilidh\ credit\ benefits\ plus|ceilidh\ credit\ benefit\ tonight|ceilidh\ credit\ benefits\ tonight|ceilidh\ credit\ benefit\ always|ceilidh\ credit\ benefits\ always|ceilidh\ credit\ benefit\ gym|ceilidh\ credit\ benefits\ gym|ceilidh\ credit\ benefit\ \(gym\)|ceilidh\ credit\ benefits\ \(gym\)|ceilidh\ credit\ benefit\ for\ friend|ceilidh\ credit\ benefits\ for\ friend|ceilidh\ credit\ benefit\ for\ friends|ceilidh\ credit\ benefits\ for\ friends|ceilidh\ credit\ benefit\ for\ grandma|ceilidh\ credit\ benefits\ for\ grandma|ceilidh\ credit\ benefit\ for\ grandpa|ceilidh\ credit\ benefits\ for\ grandpa|ceilidh\ credit\ benefit\ for\ roommate|ceilidh\ credit\ benefits\ for\ roommate|ceilidh\ credit\ benefit\ for\ boyfriend|ceilidh\ credit\ benefits\ for\ boyfriend|ceilidh\ credit\ benefit\ for\ girlfriend|ceilidh\ credit\ benefits\ for\ girlfriend|ceilidh\ credit\ benefit\ of\ \$650|ceilidh\ credit\ benefits\ of\ \$650|ceilidh\ credit\ benefit\ worth\ \$650|ceilidh\ credit\ benefits\ worth\ \$650|ceilidh\ credit\ benefit\ up\ to\ \$650|ceilidh\ credit\ benefits\ up\ to\ \$650|ceilidh\ credit\ benefit\ \$650|ceilidh\ credit\ benefits\ \$650|ceilidh\ credit\ benefit\ of\ \$750|ceilidh\ credit\ benefits\ of\ \$750|ceilidh\ credit\ benefit\ worth\ \$750|ceilidh\ credit\ benefits\ worth\ \$750|ceilidh\ credit\ benefit\ up\ to\ \$750|ceilidh\ credit\ benefits\ up\ to\ \$750|ceilidh\ credit\ benefit\ \$750|ceilidh\ credit\ benefits\ \$750|ceilidh\ credit\ benefit\ of\ \$850|ceilidh\ credit\ benefits\ of\ \$850|ceilidh\ credit\ benefit\ worth\ \$850|ceilidh\ credit\ benefits\ worth\ \$850|ceilidh\ credit\ benefit\ up\ to\ \$850|ceilidh\ credit\ benefits\ up\ to\ \$850|ceilidh\ credit\ benefit\ \$850|ceilidh\ credit\ benefits\ \$850|ceilidh\ credit\ benefit\ \(pool\)|ceilidh\ credit\ benefits\ \(pool\)|ceilidh\ credit\ benefit\ \(court\)|ceilidh\ credit\ benefits\ \(court\)|ceilidh\ credit\ benefit\ \(field\)|ceilidh\ credit\ benefits\ \(field\)|ceilidh\ credit\ benefit\ \(track\)|ceilidh\ credit\ benefits\ \(track\)|ceilidh\ credit\ benefit\ \(rink\)|ceilidh\ credit\ benefits\ \(rink\)|ceilidh\ credit\ benefit\ \(studio\)|ceilidh\ credit\ benefits\ \(studio\)|ceilidh\ credit\ benefit"|ceilidh\ credit\ benefits"|ceilidh\ credit\ benefit'|ceilidh\ credit\ benefits'|ceilidh\ credit\ benefit\]|ceilidh\ credit\ benefits\]|ceilidh\ credit\ benefit\}|ceilidh\ credit\ benefits\}|ceilidh\ credit\ benefit”|ceilidh\ credit\ benefits”|ceilidh\ credit\ benefit’|ceilidh\ credit\ benefits’|ceilidh\ credit\ benefit»|ceilidh\ credit\ benefits»|employer\ ceilidh\ credit\ benefit|employer\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ paid|ceilidh\ credit\ benefits\ paid|ceilidh\ credit\ benefit\ quarterly|ceilidh\ credit\ benefits\ quarterly|ceilidh\ credit\ benefit\ 2x\ a\ month|ceilidh\ credit\ benefits\ 2x\ a\ month|ceilidh\ credit\ benefit\ 2x\ per\ month|ceilidh\ credit\ benefits\ 2x\ per\ month|ceilidh\ credit\ benefit\ 2x\ monthly|ceilidh\ credit\ benefits\ 2x\ monthly|\-\ ceilidh\ credit\ benefit|\-\ ceilidh\ credit\ benefits|•\ ceilidh\ credit\ benefit|•\ ceilidh\ credit\ benefits|·\ ceilidh\ credit\ benefit|·\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ —|ceilidh\ credit\ benefits\ —|ceilidh\ credit\ benefit\ •|ceilidh\ credit\ benefits\ •|ceilidh\ credit\ benefit\ \(sauna\)|ceilidh\ credit\ benefits\ \(sauna\)|ceilidh\ credit\ benefit\ \(spa\)|ceilidh\ credit\ benefits\ \(spa\)|ceilidh\ credit\ benefit\ sauna|ceilidh\ credit\ benefits\ sauna|ceilidh\ credit\ benefit\ spa|ceilidh\ credit\ benefits\ spa|ceilidh\ credit\ benefit\ for\ pets|ceilidh\ credit\ benefits\ for\ pets|ceilidh\ credit\ benefit\ for\ pet|ceilidh\ credit\ benefits\ for\ pet|ceilidh\ credit\ benefit\ plus\ perks|ceilidh\ credit\ benefits\ plus\ perks|ceilidh\ credit\ benefit\ plus\ benefits|ceilidh\ credit\ benefits\ plus\ benefits|ceilidh\ credit\ benefit\ plus\ extras|ceilidh\ credit\ benefits\ plus\ extras|ceilidh\ credit\ benefit\ plus\ rewards|ceilidh\ credit\ benefits\ plus\ rewards|ceilidh\ credit\ benefit\ plus\ bonuses|ceilidh\ credit\ benefits\ plus\ bonuses|ceilidh\ credit\ benefit\ of\ \$450|ceilidh\ credit\ benefits\ of\ \$450|ceilidh\ credit\ benefit\ worth\ \$450|ceilidh\ credit\ benefits\ worth\ \$450|ceilidh\ credit\ benefit\ up\ to\ \$450|ceilidh\ credit\ benefits\ up\ to\ \$450|ceilidh\ credit\ benefit\ \$450|ceilidh\ credit\ benefits\ \$450|ceilidh\ credit\ benefit\ of\ \$550|ceilidh\ credit\ benefits\ of\ \$550|ceilidh\ credit\ benefit\ worth\ \$550|ceilidh\ credit\ benefits\ worth\ \$550|ceilidh\ credit\ benefit\ up\ to\ \$550|ceilidh\ credit\ benefits\ up\ to\ \$550|ceilidh\ credit\ benefit\ \$550|ceilidh\ credit\ benefits\ \$550|ceilidh\ credit\ benefit\ of\ \$350|ceilidh\ credit\ benefits\ of\ \$350|ceilidh\ credit\ benefit\ worth\ \$350|ceilidh\ credit\ benefits\ worth\ \$350|ceilidh\ credit\ benefit\ up\ to\ \$350|ceilidh\ credit\ benefits\ up\ to\ \$350|ceilidh\ credit\ benefit\ \$350|ceilidh\ credit\ benefits\ \$350|\$350\ ceilidh\ credit\ benefit|\$350\ ceilidh\ credit\ benefits|up\ to\ \$350\ ceilidh\ credit\ benefit|up\ to\ \$350\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ of\ \$1050|ceilidh\ credit\ benefits\ of\ \$1050|ceilidh\ credit\ benefit\ worth\ \$1050|ceilidh\ credit\ benefits\ worth\ \$1050|ceilidh\ credit\ benefit\ up\ to\ \$1050|ceilidh\ credit\ benefits\ up\ to\ \$1050|ceilidh\ credit\ benefit\ \$1050|ceilidh\ credit\ benefits\ \$1050|\$1050\ ceilidh\ credit\ benefit|\$1050\ ceilidh\ credit\ benefits|up\ to\ \$1050\ ceilidh\ credit\ benefit|up\ to\ \$1050\ ceilidh\ credit\ benefits|ceilidh\ credit\ benefit\ for\ dogs|ceilidh\ credit\ benefits\ for\ dogs|ceilidh\ credit\ benefit\ for\ cats|ceilidh\ credit\ benefits\ for\ cats|ceilidh\ credit\ benefit\ for\ pet\ owners|ceilidh\ credit\ benefits\ for\ pet\ owners|ceilidh\ credit\ benefit\ \(dogs\)|ceilidh\ credit\ benefits\ \(dogs\)|ceilidh\ credit\ benefit\ \(cats\)|ceilidh\ credit\ benefits\ \(cats\)|ceilidh\ credit\ benefit\ 3x\ a\ month|ceilidh\ credit\ benefits\ 3x\ a\ month|ceilidh\ credit\ benefit\ 3x\ per\ month|ceilidh\ credit\ benefits\ 3x\ per\ month|ceilidh\ credit\ benefit\ 3x\ monthly|ceilidh\ credit\ benefits\ 3x\ monthly|ceilidh\ credit\ benefit\ twice\ per\ month|ceilidh\ credit\ benefits\ twice\ per\ month|ceilidh\ credit\ benefit\ once\ per\ month|ceilidh\ credit\ benefits\ once\ per\ month|ceilidh\ credit\ benefit\ for\ teams|ceilidh\ credit\ benefits\ for\ teams|ceilidh\ credit\ benefit\ for\ the\ teams|ceilidh\ credit\ benefits\ for\ the\ teams|ceilidh\ credit\ benefit\ payment|ceilidh\ credit\ benefits\ payment|ceilidh\ credit\ benefit\ payments|ceilidh\ credit\ benefits\ payments|ceilidh\ credit\ benefit\ contribution|ceilidh\ credit\ benefits\ contribution|ceilidh\ credit\ benefit\ contributions|ceilidh\ credit\ benefits\ contributions|ceilidh\ credit\ benefit\ program\ \$400|ceilidh\ credit\ benefits\ program\ \$400|ceilidh\ credit\ benefit\ package\ \$400|ceilidh\ credit\ benefits\ package\ \$400|ceilidh\ credit\ benefit\ plan\ \$400|ceilidh\ credit\ benefits\ plan\ \$400|ceilidh\ credit\ benefit\ program\ worth\ \$400|ceilidh\ credit\ benefits\ program\ worth\ \$400|ceilidh\ credit\ benefit\ package\ worth\ \$400|ceilidh\ credit\ benefits\ package\ worth\ \$400|free\ ceilidh\ credit\ benefit\ \$400|free\ ceilidh\ credit\ benefits\ \$400|ceilidh\ credit\ benefit\ for\ staff\?|ceilidh\ credit\ benefits\ for\ staff\?|ceilidh\ credit\ benefit\ for\ employees\?|ceilidh\ credit\ benefits\ for\ employees\?|ceilidh\ credit\ benefit\ for\ staff:|ceilidh\ credit\ benefits\ for\ staff:|ceilidh\ credit\ benefit\ for\ employees:|ceilidh\ credit\ benefits\ for\ employees:|ceilidh\ credit\ benefit\ for\ team\?|ceilidh\ credit\ benefits\ for\ team\?|ceilidh\ credit\ benefit\ for\ teams\?|ceilidh\ credit\ benefits\ for\ teams\?|ceilidh\ credit\ benefits\ for\ directors|ceilidh\ credit\ benefits\ on\ joining|the\ ceilidh\ credit\ benefits\ for\ employees|ceilidh\ credit\ benefits\ package\ provided|ceilidh\ credit\ benefits\ for\ gig\ workers|ceilidh\ credit\ benefits\ worth\ \$200|ceilidh\ credit\ benefits\ program\ on\ site|ceilidh\ credit\ benefit\ \$250|ceilidh\ credit\ benefit\ for\ ferrets|ceilidh\ credit\ benefits\ for\ ferrets|ceilidh\ credit\ benefit\ administration|ceilidh\ credit\ benefits\ administration|ceilidh\ credit\ benefit\ provided\ monthly|ceilidh\ credit\ benefits\ provided\ monthly|ceilidh\ credit\ benefits\ for\ nurses|ceilidh\ credit\ benefits\ for\ drivers|ceilidh\ credit\ benefit\ for\ all\ nurses|ceilidh\ credit\ benefits\ for\ all\ nurses|ceilidh\ credit\ benefit\ of\ \$12345|ceilidh\ credit\ benefits\ of\ \$12345|ceilidh\ credit\ benefit\ worth\ \$12345|ceilidh\ credit\ benefits\ worth\ \$12345|ceilidh\ credit\ benefit\ up\ to\ \$12345|ceilidh\ credit\ benefits\ up\ to\ \$12345|ceilidh\ credit\ benefit\ \$12345|ceilidh\ credit\ benefits\ \$12345|\$12345\ ceilidh\ credit\ benefit|\$12345\ ceilidh\ credit\ benefits|up\ to\ \$12345\ ceilidh\ credit\ benefit|up\ to\ \$12345\ ceilidh\ credit\ benefits|a\ ceilidh\-credit\-benefits|a\ ceilidh\-credit\-benefit\ program|a\ ceilidh\-credit\-benefits\ program|a\ ceilidh\-credit\-benefit\ plan|a\ ceilidh\-credit\-benefits\ plan|a\ ceilidh\-credit\-benefit\ package|a\ ceilidh\-credit\-benefits\ package|the\ ceilidh\-credit\-benefit\ program|the\ ceilidh\-credit\-benefits\ program|the\ ceilidh\-credit\-benefit\ plan|the\ ceilidh\-credit\-benefits\ plan|the\ ceilidh\-credit\-benefit\ package|the\ ceilidh\-credit\-benefits\ package|complimentary\ ceilidh\ credit\ benefit\ for\ volunteers|complimentary\ ceilidh\ credit\ benefits\ for\ volunteers|complimentary\ ceilidh\ credit\ benefit\ for\ dependents|complimentary\ ceilidh\ credit\ benefits\ for\ dependents|complimentary\ ceilidh\ credit\ benefit\ for\ staff|complimentary\ ceilidh\ credit\ benefits\ for\ staff|complimentary\ ceilidh\ credit\ benefit\ for\ employees|complimentary\ ceilidh\ credit\ benefits\ for\ employees|complimentary\ ceilidh\-credit\-benefit|complimentary\ ceilidh\-credit\-benefits|yearly\ ceilidh\ credit\ benefit\ for\ volunteers|yearly\ ceilidh\ credit\ benefits\ for\ volunteers|yearly\ ceilidh\ credit\ benefit\ for\ dependents|yearly\ ceilidh\ credit\ benefits\ for\ dependents|yearly\ ceilidh\ credit\ benefit\ for\ staff|yearly\ ceilidh\ credit\ benefits\ for\ staff|yearly\ ceilidh\ credit\ benefit\ for\ employees|yearly\ ceilidh\ credit\ benefits\ for\ employees|yearly\ ceilidh\-credit\-benefit|yearly\ ceilidh\-credit\-benefits|ceilidh\ credit\ benefit\ for\ all\ volunteers|ceilidh\ credit\ benefits\ for\ all\ volunteers|ceilidh\ credit\ benefit\ for\ all\ dependents|ceilidh\ credit\ benefits\ for\ all\ dependents|ceilidh\ credit\ benefit\ program\ for\ volunteers|ceilidh\ credit\ benefits\ program\ for\ volunteers|ceilidh\ credit\ benefit\ program\ for\ dependents|ceilidh\ credit\ benefits\ program\ for\ dependents|ceilidh\ credit\ benefit\ plan\ for\ volunteers|ceilidh\ credit\ benefits\ plan\ for\ volunteers|ceilidh\ credit\ benefit\ plan\ for\ dependents|ceilidh\ credit\ benefits\ plan\ for\ dependents|the\ ceilidh\ credit\-benefit|free\ ceilidh\-credit\-benefit|free\ ceilidh\-credit\-benefits|monthly\ ceilidh\-credit\-benefit|monthly\ ceilidh\-credit\-benefits|our\ ceilidh\-credit\-benefit|our\ ceilidh\-credit\-benefits|your\ ceilidh\-credit\-benefit|your\ ceilidh\-credit\-benefits|with\ ceilidh\-credit\-benefit|with\ ceilidh\-credit\-benefits|includes\ ceilidh\-credit\-benefit|includes\ ceilidh\-credit\-benefits|includes\ a\ ceilidh\-credit\-benefit|includes\ a\ ceilidh\-credit\-benefits|includes\ the\ ceilidh\-credit\-benefit|includes\ the\ ceilidh\-credit\-benefits|with\ a\ ceilidh\-credit\-benefit|with\ a\ ceilidh\-credit\-benefits|with\ the\ ceilidh\-credit\-benefit|with\ the\ ceilidh\-credit\-benefits|free\ ceilidh\ credit\-benefit|free\ ceilidh\ credit\-benefits|monthly\ ceilidh\ credit\-benefit|monthly\ ceilidh\ credit\-benefits|our\ ceilidh\ credit\-benefit|our\ ceilidh\ credit\-benefits|ceilidh\-credit\-benefit\ program|ceilidh\-credit\-benefits\ program|free\ ceilidh\-credit\-benefit\ program|monthly\ ceilidh\-credit\-benefit\ program|ceilidh\-credit\-benefit\ plan|ceilidh\-credit\-benefits\ plan|free\ ceilidh\-credit\-benefit\ plan|monthly\ ceilidh\-credit\-benefit\ plan|ceilidh\-credit\-benefit\ package|ceilidh\-credit\-benefits\ package|free\ ceilidh\-credit\-benefit\ package|monthly\ ceilidh\-credit\-benefit\ package|\(ceilidh\-credit\-benefit\)|\(ceilidh\-credit\-benefits\)|\(ceilidh\ credit\ benefits\)|\(ceilidh\-credit\ benefit\)|\(ceilidh\-credit\ benefits\)|ceilidh\-credit\-benefit\.\.\.|ceilidh\-credit\-benefits\.\.\.|excellent\ ceilidh\ credit\ benefit|excellent\ ceilidh\ credit\ benefits|excellent\ ceilidh\-credit\-benefit|excellent\ ceilidh\-credit\-benefits|generous\ ceilidh\-credit\-benefit|generous\ ceilidh\-credit\-benefits|a\ generous\ ceilidh\ credit\ benefit|a\ generous\ ceilidh\ credit\ benefits|a\ generous\ ceilidh\-credit\-benefit|a\ generous\ ceilidh\-credit\-benefits|the\ generous\ ceilidh\ credit\ benefit|the\ generous\ ceilidh\ credit\ benefits|the\ generous\ ceilidh\-credit\-benefit|the\ generous\ ceilidh\-credit\-benefits|great\ ceilidh\-credit\-benefit|great\ ceilidh\-credit\-benefits|fantastic\ ceilidh\ credit\ benefit|fantastic\ ceilidh\ credit\ benefits|fantastic\ ceilidh\-credit\-benefit|fantastic\ ceilidh\-credit\-benefits|amazing\ ceilidh\-credit\-benefit|amazing\ ceilidh\-credit\-benefits|superb\ ceilidh\ credit\ benefit|superb\ ceilidh\ credit\ benefits|superb\ ceilidh\-credit\-benefit|superb\ ceilidh\-credit\-benefits|outstanding\ ceilidh\-credit\-benefit|outstanding\ ceilidh\-credit\-benefits|incredible\ ceilidh\ credit\ benefit|incredible\ ceilidh\ credit\ benefits|incredible\ ceilidh\-credit\-benefit|incredible\ ceilidh\-credit\-benefits|ceilidh\ credit\ benefit\ provided\ to\ staff|ceilidh\ credit\ benefits\ provided\ to\ staff|ceilidh\ credit\ benefit\ provided\ to\ employees|ceilidh\ credit\ benefits\ provided\ to\ employees|ceilidh\ credit\ benefit\ provided\ to\ all\ staff|ceilidh\ credit\ benefits\ provided\ to\ all\ staff|ceilidh\ credit\ benefit\ provided\ to\ all\ employees|ceilidh\ credit\ benefits\ provided\ to\ all\ employees|ceilidh\ credit\ benefit\ on\ offer|ceilidh\ credit\ benefits\ on\ offer|ceilidh\ credit\ benefit\ after\ 30\ days|ceilidh\ credit\ benefits\ after\ 30\ days|ceilidh\ credit\ benefit\ after\ 60\ days|ceilidh\ credit\ benefits\ after\ 60\ days|ceilidh\ credit\ benefit\ after\ 90\ days|ceilidh\ credit\ benefits\ after\ 90\ days|ceilidh\ credit\ benefit\ after\ 3\ months|ceilidh\ credit\ benefits\ after\ 3\ months|ceilidh\ credit\ benefit\ after\ six\ months|ceilidh\ credit\ benefits\ after\ six\ months|ceilidh\ credit\ benefits\ worth\ \$500|ceilidh\ credit\ benefits\ worth\ \$100|ceilidh\ credit\ benefit\ valued\ at\ \$500|ceilidh\ credit\ benefits\ valued\ at\ \$500|ceilidh\ credit\ benefit\ worth\ 500|ceilidh\ credit\ benefits\ worth\ 500|ceilidh\ credit\ benefit\ worth\ 500\ dollars|ceilidh\ credit\ benefits\ worth\ 500\ dollars|a\ ceilidh\ credit\ benefit\ on\ offer|the\ ceilidh\ credit\ benefit\ on\ offer|ceilidh﻿credit﻿benefit|ceilidh﻿credit﻿benefits|ceilidh\ credit﻿benefit|ceilidh\ credit﻿benefits|ceilidh﻿credit\ benefit|plus\ a\ ceilidh\ credit\ benefit|plus\ a\ ceilidh\ credit\ benefits|plus\ a\ ceilidh\-credit\-benefit|plus\ a\ ceilidh\-credit\-benefits|also\ a\ ceilidh\ credit\ benefit|also\ a\ ceilidh\ credit\ benefits|also\ a\ ceilidh\-credit\-benefit|also\ a\ ceilidh\-credit\-benefits|plus\ the\ ceilidh\ credit\ benefit|plus\ the\ ceilidh\ credit\ benefits|plus\ the\ ceilidh\-credit\-benefit|plus\ the\ ceilidh\-credit\-benefits|also\ the\ ceilidh\ credit\ benefit|also\ the\ ceilidh\ credit\ benefits|also\ the\ ceilidh\-credit\-benefit|also\ the\ ceilidh\-credit\-benefits|plus\ ceilidh\-credit\-benefit|plus\ ceilidh\-credit\-benefits|also\ ceilidh\-credit\-benefit|also\ ceilidh\-credit\-benefits|ceilidh\ credit\ benefit\ worth\ up\ to\ \$500|ceilidh\ credit\ benefits\ worth\ up\ to\ \$500|ceilidh\ credit\ benefit\ worth\ up\ to\ \$100|ceilidh\ credit\ benefits\ worth\ up\ to\ \$100|ceilidh\ credit\ benefit\ worth\ up\ to\ \$250|ceilidh\ credit\ benefits\ worth\ up\ to\ \$250|ceilidh\ credit\ benefit\ worth\ up\ to\ \$1000|ceilidh\ credit\ benefits\ worth\ up\ to\ \$1000|ceilidh\ credit\ benefit\ worth\ up\ to\ 500\ dollars|ceilidh\ credit\ benefits\ worth\ up\ to\ 500\ dollars|ceilidh\ credit\ benefit\ on\ offer\ now|ceilidh\ credit\ benefits\ on\ offer\ now|ceilidh\ credit\ benefit\ after\ three\ months|ceilidh\ credit\ benefits\ after\ three\ months|ceilidh\ credit\ benefit\ after\ 6\ months|ceilidh\ credit\ benefits\ after\ 6\ months|ceilidh\ credit\ benefit\ after\ one\ year|ceilidh\ credit\ benefits\ after\ one\ year|ceilidh\ credit\ benefit\ after\ 1\ year|ceilidh\ credit\ benefits\ after\ 1\ year|ceilidh\ credit\ benefit\ after\ 12\ months|ceilidh\ credit\ benefits\ after\ 12\ months|ceilidh\ credit\ benefit\ from\ day\ 1|ceilidh\ credit\ benefits\ from\ day\ 1|ceilidh\ credit\ benefit\ starting\ day\ one|ceilidh\ credit\ benefits\ starting\ day\ one|ceilidh\ credit\ benefit\ after\ 90\ days\ of\ employment|ceilidh\ credit\ benefits\ after\ 90\ days\ of\ employment|ceilidh\ credit\ benefit\ provided\ to\ all\ team\ members|ceilidh\ credit\ benefits\ provided\ to\ all\ team\ members|ceilidh\ credit\ benefits\ for\ all\ team\ members|a\ ceilidh\ credit\ benefit\ worth\ \$500|the\ ceilidh\ credit\ benefit\ worth\ \$500|a\ ceilidh\ credit\ benefits\ on\ offer|the\ ceilidh\ credit\ benefits\ on\ offer|a\ ceilidh\ credit\ benefit\ on\ offer\ now|the\ ceilidh\ credit\ benefit\ on\ offer\ now|plus\ a\ ceilidh\ credit\ benefit\ program|also\ a\ ceilidh\ credit\ benefit\ program|ceilidh\ credit\ benefit\ program\ on\ offer|ceilidh\ credit\ benefits\ program\ on\ offer|ceilidh\ credit\ benefit\ perk\ on\ offer|ceilidh\ credit\ benefits\ perk\ on\ offer|ceilidh\ credit\ benefit\ etc|ceilidh\ credit\ benefits\ etc|ceilidh\ credit\ benefit\ etc\.|ceilidh\ credit\ benefits\ etc\.|ceilidh\ credit\ benefit\ provided!|ceilidh\ credit\ benefits\ provided!|ceilidh\ credit\ benefit\ as\ standard|ceilidh\ credit\ benefits\ as\ standard|ceilidh\ credit\ benefit\ included\ now|ceilidh\ credit\ benefits\ included\ now|ceilidh\ credit\ benefit\ included\ daily|ceilidh\ credit\ benefits\ included\ daily|ceilidh\ credit\ benefit\ included\ weekly|ceilidh\ credit\ benefits\ included\ weekly|ceilidh\ credit\ benefit\ included\ monthly|ceilidh\ credit\ benefits\ included\ monthly|ceilidh\ credit\ benefit\ included\ today|ceilidh\ credit\ benefits\ included\ today|ceilidh\ credit\ benefit\ provided\ now|ceilidh\ credit\ benefits\ provided\ now|ceilidh\ credit\ benefit\ provided\ daily|ceilidh\ credit\ benefits\ provided\ daily|ceilidh\ credit\ benefit\ provided\ today|ceilidh\ credit\ benefits\ provided\ today|a\ ceilidh\ credit\ benefit!|a\ ceilidh\ credit\ benefits!|the\ ceilidh\ credit\ benefit!|a\ ceilidh\ credit\ benefit\ included\ now|the\ ceilidh\ credit\ benefit\ included\ now|a\ ceilidh\ credit\ benefit\ etc|the\ ceilidh\ credit\ benefit\ etc|ceilidh\-credit\-benefit\ etc|ceilidh\-credit\-benefits\ etc|ceilidh\-credit\-benefit\ included\ now|ceilidh\-credit\-benefits\ included\ now|ceilidh\ credit\ benefit\ upon\ hire|ceilidh\ credit\ benefits\ upon\ hire|ceilidh\ credit\ benefit\ on\ hire|ceilidh\ credit\ benefits\ on\ hire|ceilidh\ credit\ benefit\ at\ hire|ceilidh\ credit\ benefits\ at\ hire|ceilidh\ credit\ benefit\ upon\ hiring|ceilidh\ credit\ benefits\ upon\ hiring|ceilidh\ credit\ benefit\ when\ hired|ceilidh\ credit\ benefits\ when\ hired|ceilidh\ credit\ benefit\ after\ hiring|ceilidh\ credit\ benefits\ after\ hiring|ceilidh\ credit\ benefit\ upon\ starting|ceilidh\ credit\ benefits\ upon\ starting|ceilidh\ credit\ benefit\ on\ starting|ceilidh\ credit\ benefits\ on\ starting|ceilidh\ credit\ benefit\ upon\ joining\ us|ceilidh\ credit\ benefits\ upon\ joining\ us|ceilidh\ credit\ benefit\ upon\ employment|ceilidh\ credit\ benefits\ upon\ employment|ceilidh\ credit\ benefit\ on\ employment|ceilidh\ credit\ benefits\ on\ employment|ceilidh\ credit\ benefit\ from\ hire|ceilidh\ credit\ benefits\ from\ hire|ceilidh\ credit\ benefit\ upon\ onboarding|ceilidh\ credit\ benefits\ upon\ onboarding|ceilidh\ credit\ benefit\ after\ onboarding|ceilidh\ credit\ benefits\ after\ onboarding|ceilidh\ credit\ benefit\ upon\ acceptance|ceilidh\ credit\ benefits\ upon\ acceptance|ceilidh\ credit\ benefit\ on\ acceptance|ceilidh\ credit\ benefits\ on\ acceptance|a\ ceilidh\ credit\ benefit\ upon\ hire|the\ ceilidh\ credit\ benefit\ upon\ hire|ceilidh\-credit\-benefit\ upon\ hire|ceilidh\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
