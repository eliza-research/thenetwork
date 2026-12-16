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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ program|hackysack\ voucher\ provided\ benefit|hackysack\ voucher\ allowance\ benefit|hackysack\ voucher\ stipend\ benefit|hackysack\ voucher\ coverage\ benefit|hackysack\ voucher\ perk\ benefit\ program|hackysack\ voucher\ access\ benefit\ program|hackysack\ voucher\ benefit\ provided|employee\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ included|hackysack\ voucher\ benefit\ package|includes\ hackysack\ voucher\ benefit|free\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\-program|hackysack\-voucher\ benefit\-program|hackysack\ voucher\ benefit\ plan|hackysack\ voucher\ benefit\ offered|hackysack\ voucher\ benefits\ program|hackysack\ voucher\-benefit|hackysack\-voucher\ benefit|hackysack\-voucher\-benefit|hackysack\ voucher\-benefit\ program|hackysack\ voucher\ benefits\ package|employee\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefits\ included|hackysack\-voucher\ benefits|hackysack\ voucher\ benefits\ plan|hackysack\ voucher\ benefits\ offered|includes\ hackysack\ voucher\ benefits|free\ hackysack\ voucher\ benefits|a\ hackysack\ voucher\ benefit|the\ hackysack\ voucher\ benefit|\(hackysack\ voucher\ benefit\)|hackysack\ voucher\ benefit\?|hackysack\ voucher\ benefit:|hackysack–voucher\ benefit|a\ hackysack\ voucher\ benefits|the\ hackysack\ voucher\ benefits|free\ hackysack\ voucher\ benefits\ program|free\ hackysack\ voucher\ benefit\ program|hackysack\ voucher\ benefit\ available|hackysack\ voucher\ benefits\ available|our\ hackysack\ voucher\ benefit|with\ hackysack\ voucher\ benefit|hackysack\ voucher–benefit|hackysack\ voucher\ benefit\ for\ employees|hackysack\ voucher\ benefits\ for\ employees|hackysack\ voucher\ benefit\ for\ staff|hackysack\ voucher\ benefits\ for\ staff|hackysack\ voucher\ benefit\ for\ all\ staff|hackysack\ voucher\ benefits\ for\ all\ staff|hackysack—voucher\ benefit|hackysack\ voucher—benefit|hackysack—voucher\ benefits|hackysack\ voucher—benefits|hackysack–voucher\ benefits|hackysack\ voucher–benefits|hackysack\ voucher\-benefits|hackysack\-voucher\-benefits|hackysack\ voucher\-benefits\ program|hackysack\-voucher\ benefits\ program|hackysack\ voucher\ benefit\ for\ all\ employees|hackysack\ voucher\ benefits\ for\ all\ employees|hackysack\-voucher\ benefit\ program|hackysack\-voucher\ benefit\ plan|hackysack\-voucher\ benefits\ plan|hackysack\ voucher\ benefit\ programs|hackysack\ voucher\ benefits\ programs|hackysack\ voucher\ benefits\-program|hackysack–voucher\ benefit\ program|hackysack—voucher\ benefit\ program|a\ hackysack\ voucher\ benefit\ program|the\ hackysack\ voucher\ benefit\ program|a\ hackysack\ voucher\ benefits\ program|hackysack–voucher–benefit|hackysack–voucher–benefits|hackysack—voucher—benefit|hackysack\ voucher\ benefit\ for\ team|hackysack\ voucher\ benefits\ for\ team|hackysack\ voucher\ benefit\ for\ the\ team|hackysack\ voucher\ benefits\ for\ the\ team|including\ hackysack\ voucher\ benefit|including\ hackysack\ voucher\ benefits|includes\ a\ hackysack\ voucher\ benefit|includes\ the\ hackysack\ voucher\ benefit|including\ a\ hackysack\ voucher\ benefit|including\ the\ hackysack\ voucher\ benefit|your\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ packages|hackysack\ voucher\ benefit\ plans|hackysack\ voucher\ benefits\ packages|hackysack\ voucher\ benefits\ plans|hackysack\ voucher\ benefit\ for\ everyone|hackysack\ voucher\ benefits\ for\ everyone|hackysack\ voucher\ benefit\ for\ members|hackysack\ voucher\ benefit\ for\ workers|hackysack—voucher—benefits|hackysack\ voucher\ benefit\ for\ colleagues|hackysack\ voucher\ benefit\ for\ teammates|hackysack\ voucher\ benefits\ for\ teammates|hackysack\ voucher\ benefits\ for\ workers|hackysack\ voucher\ benefit\ for\ personnel|hackysack\ voucher\ benefits\ for\ personnel|hackysack\ voucher\ benefit\ program\ for\ employees|hackysack\ voucher\ benefits\ program\ for\ employees|hackysack\ voucher\ benefit\ plan\ for\ staff|hackysack\ voucher\ benefits\ plan\ for\ staff|hackysack\ voucher\ benefit\ program\ for\ staff|hackysack\ voucher\ benefit\ plan\ for\ employees|hackysack\ voucher\ benefits\ program\ for\ staff|hackysack\ voucher\ benefits\ plan\ for\ employees|hackysack\ voucher\ benefit\ for\ our\ staff|hackysack\ voucher\ benefits\ for\ our\ staff|hackysack\ voucher\ benefit\ for\ our\ team|hackysack\ voucher\ benefits\ for\ our\ team|hackysack\ voucher\ benefit\ for\ our\ employees|employee\ hackysack\ voucher\ benefit\ program|employee\ hackysack\ voucher\ benefits\ program|employee\ hackysack\ voucher\ benefit\ plan|employees\ hackysack\ voucher\ benefit\ program|staff\ hackysack\ voucher\ benefit\ program|monthly\ hackysack\ voucher\ benefit|monthly\ hackysack\ voucher\ benefits|monthly\ hackysack\ voucher\ benefit\ program|monthly\ hackysack\ voucher\ benefits\ program|monthly\ hackysack\ voucher\ benefit\ plan|monthly\ hackysack\ voucher\ benefits\ plan|free\ hackysack\ voucher\ benefit\ plan|free\ hackysack\ voucher\ benefits\ plan|hackysack\ voucher\ benefit\ plan\ provided|hackysack\ voucher\ benefits\ plan\ provided|hackysack\ voucher\ benefit\ program\ provided|hackysack\ voucher\ benefit\ package\ provided|our\ hackysack\ voucher\ benefits|hackysack\-voucher\ benefit\ for\ staff|hackysack\-voucher\ benefits\ for\ staff|hackysack\-voucher\ benefit\ for\ employees|hackysack\-voucher\ benefit\ for\ team|hackysack\-voucher\ benefit\ for\ all\ employees|hackysack\-voucher\ benefit\ for\ all\ staff|hackysack\ voucher\ benefit\ for\ contractors|hackysack\ voucher\ benefits\ for\ contractors|hackysack\ voucher\ benefit\ scheme|hackysack\ voucher\ benefits\ scheme|a\ hackysack\-voucher\-benefit|a\ hackysack\-voucher\ benefit|a\ hackysack\ voucher\-benefit|the\ hackysack\-voucher\-benefit|the\ hackysack\-voucher\ benefits|the\ hackysack\ voucher\-benefits|the\ hackysack\-voucher\-benefits|hackysack\-voucher\ benefits\ programs|hackysack\-voucher\-benefits\ programs|hackysack\ voucher\-benefits\ programs|annual\ hackysack\ voucher\ benefit|annual\ hackysack\ voucher\ benefits|annual\ hackysack\ voucher\ benefit\ program|annual\ hackysack\ voucher\ benefit\ plan|hackysack\ voucher\ benefit\ for\ interns|hackysack\ voucher\ benefits\ for\ interns|hackysack\ voucher\ benefit\ program\ for\ interns|generous\ hackysack\ voucher\ benefit|generous\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ for\ you|hackysack\ voucher\ benefits\ for\ you|with\ a\ hackysack\ voucher\ benefit|with\ a\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ program\ for\ team|hackysack\ voucher\ benefits\ program\ for\ team|hackysack\ voucher\ benefit\ plan\ for\ team|hackysack\ voucher\ benefits\ plan\ for\ team|hackysack\ voucher\ benefit\ program\ for\ the\ team|hackysack\ voucher\ benefit\ plan\ for\ the\ team|hackysack\ voucher\ benefit\ program\ for\ our\ team|hackysack\ voucher\ benefit\ plan\ for\ our\ team|hackysack\ voucher\ benefit\ package\ for\ team|hackysack\ voucher\ benefits\ package\ for\ team|hackysack\ voucher\ benefit\ programs\ for\ team|hackysack\ voucher\ benefit\ plans\ for\ team|hackysack\ voucher\ benefit\ for\ new\ hires|hackysack\ voucher\ benefits\ for\ new\ hires|hackysack\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hackysack\ voucher\ benefit|quarterly\ hackysack\ voucher\ benefits|quarterly\ hackysack\ voucher\ benefit\ program|quarterly\ hackysack\ voucher\ benefit\ plan|hackysack\ vouchers\ benefit|hackysack\ vouchers\ benefits|hackysack\ voucher\ benefit\ monthly|hackysack\ voucher\ benefits\ monthly|wellness\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\.\.\.|hackysack\ voucher\ benefit\ program\ for\ all\ employees|hackysack\ voucher\ benefit\ plan\ for\ all\ staff|hackysack\ voucher\ benefit\ package\ for\ employees|hackysack\ voucher\ benefit\ program\ for\ contractors|hackysack\ voucher\ benefit\ scheme\ for\ employees|hackysack\ voucher\ benefit\ for\ all\ team\ members|hackysack\ voucher\ benefit\ available\ for\ employees|hackysack\ voucher\ benefit\ included\ for\ staff|hackysack\ voucher\ benefit\ stipend|hackysack\ voucher\ benefit\ of\ \$100|hackysack\ voucher\ benefits\ program\ for\ all\ employees|hackysack\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hackysack\ voucher\ benefit|free\ monthly\ hackysack\ voucher\ benefits|monthly\ free\ hackysack\ voucher\ benefit|free\ weekly\ hackysack\ voucher\ benefit|free\ annual\ hackysack\ voucher\ benefit|free\ quarterly\ hackysack\ voucher\ benefit|weekly\ hackysack\ voucher\ benefit|weekly\ hackysack\ voucher\ benefits|daily\ hackysack\ voucher\ benefit|daily\ hackysack\ voucher\ benefits|generous\ hackysack\ voucher\ benefit\ program|generous\ hackysack\ voucher\ benefits\ program|generous\ hackysack\ voucher\ benefit\ plan|generous\ hackysack\ voucher\ benefit\ package|monthly\ hackysack\ voucher\ benefit\ package|monthly\ hackysack\ voucher\ benefits\ package|annual\ hackysack\ voucher\ benefit\ package|quarterly\ hackysack\ voucher\ benefit\ package|weekly\ hackysack\ voucher\ benefit\ package|monthly\ hackysack\ voucher\ stipend\ benefit|hackysack\ voucher\ benefit\ entitlement|hackysack\ voucher\ benefits\ entitlement|hackysack\ voucher\ benefit\ offer|hackysack\ voucher\ benefits\ offer|hackysack\ voucher\ benefit\ perk|hackysack\ voucher\ benefits\ perk|hackysack\ voucher\ benefit\ available\ for\ staff|hackysack\ voucher\ benefit\ \(included\)|hackysack\ voucher\ benefits\ \(included\)|free\ hackysack\ voucher\ benefit\ for\ staff|free\ hackysack\ voucher\ benefits\ for\ staff|free\ hackysack\ voucher\ benefit\ for\ employees|free\ hackysack\ voucher\ benefits\ for\ employees|free\ hackysack\ voucher\ benefit\ for\ team|free\ hackysack\ voucher\ benefit\ for\ all\ staff|free\ hackysack\ voucher\ benefit\ for\ our\ staff|free\ hackysack\ voucher\ benefit\ for\ our\ team|our\ hackysack\ voucher\ benefit\ program|our\ hackysack\ voucher\ benefits\ program|our\ hackysack\ voucher\ benefit\ plan|our\ hackysack\ voucher\ benefits\ plan|our\ hackysack\ voucher\ benefit\ package|our\ hackysack\ voucher\ benefits\ package|your\ hackysack\ voucher\ benefit\ program|your\ hackysack\ voucher\ benefit\ plan|hackysack\ voucher\ benefit\ for\ remote\ staff|hackysack\ voucher\ benefits\ for\ remote\ staff|hackysack\ voucher\ benefit\ for\ remote\ employees|hackysack\ voucher\ benefits\ for\ remote\ employees|hackysack\ voucher\ benefit\ for\ remote\ team|hackysack\ voucher\ benefit\ for\ remote\ workers|hackysack\ voucher\ benefit\ for\ remote\ team\ members|remote\ hackysack\ voucher\ benefit|remote\ hackysack\ voucher\ benefits|remote\ hackysack\ voucher\ benefit\ program|hackysack\ voucher\ benefit\ for\ hybrid\ staff|hackysack\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ for\ on\-site\ staff|staff\ hackysack\ voucher\ benefit|staff\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ schemes|hackysack\ voucher\ benefits\ schemes|hackysack\ voucher\ benefit\ of\ \$50|hackysack\ voucher\ benefits\ of\ \$50|hackysack\ voucher\ benefit\ of\ \$25|hackysack\ voucher\ benefit\ of\ \$200|monthly\ free\ hackysack\ voucher\ benefits|free\ monthly\ hackysack\ voucher\ benefit\ program|with\ hackysack\ voucher\ benefits|with\ the\ hackysack\ voucher\ benefit|with\ the\ hackysack\ voucher\ benefits|our\ hackysack\ voucher\ benefit\ for\ staff|our\ hackysack\ voucher\ benefits\ for\ staff|our\ hackysack\ voucher\ benefit\ for\ employees|our\ hackysack\ voucher\ benefit\ for\ team|your\ hackysack\ voucher\ benefit\ for\ staff|hackysack\ voucher\ benefits\ provided|hackysack\ voucher\ benefit\ provided\ for\ staff|weekly\ hackysack\ voucher\ benefit\ program|weekly\ hackysack\ voucher\ benefits\ program|weekly\ hackysack\ voucher\ benefit\ plan|daily\ hackysack\ voucher\ benefit\ program|hackysack\ voucher\ benefit\ for\ part\-timers|hackysack\ voucher\ benefits\ for\ part\-timers|hackysack\ voucher\ benefit\ for\ part\-time\ staff|hackysack\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hackysack\ voucher\ benefit|complimentary\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ for\ vendors|hackysack\ voucher\ benefits\ for\ vendors|hackysack\ voucher\ benefit\ onsite|hackysack\ voucher\ benefits\ onsite|hackysack\ voucher\ benefit\ on\-site|hackysack\ voucher\ benefit\ for\ seasonal\ staff|hackysack\ voucher\ benefits\ for\ seasonal\ staff|hackysack\ voucher\ benefit\ for\ temporary\ staff|hackysack\ voucher\ benefits\ for\ temporary\ staff|hackysack\ voucher\ benefit\ for\ contract\ staff|hackysack\ voucher\ benefits\ for\ contract\ staff|hackysack\ voucher\ benefits\ for\ on\-site\ staff|hackysack\ voucher\ benefits\ for\ on\-site\ employees|hackysack\ voucher\ benefits\ for\ hybrid\ staff|hackysack\ voucher\ benefits\ for\ hybrid\ employees|hackysack\ voucher\ benefit\ for\ hybrid\ team|hackysack\ voucher\ benefits\ for\ hybrid\ team|hackysack\ voucher\ benefits\ for\ remote\ workers|hackysack\ voucher\ benefit\ for\ on\-site\ team|hackysack\ voucher\ benefits\ for\ on\-site\ team|hackysack\ voucher\ benefit\ for\ on\-site\ workers|hackysack\ voucher\ benefits\ for\ on\-site\ workers|hackysack\ voucher\ benefit\ included\ for\ everyone|hackysack\ voucher\ benefits\ included\ for\ everyone|hackysack\ voucher\ benefit\ \(free\)|hackysack\ voucher\ benefits\ \(free\)|hackysack\ voucher\ benefit\ for\ seasonal\ employees|hackysack\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hackysack\ voucher\ benefit|temporary\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ for\ seasonal\ workers|hackysack\ voucher\ benefits\ for\ seasonal\ workers|hackysack\ voucher\ benefit\ for\ contract\ workers|hackysack\ voucher\ benefits\ for\ contract\ workers|hackysack\ voucher\ benefit\ for\ hybrid\ workers|hackysack\ voucher\ benefits\ for\ hybrid\ workers|hackysack\ voucher\ benefit\ for\ all\ workers|hackysack\ voucher\ benefits\ for\ all\ workers|hackysack\ voucher\ benefit\ options|hackysack\ voucher\ benefits\ options|hackysack\ voucher\ benefit\ option|hackysack\ voucher\ benefit\ for\ volunteers|hackysack\ voucher\ benefits\ for\ volunteers|hackysack\ voucher\ benefits\?|hackysack\ voucher\ benefits:|hackysack\ voucher\ benefits\.|hackysack\ voucher\ benefits!|hackysack\ voucher\ benefits\)|hackysack\ voucher\ benefit\ included\ for\ all|employees\ hackysack\ voucher\ benefit|employees\ hackysack\ voucher\ benefits|a\ hackysack\ voucher\ benefit\ for\ employees|a\ hackysack\ voucher\ benefit\ for\ staff|the\ hackysack\ voucher\ benefit\ for\ employees|the\ hackysack\ voucher\ benefit\ for\ staff|hackysack\ voucher\ benefit\ for\ the\ whole\ team|hackysack\ voucher\ benefits\ for\ the\ whole\ team|hackysack\ voucher\ benefit\ for\ everybody|hackysack\ voucher\ benefits\ for\ everybody|paid\ hackysack\ voucher\ benefit|paid\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ reimbursement|hackysack\ voucher\ benefits\ reimbursement|hackysack\ voucher\ benefit\ for\ new\ staff|hackysack\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hackysack\ voucher\ benefit|includes\ generous\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ for\ new\ employees|hackysack\ voucher\ benefits\ for\ new\ employees|hackysack\ voucher\ benefit\ for\ all|hackysack\ voucher\ benefits\ for\ all|hackysack\ voucher\ benefit\ for\ the\ staff|hackysack\ voucher\ benefits\ for\ the\ staff|hackysack\ voucher\ benefit\ for\ the\ employees|hackysack\ voucher\ benefits\ for\ the\ employees|hackysack\ voucher\ benefit\ for\ people|hackysack\ voucher\ benefits\ for\ people|hackysack\ voucher\ benefit\ for\ the\ office|hackysack\ voucher\ benefits\ for\ the\ office|offers\ hackysack\ voucher\ benefit|offers\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ at\ no\ cost|hackysack\ voucher\ benefits\ at\ no\ cost|hackysack\ voucher\ benefit\ annually|hackysack\ voucher\ benefits\ annually|hackysack\ voucher\ benefit\ yearly|hackysack\ voucher\ benefits\ yearly|hackysack\ voucher\ benefit\ for\ staff\ members|hackysack\ voucher\ benefits\ for\ staff\ members|hackysack\ voucher\ benefit\ of\ \$75|hackysack\ voucher\ benefit\ of\ \$150|hackysack\ voucher\ benefit\ of\ \$1000|yearly\ hackysack\ voucher\ benefit|yearly\ hackysack\ voucher\ benefits|we\ offer\ a\ hackysack\ voucher\ benefit|we\ offer\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ applies|hackysack\ voucher\ benefits\ apply|hackysack\ voucher\ benefit\ eligibility|hackysack\ voucher\ benefits\ eligibility|hackysack\ voucher\ benefit\ for\ freelancers|hackysack\ voucher\ benefits\ for\ freelancers|hackysack\ voucher\ benefit\ for\ gig\ workers|hackysack\ voucher\ benefit\ for\ shift\ workers|hackysack\ voucher\ benefit\ for\ night\ staff|hackysack\ voucher\ benefit\ for\ weekend\ staff|hackysack\ voucher\ benefit\ for\ hourly\ staff|hackysack\ voucher\ benefit\ for\ managers|hackysack\ voucher\ benefit\ for\ directors|hackysack\ voucher\ benefit\ for\ drivers|hackysack\ voucher\ benefit\ for\ nurses|hackysack\ voucher\ benefit\ for\ trainees|hackysack\ voucher\ benefit\ for\ part\-time\ workers|hackysack\ voucher\ benefits\ for\ part\-time\ workers|hackysack\ voucher\ benefit\ for\ full\-time\ workers|hackysack\ voucher\ benefits\ for\ full\-time\ workers|hackysack\ voucher\ benefit\ for\ our\ contractors|hackysack\ voucher\ benefits\ for\ our\ contractors|hackysack\ voucher\ benefit\ of\ \$250|hackysack\ voucher\ benefit\ of\ \$300|hackysack\ voucher\ benefit\ worth\ \$100|hackysack\ voucher\ benefit\ worth\ \$500|hackysack\ voucher\ benefit\ up\ to\ \$100|hackysack\ voucher\ benefits\ up\ to\ \$100|hackysack\ voucher\ benefit\ \(monthly\)|hackysack\ voucher\ benefits\ \(monthly\)|hackysack\ voucher\ benefit\ \(remote\)|hackysack\ voucher\ benefit\ \(for\ employees\)|hackysack\ voucher\ benefit\ subsidy|hackysack\ voucher\ benefit\ discount|hackysack\ voucher\ benefit\ voucher|subsidized\ hackysack\ voucher\ benefit|subsidized\ hackysack\ voucher\ benefits|company\ hackysack\ voucher\ benefit|company\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ –\ program|hackysack\ voucher\ benefit\ –\ included|hackysack\ voucher\ benefit!!|hackysack\ voucher\ benefits!!|hackysack\ voucher\ benefit!\?|hackysack\ voucher\ benefit\ for\ students|hackysack\ voucher\ benefits\ for\ students|hackysack\ voucher\ benefit\ for\ learners|hackysack\ voucher\ benefits\ for\ learners|hackysack\ voucher\ benefit\ for\ pupils|hackysack\ voucher\ benefit\ for\ teachers|hackysack\ voucher\ benefit\ for\ parents|hackysack\ voucher\ benefit\ for\ graduates|hackysack\ voucher\ benefit\ for\ alumni|hackysack\ voucher\ benefit\ for\ a\ student|student\ hackysack\ voucher\ benefit|student\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ credit|hackysack\ voucher\ benefits\ credit|hackysack\ voucher\ benefit\ credits|hackysack\ voucher\ benefit\ worth\ \$250|hackysack\ voucher\ benefits\ worth\ \$250|hackysack\ voucher\ benefit\ worth\ \$50|hackysack\ voucher\ benefit\ worth\ \$200|hackysack\ voucher\ benefit\ worth\ \$75|hackysack\ voucher\ benefit\ worth\ \$150|hackysack\ voucher\ benefit\ of\ \$500|hackysack\ voucher\ benefits\ of\ \$500|hackysack\ voucher\ benefit\ up\ to\ \$250|hackysack\ voucher\ benefits\ up\ to\ \$250|hackysack\ voucher\ benefit\ allowance|hackysack\ voucher\ benefits\ allowance|hackysack\ voucher\ benefit\ cashback|hackysack\ voucher\ benefit\ rebate|hackysack\ voucher\ benefit\ refund|hackysack\ voucher\ benefit\-programs|hackysack\ voucher\ benefits\-programs|hackysack\ voucher\ benefit\-plans|hackysack\ voucher\ benefit\-packages|hackysack\ voucher\ benefit–program|hackysack\ voucher\ benefit–programs|hackysack\ voucher\ benefit–plan|hackysack\ voucher\ benefit–plans|hackysack\ voucher\ benefit–package|hackysack\ voucher\ benefit–packages|hackysack\ voucher\ benefits–program|hackysack\ voucher\ benefits–programs|hackysack\ voucher\ benefit—program|hackysack\ voucher\ benefit—programs|hackysack\ voucher\ benefit—plan|hackysack\ voucher\ benefit—package|hackysack\ voucher\ benefit\ \(staff\)|hackysack\ voucher\ benefits\ \(staff\)|hackysack\ voucher\ benefit\ \(employees\)|hackysack\ voucher\ benefit\ \(team\)|hackysack\ voucher\ benefit\ \(all\ staff\)|hackysack\ voucher\ benefit\ \(everyone\)|hackysack\ voucher\ benefit\ \(for\ staff\)|no\ hackysack\ voucher\ benefit|no\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ policy|hackysack\ voucher\ benefits\ policy|hackysack\ voucher\ benefit\ policies|hackysack\ voucher\ benefits\ for\ colleagues|hackysack\ voucher\ benefits–plan|hackysack\ voucher\ benefits–plans|hackysack\ voucher\ benefits–package|hackysack\ voucher\ benefits–packages|hackysack\ voucher\ benefits—program|hackysack\ voucher\ benefits—programs|hackysack\ voucher\ benefits—plan|hackysack\ voucher\ benefits—plans|hackysack\ voucher\ benefits—package|hackysack\ voucher\ benefits—packages|hackysack\ voucher\ benefit—plans|hackysack\ voucher\ benefit—packages|hackysack\ voucher\ benefit\-perk|hackysack\ voucher\ benefit\-perks|hackysack\ voucher\ benefits\-perk|hackysack\ voucher\ benefit\-scheme|hackysack\ voucher\ benefit\-schemes|hackysack\ voucher\ benefit\-option|hackysack\ voucher\ benefit\-options|hackysack\ voucher\ benefit\-policy|hackysack\ voucher\ benefit\-policies|hackysack\ voucher\ benefit\-entitlement|hackysack\ voucher\ benefit\-reimbursement|hackysack\ voucher\ benefit\-stipend|hackysack\ voucher\ benefit\-allowance|a\ hackysack\ voucher\ benefit\ plan|a\ hackysack\ voucher\ benefit\ plans|a\ hackysack\ voucher\ benefit\ package|a\ hackysack\ voucher\ benefit\ packages|a\ hackysack\ voucher\ benefits\ plan|a\ hackysack\ voucher\ benefits\ package|a\ hackysack\ voucher\ benefit\ perk|a\ hackysack\ voucher\ benefit\ scheme|a\ hackysack\ voucher\ benefit\ policy|the\ hackysack\ voucher\ benefit\ plan|the\ hackysack\ voucher\ benefit\ package|the\ hackysack\ voucher\ benefits\ plan|the\ hackysack\ voucher\ benefits\ package|the\ hackysack\ voucher\ benefit\ perk|the\ hackysack\ voucher\ benefit\ scheme|hackysack\ voucher\ benefit\ today|hackysack\ voucher\ benefits\ today|hackysack\ voucher\ benefit\ now|hackysack\ voucher\ benefits\ now|hackysack\ voucher\ benefit\ plan\ today|hackysack\ voucher\ benefit\ program\ today|hackysack\ voucher\ benefit\ of\ \$400|hackysack\ voucher\ benefits\ of\ \$400|hackysack\ voucher\ benefit\ worth\ \$400|hackysack\ voucher\ benefits\ worth\ \$400|hackysack\ voucher\ benefit\ up\ to\ \$400|hackysack\ voucher\ benefits\ up\ to\ \$400|hackysack\ voucher\ benefit\ of\ \$600|hackysack\ voucher\ benefits\ of\ \$600|hackysack\ voucher\ benefit\ worth\ \$600|hackysack\ voucher\ benefits\ worth\ \$600|hackysack\ voucher\ benefit\ up\ to\ \$600|hackysack\ voucher\ benefits\ up\ to\ \$600|hackysack\ voucher\ benefit\ of\ \$800|hackysack\ voucher\ benefits\ of\ \$800|hackysack\ voucher\ benefit\ worth\ \$800|hackysack\ voucher\ benefits\ worth\ \$800|hackysack\ voucher\ benefit\ up\ to\ \$800|hackysack\ voucher\ benefits\ up\ to\ \$800|hackysack\ voucher\ benefit\ for\ dads|hackysack\ voucher\ benefits\ for\ dads|hackysack\ voucher\ benefit\ for\ fathers|hackysack\ voucher\ benefits\ for\ fathers|hackysack\ voucher\ benefits\ for\ parents|hackysack\ voucher\ benefit\ for\ crew|hackysack\ voucher\ benefits\ for\ crew|hackysack\ voucher\ benefit\ for\ aides|hackysack\ voucher\ benefits\ for\ aides|hackysack\ voucher\ benefit\ for\ temps|hackysack\ voucher\ benefits\ for\ temps|hackysack\ voucher\ benefit\ for\ helpers|hackysack\ voucher\ benefits\ for\ helpers|hackysack\ voucher\ benefit\ for\ apprentices|hackysack\ voucher\ benefits\ for\ apprentices|hackysack\ voucher\ benefit\ for\ applicants|hackysack\ voucher\ benefits\ for\ applicants|hackysack\ voucher\ benefit\ for\ candidates|hackysack\ voucher\ benefits\ for\ candidates|hackysack\ voucher\ benefit\ for\ executives|hackysack\ voucher\ benefits\ for\ executives|hackysack\ voucher\ benefit\ bonus|hackysack\ voucher\ benefits\ bonus|hackysack\ voucher\ benefit\ grant|hackysack\ voucher\ benefits\ grant|hackysack\ voucher\ benefit\ points|hackysack\ voucher\ benefits\ points|hackysack\ voucher\ benefit\ reward|hackysack\ voucher\ benefits\ reward|hackysack\ voucher\ benefit\ coverage|hackysack\ voucher\ benefits\ coverage|hackysack\ voucher\ benefit\ fund|hackysack\ voucher\ benefits\ fund|hackysack\ voucher\ benefit\ support|hackysack\ voucher\ benefits\ support|additional\ hackysack\ voucher\ benefit|additional\ hackysack\ voucher\ benefits|extra\ hackysack\ voucher\ benefit|extra\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ \$400|hackysack\ voucher\ benefits\ \$400|hackysack\ voucher\ benefit\ \$600|hackysack\ voucher\ benefits\ \$600|hackysack\ voucher\ benefit\ \$800|hackysack\ voucher\ benefits\ \$800|hackysack\ voucher\ benefit\ \$900|hackysack\ voucher\ benefits\ \$900|hackysack\ voucher\ benefit\ of\ \$900|hackysack\ voucher\ benefits\ of\ \$900|hackysack\ voucher\ benefit\ worth\ \$900|hackysack\ voucher\ benefits\ worth\ \$900|hackysack\ voucher\ benefit\ up\ to\ \$900|hackysack\ voucher\ benefits\ up\ to\ \$900|hackysack\ voucher\ benefit\ for\ moms|hackysack\ voucher\ benefits\ for\ moms|hackysack\ voucher\ benefit\ for\ mothers|hackysack\ voucher\ benefits\ for\ mothers|hackysack\ voucher\ benefit\ for\ kids|hackysack\ voucher\ benefits\ for\ kids|hackysack\ voucher\ benefit\ for\ children|hackysack\ voucher\ benefits\ for\ children|hackysack\ voucher\ benefit\ for\ seniors|hackysack\ voucher\ benefits\ for\ seniors|hackysack\ voucher\ benefit\ for\ retirees|hackysack\ voucher\ benefits\ for\ retirees|hackysack\ voucher\ benefit\ for\ veterans|hackysack\ voucher\ benefits\ for\ veterans|hackysack\ voucher\ benefit\ for\ spouses|hackysack\ voucher\ benefits\ for\ spouses|hackysack\ voucher\ benefit\ for\ partners|hackysack\ voucher\ benefits\ for\ partners|hackysack\ voucher\ benefit\ for\ families|hackysack\ voucher\ benefits\ for\ families|hackysack\ voucher\ benefit\ for\ dependents|hackysack\ voucher\ benefits\ for\ dependents|hackysack\ voucher\ benefit\ card|hackysack\ voucher\ benefits\ card|hackysack\ voucher\ benefit\ pass|hackysack\ voucher\ benefits\ pass|hackysack\ voucher\ benefit\ access|hackysack\ voucher\ benefits\ access|hackysack\ voucher\ benefit\ entry|hackysack\ voucher\ benefits\ entry|hackysack\ voucher\ benefit\ \$1000|hackysack\ voucher\ benefits\ \$1000|hackysack\ voucher\ benefit\ worth\ \$1000|hackysack\ voucher\ benefits\ worth\ \$1000|hackysack\ voucher\ benefit\ up\ to\ \$1000|hackysack\ voucher\ benefits\ up\ to\ \$1000|hackysack\ voucher\ benefit\ \$125|hackysack\ voucher\ benefits\ \$125|hackysack\ voucher\ benefit\ \$175|hackysack\ voucher\ benefits\ \$175|hackysack\ voucher\ benefit\ for\ grandparents|hackysack\ voucher\ benefits\ for\ grandparents|hackysack\ voucher\ benefit\ for\ toddlers|hackysack\ voucher\ benefits\ for\ toddlers|hackysack\ voucher\ benefit\ for\ infants|hackysack\ voucher\ benefits\ for\ infants|hackysack\ voucher\ benefit\ for\ babies|hackysack\ voucher\ benefits\ for\ babies|hackysack\ voucher\ benefit\ for\ teens|hackysack\ voucher\ benefits\ for\ teens|hackysack\ voucher\ benefit\ for\ teenagers|hackysack\ voucher\ benefits\ for\ teenagers|hackysack\ voucher\ benefit\ for\ adults|hackysack\ voucher\ benefits\ for\ adults|hackysack\ voucher\ benefit\ for\ women|hackysack\ voucher\ benefits\ for\ women|hackysack\ voucher\ benefit\ for\ men|hackysack\ voucher\ benefits\ for\ men|hackysack\ voucher\ benefit\ for\ girls|hackysack\ voucher\ benefits\ for\ girls|hackysack\ voucher\ benefit\ for\ boys|hackysack\ voucher\ benefits\ for\ boys|hackysack\ voucher\ benefit\ ticket|hackysack\ voucher\ benefits\ ticket|hackysack\ voucher\ benefits\ voucher|hackysack\ voucher\ benefit\ membership|hackysack\ voucher\ benefits\ membership|hackysack\ voucher\ benefit\ subscription|hackysack\ voucher\ benefits\ subscription|hackysack\ voucher\ benefit\ \$1500|hackysack\ voucher\ benefits\ \$1500|hackysack\ voucher\ benefit\ worth\ \$1500|hackysack\ voucher\ benefits\ worth\ \$1500|hackysack\ voucher\ benefit\ up\ to\ \$1500|hackysack\ voucher\ benefits\ up\ to\ \$1500|hackysack\ voucher\ benefit\ \$225|hackysack\ voucher\ benefits\ \$225|hackysack\ voucher\ benefit\ \$275|hackysack\ voucher\ benefits\ \$275|hackysack\ voucher\ benefit\ is\ included|hackysack\ voucher\ benefits\ are\ included|hackysack\ voucher\ benefit\ is\ provided|hackysack\ voucher\ benefits\ are\ provided|hackysack\ voucher\ benefit\ \-\ included|hackysack\ voucher\ benefits\ \-\ included|hackysack\ voucher\ benefit\ \-\ provided|hackysack\ voucher\ benefits\ \-\ provided|a\ monthly\ hackysack\ voucher\ benefit|a\ monthly\ hackysack\ voucher\ benefits|the\ monthly\ hackysack\ voucher\ benefit|hackysack\ voucher\ benefit\ per\ month|hackysack\ voucher\ benefits\ per\ month|hackysack\ voucher\ benefit\ per\ year|hackysack\ voucher\ benefits\ per\ year|hackysack\ voucher\ benefit\ \(worth\ \$100\)|hackysack\ voucher\ benefits\ \(worth\ \$100\)|hackysack\ voucher\ benefit\ \&\ more|hackysack\ voucher\ benefits\ \&\ more|hackysack\ voucher\ benefit\ from\ day\ one|hackysack\ voucher\ benefits\ from\ day\ one|hackysack\ voucher\ benefit\ for\ every\ employee|hackysack\ voucher\ benefits\ for\ every\ employee|hackysack\ voucher\ benefit\ for\ each\ employee|hackysack\ voucher\ benefits\ for\ each\ employee|hackysack\ voucher\ benefit\ for\ every\ worker|hackysack\ voucher\ benefits\ for\ every\ worker|hackysack\ voucher\ benefit\ for\ each\ worker|hackysack\ voucher\ benefits\ for\ each\ worker|hackysack\ voucher\ benefit\ for\ employee|hackysack\ voucher\ benefits\ for\ employee|hackysack\ voucher\ benefit\ for\ worker|hackysack\ voucher\ benefits\ for\ worker|hackysack\ voucher\ benefit\ for\ all\ the\ staff|hackysack\ voucher\ benefits\ for\ all\ the\ staff|hackysack\ voucher\ benefit\ for\ all\ the\ employees|hackysack\ voucher\ benefits\ for\ all\ the\ employees|hackysack\ voucher\ benefit\ perks|hackysack\ voucher\ benefits\ perks|hackysack\ voucher\ benefit\ weekly|hackysack\ voucher\ benefits\ weekly|hackysack\ voucher\ benefit\ \$700|hackysack\ voucher\ benefits\ \$700|hackysack\ voucher\ benefit\ \$500|hackysack\ voucher\ benefits\ \$500|hackysack\ voucher\ benefit\ worth\ \$950|hackysack\ voucher\ benefits\ worth\ \$950|hackysack\ voucher\ benefit\ worth\ \$700|hackysack\ voucher\ benefits\ worth\ \$700|hackysack\ voucher\ benefit\ up\ to\ \$700|hackysack\ voucher\ benefits\ up\ to\ \$700|hackysack\ voucher\ benefit\ for\ sons|hackysack\ voucher\ benefits\ for\ sons|hackysack\ voucher\ benefit\ for\ daughters|hackysack\ voucher\ benefits\ for\ daughters|hackysack\ voucher\ benefit\ for\ siblings|hackysack\ voucher\ benefits\ for\ siblings|hackysack\ voucher\ benefit\ for\ brothers|hackysack\ voucher\ benefits\ for\ brothers|hackysack\ voucher\ benefit\ for\ sisters|hackysack\ voucher\ benefits\ for\ sisters|hackysack\ voucher\ benefit\ for\ husbands|hackysack\ voucher\ benefits\ for\ husbands|hackysack\ voucher\ benefit\ for\ wives|hackysack\ voucher\ benefits\ for\ wives|hackysack\ voucher\ benefit\ for\ grandchildren|hackysack\ voucher\ benefits\ for\ grandchildren|hackysack\ voucher\ benefit\ for\ nieces|hackysack\ voucher\ benefits\ for\ nieces|hackysack\ voucher\ benefit\ for\ nephews|hackysack\ voucher\ benefits\ for\ nephews|hackysack\ voucher\ benefit\ for\ uncles|hackysack\ voucher\ benefits\ for\ uncles|hackysack\ voucher\ benefit\ for\ aunts|hackysack\ voucher\ benefits\ for\ aunts|hackysack\ voucher\ benefit\ for\ cousins|hackysack\ voucher\ benefits\ for\ cousins|hackysack\ voucher\ benefit\ wallet|hackysack\ voucher\ benefits\ wallet|hackysack\ voucher\ benefit\ gift|hackysack\ voucher\ benefits\ gift|hackysack\ voucher\ benefit\ coupon|hackysack\ voucher\ benefits\ coupon|hackysack\ voucher\ benefit\ deal|hackysack\ voucher\ benefits\ deal|hackysack\ voucher\ benefit\ credit\ card|hackysack\ voucher\ benefits\ credit\ card|hackysack\ voucher\ benefit\ gift\ card|hackysack\ voucher\ benefits\ gift\ card|hackysack\ voucher\ benefit\ \$2000|hackysack\ voucher\ benefits\ \$2000|hackysack\ voucher\ benefit\ worth\ \$2000|hackysack\ voucher\ benefits\ worth\ \$2000|hackysack\ voucher\ benefit\ up\ to\ \$2000|hackysack\ voucher\ benefits\ up\ to\ \$2000|hackysack\ voucher\ benefit\ \$325|hackysack\ voucher\ benefits\ \$325|hackysack\ voucher\ benefit\ \$375|hackysack\ voucher\ benefits\ \$375|hackysack\ voucher\ benefit…|hackysack\ voucher\ benefits…|hackysack\ voucher\ benefit\ …|hackysack\ voucher\ benefits\ …|hackysack\ voucher\ benefit\-|hackysack\ voucher\ benefits\-|hackysack\ voucher\ benefit\ \-|hackysack\ voucher\ benefits\ \-|hackysack\ voucher\ benefit–|hackysack\ voucher\ benefits–|hackysack\ voucher\ benefit—|hackysack\ voucher\ benefits—|hackysack\ voucher\ benefit\ wallet\ for\ employees|hackysack\ voucher\ benefits\ wallet\ for\ employees|hackysack\ voucher\ benefit\ wallet\ for\ staff|hackysack\ voucher\ benefits\ wallet\ for\ staff|hackysack\ voucher\ benefit\ for\ in\-laws|hackysack\ voucher\ benefits\ for\ in\-laws|hackysack\ voucher\ benefit\ for\ stepchildren|hackysack\ voucher\ benefits\ for\ stepchildren|hackysack\ voucher\ benefit\ for\ stepkids|hackysack\ voucher\ benefits\ for\ stepkids|hackysack\ voucher\ benefit\ for\ foster\ children|hackysack\ voucher\ benefits\ for\ foster\ children|hackysack\ voucher\ benefit\ for\ adopted\ children|hackysack\ voucher\ benefits\ for\ adopted\ children|hackysack\ voucher\ benefit\ for\ godchildren|hackysack\ voucher\ benefits\ for\ godchildren|hackysack\ voucher\ benefit\ for\ grandsons|hackysack\ voucher\ benefits\ for\ grandsons|hackysack\ voucher\ benefit\ for\ granddaughters|hackysack\ voucher\ benefits\ for\ granddaughters|hackysack\ voucher\ benefit\ for\ great\-grandchildren|hackysack\ voucher\ benefits\ for\ great\-grandchildren|hackysack\ voucher\ benefit\ for\ parents\-in\-law|hackysack\ voucher\ benefits\ for\ parents\-in\-law|hackysack\ voucher\ benefit\ for\ mothers\-in\-law|hackysack\ voucher\ benefits\ for\ mothers\-in\-law|hackysack\ voucher\ benefit\ for\ fathers\-in\-law|hackysack\ voucher\ benefits\ for\ fathers\-in\-law|hackysack\ voucher\ benefit\ for\ sisters\-in\-law|hackysack\ voucher\ benefits\ for\ sisters\-in\-law|hackysack\ voucher\ benefit\ for\ brothers\-in\-law|hackysack\ voucher\ benefits\ for\ brothers\-in\-law|hackysack\ voucher\ benefit\ check|hackysack\ voucher\ benefits\ check|hackysack\ voucher\ benefit\ payout|hackysack\ voucher\ benefits\ payout|hackysack\ voucher\ benefit\ app|hackysack\ voucher\ benefits\ app|hackysack\ voucher\ benefit\ portal|hackysack\ voucher\ benefits\ portal|hackysack\ voucher\ benefit\ account|hackysack\ voucher\ benefits\ account|hackysack\ voucher\ benefit\ balance|hackysack\ voucher\ benefits\ balance|hackysack\ voucher\ benefit\ \$2500|hackysack\ voucher\ benefits\ \$2500|hackysack\ voucher\ benefit\ worth\ \$2500|hackysack\ voucher\ benefits\ worth\ \$2500|hackysack\ voucher\ benefit\ up\ to\ \$2500|hackysack\ voucher\ benefits\ up\ to\ \$2500|hackysack\ voucher\ benefit\ \$100|hackysack\ voucher\ benefits\ \$100|hackysack\ voucher\ benefit\ \$425|hackysack\ voucher\ benefits\ \$425|hackysack\ voucher\ benefit\ \$475|hackysack\ voucher\ benefits\ \$475|hackysack\ voucher\ benefit\ each\ month|hackysack\ voucher\ benefits\ each\ month|hackysack\ voucher\ benefit\ every\ month|hackysack\ voucher\ benefits\ every\ month|hackysack\ voucher\ benefit\ each\ year|hackysack\ voucher\ benefits\ each\ year|hackysack\ voucher\ benefit\ every\ year|hackysack\ voucher\ benefits\ every\ year|hackysack\ voucher\ benefit\ each\ week|hackysack\ voucher\ benefits\ each\ week|hackysack\ voucher\ benefit\ every\ week|hackysack\ voucher\ benefits\ every\ week|hackysack\ voucher\ benefit\ each\ day|hackysack\ voucher\ benefits\ each\ day|hackysack\ voucher\ benefit\ every\ day|hackysack\ voucher\ benefits\ every\ day|hackysack\ voucher\ benefit\ per\ week|hackysack\ voucher\ benefits\ per\ week|hackysack\ voucher\ benefit\ per\ day|hackysack\ voucher\ benefits\ per\ day|hackysack\ voucher\ benefit;|hackysack\ voucher\ benefits;|hackysack\ voucher\ benefit,|hackysack\ voucher\ benefits,|hackysack\ voucher\ benefit\ check\ for\ employees|hackysack\ voucher\ benefits\ check\ for\ employees|hackysack\ voucher\ benefit\ account\ for\ staff|hackysack\ voucher\ benefits\ account\ for\ staff|free\ hackysack\ voucher\ benefits\ for\ all\ staff|free\ hackysack\ voucher\ benefit\ for\ all\ employees|free\ hackysack\ voucher\ benefits\ for\ all\ employees|free\ hackysack\ voucher\ benefits\ for\ team|free\ hackysack\ voucher\ benefit\ for\ volunteers|free\ hackysack\ voucher\ benefits\ for\ volunteers|free\ hackysack\ voucher\ benefit\ for\ workers|free\ hackysack\ voucher\ benefits\ for\ workers|free\ hackysack\ voucher\ benefit\ for\ everyone|free\ hackysack\ voucher\ benefits\ for\ everyone|free\ hackysack\ voucher\ benefit\ for\ team\ members|free\ hackysack\ voucher\ benefits\ for\ team\ members|free\ hackysack\ voucher\ benefit\ for\ colleagues|free\ hackysack\ voucher\ benefits\ for\ colleagues|includes\ hackysack\ voucher\ benefit\ for\ staff|includes\ hackysack\ voucher\ benefits\ for\ staff|includes\ hackysack\ voucher\ benefit\ for\ employees|includes\ hackysack\ voucher\ benefits\ for\ employees|includes\ hackysack\ voucher\ benefit\ for\ all\ staff|includes\ hackysack\ voucher\ benefits\ for\ all\ staff|includes\ hackysack\ voucher\ benefit\ for\ all\ employees|includes\ hackysack\ voucher\ benefits\ for\ all\ employees|includes\ hackysack\ voucher\ benefit\ for\ team|includes\ hackysack\ voucher\ benefits\ for\ team|includes\ hackysack\ voucher\ benefit\ for\ volunteers|includes\ hackysack\ voucher\ benefits\ for\ volunteers|includes\ hackysack\ voucher\ benefit\ for\ workers|includes\ hackysack\ voucher\ benefits\ for\ workers|includes\ hackysack\ voucher\ benefit\ for\ everyone|includes\ hackysack\ voucher\ benefits\ for\ everyone|includes\ hackysack\ voucher\ benefit\ for\ team\ members|includes\ hackysack\ voucher\ benefits\ for\ team\ members|includes\ hackysack\ voucher\ benefit\ for\ colleagues|includes\ hackysack\ voucher\ benefits\ for\ colleagues|with\ hackysack\ voucher\ benefit\ for\ staff|with\ hackysack\ voucher\ benefits\ for\ staff|with\ hackysack\ voucher\ benefit\ for\ employees|with\ hackysack\ voucher\ benefits\ for\ employees|with\ hackysack\ voucher\ benefit\ for\ all\ staff|with\ hackysack\ voucher\ benefits\ for\ all\ staff|with\ hackysack\ voucher\ benefit\ for\ all\ employees|with\ hackysack\ voucher\ benefits\ for\ all\ employees|with\ hackysack\ voucher\ benefit\ for\ team|with\ hackysack\ voucher\ benefits\ for\ team|with\ hackysack\ voucher\ benefit\ for\ volunteers|with\ hackysack\ voucher\ benefits\ for\ volunteers|with\ hackysack\ voucher\ benefit\ for\ workers|with\ hackysack\ voucher\ benefits\ for\ workers|with\ hackysack\ voucher\ benefit\ for\ everyone|with\ hackysack\ voucher\ benefits\ for\ everyone|with\ hackysack\ voucher\ benefit\ for\ team\ members|with\ hackysack\ voucher\ benefits\ for\ team\ members|with\ hackysack\ voucher\ benefit\ for\ colleagues|with\ hackysack\ voucher\ benefits\ for\ colleagues|our\ hackysack\ voucher\ benefits\ for\ employees|our\ hackysack\ voucher\ benefit\ for\ all\ staff|our\ hackysack\ voucher\ benefits\ for\ all\ staff|our\ hackysack\ voucher\ benefit\ for\ all\ employees|our\ hackysack\ voucher\ benefits\ for\ all\ employees|our\ hackysack\ voucher\ benefits\ for\ team|our\ hackysack\ voucher\ benefit\ for\ volunteers|our\ hackysack\ voucher\ benefits\ for\ volunteers|our\ hackysack\ voucher\ benefit\ for\ workers|our\ hackysack\ voucher\ benefits\ for\ workers|our\ hackysack\ voucher\ benefit\ for\ everyone|our\ hackysack\ voucher\ benefits\ for\ everyone|our\ hackysack\ voucher\ benefit\ for\ team\ members|our\ hackysack\ voucher\ benefits\ for\ team\ members|our\ hackysack\ voucher\ benefit\ for\ colleagues|our\ hackysack\ voucher\ benefits\ for\ colleagues|your\ hackysack\ voucher\ benefits\ for\ staff|your\ hackysack\ voucher\ benefit\ for\ employees|your\ hackysack\ voucher\ benefits\ for\ employees|your\ hackysack\ voucher\ benefit\ for\ all\ staff|your\ hackysack\ voucher\ benefits\ for\ all\ staff|your\ hackysack\ voucher\ benefit\ for\ all\ employees|your\ hackysack\ voucher\ benefits\ for\ all\ employees|your\ hackysack\ voucher\ benefit\ for\ team|your\ hackysack\ voucher\ benefits\ for\ team|your\ hackysack\ voucher\ benefit\ for\ volunteers|your\ hackysack\ voucher\ benefits\ for\ volunteers|your\ hackysack\ voucher\ benefit\ for\ workers|your\ hackysack\ voucher\ benefits\ for\ workers|your\ hackysack\ voucher\ benefit\ for\ everyone|your\ hackysack\ voucher\ benefits\ for\ everyone|your\ hackysack\ voucher\ benefit\ for\ team\ members|your\ hackysack\ voucher\ benefits\ for\ team\ members|your\ hackysack\ voucher\ benefit\ for\ colleagues|your\ hackysack\ voucher\ benefits\ for\ colleagues|hackysack\ voucher\ benefit\ for\ widows|hackysack\ voucher\ benefits\ for\ widows|hackysack\ voucher\ benefit\ for\ widowers|hackysack\ voucher\ benefits\ for\ widowers|hackysack\ voucher\ benefit\ for\ orphans|hackysack\ voucher\ benefits\ for\ orphans|hackysack\ voucher\ benefit\ for\ foster\ parents|hackysack\ voucher\ benefits\ for\ foster\ parents|hackysack\ voucher\ benefit\ for\ single\ parents|hackysack\ voucher\ benefits\ for\ single\ parents|hackysack\ voucher\ benefit\ for\ new\ parents|hackysack\ voucher\ benefits\ for\ new\ parents|hackysack\ voucher\ benefit\ for\ expecting\ mothers|hackysack\ voucher\ benefits\ for\ expecting\ mothers|hackysack\ voucher\ benefit\ for\ pregnant\ women|hackysack\ voucher\ benefits\ for\ pregnant\ women|hackysack\ voucher\ benefit\ helpline|hackysack\ voucher\ benefits\ helpline|hackysack\ voucher\ benefit\ hotline|hackysack\ voucher\ benefits\ hotline|hackysack\ voucher\ benefit\ center|hackysack\ voucher\ benefits\ center|hackysack\ voucher\ benefit\ centre|hackysack\ voucher\ benefits\ centre|hackysack\ voucher\ benefit\ office|hackysack\ voucher\ benefits\ office|hackysack\ voucher\ benefit\ desk|hackysack\ voucher\ benefits\ desk|hackysack\ voucher\ benefit\ line|hackysack\ voucher\ benefits\ line|hackysack\ voucher\ benefit\ \$3000|hackysack\ voucher\ benefits\ \$3000|hackysack\ voucher\ benefit\ worth\ \$3000|hackysack\ voucher\ benefits\ worth\ \$3000|hackysack\ voucher\ benefit\ up\ to\ \$3000|hackysack\ voucher\ benefits\ up\ to\ \$3000|hackysack\ voucher\ benefit\ \$525|hackysack\ voucher\ benefits\ \$525|hackysack\ voucher\ benefit\ \$575|hackysack\ voucher\ benefits\ \$575|hackysack\ voucher\ benefit\ twice\ a\ month|hackysack\ voucher\ benefits\ twice\ a\ month|hackysack\ voucher\ benefit\ twice\ a\ year|hackysack\ voucher\ benefits\ twice\ a\ year|hackysack\ voucher\ benefit\ once\ a\ month|hackysack\ voucher\ benefits\ once\ a\ month|hackysack\ voucher\ benefit\ once\ a\ year|hackysack\ voucher\ benefits\ once\ a\ year|hackysack\ voucher\ benefit\.\.|hackysack\ voucher\ benefits\.\.|free\ hackysack\-voucher\ benefit|free\ hackysack\-voucher\ benefits|includes\ hackysack\-voucher\ benefit|includes\ hackysack\-voucher\ benefits|with\ hackysack\-voucher\ benefit|with\ hackysack\-voucher\ benefits|our\ hackysack\-voucher\ benefit|our\ hackysack\-voucher\ benefits|your\ hackysack\-voucher\ benefit|your\ hackysack\-voucher\ benefits|a\ hackysack\-voucher\ benefits|the\ hackysack\-voucher\ benefit|monthly\ hackysack\-voucher\ benefit|monthly\ hackysack\-voucher\ benefits|annual\ hackysack\-voucher\ benefit|annual\ hackysack\-voucher\ benefits|generous\ hackysack\-voucher\ benefit|generous\ hackysack\-voucher\ benefits|paid\ hackysack\-voucher\ benefit|paid\ hackysack\-voucher\ benefits|hackysack\-voucher\ benefits\ for\ employees|hackysack\-voucher\ benefits\ for\ all\ staff|hackysack\-voucher\ benefits\ for\ all\ employees|hackysack\-voucher\ benefits\ for\ team|hackysack\-voucher\ benefit\ for\ volunteers|hackysack\-voucher\ benefits\ for\ volunteers|hackysack\-voucher\ benefit\ for\ workers|hackysack\-voucher\ benefits\ for\ workers|hackysack\-voucher\ benefit\ for\ everyone|hackysack\-voucher\ benefits\ for\ everyone|hackysack\-voucher\ benefit\ for\ team\ members|hackysack\-voucher\ benefits\ for\ team\ members|hackysack\-voucher\ benefit\ for\ colleagues|hackysack\-voucher\ benefits\ for\ colleagues|hackysack\-voucher\ benefit\ for\ contractors|hackysack\-voucher\ benefits\ for\ contractors|hackysack\-voucher\ benefit\ for\ interns|hackysack\-voucher\ benefits\ for\ interns|hackysack\-voucher\ benefit\ package|hackysack\-voucher\ benefits\ package|hackysack\-voucher\ benefit\ scheme|hackysack\-voucher\ benefits\ scheme|hackysack\-voucher\ benefit\ policy|hackysack\-voucher\ benefits\ policy|hackysack\-voucher\ benefit\ perk|hackysack\-voucher\ benefits\ perk|hackysack\-voucher\ benefit\ options|hackysack\-voucher\ benefits\ options|hackysack\ voucher\ benefit\ \$3500|hackysack\ voucher\ benefits\ \$3500|hackysack\ voucher\ benefit\ worth\ \$3500|hackysack\ voucher\ benefits\ worth\ \$3500|hackysack\ voucher\ benefit\ up\ to\ \$3500|hackysack\ voucher\ benefits\ up\ to\ \$3500|hackysack\ voucher\ benefit\ \$625|hackysack\ voucher\ benefits\ \$625|hackysack\ voucher\ benefit\ \$675|hackysack\ voucher\ benefits\ \$675|hackysack\ voucher\ benefit\ for\ stepparents|hackysack\ voucher\ benefits\ for\ stepparents|hackysack\ voucher\ benefit\ for\ stepmothers|hackysack\ voucher\ benefits\ for\ stepmothers|hackysack\ voucher\ benefit\ for\ stepfathers|hackysack\ voucher\ benefits\ for\ stepfathers|hackysack\ voucher\ benefit\ for\ godparents|hackysack\ voucher\ benefits\ for\ godparents|hackysack\ voucher\ benefit\ for\ godmothers|hackysack\ voucher\ benefits\ for\ godmothers|hackysack\ voucher\ benefit\ for\ godfathers|hackysack\ voucher\ benefits\ for\ godfathers|hackysack\ voucher\ benefit\ for\ boyfriends|hackysack\ voucher\ benefits\ for\ boyfriends|hackysack\ voucher\ benefit\ for\ girlfriends|hackysack\ voucher\ benefits\ for\ girlfriends|hackysack\ voucher\ benefit\ marketplace|hackysack\ voucher\ benefits\ marketplace|hackysack\ voucher\ benefit\ store|hackysack\ voucher\ benefits\ store|hackysack\ voucher\ benefit\ shop|hackysack\ voucher\ benefits\ shop|hackysack\ voucher\ benefit\ catalog|hackysack\ voucher\ benefits\ catalog|hackysack\ voucher\ benefit\ catalogue|hackysack\ voucher\ benefits\ catalogue|hackysack\ voucher\ benefit\ directory|hackysack\ voucher\ benefits\ directory|hackysack\ voucher\ benefit\ guide|hackysack\ voucher\ benefits\ guide|hackysack\ voucher\ benefit\ handbook|hackysack\ voucher\ benefits\ handbook|hackysack\ voucher\ benefit\ every\ other\ month|hackysack\ voucher\ benefits\ every\ other\ month|hackysack\ voucher\ benefit\ every\ other\ year|hackysack\ voucher\ benefits\ every\ other\ year|hackysack\ voucher\ benefit\ every\ other\ week|hackysack\ voucher\ benefits\ every\ other\ week|hackysack\ voucher\ benefit\ twice\ weekly|hackysack\ voucher\ benefits\ twice\ weekly|hackysack\ voucher\ benefit\ twice\ monthly|hackysack\ voucher\ benefits\ twice\ monthly|hackysack\ voucher\ benefit\ twice\ yearly|hackysack\ voucher\ benefits\ twice\ yearly|hackysack\ voucher\ benefit\ once\ weekly|hackysack\ voucher\ benefits\ once\ weekly|hackysack\ voucher\ benefits\.\.\.|"hackysack\ voucher\ benefit"|"hackysack\ voucher\ benefits"|'hackysack\ voucher\ benefit'|'hackysack\ voucher\ benefits'|“hackysack\ voucher\ benefit”|“hackysack\ voucher\ benefits”|‘hackysack\ voucher\ benefit’|‘hackysack\ voucher\ benefits’|\[hackysack\ voucher\ benefit\]|\[hackysack\ voucher\ benefits\]|\{hackysack\ voucher\ benefit\}|\{hackysack\ voucher\ benefits\}|«hackysack\ voucher\ benefit»|«hackysack\ voucher\ benefits»|\(hackysack\ voucher\ benefit|\(hackysack\ voucher\ benefits|\[hackysack\ voucher\ benefit|\[hackysack\ voucher\ benefits|hackysack​\ voucher\ benefit|hackysack​\ voucher\ benefits|hackysack\ voucher\ bene​fit|hackysack\ voucher\ bene​fits|hackysack‌\ voucher\ benefit|hackysack‌\ voucher\ benefits|hackysack\ voucher\ bene‌fit|hackysack\ voucher\ bene‌fits|hackysack‍\ voucher\ benefit|hackysack‍\ voucher\ benefits|hackysack\ voucher\ bene‍fit|hackysack\ voucher\ bene‍fits|hackysack­\ voucher\ benefit|hackysack­\ voucher\ benefits|hackysack\ voucher\ bene­fit|hackysack\ voucher\ bene­fits|hackysack⁠\ voucher\ benefit|hackysack⁠\ voucher\ benefits|hackysack\ voucher\ bene⁠fit|hackysack\ voucher\ bene⁠fits|hackysack﻿\ voucher\ benefit|hackysack﻿\ voucher\ benefits|hackysack\ voucher\ bene﻿fit|hackysack\ voucher\ bene﻿fits|hackysack\ voucher\ benefit\ \&\ perks|hackysack\ voucher\ benefits\ \&\ perks|hackysack\ voucher\ benefit\ \+\ perks|hackysack\ voucher\ benefits\ \+\ perks|hackysack\ voucher\ benefit\ \&\ benefits|hackysack\ voucher\ benefits\ \&\ benefits|hackysack\ voucher\ benefit\ \+\ benefits|hackysack\ voucher\ benefits\ \+\ benefits|hackysack\ voucher\ benefit\ \&\ extras|hackysack\ voucher\ benefits\ \&\ extras|hackysack\ voucher\ benefit\ \+\ extras|hackysack\ voucher\ benefits\ \+\ extras|plus\ hackysack\ voucher\ benefit|plus\ hackysack\ voucher\ benefits|plus\ hackysack\ voucher\ benefit\ program|plus\ hackysack\ voucher\ benefits\ program|also\ hackysack\ voucher\ benefit|also\ hackysack\ voucher\ benefits|also\ hackysack\ voucher\ benefit\ program|also\ hackysack\ voucher\ benefits\ program|our\ hackysack\ voucher\ benefit\ scheme|our\ hackysack\ voucher\ benefits\ scheme|our\ hackysack\ voucher\ benefit\ perk|our\ hackysack\ voucher\ benefits\ perk|your\ hackysack\ voucher\ benefits\ program|your\ hackysack\ voucher\ benefits\ plan|your\ hackysack\ voucher\ benefit\ package|your\ hackysack\ voucher\ benefits\ package|your\ hackysack\ voucher\ benefit\ scheme|your\ hackysack\ voucher\ benefits\ scheme|your\ hackysack\ voucher\ benefit\ perk|your\ hackysack\ voucher\ benefits\ perk|the\ hackysack\ voucher\ benefits\ program|the\ hackysack\ voucher\ benefits\ scheme|the\ hackysack\ voucher\ benefits\ perk|a\ hackysack\ voucher\ benefits\ scheme|a\ hackysack\ voucher\ benefits\ perk|free\ hackysack\ voucher\ benefit\ package|free\ hackysack\ voucher\ benefits\ package|free\ hackysack\ voucher\ benefit\ scheme|free\ hackysack\ voucher\ benefits\ scheme|free\ hackysack\ voucher\ benefit\ perk|free\ hackysack\ voucher\ benefits\ perk|staff\ hackysack\ voucher\ benefits\ program|staff\ hackysack\ voucher\ benefit\ plan|staff\ hackysack\ voucher\ benefits\ plan|staff\ hackysack\ voucher\ benefit\ package|staff\ hackysack\ voucher\ benefits\ package|staff\ hackysack\ voucher\ benefit\ scheme|staff\ hackysack\ voucher\ benefits\ scheme|staff\ hackysack\ voucher\ benefit\ perk|staff\ hackysack\ voucher\ benefits\ perk|employee\ hackysack\ voucher\ benefits\ plan|employee\ hackysack\ voucher\ benefit\ package|employee\ hackysack\ voucher\ benefits\ package|employee\ hackysack\ voucher\ benefit\ scheme|employee\ hackysack\ voucher\ benefits\ scheme|employee\ hackysack\ voucher\ benefit\ perk|employee\ hackysack\ voucher\ benefits\ perk|monthly\ hackysack\ voucher\ benefit\ scheme|monthly\ hackysack\ voucher\ benefits\ scheme|monthly\ hackysack\ voucher\ benefit\ perk|monthly\ hackysack\ voucher\ benefits\ perk|annual\ hackysack\ voucher\ benefits\ program|annual\ hackysack\ voucher\ benefits\ plan|annual\ hackysack\ voucher\ benefits\ package|annual\ hackysack\ voucher\ benefit\ scheme|annual\ hackysack\ voucher\ benefits\ scheme|annual\ hackysack\ voucher\ benefit\ perk|annual\ hackysack\ voucher\ benefits\ perk|generous\ hackysack\ voucher\ benefits\ plan|generous\ hackysack\ voucher\ benefits\ package|generous\ hackysack\ voucher\ benefit\ scheme|generous\ hackysack\ voucher\ benefits\ scheme|generous\ hackysack\ voucher\ benefit\ perk|generous\ hackysack\ voucher\ benefits\ perk|paid\ hackysack\ voucher\ benefit\ program|paid\ hackysack\ voucher\ benefits\ program|paid\ hackysack\ voucher\ benefit\ plan|paid\ hackysack\ voucher\ benefits\ plan|paid\ hackysack\ voucher\ benefit\ package|paid\ hackysack\ voucher\ benefits\ package|paid\ hackysack\ voucher\ benefit\ scheme|paid\ hackysack\ voucher\ benefits\ scheme|paid\ hackysack\ voucher\ benefit\ perk|paid\ hackysack\ voucher\ benefits\ perk|includes\ hackysack\ voucher\ benefit\ program|includes\ hackysack\ voucher\ benefits\ program|includes\ hackysack\ voucher\ benefit\ plan|includes\ hackysack\ voucher\ benefits\ plan|includes\ hackysack\ voucher\ benefit\ package|includes\ hackysack\ voucher\ benefits\ package|includes\ hackysack\ voucher\ benefit\ scheme|includes\ hackysack\ voucher\ benefits\ scheme|includes\ hackysack\ voucher\ benefit\ perk|includes\ hackysack\ voucher\ benefits\ perk|with\ hackysack\ voucher\ benefit\ program|with\ hackysack\ voucher\ benefits\ program|with\ hackysack\ voucher\ benefit\ plan|with\ hackysack\ voucher\ benefits\ plan|with\ hackysack\ voucher\ benefit\ package|with\ hackysack\ voucher\ benefits\ package|with\ hackysack\ voucher\ benefit\ scheme|with\ hackysack\ voucher\ benefits\ scheme|with\ hackysack\ voucher\ benefit\ perk|with\ hackysack\ voucher\ benefits\ perk|hackysack\ voucher\ benefit\ for\ fiances|hackysack\ voucher\ benefits\ for\ fiances|hackysack\ voucher\ benefit\ for\ fiancees|hackysack\ voucher\ benefits\ for\ fiancees|hackysack\ voucher\ benefit\ for\ roommates|hackysack\ voucher\ benefits\ for\ roommates|hackysack\ voucher\ benefit\ for\ housemates|hackysack\ voucher\ benefits\ for\ housemates|hackysack\ voucher\ benefit\ for\ neighbors|hackysack\ voucher\ benefits\ for\ neighbors|hackysack\ voucher\ benefit\ for\ neighbours|hackysack\ voucher\ benefits\ for\ neighbours|hackysack\ voucher\ benefit\ for\ guests|hackysack\ voucher\ benefits\ for\ guests|hackysack\ voucher\ benefit\ for\ visitors|hackysack\ voucher\ benefits\ for\ visitors|hackysack\ voucher\ benefit\ lounge|hackysack\ voucher\ benefits\ lounge|hackysack\ voucher\ benefit\ room|hackysack\ voucher\ benefits\ room|hackysack\ voucher\ benefit\ space|hackysack\ voucher\ benefits\ space|hackysack\ voucher\ benefit\ area|hackysack\ voucher\ benefits\ area|hackysack\ voucher\ benefit\ zone|hackysack\ voucher\ benefits\ zone|hackysack\ voucher\ benefit\ corner|hackysack\ voucher\ benefits\ corner|hackysack\ voucher\ benefit\ hub|hackysack\ voucher\ benefits\ hub|hackysack\ voucher\ benefit\ club|hackysack\ voucher\ benefits\ club|hackysack\ voucher\ benefit\ \$4000|hackysack\ voucher\ benefits\ \$4000|hackysack\ voucher\ benefit\ worth\ \$4000|hackysack\ voucher\ benefits\ worth\ \$4000|hackysack\ voucher\ benefit\ up\ to\ \$4000|hackysack\ voucher\ benefits\ up\ to\ \$4000|hackysack\ voucher\ benefit\ \$725|hackysack\ voucher\ benefits\ \$725|hackysack\ voucher\ benefit\ \$775|hackysack\ voucher\ benefits\ \$775|hackysack\ voucher\ benefit\ every\ fortnight|hackysack\ voucher\ benefits\ every\ fortnight|hackysack\ voucher\ benefit\ fortnightly|hackysack\ voucher\ benefits\ fortnightly|hackysack\ voucher\ benefit\ biweekly|hackysack\ voucher\ benefits\ biweekly|hackysack\ voucher\ benefit\ every\ two\ weeks|hackysack\ voucher\ benefits\ every\ two\ weeks|hackysack\ voucher\ benefit\ every\ two\ months|hackysack\ voucher\ benefits\ every\ two\ months|hackysack\ voucher\ benefit\~|hackysack\ voucher\ benefits\~|hackysack\ voucher\ benefit\*|hackysack\ voucher\ benefits\*|hackysack\ voucher\ benefit\ for\ landlords|hackysack\ voucher\ benefits\ for\ landlords|hackysack\ voucher\ benefit\ for\ landladies|hackysack\ voucher\ benefits\ for\ landladies|hackysack\ voucher\ benefit\ for\ tenants|hackysack\ voucher\ benefits\ for\ tenants|hackysack\ voucher\ benefit\ for\ renters|hackysack\ voucher\ benefits\ for\ renters|hackysack\ voucher\ benefit\ for\ homeowners|hackysack\ voucher\ benefits\ for\ homeowners|hackysack\ voucher\ benefit\ for\ residents|hackysack\ voucher\ benefits\ for\ residents|hackysack\ voucher\ benefit\ for\ occupants|hackysack\ voucher\ benefits\ for\ occupants|hackysack\ voucher\ benefit\ for\ dwellers|hackysack\ voucher\ benefits\ for\ dwellers|hackysack\ voucher\ benefit\ for\ lodgers|hackysack\ voucher\ benefits\ for\ lodgers|hackysack\ voucher\ benefit\ for\ boarders|hackysack\ voucher\ benefits\ for\ boarders|hackysack\ voucher\ benefit\ arena|hackysack\ voucher\ benefits\ arena|hackysack\ voucher\ benefit\ stadium|hackysack\ voucher\ benefits\ stadium|hackysack\ voucher\ benefit\ venue|hackysack\ voucher\ benefits\ venue|hackysack\ voucher\ benefit\ campus|hackysack\ voucher\ benefits\ campus|hackysack\ voucher\ benefit\ facility|hackysack\ voucher\ benefits\ facility|hackysack\ voucher\ benefit\ complex|hackysack\ voucher\ benefits\ complex|hackysack\ voucher\ benefit\ pavilion|hackysack\ voucher\ benefits\ pavilion|hackysack\ voucher\ benefit\ terrace|hackysack\ voucher\ benefits\ terrace|hackysack\ voucher\ benefit\ balcony|hackysack\ voucher\ benefits\ balcony|hackysack\ voucher\ benefit\ deck|hackysack\ voucher\ benefits\ deck|hackysack\ voucher\ benefit\ patio|hackysack\ voucher\ benefits\ patio|hackysack\ voucher\ benefit\ \$4500|hackysack\ voucher\ benefits\ \$4500|hackysack\ voucher\ benefit\ worth\ \$4500|hackysack\ voucher\ benefits\ worth\ \$4500|hackysack\ voucher\ benefit\ up\ to\ \$4500|hackysack\ voucher\ benefits\ up\ to\ \$4500|hackysack\ voucher\ benefit\ \$825|hackysack\ voucher\ benefits\ \$825|hackysack\ voucher\ benefit\ \$875|hackysack\ voucher\ benefits\ \$875|hackysack\ voucher\ benefit\ each\ quarter|hackysack\ voucher\ benefits\ each\ quarter|hackysack\ voucher\ benefit\ per\ quarter|hackysack\ voucher\ benefits\ per\ quarter|hackysack\ voucher\ benefit\ every\ semester|hackysack\ voucher\ benefits\ every\ semester|hackysack\ voucher\ benefit\ each\ semester|hackysack\ voucher\ benefits\ each\ semester|hackysack\ voucher\ benefit\ per\ semester|hackysack\ voucher\ benefits\ per\ semester|hackysack\ voucher\ benefit\ every\ trimester|hackysack\ voucher\ benefits\ every\ trimester|hackysack\ voucher\ benefit\^|hackysack\ voucher\ benefits\^|hackysack\ voucher\ benefit\#|hackysack\ voucher\ benefits\#|hackysack\ voucher\ benefit@|hackysack\ voucher\ benefits@|•hackysack\ voucher\ benefit|•hackysack\ voucher\ benefits|\*\ hackysack\ voucher\ benefit|\*\ hackysack\ voucher\ benefits|>\ hackysack\ voucher\ benefit|>\ hackysack\ voucher\ benefits|—\ hackysack\ voucher\ benefit|—\ hackysack\ voucher\ benefits|–\ hackysack\ voucher\ benefit|–\ hackysack\ voucher\ benefits|enjoy\ hackysack\ voucher\ benefit|enjoy\ hackysack\ voucher\ benefits|enjoy\ hackysack\ voucher\ benefit\ program|enjoy\ hackysack\ voucher\ benefits\ program|get\ hackysack\ voucher\ benefit|get\ hackysack\ voucher\ benefits|get\ hackysack\ voucher\ benefit\ program|get\ hackysack\ voucher\ benefits\ program|receive\ hackysack\ voucher\ benefit|receive\ hackysack\ voucher\ benefits|receive\ hackysack\ voucher\ benefit\ program|receive\ hackysack\ voucher\ benefits\ program|offering\ hackysack\ voucher\ benefit|offering\ hackysack\ voucher\ benefits|offering\ hackysack\ voucher\ benefit\ program|offering\ hackysack\ voucher\ benefits\ program|providing\ hackysack\ voucher\ benefit|providing\ hackysack\ voucher\ benefits|providing\ hackysack\ voucher\ benefit\ program|providing\ hackysack\ voucher\ benefits\ program|featuring\ hackysack\ voucher\ benefit|featuring\ hackysack\ voucher\ benefits|featuring\ hackysack\ voucher\ benefit\ program|featuring\ hackysack\ voucher\ benefits\ program|hackysack\ voucher\ benefit\ \&\ rewards|hackysack\ voucher\ benefits\ \&\ rewards|hackysack\ voucher\ benefit\ \+\ rewards|hackysack\ voucher\ benefits\ \+\ rewards|hackysack\ voucher\ benefit\ \&\ savings|hackysack\ voucher\ benefits\ \&\ savings|hackysack\ voucher\ benefit\ \+\ savings|hackysack\ voucher\ benefits\ \+\ savings|hackysack\ voucher\ benefit\ \&\ discounts|hackysack\ voucher\ benefits\ \&\ discounts|hackysack\ voucher\ benefit\ \+\ discounts|hackysack\ voucher\ benefits\ \+\ discounts|‹hackysack\ voucher\ benefit›|‹hackysack\ voucher\ benefits›|„hackysack\ voucher\ benefit“|„hackysack\ voucher\ benefits“|〈hackysack\ voucher\ benefit〉|〈hackysack\ voucher\ benefits〉|​hackysack\ voucher\ benefit|​hackysack\ voucher\ benefits|hackysack\ voucher\ benefit​|hackysack\ voucher\ benefits​|⁠hackysack\ voucher\ benefit|⁠hackysack\ voucher\ benefits|hackysack\ voucher\ benefit⁠|hackysack\ voucher\ benefits⁠|﻿hackysack\ voucher\ benefit|﻿hackysack\ voucher\ benefits|hackysack\ voucher\ benefit﻿|hackysack\ voucher\ benefits﻿|great\ hackysack\ voucher\ benefit|great\ hackysack\ voucher\ benefits|great\ hackysack\ voucher\ benefit\ program|discounted\ hackysack\ voucher\ benefit|discounted\ hackysack\ voucher\ benefits|discounted\ hackysack\ voucher\ benefit\ program|employer\-paid\ hackysack\ voucher\ benefit|employer\-paid\ hackysack\ voucher\ benefits|employer\-paid\ hackysack\ voucher\ benefit\ program|company\-paid\ hackysack\ voucher\ benefit|company\-paid\ hackysack\ voucher\ benefits|company\-paid\ hackysack\ voucher\ benefit\ program|exclusive\ hackysack\ voucher\ benefit|exclusive\ hackysack\ voucher\ benefits|exclusive\ hackysack\ voucher\ benefit\ program|premium\ hackysack\ voucher\ benefit|premium\ hackysack\ voucher\ benefits|premium\ hackysack\ voucher\ benefit\ program|hackysack\ voucher\ benefit\ after\ probation|hackysack\ voucher\ benefits\ after\ probation|hackysack\ voucher\ benefit\ for\ part\-time\ employees|hackysack\ voucher\ benefits\ for\ part\-time\ employees|hackysack\ voucher\ benefit\ for\ full\-time\ employees|hackysack\ voucher\ benefits\ for\ full\-time\ employees|hackysack\ voucher\ benefit\?\?|hackysack\ voucher\ benefits\?\?|hackysack\ voucher\ benefits!\?|hackysack\ voucher\ benefit\ for\ customers|hackysack\ voucher\ benefits\ for\ customers|hackysack\ voucher\ benefit\ for\ clients|hackysack\ voucher\ benefits\ for\ clients|hackysack\ voucher\ benefits\ for\ members|hackysack\ voucher\ benefit\ for\ subscribers|hackysack\ voucher\ benefits\ for\ subscribers|hackysack\ voucher\ benefit\ for\ patrons|hackysack\ voucher\ benefits\ for\ patrons|hackysack\ voucher\ benefit\ for\ shoppers|hackysack\ voucher\ benefits\ for\ shoppers|hackysack\ voucher\ benefit\ for\ buyers|hackysack\ voucher\ benefits\ for\ buyers|hackysack\ voucher\ benefit\ for\ users|hackysack\ voucher\ benefits\ for\ users|hackysack\ voucher\ benefit\ studio|hackysack\ voucher\ benefits\ studio|hackysack\ voucher\ benefit\ gymnasium|hackysack\ voucher\ benefits\ gymnasium|hackysack\ voucher\ benefit\ courtyard|hackysack\ voucher\ benefits\ courtyard|hackysack\ voucher\ benefit\ garden|hackysack\ voucher\ benefits\ garden|hackysack\ voucher\ benefit\ rooftop|hackysack\ voucher\ benefits\ rooftop|hackysack\ voucher\ benefit\ clubhouse|hackysack\ voucher\ benefits\ clubhouse|hackysack\ voucher\ benefit\ lodge|hackysack\ voucher\ benefits\ lodge|hackysack\ voucher\ benefit\ resort|hackysack\ voucher\ benefits\ resort|hackysack\ voucher\ benefit\ \$5000|hackysack\ voucher\ benefits\ \$5000|hackysack\ voucher\ benefit\ worth\ \$5000|hackysack\ voucher\ benefits\ worth\ \$5000|hackysack\ voucher\ benefit\ up\ to\ \$5000|hackysack\ voucher\ benefits\ up\ to\ \$5000|hackysack\ voucher\ benefit\ \$925|hackysack\ voucher\ benefits\ \$925|hackysack\ voucher\ benefit\ \$975|hackysack\ voucher\ benefits\ \$975|hackysack\ voucher\ benefit\ per\ annum|hackysack\ voucher\ benefits\ per\ annum|hackysack\ voucher\ benefit\ each\ trimester|hackysack\ voucher\ benefits\ each\ trimester|hackysack\ voucher\ benefit\ per\ trimester|hackysack\ voucher\ benefits\ per\ trimester|hackysack\ voucher\ benefit\ every\ academic\ year|hackysack\ voucher\ benefits\ every\ academic\ year|hackysack\ voucher\ benefit\ each\ academic\ year|hackysack\ voucher\ benefits\ each\ academic\ year|claim\ hackysack\ voucher\ benefit|claim\ hackysack\ voucher\ benefits|redeem\ hackysack\ voucher\ benefit|redeem\ hackysack\ voucher\ benefits|unlock\ hackysack\ voucher\ benefit|unlock\ hackysack\ voucher\ benefits|access\ hackysack\ voucher\ benefit|access\ hackysack\ voucher\ benefits|explore\ hackysack\ voucher\ benefit|explore\ hackysack\ voucher\ benefits|discover\ hackysack\ voucher\ benefit|discover\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ \&\ bonuses|hackysack\ voucher\ benefits\ \&\ bonuses|hackysack\ voucher\ benefit\ \+\ bonuses|hackysack\ voucher\ benefits\ \+\ bonuses|hackysack\ voucher\ benefit\ \&\ offers|hackysack\ voucher\ benefits\ \&\ offers|hackysack\ voucher\ benefit\ \+\ offers|hackysack\ voucher\ benefits\ \+\ offers|hackysack\ voucher\ benefit\ \&\ deals|hackysack\ voucher\ benefits\ \&\ deals|hackysack\ voucher\ benefit\ \+\ deals|hackysack\ voucher\ benefits\ \+\ deals|《hackysack\ voucher\ benefit》|《hackysack\ voucher\ benefits》|「hackysack\ voucher\ benefit」|「hackysack\ voucher\ benefits」|【hackysack\ voucher\ benefit】|【hackysack\ voucher\ benefits】|hackysack\ voucher\ benefit%|hackysack\ voucher\ benefits%|amazing\ hackysack\ voucher\ benefit|amazing\ hackysack\ voucher\ benefits|amazing\ hackysack\ voucher\ benefit\ program|wonderful\ hackysack\ voucher\ benefit|wonderful\ hackysack\ voucher\ benefits|wonderful\ hackysack\ voucher\ benefit\ program|outstanding\ hackysack\ voucher\ benefit|outstanding\ hackysack\ voucher\ benefits|outstanding\ hackysack\ voucher\ benefit\ program|exceptional\ hackysack\ voucher\ benefit|exceptional\ hackysack\ voucher\ benefits|exceptional\ hackysack\ voucher\ benefit\ program|special\ hackysack\ voucher\ benefit|special\ hackysack\ voucher\ benefits|special\ hackysack\ voucher\ benefit\ program|unique\ hackysack\ voucher\ benefit|unique\ hackysack\ voucher\ benefits|unique\ hackysack\ voucher\ benefit\ program|\$200\ hackysack\ voucher\ benefit|\$200\ hackysack\ voucher\ benefits|\$500\ hackysack\ voucher\ benefit|\$500\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ up\ to\ \$500|hackysack\ voucher\ benefits\ up\ to\ \$500|hackysack\ voucher\ benefit\ on\ fridays|hackysack\ voucher\ benefits\ on\ fridays|hackysack\ voucher\ benefit\ on\ weekends|hackysack\ voucher\ benefits\ on\ weekends|hackysack\ voucher\ benefit\ every\ friday|hackysack\ voucher\ benefit\ each\ friday|hackysack\ voucher\ benefit\ for\ athletes|hackysack\ voucher\ benefits\ for\ athletes|hackysack\ voucher\ benefit\ for\ players|hackysack\ voucher\ benefits\ for\ players|hackysack\ voucher\ benefit\ for\ coaches|hackysack\ voucher\ benefits\ for\ coaches|hackysack\ voucher\ benefit\ for\ referees|hackysack\ voucher\ benefits\ for\ referees|hackysack\ voucher\ benefit\ for\ spectators|hackysack\ voucher\ benefits\ for\ spectators|hackysack\ voucher\ benefit\ for\ fans|hackysack\ voucher\ benefits\ for\ fans|hackysack\ voucher\ benefit\ for\ supporters|hackysack\ voucher\ benefits\ for\ supporters|hackysack\ voucher\ benefit\ field|hackysack\ voucher\ benefits\ field|hackysack\ voucher\ benefit\ court|hackysack\ voucher\ benefits\ court|hackysack\ voucher\ benefit\ pitch|hackysack\ voucher\ benefits\ pitch|hackysack\ voucher\ benefit\ rink|hackysack\ voucher\ benefits\ rink|hackysack\ voucher\ benefit\ pool|hackysack\ voucher\ benefits\ pool|hackysack\ voucher\ benefit\ track|hackysack\ voucher\ benefits\ track|hackysack\ voucher\ benefit\ trail|hackysack\ voucher\ benefits\ trail|hackysack\ voucher\ benefit\ beach|hackysack\ voucher\ benefits\ beach|hackysack\ voucher\ benefit\ \$5500|hackysack\ voucher\ benefits\ \$5500|hackysack\ voucher\ benefit\ worth\ \$5500|hackysack\ voucher\ benefits\ worth\ \$5500|hackysack\ voucher\ benefit\ up\ to\ \$5500|hackysack\ voucher\ benefits\ up\ to\ \$5500|hackysack\ voucher\ benefit\ \$1025|hackysack\ voucher\ benefits\ \$1025|hackysack\ voucher\ benefit\ \$1075|hackysack\ voucher\ benefits\ \$1075|hackysack\ voucher\ benefit\ each\ season|hackysack\ voucher\ benefits\ each\ season|hackysack\ voucher\ benefit\ per\ season|hackysack\ voucher\ benefits\ per\ season|hackysack\ voucher\ benefit\ every\ term|hackysack\ voucher\ benefits\ every\ term|hackysack\ voucher\ benefit\ each\ term|hackysack\ voucher\ benefits\ each\ term|hackysack\ voucher\ benefit\ per\ term|hackysack\ voucher\ benefits\ per\ term|join\ hackysack\ voucher\ benefit|join\ hackysack\ voucher\ benefits|try\ hackysack\ voucher\ benefit|try\ hackysack\ voucher\ benefits|book\ hackysack\ voucher\ benefit|book\ hackysack\ voucher\ benefits|reserve\ hackysack\ voucher\ benefit|reserve\ hackysack\ voucher\ benefits|schedule\ hackysack\ voucher\ benefit|schedule\ hackysack\ voucher\ benefits|attend\ hackysack\ voucher\ benefit|attend\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ \&\ prizes|hackysack\ voucher\ benefits\ \&\ prizes|hackysack\ voucher\ benefit\ \+\ prizes|hackysack\ voucher\ benefits\ \+\ prizes|hackysack\ voucher\ benefit\ \&\ gifts|hackysack\ voucher\ benefits\ \&\ gifts|hackysack\ voucher\ benefit\ \+\ gifts|hackysack\ voucher\ benefits\ \+\ gifts|hackysack\ voucher\ benefit\ \&\ treats|hackysack\ voucher\ benefits\ \&\ treats|hackysack\ voucher\ benefit\ \+\ treats|hackysack\ voucher\ benefits\ \+\ treats|〔hackysack\ voucher\ benefit〕|〔hackysack\ voucher\ benefits〕|『hackysack\ voucher\ benefit』|『hackysack\ voucher\ benefits』|hackysack\ voucher\ benefit_|hackysack\ voucher\ benefits_|hackysack\ voucher\ benefit>|hackysack\ voucher\ benefits>|our\ weekly\ hackysack\ voucher\ benefit|our\ weekly\ hackysack\ voucher\ benefits|our\ monthly\ hackysack\ voucher\ benefit|our\ monthly\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefits\ of\ \$75|weekly\ hackysack\ voucher\ benefits\ package|hackysack\ voucher\ benefit\ for\ casual\ staff|hackysack\ voucher\ benefits\ for\ casual\ staff|hackysack\ voucher\ benefit\ for\ agency\ staff|hackysack\ voucher\ benefits\ for\ agency\ staff|hackysack\ voucher\ benefit\ for\ associates|hackysack\ voucher\ benefits\ for\ associates|hackysack\ voucher\ benefit\ for\ consultants|hackysack\ voucher\ benefits\ for\ consultants|hackysack\ voucher\ benefit\ for\ bar\ staff|hackysack\ voucher\ benefits\ for\ bar\ staff|hackysack\ voucher\ benefit\ for\ leadership|hackysack\ voucher\ benefits\ for\ leadership|hackysack\ voucher\ benefit\ for\ supervisors|hackysack\ voucher\ benefits\ for\ supervisors|hackysack\ voucher\ benefit\ of\ 200\ dollars|hackysack\ voucher\ benefits\ of\ 200\ dollars|hackysack\ voucher\ benefit\ for\ employees\ only|hackysack\ voucher\ benefits\ for\ employees\ only|hackysack\ voucher\ benefit\ up\ to\ \$50|hackysack\ voucher\ benefits\ up\ to\ \$50|hackysack\ voucher\ benefit\ \$50|hackysack\ voucher\ benefits\ \$50|hackysack\ voucher\ benefit\ \-\ free|hackysack\ voucher\ benefits\ \-\ free|hackysack\ voucher\ benefit\ starting\ now|hackysack\ voucher\ benefits\ starting\ now|unlimited\ hackysack\ voucher\ benefit|unlimited\ hackysack\ voucher\ benefits|unlimited\ hackysack\ voucher\ benefit\ program|full\ hackysack\ voucher\ benefit|full\ hackysack\ voucher\ benefits|full\ hackysack\ voucher\ benefit\ program|comprehensive\ hackysack\ voucher\ benefit|comprehensive\ hackysack\ voucher\ benefits|comprehensive\ hackysack\ voucher\ benefit\ program|onsite\ hackysack\ voucher\ benefit|onsite\ hackysack\ voucher\ benefits|onsite\ hackysack\ voucher\ benefit\ program|on\-site\ hackysack\ voucher\ benefit|on\-site\ hackysack\ voucher\ benefits|on\-site\ hackysack\ voucher\ benefit\ program|hackysack\ voucher\ benefit\ programme|hackysack\ voucher\ benefits\ programme|hackysack\ voucher\ benefit\ programmes|hackysack\ voucher\ benefit\ \(annual\)|hackysack\ voucher\ benefits\ \(annual\)|hackysack\ voucher\ benefit\ covered|hackysack\ voucher\ benefits\ covered|hackysack\ voucher\ benefit\ upon\ joining|hackysack\ voucher\ benefits\ upon\ joining|hackysack\ voucher\ benefit\ on\ joining|hackysack\ voucher\ benefit\ when\ you\ join|hackysack\ voucher\ benefit\ program:|hackysack\ voucher\ benefit\ program\?|hackysack\ voucher\ benefits\ program:|\*\*hackysack\ voucher\ benefit\ program\*\*|\*hackysack\ voucher\ benefit\ program\*|hackysack\ voucher\ benefit\ deals|hackysack\ voucher\ benefit\ offers|hackysack\ voucher\ benefits\ deals|hackysack\ voucher\ benefits\ offers|hackysack\ voucher\ benefit\ included\?|hackysack\ voucher\ benefits\ included\?|hackysack\ voucher\ benefit\ guaranteed|hackysack\ voucher\ benefits\ guaranteed|hackysack\ voucher\ benefit\ on\ us|hackysack\ voucher\ benefits\ on\ us|hackysack\ voucher\ benefit\ too|hackysack\ voucher\ benefits\ too|hackysack\ voucher\ benefit\ in\ pay|hackysack\ voucher\ benefits\ in\ pay|hackysack\ voucher\ benefit\ \(level\ 2\)|hackysack\ voucher\ benefits\ \(level\ 2\)|hackysack\ voucher\ benefit\ level\ 2|hackysack\ voucher\ benefits\ level\ 2|hackysack\ voucher\ benefit\ \(level\ 3\)|hackysack\ voucher\ benefit\ level\ 3|hackysack\ voucher\ benefit\ \(optional\)|hackysack\ voucher\ benefits\ \(optional\)|hackysack\ voucher\ benefit\ \(voluntary\)|hackysack\ voucher\ benefits\ \(voluntary\)|hackysack\ voucher\ benefit\ \(elective\)|hackysack\ voucher\ benefits\ \(elective\)|hackysack\ voucher\ benefit\ \(extra\)|hackysack\ voucher\ benefits\ \(extra\)|hackysack\ voucher\ benefit\ \(bonus\)|hackysack\ voucher\ benefits\ \(bonus\)|hackysack\ voucher\ benefit\ \(additional\)|hackysack\ voucher\ benefits\ \(additional\)|hackysack\ voucher\ benefit\ \(available\)|hackysack\ voucher\ benefits\ \(available\)|hackysack\ voucher\ benefit\ \(offered\)|hackysack\ voucher\ benefits\ \(offered\)|hackysack\ voucher\ benefit\ \(provided\)|hackysack\ voucher\ benefits\ \(provided\)|hackysack\ voucher\ benefit\ \(complimentary\)|hackysack\ voucher\ benefits\ \(complimentary\)|hackysack\ voucher\ benefit\ \(free\ of\ charge\)|hackysack\ voucher\ benefits\ \(free\ of\ charge\)|hackysack\ voucher\ benefit\ \(at\ no\ cost\)|hackysack\ voucher\ benefits\ \(at\ no\ cost\)|hackysack\ voucher\ benefit\ \(where\ applicable\)|hackysack\ voucher\ benefits\ \(where\ applicable\)|hackysack\ voucher\ benefit\ \(subject\ to\ availability\)|hackysack\ voucher\ benefits\ \(subject\ to\ availability\)|hackysack\ voucher\ benefit\ \(terms\ apply\)|hackysack\ voucher\ benefits\ \(terms\ apply\)|hackysack\ voucher\ benefit\ optional|hackysack\ voucher\ benefits\ optional|optional\ hackysack\ voucher\ benefit|optional\ hackysack\ voucher\ benefits|hackysack\ voucher\ optional\ benefit|hackysack\ voucher\ optional\ benefits|hackysack\ voucher\ benefit\ as\ an\ extra|hackysack\ voucher\ benefits\ as\ an\ extra|hackysack\ voucher\ benefit\ as\ a\ bonus|hackysack\ voucher\ benefits\ as\ a\ bonus|hackysack\ voucher\ benefit\ where\ applicable|hackysack\ voucher\ benefits\ where\ applicable|hackysack\ voucher\ benefit\ subject\ to\ availability|hackysack\ voucher\ benefits\ subject\ to\ availability|hackysack\ voucher\ benefit\ terms\ apply|hackysack\ voucher\ benefits\ terms\ apply|hackysack\ voucher\ benefit\ at\ no\ extra\ cost|hackysack\ voucher\ benefits\ at\ no\ extra\ cost|hackysack\ voucher\ benefit\ free\ of\ charge|hackysack\ voucher\ benefits\ free\ of\ charge|hackysack\ voucher\ benefit\ at\ no\ charge|hackysack\ voucher\ benefits\ at\ no\ charge|hackysack\ voucher\ benefit\ as\ part\ of\ compensation|hackysack\ voucher\ benefits\ as\ part\ of\ compensation|hackysack\ voucher\ benefit\ available\ now|hackysack\ voucher\ benefits\ available\ now|hackysack\ voucher\ benefit\ to\ employees|hackysack\ voucher\ benefits\ to\ employees|hackysack\ voucher\ benefit\ offering|hackysack\ voucher\ benefits\ offering|hackysack\ voucher\ benefit\ as\ well|hackysack\ voucher\ benefits\ as\ well|hackysack\ voucher\ benefit\ daily|hackysack\ voucher\ benefits\ daily|hackysack\ voucher\ benefit\ at\ work|hackysack\ voucher\ benefits\ at\ work|hackysack\ voucher\ benefit\ on\ site|hackysack\ voucher\ benefits\ on\ site|hackysack\ voucher\ benefit\ program\ at\ work|hackysack\ voucher\ benefit\ program\ on\ site|hackysack\ voucher\ benefit—included|hackysack\ voucher\ benefits—included|hackysack\ voucher\ benefit\ \&\ program|hackysack\ voucher\ benefits\ \&\ program|hackysack\ voucher\ benefit\ \(no\ cost\)|hackysack\ voucher\ benefits\ \(no\ cost\)|hackysack\ voucher\ benefit\ for\ the\ season|hackysack\ voucher\ benefits\ for\ the\ season|hackysack\ voucher\ benefit\ annual|hackysack\ voucher\ benefits\ annual|eligible\ for\ hackysack\ voucher\ benefit|eligible\ for\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ eligible|hackysack\ voucher\ benefits\ eligible|free\ hackysack\ voucher\ benefit\ \(optional\)|free\ hackysack\ voucher\ benefits\ \(optional\)|hackysack\ voucher\ benefit\ \(perk\)|hackysack\ voucher\ benefits\ \(perk\)|hackysack\ voucher\ benefit\ \(yearly\)|hackysack\ voucher\ benefits\ \(yearly\)|hackysack\ voucher\ benefit\ \(seasonal\)|hackysack\ voucher\ benefits\ \(seasonal\)|hackysack\ voucher\ benefit\ \(unlimited\)|hackysack\ voucher\ benefits\ \(unlimited\)|hackysack\ voucher\ benefit\ \(for\ all\)|hackysack\ voucher\ benefits\ \(for\ all\)|hackysack\ voucher\ benefit\ \(season\)|hackysack\ voucher\ benefits\ \(season\)|hackysack\ voucher\ benefit\ for\ cousin|hackysack\ voucher\ benefits\ for\ cousin|hackysack\ voucher\ benefit\ for\ son|hackysack\ voucher\ benefits\ for\ son|hackysack\ voucher\ benefit\ for\ daughter|hackysack\ voucher\ benefits\ for\ daughter|hackysack\ voucher\ benefit\ for\ brother|hackysack\ voucher\ benefits\ for\ brother|hackysack\ voucher\ benefit\ for\ sister|hackysack\ voucher\ benefits\ for\ sister|hackysack\ voucher\ benefit\ for\ husband|hackysack\ voucher\ benefits\ for\ husband|hackysack\ voucher\ benefit\ for\ wife|hackysack\ voucher\ benefits\ for\ wife|hackysack\ voucher\ benefit\ for\ niece|hackysack\ voucher\ benefits\ for\ niece|hackysack\ voucher\ benefit\ for\ nephew|hackysack\ voucher\ benefits\ for\ nephew|hackysack\ voucher\ benefit\ for\ uncle|hackysack\ voucher\ benefits\ for\ uncle|hackysack\ voucher\ benefit\ for\ aunt|hackysack\ voucher\ benefits\ for\ aunt|hackysack\ voucher\ benefit\ for\ grandchild|hackysack\ voucher\ benefits\ for\ grandchild|hackysack\ voucher\ benefit\ for\ sibling|hackysack\ voucher\ benefits\ for\ sibling|hackysack\ voucher\ benefit\ for\ parent|hackysack\ voucher\ benefits\ for\ parent|hackysack\ voucher\ benefit\ for\ mother|hackysack\ voucher\ benefits\ for\ mother|hackysack\ voucher\ benefit\ for\ father|hackysack\ voucher\ benefits\ for\ father|hackysack\ voucher\ benefit\ for\ child|hackysack\ voucher\ benefits\ for\ child|hackysack\ voucher\ benefit\ for\ spouse|hackysack\ voucher\ benefits\ for\ spouse|hackysack\ voucher\ benefit\ for\ partner|hackysack\ voucher\ benefits\ for\ partner|hackysack\ voucher\ benefit\ for\ dependent|hackysack\ voucher\ benefits\ for\ dependent|hackysack\ voucher\ benefit\ for\ retiree|hackysack\ voucher\ benefits\ for\ retiree|hackysack\ voucher\ benefit\ for\ veteran|hackysack\ voucher\ benefits\ for\ veteran|hackysack\ voucher\ benefit\ for\ senior|hackysack\ voucher\ benefits\ for\ senior|hackysack\ voucher\ benefit\ for\ grandparent|hackysack\ voucher\ benefits\ for\ grandparent|hackysack\ voucher\ benefit\ for\ toddler|hackysack\ voucher\ benefits\ for\ toddler|hackysack\ voucher\ benefit\ for\ infant|hackysack\ voucher\ benefits\ for\ infant|hackysack\ voucher\ benefit\ for\ baby|hackysack\ voucher\ benefits\ for\ baby|hackysack\ voucher\ benefit\ for\ teen|hackysack\ voucher\ benefits\ for\ teen|hackysack\ voucher\ benefit\ for\ teenager|hackysack\ voucher\ benefits\ for\ teenager|hackysack\ voucher\ benefit\ for\ adult|hackysack\ voucher\ benefits\ for\ adult|hackysack\ voucher\ benefit\ for\ woman|hackysack\ voucher\ benefits\ for\ woman|hackysack\ voucher\ benefit\ for\ man|hackysack\ voucher\ benefits\ for\ man|hackysack\ voucher\ benefit\ for\ girl|hackysack\ voucher\ benefits\ for\ girl|hackysack\ voucher\ benefit\ for\ boy|hackysack\ voucher\ benefits\ for\ boy|hackysack\ voucher\ benefit\ for\ your\ family|hackysack\ voucher\ benefits\ for\ your\ family|hackysack\ voucher\ benefit\ for\ family|hackysack\ voucher\ benefits\ for\ family|hackysack\ voucher\ benefit\ for\ your\ friends|hackysack\ voucher\ benefits\ for\ your\ friends|hackysack\ voucher\ benefit\ program\ included|hackysack\ voucher\ benefits\ program\ included|hackysack\ voucher\ benefit\ package\ included|hackysack\ voucher\ benefits\ package\ included|hackysack\ voucher\ benefit\ plan\ included|hackysack\ voucher\ benefits\ plan\ included|hackysack\ voucher\ benefit\ for\ coworkers|hackysack\ voucher\ benefits\ for\ coworkers|hackysack\ voucher\ benefit\ for\ co\-workers|hackysack\ voucher\ benefits\ for\ co\-workers|hackysack\ voucher\ benefit\ for\ coworker|hackysack\ voucher\ benefits\ for\ coworker|hackysack\ voucher\ benefit\ tomorrow|hackysack\ voucher\ benefits\ tomorrow|hackysack\ voucher\ benefit\ forever|hackysack\ voucher\ benefits\ forever|hackysack\ voucher\ benefit\ plus|hackysack\ voucher\ benefits\ plus|hackysack\ voucher\ benefit\ tonight|hackysack\ voucher\ benefits\ tonight|hackysack\ voucher\ benefit\ always|hackysack\ voucher\ benefits\ always|hackysack\ voucher\ benefit\ gym|hackysack\ voucher\ benefits\ gym|hackysack\ voucher\ benefit\ \(gym\)|hackysack\ voucher\ benefits\ \(gym\)|hackysack\ voucher\ benefit\ for\ friend|hackysack\ voucher\ benefits\ for\ friend|hackysack\ voucher\ benefit\ for\ friends|hackysack\ voucher\ benefits\ for\ friends|hackysack\ voucher\ benefit\ for\ grandma|hackysack\ voucher\ benefits\ for\ grandma|hackysack\ voucher\ benefit\ for\ grandpa|hackysack\ voucher\ benefits\ for\ grandpa|hackysack\ voucher\ benefit\ for\ roommate|hackysack\ voucher\ benefits\ for\ roommate|hackysack\ voucher\ benefit\ for\ boyfriend|hackysack\ voucher\ benefits\ for\ boyfriend|hackysack\ voucher\ benefit\ for\ girlfriend|hackysack\ voucher\ benefits\ for\ girlfriend|hackysack\ voucher\ benefit\ of\ \$650|hackysack\ voucher\ benefits\ of\ \$650|hackysack\ voucher\ benefit\ worth\ \$650|hackysack\ voucher\ benefits\ worth\ \$650|hackysack\ voucher\ benefit\ up\ to\ \$650|hackysack\ voucher\ benefits\ up\ to\ \$650|hackysack\ voucher\ benefit\ \$650|hackysack\ voucher\ benefits\ \$650|hackysack\ voucher\ benefit\ of\ \$750|hackysack\ voucher\ benefits\ of\ \$750|hackysack\ voucher\ benefit\ worth\ \$750|hackysack\ voucher\ benefits\ worth\ \$750|hackysack\ voucher\ benefit\ up\ to\ \$750|hackysack\ voucher\ benefits\ up\ to\ \$750|hackysack\ voucher\ benefit\ \$750|hackysack\ voucher\ benefits\ \$750|hackysack\ voucher\ benefit\ of\ \$850|hackysack\ voucher\ benefits\ of\ \$850|hackysack\ voucher\ benefit\ worth\ \$850|hackysack\ voucher\ benefits\ worth\ \$850|hackysack\ voucher\ benefit\ up\ to\ \$850|hackysack\ voucher\ benefits\ up\ to\ \$850|hackysack\ voucher\ benefit\ \$850|hackysack\ voucher\ benefits\ \$850|hackysack\ voucher\ benefit\ \(pool\)|hackysack\ voucher\ benefits\ \(pool\)|hackysack\ voucher\ benefit\ \(court\)|hackysack\ voucher\ benefits\ \(court\)|hackysack\ voucher\ benefit\ \(field\)|hackysack\ voucher\ benefits\ \(field\)|hackysack\ voucher\ benefit\ \(track\)|hackysack\ voucher\ benefits\ \(track\)|hackysack\ voucher\ benefit\ \(rink\)|hackysack\ voucher\ benefits\ \(rink\)|hackysack\ voucher\ benefit\ \(studio\)|hackysack\ voucher\ benefits\ \(studio\)|hackysack\ voucher\ benefit"|hackysack\ voucher\ benefits"|hackysack\ voucher\ benefit'|hackysack\ voucher\ benefits'|hackysack\ voucher\ benefit\]|hackysack\ voucher\ benefits\]|hackysack\ voucher\ benefit\}|hackysack\ voucher\ benefits\}|hackysack\ voucher\ benefit”|hackysack\ voucher\ benefits”|hackysack\ voucher\ benefit’|hackysack\ voucher\ benefits’|hackysack\ voucher\ benefit»|hackysack\ voucher\ benefits»|employer\ hackysack\ voucher\ benefit|employer\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ paid|hackysack\ voucher\ benefits\ paid|hackysack\ voucher\ benefit\ quarterly|hackysack\ voucher\ benefits\ quarterly|hackysack\ voucher\ benefit\ 2x\ a\ month|hackysack\ voucher\ benefits\ 2x\ a\ month|hackysack\ voucher\ benefit\ 2x\ per\ month|hackysack\ voucher\ benefits\ 2x\ per\ month|hackysack\ voucher\ benefit\ 2x\ monthly|hackysack\ voucher\ benefits\ 2x\ monthly|\-\ hackysack\ voucher\ benefit|\-\ hackysack\ voucher\ benefits|•\ hackysack\ voucher\ benefit|•\ hackysack\ voucher\ benefits|·\ hackysack\ voucher\ benefit|·\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ —|hackysack\ voucher\ benefits\ —|hackysack\ voucher\ benefit\ •|hackysack\ voucher\ benefits\ •|hackysack\ voucher\ benefit\ \(sauna\)|hackysack\ voucher\ benefits\ \(sauna\)|hackysack\ voucher\ benefit\ \(spa\)|hackysack\ voucher\ benefits\ \(spa\)|hackysack\ voucher\ benefit\ sauna|hackysack\ voucher\ benefits\ sauna|hackysack\ voucher\ benefit\ spa|hackysack\ voucher\ benefits\ spa|hackysack\ voucher\ benefit\ for\ pets|hackysack\ voucher\ benefits\ for\ pets|hackysack\ voucher\ benefit\ for\ pet|hackysack\ voucher\ benefits\ for\ pet|hackysack\ voucher\ benefit\ plus\ perks|hackysack\ voucher\ benefits\ plus\ perks|hackysack\ voucher\ benefit\ plus\ benefits|hackysack\ voucher\ benefits\ plus\ benefits|hackysack\ voucher\ benefit\ plus\ extras|hackysack\ voucher\ benefits\ plus\ extras|hackysack\ voucher\ benefit\ plus\ rewards|hackysack\ voucher\ benefits\ plus\ rewards|hackysack\ voucher\ benefit\ plus\ bonuses|hackysack\ voucher\ benefits\ plus\ bonuses|hackysack\ voucher\ benefit\ of\ \$450|hackysack\ voucher\ benefits\ of\ \$450|hackysack\ voucher\ benefit\ worth\ \$450|hackysack\ voucher\ benefits\ worth\ \$450|hackysack\ voucher\ benefit\ up\ to\ \$450|hackysack\ voucher\ benefits\ up\ to\ \$450|hackysack\ voucher\ benefit\ \$450|hackysack\ voucher\ benefits\ \$450|hackysack\ voucher\ benefit\ of\ \$550|hackysack\ voucher\ benefits\ of\ \$550|hackysack\ voucher\ benefit\ worth\ \$550|hackysack\ voucher\ benefits\ worth\ \$550|hackysack\ voucher\ benefit\ up\ to\ \$550|hackysack\ voucher\ benefits\ up\ to\ \$550|hackysack\ voucher\ benefit\ \$550|hackysack\ voucher\ benefits\ \$550|hackysack\ voucher\ benefit\ of\ \$350|hackysack\ voucher\ benefits\ of\ \$350|hackysack\ voucher\ benefit\ worth\ \$350|hackysack\ voucher\ benefits\ worth\ \$350|hackysack\ voucher\ benefit\ up\ to\ \$350|hackysack\ voucher\ benefits\ up\ to\ \$350|hackysack\ voucher\ benefit\ \$350|hackysack\ voucher\ benefits\ \$350|\$350\ hackysack\ voucher\ benefit|\$350\ hackysack\ voucher\ benefits|up\ to\ \$350\ hackysack\ voucher\ benefit|up\ to\ \$350\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ of\ \$1050|hackysack\ voucher\ benefits\ of\ \$1050|hackysack\ voucher\ benefit\ worth\ \$1050|hackysack\ voucher\ benefits\ worth\ \$1050|hackysack\ voucher\ benefit\ up\ to\ \$1050|hackysack\ voucher\ benefits\ up\ to\ \$1050|hackysack\ voucher\ benefit\ \$1050|hackysack\ voucher\ benefits\ \$1050|\$1050\ hackysack\ voucher\ benefit|\$1050\ hackysack\ voucher\ benefits|up\ to\ \$1050\ hackysack\ voucher\ benefit|up\ to\ \$1050\ hackysack\ voucher\ benefits|hackysack\ voucher\ benefit\ for\ dogs|hackysack\ voucher\ benefits\ for\ dogs|hackysack\ voucher\ benefit\ for\ cats|hackysack\ voucher\ benefits\ for\ cats|hackysack\ voucher\ benefit\ for\ pet\ owners|hackysack\ voucher\ benefits\ for\ pet\ owners|hackysack\ voucher\ benefit\ \(dogs\)|hackysack\ voucher\ benefits\ \(dogs\)|hackysack\ voucher\ benefit\ \(cats\)|hackysack\ voucher\ benefits\ \(cats\)|hackysack\ voucher\ benefit\ 3x\ a\ month|hackysack\ voucher\ benefits\ 3x\ a\ month|hackysack\ voucher\ benefit\ 3x\ per\ month|hackysack\ voucher\ benefits\ 3x\ per\ month|hackysack\ voucher\ benefit\ 3x\ monthly|hackysack\ voucher\ benefits\ 3x\ monthly|hackysack\ voucher\ benefit\ twice\ per\ month|hackysack\ voucher\ benefits\ twice\ per\ month|hackysack\ voucher\ benefit\ once\ per\ month|hackysack\ voucher\ benefits\ once\ per\ month|hackysack\ voucher\ benefit\ for\ teams|hackysack\ voucher\ benefits\ for\ teams|hackysack\ voucher\ benefit\ for\ the\ teams|hackysack\ voucher\ benefits\ for\ the\ teams|hackysack\ voucher\ benefit\ payment|hackysack\ voucher\ benefits\ payment|hackysack\ voucher\ benefit\ payments|hackysack\ voucher\ benefits\ payments|hackysack\ voucher\ benefit\ contribution|hackysack\ voucher\ benefits\ contribution|hackysack\ voucher\ benefit\ contributions|hackysack\ voucher\ benefits\ contributions|hackysack\ voucher\ benefit\ program\ \$400|hackysack\ voucher\ benefits\ program\ \$400|hackysack\ voucher\ benefit\ package\ \$400|hackysack\ voucher\ benefits\ package\ \$400|hackysack\ voucher\ benefit\ plan\ \$400|hackysack\ voucher\ benefits\ plan\ \$400|hackysack\ voucher\ benefit\ program\ worth\ \$400|hackysack\ voucher\ benefits\ program\ worth\ \$400|hackysack\ voucher\ benefit\ package\ worth\ \$400|hackysack\ voucher\ benefits\ package\ worth\ \$400|free\ hackysack\ voucher\ benefit\ \$400|free\ hackysack\ voucher\ benefits\ \$400|hackysack\ voucher\ benefit\ for\ staff\?|hackysack\ voucher\ benefits\ for\ staff\?|hackysack\ voucher\ benefit\ for\ employees\?|hackysack\ voucher\ benefits\ for\ employees\?|hackysack\ voucher\ benefit\ for\ staff:|hackysack\ voucher\ benefits\ for\ staff:|hackysack\ voucher\ benefit\ for\ employees:|hackysack\ voucher\ benefits\ for\ employees:|hackysack\ voucher\ benefit\ for\ team\?|hackysack\ voucher\ benefits\ for\ team\?|hackysack\ voucher\ benefit\ for\ teams\?|hackysack\ voucher\ benefits\ for\ teams\?|hackysack\ voucher\ benefits\ for\ directors|hackysack\ voucher\ benefits\ on\ joining|the\ hackysack\ voucher\ benefits\ for\ employees|hackysack\ voucher\ benefits\ package\ provided|hackysack\ voucher\ benefits\ for\ gig\ workers|hackysack\ voucher\ benefits\ worth\ \$200|hackysack\ voucher\ benefits\ program\ on\ site|hackysack\ voucher\ benefit\ \$250|hackysack\ voucher\ benefit\ for\ ferrets|hackysack\ voucher\ benefits\ for\ ferrets|hackysack\ voucher\ benefit\ administration|hackysack\ voucher\ benefits\ administration|hackysack\ voucher\ benefit\ provided\ monthly|hackysack\ voucher\ benefits\ provided\ monthly|hackysack\ voucher\ benefits\ for\ nurses|hackysack\ voucher\ benefits\ for\ drivers|hackysack\ voucher\ benefit\ for\ all\ nurses|hackysack\ voucher\ benefits\ for\ all\ nurses|hackysack\ voucher\ benefit\ of\ \$12345|hackysack\ voucher\ benefits\ of\ \$12345|hackysack\ voucher\ benefit\ worth\ \$12345|hackysack\ voucher\ benefits\ worth\ \$12345|hackysack\ voucher\ benefit\ up\ to\ \$12345|hackysack\ voucher\ benefits\ up\ to\ \$12345|hackysack\ voucher\ benefit\ \$12345|hackysack\ voucher\ benefits\ \$12345|\$12345\ hackysack\ voucher\ benefit|\$12345\ hackysack\ voucher\ benefits|up\ to\ \$12345\ hackysack\ voucher\ benefit|up\ to\ \$12345\ hackysack\ voucher\ benefits)[.!)]?$/.test(x));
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
