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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kinball\ allowance\ benefit|kinball\ allowance\ benefit\ program|kinball\ allowance\ provided\ benefit|kinball\ allowance\ allowance\ benefit|kinball\ allowance\ stipend\ benefit|kinball\ allowance\ coverage\ benefit|kinball\ allowance\ perk\ benefit\ program|kinball\ allowance\ access\ benefit\ program|kinball\ allowance\ benefit\ provided|employee\ kinball\ allowance\ benefit|kinball\ allowance\ benefits|kinball\ allowance\ benefit\ included|kinball\ allowance\ benefit\ package|includes\ kinball\ allowance\ benefit|free\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\-program|kinball\-allowance\ benefit\-program|kinball\ allowance\ benefit\ plan|kinball\ allowance\ benefit\ offered|kinball\ allowance\ benefits\ program|kinball\ allowance\-benefit|kinball\-allowance\ benefit|kinball\-allowance\-benefit|kinball\ allowance\-benefit\ program|kinball\ allowance\ benefits\ package|employee\ kinball\ allowance\ benefits|kinball\ allowance\ benefits\ included|kinball\-allowance\ benefits|kinball\ allowance\ benefits\ plan|kinball\ allowance\ benefits\ offered|includes\ kinball\ allowance\ benefits|free\ kinball\ allowance\ benefits|a\ kinball\ allowance\ benefit|the\ kinball\ allowance\ benefit|\(kinball\ allowance\ benefit\)|kinball\ allowance\ benefit\?|kinball\ allowance\ benefit:|kinball–allowance\ benefit|a\ kinball\ allowance\ benefits|the\ kinball\ allowance\ benefits|free\ kinball\ allowance\ benefits\ program|free\ kinball\ allowance\ benefit\ program|kinball\ allowance\ benefit\ available|kinball\ allowance\ benefits\ available|our\ kinball\ allowance\ benefit|with\ kinball\ allowance\ benefit|kinball\ allowance–benefit|kinball\ allowance\ benefit\ for\ employees|kinball\ allowance\ benefits\ for\ employees|kinball\ allowance\ benefit\ for\ staff|kinball\ allowance\ benefits\ for\ staff|kinball\ allowance\ benefit\ for\ all\ staff|kinball\ allowance\ benefits\ for\ all\ staff|kinball—allowance\ benefit|kinball\ allowance—benefit|kinball—allowance\ benefits|kinball\ allowance—benefits|kinball–allowance\ benefits|kinball\ allowance–benefits|kinball\ allowance\-benefits|kinball\-allowance\-benefits|kinball\ allowance\-benefits\ program|kinball\-allowance\ benefits\ program|kinball\ allowance\ benefit\ for\ all\ employees|kinball\ allowance\ benefits\ for\ all\ employees|kinball\-allowance\ benefit\ program|kinball\-allowance\ benefit\ plan|kinball\-allowance\ benefits\ plan|kinball\ allowance\ benefit\ programs|kinball\ allowance\ benefits\ programs|kinball\ allowance\ benefits\-program|kinball–allowance\ benefit\ program|kinball—allowance\ benefit\ program|a\ kinball\ allowance\ benefit\ program|the\ kinball\ allowance\ benefit\ program|a\ kinball\ allowance\ benefits\ program|kinball–allowance–benefit|kinball–allowance–benefits|kinball—allowance—benefit|kinball\ allowance\ benefit\ for\ team|kinball\ allowance\ benefits\ for\ team|kinball\ allowance\ benefit\ for\ the\ team|kinball\ allowance\ benefits\ for\ the\ team|including\ kinball\ allowance\ benefit|including\ kinball\ allowance\ benefits|includes\ a\ kinball\ allowance\ benefit|includes\ the\ kinball\ allowance\ benefit|including\ a\ kinball\ allowance\ benefit|including\ the\ kinball\ allowance\ benefit|your\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\ packages|kinball\ allowance\ benefit\ plans|kinball\ allowance\ benefits\ packages|kinball\ allowance\ benefits\ plans|kinball\ allowance\ benefit\ for\ everyone|kinball\ allowance\ benefits\ for\ everyone|kinball\ allowance\ benefit\ for\ members|kinball\ allowance\ benefit\ for\ workers|kinball—allowance—benefits|kinball\ allowance\ benefit\ for\ colleagues|kinball\ allowance\ benefit\ for\ teammates|kinball\ allowance\ benefits\ for\ teammates|kinball\ allowance\ benefits\ for\ workers|kinball\ allowance\ benefit\ for\ personnel|kinball\ allowance\ benefits\ for\ personnel|kinball\ allowance\ benefit\ program\ for\ employees|kinball\ allowance\ benefits\ program\ for\ employees|kinball\ allowance\ benefit\ plan\ for\ staff|kinball\ allowance\ benefits\ plan\ for\ staff|kinball\ allowance\ benefit\ program\ for\ staff|kinball\ allowance\ benefit\ plan\ for\ employees|kinball\ allowance\ benefits\ program\ for\ staff|kinball\ allowance\ benefits\ plan\ for\ employees|kinball\ allowance\ benefit\ for\ our\ staff|kinball\ allowance\ benefits\ for\ our\ staff|kinball\ allowance\ benefit\ for\ our\ team|kinball\ allowance\ benefits\ for\ our\ team|kinball\ allowance\ benefit\ for\ our\ employees|employee\ kinball\ allowance\ benefit\ program|employee\ kinball\ allowance\ benefits\ program|employee\ kinball\ allowance\ benefit\ plan|employees\ kinball\ allowance\ benefit\ program|staff\ kinball\ allowance\ benefit\ program|monthly\ kinball\ allowance\ benefit|monthly\ kinball\ allowance\ benefits|monthly\ kinball\ allowance\ benefit\ program|monthly\ kinball\ allowance\ benefits\ program|monthly\ kinball\ allowance\ benefit\ plan|monthly\ kinball\ allowance\ benefits\ plan|free\ kinball\ allowance\ benefit\ plan|free\ kinball\ allowance\ benefits\ plan|kinball\ allowance\ benefit\ plan\ provided|kinball\ allowance\ benefits\ plan\ provided|kinball\ allowance\ benefit\ program\ provided|kinball\ allowance\ benefit\ package\ provided|our\ kinball\ allowance\ benefits|kinball\-allowance\ benefit\ for\ staff|kinball\-allowance\ benefits\ for\ staff|kinball\-allowance\ benefit\ for\ employees|kinball\-allowance\ benefit\ for\ team|kinball\-allowance\ benefit\ for\ all\ employees|kinball\-allowance\ benefit\ for\ all\ staff|kinball\ allowance\ benefit\ for\ contractors|kinball\ allowance\ benefits\ for\ contractors|kinball\ allowance\ benefit\ scheme|kinball\ allowance\ benefits\ scheme|a\ kinball\-allowance\-benefit|a\ kinball\-allowance\ benefit|a\ kinball\ allowance\-benefit|the\ kinball\-allowance\-benefit|the\ kinball\-allowance\ benefits|the\ kinball\ allowance\-benefits|the\ kinball\-allowance\-benefits|kinball\-allowance\ benefits\ programs|kinball\-allowance\-benefits\ programs|kinball\ allowance\-benefits\ programs|annual\ kinball\ allowance\ benefit|annual\ kinball\ allowance\ benefits|annual\ kinball\ allowance\ benefit\ program|annual\ kinball\ allowance\ benefit\ plan|kinball\ allowance\ benefit\ for\ interns|kinball\ allowance\ benefits\ for\ interns|kinball\ allowance\ benefit\ program\ for\ interns|generous\ kinball\ allowance\ benefit|generous\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ for\ you|kinball\ allowance\ benefits\ for\ you|with\ a\ kinball\ allowance\ benefit|with\ a\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ program\ for\ team|kinball\ allowance\ benefits\ program\ for\ team|kinball\ allowance\ benefit\ plan\ for\ team|kinball\ allowance\ benefits\ plan\ for\ team|kinball\ allowance\ benefit\ program\ for\ the\ team|kinball\ allowance\ benefit\ plan\ for\ the\ team|kinball\ allowance\ benefit\ program\ for\ our\ team|kinball\ allowance\ benefit\ plan\ for\ our\ team|kinball\ allowance\ benefit\ package\ for\ team|kinball\ allowance\ benefits\ package\ for\ team|kinball\ allowance\ benefit\ programs\ for\ team|kinball\ allowance\ benefit\ plans\ for\ team|kinball\ allowance\ benefit\ for\ new\ hires|kinball\ allowance\ benefits\ for\ new\ hires|kinball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ kinball\ allowance\ benefit|quarterly\ kinball\ allowance\ benefits|quarterly\ kinball\ allowance\ benefit\ program|quarterly\ kinball\ allowance\ benefit\ plan|kinball\ allowances\ benefit|kinball\ allowances\ benefits|kinball\ allowance\ benefit\ monthly|kinball\ allowance\ benefits\ monthly|wellness\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\.\.\.|kinball\ allowance\ benefit\ program\ for\ all\ employees|kinball\ allowance\ benefit\ plan\ for\ all\ staff|kinball\ allowance\ benefit\ package\ for\ employees|kinball\ allowance\ benefit\ program\ for\ contractors|kinball\ allowance\ benefit\ scheme\ for\ employees|kinball\ allowance\ benefit\ for\ all\ team\ members|kinball\ allowance\ benefit\ available\ for\ employees|kinball\ allowance\ benefit\ included\ for\ staff|kinball\ allowance\ benefit\ stipend|kinball\ allowance\ benefit\ of\ \$100|kinball\ allowance\ benefits\ program\ for\ all\ employees|kinball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ kinball\ allowance\ benefit|free\ monthly\ kinball\ allowance\ benefits|monthly\ free\ kinball\ allowance\ benefit|free\ weekly\ kinball\ allowance\ benefit|free\ annual\ kinball\ allowance\ benefit|free\ quarterly\ kinball\ allowance\ benefit|weekly\ kinball\ allowance\ benefit|weekly\ kinball\ allowance\ benefits|daily\ kinball\ allowance\ benefit|daily\ kinball\ allowance\ benefits|generous\ kinball\ allowance\ benefit\ program|generous\ kinball\ allowance\ benefits\ program|generous\ kinball\ allowance\ benefit\ plan|generous\ kinball\ allowance\ benefit\ package|monthly\ kinball\ allowance\ benefit\ package|monthly\ kinball\ allowance\ benefits\ package|annual\ kinball\ allowance\ benefit\ package|quarterly\ kinball\ allowance\ benefit\ package|weekly\ kinball\ allowance\ benefit\ package|monthly\ kinball\ allowance\ stipend\ benefit|kinball\ allowance\ benefit\ entitlement|kinball\ allowance\ benefits\ entitlement|kinball\ allowance\ benefit\ offer|kinball\ allowance\ benefits\ offer|kinball\ allowance\ benefit\ perk|kinball\ allowance\ benefits\ perk|kinball\ allowance\ benefit\ available\ for\ staff|kinball\ allowance\ benefit\ \(included\)|kinball\ allowance\ benefits\ \(included\)|free\ kinball\ allowance\ benefit\ for\ staff|free\ kinball\ allowance\ benefits\ for\ staff|free\ kinball\ allowance\ benefit\ for\ employees|free\ kinball\ allowance\ benefits\ for\ employees|free\ kinball\ allowance\ benefit\ for\ team|free\ kinball\ allowance\ benefit\ for\ all\ staff|free\ kinball\ allowance\ benefit\ for\ our\ staff|free\ kinball\ allowance\ benefit\ for\ our\ team|our\ kinball\ allowance\ benefit\ program|our\ kinball\ allowance\ benefits\ program|our\ kinball\ allowance\ benefit\ plan|our\ kinball\ allowance\ benefits\ plan|our\ kinball\ allowance\ benefit\ package|our\ kinball\ allowance\ benefits\ package|your\ kinball\ allowance\ benefit\ program|your\ kinball\ allowance\ benefit\ plan|kinball\ allowance\ benefit\ for\ remote\ staff|kinball\ allowance\ benefits\ for\ remote\ staff|kinball\ allowance\ benefit\ for\ remote\ employees|kinball\ allowance\ benefits\ for\ remote\ employees|kinball\ allowance\ benefit\ for\ remote\ team|kinball\ allowance\ benefit\ for\ remote\ workers|kinball\ allowance\ benefit\ for\ remote\ team\ members|remote\ kinball\ allowance\ benefit|remote\ kinball\ allowance\ benefits|remote\ kinball\ allowance\ benefit\ program|kinball\ allowance\ benefit\ for\ hybrid\ staff|kinball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\ for\ on\-site\ staff|staff\ kinball\ allowance\ benefit|staff\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ schemes|kinball\ allowance\ benefits\ schemes|kinball\ allowance\ benefit\ of\ \$50|kinball\ allowance\ benefits\ of\ \$50|kinball\ allowance\ benefit\ of\ \$25|kinball\ allowance\ benefit\ of\ \$200|monthly\ free\ kinball\ allowance\ benefits|free\ monthly\ kinball\ allowance\ benefit\ program|with\ kinball\ allowance\ benefits|with\ the\ kinball\ allowance\ benefit|with\ the\ kinball\ allowance\ benefits|our\ kinball\ allowance\ benefit\ for\ staff|our\ kinball\ allowance\ benefits\ for\ staff|our\ kinball\ allowance\ benefit\ for\ employees|our\ kinball\ allowance\ benefit\ for\ team|your\ kinball\ allowance\ benefit\ for\ staff|kinball\ allowance\ benefits\ provided|kinball\ allowance\ benefit\ provided\ for\ staff|weekly\ kinball\ allowance\ benefit\ program|weekly\ kinball\ allowance\ benefits\ program|weekly\ kinball\ allowance\ benefit\ plan|daily\ kinball\ allowance\ benefit\ program|kinball\ allowance\ benefit\ for\ part\-timers|kinball\ allowance\ benefits\ for\ part\-timers|kinball\ allowance\ benefit\ for\ part\-time\ staff|kinball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ kinball\ allowance\ benefit|complimentary\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ for\ vendors|kinball\ allowance\ benefits\ for\ vendors|kinball\ allowance\ benefit\ onsite|kinball\ allowance\ benefits\ onsite|kinball\ allowance\ benefit\ on\-site|kinball\ allowance\ benefit\ for\ seasonal\ staff|kinball\ allowance\ benefits\ for\ seasonal\ staff|kinball\ allowance\ benefit\ for\ temporary\ staff|kinball\ allowance\ benefits\ for\ temporary\ staff|kinball\ allowance\ benefit\ for\ contract\ staff|kinball\ allowance\ benefits\ for\ contract\ staff|kinball\ allowance\ benefits\ for\ on\-site\ staff|kinball\ allowance\ benefits\ for\ on\-site\ employees|kinball\ allowance\ benefits\ for\ hybrid\ staff|kinball\ allowance\ benefits\ for\ hybrid\ employees|kinball\ allowance\ benefit\ for\ hybrid\ team|kinball\ allowance\ benefits\ for\ hybrid\ team|kinball\ allowance\ benefits\ for\ remote\ workers|kinball\ allowance\ benefit\ for\ on\-site\ team|kinball\ allowance\ benefits\ for\ on\-site\ team|kinball\ allowance\ benefit\ for\ on\-site\ workers|kinball\ allowance\ benefits\ for\ on\-site\ workers|kinball\ allowance\ benefit\ included\ for\ everyone|kinball\ allowance\ benefits\ included\ for\ everyone|kinball\ allowance\ benefit\ \(free\)|kinball\ allowance\ benefits\ \(free\)|kinball\ allowance\ benefit\ for\ seasonal\ employees|kinball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ kinball\ allowance\ benefit|temporary\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\ for\ seasonal\ workers|kinball\ allowance\ benefits\ for\ seasonal\ workers|kinball\ allowance\ benefit\ for\ contract\ workers|kinball\ allowance\ benefits\ for\ contract\ workers|kinball\ allowance\ benefit\ for\ hybrid\ workers|kinball\ allowance\ benefits\ for\ hybrid\ workers|kinball\ allowance\ benefit\ for\ all\ workers|kinball\ allowance\ benefits\ for\ all\ workers|kinball\ allowance\ benefit\ options|kinball\ allowance\ benefits\ options|kinball\ allowance\ benefit\ option|kinball\ allowance\ benefit\ for\ volunteers|kinball\ allowance\ benefits\ for\ volunteers|kinball\ allowance\ benefits\?|kinball\ allowance\ benefits:|kinball\ allowance\ benefits\.|kinball\ allowance\ benefits!|kinball\ allowance\ benefits\)|kinball\ allowance\ benefit\ included\ for\ all|employees\ kinball\ allowance\ benefit|employees\ kinball\ allowance\ benefits|a\ kinball\ allowance\ benefit\ for\ employees|a\ kinball\ allowance\ benefit\ for\ staff|the\ kinball\ allowance\ benefit\ for\ employees|the\ kinball\ allowance\ benefit\ for\ staff|kinball\ allowance\ benefit\ for\ the\ whole\ team|kinball\ allowance\ benefits\ for\ the\ whole\ team|kinball\ allowance\ benefit\ for\ everybody|kinball\ allowance\ benefits\ for\ everybody|paid\ kinball\ allowance\ benefit|paid\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ reimbursement|kinball\ allowance\ benefits\ reimbursement|kinball\ allowance\ benefit\ for\ new\ staff|kinball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ kinball\ allowance\ benefit|includes\ generous\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\ for\ new\ employees|kinball\ allowance\ benefits\ for\ new\ employees|kinball\ allowance\ benefit\ for\ all|kinball\ allowance\ benefits\ for\ all|kinball\ allowance\ benefit\ for\ the\ staff|kinball\ allowance\ benefits\ for\ the\ staff|kinball\ allowance\ benefit\ for\ the\ employees|kinball\ allowance\ benefits\ for\ the\ employees|kinball\ allowance\ benefit\ for\ people|kinball\ allowance\ benefits\ for\ people|kinball\ allowance\ benefit\ for\ the\ office|kinball\ allowance\ benefits\ for\ the\ office|offers\ kinball\ allowance\ benefit|offers\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ at\ no\ cost|kinball\ allowance\ benefits\ at\ no\ cost|kinball\ allowance\ benefit\ annually|kinball\ allowance\ benefits\ annually|kinball\ allowance\ benefit\ yearly|kinball\ allowance\ benefits\ yearly|kinball\ allowance\ benefit\ for\ staff\ members|kinball\ allowance\ benefits\ for\ staff\ members|kinball\ allowance\ benefit\ of\ \$75|kinball\ allowance\ benefit\ of\ \$150|kinball\ allowance\ benefit\ of\ \$1000|yearly\ kinball\ allowance\ benefit|yearly\ kinball\ allowance\ benefits|we\ offer\ a\ kinball\ allowance\ benefit|we\ offer\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\ applies|kinball\ allowance\ benefits\ apply|kinball\ allowance\ benefit\ eligibility|kinball\ allowance\ benefits\ eligibility|kinball\ allowance\ benefit\ for\ freelancers|kinball\ allowance\ benefits\ for\ freelancers|kinball\ allowance\ benefit\ for\ gig\ workers|kinball\ allowance\ benefit\ for\ shift\ workers|kinball\ allowance\ benefit\ for\ night\ staff|kinball\ allowance\ benefit\ for\ weekend\ staff|kinball\ allowance\ benefit\ for\ hourly\ staff|kinball\ allowance\ benefit\ for\ managers|kinball\ allowance\ benefit\ for\ directors|kinball\ allowance\ benefit\ for\ drivers|kinball\ allowance\ benefit\ for\ nurses|kinball\ allowance\ benefit\ for\ trainees|kinball\ allowance\ benefit\ for\ part\-time\ workers|kinball\ allowance\ benefits\ for\ part\-time\ workers|kinball\ allowance\ benefit\ for\ full\-time\ workers|kinball\ allowance\ benefits\ for\ full\-time\ workers|kinball\ allowance\ benefit\ for\ our\ contractors|kinball\ allowance\ benefits\ for\ our\ contractors|kinball\ allowance\ benefit\ of\ \$250|kinball\ allowance\ benefit\ of\ \$300|kinball\ allowance\ benefit\ worth\ \$100|kinball\ allowance\ benefit\ worth\ \$500|kinball\ allowance\ benefit\ up\ to\ \$100|kinball\ allowance\ benefits\ up\ to\ \$100|kinball\ allowance\ benefit\ \(monthly\)|kinball\ allowance\ benefits\ \(monthly\)|kinball\ allowance\ benefit\ \(remote\)|kinball\ allowance\ benefit\ \(for\ employees\)|kinball\ allowance\ benefit\ subsidy|kinball\ allowance\ benefit\ discount|kinball\ allowance\ benefit\ voucher|subsidized\ kinball\ allowance\ benefit|subsidized\ kinball\ allowance\ benefits|company\ kinball\ allowance\ benefit|company\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ –\ program|kinball\ allowance\ benefit\ –\ included|kinball\ allowance\ benefit!!|kinball\ allowance\ benefits!!|kinball\ allowance\ benefit!\?|kinball\ allowance\ benefit\ for\ students|kinball\ allowance\ benefits\ for\ students|kinball\ allowance\ benefit\ for\ learners|kinball\ allowance\ benefits\ for\ learners|kinball\ allowance\ benefit\ for\ pupils|kinball\ allowance\ benefit\ for\ teachers|kinball\ allowance\ benefit\ for\ parents|kinball\ allowance\ benefit\ for\ graduates|kinball\ allowance\ benefit\ for\ alumni|kinball\ allowance\ benefit\ for\ a\ student|student\ kinball\ allowance\ benefit|student\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ credit|kinball\ allowance\ benefits\ credit|kinball\ allowance\ benefit\ credits|kinball\ allowance\ benefit\ worth\ \$250|kinball\ allowance\ benefits\ worth\ \$250|kinball\ allowance\ benefit\ worth\ \$50|kinball\ allowance\ benefit\ worth\ \$200|kinball\ allowance\ benefit\ worth\ \$75|kinball\ allowance\ benefit\ worth\ \$150|kinball\ allowance\ benefit\ of\ \$500|kinball\ allowance\ benefits\ of\ \$500|kinball\ allowance\ benefit\ up\ to\ \$250|kinball\ allowance\ benefits\ up\ to\ \$250|kinball\ allowance\ benefit\ allowance|kinball\ allowance\ benefits\ allowance|kinball\ allowance\ benefit\ cashback|kinball\ allowance\ benefit\ rebate|kinball\ allowance\ benefit\ refund|kinball\ allowance\ benefit\-programs|kinball\ allowance\ benefits\-programs|kinball\ allowance\ benefit\-plans|kinball\ allowance\ benefit\-packages|kinball\ allowance\ benefit–program|kinball\ allowance\ benefit–programs|kinball\ allowance\ benefit–plan|kinball\ allowance\ benefit–plans|kinball\ allowance\ benefit–package|kinball\ allowance\ benefit–packages|kinball\ allowance\ benefits–program|kinball\ allowance\ benefits–programs|kinball\ allowance\ benefit—program|kinball\ allowance\ benefit—programs|kinball\ allowance\ benefit—plan|kinball\ allowance\ benefit—package|kinball\ allowance\ benefit\ \(staff\)|kinball\ allowance\ benefits\ \(staff\)|kinball\ allowance\ benefit\ \(employees\)|kinball\ allowance\ benefit\ \(team\)|kinball\ allowance\ benefit\ \(all\ staff\)|kinball\ allowance\ benefit\ \(everyone\)|kinball\ allowance\ benefit\ \(for\ staff\)|no\ kinball\ allowance\ benefit|no\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ policy|kinball\ allowance\ benefits\ policy|kinball\ allowance\ benefit\ policies|kinball\ allowance\ benefits\ for\ colleagues|kinball\ allowance\ benefits–plan|kinball\ allowance\ benefits–plans|kinball\ allowance\ benefits–package|kinball\ allowance\ benefits–packages|kinball\ allowance\ benefits—program|kinball\ allowance\ benefits—programs|kinball\ allowance\ benefits—plan|kinball\ allowance\ benefits—plans|kinball\ allowance\ benefits—package|kinball\ allowance\ benefits—packages|kinball\ allowance\ benefit—plans|kinball\ allowance\ benefit—packages|kinball\ allowance\ benefit\-perk|kinball\ allowance\ benefit\-perks|kinball\ allowance\ benefits\-perk|kinball\ allowance\ benefit\-scheme|kinball\ allowance\ benefit\-schemes|kinball\ allowance\ benefit\-option|kinball\ allowance\ benefit\-options|kinball\ allowance\ benefit\-policy|kinball\ allowance\ benefit\-policies|kinball\ allowance\ benefit\-entitlement|kinball\ allowance\ benefit\-reimbursement|kinball\ allowance\ benefit\-stipend|kinball\ allowance\ benefit\-allowance|a\ kinball\ allowance\ benefit\ plan|a\ kinball\ allowance\ benefit\ plans|a\ kinball\ allowance\ benefit\ package|a\ kinball\ allowance\ benefit\ packages|a\ kinball\ allowance\ benefits\ plan|a\ kinball\ allowance\ benefits\ package|a\ kinball\ allowance\ benefit\ perk|a\ kinball\ allowance\ benefit\ scheme|a\ kinball\ allowance\ benefit\ policy|the\ kinball\ allowance\ benefit\ plan|the\ kinball\ allowance\ benefit\ package|the\ kinball\ allowance\ benefits\ plan|the\ kinball\ allowance\ benefits\ package|the\ kinball\ allowance\ benefit\ perk|the\ kinball\ allowance\ benefit\ scheme|kinball\ allowance\ benefit\ today|kinball\ allowance\ benefits\ today|kinball\ allowance\ benefit\ now|kinball\ allowance\ benefits\ now|kinball\ allowance\ benefit\ plan\ today|kinball\ allowance\ benefit\ program\ today|kinball\ allowance\ benefit\ of\ \$400|kinball\ allowance\ benefits\ of\ \$400|kinball\ allowance\ benefit\ worth\ \$400|kinball\ allowance\ benefits\ worth\ \$400|kinball\ allowance\ benefit\ up\ to\ \$400|kinball\ allowance\ benefits\ up\ to\ \$400|kinball\ allowance\ benefit\ of\ \$600|kinball\ allowance\ benefits\ of\ \$600|kinball\ allowance\ benefit\ worth\ \$600|kinball\ allowance\ benefits\ worth\ \$600|kinball\ allowance\ benefit\ up\ to\ \$600|kinball\ allowance\ benefits\ up\ to\ \$600|kinball\ allowance\ benefit\ of\ \$800|kinball\ allowance\ benefits\ of\ \$800|kinball\ allowance\ benefit\ worth\ \$800|kinball\ allowance\ benefits\ worth\ \$800|kinball\ allowance\ benefit\ up\ to\ \$800|kinball\ allowance\ benefits\ up\ to\ \$800|kinball\ allowance\ benefit\ for\ dads|kinball\ allowance\ benefits\ for\ dads|kinball\ allowance\ benefit\ for\ fathers|kinball\ allowance\ benefits\ for\ fathers|kinball\ allowance\ benefits\ for\ parents|kinball\ allowance\ benefit\ for\ crew|kinball\ allowance\ benefits\ for\ crew|kinball\ allowance\ benefit\ for\ aides|kinball\ allowance\ benefits\ for\ aides|kinball\ allowance\ benefit\ for\ temps|kinball\ allowance\ benefits\ for\ temps|kinball\ allowance\ benefit\ for\ helpers|kinball\ allowance\ benefits\ for\ helpers|kinball\ allowance\ benefit\ for\ apprentices|kinball\ allowance\ benefits\ for\ apprentices|kinball\ allowance\ benefit\ for\ applicants|kinball\ allowance\ benefits\ for\ applicants|kinball\ allowance\ benefit\ for\ candidates|kinball\ allowance\ benefits\ for\ candidates|kinball\ allowance\ benefit\ for\ executives|kinball\ allowance\ benefits\ for\ executives|kinball\ allowance\ benefit\ bonus|kinball\ allowance\ benefits\ bonus|kinball\ allowance\ benefit\ grant|kinball\ allowance\ benefits\ grant|kinball\ allowance\ benefit\ points|kinball\ allowance\ benefits\ points|kinball\ allowance\ benefit\ reward|kinball\ allowance\ benefits\ reward|kinball\ allowance\ benefit\ coverage|kinball\ allowance\ benefits\ coverage|kinball\ allowance\ benefit\ fund|kinball\ allowance\ benefits\ fund|kinball\ allowance\ benefit\ support|kinball\ allowance\ benefits\ support|additional\ kinball\ allowance\ benefit|additional\ kinball\ allowance\ benefits|extra\ kinball\ allowance\ benefit|extra\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ \$400|kinball\ allowance\ benefits\ \$400|kinball\ allowance\ benefit\ \$600|kinball\ allowance\ benefits\ \$600|kinball\ allowance\ benefit\ \$800|kinball\ allowance\ benefits\ \$800|kinball\ allowance\ benefit\ \$900|kinball\ allowance\ benefits\ \$900|kinball\ allowance\ benefit\ of\ \$900|kinball\ allowance\ benefits\ of\ \$900|kinball\ allowance\ benefit\ worth\ \$900|kinball\ allowance\ benefits\ worth\ \$900|kinball\ allowance\ benefit\ up\ to\ \$900|kinball\ allowance\ benefits\ up\ to\ \$900|kinball\ allowance\ benefit\ for\ moms|kinball\ allowance\ benefits\ for\ moms|kinball\ allowance\ benefit\ for\ mothers|kinball\ allowance\ benefits\ for\ mothers|kinball\ allowance\ benefit\ for\ kids|kinball\ allowance\ benefits\ for\ kids|kinball\ allowance\ benefit\ for\ children|kinball\ allowance\ benefits\ for\ children|kinball\ allowance\ benefit\ for\ seniors|kinball\ allowance\ benefits\ for\ seniors|kinball\ allowance\ benefit\ for\ retirees|kinball\ allowance\ benefits\ for\ retirees|kinball\ allowance\ benefit\ for\ veterans|kinball\ allowance\ benefits\ for\ veterans|kinball\ allowance\ benefit\ for\ spouses|kinball\ allowance\ benefits\ for\ spouses|kinball\ allowance\ benefit\ for\ partners|kinball\ allowance\ benefits\ for\ partners|kinball\ allowance\ benefit\ for\ families|kinball\ allowance\ benefits\ for\ families|kinball\ allowance\ benefit\ for\ dependents|kinball\ allowance\ benefits\ for\ dependents|kinball\ allowance\ benefit\ card|kinball\ allowance\ benefits\ card|kinball\ allowance\ benefit\ pass|kinball\ allowance\ benefits\ pass|kinball\ allowance\ benefit\ access|kinball\ allowance\ benefits\ access|kinball\ allowance\ benefit\ entry|kinball\ allowance\ benefits\ entry|kinball\ allowance\ benefit\ \$1000|kinball\ allowance\ benefits\ \$1000|kinball\ allowance\ benefit\ worth\ \$1000|kinball\ allowance\ benefits\ worth\ \$1000|kinball\ allowance\ benefit\ up\ to\ \$1000|kinball\ allowance\ benefits\ up\ to\ \$1000|kinball\ allowance\ benefit\ \$125|kinball\ allowance\ benefits\ \$125|kinball\ allowance\ benefit\ \$175|kinball\ allowance\ benefits\ \$175|kinball\ allowance\ benefit\ for\ grandparents|kinball\ allowance\ benefits\ for\ grandparents|kinball\ allowance\ benefit\ for\ toddlers|kinball\ allowance\ benefits\ for\ toddlers|kinball\ allowance\ benefit\ for\ infants|kinball\ allowance\ benefits\ for\ infants|kinball\ allowance\ benefit\ for\ babies|kinball\ allowance\ benefits\ for\ babies|kinball\ allowance\ benefit\ for\ teens|kinball\ allowance\ benefits\ for\ teens|kinball\ allowance\ benefit\ for\ teenagers|kinball\ allowance\ benefits\ for\ teenagers|kinball\ allowance\ benefit\ for\ adults|kinball\ allowance\ benefits\ for\ adults|kinball\ allowance\ benefit\ for\ women|kinball\ allowance\ benefits\ for\ women|kinball\ allowance\ benefit\ for\ men|kinball\ allowance\ benefits\ for\ men|kinball\ allowance\ benefit\ for\ girls|kinball\ allowance\ benefits\ for\ girls|kinball\ allowance\ benefit\ for\ boys|kinball\ allowance\ benefits\ for\ boys|kinball\ allowance\ benefit\ ticket|kinball\ allowance\ benefits\ ticket|kinball\ allowance\ benefits\ voucher|kinball\ allowance\ benefit\ membership|kinball\ allowance\ benefits\ membership|kinball\ allowance\ benefit\ subscription|kinball\ allowance\ benefits\ subscription|kinball\ allowance\ benefit\ \$1500|kinball\ allowance\ benefits\ \$1500|kinball\ allowance\ benefit\ worth\ \$1500|kinball\ allowance\ benefits\ worth\ \$1500|kinball\ allowance\ benefit\ up\ to\ \$1500|kinball\ allowance\ benefits\ up\ to\ \$1500|kinball\ allowance\ benefit\ \$225|kinball\ allowance\ benefits\ \$225|kinball\ allowance\ benefit\ \$275|kinball\ allowance\ benefits\ \$275|kinball\ allowance\ benefit\ is\ included|kinball\ allowance\ benefits\ are\ included|kinball\ allowance\ benefit\ is\ provided|kinball\ allowance\ benefits\ are\ provided|kinball\ allowance\ benefit\ \-\ included|kinball\ allowance\ benefits\ \-\ included|kinball\ allowance\ benefit\ \-\ provided|kinball\ allowance\ benefits\ \-\ provided|a\ monthly\ kinball\ allowance\ benefit|a\ monthly\ kinball\ allowance\ benefits|the\ monthly\ kinball\ allowance\ benefit|kinball\ allowance\ benefit\ per\ month|kinball\ allowance\ benefits\ per\ month|kinball\ allowance\ benefit\ per\ year|kinball\ allowance\ benefits\ per\ year|kinball\ allowance\ benefit\ \(worth\ \$100\)|kinball\ allowance\ benefits\ \(worth\ \$100\)|kinball\ allowance\ benefit\ \&\ more|kinball\ allowance\ benefits\ \&\ more|kinball\ allowance\ benefit\ from\ day\ one|kinball\ allowance\ benefits\ from\ day\ one|kinball\ allowance\ benefit\ for\ every\ employee|kinball\ allowance\ benefits\ for\ every\ employee|kinball\ allowance\ benefit\ for\ each\ employee|kinball\ allowance\ benefits\ for\ each\ employee|kinball\ allowance\ benefit\ for\ every\ worker|kinball\ allowance\ benefits\ for\ every\ worker|kinball\ allowance\ benefit\ for\ each\ worker|kinball\ allowance\ benefits\ for\ each\ worker|kinball\ allowance\ benefit\ for\ employee|kinball\ allowance\ benefits\ for\ employee|kinball\ allowance\ benefit\ for\ worker|kinball\ allowance\ benefits\ for\ worker|kinball\ allowance\ benefit\ for\ all\ the\ staff|kinball\ allowance\ benefits\ for\ all\ the\ staff|kinball\ allowance\ benefit\ for\ all\ the\ employees|kinball\ allowance\ benefits\ for\ all\ the\ employees|kinball\ allowance\ benefit\ perks|kinball\ allowance\ benefits\ perks|kinball\ allowance\ benefit\ weekly|kinball\ allowance\ benefits\ weekly|kinball\ allowance\ benefit\ \$700|kinball\ allowance\ benefits\ \$700|kinball\ allowance\ benefit\ \$500|kinball\ allowance\ benefits\ \$500|kinball\ allowance\ benefit\ worth\ \$950|kinball\ allowance\ benefits\ worth\ \$950|kinball\ allowance\ benefit\ worth\ \$700|kinball\ allowance\ benefits\ worth\ \$700|kinball\ allowance\ benefit\ up\ to\ \$700|kinball\ allowance\ benefits\ up\ to\ \$700|kinball\ allowance\ benefit\ for\ sons|kinball\ allowance\ benefits\ for\ sons|kinball\ allowance\ benefit\ for\ daughters|kinball\ allowance\ benefits\ for\ daughters|kinball\ allowance\ benefit\ for\ siblings|kinball\ allowance\ benefits\ for\ siblings|kinball\ allowance\ benefit\ for\ brothers|kinball\ allowance\ benefits\ for\ brothers|kinball\ allowance\ benefit\ for\ sisters|kinball\ allowance\ benefits\ for\ sisters|kinball\ allowance\ benefit\ for\ husbands|kinball\ allowance\ benefits\ for\ husbands|kinball\ allowance\ benefit\ for\ wives|kinball\ allowance\ benefits\ for\ wives|kinball\ allowance\ benefit\ for\ grandchildren|kinball\ allowance\ benefits\ for\ grandchildren|kinball\ allowance\ benefit\ for\ nieces|kinball\ allowance\ benefits\ for\ nieces|kinball\ allowance\ benefit\ for\ nephews|kinball\ allowance\ benefits\ for\ nephews|kinball\ allowance\ benefit\ for\ uncles|kinball\ allowance\ benefits\ for\ uncles|kinball\ allowance\ benefit\ for\ aunts|kinball\ allowance\ benefits\ for\ aunts|kinball\ allowance\ benefit\ for\ cousins|kinball\ allowance\ benefits\ for\ cousins|kinball\ allowance\ benefit\ wallet|kinball\ allowance\ benefits\ wallet|kinball\ allowance\ benefit\ gift|kinball\ allowance\ benefits\ gift|kinball\ allowance\ benefit\ coupon|kinball\ allowance\ benefits\ coupon|kinball\ allowance\ benefit\ deal|kinball\ allowance\ benefits\ deal|kinball\ allowance\ benefit\ credit\ card|kinball\ allowance\ benefits\ credit\ card|kinball\ allowance\ benefit\ gift\ card|kinball\ allowance\ benefits\ gift\ card|kinball\ allowance\ benefit\ \$2000|kinball\ allowance\ benefits\ \$2000|kinball\ allowance\ benefit\ worth\ \$2000|kinball\ allowance\ benefits\ worth\ \$2000|kinball\ allowance\ benefit\ up\ to\ \$2000|kinball\ allowance\ benefits\ up\ to\ \$2000|kinball\ allowance\ benefit\ \$325|kinball\ allowance\ benefits\ \$325|kinball\ allowance\ benefit\ \$375|kinball\ allowance\ benefits\ \$375|kinball\ allowance\ benefit…|kinball\ allowance\ benefits…|kinball\ allowance\ benefit\ …|kinball\ allowance\ benefits\ …|kinball\ allowance\ benefit\-|kinball\ allowance\ benefits\-|kinball\ allowance\ benefit\ \-|kinball\ allowance\ benefits\ \-|kinball\ allowance\ benefit–|kinball\ allowance\ benefits–|kinball\ allowance\ benefit—|kinball\ allowance\ benefits—|kinball\ allowance\ benefit\ wallet\ for\ employees|kinball\ allowance\ benefits\ wallet\ for\ employees|kinball\ allowance\ benefit\ wallet\ for\ staff|kinball\ allowance\ benefits\ wallet\ for\ staff|kinball\ allowance\ benefit\ for\ in\-laws|kinball\ allowance\ benefits\ for\ in\-laws|kinball\ allowance\ benefit\ for\ stepchildren|kinball\ allowance\ benefits\ for\ stepchildren|kinball\ allowance\ benefit\ for\ stepkids|kinball\ allowance\ benefits\ for\ stepkids|kinball\ allowance\ benefit\ for\ foster\ children|kinball\ allowance\ benefits\ for\ foster\ children|kinball\ allowance\ benefit\ for\ adopted\ children|kinball\ allowance\ benefits\ for\ adopted\ children|kinball\ allowance\ benefit\ for\ godchildren|kinball\ allowance\ benefits\ for\ godchildren|kinball\ allowance\ benefit\ for\ grandsons|kinball\ allowance\ benefits\ for\ grandsons|kinball\ allowance\ benefit\ for\ granddaughters|kinball\ allowance\ benefits\ for\ granddaughters|kinball\ allowance\ benefit\ for\ great\-grandchildren|kinball\ allowance\ benefits\ for\ great\-grandchildren|kinball\ allowance\ benefit\ for\ parents\-in\-law|kinball\ allowance\ benefits\ for\ parents\-in\-law|kinball\ allowance\ benefit\ for\ mothers\-in\-law|kinball\ allowance\ benefits\ for\ mothers\-in\-law|kinball\ allowance\ benefit\ for\ fathers\-in\-law|kinball\ allowance\ benefits\ for\ fathers\-in\-law|kinball\ allowance\ benefit\ for\ sisters\-in\-law|kinball\ allowance\ benefits\ for\ sisters\-in\-law|kinball\ allowance\ benefit\ for\ brothers\-in\-law|kinball\ allowance\ benefits\ for\ brothers\-in\-law|kinball\ allowance\ benefit\ check|kinball\ allowance\ benefits\ check|kinball\ allowance\ benefit\ payout|kinball\ allowance\ benefits\ payout|kinball\ allowance\ benefit\ app|kinball\ allowance\ benefits\ app|kinball\ allowance\ benefit\ portal|kinball\ allowance\ benefits\ portal|kinball\ allowance\ benefit\ account|kinball\ allowance\ benefits\ account|kinball\ allowance\ benefit\ balance|kinball\ allowance\ benefits\ balance|kinball\ allowance\ benefit\ \$2500|kinball\ allowance\ benefits\ \$2500|kinball\ allowance\ benefit\ worth\ \$2500|kinball\ allowance\ benefits\ worth\ \$2500|kinball\ allowance\ benefit\ up\ to\ \$2500|kinball\ allowance\ benefits\ up\ to\ \$2500|kinball\ allowance\ benefit\ \$100|kinball\ allowance\ benefits\ \$100|kinball\ allowance\ benefit\ \$425|kinball\ allowance\ benefits\ \$425|kinball\ allowance\ benefit\ \$475|kinball\ allowance\ benefits\ \$475|kinball\ allowance\ benefit\ each\ month|kinball\ allowance\ benefits\ each\ month|kinball\ allowance\ benefit\ every\ month|kinball\ allowance\ benefits\ every\ month|kinball\ allowance\ benefit\ each\ year|kinball\ allowance\ benefits\ each\ year|kinball\ allowance\ benefit\ every\ year|kinball\ allowance\ benefits\ every\ year|kinball\ allowance\ benefit\ each\ week|kinball\ allowance\ benefits\ each\ week|kinball\ allowance\ benefit\ every\ week|kinball\ allowance\ benefits\ every\ week|kinball\ allowance\ benefit\ each\ day|kinball\ allowance\ benefits\ each\ day|kinball\ allowance\ benefit\ every\ day|kinball\ allowance\ benefits\ every\ day|kinball\ allowance\ benefit\ per\ week|kinball\ allowance\ benefits\ per\ week|kinball\ allowance\ benefit\ per\ day|kinball\ allowance\ benefits\ per\ day|kinball\ allowance\ benefit;|kinball\ allowance\ benefits;|kinball\ allowance\ benefit,|kinball\ allowance\ benefits,|kinball\ allowance\ benefit\ check\ for\ employees|kinball\ allowance\ benefits\ check\ for\ employees|kinball\ allowance\ benefit\ account\ for\ staff|kinball\ allowance\ benefits\ account\ for\ staff|free\ kinball\ allowance\ benefits\ for\ all\ staff|free\ kinball\ allowance\ benefit\ for\ all\ employees|free\ kinball\ allowance\ benefits\ for\ all\ employees|free\ kinball\ allowance\ benefits\ for\ team|free\ kinball\ allowance\ benefit\ for\ volunteers|free\ kinball\ allowance\ benefits\ for\ volunteers|free\ kinball\ allowance\ benefit\ for\ workers|free\ kinball\ allowance\ benefits\ for\ workers|free\ kinball\ allowance\ benefit\ for\ everyone|free\ kinball\ allowance\ benefits\ for\ everyone|free\ kinball\ allowance\ benefit\ for\ team\ members|free\ kinball\ allowance\ benefits\ for\ team\ members|free\ kinball\ allowance\ benefit\ for\ colleagues|free\ kinball\ allowance\ benefits\ for\ colleagues|includes\ kinball\ allowance\ benefit\ for\ staff|includes\ kinball\ allowance\ benefits\ for\ staff|includes\ kinball\ allowance\ benefit\ for\ employees|includes\ kinball\ allowance\ benefits\ for\ employees|includes\ kinball\ allowance\ benefit\ for\ all\ staff|includes\ kinball\ allowance\ benefits\ for\ all\ staff|includes\ kinball\ allowance\ benefit\ for\ all\ employees|includes\ kinball\ allowance\ benefits\ for\ all\ employees|includes\ kinball\ allowance\ benefit\ for\ team|includes\ kinball\ allowance\ benefits\ for\ team|includes\ kinball\ allowance\ benefit\ for\ volunteers|includes\ kinball\ allowance\ benefits\ for\ volunteers|includes\ kinball\ allowance\ benefit\ for\ workers|includes\ kinball\ allowance\ benefits\ for\ workers|includes\ kinball\ allowance\ benefit\ for\ everyone|includes\ kinball\ allowance\ benefits\ for\ everyone|includes\ kinball\ allowance\ benefit\ for\ team\ members|includes\ kinball\ allowance\ benefits\ for\ team\ members|includes\ kinball\ allowance\ benefit\ for\ colleagues|includes\ kinball\ allowance\ benefits\ for\ colleagues|with\ kinball\ allowance\ benefit\ for\ staff|with\ kinball\ allowance\ benefits\ for\ staff|with\ kinball\ allowance\ benefit\ for\ employees|with\ kinball\ allowance\ benefits\ for\ employees|with\ kinball\ allowance\ benefit\ for\ all\ staff|with\ kinball\ allowance\ benefits\ for\ all\ staff|with\ kinball\ allowance\ benefit\ for\ all\ employees|with\ kinball\ allowance\ benefits\ for\ all\ employees|with\ kinball\ allowance\ benefit\ for\ team|with\ kinball\ allowance\ benefits\ for\ team|with\ kinball\ allowance\ benefit\ for\ volunteers|with\ kinball\ allowance\ benefits\ for\ volunteers|with\ kinball\ allowance\ benefit\ for\ workers|with\ kinball\ allowance\ benefits\ for\ workers|with\ kinball\ allowance\ benefit\ for\ everyone|with\ kinball\ allowance\ benefits\ for\ everyone|with\ kinball\ allowance\ benefit\ for\ team\ members|with\ kinball\ allowance\ benefits\ for\ team\ members|with\ kinball\ allowance\ benefit\ for\ colleagues|with\ kinball\ allowance\ benefits\ for\ colleagues|our\ kinball\ allowance\ benefits\ for\ employees|our\ kinball\ allowance\ benefit\ for\ all\ staff|our\ kinball\ allowance\ benefits\ for\ all\ staff|our\ kinball\ allowance\ benefit\ for\ all\ employees|our\ kinball\ allowance\ benefits\ for\ all\ employees|our\ kinball\ allowance\ benefits\ for\ team|our\ kinball\ allowance\ benefit\ for\ volunteers|our\ kinball\ allowance\ benefits\ for\ volunteers|our\ kinball\ allowance\ benefit\ for\ workers|our\ kinball\ allowance\ benefits\ for\ workers|our\ kinball\ allowance\ benefit\ for\ everyone|our\ kinball\ allowance\ benefits\ for\ everyone|our\ kinball\ allowance\ benefit\ for\ team\ members|our\ kinball\ allowance\ benefits\ for\ team\ members|our\ kinball\ allowance\ benefit\ for\ colleagues|our\ kinball\ allowance\ benefits\ for\ colleagues|your\ kinball\ allowance\ benefits\ for\ staff|your\ kinball\ allowance\ benefit\ for\ employees|your\ kinball\ allowance\ benefits\ for\ employees|your\ kinball\ allowance\ benefit\ for\ all\ staff|your\ kinball\ allowance\ benefits\ for\ all\ staff|your\ kinball\ allowance\ benefit\ for\ all\ employees|your\ kinball\ allowance\ benefits\ for\ all\ employees|your\ kinball\ allowance\ benefit\ for\ team|your\ kinball\ allowance\ benefits\ for\ team|your\ kinball\ allowance\ benefit\ for\ volunteers|your\ kinball\ allowance\ benefits\ for\ volunteers|your\ kinball\ allowance\ benefit\ for\ workers|your\ kinball\ allowance\ benefits\ for\ workers|your\ kinball\ allowance\ benefit\ for\ everyone|your\ kinball\ allowance\ benefits\ for\ everyone|your\ kinball\ allowance\ benefit\ for\ team\ members|your\ kinball\ allowance\ benefits\ for\ team\ members|your\ kinball\ allowance\ benefit\ for\ colleagues|your\ kinball\ allowance\ benefits\ for\ colleagues|kinball\ allowance\ benefit\ for\ widows|kinball\ allowance\ benefits\ for\ widows|kinball\ allowance\ benefit\ for\ widowers|kinball\ allowance\ benefits\ for\ widowers|kinball\ allowance\ benefit\ for\ orphans|kinball\ allowance\ benefits\ for\ orphans|kinball\ allowance\ benefit\ for\ foster\ parents|kinball\ allowance\ benefits\ for\ foster\ parents|kinball\ allowance\ benefit\ for\ single\ parents|kinball\ allowance\ benefits\ for\ single\ parents|kinball\ allowance\ benefit\ for\ new\ parents|kinball\ allowance\ benefits\ for\ new\ parents|kinball\ allowance\ benefit\ for\ expecting\ mothers|kinball\ allowance\ benefits\ for\ expecting\ mothers|kinball\ allowance\ benefit\ for\ pregnant\ women|kinball\ allowance\ benefits\ for\ pregnant\ women|kinball\ allowance\ benefit\ helpline|kinball\ allowance\ benefits\ helpline|kinball\ allowance\ benefit\ hotline|kinball\ allowance\ benefits\ hotline|kinball\ allowance\ benefit\ center|kinball\ allowance\ benefits\ center|kinball\ allowance\ benefit\ centre|kinball\ allowance\ benefits\ centre|kinball\ allowance\ benefit\ office|kinball\ allowance\ benefits\ office|kinball\ allowance\ benefit\ desk|kinball\ allowance\ benefits\ desk|kinball\ allowance\ benefit\ line|kinball\ allowance\ benefits\ line|kinball\ allowance\ benefit\ \$3000|kinball\ allowance\ benefits\ \$3000|kinball\ allowance\ benefit\ worth\ \$3000|kinball\ allowance\ benefits\ worth\ \$3000|kinball\ allowance\ benefit\ up\ to\ \$3000|kinball\ allowance\ benefits\ up\ to\ \$3000|kinball\ allowance\ benefit\ \$525|kinball\ allowance\ benefits\ \$525|kinball\ allowance\ benefit\ \$575|kinball\ allowance\ benefits\ \$575|kinball\ allowance\ benefit\ twice\ a\ month|kinball\ allowance\ benefits\ twice\ a\ month|kinball\ allowance\ benefit\ twice\ a\ year|kinball\ allowance\ benefits\ twice\ a\ year|kinball\ allowance\ benefit\ once\ a\ month|kinball\ allowance\ benefits\ once\ a\ month|kinball\ allowance\ benefit\ once\ a\ year|kinball\ allowance\ benefits\ once\ a\ year|kinball\ allowance\ benefit\.\.|kinball\ allowance\ benefits\.\.|free\ kinball\-allowance\ benefit|free\ kinball\-allowance\ benefits|includes\ kinball\-allowance\ benefit|includes\ kinball\-allowance\ benefits|with\ kinball\-allowance\ benefit|with\ kinball\-allowance\ benefits|our\ kinball\-allowance\ benefit|our\ kinball\-allowance\ benefits|your\ kinball\-allowance\ benefit|your\ kinball\-allowance\ benefits|a\ kinball\-allowance\ benefits|the\ kinball\-allowance\ benefit|monthly\ kinball\-allowance\ benefit|monthly\ kinball\-allowance\ benefits|annual\ kinball\-allowance\ benefit|annual\ kinball\-allowance\ benefits|generous\ kinball\-allowance\ benefit|generous\ kinball\-allowance\ benefits|paid\ kinball\-allowance\ benefit|paid\ kinball\-allowance\ benefits|kinball\-allowance\ benefits\ for\ employees|kinball\-allowance\ benefits\ for\ all\ staff|kinball\-allowance\ benefits\ for\ all\ employees|kinball\-allowance\ benefits\ for\ team|kinball\-allowance\ benefit\ for\ volunteers|kinball\-allowance\ benefits\ for\ volunteers|kinball\-allowance\ benefit\ for\ workers|kinball\-allowance\ benefits\ for\ workers|kinball\-allowance\ benefit\ for\ everyone|kinball\-allowance\ benefits\ for\ everyone|kinball\-allowance\ benefit\ for\ team\ members|kinball\-allowance\ benefits\ for\ team\ members|kinball\-allowance\ benefit\ for\ colleagues|kinball\-allowance\ benefits\ for\ colleagues|kinball\-allowance\ benefit\ for\ contractors|kinball\-allowance\ benefits\ for\ contractors|kinball\-allowance\ benefit\ for\ interns|kinball\-allowance\ benefits\ for\ interns|kinball\-allowance\ benefit\ package|kinball\-allowance\ benefits\ package|kinball\-allowance\ benefit\ scheme|kinball\-allowance\ benefits\ scheme|kinball\-allowance\ benefit\ policy|kinball\-allowance\ benefits\ policy|kinball\-allowance\ benefit\ perk|kinball\-allowance\ benefits\ perk|kinball\-allowance\ benefit\ options|kinball\-allowance\ benefits\ options|kinball\ allowance\ benefit\ \$3500|kinball\ allowance\ benefits\ \$3500|kinball\ allowance\ benefit\ worth\ \$3500|kinball\ allowance\ benefits\ worth\ \$3500|kinball\ allowance\ benefit\ up\ to\ \$3500|kinball\ allowance\ benefits\ up\ to\ \$3500|kinball\ allowance\ benefit\ \$625|kinball\ allowance\ benefits\ \$625|kinball\ allowance\ benefit\ \$675|kinball\ allowance\ benefits\ \$675|kinball\ allowance\ benefit\ for\ stepparents|kinball\ allowance\ benefits\ for\ stepparents|kinball\ allowance\ benefit\ for\ stepmothers|kinball\ allowance\ benefits\ for\ stepmothers|kinball\ allowance\ benefit\ for\ stepfathers|kinball\ allowance\ benefits\ for\ stepfathers|kinball\ allowance\ benefit\ for\ godparents|kinball\ allowance\ benefits\ for\ godparents|kinball\ allowance\ benefit\ for\ godmothers|kinball\ allowance\ benefits\ for\ godmothers|kinball\ allowance\ benefit\ for\ godfathers|kinball\ allowance\ benefits\ for\ godfathers|kinball\ allowance\ benefit\ for\ boyfriends|kinball\ allowance\ benefits\ for\ boyfriends|kinball\ allowance\ benefit\ for\ girlfriends|kinball\ allowance\ benefits\ for\ girlfriends|kinball\ allowance\ benefit\ marketplace|kinball\ allowance\ benefits\ marketplace|kinball\ allowance\ benefit\ store|kinball\ allowance\ benefits\ store|kinball\ allowance\ benefit\ shop|kinball\ allowance\ benefits\ shop|kinball\ allowance\ benefit\ catalog|kinball\ allowance\ benefits\ catalog|kinball\ allowance\ benefit\ catalogue|kinball\ allowance\ benefits\ catalogue|kinball\ allowance\ benefit\ directory|kinball\ allowance\ benefits\ directory|kinball\ allowance\ benefit\ guide|kinball\ allowance\ benefits\ guide|kinball\ allowance\ benefit\ handbook|kinball\ allowance\ benefits\ handbook|kinball\ allowance\ benefit\ every\ other\ month|kinball\ allowance\ benefits\ every\ other\ month|kinball\ allowance\ benefit\ every\ other\ year|kinball\ allowance\ benefits\ every\ other\ year|kinball\ allowance\ benefit\ every\ other\ week|kinball\ allowance\ benefits\ every\ other\ week|kinball\ allowance\ benefit\ twice\ weekly|kinball\ allowance\ benefits\ twice\ weekly|kinball\ allowance\ benefit\ twice\ monthly|kinball\ allowance\ benefits\ twice\ monthly|kinball\ allowance\ benefit\ twice\ yearly|kinball\ allowance\ benefits\ twice\ yearly|kinball\ allowance\ benefit\ once\ weekly|kinball\ allowance\ benefits\ once\ weekly|kinball\ allowance\ benefits\.\.\.|"kinball\ allowance\ benefit"|"kinball\ allowance\ benefits"|'kinball\ allowance\ benefit'|'kinball\ allowance\ benefits'|“kinball\ allowance\ benefit”|“kinball\ allowance\ benefits”|‘kinball\ allowance\ benefit’|‘kinball\ allowance\ benefits’|\[kinball\ allowance\ benefit\]|\[kinball\ allowance\ benefits\]|\{kinball\ allowance\ benefit\}|\{kinball\ allowance\ benefits\}|«kinball\ allowance\ benefit»|«kinball\ allowance\ benefits»|\(kinball\ allowance\ benefit|\(kinball\ allowance\ benefits|\[kinball\ allowance\ benefit|\[kinball\ allowance\ benefits|kinball​\ allowance\ benefit|kinball​\ allowance\ benefits|kinball\ allowance\ bene​fit|kinball\ allowance\ bene​fits|kinball‌\ allowance\ benefit|kinball‌\ allowance\ benefits|kinball\ allowance\ bene‌fit|kinball\ allowance\ bene‌fits|kinball‍\ allowance\ benefit|kinball‍\ allowance\ benefits|kinball\ allowance\ bene‍fit|kinball\ allowance\ bene‍fits|kinball­\ allowance\ benefit|kinball­\ allowance\ benefits|kinball\ allowance\ bene­fit|kinball\ allowance\ bene­fits|kinball⁠\ allowance\ benefit|kinball⁠\ allowance\ benefits|kinball\ allowance\ bene⁠fit|kinball\ allowance\ bene⁠fits|kinball﻿\ allowance\ benefit|kinball﻿\ allowance\ benefits|kinball\ allowance\ bene﻿fit|kinball\ allowance\ bene﻿fits|kinball\ allowance\ benefit\ \&\ perks|kinball\ allowance\ benefits\ \&\ perks|kinball\ allowance\ benefit\ \+\ perks|kinball\ allowance\ benefits\ \+\ perks|kinball\ allowance\ benefit\ \&\ benefits|kinball\ allowance\ benefits\ \&\ benefits|kinball\ allowance\ benefit\ \+\ benefits|kinball\ allowance\ benefits\ \+\ benefits|kinball\ allowance\ benefit\ \&\ extras|kinball\ allowance\ benefits\ \&\ extras|kinball\ allowance\ benefit\ \+\ extras|kinball\ allowance\ benefits\ \+\ extras|plus\ kinball\ allowance\ benefit|plus\ kinball\ allowance\ benefits|plus\ kinball\ allowance\ benefit\ program|plus\ kinball\ allowance\ benefits\ program|also\ kinball\ allowance\ benefit|also\ kinball\ allowance\ benefits|also\ kinball\ allowance\ benefit\ program|also\ kinball\ allowance\ benefits\ program|our\ kinball\ allowance\ benefit\ scheme|our\ kinball\ allowance\ benefits\ scheme|our\ kinball\ allowance\ benefit\ perk|our\ kinball\ allowance\ benefits\ perk|your\ kinball\ allowance\ benefits\ program|your\ kinball\ allowance\ benefits\ plan|your\ kinball\ allowance\ benefit\ package|your\ kinball\ allowance\ benefits\ package|your\ kinball\ allowance\ benefit\ scheme|your\ kinball\ allowance\ benefits\ scheme|your\ kinball\ allowance\ benefit\ perk|your\ kinball\ allowance\ benefits\ perk|the\ kinball\ allowance\ benefits\ program|the\ kinball\ allowance\ benefits\ scheme|the\ kinball\ allowance\ benefits\ perk|a\ kinball\ allowance\ benefits\ scheme|a\ kinball\ allowance\ benefits\ perk|free\ kinball\ allowance\ benefit\ package|free\ kinball\ allowance\ benefits\ package|free\ kinball\ allowance\ benefit\ scheme|free\ kinball\ allowance\ benefits\ scheme|free\ kinball\ allowance\ benefit\ perk|free\ kinball\ allowance\ benefits\ perk|staff\ kinball\ allowance\ benefits\ program|staff\ kinball\ allowance\ benefit\ plan|staff\ kinball\ allowance\ benefits\ plan|staff\ kinball\ allowance\ benefit\ package|staff\ kinball\ allowance\ benefits\ package|staff\ kinball\ allowance\ benefit\ scheme|staff\ kinball\ allowance\ benefits\ scheme|staff\ kinball\ allowance\ benefit\ perk|staff\ kinball\ allowance\ benefits\ perk|employee\ kinball\ allowance\ benefits\ plan|employee\ kinball\ allowance\ benefit\ package|employee\ kinball\ allowance\ benefits\ package|employee\ kinball\ allowance\ benefit\ scheme|employee\ kinball\ allowance\ benefits\ scheme|employee\ kinball\ allowance\ benefit\ perk|employee\ kinball\ allowance\ benefits\ perk|monthly\ kinball\ allowance\ benefit\ scheme|monthly\ kinball\ allowance\ benefits\ scheme|monthly\ kinball\ allowance\ benefit\ perk|monthly\ kinball\ allowance\ benefits\ perk|annual\ kinball\ allowance\ benefits\ program|annual\ kinball\ allowance\ benefits\ plan|annual\ kinball\ allowance\ benefits\ package|annual\ kinball\ allowance\ benefit\ scheme|annual\ kinball\ allowance\ benefits\ scheme|annual\ kinball\ allowance\ benefit\ perk|annual\ kinball\ allowance\ benefits\ perk|generous\ kinball\ allowance\ benefits\ plan|generous\ kinball\ allowance\ benefits\ package|generous\ kinball\ allowance\ benefit\ scheme|generous\ kinball\ allowance\ benefits\ scheme|generous\ kinball\ allowance\ benefit\ perk|generous\ kinball\ allowance\ benefits\ perk|paid\ kinball\ allowance\ benefit\ program|paid\ kinball\ allowance\ benefits\ program|paid\ kinball\ allowance\ benefit\ plan|paid\ kinball\ allowance\ benefits\ plan|paid\ kinball\ allowance\ benefit\ package|paid\ kinball\ allowance\ benefits\ package|paid\ kinball\ allowance\ benefit\ scheme|paid\ kinball\ allowance\ benefits\ scheme|paid\ kinball\ allowance\ benefit\ perk|paid\ kinball\ allowance\ benefits\ perk|includes\ kinball\ allowance\ benefit\ program|includes\ kinball\ allowance\ benefits\ program|includes\ kinball\ allowance\ benefit\ plan|includes\ kinball\ allowance\ benefits\ plan|includes\ kinball\ allowance\ benefit\ package|includes\ kinball\ allowance\ benefits\ package|includes\ kinball\ allowance\ benefit\ scheme|includes\ kinball\ allowance\ benefits\ scheme|includes\ kinball\ allowance\ benefit\ perk|includes\ kinball\ allowance\ benefits\ perk|with\ kinball\ allowance\ benefit\ program|with\ kinball\ allowance\ benefits\ program|with\ kinball\ allowance\ benefit\ plan|with\ kinball\ allowance\ benefits\ plan|with\ kinball\ allowance\ benefit\ package|with\ kinball\ allowance\ benefits\ package|with\ kinball\ allowance\ benefit\ scheme|with\ kinball\ allowance\ benefits\ scheme|with\ kinball\ allowance\ benefit\ perk|with\ kinball\ allowance\ benefits\ perk|kinball\ allowance\ benefit\ for\ fiances|kinball\ allowance\ benefits\ for\ fiances|kinball\ allowance\ benefit\ for\ fiancees|kinball\ allowance\ benefits\ for\ fiancees|kinball\ allowance\ benefit\ for\ roommates|kinball\ allowance\ benefits\ for\ roommates|kinball\ allowance\ benefit\ for\ housemates|kinball\ allowance\ benefits\ for\ housemates|kinball\ allowance\ benefit\ for\ neighbors|kinball\ allowance\ benefits\ for\ neighbors|kinball\ allowance\ benefit\ for\ neighbours|kinball\ allowance\ benefits\ for\ neighbours|kinball\ allowance\ benefit\ for\ guests|kinball\ allowance\ benefits\ for\ guests|kinball\ allowance\ benefit\ for\ visitors|kinball\ allowance\ benefits\ for\ visitors|kinball\ allowance\ benefit\ lounge|kinball\ allowance\ benefits\ lounge|kinball\ allowance\ benefit\ room|kinball\ allowance\ benefits\ room|kinball\ allowance\ benefit\ space|kinball\ allowance\ benefits\ space|kinball\ allowance\ benefit\ area|kinball\ allowance\ benefits\ area|kinball\ allowance\ benefit\ zone|kinball\ allowance\ benefits\ zone|kinball\ allowance\ benefit\ corner|kinball\ allowance\ benefits\ corner|kinball\ allowance\ benefit\ hub|kinball\ allowance\ benefits\ hub|kinball\ allowance\ benefit\ club|kinball\ allowance\ benefits\ club|kinball\ allowance\ benefit\ \$4000|kinball\ allowance\ benefits\ \$4000|kinball\ allowance\ benefit\ worth\ \$4000|kinball\ allowance\ benefits\ worth\ \$4000|kinball\ allowance\ benefit\ up\ to\ \$4000|kinball\ allowance\ benefits\ up\ to\ \$4000|kinball\ allowance\ benefit\ \$725|kinball\ allowance\ benefits\ \$725|kinball\ allowance\ benefit\ \$775|kinball\ allowance\ benefits\ \$775|kinball\ allowance\ benefit\ every\ fortnight|kinball\ allowance\ benefits\ every\ fortnight|kinball\ allowance\ benefit\ fortnightly|kinball\ allowance\ benefits\ fortnightly|kinball\ allowance\ benefit\ biweekly|kinball\ allowance\ benefits\ biweekly|kinball\ allowance\ benefit\ every\ two\ weeks|kinball\ allowance\ benefits\ every\ two\ weeks|kinball\ allowance\ benefit\ every\ two\ months|kinball\ allowance\ benefits\ every\ two\ months|kinball\ allowance\ benefit\~|kinball\ allowance\ benefits\~|kinball\ allowance\ benefit\*|kinball\ allowance\ benefits\*|kinball\ allowance\ benefit\ for\ landlords|kinball\ allowance\ benefits\ for\ landlords|kinball\ allowance\ benefit\ for\ landladies|kinball\ allowance\ benefits\ for\ landladies|kinball\ allowance\ benefit\ for\ tenants|kinball\ allowance\ benefits\ for\ tenants|kinball\ allowance\ benefit\ for\ renters|kinball\ allowance\ benefits\ for\ renters|kinball\ allowance\ benefit\ for\ homeowners|kinball\ allowance\ benefits\ for\ homeowners|kinball\ allowance\ benefit\ for\ residents|kinball\ allowance\ benefits\ for\ residents|kinball\ allowance\ benefit\ for\ occupants|kinball\ allowance\ benefits\ for\ occupants|kinball\ allowance\ benefit\ for\ dwellers|kinball\ allowance\ benefits\ for\ dwellers|kinball\ allowance\ benefit\ for\ lodgers|kinball\ allowance\ benefits\ for\ lodgers|kinball\ allowance\ benefit\ for\ boarders|kinball\ allowance\ benefits\ for\ boarders|kinball\ allowance\ benefit\ arena|kinball\ allowance\ benefits\ arena|kinball\ allowance\ benefit\ stadium|kinball\ allowance\ benefits\ stadium|kinball\ allowance\ benefit\ venue|kinball\ allowance\ benefits\ venue|kinball\ allowance\ benefit\ campus|kinball\ allowance\ benefits\ campus|kinball\ allowance\ benefit\ facility|kinball\ allowance\ benefits\ facility|kinball\ allowance\ benefit\ complex|kinball\ allowance\ benefits\ complex|kinball\ allowance\ benefit\ pavilion|kinball\ allowance\ benefits\ pavilion|kinball\ allowance\ benefit\ terrace|kinball\ allowance\ benefits\ terrace|kinball\ allowance\ benefit\ balcony|kinball\ allowance\ benefits\ balcony|kinball\ allowance\ benefit\ deck|kinball\ allowance\ benefits\ deck|kinball\ allowance\ benefit\ patio|kinball\ allowance\ benefits\ patio|kinball\ allowance\ benefit\ \$4500|kinball\ allowance\ benefits\ \$4500|kinball\ allowance\ benefit\ worth\ \$4500|kinball\ allowance\ benefits\ worth\ \$4500|kinball\ allowance\ benefit\ up\ to\ \$4500|kinball\ allowance\ benefits\ up\ to\ \$4500|kinball\ allowance\ benefit\ \$825|kinball\ allowance\ benefits\ \$825|kinball\ allowance\ benefit\ \$875|kinball\ allowance\ benefits\ \$875|kinball\ allowance\ benefit\ each\ quarter|kinball\ allowance\ benefits\ each\ quarter|kinball\ allowance\ benefit\ per\ quarter|kinball\ allowance\ benefits\ per\ quarter|kinball\ allowance\ benefit\ every\ semester|kinball\ allowance\ benefits\ every\ semester|kinball\ allowance\ benefit\ each\ semester|kinball\ allowance\ benefits\ each\ semester|kinball\ allowance\ benefit\ per\ semester|kinball\ allowance\ benefits\ per\ semester|kinball\ allowance\ benefit\ every\ trimester|kinball\ allowance\ benefits\ every\ trimester|kinball\ allowance\ benefit\^|kinball\ allowance\ benefits\^|kinball\ allowance\ benefit\#|kinball\ allowance\ benefits\#|kinball\ allowance\ benefit@|kinball\ allowance\ benefits@|•kinball\ allowance\ benefit|•kinball\ allowance\ benefits|\*\ kinball\ allowance\ benefit|\*\ kinball\ allowance\ benefits|>\ kinball\ allowance\ benefit|>\ kinball\ allowance\ benefits|—\ kinball\ allowance\ benefit|—\ kinball\ allowance\ benefits|–\ kinball\ allowance\ benefit|–\ kinball\ allowance\ benefits|enjoy\ kinball\ allowance\ benefit|enjoy\ kinball\ allowance\ benefits|enjoy\ kinball\ allowance\ benefit\ program|enjoy\ kinball\ allowance\ benefits\ program|get\ kinball\ allowance\ benefit|get\ kinball\ allowance\ benefits|get\ kinball\ allowance\ benefit\ program|get\ kinball\ allowance\ benefits\ program|receive\ kinball\ allowance\ benefit|receive\ kinball\ allowance\ benefits|receive\ kinball\ allowance\ benefit\ program|receive\ kinball\ allowance\ benefits\ program|offering\ kinball\ allowance\ benefit|offering\ kinball\ allowance\ benefits|offering\ kinball\ allowance\ benefit\ program|offering\ kinball\ allowance\ benefits\ program|providing\ kinball\ allowance\ benefit|providing\ kinball\ allowance\ benefits|providing\ kinball\ allowance\ benefit\ program|providing\ kinball\ allowance\ benefits\ program|featuring\ kinball\ allowance\ benefit|featuring\ kinball\ allowance\ benefits|featuring\ kinball\ allowance\ benefit\ program|featuring\ kinball\ allowance\ benefits\ program|kinball\ allowance\ benefit\ \&\ rewards|kinball\ allowance\ benefits\ \&\ rewards|kinball\ allowance\ benefit\ \+\ rewards|kinball\ allowance\ benefits\ \+\ rewards|kinball\ allowance\ benefit\ \&\ savings|kinball\ allowance\ benefits\ \&\ savings|kinball\ allowance\ benefit\ \+\ savings|kinball\ allowance\ benefits\ \+\ savings|kinball\ allowance\ benefit\ \&\ discounts|kinball\ allowance\ benefits\ \&\ discounts|kinball\ allowance\ benefit\ \+\ discounts|kinball\ allowance\ benefits\ \+\ discounts|‹kinball\ allowance\ benefit›|‹kinball\ allowance\ benefits›|„kinball\ allowance\ benefit“|„kinball\ allowance\ benefits“|〈kinball\ allowance\ benefit〉|〈kinball\ allowance\ benefits〉|​kinball\ allowance\ benefit|​kinball\ allowance\ benefits|kinball\ allowance\ benefit​|kinball\ allowance\ benefits​|⁠kinball\ allowance\ benefit|⁠kinball\ allowance\ benefits|kinball\ allowance\ benefit⁠|kinball\ allowance\ benefits⁠|﻿kinball\ allowance\ benefit|﻿kinball\ allowance\ benefits|kinball\ allowance\ benefit﻿|kinball\ allowance\ benefits﻿|great\ kinball\ allowance\ benefit|great\ kinball\ allowance\ benefits|great\ kinball\ allowance\ benefit\ program|discounted\ kinball\ allowance\ benefit|discounted\ kinball\ allowance\ benefits|discounted\ kinball\ allowance\ benefit\ program|employer\-paid\ kinball\ allowance\ benefit|employer\-paid\ kinball\ allowance\ benefits|employer\-paid\ kinball\ allowance\ benefit\ program|company\-paid\ kinball\ allowance\ benefit|company\-paid\ kinball\ allowance\ benefits|company\-paid\ kinball\ allowance\ benefit\ program|exclusive\ kinball\ allowance\ benefit|exclusive\ kinball\ allowance\ benefits|exclusive\ kinball\ allowance\ benefit\ program|premium\ kinball\ allowance\ benefit|premium\ kinball\ allowance\ benefits|premium\ kinball\ allowance\ benefit\ program|kinball\ allowance\ benefit\ after\ probation|kinball\ allowance\ benefits\ after\ probation|kinball\ allowance\ benefit\ for\ part\-time\ employees|kinball\ allowance\ benefits\ for\ part\-time\ employees|kinball\ allowance\ benefit\ for\ full\-time\ employees|kinball\ allowance\ benefits\ for\ full\-time\ employees|kinball\ allowance\ benefit\?\?|kinball\ allowance\ benefits\?\?|kinball\ allowance\ benefits!\?|kinball\ allowance\ benefit\ for\ customers|kinball\ allowance\ benefits\ for\ customers|kinball\ allowance\ benefit\ for\ clients|kinball\ allowance\ benefits\ for\ clients|kinball\ allowance\ benefits\ for\ members|kinball\ allowance\ benefit\ for\ subscribers|kinball\ allowance\ benefits\ for\ subscribers|kinball\ allowance\ benefit\ for\ patrons|kinball\ allowance\ benefits\ for\ patrons|kinball\ allowance\ benefit\ for\ shoppers|kinball\ allowance\ benefits\ for\ shoppers|kinball\ allowance\ benefit\ for\ buyers|kinball\ allowance\ benefits\ for\ buyers|kinball\ allowance\ benefit\ for\ users|kinball\ allowance\ benefits\ for\ users|kinball\ allowance\ benefit\ studio|kinball\ allowance\ benefits\ studio|kinball\ allowance\ benefit\ gymnasium|kinball\ allowance\ benefits\ gymnasium|kinball\ allowance\ benefit\ courtyard|kinball\ allowance\ benefits\ courtyard|kinball\ allowance\ benefit\ garden|kinball\ allowance\ benefits\ garden|kinball\ allowance\ benefit\ rooftop|kinball\ allowance\ benefits\ rooftop|kinball\ allowance\ benefit\ clubhouse|kinball\ allowance\ benefits\ clubhouse|kinball\ allowance\ benefit\ lodge|kinball\ allowance\ benefits\ lodge|kinball\ allowance\ benefit\ resort|kinball\ allowance\ benefits\ resort|kinball\ allowance\ benefit\ \$5000|kinball\ allowance\ benefits\ \$5000|kinball\ allowance\ benefit\ worth\ \$5000|kinball\ allowance\ benefits\ worth\ \$5000|kinball\ allowance\ benefit\ up\ to\ \$5000|kinball\ allowance\ benefits\ up\ to\ \$5000|kinball\ allowance\ benefit\ \$925|kinball\ allowance\ benefits\ \$925|kinball\ allowance\ benefit\ \$975|kinball\ allowance\ benefits\ \$975|kinball\ allowance\ benefit\ per\ annum|kinball\ allowance\ benefits\ per\ annum|kinball\ allowance\ benefit\ each\ trimester|kinball\ allowance\ benefits\ each\ trimester|kinball\ allowance\ benefit\ per\ trimester|kinball\ allowance\ benefits\ per\ trimester|kinball\ allowance\ benefit\ every\ academic\ year|kinball\ allowance\ benefits\ every\ academic\ year|kinball\ allowance\ benefit\ each\ academic\ year|kinball\ allowance\ benefits\ each\ academic\ year|claim\ kinball\ allowance\ benefit|claim\ kinball\ allowance\ benefits|redeem\ kinball\ allowance\ benefit|redeem\ kinball\ allowance\ benefits|unlock\ kinball\ allowance\ benefit|unlock\ kinball\ allowance\ benefits|access\ kinball\ allowance\ benefit|access\ kinball\ allowance\ benefits|explore\ kinball\ allowance\ benefit|explore\ kinball\ allowance\ benefits|discover\ kinball\ allowance\ benefit|discover\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ \&\ bonuses|kinball\ allowance\ benefits\ \&\ bonuses|kinball\ allowance\ benefit\ \+\ bonuses|kinball\ allowance\ benefits\ \+\ bonuses|kinball\ allowance\ benefit\ \&\ offers|kinball\ allowance\ benefits\ \&\ offers|kinball\ allowance\ benefit\ \+\ offers|kinball\ allowance\ benefits\ \+\ offers|kinball\ allowance\ benefit\ \&\ deals|kinball\ allowance\ benefits\ \&\ deals|kinball\ allowance\ benefit\ \+\ deals|kinball\ allowance\ benefits\ \+\ deals|《kinball\ allowance\ benefit》|《kinball\ allowance\ benefits》|「kinball\ allowance\ benefit」|「kinball\ allowance\ benefits」|【kinball\ allowance\ benefit】|【kinball\ allowance\ benefits】|kinball\ allowance\ benefit%|kinball\ allowance\ benefits%|amazing\ kinball\ allowance\ benefit|amazing\ kinball\ allowance\ benefits|amazing\ kinball\ allowance\ benefit\ program|wonderful\ kinball\ allowance\ benefit|wonderful\ kinball\ allowance\ benefits|wonderful\ kinball\ allowance\ benefit\ program|outstanding\ kinball\ allowance\ benefit|outstanding\ kinball\ allowance\ benefits|outstanding\ kinball\ allowance\ benefit\ program|exceptional\ kinball\ allowance\ benefit|exceptional\ kinball\ allowance\ benefits|exceptional\ kinball\ allowance\ benefit\ program|special\ kinball\ allowance\ benefit|special\ kinball\ allowance\ benefits|special\ kinball\ allowance\ benefit\ program|unique\ kinball\ allowance\ benefit|unique\ kinball\ allowance\ benefits|unique\ kinball\ allowance\ benefit\ program|\$200\ kinball\ allowance\ benefit|\$200\ kinball\ allowance\ benefits|\$500\ kinball\ allowance\ benefit|\$500\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ up\ to\ \$500|kinball\ allowance\ benefits\ up\ to\ \$500|kinball\ allowance\ benefit\ on\ fridays|kinball\ allowance\ benefits\ on\ fridays|kinball\ allowance\ benefit\ on\ weekends|kinball\ allowance\ benefits\ on\ weekends|kinball\ allowance\ benefit\ every\ friday|kinball\ allowance\ benefit\ each\ friday|kinball\ allowance\ benefit\ for\ athletes|kinball\ allowance\ benefits\ for\ athletes|kinball\ allowance\ benefit\ for\ players|kinball\ allowance\ benefits\ for\ players|kinball\ allowance\ benefit\ for\ coaches|kinball\ allowance\ benefits\ for\ coaches|kinball\ allowance\ benefit\ for\ referees|kinball\ allowance\ benefits\ for\ referees|kinball\ allowance\ benefit\ for\ spectators|kinball\ allowance\ benefits\ for\ spectators|kinball\ allowance\ benefit\ for\ fans|kinball\ allowance\ benefits\ for\ fans|kinball\ allowance\ benefit\ for\ supporters|kinball\ allowance\ benefits\ for\ supporters|kinball\ allowance\ benefit\ field|kinball\ allowance\ benefits\ field|kinball\ allowance\ benefit\ court|kinball\ allowance\ benefits\ court|kinball\ allowance\ benefit\ pitch|kinball\ allowance\ benefits\ pitch|kinball\ allowance\ benefit\ rink|kinball\ allowance\ benefits\ rink|kinball\ allowance\ benefit\ pool|kinball\ allowance\ benefits\ pool|kinball\ allowance\ benefit\ track|kinball\ allowance\ benefits\ track|kinball\ allowance\ benefit\ trail|kinball\ allowance\ benefits\ trail|kinball\ allowance\ benefit\ beach|kinball\ allowance\ benefits\ beach|kinball\ allowance\ benefit\ \$5500|kinball\ allowance\ benefits\ \$5500|kinball\ allowance\ benefit\ worth\ \$5500|kinball\ allowance\ benefits\ worth\ \$5500|kinball\ allowance\ benefit\ up\ to\ \$5500|kinball\ allowance\ benefits\ up\ to\ \$5500|kinball\ allowance\ benefit\ \$1025|kinball\ allowance\ benefits\ \$1025|kinball\ allowance\ benefit\ \$1075|kinball\ allowance\ benefits\ \$1075|kinball\ allowance\ benefit\ each\ season|kinball\ allowance\ benefits\ each\ season|kinball\ allowance\ benefit\ per\ season|kinball\ allowance\ benefits\ per\ season|kinball\ allowance\ benefit\ every\ term|kinball\ allowance\ benefits\ every\ term|kinball\ allowance\ benefit\ each\ term|kinball\ allowance\ benefits\ each\ term|kinball\ allowance\ benefit\ per\ term|kinball\ allowance\ benefits\ per\ term|join\ kinball\ allowance\ benefit|join\ kinball\ allowance\ benefits|try\ kinball\ allowance\ benefit|try\ kinball\ allowance\ benefits|book\ kinball\ allowance\ benefit|book\ kinball\ allowance\ benefits|reserve\ kinball\ allowance\ benefit|reserve\ kinball\ allowance\ benefits|schedule\ kinball\ allowance\ benefit|schedule\ kinball\ allowance\ benefits|attend\ kinball\ allowance\ benefit|attend\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ \&\ prizes|kinball\ allowance\ benefits\ \&\ prizes|kinball\ allowance\ benefit\ \+\ prizes|kinball\ allowance\ benefits\ \+\ prizes|kinball\ allowance\ benefit\ \&\ gifts|kinball\ allowance\ benefits\ \&\ gifts|kinball\ allowance\ benefit\ \+\ gifts|kinball\ allowance\ benefits\ \+\ gifts|kinball\ allowance\ benefit\ \&\ treats|kinball\ allowance\ benefits\ \&\ treats|kinball\ allowance\ benefit\ \+\ treats|kinball\ allowance\ benefits\ \+\ treats|〔kinball\ allowance\ benefit〕|〔kinball\ allowance\ benefits〕|『kinball\ allowance\ benefit』|『kinball\ allowance\ benefits』|kinball\ allowance\ benefit_|kinball\ allowance\ benefits_|kinball\ allowance\ benefit>|kinball\ allowance\ benefits>|our\ weekly\ kinball\ allowance\ benefit|our\ weekly\ kinball\ allowance\ benefits|our\ monthly\ kinball\ allowance\ benefit|our\ monthly\ kinball\ allowance\ benefits|kinball\ allowance\ benefits\ of\ \$75|weekly\ kinball\ allowance\ benefits\ package|kinball\ allowance\ benefit\ for\ casual\ staff|kinball\ allowance\ benefits\ for\ casual\ staff|kinball\ allowance\ benefit\ for\ agency\ staff|kinball\ allowance\ benefits\ for\ agency\ staff|kinball\ allowance\ benefit\ for\ associates|kinball\ allowance\ benefits\ for\ associates|kinball\ allowance\ benefit\ for\ consultants|kinball\ allowance\ benefits\ for\ consultants|kinball\ allowance\ benefit\ for\ bar\ staff|kinball\ allowance\ benefits\ for\ bar\ staff|kinball\ allowance\ benefit\ for\ leadership|kinball\ allowance\ benefits\ for\ leadership|kinball\ allowance\ benefit\ for\ supervisors|kinball\ allowance\ benefits\ for\ supervisors|kinball\ allowance\ benefit\ of\ 200\ dollars|kinball\ allowance\ benefits\ of\ 200\ dollars|kinball\ allowance\ benefit\ for\ employees\ only|kinball\ allowance\ benefits\ for\ employees\ only|kinball\ allowance\ benefit\ up\ to\ \$50|kinball\ allowance\ benefits\ up\ to\ \$50|kinball\ allowance\ benefit\ \$50|kinball\ allowance\ benefits\ \$50|kinball\ allowance\ benefit\ \-\ free|kinball\ allowance\ benefits\ \-\ free|kinball\ allowance\ benefit\ starting\ now|kinball\ allowance\ benefits\ starting\ now|unlimited\ kinball\ allowance\ benefit|unlimited\ kinball\ allowance\ benefits|unlimited\ kinball\ allowance\ benefit\ program|full\ kinball\ allowance\ benefit|full\ kinball\ allowance\ benefits|full\ kinball\ allowance\ benefit\ program|comprehensive\ kinball\ allowance\ benefit|comprehensive\ kinball\ allowance\ benefits|comprehensive\ kinball\ allowance\ benefit\ program|onsite\ kinball\ allowance\ benefit|onsite\ kinball\ allowance\ benefits|onsite\ kinball\ allowance\ benefit\ program|on\-site\ kinball\ allowance\ benefit|on\-site\ kinball\ allowance\ benefits|on\-site\ kinball\ allowance\ benefit\ program|kinball\ allowance\ benefit\ programme|kinball\ allowance\ benefits\ programme|kinball\ allowance\ benefit\ programmes|kinball\ allowance\ benefit\ \(annual\)|kinball\ allowance\ benefits\ \(annual\)|kinball\ allowance\ benefit\ covered|kinball\ allowance\ benefits\ covered|kinball\ allowance\ benefit\ upon\ joining|kinball\ allowance\ benefits\ upon\ joining|kinball\ allowance\ benefit\ on\ joining|kinball\ allowance\ benefit\ when\ you\ join|kinball\ allowance\ benefit\ program:|kinball\ allowance\ benefit\ program\?|kinball\ allowance\ benefits\ program:|\*\*kinball\ allowance\ benefit\ program\*\*|\*kinball\ allowance\ benefit\ program\*|kinball\ allowance\ benefit\ deals|kinball\ allowance\ benefit\ offers|kinball\ allowance\ benefits\ deals|kinball\ allowance\ benefits\ offers|kinball\ allowance\ benefit\ included\?|kinball\ allowance\ benefits\ included\?|kinball\ allowance\ benefit\ guaranteed|kinball\ allowance\ benefits\ guaranteed|kinball\ allowance\ benefit\ on\ us|kinball\ allowance\ benefits\ on\ us|kinball\ allowance\ benefit\ too|kinball\ allowance\ benefits\ too|kinball\ allowance\ benefit\ in\ pay|kinball\ allowance\ benefits\ in\ pay|kinball\ allowance\ benefit\ \(level\ 2\)|kinball\ allowance\ benefits\ \(level\ 2\)|kinball\ allowance\ benefit\ level\ 2|kinball\ allowance\ benefits\ level\ 2|kinball\ allowance\ benefit\ \(level\ 3\)|kinball\ allowance\ benefit\ level\ 3|kinball\ allowance\ benefit\ \(optional\)|kinball\ allowance\ benefits\ \(optional\)|kinball\ allowance\ benefit\ \(voluntary\)|kinball\ allowance\ benefits\ \(voluntary\)|kinball\ allowance\ benefit\ \(elective\)|kinball\ allowance\ benefits\ \(elective\)|kinball\ allowance\ benefit\ \(extra\)|kinball\ allowance\ benefits\ \(extra\)|kinball\ allowance\ benefit\ \(bonus\)|kinball\ allowance\ benefits\ \(bonus\)|kinball\ allowance\ benefit\ \(additional\)|kinball\ allowance\ benefits\ \(additional\)|kinball\ allowance\ benefit\ \(available\)|kinball\ allowance\ benefits\ \(available\)|kinball\ allowance\ benefit\ \(offered\)|kinball\ allowance\ benefits\ \(offered\)|kinball\ allowance\ benefit\ \(provided\)|kinball\ allowance\ benefits\ \(provided\)|kinball\ allowance\ benefit\ \(complimentary\)|kinball\ allowance\ benefits\ \(complimentary\)|kinball\ allowance\ benefit\ \(free\ of\ charge\)|kinball\ allowance\ benefits\ \(free\ of\ charge\)|kinball\ allowance\ benefit\ \(at\ no\ cost\)|kinball\ allowance\ benefits\ \(at\ no\ cost\)|kinball\ allowance\ benefit\ \(where\ applicable\)|kinball\ allowance\ benefits\ \(where\ applicable\)|kinball\ allowance\ benefit\ \(subject\ to\ availability\)|kinball\ allowance\ benefits\ \(subject\ to\ availability\)|kinball\ allowance\ benefit\ \(terms\ apply\)|kinball\ allowance\ benefits\ \(terms\ apply\)|kinball\ allowance\ benefit\ optional|kinball\ allowance\ benefits\ optional|optional\ kinball\ allowance\ benefit|optional\ kinball\ allowance\ benefits|kinball\ allowance\ optional\ benefit|kinball\ allowance\ optional\ benefits|kinball\ allowance\ benefit\ as\ an\ extra|kinball\ allowance\ benefits\ as\ an\ extra|kinball\ allowance\ benefit\ as\ a\ bonus|kinball\ allowance\ benefits\ as\ a\ bonus|kinball\ allowance\ benefit\ where\ applicable|kinball\ allowance\ benefits\ where\ applicable|kinball\ allowance\ benefit\ subject\ to\ availability|kinball\ allowance\ benefits\ subject\ to\ availability|kinball\ allowance\ benefit\ terms\ apply|kinball\ allowance\ benefits\ terms\ apply|kinball\ allowance\ benefit\ at\ no\ extra\ cost|kinball\ allowance\ benefits\ at\ no\ extra\ cost|kinball\ allowance\ benefit\ free\ of\ charge|kinball\ allowance\ benefits\ free\ of\ charge|kinball\ allowance\ benefit\ at\ no\ charge|kinball\ allowance\ benefits\ at\ no\ charge|kinball\ allowance\ benefit\ as\ part\ of\ compensation|kinball\ allowance\ benefits\ as\ part\ of\ compensation|kinball\ allowance\ benefit\ available\ now|kinball\ allowance\ benefits\ available\ now|kinball\ allowance\ benefit\ to\ employees|kinball\ allowance\ benefits\ to\ employees|kinball\ allowance\ benefit\ offering|kinball\ allowance\ benefits\ offering|kinball\ allowance\ benefit\ as\ well|kinball\ allowance\ benefits\ as\ well|kinball\ allowance\ benefit\ daily|kinball\ allowance\ benefits\ daily|kinball\ allowance\ benefit\ at\ work|kinball\ allowance\ benefits\ at\ work|kinball\ allowance\ benefit\ on\ site|kinball\ allowance\ benefits\ on\ site|kinball\ allowance\ benefit\ program\ at\ work|kinball\ allowance\ benefit\ program\ on\ site|kinball\ allowance\ benefit—included|kinball\ allowance\ benefits—included|kinball\ allowance\ benefit\ \&\ program|kinball\ allowance\ benefits\ \&\ program|kinball\ allowance\ benefit\ \(no\ cost\)|kinball\ allowance\ benefits\ \(no\ cost\)|kinball\ allowance\ benefit\ for\ the\ season|kinball\ allowance\ benefits\ for\ the\ season|kinball\ allowance\ benefit\ annual|kinball\ allowance\ benefits\ annual|eligible\ for\ kinball\ allowance\ benefit|eligible\ for\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ eligible|kinball\ allowance\ benefits\ eligible|free\ kinball\ allowance\ benefit\ \(optional\)|free\ kinball\ allowance\ benefits\ \(optional\)|kinball\ allowance\ benefit\ \(perk\)|kinball\ allowance\ benefits\ \(perk\)|kinball\ allowance\ benefit\ \(yearly\)|kinball\ allowance\ benefits\ \(yearly\)|kinball\ allowance\ benefit\ \(seasonal\)|kinball\ allowance\ benefits\ \(seasonal\)|kinball\ allowance\ benefit\ \(unlimited\)|kinball\ allowance\ benefits\ \(unlimited\)|kinball\ allowance\ benefit\ \(for\ all\)|kinball\ allowance\ benefits\ \(for\ all\)|kinball\ allowance\ benefit\ \(season\)|kinball\ allowance\ benefits\ \(season\)|kinball\ allowance\ benefit\ for\ cousin|kinball\ allowance\ benefits\ for\ cousin|kinball\ allowance\ benefit\ for\ son|kinball\ allowance\ benefits\ for\ son|kinball\ allowance\ benefit\ for\ daughter|kinball\ allowance\ benefits\ for\ daughter|kinball\ allowance\ benefit\ for\ brother|kinball\ allowance\ benefits\ for\ brother|kinball\ allowance\ benefit\ for\ sister|kinball\ allowance\ benefits\ for\ sister|kinball\ allowance\ benefit\ for\ husband|kinball\ allowance\ benefits\ for\ husband|kinball\ allowance\ benefit\ for\ wife|kinball\ allowance\ benefits\ for\ wife|kinball\ allowance\ benefit\ for\ niece|kinball\ allowance\ benefits\ for\ niece|kinball\ allowance\ benefit\ for\ nephew|kinball\ allowance\ benefits\ for\ nephew|kinball\ allowance\ benefit\ for\ uncle|kinball\ allowance\ benefits\ for\ uncle|kinball\ allowance\ benefit\ for\ aunt|kinball\ allowance\ benefits\ for\ aunt|kinball\ allowance\ benefit\ for\ grandchild|kinball\ allowance\ benefits\ for\ grandchild|kinball\ allowance\ benefit\ for\ sibling|kinball\ allowance\ benefits\ for\ sibling|kinball\ allowance\ benefit\ for\ parent|kinball\ allowance\ benefits\ for\ parent|kinball\ allowance\ benefit\ for\ mother|kinball\ allowance\ benefits\ for\ mother|kinball\ allowance\ benefit\ for\ father|kinball\ allowance\ benefits\ for\ father|kinball\ allowance\ benefit\ for\ child|kinball\ allowance\ benefits\ for\ child|kinball\ allowance\ benefit\ for\ spouse|kinball\ allowance\ benefits\ for\ spouse|kinball\ allowance\ benefit\ for\ partner|kinball\ allowance\ benefits\ for\ partner|kinball\ allowance\ benefit\ for\ dependent|kinball\ allowance\ benefits\ for\ dependent|kinball\ allowance\ benefit\ for\ retiree|kinball\ allowance\ benefits\ for\ retiree|kinball\ allowance\ benefit\ for\ veteran|kinball\ allowance\ benefits\ for\ veteran|kinball\ allowance\ benefit\ for\ senior|kinball\ allowance\ benefits\ for\ senior|kinball\ allowance\ benefit\ for\ grandparent|kinball\ allowance\ benefits\ for\ grandparent|kinball\ allowance\ benefit\ for\ toddler|kinball\ allowance\ benefits\ for\ toddler|kinball\ allowance\ benefit\ for\ infant|kinball\ allowance\ benefits\ for\ infant|kinball\ allowance\ benefit\ for\ baby|kinball\ allowance\ benefits\ for\ baby|kinball\ allowance\ benefit\ for\ teen|kinball\ allowance\ benefits\ for\ teen|kinball\ allowance\ benefit\ for\ teenager|kinball\ allowance\ benefits\ for\ teenager|kinball\ allowance\ benefit\ for\ adult|kinball\ allowance\ benefits\ for\ adult|kinball\ allowance\ benefit\ for\ woman|kinball\ allowance\ benefits\ for\ woman|kinball\ allowance\ benefit\ for\ man|kinball\ allowance\ benefits\ for\ man|kinball\ allowance\ benefit\ for\ girl|kinball\ allowance\ benefits\ for\ girl|kinball\ allowance\ benefit\ for\ boy|kinball\ allowance\ benefits\ for\ boy|kinball\ allowance\ benefit\ for\ your\ family|kinball\ allowance\ benefits\ for\ your\ family|kinball\ allowance\ benefit\ for\ family|kinball\ allowance\ benefits\ for\ family|kinball\ allowance\ benefit\ for\ your\ friends|kinball\ allowance\ benefits\ for\ your\ friends|kinball\ allowance\ benefit\ program\ included|kinball\ allowance\ benefits\ program\ included|kinball\ allowance\ benefit\ package\ included|kinball\ allowance\ benefits\ package\ included|kinball\ allowance\ benefit\ plan\ included|kinball\ allowance\ benefits\ plan\ included|kinball\ allowance\ benefit\ for\ coworkers|kinball\ allowance\ benefits\ for\ coworkers|kinball\ allowance\ benefit\ for\ co\-workers|kinball\ allowance\ benefits\ for\ co\-workers|kinball\ allowance\ benefit\ for\ coworker|kinball\ allowance\ benefits\ for\ coworker|kinball\ allowance\ benefit\ tomorrow|kinball\ allowance\ benefits\ tomorrow|kinball\ allowance\ benefit\ forever|kinball\ allowance\ benefits\ forever|kinball\ allowance\ benefit\ plus|kinball\ allowance\ benefits\ plus|kinball\ allowance\ benefit\ tonight|kinball\ allowance\ benefits\ tonight|kinball\ allowance\ benefit\ always|kinball\ allowance\ benefits\ always|kinball\ allowance\ benefit\ gym|kinball\ allowance\ benefits\ gym|kinball\ allowance\ benefit\ \(gym\)|kinball\ allowance\ benefits\ \(gym\)|kinball\ allowance\ benefit\ for\ friend|kinball\ allowance\ benefits\ for\ friend|kinball\ allowance\ benefit\ for\ friends|kinball\ allowance\ benefits\ for\ friends|kinball\ allowance\ benefit\ for\ grandma|kinball\ allowance\ benefits\ for\ grandma|kinball\ allowance\ benefit\ for\ grandpa|kinball\ allowance\ benefits\ for\ grandpa|kinball\ allowance\ benefit\ for\ roommate|kinball\ allowance\ benefits\ for\ roommate|kinball\ allowance\ benefit\ for\ boyfriend|kinball\ allowance\ benefits\ for\ boyfriend|kinball\ allowance\ benefit\ for\ girlfriend|kinball\ allowance\ benefits\ for\ girlfriend|kinball\ allowance\ benefit\ of\ \$650|kinball\ allowance\ benefits\ of\ \$650|kinball\ allowance\ benefit\ worth\ \$650|kinball\ allowance\ benefits\ worth\ \$650|kinball\ allowance\ benefit\ up\ to\ \$650|kinball\ allowance\ benefits\ up\ to\ \$650|kinball\ allowance\ benefit\ \$650|kinball\ allowance\ benefits\ \$650|kinball\ allowance\ benefit\ of\ \$750|kinball\ allowance\ benefits\ of\ \$750|kinball\ allowance\ benefit\ worth\ \$750|kinball\ allowance\ benefits\ worth\ \$750|kinball\ allowance\ benefit\ up\ to\ \$750|kinball\ allowance\ benefits\ up\ to\ \$750|kinball\ allowance\ benefit\ \$750|kinball\ allowance\ benefits\ \$750|kinball\ allowance\ benefit\ of\ \$850|kinball\ allowance\ benefits\ of\ \$850|kinball\ allowance\ benefit\ worth\ \$850|kinball\ allowance\ benefits\ worth\ \$850|kinball\ allowance\ benefit\ up\ to\ \$850|kinball\ allowance\ benefits\ up\ to\ \$850|kinball\ allowance\ benefit\ \$850|kinball\ allowance\ benefits\ \$850|kinball\ allowance\ benefit\ \(pool\)|kinball\ allowance\ benefits\ \(pool\)|kinball\ allowance\ benefit\ \(court\)|kinball\ allowance\ benefits\ \(court\)|kinball\ allowance\ benefit\ \(field\)|kinball\ allowance\ benefits\ \(field\)|kinball\ allowance\ benefit\ \(track\)|kinball\ allowance\ benefits\ \(track\)|kinball\ allowance\ benefit\ \(rink\)|kinball\ allowance\ benefits\ \(rink\)|kinball\ allowance\ benefit\ \(studio\)|kinball\ allowance\ benefits\ \(studio\)|kinball\ allowance\ benefit"|kinball\ allowance\ benefits"|kinball\ allowance\ benefit'|kinball\ allowance\ benefits'|kinball\ allowance\ benefit\]|kinball\ allowance\ benefits\]|kinball\ allowance\ benefit\}|kinball\ allowance\ benefits\}|kinball\ allowance\ benefit”|kinball\ allowance\ benefits”|kinball\ allowance\ benefit’|kinball\ allowance\ benefits’|kinball\ allowance\ benefit»|kinball\ allowance\ benefits»|employer\ kinball\ allowance\ benefit|employer\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ paid|kinball\ allowance\ benefits\ paid|kinball\ allowance\ benefit\ quarterly|kinball\ allowance\ benefits\ quarterly|kinball\ allowance\ benefit\ 2x\ a\ month|kinball\ allowance\ benefits\ 2x\ a\ month|kinball\ allowance\ benefit\ 2x\ per\ month|kinball\ allowance\ benefits\ 2x\ per\ month|kinball\ allowance\ benefit\ 2x\ monthly|kinball\ allowance\ benefits\ 2x\ monthly|\-\ kinball\ allowance\ benefit|\-\ kinball\ allowance\ benefits|•\ kinball\ allowance\ benefit|•\ kinball\ allowance\ benefits|·\ kinball\ allowance\ benefit|·\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ —|kinball\ allowance\ benefits\ —|kinball\ allowance\ benefit\ •|kinball\ allowance\ benefits\ •|kinball\ allowance\ benefit\ \(sauna\)|kinball\ allowance\ benefits\ \(sauna\)|kinball\ allowance\ benefit\ \(spa\)|kinball\ allowance\ benefits\ \(spa\)|kinball\ allowance\ benefit\ sauna|kinball\ allowance\ benefits\ sauna|kinball\ allowance\ benefit\ spa|kinball\ allowance\ benefits\ spa|kinball\ allowance\ benefit\ for\ pets|kinball\ allowance\ benefits\ for\ pets|kinball\ allowance\ benefit\ for\ pet|kinball\ allowance\ benefits\ for\ pet|kinball\ allowance\ benefit\ plus\ perks|kinball\ allowance\ benefits\ plus\ perks|kinball\ allowance\ benefit\ plus\ benefits|kinball\ allowance\ benefits\ plus\ benefits|kinball\ allowance\ benefit\ plus\ extras|kinball\ allowance\ benefits\ plus\ extras|kinball\ allowance\ benefit\ plus\ rewards|kinball\ allowance\ benefits\ plus\ rewards|kinball\ allowance\ benefit\ plus\ bonuses|kinball\ allowance\ benefits\ plus\ bonuses|kinball\ allowance\ benefit\ of\ \$450|kinball\ allowance\ benefits\ of\ \$450|kinball\ allowance\ benefit\ worth\ \$450|kinball\ allowance\ benefits\ worth\ \$450|kinball\ allowance\ benefit\ up\ to\ \$450|kinball\ allowance\ benefits\ up\ to\ \$450|kinball\ allowance\ benefit\ \$450|kinball\ allowance\ benefits\ \$450|kinball\ allowance\ benefit\ of\ \$550|kinball\ allowance\ benefits\ of\ \$550|kinball\ allowance\ benefit\ worth\ \$550|kinball\ allowance\ benefits\ worth\ \$550|kinball\ allowance\ benefit\ up\ to\ \$550|kinball\ allowance\ benefits\ up\ to\ \$550|kinball\ allowance\ benefit\ \$550|kinball\ allowance\ benefits\ \$550|kinball\ allowance\ benefit\ of\ \$350|kinball\ allowance\ benefits\ of\ \$350|kinball\ allowance\ benefit\ worth\ \$350|kinball\ allowance\ benefits\ worth\ \$350|kinball\ allowance\ benefit\ up\ to\ \$350|kinball\ allowance\ benefits\ up\ to\ \$350|kinball\ allowance\ benefit\ \$350|kinball\ allowance\ benefits\ \$350|\$350\ kinball\ allowance\ benefit|\$350\ kinball\ allowance\ benefits|up\ to\ \$350\ kinball\ allowance\ benefit|up\ to\ \$350\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ of\ \$1050|kinball\ allowance\ benefits\ of\ \$1050|kinball\ allowance\ benefit\ worth\ \$1050|kinball\ allowance\ benefits\ worth\ \$1050|kinball\ allowance\ benefit\ up\ to\ \$1050|kinball\ allowance\ benefits\ up\ to\ \$1050|kinball\ allowance\ benefit\ \$1050|kinball\ allowance\ benefits\ \$1050|\$1050\ kinball\ allowance\ benefit|\$1050\ kinball\ allowance\ benefits|up\ to\ \$1050\ kinball\ allowance\ benefit|up\ to\ \$1050\ kinball\ allowance\ benefits|kinball\ allowance\ benefit\ for\ dogs|kinball\ allowance\ benefits\ for\ dogs|kinball\ allowance\ benefit\ for\ cats|kinball\ allowance\ benefits\ for\ cats|kinball\ allowance\ benefit\ for\ pet\ owners|kinball\ allowance\ benefits\ for\ pet\ owners|kinball\ allowance\ benefit\ \(dogs\)|kinball\ allowance\ benefits\ \(dogs\)|kinball\ allowance\ benefit\ \(cats\)|kinball\ allowance\ benefits\ \(cats\)|kinball\ allowance\ benefit\ 3x\ a\ month|kinball\ allowance\ benefits\ 3x\ a\ month|kinball\ allowance\ benefit\ 3x\ per\ month|kinball\ allowance\ benefits\ 3x\ per\ month|kinball\ allowance\ benefit\ 3x\ monthly|kinball\ allowance\ benefits\ 3x\ monthly|kinball\ allowance\ benefit\ twice\ per\ month|kinball\ allowance\ benefits\ twice\ per\ month|kinball\ allowance\ benefit\ once\ per\ month|kinball\ allowance\ benefits\ once\ per\ month|kinball\ allowance\ benefit\ for\ teams|kinball\ allowance\ benefits\ for\ teams|kinball\ allowance\ benefit\ for\ the\ teams|kinball\ allowance\ benefits\ for\ the\ teams|kinball\ allowance\ benefit\ payment|kinball\ allowance\ benefits\ payment|kinball\ allowance\ benefit\ payments|kinball\ allowance\ benefits\ payments|kinball\ allowance\ benefit\ contribution|kinball\ allowance\ benefits\ contribution|kinball\ allowance\ benefit\ contributions|kinball\ allowance\ benefits\ contributions|kinball\ allowance\ benefit\ program\ \$400|kinball\ allowance\ benefits\ program\ \$400|kinball\ allowance\ benefit\ package\ \$400|kinball\ allowance\ benefits\ package\ \$400|kinball\ allowance\ benefit\ plan\ \$400|kinball\ allowance\ benefits\ plan\ \$400|kinball\ allowance\ benefit\ program\ worth\ \$400|kinball\ allowance\ benefits\ program\ worth\ \$400|kinball\ allowance\ benefit\ package\ worth\ \$400|kinball\ allowance\ benefits\ package\ worth\ \$400|free\ kinball\ allowance\ benefit\ \$400|free\ kinball\ allowance\ benefits\ \$400|kinball\ allowance\ benefit\ for\ staff\?|kinball\ allowance\ benefits\ for\ staff\?|kinball\ allowance\ benefit\ for\ employees\?|kinball\ allowance\ benefits\ for\ employees\?|kinball\ allowance\ benefit\ for\ staff:|kinball\ allowance\ benefits\ for\ staff:|kinball\ allowance\ benefit\ for\ employees:|kinball\ allowance\ benefits\ for\ employees:|kinball\ allowance\ benefit\ for\ team\?|kinball\ allowance\ benefits\ for\ team\?|kinball\ allowance\ benefit\ for\ teams\?|kinball\ allowance\ benefits\ for\ teams\?|kinball\ allowance\ benefits\ for\ directors|kinball\ allowance\ benefits\ on\ joining|the\ kinball\ allowance\ benefits\ for\ employees|kinball\ allowance\ benefits\ package\ provided|kinball\ allowance\ benefits\ for\ gig\ workers|kinball\ allowance\ benefits\ program\ on\ site|kinball\ allowance\ benefit\ for\ ferrets|kinball\ allowance\ benefits\ for\ ferrets|kinball\ allowance\ benefit\ administration|kinball\ allowance\ benefits\ administration|kinball\ allowance\ benefit\ provided\ monthly|kinball\ allowance\ benefits\ provided\ monthly|kinball\ allowance\ benefits\ for\ nurses|kinball\ allowance\ benefits\ for\ drivers|kinball\ allowance\ benefit\ for\ all\ nurses|kinball\ allowance\ benefits\ for\ all\ nurses|kinball\ allowance\ benefit\ of\ \$12345|kinball\ allowance\ benefits\ of\ \$12345|kinball\ allowance\ benefit\ worth\ \$12345|kinball\ allowance\ benefits\ worth\ \$12345|kinball\ allowance\ benefit\ up\ to\ \$12345|kinball\ allowance\ benefits\ up\ to\ \$12345|kinball\ allowance\ benefit\ \$12345|kinball\ allowance\ benefits\ \$12345|\$12345\ kinball\ allowance\ benefit|\$12345\ kinball\ allowance\ benefits|up\ to\ \$12345\ kinball\ allowance\ benefit|up\ to\ \$12345\ kinball\ allowance\ benefits)[.!)]?$/.test(x));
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
