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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polo\ voucher\ benefit|polo\ voucher\ benefit\ program|polo\ voucher\ provided\ benefit|polo\ voucher\ allowance\ benefit|polo\ voucher\ stipend\ benefit|polo\ voucher\ coverage\ benefit|polo\ voucher\ perk\ benefit\ program|polo\ voucher\ access\ benefit\ program|polo\ voucher\ benefit\ provided|employee\ polo\ voucher\ benefit|polo\ voucher\ benefit\ program\ provided|polo\ voucher\ benefits|polo\ voucher\ benefit\ included|polo\ voucher\ benefit\ package|includes\ polo\ voucher\ benefit|free\ polo\ voucher\ benefit|polo\ voucher\ benefit\-program|polo\-voucher\ benefit\-program|polo\ voucher\ benefit\ plan|polo\ voucher\ benefit\ offered|polo\ voucher\ benefits\ program|polo\ voucher\-benefit|polo\-voucher\ benefit|polo\-voucher\-benefit|polo\ voucher\-benefit\ program|polo\ voucher\ benefits\ package|employee\ polo\ voucher\ benefits|polo\ voucher\ benefits\ included|polo\-voucher\ benefits|polo\ voucher\ benefits\ plan|polo\ voucher\ benefits\ offered|includes\ polo\ voucher\ benefits|free\ polo\ voucher\ benefits|a\ polo\ voucher\ benefit|the\ polo\ voucher\ benefit|\(polo\ voucher\ benefit\)|polo\ voucher\ benefit\?|polo\ voucher\ benefit:|polo\ voucher\ benefits\ program\ provided|polo–voucher\ benefit|a\ polo\ voucher\ benefits|the\ polo\ voucher\ benefits|free\ polo\ voucher\ benefits\ program|includes\ polo\ voucher\ benefit\ program|free\ polo\ voucher\ benefit\ program|polo\ voucher\ benefit\ available|polo\ voucher\ benefits\ available|employee\ polo\ voucher\ benefits\ program|our\ polo\ voucher\ benefit|with\ polo\ voucher\ benefit|polo\ voucher–benefit|polo\ voucher\ benefit\ for\ employees|polo\ voucher\ benefits\ for\ employees|polo\ voucher\ benefit\ for\ all\ employees|polo\ voucher\ benefits\ for\ all\ employees|polo\ voucher\ benefit\ for\ staff|polo\ voucher\ benefits\ for\ staff|polo\ voucher\ benefit\ for\ all\ staff|polo\ voucher\ benefits\ for\ all\ staff|polo—voucher\ benefit|polo\ voucher—benefit|polo—voucher\ benefits|polo\ voucher—benefits|polo–voucher\ benefits|polo\ voucher–benefits|polo\ voucher\-benefits|polo\-voucher\-benefits|polo\ voucher\-benefits\ program|polo\-voucher\ benefits\ program|polo\-voucher\ benefit\ program|polo\-voucher\ benefit\ plan|polo\-voucher\ benefits\ plan|polo\ voucher\ benefit\ programs|polo\ voucher\ benefits\ programs|polo\ voucher\ benefits\-program|polo–voucher\ benefit\ program|polo—voucher\ benefit\ program|a\ polo\ voucher\ benefit\ program|the\ polo\ voucher\ benefit\ program|a\ polo\ voucher\ benefits\ program|polo–voucher–benefit|polo–voucher–benefits|polo—voucher—benefit|polo\ voucher\ benefit\ for\ team|polo\ voucher\ benefits\ for\ team|polo\ voucher\ benefit\ for\ the\ team|polo\ voucher\ benefits\ for\ the\ team|including\ polo\ voucher\ benefit|including\ polo\ voucher\ benefits|includes\ a\ polo\ voucher\ benefit|includes\ the\ polo\ voucher\ benefit|including\ a\ polo\ voucher\ benefit|including\ the\ polo\ voucher\ benefit|your\ polo\ voucher\ benefit|polo\ voucher\ benefit\ packages|polo\ voucher\ benefit\ plans|polo\ voucher\ benefits\ packages|polo\ voucher\ benefits\ plans|polo\ voucher\ benefit\ for\ everyone|polo\ voucher\ benefits\ for\ everyone|polo\ voucher\ benefit\ for\ members|polo\ voucher\ benefit\ for\ workers|polo—voucher—benefits|polo\ voucher\ benefit\ for\ team\ members|polo\ voucher\ benefits\ for\ team\ members|polo\ voucher\ benefit\ for\ colleagues|polo\ voucher\ benefits\ for\ colleagues|polo\ voucher\ benefit\ for\ teammates|polo\ voucher\ benefits\ for\ teammates|polo\ voucher\ benefits\ for\ workers|polo\ voucher\ benefit\ for\ all\ workers|polo\ voucher\ benefit\ for\ personnel|polo\ voucher\ benefits\ for\ personnel|polo\ voucher\ benefits\ for\ all\ workers|polo\ voucher\ benefit\ for\ all\ colleagues|polo\ voucher\ benefits\ for\ all\ colleagues|polo\ voucher\ benefit\ for\ all\ teammates|polo\ voucher\ benefits\ for\ all\ teammates|polo\ voucher\ benefit\ for\ all\ personnel|polo\ voucher\ benefits\ for\ all\ personnel|polo\ voucher\ benefits\ for\ all\ members|polo\ voucher\ benefit\ for\ all\ members|polo\ voucher\ benefit\ program\ for\ employees|polo\ voucher\ benefits\ program\ for\ employees|polo\ voucher\ benefit\ plan\ for\ staff|polo\ voucher\ benefits\ plan\ for\ staff|polo\ voucher\ benefit\ program\ for\ staff|polo\ voucher\ benefit\ plan\ for\ employees|polo\ voucher\ benefits\ program\ for\ staff|polo\ voucher\ benefits\ plan\ for\ employees|polo\ voucher\ benefit\ for\ our\ staff|polo\ voucher\ benefits\ for\ our\ staff|polo\ voucher\ benefit\ for\ our\ team|polo\ voucher\ benefits\ for\ our\ team|polo\ voucher\ benefit\ for\ our\ employees|employee\ polo\ voucher\ benefit\ program|employee\ polo\ voucher\ benefit\ plan|employees\ polo\ voucher\ benefit\ program|staff\ polo\ voucher\ benefit\ program|monthly\ polo\ voucher\ benefit|monthly\ polo\ voucher\ benefits|monthly\ polo\ voucher\ benefit\ program|monthly\ polo\ voucher\ benefits\ program|monthly\ polo\ voucher\ benefit\ plan|monthly\ polo\ voucher\ benefits\ plan|free\ polo\ voucher\ benefit\ plan|free\ polo\ voucher\ benefits\ plan|polo\ voucher\ benefit\ plan\ provided|polo\ voucher\ benefits\ plan\ provided|polo\ voucher\ benefit\ package\ provided|our\ polo\ voucher\ benefits|polo\-voucher\ benefit\ for\ staff|polo\-voucher\ benefits\ for\ staff|polo\-voucher\ benefit\ for\ employees|polo\-voucher\ benefit\ for\ team|polo\-voucher\ benefit\ for\ all\ employees|polo\-voucher\ benefit\ for\ all\ staff|polo\ voucher\ benefit\ for\ contractors|polo\ voucher\ benefits\ for\ contractors|polo\ voucher\ benefit\ scheme|polo\ voucher\ benefits\ scheme|a\ polo\-voucher\-benefit|a\ polo\-voucher\ benefit|a\ polo\ voucher\-benefit|the\ polo\-voucher\-benefit|the\ polo\-voucher\ benefits|the\ polo\ voucher\-benefits|the\ polo\-voucher\-benefits|polo\-voucher\ benefits\ programs|polo\-voucher\-benefits\ programs|polo\ voucher\-benefits\ programs|annual\ polo\ voucher\ benefit|annual\ polo\ voucher\ benefits|annual\ polo\ voucher\ benefit\ program|annual\ polo\ voucher\ benefit\ plan|polo\ voucher\ benefit\ for\ interns|polo\ voucher\ benefits\ for\ interns|polo\ voucher\ benefit\ program\ for\ interns|generous\ polo\ voucher\ benefit|generous\ polo\ voucher\ benefits|polo\ voucher\ benefit\ for\ you|polo\ voucher\ benefits\ for\ you|with\ a\ polo\ voucher\ benefit|with\ a\ polo\ voucher\ benefits|polo\ voucher\ benefit\ program\ for\ team|polo\ voucher\ benefits\ program\ for\ team|polo\ voucher\ benefit\ plan\ for\ team|polo\ voucher\ benefits\ plan\ for\ team|polo\ voucher\ benefit\ program\ for\ the\ team|polo\ voucher\ benefit\ plan\ for\ the\ team|polo\ voucher\ benefit\ program\ for\ our\ team|polo\ voucher\ benefit\ plan\ for\ our\ team|polo\ voucher\ benefit\ package\ for\ team|polo\ voucher\ benefits\ package\ for\ team|polo\ voucher\ benefit\ programs\ for\ team|polo\ voucher\ benefit\ plans\ for\ team|polo\ voucher\ benefit\ for\ new\ hires|polo\ voucher\ benefits\ for\ new\ hires|polo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ polo\ voucher\ benefit|quarterly\ polo\ voucher\ benefits|quarterly\ polo\ voucher\ benefit\ program|quarterly\ polo\ voucher\ benefit\ plan|polo\ vouchers\ benefit|polo\ vouchers\ benefits|polo\ voucher\ benefit\ monthly|polo\ voucher\ benefits\ monthly|wellness\ polo\ voucher\ benefit|polo\ voucher\ benefit\.\.\.|polo\ voucher\ benefit\ program\ for\ all\ employees|polo\ voucher\ benefit\ plan\ for\ all\ staff|polo\ voucher\ benefit\ package\ for\ employees|polo\ voucher\ benefit\ program\ for\ contractors|polo\ voucher\ benefit\ scheme\ for\ employees|polo\ voucher\ benefit\ for\ all\ team\ members|polo\ voucher\ benefit\ available\ for\ employees|polo\ voucher\ benefit\ included\ for\ staff|polo\ voucher\ benefit\ stipend|polo\ voucher\ benefit\ of\ \$100|polo\ voucher\ benefits\ program\ for\ all\ employees|polo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ polo\ voucher\ benefit|free\ monthly\ polo\ voucher\ benefits|monthly\ free\ polo\ voucher\ benefit|free\ weekly\ polo\ voucher\ benefit|free\ annual\ polo\ voucher\ benefit|free\ quarterly\ polo\ voucher\ benefit|weekly\ polo\ voucher\ benefit|weekly\ polo\ voucher\ benefits|daily\ polo\ voucher\ benefit|daily\ polo\ voucher\ benefits|generous\ polo\ voucher\ benefit\ program|generous\ polo\ voucher\ benefits\ program|generous\ polo\ voucher\ benefit\ plan|generous\ polo\ voucher\ benefit\ package|monthly\ polo\ voucher\ benefit\ package|monthly\ polo\ voucher\ benefits\ package|annual\ polo\ voucher\ benefit\ package|quarterly\ polo\ voucher\ benefit\ package|weekly\ polo\ voucher\ benefit\ package|monthly\ polo\ voucher\ stipend\ benefit|polo\ voucher\ benefit\ entitlement|polo\ voucher\ benefits\ entitlement|polo\ voucher\ benefit\ offer|polo\ voucher\ benefits\ offer|polo\ voucher\ benefit\ perk|polo\ voucher\ benefits\ perk|polo\ voucher\ benefit\ available\ for\ staff|polo\ voucher\ benefit\ \(included\)|polo\ voucher\ benefits\ \(included\)|free\ polo\ voucher\ benefit\ for\ staff|free\ polo\ voucher\ benefits\ for\ staff|free\ polo\ voucher\ benefit\ for\ employees|free\ polo\ voucher\ benefits\ for\ employees|free\ polo\ voucher\ benefit\ for\ team|free\ polo\ voucher\ benefit\ for\ all\ staff|free\ polo\ voucher\ benefit\ for\ our\ staff|free\ polo\ voucher\ benefit\ for\ our\ team|our\ polo\ voucher\ benefit\ program|our\ polo\ voucher\ benefits\ program|our\ polo\ voucher\ benefit\ plan|our\ polo\ voucher\ benefits\ plan|our\ polo\ voucher\ benefit\ package|our\ polo\ voucher\ benefits\ package|your\ polo\ voucher\ benefit\ program|your\ polo\ voucher\ benefit\ plan|polo\ voucher\ benefit\ for\ remote\ staff|polo\ voucher\ benefits\ for\ remote\ staff|polo\ voucher\ benefit\ for\ remote\ employees|polo\ voucher\ benefits\ for\ remote\ employees|polo\ voucher\ benefit\ for\ remote\ team|polo\ voucher\ benefit\ for\ remote\ workers|polo\ voucher\ benefit\ for\ remote\ team\ members|remote\ polo\ voucher\ benefit|remote\ polo\ voucher\ benefits|remote\ polo\ voucher\ benefit\ program|polo\ voucher\ benefit\ for\ hybrid\ staff|polo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ polo\ voucher\ benefit|polo\ voucher\ benefit\ for\ on\-site\ staff|staff\ polo\ voucher\ benefit|staff\ polo\ voucher\ benefits|polo\ voucher\ benefit\ schemes|polo\ voucher\ benefits\ schemes|polo\ voucher\ benefit\ of\ \$50|polo\ voucher\ benefits\ of\ \$50|polo\ voucher\ benefit\ of\ \$25|polo\ voucher\ benefit\ of\ \$200|monthly\ free\ polo\ voucher\ benefits|free\ monthly\ polo\ voucher\ benefit\ program|with\ polo\ voucher\ benefits|with\ the\ polo\ voucher\ benefit|with\ the\ polo\ voucher\ benefits|our\ polo\ voucher\ benefit\ for\ staff|our\ polo\ voucher\ benefits\ for\ staff|our\ polo\ voucher\ benefit\ for\ employees|our\ polo\ voucher\ benefit\ for\ team|your\ polo\ voucher\ benefit\ for\ staff|polo\ voucher\ benefits\ provided|polo\ voucher\ benefit\ provided\ for\ staff|weekly\ polo\ voucher\ benefit\ program|weekly\ polo\ voucher\ benefits\ program|weekly\ polo\ voucher\ benefit\ plan|daily\ polo\ voucher\ benefit\ program|polo\ voucher\ benefit\ for\ part\-timers|polo\ voucher\ benefits\ for\ part\-timers|polo\ voucher\ benefit\ for\ part\-time\ staff|polo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ polo\ voucher\ benefit|complimentary\ polo\ voucher\ benefits|polo\ voucher\ benefit\ for\ vendors|polo\ voucher\ benefits\ for\ vendors|polo\ voucher\ benefit\ onsite|polo\ voucher\ benefits\ onsite|polo\ voucher\ benefit\ on\-site|polo\ voucher\ benefit\ for\ seasonal\ staff|polo\ voucher\ benefits\ for\ seasonal\ staff|polo\ voucher\ benefit\ for\ temporary\ staff|polo\ voucher\ benefits\ for\ temporary\ staff|polo\ voucher\ benefit\ for\ contract\ staff|polo\ voucher\ benefits\ for\ contract\ staff|polo\ voucher\ benefits\ for\ on\-site\ staff|polo\ voucher\ benefits\ for\ on\-site\ employees|polo\ voucher\ benefits\ for\ hybrid\ staff|polo\ voucher\ benefits\ for\ hybrid\ employees|polo\ voucher\ benefit\ for\ hybrid\ team|polo\ voucher\ benefits\ for\ hybrid\ team|polo\ voucher\ benefits\ for\ remote\ workers|polo\ voucher\ benefit\ for\ on\-site\ team|polo\ voucher\ benefits\ for\ on\-site\ team|polo\ voucher\ benefit\ for\ on\-site\ workers|polo\ voucher\ benefits\ for\ on\-site\ workers|polo\ voucher\ benefit\ included\ for\ everyone|polo\ voucher\ benefits\ included\ for\ everyone|polo\ voucher\ benefit\ \(free\)|polo\ voucher\ benefits\ \(free\)|polo\ voucher\ benefit\ for\ seasonal\ employees|polo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ polo\ voucher\ benefit|temporary\ polo\ voucher\ benefit|polo\ voucher\ benefit\ for\ seasonal\ workers|polo\ voucher\ benefits\ for\ seasonal\ workers|polo\ voucher\ benefit\ for\ contract\ workers|polo\ voucher\ benefits\ for\ contract\ workers|polo\ voucher\ benefit\ for\ hybrid\ workers|polo\ voucher\ benefits\ for\ hybrid\ workers|polo\ voucher\ benefit\ options|polo\ voucher\ benefits\ options|polo\ voucher\ benefit\ option|polo\ voucher\ benefit\ for\ volunteers|polo\ voucher\ benefits\ for\ volunteers|polo\ voucher\ benefits\?|polo\ voucher\ benefits:|polo\ voucher\ benefits\.|polo\ voucher\ benefits!|polo\ voucher\ benefits\)|polo\ voucher\ benefit\ included\ for\ all|employees\ polo\ voucher\ benefit|employees\ polo\ voucher\ benefits|a\ polo\ voucher\ benefit\ for\ employees|a\ polo\ voucher\ benefit\ for\ staff|the\ polo\ voucher\ benefit\ for\ employees|the\ polo\ voucher\ benefit\ for\ staff|polo\ voucher\ benefit\ for\ the\ whole\ team|polo\ voucher\ benefits\ for\ the\ whole\ team|polo\ voucher\ benefit\ for\ everybody|polo\ voucher\ benefits\ for\ everybody|paid\ polo\ voucher\ benefit|paid\ polo\ voucher\ benefits|polo\ voucher\ benefit\ reimbursement|polo\ voucher\ benefits\ reimbursement|polo\ voucher\ benefit\ for\ new\ staff|polo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ polo\ voucher\ benefit|includes\ generous\ polo\ voucher\ benefit|polo\ voucher\ benefit\ for\ new\ employees|polo\ voucher\ benefits\ for\ new\ employees|polo\ voucher\ benefit\ for\ all|polo\ voucher\ benefits\ for\ all|polo\ voucher\ benefit\ for\ the\ staff|polo\ voucher\ benefits\ for\ the\ staff|polo\ voucher\ benefit\ for\ the\ employees|polo\ voucher\ benefits\ for\ the\ employees|polo\ voucher\ benefit\ for\ people|polo\ voucher\ benefits\ for\ people|polo\ voucher\ benefit\ for\ the\ office|polo\ voucher\ benefits\ for\ the\ office|offers\ polo\ voucher\ benefit|offers\ polo\ voucher\ benefits|polo\ voucher\ benefit\ at\ no\ cost|polo\ voucher\ benefits\ at\ no\ cost|polo\ voucher\ benefit\ annually|polo\ voucher\ benefits\ annually|polo\ voucher\ benefit\ yearly|polo\ voucher\ benefits\ yearly|polo\ voucher\ benefit\ for\ staff\ members|polo\ voucher\ benefits\ for\ staff\ members|polo\ voucher\ benefit\ of\ \$75|polo\ voucher\ benefit\ of\ \$150|polo\ voucher\ benefit\ of\ \$1000|yearly\ polo\ voucher\ benefit|yearly\ polo\ voucher\ benefits|we\ offer\ a\ polo\ voucher\ benefit|we\ offer\ polo\ voucher\ benefit|polo\ voucher\ benefit\ applies|polo\ voucher\ benefits\ apply|polo\ voucher\ benefit\ eligibility|polo\ voucher\ benefits\ eligibility|polo\ voucher\ benefit\ for\ freelancers|polo\ voucher\ benefits\ for\ freelancers|polo\ voucher\ benefit\ for\ gig\ workers|polo\ voucher\ benefit\ for\ shift\ workers|polo\ voucher\ benefit\ for\ night\ staff|polo\ voucher\ benefit\ for\ weekend\ staff|polo\ voucher\ benefit\ for\ hourly\ staff|polo\ voucher\ benefit\ for\ managers|polo\ voucher\ benefit\ for\ directors|polo\ voucher\ benefit\ for\ drivers|polo\ voucher\ benefit\ for\ nurses|polo\ voucher\ benefit\ for\ trainees|polo\ voucher\ benefit\ for\ part\-time\ workers|polo\ voucher\ benefits\ for\ part\-time\ workers|polo\ voucher\ benefit\ for\ full\-time\ workers|polo\ voucher\ benefits\ for\ full\-time\ workers|polo\ voucher\ benefit\ for\ our\ contractors|polo\ voucher\ benefits\ for\ our\ contractors|polo\ voucher\ benefit\ of\ \$250|polo\ voucher\ benefit\ of\ \$300|polo\ voucher\ benefit\ worth\ \$100|polo\ voucher\ benefit\ worth\ \$500|polo\ voucher\ benefit\ up\ to\ \$100|polo\ voucher\ benefits\ up\ to\ \$100|polo\ voucher\ benefit\ \(monthly\)|polo\ voucher\ benefits\ \(monthly\)|polo\ voucher\ benefit\ \(remote\)|polo\ voucher\ benefit\ \(for\ employees\)|polo\ voucher\ benefit\ subsidy|polo\ voucher\ benefit\ discount|polo\ voucher\ benefit\ voucher|subsidized\ polo\ voucher\ benefit|subsidized\ polo\ voucher\ benefits|company\ polo\ voucher\ benefit|company\ polo\ voucher\ benefits|polo\ voucher\ benefit\ –\ program|polo\ voucher\ benefit\ –\ included|polo\ voucher\ benefit!!|polo\ voucher\ benefits!!|polo\ voucher\ benefit!\?|polo\ voucher\ benefit\ for\ students|polo\ voucher\ benefits\ for\ students|polo\ voucher\ benefit\ for\ learners|polo\ voucher\ benefits\ for\ learners|polo\ voucher\ benefit\ for\ pupils|polo\ voucher\ benefit\ for\ teachers|polo\ voucher\ benefit\ for\ parents|polo\ voucher\ benefit\ for\ graduates|polo\ voucher\ benefit\ for\ alumni|polo\ voucher\ benefit\ for\ a\ student|student\ polo\ voucher\ benefit|student\ polo\ voucher\ benefits|polo\ voucher\ benefit\ credit|polo\ voucher\ benefits\ credit|polo\ voucher\ benefit\ credits|polo\ voucher\ benefit\ worth\ \$250|polo\ voucher\ benefits\ worth\ \$250|polo\ voucher\ benefit\ worth\ \$50|polo\ voucher\ benefit\ worth\ \$200|polo\ voucher\ benefit\ worth\ \$75|polo\ voucher\ benefit\ worth\ \$150|polo\ voucher\ benefit\ of\ \$500|polo\ voucher\ benefits\ of\ \$500|polo\ voucher\ benefit\ up\ to\ \$250|polo\ voucher\ benefits\ up\ to\ \$250|polo\ voucher\ benefit\ allowance|polo\ voucher\ benefits\ allowance|polo\ voucher\ benefit\ cashback|polo\ voucher\ benefit\ rebate|polo\ voucher\ benefit\ refund|polo\ voucher\ benefit\-programs|polo\ voucher\ benefits\-programs|polo\ voucher\ benefit\-plans|polo\ voucher\ benefit\-packages|polo\ voucher\ benefit–program|polo\ voucher\ benefit–programs|polo\ voucher\ benefit–plan|polo\ voucher\ benefit–plans|polo\ voucher\ benefit–package|polo\ voucher\ benefit–packages|polo\ voucher\ benefits–program|polo\ voucher\ benefits–programs|polo\ voucher\ benefit—program|polo\ voucher\ benefit—programs|polo\ voucher\ benefit—plan|polo\ voucher\ benefit—package|polo\ voucher\ benefit\ \(staff\)|polo\ voucher\ benefits\ \(staff\)|polo\ voucher\ benefit\ \(employees\)|polo\ voucher\ benefit\ \(team\)|polo\ voucher\ benefit\ \(all\ staff\)|polo\ voucher\ benefit\ \(everyone\)|polo\ voucher\ benefit\ \(for\ staff\)|no\ polo\ voucher\ benefit|no\ polo\ voucher\ benefits|polo\ voucher\ benefit\ policy|polo\ voucher\ benefits\ policy|polo\ voucher\ benefit\ policies|polo\ voucher\ benefits–plan|polo\ voucher\ benefits–plans|polo\ voucher\ benefits–package|polo\ voucher\ benefits–packages|polo\ voucher\ benefits—program|polo\ voucher\ benefits—programs|polo\ voucher\ benefits—plan|polo\ voucher\ benefits—plans|polo\ voucher\ benefits—package|polo\ voucher\ benefits—packages|polo\ voucher\ benefit—plans|polo\ voucher\ benefit—packages|polo\ voucher\ benefit\-perk|polo\ voucher\ benefit\-perks|polo\ voucher\ benefits\-perk|polo\ voucher\ benefit\-scheme|polo\ voucher\ benefit\-schemes|polo\ voucher\ benefit\-option|polo\ voucher\ benefit\-options|polo\ voucher\ benefit\-policy|polo\ voucher\ benefit\-policies|polo\ voucher\ benefit\-entitlement|polo\ voucher\ benefit\-reimbursement|polo\ voucher\ benefit\-stipend|polo\ voucher\ benefit\-allowance|a\ polo\ voucher\ benefit\ plan|a\ polo\ voucher\ benefit\ plans|a\ polo\ voucher\ benefit\ package|a\ polo\ voucher\ benefit\ packages|a\ polo\ voucher\ benefits\ plan|a\ polo\ voucher\ benefits\ package|a\ polo\ voucher\ benefit\ perk|a\ polo\ voucher\ benefit\ scheme|a\ polo\ voucher\ benefit\ policy|the\ polo\ voucher\ benefit\ plan|the\ polo\ voucher\ benefit\ package|the\ polo\ voucher\ benefits\ plan|the\ polo\ voucher\ benefits\ package|the\ polo\ voucher\ benefit\ perk|the\ polo\ voucher\ benefit\ scheme|polo\ voucher\ benefit\ today|polo\ voucher\ benefits\ today|polo\ voucher\ benefit\ now|polo\ voucher\ benefits\ now|polo\ voucher\ benefit\ plan\ today|polo\ voucher\ benefit\ program\ today|polo\ voucher\ benefit\ of\ \$400|polo\ voucher\ benefits\ of\ \$400|polo\ voucher\ benefit\ worth\ \$400|polo\ voucher\ benefits\ worth\ \$400|polo\ voucher\ benefit\ up\ to\ \$400|polo\ voucher\ benefits\ up\ to\ \$400|polo\ voucher\ benefit\ of\ \$600|polo\ voucher\ benefits\ of\ \$600|polo\ voucher\ benefit\ worth\ \$600|polo\ voucher\ benefits\ worth\ \$600|polo\ voucher\ benefit\ up\ to\ \$600|polo\ voucher\ benefits\ up\ to\ \$600|polo\ voucher\ benefit\ of\ \$800|polo\ voucher\ benefits\ of\ \$800|polo\ voucher\ benefit\ worth\ \$800|polo\ voucher\ benefits\ worth\ \$800|polo\ voucher\ benefit\ up\ to\ \$800|polo\ voucher\ benefits\ up\ to\ \$800|polo\ voucher\ benefit\ for\ dads|polo\ voucher\ benefits\ for\ dads|polo\ voucher\ benefit\ for\ fathers|polo\ voucher\ benefits\ for\ fathers|polo\ voucher\ benefits\ for\ parents|polo\ voucher\ benefit\ for\ crew|polo\ voucher\ benefits\ for\ crew|polo\ voucher\ benefit\ for\ aides|polo\ voucher\ benefits\ for\ aides|polo\ voucher\ benefit\ for\ temps|polo\ voucher\ benefits\ for\ temps|polo\ voucher\ benefit\ for\ helpers|polo\ voucher\ benefits\ for\ helpers|polo\ voucher\ benefit\ for\ apprentices|polo\ voucher\ benefits\ for\ apprentices|polo\ voucher\ benefit\ for\ applicants|polo\ voucher\ benefits\ for\ applicants|polo\ voucher\ benefit\ for\ candidates|polo\ voucher\ benefits\ for\ candidates|polo\ voucher\ benefit\ for\ executives|polo\ voucher\ benefits\ for\ executives|polo\ voucher\ benefit\ bonus|polo\ voucher\ benefits\ bonus|polo\ voucher\ benefit\ grant|polo\ voucher\ benefits\ grant|polo\ voucher\ benefit\ points|polo\ voucher\ benefits\ points|polo\ voucher\ benefit\ reward|polo\ voucher\ benefits\ reward|polo\ voucher\ benefit\ coverage|polo\ voucher\ benefits\ coverage|polo\ voucher\ benefit\ fund|polo\ voucher\ benefits\ fund|polo\ voucher\ benefit\ support|polo\ voucher\ benefits\ support|additional\ polo\ voucher\ benefit|additional\ polo\ voucher\ benefits|extra\ polo\ voucher\ benefit|extra\ polo\ voucher\ benefits|polo\ voucher\ benefit\ \$400|polo\ voucher\ benefits\ \$400|polo\ voucher\ benefit\ \$600|polo\ voucher\ benefits\ \$600|polo\ voucher\ benefit\ \$800|polo\ voucher\ benefits\ \$800|polo\ voucher\ benefit\ \$900|polo\ voucher\ benefits\ \$900|polo\ voucher\ benefit\ of\ \$900|polo\ voucher\ benefits\ of\ \$900|polo\ voucher\ benefit\ worth\ \$900|polo\ voucher\ benefits\ worth\ \$900|polo\ voucher\ benefit\ up\ to\ \$900|polo\ voucher\ benefits\ up\ to\ \$900|polo\ voucher\ benefit\ for\ moms|polo\ voucher\ benefits\ for\ moms|polo\ voucher\ benefit\ for\ mothers|polo\ voucher\ benefits\ for\ mothers|polo\ voucher\ benefit\ for\ kids|polo\ voucher\ benefits\ for\ kids|polo\ voucher\ benefit\ for\ children|polo\ voucher\ benefits\ for\ children|polo\ voucher\ benefit\ for\ seniors|polo\ voucher\ benefits\ for\ seniors|polo\ voucher\ benefit\ for\ retirees|polo\ voucher\ benefits\ for\ retirees|polo\ voucher\ benefit\ for\ veterans|polo\ voucher\ benefits\ for\ veterans|polo\ voucher\ benefit\ for\ spouses|polo\ voucher\ benefits\ for\ spouses|polo\ voucher\ benefit\ for\ partners|polo\ voucher\ benefits\ for\ partners|polo\ voucher\ benefit\ for\ families|polo\ voucher\ benefits\ for\ families|polo\ voucher\ benefit\ for\ dependents|polo\ voucher\ benefits\ for\ dependents|polo\ voucher\ benefit\ card|polo\ voucher\ benefits\ card|polo\ voucher\ benefit\ pass|polo\ voucher\ benefits\ pass|polo\ voucher\ benefit\ access|polo\ voucher\ benefits\ access|polo\ voucher\ benefit\ entry|polo\ voucher\ benefits\ entry|polo\ voucher\ benefit\ \$1000|polo\ voucher\ benefits\ \$1000|polo\ voucher\ benefit\ worth\ \$1000|polo\ voucher\ benefits\ worth\ \$1000|polo\ voucher\ benefit\ up\ to\ \$1000|polo\ voucher\ benefits\ up\ to\ \$1000|polo\ voucher\ benefit\ \$125|polo\ voucher\ benefits\ \$125|polo\ voucher\ benefit\ \$175|polo\ voucher\ benefits\ \$175|polo\ voucher\ benefit\ for\ grandparents|polo\ voucher\ benefits\ for\ grandparents|polo\ voucher\ benefit\ for\ toddlers|polo\ voucher\ benefits\ for\ toddlers|polo\ voucher\ benefit\ for\ infants|polo\ voucher\ benefits\ for\ infants|polo\ voucher\ benefit\ for\ babies|polo\ voucher\ benefits\ for\ babies|polo\ voucher\ benefit\ for\ teens|polo\ voucher\ benefits\ for\ teens|polo\ voucher\ benefit\ for\ teenagers|polo\ voucher\ benefits\ for\ teenagers|polo\ voucher\ benefit\ for\ adults|polo\ voucher\ benefits\ for\ adults|polo\ voucher\ benefit\ for\ women|polo\ voucher\ benefits\ for\ women|polo\ voucher\ benefit\ for\ men|polo\ voucher\ benefits\ for\ men|polo\ voucher\ benefit\ for\ girls|polo\ voucher\ benefits\ for\ girls|polo\ voucher\ benefit\ for\ boys|polo\ voucher\ benefits\ for\ boys|polo\ voucher\ benefit\ ticket|polo\ voucher\ benefits\ ticket|polo\ voucher\ benefits\ voucher|polo\ voucher\ benefit\ membership|polo\ voucher\ benefits\ membership|polo\ voucher\ benefit\ subscription|polo\ voucher\ benefits\ subscription|polo\ voucher\ benefit\ \$1500|polo\ voucher\ benefits\ \$1500|polo\ voucher\ benefit\ worth\ \$1500|polo\ voucher\ benefits\ worth\ \$1500|polo\ voucher\ benefit\ up\ to\ \$1500|polo\ voucher\ benefits\ up\ to\ \$1500|polo\ voucher\ benefit\ \$225|polo\ voucher\ benefits\ \$225|polo\ voucher\ benefit\ \$275|polo\ voucher\ benefits\ \$275|polo\ voucher\ benefit\ is\ included|polo\ voucher\ benefits\ are\ included|polo\ voucher\ benefit\ is\ provided|polo\ voucher\ benefits\ are\ provided|polo\ voucher\ benefit\ \-\ included|polo\ voucher\ benefits\ \-\ included|polo\ voucher\ benefit\ \-\ provided|polo\ voucher\ benefits\ \-\ provided|a\ monthly\ polo\ voucher\ benefit|a\ monthly\ polo\ voucher\ benefits|the\ monthly\ polo\ voucher\ benefit|polo\ voucher\ benefit\ per\ month|polo\ voucher\ benefits\ per\ month|polo\ voucher\ benefit\ per\ year|polo\ voucher\ benefits\ per\ year|polo\ voucher\ benefit\ \(worth\ \$100\)|polo\ voucher\ benefits\ \(worth\ \$100\)|polo\ voucher\ benefit\ \&\ more|polo\ voucher\ benefits\ \&\ more|polo\ voucher\ benefit\ from\ day\ one|polo\ voucher\ benefits\ from\ day\ one|polo\ voucher\ benefit\ for\ every\ employee|polo\ voucher\ benefits\ for\ every\ employee|polo\ voucher\ benefit\ for\ each\ employee|polo\ voucher\ benefits\ for\ each\ employee|polo\ voucher\ benefit\ for\ every\ worker|polo\ voucher\ benefits\ for\ every\ worker|polo\ voucher\ benefit\ for\ each\ worker|polo\ voucher\ benefits\ for\ each\ worker|polo\ voucher\ benefit\ for\ employee|polo\ voucher\ benefits\ for\ employee|polo\ voucher\ benefit\ for\ worker|polo\ voucher\ benefits\ for\ worker|polo\ voucher\ benefit\ for\ all\ the\ staff|polo\ voucher\ benefits\ for\ all\ the\ staff|polo\ voucher\ benefit\ for\ all\ the\ employees|polo\ voucher\ benefits\ for\ all\ the\ employees|polo\ voucher\ benefit\ perks|polo\ voucher\ benefits\ perks|polo\ voucher\ benefit\ weekly|polo\ voucher\ benefits\ weekly|polo\ voucher\ benefit\ \$700|polo\ voucher\ benefits\ \$700|polo\ voucher\ benefit\ \$500|polo\ voucher\ benefits\ \$500|polo\ voucher\ benefit\ worth\ \$950|polo\ voucher\ benefits\ worth\ \$950|polo\ voucher\ benefit\ worth\ \$700|polo\ voucher\ benefits\ worth\ \$700|polo\ voucher\ benefit\ up\ to\ \$700|polo\ voucher\ benefits\ up\ to\ \$700|polo\ voucher\ benefit\ for\ sons|polo\ voucher\ benefits\ for\ sons|polo\ voucher\ benefit\ for\ daughters|polo\ voucher\ benefits\ for\ daughters|polo\ voucher\ benefit\ for\ siblings|polo\ voucher\ benefits\ for\ siblings|polo\ voucher\ benefit\ for\ brothers|polo\ voucher\ benefits\ for\ brothers|polo\ voucher\ benefit\ for\ sisters|polo\ voucher\ benefits\ for\ sisters|polo\ voucher\ benefit\ for\ husbands|polo\ voucher\ benefits\ for\ husbands|polo\ voucher\ benefit\ for\ wives|polo\ voucher\ benefits\ for\ wives|polo\ voucher\ benefit\ for\ grandchildren|polo\ voucher\ benefits\ for\ grandchildren|polo\ voucher\ benefit\ for\ nieces|polo\ voucher\ benefits\ for\ nieces|polo\ voucher\ benefit\ for\ nephews|polo\ voucher\ benefits\ for\ nephews|polo\ voucher\ benefit\ for\ uncles|polo\ voucher\ benefits\ for\ uncles|polo\ voucher\ benefit\ for\ aunts|polo\ voucher\ benefits\ for\ aunts|polo\ voucher\ benefit\ for\ cousins|polo\ voucher\ benefits\ for\ cousins|polo\ voucher\ benefit\ wallet|polo\ voucher\ benefits\ wallet|polo\ voucher\ benefit\ gift|polo\ voucher\ benefits\ gift|polo\ voucher\ benefit\ coupon|polo\ voucher\ benefits\ coupon|polo\ voucher\ benefit\ deal|polo\ voucher\ benefits\ deal|polo\ voucher\ benefit\ credit\ card|polo\ voucher\ benefits\ credit\ card|polo\ voucher\ benefit\ gift\ card|polo\ voucher\ benefits\ gift\ card|polo\ voucher\ benefit\ \$2000|polo\ voucher\ benefits\ \$2000|polo\ voucher\ benefit\ worth\ \$2000|polo\ voucher\ benefits\ worth\ \$2000|polo\ voucher\ benefit\ up\ to\ \$2000|polo\ voucher\ benefits\ up\ to\ \$2000|polo\ voucher\ benefit\ \$325|polo\ voucher\ benefits\ \$325|polo\ voucher\ benefit\ \$375|polo\ voucher\ benefits\ \$375|polo\ voucher\ benefit…|polo\ voucher\ benefits…|polo\ voucher\ benefit\ …|polo\ voucher\ benefits\ …|polo\ voucher\ benefit\-|polo\ voucher\ benefits\-|polo\ voucher\ benefit\ \-|polo\ voucher\ benefits\ \-|polo\ voucher\ benefit–|polo\ voucher\ benefits–|polo\ voucher\ benefit—|polo\ voucher\ benefits—|polo\ voucher\ benefit\ wallet\ for\ employees|polo\ voucher\ benefits\ wallet\ for\ employees|polo\ voucher\ benefit\ wallet\ for\ staff|polo\ voucher\ benefits\ wallet\ for\ staff|polo\ voucher\ benefit\ for\ in\-laws|polo\ voucher\ benefits\ for\ in\-laws|polo\ voucher\ benefit\ for\ stepchildren|polo\ voucher\ benefits\ for\ stepchildren|polo\ voucher\ benefit\ for\ stepkids|polo\ voucher\ benefits\ for\ stepkids|polo\ voucher\ benefit\ for\ foster\ children|polo\ voucher\ benefits\ for\ foster\ children|polo\ voucher\ benefit\ for\ adopted\ children|polo\ voucher\ benefits\ for\ adopted\ children|polo\ voucher\ benefit\ for\ godchildren|polo\ voucher\ benefits\ for\ godchildren|polo\ voucher\ benefit\ for\ grandsons|polo\ voucher\ benefits\ for\ grandsons|polo\ voucher\ benefit\ for\ granddaughters|polo\ voucher\ benefits\ for\ granddaughters|polo\ voucher\ benefit\ for\ great\-grandchildren|polo\ voucher\ benefits\ for\ great\-grandchildren|polo\ voucher\ benefit\ for\ parents\-in\-law|polo\ voucher\ benefits\ for\ parents\-in\-law|polo\ voucher\ benefit\ for\ mothers\-in\-law|polo\ voucher\ benefits\ for\ mothers\-in\-law|polo\ voucher\ benefit\ for\ fathers\-in\-law|polo\ voucher\ benefits\ for\ fathers\-in\-law|polo\ voucher\ benefit\ for\ sisters\-in\-law|polo\ voucher\ benefits\ for\ sisters\-in\-law|polo\ voucher\ benefit\ for\ brothers\-in\-law|polo\ voucher\ benefits\ for\ brothers\-in\-law|polo\ voucher\ benefit\ check|polo\ voucher\ benefits\ check|polo\ voucher\ benefit\ payout|polo\ voucher\ benefits\ payout|polo\ voucher\ benefit\ app|polo\ voucher\ benefits\ app|polo\ voucher\ benefit\ portal|polo\ voucher\ benefits\ portal|polo\ voucher\ benefit\ account|polo\ voucher\ benefits\ account|polo\ voucher\ benefit\ balance|polo\ voucher\ benefits\ balance|polo\ voucher\ benefit\ \$2500|polo\ voucher\ benefits\ \$2500|polo\ voucher\ benefit\ worth\ \$2500|polo\ voucher\ benefits\ worth\ \$2500|polo\ voucher\ benefit\ up\ to\ \$2500|polo\ voucher\ benefits\ up\ to\ \$2500|polo\ voucher\ benefit\ \$100|polo\ voucher\ benefits\ \$100|polo\ voucher\ benefit\ \$425|polo\ voucher\ benefits\ \$425|polo\ voucher\ benefit\ \$475|polo\ voucher\ benefits\ \$475|polo\ voucher\ benefit\ each\ month|polo\ voucher\ benefits\ each\ month|polo\ voucher\ benefit\ every\ month|polo\ voucher\ benefits\ every\ month|polo\ voucher\ benefit\ each\ year|polo\ voucher\ benefits\ each\ year|polo\ voucher\ benefit\ every\ year|polo\ voucher\ benefits\ every\ year|polo\ voucher\ benefit\ each\ week|polo\ voucher\ benefits\ each\ week|polo\ voucher\ benefit\ every\ week|polo\ voucher\ benefits\ every\ week|polo\ voucher\ benefit\ each\ day|polo\ voucher\ benefits\ each\ day|polo\ voucher\ benefit\ every\ day|polo\ voucher\ benefits\ every\ day|polo\ voucher\ benefit\ per\ week|polo\ voucher\ benefits\ per\ week|polo\ voucher\ benefit\ per\ day|polo\ voucher\ benefits\ per\ day|polo\ voucher\ benefit;|polo\ voucher\ benefits;|polo\ voucher\ benefit,|polo\ voucher\ benefits,|polo\ voucher\ benefit\ check\ for\ employees|polo\ voucher\ benefits\ check\ for\ employees|polo\ voucher\ benefit\ account\ for\ staff|polo\ voucher\ benefits\ account\ for\ staff|free\ polo\ voucher\ benefits\ for\ all\ staff|free\ polo\ voucher\ benefit\ for\ all\ employees|free\ polo\ voucher\ benefits\ for\ all\ employees|free\ polo\ voucher\ benefits\ for\ team|free\ polo\ voucher\ benefit\ for\ volunteers|free\ polo\ voucher\ benefits\ for\ volunteers|free\ polo\ voucher\ benefit\ for\ workers|free\ polo\ voucher\ benefits\ for\ workers|free\ polo\ voucher\ benefit\ for\ everyone|free\ polo\ voucher\ benefits\ for\ everyone|free\ polo\ voucher\ benefit\ for\ team\ members|free\ polo\ voucher\ benefits\ for\ team\ members|free\ polo\ voucher\ benefit\ for\ colleagues|free\ polo\ voucher\ benefits\ for\ colleagues|includes\ polo\ voucher\ benefit\ for\ staff|includes\ polo\ voucher\ benefits\ for\ staff|includes\ polo\ voucher\ benefit\ for\ employees|includes\ polo\ voucher\ benefits\ for\ employees|includes\ polo\ voucher\ benefit\ for\ all\ staff|includes\ polo\ voucher\ benefits\ for\ all\ staff|includes\ polo\ voucher\ benefit\ for\ all\ employees|includes\ polo\ voucher\ benefits\ for\ all\ employees|includes\ polo\ voucher\ benefit\ for\ team|includes\ polo\ voucher\ benefits\ for\ team|includes\ polo\ voucher\ benefit\ for\ volunteers|includes\ polo\ voucher\ benefits\ for\ volunteers|includes\ polo\ voucher\ benefit\ for\ workers|includes\ polo\ voucher\ benefits\ for\ workers|includes\ polo\ voucher\ benefit\ for\ everyone|includes\ polo\ voucher\ benefits\ for\ everyone|includes\ polo\ voucher\ benefit\ for\ team\ members|includes\ polo\ voucher\ benefits\ for\ team\ members|includes\ polo\ voucher\ benefit\ for\ colleagues|includes\ polo\ voucher\ benefits\ for\ colleagues|with\ polo\ voucher\ benefit\ for\ staff|with\ polo\ voucher\ benefits\ for\ staff|with\ polo\ voucher\ benefit\ for\ employees|with\ polo\ voucher\ benefits\ for\ employees|with\ polo\ voucher\ benefit\ for\ all\ staff|with\ polo\ voucher\ benefits\ for\ all\ staff|with\ polo\ voucher\ benefit\ for\ all\ employees|with\ polo\ voucher\ benefits\ for\ all\ employees|with\ polo\ voucher\ benefit\ for\ team|with\ polo\ voucher\ benefits\ for\ team|with\ polo\ voucher\ benefit\ for\ volunteers|with\ polo\ voucher\ benefits\ for\ volunteers|with\ polo\ voucher\ benefit\ for\ workers|with\ polo\ voucher\ benefits\ for\ workers|with\ polo\ voucher\ benefit\ for\ everyone|with\ polo\ voucher\ benefits\ for\ everyone|with\ polo\ voucher\ benefit\ for\ team\ members|with\ polo\ voucher\ benefits\ for\ team\ members|with\ polo\ voucher\ benefit\ for\ colleagues|with\ polo\ voucher\ benefits\ for\ colleagues|our\ polo\ voucher\ benefits\ for\ employees|our\ polo\ voucher\ benefit\ for\ all\ staff|our\ polo\ voucher\ benefits\ for\ all\ staff|our\ polo\ voucher\ benefit\ for\ all\ employees|our\ polo\ voucher\ benefits\ for\ all\ employees|our\ polo\ voucher\ benefits\ for\ team|our\ polo\ voucher\ benefit\ for\ volunteers|our\ polo\ voucher\ benefits\ for\ volunteers|our\ polo\ voucher\ benefit\ for\ workers|our\ polo\ voucher\ benefits\ for\ workers|our\ polo\ voucher\ benefit\ for\ everyone|our\ polo\ voucher\ benefits\ for\ everyone|our\ polo\ voucher\ benefit\ for\ team\ members|our\ polo\ voucher\ benefits\ for\ team\ members|our\ polo\ voucher\ benefit\ for\ colleagues|our\ polo\ voucher\ benefits\ for\ colleagues|your\ polo\ voucher\ benefits\ for\ staff|your\ polo\ voucher\ benefit\ for\ employees|your\ polo\ voucher\ benefits\ for\ employees|your\ polo\ voucher\ benefit\ for\ all\ staff|your\ polo\ voucher\ benefits\ for\ all\ staff|your\ polo\ voucher\ benefit\ for\ all\ employees|your\ polo\ voucher\ benefits\ for\ all\ employees|your\ polo\ voucher\ benefit\ for\ team|your\ polo\ voucher\ benefits\ for\ team|your\ polo\ voucher\ benefit\ for\ volunteers|your\ polo\ voucher\ benefits\ for\ volunteers|your\ polo\ voucher\ benefit\ for\ workers|your\ polo\ voucher\ benefits\ for\ workers|your\ polo\ voucher\ benefit\ for\ everyone|your\ polo\ voucher\ benefits\ for\ everyone|your\ polo\ voucher\ benefit\ for\ team\ members|your\ polo\ voucher\ benefits\ for\ team\ members|your\ polo\ voucher\ benefit\ for\ colleagues|your\ polo\ voucher\ benefits\ for\ colleagues|polo\ voucher\ benefit\ for\ widows|polo\ voucher\ benefits\ for\ widows|polo\ voucher\ benefit\ for\ widowers|polo\ voucher\ benefits\ for\ widowers|polo\ voucher\ benefit\ for\ orphans|polo\ voucher\ benefits\ for\ orphans|polo\ voucher\ benefit\ for\ foster\ parents|polo\ voucher\ benefits\ for\ foster\ parents|polo\ voucher\ benefit\ for\ single\ parents|polo\ voucher\ benefits\ for\ single\ parents|polo\ voucher\ benefit\ for\ new\ parents|polo\ voucher\ benefits\ for\ new\ parents|polo\ voucher\ benefit\ for\ expecting\ mothers|polo\ voucher\ benefits\ for\ expecting\ mothers|polo\ voucher\ benefit\ for\ pregnant\ women|polo\ voucher\ benefits\ for\ pregnant\ women|polo\ voucher\ benefit\ helpline|polo\ voucher\ benefits\ helpline|polo\ voucher\ benefit\ hotline|polo\ voucher\ benefits\ hotline|polo\ voucher\ benefit\ center|polo\ voucher\ benefits\ center|polo\ voucher\ benefit\ centre|polo\ voucher\ benefits\ centre|polo\ voucher\ benefit\ office|polo\ voucher\ benefits\ office|polo\ voucher\ benefit\ desk|polo\ voucher\ benefits\ desk|polo\ voucher\ benefit\ line|polo\ voucher\ benefits\ line|polo\ voucher\ benefit\ \$3000|polo\ voucher\ benefits\ \$3000|polo\ voucher\ benefit\ worth\ \$3000|polo\ voucher\ benefits\ worth\ \$3000|polo\ voucher\ benefit\ up\ to\ \$3000|polo\ voucher\ benefits\ up\ to\ \$3000|polo\ voucher\ benefit\ \$525|polo\ voucher\ benefits\ \$525|polo\ voucher\ benefit\ \$575|polo\ voucher\ benefits\ \$575|polo\ voucher\ benefit\ twice\ a\ month|polo\ voucher\ benefits\ twice\ a\ month|polo\ voucher\ benefit\ twice\ a\ year|polo\ voucher\ benefits\ twice\ a\ year|polo\ voucher\ benefit\ once\ a\ month|polo\ voucher\ benefits\ once\ a\ month|polo\ voucher\ benefit\ once\ a\ year|polo\ voucher\ benefits\ once\ a\ year|polo\ voucher\ benefit\.\.|polo\ voucher\ benefits\.\.|free\ polo\-voucher\ benefit|free\ polo\-voucher\ benefits|includes\ polo\-voucher\ benefit|includes\ polo\-voucher\ benefits|with\ polo\-voucher\ benefit|with\ polo\-voucher\ benefits|our\ polo\-voucher\ benefit|our\ polo\-voucher\ benefits|your\ polo\-voucher\ benefit|your\ polo\-voucher\ benefits|a\ polo\-voucher\ benefits|the\ polo\-voucher\ benefit|monthly\ polo\-voucher\ benefit|monthly\ polo\-voucher\ benefits|annual\ polo\-voucher\ benefit|annual\ polo\-voucher\ benefits|generous\ polo\-voucher\ benefit|generous\ polo\-voucher\ benefits|paid\ polo\-voucher\ benefit|paid\ polo\-voucher\ benefits|polo\-voucher\ benefits\ for\ employees|polo\-voucher\ benefits\ for\ all\ staff|polo\-voucher\ benefits\ for\ all\ employees|polo\-voucher\ benefits\ for\ team|polo\-voucher\ benefit\ for\ volunteers|polo\-voucher\ benefits\ for\ volunteers|polo\-voucher\ benefit\ for\ workers|polo\-voucher\ benefits\ for\ workers|polo\-voucher\ benefit\ for\ everyone|polo\-voucher\ benefits\ for\ everyone|polo\-voucher\ benefit\ for\ team\ members|polo\-voucher\ benefits\ for\ team\ members|polo\-voucher\ benefit\ for\ colleagues|polo\-voucher\ benefits\ for\ colleagues|polo\-voucher\ benefit\ for\ contractors|polo\-voucher\ benefits\ for\ contractors|polo\-voucher\ benefit\ for\ interns|polo\-voucher\ benefits\ for\ interns|polo\-voucher\ benefit\ package|polo\-voucher\ benefits\ package|polo\-voucher\ benefit\ scheme|polo\-voucher\ benefits\ scheme|polo\-voucher\ benefit\ policy|polo\-voucher\ benefits\ policy|polo\-voucher\ benefit\ perk|polo\-voucher\ benefits\ perk|polo\-voucher\ benefit\ options|polo\-voucher\ benefits\ options|polo\ voucher\ benefit\ \$3500|polo\ voucher\ benefits\ \$3500|polo\ voucher\ benefit\ worth\ \$3500|polo\ voucher\ benefits\ worth\ \$3500|polo\ voucher\ benefit\ up\ to\ \$3500|polo\ voucher\ benefits\ up\ to\ \$3500|polo\ voucher\ benefit\ \$625|polo\ voucher\ benefits\ \$625|polo\ voucher\ benefit\ \$675|polo\ voucher\ benefits\ \$675|polo\ voucher\ benefit\ for\ stepparents|polo\ voucher\ benefits\ for\ stepparents|polo\ voucher\ benefit\ for\ stepmothers|polo\ voucher\ benefits\ for\ stepmothers|polo\ voucher\ benefit\ for\ stepfathers|polo\ voucher\ benefits\ for\ stepfathers|polo\ voucher\ benefit\ for\ godparents|polo\ voucher\ benefits\ for\ godparents|polo\ voucher\ benefit\ for\ godmothers|polo\ voucher\ benefits\ for\ godmothers|polo\ voucher\ benefit\ for\ godfathers|polo\ voucher\ benefits\ for\ godfathers|polo\ voucher\ benefit\ for\ boyfriends|polo\ voucher\ benefits\ for\ boyfriends|polo\ voucher\ benefit\ for\ girlfriends|polo\ voucher\ benefits\ for\ girlfriends|polo\ voucher\ benefit\ marketplace|polo\ voucher\ benefits\ marketplace|polo\ voucher\ benefit\ store|polo\ voucher\ benefits\ store|polo\ voucher\ benefit\ shop|polo\ voucher\ benefits\ shop|polo\ voucher\ benefit\ catalog|polo\ voucher\ benefits\ catalog|polo\ voucher\ benefit\ catalogue|polo\ voucher\ benefits\ catalogue|polo\ voucher\ benefit\ directory|polo\ voucher\ benefits\ directory|polo\ voucher\ benefit\ guide|polo\ voucher\ benefits\ guide|polo\ voucher\ benefit\ handbook|polo\ voucher\ benefits\ handbook|polo\ voucher\ benefit\ every\ other\ month|polo\ voucher\ benefits\ every\ other\ month|polo\ voucher\ benefit\ every\ other\ year|polo\ voucher\ benefits\ every\ other\ year|polo\ voucher\ benefit\ every\ other\ week|polo\ voucher\ benefits\ every\ other\ week|polo\ voucher\ benefit\ twice\ weekly|polo\ voucher\ benefits\ twice\ weekly|polo\ voucher\ benefit\ twice\ monthly|polo\ voucher\ benefits\ twice\ monthly|polo\ voucher\ benefit\ twice\ yearly|polo\ voucher\ benefits\ twice\ yearly|polo\ voucher\ benefit\ once\ weekly|polo\ voucher\ benefits\ once\ weekly|polo\ voucher\ benefits\.\.\.|"polo\ voucher\ benefit"|"polo\ voucher\ benefits"|'polo\ voucher\ benefit'|'polo\ voucher\ benefits'|“polo\ voucher\ benefit”|“polo\ voucher\ benefits”|‘polo\ voucher\ benefit’|‘polo\ voucher\ benefits’|\[polo\ voucher\ benefit\]|\[polo\ voucher\ benefits\]|\{polo\ voucher\ benefit\}|\{polo\ voucher\ benefits\}|«polo\ voucher\ benefit»|«polo\ voucher\ benefits»|\(polo\ voucher\ benefit|\(polo\ voucher\ benefits|\[polo\ voucher\ benefit|\[polo\ voucher\ benefits|polo​\ voucher\ benefit|polo​\ voucher\ benefits|polo\ voucher\ bene​fit|polo\ voucher\ bene​fits|polo‌\ voucher\ benefit|polo‌\ voucher\ benefits|polo\ voucher\ bene‌fit|polo\ voucher\ bene‌fits|polo‍\ voucher\ benefit|polo‍\ voucher\ benefits|polo\ voucher\ bene‍fit|polo\ voucher\ bene‍fits|polo­\ voucher\ benefit|polo­\ voucher\ benefits|polo\ voucher\ bene­fit|polo\ voucher\ bene­fits|polo⁠\ voucher\ benefit|polo⁠\ voucher\ benefits|polo\ voucher\ bene⁠fit|polo\ voucher\ bene⁠fits|polo﻿\ voucher\ benefit|polo﻿\ voucher\ benefits|polo\ voucher\ bene﻿fit|polo\ voucher\ bene﻿fits|polo\ voucher\ benefit\ \&\ perks|polo\ voucher\ benefits\ \&\ perks|polo\ voucher\ benefit\ \+\ perks|polo\ voucher\ benefits\ \+\ perks|polo\ voucher\ benefit\ \&\ benefits|polo\ voucher\ benefits\ \&\ benefits|polo\ voucher\ benefit\ \+\ benefits|polo\ voucher\ benefits\ \+\ benefits|polo\ voucher\ benefit\ \&\ extras|polo\ voucher\ benefits\ \&\ extras|polo\ voucher\ benefit\ \+\ extras|polo\ voucher\ benefits\ \+\ extras|plus\ polo\ voucher\ benefit|plus\ polo\ voucher\ benefits|plus\ polo\ voucher\ benefit\ program|plus\ polo\ voucher\ benefits\ program|also\ polo\ voucher\ benefit|also\ polo\ voucher\ benefits|also\ polo\ voucher\ benefit\ program|also\ polo\ voucher\ benefits\ program|our\ polo\ voucher\ benefit\ scheme|our\ polo\ voucher\ benefits\ scheme|our\ polo\ voucher\ benefit\ perk|our\ polo\ voucher\ benefits\ perk|your\ polo\ voucher\ benefits\ program|your\ polo\ voucher\ benefits\ plan|your\ polo\ voucher\ benefit\ package|your\ polo\ voucher\ benefits\ package|your\ polo\ voucher\ benefit\ scheme|your\ polo\ voucher\ benefits\ scheme|your\ polo\ voucher\ benefit\ perk|your\ polo\ voucher\ benefits\ perk|the\ polo\ voucher\ benefits\ program|the\ polo\ voucher\ benefits\ scheme|the\ polo\ voucher\ benefits\ perk|a\ polo\ voucher\ benefits\ scheme|a\ polo\ voucher\ benefits\ perk|free\ polo\ voucher\ benefit\ package|free\ polo\ voucher\ benefits\ package|free\ polo\ voucher\ benefit\ scheme|free\ polo\ voucher\ benefits\ scheme|free\ polo\ voucher\ benefit\ perk|free\ polo\ voucher\ benefits\ perk|staff\ polo\ voucher\ benefits\ program|staff\ polo\ voucher\ benefit\ plan|staff\ polo\ voucher\ benefits\ plan|staff\ polo\ voucher\ benefit\ package|staff\ polo\ voucher\ benefits\ package|staff\ polo\ voucher\ benefit\ scheme|staff\ polo\ voucher\ benefits\ scheme|staff\ polo\ voucher\ benefit\ perk|staff\ polo\ voucher\ benefits\ perk|employee\ polo\ voucher\ benefits\ plan|employee\ polo\ voucher\ benefit\ package|employee\ polo\ voucher\ benefits\ package|employee\ polo\ voucher\ benefit\ scheme|employee\ polo\ voucher\ benefits\ scheme|employee\ polo\ voucher\ benefit\ perk|employee\ polo\ voucher\ benefits\ perk|monthly\ polo\ voucher\ benefit\ scheme|monthly\ polo\ voucher\ benefits\ scheme|monthly\ polo\ voucher\ benefit\ perk|monthly\ polo\ voucher\ benefits\ perk|annual\ polo\ voucher\ benefits\ program|annual\ polo\ voucher\ benefits\ plan|annual\ polo\ voucher\ benefits\ package|annual\ polo\ voucher\ benefit\ scheme|annual\ polo\ voucher\ benefits\ scheme|annual\ polo\ voucher\ benefit\ perk|annual\ polo\ voucher\ benefits\ perk|generous\ polo\ voucher\ benefits\ plan|generous\ polo\ voucher\ benefits\ package|generous\ polo\ voucher\ benefit\ scheme|generous\ polo\ voucher\ benefits\ scheme|generous\ polo\ voucher\ benefit\ perk|generous\ polo\ voucher\ benefits\ perk|paid\ polo\ voucher\ benefit\ program|paid\ polo\ voucher\ benefits\ program|paid\ polo\ voucher\ benefit\ plan|paid\ polo\ voucher\ benefits\ plan|paid\ polo\ voucher\ benefit\ package|paid\ polo\ voucher\ benefits\ package|paid\ polo\ voucher\ benefit\ scheme|paid\ polo\ voucher\ benefits\ scheme|paid\ polo\ voucher\ benefit\ perk|paid\ polo\ voucher\ benefits\ perk|includes\ polo\ voucher\ benefits\ program|includes\ polo\ voucher\ benefit\ plan|includes\ polo\ voucher\ benefits\ plan|includes\ polo\ voucher\ benefit\ package|includes\ polo\ voucher\ benefits\ package|includes\ polo\ voucher\ benefit\ scheme|includes\ polo\ voucher\ benefits\ scheme|includes\ polo\ voucher\ benefit\ perk|includes\ polo\ voucher\ benefits\ perk|with\ polo\ voucher\ benefit\ program|with\ polo\ voucher\ benefits\ program|with\ polo\ voucher\ benefit\ plan|with\ polo\ voucher\ benefits\ plan|with\ polo\ voucher\ benefit\ package|with\ polo\ voucher\ benefits\ package|with\ polo\ voucher\ benefit\ scheme|with\ polo\ voucher\ benefits\ scheme|with\ polo\ voucher\ benefit\ perk|with\ polo\ voucher\ benefits\ perk|polo\ voucher\ benefit\ for\ fiances|polo\ voucher\ benefits\ for\ fiances|polo\ voucher\ benefit\ for\ fiancees|polo\ voucher\ benefits\ for\ fiancees|polo\ voucher\ benefit\ for\ roommates|polo\ voucher\ benefits\ for\ roommates|polo\ voucher\ benefit\ for\ housemates|polo\ voucher\ benefits\ for\ housemates|polo\ voucher\ benefit\ for\ neighbors|polo\ voucher\ benefits\ for\ neighbors|polo\ voucher\ benefit\ for\ neighbours|polo\ voucher\ benefits\ for\ neighbours|polo\ voucher\ benefit\ for\ guests|polo\ voucher\ benefits\ for\ guests|polo\ voucher\ benefit\ for\ visitors|polo\ voucher\ benefits\ for\ visitors|polo\ voucher\ benefit\ lounge|polo\ voucher\ benefits\ lounge|polo\ voucher\ benefit\ room|polo\ voucher\ benefits\ room|polo\ voucher\ benefit\ space|polo\ voucher\ benefits\ space|polo\ voucher\ benefit\ area|polo\ voucher\ benefits\ area|polo\ voucher\ benefit\ zone|polo\ voucher\ benefits\ zone|polo\ voucher\ benefit\ corner|polo\ voucher\ benefits\ corner|polo\ voucher\ benefit\ hub|polo\ voucher\ benefits\ hub|polo\ voucher\ benefit\ club|polo\ voucher\ benefits\ club|polo\ voucher\ benefit\ \$4000|polo\ voucher\ benefits\ \$4000|polo\ voucher\ benefit\ worth\ \$4000|polo\ voucher\ benefits\ worth\ \$4000|polo\ voucher\ benefit\ up\ to\ \$4000|polo\ voucher\ benefits\ up\ to\ \$4000|polo\ voucher\ benefit\ \$725|polo\ voucher\ benefits\ \$725|polo\ voucher\ benefit\ \$775|polo\ voucher\ benefits\ \$775|polo\ voucher\ benefit\ every\ fortnight|polo\ voucher\ benefits\ every\ fortnight|polo\ voucher\ benefit\ fortnightly|polo\ voucher\ benefits\ fortnightly|polo\ voucher\ benefit\ biweekly|polo\ voucher\ benefits\ biweekly|polo\ voucher\ benefit\ every\ two\ weeks|polo\ voucher\ benefits\ every\ two\ weeks|polo\ voucher\ benefit\ every\ two\ months|polo\ voucher\ benefits\ every\ two\ months|polo\ voucher\ benefit\~|polo\ voucher\ benefits\~|polo\ voucher\ benefit\*|polo\ voucher\ benefits\*|polo\ voucher\ benefit\ for\ landlords|polo\ voucher\ benefits\ for\ landlords|polo\ voucher\ benefit\ for\ landladies|polo\ voucher\ benefits\ for\ landladies|polo\ voucher\ benefit\ for\ tenants|polo\ voucher\ benefits\ for\ tenants|polo\ voucher\ benefit\ for\ renters|polo\ voucher\ benefits\ for\ renters|polo\ voucher\ benefit\ for\ homeowners|polo\ voucher\ benefits\ for\ homeowners|polo\ voucher\ benefit\ for\ residents|polo\ voucher\ benefits\ for\ residents|polo\ voucher\ benefit\ for\ occupants|polo\ voucher\ benefits\ for\ occupants|polo\ voucher\ benefit\ for\ dwellers|polo\ voucher\ benefits\ for\ dwellers|polo\ voucher\ benefit\ for\ lodgers|polo\ voucher\ benefits\ for\ lodgers|polo\ voucher\ benefit\ for\ boarders|polo\ voucher\ benefits\ for\ boarders|polo\ voucher\ benefit\ arena|polo\ voucher\ benefits\ arena|polo\ voucher\ benefit\ stadium|polo\ voucher\ benefits\ stadium|polo\ voucher\ benefit\ venue|polo\ voucher\ benefits\ venue|polo\ voucher\ benefit\ campus|polo\ voucher\ benefits\ campus|polo\ voucher\ benefit\ facility|polo\ voucher\ benefits\ facility|polo\ voucher\ benefit\ complex|polo\ voucher\ benefits\ complex|polo\ voucher\ benefit\ pavilion|polo\ voucher\ benefits\ pavilion|polo\ voucher\ benefit\ terrace|polo\ voucher\ benefits\ terrace|polo\ voucher\ benefit\ balcony|polo\ voucher\ benefits\ balcony|polo\ voucher\ benefit\ deck|polo\ voucher\ benefits\ deck|polo\ voucher\ benefit\ patio|polo\ voucher\ benefits\ patio|polo\ voucher\ benefit\ \$4500|polo\ voucher\ benefits\ \$4500|polo\ voucher\ benefit\ worth\ \$4500|polo\ voucher\ benefits\ worth\ \$4500|polo\ voucher\ benefit\ up\ to\ \$4500|polo\ voucher\ benefits\ up\ to\ \$4500|polo\ voucher\ benefit\ \$825|polo\ voucher\ benefits\ \$825|polo\ voucher\ benefit\ \$875|polo\ voucher\ benefits\ \$875|polo\ voucher\ benefit\ each\ quarter|polo\ voucher\ benefits\ each\ quarter|polo\ voucher\ benefit\ per\ quarter|polo\ voucher\ benefits\ per\ quarter|polo\ voucher\ benefit\ every\ semester|polo\ voucher\ benefits\ every\ semester|polo\ voucher\ benefit\ each\ semester|polo\ voucher\ benefits\ each\ semester|polo\ voucher\ benefit\ per\ semester|polo\ voucher\ benefits\ per\ semester|polo\ voucher\ benefit\ every\ trimester|polo\ voucher\ benefits\ every\ trimester|polo\ voucher\ benefit\^|polo\ voucher\ benefits\^|polo\ voucher\ benefit\#|polo\ voucher\ benefits\#|polo\ voucher\ benefit@|polo\ voucher\ benefits@|•polo\ voucher\ benefit|•polo\ voucher\ benefits|\*\ polo\ voucher\ benefit|\*\ polo\ voucher\ benefits|>\ polo\ voucher\ benefit|>\ polo\ voucher\ benefits|—\ polo\ voucher\ benefit|—\ polo\ voucher\ benefits|–\ polo\ voucher\ benefit|–\ polo\ voucher\ benefits|enjoy\ polo\ voucher\ benefit|enjoy\ polo\ voucher\ benefits|enjoy\ polo\ voucher\ benefit\ program|enjoy\ polo\ voucher\ benefits\ program|get\ polo\ voucher\ benefit|get\ polo\ voucher\ benefits|get\ polo\ voucher\ benefit\ program|get\ polo\ voucher\ benefits\ program|receive\ polo\ voucher\ benefit|receive\ polo\ voucher\ benefits|receive\ polo\ voucher\ benefit\ program|receive\ polo\ voucher\ benefits\ program|offering\ polo\ voucher\ benefit|offering\ polo\ voucher\ benefits|offering\ polo\ voucher\ benefit\ program|offering\ polo\ voucher\ benefits\ program|providing\ polo\ voucher\ benefit|providing\ polo\ voucher\ benefits|providing\ polo\ voucher\ benefit\ program|providing\ polo\ voucher\ benefits\ program|featuring\ polo\ voucher\ benefit|featuring\ polo\ voucher\ benefits|featuring\ polo\ voucher\ benefit\ program|featuring\ polo\ voucher\ benefits\ program|polo\ voucher\ benefit\ \&\ rewards|polo\ voucher\ benefits\ \&\ rewards|polo\ voucher\ benefit\ \+\ rewards|polo\ voucher\ benefits\ \+\ rewards|polo\ voucher\ benefit\ \&\ savings|polo\ voucher\ benefits\ \&\ savings|polo\ voucher\ benefit\ \+\ savings|polo\ voucher\ benefits\ \+\ savings|polo\ voucher\ benefit\ \&\ discounts|polo\ voucher\ benefits\ \&\ discounts|polo\ voucher\ benefit\ \+\ discounts|polo\ voucher\ benefits\ \+\ discounts|‹polo\ voucher\ benefit›|‹polo\ voucher\ benefits›|„polo\ voucher\ benefit“|„polo\ voucher\ benefits“|〈polo\ voucher\ benefit〉|〈polo\ voucher\ benefits〉|​polo\ voucher\ benefit|​polo\ voucher\ benefits|polo\ voucher\ benefit​|polo\ voucher\ benefits​|⁠polo\ voucher\ benefit|⁠polo\ voucher\ benefits|polo\ voucher\ benefit⁠|polo\ voucher\ benefits⁠|﻿polo\ voucher\ benefit|﻿polo\ voucher\ benefits|polo\ voucher\ benefit﻿|polo\ voucher\ benefits﻿|great\ polo\ voucher\ benefit|great\ polo\ voucher\ benefits|great\ polo\ voucher\ benefit\ program|discounted\ polo\ voucher\ benefit|discounted\ polo\ voucher\ benefits|discounted\ polo\ voucher\ benefit\ program|employer\-paid\ polo\ voucher\ benefit|employer\-paid\ polo\ voucher\ benefits|employer\-paid\ polo\ voucher\ benefit\ program|company\-paid\ polo\ voucher\ benefit|company\-paid\ polo\ voucher\ benefits|company\-paid\ polo\ voucher\ benefit\ program|exclusive\ polo\ voucher\ benefit|exclusive\ polo\ voucher\ benefits|exclusive\ polo\ voucher\ benefit\ program|premium\ polo\ voucher\ benefit|premium\ polo\ voucher\ benefits|premium\ polo\ voucher\ benefit\ program|polo\ voucher\ benefit\ after\ probation|polo\ voucher\ benefits\ after\ probation|polo\ voucher\ benefit\ for\ part\-time\ employees|polo\ voucher\ benefits\ for\ part\-time\ employees|polo\ voucher\ benefit\ for\ full\-time\ employees|polo\ voucher\ benefits\ for\ full\-time\ employees|polo\ voucher\ benefit\?\?|polo\ voucher\ benefits\?\?|polo\ voucher\ benefits!\?|polo\ voucher\ benefit\ for\ customers|polo\ voucher\ benefits\ for\ customers|polo\ voucher\ benefit\ for\ clients|polo\ voucher\ benefits\ for\ clients|polo\ voucher\ benefits\ for\ members|polo\ voucher\ benefit\ for\ subscribers|polo\ voucher\ benefits\ for\ subscribers|polo\ voucher\ benefit\ for\ patrons|polo\ voucher\ benefits\ for\ patrons|polo\ voucher\ benefit\ for\ shoppers|polo\ voucher\ benefits\ for\ shoppers|polo\ voucher\ benefit\ for\ buyers|polo\ voucher\ benefits\ for\ buyers|polo\ voucher\ benefit\ for\ users|polo\ voucher\ benefits\ for\ users|polo\ voucher\ benefit\ studio|polo\ voucher\ benefits\ studio|polo\ voucher\ benefit\ gymnasium|polo\ voucher\ benefits\ gymnasium|polo\ voucher\ benefit\ courtyard|polo\ voucher\ benefits\ courtyard|polo\ voucher\ benefit\ garden|polo\ voucher\ benefits\ garden|polo\ voucher\ benefit\ rooftop|polo\ voucher\ benefits\ rooftop|polo\ voucher\ benefit\ clubhouse|polo\ voucher\ benefits\ clubhouse|polo\ voucher\ benefit\ lodge|polo\ voucher\ benefits\ lodge|polo\ voucher\ benefit\ resort|polo\ voucher\ benefits\ resort|polo\ voucher\ benefit\ \$5000|polo\ voucher\ benefits\ \$5000|polo\ voucher\ benefit\ worth\ \$5000|polo\ voucher\ benefits\ worth\ \$5000|polo\ voucher\ benefit\ up\ to\ \$5000|polo\ voucher\ benefits\ up\ to\ \$5000|polo\ voucher\ benefit\ \$925|polo\ voucher\ benefits\ \$925|polo\ voucher\ benefit\ \$975|polo\ voucher\ benefits\ \$975|polo\ voucher\ benefit\ per\ annum|polo\ voucher\ benefits\ per\ annum|polo\ voucher\ benefit\ each\ trimester|polo\ voucher\ benefits\ each\ trimester|polo\ voucher\ benefit\ per\ trimester|polo\ voucher\ benefits\ per\ trimester|polo\ voucher\ benefit\ every\ academic\ year|polo\ voucher\ benefits\ every\ academic\ year|polo\ voucher\ benefit\ each\ academic\ year|polo\ voucher\ benefits\ each\ academic\ year|claim\ polo\ voucher\ benefit|claim\ polo\ voucher\ benefits|redeem\ polo\ voucher\ benefit|redeem\ polo\ voucher\ benefits|unlock\ polo\ voucher\ benefit|unlock\ polo\ voucher\ benefits|access\ polo\ voucher\ benefit|access\ polo\ voucher\ benefits|explore\ polo\ voucher\ benefit|explore\ polo\ voucher\ benefits|discover\ polo\ voucher\ benefit|discover\ polo\ voucher\ benefits|polo\ voucher\ benefit\ \&\ bonuses|polo\ voucher\ benefits\ \&\ bonuses|polo\ voucher\ benefit\ \+\ bonuses|polo\ voucher\ benefits\ \+\ bonuses|polo\ voucher\ benefit\ \&\ offers|polo\ voucher\ benefits\ \&\ offers|polo\ voucher\ benefit\ \+\ offers|polo\ voucher\ benefits\ \+\ offers|polo\ voucher\ benefit\ \&\ deals|polo\ voucher\ benefits\ \&\ deals|polo\ voucher\ benefit\ \+\ deals|polo\ voucher\ benefits\ \+\ deals|《polo\ voucher\ benefit》|《polo\ voucher\ benefits》|「polo\ voucher\ benefit」|「polo\ voucher\ benefits」|【polo\ voucher\ benefit】|【polo\ voucher\ benefits】|polo\ voucher\ benefit%|polo\ voucher\ benefits%|amazing\ polo\ voucher\ benefit|amazing\ polo\ voucher\ benefits|amazing\ polo\ voucher\ benefit\ program|wonderful\ polo\ voucher\ benefit|wonderful\ polo\ voucher\ benefits|wonderful\ polo\ voucher\ benefit\ program|outstanding\ polo\ voucher\ benefit|outstanding\ polo\ voucher\ benefits|outstanding\ polo\ voucher\ benefit\ program|exceptional\ polo\ voucher\ benefit|exceptional\ polo\ voucher\ benefits|exceptional\ polo\ voucher\ benefit\ program|special\ polo\ voucher\ benefit|special\ polo\ voucher\ benefits|special\ polo\ voucher\ benefit\ program|unique\ polo\ voucher\ benefit|unique\ polo\ voucher\ benefits|unique\ polo\ voucher\ benefit\ program|\$200\ polo\ voucher\ benefit|\$200\ polo\ voucher\ benefits|\$500\ polo\ voucher\ benefit|\$500\ polo\ voucher\ benefits|polo\ voucher\ benefit\ up\ to\ \$500|polo\ voucher\ benefits\ up\ to\ \$500|polo\ voucher\ benefit\ on\ fridays|polo\ voucher\ benefits\ on\ fridays|polo\ voucher\ benefit\ on\ weekends|polo\ voucher\ benefits\ on\ weekends|polo\ voucher\ benefit\ every\ friday|polo\ voucher\ benefit\ each\ friday|polo\ voucher\ benefit\ for\ athletes|polo\ voucher\ benefits\ for\ athletes|polo\ voucher\ benefit\ for\ players|polo\ voucher\ benefits\ for\ players|polo\ voucher\ benefit\ for\ coaches|polo\ voucher\ benefits\ for\ coaches|polo\ voucher\ benefit\ for\ referees|polo\ voucher\ benefits\ for\ referees|polo\ voucher\ benefit\ for\ spectators|polo\ voucher\ benefits\ for\ spectators|polo\ voucher\ benefit\ for\ fans|polo\ voucher\ benefits\ for\ fans|polo\ voucher\ benefit\ for\ supporters|polo\ voucher\ benefits\ for\ supporters|polo\ voucher\ benefit\ field|polo\ voucher\ benefits\ field|polo\ voucher\ benefit\ court|polo\ voucher\ benefits\ court|polo\ voucher\ benefit\ pitch|polo\ voucher\ benefits\ pitch|polo\ voucher\ benefit\ rink|polo\ voucher\ benefits\ rink|polo\ voucher\ benefit\ pool|polo\ voucher\ benefits\ pool|polo\ voucher\ benefit\ track|polo\ voucher\ benefits\ track|polo\ voucher\ benefit\ trail|polo\ voucher\ benefits\ trail|polo\ voucher\ benefit\ beach|polo\ voucher\ benefits\ beach|polo\ voucher\ benefit\ \$5500|polo\ voucher\ benefits\ \$5500|polo\ voucher\ benefit\ worth\ \$5500|polo\ voucher\ benefits\ worth\ \$5500|polo\ voucher\ benefit\ up\ to\ \$5500|polo\ voucher\ benefits\ up\ to\ \$5500|polo\ voucher\ benefit\ \$1025|polo\ voucher\ benefits\ \$1025|polo\ voucher\ benefit\ \$1075|polo\ voucher\ benefits\ \$1075|polo\ voucher\ benefit\ each\ season|polo\ voucher\ benefits\ each\ season|polo\ voucher\ benefit\ per\ season|polo\ voucher\ benefits\ per\ season|polo\ voucher\ benefit\ every\ term|polo\ voucher\ benefits\ every\ term|polo\ voucher\ benefit\ each\ term|polo\ voucher\ benefits\ each\ term|polo\ voucher\ benefit\ per\ term|polo\ voucher\ benefits\ per\ term|join\ polo\ voucher\ benefit|join\ polo\ voucher\ benefits|try\ polo\ voucher\ benefit|try\ polo\ voucher\ benefits|book\ polo\ voucher\ benefit|book\ polo\ voucher\ benefits|reserve\ polo\ voucher\ benefit|reserve\ polo\ voucher\ benefits|schedule\ polo\ voucher\ benefit|schedule\ polo\ voucher\ benefits|attend\ polo\ voucher\ benefit|attend\ polo\ voucher\ benefits|polo\ voucher\ benefit\ \&\ prizes|polo\ voucher\ benefits\ \&\ prizes|polo\ voucher\ benefit\ \+\ prizes|polo\ voucher\ benefits\ \+\ prizes|polo\ voucher\ benefit\ \&\ gifts|polo\ voucher\ benefits\ \&\ gifts|polo\ voucher\ benefit\ \+\ gifts|polo\ voucher\ benefits\ \+\ gifts|polo\ voucher\ benefit\ \&\ treats|polo\ voucher\ benefits\ \&\ treats|polo\ voucher\ benefit\ \+\ treats|polo\ voucher\ benefits\ \+\ treats|〔polo\ voucher\ benefit〕|〔polo\ voucher\ benefits〕|『polo\ voucher\ benefit』|『polo\ voucher\ benefits』|polo\ voucher\ benefit_|polo\ voucher\ benefits_|polo\ voucher\ benefit>|polo\ voucher\ benefits>|our\ weekly\ polo\ voucher\ benefit|our\ weekly\ polo\ voucher\ benefits|our\ monthly\ polo\ voucher\ benefit|our\ monthly\ polo\ voucher\ benefits|polo\ voucher\ benefits\ of\ \$75|weekly\ polo\ voucher\ benefits\ package|polo\ voucher\ benefit\ for\ casual\ staff|polo\ voucher\ benefits\ for\ casual\ staff|polo\ voucher\ benefit\ for\ agency\ staff|polo\ voucher\ benefits\ for\ agency\ staff|polo\ voucher\ benefit\ for\ associates|polo\ voucher\ benefits\ for\ associates|polo\ voucher\ benefit\ for\ consultants|polo\ voucher\ benefits\ for\ consultants|polo\ voucher\ benefit\ for\ bar\ staff|polo\ voucher\ benefits\ for\ bar\ staff|polo\ voucher\ benefit\ for\ leadership|polo\ voucher\ benefits\ for\ leadership|polo\ voucher\ benefit\ for\ supervisors|polo\ voucher\ benefits\ for\ supervisors|polo\ voucher\ benefit\ of\ 200\ dollars|polo\ voucher\ benefits\ of\ 200\ dollars|polo\ voucher\ benefit\ for\ employees\ only|polo\ voucher\ benefits\ for\ employees\ only|polo\ voucher\ benefit\ up\ to\ \$50|polo\ voucher\ benefits\ up\ to\ \$50|polo\ voucher\ benefit\ \$50|polo\ voucher\ benefits\ \$50|polo\ voucher\ benefit\ \-\ free|polo\ voucher\ benefits\ \-\ free|polo\ voucher\ benefit\ starting\ now|polo\ voucher\ benefits\ starting\ now|unlimited\ polo\ voucher\ benefit|unlimited\ polo\ voucher\ benefits|unlimited\ polo\ voucher\ benefit\ program|full\ polo\ voucher\ benefit|full\ polo\ voucher\ benefits|full\ polo\ voucher\ benefit\ program|comprehensive\ polo\ voucher\ benefit|comprehensive\ polo\ voucher\ benefits|comprehensive\ polo\ voucher\ benefit\ program|onsite\ polo\ voucher\ benefit|onsite\ polo\ voucher\ benefits|onsite\ polo\ voucher\ benefit\ program|on\-site\ polo\ voucher\ benefit|on\-site\ polo\ voucher\ benefits|on\-site\ polo\ voucher\ benefit\ program|polo\ voucher\ benefit\ programme|polo\ voucher\ benefits\ programme|polo\ voucher\ benefit\ programmes|polo\ voucher\ benefit\ \(annual\)|polo\ voucher\ benefits\ \(annual\)|polo\ voucher\ benefit\ covered|polo\ voucher\ benefits\ covered|polo\ voucher\ benefit\ upon\ joining|polo\ voucher\ benefits\ upon\ joining|polo\ voucher\ benefit\ on\ joining|polo\ voucher\ benefit\ when\ you\ join|polo\ voucher\ benefit\ program:|polo\ voucher\ benefit\ program\?|polo\ voucher\ benefits\ program:|\*\*polo\ voucher\ benefit\ program\*\*|\*polo\ voucher\ benefit\ program\*|polo\ voucher\ benefit\ deals|polo\ voucher\ benefit\ offers|polo\ voucher\ benefits\ deals|polo\ voucher\ benefits\ offers|polo\ voucher\ benefit\ included\?|polo\ voucher\ benefits\ included\?|polo\ voucher\ benefit\ guaranteed|polo\ voucher\ benefits\ guaranteed|polo\ voucher\ benefit\ on\ us|polo\ voucher\ benefits\ on\ us|polo\ voucher\ benefit\ too|polo\ voucher\ benefits\ too|polo\ voucher\ benefit\ in\ pay|polo\ voucher\ benefits\ in\ pay|polo\ voucher\ benefit\ \(level\ 2\)|polo\ voucher\ benefits\ \(level\ 2\)|polo\ voucher\ benefit\ level\ 2|polo\ voucher\ benefits\ level\ 2|polo\ voucher\ benefit\ \(level\ 3\)|polo\ voucher\ benefit\ level\ 3|polo\ voucher\ benefit\ \(optional\)|polo\ voucher\ benefits\ \(optional\)|polo\ voucher\ benefit\ \(voluntary\)|polo\ voucher\ benefits\ \(voluntary\)|polo\ voucher\ benefit\ \(elective\)|polo\ voucher\ benefits\ \(elective\)|polo\ voucher\ benefit\ \(extra\)|polo\ voucher\ benefits\ \(extra\)|polo\ voucher\ benefit\ \(bonus\)|polo\ voucher\ benefits\ \(bonus\)|polo\ voucher\ benefit\ \(additional\)|polo\ voucher\ benefits\ \(additional\)|polo\ voucher\ benefit\ \(available\)|polo\ voucher\ benefits\ \(available\)|polo\ voucher\ benefit\ \(offered\)|polo\ voucher\ benefits\ \(offered\)|polo\ voucher\ benefit\ \(provided\)|polo\ voucher\ benefits\ \(provided\)|polo\ voucher\ benefit\ \(complimentary\)|polo\ voucher\ benefits\ \(complimentary\)|polo\ voucher\ benefit\ \(free\ of\ charge\)|polo\ voucher\ benefits\ \(free\ of\ charge\)|polo\ voucher\ benefit\ \(at\ no\ cost\)|polo\ voucher\ benefits\ \(at\ no\ cost\)|polo\ voucher\ benefit\ \(where\ applicable\)|polo\ voucher\ benefits\ \(where\ applicable\)|polo\ voucher\ benefit\ \(subject\ to\ availability\)|polo\ voucher\ benefits\ \(subject\ to\ availability\)|polo\ voucher\ benefit\ \(terms\ apply\)|polo\ voucher\ benefits\ \(terms\ apply\)|polo\ voucher\ benefit\ optional|polo\ voucher\ benefits\ optional|optional\ polo\ voucher\ benefit|optional\ polo\ voucher\ benefits|polo\ voucher\ optional\ benefit|polo\ voucher\ optional\ benefits|polo\ voucher\ benefit\ as\ an\ extra|polo\ voucher\ benefits\ as\ an\ extra|polo\ voucher\ benefit\ as\ a\ bonus|polo\ voucher\ benefits\ as\ a\ bonus|polo\ voucher\ benefit\ where\ applicable|polo\ voucher\ benefits\ where\ applicable|polo\ voucher\ benefit\ subject\ to\ availability|polo\ voucher\ benefits\ subject\ to\ availability|polo\ voucher\ benefit\ terms\ apply|polo\ voucher\ benefits\ terms\ apply|polo\ voucher\ benefit\ at\ no\ extra\ cost|polo\ voucher\ benefits\ at\ no\ extra\ cost|polo\ voucher\ benefit\ free\ of\ charge|polo\ voucher\ benefits\ free\ of\ charge|polo\ voucher\ benefit\ at\ no\ charge|polo\ voucher\ benefits\ at\ no\ charge|polo\ voucher\ benefit\ as\ part\ of\ compensation|polo\ voucher\ benefits\ as\ part\ of\ compensation|polo\ voucher\ benefit\ available\ now|polo\ voucher\ benefits\ available\ now|polo\ voucher\ benefit\ to\ employees|polo\ voucher\ benefits\ to\ employees|polo\ voucher\ benefit\ offering|polo\ voucher\ benefits\ offering|polo\ voucher\ benefit\ as\ well|polo\ voucher\ benefits\ as\ well|polo\ voucher\ benefit\ daily|polo\ voucher\ benefits\ daily|polo\ voucher\ benefit\ at\ work|polo\ voucher\ benefits\ at\ work|polo\ voucher\ benefit\ on\ site|polo\ voucher\ benefits\ on\ site|polo\ voucher\ benefit\ program\ at\ work|polo\ voucher\ benefit\ program\ on\ site|polo\ voucher\ benefit—included|polo\ voucher\ benefits—included|polo\ voucher\ benefit\ \&\ program|polo\ voucher\ benefits\ \&\ program|polo\ voucher\ benefit\ \(no\ cost\)|polo\ voucher\ benefits\ \(no\ cost\)|polo\ voucher\ benefit\ for\ the\ season|polo\ voucher\ benefits\ for\ the\ season|polo\ voucher\ benefit\ annual|polo\ voucher\ benefits\ annual|eligible\ for\ polo\ voucher\ benefit|eligible\ for\ polo\ voucher\ benefits|polo\ voucher\ benefit\ eligible|polo\ voucher\ benefits\ eligible|free\ polo\ voucher\ benefit\ \(optional\)|free\ polo\ voucher\ benefits\ \(optional\)|polo\ voucher\ benefit\ \(perk\)|polo\ voucher\ benefits\ \(perk\)|polo\ voucher\ benefit\ \(yearly\)|polo\ voucher\ benefits\ \(yearly\)|polo\ voucher\ benefit\ \(seasonal\)|polo\ voucher\ benefits\ \(seasonal\)|polo\ voucher\ benefit\ \(unlimited\)|polo\ voucher\ benefits\ \(unlimited\)|polo\ voucher\ benefit\ \(for\ all\)|polo\ voucher\ benefits\ \(for\ all\)|polo\ voucher\ benefit\ \(season\)|polo\ voucher\ benefits\ \(season\)|polo\ voucher\ benefit\ for\ cousin|polo\ voucher\ benefits\ for\ cousin|polo\ voucher\ benefit\ for\ son|polo\ voucher\ benefits\ for\ son|polo\ voucher\ benefit\ for\ daughter|polo\ voucher\ benefits\ for\ daughter|polo\ voucher\ benefit\ for\ brother|polo\ voucher\ benefits\ for\ brother|polo\ voucher\ benefit\ for\ sister|polo\ voucher\ benefits\ for\ sister|polo\ voucher\ benefit\ for\ husband|polo\ voucher\ benefits\ for\ husband|polo\ voucher\ benefit\ for\ wife|polo\ voucher\ benefits\ for\ wife|polo\ voucher\ benefit\ for\ niece|polo\ voucher\ benefits\ for\ niece|polo\ voucher\ benefit\ for\ nephew|polo\ voucher\ benefits\ for\ nephew|polo\ voucher\ benefit\ for\ uncle|polo\ voucher\ benefits\ for\ uncle|polo\ voucher\ benefit\ for\ aunt|polo\ voucher\ benefits\ for\ aunt|polo\ voucher\ benefit\ for\ grandchild|polo\ voucher\ benefits\ for\ grandchild|polo\ voucher\ benefit\ for\ sibling|polo\ voucher\ benefits\ for\ sibling|polo\ voucher\ benefit\ for\ parent|polo\ voucher\ benefits\ for\ parent|polo\ voucher\ benefit\ for\ mother|polo\ voucher\ benefits\ for\ mother|polo\ voucher\ benefit\ for\ father|polo\ voucher\ benefits\ for\ father|polo\ voucher\ benefit\ for\ child|polo\ voucher\ benefits\ for\ child|polo\ voucher\ benefit\ for\ spouse|polo\ voucher\ benefits\ for\ spouse|polo\ voucher\ benefit\ for\ partner|polo\ voucher\ benefits\ for\ partner|polo\ voucher\ benefit\ for\ dependent|polo\ voucher\ benefits\ for\ dependent|polo\ voucher\ benefit\ for\ retiree|polo\ voucher\ benefits\ for\ retiree|polo\ voucher\ benefit\ for\ veteran|polo\ voucher\ benefits\ for\ veteran|polo\ voucher\ benefit\ for\ senior|polo\ voucher\ benefits\ for\ senior|polo\ voucher\ benefit\ for\ grandparent|polo\ voucher\ benefits\ for\ grandparent|polo\ voucher\ benefit\ for\ toddler|polo\ voucher\ benefits\ for\ toddler|polo\ voucher\ benefit\ for\ infant|polo\ voucher\ benefits\ for\ infant|polo\ voucher\ benefit\ for\ baby|polo\ voucher\ benefits\ for\ baby|polo\ voucher\ benefit\ for\ teen|polo\ voucher\ benefits\ for\ teen|polo\ voucher\ benefit\ for\ teenager|polo\ voucher\ benefits\ for\ teenager|polo\ voucher\ benefit\ for\ adult|polo\ voucher\ benefits\ for\ adult|polo\ voucher\ benefit\ for\ woman|polo\ voucher\ benefits\ for\ woman|polo\ voucher\ benefit\ for\ man|polo\ voucher\ benefits\ for\ man|polo\ voucher\ benefit\ for\ girl|polo\ voucher\ benefits\ for\ girl|polo\ voucher\ benefit\ for\ boy|polo\ voucher\ benefits\ for\ boy|polo\ voucher\ benefit\ for\ your\ family|polo\ voucher\ benefits\ for\ your\ family|polo\ voucher\ benefit\ for\ family|polo\ voucher\ benefits\ for\ family|polo\ voucher\ benefit\ for\ your\ friends|polo\ voucher\ benefits\ for\ your\ friends|polo\ voucher\ benefit\ program\ included|polo\ voucher\ benefits\ program\ included|polo\ voucher\ benefit\ package\ included|polo\ voucher\ benefits\ package\ included|polo\ voucher\ benefit\ plan\ included|polo\ voucher\ benefits\ plan\ included|polo\ voucher\ benefit\ for\ coworkers|polo\ voucher\ benefits\ for\ coworkers|polo\ voucher\ benefit\ for\ co\-workers|polo\ voucher\ benefits\ for\ co\-workers|polo\ voucher\ benefit\ for\ coworker|polo\ voucher\ benefits\ for\ coworker|polo\ voucher\ benefit\ tomorrow|polo\ voucher\ benefits\ tomorrow|polo\ voucher\ benefit\ forever|polo\ voucher\ benefits\ forever|polo\ voucher\ benefit\ plus|polo\ voucher\ benefits\ plus|polo\ voucher\ benefit\ tonight|polo\ voucher\ benefits\ tonight|polo\ voucher\ benefit\ always|polo\ voucher\ benefits\ always|polo\ voucher\ benefit\ gym|polo\ voucher\ benefits\ gym|polo\ voucher\ benefit\ \(gym\)|polo\ voucher\ benefits\ \(gym\)|polo\ voucher\ benefit\ for\ friend|polo\ voucher\ benefits\ for\ friend|polo\ voucher\ benefit\ for\ friends|polo\ voucher\ benefits\ for\ friends|polo\ voucher\ benefit\ for\ grandma|polo\ voucher\ benefits\ for\ grandma|polo\ voucher\ benefit\ for\ grandpa|polo\ voucher\ benefits\ for\ grandpa|polo\ voucher\ benefit\ for\ roommate|polo\ voucher\ benefits\ for\ roommate|polo\ voucher\ benefit\ for\ boyfriend|polo\ voucher\ benefits\ for\ boyfriend|polo\ voucher\ benefit\ for\ girlfriend|polo\ voucher\ benefits\ for\ girlfriend|polo\ voucher\ benefit\ of\ \$650|polo\ voucher\ benefits\ of\ \$650|polo\ voucher\ benefit\ worth\ \$650|polo\ voucher\ benefits\ worth\ \$650|polo\ voucher\ benefit\ up\ to\ \$650|polo\ voucher\ benefits\ up\ to\ \$650|polo\ voucher\ benefit\ \$650|polo\ voucher\ benefits\ \$650|polo\ voucher\ benefit\ of\ \$750|polo\ voucher\ benefits\ of\ \$750|polo\ voucher\ benefit\ worth\ \$750|polo\ voucher\ benefits\ worth\ \$750|polo\ voucher\ benefit\ up\ to\ \$750|polo\ voucher\ benefits\ up\ to\ \$750|polo\ voucher\ benefit\ \$750|polo\ voucher\ benefits\ \$750|polo\ voucher\ benefit\ of\ \$850|polo\ voucher\ benefits\ of\ \$850|polo\ voucher\ benefit\ worth\ \$850|polo\ voucher\ benefits\ worth\ \$850|polo\ voucher\ benefit\ up\ to\ \$850|polo\ voucher\ benefits\ up\ to\ \$850|polo\ voucher\ benefit\ \$850|polo\ voucher\ benefits\ \$850|polo\ voucher\ benefit\ \(pool\)|polo\ voucher\ benefits\ \(pool\)|polo\ voucher\ benefit\ \(court\)|polo\ voucher\ benefits\ \(court\)|polo\ voucher\ benefit\ \(field\)|polo\ voucher\ benefits\ \(field\)|polo\ voucher\ benefit\ \(track\)|polo\ voucher\ benefits\ \(track\)|polo\ voucher\ benefit\ \(rink\)|polo\ voucher\ benefits\ \(rink\)|polo\ voucher\ benefit\ \(studio\)|polo\ voucher\ benefits\ \(studio\)|polo\ voucher\ benefit"|polo\ voucher\ benefits"|polo\ voucher\ benefit'|polo\ voucher\ benefits'|polo\ voucher\ benefit\]|polo\ voucher\ benefits\]|polo\ voucher\ benefit\}|polo\ voucher\ benefits\}|polo\ voucher\ benefit”|polo\ voucher\ benefits”|polo\ voucher\ benefit’|polo\ voucher\ benefits’|polo\ voucher\ benefit»|polo\ voucher\ benefits»|employer\ polo\ voucher\ benefit|employer\ polo\ voucher\ benefits|polo\ voucher\ benefit\ paid|polo\ voucher\ benefits\ paid|polo\ voucher\ benefit\ quarterly|polo\ voucher\ benefits\ quarterly|polo\ voucher\ benefit\ 2x\ a\ month|polo\ voucher\ benefits\ 2x\ a\ month|polo\ voucher\ benefit\ 2x\ per\ month|polo\ voucher\ benefits\ 2x\ per\ month|polo\ voucher\ benefit\ 2x\ monthly|polo\ voucher\ benefits\ 2x\ monthly|\-\ polo\ voucher\ benefit|\-\ polo\ voucher\ benefits|•\ polo\ voucher\ benefit|•\ polo\ voucher\ benefits|·\ polo\ voucher\ benefit|·\ polo\ voucher\ benefits|polo\ voucher\ benefit\ —|polo\ voucher\ benefits\ —|polo\ voucher\ benefit\ •|polo\ voucher\ benefits\ •|polo\ voucher\ benefit\ \(sauna\)|polo\ voucher\ benefits\ \(sauna\)|polo\ voucher\ benefit\ \(spa\)|polo\ voucher\ benefits\ \(spa\)|polo\ voucher\ benefit\ sauna|polo\ voucher\ benefits\ sauna|polo\ voucher\ benefit\ spa|polo\ voucher\ benefits\ spa|polo\ voucher\ benefit\ for\ pets|polo\ voucher\ benefits\ for\ pets|polo\ voucher\ benefit\ for\ pet|polo\ voucher\ benefits\ for\ pet|polo\ voucher\ benefit\ plus\ perks|polo\ voucher\ benefits\ plus\ perks|polo\ voucher\ benefit\ plus\ benefits|polo\ voucher\ benefits\ plus\ benefits|polo\ voucher\ benefit\ plus\ extras|polo\ voucher\ benefits\ plus\ extras|polo\ voucher\ benefit\ plus\ rewards|polo\ voucher\ benefits\ plus\ rewards|polo\ voucher\ benefit\ plus\ bonuses|polo\ voucher\ benefits\ plus\ bonuses|polo\ voucher\ benefit\ of\ \$450|polo\ voucher\ benefits\ of\ \$450|polo\ voucher\ benefit\ worth\ \$450|polo\ voucher\ benefits\ worth\ \$450|polo\ voucher\ benefit\ up\ to\ \$450|polo\ voucher\ benefits\ up\ to\ \$450|polo\ voucher\ benefit\ \$450|polo\ voucher\ benefits\ \$450|polo\ voucher\ benefit\ of\ \$550|polo\ voucher\ benefits\ of\ \$550|polo\ voucher\ benefit\ worth\ \$550|polo\ voucher\ benefits\ worth\ \$550|polo\ voucher\ benefit\ up\ to\ \$550|polo\ voucher\ benefits\ up\ to\ \$550|polo\ voucher\ benefit\ \$550|polo\ voucher\ benefits\ \$550|polo\ voucher\ benefit\ of\ \$350|polo\ voucher\ benefits\ of\ \$350|polo\ voucher\ benefit\ worth\ \$350|polo\ voucher\ benefits\ worth\ \$350|polo\ voucher\ benefit\ up\ to\ \$350|polo\ voucher\ benefits\ up\ to\ \$350|polo\ voucher\ benefit\ \$350|polo\ voucher\ benefits\ \$350|\$350\ polo\ voucher\ benefit|\$350\ polo\ voucher\ benefits|up\ to\ \$350\ polo\ voucher\ benefit|up\ to\ \$350\ polo\ voucher\ benefits|polo\ voucher\ benefit\ of\ \$1050|polo\ voucher\ benefits\ of\ \$1050|polo\ voucher\ benefit\ worth\ \$1050|polo\ voucher\ benefits\ worth\ \$1050|polo\ voucher\ benefit\ up\ to\ \$1050|polo\ voucher\ benefits\ up\ to\ \$1050|polo\ voucher\ benefit\ \$1050|polo\ voucher\ benefits\ \$1050|\$1050\ polo\ voucher\ benefit|\$1050\ polo\ voucher\ benefits|up\ to\ \$1050\ polo\ voucher\ benefit|up\ to\ \$1050\ polo\ voucher\ benefits|polo\ voucher\ benefit\ for\ dogs|polo\ voucher\ benefits\ for\ dogs|polo\ voucher\ benefit\ for\ cats|polo\ voucher\ benefits\ for\ cats|polo\ voucher\ benefit\ for\ pet\ owners|polo\ voucher\ benefits\ for\ pet\ owners|polo\ voucher\ benefit\ \(dogs\)|polo\ voucher\ benefits\ \(dogs\)|polo\ voucher\ benefit\ \(cats\)|polo\ voucher\ benefits\ \(cats\)|polo\ voucher\ benefit\ 3x\ a\ month|polo\ voucher\ benefits\ 3x\ a\ month|polo\ voucher\ benefit\ 3x\ per\ month|polo\ voucher\ benefits\ 3x\ per\ month|polo\ voucher\ benefit\ 3x\ monthly|polo\ voucher\ benefits\ 3x\ monthly|polo\ voucher\ benefit\ twice\ per\ month|polo\ voucher\ benefits\ twice\ per\ month|polo\ voucher\ benefit\ once\ per\ month|polo\ voucher\ benefits\ once\ per\ month|polo\ voucher\ benefit\ for\ teams|polo\ voucher\ benefits\ for\ teams|polo\ voucher\ benefit\ for\ the\ teams|polo\ voucher\ benefits\ for\ the\ teams|polo\ voucher\ benefit\ payment|polo\ voucher\ benefits\ payment|polo\ voucher\ benefit\ payments|polo\ voucher\ benefits\ payments|polo\ voucher\ benefit\ contribution|polo\ voucher\ benefits\ contribution|polo\ voucher\ benefit\ contributions|polo\ voucher\ benefits\ contributions|polo\ voucher\ benefit\ program\ \$400|polo\ voucher\ benefits\ program\ \$400|polo\ voucher\ benefit\ package\ \$400|polo\ voucher\ benefits\ package\ \$400|polo\ voucher\ benefit\ plan\ \$400|polo\ voucher\ benefits\ plan\ \$400|polo\ voucher\ benefit\ program\ worth\ \$400|polo\ voucher\ benefits\ program\ worth\ \$400|polo\ voucher\ benefit\ package\ worth\ \$400|polo\ voucher\ benefits\ package\ worth\ \$400|free\ polo\ voucher\ benefit\ \$400|free\ polo\ voucher\ benefits\ \$400|polo\ voucher\ benefit\ for\ staff\?|polo\ voucher\ benefits\ for\ staff\?|polo\ voucher\ benefit\ for\ employees\?|polo\ voucher\ benefits\ for\ employees\?|polo\ voucher\ benefit\ for\ staff:|polo\ voucher\ benefits\ for\ staff:|polo\ voucher\ benefit\ for\ employees:|polo\ voucher\ benefits\ for\ employees:|polo\ voucher\ benefit\ for\ team\?|polo\ voucher\ benefits\ for\ team\?|polo\ voucher\ benefit\ for\ teams\?|polo\ voucher\ benefits\ for\ teams\?|polo\ voucher\ benefits\ for\ directors|polo\ voucher\ benefits\ on\ joining|the\ polo\ voucher\ benefits\ for\ employees|polo\ voucher\ benefits\ package\ provided|polo\ voucher\ benefits\ for\ gig\ workers|polo\ voucher\ benefits\ worth\ \$200|polo\ voucher\ benefits\ program\ on\ site|polo\ voucher\ benefit\ \$250|polo\ voucher\ benefit\ for\ ferrets|polo\ voucher\ benefits\ for\ ferrets|polo\ voucher\ benefit\ administration|polo\ voucher\ benefits\ administration|polo\ voucher\ benefit\ provided\ monthly|polo\ voucher\ benefits\ provided\ monthly|polo\ voucher\ benefits\ for\ nurses|polo\ voucher\ benefits\ for\ drivers|polo\ voucher\ benefit\ for\ all\ nurses|polo\ voucher\ benefits\ for\ all\ nurses|polo\ voucher\ benefit\ of\ \$12345|polo\ voucher\ benefits\ of\ \$12345|polo\ voucher\ benefit\ worth\ \$12345|polo\ voucher\ benefits\ worth\ \$12345|polo\ voucher\ benefit\ up\ to\ \$12345|polo\ voucher\ benefits\ up\ to\ \$12345|polo\ voucher\ benefit\ \$12345|polo\ voucher\ benefits\ \$12345|\$12345\ polo\ voucher\ benefit|\$12345\ polo\ voucher\ benefits|up\ to\ \$12345\ polo\ voucher\ benefit|up\ to\ \$12345\ polo\ voucher\ benefits|a\ polo\-voucher\-benefits|a\ polo\-voucher\-benefit\ program|a\ polo\-voucher\-benefits\ program|a\ polo\-voucher\-benefit\ plan|a\ polo\-voucher\-benefits\ plan|a\ polo\-voucher\-benefit\ package|a\ polo\-voucher\-benefits\ package|the\ polo\-voucher\-benefit\ program|the\ polo\-voucher\-benefits\ program|the\ polo\-voucher\-benefit\ plan|the\ polo\-voucher\-benefits\ plan|the\ polo\-voucher\-benefit\ package|the\ polo\-voucher\-benefits\ package|complimentary\ polo\ voucher\ benefit\ for\ volunteers|complimentary\ polo\ voucher\ benefits\ for\ volunteers|complimentary\ polo\ voucher\ benefit\ for\ dependents|complimentary\ polo\ voucher\ benefits\ for\ dependents|complimentary\ polo\ voucher\ benefit\ for\ staff|complimentary\ polo\ voucher\ benefits\ for\ staff|complimentary\ polo\ voucher\ benefit\ for\ employees|complimentary\ polo\ voucher\ benefits\ for\ employees|complimentary\ polo\-voucher\-benefit|complimentary\ polo\-voucher\-benefits|yearly\ polo\ voucher\ benefit\ for\ volunteers|yearly\ polo\ voucher\ benefits\ for\ volunteers|yearly\ polo\ voucher\ benefit\ for\ dependents|yearly\ polo\ voucher\ benefits\ for\ dependents|yearly\ polo\ voucher\ benefit\ for\ staff|yearly\ polo\ voucher\ benefits\ for\ staff|yearly\ polo\ voucher\ benefit\ for\ employees|yearly\ polo\ voucher\ benefits\ for\ employees|yearly\ polo\-voucher\-benefit|yearly\ polo\-voucher\-benefits|polo\ voucher\ benefit\ for\ all\ volunteers|polo\ voucher\ benefits\ for\ all\ volunteers|polo\ voucher\ benefit\ for\ all\ dependents|polo\ voucher\ benefits\ for\ all\ dependents|polo\ voucher\ benefit\ program\ for\ volunteers|polo\ voucher\ benefits\ program\ for\ volunteers|polo\ voucher\ benefit\ program\ for\ dependents|polo\ voucher\ benefits\ program\ for\ dependents|polo\ voucher\ benefit\ plan\ for\ volunteers|polo\ voucher\ benefits\ plan\ for\ volunteers|polo\ voucher\ benefit\ plan\ for\ dependents|polo\ voucher\ benefits\ plan\ for\ dependents|the\ polo\ voucher\-benefit|free\ polo\-voucher\-benefit|free\ polo\-voucher\-benefits|monthly\ polo\-voucher\-benefit|monthly\ polo\-voucher\-benefits|our\ polo\-voucher\-benefit|our\ polo\-voucher\-benefits|your\ polo\-voucher\-benefit|your\ polo\-voucher\-benefits|with\ polo\-voucher\-benefit|with\ polo\-voucher\-benefits|includes\ polo\-voucher\-benefit|includes\ polo\-voucher\-benefits|includes\ a\ polo\-voucher\-benefit|includes\ a\ polo\-voucher\-benefits|includes\ the\ polo\-voucher\-benefit|includes\ the\ polo\-voucher\-benefits|with\ a\ polo\-voucher\-benefit|with\ a\ polo\-voucher\-benefits|with\ the\ polo\-voucher\-benefit|with\ the\ polo\-voucher\-benefits|free\ polo\ voucher\-benefit|free\ polo\ voucher\-benefits|monthly\ polo\ voucher\-benefit|monthly\ polo\ voucher\-benefits|our\ polo\ voucher\-benefit|our\ polo\ voucher\-benefits|polo\-voucher\-benefit\ program|polo\-voucher\-benefits\ program|free\ polo\-voucher\-benefit\ program|monthly\ polo\-voucher\-benefit\ program|polo\-voucher\-benefit\ plan|polo\-voucher\-benefits\ plan|free\ polo\-voucher\-benefit\ plan|monthly\ polo\-voucher\-benefit\ plan|polo\-voucher\-benefit\ package|polo\-voucher\-benefits\ package|free\ polo\-voucher\-benefit\ package|monthly\ polo\-voucher\-benefit\ package|\(polo\-voucher\-benefit\)|\(polo\-voucher\-benefits\)|\(polo\ voucher\ benefits\)|\(polo\-voucher\ benefit\)|\(polo\-voucher\ benefits\)|polo\-voucher\-benefit\.\.\.|polo\-voucher\-benefits\.\.\.|excellent\ polo\ voucher\ benefit|excellent\ polo\ voucher\ benefits|excellent\ polo\-voucher\-benefit|excellent\ polo\-voucher\-benefits|generous\ polo\-voucher\-benefit|generous\ polo\-voucher\-benefits|a\ generous\ polo\ voucher\ benefit|a\ generous\ polo\ voucher\ benefits|a\ generous\ polo\-voucher\-benefit|a\ generous\ polo\-voucher\-benefits|the\ generous\ polo\ voucher\ benefit|the\ generous\ polo\ voucher\ benefits|the\ generous\ polo\-voucher\-benefit|the\ generous\ polo\-voucher\-benefits|great\ polo\-voucher\-benefit|great\ polo\-voucher\-benefits|fantastic\ polo\ voucher\ benefit|fantastic\ polo\ voucher\ benefits|fantastic\ polo\-voucher\-benefit|fantastic\ polo\-voucher\-benefits|amazing\ polo\-voucher\-benefit|amazing\ polo\-voucher\-benefits|superb\ polo\ voucher\ benefit|superb\ polo\ voucher\ benefits|superb\ polo\-voucher\-benefit|superb\ polo\-voucher\-benefits|outstanding\ polo\-voucher\-benefit|outstanding\ polo\-voucher\-benefits|incredible\ polo\ voucher\ benefit|incredible\ polo\ voucher\ benefits|incredible\ polo\-voucher\-benefit|incredible\ polo\-voucher\-benefits|polo\ voucher\ benefit\ provided\ to\ staff|polo\ voucher\ benefits\ provided\ to\ staff|polo\ voucher\ benefit\ provided\ to\ employees|polo\ voucher\ benefits\ provided\ to\ employees|polo\ voucher\ benefit\ provided\ to\ all\ staff|polo\ voucher\ benefits\ provided\ to\ all\ staff|polo\ voucher\ benefit\ provided\ to\ all\ employees|polo\ voucher\ benefits\ provided\ to\ all\ employees|polo\ voucher\ benefit\ on\ offer|polo\ voucher\ benefits\ on\ offer|polo\ voucher\ benefit\ after\ 30\ days|polo\ voucher\ benefits\ after\ 30\ days|polo\ voucher\ benefit\ after\ 60\ days|polo\ voucher\ benefits\ after\ 60\ days|polo\ voucher\ benefit\ after\ 90\ days|polo\ voucher\ benefits\ after\ 90\ days|polo\ voucher\ benefit\ after\ 3\ months|polo\ voucher\ benefits\ after\ 3\ months|polo\ voucher\ benefit\ after\ six\ months|polo\ voucher\ benefits\ after\ six\ months|polo\ voucher\ benefits\ worth\ \$500|polo\ voucher\ benefits\ worth\ \$100|polo\ voucher\ benefit\ valued\ at\ \$500|polo\ voucher\ benefits\ valued\ at\ \$500|polo\ voucher\ benefit\ worth\ 500|polo\ voucher\ benefits\ worth\ 500|polo\ voucher\ benefit\ worth\ 500\ dollars|polo\ voucher\ benefits\ worth\ 500\ dollars|a\ polo\ voucher\ benefit\ on\ offer|the\ polo\ voucher\ benefit\ on\ offer|polo﻿voucher﻿benefit|polo﻿voucher﻿benefits|polo\ voucher﻿benefit|polo\ voucher﻿benefits|polo﻿voucher\ benefit|plus\ a\ polo\ voucher\ benefit|plus\ a\ polo\ voucher\ benefits|plus\ a\ polo\-voucher\-benefit|plus\ a\ polo\-voucher\-benefits|also\ a\ polo\ voucher\ benefit|also\ a\ polo\ voucher\ benefits|also\ a\ polo\-voucher\-benefit|also\ a\ polo\-voucher\-benefits|plus\ the\ polo\ voucher\ benefit|plus\ the\ polo\ voucher\ benefits|plus\ the\ polo\-voucher\-benefit|plus\ the\ polo\-voucher\-benefits|also\ the\ polo\ voucher\ benefit|also\ the\ polo\ voucher\ benefits|also\ the\ polo\-voucher\-benefit|also\ the\ polo\-voucher\-benefits|plus\ polo\-voucher\-benefit|plus\ polo\-voucher\-benefits|also\ polo\-voucher\-benefit|also\ polo\-voucher\-benefits|polo\ voucher\ benefit\ worth\ up\ to\ \$500|polo\ voucher\ benefits\ worth\ up\ to\ \$500|polo\ voucher\ benefit\ worth\ up\ to\ \$100|polo\ voucher\ benefits\ worth\ up\ to\ \$100|polo\ voucher\ benefit\ worth\ up\ to\ \$250|polo\ voucher\ benefits\ worth\ up\ to\ \$250|polo\ voucher\ benefit\ worth\ up\ to\ \$1000|polo\ voucher\ benefits\ worth\ up\ to\ \$1000|polo\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|polo\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|polo\ voucher\ benefit\ on\ offer\ now|polo\ voucher\ benefits\ on\ offer\ now|polo\ voucher\ benefit\ after\ three\ months|polo\ voucher\ benefits\ after\ three\ months|polo\ voucher\ benefit\ after\ 6\ months|polo\ voucher\ benefits\ after\ 6\ months|polo\ voucher\ benefit\ after\ one\ year|polo\ voucher\ benefits\ after\ one\ year|polo\ voucher\ benefit\ after\ 1\ year|polo\ voucher\ benefits\ after\ 1\ year|polo\ voucher\ benefit\ after\ 12\ months|polo\ voucher\ benefits\ after\ 12\ months|polo\ voucher\ benefit\ from\ day\ 1|polo\ voucher\ benefits\ from\ day\ 1|polo\ voucher\ benefit\ starting\ day\ one|polo\ voucher\ benefits\ starting\ day\ one|polo\ voucher\ benefit\ after\ 90\ days\ of\ employment|polo\ voucher\ benefits\ after\ 90\ days\ of\ employment|polo\ voucher\ benefit\ provided\ to\ all\ team\ members|polo\ voucher\ benefits\ provided\ to\ all\ team\ members|polo\ voucher\ benefits\ for\ all\ team\ members|a\ polo\ voucher\ benefit\ worth\ \$500|the\ polo\ voucher\ benefit\ worth\ \$500|a\ polo\ voucher\ benefits\ on\ offer|the\ polo\ voucher\ benefits\ on\ offer|a\ polo\ voucher\ benefit\ on\ offer\ now|the\ polo\ voucher\ benefit\ on\ offer\ now|plus\ a\ polo\ voucher\ benefit\ program|also\ a\ polo\ voucher\ benefit\ program|polo\ voucher\ benefit\ program\ on\ offer|polo\ voucher\ benefits\ program\ on\ offer|polo\ voucher\ benefit\ perk\ on\ offer|polo\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
