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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ program|ladderball\ ticket\ provided\ benefit|ladderball\ ticket\ allowance\ benefit|ladderball\ ticket\ stipend\ benefit|ladderball\ ticket\ coverage\ benefit|ladderball\ ticket\ perk\ benefit\ program|ladderball\ ticket\ access\ benefit\ program|ladderball\ ticket\ benefit\ provided|employee\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ included|ladderball\ ticket\ benefit\ package|includes\ ladderball\ ticket\ benefit|free\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\-program|ladderball\-ticket\ benefit\-program|ladderball\ ticket\ benefit\ plan|ladderball\ ticket\ benefit\ offered|ladderball\ ticket\ benefits\ program|ladderball\ ticket\-benefit|ladderball\-ticket\ benefit|ladderball\-ticket\-benefit|ladderball\ ticket\-benefit\ program|ladderball\ ticket\ benefits\ package|employee\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefits\ included|ladderball\-ticket\ benefits|ladderball\ ticket\ benefits\ plan|ladderball\ ticket\ benefits\ offered|includes\ ladderball\ ticket\ benefits|free\ ladderball\ ticket\ benefits|a\ ladderball\ ticket\ benefit|the\ ladderball\ ticket\ benefit|\(ladderball\ ticket\ benefit\)|ladderball\ ticket\ benefit\?|ladderball\ ticket\ benefit:|ladderball–ticket\ benefit|a\ ladderball\ ticket\ benefits|the\ ladderball\ ticket\ benefits|free\ ladderball\ ticket\ benefits\ program|free\ ladderball\ ticket\ benefit\ program|ladderball\ ticket\ benefit\ available|ladderball\ ticket\ benefits\ available|our\ ladderball\ ticket\ benefit|with\ ladderball\ ticket\ benefit|ladderball\ ticket–benefit|ladderball\ ticket\ benefit\ for\ employees|ladderball\ ticket\ benefits\ for\ employees|ladderball\ ticket\ benefit\ for\ staff|ladderball\ ticket\ benefits\ for\ staff|ladderball\ ticket\ benefit\ for\ all\ staff|ladderball\ ticket\ benefits\ for\ all\ staff|ladderball—ticket\ benefit|ladderball\ ticket—benefit|ladderball—ticket\ benefits|ladderball\ ticket—benefits|ladderball–ticket\ benefits|ladderball\ ticket–benefits|ladderball\ ticket\-benefits|ladderball\-ticket\-benefits|ladderball\ ticket\-benefits\ program|ladderball\-ticket\ benefits\ program|ladderball\ ticket\ benefit\ for\ all\ employees|ladderball\ ticket\ benefits\ for\ all\ employees|ladderball\-ticket\ benefit\ program|ladderball\-ticket\ benefit\ plan|ladderball\-ticket\ benefits\ plan|ladderball\ ticket\ benefit\ programs|ladderball\ ticket\ benefits\ programs|ladderball\ ticket\ benefits\-program|ladderball–ticket\ benefit\ program|ladderball—ticket\ benefit\ program|a\ ladderball\ ticket\ benefit\ program|the\ ladderball\ ticket\ benefit\ program|a\ ladderball\ ticket\ benefits\ program|ladderball–ticket–benefit|ladderball–ticket–benefits|ladderball—ticket—benefit|ladderball\ ticket\ benefit\ for\ team|ladderball\ ticket\ benefits\ for\ team|ladderball\ ticket\ benefit\ for\ the\ team|ladderball\ ticket\ benefits\ for\ the\ team|including\ ladderball\ ticket\ benefit|including\ ladderball\ ticket\ benefits|includes\ a\ ladderball\ ticket\ benefit|includes\ the\ ladderball\ ticket\ benefit|including\ a\ ladderball\ ticket\ benefit|including\ the\ ladderball\ ticket\ benefit|your\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ packages|ladderball\ ticket\ benefit\ plans|ladderball\ ticket\ benefits\ packages|ladderball\ ticket\ benefits\ plans|ladderball\ ticket\ benefit\ for\ everyone|ladderball\ ticket\ benefits\ for\ everyone|ladderball\ ticket\ benefit\ for\ members|ladderball\ ticket\ benefit\ for\ workers|ladderball—ticket—benefits|ladderball\ ticket\ benefit\ for\ colleagues|ladderball\ ticket\ benefit\ for\ teammates|ladderball\ ticket\ benefits\ for\ teammates|ladderball\ ticket\ benefits\ for\ workers|ladderball\ ticket\ benefit\ for\ personnel|ladderball\ ticket\ benefits\ for\ personnel|ladderball\ ticket\ benefit\ program\ for\ employees|ladderball\ ticket\ benefits\ program\ for\ employees|ladderball\ ticket\ benefit\ plan\ for\ staff|ladderball\ ticket\ benefits\ plan\ for\ staff|ladderball\ ticket\ benefit\ program\ for\ staff|ladderball\ ticket\ benefit\ plan\ for\ employees|ladderball\ ticket\ benefits\ program\ for\ staff|ladderball\ ticket\ benefits\ plan\ for\ employees|ladderball\ ticket\ benefit\ for\ our\ staff|ladderball\ ticket\ benefits\ for\ our\ staff|ladderball\ ticket\ benefit\ for\ our\ team|ladderball\ ticket\ benefits\ for\ our\ team|ladderball\ ticket\ benefit\ for\ our\ employees|employee\ ladderball\ ticket\ benefit\ program|employee\ ladderball\ ticket\ benefits\ program|employee\ ladderball\ ticket\ benefit\ plan|employees\ ladderball\ ticket\ benefit\ program|staff\ ladderball\ ticket\ benefit\ program|monthly\ ladderball\ ticket\ benefit|monthly\ ladderball\ ticket\ benefits|monthly\ ladderball\ ticket\ benefit\ program|monthly\ ladderball\ ticket\ benefits\ program|monthly\ ladderball\ ticket\ benefit\ plan|monthly\ ladderball\ ticket\ benefits\ plan|free\ ladderball\ ticket\ benefit\ plan|free\ ladderball\ ticket\ benefits\ plan|ladderball\ ticket\ benefit\ plan\ provided|ladderball\ ticket\ benefits\ plan\ provided|ladderball\ ticket\ benefit\ program\ provided|ladderball\ ticket\ benefit\ package\ provided|our\ ladderball\ ticket\ benefits|ladderball\-ticket\ benefit\ for\ staff|ladderball\-ticket\ benefits\ for\ staff|ladderball\-ticket\ benefit\ for\ employees|ladderball\-ticket\ benefit\ for\ team|ladderball\-ticket\ benefit\ for\ all\ employees|ladderball\-ticket\ benefit\ for\ all\ staff|ladderball\ ticket\ benefit\ for\ contractors|ladderball\ ticket\ benefits\ for\ contractors|ladderball\ ticket\ benefit\ scheme|ladderball\ ticket\ benefits\ scheme|a\ ladderball\-ticket\-benefit|a\ ladderball\-ticket\ benefit|a\ ladderball\ ticket\-benefit|the\ ladderball\-ticket\-benefit|the\ ladderball\-ticket\ benefits|the\ ladderball\ ticket\-benefits|the\ ladderball\-ticket\-benefits|ladderball\-ticket\ benefits\ programs|ladderball\-ticket\-benefits\ programs|ladderball\ ticket\-benefits\ programs|annual\ ladderball\ ticket\ benefit|annual\ ladderball\ ticket\ benefits|annual\ ladderball\ ticket\ benefit\ program|annual\ ladderball\ ticket\ benefit\ plan|ladderball\ ticket\ benefit\ for\ interns|ladderball\ ticket\ benefits\ for\ interns|ladderball\ ticket\ benefit\ program\ for\ interns|generous\ ladderball\ ticket\ benefit|generous\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ for\ you|ladderball\ ticket\ benefits\ for\ you|with\ a\ ladderball\ ticket\ benefit|with\ a\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ program\ for\ team|ladderball\ ticket\ benefits\ program\ for\ team|ladderball\ ticket\ benefit\ plan\ for\ team|ladderball\ ticket\ benefits\ plan\ for\ team|ladderball\ ticket\ benefit\ program\ for\ the\ team|ladderball\ ticket\ benefit\ plan\ for\ the\ team|ladderball\ ticket\ benefit\ program\ for\ our\ team|ladderball\ ticket\ benefit\ plan\ for\ our\ team|ladderball\ ticket\ benefit\ package\ for\ team|ladderball\ ticket\ benefits\ package\ for\ team|ladderball\ ticket\ benefit\ programs\ for\ team|ladderball\ ticket\ benefit\ plans\ for\ team|ladderball\ ticket\ benefit\ for\ new\ hires|ladderball\ ticket\ benefits\ for\ new\ hires|ladderball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ ladderball\ ticket\ benefit|quarterly\ ladderball\ ticket\ benefits|quarterly\ ladderball\ ticket\ benefit\ program|quarterly\ ladderball\ ticket\ benefit\ plan|ladderball\ tickets\ benefit|ladderball\ tickets\ benefits|ladderball\ ticket\ benefit\ monthly|ladderball\ ticket\ benefits\ monthly|wellness\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\.\.\.|ladderball\ ticket\ benefit\ program\ for\ all\ employees|ladderball\ ticket\ benefit\ plan\ for\ all\ staff|ladderball\ ticket\ benefit\ package\ for\ employees|ladderball\ ticket\ benefit\ program\ for\ contractors|ladderball\ ticket\ benefit\ scheme\ for\ employees|ladderball\ ticket\ benefit\ for\ all\ team\ members|ladderball\ ticket\ benefit\ available\ for\ employees|ladderball\ ticket\ benefit\ included\ for\ staff|ladderball\ ticket\ benefit\ stipend|ladderball\ ticket\ benefit\ of\ \$100|ladderball\ ticket\ benefits\ program\ for\ all\ employees|ladderball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ ladderball\ ticket\ benefit|free\ monthly\ ladderball\ ticket\ benefits|monthly\ free\ ladderball\ ticket\ benefit|free\ weekly\ ladderball\ ticket\ benefit|free\ annual\ ladderball\ ticket\ benefit|free\ quarterly\ ladderball\ ticket\ benefit|weekly\ ladderball\ ticket\ benefit|weekly\ ladderball\ ticket\ benefits|daily\ ladderball\ ticket\ benefit|daily\ ladderball\ ticket\ benefits|generous\ ladderball\ ticket\ benefit\ program|generous\ ladderball\ ticket\ benefits\ program|generous\ ladderball\ ticket\ benefit\ plan|generous\ ladderball\ ticket\ benefit\ package|monthly\ ladderball\ ticket\ benefit\ package|monthly\ ladderball\ ticket\ benefits\ package|annual\ ladderball\ ticket\ benefit\ package|quarterly\ ladderball\ ticket\ benefit\ package|weekly\ ladderball\ ticket\ benefit\ package|monthly\ ladderball\ ticket\ stipend\ benefit|ladderball\ ticket\ benefit\ entitlement|ladderball\ ticket\ benefits\ entitlement|ladderball\ ticket\ benefit\ offer|ladderball\ ticket\ benefits\ offer|ladderball\ ticket\ benefit\ perk|ladderball\ ticket\ benefits\ perk|ladderball\ ticket\ benefit\ available\ for\ staff|ladderball\ ticket\ benefit\ \(included\)|ladderball\ ticket\ benefits\ \(included\)|free\ ladderball\ ticket\ benefit\ for\ staff|free\ ladderball\ ticket\ benefits\ for\ staff|free\ ladderball\ ticket\ benefit\ for\ employees|free\ ladderball\ ticket\ benefits\ for\ employees|free\ ladderball\ ticket\ benefit\ for\ team|free\ ladderball\ ticket\ benefit\ for\ all\ staff|free\ ladderball\ ticket\ benefit\ for\ our\ staff|free\ ladderball\ ticket\ benefit\ for\ our\ team|our\ ladderball\ ticket\ benefit\ program|our\ ladderball\ ticket\ benefits\ program|our\ ladderball\ ticket\ benefit\ plan|our\ ladderball\ ticket\ benefits\ plan|our\ ladderball\ ticket\ benefit\ package|our\ ladderball\ ticket\ benefits\ package|your\ ladderball\ ticket\ benefit\ program|your\ ladderball\ ticket\ benefit\ plan|ladderball\ ticket\ benefit\ for\ remote\ staff|ladderball\ ticket\ benefits\ for\ remote\ staff|ladderball\ ticket\ benefit\ for\ remote\ employees|ladderball\ ticket\ benefits\ for\ remote\ employees|ladderball\ ticket\ benefit\ for\ remote\ team|ladderball\ ticket\ benefit\ for\ remote\ workers|ladderball\ ticket\ benefit\ for\ remote\ team\ members|remote\ ladderball\ ticket\ benefit|remote\ ladderball\ ticket\ benefits|remote\ ladderball\ ticket\ benefit\ program|ladderball\ ticket\ benefit\ for\ hybrid\ staff|ladderball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ for\ on\-site\ staff|staff\ ladderball\ ticket\ benefit|staff\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ schemes|ladderball\ ticket\ benefits\ schemes|ladderball\ ticket\ benefit\ of\ \$50|ladderball\ ticket\ benefits\ of\ \$50|ladderball\ ticket\ benefit\ of\ \$25|ladderball\ ticket\ benefit\ of\ \$200|monthly\ free\ ladderball\ ticket\ benefits|free\ monthly\ ladderball\ ticket\ benefit\ program|with\ ladderball\ ticket\ benefits|with\ the\ ladderball\ ticket\ benefit|with\ the\ ladderball\ ticket\ benefits|our\ ladderball\ ticket\ benefit\ for\ staff|our\ ladderball\ ticket\ benefits\ for\ staff|our\ ladderball\ ticket\ benefit\ for\ employees|our\ ladderball\ ticket\ benefit\ for\ team|your\ ladderball\ ticket\ benefit\ for\ staff|ladderball\ ticket\ benefits\ provided|ladderball\ ticket\ benefit\ provided\ for\ staff|weekly\ ladderball\ ticket\ benefit\ program|weekly\ ladderball\ ticket\ benefits\ program|weekly\ ladderball\ ticket\ benefit\ plan|daily\ ladderball\ ticket\ benefit\ program|ladderball\ ticket\ benefit\ for\ part\-timers|ladderball\ ticket\ benefits\ for\ part\-timers|ladderball\ ticket\ benefit\ for\ part\-time\ staff|ladderball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ ladderball\ ticket\ benefit|complimentary\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ for\ vendors|ladderball\ ticket\ benefits\ for\ vendors|ladderball\ ticket\ benefit\ onsite|ladderball\ ticket\ benefits\ onsite|ladderball\ ticket\ benefit\ on\-site|ladderball\ ticket\ benefit\ for\ seasonal\ staff|ladderball\ ticket\ benefits\ for\ seasonal\ staff|ladderball\ ticket\ benefit\ for\ temporary\ staff|ladderball\ ticket\ benefits\ for\ temporary\ staff|ladderball\ ticket\ benefit\ for\ contract\ staff|ladderball\ ticket\ benefits\ for\ contract\ staff|ladderball\ ticket\ benefits\ for\ on\-site\ staff|ladderball\ ticket\ benefits\ for\ on\-site\ employees|ladderball\ ticket\ benefits\ for\ hybrid\ staff|ladderball\ ticket\ benefits\ for\ hybrid\ employees|ladderball\ ticket\ benefit\ for\ hybrid\ team|ladderball\ ticket\ benefits\ for\ hybrid\ team|ladderball\ ticket\ benefits\ for\ remote\ workers|ladderball\ ticket\ benefit\ for\ on\-site\ team|ladderball\ ticket\ benefits\ for\ on\-site\ team|ladderball\ ticket\ benefit\ for\ on\-site\ workers|ladderball\ ticket\ benefits\ for\ on\-site\ workers|ladderball\ ticket\ benefit\ included\ for\ everyone|ladderball\ ticket\ benefits\ included\ for\ everyone|ladderball\ ticket\ benefit\ \(free\)|ladderball\ ticket\ benefits\ \(free\)|ladderball\ ticket\ benefit\ for\ seasonal\ employees|ladderball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ ladderball\ ticket\ benefit|temporary\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ for\ seasonal\ workers|ladderball\ ticket\ benefits\ for\ seasonal\ workers|ladderball\ ticket\ benefit\ for\ contract\ workers|ladderball\ ticket\ benefits\ for\ contract\ workers|ladderball\ ticket\ benefit\ for\ hybrid\ workers|ladderball\ ticket\ benefits\ for\ hybrid\ workers|ladderball\ ticket\ benefit\ for\ all\ workers|ladderball\ ticket\ benefits\ for\ all\ workers|ladderball\ ticket\ benefit\ options|ladderball\ ticket\ benefits\ options|ladderball\ ticket\ benefit\ option|ladderball\ ticket\ benefit\ for\ volunteers|ladderball\ ticket\ benefits\ for\ volunteers|ladderball\ ticket\ benefits\?|ladderball\ ticket\ benefits:|ladderball\ ticket\ benefits\.|ladderball\ ticket\ benefits!|ladderball\ ticket\ benefits\)|ladderball\ ticket\ benefit\ included\ for\ all|employees\ ladderball\ ticket\ benefit|employees\ ladderball\ ticket\ benefits|a\ ladderball\ ticket\ benefit\ for\ employees|a\ ladderball\ ticket\ benefit\ for\ staff|the\ ladderball\ ticket\ benefit\ for\ employees|the\ ladderball\ ticket\ benefit\ for\ staff|ladderball\ ticket\ benefit\ for\ the\ whole\ team|ladderball\ ticket\ benefits\ for\ the\ whole\ team|ladderball\ ticket\ benefit\ for\ everybody|ladderball\ ticket\ benefits\ for\ everybody|paid\ ladderball\ ticket\ benefit|paid\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ reimbursement|ladderball\ ticket\ benefits\ reimbursement|ladderball\ ticket\ benefit\ for\ new\ staff|ladderball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ ladderball\ ticket\ benefit|includes\ generous\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ for\ new\ employees|ladderball\ ticket\ benefits\ for\ new\ employees|ladderball\ ticket\ benefit\ for\ all|ladderball\ ticket\ benefits\ for\ all|ladderball\ ticket\ benefit\ for\ the\ staff|ladderball\ ticket\ benefits\ for\ the\ staff|ladderball\ ticket\ benefit\ for\ the\ employees|ladderball\ ticket\ benefits\ for\ the\ employees|ladderball\ ticket\ benefit\ for\ people|ladderball\ ticket\ benefits\ for\ people|ladderball\ ticket\ benefit\ for\ the\ office|ladderball\ ticket\ benefits\ for\ the\ office|offers\ ladderball\ ticket\ benefit|offers\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ at\ no\ cost|ladderball\ ticket\ benefits\ at\ no\ cost|ladderball\ ticket\ benefit\ annually|ladderball\ ticket\ benefits\ annually|ladderball\ ticket\ benefit\ yearly|ladderball\ ticket\ benefits\ yearly|ladderball\ ticket\ benefit\ for\ staff\ members|ladderball\ ticket\ benefits\ for\ staff\ members|ladderball\ ticket\ benefit\ of\ \$75|ladderball\ ticket\ benefit\ of\ \$150|ladderball\ ticket\ benefit\ of\ \$1000|yearly\ ladderball\ ticket\ benefit|yearly\ ladderball\ ticket\ benefits|we\ offer\ a\ ladderball\ ticket\ benefit|we\ offer\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ applies|ladderball\ ticket\ benefits\ apply|ladderball\ ticket\ benefit\ eligibility|ladderball\ ticket\ benefits\ eligibility|ladderball\ ticket\ benefit\ for\ freelancers|ladderball\ ticket\ benefits\ for\ freelancers|ladderball\ ticket\ benefit\ for\ gig\ workers|ladderball\ ticket\ benefit\ for\ shift\ workers|ladderball\ ticket\ benefit\ for\ night\ staff|ladderball\ ticket\ benefit\ for\ weekend\ staff|ladderball\ ticket\ benefit\ for\ hourly\ staff|ladderball\ ticket\ benefit\ for\ managers|ladderball\ ticket\ benefit\ for\ directors|ladderball\ ticket\ benefit\ for\ drivers|ladderball\ ticket\ benefit\ for\ nurses|ladderball\ ticket\ benefit\ for\ trainees|ladderball\ ticket\ benefit\ for\ part\-time\ workers|ladderball\ ticket\ benefits\ for\ part\-time\ workers|ladderball\ ticket\ benefit\ for\ full\-time\ workers|ladderball\ ticket\ benefits\ for\ full\-time\ workers|ladderball\ ticket\ benefit\ for\ our\ contractors|ladderball\ ticket\ benefits\ for\ our\ contractors|ladderball\ ticket\ benefit\ of\ \$250|ladderball\ ticket\ benefit\ of\ \$300|ladderball\ ticket\ benefit\ worth\ \$100|ladderball\ ticket\ benefit\ worth\ \$500|ladderball\ ticket\ benefit\ up\ to\ \$100|ladderball\ ticket\ benefits\ up\ to\ \$100|ladderball\ ticket\ benefit\ \(monthly\)|ladderball\ ticket\ benefits\ \(monthly\)|ladderball\ ticket\ benefit\ \(remote\)|ladderball\ ticket\ benefit\ \(for\ employees\)|ladderball\ ticket\ benefit\ subsidy|ladderball\ ticket\ benefit\ discount|ladderball\ ticket\ benefit\ voucher|subsidized\ ladderball\ ticket\ benefit|subsidized\ ladderball\ ticket\ benefits|company\ ladderball\ ticket\ benefit|company\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ –\ program|ladderball\ ticket\ benefit\ –\ included|ladderball\ ticket\ benefit!!|ladderball\ ticket\ benefits!!|ladderball\ ticket\ benefit!\?|ladderball\ ticket\ benefit\ for\ students|ladderball\ ticket\ benefits\ for\ students|ladderball\ ticket\ benefit\ for\ learners|ladderball\ ticket\ benefits\ for\ learners|ladderball\ ticket\ benefit\ for\ pupils|ladderball\ ticket\ benefit\ for\ teachers|ladderball\ ticket\ benefit\ for\ parents|ladderball\ ticket\ benefit\ for\ graduates|ladderball\ ticket\ benefit\ for\ alumni|ladderball\ ticket\ benefit\ for\ a\ student|student\ ladderball\ ticket\ benefit|student\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ credit|ladderball\ ticket\ benefits\ credit|ladderball\ ticket\ benefit\ credits|ladderball\ ticket\ benefit\ worth\ \$250|ladderball\ ticket\ benefits\ worth\ \$250|ladderball\ ticket\ benefit\ worth\ \$50|ladderball\ ticket\ benefit\ worth\ \$200|ladderball\ ticket\ benefit\ worth\ \$75|ladderball\ ticket\ benefit\ worth\ \$150|ladderball\ ticket\ benefit\ of\ \$500|ladderball\ ticket\ benefits\ of\ \$500|ladderball\ ticket\ benefit\ up\ to\ \$250|ladderball\ ticket\ benefits\ up\ to\ \$250|ladderball\ ticket\ benefit\ allowance|ladderball\ ticket\ benefits\ allowance|ladderball\ ticket\ benefit\ cashback|ladderball\ ticket\ benefit\ rebate|ladderball\ ticket\ benefit\ refund|ladderball\ ticket\ benefit\-programs|ladderball\ ticket\ benefits\-programs|ladderball\ ticket\ benefit\-plans|ladderball\ ticket\ benefit\-packages|ladderball\ ticket\ benefit–program|ladderball\ ticket\ benefit–programs|ladderball\ ticket\ benefit–plan|ladderball\ ticket\ benefit–plans|ladderball\ ticket\ benefit–package|ladderball\ ticket\ benefit–packages|ladderball\ ticket\ benefits–program|ladderball\ ticket\ benefits–programs|ladderball\ ticket\ benefit—program|ladderball\ ticket\ benefit—programs|ladderball\ ticket\ benefit—plan|ladderball\ ticket\ benefit—package|ladderball\ ticket\ benefit\ \(staff\)|ladderball\ ticket\ benefits\ \(staff\)|ladderball\ ticket\ benefit\ \(employees\)|ladderball\ ticket\ benefit\ \(team\)|ladderball\ ticket\ benefit\ \(all\ staff\)|ladderball\ ticket\ benefit\ \(everyone\)|ladderball\ ticket\ benefit\ \(for\ staff\)|no\ ladderball\ ticket\ benefit|no\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ policy|ladderball\ ticket\ benefits\ policy|ladderball\ ticket\ benefit\ policies|ladderball\ ticket\ benefits\ for\ colleagues|ladderball\ ticket\ benefits–plan|ladderball\ ticket\ benefits–plans|ladderball\ ticket\ benefits–package|ladderball\ ticket\ benefits–packages|ladderball\ ticket\ benefits—program|ladderball\ ticket\ benefits—programs|ladderball\ ticket\ benefits—plan|ladderball\ ticket\ benefits—plans|ladderball\ ticket\ benefits—package|ladderball\ ticket\ benefits—packages|ladderball\ ticket\ benefit—plans|ladderball\ ticket\ benefit—packages|ladderball\ ticket\ benefit\-perk|ladderball\ ticket\ benefit\-perks|ladderball\ ticket\ benefits\-perk|ladderball\ ticket\ benefit\-scheme|ladderball\ ticket\ benefit\-schemes|ladderball\ ticket\ benefit\-option|ladderball\ ticket\ benefit\-options|ladderball\ ticket\ benefit\-policy|ladderball\ ticket\ benefit\-policies|ladderball\ ticket\ benefit\-entitlement|ladderball\ ticket\ benefit\-reimbursement|ladderball\ ticket\ benefit\-stipend|ladderball\ ticket\ benefit\-allowance|a\ ladderball\ ticket\ benefit\ plan|a\ ladderball\ ticket\ benefit\ plans|a\ ladderball\ ticket\ benefit\ package|a\ ladderball\ ticket\ benefit\ packages|a\ ladderball\ ticket\ benefits\ plan|a\ ladderball\ ticket\ benefits\ package|a\ ladderball\ ticket\ benefit\ perk|a\ ladderball\ ticket\ benefit\ scheme|a\ ladderball\ ticket\ benefit\ policy|the\ ladderball\ ticket\ benefit\ plan|the\ ladderball\ ticket\ benefit\ package|the\ ladderball\ ticket\ benefits\ plan|the\ ladderball\ ticket\ benefits\ package|the\ ladderball\ ticket\ benefit\ perk|the\ ladderball\ ticket\ benefit\ scheme|ladderball\ ticket\ benefit\ today|ladderball\ ticket\ benefits\ today|ladderball\ ticket\ benefit\ now|ladderball\ ticket\ benefits\ now|ladderball\ ticket\ benefit\ plan\ today|ladderball\ ticket\ benefit\ program\ today|ladderball\ ticket\ benefit\ of\ \$400|ladderball\ ticket\ benefits\ of\ \$400|ladderball\ ticket\ benefit\ worth\ \$400|ladderball\ ticket\ benefits\ worth\ \$400|ladderball\ ticket\ benefit\ up\ to\ \$400|ladderball\ ticket\ benefits\ up\ to\ \$400|ladderball\ ticket\ benefit\ of\ \$600|ladderball\ ticket\ benefits\ of\ \$600|ladderball\ ticket\ benefit\ worth\ \$600|ladderball\ ticket\ benefits\ worth\ \$600|ladderball\ ticket\ benefit\ up\ to\ \$600|ladderball\ ticket\ benefits\ up\ to\ \$600|ladderball\ ticket\ benefit\ of\ \$800|ladderball\ ticket\ benefits\ of\ \$800|ladderball\ ticket\ benefit\ worth\ \$800|ladderball\ ticket\ benefits\ worth\ \$800|ladderball\ ticket\ benefit\ up\ to\ \$800|ladderball\ ticket\ benefits\ up\ to\ \$800|ladderball\ ticket\ benefit\ for\ dads|ladderball\ ticket\ benefits\ for\ dads|ladderball\ ticket\ benefit\ for\ fathers|ladderball\ ticket\ benefits\ for\ fathers|ladderball\ ticket\ benefits\ for\ parents|ladderball\ ticket\ benefit\ for\ crew|ladderball\ ticket\ benefits\ for\ crew|ladderball\ ticket\ benefit\ for\ aides|ladderball\ ticket\ benefits\ for\ aides|ladderball\ ticket\ benefit\ for\ temps|ladderball\ ticket\ benefits\ for\ temps|ladderball\ ticket\ benefit\ for\ helpers|ladderball\ ticket\ benefits\ for\ helpers|ladderball\ ticket\ benefit\ for\ apprentices|ladderball\ ticket\ benefits\ for\ apprentices|ladderball\ ticket\ benefit\ for\ applicants|ladderball\ ticket\ benefits\ for\ applicants|ladderball\ ticket\ benefit\ for\ candidates|ladderball\ ticket\ benefits\ for\ candidates|ladderball\ ticket\ benefit\ for\ executives|ladderball\ ticket\ benefits\ for\ executives|ladderball\ ticket\ benefit\ bonus|ladderball\ ticket\ benefits\ bonus|ladderball\ ticket\ benefit\ grant|ladderball\ ticket\ benefits\ grant|ladderball\ ticket\ benefit\ points|ladderball\ ticket\ benefits\ points|ladderball\ ticket\ benefit\ reward|ladderball\ ticket\ benefits\ reward|ladderball\ ticket\ benefit\ coverage|ladderball\ ticket\ benefits\ coverage|ladderball\ ticket\ benefit\ fund|ladderball\ ticket\ benefits\ fund|ladderball\ ticket\ benefit\ support|ladderball\ ticket\ benefits\ support|additional\ ladderball\ ticket\ benefit|additional\ ladderball\ ticket\ benefits|extra\ ladderball\ ticket\ benefit|extra\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ \$400|ladderball\ ticket\ benefits\ \$400|ladderball\ ticket\ benefit\ \$600|ladderball\ ticket\ benefits\ \$600|ladderball\ ticket\ benefit\ \$800|ladderball\ ticket\ benefits\ \$800|ladderball\ ticket\ benefit\ \$900|ladderball\ ticket\ benefits\ \$900|ladderball\ ticket\ benefit\ of\ \$900|ladderball\ ticket\ benefits\ of\ \$900|ladderball\ ticket\ benefit\ worth\ \$900|ladderball\ ticket\ benefits\ worth\ \$900|ladderball\ ticket\ benefit\ up\ to\ \$900|ladderball\ ticket\ benefits\ up\ to\ \$900|ladderball\ ticket\ benefit\ for\ moms|ladderball\ ticket\ benefits\ for\ moms|ladderball\ ticket\ benefit\ for\ mothers|ladderball\ ticket\ benefits\ for\ mothers|ladderball\ ticket\ benefit\ for\ kids|ladderball\ ticket\ benefits\ for\ kids|ladderball\ ticket\ benefit\ for\ children|ladderball\ ticket\ benefits\ for\ children|ladderball\ ticket\ benefit\ for\ seniors|ladderball\ ticket\ benefits\ for\ seniors|ladderball\ ticket\ benefit\ for\ retirees|ladderball\ ticket\ benefits\ for\ retirees|ladderball\ ticket\ benefit\ for\ veterans|ladderball\ ticket\ benefits\ for\ veterans|ladderball\ ticket\ benefit\ for\ spouses|ladderball\ ticket\ benefits\ for\ spouses|ladderball\ ticket\ benefit\ for\ partners|ladderball\ ticket\ benefits\ for\ partners|ladderball\ ticket\ benefit\ for\ families|ladderball\ ticket\ benefits\ for\ families|ladderball\ ticket\ benefit\ for\ dependents|ladderball\ ticket\ benefits\ for\ dependents|ladderball\ ticket\ benefit\ card|ladderball\ ticket\ benefits\ card|ladderball\ ticket\ benefit\ pass|ladderball\ ticket\ benefits\ pass|ladderball\ ticket\ benefit\ access|ladderball\ ticket\ benefits\ access|ladderball\ ticket\ benefit\ entry|ladderball\ ticket\ benefits\ entry|ladderball\ ticket\ benefit\ \$1000|ladderball\ ticket\ benefits\ \$1000|ladderball\ ticket\ benefit\ worth\ \$1000|ladderball\ ticket\ benefits\ worth\ \$1000|ladderball\ ticket\ benefit\ up\ to\ \$1000|ladderball\ ticket\ benefits\ up\ to\ \$1000|ladderball\ ticket\ benefit\ \$125|ladderball\ ticket\ benefits\ \$125|ladderball\ ticket\ benefit\ \$175|ladderball\ ticket\ benefits\ \$175|ladderball\ ticket\ benefit\ for\ grandparents|ladderball\ ticket\ benefits\ for\ grandparents|ladderball\ ticket\ benefit\ for\ toddlers|ladderball\ ticket\ benefits\ for\ toddlers|ladderball\ ticket\ benefit\ for\ infants|ladderball\ ticket\ benefits\ for\ infants|ladderball\ ticket\ benefit\ for\ babies|ladderball\ ticket\ benefits\ for\ babies|ladderball\ ticket\ benefit\ for\ teens|ladderball\ ticket\ benefits\ for\ teens|ladderball\ ticket\ benefit\ for\ teenagers|ladderball\ ticket\ benefits\ for\ teenagers|ladderball\ ticket\ benefit\ for\ adults|ladderball\ ticket\ benefits\ for\ adults|ladderball\ ticket\ benefit\ for\ women|ladderball\ ticket\ benefits\ for\ women|ladderball\ ticket\ benefit\ for\ men|ladderball\ ticket\ benefits\ for\ men|ladderball\ ticket\ benefit\ for\ girls|ladderball\ ticket\ benefits\ for\ girls|ladderball\ ticket\ benefit\ for\ boys|ladderball\ ticket\ benefits\ for\ boys|ladderball\ ticket\ benefit\ ticket|ladderball\ ticket\ benefits\ ticket|ladderball\ ticket\ benefits\ voucher|ladderball\ ticket\ benefit\ membership|ladderball\ ticket\ benefits\ membership|ladderball\ ticket\ benefit\ subscription|ladderball\ ticket\ benefits\ subscription|ladderball\ ticket\ benefit\ \$1500|ladderball\ ticket\ benefits\ \$1500|ladderball\ ticket\ benefit\ worth\ \$1500|ladderball\ ticket\ benefits\ worth\ \$1500|ladderball\ ticket\ benefit\ up\ to\ \$1500|ladderball\ ticket\ benefits\ up\ to\ \$1500|ladderball\ ticket\ benefit\ \$225|ladderball\ ticket\ benefits\ \$225|ladderball\ ticket\ benefit\ \$275|ladderball\ ticket\ benefits\ \$275|ladderball\ ticket\ benefit\ is\ included|ladderball\ ticket\ benefits\ are\ included|ladderball\ ticket\ benefit\ is\ provided|ladderball\ ticket\ benefits\ are\ provided|ladderball\ ticket\ benefit\ \-\ included|ladderball\ ticket\ benefits\ \-\ included|ladderball\ ticket\ benefit\ \-\ provided|ladderball\ ticket\ benefits\ \-\ provided|a\ monthly\ ladderball\ ticket\ benefit|a\ monthly\ ladderball\ ticket\ benefits|the\ monthly\ ladderball\ ticket\ benefit|ladderball\ ticket\ benefit\ per\ month|ladderball\ ticket\ benefits\ per\ month|ladderball\ ticket\ benefit\ per\ year|ladderball\ ticket\ benefits\ per\ year|ladderball\ ticket\ benefit\ \(worth\ \$100\)|ladderball\ ticket\ benefits\ \(worth\ \$100\)|ladderball\ ticket\ benefit\ \&\ more|ladderball\ ticket\ benefits\ \&\ more|ladderball\ ticket\ benefit\ from\ day\ one|ladderball\ ticket\ benefits\ from\ day\ one|ladderball\ ticket\ benefit\ for\ every\ employee|ladderball\ ticket\ benefits\ for\ every\ employee|ladderball\ ticket\ benefit\ for\ each\ employee|ladderball\ ticket\ benefits\ for\ each\ employee|ladderball\ ticket\ benefit\ for\ every\ worker|ladderball\ ticket\ benefits\ for\ every\ worker|ladderball\ ticket\ benefit\ for\ each\ worker|ladderball\ ticket\ benefits\ for\ each\ worker|ladderball\ ticket\ benefit\ for\ employee|ladderball\ ticket\ benefits\ for\ employee|ladderball\ ticket\ benefit\ for\ worker|ladderball\ ticket\ benefits\ for\ worker|ladderball\ ticket\ benefit\ for\ all\ the\ staff|ladderball\ ticket\ benefits\ for\ all\ the\ staff|ladderball\ ticket\ benefit\ for\ all\ the\ employees|ladderball\ ticket\ benefits\ for\ all\ the\ employees|ladderball\ ticket\ benefit\ perks|ladderball\ ticket\ benefits\ perks|ladderball\ ticket\ benefit\ weekly|ladderball\ ticket\ benefits\ weekly|ladderball\ ticket\ benefit\ \$700|ladderball\ ticket\ benefits\ \$700|ladderball\ ticket\ benefit\ \$500|ladderball\ ticket\ benefits\ \$500|ladderball\ ticket\ benefit\ worth\ \$950|ladderball\ ticket\ benefits\ worth\ \$950|ladderball\ ticket\ benefit\ worth\ \$700|ladderball\ ticket\ benefits\ worth\ \$700|ladderball\ ticket\ benefit\ up\ to\ \$700|ladderball\ ticket\ benefits\ up\ to\ \$700|ladderball\ ticket\ benefit\ for\ sons|ladderball\ ticket\ benefits\ for\ sons|ladderball\ ticket\ benefit\ for\ daughters|ladderball\ ticket\ benefits\ for\ daughters|ladderball\ ticket\ benefit\ for\ siblings|ladderball\ ticket\ benefits\ for\ siblings|ladderball\ ticket\ benefit\ for\ brothers|ladderball\ ticket\ benefits\ for\ brothers|ladderball\ ticket\ benefit\ for\ sisters|ladderball\ ticket\ benefits\ for\ sisters|ladderball\ ticket\ benefit\ for\ husbands|ladderball\ ticket\ benefits\ for\ husbands|ladderball\ ticket\ benefit\ for\ wives|ladderball\ ticket\ benefits\ for\ wives|ladderball\ ticket\ benefit\ for\ grandchildren|ladderball\ ticket\ benefits\ for\ grandchildren|ladderball\ ticket\ benefit\ for\ nieces|ladderball\ ticket\ benefits\ for\ nieces|ladderball\ ticket\ benefit\ for\ nephews|ladderball\ ticket\ benefits\ for\ nephews|ladderball\ ticket\ benefit\ for\ uncles|ladderball\ ticket\ benefits\ for\ uncles|ladderball\ ticket\ benefit\ for\ aunts|ladderball\ ticket\ benefits\ for\ aunts|ladderball\ ticket\ benefit\ for\ cousins|ladderball\ ticket\ benefits\ for\ cousins|ladderball\ ticket\ benefit\ wallet|ladderball\ ticket\ benefits\ wallet|ladderball\ ticket\ benefit\ gift|ladderball\ ticket\ benefits\ gift|ladderball\ ticket\ benefit\ coupon|ladderball\ ticket\ benefits\ coupon|ladderball\ ticket\ benefit\ deal|ladderball\ ticket\ benefits\ deal|ladderball\ ticket\ benefit\ credit\ card|ladderball\ ticket\ benefits\ credit\ card|ladderball\ ticket\ benefit\ gift\ card|ladderball\ ticket\ benefits\ gift\ card|ladderball\ ticket\ benefit\ \$2000|ladderball\ ticket\ benefits\ \$2000|ladderball\ ticket\ benefit\ worth\ \$2000|ladderball\ ticket\ benefits\ worth\ \$2000|ladderball\ ticket\ benefit\ up\ to\ \$2000|ladderball\ ticket\ benefits\ up\ to\ \$2000|ladderball\ ticket\ benefit\ \$325|ladderball\ ticket\ benefits\ \$325|ladderball\ ticket\ benefit\ \$375|ladderball\ ticket\ benefits\ \$375|ladderball\ ticket\ benefit…|ladderball\ ticket\ benefits…|ladderball\ ticket\ benefit\ …|ladderball\ ticket\ benefits\ …|ladderball\ ticket\ benefit\-|ladderball\ ticket\ benefits\-|ladderball\ ticket\ benefit\ \-|ladderball\ ticket\ benefits\ \-|ladderball\ ticket\ benefit–|ladderball\ ticket\ benefits–|ladderball\ ticket\ benefit—|ladderball\ ticket\ benefits—|ladderball\ ticket\ benefit\ wallet\ for\ employees|ladderball\ ticket\ benefits\ wallet\ for\ employees|ladderball\ ticket\ benefit\ wallet\ for\ staff|ladderball\ ticket\ benefits\ wallet\ for\ staff|ladderball\ ticket\ benefit\ for\ in\-laws|ladderball\ ticket\ benefits\ for\ in\-laws|ladderball\ ticket\ benefit\ for\ stepchildren|ladderball\ ticket\ benefits\ for\ stepchildren|ladderball\ ticket\ benefit\ for\ stepkids|ladderball\ ticket\ benefits\ for\ stepkids|ladderball\ ticket\ benefit\ for\ foster\ children|ladderball\ ticket\ benefits\ for\ foster\ children|ladderball\ ticket\ benefit\ for\ adopted\ children|ladderball\ ticket\ benefits\ for\ adopted\ children|ladderball\ ticket\ benefit\ for\ godchildren|ladderball\ ticket\ benefits\ for\ godchildren|ladderball\ ticket\ benefit\ for\ grandsons|ladderball\ ticket\ benefits\ for\ grandsons|ladderball\ ticket\ benefit\ for\ granddaughters|ladderball\ ticket\ benefits\ for\ granddaughters|ladderball\ ticket\ benefit\ for\ great\-grandchildren|ladderball\ ticket\ benefits\ for\ great\-grandchildren|ladderball\ ticket\ benefit\ for\ parents\-in\-law|ladderball\ ticket\ benefits\ for\ parents\-in\-law|ladderball\ ticket\ benefit\ for\ mothers\-in\-law|ladderball\ ticket\ benefits\ for\ mothers\-in\-law|ladderball\ ticket\ benefit\ for\ fathers\-in\-law|ladderball\ ticket\ benefits\ for\ fathers\-in\-law|ladderball\ ticket\ benefit\ for\ sisters\-in\-law|ladderball\ ticket\ benefits\ for\ sisters\-in\-law|ladderball\ ticket\ benefit\ for\ brothers\-in\-law|ladderball\ ticket\ benefits\ for\ brothers\-in\-law|ladderball\ ticket\ benefit\ check|ladderball\ ticket\ benefits\ check|ladderball\ ticket\ benefit\ payout|ladderball\ ticket\ benefits\ payout|ladderball\ ticket\ benefit\ app|ladderball\ ticket\ benefits\ app|ladderball\ ticket\ benefit\ portal|ladderball\ ticket\ benefits\ portal|ladderball\ ticket\ benefit\ account|ladderball\ ticket\ benefits\ account|ladderball\ ticket\ benefit\ balance|ladderball\ ticket\ benefits\ balance|ladderball\ ticket\ benefit\ \$2500|ladderball\ ticket\ benefits\ \$2500|ladderball\ ticket\ benefit\ worth\ \$2500|ladderball\ ticket\ benefits\ worth\ \$2500|ladderball\ ticket\ benefit\ up\ to\ \$2500|ladderball\ ticket\ benefits\ up\ to\ \$2500|ladderball\ ticket\ benefit\ \$100|ladderball\ ticket\ benefits\ \$100|ladderball\ ticket\ benefit\ \$425|ladderball\ ticket\ benefits\ \$425|ladderball\ ticket\ benefit\ \$475|ladderball\ ticket\ benefits\ \$475|ladderball\ ticket\ benefit\ each\ month|ladderball\ ticket\ benefits\ each\ month|ladderball\ ticket\ benefit\ every\ month|ladderball\ ticket\ benefits\ every\ month|ladderball\ ticket\ benefit\ each\ year|ladderball\ ticket\ benefits\ each\ year|ladderball\ ticket\ benefit\ every\ year|ladderball\ ticket\ benefits\ every\ year|ladderball\ ticket\ benefit\ each\ week|ladderball\ ticket\ benefits\ each\ week|ladderball\ ticket\ benefit\ every\ week|ladderball\ ticket\ benefits\ every\ week|ladderball\ ticket\ benefit\ each\ day|ladderball\ ticket\ benefits\ each\ day|ladderball\ ticket\ benefit\ every\ day|ladderball\ ticket\ benefits\ every\ day|ladderball\ ticket\ benefit\ per\ week|ladderball\ ticket\ benefits\ per\ week|ladderball\ ticket\ benefit\ per\ day|ladderball\ ticket\ benefits\ per\ day|ladderball\ ticket\ benefit;|ladderball\ ticket\ benefits;|ladderball\ ticket\ benefit,|ladderball\ ticket\ benefits,|ladderball\ ticket\ benefit\ check\ for\ employees|ladderball\ ticket\ benefits\ check\ for\ employees|ladderball\ ticket\ benefit\ account\ for\ staff|ladderball\ ticket\ benefits\ account\ for\ staff|free\ ladderball\ ticket\ benefits\ for\ all\ staff|free\ ladderball\ ticket\ benefit\ for\ all\ employees|free\ ladderball\ ticket\ benefits\ for\ all\ employees|free\ ladderball\ ticket\ benefits\ for\ team|free\ ladderball\ ticket\ benefit\ for\ volunteers|free\ ladderball\ ticket\ benefits\ for\ volunteers|free\ ladderball\ ticket\ benefit\ for\ workers|free\ ladderball\ ticket\ benefits\ for\ workers|free\ ladderball\ ticket\ benefit\ for\ everyone|free\ ladderball\ ticket\ benefits\ for\ everyone|free\ ladderball\ ticket\ benefit\ for\ team\ members|free\ ladderball\ ticket\ benefits\ for\ team\ members|free\ ladderball\ ticket\ benefit\ for\ colleagues|free\ ladderball\ ticket\ benefits\ for\ colleagues|includes\ ladderball\ ticket\ benefit\ for\ staff|includes\ ladderball\ ticket\ benefits\ for\ staff|includes\ ladderball\ ticket\ benefit\ for\ employees|includes\ ladderball\ ticket\ benefits\ for\ employees|includes\ ladderball\ ticket\ benefit\ for\ all\ staff|includes\ ladderball\ ticket\ benefits\ for\ all\ staff|includes\ ladderball\ ticket\ benefit\ for\ all\ employees|includes\ ladderball\ ticket\ benefits\ for\ all\ employees|includes\ ladderball\ ticket\ benefit\ for\ team|includes\ ladderball\ ticket\ benefits\ for\ team|includes\ ladderball\ ticket\ benefit\ for\ volunteers|includes\ ladderball\ ticket\ benefits\ for\ volunteers|includes\ ladderball\ ticket\ benefit\ for\ workers|includes\ ladderball\ ticket\ benefits\ for\ workers|includes\ ladderball\ ticket\ benefit\ for\ everyone|includes\ ladderball\ ticket\ benefits\ for\ everyone|includes\ ladderball\ ticket\ benefit\ for\ team\ members|includes\ ladderball\ ticket\ benefits\ for\ team\ members|includes\ ladderball\ ticket\ benefit\ for\ colleagues|includes\ ladderball\ ticket\ benefits\ for\ colleagues|with\ ladderball\ ticket\ benefit\ for\ staff|with\ ladderball\ ticket\ benefits\ for\ staff|with\ ladderball\ ticket\ benefit\ for\ employees|with\ ladderball\ ticket\ benefits\ for\ employees|with\ ladderball\ ticket\ benefit\ for\ all\ staff|with\ ladderball\ ticket\ benefits\ for\ all\ staff|with\ ladderball\ ticket\ benefit\ for\ all\ employees|with\ ladderball\ ticket\ benefits\ for\ all\ employees|with\ ladderball\ ticket\ benefit\ for\ team|with\ ladderball\ ticket\ benefits\ for\ team|with\ ladderball\ ticket\ benefit\ for\ volunteers|with\ ladderball\ ticket\ benefits\ for\ volunteers|with\ ladderball\ ticket\ benefit\ for\ workers|with\ ladderball\ ticket\ benefits\ for\ workers|with\ ladderball\ ticket\ benefit\ for\ everyone|with\ ladderball\ ticket\ benefits\ for\ everyone|with\ ladderball\ ticket\ benefit\ for\ team\ members|with\ ladderball\ ticket\ benefits\ for\ team\ members|with\ ladderball\ ticket\ benefit\ for\ colleagues|with\ ladderball\ ticket\ benefits\ for\ colleagues|our\ ladderball\ ticket\ benefits\ for\ employees|our\ ladderball\ ticket\ benefit\ for\ all\ staff|our\ ladderball\ ticket\ benefits\ for\ all\ staff|our\ ladderball\ ticket\ benefit\ for\ all\ employees|our\ ladderball\ ticket\ benefits\ for\ all\ employees|our\ ladderball\ ticket\ benefits\ for\ team|our\ ladderball\ ticket\ benefit\ for\ volunteers|our\ ladderball\ ticket\ benefits\ for\ volunteers|our\ ladderball\ ticket\ benefit\ for\ workers|our\ ladderball\ ticket\ benefits\ for\ workers|our\ ladderball\ ticket\ benefit\ for\ everyone|our\ ladderball\ ticket\ benefits\ for\ everyone|our\ ladderball\ ticket\ benefit\ for\ team\ members|our\ ladderball\ ticket\ benefits\ for\ team\ members|our\ ladderball\ ticket\ benefit\ for\ colleagues|our\ ladderball\ ticket\ benefits\ for\ colleagues|your\ ladderball\ ticket\ benefits\ for\ staff|your\ ladderball\ ticket\ benefit\ for\ employees|your\ ladderball\ ticket\ benefits\ for\ employees|your\ ladderball\ ticket\ benefit\ for\ all\ staff|your\ ladderball\ ticket\ benefits\ for\ all\ staff|your\ ladderball\ ticket\ benefit\ for\ all\ employees|your\ ladderball\ ticket\ benefits\ for\ all\ employees|your\ ladderball\ ticket\ benefit\ for\ team|your\ ladderball\ ticket\ benefits\ for\ team|your\ ladderball\ ticket\ benefit\ for\ volunteers|your\ ladderball\ ticket\ benefits\ for\ volunteers|your\ ladderball\ ticket\ benefit\ for\ workers|your\ ladderball\ ticket\ benefits\ for\ workers|your\ ladderball\ ticket\ benefit\ for\ everyone|your\ ladderball\ ticket\ benefits\ for\ everyone|your\ ladderball\ ticket\ benefit\ for\ team\ members|your\ ladderball\ ticket\ benefits\ for\ team\ members|your\ ladderball\ ticket\ benefit\ for\ colleagues|your\ ladderball\ ticket\ benefits\ for\ colleagues|ladderball\ ticket\ benefit\ for\ widows|ladderball\ ticket\ benefits\ for\ widows|ladderball\ ticket\ benefit\ for\ widowers|ladderball\ ticket\ benefits\ for\ widowers|ladderball\ ticket\ benefit\ for\ orphans|ladderball\ ticket\ benefits\ for\ orphans|ladderball\ ticket\ benefit\ for\ foster\ parents|ladderball\ ticket\ benefits\ for\ foster\ parents|ladderball\ ticket\ benefit\ for\ single\ parents|ladderball\ ticket\ benefits\ for\ single\ parents|ladderball\ ticket\ benefit\ for\ new\ parents|ladderball\ ticket\ benefits\ for\ new\ parents|ladderball\ ticket\ benefit\ for\ expecting\ mothers|ladderball\ ticket\ benefits\ for\ expecting\ mothers|ladderball\ ticket\ benefit\ for\ pregnant\ women|ladderball\ ticket\ benefits\ for\ pregnant\ women|ladderball\ ticket\ benefit\ helpline|ladderball\ ticket\ benefits\ helpline|ladderball\ ticket\ benefit\ hotline|ladderball\ ticket\ benefits\ hotline|ladderball\ ticket\ benefit\ center|ladderball\ ticket\ benefits\ center|ladderball\ ticket\ benefit\ centre|ladderball\ ticket\ benefits\ centre|ladderball\ ticket\ benefit\ office|ladderball\ ticket\ benefits\ office|ladderball\ ticket\ benefit\ desk|ladderball\ ticket\ benefits\ desk|ladderball\ ticket\ benefit\ line|ladderball\ ticket\ benefits\ line|ladderball\ ticket\ benefit\ \$3000|ladderball\ ticket\ benefits\ \$3000|ladderball\ ticket\ benefit\ worth\ \$3000|ladderball\ ticket\ benefits\ worth\ \$3000|ladderball\ ticket\ benefit\ up\ to\ \$3000|ladderball\ ticket\ benefits\ up\ to\ \$3000|ladderball\ ticket\ benefit\ \$525|ladderball\ ticket\ benefits\ \$525|ladderball\ ticket\ benefit\ \$575|ladderball\ ticket\ benefits\ \$575|ladderball\ ticket\ benefit\ twice\ a\ month|ladderball\ ticket\ benefits\ twice\ a\ month|ladderball\ ticket\ benefit\ twice\ a\ year|ladderball\ ticket\ benefits\ twice\ a\ year|ladderball\ ticket\ benefit\ once\ a\ month|ladderball\ ticket\ benefits\ once\ a\ month|ladderball\ ticket\ benefit\ once\ a\ year|ladderball\ ticket\ benefits\ once\ a\ year|ladderball\ ticket\ benefit\.\.|ladderball\ ticket\ benefits\.\.|free\ ladderball\-ticket\ benefit|free\ ladderball\-ticket\ benefits|includes\ ladderball\-ticket\ benefit|includes\ ladderball\-ticket\ benefits|with\ ladderball\-ticket\ benefit|with\ ladderball\-ticket\ benefits|our\ ladderball\-ticket\ benefit|our\ ladderball\-ticket\ benefits|your\ ladderball\-ticket\ benefit|your\ ladderball\-ticket\ benefits|a\ ladderball\-ticket\ benefits|the\ ladderball\-ticket\ benefit|monthly\ ladderball\-ticket\ benefit|monthly\ ladderball\-ticket\ benefits|annual\ ladderball\-ticket\ benefit|annual\ ladderball\-ticket\ benefits|generous\ ladderball\-ticket\ benefit|generous\ ladderball\-ticket\ benefits|paid\ ladderball\-ticket\ benefit|paid\ ladderball\-ticket\ benefits|ladderball\-ticket\ benefits\ for\ employees|ladderball\-ticket\ benefits\ for\ all\ staff|ladderball\-ticket\ benefits\ for\ all\ employees|ladderball\-ticket\ benefits\ for\ team|ladderball\-ticket\ benefit\ for\ volunteers|ladderball\-ticket\ benefits\ for\ volunteers|ladderball\-ticket\ benefit\ for\ workers|ladderball\-ticket\ benefits\ for\ workers|ladderball\-ticket\ benefit\ for\ everyone|ladderball\-ticket\ benefits\ for\ everyone|ladderball\-ticket\ benefit\ for\ team\ members|ladderball\-ticket\ benefits\ for\ team\ members|ladderball\-ticket\ benefit\ for\ colleagues|ladderball\-ticket\ benefits\ for\ colleagues|ladderball\-ticket\ benefit\ for\ contractors|ladderball\-ticket\ benefits\ for\ contractors|ladderball\-ticket\ benefit\ for\ interns|ladderball\-ticket\ benefits\ for\ interns|ladderball\-ticket\ benefit\ package|ladderball\-ticket\ benefits\ package|ladderball\-ticket\ benefit\ scheme|ladderball\-ticket\ benefits\ scheme|ladderball\-ticket\ benefit\ policy|ladderball\-ticket\ benefits\ policy|ladderball\-ticket\ benefit\ perk|ladderball\-ticket\ benefits\ perk|ladderball\-ticket\ benefit\ options|ladderball\-ticket\ benefits\ options|ladderball\ ticket\ benefit\ \$3500|ladderball\ ticket\ benefits\ \$3500|ladderball\ ticket\ benefit\ worth\ \$3500|ladderball\ ticket\ benefits\ worth\ \$3500|ladderball\ ticket\ benefit\ up\ to\ \$3500|ladderball\ ticket\ benefits\ up\ to\ \$3500|ladderball\ ticket\ benefit\ \$625|ladderball\ ticket\ benefits\ \$625|ladderball\ ticket\ benefit\ \$675|ladderball\ ticket\ benefits\ \$675|ladderball\ ticket\ benefit\ for\ stepparents|ladderball\ ticket\ benefits\ for\ stepparents|ladderball\ ticket\ benefit\ for\ stepmothers|ladderball\ ticket\ benefits\ for\ stepmothers|ladderball\ ticket\ benefit\ for\ stepfathers|ladderball\ ticket\ benefits\ for\ stepfathers|ladderball\ ticket\ benefit\ for\ godparents|ladderball\ ticket\ benefits\ for\ godparents|ladderball\ ticket\ benefit\ for\ godmothers|ladderball\ ticket\ benefits\ for\ godmothers|ladderball\ ticket\ benefit\ for\ godfathers|ladderball\ ticket\ benefits\ for\ godfathers|ladderball\ ticket\ benefit\ for\ boyfriends|ladderball\ ticket\ benefits\ for\ boyfriends|ladderball\ ticket\ benefit\ for\ girlfriends|ladderball\ ticket\ benefits\ for\ girlfriends|ladderball\ ticket\ benefit\ marketplace|ladderball\ ticket\ benefits\ marketplace|ladderball\ ticket\ benefit\ store|ladderball\ ticket\ benefits\ store|ladderball\ ticket\ benefit\ shop|ladderball\ ticket\ benefits\ shop|ladderball\ ticket\ benefit\ catalog|ladderball\ ticket\ benefits\ catalog|ladderball\ ticket\ benefit\ catalogue|ladderball\ ticket\ benefits\ catalogue|ladderball\ ticket\ benefit\ directory|ladderball\ ticket\ benefits\ directory|ladderball\ ticket\ benefit\ guide|ladderball\ ticket\ benefits\ guide|ladderball\ ticket\ benefit\ handbook|ladderball\ ticket\ benefits\ handbook|ladderball\ ticket\ benefit\ every\ other\ month|ladderball\ ticket\ benefits\ every\ other\ month|ladderball\ ticket\ benefit\ every\ other\ year|ladderball\ ticket\ benefits\ every\ other\ year|ladderball\ ticket\ benefit\ every\ other\ week|ladderball\ ticket\ benefits\ every\ other\ week|ladderball\ ticket\ benefit\ twice\ weekly|ladderball\ ticket\ benefits\ twice\ weekly|ladderball\ ticket\ benefit\ twice\ monthly|ladderball\ ticket\ benefits\ twice\ monthly|ladderball\ ticket\ benefit\ twice\ yearly|ladderball\ ticket\ benefits\ twice\ yearly|ladderball\ ticket\ benefit\ once\ weekly|ladderball\ ticket\ benefits\ once\ weekly|ladderball\ ticket\ benefits\.\.\.|"ladderball\ ticket\ benefit"|"ladderball\ ticket\ benefits"|'ladderball\ ticket\ benefit'|'ladderball\ ticket\ benefits'|“ladderball\ ticket\ benefit”|“ladderball\ ticket\ benefits”|‘ladderball\ ticket\ benefit’|‘ladderball\ ticket\ benefits’|\[ladderball\ ticket\ benefit\]|\[ladderball\ ticket\ benefits\]|\{ladderball\ ticket\ benefit\}|\{ladderball\ ticket\ benefits\}|«ladderball\ ticket\ benefit»|«ladderball\ ticket\ benefits»|\(ladderball\ ticket\ benefit|\(ladderball\ ticket\ benefits|\[ladderball\ ticket\ benefit|\[ladderball\ ticket\ benefits|ladderball​\ ticket\ benefit|ladderball​\ ticket\ benefits|ladderball\ ticket\ bene​fit|ladderball\ ticket\ bene​fits|ladderball‌\ ticket\ benefit|ladderball‌\ ticket\ benefits|ladderball\ ticket\ bene‌fit|ladderball\ ticket\ bene‌fits|ladderball‍\ ticket\ benefit|ladderball‍\ ticket\ benefits|ladderball\ ticket\ bene‍fit|ladderball\ ticket\ bene‍fits|ladderball­\ ticket\ benefit|ladderball­\ ticket\ benefits|ladderball\ ticket\ bene­fit|ladderball\ ticket\ bene­fits|ladderball⁠\ ticket\ benefit|ladderball⁠\ ticket\ benefits|ladderball\ ticket\ bene⁠fit|ladderball\ ticket\ bene⁠fits|ladderball﻿\ ticket\ benefit|ladderball﻿\ ticket\ benefits|ladderball\ ticket\ bene﻿fit|ladderball\ ticket\ bene﻿fits|ladderball\ ticket\ benefit\ \&\ perks|ladderball\ ticket\ benefits\ \&\ perks|ladderball\ ticket\ benefit\ \+\ perks|ladderball\ ticket\ benefits\ \+\ perks|ladderball\ ticket\ benefit\ \&\ benefits|ladderball\ ticket\ benefits\ \&\ benefits|ladderball\ ticket\ benefit\ \+\ benefits|ladderball\ ticket\ benefits\ \+\ benefits|ladderball\ ticket\ benefit\ \&\ extras|ladderball\ ticket\ benefits\ \&\ extras|ladderball\ ticket\ benefit\ \+\ extras|ladderball\ ticket\ benefits\ \+\ extras|plus\ ladderball\ ticket\ benefit|plus\ ladderball\ ticket\ benefits|plus\ ladderball\ ticket\ benefit\ program|plus\ ladderball\ ticket\ benefits\ program|also\ ladderball\ ticket\ benefit|also\ ladderball\ ticket\ benefits|also\ ladderball\ ticket\ benefit\ program|also\ ladderball\ ticket\ benefits\ program|our\ ladderball\ ticket\ benefit\ scheme|our\ ladderball\ ticket\ benefits\ scheme|our\ ladderball\ ticket\ benefit\ perk|our\ ladderball\ ticket\ benefits\ perk|your\ ladderball\ ticket\ benefits\ program|your\ ladderball\ ticket\ benefits\ plan|your\ ladderball\ ticket\ benefit\ package|your\ ladderball\ ticket\ benefits\ package|your\ ladderball\ ticket\ benefit\ scheme|your\ ladderball\ ticket\ benefits\ scheme|your\ ladderball\ ticket\ benefit\ perk|your\ ladderball\ ticket\ benefits\ perk|the\ ladderball\ ticket\ benefits\ program|the\ ladderball\ ticket\ benefits\ scheme|the\ ladderball\ ticket\ benefits\ perk|a\ ladderball\ ticket\ benefits\ scheme|a\ ladderball\ ticket\ benefits\ perk|free\ ladderball\ ticket\ benefit\ package|free\ ladderball\ ticket\ benefits\ package|free\ ladderball\ ticket\ benefit\ scheme|free\ ladderball\ ticket\ benefits\ scheme|free\ ladderball\ ticket\ benefit\ perk|free\ ladderball\ ticket\ benefits\ perk|staff\ ladderball\ ticket\ benefits\ program|staff\ ladderball\ ticket\ benefit\ plan|staff\ ladderball\ ticket\ benefits\ plan|staff\ ladderball\ ticket\ benefit\ package|staff\ ladderball\ ticket\ benefits\ package|staff\ ladderball\ ticket\ benefit\ scheme|staff\ ladderball\ ticket\ benefits\ scheme|staff\ ladderball\ ticket\ benefit\ perk|staff\ ladderball\ ticket\ benefits\ perk|employee\ ladderball\ ticket\ benefits\ plan|employee\ ladderball\ ticket\ benefit\ package|employee\ ladderball\ ticket\ benefits\ package|employee\ ladderball\ ticket\ benefit\ scheme|employee\ ladderball\ ticket\ benefits\ scheme|employee\ ladderball\ ticket\ benefit\ perk|employee\ ladderball\ ticket\ benefits\ perk|monthly\ ladderball\ ticket\ benefit\ scheme|monthly\ ladderball\ ticket\ benefits\ scheme|monthly\ ladderball\ ticket\ benefit\ perk|monthly\ ladderball\ ticket\ benefits\ perk|annual\ ladderball\ ticket\ benefits\ program|annual\ ladderball\ ticket\ benefits\ plan|annual\ ladderball\ ticket\ benefits\ package|annual\ ladderball\ ticket\ benefit\ scheme|annual\ ladderball\ ticket\ benefits\ scheme|annual\ ladderball\ ticket\ benefit\ perk|annual\ ladderball\ ticket\ benefits\ perk|generous\ ladderball\ ticket\ benefits\ plan|generous\ ladderball\ ticket\ benefits\ package|generous\ ladderball\ ticket\ benefit\ scheme|generous\ ladderball\ ticket\ benefits\ scheme|generous\ ladderball\ ticket\ benefit\ perk|generous\ ladderball\ ticket\ benefits\ perk|paid\ ladderball\ ticket\ benefit\ program|paid\ ladderball\ ticket\ benefits\ program|paid\ ladderball\ ticket\ benefit\ plan|paid\ ladderball\ ticket\ benefits\ plan|paid\ ladderball\ ticket\ benefit\ package|paid\ ladderball\ ticket\ benefits\ package|paid\ ladderball\ ticket\ benefit\ scheme|paid\ ladderball\ ticket\ benefits\ scheme|paid\ ladderball\ ticket\ benefit\ perk|paid\ ladderball\ ticket\ benefits\ perk|includes\ ladderball\ ticket\ benefit\ program|includes\ ladderball\ ticket\ benefits\ program|includes\ ladderball\ ticket\ benefit\ plan|includes\ ladderball\ ticket\ benefits\ plan|includes\ ladderball\ ticket\ benefit\ package|includes\ ladderball\ ticket\ benefits\ package|includes\ ladderball\ ticket\ benefit\ scheme|includes\ ladderball\ ticket\ benefits\ scheme|includes\ ladderball\ ticket\ benefit\ perk|includes\ ladderball\ ticket\ benefits\ perk|with\ ladderball\ ticket\ benefit\ program|with\ ladderball\ ticket\ benefits\ program|with\ ladderball\ ticket\ benefit\ plan|with\ ladderball\ ticket\ benefits\ plan|with\ ladderball\ ticket\ benefit\ package|with\ ladderball\ ticket\ benefits\ package|with\ ladderball\ ticket\ benefit\ scheme|with\ ladderball\ ticket\ benefits\ scheme|with\ ladderball\ ticket\ benefit\ perk|with\ ladderball\ ticket\ benefits\ perk|ladderball\ ticket\ benefit\ for\ fiances|ladderball\ ticket\ benefits\ for\ fiances|ladderball\ ticket\ benefit\ for\ fiancees|ladderball\ ticket\ benefits\ for\ fiancees|ladderball\ ticket\ benefit\ for\ roommates|ladderball\ ticket\ benefits\ for\ roommates|ladderball\ ticket\ benefit\ for\ housemates|ladderball\ ticket\ benefits\ for\ housemates|ladderball\ ticket\ benefit\ for\ neighbors|ladderball\ ticket\ benefits\ for\ neighbors|ladderball\ ticket\ benefit\ for\ neighbours|ladderball\ ticket\ benefits\ for\ neighbours|ladderball\ ticket\ benefit\ for\ guests|ladderball\ ticket\ benefits\ for\ guests|ladderball\ ticket\ benefit\ for\ visitors|ladderball\ ticket\ benefits\ for\ visitors|ladderball\ ticket\ benefit\ lounge|ladderball\ ticket\ benefits\ lounge|ladderball\ ticket\ benefit\ room|ladderball\ ticket\ benefits\ room|ladderball\ ticket\ benefit\ space|ladderball\ ticket\ benefits\ space|ladderball\ ticket\ benefit\ area|ladderball\ ticket\ benefits\ area|ladderball\ ticket\ benefit\ zone|ladderball\ ticket\ benefits\ zone|ladderball\ ticket\ benefit\ corner|ladderball\ ticket\ benefits\ corner|ladderball\ ticket\ benefit\ hub|ladderball\ ticket\ benefits\ hub|ladderball\ ticket\ benefit\ club|ladderball\ ticket\ benefits\ club|ladderball\ ticket\ benefit\ \$4000|ladderball\ ticket\ benefits\ \$4000|ladderball\ ticket\ benefit\ worth\ \$4000|ladderball\ ticket\ benefits\ worth\ \$4000|ladderball\ ticket\ benefit\ up\ to\ \$4000|ladderball\ ticket\ benefits\ up\ to\ \$4000|ladderball\ ticket\ benefit\ \$725|ladderball\ ticket\ benefits\ \$725|ladderball\ ticket\ benefit\ \$775|ladderball\ ticket\ benefits\ \$775|ladderball\ ticket\ benefit\ every\ fortnight|ladderball\ ticket\ benefits\ every\ fortnight|ladderball\ ticket\ benefit\ fortnightly|ladderball\ ticket\ benefits\ fortnightly|ladderball\ ticket\ benefit\ biweekly|ladderball\ ticket\ benefits\ biweekly|ladderball\ ticket\ benefit\ every\ two\ weeks|ladderball\ ticket\ benefits\ every\ two\ weeks|ladderball\ ticket\ benefit\ every\ two\ months|ladderball\ ticket\ benefits\ every\ two\ months|ladderball\ ticket\ benefit\~|ladderball\ ticket\ benefits\~|ladderball\ ticket\ benefit\*|ladderball\ ticket\ benefits\*|ladderball\ ticket\ benefit\ for\ landlords|ladderball\ ticket\ benefits\ for\ landlords|ladderball\ ticket\ benefit\ for\ landladies|ladderball\ ticket\ benefits\ for\ landladies|ladderball\ ticket\ benefit\ for\ tenants|ladderball\ ticket\ benefits\ for\ tenants|ladderball\ ticket\ benefit\ for\ renters|ladderball\ ticket\ benefits\ for\ renters|ladderball\ ticket\ benefit\ for\ homeowners|ladderball\ ticket\ benefits\ for\ homeowners|ladderball\ ticket\ benefit\ for\ residents|ladderball\ ticket\ benefits\ for\ residents|ladderball\ ticket\ benefit\ for\ occupants|ladderball\ ticket\ benefits\ for\ occupants|ladderball\ ticket\ benefit\ for\ dwellers|ladderball\ ticket\ benefits\ for\ dwellers|ladderball\ ticket\ benefit\ for\ lodgers|ladderball\ ticket\ benefits\ for\ lodgers|ladderball\ ticket\ benefit\ for\ boarders|ladderball\ ticket\ benefits\ for\ boarders|ladderball\ ticket\ benefit\ arena|ladderball\ ticket\ benefits\ arena|ladderball\ ticket\ benefit\ stadium|ladderball\ ticket\ benefits\ stadium|ladderball\ ticket\ benefit\ venue|ladderball\ ticket\ benefits\ venue|ladderball\ ticket\ benefit\ campus|ladderball\ ticket\ benefits\ campus|ladderball\ ticket\ benefit\ facility|ladderball\ ticket\ benefits\ facility|ladderball\ ticket\ benefit\ complex|ladderball\ ticket\ benefits\ complex|ladderball\ ticket\ benefit\ pavilion|ladderball\ ticket\ benefits\ pavilion|ladderball\ ticket\ benefit\ terrace|ladderball\ ticket\ benefits\ terrace|ladderball\ ticket\ benefit\ balcony|ladderball\ ticket\ benefits\ balcony|ladderball\ ticket\ benefit\ deck|ladderball\ ticket\ benefits\ deck|ladderball\ ticket\ benefit\ patio|ladderball\ ticket\ benefits\ patio|ladderball\ ticket\ benefit\ \$4500|ladderball\ ticket\ benefits\ \$4500|ladderball\ ticket\ benefit\ worth\ \$4500|ladderball\ ticket\ benefits\ worth\ \$4500|ladderball\ ticket\ benefit\ up\ to\ \$4500|ladderball\ ticket\ benefits\ up\ to\ \$4500|ladderball\ ticket\ benefit\ \$825|ladderball\ ticket\ benefits\ \$825|ladderball\ ticket\ benefit\ \$875|ladderball\ ticket\ benefits\ \$875|ladderball\ ticket\ benefit\ each\ quarter|ladderball\ ticket\ benefits\ each\ quarter|ladderball\ ticket\ benefit\ per\ quarter|ladderball\ ticket\ benefits\ per\ quarter|ladderball\ ticket\ benefit\ every\ semester|ladderball\ ticket\ benefits\ every\ semester|ladderball\ ticket\ benefit\ each\ semester|ladderball\ ticket\ benefits\ each\ semester|ladderball\ ticket\ benefit\ per\ semester|ladderball\ ticket\ benefits\ per\ semester|ladderball\ ticket\ benefit\ every\ trimester|ladderball\ ticket\ benefits\ every\ trimester|ladderball\ ticket\ benefit\^|ladderball\ ticket\ benefits\^|ladderball\ ticket\ benefit\#|ladderball\ ticket\ benefits\#|ladderball\ ticket\ benefit@|ladderball\ ticket\ benefits@|•ladderball\ ticket\ benefit|•ladderball\ ticket\ benefits|\*\ ladderball\ ticket\ benefit|\*\ ladderball\ ticket\ benefits|>\ ladderball\ ticket\ benefit|>\ ladderball\ ticket\ benefits|—\ ladderball\ ticket\ benefit|—\ ladderball\ ticket\ benefits|–\ ladderball\ ticket\ benefit|–\ ladderball\ ticket\ benefits|enjoy\ ladderball\ ticket\ benefit|enjoy\ ladderball\ ticket\ benefits|enjoy\ ladderball\ ticket\ benefit\ program|enjoy\ ladderball\ ticket\ benefits\ program|get\ ladderball\ ticket\ benefit|get\ ladderball\ ticket\ benefits|get\ ladderball\ ticket\ benefit\ program|get\ ladderball\ ticket\ benefits\ program|receive\ ladderball\ ticket\ benefit|receive\ ladderball\ ticket\ benefits|receive\ ladderball\ ticket\ benefit\ program|receive\ ladderball\ ticket\ benefits\ program|offering\ ladderball\ ticket\ benefit|offering\ ladderball\ ticket\ benefits|offering\ ladderball\ ticket\ benefit\ program|offering\ ladderball\ ticket\ benefits\ program|providing\ ladderball\ ticket\ benefit|providing\ ladderball\ ticket\ benefits|providing\ ladderball\ ticket\ benefit\ program|providing\ ladderball\ ticket\ benefits\ program|featuring\ ladderball\ ticket\ benefit|featuring\ ladderball\ ticket\ benefits|featuring\ ladderball\ ticket\ benefit\ program|featuring\ ladderball\ ticket\ benefits\ program|ladderball\ ticket\ benefit\ \&\ rewards|ladderball\ ticket\ benefits\ \&\ rewards|ladderball\ ticket\ benefit\ \+\ rewards|ladderball\ ticket\ benefits\ \+\ rewards|ladderball\ ticket\ benefit\ \&\ savings|ladderball\ ticket\ benefits\ \&\ savings|ladderball\ ticket\ benefit\ \+\ savings|ladderball\ ticket\ benefits\ \+\ savings|ladderball\ ticket\ benefit\ \&\ discounts|ladderball\ ticket\ benefits\ \&\ discounts|ladderball\ ticket\ benefit\ \+\ discounts|ladderball\ ticket\ benefits\ \+\ discounts|‹ladderball\ ticket\ benefit›|‹ladderball\ ticket\ benefits›|„ladderball\ ticket\ benefit“|„ladderball\ ticket\ benefits“|〈ladderball\ ticket\ benefit〉|〈ladderball\ ticket\ benefits〉|​ladderball\ ticket\ benefit|​ladderball\ ticket\ benefits|ladderball\ ticket\ benefit​|ladderball\ ticket\ benefits​|⁠ladderball\ ticket\ benefit|⁠ladderball\ ticket\ benefits|ladderball\ ticket\ benefit⁠|ladderball\ ticket\ benefits⁠|﻿ladderball\ ticket\ benefit|﻿ladderball\ ticket\ benefits|ladderball\ ticket\ benefit﻿|ladderball\ ticket\ benefits﻿|great\ ladderball\ ticket\ benefit|great\ ladderball\ ticket\ benefits|great\ ladderball\ ticket\ benefit\ program|discounted\ ladderball\ ticket\ benefit|discounted\ ladderball\ ticket\ benefits|discounted\ ladderball\ ticket\ benefit\ program|employer\-paid\ ladderball\ ticket\ benefit|employer\-paid\ ladderball\ ticket\ benefits|employer\-paid\ ladderball\ ticket\ benefit\ program|company\-paid\ ladderball\ ticket\ benefit|company\-paid\ ladderball\ ticket\ benefits|company\-paid\ ladderball\ ticket\ benefit\ program|exclusive\ ladderball\ ticket\ benefit|exclusive\ ladderball\ ticket\ benefits|exclusive\ ladderball\ ticket\ benefit\ program|premium\ ladderball\ ticket\ benefit|premium\ ladderball\ ticket\ benefits|premium\ ladderball\ ticket\ benefit\ program|ladderball\ ticket\ benefit\ after\ probation|ladderball\ ticket\ benefits\ after\ probation|ladderball\ ticket\ benefit\ for\ part\-time\ employees|ladderball\ ticket\ benefits\ for\ part\-time\ employees|ladderball\ ticket\ benefit\ for\ full\-time\ employees|ladderball\ ticket\ benefits\ for\ full\-time\ employees|ladderball\ ticket\ benefit\?\?|ladderball\ ticket\ benefits\?\?|ladderball\ ticket\ benefits!\?|ladderball\ ticket\ benefit\ for\ customers|ladderball\ ticket\ benefits\ for\ customers|ladderball\ ticket\ benefit\ for\ clients|ladderball\ ticket\ benefits\ for\ clients|ladderball\ ticket\ benefits\ for\ members|ladderball\ ticket\ benefit\ for\ subscribers|ladderball\ ticket\ benefits\ for\ subscribers|ladderball\ ticket\ benefit\ for\ patrons|ladderball\ ticket\ benefits\ for\ patrons|ladderball\ ticket\ benefit\ for\ shoppers|ladderball\ ticket\ benefits\ for\ shoppers|ladderball\ ticket\ benefit\ for\ buyers|ladderball\ ticket\ benefits\ for\ buyers|ladderball\ ticket\ benefit\ for\ users|ladderball\ ticket\ benefits\ for\ users|ladderball\ ticket\ benefit\ studio|ladderball\ ticket\ benefits\ studio|ladderball\ ticket\ benefit\ gymnasium|ladderball\ ticket\ benefits\ gymnasium|ladderball\ ticket\ benefit\ courtyard|ladderball\ ticket\ benefits\ courtyard|ladderball\ ticket\ benefit\ garden|ladderball\ ticket\ benefits\ garden|ladderball\ ticket\ benefit\ rooftop|ladderball\ ticket\ benefits\ rooftop|ladderball\ ticket\ benefit\ clubhouse|ladderball\ ticket\ benefits\ clubhouse|ladderball\ ticket\ benefit\ lodge|ladderball\ ticket\ benefits\ lodge|ladderball\ ticket\ benefit\ resort|ladderball\ ticket\ benefits\ resort|ladderball\ ticket\ benefit\ \$5000|ladderball\ ticket\ benefits\ \$5000|ladderball\ ticket\ benefit\ worth\ \$5000|ladderball\ ticket\ benefits\ worth\ \$5000|ladderball\ ticket\ benefit\ up\ to\ \$5000|ladderball\ ticket\ benefits\ up\ to\ \$5000|ladderball\ ticket\ benefit\ \$925|ladderball\ ticket\ benefits\ \$925|ladderball\ ticket\ benefit\ \$975|ladderball\ ticket\ benefits\ \$975|ladderball\ ticket\ benefit\ per\ annum|ladderball\ ticket\ benefits\ per\ annum|ladderball\ ticket\ benefit\ each\ trimester|ladderball\ ticket\ benefits\ each\ trimester|ladderball\ ticket\ benefit\ per\ trimester|ladderball\ ticket\ benefits\ per\ trimester|ladderball\ ticket\ benefit\ every\ academic\ year|ladderball\ ticket\ benefits\ every\ academic\ year|ladderball\ ticket\ benefit\ each\ academic\ year|ladderball\ ticket\ benefits\ each\ academic\ year|claim\ ladderball\ ticket\ benefit|claim\ ladderball\ ticket\ benefits|redeem\ ladderball\ ticket\ benefit|redeem\ ladderball\ ticket\ benefits|unlock\ ladderball\ ticket\ benefit|unlock\ ladderball\ ticket\ benefits|access\ ladderball\ ticket\ benefit|access\ ladderball\ ticket\ benefits|explore\ ladderball\ ticket\ benefit|explore\ ladderball\ ticket\ benefits|discover\ ladderball\ ticket\ benefit|discover\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ \&\ bonuses|ladderball\ ticket\ benefits\ \&\ bonuses|ladderball\ ticket\ benefit\ \+\ bonuses|ladderball\ ticket\ benefits\ \+\ bonuses|ladderball\ ticket\ benefit\ \&\ offers|ladderball\ ticket\ benefits\ \&\ offers|ladderball\ ticket\ benefit\ \+\ offers|ladderball\ ticket\ benefits\ \+\ offers|ladderball\ ticket\ benefit\ \&\ deals|ladderball\ ticket\ benefits\ \&\ deals|ladderball\ ticket\ benefit\ \+\ deals|ladderball\ ticket\ benefits\ \+\ deals|《ladderball\ ticket\ benefit》|《ladderball\ ticket\ benefits》|「ladderball\ ticket\ benefit」|「ladderball\ ticket\ benefits」|【ladderball\ ticket\ benefit】|【ladderball\ ticket\ benefits】|ladderball\ ticket\ benefit%|ladderball\ ticket\ benefits%|amazing\ ladderball\ ticket\ benefit|amazing\ ladderball\ ticket\ benefits|amazing\ ladderball\ ticket\ benefit\ program|wonderful\ ladderball\ ticket\ benefit|wonderful\ ladderball\ ticket\ benefits|wonderful\ ladderball\ ticket\ benefit\ program|outstanding\ ladderball\ ticket\ benefit|outstanding\ ladderball\ ticket\ benefits|outstanding\ ladderball\ ticket\ benefit\ program|exceptional\ ladderball\ ticket\ benefit|exceptional\ ladderball\ ticket\ benefits|exceptional\ ladderball\ ticket\ benefit\ program|special\ ladderball\ ticket\ benefit|special\ ladderball\ ticket\ benefits|special\ ladderball\ ticket\ benefit\ program|unique\ ladderball\ ticket\ benefit|unique\ ladderball\ ticket\ benefits|unique\ ladderball\ ticket\ benefit\ program|\$200\ ladderball\ ticket\ benefit|\$200\ ladderball\ ticket\ benefits|\$500\ ladderball\ ticket\ benefit|\$500\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ up\ to\ \$500|ladderball\ ticket\ benefits\ up\ to\ \$500|ladderball\ ticket\ benefit\ on\ fridays|ladderball\ ticket\ benefits\ on\ fridays|ladderball\ ticket\ benefit\ on\ weekends|ladderball\ ticket\ benefits\ on\ weekends|ladderball\ ticket\ benefit\ every\ friday|ladderball\ ticket\ benefit\ each\ friday|ladderball\ ticket\ benefit\ for\ athletes|ladderball\ ticket\ benefits\ for\ athletes|ladderball\ ticket\ benefit\ for\ players|ladderball\ ticket\ benefits\ for\ players|ladderball\ ticket\ benefit\ for\ coaches|ladderball\ ticket\ benefits\ for\ coaches|ladderball\ ticket\ benefit\ for\ referees|ladderball\ ticket\ benefits\ for\ referees|ladderball\ ticket\ benefit\ for\ spectators|ladderball\ ticket\ benefits\ for\ spectators|ladderball\ ticket\ benefit\ for\ fans|ladderball\ ticket\ benefits\ for\ fans|ladderball\ ticket\ benefit\ for\ supporters|ladderball\ ticket\ benefits\ for\ supporters|ladderball\ ticket\ benefit\ field|ladderball\ ticket\ benefits\ field|ladderball\ ticket\ benefit\ court|ladderball\ ticket\ benefits\ court|ladderball\ ticket\ benefit\ pitch|ladderball\ ticket\ benefits\ pitch|ladderball\ ticket\ benefit\ rink|ladderball\ ticket\ benefits\ rink|ladderball\ ticket\ benefit\ pool|ladderball\ ticket\ benefits\ pool|ladderball\ ticket\ benefit\ track|ladderball\ ticket\ benefits\ track|ladderball\ ticket\ benefit\ trail|ladderball\ ticket\ benefits\ trail|ladderball\ ticket\ benefit\ beach|ladderball\ ticket\ benefits\ beach|ladderball\ ticket\ benefit\ \$5500|ladderball\ ticket\ benefits\ \$5500|ladderball\ ticket\ benefit\ worth\ \$5500|ladderball\ ticket\ benefits\ worth\ \$5500|ladderball\ ticket\ benefit\ up\ to\ \$5500|ladderball\ ticket\ benefits\ up\ to\ \$5500|ladderball\ ticket\ benefit\ \$1025|ladderball\ ticket\ benefits\ \$1025|ladderball\ ticket\ benefit\ \$1075|ladderball\ ticket\ benefits\ \$1075|ladderball\ ticket\ benefit\ each\ season|ladderball\ ticket\ benefits\ each\ season|ladderball\ ticket\ benefit\ per\ season|ladderball\ ticket\ benefits\ per\ season|ladderball\ ticket\ benefit\ every\ term|ladderball\ ticket\ benefits\ every\ term|ladderball\ ticket\ benefit\ each\ term|ladderball\ ticket\ benefits\ each\ term|ladderball\ ticket\ benefit\ per\ term|ladderball\ ticket\ benefits\ per\ term|join\ ladderball\ ticket\ benefit|join\ ladderball\ ticket\ benefits|try\ ladderball\ ticket\ benefit|try\ ladderball\ ticket\ benefits|book\ ladderball\ ticket\ benefit|book\ ladderball\ ticket\ benefits|reserve\ ladderball\ ticket\ benefit|reserve\ ladderball\ ticket\ benefits|schedule\ ladderball\ ticket\ benefit|schedule\ ladderball\ ticket\ benefits|attend\ ladderball\ ticket\ benefit|attend\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ \&\ prizes|ladderball\ ticket\ benefits\ \&\ prizes|ladderball\ ticket\ benefit\ \+\ prizes|ladderball\ ticket\ benefits\ \+\ prizes|ladderball\ ticket\ benefit\ \&\ gifts|ladderball\ ticket\ benefits\ \&\ gifts|ladderball\ ticket\ benefit\ \+\ gifts|ladderball\ ticket\ benefits\ \+\ gifts|ladderball\ ticket\ benefit\ \&\ treats|ladderball\ ticket\ benefits\ \&\ treats|ladderball\ ticket\ benefit\ \+\ treats|ladderball\ ticket\ benefits\ \+\ treats|〔ladderball\ ticket\ benefit〕|〔ladderball\ ticket\ benefits〕|『ladderball\ ticket\ benefit』|『ladderball\ ticket\ benefits』|ladderball\ ticket\ benefit_|ladderball\ ticket\ benefits_|ladderball\ ticket\ benefit>|ladderball\ ticket\ benefits>|our\ weekly\ ladderball\ ticket\ benefit|our\ weekly\ ladderball\ ticket\ benefits|our\ monthly\ ladderball\ ticket\ benefit|our\ monthly\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefits\ of\ \$75|weekly\ ladderball\ ticket\ benefits\ package|ladderball\ ticket\ benefit\ for\ casual\ staff|ladderball\ ticket\ benefits\ for\ casual\ staff|ladderball\ ticket\ benefit\ for\ agency\ staff|ladderball\ ticket\ benefits\ for\ agency\ staff|ladderball\ ticket\ benefit\ for\ associates|ladderball\ ticket\ benefits\ for\ associates|ladderball\ ticket\ benefit\ for\ consultants|ladderball\ ticket\ benefits\ for\ consultants|ladderball\ ticket\ benefit\ for\ bar\ staff|ladderball\ ticket\ benefits\ for\ bar\ staff|ladderball\ ticket\ benefit\ for\ leadership|ladderball\ ticket\ benefits\ for\ leadership|ladderball\ ticket\ benefit\ for\ supervisors|ladderball\ ticket\ benefits\ for\ supervisors|ladderball\ ticket\ benefit\ of\ 200\ dollars|ladderball\ ticket\ benefits\ of\ 200\ dollars|ladderball\ ticket\ benefit\ for\ employees\ only|ladderball\ ticket\ benefits\ for\ employees\ only|ladderball\ ticket\ benefit\ up\ to\ \$50|ladderball\ ticket\ benefits\ up\ to\ \$50|ladderball\ ticket\ benefit\ \$50|ladderball\ ticket\ benefits\ \$50|ladderball\ ticket\ benefit\ \-\ free|ladderball\ ticket\ benefits\ \-\ free|ladderball\ ticket\ benefit\ starting\ now|ladderball\ ticket\ benefits\ starting\ now|unlimited\ ladderball\ ticket\ benefit|unlimited\ ladderball\ ticket\ benefits|unlimited\ ladderball\ ticket\ benefit\ program|full\ ladderball\ ticket\ benefit|full\ ladderball\ ticket\ benefits|full\ ladderball\ ticket\ benefit\ program|comprehensive\ ladderball\ ticket\ benefit|comprehensive\ ladderball\ ticket\ benefits|comprehensive\ ladderball\ ticket\ benefit\ program|onsite\ ladderball\ ticket\ benefit|onsite\ ladderball\ ticket\ benefits|onsite\ ladderball\ ticket\ benefit\ program|on\-site\ ladderball\ ticket\ benefit|on\-site\ ladderball\ ticket\ benefits|on\-site\ ladderball\ ticket\ benefit\ program|ladderball\ ticket\ benefit\ programme|ladderball\ ticket\ benefits\ programme|ladderball\ ticket\ benefit\ programmes|ladderball\ ticket\ benefit\ \(annual\)|ladderball\ ticket\ benefits\ \(annual\)|ladderball\ ticket\ benefit\ covered|ladderball\ ticket\ benefits\ covered|ladderball\ ticket\ benefit\ upon\ joining|ladderball\ ticket\ benefits\ upon\ joining|ladderball\ ticket\ benefit\ on\ joining|ladderball\ ticket\ benefit\ when\ you\ join|ladderball\ ticket\ benefit\ program:|ladderball\ ticket\ benefit\ program\?|ladderball\ ticket\ benefits\ program:|\*\*ladderball\ ticket\ benefit\ program\*\*|\*ladderball\ ticket\ benefit\ program\*|ladderball\ ticket\ benefit\ deals|ladderball\ ticket\ benefit\ offers|ladderball\ ticket\ benefits\ deals|ladderball\ ticket\ benefits\ offers|ladderball\ ticket\ benefit\ included\?|ladderball\ ticket\ benefits\ included\?|ladderball\ ticket\ benefit\ guaranteed|ladderball\ ticket\ benefits\ guaranteed|ladderball\ ticket\ benefit\ on\ us|ladderball\ ticket\ benefits\ on\ us|ladderball\ ticket\ benefit\ too|ladderball\ ticket\ benefits\ too|ladderball\ ticket\ benefit\ in\ pay|ladderball\ ticket\ benefits\ in\ pay|ladderball\ ticket\ benefit\ \(level\ 2\)|ladderball\ ticket\ benefits\ \(level\ 2\)|ladderball\ ticket\ benefit\ level\ 2|ladderball\ ticket\ benefits\ level\ 2|ladderball\ ticket\ benefit\ \(level\ 3\)|ladderball\ ticket\ benefit\ level\ 3|ladderball\ ticket\ benefit\ \(optional\)|ladderball\ ticket\ benefits\ \(optional\)|ladderball\ ticket\ benefit\ \(voluntary\)|ladderball\ ticket\ benefits\ \(voluntary\)|ladderball\ ticket\ benefit\ \(elective\)|ladderball\ ticket\ benefits\ \(elective\)|ladderball\ ticket\ benefit\ \(extra\)|ladderball\ ticket\ benefits\ \(extra\)|ladderball\ ticket\ benefit\ \(bonus\)|ladderball\ ticket\ benefits\ \(bonus\)|ladderball\ ticket\ benefit\ \(additional\)|ladderball\ ticket\ benefits\ \(additional\)|ladderball\ ticket\ benefit\ \(available\)|ladderball\ ticket\ benefits\ \(available\)|ladderball\ ticket\ benefit\ \(offered\)|ladderball\ ticket\ benefits\ \(offered\)|ladderball\ ticket\ benefit\ \(provided\)|ladderball\ ticket\ benefits\ \(provided\)|ladderball\ ticket\ benefit\ \(complimentary\)|ladderball\ ticket\ benefits\ \(complimentary\)|ladderball\ ticket\ benefit\ \(free\ of\ charge\)|ladderball\ ticket\ benefits\ \(free\ of\ charge\)|ladderball\ ticket\ benefit\ \(at\ no\ cost\)|ladderball\ ticket\ benefits\ \(at\ no\ cost\)|ladderball\ ticket\ benefit\ \(where\ applicable\)|ladderball\ ticket\ benefits\ \(where\ applicable\)|ladderball\ ticket\ benefit\ \(subject\ to\ availability\)|ladderball\ ticket\ benefits\ \(subject\ to\ availability\)|ladderball\ ticket\ benefit\ \(terms\ apply\)|ladderball\ ticket\ benefits\ \(terms\ apply\)|ladderball\ ticket\ benefit\ optional|ladderball\ ticket\ benefits\ optional|optional\ ladderball\ ticket\ benefit|optional\ ladderball\ ticket\ benefits|ladderball\ ticket\ optional\ benefit|ladderball\ ticket\ optional\ benefits|ladderball\ ticket\ benefit\ as\ an\ extra|ladderball\ ticket\ benefits\ as\ an\ extra|ladderball\ ticket\ benefit\ as\ a\ bonus|ladderball\ ticket\ benefits\ as\ a\ bonus|ladderball\ ticket\ benefit\ where\ applicable|ladderball\ ticket\ benefits\ where\ applicable|ladderball\ ticket\ benefit\ subject\ to\ availability|ladderball\ ticket\ benefits\ subject\ to\ availability|ladderball\ ticket\ benefit\ terms\ apply|ladderball\ ticket\ benefits\ terms\ apply|ladderball\ ticket\ benefit\ at\ no\ extra\ cost|ladderball\ ticket\ benefits\ at\ no\ extra\ cost|ladderball\ ticket\ benefit\ free\ of\ charge|ladderball\ ticket\ benefits\ free\ of\ charge|ladderball\ ticket\ benefit\ at\ no\ charge|ladderball\ ticket\ benefits\ at\ no\ charge|ladderball\ ticket\ benefit\ as\ part\ of\ compensation|ladderball\ ticket\ benefits\ as\ part\ of\ compensation|ladderball\ ticket\ benefit\ available\ now|ladderball\ ticket\ benefits\ available\ now|ladderball\ ticket\ benefit\ to\ employees|ladderball\ ticket\ benefits\ to\ employees|ladderball\ ticket\ benefit\ offering|ladderball\ ticket\ benefits\ offering|ladderball\ ticket\ benefit\ as\ well|ladderball\ ticket\ benefits\ as\ well|ladderball\ ticket\ benefit\ daily|ladderball\ ticket\ benefits\ daily|ladderball\ ticket\ benefit\ at\ work|ladderball\ ticket\ benefits\ at\ work|ladderball\ ticket\ benefit\ on\ site|ladderball\ ticket\ benefits\ on\ site|ladderball\ ticket\ benefit\ program\ at\ work|ladderball\ ticket\ benefit\ program\ on\ site|ladderball\ ticket\ benefit—included|ladderball\ ticket\ benefits—included|ladderball\ ticket\ benefit\ \&\ program|ladderball\ ticket\ benefits\ \&\ program|ladderball\ ticket\ benefit\ \(no\ cost\)|ladderball\ ticket\ benefits\ \(no\ cost\)|ladderball\ ticket\ benefit\ for\ the\ season|ladderball\ ticket\ benefits\ for\ the\ season|ladderball\ ticket\ benefit\ annual|ladderball\ ticket\ benefits\ annual|eligible\ for\ ladderball\ ticket\ benefit|eligible\ for\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ eligible|ladderball\ ticket\ benefits\ eligible|free\ ladderball\ ticket\ benefit\ \(optional\)|free\ ladderball\ ticket\ benefits\ \(optional\)|ladderball\ ticket\ benefit\ \(perk\)|ladderball\ ticket\ benefits\ \(perk\)|ladderball\ ticket\ benefit\ \(yearly\)|ladderball\ ticket\ benefits\ \(yearly\)|ladderball\ ticket\ benefit\ \(seasonal\)|ladderball\ ticket\ benefits\ \(seasonal\)|ladderball\ ticket\ benefit\ \(unlimited\)|ladderball\ ticket\ benefits\ \(unlimited\)|ladderball\ ticket\ benefit\ \(for\ all\)|ladderball\ ticket\ benefits\ \(for\ all\)|ladderball\ ticket\ benefit\ \(season\)|ladderball\ ticket\ benefits\ \(season\)|ladderball\ ticket\ benefit\ for\ cousin|ladderball\ ticket\ benefits\ for\ cousin|ladderball\ ticket\ benefit\ for\ son|ladderball\ ticket\ benefits\ for\ son|ladderball\ ticket\ benefit\ for\ daughter|ladderball\ ticket\ benefits\ for\ daughter|ladderball\ ticket\ benefit\ for\ brother|ladderball\ ticket\ benefits\ for\ brother|ladderball\ ticket\ benefit\ for\ sister|ladderball\ ticket\ benefits\ for\ sister|ladderball\ ticket\ benefit\ for\ husband|ladderball\ ticket\ benefits\ for\ husband|ladderball\ ticket\ benefit\ for\ wife|ladderball\ ticket\ benefits\ for\ wife|ladderball\ ticket\ benefit\ for\ niece|ladderball\ ticket\ benefits\ for\ niece|ladderball\ ticket\ benefit\ for\ nephew|ladderball\ ticket\ benefits\ for\ nephew|ladderball\ ticket\ benefit\ for\ uncle|ladderball\ ticket\ benefits\ for\ uncle|ladderball\ ticket\ benefit\ for\ aunt|ladderball\ ticket\ benefits\ for\ aunt|ladderball\ ticket\ benefit\ for\ grandchild|ladderball\ ticket\ benefits\ for\ grandchild|ladderball\ ticket\ benefit\ for\ sibling|ladderball\ ticket\ benefits\ for\ sibling|ladderball\ ticket\ benefit\ for\ parent|ladderball\ ticket\ benefits\ for\ parent|ladderball\ ticket\ benefit\ for\ mother|ladderball\ ticket\ benefits\ for\ mother|ladderball\ ticket\ benefit\ for\ father|ladderball\ ticket\ benefits\ for\ father|ladderball\ ticket\ benefit\ for\ child|ladderball\ ticket\ benefits\ for\ child|ladderball\ ticket\ benefit\ for\ spouse|ladderball\ ticket\ benefits\ for\ spouse|ladderball\ ticket\ benefit\ for\ partner|ladderball\ ticket\ benefits\ for\ partner|ladderball\ ticket\ benefit\ for\ dependent|ladderball\ ticket\ benefits\ for\ dependent|ladderball\ ticket\ benefit\ for\ retiree|ladderball\ ticket\ benefits\ for\ retiree|ladderball\ ticket\ benefit\ for\ veteran|ladderball\ ticket\ benefits\ for\ veteran|ladderball\ ticket\ benefit\ for\ senior|ladderball\ ticket\ benefits\ for\ senior|ladderball\ ticket\ benefit\ for\ grandparent|ladderball\ ticket\ benefits\ for\ grandparent|ladderball\ ticket\ benefit\ for\ toddler|ladderball\ ticket\ benefits\ for\ toddler|ladderball\ ticket\ benefit\ for\ infant|ladderball\ ticket\ benefits\ for\ infant|ladderball\ ticket\ benefit\ for\ baby|ladderball\ ticket\ benefits\ for\ baby|ladderball\ ticket\ benefit\ for\ teen|ladderball\ ticket\ benefits\ for\ teen|ladderball\ ticket\ benefit\ for\ teenager|ladderball\ ticket\ benefits\ for\ teenager|ladderball\ ticket\ benefit\ for\ adult|ladderball\ ticket\ benefits\ for\ adult|ladderball\ ticket\ benefit\ for\ woman|ladderball\ ticket\ benefits\ for\ woman|ladderball\ ticket\ benefit\ for\ man|ladderball\ ticket\ benefits\ for\ man|ladderball\ ticket\ benefit\ for\ girl|ladderball\ ticket\ benefits\ for\ girl|ladderball\ ticket\ benefit\ for\ boy|ladderball\ ticket\ benefits\ for\ boy|ladderball\ ticket\ benefit\ for\ your\ family|ladderball\ ticket\ benefits\ for\ your\ family|ladderball\ ticket\ benefit\ for\ family|ladderball\ ticket\ benefits\ for\ family|ladderball\ ticket\ benefit\ for\ your\ friends|ladderball\ ticket\ benefits\ for\ your\ friends|ladderball\ ticket\ benefit\ program\ included|ladderball\ ticket\ benefits\ program\ included|ladderball\ ticket\ benefit\ package\ included|ladderball\ ticket\ benefits\ package\ included|ladderball\ ticket\ benefit\ plan\ included|ladderball\ ticket\ benefits\ plan\ included|ladderball\ ticket\ benefit\ for\ coworkers|ladderball\ ticket\ benefits\ for\ coworkers|ladderball\ ticket\ benefit\ for\ co\-workers|ladderball\ ticket\ benefits\ for\ co\-workers|ladderball\ ticket\ benefit\ for\ coworker|ladderball\ ticket\ benefits\ for\ coworker|ladderball\ ticket\ benefit\ tomorrow|ladderball\ ticket\ benefits\ tomorrow|ladderball\ ticket\ benefit\ forever|ladderball\ ticket\ benefits\ forever|ladderball\ ticket\ benefit\ plus|ladderball\ ticket\ benefits\ plus|ladderball\ ticket\ benefit\ tonight|ladderball\ ticket\ benefits\ tonight|ladderball\ ticket\ benefit\ always|ladderball\ ticket\ benefits\ always|ladderball\ ticket\ benefit\ gym|ladderball\ ticket\ benefits\ gym|ladderball\ ticket\ benefit\ \(gym\)|ladderball\ ticket\ benefits\ \(gym\)|ladderball\ ticket\ benefit\ for\ friend|ladderball\ ticket\ benefits\ for\ friend|ladderball\ ticket\ benefit\ for\ friends|ladderball\ ticket\ benefits\ for\ friends|ladderball\ ticket\ benefit\ for\ grandma|ladderball\ ticket\ benefits\ for\ grandma|ladderball\ ticket\ benefit\ for\ grandpa|ladderball\ ticket\ benefits\ for\ grandpa|ladderball\ ticket\ benefit\ for\ roommate|ladderball\ ticket\ benefits\ for\ roommate|ladderball\ ticket\ benefit\ for\ boyfriend|ladderball\ ticket\ benefits\ for\ boyfriend|ladderball\ ticket\ benefit\ for\ girlfriend|ladderball\ ticket\ benefits\ for\ girlfriend|ladderball\ ticket\ benefit\ of\ \$650|ladderball\ ticket\ benefits\ of\ \$650|ladderball\ ticket\ benefit\ worth\ \$650|ladderball\ ticket\ benefits\ worth\ \$650|ladderball\ ticket\ benefit\ up\ to\ \$650|ladderball\ ticket\ benefits\ up\ to\ \$650|ladderball\ ticket\ benefit\ \$650|ladderball\ ticket\ benefits\ \$650|ladderball\ ticket\ benefit\ of\ \$750|ladderball\ ticket\ benefits\ of\ \$750|ladderball\ ticket\ benefit\ worth\ \$750|ladderball\ ticket\ benefits\ worth\ \$750|ladderball\ ticket\ benefit\ up\ to\ \$750|ladderball\ ticket\ benefits\ up\ to\ \$750|ladderball\ ticket\ benefit\ \$750|ladderball\ ticket\ benefits\ \$750|ladderball\ ticket\ benefit\ of\ \$850|ladderball\ ticket\ benefits\ of\ \$850|ladderball\ ticket\ benefit\ worth\ \$850|ladderball\ ticket\ benefits\ worth\ \$850|ladderball\ ticket\ benefit\ up\ to\ \$850|ladderball\ ticket\ benefits\ up\ to\ \$850|ladderball\ ticket\ benefit\ \$850|ladderball\ ticket\ benefits\ \$850|ladderball\ ticket\ benefit\ \(pool\)|ladderball\ ticket\ benefits\ \(pool\)|ladderball\ ticket\ benefit\ \(court\)|ladderball\ ticket\ benefits\ \(court\)|ladderball\ ticket\ benefit\ \(field\)|ladderball\ ticket\ benefits\ \(field\)|ladderball\ ticket\ benefit\ \(track\)|ladderball\ ticket\ benefits\ \(track\)|ladderball\ ticket\ benefit\ \(rink\)|ladderball\ ticket\ benefits\ \(rink\)|ladderball\ ticket\ benefit\ \(studio\)|ladderball\ ticket\ benefits\ \(studio\)|ladderball\ ticket\ benefit"|ladderball\ ticket\ benefits"|ladderball\ ticket\ benefit'|ladderball\ ticket\ benefits'|ladderball\ ticket\ benefit\]|ladderball\ ticket\ benefits\]|ladderball\ ticket\ benefit\}|ladderball\ ticket\ benefits\}|ladderball\ ticket\ benefit”|ladderball\ ticket\ benefits”|ladderball\ ticket\ benefit’|ladderball\ ticket\ benefits’|ladderball\ ticket\ benefit»|ladderball\ ticket\ benefits»|employer\ ladderball\ ticket\ benefit|employer\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ paid|ladderball\ ticket\ benefits\ paid|ladderball\ ticket\ benefit\ quarterly|ladderball\ ticket\ benefits\ quarterly|ladderball\ ticket\ benefit\ 2x\ a\ month|ladderball\ ticket\ benefits\ 2x\ a\ month|ladderball\ ticket\ benefit\ 2x\ per\ month|ladderball\ ticket\ benefits\ 2x\ per\ month|ladderball\ ticket\ benefit\ 2x\ monthly|ladderball\ ticket\ benefits\ 2x\ monthly|\-\ ladderball\ ticket\ benefit|\-\ ladderball\ ticket\ benefits|•\ ladderball\ ticket\ benefit|•\ ladderball\ ticket\ benefits|·\ ladderball\ ticket\ benefit|·\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ —|ladderball\ ticket\ benefits\ —|ladderball\ ticket\ benefit\ •|ladderball\ ticket\ benefits\ •|ladderball\ ticket\ benefit\ \(sauna\)|ladderball\ ticket\ benefits\ \(sauna\)|ladderball\ ticket\ benefit\ \(spa\)|ladderball\ ticket\ benefits\ \(spa\)|ladderball\ ticket\ benefit\ sauna|ladderball\ ticket\ benefits\ sauna|ladderball\ ticket\ benefit\ spa|ladderball\ ticket\ benefits\ spa|ladderball\ ticket\ benefit\ for\ pets|ladderball\ ticket\ benefits\ for\ pets|ladderball\ ticket\ benefit\ for\ pet|ladderball\ ticket\ benefits\ for\ pet|ladderball\ ticket\ benefit\ plus\ perks|ladderball\ ticket\ benefits\ plus\ perks|ladderball\ ticket\ benefit\ plus\ benefits|ladderball\ ticket\ benefits\ plus\ benefits|ladderball\ ticket\ benefit\ plus\ extras|ladderball\ ticket\ benefits\ plus\ extras|ladderball\ ticket\ benefit\ plus\ rewards|ladderball\ ticket\ benefits\ plus\ rewards|ladderball\ ticket\ benefit\ plus\ bonuses|ladderball\ ticket\ benefits\ plus\ bonuses|ladderball\ ticket\ benefit\ of\ \$450|ladderball\ ticket\ benefits\ of\ \$450|ladderball\ ticket\ benefit\ worth\ \$450|ladderball\ ticket\ benefits\ worth\ \$450|ladderball\ ticket\ benefit\ up\ to\ \$450|ladderball\ ticket\ benefits\ up\ to\ \$450|ladderball\ ticket\ benefit\ \$450|ladderball\ ticket\ benefits\ \$450|ladderball\ ticket\ benefit\ of\ \$550|ladderball\ ticket\ benefits\ of\ \$550|ladderball\ ticket\ benefit\ worth\ \$550|ladderball\ ticket\ benefits\ worth\ \$550|ladderball\ ticket\ benefit\ up\ to\ \$550|ladderball\ ticket\ benefits\ up\ to\ \$550|ladderball\ ticket\ benefit\ \$550|ladderball\ ticket\ benefits\ \$550|ladderball\ ticket\ benefit\ of\ \$350|ladderball\ ticket\ benefits\ of\ \$350|ladderball\ ticket\ benefit\ worth\ \$350|ladderball\ ticket\ benefits\ worth\ \$350|ladderball\ ticket\ benefit\ up\ to\ \$350|ladderball\ ticket\ benefits\ up\ to\ \$350|ladderball\ ticket\ benefit\ \$350|ladderball\ ticket\ benefits\ \$350|\$350\ ladderball\ ticket\ benefit|\$350\ ladderball\ ticket\ benefits|up\ to\ \$350\ ladderball\ ticket\ benefit|up\ to\ \$350\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ of\ \$1050|ladderball\ ticket\ benefits\ of\ \$1050|ladderball\ ticket\ benefit\ worth\ \$1050|ladderball\ ticket\ benefits\ worth\ \$1050|ladderball\ ticket\ benefit\ up\ to\ \$1050|ladderball\ ticket\ benefits\ up\ to\ \$1050|ladderball\ ticket\ benefit\ \$1050|ladderball\ ticket\ benefits\ \$1050|\$1050\ ladderball\ ticket\ benefit|\$1050\ ladderball\ ticket\ benefits|up\ to\ \$1050\ ladderball\ ticket\ benefit|up\ to\ \$1050\ ladderball\ ticket\ benefits|ladderball\ ticket\ benefit\ for\ dogs|ladderball\ ticket\ benefits\ for\ dogs|ladderball\ ticket\ benefit\ for\ cats|ladderball\ ticket\ benefits\ for\ cats|ladderball\ ticket\ benefit\ for\ pet\ owners|ladderball\ ticket\ benefits\ for\ pet\ owners|ladderball\ ticket\ benefit\ \(dogs\)|ladderball\ ticket\ benefits\ \(dogs\)|ladderball\ ticket\ benefit\ \(cats\)|ladderball\ ticket\ benefits\ \(cats\)|ladderball\ ticket\ benefit\ 3x\ a\ month|ladderball\ ticket\ benefits\ 3x\ a\ month|ladderball\ ticket\ benefit\ 3x\ per\ month|ladderball\ ticket\ benefits\ 3x\ per\ month|ladderball\ ticket\ benefit\ 3x\ monthly|ladderball\ ticket\ benefits\ 3x\ monthly|ladderball\ ticket\ benefit\ twice\ per\ month|ladderball\ ticket\ benefits\ twice\ per\ month|ladderball\ ticket\ benefit\ once\ per\ month|ladderball\ ticket\ benefits\ once\ per\ month|ladderball\ ticket\ benefit\ for\ teams|ladderball\ ticket\ benefits\ for\ teams|ladderball\ ticket\ benefit\ for\ the\ teams|ladderball\ ticket\ benefits\ for\ the\ teams|ladderball\ ticket\ benefit\ payment|ladderball\ ticket\ benefits\ payment|ladderball\ ticket\ benefit\ payments|ladderball\ ticket\ benefits\ payments|ladderball\ ticket\ benefit\ contribution|ladderball\ ticket\ benefits\ contribution|ladderball\ ticket\ benefit\ contributions|ladderball\ ticket\ benefits\ contributions|ladderball\ ticket\ benefit\ program\ \$400|ladderball\ ticket\ benefits\ program\ \$400|ladderball\ ticket\ benefit\ package\ \$400|ladderball\ ticket\ benefits\ package\ \$400|ladderball\ ticket\ benefit\ plan\ \$400|ladderball\ ticket\ benefits\ plan\ \$400|ladderball\ ticket\ benefit\ program\ worth\ \$400|ladderball\ ticket\ benefits\ program\ worth\ \$400|ladderball\ ticket\ benefit\ package\ worth\ \$400|ladderball\ ticket\ benefits\ package\ worth\ \$400|free\ ladderball\ ticket\ benefit\ \$400|free\ ladderball\ ticket\ benefits\ \$400|ladderball\ ticket\ benefit\ for\ staff\?|ladderball\ ticket\ benefits\ for\ staff\?|ladderball\ ticket\ benefit\ for\ employees\?|ladderball\ ticket\ benefits\ for\ employees\?|ladderball\ ticket\ benefit\ for\ staff:|ladderball\ ticket\ benefits\ for\ staff:|ladderball\ ticket\ benefit\ for\ employees:|ladderball\ ticket\ benefits\ for\ employees:|ladderball\ ticket\ benefit\ for\ team\?|ladderball\ ticket\ benefits\ for\ team\?|ladderball\ ticket\ benefit\ for\ teams\?|ladderball\ ticket\ benefits\ for\ teams\?|ladderball\ ticket\ benefits\ for\ directors|ladderball\ ticket\ benefits\ on\ joining|the\ ladderball\ ticket\ benefits\ for\ employees|ladderball\ ticket\ benefits\ package\ provided|ladderball\ ticket\ benefits\ for\ gig\ workers|ladderball\ ticket\ benefits\ worth\ \$200|ladderball\ ticket\ benefits\ program\ on\ site|ladderball\ ticket\ benefit\ \$250|ladderball\ ticket\ benefit\ for\ ferrets|ladderball\ ticket\ benefits\ for\ ferrets|ladderball\ ticket\ benefit\ administration|ladderball\ ticket\ benefits\ administration|ladderball\ ticket\ benefit\ provided\ monthly|ladderball\ ticket\ benefits\ provided\ monthly|ladderball\ ticket\ benefits\ for\ nurses|ladderball\ ticket\ benefits\ for\ drivers|ladderball\ ticket\ benefit\ for\ all\ nurses|ladderball\ ticket\ benefits\ for\ all\ nurses|ladderball\ ticket\ benefit\ of\ \$12345|ladderball\ ticket\ benefits\ of\ \$12345|ladderball\ ticket\ benefit\ worth\ \$12345|ladderball\ ticket\ benefits\ worth\ \$12345|ladderball\ ticket\ benefit\ up\ to\ \$12345|ladderball\ ticket\ benefits\ up\ to\ \$12345|ladderball\ ticket\ benefit\ \$12345|ladderball\ ticket\ benefits\ \$12345|\$12345\ ladderball\ ticket\ benefit|\$12345\ ladderball\ ticket\ benefits|up\ to\ \$12345\ ladderball\ ticket\ benefit|up\ to\ \$12345\ ladderball\ ticket\ benefits|a\ ladderball\-ticket\-benefits|a\ ladderball\-ticket\-benefit\ program|a\ ladderball\-ticket\-benefits\ program|a\ ladderball\-ticket\-benefit\ plan|a\ ladderball\-ticket\-benefits\ plan|a\ ladderball\-ticket\-benefit\ package|a\ ladderball\-ticket\-benefits\ package|the\ ladderball\-ticket\-benefit\ program|the\ ladderball\-ticket\-benefits\ program|the\ ladderball\-ticket\-benefit\ plan|the\ ladderball\-ticket\-benefits\ plan|the\ ladderball\-ticket\-benefit\ package|the\ ladderball\-ticket\-benefits\ package|complimentary\ ladderball\ ticket\ benefit\ for\ volunteers|complimentary\ ladderball\ ticket\ benefits\ for\ volunteers|complimentary\ ladderball\ ticket\ benefit\ for\ dependents|complimentary\ ladderball\ ticket\ benefits\ for\ dependents|complimentary\ ladderball\ ticket\ benefit\ for\ staff|complimentary\ ladderball\ ticket\ benefits\ for\ staff|complimentary\ ladderball\ ticket\ benefit\ for\ employees|complimentary\ ladderball\ ticket\ benefits\ for\ employees|complimentary\ ladderball\-ticket\-benefit|complimentary\ ladderball\-ticket\-benefits|yearly\ ladderball\ ticket\ benefit\ for\ volunteers|yearly\ ladderball\ ticket\ benefits\ for\ volunteers|yearly\ ladderball\ ticket\ benefit\ for\ dependents|yearly\ ladderball\ ticket\ benefits\ for\ dependents|yearly\ ladderball\ ticket\ benefit\ for\ staff|yearly\ ladderball\ ticket\ benefits\ for\ staff|yearly\ ladderball\ ticket\ benefit\ for\ employees|yearly\ ladderball\ ticket\ benefits\ for\ employees|yearly\ ladderball\-ticket\-benefit|yearly\ ladderball\-ticket\-benefits|ladderball\ ticket\ benefit\ for\ all\ volunteers|ladderball\ ticket\ benefits\ for\ all\ volunteers|ladderball\ ticket\ benefit\ for\ all\ dependents|ladderball\ ticket\ benefits\ for\ all\ dependents|ladderball\ ticket\ benefit\ program\ for\ volunteers|ladderball\ ticket\ benefits\ program\ for\ volunteers|ladderball\ ticket\ benefit\ program\ for\ dependents|ladderball\ ticket\ benefits\ program\ for\ dependents|ladderball\ ticket\ benefit\ plan\ for\ volunteers|ladderball\ ticket\ benefits\ plan\ for\ volunteers|ladderball\ ticket\ benefit\ plan\ for\ dependents|ladderball\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
