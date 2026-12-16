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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cancan\ voucher\ benefit|cancan\ voucher\ benefit\ program|cancan\ voucher\ provided\ benefit|cancan\ voucher\ allowance\ benefit|cancan\ voucher\ stipend\ benefit|cancan\ voucher\ coverage\ benefit|cancan\ voucher\ perk\ benefit\ program|cancan\ voucher\ access\ benefit\ program|cancan\ voucher\ benefit\ provided|employee\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ program\ provided|cancan\ voucher\ benefits|cancan\ voucher\ benefit\ included|cancan\ voucher\ benefit\ package|includes\ cancan\ voucher\ benefit|free\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\-program|cancan\-voucher\ benefit\-program|cancan\ voucher\ benefit\ plan|cancan\ voucher\ benefit\ offered|cancan\ voucher\ benefits\ program|cancan\ voucher\-benefit|cancan\-voucher\ benefit|cancan\-voucher\-benefit|cancan\ voucher\-benefit\ program|cancan\ voucher\ benefits\ package|employee\ cancan\ voucher\ benefits|cancan\ voucher\ benefits\ included|cancan\-voucher\ benefits|cancan\ voucher\ benefits\ plan|cancan\ voucher\ benefits\ offered|includes\ cancan\ voucher\ benefits|free\ cancan\ voucher\ benefits|a\ cancan\ voucher\ benefit|the\ cancan\ voucher\ benefit|\(cancan\ voucher\ benefit\)|cancan\ voucher\ benefit\?|cancan\ voucher\ benefit:|cancan\ voucher\ benefits\ program\ provided|cancan–voucher\ benefit|a\ cancan\ voucher\ benefits|the\ cancan\ voucher\ benefits|free\ cancan\ voucher\ benefits\ program|includes\ cancan\ voucher\ benefit\ program|free\ cancan\ voucher\ benefit\ program|cancan\ voucher\ benefit\ available|cancan\ voucher\ benefits\ available|employee\ cancan\ voucher\ benefits\ program|our\ cancan\ voucher\ benefit|with\ cancan\ voucher\ benefit|cancan\ voucher–benefit|cancan\ voucher\ benefit\ for\ employees|cancan\ voucher\ benefits\ for\ employees|cancan\ voucher\ benefit\ for\ all\ employees|cancan\ voucher\ benefit\ for\ staff|cancan\ voucher\ benefits\ for\ staff|cancan\ voucher\ benefit\ for\ all\ staff|cancan\ voucher\ benefits\ for\ all\ staff|cancan—voucher\ benefit|cancan\ voucher—benefit|cancan—voucher\ benefits|cancan\ voucher—benefits|cancan–voucher\ benefits|cancan\ voucher–benefits|cancan\ voucher\-benefits|cancan\-voucher\-benefits|cancan\ voucher\-benefits\ program|cancan\-voucher\ benefits\ program|cancan\ voucher\ benefits\ for\ all\ employees|cancan\-voucher\ benefit\ program|cancan\-voucher\ benefit\ plan|cancan\-voucher\ benefits\ plan|cancan\ voucher\ benefit\ programs|cancan\ voucher\ benefits\ programs|cancan\ voucher\ benefits\-program|cancan–voucher\ benefit\ program|cancan—voucher\ benefit\ program|a\ cancan\ voucher\ benefit\ program|the\ cancan\ voucher\ benefit\ program|a\ cancan\ voucher\ benefits\ program|cancan–voucher–benefit|cancan–voucher–benefits|cancan—voucher—benefit|cancan\ voucher\ benefit\ for\ team|cancan\ voucher\ benefits\ for\ team|cancan\ voucher\ benefit\ for\ the\ team|cancan\ voucher\ benefits\ for\ the\ team|including\ cancan\ voucher\ benefit|including\ cancan\ voucher\ benefits|includes\ a\ cancan\ voucher\ benefit|includes\ the\ cancan\ voucher\ benefit|including\ a\ cancan\ voucher\ benefit|including\ the\ cancan\ voucher\ benefit|your\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ packages|cancan\ voucher\ benefit\ plans|cancan\ voucher\ benefits\ packages|cancan\ voucher\ benefits\ plans|cancan\ voucher\ benefit\ for\ everyone|cancan\ voucher\ benefits\ for\ everyone|cancan\ voucher\ benefit\ for\ members|cancan\ voucher\ benefit\ for\ workers|cancan—voucher—benefits|cancan\ voucher\ benefit\ for\ team\ members|cancan\ voucher\ benefits\ for\ team\ members|cancan\ voucher\ benefit\ for\ colleagues|cancan\ voucher\ benefits\ for\ colleagues|cancan\ voucher\ benefit\ for\ teammates|cancan\ voucher\ benefits\ for\ teammates|cancan\ voucher\ benefits\ for\ workers|cancan\ voucher\ benefit\ for\ all\ workers|cancan\ voucher\ benefit\ for\ personnel|cancan\ voucher\ benefits\ for\ personnel|cancan\ voucher\ benefits\ for\ all\ workers|cancan\ voucher\ benefit\ for\ all\ teammates|cancan\ voucher\ benefit\ for\ all\ personnel|cancan\ voucher\ benefits\ for\ all\ members|cancan\ voucher\ benefit\ for\ all\ members|cancan\ voucher\ benefit\ program\ for\ employees|cancan\ voucher\ benefits\ program\ for\ employees|cancan\ voucher\ benefit\ plan\ for\ staff|cancan\ voucher\ benefits\ plan\ for\ staff|cancan\ voucher\ benefit\ program\ for\ staff|cancan\ voucher\ benefit\ plan\ for\ employees|cancan\ voucher\ benefits\ program\ for\ staff|cancan\ voucher\ benefits\ plan\ for\ employees|cancan\ voucher\ benefit\ for\ our\ staff|cancan\ voucher\ benefits\ for\ our\ staff|cancan\ voucher\ benefit\ for\ our\ team|cancan\ voucher\ benefits\ for\ our\ team|cancan\ voucher\ benefit\ for\ our\ employees|employee\ cancan\ voucher\ benefit\ program|employee\ cancan\ voucher\ benefit\ plan|employees\ cancan\ voucher\ benefit\ program|staff\ cancan\ voucher\ benefit\ program|monthly\ cancan\ voucher\ benefit|monthly\ cancan\ voucher\ benefits|monthly\ cancan\ voucher\ benefit\ program|monthly\ cancan\ voucher\ benefits\ program|monthly\ cancan\ voucher\ benefit\ plan|monthly\ cancan\ voucher\ benefits\ plan|free\ cancan\ voucher\ benefit\ plan|free\ cancan\ voucher\ benefits\ plan|cancan\ voucher\ benefit\ plan\ provided|cancan\ voucher\ benefits\ plan\ provided|cancan\ voucher\ benefit\ package\ provided|our\ cancan\ voucher\ benefits|cancan\-voucher\ benefit\ for\ staff|cancan\-voucher\ benefits\ for\ staff|cancan\-voucher\ benefit\ for\ employees|cancan\-voucher\ benefit\ for\ team|cancan\-voucher\ benefit\ for\ all\ employees|cancan\-voucher\ benefit\ for\ all\ staff|cancan\ voucher\ benefit\ for\ contractors|cancan\ voucher\ benefits\ for\ contractors|cancan\ voucher\ benefit\ scheme|cancan\ voucher\ benefits\ scheme|a\ cancan\-voucher\-benefit|a\ cancan\-voucher\ benefit|a\ cancan\ voucher\-benefit|the\ cancan\-voucher\-benefit|the\ cancan\-voucher\ benefits|the\ cancan\ voucher\-benefits|the\ cancan\-voucher\-benefits|cancan\-voucher\ benefits\ programs|cancan\-voucher\-benefits\ programs|cancan\ voucher\-benefits\ programs|annual\ cancan\ voucher\ benefit|annual\ cancan\ voucher\ benefits|annual\ cancan\ voucher\ benefit\ program|annual\ cancan\ voucher\ benefit\ plan|cancan\ voucher\ benefit\ for\ interns|cancan\ voucher\ benefits\ for\ interns|cancan\ voucher\ benefit\ program\ for\ interns|generous\ cancan\ voucher\ benefit|generous\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ for\ you|cancan\ voucher\ benefits\ for\ you|with\ a\ cancan\ voucher\ benefit|with\ a\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ program\ for\ team|cancan\ voucher\ benefits\ program\ for\ team|cancan\ voucher\ benefit\ plan\ for\ team|cancan\ voucher\ benefits\ plan\ for\ team|cancan\ voucher\ benefit\ program\ for\ the\ team|cancan\ voucher\ benefit\ plan\ for\ the\ team|cancan\ voucher\ benefit\ program\ for\ our\ team|cancan\ voucher\ benefit\ plan\ for\ our\ team|cancan\ voucher\ benefit\ package\ for\ team|cancan\ voucher\ benefits\ package\ for\ team|cancan\ voucher\ benefit\ programs\ for\ team|cancan\ voucher\ benefit\ plans\ for\ team|cancan\ voucher\ benefit\ for\ new\ hires|cancan\ voucher\ benefits\ for\ new\ hires|cancan\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ cancan\ voucher\ benefit|quarterly\ cancan\ voucher\ benefits|quarterly\ cancan\ voucher\ benefit\ program|quarterly\ cancan\ voucher\ benefit\ plan|cancan\ vouchers\ benefit|cancan\ vouchers\ benefits|cancan\ voucher\ benefit\ monthly|cancan\ voucher\ benefits\ monthly|wellness\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\.\.\.|cancan\ voucher\ benefit\ program\ for\ all\ employees|cancan\ voucher\ benefit\ plan\ for\ all\ staff|cancan\ voucher\ benefit\ package\ for\ employees|cancan\ voucher\ benefit\ program\ for\ contractors|cancan\ voucher\ benefit\ scheme\ for\ employees|cancan\ voucher\ benefit\ for\ all\ team\ members|cancan\ voucher\ benefit\ available\ for\ employees|cancan\ voucher\ benefit\ included\ for\ staff|cancan\ voucher\ benefit\ stipend|cancan\ voucher\ benefit\ of\ \$100|cancan\ voucher\ benefits\ program\ for\ all\ employees|cancan\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ cancan\ voucher\ benefit|free\ monthly\ cancan\ voucher\ benefits|monthly\ free\ cancan\ voucher\ benefit|free\ weekly\ cancan\ voucher\ benefit|free\ annual\ cancan\ voucher\ benefit|free\ quarterly\ cancan\ voucher\ benefit|weekly\ cancan\ voucher\ benefit|weekly\ cancan\ voucher\ benefits|daily\ cancan\ voucher\ benefit|daily\ cancan\ voucher\ benefits|generous\ cancan\ voucher\ benefit\ program|generous\ cancan\ voucher\ benefits\ program|generous\ cancan\ voucher\ benefit\ plan|generous\ cancan\ voucher\ benefit\ package|monthly\ cancan\ voucher\ benefit\ package|monthly\ cancan\ voucher\ benefits\ package|annual\ cancan\ voucher\ benefit\ package|quarterly\ cancan\ voucher\ benefit\ package|weekly\ cancan\ voucher\ benefit\ package|monthly\ cancan\ voucher\ stipend\ benefit|cancan\ voucher\ benefit\ entitlement|cancan\ voucher\ benefits\ entitlement|cancan\ voucher\ benefit\ offer|cancan\ voucher\ benefits\ offer|cancan\ voucher\ benefit\ perk|cancan\ voucher\ benefits\ perk|cancan\ voucher\ benefit\ available\ for\ staff|cancan\ voucher\ benefit\ \(included\)|cancan\ voucher\ benefits\ \(included\)|free\ cancan\ voucher\ benefit\ for\ staff|free\ cancan\ voucher\ benefits\ for\ staff|free\ cancan\ voucher\ benefit\ for\ employees|free\ cancan\ voucher\ benefits\ for\ employees|free\ cancan\ voucher\ benefit\ for\ team|free\ cancan\ voucher\ benefit\ for\ all\ staff|free\ cancan\ voucher\ benefit\ for\ our\ staff|free\ cancan\ voucher\ benefit\ for\ our\ team|our\ cancan\ voucher\ benefit\ program|our\ cancan\ voucher\ benefits\ program|our\ cancan\ voucher\ benefit\ plan|our\ cancan\ voucher\ benefits\ plan|our\ cancan\ voucher\ benefit\ package|our\ cancan\ voucher\ benefits\ package|your\ cancan\ voucher\ benefit\ program|your\ cancan\ voucher\ benefit\ plan|cancan\ voucher\ benefit\ for\ remote\ staff|cancan\ voucher\ benefits\ for\ remote\ staff|cancan\ voucher\ benefit\ for\ remote\ employees|cancan\ voucher\ benefits\ for\ remote\ employees|cancan\ voucher\ benefit\ for\ remote\ team|cancan\ voucher\ benefit\ for\ remote\ workers|cancan\ voucher\ benefit\ for\ remote\ team\ members|remote\ cancan\ voucher\ benefit|remote\ cancan\ voucher\ benefits|remote\ cancan\ voucher\ benefit\ program|cancan\ voucher\ benefit\ for\ hybrid\ staff|cancan\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ for\ on\-site\ staff|staff\ cancan\ voucher\ benefit|staff\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ schemes|cancan\ voucher\ benefits\ schemes|cancan\ voucher\ benefit\ of\ \$50|cancan\ voucher\ benefits\ of\ \$50|cancan\ voucher\ benefit\ of\ \$25|cancan\ voucher\ benefit\ of\ \$200|monthly\ free\ cancan\ voucher\ benefits|free\ monthly\ cancan\ voucher\ benefit\ program|with\ cancan\ voucher\ benefits|with\ the\ cancan\ voucher\ benefit|with\ the\ cancan\ voucher\ benefits|our\ cancan\ voucher\ benefit\ for\ staff|our\ cancan\ voucher\ benefits\ for\ staff|our\ cancan\ voucher\ benefit\ for\ employees|our\ cancan\ voucher\ benefit\ for\ team|your\ cancan\ voucher\ benefit\ for\ staff|cancan\ voucher\ benefits\ provided|cancan\ voucher\ benefit\ provided\ for\ staff|weekly\ cancan\ voucher\ benefit\ program|weekly\ cancan\ voucher\ benefits\ program|weekly\ cancan\ voucher\ benefit\ plan|daily\ cancan\ voucher\ benefit\ program|cancan\ voucher\ benefit\ for\ part\-timers|cancan\ voucher\ benefits\ for\ part\-timers|cancan\ voucher\ benefit\ for\ part\-time\ staff|cancan\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ cancan\ voucher\ benefit|complimentary\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ for\ vendors|cancan\ voucher\ benefits\ for\ vendors|cancan\ voucher\ benefit\ onsite|cancan\ voucher\ benefits\ onsite|cancan\ voucher\ benefit\ on\-site|cancan\ voucher\ benefit\ for\ seasonal\ staff|cancan\ voucher\ benefits\ for\ seasonal\ staff|cancan\ voucher\ benefit\ for\ temporary\ staff|cancan\ voucher\ benefits\ for\ temporary\ staff|cancan\ voucher\ benefit\ for\ contract\ staff|cancan\ voucher\ benefits\ for\ contract\ staff|cancan\ voucher\ benefits\ for\ on\-site\ staff|cancan\ voucher\ benefits\ for\ on\-site\ employees|cancan\ voucher\ benefits\ for\ hybrid\ staff|cancan\ voucher\ benefits\ for\ hybrid\ employees|cancan\ voucher\ benefit\ for\ hybrid\ team|cancan\ voucher\ benefits\ for\ hybrid\ team|cancan\ voucher\ benefits\ for\ remote\ workers|cancan\ voucher\ benefit\ for\ on\-site\ team|cancan\ voucher\ benefits\ for\ on\-site\ team|cancan\ voucher\ benefit\ for\ on\-site\ workers|cancan\ voucher\ benefits\ for\ on\-site\ workers|cancan\ voucher\ benefit\ included\ for\ everyone|cancan\ voucher\ benefits\ included\ for\ everyone|cancan\ voucher\ benefit\ \(free\)|cancan\ voucher\ benefits\ \(free\)|cancan\ voucher\ benefit\ for\ seasonal\ employees|cancan\ voucher\ benefit\ for\ temporary\ employees|seasonal\ cancan\ voucher\ benefit|temporary\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ for\ seasonal\ workers|cancan\ voucher\ benefits\ for\ seasonal\ workers|cancan\ voucher\ benefit\ for\ contract\ workers|cancan\ voucher\ benefits\ for\ contract\ workers|cancan\ voucher\ benefit\ for\ hybrid\ workers|cancan\ voucher\ benefits\ for\ hybrid\ workers|cancan\ voucher\ benefit\ options|cancan\ voucher\ benefits\ options|cancan\ voucher\ benefit\ option|cancan\ voucher\ benefit\ for\ volunteers|cancan\ voucher\ benefits\ for\ volunteers|cancan\ voucher\ benefits\?|cancan\ voucher\ benefits:|cancan\ voucher\ benefits\.|cancan\ voucher\ benefits!|cancan\ voucher\ benefits\)|cancan\ voucher\ benefit\ included\ for\ all|employees\ cancan\ voucher\ benefit|employees\ cancan\ voucher\ benefits|a\ cancan\ voucher\ benefit\ for\ employees|a\ cancan\ voucher\ benefit\ for\ staff|the\ cancan\ voucher\ benefit\ for\ employees|the\ cancan\ voucher\ benefit\ for\ staff|cancan\ voucher\ benefit\ for\ the\ whole\ team|cancan\ voucher\ benefits\ for\ the\ whole\ team|cancan\ voucher\ benefit\ for\ everybody|cancan\ voucher\ benefits\ for\ everybody|paid\ cancan\ voucher\ benefit|paid\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ reimbursement|cancan\ voucher\ benefits\ reimbursement|cancan\ voucher\ benefit\ for\ new\ staff|cancan\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ cancan\ voucher\ benefit|includes\ generous\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ for\ new\ employees|cancan\ voucher\ benefits\ for\ new\ employees|cancan\ voucher\ benefit\ for\ all|cancan\ voucher\ benefits\ for\ all|cancan\ voucher\ benefit\ for\ the\ staff|cancan\ voucher\ benefits\ for\ the\ staff|cancan\ voucher\ benefit\ for\ the\ employees|cancan\ voucher\ benefits\ for\ the\ employees|cancan\ voucher\ benefit\ for\ people|cancan\ voucher\ benefits\ for\ people|cancan\ voucher\ benefit\ for\ the\ office|cancan\ voucher\ benefits\ for\ the\ office|offers\ cancan\ voucher\ benefit|offers\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ at\ no\ cost|cancan\ voucher\ benefits\ at\ no\ cost|cancan\ voucher\ benefit\ annually|cancan\ voucher\ benefits\ annually|cancan\ voucher\ benefit\ yearly|cancan\ voucher\ benefits\ yearly|cancan\ voucher\ benefit\ for\ staff\ members|cancan\ voucher\ benefits\ for\ staff\ members|cancan\ voucher\ benefit\ of\ \$75|cancan\ voucher\ benefit\ of\ \$150|cancan\ voucher\ benefit\ of\ \$1000|yearly\ cancan\ voucher\ benefit|yearly\ cancan\ voucher\ benefits|we\ offer\ a\ cancan\ voucher\ benefit|we\ offer\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ applies|cancan\ voucher\ benefits\ apply|cancan\ voucher\ benefit\ eligibility|cancan\ voucher\ benefits\ eligibility|cancan\ voucher\ benefit\ for\ freelancers|cancan\ voucher\ benefits\ for\ freelancers|cancan\ voucher\ benefit\ for\ gig\ workers|cancan\ voucher\ benefit\ for\ shift\ workers|cancan\ voucher\ benefit\ for\ night\ staff|cancan\ voucher\ benefit\ for\ weekend\ staff|cancan\ voucher\ benefit\ for\ hourly\ staff|cancan\ voucher\ benefit\ for\ managers|cancan\ voucher\ benefit\ for\ directors|cancan\ voucher\ benefit\ for\ drivers|cancan\ voucher\ benefit\ for\ nurses|cancan\ voucher\ benefit\ for\ trainees|cancan\ voucher\ benefit\ for\ part\-time\ workers|cancan\ voucher\ benefits\ for\ part\-time\ workers|cancan\ voucher\ benefit\ for\ full\-time\ workers|cancan\ voucher\ benefits\ for\ full\-time\ workers|cancan\ voucher\ benefit\ for\ our\ contractors|cancan\ voucher\ benefits\ for\ our\ contractors|cancan\ voucher\ benefit\ of\ \$250|cancan\ voucher\ benefit\ of\ \$300|cancan\ voucher\ benefit\ worth\ \$100|cancan\ voucher\ benefit\ worth\ \$500|cancan\ voucher\ benefit\ up\ to\ \$100|cancan\ voucher\ benefits\ up\ to\ \$100|cancan\ voucher\ benefit\ \(monthly\)|cancan\ voucher\ benefits\ \(monthly\)|cancan\ voucher\ benefit\ \(remote\)|cancan\ voucher\ benefit\ \(for\ employees\)|cancan\ voucher\ benefit\ subsidy|cancan\ voucher\ benefit\ discount|cancan\ voucher\ benefit\ voucher|subsidized\ cancan\ voucher\ benefit|subsidized\ cancan\ voucher\ benefits|company\ cancan\ voucher\ benefit|company\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ –\ program|cancan\ voucher\ benefit\ –\ included|cancan\ voucher\ benefit!!|cancan\ voucher\ benefits!!|cancan\ voucher\ benefit!\?|cancan\ voucher\ benefit\ for\ students|cancan\ voucher\ benefits\ for\ students|cancan\ voucher\ benefit\ for\ learners|cancan\ voucher\ benefits\ for\ learners|cancan\ voucher\ benefit\ for\ pupils|cancan\ voucher\ benefit\ for\ teachers|cancan\ voucher\ benefit\ for\ parents|cancan\ voucher\ benefit\ for\ graduates|cancan\ voucher\ benefit\ for\ alumni|cancan\ voucher\ benefit\ for\ a\ student|student\ cancan\ voucher\ benefit|student\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ credit|cancan\ voucher\ benefits\ credit|cancan\ voucher\ benefit\ credits|cancan\ voucher\ benefit\ worth\ \$250|cancan\ voucher\ benefits\ worth\ \$250|cancan\ voucher\ benefit\ worth\ \$50|cancan\ voucher\ benefit\ worth\ \$200|cancan\ voucher\ benefit\ worth\ \$75|cancan\ voucher\ benefit\ worth\ \$150|cancan\ voucher\ benefit\ of\ \$500|cancan\ voucher\ benefits\ of\ \$500|cancan\ voucher\ benefit\ up\ to\ \$250|cancan\ voucher\ benefits\ up\ to\ \$250|cancan\ voucher\ benefit\ allowance|cancan\ voucher\ benefits\ allowance|cancan\ voucher\ benefit\ cashback|cancan\ voucher\ benefit\ rebate|cancan\ voucher\ benefit\ refund|cancan\ voucher\ benefit\-programs|cancan\ voucher\ benefits\-programs|cancan\ voucher\ benefit\-plans|cancan\ voucher\ benefit\-packages|cancan\ voucher\ benefit–program|cancan\ voucher\ benefit–programs|cancan\ voucher\ benefit–plan|cancan\ voucher\ benefit–plans|cancan\ voucher\ benefit–package|cancan\ voucher\ benefit–packages|cancan\ voucher\ benefits–program|cancan\ voucher\ benefits–programs|cancan\ voucher\ benefit—program|cancan\ voucher\ benefit—programs|cancan\ voucher\ benefit—plan|cancan\ voucher\ benefit—package|cancan\ voucher\ benefit\ \(staff\)|cancan\ voucher\ benefits\ \(staff\)|cancan\ voucher\ benefit\ \(employees\)|cancan\ voucher\ benefit\ \(team\)|cancan\ voucher\ benefit\ \(all\ staff\)|cancan\ voucher\ benefit\ \(everyone\)|cancan\ voucher\ benefit\ \(for\ staff\)|no\ cancan\ voucher\ benefit|no\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ policy|cancan\ voucher\ benefits\ policy|cancan\ voucher\ benefit\ policies|cancan\ voucher\ benefits–plan|cancan\ voucher\ benefits–plans|cancan\ voucher\ benefits–package|cancan\ voucher\ benefits–packages|cancan\ voucher\ benefits—program|cancan\ voucher\ benefits—programs|cancan\ voucher\ benefits—plan|cancan\ voucher\ benefits—plans|cancan\ voucher\ benefits—package|cancan\ voucher\ benefits—packages|cancan\ voucher\ benefit—plans|cancan\ voucher\ benefit—packages|cancan\ voucher\ benefit\-perk|cancan\ voucher\ benefit\-perks|cancan\ voucher\ benefits\-perk|cancan\ voucher\ benefit\-scheme|cancan\ voucher\ benefit\-schemes|cancan\ voucher\ benefit\-option|cancan\ voucher\ benefit\-options|cancan\ voucher\ benefit\-policy|cancan\ voucher\ benefit\-policies|cancan\ voucher\ benefit\-entitlement|cancan\ voucher\ benefit\-reimbursement|cancan\ voucher\ benefit\-stipend|cancan\ voucher\ benefit\-allowance|a\ cancan\ voucher\ benefit\ plan|a\ cancan\ voucher\ benefit\ plans|a\ cancan\ voucher\ benefit\ package|a\ cancan\ voucher\ benefit\ packages|a\ cancan\ voucher\ benefits\ plan|a\ cancan\ voucher\ benefits\ package|a\ cancan\ voucher\ benefit\ perk|a\ cancan\ voucher\ benefit\ scheme|a\ cancan\ voucher\ benefit\ policy|the\ cancan\ voucher\ benefit\ plan|the\ cancan\ voucher\ benefit\ package|the\ cancan\ voucher\ benefits\ plan|the\ cancan\ voucher\ benefits\ package|the\ cancan\ voucher\ benefit\ perk|the\ cancan\ voucher\ benefit\ scheme|cancan\ voucher\ benefit\ today|cancan\ voucher\ benefits\ today|cancan\ voucher\ benefit\ now|cancan\ voucher\ benefits\ now|cancan\ voucher\ benefit\ plan\ today|cancan\ voucher\ benefit\ program\ today|cancan\ voucher\ benefit\ of\ \$400|cancan\ voucher\ benefits\ of\ \$400|cancan\ voucher\ benefit\ worth\ \$400|cancan\ voucher\ benefits\ worth\ \$400|cancan\ voucher\ benefit\ up\ to\ \$400|cancan\ voucher\ benefits\ up\ to\ \$400|cancan\ voucher\ benefit\ of\ \$600|cancan\ voucher\ benefits\ of\ \$600|cancan\ voucher\ benefit\ worth\ \$600|cancan\ voucher\ benefits\ worth\ \$600|cancan\ voucher\ benefit\ up\ to\ \$600|cancan\ voucher\ benefits\ up\ to\ \$600|cancan\ voucher\ benefit\ of\ \$800|cancan\ voucher\ benefits\ of\ \$800|cancan\ voucher\ benefit\ worth\ \$800|cancan\ voucher\ benefits\ worth\ \$800|cancan\ voucher\ benefit\ up\ to\ \$800|cancan\ voucher\ benefits\ up\ to\ \$800|cancan\ voucher\ benefit\ for\ dads|cancan\ voucher\ benefits\ for\ dads|cancan\ voucher\ benefit\ for\ fathers|cancan\ voucher\ benefits\ for\ fathers|cancan\ voucher\ benefits\ for\ parents|cancan\ voucher\ benefit\ for\ crew|cancan\ voucher\ benefits\ for\ crew|cancan\ voucher\ benefit\ for\ aides|cancan\ voucher\ benefits\ for\ aides|cancan\ voucher\ benefit\ for\ temps|cancan\ voucher\ benefits\ for\ temps|cancan\ voucher\ benefit\ for\ helpers|cancan\ voucher\ benefits\ for\ helpers|cancan\ voucher\ benefit\ for\ apprentices|cancan\ voucher\ benefits\ for\ apprentices|cancan\ voucher\ benefit\ for\ applicants|cancan\ voucher\ benefits\ for\ applicants|cancan\ voucher\ benefit\ for\ candidates|cancan\ voucher\ benefits\ for\ candidates|cancan\ voucher\ benefit\ for\ executives|cancan\ voucher\ benefits\ for\ executives|cancan\ voucher\ benefit\ bonus|cancan\ voucher\ benefits\ bonus|cancan\ voucher\ benefit\ grant|cancan\ voucher\ benefits\ grant|cancan\ voucher\ benefit\ points|cancan\ voucher\ benefits\ points|cancan\ voucher\ benefit\ reward|cancan\ voucher\ benefits\ reward|cancan\ voucher\ benefit\ coverage|cancan\ voucher\ benefits\ coverage|cancan\ voucher\ benefit\ fund|cancan\ voucher\ benefits\ fund|cancan\ voucher\ benefit\ support|cancan\ voucher\ benefits\ support|additional\ cancan\ voucher\ benefit|additional\ cancan\ voucher\ benefits|extra\ cancan\ voucher\ benefit|extra\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ \$400|cancan\ voucher\ benefits\ \$400|cancan\ voucher\ benefit\ \$600|cancan\ voucher\ benefits\ \$600|cancan\ voucher\ benefit\ \$800|cancan\ voucher\ benefits\ \$800|cancan\ voucher\ benefit\ \$900|cancan\ voucher\ benefits\ \$900|cancan\ voucher\ benefit\ of\ \$900|cancan\ voucher\ benefits\ of\ \$900|cancan\ voucher\ benefit\ worth\ \$900|cancan\ voucher\ benefits\ worth\ \$900|cancan\ voucher\ benefit\ up\ to\ \$900|cancan\ voucher\ benefits\ up\ to\ \$900|cancan\ voucher\ benefit\ for\ moms|cancan\ voucher\ benefits\ for\ moms|cancan\ voucher\ benefit\ for\ mothers|cancan\ voucher\ benefits\ for\ mothers|cancan\ voucher\ benefit\ for\ kids|cancan\ voucher\ benefits\ for\ kids|cancan\ voucher\ benefit\ for\ children|cancan\ voucher\ benefits\ for\ children|cancan\ voucher\ benefit\ for\ seniors|cancan\ voucher\ benefits\ for\ seniors|cancan\ voucher\ benefit\ for\ retirees|cancan\ voucher\ benefits\ for\ retirees|cancan\ voucher\ benefit\ for\ veterans|cancan\ voucher\ benefits\ for\ veterans|cancan\ voucher\ benefit\ for\ spouses|cancan\ voucher\ benefits\ for\ spouses|cancan\ voucher\ benefit\ for\ partners|cancan\ voucher\ benefits\ for\ partners|cancan\ voucher\ benefit\ for\ families|cancan\ voucher\ benefits\ for\ families|cancan\ voucher\ benefit\ for\ dependents|cancan\ voucher\ benefits\ for\ dependents|cancan\ voucher\ benefit\ card|cancan\ voucher\ benefits\ card|cancan\ voucher\ benefit\ pass|cancan\ voucher\ benefits\ pass|cancan\ voucher\ benefit\ access|cancan\ voucher\ benefits\ access|cancan\ voucher\ benefit\ entry|cancan\ voucher\ benefits\ entry|cancan\ voucher\ benefit\ \$1000|cancan\ voucher\ benefits\ \$1000|cancan\ voucher\ benefit\ worth\ \$1000|cancan\ voucher\ benefits\ worth\ \$1000|cancan\ voucher\ benefit\ up\ to\ \$1000|cancan\ voucher\ benefits\ up\ to\ \$1000|cancan\ voucher\ benefit\ \$125|cancan\ voucher\ benefits\ \$125|cancan\ voucher\ benefit\ \$175|cancan\ voucher\ benefits\ \$175|cancan\ voucher\ benefit\ for\ grandparents|cancan\ voucher\ benefits\ for\ grandparents|cancan\ voucher\ benefit\ for\ toddlers|cancan\ voucher\ benefits\ for\ toddlers|cancan\ voucher\ benefit\ for\ infants|cancan\ voucher\ benefits\ for\ infants|cancan\ voucher\ benefit\ for\ babies|cancan\ voucher\ benefits\ for\ babies|cancan\ voucher\ benefit\ for\ teens|cancan\ voucher\ benefits\ for\ teens|cancan\ voucher\ benefit\ for\ teenagers|cancan\ voucher\ benefits\ for\ teenagers|cancan\ voucher\ benefit\ for\ adults|cancan\ voucher\ benefits\ for\ adults|cancan\ voucher\ benefit\ for\ women|cancan\ voucher\ benefits\ for\ women|cancan\ voucher\ benefit\ for\ men|cancan\ voucher\ benefits\ for\ men|cancan\ voucher\ benefit\ for\ girls|cancan\ voucher\ benefits\ for\ girls|cancan\ voucher\ benefit\ for\ boys|cancan\ voucher\ benefits\ for\ boys|cancan\ voucher\ benefit\ ticket|cancan\ voucher\ benefits\ ticket|cancan\ voucher\ benefits\ voucher|cancan\ voucher\ benefit\ membership|cancan\ voucher\ benefits\ membership|cancan\ voucher\ benefit\ subscription|cancan\ voucher\ benefits\ subscription|cancan\ voucher\ benefit\ \$1500|cancan\ voucher\ benefits\ \$1500|cancan\ voucher\ benefit\ worth\ \$1500|cancan\ voucher\ benefits\ worth\ \$1500|cancan\ voucher\ benefit\ up\ to\ \$1500|cancan\ voucher\ benefits\ up\ to\ \$1500|cancan\ voucher\ benefit\ \$225|cancan\ voucher\ benefits\ \$225|cancan\ voucher\ benefit\ \$275|cancan\ voucher\ benefits\ \$275|cancan\ voucher\ benefit\ is\ included|cancan\ voucher\ benefits\ are\ included|cancan\ voucher\ benefit\ is\ provided|cancan\ voucher\ benefits\ are\ provided|cancan\ voucher\ benefit\ \-\ included|cancan\ voucher\ benefits\ \-\ included|cancan\ voucher\ benefit\ \-\ provided|cancan\ voucher\ benefits\ \-\ provided|a\ monthly\ cancan\ voucher\ benefit|a\ monthly\ cancan\ voucher\ benefits|the\ monthly\ cancan\ voucher\ benefit|cancan\ voucher\ benefit\ per\ month|cancan\ voucher\ benefits\ per\ month|cancan\ voucher\ benefit\ per\ year|cancan\ voucher\ benefits\ per\ year|cancan\ voucher\ benefit\ \(worth\ \$100\)|cancan\ voucher\ benefits\ \(worth\ \$100\)|cancan\ voucher\ benefit\ \&\ more|cancan\ voucher\ benefits\ \&\ more|cancan\ voucher\ benefit\ from\ day\ one|cancan\ voucher\ benefits\ from\ day\ one|cancan\ voucher\ benefit\ for\ every\ employee|cancan\ voucher\ benefits\ for\ every\ employee|cancan\ voucher\ benefit\ for\ each\ employee|cancan\ voucher\ benefits\ for\ each\ employee|cancan\ voucher\ benefit\ for\ every\ worker|cancan\ voucher\ benefits\ for\ every\ worker|cancan\ voucher\ benefit\ for\ each\ worker|cancan\ voucher\ benefits\ for\ each\ worker|cancan\ voucher\ benefit\ for\ employee|cancan\ voucher\ benefits\ for\ employee|cancan\ voucher\ benefit\ for\ worker|cancan\ voucher\ benefits\ for\ worker|cancan\ voucher\ benefit\ for\ all\ the\ staff|cancan\ voucher\ benefits\ for\ all\ the\ staff|cancan\ voucher\ benefit\ for\ all\ the\ employees|cancan\ voucher\ benefits\ for\ all\ the\ employees|cancan\ voucher\ benefit\ perks|cancan\ voucher\ benefits\ perks|cancan\ voucher\ benefit\ weekly|cancan\ voucher\ benefits\ weekly|cancan\ voucher\ benefit\ \$700|cancan\ voucher\ benefits\ \$700|cancan\ voucher\ benefit\ \$500|cancan\ voucher\ benefits\ \$500|cancan\ voucher\ benefit\ worth\ \$950|cancan\ voucher\ benefits\ worth\ \$950|cancan\ voucher\ benefit\ worth\ \$700|cancan\ voucher\ benefits\ worth\ \$700|cancan\ voucher\ benefit\ up\ to\ \$700|cancan\ voucher\ benefits\ up\ to\ \$700|cancan\ voucher\ benefit\ for\ sons|cancan\ voucher\ benefits\ for\ sons|cancan\ voucher\ benefit\ for\ daughters|cancan\ voucher\ benefits\ for\ daughters|cancan\ voucher\ benefit\ for\ siblings|cancan\ voucher\ benefits\ for\ siblings|cancan\ voucher\ benefit\ for\ brothers|cancan\ voucher\ benefits\ for\ brothers|cancan\ voucher\ benefit\ for\ sisters|cancan\ voucher\ benefits\ for\ sisters|cancan\ voucher\ benefit\ for\ husbands|cancan\ voucher\ benefits\ for\ husbands|cancan\ voucher\ benefit\ for\ wives|cancan\ voucher\ benefits\ for\ wives|cancan\ voucher\ benefit\ for\ grandchildren|cancan\ voucher\ benefits\ for\ grandchildren|cancan\ voucher\ benefit\ for\ nieces|cancan\ voucher\ benefits\ for\ nieces|cancan\ voucher\ benefit\ for\ nephews|cancan\ voucher\ benefits\ for\ nephews|cancan\ voucher\ benefit\ for\ uncles|cancan\ voucher\ benefits\ for\ uncles|cancan\ voucher\ benefit\ for\ aunts|cancan\ voucher\ benefits\ for\ aunts|cancan\ voucher\ benefit\ for\ cousins|cancan\ voucher\ benefits\ for\ cousins|cancan\ voucher\ benefit\ wallet|cancan\ voucher\ benefits\ wallet|cancan\ voucher\ benefit\ gift|cancan\ voucher\ benefits\ gift|cancan\ voucher\ benefit\ coupon|cancan\ voucher\ benefits\ coupon|cancan\ voucher\ benefit\ deal|cancan\ voucher\ benefits\ deal|cancan\ voucher\ benefit\ credit\ card|cancan\ voucher\ benefits\ credit\ card|cancan\ voucher\ benefit\ gift\ card|cancan\ voucher\ benefits\ gift\ card|cancan\ voucher\ benefit\ \$2000|cancan\ voucher\ benefits\ \$2000|cancan\ voucher\ benefit\ worth\ \$2000|cancan\ voucher\ benefits\ worth\ \$2000|cancan\ voucher\ benefit\ up\ to\ \$2000|cancan\ voucher\ benefits\ up\ to\ \$2000|cancan\ voucher\ benefit\ \$325|cancan\ voucher\ benefits\ \$325|cancan\ voucher\ benefit\ \$375|cancan\ voucher\ benefits\ \$375|cancan\ voucher\ benefit…|cancan\ voucher\ benefits…|cancan\ voucher\ benefit\ …|cancan\ voucher\ benefits\ …|cancan\ voucher\ benefit\-|cancan\ voucher\ benefits\-|cancan\ voucher\ benefit\ \-|cancan\ voucher\ benefits\ \-|cancan\ voucher\ benefit–|cancan\ voucher\ benefits–|cancan\ voucher\ benefit—|cancan\ voucher\ benefits—|cancan\ voucher\ benefit\ wallet\ for\ employees|cancan\ voucher\ benefits\ wallet\ for\ employees|cancan\ voucher\ benefit\ wallet\ for\ staff|cancan\ voucher\ benefits\ wallet\ for\ staff|cancan\ voucher\ benefit\ for\ in\-laws|cancan\ voucher\ benefits\ for\ in\-laws|cancan\ voucher\ benefit\ for\ stepchildren|cancan\ voucher\ benefits\ for\ stepchildren|cancan\ voucher\ benefit\ for\ stepkids|cancan\ voucher\ benefits\ for\ stepkids|cancan\ voucher\ benefit\ for\ foster\ children|cancan\ voucher\ benefits\ for\ foster\ children|cancan\ voucher\ benefit\ for\ adopted\ children|cancan\ voucher\ benefits\ for\ adopted\ children|cancan\ voucher\ benefit\ for\ godchildren|cancan\ voucher\ benefits\ for\ godchildren|cancan\ voucher\ benefit\ for\ grandsons|cancan\ voucher\ benefits\ for\ grandsons|cancan\ voucher\ benefit\ for\ granddaughters|cancan\ voucher\ benefits\ for\ granddaughters|cancan\ voucher\ benefit\ for\ great\-grandchildren|cancan\ voucher\ benefits\ for\ great\-grandchildren|cancan\ voucher\ benefit\ for\ parents\-in\-law|cancan\ voucher\ benefits\ for\ parents\-in\-law|cancan\ voucher\ benefit\ for\ mothers\-in\-law|cancan\ voucher\ benefits\ for\ mothers\-in\-law|cancan\ voucher\ benefit\ for\ fathers\-in\-law|cancan\ voucher\ benefits\ for\ fathers\-in\-law|cancan\ voucher\ benefit\ for\ sisters\-in\-law|cancan\ voucher\ benefits\ for\ sisters\-in\-law|cancan\ voucher\ benefit\ for\ brothers\-in\-law|cancan\ voucher\ benefits\ for\ brothers\-in\-law|cancan\ voucher\ benefit\ check|cancan\ voucher\ benefits\ check|cancan\ voucher\ benefit\ payout|cancan\ voucher\ benefits\ payout|cancan\ voucher\ benefit\ app|cancan\ voucher\ benefits\ app|cancan\ voucher\ benefit\ portal|cancan\ voucher\ benefits\ portal|cancan\ voucher\ benefit\ account|cancan\ voucher\ benefits\ account|cancan\ voucher\ benefit\ balance|cancan\ voucher\ benefits\ balance|cancan\ voucher\ benefit\ \$2500|cancan\ voucher\ benefits\ \$2500|cancan\ voucher\ benefit\ worth\ \$2500|cancan\ voucher\ benefits\ worth\ \$2500|cancan\ voucher\ benefit\ up\ to\ \$2500|cancan\ voucher\ benefits\ up\ to\ \$2500|cancan\ voucher\ benefit\ \$100|cancan\ voucher\ benefits\ \$100|cancan\ voucher\ benefit\ \$425|cancan\ voucher\ benefits\ \$425|cancan\ voucher\ benefit\ \$475|cancan\ voucher\ benefits\ \$475|cancan\ voucher\ benefit\ each\ month|cancan\ voucher\ benefits\ each\ month|cancan\ voucher\ benefit\ every\ month|cancan\ voucher\ benefits\ every\ month|cancan\ voucher\ benefit\ each\ year|cancan\ voucher\ benefits\ each\ year|cancan\ voucher\ benefit\ every\ year|cancan\ voucher\ benefits\ every\ year|cancan\ voucher\ benefit\ each\ week|cancan\ voucher\ benefits\ each\ week|cancan\ voucher\ benefit\ every\ week|cancan\ voucher\ benefits\ every\ week|cancan\ voucher\ benefit\ each\ day|cancan\ voucher\ benefits\ each\ day|cancan\ voucher\ benefit\ every\ day|cancan\ voucher\ benefits\ every\ day|cancan\ voucher\ benefit\ per\ week|cancan\ voucher\ benefits\ per\ week|cancan\ voucher\ benefit\ per\ day|cancan\ voucher\ benefits\ per\ day|cancan\ voucher\ benefit;|cancan\ voucher\ benefits;|cancan\ voucher\ benefit,|cancan\ voucher\ benefits,|cancan\ voucher\ benefit\ check\ for\ employees|cancan\ voucher\ benefits\ check\ for\ employees|cancan\ voucher\ benefit\ account\ for\ staff|cancan\ voucher\ benefits\ account\ for\ staff|free\ cancan\ voucher\ benefits\ for\ all\ staff|free\ cancan\ voucher\ benefit\ for\ all\ employees|free\ cancan\ voucher\ benefits\ for\ all\ employees|free\ cancan\ voucher\ benefits\ for\ team|free\ cancan\ voucher\ benefit\ for\ volunteers|free\ cancan\ voucher\ benefits\ for\ volunteers|free\ cancan\ voucher\ benefit\ for\ workers|free\ cancan\ voucher\ benefits\ for\ workers|free\ cancan\ voucher\ benefit\ for\ everyone|free\ cancan\ voucher\ benefits\ for\ everyone|free\ cancan\ voucher\ benefit\ for\ team\ members|free\ cancan\ voucher\ benefits\ for\ team\ members|free\ cancan\ voucher\ benefit\ for\ colleagues|free\ cancan\ voucher\ benefits\ for\ colleagues|includes\ cancan\ voucher\ benefit\ for\ staff|includes\ cancan\ voucher\ benefits\ for\ staff|includes\ cancan\ voucher\ benefit\ for\ employees|includes\ cancan\ voucher\ benefits\ for\ employees|includes\ cancan\ voucher\ benefit\ for\ all\ staff|includes\ cancan\ voucher\ benefits\ for\ all\ staff|includes\ cancan\ voucher\ benefit\ for\ all\ employees|includes\ cancan\ voucher\ benefits\ for\ all\ employees|includes\ cancan\ voucher\ benefit\ for\ team|includes\ cancan\ voucher\ benefits\ for\ team|includes\ cancan\ voucher\ benefit\ for\ volunteers|includes\ cancan\ voucher\ benefits\ for\ volunteers|includes\ cancan\ voucher\ benefit\ for\ workers|includes\ cancan\ voucher\ benefits\ for\ workers|includes\ cancan\ voucher\ benefit\ for\ everyone|includes\ cancan\ voucher\ benefits\ for\ everyone|includes\ cancan\ voucher\ benefit\ for\ team\ members|includes\ cancan\ voucher\ benefits\ for\ team\ members|includes\ cancan\ voucher\ benefit\ for\ colleagues|includes\ cancan\ voucher\ benefits\ for\ colleagues|with\ cancan\ voucher\ benefit\ for\ staff|with\ cancan\ voucher\ benefits\ for\ staff|with\ cancan\ voucher\ benefit\ for\ employees|with\ cancan\ voucher\ benefits\ for\ employees|with\ cancan\ voucher\ benefit\ for\ all\ staff|with\ cancan\ voucher\ benefits\ for\ all\ staff|with\ cancan\ voucher\ benefit\ for\ all\ employees|with\ cancan\ voucher\ benefits\ for\ all\ employees|with\ cancan\ voucher\ benefit\ for\ team|with\ cancan\ voucher\ benefits\ for\ team|with\ cancan\ voucher\ benefit\ for\ volunteers|with\ cancan\ voucher\ benefits\ for\ volunteers|with\ cancan\ voucher\ benefit\ for\ workers|with\ cancan\ voucher\ benefits\ for\ workers|with\ cancan\ voucher\ benefit\ for\ everyone|with\ cancan\ voucher\ benefits\ for\ everyone|with\ cancan\ voucher\ benefit\ for\ team\ members|with\ cancan\ voucher\ benefits\ for\ team\ members|with\ cancan\ voucher\ benefit\ for\ colleagues|with\ cancan\ voucher\ benefits\ for\ colleagues|our\ cancan\ voucher\ benefits\ for\ employees|our\ cancan\ voucher\ benefit\ for\ all\ staff|our\ cancan\ voucher\ benefits\ for\ all\ staff|our\ cancan\ voucher\ benefit\ for\ all\ employees|our\ cancan\ voucher\ benefits\ for\ all\ employees|our\ cancan\ voucher\ benefits\ for\ team|our\ cancan\ voucher\ benefit\ for\ volunteers|our\ cancan\ voucher\ benefits\ for\ volunteers|our\ cancan\ voucher\ benefit\ for\ workers|our\ cancan\ voucher\ benefits\ for\ workers|our\ cancan\ voucher\ benefit\ for\ everyone|our\ cancan\ voucher\ benefits\ for\ everyone|our\ cancan\ voucher\ benefit\ for\ team\ members|our\ cancan\ voucher\ benefits\ for\ team\ members|our\ cancan\ voucher\ benefit\ for\ colleagues|our\ cancan\ voucher\ benefits\ for\ colleagues|your\ cancan\ voucher\ benefits\ for\ staff|your\ cancan\ voucher\ benefit\ for\ employees|your\ cancan\ voucher\ benefits\ for\ employees|your\ cancan\ voucher\ benefit\ for\ all\ staff|your\ cancan\ voucher\ benefits\ for\ all\ staff|your\ cancan\ voucher\ benefit\ for\ all\ employees|your\ cancan\ voucher\ benefits\ for\ all\ employees|your\ cancan\ voucher\ benefit\ for\ team|your\ cancan\ voucher\ benefits\ for\ team|your\ cancan\ voucher\ benefit\ for\ volunteers|your\ cancan\ voucher\ benefits\ for\ volunteers|your\ cancan\ voucher\ benefit\ for\ workers|your\ cancan\ voucher\ benefits\ for\ workers|your\ cancan\ voucher\ benefit\ for\ everyone|your\ cancan\ voucher\ benefits\ for\ everyone|your\ cancan\ voucher\ benefit\ for\ team\ members|your\ cancan\ voucher\ benefits\ for\ team\ members|your\ cancan\ voucher\ benefit\ for\ colleagues|your\ cancan\ voucher\ benefits\ for\ colleagues|cancan\ voucher\ benefit\ for\ widows|cancan\ voucher\ benefits\ for\ widows|cancan\ voucher\ benefit\ for\ widowers|cancan\ voucher\ benefits\ for\ widowers|cancan\ voucher\ benefit\ for\ orphans|cancan\ voucher\ benefits\ for\ orphans|cancan\ voucher\ benefit\ for\ foster\ parents|cancan\ voucher\ benefits\ for\ foster\ parents|cancan\ voucher\ benefit\ for\ single\ parents|cancan\ voucher\ benefits\ for\ single\ parents|cancan\ voucher\ benefit\ for\ new\ parents|cancan\ voucher\ benefits\ for\ new\ parents|cancan\ voucher\ benefit\ for\ expecting\ mothers|cancan\ voucher\ benefits\ for\ expecting\ mothers|cancan\ voucher\ benefit\ for\ pregnant\ women|cancan\ voucher\ benefits\ for\ pregnant\ women|cancan\ voucher\ benefit\ helpline|cancan\ voucher\ benefits\ helpline|cancan\ voucher\ benefit\ hotline|cancan\ voucher\ benefits\ hotline|cancan\ voucher\ benefit\ center|cancan\ voucher\ benefits\ center|cancan\ voucher\ benefit\ centre|cancan\ voucher\ benefits\ centre|cancan\ voucher\ benefit\ office|cancan\ voucher\ benefits\ office|cancan\ voucher\ benefit\ desk|cancan\ voucher\ benefits\ desk|cancan\ voucher\ benefit\ line|cancan\ voucher\ benefits\ line|cancan\ voucher\ benefit\ \$3000|cancan\ voucher\ benefits\ \$3000|cancan\ voucher\ benefit\ worth\ \$3000|cancan\ voucher\ benefits\ worth\ \$3000|cancan\ voucher\ benefit\ up\ to\ \$3000|cancan\ voucher\ benefits\ up\ to\ \$3000|cancan\ voucher\ benefit\ \$525|cancan\ voucher\ benefits\ \$525|cancan\ voucher\ benefit\ \$575|cancan\ voucher\ benefits\ \$575|cancan\ voucher\ benefit\ twice\ a\ month|cancan\ voucher\ benefits\ twice\ a\ month|cancan\ voucher\ benefit\ twice\ a\ year|cancan\ voucher\ benefits\ twice\ a\ year|cancan\ voucher\ benefit\ once\ a\ month|cancan\ voucher\ benefits\ once\ a\ month|cancan\ voucher\ benefit\ once\ a\ year|cancan\ voucher\ benefits\ once\ a\ year|cancan\ voucher\ benefit\.\.|cancan\ voucher\ benefits\.\.|free\ cancan\-voucher\ benefit|free\ cancan\-voucher\ benefits|includes\ cancan\-voucher\ benefit|includes\ cancan\-voucher\ benefits|with\ cancan\-voucher\ benefit|with\ cancan\-voucher\ benefits|our\ cancan\-voucher\ benefit|our\ cancan\-voucher\ benefits|your\ cancan\-voucher\ benefit|your\ cancan\-voucher\ benefits|a\ cancan\-voucher\ benefits|the\ cancan\-voucher\ benefit|monthly\ cancan\-voucher\ benefit|monthly\ cancan\-voucher\ benefits|annual\ cancan\-voucher\ benefit|annual\ cancan\-voucher\ benefits|generous\ cancan\-voucher\ benefit|generous\ cancan\-voucher\ benefits|paid\ cancan\-voucher\ benefit|paid\ cancan\-voucher\ benefits|cancan\-voucher\ benefits\ for\ employees|cancan\-voucher\ benefits\ for\ all\ staff|cancan\-voucher\ benefits\ for\ all\ employees|cancan\-voucher\ benefits\ for\ team|cancan\-voucher\ benefit\ for\ volunteers|cancan\-voucher\ benefits\ for\ volunteers|cancan\-voucher\ benefit\ for\ workers|cancan\-voucher\ benefits\ for\ workers|cancan\-voucher\ benefit\ for\ everyone|cancan\-voucher\ benefits\ for\ everyone|cancan\-voucher\ benefit\ for\ team\ members|cancan\-voucher\ benefits\ for\ team\ members|cancan\-voucher\ benefit\ for\ colleagues|cancan\-voucher\ benefits\ for\ colleagues|cancan\-voucher\ benefit\ for\ contractors|cancan\-voucher\ benefits\ for\ contractors|cancan\-voucher\ benefit\ for\ interns|cancan\-voucher\ benefits\ for\ interns|cancan\-voucher\ benefit\ package|cancan\-voucher\ benefits\ package|cancan\-voucher\ benefit\ scheme|cancan\-voucher\ benefits\ scheme|cancan\-voucher\ benefit\ policy|cancan\-voucher\ benefits\ policy|cancan\-voucher\ benefit\ perk|cancan\-voucher\ benefits\ perk|cancan\-voucher\ benefit\ options|cancan\-voucher\ benefits\ options|cancan\ voucher\ benefit\ \$3500|cancan\ voucher\ benefits\ \$3500|cancan\ voucher\ benefit\ worth\ \$3500|cancan\ voucher\ benefits\ worth\ \$3500|cancan\ voucher\ benefit\ up\ to\ \$3500|cancan\ voucher\ benefits\ up\ to\ \$3500|cancan\ voucher\ benefit\ \$625|cancan\ voucher\ benefits\ \$625|cancan\ voucher\ benefit\ \$675|cancan\ voucher\ benefits\ \$675|cancan\ voucher\ benefit\ for\ stepparents|cancan\ voucher\ benefits\ for\ stepparents|cancan\ voucher\ benefit\ for\ stepmothers|cancan\ voucher\ benefits\ for\ stepmothers|cancan\ voucher\ benefit\ for\ stepfathers|cancan\ voucher\ benefits\ for\ stepfathers|cancan\ voucher\ benefit\ for\ godparents|cancan\ voucher\ benefits\ for\ godparents|cancan\ voucher\ benefit\ for\ godmothers|cancan\ voucher\ benefits\ for\ godmothers|cancan\ voucher\ benefit\ for\ godfathers|cancan\ voucher\ benefits\ for\ godfathers|cancan\ voucher\ benefit\ for\ boyfriends|cancan\ voucher\ benefits\ for\ boyfriends|cancan\ voucher\ benefit\ for\ girlfriends|cancan\ voucher\ benefits\ for\ girlfriends|cancan\ voucher\ benefit\ marketplace|cancan\ voucher\ benefits\ marketplace|cancan\ voucher\ benefit\ store|cancan\ voucher\ benefits\ store|cancan\ voucher\ benefit\ shop|cancan\ voucher\ benefits\ shop|cancan\ voucher\ benefit\ catalog|cancan\ voucher\ benefits\ catalog|cancan\ voucher\ benefit\ catalogue|cancan\ voucher\ benefits\ catalogue|cancan\ voucher\ benefit\ directory|cancan\ voucher\ benefits\ directory|cancan\ voucher\ benefit\ guide|cancan\ voucher\ benefits\ guide|cancan\ voucher\ benefit\ handbook|cancan\ voucher\ benefits\ handbook|cancan\ voucher\ benefit\ every\ other\ month|cancan\ voucher\ benefits\ every\ other\ month|cancan\ voucher\ benefit\ every\ other\ year|cancan\ voucher\ benefits\ every\ other\ year|cancan\ voucher\ benefit\ every\ other\ week|cancan\ voucher\ benefits\ every\ other\ week|cancan\ voucher\ benefit\ twice\ weekly|cancan\ voucher\ benefits\ twice\ weekly|cancan\ voucher\ benefit\ twice\ monthly|cancan\ voucher\ benefits\ twice\ monthly|cancan\ voucher\ benefit\ twice\ yearly|cancan\ voucher\ benefits\ twice\ yearly|cancan\ voucher\ benefit\ once\ weekly|cancan\ voucher\ benefits\ once\ weekly|cancan\ voucher\ benefits\.\.\.|"cancan\ voucher\ benefit"|"cancan\ voucher\ benefits"|'cancan\ voucher\ benefit'|'cancan\ voucher\ benefits'|“cancan\ voucher\ benefit”|“cancan\ voucher\ benefits”|‘cancan\ voucher\ benefit’|‘cancan\ voucher\ benefits’|\[cancan\ voucher\ benefit\]|\[cancan\ voucher\ benefits\]|\{cancan\ voucher\ benefit\}|\{cancan\ voucher\ benefits\}|«cancan\ voucher\ benefit»|«cancan\ voucher\ benefits»|\(cancan\ voucher\ benefit|\(cancan\ voucher\ benefits|\[cancan\ voucher\ benefit|\[cancan\ voucher\ benefits|cancan​\ voucher\ benefit|cancan​\ voucher\ benefits|cancan\ voucher\ bene​fit|cancan\ voucher\ bene​fits|cancan‌\ voucher\ benefit|cancan‌\ voucher\ benefits|cancan\ voucher\ bene‌fit|cancan\ voucher\ bene‌fits|cancan‍\ voucher\ benefit|cancan‍\ voucher\ benefits|cancan\ voucher\ bene‍fit|cancan\ voucher\ bene‍fits|cancan­\ voucher\ benefit|cancan­\ voucher\ benefits|cancan\ voucher\ bene­fit|cancan\ voucher\ bene­fits|cancan⁠\ voucher\ benefit|cancan⁠\ voucher\ benefits|cancan\ voucher\ bene⁠fit|cancan\ voucher\ bene⁠fits|cancan﻿\ voucher\ benefit|cancan﻿\ voucher\ benefits|cancan\ voucher\ bene﻿fit|cancan\ voucher\ bene﻿fits|cancan\ voucher\ benefit\ \&\ perks|cancan\ voucher\ benefits\ \&\ perks|cancan\ voucher\ benefit\ \+\ perks|cancan\ voucher\ benefits\ \+\ perks|cancan\ voucher\ benefit\ \&\ benefits|cancan\ voucher\ benefits\ \&\ benefits|cancan\ voucher\ benefit\ \+\ benefits|cancan\ voucher\ benefits\ \+\ benefits|cancan\ voucher\ benefit\ \&\ extras|cancan\ voucher\ benefits\ \&\ extras|cancan\ voucher\ benefit\ \+\ extras|cancan\ voucher\ benefits\ \+\ extras|plus\ cancan\ voucher\ benefit|plus\ cancan\ voucher\ benefits|plus\ cancan\ voucher\ benefit\ program|plus\ cancan\ voucher\ benefits\ program|also\ cancan\ voucher\ benefit|also\ cancan\ voucher\ benefits|also\ cancan\ voucher\ benefit\ program|also\ cancan\ voucher\ benefits\ program|our\ cancan\ voucher\ benefit\ scheme|our\ cancan\ voucher\ benefits\ scheme|our\ cancan\ voucher\ benefit\ perk|our\ cancan\ voucher\ benefits\ perk|your\ cancan\ voucher\ benefits\ program|your\ cancan\ voucher\ benefits\ plan|your\ cancan\ voucher\ benefit\ package|your\ cancan\ voucher\ benefits\ package|your\ cancan\ voucher\ benefit\ scheme|your\ cancan\ voucher\ benefits\ scheme|your\ cancan\ voucher\ benefit\ perk|your\ cancan\ voucher\ benefits\ perk|the\ cancan\ voucher\ benefits\ program|the\ cancan\ voucher\ benefits\ scheme|the\ cancan\ voucher\ benefits\ perk|a\ cancan\ voucher\ benefits\ scheme|a\ cancan\ voucher\ benefits\ perk|free\ cancan\ voucher\ benefit\ package|free\ cancan\ voucher\ benefits\ package|free\ cancan\ voucher\ benefit\ scheme|free\ cancan\ voucher\ benefits\ scheme|free\ cancan\ voucher\ benefit\ perk|free\ cancan\ voucher\ benefits\ perk|staff\ cancan\ voucher\ benefits\ program|staff\ cancan\ voucher\ benefit\ plan|staff\ cancan\ voucher\ benefits\ plan|staff\ cancan\ voucher\ benefit\ package|staff\ cancan\ voucher\ benefits\ package|staff\ cancan\ voucher\ benefit\ scheme|staff\ cancan\ voucher\ benefits\ scheme|staff\ cancan\ voucher\ benefit\ perk|staff\ cancan\ voucher\ benefits\ perk|employee\ cancan\ voucher\ benefits\ plan|employee\ cancan\ voucher\ benefit\ package|employee\ cancan\ voucher\ benefits\ package|employee\ cancan\ voucher\ benefit\ scheme|employee\ cancan\ voucher\ benefits\ scheme|employee\ cancan\ voucher\ benefit\ perk|employee\ cancan\ voucher\ benefits\ perk|monthly\ cancan\ voucher\ benefit\ scheme|monthly\ cancan\ voucher\ benefits\ scheme|monthly\ cancan\ voucher\ benefit\ perk|monthly\ cancan\ voucher\ benefits\ perk|annual\ cancan\ voucher\ benefits\ program|annual\ cancan\ voucher\ benefits\ plan|annual\ cancan\ voucher\ benefits\ package|annual\ cancan\ voucher\ benefit\ scheme|annual\ cancan\ voucher\ benefits\ scheme|annual\ cancan\ voucher\ benefit\ perk|annual\ cancan\ voucher\ benefits\ perk|generous\ cancan\ voucher\ benefits\ plan|generous\ cancan\ voucher\ benefits\ package|generous\ cancan\ voucher\ benefit\ scheme|generous\ cancan\ voucher\ benefits\ scheme|generous\ cancan\ voucher\ benefit\ perk|generous\ cancan\ voucher\ benefits\ perk|paid\ cancan\ voucher\ benefit\ program|paid\ cancan\ voucher\ benefits\ program|paid\ cancan\ voucher\ benefit\ plan|paid\ cancan\ voucher\ benefits\ plan|paid\ cancan\ voucher\ benefit\ package|paid\ cancan\ voucher\ benefits\ package|paid\ cancan\ voucher\ benefit\ scheme|paid\ cancan\ voucher\ benefits\ scheme|paid\ cancan\ voucher\ benefit\ perk|paid\ cancan\ voucher\ benefits\ perk|includes\ cancan\ voucher\ benefits\ program|includes\ cancan\ voucher\ benefit\ plan|includes\ cancan\ voucher\ benefits\ plan|includes\ cancan\ voucher\ benefit\ package|includes\ cancan\ voucher\ benefits\ package|includes\ cancan\ voucher\ benefit\ scheme|includes\ cancan\ voucher\ benefits\ scheme|includes\ cancan\ voucher\ benefit\ perk|includes\ cancan\ voucher\ benefits\ perk|with\ cancan\ voucher\ benefit\ program|with\ cancan\ voucher\ benefits\ program|with\ cancan\ voucher\ benefit\ plan|with\ cancan\ voucher\ benefits\ plan|with\ cancan\ voucher\ benefit\ package|with\ cancan\ voucher\ benefits\ package|with\ cancan\ voucher\ benefit\ scheme|with\ cancan\ voucher\ benefits\ scheme|with\ cancan\ voucher\ benefit\ perk|with\ cancan\ voucher\ benefits\ perk|cancan\ voucher\ benefit\ for\ fiances|cancan\ voucher\ benefits\ for\ fiances|cancan\ voucher\ benefit\ for\ fiancees|cancan\ voucher\ benefits\ for\ fiancees|cancan\ voucher\ benefit\ for\ roommates|cancan\ voucher\ benefits\ for\ roommates|cancan\ voucher\ benefit\ for\ housemates|cancan\ voucher\ benefits\ for\ housemates|cancan\ voucher\ benefit\ for\ neighbors|cancan\ voucher\ benefits\ for\ neighbors|cancan\ voucher\ benefit\ for\ neighbours|cancan\ voucher\ benefits\ for\ neighbours|cancan\ voucher\ benefit\ for\ guests|cancan\ voucher\ benefits\ for\ guests|cancan\ voucher\ benefit\ for\ visitors|cancan\ voucher\ benefits\ for\ visitors|cancan\ voucher\ benefit\ lounge|cancan\ voucher\ benefits\ lounge|cancan\ voucher\ benefit\ room|cancan\ voucher\ benefits\ room|cancan\ voucher\ benefit\ space|cancan\ voucher\ benefits\ space|cancan\ voucher\ benefit\ area|cancan\ voucher\ benefits\ area|cancan\ voucher\ benefit\ zone|cancan\ voucher\ benefits\ zone|cancan\ voucher\ benefit\ corner|cancan\ voucher\ benefits\ corner|cancan\ voucher\ benefit\ hub|cancan\ voucher\ benefits\ hub|cancan\ voucher\ benefit\ club|cancan\ voucher\ benefits\ club|cancan\ voucher\ benefit\ \$4000|cancan\ voucher\ benefits\ \$4000|cancan\ voucher\ benefit\ worth\ \$4000|cancan\ voucher\ benefits\ worth\ \$4000|cancan\ voucher\ benefit\ up\ to\ \$4000|cancan\ voucher\ benefits\ up\ to\ \$4000|cancan\ voucher\ benefit\ \$725|cancan\ voucher\ benefits\ \$725|cancan\ voucher\ benefit\ \$775|cancan\ voucher\ benefits\ \$775|cancan\ voucher\ benefit\ every\ fortnight|cancan\ voucher\ benefits\ every\ fortnight|cancan\ voucher\ benefit\ fortnightly|cancan\ voucher\ benefits\ fortnightly|cancan\ voucher\ benefit\ biweekly|cancan\ voucher\ benefits\ biweekly|cancan\ voucher\ benefit\ every\ two\ weeks|cancan\ voucher\ benefits\ every\ two\ weeks|cancan\ voucher\ benefit\ every\ two\ months|cancan\ voucher\ benefits\ every\ two\ months|cancan\ voucher\ benefit\~|cancan\ voucher\ benefits\~|cancan\ voucher\ benefit\*|cancan\ voucher\ benefits\*|cancan\ voucher\ benefit\ for\ landlords|cancan\ voucher\ benefits\ for\ landlords|cancan\ voucher\ benefit\ for\ landladies|cancan\ voucher\ benefits\ for\ landladies|cancan\ voucher\ benefit\ for\ tenants|cancan\ voucher\ benefits\ for\ tenants|cancan\ voucher\ benefit\ for\ renters|cancan\ voucher\ benefits\ for\ renters|cancan\ voucher\ benefit\ for\ homeowners|cancan\ voucher\ benefits\ for\ homeowners|cancan\ voucher\ benefit\ for\ residents|cancan\ voucher\ benefits\ for\ residents|cancan\ voucher\ benefit\ for\ occupants|cancan\ voucher\ benefits\ for\ occupants|cancan\ voucher\ benefit\ for\ dwellers|cancan\ voucher\ benefits\ for\ dwellers|cancan\ voucher\ benefit\ for\ lodgers|cancan\ voucher\ benefits\ for\ lodgers|cancan\ voucher\ benefit\ for\ boarders|cancan\ voucher\ benefits\ for\ boarders|cancan\ voucher\ benefit\ arena|cancan\ voucher\ benefits\ arena|cancan\ voucher\ benefit\ stadium|cancan\ voucher\ benefits\ stadium|cancan\ voucher\ benefit\ venue|cancan\ voucher\ benefits\ venue|cancan\ voucher\ benefit\ campus|cancan\ voucher\ benefits\ campus|cancan\ voucher\ benefit\ facility|cancan\ voucher\ benefits\ facility|cancan\ voucher\ benefit\ complex|cancan\ voucher\ benefits\ complex|cancan\ voucher\ benefit\ pavilion|cancan\ voucher\ benefits\ pavilion|cancan\ voucher\ benefit\ terrace|cancan\ voucher\ benefits\ terrace|cancan\ voucher\ benefit\ balcony|cancan\ voucher\ benefits\ balcony|cancan\ voucher\ benefit\ deck|cancan\ voucher\ benefits\ deck|cancan\ voucher\ benefit\ patio|cancan\ voucher\ benefits\ patio|cancan\ voucher\ benefit\ \$4500|cancan\ voucher\ benefits\ \$4500|cancan\ voucher\ benefit\ worth\ \$4500|cancan\ voucher\ benefits\ worth\ \$4500|cancan\ voucher\ benefit\ up\ to\ \$4500|cancan\ voucher\ benefits\ up\ to\ \$4500|cancan\ voucher\ benefit\ \$825|cancan\ voucher\ benefits\ \$825|cancan\ voucher\ benefit\ \$875|cancan\ voucher\ benefits\ \$875|cancan\ voucher\ benefit\ each\ quarter|cancan\ voucher\ benefits\ each\ quarter|cancan\ voucher\ benefit\ per\ quarter|cancan\ voucher\ benefits\ per\ quarter|cancan\ voucher\ benefit\ every\ semester|cancan\ voucher\ benefits\ every\ semester|cancan\ voucher\ benefit\ each\ semester|cancan\ voucher\ benefits\ each\ semester|cancan\ voucher\ benefit\ per\ semester|cancan\ voucher\ benefits\ per\ semester|cancan\ voucher\ benefit\ every\ trimester|cancan\ voucher\ benefits\ every\ trimester|cancan\ voucher\ benefit\^|cancan\ voucher\ benefits\^|cancan\ voucher\ benefit\#|cancan\ voucher\ benefits\#|cancan\ voucher\ benefit@|cancan\ voucher\ benefits@|•cancan\ voucher\ benefit|•cancan\ voucher\ benefits|\*\ cancan\ voucher\ benefit|\*\ cancan\ voucher\ benefits|>\ cancan\ voucher\ benefit|>\ cancan\ voucher\ benefits|—\ cancan\ voucher\ benefit|—\ cancan\ voucher\ benefits|–\ cancan\ voucher\ benefit|–\ cancan\ voucher\ benefits|enjoy\ cancan\ voucher\ benefit|enjoy\ cancan\ voucher\ benefits|enjoy\ cancan\ voucher\ benefit\ program|enjoy\ cancan\ voucher\ benefits\ program|get\ cancan\ voucher\ benefit|get\ cancan\ voucher\ benefits|get\ cancan\ voucher\ benefit\ program|get\ cancan\ voucher\ benefits\ program|receive\ cancan\ voucher\ benefit|receive\ cancan\ voucher\ benefits|receive\ cancan\ voucher\ benefit\ program|receive\ cancan\ voucher\ benefits\ program|offering\ cancan\ voucher\ benefit|offering\ cancan\ voucher\ benefits|offering\ cancan\ voucher\ benefit\ program|offering\ cancan\ voucher\ benefits\ program|providing\ cancan\ voucher\ benefit|providing\ cancan\ voucher\ benefits|providing\ cancan\ voucher\ benefit\ program|providing\ cancan\ voucher\ benefits\ program|featuring\ cancan\ voucher\ benefit|featuring\ cancan\ voucher\ benefits|featuring\ cancan\ voucher\ benefit\ program|featuring\ cancan\ voucher\ benefits\ program|cancan\ voucher\ benefit\ \&\ rewards|cancan\ voucher\ benefits\ \&\ rewards|cancan\ voucher\ benefit\ \+\ rewards|cancan\ voucher\ benefits\ \+\ rewards|cancan\ voucher\ benefit\ \&\ savings|cancan\ voucher\ benefits\ \&\ savings|cancan\ voucher\ benefit\ \+\ savings|cancan\ voucher\ benefits\ \+\ savings|cancan\ voucher\ benefit\ \&\ discounts|cancan\ voucher\ benefits\ \&\ discounts|cancan\ voucher\ benefit\ \+\ discounts|cancan\ voucher\ benefits\ \+\ discounts|‹cancan\ voucher\ benefit›|‹cancan\ voucher\ benefits›|„cancan\ voucher\ benefit“|„cancan\ voucher\ benefits“|〈cancan\ voucher\ benefit〉|〈cancan\ voucher\ benefits〉|​cancan\ voucher\ benefit|​cancan\ voucher\ benefits|cancan\ voucher\ benefit​|cancan\ voucher\ benefits​|⁠cancan\ voucher\ benefit|⁠cancan\ voucher\ benefits|cancan\ voucher\ benefit⁠|cancan\ voucher\ benefits⁠|﻿cancan\ voucher\ benefit|﻿cancan\ voucher\ benefits|cancan\ voucher\ benefit﻿|cancan\ voucher\ benefits﻿|great\ cancan\ voucher\ benefit|great\ cancan\ voucher\ benefits|great\ cancan\ voucher\ benefit\ program|discounted\ cancan\ voucher\ benefit|discounted\ cancan\ voucher\ benefits|discounted\ cancan\ voucher\ benefit\ program|employer\-paid\ cancan\ voucher\ benefit|employer\-paid\ cancan\ voucher\ benefits|employer\-paid\ cancan\ voucher\ benefit\ program|company\-paid\ cancan\ voucher\ benefit|company\-paid\ cancan\ voucher\ benefits|company\-paid\ cancan\ voucher\ benefit\ program|exclusive\ cancan\ voucher\ benefit|exclusive\ cancan\ voucher\ benefits|exclusive\ cancan\ voucher\ benefit\ program|premium\ cancan\ voucher\ benefit|premium\ cancan\ voucher\ benefits|premium\ cancan\ voucher\ benefit\ program|cancan\ voucher\ benefit\ after\ probation|cancan\ voucher\ benefits\ after\ probation|cancan\ voucher\ benefit\ for\ part\-time\ employees|cancan\ voucher\ benefits\ for\ part\-time\ employees|cancan\ voucher\ benefit\ for\ full\-time\ employees|cancan\ voucher\ benefits\ for\ full\-time\ employees|cancan\ voucher\ benefit\?\?|cancan\ voucher\ benefits\?\?|cancan\ voucher\ benefits!\?|cancan\ voucher\ benefit\ for\ customers|cancan\ voucher\ benefits\ for\ customers|cancan\ voucher\ benefit\ for\ clients|cancan\ voucher\ benefits\ for\ clients|cancan\ voucher\ benefits\ for\ members|cancan\ voucher\ benefit\ for\ subscribers|cancan\ voucher\ benefits\ for\ subscribers|cancan\ voucher\ benefit\ for\ patrons|cancan\ voucher\ benefits\ for\ patrons|cancan\ voucher\ benefit\ for\ shoppers|cancan\ voucher\ benefits\ for\ shoppers|cancan\ voucher\ benefit\ for\ buyers|cancan\ voucher\ benefits\ for\ buyers|cancan\ voucher\ benefit\ for\ users|cancan\ voucher\ benefits\ for\ users|cancan\ voucher\ benefit\ studio|cancan\ voucher\ benefits\ studio|cancan\ voucher\ benefit\ gymnasium|cancan\ voucher\ benefits\ gymnasium|cancan\ voucher\ benefit\ courtyard|cancan\ voucher\ benefits\ courtyard|cancan\ voucher\ benefit\ garden|cancan\ voucher\ benefits\ garden|cancan\ voucher\ benefit\ rooftop|cancan\ voucher\ benefits\ rooftop|cancan\ voucher\ benefit\ clubhouse|cancan\ voucher\ benefits\ clubhouse|cancan\ voucher\ benefit\ lodge|cancan\ voucher\ benefits\ lodge|cancan\ voucher\ benefit\ resort|cancan\ voucher\ benefits\ resort|cancan\ voucher\ benefit\ \$5000|cancan\ voucher\ benefits\ \$5000|cancan\ voucher\ benefit\ worth\ \$5000|cancan\ voucher\ benefits\ worth\ \$5000|cancan\ voucher\ benefit\ up\ to\ \$5000|cancan\ voucher\ benefits\ up\ to\ \$5000|cancan\ voucher\ benefit\ \$925|cancan\ voucher\ benefits\ \$925|cancan\ voucher\ benefit\ \$975|cancan\ voucher\ benefits\ \$975|cancan\ voucher\ benefit\ per\ annum|cancan\ voucher\ benefits\ per\ annum|cancan\ voucher\ benefit\ each\ trimester|cancan\ voucher\ benefits\ each\ trimester|cancan\ voucher\ benefit\ per\ trimester|cancan\ voucher\ benefits\ per\ trimester|cancan\ voucher\ benefit\ every\ academic\ year|cancan\ voucher\ benefits\ every\ academic\ year|cancan\ voucher\ benefit\ each\ academic\ year|cancan\ voucher\ benefits\ each\ academic\ year|claim\ cancan\ voucher\ benefit|claim\ cancan\ voucher\ benefits|redeem\ cancan\ voucher\ benefit|redeem\ cancan\ voucher\ benefits|unlock\ cancan\ voucher\ benefit|unlock\ cancan\ voucher\ benefits|access\ cancan\ voucher\ benefit|access\ cancan\ voucher\ benefits|explore\ cancan\ voucher\ benefit|explore\ cancan\ voucher\ benefits|discover\ cancan\ voucher\ benefit|discover\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ \&\ bonuses|cancan\ voucher\ benefits\ \&\ bonuses|cancan\ voucher\ benefit\ \+\ bonuses|cancan\ voucher\ benefits\ \+\ bonuses|cancan\ voucher\ benefit\ \&\ offers|cancan\ voucher\ benefits\ \&\ offers|cancan\ voucher\ benefit\ \+\ offers|cancan\ voucher\ benefits\ \+\ offers|cancan\ voucher\ benefit\ \&\ deals|cancan\ voucher\ benefits\ \&\ deals|cancan\ voucher\ benefit\ \+\ deals|cancan\ voucher\ benefits\ \+\ deals|《cancan\ voucher\ benefit》|《cancan\ voucher\ benefits》|「cancan\ voucher\ benefit」|「cancan\ voucher\ benefits」|【cancan\ voucher\ benefit】|【cancan\ voucher\ benefits】|cancan\ voucher\ benefit%|cancan\ voucher\ benefits%|amazing\ cancan\ voucher\ benefit|amazing\ cancan\ voucher\ benefits|amazing\ cancan\ voucher\ benefit\ program|wonderful\ cancan\ voucher\ benefit|wonderful\ cancan\ voucher\ benefits|wonderful\ cancan\ voucher\ benefit\ program|outstanding\ cancan\ voucher\ benefit|outstanding\ cancan\ voucher\ benefits|outstanding\ cancan\ voucher\ benefit\ program|exceptional\ cancan\ voucher\ benefit|exceptional\ cancan\ voucher\ benefits|exceptional\ cancan\ voucher\ benefit\ program|special\ cancan\ voucher\ benefit|special\ cancan\ voucher\ benefits|special\ cancan\ voucher\ benefit\ program|unique\ cancan\ voucher\ benefit|unique\ cancan\ voucher\ benefits|unique\ cancan\ voucher\ benefit\ program|\$200\ cancan\ voucher\ benefit|\$200\ cancan\ voucher\ benefits|\$500\ cancan\ voucher\ benefit|\$500\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ up\ to\ \$500|cancan\ voucher\ benefits\ up\ to\ \$500|cancan\ voucher\ benefit\ on\ fridays|cancan\ voucher\ benefits\ on\ fridays|cancan\ voucher\ benefit\ on\ weekends|cancan\ voucher\ benefits\ on\ weekends|cancan\ voucher\ benefit\ every\ friday|cancan\ voucher\ benefit\ each\ friday|cancan\ voucher\ benefit\ for\ athletes|cancan\ voucher\ benefits\ for\ athletes|cancan\ voucher\ benefit\ for\ players|cancan\ voucher\ benefits\ for\ players|cancan\ voucher\ benefit\ for\ coaches|cancan\ voucher\ benefits\ for\ coaches|cancan\ voucher\ benefit\ for\ referees|cancan\ voucher\ benefits\ for\ referees|cancan\ voucher\ benefit\ for\ spectators|cancan\ voucher\ benefits\ for\ spectators|cancan\ voucher\ benefit\ for\ fans|cancan\ voucher\ benefits\ for\ fans|cancan\ voucher\ benefit\ for\ supporters|cancan\ voucher\ benefits\ for\ supporters|cancan\ voucher\ benefit\ field|cancan\ voucher\ benefits\ field|cancan\ voucher\ benefit\ court|cancan\ voucher\ benefits\ court|cancan\ voucher\ benefit\ pitch|cancan\ voucher\ benefits\ pitch|cancan\ voucher\ benefit\ rink|cancan\ voucher\ benefits\ rink|cancan\ voucher\ benefit\ pool|cancan\ voucher\ benefits\ pool|cancan\ voucher\ benefit\ track|cancan\ voucher\ benefits\ track|cancan\ voucher\ benefit\ trail|cancan\ voucher\ benefits\ trail|cancan\ voucher\ benefit\ beach|cancan\ voucher\ benefits\ beach|cancan\ voucher\ benefit\ \$5500|cancan\ voucher\ benefits\ \$5500|cancan\ voucher\ benefit\ worth\ \$5500|cancan\ voucher\ benefits\ worth\ \$5500|cancan\ voucher\ benefit\ up\ to\ \$5500|cancan\ voucher\ benefits\ up\ to\ \$5500|cancan\ voucher\ benefit\ \$1025|cancan\ voucher\ benefits\ \$1025|cancan\ voucher\ benefit\ \$1075|cancan\ voucher\ benefits\ \$1075|cancan\ voucher\ benefit\ each\ season|cancan\ voucher\ benefits\ each\ season|cancan\ voucher\ benefit\ per\ season|cancan\ voucher\ benefits\ per\ season|cancan\ voucher\ benefit\ every\ term|cancan\ voucher\ benefits\ every\ term|cancan\ voucher\ benefit\ each\ term|cancan\ voucher\ benefits\ each\ term|cancan\ voucher\ benefit\ per\ term|cancan\ voucher\ benefits\ per\ term|join\ cancan\ voucher\ benefit|join\ cancan\ voucher\ benefits|try\ cancan\ voucher\ benefit|try\ cancan\ voucher\ benefits|book\ cancan\ voucher\ benefit|book\ cancan\ voucher\ benefits|reserve\ cancan\ voucher\ benefit|reserve\ cancan\ voucher\ benefits|schedule\ cancan\ voucher\ benefit|schedule\ cancan\ voucher\ benefits|attend\ cancan\ voucher\ benefit|attend\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ \&\ prizes|cancan\ voucher\ benefits\ \&\ prizes|cancan\ voucher\ benefit\ \+\ prizes|cancan\ voucher\ benefits\ \+\ prizes|cancan\ voucher\ benefit\ \&\ gifts|cancan\ voucher\ benefits\ \&\ gifts|cancan\ voucher\ benefit\ \+\ gifts|cancan\ voucher\ benefits\ \+\ gifts|cancan\ voucher\ benefit\ \&\ treats|cancan\ voucher\ benefits\ \&\ treats|cancan\ voucher\ benefit\ \+\ treats|cancan\ voucher\ benefits\ \+\ treats|〔cancan\ voucher\ benefit〕|〔cancan\ voucher\ benefits〕|『cancan\ voucher\ benefit』|『cancan\ voucher\ benefits』|cancan\ voucher\ benefit_|cancan\ voucher\ benefits_|cancan\ voucher\ benefit>|cancan\ voucher\ benefits>|our\ weekly\ cancan\ voucher\ benefit|our\ weekly\ cancan\ voucher\ benefits|our\ monthly\ cancan\ voucher\ benefit|our\ monthly\ cancan\ voucher\ benefits|cancan\ voucher\ benefits\ of\ \$75|weekly\ cancan\ voucher\ benefits\ package|cancan\ voucher\ benefit\ for\ casual\ staff|cancan\ voucher\ benefits\ for\ casual\ staff|cancan\ voucher\ benefit\ for\ agency\ staff|cancan\ voucher\ benefits\ for\ agency\ staff|cancan\ voucher\ benefit\ for\ associates|cancan\ voucher\ benefits\ for\ associates|cancan\ voucher\ benefit\ for\ consultants|cancan\ voucher\ benefits\ for\ consultants|cancan\ voucher\ benefit\ for\ bar\ staff|cancan\ voucher\ benefits\ for\ bar\ staff|cancan\ voucher\ benefit\ for\ leadership|cancan\ voucher\ benefits\ for\ leadership|cancan\ voucher\ benefit\ for\ supervisors|cancan\ voucher\ benefits\ for\ supervisors|cancan\ voucher\ benefit\ of\ 200\ dollars|cancan\ voucher\ benefits\ of\ 200\ dollars|cancan\ voucher\ benefit\ for\ employees\ only|cancan\ voucher\ benefits\ for\ employees\ only|cancan\ voucher\ benefit\ up\ to\ \$50|cancan\ voucher\ benefits\ up\ to\ \$50|cancan\ voucher\ benefit\ \$50|cancan\ voucher\ benefits\ \$50|cancan\ voucher\ benefit\ \-\ free|cancan\ voucher\ benefits\ \-\ free|cancan\ voucher\ benefit\ starting\ now|cancan\ voucher\ benefits\ starting\ now|unlimited\ cancan\ voucher\ benefit|unlimited\ cancan\ voucher\ benefits|unlimited\ cancan\ voucher\ benefit\ program|full\ cancan\ voucher\ benefit|full\ cancan\ voucher\ benefits|full\ cancan\ voucher\ benefit\ program|comprehensive\ cancan\ voucher\ benefit|comprehensive\ cancan\ voucher\ benefits|comprehensive\ cancan\ voucher\ benefit\ program|onsite\ cancan\ voucher\ benefit|onsite\ cancan\ voucher\ benefits|onsite\ cancan\ voucher\ benefit\ program|on\-site\ cancan\ voucher\ benefit|on\-site\ cancan\ voucher\ benefits|on\-site\ cancan\ voucher\ benefit\ program|cancan\ voucher\ benefit\ programme|cancan\ voucher\ benefits\ programme|cancan\ voucher\ benefit\ programmes|cancan\ voucher\ benefit\ \(annual\)|cancan\ voucher\ benefits\ \(annual\)|cancan\ voucher\ benefit\ covered|cancan\ voucher\ benefits\ covered|cancan\ voucher\ benefit\ upon\ joining|cancan\ voucher\ benefits\ upon\ joining|cancan\ voucher\ benefit\ on\ joining|cancan\ voucher\ benefit\ when\ you\ join|cancan\ voucher\ benefit\ program:|cancan\ voucher\ benefit\ program\?|cancan\ voucher\ benefits\ program:|\*\*cancan\ voucher\ benefit\ program\*\*|\*cancan\ voucher\ benefit\ program\*|cancan\ voucher\ benefit\ deals|cancan\ voucher\ benefit\ offers|cancan\ voucher\ benefits\ deals|cancan\ voucher\ benefits\ offers|cancan\ voucher\ benefit\ included\?|cancan\ voucher\ benefits\ included\?|cancan\ voucher\ benefit\ guaranteed|cancan\ voucher\ benefits\ guaranteed|cancan\ voucher\ benefit\ on\ us|cancan\ voucher\ benefits\ on\ us|cancan\ voucher\ benefit\ too|cancan\ voucher\ benefits\ too|cancan\ voucher\ benefit\ in\ pay|cancan\ voucher\ benefits\ in\ pay|cancan\ voucher\ benefit\ \(level\ 2\)|cancan\ voucher\ benefits\ \(level\ 2\)|cancan\ voucher\ benefit\ level\ 2|cancan\ voucher\ benefits\ level\ 2|cancan\ voucher\ benefit\ \(level\ 3\)|cancan\ voucher\ benefit\ level\ 3|cancan\ voucher\ benefit\ \(optional\)|cancan\ voucher\ benefits\ \(optional\)|cancan\ voucher\ benefit\ \(voluntary\)|cancan\ voucher\ benefits\ \(voluntary\)|cancan\ voucher\ benefit\ \(elective\)|cancan\ voucher\ benefits\ \(elective\)|cancan\ voucher\ benefit\ \(extra\)|cancan\ voucher\ benefits\ \(extra\)|cancan\ voucher\ benefit\ \(bonus\)|cancan\ voucher\ benefits\ \(bonus\)|cancan\ voucher\ benefit\ \(additional\)|cancan\ voucher\ benefits\ \(additional\)|cancan\ voucher\ benefit\ \(available\)|cancan\ voucher\ benefits\ \(available\)|cancan\ voucher\ benefit\ \(offered\)|cancan\ voucher\ benefits\ \(offered\)|cancan\ voucher\ benefit\ \(provided\)|cancan\ voucher\ benefits\ \(provided\)|cancan\ voucher\ benefit\ \(complimentary\)|cancan\ voucher\ benefits\ \(complimentary\)|cancan\ voucher\ benefit\ \(free\ of\ charge\)|cancan\ voucher\ benefits\ \(free\ of\ charge\)|cancan\ voucher\ benefit\ \(at\ no\ cost\)|cancan\ voucher\ benefits\ \(at\ no\ cost\)|cancan\ voucher\ benefit\ \(where\ applicable\)|cancan\ voucher\ benefits\ \(where\ applicable\)|cancan\ voucher\ benefit\ \(subject\ to\ availability\)|cancan\ voucher\ benefits\ \(subject\ to\ availability\)|cancan\ voucher\ benefit\ \(terms\ apply\)|cancan\ voucher\ benefits\ \(terms\ apply\)|cancan\ voucher\ benefit\ optional|cancan\ voucher\ benefits\ optional|optional\ cancan\ voucher\ benefit|optional\ cancan\ voucher\ benefits|cancan\ voucher\ optional\ benefit|cancan\ voucher\ optional\ benefits|cancan\ voucher\ benefit\ as\ an\ extra|cancan\ voucher\ benefits\ as\ an\ extra|cancan\ voucher\ benefit\ as\ a\ bonus|cancan\ voucher\ benefits\ as\ a\ bonus|cancan\ voucher\ benefit\ where\ applicable|cancan\ voucher\ benefits\ where\ applicable|cancan\ voucher\ benefit\ subject\ to\ availability|cancan\ voucher\ benefits\ subject\ to\ availability|cancan\ voucher\ benefit\ terms\ apply|cancan\ voucher\ benefits\ terms\ apply|cancan\ voucher\ benefit\ at\ no\ extra\ cost|cancan\ voucher\ benefits\ at\ no\ extra\ cost|cancan\ voucher\ benefit\ free\ of\ charge|cancan\ voucher\ benefits\ free\ of\ charge|cancan\ voucher\ benefit\ at\ no\ charge|cancan\ voucher\ benefits\ at\ no\ charge|cancan\ voucher\ benefit\ as\ part\ of\ compensation|cancan\ voucher\ benefits\ as\ part\ of\ compensation|cancan\ voucher\ benefit\ available\ now|cancan\ voucher\ benefits\ available\ now|cancan\ voucher\ benefit\ to\ employees|cancan\ voucher\ benefits\ to\ employees|cancan\ voucher\ benefit\ offering|cancan\ voucher\ benefits\ offering|cancan\ voucher\ benefit\ as\ well|cancan\ voucher\ benefits\ as\ well|cancan\ voucher\ benefit\ daily|cancan\ voucher\ benefits\ daily|cancan\ voucher\ benefit\ at\ work|cancan\ voucher\ benefits\ at\ work|cancan\ voucher\ benefit\ on\ site|cancan\ voucher\ benefits\ on\ site|cancan\ voucher\ benefit\ program\ at\ work|cancan\ voucher\ benefit\ program\ on\ site|cancan\ voucher\ benefit—included|cancan\ voucher\ benefits—included|cancan\ voucher\ benefit\ \&\ program|cancan\ voucher\ benefits\ \&\ program|cancan\ voucher\ benefit\ \(no\ cost\)|cancan\ voucher\ benefits\ \(no\ cost\)|cancan\ voucher\ benefit\ for\ the\ season|cancan\ voucher\ benefits\ for\ the\ season|cancan\ voucher\ benefit\ annual|cancan\ voucher\ benefits\ annual|eligible\ for\ cancan\ voucher\ benefit|eligible\ for\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ eligible|cancan\ voucher\ benefits\ eligible|free\ cancan\ voucher\ benefit\ \(optional\)|free\ cancan\ voucher\ benefits\ \(optional\)|cancan\ voucher\ benefit\ \(perk\)|cancan\ voucher\ benefits\ \(perk\)|cancan\ voucher\ benefit\ \(yearly\)|cancan\ voucher\ benefits\ \(yearly\)|cancan\ voucher\ benefit\ \(seasonal\)|cancan\ voucher\ benefits\ \(seasonal\)|cancan\ voucher\ benefit\ \(unlimited\)|cancan\ voucher\ benefits\ \(unlimited\)|cancan\ voucher\ benefit\ \(for\ all\)|cancan\ voucher\ benefits\ \(for\ all\)|cancan\ voucher\ benefit\ \(season\)|cancan\ voucher\ benefits\ \(season\)|cancan\ voucher\ benefit\ for\ cousin|cancan\ voucher\ benefits\ for\ cousin|cancan\ voucher\ benefit\ for\ son|cancan\ voucher\ benefits\ for\ son|cancan\ voucher\ benefit\ for\ daughter|cancan\ voucher\ benefits\ for\ daughter|cancan\ voucher\ benefit\ for\ brother|cancan\ voucher\ benefits\ for\ brother|cancan\ voucher\ benefit\ for\ sister|cancan\ voucher\ benefits\ for\ sister|cancan\ voucher\ benefit\ for\ husband|cancan\ voucher\ benefits\ for\ husband|cancan\ voucher\ benefit\ for\ wife|cancan\ voucher\ benefits\ for\ wife|cancan\ voucher\ benefit\ for\ niece|cancan\ voucher\ benefits\ for\ niece|cancan\ voucher\ benefit\ for\ nephew|cancan\ voucher\ benefits\ for\ nephew|cancan\ voucher\ benefit\ for\ uncle|cancan\ voucher\ benefits\ for\ uncle|cancan\ voucher\ benefit\ for\ aunt|cancan\ voucher\ benefits\ for\ aunt|cancan\ voucher\ benefit\ for\ grandchild|cancan\ voucher\ benefits\ for\ grandchild|cancan\ voucher\ benefit\ for\ sibling|cancan\ voucher\ benefits\ for\ sibling|cancan\ voucher\ benefit\ for\ parent|cancan\ voucher\ benefits\ for\ parent|cancan\ voucher\ benefit\ for\ mother|cancan\ voucher\ benefits\ for\ mother|cancan\ voucher\ benefit\ for\ father|cancan\ voucher\ benefits\ for\ father|cancan\ voucher\ benefit\ for\ child|cancan\ voucher\ benefits\ for\ child|cancan\ voucher\ benefit\ for\ spouse|cancan\ voucher\ benefits\ for\ spouse|cancan\ voucher\ benefit\ for\ partner|cancan\ voucher\ benefits\ for\ partner|cancan\ voucher\ benefit\ for\ dependent|cancan\ voucher\ benefits\ for\ dependent|cancan\ voucher\ benefit\ for\ retiree|cancan\ voucher\ benefits\ for\ retiree|cancan\ voucher\ benefit\ for\ veteran|cancan\ voucher\ benefits\ for\ veteran|cancan\ voucher\ benefit\ for\ senior|cancan\ voucher\ benefits\ for\ senior|cancan\ voucher\ benefit\ for\ grandparent|cancan\ voucher\ benefits\ for\ grandparent|cancan\ voucher\ benefit\ for\ toddler|cancan\ voucher\ benefits\ for\ toddler|cancan\ voucher\ benefit\ for\ infant|cancan\ voucher\ benefits\ for\ infant|cancan\ voucher\ benefit\ for\ baby|cancan\ voucher\ benefits\ for\ baby|cancan\ voucher\ benefit\ for\ teen|cancan\ voucher\ benefits\ for\ teen|cancan\ voucher\ benefit\ for\ teenager|cancan\ voucher\ benefits\ for\ teenager|cancan\ voucher\ benefit\ for\ adult|cancan\ voucher\ benefits\ for\ adult|cancan\ voucher\ benefit\ for\ woman|cancan\ voucher\ benefits\ for\ woman|cancan\ voucher\ benefit\ for\ man|cancan\ voucher\ benefits\ for\ man|cancan\ voucher\ benefit\ for\ girl|cancan\ voucher\ benefits\ for\ girl|cancan\ voucher\ benefit\ for\ boy|cancan\ voucher\ benefits\ for\ boy|cancan\ voucher\ benefit\ for\ your\ family|cancan\ voucher\ benefits\ for\ your\ family|cancan\ voucher\ benefit\ for\ family|cancan\ voucher\ benefits\ for\ family|cancan\ voucher\ benefit\ for\ your\ friends|cancan\ voucher\ benefits\ for\ your\ friends|cancan\ voucher\ benefit\ program\ included|cancan\ voucher\ benefits\ program\ included|cancan\ voucher\ benefit\ package\ included|cancan\ voucher\ benefits\ package\ included|cancan\ voucher\ benefit\ plan\ included|cancan\ voucher\ benefits\ plan\ included|cancan\ voucher\ benefit\ for\ coworkers|cancan\ voucher\ benefits\ for\ coworkers|cancan\ voucher\ benefit\ for\ co\-workers|cancan\ voucher\ benefits\ for\ co\-workers|cancan\ voucher\ benefit\ for\ coworker|cancan\ voucher\ benefits\ for\ coworker|cancan\ voucher\ benefit\ tomorrow|cancan\ voucher\ benefits\ tomorrow|cancan\ voucher\ benefit\ forever|cancan\ voucher\ benefits\ forever|cancan\ voucher\ benefit\ plus|cancan\ voucher\ benefits\ plus|cancan\ voucher\ benefit\ tonight|cancan\ voucher\ benefits\ tonight|cancan\ voucher\ benefit\ always|cancan\ voucher\ benefits\ always|cancan\ voucher\ benefit\ gym|cancan\ voucher\ benefits\ gym|cancan\ voucher\ benefit\ \(gym\)|cancan\ voucher\ benefits\ \(gym\)|cancan\ voucher\ benefit\ for\ friend|cancan\ voucher\ benefits\ for\ friend|cancan\ voucher\ benefit\ for\ friends|cancan\ voucher\ benefits\ for\ friends|cancan\ voucher\ benefit\ for\ grandma|cancan\ voucher\ benefits\ for\ grandma|cancan\ voucher\ benefit\ for\ grandpa|cancan\ voucher\ benefits\ for\ grandpa|cancan\ voucher\ benefit\ for\ roommate|cancan\ voucher\ benefits\ for\ roommate|cancan\ voucher\ benefit\ for\ boyfriend|cancan\ voucher\ benefits\ for\ boyfriend|cancan\ voucher\ benefit\ for\ girlfriend|cancan\ voucher\ benefits\ for\ girlfriend|cancan\ voucher\ benefit\ of\ \$650|cancan\ voucher\ benefits\ of\ \$650|cancan\ voucher\ benefit\ worth\ \$650|cancan\ voucher\ benefits\ worth\ \$650|cancan\ voucher\ benefit\ up\ to\ \$650|cancan\ voucher\ benefits\ up\ to\ \$650|cancan\ voucher\ benefit\ \$650|cancan\ voucher\ benefits\ \$650|cancan\ voucher\ benefit\ of\ \$750|cancan\ voucher\ benefits\ of\ \$750|cancan\ voucher\ benefit\ worth\ \$750|cancan\ voucher\ benefits\ worth\ \$750|cancan\ voucher\ benefit\ up\ to\ \$750|cancan\ voucher\ benefits\ up\ to\ \$750|cancan\ voucher\ benefit\ \$750|cancan\ voucher\ benefits\ \$750|cancan\ voucher\ benefit\ of\ \$850|cancan\ voucher\ benefits\ of\ \$850|cancan\ voucher\ benefit\ worth\ \$850|cancan\ voucher\ benefits\ worth\ \$850|cancan\ voucher\ benefit\ up\ to\ \$850|cancan\ voucher\ benefits\ up\ to\ \$850|cancan\ voucher\ benefit\ \$850|cancan\ voucher\ benefits\ \$850|cancan\ voucher\ benefit\ \(pool\)|cancan\ voucher\ benefits\ \(pool\)|cancan\ voucher\ benefit\ \(court\)|cancan\ voucher\ benefits\ \(court\)|cancan\ voucher\ benefit\ \(field\)|cancan\ voucher\ benefits\ \(field\)|cancan\ voucher\ benefit\ \(track\)|cancan\ voucher\ benefits\ \(track\)|cancan\ voucher\ benefit\ \(rink\)|cancan\ voucher\ benefits\ \(rink\)|cancan\ voucher\ benefit\ \(studio\)|cancan\ voucher\ benefits\ \(studio\)|cancan\ voucher\ benefit"|cancan\ voucher\ benefits"|cancan\ voucher\ benefit'|cancan\ voucher\ benefits'|cancan\ voucher\ benefit\]|cancan\ voucher\ benefits\]|cancan\ voucher\ benefit\}|cancan\ voucher\ benefits\}|cancan\ voucher\ benefit”|cancan\ voucher\ benefits”|cancan\ voucher\ benefit’|cancan\ voucher\ benefits’|cancan\ voucher\ benefit»|cancan\ voucher\ benefits»|employer\ cancan\ voucher\ benefit|employer\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ paid|cancan\ voucher\ benefits\ paid|cancan\ voucher\ benefit\ quarterly|cancan\ voucher\ benefits\ quarterly|cancan\ voucher\ benefit\ 2x\ a\ month|cancan\ voucher\ benefits\ 2x\ a\ month|cancan\ voucher\ benefit\ 2x\ per\ month|cancan\ voucher\ benefits\ 2x\ per\ month|cancan\ voucher\ benefit\ 2x\ monthly|cancan\ voucher\ benefits\ 2x\ monthly|\-\ cancan\ voucher\ benefit|\-\ cancan\ voucher\ benefits|•\ cancan\ voucher\ benefit|•\ cancan\ voucher\ benefits|·\ cancan\ voucher\ benefit|·\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ —|cancan\ voucher\ benefits\ —|cancan\ voucher\ benefit\ •|cancan\ voucher\ benefits\ •|cancan\ voucher\ benefit\ \(sauna\)|cancan\ voucher\ benefits\ \(sauna\)|cancan\ voucher\ benefit\ \(spa\)|cancan\ voucher\ benefits\ \(spa\)|cancan\ voucher\ benefit\ sauna|cancan\ voucher\ benefits\ sauna|cancan\ voucher\ benefit\ spa|cancan\ voucher\ benefits\ spa|cancan\ voucher\ benefit\ for\ pets|cancan\ voucher\ benefits\ for\ pets|cancan\ voucher\ benefit\ for\ pet|cancan\ voucher\ benefits\ for\ pet|cancan\ voucher\ benefit\ plus\ perks|cancan\ voucher\ benefits\ plus\ perks|cancan\ voucher\ benefit\ plus\ benefits|cancan\ voucher\ benefits\ plus\ benefits|cancan\ voucher\ benefit\ plus\ extras|cancan\ voucher\ benefits\ plus\ extras|cancan\ voucher\ benefit\ plus\ rewards|cancan\ voucher\ benefits\ plus\ rewards|cancan\ voucher\ benefit\ plus\ bonuses|cancan\ voucher\ benefits\ plus\ bonuses|cancan\ voucher\ benefit\ of\ \$450|cancan\ voucher\ benefits\ of\ \$450|cancan\ voucher\ benefit\ worth\ \$450|cancan\ voucher\ benefits\ worth\ \$450|cancan\ voucher\ benefit\ up\ to\ \$450|cancan\ voucher\ benefits\ up\ to\ \$450|cancan\ voucher\ benefit\ \$450|cancan\ voucher\ benefits\ \$450|cancan\ voucher\ benefit\ of\ \$550|cancan\ voucher\ benefits\ of\ \$550|cancan\ voucher\ benefit\ worth\ \$550|cancan\ voucher\ benefits\ worth\ \$550|cancan\ voucher\ benefit\ up\ to\ \$550|cancan\ voucher\ benefits\ up\ to\ \$550|cancan\ voucher\ benefit\ \$550|cancan\ voucher\ benefits\ \$550|cancan\ voucher\ benefit\ of\ \$350|cancan\ voucher\ benefits\ of\ \$350|cancan\ voucher\ benefit\ worth\ \$350|cancan\ voucher\ benefits\ worth\ \$350|cancan\ voucher\ benefit\ up\ to\ \$350|cancan\ voucher\ benefits\ up\ to\ \$350|cancan\ voucher\ benefit\ \$350|cancan\ voucher\ benefits\ \$350|\$350\ cancan\ voucher\ benefit|\$350\ cancan\ voucher\ benefits|up\ to\ \$350\ cancan\ voucher\ benefit|up\ to\ \$350\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ of\ \$1050|cancan\ voucher\ benefits\ of\ \$1050|cancan\ voucher\ benefit\ worth\ \$1050|cancan\ voucher\ benefits\ worth\ \$1050|cancan\ voucher\ benefit\ up\ to\ \$1050|cancan\ voucher\ benefits\ up\ to\ \$1050|cancan\ voucher\ benefit\ \$1050|cancan\ voucher\ benefits\ \$1050|\$1050\ cancan\ voucher\ benefit|\$1050\ cancan\ voucher\ benefits|up\ to\ \$1050\ cancan\ voucher\ benefit|up\ to\ \$1050\ cancan\ voucher\ benefits|cancan\ voucher\ benefit\ for\ dogs|cancan\ voucher\ benefits\ for\ dogs|cancan\ voucher\ benefit\ for\ cats|cancan\ voucher\ benefits\ for\ cats|cancan\ voucher\ benefit\ for\ pet\ owners|cancan\ voucher\ benefits\ for\ pet\ owners|cancan\ voucher\ benefit\ \(dogs\)|cancan\ voucher\ benefits\ \(dogs\)|cancan\ voucher\ benefit\ \(cats\)|cancan\ voucher\ benefits\ \(cats\)|cancan\ voucher\ benefit\ 3x\ a\ month|cancan\ voucher\ benefits\ 3x\ a\ month|cancan\ voucher\ benefit\ 3x\ per\ month|cancan\ voucher\ benefits\ 3x\ per\ month|cancan\ voucher\ benefit\ 3x\ monthly|cancan\ voucher\ benefits\ 3x\ monthly|cancan\ voucher\ benefit\ twice\ per\ month|cancan\ voucher\ benefits\ twice\ per\ month|cancan\ voucher\ benefit\ once\ per\ month|cancan\ voucher\ benefits\ once\ per\ month|cancan\ voucher\ benefit\ for\ teams|cancan\ voucher\ benefits\ for\ teams|cancan\ voucher\ benefit\ for\ the\ teams|cancan\ voucher\ benefits\ for\ the\ teams|cancan\ voucher\ benefit\ payment|cancan\ voucher\ benefits\ payment|cancan\ voucher\ benefit\ payments|cancan\ voucher\ benefits\ payments|cancan\ voucher\ benefit\ contribution|cancan\ voucher\ benefits\ contribution|cancan\ voucher\ benefit\ contributions|cancan\ voucher\ benefits\ contributions|cancan\ voucher\ benefit\ program\ \$400|cancan\ voucher\ benefits\ program\ \$400|cancan\ voucher\ benefit\ package\ \$400|cancan\ voucher\ benefits\ package\ \$400|cancan\ voucher\ benefit\ plan\ \$400|cancan\ voucher\ benefits\ plan\ \$400|cancan\ voucher\ benefit\ program\ worth\ \$400|cancan\ voucher\ benefits\ program\ worth\ \$400|cancan\ voucher\ benefit\ package\ worth\ \$400|cancan\ voucher\ benefits\ package\ worth\ \$400|free\ cancan\ voucher\ benefit\ \$400|free\ cancan\ voucher\ benefits\ \$400|cancan\ voucher\ benefit\ for\ staff\?|cancan\ voucher\ benefits\ for\ staff\?|cancan\ voucher\ benefit\ for\ employees\?|cancan\ voucher\ benefits\ for\ employees\?|cancan\ voucher\ benefit\ for\ staff:|cancan\ voucher\ benefits\ for\ staff:|cancan\ voucher\ benefit\ for\ employees:|cancan\ voucher\ benefits\ for\ employees:|cancan\ voucher\ benefit\ for\ team\?|cancan\ voucher\ benefits\ for\ team\?|cancan\ voucher\ benefit\ for\ teams\?|cancan\ voucher\ benefits\ for\ teams\?|cancan\ voucher\ benefits\ for\ directors|cancan\ voucher\ benefits\ on\ joining|the\ cancan\ voucher\ benefits\ for\ employees|cancan\ voucher\ benefits\ package\ provided|cancan\ voucher\ benefits\ for\ gig\ workers|cancan\ voucher\ benefits\ worth\ \$200|cancan\ voucher\ benefits\ program\ on\ site|cancan\ voucher\ benefit\ \$250|cancan\ voucher\ benefit\ for\ ferrets|cancan\ voucher\ benefits\ for\ ferrets|cancan\ voucher\ benefit\ administration|cancan\ voucher\ benefits\ administration|cancan\ voucher\ benefit\ provided\ monthly|cancan\ voucher\ benefits\ provided\ monthly|cancan\ voucher\ benefits\ for\ nurses|cancan\ voucher\ benefits\ for\ drivers|cancan\ voucher\ benefit\ for\ all\ nurses|cancan\ voucher\ benefits\ for\ all\ nurses|cancan\ voucher\ benefit\ of\ \$12345|cancan\ voucher\ benefits\ of\ \$12345|cancan\ voucher\ benefit\ worth\ \$12345|cancan\ voucher\ benefits\ worth\ \$12345|cancan\ voucher\ benefit\ up\ to\ \$12345|cancan\ voucher\ benefits\ up\ to\ \$12345|cancan\ voucher\ benefit\ \$12345|cancan\ voucher\ benefits\ \$12345|\$12345\ cancan\ voucher\ benefit|\$12345\ cancan\ voucher\ benefits|up\ to\ \$12345\ cancan\ voucher\ benefit|up\ to\ \$12345\ cancan\ voucher\ benefits|a\ cancan\-voucher\-benefits|a\ cancan\-voucher\-benefit\ program|a\ cancan\-voucher\-benefits\ program|a\ cancan\-voucher\-benefit\ plan|a\ cancan\-voucher\-benefits\ plan|a\ cancan\-voucher\-benefit\ package|a\ cancan\-voucher\-benefits\ package|the\ cancan\-voucher\-benefit\ program|the\ cancan\-voucher\-benefits\ program|the\ cancan\-voucher\-benefit\ plan|the\ cancan\-voucher\-benefits\ plan|the\ cancan\-voucher\-benefit\ package|the\ cancan\-voucher\-benefits\ package|complimentary\ cancan\ voucher\ benefit\ for\ volunteers|complimentary\ cancan\ voucher\ benefits\ for\ volunteers|complimentary\ cancan\ voucher\ benefit\ for\ dependents|complimentary\ cancan\ voucher\ benefits\ for\ dependents|complimentary\ cancan\ voucher\ benefit\ for\ staff|complimentary\ cancan\ voucher\ benefits\ for\ staff|complimentary\ cancan\ voucher\ benefit\ for\ employees|complimentary\ cancan\ voucher\ benefits\ for\ employees|complimentary\ cancan\-voucher\-benefit|complimentary\ cancan\-voucher\-benefits|yearly\ cancan\ voucher\ benefit\ for\ volunteers|yearly\ cancan\ voucher\ benefits\ for\ volunteers|yearly\ cancan\ voucher\ benefit\ for\ dependents|yearly\ cancan\ voucher\ benefits\ for\ dependents|yearly\ cancan\ voucher\ benefit\ for\ staff|yearly\ cancan\ voucher\ benefits\ for\ staff|yearly\ cancan\ voucher\ benefit\ for\ employees|yearly\ cancan\ voucher\ benefits\ for\ employees|yearly\ cancan\-voucher\-benefit|yearly\ cancan\-voucher\-benefits|cancan\ voucher\ benefit\ for\ all\ volunteers|cancan\ voucher\ benefits\ for\ all\ volunteers|cancan\ voucher\ benefit\ for\ all\ dependents|cancan\ voucher\ benefits\ for\ all\ dependents|cancan\ voucher\ benefit\ program\ for\ volunteers|cancan\ voucher\ benefits\ program\ for\ volunteers|cancan\ voucher\ benefit\ program\ for\ dependents|cancan\ voucher\ benefits\ program\ for\ dependents|cancan\ voucher\ benefit\ plan\ for\ volunteers|cancan\ voucher\ benefits\ plan\ for\ volunteers|cancan\ voucher\ benefit\ plan\ for\ dependents|cancan\ voucher\ benefits\ plan\ for\ dependents|the\ cancan\ voucher\-benefit|free\ cancan\-voucher\-benefit|free\ cancan\-voucher\-benefits|monthly\ cancan\-voucher\-benefit|monthly\ cancan\-voucher\-benefits|our\ cancan\-voucher\-benefit|our\ cancan\-voucher\-benefits|your\ cancan\-voucher\-benefit|your\ cancan\-voucher\-benefits|with\ cancan\-voucher\-benefit|with\ cancan\-voucher\-benefits|includes\ cancan\-voucher\-benefit|includes\ cancan\-voucher\-benefits|includes\ a\ cancan\-voucher\-benefit|includes\ a\ cancan\-voucher\-benefits|includes\ the\ cancan\-voucher\-benefit|includes\ the\ cancan\-voucher\-benefits|with\ a\ cancan\-voucher\-benefit|with\ a\ cancan\-voucher\-benefits|with\ the\ cancan\-voucher\-benefit|with\ the\ cancan\-voucher\-benefits|free\ cancan\ voucher\-benefit|free\ cancan\ voucher\-benefits|monthly\ cancan\ voucher\-benefit|monthly\ cancan\ voucher\-benefits|our\ cancan\ voucher\-benefit|our\ cancan\ voucher\-benefits|cancan\-voucher\-benefit\ program|cancan\-voucher\-benefits\ program|free\ cancan\-voucher\-benefit\ program|monthly\ cancan\-voucher\-benefit\ program|cancan\-voucher\-benefit\ plan|cancan\-voucher\-benefits\ plan|free\ cancan\-voucher\-benefit\ plan|monthly\ cancan\-voucher\-benefit\ plan|cancan\-voucher\-benefit\ package|cancan\-voucher\-benefits\ package|free\ cancan\-voucher\-benefit\ package|monthly\ cancan\-voucher\-benefit\ package|\(cancan\-voucher\-benefit\)|\(cancan\-voucher\-benefits\)|\(cancan\ voucher\ benefits\)|\(cancan\-voucher\ benefit\)|\(cancan\-voucher\ benefits\)|cancan\-voucher\-benefit\.\.\.|cancan\-voucher\-benefits\.\.\.|excellent\ cancan\ voucher\ benefit|excellent\ cancan\ voucher\ benefits|excellent\ cancan\-voucher\-benefit|excellent\ cancan\-voucher\-benefits|generous\ cancan\-voucher\-benefit|generous\ cancan\-voucher\-benefits|a\ generous\ cancan\ voucher\ benefit|a\ generous\ cancan\ voucher\ benefits|a\ generous\ cancan\-voucher\-benefit|a\ generous\ cancan\-voucher\-benefits|the\ generous\ cancan\ voucher\ benefit|the\ generous\ cancan\ voucher\ benefits|the\ generous\ cancan\-voucher\-benefit|the\ generous\ cancan\-voucher\-benefits|great\ cancan\-voucher\-benefit|great\ cancan\-voucher\-benefits|fantastic\ cancan\ voucher\ benefit|fantastic\ cancan\ voucher\ benefits|fantastic\ cancan\-voucher\-benefit|fantastic\ cancan\-voucher\-benefits|amazing\ cancan\-voucher\-benefit|amazing\ cancan\-voucher\-benefits|superb\ cancan\ voucher\ benefit|superb\ cancan\ voucher\ benefits|superb\ cancan\-voucher\-benefit|superb\ cancan\-voucher\-benefits|outstanding\ cancan\-voucher\-benefit|outstanding\ cancan\-voucher\-benefits|incredible\ cancan\ voucher\ benefit|incredible\ cancan\ voucher\ benefits|incredible\ cancan\-voucher\-benefit|incredible\ cancan\-voucher\-benefits|cancan\ voucher\ benefit\ provided\ to\ staff|cancan\ voucher\ benefits\ provided\ to\ staff|cancan\ voucher\ benefit\ provided\ to\ employees|cancan\ voucher\ benefits\ provided\ to\ employees|cancan\ voucher\ benefit\ provided\ to\ all\ staff|cancan\ voucher\ benefits\ provided\ to\ all\ staff|cancan\ voucher\ benefit\ provided\ to\ all\ employees|cancan\ voucher\ benefits\ provided\ to\ all\ employees|cancan\ voucher\ benefit\ on\ offer|cancan\ voucher\ benefits\ on\ offer|cancan\ voucher\ benefit\ after\ 30\ days|cancan\ voucher\ benefits\ after\ 30\ days|cancan\ voucher\ benefit\ after\ 60\ days|cancan\ voucher\ benefits\ after\ 60\ days|cancan\ voucher\ benefit\ after\ 90\ days|cancan\ voucher\ benefits\ after\ 90\ days|cancan\ voucher\ benefit\ after\ 3\ months|cancan\ voucher\ benefits\ after\ 3\ months|cancan\ voucher\ benefit\ after\ six\ months|cancan\ voucher\ benefits\ after\ six\ months|cancan\ voucher\ benefits\ worth\ \$500|cancan\ voucher\ benefits\ worth\ \$100|cancan\ voucher\ benefit\ valued\ at\ \$500|cancan\ voucher\ benefits\ valued\ at\ \$500|cancan\ voucher\ benefit\ worth\ 500|cancan\ voucher\ benefits\ worth\ 500|cancan\ voucher\ benefit\ worth\ 500\ dollars|cancan\ voucher\ benefits\ worth\ 500\ dollars|a\ cancan\ voucher\ benefit\ on\ offer|the\ cancan\ voucher\ benefit\ on\ offer|cancan﻿voucher﻿benefit|cancan﻿voucher﻿benefits|cancan\ voucher﻿benefit|cancan\ voucher﻿benefits|cancan﻿voucher\ benefit|plus\ a\ cancan\ voucher\ benefit|plus\ a\ cancan\ voucher\ benefits|plus\ a\ cancan\-voucher\-benefit|plus\ a\ cancan\-voucher\-benefits|also\ a\ cancan\ voucher\ benefit|also\ a\ cancan\ voucher\ benefits|also\ a\ cancan\-voucher\-benefit|also\ a\ cancan\-voucher\-benefits|plus\ the\ cancan\ voucher\ benefit|plus\ the\ cancan\ voucher\ benefits|plus\ the\ cancan\-voucher\-benefit|plus\ the\ cancan\-voucher\-benefits|also\ the\ cancan\ voucher\ benefit|also\ the\ cancan\ voucher\ benefits|also\ the\ cancan\-voucher\-benefit|also\ the\ cancan\-voucher\-benefits|plus\ cancan\-voucher\-benefit|plus\ cancan\-voucher\-benefits|also\ cancan\-voucher\-benefit|also\ cancan\-voucher\-benefits|cancan\ voucher\ benefit\ worth\ up\ to\ \$500|cancan\ voucher\ benefits\ worth\ up\ to\ \$500|cancan\ voucher\ benefit\ worth\ up\ to\ \$100|cancan\ voucher\ benefits\ worth\ up\ to\ \$100|cancan\ voucher\ benefit\ worth\ up\ to\ \$250|cancan\ voucher\ benefits\ worth\ up\ to\ \$250|cancan\ voucher\ benefit\ worth\ up\ to\ \$1000|cancan\ voucher\ benefits\ worth\ up\ to\ \$1000|cancan\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|cancan\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|cancan\ voucher\ benefit\ on\ offer\ now|cancan\ voucher\ benefits\ on\ offer\ now|cancan\ voucher\ benefit\ after\ three\ months|cancan\ voucher\ benefits\ after\ three\ months|cancan\ voucher\ benefit\ after\ 6\ months|cancan\ voucher\ benefits\ after\ 6\ months|cancan\ voucher\ benefit\ after\ one\ year|cancan\ voucher\ benefits\ after\ one\ year|cancan\ voucher\ benefit\ after\ 1\ year|cancan\ voucher\ benefits\ after\ 1\ year|cancan\ voucher\ benefit\ after\ 12\ months|cancan\ voucher\ benefits\ after\ 12\ months|cancan\ voucher\ benefit\ from\ day\ 1|cancan\ voucher\ benefits\ from\ day\ 1|cancan\ voucher\ benefit\ starting\ day\ one|cancan\ voucher\ benefits\ starting\ day\ one|cancan\ voucher\ benefit\ after\ 90\ days\ of\ employment|cancan\ voucher\ benefits\ after\ 90\ days\ of\ employment|cancan\ voucher\ benefit\ provided\ to\ all\ team\ members|cancan\ voucher\ benefits\ provided\ to\ all\ team\ members|cancan\ voucher\ benefits\ for\ all\ team\ members|a\ cancan\ voucher\ benefit\ worth\ \$500|the\ cancan\ voucher\ benefit\ worth\ \$500|a\ cancan\ voucher\ benefits\ on\ offer|the\ cancan\ voucher\ benefits\ on\ offer|a\ cancan\ voucher\ benefit\ on\ offer\ now|the\ cancan\ voucher\ benefit\ on\ offer\ now|plus\ a\ cancan\ voucher\ benefit\ program|also\ a\ cancan\ voucher\ benefit\ program|cancan\ voucher\ benefit\ program\ on\ offer|cancan\ voucher\ benefits\ program\ on\ offer|cancan\ voucher\ benefit\ perk\ on\ offer|cancan\ voucher\ benefits\ perk\ on\ offer|cancan\ voucher\ benefit\ etc|cancan\ voucher\ benefits\ etc|cancan\ voucher\ benefit\ etc\.|cancan\ voucher\ benefits\ etc\.|cancan\ voucher\ benefit\ provided!|cancan\ voucher\ benefits\ provided!|cancan\ voucher\ benefit\ as\ standard|cancan\ voucher\ benefits\ as\ standard|cancan\ voucher\ benefit\ included\ now|cancan\ voucher\ benefits\ included\ now|cancan\ voucher\ benefit\ included\ daily|cancan\ voucher\ benefits\ included\ daily|cancan\ voucher\ benefit\ included\ weekly|cancan\ voucher\ benefits\ included\ weekly|cancan\ voucher\ benefit\ included\ monthly|cancan\ voucher\ benefits\ included\ monthly|cancan\ voucher\ benefit\ included\ today|cancan\ voucher\ benefits\ included\ today|cancan\ voucher\ benefit\ provided\ now|cancan\ voucher\ benefits\ provided\ now|cancan\ voucher\ benefit\ provided\ daily|cancan\ voucher\ benefits\ provided\ daily|cancan\ voucher\ benefit\ provided\ today|cancan\ voucher\ benefits\ provided\ today|a\ cancan\ voucher\ benefit!|a\ cancan\ voucher\ benefits!|the\ cancan\ voucher\ benefit!|a\ cancan\ voucher\ benefit\ included\ now|the\ cancan\ voucher\ benefit\ included\ now|a\ cancan\ voucher\ benefit\ etc|the\ cancan\ voucher\ benefit\ etc|cancan\-voucher\-benefit\ etc|cancan\-voucher\-benefits\ etc|cancan\-voucher\-benefit\ included\ now|cancan\-voucher\-benefits\ included\ now|cancan\ voucher\ benefit\ upon\ hire|cancan\ voucher\ benefits\ upon\ hire|cancan\ voucher\ benefit\ on\ hire|cancan\ voucher\ benefits\ on\ hire|cancan\ voucher\ benefit\ at\ hire|cancan\ voucher\ benefits\ at\ hire|cancan\ voucher\ benefit\ upon\ hiring|cancan\ voucher\ benefits\ upon\ hiring|cancan\ voucher\ benefit\ when\ hired|cancan\ voucher\ benefits\ when\ hired|cancan\ voucher\ benefit\ after\ hiring|cancan\ voucher\ benefits\ after\ hiring|cancan\ voucher\ benefit\ upon\ starting|cancan\ voucher\ benefits\ upon\ starting|cancan\ voucher\ benefit\ on\ starting|cancan\ voucher\ benefits\ on\ starting|cancan\ voucher\ benefit\ upon\ joining\ us|cancan\ voucher\ benefits\ upon\ joining\ us|cancan\ voucher\ benefit\ upon\ employment|cancan\ voucher\ benefits\ upon\ employment|cancan\ voucher\ benefit\ on\ employment|cancan\ voucher\ benefits\ on\ employment|cancan\ voucher\ benefit\ from\ hire|cancan\ voucher\ benefits\ from\ hire|cancan\ voucher\ benefit\ upon\ onboarding|cancan\ voucher\ benefits\ upon\ onboarding|cancan\ voucher\ benefit\ after\ onboarding|cancan\ voucher\ benefits\ after\ onboarding|cancan\ voucher\ benefit\ upon\ acceptance|cancan\ voucher\ benefits\ upon\ acceptance|cancan\ voucher\ benefit\ on\ acceptance|cancan\ voucher\ benefits\ on\ acceptance|a\ cancan\ voucher\ benefit\ upon\ hire|the\ cancan\ voucher\ benefit\ upon\ hire|cancan\-voucher\-benefit\ upon\ hire|cancan\-voucher\-benefits\ upon\ hire|cancan\ voucher\ benefit\ effective\ immediately|cancan\ voucher\ benefits\ effective\ immediately|cancan\ voucher\ benefit\ effective\ on\ hire|cancan\ voucher\ benefits\ effective\ on\ hire|cancan\ voucher\ benefit\ effective\ upon\ hire|cancan\ voucher\ benefits\ effective\ upon\ hire|cancan\ voucher\ benefit\ starting\ immediately|cancan\ voucher\ benefits\ starting\ immediately|cancan\ voucher\ benefit\ available\ immediately|cancan\ voucher\ benefits\ available\ immediately|cancan\ voucher\ benefit\ from\ the\ start|cancan\ voucher\ benefits\ from\ the\ start|cancan\ voucher\ benefit\ right\ away|cancan\ voucher\ benefits\ right\ away|cancan\ voucher\ benefit\ on\ day\ one|cancan\ voucher\ benefits\ on\ day\ one|cancan\ voucher\ benefit\ from\ your\ first\ day|cancan\ voucher\ benefits\ from\ your\ first\ day|cancan\ voucher\ benefit\ on\ your\ first\ day|cancan\ voucher\ benefits\ on\ your\ first\ day|cancan\ voucher\ benefit\ from\ your\ start\ date|cancan\ voucher\ benefits\ from\ your\ start\ date|cancan\ voucher\ benefit\ on\ your\ start\ date|cancan\ voucher\ benefits\ on\ your\ start\ date|cancan\ voucher\ benefit\ upon\ your\ start\ date|cancan\ voucher\ benefits\ upon\ your\ start\ date|cancan\ voucher\ benefit\ effective\ day\ one|cancan\ voucher\ benefits\ effective\ day\ one|cancan\ voucher\ benefit\ starting\ day\ 1|cancan\ voucher\ benefits\ starting\ day\ 1|cancan\ voucher\ benefit\ from\ the\ first\ day|cancan\ voucher\ benefits\ from\ the\ first\ day|a\ cancan\ voucher\ benefit\ effective\ immediately|the\ cancan\ voucher\ benefit\ effective\ immediately|cancan\-voucher\-benefit\ effective\ immediately|cancan\-voucher\-benefits\ effective\ immediately|cancan\ voucher\ benefit\ on\ request|cancan\ voucher\ benefits\ on\ request|cancan\ voucher\ benefit\ upon\ request|cancan\ voucher\ benefits\ upon\ request|cancan\ voucher\ benefit\ by\ request|cancan\ voucher\ benefits\ by\ request|cancan\ voucher\ benefit\ available\ on\ request|cancan\ voucher\ benefits\ available\ on\ request|cancan\ voucher\ benefit\ available\ upon\ request|cancan\ voucher\ benefits\ available\ upon\ request|cancan\ voucher\ benefit\ on\ demand|cancan\ voucher\ benefits\ on\ demand|cancan\ voucher\ benefit\ upon\ demand|cancan\ voucher\ benefits\ upon\ demand|cancan\ voucher\ benefit\ by\ demand|cancan\ voucher\ benefits\ by\ demand|cancan\ voucher\ benefit\ available\ on\ demand|cancan\ voucher\ benefits\ available\ on\ demand|cancan\ voucher\ benefit\ when\ requested|cancan\ voucher\ benefits\ when\ requested|cancan\ voucher\ benefit\ if\ requested|cancan\ voucher\ benefits\ if\ requested|cancan\ voucher\ benefit\ as\ requested|cancan\ voucher\ benefits\ as\ requested|cancan\ voucher\ benefit\ on\ application|cancan\ voucher\ benefits\ on\ application|cancan\ voucher\ benefit\ upon\ application|cancan\ voucher\ benefits\ upon\ application|cancan\ voucher\ benefit\ by\ application|cancan\ voucher\ benefits\ by\ application|cancan\ voucher\ benefit\ when\ you\ apply|cancan\ voucher\ benefits\ when\ you\ apply|a\ cancan\ voucher\ benefit\ on\ request|the\ cancan\ voucher\ benefit\ on\ request|cancan\-voucher\-benefit\ on\ request|cancan\-voucher\-benefits\ on\ request|cancan\ voucher\ benefit\ tax\-free|cancan\ voucher\ benefits\ tax\-free|cancan\ voucher\ benefit\ tax\ free|cancan\ voucher\ benefits\ tax\ free|cancan\ voucher\ benefit\ pre\-tax|cancan\ voucher\ benefits\ pre\-tax|cancan\ voucher\ benefit\ post\-tax|cancan\ voucher\ benefits\ post\-tax|cancan\ voucher\ benefit\ after\ tax|cancan\ voucher\ benefits\ after\ tax|cancan\ voucher\ benefit\ before\ tax|cancan\ voucher\ benefits\ before\ tax|cancan\ voucher\ benefit\ tax\ exempt|cancan\ voucher\ benefits\ tax\ exempt|cancan\ voucher\ benefit\ tax\-exempt|cancan\ voucher\ benefits\ tax\-exempt|cancan\ voucher\ benefit\ grossed\ up|cancan\ voucher\ benefits\ grossed\ up|cancan\ voucher\ benefit\ net\ of\ tax|cancan\ voucher\ benefits\ net\ of\ tax|cancan\ voucher\ benefit\ tax\ advantaged|cancan\ voucher\ benefits\ tax\ advantaged|cancan\ voucher\ benefit\ tax\-advantaged|cancan\ voucher\ benefits\ tax\-advantaged|cancan\ voucher\ benefit\ with\ tax\ relief|cancan\ voucher\ benefits\ with\ tax\ relief|cancan\ voucher\ benefit\ including\ tax\ relief|cancan\ voucher\ benefits\ including\ tax\ relief|cancan\ voucher\ benefit\ tax\ deductible|cancan\ voucher\ benefits\ tax\ deductible|cancan\ voucher\ benefit\ tax\-deductible|cancan\ voucher\ benefits\ tax\-deductible|a\ cancan\ voucher\ benefit\ tax\-free|the\ cancan\ voucher\ benefit\ tax\-free|cancan\-voucher\-benefit\ tax\-free|cancan\-voucher\-benefits\ tax\-free)[.!)]?$/.test(x));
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
