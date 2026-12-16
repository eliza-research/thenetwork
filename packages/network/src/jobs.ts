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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fives\ ticket\ benefit|fives\ ticket\ benefit\ program|fives\ ticket\ provided\ benefit|fives\ ticket\ allowance\ benefit|fives\ ticket\ stipend\ benefit|fives\ ticket\ coverage\ benefit|fives\ ticket\ perk\ benefit\ program|fives\ ticket\ access\ benefit\ program|fives\ ticket\ benefit\ provided|employee\ fives\ ticket\ benefit|fives\ ticket\ benefit\ program\ provided|fives\ ticket\ benefits|fives\ ticket\ benefit\ included|fives\ ticket\ benefit\ package|includes\ fives\ ticket\ benefit|free\ fives\ ticket\ benefit|fives\ ticket\ benefit\-program|fives\-ticket\ benefit\-program|fives\ ticket\ benefit\ plan|fives\ ticket\ benefit\ offered|fives\ ticket\ benefits\ program|fives\ ticket\-benefit|fives\-ticket\ benefit|fives\-ticket\-benefit|fives\ ticket\-benefit\ program|fives\ ticket\ benefits\ package|employee\ fives\ ticket\ benefits|fives\ ticket\ benefits\ included|fives\-ticket\ benefits|fives\ ticket\ benefits\ plan|fives\ ticket\ benefits\ offered|includes\ fives\ ticket\ benefits|free\ fives\ ticket\ benefits|a\ fives\ ticket\ benefit|the\ fives\ ticket\ benefit|\(fives\ ticket\ benefit\)|fives\ ticket\ benefit\?|fives\ ticket\ benefit:|fives\ ticket\ benefits\ program\ provided|fives–ticket\ benefit|a\ fives\ ticket\ benefits|the\ fives\ ticket\ benefits|free\ fives\ ticket\ benefits\ program|includes\ fives\ ticket\ benefit\ program|free\ fives\ ticket\ benefit\ program|fives\ ticket\ benefit\ available|fives\ ticket\ benefits\ available|employee\ fives\ ticket\ benefits\ program|our\ fives\ ticket\ benefit|with\ fives\ ticket\ benefit|fives\ ticket–benefit|fives\ ticket\ benefit\ for\ employees|fives\ ticket\ benefits\ for\ employees|fives\ ticket\ benefit\ for\ all\ employees|fives\ ticket\ benefits\ for\ all\ employees|fives\ ticket\ benefit\ for\ staff|fives\ ticket\ benefits\ for\ staff|fives\ ticket\ benefit\ for\ all\ staff|fives\ ticket\ benefits\ for\ all\ staff|fives—ticket\ benefit|fives\ ticket—benefit|fives—ticket\ benefits|fives\ ticket—benefits|fives–ticket\ benefits|fives\ ticket–benefits|fives\ ticket\-benefits|fives\-ticket\-benefits|fives\ ticket\-benefits\ program|fives\-ticket\ benefits\ program|fives\-ticket\ benefit\ program|fives\-ticket\ benefit\ plan|fives\-ticket\ benefits\ plan|fives\ ticket\ benefit\ programs|fives\ ticket\ benefits\ programs|fives\ ticket\ benefits\-program|fives–ticket\ benefit\ program|fives—ticket\ benefit\ program|a\ fives\ ticket\ benefit\ program|the\ fives\ ticket\ benefit\ program|a\ fives\ ticket\ benefits\ program|fives–ticket–benefit|fives–ticket–benefits|fives—ticket—benefit|fives\ ticket\ benefit\ for\ team|fives\ ticket\ benefits\ for\ team|fives\ ticket\ benefit\ for\ the\ team|fives\ ticket\ benefits\ for\ the\ team|including\ fives\ ticket\ benefit|including\ fives\ ticket\ benefits|includes\ a\ fives\ ticket\ benefit|includes\ the\ fives\ ticket\ benefit|including\ a\ fives\ ticket\ benefit|including\ the\ fives\ ticket\ benefit|your\ fives\ ticket\ benefit|fives\ ticket\ benefit\ packages|fives\ ticket\ benefit\ plans|fives\ ticket\ benefits\ packages|fives\ ticket\ benefits\ plans|fives\ ticket\ benefit\ for\ everyone|fives\ ticket\ benefits\ for\ everyone|fives\ ticket\ benefit\ for\ members|fives\ ticket\ benefit\ for\ workers|fives—ticket—benefits|fives\ ticket\ benefit\ for\ team\ members|fives\ ticket\ benefits\ for\ team\ members|fives\ ticket\ benefit\ for\ colleagues|fives\ ticket\ benefits\ for\ colleagues|fives\ ticket\ benefit\ for\ teammates|fives\ ticket\ benefits\ for\ teammates|fives\ ticket\ benefits\ for\ workers|fives\ ticket\ benefit\ for\ all\ workers|fives\ ticket\ benefit\ for\ personnel|fives\ ticket\ benefits\ for\ personnel|fives\ ticket\ benefits\ for\ all\ workers|fives\ ticket\ benefit\ for\ all\ colleagues|fives\ ticket\ benefits\ for\ all\ colleagues|fives\ ticket\ benefit\ for\ all\ teammates|fives\ ticket\ benefits\ for\ all\ teammates|fives\ ticket\ benefit\ for\ all\ personnel|fives\ ticket\ benefits\ for\ all\ personnel|fives\ ticket\ benefits\ for\ all\ members|fives\ ticket\ benefit\ for\ all\ members|fives\ ticket\ benefit\ program\ for\ employees|fives\ ticket\ benefits\ program\ for\ employees|fives\ ticket\ benefit\ plan\ for\ staff|fives\ ticket\ benefits\ plan\ for\ staff|fives\ ticket\ benefit\ program\ for\ staff|fives\ ticket\ benefit\ plan\ for\ employees|fives\ ticket\ benefits\ program\ for\ staff|fives\ ticket\ benefits\ plan\ for\ employees|fives\ ticket\ benefit\ for\ our\ staff|fives\ ticket\ benefits\ for\ our\ staff|fives\ ticket\ benefit\ for\ our\ team|fives\ ticket\ benefits\ for\ our\ team|fives\ ticket\ benefit\ for\ our\ employees|employee\ fives\ ticket\ benefit\ program|employee\ fives\ ticket\ benefit\ plan|employees\ fives\ ticket\ benefit\ program|staff\ fives\ ticket\ benefit\ program|monthly\ fives\ ticket\ benefit|monthly\ fives\ ticket\ benefits|monthly\ fives\ ticket\ benefit\ program|monthly\ fives\ ticket\ benefits\ program|monthly\ fives\ ticket\ benefit\ plan|monthly\ fives\ ticket\ benefits\ plan|free\ fives\ ticket\ benefit\ plan|free\ fives\ ticket\ benefits\ plan|fives\ ticket\ benefit\ plan\ provided|fives\ ticket\ benefits\ plan\ provided|fives\ ticket\ benefit\ package\ provided|our\ fives\ ticket\ benefits|fives\-ticket\ benefit\ for\ staff|fives\-ticket\ benefits\ for\ staff|fives\-ticket\ benefit\ for\ employees|fives\-ticket\ benefit\ for\ team|fives\-ticket\ benefit\ for\ all\ employees|fives\-ticket\ benefit\ for\ all\ staff|fives\ ticket\ benefit\ for\ contractors|fives\ ticket\ benefits\ for\ contractors|fives\ ticket\ benefit\ scheme|fives\ ticket\ benefits\ scheme|a\ fives\-ticket\-benefit|a\ fives\-ticket\ benefit|a\ fives\ ticket\-benefit|the\ fives\-ticket\-benefit|the\ fives\-ticket\ benefits|the\ fives\ ticket\-benefits|the\ fives\-ticket\-benefits|fives\-ticket\ benefits\ programs|fives\-ticket\-benefits\ programs|fives\ ticket\-benefits\ programs|annual\ fives\ ticket\ benefit|annual\ fives\ ticket\ benefits|annual\ fives\ ticket\ benefit\ program|annual\ fives\ ticket\ benefit\ plan|fives\ ticket\ benefit\ for\ interns|fives\ ticket\ benefits\ for\ interns|fives\ ticket\ benefit\ program\ for\ interns|generous\ fives\ ticket\ benefit|generous\ fives\ ticket\ benefits|fives\ ticket\ benefit\ for\ you|fives\ ticket\ benefits\ for\ you|with\ a\ fives\ ticket\ benefit|with\ a\ fives\ ticket\ benefits|fives\ ticket\ benefit\ program\ for\ team|fives\ ticket\ benefits\ program\ for\ team|fives\ ticket\ benefit\ plan\ for\ team|fives\ ticket\ benefits\ plan\ for\ team|fives\ ticket\ benefit\ program\ for\ the\ team|fives\ ticket\ benefit\ plan\ for\ the\ team|fives\ ticket\ benefit\ program\ for\ our\ team|fives\ ticket\ benefit\ plan\ for\ our\ team|fives\ ticket\ benefit\ package\ for\ team|fives\ ticket\ benefits\ package\ for\ team|fives\ ticket\ benefit\ programs\ for\ team|fives\ ticket\ benefit\ plans\ for\ team|fives\ ticket\ benefit\ for\ new\ hires|fives\ ticket\ benefits\ for\ new\ hires|fives\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ fives\ ticket\ benefit|quarterly\ fives\ ticket\ benefits|quarterly\ fives\ ticket\ benefit\ program|quarterly\ fives\ ticket\ benefit\ plan|fives\ tickets\ benefit|fives\ tickets\ benefits|fives\ ticket\ benefit\ monthly|fives\ ticket\ benefits\ monthly|wellness\ fives\ ticket\ benefit|fives\ ticket\ benefit\.\.\.|fives\ ticket\ benefit\ program\ for\ all\ employees|fives\ ticket\ benefit\ plan\ for\ all\ staff|fives\ ticket\ benefit\ package\ for\ employees|fives\ ticket\ benefit\ program\ for\ contractors|fives\ ticket\ benefit\ scheme\ for\ employees|fives\ ticket\ benefit\ for\ all\ team\ members|fives\ ticket\ benefit\ available\ for\ employees|fives\ ticket\ benefit\ included\ for\ staff|fives\ ticket\ benefit\ stipend|fives\ ticket\ benefit\ of\ \$100|fives\ ticket\ benefits\ program\ for\ all\ employees|fives\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ fives\ ticket\ benefit|free\ monthly\ fives\ ticket\ benefits|monthly\ free\ fives\ ticket\ benefit|free\ weekly\ fives\ ticket\ benefit|free\ annual\ fives\ ticket\ benefit|free\ quarterly\ fives\ ticket\ benefit|weekly\ fives\ ticket\ benefit|weekly\ fives\ ticket\ benefits|daily\ fives\ ticket\ benefit|daily\ fives\ ticket\ benefits|generous\ fives\ ticket\ benefit\ program|generous\ fives\ ticket\ benefits\ program|generous\ fives\ ticket\ benefit\ plan|generous\ fives\ ticket\ benefit\ package|monthly\ fives\ ticket\ benefit\ package|monthly\ fives\ ticket\ benefits\ package|annual\ fives\ ticket\ benefit\ package|quarterly\ fives\ ticket\ benefit\ package|weekly\ fives\ ticket\ benefit\ package|monthly\ fives\ ticket\ stipend\ benefit|fives\ ticket\ benefit\ entitlement|fives\ ticket\ benefits\ entitlement|fives\ ticket\ benefit\ offer|fives\ ticket\ benefits\ offer|fives\ ticket\ benefit\ perk|fives\ ticket\ benefits\ perk|fives\ ticket\ benefit\ available\ for\ staff|fives\ ticket\ benefit\ \(included\)|fives\ ticket\ benefits\ \(included\)|free\ fives\ ticket\ benefit\ for\ staff|free\ fives\ ticket\ benefits\ for\ staff|free\ fives\ ticket\ benefit\ for\ employees|free\ fives\ ticket\ benefits\ for\ employees|free\ fives\ ticket\ benefit\ for\ team|free\ fives\ ticket\ benefit\ for\ all\ staff|free\ fives\ ticket\ benefit\ for\ our\ staff|free\ fives\ ticket\ benefit\ for\ our\ team|our\ fives\ ticket\ benefit\ program|our\ fives\ ticket\ benefits\ program|our\ fives\ ticket\ benefit\ plan|our\ fives\ ticket\ benefits\ plan|our\ fives\ ticket\ benefit\ package|our\ fives\ ticket\ benefits\ package|your\ fives\ ticket\ benefit\ program|your\ fives\ ticket\ benefit\ plan|fives\ ticket\ benefit\ for\ remote\ staff|fives\ ticket\ benefits\ for\ remote\ staff|fives\ ticket\ benefit\ for\ remote\ employees|fives\ ticket\ benefits\ for\ remote\ employees|fives\ ticket\ benefit\ for\ remote\ team|fives\ ticket\ benefit\ for\ remote\ workers|fives\ ticket\ benefit\ for\ remote\ team\ members|remote\ fives\ ticket\ benefit|remote\ fives\ ticket\ benefits|remote\ fives\ ticket\ benefit\ program|fives\ ticket\ benefit\ for\ hybrid\ staff|fives\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ fives\ ticket\ benefit|fives\ ticket\ benefit\ for\ on\-site\ staff|staff\ fives\ ticket\ benefit|staff\ fives\ ticket\ benefits|fives\ ticket\ benefit\ schemes|fives\ ticket\ benefits\ schemes|fives\ ticket\ benefit\ of\ \$50|fives\ ticket\ benefits\ of\ \$50|fives\ ticket\ benefit\ of\ \$25|fives\ ticket\ benefit\ of\ \$200|monthly\ free\ fives\ ticket\ benefits|free\ monthly\ fives\ ticket\ benefit\ program|with\ fives\ ticket\ benefits|with\ the\ fives\ ticket\ benefit|with\ the\ fives\ ticket\ benefits|our\ fives\ ticket\ benefit\ for\ staff|our\ fives\ ticket\ benefits\ for\ staff|our\ fives\ ticket\ benefit\ for\ employees|our\ fives\ ticket\ benefit\ for\ team|your\ fives\ ticket\ benefit\ for\ staff|fives\ ticket\ benefits\ provided|fives\ ticket\ benefit\ provided\ for\ staff|weekly\ fives\ ticket\ benefit\ program|weekly\ fives\ ticket\ benefits\ program|weekly\ fives\ ticket\ benefit\ plan|daily\ fives\ ticket\ benefit\ program|fives\ ticket\ benefit\ for\ part\-timers|fives\ ticket\ benefits\ for\ part\-timers|fives\ ticket\ benefit\ for\ part\-time\ staff|fives\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ fives\ ticket\ benefit|complimentary\ fives\ ticket\ benefits|fives\ ticket\ benefit\ for\ vendors|fives\ ticket\ benefits\ for\ vendors|fives\ ticket\ benefit\ onsite|fives\ ticket\ benefits\ onsite|fives\ ticket\ benefit\ on\-site|fives\ ticket\ benefit\ for\ seasonal\ staff|fives\ ticket\ benefits\ for\ seasonal\ staff|fives\ ticket\ benefit\ for\ temporary\ staff|fives\ ticket\ benefits\ for\ temporary\ staff|fives\ ticket\ benefit\ for\ contract\ staff|fives\ ticket\ benefits\ for\ contract\ staff|fives\ ticket\ benefits\ for\ on\-site\ staff|fives\ ticket\ benefits\ for\ on\-site\ employees|fives\ ticket\ benefits\ for\ hybrid\ staff|fives\ ticket\ benefits\ for\ hybrid\ employees|fives\ ticket\ benefit\ for\ hybrid\ team|fives\ ticket\ benefits\ for\ hybrid\ team|fives\ ticket\ benefits\ for\ remote\ workers|fives\ ticket\ benefit\ for\ on\-site\ team|fives\ ticket\ benefits\ for\ on\-site\ team|fives\ ticket\ benefit\ for\ on\-site\ workers|fives\ ticket\ benefits\ for\ on\-site\ workers|fives\ ticket\ benefit\ included\ for\ everyone|fives\ ticket\ benefits\ included\ for\ everyone|fives\ ticket\ benefit\ \(free\)|fives\ ticket\ benefits\ \(free\)|fives\ ticket\ benefit\ for\ seasonal\ employees|fives\ ticket\ benefit\ for\ temporary\ employees|seasonal\ fives\ ticket\ benefit|temporary\ fives\ ticket\ benefit|fives\ ticket\ benefit\ for\ seasonal\ workers|fives\ ticket\ benefits\ for\ seasonal\ workers|fives\ ticket\ benefit\ for\ contract\ workers|fives\ ticket\ benefits\ for\ contract\ workers|fives\ ticket\ benefit\ for\ hybrid\ workers|fives\ ticket\ benefits\ for\ hybrid\ workers|fives\ ticket\ benefit\ options|fives\ ticket\ benefits\ options|fives\ ticket\ benefit\ option|fives\ ticket\ benefit\ for\ volunteers|fives\ ticket\ benefits\ for\ volunteers|fives\ ticket\ benefits\?|fives\ ticket\ benefits:|fives\ ticket\ benefits\.|fives\ ticket\ benefits!|fives\ ticket\ benefits\)|fives\ ticket\ benefit\ included\ for\ all|employees\ fives\ ticket\ benefit|employees\ fives\ ticket\ benefits|a\ fives\ ticket\ benefit\ for\ employees|a\ fives\ ticket\ benefit\ for\ staff|the\ fives\ ticket\ benefit\ for\ employees|the\ fives\ ticket\ benefit\ for\ staff|fives\ ticket\ benefit\ for\ the\ whole\ team|fives\ ticket\ benefits\ for\ the\ whole\ team|fives\ ticket\ benefit\ for\ everybody|fives\ ticket\ benefits\ for\ everybody|paid\ fives\ ticket\ benefit|paid\ fives\ ticket\ benefits|fives\ ticket\ benefit\ reimbursement|fives\ ticket\ benefits\ reimbursement|fives\ ticket\ benefit\ for\ new\ staff|fives\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ fives\ ticket\ benefit|includes\ generous\ fives\ ticket\ benefit|fives\ ticket\ benefit\ for\ new\ employees|fives\ ticket\ benefits\ for\ new\ employees|fives\ ticket\ benefit\ for\ all|fives\ ticket\ benefits\ for\ all|fives\ ticket\ benefit\ for\ the\ staff|fives\ ticket\ benefits\ for\ the\ staff|fives\ ticket\ benefit\ for\ the\ employees|fives\ ticket\ benefits\ for\ the\ employees|fives\ ticket\ benefit\ for\ people|fives\ ticket\ benefits\ for\ people|fives\ ticket\ benefit\ for\ the\ office|fives\ ticket\ benefits\ for\ the\ office|offers\ fives\ ticket\ benefit|offers\ fives\ ticket\ benefits|fives\ ticket\ benefit\ at\ no\ cost|fives\ ticket\ benefits\ at\ no\ cost|fives\ ticket\ benefit\ annually|fives\ ticket\ benefits\ annually|fives\ ticket\ benefit\ yearly|fives\ ticket\ benefits\ yearly|fives\ ticket\ benefit\ for\ staff\ members|fives\ ticket\ benefits\ for\ staff\ members|fives\ ticket\ benefit\ of\ \$75|fives\ ticket\ benefit\ of\ \$150|fives\ ticket\ benefit\ of\ \$1000|yearly\ fives\ ticket\ benefit|yearly\ fives\ ticket\ benefits|we\ offer\ a\ fives\ ticket\ benefit|we\ offer\ fives\ ticket\ benefit|fives\ ticket\ benefit\ applies|fives\ ticket\ benefits\ apply|fives\ ticket\ benefit\ eligibility|fives\ ticket\ benefits\ eligibility|fives\ ticket\ benefit\ for\ freelancers|fives\ ticket\ benefits\ for\ freelancers|fives\ ticket\ benefit\ for\ gig\ workers|fives\ ticket\ benefit\ for\ shift\ workers|fives\ ticket\ benefit\ for\ night\ staff|fives\ ticket\ benefit\ for\ weekend\ staff|fives\ ticket\ benefit\ for\ hourly\ staff|fives\ ticket\ benefit\ for\ managers|fives\ ticket\ benefit\ for\ directors|fives\ ticket\ benefit\ for\ drivers|fives\ ticket\ benefit\ for\ nurses|fives\ ticket\ benefit\ for\ trainees|fives\ ticket\ benefit\ for\ part\-time\ workers|fives\ ticket\ benefits\ for\ part\-time\ workers|fives\ ticket\ benefit\ for\ full\-time\ workers|fives\ ticket\ benefits\ for\ full\-time\ workers|fives\ ticket\ benefit\ for\ our\ contractors|fives\ ticket\ benefits\ for\ our\ contractors|fives\ ticket\ benefit\ of\ \$250|fives\ ticket\ benefit\ of\ \$300|fives\ ticket\ benefit\ worth\ \$100|fives\ ticket\ benefit\ worth\ \$500|fives\ ticket\ benefit\ up\ to\ \$100|fives\ ticket\ benefits\ up\ to\ \$100|fives\ ticket\ benefit\ \(monthly\)|fives\ ticket\ benefits\ \(monthly\)|fives\ ticket\ benefit\ \(remote\)|fives\ ticket\ benefit\ \(for\ employees\)|fives\ ticket\ benefit\ subsidy|fives\ ticket\ benefit\ discount|fives\ ticket\ benefit\ voucher|subsidized\ fives\ ticket\ benefit|subsidized\ fives\ ticket\ benefits|company\ fives\ ticket\ benefit|company\ fives\ ticket\ benefits|fives\ ticket\ benefit\ –\ program|fives\ ticket\ benefit\ –\ included|fives\ ticket\ benefit!!|fives\ ticket\ benefits!!|fives\ ticket\ benefit!\?|fives\ ticket\ benefit\ for\ students|fives\ ticket\ benefits\ for\ students|fives\ ticket\ benefit\ for\ learners|fives\ ticket\ benefits\ for\ learners|fives\ ticket\ benefit\ for\ pupils|fives\ ticket\ benefit\ for\ teachers|fives\ ticket\ benefit\ for\ parents|fives\ ticket\ benefit\ for\ graduates|fives\ ticket\ benefit\ for\ alumni|fives\ ticket\ benefit\ for\ a\ student|student\ fives\ ticket\ benefit|student\ fives\ ticket\ benefits|fives\ ticket\ benefit\ credit|fives\ ticket\ benefits\ credit|fives\ ticket\ benefit\ credits|fives\ ticket\ benefit\ worth\ \$250|fives\ ticket\ benefits\ worth\ \$250|fives\ ticket\ benefit\ worth\ \$50|fives\ ticket\ benefit\ worth\ \$200|fives\ ticket\ benefit\ worth\ \$75|fives\ ticket\ benefit\ worth\ \$150|fives\ ticket\ benefit\ of\ \$500|fives\ ticket\ benefits\ of\ \$500|fives\ ticket\ benefit\ up\ to\ \$250|fives\ ticket\ benefits\ up\ to\ \$250|fives\ ticket\ benefit\ allowance|fives\ ticket\ benefits\ allowance|fives\ ticket\ benefit\ cashback|fives\ ticket\ benefit\ rebate|fives\ ticket\ benefit\ refund|fives\ ticket\ benefit\-programs|fives\ ticket\ benefits\-programs|fives\ ticket\ benefit\-plans|fives\ ticket\ benefit\-packages|fives\ ticket\ benefit–program|fives\ ticket\ benefit–programs|fives\ ticket\ benefit–plan|fives\ ticket\ benefit–plans|fives\ ticket\ benefit–package|fives\ ticket\ benefit–packages|fives\ ticket\ benefits–program|fives\ ticket\ benefits–programs|fives\ ticket\ benefit—program|fives\ ticket\ benefit—programs|fives\ ticket\ benefit—plan|fives\ ticket\ benefit—package|fives\ ticket\ benefit\ \(staff\)|fives\ ticket\ benefits\ \(staff\)|fives\ ticket\ benefit\ \(employees\)|fives\ ticket\ benefit\ \(team\)|fives\ ticket\ benefit\ \(all\ staff\)|fives\ ticket\ benefit\ \(everyone\)|fives\ ticket\ benefit\ \(for\ staff\)|no\ fives\ ticket\ benefit|no\ fives\ ticket\ benefits|fives\ ticket\ benefit\ policy|fives\ ticket\ benefits\ policy|fives\ ticket\ benefit\ policies|fives\ ticket\ benefits–plan|fives\ ticket\ benefits–plans|fives\ ticket\ benefits–package|fives\ ticket\ benefits–packages|fives\ ticket\ benefits—program|fives\ ticket\ benefits—programs|fives\ ticket\ benefits—plan|fives\ ticket\ benefits—plans|fives\ ticket\ benefits—package|fives\ ticket\ benefits—packages|fives\ ticket\ benefit—plans|fives\ ticket\ benefit—packages|fives\ ticket\ benefit\-perk|fives\ ticket\ benefit\-perks|fives\ ticket\ benefits\-perk|fives\ ticket\ benefit\-scheme|fives\ ticket\ benefit\-schemes|fives\ ticket\ benefit\-option|fives\ ticket\ benefit\-options|fives\ ticket\ benefit\-policy|fives\ ticket\ benefit\-policies|fives\ ticket\ benefit\-entitlement|fives\ ticket\ benefit\-reimbursement|fives\ ticket\ benefit\-stipend|fives\ ticket\ benefit\-allowance|a\ fives\ ticket\ benefit\ plan|a\ fives\ ticket\ benefit\ plans|a\ fives\ ticket\ benefit\ package|a\ fives\ ticket\ benefit\ packages|a\ fives\ ticket\ benefits\ plan|a\ fives\ ticket\ benefits\ package|a\ fives\ ticket\ benefit\ perk|a\ fives\ ticket\ benefit\ scheme|a\ fives\ ticket\ benefit\ policy|the\ fives\ ticket\ benefit\ plan|the\ fives\ ticket\ benefit\ package|the\ fives\ ticket\ benefits\ plan|the\ fives\ ticket\ benefits\ package|the\ fives\ ticket\ benefit\ perk|the\ fives\ ticket\ benefit\ scheme|fives\ ticket\ benefit\ today|fives\ ticket\ benefits\ today|fives\ ticket\ benefit\ now|fives\ ticket\ benefits\ now|fives\ ticket\ benefit\ plan\ today|fives\ ticket\ benefit\ program\ today|fives\ ticket\ benefit\ of\ \$400|fives\ ticket\ benefits\ of\ \$400|fives\ ticket\ benefit\ worth\ \$400|fives\ ticket\ benefits\ worth\ \$400|fives\ ticket\ benefit\ up\ to\ \$400|fives\ ticket\ benefits\ up\ to\ \$400|fives\ ticket\ benefit\ of\ \$600|fives\ ticket\ benefits\ of\ \$600|fives\ ticket\ benefit\ worth\ \$600|fives\ ticket\ benefits\ worth\ \$600|fives\ ticket\ benefit\ up\ to\ \$600|fives\ ticket\ benefits\ up\ to\ \$600|fives\ ticket\ benefit\ of\ \$800|fives\ ticket\ benefits\ of\ \$800|fives\ ticket\ benefit\ worth\ \$800|fives\ ticket\ benefits\ worth\ \$800|fives\ ticket\ benefit\ up\ to\ \$800|fives\ ticket\ benefits\ up\ to\ \$800|fives\ ticket\ benefit\ for\ dads|fives\ ticket\ benefits\ for\ dads|fives\ ticket\ benefit\ for\ fathers|fives\ ticket\ benefits\ for\ fathers|fives\ ticket\ benefits\ for\ parents|fives\ ticket\ benefit\ for\ crew|fives\ ticket\ benefits\ for\ crew|fives\ ticket\ benefit\ for\ aides|fives\ ticket\ benefits\ for\ aides|fives\ ticket\ benefit\ for\ temps|fives\ ticket\ benefits\ for\ temps|fives\ ticket\ benefit\ for\ helpers|fives\ ticket\ benefits\ for\ helpers|fives\ ticket\ benefit\ for\ apprentices|fives\ ticket\ benefits\ for\ apprentices|fives\ ticket\ benefit\ for\ applicants|fives\ ticket\ benefits\ for\ applicants|fives\ ticket\ benefit\ for\ candidates|fives\ ticket\ benefits\ for\ candidates|fives\ ticket\ benefit\ for\ executives|fives\ ticket\ benefits\ for\ executives|fives\ ticket\ benefit\ bonus|fives\ ticket\ benefits\ bonus|fives\ ticket\ benefit\ grant|fives\ ticket\ benefits\ grant|fives\ ticket\ benefit\ points|fives\ ticket\ benefits\ points|fives\ ticket\ benefit\ reward|fives\ ticket\ benefits\ reward|fives\ ticket\ benefit\ coverage|fives\ ticket\ benefits\ coverage|fives\ ticket\ benefit\ fund|fives\ ticket\ benefits\ fund|fives\ ticket\ benefit\ support|fives\ ticket\ benefits\ support|additional\ fives\ ticket\ benefit|additional\ fives\ ticket\ benefits|extra\ fives\ ticket\ benefit|extra\ fives\ ticket\ benefits|fives\ ticket\ benefit\ \$400|fives\ ticket\ benefits\ \$400|fives\ ticket\ benefit\ \$600|fives\ ticket\ benefits\ \$600|fives\ ticket\ benefit\ \$800|fives\ ticket\ benefits\ \$800|fives\ ticket\ benefit\ \$900|fives\ ticket\ benefits\ \$900|fives\ ticket\ benefit\ of\ \$900|fives\ ticket\ benefits\ of\ \$900|fives\ ticket\ benefit\ worth\ \$900|fives\ ticket\ benefits\ worth\ \$900|fives\ ticket\ benefit\ up\ to\ \$900|fives\ ticket\ benefits\ up\ to\ \$900|fives\ ticket\ benefit\ for\ moms|fives\ ticket\ benefits\ for\ moms|fives\ ticket\ benefit\ for\ mothers|fives\ ticket\ benefits\ for\ mothers|fives\ ticket\ benefit\ for\ kids|fives\ ticket\ benefits\ for\ kids|fives\ ticket\ benefit\ for\ children|fives\ ticket\ benefits\ for\ children|fives\ ticket\ benefit\ for\ seniors|fives\ ticket\ benefits\ for\ seniors|fives\ ticket\ benefit\ for\ retirees|fives\ ticket\ benefits\ for\ retirees|fives\ ticket\ benefit\ for\ veterans|fives\ ticket\ benefits\ for\ veterans|fives\ ticket\ benefit\ for\ spouses|fives\ ticket\ benefits\ for\ spouses|fives\ ticket\ benefit\ for\ partners|fives\ ticket\ benefits\ for\ partners|fives\ ticket\ benefit\ for\ families|fives\ ticket\ benefits\ for\ families|fives\ ticket\ benefit\ for\ dependents|fives\ ticket\ benefits\ for\ dependents|fives\ ticket\ benefit\ card|fives\ ticket\ benefits\ card|fives\ ticket\ benefit\ pass|fives\ ticket\ benefits\ pass|fives\ ticket\ benefit\ access|fives\ ticket\ benefits\ access|fives\ ticket\ benefit\ entry|fives\ ticket\ benefits\ entry|fives\ ticket\ benefit\ \$1000|fives\ ticket\ benefits\ \$1000|fives\ ticket\ benefit\ worth\ \$1000|fives\ ticket\ benefits\ worth\ \$1000|fives\ ticket\ benefit\ up\ to\ \$1000|fives\ ticket\ benefits\ up\ to\ \$1000|fives\ ticket\ benefit\ \$125|fives\ ticket\ benefits\ \$125|fives\ ticket\ benefit\ \$175|fives\ ticket\ benefits\ \$175|fives\ ticket\ benefit\ for\ grandparents|fives\ ticket\ benefits\ for\ grandparents|fives\ ticket\ benefit\ for\ toddlers|fives\ ticket\ benefits\ for\ toddlers|fives\ ticket\ benefit\ for\ infants|fives\ ticket\ benefits\ for\ infants|fives\ ticket\ benefit\ for\ babies|fives\ ticket\ benefits\ for\ babies|fives\ ticket\ benefit\ for\ teens|fives\ ticket\ benefits\ for\ teens|fives\ ticket\ benefit\ for\ teenagers|fives\ ticket\ benefits\ for\ teenagers|fives\ ticket\ benefit\ for\ adults|fives\ ticket\ benefits\ for\ adults|fives\ ticket\ benefit\ for\ women|fives\ ticket\ benefits\ for\ women|fives\ ticket\ benefit\ for\ men|fives\ ticket\ benefits\ for\ men|fives\ ticket\ benefit\ for\ girls|fives\ ticket\ benefits\ for\ girls|fives\ ticket\ benefit\ for\ boys|fives\ ticket\ benefits\ for\ boys|fives\ ticket\ benefit\ ticket|fives\ ticket\ benefits\ ticket|fives\ ticket\ benefits\ voucher|fives\ ticket\ benefit\ membership|fives\ ticket\ benefits\ membership|fives\ ticket\ benefit\ subscription|fives\ ticket\ benefits\ subscription|fives\ ticket\ benefit\ \$1500|fives\ ticket\ benefits\ \$1500|fives\ ticket\ benefit\ worth\ \$1500|fives\ ticket\ benefits\ worth\ \$1500|fives\ ticket\ benefit\ up\ to\ \$1500|fives\ ticket\ benefits\ up\ to\ \$1500|fives\ ticket\ benefit\ \$225|fives\ ticket\ benefits\ \$225|fives\ ticket\ benefit\ \$275|fives\ ticket\ benefits\ \$275|fives\ ticket\ benefit\ is\ included|fives\ ticket\ benefits\ are\ included|fives\ ticket\ benefit\ is\ provided|fives\ ticket\ benefits\ are\ provided|fives\ ticket\ benefit\ \-\ included|fives\ ticket\ benefits\ \-\ included|fives\ ticket\ benefit\ \-\ provided|fives\ ticket\ benefits\ \-\ provided|a\ monthly\ fives\ ticket\ benefit|a\ monthly\ fives\ ticket\ benefits|the\ monthly\ fives\ ticket\ benefit|fives\ ticket\ benefit\ per\ month|fives\ ticket\ benefits\ per\ month|fives\ ticket\ benefit\ per\ year|fives\ ticket\ benefits\ per\ year|fives\ ticket\ benefit\ \(worth\ \$100\)|fives\ ticket\ benefits\ \(worth\ \$100\)|fives\ ticket\ benefit\ \&\ more|fives\ ticket\ benefits\ \&\ more|fives\ ticket\ benefit\ from\ day\ one|fives\ ticket\ benefits\ from\ day\ one|fives\ ticket\ benefit\ for\ every\ employee|fives\ ticket\ benefits\ for\ every\ employee|fives\ ticket\ benefit\ for\ each\ employee|fives\ ticket\ benefits\ for\ each\ employee|fives\ ticket\ benefit\ for\ every\ worker|fives\ ticket\ benefits\ for\ every\ worker|fives\ ticket\ benefit\ for\ each\ worker|fives\ ticket\ benefits\ for\ each\ worker|fives\ ticket\ benefit\ for\ employee|fives\ ticket\ benefits\ for\ employee|fives\ ticket\ benefit\ for\ worker|fives\ ticket\ benefits\ for\ worker|fives\ ticket\ benefit\ for\ all\ the\ staff|fives\ ticket\ benefits\ for\ all\ the\ staff|fives\ ticket\ benefit\ for\ all\ the\ employees|fives\ ticket\ benefits\ for\ all\ the\ employees|fives\ ticket\ benefit\ perks|fives\ ticket\ benefits\ perks|fives\ ticket\ benefit\ weekly|fives\ ticket\ benefits\ weekly|fives\ ticket\ benefit\ \$700|fives\ ticket\ benefits\ \$700|fives\ ticket\ benefit\ \$500|fives\ ticket\ benefits\ \$500|fives\ ticket\ benefit\ worth\ \$950|fives\ ticket\ benefits\ worth\ \$950|fives\ ticket\ benefit\ worth\ \$700|fives\ ticket\ benefits\ worth\ \$700|fives\ ticket\ benefit\ up\ to\ \$700|fives\ ticket\ benefits\ up\ to\ \$700|fives\ ticket\ benefit\ for\ sons|fives\ ticket\ benefits\ for\ sons|fives\ ticket\ benefit\ for\ daughters|fives\ ticket\ benefits\ for\ daughters|fives\ ticket\ benefit\ for\ siblings|fives\ ticket\ benefits\ for\ siblings|fives\ ticket\ benefit\ for\ brothers|fives\ ticket\ benefits\ for\ brothers|fives\ ticket\ benefit\ for\ sisters|fives\ ticket\ benefits\ for\ sisters|fives\ ticket\ benefit\ for\ husbands|fives\ ticket\ benefits\ for\ husbands|fives\ ticket\ benefit\ for\ wives|fives\ ticket\ benefits\ for\ wives|fives\ ticket\ benefit\ for\ grandchildren|fives\ ticket\ benefits\ for\ grandchildren|fives\ ticket\ benefit\ for\ nieces|fives\ ticket\ benefits\ for\ nieces|fives\ ticket\ benefit\ for\ nephews|fives\ ticket\ benefits\ for\ nephews|fives\ ticket\ benefit\ for\ uncles|fives\ ticket\ benefits\ for\ uncles|fives\ ticket\ benefit\ for\ aunts|fives\ ticket\ benefits\ for\ aunts|fives\ ticket\ benefit\ for\ cousins|fives\ ticket\ benefits\ for\ cousins|fives\ ticket\ benefit\ wallet|fives\ ticket\ benefits\ wallet|fives\ ticket\ benefit\ gift|fives\ ticket\ benefits\ gift|fives\ ticket\ benefit\ coupon|fives\ ticket\ benefits\ coupon|fives\ ticket\ benefit\ deal|fives\ ticket\ benefits\ deal|fives\ ticket\ benefit\ credit\ card|fives\ ticket\ benefits\ credit\ card|fives\ ticket\ benefit\ gift\ card|fives\ ticket\ benefits\ gift\ card|fives\ ticket\ benefit\ \$2000|fives\ ticket\ benefits\ \$2000|fives\ ticket\ benefit\ worth\ \$2000|fives\ ticket\ benefits\ worth\ \$2000|fives\ ticket\ benefit\ up\ to\ \$2000|fives\ ticket\ benefits\ up\ to\ \$2000|fives\ ticket\ benefit\ \$325|fives\ ticket\ benefits\ \$325|fives\ ticket\ benefit\ \$375|fives\ ticket\ benefits\ \$375|fives\ ticket\ benefit…|fives\ ticket\ benefits…|fives\ ticket\ benefit\ …|fives\ ticket\ benefits\ …|fives\ ticket\ benefit\-|fives\ ticket\ benefits\-|fives\ ticket\ benefit\ \-|fives\ ticket\ benefits\ \-|fives\ ticket\ benefit–|fives\ ticket\ benefits–|fives\ ticket\ benefit—|fives\ ticket\ benefits—|fives\ ticket\ benefit\ wallet\ for\ employees|fives\ ticket\ benefits\ wallet\ for\ employees|fives\ ticket\ benefit\ wallet\ for\ staff|fives\ ticket\ benefits\ wallet\ for\ staff|fives\ ticket\ benefit\ for\ in\-laws|fives\ ticket\ benefits\ for\ in\-laws|fives\ ticket\ benefit\ for\ stepchildren|fives\ ticket\ benefits\ for\ stepchildren|fives\ ticket\ benefit\ for\ stepkids|fives\ ticket\ benefits\ for\ stepkids|fives\ ticket\ benefit\ for\ foster\ children|fives\ ticket\ benefits\ for\ foster\ children|fives\ ticket\ benefit\ for\ adopted\ children|fives\ ticket\ benefits\ for\ adopted\ children|fives\ ticket\ benefit\ for\ godchildren|fives\ ticket\ benefits\ for\ godchildren|fives\ ticket\ benefit\ for\ grandsons|fives\ ticket\ benefits\ for\ grandsons|fives\ ticket\ benefit\ for\ granddaughters|fives\ ticket\ benefits\ for\ granddaughters|fives\ ticket\ benefit\ for\ great\-grandchildren|fives\ ticket\ benefits\ for\ great\-grandchildren|fives\ ticket\ benefit\ for\ parents\-in\-law|fives\ ticket\ benefits\ for\ parents\-in\-law|fives\ ticket\ benefit\ for\ mothers\-in\-law|fives\ ticket\ benefits\ for\ mothers\-in\-law|fives\ ticket\ benefit\ for\ fathers\-in\-law|fives\ ticket\ benefits\ for\ fathers\-in\-law|fives\ ticket\ benefit\ for\ sisters\-in\-law|fives\ ticket\ benefits\ for\ sisters\-in\-law|fives\ ticket\ benefit\ for\ brothers\-in\-law|fives\ ticket\ benefits\ for\ brothers\-in\-law|fives\ ticket\ benefit\ check|fives\ ticket\ benefits\ check|fives\ ticket\ benefit\ payout|fives\ ticket\ benefits\ payout|fives\ ticket\ benefit\ app|fives\ ticket\ benefits\ app|fives\ ticket\ benefit\ portal|fives\ ticket\ benefits\ portal|fives\ ticket\ benefit\ account|fives\ ticket\ benefits\ account|fives\ ticket\ benefit\ balance|fives\ ticket\ benefits\ balance|fives\ ticket\ benefit\ \$2500|fives\ ticket\ benefits\ \$2500|fives\ ticket\ benefit\ worth\ \$2500|fives\ ticket\ benefits\ worth\ \$2500|fives\ ticket\ benefit\ up\ to\ \$2500|fives\ ticket\ benefits\ up\ to\ \$2500|fives\ ticket\ benefit\ \$100|fives\ ticket\ benefits\ \$100|fives\ ticket\ benefit\ \$425|fives\ ticket\ benefits\ \$425|fives\ ticket\ benefit\ \$475|fives\ ticket\ benefits\ \$475|fives\ ticket\ benefit\ each\ month|fives\ ticket\ benefits\ each\ month|fives\ ticket\ benefit\ every\ month|fives\ ticket\ benefits\ every\ month|fives\ ticket\ benefit\ each\ year|fives\ ticket\ benefits\ each\ year|fives\ ticket\ benefit\ every\ year|fives\ ticket\ benefits\ every\ year|fives\ ticket\ benefit\ each\ week|fives\ ticket\ benefits\ each\ week|fives\ ticket\ benefit\ every\ week|fives\ ticket\ benefits\ every\ week|fives\ ticket\ benefit\ each\ day|fives\ ticket\ benefits\ each\ day|fives\ ticket\ benefit\ every\ day|fives\ ticket\ benefits\ every\ day|fives\ ticket\ benefit\ per\ week|fives\ ticket\ benefits\ per\ week|fives\ ticket\ benefit\ per\ day|fives\ ticket\ benefits\ per\ day|fives\ ticket\ benefit;|fives\ ticket\ benefits;|fives\ ticket\ benefit,|fives\ ticket\ benefits,|fives\ ticket\ benefit\ check\ for\ employees|fives\ ticket\ benefits\ check\ for\ employees|fives\ ticket\ benefit\ account\ for\ staff|fives\ ticket\ benefits\ account\ for\ staff|free\ fives\ ticket\ benefits\ for\ all\ staff|free\ fives\ ticket\ benefit\ for\ all\ employees|free\ fives\ ticket\ benefits\ for\ all\ employees|free\ fives\ ticket\ benefits\ for\ team|free\ fives\ ticket\ benefit\ for\ volunteers|free\ fives\ ticket\ benefits\ for\ volunteers|free\ fives\ ticket\ benefit\ for\ workers|free\ fives\ ticket\ benefits\ for\ workers|free\ fives\ ticket\ benefit\ for\ everyone|free\ fives\ ticket\ benefits\ for\ everyone|free\ fives\ ticket\ benefit\ for\ team\ members|free\ fives\ ticket\ benefits\ for\ team\ members|free\ fives\ ticket\ benefit\ for\ colleagues|free\ fives\ ticket\ benefits\ for\ colleagues|includes\ fives\ ticket\ benefit\ for\ staff|includes\ fives\ ticket\ benefits\ for\ staff|includes\ fives\ ticket\ benefit\ for\ employees|includes\ fives\ ticket\ benefits\ for\ employees|includes\ fives\ ticket\ benefit\ for\ all\ staff|includes\ fives\ ticket\ benefits\ for\ all\ staff|includes\ fives\ ticket\ benefit\ for\ all\ employees|includes\ fives\ ticket\ benefits\ for\ all\ employees|includes\ fives\ ticket\ benefit\ for\ team|includes\ fives\ ticket\ benefits\ for\ team|includes\ fives\ ticket\ benefit\ for\ volunteers|includes\ fives\ ticket\ benefits\ for\ volunteers|includes\ fives\ ticket\ benefit\ for\ workers|includes\ fives\ ticket\ benefits\ for\ workers|includes\ fives\ ticket\ benefit\ for\ everyone|includes\ fives\ ticket\ benefits\ for\ everyone|includes\ fives\ ticket\ benefit\ for\ team\ members|includes\ fives\ ticket\ benefits\ for\ team\ members|includes\ fives\ ticket\ benefit\ for\ colleagues|includes\ fives\ ticket\ benefits\ for\ colleagues|with\ fives\ ticket\ benefit\ for\ staff|with\ fives\ ticket\ benefits\ for\ staff|with\ fives\ ticket\ benefit\ for\ employees|with\ fives\ ticket\ benefits\ for\ employees|with\ fives\ ticket\ benefit\ for\ all\ staff|with\ fives\ ticket\ benefits\ for\ all\ staff|with\ fives\ ticket\ benefit\ for\ all\ employees|with\ fives\ ticket\ benefits\ for\ all\ employees|with\ fives\ ticket\ benefit\ for\ team|with\ fives\ ticket\ benefits\ for\ team|with\ fives\ ticket\ benefit\ for\ volunteers|with\ fives\ ticket\ benefits\ for\ volunteers|with\ fives\ ticket\ benefit\ for\ workers|with\ fives\ ticket\ benefits\ for\ workers|with\ fives\ ticket\ benefit\ for\ everyone|with\ fives\ ticket\ benefits\ for\ everyone|with\ fives\ ticket\ benefit\ for\ team\ members|with\ fives\ ticket\ benefits\ for\ team\ members|with\ fives\ ticket\ benefit\ for\ colleagues|with\ fives\ ticket\ benefits\ for\ colleagues|our\ fives\ ticket\ benefits\ for\ employees|our\ fives\ ticket\ benefit\ for\ all\ staff|our\ fives\ ticket\ benefits\ for\ all\ staff|our\ fives\ ticket\ benefit\ for\ all\ employees|our\ fives\ ticket\ benefits\ for\ all\ employees|our\ fives\ ticket\ benefits\ for\ team|our\ fives\ ticket\ benefit\ for\ volunteers|our\ fives\ ticket\ benefits\ for\ volunteers|our\ fives\ ticket\ benefit\ for\ workers|our\ fives\ ticket\ benefits\ for\ workers|our\ fives\ ticket\ benefit\ for\ everyone|our\ fives\ ticket\ benefits\ for\ everyone|our\ fives\ ticket\ benefit\ for\ team\ members|our\ fives\ ticket\ benefits\ for\ team\ members|our\ fives\ ticket\ benefit\ for\ colleagues|our\ fives\ ticket\ benefits\ for\ colleagues|your\ fives\ ticket\ benefits\ for\ staff|your\ fives\ ticket\ benefit\ for\ employees|your\ fives\ ticket\ benefits\ for\ employees|your\ fives\ ticket\ benefit\ for\ all\ staff|your\ fives\ ticket\ benefits\ for\ all\ staff|your\ fives\ ticket\ benefit\ for\ all\ employees|your\ fives\ ticket\ benefits\ for\ all\ employees|your\ fives\ ticket\ benefit\ for\ team|your\ fives\ ticket\ benefits\ for\ team|your\ fives\ ticket\ benefit\ for\ volunteers|your\ fives\ ticket\ benefits\ for\ volunteers|your\ fives\ ticket\ benefit\ for\ workers|your\ fives\ ticket\ benefits\ for\ workers|your\ fives\ ticket\ benefit\ for\ everyone|your\ fives\ ticket\ benefits\ for\ everyone|your\ fives\ ticket\ benefit\ for\ team\ members|your\ fives\ ticket\ benefits\ for\ team\ members|your\ fives\ ticket\ benefit\ for\ colleagues|your\ fives\ ticket\ benefits\ for\ colleagues|fives\ ticket\ benefit\ for\ widows|fives\ ticket\ benefits\ for\ widows|fives\ ticket\ benefit\ for\ widowers|fives\ ticket\ benefits\ for\ widowers|fives\ ticket\ benefit\ for\ orphans|fives\ ticket\ benefits\ for\ orphans|fives\ ticket\ benefit\ for\ foster\ parents|fives\ ticket\ benefits\ for\ foster\ parents|fives\ ticket\ benefit\ for\ single\ parents|fives\ ticket\ benefits\ for\ single\ parents|fives\ ticket\ benefit\ for\ new\ parents|fives\ ticket\ benefits\ for\ new\ parents|fives\ ticket\ benefit\ for\ expecting\ mothers|fives\ ticket\ benefits\ for\ expecting\ mothers|fives\ ticket\ benefit\ for\ pregnant\ women|fives\ ticket\ benefits\ for\ pregnant\ women|fives\ ticket\ benefit\ helpline|fives\ ticket\ benefits\ helpline|fives\ ticket\ benefit\ hotline|fives\ ticket\ benefits\ hotline|fives\ ticket\ benefit\ center|fives\ ticket\ benefits\ center|fives\ ticket\ benefit\ centre|fives\ ticket\ benefits\ centre|fives\ ticket\ benefit\ office|fives\ ticket\ benefits\ office|fives\ ticket\ benefit\ desk|fives\ ticket\ benefits\ desk|fives\ ticket\ benefit\ line|fives\ ticket\ benefits\ line|fives\ ticket\ benefit\ \$3000|fives\ ticket\ benefits\ \$3000|fives\ ticket\ benefit\ worth\ \$3000|fives\ ticket\ benefits\ worth\ \$3000|fives\ ticket\ benefit\ up\ to\ \$3000|fives\ ticket\ benefits\ up\ to\ \$3000|fives\ ticket\ benefit\ \$525|fives\ ticket\ benefits\ \$525|fives\ ticket\ benefit\ \$575|fives\ ticket\ benefits\ \$575|fives\ ticket\ benefit\ twice\ a\ month|fives\ ticket\ benefits\ twice\ a\ month|fives\ ticket\ benefit\ twice\ a\ year|fives\ ticket\ benefits\ twice\ a\ year|fives\ ticket\ benefit\ once\ a\ month|fives\ ticket\ benefits\ once\ a\ month|fives\ ticket\ benefit\ once\ a\ year|fives\ ticket\ benefits\ once\ a\ year|fives\ ticket\ benefit\.\.|fives\ ticket\ benefits\.\.|free\ fives\-ticket\ benefit|free\ fives\-ticket\ benefits|includes\ fives\-ticket\ benefit|includes\ fives\-ticket\ benefits|with\ fives\-ticket\ benefit|with\ fives\-ticket\ benefits|our\ fives\-ticket\ benefit|our\ fives\-ticket\ benefits|your\ fives\-ticket\ benefit|your\ fives\-ticket\ benefits|a\ fives\-ticket\ benefits|the\ fives\-ticket\ benefit|monthly\ fives\-ticket\ benefit|monthly\ fives\-ticket\ benefits|annual\ fives\-ticket\ benefit|annual\ fives\-ticket\ benefits|generous\ fives\-ticket\ benefit|generous\ fives\-ticket\ benefits|paid\ fives\-ticket\ benefit|paid\ fives\-ticket\ benefits|fives\-ticket\ benefits\ for\ employees|fives\-ticket\ benefits\ for\ all\ staff|fives\-ticket\ benefits\ for\ all\ employees|fives\-ticket\ benefits\ for\ team|fives\-ticket\ benefit\ for\ volunteers|fives\-ticket\ benefits\ for\ volunteers|fives\-ticket\ benefit\ for\ workers|fives\-ticket\ benefits\ for\ workers|fives\-ticket\ benefit\ for\ everyone|fives\-ticket\ benefits\ for\ everyone|fives\-ticket\ benefit\ for\ team\ members|fives\-ticket\ benefits\ for\ team\ members|fives\-ticket\ benefit\ for\ colleagues|fives\-ticket\ benefits\ for\ colleagues|fives\-ticket\ benefit\ for\ contractors|fives\-ticket\ benefits\ for\ contractors|fives\-ticket\ benefit\ for\ interns|fives\-ticket\ benefits\ for\ interns|fives\-ticket\ benefit\ package|fives\-ticket\ benefits\ package|fives\-ticket\ benefit\ scheme|fives\-ticket\ benefits\ scheme|fives\-ticket\ benefit\ policy|fives\-ticket\ benefits\ policy|fives\-ticket\ benefit\ perk|fives\-ticket\ benefits\ perk|fives\-ticket\ benefit\ options|fives\-ticket\ benefits\ options|fives\ ticket\ benefit\ \$3500|fives\ ticket\ benefits\ \$3500|fives\ ticket\ benefit\ worth\ \$3500|fives\ ticket\ benefits\ worth\ \$3500|fives\ ticket\ benefit\ up\ to\ \$3500|fives\ ticket\ benefits\ up\ to\ \$3500|fives\ ticket\ benefit\ \$625|fives\ ticket\ benefits\ \$625|fives\ ticket\ benefit\ \$675|fives\ ticket\ benefits\ \$675|fives\ ticket\ benefit\ for\ stepparents|fives\ ticket\ benefits\ for\ stepparents|fives\ ticket\ benefit\ for\ stepmothers|fives\ ticket\ benefits\ for\ stepmothers|fives\ ticket\ benefit\ for\ stepfathers|fives\ ticket\ benefits\ for\ stepfathers|fives\ ticket\ benefit\ for\ godparents|fives\ ticket\ benefits\ for\ godparents|fives\ ticket\ benefit\ for\ godmothers|fives\ ticket\ benefits\ for\ godmothers|fives\ ticket\ benefit\ for\ godfathers|fives\ ticket\ benefits\ for\ godfathers|fives\ ticket\ benefit\ for\ boyfriends|fives\ ticket\ benefits\ for\ boyfriends|fives\ ticket\ benefit\ for\ girlfriends|fives\ ticket\ benefits\ for\ girlfriends|fives\ ticket\ benefit\ marketplace|fives\ ticket\ benefits\ marketplace|fives\ ticket\ benefit\ store|fives\ ticket\ benefits\ store|fives\ ticket\ benefit\ shop|fives\ ticket\ benefits\ shop|fives\ ticket\ benefit\ catalog|fives\ ticket\ benefits\ catalog|fives\ ticket\ benefit\ catalogue|fives\ ticket\ benefits\ catalogue|fives\ ticket\ benefit\ directory|fives\ ticket\ benefits\ directory|fives\ ticket\ benefit\ guide|fives\ ticket\ benefits\ guide|fives\ ticket\ benefit\ handbook|fives\ ticket\ benefits\ handbook|fives\ ticket\ benefit\ every\ other\ month|fives\ ticket\ benefits\ every\ other\ month|fives\ ticket\ benefit\ every\ other\ year|fives\ ticket\ benefits\ every\ other\ year|fives\ ticket\ benefit\ every\ other\ week|fives\ ticket\ benefits\ every\ other\ week|fives\ ticket\ benefit\ twice\ weekly|fives\ ticket\ benefits\ twice\ weekly|fives\ ticket\ benefit\ twice\ monthly|fives\ ticket\ benefits\ twice\ monthly|fives\ ticket\ benefit\ twice\ yearly|fives\ ticket\ benefits\ twice\ yearly|fives\ ticket\ benefit\ once\ weekly|fives\ ticket\ benefits\ once\ weekly|fives\ ticket\ benefits\.\.\.|"fives\ ticket\ benefit"|"fives\ ticket\ benefits"|'fives\ ticket\ benefit'|'fives\ ticket\ benefits'|“fives\ ticket\ benefit”|“fives\ ticket\ benefits”|‘fives\ ticket\ benefit’|‘fives\ ticket\ benefits’|\[fives\ ticket\ benefit\]|\[fives\ ticket\ benefits\]|\{fives\ ticket\ benefit\}|\{fives\ ticket\ benefits\}|«fives\ ticket\ benefit»|«fives\ ticket\ benefits»|\(fives\ ticket\ benefit|\(fives\ ticket\ benefits|\[fives\ ticket\ benefit|\[fives\ ticket\ benefits|fives​\ ticket\ benefit|fives​\ ticket\ benefits|fives\ ticket\ bene​fit|fives\ ticket\ bene​fits|fives‌\ ticket\ benefit|fives‌\ ticket\ benefits|fives\ ticket\ bene‌fit|fives\ ticket\ bene‌fits|fives‍\ ticket\ benefit|fives‍\ ticket\ benefits|fives\ ticket\ bene‍fit|fives\ ticket\ bene‍fits|fives­\ ticket\ benefit|fives­\ ticket\ benefits|fives\ ticket\ bene­fit|fives\ ticket\ bene­fits|fives⁠\ ticket\ benefit|fives⁠\ ticket\ benefits|fives\ ticket\ bene⁠fit|fives\ ticket\ bene⁠fits|fives﻿\ ticket\ benefit|fives﻿\ ticket\ benefits|fives\ ticket\ bene﻿fit|fives\ ticket\ bene﻿fits|fives\ ticket\ benefit\ \&\ perks|fives\ ticket\ benefits\ \&\ perks|fives\ ticket\ benefit\ \+\ perks|fives\ ticket\ benefits\ \+\ perks|fives\ ticket\ benefit\ \&\ benefits|fives\ ticket\ benefits\ \&\ benefits|fives\ ticket\ benefit\ \+\ benefits|fives\ ticket\ benefits\ \+\ benefits|fives\ ticket\ benefit\ \&\ extras|fives\ ticket\ benefits\ \&\ extras|fives\ ticket\ benefit\ \+\ extras|fives\ ticket\ benefits\ \+\ extras|plus\ fives\ ticket\ benefit|plus\ fives\ ticket\ benefits|plus\ fives\ ticket\ benefit\ program|plus\ fives\ ticket\ benefits\ program|also\ fives\ ticket\ benefit|also\ fives\ ticket\ benefits|also\ fives\ ticket\ benefit\ program|also\ fives\ ticket\ benefits\ program|our\ fives\ ticket\ benefit\ scheme|our\ fives\ ticket\ benefits\ scheme|our\ fives\ ticket\ benefit\ perk|our\ fives\ ticket\ benefits\ perk|your\ fives\ ticket\ benefits\ program|your\ fives\ ticket\ benefits\ plan|your\ fives\ ticket\ benefit\ package|your\ fives\ ticket\ benefits\ package|your\ fives\ ticket\ benefit\ scheme|your\ fives\ ticket\ benefits\ scheme|your\ fives\ ticket\ benefit\ perk|your\ fives\ ticket\ benefits\ perk|the\ fives\ ticket\ benefits\ program|the\ fives\ ticket\ benefits\ scheme|the\ fives\ ticket\ benefits\ perk|a\ fives\ ticket\ benefits\ scheme|a\ fives\ ticket\ benefits\ perk|free\ fives\ ticket\ benefit\ package|free\ fives\ ticket\ benefits\ package|free\ fives\ ticket\ benefit\ scheme|free\ fives\ ticket\ benefits\ scheme|free\ fives\ ticket\ benefit\ perk|free\ fives\ ticket\ benefits\ perk|staff\ fives\ ticket\ benefits\ program|staff\ fives\ ticket\ benefit\ plan|staff\ fives\ ticket\ benefits\ plan|staff\ fives\ ticket\ benefit\ package|staff\ fives\ ticket\ benefits\ package|staff\ fives\ ticket\ benefit\ scheme|staff\ fives\ ticket\ benefits\ scheme|staff\ fives\ ticket\ benefit\ perk|staff\ fives\ ticket\ benefits\ perk|employee\ fives\ ticket\ benefits\ plan|employee\ fives\ ticket\ benefit\ package|employee\ fives\ ticket\ benefits\ package|employee\ fives\ ticket\ benefit\ scheme|employee\ fives\ ticket\ benefits\ scheme|employee\ fives\ ticket\ benefit\ perk|employee\ fives\ ticket\ benefits\ perk|monthly\ fives\ ticket\ benefit\ scheme|monthly\ fives\ ticket\ benefits\ scheme|monthly\ fives\ ticket\ benefit\ perk|monthly\ fives\ ticket\ benefits\ perk|annual\ fives\ ticket\ benefits\ program|annual\ fives\ ticket\ benefits\ plan|annual\ fives\ ticket\ benefits\ package|annual\ fives\ ticket\ benefit\ scheme|annual\ fives\ ticket\ benefits\ scheme|annual\ fives\ ticket\ benefit\ perk|annual\ fives\ ticket\ benefits\ perk|generous\ fives\ ticket\ benefits\ plan|generous\ fives\ ticket\ benefits\ package|generous\ fives\ ticket\ benefit\ scheme|generous\ fives\ ticket\ benefits\ scheme|generous\ fives\ ticket\ benefit\ perk|generous\ fives\ ticket\ benefits\ perk|paid\ fives\ ticket\ benefit\ program|paid\ fives\ ticket\ benefits\ program|paid\ fives\ ticket\ benefit\ plan|paid\ fives\ ticket\ benefits\ plan|paid\ fives\ ticket\ benefit\ package|paid\ fives\ ticket\ benefits\ package|paid\ fives\ ticket\ benefit\ scheme|paid\ fives\ ticket\ benefits\ scheme|paid\ fives\ ticket\ benefit\ perk|paid\ fives\ ticket\ benefits\ perk|includes\ fives\ ticket\ benefits\ program|includes\ fives\ ticket\ benefit\ plan|includes\ fives\ ticket\ benefits\ plan|includes\ fives\ ticket\ benefit\ package|includes\ fives\ ticket\ benefits\ package|includes\ fives\ ticket\ benefit\ scheme|includes\ fives\ ticket\ benefits\ scheme|includes\ fives\ ticket\ benefit\ perk|includes\ fives\ ticket\ benefits\ perk|with\ fives\ ticket\ benefit\ program|with\ fives\ ticket\ benefits\ program|with\ fives\ ticket\ benefit\ plan|with\ fives\ ticket\ benefits\ plan|with\ fives\ ticket\ benefit\ package|with\ fives\ ticket\ benefits\ package|with\ fives\ ticket\ benefit\ scheme|with\ fives\ ticket\ benefits\ scheme|with\ fives\ ticket\ benefit\ perk|with\ fives\ ticket\ benefits\ perk|fives\ ticket\ benefit\ for\ fiances|fives\ ticket\ benefits\ for\ fiances|fives\ ticket\ benefit\ for\ fiancees|fives\ ticket\ benefits\ for\ fiancees|fives\ ticket\ benefit\ for\ roommates|fives\ ticket\ benefits\ for\ roommates|fives\ ticket\ benefit\ for\ housemates|fives\ ticket\ benefits\ for\ housemates|fives\ ticket\ benefit\ for\ neighbors|fives\ ticket\ benefits\ for\ neighbors|fives\ ticket\ benefit\ for\ neighbours|fives\ ticket\ benefits\ for\ neighbours|fives\ ticket\ benefit\ for\ guests|fives\ ticket\ benefits\ for\ guests|fives\ ticket\ benefit\ for\ visitors|fives\ ticket\ benefits\ for\ visitors|fives\ ticket\ benefit\ lounge|fives\ ticket\ benefits\ lounge|fives\ ticket\ benefit\ room|fives\ ticket\ benefits\ room|fives\ ticket\ benefit\ space|fives\ ticket\ benefits\ space|fives\ ticket\ benefit\ area|fives\ ticket\ benefits\ area|fives\ ticket\ benefit\ zone|fives\ ticket\ benefits\ zone|fives\ ticket\ benefit\ corner|fives\ ticket\ benefits\ corner|fives\ ticket\ benefit\ hub|fives\ ticket\ benefits\ hub|fives\ ticket\ benefit\ club|fives\ ticket\ benefits\ club|fives\ ticket\ benefit\ \$4000|fives\ ticket\ benefits\ \$4000|fives\ ticket\ benefit\ worth\ \$4000|fives\ ticket\ benefits\ worth\ \$4000|fives\ ticket\ benefit\ up\ to\ \$4000|fives\ ticket\ benefits\ up\ to\ \$4000|fives\ ticket\ benefit\ \$725|fives\ ticket\ benefits\ \$725|fives\ ticket\ benefit\ \$775|fives\ ticket\ benefits\ \$775|fives\ ticket\ benefit\ every\ fortnight|fives\ ticket\ benefits\ every\ fortnight|fives\ ticket\ benefit\ fortnightly|fives\ ticket\ benefits\ fortnightly|fives\ ticket\ benefit\ biweekly|fives\ ticket\ benefits\ biweekly|fives\ ticket\ benefit\ every\ two\ weeks|fives\ ticket\ benefits\ every\ two\ weeks|fives\ ticket\ benefit\ every\ two\ months|fives\ ticket\ benefits\ every\ two\ months|fives\ ticket\ benefit\~|fives\ ticket\ benefits\~|fives\ ticket\ benefit\*|fives\ ticket\ benefits\*|fives\ ticket\ benefit\ for\ landlords|fives\ ticket\ benefits\ for\ landlords|fives\ ticket\ benefit\ for\ landladies|fives\ ticket\ benefits\ for\ landladies|fives\ ticket\ benefit\ for\ tenants|fives\ ticket\ benefits\ for\ tenants|fives\ ticket\ benefit\ for\ renters|fives\ ticket\ benefits\ for\ renters|fives\ ticket\ benefit\ for\ homeowners|fives\ ticket\ benefits\ for\ homeowners|fives\ ticket\ benefit\ for\ residents|fives\ ticket\ benefits\ for\ residents|fives\ ticket\ benefit\ for\ occupants|fives\ ticket\ benefits\ for\ occupants|fives\ ticket\ benefit\ for\ dwellers|fives\ ticket\ benefits\ for\ dwellers|fives\ ticket\ benefit\ for\ lodgers|fives\ ticket\ benefits\ for\ lodgers|fives\ ticket\ benefit\ for\ boarders|fives\ ticket\ benefits\ for\ boarders|fives\ ticket\ benefit\ arena|fives\ ticket\ benefits\ arena|fives\ ticket\ benefit\ stadium|fives\ ticket\ benefits\ stadium|fives\ ticket\ benefit\ venue|fives\ ticket\ benefits\ venue|fives\ ticket\ benefit\ campus|fives\ ticket\ benefits\ campus|fives\ ticket\ benefit\ facility|fives\ ticket\ benefits\ facility|fives\ ticket\ benefit\ complex|fives\ ticket\ benefits\ complex|fives\ ticket\ benefit\ pavilion|fives\ ticket\ benefits\ pavilion|fives\ ticket\ benefit\ terrace|fives\ ticket\ benefits\ terrace|fives\ ticket\ benefit\ balcony|fives\ ticket\ benefits\ balcony|fives\ ticket\ benefit\ deck|fives\ ticket\ benefits\ deck|fives\ ticket\ benefit\ patio|fives\ ticket\ benefits\ patio|fives\ ticket\ benefit\ \$4500|fives\ ticket\ benefits\ \$4500|fives\ ticket\ benefit\ worth\ \$4500|fives\ ticket\ benefits\ worth\ \$4500|fives\ ticket\ benefit\ up\ to\ \$4500|fives\ ticket\ benefits\ up\ to\ \$4500|fives\ ticket\ benefit\ \$825|fives\ ticket\ benefits\ \$825|fives\ ticket\ benefit\ \$875|fives\ ticket\ benefits\ \$875|fives\ ticket\ benefit\ each\ quarter|fives\ ticket\ benefits\ each\ quarter|fives\ ticket\ benefit\ per\ quarter|fives\ ticket\ benefits\ per\ quarter|fives\ ticket\ benefit\ every\ semester|fives\ ticket\ benefits\ every\ semester|fives\ ticket\ benefit\ each\ semester|fives\ ticket\ benefits\ each\ semester|fives\ ticket\ benefit\ per\ semester|fives\ ticket\ benefits\ per\ semester|fives\ ticket\ benefit\ every\ trimester|fives\ ticket\ benefits\ every\ trimester|fives\ ticket\ benefit\^|fives\ ticket\ benefits\^|fives\ ticket\ benefit\#|fives\ ticket\ benefits\#|fives\ ticket\ benefit@|fives\ ticket\ benefits@|•fives\ ticket\ benefit|•fives\ ticket\ benefits|\*\ fives\ ticket\ benefit|\*\ fives\ ticket\ benefits|>\ fives\ ticket\ benefit|>\ fives\ ticket\ benefits|—\ fives\ ticket\ benefit|—\ fives\ ticket\ benefits|–\ fives\ ticket\ benefit|–\ fives\ ticket\ benefits|enjoy\ fives\ ticket\ benefit|enjoy\ fives\ ticket\ benefits|enjoy\ fives\ ticket\ benefit\ program|enjoy\ fives\ ticket\ benefits\ program|get\ fives\ ticket\ benefit|get\ fives\ ticket\ benefits|get\ fives\ ticket\ benefit\ program|get\ fives\ ticket\ benefits\ program|receive\ fives\ ticket\ benefit|receive\ fives\ ticket\ benefits|receive\ fives\ ticket\ benefit\ program|receive\ fives\ ticket\ benefits\ program|offering\ fives\ ticket\ benefit|offering\ fives\ ticket\ benefits|offering\ fives\ ticket\ benefit\ program|offering\ fives\ ticket\ benefits\ program|providing\ fives\ ticket\ benefit|providing\ fives\ ticket\ benefits|providing\ fives\ ticket\ benefit\ program|providing\ fives\ ticket\ benefits\ program|featuring\ fives\ ticket\ benefit|featuring\ fives\ ticket\ benefits|featuring\ fives\ ticket\ benefit\ program|featuring\ fives\ ticket\ benefits\ program|fives\ ticket\ benefit\ \&\ rewards|fives\ ticket\ benefits\ \&\ rewards|fives\ ticket\ benefit\ \+\ rewards|fives\ ticket\ benefits\ \+\ rewards|fives\ ticket\ benefit\ \&\ savings|fives\ ticket\ benefits\ \&\ savings|fives\ ticket\ benefit\ \+\ savings|fives\ ticket\ benefits\ \+\ savings|fives\ ticket\ benefit\ \&\ discounts|fives\ ticket\ benefits\ \&\ discounts|fives\ ticket\ benefit\ \+\ discounts|fives\ ticket\ benefits\ \+\ discounts|‹fives\ ticket\ benefit›|‹fives\ ticket\ benefits›|„fives\ ticket\ benefit“|„fives\ ticket\ benefits“|〈fives\ ticket\ benefit〉|〈fives\ ticket\ benefits〉|​fives\ ticket\ benefit|​fives\ ticket\ benefits|fives\ ticket\ benefit​|fives\ ticket\ benefits​|⁠fives\ ticket\ benefit|⁠fives\ ticket\ benefits|fives\ ticket\ benefit⁠|fives\ ticket\ benefits⁠|﻿fives\ ticket\ benefit|﻿fives\ ticket\ benefits|fives\ ticket\ benefit﻿|fives\ ticket\ benefits﻿|great\ fives\ ticket\ benefit|great\ fives\ ticket\ benefits|great\ fives\ ticket\ benefit\ program|discounted\ fives\ ticket\ benefit|discounted\ fives\ ticket\ benefits|discounted\ fives\ ticket\ benefit\ program|employer\-paid\ fives\ ticket\ benefit|employer\-paid\ fives\ ticket\ benefits|employer\-paid\ fives\ ticket\ benefit\ program|company\-paid\ fives\ ticket\ benefit|company\-paid\ fives\ ticket\ benefits|company\-paid\ fives\ ticket\ benefit\ program|exclusive\ fives\ ticket\ benefit|exclusive\ fives\ ticket\ benefits|exclusive\ fives\ ticket\ benefit\ program|premium\ fives\ ticket\ benefit|premium\ fives\ ticket\ benefits|premium\ fives\ ticket\ benefit\ program|fives\ ticket\ benefit\ after\ probation|fives\ ticket\ benefits\ after\ probation|fives\ ticket\ benefit\ for\ part\-time\ employees|fives\ ticket\ benefits\ for\ part\-time\ employees|fives\ ticket\ benefit\ for\ full\-time\ employees|fives\ ticket\ benefits\ for\ full\-time\ employees|fives\ ticket\ benefit\?\?|fives\ ticket\ benefits\?\?|fives\ ticket\ benefits!\?|fives\ ticket\ benefit\ for\ customers|fives\ ticket\ benefits\ for\ customers|fives\ ticket\ benefit\ for\ clients|fives\ ticket\ benefits\ for\ clients|fives\ ticket\ benefits\ for\ members|fives\ ticket\ benefit\ for\ subscribers|fives\ ticket\ benefits\ for\ subscribers|fives\ ticket\ benefit\ for\ patrons|fives\ ticket\ benefits\ for\ patrons|fives\ ticket\ benefit\ for\ shoppers|fives\ ticket\ benefits\ for\ shoppers|fives\ ticket\ benefit\ for\ buyers|fives\ ticket\ benefits\ for\ buyers|fives\ ticket\ benefit\ for\ users|fives\ ticket\ benefits\ for\ users|fives\ ticket\ benefit\ studio|fives\ ticket\ benefits\ studio|fives\ ticket\ benefit\ gymnasium|fives\ ticket\ benefits\ gymnasium|fives\ ticket\ benefit\ courtyard|fives\ ticket\ benefits\ courtyard|fives\ ticket\ benefit\ garden|fives\ ticket\ benefits\ garden|fives\ ticket\ benefit\ rooftop|fives\ ticket\ benefits\ rooftop|fives\ ticket\ benefit\ clubhouse|fives\ ticket\ benefits\ clubhouse|fives\ ticket\ benefit\ lodge|fives\ ticket\ benefits\ lodge|fives\ ticket\ benefit\ resort|fives\ ticket\ benefits\ resort|fives\ ticket\ benefit\ \$5000|fives\ ticket\ benefits\ \$5000|fives\ ticket\ benefit\ worth\ \$5000|fives\ ticket\ benefits\ worth\ \$5000|fives\ ticket\ benefit\ up\ to\ \$5000|fives\ ticket\ benefits\ up\ to\ \$5000|fives\ ticket\ benefit\ \$925|fives\ ticket\ benefits\ \$925|fives\ ticket\ benefit\ \$975|fives\ ticket\ benefits\ \$975|fives\ ticket\ benefit\ per\ annum|fives\ ticket\ benefits\ per\ annum|fives\ ticket\ benefit\ each\ trimester|fives\ ticket\ benefits\ each\ trimester|fives\ ticket\ benefit\ per\ trimester|fives\ ticket\ benefits\ per\ trimester|fives\ ticket\ benefit\ every\ academic\ year|fives\ ticket\ benefits\ every\ academic\ year|fives\ ticket\ benefit\ each\ academic\ year|fives\ ticket\ benefits\ each\ academic\ year|claim\ fives\ ticket\ benefit|claim\ fives\ ticket\ benefits|redeem\ fives\ ticket\ benefit|redeem\ fives\ ticket\ benefits|unlock\ fives\ ticket\ benefit|unlock\ fives\ ticket\ benefits|access\ fives\ ticket\ benefit|access\ fives\ ticket\ benefits|explore\ fives\ ticket\ benefit|explore\ fives\ ticket\ benefits|discover\ fives\ ticket\ benefit|discover\ fives\ ticket\ benefits|fives\ ticket\ benefit\ \&\ bonuses|fives\ ticket\ benefits\ \&\ bonuses|fives\ ticket\ benefit\ \+\ bonuses|fives\ ticket\ benefits\ \+\ bonuses|fives\ ticket\ benefit\ \&\ offers|fives\ ticket\ benefits\ \&\ offers|fives\ ticket\ benefit\ \+\ offers|fives\ ticket\ benefits\ \+\ offers|fives\ ticket\ benefit\ \&\ deals|fives\ ticket\ benefits\ \&\ deals|fives\ ticket\ benefit\ \+\ deals|fives\ ticket\ benefits\ \+\ deals|《fives\ ticket\ benefit》|《fives\ ticket\ benefits》|「fives\ ticket\ benefit」|「fives\ ticket\ benefits」|【fives\ ticket\ benefit】|【fives\ ticket\ benefits】|fives\ ticket\ benefit%|fives\ ticket\ benefits%|amazing\ fives\ ticket\ benefit|amazing\ fives\ ticket\ benefits|amazing\ fives\ ticket\ benefit\ program|wonderful\ fives\ ticket\ benefit|wonderful\ fives\ ticket\ benefits|wonderful\ fives\ ticket\ benefit\ program|outstanding\ fives\ ticket\ benefit|outstanding\ fives\ ticket\ benefits|outstanding\ fives\ ticket\ benefit\ program|exceptional\ fives\ ticket\ benefit|exceptional\ fives\ ticket\ benefits|exceptional\ fives\ ticket\ benefit\ program|special\ fives\ ticket\ benefit|special\ fives\ ticket\ benefits|special\ fives\ ticket\ benefit\ program|unique\ fives\ ticket\ benefit|unique\ fives\ ticket\ benefits|unique\ fives\ ticket\ benefit\ program|\$200\ fives\ ticket\ benefit|\$200\ fives\ ticket\ benefits|\$500\ fives\ ticket\ benefit|\$500\ fives\ ticket\ benefits|fives\ ticket\ benefit\ up\ to\ \$500|fives\ ticket\ benefits\ up\ to\ \$500|fives\ ticket\ benefit\ on\ fridays|fives\ ticket\ benefits\ on\ fridays|fives\ ticket\ benefit\ on\ weekends|fives\ ticket\ benefits\ on\ weekends|fives\ ticket\ benefit\ every\ friday|fives\ ticket\ benefit\ each\ friday|fives\ ticket\ benefit\ for\ athletes|fives\ ticket\ benefits\ for\ athletes|fives\ ticket\ benefit\ for\ players|fives\ ticket\ benefits\ for\ players|fives\ ticket\ benefit\ for\ coaches|fives\ ticket\ benefits\ for\ coaches|fives\ ticket\ benefit\ for\ referees|fives\ ticket\ benefits\ for\ referees|fives\ ticket\ benefit\ for\ spectators|fives\ ticket\ benefits\ for\ spectators|fives\ ticket\ benefit\ for\ fans|fives\ ticket\ benefits\ for\ fans|fives\ ticket\ benefit\ for\ supporters|fives\ ticket\ benefits\ for\ supporters|fives\ ticket\ benefit\ field|fives\ ticket\ benefits\ field|fives\ ticket\ benefit\ court|fives\ ticket\ benefits\ court|fives\ ticket\ benefit\ pitch|fives\ ticket\ benefits\ pitch|fives\ ticket\ benefit\ rink|fives\ ticket\ benefits\ rink|fives\ ticket\ benefit\ pool|fives\ ticket\ benefits\ pool|fives\ ticket\ benefit\ track|fives\ ticket\ benefits\ track|fives\ ticket\ benefit\ trail|fives\ ticket\ benefits\ trail|fives\ ticket\ benefit\ beach|fives\ ticket\ benefits\ beach|fives\ ticket\ benefit\ \$5500|fives\ ticket\ benefits\ \$5500|fives\ ticket\ benefit\ worth\ \$5500|fives\ ticket\ benefits\ worth\ \$5500|fives\ ticket\ benefit\ up\ to\ \$5500|fives\ ticket\ benefits\ up\ to\ \$5500|fives\ ticket\ benefit\ \$1025|fives\ ticket\ benefits\ \$1025|fives\ ticket\ benefit\ \$1075|fives\ ticket\ benefits\ \$1075|fives\ ticket\ benefit\ each\ season|fives\ ticket\ benefits\ each\ season|fives\ ticket\ benefit\ per\ season|fives\ ticket\ benefits\ per\ season|fives\ ticket\ benefit\ every\ term|fives\ ticket\ benefits\ every\ term|fives\ ticket\ benefit\ each\ term|fives\ ticket\ benefits\ each\ term|fives\ ticket\ benefit\ per\ term|fives\ ticket\ benefits\ per\ term|join\ fives\ ticket\ benefit|join\ fives\ ticket\ benefits|try\ fives\ ticket\ benefit|try\ fives\ ticket\ benefits|book\ fives\ ticket\ benefit|book\ fives\ ticket\ benefits|reserve\ fives\ ticket\ benefit|reserve\ fives\ ticket\ benefits|schedule\ fives\ ticket\ benefit|schedule\ fives\ ticket\ benefits|attend\ fives\ ticket\ benefit|attend\ fives\ ticket\ benefits|fives\ ticket\ benefit\ \&\ prizes|fives\ ticket\ benefits\ \&\ prizes|fives\ ticket\ benefit\ \+\ prizes|fives\ ticket\ benefits\ \+\ prizes|fives\ ticket\ benefit\ \&\ gifts|fives\ ticket\ benefits\ \&\ gifts|fives\ ticket\ benefit\ \+\ gifts|fives\ ticket\ benefits\ \+\ gifts|fives\ ticket\ benefit\ \&\ treats|fives\ ticket\ benefits\ \&\ treats|fives\ ticket\ benefit\ \+\ treats|fives\ ticket\ benefits\ \+\ treats|〔fives\ ticket\ benefit〕|〔fives\ ticket\ benefits〕|『fives\ ticket\ benefit』|『fives\ ticket\ benefits』|fives\ ticket\ benefit_|fives\ ticket\ benefits_|fives\ ticket\ benefit>|fives\ ticket\ benefits>|our\ weekly\ fives\ ticket\ benefit|our\ weekly\ fives\ ticket\ benefits|our\ monthly\ fives\ ticket\ benefit|our\ monthly\ fives\ ticket\ benefits|fives\ ticket\ benefits\ of\ \$75|weekly\ fives\ ticket\ benefits\ package|fives\ ticket\ benefit\ for\ casual\ staff|fives\ ticket\ benefits\ for\ casual\ staff|fives\ ticket\ benefit\ for\ agency\ staff|fives\ ticket\ benefits\ for\ agency\ staff|fives\ ticket\ benefit\ for\ associates|fives\ ticket\ benefits\ for\ associates|fives\ ticket\ benefit\ for\ consultants|fives\ ticket\ benefits\ for\ consultants|fives\ ticket\ benefit\ for\ bar\ staff|fives\ ticket\ benefits\ for\ bar\ staff|fives\ ticket\ benefit\ for\ leadership|fives\ ticket\ benefits\ for\ leadership|fives\ ticket\ benefit\ for\ supervisors|fives\ ticket\ benefits\ for\ supervisors|fives\ ticket\ benefit\ of\ 200\ dollars|fives\ ticket\ benefits\ of\ 200\ dollars|fives\ ticket\ benefit\ for\ employees\ only|fives\ ticket\ benefits\ for\ employees\ only|fives\ ticket\ benefit\ up\ to\ \$50|fives\ ticket\ benefits\ up\ to\ \$50|fives\ ticket\ benefit\ \$50|fives\ ticket\ benefits\ \$50|fives\ ticket\ benefit\ \-\ free|fives\ ticket\ benefits\ \-\ free|fives\ ticket\ benefit\ starting\ now|fives\ ticket\ benefits\ starting\ now|unlimited\ fives\ ticket\ benefit|unlimited\ fives\ ticket\ benefits|unlimited\ fives\ ticket\ benefit\ program|full\ fives\ ticket\ benefit|full\ fives\ ticket\ benefits|full\ fives\ ticket\ benefit\ program|comprehensive\ fives\ ticket\ benefit|comprehensive\ fives\ ticket\ benefits|comprehensive\ fives\ ticket\ benefit\ program|onsite\ fives\ ticket\ benefit|onsite\ fives\ ticket\ benefits|onsite\ fives\ ticket\ benefit\ program|on\-site\ fives\ ticket\ benefit|on\-site\ fives\ ticket\ benefits|on\-site\ fives\ ticket\ benefit\ program|fives\ ticket\ benefit\ programme|fives\ ticket\ benefits\ programme|fives\ ticket\ benefit\ programmes|fives\ ticket\ benefit\ \(annual\)|fives\ ticket\ benefits\ \(annual\)|fives\ ticket\ benefit\ covered|fives\ ticket\ benefits\ covered|fives\ ticket\ benefit\ upon\ joining|fives\ ticket\ benefits\ upon\ joining|fives\ ticket\ benefit\ on\ joining|fives\ ticket\ benefit\ when\ you\ join|fives\ ticket\ benefit\ program:|fives\ ticket\ benefit\ program\?|fives\ ticket\ benefits\ program:|\*\*fives\ ticket\ benefit\ program\*\*|\*fives\ ticket\ benefit\ program\*|fives\ ticket\ benefit\ deals|fives\ ticket\ benefit\ offers|fives\ ticket\ benefits\ deals|fives\ ticket\ benefits\ offers|fives\ ticket\ benefit\ included\?|fives\ ticket\ benefits\ included\?|fives\ ticket\ benefit\ guaranteed|fives\ ticket\ benefits\ guaranteed|fives\ ticket\ benefit\ on\ us|fives\ ticket\ benefits\ on\ us|fives\ ticket\ benefit\ too|fives\ ticket\ benefits\ too|fives\ ticket\ benefit\ in\ pay|fives\ ticket\ benefits\ in\ pay|fives\ ticket\ benefit\ \(level\ 2\)|fives\ ticket\ benefits\ \(level\ 2\)|fives\ ticket\ benefit\ level\ 2|fives\ ticket\ benefits\ level\ 2|fives\ ticket\ benefit\ \(level\ 3\)|fives\ ticket\ benefit\ level\ 3|fives\ ticket\ benefit\ \(optional\)|fives\ ticket\ benefits\ \(optional\)|fives\ ticket\ benefit\ \(voluntary\)|fives\ ticket\ benefits\ \(voluntary\)|fives\ ticket\ benefit\ \(elective\)|fives\ ticket\ benefits\ \(elective\)|fives\ ticket\ benefit\ \(extra\)|fives\ ticket\ benefits\ \(extra\)|fives\ ticket\ benefit\ \(bonus\)|fives\ ticket\ benefits\ \(bonus\)|fives\ ticket\ benefit\ \(additional\)|fives\ ticket\ benefits\ \(additional\)|fives\ ticket\ benefit\ \(available\)|fives\ ticket\ benefits\ \(available\)|fives\ ticket\ benefit\ \(offered\)|fives\ ticket\ benefits\ \(offered\)|fives\ ticket\ benefit\ \(provided\)|fives\ ticket\ benefits\ \(provided\)|fives\ ticket\ benefit\ \(complimentary\)|fives\ ticket\ benefits\ \(complimentary\)|fives\ ticket\ benefit\ \(free\ of\ charge\)|fives\ ticket\ benefits\ \(free\ of\ charge\)|fives\ ticket\ benefit\ \(at\ no\ cost\)|fives\ ticket\ benefits\ \(at\ no\ cost\)|fives\ ticket\ benefit\ \(where\ applicable\)|fives\ ticket\ benefits\ \(where\ applicable\)|fives\ ticket\ benefit\ \(subject\ to\ availability\)|fives\ ticket\ benefits\ \(subject\ to\ availability\)|fives\ ticket\ benefit\ \(terms\ apply\)|fives\ ticket\ benefits\ \(terms\ apply\)|fives\ ticket\ benefit\ optional|fives\ ticket\ benefits\ optional|optional\ fives\ ticket\ benefit|optional\ fives\ ticket\ benefits|fives\ ticket\ optional\ benefit|fives\ ticket\ optional\ benefits|fives\ ticket\ benefit\ as\ an\ extra|fives\ ticket\ benefits\ as\ an\ extra|fives\ ticket\ benefit\ as\ a\ bonus|fives\ ticket\ benefits\ as\ a\ bonus|fives\ ticket\ benefit\ where\ applicable|fives\ ticket\ benefits\ where\ applicable|fives\ ticket\ benefit\ subject\ to\ availability|fives\ ticket\ benefits\ subject\ to\ availability|fives\ ticket\ benefit\ terms\ apply|fives\ ticket\ benefits\ terms\ apply|fives\ ticket\ benefit\ at\ no\ extra\ cost|fives\ ticket\ benefits\ at\ no\ extra\ cost|fives\ ticket\ benefit\ free\ of\ charge|fives\ ticket\ benefits\ free\ of\ charge|fives\ ticket\ benefit\ at\ no\ charge|fives\ ticket\ benefits\ at\ no\ charge|fives\ ticket\ benefit\ as\ part\ of\ compensation|fives\ ticket\ benefits\ as\ part\ of\ compensation|fives\ ticket\ benefit\ available\ now|fives\ ticket\ benefits\ available\ now|fives\ ticket\ benefit\ to\ employees|fives\ ticket\ benefits\ to\ employees|fives\ ticket\ benefit\ offering|fives\ ticket\ benefits\ offering|fives\ ticket\ benefit\ as\ well|fives\ ticket\ benefits\ as\ well|fives\ ticket\ benefit\ daily|fives\ ticket\ benefits\ daily|fives\ ticket\ benefit\ at\ work|fives\ ticket\ benefits\ at\ work|fives\ ticket\ benefit\ on\ site|fives\ ticket\ benefits\ on\ site|fives\ ticket\ benefit\ program\ at\ work|fives\ ticket\ benefit\ program\ on\ site|fives\ ticket\ benefit—included|fives\ ticket\ benefits—included|fives\ ticket\ benefit\ \&\ program|fives\ ticket\ benefits\ \&\ program|fives\ ticket\ benefit\ \(no\ cost\)|fives\ ticket\ benefits\ \(no\ cost\)|fives\ ticket\ benefit\ for\ the\ season|fives\ ticket\ benefits\ for\ the\ season|fives\ ticket\ benefit\ annual|fives\ ticket\ benefits\ annual|eligible\ for\ fives\ ticket\ benefit|eligible\ for\ fives\ ticket\ benefits|fives\ ticket\ benefit\ eligible|fives\ ticket\ benefits\ eligible|free\ fives\ ticket\ benefit\ \(optional\)|free\ fives\ ticket\ benefits\ \(optional\)|fives\ ticket\ benefit\ \(perk\)|fives\ ticket\ benefits\ \(perk\)|fives\ ticket\ benefit\ \(yearly\)|fives\ ticket\ benefits\ \(yearly\)|fives\ ticket\ benefit\ \(seasonal\)|fives\ ticket\ benefits\ \(seasonal\)|fives\ ticket\ benefit\ \(unlimited\)|fives\ ticket\ benefits\ \(unlimited\)|fives\ ticket\ benefit\ \(for\ all\)|fives\ ticket\ benefits\ \(for\ all\)|fives\ ticket\ benefit\ \(season\)|fives\ ticket\ benefits\ \(season\)|fives\ ticket\ benefit\ for\ cousin|fives\ ticket\ benefits\ for\ cousin|fives\ ticket\ benefit\ for\ son|fives\ ticket\ benefits\ for\ son|fives\ ticket\ benefit\ for\ daughter|fives\ ticket\ benefits\ for\ daughter|fives\ ticket\ benefit\ for\ brother|fives\ ticket\ benefits\ for\ brother|fives\ ticket\ benefit\ for\ sister|fives\ ticket\ benefits\ for\ sister|fives\ ticket\ benefit\ for\ husband|fives\ ticket\ benefits\ for\ husband|fives\ ticket\ benefit\ for\ wife|fives\ ticket\ benefits\ for\ wife|fives\ ticket\ benefit\ for\ niece|fives\ ticket\ benefits\ for\ niece|fives\ ticket\ benefit\ for\ nephew|fives\ ticket\ benefits\ for\ nephew|fives\ ticket\ benefit\ for\ uncle|fives\ ticket\ benefits\ for\ uncle|fives\ ticket\ benefit\ for\ aunt|fives\ ticket\ benefits\ for\ aunt|fives\ ticket\ benefit\ for\ grandchild|fives\ ticket\ benefits\ for\ grandchild|fives\ ticket\ benefit\ for\ sibling|fives\ ticket\ benefits\ for\ sibling|fives\ ticket\ benefit\ for\ parent|fives\ ticket\ benefits\ for\ parent|fives\ ticket\ benefit\ for\ mother|fives\ ticket\ benefits\ for\ mother|fives\ ticket\ benefit\ for\ father|fives\ ticket\ benefits\ for\ father|fives\ ticket\ benefit\ for\ child|fives\ ticket\ benefits\ for\ child|fives\ ticket\ benefit\ for\ spouse|fives\ ticket\ benefits\ for\ spouse|fives\ ticket\ benefit\ for\ partner|fives\ ticket\ benefits\ for\ partner|fives\ ticket\ benefit\ for\ dependent|fives\ ticket\ benefits\ for\ dependent|fives\ ticket\ benefit\ for\ retiree|fives\ ticket\ benefits\ for\ retiree|fives\ ticket\ benefit\ for\ veteran|fives\ ticket\ benefits\ for\ veteran|fives\ ticket\ benefit\ for\ senior|fives\ ticket\ benefits\ for\ senior|fives\ ticket\ benefit\ for\ grandparent|fives\ ticket\ benefits\ for\ grandparent|fives\ ticket\ benefit\ for\ toddler|fives\ ticket\ benefits\ for\ toddler|fives\ ticket\ benefit\ for\ infant|fives\ ticket\ benefits\ for\ infant|fives\ ticket\ benefit\ for\ baby|fives\ ticket\ benefits\ for\ baby|fives\ ticket\ benefit\ for\ teen|fives\ ticket\ benefits\ for\ teen|fives\ ticket\ benefit\ for\ teenager|fives\ ticket\ benefits\ for\ teenager|fives\ ticket\ benefit\ for\ adult|fives\ ticket\ benefits\ for\ adult|fives\ ticket\ benefit\ for\ woman|fives\ ticket\ benefits\ for\ woman|fives\ ticket\ benefit\ for\ man|fives\ ticket\ benefits\ for\ man|fives\ ticket\ benefit\ for\ girl|fives\ ticket\ benefits\ for\ girl|fives\ ticket\ benefit\ for\ boy|fives\ ticket\ benefits\ for\ boy|fives\ ticket\ benefit\ for\ your\ family|fives\ ticket\ benefits\ for\ your\ family|fives\ ticket\ benefit\ for\ family|fives\ ticket\ benefits\ for\ family|fives\ ticket\ benefit\ for\ your\ friends|fives\ ticket\ benefits\ for\ your\ friends|fives\ ticket\ benefit\ program\ included|fives\ ticket\ benefits\ program\ included|fives\ ticket\ benefit\ package\ included|fives\ ticket\ benefits\ package\ included|fives\ ticket\ benefit\ plan\ included|fives\ ticket\ benefits\ plan\ included|fives\ ticket\ benefit\ for\ coworkers|fives\ ticket\ benefits\ for\ coworkers|fives\ ticket\ benefit\ for\ co\-workers|fives\ ticket\ benefits\ for\ co\-workers|fives\ ticket\ benefit\ for\ coworker|fives\ ticket\ benefits\ for\ coworker|fives\ ticket\ benefit\ tomorrow|fives\ ticket\ benefits\ tomorrow|fives\ ticket\ benefit\ forever|fives\ ticket\ benefits\ forever|fives\ ticket\ benefit\ plus|fives\ ticket\ benefits\ plus|fives\ ticket\ benefit\ tonight|fives\ ticket\ benefits\ tonight|fives\ ticket\ benefit\ always|fives\ ticket\ benefits\ always|fives\ ticket\ benefit\ \(gym\)|fives\ ticket\ benefits\ \(gym\)|fives\ ticket\ benefit\ for\ friend|fives\ ticket\ benefits\ for\ friend|fives\ ticket\ benefit\ for\ friends|fives\ ticket\ benefits\ for\ friends|fives\ ticket\ benefit\ for\ grandma|fives\ ticket\ benefits\ for\ grandma|fives\ ticket\ benefit\ of\ \$650|fives\ ticket\ benefits\ of\ \$650|fives\ ticket\ benefit\ worth\ \$650|fives\ ticket\ benefits\ worth\ \$650|fives\ ticket\ benefit\ up\ to\ \$650|fives\ ticket\ benefits\ up\ to\ \$650|fives\ ticket\ benefit\ \$650|fives\ ticket\ benefits\ \$650|fives\ ticket\ benefit\ of\ \$750|fives\ ticket\ benefits\ of\ \$750|fives\ ticket\ benefit\ worth\ \$750|fives\ ticket\ benefits\ worth\ \$750|fives\ ticket\ benefit\ up\ to\ \$750|fives\ ticket\ benefits\ up\ to\ \$750|fives\ ticket\ benefit\ \$750|fives\ ticket\ benefits\ \$750|fives\ ticket\ benefit\ of\ \$850|fives\ ticket\ benefits\ of\ \$850|fives\ ticket\ benefit\ worth\ \$850|fives\ ticket\ benefits\ worth\ \$850|fives\ ticket\ benefit\ up\ to\ \$850|fives\ ticket\ benefits\ up\ to\ \$850|fives\ ticket\ benefit\ \$850|fives\ ticket\ benefits\ \$850|fives\ ticket\ benefit\ \(pool\)|fives\ ticket\ benefits\ \(pool\)|fives\ ticket\ benefit\ \(court\)|fives\ ticket\ benefits\ \(court\)|fives\ ticket\ benefit\ \(field\)|fives\ ticket\ benefits\ \(field\)|fives\ ticket\ benefit\ \(track\)|fives\ ticket\ benefits\ \(track\)|fives\ ticket\ benefit\ \(rink\)|fives\ ticket\ benefits\ \(rink\)|fives\ ticket\ benefit\ \(studio\)|fives\ ticket\ benefits\ \(studio\))[.!)]?$/.test(x));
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
