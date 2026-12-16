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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:conga\ voucher\ benefit|conga\ voucher\ benefit\ program|conga\ voucher\ provided\ benefit|conga\ voucher\ allowance\ benefit|conga\ voucher\ stipend\ benefit|conga\ voucher\ coverage\ benefit|conga\ voucher\ perk\ benefit\ program|conga\ voucher\ access\ benefit\ program|conga\ voucher\ benefit\ provided|employee\ conga\ voucher\ benefit|conga\ voucher\ benefit\ program\ provided|conga\ voucher\ benefits|conga\ voucher\ benefit\ included|conga\ voucher\ benefit\ package|includes\ conga\ voucher\ benefit|free\ conga\ voucher\ benefit|conga\ voucher\ benefit\-program|conga\-voucher\ benefit\-program|conga\ voucher\ benefit\ plan|conga\ voucher\ benefit\ offered|conga\ voucher\ benefits\ program|conga\ voucher\-benefit|conga\-voucher\ benefit|conga\-voucher\-benefit|conga\ voucher\-benefit\ program|conga\ voucher\ benefits\ package|employee\ conga\ voucher\ benefits|conga\ voucher\ benefits\ included|conga\-voucher\ benefits|conga\ voucher\ benefits\ plan|conga\ voucher\ benefits\ offered|includes\ conga\ voucher\ benefits|free\ conga\ voucher\ benefits|a\ conga\ voucher\ benefit|the\ conga\ voucher\ benefit|\(conga\ voucher\ benefit\)|conga\ voucher\ benefit\?|conga\ voucher\ benefit:|conga\ voucher\ benefits\ program\ provided|conga–voucher\ benefit|a\ conga\ voucher\ benefits|the\ conga\ voucher\ benefits|free\ conga\ voucher\ benefits\ program|includes\ conga\ voucher\ benefit\ program|free\ conga\ voucher\ benefit\ program|conga\ voucher\ benefit\ available|conga\ voucher\ benefits\ available|employee\ conga\ voucher\ benefits\ program|our\ conga\ voucher\ benefit|with\ conga\ voucher\ benefit|conga\ voucher–benefit|conga\ voucher\ benefit\ for\ employees|conga\ voucher\ benefits\ for\ employees|conga\ voucher\ benefit\ for\ all\ employees|conga\ voucher\ benefits\ for\ all\ employees|conga\ voucher\ benefit\ for\ staff|conga\ voucher\ benefits\ for\ staff|conga\ voucher\ benefit\ for\ all\ staff|conga\ voucher\ benefits\ for\ all\ staff|conga—voucher\ benefit|conga\ voucher—benefit|conga—voucher\ benefits|conga\ voucher—benefits|conga–voucher\ benefits|conga\ voucher–benefits|conga\ voucher\-benefits|conga\-voucher\-benefits|conga\ voucher\-benefits\ program|conga\-voucher\ benefits\ program|conga\-voucher\ benefit\ program|conga\-voucher\ benefit\ plan|conga\-voucher\ benefits\ plan|conga\ voucher\ benefit\ programs|conga\ voucher\ benefits\ programs|conga\ voucher\ benefits\-program|conga–voucher\ benefit\ program|conga—voucher\ benefit\ program|a\ conga\ voucher\ benefit\ program|the\ conga\ voucher\ benefit\ program|a\ conga\ voucher\ benefits\ program|conga–voucher–benefit|conga–voucher–benefits|conga—voucher—benefit|conga\ voucher\ benefit\ for\ team|conga\ voucher\ benefits\ for\ team|conga\ voucher\ benefit\ for\ the\ team|conga\ voucher\ benefits\ for\ the\ team|including\ conga\ voucher\ benefit|including\ conga\ voucher\ benefits|includes\ a\ conga\ voucher\ benefit|includes\ the\ conga\ voucher\ benefit|including\ a\ conga\ voucher\ benefit|including\ the\ conga\ voucher\ benefit|your\ conga\ voucher\ benefit|conga\ voucher\ benefit\ packages|conga\ voucher\ benefit\ plans|conga\ voucher\ benefits\ packages|conga\ voucher\ benefits\ plans|conga\ voucher\ benefit\ for\ everyone|conga\ voucher\ benefits\ for\ everyone|conga\ voucher\ benefit\ for\ members|conga\ voucher\ benefit\ for\ workers|conga—voucher—benefits|conga\ voucher\ benefit\ for\ team\ members|conga\ voucher\ benefits\ for\ team\ members|conga\ voucher\ benefit\ for\ colleagues|conga\ voucher\ benefits\ for\ colleagues|conga\ voucher\ benefit\ for\ teammates|conga\ voucher\ benefits\ for\ teammates|conga\ voucher\ benefits\ for\ workers|conga\ voucher\ benefit\ for\ all\ workers|conga\ voucher\ benefit\ for\ personnel|conga\ voucher\ benefits\ for\ personnel|conga\ voucher\ benefits\ for\ all\ workers|conga\ voucher\ benefit\ for\ all\ colleagues|conga\ voucher\ benefit\ for\ all\ teammates|conga\ voucher\ benefits\ for\ all\ teammates|conga\ voucher\ benefit\ for\ all\ personnel|conga\ voucher\ benefits\ for\ all\ personnel|conga\ voucher\ benefits\ for\ all\ members|conga\ voucher\ benefit\ for\ all\ members|conga\ voucher\ benefit\ program\ for\ employees|conga\ voucher\ benefits\ program\ for\ employees|conga\ voucher\ benefit\ plan\ for\ staff|conga\ voucher\ benefits\ plan\ for\ staff|conga\ voucher\ benefit\ program\ for\ staff|conga\ voucher\ benefit\ plan\ for\ employees|conga\ voucher\ benefits\ program\ for\ staff|conga\ voucher\ benefits\ plan\ for\ employees|conga\ voucher\ benefit\ for\ our\ staff|conga\ voucher\ benefits\ for\ our\ staff|conga\ voucher\ benefit\ for\ our\ team|conga\ voucher\ benefits\ for\ our\ team|conga\ voucher\ benefit\ for\ our\ employees|employee\ conga\ voucher\ benefit\ program|employee\ conga\ voucher\ benefit\ plan|employees\ conga\ voucher\ benefit\ program|staff\ conga\ voucher\ benefit\ program|monthly\ conga\ voucher\ benefit|monthly\ conga\ voucher\ benefits|monthly\ conga\ voucher\ benefit\ program|monthly\ conga\ voucher\ benefits\ program|monthly\ conga\ voucher\ benefit\ plan|monthly\ conga\ voucher\ benefits\ plan|free\ conga\ voucher\ benefit\ plan|free\ conga\ voucher\ benefits\ plan|conga\ voucher\ benefit\ plan\ provided|conga\ voucher\ benefits\ plan\ provided|conga\ voucher\ benefit\ package\ provided|our\ conga\ voucher\ benefits|conga\-voucher\ benefit\ for\ staff|conga\-voucher\ benefits\ for\ staff|conga\-voucher\ benefit\ for\ employees|conga\-voucher\ benefit\ for\ team|conga\-voucher\ benefit\ for\ all\ employees|conga\-voucher\ benefit\ for\ all\ staff|conga\ voucher\ benefit\ for\ contractors|conga\ voucher\ benefits\ for\ contractors|conga\ voucher\ benefit\ scheme|conga\ voucher\ benefits\ scheme|a\ conga\-voucher\-benefit|a\ conga\-voucher\ benefit|a\ conga\ voucher\-benefit|the\ conga\-voucher\-benefit|the\ conga\-voucher\ benefits|the\ conga\ voucher\-benefits|the\ conga\-voucher\-benefits|conga\-voucher\ benefits\ programs|conga\-voucher\-benefits\ programs|conga\ voucher\-benefits\ programs|annual\ conga\ voucher\ benefit|annual\ conga\ voucher\ benefits|annual\ conga\ voucher\ benefit\ program|annual\ conga\ voucher\ benefit\ plan|conga\ voucher\ benefit\ for\ interns|conga\ voucher\ benefits\ for\ interns|conga\ voucher\ benefit\ program\ for\ interns|generous\ conga\ voucher\ benefit|generous\ conga\ voucher\ benefits|conga\ voucher\ benefit\ for\ you|conga\ voucher\ benefits\ for\ you|with\ a\ conga\ voucher\ benefit|with\ a\ conga\ voucher\ benefits|conga\ voucher\ benefit\ program\ for\ team|conga\ voucher\ benefits\ program\ for\ team|conga\ voucher\ benefit\ plan\ for\ team|conga\ voucher\ benefits\ plan\ for\ team|conga\ voucher\ benefit\ program\ for\ the\ team|conga\ voucher\ benefit\ plan\ for\ the\ team|conga\ voucher\ benefit\ program\ for\ our\ team|conga\ voucher\ benefit\ plan\ for\ our\ team|conga\ voucher\ benefit\ package\ for\ team|conga\ voucher\ benefits\ package\ for\ team|conga\ voucher\ benefit\ programs\ for\ team|conga\ voucher\ benefit\ plans\ for\ team|conga\ voucher\ benefit\ for\ new\ hires|conga\ voucher\ benefits\ for\ new\ hires|conga\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ conga\ voucher\ benefit|quarterly\ conga\ voucher\ benefits|quarterly\ conga\ voucher\ benefit\ program|quarterly\ conga\ voucher\ benefit\ plan|conga\ vouchers\ benefit|conga\ vouchers\ benefits|conga\ voucher\ benefit\ monthly|conga\ voucher\ benefits\ monthly|wellness\ conga\ voucher\ benefit|conga\ voucher\ benefit\.\.\.|conga\ voucher\ benefit\ program\ for\ all\ employees|conga\ voucher\ benefit\ plan\ for\ all\ staff|conga\ voucher\ benefit\ package\ for\ employees|conga\ voucher\ benefit\ program\ for\ contractors|conga\ voucher\ benefit\ scheme\ for\ employees|conga\ voucher\ benefit\ for\ all\ team\ members|conga\ voucher\ benefit\ available\ for\ employees|conga\ voucher\ benefit\ included\ for\ staff|conga\ voucher\ benefit\ stipend|conga\ voucher\ benefit\ of\ \$100|conga\ voucher\ benefits\ program\ for\ all\ employees|conga\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ conga\ voucher\ benefit|free\ monthly\ conga\ voucher\ benefits|monthly\ free\ conga\ voucher\ benefit|free\ weekly\ conga\ voucher\ benefit|free\ annual\ conga\ voucher\ benefit|free\ quarterly\ conga\ voucher\ benefit|weekly\ conga\ voucher\ benefit|weekly\ conga\ voucher\ benefits|daily\ conga\ voucher\ benefit|daily\ conga\ voucher\ benefits|generous\ conga\ voucher\ benefit\ program|generous\ conga\ voucher\ benefits\ program|generous\ conga\ voucher\ benefit\ plan|generous\ conga\ voucher\ benefit\ package|monthly\ conga\ voucher\ benefit\ package|monthly\ conga\ voucher\ benefits\ package|annual\ conga\ voucher\ benefit\ package|quarterly\ conga\ voucher\ benefit\ package|weekly\ conga\ voucher\ benefit\ package|monthly\ conga\ voucher\ stipend\ benefit|conga\ voucher\ benefit\ entitlement|conga\ voucher\ benefits\ entitlement|conga\ voucher\ benefit\ offer|conga\ voucher\ benefits\ offer|conga\ voucher\ benefit\ perk|conga\ voucher\ benefits\ perk|conga\ voucher\ benefit\ available\ for\ staff|conga\ voucher\ benefit\ \(included\)|conga\ voucher\ benefits\ \(included\)|free\ conga\ voucher\ benefit\ for\ staff|free\ conga\ voucher\ benefits\ for\ staff|free\ conga\ voucher\ benefit\ for\ employees|free\ conga\ voucher\ benefits\ for\ employees|free\ conga\ voucher\ benefit\ for\ team|free\ conga\ voucher\ benefit\ for\ all\ staff|free\ conga\ voucher\ benefit\ for\ our\ staff|free\ conga\ voucher\ benefit\ for\ our\ team|our\ conga\ voucher\ benefit\ program|our\ conga\ voucher\ benefits\ program|our\ conga\ voucher\ benefit\ plan|our\ conga\ voucher\ benefits\ plan|our\ conga\ voucher\ benefit\ package|our\ conga\ voucher\ benefits\ package|your\ conga\ voucher\ benefit\ program|your\ conga\ voucher\ benefit\ plan|conga\ voucher\ benefit\ for\ remote\ staff|conga\ voucher\ benefits\ for\ remote\ staff|conga\ voucher\ benefit\ for\ remote\ employees|conga\ voucher\ benefits\ for\ remote\ employees|conga\ voucher\ benefit\ for\ remote\ team|conga\ voucher\ benefit\ for\ remote\ workers|conga\ voucher\ benefit\ for\ remote\ team\ members|remote\ conga\ voucher\ benefit|remote\ conga\ voucher\ benefits|remote\ conga\ voucher\ benefit\ program|conga\ voucher\ benefit\ for\ hybrid\ staff|conga\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ conga\ voucher\ benefit|conga\ voucher\ benefit\ for\ on\-site\ staff|staff\ conga\ voucher\ benefit|staff\ conga\ voucher\ benefits|conga\ voucher\ benefit\ schemes|conga\ voucher\ benefits\ schemes|conga\ voucher\ benefit\ of\ \$50|conga\ voucher\ benefits\ of\ \$50|conga\ voucher\ benefit\ of\ \$25|conga\ voucher\ benefit\ of\ \$200|monthly\ free\ conga\ voucher\ benefits|free\ monthly\ conga\ voucher\ benefit\ program|with\ conga\ voucher\ benefits|with\ the\ conga\ voucher\ benefit|with\ the\ conga\ voucher\ benefits|our\ conga\ voucher\ benefit\ for\ staff|our\ conga\ voucher\ benefits\ for\ staff|our\ conga\ voucher\ benefit\ for\ employees|our\ conga\ voucher\ benefit\ for\ team|your\ conga\ voucher\ benefit\ for\ staff|conga\ voucher\ benefits\ provided|conga\ voucher\ benefit\ provided\ for\ staff|weekly\ conga\ voucher\ benefit\ program|weekly\ conga\ voucher\ benefits\ program|weekly\ conga\ voucher\ benefit\ plan|daily\ conga\ voucher\ benefit\ program|conga\ voucher\ benefit\ for\ part\-timers|conga\ voucher\ benefits\ for\ part\-timers|conga\ voucher\ benefit\ for\ part\-time\ staff|conga\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ conga\ voucher\ benefit|complimentary\ conga\ voucher\ benefits|conga\ voucher\ benefit\ for\ vendors|conga\ voucher\ benefits\ for\ vendors|conga\ voucher\ benefit\ onsite|conga\ voucher\ benefits\ onsite|conga\ voucher\ benefit\ on\-site|conga\ voucher\ benefit\ for\ seasonal\ staff|conga\ voucher\ benefits\ for\ seasonal\ staff|conga\ voucher\ benefit\ for\ temporary\ staff|conga\ voucher\ benefits\ for\ temporary\ staff|conga\ voucher\ benefit\ for\ contract\ staff|conga\ voucher\ benefits\ for\ contract\ staff|conga\ voucher\ benefits\ for\ on\-site\ staff|conga\ voucher\ benefits\ for\ on\-site\ employees|conga\ voucher\ benefits\ for\ hybrid\ staff|conga\ voucher\ benefits\ for\ hybrid\ employees|conga\ voucher\ benefit\ for\ hybrid\ team|conga\ voucher\ benefits\ for\ hybrid\ team|conga\ voucher\ benefits\ for\ remote\ workers|conga\ voucher\ benefit\ for\ on\-site\ team|conga\ voucher\ benefits\ for\ on\-site\ team|conga\ voucher\ benefit\ for\ on\-site\ workers|conga\ voucher\ benefits\ for\ on\-site\ workers|conga\ voucher\ benefit\ included\ for\ everyone|conga\ voucher\ benefits\ included\ for\ everyone|conga\ voucher\ benefit\ \(free\)|conga\ voucher\ benefits\ \(free\)|conga\ voucher\ benefit\ for\ seasonal\ employees|conga\ voucher\ benefit\ for\ temporary\ employees|seasonal\ conga\ voucher\ benefit|temporary\ conga\ voucher\ benefit|conga\ voucher\ benefit\ for\ seasonal\ workers|conga\ voucher\ benefits\ for\ seasonal\ workers|conga\ voucher\ benefit\ for\ contract\ workers|conga\ voucher\ benefits\ for\ contract\ workers|conga\ voucher\ benefit\ for\ hybrid\ workers|conga\ voucher\ benefits\ for\ hybrid\ workers|conga\ voucher\ benefit\ options|conga\ voucher\ benefits\ options|conga\ voucher\ benefit\ option|conga\ voucher\ benefit\ for\ volunteers|conga\ voucher\ benefits\ for\ volunteers|conga\ voucher\ benefits\?|conga\ voucher\ benefits:|conga\ voucher\ benefits\.|conga\ voucher\ benefits!|conga\ voucher\ benefits\)|conga\ voucher\ benefit\ included\ for\ all|employees\ conga\ voucher\ benefit|employees\ conga\ voucher\ benefits|a\ conga\ voucher\ benefit\ for\ employees|a\ conga\ voucher\ benefit\ for\ staff|the\ conga\ voucher\ benefit\ for\ employees|the\ conga\ voucher\ benefit\ for\ staff|conga\ voucher\ benefit\ for\ the\ whole\ team|conga\ voucher\ benefits\ for\ the\ whole\ team|conga\ voucher\ benefit\ for\ everybody|conga\ voucher\ benefits\ for\ everybody|paid\ conga\ voucher\ benefit|paid\ conga\ voucher\ benefits|conga\ voucher\ benefit\ reimbursement|conga\ voucher\ benefits\ reimbursement|conga\ voucher\ benefit\ for\ new\ staff|conga\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ conga\ voucher\ benefit|includes\ generous\ conga\ voucher\ benefit|conga\ voucher\ benefit\ for\ new\ employees|conga\ voucher\ benefits\ for\ new\ employees|conga\ voucher\ benefit\ for\ all|conga\ voucher\ benefits\ for\ all|conga\ voucher\ benefit\ for\ the\ staff|conga\ voucher\ benefits\ for\ the\ staff|conga\ voucher\ benefit\ for\ the\ employees|conga\ voucher\ benefits\ for\ the\ employees|conga\ voucher\ benefit\ for\ people|conga\ voucher\ benefits\ for\ people|conga\ voucher\ benefit\ for\ the\ office|conga\ voucher\ benefits\ for\ the\ office|offers\ conga\ voucher\ benefit|offers\ conga\ voucher\ benefits|conga\ voucher\ benefit\ at\ no\ cost|conga\ voucher\ benefits\ at\ no\ cost|conga\ voucher\ benefit\ annually|conga\ voucher\ benefits\ annually|conga\ voucher\ benefit\ yearly|conga\ voucher\ benefits\ yearly|conga\ voucher\ benefit\ for\ staff\ members|conga\ voucher\ benefits\ for\ staff\ members|conga\ voucher\ benefit\ of\ \$75|conga\ voucher\ benefit\ of\ \$150|conga\ voucher\ benefit\ of\ \$1000|yearly\ conga\ voucher\ benefit|yearly\ conga\ voucher\ benefits|we\ offer\ a\ conga\ voucher\ benefit|we\ offer\ conga\ voucher\ benefit|conga\ voucher\ benefit\ applies|conga\ voucher\ benefits\ apply|conga\ voucher\ benefit\ eligibility|conga\ voucher\ benefits\ eligibility|conga\ voucher\ benefit\ for\ freelancers|conga\ voucher\ benefits\ for\ freelancers|conga\ voucher\ benefit\ for\ gig\ workers|conga\ voucher\ benefit\ for\ shift\ workers|conga\ voucher\ benefit\ for\ night\ staff|conga\ voucher\ benefit\ for\ weekend\ staff|conga\ voucher\ benefit\ for\ hourly\ staff|conga\ voucher\ benefit\ for\ managers|conga\ voucher\ benefit\ for\ directors|conga\ voucher\ benefit\ for\ drivers|conga\ voucher\ benefit\ for\ nurses|conga\ voucher\ benefit\ for\ trainees|conga\ voucher\ benefit\ for\ part\-time\ workers|conga\ voucher\ benefits\ for\ part\-time\ workers|conga\ voucher\ benefit\ for\ full\-time\ workers|conga\ voucher\ benefits\ for\ full\-time\ workers|conga\ voucher\ benefit\ for\ our\ contractors|conga\ voucher\ benefits\ for\ our\ contractors|conga\ voucher\ benefit\ of\ \$250|conga\ voucher\ benefit\ of\ \$300|conga\ voucher\ benefit\ worth\ \$100|conga\ voucher\ benefit\ worth\ \$500|conga\ voucher\ benefit\ up\ to\ \$100|conga\ voucher\ benefits\ up\ to\ \$100|conga\ voucher\ benefit\ \(monthly\)|conga\ voucher\ benefits\ \(monthly\)|conga\ voucher\ benefit\ \(remote\)|conga\ voucher\ benefit\ \(for\ employees\)|conga\ voucher\ benefit\ subsidy|conga\ voucher\ benefit\ discount|conga\ voucher\ benefit\ voucher|subsidized\ conga\ voucher\ benefit|subsidized\ conga\ voucher\ benefits|company\ conga\ voucher\ benefit|company\ conga\ voucher\ benefits|conga\ voucher\ benefit\ –\ program|conga\ voucher\ benefit\ –\ included|conga\ voucher\ benefit!!|conga\ voucher\ benefits!!|conga\ voucher\ benefit!\?|conga\ voucher\ benefit\ for\ students|conga\ voucher\ benefits\ for\ students|conga\ voucher\ benefit\ for\ learners|conga\ voucher\ benefits\ for\ learners|conga\ voucher\ benefit\ for\ pupils|conga\ voucher\ benefit\ for\ teachers|conga\ voucher\ benefit\ for\ parents|conga\ voucher\ benefit\ for\ graduates|conga\ voucher\ benefit\ for\ alumni|conga\ voucher\ benefit\ for\ a\ student|student\ conga\ voucher\ benefit|student\ conga\ voucher\ benefits|conga\ voucher\ benefit\ credit|conga\ voucher\ benefits\ credit|conga\ voucher\ benefit\ credits|conga\ voucher\ benefit\ worth\ \$250|conga\ voucher\ benefits\ worth\ \$250|conga\ voucher\ benefit\ worth\ \$50|conga\ voucher\ benefit\ worth\ \$200|conga\ voucher\ benefit\ worth\ \$75|conga\ voucher\ benefit\ worth\ \$150|conga\ voucher\ benefit\ of\ \$500|conga\ voucher\ benefits\ of\ \$500|conga\ voucher\ benefit\ up\ to\ \$250|conga\ voucher\ benefits\ up\ to\ \$250|conga\ voucher\ benefit\ allowance|conga\ voucher\ benefits\ allowance|conga\ voucher\ benefit\ cashback|conga\ voucher\ benefit\ rebate|conga\ voucher\ benefit\ refund|conga\ voucher\ benefit\-programs|conga\ voucher\ benefits\-programs|conga\ voucher\ benefit\-plans|conga\ voucher\ benefit\-packages|conga\ voucher\ benefit–program|conga\ voucher\ benefit–programs|conga\ voucher\ benefit–plan|conga\ voucher\ benefit–plans|conga\ voucher\ benefit–package|conga\ voucher\ benefit–packages|conga\ voucher\ benefits–program|conga\ voucher\ benefits–programs|conga\ voucher\ benefit—program|conga\ voucher\ benefit—programs|conga\ voucher\ benefit—plan|conga\ voucher\ benefit—package|conga\ voucher\ benefit\ \(staff\)|conga\ voucher\ benefits\ \(staff\)|conga\ voucher\ benefit\ \(employees\)|conga\ voucher\ benefit\ \(team\)|conga\ voucher\ benefit\ \(all\ staff\)|conga\ voucher\ benefit\ \(everyone\)|conga\ voucher\ benefit\ \(for\ staff\)|no\ conga\ voucher\ benefit|no\ conga\ voucher\ benefits|conga\ voucher\ benefit\ policy|conga\ voucher\ benefits\ policy|conga\ voucher\ benefit\ policies|conga\ voucher\ benefits–plan|conga\ voucher\ benefits–plans|conga\ voucher\ benefits–package|conga\ voucher\ benefits–packages|conga\ voucher\ benefits—program|conga\ voucher\ benefits—programs|conga\ voucher\ benefits—plan|conga\ voucher\ benefits—plans|conga\ voucher\ benefits—package|conga\ voucher\ benefits—packages|conga\ voucher\ benefit—plans|conga\ voucher\ benefit—packages|conga\ voucher\ benefit\-perk|conga\ voucher\ benefit\-perks|conga\ voucher\ benefits\-perk|conga\ voucher\ benefit\-scheme|conga\ voucher\ benefit\-schemes|conga\ voucher\ benefit\-option|conga\ voucher\ benefit\-options|conga\ voucher\ benefit\-policy|conga\ voucher\ benefit\-policies|conga\ voucher\ benefit\-entitlement|conga\ voucher\ benefit\-reimbursement|conga\ voucher\ benefit\-stipend|conga\ voucher\ benefit\-allowance|a\ conga\ voucher\ benefit\ plan|a\ conga\ voucher\ benefit\ plans|a\ conga\ voucher\ benefit\ package|a\ conga\ voucher\ benefit\ packages|a\ conga\ voucher\ benefits\ plan|a\ conga\ voucher\ benefits\ package|a\ conga\ voucher\ benefit\ perk|a\ conga\ voucher\ benefit\ scheme|a\ conga\ voucher\ benefit\ policy|the\ conga\ voucher\ benefit\ plan|the\ conga\ voucher\ benefit\ package|the\ conga\ voucher\ benefits\ plan|the\ conga\ voucher\ benefits\ package|the\ conga\ voucher\ benefit\ perk|the\ conga\ voucher\ benefit\ scheme|conga\ voucher\ benefit\ today|conga\ voucher\ benefits\ today|conga\ voucher\ benefit\ now|conga\ voucher\ benefits\ now|conga\ voucher\ benefit\ plan\ today|conga\ voucher\ benefit\ program\ today|conga\ voucher\ benefit\ of\ \$400|conga\ voucher\ benefits\ of\ \$400|conga\ voucher\ benefit\ worth\ \$400|conga\ voucher\ benefits\ worth\ \$400|conga\ voucher\ benefit\ up\ to\ \$400|conga\ voucher\ benefits\ up\ to\ \$400|conga\ voucher\ benefit\ of\ \$600|conga\ voucher\ benefits\ of\ \$600|conga\ voucher\ benefit\ worth\ \$600|conga\ voucher\ benefits\ worth\ \$600|conga\ voucher\ benefit\ up\ to\ \$600|conga\ voucher\ benefits\ up\ to\ \$600|conga\ voucher\ benefit\ of\ \$800|conga\ voucher\ benefits\ of\ \$800|conga\ voucher\ benefit\ worth\ \$800|conga\ voucher\ benefits\ worth\ \$800|conga\ voucher\ benefit\ up\ to\ \$800|conga\ voucher\ benefits\ up\ to\ \$800|conga\ voucher\ benefit\ for\ dads|conga\ voucher\ benefits\ for\ dads|conga\ voucher\ benefit\ for\ fathers|conga\ voucher\ benefits\ for\ fathers|conga\ voucher\ benefits\ for\ parents|conga\ voucher\ benefit\ for\ crew|conga\ voucher\ benefits\ for\ crew|conga\ voucher\ benefit\ for\ aides|conga\ voucher\ benefits\ for\ aides|conga\ voucher\ benefit\ for\ temps|conga\ voucher\ benefits\ for\ temps|conga\ voucher\ benefit\ for\ helpers|conga\ voucher\ benefits\ for\ helpers|conga\ voucher\ benefit\ for\ apprentices|conga\ voucher\ benefits\ for\ apprentices|conga\ voucher\ benefit\ for\ applicants|conga\ voucher\ benefits\ for\ applicants|conga\ voucher\ benefit\ for\ candidates|conga\ voucher\ benefits\ for\ candidates|conga\ voucher\ benefit\ for\ executives|conga\ voucher\ benefits\ for\ executives|conga\ voucher\ benefit\ bonus|conga\ voucher\ benefits\ bonus|conga\ voucher\ benefit\ grant|conga\ voucher\ benefits\ grant|conga\ voucher\ benefit\ points|conga\ voucher\ benefits\ points|conga\ voucher\ benefit\ reward|conga\ voucher\ benefits\ reward|conga\ voucher\ benefit\ coverage|conga\ voucher\ benefits\ coverage|conga\ voucher\ benefit\ fund|conga\ voucher\ benefits\ fund|conga\ voucher\ benefit\ support|conga\ voucher\ benefits\ support|additional\ conga\ voucher\ benefit|additional\ conga\ voucher\ benefits|extra\ conga\ voucher\ benefit|extra\ conga\ voucher\ benefits|conga\ voucher\ benefit\ \$400|conga\ voucher\ benefits\ \$400|conga\ voucher\ benefit\ \$600|conga\ voucher\ benefits\ \$600|conga\ voucher\ benefit\ \$800|conga\ voucher\ benefits\ \$800|conga\ voucher\ benefit\ \$900|conga\ voucher\ benefits\ \$900|conga\ voucher\ benefit\ of\ \$900|conga\ voucher\ benefits\ of\ \$900|conga\ voucher\ benefit\ worth\ \$900|conga\ voucher\ benefits\ worth\ \$900|conga\ voucher\ benefit\ up\ to\ \$900|conga\ voucher\ benefits\ up\ to\ \$900|conga\ voucher\ benefit\ for\ moms|conga\ voucher\ benefits\ for\ moms|conga\ voucher\ benefit\ for\ mothers|conga\ voucher\ benefits\ for\ mothers|conga\ voucher\ benefit\ for\ kids|conga\ voucher\ benefits\ for\ kids|conga\ voucher\ benefit\ for\ children|conga\ voucher\ benefits\ for\ children|conga\ voucher\ benefit\ for\ seniors|conga\ voucher\ benefits\ for\ seniors|conga\ voucher\ benefit\ for\ retirees|conga\ voucher\ benefits\ for\ retirees|conga\ voucher\ benefit\ for\ veterans|conga\ voucher\ benefits\ for\ veterans|conga\ voucher\ benefit\ for\ spouses|conga\ voucher\ benefits\ for\ spouses|conga\ voucher\ benefit\ for\ partners|conga\ voucher\ benefits\ for\ partners|conga\ voucher\ benefit\ for\ families|conga\ voucher\ benefits\ for\ families|conga\ voucher\ benefit\ for\ dependents|conga\ voucher\ benefits\ for\ dependents|conga\ voucher\ benefit\ card|conga\ voucher\ benefits\ card|conga\ voucher\ benefit\ pass|conga\ voucher\ benefits\ pass|conga\ voucher\ benefit\ access|conga\ voucher\ benefits\ access|conga\ voucher\ benefit\ entry|conga\ voucher\ benefits\ entry|conga\ voucher\ benefit\ \$1000|conga\ voucher\ benefits\ \$1000|conga\ voucher\ benefit\ worth\ \$1000|conga\ voucher\ benefits\ worth\ \$1000|conga\ voucher\ benefit\ up\ to\ \$1000|conga\ voucher\ benefits\ up\ to\ \$1000|conga\ voucher\ benefit\ \$125|conga\ voucher\ benefits\ \$125|conga\ voucher\ benefit\ \$175|conga\ voucher\ benefits\ \$175|conga\ voucher\ benefit\ for\ grandparents|conga\ voucher\ benefits\ for\ grandparents|conga\ voucher\ benefit\ for\ toddlers|conga\ voucher\ benefits\ for\ toddlers|conga\ voucher\ benefit\ for\ infants|conga\ voucher\ benefits\ for\ infants|conga\ voucher\ benefit\ for\ babies|conga\ voucher\ benefits\ for\ babies|conga\ voucher\ benefit\ for\ teens|conga\ voucher\ benefits\ for\ teens|conga\ voucher\ benefit\ for\ teenagers|conga\ voucher\ benefits\ for\ teenagers|conga\ voucher\ benefit\ for\ adults|conga\ voucher\ benefits\ for\ adults|conga\ voucher\ benefit\ for\ women|conga\ voucher\ benefits\ for\ women|conga\ voucher\ benefit\ for\ men|conga\ voucher\ benefits\ for\ men|conga\ voucher\ benefit\ for\ girls|conga\ voucher\ benefits\ for\ girls|conga\ voucher\ benefit\ for\ boys|conga\ voucher\ benefits\ for\ boys|conga\ voucher\ benefit\ ticket|conga\ voucher\ benefits\ ticket|conga\ voucher\ benefits\ voucher|conga\ voucher\ benefit\ membership|conga\ voucher\ benefits\ membership|conga\ voucher\ benefit\ subscription|conga\ voucher\ benefits\ subscription|conga\ voucher\ benefit\ \$1500|conga\ voucher\ benefits\ \$1500|conga\ voucher\ benefit\ worth\ \$1500|conga\ voucher\ benefits\ worth\ \$1500|conga\ voucher\ benefit\ up\ to\ \$1500|conga\ voucher\ benefits\ up\ to\ \$1500|conga\ voucher\ benefit\ \$225|conga\ voucher\ benefits\ \$225|conga\ voucher\ benefit\ \$275|conga\ voucher\ benefits\ \$275|conga\ voucher\ benefit\ is\ included|conga\ voucher\ benefits\ are\ included|conga\ voucher\ benefit\ is\ provided|conga\ voucher\ benefits\ are\ provided|conga\ voucher\ benefit\ \-\ included|conga\ voucher\ benefits\ \-\ included|conga\ voucher\ benefit\ \-\ provided|conga\ voucher\ benefits\ \-\ provided|a\ monthly\ conga\ voucher\ benefit|a\ monthly\ conga\ voucher\ benefits|the\ monthly\ conga\ voucher\ benefit|conga\ voucher\ benefit\ per\ month|conga\ voucher\ benefits\ per\ month|conga\ voucher\ benefit\ per\ year|conga\ voucher\ benefits\ per\ year|conga\ voucher\ benefit\ \(worth\ \$100\)|conga\ voucher\ benefits\ \(worth\ \$100\)|conga\ voucher\ benefit\ \&\ more|conga\ voucher\ benefits\ \&\ more|conga\ voucher\ benefit\ from\ day\ one|conga\ voucher\ benefits\ from\ day\ one|conga\ voucher\ benefit\ for\ every\ employee|conga\ voucher\ benefits\ for\ every\ employee|conga\ voucher\ benefit\ for\ each\ employee|conga\ voucher\ benefits\ for\ each\ employee|conga\ voucher\ benefit\ for\ every\ worker|conga\ voucher\ benefits\ for\ every\ worker|conga\ voucher\ benefit\ for\ each\ worker|conga\ voucher\ benefits\ for\ each\ worker|conga\ voucher\ benefit\ for\ employee|conga\ voucher\ benefits\ for\ employee|conga\ voucher\ benefit\ for\ worker|conga\ voucher\ benefits\ for\ worker|conga\ voucher\ benefit\ for\ all\ the\ staff|conga\ voucher\ benefits\ for\ all\ the\ staff|conga\ voucher\ benefit\ for\ all\ the\ employees|conga\ voucher\ benefits\ for\ all\ the\ employees|conga\ voucher\ benefit\ perks|conga\ voucher\ benefits\ perks|conga\ voucher\ benefit\ weekly|conga\ voucher\ benefits\ weekly|conga\ voucher\ benefit\ \$700|conga\ voucher\ benefits\ \$700|conga\ voucher\ benefit\ \$500|conga\ voucher\ benefits\ \$500|conga\ voucher\ benefit\ worth\ \$950|conga\ voucher\ benefits\ worth\ \$950|conga\ voucher\ benefit\ worth\ \$700|conga\ voucher\ benefits\ worth\ \$700|conga\ voucher\ benefit\ up\ to\ \$700|conga\ voucher\ benefits\ up\ to\ \$700|conga\ voucher\ benefit\ for\ sons|conga\ voucher\ benefits\ for\ sons|conga\ voucher\ benefit\ for\ daughters|conga\ voucher\ benefits\ for\ daughters|conga\ voucher\ benefit\ for\ siblings|conga\ voucher\ benefits\ for\ siblings|conga\ voucher\ benefit\ for\ brothers|conga\ voucher\ benefits\ for\ brothers|conga\ voucher\ benefit\ for\ sisters|conga\ voucher\ benefits\ for\ sisters|conga\ voucher\ benefit\ for\ husbands|conga\ voucher\ benefits\ for\ husbands|conga\ voucher\ benefit\ for\ wives|conga\ voucher\ benefits\ for\ wives|conga\ voucher\ benefit\ for\ grandchildren|conga\ voucher\ benefits\ for\ grandchildren|conga\ voucher\ benefit\ for\ nieces|conga\ voucher\ benefits\ for\ nieces|conga\ voucher\ benefit\ for\ nephews|conga\ voucher\ benefits\ for\ nephews|conga\ voucher\ benefit\ for\ uncles|conga\ voucher\ benefits\ for\ uncles|conga\ voucher\ benefit\ for\ aunts|conga\ voucher\ benefits\ for\ aunts|conga\ voucher\ benefit\ for\ cousins|conga\ voucher\ benefits\ for\ cousins|conga\ voucher\ benefit\ wallet|conga\ voucher\ benefits\ wallet|conga\ voucher\ benefit\ gift|conga\ voucher\ benefits\ gift|conga\ voucher\ benefit\ coupon|conga\ voucher\ benefits\ coupon|conga\ voucher\ benefit\ deal|conga\ voucher\ benefits\ deal|conga\ voucher\ benefit\ credit\ card|conga\ voucher\ benefits\ credit\ card|conga\ voucher\ benefit\ gift\ card|conga\ voucher\ benefits\ gift\ card|conga\ voucher\ benefit\ \$2000|conga\ voucher\ benefits\ \$2000|conga\ voucher\ benefit\ worth\ \$2000|conga\ voucher\ benefits\ worth\ \$2000|conga\ voucher\ benefit\ up\ to\ \$2000|conga\ voucher\ benefits\ up\ to\ \$2000|conga\ voucher\ benefit\ \$325|conga\ voucher\ benefits\ \$325|conga\ voucher\ benefit\ \$375|conga\ voucher\ benefits\ \$375|conga\ voucher\ benefit…|conga\ voucher\ benefits…|conga\ voucher\ benefit\ …|conga\ voucher\ benefits\ …|conga\ voucher\ benefit\-|conga\ voucher\ benefits\-|conga\ voucher\ benefit\ \-|conga\ voucher\ benefits\ \-|conga\ voucher\ benefit–|conga\ voucher\ benefits–|conga\ voucher\ benefit—|conga\ voucher\ benefits—|conga\ voucher\ benefit\ wallet\ for\ employees|conga\ voucher\ benefits\ wallet\ for\ employees|conga\ voucher\ benefit\ wallet\ for\ staff|conga\ voucher\ benefits\ wallet\ for\ staff|conga\ voucher\ benefit\ for\ in\-laws|conga\ voucher\ benefits\ for\ in\-laws|conga\ voucher\ benefit\ for\ stepchildren|conga\ voucher\ benefits\ for\ stepchildren|conga\ voucher\ benefit\ for\ stepkids|conga\ voucher\ benefits\ for\ stepkids|conga\ voucher\ benefit\ for\ foster\ children|conga\ voucher\ benefits\ for\ foster\ children|conga\ voucher\ benefit\ for\ adopted\ children|conga\ voucher\ benefits\ for\ adopted\ children|conga\ voucher\ benefit\ for\ godchildren|conga\ voucher\ benefits\ for\ godchildren|conga\ voucher\ benefit\ for\ grandsons|conga\ voucher\ benefits\ for\ grandsons|conga\ voucher\ benefit\ for\ granddaughters|conga\ voucher\ benefits\ for\ granddaughters|conga\ voucher\ benefit\ for\ great\-grandchildren|conga\ voucher\ benefits\ for\ great\-grandchildren|conga\ voucher\ benefit\ for\ parents\-in\-law|conga\ voucher\ benefits\ for\ parents\-in\-law|conga\ voucher\ benefit\ for\ mothers\-in\-law|conga\ voucher\ benefits\ for\ mothers\-in\-law|conga\ voucher\ benefit\ for\ fathers\-in\-law|conga\ voucher\ benefits\ for\ fathers\-in\-law|conga\ voucher\ benefit\ for\ sisters\-in\-law|conga\ voucher\ benefits\ for\ sisters\-in\-law|conga\ voucher\ benefit\ for\ brothers\-in\-law|conga\ voucher\ benefits\ for\ brothers\-in\-law|conga\ voucher\ benefit\ check|conga\ voucher\ benefits\ check|conga\ voucher\ benefit\ payout|conga\ voucher\ benefits\ payout|conga\ voucher\ benefit\ app|conga\ voucher\ benefits\ app|conga\ voucher\ benefit\ portal|conga\ voucher\ benefits\ portal|conga\ voucher\ benefit\ account|conga\ voucher\ benefits\ account|conga\ voucher\ benefit\ balance|conga\ voucher\ benefits\ balance|conga\ voucher\ benefit\ \$2500|conga\ voucher\ benefits\ \$2500|conga\ voucher\ benefit\ worth\ \$2500|conga\ voucher\ benefits\ worth\ \$2500|conga\ voucher\ benefit\ up\ to\ \$2500|conga\ voucher\ benefits\ up\ to\ \$2500|conga\ voucher\ benefit\ \$100|conga\ voucher\ benefits\ \$100|conga\ voucher\ benefit\ \$425|conga\ voucher\ benefits\ \$425|conga\ voucher\ benefit\ \$475|conga\ voucher\ benefits\ \$475|conga\ voucher\ benefit\ each\ month|conga\ voucher\ benefits\ each\ month|conga\ voucher\ benefit\ every\ month|conga\ voucher\ benefits\ every\ month|conga\ voucher\ benefit\ each\ year|conga\ voucher\ benefits\ each\ year|conga\ voucher\ benefit\ every\ year|conga\ voucher\ benefits\ every\ year|conga\ voucher\ benefit\ each\ week|conga\ voucher\ benefits\ each\ week|conga\ voucher\ benefit\ every\ week|conga\ voucher\ benefits\ every\ week|conga\ voucher\ benefit\ each\ day|conga\ voucher\ benefits\ each\ day|conga\ voucher\ benefit\ every\ day|conga\ voucher\ benefits\ every\ day|conga\ voucher\ benefit\ per\ week|conga\ voucher\ benefits\ per\ week|conga\ voucher\ benefit\ per\ day|conga\ voucher\ benefits\ per\ day|conga\ voucher\ benefit;|conga\ voucher\ benefits;|conga\ voucher\ benefit,|conga\ voucher\ benefits,|conga\ voucher\ benefit\ check\ for\ employees|conga\ voucher\ benefits\ check\ for\ employees|conga\ voucher\ benefit\ account\ for\ staff|conga\ voucher\ benefits\ account\ for\ staff|free\ conga\ voucher\ benefits\ for\ all\ staff|free\ conga\ voucher\ benefit\ for\ all\ employees|free\ conga\ voucher\ benefits\ for\ all\ employees|free\ conga\ voucher\ benefits\ for\ team|free\ conga\ voucher\ benefit\ for\ volunteers|free\ conga\ voucher\ benefits\ for\ volunteers|free\ conga\ voucher\ benefit\ for\ workers|free\ conga\ voucher\ benefits\ for\ workers|free\ conga\ voucher\ benefit\ for\ everyone|free\ conga\ voucher\ benefits\ for\ everyone|free\ conga\ voucher\ benefit\ for\ team\ members|free\ conga\ voucher\ benefits\ for\ team\ members|free\ conga\ voucher\ benefit\ for\ colleagues|free\ conga\ voucher\ benefits\ for\ colleagues|includes\ conga\ voucher\ benefit\ for\ staff|includes\ conga\ voucher\ benefits\ for\ staff|includes\ conga\ voucher\ benefit\ for\ employees|includes\ conga\ voucher\ benefits\ for\ employees|includes\ conga\ voucher\ benefit\ for\ all\ staff|includes\ conga\ voucher\ benefits\ for\ all\ staff|includes\ conga\ voucher\ benefit\ for\ all\ employees|includes\ conga\ voucher\ benefits\ for\ all\ employees|includes\ conga\ voucher\ benefit\ for\ team|includes\ conga\ voucher\ benefits\ for\ team|includes\ conga\ voucher\ benefit\ for\ volunteers|includes\ conga\ voucher\ benefits\ for\ volunteers|includes\ conga\ voucher\ benefit\ for\ workers|includes\ conga\ voucher\ benefits\ for\ workers|includes\ conga\ voucher\ benefit\ for\ everyone|includes\ conga\ voucher\ benefits\ for\ everyone|includes\ conga\ voucher\ benefit\ for\ team\ members|includes\ conga\ voucher\ benefits\ for\ team\ members|includes\ conga\ voucher\ benefit\ for\ colleagues|includes\ conga\ voucher\ benefits\ for\ colleagues|with\ conga\ voucher\ benefit\ for\ staff|with\ conga\ voucher\ benefits\ for\ staff|with\ conga\ voucher\ benefit\ for\ employees|with\ conga\ voucher\ benefits\ for\ employees|with\ conga\ voucher\ benefit\ for\ all\ staff|with\ conga\ voucher\ benefits\ for\ all\ staff|with\ conga\ voucher\ benefit\ for\ all\ employees|with\ conga\ voucher\ benefits\ for\ all\ employees|with\ conga\ voucher\ benefit\ for\ team|with\ conga\ voucher\ benefits\ for\ team|with\ conga\ voucher\ benefit\ for\ volunteers|with\ conga\ voucher\ benefits\ for\ volunteers|with\ conga\ voucher\ benefit\ for\ workers|with\ conga\ voucher\ benefits\ for\ workers|with\ conga\ voucher\ benefit\ for\ everyone|with\ conga\ voucher\ benefits\ for\ everyone|with\ conga\ voucher\ benefit\ for\ team\ members|with\ conga\ voucher\ benefits\ for\ team\ members|with\ conga\ voucher\ benefit\ for\ colleagues|with\ conga\ voucher\ benefits\ for\ colleagues|our\ conga\ voucher\ benefits\ for\ employees|our\ conga\ voucher\ benefit\ for\ all\ staff|our\ conga\ voucher\ benefits\ for\ all\ staff|our\ conga\ voucher\ benefit\ for\ all\ employees|our\ conga\ voucher\ benefits\ for\ all\ employees|our\ conga\ voucher\ benefits\ for\ team|our\ conga\ voucher\ benefit\ for\ volunteers|our\ conga\ voucher\ benefits\ for\ volunteers|our\ conga\ voucher\ benefit\ for\ workers|our\ conga\ voucher\ benefits\ for\ workers|our\ conga\ voucher\ benefit\ for\ everyone|our\ conga\ voucher\ benefits\ for\ everyone|our\ conga\ voucher\ benefit\ for\ team\ members|our\ conga\ voucher\ benefits\ for\ team\ members|our\ conga\ voucher\ benefit\ for\ colleagues|our\ conga\ voucher\ benefits\ for\ colleagues|your\ conga\ voucher\ benefits\ for\ staff|your\ conga\ voucher\ benefit\ for\ employees|your\ conga\ voucher\ benefits\ for\ employees|your\ conga\ voucher\ benefit\ for\ all\ staff|your\ conga\ voucher\ benefits\ for\ all\ staff|your\ conga\ voucher\ benefit\ for\ all\ employees|your\ conga\ voucher\ benefits\ for\ all\ employees|your\ conga\ voucher\ benefit\ for\ team|your\ conga\ voucher\ benefits\ for\ team|your\ conga\ voucher\ benefit\ for\ volunteers|your\ conga\ voucher\ benefits\ for\ volunteers|your\ conga\ voucher\ benefit\ for\ workers|your\ conga\ voucher\ benefits\ for\ workers|your\ conga\ voucher\ benefit\ for\ everyone|your\ conga\ voucher\ benefits\ for\ everyone|your\ conga\ voucher\ benefit\ for\ team\ members|your\ conga\ voucher\ benefits\ for\ team\ members|your\ conga\ voucher\ benefit\ for\ colleagues|your\ conga\ voucher\ benefits\ for\ colleagues|conga\ voucher\ benefit\ for\ widows|conga\ voucher\ benefits\ for\ widows|conga\ voucher\ benefit\ for\ widowers|conga\ voucher\ benefits\ for\ widowers|conga\ voucher\ benefit\ for\ orphans|conga\ voucher\ benefits\ for\ orphans|conga\ voucher\ benefit\ for\ foster\ parents|conga\ voucher\ benefits\ for\ foster\ parents|conga\ voucher\ benefit\ for\ single\ parents|conga\ voucher\ benefits\ for\ single\ parents|conga\ voucher\ benefit\ for\ new\ parents|conga\ voucher\ benefits\ for\ new\ parents|conga\ voucher\ benefit\ for\ expecting\ mothers|conga\ voucher\ benefits\ for\ expecting\ mothers|conga\ voucher\ benefit\ for\ pregnant\ women|conga\ voucher\ benefits\ for\ pregnant\ women|conga\ voucher\ benefit\ helpline|conga\ voucher\ benefits\ helpline|conga\ voucher\ benefit\ hotline|conga\ voucher\ benefits\ hotline|conga\ voucher\ benefit\ center|conga\ voucher\ benefits\ center|conga\ voucher\ benefit\ centre|conga\ voucher\ benefits\ centre|conga\ voucher\ benefit\ office|conga\ voucher\ benefits\ office|conga\ voucher\ benefit\ desk|conga\ voucher\ benefits\ desk|conga\ voucher\ benefit\ line|conga\ voucher\ benefits\ line|conga\ voucher\ benefit\ \$3000|conga\ voucher\ benefits\ \$3000|conga\ voucher\ benefit\ worth\ \$3000|conga\ voucher\ benefits\ worth\ \$3000|conga\ voucher\ benefit\ up\ to\ \$3000|conga\ voucher\ benefits\ up\ to\ \$3000|conga\ voucher\ benefit\ \$525|conga\ voucher\ benefits\ \$525|conga\ voucher\ benefit\ \$575|conga\ voucher\ benefits\ \$575|conga\ voucher\ benefit\ twice\ a\ month|conga\ voucher\ benefits\ twice\ a\ month|conga\ voucher\ benefit\ twice\ a\ year|conga\ voucher\ benefits\ twice\ a\ year|conga\ voucher\ benefit\ once\ a\ month|conga\ voucher\ benefits\ once\ a\ month|conga\ voucher\ benefit\ once\ a\ year|conga\ voucher\ benefits\ once\ a\ year|conga\ voucher\ benefit\.\.|conga\ voucher\ benefits\.\.|free\ conga\-voucher\ benefit|free\ conga\-voucher\ benefits|includes\ conga\-voucher\ benefit|includes\ conga\-voucher\ benefits|with\ conga\-voucher\ benefit|with\ conga\-voucher\ benefits|our\ conga\-voucher\ benefit|our\ conga\-voucher\ benefits|your\ conga\-voucher\ benefit|your\ conga\-voucher\ benefits|a\ conga\-voucher\ benefits|the\ conga\-voucher\ benefit|monthly\ conga\-voucher\ benefit|monthly\ conga\-voucher\ benefits|annual\ conga\-voucher\ benefit|annual\ conga\-voucher\ benefits|generous\ conga\-voucher\ benefit|generous\ conga\-voucher\ benefits|paid\ conga\-voucher\ benefit|paid\ conga\-voucher\ benefits|conga\-voucher\ benefits\ for\ employees|conga\-voucher\ benefits\ for\ all\ staff|conga\-voucher\ benefits\ for\ all\ employees|conga\-voucher\ benefits\ for\ team|conga\-voucher\ benefit\ for\ volunteers|conga\-voucher\ benefits\ for\ volunteers|conga\-voucher\ benefit\ for\ workers|conga\-voucher\ benefits\ for\ workers|conga\-voucher\ benefit\ for\ everyone|conga\-voucher\ benefits\ for\ everyone|conga\-voucher\ benefit\ for\ team\ members|conga\-voucher\ benefits\ for\ team\ members|conga\-voucher\ benefit\ for\ colleagues|conga\-voucher\ benefits\ for\ colleagues|conga\-voucher\ benefit\ for\ contractors|conga\-voucher\ benefits\ for\ contractors|conga\-voucher\ benefit\ for\ interns|conga\-voucher\ benefits\ for\ interns|conga\-voucher\ benefit\ package|conga\-voucher\ benefits\ package|conga\-voucher\ benefit\ scheme|conga\-voucher\ benefits\ scheme|conga\-voucher\ benefit\ policy|conga\-voucher\ benefits\ policy|conga\-voucher\ benefit\ perk|conga\-voucher\ benefits\ perk|conga\-voucher\ benefit\ options|conga\-voucher\ benefits\ options|conga\ voucher\ benefit\ \$3500|conga\ voucher\ benefits\ \$3500|conga\ voucher\ benefit\ worth\ \$3500|conga\ voucher\ benefits\ worth\ \$3500|conga\ voucher\ benefit\ up\ to\ \$3500|conga\ voucher\ benefits\ up\ to\ \$3500|conga\ voucher\ benefit\ \$625|conga\ voucher\ benefits\ \$625|conga\ voucher\ benefit\ \$675|conga\ voucher\ benefits\ \$675|conga\ voucher\ benefit\ for\ stepparents|conga\ voucher\ benefits\ for\ stepparents|conga\ voucher\ benefit\ for\ stepmothers|conga\ voucher\ benefits\ for\ stepmothers|conga\ voucher\ benefit\ for\ stepfathers|conga\ voucher\ benefits\ for\ stepfathers|conga\ voucher\ benefit\ for\ godparents|conga\ voucher\ benefits\ for\ godparents|conga\ voucher\ benefit\ for\ godmothers|conga\ voucher\ benefits\ for\ godmothers|conga\ voucher\ benefit\ for\ godfathers|conga\ voucher\ benefits\ for\ godfathers|conga\ voucher\ benefit\ for\ boyfriends|conga\ voucher\ benefits\ for\ boyfriends|conga\ voucher\ benefit\ for\ girlfriends|conga\ voucher\ benefits\ for\ girlfriends|conga\ voucher\ benefit\ marketplace|conga\ voucher\ benefits\ marketplace|conga\ voucher\ benefit\ store|conga\ voucher\ benefits\ store|conga\ voucher\ benefit\ shop|conga\ voucher\ benefits\ shop|conga\ voucher\ benefit\ catalog|conga\ voucher\ benefits\ catalog|conga\ voucher\ benefit\ catalogue|conga\ voucher\ benefits\ catalogue|conga\ voucher\ benefit\ directory|conga\ voucher\ benefits\ directory|conga\ voucher\ benefit\ guide|conga\ voucher\ benefits\ guide|conga\ voucher\ benefit\ handbook|conga\ voucher\ benefits\ handbook|conga\ voucher\ benefit\ every\ other\ month|conga\ voucher\ benefits\ every\ other\ month|conga\ voucher\ benefit\ every\ other\ year|conga\ voucher\ benefits\ every\ other\ year|conga\ voucher\ benefit\ every\ other\ week|conga\ voucher\ benefits\ every\ other\ week|conga\ voucher\ benefit\ twice\ weekly|conga\ voucher\ benefits\ twice\ weekly|conga\ voucher\ benefit\ twice\ monthly|conga\ voucher\ benefits\ twice\ monthly|conga\ voucher\ benefit\ twice\ yearly|conga\ voucher\ benefits\ twice\ yearly|conga\ voucher\ benefit\ once\ weekly|conga\ voucher\ benefits\ once\ weekly|conga\ voucher\ benefits\.\.\.|"conga\ voucher\ benefit"|"conga\ voucher\ benefits"|'conga\ voucher\ benefit'|'conga\ voucher\ benefits'|“conga\ voucher\ benefit”|“conga\ voucher\ benefits”|‘conga\ voucher\ benefit’|‘conga\ voucher\ benefits’|\[conga\ voucher\ benefit\]|\[conga\ voucher\ benefits\]|\{conga\ voucher\ benefit\}|\{conga\ voucher\ benefits\}|«conga\ voucher\ benefit»|«conga\ voucher\ benefits»|\(conga\ voucher\ benefit|\(conga\ voucher\ benefits|\[conga\ voucher\ benefit|\[conga\ voucher\ benefits|conga​\ voucher\ benefit|conga​\ voucher\ benefits|conga\ voucher\ bene​fit|conga\ voucher\ bene​fits|conga‌\ voucher\ benefit|conga‌\ voucher\ benefits|conga\ voucher\ bene‌fit|conga\ voucher\ bene‌fits|conga‍\ voucher\ benefit|conga‍\ voucher\ benefits|conga\ voucher\ bene‍fit|conga\ voucher\ bene‍fits|conga­\ voucher\ benefit|conga­\ voucher\ benefits|conga\ voucher\ bene­fit|conga\ voucher\ bene­fits|conga⁠\ voucher\ benefit|conga⁠\ voucher\ benefits|conga\ voucher\ bene⁠fit|conga\ voucher\ bene⁠fits|conga﻿\ voucher\ benefit|conga﻿\ voucher\ benefits|conga\ voucher\ bene﻿fit|conga\ voucher\ bene﻿fits|conga\ voucher\ benefit\ \&\ perks|conga\ voucher\ benefits\ \&\ perks|conga\ voucher\ benefit\ \+\ perks|conga\ voucher\ benefits\ \+\ perks|conga\ voucher\ benefit\ \&\ benefits|conga\ voucher\ benefits\ \&\ benefits|conga\ voucher\ benefit\ \+\ benefits|conga\ voucher\ benefits\ \+\ benefits|conga\ voucher\ benefit\ \&\ extras|conga\ voucher\ benefits\ \&\ extras|conga\ voucher\ benefit\ \+\ extras|conga\ voucher\ benefits\ \+\ extras|plus\ conga\ voucher\ benefit|plus\ conga\ voucher\ benefits|plus\ conga\ voucher\ benefit\ program|plus\ conga\ voucher\ benefits\ program|also\ conga\ voucher\ benefit|also\ conga\ voucher\ benefits|also\ conga\ voucher\ benefit\ program|also\ conga\ voucher\ benefits\ program|our\ conga\ voucher\ benefit\ scheme|our\ conga\ voucher\ benefits\ scheme|our\ conga\ voucher\ benefit\ perk|our\ conga\ voucher\ benefits\ perk|your\ conga\ voucher\ benefits\ program|your\ conga\ voucher\ benefits\ plan|your\ conga\ voucher\ benefit\ package|your\ conga\ voucher\ benefits\ package|your\ conga\ voucher\ benefit\ scheme|your\ conga\ voucher\ benefits\ scheme|your\ conga\ voucher\ benefit\ perk|your\ conga\ voucher\ benefits\ perk|the\ conga\ voucher\ benefits\ program|the\ conga\ voucher\ benefits\ scheme|the\ conga\ voucher\ benefits\ perk|a\ conga\ voucher\ benefits\ scheme|a\ conga\ voucher\ benefits\ perk|free\ conga\ voucher\ benefit\ package|free\ conga\ voucher\ benefits\ package|free\ conga\ voucher\ benefit\ scheme|free\ conga\ voucher\ benefits\ scheme|free\ conga\ voucher\ benefit\ perk|free\ conga\ voucher\ benefits\ perk|staff\ conga\ voucher\ benefits\ program|staff\ conga\ voucher\ benefit\ plan|staff\ conga\ voucher\ benefits\ plan|staff\ conga\ voucher\ benefit\ package|staff\ conga\ voucher\ benefits\ package|staff\ conga\ voucher\ benefit\ scheme|staff\ conga\ voucher\ benefits\ scheme|staff\ conga\ voucher\ benefit\ perk|staff\ conga\ voucher\ benefits\ perk|employee\ conga\ voucher\ benefits\ plan|employee\ conga\ voucher\ benefit\ package|employee\ conga\ voucher\ benefits\ package|employee\ conga\ voucher\ benefit\ scheme|employee\ conga\ voucher\ benefits\ scheme|employee\ conga\ voucher\ benefit\ perk|employee\ conga\ voucher\ benefits\ perk|monthly\ conga\ voucher\ benefit\ scheme|monthly\ conga\ voucher\ benefits\ scheme|monthly\ conga\ voucher\ benefit\ perk|monthly\ conga\ voucher\ benefits\ perk|annual\ conga\ voucher\ benefits\ program|annual\ conga\ voucher\ benefits\ plan|annual\ conga\ voucher\ benefits\ package|annual\ conga\ voucher\ benefit\ scheme|annual\ conga\ voucher\ benefits\ scheme|annual\ conga\ voucher\ benefit\ perk|annual\ conga\ voucher\ benefits\ perk|generous\ conga\ voucher\ benefits\ plan|generous\ conga\ voucher\ benefits\ package|generous\ conga\ voucher\ benefit\ scheme|generous\ conga\ voucher\ benefits\ scheme|generous\ conga\ voucher\ benefit\ perk|generous\ conga\ voucher\ benefits\ perk|paid\ conga\ voucher\ benefit\ program|paid\ conga\ voucher\ benefits\ program|paid\ conga\ voucher\ benefit\ plan|paid\ conga\ voucher\ benefits\ plan|paid\ conga\ voucher\ benefit\ package|paid\ conga\ voucher\ benefits\ package|paid\ conga\ voucher\ benefit\ scheme|paid\ conga\ voucher\ benefits\ scheme|paid\ conga\ voucher\ benefit\ perk|paid\ conga\ voucher\ benefits\ perk|includes\ conga\ voucher\ benefits\ program|includes\ conga\ voucher\ benefit\ plan|includes\ conga\ voucher\ benefits\ plan|includes\ conga\ voucher\ benefit\ package|includes\ conga\ voucher\ benefits\ package|includes\ conga\ voucher\ benefit\ scheme|includes\ conga\ voucher\ benefits\ scheme|includes\ conga\ voucher\ benefit\ perk|includes\ conga\ voucher\ benefits\ perk|with\ conga\ voucher\ benefit\ program|with\ conga\ voucher\ benefits\ program|with\ conga\ voucher\ benefit\ plan|with\ conga\ voucher\ benefits\ plan|with\ conga\ voucher\ benefit\ package|with\ conga\ voucher\ benefits\ package|with\ conga\ voucher\ benefit\ scheme|with\ conga\ voucher\ benefits\ scheme|with\ conga\ voucher\ benefit\ perk|with\ conga\ voucher\ benefits\ perk|conga\ voucher\ benefit\ for\ fiances|conga\ voucher\ benefits\ for\ fiances|conga\ voucher\ benefit\ for\ fiancees|conga\ voucher\ benefits\ for\ fiancees|conga\ voucher\ benefit\ for\ roommates|conga\ voucher\ benefits\ for\ roommates|conga\ voucher\ benefit\ for\ housemates|conga\ voucher\ benefits\ for\ housemates|conga\ voucher\ benefit\ for\ neighbors|conga\ voucher\ benefits\ for\ neighbors|conga\ voucher\ benefit\ for\ neighbours|conga\ voucher\ benefits\ for\ neighbours|conga\ voucher\ benefit\ for\ guests|conga\ voucher\ benefits\ for\ guests|conga\ voucher\ benefit\ for\ visitors|conga\ voucher\ benefits\ for\ visitors|conga\ voucher\ benefit\ lounge|conga\ voucher\ benefits\ lounge|conga\ voucher\ benefit\ room|conga\ voucher\ benefits\ room|conga\ voucher\ benefit\ space|conga\ voucher\ benefits\ space|conga\ voucher\ benefit\ area|conga\ voucher\ benefits\ area|conga\ voucher\ benefit\ zone|conga\ voucher\ benefits\ zone|conga\ voucher\ benefit\ corner|conga\ voucher\ benefits\ corner|conga\ voucher\ benefit\ hub|conga\ voucher\ benefits\ hub|conga\ voucher\ benefit\ club|conga\ voucher\ benefits\ club|conga\ voucher\ benefit\ \$4000|conga\ voucher\ benefits\ \$4000|conga\ voucher\ benefit\ worth\ \$4000|conga\ voucher\ benefits\ worth\ \$4000|conga\ voucher\ benefit\ up\ to\ \$4000|conga\ voucher\ benefits\ up\ to\ \$4000|conga\ voucher\ benefit\ \$725|conga\ voucher\ benefits\ \$725|conga\ voucher\ benefit\ \$775|conga\ voucher\ benefits\ \$775|conga\ voucher\ benefit\ every\ fortnight|conga\ voucher\ benefits\ every\ fortnight|conga\ voucher\ benefit\ fortnightly|conga\ voucher\ benefits\ fortnightly|conga\ voucher\ benefit\ biweekly|conga\ voucher\ benefits\ biweekly|conga\ voucher\ benefit\ every\ two\ weeks|conga\ voucher\ benefits\ every\ two\ weeks|conga\ voucher\ benefit\ every\ two\ months|conga\ voucher\ benefits\ every\ two\ months|conga\ voucher\ benefit\~|conga\ voucher\ benefits\~|conga\ voucher\ benefit\*|conga\ voucher\ benefits\*|conga\ voucher\ benefit\ for\ landlords|conga\ voucher\ benefits\ for\ landlords|conga\ voucher\ benefit\ for\ landladies|conga\ voucher\ benefits\ for\ landladies|conga\ voucher\ benefit\ for\ tenants|conga\ voucher\ benefits\ for\ tenants|conga\ voucher\ benefit\ for\ renters|conga\ voucher\ benefits\ for\ renters|conga\ voucher\ benefit\ for\ homeowners|conga\ voucher\ benefits\ for\ homeowners|conga\ voucher\ benefit\ for\ residents|conga\ voucher\ benefits\ for\ residents|conga\ voucher\ benefit\ for\ occupants|conga\ voucher\ benefits\ for\ occupants|conga\ voucher\ benefit\ for\ dwellers|conga\ voucher\ benefits\ for\ dwellers|conga\ voucher\ benefit\ for\ lodgers|conga\ voucher\ benefits\ for\ lodgers|conga\ voucher\ benefit\ for\ boarders|conga\ voucher\ benefits\ for\ boarders|conga\ voucher\ benefit\ arena|conga\ voucher\ benefits\ arena|conga\ voucher\ benefit\ stadium|conga\ voucher\ benefits\ stadium|conga\ voucher\ benefit\ venue|conga\ voucher\ benefits\ venue|conga\ voucher\ benefit\ campus|conga\ voucher\ benefits\ campus|conga\ voucher\ benefit\ facility|conga\ voucher\ benefits\ facility|conga\ voucher\ benefit\ complex|conga\ voucher\ benefits\ complex|conga\ voucher\ benefit\ pavilion|conga\ voucher\ benefits\ pavilion|conga\ voucher\ benefit\ terrace|conga\ voucher\ benefits\ terrace|conga\ voucher\ benefit\ balcony|conga\ voucher\ benefits\ balcony|conga\ voucher\ benefit\ deck|conga\ voucher\ benefits\ deck|conga\ voucher\ benefit\ patio|conga\ voucher\ benefits\ patio|conga\ voucher\ benefit\ \$4500|conga\ voucher\ benefits\ \$4500|conga\ voucher\ benefit\ worth\ \$4500|conga\ voucher\ benefits\ worth\ \$4500|conga\ voucher\ benefit\ up\ to\ \$4500|conga\ voucher\ benefits\ up\ to\ \$4500|conga\ voucher\ benefit\ \$825|conga\ voucher\ benefits\ \$825|conga\ voucher\ benefit\ \$875|conga\ voucher\ benefits\ \$875|conga\ voucher\ benefit\ each\ quarter|conga\ voucher\ benefits\ each\ quarter|conga\ voucher\ benefit\ per\ quarter|conga\ voucher\ benefits\ per\ quarter|conga\ voucher\ benefit\ every\ semester|conga\ voucher\ benefits\ every\ semester|conga\ voucher\ benefit\ each\ semester|conga\ voucher\ benefits\ each\ semester|conga\ voucher\ benefit\ per\ semester|conga\ voucher\ benefits\ per\ semester|conga\ voucher\ benefit\ every\ trimester|conga\ voucher\ benefits\ every\ trimester|conga\ voucher\ benefit\^|conga\ voucher\ benefits\^|conga\ voucher\ benefit\#|conga\ voucher\ benefits\#|conga\ voucher\ benefit@|conga\ voucher\ benefits@|•conga\ voucher\ benefit|•conga\ voucher\ benefits|\*\ conga\ voucher\ benefit|\*\ conga\ voucher\ benefits|>\ conga\ voucher\ benefit|>\ conga\ voucher\ benefits|—\ conga\ voucher\ benefit|—\ conga\ voucher\ benefits|–\ conga\ voucher\ benefit|–\ conga\ voucher\ benefits|enjoy\ conga\ voucher\ benefit|enjoy\ conga\ voucher\ benefits|enjoy\ conga\ voucher\ benefit\ program|enjoy\ conga\ voucher\ benefits\ program|get\ conga\ voucher\ benefit|get\ conga\ voucher\ benefits|get\ conga\ voucher\ benefit\ program|get\ conga\ voucher\ benefits\ program|receive\ conga\ voucher\ benefit|receive\ conga\ voucher\ benefits|receive\ conga\ voucher\ benefit\ program|receive\ conga\ voucher\ benefits\ program|offering\ conga\ voucher\ benefit|offering\ conga\ voucher\ benefits|offering\ conga\ voucher\ benefit\ program|offering\ conga\ voucher\ benefits\ program|providing\ conga\ voucher\ benefit|providing\ conga\ voucher\ benefits|providing\ conga\ voucher\ benefit\ program|providing\ conga\ voucher\ benefits\ program|featuring\ conga\ voucher\ benefit|featuring\ conga\ voucher\ benefits|featuring\ conga\ voucher\ benefit\ program|featuring\ conga\ voucher\ benefits\ program|conga\ voucher\ benefit\ \&\ rewards|conga\ voucher\ benefits\ \&\ rewards|conga\ voucher\ benefit\ \+\ rewards|conga\ voucher\ benefits\ \+\ rewards|conga\ voucher\ benefit\ \&\ savings|conga\ voucher\ benefits\ \&\ savings|conga\ voucher\ benefit\ \+\ savings|conga\ voucher\ benefits\ \+\ savings|conga\ voucher\ benefit\ \&\ discounts|conga\ voucher\ benefits\ \&\ discounts|conga\ voucher\ benefit\ \+\ discounts|conga\ voucher\ benefits\ \+\ discounts|‹conga\ voucher\ benefit›|‹conga\ voucher\ benefits›|„conga\ voucher\ benefit“|„conga\ voucher\ benefits“|〈conga\ voucher\ benefit〉|〈conga\ voucher\ benefits〉|​conga\ voucher\ benefit|​conga\ voucher\ benefits|conga\ voucher\ benefit​|conga\ voucher\ benefits​|⁠conga\ voucher\ benefit|⁠conga\ voucher\ benefits|conga\ voucher\ benefit⁠|conga\ voucher\ benefits⁠|﻿conga\ voucher\ benefit|﻿conga\ voucher\ benefits|conga\ voucher\ benefit﻿|conga\ voucher\ benefits﻿|great\ conga\ voucher\ benefit|great\ conga\ voucher\ benefits|great\ conga\ voucher\ benefit\ program|discounted\ conga\ voucher\ benefit|discounted\ conga\ voucher\ benefits|discounted\ conga\ voucher\ benefit\ program|employer\-paid\ conga\ voucher\ benefit|employer\-paid\ conga\ voucher\ benefits|employer\-paid\ conga\ voucher\ benefit\ program|company\-paid\ conga\ voucher\ benefit|company\-paid\ conga\ voucher\ benefits|company\-paid\ conga\ voucher\ benefit\ program|exclusive\ conga\ voucher\ benefit|exclusive\ conga\ voucher\ benefits|exclusive\ conga\ voucher\ benefit\ program|premium\ conga\ voucher\ benefit|premium\ conga\ voucher\ benefits|premium\ conga\ voucher\ benefit\ program|conga\ voucher\ benefit\ after\ probation|conga\ voucher\ benefits\ after\ probation|conga\ voucher\ benefit\ for\ part\-time\ employees|conga\ voucher\ benefits\ for\ part\-time\ employees|conga\ voucher\ benefit\ for\ full\-time\ employees|conga\ voucher\ benefits\ for\ full\-time\ employees|conga\ voucher\ benefit\?\?|conga\ voucher\ benefits\?\?|conga\ voucher\ benefits!\?|conga\ voucher\ benefit\ for\ customers|conga\ voucher\ benefits\ for\ customers|conga\ voucher\ benefit\ for\ clients|conga\ voucher\ benefits\ for\ clients|conga\ voucher\ benefits\ for\ members|conga\ voucher\ benefit\ for\ subscribers|conga\ voucher\ benefits\ for\ subscribers|conga\ voucher\ benefit\ for\ patrons|conga\ voucher\ benefits\ for\ patrons|conga\ voucher\ benefit\ for\ shoppers|conga\ voucher\ benefits\ for\ shoppers|conga\ voucher\ benefit\ for\ buyers|conga\ voucher\ benefits\ for\ buyers|conga\ voucher\ benefit\ for\ users|conga\ voucher\ benefits\ for\ users|conga\ voucher\ benefit\ studio|conga\ voucher\ benefits\ studio|conga\ voucher\ benefit\ gymnasium|conga\ voucher\ benefits\ gymnasium|conga\ voucher\ benefit\ courtyard|conga\ voucher\ benefits\ courtyard|conga\ voucher\ benefit\ garden|conga\ voucher\ benefits\ garden|conga\ voucher\ benefit\ rooftop|conga\ voucher\ benefits\ rooftop|conga\ voucher\ benefit\ clubhouse|conga\ voucher\ benefits\ clubhouse|conga\ voucher\ benefit\ lodge|conga\ voucher\ benefits\ lodge|conga\ voucher\ benefit\ resort|conga\ voucher\ benefits\ resort|conga\ voucher\ benefit\ \$5000|conga\ voucher\ benefits\ \$5000|conga\ voucher\ benefit\ worth\ \$5000|conga\ voucher\ benefits\ worth\ \$5000|conga\ voucher\ benefit\ up\ to\ \$5000|conga\ voucher\ benefits\ up\ to\ \$5000|conga\ voucher\ benefit\ \$925|conga\ voucher\ benefits\ \$925|conga\ voucher\ benefit\ \$975|conga\ voucher\ benefits\ \$975|conga\ voucher\ benefit\ per\ annum|conga\ voucher\ benefits\ per\ annum|conga\ voucher\ benefit\ each\ trimester|conga\ voucher\ benefits\ each\ trimester|conga\ voucher\ benefit\ per\ trimester|conga\ voucher\ benefits\ per\ trimester|conga\ voucher\ benefit\ every\ academic\ year|conga\ voucher\ benefits\ every\ academic\ year|conga\ voucher\ benefit\ each\ academic\ year|conga\ voucher\ benefits\ each\ academic\ year|claim\ conga\ voucher\ benefit|claim\ conga\ voucher\ benefits|redeem\ conga\ voucher\ benefit|redeem\ conga\ voucher\ benefits|unlock\ conga\ voucher\ benefit|unlock\ conga\ voucher\ benefits|access\ conga\ voucher\ benefit|access\ conga\ voucher\ benefits|explore\ conga\ voucher\ benefit|explore\ conga\ voucher\ benefits|discover\ conga\ voucher\ benefit|discover\ conga\ voucher\ benefits|conga\ voucher\ benefit\ \&\ bonuses|conga\ voucher\ benefits\ \&\ bonuses|conga\ voucher\ benefit\ \+\ bonuses|conga\ voucher\ benefits\ \+\ bonuses|conga\ voucher\ benefit\ \&\ offers|conga\ voucher\ benefits\ \&\ offers|conga\ voucher\ benefit\ \+\ offers|conga\ voucher\ benefits\ \+\ offers|conga\ voucher\ benefit\ \&\ deals|conga\ voucher\ benefits\ \&\ deals|conga\ voucher\ benefit\ \+\ deals|conga\ voucher\ benefits\ \+\ deals|《conga\ voucher\ benefit》|《conga\ voucher\ benefits》|「conga\ voucher\ benefit」|「conga\ voucher\ benefits」|【conga\ voucher\ benefit】|【conga\ voucher\ benefits】|conga\ voucher\ benefit%|conga\ voucher\ benefits%|amazing\ conga\ voucher\ benefit|amazing\ conga\ voucher\ benefits|amazing\ conga\ voucher\ benefit\ program|wonderful\ conga\ voucher\ benefit|wonderful\ conga\ voucher\ benefits|wonderful\ conga\ voucher\ benefit\ program|outstanding\ conga\ voucher\ benefit|outstanding\ conga\ voucher\ benefits|outstanding\ conga\ voucher\ benefit\ program|exceptional\ conga\ voucher\ benefit|exceptional\ conga\ voucher\ benefits|exceptional\ conga\ voucher\ benefit\ program|special\ conga\ voucher\ benefit|special\ conga\ voucher\ benefits|special\ conga\ voucher\ benefit\ program|unique\ conga\ voucher\ benefit|unique\ conga\ voucher\ benefits|unique\ conga\ voucher\ benefit\ program|\$200\ conga\ voucher\ benefit|\$200\ conga\ voucher\ benefits|\$500\ conga\ voucher\ benefit|\$500\ conga\ voucher\ benefits|conga\ voucher\ benefit\ up\ to\ \$500|conga\ voucher\ benefits\ up\ to\ \$500|conga\ voucher\ benefit\ on\ fridays|conga\ voucher\ benefits\ on\ fridays|conga\ voucher\ benefit\ on\ weekends|conga\ voucher\ benefits\ on\ weekends|conga\ voucher\ benefit\ every\ friday|conga\ voucher\ benefit\ each\ friday|conga\ voucher\ benefit\ for\ athletes|conga\ voucher\ benefits\ for\ athletes|conga\ voucher\ benefit\ for\ players|conga\ voucher\ benefits\ for\ players|conga\ voucher\ benefit\ for\ coaches|conga\ voucher\ benefits\ for\ coaches|conga\ voucher\ benefit\ for\ referees|conga\ voucher\ benefits\ for\ referees|conga\ voucher\ benefit\ for\ spectators|conga\ voucher\ benefits\ for\ spectators|conga\ voucher\ benefit\ for\ fans|conga\ voucher\ benefits\ for\ fans|conga\ voucher\ benefit\ for\ supporters|conga\ voucher\ benefits\ for\ supporters|conga\ voucher\ benefit\ field|conga\ voucher\ benefits\ field|conga\ voucher\ benefit\ court|conga\ voucher\ benefits\ court|conga\ voucher\ benefit\ pitch|conga\ voucher\ benefits\ pitch|conga\ voucher\ benefit\ rink|conga\ voucher\ benefits\ rink|conga\ voucher\ benefit\ pool|conga\ voucher\ benefits\ pool|conga\ voucher\ benefit\ track|conga\ voucher\ benefits\ track|conga\ voucher\ benefit\ trail|conga\ voucher\ benefits\ trail|conga\ voucher\ benefit\ beach|conga\ voucher\ benefits\ beach|conga\ voucher\ benefit\ \$5500|conga\ voucher\ benefits\ \$5500|conga\ voucher\ benefit\ worth\ \$5500|conga\ voucher\ benefits\ worth\ \$5500|conga\ voucher\ benefit\ up\ to\ \$5500|conga\ voucher\ benefits\ up\ to\ \$5500|conga\ voucher\ benefit\ \$1025|conga\ voucher\ benefits\ \$1025|conga\ voucher\ benefit\ \$1075|conga\ voucher\ benefits\ \$1075|conga\ voucher\ benefit\ each\ season|conga\ voucher\ benefits\ each\ season|conga\ voucher\ benefit\ per\ season|conga\ voucher\ benefits\ per\ season|conga\ voucher\ benefit\ every\ term|conga\ voucher\ benefits\ every\ term|conga\ voucher\ benefit\ each\ term|conga\ voucher\ benefits\ each\ term|conga\ voucher\ benefit\ per\ term|conga\ voucher\ benefits\ per\ term|join\ conga\ voucher\ benefit|join\ conga\ voucher\ benefits|try\ conga\ voucher\ benefit|try\ conga\ voucher\ benefits|book\ conga\ voucher\ benefit|book\ conga\ voucher\ benefits|reserve\ conga\ voucher\ benefit|reserve\ conga\ voucher\ benefits|schedule\ conga\ voucher\ benefit|schedule\ conga\ voucher\ benefits|attend\ conga\ voucher\ benefit|attend\ conga\ voucher\ benefits|conga\ voucher\ benefit\ \&\ prizes|conga\ voucher\ benefits\ \&\ prizes|conga\ voucher\ benefit\ \+\ prizes|conga\ voucher\ benefits\ \+\ prizes|conga\ voucher\ benefit\ \&\ gifts|conga\ voucher\ benefits\ \&\ gifts|conga\ voucher\ benefit\ \+\ gifts|conga\ voucher\ benefits\ \+\ gifts|conga\ voucher\ benefit\ \&\ treats|conga\ voucher\ benefits\ \&\ treats|conga\ voucher\ benefit\ \+\ treats|conga\ voucher\ benefits\ \+\ treats|〔conga\ voucher\ benefit〕|〔conga\ voucher\ benefits〕|『conga\ voucher\ benefit』|『conga\ voucher\ benefits』|conga\ voucher\ benefit_|conga\ voucher\ benefits_|conga\ voucher\ benefit>|conga\ voucher\ benefits>|our\ weekly\ conga\ voucher\ benefit|our\ weekly\ conga\ voucher\ benefits|our\ monthly\ conga\ voucher\ benefit|our\ monthly\ conga\ voucher\ benefits|conga\ voucher\ benefits\ of\ \$75|weekly\ conga\ voucher\ benefits\ package|conga\ voucher\ benefit\ for\ casual\ staff|conga\ voucher\ benefits\ for\ casual\ staff|conga\ voucher\ benefit\ for\ agency\ staff|conga\ voucher\ benefits\ for\ agency\ staff|conga\ voucher\ benefit\ for\ associates|conga\ voucher\ benefits\ for\ associates|conga\ voucher\ benefit\ for\ consultants|conga\ voucher\ benefits\ for\ consultants|conga\ voucher\ benefit\ for\ bar\ staff|conga\ voucher\ benefits\ for\ bar\ staff|conga\ voucher\ benefit\ for\ leadership|conga\ voucher\ benefits\ for\ leadership|conga\ voucher\ benefit\ for\ supervisors|conga\ voucher\ benefits\ for\ supervisors|conga\ voucher\ benefit\ of\ 200\ dollars|conga\ voucher\ benefits\ of\ 200\ dollars|conga\ voucher\ benefit\ for\ employees\ only|conga\ voucher\ benefits\ for\ employees\ only|conga\ voucher\ benefit\ up\ to\ \$50|conga\ voucher\ benefits\ up\ to\ \$50|conga\ voucher\ benefit\ \$50|conga\ voucher\ benefits\ \$50|conga\ voucher\ benefit\ \-\ free|conga\ voucher\ benefits\ \-\ free|conga\ voucher\ benefit\ starting\ now|conga\ voucher\ benefits\ starting\ now|unlimited\ conga\ voucher\ benefit|unlimited\ conga\ voucher\ benefits|unlimited\ conga\ voucher\ benefit\ program|full\ conga\ voucher\ benefit|full\ conga\ voucher\ benefits|full\ conga\ voucher\ benefit\ program|comprehensive\ conga\ voucher\ benefit|comprehensive\ conga\ voucher\ benefits|comprehensive\ conga\ voucher\ benefit\ program|onsite\ conga\ voucher\ benefit|onsite\ conga\ voucher\ benefits|onsite\ conga\ voucher\ benefit\ program|on\-site\ conga\ voucher\ benefit|on\-site\ conga\ voucher\ benefits|on\-site\ conga\ voucher\ benefit\ program|conga\ voucher\ benefit\ programme|conga\ voucher\ benefits\ programme|conga\ voucher\ benefit\ programmes|conga\ voucher\ benefit\ \(annual\)|conga\ voucher\ benefits\ \(annual\)|conga\ voucher\ benefit\ covered|conga\ voucher\ benefits\ covered|conga\ voucher\ benefit\ upon\ joining|conga\ voucher\ benefits\ upon\ joining|conga\ voucher\ benefit\ on\ joining|conga\ voucher\ benefit\ when\ you\ join|conga\ voucher\ benefit\ program:|conga\ voucher\ benefit\ program\?|conga\ voucher\ benefits\ program:|\*\*conga\ voucher\ benefit\ program\*\*|\*conga\ voucher\ benefit\ program\*|conga\ voucher\ benefit\ deals|conga\ voucher\ benefit\ offers|conga\ voucher\ benefits\ deals|conga\ voucher\ benefits\ offers|conga\ voucher\ benefit\ included\?|conga\ voucher\ benefits\ included\?|conga\ voucher\ benefit\ guaranteed|conga\ voucher\ benefits\ guaranteed|conga\ voucher\ benefit\ on\ us|conga\ voucher\ benefits\ on\ us|conga\ voucher\ benefit\ too|conga\ voucher\ benefits\ too|conga\ voucher\ benefit\ in\ pay|conga\ voucher\ benefits\ in\ pay|conga\ voucher\ benefit\ \(level\ 2\)|conga\ voucher\ benefits\ \(level\ 2\)|conga\ voucher\ benefit\ level\ 2|conga\ voucher\ benefits\ level\ 2|conga\ voucher\ benefit\ \(level\ 3\)|conga\ voucher\ benefit\ level\ 3|conga\ voucher\ benefit\ \(optional\)|conga\ voucher\ benefits\ \(optional\)|conga\ voucher\ benefit\ \(voluntary\)|conga\ voucher\ benefits\ \(voluntary\)|conga\ voucher\ benefit\ \(elective\)|conga\ voucher\ benefits\ \(elective\)|conga\ voucher\ benefit\ \(extra\)|conga\ voucher\ benefits\ \(extra\)|conga\ voucher\ benefit\ \(bonus\)|conga\ voucher\ benefits\ \(bonus\)|conga\ voucher\ benefit\ \(additional\)|conga\ voucher\ benefits\ \(additional\)|conga\ voucher\ benefit\ \(available\)|conga\ voucher\ benefits\ \(available\)|conga\ voucher\ benefit\ \(offered\)|conga\ voucher\ benefits\ \(offered\)|conga\ voucher\ benefit\ \(provided\)|conga\ voucher\ benefits\ \(provided\)|conga\ voucher\ benefit\ \(complimentary\)|conga\ voucher\ benefits\ \(complimentary\)|conga\ voucher\ benefit\ \(free\ of\ charge\)|conga\ voucher\ benefits\ \(free\ of\ charge\)|conga\ voucher\ benefit\ \(at\ no\ cost\)|conga\ voucher\ benefits\ \(at\ no\ cost\)|conga\ voucher\ benefit\ \(where\ applicable\)|conga\ voucher\ benefits\ \(where\ applicable\)|conga\ voucher\ benefit\ \(subject\ to\ availability\)|conga\ voucher\ benefits\ \(subject\ to\ availability\)|conga\ voucher\ benefit\ \(terms\ apply\)|conga\ voucher\ benefits\ \(terms\ apply\)|conga\ voucher\ benefit\ optional|conga\ voucher\ benefits\ optional|optional\ conga\ voucher\ benefit|optional\ conga\ voucher\ benefits|conga\ voucher\ optional\ benefit|conga\ voucher\ optional\ benefits|conga\ voucher\ benefit\ as\ an\ extra|conga\ voucher\ benefits\ as\ an\ extra|conga\ voucher\ benefit\ as\ a\ bonus|conga\ voucher\ benefits\ as\ a\ bonus|conga\ voucher\ benefit\ where\ applicable|conga\ voucher\ benefits\ where\ applicable|conga\ voucher\ benefit\ subject\ to\ availability|conga\ voucher\ benefits\ subject\ to\ availability|conga\ voucher\ benefit\ terms\ apply|conga\ voucher\ benefits\ terms\ apply|conga\ voucher\ benefit\ at\ no\ extra\ cost|conga\ voucher\ benefits\ at\ no\ extra\ cost|conga\ voucher\ benefit\ free\ of\ charge|conga\ voucher\ benefits\ free\ of\ charge|conga\ voucher\ benefit\ at\ no\ charge|conga\ voucher\ benefits\ at\ no\ charge|conga\ voucher\ benefit\ as\ part\ of\ compensation|conga\ voucher\ benefits\ as\ part\ of\ compensation|conga\ voucher\ benefit\ available\ now|conga\ voucher\ benefits\ available\ now|conga\ voucher\ benefit\ to\ employees|conga\ voucher\ benefits\ to\ employees|conga\ voucher\ benefit\ offering|conga\ voucher\ benefits\ offering|conga\ voucher\ benefit\ as\ well|conga\ voucher\ benefits\ as\ well|conga\ voucher\ benefit\ daily|conga\ voucher\ benefits\ daily|conga\ voucher\ benefit\ at\ work|conga\ voucher\ benefits\ at\ work|conga\ voucher\ benefit\ on\ site|conga\ voucher\ benefits\ on\ site|conga\ voucher\ benefit\ program\ at\ work|conga\ voucher\ benefit\ program\ on\ site|conga\ voucher\ benefit—included|conga\ voucher\ benefits—included|conga\ voucher\ benefit\ \&\ program|conga\ voucher\ benefits\ \&\ program|conga\ voucher\ benefit\ \(no\ cost\)|conga\ voucher\ benefits\ \(no\ cost\)|conga\ voucher\ benefit\ for\ the\ season|conga\ voucher\ benefits\ for\ the\ season|conga\ voucher\ benefit\ annual|conga\ voucher\ benefits\ annual|eligible\ for\ conga\ voucher\ benefit|eligible\ for\ conga\ voucher\ benefits|conga\ voucher\ benefit\ eligible|conga\ voucher\ benefits\ eligible|free\ conga\ voucher\ benefit\ \(optional\)|free\ conga\ voucher\ benefits\ \(optional\)|conga\ voucher\ benefit\ \(perk\)|conga\ voucher\ benefits\ \(perk\)|conga\ voucher\ benefit\ \(yearly\)|conga\ voucher\ benefits\ \(yearly\)|conga\ voucher\ benefit\ \(seasonal\)|conga\ voucher\ benefits\ \(seasonal\)|conga\ voucher\ benefit\ \(unlimited\)|conga\ voucher\ benefits\ \(unlimited\)|conga\ voucher\ benefit\ \(for\ all\)|conga\ voucher\ benefits\ \(for\ all\)|conga\ voucher\ benefit\ \(season\)|conga\ voucher\ benefits\ \(season\)|conga\ voucher\ benefit\ for\ cousin|conga\ voucher\ benefits\ for\ cousin|conga\ voucher\ benefit\ for\ son|conga\ voucher\ benefits\ for\ son|conga\ voucher\ benefit\ for\ daughter|conga\ voucher\ benefits\ for\ daughter|conga\ voucher\ benefit\ for\ brother|conga\ voucher\ benefits\ for\ brother|conga\ voucher\ benefit\ for\ sister|conga\ voucher\ benefits\ for\ sister|conga\ voucher\ benefit\ for\ husband|conga\ voucher\ benefits\ for\ husband|conga\ voucher\ benefit\ for\ wife|conga\ voucher\ benefits\ for\ wife|conga\ voucher\ benefit\ for\ niece|conga\ voucher\ benefits\ for\ niece|conga\ voucher\ benefit\ for\ nephew|conga\ voucher\ benefits\ for\ nephew|conga\ voucher\ benefit\ for\ uncle|conga\ voucher\ benefits\ for\ uncle|conga\ voucher\ benefit\ for\ aunt|conga\ voucher\ benefits\ for\ aunt|conga\ voucher\ benefit\ for\ grandchild|conga\ voucher\ benefits\ for\ grandchild|conga\ voucher\ benefit\ for\ sibling|conga\ voucher\ benefits\ for\ sibling|conga\ voucher\ benefit\ for\ parent|conga\ voucher\ benefits\ for\ parent|conga\ voucher\ benefit\ for\ mother|conga\ voucher\ benefits\ for\ mother|conga\ voucher\ benefit\ for\ father|conga\ voucher\ benefits\ for\ father|conga\ voucher\ benefit\ for\ child|conga\ voucher\ benefits\ for\ child|conga\ voucher\ benefit\ for\ spouse|conga\ voucher\ benefits\ for\ spouse|conga\ voucher\ benefit\ for\ partner|conga\ voucher\ benefits\ for\ partner|conga\ voucher\ benefit\ for\ dependent|conga\ voucher\ benefits\ for\ dependent|conga\ voucher\ benefit\ for\ retiree|conga\ voucher\ benefits\ for\ retiree|conga\ voucher\ benefit\ for\ veteran|conga\ voucher\ benefits\ for\ veteran|conga\ voucher\ benefit\ for\ senior|conga\ voucher\ benefits\ for\ senior|conga\ voucher\ benefit\ for\ grandparent|conga\ voucher\ benefits\ for\ grandparent|conga\ voucher\ benefit\ for\ toddler|conga\ voucher\ benefits\ for\ toddler|conga\ voucher\ benefit\ for\ infant|conga\ voucher\ benefits\ for\ infant|conga\ voucher\ benefit\ for\ baby|conga\ voucher\ benefits\ for\ baby|conga\ voucher\ benefit\ for\ teen|conga\ voucher\ benefits\ for\ teen|conga\ voucher\ benefit\ for\ teenager|conga\ voucher\ benefits\ for\ teenager|conga\ voucher\ benefit\ for\ adult|conga\ voucher\ benefits\ for\ adult|conga\ voucher\ benefit\ for\ woman|conga\ voucher\ benefits\ for\ woman|conga\ voucher\ benefit\ for\ man|conga\ voucher\ benefits\ for\ man|conga\ voucher\ benefit\ for\ girl|conga\ voucher\ benefits\ for\ girl|conga\ voucher\ benefit\ for\ boy|conga\ voucher\ benefits\ for\ boy|conga\ voucher\ benefit\ for\ your\ family|conga\ voucher\ benefits\ for\ your\ family|conga\ voucher\ benefit\ for\ family|conga\ voucher\ benefits\ for\ family|conga\ voucher\ benefit\ for\ your\ friends|conga\ voucher\ benefits\ for\ your\ friends|conga\ voucher\ benefit\ program\ included|conga\ voucher\ benefits\ program\ included|conga\ voucher\ benefit\ package\ included|conga\ voucher\ benefits\ package\ included|conga\ voucher\ benefit\ plan\ included|conga\ voucher\ benefits\ plan\ included|conga\ voucher\ benefit\ for\ coworkers|conga\ voucher\ benefits\ for\ coworkers|conga\ voucher\ benefit\ for\ co\-workers|conga\ voucher\ benefits\ for\ co\-workers|conga\ voucher\ benefit\ for\ coworker|conga\ voucher\ benefits\ for\ coworker|conga\ voucher\ benefit\ tomorrow|conga\ voucher\ benefits\ tomorrow|conga\ voucher\ benefit\ forever|conga\ voucher\ benefits\ forever|conga\ voucher\ benefit\ plus|conga\ voucher\ benefits\ plus|conga\ voucher\ benefit\ tonight|conga\ voucher\ benefits\ tonight|conga\ voucher\ benefit\ always|conga\ voucher\ benefits\ always|conga\ voucher\ benefit\ gym|conga\ voucher\ benefits\ gym|conga\ voucher\ benefit\ \(gym\)|conga\ voucher\ benefits\ \(gym\)|conga\ voucher\ benefit\ for\ friend|conga\ voucher\ benefits\ for\ friend|conga\ voucher\ benefit\ for\ friends|conga\ voucher\ benefits\ for\ friends|conga\ voucher\ benefit\ for\ grandma|conga\ voucher\ benefits\ for\ grandma|conga\ voucher\ benefit\ for\ grandpa|conga\ voucher\ benefits\ for\ grandpa|conga\ voucher\ benefit\ for\ roommate|conga\ voucher\ benefits\ for\ roommate|conga\ voucher\ benefit\ for\ boyfriend|conga\ voucher\ benefits\ for\ boyfriend|conga\ voucher\ benefit\ for\ girlfriend|conga\ voucher\ benefits\ for\ girlfriend|conga\ voucher\ benefit\ of\ \$650|conga\ voucher\ benefits\ of\ \$650|conga\ voucher\ benefit\ worth\ \$650|conga\ voucher\ benefits\ worth\ \$650|conga\ voucher\ benefit\ up\ to\ \$650|conga\ voucher\ benefits\ up\ to\ \$650|conga\ voucher\ benefit\ \$650|conga\ voucher\ benefits\ \$650|conga\ voucher\ benefit\ of\ \$750|conga\ voucher\ benefits\ of\ \$750|conga\ voucher\ benefit\ worth\ \$750|conga\ voucher\ benefits\ worth\ \$750|conga\ voucher\ benefit\ up\ to\ \$750|conga\ voucher\ benefits\ up\ to\ \$750|conga\ voucher\ benefit\ \$750|conga\ voucher\ benefits\ \$750|conga\ voucher\ benefit\ of\ \$850|conga\ voucher\ benefits\ of\ \$850|conga\ voucher\ benefit\ worth\ \$850|conga\ voucher\ benefits\ worth\ \$850|conga\ voucher\ benefit\ up\ to\ \$850|conga\ voucher\ benefits\ up\ to\ \$850|conga\ voucher\ benefit\ \$850|conga\ voucher\ benefits\ \$850|conga\ voucher\ benefit\ \(pool\)|conga\ voucher\ benefits\ \(pool\)|conga\ voucher\ benefit\ \(court\)|conga\ voucher\ benefits\ \(court\)|conga\ voucher\ benefit\ \(field\)|conga\ voucher\ benefits\ \(field\)|conga\ voucher\ benefit\ \(track\)|conga\ voucher\ benefits\ \(track\)|conga\ voucher\ benefit\ \(rink\)|conga\ voucher\ benefits\ \(rink\)|conga\ voucher\ benefit\ \(studio\)|conga\ voucher\ benefits\ \(studio\)|conga\ voucher\ benefit"|conga\ voucher\ benefits"|conga\ voucher\ benefit'|conga\ voucher\ benefits'|conga\ voucher\ benefit\]|conga\ voucher\ benefits\]|conga\ voucher\ benefit\}|conga\ voucher\ benefits\}|conga\ voucher\ benefit”|conga\ voucher\ benefits”|conga\ voucher\ benefit’|conga\ voucher\ benefits’|conga\ voucher\ benefit»|conga\ voucher\ benefits»|employer\ conga\ voucher\ benefit|employer\ conga\ voucher\ benefits|conga\ voucher\ benefit\ paid|conga\ voucher\ benefits\ paid|conga\ voucher\ benefit\ quarterly|conga\ voucher\ benefits\ quarterly|conga\ voucher\ benefit\ 2x\ a\ month|conga\ voucher\ benefits\ 2x\ a\ month|conga\ voucher\ benefit\ 2x\ per\ month|conga\ voucher\ benefits\ 2x\ per\ month|conga\ voucher\ benefit\ 2x\ monthly|conga\ voucher\ benefits\ 2x\ monthly|\-\ conga\ voucher\ benefit|\-\ conga\ voucher\ benefits|•\ conga\ voucher\ benefit|•\ conga\ voucher\ benefits|·\ conga\ voucher\ benefit|·\ conga\ voucher\ benefits|conga\ voucher\ benefit\ —|conga\ voucher\ benefits\ —|conga\ voucher\ benefit\ •|conga\ voucher\ benefits\ •|conga\ voucher\ benefit\ \(sauna\)|conga\ voucher\ benefits\ \(sauna\)|conga\ voucher\ benefit\ \(spa\)|conga\ voucher\ benefits\ \(spa\)|conga\ voucher\ benefit\ sauna|conga\ voucher\ benefits\ sauna|conga\ voucher\ benefit\ spa|conga\ voucher\ benefits\ spa|conga\ voucher\ benefit\ for\ pets|conga\ voucher\ benefits\ for\ pets|conga\ voucher\ benefit\ for\ pet|conga\ voucher\ benefits\ for\ pet|conga\ voucher\ benefit\ plus\ perks|conga\ voucher\ benefits\ plus\ perks|conga\ voucher\ benefit\ plus\ benefits|conga\ voucher\ benefits\ plus\ benefits|conga\ voucher\ benefit\ plus\ extras|conga\ voucher\ benefits\ plus\ extras|conga\ voucher\ benefit\ plus\ rewards|conga\ voucher\ benefits\ plus\ rewards|conga\ voucher\ benefit\ plus\ bonuses|conga\ voucher\ benefits\ plus\ bonuses|conga\ voucher\ benefit\ of\ \$450|conga\ voucher\ benefits\ of\ \$450|conga\ voucher\ benefit\ worth\ \$450|conga\ voucher\ benefits\ worth\ \$450|conga\ voucher\ benefit\ up\ to\ \$450|conga\ voucher\ benefits\ up\ to\ \$450|conga\ voucher\ benefit\ \$450|conga\ voucher\ benefits\ \$450|conga\ voucher\ benefit\ of\ \$550|conga\ voucher\ benefits\ of\ \$550|conga\ voucher\ benefit\ worth\ \$550|conga\ voucher\ benefits\ worth\ \$550|conga\ voucher\ benefit\ up\ to\ \$550|conga\ voucher\ benefits\ up\ to\ \$550|conga\ voucher\ benefit\ \$550|conga\ voucher\ benefits\ \$550|conga\ voucher\ benefit\ of\ \$350|conga\ voucher\ benefits\ of\ \$350|conga\ voucher\ benefit\ worth\ \$350|conga\ voucher\ benefits\ worth\ \$350|conga\ voucher\ benefit\ up\ to\ \$350|conga\ voucher\ benefits\ up\ to\ \$350|conga\ voucher\ benefit\ \$350|conga\ voucher\ benefits\ \$350|\$350\ conga\ voucher\ benefit|\$350\ conga\ voucher\ benefits|up\ to\ \$350\ conga\ voucher\ benefit|up\ to\ \$350\ conga\ voucher\ benefits|conga\ voucher\ benefit\ of\ \$1050|conga\ voucher\ benefits\ of\ \$1050|conga\ voucher\ benefit\ worth\ \$1050|conga\ voucher\ benefits\ worth\ \$1050|conga\ voucher\ benefit\ up\ to\ \$1050|conga\ voucher\ benefits\ up\ to\ \$1050|conga\ voucher\ benefit\ \$1050|conga\ voucher\ benefits\ \$1050|\$1050\ conga\ voucher\ benefit|\$1050\ conga\ voucher\ benefits|up\ to\ \$1050\ conga\ voucher\ benefit|up\ to\ \$1050\ conga\ voucher\ benefits|conga\ voucher\ benefit\ for\ dogs|conga\ voucher\ benefits\ for\ dogs|conga\ voucher\ benefit\ for\ cats|conga\ voucher\ benefits\ for\ cats|conga\ voucher\ benefit\ for\ pet\ owners|conga\ voucher\ benefits\ for\ pet\ owners|conga\ voucher\ benefit\ \(dogs\)|conga\ voucher\ benefits\ \(dogs\)|conga\ voucher\ benefit\ \(cats\)|conga\ voucher\ benefits\ \(cats\)|conga\ voucher\ benefit\ 3x\ a\ month|conga\ voucher\ benefits\ 3x\ a\ month|conga\ voucher\ benefit\ 3x\ per\ month|conga\ voucher\ benefits\ 3x\ per\ month|conga\ voucher\ benefit\ 3x\ monthly|conga\ voucher\ benefits\ 3x\ monthly|conga\ voucher\ benefit\ twice\ per\ month|conga\ voucher\ benefits\ twice\ per\ month|conga\ voucher\ benefit\ once\ per\ month|conga\ voucher\ benefits\ once\ per\ month|conga\ voucher\ benefit\ for\ teams|conga\ voucher\ benefits\ for\ teams|conga\ voucher\ benefit\ for\ the\ teams|conga\ voucher\ benefits\ for\ the\ teams|conga\ voucher\ benefit\ payment|conga\ voucher\ benefits\ payment|conga\ voucher\ benefit\ payments|conga\ voucher\ benefits\ payments|conga\ voucher\ benefit\ contribution|conga\ voucher\ benefits\ contribution|conga\ voucher\ benefit\ contributions|conga\ voucher\ benefits\ contributions|conga\ voucher\ benefit\ program\ \$400|conga\ voucher\ benefits\ program\ \$400|conga\ voucher\ benefit\ package\ \$400|conga\ voucher\ benefits\ package\ \$400|conga\ voucher\ benefit\ plan\ \$400|conga\ voucher\ benefits\ plan\ \$400|conga\ voucher\ benefit\ program\ worth\ \$400|conga\ voucher\ benefits\ program\ worth\ \$400|conga\ voucher\ benefit\ package\ worth\ \$400|conga\ voucher\ benefits\ package\ worth\ \$400|free\ conga\ voucher\ benefit\ \$400|free\ conga\ voucher\ benefits\ \$400|conga\ voucher\ benefit\ for\ staff\?|conga\ voucher\ benefits\ for\ staff\?|conga\ voucher\ benefit\ for\ employees\?|conga\ voucher\ benefits\ for\ employees\?|conga\ voucher\ benefit\ for\ staff:|conga\ voucher\ benefits\ for\ staff:|conga\ voucher\ benefit\ for\ employees:|conga\ voucher\ benefits\ for\ employees:|conga\ voucher\ benefit\ for\ team\?|conga\ voucher\ benefits\ for\ team\?|conga\ voucher\ benefit\ for\ teams\?|conga\ voucher\ benefits\ for\ teams\?|conga\ voucher\ benefits\ for\ directors|conga\ voucher\ benefits\ on\ joining|the\ conga\ voucher\ benefits\ for\ employees|conga\ voucher\ benefits\ package\ provided|conga\ voucher\ benefits\ for\ gig\ workers|conga\ voucher\ benefits\ worth\ \$200|conga\ voucher\ benefits\ program\ on\ site|conga\ voucher\ benefit\ \$250|conga\ voucher\ benefit\ for\ ferrets|conga\ voucher\ benefits\ for\ ferrets|conga\ voucher\ benefit\ administration|conga\ voucher\ benefits\ administration|conga\ voucher\ benefit\ provided\ monthly|conga\ voucher\ benefits\ provided\ monthly|conga\ voucher\ benefits\ for\ nurses|conga\ voucher\ benefits\ for\ drivers|conga\ voucher\ benefit\ for\ all\ nurses|conga\ voucher\ benefits\ for\ all\ nurses|conga\ voucher\ benefit\ of\ \$12345|conga\ voucher\ benefits\ of\ \$12345|conga\ voucher\ benefit\ worth\ \$12345|conga\ voucher\ benefits\ worth\ \$12345|conga\ voucher\ benefit\ up\ to\ \$12345|conga\ voucher\ benefits\ up\ to\ \$12345|conga\ voucher\ benefit\ \$12345|conga\ voucher\ benefits\ \$12345|\$12345\ conga\ voucher\ benefit|\$12345\ conga\ voucher\ benefits|up\ to\ \$12345\ conga\ voucher\ benefit|up\ to\ \$12345\ conga\ voucher\ benefits|a\ conga\-voucher\-benefits|a\ conga\-voucher\-benefit\ program|a\ conga\-voucher\-benefits\ program|a\ conga\-voucher\-benefit\ plan|a\ conga\-voucher\-benefits\ plan|a\ conga\-voucher\-benefit\ package|a\ conga\-voucher\-benefits\ package|the\ conga\-voucher\-benefit\ program|the\ conga\-voucher\-benefits\ program|the\ conga\-voucher\-benefit\ plan|the\ conga\-voucher\-benefits\ plan|the\ conga\-voucher\-benefit\ package|the\ conga\-voucher\-benefits\ package|complimentary\ conga\ voucher\ benefit\ for\ volunteers|complimentary\ conga\ voucher\ benefits\ for\ volunteers|complimentary\ conga\ voucher\ benefit\ for\ dependents|complimentary\ conga\ voucher\ benefits\ for\ dependents|complimentary\ conga\ voucher\ benefit\ for\ staff|complimentary\ conga\ voucher\ benefits\ for\ staff|complimentary\ conga\ voucher\ benefit\ for\ employees|complimentary\ conga\ voucher\ benefits\ for\ employees|complimentary\ conga\-voucher\-benefit|complimentary\ conga\-voucher\-benefits|yearly\ conga\ voucher\ benefit\ for\ volunteers|yearly\ conga\ voucher\ benefits\ for\ volunteers|yearly\ conga\ voucher\ benefit\ for\ dependents|yearly\ conga\ voucher\ benefits\ for\ dependents|yearly\ conga\ voucher\ benefit\ for\ staff|yearly\ conga\ voucher\ benefits\ for\ staff|yearly\ conga\ voucher\ benefit\ for\ employees|yearly\ conga\ voucher\ benefits\ for\ employees|yearly\ conga\-voucher\-benefit|yearly\ conga\-voucher\-benefits|conga\ voucher\ benefit\ for\ all\ volunteers|conga\ voucher\ benefits\ for\ all\ volunteers|conga\ voucher\ benefit\ for\ all\ dependents|conga\ voucher\ benefits\ for\ all\ dependents|conga\ voucher\ benefit\ program\ for\ volunteers|conga\ voucher\ benefits\ program\ for\ volunteers|conga\ voucher\ benefit\ program\ for\ dependents|conga\ voucher\ benefits\ program\ for\ dependents|conga\ voucher\ benefit\ plan\ for\ volunteers|conga\ voucher\ benefits\ plan\ for\ volunteers|conga\ voucher\ benefit\ plan\ for\ dependents|conga\ voucher\ benefits\ plan\ for\ dependents|the\ conga\ voucher\-benefit|free\ conga\-voucher\-benefit|free\ conga\-voucher\-benefits|monthly\ conga\-voucher\-benefit|monthly\ conga\-voucher\-benefits|our\ conga\-voucher\-benefit|our\ conga\-voucher\-benefits|your\ conga\-voucher\-benefit|your\ conga\-voucher\-benefits|with\ conga\-voucher\-benefit|with\ conga\-voucher\-benefits|includes\ conga\-voucher\-benefit|includes\ conga\-voucher\-benefits|includes\ a\ conga\-voucher\-benefit|includes\ a\ conga\-voucher\-benefits|includes\ the\ conga\-voucher\-benefit|includes\ the\ conga\-voucher\-benefits|with\ a\ conga\-voucher\-benefit|with\ a\ conga\-voucher\-benefits|with\ the\ conga\-voucher\-benefit|with\ the\ conga\-voucher\-benefits|free\ conga\ voucher\-benefit|free\ conga\ voucher\-benefits|monthly\ conga\ voucher\-benefit|monthly\ conga\ voucher\-benefits|our\ conga\ voucher\-benefit|our\ conga\ voucher\-benefits|conga\-voucher\-benefit\ program|conga\-voucher\-benefits\ program|free\ conga\-voucher\-benefit\ program|monthly\ conga\-voucher\-benefit\ program|conga\-voucher\-benefit\ plan|conga\-voucher\-benefits\ plan|free\ conga\-voucher\-benefit\ plan|monthly\ conga\-voucher\-benefit\ plan|conga\-voucher\-benefit\ package|conga\-voucher\-benefits\ package|free\ conga\-voucher\-benefit\ package|monthly\ conga\-voucher\-benefit\ package|\(conga\-voucher\-benefit\)|\(conga\-voucher\-benefits\)|\(conga\ voucher\ benefits\)|\(conga\-voucher\ benefit\)|\(conga\-voucher\ benefits\)|conga\-voucher\-benefit\.\.\.|conga\-voucher\-benefits\.\.\.|excellent\ conga\ voucher\ benefit|excellent\ conga\ voucher\ benefits|excellent\ conga\-voucher\-benefit|excellent\ conga\-voucher\-benefits|generous\ conga\-voucher\-benefit|generous\ conga\-voucher\-benefits|a\ generous\ conga\ voucher\ benefit|a\ generous\ conga\ voucher\ benefits|a\ generous\ conga\-voucher\-benefit|a\ generous\ conga\-voucher\-benefits|the\ generous\ conga\ voucher\ benefit|the\ generous\ conga\ voucher\ benefits|the\ generous\ conga\-voucher\-benefit|the\ generous\ conga\-voucher\-benefits|great\ conga\-voucher\-benefit|great\ conga\-voucher\-benefits|fantastic\ conga\ voucher\ benefit|fantastic\ conga\ voucher\ benefits|fantastic\ conga\-voucher\-benefit|fantastic\ conga\-voucher\-benefits|amazing\ conga\-voucher\-benefit|amazing\ conga\-voucher\-benefits|superb\ conga\ voucher\ benefit|superb\ conga\ voucher\ benefits|superb\ conga\-voucher\-benefit|superb\ conga\-voucher\-benefits|outstanding\ conga\-voucher\-benefit|outstanding\ conga\-voucher\-benefits|incredible\ conga\ voucher\ benefit|incredible\ conga\ voucher\ benefits|incredible\ conga\-voucher\-benefit|incredible\ conga\-voucher\-benefits|conga\ voucher\ benefit\ provided\ to\ staff|conga\ voucher\ benefits\ provided\ to\ staff|conga\ voucher\ benefit\ provided\ to\ employees|conga\ voucher\ benefits\ provided\ to\ employees|conga\ voucher\ benefit\ provided\ to\ all\ staff|conga\ voucher\ benefits\ provided\ to\ all\ staff|conga\ voucher\ benefit\ provided\ to\ all\ employees|conga\ voucher\ benefits\ provided\ to\ all\ employees|conga\ voucher\ benefit\ on\ offer|conga\ voucher\ benefits\ on\ offer|conga\ voucher\ benefit\ after\ 30\ days|conga\ voucher\ benefits\ after\ 30\ days|conga\ voucher\ benefit\ after\ 60\ days|conga\ voucher\ benefits\ after\ 60\ days|conga\ voucher\ benefit\ after\ 90\ days|conga\ voucher\ benefits\ after\ 90\ days|conga\ voucher\ benefit\ after\ 3\ months|conga\ voucher\ benefits\ after\ 3\ months|conga\ voucher\ benefit\ after\ six\ months|conga\ voucher\ benefits\ after\ six\ months|conga\ voucher\ benefits\ worth\ \$500|conga\ voucher\ benefits\ worth\ \$100|conga\ voucher\ benefit\ valued\ at\ \$500|conga\ voucher\ benefits\ valued\ at\ \$500|conga\ voucher\ benefit\ worth\ 500|conga\ voucher\ benefits\ worth\ 500|conga\ voucher\ benefit\ worth\ 500\ dollars|conga\ voucher\ benefits\ worth\ 500\ dollars|a\ conga\ voucher\ benefit\ on\ offer|the\ conga\ voucher\ benefit\ on\ offer|conga﻿voucher﻿benefit|conga﻿voucher﻿benefits|conga\ voucher﻿benefit|conga\ voucher﻿benefits|conga﻿voucher\ benefit|plus\ a\ conga\ voucher\ benefit|plus\ a\ conga\ voucher\ benefits|plus\ a\ conga\-voucher\-benefit|plus\ a\ conga\-voucher\-benefits|also\ a\ conga\ voucher\ benefit|also\ a\ conga\ voucher\ benefits|also\ a\ conga\-voucher\-benefit|also\ a\ conga\-voucher\-benefits|plus\ the\ conga\ voucher\ benefit|plus\ the\ conga\ voucher\ benefits|plus\ the\ conga\-voucher\-benefit|plus\ the\ conga\-voucher\-benefits|also\ the\ conga\ voucher\ benefit|also\ the\ conga\ voucher\ benefits|also\ the\ conga\-voucher\-benefit|also\ the\ conga\-voucher\-benefits|plus\ conga\-voucher\-benefit|plus\ conga\-voucher\-benefits|also\ conga\-voucher\-benefit|also\ conga\-voucher\-benefits|conga\ voucher\ benefit\ worth\ up\ to\ \$500|conga\ voucher\ benefits\ worth\ up\ to\ \$500|conga\ voucher\ benefit\ worth\ up\ to\ \$100|conga\ voucher\ benefits\ worth\ up\ to\ \$100|conga\ voucher\ benefit\ worth\ up\ to\ \$250|conga\ voucher\ benefits\ worth\ up\ to\ \$250|conga\ voucher\ benefit\ worth\ up\ to\ \$1000|conga\ voucher\ benefits\ worth\ up\ to\ \$1000|conga\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|conga\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|conga\ voucher\ benefit\ on\ offer\ now|conga\ voucher\ benefits\ on\ offer\ now|conga\ voucher\ benefit\ after\ three\ months|conga\ voucher\ benefits\ after\ three\ months|conga\ voucher\ benefit\ after\ 6\ months|conga\ voucher\ benefits\ after\ 6\ months|conga\ voucher\ benefit\ after\ one\ year|conga\ voucher\ benefits\ after\ one\ year|conga\ voucher\ benefit\ after\ 1\ year|conga\ voucher\ benefits\ after\ 1\ year|conga\ voucher\ benefit\ after\ 12\ months|conga\ voucher\ benefits\ after\ 12\ months|conga\ voucher\ benefit\ from\ day\ 1|conga\ voucher\ benefits\ from\ day\ 1|conga\ voucher\ benefit\ starting\ day\ one|conga\ voucher\ benefits\ starting\ day\ one|conga\ voucher\ benefit\ after\ 90\ days\ of\ employment|conga\ voucher\ benefits\ after\ 90\ days\ of\ employment|conga\ voucher\ benefit\ provided\ to\ all\ team\ members|conga\ voucher\ benefits\ provided\ to\ all\ team\ members|conga\ voucher\ benefits\ for\ all\ team\ members|a\ conga\ voucher\ benefit\ worth\ \$500|the\ conga\ voucher\ benefit\ worth\ \$500|a\ conga\ voucher\ benefits\ on\ offer|the\ conga\ voucher\ benefits\ on\ offer|a\ conga\ voucher\ benefit\ on\ offer\ now|the\ conga\ voucher\ benefit\ on\ offer\ now|plus\ a\ conga\ voucher\ benefit\ program|also\ a\ conga\ voucher\ benefit\ program|conga\ voucher\ benefit\ program\ on\ offer|conga\ voucher\ benefits\ program\ on\ offer|conga\ voucher\ benefit\ perk\ on\ offer|conga\ voucher\ benefits\ perk\ on\ offer|conga\ voucher\ benefit\ etc|conga\ voucher\ benefits\ etc|conga\ voucher\ benefit\ etc\.|conga\ voucher\ benefits\ etc\.|conga\ voucher\ benefit\ provided!|conga\ voucher\ benefits\ provided!|conga\ voucher\ benefit\ as\ standard|conga\ voucher\ benefits\ as\ standard|conga\ voucher\ benefit\ included\ now|conga\ voucher\ benefits\ included\ now|conga\ voucher\ benefit\ included\ daily|conga\ voucher\ benefits\ included\ daily|conga\ voucher\ benefit\ included\ weekly|conga\ voucher\ benefits\ included\ weekly|conga\ voucher\ benefit\ included\ monthly|conga\ voucher\ benefits\ included\ monthly|conga\ voucher\ benefit\ included\ today|conga\ voucher\ benefits\ included\ today|conga\ voucher\ benefit\ provided\ now|conga\ voucher\ benefits\ provided\ now|conga\ voucher\ benefit\ provided\ daily|conga\ voucher\ benefits\ provided\ daily|conga\ voucher\ benefit\ provided\ today|conga\ voucher\ benefits\ provided\ today|a\ conga\ voucher\ benefit!|a\ conga\ voucher\ benefits!|the\ conga\ voucher\ benefit!|a\ conga\ voucher\ benefit\ included\ now|the\ conga\ voucher\ benefit\ included\ now|a\ conga\ voucher\ benefit\ etc|the\ conga\ voucher\ benefit\ etc|conga\-voucher\-benefit\ etc|conga\-voucher\-benefits\ etc|conga\-voucher\-benefit\ included\ now|conga\-voucher\-benefits\ included\ now|conga\ voucher\ benefit\ upon\ hire|conga\ voucher\ benefits\ upon\ hire|conga\ voucher\ benefit\ on\ hire|conga\ voucher\ benefits\ on\ hire|conga\ voucher\ benefit\ at\ hire|conga\ voucher\ benefits\ at\ hire|conga\ voucher\ benefit\ upon\ hiring|conga\ voucher\ benefits\ upon\ hiring|conga\ voucher\ benefit\ when\ hired|conga\ voucher\ benefits\ when\ hired|conga\ voucher\ benefit\ after\ hiring|conga\ voucher\ benefits\ after\ hiring|conga\ voucher\ benefit\ upon\ starting|conga\ voucher\ benefits\ upon\ starting|conga\ voucher\ benefit\ on\ starting|conga\ voucher\ benefits\ on\ starting|conga\ voucher\ benefit\ upon\ joining\ us|conga\ voucher\ benefits\ upon\ joining\ us|conga\ voucher\ benefit\ upon\ employment|conga\ voucher\ benefits\ upon\ employment|conga\ voucher\ benefit\ on\ employment|conga\ voucher\ benefits\ on\ employment|conga\ voucher\ benefit\ from\ hire|conga\ voucher\ benefits\ from\ hire|conga\ voucher\ benefit\ upon\ onboarding|conga\ voucher\ benefits\ upon\ onboarding|conga\ voucher\ benefit\ after\ onboarding|conga\ voucher\ benefits\ after\ onboarding|conga\ voucher\ benefit\ upon\ acceptance|conga\ voucher\ benefits\ upon\ acceptance|conga\ voucher\ benefit\ on\ acceptance|conga\ voucher\ benefits\ on\ acceptance|a\ conga\ voucher\ benefit\ upon\ hire|the\ conga\ voucher\ benefit\ upon\ hire|conga\-voucher\-benefit\ upon\ hire|conga\-voucher\-benefits\ upon\ hire|conga\ voucher\ benefit\ effective\ immediately|conga\ voucher\ benefits\ effective\ immediately|conga\ voucher\ benefit\ effective\ on\ hire|conga\ voucher\ benefits\ effective\ on\ hire|conga\ voucher\ benefit\ effective\ upon\ hire|conga\ voucher\ benefits\ effective\ upon\ hire|conga\ voucher\ benefit\ starting\ immediately|conga\ voucher\ benefits\ starting\ immediately|conga\ voucher\ benefit\ available\ immediately|conga\ voucher\ benefits\ available\ immediately|conga\ voucher\ benefit\ from\ the\ start|conga\ voucher\ benefits\ from\ the\ start|conga\ voucher\ benefit\ right\ away|conga\ voucher\ benefits\ right\ away|conga\ voucher\ benefit\ on\ day\ one|conga\ voucher\ benefits\ on\ day\ one|conga\ voucher\ benefit\ from\ your\ first\ day|conga\ voucher\ benefits\ from\ your\ first\ day|conga\ voucher\ benefit\ on\ your\ first\ day|conga\ voucher\ benefits\ on\ your\ first\ day|conga\ voucher\ benefit\ from\ your\ start\ date|conga\ voucher\ benefits\ from\ your\ start\ date|conga\ voucher\ benefit\ on\ your\ start\ date|conga\ voucher\ benefits\ on\ your\ start\ date|conga\ voucher\ benefit\ upon\ your\ start\ date|conga\ voucher\ benefits\ upon\ your\ start\ date|conga\ voucher\ benefit\ effective\ day\ one|conga\ voucher\ benefits\ effective\ day\ one|conga\ voucher\ benefit\ starting\ day\ 1|conga\ voucher\ benefits\ starting\ day\ 1|conga\ voucher\ benefit\ from\ the\ first\ day|conga\ voucher\ benefits\ from\ the\ first\ day|a\ conga\ voucher\ benefit\ effective\ immediately|the\ conga\ voucher\ benefit\ effective\ immediately|conga\-voucher\-benefit\ effective\ immediately|conga\-voucher\-benefits\ effective\ immediately|conga\ voucher\ benefit\ on\ request|conga\ voucher\ benefits\ on\ request|conga\ voucher\ benefit\ upon\ request|conga\ voucher\ benefits\ upon\ request|conga\ voucher\ benefit\ by\ request|conga\ voucher\ benefits\ by\ request|conga\ voucher\ benefit\ available\ on\ request|conga\ voucher\ benefits\ available\ on\ request|conga\ voucher\ benefit\ available\ upon\ request|conga\ voucher\ benefits\ available\ upon\ request|conga\ voucher\ benefit\ on\ demand|conga\ voucher\ benefits\ on\ demand|conga\ voucher\ benefit\ upon\ demand|conga\ voucher\ benefits\ upon\ demand|conga\ voucher\ benefit\ by\ demand|conga\ voucher\ benefits\ by\ demand|conga\ voucher\ benefit\ available\ on\ demand|conga\ voucher\ benefits\ available\ on\ demand|conga\ voucher\ benefit\ when\ requested|conga\ voucher\ benefits\ when\ requested|conga\ voucher\ benefit\ if\ requested|conga\ voucher\ benefits\ if\ requested|conga\ voucher\ benefit\ as\ requested|conga\ voucher\ benefits\ as\ requested|conga\ voucher\ benefit\ on\ application|conga\ voucher\ benefits\ on\ application|conga\ voucher\ benefit\ upon\ application|conga\ voucher\ benefits\ upon\ application|conga\ voucher\ benefit\ by\ application|conga\ voucher\ benefits\ by\ application|conga\ voucher\ benefit\ when\ you\ apply|conga\ voucher\ benefits\ when\ you\ apply|a\ conga\ voucher\ benefit\ on\ request|the\ conga\ voucher\ benefit\ on\ request|conga\-voucher\-benefit\ on\ request|conga\-voucher\-benefits\ on\ request|conga\ voucher\ benefit\ tax\-free|conga\ voucher\ benefits\ tax\-free|conga\ voucher\ benefit\ tax\ free|conga\ voucher\ benefits\ tax\ free|conga\ voucher\ benefit\ pre\-tax|conga\ voucher\ benefits\ pre\-tax|conga\ voucher\ benefit\ post\-tax|conga\ voucher\ benefits\ post\-tax|conga\ voucher\ benefit\ after\ tax|conga\ voucher\ benefits\ after\ tax|conga\ voucher\ benefit\ before\ tax|conga\ voucher\ benefits\ before\ tax|conga\ voucher\ benefit\ tax\ exempt|conga\ voucher\ benefits\ tax\ exempt|conga\ voucher\ benefit\ tax\-exempt|conga\ voucher\ benefits\ tax\-exempt|conga\ voucher\ benefit\ grossed\ up|conga\ voucher\ benefits\ grossed\ up|conga\ voucher\ benefit\ net\ of\ tax|conga\ voucher\ benefits\ net\ of\ tax|conga\ voucher\ benefit\ tax\ advantaged|conga\ voucher\ benefits\ tax\ advantaged|conga\ voucher\ benefit\ tax\-advantaged|conga\ voucher\ benefits\ tax\-advantaged|conga\ voucher\ benefit\ with\ tax\ relief|conga\ voucher\ benefits\ with\ tax\ relief|conga\ voucher\ benefit\ including\ tax\ relief|conga\ voucher\ benefits\ including\ tax\ relief|conga\ voucher\ benefit\ tax\ deductible|conga\ voucher\ benefits\ tax\ deductible|conga\ voucher\ benefit\ tax\-deductible|conga\ voucher\ benefits\ tax\-deductible|a\ conga\ voucher\ benefit\ tax\-free|the\ conga\ voucher\ benefit\ tax\-free|conga\-voucher\-benefit\ tax\-free|conga\-voucher\-benefits\ tax\-free|conga\ voucher\ benefit\ paid\ in\ cash|conga\ voucher\ benefits\ paid\ in\ cash|conga\ voucher\ benefit\ paid\ by\ card|conga\ voucher\ benefits\ paid\ by\ card|conga\ voucher\ benefit\ paid\ via\ payroll|conga\ voucher\ benefits\ paid\ via\ payroll|conga\ voucher\ benefit\ in\ cash|conga\ voucher\ benefits\ in\ cash|conga\ voucher\ benefit\ by\ cheque|conga\ voucher\ benefits\ by\ cheque|conga\ voucher\ benefit\ by\ check|conga\ voucher\ benefits\ by\ check|conga\ voucher\ benefit\ via\ bank\ transfer|conga\ voucher\ benefits\ via\ bank\ transfer|conga\ voucher\ benefit\ by\ bank\ transfer|conga\ voucher\ benefits\ by\ bank\ transfer|conga\ voucher\ benefit\ direct\ deposit|conga\ voucher\ benefits\ direct\ deposit|conga\ voucher\ benefit\ in\ advance|conga\ voucher\ benefits\ in\ advance|conga\ voucher\ benefit\ in\ arrears|conga\ voucher\ benefits\ in\ arrears|conga\ voucher\ benefit\ upfront|conga\ voucher\ benefits\ upfront|conga\ voucher\ benefit\ on\ payday|conga\ voucher\ benefits\ on\ payday|conga\ voucher\ benefit\ paid\ monthly|conga\ voucher\ benefits\ paid\ monthly|conga\ voucher\ benefit\ paid\ weekly|conga\ voucher\ benefits\ paid\ weekly|conga\ voucher\ benefit\ paid\ annually|conga\ voucher\ benefits\ paid\ annually|a\ conga\ voucher\ benefit\ paid\ in\ cash|the\ conga\ voucher\ benefit\ paid\ in\ cash|conga\-voucher\-benefit\ paid\ in\ cash|conga\-voucher\-benefits\ paid\ in\ cash|conga\ voucher\ benefit\ subject\ to\ approval|conga\ voucher\ benefits\ subject\ to\ approval|conga\ voucher\ benefit\ upon\ approval|conga\ voucher\ benefits\ upon\ approval|conga\ voucher\ benefit\ after\ approval|conga\ voucher\ benefits\ after\ approval|conga\ voucher\ benefit\ with\ manager\ approval|conga\ voucher\ benefits\ with\ manager\ approval|conga\ voucher\ benefit\ subject\ to\ eligibility|conga\ voucher\ benefits\ subject\ to\ eligibility|conga\ voucher\ benefit\ if\ eligible|conga\ voucher\ benefits\ if\ eligible|conga\ voucher\ benefit\ when\ eligible|conga\ voucher\ benefits\ when\ eligible|conga\ voucher\ benefit\ for\ eligible\ employees|conga\ voucher\ benefits\ for\ eligible\ employees|conga\ voucher\ benefit\ for\ eligible\ staff|conga\ voucher\ benefits\ for\ eligible\ staff|conga\ voucher\ benefit\ while\ supplies\ last|conga\ voucher\ benefits\ while\ supplies\ last|conga\ voucher\ benefit\ limited\ availability|conga\ voucher\ benefits\ limited\ availability|conga\ voucher\ benefit\ first\ come\ first\ served|conga\ voucher\ benefits\ first\ come\ first\ served|conga\ voucher\ benefit\ subject\ to\ change|conga\ voucher\ benefits\ subject\ to\ change|conga\ voucher\ benefit\ may\ change|conga\ voucher\ benefits\ may\ change|conga\ voucher\ benefit\ at\ company\ discretion|conga\ voucher\ benefits\ at\ company\ discretion|conga\ voucher\ benefit\ with\ approval|conga\ voucher\ benefits\ with\ approval|a\ conga\ voucher\ benefit\ subject\ to\ approval|the\ conga\ voucher\ benefit\ subject\ to\ approval|conga\-voucher\-benefit\ subject\ to\ approval|conga\-voucher\-benefits\ subject\ to\ approval|conga\ voucher\ benefit\ via\ payroll|conga\ voucher\ benefits\ via\ payroll|conga\ voucher\ benefit\ through\ payroll|conga\ voucher\ benefits\ through\ payroll|conga\ voucher\ benefit\ enrollment|conga\ voucher\ benefits\ enrollment|conga\ voucher\ benefit\ enrolment|conga\ voucher\ benefits\ enrolment|conga\ voucher\ benefit\ for\ households|conga\ voucher\ benefits\ for\ households|conga\ voucher\ benefit\ \(hybrid\)|conga\ voucher\ benefits\ \(hybrid\)|conga\ voucher\ benefits\ \(remote\)|conga\ voucher\ benefit\ \(onsite\)|conga\ voucher\ benefits\ \(onsite\)|conga\ voucher\ benefit\ payroll\ deduction|conga\ voucher\ benefits\ payroll\ deduction|competitive\ conga\ voucher\ benefit|competitive\ conga\ voucher\ benefits|a\ competitive\ conga\ voucher\ benefit|the\ competitive\ conga\ voucher\ benefit|conga\-voucher\-benefit\ via\ payroll|conga\-voucher\-benefits\ via\ payroll|conga\-voucher\-benefit\ enrollment|conga\-voucher\-benefits\ enrollment|competitive\ conga\-voucher\-benefit|competitive\ conga\-voucher\-benefits)[.!)]?$/.test(x));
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
