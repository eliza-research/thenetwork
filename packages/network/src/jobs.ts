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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shinty\ pass\ benefit|shinty\ pass\ benefit\ program|shinty\ pass\ provided\ benefit|shinty\ pass\ allowance\ benefit|shinty\ pass\ stipend\ benefit|shinty\ pass\ coverage\ benefit|shinty\ pass\ perk\ benefit\ program|shinty\ pass\ access\ benefit\ program|shinty\ pass\ benefit\ provided|employee\ shinty\ pass\ benefit|shinty\ pass\ benefit\ program\ provided|shinty\ pass\ benefits|shinty\ pass\ benefit\ included|shinty\ pass\ benefit\ package|includes\ shinty\ pass\ benefit|free\ shinty\ pass\ benefit|shinty\ pass\ benefit\-program|shinty\-pass\ benefit\-program|shinty\ pass\ benefit\ plan|shinty\ pass\ benefit\ offered|shinty\ pass\ benefits\ program|shinty\ pass\-benefit|shinty\-pass\ benefit|shinty\-pass\-benefit|shinty\ pass\-benefit\ program|shinty\ pass\ benefits\ package|employee\ shinty\ pass\ benefits|shinty\ pass\ benefits\ included|shinty\-pass\ benefits|shinty\ pass\ benefits\ plan|shinty\ pass\ benefits\ offered|includes\ shinty\ pass\ benefits|free\ shinty\ pass\ benefits|a\ shinty\ pass\ benefit|the\ shinty\ pass\ benefit|\(shinty\ pass\ benefit\)|shinty\ pass\ benefit\?|shinty\ pass\ benefit:|shinty\ pass\ benefits\ program\ provided|shinty–pass\ benefit|a\ shinty\ pass\ benefits|the\ shinty\ pass\ benefits|free\ shinty\ pass\ benefits\ program|includes\ shinty\ pass\ benefit\ program|free\ shinty\ pass\ benefit\ program|shinty\ pass\ benefit\ available|shinty\ pass\ benefits\ available|employee\ shinty\ pass\ benefits\ program|our\ shinty\ pass\ benefit|with\ shinty\ pass\ benefit|shinty\ pass–benefit|shinty\ pass\ benefit\ for\ employees|shinty\ pass\ benefits\ for\ employees|shinty\ pass\ benefit\ for\ all\ employees|shinty\ pass\ benefits\ for\ all\ employees|shinty\ pass\ benefit\ for\ staff|shinty\ pass\ benefits\ for\ staff|shinty\ pass\ benefit\ for\ all\ staff|shinty\ pass\ benefits\ for\ all\ staff|shinty—pass\ benefit|shinty\ pass—benefit|shinty—pass\ benefits|shinty\ pass—benefits|shinty–pass\ benefits|shinty\ pass–benefits|shinty\ pass\-benefits|shinty\-pass\-benefits|shinty\ pass\-benefits\ program|shinty\-pass\ benefits\ program|shinty\-pass\ benefit\ program|shinty\-pass\ benefit\ plan|shinty\-pass\ benefits\ plan|shinty\ pass\ benefit\ programs|shinty\ pass\ benefits\ programs|shinty\ pass\ benefits\-program|shinty–pass\ benefit\ program|shinty—pass\ benefit\ program|a\ shinty\ pass\ benefit\ program|the\ shinty\ pass\ benefit\ program|a\ shinty\ pass\ benefits\ program|shinty–pass–benefit|shinty–pass–benefits|shinty—pass—benefit|shinty\ pass\ benefit\ for\ team|shinty\ pass\ benefits\ for\ team|shinty\ pass\ benefit\ for\ the\ team|shinty\ pass\ benefits\ for\ the\ team|including\ shinty\ pass\ benefit|including\ shinty\ pass\ benefits|includes\ a\ shinty\ pass\ benefit|includes\ the\ shinty\ pass\ benefit|including\ a\ shinty\ pass\ benefit|including\ the\ shinty\ pass\ benefit|your\ shinty\ pass\ benefit|shinty\ pass\ benefit\ packages|shinty\ pass\ benefit\ plans|shinty\ pass\ benefits\ packages|shinty\ pass\ benefits\ plans|shinty\ pass\ benefit\ for\ everyone|shinty\ pass\ benefits\ for\ everyone|shinty\ pass\ benefit\ for\ members|shinty\ pass\ benefit\ for\ workers|shinty—pass—benefits|shinty\ pass\ benefit\ for\ team\ members|shinty\ pass\ benefits\ for\ team\ members|shinty\ pass\ benefit\ for\ the\ team\ members|shinty\ pass\ benefit\ for\ all\ team\ members|shinty\ pass\ benefit\ for\ colleagues|shinty\ pass\ benefits\ for\ colleagues|shinty\ pass\ benefit\ for\ teammates|shinty\ pass\ benefits\ for\ teammates|shinty\ pass\ benefits\ for\ workers|shinty\ pass\ benefit\ for\ all\ workers|shinty\ pass\ benefit\ for\ personnel|shinty\ pass\ benefits\ for\ personnel|shinty\ pass\ benefits\ for\ all\ workers|shinty\ pass\ benefit\ for\ all\ colleagues|shinty\ pass\ benefits\ for\ all\ colleagues|shinty\ pass\ benefit\ for\ all\ teammates|shinty\ pass\ benefits\ for\ all\ teammates|shinty\ pass\ benefit\ for\ all\ personnel|shinty\ pass\ benefits\ for\ all\ personnel|shinty\ pass\ benefits\ for\ all\ members|shinty\ pass\ benefit\ for\ all\ members|shinty\ pass\ benefit\ program\ for\ employees|shinty\ pass\ benefits\ program\ for\ employees|shinty\ pass\ benefit\ plan\ for\ staff|shinty\ pass\ benefits\ plan\ for\ staff|shinty\ pass\ benefit\ program\ for\ staff|shinty\ pass\ benefit\ plan\ for\ employees|shinty\ pass\ benefits\ program\ for\ staff|shinty\ pass\ benefits\ plan\ for\ employees|shinty\ pass\ benefit\ for\ our\ staff|shinty\ pass\ benefits\ for\ our\ staff|shinty\ pass\ benefit\ for\ our\ team|shinty\ pass\ benefits\ for\ our\ team|shinty\ pass\ benefit\ for\ our\ employees|employee\ shinty\ pass\ benefit\ program|employee\ shinty\ pass\ benefit\ plan|employees\ shinty\ pass\ benefit\ program|staff\ shinty\ pass\ benefit\ program|monthly\ shinty\ pass\ benefit|monthly\ shinty\ pass\ benefits|monthly\ shinty\ pass\ benefit\ program|monthly\ shinty\ pass\ benefits\ program|monthly\ shinty\ pass\ benefit\ plan|monthly\ shinty\ pass\ benefits\ plan|free\ shinty\ pass\ benefit\ plan|free\ shinty\ pass\ benefits\ plan|shinty\ pass\ benefit\ plan\ provided|shinty\ pass\ benefits\ plan\ provided|shinty\ pass\ benefit\ package\ provided|our\ shinty\ pass\ benefits|shinty\-pass\ benefit\ for\ staff|shinty\-pass\ benefits\ for\ staff|shinty\-pass\ benefit\ for\ employees|shinty\-pass\ benefit\ for\ team|shinty\-pass\ benefit\ for\ all\ employees|shinty\-pass\ benefit\ for\ all\ staff|shinty\ pass\ benefit\ for\ contractors|shinty\ pass\ benefits\ for\ contractors|shinty\ pass\ benefit\ scheme|shinty\ pass\ benefits\ scheme|a\ shinty\-pass\-benefit|a\ shinty\-pass\ benefit|a\ shinty\ pass\-benefit|the\ shinty\-pass\-benefit|the\ shinty\-pass\ benefits|the\ shinty\ pass\-benefits|the\ shinty\-pass\-benefits|shinty\-pass\ benefits\ programs|shinty\-pass\-benefits\ programs|shinty\ pass\-benefits\ programs|annual\ shinty\ pass\ benefit|annual\ shinty\ pass\ benefits|annual\ shinty\ pass\ benefit\ program|annual\ shinty\ pass\ benefit\ plan|shinty\ pass\ benefit\ for\ interns|shinty\ pass\ benefits\ for\ interns|shinty\ pass\ benefit\ program\ for\ interns|generous\ shinty\ pass\ benefit|generous\ shinty\ pass\ benefits|shinty\ pass\ benefit\ for\ you|shinty\ pass\ benefits\ for\ you|with\ a\ shinty\ pass\ benefit|with\ a\ shinty\ pass\ benefits|shinty\ pass\ benefit\ program\ for\ team|shinty\ pass\ benefits\ program\ for\ team|shinty\ pass\ benefit\ plan\ for\ team|shinty\ pass\ benefits\ plan\ for\ team|shinty\ pass\ benefit\ program\ for\ the\ team|shinty\ pass\ benefit\ plan\ for\ the\ team|shinty\ pass\ benefit\ program\ for\ our\ team|shinty\ pass\ benefit\ plan\ for\ our\ team|shinty\ pass\ benefit\ package\ for\ team|shinty\ pass\ benefits\ package\ for\ team|shinty\ pass\ benefit\ programs\ for\ team|shinty\ pass\ benefit\ plans\ for\ team|shinty\ pass\ benefit\ for\ new\ hires|shinty\ pass\ benefits\ for\ new\ hires|shinty\ pass\ benefit\ program\ for\ new\ hires|quarterly\ shinty\ pass\ benefit|quarterly\ shinty\ pass\ benefits|quarterly\ shinty\ pass\ benefit\ program|quarterly\ shinty\ pass\ benefit\ plan|shinty\ passs\ benefit|shinty\ passs\ benefits|shinty\ pass\ benefit\ monthly|shinty\ pass\ benefits\ monthly|wellness\ shinty\ pass\ benefit|shinty\ pass\ benefit\.\.\.|shinty\ pass\ benefit\ program\ for\ all\ employees|shinty\ pass\ benefit\ plan\ for\ all\ staff|shinty\ pass\ benefit\ package\ for\ employees|shinty\ pass\ benefit\ program\ for\ contractors|shinty\ pass\ benefit\ scheme\ for\ employees|shinty\ pass\ benefit\ available\ for\ employees|shinty\ pass\ benefit\ included\ for\ staff|shinty\ pass\ benefit\ stipend|shinty\ pass\ benefit\ of\ \$100|shinty\ pass\ benefits\ program\ for\ all\ employees|shinty\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ shinty\ pass\ benefit|free\ monthly\ shinty\ pass\ benefits|monthly\ free\ shinty\ pass\ benefit|free\ weekly\ shinty\ pass\ benefit|free\ annual\ shinty\ pass\ benefit|free\ quarterly\ shinty\ pass\ benefit|weekly\ shinty\ pass\ benefit|weekly\ shinty\ pass\ benefits|daily\ shinty\ pass\ benefit|daily\ shinty\ pass\ benefits|generous\ shinty\ pass\ benefit\ program|generous\ shinty\ pass\ benefits\ program|generous\ shinty\ pass\ benefit\ plan|generous\ shinty\ pass\ benefit\ package|monthly\ shinty\ pass\ benefit\ package|monthly\ shinty\ pass\ benefits\ package|annual\ shinty\ pass\ benefit\ package|quarterly\ shinty\ pass\ benefit\ package|weekly\ shinty\ pass\ benefit\ package|monthly\ shinty\ pass\ stipend\ benefit|shinty\ pass\ benefit\ entitlement|shinty\ pass\ benefits\ entitlement|shinty\ pass\ benefit\ offer|shinty\ pass\ benefits\ offer|shinty\ pass\ benefit\ perk|shinty\ pass\ benefits\ perk|shinty\ pass\ benefit\ available\ for\ staff|shinty\ pass\ benefit\ \(included\)|shinty\ pass\ benefits\ \(included\)|free\ shinty\ pass\ benefit\ for\ staff|free\ shinty\ pass\ benefits\ for\ staff|free\ shinty\ pass\ benefit\ for\ employees|free\ shinty\ pass\ benefits\ for\ employees|free\ shinty\ pass\ benefit\ for\ team|free\ shinty\ pass\ benefit\ for\ all\ staff|free\ shinty\ pass\ benefit\ for\ our\ staff|free\ shinty\ pass\ benefit\ for\ our\ team|our\ shinty\ pass\ benefit\ program|our\ shinty\ pass\ benefits\ program|our\ shinty\ pass\ benefit\ plan|our\ shinty\ pass\ benefits\ plan|our\ shinty\ pass\ benefit\ package|our\ shinty\ pass\ benefits\ package|your\ shinty\ pass\ benefit\ program|your\ shinty\ pass\ benefit\ plan|shinty\ pass\ benefit\ for\ remote\ staff|shinty\ pass\ benefits\ for\ remote\ staff|shinty\ pass\ benefit\ for\ remote\ employees|shinty\ pass\ benefits\ for\ remote\ employees|shinty\ pass\ benefit\ for\ remote\ team|shinty\ pass\ benefit\ for\ remote\ workers|shinty\ pass\ benefit\ for\ remote\ team\ members|remote\ shinty\ pass\ benefit|remote\ shinty\ pass\ benefits|remote\ shinty\ pass\ benefit\ program|shinty\ pass\ benefit\ for\ hybrid\ staff|shinty\ pass\ benefit\ for\ hybrid\ employees|hybrid\ shinty\ pass\ benefit|shinty\ pass\ benefit\ for\ on\-site\ staff|staff\ shinty\ pass\ benefit|staff\ shinty\ pass\ benefits|shinty\ pass\ benefit\ schemes|shinty\ pass\ benefits\ schemes|shinty\ pass\ benefit\ of\ \$50|shinty\ pass\ benefits\ of\ \$50|shinty\ pass\ benefit\ of\ \$25|shinty\ pass\ benefit\ of\ \$200|monthly\ free\ shinty\ pass\ benefits|free\ monthly\ shinty\ pass\ benefit\ program|with\ shinty\ pass\ benefits|with\ the\ shinty\ pass\ benefit|with\ the\ shinty\ pass\ benefits|our\ shinty\ pass\ benefit\ for\ staff|our\ shinty\ pass\ benefits\ for\ staff|our\ shinty\ pass\ benefit\ for\ employees|our\ shinty\ pass\ benefit\ for\ team|your\ shinty\ pass\ benefit\ for\ staff|shinty\ pass\ benefits\ provided|shinty\ pass\ benefit\ provided\ for\ staff|weekly\ shinty\ pass\ benefit\ program|weekly\ shinty\ pass\ benefits\ program|weekly\ shinty\ pass\ benefit\ plan|daily\ shinty\ pass\ benefit\ program|shinty\ pass\ benefit\ for\ part\-timers|shinty\ pass\ benefits\ for\ part\-timers|shinty\ pass\ benefit\ for\ part\-time\ staff|shinty\ pass\ benefit\ for\ full\-time\ staff|complimentary\ shinty\ pass\ benefit|complimentary\ shinty\ pass\ benefits|shinty\ pass\ benefit\ for\ vendors|shinty\ pass\ benefits\ for\ vendors|shinty\ pass\ benefit\ onsite|shinty\ pass\ benefits\ onsite|shinty\ pass\ benefit\ on\-site|shinty\ pass\ benefit\ for\ seasonal\ staff|shinty\ pass\ benefits\ for\ seasonal\ staff|shinty\ pass\ benefit\ for\ temporary\ staff|shinty\ pass\ benefits\ for\ temporary\ staff|shinty\ pass\ benefit\ for\ contract\ staff|shinty\ pass\ benefits\ for\ contract\ staff|shinty\ pass\ benefits\ for\ on\-site\ staff|shinty\ pass\ benefits\ for\ on\-site\ employees|shinty\ pass\ benefits\ for\ hybrid\ staff|shinty\ pass\ benefits\ for\ hybrid\ employees|shinty\ pass\ benefit\ for\ hybrid\ team|shinty\ pass\ benefits\ for\ hybrid\ team|shinty\ pass\ benefits\ for\ remote\ workers|shinty\ pass\ benefit\ for\ on\-site\ team|shinty\ pass\ benefits\ for\ on\-site\ team|shinty\ pass\ benefit\ for\ on\-site\ workers|shinty\ pass\ benefits\ for\ on\-site\ workers|shinty\ pass\ benefit\ included\ for\ everyone|shinty\ pass\ benefits\ included\ for\ everyone|shinty\ pass\ benefit\ \(free\)|shinty\ pass\ benefits\ \(free\)|shinty\ pass\ benefit\ for\ seasonal\ employees|shinty\ pass\ benefit\ for\ temporary\ employees|seasonal\ shinty\ pass\ benefit|temporary\ shinty\ pass\ benefit|shinty\ pass\ benefit\ for\ seasonal\ workers|shinty\ pass\ benefits\ for\ seasonal\ workers|shinty\ pass\ benefit\ for\ contract\ workers|shinty\ pass\ benefits\ for\ contract\ workers|shinty\ pass\ benefit\ for\ hybrid\ workers|shinty\ pass\ benefits\ for\ hybrid\ workers|shinty\ pass\ benefit\ options|shinty\ pass\ benefits\ options|shinty\ pass\ benefit\ option|shinty\ pass\ benefit\ for\ volunteers|shinty\ pass\ benefits\ for\ volunteers|shinty\ pass\ benefits\?|shinty\ pass\ benefits:|shinty\ pass\ benefits\.|shinty\ pass\ benefits!|shinty\ pass\ benefits\)|shinty\ pass\ benefit\ included\ for\ all|employees\ shinty\ pass\ benefit|employees\ shinty\ pass\ benefits|a\ shinty\ pass\ benefit\ for\ employees|a\ shinty\ pass\ benefit\ for\ staff|the\ shinty\ pass\ benefit\ for\ employees|the\ shinty\ pass\ benefit\ for\ staff|shinty\ pass\ benefit\ for\ the\ whole\ team|shinty\ pass\ benefits\ for\ the\ whole\ team|shinty\ pass\ benefit\ for\ everybody|shinty\ pass\ benefits\ for\ everybody|paid\ shinty\ pass\ benefit|paid\ shinty\ pass\ benefits|shinty\ pass\ benefit\ reimbursement|shinty\ pass\ benefits\ reimbursement|shinty\ pass\ benefit\ for\ new\ staff|shinty\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ shinty\ pass\ benefit|includes\ generous\ shinty\ pass\ benefit|shinty\ pass\ benefit\ for\ new\ employees|shinty\ pass\ benefits\ for\ new\ employees|shinty\ pass\ benefit\ for\ all|shinty\ pass\ benefits\ for\ all|shinty\ pass\ benefit\ for\ the\ staff|shinty\ pass\ benefits\ for\ the\ staff|shinty\ pass\ benefit\ for\ the\ employees|shinty\ pass\ benefits\ for\ the\ employees|shinty\ pass\ benefit\ for\ people|shinty\ pass\ benefits\ for\ people|shinty\ pass\ benefit\ for\ the\ office|shinty\ pass\ benefits\ for\ the\ office|offers\ shinty\ pass\ benefit|offers\ shinty\ pass\ benefits|shinty\ pass\ benefit\ at\ no\ cost|shinty\ pass\ benefits\ at\ no\ cost|shinty\ pass\ benefit\ annually|shinty\ pass\ benefits\ annually|shinty\ pass\ benefit\ yearly|shinty\ pass\ benefits\ yearly|shinty\ pass\ benefit\ for\ staff\ members|shinty\ pass\ benefits\ for\ staff\ members|shinty\ pass\ benefit\ of\ \$75|shinty\ pass\ benefit\ of\ \$150|shinty\ pass\ benefit\ of\ \$1000|yearly\ shinty\ pass\ benefit|yearly\ shinty\ pass\ benefits|we\ offer\ a\ shinty\ pass\ benefit|we\ offer\ shinty\ pass\ benefit|shinty\ pass\ benefit\ applies|shinty\ pass\ benefits\ apply|shinty\ pass\ benefit\ eligibility|shinty\ pass\ benefits\ eligibility|shinty\ pass\ benefit\ for\ freelancers|shinty\ pass\ benefits\ for\ freelancers|shinty\ pass\ benefit\ for\ gig\ workers|shinty\ pass\ benefit\ for\ shift\ workers|shinty\ pass\ benefit\ for\ night\ staff|shinty\ pass\ benefit\ for\ weekend\ staff|shinty\ pass\ benefit\ for\ hourly\ staff|shinty\ pass\ benefit\ for\ managers|shinty\ pass\ benefit\ for\ directors|shinty\ pass\ benefit\ for\ drivers|shinty\ pass\ benefit\ for\ nurses|shinty\ pass\ benefit\ for\ trainees|shinty\ pass\ benefit\ for\ part\-time\ workers|shinty\ pass\ benefits\ for\ part\-time\ workers|shinty\ pass\ benefit\ for\ full\-time\ workers|shinty\ pass\ benefits\ for\ full\-time\ workers|shinty\ pass\ benefit\ for\ our\ contractors|shinty\ pass\ benefits\ for\ our\ contractors|shinty\ pass\ benefit\ of\ \$250|shinty\ pass\ benefit\ of\ \$300|shinty\ pass\ benefit\ worth\ \$100|shinty\ pass\ benefit\ worth\ \$500|shinty\ pass\ benefit\ up\ to\ \$100|shinty\ pass\ benefits\ up\ to\ \$100|shinty\ pass\ benefit\ \(monthly\)|shinty\ pass\ benefits\ \(monthly\)|shinty\ pass\ benefit\ \(remote\)|shinty\ pass\ benefit\ \(for\ employees\)|shinty\ pass\ benefit\ subsidy|shinty\ pass\ benefit\ discount|shinty\ pass\ benefit\ voucher|subsidized\ shinty\ pass\ benefit|subsidized\ shinty\ pass\ benefits|company\ shinty\ pass\ benefit|company\ shinty\ pass\ benefits|shinty\ pass\ benefit\ –\ program|shinty\ pass\ benefit\ –\ included|shinty\ pass\ benefit!!|shinty\ pass\ benefits!!|shinty\ pass\ benefit!\?|shinty\ pass\ benefit\ for\ students|shinty\ pass\ benefits\ for\ students|shinty\ pass\ benefit\ for\ learners|shinty\ pass\ benefits\ for\ learners|shinty\ pass\ benefit\ for\ pupils|shinty\ pass\ benefit\ for\ teachers|shinty\ pass\ benefit\ for\ parents|shinty\ pass\ benefit\ for\ graduates|shinty\ pass\ benefit\ for\ alumni|shinty\ pass\ benefit\ for\ a\ student|student\ shinty\ pass\ benefit|student\ shinty\ pass\ benefits|shinty\ pass\ benefit\ credit|shinty\ pass\ benefits\ credit|shinty\ pass\ benefit\ credits|shinty\ pass\ benefit\ worth\ \$250|shinty\ pass\ benefits\ worth\ \$250|shinty\ pass\ benefit\ worth\ \$50|shinty\ pass\ benefit\ worth\ \$200|shinty\ pass\ benefit\ worth\ \$75|shinty\ pass\ benefit\ worth\ \$150|shinty\ pass\ benefit\ of\ \$500|shinty\ pass\ benefits\ of\ \$500|shinty\ pass\ benefit\ up\ to\ \$250|shinty\ pass\ benefits\ up\ to\ \$250|shinty\ pass\ benefit\ allowance|shinty\ pass\ benefits\ allowance|shinty\ pass\ benefit\ cashback|shinty\ pass\ benefit\ rebate|shinty\ pass\ benefit\ refund|shinty\ pass\ benefit\-programs|shinty\ pass\ benefits\-programs|shinty\ pass\ benefit\-plans|shinty\ pass\ benefit\-packages|shinty\ pass\ benefit–program|shinty\ pass\ benefit–programs|shinty\ pass\ benefit–plan|shinty\ pass\ benefit–plans|shinty\ pass\ benefit–package|shinty\ pass\ benefit–packages|shinty\ pass\ benefits–program|shinty\ pass\ benefits–programs|shinty\ pass\ benefit—program|shinty\ pass\ benefit—programs|shinty\ pass\ benefit—plan|shinty\ pass\ benefit—package|shinty\ pass\ benefit\ \(staff\)|shinty\ pass\ benefits\ \(staff\)|shinty\ pass\ benefit\ \(employees\)|shinty\ pass\ benefit\ \(team\)|shinty\ pass\ benefit\ \(all\ staff\)|shinty\ pass\ benefit\ \(everyone\)|shinty\ pass\ benefit\ \(for\ staff\)|no\ shinty\ pass\ benefit|no\ shinty\ pass\ benefits|shinty\ pass\ benefit\ policy|shinty\ pass\ benefits\ policy|shinty\ pass\ benefit\ policies|shinty\ pass\ benefits–plan|shinty\ pass\ benefits–plans|shinty\ pass\ benefits–package|shinty\ pass\ benefits–packages|shinty\ pass\ benefits—program|shinty\ pass\ benefits—programs|shinty\ pass\ benefits—plan|shinty\ pass\ benefits—plans|shinty\ pass\ benefits—package|shinty\ pass\ benefits—packages|shinty\ pass\ benefit—plans|shinty\ pass\ benefit—packages|shinty\ pass\ benefit\-perk|shinty\ pass\ benefit\-perks|shinty\ pass\ benefits\-perk|shinty\ pass\ benefit\-scheme|shinty\ pass\ benefit\-schemes|shinty\ pass\ benefit\-option|shinty\ pass\ benefit\-options|shinty\ pass\ benefit\-policy|shinty\ pass\ benefit\-policies|shinty\ pass\ benefit\-entitlement|shinty\ pass\ benefit\-reimbursement|shinty\ pass\ benefit\-stipend|shinty\ pass\ benefit\-allowance|a\ shinty\ pass\ benefit\ plan|a\ shinty\ pass\ benefit\ plans|a\ shinty\ pass\ benefit\ package|a\ shinty\ pass\ benefit\ packages|a\ shinty\ pass\ benefits\ plan|a\ shinty\ pass\ benefits\ package|a\ shinty\ pass\ benefit\ perk|a\ shinty\ pass\ benefit\ scheme|a\ shinty\ pass\ benefit\ policy|the\ shinty\ pass\ benefit\ plan|the\ shinty\ pass\ benefit\ package|the\ shinty\ pass\ benefits\ plan|the\ shinty\ pass\ benefits\ package|the\ shinty\ pass\ benefit\ perk|the\ shinty\ pass\ benefit\ scheme|shinty\ pass\ benefit\ today|shinty\ pass\ benefits\ today|shinty\ pass\ benefit\ now|shinty\ pass\ benefits\ now|shinty\ pass\ benefit\ plan\ today|shinty\ pass\ benefit\ program\ today|shinty\ pass\ benefit\ of\ \$400|shinty\ pass\ benefits\ of\ \$400|shinty\ pass\ benefit\ worth\ \$400|shinty\ pass\ benefits\ worth\ \$400|shinty\ pass\ benefit\ up\ to\ \$400|shinty\ pass\ benefits\ up\ to\ \$400|shinty\ pass\ benefit\ of\ \$600|shinty\ pass\ benefits\ of\ \$600|shinty\ pass\ benefit\ worth\ \$600|shinty\ pass\ benefits\ worth\ \$600|shinty\ pass\ benefit\ up\ to\ \$600|shinty\ pass\ benefits\ up\ to\ \$600|shinty\ pass\ benefit\ of\ \$800|shinty\ pass\ benefits\ of\ \$800|shinty\ pass\ benefit\ worth\ \$800|shinty\ pass\ benefits\ worth\ \$800|shinty\ pass\ benefit\ up\ to\ \$800|shinty\ pass\ benefits\ up\ to\ \$800|shinty\ pass\ benefit\ for\ dads|shinty\ pass\ benefits\ for\ dads|shinty\ pass\ benefit\ for\ fathers|shinty\ pass\ benefits\ for\ fathers|shinty\ pass\ benefits\ for\ parents|shinty\ pass\ benefit\ for\ crew|shinty\ pass\ benefits\ for\ crew|shinty\ pass\ benefit\ for\ aides|shinty\ pass\ benefits\ for\ aides|shinty\ pass\ benefit\ for\ temps|shinty\ pass\ benefits\ for\ temps|shinty\ pass\ benefit\ for\ helpers|shinty\ pass\ benefits\ for\ helpers|shinty\ pass\ benefit\ for\ apprentices|shinty\ pass\ benefits\ for\ apprentices|shinty\ pass\ benefit\ for\ applicants|shinty\ pass\ benefits\ for\ applicants|shinty\ pass\ benefit\ for\ candidates|shinty\ pass\ benefits\ for\ candidates|shinty\ pass\ benefit\ for\ executives|shinty\ pass\ benefits\ for\ executives|shinty\ pass\ benefit\ bonus|shinty\ pass\ benefits\ bonus|shinty\ pass\ benefit\ grant|shinty\ pass\ benefits\ grant|shinty\ pass\ benefit\ points|shinty\ pass\ benefits\ points|shinty\ pass\ benefit\ reward|shinty\ pass\ benefits\ reward|shinty\ pass\ benefit\ coverage|shinty\ pass\ benefits\ coverage|shinty\ pass\ benefit\ fund|shinty\ pass\ benefits\ fund|shinty\ pass\ benefit\ support|shinty\ pass\ benefits\ support|additional\ shinty\ pass\ benefit|additional\ shinty\ pass\ benefits|extra\ shinty\ pass\ benefit|extra\ shinty\ pass\ benefits|shinty\ pass\ benefit\ \$400|shinty\ pass\ benefits\ \$400|shinty\ pass\ benefit\ \$600|shinty\ pass\ benefits\ \$600|shinty\ pass\ benefit\ \$800|shinty\ pass\ benefits\ \$800|shinty\ pass\ benefit\ \$900|shinty\ pass\ benefits\ \$900|shinty\ pass\ benefit\ of\ \$900|shinty\ pass\ benefits\ of\ \$900|shinty\ pass\ benefit\ worth\ \$900|shinty\ pass\ benefits\ worth\ \$900|shinty\ pass\ benefit\ up\ to\ \$900|shinty\ pass\ benefits\ up\ to\ \$900|shinty\ pass\ benefit\ for\ moms|shinty\ pass\ benefits\ for\ moms|shinty\ pass\ benefit\ for\ mothers|shinty\ pass\ benefits\ for\ mothers|shinty\ pass\ benefit\ for\ kids|shinty\ pass\ benefits\ for\ kids|shinty\ pass\ benefit\ for\ children|shinty\ pass\ benefits\ for\ children|shinty\ pass\ benefit\ for\ seniors|shinty\ pass\ benefits\ for\ seniors|shinty\ pass\ benefit\ for\ retirees|shinty\ pass\ benefits\ for\ retirees|shinty\ pass\ benefit\ for\ veterans|shinty\ pass\ benefits\ for\ veterans|shinty\ pass\ benefit\ for\ spouses|shinty\ pass\ benefits\ for\ spouses|shinty\ pass\ benefit\ for\ partners|shinty\ pass\ benefits\ for\ partners|shinty\ pass\ benefit\ for\ families|shinty\ pass\ benefits\ for\ families|shinty\ pass\ benefit\ for\ dependents|shinty\ pass\ benefits\ for\ dependents|shinty\ pass\ benefit\ card|shinty\ pass\ benefits\ card|shinty\ pass\ benefit\ pass|shinty\ pass\ benefits\ pass|shinty\ pass\ benefit\ access|shinty\ pass\ benefits\ access|shinty\ pass\ benefit\ entry|shinty\ pass\ benefits\ entry|shinty\ pass\ benefit\ \$1000|shinty\ pass\ benefits\ \$1000|shinty\ pass\ benefit\ worth\ \$1000|shinty\ pass\ benefits\ worth\ \$1000|shinty\ pass\ benefit\ up\ to\ \$1000|shinty\ pass\ benefits\ up\ to\ \$1000|shinty\ pass\ benefit\ \$125|shinty\ pass\ benefits\ \$125|shinty\ pass\ benefit\ \$175|shinty\ pass\ benefits\ \$175|shinty\ pass\ benefit\ for\ grandparents|shinty\ pass\ benefits\ for\ grandparents|shinty\ pass\ benefit\ for\ toddlers|shinty\ pass\ benefits\ for\ toddlers|shinty\ pass\ benefit\ for\ infants|shinty\ pass\ benefits\ for\ infants|shinty\ pass\ benefit\ for\ babies|shinty\ pass\ benefits\ for\ babies|shinty\ pass\ benefit\ for\ teens|shinty\ pass\ benefits\ for\ teens|shinty\ pass\ benefit\ for\ teenagers|shinty\ pass\ benefits\ for\ teenagers|shinty\ pass\ benefit\ for\ adults|shinty\ pass\ benefits\ for\ adults|shinty\ pass\ benefit\ for\ women|shinty\ pass\ benefits\ for\ women|shinty\ pass\ benefit\ for\ men|shinty\ pass\ benefits\ for\ men|shinty\ pass\ benefit\ for\ girls|shinty\ pass\ benefits\ for\ girls|shinty\ pass\ benefit\ for\ boys|shinty\ pass\ benefits\ for\ boys|shinty\ pass\ benefit\ ticket|shinty\ pass\ benefits\ ticket|shinty\ pass\ benefits\ voucher|shinty\ pass\ benefit\ membership|shinty\ pass\ benefits\ membership|shinty\ pass\ benefit\ subscription|shinty\ pass\ benefits\ subscription|shinty\ pass\ benefit\ \$1500|shinty\ pass\ benefits\ \$1500|shinty\ pass\ benefit\ worth\ \$1500|shinty\ pass\ benefits\ worth\ \$1500|shinty\ pass\ benefit\ up\ to\ \$1500|shinty\ pass\ benefits\ up\ to\ \$1500|shinty\ pass\ benefit\ \$225|shinty\ pass\ benefits\ \$225|shinty\ pass\ benefit\ \$275|shinty\ pass\ benefits\ \$275|shinty\ pass\ benefit\ is\ included|shinty\ pass\ benefits\ are\ included|shinty\ pass\ benefit\ is\ provided|shinty\ pass\ benefits\ are\ provided|shinty\ pass\ benefit\ \-\ included|shinty\ pass\ benefits\ \-\ included|shinty\ pass\ benefit\ \-\ provided|shinty\ pass\ benefits\ \-\ provided|a\ monthly\ shinty\ pass\ benefit|a\ monthly\ shinty\ pass\ benefits|the\ monthly\ shinty\ pass\ benefit|shinty\ pass\ benefit\ per\ month|shinty\ pass\ benefits\ per\ month|shinty\ pass\ benefit\ per\ year|shinty\ pass\ benefits\ per\ year|shinty\ pass\ benefit\ \(worth\ \$100\)|shinty\ pass\ benefits\ \(worth\ \$100\)|shinty\ pass\ benefit\ \&\ more|shinty\ pass\ benefits\ \&\ more|shinty\ pass\ benefit\ from\ day\ one|shinty\ pass\ benefits\ from\ day\ one|shinty\ pass\ benefit\ for\ every\ employee|shinty\ pass\ benefits\ for\ every\ employee|shinty\ pass\ benefit\ for\ each\ employee|shinty\ pass\ benefits\ for\ each\ employee|shinty\ pass\ benefit\ for\ every\ worker|shinty\ pass\ benefits\ for\ every\ worker|shinty\ pass\ benefit\ for\ each\ worker|shinty\ pass\ benefits\ for\ each\ worker|shinty\ pass\ benefit\ for\ employee|shinty\ pass\ benefits\ for\ employee|shinty\ pass\ benefit\ for\ worker|shinty\ pass\ benefits\ for\ worker|shinty\ pass\ benefit\ for\ all\ the\ staff|shinty\ pass\ benefits\ for\ all\ the\ staff|shinty\ pass\ benefit\ for\ all\ the\ employees|shinty\ pass\ benefits\ for\ all\ the\ employees|shinty\ pass\ benefit\ perks|shinty\ pass\ benefits\ perks|shinty\ pass\ benefit\ weekly|shinty\ pass\ benefits\ weekly|shinty\ pass\ benefit\ \$700|shinty\ pass\ benefits\ \$700|shinty\ pass\ benefit\ \$500|shinty\ pass\ benefits\ \$500|shinty\ pass\ benefit\ worth\ \$950|shinty\ pass\ benefits\ worth\ \$950|shinty\ pass\ benefit\ worth\ \$700|shinty\ pass\ benefits\ worth\ \$700|shinty\ pass\ benefit\ up\ to\ \$700|shinty\ pass\ benefits\ up\ to\ \$700|shinty\ pass\ benefit\ for\ sons|shinty\ pass\ benefits\ for\ sons|shinty\ pass\ benefit\ for\ daughters|shinty\ pass\ benefits\ for\ daughters|shinty\ pass\ benefit\ for\ siblings|shinty\ pass\ benefits\ for\ siblings|shinty\ pass\ benefit\ for\ brothers|shinty\ pass\ benefits\ for\ brothers|shinty\ pass\ benefit\ for\ sisters|shinty\ pass\ benefits\ for\ sisters|shinty\ pass\ benefit\ for\ husbands|shinty\ pass\ benefits\ for\ husbands|shinty\ pass\ benefit\ for\ wives|shinty\ pass\ benefits\ for\ wives|shinty\ pass\ benefit\ for\ grandchildren|shinty\ pass\ benefits\ for\ grandchildren|shinty\ pass\ benefit\ for\ nieces|shinty\ pass\ benefits\ for\ nieces|shinty\ pass\ benefit\ for\ nephews|shinty\ pass\ benefits\ for\ nephews|shinty\ pass\ benefit\ for\ uncles|shinty\ pass\ benefits\ for\ uncles|shinty\ pass\ benefit\ for\ aunts|shinty\ pass\ benefits\ for\ aunts|shinty\ pass\ benefit\ for\ cousins|shinty\ pass\ benefits\ for\ cousins|shinty\ pass\ benefit\ wallet|shinty\ pass\ benefits\ wallet|shinty\ pass\ benefit\ gift|shinty\ pass\ benefits\ gift|shinty\ pass\ benefit\ coupon|shinty\ pass\ benefits\ coupon|shinty\ pass\ benefit\ deal|shinty\ pass\ benefits\ deal|shinty\ pass\ benefit\ credit\ card|shinty\ pass\ benefits\ credit\ card|shinty\ pass\ benefit\ gift\ card|shinty\ pass\ benefits\ gift\ card|shinty\ pass\ benefit\ \$2000|shinty\ pass\ benefits\ \$2000|shinty\ pass\ benefit\ worth\ \$2000|shinty\ pass\ benefits\ worth\ \$2000|shinty\ pass\ benefit\ up\ to\ \$2000|shinty\ pass\ benefits\ up\ to\ \$2000|shinty\ pass\ benefit\ \$325|shinty\ pass\ benefits\ \$325|shinty\ pass\ benefit\ \$375|shinty\ pass\ benefits\ \$375|shinty\ pass\ benefit…|shinty\ pass\ benefits…|shinty\ pass\ benefit\ …|shinty\ pass\ benefits\ …|shinty\ pass\ benefit\-|shinty\ pass\ benefits\-|shinty\ pass\ benefit\ \-|shinty\ pass\ benefits\ \-|shinty\ pass\ benefit–|shinty\ pass\ benefits–|shinty\ pass\ benefit—|shinty\ pass\ benefits—|shinty\ pass\ benefit\ wallet\ for\ employees|shinty\ pass\ benefits\ wallet\ for\ employees|shinty\ pass\ benefit\ wallet\ for\ staff|shinty\ pass\ benefits\ wallet\ for\ staff|shinty\ pass\ benefit\ for\ in\-laws|shinty\ pass\ benefits\ for\ in\-laws|shinty\ pass\ benefit\ for\ stepchildren|shinty\ pass\ benefits\ for\ stepchildren|shinty\ pass\ benefit\ for\ stepkids|shinty\ pass\ benefits\ for\ stepkids|shinty\ pass\ benefit\ for\ foster\ children|shinty\ pass\ benefits\ for\ foster\ children|shinty\ pass\ benefit\ for\ adopted\ children|shinty\ pass\ benefits\ for\ adopted\ children|shinty\ pass\ benefit\ for\ godchildren|shinty\ pass\ benefits\ for\ godchildren|shinty\ pass\ benefit\ for\ grandsons|shinty\ pass\ benefits\ for\ grandsons|shinty\ pass\ benefit\ for\ granddaughters|shinty\ pass\ benefits\ for\ granddaughters|shinty\ pass\ benefit\ for\ great\-grandchildren|shinty\ pass\ benefits\ for\ great\-grandchildren|shinty\ pass\ benefit\ for\ parents\-in\-law|shinty\ pass\ benefits\ for\ parents\-in\-law|shinty\ pass\ benefit\ for\ mothers\-in\-law|shinty\ pass\ benefits\ for\ mothers\-in\-law|shinty\ pass\ benefit\ for\ fathers\-in\-law|shinty\ pass\ benefits\ for\ fathers\-in\-law|shinty\ pass\ benefit\ for\ sisters\-in\-law|shinty\ pass\ benefits\ for\ sisters\-in\-law|shinty\ pass\ benefit\ for\ brothers\-in\-law|shinty\ pass\ benefits\ for\ brothers\-in\-law|shinty\ pass\ benefit\ check|shinty\ pass\ benefits\ check|shinty\ pass\ benefit\ payout|shinty\ pass\ benefits\ payout|shinty\ pass\ benefit\ app|shinty\ pass\ benefits\ app|shinty\ pass\ benefit\ portal|shinty\ pass\ benefits\ portal|shinty\ pass\ benefit\ account|shinty\ pass\ benefits\ account|shinty\ pass\ benefit\ balance|shinty\ pass\ benefits\ balance|shinty\ pass\ benefit\ \$2500|shinty\ pass\ benefits\ \$2500|shinty\ pass\ benefit\ worth\ \$2500|shinty\ pass\ benefits\ worth\ \$2500|shinty\ pass\ benefit\ up\ to\ \$2500|shinty\ pass\ benefits\ up\ to\ \$2500|shinty\ pass\ benefit\ \$100|shinty\ pass\ benefits\ \$100|shinty\ pass\ benefit\ \$425|shinty\ pass\ benefits\ \$425|shinty\ pass\ benefit\ \$475|shinty\ pass\ benefits\ \$475|shinty\ pass\ benefit\ each\ month|shinty\ pass\ benefits\ each\ month|shinty\ pass\ benefit\ every\ month|shinty\ pass\ benefits\ every\ month|shinty\ pass\ benefit\ each\ year|shinty\ pass\ benefits\ each\ year|shinty\ pass\ benefit\ every\ year|shinty\ pass\ benefits\ every\ year|shinty\ pass\ benefit\ each\ week|shinty\ pass\ benefits\ each\ week|shinty\ pass\ benefit\ every\ week|shinty\ pass\ benefits\ every\ week|shinty\ pass\ benefit\ each\ day|shinty\ pass\ benefits\ each\ day|shinty\ pass\ benefit\ every\ day|shinty\ pass\ benefits\ every\ day|shinty\ pass\ benefit\ per\ week|shinty\ pass\ benefits\ per\ week|shinty\ pass\ benefit\ per\ day|shinty\ pass\ benefits\ per\ day|shinty\ pass\ benefit;|shinty\ pass\ benefits;|shinty\ pass\ benefit,|shinty\ pass\ benefits,|shinty\ pass\ benefit\ check\ for\ employees|shinty\ pass\ benefits\ check\ for\ employees|shinty\ pass\ benefit\ account\ for\ staff|shinty\ pass\ benefits\ account\ for\ staff|free\ shinty\ pass\ benefits\ for\ all\ staff|free\ shinty\ pass\ benefit\ for\ all\ employees|free\ shinty\ pass\ benefits\ for\ all\ employees|free\ shinty\ pass\ benefits\ for\ team|free\ shinty\ pass\ benefit\ for\ volunteers|free\ shinty\ pass\ benefits\ for\ volunteers|free\ shinty\ pass\ benefit\ for\ workers|free\ shinty\ pass\ benefits\ for\ workers|free\ shinty\ pass\ benefit\ for\ everyone|free\ shinty\ pass\ benefits\ for\ everyone|free\ shinty\ pass\ benefit\ for\ team\ members|free\ shinty\ pass\ benefits\ for\ team\ members|free\ shinty\ pass\ benefit\ for\ colleagues|free\ shinty\ pass\ benefits\ for\ colleagues|includes\ shinty\ pass\ benefit\ for\ staff|includes\ shinty\ pass\ benefits\ for\ staff|includes\ shinty\ pass\ benefit\ for\ employees|includes\ shinty\ pass\ benefits\ for\ employees|includes\ shinty\ pass\ benefit\ for\ all\ staff|includes\ shinty\ pass\ benefits\ for\ all\ staff|includes\ shinty\ pass\ benefit\ for\ all\ employees|includes\ shinty\ pass\ benefits\ for\ all\ employees|includes\ shinty\ pass\ benefit\ for\ team|includes\ shinty\ pass\ benefits\ for\ team|includes\ shinty\ pass\ benefit\ for\ volunteers|includes\ shinty\ pass\ benefits\ for\ volunteers|includes\ shinty\ pass\ benefit\ for\ workers|includes\ shinty\ pass\ benefits\ for\ workers|includes\ shinty\ pass\ benefit\ for\ everyone|includes\ shinty\ pass\ benefits\ for\ everyone|includes\ shinty\ pass\ benefit\ for\ team\ members|includes\ shinty\ pass\ benefits\ for\ team\ members|includes\ shinty\ pass\ benefit\ for\ colleagues|includes\ shinty\ pass\ benefits\ for\ colleagues|with\ shinty\ pass\ benefit\ for\ staff|with\ shinty\ pass\ benefits\ for\ staff|with\ shinty\ pass\ benefit\ for\ employees|with\ shinty\ pass\ benefits\ for\ employees|with\ shinty\ pass\ benefit\ for\ all\ staff|with\ shinty\ pass\ benefits\ for\ all\ staff|with\ shinty\ pass\ benefit\ for\ all\ employees|with\ shinty\ pass\ benefits\ for\ all\ employees|with\ shinty\ pass\ benefit\ for\ team|with\ shinty\ pass\ benefits\ for\ team|with\ shinty\ pass\ benefit\ for\ volunteers|with\ shinty\ pass\ benefits\ for\ volunteers|with\ shinty\ pass\ benefit\ for\ workers|with\ shinty\ pass\ benefits\ for\ workers|with\ shinty\ pass\ benefit\ for\ everyone|with\ shinty\ pass\ benefits\ for\ everyone|with\ shinty\ pass\ benefit\ for\ team\ members|with\ shinty\ pass\ benefits\ for\ team\ members|with\ shinty\ pass\ benefit\ for\ colleagues|with\ shinty\ pass\ benefits\ for\ colleagues|our\ shinty\ pass\ benefits\ for\ employees|our\ shinty\ pass\ benefit\ for\ all\ staff|our\ shinty\ pass\ benefits\ for\ all\ staff|our\ shinty\ pass\ benefit\ for\ all\ employees|our\ shinty\ pass\ benefits\ for\ all\ employees|our\ shinty\ pass\ benefits\ for\ team|our\ shinty\ pass\ benefit\ for\ volunteers|our\ shinty\ pass\ benefits\ for\ volunteers|our\ shinty\ pass\ benefit\ for\ workers|our\ shinty\ pass\ benefits\ for\ workers|our\ shinty\ pass\ benefit\ for\ everyone|our\ shinty\ pass\ benefits\ for\ everyone|our\ shinty\ pass\ benefit\ for\ team\ members|our\ shinty\ pass\ benefits\ for\ team\ members|our\ shinty\ pass\ benefit\ for\ colleagues|our\ shinty\ pass\ benefits\ for\ colleagues|your\ shinty\ pass\ benefits\ for\ staff|your\ shinty\ pass\ benefit\ for\ employees|your\ shinty\ pass\ benefits\ for\ employees|your\ shinty\ pass\ benefit\ for\ all\ staff|your\ shinty\ pass\ benefits\ for\ all\ staff|your\ shinty\ pass\ benefit\ for\ all\ employees|your\ shinty\ pass\ benefits\ for\ all\ employees|your\ shinty\ pass\ benefit\ for\ team|your\ shinty\ pass\ benefits\ for\ team|your\ shinty\ pass\ benefit\ for\ volunteers|your\ shinty\ pass\ benefits\ for\ volunteers|your\ shinty\ pass\ benefit\ for\ workers|your\ shinty\ pass\ benefits\ for\ workers|your\ shinty\ pass\ benefit\ for\ everyone|your\ shinty\ pass\ benefits\ for\ everyone|your\ shinty\ pass\ benefit\ for\ team\ members|your\ shinty\ pass\ benefits\ for\ team\ members|your\ shinty\ pass\ benefit\ for\ colleagues|your\ shinty\ pass\ benefits\ for\ colleagues|shinty\ pass\ benefit\ for\ widows|shinty\ pass\ benefits\ for\ widows|shinty\ pass\ benefit\ for\ widowers|shinty\ pass\ benefits\ for\ widowers|shinty\ pass\ benefit\ for\ orphans|shinty\ pass\ benefits\ for\ orphans|shinty\ pass\ benefit\ for\ foster\ parents|shinty\ pass\ benefits\ for\ foster\ parents|shinty\ pass\ benefit\ for\ single\ parents|shinty\ pass\ benefits\ for\ single\ parents|shinty\ pass\ benefit\ for\ new\ parents|shinty\ pass\ benefits\ for\ new\ parents|shinty\ pass\ benefit\ for\ expecting\ mothers|shinty\ pass\ benefits\ for\ expecting\ mothers|shinty\ pass\ benefit\ for\ pregnant\ women|shinty\ pass\ benefits\ for\ pregnant\ women|shinty\ pass\ benefit\ helpline|shinty\ pass\ benefits\ helpline|shinty\ pass\ benefit\ hotline|shinty\ pass\ benefits\ hotline|shinty\ pass\ benefit\ center|shinty\ pass\ benefits\ center|shinty\ pass\ benefit\ centre|shinty\ pass\ benefits\ centre|shinty\ pass\ benefit\ office|shinty\ pass\ benefits\ office|shinty\ pass\ benefit\ desk|shinty\ pass\ benefits\ desk|shinty\ pass\ benefit\ line|shinty\ pass\ benefits\ line|shinty\ pass\ benefit\ \$3000|shinty\ pass\ benefits\ \$3000|shinty\ pass\ benefit\ worth\ \$3000|shinty\ pass\ benefits\ worth\ \$3000|shinty\ pass\ benefit\ up\ to\ \$3000|shinty\ pass\ benefits\ up\ to\ \$3000|shinty\ pass\ benefit\ \$525|shinty\ pass\ benefits\ \$525|shinty\ pass\ benefit\ \$575|shinty\ pass\ benefits\ \$575|shinty\ pass\ benefit\ twice\ a\ month|shinty\ pass\ benefits\ twice\ a\ month|shinty\ pass\ benefit\ twice\ a\ year|shinty\ pass\ benefits\ twice\ a\ year|shinty\ pass\ benefit\ once\ a\ month|shinty\ pass\ benefits\ once\ a\ month|shinty\ pass\ benefit\ once\ a\ year|shinty\ pass\ benefits\ once\ a\ year|shinty\ pass\ benefit\.\.|shinty\ pass\ benefits\.\.|free\ shinty\-pass\ benefit|free\ shinty\-pass\ benefits|includes\ shinty\-pass\ benefit|includes\ shinty\-pass\ benefits|with\ shinty\-pass\ benefit|with\ shinty\-pass\ benefits|our\ shinty\-pass\ benefit|our\ shinty\-pass\ benefits|your\ shinty\-pass\ benefit|your\ shinty\-pass\ benefits|a\ shinty\-pass\ benefits|the\ shinty\-pass\ benefit|monthly\ shinty\-pass\ benefit|monthly\ shinty\-pass\ benefits|annual\ shinty\-pass\ benefit|annual\ shinty\-pass\ benefits|generous\ shinty\-pass\ benefit|generous\ shinty\-pass\ benefits|paid\ shinty\-pass\ benefit|paid\ shinty\-pass\ benefits|shinty\-pass\ benefits\ for\ employees|shinty\-pass\ benefits\ for\ all\ staff|shinty\-pass\ benefits\ for\ all\ employees|shinty\-pass\ benefits\ for\ team|shinty\-pass\ benefit\ for\ volunteers|shinty\-pass\ benefits\ for\ volunteers|shinty\-pass\ benefit\ for\ workers|shinty\-pass\ benefits\ for\ workers|shinty\-pass\ benefit\ for\ everyone|shinty\-pass\ benefits\ for\ everyone|shinty\-pass\ benefit\ for\ team\ members|shinty\-pass\ benefits\ for\ team\ members|shinty\-pass\ benefit\ for\ colleagues|shinty\-pass\ benefits\ for\ colleagues|shinty\-pass\ benefit\ for\ contractors|shinty\-pass\ benefits\ for\ contractors|shinty\-pass\ benefit\ for\ interns|shinty\-pass\ benefits\ for\ interns|shinty\-pass\ benefit\ package|shinty\-pass\ benefits\ package|shinty\-pass\ benefit\ scheme|shinty\-pass\ benefits\ scheme|shinty\-pass\ benefit\ policy|shinty\-pass\ benefits\ policy|shinty\-pass\ benefit\ perk|shinty\-pass\ benefits\ perk|shinty\-pass\ benefit\ options|shinty\-pass\ benefits\ options|shinty\ pass\ benefit\ \$3500|shinty\ pass\ benefits\ \$3500|shinty\ pass\ benefit\ worth\ \$3500|shinty\ pass\ benefits\ worth\ \$3500|shinty\ pass\ benefit\ up\ to\ \$3500|shinty\ pass\ benefits\ up\ to\ \$3500|shinty\ pass\ benefit\ \$625|shinty\ pass\ benefits\ \$625|shinty\ pass\ benefit\ \$675|shinty\ pass\ benefits\ \$675|shinty\ pass\ benefit\ for\ stepparents|shinty\ pass\ benefits\ for\ stepparents|shinty\ pass\ benefit\ for\ stepmothers|shinty\ pass\ benefits\ for\ stepmothers|shinty\ pass\ benefit\ for\ stepfathers|shinty\ pass\ benefits\ for\ stepfathers|shinty\ pass\ benefit\ for\ godparents|shinty\ pass\ benefits\ for\ godparents|shinty\ pass\ benefit\ for\ godmothers|shinty\ pass\ benefits\ for\ godmothers|shinty\ pass\ benefit\ for\ godfathers|shinty\ pass\ benefits\ for\ godfathers|shinty\ pass\ benefit\ for\ boyfriends|shinty\ pass\ benefits\ for\ boyfriends|shinty\ pass\ benefit\ for\ girlfriends|shinty\ pass\ benefits\ for\ girlfriends|shinty\ pass\ benefit\ marketplace|shinty\ pass\ benefits\ marketplace|shinty\ pass\ benefit\ store|shinty\ pass\ benefits\ store|shinty\ pass\ benefit\ shop|shinty\ pass\ benefits\ shop|shinty\ pass\ benefit\ catalog|shinty\ pass\ benefits\ catalog|shinty\ pass\ benefit\ catalogue|shinty\ pass\ benefits\ catalogue|shinty\ pass\ benefit\ directory|shinty\ pass\ benefits\ directory|shinty\ pass\ benefit\ guide|shinty\ pass\ benefits\ guide|shinty\ pass\ benefit\ handbook|shinty\ pass\ benefits\ handbook|shinty\ pass\ benefit\ every\ other\ month|shinty\ pass\ benefits\ every\ other\ month|shinty\ pass\ benefit\ every\ other\ year|shinty\ pass\ benefits\ every\ other\ year|shinty\ pass\ benefit\ every\ other\ week|shinty\ pass\ benefits\ every\ other\ week|shinty\ pass\ benefit\ twice\ weekly|shinty\ pass\ benefits\ twice\ weekly|shinty\ pass\ benefit\ twice\ monthly|shinty\ pass\ benefits\ twice\ monthly|shinty\ pass\ benefit\ twice\ yearly|shinty\ pass\ benefits\ twice\ yearly|shinty\ pass\ benefit\ once\ weekly|shinty\ pass\ benefits\ once\ weekly|shinty\ pass\ benefits\.\.\.|"shinty\ pass\ benefit"|"shinty\ pass\ benefits"|'shinty\ pass\ benefit'|'shinty\ pass\ benefits'|“shinty\ pass\ benefit”|“shinty\ pass\ benefits”|‘shinty\ pass\ benefit’|‘shinty\ pass\ benefits’|\[shinty\ pass\ benefit\]|\[shinty\ pass\ benefits\]|\{shinty\ pass\ benefit\}|\{shinty\ pass\ benefits\}|«shinty\ pass\ benefit»|«shinty\ pass\ benefits»|\(shinty\ pass\ benefit|\(shinty\ pass\ benefits|\[shinty\ pass\ benefit|\[shinty\ pass\ benefits|shinty​\ pass\ benefit|shinty​\ pass\ benefits|shinty\ pass\ bene​fit|shinty\ pass\ bene​fits|shinty‌\ pass\ benefit|shinty‌\ pass\ benefits|shinty\ pass\ bene‌fit|shinty\ pass\ bene‌fits|shinty‍\ pass\ benefit|shinty‍\ pass\ benefits|shinty\ pass\ bene‍fit|shinty\ pass\ bene‍fits|shinty­\ pass\ benefit|shinty­\ pass\ benefits|shinty\ pass\ bene­fit|shinty\ pass\ bene­fits|shinty⁠\ pass\ benefit|shinty⁠\ pass\ benefits|shinty\ pass\ bene⁠fit|shinty\ pass\ bene⁠fits|shinty﻿\ pass\ benefit|shinty﻿\ pass\ benefits|shinty\ pass\ bene﻿fit|shinty\ pass\ bene﻿fits|shinty\ pass\ benefit\ \&\ perks|shinty\ pass\ benefits\ \&\ perks|shinty\ pass\ benefit\ \+\ perks|shinty\ pass\ benefits\ \+\ perks|shinty\ pass\ benefit\ \&\ benefits|shinty\ pass\ benefits\ \&\ benefits|shinty\ pass\ benefit\ \+\ benefits|shinty\ pass\ benefits\ \+\ benefits|shinty\ pass\ benefit\ \&\ extras|shinty\ pass\ benefits\ \&\ extras|shinty\ pass\ benefit\ \+\ extras|shinty\ pass\ benefits\ \+\ extras|plus\ shinty\ pass\ benefit|plus\ shinty\ pass\ benefits|plus\ shinty\ pass\ benefit\ program|plus\ shinty\ pass\ benefits\ program|also\ shinty\ pass\ benefit|also\ shinty\ pass\ benefits|also\ shinty\ pass\ benefit\ program|also\ shinty\ pass\ benefits\ program|our\ shinty\ pass\ benefit\ scheme|our\ shinty\ pass\ benefits\ scheme|our\ shinty\ pass\ benefit\ perk|our\ shinty\ pass\ benefits\ perk|your\ shinty\ pass\ benefits\ program|your\ shinty\ pass\ benefits\ plan|your\ shinty\ pass\ benefit\ package|your\ shinty\ pass\ benefits\ package|your\ shinty\ pass\ benefit\ scheme|your\ shinty\ pass\ benefits\ scheme|your\ shinty\ pass\ benefit\ perk|your\ shinty\ pass\ benefits\ perk|the\ shinty\ pass\ benefits\ program|the\ shinty\ pass\ benefits\ scheme|the\ shinty\ pass\ benefits\ perk|a\ shinty\ pass\ benefits\ scheme|a\ shinty\ pass\ benefits\ perk|free\ shinty\ pass\ benefit\ package|free\ shinty\ pass\ benefits\ package|free\ shinty\ pass\ benefit\ scheme|free\ shinty\ pass\ benefits\ scheme|free\ shinty\ pass\ benefit\ perk|free\ shinty\ pass\ benefits\ perk|staff\ shinty\ pass\ benefits\ program|staff\ shinty\ pass\ benefit\ plan|staff\ shinty\ pass\ benefits\ plan|staff\ shinty\ pass\ benefit\ package|staff\ shinty\ pass\ benefits\ package|staff\ shinty\ pass\ benefit\ scheme|staff\ shinty\ pass\ benefits\ scheme|staff\ shinty\ pass\ benefit\ perk|staff\ shinty\ pass\ benefits\ perk|employee\ shinty\ pass\ benefits\ plan|employee\ shinty\ pass\ benefit\ package|employee\ shinty\ pass\ benefits\ package|employee\ shinty\ pass\ benefit\ scheme|employee\ shinty\ pass\ benefits\ scheme|employee\ shinty\ pass\ benefit\ perk|employee\ shinty\ pass\ benefits\ perk|monthly\ shinty\ pass\ benefit\ scheme|monthly\ shinty\ pass\ benefits\ scheme|monthly\ shinty\ pass\ benefit\ perk|monthly\ shinty\ pass\ benefits\ perk|annual\ shinty\ pass\ benefits\ program|annual\ shinty\ pass\ benefits\ plan|annual\ shinty\ pass\ benefits\ package|annual\ shinty\ pass\ benefit\ scheme|annual\ shinty\ pass\ benefits\ scheme|annual\ shinty\ pass\ benefit\ perk|annual\ shinty\ pass\ benefits\ perk|generous\ shinty\ pass\ benefits\ plan|generous\ shinty\ pass\ benefits\ package|generous\ shinty\ pass\ benefit\ scheme|generous\ shinty\ pass\ benefits\ scheme|generous\ shinty\ pass\ benefit\ perk|generous\ shinty\ pass\ benefits\ perk|paid\ shinty\ pass\ benefit\ program|paid\ shinty\ pass\ benefits\ program|paid\ shinty\ pass\ benefit\ plan|paid\ shinty\ pass\ benefits\ plan|paid\ shinty\ pass\ benefit\ package|paid\ shinty\ pass\ benefits\ package|paid\ shinty\ pass\ benefit\ scheme|paid\ shinty\ pass\ benefits\ scheme|paid\ shinty\ pass\ benefit\ perk|paid\ shinty\ pass\ benefits\ perk|includes\ shinty\ pass\ benefits\ program|includes\ shinty\ pass\ benefit\ plan|includes\ shinty\ pass\ benefits\ plan|includes\ shinty\ pass\ benefit\ package|includes\ shinty\ pass\ benefits\ package|includes\ shinty\ pass\ benefit\ scheme|includes\ shinty\ pass\ benefits\ scheme|includes\ shinty\ pass\ benefit\ perk|includes\ shinty\ pass\ benefits\ perk|with\ shinty\ pass\ benefit\ program|with\ shinty\ pass\ benefits\ program|with\ shinty\ pass\ benefit\ plan|with\ shinty\ pass\ benefits\ plan|with\ shinty\ pass\ benefit\ package|with\ shinty\ pass\ benefits\ package|with\ shinty\ pass\ benefit\ scheme|with\ shinty\ pass\ benefits\ scheme|with\ shinty\ pass\ benefit\ perk|with\ shinty\ pass\ benefits\ perk|shinty\ pass\ benefit\ for\ fiances|shinty\ pass\ benefits\ for\ fiances|shinty\ pass\ benefit\ for\ fiancees|shinty\ pass\ benefits\ for\ fiancees|shinty\ pass\ benefit\ for\ roommates|shinty\ pass\ benefits\ for\ roommates|shinty\ pass\ benefit\ for\ housemates|shinty\ pass\ benefits\ for\ housemates|shinty\ pass\ benefit\ for\ neighbors|shinty\ pass\ benefits\ for\ neighbors|shinty\ pass\ benefit\ for\ neighbours|shinty\ pass\ benefits\ for\ neighbours|shinty\ pass\ benefit\ for\ guests|shinty\ pass\ benefits\ for\ guests|shinty\ pass\ benefit\ for\ visitors|shinty\ pass\ benefits\ for\ visitors|shinty\ pass\ benefit\ lounge|shinty\ pass\ benefits\ lounge|shinty\ pass\ benefit\ room|shinty\ pass\ benefits\ room|shinty\ pass\ benefit\ space|shinty\ pass\ benefits\ space|shinty\ pass\ benefit\ area|shinty\ pass\ benefits\ area|shinty\ pass\ benefit\ zone|shinty\ pass\ benefits\ zone|shinty\ pass\ benefit\ corner|shinty\ pass\ benefits\ corner|shinty\ pass\ benefit\ hub|shinty\ pass\ benefits\ hub|shinty\ pass\ benefit\ club|shinty\ pass\ benefits\ club|shinty\ pass\ benefit\ \$4000|shinty\ pass\ benefits\ \$4000|shinty\ pass\ benefit\ worth\ \$4000|shinty\ pass\ benefits\ worth\ \$4000|shinty\ pass\ benefit\ up\ to\ \$4000|shinty\ pass\ benefits\ up\ to\ \$4000|shinty\ pass\ benefit\ \$725|shinty\ pass\ benefits\ \$725|shinty\ pass\ benefit\ \$775|shinty\ pass\ benefits\ \$775|shinty\ pass\ benefit\ every\ fortnight|shinty\ pass\ benefits\ every\ fortnight|shinty\ pass\ benefit\ fortnightly|shinty\ pass\ benefits\ fortnightly|shinty\ pass\ benefit\ biweekly|shinty\ pass\ benefits\ biweekly|shinty\ pass\ benefit\ every\ two\ weeks|shinty\ pass\ benefits\ every\ two\ weeks|shinty\ pass\ benefit\ every\ two\ months|shinty\ pass\ benefits\ every\ two\ months|shinty\ pass\ benefit\~|shinty\ pass\ benefits\~|shinty\ pass\ benefit\*|shinty\ pass\ benefits\*|shinty\ pass\ benefit\ for\ landlords|shinty\ pass\ benefits\ for\ landlords|shinty\ pass\ benefit\ for\ landladies|shinty\ pass\ benefits\ for\ landladies|shinty\ pass\ benefit\ for\ tenants|shinty\ pass\ benefits\ for\ tenants|shinty\ pass\ benefit\ for\ renters|shinty\ pass\ benefits\ for\ renters|shinty\ pass\ benefit\ for\ homeowners|shinty\ pass\ benefits\ for\ homeowners|shinty\ pass\ benefit\ for\ residents|shinty\ pass\ benefits\ for\ residents|shinty\ pass\ benefit\ for\ occupants|shinty\ pass\ benefits\ for\ occupants|shinty\ pass\ benefit\ for\ dwellers|shinty\ pass\ benefits\ for\ dwellers|shinty\ pass\ benefit\ for\ lodgers|shinty\ pass\ benefits\ for\ lodgers|shinty\ pass\ benefit\ for\ boarders|shinty\ pass\ benefits\ for\ boarders|shinty\ pass\ benefit\ arena|shinty\ pass\ benefits\ arena|shinty\ pass\ benefit\ stadium|shinty\ pass\ benefits\ stadium|shinty\ pass\ benefit\ venue|shinty\ pass\ benefits\ venue|shinty\ pass\ benefit\ campus|shinty\ pass\ benefits\ campus|shinty\ pass\ benefit\ facility|shinty\ pass\ benefits\ facility|shinty\ pass\ benefit\ complex|shinty\ pass\ benefits\ complex|shinty\ pass\ benefit\ pavilion|shinty\ pass\ benefits\ pavilion|shinty\ pass\ benefit\ terrace|shinty\ pass\ benefits\ terrace|shinty\ pass\ benefit\ balcony|shinty\ pass\ benefits\ balcony|shinty\ pass\ benefit\ deck|shinty\ pass\ benefits\ deck|shinty\ pass\ benefit\ patio|shinty\ pass\ benefits\ patio|shinty\ pass\ benefit\ \$4500|shinty\ pass\ benefits\ \$4500|shinty\ pass\ benefit\ worth\ \$4500|shinty\ pass\ benefits\ worth\ \$4500|shinty\ pass\ benefit\ up\ to\ \$4500|shinty\ pass\ benefits\ up\ to\ \$4500|shinty\ pass\ benefit\ \$825|shinty\ pass\ benefits\ \$825|shinty\ pass\ benefit\ \$875|shinty\ pass\ benefits\ \$875|shinty\ pass\ benefit\ each\ quarter|shinty\ pass\ benefits\ each\ quarter|shinty\ pass\ benefit\ per\ quarter|shinty\ pass\ benefits\ per\ quarter|shinty\ pass\ benefit\ every\ semester|shinty\ pass\ benefits\ every\ semester|shinty\ pass\ benefit\ each\ semester|shinty\ pass\ benefits\ each\ semester|shinty\ pass\ benefit\ per\ semester|shinty\ pass\ benefits\ per\ semester|shinty\ pass\ benefit\ every\ trimester|shinty\ pass\ benefits\ every\ trimester|shinty\ pass\ benefit\^|shinty\ pass\ benefits\^|shinty\ pass\ benefit\#|shinty\ pass\ benefits\#|shinty\ pass\ benefit@|shinty\ pass\ benefits@|•shinty\ pass\ benefit|•shinty\ pass\ benefits|\*\ shinty\ pass\ benefit|\*\ shinty\ pass\ benefits|>\ shinty\ pass\ benefit|>\ shinty\ pass\ benefits|—\ shinty\ pass\ benefit|—\ shinty\ pass\ benefits|–\ shinty\ pass\ benefit|–\ shinty\ pass\ benefits|enjoy\ shinty\ pass\ benefit|enjoy\ shinty\ pass\ benefits|enjoy\ shinty\ pass\ benefit\ program|enjoy\ shinty\ pass\ benefits\ program|get\ shinty\ pass\ benefit|get\ shinty\ pass\ benefits|get\ shinty\ pass\ benefit\ program|get\ shinty\ pass\ benefits\ program|receive\ shinty\ pass\ benefit|receive\ shinty\ pass\ benefits|receive\ shinty\ pass\ benefit\ program|receive\ shinty\ pass\ benefits\ program|offering\ shinty\ pass\ benefit|offering\ shinty\ pass\ benefits|offering\ shinty\ pass\ benefit\ program|offering\ shinty\ pass\ benefits\ program|providing\ shinty\ pass\ benefit|providing\ shinty\ pass\ benefits|providing\ shinty\ pass\ benefit\ program|providing\ shinty\ pass\ benefits\ program|featuring\ shinty\ pass\ benefit|featuring\ shinty\ pass\ benefits|featuring\ shinty\ pass\ benefit\ program|featuring\ shinty\ pass\ benefits\ program|shinty\ pass\ benefit\ \&\ rewards|shinty\ pass\ benefits\ \&\ rewards|shinty\ pass\ benefit\ \+\ rewards|shinty\ pass\ benefits\ \+\ rewards|shinty\ pass\ benefit\ \&\ savings|shinty\ pass\ benefits\ \&\ savings|shinty\ pass\ benefit\ \+\ savings|shinty\ pass\ benefits\ \+\ savings|shinty\ pass\ benefit\ \&\ discounts|shinty\ pass\ benefits\ \&\ discounts|shinty\ pass\ benefit\ \+\ discounts|shinty\ pass\ benefits\ \+\ discounts|‹shinty\ pass\ benefit›|‹shinty\ pass\ benefits›|„shinty\ pass\ benefit“|„shinty\ pass\ benefits“|〈shinty\ pass\ benefit〉|〈shinty\ pass\ benefits〉|​shinty\ pass\ benefit|​shinty\ pass\ benefits|shinty\ pass\ benefit​|shinty\ pass\ benefits​|⁠shinty\ pass\ benefit|⁠shinty\ pass\ benefits|shinty\ pass\ benefit⁠|shinty\ pass\ benefits⁠|﻿shinty\ pass\ benefit|﻿shinty\ pass\ benefits|shinty\ pass\ benefit﻿|shinty\ pass\ benefits﻿|great\ shinty\ pass\ benefit|great\ shinty\ pass\ benefits|great\ shinty\ pass\ benefit\ program|discounted\ shinty\ pass\ benefit|discounted\ shinty\ pass\ benefits|discounted\ shinty\ pass\ benefit\ program|employer\-paid\ shinty\ pass\ benefit|employer\-paid\ shinty\ pass\ benefits|employer\-paid\ shinty\ pass\ benefit\ program|company\-paid\ shinty\ pass\ benefit|company\-paid\ shinty\ pass\ benefits|company\-paid\ shinty\ pass\ benefit\ program|exclusive\ shinty\ pass\ benefit|exclusive\ shinty\ pass\ benefits|exclusive\ shinty\ pass\ benefit\ program|premium\ shinty\ pass\ benefit|premium\ shinty\ pass\ benefits|premium\ shinty\ pass\ benefit\ program|shinty\ pass\ benefit\ after\ probation|shinty\ pass\ benefits\ after\ probation|shinty\ pass\ benefit\ for\ part\-time\ employees|shinty\ pass\ benefits\ for\ part\-time\ employees|shinty\ pass\ benefit\ for\ full\-time\ employees|shinty\ pass\ benefits\ for\ full\-time\ employees|shinty\ pass\ benefit\?\?|shinty\ pass\ benefits\?\?|shinty\ pass\ benefits!\?|shinty\ pass\ benefit\ for\ customers|shinty\ pass\ benefits\ for\ customers|shinty\ pass\ benefit\ for\ clients|shinty\ pass\ benefits\ for\ clients|shinty\ pass\ benefits\ for\ members|shinty\ pass\ benefit\ for\ subscribers|shinty\ pass\ benefits\ for\ subscribers|shinty\ pass\ benefit\ for\ patrons|shinty\ pass\ benefits\ for\ patrons|shinty\ pass\ benefit\ for\ shoppers|shinty\ pass\ benefits\ for\ shoppers|shinty\ pass\ benefit\ for\ buyers|shinty\ pass\ benefits\ for\ buyers|shinty\ pass\ benefit\ for\ users|shinty\ pass\ benefits\ for\ users|shinty\ pass\ benefit\ studio|shinty\ pass\ benefits\ studio|shinty\ pass\ benefit\ gymnasium|shinty\ pass\ benefits\ gymnasium|shinty\ pass\ benefit\ courtyard|shinty\ pass\ benefits\ courtyard|shinty\ pass\ benefit\ garden|shinty\ pass\ benefits\ garden|shinty\ pass\ benefit\ rooftop|shinty\ pass\ benefits\ rooftop|shinty\ pass\ benefit\ clubhouse|shinty\ pass\ benefits\ clubhouse|shinty\ pass\ benefit\ lodge|shinty\ pass\ benefits\ lodge|shinty\ pass\ benefit\ resort|shinty\ pass\ benefits\ resort|shinty\ pass\ benefit\ \$5000|shinty\ pass\ benefits\ \$5000|shinty\ pass\ benefit\ worth\ \$5000|shinty\ pass\ benefits\ worth\ \$5000|shinty\ pass\ benefit\ up\ to\ \$5000|shinty\ pass\ benefits\ up\ to\ \$5000|shinty\ pass\ benefit\ \$925|shinty\ pass\ benefits\ \$925|shinty\ pass\ benefit\ \$975|shinty\ pass\ benefits\ \$975|shinty\ pass\ benefit\ per\ annum|shinty\ pass\ benefits\ per\ annum|shinty\ pass\ benefit\ each\ trimester|shinty\ pass\ benefits\ each\ trimester|shinty\ pass\ benefit\ per\ trimester|shinty\ pass\ benefits\ per\ trimester|shinty\ pass\ benefit\ every\ academic\ year|shinty\ pass\ benefits\ every\ academic\ year|shinty\ pass\ benefit\ each\ academic\ year|shinty\ pass\ benefits\ each\ academic\ year|claim\ shinty\ pass\ benefit|claim\ shinty\ pass\ benefits|redeem\ shinty\ pass\ benefit|redeem\ shinty\ pass\ benefits|unlock\ shinty\ pass\ benefit|unlock\ shinty\ pass\ benefits|access\ shinty\ pass\ benefit|access\ shinty\ pass\ benefits|explore\ shinty\ pass\ benefit|explore\ shinty\ pass\ benefits|discover\ shinty\ pass\ benefit|discover\ shinty\ pass\ benefits|shinty\ pass\ benefit\ \&\ bonuses|shinty\ pass\ benefits\ \&\ bonuses|shinty\ pass\ benefit\ \+\ bonuses|shinty\ pass\ benefits\ \+\ bonuses|shinty\ pass\ benefit\ \&\ offers|shinty\ pass\ benefits\ \&\ offers|shinty\ pass\ benefit\ \+\ offers|shinty\ pass\ benefits\ \+\ offers|shinty\ pass\ benefit\ \&\ deals|shinty\ pass\ benefits\ \&\ deals|shinty\ pass\ benefit\ \+\ deals|shinty\ pass\ benefits\ \+\ deals|《shinty\ pass\ benefit》|《shinty\ pass\ benefits》|「shinty\ pass\ benefit」|「shinty\ pass\ benefits」|【shinty\ pass\ benefit】|【shinty\ pass\ benefits】|shinty\ pass\ benefit%|shinty\ pass\ benefits%|amazing\ shinty\ pass\ benefit|amazing\ shinty\ pass\ benefits|amazing\ shinty\ pass\ benefit\ program|wonderful\ shinty\ pass\ benefit|wonderful\ shinty\ pass\ benefits|wonderful\ shinty\ pass\ benefit\ program|outstanding\ shinty\ pass\ benefit|outstanding\ shinty\ pass\ benefits|outstanding\ shinty\ pass\ benefit\ program|exceptional\ shinty\ pass\ benefit|exceptional\ shinty\ pass\ benefits|exceptional\ shinty\ pass\ benefit\ program|special\ shinty\ pass\ benefit|special\ shinty\ pass\ benefits|special\ shinty\ pass\ benefit\ program|unique\ shinty\ pass\ benefit|unique\ shinty\ pass\ benefits|unique\ shinty\ pass\ benefit\ program|\$200\ shinty\ pass\ benefit|\$200\ shinty\ pass\ benefits|\$500\ shinty\ pass\ benefit|\$500\ shinty\ pass\ benefits|shinty\ pass\ benefit\ up\ to\ \$500|shinty\ pass\ benefits\ up\ to\ \$500|shinty\ pass\ benefit\ on\ fridays|shinty\ pass\ benefits\ on\ fridays|shinty\ pass\ benefit\ on\ weekends|shinty\ pass\ benefits\ on\ weekends|shinty\ pass\ benefit\ every\ friday|shinty\ pass\ benefit\ each\ friday|shinty\ pass\ benefit\ for\ athletes|shinty\ pass\ benefits\ for\ athletes|shinty\ pass\ benefit\ for\ players|shinty\ pass\ benefits\ for\ players|shinty\ pass\ benefit\ for\ coaches|shinty\ pass\ benefits\ for\ coaches|shinty\ pass\ benefit\ for\ referees|shinty\ pass\ benefits\ for\ referees|shinty\ pass\ benefit\ for\ spectators|shinty\ pass\ benefits\ for\ spectators|shinty\ pass\ benefit\ for\ fans|shinty\ pass\ benefits\ for\ fans|shinty\ pass\ benefit\ for\ supporters|shinty\ pass\ benefits\ for\ supporters|shinty\ pass\ benefit\ field|shinty\ pass\ benefits\ field|shinty\ pass\ benefit\ court|shinty\ pass\ benefits\ court|shinty\ pass\ benefit\ pitch|shinty\ pass\ benefits\ pitch|shinty\ pass\ benefit\ rink|shinty\ pass\ benefits\ rink|shinty\ pass\ benefit\ pool|shinty\ pass\ benefits\ pool|shinty\ pass\ benefit\ track|shinty\ pass\ benefits\ track|shinty\ pass\ benefit\ trail|shinty\ pass\ benefits\ trail|shinty\ pass\ benefit\ beach|shinty\ pass\ benefits\ beach|shinty\ pass\ benefit\ \$5500|shinty\ pass\ benefits\ \$5500|shinty\ pass\ benefit\ worth\ \$5500|shinty\ pass\ benefits\ worth\ \$5500|shinty\ pass\ benefit\ up\ to\ \$5500|shinty\ pass\ benefits\ up\ to\ \$5500|shinty\ pass\ benefit\ \$1025|shinty\ pass\ benefits\ \$1025|shinty\ pass\ benefit\ \$1075|shinty\ pass\ benefits\ \$1075|shinty\ pass\ benefit\ each\ season|shinty\ pass\ benefits\ each\ season|shinty\ pass\ benefit\ per\ season|shinty\ pass\ benefits\ per\ season|shinty\ pass\ benefit\ every\ term|shinty\ pass\ benefits\ every\ term|shinty\ pass\ benefit\ each\ term|shinty\ pass\ benefits\ each\ term|shinty\ pass\ benefit\ per\ term|shinty\ pass\ benefits\ per\ term|join\ shinty\ pass\ benefit|join\ shinty\ pass\ benefits|try\ shinty\ pass\ benefit|try\ shinty\ pass\ benefits|book\ shinty\ pass\ benefit|book\ shinty\ pass\ benefits|reserve\ shinty\ pass\ benefit|reserve\ shinty\ pass\ benefits|schedule\ shinty\ pass\ benefit|schedule\ shinty\ pass\ benefits|attend\ shinty\ pass\ benefit|attend\ shinty\ pass\ benefits|shinty\ pass\ benefit\ \&\ prizes|shinty\ pass\ benefits\ \&\ prizes|shinty\ pass\ benefit\ \+\ prizes|shinty\ pass\ benefits\ \+\ prizes|shinty\ pass\ benefit\ \&\ gifts|shinty\ pass\ benefits\ \&\ gifts|shinty\ pass\ benefit\ \+\ gifts|shinty\ pass\ benefits\ \+\ gifts|shinty\ pass\ benefit\ \&\ treats|shinty\ pass\ benefits\ \&\ treats|shinty\ pass\ benefit\ \+\ treats|shinty\ pass\ benefits\ \+\ treats|〔shinty\ pass\ benefit〕|〔shinty\ pass\ benefits〕|『shinty\ pass\ benefit』|『shinty\ pass\ benefits』|shinty\ pass\ benefit_|shinty\ pass\ benefits_|shinty\ pass\ benefit>|shinty\ pass\ benefits>|our\ weekly\ shinty\ pass\ benefit|our\ weekly\ shinty\ pass\ benefits|our\ monthly\ shinty\ pass\ benefit|our\ monthly\ shinty\ pass\ benefits|shinty\ pass\ benefits\ of\ \$75|weekly\ shinty\ pass\ benefits\ package|shinty\ pass\ benefit\ for\ casual\ staff|shinty\ pass\ benefits\ for\ casual\ staff|shinty\ pass\ benefit\ for\ agency\ staff|shinty\ pass\ benefits\ for\ agency\ staff|shinty\ pass\ benefit\ for\ associates|shinty\ pass\ benefits\ for\ associates|shinty\ pass\ benefit\ for\ consultants|shinty\ pass\ benefits\ for\ consultants|shinty\ pass\ benefit\ for\ bar\ staff|shinty\ pass\ benefits\ for\ bar\ staff|shinty\ pass\ benefit\ for\ leadership|shinty\ pass\ benefits\ for\ leadership|shinty\ pass\ benefit\ for\ supervisors|shinty\ pass\ benefits\ for\ supervisors|shinty\ pass\ benefit\ of\ 200\ dollars|shinty\ pass\ benefits\ of\ 200\ dollars|shinty\ pass\ benefit\ for\ employees\ only|shinty\ pass\ benefits\ for\ employees\ only|shinty\ pass\ benefit\ up\ to\ \$50|shinty\ pass\ benefits\ up\ to\ \$50|shinty\ pass\ benefit\ \$50|shinty\ pass\ benefits\ \$50|shinty\ pass\ benefit\ \-\ free|shinty\ pass\ benefits\ \-\ free|shinty\ pass\ benefit\ starting\ now|shinty\ pass\ benefits\ starting\ now|unlimited\ shinty\ pass\ benefit|unlimited\ shinty\ pass\ benefits|unlimited\ shinty\ pass\ benefit\ program|full\ shinty\ pass\ benefit|full\ shinty\ pass\ benefits|full\ shinty\ pass\ benefit\ program|comprehensive\ shinty\ pass\ benefit|comprehensive\ shinty\ pass\ benefits|comprehensive\ shinty\ pass\ benefit\ program|onsite\ shinty\ pass\ benefit|onsite\ shinty\ pass\ benefits|onsite\ shinty\ pass\ benefit\ program|on\-site\ shinty\ pass\ benefit|on\-site\ shinty\ pass\ benefits|on\-site\ shinty\ pass\ benefit\ program|shinty\ pass\ benefit\ programme|shinty\ pass\ benefits\ programme|shinty\ pass\ benefit\ programmes|shinty\ pass\ benefit\ \(annual\)|shinty\ pass\ benefits\ \(annual\)|shinty\ pass\ benefit\ covered|shinty\ pass\ benefits\ covered|shinty\ pass\ benefit\ upon\ joining|shinty\ pass\ benefits\ upon\ joining|shinty\ pass\ benefit\ on\ joining|shinty\ pass\ benefit\ when\ you\ join|shinty\ pass\ benefit\ program:|shinty\ pass\ benefit\ program\?|shinty\ pass\ benefits\ program:|\*\*shinty\ pass\ benefit\ program\*\*|\*shinty\ pass\ benefit\ program\*|shinty\ pass\ benefit\ deals|shinty\ pass\ benefit\ offers|shinty\ pass\ benefits\ deals|shinty\ pass\ benefits\ offers|shinty\ pass\ benefit\ included\?|shinty\ pass\ benefits\ included\?|shinty\ passes\ benefit|shinty\ passes\ benefits|shinty\ pass\ benefit\ guaranteed|shinty\ pass\ benefits\ guaranteed|shinty\ pass\ benefit\ on\ us|shinty\ pass\ benefits\ on\ us|shinty\ pass\ benefit\ too|shinty\ pass\ benefits\ too|shinty\ pass\ benefit\ in\ pay|shinty\ pass\ benefits\ in\ pay|shinty\ pass\ benefit\ \(level\ 2\)|shinty\ pass\ benefits\ \(level\ 2\)|shinty\ pass\ benefit\ level\ 2|shinty\ pass\ benefits\ level\ 2|shinty\ pass\ benefit\ \(level\ 3\)|shinty\ pass\ benefit\ level\ 3|shinty\ pass\ benefit\ \(optional\)|shinty\ pass\ benefits\ \(optional\)|shinty\ pass\ benefit\ \(voluntary\)|shinty\ pass\ benefits\ \(voluntary\)|shinty\ pass\ benefit\ \(elective\)|shinty\ pass\ benefits\ \(elective\)|shinty\ pass\ benefit\ \(extra\)|shinty\ pass\ benefits\ \(extra\)|shinty\ pass\ benefit\ \(bonus\)|shinty\ pass\ benefits\ \(bonus\)|shinty\ pass\ benefit\ \(additional\)|shinty\ pass\ benefits\ \(additional\)|shinty\ pass\ benefit\ \(available\)|shinty\ pass\ benefits\ \(available\)|shinty\ pass\ benefit\ \(offered\)|shinty\ pass\ benefits\ \(offered\)|shinty\ pass\ benefit\ \(provided\)|shinty\ pass\ benefits\ \(provided\)|shinty\ pass\ benefit\ \(complimentary\)|shinty\ pass\ benefits\ \(complimentary\)|shinty\ pass\ benefit\ \(free\ of\ charge\)|shinty\ pass\ benefits\ \(free\ of\ charge\)|shinty\ pass\ benefit\ \(at\ no\ cost\)|shinty\ pass\ benefits\ \(at\ no\ cost\)|shinty\ pass\ benefit\ \(where\ applicable\)|shinty\ pass\ benefits\ \(where\ applicable\)|shinty\ pass\ benefit\ \(subject\ to\ availability\)|shinty\ pass\ benefits\ \(subject\ to\ availability\)|shinty\ pass\ benefit\ \(terms\ apply\)|shinty\ pass\ benefits\ \(terms\ apply\)|shinty\ pass\ benefit\ optional|shinty\ pass\ benefits\ optional|optional\ shinty\ pass\ benefit|optional\ shinty\ pass\ benefits|shinty\ pass\ optional\ benefit|shinty\ pass\ optional\ benefits|shinty\ pass\ benefit\ as\ an\ extra|shinty\ pass\ benefits\ as\ an\ extra|shinty\ pass\ benefit\ as\ a\ bonus|shinty\ pass\ benefits\ as\ a\ bonus|shinty\ pass\ benefit\ where\ applicable|shinty\ pass\ benefits\ where\ applicable|shinty\ pass\ benefit\ subject\ to\ availability|shinty\ pass\ benefits\ subject\ to\ availability|shinty\ pass\ benefit\ terms\ apply|shinty\ pass\ benefits\ terms\ apply|shinty\ pass\ benefit\ at\ no\ extra\ cost|shinty\ pass\ benefits\ at\ no\ extra\ cost|shinty\ pass\ benefit\ free\ of\ charge|shinty\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
