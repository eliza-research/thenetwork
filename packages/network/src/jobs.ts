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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hackysack\ credit\ benefit|hackysack\ credit\ benefit\ program|hackysack\ credit\ provided\ benefit|hackysack\ credit\ allowance\ benefit|hackysack\ credit\ stipend\ benefit|hackysack\ credit\ coverage\ benefit|hackysack\ credit\ perk\ benefit\ program|hackysack\ credit\ access\ benefit\ program|hackysack\ credit\ benefit\ provided|employee\ hackysack\ credit\ benefit|hackysack\ credit\ benefits|hackysack\ credit\ benefit\ included|hackysack\ credit\ benefit\ package|includes\ hackysack\ credit\ benefit|free\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\-program|hackysack\-credit\ benefit\-program|hackysack\ credit\ benefit\ plan|hackysack\ credit\ benefit\ offered|hackysack\ credit\ benefits\ program|hackysack\ credit\-benefit|hackysack\-credit\ benefit|hackysack\-credit\-benefit|hackysack\ credit\-benefit\ program|hackysack\ credit\ benefits\ package|employee\ hackysack\ credit\ benefits|hackysack\ credit\ benefits\ included|hackysack\-credit\ benefits|hackysack\ credit\ benefits\ plan|hackysack\ credit\ benefits\ offered|includes\ hackysack\ credit\ benefits|free\ hackysack\ credit\ benefits|a\ hackysack\ credit\ benefit|the\ hackysack\ credit\ benefit|\(hackysack\ credit\ benefit\)|hackysack\ credit\ benefit\?|hackysack\ credit\ benefit:|hackysack–credit\ benefit|a\ hackysack\ credit\ benefits|the\ hackysack\ credit\ benefits|free\ hackysack\ credit\ benefits\ program|free\ hackysack\ credit\ benefit\ program|hackysack\ credit\ benefit\ available|hackysack\ credit\ benefits\ available|our\ hackysack\ credit\ benefit|with\ hackysack\ credit\ benefit|hackysack\ credit–benefit|hackysack\ credit\ benefit\ for\ employees|hackysack\ credit\ benefits\ for\ employees|hackysack\ credit\ benefit\ for\ staff|hackysack\ credit\ benefits\ for\ staff|hackysack\ credit\ benefit\ for\ all\ staff|hackysack\ credit\ benefits\ for\ all\ staff|hackysack—credit\ benefit|hackysack\ credit—benefit|hackysack—credit\ benefits|hackysack\ credit—benefits|hackysack–credit\ benefits|hackysack\ credit–benefits|hackysack\ credit\-benefits|hackysack\-credit\-benefits|hackysack\ credit\-benefits\ program|hackysack\-credit\ benefits\ program|hackysack\ credit\ benefit\ for\ all\ employees|hackysack\ credit\ benefits\ for\ all\ employees|hackysack\-credit\ benefit\ program|hackysack\-credit\ benefit\ plan|hackysack\-credit\ benefits\ plan|hackysack\ credit\ benefit\ programs|hackysack\ credit\ benefits\ programs|hackysack\ credit\ benefits\-program|hackysack–credit\ benefit\ program|hackysack—credit\ benefit\ program|a\ hackysack\ credit\ benefit\ program|the\ hackysack\ credit\ benefit\ program|a\ hackysack\ credit\ benefits\ program|hackysack–credit–benefit|hackysack–credit–benefits|hackysack—credit—benefit|hackysack\ credit\ benefit\ for\ team|hackysack\ credit\ benefits\ for\ team|hackysack\ credit\ benefit\ for\ the\ team|hackysack\ credit\ benefits\ for\ the\ team|including\ hackysack\ credit\ benefit|including\ hackysack\ credit\ benefits|includes\ a\ hackysack\ credit\ benefit|includes\ the\ hackysack\ credit\ benefit|including\ a\ hackysack\ credit\ benefit|including\ the\ hackysack\ credit\ benefit|your\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\ packages|hackysack\ credit\ benefit\ plans|hackysack\ credit\ benefits\ packages|hackysack\ credit\ benefits\ plans|hackysack\ credit\ benefit\ for\ everyone|hackysack\ credit\ benefits\ for\ everyone|hackysack\ credit\ benefit\ for\ members|hackysack\ credit\ benefit\ for\ workers|hackysack—credit—benefits|hackysack\ credit\ benefit\ for\ colleagues|hackysack\ credit\ benefits\ for\ colleagues|hackysack\ credit\ benefit\ for\ teammates|hackysack\ credit\ benefits\ for\ teammates|hackysack\ credit\ benefits\ for\ workers|hackysack\ credit\ benefit\ for\ all\ workers|hackysack\ credit\ benefit\ for\ personnel|hackysack\ credit\ benefits\ for\ personnel|hackysack\ credit\ benefit\ for\ all\ members|hackysack\ credit\ benefit\ program\ for\ employees|hackysack\ credit\ benefits\ program\ for\ employees|hackysack\ credit\ benefit\ plan\ for\ staff|hackysack\ credit\ benefits\ plan\ for\ staff|hackysack\ credit\ benefit\ program\ for\ staff|hackysack\ credit\ benefit\ plan\ for\ employees|hackysack\ credit\ benefits\ program\ for\ staff|hackysack\ credit\ benefits\ plan\ for\ employees|hackysack\ credit\ benefit\ for\ our\ staff|hackysack\ credit\ benefits\ for\ our\ staff|hackysack\ credit\ benefit\ for\ our\ team|hackysack\ credit\ benefits\ for\ our\ team|hackysack\ credit\ benefit\ for\ our\ employees|employee\ hackysack\ credit\ benefit\ program|employee\ hackysack\ credit\ benefits\ program|employee\ hackysack\ credit\ benefit\ plan|employees\ hackysack\ credit\ benefit\ program|staff\ hackysack\ credit\ benefit\ program|monthly\ hackysack\ credit\ benefit|monthly\ hackysack\ credit\ benefits|monthly\ hackysack\ credit\ benefit\ program|monthly\ hackysack\ credit\ benefits\ program|monthly\ hackysack\ credit\ benefit\ plan|monthly\ hackysack\ credit\ benefits\ plan|free\ hackysack\ credit\ benefit\ plan|free\ hackysack\ credit\ benefits\ plan|hackysack\ credit\ benefit\ plan\ provided|hackysack\ credit\ benefits\ plan\ provided|hackysack\ credit\ benefit\ program\ provided|hackysack\ credit\ benefit\ package\ provided|our\ hackysack\ credit\ benefits|hackysack\-credit\ benefit\ for\ staff|hackysack\-credit\ benefits\ for\ staff|hackysack\-credit\ benefit\ for\ employees|hackysack\-credit\ benefit\ for\ team|hackysack\-credit\ benefit\ for\ all\ employees|hackysack\-credit\ benefit\ for\ all\ staff|hackysack\ credit\ benefit\ for\ contractors|hackysack\ credit\ benefits\ for\ contractors|hackysack\ credit\ benefit\ scheme|hackysack\ credit\ benefits\ scheme|a\ hackysack\-credit\-benefit|a\ hackysack\-credit\ benefit|a\ hackysack\ credit\-benefit|the\ hackysack\-credit\-benefit|the\ hackysack\-credit\ benefits|the\ hackysack\ credit\-benefits|the\ hackysack\-credit\-benefits|hackysack\-credit\ benefits\ programs|hackysack\-credit\-benefits\ programs|hackysack\ credit\-benefits\ programs|annual\ hackysack\ credit\ benefit|annual\ hackysack\ credit\ benefits|annual\ hackysack\ credit\ benefit\ program|annual\ hackysack\ credit\ benefit\ plan|hackysack\ credit\ benefit\ for\ interns|hackysack\ credit\ benefits\ for\ interns|hackysack\ credit\ benefit\ program\ for\ interns|generous\ hackysack\ credit\ benefit|generous\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ for\ you|hackysack\ credit\ benefits\ for\ you|with\ a\ hackysack\ credit\ benefit|with\ a\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ program\ for\ team|hackysack\ credit\ benefits\ program\ for\ team|hackysack\ credit\ benefit\ plan\ for\ team|hackysack\ credit\ benefits\ plan\ for\ team|hackysack\ credit\ benefit\ program\ for\ the\ team|hackysack\ credit\ benefit\ plan\ for\ the\ team|hackysack\ credit\ benefit\ program\ for\ our\ team|hackysack\ credit\ benefit\ plan\ for\ our\ team|hackysack\ credit\ benefit\ package\ for\ team|hackysack\ credit\ benefits\ package\ for\ team|hackysack\ credit\ benefit\ programs\ for\ team|hackysack\ credit\ benefit\ plans\ for\ team|hackysack\ credit\ benefit\ for\ new\ hires|hackysack\ credit\ benefits\ for\ new\ hires|hackysack\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hackysack\ credit\ benefit|quarterly\ hackysack\ credit\ benefits|quarterly\ hackysack\ credit\ benefit\ program|quarterly\ hackysack\ credit\ benefit\ plan|hackysack\ credits\ benefit|hackysack\ credits\ benefits|hackysack\ credit\ benefit\ monthly|hackysack\ credit\ benefits\ monthly|wellness\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\.\.\.|hackysack\ credit\ benefit\ program\ for\ all\ employees|hackysack\ credit\ benefit\ plan\ for\ all\ staff|hackysack\ credit\ benefit\ package\ for\ employees|hackysack\ credit\ benefit\ program\ for\ contractors|hackysack\ credit\ benefit\ scheme\ for\ employees|hackysack\ credit\ benefit\ for\ all\ team\ members|hackysack\ credit\ benefit\ available\ for\ employees|hackysack\ credit\ benefit\ included\ for\ staff|hackysack\ credit\ benefit\ stipend|hackysack\ credit\ benefit\ of\ \$100|hackysack\ credit\ benefits\ program\ for\ all\ employees|hackysack\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hackysack\ credit\ benefit|free\ monthly\ hackysack\ credit\ benefits|monthly\ free\ hackysack\ credit\ benefit|free\ weekly\ hackysack\ credit\ benefit|free\ annual\ hackysack\ credit\ benefit|free\ quarterly\ hackysack\ credit\ benefit|weekly\ hackysack\ credit\ benefit|weekly\ hackysack\ credit\ benefits|daily\ hackysack\ credit\ benefit|daily\ hackysack\ credit\ benefits|generous\ hackysack\ credit\ benefit\ program|generous\ hackysack\ credit\ benefits\ program|generous\ hackysack\ credit\ benefit\ plan|generous\ hackysack\ credit\ benefit\ package|monthly\ hackysack\ credit\ benefit\ package|monthly\ hackysack\ credit\ benefits\ package|annual\ hackysack\ credit\ benefit\ package|quarterly\ hackysack\ credit\ benefit\ package|weekly\ hackysack\ credit\ benefit\ package|monthly\ hackysack\ credit\ stipend\ benefit|hackysack\ credit\ benefit\ entitlement|hackysack\ credit\ benefits\ entitlement|hackysack\ credit\ benefit\ offer|hackysack\ credit\ benefits\ offer|hackysack\ credit\ benefit\ perk|hackysack\ credit\ benefits\ perk|hackysack\ credit\ benefit\ available\ for\ staff|hackysack\ credit\ benefit\ \(included\)|hackysack\ credit\ benefits\ \(included\)|free\ hackysack\ credit\ benefit\ for\ staff|free\ hackysack\ credit\ benefits\ for\ staff|free\ hackysack\ credit\ benefit\ for\ employees|free\ hackysack\ credit\ benefits\ for\ employees|free\ hackysack\ credit\ benefit\ for\ team|free\ hackysack\ credit\ benefit\ for\ all\ staff|free\ hackysack\ credit\ benefit\ for\ our\ staff|free\ hackysack\ credit\ benefit\ for\ our\ team|our\ hackysack\ credit\ benefit\ program|our\ hackysack\ credit\ benefits\ program|our\ hackysack\ credit\ benefit\ plan|our\ hackysack\ credit\ benefits\ plan|our\ hackysack\ credit\ benefit\ package|our\ hackysack\ credit\ benefits\ package|your\ hackysack\ credit\ benefit\ program|your\ hackysack\ credit\ benefit\ plan|hackysack\ credit\ benefit\ for\ remote\ staff|hackysack\ credit\ benefits\ for\ remote\ staff|hackysack\ credit\ benefit\ for\ remote\ employees|hackysack\ credit\ benefits\ for\ remote\ employees|hackysack\ credit\ benefit\ for\ remote\ team|hackysack\ credit\ benefit\ for\ remote\ workers|hackysack\ credit\ benefit\ for\ remote\ team\ members|remote\ hackysack\ credit\ benefit|remote\ hackysack\ credit\ benefits|remote\ hackysack\ credit\ benefit\ program|hackysack\ credit\ benefit\ for\ hybrid\ staff|hackysack\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\ for\ on\-site\ staff|staff\ hackysack\ credit\ benefit|staff\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ schemes|hackysack\ credit\ benefits\ schemes|hackysack\ credit\ benefit\ of\ \$50|hackysack\ credit\ benefits\ of\ \$50|hackysack\ credit\ benefit\ of\ \$25|hackysack\ credit\ benefit\ of\ \$200|monthly\ free\ hackysack\ credit\ benefits|free\ monthly\ hackysack\ credit\ benefit\ program|with\ hackysack\ credit\ benefits|with\ the\ hackysack\ credit\ benefit|with\ the\ hackysack\ credit\ benefits|our\ hackysack\ credit\ benefit\ for\ staff|our\ hackysack\ credit\ benefits\ for\ staff|our\ hackysack\ credit\ benefit\ for\ employees|our\ hackysack\ credit\ benefit\ for\ team|your\ hackysack\ credit\ benefit\ for\ staff|hackysack\ credit\ benefits\ provided|hackysack\ credit\ benefit\ provided\ for\ staff|weekly\ hackysack\ credit\ benefit\ program|weekly\ hackysack\ credit\ benefits\ program|weekly\ hackysack\ credit\ benefit\ plan|daily\ hackysack\ credit\ benefit\ program|hackysack\ credit\ benefit\ for\ part\-timers|hackysack\ credit\ benefits\ for\ part\-timers|hackysack\ credit\ benefit\ for\ part\-time\ staff|hackysack\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hackysack\ credit\ benefit|complimentary\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ for\ vendors|hackysack\ credit\ benefits\ for\ vendors|hackysack\ credit\ benefit\ onsite|hackysack\ credit\ benefits\ onsite|hackysack\ credit\ benefit\ on\-site|hackysack\ credit\ benefit\ for\ seasonal\ staff|hackysack\ credit\ benefits\ for\ seasonal\ staff|hackysack\ credit\ benefit\ for\ temporary\ staff|hackysack\ credit\ benefits\ for\ temporary\ staff|hackysack\ credit\ benefit\ for\ contract\ staff|hackysack\ credit\ benefits\ for\ contract\ staff|hackysack\ credit\ benefits\ for\ on\-site\ staff|hackysack\ credit\ benefits\ for\ on\-site\ employees|hackysack\ credit\ benefits\ for\ hybrid\ staff|hackysack\ credit\ benefits\ for\ hybrid\ employees|hackysack\ credit\ benefit\ for\ hybrid\ team|hackysack\ credit\ benefits\ for\ hybrid\ team|hackysack\ credit\ benefits\ for\ remote\ workers|hackysack\ credit\ benefit\ for\ on\-site\ team|hackysack\ credit\ benefits\ for\ on\-site\ team|hackysack\ credit\ benefit\ for\ on\-site\ workers|hackysack\ credit\ benefits\ for\ on\-site\ workers|hackysack\ credit\ benefit\ included\ for\ everyone|hackysack\ credit\ benefits\ included\ for\ everyone|hackysack\ credit\ benefit\ \(free\)|hackysack\ credit\ benefits\ \(free\)|hackysack\ credit\ benefit\ for\ seasonal\ employees|hackysack\ credit\ benefit\ for\ temporary\ employees|seasonal\ hackysack\ credit\ benefit|temporary\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\ for\ seasonal\ workers|hackysack\ credit\ benefits\ for\ seasonal\ workers|hackysack\ credit\ benefit\ for\ contract\ workers|hackysack\ credit\ benefits\ for\ contract\ workers|hackysack\ credit\ benefit\ for\ hybrid\ workers|hackysack\ credit\ benefits\ for\ hybrid\ workers|hackysack\ credit\ benefits\ for\ all\ workers|hackysack\ credit\ benefit\ options|hackysack\ credit\ benefits\ options|hackysack\ credit\ benefit\ option|hackysack\ credit\ benefit\ for\ volunteers|hackysack\ credit\ benefits\ for\ volunteers|hackysack\ credit\ benefits\?|hackysack\ credit\ benefits:|hackysack\ credit\ benefits\.|hackysack\ credit\ benefits!|hackysack\ credit\ benefits\)|hackysack\ credit\ benefit\ included\ for\ all|employees\ hackysack\ credit\ benefit|employees\ hackysack\ credit\ benefits|a\ hackysack\ credit\ benefit\ for\ employees|a\ hackysack\ credit\ benefit\ for\ staff|the\ hackysack\ credit\ benefit\ for\ employees|the\ hackysack\ credit\ benefit\ for\ staff|hackysack\ credit\ benefit\ for\ the\ whole\ team|hackysack\ credit\ benefits\ for\ the\ whole\ team|hackysack\ credit\ benefit\ for\ everybody|hackysack\ credit\ benefits\ for\ everybody|paid\ hackysack\ credit\ benefit|paid\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ reimbursement|hackysack\ credit\ benefits\ reimbursement|hackysack\ credit\ benefit\ for\ new\ staff|hackysack\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hackysack\ credit\ benefit|includes\ generous\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\ for\ new\ employees|hackysack\ credit\ benefits\ for\ new\ employees|hackysack\ credit\ benefit\ for\ all|hackysack\ credit\ benefits\ for\ all|hackysack\ credit\ benefit\ for\ the\ staff|hackysack\ credit\ benefits\ for\ the\ staff|hackysack\ credit\ benefit\ for\ the\ employees|hackysack\ credit\ benefits\ for\ the\ employees|hackysack\ credit\ benefit\ for\ people|hackysack\ credit\ benefits\ for\ people|hackysack\ credit\ benefit\ for\ the\ office|hackysack\ credit\ benefits\ for\ the\ office|offers\ hackysack\ credit\ benefit|offers\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ at\ no\ cost|hackysack\ credit\ benefits\ at\ no\ cost|hackysack\ credit\ benefit\ annually|hackysack\ credit\ benefits\ annually|hackysack\ credit\ benefit\ yearly|hackysack\ credit\ benefits\ yearly|hackysack\ credit\ benefit\ for\ staff\ members|hackysack\ credit\ benefits\ for\ staff\ members|hackysack\ credit\ benefit\ of\ \$75|hackysack\ credit\ benefit\ of\ \$150|hackysack\ credit\ benefit\ of\ \$1000|yearly\ hackysack\ credit\ benefit|yearly\ hackysack\ credit\ benefits|we\ offer\ a\ hackysack\ credit\ benefit|we\ offer\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\ applies|hackysack\ credit\ benefits\ apply|hackysack\ credit\ benefit\ eligibility|hackysack\ credit\ benefits\ eligibility|hackysack\ credit\ benefit\ for\ freelancers|hackysack\ credit\ benefits\ for\ freelancers|hackysack\ credit\ benefit\ for\ gig\ workers|hackysack\ credit\ benefit\ for\ shift\ workers|hackysack\ credit\ benefit\ for\ night\ staff|hackysack\ credit\ benefit\ for\ weekend\ staff|hackysack\ credit\ benefit\ for\ hourly\ staff|hackysack\ credit\ benefit\ for\ managers|hackysack\ credit\ benefit\ for\ directors|hackysack\ credit\ benefit\ for\ drivers|hackysack\ credit\ benefit\ for\ nurses|hackysack\ credit\ benefit\ for\ trainees|hackysack\ credit\ benefit\ for\ part\-time\ workers|hackysack\ credit\ benefits\ for\ part\-time\ workers|hackysack\ credit\ benefit\ for\ full\-time\ workers|hackysack\ credit\ benefits\ for\ full\-time\ workers|hackysack\ credit\ benefit\ for\ our\ contractors|hackysack\ credit\ benefits\ for\ our\ contractors|hackysack\ credit\ benefit\ of\ \$250|hackysack\ credit\ benefit\ of\ \$300|hackysack\ credit\ benefit\ worth\ \$100|hackysack\ credit\ benefit\ worth\ \$500|hackysack\ credit\ benefit\ up\ to\ \$100|hackysack\ credit\ benefits\ up\ to\ \$100|hackysack\ credit\ benefit\ \(monthly\)|hackysack\ credit\ benefits\ \(monthly\)|hackysack\ credit\ benefit\ \(remote\)|hackysack\ credit\ benefit\ \(for\ employees\)|hackysack\ credit\ benefit\ subsidy|hackysack\ credit\ benefit\ discount|hackysack\ credit\ benefit\ voucher|subsidized\ hackysack\ credit\ benefit|subsidized\ hackysack\ credit\ benefits|company\ hackysack\ credit\ benefit|company\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ –\ program|hackysack\ credit\ benefit\ –\ included|hackysack\ credit\ benefit!!|hackysack\ credit\ benefits!!|hackysack\ credit\ benefit!\?|hackysack\ credit\ benefit\ for\ students|hackysack\ credit\ benefits\ for\ students|hackysack\ credit\ benefit\ for\ learners|hackysack\ credit\ benefits\ for\ learners|hackysack\ credit\ benefit\ for\ pupils|hackysack\ credit\ benefit\ for\ teachers|hackysack\ credit\ benefit\ for\ parents|hackysack\ credit\ benefit\ for\ graduates|hackysack\ credit\ benefit\ for\ alumni|hackysack\ credit\ benefit\ for\ a\ student|student\ hackysack\ credit\ benefit|student\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ credit|hackysack\ credit\ benefits\ credit|hackysack\ credit\ benefit\ credits|hackysack\ credit\ benefit\ worth\ \$250|hackysack\ credit\ benefits\ worth\ \$250|hackysack\ credit\ benefit\ worth\ \$50|hackysack\ credit\ benefit\ worth\ \$200|hackysack\ credit\ benefit\ worth\ \$75|hackysack\ credit\ benefit\ worth\ \$150|hackysack\ credit\ benefit\ of\ \$500|hackysack\ credit\ benefits\ of\ \$500|hackysack\ credit\ benefit\ up\ to\ \$250|hackysack\ credit\ benefits\ up\ to\ \$250|hackysack\ credit\ benefit\ allowance|hackysack\ credit\ benefits\ allowance|hackysack\ credit\ benefit\ cashback|hackysack\ credit\ benefit\ rebate|hackysack\ credit\ benefit\ refund|hackysack\ credit\ benefit\-programs|hackysack\ credit\ benefits\-programs|hackysack\ credit\ benefit\-plans|hackysack\ credit\ benefit\-packages|hackysack\ credit\ benefit–program|hackysack\ credit\ benefit–programs|hackysack\ credit\ benefit–plan|hackysack\ credit\ benefit–plans|hackysack\ credit\ benefit–package|hackysack\ credit\ benefit–packages|hackysack\ credit\ benefits–program|hackysack\ credit\ benefits–programs|hackysack\ credit\ benefit—program|hackysack\ credit\ benefit—programs|hackysack\ credit\ benefit—plan|hackysack\ credit\ benefit—package|hackysack\ credit\ benefit\ \(staff\)|hackysack\ credit\ benefits\ \(staff\)|hackysack\ credit\ benefit\ \(employees\)|hackysack\ credit\ benefit\ \(team\)|hackysack\ credit\ benefit\ \(all\ staff\)|hackysack\ credit\ benefit\ \(everyone\)|hackysack\ credit\ benefit\ \(for\ staff\)|no\ hackysack\ credit\ benefit|no\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ policy|hackysack\ credit\ benefits\ policy|hackysack\ credit\ benefit\ policies|hackysack\ credit\ benefits–plan|hackysack\ credit\ benefits–plans|hackysack\ credit\ benefits–package|hackysack\ credit\ benefits–packages|hackysack\ credit\ benefits—program|hackysack\ credit\ benefits—programs|hackysack\ credit\ benefits—plan|hackysack\ credit\ benefits—plans|hackysack\ credit\ benefits—package|hackysack\ credit\ benefits—packages|hackysack\ credit\ benefit—plans|hackysack\ credit\ benefit—packages|hackysack\ credit\ benefit\-perk|hackysack\ credit\ benefit\-perks|hackysack\ credit\ benefits\-perk|hackysack\ credit\ benefit\-scheme|hackysack\ credit\ benefit\-schemes|hackysack\ credit\ benefit\-option|hackysack\ credit\ benefit\-options|hackysack\ credit\ benefit\-policy|hackysack\ credit\ benefit\-policies|hackysack\ credit\ benefit\-entitlement|hackysack\ credit\ benefit\-reimbursement|hackysack\ credit\ benefit\-stipend|hackysack\ credit\ benefit\-allowance|a\ hackysack\ credit\ benefit\ plan|a\ hackysack\ credit\ benefit\ plans|a\ hackysack\ credit\ benefit\ package|a\ hackysack\ credit\ benefit\ packages|a\ hackysack\ credit\ benefits\ plan|a\ hackysack\ credit\ benefits\ package|a\ hackysack\ credit\ benefit\ perk|a\ hackysack\ credit\ benefit\ scheme|a\ hackysack\ credit\ benefit\ policy|the\ hackysack\ credit\ benefit\ plan|the\ hackysack\ credit\ benefit\ package|the\ hackysack\ credit\ benefits\ plan|the\ hackysack\ credit\ benefits\ package|the\ hackysack\ credit\ benefit\ perk|the\ hackysack\ credit\ benefit\ scheme|hackysack\ credit\ benefit\ today|hackysack\ credit\ benefits\ today|hackysack\ credit\ benefit\ now|hackysack\ credit\ benefits\ now|hackysack\ credit\ benefit\ plan\ today|hackysack\ credit\ benefit\ program\ today|hackysack\ credit\ benefit\ of\ \$400|hackysack\ credit\ benefits\ of\ \$400|hackysack\ credit\ benefit\ worth\ \$400|hackysack\ credit\ benefits\ worth\ \$400|hackysack\ credit\ benefit\ up\ to\ \$400|hackysack\ credit\ benefits\ up\ to\ \$400|hackysack\ credit\ benefit\ of\ \$600|hackysack\ credit\ benefits\ of\ \$600|hackysack\ credit\ benefit\ worth\ \$600|hackysack\ credit\ benefits\ worth\ \$600|hackysack\ credit\ benefit\ up\ to\ \$600|hackysack\ credit\ benefits\ up\ to\ \$600|hackysack\ credit\ benefit\ of\ \$800|hackysack\ credit\ benefits\ of\ \$800|hackysack\ credit\ benefit\ worth\ \$800|hackysack\ credit\ benefits\ worth\ \$800|hackysack\ credit\ benefit\ up\ to\ \$800|hackysack\ credit\ benefits\ up\ to\ \$800|hackysack\ credit\ benefit\ for\ dads|hackysack\ credit\ benefits\ for\ dads|hackysack\ credit\ benefit\ for\ fathers|hackysack\ credit\ benefits\ for\ fathers|hackysack\ credit\ benefits\ for\ parents|hackysack\ credit\ benefit\ for\ crew|hackysack\ credit\ benefits\ for\ crew|hackysack\ credit\ benefit\ for\ aides|hackysack\ credit\ benefits\ for\ aides|hackysack\ credit\ benefit\ for\ temps|hackysack\ credit\ benefits\ for\ temps|hackysack\ credit\ benefit\ for\ helpers|hackysack\ credit\ benefits\ for\ helpers|hackysack\ credit\ benefit\ for\ apprentices|hackysack\ credit\ benefits\ for\ apprentices|hackysack\ credit\ benefit\ for\ applicants|hackysack\ credit\ benefits\ for\ applicants|hackysack\ credit\ benefit\ for\ candidates|hackysack\ credit\ benefits\ for\ candidates|hackysack\ credit\ benefit\ for\ executives|hackysack\ credit\ benefits\ for\ executives|hackysack\ credit\ benefit\ bonus|hackysack\ credit\ benefits\ bonus|hackysack\ credit\ benefit\ grant|hackysack\ credit\ benefits\ grant|hackysack\ credit\ benefit\ points|hackysack\ credit\ benefits\ points|hackysack\ credit\ benefit\ reward|hackysack\ credit\ benefits\ reward|hackysack\ credit\ benefit\ coverage|hackysack\ credit\ benefits\ coverage|hackysack\ credit\ benefit\ fund|hackysack\ credit\ benefits\ fund|hackysack\ credit\ benefit\ support|hackysack\ credit\ benefits\ support|additional\ hackysack\ credit\ benefit|additional\ hackysack\ credit\ benefits|extra\ hackysack\ credit\ benefit|extra\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ \$400|hackysack\ credit\ benefits\ \$400|hackysack\ credit\ benefit\ \$600|hackysack\ credit\ benefits\ \$600|hackysack\ credit\ benefit\ \$800|hackysack\ credit\ benefits\ \$800|hackysack\ credit\ benefit\ \$900|hackysack\ credit\ benefits\ \$900|hackysack\ credit\ benefit\ of\ \$900|hackysack\ credit\ benefits\ of\ \$900|hackysack\ credit\ benefit\ worth\ \$900|hackysack\ credit\ benefits\ worth\ \$900|hackysack\ credit\ benefit\ up\ to\ \$900|hackysack\ credit\ benefits\ up\ to\ \$900|hackysack\ credit\ benefit\ for\ moms|hackysack\ credit\ benefits\ for\ moms|hackysack\ credit\ benefit\ for\ mothers|hackysack\ credit\ benefits\ for\ mothers|hackysack\ credit\ benefit\ for\ kids|hackysack\ credit\ benefits\ for\ kids|hackysack\ credit\ benefit\ for\ children|hackysack\ credit\ benefits\ for\ children|hackysack\ credit\ benefit\ for\ seniors|hackysack\ credit\ benefits\ for\ seniors|hackysack\ credit\ benefit\ for\ retirees|hackysack\ credit\ benefits\ for\ retirees|hackysack\ credit\ benefit\ for\ veterans|hackysack\ credit\ benefits\ for\ veterans|hackysack\ credit\ benefit\ for\ spouses|hackysack\ credit\ benefits\ for\ spouses|hackysack\ credit\ benefit\ for\ partners|hackysack\ credit\ benefits\ for\ partners|hackysack\ credit\ benefit\ for\ families|hackysack\ credit\ benefits\ for\ families|hackysack\ credit\ benefit\ for\ dependents|hackysack\ credit\ benefits\ for\ dependents|hackysack\ credit\ benefit\ card|hackysack\ credit\ benefits\ card|hackysack\ credit\ benefit\ pass|hackysack\ credit\ benefits\ pass|hackysack\ credit\ benefit\ access|hackysack\ credit\ benefits\ access|hackysack\ credit\ benefit\ entry|hackysack\ credit\ benefits\ entry|hackysack\ credit\ benefit\ \$1000|hackysack\ credit\ benefits\ \$1000|hackysack\ credit\ benefit\ worth\ \$1000|hackysack\ credit\ benefits\ worth\ \$1000|hackysack\ credit\ benefit\ up\ to\ \$1000|hackysack\ credit\ benefits\ up\ to\ \$1000|hackysack\ credit\ benefit\ \$125|hackysack\ credit\ benefits\ \$125|hackysack\ credit\ benefit\ \$175|hackysack\ credit\ benefits\ \$175|hackysack\ credit\ benefit\ for\ grandparents|hackysack\ credit\ benefits\ for\ grandparents|hackysack\ credit\ benefit\ for\ toddlers|hackysack\ credit\ benefits\ for\ toddlers|hackysack\ credit\ benefit\ for\ infants|hackysack\ credit\ benefits\ for\ infants|hackysack\ credit\ benefit\ for\ babies|hackysack\ credit\ benefits\ for\ babies|hackysack\ credit\ benefit\ for\ teens|hackysack\ credit\ benefits\ for\ teens|hackysack\ credit\ benefit\ for\ teenagers|hackysack\ credit\ benefits\ for\ teenagers|hackysack\ credit\ benefit\ for\ adults|hackysack\ credit\ benefits\ for\ adults|hackysack\ credit\ benefit\ for\ women|hackysack\ credit\ benefits\ for\ women|hackysack\ credit\ benefit\ for\ men|hackysack\ credit\ benefits\ for\ men|hackysack\ credit\ benefit\ for\ girls|hackysack\ credit\ benefits\ for\ girls|hackysack\ credit\ benefit\ for\ boys|hackysack\ credit\ benefits\ for\ boys|hackysack\ credit\ benefit\ ticket|hackysack\ credit\ benefits\ ticket|hackysack\ credit\ benefits\ voucher|hackysack\ credit\ benefit\ membership|hackysack\ credit\ benefits\ membership|hackysack\ credit\ benefit\ subscription|hackysack\ credit\ benefits\ subscription|hackysack\ credit\ benefit\ \$1500|hackysack\ credit\ benefits\ \$1500|hackysack\ credit\ benefit\ worth\ \$1500|hackysack\ credit\ benefits\ worth\ \$1500|hackysack\ credit\ benefit\ up\ to\ \$1500|hackysack\ credit\ benefits\ up\ to\ \$1500|hackysack\ credit\ benefit\ \$225|hackysack\ credit\ benefits\ \$225|hackysack\ credit\ benefit\ \$275|hackysack\ credit\ benefits\ \$275|hackysack\ credit\ benefit\ is\ included|hackysack\ credit\ benefits\ are\ included|hackysack\ credit\ benefit\ is\ provided|hackysack\ credit\ benefits\ are\ provided|hackysack\ credit\ benefit\ \-\ included|hackysack\ credit\ benefits\ \-\ included|hackysack\ credit\ benefit\ \-\ provided|hackysack\ credit\ benefits\ \-\ provided|a\ monthly\ hackysack\ credit\ benefit|a\ monthly\ hackysack\ credit\ benefits|the\ monthly\ hackysack\ credit\ benefit|hackysack\ credit\ benefit\ per\ month|hackysack\ credit\ benefits\ per\ month|hackysack\ credit\ benefit\ per\ year|hackysack\ credit\ benefits\ per\ year|hackysack\ credit\ benefit\ \(worth\ \$100\)|hackysack\ credit\ benefits\ \(worth\ \$100\)|hackysack\ credit\ benefit\ \&\ more|hackysack\ credit\ benefits\ \&\ more|hackysack\ credit\ benefit\ from\ day\ one|hackysack\ credit\ benefits\ from\ day\ one|hackysack\ credit\ benefit\ for\ every\ employee|hackysack\ credit\ benefits\ for\ every\ employee|hackysack\ credit\ benefit\ for\ each\ employee|hackysack\ credit\ benefits\ for\ each\ employee|hackysack\ credit\ benefit\ for\ every\ worker|hackysack\ credit\ benefits\ for\ every\ worker|hackysack\ credit\ benefit\ for\ each\ worker|hackysack\ credit\ benefits\ for\ each\ worker|hackysack\ credit\ benefit\ for\ employee|hackysack\ credit\ benefits\ for\ employee|hackysack\ credit\ benefit\ for\ worker|hackysack\ credit\ benefits\ for\ worker|hackysack\ credit\ benefit\ for\ all\ the\ staff|hackysack\ credit\ benefits\ for\ all\ the\ staff|hackysack\ credit\ benefit\ for\ all\ the\ employees|hackysack\ credit\ benefits\ for\ all\ the\ employees|hackysack\ credit\ benefit\ perks|hackysack\ credit\ benefits\ perks|hackysack\ credit\ benefit\ weekly|hackysack\ credit\ benefits\ weekly|hackysack\ credit\ benefit\ \$700|hackysack\ credit\ benefits\ \$700|hackysack\ credit\ benefit\ \$500|hackysack\ credit\ benefits\ \$500|hackysack\ credit\ benefit\ worth\ \$950|hackysack\ credit\ benefits\ worth\ \$950|hackysack\ credit\ benefit\ worth\ \$700|hackysack\ credit\ benefits\ worth\ \$700|hackysack\ credit\ benefit\ up\ to\ \$700|hackysack\ credit\ benefits\ up\ to\ \$700|hackysack\ credit\ benefit\ for\ sons|hackysack\ credit\ benefits\ for\ sons|hackysack\ credit\ benefit\ for\ daughters|hackysack\ credit\ benefits\ for\ daughters|hackysack\ credit\ benefit\ for\ siblings|hackysack\ credit\ benefits\ for\ siblings|hackysack\ credit\ benefit\ for\ brothers|hackysack\ credit\ benefits\ for\ brothers|hackysack\ credit\ benefit\ for\ sisters|hackysack\ credit\ benefits\ for\ sisters|hackysack\ credit\ benefit\ for\ husbands|hackysack\ credit\ benefits\ for\ husbands|hackysack\ credit\ benefit\ for\ wives|hackysack\ credit\ benefits\ for\ wives|hackysack\ credit\ benefit\ for\ grandchildren|hackysack\ credit\ benefits\ for\ grandchildren|hackysack\ credit\ benefit\ for\ nieces|hackysack\ credit\ benefits\ for\ nieces|hackysack\ credit\ benefit\ for\ nephews|hackysack\ credit\ benefits\ for\ nephews|hackysack\ credit\ benefit\ for\ uncles|hackysack\ credit\ benefits\ for\ uncles|hackysack\ credit\ benefit\ for\ aunts|hackysack\ credit\ benefits\ for\ aunts|hackysack\ credit\ benefit\ for\ cousins|hackysack\ credit\ benefits\ for\ cousins|hackysack\ credit\ benefit\ wallet|hackysack\ credit\ benefits\ wallet|hackysack\ credit\ benefit\ gift|hackysack\ credit\ benefits\ gift|hackysack\ credit\ benefit\ coupon|hackysack\ credit\ benefits\ coupon|hackysack\ credit\ benefit\ deal|hackysack\ credit\ benefits\ deal|hackysack\ credit\ benefit\ credit\ card|hackysack\ credit\ benefits\ credit\ card|hackysack\ credit\ benefit\ gift\ card|hackysack\ credit\ benefits\ gift\ card|hackysack\ credit\ benefit\ \$2000|hackysack\ credit\ benefits\ \$2000|hackysack\ credit\ benefit\ worth\ \$2000|hackysack\ credit\ benefits\ worth\ \$2000|hackysack\ credit\ benefit\ up\ to\ \$2000|hackysack\ credit\ benefits\ up\ to\ \$2000|hackysack\ credit\ benefit\ \$325|hackysack\ credit\ benefits\ \$325|hackysack\ credit\ benefit\ \$375|hackysack\ credit\ benefits\ \$375|hackysack\ credit\ benefit…|hackysack\ credit\ benefits…|hackysack\ credit\ benefit\ …|hackysack\ credit\ benefits\ …|hackysack\ credit\ benefit\-|hackysack\ credit\ benefits\-|hackysack\ credit\ benefit\ \-|hackysack\ credit\ benefits\ \-|hackysack\ credit\ benefit–|hackysack\ credit\ benefits–|hackysack\ credit\ benefit—|hackysack\ credit\ benefits—|hackysack\ credit\ benefit\ wallet\ for\ employees|hackysack\ credit\ benefits\ wallet\ for\ employees|hackysack\ credit\ benefit\ wallet\ for\ staff|hackysack\ credit\ benefits\ wallet\ for\ staff|hackysack\ credit\ benefit\ for\ in\-laws|hackysack\ credit\ benefits\ for\ in\-laws|hackysack\ credit\ benefit\ for\ stepchildren|hackysack\ credit\ benefits\ for\ stepchildren|hackysack\ credit\ benefit\ for\ stepkids|hackysack\ credit\ benefits\ for\ stepkids|hackysack\ credit\ benefit\ for\ foster\ children|hackysack\ credit\ benefits\ for\ foster\ children|hackysack\ credit\ benefit\ for\ adopted\ children|hackysack\ credit\ benefits\ for\ adopted\ children|hackysack\ credit\ benefit\ for\ godchildren|hackysack\ credit\ benefits\ for\ godchildren|hackysack\ credit\ benefit\ for\ grandsons|hackysack\ credit\ benefits\ for\ grandsons|hackysack\ credit\ benefit\ for\ granddaughters|hackysack\ credit\ benefits\ for\ granddaughters|hackysack\ credit\ benefit\ for\ great\-grandchildren|hackysack\ credit\ benefits\ for\ great\-grandchildren|hackysack\ credit\ benefit\ for\ parents\-in\-law|hackysack\ credit\ benefits\ for\ parents\-in\-law|hackysack\ credit\ benefit\ for\ mothers\-in\-law|hackysack\ credit\ benefits\ for\ mothers\-in\-law|hackysack\ credit\ benefit\ for\ fathers\-in\-law|hackysack\ credit\ benefits\ for\ fathers\-in\-law|hackysack\ credit\ benefit\ for\ sisters\-in\-law|hackysack\ credit\ benefits\ for\ sisters\-in\-law|hackysack\ credit\ benefit\ for\ brothers\-in\-law|hackysack\ credit\ benefits\ for\ brothers\-in\-law|hackysack\ credit\ benefit\ check|hackysack\ credit\ benefits\ check|hackysack\ credit\ benefit\ payout|hackysack\ credit\ benefits\ payout|hackysack\ credit\ benefit\ app|hackysack\ credit\ benefits\ app|hackysack\ credit\ benefit\ portal|hackysack\ credit\ benefits\ portal|hackysack\ credit\ benefit\ account|hackysack\ credit\ benefits\ account|hackysack\ credit\ benefit\ balance|hackysack\ credit\ benefits\ balance|hackysack\ credit\ benefit\ \$2500|hackysack\ credit\ benefits\ \$2500|hackysack\ credit\ benefit\ worth\ \$2500|hackysack\ credit\ benefits\ worth\ \$2500|hackysack\ credit\ benefit\ up\ to\ \$2500|hackysack\ credit\ benefits\ up\ to\ \$2500|hackysack\ credit\ benefit\ \$100|hackysack\ credit\ benefits\ \$100|hackysack\ credit\ benefit\ \$425|hackysack\ credit\ benefits\ \$425|hackysack\ credit\ benefit\ \$475|hackysack\ credit\ benefits\ \$475|hackysack\ credit\ benefit\ each\ month|hackysack\ credit\ benefits\ each\ month|hackysack\ credit\ benefit\ every\ month|hackysack\ credit\ benefits\ every\ month|hackysack\ credit\ benefit\ each\ year|hackysack\ credit\ benefits\ each\ year|hackysack\ credit\ benefit\ every\ year|hackysack\ credit\ benefits\ every\ year|hackysack\ credit\ benefit\ each\ week|hackysack\ credit\ benefits\ each\ week|hackysack\ credit\ benefit\ every\ week|hackysack\ credit\ benefits\ every\ week|hackysack\ credit\ benefit\ each\ day|hackysack\ credit\ benefits\ each\ day|hackysack\ credit\ benefit\ every\ day|hackysack\ credit\ benefits\ every\ day|hackysack\ credit\ benefit\ per\ week|hackysack\ credit\ benefits\ per\ week|hackysack\ credit\ benefit\ per\ day|hackysack\ credit\ benefits\ per\ day|hackysack\ credit\ benefit;|hackysack\ credit\ benefits;|hackysack\ credit\ benefit,|hackysack\ credit\ benefits,|hackysack\ credit\ benefit\ check\ for\ employees|hackysack\ credit\ benefits\ check\ for\ employees|hackysack\ credit\ benefit\ account\ for\ staff|hackysack\ credit\ benefits\ account\ for\ staff|free\ hackysack\ credit\ benefits\ for\ all\ staff|free\ hackysack\ credit\ benefit\ for\ all\ employees|free\ hackysack\ credit\ benefits\ for\ all\ employees|free\ hackysack\ credit\ benefits\ for\ team|free\ hackysack\ credit\ benefit\ for\ volunteers|free\ hackysack\ credit\ benefits\ for\ volunteers|free\ hackysack\ credit\ benefit\ for\ workers|free\ hackysack\ credit\ benefits\ for\ workers|free\ hackysack\ credit\ benefit\ for\ everyone|free\ hackysack\ credit\ benefits\ for\ everyone|free\ hackysack\ credit\ benefit\ for\ team\ members|free\ hackysack\ credit\ benefits\ for\ team\ members|free\ hackysack\ credit\ benefit\ for\ colleagues|free\ hackysack\ credit\ benefits\ for\ colleagues|includes\ hackysack\ credit\ benefit\ for\ staff|includes\ hackysack\ credit\ benefits\ for\ staff|includes\ hackysack\ credit\ benefit\ for\ employees|includes\ hackysack\ credit\ benefits\ for\ employees|includes\ hackysack\ credit\ benefit\ for\ all\ staff|includes\ hackysack\ credit\ benefits\ for\ all\ staff|includes\ hackysack\ credit\ benefit\ for\ all\ employees|includes\ hackysack\ credit\ benefits\ for\ all\ employees|includes\ hackysack\ credit\ benefit\ for\ team|includes\ hackysack\ credit\ benefits\ for\ team|includes\ hackysack\ credit\ benefit\ for\ volunteers|includes\ hackysack\ credit\ benefits\ for\ volunteers|includes\ hackysack\ credit\ benefit\ for\ workers|includes\ hackysack\ credit\ benefits\ for\ workers|includes\ hackysack\ credit\ benefit\ for\ everyone|includes\ hackysack\ credit\ benefits\ for\ everyone|includes\ hackysack\ credit\ benefit\ for\ team\ members|includes\ hackysack\ credit\ benefits\ for\ team\ members|includes\ hackysack\ credit\ benefit\ for\ colleagues|includes\ hackysack\ credit\ benefits\ for\ colleagues|with\ hackysack\ credit\ benefit\ for\ staff|with\ hackysack\ credit\ benefits\ for\ staff|with\ hackysack\ credit\ benefit\ for\ employees|with\ hackysack\ credit\ benefits\ for\ employees|with\ hackysack\ credit\ benefit\ for\ all\ staff|with\ hackysack\ credit\ benefits\ for\ all\ staff|with\ hackysack\ credit\ benefit\ for\ all\ employees|with\ hackysack\ credit\ benefits\ for\ all\ employees|with\ hackysack\ credit\ benefit\ for\ team|with\ hackysack\ credit\ benefits\ for\ team|with\ hackysack\ credit\ benefit\ for\ volunteers|with\ hackysack\ credit\ benefits\ for\ volunteers|with\ hackysack\ credit\ benefit\ for\ workers|with\ hackysack\ credit\ benefits\ for\ workers|with\ hackysack\ credit\ benefit\ for\ everyone|with\ hackysack\ credit\ benefits\ for\ everyone|with\ hackysack\ credit\ benefit\ for\ team\ members|with\ hackysack\ credit\ benefits\ for\ team\ members|with\ hackysack\ credit\ benefit\ for\ colleagues|with\ hackysack\ credit\ benefits\ for\ colleagues|our\ hackysack\ credit\ benefits\ for\ employees|our\ hackysack\ credit\ benefit\ for\ all\ staff|our\ hackysack\ credit\ benefits\ for\ all\ staff|our\ hackysack\ credit\ benefit\ for\ all\ employees|our\ hackysack\ credit\ benefits\ for\ all\ employees|our\ hackysack\ credit\ benefits\ for\ team|our\ hackysack\ credit\ benefit\ for\ volunteers|our\ hackysack\ credit\ benefits\ for\ volunteers|our\ hackysack\ credit\ benefit\ for\ workers|our\ hackysack\ credit\ benefits\ for\ workers|our\ hackysack\ credit\ benefit\ for\ everyone|our\ hackysack\ credit\ benefits\ for\ everyone|our\ hackysack\ credit\ benefit\ for\ team\ members|our\ hackysack\ credit\ benefits\ for\ team\ members|our\ hackysack\ credit\ benefit\ for\ colleagues|our\ hackysack\ credit\ benefits\ for\ colleagues|your\ hackysack\ credit\ benefits\ for\ staff|your\ hackysack\ credit\ benefit\ for\ employees|your\ hackysack\ credit\ benefits\ for\ employees|your\ hackysack\ credit\ benefit\ for\ all\ staff|your\ hackysack\ credit\ benefits\ for\ all\ staff|your\ hackysack\ credit\ benefit\ for\ all\ employees|your\ hackysack\ credit\ benefits\ for\ all\ employees|your\ hackysack\ credit\ benefit\ for\ team|your\ hackysack\ credit\ benefits\ for\ team|your\ hackysack\ credit\ benefit\ for\ volunteers|your\ hackysack\ credit\ benefits\ for\ volunteers|your\ hackysack\ credit\ benefit\ for\ workers|your\ hackysack\ credit\ benefits\ for\ workers|your\ hackysack\ credit\ benefit\ for\ everyone|your\ hackysack\ credit\ benefits\ for\ everyone|your\ hackysack\ credit\ benefit\ for\ team\ members|your\ hackysack\ credit\ benefits\ for\ team\ members|your\ hackysack\ credit\ benefit\ for\ colleagues|your\ hackysack\ credit\ benefits\ for\ colleagues|hackysack\ credit\ benefit\ for\ widows|hackysack\ credit\ benefits\ for\ widows|hackysack\ credit\ benefit\ for\ widowers|hackysack\ credit\ benefits\ for\ widowers|hackysack\ credit\ benefit\ for\ orphans|hackysack\ credit\ benefits\ for\ orphans|hackysack\ credit\ benefit\ for\ foster\ parents|hackysack\ credit\ benefits\ for\ foster\ parents|hackysack\ credit\ benefit\ for\ single\ parents|hackysack\ credit\ benefits\ for\ single\ parents|hackysack\ credit\ benefit\ for\ new\ parents|hackysack\ credit\ benefits\ for\ new\ parents|hackysack\ credit\ benefit\ for\ expecting\ mothers|hackysack\ credit\ benefits\ for\ expecting\ mothers|hackysack\ credit\ benefit\ for\ pregnant\ women|hackysack\ credit\ benefits\ for\ pregnant\ women|hackysack\ credit\ benefit\ helpline|hackysack\ credit\ benefits\ helpline|hackysack\ credit\ benefit\ hotline|hackysack\ credit\ benefits\ hotline|hackysack\ credit\ benefit\ center|hackysack\ credit\ benefits\ center|hackysack\ credit\ benefit\ centre|hackysack\ credit\ benefits\ centre|hackysack\ credit\ benefit\ office|hackysack\ credit\ benefits\ office|hackysack\ credit\ benefit\ desk|hackysack\ credit\ benefits\ desk|hackysack\ credit\ benefit\ line|hackysack\ credit\ benefits\ line|hackysack\ credit\ benefit\ \$3000|hackysack\ credit\ benefits\ \$3000|hackysack\ credit\ benefit\ worth\ \$3000|hackysack\ credit\ benefits\ worth\ \$3000|hackysack\ credit\ benefit\ up\ to\ \$3000|hackysack\ credit\ benefits\ up\ to\ \$3000|hackysack\ credit\ benefit\ \$525|hackysack\ credit\ benefits\ \$525|hackysack\ credit\ benefit\ \$575|hackysack\ credit\ benefits\ \$575|hackysack\ credit\ benefit\ twice\ a\ month|hackysack\ credit\ benefits\ twice\ a\ month|hackysack\ credit\ benefit\ twice\ a\ year|hackysack\ credit\ benefits\ twice\ a\ year|hackysack\ credit\ benefit\ once\ a\ month|hackysack\ credit\ benefits\ once\ a\ month|hackysack\ credit\ benefit\ once\ a\ year|hackysack\ credit\ benefits\ once\ a\ year|hackysack\ credit\ benefit\.\.|hackysack\ credit\ benefits\.\.|free\ hackysack\-credit\ benefit|free\ hackysack\-credit\ benefits|includes\ hackysack\-credit\ benefit|includes\ hackysack\-credit\ benefits|with\ hackysack\-credit\ benefit|with\ hackysack\-credit\ benefits|our\ hackysack\-credit\ benefit|our\ hackysack\-credit\ benefits|your\ hackysack\-credit\ benefit|your\ hackysack\-credit\ benefits|a\ hackysack\-credit\ benefits|the\ hackysack\-credit\ benefit|monthly\ hackysack\-credit\ benefit|monthly\ hackysack\-credit\ benefits|annual\ hackysack\-credit\ benefit|annual\ hackysack\-credit\ benefits|generous\ hackysack\-credit\ benefit|generous\ hackysack\-credit\ benefits|paid\ hackysack\-credit\ benefit|paid\ hackysack\-credit\ benefits|hackysack\-credit\ benefits\ for\ employees|hackysack\-credit\ benefits\ for\ all\ staff|hackysack\-credit\ benefits\ for\ all\ employees|hackysack\-credit\ benefits\ for\ team|hackysack\-credit\ benefit\ for\ volunteers|hackysack\-credit\ benefits\ for\ volunteers|hackysack\-credit\ benefit\ for\ workers|hackysack\-credit\ benefits\ for\ workers|hackysack\-credit\ benefit\ for\ everyone|hackysack\-credit\ benefits\ for\ everyone|hackysack\-credit\ benefit\ for\ team\ members|hackysack\-credit\ benefits\ for\ team\ members|hackysack\-credit\ benefit\ for\ colleagues|hackysack\-credit\ benefits\ for\ colleagues|hackysack\-credit\ benefit\ for\ contractors|hackysack\-credit\ benefits\ for\ contractors|hackysack\-credit\ benefit\ for\ interns|hackysack\-credit\ benefits\ for\ interns|hackysack\-credit\ benefit\ package|hackysack\-credit\ benefits\ package|hackysack\-credit\ benefit\ scheme|hackysack\-credit\ benefits\ scheme|hackysack\-credit\ benefit\ policy|hackysack\-credit\ benefits\ policy|hackysack\-credit\ benefit\ perk|hackysack\-credit\ benefits\ perk|hackysack\-credit\ benefit\ options|hackysack\-credit\ benefits\ options|hackysack\ credit\ benefit\ \$3500|hackysack\ credit\ benefits\ \$3500|hackysack\ credit\ benefit\ worth\ \$3500|hackysack\ credit\ benefits\ worth\ \$3500|hackysack\ credit\ benefit\ up\ to\ \$3500|hackysack\ credit\ benefits\ up\ to\ \$3500|hackysack\ credit\ benefit\ \$625|hackysack\ credit\ benefits\ \$625|hackysack\ credit\ benefit\ \$675|hackysack\ credit\ benefits\ \$675|hackysack\ credit\ benefit\ for\ stepparents|hackysack\ credit\ benefits\ for\ stepparents|hackysack\ credit\ benefit\ for\ stepmothers|hackysack\ credit\ benefits\ for\ stepmothers|hackysack\ credit\ benefit\ for\ stepfathers|hackysack\ credit\ benefits\ for\ stepfathers|hackysack\ credit\ benefit\ for\ godparents|hackysack\ credit\ benefits\ for\ godparents|hackysack\ credit\ benefit\ for\ godmothers|hackysack\ credit\ benefits\ for\ godmothers|hackysack\ credit\ benefit\ for\ godfathers|hackysack\ credit\ benefits\ for\ godfathers|hackysack\ credit\ benefit\ for\ boyfriends|hackysack\ credit\ benefits\ for\ boyfriends|hackysack\ credit\ benefit\ for\ girlfriends|hackysack\ credit\ benefits\ for\ girlfriends|hackysack\ credit\ benefit\ marketplace|hackysack\ credit\ benefits\ marketplace|hackysack\ credit\ benefit\ store|hackysack\ credit\ benefits\ store|hackysack\ credit\ benefit\ shop|hackysack\ credit\ benefits\ shop|hackysack\ credit\ benefit\ catalog|hackysack\ credit\ benefits\ catalog|hackysack\ credit\ benefit\ catalogue|hackysack\ credit\ benefits\ catalogue|hackysack\ credit\ benefit\ directory|hackysack\ credit\ benefits\ directory|hackysack\ credit\ benefit\ guide|hackysack\ credit\ benefits\ guide|hackysack\ credit\ benefit\ handbook|hackysack\ credit\ benefits\ handbook|hackysack\ credit\ benefit\ every\ other\ month|hackysack\ credit\ benefits\ every\ other\ month|hackysack\ credit\ benefit\ every\ other\ year|hackysack\ credit\ benefits\ every\ other\ year|hackysack\ credit\ benefit\ every\ other\ week|hackysack\ credit\ benefits\ every\ other\ week|hackysack\ credit\ benefit\ twice\ weekly|hackysack\ credit\ benefits\ twice\ weekly|hackysack\ credit\ benefit\ twice\ monthly|hackysack\ credit\ benefits\ twice\ monthly|hackysack\ credit\ benefit\ twice\ yearly|hackysack\ credit\ benefits\ twice\ yearly|hackysack\ credit\ benefit\ once\ weekly|hackysack\ credit\ benefits\ once\ weekly|hackysack\ credit\ benefits\.\.\.|"hackysack\ credit\ benefit"|"hackysack\ credit\ benefits"|'hackysack\ credit\ benefit'|'hackysack\ credit\ benefits'|“hackysack\ credit\ benefit”|“hackysack\ credit\ benefits”|‘hackysack\ credit\ benefit’|‘hackysack\ credit\ benefits’|\[hackysack\ credit\ benefit\]|\[hackysack\ credit\ benefits\]|\{hackysack\ credit\ benefit\}|\{hackysack\ credit\ benefits\}|«hackysack\ credit\ benefit»|«hackysack\ credit\ benefits»|\(hackysack\ credit\ benefit|\(hackysack\ credit\ benefits|\[hackysack\ credit\ benefit|\[hackysack\ credit\ benefits|hackysack​\ credit\ benefit|hackysack​\ credit\ benefits|hackysack\ credit\ bene​fit|hackysack\ credit\ bene​fits|hackysack‌\ credit\ benefit|hackysack‌\ credit\ benefits|hackysack\ credit\ bene‌fit|hackysack\ credit\ bene‌fits|hackysack‍\ credit\ benefit|hackysack‍\ credit\ benefits|hackysack\ credit\ bene‍fit|hackysack\ credit\ bene‍fits|hackysack­\ credit\ benefit|hackysack­\ credit\ benefits|hackysack\ credit\ bene­fit|hackysack\ credit\ bene­fits|hackysack⁠\ credit\ benefit|hackysack⁠\ credit\ benefits|hackysack\ credit\ bene⁠fit|hackysack\ credit\ bene⁠fits|hackysack﻿\ credit\ benefit|hackysack﻿\ credit\ benefits|hackysack\ credit\ bene﻿fit|hackysack\ credit\ bene﻿fits|hackysack\ credit\ benefit\ \&\ perks|hackysack\ credit\ benefits\ \&\ perks|hackysack\ credit\ benefit\ \+\ perks|hackysack\ credit\ benefits\ \+\ perks|hackysack\ credit\ benefit\ \&\ benefits|hackysack\ credit\ benefits\ \&\ benefits|hackysack\ credit\ benefit\ \+\ benefits|hackysack\ credit\ benefits\ \+\ benefits|hackysack\ credit\ benefit\ \&\ extras|hackysack\ credit\ benefits\ \&\ extras|hackysack\ credit\ benefit\ \+\ extras|hackysack\ credit\ benefits\ \+\ extras|plus\ hackysack\ credit\ benefit|plus\ hackysack\ credit\ benefits|plus\ hackysack\ credit\ benefit\ program|plus\ hackysack\ credit\ benefits\ program|also\ hackysack\ credit\ benefit|also\ hackysack\ credit\ benefits|also\ hackysack\ credit\ benefit\ program|also\ hackysack\ credit\ benefits\ program|our\ hackysack\ credit\ benefit\ scheme|our\ hackysack\ credit\ benefits\ scheme|our\ hackysack\ credit\ benefit\ perk|our\ hackysack\ credit\ benefits\ perk|your\ hackysack\ credit\ benefits\ program|your\ hackysack\ credit\ benefits\ plan|your\ hackysack\ credit\ benefit\ package|your\ hackysack\ credit\ benefits\ package|your\ hackysack\ credit\ benefit\ scheme|your\ hackysack\ credit\ benefits\ scheme|your\ hackysack\ credit\ benefit\ perk|your\ hackysack\ credit\ benefits\ perk|the\ hackysack\ credit\ benefits\ program|the\ hackysack\ credit\ benefits\ scheme|the\ hackysack\ credit\ benefits\ perk|a\ hackysack\ credit\ benefits\ scheme|a\ hackysack\ credit\ benefits\ perk|free\ hackysack\ credit\ benefit\ package|free\ hackysack\ credit\ benefits\ package|free\ hackysack\ credit\ benefit\ scheme|free\ hackysack\ credit\ benefits\ scheme|free\ hackysack\ credit\ benefit\ perk|free\ hackysack\ credit\ benefits\ perk|staff\ hackysack\ credit\ benefits\ program|staff\ hackysack\ credit\ benefit\ plan|staff\ hackysack\ credit\ benefits\ plan|staff\ hackysack\ credit\ benefit\ package|staff\ hackysack\ credit\ benefits\ package|staff\ hackysack\ credit\ benefit\ scheme|staff\ hackysack\ credit\ benefits\ scheme|staff\ hackysack\ credit\ benefit\ perk|staff\ hackysack\ credit\ benefits\ perk|employee\ hackysack\ credit\ benefits\ plan|employee\ hackysack\ credit\ benefit\ package|employee\ hackysack\ credit\ benefits\ package|employee\ hackysack\ credit\ benefit\ scheme|employee\ hackysack\ credit\ benefits\ scheme|employee\ hackysack\ credit\ benefit\ perk|employee\ hackysack\ credit\ benefits\ perk|monthly\ hackysack\ credit\ benefit\ scheme|monthly\ hackysack\ credit\ benefits\ scheme|monthly\ hackysack\ credit\ benefit\ perk|monthly\ hackysack\ credit\ benefits\ perk|annual\ hackysack\ credit\ benefits\ program|annual\ hackysack\ credit\ benefits\ plan|annual\ hackysack\ credit\ benefits\ package|annual\ hackysack\ credit\ benefit\ scheme|annual\ hackysack\ credit\ benefits\ scheme|annual\ hackysack\ credit\ benefit\ perk|annual\ hackysack\ credit\ benefits\ perk|generous\ hackysack\ credit\ benefits\ plan|generous\ hackysack\ credit\ benefits\ package|generous\ hackysack\ credit\ benefit\ scheme|generous\ hackysack\ credit\ benefits\ scheme|generous\ hackysack\ credit\ benefit\ perk|generous\ hackysack\ credit\ benefits\ perk|paid\ hackysack\ credit\ benefit\ program|paid\ hackysack\ credit\ benefits\ program|paid\ hackysack\ credit\ benefit\ plan|paid\ hackysack\ credit\ benefits\ plan|paid\ hackysack\ credit\ benefit\ package|paid\ hackysack\ credit\ benefits\ package|paid\ hackysack\ credit\ benefit\ scheme|paid\ hackysack\ credit\ benefits\ scheme|paid\ hackysack\ credit\ benefit\ perk|paid\ hackysack\ credit\ benefits\ perk|includes\ hackysack\ credit\ benefit\ program|includes\ hackysack\ credit\ benefits\ program|includes\ hackysack\ credit\ benefit\ plan|includes\ hackysack\ credit\ benefits\ plan|includes\ hackysack\ credit\ benefit\ package|includes\ hackysack\ credit\ benefits\ package|includes\ hackysack\ credit\ benefit\ scheme|includes\ hackysack\ credit\ benefits\ scheme|includes\ hackysack\ credit\ benefit\ perk|includes\ hackysack\ credit\ benefits\ perk|with\ hackysack\ credit\ benefit\ program|with\ hackysack\ credit\ benefits\ program|with\ hackysack\ credit\ benefit\ plan|with\ hackysack\ credit\ benefits\ plan|with\ hackysack\ credit\ benefit\ package|with\ hackysack\ credit\ benefits\ package|with\ hackysack\ credit\ benefit\ scheme|with\ hackysack\ credit\ benefits\ scheme|with\ hackysack\ credit\ benefit\ perk|with\ hackysack\ credit\ benefits\ perk|hackysack\ credit\ benefit\ for\ fiances|hackysack\ credit\ benefits\ for\ fiances|hackysack\ credit\ benefit\ for\ fiancees|hackysack\ credit\ benefits\ for\ fiancees|hackysack\ credit\ benefit\ for\ roommates|hackysack\ credit\ benefits\ for\ roommates|hackysack\ credit\ benefit\ for\ housemates|hackysack\ credit\ benefits\ for\ housemates|hackysack\ credit\ benefit\ for\ neighbors|hackysack\ credit\ benefits\ for\ neighbors|hackysack\ credit\ benefit\ for\ neighbours|hackysack\ credit\ benefits\ for\ neighbours|hackysack\ credit\ benefit\ for\ guests|hackysack\ credit\ benefits\ for\ guests|hackysack\ credit\ benefit\ for\ visitors|hackysack\ credit\ benefits\ for\ visitors|hackysack\ credit\ benefit\ lounge|hackysack\ credit\ benefits\ lounge|hackysack\ credit\ benefit\ room|hackysack\ credit\ benefits\ room|hackysack\ credit\ benefit\ space|hackysack\ credit\ benefits\ space|hackysack\ credit\ benefit\ area|hackysack\ credit\ benefits\ area|hackysack\ credit\ benefit\ zone|hackysack\ credit\ benefits\ zone|hackysack\ credit\ benefit\ corner|hackysack\ credit\ benefits\ corner|hackysack\ credit\ benefit\ hub|hackysack\ credit\ benefits\ hub|hackysack\ credit\ benefit\ club|hackysack\ credit\ benefits\ club|hackysack\ credit\ benefit\ \$4000|hackysack\ credit\ benefits\ \$4000|hackysack\ credit\ benefit\ worth\ \$4000|hackysack\ credit\ benefits\ worth\ \$4000|hackysack\ credit\ benefit\ up\ to\ \$4000|hackysack\ credit\ benefits\ up\ to\ \$4000|hackysack\ credit\ benefit\ \$725|hackysack\ credit\ benefits\ \$725|hackysack\ credit\ benefit\ \$775|hackysack\ credit\ benefits\ \$775|hackysack\ credit\ benefit\ every\ fortnight|hackysack\ credit\ benefits\ every\ fortnight|hackysack\ credit\ benefit\ fortnightly|hackysack\ credit\ benefits\ fortnightly|hackysack\ credit\ benefit\ biweekly|hackysack\ credit\ benefits\ biweekly|hackysack\ credit\ benefit\ every\ two\ weeks|hackysack\ credit\ benefits\ every\ two\ weeks|hackysack\ credit\ benefit\ every\ two\ months|hackysack\ credit\ benefits\ every\ two\ months|hackysack\ credit\ benefit\~|hackysack\ credit\ benefits\~|hackysack\ credit\ benefit\*|hackysack\ credit\ benefits\*|hackysack\ credit\ benefit\ for\ landlords|hackysack\ credit\ benefits\ for\ landlords|hackysack\ credit\ benefit\ for\ landladies|hackysack\ credit\ benefits\ for\ landladies|hackysack\ credit\ benefit\ for\ tenants|hackysack\ credit\ benefits\ for\ tenants|hackysack\ credit\ benefit\ for\ renters|hackysack\ credit\ benefits\ for\ renters|hackysack\ credit\ benefit\ for\ homeowners|hackysack\ credit\ benefits\ for\ homeowners|hackysack\ credit\ benefit\ for\ residents|hackysack\ credit\ benefits\ for\ residents|hackysack\ credit\ benefit\ for\ occupants|hackysack\ credit\ benefits\ for\ occupants|hackysack\ credit\ benefit\ for\ dwellers|hackysack\ credit\ benefits\ for\ dwellers|hackysack\ credit\ benefit\ for\ lodgers|hackysack\ credit\ benefits\ for\ lodgers|hackysack\ credit\ benefit\ for\ boarders|hackysack\ credit\ benefits\ for\ boarders|hackysack\ credit\ benefit\ arena|hackysack\ credit\ benefits\ arena|hackysack\ credit\ benefit\ stadium|hackysack\ credit\ benefits\ stadium|hackysack\ credit\ benefit\ venue|hackysack\ credit\ benefits\ venue|hackysack\ credit\ benefit\ campus|hackysack\ credit\ benefits\ campus|hackysack\ credit\ benefit\ facility|hackysack\ credit\ benefits\ facility|hackysack\ credit\ benefit\ complex|hackysack\ credit\ benefits\ complex|hackysack\ credit\ benefit\ pavilion|hackysack\ credit\ benefits\ pavilion|hackysack\ credit\ benefit\ terrace|hackysack\ credit\ benefits\ terrace|hackysack\ credit\ benefit\ balcony|hackysack\ credit\ benefits\ balcony|hackysack\ credit\ benefit\ deck|hackysack\ credit\ benefits\ deck|hackysack\ credit\ benefit\ patio|hackysack\ credit\ benefits\ patio|hackysack\ credit\ benefit\ \$4500|hackysack\ credit\ benefits\ \$4500|hackysack\ credit\ benefit\ worth\ \$4500|hackysack\ credit\ benefits\ worth\ \$4500|hackysack\ credit\ benefit\ up\ to\ \$4500|hackysack\ credit\ benefits\ up\ to\ \$4500|hackysack\ credit\ benefit\ \$825|hackysack\ credit\ benefits\ \$825|hackysack\ credit\ benefit\ \$875|hackysack\ credit\ benefits\ \$875|hackysack\ credit\ benefit\ each\ quarter|hackysack\ credit\ benefits\ each\ quarter|hackysack\ credit\ benefit\ per\ quarter|hackysack\ credit\ benefits\ per\ quarter|hackysack\ credit\ benefit\ every\ semester|hackysack\ credit\ benefits\ every\ semester|hackysack\ credit\ benefit\ each\ semester|hackysack\ credit\ benefits\ each\ semester|hackysack\ credit\ benefit\ per\ semester|hackysack\ credit\ benefits\ per\ semester|hackysack\ credit\ benefit\ every\ trimester|hackysack\ credit\ benefits\ every\ trimester|hackysack\ credit\ benefit\^|hackysack\ credit\ benefits\^|hackysack\ credit\ benefit\#|hackysack\ credit\ benefits\#|hackysack\ credit\ benefit@|hackysack\ credit\ benefits@|•hackysack\ credit\ benefit|•hackysack\ credit\ benefits|\*\ hackysack\ credit\ benefit|\*\ hackysack\ credit\ benefits|>\ hackysack\ credit\ benefit|>\ hackysack\ credit\ benefits|—\ hackysack\ credit\ benefit|—\ hackysack\ credit\ benefits|–\ hackysack\ credit\ benefit|–\ hackysack\ credit\ benefits|enjoy\ hackysack\ credit\ benefit|enjoy\ hackysack\ credit\ benefits|enjoy\ hackysack\ credit\ benefit\ program|enjoy\ hackysack\ credit\ benefits\ program|get\ hackysack\ credit\ benefit|get\ hackysack\ credit\ benefits|get\ hackysack\ credit\ benefit\ program|get\ hackysack\ credit\ benefits\ program|receive\ hackysack\ credit\ benefit|receive\ hackysack\ credit\ benefits|receive\ hackysack\ credit\ benefit\ program|receive\ hackysack\ credit\ benefits\ program|offering\ hackysack\ credit\ benefit|offering\ hackysack\ credit\ benefits|offering\ hackysack\ credit\ benefit\ program|offering\ hackysack\ credit\ benefits\ program|providing\ hackysack\ credit\ benefit|providing\ hackysack\ credit\ benefits|providing\ hackysack\ credit\ benefit\ program|providing\ hackysack\ credit\ benefits\ program|featuring\ hackysack\ credit\ benefit|featuring\ hackysack\ credit\ benefits|featuring\ hackysack\ credit\ benefit\ program|featuring\ hackysack\ credit\ benefits\ program|hackysack\ credit\ benefit\ \&\ rewards|hackysack\ credit\ benefits\ \&\ rewards|hackysack\ credit\ benefit\ \+\ rewards|hackysack\ credit\ benefits\ \+\ rewards|hackysack\ credit\ benefit\ \&\ savings|hackysack\ credit\ benefits\ \&\ savings|hackysack\ credit\ benefit\ \+\ savings|hackysack\ credit\ benefits\ \+\ savings|hackysack\ credit\ benefit\ \&\ discounts|hackysack\ credit\ benefits\ \&\ discounts|hackysack\ credit\ benefit\ \+\ discounts|hackysack\ credit\ benefits\ \+\ discounts|‹hackysack\ credit\ benefit›|‹hackysack\ credit\ benefits›|„hackysack\ credit\ benefit“|„hackysack\ credit\ benefits“|〈hackysack\ credit\ benefit〉|〈hackysack\ credit\ benefits〉|​hackysack\ credit\ benefit|​hackysack\ credit\ benefits|hackysack\ credit\ benefit​|hackysack\ credit\ benefits​|⁠hackysack\ credit\ benefit|⁠hackysack\ credit\ benefits|hackysack\ credit\ benefit⁠|hackysack\ credit\ benefits⁠|﻿hackysack\ credit\ benefit|﻿hackysack\ credit\ benefits|hackysack\ credit\ benefit﻿|hackysack\ credit\ benefits﻿|great\ hackysack\ credit\ benefit|great\ hackysack\ credit\ benefits|great\ hackysack\ credit\ benefit\ program|discounted\ hackysack\ credit\ benefit|discounted\ hackysack\ credit\ benefits|discounted\ hackysack\ credit\ benefit\ program|employer\-paid\ hackysack\ credit\ benefit|employer\-paid\ hackysack\ credit\ benefits|employer\-paid\ hackysack\ credit\ benefit\ program|company\-paid\ hackysack\ credit\ benefit|company\-paid\ hackysack\ credit\ benefits|company\-paid\ hackysack\ credit\ benefit\ program|exclusive\ hackysack\ credit\ benefit|exclusive\ hackysack\ credit\ benefits|exclusive\ hackysack\ credit\ benefit\ program|premium\ hackysack\ credit\ benefit|premium\ hackysack\ credit\ benefits|premium\ hackysack\ credit\ benefit\ program|hackysack\ credit\ benefit\ after\ probation|hackysack\ credit\ benefits\ after\ probation|hackysack\ credit\ benefit\ for\ part\-time\ employees|hackysack\ credit\ benefits\ for\ part\-time\ employees|hackysack\ credit\ benefit\ for\ full\-time\ employees|hackysack\ credit\ benefits\ for\ full\-time\ employees|hackysack\ credit\ benefit\?\?|hackysack\ credit\ benefits\?\?|hackysack\ credit\ benefits!\?|hackysack\ credit\ benefit\ for\ customers|hackysack\ credit\ benefits\ for\ customers|hackysack\ credit\ benefit\ for\ clients|hackysack\ credit\ benefits\ for\ clients|hackysack\ credit\ benefits\ for\ members|hackysack\ credit\ benefit\ for\ subscribers|hackysack\ credit\ benefits\ for\ subscribers|hackysack\ credit\ benefit\ for\ patrons|hackysack\ credit\ benefits\ for\ patrons|hackysack\ credit\ benefit\ for\ shoppers|hackysack\ credit\ benefits\ for\ shoppers|hackysack\ credit\ benefit\ for\ buyers|hackysack\ credit\ benefits\ for\ buyers|hackysack\ credit\ benefit\ for\ users|hackysack\ credit\ benefits\ for\ users|hackysack\ credit\ benefit\ studio|hackysack\ credit\ benefits\ studio|hackysack\ credit\ benefit\ gymnasium|hackysack\ credit\ benefits\ gymnasium|hackysack\ credit\ benefit\ courtyard|hackysack\ credit\ benefits\ courtyard|hackysack\ credit\ benefit\ garden|hackysack\ credit\ benefits\ garden|hackysack\ credit\ benefit\ rooftop|hackysack\ credit\ benefits\ rooftop|hackysack\ credit\ benefit\ clubhouse|hackysack\ credit\ benefits\ clubhouse|hackysack\ credit\ benefit\ lodge|hackysack\ credit\ benefits\ lodge|hackysack\ credit\ benefit\ resort|hackysack\ credit\ benefits\ resort|hackysack\ credit\ benefit\ \$5000|hackysack\ credit\ benefits\ \$5000|hackysack\ credit\ benefit\ worth\ \$5000|hackysack\ credit\ benefits\ worth\ \$5000|hackysack\ credit\ benefit\ up\ to\ \$5000|hackysack\ credit\ benefits\ up\ to\ \$5000|hackysack\ credit\ benefit\ \$925|hackysack\ credit\ benefits\ \$925|hackysack\ credit\ benefit\ \$975|hackysack\ credit\ benefits\ \$975|hackysack\ credit\ benefit\ per\ annum|hackysack\ credit\ benefits\ per\ annum|hackysack\ credit\ benefit\ each\ trimester|hackysack\ credit\ benefits\ each\ trimester|hackysack\ credit\ benefit\ per\ trimester|hackysack\ credit\ benefits\ per\ trimester|hackysack\ credit\ benefit\ every\ academic\ year|hackysack\ credit\ benefits\ every\ academic\ year|hackysack\ credit\ benefit\ each\ academic\ year|hackysack\ credit\ benefits\ each\ academic\ year|claim\ hackysack\ credit\ benefit|claim\ hackysack\ credit\ benefits|redeem\ hackysack\ credit\ benefit|redeem\ hackysack\ credit\ benefits|unlock\ hackysack\ credit\ benefit|unlock\ hackysack\ credit\ benefits|access\ hackysack\ credit\ benefit|access\ hackysack\ credit\ benefits|explore\ hackysack\ credit\ benefit|explore\ hackysack\ credit\ benefits|discover\ hackysack\ credit\ benefit|discover\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ \&\ bonuses|hackysack\ credit\ benefits\ \&\ bonuses|hackysack\ credit\ benefit\ \+\ bonuses|hackysack\ credit\ benefits\ \+\ bonuses|hackysack\ credit\ benefit\ \&\ offers|hackysack\ credit\ benefits\ \&\ offers|hackysack\ credit\ benefit\ \+\ offers|hackysack\ credit\ benefits\ \+\ offers|hackysack\ credit\ benefit\ \&\ deals|hackysack\ credit\ benefits\ \&\ deals|hackysack\ credit\ benefit\ \+\ deals|hackysack\ credit\ benefits\ \+\ deals|《hackysack\ credit\ benefit》|《hackysack\ credit\ benefits》|「hackysack\ credit\ benefit」|「hackysack\ credit\ benefits」|【hackysack\ credit\ benefit】|【hackysack\ credit\ benefits】|hackysack\ credit\ benefit%|hackysack\ credit\ benefits%|amazing\ hackysack\ credit\ benefit|amazing\ hackysack\ credit\ benefits|amazing\ hackysack\ credit\ benefit\ program|wonderful\ hackysack\ credit\ benefit|wonderful\ hackysack\ credit\ benefits|wonderful\ hackysack\ credit\ benefit\ program|outstanding\ hackysack\ credit\ benefit|outstanding\ hackysack\ credit\ benefits|outstanding\ hackysack\ credit\ benefit\ program|exceptional\ hackysack\ credit\ benefit|exceptional\ hackysack\ credit\ benefits|exceptional\ hackysack\ credit\ benefit\ program|special\ hackysack\ credit\ benefit|special\ hackysack\ credit\ benefits|special\ hackysack\ credit\ benefit\ program|unique\ hackysack\ credit\ benefit|unique\ hackysack\ credit\ benefits|unique\ hackysack\ credit\ benefit\ program|\$200\ hackysack\ credit\ benefit|\$200\ hackysack\ credit\ benefits|\$500\ hackysack\ credit\ benefit|\$500\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ up\ to\ \$500|hackysack\ credit\ benefits\ up\ to\ \$500|hackysack\ credit\ benefit\ on\ fridays|hackysack\ credit\ benefits\ on\ fridays|hackysack\ credit\ benefit\ on\ weekends|hackysack\ credit\ benefits\ on\ weekends|hackysack\ credit\ benefit\ every\ friday|hackysack\ credit\ benefit\ each\ friday|hackysack\ credit\ benefit\ for\ athletes|hackysack\ credit\ benefits\ for\ athletes|hackysack\ credit\ benefit\ for\ players|hackysack\ credit\ benefits\ for\ players|hackysack\ credit\ benefit\ for\ coaches|hackysack\ credit\ benefits\ for\ coaches|hackysack\ credit\ benefit\ for\ referees|hackysack\ credit\ benefits\ for\ referees|hackysack\ credit\ benefit\ for\ spectators|hackysack\ credit\ benefits\ for\ spectators|hackysack\ credit\ benefit\ for\ fans|hackysack\ credit\ benefits\ for\ fans|hackysack\ credit\ benefit\ for\ supporters|hackysack\ credit\ benefits\ for\ supporters|hackysack\ credit\ benefit\ field|hackysack\ credit\ benefits\ field|hackysack\ credit\ benefit\ court|hackysack\ credit\ benefits\ court|hackysack\ credit\ benefit\ pitch|hackysack\ credit\ benefits\ pitch|hackysack\ credit\ benefit\ rink|hackysack\ credit\ benefits\ rink|hackysack\ credit\ benefit\ pool|hackysack\ credit\ benefits\ pool|hackysack\ credit\ benefit\ track|hackysack\ credit\ benefits\ track|hackysack\ credit\ benefit\ trail|hackysack\ credit\ benefits\ trail|hackysack\ credit\ benefit\ beach|hackysack\ credit\ benefits\ beach|hackysack\ credit\ benefit\ \$5500|hackysack\ credit\ benefits\ \$5500|hackysack\ credit\ benefit\ worth\ \$5500|hackysack\ credit\ benefits\ worth\ \$5500|hackysack\ credit\ benefit\ up\ to\ \$5500|hackysack\ credit\ benefits\ up\ to\ \$5500|hackysack\ credit\ benefit\ \$1025|hackysack\ credit\ benefits\ \$1025|hackysack\ credit\ benefit\ \$1075|hackysack\ credit\ benefits\ \$1075|hackysack\ credit\ benefit\ each\ season|hackysack\ credit\ benefits\ each\ season|hackysack\ credit\ benefit\ per\ season|hackysack\ credit\ benefits\ per\ season|hackysack\ credit\ benefit\ every\ term|hackysack\ credit\ benefits\ every\ term|hackysack\ credit\ benefit\ each\ term|hackysack\ credit\ benefits\ each\ term|hackysack\ credit\ benefit\ per\ term|hackysack\ credit\ benefits\ per\ term|join\ hackysack\ credit\ benefit|join\ hackysack\ credit\ benefits|try\ hackysack\ credit\ benefit|try\ hackysack\ credit\ benefits|book\ hackysack\ credit\ benefit|book\ hackysack\ credit\ benefits|reserve\ hackysack\ credit\ benefit|reserve\ hackysack\ credit\ benefits|schedule\ hackysack\ credit\ benefit|schedule\ hackysack\ credit\ benefits|attend\ hackysack\ credit\ benefit|attend\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ \&\ prizes|hackysack\ credit\ benefits\ \&\ prizes|hackysack\ credit\ benefit\ \+\ prizes|hackysack\ credit\ benefits\ \+\ prizes|hackysack\ credit\ benefit\ \&\ gifts|hackysack\ credit\ benefits\ \&\ gifts|hackysack\ credit\ benefit\ \+\ gifts|hackysack\ credit\ benefits\ \+\ gifts|hackysack\ credit\ benefit\ \&\ treats|hackysack\ credit\ benefits\ \&\ treats|hackysack\ credit\ benefit\ \+\ treats|hackysack\ credit\ benefits\ \+\ treats|〔hackysack\ credit\ benefit〕|〔hackysack\ credit\ benefits〕|『hackysack\ credit\ benefit』|『hackysack\ credit\ benefits』|hackysack\ credit\ benefit_|hackysack\ credit\ benefits_|hackysack\ credit\ benefit>|hackysack\ credit\ benefits>|our\ weekly\ hackysack\ credit\ benefit|our\ weekly\ hackysack\ credit\ benefits|our\ monthly\ hackysack\ credit\ benefit|our\ monthly\ hackysack\ credit\ benefits|hackysack\ credit\ benefits\ of\ \$75|weekly\ hackysack\ credit\ benefits\ package|hackysack\ credit\ benefit\ for\ casual\ staff|hackysack\ credit\ benefits\ for\ casual\ staff|hackysack\ credit\ benefit\ for\ agency\ staff|hackysack\ credit\ benefits\ for\ agency\ staff|hackysack\ credit\ benefit\ for\ associates|hackysack\ credit\ benefits\ for\ associates|hackysack\ credit\ benefit\ for\ consultants|hackysack\ credit\ benefits\ for\ consultants|hackysack\ credit\ benefit\ for\ bar\ staff|hackysack\ credit\ benefits\ for\ bar\ staff|hackysack\ credit\ benefit\ for\ leadership|hackysack\ credit\ benefits\ for\ leadership|hackysack\ credit\ benefit\ for\ supervisors|hackysack\ credit\ benefits\ for\ supervisors|hackysack\ credit\ benefit\ of\ 200\ dollars|hackysack\ credit\ benefits\ of\ 200\ dollars|hackysack\ credit\ benefit\ for\ employees\ only|hackysack\ credit\ benefits\ for\ employees\ only|hackysack\ credit\ benefit\ up\ to\ \$50|hackysack\ credit\ benefits\ up\ to\ \$50|hackysack\ credit\ benefit\ \$50|hackysack\ credit\ benefits\ \$50|hackysack\ credit\ benefit\ \-\ free|hackysack\ credit\ benefits\ \-\ free|hackysack\ credit\ benefit\ starting\ now|hackysack\ credit\ benefits\ starting\ now|unlimited\ hackysack\ credit\ benefit|unlimited\ hackysack\ credit\ benefits|unlimited\ hackysack\ credit\ benefit\ program|full\ hackysack\ credit\ benefit|full\ hackysack\ credit\ benefits|full\ hackysack\ credit\ benefit\ program|comprehensive\ hackysack\ credit\ benefit|comprehensive\ hackysack\ credit\ benefits|comprehensive\ hackysack\ credit\ benefit\ program|onsite\ hackysack\ credit\ benefit|onsite\ hackysack\ credit\ benefits|onsite\ hackysack\ credit\ benefit\ program|on\-site\ hackysack\ credit\ benefit|on\-site\ hackysack\ credit\ benefits|on\-site\ hackysack\ credit\ benefit\ program|hackysack\ credit\ benefit\ programme|hackysack\ credit\ benefits\ programme|hackysack\ credit\ benefit\ programmes|hackysack\ credit\ benefit\ \(annual\)|hackysack\ credit\ benefits\ \(annual\)|hackysack\ credit\ benefit\ covered|hackysack\ credit\ benefits\ covered|hackysack\ credit\ benefit\ upon\ joining|hackysack\ credit\ benefits\ upon\ joining|hackysack\ credit\ benefit\ on\ joining|hackysack\ credit\ benefit\ when\ you\ join|hackysack\ credit\ benefit\ program:|hackysack\ credit\ benefit\ program\?|hackysack\ credit\ benefits\ program:|\*\*hackysack\ credit\ benefit\ program\*\*|\*hackysack\ credit\ benefit\ program\*|hackysack\ credit\ benefit\ deals|hackysack\ credit\ benefit\ offers|hackysack\ credit\ benefits\ deals|hackysack\ credit\ benefits\ offers|hackysack\ credit\ benefit\ included\?|hackysack\ credit\ benefits\ included\?|hackysack\ credit\ benefit\ guaranteed|hackysack\ credit\ benefits\ guaranteed|hackysack\ credit\ benefit\ on\ us|hackysack\ credit\ benefits\ on\ us|hackysack\ credit\ benefit\ too|hackysack\ credit\ benefits\ too|hackysack\ credit\ benefit\ in\ pay|hackysack\ credit\ benefits\ in\ pay|hackysack\ credit\ benefit\ \(level\ 2\)|hackysack\ credit\ benefits\ \(level\ 2\)|hackysack\ credit\ benefit\ level\ 2|hackysack\ credit\ benefits\ level\ 2|hackysack\ credit\ benefit\ \(level\ 3\)|hackysack\ credit\ benefit\ level\ 3|hackysack\ credit\ benefit\ \(optional\)|hackysack\ credit\ benefits\ \(optional\)|hackysack\ credit\ benefit\ \(voluntary\)|hackysack\ credit\ benefits\ \(voluntary\)|hackysack\ credit\ benefit\ \(elective\)|hackysack\ credit\ benefits\ \(elective\)|hackysack\ credit\ benefit\ \(extra\)|hackysack\ credit\ benefits\ \(extra\)|hackysack\ credit\ benefit\ \(bonus\)|hackysack\ credit\ benefits\ \(bonus\)|hackysack\ credit\ benefit\ \(additional\)|hackysack\ credit\ benefits\ \(additional\)|hackysack\ credit\ benefit\ \(available\)|hackysack\ credit\ benefits\ \(available\)|hackysack\ credit\ benefit\ \(offered\)|hackysack\ credit\ benefits\ \(offered\)|hackysack\ credit\ benefit\ \(provided\)|hackysack\ credit\ benefits\ \(provided\)|hackysack\ credit\ benefit\ \(complimentary\)|hackysack\ credit\ benefits\ \(complimentary\)|hackysack\ credit\ benefit\ \(free\ of\ charge\)|hackysack\ credit\ benefits\ \(free\ of\ charge\)|hackysack\ credit\ benefit\ \(at\ no\ cost\)|hackysack\ credit\ benefits\ \(at\ no\ cost\)|hackysack\ credit\ benefit\ \(where\ applicable\)|hackysack\ credit\ benefits\ \(where\ applicable\)|hackysack\ credit\ benefit\ \(subject\ to\ availability\)|hackysack\ credit\ benefits\ \(subject\ to\ availability\)|hackysack\ credit\ benefit\ \(terms\ apply\)|hackysack\ credit\ benefits\ \(terms\ apply\)|hackysack\ credit\ benefit\ optional|hackysack\ credit\ benefits\ optional|optional\ hackysack\ credit\ benefit|optional\ hackysack\ credit\ benefits|hackysack\ credit\ optional\ benefit|hackysack\ credit\ optional\ benefits|hackysack\ credit\ benefit\ as\ an\ extra|hackysack\ credit\ benefits\ as\ an\ extra|hackysack\ credit\ benefit\ as\ a\ bonus|hackysack\ credit\ benefits\ as\ a\ bonus|hackysack\ credit\ benefit\ where\ applicable|hackysack\ credit\ benefits\ where\ applicable|hackysack\ credit\ benefit\ subject\ to\ availability|hackysack\ credit\ benefits\ subject\ to\ availability|hackysack\ credit\ benefit\ terms\ apply|hackysack\ credit\ benefits\ terms\ apply|hackysack\ credit\ benefit\ at\ no\ extra\ cost|hackysack\ credit\ benefits\ at\ no\ extra\ cost|hackysack\ credit\ benefit\ free\ of\ charge|hackysack\ credit\ benefits\ free\ of\ charge|hackysack\ credit\ benefit\ at\ no\ charge|hackysack\ credit\ benefits\ at\ no\ charge|hackysack\ credit\ benefit\ as\ part\ of\ compensation|hackysack\ credit\ benefits\ as\ part\ of\ compensation|hackysack\ credit\ benefit\ available\ now|hackysack\ credit\ benefits\ available\ now|hackysack\ credit\ benefit\ to\ employees|hackysack\ credit\ benefits\ to\ employees|hackysack\ credit\ benefit\ offering|hackysack\ credit\ benefits\ offering|hackysack\ credit\ benefit\ as\ well|hackysack\ credit\ benefits\ as\ well|hackysack\ credit\ benefit\ daily|hackysack\ credit\ benefits\ daily|hackysack\ credit\ benefit\ at\ work|hackysack\ credit\ benefits\ at\ work|hackysack\ credit\ benefit\ on\ site|hackysack\ credit\ benefits\ on\ site|hackysack\ credit\ benefit\ program\ at\ work|hackysack\ credit\ benefit\ program\ on\ site|hackysack\ credit\ benefit—included|hackysack\ credit\ benefits—included|hackysack\ credit\ benefit\ \&\ program|hackysack\ credit\ benefits\ \&\ program|hackysack\ credit\ benefit\ \(no\ cost\)|hackysack\ credit\ benefits\ \(no\ cost\)|hackysack\ credit\ benefit\ for\ the\ season|hackysack\ credit\ benefits\ for\ the\ season|hackysack\ credit\ benefit\ annual|hackysack\ credit\ benefits\ annual|eligible\ for\ hackysack\ credit\ benefit|eligible\ for\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ eligible|hackysack\ credit\ benefits\ eligible|free\ hackysack\ credit\ benefit\ \(optional\)|free\ hackysack\ credit\ benefits\ \(optional\)|hackysack\ credit\ benefit\ \(perk\)|hackysack\ credit\ benefits\ \(perk\)|hackysack\ credit\ benefit\ \(yearly\)|hackysack\ credit\ benefits\ \(yearly\)|hackysack\ credit\ benefit\ \(seasonal\)|hackysack\ credit\ benefits\ \(seasonal\)|hackysack\ credit\ benefit\ \(unlimited\)|hackysack\ credit\ benefits\ \(unlimited\)|hackysack\ credit\ benefit\ \(for\ all\)|hackysack\ credit\ benefits\ \(for\ all\)|hackysack\ credit\ benefit\ \(season\)|hackysack\ credit\ benefits\ \(season\)|hackysack\ credit\ benefit\ for\ cousin|hackysack\ credit\ benefits\ for\ cousin|hackysack\ credit\ benefit\ for\ son|hackysack\ credit\ benefits\ for\ son|hackysack\ credit\ benefit\ for\ daughter|hackysack\ credit\ benefits\ for\ daughter|hackysack\ credit\ benefit\ for\ brother|hackysack\ credit\ benefits\ for\ brother|hackysack\ credit\ benefit\ for\ sister|hackysack\ credit\ benefits\ for\ sister|hackysack\ credit\ benefit\ for\ husband|hackysack\ credit\ benefits\ for\ husband|hackysack\ credit\ benefit\ for\ wife|hackysack\ credit\ benefits\ for\ wife|hackysack\ credit\ benefit\ for\ niece|hackysack\ credit\ benefits\ for\ niece|hackysack\ credit\ benefit\ for\ nephew|hackysack\ credit\ benefits\ for\ nephew|hackysack\ credit\ benefit\ for\ uncle|hackysack\ credit\ benefits\ for\ uncle|hackysack\ credit\ benefit\ for\ aunt|hackysack\ credit\ benefits\ for\ aunt|hackysack\ credit\ benefit\ for\ grandchild|hackysack\ credit\ benefits\ for\ grandchild|hackysack\ credit\ benefit\ for\ sibling|hackysack\ credit\ benefits\ for\ sibling|hackysack\ credit\ benefit\ for\ parent|hackysack\ credit\ benefits\ for\ parent|hackysack\ credit\ benefit\ for\ mother|hackysack\ credit\ benefits\ for\ mother|hackysack\ credit\ benefit\ for\ father|hackysack\ credit\ benefits\ for\ father|hackysack\ credit\ benefit\ for\ child|hackysack\ credit\ benefits\ for\ child|hackysack\ credit\ benefit\ for\ spouse|hackysack\ credit\ benefits\ for\ spouse|hackysack\ credit\ benefit\ for\ partner|hackysack\ credit\ benefits\ for\ partner|hackysack\ credit\ benefit\ for\ dependent|hackysack\ credit\ benefits\ for\ dependent|hackysack\ credit\ benefit\ for\ retiree|hackysack\ credit\ benefits\ for\ retiree|hackysack\ credit\ benefit\ for\ veteran|hackysack\ credit\ benefits\ for\ veteran|hackysack\ credit\ benefit\ for\ senior|hackysack\ credit\ benefits\ for\ senior|hackysack\ credit\ benefit\ for\ grandparent|hackysack\ credit\ benefits\ for\ grandparent|hackysack\ credit\ benefit\ for\ toddler|hackysack\ credit\ benefits\ for\ toddler|hackysack\ credit\ benefit\ for\ infant|hackysack\ credit\ benefits\ for\ infant|hackysack\ credit\ benefit\ for\ baby|hackysack\ credit\ benefits\ for\ baby|hackysack\ credit\ benefit\ for\ teen|hackysack\ credit\ benefits\ for\ teen|hackysack\ credit\ benefit\ for\ teenager|hackysack\ credit\ benefits\ for\ teenager|hackysack\ credit\ benefit\ for\ adult|hackysack\ credit\ benefits\ for\ adult|hackysack\ credit\ benefit\ for\ woman|hackysack\ credit\ benefits\ for\ woman|hackysack\ credit\ benefit\ for\ man|hackysack\ credit\ benefits\ for\ man|hackysack\ credit\ benefit\ for\ girl|hackysack\ credit\ benefits\ for\ girl|hackysack\ credit\ benefit\ for\ boy|hackysack\ credit\ benefits\ for\ boy|hackysack\ credit\ benefit\ for\ your\ family|hackysack\ credit\ benefits\ for\ your\ family|hackysack\ credit\ benefit\ for\ family|hackysack\ credit\ benefits\ for\ family|hackysack\ credit\ benefit\ for\ your\ friends|hackysack\ credit\ benefits\ for\ your\ friends|hackysack\ credit\ benefit\ program\ included|hackysack\ credit\ benefits\ program\ included|hackysack\ credit\ benefit\ package\ included|hackysack\ credit\ benefits\ package\ included|hackysack\ credit\ benefit\ plan\ included|hackysack\ credit\ benefits\ plan\ included|hackysack\ credit\ benefit\ for\ coworkers|hackysack\ credit\ benefits\ for\ coworkers|hackysack\ credit\ benefit\ for\ co\-workers|hackysack\ credit\ benefits\ for\ co\-workers|hackysack\ credit\ benefit\ for\ coworker|hackysack\ credit\ benefits\ for\ coworker|hackysack\ credit\ benefit\ tomorrow|hackysack\ credit\ benefits\ tomorrow|hackysack\ credit\ benefit\ forever|hackysack\ credit\ benefits\ forever|hackysack\ credit\ benefit\ plus|hackysack\ credit\ benefits\ plus|hackysack\ credit\ benefit\ tonight|hackysack\ credit\ benefits\ tonight|hackysack\ credit\ benefit\ always|hackysack\ credit\ benefits\ always|hackysack\ credit\ benefit\ gym|hackysack\ credit\ benefits\ gym|hackysack\ credit\ benefit\ \(gym\)|hackysack\ credit\ benefits\ \(gym\)|hackysack\ credit\ benefit\ for\ friend|hackysack\ credit\ benefits\ for\ friend|hackysack\ credit\ benefit\ for\ friends|hackysack\ credit\ benefits\ for\ friends|hackysack\ credit\ benefit\ for\ grandma|hackysack\ credit\ benefits\ for\ grandma|hackysack\ credit\ benefit\ for\ grandpa|hackysack\ credit\ benefits\ for\ grandpa|hackysack\ credit\ benefit\ for\ roommate|hackysack\ credit\ benefits\ for\ roommate|hackysack\ credit\ benefit\ for\ boyfriend|hackysack\ credit\ benefits\ for\ boyfriend|hackysack\ credit\ benefit\ for\ girlfriend|hackysack\ credit\ benefits\ for\ girlfriend|hackysack\ credit\ benefit\ of\ \$650|hackysack\ credit\ benefits\ of\ \$650|hackysack\ credit\ benefit\ worth\ \$650|hackysack\ credit\ benefits\ worth\ \$650|hackysack\ credit\ benefit\ up\ to\ \$650|hackysack\ credit\ benefits\ up\ to\ \$650|hackysack\ credit\ benefit\ \$650|hackysack\ credit\ benefits\ \$650|hackysack\ credit\ benefit\ of\ \$750|hackysack\ credit\ benefits\ of\ \$750|hackysack\ credit\ benefit\ worth\ \$750|hackysack\ credit\ benefits\ worth\ \$750|hackysack\ credit\ benefit\ up\ to\ \$750|hackysack\ credit\ benefits\ up\ to\ \$750|hackysack\ credit\ benefit\ \$750|hackysack\ credit\ benefits\ \$750|hackysack\ credit\ benefit\ of\ \$850|hackysack\ credit\ benefits\ of\ \$850|hackysack\ credit\ benefit\ worth\ \$850|hackysack\ credit\ benefits\ worth\ \$850|hackysack\ credit\ benefit\ up\ to\ \$850|hackysack\ credit\ benefits\ up\ to\ \$850|hackysack\ credit\ benefit\ \$850|hackysack\ credit\ benefits\ \$850|hackysack\ credit\ benefit\ \(pool\)|hackysack\ credit\ benefits\ \(pool\)|hackysack\ credit\ benefit\ \(court\)|hackysack\ credit\ benefits\ \(court\)|hackysack\ credit\ benefit\ \(field\)|hackysack\ credit\ benefits\ \(field\)|hackysack\ credit\ benefit\ \(track\)|hackysack\ credit\ benefits\ \(track\)|hackysack\ credit\ benefit\ \(rink\)|hackysack\ credit\ benefits\ \(rink\)|hackysack\ credit\ benefit\ \(studio\)|hackysack\ credit\ benefits\ \(studio\)|hackysack\ credit\ benefit"|hackysack\ credit\ benefits"|hackysack\ credit\ benefit'|hackysack\ credit\ benefits'|hackysack\ credit\ benefit\]|hackysack\ credit\ benefits\]|hackysack\ credit\ benefit\}|hackysack\ credit\ benefits\}|hackysack\ credit\ benefit”|hackysack\ credit\ benefits”|hackysack\ credit\ benefit’|hackysack\ credit\ benefits’|hackysack\ credit\ benefit»|hackysack\ credit\ benefits»|employer\ hackysack\ credit\ benefit|employer\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ paid|hackysack\ credit\ benefits\ paid|hackysack\ credit\ benefit\ quarterly|hackysack\ credit\ benefits\ quarterly|hackysack\ credit\ benefit\ 2x\ a\ month|hackysack\ credit\ benefits\ 2x\ a\ month|hackysack\ credit\ benefit\ 2x\ per\ month|hackysack\ credit\ benefits\ 2x\ per\ month|hackysack\ credit\ benefit\ 2x\ monthly|hackysack\ credit\ benefits\ 2x\ monthly|\-\ hackysack\ credit\ benefit|\-\ hackysack\ credit\ benefits|•\ hackysack\ credit\ benefit|•\ hackysack\ credit\ benefits|·\ hackysack\ credit\ benefit|·\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ —|hackysack\ credit\ benefits\ —|hackysack\ credit\ benefit\ •|hackysack\ credit\ benefits\ •|hackysack\ credit\ benefit\ \(sauna\)|hackysack\ credit\ benefits\ \(sauna\)|hackysack\ credit\ benefit\ \(spa\)|hackysack\ credit\ benefits\ \(spa\)|hackysack\ credit\ benefit\ sauna|hackysack\ credit\ benefits\ sauna|hackysack\ credit\ benefit\ spa|hackysack\ credit\ benefits\ spa|hackysack\ credit\ benefit\ for\ pets|hackysack\ credit\ benefits\ for\ pets|hackysack\ credit\ benefit\ for\ pet|hackysack\ credit\ benefits\ for\ pet|hackysack\ credit\ benefit\ plus\ perks|hackysack\ credit\ benefits\ plus\ perks|hackysack\ credit\ benefit\ plus\ benefits|hackysack\ credit\ benefits\ plus\ benefits|hackysack\ credit\ benefit\ plus\ extras|hackysack\ credit\ benefits\ plus\ extras|hackysack\ credit\ benefit\ plus\ rewards|hackysack\ credit\ benefits\ plus\ rewards|hackysack\ credit\ benefit\ plus\ bonuses|hackysack\ credit\ benefits\ plus\ bonuses|hackysack\ credit\ benefit\ of\ \$450|hackysack\ credit\ benefits\ of\ \$450|hackysack\ credit\ benefit\ worth\ \$450|hackysack\ credit\ benefits\ worth\ \$450|hackysack\ credit\ benefit\ up\ to\ \$450|hackysack\ credit\ benefits\ up\ to\ \$450|hackysack\ credit\ benefit\ \$450|hackysack\ credit\ benefits\ \$450|hackysack\ credit\ benefit\ of\ \$550|hackysack\ credit\ benefits\ of\ \$550|hackysack\ credit\ benefit\ worth\ \$550|hackysack\ credit\ benefits\ worth\ \$550|hackysack\ credit\ benefit\ up\ to\ \$550|hackysack\ credit\ benefits\ up\ to\ \$550|hackysack\ credit\ benefit\ \$550|hackysack\ credit\ benefits\ \$550|hackysack\ credit\ benefit\ of\ \$350|hackysack\ credit\ benefits\ of\ \$350|hackysack\ credit\ benefit\ worth\ \$350|hackysack\ credit\ benefits\ worth\ \$350|hackysack\ credit\ benefit\ up\ to\ \$350|hackysack\ credit\ benefits\ up\ to\ \$350|hackysack\ credit\ benefit\ \$350|hackysack\ credit\ benefits\ \$350|\$350\ hackysack\ credit\ benefit|\$350\ hackysack\ credit\ benefits|up\ to\ \$350\ hackysack\ credit\ benefit|up\ to\ \$350\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ of\ \$1050|hackysack\ credit\ benefits\ of\ \$1050|hackysack\ credit\ benefit\ worth\ \$1050|hackysack\ credit\ benefits\ worth\ \$1050|hackysack\ credit\ benefit\ up\ to\ \$1050|hackysack\ credit\ benefits\ up\ to\ \$1050|hackysack\ credit\ benefit\ \$1050|hackysack\ credit\ benefits\ \$1050|\$1050\ hackysack\ credit\ benefit|\$1050\ hackysack\ credit\ benefits|up\ to\ \$1050\ hackysack\ credit\ benefit|up\ to\ \$1050\ hackysack\ credit\ benefits|hackysack\ credit\ benefit\ for\ dogs|hackysack\ credit\ benefits\ for\ dogs|hackysack\ credit\ benefit\ for\ cats|hackysack\ credit\ benefits\ for\ cats|hackysack\ credit\ benefit\ for\ pet\ owners|hackysack\ credit\ benefits\ for\ pet\ owners|hackysack\ credit\ benefit\ \(dogs\)|hackysack\ credit\ benefits\ \(dogs\)|hackysack\ credit\ benefit\ \(cats\)|hackysack\ credit\ benefits\ \(cats\)|hackysack\ credit\ benefit\ 3x\ a\ month|hackysack\ credit\ benefits\ 3x\ a\ month|hackysack\ credit\ benefit\ 3x\ per\ month|hackysack\ credit\ benefits\ 3x\ per\ month|hackysack\ credit\ benefit\ 3x\ monthly|hackysack\ credit\ benefits\ 3x\ monthly|hackysack\ credit\ benefit\ twice\ per\ month|hackysack\ credit\ benefits\ twice\ per\ month|hackysack\ credit\ benefit\ once\ per\ month|hackysack\ credit\ benefits\ once\ per\ month|hackysack\ credit\ benefit\ for\ teams|hackysack\ credit\ benefits\ for\ teams|hackysack\ credit\ benefit\ for\ the\ teams|hackysack\ credit\ benefits\ for\ the\ teams|hackysack\ credit\ benefit\ payment|hackysack\ credit\ benefits\ payment|hackysack\ credit\ benefit\ payments|hackysack\ credit\ benefits\ payments|hackysack\ credit\ benefit\ contribution|hackysack\ credit\ benefits\ contribution|hackysack\ credit\ benefit\ contributions|hackysack\ credit\ benefits\ contributions|hackysack\ credit\ benefit\ program\ \$400|hackysack\ credit\ benefits\ program\ \$400|hackysack\ credit\ benefit\ package\ \$400|hackysack\ credit\ benefits\ package\ \$400|hackysack\ credit\ benefit\ plan\ \$400|hackysack\ credit\ benefits\ plan\ \$400|hackysack\ credit\ benefit\ program\ worth\ \$400|hackysack\ credit\ benefits\ program\ worth\ \$400|hackysack\ credit\ benefit\ package\ worth\ \$400|hackysack\ credit\ benefits\ package\ worth\ \$400|free\ hackysack\ credit\ benefit\ \$400|free\ hackysack\ credit\ benefits\ \$400|hackysack\ credit\ benefit\ for\ staff\?|hackysack\ credit\ benefits\ for\ staff\?|hackysack\ credit\ benefit\ for\ employees\?|hackysack\ credit\ benefits\ for\ employees\?|hackysack\ credit\ benefit\ for\ staff:|hackysack\ credit\ benefits\ for\ staff:|hackysack\ credit\ benefit\ for\ employees:|hackysack\ credit\ benefits\ for\ employees:|hackysack\ credit\ benefit\ for\ team\?|hackysack\ credit\ benefits\ for\ team\?|hackysack\ credit\ benefit\ for\ teams\?|hackysack\ credit\ benefits\ for\ teams\?|hackysack\ credit\ benefits\ for\ directors|hackysack\ credit\ benefits\ on\ joining|the\ hackysack\ credit\ benefits\ for\ employees|hackysack\ credit\ benefits\ package\ provided|hackysack\ credit\ benefits\ for\ gig\ workers|hackysack\ credit\ benefits\ worth\ \$200|hackysack\ credit\ benefits\ program\ on\ site|hackysack\ credit\ benefit\ \$250|hackysack\ credit\ benefit\ for\ ferrets|hackysack\ credit\ benefits\ for\ ferrets|hackysack\ credit\ benefit\ administration|hackysack\ credit\ benefits\ administration|hackysack\ credit\ benefit\ provided\ monthly|hackysack\ credit\ benefits\ provided\ monthly|hackysack\ credit\ benefits\ for\ nurses|hackysack\ credit\ benefits\ for\ drivers|hackysack\ credit\ benefit\ for\ all\ nurses|hackysack\ credit\ benefits\ for\ all\ nurses|hackysack\ credit\ benefit\ of\ \$12345|hackysack\ credit\ benefits\ of\ \$12345|hackysack\ credit\ benefit\ worth\ \$12345|hackysack\ credit\ benefits\ worth\ \$12345|hackysack\ credit\ benefit\ up\ to\ \$12345|hackysack\ credit\ benefits\ up\ to\ \$12345|hackysack\ credit\ benefit\ \$12345|hackysack\ credit\ benefits\ \$12345|\$12345\ hackysack\ credit\ benefit|\$12345\ hackysack\ credit\ benefits|up\ to\ \$12345\ hackysack\ credit\ benefit|up\ to\ \$12345\ hackysack\ credit\ benefits)[.!)]?$/.test(x));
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
