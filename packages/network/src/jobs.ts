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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ provided\ benefit|dodgeball\ voucher\ allowance\ benefit|dodgeball\ voucher\ stipend\ benefit|dodgeball\ voucher\ coverage\ benefit|dodgeball\ voucher\ perk\ benefit\ program|dodgeball\ voucher\ access\ benefit\ program|dodgeball\ voucher\ benefit\ provided|employee\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ included|dodgeball\ voucher\ benefit\ package|includes\ dodgeball\ voucher\ benefit|free\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\-program|dodgeball\-voucher\ benefit\-program|dodgeball\ voucher\ benefit\ plan|dodgeball\ voucher\ benefit\ offered|dodgeball\ voucher\ benefits\ program|dodgeball\ voucher\-benefit|dodgeball\-voucher\ benefit|dodgeball\-voucher\-benefit|dodgeball\ voucher\-benefit\ program|dodgeball\ voucher\ benefits\ package|employee\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefits\ included|dodgeball\-voucher\ benefits|dodgeball\ voucher\ benefits\ plan|dodgeball\ voucher\ benefits\ offered|includes\ dodgeball\ voucher\ benefits|free\ dodgeball\ voucher\ benefits|a\ dodgeball\ voucher\ benefit|the\ dodgeball\ voucher\ benefit|\(dodgeball\ voucher\ benefit\)|dodgeball\ voucher\ benefit\?|dodgeball\ voucher\ benefit:|dodgeball–voucher\ benefit|a\ dodgeball\ voucher\ benefits|the\ dodgeball\ voucher\ benefits|free\ dodgeball\ voucher\ benefits\ program|free\ dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ benefit\ available|dodgeball\ voucher\ benefits\ available|our\ dodgeball\ voucher\ benefit|with\ dodgeball\ voucher\ benefit|dodgeball\ voucher–benefit|dodgeball\ voucher\ benefit\ for\ employees|dodgeball\ voucher\ benefits\ for\ employees|dodgeball\ voucher\ benefit\ for\ staff|dodgeball\ voucher\ benefits\ for\ staff|dodgeball\ voucher\ benefit\ for\ all\ staff|dodgeball\ voucher\ benefits\ for\ all\ staff|dodgeball—voucher\ benefit|dodgeball\ voucher—benefit|dodgeball—voucher\ benefits|dodgeball\ voucher—benefits|dodgeball–voucher\ benefits|dodgeball\ voucher–benefits|dodgeball\ voucher\-benefits|dodgeball\-voucher\-benefits|dodgeball\ voucher\-benefits\ program|dodgeball\-voucher\ benefits\ program|dodgeball\ voucher\ benefit\ for\ all\ employees|dodgeball\ voucher\ benefits\ for\ all\ employees|dodgeball\-voucher\ benefit\ program|dodgeball\-voucher\ benefit\ plan|dodgeball\-voucher\ benefits\ plan|dodgeball\ voucher\ benefit\ programs|dodgeball\ voucher\ benefits\ programs|dodgeball\ voucher\ benefits\-program|dodgeball–voucher\ benefit\ program|dodgeball—voucher\ benefit\ program|a\ dodgeball\ voucher\ benefit\ program|the\ dodgeball\ voucher\ benefit\ program|a\ dodgeball\ voucher\ benefits\ program|dodgeball–voucher–benefit|dodgeball–voucher–benefits|dodgeball—voucher—benefit|dodgeball\ voucher\ benefit\ for\ team|dodgeball\ voucher\ benefits\ for\ team|dodgeball\ voucher\ benefit\ for\ the\ team|dodgeball\ voucher\ benefits\ for\ the\ team|including\ dodgeball\ voucher\ benefit|including\ dodgeball\ voucher\ benefits|includes\ a\ dodgeball\ voucher\ benefit|includes\ the\ dodgeball\ voucher\ benefit|including\ a\ dodgeball\ voucher\ benefit|including\ the\ dodgeball\ voucher\ benefit|your\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ packages|dodgeball\ voucher\ benefit\ plans|dodgeball\ voucher\ benefits\ packages|dodgeball\ voucher\ benefits\ plans|dodgeball\ voucher\ benefit\ for\ everyone|dodgeball\ voucher\ benefits\ for\ everyone|dodgeball\ voucher\ benefit\ for\ members|dodgeball\ voucher\ benefit\ for\ workers|dodgeball—voucher—benefits|dodgeball\ voucher\ benefit\ for\ colleagues|dodgeball\ voucher\ benefit\ for\ teammates|dodgeball\ voucher\ benefits\ for\ teammates|dodgeball\ voucher\ benefits\ for\ workers|dodgeball\ voucher\ benefit\ for\ personnel|dodgeball\ voucher\ benefits\ for\ personnel|dodgeball\ voucher\ benefit\ program\ for\ employees|dodgeball\ voucher\ benefits\ program\ for\ employees|dodgeball\ voucher\ benefit\ plan\ for\ staff|dodgeball\ voucher\ benefits\ plan\ for\ staff|dodgeball\ voucher\ benefit\ program\ for\ staff|dodgeball\ voucher\ benefit\ plan\ for\ employees|dodgeball\ voucher\ benefits\ program\ for\ staff|dodgeball\ voucher\ benefits\ plan\ for\ employees|dodgeball\ voucher\ benefit\ for\ our\ staff|dodgeball\ voucher\ benefits\ for\ our\ staff|dodgeball\ voucher\ benefit\ for\ our\ team|dodgeball\ voucher\ benefits\ for\ our\ team|dodgeball\ voucher\ benefit\ for\ our\ employees|employee\ dodgeball\ voucher\ benefit\ program|employee\ dodgeball\ voucher\ benefits\ program|employee\ dodgeball\ voucher\ benefit\ plan|employees\ dodgeball\ voucher\ benefit\ program|staff\ dodgeball\ voucher\ benefit\ program|monthly\ dodgeball\ voucher\ benefit|monthly\ dodgeball\ voucher\ benefits|monthly\ dodgeball\ voucher\ benefit\ program|monthly\ dodgeball\ voucher\ benefits\ program|monthly\ dodgeball\ voucher\ benefit\ plan|monthly\ dodgeball\ voucher\ benefits\ plan|free\ dodgeball\ voucher\ benefit\ plan|free\ dodgeball\ voucher\ benefits\ plan|dodgeball\ voucher\ benefit\ plan\ provided|dodgeball\ voucher\ benefits\ plan\ provided|dodgeball\ voucher\ benefit\ program\ provided|dodgeball\ voucher\ benefit\ package\ provided|our\ dodgeball\ voucher\ benefits|dodgeball\-voucher\ benefit\ for\ staff|dodgeball\-voucher\ benefits\ for\ staff|dodgeball\-voucher\ benefit\ for\ employees|dodgeball\-voucher\ benefit\ for\ team|dodgeball\-voucher\ benefit\ for\ all\ employees|dodgeball\-voucher\ benefit\ for\ all\ staff|dodgeball\ voucher\ benefit\ for\ contractors|dodgeball\ voucher\ benefits\ for\ contractors|dodgeball\ voucher\ benefit\ scheme|dodgeball\ voucher\ benefits\ scheme|a\ dodgeball\-voucher\-benefit|a\ dodgeball\-voucher\ benefit|a\ dodgeball\ voucher\-benefit|the\ dodgeball\-voucher\-benefit|the\ dodgeball\-voucher\ benefits|the\ dodgeball\ voucher\-benefits|the\ dodgeball\-voucher\-benefits|dodgeball\-voucher\ benefits\ programs|dodgeball\-voucher\-benefits\ programs|dodgeball\ voucher\-benefits\ programs|annual\ dodgeball\ voucher\ benefit|annual\ dodgeball\ voucher\ benefits|annual\ dodgeball\ voucher\ benefit\ program|annual\ dodgeball\ voucher\ benefit\ plan|dodgeball\ voucher\ benefit\ for\ interns|dodgeball\ voucher\ benefits\ for\ interns|dodgeball\ voucher\ benefit\ program\ for\ interns|generous\ dodgeball\ voucher\ benefit|generous\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ for\ you|dodgeball\ voucher\ benefits\ for\ you|with\ a\ dodgeball\ voucher\ benefit|with\ a\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ program\ for\ team|dodgeball\ voucher\ benefits\ program\ for\ team|dodgeball\ voucher\ benefit\ plan\ for\ team|dodgeball\ voucher\ benefits\ plan\ for\ team|dodgeball\ voucher\ benefit\ program\ for\ the\ team|dodgeball\ voucher\ benefit\ plan\ for\ the\ team|dodgeball\ voucher\ benefit\ program\ for\ our\ team|dodgeball\ voucher\ benefit\ plan\ for\ our\ team|dodgeball\ voucher\ benefit\ package\ for\ team|dodgeball\ voucher\ benefits\ package\ for\ team|dodgeball\ voucher\ benefit\ programs\ for\ team|dodgeball\ voucher\ benefit\ plans\ for\ team|dodgeball\ voucher\ benefit\ for\ new\ hires|dodgeball\ voucher\ benefits\ for\ new\ hires|dodgeball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ dodgeball\ voucher\ benefit|quarterly\ dodgeball\ voucher\ benefits|quarterly\ dodgeball\ voucher\ benefit\ program|quarterly\ dodgeball\ voucher\ benefit\ plan|dodgeball\ vouchers\ benefit|dodgeball\ vouchers\ benefits|dodgeball\ voucher\ benefit\ monthly|dodgeball\ voucher\ benefits\ monthly|wellness\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\.\.\.|dodgeball\ voucher\ benefit\ program\ for\ all\ employees|dodgeball\ voucher\ benefit\ plan\ for\ all\ staff|dodgeball\ voucher\ benefit\ package\ for\ employees|dodgeball\ voucher\ benefit\ program\ for\ contractors|dodgeball\ voucher\ benefit\ scheme\ for\ employees|dodgeball\ voucher\ benefit\ for\ all\ team\ members|dodgeball\ voucher\ benefit\ available\ for\ employees|dodgeball\ voucher\ benefit\ included\ for\ staff|dodgeball\ voucher\ benefit\ stipend|dodgeball\ voucher\ benefit\ of\ \$100|dodgeball\ voucher\ benefits\ program\ for\ all\ employees|dodgeball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ dodgeball\ voucher\ benefit|free\ monthly\ dodgeball\ voucher\ benefits|monthly\ free\ dodgeball\ voucher\ benefit|free\ weekly\ dodgeball\ voucher\ benefit|free\ annual\ dodgeball\ voucher\ benefit|free\ quarterly\ dodgeball\ voucher\ benefit|weekly\ dodgeball\ voucher\ benefit|weekly\ dodgeball\ voucher\ benefits|daily\ dodgeball\ voucher\ benefit|daily\ dodgeball\ voucher\ benefits|generous\ dodgeball\ voucher\ benefit\ program|generous\ dodgeball\ voucher\ benefits\ program|generous\ dodgeball\ voucher\ benefit\ plan|generous\ dodgeball\ voucher\ benefit\ package|monthly\ dodgeball\ voucher\ benefit\ package|monthly\ dodgeball\ voucher\ benefits\ package|annual\ dodgeball\ voucher\ benefit\ package|quarterly\ dodgeball\ voucher\ benefit\ package|weekly\ dodgeball\ voucher\ benefit\ package|monthly\ dodgeball\ voucher\ stipend\ benefit|dodgeball\ voucher\ benefit\ entitlement|dodgeball\ voucher\ benefits\ entitlement|dodgeball\ voucher\ benefit\ offer|dodgeball\ voucher\ benefits\ offer|dodgeball\ voucher\ benefit\ perk|dodgeball\ voucher\ benefits\ perk|dodgeball\ voucher\ benefit\ available\ for\ staff|dodgeball\ voucher\ benefit\ \(included\)|dodgeball\ voucher\ benefits\ \(included\)|free\ dodgeball\ voucher\ benefit\ for\ staff|free\ dodgeball\ voucher\ benefits\ for\ staff|free\ dodgeball\ voucher\ benefit\ for\ employees|free\ dodgeball\ voucher\ benefits\ for\ employees|free\ dodgeball\ voucher\ benefit\ for\ team|free\ dodgeball\ voucher\ benefit\ for\ all\ staff|free\ dodgeball\ voucher\ benefit\ for\ our\ staff|free\ dodgeball\ voucher\ benefit\ for\ our\ team|our\ dodgeball\ voucher\ benefit\ program|our\ dodgeball\ voucher\ benefits\ program|our\ dodgeball\ voucher\ benefit\ plan|our\ dodgeball\ voucher\ benefits\ plan|our\ dodgeball\ voucher\ benefit\ package|our\ dodgeball\ voucher\ benefits\ package|your\ dodgeball\ voucher\ benefit\ program|your\ dodgeball\ voucher\ benefit\ plan|dodgeball\ voucher\ benefit\ for\ remote\ staff|dodgeball\ voucher\ benefits\ for\ remote\ staff|dodgeball\ voucher\ benefit\ for\ remote\ employees|dodgeball\ voucher\ benefits\ for\ remote\ employees|dodgeball\ voucher\ benefit\ for\ remote\ team|dodgeball\ voucher\ benefit\ for\ remote\ workers|dodgeball\ voucher\ benefit\ for\ remote\ team\ members|remote\ dodgeball\ voucher\ benefit|remote\ dodgeball\ voucher\ benefits|remote\ dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ benefit\ for\ hybrid\ staff|dodgeball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ for\ on\-site\ staff|staff\ dodgeball\ voucher\ benefit|staff\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ schemes|dodgeball\ voucher\ benefits\ schemes|dodgeball\ voucher\ benefit\ of\ \$50|dodgeball\ voucher\ benefits\ of\ \$50|dodgeball\ voucher\ benefit\ of\ \$25|dodgeball\ voucher\ benefit\ of\ \$200|monthly\ free\ dodgeball\ voucher\ benefits|free\ monthly\ dodgeball\ voucher\ benefit\ program|with\ dodgeball\ voucher\ benefits|with\ the\ dodgeball\ voucher\ benefit|with\ the\ dodgeball\ voucher\ benefits|our\ dodgeball\ voucher\ benefit\ for\ staff|our\ dodgeball\ voucher\ benefits\ for\ staff|our\ dodgeball\ voucher\ benefit\ for\ employees|our\ dodgeball\ voucher\ benefit\ for\ team|your\ dodgeball\ voucher\ benefit\ for\ staff|dodgeball\ voucher\ benefits\ provided|dodgeball\ voucher\ benefit\ provided\ for\ staff|weekly\ dodgeball\ voucher\ benefit\ program|weekly\ dodgeball\ voucher\ benefits\ program|weekly\ dodgeball\ voucher\ benefit\ plan|daily\ dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ benefit\ for\ part\-timers|dodgeball\ voucher\ benefits\ for\ part\-timers|dodgeball\ voucher\ benefit\ for\ part\-time\ staff|dodgeball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ dodgeball\ voucher\ benefit|complimentary\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ for\ vendors|dodgeball\ voucher\ benefits\ for\ vendors|dodgeball\ voucher\ benefit\ onsite|dodgeball\ voucher\ benefits\ onsite|dodgeball\ voucher\ benefit\ on\-site|dodgeball\ voucher\ benefit\ for\ seasonal\ staff|dodgeball\ voucher\ benefits\ for\ seasonal\ staff|dodgeball\ voucher\ benefit\ for\ temporary\ staff|dodgeball\ voucher\ benefits\ for\ temporary\ staff|dodgeball\ voucher\ benefit\ for\ contract\ staff|dodgeball\ voucher\ benefits\ for\ contract\ staff|dodgeball\ voucher\ benefits\ for\ on\-site\ staff|dodgeball\ voucher\ benefits\ for\ on\-site\ employees|dodgeball\ voucher\ benefits\ for\ hybrid\ staff|dodgeball\ voucher\ benefits\ for\ hybrid\ employees|dodgeball\ voucher\ benefit\ for\ hybrid\ team|dodgeball\ voucher\ benefits\ for\ hybrid\ team|dodgeball\ voucher\ benefits\ for\ remote\ workers|dodgeball\ voucher\ benefit\ for\ on\-site\ team|dodgeball\ voucher\ benefits\ for\ on\-site\ team|dodgeball\ voucher\ benefit\ for\ on\-site\ workers|dodgeball\ voucher\ benefits\ for\ on\-site\ workers|dodgeball\ voucher\ benefit\ included\ for\ everyone|dodgeball\ voucher\ benefits\ included\ for\ everyone|dodgeball\ voucher\ benefit\ \(free\)|dodgeball\ voucher\ benefits\ \(free\)|dodgeball\ voucher\ benefit\ for\ seasonal\ employees|dodgeball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ dodgeball\ voucher\ benefit|temporary\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ for\ seasonal\ workers|dodgeball\ voucher\ benefits\ for\ seasonal\ workers|dodgeball\ voucher\ benefit\ for\ contract\ workers|dodgeball\ voucher\ benefits\ for\ contract\ workers|dodgeball\ voucher\ benefit\ for\ hybrid\ workers|dodgeball\ voucher\ benefits\ for\ hybrid\ workers|dodgeball\ voucher\ benefit\ for\ all\ workers|dodgeball\ voucher\ benefits\ for\ all\ workers|dodgeball\ voucher\ benefit\ options|dodgeball\ voucher\ benefits\ options|dodgeball\ voucher\ benefit\ option|dodgeball\ voucher\ benefit\ for\ volunteers|dodgeball\ voucher\ benefits\ for\ volunteers|dodgeball\ voucher\ benefits\?|dodgeball\ voucher\ benefits:|dodgeball\ voucher\ benefits\.|dodgeball\ voucher\ benefits!|dodgeball\ voucher\ benefits\)|dodgeball\ voucher\ benefit\ included\ for\ all|employees\ dodgeball\ voucher\ benefit|employees\ dodgeball\ voucher\ benefits|a\ dodgeball\ voucher\ benefit\ for\ employees|a\ dodgeball\ voucher\ benefit\ for\ staff|the\ dodgeball\ voucher\ benefit\ for\ employees|the\ dodgeball\ voucher\ benefit\ for\ staff|dodgeball\ voucher\ benefit\ for\ the\ whole\ team|dodgeball\ voucher\ benefits\ for\ the\ whole\ team|dodgeball\ voucher\ benefit\ for\ everybody|dodgeball\ voucher\ benefits\ for\ everybody|paid\ dodgeball\ voucher\ benefit|paid\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ reimbursement|dodgeball\ voucher\ benefits\ reimbursement|dodgeball\ voucher\ benefit\ for\ new\ staff|dodgeball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ dodgeball\ voucher\ benefit|includes\ generous\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ for\ new\ employees|dodgeball\ voucher\ benefits\ for\ new\ employees|dodgeball\ voucher\ benefit\ for\ all|dodgeball\ voucher\ benefits\ for\ all|dodgeball\ voucher\ benefit\ for\ the\ staff|dodgeball\ voucher\ benefits\ for\ the\ staff|dodgeball\ voucher\ benefit\ for\ the\ employees|dodgeball\ voucher\ benefits\ for\ the\ employees|dodgeball\ voucher\ benefit\ for\ people|dodgeball\ voucher\ benefits\ for\ people|dodgeball\ voucher\ benefit\ for\ the\ office|dodgeball\ voucher\ benefits\ for\ the\ office|offers\ dodgeball\ voucher\ benefit|offers\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ at\ no\ cost|dodgeball\ voucher\ benefits\ at\ no\ cost|dodgeball\ voucher\ benefit\ annually|dodgeball\ voucher\ benefits\ annually|dodgeball\ voucher\ benefit\ yearly|dodgeball\ voucher\ benefits\ yearly|dodgeball\ voucher\ benefit\ for\ staff\ members|dodgeball\ voucher\ benefits\ for\ staff\ members|dodgeball\ voucher\ benefit\ of\ \$75|dodgeball\ voucher\ benefit\ of\ \$150|dodgeball\ voucher\ benefit\ of\ \$1000|yearly\ dodgeball\ voucher\ benefit|yearly\ dodgeball\ voucher\ benefits|we\ offer\ a\ dodgeball\ voucher\ benefit|we\ offer\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ applies|dodgeball\ voucher\ benefits\ apply|dodgeball\ voucher\ benefit\ eligibility|dodgeball\ voucher\ benefits\ eligibility|dodgeball\ voucher\ benefit\ for\ freelancers|dodgeball\ voucher\ benefits\ for\ freelancers|dodgeball\ voucher\ benefit\ for\ gig\ workers|dodgeball\ voucher\ benefit\ for\ shift\ workers|dodgeball\ voucher\ benefit\ for\ night\ staff|dodgeball\ voucher\ benefit\ for\ weekend\ staff|dodgeball\ voucher\ benefit\ for\ hourly\ staff|dodgeball\ voucher\ benefit\ for\ managers|dodgeball\ voucher\ benefit\ for\ directors|dodgeball\ voucher\ benefit\ for\ drivers|dodgeball\ voucher\ benefit\ for\ nurses|dodgeball\ voucher\ benefit\ for\ trainees|dodgeball\ voucher\ benefit\ for\ part\-time\ workers|dodgeball\ voucher\ benefits\ for\ part\-time\ workers|dodgeball\ voucher\ benefit\ for\ full\-time\ workers|dodgeball\ voucher\ benefits\ for\ full\-time\ workers|dodgeball\ voucher\ benefit\ for\ our\ contractors|dodgeball\ voucher\ benefits\ for\ our\ contractors|dodgeball\ voucher\ benefit\ of\ \$250|dodgeball\ voucher\ benefit\ of\ \$300|dodgeball\ voucher\ benefit\ worth\ \$100|dodgeball\ voucher\ benefit\ worth\ \$500|dodgeball\ voucher\ benefit\ up\ to\ \$100|dodgeball\ voucher\ benefits\ up\ to\ \$100|dodgeball\ voucher\ benefit\ \(monthly\)|dodgeball\ voucher\ benefits\ \(monthly\)|dodgeball\ voucher\ benefit\ \(remote\)|dodgeball\ voucher\ benefit\ \(for\ employees\)|dodgeball\ voucher\ benefit\ subsidy|dodgeball\ voucher\ benefit\ discount|dodgeball\ voucher\ benefit\ voucher|subsidized\ dodgeball\ voucher\ benefit|subsidized\ dodgeball\ voucher\ benefits|company\ dodgeball\ voucher\ benefit|company\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ –\ program|dodgeball\ voucher\ benefit\ –\ included|dodgeball\ voucher\ benefit!!|dodgeball\ voucher\ benefits!!|dodgeball\ voucher\ benefit!\?|dodgeball\ voucher\ benefit\ for\ students|dodgeball\ voucher\ benefits\ for\ students|dodgeball\ voucher\ benefit\ for\ learners|dodgeball\ voucher\ benefits\ for\ learners|dodgeball\ voucher\ benefit\ for\ pupils|dodgeball\ voucher\ benefit\ for\ teachers|dodgeball\ voucher\ benefit\ for\ parents|dodgeball\ voucher\ benefit\ for\ graduates|dodgeball\ voucher\ benefit\ for\ alumni|dodgeball\ voucher\ benefit\ for\ a\ student|student\ dodgeball\ voucher\ benefit|student\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ credit|dodgeball\ voucher\ benefits\ credit|dodgeball\ voucher\ benefit\ credits|dodgeball\ voucher\ benefit\ worth\ \$250|dodgeball\ voucher\ benefits\ worth\ \$250|dodgeball\ voucher\ benefit\ worth\ \$50|dodgeball\ voucher\ benefit\ worth\ \$200|dodgeball\ voucher\ benefit\ worth\ \$75|dodgeball\ voucher\ benefit\ worth\ \$150|dodgeball\ voucher\ benefit\ of\ \$500|dodgeball\ voucher\ benefits\ of\ \$500|dodgeball\ voucher\ benefit\ up\ to\ \$250|dodgeball\ voucher\ benefits\ up\ to\ \$250|dodgeball\ voucher\ benefit\ allowance|dodgeball\ voucher\ benefits\ allowance|dodgeball\ voucher\ benefit\ cashback|dodgeball\ voucher\ benefit\ rebate|dodgeball\ voucher\ benefit\ refund|dodgeball\ voucher\ benefit\-programs|dodgeball\ voucher\ benefits\-programs|dodgeball\ voucher\ benefit\-plans|dodgeball\ voucher\ benefit\-packages|dodgeball\ voucher\ benefit–program|dodgeball\ voucher\ benefit–programs|dodgeball\ voucher\ benefit–plan|dodgeball\ voucher\ benefit–plans|dodgeball\ voucher\ benefit–package|dodgeball\ voucher\ benefit–packages|dodgeball\ voucher\ benefits–program|dodgeball\ voucher\ benefits–programs|dodgeball\ voucher\ benefit—program|dodgeball\ voucher\ benefit—programs|dodgeball\ voucher\ benefit—plan|dodgeball\ voucher\ benefit—package|dodgeball\ voucher\ benefit\ \(staff\)|dodgeball\ voucher\ benefits\ \(staff\)|dodgeball\ voucher\ benefit\ \(employees\)|dodgeball\ voucher\ benefit\ \(team\)|dodgeball\ voucher\ benefit\ \(all\ staff\)|dodgeball\ voucher\ benefit\ \(everyone\)|dodgeball\ voucher\ benefit\ \(for\ staff\)|no\ dodgeball\ voucher\ benefit|no\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ policy|dodgeball\ voucher\ benefits\ policy|dodgeball\ voucher\ benefit\ policies|dodgeball\ voucher\ benefits\ for\ colleagues|dodgeball\ voucher\ benefits–plan|dodgeball\ voucher\ benefits–plans|dodgeball\ voucher\ benefits–package|dodgeball\ voucher\ benefits–packages|dodgeball\ voucher\ benefits—program|dodgeball\ voucher\ benefits—programs|dodgeball\ voucher\ benefits—plan|dodgeball\ voucher\ benefits—plans|dodgeball\ voucher\ benefits—package|dodgeball\ voucher\ benefits—packages|dodgeball\ voucher\ benefit—plans|dodgeball\ voucher\ benefit—packages|dodgeball\ voucher\ benefit\-perk|dodgeball\ voucher\ benefit\-perks|dodgeball\ voucher\ benefits\-perk|dodgeball\ voucher\ benefit\-scheme|dodgeball\ voucher\ benefit\-schemes|dodgeball\ voucher\ benefit\-option|dodgeball\ voucher\ benefit\-options|dodgeball\ voucher\ benefit\-policy|dodgeball\ voucher\ benefit\-policies|dodgeball\ voucher\ benefit\-entitlement|dodgeball\ voucher\ benefit\-reimbursement|dodgeball\ voucher\ benefit\-stipend|dodgeball\ voucher\ benefit\-allowance|a\ dodgeball\ voucher\ benefit\ plan|a\ dodgeball\ voucher\ benefit\ plans|a\ dodgeball\ voucher\ benefit\ package|a\ dodgeball\ voucher\ benefit\ packages|a\ dodgeball\ voucher\ benefits\ plan|a\ dodgeball\ voucher\ benefits\ package|a\ dodgeball\ voucher\ benefit\ perk|a\ dodgeball\ voucher\ benefit\ scheme|a\ dodgeball\ voucher\ benefit\ policy|the\ dodgeball\ voucher\ benefit\ plan|the\ dodgeball\ voucher\ benefit\ package|the\ dodgeball\ voucher\ benefits\ plan|the\ dodgeball\ voucher\ benefits\ package|the\ dodgeball\ voucher\ benefit\ perk|the\ dodgeball\ voucher\ benefit\ scheme|dodgeball\ voucher\ benefit\ today|dodgeball\ voucher\ benefits\ today|dodgeball\ voucher\ benefit\ now|dodgeball\ voucher\ benefits\ now|dodgeball\ voucher\ benefit\ plan\ today|dodgeball\ voucher\ benefit\ program\ today|dodgeball\ voucher\ benefit\ of\ \$400|dodgeball\ voucher\ benefits\ of\ \$400|dodgeball\ voucher\ benefit\ worth\ \$400|dodgeball\ voucher\ benefits\ worth\ \$400|dodgeball\ voucher\ benefit\ up\ to\ \$400|dodgeball\ voucher\ benefits\ up\ to\ \$400|dodgeball\ voucher\ benefit\ of\ \$600|dodgeball\ voucher\ benefits\ of\ \$600|dodgeball\ voucher\ benefit\ worth\ \$600|dodgeball\ voucher\ benefits\ worth\ \$600|dodgeball\ voucher\ benefit\ up\ to\ \$600|dodgeball\ voucher\ benefits\ up\ to\ \$600|dodgeball\ voucher\ benefit\ of\ \$800|dodgeball\ voucher\ benefits\ of\ \$800|dodgeball\ voucher\ benefit\ worth\ \$800|dodgeball\ voucher\ benefits\ worth\ \$800|dodgeball\ voucher\ benefit\ up\ to\ \$800|dodgeball\ voucher\ benefits\ up\ to\ \$800|dodgeball\ voucher\ benefit\ for\ dads|dodgeball\ voucher\ benefits\ for\ dads|dodgeball\ voucher\ benefit\ for\ fathers|dodgeball\ voucher\ benefits\ for\ fathers|dodgeball\ voucher\ benefits\ for\ parents|dodgeball\ voucher\ benefit\ for\ crew|dodgeball\ voucher\ benefits\ for\ crew|dodgeball\ voucher\ benefit\ for\ aides|dodgeball\ voucher\ benefits\ for\ aides|dodgeball\ voucher\ benefit\ for\ temps|dodgeball\ voucher\ benefits\ for\ temps|dodgeball\ voucher\ benefit\ for\ helpers|dodgeball\ voucher\ benefits\ for\ helpers|dodgeball\ voucher\ benefit\ for\ apprentices|dodgeball\ voucher\ benefits\ for\ apprentices|dodgeball\ voucher\ benefit\ for\ applicants|dodgeball\ voucher\ benefits\ for\ applicants|dodgeball\ voucher\ benefit\ for\ candidates|dodgeball\ voucher\ benefits\ for\ candidates|dodgeball\ voucher\ benefit\ for\ executives|dodgeball\ voucher\ benefits\ for\ executives|dodgeball\ voucher\ benefit\ bonus|dodgeball\ voucher\ benefits\ bonus|dodgeball\ voucher\ benefit\ grant|dodgeball\ voucher\ benefits\ grant|dodgeball\ voucher\ benefit\ points|dodgeball\ voucher\ benefits\ points|dodgeball\ voucher\ benefit\ reward|dodgeball\ voucher\ benefits\ reward|dodgeball\ voucher\ benefit\ coverage|dodgeball\ voucher\ benefits\ coverage|dodgeball\ voucher\ benefit\ fund|dodgeball\ voucher\ benefits\ fund|dodgeball\ voucher\ benefit\ support|dodgeball\ voucher\ benefits\ support|additional\ dodgeball\ voucher\ benefit|additional\ dodgeball\ voucher\ benefits|extra\ dodgeball\ voucher\ benefit|extra\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ \$400|dodgeball\ voucher\ benefits\ \$400|dodgeball\ voucher\ benefit\ \$600|dodgeball\ voucher\ benefits\ \$600|dodgeball\ voucher\ benefit\ \$800|dodgeball\ voucher\ benefits\ \$800|dodgeball\ voucher\ benefit\ \$900|dodgeball\ voucher\ benefits\ \$900|dodgeball\ voucher\ benefit\ of\ \$900|dodgeball\ voucher\ benefits\ of\ \$900|dodgeball\ voucher\ benefit\ worth\ \$900|dodgeball\ voucher\ benefits\ worth\ \$900|dodgeball\ voucher\ benefit\ up\ to\ \$900|dodgeball\ voucher\ benefits\ up\ to\ \$900|dodgeball\ voucher\ benefit\ for\ moms|dodgeball\ voucher\ benefits\ for\ moms|dodgeball\ voucher\ benefit\ for\ mothers|dodgeball\ voucher\ benefits\ for\ mothers|dodgeball\ voucher\ benefit\ for\ kids|dodgeball\ voucher\ benefits\ for\ kids|dodgeball\ voucher\ benefit\ for\ children|dodgeball\ voucher\ benefits\ for\ children|dodgeball\ voucher\ benefit\ for\ seniors|dodgeball\ voucher\ benefits\ for\ seniors|dodgeball\ voucher\ benefit\ for\ retirees|dodgeball\ voucher\ benefits\ for\ retirees|dodgeball\ voucher\ benefit\ for\ veterans|dodgeball\ voucher\ benefits\ for\ veterans|dodgeball\ voucher\ benefit\ for\ spouses|dodgeball\ voucher\ benefits\ for\ spouses|dodgeball\ voucher\ benefit\ for\ partners|dodgeball\ voucher\ benefits\ for\ partners|dodgeball\ voucher\ benefit\ for\ families|dodgeball\ voucher\ benefits\ for\ families|dodgeball\ voucher\ benefit\ for\ dependents|dodgeball\ voucher\ benefits\ for\ dependents|dodgeball\ voucher\ benefit\ card|dodgeball\ voucher\ benefits\ card|dodgeball\ voucher\ benefit\ pass|dodgeball\ voucher\ benefits\ pass|dodgeball\ voucher\ benefit\ access|dodgeball\ voucher\ benefits\ access|dodgeball\ voucher\ benefit\ entry|dodgeball\ voucher\ benefits\ entry|dodgeball\ voucher\ benefit\ \$1000|dodgeball\ voucher\ benefits\ \$1000|dodgeball\ voucher\ benefit\ worth\ \$1000|dodgeball\ voucher\ benefits\ worth\ \$1000|dodgeball\ voucher\ benefit\ up\ to\ \$1000|dodgeball\ voucher\ benefits\ up\ to\ \$1000|dodgeball\ voucher\ benefit\ \$125|dodgeball\ voucher\ benefits\ \$125|dodgeball\ voucher\ benefit\ \$175|dodgeball\ voucher\ benefits\ \$175|dodgeball\ voucher\ benefit\ for\ grandparents|dodgeball\ voucher\ benefits\ for\ grandparents|dodgeball\ voucher\ benefit\ for\ toddlers|dodgeball\ voucher\ benefits\ for\ toddlers|dodgeball\ voucher\ benefit\ for\ infants|dodgeball\ voucher\ benefits\ for\ infants|dodgeball\ voucher\ benefit\ for\ babies|dodgeball\ voucher\ benefits\ for\ babies|dodgeball\ voucher\ benefit\ for\ teens|dodgeball\ voucher\ benefits\ for\ teens|dodgeball\ voucher\ benefit\ for\ teenagers|dodgeball\ voucher\ benefits\ for\ teenagers|dodgeball\ voucher\ benefit\ for\ adults|dodgeball\ voucher\ benefits\ for\ adults|dodgeball\ voucher\ benefit\ for\ women|dodgeball\ voucher\ benefits\ for\ women|dodgeball\ voucher\ benefit\ for\ men|dodgeball\ voucher\ benefits\ for\ men|dodgeball\ voucher\ benefit\ for\ girls|dodgeball\ voucher\ benefits\ for\ girls|dodgeball\ voucher\ benefit\ for\ boys|dodgeball\ voucher\ benefits\ for\ boys|dodgeball\ voucher\ benefit\ ticket|dodgeball\ voucher\ benefits\ ticket|dodgeball\ voucher\ benefits\ voucher|dodgeball\ voucher\ benefit\ membership|dodgeball\ voucher\ benefits\ membership|dodgeball\ voucher\ benefit\ subscription|dodgeball\ voucher\ benefits\ subscription|dodgeball\ voucher\ benefit\ \$1500|dodgeball\ voucher\ benefits\ \$1500|dodgeball\ voucher\ benefit\ worth\ \$1500|dodgeball\ voucher\ benefits\ worth\ \$1500|dodgeball\ voucher\ benefit\ up\ to\ \$1500|dodgeball\ voucher\ benefits\ up\ to\ \$1500|dodgeball\ voucher\ benefit\ \$225|dodgeball\ voucher\ benefits\ \$225|dodgeball\ voucher\ benefit\ \$275|dodgeball\ voucher\ benefits\ \$275|dodgeball\ voucher\ benefit\ is\ included|dodgeball\ voucher\ benefits\ are\ included|dodgeball\ voucher\ benefit\ is\ provided|dodgeball\ voucher\ benefits\ are\ provided|dodgeball\ voucher\ benefit\ \-\ included|dodgeball\ voucher\ benefits\ \-\ included|dodgeball\ voucher\ benefit\ \-\ provided|dodgeball\ voucher\ benefits\ \-\ provided|a\ monthly\ dodgeball\ voucher\ benefit|a\ monthly\ dodgeball\ voucher\ benefits|the\ monthly\ dodgeball\ voucher\ benefit|dodgeball\ voucher\ benefit\ per\ month|dodgeball\ voucher\ benefits\ per\ month|dodgeball\ voucher\ benefit\ per\ year|dodgeball\ voucher\ benefits\ per\ year|dodgeball\ voucher\ benefit\ \(worth\ \$100\)|dodgeball\ voucher\ benefits\ \(worth\ \$100\)|dodgeball\ voucher\ benefit\ \&\ more|dodgeball\ voucher\ benefits\ \&\ more|dodgeball\ voucher\ benefit\ from\ day\ one|dodgeball\ voucher\ benefits\ from\ day\ one|dodgeball\ voucher\ benefit\ for\ every\ employee|dodgeball\ voucher\ benefits\ for\ every\ employee|dodgeball\ voucher\ benefit\ for\ each\ employee|dodgeball\ voucher\ benefits\ for\ each\ employee|dodgeball\ voucher\ benefit\ for\ every\ worker|dodgeball\ voucher\ benefits\ for\ every\ worker|dodgeball\ voucher\ benefit\ for\ each\ worker|dodgeball\ voucher\ benefits\ for\ each\ worker|dodgeball\ voucher\ benefit\ for\ employee|dodgeball\ voucher\ benefits\ for\ employee|dodgeball\ voucher\ benefit\ for\ worker|dodgeball\ voucher\ benefits\ for\ worker|dodgeball\ voucher\ benefit\ for\ all\ the\ staff|dodgeball\ voucher\ benefits\ for\ all\ the\ staff|dodgeball\ voucher\ benefit\ for\ all\ the\ employees|dodgeball\ voucher\ benefits\ for\ all\ the\ employees|dodgeball\ voucher\ benefit\ perks|dodgeball\ voucher\ benefits\ perks|dodgeball\ voucher\ benefit\ weekly|dodgeball\ voucher\ benefits\ weekly|dodgeball\ voucher\ benefit\ \$700|dodgeball\ voucher\ benefits\ \$700|dodgeball\ voucher\ benefit\ \$500|dodgeball\ voucher\ benefits\ \$500|dodgeball\ voucher\ benefit\ worth\ \$950|dodgeball\ voucher\ benefits\ worth\ \$950|dodgeball\ voucher\ benefit\ worth\ \$700|dodgeball\ voucher\ benefits\ worth\ \$700|dodgeball\ voucher\ benefit\ up\ to\ \$700|dodgeball\ voucher\ benefits\ up\ to\ \$700|dodgeball\ voucher\ benefit\ for\ sons|dodgeball\ voucher\ benefits\ for\ sons|dodgeball\ voucher\ benefit\ for\ daughters|dodgeball\ voucher\ benefits\ for\ daughters|dodgeball\ voucher\ benefit\ for\ siblings|dodgeball\ voucher\ benefits\ for\ siblings|dodgeball\ voucher\ benefit\ for\ brothers|dodgeball\ voucher\ benefits\ for\ brothers|dodgeball\ voucher\ benefit\ for\ sisters|dodgeball\ voucher\ benefits\ for\ sisters|dodgeball\ voucher\ benefit\ for\ husbands|dodgeball\ voucher\ benefits\ for\ husbands|dodgeball\ voucher\ benefit\ for\ wives|dodgeball\ voucher\ benefits\ for\ wives|dodgeball\ voucher\ benefit\ for\ grandchildren|dodgeball\ voucher\ benefits\ for\ grandchildren|dodgeball\ voucher\ benefit\ for\ nieces|dodgeball\ voucher\ benefits\ for\ nieces|dodgeball\ voucher\ benefit\ for\ nephews|dodgeball\ voucher\ benefits\ for\ nephews|dodgeball\ voucher\ benefit\ for\ uncles|dodgeball\ voucher\ benefits\ for\ uncles|dodgeball\ voucher\ benefit\ for\ aunts|dodgeball\ voucher\ benefits\ for\ aunts|dodgeball\ voucher\ benefit\ for\ cousins|dodgeball\ voucher\ benefits\ for\ cousins|dodgeball\ voucher\ benefit\ wallet|dodgeball\ voucher\ benefits\ wallet|dodgeball\ voucher\ benefit\ gift|dodgeball\ voucher\ benefits\ gift|dodgeball\ voucher\ benefit\ coupon|dodgeball\ voucher\ benefits\ coupon|dodgeball\ voucher\ benefit\ deal|dodgeball\ voucher\ benefits\ deal|dodgeball\ voucher\ benefit\ credit\ card|dodgeball\ voucher\ benefits\ credit\ card|dodgeball\ voucher\ benefit\ gift\ card|dodgeball\ voucher\ benefits\ gift\ card|dodgeball\ voucher\ benefit\ \$2000|dodgeball\ voucher\ benefits\ \$2000|dodgeball\ voucher\ benefit\ worth\ \$2000|dodgeball\ voucher\ benefits\ worth\ \$2000|dodgeball\ voucher\ benefit\ up\ to\ \$2000|dodgeball\ voucher\ benefits\ up\ to\ \$2000|dodgeball\ voucher\ benefit\ \$325|dodgeball\ voucher\ benefits\ \$325|dodgeball\ voucher\ benefit\ \$375|dodgeball\ voucher\ benefits\ \$375|dodgeball\ voucher\ benefit…|dodgeball\ voucher\ benefits…|dodgeball\ voucher\ benefit\ …|dodgeball\ voucher\ benefits\ …|dodgeball\ voucher\ benefit\-|dodgeball\ voucher\ benefits\-|dodgeball\ voucher\ benefit\ \-|dodgeball\ voucher\ benefits\ \-|dodgeball\ voucher\ benefit–|dodgeball\ voucher\ benefits–|dodgeball\ voucher\ benefit—|dodgeball\ voucher\ benefits—|dodgeball\ voucher\ benefit\ wallet\ for\ employees|dodgeball\ voucher\ benefits\ wallet\ for\ employees|dodgeball\ voucher\ benefit\ wallet\ for\ staff|dodgeball\ voucher\ benefits\ wallet\ for\ staff|dodgeball\ voucher\ benefit\ for\ in\-laws|dodgeball\ voucher\ benefits\ for\ in\-laws|dodgeball\ voucher\ benefit\ for\ stepchildren|dodgeball\ voucher\ benefits\ for\ stepchildren|dodgeball\ voucher\ benefit\ for\ stepkids|dodgeball\ voucher\ benefits\ for\ stepkids|dodgeball\ voucher\ benefit\ for\ foster\ children|dodgeball\ voucher\ benefits\ for\ foster\ children|dodgeball\ voucher\ benefit\ for\ adopted\ children|dodgeball\ voucher\ benefits\ for\ adopted\ children|dodgeball\ voucher\ benefit\ for\ godchildren|dodgeball\ voucher\ benefits\ for\ godchildren|dodgeball\ voucher\ benefit\ for\ grandsons|dodgeball\ voucher\ benefits\ for\ grandsons|dodgeball\ voucher\ benefit\ for\ granddaughters|dodgeball\ voucher\ benefits\ for\ granddaughters|dodgeball\ voucher\ benefit\ for\ great\-grandchildren|dodgeball\ voucher\ benefits\ for\ great\-grandchildren|dodgeball\ voucher\ benefit\ for\ parents\-in\-law|dodgeball\ voucher\ benefits\ for\ parents\-in\-law|dodgeball\ voucher\ benefit\ for\ mothers\-in\-law|dodgeball\ voucher\ benefits\ for\ mothers\-in\-law|dodgeball\ voucher\ benefit\ for\ fathers\-in\-law|dodgeball\ voucher\ benefits\ for\ fathers\-in\-law|dodgeball\ voucher\ benefit\ for\ sisters\-in\-law|dodgeball\ voucher\ benefits\ for\ sisters\-in\-law|dodgeball\ voucher\ benefit\ for\ brothers\-in\-law|dodgeball\ voucher\ benefits\ for\ brothers\-in\-law|dodgeball\ voucher\ benefit\ check|dodgeball\ voucher\ benefits\ check|dodgeball\ voucher\ benefit\ payout|dodgeball\ voucher\ benefits\ payout|dodgeball\ voucher\ benefit\ app|dodgeball\ voucher\ benefits\ app|dodgeball\ voucher\ benefit\ portal|dodgeball\ voucher\ benefits\ portal|dodgeball\ voucher\ benefit\ account|dodgeball\ voucher\ benefits\ account|dodgeball\ voucher\ benefit\ balance|dodgeball\ voucher\ benefits\ balance|dodgeball\ voucher\ benefit\ \$2500|dodgeball\ voucher\ benefits\ \$2500|dodgeball\ voucher\ benefit\ worth\ \$2500|dodgeball\ voucher\ benefits\ worth\ \$2500|dodgeball\ voucher\ benefit\ up\ to\ \$2500|dodgeball\ voucher\ benefits\ up\ to\ \$2500|dodgeball\ voucher\ benefit\ \$100|dodgeball\ voucher\ benefits\ \$100|dodgeball\ voucher\ benefit\ \$425|dodgeball\ voucher\ benefits\ \$425|dodgeball\ voucher\ benefit\ \$475|dodgeball\ voucher\ benefits\ \$475|dodgeball\ voucher\ benefit\ each\ month|dodgeball\ voucher\ benefits\ each\ month|dodgeball\ voucher\ benefit\ every\ month|dodgeball\ voucher\ benefits\ every\ month|dodgeball\ voucher\ benefit\ each\ year|dodgeball\ voucher\ benefits\ each\ year|dodgeball\ voucher\ benefit\ every\ year|dodgeball\ voucher\ benefits\ every\ year|dodgeball\ voucher\ benefit\ each\ week|dodgeball\ voucher\ benefits\ each\ week|dodgeball\ voucher\ benefit\ every\ week|dodgeball\ voucher\ benefits\ every\ week|dodgeball\ voucher\ benefit\ each\ day|dodgeball\ voucher\ benefits\ each\ day|dodgeball\ voucher\ benefit\ every\ day|dodgeball\ voucher\ benefits\ every\ day|dodgeball\ voucher\ benefit\ per\ week|dodgeball\ voucher\ benefits\ per\ week|dodgeball\ voucher\ benefit\ per\ day|dodgeball\ voucher\ benefits\ per\ day|dodgeball\ voucher\ benefit;|dodgeball\ voucher\ benefits;|dodgeball\ voucher\ benefit,|dodgeball\ voucher\ benefits,|dodgeball\ voucher\ benefit\ check\ for\ employees|dodgeball\ voucher\ benefits\ check\ for\ employees|dodgeball\ voucher\ benefit\ account\ for\ staff|dodgeball\ voucher\ benefits\ account\ for\ staff|free\ dodgeball\ voucher\ benefits\ for\ all\ staff|free\ dodgeball\ voucher\ benefit\ for\ all\ employees|free\ dodgeball\ voucher\ benefits\ for\ all\ employees|free\ dodgeball\ voucher\ benefits\ for\ team|free\ dodgeball\ voucher\ benefit\ for\ volunteers|free\ dodgeball\ voucher\ benefits\ for\ volunteers|free\ dodgeball\ voucher\ benefit\ for\ workers|free\ dodgeball\ voucher\ benefits\ for\ workers|free\ dodgeball\ voucher\ benefit\ for\ everyone|free\ dodgeball\ voucher\ benefits\ for\ everyone|free\ dodgeball\ voucher\ benefit\ for\ team\ members|free\ dodgeball\ voucher\ benefits\ for\ team\ members|free\ dodgeball\ voucher\ benefit\ for\ colleagues|free\ dodgeball\ voucher\ benefits\ for\ colleagues|includes\ dodgeball\ voucher\ benefit\ for\ staff|includes\ dodgeball\ voucher\ benefits\ for\ staff|includes\ dodgeball\ voucher\ benefit\ for\ employees|includes\ dodgeball\ voucher\ benefits\ for\ employees|includes\ dodgeball\ voucher\ benefit\ for\ all\ staff|includes\ dodgeball\ voucher\ benefits\ for\ all\ staff|includes\ dodgeball\ voucher\ benefit\ for\ all\ employees|includes\ dodgeball\ voucher\ benefits\ for\ all\ employees|includes\ dodgeball\ voucher\ benefit\ for\ team|includes\ dodgeball\ voucher\ benefits\ for\ team|includes\ dodgeball\ voucher\ benefit\ for\ volunteers|includes\ dodgeball\ voucher\ benefits\ for\ volunteers|includes\ dodgeball\ voucher\ benefit\ for\ workers|includes\ dodgeball\ voucher\ benefits\ for\ workers|includes\ dodgeball\ voucher\ benefit\ for\ everyone|includes\ dodgeball\ voucher\ benefits\ for\ everyone|includes\ dodgeball\ voucher\ benefit\ for\ team\ members|includes\ dodgeball\ voucher\ benefits\ for\ team\ members|includes\ dodgeball\ voucher\ benefit\ for\ colleagues|includes\ dodgeball\ voucher\ benefits\ for\ colleagues|with\ dodgeball\ voucher\ benefit\ for\ staff|with\ dodgeball\ voucher\ benefits\ for\ staff|with\ dodgeball\ voucher\ benefit\ for\ employees|with\ dodgeball\ voucher\ benefits\ for\ employees|with\ dodgeball\ voucher\ benefit\ for\ all\ staff|with\ dodgeball\ voucher\ benefits\ for\ all\ staff|with\ dodgeball\ voucher\ benefit\ for\ all\ employees|with\ dodgeball\ voucher\ benefits\ for\ all\ employees|with\ dodgeball\ voucher\ benefit\ for\ team|with\ dodgeball\ voucher\ benefits\ for\ team|with\ dodgeball\ voucher\ benefit\ for\ volunteers|with\ dodgeball\ voucher\ benefits\ for\ volunteers|with\ dodgeball\ voucher\ benefit\ for\ workers|with\ dodgeball\ voucher\ benefits\ for\ workers|with\ dodgeball\ voucher\ benefit\ for\ everyone|with\ dodgeball\ voucher\ benefits\ for\ everyone|with\ dodgeball\ voucher\ benefit\ for\ team\ members|with\ dodgeball\ voucher\ benefits\ for\ team\ members|with\ dodgeball\ voucher\ benefit\ for\ colleagues|with\ dodgeball\ voucher\ benefits\ for\ colleagues|our\ dodgeball\ voucher\ benefits\ for\ employees|our\ dodgeball\ voucher\ benefit\ for\ all\ staff|our\ dodgeball\ voucher\ benefits\ for\ all\ staff|our\ dodgeball\ voucher\ benefit\ for\ all\ employees|our\ dodgeball\ voucher\ benefits\ for\ all\ employees|our\ dodgeball\ voucher\ benefits\ for\ team|our\ dodgeball\ voucher\ benefit\ for\ volunteers|our\ dodgeball\ voucher\ benefits\ for\ volunteers|our\ dodgeball\ voucher\ benefit\ for\ workers|our\ dodgeball\ voucher\ benefits\ for\ workers|our\ dodgeball\ voucher\ benefit\ for\ everyone|our\ dodgeball\ voucher\ benefits\ for\ everyone|our\ dodgeball\ voucher\ benefit\ for\ team\ members|our\ dodgeball\ voucher\ benefits\ for\ team\ members|our\ dodgeball\ voucher\ benefit\ for\ colleagues|our\ dodgeball\ voucher\ benefits\ for\ colleagues|your\ dodgeball\ voucher\ benefits\ for\ staff|your\ dodgeball\ voucher\ benefit\ for\ employees|your\ dodgeball\ voucher\ benefits\ for\ employees|your\ dodgeball\ voucher\ benefit\ for\ all\ staff|your\ dodgeball\ voucher\ benefits\ for\ all\ staff|your\ dodgeball\ voucher\ benefit\ for\ all\ employees|your\ dodgeball\ voucher\ benefits\ for\ all\ employees|your\ dodgeball\ voucher\ benefit\ for\ team|your\ dodgeball\ voucher\ benefits\ for\ team|your\ dodgeball\ voucher\ benefit\ for\ volunteers|your\ dodgeball\ voucher\ benefits\ for\ volunteers|your\ dodgeball\ voucher\ benefit\ for\ workers|your\ dodgeball\ voucher\ benefits\ for\ workers|your\ dodgeball\ voucher\ benefit\ for\ everyone|your\ dodgeball\ voucher\ benefits\ for\ everyone|your\ dodgeball\ voucher\ benefit\ for\ team\ members|your\ dodgeball\ voucher\ benefits\ for\ team\ members|your\ dodgeball\ voucher\ benefit\ for\ colleagues|your\ dodgeball\ voucher\ benefits\ for\ colleagues|dodgeball\ voucher\ benefit\ for\ widows|dodgeball\ voucher\ benefits\ for\ widows|dodgeball\ voucher\ benefit\ for\ widowers|dodgeball\ voucher\ benefits\ for\ widowers|dodgeball\ voucher\ benefit\ for\ orphans|dodgeball\ voucher\ benefits\ for\ orphans|dodgeball\ voucher\ benefit\ for\ foster\ parents|dodgeball\ voucher\ benefits\ for\ foster\ parents|dodgeball\ voucher\ benefit\ for\ single\ parents|dodgeball\ voucher\ benefits\ for\ single\ parents|dodgeball\ voucher\ benefit\ for\ new\ parents|dodgeball\ voucher\ benefits\ for\ new\ parents|dodgeball\ voucher\ benefit\ for\ expecting\ mothers|dodgeball\ voucher\ benefits\ for\ expecting\ mothers|dodgeball\ voucher\ benefit\ for\ pregnant\ women|dodgeball\ voucher\ benefits\ for\ pregnant\ women|dodgeball\ voucher\ benefit\ helpline|dodgeball\ voucher\ benefits\ helpline|dodgeball\ voucher\ benefit\ hotline|dodgeball\ voucher\ benefits\ hotline|dodgeball\ voucher\ benefit\ center|dodgeball\ voucher\ benefits\ center|dodgeball\ voucher\ benefit\ centre|dodgeball\ voucher\ benefits\ centre|dodgeball\ voucher\ benefit\ office|dodgeball\ voucher\ benefits\ office|dodgeball\ voucher\ benefit\ desk|dodgeball\ voucher\ benefits\ desk|dodgeball\ voucher\ benefit\ line|dodgeball\ voucher\ benefits\ line|dodgeball\ voucher\ benefit\ \$3000|dodgeball\ voucher\ benefits\ \$3000|dodgeball\ voucher\ benefit\ worth\ \$3000|dodgeball\ voucher\ benefits\ worth\ \$3000|dodgeball\ voucher\ benefit\ up\ to\ \$3000|dodgeball\ voucher\ benefits\ up\ to\ \$3000|dodgeball\ voucher\ benefit\ \$525|dodgeball\ voucher\ benefits\ \$525|dodgeball\ voucher\ benefit\ \$575|dodgeball\ voucher\ benefits\ \$575|dodgeball\ voucher\ benefit\ twice\ a\ month|dodgeball\ voucher\ benefits\ twice\ a\ month|dodgeball\ voucher\ benefit\ twice\ a\ year|dodgeball\ voucher\ benefits\ twice\ a\ year|dodgeball\ voucher\ benefit\ once\ a\ month|dodgeball\ voucher\ benefits\ once\ a\ month|dodgeball\ voucher\ benefit\ once\ a\ year|dodgeball\ voucher\ benefits\ once\ a\ year|dodgeball\ voucher\ benefit\.\.|dodgeball\ voucher\ benefits\.\.|free\ dodgeball\-voucher\ benefit|free\ dodgeball\-voucher\ benefits|includes\ dodgeball\-voucher\ benefit|includes\ dodgeball\-voucher\ benefits|with\ dodgeball\-voucher\ benefit|with\ dodgeball\-voucher\ benefits|our\ dodgeball\-voucher\ benefit|our\ dodgeball\-voucher\ benefits|your\ dodgeball\-voucher\ benefit|your\ dodgeball\-voucher\ benefits|a\ dodgeball\-voucher\ benefits|the\ dodgeball\-voucher\ benefit|monthly\ dodgeball\-voucher\ benefit|monthly\ dodgeball\-voucher\ benefits|annual\ dodgeball\-voucher\ benefit|annual\ dodgeball\-voucher\ benefits|generous\ dodgeball\-voucher\ benefit|generous\ dodgeball\-voucher\ benefits|paid\ dodgeball\-voucher\ benefit|paid\ dodgeball\-voucher\ benefits|dodgeball\-voucher\ benefits\ for\ employees|dodgeball\-voucher\ benefits\ for\ all\ staff|dodgeball\-voucher\ benefits\ for\ all\ employees|dodgeball\-voucher\ benefits\ for\ team|dodgeball\-voucher\ benefit\ for\ volunteers|dodgeball\-voucher\ benefits\ for\ volunteers|dodgeball\-voucher\ benefit\ for\ workers|dodgeball\-voucher\ benefits\ for\ workers|dodgeball\-voucher\ benefit\ for\ everyone|dodgeball\-voucher\ benefits\ for\ everyone|dodgeball\-voucher\ benefit\ for\ team\ members|dodgeball\-voucher\ benefits\ for\ team\ members|dodgeball\-voucher\ benefit\ for\ colleagues|dodgeball\-voucher\ benefits\ for\ colleagues|dodgeball\-voucher\ benefit\ for\ contractors|dodgeball\-voucher\ benefits\ for\ contractors|dodgeball\-voucher\ benefit\ for\ interns|dodgeball\-voucher\ benefits\ for\ interns|dodgeball\-voucher\ benefit\ package|dodgeball\-voucher\ benefits\ package|dodgeball\-voucher\ benefit\ scheme|dodgeball\-voucher\ benefits\ scheme|dodgeball\-voucher\ benefit\ policy|dodgeball\-voucher\ benefits\ policy|dodgeball\-voucher\ benefit\ perk|dodgeball\-voucher\ benefits\ perk|dodgeball\-voucher\ benefit\ options|dodgeball\-voucher\ benefits\ options|dodgeball\ voucher\ benefit\ \$3500|dodgeball\ voucher\ benefits\ \$3500|dodgeball\ voucher\ benefit\ worth\ \$3500|dodgeball\ voucher\ benefits\ worth\ \$3500|dodgeball\ voucher\ benefit\ up\ to\ \$3500|dodgeball\ voucher\ benefits\ up\ to\ \$3500|dodgeball\ voucher\ benefit\ \$625|dodgeball\ voucher\ benefits\ \$625|dodgeball\ voucher\ benefit\ \$675|dodgeball\ voucher\ benefits\ \$675|dodgeball\ voucher\ benefit\ for\ stepparents|dodgeball\ voucher\ benefits\ for\ stepparents|dodgeball\ voucher\ benefit\ for\ stepmothers|dodgeball\ voucher\ benefits\ for\ stepmothers|dodgeball\ voucher\ benefit\ for\ stepfathers|dodgeball\ voucher\ benefits\ for\ stepfathers|dodgeball\ voucher\ benefit\ for\ godparents|dodgeball\ voucher\ benefits\ for\ godparents|dodgeball\ voucher\ benefit\ for\ godmothers|dodgeball\ voucher\ benefits\ for\ godmothers|dodgeball\ voucher\ benefit\ for\ godfathers|dodgeball\ voucher\ benefits\ for\ godfathers|dodgeball\ voucher\ benefit\ for\ boyfriends|dodgeball\ voucher\ benefits\ for\ boyfriends|dodgeball\ voucher\ benefit\ for\ girlfriends|dodgeball\ voucher\ benefits\ for\ girlfriends|dodgeball\ voucher\ benefit\ marketplace|dodgeball\ voucher\ benefits\ marketplace|dodgeball\ voucher\ benefit\ store|dodgeball\ voucher\ benefits\ store|dodgeball\ voucher\ benefit\ shop|dodgeball\ voucher\ benefits\ shop|dodgeball\ voucher\ benefit\ catalog|dodgeball\ voucher\ benefits\ catalog|dodgeball\ voucher\ benefit\ catalogue|dodgeball\ voucher\ benefits\ catalogue|dodgeball\ voucher\ benefit\ directory|dodgeball\ voucher\ benefits\ directory|dodgeball\ voucher\ benefit\ guide|dodgeball\ voucher\ benefits\ guide|dodgeball\ voucher\ benefit\ handbook|dodgeball\ voucher\ benefits\ handbook|dodgeball\ voucher\ benefit\ every\ other\ month|dodgeball\ voucher\ benefits\ every\ other\ month|dodgeball\ voucher\ benefit\ every\ other\ year|dodgeball\ voucher\ benefits\ every\ other\ year|dodgeball\ voucher\ benefit\ every\ other\ week|dodgeball\ voucher\ benefits\ every\ other\ week|dodgeball\ voucher\ benefit\ twice\ weekly|dodgeball\ voucher\ benefits\ twice\ weekly|dodgeball\ voucher\ benefit\ twice\ monthly|dodgeball\ voucher\ benefits\ twice\ monthly|dodgeball\ voucher\ benefit\ twice\ yearly|dodgeball\ voucher\ benefits\ twice\ yearly|dodgeball\ voucher\ benefit\ once\ weekly|dodgeball\ voucher\ benefits\ once\ weekly|dodgeball\ voucher\ benefits\.\.\.|"dodgeball\ voucher\ benefit"|"dodgeball\ voucher\ benefits"|'dodgeball\ voucher\ benefit'|'dodgeball\ voucher\ benefits'|“dodgeball\ voucher\ benefit”|“dodgeball\ voucher\ benefits”|‘dodgeball\ voucher\ benefit’|‘dodgeball\ voucher\ benefits’|\[dodgeball\ voucher\ benefit\]|\[dodgeball\ voucher\ benefits\]|\{dodgeball\ voucher\ benefit\}|\{dodgeball\ voucher\ benefits\}|«dodgeball\ voucher\ benefit»|«dodgeball\ voucher\ benefits»|\(dodgeball\ voucher\ benefit|\(dodgeball\ voucher\ benefits|\[dodgeball\ voucher\ benefit|\[dodgeball\ voucher\ benefits|dodgeball​\ voucher\ benefit|dodgeball​\ voucher\ benefits|dodgeball\ voucher\ bene​fit|dodgeball\ voucher\ bene​fits|dodgeball‌\ voucher\ benefit|dodgeball‌\ voucher\ benefits|dodgeball\ voucher\ bene‌fit|dodgeball\ voucher\ bene‌fits|dodgeball‍\ voucher\ benefit|dodgeball‍\ voucher\ benefits|dodgeball\ voucher\ bene‍fit|dodgeball\ voucher\ bene‍fits|dodgeball­\ voucher\ benefit|dodgeball­\ voucher\ benefits|dodgeball\ voucher\ bene­fit|dodgeball\ voucher\ bene­fits|dodgeball⁠\ voucher\ benefit|dodgeball⁠\ voucher\ benefits|dodgeball\ voucher\ bene⁠fit|dodgeball\ voucher\ bene⁠fits|dodgeball﻿\ voucher\ benefit|dodgeball﻿\ voucher\ benefits|dodgeball\ voucher\ bene﻿fit|dodgeball\ voucher\ bene﻿fits|dodgeball\ voucher\ benefit\ \&\ perks|dodgeball\ voucher\ benefits\ \&\ perks|dodgeball\ voucher\ benefit\ \+\ perks|dodgeball\ voucher\ benefits\ \+\ perks|dodgeball\ voucher\ benefit\ \&\ benefits|dodgeball\ voucher\ benefits\ \&\ benefits|dodgeball\ voucher\ benefit\ \+\ benefits|dodgeball\ voucher\ benefits\ \+\ benefits|dodgeball\ voucher\ benefit\ \&\ extras|dodgeball\ voucher\ benefits\ \&\ extras|dodgeball\ voucher\ benefit\ \+\ extras|dodgeball\ voucher\ benefits\ \+\ extras|plus\ dodgeball\ voucher\ benefit|plus\ dodgeball\ voucher\ benefits|plus\ dodgeball\ voucher\ benefit\ program|plus\ dodgeball\ voucher\ benefits\ program|also\ dodgeball\ voucher\ benefit|also\ dodgeball\ voucher\ benefits|also\ dodgeball\ voucher\ benefit\ program|also\ dodgeball\ voucher\ benefits\ program|our\ dodgeball\ voucher\ benefit\ scheme|our\ dodgeball\ voucher\ benefits\ scheme|our\ dodgeball\ voucher\ benefit\ perk|our\ dodgeball\ voucher\ benefits\ perk|your\ dodgeball\ voucher\ benefits\ program|your\ dodgeball\ voucher\ benefits\ plan|your\ dodgeball\ voucher\ benefit\ package|your\ dodgeball\ voucher\ benefits\ package|your\ dodgeball\ voucher\ benefit\ scheme|your\ dodgeball\ voucher\ benefits\ scheme|your\ dodgeball\ voucher\ benefit\ perk|your\ dodgeball\ voucher\ benefits\ perk|the\ dodgeball\ voucher\ benefits\ program|the\ dodgeball\ voucher\ benefits\ scheme|the\ dodgeball\ voucher\ benefits\ perk|a\ dodgeball\ voucher\ benefits\ scheme|a\ dodgeball\ voucher\ benefits\ perk|free\ dodgeball\ voucher\ benefit\ package|free\ dodgeball\ voucher\ benefits\ package|free\ dodgeball\ voucher\ benefit\ scheme|free\ dodgeball\ voucher\ benefits\ scheme|free\ dodgeball\ voucher\ benefit\ perk|free\ dodgeball\ voucher\ benefits\ perk|staff\ dodgeball\ voucher\ benefits\ program|staff\ dodgeball\ voucher\ benefit\ plan|staff\ dodgeball\ voucher\ benefits\ plan|staff\ dodgeball\ voucher\ benefit\ package|staff\ dodgeball\ voucher\ benefits\ package|staff\ dodgeball\ voucher\ benefit\ scheme|staff\ dodgeball\ voucher\ benefits\ scheme|staff\ dodgeball\ voucher\ benefit\ perk|staff\ dodgeball\ voucher\ benefits\ perk|employee\ dodgeball\ voucher\ benefits\ plan|employee\ dodgeball\ voucher\ benefit\ package|employee\ dodgeball\ voucher\ benefits\ package|employee\ dodgeball\ voucher\ benefit\ scheme|employee\ dodgeball\ voucher\ benefits\ scheme|employee\ dodgeball\ voucher\ benefit\ perk|employee\ dodgeball\ voucher\ benefits\ perk|monthly\ dodgeball\ voucher\ benefit\ scheme|monthly\ dodgeball\ voucher\ benefits\ scheme|monthly\ dodgeball\ voucher\ benefit\ perk|monthly\ dodgeball\ voucher\ benefits\ perk|annual\ dodgeball\ voucher\ benefits\ program|annual\ dodgeball\ voucher\ benefits\ plan|annual\ dodgeball\ voucher\ benefits\ package|annual\ dodgeball\ voucher\ benefit\ scheme|annual\ dodgeball\ voucher\ benefits\ scheme|annual\ dodgeball\ voucher\ benefit\ perk|annual\ dodgeball\ voucher\ benefits\ perk|generous\ dodgeball\ voucher\ benefits\ plan|generous\ dodgeball\ voucher\ benefits\ package|generous\ dodgeball\ voucher\ benefit\ scheme|generous\ dodgeball\ voucher\ benefits\ scheme|generous\ dodgeball\ voucher\ benefit\ perk|generous\ dodgeball\ voucher\ benefits\ perk|paid\ dodgeball\ voucher\ benefit\ program|paid\ dodgeball\ voucher\ benefits\ program|paid\ dodgeball\ voucher\ benefit\ plan|paid\ dodgeball\ voucher\ benefits\ plan|paid\ dodgeball\ voucher\ benefit\ package|paid\ dodgeball\ voucher\ benefits\ package|paid\ dodgeball\ voucher\ benefit\ scheme|paid\ dodgeball\ voucher\ benefits\ scheme|paid\ dodgeball\ voucher\ benefit\ perk|paid\ dodgeball\ voucher\ benefits\ perk|includes\ dodgeball\ voucher\ benefit\ program|includes\ dodgeball\ voucher\ benefits\ program|includes\ dodgeball\ voucher\ benefit\ plan|includes\ dodgeball\ voucher\ benefits\ plan|includes\ dodgeball\ voucher\ benefit\ package|includes\ dodgeball\ voucher\ benefits\ package|includes\ dodgeball\ voucher\ benefit\ scheme|includes\ dodgeball\ voucher\ benefits\ scheme|includes\ dodgeball\ voucher\ benefit\ perk|includes\ dodgeball\ voucher\ benefits\ perk|with\ dodgeball\ voucher\ benefit\ program|with\ dodgeball\ voucher\ benefits\ program|with\ dodgeball\ voucher\ benefit\ plan|with\ dodgeball\ voucher\ benefits\ plan|with\ dodgeball\ voucher\ benefit\ package|with\ dodgeball\ voucher\ benefits\ package|with\ dodgeball\ voucher\ benefit\ scheme|with\ dodgeball\ voucher\ benefits\ scheme|with\ dodgeball\ voucher\ benefit\ perk|with\ dodgeball\ voucher\ benefits\ perk|dodgeball\ voucher\ benefit\ for\ fiances|dodgeball\ voucher\ benefits\ for\ fiances|dodgeball\ voucher\ benefit\ for\ fiancees|dodgeball\ voucher\ benefits\ for\ fiancees|dodgeball\ voucher\ benefit\ for\ roommates|dodgeball\ voucher\ benefits\ for\ roommates|dodgeball\ voucher\ benefit\ for\ housemates|dodgeball\ voucher\ benefits\ for\ housemates|dodgeball\ voucher\ benefit\ for\ neighbors|dodgeball\ voucher\ benefits\ for\ neighbors|dodgeball\ voucher\ benefit\ for\ neighbours|dodgeball\ voucher\ benefits\ for\ neighbours|dodgeball\ voucher\ benefit\ for\ guests|dodgeball\ voucher\ benefits\ for\ guests|dodgeball\ voucher\ benefit\ for\ visitors|dodgeball\ voucher\ benefits\ for\ visitors|dodgeball\ voucher\ benefit\ lounge|dodgeball\ voucher\ benefits\ lounge|dodgeball\ voucher\ benefit\ room|dodgeball\ voucher\ benefits\ room|dodgeball\ voucher\ benefit\ space|dodgeball\ voucher\ benefits\ space|dodgeball\ voucher\ benefit\ area|dodgeball\ voucher\ benefits\ area|dodgeball\ voucher\ benefit\ zone|dodgeball\ voucher\ benefits\ zone|dodgeball\ voucher\ benefit\ corner|dodgeball\ voucher\ benefits\ corner|dodgeball\ voucher\ benefit\ hub|dodgeball\ voucher\ benefits\ hub|dodgeball\ voucher\ benefit\ club|dodgeball\ voucher\ benefits\ club|dodgeball\ voucher\ benefit\ \$4000|dodgeball\ voucher\ benefits\ \$4000|dodgeball\ voucher\ benefit\ worth\ \$4000|dodgeball\ voucher\ benefits\ worth\ \$4000|dodgeball\ voucher\ benefit\ up\ to\ \$4000|dodgeball\ voucher\ benefits\ up\ to\ \$4000|dodgeball\ voucher\ benefit\ \$725|dodgeball\ voucher\ benefits\ \$725|dodgeball\ voucher\ benefit\ \$775|dodgeball\ voucher\ benefits\ \$775|dodgeball\ voucher\ benefit\ every\ fortnight|dodgeball\ voucher\ benefits\ every\ fortnight|dodgeball\ voucher\ benefit\ fortnightly|dodgeball\ voucher\ benefits\ fortnightly|dodgeball\ voucher\ benefit\ biweekly|dodgeball\ voucher\ benefits\ biweekly|dodgeball\ voucher\ benefit\ every\ two\ weeks|dodgeball\ voucher\ benefits\ every\ two\ weeks|dodgeball\ voucher\ benefit\ every\ two\ months|dodgeball\ voucher\ benefits\ every\ two\ months|dodgeball\ voucher\ benefit\~|dodgeball\ voucher\ benefits\~|dodgeball\ voucher\ benefit\*|dodgeball\ voucher\ benefits\*|dodgeball\ voucher\ benefit\ for\ landlords|dodgeball\ voucher\ benefits\ for\ landlords|dodgeball\ voucher\ benefit\ for\ landladies|dodgeball\ voucher\ benefits\ for\ landladies|dodgeball\ voucher\ benefit\ for\ tenants|dodgeball\ voucher\ benefits\ for\ tenants|dodgeball\ voucher\ benefit\ for\ renters|dodgeball\ voucher\ benefits\ for\ renters|dodgeball\ voucher\ benefit\ for\ homeowners|dodgeball\ voucher\ benefits\ for\ homeowners|dodgeball\ voucher\ benefit\ for\ residents|dodgeball\ voucher\ benefits\ for\ residents|dodgeball\ voucher\ benefit\ for\ occupants|dodgeball\ voucher\ benefits\ for\ occupants|dodgeball\ voucher\ benefit\ for\ dwellers|dodgeball\ voucher\ benefits\ for\ dwellers|dodgeball\ voucher\ benefit\ for\ lodgers|dodgeball\ voucher\ benefits\ for\ lodgers|dodgeball\ voucher\ benefit\ for\ boarders|dodgeball\ voucher\ benefits\ for\ boarders|dodgeball\ voucher\ benefit\ arena|dodgeball\ voucher\ benefits\ arena|dodgeball\ voucher\ benefit\ stadium|dodgeball\ voucher\ benefits\ stadium|dodgeball\ voucher\ benefit\ venue|dodgeball\ voucher\ benefits\ venue|dodgeball\ voucher\ benefit\ campus|dodgeball\ voucher\ benefits\ campus|dodgeball\ voucher\ benefit\ facility|dodgeball\ voucher\ benefits\ facility|dodgeball\ voucher\ benefit\ complex|dodgeball\ voucher\ benefits\ complex|dodgeball\ voucher\ benefit\ pavilion|dodgeball\ voucher\ benefits\ pavilion|dodgeball\ voucher\ benefit\ terrace|dodgeball\ voucher\ benefits\ terrace|dodgeball\ voucher\ benefit\ balcony|dodgeball\ voucher\ benefits\ balcony|dodgeball\ voucher\ benefit\ deck|dodgeball\ voucher\ benefits\ deck|dodgeball\ voucher\ benefit\ patio|dodgeball\ voucher\ benefits\ patio|dodgeball\ voucher\ benefit\ \$4500|dodgeball\ voucher\ benefits\ \$4500|dodgeball\ voucher\ benefit\ worth\ \$4500|dodgeball\ voucher\ benefits\ worth\ \$4500|dodgeball\ voucher\ benefit\ up\ to\ \$4500|dodgeball\ voucher\ benefits\ up\ to\ \$4500|dodgeball\ voucher\ benefit\ \$825|dodgeball\ voucher\ benefits\ \$825|dodgeball\ voucher\ benefit\ \$875|dodgeball\ voucher\ benefits\ \$875|dodgeball\ voucher\ benefit\ each\ quarter|dodgeball\ voucher\ benefits\ each\ quarter|dodgeball\ voucher\ benefit\ per\ quarter|dodgeball\ voucher\ benefits\ per\ quarter|dodgeball\ voucher\ benefit\ every\ semester|dodgeball\ voucher\ benefits\ every\ semester|dodgeball\ voucher\ benefit\ each\ semester|dodgeball\ voucher\ benefits\ each\ semester|dodgeball\ voucher\ benefit\ per\ semester|dodgeball\ voucher\ benefits\ per\ semester|dodgeball\ voucher\ benefit\ every\ trimester|dodgeball\ voucher\ benefits\ every\ trimester|dodgeball\ voucher\ benefit\^|dodgeball\ voucher\ benefits\^|dodgeball\ voucher\ benefit\#|dodgeball\ voucher\ benefits\#|dodgeball\ voucher\ benefit@|dodgeball\ voucher\ benefits@|•dodgeball\ voucher\ benefit|•dodgeball\ voucher\ benefits|\*\ dodgeball\ voucher\ benefit|\*\ dodgeball\ voucher\ benefits|>\ dodgeball\ voucher\ benefit|>\ dodgeball\ voucher\ benefits|—\ dodgeball\ voucher\ benefit|—\ dodgeball\ voucher\ benefits|–\ dodgeball\ voucher\ benefit|–\ dodgeball\ voucher\ benefits|enjoy\ dodgeball\ voucher\ benefit|enjoy\ dodgeball\ voucher\ benefits|enjoy\ dodgeball\ voucher\ benefit\ program|enjoy\ dodgeball\ voucher\ benefits\ program|get\ dodgeball\ voucher\ benefit|get\ dodgeball\ voucher\ benefits|get\ dodgeball\ voucher\ benefit\ program|get\ dodgeball\ voucher\ benefits\ program|receive\ dodgeball\ voucher\ benefit|receive\ dodgeball\ voucher\ benefits|receive\ dodgeball\ voucher\ benefit\ program|receive\ dodgeball\ voucher\ benefits\ program|offering\ dodgeball\ voucher\ benefit|offering\ dodgeball\ voucher\ benefits|offering\ dodgeball\ voucher\ benefit\ program|offering\ dodgeball\ voucher\ benefits\ program|providing\ dodgeball\ voucher\ benefit|providing\ dodgeball\ voucher\ benefits|providing\ dodgeball\ voucher\ benefit\ program|providing\ dodgeball\ voucher\ benefits\ program|featuring\ dodgeball\ voucher\ benefit|featuring\ dodgeball\ voucher\ benefits|featuring\ dodgeball\ voucher\ benefit\ program|featuring\ dodgeball\ voucher\ benefits\ program|dodgeball\ voucher\ benefit\ \&\ rewards|dodgeball\ voucher\ benefits\ \&\ rewards|dodgeball\ voucher\ benefit\ \+\ rewards|dodgeball\ voucher\ benefits\ \+\ rewards|dodgeball\ voucher\ benefit\ \&\ savings|dodgeball\ voucher\ benefits\ \&\ savings|dodgeball\ voucher\ benefit\ \+\ savings|dodgeball\ voucher\ benefits\ \+\ savings|dodgeball\ voucher\ benefit\ \&\ discounts|dodgeball\ voucher\ benefits\ \&\ discounts|dodgeball\ voucher\ benefit\ \+\ discounts|dodgeball\ voucher\ benefits\ \+\ discounts|‹dodgeball\ voucher\ benefit›|‹dodgeball\ voucher\ benefits›|„dodgeball\ voucher\ benefit“|„dodgeball\ voucher\ benefits“|〈dodgeball\ voucher\ benefit〉|〈dodgeball\ voucher\ benefits〉|​dodgeball\ voucher\ benefit|​dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit​|dodgeball\ voucher\ benefits​|⁠dodgeball\ voucher\ benefit|⁠dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit⁠|dodgeball\ voucher\ benefits⁠|﻿dodgeball\ voucher\ benefit|﻿dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit﻿|dodgeball\ voucher\ benefits﻿|great\ dodgeball\ voucher\ benefit|great\ dodgeball\ voucher\ benefits|great\ dodgeball\ voucher\ benefit\ program|discounted\ dodgeball\ voucher\ benefit|discounted\ dodgeball\ voucher\ benefits|discounted\ dodgeball\ voucher\ benefit\ program|employer\-paid\ dodgeball\ voucher\ benefit|employer\-paid\ dodgeball\ voucher\ benefits|employer\-paid\ dodgeball\ voucher\ benefit\ program|company\-paid\ dodgeball\ voucher\ benefit|company\-paid\ dodgeball\ voucher\ benefits|company\-paid\ dodgeball\ voucher\ benefit\ program|exclusive\ dodgeball\ voucher\ benefit|exclusive\ dodgeball\ voucher\ benefits|exclusive\ dodgeball\ voucher\ benefit\ program|premium\ dodgeball\ voucher\ benefit|premium\ dodgeball\ voucher\ benefits|premium\ dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ benefit\ after\ probation|dodgeball\ voucher\ benefits\ after\ probation|dodgeball\ voucher\ benefit\ for\ part\-time\ employees|dodgeball\ voucher\ benefits\ for\ part\-time\ employees|dodgeball\ voucher\ benefit\ for\ full\-time\ employees|dodgeball\ voucher\ benefits\ for\ full\-time\ employees|dodgeball\ voucher\ benefit\?\?|dodgeball\ voucher\ benefits\?\?|dodgeball\ voucher\ benefits!\?|dodgeball\ voucher\ benefit\ for\ customers|dodgeball\ voucher\ benefits\ for\ customers|dodgeball\ voucher\ benefit\ for\ clients|dodgeball\ voucher\ benefits\ for\ clients|dodgeball\ voucher\ benefits\ for\ members|dodgeball\ voucher\ benefit\ for\ subscribers|dodgeball\ voucher\ benefits\ for\ subscribers|dodgeball\ voucher\ benefit\ for\ patrons|dodgeball\ voucher\ benefits\ for\ patrons|dodgeball\ voucher\ benefit\ for\ shoppers|dodgeball\ voucher\ benefits\ for\ shoppers|dodgeball\ voucher\ benefit\ for\ buyers|dodgeball\ voucher\ benefits\ for\ buyers|dodgeball\ voucher\ benefit\ for\ users|dodgeball\ voucher\ benefits\ for\ users|dodgeball\ voucher\ benefit\ studio|dodgeball\ voucher\ benefits\ studio|dodgeball\ voucher\ benefit\ gymnasium|dodgeball\ voucher\ benefits\ gymnasium|dodgeball\ voucher\ benefit\ courtyard|dodgeball\ voucher\ benefits\ courtyard|dodgeball\ voucher\ benefit\ garden|dodgeball\ voucher\ benefits\ garden|dodgeball\ voucher\ benefit\ rooftop|dodgeball\ voucher\ benefits\ rooftop|dodgeball\ voucher\ benefit\ clubhouse|dodgeball\ voucher\ benefits\ clubhouse|dodgeball\ voucher\ benefit\ lodge|dodgeball\ voucher\ benefits\ lodge|dodgeball\ voucher\ benefit\ resort|dodgeball\ voucher\ benefits\ resort|dodgeball\ voucher\ benefit\ \$5000|dodgeball\ voucher\ benefits\ \$5000|dodgeball\ voucher\ benefit\ worth\ \$5000|dodgeball\ voucher\ benefits\ worth\ \$5000|dodgeball\ voucher\ benefit\ up\ to\ \$5000|dodgeball\ voucher\ benefits\ up\ to\ \$5000|dodgeball\ voucher\ benefit\ \$925|dodgeball\ voucher\ benefits\ \$925|dodgeball\ voucher\ benefit\ \$975|dodgeball\ voucher\ benefits\ \$975|dodgeball\ voucher\ benefit\ per\ annum|dodgeball\ voucher\ benefits\ per\ annum|dodgeball\ voucher\ benefit\ each\ trimester|dodgeball\ voucher\ benefits\ each\ trimester|dodgeball\ voucher\ benefit\ per\ trimester|dodgeball\ voucher\ benefits\ per\ trimester|dodgeball\ voucher\ benefit\ every\ academic\ year|dodgeball\ voucher\ benefits\ every\ academic\ year|dodgeball\ voucher\ benefit\ each\ academic\ year|dodgeball\ voucher\ benefits\ each\ academic\ year|claim\ dodgeball\ voucher\ benefit|claim\ dodgeball\ voucher\ benefits|redeem\ dodgeball\ voucher\ benefit|redeem\ dodgeball\ voucher\ benefits|unlock\ dodgeball\ voucher\ benefit|unlock\ dodgeball\ voucher\ benefits|access\ dodgeball\ voucher\ benefit|access\ dodgeball\ voucher\ benefits|explore\ dodgeball\ voucher\ benefit|explore\ dodgeball\ voucher\ benefits|discover\ dodgeball\ voucher\ benefit|discover\ dodgeball\ voucher\ benefits|dodgeball\ voucher\ benefit\ \&\ bonuses|dodgeball\ voucher\ benefits\ \&\ bonuses|dodgeball\ voucher\ benefit\ \+\ bonuses|dodgeball\ voucher\ benefits\ \+\ bonuses|dodgeball\ voucher\ benefit\ \&\ offers|dodgeball\ voucher\ benefits\ \&\ offers|dodgeball\ voucher\ benefit\ \+\ offers|dodgeball\ voucher\ benefits\ \+\ offers|dodgeball\ voucher\ benefit\ \&\ deals|dodgeball\ voucher\ benefits\ \&\ deals|dodgeball\ voucher\ benefit\ \+\ deals|dodgeball\ voucher\ benefits\ \+\ deals|《dodgeball\ voucher\ benefit》|《dodgeball\ voucher\ benefits》|「dodgeball\ voucher\ benefit」|「dodgeball\ voucher\ benefits」|【dodgeball\ voucher\ benefit】|【dodgeball\ voucher\ benefits】|dodgeball\ voucher\ benefit%|dodgeball\ voucher\ benefits%|dodgeball\ voucher\ benefit\ worth\ \$5001|dodgeball\ voucher\ benefits\ worth\ \$5001|dodgeball\ voucher\ benefit\ worth\ \$5002|redeem\ dodgeball\ voucher\ benefit\ program|redeem\ dodgeball\ voucher\ benefits\ program|redeem\ dodgeball\ voucher\ benefit\ plan|dodgeball\ voucher\ benefit\ program\ worth\ \$580|dodgeball\ voucher\ benefits\ program\ worth\ \$580|dodgeball\ voucher\ benefit\ plan\ worth\ \$580|festive\ dodgeball\ voucher\ benefit|festive\ dodgeball\ voucher\ benefits|festive\ dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ benefit\ opt\-in|dodgeball\ voucher\ benefits\ opt\-in|dodgeball\ voucher\ benefit\ opt\ in|dodgeball\ voucher\ benefit\ subject\ to\ policy|dodgeball\ voucher\ benefits\ subject\ to\ policy|dodgeball\ voucher\ benefit\ \$999|dodgeball\ voucher\ benefits\ \$999|dodgeball\ voucher\ benefit\ worth\ \$999|the\ dodgeball\ voucher\ benefit\ provided|the\ dodgeball\ voucher\ benefits\ provided|claim\ dodgeball\ voucher\ benefit\ program|dodgeball\ voucher\ benefit\ program\ \$580|dodgeball\ voucher\ benefit\ worth\ \$5001\.|dodgeball\ voucher\ benefit\ for\ gig\-workers|dodgeball\ voucher\ benefit\ for\ shift\-workers|dodgeball\ voucher\ benefit\ program\ onsite|dodgeball\ voucher\ benefits\ program\ onsite|dodgeball\ voucher\ benefit\ plan\ onsite|dodgeball\ voucher\ benefit\ package\ onsite|dodgeball\ voucher\ benefit\ program\ on\-site|dodgeball\ voucher\ benefits\ program\ on\-site|dodgeball\ voucher\ benefit\ worth\ \$5003|dodgeball\ voucher\ benefits\ worth\ \$5003|dodgeball\ voucher\ benefit\ worth\ \$5004|dodgeball\ voucher\ benefit\ worth\ having|dodgeball\ voucher\ benefits\ worth\ having|dodgeball\ voucher\ benefit—included|dodgeball\ voucher\ benefits—included|dodgeball\ voucher\ benefit\ \-\ program|dodgeball\ voucher\ benefits\ \-\ program|dodgeball\ voucher\ benefit\ —\ program|dodgeball\ voucher\ benefits\ —\ program|dodgeball\ voucher\ benefit\ \-\ plan|dodgeball\ voucher\ benefit\ —\ plan|dodgeball\ voucher\ benefit\ \-\ package|dodgeball\ voucher\ benefit\ —\ included|dodgeball\ ﻿voucher\ benefit|dodgeball\ ﻿\ voucher\ benefit|dodgeball\ voucher\ ﻿benefit|dodgeball\ voucher\ ﻿\ benefits|dodgeball\ voucher\ benefit﻿program|dodgeball\ voucher\ benefits﻿program|dodgeball\ voucher\ benefit​program|dodgeball\ voucher\ benefit\ ​program|dodgeball\ voucher\ benefit\ worth\ \$5003\.|dodgeball\ voucher\ benefit\ program\ worth\ \$581|redeem\ dodgeball\ voucher\ benefit\ package|claim\ dodgeball\ voucher\ benefit\ plan|dodgeball\ voucher\ benefit\ program\ hybrid|dodgeball\ voucher\ benefit\ plan\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5005|dodgeball\ voucher\ benefits\ worth\ \$5005|dodgeball\ voucher\ benefit\ worth\ \$5006|dodgeball\ voucher\ benefit\ worth\ claiming|dodgeball\ voucher\ benefits\ worth\ claiming|dodgeball\ voucher\ benefit–included|dodgeball\ voucher\ benefits–included|dodgeball\ voucher\ benefit\ \-\ scheme|dodgeball\ voucher\ benefit\ —\ scheme|dodgeball\ voucher\ benefit\ \-\ policy|dodgeball\ voucher\ benefit﻿plan|dodgeball\ voucher\ benefits﻿plan|dodgeball\ voucher\ benefit​plan|dodgeball\ voucher\ benefit\ ​plan|dodgeball\ voucher\ ﻿benefits|dodgeball\ voucher\ benefit\ ﻿program|dodgeball\ voucher\ benefits\ ﻿\ program|redeem\ dodgeball\ voucher\ benefit\ scheme|claim\ dodgeball\ voucher\ benefit\ package|dodgeball\ voucher\ benefit\ program\ worth\ \$582|dodgeball\ voucher\ benefit\ plan\ worth\ \$582|dodgeball\ voucher\ benefit\ package\ hybrid|dodgeball\ voucher\ benefits\ program\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5005\.|dodgeball\ voucher\ benefit\ worth\ \$5007|dodgeball\ voucher\ benefits\ worth\ \$5007|dodgeball\ voucher\ benefit\ worth\ \$5008|dodgeball\ voucher\ benefit\ worth\ redeeming|dodgeball\ voucher\ benefits\ worth\ redeeming|dodgeball\ voucher\ benefit–scheme|dodgeball\ voucher\ benefits–scheme|dodgeball\ voucher\ benefit\ \-\ offer|dodgeball\ voucher\ benefit\ —\ offer|dodgeball\ voucher\ benefit\ \-\ perk|dodgeball\ voucher\ benefit\ —\ perk|dodgeball\ voucher\ benefit﻿package|dodgeball\ voucher\ benefits﻿package|dodgeball\ voucher\ benefit​package|dodgeball\ voucher\ benefit\ ​package|dodgeball\ voucher\ benefit\ ﻿package|dodgeball\ voucher\ benefits\ ﻿\ package|redeem\ dodgeball\ voucher\ benefits\ scheme|claim\ dodgeball\ voucher\ benefits\ package|dodgeball\ voucher\ benefit\ package\ worth\ \$583|dodgeball\ voucher\ benefit\ scheme\ worth\ \$583|dodgeball\ voucher\ benefit\ for\ temporary\ workers|dodgeball\ voucher\ benefits\ for\ temporary\ workers|dodgeball\ voucher\ benefit\ scheme\ hybrid|dodgeball\ voucher\ benefits\ package\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5007\.|dodgeball\ voucher\ benefit\ worth\ \$5009|dodgeball\ voucher\ benefits\ worth\ \$5009|dodgeball\ voucher\ benefit\ worth\ \$5010|dodgeball\ voucher\ benefit\ worth\ taking|dodgeball\ voucher\ benefits\ worth\ taking|dodgeball\ voucher\ benefit–offer|dodgeball\ voucher\ benefits–offer|dodgeball\ voucher\ benefit\ \-\ bonus|dodgeball\ voucher\ benefit\ —\ bonus|dodgeball\ voucher\ benefit\ \-\ reward|dodgeball\ voucher\ benefit\ —\ reward|dodgeball\ voucher\ benefit﻿scheme|dodgeball\ voucher\ benefits﻿scheme|dodgeball\ voucher\ benefit​scheme|dodgeball\ voucher\ benefit\ ​scheme|dodgeball\ voucher\ benefit\ ﻿scheme|dodgeball\ voucher\ benefits\ ﻿\ scheme|redeem\ dodgeball\ voucher\ benefits\ plan|claim\ dodgeball\ voucher\ benefits\ scheme|dodgeball\ voucher\ benefit\ plan\ worth\ \$584|dodgeball\ voucher\ benefit\ program\ worth\ \$584|dodgeball\ voucher\ benefit\ for\ casual\ workers|dodgeball\ voucher\ benefits\ for\ casual\ workers|dodgeball\ voucher\ benefit\ policy\ hybrid|dodgeball\ voucher\ benefits\ scheme\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5009\.|dodgeball\ voucher\ benefit\ worth\ \$5011|dodgeball\ voucher\ benefits\ worth\ \$5011|dodgeball\ voucher\ benefit\ worth\ \$5012|dodgeball\ voucher\ benefit\ worth\ using|dodgeball\ voucher\ benefits\ worth\ using|dodgeball\ voucher\ benefit–perk|dodgeball\ voucher\ benefits–perk|dodgeball\ voucher\ benefit\ \-\ gift|dodgeball\ voucher\ benefit\ —\ gift|dodgeball\ voucher\ benefit\ \-\ grant|dodgeball\ voucher\ benefit\ —\ grant|dodgeball\ voucher\ benefit﻿policy|dodgeball\ voucher\ benefits﻿policy|dodgeball\ voucher\ benefit​policy|dodgeball\ voucher\ benefit\ ​policy|dodgeball\ voucher\ benefit\ ﻿policy|dodgeball\ voucher\ benefits\ ﻿\ policy|redeem\ dodgeball\ voucher\ benefits\ package|claim\ dodgeball\ voucher\ benefits\ plan|dodgeball\ voucher\ benefit\ scheme\ worth\ \$585|dodgeball\ voucher\ benefit\ package\ worth\ \$585|dodgeball\ voucher\ benefit\ for\ agency\ workers|dodgeball\ voucher\ benefits\ for\ agency\ workers|dodgeball\ voucher\ benefit\ offer\ hybrid|dodgeball\ voucher\ benefits\ policy\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5011\.|dodgeball\ voucher\ benefit\ worth\ \$5013|dodgeball\ voucher\ benefits\ worth\ \$5013|dodgeball\ voucher\ benefit\ worth\ \$5014|dodgeball\ voucher\ benefit\ worth\ keeping|dodgeball\ voucher\ benefits\ worth\ keeping|dodgeball\ voucher\ benefit–reward|dodgeball\ voucher\ benefits–reward|dodgeball\ voucher\ benefit\ \-\ award|dodgeball\ voucher\ benefit\ —\ award|dodgeball\ voucher\ benefit\ \-\ prize|dodgeball\ voucher\ benefit\ —\ prize|dodgeball\ voucher\ benefit﻿offer|dodgeball\ voucher\ benefits﻿offer|dodgeball\ voucher\ benefit​offer|dodgeball\ voucher\ benefit\ ​offer|dodgeball\ voucher\ benefit\ ﻿offer|dodgeball\ voucher\ benefits\ ﻿\ offer|redeem\ dodgeball\ voucher\ benefit\ policy|claim\ dodgeball\ voucher\ benefit\ offer|dodgeball\ voucher\ benefit\ policy\ worth\ \$586|dodgeball\ voucher\ benefit\ offer\ worth\ \$586|dodgeball\ voucher\ benefit\ for\ freelance\ workers|dodgeball\ voucher\ benefits\ for\ freelance\ workers|dodgeball\ voucher\ benefit\ bonus\ hybrid|dodgeball\ voucher\ benefits\ reward\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5013\.|dodgeball\ voucher\ benefit\ worth\ \$5015|dodgeball\ voucher\ benefits\ worth\ \$5015|dodgeball\ voucher\ benefit\ worth\ \$5016|dodgeball\ voucher\ benefit\ worth\ retaining|dodgeball\ voucher\ benefits\ worth\ retaining|dodgeball\ voucher\ benefit–award|dodgeball\ voucher\ benefits–award|dodgeball\ voucher\ benefit\ \-\ stipend|dodgeball\ voucher\ benefit\ —\ stipend|dodgeball\ voucher\ benefit\ \-\ allowance|dodgeball\ voucher\ benefit\ —\ allowance|dodgeball\ voucher\ benefit﻿bonus|dodgeball\ voucher\ benefits﻿bonus|dodgeball\ voucher\ benefit​bonus|dodgeball\ voucher\ benefit\ ​bonus|dodgeball\ voucher\ benefit\ ﻿bonus|dodgeball\ voucher\ benefits\ ﻿\ bonus|redeem\ dodgeball\ voucher\ benefit\ bonus|claim\ dodgeball\ voucher\ benefit\ voucher|dodgeball\ voucher\ benefit\ bonus\ worth\ \$587|dodgeball\ voucher\ benefit\ voucher\ worth\ \$587|dodgeball\ voucher\ benefit\ for\ salaried\ workers|dodgeball\ voucher\ benefits\ for\ salaried\ workers|dodgeball\ voucher\ benefit\ voucher\ hybrid|dodgeball\ voucher\ benefits\ bonus\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5015\.|dodgeball\ voucher\ benefit\ worth\ \$5017|dodgeball\ voucher\ benefits\ worth\ \$5017|dodgeball\ voucher\ benefit\ worth\ \$5018|dodgeball\ voucher\ benefit\ worth\ collecting|dodgeball\ voucher\ benefits\ worth\ collecting|dodgeball\ voucher\ benefit–prize|dodgeball\ voucher\ benefits–prize|dodgeball\ voucher\ benefit\ \-\ voucher|dodgeball\ voucher\ benefit\ —\ voucher|dodgeball\ voucher\ benefit\ \-\ ticket|dodgeball\ voucher\ benefit\ —\ ticket|dodgeball\ voucher\ benefit﻿voucher|dodgeball\ voucher\ benefits﻿voucher|dodgeball\ voucher\ benefit​voucher|dodgeball\ voucher\ benefit\ ​voucher|dodgeball\ voucher\ benefit\ ﻿voucher|dodgeball\ voucher\ benefits\ ﻿\ voucher|redeem\ dodgeball\ voucher\ benefit\ voucher|claim\ dodgeball\ voucher\ benefit\ ticket|dodgeball\ voucher\ benefit\ voucher\ worth\ \$588|dodgeball\ voucher\ benefit\ ticket\ worth\ \$588|dodgeball\ voucher\ benefit\ ticket\ hybrid|dodgeball\ voucher\ benefits\ voucher\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5017\.|dodgeball\ voucher\ benefit\ worth\ \$5019|dodgeball\ voucher\ benefits\ worth\ \$5019|dodgeball\ voucher\ benefit\ worth\ \$5020|dodgeball\ voucher\ benefit\ worth\ gathering|dodgeball\ voucher\ benefits\ worth\ gathering|dodgeball\ voucher\ benefit–ticket|dodgeball\ voucher\ benefits–ticket|dodgeball\ voucher\ benefit\ \-\ pass|dodgeball\ voucher\ benefit\ —\ pass|dodgeball\ voucher\ benefit\ \-\ credit|dodgeball\ voucher\ benefit\ —\ credit|dodgeball\ voucher\ benefit﻿ticket|dodgeball\ voucher\ benefits﻿ticket|dodgeball\ voucher\ benefit​ticket|dodgeball\ voucher\ benefit\ ​ticket|dodgeball\ voucher\ benefit\ ﻿ticket|dodgeball\ voucher\ benefits\ ﻿\ ticket|redeem\ dodgeball\ voucher\ benefit\ ticket|claim\ dodgeball\ voucher\ benefit\ pass|dodgeball\ voucher\ benefit\ pass\ worth\ \$589|dodgeball\ voucher\ benefit\ credit\ worth\ \$589|dodgeball\ voucher\ benefit\ pass\ hybrid|dodgeball\ voucher\ benefits\ ticket\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5019\.|dodgeball\ voucher\ benefit\ worth\ \$5021|dodgeball\ voucher\ benefits\ worth\ \$5021|dodgeball\ voucher\ benefit\ worth\ \$5022|dodgeball\ voucher\ benefit\ worth\ harvesting|dodgeball\ voucher\ benefits\ worth\ harvesting|dodgeball\ voucher\ benefit–pass|dodgeball\ voucher\ benefits–pass|dodgeball\ voucher\ benefit\ \-\ rental|dodgeball\ voucher\ benefit\ —\ rental|dodgeball\ voucher\ benefit﻿pass|dodgeball\ voucher\ benefits﻿pass|dodgeball\ voucher\ benefit​pass|dodgeball\ voucher\ benefit\ ​pass|dodgeball\ voucher\ benefit\ ﻿pass|dodgeball\ voucher\ benefits\ ﻿\ pass|redeem\ dodgeball\ voucher\ benefit\ pass|claim\ dodgeball\ voucher\ benefit\ allowance|dodgeball\ voucher\ benefit\ allowance\ worth\ \$590|dodgeball\ voucher\ benefit\ rental\ worth\ \$590|dodgeball\ voucher\ benefit\ for\ permanent\ workers|dodgeball\ voucher\ benefits\ for\ permanent\ workers|dodgeball\ voucher\ benefit\ allowance\ hybrid|dodgeball\ voucher\ benefits\ pass\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5021\.|dodgeball\ voucher\ benefit\ worth\ \$5023|dodgeball\ voucher\ benefits\ worth\ \$5023|dodgeball\ voucher\ benefit\ worth\ \$5024|dodgeball\ voucher\ benefit\ worth\ storing|dodgeball\ voucher\ benefits\ worth\ storing|dodgeball\ voucher\ benefit–rental|dodgeball\ voucher\ benefits–rental|dodgeball\ voucher\ benefit\ \-\ lease|dodgeball\ voucher\ benefit\ —\ lease|dodgeball\ voucher\ benefit\ \-\ hire|dodgeball\ voucher\ benefit\ —\ hire|dodgeball\ voucher\ benefit﻿rental|dodgeball\ voucher\ benefits﻿rental|dodgeball\ voucher\ benefit​rental|dodgeball\ voucher\ benefit\ ​rental|dodgeball\ voucher\ benefit\ ﻿rental|dodgeball\ voucher\ benefits\ ﻿\ rental|redeem\ dodgeball\ voucher\ benefit\ rental|claim\ dodgeball\ voucher\ benefit\ lease|dodgeball\ voucher\ benefit\ lease\ worth\ \$591|dodgeball\ voucher\ benefit\ hire\ worth\ \$591|dodgeball\ voucher\ benefit\ for\ union\ workers|dodgeball\ voucher\ benefits\ for\ union\ workers|dodgeball\ voucher\ benefit\ lease\ hybrid|dodgeball\ voucher\ benefits\ rental\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5023\.|dodgeball\ voucher\ benefit\ worth\ \$5025|dodgeball\ voucher\ benefits\ worth\ \$5025|dodgeball\ voucher\ benefit\ worth\ \$5026|dodgeball\ voucher\ benefit\ worth\ banking|dodgeball\ voucher\ benefits\ worth\ banking|dodgeball\ voucher\ benefit–lease|dodgeball\ voucher\ benefits–lease|dodgeball\ voucher\ benefit\ \-\ deposit|dodgeball\ voucher\ benefit\ —\ deposit|dodgeball\ voucher\ benefit\ \-\ subsidy|dodgeball\ voucher\ benefit\ —\ subsidy|dodgeball\ voucher\ benefit﻿lease|dodgeball\ voucher\ benefits﻿lease|dodgeball\ voucher\ benefit​lease|dodgeball\ voucher\ benefit\ ​lease|dodgeball\ voucher\ benefit\ ﻿lease|dodgeball\ voucher\ benefits\ ﻿\ lease|redeem\ dodgeball\ voucher\ benefit\ lease|claim\ dodgeball\ voucher\ benefit\ deposit|dodgeball\ voucher\ benefit\ deposit\ worth\ \$592|dodgeball\ voucher\ benefit\ subsidy\ worth\ \$592|dodgeball\ voucher\ benefit\ for\ night\ workers|dodgeball\ voucher\ benefits\ for\ night\ workers|dodgeball\ voucher\ benefit\ deposit\ hybrid|dodgeball\ voucher\ benefits\ lease\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5025\.|dodgeball\ voucher\ benefit\ worth\ \$5027|dodgeball\ voucher\ benefits\ worth\ \$5027|dodgeball\ voucher\ benefit\ worth\ \$5028|dodgeball\ voucher\ benefit\ worth\ saving|dodgeball\ voucher\ benefits\ worth\ saving|dodgeball\ voucher\ benefit–deposit|dodgeball\ voucher\ benefits–deposit|dodgeball\ voucher\ benefit﻿deposit|dodgeball\ voucher\ benefits﻿deposit|dodgeball\ voucher\ benefit​deposit|dodgeball\ voucher\ benefit\ ​deposit|dodgeball\ voucher\ benefit\ ﻿deposit|dodgeball\ voucher\ benefits\ ﻿\ deposit|redeem\ dodgeball\ voucher\ benefit\ deposit|dodgeball\ voucher\ benefit\ lease\ worth\ \$593|dodgeball\ voucher\ benefit\ credit\ worth\ \$593|dodgeball\ voucher\ benefit\ for\ day\ workers|dodgeball\ voucher\ benefits\ for\ day\ workers|dodgeball\ voucher\ benefits\ deposit\ hybrid|dodgeball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
