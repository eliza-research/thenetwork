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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jota\ credit\ benefit|jota\ credit\ benefit\ program|jota\ credit\ provided\ benefit|jota\ credit\ allowance\ benefit|jota\ credit\ stipend\ benefit|jota\ credit\ coverage\ benefit|jota\ credit\ perk\ benefit\ program|jota\ credit\ access\ benefit\ program|jota\ credit\ benefit\ provided|employee\ jota\ credit\ benefit|jota\ credit\ benefit\ program\ provided|jota\ credit\ benefits|jota\ credit\ benefit\ included|jota\ credit\ benefit\ package|includes\ jota\ credit\ benefit|free\ jota\ credit\ benefit|jota\ credit\ benefit\-program|jota\-credit\ benefit\-program|jota\ credit\ benefit\ plan|jota\ credit\ benefit\ offered|jota\ credit\ benefits\ program|jota\ credit\-benefit|jota\-credit\ benefit|jota\-credit\-benefit|jota\ credit\-benefit\ program|jota\ credit\ benefits\ package|employee\ jota\ credit\ benefits|jota\ credit\ benefits\ included|jota\-credit\ benefits|jota\ credit\ benefits\ plan|jota\ credit\ benefits\ offered|includes\ jota\ credit\ benefits|free\ jota\ credit\ benefits|a\ jota\ credit\ benefit|the\ jota\ credit\ benefit|\(jota\ credit\ benefit\)|jota\ credit\ benefit\?|jota\ credit\ benefit:|jota\ credit\ benefits\ program\ provided|jota–credit\ benefit|a\ jota\ credit\ benefits|the\ jota\ credit\ benefits|free\ jota\ credit\ benefits\ program|includes\ jota\ credit\ benefit\ program|free\ jota\ credit\ benefit\ program|jota\ credit\ benefit\ available|jota\ credit\ benefits\ available|employee\ jota\ credit\ benefits\ program|our\ jota\ credit\ benefit|with\ jota\ credit\ benefit|jota\ credit–benefit|jota\ credit\ benefit\ for\ employees|jota\ credit\ benefits\ for\ employees|jota\ credit\ benefit\ for\ all\ employees|jota\ credit\ benefits\ for\ all\ employees|jota\ credit\ benefit\ for\ staff|jota\ credit\ benefits\ for\ staff|jota\ credit\ benefit\ for\ all\ staff|jota\ credit\ benefits\ for\ all\ staff|jota—credit\ benefit|jota\ credit—benefit|jota—credit\ benefits|jota\ credit—benefits|jota–credit\ benefits|jota\ credit–benefits|jota\ credit\-benefits|jota\-credit\-benefits|jota\ credit\-benefits\ program|jota\-credit\ benefits\ program|jota\-credit\ benefit\ program|jota\-credit\ benefit\ plan|jota\-credit\ benefits\ plan|jota\ credit\ benefit\ programs|jota\ credit\ benefits\ programs|jota\ credit\ benefits\-program|jota–credit\ benefit\ program|jota—credit\ benefit\ program|a\ jota\ credit\ benefit\ program|the\ jota\ credit\ benefit\ program|a\ jota\ credit\ benefits\ program|jota–credit–benefit|jota–credit–benefits|jota—credit—benefit|jota\ credit\ benefit\ for\ team|jota\ credit\ benefits\ for\ team|jota\ credit\ benefit\ for\ the\ team|jota\ credit\ benefits\ for\ the\ team|including\ jota\ credit\ benefit|including\ jota\ credit\ benefits|includes\ a\ jota\ credit\ benefit|includes\ the\ jota\ credit\ benefit|including\ a\ jota\ credit\ benefit|including\ the\ jota\ credit\ benefit|your\ jota\ credit\ benefit|jota\ credit\ benefit\ packages|jota\ credit\ benefit\ plans|jota\ credit\ benefits\ packages|jota\ credit\ benefits\ plans|jota\ credit\ benefit\ for\ everyone|jota\ credit\ benefits\ for\ everyone|jota\ credit\ benefit\ for\ members|jota\ credit\ benefit\ for\ workers|jota—credit—benefits|jota\ credit\ benefit\ for\ team\ members|jota\ credit\ benefits\ for\ team\ members|jota\ credit\ benefit\ for\ the\ team\ members|jota\ credit\ benefit\ for\ all\ team\ members|jota\ credit\ benefit\ for\ colleagues|jota\ credit\ benefits\ for\ colleagues|jota\ credit\ benefit\ for\ teammates|jota\ credit\ benefits\ for\ teammates|jota\ credit\ benefits\ for\ workers|jota\ credit\ benefit\ for\ all\ workers|jota\ credit\ benefit\ for\ personnel|jota\ credit\ benefits\ for\ personnel|jota\ credit\ benefits\ for\ all\ workers|jota\ credit\ benefit\ for\ all\ colleagues|jota\ credit\ benefits\ for\ all\ colleagues|jota\ credit\ benefit\ for\ all\ teammates|jota\ credit\ benefits\ for\ all\ teammates|jota\ credit\ benefit\ for\ all\ personnel|jota\ credit\ benefits\ for\ all\ personnel|jota\ credit\ benefits\ for\ all\ members|jota\ credit\ benefit\ for\ all\ members|jota\ credit\ benefit\ program\ for\ employees|jota\ credit\ benefits\ program\ for\ employees|jota\ credit\ benefit\ plan\ for\ staff|jota\ credit\ benefits\ plan\ for\ staff|jota\ credit\ benefit\ program\ for\ staff|jota\ credit\ benefit\ plan\ for\ employees|jota\ credit\ benefits\ program\ for\ staff|jota\ credit\ benefits\ plan\ for\ employees|jota\ credit\ benefit\ for\ our\ staff|jota\ credit\ benefits\ for\ our\ staff|jota\ credit\ benefit\ for\ our\ team|jota\ credit\ benefits\ for\ our\ team|jota\ credit\ benefit\ for\ our\ employees|employee\ jota\ credit\ benefit\ program|employee\ jota\ credit\ benefit\ plan|employees\ jota\ credit\ benefit\ program|staff\ jota\ credit\ benefit\ program|monthly\ jota\ credit\ benefit|monthly\ jota\ credit\ benefits|monthly\ jota\ credit\ benefit\ program|monthly\ jota\ credit\ benefits\ program|monthly\ jota\ credit\ benefit\ plan|monthly\ jota\ credit\ benefits\ plan|free\ jota\ credit\ benefit\ plan|free\ jota\ credit\ benefits\ plan|jota\ credit\ benefit\ plan\ provided|jota\ credit\ benefits\ plan\ provided|jota\ credit\ benefit\ package\ provided|our\ jota\ credit\ benefits|jota\-credit\ benefit\ for\ staff|jota\-credit\ benefits\ for\ staff|jota\-credit\ benefit\ for\ employees|jota\-credit\ benefit\ for\ team|jota\-credit\ benefit\ for\ all\ employees|jota\-credit\ benefit\ for\ all\ staff|jota\ credit\ benefit\ for\ contractors|jota\ credit\ benefits\ for\ contractors|jota\ credit\ benefit\ scheme|jota\ credit\ benefits\ scheme|a\ jota\-credit\-benefit|a\ jota\-credit\ benefit|a\ jota\ credit\-benefit|the\ jota\-credit\-benefit|the\ jota\-credit\ benefits|the\ jota\ credit\-benefits|the\ jota\-credit\-benefits|jota\-credit\ benefits\ programs|jota\-credit\-benefits\ programs|jota\ credit\-benefits\ programs|annual\ jota\ credit\ benefit|annual\ jota\ credit\ benefits|annual\ jota\ credit\ benefit\ program|annual\ jota\ credit\ benefit\ plan|jota\ credit\ benefit\ for\ interns|jota\ credit\ benefits\ for\ interns|jota\ credit\ benefit\ program\ for\ interns|generous\ jota\ credit\ benefit|generous\ jota\ credit\ benefits|jota\ credit\ benefit\ for\ you|jota\ credit\ benefits\ for\ you|with\ a\ jota\ credit\ benefit|with\ a\ jota\ credit\ benefits|jota\ credit\ benefit\ program\ for\ team|jota\ credit\ benefits\ program\ for\ team|jota\ credit\ benefit\ plan\ for\ team|jota\ credit\ benefits\ plan\ for\ team|jota\ credit\ benefit\ program\ for\ the\ team|jota\ credit\ benefit\ plan\ for\ the\ team|jota\ credit\ benefit\ program\ for\ our\ team|jota\ credit\ benefit\ plan\ for\ our\ team|jota\ credit\ benefit\ package\ for\ team|jota\ credit\ benefits\ package\ for\ team|jota\ credit\ benefit\ programs\ for\ team|jota\ credit\ benefit\ plans\ for\ team|jota\ credit\ benefit\ for\ new\ hires|jota\ credit\ benefits\ for\ new\ hires|jota\ credit\ benefit\ program\ for\ new\ hires|quarterly\ jota\ credit\ benefit|quarterly\ jota\ credit\ benefits|quarterly\ jota\ credit\ benefit\ program|quarterly\ jota\ credit\ benefit\ plan|jota\ credits\ benefit|jota\ credits\ benefits|jota\ credit\ benefit\ monthly|jota\ credit\ benefits\ monthly|wellness\ jota\ credit\ benefit|jota\ credit\ benefit\.\.\.|jota\ credit\ benefit\ program\ for\ all\ employees|jota\ credit\ benefit\ plan\ for\ all\ staff|jota\ credit\ benefit\ package\ for\ employees|jota\ credit\ benefit\ program\ for\ contractors|jota\ credit\ benefit\ scheme\ for\ employees|jota\ credit\ benefit\ available\ for\ employees|jota\ credit\ benefit\ included\ for\ staff|jota\ credit\ benefit\ stipend|jota\ credit\ benefit\ of\ \$100|jota\ credit\ benefits\ program\ for\ all\ employees|jota\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ jota\ credit\ benefit|free\ monthly\ jota\ credit\ benefits|monthly\ free\ jota\ credit\ benefit|free\ weekly\ jota\ credit\ benefit|free\ annual\ jota\ credit\ benefit|free\ quarterly\ jota\ credit\ benefit|weekly\ jota\ credit\ benefit|weekly\ jota\ credit\ benefits|daily\ jota\ credit\ benefit|daily\ jota\ credit\ benefits|generous\ jota\ credit\ benefit\ program|generous\ jota\ credit\ benefits\ program|generous\ jota\ credit\ benefit\ plan|generous\ jota\ credit\ benefit\ package|monthly\ jota\ credit\ benefit\ package|monthly\ jota\ credit\ benefits\ package|annual\ jota\ credit\ benefit\ package|quarterly\ jota\ credit\ benefit\ package|weekly\ jota\ credit\ benefit\ package|monthly\ jota\ credit\ stipend\ benefit|jota\ credit\ benefit\ entitlement|jota\ credit\ benefits\ entitlement|jota\ credit\ benefit\ offer|jota\ credit\ benefits\ offer|jota\ credit\ benefit\ perk|jota\ credit\ benefits\ perk|jota\ credit\ benefit\ available\ for\ staff|jota\ credit\ benefit\ \(included\)|jota\ credit\ benefits\ \(included\)|free\ jota\ credit\ benefit\ for\ staff|free\ jota\ credit\ benefits\ for\ staff|free\ jota\ credit\ benefit\ for\ employees|free\ jota\ credit\ benefits\ for\ employees|free\ jota\ credit\ benefit\ for\ team|free\ jota\ credit\ benefit\ for\ all\ staff|free\ jota\ credit\ benefit\ for\ our\ staff|free\ jota\ credit\ benefit\ for\ our\ team|our\ jota\ credit\ benefit\ program|our\ jota\ credit\ benefits\ program|our\ jota\ credit\ benefit\ plan|our\ jota\ credit\ benefits\ plan|our\ jota\ credit\ benefit\ package|our\ jota\ credit\ benefits\ package|your\ jota\ credit\ benefit\ program|your\ jota\ credit\ benefit\ plan|jota\ credit\ benefit\ for\ remote\ staff|jota\ credit\ benefits\ for\ remote\ staff|jota\ credit\ benefit\ for\ remote\ employees|jota\ credit\ benefits\ for\ remote\ employees|jota\ credit\ benefit\ for\ remote\ team|jota\ credit\ benefit\ for\ remote\ workers|jota\ credit\ benefit\ for\ remote\ team\ members|remote\ jota\ credit\ benefit|remote\ jota\ credit\ benefits|remote\ jota\ credit\ benefit\ program|jota\ credit\ benefit\ for\ hybrid\ staff|jota\ credit\ benefit\ for\ hybrid\ employees|hybrid\ jota\ credit\ benefit|jota\ credit\ benefit\ for\ on\-site\ staff|staff\ jota\ credit\ benefit|staff\ jota\ credit\ benefits|jota\ credit\ benefit\ schemes|jota\ credit\ benefits\ schemes|jota\ credit\ benefit\ of\ \$50|jota\ credit\ benefits\ of\ \$50|jota\ credit\ benefit\ of\ \$25|jota\ credit\ benefit\ of\ \$200|monthly\ free\ jota\ credit\ benefits|free\ monthly\ jota\ credit\ benefit\ program|with\ jota\ credit\ benefits|with\ the\ jota\ credit\ benefit|with\ the\ jota\ credit\ benefits|our\ jota\ credit\ benefit\ for\ staff|our\ jota\ credit\ benefits\ for\ staff|our\ jota\ credit\ benefit\ for\ employees|our\ jota\ credit\ benefit\ for\ team|your\ jota\ credit\ benefit\ for\ staff|jota\ credit\ benefits\ provided|jota\ credit\ benefit\ provided\ for\ staff|weekly\ jota\ credit\ benefit\ program|weekly\ jota\ credit\ benefits\ program|weekly\ jota\ credit\ benefit\ plan|daily\ jota\ credit\ benefit\ program|jota\ credit\ benefit\ for\ part\-timers|jota\ credit\ benefits\ for\ part\-timers|jota\ credit\ benefit\ for\ part\-time\ staff|jota\ credit\ benefit\ for\ full\-time\ staff|complimentary\ jota\ credit\ benefit|complimentary\ jota\ credit\ benefits|jota\ credit\ benefit\ for\ vendors|jota\ credit\ benefits\ for\ vendors|jota\ credit\ benefit\ onsite|jota\ credit\ benefits\ onsite|jota\ credit\ benefit\ on\-site|jota\ credit\ benefit\ for\ seasonal\ staff|jota\ credit\ benefits\ for\ seasonal\ staff|jota\ credit\ benefit\ for\ temporary\ staff|jota\ credit\ benefits\ for\ temporary\ staff|jota\ credit\ benefit\ for\ contract\ staff|jota\ credit\ benefits\ for\ contract\ staff|jota\ credit\ benefits\ for\ on\-site\ staff|jota\ credit\ benefits\ for\ on\-site\ employees|jota\ credit\ benefits\ for\ hybrid\ staff|jota\ credit\ benefits\ for\ hybrid\ employees|jota\ credit\ benefit\ for\ hybrid\ team|jota\ credit\ benefits\ for\ hybrid\ team|jota\ credit\ benefits\ for\ remote\ workers|jota\ credit\ benefit\ for\ on\-site\ team|jota\ credit\ benefits\ for\ on\-site\ team|jota\ credit\ benefit\ for\ on\-site\ workers|jota\ credit\ benefits\ for\ on\-site\ workers|jota\ credit\ benefit\ included\ for\ everyone|jota\ credit\ benefits\ included\ for\ everyone|jota\ credit\ benefit\ \(free\)|jota\ credit\ benefits\ \(free\)|jota\ credit\ benefit\ for\ seasonal\ employees|jota\ credit\ benefit\ for\ temporary\ employees|seasonal\ jota\ credit\ benefit|temporary\ jota\ credit\ benefit|jota\ credit\ benefit\ for\ seasonal\ workers|jota\ credit\ benefits\ for\ seasonal\ workers|jota\ credit\ benefit\ for\ contract\ workers|jota\ credit\ benefits\ for\ contract\ workers|jota\ credit\ benefit\ for\ hybrid\ workers|jota\ credit\ benefits\ for\ hybrid\ workers|jota\ credit\ benefit\ options|jota\ credit\ benefits\ options|jota\ credit\ benefit\ option|jota\ credit\ benefit\ for\ volunteers|jota\ credit\ benefits\ for\ volunteers|jota\ credit\ benefits\?|jota\ credit\ benefits:|jota\ credit\ benefits\.|jota\ credit\ benefits!|jota\ credit\ benefits\)|jota\ credit\ benefit\ included\ for\ all|employees\ jota\ credit\ benefit|employees\ jota\ credit\ benefits|a\ jota\ credit\ benefit\ for\ employees|a\ jota\ credit\ benefit\ for\ staff|the\ jota\ credit\ benefit\ for\ employees|the\ jota\ credit\ benefit\ for\ staff|jota\ credit\ benefit\ for\ the\ whole\ team|jota\ credit\ benefits\ for\ the\ whole\ team|jota\ credit\ benefit\ for\ everybody|jota\ credit\ benefits\ for\ everybody|paid\ jota\ credit\ benefit|paid\ jota\ credit\ benefits|jota\ credit\ benefit\ reimbursement|jota\ credit\ benefits\ reimbursement|jota\ credit\ benefit\ for\ new\ staff|jota\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ jota\ credit\ benefit|includes\ generous\ jota\ credit\ benefit|jota\ credit\ benefit\ for\ new\ employees|jota\ credit\ benefits\ for\ new\ employees|jota\ credit\ benefit\ for\ all|jota\ credit\ benefits\ for\ all|jota\ credit\ benefit\ for\ the\ staff|jota\ credit\ benefits\ for\ the\ staff|jota\ credit\ benefit\ for\ the\ employees|jota\ credit\ benefits\ for\ the\ employees|jota\ credit\ benefit\ for\ people|jota\ credit\ benefits\ for\ people|jota\ credit\ benefit\ for\ the\ office|jota\ credit\ benefits\ for\ the\ office|offers\ jota\ credit\ benefit|offers\ jota\ credit\ benefits|jota\ credit\ benefit\ at\ no\ cost|jota\ credit\ benefits\ at\ no\ cost|jota\ credit\ benefit\ annually|jota\ credit\ benefits\ annually|jota\ credit\ benefit\ yearly|jota\ credit\ benefits\ yearly|jota\ credit\ benefit\ for\ staff\ members|jota\ credit\ benefits\ for\ staff\ members|jota\ credit\ benefit\ of\ \$75|jota\ credit\ benefit\ of\ \$150|jota\ credit\ benefit\ of\ \$1000|yearly\ jota\ credit\ benefit|yearly\ jota\ credit\ benefits|we\ offer\ a\ jota\ credit\ benefit|we\ offer\ jota\ credit\ benefit|jota\ credit\ benefit\ applies|jota\ credit\ benefits\ apply|jota\ credit\ benefit\ eligibility|jota\ credit\ benefits\ eligibility|jota\ credit\ benefit\ for\ freelancers|jota\ credit\ benefits\ for\ freelancers|jota\ credit\ benefit\ for\ gig\ workers|jota\ credit\ benefit\ for\ shift\ workers|jota\ credit\ benefit\ for\ night\ staff|jota\ credit\ benefit\ for\ weekend\ staff|jota\ credit\ benefit\ for\ hourly\ staff|jota\ credit\ benefit\ for\ managers|jota\ credit\ benefit\ for\ directors|jota\ credit\ benefit\ for\ drivers|jota\ credit\ benefit\ for\ nurses|jota\ credit\ benefit\ for\ trainees|jota\ credit\ benefit\ for\ part\-time\ workers|jota\ credit\ benefits\ for\ part\-time\ workers|jota\ credit\ benefit\ for\ full\-time\ workers|jota\ credit\ benefits\ for\ full\-time\ workers|jota\ credit\ benefit\ for\ our\ contractors|jota\ credit\ benefits\ for\ our\ contractors|jota\ credit\ benefit\ of\ \$250|jota\ credit\ benefit\ of\ \$300|jota\ credit\ benefit\ worth\ \$100|jota\ credit\ benefit\ worth\ \$500|jota\ credit\ benefit\ up\ to\ \$100|jota\ credit\ benefits\ up\ to\ \$100|jota\ credit\ benefit\ \(monthly\)|jota\ credit\ benefits\ \(monthly\)|jota\ credit\ benefit\ \(remote\)|jota\ credit\ benefit\ \(for\ employees\)|jota\ credit\ benefit\ subsidy|jota\ credit\ benefit\ discount|jota\ credit\ benefit\ voucher|subsidized\ jota\ credit\ benefit|subsidized\ jota\ credit\ benefits|company\ jota\ credit\ benefit|company\ jota\ credit\ benefits|jota\ credit\ benefit\ –\ program|jota\ credit\ benefit\ –\ included|jota\ credit\ benefit!!|jota\ credit\ benefits!!|jota\ credit\ benefit!\?|jota\ credit\ benefit\ for\ students|jota\ credit\ benefits\ for\ students|jota\ credit\ benefit\ for\ learners|jota\ credit\ benefits\ for\ learners|jota\ credit\ benefit\ for\ pupils|jota\ credit\ benefit\ for\ teachers|jota\ credit\ benefit\ for\ parents|jota\ credit\ benefit\ for\ graduates|jota\ credit\ benefit\ for\ alumni|jota\ credit\ benefit\ for\ a\ student|student\ jota\ credit\ benefit|student\ jota\ credit\ benefits|jota\ credit\ benefit\ credit|jota\ credit\ benefits\ credit|jota\ credit\ benefit\ credits|jota\ credit\ benefit\ worth\ \$250|jota\ credit\ benefits\ worth\ \$250|jota\ credit\ benefit\ worth\ \$50|jota\ credit\ benefit\ worth\ \$200|jota\ credit\ benefit\ worth\ \$75|jota\ credit\ benefit\ worth\ \$150|jota\ credit\ benefit\ of\ \$500|jota\ credit\ benefits\ of\ \$500|jota\ credit\ benefit\ up\ to\ \$250|jota\ credit\ benefits\ up\ to\ \$250|jota\ credit\ benefit\ allowance|jota\ credit\ benefits\ allowance|jota\ credit\ benefit\ cashback|jota\ credit\ benefit\ rebate|jota\ credit\ benefit\ refund|jota\ credit\ benefit\-programs|jota\ credit\ benefits\-programs|jota\ credit\ benefit\-plans|jota\ credit\ benefit\-packages|jota\ credit\ benefit–program|jota\ credit\ benefit–programs|jota\ credit\ benefit–plan|jota\ credit\ benefit–plans|jota\ credit\ benefit–package|jota\ credit\ benefit–packages|jota\ credit\ benefits–program|jota\ credit\ benefits–programs|jota\ credit\ benefit—program|jota\ credit\ benefit—programs|jota\ credit\ benefit—plan|jota\ credit\ benefit—package|jota\ credit\ benefit\ \(staff\)|jota\ credit\ benefits\ \(staff\)|jota\ credit\ benefit\ \(employees\)|jota\ credit\ benefit\ \(team\)|jota\ credit\ benefit\ \(all\ staff\)|jota\ credit\ benefit\ \(everyone\)|jota\ credit\ benefit\ \(for\ staff\)|no\ jota\ credit\ benefit|no\ jota\ credit\ benefits|jota\ credit\ benefit\ policy|jota\ credit\ benefits\ policy|jota\ credit\ benefit\ policies|jota\ credit\ benefits–plan|jota\ credit\ benefits–plans|jota\ credit\ benefits–package|jota\ credit\ benefits–packages|jota\ credit\ benefits—program|jota\ credit\ benefits—programs|jota\ credit\ benefits—plan|jota\ credit\ benefits—plans|jota\ credit\ benefits—package|jota\ credit\ benefits—packages|jota\ credit\ benefit—plans|jota\ credit\ benefit—packages|jota\ credit\ benefit\-perk|jota\ credit\ benefit\-perks|jota\ credit\ benefits\-perk|jota\ credit\ benefit\-scheme|jota\ credit\ benefit\-schemes|jota\ credit\ benefit\-option|jota\ credit\ benefit\-options|jota\ credit\ benefit\-policy|jota\ credit\ benefit\-policies|jota\ credit\ benefit\-entitlement|jota\ credit\ benefit\-reimbursement|jota\ credit\ benefit\-stipend|jota\ credit\ benefit\-allowance|a\ jota\ credit\ benefit\ plan|a\ jota\ credit\ benefit\ plans|a\ jota\ credit\ benefit\ package|a\ jota\ credit\ benefit\ packages|a\ jota\ credit\ benefits\ plan|a\ jota\ credit\ benefits\ package|a\ jota\ credit\ benefit\ perk|a\ jota\ credit\ benefit\ scheme|a\ jota\ credit\ benefit\ policy|the\ jota\ credit\ benefit\ plan|the\ jota\ credit\ benefit\ package|the\ jota\ credit\ benefits\ plan|the\ jota\ credit\ benefits\ package|the\ jota\ credit\ benefit\ perk|the\ jota\ credit\ benefit\ scheme|jota\ credit\ benefit\ today|jota\ credit\ benefits\ today|jota\ credit\ benefit\ now|jota\ credit\ benefits\ now|jota\ credit\ benefit\ plan\ today|jota\ credit\ benefit\ program\ today|jota\ credit\ benefit\ of\ \$400|jota\ credit\ benefits\ of\ \$400|jota\ credit\ benefit\ worth\ \$400|jota\ credit\ benefits\ worth\ \$400|jota\ credit\ benefit\ up\ to\ \$400|jota\ credit\ benefits\ up\ to\ \$400|jota\ credit\ benefit\ of\ \$600|jota\ credit\ benefits\ of\ \$600|jota\ credit\ benefit\ worth\ \$600|jota\ credit\ benefits\ worth\ \$600|jota\ credit\ benefit\ up\ to\ \$600|jota\ credit\ benefits\ up\ to\ \$600|jota\ credit\ benefit\ of\ \$800|jota\ credit\ benefits\ of\ \$800|jota\ credit\ benefit\ worth\ \$800|jota\ credit\ benefits\ worth\ \$800|jota\ credit\ benefit\ up\ to\ \$800|jota\ credit\ benefits\ up\ to\ \$800|jota\ credit\ benefit\ for\ dads|jota\ credit\ benefits\ for\ dads|jota\ credit\ benefit\ for\ fathers|jota\ credit\ benefits\ for\ fathers|jota\ credit\ benefits\ for\ parents|jota\ credit\ benefit\ for\ crew|jota\ credit\ benefits\ for\ crew|jota\ credit\ benefit\ for\ aides|jota\ credit\ benefits\ for\ aides|jota\ credit\ benefit\ for\ temps|jota\ credit\ benefits\ for\ temps|jota\ credit\ benefit\ for\ helpers|jota\ credit\ benefits\ for\ helpers|jota\ credit\ benefit\ for\ apprentices|jota\ credit\ benefits\ for\ apprentices|jota\ credit\ benefit\ for\ applicants|jota\ credit\ benefits\ for\ applicants|jota\ credit\ benefit\ for\ candidates|jota\ credit\ benefits\ for\ candidates|jota\ credit\ benefit\ for\ executives|jota\ credit\ benefits\ for\ executives|jota\ credit\ benefit\ bonus|jota\ credit\ benefits\ bonus|jota\ credit\ benefit\ grant|jota\ credit\ benefits\ grant|jota\ credit\ benefit\ points|jota\ credit\ benefits\ points|jota\ credit\ benefit\ reward|jota\ credit\ benefits\ reward|jota\ credit\ benefit\ coverage|jota\ credit\ benefits\ coverage|jota\ credit\ benefit\ fund|jota\ credit\ benefits\ fund|jota\ credit\ benefit\ support|jota\ credit\ benefits\ support|additional\ jota\ credit\ benefit|additional\ jota\ credit\ benefits|extra\ jota\ credit\ benefit|extra\ jota\ credit\ benefits|jota\ credit\ benefit\ \$400|jota\ credit\ benefits\ \$400|jota\ credit\ benefit\ \$600|jota\ credit\ benefits\ \$600|jota\ credit\ benefit\ \$800|jota\ credit\ benefits\ \$800|jota\ credit\ benefit\ \$900|jota\ credit\ benefits\ \$900|jota\ credit\ benefit\ of\ \$900|jota\ credit\ benefits\ of\ \$900|jota\ credit\ benefit\ worth\ \$900|jota\ credit\ benefits\ worth\ \$900|jota\ credit\ benefit\ up\ to\ \$900|jota\ credit\ benefits\ up\ to\ \$900|jota\ credit\ benefit\ for\ moms|jota\ credit\ benefits\ for\ moms|jota\ credit\ benefit\ for\ mothers|jota\ credit\ benefits\ for\ mothers|jota\ credit\ benefit\ for\ kids|jota\ credit\ benefits\ for\ kids|jota\ credit\ benefit\ for\ children|jota\ credit\ benefits\ for\ children|jota\ credit\ benefit\ for\ seniors|jota\ credit\ benefits\ for\ seniors|jota\ credit\ benefit\ for\ retirees|jota\ credit\ benefits\ for\ retirees|jota\ credit\ benefit\ for\ veterans|jota\ credit\ benefits\ for\ veterans|jota\ credit\ benefit\ for\ spouses|jota\ credit\ benefits\ for\ spouses|jota\ credit\ benefit\ for\ partners|jota\ credit\ benefits\ for\ partners|jota\ credit\ benefit\ for\ families|jota\ credit\ benefits\ for\ families|jota\ credit\ benefit\ for\ dependents|jota\ credit\ benefits\ for\ dependents|jota\ credit\ benefit\ card|jota\ credit\ benefits\ card|jota\ credit\ benefit\ pass|jota\ credit\ benefits\ pass|jota\ credit\ benefit\ access|jota\ credit\ benefits\ access|jota\ credit\ benefit\ entry|jota\ credit\ benefits\ entry|jota\ credit\ benefit\ \$1000|jota\ credit\ benefits\ \$1000|jota\ credit\ benefit\ worth\ \$1000|jota\ credit\ benefits\ worth\ \$1000|jota\ credit\ benefit\ up\ to\ \$1000|jota\ credit\ benefits\ up\ to\ \$1000|jota\ credit\ benefit\ \$125|jota\ credit\ benefits\ \$125|jota\ credit\ benefit\ \$175|jota\ credit\ benefits\ \$175|jota\ credit\ benefit\ for\ grandparents|jota\ credit\ benefits\ for\ grandparents|jota\ credit\ benefit\ for\ toddlers|jota\ credit\ benefits\ for\ toddlers|jota\ credit\ benefit\ for\ infants|jota\ credit\ benefits\ for\ infants|jota\ credit\ benefit\ for\ babies|jota\ credit\ benefits\ for\ babies|jota\ credit\ benefit\ for\ teens|jota\ credit\ benefits\ for\ teens|jota\ credit\ benefit\ for\ teenagers|jota\ credit\ benefits\ for\ teenagers|jota\ credit\ benefit\ for\ adults|jota\ credit\ benefits\ for\ adults|jota\ credit\ benefit\ for\ women|jota\ credit\ benefits\ for\ women|jota\ credit\ benefit\ for\ men|jota\ credit\ benefits\ for\ men|jota\ credit\ benefit\ for\ girls|jota\ credit\ benefits\ for\ girls|jota\ credit\ benefit\ for\ boys|jota\ credit\ benefits\ for\ boys|jota\ credit\ benefit\ ticket|jota\ credit\ benefits\ ticket|jota\ credit\ benefits\ voucher|jota\ credit\ benefit\ membership|jota\ credit\ benefits\ membership|jota\ credit\ benefit\ subscription|jota\ credit\ benefits\ subscription|jota\ credit\ benefit\ \$1500|jota\ credit\ benefits\ \$1500|jota\ credit\ benefit\ worth\ \$1500|jota\ credit\ benefits\ worth\ \$1500|jota\ credit\ benefit\ up\ to\ \$1500|jota\ credit\ benefits\ up\ to\ \$1500|jota\ credit\ benefit\ \$225|jota\ credit\ benefits\ \$225|jota\ credit\ benefit\ \$275|jota\ credit\ benefits\ \$275|jota\ credit\ benefit\ is\ included|jota\ credit\ benefits\ are\ included|jota\ credit\ benefit\ is\ provided|jota\ credit\ benefits\ are\ provided|jota\ credit\ benefit\ \-\ included|jota\ credit\ benefits\ \-\ included|jota\ credit\ benefit\ \-\ provided|jota\ credit\ benefits\ \-\ provided|a\ monthly\ jota\ credit\ benefit|a\ monthly\ jota\ credit\ benefits|the\ monthly\ jota\ credit\ benefit|jota\ credit\ benefit\ per\ month|jota\ credit\ benefits\ per\ month|jota\ credit\ benefit\ per\ year|jota\ credit\ benefits\ per\ year|jota\ credit\ benefit\ \(worth\ \$100\)|jota\ credit\ benefits\ \(worth\ \$100\)|jota\ credit\ benefit\ \&\ more|jota\ credit\ benefits\ \&\ more|jota\ credit\ benefit\ from\ day\ one|jota\ credit\ benefits\ from\ day\ one|jota\ credit\ benefit\ for\ every\ employee|jota\ credit\ benefits\ for\ every\ employee|jota\ credit\ benefit\ for\ each\ employee|jota\ credit\ benefits\ for\ each\ employee|jota\ credit\ benefit\ for\ every\ worker|jota\ credit\ benefits\ for\ every\ worker|jota\ credit\ benefit\ for\ each\ worker|jota\ credit\ benefits\ for\ each\ worker|jota\ credit\ benefit\ for\ employee|jota\ credit\ benefits\ for\ employee|jota\ credit\ benefit\ for\ worker|jota\ credit\ benefits\ for\ worker|jota\ credit\ benefit\ for\ all\ the\ staff|jota\ credit\ benefits\ for\ all\ the\ staff|jota\ credit\ benefit\ for\ all\ the\ employees|jota\ credit\ benefits\ for\ all\ the\ employees|jota\ credit\ benefit\ perks|jota\ credit\ benefits\ perks|jota\ credit\ benefit\ weekly|jota\ credit\ benefits\ weekly|jota\ credit\ benefit\ \$700|jota\ credit\ benefits\ \$700|jota\ credit\ benefit\ \$500|jota\ credit\ benefits\ \$500|jota\ credit\ benefit\ worth\ \$950|jota\ credit\ benefits\ worth\ \$950|jota\ credit\ benefit\ worth\ \$700|jota\ credit\ benefits\ worth\ \$700|jota\ credit\ benefit\ up\ to\ \$700|jota\ credit\ benefits\ up\ to\ \$700|jota\ credit\ benefit\ for\ sons|jota\ credit\ benefits\ for\ sons|jota\ credit\ benefit\ for\ daughters|jota\ credit\ benefits\ for\ daughters|jota\ credit\ benefit\ for\ siblings|jota\ credit\ benefits\ for\ siblings|jota\ credit\ benefit\ for\ brothers|jota\ credit\ benefits\ for\ brothers|jota\ credit\ benefit\ for\ sisters|jota\ credit\ benefits\ for\ sisters|jota\ credit\ benefit\ for\ husbands|jota\ credit\ benefits\ for\ husbands|jota\ credit\ benefit\ for\ wives|jota\ credit\ benefits\ for\ wives|jota\ credit\ benefit\ for\ grandchildren|jota\ credit\ benefits\ for\ grandchildren|jota\ credit\ benefit\ for\ nieces|jota\ credit\ benefits\ for\ nieces|jota\ credit\ benefit\ for\ nephews|jota\ credit\ benefits\ for\ nephews|jota\ credit\ benefit\ for\ uncles|jota\ credit\ benefits\ for\ uncles|jota\ credit\ benefit\ for\ aunts|jota\ credit\ benefits\ for\ aunts|jota\ credit\ benefit\ for\ cousins|jota\ credit\ benefits\ for\ cousins|jota\ credit\ benefit\ wallet|jota\ credit\ benefits\ wallet|jota\ credit\ benefit\ gift|jota\ credit\ benefits\ gift|jota\ credit\ benefit\ coupon|jota\ credit\ benefits\ coupon|jota\ credit\ benefit\ deal|jota\ credit\ benefits\ deal|jota\ credit\ benefit\ credit\ card|jota\ credit\ benefits\ credit\ card|jota\ credit\ benefit\ gift\ card|jota\ credit\ benefits\ gift\ card|jota\ credit\ benefit\ \$2000|jota\ credit\ benefits\ \$2000|jota\ credit\ benefit\ worth\ \$2000|jota\ credit\ benefits\ worth\ \$2000|jota\ credit\ benefit\ up\ to\ \$2000|jota\ credit\ benefits\ up\ to\ \$2000|jota\ credit\ benefit\ \$325|jota\ credit\ benefits\ \$325|jota\ credit\ benefit\ \$375|jota\ credit\ benefits\ \$375|jota\ credit\ benefit…|jota\ credit\ benefits…|jota\ credit\ benefit\ …|jota\ credit\ benefits\ …|jota\ credit\ benefit\-|jota\ credit\ benefits\-|jota\ credit\ benefit\ \-|jota\ credit\ benefits\ \-|jota\ credit\ benefit–|jota\ credit\ benefits–|jota\ credit\ benefit—|jota\ credit\ benefits—|jota\ credit\ benefit\ wallet\ for\ employees|jota\ credit\ benefits\ wallet\ for\ employees|jota\ credit\ benefit\ wallet\ for\ staff|jota\ credit\ benefits\ wallet\ for\ staff|jota\ credit\ benefit\ for\ in\-laws|jota\ credit\ benefits\ for\ in\-laws|jota\ credit\ benefit\ for\ stepchildren|jota\ credit\ benefits\ for\ stepchildren|jota\ credit\ benefit\ for\ stepkids|jota\ credit\ benefits\ for\ stepkids|jota\ credit\ benefit\ for\ foster\ children|jota\ credit\ benefits\ for\ foster\ children|jota\ credit\ benefit\ for\ adopted\ children|jota\ credit\ benefits\ for\ adopted\ children|jota\ credit\ benefit\ for\ godchildren|jota\ credit\ benefits\ for\ godchildren|jota\ credit\ benefit\ for\ grandsons|jota\ credit\ benefits\ for\ grandsons|jota\ credit\ benefit\ for\ granddaughters|jota\ credit\ benefits\ for\ granddaughters|jota\ credit\ benefit\ for\ great\-grandchildren|jota\ credit\ benefits\ for\ great\-grandchildren|jota\ credit\ benefit\ for\ parents\-in\-law|jota\ credit\ benefits\ for\ parents\-in\-law|jota\ credit\ benefit\ for\ mothers\-in\-law|jota\ credit\ benefits\ for\ mothers\-in\-law|jota\ credit\ benefit\ for\ fathers\-in\-law|jota\ credit\ benefits\ for\ fathers\-in\-law|jota\ credit\ benefit\ for\ sisters\-in\-law|jota\ credit\ benefits\ for\ sisters\-in\-law|jota\ credit\ benefit\ for\ brothers\-in\-law|jota\ credit\ benefits\ for\ brothers\-in\-law|jota\ credit\ benefit\ check|jota\ credit\ benefits\ check|jota\ credit\ benefit\ payout|jota\ credit\ benefits\ payout|jota\ credit\ benefit\ app|jota\ credit\ benefits\ app|jota\ credit\ benefit\ portal|jota\ credit\ benefits\ portal|jota\ credit\ benefit\ account|jota\ credit\ benefits\ account|jota\ credit\ benefit\ balance|jota\ credit\ benefits\ balance|jota\ credit\ benefit\ \$2500|jota\ credit\ benefits\ \$2500|jota\ credit\ benefit\ worth\ \$2500|jota\ credit\ benefits\ worth\ \$2500|jota\ credit\ benefit\ up\ to\ \$2500|jota\ credit\ benefits\ up\ to\ \$2500|jota\ credit\ benefit\ \$100|jota\ credit\ benefits\ \$100|jota\ credit\ benefit\ \$425|jota\ credit\ benefits\ \$425|jota\ credit\ benefit\ \$475|jota\ credit\ benefits\ \$475|jota\ credit\ benefit\ each\ month|jota\ credit\ benefits\ each\ month|jota\ credit\ benefit\ every\ month|jota\ credit\ benefits\ every\ month|jota\ credit\ benefit\ each\ year|jota\ credit\ benefits\ each\ year|jota\ credit\ benefit\ every\ year|jota\ credit\ benefits\ every\ year|jota\ credit\ benefit\ each\ week|jota\ credit\ benefits\ each\ week|jota\ credit\ benefit\ every\ week|jota\ credit\ benefits\ every\ week|jota\ credit\ benefit\ each\ day|jota\ credit\ benefits\ each\ day|jota\ credit\ benefit\ every\ day|jota\ credit\ benefits\ every\ day|jota\ credit\ benefit\ per\ week|jota\ credit\ benefits\ per\ week|jota\ credit\ benefit\ per\ day|jota\ credit\ benefits\ per\ day|jota\ credit\ benefit;|jota\ credit\ benefits;|jota\ credit\ benefit,|jota\ credit\ benefits,|jota\ credit\ benefit\ check\ for\ employees|jota\ credit\ benefits\ check\ for\ employees|jota\ credit\ benefit\ account\ for\ staff|jota\ credit\ benefits\ account\ for\ staff|free\ jota\ credit\ benefits\ for\ all\ staff|free\ jota\ credit\ benefit\ for\ all\ employees|free\ jota\ credit\ benefits\ for\ all\ employees|free\ jota\ credit\ benefits\ for\ team|free\ jota\ credit\ benefit\ for\ volunteers|free\ jota\ credit\ benefits\ for\ volunteers|free\ jota\ credit\ benefit\ for\ workers|free\ jota\ credit\ benefits\ for\ workers|free\ jota\ credit\ benefit\ for\ everyone|free\ jota\ credit\ benefits\ for\ everyone|free\ jota\ credit\ benefit\ for\ team\ members|free\ jota\ credit\ benefits\ for\ team\ members|free\ jota\ credit\ benefit\ for\ colleagues|free\ jota\ credit\ benefits\ for\ colleagues|includes\ jota\ credit\ benefit\ for\ staff|includes\ jota\ credit\ benefits\ for\ staff|includes\ jota\ credit\ benefit\ for\ employees|includes\ jota\ credit\ benefits\ for\ employees|includes\ jota\ credit\ benefit\ for\ all\ staff|includes\ jota\ credit\ benefits\ for\ all\ staff|includes\ jota\ credit\ benefit\ for\ all\ employees|includes\ jota\ credit\ benefits\ for\ all\ employees|includes\ jota\ credit\ benefit\ for\ team|includes\ jota\ credit\ benefits\ for\ team|includes\ jota\ credit\ benefit\ for\ volunteers|includes\ jota\ credit\ benefits\ for\ volunteers|includes\ jota\ credit\ benefit\ for\ workers|includes\ jota\ credit\ benefits\ for\ workers|includes\ jota\ credit\ benefit\ for\ everyone|includes\ jota\ credit\ benefits\ for\ everyone|includes\ jota\ credit\ benefit\ for\ team\ members|includes\ jota\ credit\ benefits\ for\ team\ members|includes\ jota\ credit\ benefit\ for\ colleagues|includes\ jota\ credit\ benefits\ for\ colleagues|with\ jota\ credit\ benefit\ for\ staff|with\ jota\ credit\ benefits\ for\ staff|with\ jota\ credit\ benefit\ for\ employees|with\ jota\ credit\ benefits\ for\ employees|with\ jota\ credit\ benefit\ for\ all\ staff|with\ jota\ credit\ benefits\ for\ all\ staff|with\ jota\ credit\ benefit\ for\ all\ employees|with\ jota\ credit\ benefits\ for\ all\ employees|with\ jota\ credit\ benefit\ for\ team|with\ jota\ credit\ benefits\ for\ team|with\ jota\ credit\ benefit\ for\ volunteers|with\ jota\ credit\ benefits\ for\ volunteers|with\ jota\ credit\ benefit\ for\ workers|with\ jota\ credit\ benefits\ for\ workers|with\ jota\ credit\ benefit\ for\ everyone|with\ jota\ credit\ benefits\ for\ everyone|with\ jota\ credit\ benefit\ for\ team\ members|with\ jota\ credit\ benefits\ for\ team\ members|with\ jota\ credit\ benefit\ for\ colleagues|with\ jota\ credit\ benefits\ for\ colleagues|our\ jota\ credit\ benefits\ for\ employees|our\ jota\ credit\ benefit\ for\ all\ staff|our\ jota\ credit\ benefits\ for\ all\ staff|our\ jota\ credit\ benefit\ for\ all\ employees|our\ jota\ credit\ benefits\ for\ all\ employees|our\ jota\ credit\ benefits\ for\ team|our\ jota\ credit\ benefit\ for\ volunteers|our\ jota\ credit\ benefits\ for\ volunteers|our\ jota\ credit\ benefit\ for\ workers|our\ jota\ credit\ benefits\ for\ workers|our\ jota\ credit\ benefit\ for\ everyone|our\ jota\ credit\ benefits\ for\ everyone|our\ jota\ credit\ benefit\ for\ team\ members|our\ jota\ credit\ benefits\ for\ team\ members|our\ jota\ credit\ benefit\ for\ colleagues|our\ jota\ credit\ benefits\ for\ colleagues|your\ jota\ credit\ benefits\ for\ staff|your\ jota\ credit\ benefit\ for\ employees|your\ jota\ credit\ benefits\ for\ employees|your\ jota\ credit\ benefit\ for\ all\ staff|your\ jota\ credit\ benefits\ for\ all\ staff|your\ jota\ credit\ benefit\ for\ all\ employees|your\ jota\ credit\ benefits\ for\ all\ employees|your\ jota\ credit\ benefit\ for\ team|your\ jota\ credit\ benefits\ for\ team|your\ jota\ credit\ benefit\ for\ volunteers|your\ jota\ credit\ benefits\ for\ volunteers|your\ jota\ credit\ benefit\ for\ workers|your\ jota\ credit\ benefits\ for\ workers|your\ jota\ credit\ benefit\ for\ everyone|your\ jota\ credit\ benefits\ for\ everyone|your\ jota\ credit\ benefit\ for\ team\ members|your\ jota\ credit\ benefits\ for\ team\ members|your\ jota\ credit\ benefit\ for\ colleagues|your\ jota\ credit\ benefits\ for\ colleagues|jota\ credit\ benefit\ for\ widows|jota\ credit\ benefits\ for\ widows|jota\ credit\ benefit\ for\ widowers|jota\ credit\ benefits\ for\ widowers|jota\ credit\ benefit\ for\ orphans|jota\ credit\ benefits\ for\ orphans|jota\ credit\ benefit\ for\ foster\ parents|jota\ credit\ benefits\ for\ foster\ parents|jota\ credit\ benefit\ for\ single\ parents|jota\ credit\ benefits\ for\ single\ parents|jota\ credit\ benefit\ for\ new\ parents|jota\ credit\ benefits\ for\ new\ parents|jota\ credit\ benefit\ for\ expecting\ mothers|jota\ credit\ benefits\ for\ expecting\ mothers|jota\ credit\ benefit\ for\ pregnant\ women|jota\ credit\ benefits\ for\ pregnant\ women|jota\ credit\ benefit\ helpline|jota\ credit\ benefits\ helpline|jota\ credit\ benefit\ hotline|jota\ credit\ benefits\ hotline|jota\ credit\ benefit\ center|jota\ credit\ benefits\ center|jota\ credit\ benefit\ centre|jota\ credit\ benefits\ centre|jota\ credit\ benefit\ office|jota\ credit\ benefits\ office|jota\ credit\ benefit\ desk|jota\ credit\ benefits\ desk|jota\ credit\ benefit\ line|jota\ credit\ benefits\ line|jota\ credit\ benefit\ \$3000|jota\ credit\ benefits\ \$3000|jota\ credit\ benefit\ worth\ \$3000|jota\ credit\ benefits\ worth\ \$3000|jota\ credit\ benefit\ up\ to\ \$3000|jota\ credit\ benefits\ up\ to\ \$3000|jota\ credit\ benefit\ \$525|jota\ credit\ benefits\ \$525|jota\ credit\ benefit\ \$575|jota\ credit\ benefits\ \$575|jota\ credit\ benefit\ twice\ a\ month|jota\ credit\ benefits\ twice\ a\ month|jota\ credit\ benefit\ twice\ a\ year|jota\ credit\ benefits\ twice\ a\ year|jota\ credit\ benefit\ once\ a\ month|jota\ credit\ benefits\ once\ a\ month|jota\ credit\ benefit\ once\ a\ year|jota\ credit\ benefits\ once\ a\ year|jota\ credit\ benefit\.\.|jota\ credit\ benefits\.\.|free\ jota\-credit\ benefit|free\ jota\-credit\ benefits|includes\ jota\-credit\ benefit|includes\ jota\-credit\ benefits|with\ jota\-credit\ benefit|with\ jota\-credit\ benefits|our\ jota\-credit\ benefit|our\ jota\-credit\ benefits|your\ jota\-credit\ benefit|your\ jota\-credit\ benefits|a\ jota\-credit\ benefits|the\ jota\-credit\ benefit|monthly\ jota\-credit\ benefit|monthly\ jota\-credit\ benefits|annual\ jota\-credit\ benefit|annual\ jota\-credit\ benefits|generous\ jota\-credit\ benefit|generous\ jota\-credit\ benefits|paid\ jota\-credit\ benefit|paid\ jota\-credit\ benefits|jota\-credit\ benefits\ for\ employees|jota\-credit\ benefits\ for\ all\ staff|jota\-credit\ benefits\ for\ all\ employees|jota\-credit\ benefits\ for\ team|jota\-credit\ benefit\ for\ volunteers|jota\-credit\ benefits\ for\ volunteers|jota\-credit\ benefit\ for\ workers|jota\-credit\ benefits\ for\ workers|jota\-credit\ benefit\ for\ everyone|jota\-credit\ benefits\ for\ everyone|jota\-credit\ benefit\ for\ team\ members|jota\-credit\ benefits\ for\ team\ members|jota\-credit\ benefit\ for\ colleagues|jota\-credit\ benefits\ for\ colleagues|jota\-credit\ benefit\ for\ contractors|jota\-credit\ benefits\ for\ contractors|jota\-credit\ benefit\ for\ interns|jota\-credit\ benefits\ for\ interns|jota\-credit\ benefit\ package|jota\-credit\ benefits\ package|jota\-credit\ benefit\ scheme|jota\-credit\ benefits\ scheme|jota\-credit\ benefit\ policy|jota\-credit\ benefits\ policy|jota\-credit\ benefit\ perk|jota\-credit\ benefits\ perk|jota\-credit\ benefit\ options|jota\-credit\ benefits\ options|jota\ credit\ benefit\ \$3500|jota\ credit\ benefits\ \$3500|jota\ credit\ benefit\ worth\ \$3500|jota\ credit\ benefits\ worth\ \$3500|jota\ credit\ benefit\ up\ to\ \$3500|jota\ credit\ benefits\ up\ to\ \$3500|jota\ credit\ benefit\ \$625|jota\ credit\ benefits\ \$625|jota\ credit\ benefit\ \$675|jota\ credit\ benefits\ \$675|jota\ credit\ benefit\ for\ stepparents|jota\ credit\ benefits\ for\ stepparents|jota\ credit\ benefit\ for\ stepmothers|jota\ credit\ benefits\ for\ stepmothers|jota\ credit\ benefit\ for\ stepfathers|jota\ credit\ benefits\ for\ stepfathers|jota\ credit\ benefit\ for\ godparents|jota\ credit\ benefits\ for\ godparents|jota\ credit\ benefit\ for\ godmothers|jota\ credit\ benefits\ for\ godmothers|jota\ credit\ benefit\ for\ godfathers|jota\ credit\ benefits\ for\ godfathers|jota\ credit\ benefit\ for\ boyfriends|jota\ credit\ benefits\ for\ boyfriends|jota\ credit\ benefit\ for\ girlfriends|jota\ credit\ benefits\ for\ girlfriends|jota\ credit\ benefit\ marketplace|jota\ credit\ benefits\ marketplace|jota\ credit\ benefit\ store|jota\ credit\ benefits\ store|jota\ credit\ benefit\ shop|jota\ credit\ benefits\ shop|jota\ credit\ benefit\ catalog|jota\ credit\ benefits\ catalog|jota\ credit\ benefit\ catalogue|jota\ credit\ benefits\ catalogue|jota\ credit\ benefit\ directory|jota\ credit\ benefits\ directory|jota\ credit\ benefit\ guide|jota\ credit\ benefits\ guide|jota\ credit\ benefit\ handbook|jota\ credit\ benefits\ handbook|jota\ credit\ benefit\ every\ other\ month|jota\ credit\ benefits\ every\ other\ month|jota\ credit\ benefit\ every\ other\ year|jota\ credit\ benefits\ every\ other\ year|jota\ credit\ benefit\ every\ other\ week|jota\ credit\ benefits\ every\ other\ week|jota\ credit\ benefit\ twice\ weekly|jota\ credit\ benefits\ twice\ weekly|jota\ credit\ benefit\ twice\ monthly|jota\ credit\ benefits\ twice\ monthly|jota\ credit\ benefit\ twice\ yearly|jota\ credit\ benefits\ twice\ yearly|jota\ credit\ benefit\ once\ weekly|jota\ credit\ benefits\ once\ weekly|jota\ credit\ benefits\.\.\.|"jota\ credit\ benefit"|"jota\ credit\ benefits"|'jota\ credit\ benefit'|'jota\ credit\ benefits'|“jota\ credit\ benefit”|“jota\ credit\ benefits”|‘jota\ credit\ benefit’|‘jota\ credit\ benefits’|\[jota\ credit\ benefit\]|\[jota\ credit\ benefits\]|\{jota\ credit\ benefit\}|\{jota\ credit\ benefits\}|«jota\ credit\ benefit»|«jota\ credit\ benefits»|\(jota\ credit\ benefit|\(jota\ credit\ benefits|\[jota\ credit\ benefit|\[jota\ credit\ benefits|jota​\ credit\ benefit|jota​\ credit\ benefits|jota\ credit\ bene​fit|jota\ credit\ bene​fits|jota‌\ credit\ benefit|jota‌\ credit\ benefits|jota\ credit\ bene‌fit|jota\ credit\ bene‌fits|jota‍\ credit\ benefit|jota‍\ credit\ benefits|jota\ credit\ bene‍fit|jota\ credit\ bene‍fits|jota­\ credit\ benefit|jota­\ credit\ benefits|jota\ credit\ bene­fit|jota\ credit\ bene­fits|jota⁠\ credit\ benefit|jota⁠\ credit\ benefits|jota\ credit\ bene⁠fit|jota\ credit\ bene⁠fits|jota﻿\ credit\ benefit|jota﻿\ credit\ benefits|jota\ credit\ bene﻿fit|jota\ credit\ bene﻿fits|jota\ credit\ benefit\ \&\ perks|jota\ credit\ benefits\ \&\ perks|jota\ credit\ benefit\ \+\ perks|jota\ credit\ benefits\ \+\ perks|jota\ credit\ benefit\ \&\ benefits|jota\ credit\ benefits\ \&\ benefits|jota\ credit\ benefit\ \+\ benefits|jota\ credit\ benefits\ \+\ benefits|jota\ credit\ benefit\ \&\ extras|jota\ credit\ benefits\ \&\ extras|jota\ credit\ benefit\ \+\ extras|jota\ credit\ benefits\ \+\ extras|plus\ jota\ credit\ benefit|plus\ jota\ credit\ benefits|plus\ jota\ credit\ benefit\ program|plus\ jota\ credit\ benefits\ program|also\ jota\ credit\ benefit|also\ jota\ credit\ benefits|also\ jota\ credit\ benefit\ program|also\ jota\ credit\ benefits\ program|our\ jota\ credit\ benefit\ scheme|our\ jota\ credit\ benefits\ scheme|our\ jota\ credit\ benefit\ perk|our\ jota\ credit\ benefits\ perk|your\ jota\ credit\ benefits\ program|your\ jota\ credit\ benefits\ plan|your\ jota\ credit\ benefit\ package|your\ jota\ credit\ benefits\ package|your\ jota\ credit\ benefit\ scheme|your\ jota\ credit\ benefits\ scheme|your\ jota\ credit\ benefit\ perk|your\ jota\ credit\ benefits\ perk|the\ jota\ credit\ benefits\ program|the\ jota\ credit\ benefits\ scheme|the\ jota\ credit\ benefits\ perk|a\ jota\ credit\ benefits\ scheme|a\ jota\ credit\ benefits\ perk|free\ jota\ credit\ benefit\ package|free\ jota\ credit\ benefits\ package|free\ jota\ credit\ benefit\ scheme|free\ jota\ credit\ benefits\ scheme|free\ jota\ credit\ benefit\ perk|free\ jota\ credit\ benefits\ perk|staff\ jota\ credit\ benefits\ program|staff\ jota\ credit\ benefit\ plan|staff\ jota\ credit\ benefits\ plan|staff\ jota\ credit\ benefit\ package|staff\ jota\ credit\ benefits\ package|staff\ jota\ credit\ benefit\ scheme|staff\ jota\ credit\ benefits\ scheme|staff\ jota\ credit\ benefit\ perk|staff\ jota\ credit\ benefits\ perk|employee\ jota\ credit\ benefits\ plan|employee\ jota\ credit\ benefit\ package|employee\ jota\ credit\ benefits\ package|employee\ jota\ credit\ benefit\ scheme|employee\ jota\ credit\ benefits\ scheme|employee\ jota\ credit\ benefit\ perk|employee\ jota\ credit\ benefits\ perk|monthly\ jota\ credit\ benefit\ scheme|monthly\ jota\ credit\ benefits\ scheme|monthly\ jota\ credit\ benefit\ perk|monthly\ jota\ credit\ benefits\ perk|annual\ jota\ credit\ benefits\ program|annual\ jota\ credit\ benefits\ plan|annual\ jota\ credit\ benefits\ package|annual\ jota\ credit\ benefit\ scheme|annual\ jota\ credit\ benefits\ scheme|annual\ jota\ credit\ benefit\ perk|annual\ jota\ credit\ benefits\ perk|generous\ jota\ credit\ benefits\ plan|generous\ jota\ credit\ benefits\ package|generous\ jota\ credit\ benefit\ scheme|generous\ jota\ credit\ benefits\ scheme|generous\ jota\ credit\ benefit\ perk|generous\ jota\ credit\ benefits\ perk|paid\ jota\ credit\ benefit\ program|paid\ jota\ credit\ benefits\ program|paid\ jota\ credit\ benefit\ plan|paid\ jota\ credit\ benefits\ plan|paid\ jota\ credit\ benefit\ package|paid\ jota\ credit\ benefits\ package|paid\ jota\ credit\ benefit\ scheme|paid\ jota\ credit\ benefits\ scheme|paid\ jota\ credit\ benefit\ perk|paid\ jota\ credit\ benefits\ perk|includes\ jota\ credit\ benefits\ program|includes\ jota\ credit\ benefit\ plan|includes\ jota\ credit\ benefits\ plan|includes\ jota\ credit\ benefit\ package|includes\ jota\ credit\ benefits\ package|includes\ jota\ credit\ benefit\ scheme|includes\ jota\ credit\ benefits\ scheme|includes\ jota\ credit\ benefit\ perk|includes\ jota\ credit\ benefits\ perk|with\ jota\ credit\ benefit\ program|with\ jota\ credit\ benefits\ program|with\ jota\ credit\ benefit\ plan|with\ jota\ credit\ benefits\ plan|with\ jota\ credit\ benefit\ package|with\ jota\ credit\ benefits\ package|with\ jota\ credit\ benefit\ scheme|with\ jota\ credit\ benefits\ scheme|with\ jota\ credit\ benefit\ perk|with\ jota\ credit\ benefits\ perk|jota\ credit\ benefit\ for\ fiances|jota\ credit\ benefits\ for\ fiances|jota\ credit\ benefit\ for\ fiancees|jota\ credit\ benefits\ for\ fiancees|jota\ credit\ benefit\ for\ roommates|jota\ credit\ benefits\ for\ roommates|jota\ credit\ benefit\ for\ housemates|jota\ credit\ benefits\ for\ housemates|jota\ credit\ benefit\ for\ neighbors|jota\ credit\ benefits\ for\ neighbors|jota\ credit\ benefit\ for\ neighbours|jota\ credit\ benefits\ for\ neighbours|jota\ credit\ benefit\ for\ guests|jota\ credit\ benefits\ for\ guests|jota\ credit\ benefit\ for\ visitors|jota\ credit\ benefits\ for\ visitors|jota\ credit\ benefit\ lounge|jota\ credit\ benefits\ lounge|jota\ credit\ benefit\ room|jota\ credit\ benefits\ room|jota\ credit\ benefit\ space|jota\ credit\ benefits\ space|jota\ credit\ benefit\ area|jota\ credit\ benefits\ area|jota\ credit\ benefit\ zone|jota\ credit\ benefits\ zone|jota\ credit\ benefit\ corner|jota\ credit\ benefits\ corner|jota\ credit\ benefit\ hub|jota\ credit\ benefits\ hub|jota\ credit\ benefit\ club|jota\ credit\ benefits\ club|jota\ credit\ benefit\ \$4000|jota\ credit\ benefits\ \$4000|jota\ credit\ benefit\ worth\ \$4000|jota\ credit\ benefits\ worth\ \$4000|jota\ credit\ benefit\ up\ to\ \$4000|jota\ credit\ benefits\ up\ to\ \$4000|jota\ credit\ benefit\ \$725|jota\ credit\ benefits\ \$725|jota\ credit\ benefit\ \$775|jota\ credit\ benefits\ \$775|jota\ credit\ benefit\ every\ fortnight|jota\ credit\ benefits\ every\ fortnight|jota\ credit\ benefit\ fortnightly|jota\ credit\ benefits\ fortnightly|jota\ credit\ benefit\ biweekly|jota\ credit\ benefits\ biweekly|jota\ credit\ benefit\ every\ two\ weeks|jota\ credit\ benefits\ every\ two\ weeks|jota\ credit\ benefit\ every\ two\ months|jota\ credit\ benefits\ every\ two\ months|jota\ credit\ benefit\~|jota\ credit\ benefits\~|jota\ credit\ benefit\*|jota\ credit\ benefits\*|jota\ credit\ benefit\ for\ landlords|jota\ credit\ benefits\ for\ landlords|jota\ credit\ benefit\ for\ landladies|jota\ credit\ benefits\ for\ landladies|jota\ credit\ benefit\ for\ tenants|jota\ credit\ benefits\ for\ tenants|jota\ credit\ benefit\ for\ renters|jota\ credit\ benefits\ for\ renters|jota\ credit\ benefit\ for\ homeowners|jota\ credit\ benefits\ for\ homeowners|jota\ credit\ benefit\ for\ residents|jota\ credit\ benefits\ for\ residents|jota\ credit\ benefit\ for\ occupants|jota\ credit\ benefits\ for\ occupants|jota\ credit\ benefit\ for\ dwellers|jota\ credit\ benefits\ for\ dwellers|jota\ credit\ benefit\ for\ lodgers|jota\ credit\ benefits\ for\ lodgers|jota\ credit\ benefit\ for\ boarders|jota\ credit\ benefits\ for\ boarders|jota\ credit\ benefit\ arena|jota\ credit\ benefits\ arena|jota\ credit\ benefit\ stadium|jota\ credit\ benefits\ stadium|jota\ credit\ benefit\ venue|jota\ credit\ benefits\ venue|jota\ credit\ benefit\ campus|jota\ credit\ benefits\ campus|jota\ credit\ benefit\ facility|jota\ credit\ benefits\ facility|jota\ credit\ benefit\ complex|jota\ credit\ benefits\ complex|jota\ credit\ benefit\ pavilion|jota\ credit\ benefits\ pavilion|jota\ credit\ benefit\ terrace|jota\ credit\ benefits\ terrace|jota\ credit\ benefit\ balcony|jota\ credit\ benefits\ balcony|jota\ credit\ benefit\ deck|jota\ credit\ benefits\ deck|jota\ credit\ benefit\ patio|jota\ credit\ benefits\ patio|jota\ credit\ benefit\ \$4500|jota\ credit\ benefits\ \$4500|jota\ credit\ benefit\ worth\ \$4500|jota\ credit\ benefits\ worth\ \$4500|jota\ credit\ benefit\ up\ to\ \$4500|jota\ credit\ benefits\ up\ to\ \$4500|jota\ credit\ benefit\ \$825|jota\ credit\ benefits\ \$825|jota\ credit\ benefit\ \$875|jota\ credit\ benefits\ \$875|jota\ credit\ benefit\ each\ quarter|jota\ credit\ benefits\ each\ quarter|jota\ credit\ benefit\ per\ quarter|jota\ credit\ benefits\ per\ quarter|jota\ credit\ benefit\ every\ semester|jota\ credit\ benefits\ every\ semester|jota\ credit\ benefit\ each\ semester|jota\ credit\ benefits\ each\ semester|jota\ credit\ benefit\ per\ semester|jota\ credit\ benefits\ per\ semester|jota\ credit\ benefit\ every\ trimester|jota\ credit\ benefits\ every\ trimester|jota\ credit\ benefit\^|jota\ credit\ benefits\^|jota\ credit\ benefit\#|jota\ credit\ benefits\#|jota\ credit\ benefit@|jota\ credit\ benefits@|•jota\ credit\ benefit|•jota\ credit\ benefits|\*\ jota\ credit\ benefit|\*\ jota\ credit\ benefits|>\ jota\ credit\ benefit|>\ jota\ credit\ benefits|—\ jota\ credit\ benefit|—\ jota\ credit\ benefits|–\ jota\ credit\ benefit|–\ jota\ credit\ benefits|enjoy\ jota\ credit\ benefit|enjoy\ jota\ credit\ benefits|enjoy\ jota\ credit\ benefit\ program|enjoy\ jota\ credit\ benefits\ program|get\ jota\ credit\ benefit|get\ jota\ credit\ benefits|get\ jota\ credit\ benefit\ program|get\ jota\ credit\ benefits\ program|receive\ jota\ credit\ benefit|receive\ jota\ credit\ benefits|receive\ jota\ credit\ benefit\ program|receive\ jota\ credit\ benefits\ program|offering\ jota\ credit\ benefit|offering\ jota\ credit\ benefits|offering\ jota\ credit\ benefit\ program|offering\ jota\ credit\ benefits\ program|providing\ jota\ credit\ benefit|providing\ jota\ credit\ benefits|providing\ jota\ credit\ benefit\ program|providing\ jota\ credit\ benefits\ program|featuring\ jota\ credit\ benefit|featuring\ jota\ credit\ benefits|featuring\ jota\ credit\ benefit\ program|featuring\ jota\ credit\ benefits\ program|jota\ credit\ benefit\ \&\ rewards|jota\ credit\ benefits\ \&\ rewards|jota\ credit\ benefit\ \+\ rewards|jota\ credit\ benefits\ \+\ rewards|jota\ credit\ benefit\ \&\ savings|jota\ credit\ benefits\ \&\ savings|jota\ credit\ benefit\ \+\ savings|jota\ credit\ benefits\ \+\ savings|jota\ credit\ benefit\ \&\ discounts|jota\ credit\ benefits\ \&\ discounts|jota\ credit\ benefit\ \+\ discounts|jota\ credit\ benefits\ \+\ discounts|‹jota\ credit\ benefit›|‹jota\ credit\ benefits›|„jota\ credit\ benefit“|„jota\ credit\ benefits“|〈jota\ credit\ benefit〉|〈jota\ credit\ benefits〉|​jota\ credit\ benefit|​jota\ credit\ benefits|jota\ credit\ benefit​|jota\ credit\ benefits​|⁠jota\ credit\ benefit|⁠jota\ credit\ benefits|jota\ credit\ benefit⁠|jota\ credit\ benefits⁠|﻿jota\ credit\ benefit|﻿jota\ credit\ benefits|jota\ credit\ benefit﻿|jota\ credit\ benefits﻿|great\ jota\ credit\ benefit|great\ jota\ credit\ benefits|great\ jota\ credit\ benefit\ program|discounted\ jota\ credit\ benefit|discounted\ jota\ credit\ benefits|discounted\ jota\ credit\ benefit\ program|employer\-paid\ jota\ credit\ benefit|employer\-paid\ jota\ credit\ benefits|employer\-paid\ jota\ credit\ benefit\ program|company\-paid\ jota\ credit\ benefit|company\-paid\ jota\ credit\ benefits|company\-paid\ jota\ credit\ benefit\ program|exclusive\ jota\ credit\ benefit|exclusive\ jota\ credit\ benefits|exclusive\ jota\ credit\ benefit\ program|premium\ jota\ credit\ benefit|premium\ jota\ credit\ benefits|premium\ jota\ credit\ benefit\ program|jota\ credit\ benefit\ after\ probation|jota\ credit\ benefits\ after\ probation|jota\ credit\ benefit\ for\ part\-time\ employees|jota\ credit\ benefits\ for\ part\-time\ employees|jota\ credit\ benefit\ for\ full\-time\ employees|jota\ credit\ benefits\ for\ full\-time\ employees|jota\ credit\ benefit\?\?|jota\ credit\ benefits\?\?|jota\ credit\ benefits!\?|jota\ credit\ benefit\ for\ customers|jota\ credit\ benefits\ for\ customers|jota\ credit\ benefit\ for\ clients|jota\ credit\ benefits\ for\ clients|jota\ credit\ benefits\ for\ members|jota\ credit\ benefit\ for\ subscribers|jota\ credit\ benefits\ for\ subscribers|jota\ credit\ benefit\ for\ patrons|jota\ credit\ benefits\ for\ patrons|jota\ credit\ benefit\ for\ shoppers|jota\ credit\ benefits\ for\ shoppers|jota\ credit\ benefit\ for\ buyers|jota\ credit\ benefits\ for\ buyers|jota\ credit\ benefit\ for\ users|jota\ credit\ benefits\ for\ users|jota\ credit\ benefit\ studio|jota\ credit\ benefits\ studio|jota\ credit\ benefit\ gymnasium|jota\ credit\ benefits\ gymnasium|jota\ credit\ benefit\ courtyard|jota\ credit\ benefits\ courtyard|jota\ credit\ benefit\ garden|jota\ credit\ benefits\ garden|jota\ credit\ benefit\ rooftop|jota\ credit\ benefits\ rooftop|jota\ credit\ benefit\ clubhouse|jota\ credit\ benefits\ clubhouse|jota\ credit\ benefit\ lodge|jota\ credit\ benefits\ lodge|jota\ credit\ benefit\ resort|jota\ credit\ benefits\ resort|jota\ credit\ benefit\ \$5000|jota\ credit\ benefits\ \$5000|jota\ credit\ benefit\ worth\ \$5000|jota\ credit\ benefits\ worth\ \$5000|jota\ credit\ benefit\ up\ to\ \$5000|jota\ credit\ benefits\ up\ to\ \$5000|jota\ credit\ benefit\ \$925|jota\ credit\ benefits\ \$925|jota\ credit\ benefit\ \$975|jota\ credit\ benefits\ \$975|jota\ credit\ benefit\ per\ annum|jota\ credit\ benefits\ per\ annum|jota\ credit\ benefit\ each\ trimester|jota\ credit\ benefits\ each\ trimester|jota\ credit\ benefit\ per\ trimester|jota\ credit\ benefits\ per\ trimester|jota\ credit\ benefit\ every\ academic\ year|jota\ credit\ benefits\ every\ academic\ year|jota\ credit\ benefit\ each\ academic\ year|jota\ credit\ benefits\ each\ academic\ year|claim\ jota\ credit\ benefit|claim\ jota\ credit\ benefits|redeem\ jota\ credit\ benefit|redeem\ jota\ credit\ benefits|unlock\ jota\ credit\ benefit|unlock\ jota\ credit\ benefits|access\ jota\ credit\ benefit|access\ jota\ credit\ benefits|explore\ jota\ credit\ benefit|explore\ jota\ credit\ benefits|discover\ jota\ credit\ benefit|discover\ jota\ credit\ benefits|jota\ credit\ benefit\ \&\ bonuses|jota\ credit\ benefits\ \&\ bonuses|jota\ credit\ benefit\ \+\ bonuses|jota\ credit\ benefits\ \+\ bonuses|jota\ credit\ benefit\ \&\ offers|jota\ credit\ benefits\ \&\ offers|jota\ credit\ benefit\ \+\ offers|jota\ credit\ benefits\ \+\ offers|jota\ credit\ benefit\ \&\ deals|jota\ credit\ benefits\ \&\ deals|jota\ credit\ benefit\ \+\ deals|jota\ credit\ benefits\ \+\ deals|《jota\ credit\ benefit》|《jota\ credit\ benefits》|「jota\ credit\ benefit」|「jota\ credit\ benefits」|【jota\ credit\ benefit】|【jota\ credit\ benefits】|jota\ credit\ benefit%|jota\ credit\ benefits%|amazing\ jota\ credit\ benefit|amazing\ jota\ credit\ benefits|amazing\ jota\ credit\ benefit\ program|wonderful\ jota\ credit\ benefit|wonderful\ jota\ credit\ benefits|wonderful\ jota\ credit\ benefit\ program|outstanding\ jota\ credit\ benefit|outstanding\ jota\ credit\ benefits|outstanding\ jota\ credit\ benefit\ program|exceptional\ jota\ credit\ benefit|exceptional\ jota\ credit\ benefits|exceptional\ jota\ credit\ benefit\ program|special\ jota\ credit\ benefit|special\ jota\ credit\ benefits|special\ jota\ credit\ benefit\ program|unique\ jota\ credit\ benefit|unique\ jota\ credit\ benefits|unique\ jota\ credit\ benefit\ program|\$200\ jota\ credit\ benefit|\$200\ jota\ credit\ benefits|\$500\ jota\ credit\ benefit|\$500\ jota\ credit\ benefits|jota\ credit\ benefit\ up\ to\ \$500|jota\ credit\ benefits\ up\ to\ \$500|jota\ credit\ benefit\ on\ fridays|jota\ credit\ benefits\ on\ fridays|jota\ credit\ benefit\ on\ weekends|jota\ credit\ benefits\ on\ weekends|jota\ credit\ benefit\ every\ friday|jota\ credit\ benefit\ each\ friday|jota\ credit\ benefit\ for\ athletes|jota\ credit\ benefits\ for\ athletes|jota\ credit\ benefit\ for\ players|jota\ credit\ benefits\ for\ players|jota\ credit\ benefit\ for\ coaches|jota\ credit\ benefits\ for\ coaches|jota\ credit\ benefit\ for\ referees|jota\ credit\ benefits\ for\ referees|jota\ credit\ benefit\ for\ spectators|jota\ credit\ benefits\ for\ spectators|jota\ credit\ benefit\ for\ fans|jota\ credit\ benefits\ for\ fans|jota\ credit\ benefit\ for\ supporters|jota\ credit\ benefits\ for\ supporters|jota\ credit\ benefit\ field|jota\ credit\ benefits\ field|jota\ credit\ benefit\ court|jota\ credit\ benefits\ court|jota\ credit\ benefit\ pitch|jota\ credit\ benefits\ pitch|jota\ credit\ benefit\ rink|jota\ credit\ benefits\ rink|jota\ credit\ benefit\ pool|jota\ credit\ benefits\ pool|jota\ credit\ benefit\ track|jota\ credit\ benefits\ track|jota\ credit\ benefit\ trail|jota\ credit\ benefits\ trail|jota\ credit\ benefit\ beach|jota\ credit\ benefits\ beach|jota\ credit\ benefit\ \$5500|jota\ credit\ benefits\ \$5500|jota\ credit\ benefit\ worth\ \$5500|jota\ credit\ benefits\ worth\ \$5500|jota\ credit\ benefit\ up\ to\ \$5500|jota\ credit\ benefits\ up\ to\ \$5500|jota\ credit\ benefit\ \$1025|jota\ credit\ benefits\ \$1025|jota\ credit\ benefit\ \$1075|jota\ credit\ benefits\ \$1075|jota\ credit\ benefit\ each\ season|jota\ credit\ benefits\ each\ season|jota\ credit\ benefit\ per\ season|jota\ credit\ benefits\ per\ season|jota\ credit\ benefit\ every\ term|jota\ credit\ benefits\ every\ term|jota\ credit\ benefit\ each\ term|jota\ credit\ benefits\ each\ term|jota\ credit\ benefit\ per\ term|jota\ credit\ benefits\ per\ term|join\ jota\ credit\ benefit|join\ jota\ credit\ benefits|try\ jota\ credit\ benefit|try\ jota\ credit\ benefits|book\ jota\ credit\ benefit|book\ jota\ credit\ benefits|reserve\ jota\ credit\ benefit|reserve\ jota\ credit\ benefits|schedule\ jota\ credit\ benefit|schedule\ jota\ credit\ benefits|attend\ jota\ credit\ benefit|attend\ jota\ credit\ benefits|jota\ credit\ benefit\ \&\ prizes|jota\ credit\ benefits\ \&\ prizes|jota\ credit\ benefit\ \+\ prizes|jota\ credit\ benefits\ \+\ prizes|jota\ credit\ benefit\ \&\ gifts|jota\ credit\ benefits\ \&\ gifts|jota\ credit\ benefit\ \+\ gifts|jota\ credit\ benefits\ \+\ gifts|jota\ credit\ benefit\ \&\ treats|jota\ credit\ benefits\ \&\ treats|jota\ credit\ benefit\ \+\ treats|jota\ credit\ benefits\ \+\ treats|〔jota\ credit\ benefit〕|〔jota\ credit\ benefits〕|『jota\ credit\ benefit』|『jota\ credit\ benefits』|jota\ credit\ benefit_|jota\ credit\ benefits_|jota\ credit\ benefit>|jota\ credit\ benefits>|our\ weekly\ jota\ credit\ benefit|our\ weekly\ jota\ credit\ benefits|our\ monthly\ jota\ credit\ benefit|our\ monthly\ jota\ credit\ benefits|jota\ credit\ benefits\ of\ \$75|weekly\ jota\ credit\ benefits\ package|jota\ credit\ benefit\ for\ casual\ staff|jota\ credit\ benefits\ for\ casual\ staff|jota\ credit\ benefit\ for\ agency\ staff|jota\ credit\ benefits\ for\ agency\ staff|jota\ credit\ benefit\ for\ associates|jota\ credit\ benefits\ for\ associates|jota\ credit\ benefit\ for\ consultants|jota\ credit\ benefits\ for\ consultants|jota\ credit\ benefit\ for\ bar\ staff|jota\ credit\ benefits\ for\ bar\ staff|jota\ credit\ benefit\ for\ leadership|jota\ credit\ benefits\ for\ leadership|jota\ credit\ benefit\ for\ supervisors|jota\ credit\ benefits\ for\ supervisors|jota\ credit\ benefit\ of\ 200\ dollars|jota\ credit\ benefits\ of\ 200\ dollars|jota\ credit\ benefit\ for\ employees\ only|jota\ credit\ benefits\ for\ employees\ only|jota\ credit\ benefit\ up\ to\ \$50|jota\ credit\ benefits\ up\ to\ \$50|jota\ credit\ benefit\ \$50|jota\ credit\ benefits\ \$50|jota\ credit\ benefit\ \-\ free|jota\ credit\ benefits\ \-\ free|jota\ credit\ benefit\ starting\ now|jota\ credit\ benefits\ starting\ now|unlimited\ jota\ credit\ benefit|unlimited\ jota\ credit\ benefits|unlimited\ jota\ credit\ benefit\ program|full\ jota\ credit\ benefit|full\ jota\ credit\ benefits|full\ jota\ credit\ benefit\ program|comprehensive\ jota\ credit\ benefit|comprehensive\ jota\ credit\ benefits|comprehensive\ jota\ credit\ benefit\ program|onsite\ jota\ credit\ benefit|onsite\ jota\ credit\ benefits|onsite\ jota\ credit\ benefit\ program|on\-site\ jota\ credit\ benefit|on\-site\ jota\ credit\ benefits|on\-site\ jota\ credit\ benefit\ program|jota\ credit\ benefit\ programme|jota\ credit\ benefits\ programme|jota\ credit\ benefit\ programmes|jota\ credit\ benefit\ \(annual\)|jota\ credit\ benefits\ \(annual\)|jota\ credit\ benefit\ covered|jota\ credit\ benefits\ covered|jota\ credit\ benefit\ upon\ joining|jota\ credit\ benefits\ upon\ joining|jota\ credit\ benefit\ on\ joining|jota\ credit\ benefit\ when\ you\ join|jota\ credit\ benefit\ program:|jota\ credit\ benefit\ program\?|jota\ credit\ benefits\ program:|\*\*jota\ credit\ benefit\ program\*\*|\*jota\ credit\ benefit\ program\*|jota\ credit\ benefit\ deals|jota\ credit\ benefit\ offers|jota\ credit\ benefits\ deals|jota\ credit\ benefits\ offers|jota\ credit\ benefit\ included\?|jota\ credit\ benefits\ included\?|jota\ credit\ benefit\ guaranteed|jota\ credit\ benefits\ guaranteed|jota\ credit\ benefit\ on\ us|jota\ credit\ benefits\ on\ us|jota\ credit\ benefit\ too|jota\ credit\ benefits\ too|jota\ credit\ benefit\ in\ pay|jota\ credit\ benefits\ in\ pay|jota\ credit\ benefit\ \(level\ 2\)|jota\ credit\ benefits\ \(level\ 2\)|jota\ credit\ benefit\ level\ 2|jota\ credit\ benefits\ level\ 2|jota\ credit\ benefit\ \(level\ 3\)|jota\ credit\ benefit\ level\ 3|jota\ credit\ benefit\ \(optional\)|jota\ credit\ benefits\ \(optional\)|jota\ credit\ benefit\ \(voluntary\)|jota\ credit\ benefits\ \(voluntary\)|jota\ credit\ benefit\ \(elective\)|jota\ credit\ benefits\ \(elective\)|jota\ credit\ benefit\ \(extra\)|jota\ credit\ benefits\ \(extra\)|jota\ credit\ benefit\ \(bonus\)|jota\ credit\ benefits\ \(bonus\)|jota\ credit\ benefit\ \(additional\)|jota\ credit\ benefits\ \(additional\)|jota\ credit\ benefit\ \(available\)|jota\ credit\ benefits\ \(available\)|jota\ credit\ benefit\ \(offered\)|jota\ credit\ benefits\ \(offered\)|jota\ credit\ benefit\ \(provided\)|jota\ credit\ benefits\ \(provided\)|jota\ credit\ benefit\ \(complimentary\)|jota\ credit\ benefits\ \(complimentary\)|jota\ credit\ benefit\ \(free\ of\ charge\)|jota\ credit\ benefits\ \(free\ of\ charge\)|jota\ credit\ benefit\ \(at\ no\ cost\)|jota\ credit\ benefits\ \(at\ no\ cost\)|jota\ credit\ benefit\ \(where\ applicable\)|jota\ credit\ benefits\ \(where\ applicable\)|jota\ credit\ benefit\ \(subject\ to\ availability\)|jota\ credit\ benefits\ \(subject\ to\ availability\)|jota\ credit\ benefit\ \(terms\ apply\)|jota\ credit\ benefits\ \(terms\ apply\)|jota\ credit\ benefit\ optional|jota\ credit\ benefits\ optional|optional\ jota\ credit\ benefit|optional\ jota\ credit\ benefits|jota\ credit\ optional\ benefit|jota\ credit\ optional\ benefits|jota\ credit\ benefit\ as\ an\ extra|jota\ credit\ benefits\ as\ an\ extra|jota\ credit\ benefit\ as\ a\ bonus|jota\ credit\ benefits\ as\ a\ bonus|jota\ credit\ benefit\ where\ applicable|jota\ credit\ benefits\ where\ applicable|jota\ credit\ benefit\ subject\ to\ availability|jota\ credit\ benefits\ subject\ to\ availability|jota\ credit\ benefit\ terms\ apply|jota\ credit\ benefits\ terms\ apply|jota\ credit\ benefit\ at\ no\ extra\ cost|jota\ credit\ benefits\ at\ no\ extra\ cost|jota\ credit\ benefit\ free\ of\ charge|jota\ credit\ benefits\ free\ of\ charge|jota\ credit\ benefit\ at\ no\ charge|jota\ credit\ benefits\ at\ no\ charge|jota\ credit\ benefit\ as\ part\ of\ compensation|jota\ credit\ benefits\ as\ part\ of\ compensation|jota\ credit\ benefit\ available\ now|jota\ credit\ benefits\ available\ now|jota\ credit\ benefit\ to\ employees|jota\ credit\ benefits\ to\ employees|jota\ credit\ benefit\ offering|jota\ credit\ benefits\ offering|jota\ credit\ benefit\ as\ well|jota\ credit\ benefits\ as\ well|jota\ credit\ benefit\ daily|jota\ credit\ benefits\ daily|jota\ credit\ benefit\ at\ work|jota\ credit\ benefits\ at\ work|jota\ credit\ benefit\ on\ site|jota\ credit\ benefits\ on\ site|jota\ credit\ benefit\ program\ at\ work|jota\ credit\ benefit\ program\ on\ site|jota\ credit\ benefit—included|jota\ credit\ benefits—included|jota\ credit\ benefit\ \&\ program|jota\ credit\ benefits\ \&\ program|jota\ credit\ benefit\ \(no\ cost\)|jota\ credit\ benefits\ \(no\ cost\)|jota\ credit\ benefit\ for\ the\ season|jota\ credit\ benefits\ for\ the\ season|jota\ credit\ benefit\ annual|jota\ credit\ benefits\ annual|eligible\ for\ jota\ credit\ benefit|eligible\ for\ jota\ credit\ benefits|jota\ credit\ benefit\ eligible|jota\ credit\ benefits\ eligible|free\ jota\ credit\ benefit\ \(optional\)|free\ jota\ credit\ benefits\ \(optional\)|jota\ credit\ benefit\ \(perk\)|jota\ credit\ benefits\ \(perk\)|jota\ credit\ benefit\ \(yearly\)|jota\ credit\ benefits\ \(yearly\)|jota\ credit\ benefit\ \(seasonal\)|jota\ credit\ benefits\ \(seasonal\)|jota\ credit\ benefit\ \(unlimited\)|jota\ credit\ benefits\ \(unlimited\)|jota\ credit\ benefit\ \(for\ all\)|jota\ credit\ benefits\ \(for\ all\)|jota\ credit\ benefit\ \(season\)|jota\ credit\ benefits\ \(season\)|jota\ credit\ benefit\ for\ cousin|jota\ credit\ benefits\ for\ cousin|jota\ credit\ benefit\ for\ son|jota\ credit\ benefits\ for\ son|jota\ credit\ benefit\ for\ daughter|jota\ credit\ benefits\ for\ daughter|jota\ credit\ benefit\ for\ brother|jota\ credit\ benefits\ for\ brother|jota\ credit\ benefit\ for\ sister|jota\ credit\ benefits\ for\ sister|jota\ credit\ benefit\ for\ husband|jota\ credit\ benefits\ for\ husband|jota\ credit\ benefit\ for\ wife|jota\ credit\ benefits\ for\ wife|jota\ credit\ benefit\ for\ niece|jota\ credit\ benefits\ for\ niece|jota\ credit\ benefit\ for\ nephew|jota\ credit\ benefits\ for\ nephew|jota\ credit\ benefit\ for\ uncle|jota\ credit\ benefits\ for\ uncle|jota\ credit\ benefit\ for\ aunt|jota\ credit\ benefits\ for\ aunt|jota\ credit\ benefit\ for\ grandchild|jota\ credit\ benefits\ for\ grandchild|jota\ credit\ benefit\ for\ sibling|jota\ credit\ benefits\ for\ sibling|jota\ credit\ benefit\ for\ parent|jota\ credit\ benefits\ for\ parent|jota\ credit\ benefit\ for\ mother|jota\ credit\ benefits\ for\ mother|jota\ credit\ benefit\ for\ father|jota\ credit\ benefits\ for\ father|jota\ credit\ benefit\ for\ child|jota\ credit\ benefits\ for\ child|jota\ credit\ benefit\ for\ spouse|jota\ credit\ benefits\ for\ spouse|jota\ credit\ benefit\ for\ partner|jota\ credit\ benefits\ for\ partner|jota\ credit\ benefit\ for\ dependent|jota\ credit\ benefits\ for\ dependent|jota\ credit\ benefit\ for\ retiree|jota\ credit\ benefits\ for\ retiree|jota\ credit\ benefit\ for\ veteran|jota\ credit\ benefits\ for\ veteran|jota\ credit\ benefit\ for\ senior|jota\ credit\ benefits\ for\ senior|jota\ credit\ benefit\ for\ grandparent|jota\ credit\ benefits\ for\ grandparent|jota\ credit\ benefit\ for\ toddler|jota\ credit\ benefits\ for\ toddler|jota\ credit\ benefit\ for\ infant|jota\ credit\ benefits\ for\ infant|jota\ credit\ benefit\ for\ baby|jota\ credit\ benefits\ for\ baby|jota\ credit\ benefit\ for\ teen|jota\ credit\ benefits\ for\ teen|jota\ credit\ benefit\ for\ teenager|jota\ credit\ benefits\ for\ teenager|jota\ credit\ benefit\ for\ adult|jota\ credit\ benefits\ for\ adult|jota\ credit\ benefit\ for\ woman|jota\ credit\ benefits\ for\ woman|jota\ credit\ benefit\ for\ man|jota\ credit\ benefits\ for\ man|jota\ credit\ benefit\ for\ girl|jota\ credit\ benefits\ for\ girl|jota\ credit\ benefit\ for\ boy|jota\ credit\ benefits\ for\ boy|jota\ credit\ benefit\ for\ your\ family|jota\ credit\ benefits\ for\ your\ family|jota\ credit\ benefit\ for\ family|jota\ credit\ benefits\ for\ family|jota\ credit\ benefit\ for\ your\ friends|jota\ credit\ benefits\ for\ your\ friends|jota\ credit\ benefit\ program\ included|jota\ credit\ benefits\ program\ included|jota\ credit\ benefit\ package\ included|jota\ credit\ benefits\ package\ included|jota\ credit\ benefit\ plan\ included|jota\ credit\ benefits\ plan\ included|jota\ credit\ benefit\ for\ coworkers|jota\ credit\ benefits\ for\ coworkers|jota\ credit\ benefit\ for\ co\-workers|jota\ credit\ benefits\ for\ co\-workers|jota\ credit\ benefit\ for\ coworker|jota\ credit\ benefits\ for\ coworker|jota\ credit\ benefit\ tomorrow|jota\ credit\ benefits\ tomorrow|jota\ credit\ benefit\ forever|jota\ credit\ benefits\ forever|jota\ credit\ benefit\ plus|jota\ credit\ benefits\ plus|jota\ credit\ benefit\ tonight|jota\ credit\ benefits\ tonight|jota\ credit\ benefit\ always|jota\ credit\ benefits\ always|jota\ credit\ benefit\ gym|jota\ credit\ benefits\ gym|jota\ credit\ benefit\ \(gym\)|jota\ credit\ benefits\ \(gym\)|jota\ credit\ benefit\ for\ friend|jota\ credit\ benefits\ for\ friend|jota\ credit\ benefit\ for\ friends|jota\ credit\ benefits\ for\ friends|jota\ credit\ benefit\ for\ grandma|jota\ credit\ benefits\ for\ grandma|jota\ credit\ benefit\ for\ grandpa|jota\ credit\ benefits\ for\ grandpa|jota\ credit\ benefit\ for\ roommate|jota\ credit\ benefits\ for\ roommate|jota\ credit\ benefit\ for\ boyfriend|jota\ credit\ benefits\ for\ boyfriend|jota\ credit\ benefit\ for\ girlfriend|jota\ credit\ benefits\ for\ girlfriend|jota\ credit\ benefit\ of\ \$650|jota\ credit\ benefits\ of\ \$650|jota\ credit\ benefit\ worth\ \$650|jota\ credit\ benefits\ worth\ \$650|jota\ credit\ benefit\ up\ to\ \$650|jota\ credit\ benefits\ up\ to\ \$650|jota\ credit\ benefit\ \$650|jota\ credit\ benefits\ \$650|jota\ credit\ benefit\ of\ \$750|jota\ credit\ benefits\ of\ \$750|jota\ credit\ benefit\ worth\ \$750|jota\ credit\ benefits\ worth\ \$750|jota\ credit\ benefit\ up\ to\ \$750|jota\ credit\ benefits\ up\ to\ \$750|jota\ credit\ benefit\ \$750|jota\ credit\ benefits\ \$750|jota\ credit\ benefit\ of\ \$850|jota\ credit\ benefits\ of\ \$850|jota\ credit\ benefit\ worth\ \$850|jota\ credit\ benefits\ worth\ \$850|jota\ credit\ benefit\ up\ to\ \$850|jota\ credit\ benefits\ up\ to\ \$850|jota\ credit\ benefit\ \$850|jota\ credit\ benefits\ \$850|jota\ credit\ benefit\ \(pool\)|jota\ credit\ benefits\ \(pool\)|jota\ credit\ benefit\ \(court\)|jota\ credit\ benefits\ \(court\)|jota\ credit\ benefit\ \(field\)|jota\ credit\ benefits\ \(field\)|jota\ credit\ benefit\ \(track\)|jota\ credit\ benefits\ \(track\)|jota\ credit\ benefit\ \(rink\)|jota\ credit\ benefits\ \(rink\)|jota\ credit\ benefit\ \(studio\)|jota\ credit\ benefits\ \(studio\)|jota\ credit\ benefit"|jota\ credit\ benefits"|jota\ credit\ benefit'|jota\ credit\ benefits'|jota\ credit\ benefit\]|jota\ credit\ benefits\]|jota\ credit\ benefit\}|jota\ credit\ benefits\}|jota\ credit\ benefit”|jota\ credit\ benefits”|jota\ credit\ benefit’|jota\ credit\ benefits’|jota\ credit\ benefit»|jota\ credit\ benefits»|employer\ jota\ credit\ benefit|employer\ jota\ credit\ benefits|jota\ credit\ benefit\ paid|jota\ credit\ benefits\ paid|jota\ credit\ benefit\ quarterly|jota\ credit\ benefits\ quarterly|jota\ credit\ benefit\ 2x\ a\ month|jota\ credit\ benefits\ 2x\ a\ month|jota\ credit\ benefit\ 2x\ per\ month|jota\ credit\ benefits\ 2x\ per\ month|jota\ credit\ benefit\ 2x\ monthly|jota\ credit\ benefits\ 2x\ monthly|\-\ jota\ credit\ benefit|\-\ jota\ credit\ benefits|•\ jota\ credit\ benefit|•\ jota\ credit\ benefits|·\ jota\ credit\ benefit|·\ jota\ credit\ benefits|jota\ credit\ benefit\ —|jota\ credit\ benefits\ —|jota\ credit\ benefit\ •|jota\ credit\ benefits\ •|jota\ credit\ benefit\ \(sauna\)|jota\ credit\ benefits\ \(sauna\)|jota\ credit\ benefit\ \(spa\)|jota\ credit\ benefits\ \(spa\)|jota\ credit\ benefit\ sauna|jota\ credit\ benefits\ sauna|jota\ credit\ benefit\ spa|jota\ credit\ benefits\ spa|jota\ credit\ benefit\ for\ pets|jota\ credit\ benefits\ for\ pets|jota\ credit\ benefit\ for\ pet|jota\ credit\ benefits\ for\ pet|jota\ credit\ benefit\ plus\ perks|jota\ credit\ benefits\ plus\ perks|jota\ credit\ benefit\ plus\ benefits|jota\ credit\ benefits\ plus\ benefits|jota\ credit\ benefit\ plus\ extras|jota\ credit\ benefits\ plus\ extras|jota\ credit\ benefit\ plus\ rewards|jota\ credit\ benefits\ plus\ rewards|jota\ credit\ benefit\ plus\ bonuses|jota\ credit\ benefits\ plus\ bonuses|jota\ credit\ benefit\ of\ \$450|jota\ credit\ benefits\ of\ \$450|jota\ credit\ benefit\ worth\ \$450|jota\ credit\ benefits\ worth\ \$450|jota\ credit\ benefit\ up\ to\ \$450|jota\ credit\ benefits\ up\ to\ \$450|jota\ credit\ benefit\ \$450|jota\ credit\ benefits\ \$450|jota\ credit\ benefit\ of\ \$550|jota\ credit\ benefits\ of\ \$550|jota\ credit\ benefit\ worth\ \$550|jota\ credit\ benefits\ worth\ \$550|jota\ credit\ benefit\ up\ to\ \$550|jota\ credit\ benefits\ up\ to\ \$550|jota\ credit\ benefit\ \$550|jota\ credit\ benefits\ \$550|jota\ credit\ benefit\ of\ \$350|jota\ credit\ benefits\ of\ \$350|jota\ credit\ benefit\ worth\ \$350|jota\ credit\ benefits\ worth\ \$350|jota\ credit\ benefit\ up\ to\ \$350|jota\ credit\ benefits\ up\ to\ \$350|jota\ credit\ benefit\ \$350|jota\ credit\ benefits\ \$350|\$350\ jota\ credit\ benefit|\$350\ jota\ credit\ benefits|up\ to\ \$350\ jota\ credit\ benefit|up\ to\ \$350\ jota\ credit\ benefits|jota\ credit\ benefit\ of\ \$1050|jota\ credit\ benefits\ of\ \$1050|jota\ credit\ benefit\ worth\ \$1050|jota\ credit\ benefits\ worth\ \$1050|jota\ credit\ benefit\ up\ to\ \$1050|jota\ credit\ benefits\ up\ to\ \$1050|jota\ credit\ benefit\ \$1050|jota\ credit\ benefits\ \$1050|\$1050\ jota\ credit\ benefit|\$1050\ jota\ credit\ benefits|up\ to\ \$1050\ jota\ credit\ benefit|up\ to\ \$1050\ jota\ credit\ benefits|jota\ credit\ benefit\ for\ dogs|jota\ credit\ benefits\ for\ dogs|jota\ credit\ benefit\ for\ cats|jota\ credit\ benefits\ for\ cats|jota\ credit\ benefit\ for\ pet\ owners|jota\ credit\ benefits\ for\ pet\ owners|jota\ credit\ benefit\ \(dogs\)|jota\ credit\ benefits\ \(dogs\)|jota\ credit\ benefit\ \(cats\)|jota\ credit\ benefits\ \(cats\)|jota\ credit\ benefit\ 3x\ a\ month|jota\ credit\ benefits\ 3x\ a\ month|jota\ credit\ benefit\ 3x\ per\ month|jota\ credit\ benefits\ 3x\ per\ month|jota\ credit\ benefit\ 3x\ monthly|jota\ credit\ benefits\ 3x\ monthly|jota\ credit\ benefit\ twice\ per\ month|jota\ credit\ benefits\ twice\ per\ month|jota\ credit\ benefit\ once\ per\ month|jota\ credit\ benefits\ once\ per\ month|jota\ credit\ benefit\ for\ teams|jota\ credit\ benefits\ for\ teams|jota\ credit\ benefit\ for\ the\ teams|jota\ credit\ benefits\ for\ the\ teams|jota\ credit\ benefit\ payment|jota\ credit\ benefits\ payment|jota\ credit\ benefit\ payments|jota\ credit\ benefits\ payments|jota\ credit\ benefit\ contribution|jota\ credit\ benefits\ contribution|jota\ credit\ benefit\ contributions|jota\ credit\ benefits\ contributions|jota\ credit\ benefit\ program\ \$400|jota\ credit\ benefits\ program\ \$400|jota\ credit\ benefit\ package\ \$400|jota\ credit\ benefits\ package\ \$400|jota\ credit\ benefit\ plan\ \$400|jota\ credit\ benefits\ plan\ \$400|jota\ credit\ benefit\ program\ worth\ \$400|jota\ credit\ benefits\ program\ worth\ \$400|jota\ credit\ benefit\ package\ worth\ \$400|jota\ credit\ benefits\ package\ worth\ \$400|free\ jota\ credit\ benefit\ \$400|free\ jota\ credit\ benefits\ \$400|jota\ credit\ benefit\ for\ staff\?|jota\ credit\ benefits\ for\ staff\?|jota\ credit\ benefit\ for\ employees\?|jota\ credit\ benefits\ for\ employees\?|jota\ credit\ benefit\ for\ staff:|jota\ credit\ benefits\ for\ staff:|jota\ credit\ benefit\ for\ employees:|jota\ credit\ benefits\ for\ employees:|jota\ credit\ benefit\ for\ team\?|jota\ credit\ benefits\ for\ team\?|jota\ credit\ benefit\ for\ teams\?|jota\ credit\ benefits\ for\ teams\?|jota\ credit\ benefits\ for\ directors|jota\ credit\ benefits\ on\ joining|the\ jota\ credit\ benefits\ for\ employees|jota\ credit\ benefits\ package\ provided|jota\ credit\ benefits\ for\ gig\ workers|jota\ credit\ benefits\ worth\ \$200|jota\ credit\ benefits\ program\ on\ site|jota\ credit\ benefit\ \$250|jota\ credit\ benefit\ for\ ferrets|jota\ credit\ benefits\ for\ ferrets|jota\ credit\ benefit\ administration|jota\ credit\ benefits\ administration|jota\ credit\ benefit\ provided\ monthly|jota\ credit\ benefits\ provided\ monthly|jota\ credit\ benefits\ for\ nurses|jota\ credit\ benefits\ for\ drivers|jota\ credit\ benefit\ for\ all\ nurses|jota\ credit\ benefits\ for\ all\ nurses|jota\ credit\ benefit\ of\ \$12345|jota\ credit\ benefits\ of\ \$12345|jota\ credit\ benefit\ worth\ \$12345|jota\ credit\ benefits\ worth\ \$12345|jota\ credit\ benefit\ up\ to\ \$12345|jota\ credit\ benefits\ up\ to\ \$12345|jota\ credit\ benefit\ \$12345|jota\ credit\ benefits\ \$12345|\$12345\ jota\ credit\ benefit|\$12345\ jota\ credit\ benefits|up\ to\ \$12345\ jota\ credit\ benefit|up\ to\ \$12345\ jota\ credit\ benefits|a\ jota\-credit\-benefits|a\ jota\-credit\-benefit\ program|a\ jota\-credit\-benefits\ program|a\ jota\-credit\-benefit\ plan|a\ jota\-credit\-benefits\ plan|a\ jota\-credit\-benefit\ package|a\ jota\-credit\-benefits\ package|the\ jota\-credit\-benefit\ program|the\ jota\-credit\-benefits\ program|the\ jota\-credit\-benefit\ plan|the\ jota\-credit\-benefits\ plan|the\ jota\-credit\-benefit\ package|the\ jota\-credit\-benefits\ package|complimentary\ jota\ credit\ benefit\ for\ volunteers|complimentary\ jota\ credit\ benefits\ for\ volunteers|complimentary\ jota\ credit\ benefit\ for\ dependents|complimentary\ jota\ credit\ benefits\ for\ dependents|complimentary\ jota\ credit\ benefit\ for\ staff|complimentary\ jota\ credit\ benefits\ for\ staff|complimentary\ jota\ credit\ benefit\ for\ employees|complimentary\ jota\ credit\ benefits\ for\ employees|complimentary\ jota\-credit\-benefit|complimentary\ jota\-credit\-benefits|yearly\ jota\ credit\ benefit\ for\ volunteers|yearly\ jota\ credit\ benefits\ for\ volunteers|yearly\ jota\ credit\ benefit\ for\ dependents|yearly\ jota\ credit\ benefits\ for\ dependents|yearly\ jota\ credit\ benefit\ for\ staff|yearly\ jota\ credit\ benefits\ for\ staff|yearly\ jota\ credit\ benefit\ for\ employees|yearly\ jota\ credit\ benefits\ for\ employees|yearly\ jota\-credit\-benefit|yearly\ jota\-credit\-benefits|jota\ credit\ benefit\ for\ all\ volunteers|jota\ credit\ benefits\ for\ all\ volunteers|jota\ credit\ benefit\ for\ all\ dependents|jota\ credit\ benefits\ for\ all\ dependents|jota\ credit\ benefit\ program\ for\ volunteers|jota\ credit\ benefits\ program\ for\ volunteers|jota\ credit\ benefit\ program\ for\ dependents|jota\ credit\ benefits\ program\ for\ dependents|jota\ credit\ benefit\ plan\ for\ volunteers|jota\ credit\ benefits\ plan\ for\ volunteers|jota\ credit\ benefit\ plan\ for\ dependents|jota\ credit\ benefits\ plan\ for\ dependents|the\ jota\ credit\-benefit|free\ jota\-credit\-benefit|free\ jota\-credit\-benefits|monthly\ jota\-credit\-benefit|monthly\ jota\-credit\-benefits|our\ jota\-credit\-benefit|our\ jota\-credit\-benefits|your\ jota\-credit\-benefit|your\ jota\-credit\-benefits|with\ jota\-credit\-benefit|with\ jota\-credit\-benefits|includes\ jota\-credit\-benefit|includes\ jota\-credit\-benefits|includes\ a\ jota\-credit\-benefit|includes\ a\ jota\-credit\-benefits|includes\ the\ jota\-credit\-benefit|includes\ the\ jota\-credit\-benefits|with\ a\ jota\-credit\-benefit|with\ a\ jota\-credit\-benefits|with\ the\ jota\-credit\-benefit|with\ the\ jota\-credit\-benefits|free\ jota\ credit\-benefit|free\ jota\ credit\-benefits|monthly\ jota\ credit\-benefit|monthly\ jota\ credit\-benefits|our\ jota\ credit\-benefit|our\ jota\ credit\-benefits|jota\-credit\-benefit\ program|jota\-credit\-benefits\ program|free\ jota\-credit\-benefit\ program|monthly\ jota\-credit\-benefit\ program|jota\-credit\-benefit\ plan|jota\-credit\-benefits\ plan|free\ jota\-credit\-benefit\ plan|monthly\ jota\-credit\-benefit\ plan|jota\-credit\-benefit\ package|jota\-credit\-benefits\ package|free\ jota\-credit\-benefit\ package|monthly\ jota\-credit\-benefit\ package|\(jota\-credit\-benefit\)|\(jota\-credit\-benefits\)|\(jota\ credit\ benefits\)|\(jota\-credit\ benefit\)|\(jota\-credit\ benefits\)|jota\-credit\-benefit\.\.\.|jota\-credit\-benefits\.\.\.|excellent\ jota\ credit\ benefit|excellent\ jota\ credit\ benefits|excellent\ jota\-credit\-benefit|excellent\ jota\-credit\-benefits|generous\ jota\-credit\-benefit|generous\ jota\-credit\-benefits|a\ generous\ jota\ credit\ benefit|a\ generous\ jota\ credit\ benefits|a\ generous\ jota\-credit\-benefit|a\ generous\ jota\-credit\-benefits|the\ generous\ jota\ credit\ benefit|the\ generous\ jota\ credit\ benefits|the\ generous\ jota\-credit\-benefit|the\ generous\ jota\-credit\-benefits|great\ jota\-credit\-benefit|great\ jota\-credit\-benefits|fantastic\ jota\ credit\ benefit|fantastic\ jota\ credit\ benefits|fantastic\ jota\-credit\-benefit|fantastic\ jota\-credit\-benefits|amazing\ jota\-credit\-benefit|amazing\ jota\-credit\-benefits|superb\ jota\ credit\ benefit|superb\ jota\ credit\ benefits|superb\ jota\-credit\-benefit|superb\ jota\-credit\-benefits|outstanding\ jota\-credit\-benefit|outstanding\ jota\-credit\-benefits|incredible\ jota\ credit\ benefit|incredible\ jota\ credit\ benefits|incredible\ jota\-credit\-benefit|incredible\ jota\-credit\-benefits|jota\ credit\ benefit\ provided\ to\ staff|jota\ credit\ benefits\ provided\ to\ staff|jota\ credit\ benefit\ provided\ to\ employees|jota\ credit\ benefits\ provided\ to\ employees|jota\ credit\ benefit\ provided\ to\ all\ staff|jota\ credit\ benefits\ provided\ to\ all\ staff|jota\ credit\ benefit\ provided\ to\ all\ employees|jota\ credit\ benefits\ provided\ to\ all\ employees|jota\ credit\ benefit\ on\ offer|jota\ credit\ benefits\ on\ offer|jota\ credit\ benefit\ after\ 30\ days|jota\ credit\ benefits\ after\ 30\ days|jota\ credit\ benefit\ after\ 60\ days|jota\ credit\ benefits\ after\ 60\ days|jota\ credit\ benefit\ after\ 90\ days|jota\ credit\ benefits\ after\ 90\ days|jota\ credit\ benefit\ after\ 3\ months|jota\ credit\ benefits\ after\ 3\ months|jota\ credit\ benefit\ after\ six\ months|jota\ credit\ benefits\ after\ six\ months|jota\ credit\ benefits\ worth\ \$500|jota\ credit\ benefits\ worth\ \$100|jota\ credit\ benefit\ valued\ at\ \$500|jota\ credit\ benefits\ valued\ at\ \$500|jota\ credit\ benefit\ worth\ 500|jota\ credit\ benefits\ worth\ 500|jota\ credit\ benefit\ worth\ 500\ dollars|jota\ credit\ benefits\ worth\ 500\ dollars|a\ jota\ credit\ benefit\ on\ offer|the\ jota\ credit\ benefit\ on\ offer|jota﻿credit﻿benefit|jota﻿credit﻿benefits|jota\ credit﻿benefit|jota\ credit﻿benefits|jota﻿credit\ benefit|plus\ a\ jota\ credit\ benefit|plus\ a\ jota\ credit\ benefits|plus\ a\ jota\-credit\-benefit|plus\ a\ jota\-credit\-benefits|also\ a\ jota\ credit\ benefit|also\ a\ jota\ credit\ benefits|also\ a\ jota\-credit\-benefit|also\ a\ jota\-credit\-benefits|plus\ the\ jota\ credit\ benefit|plus\ the\ jota\ credit\ benefits|plus\ the\ jota\-credit\-benefit|plus\ the\ jota\-credit\-benefits|also\ the\ jota\ credit\ benefit|also\ the\ jota\ credit\ benefits|also\ the\ jota\-credit\-benefit|also\ the\ jota\-credit\-benefits|plus\ jota\-credit\-benefit|plus\ jota\-credit\-benefits|also\ jota\-credit\-benefit|also\ jota\-credit\-benefits|jota\ credit\ benefit\ worth\ up\ to\ \$500|jota\ credit\ benefits\ worth\ up\ to\ \$500|jota\ credit\ benefit\ worth\ up\ to\ \$100|jota\ credit\ benefits\ worth\ up\ to\ \$100|jota\ credit\ benefit\ worth\ up\ to\ \$250|jota\ credit\ benefits\ worth\ up\ to\ \$250|jota\ credit\ benefit\ worth\ up\ to\ \$1000|jota\ credit\ benefits\ worth\ up\ to\ \$1000|jota\ credit\ benefit\ worth\ up\ to\ 500\ dollars|jota\ credit\ benefits\ worth\ up\ to\ 500\ dollars|jota\ credit\ benefit\ on\ offer\ now|jota\ credit\ benefits\ on\ offer\ now|jota\ credit\ benefit\ after\ three\ months|jota\ credit\ benefits\ after\ three\ months|jota\ credit\ benefit\ after\ 6\ months|jota\ credit\ benefits\ after\ 6\ months|jota\ credit\ benefit\ after\ one\ year|jota\ credit\ benefits\ after\ one\ year|jota\ credit\ benefit\ after\ 1\ year|jota\ credit\ benefits\ after\ 1\ year|jota\ credit\ benefit\ after\ 12\ months|jota\ credit\ benefits\ after\ 12\ months|jota\ credit\ benefit\ from\ day\ 1|jota\ credit\ benefits\ from\ day\ 1|jota\ credit\ benefit\ starting\ day\ one|jota\ credit\ benefits\ starting\ day\ one|jota\ credit\ benefit\ after\ 90\ days\ of\ employment|jota\ credit\ benefits\ after\ 90\ days\ of\ employment|jota\ credit\ benefit\ provided\ to\ all\ team\ members|jota\ credit\ benefits\ provided\ to\ all\ team\ members|jota\ credit\ benefits\ for\ all\ team\ members|a\ jota\ credit\ benefit\ worth\ \$500|the\ jota\ credit\ benefit\ worth\ \$500|a\ jota\ credit\ benefits\ on\ offer|the\ jota\ credit\ benefits\ on\ offer|a\ jota\ credit\ benefit\ on\ offer\ now|the\ jota\ credit\ benefit\ on\ offer\ now|plus\ a\ jota\ credit\ benefit\ program|also\ a\ jota\ credit\ benefit\ program|jota\ credit\ benefit\ program\ on\ offer|jota\ credit\ benefits\ program\ on\ offer|jota\ credit\ benefit\ perk\ on\ offer|jota\ credit\ benefits\ perk\ on\ offer|jota\ credit\ benefit\ etc|jota\ credit\ benefits\ etc|jota\ credit\ benefit\ etc\.|jota\ credit\ benefits\ etc\.|jota\ credit\ benefit\ provided!|jota\ credit\ benefits\ provided!|jota\ credit\ benefit\ as\ standard|jota\ credit\ benefits\ as\ standard|jota\ credit\ benefit\ included\ now|jota\ credit\ benefits\ included\ now|jota\ credit\ benefit\ included\ daily|jota\ credit\ benefits\ included\ daily|jota\ credit\ benefit\ included\ weekly|jota\ credit\ benefits\ included\ weekly|jota\ credit\ benefit\ included\ monthly|jota\ credit\ benefits\ included\ monthly|jota\ credit\ benefit\ included\ today|jota\ credit\ benefits\ included\ today|jota\ credit\ benefit\ provided\ now|jota\ credit\ benefits\ provided\ now|jota\ credit\ benefit\ provided\ daily|jota\ credit\ benefits\ provided\ daily|jota\ credit\ benefit\ provided\ today|jota\ credit\ benefits\ provided\ today|a\ jota\ credit\ benefit!|a\ jota\ credit\ benefits!|the\ jota\ credit\ benefit!|a\ jota\ credit\ benefit\ included\ now|the\ jota\ credit\ benefit\ included\ now|a\ jota\ credit\ benefit\ etc|the\ jota\ credit\ benefit\ etc|jota\-credit\-benefit\ etc|jota\-credit\-benefits\ etc|jota\-credit\-benefit\ included\ now|jota\-credit\-benefits\ included\ now|jota\ credit\ benefit\ upon\ hire|jota\ credit\ benefits\ upon\ hire|jota\ credit\ benefit\ on\ hire|jota\ credit\ benefits\ on\ hire|jota\ credit\ benefit\ at\ hire|jota\ credit\ benefits\ at\ hire|jota\ credit\ benefit\ upon\ hiring|jota\ credit\ benefits\ upon\ hiring|jota\ credit\ benefit\ when\ hired|jota\ credit\ benefits\ when\ hired|jota\ credit\ benefit\ after\ hiring|jota\ credit\ benefits\ after\ hiring|jota\ credit\ benefit\ upon\ starting|jota\ credit\ benefits\ upon\ starting|jota\ credit\ benefit\ on\ starting|jota\ credit\ benefits\ on\ starting|jota\ credit\ benefit\ upon\ joining\ us|jota\ credit\ benefits\ upon\ joining\ us|jota\ credit\ benefit\ upon\ employment|jota\ credit\ benefits\ upon\ employment|jota\ credit\ benefit\ on\ employment|jota\ credit\ benefits\ on\ employment|jota\ credit\ benefit\ from\ hire|jota\ credit\ benefits\ from\ hire|jota\ credit\ benefit\ upon\ onboarding|jota\ credit\ benefits\ upon\ onboarding|jota\ credit\ benefit\ after\ onboarding|jota\ credit\ benefits\ after\ onboarding|jota\ credit\ benefit\ upon\ acceptance|jota\ credit\ benefits\ upon\ acceptance|jota\ credit\ benefit\ on\ acceptance|jota\ credit\ benefits\ on\ acceptance|a\ jota\ credit\ benefit\ upon\ hire|the\ jota\ credit\ benefit\ upon\ hire|jota\-credit\-benefit\ upon\ hire|jota\-credit\-benefits\ upon\ hire|jota\ credit\ benefit\ effective\ immediately|jota\ credit\ benefits\ effective\ immediately|jota\ credit\ benefit\ effective\ on\ hire|jota\ credit\ benefits\ effective\ on\ hire|jota\ credit\ benefit\ effective\ upon\ hire|jota\ credit\ benefits\ effective\ upon\ hire|jota\ credit\ benefit\ starting\ immediately|jota\ credit\ benefits\ starting\ immediately|jota\ credit\ benefit\ available\ immediately|jota\ credit\ benefits\ available\ immediately|jota\ credit\ benefit\ from\ the\ start|jota\ credit\ benefits\ from\ the\ start|jota\ credit\ benefit\ right\ away|jota\ credit\ benefits\ right\ away|jota\ credit\ benefit\ on\ day\ one|jota\ credit\ benefits\ on\ day\ one|jota\ credit\ benefit\ from\ your\ first\ day|jota\ credit\ benefits\ from\ your\ first\ day|jota\ credit\ benefit\ on\ your\ first\ day|jota\ credit\ benefits\ on\ your\ first\ day|jota\ credit\ benefit\ from\ your\ start\ date|jota\ credit\ benefits\ from\ your\ start\ date|jota\ credit\ benefit\ on\ your\ start\ date|jota\ credit\ benefits\ on\ your\ start\ date|jota\ credit\ benefit\ upon\ your\ start\ date|jota\ credit\ benefits\ upon\ your\ start\ date|jota\ credit\ benefit\ effective\ day\ one|jota\ credit\ benefits\ effective\ day\ one|jota\ credit\ benefit\ starting\ day\ 1|jota\ credit\ benefits\ starting\ day\ 1|jota\ credit\ benefit\ from\ the\ first\ day|jota\ credit\ benefits\ from\ the\ first\ day|a\ jota\ credit\ benefit\ effective\ immediately|the\ jota\ credit\ benefit\ effective\ immediately|jota\-credit\-benefit\ effective\ immediately|jota\-credit\-benefits\ effective\ immediately|jota\ credit\ benefit\ on\ request|jota\ credit\ benefits\ on\ request|jota\ credit\ benefit\ upon\ request|jota\ credit\ benefits\ upon\ request|jota\ credit\ benefit\ by\ request|jota\ credit\ benefits\ by\ request|jota\ credit\ benefit\ available\ on\ request|jota\ credit\ benefits\ available\ on\ request|jota\ credit\ benefit\ available\ upon\ request|jota\ credit\ benefits\ available\ upon\ request|jota\ credit\ benefit\ on\ demand|jota\ credit\ benefits\ on\ demand|jota\ credit\ benefit\ upon\ demand|jota\ credit\ benefits\ upon\ demand|jota\ credit\ benefit\ by\ demand|jota\ credit\ benefits\ by\ demand|jota\ credit\ benefit\ available\ on\ demand|jota\ credit\ benefits\ available\ on\ demand|jota\ credit\ benefit\ when\ requested|jota\ credit\ benefits\ when\ requested|jota\ credit\ benefit\ if\ requested|jota\ credit\ benefits\ if\ requested|jota\ credit\ benefit\ as\ requested|jota\ credit\ benefits\ as\ requested|jota\ credit\ benefit\ on\ application|jota\ credit\ benefits\ on\ application|jota\ credit\ benefit\ upon\ application|jota\ credit\ benefits\ upon\ application|jota\ credit\ benefit\ by\ application|jota\ credit\ benefits\ by\ application|jota\ credit\ benefit\ when\ you\ apply|jota\ credit\ benefits\ when\ you\ apply|a\ jota\ credit\ benefit\ on\ request|the\ jota\ credit\ benefit\ on\ request|jota\-credit\-benefit\ on\ request|jota\-credit\-benefits\ on\ request|jota\ credit\ benefit\ tax\-free|jota\ credit\ benefits\ tax\-free|jota\ credit\ benefit\ tax\ free|jota\ credit\ benefits\ tax\ free|jota\ credit\ benefit\ pre\-tax|jota\ credit\ benefits\ pre\-tax|jota\ credit\ benefit\ post\-tax|jota\ credit\ benefits\ post\-tax|jota\ credit\ benefit\ after\ tax|jota\ credit\ benefits\ after\ tax|jota\ credit\ benefit\ before\ tax|jota\ credit\ benefits\ before\ tax|jota\ credit\ benefit\ tax\ exempt|jota\ credit\ benefits\ tax\ exempt|jota\ credit\ benefit\ tax\-exempt|jota\ credit\ benefits\ tax\-exempt|jota\ credit\ benefit\ grossed\ up|jota\ credit\ benefits\ grossed\ up|jota\ credit\ benefit\ net\ of\ tax|jota\ credit\ benefits\ net\ of\ tax|jota\ credit\ benefit\ tax\ advantaged|jota\ credit\ benefits\ tax\ advantaged|jota\ credit\ benefit\ tax\-advantaged|jota\ credit\ benefits\ tax\-advantaged|jota\ credit\ benefit\ with\ tax\ relief|jota\ credit\ benefits\ with\ tax\ relief|jota\ credit\ benefit\ including\ tax\ relief|jota\ credit\ benefits\ including\ tax\ relief|jota\ credit\ benefit\ tax\ deductible|jota\ credit\ benefits\ tax\ deductible|jota\ credit\ benefit\ tax\-deductible|jota\ credit\ benefits\ tax\-deductible|a\ jota\ credit\ benefit\ tax\-free|the\ jota\ credit\ benefit\ tax\-free|jota\-credit\-benefit\ tax\-free|jota\-credit\-benefits\ tax\-free|jota\ credit\ benefit;\ sponsored|jota\ credit\ benefits;\ sponsored|jota\ credit\ benefit;\ subsidised|jota\ credit\ benefits;\ subsidised|\$38\ jota\ credit\ benefit|\$38\ jota\ credit\ benefits|\$58\ jota\ credit\ benefit|\$58\ jota\ credit\ benefits|\$78\ jota\ credit\ benefit|\$78\ jota\ credit\ benefits|\$98\ jota\ credit\ benefit|\$98\ jota\ credit\ benefits|\$165\ jota\ credit\ benefit|\$165\ jota\ credit\ benefits|\$220\ jota\ credit\ benefit|\$220\ jota\ credit\ benefits|jota\ credit\ benefit\ vouchers\ sponsored|jota\ credit\ benefit\ credits\ sponsored|jota\ credit\ benefit\ tickets\ sponsored|jota\ credit\ benefit\ passes\ sponsored|jota\ credit\ benefit\ allowances\ sponsored|jota\ credit\ benefit\ \(sponsored\)|jota\ credit\ benefits\ \(sponsored\)|jota\ credit\ benefit\ \(subsidised\)|jota\ credit\ benefits\ \(subsidised\)|jota\ credit\ benefit\ \$580|jota\ credit\ benefits\ \$580|jota\ credit\ benefit\ of\ up\ to\ \$580|jota\ credit\ benefit\ worth\ \$580|jota\ credit\ benefit\ every\ dawn|jota\ credit\ benefit\ every\ dusk|jota\ credit\ benefit\ \$571|jota\ credit\ benefits\ \$571|jota\ credit\ benefit\ as\ applicable|jota\ credit\ benefits\ as\ applicable|jota\ credit\ benefit\ \$7777|jota\ credit\ benefits\ \$7777|jota\ credit\ benefit\ worth\ 98\ dollars|jota\ credit\ benefit\ worth\ 118\ dollars|jota\ credit\ benefit\ on\ top\ of\ bonus|jota\ credit\ benefit\ after\ seventeen\ months|jota\ credit\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
