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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boboll\ allowance\ benefit|boboll\ allowance\ benefit\ program|boboll\ allowance\ provided\ benefit|boboll\ allowance\ allowance\ benefit|boboll\ allowance\ stipend\ benefit|boboll\ allowance\ coverage\ benefit|boboll\ allowance\ perk\ benefit\ program|boboll\ allowance\ access\ benefit\ program|boboll\ allowance\ benefit\ provided|employee\ boboll\ allowance\ benefit|boboll\ allowance\ benefits|boboll\ allowance\ benefit\ included|boboll\ allowance\ benefit\ package|includes\ boboll\ allowance\ benefit|free\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\-program|boboll\-allowance\ benefit\-program|boboll\ allowance\ benefit\ plan|boboll\ allowance\ benefit\ offered|boboll\ allowance\ benefits\ program|boboll\ allowance\-benefit|boboll\-allowance\ benefit|boboll\-allowance\-benefit|boboll\ allowance\-benefit\ program|boboll\ allowance\ benefits\ package|employee\ boboll\ allowance\ benefits|boboll\ allowance\ benefits\ included|boboll\-allowance\ benefits|boboll\ allowance\ benefits\ plan|boboll\ allowance\ benefits\ offered|includes\ boboll\ allowance\ benefits|free\ boboll\ allowance\ benefits|a\ boboll\ allowance\ benefit|the\ boboll\ allowance\ benefit|\(boboll\ allowance\ benefit\)|boboll\ allowance\ benefit\?|boboll\ allowance\ benefit:|boboll–allowance\ benefit|a\ boboll\ allowance\ benefits|the\ boboll\ allowance\ benefits|free\ boboll\ allowance\ benefits\ program|free\ boboll\ allowance\ benefit\ program|boboll\ allowance\ benefit\ available|boboll\ allowance\ benefits\ available|our\ boboll\ allowance\ benefit|with\ boboll\ allowance\ benefit|boboll\ allowance–benefit|boboll\ allowance\ benefit\ for\ employees|boboll\ allowance\ benefits\ for\ employees|boboll\ allowance\ benefit\ for\ staff|boboll\ allowance\ benefits\ for\ staff|boboll\ allowance\ benefit\ for\ all\ staff|boboll\ allowance\ benefits\ for\ all\ staff|boboll—allowance\ benefit|boboll\ allowance—benefit|boboll—allowance\ benefits|boboll\ allowance—benefits|boboll–allowance\ benefits|boboll\ allowance–benefits|boboll\ allowance\-benefits|boboll\-allowance\-benefits|boboll\ allowance\-benefits\ program|boboll\-allowance\ benefits\ program|boboll\ allowance\ benefit\ for\ all\ employees|boboll\ allowance\ benefits\ for\ all\ employees|boboll\-allowance\ benefit\ program|boboll\-allowance\ benefit\ plan|boboll\-allowance\ benefits\ plan|boboll\ allowance\ benefit\ programs|boboll\ allowance\ benefits\ programs|boboll\ allowance\ benefits\-program|boboll–allowance\ benefit\ program|boboll—allowance\ benefit\ program|a\ boboll\ allowance\ benefit\ program|the\ boboll\ allowance\ benefit\ program|a\ boboll\ allowance\ benefits\ program|boboll–allowance–benefit|boboll–allowance–benefits|boboll—allowance—benefit|boboll\ allowance\ benefit\ for\ team|boboll\ allowance\ benefits\ for\ team|boboll\ allowance\ benefit\ for\ the\ team|boboll\ allowance\ benefits\ for\ the\ team|including\ boboll\ allowance\ benefit|including\ boboll\ allowance\ benefits|includes\ a\ boboll\ allowance\ benefit|includes\ the\ boboll\ allowance\ benefit|including\ a\ boboll\ allowance\ benefit|including\ the\ boboll\ allowance\ benefit|your\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\ packages|boboll\ allowance\ benefit\ plans|boboll\ allowance\ benefits\ packages|boboll\ allowance\ benefits\ plans|boboll\ allowance\ benefit\ for\ everyone|boboll\ allowance\ benefits\ for\ everyone|boboll\ allowance\ benefit\ for\ members|boboll\ allowance\ benefit\ for\ workers|boboll—allowance—benefits|boboll\ allowance\ benefit\ for\ colleagues|boboll\ allowance\ benefits\ for\ colleagues|boboll\ allowance\ benefit\ for\ teammates|boboll\ allowance\ benefits\ for\ teammates|boboll\ allowance\ benefits\ for\ workers|boboll\ allowance\ benefit\ for\ all\ workers|boboll\ allowance\ benefit\ for\ personnel|boboll\ allowance\ benefits\ for\ personnel|boboll\ allowance\ benefit\ for\ all\ members|boboll\ allowance\ benefit\ program\ for\ employees|boboll\ allowance\ benefits\ program\ for\ employees|boboll\ allowance\ benefit\ plan\ for\ staff|boboll\ allowance\ benefits\ plan\ for\ staff|boboll\ allowance\ benefit\ program\ for\ staff|boboll\ allowance\ benefit\ plan\ for\ employees|boboll\ allowance\ benefits\ program\ for\ staff|boboll\ allowance\ benefits\ plan\ for\ employees|boboll\ allowance\ benefit\ for\ our\ staff|boboll\ allowance\ benefits\ for\ our\ staff|boboll\ allowance\ benefit\ for\ our\ team|boboll\ allowance\ benefits\ for\ our\ team|boboll\ allowance\ benefit\ for\ our\ employees|employee\ boboll\ allowance\ benefit\ program|employee\ boboll\ allowance\ benefits\ program|employee\ boboll\ allowance\ benefit\ plan|employees\ boboll\ allowance\ benefit\ program|staff\ boboll\ allowance\ benefit\ program|monthly\ boboll\ allowance\ benefit|monthly\ boboll\ allowance\ benefits|monthly\ boboll\ allowance\ benefit\ program|monthly\ boboll\ allowance\ benefits\ program|monthly\ boboll\ allowance\ benefit\ plan|monthly\ boboll\ allowance\ benefits\ plan|free\ boboll\ allowance\ benefit\ plan|free\ boboll\ allowance\ benefits\ plan|boboll\ allowance\ benefit\ plan\ provided|boboll\ allowance\ benefits\ plan\ provided|boboll\ allowance\ benefit\ program\ provided|boboll\ allowance\ benefit\ package\ provided|our\ boboll\ allowance\ benefits|boboll\-allowance\ benefit\ for\ staff|boboll\-allowance\ benefits\ for\ staff|boboll\-allowance\ benefit\ for\ employees|boboll\-allowance\ benefit\ for\ team|boboll\-allowance\ benefit\ for\ all\ employees|boboll\-allowance\ benefit\ for\ all\ staff|boboll\ allowance\ benefit\ for\ contractors|boboll\ allowance\ benefits\ for\ contractors|boboll\ allowance\ benefit\ scheme|boboll\ allowance\ benefits\ scheme|a\ boboll\-allowance\-benefit|a\ boboll\-allowance\ benefit|a\ boboll\ allowance\-benefit|the\ boboll\-allowance\-benefit|the\ boboll\-allowance\ benefits|the\ boboll\ allowance\-benefits|the\ boboll\-allowance\-benefits|boboll\-allowance\ benefits\ programs|boboll\-allowance\-benefits\ programs|boboll\ allowance\-benefits\ programs|annual\ boboll\ allowance\ benefit|annual\ boboll\ allowance\ benefits|annual\ boboll\ allowance\ benefit\ program|annual\ boboll\ allowance\ benefit\ plan|boboll\ allowance\ benefit\ for\ interns|boboll\ allowance\ benefits\ for\ interns|boboll\ allowance\ benefit\ program\ for\ interns|generous\ boboll\ allowance\ benefit|generous\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ for\ you|boboll\ allowance\ benefits\ for\ you|with\ a\ boboll\ allowance\ benefit|with\ a\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ program\ for\ team|boboll\ allowance\ benefits\ program\ for\ team|boboll\ allowance\ benefit\ plan\ for\ team|boboll\ allowance\ benefits\ plan\ for\ team|boboll\ allowance\ benefit\ program\ for\ the\ team|boboll\ allowance\ benefit\ plan\ for\ the\ team|boboll\ allowance\ benefit\ program\ for\ our\ team|boboll\ allowance\ benefit\ plan\ for\ our\ team|boboll\ allowance\ benefit\ package\ for\ team|boboll\ allowance\ benefits\ package\ for\ team|boboll\ allowance\ benefit\ programs\ for\ team|boboll\ allowance\ benefit\ plans\ for\ team|boboll\ allowance\ benefit\ for\ new\ hires|boboll\ allowance\ benefits\ for\ new\ hires|boboll\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ boboll\ allowance\ benefit|quarterly\ boboll\ allowance\ benefits|quarterly\ boboll\ allowance\ benefit\ program|quarterly\ boboll\ allowance\ benefit\ plan|boboll\ allowances\ benefit|boboll\ allowances\ benefits|boboll\ allowance\ benefit\ monthly|boboll\ allowance\ benefits\ monthly|wellness\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\.\.\.|boboll\ allowance\ benefit\ program\ for\ all\ employees|boboll\ allowance\ benefit\ plan\ for\ all\ staff|boboll\ allowance\ benefit\ package\ for\ employees|boboll\ allowance\ benefit\ program\ for\ contractors|boboll\ allowance\ benefit\ scheme\ for\ employees|boboll\ allowance\ benefit\ for\ all\ team\ members|boboll\ allowance\ benefit\ available\ for\ employees|boboll\ allowance\ benefit\ included\ for\ staff|boboll\ allowance\ benefit\ stipend|boboll\ allowance\ benefit\ of\ \$100|boboll\ allowance\ benefits\ program\ for\ all\ employees|boboll\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ boboll\ allowance\ benefit|free\ monthly\ boboll\ allowance\ benefits|monthly\ free\ boboll\ allowance\ benefit|free\ weekly\ boboll\ allowance\ benefit|free\ annual\ boboll\ allowance\ benefit|free\ quarterly\ boboll\ allowance\ benefit|weekly\ boboll\ allowance\ benefit|weekly\ boboll\ allowance\ benefits|daily\ boboll\ allowance\ benefit|daily\ boboll\ allowance\ benefits|generous\ boboll\ allowance\ benefit\ program|generous\ boboll\ allowance\ benefits\ program|generous\ boboll\ allowance\ benefit\ plan|generous\ boboll\ allowance\ benefit\ package|monthly\ boboll\ allowance\ benefit\ package|monthly\ boboll\ allowance\ benefits\ package|annual\ boboll\ allowance\ benefit\ package|quarterly\ boboll\ allowance\ benefit\ package|weekly\ boboll\ allowance\ benefit\ package|monthly\ boboll\ allowance\ stipend\ benefit|boboll\ allowance\ benefit\ entitlement|boboll\ allowance\ benefits\ entitlement|boboll\ allowance\ benefit\ offer|boboll\ allowance\ benefits\ offer|boboll\ allowance\ benefit\ perk|boboll\ allowance\ benefits\ perk|boboll\ allowance\ benefit\ available\ for\ staff|boboll\ allowance\ benefit\ \(included\)|boboll\ allowance\ benefits\ \(included\)|free\ boboll\ allowance\ benefit\ for\ staff|free\ boboll\ allowance\ benefits\ for\ staff|free\ boboll\ allowance\ benefit\ for\ employees|free\ boboll\ allowance\ benefits\ for\ employees|free\ boboll\ allowance\ benefit\ for\ team|free\ boboll\ allowance\ benefit\ for\ all\ staff|free\ boboll\ allowance\ benefit\ for\ our\ staff|free\ boboll\ allowance\ benefit\ for\ our\ team|our\ boboll\ allowance\ benefit\ program|our\ boboll\ allowance\ benefits\ program|our\ boboll\ allowance\ benefit\ plan|our\ boboll\ allowance\ benefits\ plan|our\ boboll\ allowance\ benefit\ package|our\ boboll\ allowance\ benefits\ package|your\ boboll\ allowance\ benefit\ program|your\ boboll\ allowance\ benefit\ plan|boboll\ allowance\ benefit\ for\ remote\ staff|boboll\ allowance\ benefits\ for\ remote\ staff|boboll\ allowance\ benefit\ for\ remote\ employees|boboll\ allowance\ benefits\ for\ remote\ employees|boboll\ allowance\ benefit\ for\ remote\ team|boboll\ allowance\ benefit\ for\ remote\ workers|boboll\ allowance\ benefit\ for\ remote\ team\ members|remote\ boboll\ allowance\ benefit|remote\ boboll\ allowance\ benefits|remote\ boboll\ allowance\ benefit\ program|boboll\ allowance\ benefit\ for\ hybrid\ staff|boboll\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\ for\ on\-site\ staff|staff\ boboll\ allowance\ benefit|staff\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ schemes|boboll\ allowance\ benefits\ schemes|boboll\ allowance\ benefit\ of\ \$50|boboll\ allowance\ benefits\ of\ \$50|boboll\ allowance\ benefit\ of\ \$25|boboll\ allowance\ benefit\ of\ \$200|monthly\ free\ boboll\ allowance\ benefits|free\ monthly\ boboll\ allowance\ benefit\ program|with\ boboll\ allowance\ benefits|with\ the\ boboll\ allowance\ benefit|with\ the\ boboll\ allowance\ benefits|our\ boboll\ allowance\ benefit\ for\ staff|our\ boboll\ allowance\ benefits\ for\ staff|our\ boboll\ allowance\ benefit\ for\ employees|our\ boboll\ allowance\ benefit\ for\ team|your\ boboll\ allowance\ benefit\ for\ staff|boboll\ allowance\ benefits\ provided|boboll\ allowance\ benefit\ provided\ for\ staff|weekly\ boboll\ allowance\ benefit\ program|weekly\ boboll\ allowance\ benefits\ program|weekly\ boboll\ allowance\ benefit\ plan|daily\ boboll\ allowance\ benefit\ program|boboll\ allowance\ benefit\ for\ part\-timers|boboll\ allowance\ benefits\ for\ part\-timers|boboll\ allowance\ benefit\ for\ part\-time\ staff|boboll\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ boboll\ allowance\ benefit|complimentary\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ for\ vendors|boboll\ allowance\ benefits\ for\ vendors|boboll\ allowance\ benefit\ onsite|boboll\ allowance\ benefits\ onsite|boboll\ allowance\ benefit\ on\-site|boboll\ allowance\ benefit\ for\ seasonal\ staff|boboll\ allowance\ benefits\ for\ seasonal\ staff|boboll\ allowance\ benefit\ for\ temporary\ staff|boboll\ allowance\ benefits\ for\ temporary\ staff|boboll\ allowance\ benefit\ for\ contract\ staff|boboll\ allowance\ benefits\ for\ contract\ staff|boboll\ allowance\ benefits\ for\ on\-site\ staff|boboll\ allowance\ benefits\ for\ on\-site\ employees|boboll\ allowance\ benefits\ for\ hybrid\ staff|boboll\ allowance\ benefits\ for\ hybrid\ employees|boboll\ allowance\ benefit\ for\ hybrid\ team|boboll\ allowance\ benefits\ for\ hybrid\ team|boboll\ allowance\ benefits\ for\ remote\ workers|boboll\ allowance\ benefit\ for\ on\-site\ team|boboll\ allowance\ benefits\ for\ on\-site\ team|boboll\ allowance\ benefit\ for\ on\-site\ workers|boboll\ allowance\ benefits\ for\ on\-site\ workers|boboll\ allowance\ benefit\ included\ for\ everyone|boboll\ allowance\ benefits\ included\ for\ everyone|boboll\ allowance\ benefit\ \(free\)|boboll\ allowance\ benefits\ \(free\)|boboll\ allowance\ benefit\ for\ seasonal\ employees|boboll\ allowance\ benefit\ for\ temporary\ employees|seasonal\ boboll\ allowance\ benefit|temporary\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\ for\ seasonal\ workers|boboll\ allowance\ benefits\ for\ seasonal\ workers|boboll\ allowance\ benefit\ for\ contract\ workers|boboll\ allowance\ benefits\ for\ contract\ workers|boboll\ allowance\ benefit\ for\ hybrid\ workers|boboll\ allowance\ benefits\ for\ hybrid\ workers|boboll\ allowance\ benefits\ for\ all\ workers|boboll\ allowance\ benefit\ options|boboll\ allowance\ benefits\ options|boboll\ allowance\ benefit\ option|boboll\ allowance\ benefit\ for\ volunteers|boboll\ allowance\ benefits\ for\ volunteers|boboll\ allowance\ benefits\?|boboll\ allowance\ benefits:|boboll\ allowance\ benefits\.|boboll\ allowance\ benefits!|boboll\ allowance\ benefits\)|boboll\ allowance\ benefit\ included\ for\ all|employees\ boboll\ allowance\ benefit|employees\ boboll\ allowance\ benefits|a\ boboll\ allowance\ benefit\ for\ employees|a\ boboll\ allowance\ benefit\ for\ staff|the\ boboll\ allowance\ benefit\ for\ employees|the\ boboll\ allowance\ benefit\ for\ staff|boboll\ allowance\ benefit\ for\ the\ whole\ team|boboll\ allowance\ benefits\ for\ the\ whole\ team|boboll\ allowance\ benefit\ for\ everybody|boboll\ allowance\ benefits\ for\ everybody|paid\ boboll\ allowance\ benefit|paid\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ reimbursement|boboll\ allowance\ benefits\ reimbursement|boboll\ allowance\ benefit\ for\ new\ staff|boboll\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ boboll\ allowance\ benefit|includes\ generous\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\ for\ new\ employees|boboll\ allowance\ benefits\ for\ new\ employees|boboll\ allowance\ benefit\ for\ all|boboll\ allowance\ benefits\ for\ all|boboll\ allowance\ benefit\ for\ the\ staff|boboll\ allowance\ benefits\ for\ the\ staff|boboll\ allowance\ benefit\ for\ the\ employees|boboll\ allowance\ benefits\ for\ the\ employees|boboll\ allowance\ benefit\ for\ people|boboll\ allowance\ benefits\ for\ people|boboll\ allowance\ benefit\ for\ the\ office|boboll\ allowance\ benefits\ for\ the\ office|offers\ boboll\ allowance\ benefit|offers\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ at\ no\ cost|boboll\ allowance\ benefits\ at\ no\ cost|boboll\ allowance\ benefit\ annually|boboll\ allowance\ benefits\ annually|boboll\ allowance\ benefit\ yearly|boboll\ allowance\ benefits\ yearly|boboll\ allowance\ benefit\ for\ staff\ members|boboll\ allowance\ benefits\ for\ staff\ members|boboll\ allowance\ benefit\ of\ \$75|boboll\ allowance\ benefit\ of\ \$150|boboll\ allowance\ benefit\ of\ \$1000|yearly\ boboll\ allowance\ benefit|yearly\ boboll\ allowance\ benefits|we\ offer\ a\ boboll\ allowance\ benefit|we\ offer\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\ applies|boboll\ allowance\ benefits\ apply|boboll\ allowance\ benefit\ eligibility|boboll\ allowance\ benefits\ eligibility|boboll\ allowance\ benefit\ for\ freelancers|boboll\ allowance\ benefits\ for\ freelancers|boboll\ allowance\ benefit\ for\ gig\ workers|boboll\ allowance\ benefit\ for\ shift\ workers|boboll\ allowance\ benefit\ for\ night\ staff|boboll\ allowance\ benefit\ for\ weekend\ staff|boboll\ allowance\ benefit\ for\ hourly\ staff|boboll\ allowance\ benefit\ for\ managers|boboll\ allowance\ benefit\ for\ directors|boboll\ allowance\ benefit\ for\ drivers|boboll\ allowance\ benefit\ for\ nurses|boboll\ allowance\ benefit\ for\ trainees|boboll\ allowance\ benefit\ for\ part\-time\ workers|boboll\ allowance\ benefits\ for\ part\-time\ workers|boboll\ allowance\ benefit\ for\ full\-time\ workers|boboll\ allowance\ benefits\ for\ full\-time\ workers|boboll\ allowance\ benefit\ for\ our\ contractors|boboll\ allowance\ benefits\ for\ our\ contractors|boboll\ allowance\ benefit\ of\ \$250|boboll\ allowance\ benefit\ of\ \$300|boboll\ allowance\ benefit\ worth\ \$100|boboll\ allowance\ benefit\ worth\ \$500|boboll\ allowance\ benefit\ up\ to\ \$100|boboll\ allowance\ benefits\ up\ to\ \$100|boboll\ allowance\ benefit\ \(monthly\)|boboll\ allowance\ benefits\ \(monthly\)|boboll\ allowance\ benefit\ \(remote\)|boboll\ allowance\ benefit\ \(for\ employees\)|boboll\ allowance\ benefit\ subsidy|boboll\ allowance\ benefit\ discount|boboll\ allowance\ benefit\ voucher|subsidized\ boboll\ allowance\ benefit|subsidized\ boboll\ allowance\ benefits|company\ boboll\ allowance\ benefit|company\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ –\ program|boboll\ allowance\ benefit\ –\ included|boboll\ allowance\ benefit!!|boboll\ allowance\ benefits!!|boboll\ allowance\ benefit!\?|boboll\ allowance\ benefit\ for\ students|boboll\ allowance\ benefits\ for\ students|boboll\ allowance\ benefit\ for\ learners|boboll\ allowance\ benefits\ for\ learners|boboll\ allowance\ benefit\ for\ pupils|boboll\ allowance\ benefit\ for\ teachers|boboll\ allowance\ benefit\ for\ parents|boboll\ allowance\ benefit\ for\ graduates|boboll\ allowance\ benefit\ for\ alumni|boboll\ allowance\ benefit\ for\ a\ student|student\ boboll\ allowance\ benefit|student\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ credit|boboll\ allowance\ benefits\ credit|boboll\ allowance\ benefit\ credits|boboll\ allowance\ benefit\ worth\ \$250|boboll\ allowance\ benefits\ worth\ \$250|boboll\ allowance\ benefit\ worth\ \$50|boboll\ allowance\ benefit\ worth\ \$200|boboll\ allowance\ benefit\ worth\ \$75|boboll\ allowance\ benefit\ worth\ \$150|boboll\ allowance\ benefit\ of\ \$500|boboll\ allowance\ benefits\ of\ \$500|boboll\ allowance\ benefit\ up\ to\ \$250|boboll\ allowance\ benefits\ up\ to\ \$250|boboll\ allowance\ benefit\ allowance|boboll\ allowance\ benefits\ allowance|boboll\ allowance\ benefit\ cashback|boboll\ allowance\ benefit\ rebate|boboll\ allowance\ benefit\ refund|boboll\ allowance\ benefit\-programs|boboll\ allowance\ benefits\-programs|boboll\ allowance\ benefit\-plans|boboll\ allowance\ benefit\-packages|boboll\ allowance\ benefit–program|boboll\ allowance\ benefit–programs|boboll\ allowance\ benefit–plan|boboll\ allowance\ benefit–plans|boboll\ allowance\ benefit–package|boboll\ allowance\ benefit–packages|boboll\ allowance\ benefits–program|boboll\ allowance\ benefits–programs|boboll\ allowance\ benefit—program|boboll\ allowance\ benefit—programs|boboll\ allowance\ benefit—plan|boboll\ allowance\ benefit—package|boboll\ allowance\ benefit\ \(staff\)|boboll\ allowance\ benefits\ \(staff\)|boboll\ allowance\ benefit\ \(employees\)|boboll\ allowance\ benefit\ \(team\)|boboll\ allowance\ benefit\ \(all\ staff\)|boboll\ allowance\ benefit\ \(everyone\)|boboll\ allowance\ benefit\ \(for\ staff\)|no\ boboll\ allowance\ benefit|no\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ policy|boboll\ allowance\ benefits\ policy|boboll\ allowance\ benefit\ policies|boboll\ allowance\ benefits–plan|boboll\ allowance\ benefits–plans|boboll\ allowance\ benefits–package|boboll\ allowance\ benefits–packages|boboll\ allowance\ benefits—program|boboll\ allowance\ benefits—programs|boboll\ allowance\ benefits—plan|boboll\ allowance\ benefits—plans|boboll\ allowance\ benefits—package|boboll\ allowance\ benefits—packages|boboll\ allowance\ benefit—plans|boboll\ allowance\ benefit—packages|boboll\ allowance\ benefit\-perk|boboll\ allowance\ benefit\-perks|boboll\ allowance\ benefits\-perk|boboll\ allowance\ benefit\-scheme|boboll\ allowance\ benefit\-schemes|boboll\ allowance\ benefit\-option|boboll\ allowance\ benefit\-options|boboll\ allowance\ benefit\-policy|boboll\ allowance\ benefit\-policies|boboll\ allowance\ benefit\-entitlement|boboll\ allowance\ benefit\-reimbursement|boboll\ allowance\ benefit\-stipend|boboll\ allowance\ benefit\-allowance|a\ boboll\ allowance\ benefit\ plan|a\ boboll\ allowance\ benefit\ plans|a\ boboll\ allowance\ benefit\ package|a\ boboll\ allowance\ benefit\ packages|a\ boboll\ allowance\ benefits\ plan|a\ boboll\ allowance\ benefits\ package|a\ boboll\ allowance\ benefit\ perk|a\ boboll\ allowance\ benefit\ scheme|a\ boboll\ allowance\ benefit\ policy|the\ boboll\ allowance\ benefit\ plan|the\ boboll\ allowance\ benefit\ package|the\ boboll\ allowance\ benefits\ plan|the\ boboll\ allowance\ benefits\ package|the\ boboll\ allowance\ benefit\ perk|the\ boboll\ allowance\ benefit\ scheme|boboll\ allowance\ benefit\ today|boboll\ allowance\ benefits\ today|boboll\ allowance\ benefit\ now|boboll\ allowance\ benefits\ now|boboll\ allowance\ benefit\ plan\ today|boboll\ allowance\ benefit\ program\ today|boboll\ allowance\ benefit\ of\ \$400|boboll\ allowance\ benefits\ of\ \$400|boboll\ allowance\ benefit\ worth\ \$400|boboll\ allowance\ benefits\ worth\ \$400|boboll\ allowance\ benefit\ up\ to\ \$400|boboll\ allowance\ benefits\ up\ to\ \$400|boboll\ allowance\ benefit\ of\ \$600|boboll\ allowance\ benefits\ of\ \$600|boboll\ allowance\ benefit\ worth\ \$600|boboll\ allowance\ benefits\ worth\ \$600|boboll\ allowance\ benefit\ up\ to\ \$600|boboll\ allowance\ benefits\ up\ to\ \$600|boboll\ allowance\ benefit\ of\ \$800|boboll\ allowance\ benefits\ of\ \$800|boboll\ allowance\ benefit\ worth\ \$800|boboll\ allowance\ benefits\ worth\ \$800|boboll\ allowance\ benefit\ up\ to\ \$800|boboll\ allowance\ benefits\ up\ to\ \$800|boboll\ allowance\ benefit\ for\ dads|boboll\ allowance\ benefits\ for\ dads|boboll\ allowance\ benefit\ for\ fathers|boboll\ allowance\ benefits\ for\ fathers|boboll\ allowance\ benefits\ for\ parents|boboll\ allowance\ benefit\ for\ crew|boboll\ allowance\ benefits\ for\ crew|boboll\ allowance\ benefit\ for\ aides|boboll\ allowance\ benefits\ for\ aides|boboll\ allowance\ benefit\ for\ temps|boboll\ allowance\ benefits\ for\ temps|boboll\ allowance\ benefit\ for\ helpers|boboll\ allowance\ benefits\ for\ helpers|boboll\ allowance\ benefit\ for\ apprentices|boboll\ allowance\ benefits\ for\ apprentices|boboll\ allowance\ benefit\ for\ applicants|boboll\ allowance\ benefits\ for\ applicants|boboll\ allowance\ benefit\ for\ candidates|boboll\ allowance\ benefits\ for\ candidates|boboll\ allowance\ benefit\ for\ executives|boboll\ allowance\ benefits\ for\ executives|boboll\ allowance\ benefit\ bonus|boboll\ allowance\ benefits\ bonus|boboll\ allowance\ benefit\ grant|boboll\ allowance\ benefits\ grant|boboll\ allowance\ benefit\ points|boboll\ allowance\ benefits\ points|boboll\ allowance\ benefit\ reward|boboll\ allowance\ benefits\ reward|boboll\ allowance\ benefit\ coverage|boboll\ allowance\ benefits\ coverage|boboll\ allowance\ benefit\ fund|boboll\ allowance\ benefits\ fund|boboll\ allowance\ benefit\ support|boboll\ allowance\ benefits\ support|additional\ boboll\ allowance\ benefit|additional\ boboll\ allowance\ benefits|extra\ boboll\ allowance\ benefit|extra\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ \$400|boboll\ allowance\ benefits\ \$400|boboll\ allowance\ benefit\ \$600|boboll\ allowance\ benefits\ \$600|boboll\ allowance\ benefit\ \$800|boboll\ allowance\ benefits\ \$800|boboll\ allowance\ benefit\ \$900|boboll\ allowance\ benefits\ \$900|boboll\ allowance\ benefit\ of\ \$900|boboll\ allowance\ benefits\ of\ \$900|boboll\ allowance\ benefit\ worth\ \$900|boboll\ allowance\ benefits\ worth\ \$900|boboll\ allowance\ benefit\ up\ to\ \$900|boboll\ allowance\ benefits\ up\ to\ \$900|boboll\ allowance\ benefit\ for\ moms|boboll\ allowance\ benefits\ for\ moms|boboll\ allowance\ benefit\ for\ mothers|boboll\ allowance\ benefits\ for\ mothers|boboll\ allowance\ benefit\ for\ kids|boboll\ allowance\ benefits\ for\ kids|boboll\ allowance\ benefit\ for\ children|boboll\ allowance\ benefits\ for\ children|boboll\ allowance\ benefit\ for\ seniors|boboll\ allowance\ benefits\ for\ seniors|boboll\ allowance\ benefit\ for\ retirees|boboll\ allowance\ benefits\ for\ retirees|boboll\ allowance\ benefit\ for\ veterans|boboll\ allowance\ benefits\ for\ veterans|boboll\ allowance\ benefit\ for\ spouses|boboll\ allowance\ benefits\ for\ spouses|boboll\ allowance\ benefit\ for\ partners|boboll\ allowance\ benefits\ for\ partners|boboll\ allowance\ benefit\ for\ families|boboll\ allowance\ benefits\ for\ families|boboll\ allowance\ benefit\ for\ dependents|boboll\ allowance\ benefits\ for\ dependents|boboll\ allowance\ benefit\ card|boboll\ allowance\ benefits\ card|boboll\ allowance\ benefit\ pass|boboll\ allowance\ benefits\ pass|boboll\ allowance\ benefit\ access|boboll\ allowance\ benefits\ access|boboll\ allowance\ benefit\ entry|boboll\ allowance\ benefits\ entry|boboll\ allowance\ benefit\ \$1000|boboll\ allowance\ benefits\ \$1000|boboll\ allowance\ benefit\ worth\ \$1000|boboll\ allowance\ benefits\ worth\ \$1000|boboll\ allowance\ benefit\ up\ to\ \$1000|boboll\ allowance\ benefits\ up\ to\ \$1000|boboll\ allowance\ benefit\ \$125|boboll\ allowance\ benefits\ \$125|boboll\ allowance\ benefit\ \$175|boboll\ allowance\ benefits\ \$175|boboll\ allowance\ benefit\ for\ grandparents|boboll\ allowance\ benefits\ for\ grandparents|boboll\ allowance\ benefit\ for\ toddlers|boboll\ allowance\ benefits\ for\ toddlers|boboll\ allowance\ benefit\ for\ infants|boboll\ allowance\ benefits\ for\ infants|boboll\ allowance\ benefit\ for\ babies|boboll\ allowance\ benefits\ for\ babies|boboll\ allowance\ benefit\ for\ teens|boboll\ allowance\ benefits\ for\ teens|boboll\ allowance\ benefit\ for\ teenagers|boboll\ allowance\ benefits\ for\ teenagers|boboll\ allowance\ benefit\ for\ adults|boboll\ allowance\ benefits\ for\ adults|boboll\ allowance\ benefit\ for\ women|boboll\ allowance\ benefits\ for\ women|boboll\ allowance\ benefit\ for\ men|boboll\ allowance\ benefits\ for\ men|boboll\ allowance\ benefit\ for\ girls|boboll\ allowance\ benefits\ for\ girls|boboll\ allowance\ benefit\ for\ boys|boboll\ allowance\ benefits\ for\ boys|boboll\ allowance\ benefit\ ticket|boboll\ allowance\ benefits\ ticket|boboll\ allowance\ benefits\ voucher|boboll\ allowance\ benefit\ membership|boboll\ allowance\ benefits\ membership|boboll\ allowance\ benefit\ subscription|boboll\ allowance\ benefits\ subscription|boboll\ allowance\ benefit\ \$1500|boboll\ allowance\ benefits\ \$1500|boboll\ allowance\ benefit\ worth\ \$1500|boboll\ allowance\ benefits\ worth\ \$1500|boboll\ allowance\ benefit\ up\ to\ \$1500|boboll\ allowance\ benefits\ up\ to\ \$1500|boboll\ allowance\ benefit\ \$225|boboll\ allowance\ benefits\ \$225|boboll\ allowance\ benefit\ \$275|boboll\ allowance\ benefits\ \$275|boboll\ allowance\ benefit\ is\ included|boboll\ allowance\ benefits\ are\ included|boboll\ allowance\ benefit\ is\ provided|boboll\ allowance\ benefits\ are\ provided|boboll\ allowance\ benefit\ \-\ included|boboll\ allowance\ benefits\ \-\ included|boboll\ allowance\ benefit\ \-\ provided|boboll\ allowance\ benefits\ \-\ provided|a\ monthly\ boboll\ allowance\ benefit|a\ monthly\ boboll\ allowance\ benefits|the\ monthly\ boboll\ allowance\ benefit|boboll\ allowance\ benefit\ per\ month|boboll\ allowance\ benefits\ per\ month|boboll\ allowance\ benefit\ per\ year|boboll\ allowance\ benefits\ per\ year|boboll\ allowance\ benefit\ \(worth\ \$100\)|boboll\ allowance\ benefits\ \(worth\ \$100\)|boboll\ allowance\ benefit\ \&\ more|boboll\ allowance\ benefits\ \&\ more|boboll\ allowance\ benefit\ from\ day\ one|boboll\ allowance\ benefits\ from\ day\ one|boboll\ allowance\ benefit\ for\ every\ employee|boboll\ allowance\ benefits\ for\ every\ employee|boboll\ allowance\ benefit\ for\ each\ employee|boboll\ allowance\ benefits\ for\ each\ employee|boboll\ allowance\ benefit\ for\ every\ worker|boboll\ allowance\ benefits\ for\ every\ worker|boboll\ allowance\ benefit\ for\ each\ worker|boboll\ allowance\ benefits\ for\ each\ worker|boboll\ allowance\ benefit\ for\ employee|boboll\ allowance\ benefits\ for\ employee|boboll\ allowance\ benefit\ for\ worker|boboll\ allowance\ benefits\ for\ worker|boboll\ allowance\ benefit\ for\ all\ the\ staff|boboll\ allowance\ benefits\ for\ all\ the\ staff|boboll\ allowance\ benefit\ for\ all\ the\ employees|boboll\ allowance\ benefits\ for\ all\ the\ employees|boboll\ allowance\ benefit\ perks|boboll\ allowance\ benefits\ perks|boboll\ allowance\ benefit\ weekly|boboll\ allowance\ benefits\ weekly|boboll\ allowance\ benefit\ \$700|boboll\ allowance\ benefits\ \$700|boboll\ allowance\ benefit\ \$500|boboll\ allowance\ benefits\ \$500|boboll\ allowance\ benefit\ worth\ \$950|boboll\ allowance\ benefits\ worth\ \$950|boboll\ allowance\ benefit\ worth\ \$700|boboll\ allowance\ benefits\ worth\ \$700|boboll\ allowance\ benefit\ up\ to\ \$700|boboll\ allowance\ benefits\ up\ to\ \$700|boboll\ allowance\ benefit\ for\ sons|boboll\ allowance\ benefits\ for\ sons|boboll\ allowance\ benefit\ for\ daughters|boboll\ allowance\ benefits\ for\ daughters|boboll\ allowance\ benefit\ for\ siblings|boboll\ allowance\ benefits\ for\ siblings|boboll\ allowance\ benefit\ for\ brothers|boboll\ allowance\ benefits\ for\ brothers|boboll\ allowance\ benefit\ for\ sisters|boboll\ allowance\ benefits\ for\ sisters|boboll\ allowance\ benefit\ for\ husbands|boboll\ allowance\ benefits\ for\ husbands|boboll\ allowance\ benefit\ for\ wives|boboll\ allowance\ benefits\ for\ wives|boboll\ allowance\ benefit\ for\ grandchildren|boboll\ allowance\ benefits\ for\ grandchildren|boboll\ allowance\ benefit\ for\ nieces|boboll\ allowance\ benefits\ for\ nieces|boboll\ allowance\ benefit\ for\ nephews|boboll\ allowance\ benefits\ for\ nephews|boboll\ allowance\ benefit\ for\ uncles|boboll\ allowance\ benefits\ for\ uncles|boboll\ allowance\ benefit\ for\ aunts|boboll\ allowance\ benefits\ for\ aunts|boboll\ allowance\ benefit\ for\ cousins|boboll\ allowance\ benefits\ for\ cousins|boboll\ allowance\ benefit\ wallet|boboll\ allowance\ benefits\ wallet|boboll\ allowance\ benefit\ gift|boboll\ allowance\ benefits\ gift|boboll\ allowance\ benefit\ coupon|boboll\ allowance\ benefits\ coupon|boboll\ allowance\ benefit\ deal|boboll\ allowance\ benefits\ deal|boboll\ allowance\ benefit\ credit\ card|boboll\ allowance\ benefits\ credit\ card|boboll\ allowance\ benefit\ gift\ card|boboll\ allowance\ benefits\ gift\ card|boboll\ allowance\ benefit\ \$2000|boboll\ allowance\ benefits\ \$2000|boboll\ allowance\ benefit\ worth\ \$2000|boboll\ allowance\ benefits\ worth\ \$2000|boboll\ allowance\ benefit\ up\ to\ \$2000|boboll\ allowance\ benefits\ up\ to\ \$2000|boboll\ allowance\ benefit\ \$325|boboll\ allowance\ benefits\ \$325|boboll\ allowance\ benefit\ \$375|boboll\ allowance\ benefits\ \$375|boboll\ allowance\ benefit…|boboll\ allowance\ benefits…|boboll\ allowance\ benefit\ …|boboll\ allowance\ benefits\ …|boboll\ allowance\ benefit\-|boboll\ allowance\ benefits\-|boboll\ allowance\ benefit\ \-|boboll\ allowance\ benefits\ \-|boboll\ allowance\ benefit–|boboll\ allowance\ benefits–|boboll\ allowance\ benefit—|boboll\ allowance\ benefits—|boboll\ allowance\ benefit\ wallet\ for\ employees|boboll\ allowance\ benefits\ wallet\ for\ employees|boboll\ allowance\ benefit\ wallet\ for\ staff|boboll\ allowance\ benefits\ wallet\ for\ staff|boboll\ allowance\ benefit\ for\ in\-laws|boboll\ allowance\ benefits\ for\ in\-laws|boboll\ allowance\ benefit\ for\ stepchildren|boboll\ allowance\ benefits\ for\ stepchildren|boboll\ allowance\ benefit\ for\ stepkids|boboll\ allowance\ benefits\ for\ stepkids|boboll\ allowance\ benefit\ for\ foster\ children|boboll\ allowance\ benefits\ for\ foster\ children|boboll\ allowance\ benefit\ for\ adopted\ children|boboll\ allowance\ benefits\ for\ adopted\ children|boboll\ allowance\ benefit\ for\ godchildren|boboll\ allowance\ benefits\ for\ godchildren|boboll\ allowance\ benefit\ for\ grandsons|boboll\ allowance\ benefits\ for\ grandsons|boboll\ allowance\ benefit\ for\ granddaughters|boboll\ allowance\ benefits\ for\ granddaughters|boboll\ allowance\ benefit\ for\ great\-grandchildren|boboll\ allowance\ benefits\ for\ great\-grandchildren|boboll\ allowance\ benefit\ for\ parents\-in\-law|boboll\ allowance\ benefits\ for\ parents\-in\-law|boboll\ allowance\ benefit\ for\ mothers\-in\-law|boboll\ allowance\ benefits\ for\ mothers\-in\-law|boboll\ allowance\ benefit\ for\ fathers\-in\-law|boboll\ allowance\ benefits\ for\ fathers\-in\-law|boboll\ allowance\ benefit\ for\ sisters\-in\-law|boboll\ allowance\ benefits\ for\ sisters\-in\-law|boboll\ allowance\ benefit\ for\ brothers\-in\-law|boboll\ allowance\ benefits\ for\ brothers\-in\-law|boboll\ allowance\ benefit\ check|boboll\ allowance\ benefits\ check|boboll\ allowance\ benefit\ payout|boboll\ allowance\ benefits\ payout|boboll\ allowance\ benefit\ app|boboll\ allowance\ benefits\ app|boboll\ allowance\ benefit\ portal|boboll\ allowance\ benefits\ portal|boboll\ allowance\ benefit\ account|boboll\ allowance\ benefits\ account|boboll\ allowance\ benefit\ balance|boboll\ allowance\ benefits\ balance|boboll\ allowance\ benefit\ \$2500|boboll\ allowance\ benefits\ \$2500|boboll\ allowance\ benefit\ worth\ \$2500|boboll\ allowance\ benefits\ worth\ \$2500|boboll\ allowance\ benefit\ up\ to\ \$2500|boboll\ allowance\ benefits\ up\ to\ \$2500|boboll\ allowance\ benefit\ \$100|boboll\ allowance\ benefits\ \$100|boboll\ allowance\ benefit\ \$425|boboll\ allowance\ benefits\ \$425|boboll\ allowance\ benefit\ \$475|boboll\ allowance\ benefits\ \$475|boboll\ allowance\ benefit\ each\ month|boboll\ allowance\ benefits\ each\ month|boboll\ allowance\ benefit\ every\ month|boboll\ allowance\ benefits\ every\ month|boboll\ allowance\ benefit\ each\ year|boboll\ allowance\ benefits\ each\ year|boboll\ allowance\ benefit\ every\ year|boboll\ allowance\ benefits\ every\ year|boboll\ allowance\ benefit\ each\ week|boboll\ allowance\ benefits\ each\ week|boboll\ allowance\ benefit\ every\ week|boboll\ allowance\ benefits\ every\ week|boboll\ allowance\ benefit\ each\ day|boboll\ allowance\ benefits\ each\ day|boboll\ allowance\ benefit\ every\ day|boboll\ allowance\ benefits\ every\ day|boboll\ allowance\ benefit\ per\ week|boboll\ allowance\ benefits\ per\ week|boboll\ allowance\ benefit\ per\ day|boboll\ allowance\ benefits\ per\ day|boboll\ allowance\ benefit;|boboll\ allowance\ benefits;|boboll\ allowance\ benefit,|boboll\ allowance\ benefits,|boboll\ allowance\ benefit\ check\ for\ employees|boboll\ allowance\ benefits\ check\ for\ employees|boboll\ allowance\ benefit\ account\ for\ staff|boboll\ allowance\ benefits\ account\ for\ staff|free\ boboll\ allowance\ benefits\ for\ all\ staff|free\ boboll\ allowance\ benefit\ for\ all\ employees|free\ boboll\ allowance\ benefits\ for\ all\ employees|free\ boboll\ allowance\ benefits\ for\ team|free\ boboll\ allowance\ benefit\ for\ volunteers|free\ boboll\ allowance\ benefits\ for\ volunteers|free\ boboll\ allowance\ benefit\ for\ workers|free\ boboll\ allowance\ benefits\ for\ workers|free\ boboll\ allowance\ benefit\ for\ everyone|free\ boboll\ allowance\ benefits\ for\ everyone|free\ boboll\ allowance\ benefit\ for\ team\ members|free\ boboll\ allowance\ benefits\ for\ team\ members|free\ boboll\ allowance\ benefit\ for\ colleagues|free\ boboll\ allowance\ benefits\ for\ colleagues|includes\ boboll\ allowance\ benefit\ for\ staff|includes\ boboll\ allowance\ benefits\ for\ staff|includes\ boboll\ allowance\ benefit\ for\ employees|includes\ boboll\ allowance\ benefits\ for\ employees|includes\ boboll\ allowance\ benefit\ for\ all\ staff|includes\ boboll\ allowance\ benefits\ for\ all\ staff|includes\ boboll\ allowance\ benefit\ for\ all\ employees|includes\ boboll\ allowance\ benefits\ for\ all\ employees|includes\ boboll\ allowance\ benefit\ for\ team|includes\ boboll\ allowance\ benefits\ for\ team|includes\ boboll\ allowance\ benefit\ for\ volunteers|includes\ boboll\ allowance\ benefits\ for\ volunteers|includes\ boboll\ allowance\ benefit\ for\ workers|includes\ boboll\ allowance\ benefits\ for\ workers|includes\ boboll\ allowance\ benefit\ for\ everyone|includes\ boboll\ allowance\ benefits\ for\ everyone|includes\ boboll\ allowance\ benefit\ for\ team\ members|includes\ boboll\ allowance\ benefits\ for\ team\ members|includes\ boboll\ allowance\ benefit\ for\ colleagues|includes\ boboll\ allowance\ benefits\ for\ colleagues|with\ boboll\ allowance\ benefit\ for\ staff|with\ boboll\ allowance\ benefits\ for\ staff|with\ boboll\ allowance\ benefit\ for\ employees|with\ boboll\ allowance\ benefits\ for\ employees|with\ boboll\ allowance\ benefit\ for\ all\ staff|with\ boboll\ allowance\ benefits\ for\ all\ staff|with\ boboll\ allowance\ benefit\ for\ all\ employees|with\ boboll\ allowance\ benefits\ for\ all\ employees|with\ boboll\ allowance\ benefit\ for\ team|with\ boboll\ allowance\ benefits\ for\ team|with\ boboll\ allowance\ benefit\ for\ volunteers|with\ boboll\ allowance\ benefits\ for\ volunteers|with\ boboll\ allowance\ benefit\ for\ workers|with\ boboll\ allowance\ benefits\ for\ workers|with\ boboll\ allowance\ benefit\ for\ everyone|with\ boboll\ allowance\ benefits\ for\ everyone|with\ boboll\ allowance\ benefit\ for\ team\ members|with\ boboll\ allowance\ benefits\ for\ team\ members|with\ boboll\ allowance\ benefit\ for\ colleagues|with\ boboll\ allowance\ benefits\ for\ colleagues|our\ boboll\ allowance\ benefits\ for\ employees|our\ boboll\ allowance\ benefit\ for\ all\ staff|our\ boboll\ allowance\ benefits\ for\ all\ staff|our\ boboll\ allowance\ benefit\ for\ all\ employees|our\ boboll\ allowance\ benefits\ for\ all\ employees|our\ boboll\ allowance\ benefits\ for\ team|our\ boboll\ allowance\ benefit\ for\ volunteers|our\ boboll\ allowance\ benefits\ for\ volunteers|our\ boboll\ allowance\ benefit\ for\ workers|our\ boboll\ allowance\ benefits\ for\ workers|our\ boboll\ allowance\ benefit\ for\ everyone|our\ boboll\ allowance\ benefits\ for\ everyone|our\ boboll\ allowance\ benefit\ for\ team\ members|our\ boboll\ allowance\ benefits\ for\ team\ members|our\ boboll\ allowance\ benefit\ for\ colleagues|our\ boboll\ allowance\ benefits\ for\ colleagues|your\ boboll\ allowance\ benefits\ for\ staff|your\ boboll\ allowance\ benefit\ for\ employees|your\ boboll\ allowance\ benefits\ for\ employees|your\ boboll\ allowance\ benefit\ for\ all\ staff|your\ boboll\ allowance\ benefits\ for\ all\ staff|your\ boboll\ allowance\ benefit\ for\ all\ employees|your\ boboll\ allowance\ benefits\ for\ all\ employees|your\ boboll\ allowance\ benefit\ for\ team|your\ boboll\ allowance\ benefits\ for\ team|your\ boboll\ allowance\ benefit\ for\ volunteers|your\ boboll\ allowance\ benefits\ for\ volunteers|your\ boboll\ allowance\ benefit\ for\ workers|your\ boboll\ allowance\ benefits\ for\ workers|your\ boboll\ allowance\ benefit\ for\ everyone|your\ boboll\ allowance\ benefits\ for\ everyone|your\ boboll\ allowance\ benefit\ for\ team\ members|your\ boboll\ allowance\ benefits\ for\ team\ members|your\ boboll\ allowance\ benefit\ for\ colleagues|your\ boboll\ allowance\ benefits\ for\ colleagues|boboll\ allowance\ benefit\ for\ widows|boboll\ allowance\ benefits\ for\ widows|boboll\ allowance\ benefit\ for\ widowers|boboll\ allowance\ benefits\ for\ widowers|boboll\ allowance\ benefit\ for\ orphans|boboll\ allowance\ benefits\ for\ orphans|boboll\ allowance\ benefit\ for\ foster\ parents|boboll\ allowance\ benefits\ for\ foster\ parents|boboll\ allowance\ benefit\ for\ single\ parents|boboll\ allowance\ benefits\ for\ single\ parents|boboll\ allowance\ benefit\ for\ new\ parents|boboll\ allowance\ benefits\ for\ new\ parents|boboll\ allowance\ benefit\ for\ expecting\ mothers|boboll\ allowance\ benefits\ for\ expecting\ mothers|boboll\ allowance\ benefit\ for\ pregnant\ women|boboll\ allowance\ benefits\ for\ pregnant\ women|boboll\ allowance\ benefit\ helpline|boboll\ allowance\ benefits\ helpline|boboll\ allowance\ benefit\ hotline|boboll\ allowance\ benefits\ hotline|boboll\ allowance\ benefit\ center|boboll\ allowance\ benefits\ center|boboll\ allowance\ benefit\ centre|boboll\ allowance\ benefits\ centre|boboll\ allowance\ benefit\ office|boboll\ allowance\ benefits\ office|boboll\ allowance\ benefit\ desk|boboll\ allowance\ benefits\ desk|boboll\ allowance\ benefit\ line|boboll\ allowance\ benefits\ line|boboll\ allowance\ benefit\ \$3000|boboll\ allowance\ benefits\ \$3000|boboll\ allowance\ benefit\ worth\ \$3000|boboll\ allowance\ benefits\ worth\ \$3000|boboll\ allowance\ benefit\ up\ to\ \$3000|boboll\ allowance\ benefits\ up\ to\ \$3000|boboll\ allowance\ benefit\ \$525|boboll\ allowance\ benefits\ \$525|boboll\ allowance\ benefit\ \$575|boboll\ allowance\ benefits\ \$575|boboll\ allowance\ benefit\ twice\ a\ month|boboll\ allowance\ benefits\ twice\ a\ month|boboll\ allowance\ benefit\ twice\ a\ year|boboll\ allowance\ benefits\ twice\ a\ year|boboll\ allowance\ benefit\ once\ a\ month|boboll\ allowance\ benefits\ once\ a\ month|boboll\ allowance\ benefit\ once\ a\ year|boboll\ allowance\ benefits\ once\ a\ year|boboll\ allowance\ benefit\.\.|boboll\ allowance\ benefits\.\.|free\ boboll\-allowance\ benefit|free\ boboll\-allowance\ benefits|includes\ boboll\-allowance\ benefit|includes\ boboll\-allowance\ benefits|with\ boboll\-allowance\ benefit|with\ boboll\-allowance\ benefits|our\ boboll\-allowance\ benefit|our\ boboll\-allowance\ benefits|your\ boboll\-allowance\ benefit|your\ boboll\-allowance\ benefits|a\ boboll\-allowance\ benefits|the\ boboll\-allowance\ benefit|monthly\ boboll\-allowance\ benefit|monthly\ boboll\-allowance\ benefits|annual\ boboll\-allowance\ benefit|annual\ boboll\-allowance\ benefits|generous\ boboll\-allowance\ benefit|generous\ boboll\-allowance\ benefits|paid\ boboll\-allowance\ benefit|paid\ boboll\-allowance\ benefits|boboll\-allowance\ benefits\ for\ employees|boboll\-allowance\ benefits\ for\ all\ staff|boboll\-allowance\ benefits\ for\ all\ employees|boboll\-allowance\ benefits\ for\ team|boboll\-allowance\ benefit\ for\ volunteers|boboll\-allowance\ benefits\ for\ volunteers|boboll\-allowance\ benefit\ for\ workers|boboll\-allowance\ benefits\ for\ workers|boboll\-allowance\ benefit\ for\ everyone|boboll\-allowance\ benefits\ for\ everyone|boboll\-allowance\ benefit\ for\ team\ members|boboll\-allowance\ benefits\ for\ team\ members|boboll\-allowance\ benefit\ for\ colleagues|boboll\-allowance\ benefits\ for\ colleagues|boboll\-allowance\ benefit\ for\ contractors|boboll\-allowance\ benefits\ for\ contractors|boboll\-allowance\ benefit\ for\ interns|boboll\-allowance\ benefits\ for\ interns|boboll\-allowance\ benefit\ package|boboll\-allowance\ benefits\ package|boboll\-allowance\ benefit\ scheme|boboll\-allowance\ benefits\ scheme|boboll\-allowance\ benefit\ policy|boboll\-allowance\ benefits\ policy|boboll\-allowance\ benefit\ perk|boboll\-allowance\ benefits\ perk|boboll\-allowance\ benefit\ options|boboll\-allowance\ benefits\ options|boboll\ allowance\ benefit\ \$3500|boboll\ allowance\ benefits\ \$3500|boboll\ allowance\ benefit\ worth\ \$3500|boboll\ allowance\ benefits\ worth\ \$3500|boboll\ allowance\ benefit\ up\ to\ \$3500|boboll\ allowance\ benefits\ up\ to\ \$3500|boboll\ allowance\ benefit\ \$625|boboll\ allowance\ benefits\ \$625|boboll\ allowance\ benefit\ \$675|boboll\ allowance\ benefits\ \$675|boboll\ allowance\ benefit\ for\ stepparents|boboll\ allowance\ benefits\ for\ stepparents|boboll\ allowance\ benefit\ for\ stepmothers|boboll\ allowance\ benefits\ for\ stepmothers|boboll\ allowance\ benefit\ for\ stepfathers|boboll\ allowance\ benefits\ for\ stepfathers|boboll\ allowance\ benefit\ for\ godparents|boboll\ allowance\ benefits\ for\ godparents|boboll\ allowance\ benefit\ for\ godmothers|boboll\ allowance\ benefits\ for\ godmothers|boboll\ allowance\ benefit\ for\ godfathers|boboll\ allowance\ benefits\ for\ godfathers|boboll\ allowance\ benefit\ for\ boyfriends|boboll\ allowance\ benefits\ for\ boyfriends|boboll\ allowance\ benefit\ for\ girlfriends|boboll\ allowance\ benefits\ for\ girlfriends|boboll\ allowance\ benefit\ marketplace|boboll\ allowance\ benefits\ marketplace|boboll\ allowance\ benefit\ store|boboll\ allowance\ benefits\ store|boboll\ allowance\ benefit\ shop|boboll\ allowance\ benefits\ shop|boboll\ allowance\ benefit\ catalog|boboll\ allowance\ benefits\ catalog|boboll\ allowance\ benefit\ catalogue|boboll\ allowance\ benefits\ catalogue|boboll\ allowance\ benefit\ directory|boboll\ allowance\ benefits\ directory|boboll\ allowance\ benefit\ guide|boboll\ allowance\ benefits\ guide|boboll\ allowance\ benefit\ handbook|boboll\ allowance\ benefits\ handbook|boboll\ allowance\ benefit\ every\ other\ month|boboll\ allowance\ benefits\ every\ other\ month|boboll\ allowance\ benefit\ every\ other\ year|boboll\ allowance\ benefits\ every\ other\ year|boboll\ allowance\ benefit\ every\ other\ week|boboll\ allowance\ benefits\ every\ other\ week|boboll\ allowance\ benefit\ twice\ weekly|boboll\ allowance\ benefits\ twice\ weekly|boboll\ allowance\ benefit\ twice\ monthly|boboll\ allowance\ benefits\ twice\ monthly|boboll\ allowance\ benefit\ twice\ yearly|boboll\ allowance\ benefits\ twice\ yearly|boboll\ allowance\ benefit\ once\ weekly|boboll\ allowance\ benefits\ once\ weekly|boboll\ allowance\ benefits\.\.\.|"boboll\ allowance\ benefit"|"boboll\ allowance\ benefits"|'boboll\ allowance\ benefit'|'boboll\ allowance\ benefits'|“boboll\ allowance\ benefit”|“boboll\ allowance\ benefits”|‘boboll\ allowance\ benefit’|‘boboll\ allowance\ benefits’|\[boboll\ allowance\ benefit\]|\[boboll\ allowance\ benefits\]|\{boboll\ allowance\ benefit\}|\{boboll\ allowance\ benefits\}|«boboll\ allowance\ benefit»|«boboll\ allowance\ benefits»|\(boboll\ allowance\ benefit|\(boboll\ allowance\ benefits|\[boboll\ allowance\ benefit|\[boboll\ allowance\ benefits|boboll​\ allowance\ benefit|boboll​\ allowance\ benefits|boboll\ allowance\ bene​fit|boboll\ allowance\ bene​fits|boboll‌\ allowance\ benefit|boboll‌\ allowance\ benefits|boboll\ allowance\ bene‌fit|boboll\ allowance\ bene‌fits|boboll‍\ allowance\ benefit|boboll‍\ allowance\ benefits|boboll\ allowance\ bene‍fit|boboll\ allowance\ bene‍fits|boboll­\ allowance\ benefit|boboll­\ allowance\ benefits|boboll\ allowance\ bene­fit|boboll\ allowance\ bene­fits|boboll⁠\ allowance\ benefit|boboll⁠\ allowance\ benefits|boboll\ allowance\ bene⁠fit|boboll\ allowance\ bene⁠fits|boboll﻿\ allowance\ benefit|boboll﻿\ allowance\ benefits|boboll\ allowance\ bene﻿fit|boboll\ allowance\ bene﻿fits|boboll\ allowance\ benefit\ \&\ perks|boboll\ allowance\ benefits\ \&\ perks|boboll\ allowance\ benefit\ \+\ perks|boboll\ allowance\ benefits\ \+\ perks|boboll\ allowance\ benefit\ \&\ benefits|boboll\ allowance\ benefits\ \&\ benefits|boboll\ allowance\ benefit\ \+\ benefits|boboll\ allowance\ benefits\ \+\ benefits|boboll\ allowance\ benefit\ \&\ extras|boboll\ allowance\ benefits\ \&\ extras|boboll\ allowance\ benefit\ \+\ extras|boboll\ allowance\ benefits\ \+\ extras|plus\ boboll\ allowance\ benefit|plus\ boboll\ allowance\ benefits|plus\ boboll\ allowance\ benefit\ program|plus\ boboll\ allowance\ benefits\ program|also\ boboll\ allowance\ benefit|also\ boboll\ allowance\ benefits|also\ boboll\ allowance\ benefit\ program|also\ boboll\ allowance\ benefits\ program|our\ boboll\ allowance\ benefit\ scheme|our\ boboll\ allowance\ benefits\ scheme|our\ boboll\ allowance\ benefit\ perk|our\ boboll\ allowance\ benefits\ perk|your\ boboll\ allowance\ benefits\ program|your\ boboll\ allowance\ benefits\ plan|your\ boboll\ allowance\ benefit\ package|your\ boboll\ allowance\ benefits\ package|your\ boboll\ allowance\ benefit\ scheme|your\ boboll\ allowance\ benefits\ scheme|your\ boboll\ allowance\ benefit\ perk|your\ boboll\ allowance\ benefits\ perk|the\ boboll\ allowance\ benefits\ program|the\ boboll\ allowance\ benefits\ scheme|the\ boboll\ allowance\ benefits\ perk|a\ boboll\ allowance\ benefits\ scheme|a\ boboll\ allowance\ benefits\ perk|free\ boboll\ allowance\ benefit\ package|free\ boboll\ allowance\ benefits\ package|free\ boboll\ allowance\ benefit\ scheme|free\ boboll\ allowance\ benefits\ scheme|free\ boboll\ allowance\ benefit\ perk|free\ boboll\ allowance\ benefits\ perk|staff\ boboll\ allowance\ benefits\ program|staff\ boboll\ allowance\ benefit\ plan|staff\ boboll\ allowance\ benefits\ plan|staff\ boboll\ allowance\ benefit\ package|staff\ boboll\ allowance\ benefits\ package|staff\ boboll\ allowance\ benefit\ scheme|staff\ boboll\ allowance\ benefits\ scheme|staff\ boboll\ allowance\ benefit\ perk|staff\ boboll\ allowance\ benefits\ perk|employee\ boboll\ allowance\ benefits\ plan|employee\ boboll\ allowance\ benefit\ package|employee\ boboll\ allowance\ benefits\ package|employee\ boboll\ allowance\ benefit\ scheme|employee\ boboll\ allowance\ benefits\ scheme|employee\ boboll\ allowance\ benefit\ perk|employee\ boboll\ allowance\ benefits\ perk|monthly\ boboll\ allowance\ benefit\ scheme|monthly\ boboll\ allowance\ benefits\ scheme|monthly\ boboll\ allowance\ benefit\ perk|monthly\ boboll\ allowance\ benefits\ perk|annual\ boboll\ allowance\ benefits\ program|annual\ boboll\ allowance\ benefits\ plan|annual\ boboll\ allowance\ benefits\ package|annual\ boboll\ allowance\ benefit\ scheme|annual\ boboll\ allowance\ benefits\ scheme|annual\ boboll\ allowance\ benefit\ perk|annual\ boboll\ allowance\ benefits\ perk|generous\ boboll\ allowance\ benefits\ plan|generous\ boboll\ allowance\ benefits\ package|generous\ boboll\ allowance\ benefit\ scheme|generous\ boboll\ allowance\ benefits\ scheme|generous\ boboll\ allowance\ benefit\ perk|generous\ boboll\ allowance\ benefits\ perk|paid\ boboll\ allowance\ benefit\ program|paid\ boboll\ allowance\ benefits\ program|paid\ boboll\ allowance\ benefit\ plan|paid\ boboll\ allowance\ benefits\ plan|paid\ boboll\ allowance\ benefit\ package|paid\ boboll\ allowance\ benefits\ package|paid\ boboll\ allowance\ benefit\ scheme|paid\ boboll\ allowance\ benefits\ scheme|paid\ boboll\ allowance\ benefit\ perk|paid\ boboll\ allowance\ benefits\ perk|includes\ boboll\ allowance\ benefit\ program|includes\ boboll\ allowance\ benefits\ program|includes\ boboll\ allowance\ benefit\ plan|includes\ boboll\ allowance\ benefits\ plan|includes\ boboll\ allowance\ benefit\ package|includes\ boboll\ allowance\ benefits\ package|includes\ boboll\ allowance\ benefit\ scheme|includes\ boboll\ allowance\ benefits\ scheme|includes\ boboll\ allowance\ benefit\ perk|includes\ boboll\ allowance\ benefits\ perk|with\ boboll\ allowance\ benefit\ program|with\ boboll\ allowance\ benefits\ program|with\ boboll\ allowance\ benefit\ plan|with\ boboll\ allowance\ benefits\ plan|with\ boboll\ allowance\ benefit\ package|with\ boboll\ allowance\ benefits\ package|with\ boboll\ allowance\ benefit\ scheme|with\ boboll\ allowance\ benefits\ scheme|with\ boboll\ allowance\ benefit\ perk|with\ boboll\ allowance\ benefits\ perk|boboll\ allowance\ benefit\ for\ fiances|boboll\ allowance\ benefits\ for\ fiances|boboll\ allowance\ benefit\ for\ fiancees|boboll\ allowance\ benefits\ for\ fiancees|boboll\ allowance\ benefit\ for\ roommates|boboll\ allowance\ benefits\ for\ roommates|boboll\ allowance\ benefit\ for\ housemates|boboll\ allowance\ benefits\ for\ housemates|boboll\ allowance\ benefit\ for\ neighbors|boboll\ allowance\ benefits\ for\ neighbors|boboll\ allowance\ benefit\ for\ neighbours|boboll\ allowance\ benefits\ for\ neighbours|boboll\ allowance\ benefit\ for\ guests|boboll\ allowance\ benefits\ for\ guests|boboll\ allowance\ benefit\ for\ visitors|boboll\ allowance\ benefits\ for\ visitors|boboll\ allowance\ benefit\ lounge|boboll\ allowance\ benefits\ lounge|boboll\ allowance\ benefit\ room|boboll\ allowance\ benefits\ room|boboll\ allowance\ benefit\ space|boboll\ allowance\ benefits\ space|boboll\ allowance\ benefit\ area|boboll\ allowance\ benefits\ area|boboll\ allowance\ benefit\ zone|boboll\ allowance\ benefits\ zone|boboll\ allowance\ benefit\ corner|boboll\ allowance\ benefits\ corner|boboll\ allowance\ benefit\ hub|boboll\ allowance\ benefits\ hub|boboll\ allowance\ benefit\ club|boboll\ allowance\ benefits\ club|boboll\ allowance\ benefit\ \$4000|boboll\ allowance\ benefits\ \$4000|boboll\ allowance\ benefit\ worth\ \$4000|boboll\ allowance\ benefits\ worth\ \$4000|boboll\ allowance\ benefit\ up\ to\ \$4000|boboll\ allowance\ benefits\ up\ to\ \$4000|boboll\ allowance\ benefit\ \$725|boboll\ allowance\ benefits\ \$725|boboll\ allowance\ benefit\ \$775|boboll\ allowance\ benefits\ \$775|boboll\ allowance\ benefit\ every\ fortnight|boboll\ allowance\ benefits\ every\ fortnight|boboll\ allowance\ benefit\ fortnightly|boboll\ allowance\ benefits\ fortnightly|boboll\ allowance\ benefit\ biweekly|boboll\ allowance\ benefits\ biweekly|boboll\ allowance\ benefit\ every\ two\ weeks|boboll\ allowance\ benefits\ every\ two\ weeks|boboll\ allowance\ benefit\ every\ two\ months|boboll\ allowance\ benefits\ every\ two\ months|boboll\ allowance\ benefit\~|boboll\ allowance\ benefits\~|boboll\ allowance\ benefit\*|boboll\ allowance\ benefits\*|boboll\ allowance\ benefit\ for\ landlords|boboll\ allowance\ benefits\ for\ landlords|boboll\ allowance\ benefit\ for\ landladies|boboll\ allowance\ benefits\ for\ landladies|boboll\ allowance\ benefit\ for\ tenants|boboll\ allowance\ benefits\ for\ tenants|boboll\ allowance\ benefit\ for\ renters|boboll\ allowance\ benefits\ for\ renters|boboll\ allowance\ benefit\ for\ homeowners|boboll\ allowance\ benefits\ for\ homeowners|boboll\ allowance\ benefit\ for\ residents|boboll\ allowance\ benefits\ for\ residents|boboll\ allowance\ benefit\ for\ occupants|boboll\ allowance\ benefits\ for\ occupants|boboll\ allowance\ benefit\ for\ dwellers|boboll\ allowance\ benefits\ for\ dwellers|boboll\ allowance\ benefit\ for\ lodgers|boboll\ allowance\ benefits\ for\ lodgers|boboll\ allowance\ benefit\ for\ boarders|boboll\ allowance\ benefits\ for\ boarders|boboll\ allowance\ benefit\ arena|boboll\ allowance\ benefits\ arena|boboll\ allowance\ benefit\ stadium|boboll\ allowance\ benefits\ stadium|boboll\ allowance\ benefit\ venue|boboll\ allowance\ benefits\ venue|boboll\ allowance\ benefit\ campus|boboll\ allowance\ benefits\ campus|boboll\ allowance\ benefit\ facility|boboll\ allowance\ benefits\ facility|boboll\ allowance\ benefit\ complex|boboll\ allowance\ benefits\ complex|boboll\ allowance\ benefit\ pavilion|boboll\ allowance\ benefits\ pavilion|boboll\ allowance\ benefit\ terrace|boboll\ allowance\ benefits\ terrace|boboll\ allowance\ benefit\ balcony|boboll\ allowance\ benefits\ balcony|boboll\ allowance\ benefit\ deck|boboll\ allowance\ benefits\ deck|boboll\ allowance\ benefit\ patio|boboll\ allowance\ benefits\ patio|boboll\ allowance\ benefit\ \$4500|boboll\ allowance\ benefits\ \$4500|boboll\ allowance\ benefit\ worth\ \$4500|boboll\ allowance\ benefits\ worth\ \$4500|boboll\ allowance\ benefit\ up\ to\ \$4500|boboll\ allowance\ benefits\ up\ to\ \$4500|boboll\ allowance\ benefit\ \$825|boboll\ allowance\ benefits\ \$825|boboll\ allowance\ benefit\ \$875|boboll\ allowance\ benefits\ \$875|boboll\ allowance\ benefit\ each\ quarter|boboll\ allowance\ benefits\ each\ quarter|boboll\ allowance\ benefit\ per\ quarter|boboll\ allowance\ benefits\ per\ quarter|boboll\ allowance\ benefit\ every\ semester|boboll\ allowance\ benefits\ every\ semester|boboll\ allowance\ benefit\ each\ semester|boboll\ allowance\ benefits\ each\ semester|boboll\ allowance\ benefit\ per\ semester|boboll\ allowance\ benefits\ per\ semester|boboll\ allowance\ benefit\ every\ trimester|boboll\ allowance\ benefits\ every\ trimester|boboll\ allowance\ benefit\^|boboll\ allowance\ benefits\^|boboll\ allowance\ benefit\#|boboll\ allowance\ benefits\#|boboll\ allowance\ benefit@|boboll\ allowance\ benefits@|•boboll\ allowance\ benefit|•boboll\ allowance\ benefits|\*\ boboll\ allowance\ benefit|\*\ boboll\ allowance\ benefits|>\ boboll\ allowance\ benefit|>\ boboll\ allowance\ benefits|—\ boboll\ allowance\ benefit|—\ boboll\ allowance\ benefits|–\ boboll\ allowance\ benefit|–\ boboll\ allowance\ benefits|enjoy\ boboll\ allowance\ benefit|enjoy\ boboll\ allowance\ benefits|enjoy\ boboll\ allowance\ benefit\ program|enjoy\ boboll\ allowance\ benefits\ program|get\ boboll\ allowance\ benefit|get\ boboll\ allowance\ benefits|get\ boboll\ allowance\ benefit\ program|get\ boboll\ allowance\ benefits\ program|receive\ boboll\ allowance\ benefit|receive\ boboll\ allowance\ benefits|receive\ boboll\ allowance\ benefit\ program|receive\ boboll\ allowance\ benefits\ program|offering\ boboll\ allowance\ benefit|offering\ boboll\ allowance\ benefits|offering\ boboll\ allowance\ benefit\ program|offering\ boboll\ allowance\ benefits\ program|providing\ boboll\ allowance\ benefit|providing\ boboll\ allowance\ benefits|providing\ boboll\ allowance\ benefit\ program|providing\ boboll\ allowance\ benefits\ program|featuring\ boboll\ allowance\ benefit|featuring\ boboll\ allowance\ benefits|featuring\ boboll\ allowance\ benefit\ program|featuring\ boboll\ allowance\ benefits\ program|boboll\ allowance\ benefit\ \&\ rewards|boboll\ allowance\ benefits\ \&\ rewards|boboll\ allowance\ benefit\ \+\ rewards|boboll\ allowance\ benefits\ \+\ rewards|boboll\ allowance\ benefit\ \&\ savings|boboll\ allowance\ benefits\ \&\ savings|boboll\ allowance\ benefit\ \+\ savings|boboll\ allowance\ benefits\ \+\ savings|boboll\ allowance\ benefit\ \&\ discounts|boboll\ allowance\ benefits\ \&\ discounts|boboll\ allowance\ benefit\ \+\ discounts|boboll\ allowance\ benefits\ \+\ discounts|‹boboll\ allowance\ benefit›|‹boboll\ allowance\ benefits›|„boboll\ allowance\ benefit“|„boboll\ allowance\ benefits“|〈boboll\ allowance\ benefit〉|〈boboll\ allowance\ benefits〉|​boboll\ allowance\ benefit|​boboll\ allowance\ benefits|boboll\ allowance\ benefit​|boboll\ allowance\ benefits​|⁠boboll\ allowance\ benefit|⁠boboll\ allowance\ benefits|boboll\ allowance\ benefit⁠|boboll\ allowance\ benefits⁠|﻿boboll\ allowance\ benefit|﻿boboll\ allowance\ benefits|boboll\ allowance\ benefit﻿|boboll\ allowance\ benefits﻿|great\ boboll\ allowance\ benefit|great\ boboll\ allowance\ benefits|great\ boboll\ allowance\ benefit\ program|discounted\ boboll\ allowance\ benefit|discounted\ boboll\ allowance\ benefits|discounted\ boboll\ allowance\ benefit\ program|employer\-paid\ boboll\ allowance\ benefit|employer\-paid\ boboll\ allowance\ benefits|employer\-paid\ boboll\ allowance\ benefit\ program|company\-paid\ boboll\ allowance\ benefit|company\-paid\ boboll\ allowance\ benefits|company\-paid\ boboll\ allowance\ benefit\ program|exclusive\ boboll\ allowance\ benefit|exclusive\ boboll\ allowance\ benefits|exclusive\ boboll\ allowance\ benefit\ program|premium\ boboll\ allowance\ benefit|premium\ boboll\ allowance\ benefits|premium\ boboll\ allowance\ benefit\ program|boboll\ allowance\ benefit\ after\ probation|boboll\ allowance\ benefits\ after\ probation|boboll\ allowance\ benefit\ for\ part\-time\ employees|boboll\ allowance\ benefits\ for\ part\-time\ employees|boboll\ allowance\ benefit\ for\ full\-time\ employees|boboll\ allowance\ benefits\ for\ full\-time\ employees|boboll\ allowance\ benefit\?\?|boboll\ allowance\ benefits\?\?|boboll\ allowance\ benefits!\?|boboll\ allowance\ benefit\ for\ customers|boboll\ allowance\ benefits\ for\ customers|boboll\ allowance\ benefit\ for\ clients|boboll\ allowance\ benefits\ for\ clients|boboll\ allowance\ benefits\ for\ members|boboll\ allowance\ benefit\ for\ subscribers|boboll\ allowance\ benefits\ for\ subscribers|boboll\ allowance\ benefit\ for\ patrons|boboll\ allowance\ benefits\ for\ patrons|boboll\ allowance\ benefit\ for\ shoppers|boboll\ allowance\ benefits\ for\ shoppers|boboll\ allowance\ benefit\ for\ buyers|boboll\ allowance\ benefits\ for\ buyers|boboll\ allowance\ benefit\ for\ users|boboll\ allowance\ benefits\ for\ users|boboll\ allowance\ benefit\ studio|boboll\ allowance\ benefits\ studio|boboll\ allowance\ benefit\ gymnasium|boboll\ allowance\ benefits\ gymnasium|boboll\ allowance\ benefit\ courtyard|boboll\ allowance\ benefits\ courtyard|boboll\ allowance\ benefit\ garden|boboll\ allowance\ benefits\ garden|boboll\ allowance\ benefit\ rooftop|boboll\ allowance\ benefits\ rooftop|boboll\ allowance\ benefit\ clubhouse|boboll\ allowance\ benefits\ clubhouse|boboll\ allowance\ benefit\ lodge|boboll\ allowance\ benefits\ lodge|boboll\ allowance\ benefit\ resort|boboll\ allowance\ benefits\ resort|boboll\ allowance\ benefit\ \$5000|boboll\ allowance\ benefits\ \$5000|boboll\ allowance\ benefit\ worth\ \$5000|boboll\ allowance\ benefits\ worth\ \$5000|boboll\ allowance\ benefit\ up\ to\ \$5000|boboll\ allowance\ benefits\ up\ to\ \$5000|boboll\ allowance\ benefit\ \$925|boboll\ allowance\ benefits\ \$925|boboll\ allowance\ benefit\ \$975|boboll\ allowance\ benefits\ \$975|boboll\ allowance\ benefit\ per\ annum|boboll\ allowance\ benefits\ per\ annum|boboll\ allowance\ benefit\ each\ trimester|boboll\ allowance\ benefits\ each\ trimester|boboll\ allowance\ benefit\ per\ trimester|boboll\ allowance\ benefits\ per\ trimester|boboll\ allowance\ benefit\ every\ academic\ year|boboll\ allowance\ benefits\ every\ academic\ year|boboll\ allowance\ benefit\ each\ academic\ year|boboll\ allowance\ benefits\ each\ academic\ year|claim\ boboll\ allowance\ benefit|claim\ boboll\ allowance\ benefits|redeem\ boboll\ allowance\ benefit|redeem\ boboll\ allowance\ benefits|unlock\ boboll\ allowance\ benefit|unlock\ boboll\ allowance\ benefits|access\ boboll\ allowance\ benefit|access\ boboll\ allowance\ benefits|explore\ boboll\ allowance\ benefit|explore\ boboll\ allowance\ benefits|discover\ boboll\ allowance\ benefit|discover\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ \&\ bonuses|boboll\ allowance\ benefits\ \&\ bonuses|boboll\ allowance\ benefit\ \+\ bonuses|boboll\ allowance\ benefits\ \+\ bonuses|boboll\ allowance\ benefit\ \&\ offers|boboll\ allowance\ benefits\ \&\ offers|boboll\ allowance\ benefit\ \+\ offers|boboll\ allowance\ benefits\ \+\ offers|boboll\ allowance\ benefit\ \&\ deals|boboll\ allowance\ benefits\ \&\ deals|boboll\ allowance\ benefit\ \+\ deals|boboll\ allowance\ benefits\ \+\ deals|《boboll\ allowance\ benefit》|《boboll\ allowance\ benefits》|「boboll\ allowance\ benefit」|「boboll\ allowance\ benefits」|【boboll\ allowance\ benefit】|【boboll\ allowance\ benefits】|boboll\ allowance\ benefit%|boboll\ allowance\ benefits%|amazing\ boboll\ allowance\ benefit|amazing\ boboll\ allowance\ benefits|amazing\ boboll\ allowance\ benefit\ program|wonderful\ boboll\ allowance\ benefit|wonderful\ boboll\ allowance\ benefits|wonderful\ boboll\ allowance\ benefit\ program|outstanding\ boboll\ allowance\ benefit|outstanding\ boboll\ allowance\ benefits|outstanding\ boboll\ allowance\ benefit\ program|exceptional\ boboll\ allowance\ benefit|exceptional\ boboll\ allowance\ benefits|exceptional\ boboll\ allowance\ benefit\ program|special\ boboll\ allowance\ benefit|special\ boboll\ allowance\ benefits|special\ boboll\ allowance\ benefit\ program|unique\ boboll\ allowance\ benefit|unique\ boboll\ allowance\ benefits|unique\ boboll\ allowance\ benefit\ program|\$200\ boboll\ allowance\ benefit|\$200\ boboll\ allowance\ benefits|\$500\ boboll\ allowance\ benefit|\$500\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ up\ to\ \$500|boboll\ allowance\ benefits\ up\ to\ \$500|boboll\ allowance\ benefit\ on\ fridays|boboll\ allowance\ benefits\ on\ fridays|boboll\ allowance\ benefit\ on\ weekends|boboll\ allowance\ benefits\ on\ weekends|boboll\ allowance\ benefit\ every\ friday|boboll\ allowance\ benefit\ each\ friday|boboll\ allowance\ benefit\ for\ athletes|boboll\ allowance\ benefits\ for\ athletes|boboll\ allowance\ benefit\ for\ players|boboll\ allowance\ benefits\ for\ players|boboll\ allowance\ benefit\ for\ coaches|boboll\ allowance\ benefits\ for\ coaches|boboll\ allowance\ benefit\ for\ referees|boboll\ allowance\ benefits\ for\ referees|boboll\ allowance\ benefit\ for\ spectators|boboll\ allowance\ benefits\ for\ spectators|boboll\ allowance\ benefit\ for\ fans|boboll\ allowance\ benefits\ for\ fans|boboll\ allowance\ benefit\ for\ supporters|boboll\ allowance\ benefits\ for\ supporters|boboll\ allowance\ benefit\ field|boboll\ allowance\ benefits\ field|boboll\ allowance\ benefit\ court|boboll\ allowance\ benefits\ court|boboll\ allowance\ benefit\ pitch|boboll\ allowance\ benefits\ pitch|boboll\ allowance\ benefit\ rink|boboll\ allowance\ benefits\ rink|boboll\ allowance\ benefit\ pool|boboll\ allowance\ benefits\ pool|boboll\ allowance\ benefit\ track|boboll\ allowance\ benefits\ track|boboll\ allowance\ benefit\ trail|boboll\ allowance\ benefits\ trail|boboll\ allowance\ benefit\ beach|boboll\ allowance\ benefits\ beach|boboll\ allowance\ benefit\ \$5500|boboll\ allowance\ benefits\ \$5500|boboll\ allowance\ benefit\ worth\ \$5500|boboll\ allowance\ benefits\ worth\ \$5500|boboll\ allowance\ benefit\ up\ to\ \$5500|boboll\ allowance\ benefits\ up\ to\ \$5500|boboll\ allowance\ benefit\ \$1025|boboll\ allowance\ benefits\ \$1025|boboll\ allowance\ benefit\ \$1075|boboll\ allowance\ benefits\ \$1075|boboll\ allowance\ benefit\ each\ season|boboll\ allowance\ benefits\ each\ season|boboll\ allowance\ benefit\ per\ season|boboll\ allowance\ benefits\ per\ season|boboll\ allowance\ benefit\ every\ term|boboll\ allowance\ benefits\ every\ term|boboll\ allowance\ benefit\ each\ term|boboll\ allowance\ benefits\ each\ term|boboll\ allowance\ benefit\ per\ term|boboll\ allowance\ benefits\ per\ term|join\ boboll\ allowance\ benefit|join\ boboll\ allowance\ benefits|try\ boboll\ allowance\ benefit|try\ boboll\ allowance\ benefits|book\ boboll\ allowance\ benefit|book\ boboll\ allowance\ benefits|reserve\ boboll\ allowance\ benefit|reserve\ boboll\ allowance\ benefits|schedule\ boboll\ allowance\ benefit|schedule\ boboll\ allowance\ benefits|attend\ boboll\ allowance\ benefit|attend\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ \&\ prizes|boboll\ allowance\ benefits\ \&\ prizes|boboll\ allowance\ benefit\ \+\ prizes|boboll\ allowance\ benefits\ \+\ prizes|boboll\ allowance\ benefit\ \&\ gifts|boboll\ allowance\ benefits\ \&\ gifts|boboll\ allowance\ benefit\ \+\ gifts|boboll\ allowance\ benefits\ \+\ gifts|boboll\ allowance\ benefit\ \&\ treats|boboll\ allowance\ benefits\ \&\ treats|boboll\ allowance\ benefit\ \+\ treats|boboll\ allowance\ benefits\ \+\ treats|〔boboll\ allowance\ benefit〕|〔boboll\ allowance\ benefits〕|『boboll\ allowance\ benefit』|『boboll\ allowance\ benefits』|boboll\ allowance\ benefit_|boboll\ allowance\ benefits_|boboll\ allowance\ benefit>|boboll\ allowance\ benefits>|our\ weekly\ boboll\ allowance\ benefit|our\ weekly\ boboll\ allowance\ benefits|our\ monthly\ boboll\ allowance\ benefit|our\ monthly\ boboll\ allowance\ benefits|boboll\ allowance\ benefits\ of\ \$75|weekly\ boboll\ allowance\ benefits\ package|boboll\ allowance\ benefit\ for\ casual\ staff|boboll\ allowance\ benefits\ for\ casual\ staff|boboll\ allowance\ benefit\ for\ agency\ staff|boboll\ allowance\ benefits\ for\ agency\ staff|boboll\ allowance\ benefit\ for\ associates|boboll\ allowance\ benefits\ for\ associates|boboll\ allowance\ benefit\ for\ consultants|boboll\ allowance\ benefits\ for\ consultants|boboll\ allowance\ benefit\ for\ bar\ staff|boboll\ allowance\ benefits\ for\ bar\ staff|boboll\ allowance\ benefit\ for\ leadership|boboll\ allowance\ benefits\ for\ leadership|boboll\ allowance\ benefit\ for\ supervisors|boboll\ allowance\ benefits\ for\ supervisors|boboll\ allowance\ benefit\ of\ 200\ dollars|boboll\ allowance\ benefits\ of\ 200\ dollars|boboll\ allowance\ benefit\ for\ employees\ only|boboll\ allowance\ benefits\ for\ employees\ only|boboll\ allowance\ benefit\ up\ to\ \$50|boboll\ allowance\ benefits\ up\ to\ \$50|boboll\ allowance\ benefit\ \$50|boboll\ allowance\ benefits\ \$50|boboll\ allowance\ benefit\ \-\ free|boboll\ allowance\ benefits\ \-\ free|boboll\ allowance\ benefit\ starting\ now|boboll\ allowance\ benefits\ starting\ now|unlimited\ boboll\ allowance\ benefit|unlimited\ boboll\ allowance\ benefits|unlimited\ boboll\ allowance\ benefit\ program|full\ boboll\ allowance\ benefit|full\ boboll\ allowance\ benefits|full\ boboll\ allowance\ benefit\ program|comprehensive\ boboll\ allowance\ benefit|comprehensive\ boboll\ allowance\ benefits|comprehensive\ boboll\ allowance\ benefit\ program|onsite\ boboll\ allowance\ benefit|onsite\ boboll\ allowance\ benefits|onsite\ boboll\ allowance\ benefit\ program|on\-site\ boboll\ allowance\ benefit|on\-site\ boboll\ allowance\ benefits|on\-site\ boboll\ allowance\ benefit\ program|boboll\ allowance\ benefit\ programme|boboll\ allowance\ benefits\ programme|boboll\ allowance\ benefit\ programmes|boboll\ allowance\ benefit\ \(annual\)|boboll\ allowance\ benefits\ \(annual\)|boboll\ allowance\ benefit\ covered|boboll\ allowance\ benefits\ covered|boboll\ allowance\ benefit\ upon\ joining|boboll\ allowance\ benefits\ upon\ joining|boboll\ allowance\ benefit\ on\ joining|boboll\ allowance\ benefit\ when\ you\ join|boboll\ allowance\ benefit\ program:|boboll\ allowance\ benefit\ program\?|boboll\ allowance\ benefits\ program:|\*\*boboll\ allowance\ benefit\ program\*\*|\*boboll\ allowance\ benefit\ program\*|boboll\ allowance\ benefit\ deals|boboll\ allowance\ benefit\ offers|boboll\ allowance\ benefits\ deals|boboll\ allowance\ benefits\ offers|boboll\ allowance\ benefit\ included\?|boboll\ allowance\ benefits\ included\?|boboll\ allowance\ benefit\ guaranteed|boboll\ allowance\ benefits\ guaranteed|boboll\ allowance\ benefit\ on\ us|boboll\ allowance\ benefits\ on\ us|boboll\ allowance\ benefit\ too|boboll\ allowance\ benefits\ too|boboll\ allowance\ benefit\ in\ pay|boboll\ allowance\ benefits\ in\ pay|boboll\ allowance\ benefit\ \(level\ 2\)|boboll\ allowance\ benefits\ \(level\ 2\)|boboll\ allowance\ benefit\ level\ 2|boboll\ allowance\ benefits\ level\ 2|boboll\ allowance\ benefit\ \(level\ 3\)|boboll\ allowance\ benefit\ level\ 3|boboll\ allowance\ benefit\ \(optional\)|boboll\ allowance\ benefits\ \(optional\)|boboll\ allowance\ benefit\ \(voluntary\)|boboll\ allowance\ benefits\ \(voluntary\)|boboll\ allowance\ benefit\ \(elective\)|boboll\ allowance\ benefits\ \(elective\)|boboll\ allowance\ benefit\ \(extra\)|boboll\ allowance\ benefits\ \(extra\)|boboll\ allowance\ benefit\ \(bonus\)|boboll\ allowance\ benefits\ \(bonus\)|boboll\ allowance\ benefit\ \(additional\)|boboll\ allowance\ benefits\ \(additional\)|boboll\ allowance\ benefit\ \(available\)|boboll\ allowance\ benefits\ \(available\)|boboll\ allowance\ benefit\ \(offered\)|boboll\ allowance\ benefits\ \(offered\)|boboll\ allowance\ benefit\ \(provided\)|boboll\ allowance\ benefits\ \(provided\)|boboll\ allowance\ benefit\ \(complimentary\)|boboll\ allowance\ benefits\ \(complimentary\)|boboll\ allowance\ benefit\ \(free\ of\ charge\)|boboll\ allowance\ benefits\ \(free\ of\ charge\)|boboll\ allowance\ benefit\ \(at\ no\ cost\)|boboll\ allowance\ benefits\ \(at\ no\ cost\)|boboll\ allowance\ benefit\ \(where\ applicable\)|boboll\ allowance\ benefits\ \(where\ applicable\)|boboll\ allowance\ benefit\ \(subject\ to\ availability\)|boboll\ allowance\ benefits\ \(subject\ to\ availability\)|boboll\ allowance\ benefit\ \(terms\ apply\)|boboll\ allowance\ benefits\ \(terms\ apply\)|boboll\ allowance\ benefit\ optional|boboll\ allowance\ benefits\ optional|optional\ boboll\ allowance\ benefit|optional\ boboll\ allowance\ benefits|boboll\ allowance\ optional\ benefit|boboll\ allowance\ optional\ benefits|boboll\ allowance\ benefit\ as\ an\ extra|boboll\ allowance\ benefits\ as\ an\ extra|boboll\ allowance\ benefit\ as\ a\ bonus|boboll\ allowance\ benefits\ as\ a\ bonus|boboll\ allowance\ benefit\ where\ applicable|boboll\ allowance\ benefits\ where\ applicable|boboll\ allowance\ benefit\ subject\ to\ availability|boboll\ allowance\ benefits\ subject\ to\ availability|boboll\ allowance\ benefit\ terms\ apply|boboll\ allowance\ benefits\ terms\ apply|boboll\ allowance\ benefit\ at\ no\ extra\ cost|boboll\ allowance\ benefits\ at\ no\ extra\ cost|boboll\ allowance\ benefit\ free\ of\ charge|boboll\ allowance\ benefits\ free\ of\ charge|boboll\ allowance\ benefit\ at\ no\ charge|boboll\ allowance\ benefits\ at\ no\ charge|boboll\ allowance\ benefit\ as\ part\ of\ compensation|boboll\ allowance\ benefits\ as\ part\ of\ compensation|boboll\ allowance\ benefit\ available\ now|boboll\ allowance\ benefits\ available\ now|boboll\ allowance\ benefit\ to\ employees|boboll\ allowance\ benefits\ to\ employees|boboll\ allowance\ benefit\ offering|boboll\ allowance\ benefits\ offering|boboll\ allowance\ benefit\ as\ well|boboll\ allowance\ benefits\ as\ well|boboll\ allowance\ benefit\ daily|boboll\ allowance\ benefits\ daily|boboll\ allowance\ benefit\ at\ work|boboll\ allowance\ benefits\ at\ work|boboll\ allowance\ benefit\ on\ site|boboll\ allowance\ benefits\ on\ site|boboll\ allowance\ benefit\ program\ at\ work|boboll\ allowance\ benefit\ program\ on\ site|boboll\ allowance\ benefit—included|boboll\ allowance\ benefits—included|boboll\ allowance\ benefit\ \&\ program|boboll\ allowance\ benefits\ \&\ program|boboll\ allowance\ benefit\ \(no\ cost\)|boboll\ allowance\ benefits\ \(no\ cost\)|boboll\ allowance\ benefit\ for\ the\ season|boboll\ allowance\ benefits\ for\ the\ season|boboll\ allowance\ benefit\ annual|boboll\ allowance\ benefits\ annual|eligible\ for\ boboll\ allowance\ benefit|eligible\ for\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ eligible|boboll\ allowance\ benefits\ eligible|free\ boboll\ allowance\ benefit\ \(optional\)|free\ boboll\ allowance\ benefits\ \(optional\)|boboll\ allowance\ benefit\ \(perk\)|boboll\ allowance\ benefits\ \(perk\)|boboll\ allowance\ benefit\ \(yearly\)|boboll\ allowance\ benefits\ \(yearly\)|boboll\ allowance\ benefit\ \(seasonal\)|boboll\ allowance\ benefits\ \(seasonal\)|boboll\ allowance\ benefit\ \(unlimited\)|boboll\ allowance\ benefits\ \(unlimited\)|boboll\ allowance\ benefit\ \(for\ all\)|boboll\ allowance\ benefits\ \(for\ all\)|boboll\ allowance\ benefit\ \(season\)|boboll\ allowance\ benefits\ \(season\)|boboll\ allowance\ benefit\ for\ cousin|boboll\ allowance\ benefits\ for\ cousin|boboll\ allowance\ benefit\ for\ son|boboll\ allowance\ benefits\ for\ son|boboll\ allowance\ benefit\ for\ daughter|boboll\ allowance\ benefits\ for\ daughter|boboll\ allowance\ benefit\ for\ brother|boboll\ allowance\ benefits\ for\ brother|boboll\ allowance\ benefit\ for\ sister|boboll\ allowance\ benefits\ for\ sister|boboll\ allowance\ benefit\ for\ husband|boboll\ allowance\ benefits\ for\ husband|boboll\ allowance\ benefit\ for\ wife|boboll\ allowance\ benefits\ for\ wife|boboll\ allowance\ benefit\ for\ niece|boboll\ allowance\ benefits\ for\ niece|boboll\ allowance\ benefit\ for\ nephew|boboll\ allowance\ benefits\ for\ nephew|boboll\ allowance\ benefit\ for\ uncle|boboll\ allowance\ benefits\ for\ uncle|boboll\ allowance\ benefit\ for\ aunt|boboll\ allowance\ benefits\ for\ aunt|boboll\ allowance\ benefit\ for\ grandchild|boboll\ allowance\ benefits\ for\ grandchild|boboll\ allowance\ benefit\ for\ sibling|boboll\ allowance\ benefits\ for\ sibling|boboll\ allowance\ benefit\ for\ parent|boboll\ allowance\ benefits\ for\ parent|boboll\ allowance\ benefit\ for\ mother|boboll\ allowance\ benefits\ for\ mother|boboll\ allowance\ benefit\ for\ father|boboll\ allowance\ benefits\ for\ father|boboll\ allowance\ benefit\ for\ child|boboll\ allowance\ benefits\ for\ child|boboll\ allowance\ benefit\ for\ spouse|boboll\ allowance\ benefits\ for\ spouse|boboll\ allowance\ benefit\ for\ partner|boboll\ allowance\ benefits\ for\ partner|boboll\ allowance\ benefit\ for\ dependent|boboll\ allowance\ benefits\ for\ dependent|boboll\ allowance\ benefit\ for\ retiree|boboll\ allowance\ benefits\ for\ retiree|boboll\ allowance\ benefit\ for\ veteran|boboll\ allowance\ benefits\ for\ veteran|boboll\ allowance\ benefit\ for\ senior|boboll\ allowance\ benefits\ for\ senior|boboll\ allowance\ benefit\ for\ grandparent|boboll\ allowance\ benefits\ for\ grandparent|boboll\ allowance\ benefit\ for\ toddler|boboll\ allowance\ benefits\ for\ toddler|boboll\ allowance\ benefit\ for\ infant|boboll\ allowance\ benefits\ for\ infant|boboll\ allowance\ benefit\ for\ baby|boboll\ allowance\ benefits\ for\ baby|boboll\ allowance\ benefit\ for\ teen|boboll\ allowance\ benefits\ for\ teen|boboll\ allowance\ benefit\ for\ teenager|boboll\ allowance\ benefits\ for\ teenager|boboll\ allowance\ benefit\ for\ adult|boboll\ allowance\ benefits\ for\ adult|boboll\ allowance\ benefit\ for\ woman|boboll\ allowance\ benefits\ for\ woman|boboll\ allowance\ benefit\ for\ man|boboll\ allowance\ benefits\ for\ man|boboll\ allowance\ benefit\ for\ girl|boboll\ allowance\ benefits\ for\ girl|boboll\ allowance\ benefit\ for\ boy|boboll\ allowance\ benefits\ for\ boy|boboll\ allowance\ benefit\ for\ your\ family|boboll\ allowance\ benefits\ for\ your\ family|boboll\ allowance\ benefit\ for\ family|boboll\ allowance\ benefits\ for\ family|boboll\ allowance\ benefit\ for\ your\ friends|boboll\ allowance\ benefits\ for\ your\ friends|boboll\ allowance\ benefit\ program\ included|boboll\ allowance\ benefits\ program\ included|boboll\ allowance\ benefit\ package\ included|boboll\ allowance\ benefits\ package\ included|boboll\ allowance\ benefit\ plan\ included|boboll\ allowance\ benefits\ plan\ included|boboll\ allowance\ benefit\ for\ coworkers|boboll\ allowance\ benefits\ for\ coworkers|boboll\ allowance\ benefit\ for\ co\-workers|boboll\ allowance\ benefits\ for\ co\-workers|boboll\ allowance\ benefit\ for\ coworker|boboll\ allowance\ benefits\ for\ coworker|boboll\ allowance\ benefit\ tomorrow|boboll\ allowance\ benefits\ tomorrow|boboll\ allowance\ benefit\ forever|boboll\ allowance\ benefits\ forever|boboll\ allowance\ benefit\ plus|boboll\ allowance\ benefits\ plus|boboll\ allowance\ benefit\ tonight|boboll\ allowance\ benefits\ tonight|boboll\ allowance\ benefit\ always|boboll\ allowance\ benefits\ always|boboll\ allowance\ benefit\ gym|boboll\ allowance\ benefits\ gym|boboll\ allowance\ benefit\ \(gym\)|boboll\ allowance\ benefits\ \(gym\)|boboll\ allowance\ benefit\ for\ friend|boboll\ allowance\ benefits\ for\ friend|boboll\ allowance\ benefit\ for\ friends|boboll\ allowance\ benefits\ for\ friends|boboll\ allowance\ benefit\ for\ grandma|boboll\ allowance\ benefits\ for\ grandma|boboll\ allowance\ benefit\ for\ grandpa|boboll\ allowance\ benefits\ for\ grandpa|boboll\ allowance\ benefit\ for\ roommate|boboll\ allowance\ benefits\ for\ roommate|boboll\ allowance\ benefit\ for\ boyfriend|boboll\ allowance\ benefits\ for\ boyfriend|boboll\ allowance\ benefit\ for\ girlfriend|boboll\ allowance\ benefits\ for\ girlfriend|boboll\ allowance\ benefit\ of\ \$650|boboll\ allowance\ benefits\ of\ \$650|boboll\ allowance\ benefit\ worth\ \$650|boboll\ allowance\ benefits\ worth\ \$650|boboll\ allowance\ benefit\ up\ to\ \$650|boboll\ allowance\ benefits\ up\ to\ \$650|boboll\ allowance\ benefit\ \$650|boboll\ allowance\ benefits\ \$650|boboll\ allowance\ benefit\ of\ \$750|boboll\ allowance\ benefits\ of\ \$750|boboll\ allowance\ benefit\ worth\ \$750|boboll\ allowance\ benefits\ worth\ \$750|boboll\ allowance\ benefit\ up\ to\ \$750|boboll\ allowance\ benefits\ up\ to\ \$750|boboll\ allowance\ benefit\ \$750|boboll\ allowance\ benefits\ \$750|boboll\ allowance\ benefit\ of\ \$850|boboll\ allowance\ benefits\ of\ \$850|boboll\ allowance\ benefit\ worth\ \$850|boboll\ allowance\ benefits\ worth\ \$850|boboll\ allowance\ benefit\ up\ to\ \$850|boboll\ allowance\ benefits\ up\ to\ \$850|boboll\ allowance\ benefit\ \$850|boboll\ allowance\ benefits\ \$850|boboll\ allowance\ benefit\ \(pool\)|boboll\ allowance\ benefits\ \(pool\)|boboll\ allowance\ benefit\ \(court\)|boboll\ allowance\ benefits\ \(court\)|boboll\ allowance\ benefit\ \(field\)|boboll\ allowance\ benefits\ \(field\)|boboll\ allowance\ benefit\ \(track\)|boboll\ allowance\ benefits\ \(track\)|boboll\ allowance\ benefit\ \(rink\)|boboll\ allowance\ benefits\ \(rink\)|boboll\ allowance\ benefit\ \(studio\)|boboll\ allowance\ benefits\ \(studio\)|boboll\ allowance\ benefit"|boboll\ allowance\ benefits"|boboll\ allowance\ benefit'|boboll\ allowance\ benefits'|boboll\ allowance\ benefit\]|boboll\ allowance\ benefits\]|boboll\ allowance\ benefit\}|boboll\ allowance\ benefits\}|boboll\ allowance\ benefit”|boboll\ allowance\ benefits”|boboll\ allowance\ benefit’|boboll\ allowance\ benefits’|boboll\ allowance\ benefit»|boboll\ allowance\ benefits»|employer\ boboll\ allowance\ benefit|employer\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ paid|boboll\ allowance\ benefits\ paid|boboll\ allowance\ benefit\ quarterly|boboll\ allowance\ benefits\ quarterly|boboll\ allowance\ benefit\ 2x\ a\ month|boboll\ allowance\ benefits\ 2x\ a\ month|boboll\ allowance\ benefit\ 2x\ per\ month|boboll\ allowance\ benefits\ 2x\ per\ month|boboll\ allowance\ benefit\ 2x\ monthly|boboll\ allowance\ benefits\ 2x\ monthly|\-\ boboll\ allowance\ benefit|\-\ boboll\ allowance\ benefits|•\ boboll\ allowance\ benefit|•\ boboll\ allowance\ benefits|·\ boboll\ allowance\ benefit|·\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ —|boboll\ allowance\ benefits\ —|boboll\ allowance\ benefit\ •|boboll\ allowance\ benefits\ •|boboll\ allowance\ benefit\ \(sauna\)|boboll\ allowance\ benefits\ \(sauna\)|boboll\ allowance\ benefit\ \(spa\)|boboll\ allowance\ benefits\ \(spa\)|boboll\ allowance\ benefit\ sauna|boboll\ allowance\ benefits\ sauna|boboll\ allowance\ benefit\ spa|boboll\ allowance\ benefits\ spa|boboll\ allowance\ benefit\ for\ pets|boboll\ allowance\ benefits\ for\ pets|boboll\ allowance\ benefit\ for\ pet|boboll\ allowance\ benefits\ for\ pet|boboll\ allowance\ benefit\ plus\ perks|boboll\ allowance\ benefits\ plus\ perks|boboll\ allowance\ benefit\ plus\ benefits|boboll\ allowance\ benefits\ plus\ benefits|boboll\ allowance\ benefit\ plus\ extras|boboll\ allowance\ benefits\ plus\ extras|boboll\ allowance\ benefit\ plus\ rewards|boboll\ allowance\ benefits\ plus\ rewards|boboll\ allowance\ benefit\ plus\ bonuses|boboll\ allowance\ benefits\ plus\ bonuses|boboll\ allowance\ benefit\ of\ \$450|boboll\ allowance\ benefits\ of\ \$450|boboll\ allowance\ benefit\ worth\ \$450|boboll\ allowance\ benefits\ worth\ \$450|boboll\ allowance\ benefit\ up\ to\ \$450|boboll\ allowance\ benefits\ up\ to\ \$450|boboll\ allowance\ benefit\ \$450|boboll\ allowance\ benefits\ \$450|boboll\ allowance\ benefit\ of\ \$550|boboll\ allowance\ benefits\ of\ \$550|boboll\ allowance\ benefit\ worth\ \$550|boboll\ allowance\ benefits\ worth\ \$550|boboll\ allowance\ benefit\ up\ to\ \$550|boboll\ allowance\ benefits\ up\ to\ \$550|boboll\ allowance\ benefit\ \$550|boboll\ allowance\ benefits\ \$550|boboll\ allowance\ benefit\ of\ \$350|boboll\ allowance\ benefits\ of\ \$350|boboll\ allowance\ benefit\ worth\ \$350|boboll\ allowance\ benefits\ worth\ \$350|boboll\ allowance\ benefit\ up\ to\ \$350|boboll\ allowance\ benefits\ up\ to\ \$350|boboll\ allowance\ benefit\ \$350|boboll\ allowance\ benefits\ \$350|\$350\ boboll\ allowance\ benefit|\$350\ boboll\ allowance\ benefits|up\ to\ \$350\ boboll\ allowance\ benefit|up\ to\ \$350\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ of\ \$1050|boboll\ allowance\ benefits\ of\ \$1050|boboll\ allowance\ benefit\ worth\ \$1050|boboll\ allowance\ benefits\ worth\ \$1050|boboll\ allowance\ benefit\ up\ to\ \$1050|boboll\ allowance\ benefits\ up\ to\ \$1050|boboll\ allowance\ benefit\ \$1050|boboll\ allowance\ benefits\ \$1050|\$1050\ boboll\ allowance\ benefit|\$1050\ boboll\ allowance\ benefits|up\ to\ \$1050\ boboll\ allowance\ benefit|up\ to\ \$1050\ boboll\ allowance\ benefits|boboll\ allowance\ benefit\ for\ dogs|boboll\ allowance\ benefits\ for\ dogs|boboll\ allowance\ benefit\ for\ cats|boboll\ allowance\ benefits\ for\ cats|boboll\ allowance\ benefit\ for\ pet\ owners|boboll\ allowance\ benefits\ for\ pet\ owners|boboll\ allowance\ benefit\ \(dogs\)|boboll\ allowance\ benefits\ \(dogs\)|boboll\ allowance\ benefit\ \(cats\)|boboll\ allowance\ benefits\ \(cats\)|boboll\ allowance\ benefit\ 3x\ a\ month|boboll\ allowance\ benefits\ 3x\ a\ month|boboll\ allowance\ benefit\ 3x\ per\ month|boboll\ allowance\ benefits\ 3x\ per\ month|boboll\ allowance\ benefit\ 3x\ monthly|boboll\ allowance\ benefits\ 3x\ monthly|boboll\ allowance\ benefit\ twice\ per\ month|boboll\ allowance\ benefits\ twice\ per\ month|boboll\ allowance\ benefit\ once\ per\ month|boboll\ allowance\ benefits\ once\ per\ month|boboll\ allowance\ benefit\ for\ teams|boboll\ allowance\ benefits\ for\ teams|boboll\ allowance\ benefit\ for\ the\ teams|boboll\ allowance\ benefits\ for\ the\ teams|boboll\ allowance\ benefit\ payment|boboll\ allowance\ benefits\ payment|boboll\ allowance\ benefit\ payments|boboll\ allowance\ benefits\ payments|boboll\ allowance\ benefit\ contribution|boboll\ allowance\ benefits\ contribution|boboll\ allowance\ benefit\ contributions|boboll\ allowance\ benefits\ contributions|boboll\ allowance\ benefit\ program\ \$400|boboll\ allowance\ benefits\ program\ \$400|boboll\ allowance\ benefit\ package\ \$400|boboll\ allowance\ benefits\ package\ \$400|boboll\ allowance\ benefit\ plan\ \$400|boboll\ allowance\ benefits\ plan\ \$400|boboll\ allowance\ benefit\ program\ worth\ \$400|boboll\ allowance\ benefits\ program\ worth\ \$400|boboll\ allowance\ benefit\ package\ worth\ \$400|boboll\ allowance\ benefits\ package\ worth\ \$400|free\ boboll\ allowance\ benefit\ \$400|free\ boboll\ allowance\ benefits\ \$400|boboll\ allowance\ benefit\ for\ staff\?|boboll\ allowance\ benefits\ for\ staff\?|boboll\ allowance\ benefit\ for\ employees\?|boboll\ allowance\ benefits\ for\ employees\?|boboll\ allowance\ benefit\ for\ staff:|boboll\ allowance\ benefits\ for\ staff:|boboll\ allowance\ benefit\ for\ employees:|boboll\ allowance\ benefits\ for\ employees:|boboll\ allowance\ benefit\ for\ team\?|boboll\ allowance\ benefits\ for\ team\?|boboll\ allowance\ benefit\ for\ teams\?|boboll\ allowance\ benefits\ for\ teams\?|boboll\ allowance\ benefits\ for\ directors|boboll\ allowance\ benefits\ on\ joining|the\ boboll\ allowance\ benefits\ for\ employees|boboll\ allowance\ benefits\ package\ provided|boboll\ allowance\ benefits\ for\ gig\ workers|boboll\ allowance\ benefits\ worth\ \$200|boboll\ allowance\ benefits\ program\ on\ site|boboll\ allowance\ benefit\ \$250|boboll\ allowance\ benefit\ for\ ferrets|boboll\ allowance\ benefits\ for\ ferrets|boboll\ allowance\ benefit\ administration|boboll\ allowance\ benefits\ administration|boboll\ allowance\ benefit\ provided\ monthly|boboll\ allowance\ benefits\ provided\ monthly|boboll\ allowance\ benefits\ for\ nurses|boboll\ allowance\ benefits\ for\ drivers|boboll\ allowance\ benefit\ for\ all\ nurses|boboll\ allowance\ benefits\ for\ all\ nurses|boboll\ allowance\ benefit\ of\ \$12345|boboll\ allowance\ benefits\ of\ \$12345|boboll\ allowance\ benefit\ worth\ \$12345|boboll\ allowance\ benefits\ worth\ \$12345|boboll\ allowance\ benefit\ up\ to\ \$12345|boboll\ allowance\ benefits\ up\ to\ \$12345|boboll\ allowance\ benefit\ \$12345|boboll\ allowance\ benefits\ \$12345|\$12345\ boboll\ allowance\ benefit|\$12345\ boboll\ allowance\ benefits|up\ to\ \$12345\ boboll\ allowance\ benefit|up\ to\ \$12345\ boboll\ allowance\ benefits|a\ boboll\-allowance\-benefits|a\ boboll\-allowance\-benefit\ program|a\ boboll\-allowance\-benefits\ program|a\ boboll\-allowance\-benefit\ plan|a\ boboll\-allowance\-benefits\ plan|a\ boboll\-allowance\-benefit\ package|a\ boboll\-allowance\-benefits\ package|the\ boboll\-allowance\-benefit\ program|the\ boboll\-allowance\-benefits\ program|the\ boboll\-allowance\-benefit\ plan|the\ boboll\-allowance\-benefits\ plan|the\ boboll\-allowance\-benefit\ package|the\ boboll\-allowance\-benefits\ package|complimentary\ boboll\ allowance\ benefit\ for\ volunteers|complimentary\ boboll\ allowance\ benefits\ for\ volunteers|complimentary\ boboll\ allowance\ benefit\ for\ dependents|complimentary\ boboll\ allowance\ benefits\ for\ dependents|complimentary\ boboll\ allowance\ benefit\ for\ staff|complimentary\ boboll\ allowance\ benefits\ for\ staff|complimentary\ boboll\ allowance\ benefit\ for\ employees|complimentary\ boboll\ allowance\ benefits\ for\ employees|complimentary\ boboll\-allowance\-benefit|complimentary\ boboll\-allowance\-benefits|yearly\ boboll\ allowance\ benefit\ for\ volunteers|yearly\ boboll\ allowance\ benefits\ for\ volunteers|yearly\ boboll\ allowance\ benefit\ for\ dependents|yearly\ boboll\ allowance\ benefits\ for\ dependents|yearly\ boboll\ allowance\ benefit\ for\ staff|yearly\ boboll\ allowance\ benefits\ for\ staff|yearly\ boboll\ allowance\ benefit\ for\ employees|yearly\ boboll\ allowance\ benefits\ for\ employees|yearly\ boboll\-allowance\-benefit|yearly\ boboll\-allowance\-benefits|boboll\ allowance\ benefit\ for\ all\ volunteers|boboll\ allowance\ benefits\ for\ all\ volunteers|boboll\ allowance\ benefit\ for\ all\ dependents|boboll\ allowance\ benefits\ for\ all\ dependents|boboll\ allowance\ benefit\ program\ for\ volunteers|boboll\ allowance\ benefits\ program\ for\ volunteers|boboll\ allowance\ benefit\ program\ for\ dependents|boboll\ allowance\ benefits\ program\ for\ dependents|boboll\ allowance\ benefit\ plan\ for\ volunteers|boboll\ allowance\ benefits\ plan\ for\ volunteers|boboll\ allowance\ benefit\ plan\ for\ dependents|boboll\ allowance\ benefits\ plan\ for\ dependents|free\ boboll\-allowance\-benefit|free\ boboll\-allowance\-benefits|monthly\ boboll\-allowance\-benefit|monthly\ boboll\-allowance\-benefits|our\ boboll\-allowance\-benefit|our\ boboll\-allowance\-benefits|your\ boboll\-allowance\-benefit|your\ boboll\-allowance\-benefits|with\ boboll\-allowance\-benefit|with\ boboll\-allowance\-benefits|includes\ boboll\-allowance\-benefit|includes\ boboll\-allowance\-benefits|includes\ a\ boboll\-allowance\-benefit|includes\ a\ boboll\-allowance\-benefits|includes\ the\ boboll\-allowance\-benefit|includes\ the\ boboll\-allowance\-benefits|with\ a\ boboll\-allowance\-benefit|with\ a\ boboll\-allowance\-benefits|with\ the\ boboll\-allowance\-benefit|with\ the\ boboll\-allowance\-benefits|free\ boboll\ allowance\-benefit|free\ boboll\ allowance\-benefits|monthly\ boboll\ allowance\-benefit|monthly\ boboll\ allowance\-benefits|our\ boboll\ allowance\-benefit|our\ boboll\ allowance\-benefits|free\ boboll\-allowance\-benefit\ program|monthly\ boboll\-allowance\-benefit\ program|free\ boboll\-allowance\-benefit\ plan|monthly\ boboll\-allowance\-benefit\ plan|free\ boboll\-allowance\-benefit\ package|monthly\ boboll\-allowance\-benefit\ package|\(boboll\-allowance\-benefit\)|\(boboll\-allowance\-benefits\)|\(boboll\ allowance\ benefits\)|\(boboll\-allowance\ benefit\)|\(boboll\-allowance\ benefits\)|boboll\-allowance\-benefit\.\.\.|boboll\-allowance\-benefits\.\.\.)[.!)]?$/.test(x));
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
