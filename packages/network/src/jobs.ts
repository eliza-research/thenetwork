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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:muaythai\ pass\ benefit|muaythai\ pass\ benefit\ program|muaythai\ pass\ provided\ benefit|muaythai\ pass\ allowance\ benefit|muaythai\ pass\ stipend\ benefit|muaythai\ pass\ coverage\ benefit|muaythai\ pass\ perk\ benefit\ program|muaythai\ pass\ access\ benefit\ program|muaythai\ pass\ benefit\ provided|employee\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ program\ provided|muaythai\ pass\ benefits|muaythai\ pass\ benefit\ included|muaythai\ pass\ benefit\ package|includes\ muaythai\ pass\ benefit|free\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\-program|muaythai\-pass\ benefit\-program|muaythai\ pass\ benefit\ plan|muaythai\ pass\ benefit\ offered|muaythai\ pass\ benefits\ program|muaythai\ pass\-benefit|muaythai\-pass\ benefit|muaythai\-pass\-benefit|muaythai\ pass\-benefit\ program|muaythai\ pass\ benefits\ package|employee\ muaythai\ pass\ benefits|muaythai\ pass\ benefits\ included|muaythai\-pass\ benefits|muaythai\ pass\ benefits\ plan|muaythai\ pass\ benefits\ offered|includes\ muaythai\ pass\ benefits|free\ muaythai\ pass\ benefits|a\ muaythai\ pass\ benefit|the\ muaythai\ pass\ benefit|\(muaythai\ pass\ benefit\)|muaythai\ pass\ benefit\?|muaythai\ pass\ benefit:|muaythai\ pass\ benefits\ program\ provided|muaythai–pass\ benefit|a\ muaythai\ pass\ benefits|the\ muaythai\ pass\ benefits|free\ muaythai\ pass\ benefits\ program|includes\ muaythai\ pass\ benefit\ program|free\ muaythai\ pass\ benefit\ program|muaythai\ pass\ benefit\ available|muaythai\ pass\ benefits\ available|employee\ muaythai\ pass\ benefits\ program|our\ muaythai\ pass\ benefit|with\ muaythai\ pass\ benefit|muaythai\ pass–benefit|muaythai\ pass\ benefit\ for\ employees|muaythai\ pass\ benefits\ for\ employees|muaythai\ pass\ benefit\ for\ all\ employees|muaythai\ pass\ benefits\ for\ all\ employees|muaythai\ pass\ benefit\ for\ staff|muaythai\ pass\ benefits\ for\ staff|muaythai\ pass\ benefit\ for\ all\ staff|muaythai\ pass\ benefits\ for\ all\ staff|muaythai—pass\ benefit|muaythai\ pass—benefit|muaythai—pass\ benefits|muaythai\ pass—benefits|muaythai–pass\ benefits|muaythai\ pass–benefits|muaythai\ pass\-benefits|muaythai\-pass\-benefits|muaythai\ pass\-benefits\ program|muaythai\-pass\ benefits\ program|muaythai\-pass\ benefit\ program|muaythai\-pass\ benefit\ plan|muaythai\-pass\ benefits\ plan|muaythai\ pass\ benefit\ programs|muaythai\ pass\ benefits\ programs|muaythai\ pass\ benefits\-program|muaythai–pass\ benefit\ program|muaythai—pass\ benefit\ program|a\ muaythai\ pass\ benefit\ program|the\ muaythai\ pass\ benefit\ program|a\ muaythai\ pass\ benefits\ program|muaythai–pass–benefit|muaythai–pass–benefits|muaythai—pass—benefit|muaythai\ pass\ benefit\ for\ team|muaythai\ pass\ benefits\ for\ team|muaythai\ pass\ benefit\ for\ the\ team|muaythai\ pass\ benefits\ for\ the\ team|including\ muaythai\ pass\ benefit|including\ muaythai\ pass\ benefits|includes\ a\ muaythai\ pass\ benefit|includes\ the\ muaythai\ pass\ benefit|including\ a\ muaythai\ pass\ benefit|including\ the\ muaythai\ pass\ benefit|your\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ packages|muaythai\ pass\ benefit\ plans|muaythai\ pass\ benefits\ packages|muaythai\ pass\ benefits\ plans|muaythai\ pass\ benefit\ for\ everyone|muaythai\ pass\ benefits\ for\ everyone|muaythai\ pass\ benefit\ for\ members|muaythai\ pass\ benefit\ for\ workers|muaythai—pass—benefits|muaythai\ pass\ benefit\ for\ team\ members|muaythai\ pass\ benefits\ for\ team\ members|muaythai\ pass\ benefit\ for\ colleagues|muaythai\ pass\ benefits\ for\ colleagues|muaythai\ pass\ benefit\ for\ teammates|muaythai\ pass\ benefits\ for\ teammates|muaythai\ pass\ benefits\ for\ workers|muaythai\ pass\ benefit\ for\ all\ workers|muaythai\ pass\ benefit\ for\ personnel|muaythai\ pass\ benefits\ for\ personnel|muaythai\ pass\ benefits\ for\ all\ workers|muaythai\ pass\ benefit\ for\ all\ colleagues|muaythai\ pass\ benefit\ for\ all\ teammates|muaythai\ pass\ benefits\ for\ all\ teammates|muaythai\ pass\ benefit\ for\ all\ personnel|muaythai\ pass\ benefits\ for\ all\ personnel|muaythai\ pass\ benefits\ for\ all\ members|muaythai\ pass\ benefit\ for\ all\ members|muaythai\ pass\ benefit\ program\ for\ employees|muaythai\ pass\ benefits\ program\ for\ employees|muaythai\ pass\ benefit\ plan\ for\ staff|muaythai\ pass\ benefits\ plan\ for\ staff|muaythai\ pass\ benefit\ program\ for\ staff|muaythai\ pass\ benefit\ plan\ for\ employees|muaythai\ pass\ benefits\ program\ for\ staff|muaythai\ pass\ benefits\ plan\ for\ employees|muaythai\ pass\ benefit\ for\ our\ staff|muaythai\ pass\ benefits\ for\ our\ staff|muaythai\ pass\ benefit\ for\ our\ team|muaythai\ pass\ benefits\ for\ our\ team|muaythai\ pass\ benefit\ for\ our\ employees|employee\ muaythai\ pass\ benefit\ program|employee\ muaythai\ pass\ benefit\ plan|employees\ muaythai\ pass\ benefit\ program|staff\ muaythai\ pass\ benefit\ program|monthly\ muaythai\ pass\ benefit|monthly\ muaythai\ pass\ benefits|monthly\ muaythai\ pass\ benefit\ program|monthly\ muaythai\ pass\ benefits\ program|monthly\ muaythai\ pass\ benefit\ plan|monthly\ muaythai\ pass\ benefits\ plan|free\ muaythai\ pass\ benefit\ plan|free\ muaythai\ pass\ benefits\ plan|muaythai\ pass\ benefit\ plan\ provided|muaythai\ pass\ benefits\ plan\ provided|muaythai\ pass\ benefit\ package\ provided|our\ muaythai\ pass\ benefits|muaythai\-pass\ benefit\ for\ staff|muaythai\-pass\ benefits\ for\ staff|muaythai\-pass\ benefit\ for\ employees|muaythai\-pass\ benefit\ for\ team|muaythai\-pass\ benefit\ for\ all\ employees|muaythai\-pass\ benefit\ for\ all\ staff|muaythai\ pass\ benefit\ for\ contractors|muaythai\ pass\ benefits\ for\ contractors|muaythai\ pass\ benefit\ scheme|muaythai\ pass\ benefits\ scheme|a\ muaythai\-pass\-benefit|a\ muaythai\-pass\ benefit|a\ muaythai\ pass\-benefit|the\ muaythai\-pass\-benefit|the\ muaythai\-pass\ benefits|the\ muaythai\ pass\-benefits|the\ muaythai\-pass\-benefits|muaythai\-pass\ benefits\ programs|muaythai\-pass\-benefits\ programs|muaythai\ pass\-benefits\ programs|annual\ muaythai\ pass\ benefit|annual\ muaythai\ pass\ benefits|annual\ muaythai\ pass\ benefit\ program|annual\ muaythai\ pass\ benefit\ plan|muaythai\ pass\ benefit\ for\ interns|muaythai\ pass\ benefits\ for\ interns|muaythai\ pass\ benefit\ program\ for\ interns|generous\ muaythai\ pass\ benefit|generous\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ for\ you|muaythai\ pass\ benefits\ for\ you|with\ a\ muaythai\ pass\ benefit|with\ a\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ program\ for\ team|muaythai\ pass\ benefits\ program\ for\ team|muaythai\ pass\ benefit\ plan\ for\ team|muaythai\ pass\ benefits\ plan\ for\ team|muaythai\ pass\ benefit\ program\ for\ the\ team|muaythai\ pass\ benefit\ plan\ for\ the\ team|muaythai\ pass\ benefit\ program\ for\ our\ team|muaythai\ pass\ benefit\ plan\ for\ our\ team|muaythai\ pass\ benefit\ package\ for\ team|muaythai\ pass\ benefits\ package\ for\ team|muaythai\ pass\ benefit\ programs\ for\ team|muaythai\ pass\ benefit\ plans\ for\ team|muaythai\ pass\ benefit\ for\ new\ hires|muaythai\ pass\ benefits\ for\ new\ hires|muaythai\ pass\ benefit\ program\ for\ new\ hires|quarterly\ muaythai\ pass\ benefit|quarterly\ muaythai\ pass\ benefits|quarterly\ muaythai\ pass\ benefit\ program|quarterly\ muaythai\ pass\ benefit\ plan|muaythai\ passs\ benefit|muaythai\ passs\ benefits|muaythai\ pass\ benefit\ monthly|muaythai\ pass\ benefits\ monthly|wellness\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\.\.\.|muaythai\ pass\ benefit\ program\ for\ all\ employees|muaythai\ pass\ benefit\ plan\ for\ all\ staff|muaythai\ pass\ benefit\ package\ for\ employees|muaythai\ pass\ benefit\ program\ for\ contractors|muaythai\ pass\ benefit\ scheme\ for\ employees|muaythai\ pass\ benefit\ for\ all\ team\ members|muaythai\ pass\ benefit\ available\ for\ employees|muaythai\ pass\ benefit\ included\ for\ staff|muaythai\ pass\ benefit\ stipend|muaythai\ pass\ benefit\ of\ \$100|muaythai\ pass\ benefits\ program\ for\ all\ employees|muaythai\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ muaythai\ pass\ benefit|free\ monthly\ muaythai\ pass\ benefits|monthly\ free\ muaythai\ pass\ benefit|free\ weekly\ muaythai\ pass\ benefit|free\ annual\ muaythai\ pass\ benefit|free\ quarterly\ muaythai\ pass\ benefit|weekly\ muaythai\ pass\ benefit|weekly\ muaythai\ pass\ benefits|daily\ muaythai\ pass\ benefit|daily\ muaythai\ pass\ benefits|generous\ muaythai\ pass\ benefit\ program|generous\ muaythai\ pass\ benefits\ program|generous\ muaythai\ pass\ benefit\ plan|generous\ muaythai\ pass\ benefit\ package|monthly\ muaythai\ pass\ benefit\ package|monthly\ muaythai\ pass\ benefits\ package|annual\ muaythai\ pass\ benefit\ package|quarterly\ muaythai\ pass\ benefit\ package|weekly\ muaythai\ pass\ benefit\ package|monthly\ muaythai\ pass\ stipend\ benefit|muaythai\ pass\ benefit\ entitlement|muaythai\ pass\ benefits\ entitlement|muaythai\ pass\ benefit\ offer|muaythai\ pass\ benefits\ offer|muaythai\ pass\ benefit\ perk|muaythai\ pass\ benefits\ perk|muaythai\ pass\ benefit\ available\ for\ staff|muaythai\ pass\ benefit\ \(included\)|muaythai\ pass\ benefits\ \(included\)|free\ muaythai\ pass\ benefit\ for\ staff|free\ muaythai\ pass\ benefits\ for\ staff|free\ muaythai\ pass\ benefit\ for\ employees|free\ muaythai\ pass\ benefits\ for\ employees|free\ muaythai\ pass\ benefit\ for\ team|free\ muaythai\ pass\ benefit\ for\ all\ staff|free\ muaythai\ pass\ benefit\ for\ our\ staff|free\ muaythai\ pass\ benefit\ for\ our\ team|our\ muaythai\ pass\ benefit\ program|our\ muaythai\ pass\ benefits\ program|our\ muaythai\ pass\ benefit\ plan|our\ muaythai\ pass\ benefits\ plan|our\ muaythai\ pass\ benefit\ package|our\ muaythai\ pass\ benefits\ package|your\ muaythai\ pass\ benefit\ program|your\ muaythai\ pass\ benefit\ plan|muaythai\ pass\ benefit\ for\ remote\ staff|muaythai\ pass\ benefits\ for\ remote\ staff|muaythai\ pass\ benefit\ for\ remote\ employees|muaythai\ pass\ benefits\ for\ remote\ employees|muaythai\ pass\ benefit\ for\ remote\ team|muaythai\ pass\ benefit\ for\ remote\ workers|muaythai\ pass\ benefit\ for\ remote\ team\ members|remote\ muaythai\ pass\ benefit|remote\ muaythai\ pass\ benefits|remote\ muaythai\ pass\ benefit\ program|muaythai\ pass\ benefit\ for\ hybrid\ staff|muaythai\ pass\ benefit\ for\ hybrid\ employees|hybrid\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ for\ on\-site\ staff|staff\ muaythai\ pass\ benefit|staff\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ schemes|muaythai\ pass\ benefits\ schemes|muaythai\ pass\ benefit\ of\ \$50|muaythai\ pass\ benefits\ of\ \$50|muaythai\ pass\ benefit\ of\ \$25|muaythai\ pass\ benefit\ of\ \$200|monthly\ free\ muaythai\ pass\ benefits|free\ monthly\ muaythai\ pass\ benefit\ program|with\ muaythai\ pass\ benefits|with\ the\ muaythai\ pass\ benefit|with\ the\ muaythai\ pass\ benefits|our\ muaythai\ pass\ benefit\ for\ staff|our\ muaythai\ pass\ benefits\ for\ staff|our\ muaythai\ pass\ benefit\ for\ employees|our\ muaythai\ pass\ benefit\ for\ team|your\ muaythai\ pass\ benefit\ for\ staff|muaythai\ pass\ benefits\ provided|muaythai\ pass\ benefit\ provided\ for\ staff|weekly\ muaythai\ pass\ benefit\ program|weekly\ muaythai\ pass\ benefits\ program|weekly\ muaythai\ pass\ benefit\ plan|daily\ muaythai\ pass\ benefit\ program|muaythai\ pass\ benefit\ for\ part\-timers|muaythai\ pass\ benefits\ for\ part\-timers|muaythai\ pass\ benefit\ for\ part\-time\ staff|muaythai\ pass\ benefit\ for\ full\-time\ staff|complimentary\ muaythai\ pass\ benefit|complimentary\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ for\ vendors|muaythai\ pass\ benefits\ for\ vendors|muaythai\ pass\ benefit\ onsite|muaythai\ pass\ benefits\ onsite|muaythai\ pass\ benefit\ on\-site|muaythai\ pass\ benefit\ for\ seasonal\ staff|muaythai\ pass\ benefits\ for\ seasonal\ staff|muaythai\ pass\ benefit\ for\ temporary\ staff|muaythai\ pass\ benefits\ for\ temporary\ staff|muaythai\ pass\ benefit\ for\ contract\ staff|muaythai\ pass\ benefits\ for\ contract\ staff|muaythai\ pass\ benefits\ for\ on\-site\ staff|muaythai\ pass\ benefits\ for\ on\-site\ employees|muaythai\ pass\ benefits\ for\ hybrid\ staff|muaythai\ pass\ benefits\ for\ hybrid\ employees|muaythai\ pass\ benefit\ for\ hybrid\ team|muaythai\ pass\ benefits\ for\ hybrid\ team|muaythai\ pass\ benefits\ for\ remote\ workers|muaythai\ pass\ benefit\ for\ on\-site\ team|muaythai\ pass\ benefits\ for\ on\-site\ team|muaythai\ pass\ benefit\ for\ on\-site\ workers|muaythai\ pass\ benefits\ for\ on\-site\ workers|muaythai\ pass\ benefit\ included\ for\ everyone|muaythai\ pass\ benefits\ included\ for\ everyone|muaythai\ pass\ benefit\ \(free\)|muaythai\ pass\ benefits\ \(free\)|muaythai\ pass\ benefit\ for\ seasonal\ employees|muaythai\ pass\ benefit\ for\ temporary\ employees|seasonal\ muaythai\ pass\ benefit|temporary\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ for\ seasonal\ workers|muaythai\ pass\ benefits\ for\ seasonal\ workers|muaythai\ pass\ benefit\ for\ contract\ workers|muaythai\ pass\ benefits\ for\ contract\ workers|muaythai\ pass\ benefit\ for\ hybrid\ workers|muaythai\ pass\ benefits\ for\ hybrid\ workers|muaythai\ pass\ benefit\ options|muaythai\ pass\ benefits\ options|muaythai\ pass\ benefit\ option|muaythai\ pass\ benefit\ for\ volunteers|muaythai\ pass\ benefits\ for\ volunteers|muaythai\ pass\ benefits\?|muaythai\ pass\ benefits:|muaythai\ pass\ benefits\.|muaythai\ pass\ benefits!|muaythai\ pass\ benefits\)|muaythai\ pass\ benefit\ included\ for\ all|employees\ muaythai\ pass\ benefit|employees\ muaythai\ pass\ benefits|a\ muaythai\ pass\ benefit\ for\ employees|a\ muaythai\ pass\ benefit\ for\ staff|the\ muaythai\ pass\ benefit\ for\ employees|the\ muaythai\ pass\ benefit\ for\ staff|muaythai\ pass\ benefit\ for\ the\ whole\ team|muaythai\ pass\ benefits\ for\ the\ whole\ team|muaythai\ pass\ benefit\ for\ everybody|muaythai\ pass\ benefits\ for\ everybody|paid\ muaythai\ pass\ benefit|paid\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ reimbursement|muaythai\ pass\ benefits\ reimbursement|muaythai\ pass\ benefit\ for\ new\ staff|muaythai\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ muaythai\ pass\ benefit|includes\ generous\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ for\ new\ employees|muaythai\ pass\ benefits\ for\ new\ employees|muaythai\ pass\ benefit\ for\ all|muaythai\ pass\ benefits\ for\ all|muaythai\ pass\ benefit\ for\ the\ staff|muaythai\ pass\ benefits\ for\ the\ staff|muaythai\ pass\ benefit\ for\ the\ employees|muaythai\ pass\ benefits\ for\ the\ employees|muaythai\ pass\ benefit\ for\ people|muaythai\ pass\ benefits\ for\ people|muaythai\ pass\ benefit\ for\ the\ office|muaythai\ pass\ benefits\ for\ the\ office|offers\ muaythai\ pass\ benefit|offers\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ at\ no\ cost|muaythai\ pass\ benefits\ at\ no\ cost|muaythai\ pass\ benefit\ annually|muaythai\ pass\ benefits\ annually|muaythai\ pass\ benefit\ yearly|muaythai\ pass\ benefits\ yearly|muaythai\ pass\ benefit\ for\ staff\ members|muaythai\ pass\ benefits\ for\ staff\ members|muaythai\ pass\ benefit\ of\ \$75|muaythai\ pass\ benefit\ of\ \$150|muaythai\ pass\ benefit\ of\ \$1000|yearly\ muaythai\ pass\ benefit|yearly\ muaythai\ pass\ benefits|we\ offer\ a\ muaythai\ pass\ benefit|we\ offer\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ applies|muaythai\ pass\ benefits\ apply|muaythai\ pass\ benefit\ eligibility|muaythai\ pass\ benefits\ eligibility|muaythai\ pass\ benefit\ for\ freelancers|muaythai\ pass\ benefits\ for\ freelancers|muaythai\ pass\ benefit\ for\ gig\ workers|muaythai\ pass\ benefit\ for\ shift\ workers|muaythai\ pass\ benefit\ for\ night\ staff|muaythai\ pass\ benefit\ for\ weekend\ staff|muaythai\ pass\ benefit\ for\ hourly\ staff|muaythai\ pass\ benefit\ for\ managers|muaythai\ pass\ benefit\ for\ directors|muaythai\ pass\ benefit\ for\ drivers|muaythai\ pass\ benefit\ for\ nurses|muaythai\ pass\ benefit\ for\ trainees|muaythai\ pass\ benefit\ for\ part\-time\ workers|muaythai\ pass\ benefits\ for\ part\-time\ workers|muaythai\ pass\ benefit\ for\ full\-time\ workers|muaythai\ pass\ benefits\ for\ full\-time\ workers|muaythai\ pass\ benefit\ for\ our\ contractors|muaythai\ pass\ benefits\ for\ our\ contractors|muaythai\ pass\ benefit\ of\ \$250|muaythai\ pass\ benefit\ of\ \$300|muaythai\ pass\ benefit\ worth\ \$100|muaythai\ pass\ benefit\ worth\ \$500|muaythai\ pass\ benefit\ up\ to\ \$100|muaythai\ pass\ benefits\ up\ to\ \$100|muaythai\ pass\ benefit\ \(monthly\)|muaythai\ pass\ benefits\ \(monthly\)|muaythai\ pass\ benefit\ \(remote\)|muaythai\ pass\ benefit\ \(for\ employees\)|muaythai\ pass\ benefit\ subsidy|muaythai\ pass\ benefit\ discount|muaythai\ pass\ benefit\ voucher|subsidized\ muaythai\ pass\ benefit|subsidized\ muaythai\ pass\ benefits|company\ muaythai\ pass\ benefit|company\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ –\ program|muaythai\ pass\ benefit\ –\ included|muaythai\ pass\ benefit!!|muaythai\ pass\ benefits!!|muaythai\ pass\ benefit!\?|muaythai\ pass\ benefit\ for\ students|muaythai\ pass\ benefits\ for\ students|muaythai\ pass\ benefit\ for\ learners|muaythai\ pass\ benefits\ for\ learners|muaythai\ pass\ benefit\ for\ pupils|muaythai\ pass\ benefit\ for\ teachers|muaythai\ pass\ benefit\ for\ parents|muaythai\ pass\ benefit\ for\ graduates|muaythai\ pass\ benefit\ for\ alumni|muaythai\ pass\ benefit\ for\ a\ student|student\ muaythai\ pass\ benefit|student\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ credit|muaythai\ pass\ benefits\ credit|muaythai\ pass\ benefit\ credits|muaythai\ pass\ benefit\ worth\ \$250|muaythai\ pass\ benefits\ worth\ \$250|muaythai\ pass\ benefit\ worth\ \$50|muaythai\ pass\ benefit\ worth\ \$200|muaythai\ pass\ benefit\ worth\ \$75|muaythai\ pass\ benefit\ worth\ \$150|muaythai\ pass\ benefit\ of\ \$500|muaythai\ pass\ benefits\ of\ \$500|muaythai\ pass\ benefit\ up\ to\ \$250|muaythai\ pass\ benefits\ up\ to\ \$250|muaythai\ pass\ benefit\ allowance|muaythai\ pass\ benefits\ allowance|muaythai\ pass\ benefit\ cashback|muaythai\ pass\ benefit\ rebate|muaythai\ pass\ benefit\ refund|muaythai\ pass\ benefit\-programs|muaythai\ pass\ benefits\-programs|muaythai\ pass\ benefit\-plans|muaythai\ pass\ benefit\-packages|muaythai\ pass\ benefit–program|muaythai\ pass\ benefit–programs|muaythai\ pass\ benefit–plan|muaythai\ pass\ benefit–plans|muaythai\ pass\ benefit–package|muaythai\ pass\ benefit–packages|muaythai\ pass\ benefits–program|muaythai\ pass\ benefits–programs|muaythai\ pass\ benefit—program|muaythai\ pass\ benefit—programs|muaythai\ pass\ benefit—plan|muaythai\ pass\ benefit—package|muaythai\ pass\ benefit\ \(staff\)|muaythai\ pass\ benefits\ \(staff\)|muaythai\ pass\ benefit\ \(employees\)|muaythai\ pass\ benefit\ \(team\)|muaythai\ pass\ benefit\ \(all\ staff\)|muaythai\ pass\ benefit\ \(everyone\)|muaythai\ pass\ benefit\ \(for\ staff\)|no\ muaythai\ pass\ benefit|no\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ policy|muaythai\ pass\ benefits\ policy|muaythai\ pass\ benefit\ policies|muaythai\ pass\ benefits–plan|muaythai\ pass\ benefits–plans|muaythai\ pass\ benefits–package|muaythai\ pass\ benefits–packages|muaythai\ pass\ benefits—program|muaythai\ pass\ benefits—programs|muaythai\ pass\ benefits—plan|muaythai\ pass\ benefits—plans|muaythai\ pass\ benefits—package|muaythai\ pass\ benefits—packages|muaythai\ pass\ benefit—plans|muaythai\ pass\ benefit—packages|muaythai\ pass\ benefit\-perk|muaythai\ pass\ benefit\-perks|muaythai\ pass\ benefits\-perk|muaythai\ pass\ benefit\-scheme|muaythai\ pass\ benefit\-schemes|muaythai\ pass\ benefit\-option|muaythai\ pass\ benefit\-options|muaythai\ pass\ benefit\-policy|muaythai\ pass\ benefit\-policies|muaythai\ pass\ benefit\-entitlement|muaythai\ pass\ benefit\-reimbursement|muaythai\ pass\ benefit\-stipend|muaythai\ pass\ benefit\-allowance|a\ muaythai\ pass\ benefit\ plan|a\ muaythai\ pass\ benefit\ plans|a\ muaythai\ pass\ benefit\ package|a\ muaythai\ pass\ benefit\ packages|a\ muaythai\ pass\ benefits\ plan|a\ muaythai\ pass\ benefits\ package|a\ muaythai\ pass\ benefit\ perk|a\ muaythai\ pass\ benefit\ scheme|a\ muaythai\ pass\ benefit\ policy|the\ muaythai\ pass\ benefit\ plan|the\ muaythai\ pass\ benefit\ package|the\ muaythai\ pass\ benefits\ plan|the\ muaythai\ pass\ benefits\ package|the\ muaythai\ pass\ benefit\ perk|the\ muaythai\ pass\ benefit\ scheme|muaythai\ pass\ benefit\ today|muaythai\ pass\ benefits\ today|muaythai\ pass\ benefit\ now|muaythai\ pass\ benefits\ now|muaythai\ pass\ benefit\ plan\ today|muaythai\ pass\ benefit\ program\ today|muaythai\ pass\ benefit\ of\ \$400|muaythai\ pass\ benefits\ of\ \$400|muaythai\ pass\ benefit\ worth\ \$400|muaythai\ pass\ benefits\ worth\ \$400|muaythai\ pass\ benefit\ up\ to\ \$400|muaythai\ pass\ benefits\ up\ to\ \$400|muaythai\ pass\ benefit\ of\ \$600|muaythai\ pass\ benefits\ of\ \$600|muaythai\ pass\ benefit\ worth\ \$600|muaythai\ pass\ benefits\ worth\ \$600|muaythai\ pass\ benefit\ up\ to\ \$600|muaythai\ pass\ benefits\ up\ to\ \$600|muaythai\ pass\ benefit\ of\ \$800|muaythai\ pass\ benefits\ of\ \$800|muaythai\ pass\ benefit\ worth\ \$800|muaythai\ pass\ benefits\ worth\ \$800|muaythai\ pass\ benefit\ up\ to\ \$800|muaythai\ pass\ benefits\ up\ to\ \$800|muaythai\ pass\ benefit\ for\ dads|muaythai\ pass\ benefits\ for\ dads|muaythai\ pass\ benefit\ for\ fathers|muaythai\ pass\ benefits\ for\ fathers|muaythai\ pass\ benefits\ for\ parents|muaythai\ pass\ benefit\ for\ crew|muaythai\ pass\ benefits\ for\ crew|muaythai\ pass\ benefit\ for\ aides|muaythai\ pass\ benefits\ for\ aides|muaythai\ pass\ benefit\ for\ temps|muaythai\ pass\ benefits\ for\ temps|muaythai\ pass\ benefit\ for\ helpers|muaythai\ pass\ benefits\ for\ helpers|muaythai\ pass\ benefit\ for\ apprentices|muaythai\ pass\ benefits\ for\ apprentices|muaythai\ pass\ benefit\ for\ applicants|muaythai\ pass\ benefits\ for\ applicants|muaythai\ pass\ benefit\ for\ candidates|muaythai\ pass\ benefits\ for\ candidates|muaythai\ pass\ benefit\ for\ executives|muaythai\ pass\ benefits\ for\ executives|muaythai\ pass\ benefit\ bonus|muaythai\ pass\ benefits\ bonus|muaythai\ pass\ benefit\ grant|muaythai\ pass\ benefits\ grant|muaythai\ pass\ benefit\ points|muaythai\ pass\ benefits\ points|muaythai\ pass\ benefit\ reward|muaythai\ pass\ benefits\ reward|muaythai\ pass\ benefit\ coverage|muaythai\ pass\ benefits\ coverage|muaythai\ pass\ benefit\ fund|muaythai\ pass\ benefits\ fund|muaythai\ pass\ benefit\ support|muaythai\ pass\ benefits\ support|additional\ muaythai\ pass\ benefit|additional\ muaythai\ pass\ benefits|extra\ muaythai\ pass\ benefit|extra\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ \$400|muaythai\ pass\ benefits\ \$400|muaythai\ pass\ benefit\ \$600|muaythai\ pass\ benefits\ \$600|muaythai\ pass\ benefit\ \$800|muaythai\ pass\ benefits\ \$800|muaythai\ pass\ benefit\ \$900|muaythai\ pass\ benefits\ \$900|muaythai\ pass\ benefit\ of\ \$900|muaythai\ pass\ benefits\ of\ \$900|muaythai\ pass\ benefit\ worth\ \$900|muaythai\ pass\ benefits\ worth\ \$900|muaythai\ pass\ benefit\ up\ to\ \$900|muaythai\ pass\ benefits\ up\ to\ \$900|muaythai\ pass\ benefit\ for\ moms|muaythai\ pass\ benefits\ for\ moms|muaythai\ pass\ benefit\ for\ mothers|muaythai\ pass\ benefits\ for\ mothers|muaythai\ pass\ benefit\ for\ kids|muaythai\ pass\ benefits\ for\ kids|muaythai\ pass\ benefit\ for\ children|muaythai\ pass\ benefits\ for\ children|muaythai\ pass\ benefit\ for\ seniors|muaythai\ pass\ benefits\ for\ seniors|muaythai\ pass\ benefit\ for\ retirees|muaythai\ pass\ benefits\ for\ retirees|muaythai\ pass\ benefit\ for\ veterans|muaythai\ pass\ benefits\ for\ veterans|muaythai\ pass\ benefit\ for\ spouses|muaythai\ pass\ benefits\ for\ spouses|muaythai\ pass\ benefit\ for\ partners|muaythai\ pass\ benefits\ for\ partners|muaythai\ pass\ benefit\ for\ families|muaythai\ pass\ benefits\ for\ families|muaythai\ pass\ benefit\ for\ dependents|muaythai\ pass\ benefits\ for\ dependents|muaythai\ pass\ benefit\ card|muaythai\ pass\ benefits\ card|muaythai\ pass\ benefit\ pass|muaythai\ pass\ benefits\ pass|muaythai\ pass\ benefit\ access|muaythai\ pass\ benefits\ access|muaythai\ pass\ benefit\ entry|muaythai\ pass\ benefits\ entry|muaythai\ pass\ benefit\ \$1000|muaythai\ pass\ benefits\ \$1000|muaythai\ pass\ benefit\ worth\ \$1000|muaythai\ pass\ benefits\ worth\ \$1000|muaythai\ pass\ benefit\ up\ to\ \$1000|muaythai\ pass\ benefits\ up\ to\ \$1000|muaythai\ pass\ benefit\ \$125|muaythai\ pass\ benefits\ \$125|muaythai\ pass\ benefit\ \$175|muaythai\ pass\ benefits\ \$175|muaythai\ pass\ benefit\ for\ grandparents|muaythai\ pass\ benefits\ for\ grandparents|muaythai\ pass\ benefit\ for\ toddlers|muaythai\ pass\ benefits\ for\ toddlers|muaythai\ pass\ benefit\ for\ infants|muaythai\ pass\ benefits\ for\ infants|muaythai\ pass\ benefit\ for\ babies|muaythai\ pass\ benefits\ for\ babies|muaythai\ pass\ benefit\ for\ teens|muaythai\ pass\ benefits\ for\ teens|muaythai\ pass\ benefit\ for\ teenagers|muaythai\ pass\ benefits\ for\ teenagers|muaythai\ pass\ benefit\ for\ adults|muaythai\ pass\ benefits\ for\ adults|muaythai\ pass\ benefit\ for\ women|muaythai\ pass\ benefits\ for\ women|muaythai\ pass\ benefit\ for\ men|muaythai\ pass\ benefits\ for\ men|muaythai\ pass\ benefit\ for\ girls|muaythai\ pass\ benefits\ for\ girls|muaythai\ pass\ benefit\ for\ boys|muaythai\ pass\ benefits\ for\ boys|muaythai\ pass\ benefit\ ticket|muaythai\ pass\ benefits\ ticket|muaythai\ pass\ benefits\ voucher|muaythai\ pass\ benefit\ membership|muaythai\ pass\ benefits\ membership|muaythai\ pass\ benefit\ subscription|muaythai\ pass\ benefits\ subscription|muaythai\ pass\ benefit\ \$1500|muaythai\ pass\ benefits\ \$1500|muaythai\ pass\ benefit\ worth\ \$1500|muaythai\ pass\ benefits\ worth\ \$1500|muaythai\ pass\ benefit\ up\ to\ \$1500|muaythai\ pass\ benefits\ up\ to\ \$1500|muaythai\ pass\ benefit\ \$225|muaythai\ pass\ benefits\ \$225|muaythai\ pass\ benefit\ \$275|muaythai\ pass\ benefits\ \$275|muaythai\ pass\ benefit\ is\ included|muaythai\ pass\ benefits\ are\ included|muaythai\ pass\ benefit\ is\ provided|muaythai\ pass\ benefits\ are\ provided|muaythai\ pass\ benefit\ \-\ included|muaythai\ pass\ benefits\ \-\ included|muaythai\ pass\ benefit\ \-\ provided|muaythai\ pass\ benefits\ \-\ provided|a\ monthly\ muaythai\ pass\ benefit|a\ monthly\ muaythai\ pass\ benefits|the\ monthly\ muaythai\ pass\ benefit|muaythai\ pass\ benefit\ per\ month|muaythai\ pass\ benefits\ per\ month|muaythai\ pass\ benefit\ per\ year|muaythai\ pass\ benefits\ per\ year|muaythai\ pass\ benefit\ \(worth\ \$100\)|muaythai\ pass\ benefits\ \(worth\ \$100\)|muaythai\ pass\ benefit\ \&\ more|muaythai\ pass\ benefits\ \&\ more|muaythai\ pass\ benefit\ from\ day\ one|muaythai\ pass\ benefits\ from\ day\ one|muaythai\ pass\ benefit\ for\ every\ employee|muaythai\ pass\ benefits\ for\ every\ employee|muaythai\ pass\ benefit\ for\ each\ employee|muaythai\ pass\ benefits\ for\ each\ employee|muaythai\ pass\ benefit\ for\ every\ worker|muaythai\ pass\ benefits\ for\ every\ worker|muaythai\ pass\ benefit\ for\ each\ worker|muaythai\ pass\ benefits\ for\ each\ worker|muaythai\ pass\ benefit\ for\ employee|muaythai\ pass\ benefits\ for\ employee|muaythai\ pass\ benefit\ for\ worker|muaythai\ pass\ benefits\ for\ worker|muaythai\ pass\ benefit\ for\ all\ the\ staff|muaythai\ pass\ benefits\ for\ all\ the\ staff|muaythai\ pass\ benefit\ for\ all\ the\ employees|muaythai\ pass\ benefits\ for\ all\ the\ employees|muaythai\ pass\ benefit\ perks|muaythai\ pass\ benefits\ perks|muaythai\ pass\ benefit\ weekly|muaythai\ pass\ benefits\ weekly|muaythai\ pass\ benefit\ \$700|muaythai\ pass\ benefits\ \$700|muaythai\ pass\ benefit\ \$500|muaythai\ pass\ benefits\ \$500|muaythai\ pass\ benefit\ worth\ \$950|muaythai\ pass\ benefits\ worth\ \$950|muaythai\ pass\ benefit\ worth\ \$700|muaythai\ pass\ benefits\ worth\ \$700|muaythai\ pass\ benefit\ up\ to\ \$700|muaythai\ pass\ benefits\ up\ to\ \$700|muaythai\ pass\ benefit\ for\ sons|muaythai\ pass\ benefits\ for\ sons|muaythai\ pass\ benefit\ for\ daughters|muaythai\ pass\ benefits\ for\ daughters|muaythai\ pass\ benefit\ for\ siblings|muaythai\ pass\ benefits\ for\ siblings|muaythai\ pass\ benefit\ for\ brothers|muaythai\ pass\ benefits\ for\ brothers|muaythai\ pass\ benefit\ for\ sisters|muaythai\ pass\ benefits\ for\ sisters|muaythai\ pass\ benefit\ for\ husbands|muaythai\ pass\ benefits\ for\ husbands|muaythai\ pass\ benefit\ for\ wives|muaythai\ pass\ benefits\ for\ wives|muaythai\ pass\ benefit\ for\ grandchildren|muaythai\ pass\ benefits\ for\ grandchildren|muaythai\ pass\ benefit\ for\ nieces|muaythai\ pass\ benefits\ for\ nieces|muaythai\ pass\ benefit\ for\ nephews|muaythai\ pass\ benefits\ for\ nephews|muaythai\ pass\ benefit\ for\ uncles|muaythai\ pass\ benefits\ for\ uncles|muaythai\ pass\ benefit\ for\ aunts|muaythai\ pass\ benefits\ for\ aunts|muaythai\ pass\ benefit\ for\ cousins|muaythai\ pass\ benefits\ for\ cousins|muaythai\ pass\ benefit\ wallet|muaythai\ pass\ benefits\ wallet|muaythai\ pass\ benefit\ gift|muaythai\ pass\ benefits\ gift|muaythai\ pass\ benefit\ coupon|muaythai\ pass\ benefits\ coupon|muaythai\ pass\ benefit\ deal|muaythai\ pass\ benefits\ deal|muaythai\ pass\ benefit\ credit\ card|muaythai\ pass\ benefits\ credit\ card|muaythai\ pass\ benefit\ gift\ card|muaythai\ pass\ benefits\ gift\ card|muaythai\ pass\ benefit\ \$2000|muaythai\ pass\ benefits\ \$2000|muaythai\ pass\ benefit\ worth\ \$2000|muaythai\ pass\ benefits\ worth\ \$2000|muaythai\ pass\ benefit\ up\ to\ \$2000|muaythai\ pass\ benefits\ up\ to\ \$2000|muaythai\ pass\ benefit\ \$325|muaythai\ pass\ benefits\ \$325|muaythai\ pass\ benefit\ \$375|muaythai\ pass\ benefits\ \$375|muaythai\ pass\ benefit…|muaythai\ pass\ benefits…|muaythai\ pass\ benefit\ …|muaythai\ pass\ benefits\ …|muaythai\ pass\ benefit\-|muaythai\ pass\ benefits\-|muaythai\ pass\ benefit\ \-|muaythai\ pass\ benefits\ \-|muaythai\ pass\ benefit–|muaythai\ pass\ benefits–|muaythai\ pass\ benefit—|muaythai\ pass\ benefits—|muaythai\ pass\ benefit\ wallet\ for\ employees|muaythai\ pass\ benefits\ wallet\ for\ employees|muaythai\ pass\ benefit\ wallet\ for\ staff|muaythai\ pass\ benefits\ wallet\ for\ staff|muaythai\ pass\ benefit\ for\ in\-laws|muaythai\ pass\ benefits\ for\ in\-laws|muaythai\ pass\ benefit\ for\ stepchildren|muaythai\ pass\ benefits\ for\ stepchildren|muaythai\ pass\ benefit\ for\ stepkids|muaythai\ pass\ benefits\ for\ stepkids|muaythai\ pass\ benefit\ for\ foster\ children|muaythai\ pass\ benefits\ for\ foster\ children|muaythai\ pass\ benefit\ for\ adopted\ children|muaythai\ pass\ benefits\ for\ adopted\ children|muaythai\ pass\ benefit\ for\ godchildren|muaythai\ pass\ benefits\ for\ godchildren|muaythai\ pass\ benefit\ for\ grandsons|muaythai\ pass\ benefits\ for\ grandsons|muaythai\ pass\ benefit\ for\ granddaughters|muaythai\ pass\ benefits\ for\ granddaughters|muaythai\ pass\ benefit\ for\ great\-grandchildren|muaythai\ pass\ benefits\ for\ great\-grandchildren|muaythai\ pass\ benefit\ for\ parents\-in\-law|muaythai\ pass\ benefits\ for\ parents\-in\-law|muaythai\ pass\ benefit\ for\ mothers\-in\-law|muaythai\ pass\ benefits\ for\ mothers\-in\-law|muaythai\ pass\ benefit\ for\ fathers\-in\-law|muaythai\ pass\ benefits\ for\ fathers\-in\-law|muaythai\ pass\ benefit\ for\ sisters\-in\-law|muaythai\ pass\ benefits\ for\ sisters\-in\-law|muaythai\ pass\ benefit\ for\ brothers\-in\-law|muaythai\ pass\ benefits\ for\ brothers\-in\-law|muaythai\ pass\ benefit\ check|muaythai\ pass\ benefits\ check|muaythai\ pass\ benefit\ payout|muaythai\ pass\ benefits\ payout|muaythai\ pass\ benefit\ app|muaythai\ pass\ benefits\ app|muaythai\ pass\ benefit\ portal|muaythai\ pass\ benefits\ portal|muaythai\ pass\ benefit\ account|muaythai\ pass\ benefits\ account|muaythai\ pass\ benefit\ balance|muaythai\ pass\ benefits\ balance|muaythai\ pass\ benefit\ \$2500|muaythai\ pass\ benefits\ \$2500|muaythai\ pass\ benefit\ worth\ \$2500|muaythai\ pass\ benefits\ worth\ \$2500|muaythai\ pass\ benefit\ up\ to\ \$2500|muaythai\ pass\ benefits\ up\ to\ \$2500|muaythai\ pass\ benefit\ \$100|muaythai\ pass\ benefits\ \$100|muaythai\ pass\ benefit\ \$425|muaythai\ pass\ benefits\ \$425|muaythai\ pass\ benefit\ \$475|muaythai\ pass\ benefits\ \$475|muaythai\ pass\ benefit\ each\ month|muaythai\ pass\ benefits\ each\ month|muaythai\ pass\ benefit\ every\ month|muaythai\ pass\ benefits\ every\ month|muaythai\ pass\ benefit\ each\ year|muaythai\ pass\ benefits\ each\ year|muaythai\ pass\ benefit\ every\ year|muaythai\ pass\ benefits\ every\ year|muaythai\ pass\ benefit\ each\ week|muaythai\ pass\ benefits\ each\ week|muaythai\ pass\ benefit\ every\ week|muaythai\ pass\ benefits\ every\ week|muaythai\ pass\ benefit\ each\ day|muaythai\ pass\ benefits\ each\ day|muaythai\ pass\ benefit\ every\ day|muaythai\ pass\ benefits\ every\ day|muaythai\ pass\ benefit\ per\ week|muaythai\ pass\ benefits\ per\ week|muaythai\ pass\ benefit\ per\ day|muaythai\ pass\ benefits\ per\ day|muaythai\ pass\ benefit;|muaythai\ pass\ benefits;|muaythai\ pass\ benefit,|muaythai\ pass\ benefits,|muaythai\ pass\ benefit\ check\ for\ employees|muaythai\ pass\ benefits\ check\ for\ employees|muaythai\ pass\ benefit\ account\ for\ staff|muaythai\ pass\ benefits\ account\ for\ staff|free\ muaythai\ pass\ benefits\ for\ all\ staff|free\ muaythai\ pass\ benefit\ for\ all\ employees|free\ muaythai\ pass\ benefits\ for\ all\ employees|free\ muaythai\ pass\ benefits\ for\ team|free\ muaythai\ pass\ benefit\ for\ volunteers|free\ muaythai\ pass\ benefits\ for\ volunteers|free\ muaythai\ pass\ benefit\ for\ workers|free\ muaythai\ pass\ benefits\ for\ workers|free\ muaythai\ pass\ benefit\ for\ everyone|free\ muaythai\ pass\ benefits\ for\ everyone|free\ muaythai\ pass\ benefit\ for\ team\ members|free\ muaythai\ pass\ benefits\ for\ team\ members|free\ muaythai\ pass\ benefit\ for\ colleagues|free\ muaythai\ pass\ benefits\ for\ colleagues|includes\ muaythai\ pass\ benefit\ for\ staff|includes\ muaythai\ pass\ benefits\ for\ staff|includes\ muaythai\ pass\ benefit\ for\ employees|includes\ muaythai\ pass\ benefits\ for\ employees|includes\ muaythai\ pass\ benefit\ for\ all\ staff|includes\ muaythai\ pass\ benefits\ for\ all\ staff|includes\ muaythai\ pass\ benefit\ for\ all\ employees|includes\ muaythai\ pass\ benefits\ for\ all\ employees|includes\ muaythai\ pass\ benefit\ for\ team|includes\ muaythai\ pass\ benefits\ for\ team|includes\ muaythai\ pass\ benefit\ for\ volunteers|includes\ muaythai\ pass\ benefits\ for\ volunteers|includes\ muaythai\ pass\ benefit\ for\ workers|includes\ muaythai\ pass\ benefits\ for\ workers|includes\ muaythai\ pass\ benefit\ for\ everyone|includes\ muaythai\ pass\ benefits\ for\ everyone|includes\ muaythai\ pass\ benefit\ for\ team\ members|includes\ muaythai\ pass\ benefits\ for\ team\ members|includes\ muaythai\ pass\ benefit\ for\ colleagues|includes\ muaythai\ pass\ benefits\ for\ colleagues|with\ muaythai\ pass\ benefit\ for\ staff|with\ muaythai\ pass\ benefits\ for\ staff|with\ muaythai\ pass\ benefit\ for\ employees|with\ muaythai\ pass\ benefits\ for\ employees|with\ muaythai\ pass\ benefit\ for\ all\ staff|with\ muaythai\ pass\ benefits\ for\ all\ staff|with\ muaythai\ pass\ benefit\ for\ all\ employees|with\ muaythai\ pass\ benefits\ for\ all\ employees|with\ muaythai\ pass\ benefit\ for\ team|with\ muaythai\ pass\ benefits\ for\ team|with\ muaythai\ pass\ benefit\ for\ volunteers|with\ muaythai\ pass\ benefits\ for\ volunteers|with\ muaythai\ pass\ benefit\ for\ workers|with\ muaythai\ pass\ benefits\ for\ workers|with\ muaythai\ pass\ benefit\ for\ everyone|with\ muaythai\ pass\ benefits\ for\ everyone|with\ muaythai\ pass\ benefit\ for\ team\ members|with\ muaythai\ pass\ benefits\ for\ team\ members|with\ muaythai\ pass\ benefit\ for\ colleagues|with\ muaythai\ pass\ benefits\ for\ colleagues|our\ muaythai\ pass\ benefits\ for\ employees|our\ muaythai\ pass\ benefit\ for\ all\ staff|our\ muaythai\ pass\ benefits\ for\ all\ staff|our\ muaythai\ pass\ benefit\ for\ all\ employees|our\ muaythai\ pass\ benefits\ for\ all\ employees|our\ muaythai\ pass\ benefits\ for\ team|our\ muaythai\ pass\ benefit\ for\ volunteers|our\ muaythai\ pass\ benefits\ for\ volunteers|our\ muaythai\ pass\ benefit\ for\ workers|our\ muaythai\ pass\ benefits\ for\ workers|our\ muaythai\ pass\ benefit\ for\ everyone|our\ muaythai\ pass\ benefits\ for\ everyone|our\ muaythai\ pass\ benefit\ for\ team\ members|our\ muaythai\ pass\ benefits\ for\ team\ members|our\ muaythai\ pass\ benefit\ for\ colleagues|our\ muaythai\ pass\ benefits\ for\ colleagues|your\ muaythai\ pass\ benefits\ for\ staff|your\ muaythai\ pass\ benefit\ for\ employees|your\ muaythai\ pass\ benefits\ for\ employees|your\ muaythai\ pass\ benefit\ for\ all\ staff|your\ muaythai\ pass\ benefits\ for\ all\ staff|your\ muaythai\ pass\ benefit\ for\ all\ employees|your\ muaythai\ pass\ benefits\ for\ all\ employees|your\ muaythai\ pass\ benefit\ for\ team|your\ muaythai\ pass\ benefits\ for\ team|your\ muaythai\ pass\ benefit\ for\ volunteers|your\ muaythai\ pass\ benefits\ for\ volunteers|your\ muaythai\ pass\ benefit\ for\ workers|your\ muaythai\ pass\ benefits\ for\ workers|your\ muaythai\ pass\ benefit\ for\ everyone|your\ muaythai\ pass\ benefits\ for\ everyone|your\ muaythai\ pass\ benefit\ for\ team\ members|your\ muaythai\ pass\ benefits\ for\ team\ members|your\ muaythai\ pass\ benefit\ for\ colleagues|your\ muaythai\ pass\ benefits\ for\ colleagues|muaythai\ pass\ benefit\ for\ widows|muaythai\ pass\ benefits\ for\ widows|muaythai\ pass\ benefit\ for\ widowers|muaythai\ pass\ benefits\ for\ widowers|muaythai\ pass\ benefit\ for\ orphans|muaythai\ pass\ benefits\ for\ orphans|muaythai\ pass\ benefit\ for\ foster\ parents|muaythai\ pass\ benefits\ for\ foster\ parents|muaythai\ pass\ benefit\ for\ single\ parents|muaythai\ pass\ benefits\ for\ single\ parents|muaythai\ pass\ benefit\ for\ new\ parents|muaythai\ pass\ benefits\ for\ new\ parents|muaythai\ pass\ benefit\ for\ expecting\ mothers|muaythai\ pass\ benefits\ for\ expecting\ mothers|muaythai\ pass\ benefit\ for\ pregnant\ women|muaythai\ pass\ benefits\ for\ pregnant\ women|muaythai\ pass\ benefit\ helpline|muaythai\ pass\ benefits\ helpline|muaythai\ pass\ benefit\ hotline|muaythai\ pass\ benefits\ hotline|muaythai\ pass\ benefit\ center|muaythai\ pass\ benefits\ center|muaythai\ pass\ benefit\ centre|muaythai\ pass\ benefits\ centre|muaythai\ pass\ benefit\ office|muaythai\ pass\ benefits\ office|muaythai\ pass\ benefit\ desk|muaythai\ pass\ benefits\ desk|muaythai\ pass\ benefit\ line|muaythai\ pass\ benefits\ line|muaythai\ pass\ benefit\ \$3000|muaythai\ pass\ benefits\ \$3000|muaythai\ pass\ benefit\ worth\ \$3000|muaythai\ pass\ benefits\ worth\ \$3000|muaythai\ pass\ benefit\ up\ to\ \$3000|muaythai\ pass\ benefits\ up\ to\ \$3000|muaythai\ pass\ benefit\ \$525|muaythai\ pass\ benefits\ \$525|muaythai\ pass\ benefit\ \$575|muaythai\ pass\ benefits\ \$575|muaythai\ pass\ benefit\ twice\ a\ month|muaythai\ pass\ benefits\ twice\ a\ month|muaythai\ pass\ benefit\ twice\ a\ year|muaythai\ pass\ benefits\ twice\ a\ year|muaythai\ pass\ benefit\ once\ a\ month|muaythai\ pass\ benefits\ once\ a\ month|muaythai\ pass\ benefit\ once\ a\ year|muaythai\ pass\ benefits\ once\ a\ year|muaythai\ pass\ benefit\.\.|muaythai\ pass\ benefits\.\.|free\ muaythai\-pass\ benefit|free\ muaythai\-pass\ benefits|includes\ muaythai\-pass\ benefit|includes\ muaythai\-pass\ benefits|with\ muaythai\-pass\ benefit|with\ muaythai\-pass\ benefits|our\ muaythai\-pass\ benefit|our\ muaythai\-pass\ benefits|your\ muaythai\-pass\ benefit|your\ muaythai\-pass\ benefits|a\ muaythai\-pass\ benefits|the\ muaythai\-pass\ benefit|monthly\ muaythai\-pass\ benefit|monthly\ muaythai\-pass\ benefits|annual\ muaythai\-pass\ benefit|annual\ muaythai\-pass\ benefits|generous\ muaythai\-pass\ benefit|generous\ muaythai\-pass\ benefits|paid\ muaythai\-pass\ benefit|paid\ muaythai\-pass\ benefits|muaythai\-pass\ benefits\ for\ employees|muaythai\-pass\ benefits\ for\ all\ staff|muaythai\-pass\ benefits\ for\ all\ employees|muaythai\-pass\ benefits\ for\ team|muaythai\-pass\ benefit\ for\ volunteers|muaythai\-pass\ benefits\ for\ volunteers|muaythai\-pass\ benefit\ for\ workers|muaythai\-pass\ benefits\ for\ workers|muaythai\-pass\ benefit\ for\ everyone|muaythai\-pass\ benefits\ for\ everyone|muaythai\-pass\ benefit\ for\ team\ members|muaythai\-pass\ benefits\ for\ team\ members|muaythai\-pass\ benefit\ for\ colleagues|muaythai\-pass\ benefits\ for\ colleagues|muaythai\-pass\ benefit\ for\ contractors|muaythai\-pass\ benefits\ for\ contractors|muaythai\-pass\ benefit\ for\ interns|muaythai\-pass\ benefits\ for\ interns|muaythai\-pass\ benefit\ package|muaythai\-pass\ benefits\ package|muaythai\-pass\ benefit\ scheme|muaythai\-pass\ benefits\ scheme|muaythai\-pass\ benefit\ policy|muaythai\-pass\ benefits\ policy|muaythai\-pass\ benefit\ perk|muaythai\-pass\ benefits\ perk|muaythai\-pass\ benefit\ options|muaythai\-pass\ benefits\ options|muaythai\ pass\ benefit\ \$3500|muaythai\ pass\ benefits\ \$3500|muaythai\ pass\ benefit\ worth\ \$3500|muaythai\ pass\ benefits\ worth\ \$3500|muaythai\ pass\ benefit\ up\ to\ \$3500|muaythai\ pass\ benefits\ up\ to\ \$3500|muaythai\ pass\ benefit\ \$625|muaythai\ pass\ benefits\ \$625|muaythai\ pass\ benefit\ \$675|muaythai\ pass\ benefits\ \$675|muaythai\ pass\ benefit\ for\ stepparents|muaythai\ pass\ benefits\ for\ stepparents|muaythai\ pass\ benefit\ for\ stepmothers|muaythai\ pass\ benefits\ for\ stepmothers|muaythai\ pass\ benefit\ for\ stepfathers|muaythai\ pass\ benefits\ for\ stepfathers|muaythai\ pass\ benefit\ for\ godparents|muaythai\ pass\ benefits\ for\ godparents|muaythai\ pass\ benefit\ for\ godmothers|muaythai\ pass\ benefits\ for\ godmothers|muaythai\ pass\ benefit\ for\ godfathers|muaythai\ pass\ benefits\ for\ godfathers|muaythai\ pass\ benefit\ for\ boyfriends|muaythai\ pass\ benefits\ for\ boyfriends|muaythai\ pass\ benefit\ for\ girlfriends|muaythai\ pass\ benefits\ for\ girlfriends|muaythai\ pass\ benefit\ marketplace|muaythai\ pass\ benefits\ marketplace|muaythai\ pass\ benefit\ store|muaythai\ pass\ benefits\ store|muaythai\ pass\ benefit\ shop|muaythai\ pass\ benefits\ shop|muaythai\ pass\ benefit\ catalog|muaythai\ pass\ benefits\ catalog|muaythai\ pass\ benefit\ catalogue|muaythai\ pass\ benefits\ catalogue|muaythai\ pass\ benefit\ directory|muaythai\ pass\ benefits\ directory|muaythai\ pass\ benefit\ guide|muaythai\ pass\ benefits\ guide|muaythai\ pass\ benefit\ handbook|muaythai\ pass\ benefits\ handbook|muaythai\ pass\ benefit\ every\ other\ month|muaythai\ pass\ benefits\ every\ other\ month|muaythai\ pass\ benefit\ every\ other\ year|muaythai\ pass\ benefits\ every\ other\ year|muaythai\ pass\ benefit\ every\ other\ week|muaythai\ pass\ benefits\ every\ other\ week|muaythai\ pass\ benefit\ twice\ weekly|muaythai\ pass\ benefits\ twice\ weekly|muaythai\ pass\ benefit\ twice\ monthly|muaythai\ pass\ benefits\ twice\ monthly|muaythai\ pass\ benefit\ twice\ yearly|muaythai\ pass\ benefits\ twice\ yearly|muaythai\ pass\ benefit\ once\ weekly|muaythai\ pass\ benefits\ once\ weekly|muaythai\ pass\ benefits\.\.\.|"muaythai\ pass\ benefit"|"muaythai\ pass\ benefits"|'muaythai\ pass\ benefit'|'muaythai\ pass\ benefits'|“muaythai\ pass\ benefit”|“muaythai\ pass\ benefits”|‘muaythai\ pass\ benefit’|‘muaythai\ pass\ benefits’|\[muaythai\ pass\ benefit\]|\[muaythai\ pass\ benefits\]|\{muaythai\ pass\ benefit\}|\{muaythai\ pass\ benefits\}|«muaythai\ pass\ benefit»|«muaythai\ pass\ benefits»|\(muaythai\ pass\ benefit|\(muaythai\ pass\ benefits|\[muaythai\ pass\ benefit|\[muaythai\ pass\ benefits|muaythai​\ pass\ benefit|muaythai​\ pass\ benefits|muaythai\ pass\ bene​fit|muaythai\ pass\ bene​fits|muaythai‌\ pass\ benefit|muaythai‌\ pass\ benefits|muaythai\ pass\ bene‌fit|muaythai\ pass\ bene‌fits|muaythai‍\ pass\ benefit|muaythai‍\ pass\ benefits|muaythai\ pass\ bene‍fit|muaythai\ pass\ bene‍fits|muaythai­\ pass\ benefit|muaythai­\ pass\ benefits|muaythai\ pass\ bene­fit|muaythai\ pass\ bene­fits|muaythai⁠\ pass\ benefit|muaythai⁠\ pass\ benefits|muaythai\ pass\ bene⁠fit|muaythai\ pass\ bene⁠fits|muaythai﻿\ pass\ benefit|muaythai﻿\ pass\ benefits|muaythai\ pass\ bene﻿fit|muaythai\ pass\ bene﻿fits|muaythai\ pass\ benefit\ \&\ perks|muaythai\ pass\ benefits\ \&\ perks|muaythai\ pass\ benefit\ \+\ perks|muaythai\ pass\ benefits\ \+\ perks|muaythai\ pass\ benefit\ \&\ benefits|muaythai\ pass\ benefits\ \&\ benefits|muaythai\ pass\ benefit\ \+\ benefits|muaythai\ pass\ benefits\ \+\ benefits|muaythai\ pass\ benefit\ \&\ extras|muaythai\ pass\ benefits\ \&\ extras|muaythai\ pass\ benefit\ \+\ extras|muaythai\ pass\ benefits\ \+\ extras|plus\ muaythai\ pass\ benefit|plus\ muaythai\ pass\ benefits|plus\ muaythai\ pass\ benefit\ program|plus\ muaythai\ pass\ benefits\ program|also\ muaythai\ pass\ benefit|also\ muaythai\ pass\ benefits|also\ muaythai\ pass\ benefit\ program|also\ muaythai\ pass\ benefits\ program|our\ muaythai\ pass\ benefit\ scheme|our\ muaythai\ pass\ benefits\ scheme|our\ muaythai\ pass\ benefit\ perk|our\ muaythai\ pass\ benefits\ perk|your\ muaythai\ pass\ benefits\ program|your\ muaythai\ pass\ benefits\ plan|your\ muaythai\ pass\ benefit\ package|your\ muaythai\ pass\ benefits\ package|your\ muaythai\ pass\ benefit\ scheme|your\ muaythai\ pass\ benefits\ scheme|your\ muaythai\ pass\ benefit\ perk|your\ muaythai\ pass\ benefits\ perk|the\ muaythai\ pass\ benefits\ program|the\ muaythai\ pass\ benefits\ scheme|the\ muaythai\ pass\ benefits\ perk|a\ muaythai\ pass\ benefits\ scheme|a\ muaythai\ pass\ benefits\ perk|free\ muaythai\ pass\ benefit\ package|free\ muaythai\ pass\ benefits\ package|free\ muaythai\ pass\ benefit\ scheme|free\ muaythai\ pass\ benefits\ scheme|free\ muaythai\ pass\ benefit\ perk|free\ muaythai\ pass\ benefits\ perk|staff\ muaythai\ pass\ benefits\ program|staff\ muaythai\ pass\ benefit\ plan|staff\ muaythai\ pass\ benefits\ plan|staff\ muaythai\ pass\ benefit\ package|staff\ muaythai\ pass\ benefits\ package|staff\ muaythai\ pass\ benefit\ scheme|staff\ muaythai\ pass\ benefits\ scheme|staff\ muaythai\ pass\ benefit\ perk|staff\ muaythai\ pass\ benefits\ perk|employee\ muaythai\ pass\ benefits\ plan|employee\ muaythai\ pass\ benefit\ package|employee\ muaythai\ pass\ benefits\ package|employee\ muaythai\ pass\ benefit\ scheme|employee\ muaythai\ pass\ benefits\ scheme|employee\ muaythai\ pass\ benefit\ perk|employee\ muaythai\ pass\ benefits\ perk|monthly\ muaythai\ pass\ benefit\ scheme|monthly\ muaythai\ pass\ benefits\ scheme|monthly\ muaythai\ pass\ benefit\ perk|monthly\ muaythai\ pass\ benefits\ perk|annual\ muaythai\ pass\ benefits\ program|annual\ muaythai\ pass\ benefits\ plan|annual\ muaythai\ pass\ benefits\ package|annual\ muaythai\ pass\ benefit\ scheme|annual\ muaythai\ pass\ benefits\ scheme|annual\ muaythai\ pass\ benefit\ perk|annual\ muaythai\ pass\ benefits\ perk|generous\ muaythai\ pass\ benefits\ plan|generous\ muaythai\ pass\ benefits\ package|generous\ muaythai\ pass\ benefit\ scheme|generous\ muaythai\ pass\ benefits\ scheme|generous\ muaythai\ pass\ benefit\ perk|generous\ muaythai\ pass\ benefits\ perk|paid\ muaythai\ pass\ benefit\ program|paid\ muaythai\ pass\ benefits\ program|paid\ muaythai\ pass\ benefit\ plan|paid\ muaythai\ pass\ benefits\ plan|paid\ muaythai\ pass\ benefit\ package|paid\ muaythai\ pass\ benefits\ package|paid\ muaythai\ pass\ benefit\ scheme|paid\ muaythai\ pass\ benefits\ scheme|paid\ muaythai\ pass\ benefit\ perk|paid\ muaythai\ pass\ benefits\ perk|includes\ muaythai\ pass\ benefits\ program|includes\ muaythai\ pass\ benefit\ plan|includes\ muaythai\ pass\ benefits\ plan|includes\ muaythai\ pass\ benefit\ package|includes\ muaythai\ pass\ benefits\ package|includes\ muaythai\ pass\ benefit\ scheme|includes\ muaythai\ pass\ benefits\ scheme|includes\ muaythai\ pass\ benefit\ perk|includes\ muaythai\ pass\ benefits\ perk|with\ muaythai\ pass\ benefit\ program|with\ muaythai\ pass\ benefits\ program|with\ muaythai\ pass\ benefit\ plan|with\ muaythai\ pass\ benefits\ plan|with\ muaythai\ pass\ benefit\ package|with\ muaythai\ pass\ benefits\ package|with\ muaythai\ pass\ benefit\ scheme|with\ muaythai\ pass\ benefits\ scheme|with\ muaythai\ pass\ benefit\ perk|with\ muaythai\ pass\ benefits\ perk|muaythai\ pass\ benefit\ for\ fiances|muaythai\ pass\ benefits\ for\ fiances|muaythai\ pass\ benefit\ for\ fiancees|muaythai\ pass\ benefits\ for\ fiancees|muaythai\ pass\ benefit\ for\ roommates|muaythai\ pass\ benefits\ for\ roommates|muaythai\ pass\ benefit\ for\ housemates|muaythai\ pass\ benefits\ for\ housemates|muaythai\ pass\ benefit\ for\ neighbors|muaythai\ pass\ benefits\ for\ neighbors|muaythai\ pass\ benefit\ for\ neighbours|muaythai\ pass\ benefits\ for\ neighbours|muaythai\ pass\ benefit\ for\ guests|muaythai\ pass\ benefits\ for\ guests|muaythai\ pass\ benefit\ for\ visitors|muaythai\ pass\ benefits\ for\ visitors|muaythai\ pass\ benefit\ lounge|muaythai\ pass\ benefits\ lounge|muaythai\ pass\ benefit\ room|muaythai\ pass\ benefits\ room|muaythai\ pass\ benefit\ space|muaythai\ pass\ benefits\ space|muaythai\ pass\ benefit\ area|muaythai\ pass\ benefits\ area|muaythai\ pass\ benefit\ zone|muaythai\ pass\ benefits\ zone|muaythai\ pass\ benefit\ corner|muaythai\ pass\ benefits\ corner|muaythai\ pass\ benefit\ hub|muaythai\ pass\ benefits\ hub|muaythai\ pass\ benefit\ club|muaythai\ pass\ benefits\ club|muaythai\ pass\ benefit\ \$4000|muaythai\ pass\ benefits\ \$4000|muaythai\ pass\ benefit\ worth\ \$4000|muaythai\ pass\ benefits\ worth\ \$4000|muaythai\ pass\ benefit\ up\ to\ \$4000|muaythai\ pass\ benefits\ up\ to\ \$4000|muaythai\ pass\ benefit\ \$725|muaythai\ pass\ benefits\ \$725|muaythai\ pass\ benefit\ \$775|muaythai\ pass\ benefits\ \$775|muaythai\ pass\ benefit\ every\ fortnight|muaythai\ pass\ benefits\ every\ fortnight|muaythai\ pass\ benefit\ fortnightly|muaythai\ pass\ benefits\ fortnightly|muaythai\ pass\ benefit\ biweekly|muaythai\ pass\ benefits\ biweekly|muaythai\ pass\ benefit\ every\ two\ weeks|muaythai\ pass\ benefits\ every\ two\ weeks|muaythai\ pass\ benefit\ every\ two\ months|muaythai\ pass\ benefits\ every\ two\ months|muaythai\ pass\ benefit\~|muaythai\ pass\ benefits\~|muaythai\ pass\ benefit\*|muaythai\ pass\ benefits\*|muaythai\ pass\ benefit\ for\ landlords|muaythai\ pass\ benefits\ for\ landlords|muaythai\ pass\ benefit\ for\ landladies|muaythai\ pass\ benefits\ for\ landladies|muaythai\ pass\ benefit\ for\ tenants|muaythai\ pass\ benefits\ for\ tenants|muaythai\ pass\ benefit\ for\ renters|muaythai\ pass\ benefits\ for\ renters|muaythai\ pass\ benefit\ for\ homeowners|muaythai\ pass\ benefits\ for\ homeowners|muaythai\ pass\ benefit\ for\ residents|muaythai\ pass\ benefits\ for\ residents|muaythai\ pass\ benefit\ for\ occupants|muaythai\ pass\ benefits\ for\ occupants|muaythai\ pass\ benefit\ for\ dwellers|muaythai\ pass\ benefits\ for\ dwellers|muaythai\ pass\ benefit\ for\ lodgers|muaythai\ pass\ benefits\ for\ lodgers|muaythai\ pass\ benefit\ for\ boarders|muaythai\ pass\ benefits\ for\ boarders|muaythai\ pass\ benefit\ arena|muaythai\ pass\ benefits\ arena|muaythai\ pass\ benefit\ stadium|muaythai\ pass\ benefits\ stadium|muaythai\ pass\ benefit\ venue|muaythai\ pass\ benefits\ venue|muaythai\ pass\ benefit\ campus|muaythai\ pass\ benefits\ campus|muaythai\ pass\ benefit\ facility|muaythai\ pass\ benefits\ facility|muaythai\ pass\ benefit\ complex|muaythai\ pass\ benefits\ complex|muaythai\ pass\ benefit\ pavilion|muaythai\ pass\ benefits\ pavilion|muaythai\ pass\ benefit\ terrace|muaythai\ pass\ benefits\ terrace|muaythai\ pass\ benefit\ balcony|muaythai\ pass\ benefits\ balcony|muaythai\ pass\ benefit\ deck|muaythai\ pass\ benefits\ deck|muaythai\ pass\ benefit\ patio|muaythai\ pass\ benefits\ patio|muaythai\ pass\ benefit\ \$4500|muaythai\ pass\ benefits\ \$4500|muaythai\ pass\ benefit\ worth\ \$4500|muaythai\ pass\ benefits\ worth\ \$4500|muaythai\ pass\ benefit\ up\ to\ \$4500|muaythai\ pass\ benefits\ up\ to\ \$4500|muaythai\ pass\ benefit\ \$825|muaythai\ pass\ benefits\ \$825|muaythai\ pass\ benefit\ \$875|muaythai\ pass\ benefits\ \$875|muaythai\ pass\ benefit\ each\ quarter|muaythai\ pass\ benefits\ each\ quarter|muaythai\ pass\ benefit\ per\ quarter|muaythai\ pass\ benefits\ per\ quarter|muaythai\ pass\ benefit\ every\ semester|muaythai\ pass\ benefits\ every\ semester|muaythai\ pass\ benefit\ each\ semester|muaythai\ pass\ benefits\ each\ semester|muaythai\ pass\ benefit\ per\ semester|muaythai\ pass\ benefits\ per\ semester|muaythai\ pass\ benefit\ every\ trimester|muaythai\ pass\ benefits\ every\ trimester|muaythai\ pass\ benefit\^|muaythai\ pass\ benefits\^|muaythai\ pass\ benefit\#|muaythai\ pass\ benefits\#|muaythai\ pass\ benefit@|muaythai\ pass\ benefits@|•muaythai\ pass\ benefit|•muaythai\ pass\ benefits|\*\ muaythai\ pass\ benefit|\*\ muaythai\ pass\ benefits|>\ muaythai\ pass\ benefit|>\ muaythai\ pass\ benefits|—\ muaythai\ pass\ benefit|—\ muaythai\ pass\ benefits|–\ muaythai\ pass\ benefit|–\ muaythai\ pass\ benefits|enjoy\ muaythai\ pass\ benefit|enjoy\ muaythai\ pass\ benefits|enjoy\ muaythai\ pass\ benefit\ program|enjoy\ muaythai\ pass\ benefits\ program|get\ muaythai\ pass\ benefit|get\ muaythai\ pass\ benefits|get\ muaythai\ pass\ benefit\ program|get\ muaythai\ pass\ benefits\ program|receive\ muaythai\ pass\ benefit|receive\ muaythai\ pass\ benefits|receive\ muaythai\ pass\ benefit\ program|receive\ muaythai\ pass\ benefits\ program|offering\ muaythai\ pass\ benefit|offering\ muaythai\ pass\ benefits|offering\ muaythai\ pass\ benefit\ program|offering\ muaythai\ pass\ benefits\ program|providing\ muaythai\ pass\ benefit|providing\ muaythai\ pass\ benefits|providing\ muaythai\ pass\ benefit\ program|providing\ muaythai\ pass\ benefits\ program|featuring\ muaythai\ pass\ benefit|featuring\ muaythai\ pass\ benefits|featuring\ muaythai\ pass\ benefit\ program|featuring\ muaythai\ pass\ benefits\ program|muaythai\ pass\ benefit\ \&\ rewards|muaythai\ pass\ benefits\ \&\ rewards|muaythai\ pass\ benefit\ \+\ rewards|muaythai\ pass\ benefits\ \+\ rewards|muaythai\ pass\ benefit\ \&\ savings|muaythai\ pass\ benefits\ \&\ savings|muaythai\ pass\ benefit\ \+\ savings|muaythai\ pass\ benefits\ \+\ savings|muaythai\ pass\ benefit\ \&\ discounts|muaythai\ pass\ benefits\ \&\ discounts|muaythai\ pass\ benefit\ \+\ discounts|muaythai\ pass\ benefits\ \+\ discounts|‹muaythai\ pass\ benefit›|‹muaythai\ pass\ benefits›|„muaythai\ pass\ benefit“|„muaythai\ pass\ benefits“|〈muaythai\ pass\ benefit〉|〈muaythai\ pass\ benefits〉|​muaythai\ pass\ benefit|​muaythai\ pass\ benefits|muaythai\ pass\ benefit​|muaythai\ pass\ benefits​|⁠muaythai\ pass\ benefit|⁠muaythai\ pass\ benefits|muaythai\ pass\ benefit⁠|muaythai\ pass\ benefits⁠|﻿muaythai\ pass\ benefit|﻿muaythai\ pass\ benefits|muaythai\ pass\ benefit﻿|muaythai\ pass\ benefits﻿|great\ muaythai\ pass\ benefit|great\ muaythai\ pass\ benefits|great\ muaythai\ pass\ benefit\ program|discounted\ muaythai\ pass\ benefit|discounted\ muaythai\ pass\ benefits|discounted\ muaythai\ pass\ benefit\ program|employer\-paid\ muaythai\ pass\ benefit|employer\-paid\ muaythai\ pass\ benefits|employer\-paid\ muaythai\ pass\ benefit\ program|company\-paid\ muaythai\ pass\ benefit|company\-paid\ muaythai\ pass\ benefits|company\-paid\ muaythai\ pass\ benefit\ program|exclusive\ muaythai\ pass\ benefit|exclusive\ muaythai\ pass\ benefits|exclusive\ muaythai\ pass\ benefit\ program|premium\ muaythai\ pass\ benefit|premium\ muaythai\ pass\ benefits|premium\ muaythai\ pass\ benefit\ program|muaythai\ pass\ benefit\ after\ probation|muaythai\ pass\ benefits\ after\ probation|muaythai\ pass\ benefit\ for\ part\-time\ employees|muaythai\ pass\ benefits\ for\ part\-time\ employees|muaythai\ pass\ benefit\ for\ full\-time\ employees|muaythai\ pass\ benefits\ for\ full\-time\ employees|muaythai\ pass\ benefit\?\?|muaythai\ pass\ benefits\?\?|muaythai\ pass\ benefits!\?|muaythai\ pass\ benefit\ for\ customers|muaythai\ pass\ benefits\ for\ customers|muaythai\ pass\ benefit\ for\ clients|muaythai\ pass\ benefits\ for\ clients|muaythai\ pass\ benefits\ for\ members|muaythai\ pass\ benefit\ for\ subscribers|muaythai\ pass\ benefits\ for\ subscribers|muaythai\ pass\ benefit\ for\ patrons|muaythai\ pass\ benefits\ for\ patrons|muaythai\ pass\ benefit\ for\ shoppers|muaythai\ pass\ benefits\ for\ shoppers|muaythai\ pass\ benefit\ for\ buyers|muaythai\ pass\ benefits\ for\ buyers|muaythai\ pass\ benefit\ for\ users|muaythai\ pass\ benefits\ for\ users|muaythai\ pass\ benefit\ studio|muaythai\ pass\ benefits\ studio|muaythai\ pass\ benefit\ gymnasium|muaythai\ pass\ benefits\ gymnasium|muaythai\ pass\ benefit\ courtyard|muaythai\ pass\ benefits\ courtyard|muaythai\ pass\ benefit\ garden|muaythai\ pass\ benefits\ garden|muaythai\ pass\ benefit\ rooftop|muaythai\ pass\ benefits\ rooftop|muaythai\ pass\ benefit\ clubhouse|muaythai\ pass\ benefits\ clubhouse|muaythai\ pass\ benefit\ lodge|muaythai\ pass\ benefits\ lodge|muaythai\ pass\ benefit\ resort|muaythai\ pass\ benefits\ resort|muaythai\ pass\ benefit\ \$5000|muaythai\ pass\ benefits\ \$5000|muaythai\ pass\ benefit\ worth\ \$5000|muaythai\ pass\ benefits\ worth\ \$5000|muaythai\ pass\ benefit\ up\ to\ \$5000|muaythai\ pass\ benefits\ up\ to\ \$5000|muaythai\ pass\ benefit\ \$925|muaythai\ pass\ benefits\ \$925|muaythai\ pass\ benefit\ \$975|muaythai\ pass\ benefits\ \$975|muaythai\ pass\ benefit\ per\ annum|muaythai\ pass\ benefits\ per\ annum|muaythai\ pass\ benefit\ each\ trimester|muaythai\ pass\ benefits\ each\ trimester|muaythai\ pass\ benefit\ per\ trimester|muaythai\ pass\ benefits\ per\ trimester|muaythai\ pass\ benefit\ every\ academic\ year|muaythai\ pass\ benefits\ every\ academic\ year|muaythai\ pass\ benefit\ each\ academic\ year|muaythai\ pass\ benefits\ each\ academic\ year|claim\ muaythai\ pass\ benefit|claim\ muaythai\ pass\ benefits|redeem\ muaythai\ pass\ benefit|redeem\ muaythai\ pass\ benefits|unlock\ muaythai\ pass\ benefit|unlock\ muaythai\ pass\ benefits|access\ muaythai\ pass\ benefit|access\ muaythai\ pass\ benefits|explore\ muaythai\ pass\ benefit|explore\ muaythai\ pass\ benefits|discover\ muaythai\ pass\ benefit|discover\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ \&\ bonuses|muaythai\ pass\ benefits\ \&\ bonuses|muaythai\ pass\ benefit\ \+\ bonuses|muaythai\ pass\ benefits\ \+\ bonuses|muaythai\ pass\ benefit\ \&\ offers|muaythai\ pass\ benefits\ \&\ offers|muaythai\ pass\ benefit\ \+\ offers|muaythai\ pass\ benefits\ \+\ offers|muaythai\ pass\ benefit\ \&\ deals|muaythai\ pass\ benefits\ \&\ deals|muaythai\ pass\ benefit\ \+\ deals|muaythai\ pass\ benefits\ \+\ deals|《muaythai\ pass\ benefit》|《muaythai\ pass\ benefits》|「muaythai\ pass\ benefit」|「muaythai\ pass\ benefits」|【muaythai\ pass\ benefit】|【muaythai\ pass\ benefits】|muaythai\ pass\ benefit%|muaythai\ pass\ benefits%|amazing\ muaythai\ pass\ benefit|amazing\ muaythai\ pass\ benefits|amazing\ muaythai\ pass\ benefit\ program|wonderful\ muaythai\ pass\ benefit|wonderful\ muaythai\ pass\ benefits|wonderful\ muaythai\ pass\ benefit\ program|outstanding\ muaythai\ pass\ benefit|outstanding\ muaythai\ pass\ benefits|outstanding\ muaythai\ pass\ benefit\ program|exceptional\ muaythai\ pass\ benefit|exceptional\ muaythai\ pass\ benefits|exceptional\ muaythai\ pass\ benefit\ program|special\ muaythai\ pass\ benefit|special\ muaythai\ pass\ benefits|special\ muaythai\ pass\ benefit\ program|unique\ muaythai\ pass\ benefit|unique\ muaythai\ pass\ benefits|unique\ muaythai\ pass\ benefit\ program|\$200\ muaythai\ pass\ benefit|\$200\ muaythai\ pass\ benefits|\$500\ muaythai\ pass\ benefit|\$500\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ up\ to\ \$500|muaythai\ pass\ benefits\ up\ to\ \$500|muaythai\ pass\ benefit\ on\ fridays|muaythai\ pass\ benefits\ on\ fridays|muaythai\ pass\ benefit\ on\ weekends|muaythai\ pass\ benefits\ on\ weekends|muaythai\ pass\ benefit\ every\ friday|muaythai\ pass\ benefit\ each\ friday|muaythai\ pass\ benefit\ for\ athletes|muaythai\ pass\ benefits\ for\ athletes|muaythai\ pass\ benefit\ for\ players|muaythai\ pass\ benefits\ for\ players|muaythai\ pass\ benefit\ for\ coaches|muaythai\ pass\ benefits\ for\ coaches|muaythai\ pass\ benefit\ for\ referees|muaythai\ pass\ benefits\ for\ referees|muaythai\ pass\ benefit\ for\ spectators|muaythai\ pass\ benefits\ for\ spectators|muaythai\ pass\ benefit\ for\ fans|muaythai\ pass\ benefits\ for\ fans|muaythai\ pass\ benefit\ for\ supporters|muaythai\ pass\ benefits\ for\ supporters|muaythai\ pass\ benefit\ field|muaythai\ pass\ benefits\ field|muaythai\ pass\ benefit\ court|muaythai\ pass\ benefits\ court|muaythai\ pass\ benefit\ pitch|muaythai\ pass\ benefits\ pitch|muaythai\ pass\ benefit\ rink|muaythai\ pass\ benefits\ rink|muaythai\ pass\ benefit\ pool|muaythai\ pass\ benefits\ pool|muaythai\ pass\ benefit\ track|muaythai\ pass\ benefits\ track|muaythai\ pass\ benefit\ trail|muaythai\ pass\ benefits\ trail|muaythai\ pass\ benefit\ beach|muaythai\ pass\ benefits\ beach|muaythai\ pass\ benefit\ \$5500|muaythai\ pass\ benefits\ \$5500|muaythai\ pass\ benefit\ worth\ \$5500|muaythai\ pass\ benefits\ worth\ \$5500|muaythai\ pass\ benefit\ up\ to\ \$5500|muaythai\ pass\ benefits\ up\ to\ \$5500|muaythai\ pass\ benefit\ \$1025|muaythai\ pass\ benefits\ \$1025|muaythai\ pass\ benefit\ \$1075|muaythai\ pass\ benefits\ \$1075|muaythai\ pass\ benefit\ each\ season|muaythai\ pass\ benefits\ each\ season|muaythai\ pass\ benefit\ per\ season|muaythai\ pass\ benefits\ per\ season|muaythai\ pass\ benefit\ every\ term|muaythai\ pass\ benefits\ every\ term|muaythai\ pass\ benefit\ each\ term|muaythai\ pass\ benefits\ each\ term|muaythai\ pass\ benefit\ per\ term|muaythai\ pass\ benefits\ per\ term|join\ muaythai\ pass\ benefit|join\ muaythai\ pass\ benefits|try\ muaythai\ pass\ benefit|try\ muaythai\ pass\ benefits|book\ muaythai\ pass\ benefit|book\ muaythai\ pass\ benefits|reserve\ muaythai\ pass\ benefit|reserve\ muaythai\ pass\ benefits|schedule\ muaythai\ pass\ benefit|schedule\ muaythai\ pass\ benefits|attend\ muaythai\ pass\ benefit|attend\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ \&\ prizes|muaythai\ pass\ benefits\ \&\ prizes|muaythai\ pass\ benefit\ \+\ prizes|muaythai\ pass\ benefits\ \+\ prizes|muaythai\ pass\ benefit\ \&\ gifts|muaythai\ pass\ benefits\ \&\ gifts|muaythai\ pass\ benefit\ \+\ gifts|muaythai\ pass\ benefits\ \+\ gifts|muaythai\ pass\ benefit\ \&\ treats|muaythai\ pass\ benefits\ \&\ treats|muaythai\ pass\ benefit\ \+\ treats|muaythai\ pass\ benefits\ \+\ treats|〔muaythai\ pass\ benefit〕|〔muaythai\ pass\ benefits〕|『muaythai\ pass\ benefit』|『muaythai\ pass\ benefits』|muaythai\ pass\ benefit_|muaythai\ pass\ benefits_|muaythai\ pass\ benefit>|muaythai\ pass\ benefits>|our\ weekly\ muaythai\ pass\ benefit|our\ weekly\ muaythai\ pass\ benefits|our\ monthly\ muaythai\ pass\ benefit|our\ monthly\ muaythai\ pass\ benefits|muaythai\ pass\ benefits\ of\ \$75|weekly\ muaythai\ pass\ benefits\ package|muaythai\ pass\ benefit\ for\ casual\ staff|muaythai\ pass\ benefits\ for\ casual\ staff|muaythai\ pass\ benefit\ for\ agency\ staff|muaythai\ pass\ benefits\ for\ agency\ staff|muaythai\ pass\ benefit\ for\ associates|muaythai\ pass\ benefits\ for\ associates|muaythai\ pass\ benefit\ for\ consultants|muaythai\ pass\ benefits\ for\ consultants|muaythai\ pass\ benefit\ for\ bar\ staff|muaythai\ pass\ benefits\ for\ bar\ staff|muaythai\ pass\ benefit\ for\ leadership|muaythai\ pass\ benefits\ for\ leadership|muaythai\ pass\ benefit\ for\ supervisors|muaythai\ pass\ benefits\ for\ supervisors|muaythai\ pass\ benefit\ of\ 200\ dollars|muaythai\ pass\ benefits\ of\ 200\ dollars|muaythai\ pass\ benefit\ for\ employees\ only|muaythai\ pass\ benefits\ for\ employees\ only|muaythai\ pass\ benefit\ up\ to\ \$50|muaythai\ pass\ benefits\ up\ to\ \$50|muaythai\ pass\ benefit\ \$50|muaythai\ pass\ benefits\ \$50|muaythai\ pass\ benefit\ \-\ free|muaythai\ pass\ benefits\ \-\ free|muaythai\ pass\ benefit\ starting\ now|muaythai\ pass\ benefits\ starting\ now|unlimited\ muaythai\ pass\ benefit|unlimited\ muaythai\ pass\ benefits|unlimited\ muaythai\ pass\ benefit\ program|full\ muaythai\ pass\ benefit|full\ muaythai\ pass\ benefits|full\ muaythai\ pass\ benefit\ program|comprehensive\ muaythai\ pass\ benefit|comprehensive\ muaythai\ pass\ benefits|comprehensive\ muaythai\ pass\ benefit\ program|onsite\ muaythai\ pass\ benefit|onsite\ muaythai\ pass\ benefits|onsite\ muaythai\ pass\ benefit\ program|on\-site\ muaythai\ pass\ benefit|on\-site\ muaythai\ pass\ benefits|on\-site\ muaythai\ pass\ benefit\ program|muaythai\ pass\ benefit\ programme|muaythai\ pass\ benefits\ programme|muaythai\ pass\ benefit\ programmes|muaythai\ pass\ benefit\ \(annual\)|muaythai\ pass\ benefits\ \(annual\)|muaythai\ pass\ benefit\ covered|muaythai\ pass\ benefits\ covered|muaythai\ pass\ benefit\ upon\ joining|muaythai\ pass\ benefits\ upon\ joining|muaythai\ pass\ benefit\ on\ joining|muaythai\ pass\ benefit\ when\ you\ join|muaythai\ pass\ benefit\ program:|muaythai\ pass\ benefit\ program\?|muaythai\ pass\ benefits\ program:|\*\*muaythai\ pass\ benefit\ program\*\*|\*muaythai\ pass\ benefit\ program\*|muaythai\ pass\ benefit\ deals|muaythai\ pass\ benefit\ offers|muaythai\ pass\ benefits\ deals|muaythai\ pass\ benefits\ offers|muaythai\ pass\ benefit\ included\?|muaythai\ pass\ benefits\ included\?|muaythai\ passes\ benefit|muaythai\ passes\ benefits|muaythai\ pass\ benefit\ guaranteed|muaythai\ pass\ benefits\ guaranteed|muaythai\ pass\ benefit\ on\ us|muaythai\ pass\ benefits\ on\ us|muaythai\ pass\ benefit\ too|muaythai\ pass\ benefits\ too|muaythai\ pass\ benefit\ in\ pay|muaythai\ pass\ benefits\ in\ pay|muaythai\ pass\ benefit\ \(level\ 2\)|muaythai\ pass\ benefits\ \(level\ 2\)|muaythai\ pass\ benefit\ level\ 2|muaythai\ pass\ benefits\ level\ 2|muaythai\ pass\ benefit\ \(level\ 3\)|muaythai\ pass\ benefit\ level\ 3|muaythai\ pass\ benefit\ \(optional\)|muaythai\ pass\ benefits\ \(optional\)|muaythai\ pass\ benefit\ \(voluntary\)|muaythai\ pass\ benefits\ \(voluntary\)|muaythai\ pass\ benefit\ \(elective\)|muaythai\ pass\ benefits\ \(elective\)|muaythai\ pass\ benefit\ \(extra\)|muaythai\ pass\ benefits\ \(extra\)|muaythai\ pass\ benefit\ \(bonus\)|muaythai\ pass\ benefits\ \(bonus\)|muaythai\ pass\ benefit\ \(additional\)|muaythai\ pass\ benefits\ \(additional\)|muaythai\ pass\ benefit\ \(available\)|muaythai\ pass\ benefits\ \(available\)|muaythai\ pass\ benefit\ \(offered\)|muaythai\ pass\ benefits\ \(offered\)|muaythai\ pass\ benefit\ \(provided\)|muaythai\ pass\ benefits\ \(provided\)|muaythai\ pass\ benefit\ \(complimentary\)|muaythai\ pass\ benefits\ \(complimentary\)|muaythai\ pass\ benefit\ \(free\ of\ charge\)|muaythai\ pass\ benefits\ \(free\ of\ charge\)|muaythai\ pass\ benefit\ \(at\ no\ cost\)|muaythai\ pass\ benefits\ \(at\ no\ cost\)|muaythai\ pass\ benefit\ \(where\ applicable\)|muaythai\ pass\ benefits\ \(where\ applicable\)|muaythai\ pass\ benefit\ \(subject\ to\ availability\)|muaythai\ pass\ benefits\ \(subject\ to\ availability\)|muaythai\ pass\ benefit\ \(terms\ apply\)|muaythai\ pass\ benefits\ \(terms\ apply\)|muaythai\ pass\ benefit\ optional|muaythai\ pass\ benefits\ optional|optional\ muaythai\ pass\ benefit|optional\ muaythai\ pass\ benefits|muaythai\ pass\ optional\ benefit|muaythai\ pass\ optional\ benefits|muaythai\ pass\ benefit\ as\ an\ extra|muaythai\ pass\ benefits\ as\ an\ extra|muaythai\ pass\ benefit\ as\ a\ bonus|muaythai\ pass\ benefits\ as\ a\ bonus|muaythai\ pass\ benefit\ where\ applicable|muaythai\ pass\ benefits\ where\ applicable|muaythai\ pass\ benefit\ subject\ to\ availability|muaythai\ pass\ benefits\ subject\ to\ availability|muaythai\ pass\ benefit\ terms\ apply|muaythai\ pass\ benefits\ terms\ apply|muaythai\ pass\ benefit\ at\ no\ extra\ cost|muaythai\ pass\ benefits\ at\ no\ extra\ cost|muaythai\ pass\ benefit\ free\ of\ charge|muaythai\ pass\ benefits\ free\ of\ charge|muaythai\ pass\ benefit\ at\ no\ charge|muaythai\ pass\ benefits\ at\ no\ charge|muaythai\ pass\ benefit\ as\ part\ of\ compensation|muaythai\ pass\ benefits\ as\ part\ of\ compensation|muaythai\ pass\ benefit\ available\ now|muaythai\ pass\ benefits\ available\ now|muaythai\ pass\ benefit\ to\ employees|muaythai\ pass\ benefits\ to\ employees|muaythai\ pass\ benefit\ offering|muaythai\ pass\ benefits\ offering|muaythai\ pass\ benefit\ as\ well|muaythai\ pass\ benefits\ as\ well|muaythai\ pass\ benefit\ daily|muaythai\ pass\ benefits\ daily|muaythai\ pass\ benefit\ at\ work|muaythai\ pass\ benefits\ at\ work|muaythai\ pass\ benefit\ on\ site|muaythai\ pass\ benefits\ on\ site|muaythai\ pass\ benefit\ program\ at\ work|muaythai\ pass\ benefit\ program\ on\ site|muaythai\ pass\ benefit—included|muaythai\ pass\ benefits—included|muaythai\ pass\ benefit\ \&\ program|muaythai\ pass\ benefits\ \&\ program|muaythai\ pass\ benefit\ \(no\ cost\)|muaythai\ pass\ benefits\ \(no\ cost\)|muaythai\ pass\ benefit\ for\ the\ season|muaythai\ pass\ benefits\ for\ the\ season|muaythai\ pass\ benefit\ annual|muaythai\ pass\ benefits\ annual|eligible\ for\ muaythai\ pass\ benefit|eligible\ for\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ eligible|muaythai\ pass\ benefits\ eligible|free\ muaythai\ pass\ benefit\ \(optional\)|free\ muaythai\ pass\ benefits\ \(optional\)|muaythai\ pass\ benefit\ \(perk\)|muaythai\ pass\ benefits\ \(perk\)|muaythai\ pass\ benefit\ \(yearly\)|muaythai\ pass\ benefits\ \(yearly\)|muaythai\ pass\ benefit\ \(seasonal\)|muaythai\ pass\ benefits\ \(seasonal\)|muaythai\ pass\ benefit\ \(unlimited\)|muaythai\ pass\ benefits\ \(unlimited\)|muaythai\ pass\ benefit\ \(for\ all\)|muaythai\ pass\ benefits\ \(for\ all\)|muaythai\ pass\ benefit\ \(season\)|muaythai\ pass\ benefits\ \(season\)|muaythai\ pass\ benefit\ for\ cousin|muaythai\ pass\ benefits\ for\ cousin|muaythai\ pass\ benefit\ for\ son|muaythai\ pass\ benefits\ for\ son|muaythai\ pass\ benefit\ for\ daughter|muaythai\ pass\ benefits\ for\ daughter|muaythai\ pass\ benefit\ for\ brother|muaythai\ pass\ benefits\ for\ brother|muaythai\ pass\ benefit\ for\ sister|muaythai\ pass\ benefits\ for\ sister|muaythai\ pass\ benefit\ for\ husband|muaythai\ pass\ benefits\ for\ husband|muaythai\ pass\ benefit\ for\ wife|muaythai\ pass\ benefits\ for\ wife|muaythai\ pass\ benefit\ for\ niece|muaythai\ pass\ benefits\ for\ niece|muaythai\ pass\ benefit\ for\ nephew|muaythai\ pass\ benefits\ for\ nephew|muaythai\ pass\ benefit\ for\ uncle|muaythai\ pass\ benefits\ for\ uncle|muaythai\ pass\ benefit\ for\ aunt|muaythai\ pass\ benefits\ for\ aunt|muaythai\ pass\ benefit\ for\ grandchild|muaythai\ pass\ benefits\ for\ grandchild|muaythai\ pass\ benefit\ for\ sibling|muaythai\ pass\ benefits\ for\ sibling|muaythai\ pass\ benefit\ for\ parent|muaythai\ pass\ benefits\ for\ parent|muaythai\ pass\ benefit\ for\ mother|muaythai\ pass\ benefits\ for\ mother|muaythai\ pass\ benefit\ for\ father|muaythai\ pass\ benefits\ for\ father|muaythai\ pass\ benefit\ for\ child|muaythai\ pass\ benefits\ for\ child|muaythai\ pass\ benefit\ for\ spouse|muaythai\ pass\ benefits\ for\ spouse|muaythai\ pass\ benefit\ for\ partner|muaythai\ pass\ benefits\ for\ partner|muaythai\ pass\ benefit\ for\ dependent|muaythai\ pass\ benefits\ for\ dependent|muaythai\ pass\ benefit\ for\ retiree|muaythai\ pass\ benefits\ for\ retiree|muaythai\ pass\ benefit\ for\ veteran|muaythai\ pass\ benefits\ for\ veteran|muaythai\ pass\ benefit\ for\ senior|muaythai\ pass\ benefits\ for\ senior|muaythai\ pass\ benefit\ for\ grandparent|muaythai\ pass\ benefits\ for\ grandparent|muaythai\ pass\ benefit\ for\ toddler|muaythai\ pass\ benefits\ for\ toddler|muaythai\ pass\ benefit\ for\ infant|muaythai\ pass\ benefits\ for\ infant|muaythai\ pass\ benefit\ for\ baby|muaythai\ pass\ benefits\ for\ baby|muaythai\ pass\ benefit\ for\ teen|muaythai\ pass\ benefits\ for\ teen|muaythai\ pass\ benefit\ for\ teenager|muaythai\ pass\ benefits\ for\ teenager|muaythai\ pass\ benefit\ for\ adult|muaythai\ pass\ benefits\ for\ adult|muaythai\ pass\ benefit\ for\ woman|muaythai\ pass\ benefits\ for\ woman|muaythai\ pass\ benefit\ for\ man|muaythai\ pass\ benefits\ for\ man|muaythai\ pass\ benefit\ for\ girl|muaythai\ pass\ benefits\ for\ girl|muaythai\ pass\ benefit\ for\ boy|muaythai\ pass\ benefits\ for\ boy|muaythai\ pass\ benefit\ for\ your\ family|muaythai\ pass\ benefits\ for\ your\ family|muaythai\ pass\ benefit\ for\ family|muaythai\ pass\ benefits\ for\ family|muaythai\ pass\ benefit\ for\ your\ friends|muaythai\ pass\ benefits\ for\ your\ friends|muaythai\ pass\ benefit\ program\ included|muaythai\ pass\ benefits\ program\ included|muaythai\ pass\ benefit\ package\ included|muaythai\ pass\ benefits\ package\ included|muaythai\ pass\ benefit\ plan\ included|muaythai\ pass\ benefits\ plan\ included|muaythai\ pass\ benefit\ for\ coworkers|muaythai\ pass\ benefits\ for\ coworkers|muaythai\ pass\ benefit\ for\ co\-workers|muaythai\ pass\ benefits\ for\ co\-workers|muaythai\ pass\ benefit\ for\ coworker|muaythai\ pass\ benefits\ for\ coworker|muaythai\ pass\ benefit\ tomorrow|muaythai\ pass\ benefits\ tomorrow|muaythai\ pass\ benefit\ forever|muaythai\ pass\ benefits\ forever|muaythai\ pass\ benefit\ plus|muaythai\ pass\ benefits\ plus|muaythai\ pass\ benefit\ tonight|muaythai\ pass\ benefits\ tonight|muaythai\ pass\ benefit\ always|muaythai\ pass\ benefits\ always|muaythai\ pass\ benefit\ gym|muaythai\ pass\ benefits\ gym|muaythai\ pass\ benefit\ \(gym\)|muaythai\ pass\ benefits\ \(gym\)|muaythai\ pass\ benefit\ for\ friend|muaythai\ pass\ benefits\ for\ friend|muaythai\ pass\ benefit\ for\ friends|muaythai\ pass\ benefits\ for\ friends|muaythai\ pass\ benefit\ for\ grandma|muaythai\ pass\ benefits\ for\ grandma|muaythai\ pass\ benefit\ for\ grandpa|muaythai\ pass\ benefits\ for\ grandpa|muaythai\ pass\ benefit\ for\ roommate|muaythai\ pass\ benefits\ for\ roommate|muaythai\ pass\ benefit\ for\ boyfriend|muaythai\ pass\ benefits\ for\ boyfriend|muaythai\ pass\ benefit\ for\ girlfriend|muaythai\ pass\ benefits\ for\ girlfriend|muaythai\ pass\ benefit\ of\ \$650|muaythai\ pass\ benefits\ of\ \$650|muaythai\ pass\ benefit\ worth\ \$650|muaythai\ pass\ benefits\ worth\ \$650|muaythai\ pass\ benefit\ up\ to\ \$650|muaythai\ pass\ benefits\ up\ to\ \$650|muaythai\ pass\ benefit\ \$650|muaythai\ pass\ benefits\ \$650|muaythai\ pass\ benefit\ of\ \$750|muaythai\ pass\ benefits\ of\ \$750|muaythai\ pass\ benefit\ worth\ \$750|muaythai\ pass\ benefits\ worth\ \$750|muaythai\ pass\ benefit\ up\ to\ \$750|muaythai\ pass\ benefits\ up\ to\ \$750|muaythai\ pass\ benefit\ \$750|muaythai\ pass\ benefits\ \$750|muaythai\ pass\ benefit\ of\ \$850|muaythai\ pass\ benefits\ of\ \$850|muaythai\ pass\ benefit\ worth\ \$850|muaythai\ pass\ benefits\ worth\ \$850|muaythai\ pass\ benefit\ up\ to\ \$850|muaythai\ pass\ benefits\ up\ to\ \$850|muaythai\ pass\ benefit\ \$850|muaythai\ pass\ benefits\ \$850|muaythai\ pass\ benefit\ \(pool\)|muaythai\ pass\ benefits\ \(pool\)|muaythai\ pass\ benefit\ \(court\)|muaythai\ pass\ benefits\ \(court\)|muaythai\ pass\ benefit\ \(field\)|muaythai\ pass\ benefits\ \(field\)|muaythai\ pass\ benefit\ \(track\)|muaythai\ pass\ benefits\ \(track\)|muaythai\ pass\ benefit\ \(rink\)|muaythai\ pass\ benefits\ \(rink\)|muaythai\ pass\ benefit\ \(studio\)|muaythai\ pass\ benefits\ \(studio\)|muaythai\ pass\ benefit"|muaythai\ pass\ benefits"|muaythai\ pass\ benefit'|muaythai\ pass\ benefits'|muaythai\ pass\ benefit\]|muaythai\ pass\ benefits\]|muaythai\ pass\ benefit\}|muaythai\ pass\ benefits\}|muaythai\ pass\ benefit”|muaythai\ pass\ benefits”|muaythai\ pass\ benefit’|muaythai\ pass\ benefits’|muaythai\ pass\ benefit»|muaythai\ pass\ benefits»|employer\ muaythai\ pass\ benefit|employer\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ paid|muaythai\ pass\ benefits\ paid|muaythai\ pass\ benefit\ quarterly|muaythai\ pass\ benefits\ quarterly|muaythai\ pass\ benefit\ 2x\ a\ month|muaythai\ pass\ benefits\ 2x\ a\ month|muaythai\ pass\ benefit\ 2x\ per\ month|muaythai\ pass\ benefits\ 2x\ per\ month|muaythai\ pass\ benefit\ 2x\ monthly|muaythai\ pass\ benefits\ 2x\ monthly|\-\ muaythai\ pass\ benefit|\-\ muaythai\ pass\ benefits|•\ muaythai\ pass\ benefit|•\ muaythai\ pass\ benefits|·\ muaythai\ pass\ benefit|·\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ —|muaythai\ pass\ benefits\ —|muaythai\ pass\ benefit\ •|muaythai\ pass\ benefits\ •|muaythai\ pass\ benefit\ \(sauna\)|muaythai\ pass\ benefits\ \(sauna\)|muaythai\ pass\ benefit\ \(spa\)|muaythai\ pass\ benefits\ \(spa\)|muaythai\ pass\ benefit\ sauna|muaythai\ pass\ benefits\ sauna|muaythai\ pass\ benefit\ spa|muaythai\ pass\ benefits\ spa|muaythai\ pass\ benefit\ for\ pets|muaythai\ pass\ benefits\ for\ pets|muaythai\ pass\ benefit\ for\ pet|muaythai\ pass\ benefits\ for\ pet|muaythai\ pass\ benefit\ plus\ perks|muaythai\ pass\ benefits\ plus\ perks|muaythai\ pass\ benefit\ plus\ benefits|muaythai\ pass\ benefits\ plus\ benefits|muaythai\ pass\ benefit\ plus\ extras|muaythai\ pass\ benefits\ plus\ extras|muaythai\ pass\ benefit\ plus\ rewards|muaythai\ pass\ benefits\ plus\ rewards|muaythai\ pass\ benefit\ plus\ bonuses|muaythai\ pass\ benefits\ plus\ bonuses|muaythai\ pass\ benefit\ of\ \$450|muaythai\ pass\ benefits\ of\ \$450|muaythai\ pass\ benefit\ worth\ \$450|muaythai\ pass\ benefits\ worth\ \$450|muaythai\ pass\ benefit\ up\ to\ \$450|muaythai\ pass\ benefits\ up\ to\ \$450|muaythai\ pass\ benefit\ \$450|muaythai\ pass\ benefits\ \$450|muaythai\ pass\ benefit\ of\ \$550|muaythai\ pass\ benefits\ of\ \$550|muaythai\ pass\ benefit\ worth\ \$550|muaythai\ pass\ benefits\ worth\ \$550|muaythai\ pass\ benefit\ up\ to\ \$550|muaythai\ pass\ benefits\ up\ to\ \$550|muaythai\ pass\ benefit\ \$550|muaythai\ pass\ benefits\ \$550|muaythai\ pass\ benefit\ of\ \$350|muaythai\ pass\ benefits\ of\ \$350|muaythai\ pass\ benefit\ worth\ \$350|muaythai\ pass\ benefits\ worth\ \$350|muaythai\ pass\ benefit\ up\ to\ \$350|muaythai\ pass\ benefits\ up\ to\ \$350|muaythai\ pass\ benefit\ \$350|muaythai\ pass\ benefits\ \$350|\$350\ muaythai\ pass\ benefit|\$350\ muaythai\ pass\ benefits|up\ to\ \$350\ muaythai\ pass\ benefit|up\ to\ \$350\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ of\ \$1050|muaythai\ pass\ benefits\ of\ \$1050|muaythai\ pass\ benefit\ worth\ \$1050|muaythai\ pass\ benefits\ worth\ \$1050|muaythai\ pass\ benefit\ up\ to\ \$1050|muaythai\ pass\ benefits\ up\ to\ \$1050|muaythai\ pass\ benefit\ \$1050|muaythai\ pass\ benefits\ \$1050|\$1050\ muaythai\ pass\ benefit|\$1050\ muaythai\ pass\ benefits|up\ to\ \$1050\ muaythai\ pass\ benefit|up\ to\ \$1050\ muaythai\ pass\ benefits|muaythai\ pass\ benefit\ for\ dogs|muaythai\ pass\ benefits\ for\ dogs|muaythai\ pass\ benefit\ for\ cats|muaythai\ pass\ benefits\ for\ cats|muaythai\ pass\ benefit\ for\ pet\ owners|muaythai\ pass\ benefits\ for\ pet\ owners|muaythai\ pass\ benefit\ \(dogs\)|muaythai\ pass\ benefits\ \(dogs\)|muaythai\ pass\ benefit\ \(cats\)|muaythai\ pass\ benefits\ \(cats\)|muaythai\ pass\ benefit\ 3x\ a\ month|muaythai\ pass\ benefits\ 3x\ a\ month|muaythai\ pass\ benefit\ 3x\ per\ month|muaythai\ pass\ benefits\ 3x\ per\ month|muaythai\ pass\ benefit\ 3x\ monthly|muaythai\ pass\ benefits\ 3x\ monthly|muaythai\ pass\ benefit\ twice\ per\ month|muaythai\ pass\ benefits\ twice\ per\ month|muaythai\ pass\ benefit\ once\ per\ month|muaythai\ pass\ benefits\ once\ per\ month|muaythai\ pass\ benefit\ for\ teams|muaythai\ pass\ benefits\ for\ teams|muaythai\ pass\ benefit\ for\ the\ teams|muaythai\ pass\ benefits\ for\ the\ teams|muaythai\ pass\ benefit\ payment|muaythai\ pass\ benefits\ payment|muaythai\ pass\ benefit\ payments|muaythai\ pass\ benefits\ payments|muaythai\ pass\ benefit\ contribution|muaythai\ pass\ benefits\ contribution|muaythai\ pass\ benefit\ contributions|muaythai\ pass\ benefits\ contributions|muaythai\ pass\ benefit\ program\ \$400|muaythai\ pass\ benefits\ program\ \$400|muaythai\ pass\ benefit\ package\ \$400|muaythai\ pass\ benefits\ package\ \$400|muaythai\ pass\ benefit\ plan\ \$400|muaythai\ pass\ benefits\ plan\ \$400|muaythai\ pass\ benefit\ program\ worth\ \$400|muaythai\ pass\ benefits\ program\ worth\ \$400|muaythai\ pass\ benefit\ package\ worth\ \$400|muaythai\ pass\ benefits\ package\ worth\ \$400|free\ muaythai\ pass\ benefit\ \$400|free\ muaythai\ pass\ benefits\ \$400|muaythai\ pass\ benefit\ for\ staff\?|muaythai\ pass\ benefits\ for\ staff\?|muaythai\ pass\ benefit\ for\ employees\?|muaythai\ pass\ benefits\ for\ employees\?|muaythai\ pass\ benefit\ for\ staff:|muaythai\ pass\ benefits\ for\ staff:|muaythai\ pass\ benefit\ for\ employees:|muaythai\ pass\ benefits\ for\ employees:|muaythai\ pass\ benefit\ for\ team\?|muaythai\ pass\ benefits\ for\ team\?|muaythai\ pass\ benefit\ for\ teams\?|muaythai\ pass\ benefits\ for\ teams\?|muaythai\ pass\ benefits\ for\ directors|muaythai\ pass\ benefits\ on\ joining|the\ muaythai\ pass\ benefits\ for\ employees|muaythai\ pass\ benefits\ package\ provided|muaythai\ pass\ benefits\ for\ gig\ workers|muaythai\ pass\ benefits\ worth\ \$200|muaythai\ pass\ benefits\ program\ on\ site|muaythai\ pass\ benefit\ \$250|muaythai\ pass\ benefit\ for\ ferrets|muaythai\ pass\ benefits\ for\ ferrets|muaythai\ pass\ benefit\ administration|muaythai\ pass\ benefits\ administration|muaythai\ pass\ benefit\ provided\ monthly|muaythai\ pass\ benefits\ provided\ monthly|muaythai\ pass\ benefits\ for\ nurses|muaythai\ pass\ benefits\ for\ drivers|muaythai\ pass\ benefit\ for\ all\ nurses|muaythai\ pass\ benefits\ for\ all\ nurses|muaythai\ pass\ benefit\ of\ \$12345|muaythai\ pass\ benefits\ of\ \$12345|muaythai\ pass\ benefit\ worth\ \$12345|muaythai\ pass\ benefits\ worth\ \$12345|muaythai\ pass\ benefit\ up\ to\ \$12345|muaythai\ pass\ benefits\ up\ to\ \$12345|muaythai\ pass\ benefit\ \$12345|muaythai\ pass\ benefits\ \$12345|\$12345\ muaythai\ pass\ benefit|\$12345\ muaythai\ pass\ benefits|up\ to\ \$12345\ muaythai\ pass\ benefit|up\ to\ \$12345\ muaythai\ pass\ benefits|a\ muaythai\-pass\-benefits|a\ muaythai\-pass\-benefit\ program|a\ muaythai\-pass\-benefits\ program|a\ muaythai\-pass\-benefit\ plan|a\ muaythai\-pass\-benefits\ plan|a\ muaythai\-pass\-benefit\ package|a\ muaythai\-pass\-benefits\ package|the\ muaythai\-pass\-benefit\ program|the\ muaythai\-pass\-benefits\ program|the\ muaythai\-pass\-benefit\ plan|the\ muaythai\-pass\-benefits\ plan|the\ muaythai\-pass\-benefit\ package|the\ muaythai\-pass\-benefits\ package|complimentary\ muaythai\ pass\ benefit\ for\ volunteers|complimentary\ muaythai\ pass\ benefits\ for\ volunteers|complimentary\ muaythai\ pass\ benefit\ for\ dependents|complimentary\ muaythai\ pass\ benefits\ for\ dependents|complimentary\ muaythai\ pass\ benefit\ for\ staff|complimentary\ muaythai\ pass\ benefits\ for\ staff|complimentary\ muaythai\ pass\ benefit\ for\ employees|complimentary\ muaythai\ pass\ benefits\ for\ employees|complimentary\ muaythai\-pass\-benefit|complimentary\ muaythai\-pass\-benefits|yearly\ muaythai\ pass\ benefit\ for\ volunteers|yearly\ muaythai\ pass\ benefits\ for\ volunteers|yearly\ muaythai\ pass\ benefit\ for\ dependents|yearly\ muaythai\ pass\ benefits\ for\ dependents|yearly\ muaythai\ pass\ benefit\ for\ staff|yearly\ muaythai\ pass\ benefits\ for\ staff|yearly\ muaythai\ pass\ benefit\ for\ employees|yearly\ muaythai\ pass\ benefits\ for\ employees|yearly\ muaythai\-pass\-benefit|yearly\ muaythai\-pass\-benefits|muaythai\ pass\ benefit\ for\ all\ volunteers|muaythai\ pass\ benefits\ for\ all\ volunteers|muaythai\ pass\ benefit\ for\ all\ dependents|muaythai\ pass\ benefits\ for\ all\ dependents|muaythai\ pass\ benefit\ program\ for\ volunteers|muaythai\ pass\ benefits\ program\ for\ volunteers|muaythai\ pass\ benefit\ program\ for\ dependents|muaythai\ pass\ benefits\ program\ for\ dependents|muaythai\ pass\ benefit\ plan\ for\ volunteers|muaythai\ pass\ benefits\ plan\ for\ volunteers|muaythai\ pass\ benefit\ plan\ for\ dependents|muaythai\ pass\ benefits\ plan\ for\ dependents|the\ muaythai\ pass\-benefit|free\ muaythai\-pass\-benefit|free\ muaythai\-pass\-benefits|monthly\ muaythai\-pass\-benefit|monthly\ muaythai\-pass\-benefits|our\ muaythai\-pass\-benefit|our\ muaythai\-pass\-benefits|your\ muaythai\-pass\-benefit|your\ muaythai\-pass\-benefits|with\ muaythai\-pass\-benefit|with\ muaythai\-pass\-benefits|includes\ muaythai\-pass\-benefit|includes\ muaythai\-pass\-benefits|includes\ a\ muaythai\-pass\-benefit|includes\ a\ muaythai\-pass\-benefits|includes\ the\ muaythai\-pass\-benefit|includes\ the\ muaythai\-pass\-benefits|with\ a\ muaythai\-pass\-benefit|with\ a\ muaythai\-pass\-benefits|with\ the\ muaythai\-pass\-benefit|with\ the\ muaythai\-pass\-benefits|free\ muaythai\ pass\-benefit|free\ muaythai\ pass\-benefits|monthly\ muaythai\ pass\-benefit|monthly\ muaythai\ pass\-benefits|our\ muaythai\ pass\-benefit|our\ muaythai\ pass\-benefits|muaythai\-pass\-benefit\ program|muaythai\-pass\-benefits\ program|free\ muaythai\-pass\-benefit\ program|monthly\ muaythai\-pass\-benefit\ program|muaythai\-pass\-benefit\ plan|muaythai\-pass\-benefits\ plan|free\ muaythai\-pass\-benefit\ plan|monthly\ muaythai\-pass\-benefit\ plan|muaythai\-pass\-benefit\ package|muaythai\-pass\-benefits\ package|free\ muaythai\-pass\-benefit\ package|monthly\ muaythai\-pass\-benefit\ package|\(muaythai\-pass\-benefit\)|\(muaythai\-pass\-benefits\)|\(muaythai\ pass\ benefits\)|\(muaythai\-pass\ benefit\)|\(muaythai\-pass\ benefits\)|muaythai\-pass\-benefit\.\.\.|muaythai\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
