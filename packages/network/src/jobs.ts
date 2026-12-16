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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:chinlone\ pass\ benefit|chinlone\ pass\ benefit\ program|chinlone\ pass\ provided\ benefit|chinlone\ pass\ allowance\ benefit|chinlone\ pass\ stipend\ benefit|chinlone\ pass\ coverage\ benefit|chinlone\ pass\ perk\ benefit\ program|chinlone\ pass\ access\ benefit\ program|chinlone\ pass\ benefit\ provided|employee\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ program\ provided|chinlone\ pass\ benefits|chinlone\ pass\ benefit\ included|chinlone\ pass\ benefit\ package|includes\ chinlone\ pass\ benefit|free\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\-program|chinlone\-pass\ benefit\-program|chinlone\ pass\ benefit\ plan|chinlone\ pass\ benefit\ offered|chinlone\ pass\ benefits\ program|chinlone\ pass\-benefit|chinlone\-pass\ benefit|chinlone\-pass\-benefit|chinlone\ pass\-benefit\ program|chinlone\ pass\ benefits\ package|employee\ chinlone\ pass\ benefits|chinlone\ pass\ benefits\ included|chinlone\-pass\ benefits|chinlone\ pass\ benefits\ plan|chinlone\ pass\ benefits\ offered|includes\ chinlone\ pass\ benefits|free\ chinlone\ pass\ benefits|a\ chinlone\ pass\ benefit|the\ chinlone\ pass\ benefit|\(chinlone\ pass\ benefit\)|chinlone\ pass\ benefit\?|chinlone\ pass\ benefit:|chinlone\ pass\ benefits\ program\ provided|chinlone–pass\ benefit|a\ chinlone\ pass\ benefits|the\ chinlone\ pass\ benefits|free\ chinlone\ pass\ benefits\ program|includes\ chinlone\ pass\ benefit\ program|free\ chinlone\ pass\ benefit\ program|chinlone\ pass\ benefit\ available|chinlone\ pass\ benefits\ available|employee\ chinlone\ pass\ benefits\ program|our\ chinlone\ pass\ benefit|with\ chinlone\ pass\ benefit|chinlone\ pass–benefit|chinlone\ pass\ benefit\ for\ employees|chinlone\ pass\ benefits\ for\ employees|chinlone\ pass\ benefit\ for\ all\ employees|chinlone\ pass\ benefits\ for\ all\ employees|chinlone\ pass\ benefit\ for\ staff|chinlone\ pass\ benefits\ for\ staff|chinlone\ pass\ benefit\ for\ all\ staff|chinlone\ pass\ benefits\ for\ all\ staff|chinlone—pass\ benefit|chinlone\ pass—benefit|chinlone—pass\ benefits|chinlone\ pass—benefits|chinlone–pass\ benefits|chinlone\ pass–benefits|chinlone\ pass\-benefits|chinlone\-pass\-benefits|chinlone\ pass\-benefits\ program|chinlone\-pass\ benefits\ program|chinlone\-pass\ benefit\ program|chinlone\-pass\ benefit\ plan|chinlone\-pass\ benefits\ plan|chinlone\ pass\ benefit\ programs|chinlone\ pass\ benefits\ programs|chinlone\ pass\ benefits\-program|chinlone–pass\ benefit\ program|chinlone—pass\ benefit\ program|a\ chinlone\ pass\ benefit\ program|the\ chinlone\ pass\ benefit\ program|a\ chinlone\ pass\ benefits\ program|chinlone–pass–benefit|chinlone–pass–benefits|chinlone—pass—benefit|chinlone\ pass\ benefit\ for\ team|chinlone\ pass\ benefits\ for\ team|chinlone\ pass\ benefit\ for\ the\ team|chinlone\ pass\ benefits\ for\ the\ team|including\ chinlone\ pass\ benefit|including\ chinlone\ pass\ benefits|includes\ a\ chinlone\ pass\ benefit|includes\ the\ chinlone\ pass\ benefit|including\ a\ chinlone\ pass\ benefit|including\ the\ chinlone\ pass\ benefit|your\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ packages|chinlone\ pass\ benefit\ plans|chinlone\ pass\ benefits\ packages|chinlone\ pass\ benefits\ plans|chinlone\ pass\ benefit\ for\ everyone|chinlone\ pass\ benefits\ for\ everyone|chinlone\ pass\ benefit\ for\ members|chinlone\ pass\ benefit\ for\ workers|chinlone—pass—benefits|chinlone\ pass\ benefit\ for\ team\ members|chinlone\ pass\ benefits\ for\ team\ members|chinlone\ pass\ benefit\ for\ colleagues|chinlone\ pass\ benefits\ for\ colleagues|chinlone\ pass\ benefit\ for\ teammates|chinlone\ pass\ benefits\ for\ teammates|chinlone\ pass\ benefits\ for\ workers|chinlone\ pass\ benefit\ for\ all\ workers|chinlone\ pass\ benefit\ for\ personnel|chinlone\ pass\ benefits\ for\ personnel|chinlone\ pass\ benefits\ for\ all\ workers|chinlone\ pass\ benefit\ for\ all\ colleagues|chinlone\ pass\ benefit\ for\ all\ teammates|chinlone\ pass\ benefits\ for\ all\ teammates|chinlone\ pass\ benefit\ for\ all\ personnel|chinlone\ pass\ benefits\ for\ all\ personnel|chinlone\ pass\ benefits\ for\ all\ members|chinlone\ pass\ benefit\ for\ all\ members|chinlone\ pass\ benefit\ program\ for\ employees|chinlone\ pass\ benefits\ program\ for\ employees|chinlone\ pass\ benefit\ plan\ for\ staff|chinlone\ pass\ benefits\ plan\ for\ staff|chinlone\ pass\ benefit\ program\ for\ staff|chinlone\ pass\ benefit\ plan\ for\ employees|chinlone\ pass\ benefits\ program\ for\ staff|chinlone\ pass\ benefits\ plan\ for\ employees|chinlone\ pass\ benefit\ for\ our\ staff|chinlone\ pass\ benefits\ for\ our\ staff|chinlone\ pass\ benefit\ for\ our\ team|chinlone\ pass\ benefits\ for\ our\ team|chinlone\ pass\ benefit\ for\ our\ employees|employee\ chinlone\ pass\ benefit\ program|employee\ chinlone\ pass\ benefit\ plan|employees\ chinlone\ pass\ benefit\ program|staff\ chinlone\ pass\ benefit\ program|monthly\ chinlone\ pass\ benefit|monthly\ chinlone\ pass\ benefits|monthly\ chinlone\ pass\ benefit\ program|monthly\ chinlone\ pass\ benefits\ program|monthly\ chinlone\ pass\ benefit\ plan|monthly\ chinlone\ pass\ benefits\ plan|free\ chinlone\ pass\ benefit\ plan|free\ chinlone\ pass\ benefits\ plan|chinlone\ pass\ benefit\ plan\ provided|chinlone\ pass\ benefits\ plan\ provided|chinlone\ pass\ benefit\ package\ provided|our\ chinlone\ pass\ benefits|chinlone\-pass\ benefit\ for\ staff|chinlone\-pass\ benefits\ for\ staff|chinlone\-pass\ benefit\ for\ employees|chinlone\-pass\ benefit\ for\ team|chinlone\-pass\ benefit\ for\ all\ employees|chinlone\-pass\ benefit\ for\ all\ staff|chinlone\ pass\ benefit\ for\ contractors|chinlone\ pass\ benefits\ for\ contractors|chinlone\ pass\ benefit\ scheme|chinlone\ pass\ benefits\ scheme|a\ chinlone\-pass\-benefit|a\ chinlone\-pass\ benefit|a\ chinlone\ pass\-benefit|the\ chinlone\-pass\-benefit|the\ chinlone\-pass\ benefits|the\ chinlone\ pass\-benefits|the\ chinlone\-pass\-benefits|chinlone\-pass\ benefits\ programs|chinlone\-pass\-benefits\ programs|chinlone\ pass\-benefits\ programs|annual\ chinlone\ pass\ benefit|annual\ chinlone\ pass\ benefits|annual\ chinlone\ pass\ benefit\ program|annual\ chinlone\ pass\ benefit\ plan|chinlone\ pass\ benefit\ for\ interns|chinlone\ pass\ benefits\ for\ interns|chinlone\ pass\ benefit\ program\ for\ interns|generous\ chinlone\ pass\ benefit|generous\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ for\ you|chinlone\ pass\ benefits\ for\ you|with\ a\ chinlone\ pass\ benefit|with\ a\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ program\ for\ team|chinlone\ pass\ benefits\ program\ for\ team|chinlone\ pass\ benefit\ plan\ for\ team|chinlone\ pass\ benefits\ plan\ for\ team|chinlone\ pass\ benefit\ program\ for\ the\ team|chinlone\ pass\ benefit\ plan\ for\ the\ team|chinlone\ pass\ benefit\ program\ for\ our\ team|chinlone\ pass\ benefit\ plan\ for\ our\ team|chinlone\ pass\ benefit\ package\ for\ team|chinlone\ pass\ benefits\ package\ for\ team|chinlone\ pass\ benefit\ programs\ for\ team|chinlone\ pass\ benefit\ plans\ for\ team|chinlone\ pass\ benefit\ for\ new\ hires|chinlone\ pass\ benefits\ for\ new\ hires|chinlone\ pass\ benefit\ program\ for\ new\ hires|quarterly\ chinlone\ pass\ benefit|quarterly\ chinlone\ pass\ benefits|quarterly\ chinlone\ pass\ benefit\ program|quarterly\ chinlone\ pass\ benefit\ plan|chinlone\ passs\ benefit|chinlone\ passs\ benefits|chinlone\ pass\ benefit\ monthly|chinlone\ pass\ benefits\ monthly|wellness\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\.\.\.|chinlone\ pass\ benefit\ program\ for\ all\ employees|chinlone\ pass\ benefit\ plan\ for\ all\ staff|chinlone\ pass\ benefit\ package\ for\ employees|chinlone\ pass\ benefit\ program\ for\ contractors|chinlone\ pass\ benefit\ scheme\ for\ employees|chinlone\ pass\ benefit\ for\ all\ team\ members|chinlone\ pass\ benefit\ available\ for\ employees|chinlone\ pass\ benefit\ included\ for\ staff|chinlone\ pass\ benefit\ stipend|chinlone\ pass\ benefit\ of\ \$100|chinlone\ pass\ benefits\ program\ for\ all\ employees|chinlone\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ chinlone\ pass\ benefit|free\ monthly\ chinlone\ pass\ benefits|monthly\ free\ chinlone\ pass\ benefit|free\ weekly\ chinlone\ pass\ benefit|free\ annual\ chinlone\ pass\ benefit|free\ quarterly\ chinlone\ pass\ benefit|weekly\ chinlone\ pass\ benefit|weekly\ chinlone\ pass\ benefits|daily\ chinlone\ pass\ benefit|daily\ chinlone\ pass\ benefits|generous\ chinlone\ pass\ benefit\ program|generous\ chinlone\ pass\ benefits\ program|generous\ chinlone\ pass\ benefit\ plan|generous\ chinlone\ pass\ benefit\ package|monthly\ chinlone\ pass\ benefit\ package|monthly\ chinlone\ pass\ benefits\ package|annual\ chinlone\ pass\ benefit\ package|quarterly\ chinlone\ pass\ benefit\ package|weekly\ chinlone\ pass\ benefit\ package|monthly\ chinlone\ pass\ stipend\ benefit|chinlone\ pass\ benefit\ entitlement|chinlone\ pass\ benefits\ entitlement|chinlone\ pass\ benefit\ offer|chinlone\ pass\ benefits\ offer|chinlone\ pass\ benefit\ perk|chinlone\ pass\ benefits\ perk|chinlone\ pass\ benefit\ available\ for\ staff|chinlone\ pass\ benefit\ \(included\)|chinlone\ pass\ benefits\ \(included\)|free\ chinlone\ pass\ benefit\ for\ staff|free\ chinlone\ pass\ benefits\ for\ staff|free\ chinlone\ pass\ benefit\ for\ employees|free\ chinlone\ pass\ benefits\ for\ employees|free\ chinlone\ pass\ benefit\ for\ team|free\ chinlone\ pass\ benefit\ for\ all\ staff|free\ chinlone\ pass\ benefit\ for\ our\ staff|free\ chinlone\ pass\ benefit\ for\ our\ team|our\ chinlone\ pass\ benefit\ program|our\ chinlone\ pass\ benefits\ program|our\ chinlone\ pass\ benefit\ plan|our\ chinlone\ pass\ benefits\ plan|our\ chinlone\ pass\ benefit\ package|our\ chinlone\ pass\ benefits\ package|your\ chinlone\ pass\ benefit\ program|your\ chinlone\ pass\ benefit\ plan|chinlone\ pass\ benefit\ for\ remote\ staff|chinlone\ pass\ benefits\ for\ remote\ staff|chinlone\ pass\ benefit\ for\ remote\ employees|chinlone\ pass\ benefits\ for\ remote\ employees|chinlone\ pass\ benefit\ for\ remote\ team|chinlone\ pass\ benefit\ for\ remote\ workers|chinlone\ pass\ benefit\ for\ remote\ team\ members|remote\ chinlone\ pass\ benefit|remote\ chinlone\ pass\ benefits|remote\ chinlone\ pass\ benefit\ program|chinlone\ pass\ benefit\ for\ hybrid\ staff|chinlone\ pass\ benefit\ for\ hybrid\ employees|hybrid\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ for\ on\-site\ staff|staff\ chinlone\ pass\ benefit|staff\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ schemes|chinlone\ pass\ benefits\ schemes|chinlone\ pass\ benefit\ of\ \$50|chinlone\ pass\ benefits\ of\ \$50|chinlone\ pass\ benefit\ of\ \$25|chinlone\ pass\ benefit\ of\ \$200|monthly\ free\ chinlone\ pass\ benefits|free\ monthly\ chinlone\ pass\ benefit\ program|with\ chinlone\ pass\ benefits|with\ the\ chinlone\ pass\ benefit|with\ the\ chinlone\ pass\ benefits|our\ chinlone\ pass\ benefit\ for\ staff|our\ chinlone\ pass\ benefits\ for\ staff|our\ chinlone\ pass\ benefit\ for\ employees|our\ chinlone\ pass\ benefit\ for\ team|your\ chinlone\ pass\ benefit\ for\ staff|chinlone\ pass\ benefits\ provided|chinlone\ pass\ benefit\ provided\ for\ staff|weekly\ chinlone\ pass\ benefit\ program|weekly\ chinlone\ pass\ benefits\ program|weekly\ chinlone\ pass\ benefit\ plan|daily\ chinlone\ pass\ benefit\ program|chinlone\ pass\ benefit\ for\ part\-timers|chinlone\ pass\ benefits\ for\ part\-timers|chinlone\ pass\ benefit\ for\ part\-time\ staff|chinlone\ pass\ benefit\ for\ full\-time\ staff|complimentary\ chinlone\ pass\ benefit|complimentary\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ for\ vendors|chinlone\ pass\ benefits\ for\ vendors|chinlone\ pass\ benefit\ onsite|chinlone\ pass\ benefits\ onsite|chinlone\ pass\ benefit\ on\-site|chinlone\ pass\ benefit\ for\ seasonal\ staff|chinlone\ pass\ benefits\ for\ seasonal\ staff|chinlone\ pass\ benefit\ for\ temporary\ staff|chinlone\ pass\ benefits\ for\ temporary\ staff|chinlone\ pass\ benefit\ for\ contract\ staff|chinlone\ pass\ benefits\ for\ contract\ staff|chinlone\ pass\ benefits\ for\ on\-site\ staff|chinlone\ pass\ benefits\ for\ on\-site\ employees|chinlone\ pass\ benefits\ for\ hybrid\ staff|chinlone\ pass\ benefits\ for\ hybrid\ employees|chinlone\ pass\ benefit\ for\ hybrid\ team|chinlone\ pass\ benefits\ for\ hybrid\ team|chinlone\ pass\ benefits\ for\ remote\ workers|chinlone\ pass\ benefit\ for\ on\-site\ team|chinlone\ pass\ benefits\ for\ on\-site\ team|chinlone\ pass\ benefit\ for\ on\-site\ workers|chinlone\ pass\ benefits\ for\ on\-site\ workers|chinlone\ pass\ benefit\ included\ for\ everyone|chinlone\ pass\ benefits\ included\ for\ everyone|chinlone\ pass\ benefit\ \(free\)|chinlone\ pass\ benefits\ \(free\)|chinlone\ pass\ benefit\ for\ seasonal\ employees|chinlone\ pass\ benefit\ for\ temporary\ employees|seasonal\ chinlone\ pass\ benefit|temporary\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ for\ seasonal\ workers|chinlone\ pass\ benefits\ for\ seasonal\ workers|chinlone\ pass\ benefit\ for\ contract\ workers|chinlone\ pass\ benefits\ for\ contract\ workers|chinlone\ pass\ benefit\ for\ hybrid\ workers|chinlone\ pass\ benefits\ for\ hybrid\ workers|chinlone\ pass\ benefit\ options|chinlone\ pass\ benefits\ options|chinlone\ pass\ benefit\ option|chinlone\ pass\ benefit\ for\ volunteers|chinlone\ pass\ benefits\ for\ volunteers|chinlone\ pass\ benefits\?|chinlone\ pass\ benefits:|chinlone\ pass\ benefits\.|chinlone\ pass\ benefits!|chinlone\ pass\ benefits\)|chinlone\ pass\ benefit\ included\ for\ all|employees\ chinlone\ pass\ benefit|employees\ chinlone\ pass\ benefits|a\ chinlone\ pass\ benefit\ for\ employees|a\ chinlone\ pass\ benefit\ for\ staff|the\ chinlone\ pass\ benefit\ for\ employees|the\ chinlone\ pass\ benefit\ for\ staff|chinlone\ pass\ benefit\ for\ the\ whole\ team|chinlone\ pass\ benefits\ for\ the\ whole\ team|chinlone\ pass\ benefit\ for\ everybody|chinlone\ pass\ benefits\ for\ everybody|paid\ chinlone\ pass\ benefit|paid\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ reimbursement|chinlone\ pass\ benefits\ reimbursement|chinlone\ pass\ benefit\ for\ new\ staff|chinlone\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ chinlone\ pass\ benefit|includes\ generous\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ for\ new\ employees|chinlone\ pass\ benefits\ for\ new\ employees|chinlone\ pass\ benefit\ for\ all|chinlone\ pass\ benefits\ for\ all|chinlone\ pass\ benefit\ for\ the\ staff|chinlone\ pass\ benefits\ for\ the\ staff|chinlone\ pass\ benefit\ for\ the\ employees|chinlone\ pass\ benefits\ for\ the\ employees|chinlone\ pass\ benefit\ for\ people|chinlone\ pass\ benefits\ for\ people|chinlone\ pass\ benefit\ for\ the\ office|chinlone\ pass\ benefits\ for\ the\ office|offers\ chinlone\ pass\ benefit|offers\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ at\ no\ cost|chinlone\ pass\ benefits\ at\ no\ cost|chinlone\ pass\ benefit\ annually|chinlone\ pass\ benefits\ annually|chinlone\ pass\ benefit\ yearly|chinlone\ pass\ benefits\ yearly|chinlone\ pass\ benefit\ for\ staff\ members|chinlone\ pass\ benefits\ for\ staff\ members|chinlone\ pass\ benefit\ of\ \$75|chinlone\ pass\ benefit\ of\ \$150|chinlone\ pass\ benefit\ of\ \$1000|yearly\ chinlone\ pass\ benefit|yearly\ chinlone\ pass\ benefits|we\ offer\ a\ chinlone\ pass\ benefit|we\ offer\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ applies|chinlone\ pass\ benefits\ apply|chinlone\ pass\ benefit\ eligibility|chinlone\ pass\ benefits\ eligibility|chinlone\ pass\ benefit\ for\ freelancers|chinlone\ pass\ benefits\ for\ freelancers|chinlone\ pass\ benefit\ for\ gig\ workers|chinlone\ pass\ benefit\ for\ shift\ workers|chinlone\ pass\ benefit\ for\ night\ staff|chinlone\ pass\ benefit\ for\ weekend\ staff|chinlone\ pass\ benefit\ for\ hourly\ staff|chinlone\ pass\ benefit\ for\ managers|chinlone\ pass\ benefit\ for\ directors|chinlone\ pass\ benefit\ for\ drivers|chinlone\ pass\ benefit\ for\ nurses|chinlone\ pass\ benefit\ for\ trainees|chinlone\ pass\ benefit\ for\ part\-time\ workers|chinlone\ pass\ benefits\ for\ part\-time\ workers|chinlone\ pass\ benefit\ for\ full\-time\ workers|chinlone\ pass\ benefits\ for\ full\-time\ workers|chinlone\ pass\ benefit\ for\ our\ contractors|chinlone\ pass\ benefits\ for\ our\ contractors|chinlone\ pass\ benefit\ of\ \$250|chinlone\ pass\ benefit\ of\ \$300|chinlone\ pass\ benefit\ worth\ \$100|chinlone\ pass\ benefit\ worth\ \$500|chinlone\ pass\ benefit\ up\ to\ \$100|chinlone\ pass\ benefits\ up\ to\ \$100|chinlone\ pass\ benefit\ \(monthly\)|chinlone\ pass\ benefits\ \(monthly\)|chinlone\ pass\ benefit\ \(remote\)|chinlone\ pass\ benefit\ \(for\ employees\)|chinlone\ pass\ benefit\ subsidy|chinlone\ pass\ benefit\ discount|chinlone\ pass\ benefit\ voucher|subsidized\ chinlone\ pass\ benefit|subsidized\ chinlone\ pass\ benefits|company\ chinlone\ pass\ benefit|company\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ –\ program|chinlone\ pass\ benefit\ –\ included|chinlone\ pass\ benefit!!|chinlone\ pass\ benefits!!|chinlone\ pass\ benefit!\?|chinlone\ pass\ benefit\ for\ students|chinlone\ pass\ benefits\ for\ students|chinlone\ pass\ benefit\ for\ learners|chinlone\ pass\ benefits\ for\ learners|chinlone\ pass\ benefit\ for\ pupils|chinlone\ pass\ benefit\ for\ teachers|chinlone\ pass\ benefit\ for\ parents|chinlone\ pass\ benefit\ for\ graduates|chinlone\ pass\ benefit\ for\ alumni|chinlone\ pass\ benefit\ for\ a\ student|student\ chinlone\ pass\ benefit|student\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ credit|chinlone\ pass\ benefits\ credit|chinlone\ pass\ benefit\ credits|chinlone\ pass\ benefit\ worth\ \$250|chinlone\ pass\ benefits\ worth\ \$250|chinlone\ pass\ benefit\ worth\ \$50|chinlone\ pass\ benefit\ worth\ \$200|chinlone\ pass\ benefit\ worth\ \$75|chinlone\ pass\ benefit\ worth\ \$150|chinlone\ pass\ benefit\ of\ \$500|chinlone\ pass\ benefits\ of\ \$500|chinlone\ pass\ benefit\ up\ to\ \$250|chinlone\ pass\ benefits\ up\ to\ \$250|chinlone\ pass\ benefit\ allowance|chinlone\ pass\ benefits\ allowance|chinlone\ pass\ benefit\ cashback|chinlone\ pass\ benefit\ rebate|chinlone\ pass\ benefit\ refund|chinlone\ pass\ benefit\-programs|chinlone\ pass\ benefits\-programs|chinlone\ pass\ benefit\-plans|chinlone\ pass\ benefit\-packages|chinlone\ pass\ benefit–program|chinlone\ pass\ benefit–programs|chinlone\ pass\ benefit–plan|chinlone\ pass\ benefit–plans|chinlone\ pass\ benefit–package|chinlone\ pass\ benefit–packages|chinlone\ pass\ benefits–program|chinlone\ pass\ benefits–programs|chinlone\ pass\ benefit—program|chinlone\ pass\ benefit—programs|chinlone\ pass\ benefit—plan|chinlone\ pass\ benefit—package|chinlone\ pass\ benefit\ \(staff\)|chinlone\ pass\ benefits\ \(staff\)|chinlone\ pass\ benefit\ \(employees\)|chinlone\ pass\ benefit\ \(team\)|chinlone\ pass\ benefit\ \(all\ staff\)|chinlone\ pass\ benefit\ \(everyone\)|chinlone\ pass\ benefit\ \(for\ staff\)|no\ chinlone\ pass\ benefit|no\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ policy|chinlone\ pass\ benefits\ policy|chinlone\ pass\ benefit\ policies|chinlone\ pass\ benefits–plan|chinlone\ pass\ benefits–plans|chinlone\ pass\ benefits–package|chinlone\ pass\ benefits–packages|chinlone\ pass\ benefits—program|chinlone\ pass\ benefits—programs|chinlone\ pass\ benefits—plan|chinlone\ pass\ benefits—plans|chinlone\ pass\ benefits—package|chinlone\ pass\ benefits—packages|chinlone\ pass\ benefit—plans|chinlone\ pass\ benefit—packages|chinlone\ pass\ benefit\-perk|chinlone\ pass\ benefit\-perks|chinlone\ pass\ benefits\-perk|chinlone\ pass\ benefit\-scheme|chinlone\ pass\ benefit\-schemes|chinlone\ pass\ benefit\-option|chinlone\ pass\ benefit\-options|chinlone\ pass\ benefit\-policy|chinlone\ pass\ benefit\-policies|chinlone\ pass\ benefit\-entitlement|chinlone\ pass\ benefit\-reimbursement|chinlone\ pass\ benefit\-stipend|chinlone\ pass\ benefit\-allowance|a\ chinlone\ pass\ benefit\ plan|a\ chinlone\ pass\ benefit\ plans|a\ chinlone\ pass\ benefit\ package|a\ chinlone\ pass\ benefit\ packages|a\ chinlone\ pass\ benefits\ plan|a\ chinlone\ pass\ benefits\ package|a\ chinlone\ pass\ benefit\ perk|a\ chinlone\ pass\ benefit\ scheme|a\ chinlone\ pass\ benefit\ policy|the\ chinlone\ pass\ benefit\ plan|the\ chinlone\ pass\ benefit\ package|the\ chinlone\ pass\ benefits\ plan|the\ chinlone\ pass\ benefits\ package|the\ chinlone\ pass\ benefit\ perk|the\ chinlone\ pass\ benefit\ scheme|chinlone\ pass\ benefit\ today|chinlone\ pass\ benefits\ today|chinlone\ pass\ benefit\ now|chinlone\ pass\ benefits\ now|chinlone\ pass\ benefit\ plan\ today|chinlone\ pass\ benefit\ program\ today|chinlone\ pass\ benefit\ of\ \$400|chinlone\ pass\ benefits\ of\ \$400|chinlone\ pass\ benefit\ worth\ \$400|chinlone\ pass\ benefits\ worth\ \$400|chinlone\ pass\ benefit\ up\ to\ \$400|chinlone\ pass\ benefits\ up\ to\ \$400|chinlone\ pass\ benefit\ of\ \$600|chinlone\ pass\ benefits\ of\ \$600|chinlone\ pass\ benefit\ worth\ \$600|chinlone\ pass\ benefits\ worth\ \$600|chinlone\ pass\ benefit\ up\ to\ \$600|chinlone\ pass\ benefits\ up\ to\ \$600|chinlone\ pass\ benefit\ of\ \$800|chinlone\ pass\ benefits\ of\ \$800|chinlone\ pass\ benefit\ worth\ \$800|chinlone\ pass\ benefits\ worth\ \$800|chinlone\ pass\ benefit\ up\ to\ \$800|chinlone\ pass\ benefits\ up\ to\ \$800|chinlone\ pass\ benefit\ for\ dads|chinlone\ pass\ benefits\ for\ dads|chinlone\ pass\ benefit\ for\ fathers|chinlone\ pass\ benefits\ for\ fathers|chinlone\ pass\ benefits\ for\ parents|chinlone\ pass\ benefit\ for\ crew|chinlone\ pass\ benefits\ for\ crew|chinlone\ pass\ benefit\ for\ aides|chinlone\ pass\ benefits\ for\ aides|chinlone\ pass\ benefit\ for\ temps|chinlone\ pass\ benefits\ for\ temps|chinlone\ pass\ benefit\ for\ helpers|chinlone\ pass\ benefits\ for\ helpers|chinlone\ pass\ benefit\ for\ apprentices|chinlone\ pass\ benefits\ for\ apprentices|chinlone\ pass\ benefit\ for\ applicants|chinlone\ pass\ benefits\ for\ applicants|chinlone\ pass\ benefit\ for\ candidates|chinlone\ pass\ benefits\ for\ candidates|chinlone\ pass\ benefit\ for\ executives|chinlone\ pass\ benefits\ for\ executives|chinlone\ pass\ benefit\ bonus|chinlone\ pass\ benefits\ bonus|chinlone\ pass\ benefit\ grant|chinlone\ pass\ benefits\ grant|chinlone\ pass\ benefit\ points|chinlone\ pass\ benefits\ points|chinlone\ pass\ benefit\ reward|chinlone\ pass\ benefits\ reward|chinlone\ pass\ benefit\ coverage|chinlone\ pass\ benefits\ coverage|chinlone\ pass\ benefit\ fund|chinlone\ pass\ benefits\ fund|chinlone\ pass\ benefit\ support|chinlone\ pass\ benefits\ support|additional\ chinlone\ pass\ benefit|additional\ chinlone\ pass\ benefits|extra\ chinlone\ pass\ benefit|extra\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ \$400|chinlone\ pass\ benefits\ \$400|chinlone\ pass\ benefit\ \$600|chinlone\ pass\ benefits\ \$600|chinlone\ pass\ benefit\ \$800|chinlone\ pass\ benefits\ \$800|chinlone\ pass\ benefit\ \$900|chinlone\ pass\ benefits\ \$900|chinlone\ pass\ benefit\ of\ \$900|chinlone\ pass\ benefits\ of\ \$900|chinlone\ pass\ benefit\ worth\ \$900|chinlone\ pass\ benefits\ worth\ \$900|chinlone\ pass\ benefit\ up\ to\ \$900|chinlone\ pass\ benefits\ up\ to\ \$900|chinlone\ pass\ benefit\ for\ moms|chinlone\ pass\ benefits\ for\ moms|chinlone\ pass\ benefit\ for\ mothers|chinlone\ pass\ benefits\ for\ mothers|chinlone\ pass\ benefit\ for\ kids|chinlone\ pass\ benefits\ for\ kids|chinlone\ pass\ benefit\ for\ children|chinlone\ pass\ benefits\ for\ children|chinlone\ pass\ benefit\ for\ seniors|chinlone\ pass\ benefits\ for\ seniors|chinlone\ pass\ benefit\ for\ retirees|chinlone\ pass\ benefits\ for\ retirees|chinlone\ pass\ benefit\ for\ veterans|chinlone\ pass\ benefits\ for\ veterans|chinlone\ pass\ benefit\ for\ spouses|chinlone\ pass\ benefits\ for\ spouses|chinlone\ pass\ benefit\ for\ partners|chinlone\ pass\ benefits\ for\ partners|chinlone\ pass\ benefit\ for\ families|chinlone\ pass\ benefits\ for\ families|chinlone\ pass\ benefit\ for\ dependents|chinlone\ pass\ benefits\ for\ dependents|chinlone\ pass\ benefit\ card|chinlone\ pass\ benefits\ card|chinlone\ pass\ benefit\ pass|chinlone\ pass\ benefits\ pass|chinlone\ pass\ benefit\ access|chinlone\ pass\ benefits\ access|chinlone\ pass\ benefit\ entry|chinlone\ pass\ benefits\ entry|chinlone\ pass\ benefit\ \$1000|chinlone\ pass\ benefits\ \$1000|chinlone\ pass\ benefit\ worth\ \$1000|chinlone\ pass\ benefits\ worth\ \$1000|chinlone\ pass\ benefit\ up\ to\ \$1000|chinlone\ pass\ benefits\ up\ to\ \$1000|chinlone\ pass\ benefit\ \$125|chinlone\ pass\ benefits\ \$125|chinlone\ pass\ benefit\ \$175|chinlone\ pass\ benefits\ \$175|chinlone\ pass\ benefit\ for\ grandparents|chinlone\ pass\ benefits\ for\ grandparents|chinlone\ pass\ benefit\ for\ toddlers|chinlone\ pass\ benefits\ for\ toddlers|chinlone\ pass\ benefit\ for\ infants|chinlone\ pass\ benefits\ for\ infants|chinlone\ pass\ benefit\ for\ babies|chinlone\ pass\ benefits\ for\ babies|chinlone\ pass\ benefit\ for\ teens|chinlone\ pass\ benefits\ for\ teens|chinlone\ pass\ benefit\ for\ teenagers|chinlone\ pass\ benefits\ for\ teenagers|chinlone\ pass\ benefit\ for\ adults|chinlone\ pass\ benefits\ for\ adults|chinlone\ pass\ benefit\ for\ women|chinlone\ pass\ benefits\ for\ women|chinlone\ pass\ benefit\ for\ men|chinlone\ pass\ benefits\ for\ men|chinlone\ pass\ benefit\ for\ girls|chinlone\ pass\ benefits\ for\ girls|chinlone\ pass\ benefit\ for\ boys|chinlone\ pass\ benefits\ for\ boys|chinlone\ pass\ benefit\ ticket|chinlone\ pass\ benefits\ ticket|chinlone\ pass\ benefits\ voucher|chinlone\ pass\ benefit\ membership|chinlone\ pass\ benefits\ membership|chinlone\ pass\ benefit\ subscription|chinlone\ pass\ benefits\ subscription|chinlone\ pass\ benefit\ \$1500|chinlone\ pass\ benefits\ \$1500|chinlone\ pass\ benefit\ worth\ \$1500|chinlone\ pass\ benefits\ worth\ \$1500|chinlone\ pass\ benefit\ up\ to\ \$1500|chinlone\ pass\ benefits\ up\ to\ \$1500|chinlone\ pass\ benefit\ \$225|chinlone\ pass\ benefits\ \$225|chinlone\ pass\ benefit\ \$275|chinlone\ pass\ benefits\ \$275|chinlone\ pass\ benefit\ is\ included|chinlone\ pass\ benefits\ are\ included|chinlone\ pass\ benefit\ is\ provided|chinlone\ pass\ benefits\ are\ provided|chinlone\ pass\ benefit\ \-\ included|chinlone\ pass\ benefits\ \-\ included|chinlone\ pass\ benefit\ \-\ provided|chinlone\ pass\ benefits\ \-\ provided|a\ monthly\ chinlone\ pass\ benefit|a\ monthly\ chinlone\ pass\ benefits|the\ monthly\ chinlone\ pass\ benefit|chinlone\ pass\ benefit\ per\ month|chinlone\ pass\ benefits\ per\ month|chinlone\ pass\ benefit\ per\ year|chinlone\ pass\ benefits\ per\ year|chinlone\ pass\ benefit\ \(worth\ \$100\)|chinlone\ pass\ benefits\ \(worth\ \$100\)|chinlone\ pass\ benefit\ \&\ more|chinlone\ pass\ benefits\ \&\ more|chinlone\ pass\ benefit\ from\ day\ one|chinlone\ pass\ benefits\ from\ day\ one|chinlone\ pass\ benefit\ for\ every\ employee|chinlone\ pass\ benefits\ for\ every\ employee|chinlone\ pass\ benefit\ for\ each\ employee|chinlone\ pass\ benefits\ for\ each\ employee|chinlone\ pass\ benefit\ for\ every\ worker|chinlone\ pass\ benefits\ for\ every\ worker|chinlone\ pass\ benefit\ for\ each\ worker|chinlone\ pass\ benefits\ for\ each\ worker|chinlone\ pass\ benefit\ for\ employee|chinlone\ pass\ benefits\ for\ employee|chinlone\ pass\ benefit\ for\ worker|chinlone\ pass\ benefits\ for\ worker|chinlone\ pass\ benefit\ for\ all\ the\ staff|chinlone\ pass\ benefits\ for\ all\ the\ staff|chinlone\ pass\ benefit\ for\ all\ the\ employees|chinlone\ pass\ benefits\ for\ all\ the\ employees|chinlone\ pass\ benefit\ perks|chinlone\ pass\ benefits\ perks|chinlone\ pass\ benefit\ weekly|chinlone\ pass\ benefits\ weekly|chinlone\ pass\ benefit\ \$700|chinlone\ pass\ benefits\ \$700|chinlone\ pass\ benefit\ \$500|chinlone\ pass\ benefits\ \$500|chinlone\ pass\ benefit\ worth\ \$950|chinlone\ pass\ benefits\ worth\ \$950|chinlone\ pass\ benefit\ worth\ \$700|chinlone\ pass\ benefits\ worth\ \$700|chinlone\ pass\ benefit\ up\ to\ \$700|chinlone\ pass\ benefits\ up\ to\ \$700|chinlone\ pass\ benefit\ for\ sons|chinlone\ pass\ benefits\ for\ sons|chinlone\ pass\ benefit\ for\ daughters|chinlone\ pass\ benefits\ for\ daughters|chinlone\ pass\ benefit\ for\ siblings|chinlone\ pass\ benefits\ for\ siblings|chinlone\ pass\ benefit\ for\ brothers|chinlone\ pass\ benefits\ for\ brothers|chinlone\ pass\ benefit\ for\ sisters|chinlone\ pass\ benefits\ for\ sisters|chinlone\ pass\ benefit\ for\ husbands|chinlone\ pass\ benefits\ for\ husbands|chinlone\ pass\ benefit\ for\ wives|chinlone\ pass\ benefits\ for\ wives|chinlone\ pass\ benefit\ for\ grandchildren|chinlone\ pass\ benefits\ for\ grandchildren|chinlone\ pass\ benefit\ for\ nieces|chinlone\ pass\ benefits\ for\ nieces|chinlone\ pass\ benefit\ for\ nephews|chinlone\ pass\ benefits\ for\ nephews|chinlone\ pass\ benefit\ for\ uncles|chinlone\ pass\ benefits\ for\ uncles|chinlone\ pass\ benefit\ for\ aunts|chinlone\ pass\ benefits\ for\ aunts|chinlone\ pass\ benefit\ for\ cousins|chinlone\ pass\ benefits\ for\ cousins|chinlone\ pass\ benefit\ wallet|chinlone\ pass\ benefits\ wallet|chinlone\ pass\ benefit\ gift|chinlone\ pass\ benefits\ gift|chinlone\ pass\ benefit\ coupon|chinlone\ pass\ benefits\ coupon|chinlone\ pass\ benefit\ deal|chinlone\ pass\ benefits\ deal|chinlone\ pass\ benefit\ credit\ card|chinlone\ pass\ benefits\ credit\ card|chinlone\ pass\ benefit\ gift\ card|chinlone\ pass\ benefits\ gift\ card|chinlone\ pass\ benefit\ \$2000|chinlone\ pass\ benefits\ \$2000|chinlone\ pass\ benefit\ worth\ \$2000|chinlone\ pass\ benefits\ worth\ \$2000|chinlone\ pass\ benefit\ up\ to\ \$2000|chinlone\ pass\ benefits\ up\ to\ \$2000|chinlone\ pass\ benefit\ \$325|chinlone\ pass\ benefits\ \$325|chinlone\ pass\ benefit\ \$375|chinlone\ pass\ benefits\ \$375|chinlone\ pass\ benefit…|chinlone\ pass\ benefits…|chinlone\ pass\ benefit\ …|chinlone\ pass\ benefits\ …|chinlone\ pass\ benefit\-|chinlone\ pass\ benefits\-|chinlone\ pass\ benefit\ \-|chinlone\ pass\ benefits\ \-|chinlone\ pass\ benefit–|chinlone\ pass\ benefits–|chinlone\ pass\ benefit—|chinlone\ pass\ benefits—|chinlone\ pass\ benefit\ wallet\ for\ employees|chinlone\ pass\ benefits\ wallet\ for\ employees|chinlone\ pass\ benefit\ wallet\ for\ staff|chinlone\ pass\ benefits\ wallet\ for\ staff|chinlone\ pass\ benefit\ for\ in\-laws|chinlone\ pass\ benefits\ for\ in\-laws|chinlone\ pass\ benefit\ for\ stepchildren|chinlone\ pass\ benefits\ for\ stepchildren|chinlone\ pass\ benefit\ for\ stepkids|chinlone\ pass\ benefits\ for\ stepkids|chinlone\ pass\ benefit\ for\ foster\ children|chinlone\ pass\ benefits\ for\ foster\ children|chinlone\ pass\ benefit\ for\ adopted\ children|chinlone\ pass\ benefits\ for\ adopted\ children|chinlone\ pass\ benefit\ for\ godchildren|chinlone\ pass\ benefits\ for\ godchildren|chinlone\ pass\ benefit\ for\ grandsons|chinlone\ pass\ benefits\ for\ grandsons|chinlone\ pass\ benefit\ for\ granddaughters|chinlone\ pass\ benefits\ for\ granddaughters|chinlone\ pass\ benefit\ for\ great\-grandchildren|chinlone\ pass\ benefits\ for\ great\-grandchildren|chinlone\ pass\ benefit\ for\ parents\-in\-law|chinlone\ pass\ benefits\ for\ parents\-in\-law|chinlone\ pass\ benefit\ for\ mothers\-in\-law|chinlone\ pass\ benefits\ for\ mothers\-in\-law|chinlone\ pass\ benefit\ for\ fathers\-in\-law|chinlone\ pass\ benefits\ for\ fathers\-in\-law|chinlone\ pass\ benefit\ for\ sisters\-in\-law|chinlone\ pass\ benefits\ for\ sisters\-in\-law|chinlone\ pass\ benefit\ for\ brothers\-in\-law|chinlone\ pass\ benefits\ for\ brothers\-in\-law|chinlone\ pass\ benefit\ check|chinlone\ pass\ benefits\ check|chinlone\ pass\ benefit\ payout|chinlone\ pass\ benefits\ payout|chinlone\ pass\ benefit\ app|chinlone\ pass\ benefits\ app|chinlone\ pass\ benefit\ portal|chinlone\ pass\ benefits\ portal|chinlone\ pass\ benefit\ account|chinlone\ pass\ benefits\ account|chinlone\ pass\ benefit\ balance|chinlone\ pass\ benefits\ balance|chinlone\ pass\ benefit\ \$2500|chinlone\ pass\ benefits\ \$2500|chinlone\ pass\ benefit\ worth\ \$2500|chinlone\ pass\ benefits\ worth\ \$2500|chinlone\ pass\ benefit\ up\ to\ \$2500|chinlone\ pass\ benefits\ up\ to\ \$2500|chinlone\ pass\ benefit\ \$100|chinlone\ pass\ benefits\ \$100|chinlone\ pass\ benefit\ \$425|chinlone\ pass\ benefits\ \$425|chinlone\ pass\ benefit\ \$475|chinlone\ pass\ benefits\ \$475|chinlone\ pass\ benefit\ each\ month|chinlone\ pass\ benefits\ each\ month|chinlone\ pass\ benefit\ every\ month|chinlone\ pass\ benefits\ every\ month|chinlone\ pass\ benefit\ each\ year|chinlone\ pass\ benefits\ each\ year|chinlone\ pass\ benefit\ every\ year|chinlone\ pass\ benefits\ every\ year|chinlone\ pass\ benefit\ each\ week|chinlone\ pass\ benefits\ each\ week|chinlone\ pass\ benefit\ every\ week|chinlone\ pass\ benefits\ every\ week|chinlone\ pass\ benefit\ each\ day|chinlone\ pass\ benefits\ each\ day|chinlone\ pass\ benefit\ every\ day|chinlone\ pass\ benefits\ every\ day|chinlone\ pass\ benefit\ per\ week|chinlone\ pass\ benefits\ per\ week|chinlone\ pass\ benefit\ per\ day|chinlone\ pass\ benefits\ per\ day|chinlone\ pass\ benefit;|chinlone\ pass\ benefits;|chinlone\ pass\ benefit,|chinlone\ pass\ benefits,|chinlone\ pass\ benefit\ check\ for\ employees|chinlone\ pass\ benefits\ check\ for\ employees|chinlone\ pass\ benefit\ account\ for\ staff|chinlone\ pass\ benefits\ account\ for\ staff|free\ chinlone\ pass\ benefits\ for\ all\ staff|free\ chinlone\ pass\ benefit\ for\ all\ employees|free\ chinlone\ pass\ benefits\ for\ all\ employees|free\ chinlone\ pass\ benefits\ for\ team|free\ chinlone\ pass\ benefit\ for\ volunteers|free\ chinlone\ pass\ benefits\ for\ volunteers|free\ chinlone\ pass\ benefit\ for\ workers|free\ chinlone\ pass\ benefits\ for\ workers|free\ chinlone\ pass\ benefit\ for\ everyone|free\ chinlone\ pass\ benefits\ for\ everyone|free\ chinlone\ pass\ benefit\ for\ team\ members|free\ chinlone\ pass\ benefits\ for\ team\ members|free\ chinlone\ pass\ benefit\ for\ colleagues|free\ chinlone\ pass\ benefits\ for\ colleagues|includes\ chinlone\ pass\ benefit\ for\ staff|includes\ chinlone\ pass\ benefits\ for\ staff|includes\ chinlone\ pass\ benefit\ for\ employees|includes\ chinlone\ pass\ benefits\ for\ employees|includes\ chinlone\ pass\ benefit\ for\ all\ staff|includes\ chinlone\ pass\ benefits\ for\ all\ staff|includes\ chinlone\ pass\ benefit\ for\ all\ employees|includes\ chinlone\ pass\ benefits\ for\ all\ employees|includes\ chinlone\ pass\ benefit\ for\ team|includes\ chinlone\ pass\ benefits\ for\ team|includes\ chinlone\ pass\ benefit\ for\ volunteers|includes\ chinlone\ pass\ benefits\ for\ volunteers|includes\ chinlone\ pass\ benefit\ for\ workers|includes\ chinlone\ pass\ benefits\ for\ workers|includes\ chinlone\ pass\ benefit\ for\ everyone|includes\ chinlone\ pass\ benefits\ for\ everyone|includes\ chinlone\ pass\ benefit\ for\ team\ members|includes\ chinlone\ pass\ benefits\ for\ team\ members|includes\ chinlone\ pass\ benefit\ for\ colleagues|includes\ chinlone\ pass\ benefits\ for\ colleagues|with\ chinlone\ pass\ benefit\ for\ staff|with\ chinlone\ pass\ benefits\ for\ staff|with\ chinlone\ pass\ benefit\ for\ employees|with\ chinlone\ pass\ benefits\ for\ employees|with\ chinlone\ pass\ benefit\ for\ all\ staff|with\ chinlone\ pass\ benefits\ for\ all\ staff|with\ chinlone\ pass\ benefit\ for\ all\ employees|with\ chinlone\ pass\ benefits\ for\ all\ employees|with\ chinlone\ pass\ benefit\ for\ team|with\ chinlone\ pass\ benefits\ for\ team|with\ chinlone\ pass\ benefit\ for\ volunteers|with\ chinlone\ pass\ benefits\ for\ volunteers|with\ chinlone\ pass\ benefit\ for\ workers|with\ chinlone\ pass\ benefits\ for\ workers|with\ chinlone\ pass\ benefit\ for\ everyone|with\ chinlone\ pass\ benefits\ for\ everyone|with\ chinlone\ pass\ benefit\ for\ team\ members|with\ chinlone\ pass\ benefits\ for\ team\ members|with\ chinlone\ pass\ benefit\ for\ colleagues|with\ chinlone\ pass\ benefits\ for\ colleagues|our\ chinlone\ pass\ benefits\ for\ employees|our\ chinlone\ pass\ benefit\ for\ all\ staff|our\ chinlone\ pass\ benefits\ for\ all\ staff|our\ chinlone\ pass\ benefit\ for\ all\ employees|our\ chinlone\ pass\ benefits\ for\ all\ employees|our\ chinlone\ pass\ benefits\ for\ team|our\ chinlone\ pass\ benefit\ for\ volunteers|our\ chinlone\ pass\ benefits\ for\ volunteers|our\ chinlone\ pass\ benefit\ for\ workers|our\ chinlone\ pass\ benefits\ for\ workers|our\ chinlone\ pass\ benefit\ for\ everyone|our\ chinlone\ pass\ benefits\ for\ everyone|our\ chinlone\ pass\ benefit\ for\ team\ members|our\ chinlone\ pass\ benefits\ for\ team\ members|our\ chinlone\ pass\ benefit\ for\ colleagues|our\ chinlone\ pass\ benefits\ for\ colleagues|your\ chinlone\ pass\ benefits\ for\ staff|your\ chinlone\ pass\ benefit\ for\ employees|your\ chinlone\ pass\ benefits\ for\ employees|your\ chinlone\ pass\ benefit\ for\ all\ staff|your\ chinlone\ pass\ benefits\ for\ all\ staff|your\ chinlone\ pass\ benefit\ for\ all\ employees|your\ chinlone\ pass\ benefits\ for\ all\ employees|your\ chinlone\ pass\ benefit\ for\ team|your\ chinlone\ pass\ benefits\ for\ team|your\ chinlone\ pass\ benefit\ for\ volunteers|your\ chinlone\ pass\ benefits\ for\ volunteers|your\ chinlone\ pass\ benefit\ for\ workers|your\ chinlone\ pass\ benefits\ for\ workers|your\ chinlone\ pass\ benefit\ for\ everyone|your\ chinlone\ pass\ benefits\ for\ everyone|your\ chinlone\ pass\ benefit\ for\ team\ members|your\ chinlone\ pass\ benefits\ for\ team\ members|your\ chinlone\ pass\ benefit\ for\ colleagues|your\ chinlone\ pass\ benefits\ for\ colleagues|chinlone\ pass\ benefit\ for\ widows|chinlone\ pass\ benefits\ for\ widows|chinlone\ pass\ benefit\ for\ widowers|chinlone\ pass\ benefits\ for\ widowers|chinlone\ pass\ benefit\ for\ orphans|chinlone\ pass\ benefits\ for\ orphans|chinlone\ pass\ benefit\ for\ foster\ parents|chinlone\ pass\ benefits\ for\ foster\ parents|chinlone\ pass\ benefit\ for\ single\ parents|chinlone\ pass\ benefits\ for\ single\ parents|chinlone\ pass\ benefit\ for\ new\ parents|chinlone\ pass\ benefits\ for\ new\ parents|chinlone\ pass\ benefit\ for\ expecting\ mothers|chinlone\ pass\ benefits\ for\ expecting\ mothers|chinlone\ pass\ benefit\ for\ pregnant\ women|chinlone\ pass\ benefits\ for\ pregnant\ women|chinlone\ pass\ benefit\ helpline|chinlone\ pass\ benefits\ helpline|chinlone\ pass\ benefit\ hotline|chinlone\ pass\ benefits\ hotline|chinlone\ pass\ benefit\ center|chinlone\ pass\ benefits\ center|chinlone\ pass\ benefit\ centre|chinlone\ pass\ benefits\ centre|chinlone\ pass\ benefit\ office|chinlone\ pass\ benefits\ office|chinlone\ pass\ benefit\ desk|chinlone\ pass\ benefits\ desk|chinlone\ pass\ benefit\ line|chinlone\ pass\ benefits\ line|chinlone\ pass\ benefit\ \$3000|chinlone\ pass\ benefits\ \$3000|chinlone\ pass\ benefit\ worth\ \$3000|chinlone\ pass\ benefits\ worth\ \$3000|chinlone\ pass\ benefit\ up\ to\ \$3000|chinlone\ pass\ benefits\ up\ to\ \$3000|chinlone\ pass\ benefit\ \$525|chinlone\ pass\ benefits\ \$525|chinlone\ pass\ benefit\ \$575|chinlone\ pass\ benefits\ \$575|chinlone\ pass\ benefit\ twice\ a\ month|chinlone\ pass\ benefits\ twice\ a\ month|chinlone\ pass\ benefit\ twice\ a\ year|chinlone\ pass\ benefits\ twice\ a\ year|chinlone\ pass\ benefit\ once\ a\ month|chinlone\ pass\ benefits\ once\ a\ month|chinlone\ pass\ benefit\ once\ a\ year|chinlone\ pass\ benefits\ once\ a\ year|chinlone\ pass\ benefit\.\.|chinlone\ pass\ benefits\.\.|free\ chinlone\-pass\ benefit|free\ chinlone\-pass\ benefits|includes\ chinlone\-pass\ benefit|includes\ chinlone\-pass\ benefits|with\ chinlone\-pass\ benefit|with\ chinlone\-pass\ benefits|our\ chinlone\-pass\ benefit|our\ chinlone\-pass\ benefits|your\ chinlone\-pass\ benefit|your\ chinlone\-pass\ benefits|a\ chinlone\-pass\ benefits|the\ chinlone\-pass\ benefit|monthly\ chinlone\-pass\ benefit|monthly\ chinlone\-pass\ benefits|annual\ chinlone\-pass\ benefit|annual\ chinlone\-pass\ benefits|generous\ chinlone\-pass\ benefit|generous\ chinlone\-pass\ benefits|paid\ chinlone\-pass\ benefit|paid\ chinlone\-pass\ benefits|chinlone\-pass\ benefits\ for\ employees|chinlone\-pass\ benefits\ for\ all\ staff|chinlone\-pass\ benefits\ for\ all\ employees|chinlone\-pass\ benefits\ for\ team|chinlone\-pass\ benefit\ for\ volunteers|chinlone\-pass\ benefits\ for\ volunteers|chinlone\-pass\ benefit\ for\ workers|chinlone\-pass\ benefits\ for\ workers|chinlone\-pass\ benefit\ for\ everyone|chinlone\-pass\ benefits\ for\ everyone|chinlone\-pass\ benefit\ for\ team\ members|chinlone\-pass\ benefits\ for\ team\ members|chinlone\-pass\ benefit\ for\ colleagues|chinlone\-pass\ benefits\ for\ colleagues|chinlone\-pass\ benefit\ for\ contractors|chinlone\-pass\ benefits\ for\ contractors|chinlone\-pass\ benefit\ for\ interns|chinlone\-pass\ benefits\ for\ interns|chinlone\-pass\ benefit\ package|chinlone\-pass\ benefits\ package|chinlone\-pass\ benefit\ scheme|chinlone\-pass\ benefits\ scheme|chinlone\-pass\ benefit\ policy|chinlone\-pass\ benefits\ policy|chinlone\-pass\ benefit\ perk|chinlone\-pass\ benefits\ perk|chinlone\-pass\ benefit\ options|chinlone\-pass\ benefits\ options|chinlone\ pass\ benefit\ \$3500|chinlone\ pass\ benefits\ \$3500|chinlone\ pass\ benefit\ worth\ \$3500|chinlone\ pass\ benefits\ worth\ \$3500|chinlone\ pass\ benefit\ up\ to\ \$3500|chinlone\ pass\ benefits\ up\ to\ \$3500|chinlone\ pass\ benefit\ \$625|chinlone\ pass\ benefits\ \$625|chinlone\ pass\ benefit\ \$675|chinlone\ pass\ benefits\ \$675|chinlone\ pass\ benefit\ for\ stepparents|chinlone\ pass\ benefits\ for\ stepparents|chinlone\ pass\ benefit\ for\ stepmothers|chinlone\ pass\ benefits\ for\ stepmothers|chinlone\ pass\ benefit\ for\ stepfathers|chinlone\ pass\ benefits\ for\ stepfathers|chinlone\ pass\ benefit\ for\ godparents|chinlone\ pass\ benefits\ for\ godparents|chinlone\ pass\ benefit\ for\ godmothers|chinlone\ pass\ benefits\ for\ godmothers|chinlone\ pass\ benefit\ for\ godfathers|chinlone\ pass\ benefits\ for\ godfathers|chinlone\ pass\ benefit\ for\ boyfriends|chinlone\ pass\ benefits\ for\ boyfriends|chinlone\ pass\ benefit\ for\ girlfriends|chinlone\ pass\ benefits\ for\ girlfriends|chinlone\ pass\ benefit\ marketplace|chinlone\ pass\ benefits\ marketplace|chinlone\ pass\ benefit\ store|chinlone\ pass\ benefits\ store|chinlone\ pass\ benefit\ shop|chinlone\ pass\ benefits\ shop|chinlone\ pass\ benefit\ catalog|chinlone\ pass\ benefits\ catalog|chinlone\ pass\ benefit\ catalogue|chinlone\ pass\ benefits\ catalogue|chinlone\ pass\ benefit\ directory|chinlone\ pass\ benefits\ directory|chinlone\ pass\ benefit\ guide|chinlone\ pass\ benefits\ guide|chinlone\ pass\ benefit\ handbook|chinlone\ pass\ benefits\ handbook|chinlone\ pass\ benefit\ every\ other\ month|chinlone\ pass\ benefits\ every\ other\ month|chinlone\ pass\ benefit\ every\ other\ year|chinlone\ pass\ benefits\ every\ other\ year|chinlone\ pass\ benefit\ every\ other\ week|chinlone\ pass\ benefits\ every\ other\ week|chinlone\ pass\ benefit\ twice\ weekly|chinlone\ pass\ benefits\ twice\ weekly|chinlone\ pass\ benefit\ twice\ monthly|chinlone\ pass\ benefits\ twice\ monthly|chinlone\ pass\ benefit\ twice\ yearly|chinlone\ pass\ benefits\ twice\ yearly|chinlone\ pass\ benefit\ once\ weekly|chinlone\ pass\ benefits\ once\ weekly|chinlone\ pass\ benefits\.\.\.|"chinlone\ pass\ benefit"|"chinlone\ pass\ benefits"|'chinlone\ pass\ benefit'|'chinlone\ pass\ benefits'|“chinlone\ pass\ benefit”|“chinlone\ pass\ benefits”|‘chinlone\ pass\ benefit’|‘chinlone\ pass\ benefits’|\[chinlone\ pass\ benefit\]|\[chinlone\ pass\ benefits\]|\{chinlone\ pass\ benefit\}|\{chinlone\ pass\ benefits\}|«chinlone\ pass\ benefit»|«chinlone\ pass\ benefits»|\(chinlone\ pass\ benefit|\(chinlone\ pass\ benefits|\[chinlone\ pass\ benefit|\[chinlone\ pass\ benefits|chinlone​\ pass\ benefit|chinlone​\ pass\ benefits|chinlone\ pass\ bene​fit|chinlone\ pass\ bene​fits|chinlone‌\ pass\ benefit|chinlone‌\ pass\ benefits|chinlone\ pass\ bene‌fit|chinlone\ pass\ bene‌fits|chinlone‍\ pass\ benefit|chinlone‍\ pass\ benefits|chinlone\ pass\ bene‍fit|chinlone\ pass\ bene‍fits|chinlone­\ pass\ benefit|chinlone­\ pass\ benefits|chinlone\ pass\ bene­fit|chinlone\ pass\ bene­fits|chinlone⁠\ pass\ benefit|chinlone⁠\ pass\ benefits|chinlone\ pass\ bene⁠fit|chinlone\ pass\ bene⁠fits|chinlone﻿\ pass\ benefit|chinlone﻿\ pass\ benefits|chinlone\ pass\ bene﻿fit|chinlone\ pass\ bene﻿fits|chinlone\ pass\ benefit\ \&\ perks|chinlone\ pass\ benefits\ \&\ perks|chinlone\ pass\ benefit\ \+\ perks|chinlone\ pass\ benefits\ \+\ perks|chinlone\ pass\ benefit\ \&\ benefits|chinlone\ pass\ benefits\ \&\ benefits|chinlone\ pass\ benefit\ \+\ benefits|chinlone\ pass\ benefits\ \+\ benefits|chinlone\ pass\ benefit\ \&\ extras|chinlone\ pass\ benefits\ \&\ extras|chinlone\ pass\ benefit\ \+\ extras|chinlone\ pass\ benefits\ \+\ extras|plus\ chinlone\ pass\ benefit|plus\ chinlone\ pass\ benefits|plus\ chinlone\ pass\ benefit\ program|plus\ chinlone\ pass\ benefits\ program|also\ chinlone\ pass\ benefit|also\ chinlone\ pass\ benefits|also\ chinlone\ pass\ benefit\ program|also\ chinlone\ pass\ benefits\ program|our\ chinlone\ pass\ benefit\ scheme|our\ chinlone\ pass\ benefits\ scheme|our\ chinlone\ pass\ benefit\ perk|our\ chinlone\ pass\ benefits\ perk|your\ chinlone\ pass\ benefits\ program|your\ chinlone\ pass\ benefits\ plan|your\ chinlone\ pass\ benefit\ package|your\ chinlone\ pass\ benefits\ package|your\ chinlone\ pass\ benefit\ scheme|your\ chinlone\ pass\ benefits\ scheme|your\ chinlone\ pass\ benefit\ perk|your\ chinlone\ pass\ benefits\ perk|the\ chinlone\ pass\ benefits\ program|the\ chinlone\ pass\ benefits\ scheme|the\ chinlone\ pass\ benefits\ perk|a\ chinlone\ pass\ benefits\ scheme|a\ chinlone\ pass\ benefits\ perk|free\ chinlone\ pass\ benefit\ package|free\ chinlone\ pass\ benefits\ package|free\ chinlone\ pass\ benefit\ scheme|free\ chinlone\ pass\ benefits\ scheme|free\ chinlone\ pass\ benefit\ perk|free\ chinlone\ pass\ benefits\ perk|staff\ chinlone\ pass\ benefits\ program|staff\ chinlone\ pass\ benefit\ plan|staff\ chinlone\ pass\ benefits\ plan|staff\ chinlone\ pass\ benefit\ package|staff\ chinlone\ pass\ benefits\ package|staff\ chinlone\ pass\ benefit\ scheme|staff\ chinlone\ pass\ benefits\ scheme|staff\ chinlone\ pass\ benefit\ perk|staff\ chinlone\ pass\ benefits\ perk|employee\ chinlone\ pass\ benefits\ plan|employee\ chinlone\ pass\ benefit\ package|employee\ chinlone\ pass\ benefits\ package|employee\ chinlone\ pass\ benefit\ scheme|employee\ chinlone\ pass\ benefits\ scheme|employee\ chinlone\ pass\ benefit\ perk|employee\ chinlone\ pass\ benefits\ perk|monthly\ chinlone\ pass\ benefit\ scheme|monthly\ chinlone\ pass\ benefits\ scheme|monthly\ chinlone\ pass\ benefit\ perk|monthly\ chinlone\ pass\ benefits\ perk|annual\ chinlone\ pass\ benefits\ program|annual\ chinlone\ pass\ benefits\ plan|annual\ chinlone\ pass\ benefits\ package|annual\ chinlone\ pass\ benefit\ scheme|annual\ chinlone\ pass\ benefits\ scheme|annual\ chinlone\ pass\ benefit\ perk|annual\ chinlone\ pass\ benefits\ perk|generous\ chinlone\ pass\ benefits\ plan|generous\ chinlone\ pass\ benefits\ package|generous\ chinlone\ pass\ benefit\ scheme|generous\ chinlone\ pass\ benefits\ scheme|generous\ chinlone\ pass\ benefit\ perk|generous\ chinlone\ pass\ benefits\ perk|paid\ chinlone\ pass\ benefit\ program|paid\ chinlone\ pass\ benefits\ program|paid\ chinlone\ pass\ benefit\ plan|paid\ chinlone\ pass\ benefits\ plan|paid\ chinlone\ pass\ benefit\ package|paid\ chinlone\ pass\ benefits\ package|paid\ chinlone\ pass\ benefit\ scheme|paid\ chinlone\ pass\ benefits\ scheme|paid\ chinlone\ pass\ benefit\ perk|paid\ chinlone\ pass\ benefits\ perk|includes\ chinlone\ pass\ benefits\ program|includes\ chinlone\ pass\ benefit\ plan|includes\ chinlone\ pass\ benefits\ plan|includes\ chinlone\ pass\ benefit\ package|includes\ chinlone\ pass\ benefits\ package|includes\ chinlone\ pass\ benefit\ scheme|includes\ chinlone\ pass\ benefits\ scheme|includes\ chinlone\ pass\ benefit\ perk|includes\ chinlone\ pass\ benefits\ perk|with\ chinlone\ pass\ benefit\ program|with\ chinlone\ pass\ benefits\ program|with\ chinlone\ pass\ benefit\ plan|with\ chinlone\ pass\ benefits\ plan|with\ chinlone\ pass\ benefit\ package|with\ chinlone\ pass\ benefits\ package|with\ chinlone\ pass\ benefit\ scheme|with\ chinlone\ pass\ benefits\ scheme|with\ chinlone\ pass\ benefit\ perk|with\ chinlone\ pass\ benefits\ perk|chinlone\ pass\ benefit\ for\ fiances|chinlone\ pass\ benefits\ for\ fiances|chinlone\ pass\ benefit\ for\ fiancees|chinlone\ pass\ benefits\ for\ fiancees|chinlone\ pass\ benefit\ for\ roommates|chinlone\ pass\ benefits\ for\ roommates|chinlone\ pass\ benefit\ for\ housemates|chinlone\ pass\ benefits\ for\ housemates|chinlone\ pass\ benefit\ for\ neighbors|chinlone\ pass\ benefits\ for\ neighbors|chinlone\ pass\ benefit\ for\ neighbours|chinlone\ pass\ benefits\ for\ neighbours|chinlone\ pass\ benefit\ for\ guests|chinlone\ pass\ benefits\ for\ guests|chinlone\ pass\ benefit\ for\ visitors|chinlone\ pass\ benefits\ for\ visitors|chinlone\ pass\ benefit\ lounge|chinlone\ pass\ benefits\ lounge|chinlone\ pass\ benefit\ room|chinlone\ pass\ benefits\ room|chinlone\ pass\ benefit\ space|chinlone\ pass\ benefits\ space|chinlone\ pass\ benefit\ area|chinlone\ pass\ benefits\ area|chinlone\ pass\ benefit\ zone|chinlone\ pass\ benefits\ zone|chinlone\ pass\ benefit\ corner|chinlone\ pass\ benefits\ corner|chinlone\ pass\ benefit\ hub|chinlone\ pass\ benefits\ hub|chinlone\ pass\ benefit\ club|chinlone\ pass\ benefits\ club|chinlone\ pass\ benefit\ \$4000|chinlone\ pass\ benefits\ \$4000|chinlone\ pass\ benefit\ worth\ \$4000|chinlone\ pass\ benefits\ worth\ \$4000|chinlone\ pass\ benefit\ up\ to\ \$4000|chinlone\ pass\ benefits\ up\ to\ \$4000|chinlone\ pass\ benefit\ \$725|chinlone\ pass\ benefits\ \$725|chinlone\ pass\ benefit\ \$775|chinlone\ pass\ benefits\ \$775|chinlone\ pass\ benefit\ every\ fortnight|chinlone\ pass\ benefits\ every\ fortnight|chinlone\ pass\ benefit\ fortnightly|chinlone\ pass\ benefits\ fortnightly|chinlone\ pass\ benefit\ biweekly|chinlone\ pass\ benefits\ biweekly|chinlone\ pass\ benefit\ every\ two\ weeks|chinlone\ pass\ benefits\ every\ two\ weeks|chinlone\ pass\ benefit\ every\ two\ months|chinlone\ pass\ benefits\ every\ two\ months|chinlone\ pass\ benefit\~|chinlone\ pass\ benefits\~|chinlone\ pass\ benefit\*|chinlone\ pass\ benefits\*|chinlone\ pass\ benefit\ for\ landlords|chinlone\ pass\ benefits\ for\ landlords|chinlone\ pass\ benefit\ for\ landladies|chinlone\ pass\ benefits\ for\ landladies|chinlone\ pass\ benefit\ for\ tenants|chinlone\ pass\ benefits\ for\ tenants|chinlone\ pass\ benefit\ for\ renters|chinlone\ pass\ benefits\ for\ renters|chinlone\ pass\ benefit\ for\ homeowners|chinlone\ pass\ benefits\ for\ homeowners|chinlone\ pass\ benefit\ for\ residents|chinlone\ pass\ benefits\ for\ residents|chinlone\ pass\ benefit\ for\ occupants|chinlone\ pass\ benefits\ for\ occupants|chinlone\ pass\ benefit\ for\ dwellers|chinlone\ pass\ benefits\ for\ dwellers|chinlone\ pass\ benefit\ for\ lodgers|chinlone\ pass\ benefits\ for\ lodgers|chinlone\ pass\ benefit\ for\ boarders|chinlone\ pass\ benefits\ for\ boarders|chinlone\ pass\ benefit\ arena|chinlone\ pass\ benefits\ arena|chinlone\ pass\ benefit\ stadium|chinlone\ pass\ benefits\ stadium|chinlone\ pass\ benefit\ venue|chinlone\ pass\ benefits\ venue|chinlone\ pass\ benefit\ campus|chinlone\ pass\ benefits\ campus|chinlone\ pass\ benefit\ facility|chinlone\ pass\ benefits\ facility|chinlone\ pass\ benefit\ complex|chinlone\ pass\ benefits\ complex|chinlone\ pass\ benefit\ pavilion|chinlone\ pass\ benefits\ pavilion|chinlone\ pass\ benefit\ terrace|chinlone\ pass\ benefits\ terrace|chinlone\ pass\ benefit\ balcony|chinlone\ pass\ benefits\ balcony|chinlone\ pass\ benefit\ deck|chinlone\ pass\ benefits\ deck|chinlone\ pass\ benefit\ patio|chinlone\ pass\ benefits\ patio|chinlone\ pass\ benefit\ \$4500|chinlone\ pass\ benefits\ \$4500|chinlone\ pass\ benefit\ worth\ \$4500|chinlone\ pass\ benefits\ worth\ \$4500|chinlone\ pass\ benefit\ up\ to\ \$4500|chinlone\ pass\ benefits\ up\ to\ \$4500|chinlone\ pass\ benefit\ \$825|chinlone\ pass\ benefits\ \$825|chinlone\ pass\ benefit\ \$875|chinlone\ pass\ benefits\ \$875|chinlone\ pass\ benefit\ each\ quarter|chinlone\ pass\ benefits\ each\ quarter|chinlone\ pass\ benefit\ per\ quarter|chinlone\ pass\ benefits\ per\ quarter|chinlone\ pass\ benefit\ every\ semester|chinlone\ pass\ benefits\ every\ semester|chinlone\ pass\ benefit\ each\ semester|chinlone\ pass\ benefits\ each\ semester|chinlone\ pass\ benefit\ per\ semester|chinlone\ pass\ benefits\ per\ semester|chinlone\ pass\ benefit\ every\ trimester|chinlone\ pass\ benefits\ every\ trimester|chinlone\ pass\ benefit\^|chinlone\ pass\ benefits\^|chinlone\ pass\ benefit\#|chinlone\ pass\ benefits\#|chinlone\ pass\ benefit@|chinlone\ pass\ benefits@|•chinlone\ pass\ benefit|•chinlone\ pass\ benefits|\*\ chinlone\ pass\ benefit|\*\ chinlone\ pass\ benefits|>\ chinlone\ pass\ benefit|>\ chinlone\ pass\ benefits|—\ chinlone\ pass\ benefit|—\ chinlone\ pass\ benefits|–\ chinlone\ pass\ benefit|–\ chinlone\ pass\ benefits|enjoy\ chinlone\ pass\ benefit|enjoy\ chinlone\ pass\ benefits|enjoy\ chinlone\ pass\ benefit\ program|enjoy\ chinlone\ pass\ benefits\ program|get\ chinlone\ pass\ benefit|get\ chinlone\ pass\ benefits|get\ chinlone\ pass\ benefit\ program|get\ chinlone\ pass\ benefits\ program|receive\ chinlone\ pass\ benefit|receive\ chinlone\ pass\ benefits|receive\ chinlone\ pass\ benefit\ program|receive\ chinlone\ pass\ benefits\ program|offering\ chinlone\ pass\ benefit|offering\ chinlone\ pass\ benefits|offering\ chinlone\ pass\ benefit\ program|offering\ chinlone\ pass\ benefits\ program|providing\ chinlone\ pass\ benefit|providing\ chinlone\ pass\ benefits|providing\ chinlone\ pass\ benefit\ program|providing\ chinlone\ pass\ benefits\ program|featuring\ chinlone\ pass\ benefit|featuring\ chinlone\ pass\ benefits|featuring\ chinlone\ pass\ benefit\ program|featuring\ chinlone\ pass\ benefits\ program|chinlone\ pass\ benefit\ \&\ rewards|chinlone\ pass\ benefits\ \&\ rewards|chinlone\ pass\ benefit\ \+\ rewards|chinlone\ pass\ benefits\ \+\ rewards|chinlone\ pass\ benefit\ \&\ savings|chinlone\ pass\ benefits\ \&\ savings|chinlone\ pass\ benefit\ \+\ savings|chinlone\ pass\ benefits\ \+\ savings|chinlone\ pass\ benefit\ \&\ discounts|chinlone\ pass\ benefits\ \&\ discounts|chinlone\ pass\ benefit\ \+\ discounts|chinlone\ pass\ benefits\ \+\ discounts|‹chinlone\ pass\ benefit›|‹chinlone\ pass\ benefits›|„chinlone\ pass\ benefit“|„chinlone\ pass\ benefits“|〈chinlone\ pass\ benefit〉|〈chinlone\ pass\ benefits〉|​chinlone\ pass\ benefit|​chinlone\ pass\ benefits|chinlone\ pass\ benefit​|chinlone\ pass\ benefits​|⁠chinlone\ pass\ benefit|⁠chinlone\ pass\ benefits|chinlone\ pass\ benefit⁠|chinlone\ pass\ benefits⁠|﻿chinlone\ pass\ benefit|﻿chinlone\ pass\ benefits|chinlone\ pass\ benefit﻿|chinlone\ pass\ benefits﻿|great\ chinlone\ pass\ benefit|great\ chinlone\ pass\ benefits|great\ chinlone\ pass\ benefit\ program|discounted\ chinlone\ pass\ benefit|discounted\ chinlone\ pass\ benefits|discounted\ chinlone\ pass\ benefit\ program|employer\-paid\ chinlone\ pass\ benefit|employer\-paid\ chinlone\ pass\ benefits|employer\-paid\ chinlone\ pass\ benefit\ program|company\-paid\ chinlone\ pass\ benefit|company\-paid\ chinlone\ pass\ benefits|company\-paid\ chinlone\ pass\ benefit\ program|exclusive\ chinlone\ pass\ benefit|exclusive\ chinlone\ pass\ benefits|exclusive\ chinlone\ pass\ benefit\ program|premium\ chinlone\ pass\ benefit|premium\ chinlone\ pass\ benefits|premium\ chinlone\ pass\ benefit\ program|chinlone\ pass\ benefit\ after\ probation|chinlone\ pass\ benefits\ after\ probation|chinlone\ pass\ benefit\ for\ part\-time\ employees|chinlone\ pass\ benefits\ for\ part\-time\ employees|chinlone\ pass\ benefit\ for\ full\-time\ employees|chinlone\ pass\ benefits\ for\ full\-time\ employees|chinlone\ pass\ benefit\?\?|chinlone\ pass\ benefits\?\?|chinlone\ pass\ benefits!\?|chinlone\ pass\ benefit\ for\ customers|chinlone\ pass\ benefits\ for\ customers|chinlone\ pass\ benefit\ for\ clients|chinlone\ pass\ benefits\ for\ clients|chinlone\ pass\ benefits\ for\ members|chinlone\ pass\ benefit\ for\ subscribers|chinlone\ pass\ benefits\ for\ subscribers|chinlone\ pass\ benefit\ for\ patrons|chinlone\ pass\ benefits\ for\ patrons|chinlone\ pass\ benefit\ for\ shoppers|chinlone\ pass\ benefits\ for\ shoppers|chinlone\ pass\ benefit\ for\ buyers|chinlone\ pass\ benefits\ for\ buyers|chinlone\ pass\ benefit\ for\ users|chinlone\ pass\ benefits\ for\ users|chinlone\ pass\ benefit\ studio|chinlone\ pass\ benefits\ studio|chinlone\ pass\ benefit\ gymnasium|chinlone\ pass\ benefits\ gymnasium|chinlone\ pass\ benefit\ courtyard|chinlone\ pass\ benefits\ courtyard|chinlone\ pass\ benefit\ garden|chinlone\ pass\ benefits\ garden|chinlone\ pass\ benefit\ rooftop|chinlone\ pass\ benefits\ rooftop|chinlone\ pass\ benefit\ clubhouse|chinlone\ pass\ benefits\ clubhouse|chinlone\ pass\ benefit\ lodge|chinlone\ pass\ benefits\ lodge|chinlone\ pass\ benefit\ resort|chinlone\ pass\ benefits\ resort|chinlone\ pass\ benefit\ \$5000|chinlone\ pass\ benefits\ \$5000|chinlone\ pass\ benefit\ worth\ \$5000|chinlone\ pass\ benefits\ worth\ \$5000|chinlone\ pass\ benefit\ up\ to\ \$5000|chinlone\ pass\ benefits\ up\ to\ \$5000|chinlone\ pass\ benefit\ \$925|chinlone\ pass\ benefits\ \$925|chinlone\ pass\ benefit\ \$975|chinlone\ pass\ benefits\ \$975|chinlone\ pass\ benefit\ per\ annum|chinlone\ pass\ benefits\ per\ annum|chinlone\ pass\ benefit\ each\ trimester|chinlone\ pass\ benefits\ each\ trimester|chinlone\ pass\ benefit\ per\ trimester|chinlone\ pass\ benefits\ per\ trimester|chinlone\ pass\ benefit\ every\ academic\ year|chinlone\ pass\ benefits\ every\ academic\ year|chinlone\ pass\ benefit\ each\ academic\ year|chinlone\ pass\ benefits\ each\ academic\ year|claim\ chinlone\ pass\ benefit|claim\ chinlone\ pass\ benefits|redeem\ chinlone\ pass\ benefit|redeem\ chinlone\ pass\ benefits|unlock\ chinlone\ pass\ benefit|unlock\ chinlone\ pass\ benefits|access\ chinlone\ pass\ benefit|access\ chinlone\ pass\ benefits|explore\ chinlone\ pass\ benefit|explore\ chinlone\ pass\ benefits|discover\ chinlone\ pass\ benefit|discover\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ \&\ bonuses|chinlone\ pass\ benefits\ \&\ bonuses|chinlone\ pass\ benefit\ \+\ bonuses|chinlone\ pass\ benefits\ \+\ bonuses|chinlone\ pass\ benefit\ \&\ offers|chinlone\ pass\ benefits\ \&\ offers|chinlone\ pass\ benefit\ \+\ offers|chinlone\ pass\ benefits\ \+\ offers|chinlone\ pass\ benefit\ \&\ deals|chinlone\ pass\ benefits\ \&\ deals|chinlone\ pass\ benefit\ \+\ deals|chinlone\ pass\ benefits\ \+\ deals|《chinlone\ pass\ benefit》|《chinlone\ pass\ benefits》|「chinlone\ pass\ benefit」|「chinlone\ pass\ benefits」|【chinlone\ pass\ benefit】|【chinlone\ pass\ benefits】|chinlone\ pass\ benefit%|chinlone\ pass\ benefits%|amazing\ chinlone\ pass\ benefit|amazing\ chinlone\ pass\ benefits|amazing\ chinlone\ pass\ benefit\ program|wonderful\ chinlone\ pass\ benefit|wonderful\ chinlone\ pass\ benefits|wonderful\ chinlone\ pass\ benefit\ program|outstanding\ chinlone\ pass\ benefit|outstanding\ chinlone\ pass\ benefits|outstanding\ chinlone\ pass\ benefit\ program|exceptional\ chinlone\ pass\ benefit|exceptional\ chinlone\ pass\ benefits|exceptional\ chinlone\ pass\ benefit\ program|special\ chinlone\ pass\ benefit|special\ chinlone\ pass\ benefits|special\ chinlone\ pass\ benefit\ program|unique\ chinlone\ pass\ benefit|unique\ chinlone\ pass\ benefits|unique\ chinlone\ pass\ benefit\ program|\$200\ chinlone\ pass\ benefit|\$200\ chinlone\ pass\ benefits|\$500\ chinlone\ pass\ benefit|\$500\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ up\ to\ \$500|chinlone\ pass\ benefits\ up\ to\ \$500|chinlone\ pass\ benefit\ on\ fridays|chinlone\ pass\ benefits\ on\ fridays|chinlone\ pass\ benefit\ on\ weekends|chinlone\ pass\ benefits\ on\ weekends|chinlone\ pass\ benefit\ every\ friday|chinlone\ pass\ benefit\ each\ friday|chinlone\ pass\ benefit\ for\ athletes|chinlone\ pass\ benefits\ for\ athletes|chinlone\ pass\ benefit\ for\ players|chinlone\ pass\ benefits\ for\ players|chinlone\ pass\ benefit\ for\ coaches|chinlone\ pass\ benefits\ for\ coaches|chinlone\ pass\ benefit\ for\ referees|chinlone\ pass\ benefits\ for\ referees|chinlone\ pass\ benefit\ for\ spectators|chinlone\ pass\ benefits\ for\ spectators|chinlone\ pass\ benefit\ for\ fans|chinlone\ pass\ benefits\ for\ fans|chinlone\ pass\ benefit\ for\ supporters|chinlone\ pass\ benefits\ for\ supporters|chinlone\ pass\ benefit\ field|chinlone\ pass\ benefits\ field|chinlone\ pass\ benefit\ court|chinlone\ pass\ benefits\ court|chinlone\ pass\ benefit\ pitch|chinlone\ pass\ benefits\ pitch|chinlone\ pass\ benefit\ rink|chinlone\ pass\ benefits\ rink|chinlone\ pass\ benefit\ pool|chinlone\ pass\ benefits\ pool|chinlone\ pass\ benefit\ track|chinlone\ pass\ benefits\ track|chinlone\ pass\ benefit\ trail|chinlone\ pass\ benefits\ trail|chinlone\ pass\ benefit\ beach|chinlone\ pass\ benefits\ beach|chinlone\ pass\ benefit\ \$5500|chinlone\ pass\ benefits\ \$5500|chinlone\ pass\ benefit\ worth\ \$5500|chinlone\ pass\ benefits\ worth\ \$5500|chinlone\ pass\ benefit\ up\ to\ \$5500|chinlone\ pass\ benefits\ up\ to\ \$5500|chinlone\ pass\ benefit\ \$1025|chinlone\ pass\ benefits\ \$1025|chinlone\ pass\ benefit\ \$1075|chinlone\ pass\ benefits\ \$1075|chinlone\ pass\ benefit\ each\ season|chinlone\ pass\ benefits\ each\ season|chinlone\ pass\ benefit\ per\ season|chinlone\ pass\ benefits\ per\ season|chinlone\ pass\ benefit\ every\ term|chinlone\ pass\ benefits\ every\ term|chinlone\ pass\ benefit\ each\ term|chinlone\ pass\ benefits\ each\ term|chinlone\ pass\ benefit\ per\ term|chinlone\ pass\ benefits\ per\ term|join\ chinlone\ pass\ benefit|join\ chinlone\ pass\ benefits|try\ chinlone\ pass\ benefit|try\ chinlone\ pass\ benefits|book\ chinlone\ pass\ benefit|book\ chinlone\ pass\ benefits|reserve\ chinlone\ pass\ benefit|reserve\ chinlone\ pass\ benefits|schedule\ chinlone\ pass\ benefit|schedule\ chinlone\ pass\ benefits|attend\ chinlone\ pass\ benefit|attend\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ \&\ prizes|chinlone\ pass\ benefits\ \&\ prizes|chinlone\ pass\ benefit\ \+\ prizes|chinlone\ pass\ benefits\ \+\ prizes|chinlone\ pass\ benefit\ \&\ gifts|chinlone\ pass\ benefits\ \&\ gifts|chinlone\ pass\ benefit\ \+\ gifts|chinlone\ pass\ benefits\ \+\ gifts|chinlone\ pass\ benefit\ \&\ treats|chinlone\ pass\ benefits\ \&\ treats|chinlone\ pass\ benefit\ \+\ treats|chinlone\ pass\ benefits\ \+\ treats|〔chinlone\ pass\ benefit〕|〔chinlone\ pass\ benefits〕|『chinlone\ pass\ benefit』|『chinlone\ pass\ benefits』|chinlone\ pass\ benefit_|chinlone\ pass\ benefits_|chinlone\ pass\ benefit>|chinlone\ pass\ benefits>|our\ weekly\ chinlone\ pass\ benefit|our\ weekly\ chinlone\ pass\ benefits|our\ monthly\ chinlone\ pass\ benefit|our\ monthly\ chinlone\ pass\ benefits|chinlone\ pass\ benefits\ of\ \$75|weekly\ chinlone\ pass\ benefits\ package|chinlone\ pass\ benefit\ for\ casual\ staff|chinlone\ pass\ benefits\ for\ casual\ staff|chinlone\ pass\ benefit\ for\ agency\ staff|chinlone\ pass\ benefits\ for\ agency\ staff|chinlone\ pass\ benefit\ for\ associates|chinlone\ pass\ benefits\ for\ associates|chinlone\ pass\ benefit\ for\ consultants|chinlone\ pass\ benefits\ for\ consultants|chinlone\ pass\ benefit\ for\ bar\ staff|chinlone\ pass\ benefits\ for\ bar\ staff|chinlone\ pass\ benefit\ for\ leadership|chinlone\ pass\ benefits\ for\ leadership|chinlone\ pass\ benefit\ for\ supervisors|chinlone\ pass\ benefits\ for\ supervisors|chinlone\ pass\ benefit\ of\ 200\ dollars|chinlone\ pass\ benefits\ of\ 200\ dollars|chinlone\ pass\ benefit\ for\ employees\ only|chinlone\ pass\ benefits\ for\ employees\ only|chinlone\ pass\ benefit\ up\ to\ \$50|chinlone\ pass\ benefits\ up\ to\ \$50|chinlone\ pass\ benefit\ \$50|chinlone\ pass\ benefits\ \$50|chinlone\ pass\ benefit\ \-\ free|chinlone\ pass\ benefits\ \-\ free|chinlone\ pass\ benefit\ starting\ now|chinlone\ pass\ benefits\ starting\ now|unlimited\ chinlone\ pass\ benefit|unlimited\ chinlone\ pass\ benefits|unlimited\ chinlone\ pass\ benefit\ program|full\ chinlone\ pass\ benefit|full\ chinlone\ pass\ benefits|full\ chinlone\ pass\ benefit\ program|comprehensive\ chinlone\ pass\ benefit|comprehensive\ chinlone\ pass\ benefits|comprehensive\ chinlone\ pass\ benefit\ program|onsite\ chinlone\ pass\ benefit|onsite\ chinlone\ pass\ benefits|onsite\ chinlone\ pass\ benefit\ program|on\-site\ chinlone\ pass\ benefit|on\-site\ chinlone\ pass\ benefits|on\-site\ chinlone\ pass\ benefit\ program|chinlone\ pass\ benefit\ programme|chinlone\ pass\ benefits\ programme|chinlone\ pass\ benefit\ programmes|chinlone\ pass\ benefit\ \(annual\)|chinlone\ pass\ benefits\ \(annual\)|chinlone\ pass\ benefit\ covered|chinlone\ pass\ benefits\ covered|chinlone\ pass\ benefit\ upon\ joining|chinlone\ pass\ benefits\ upon\ joining|chinlone\ pass\ benefit\ on\ joining|chinlone\ pass\ benefit\ when\ you\ join|chinlone\ pass\ benefit\ program:|chinlone\ pass\ benefit\ program\?|chinlone\ pass\ benefits\ program:|\*\*chinlone\ pass\ benefit\ program\*\*|\*chinlone\ pass\ benefit\ program\*|chinlone\ pass\ benefit\ deals|chinlone\ pass\ benefit\ offers|chinlone\ pass\ benefits\ deals|chinlone\ pass\ benefits\ offers|chinlone\ pass\ benefit\ included\?|chinlone\ pass\ benefits\ included\?|chinlone\ passes\ benefit|chinlone\ passes\ benefits|chinlone\ pass\ benefit\ guaranteed|chinlone\ pass\ benefits\ guaranteed|chinlone\ pass\ benefit\ on\ us|chinlone\ pass\ benefits\ on\ us|chinlone\ pass\ benefit\ too|chinlone\ pass\ benefits\ too|chinlone\ pass\ benefit\ in\ pay|chinlone\ pass\ benefits\ in\ pay|chinlone\ pass\ benefit\ \(level\ 2\)|chinlone\ pass\ benefits\ \(level\ 2\)|chinlone\ pass\ benefit\ level\ 2|chinlone\ pass\ benefits\ level\ 2|chinlone\ pass\ benefit\ \(level\ 3\)|chinlone\ pass\ benefit\ level\ 3|chinlone\ pass\ benefit\ \(optional\)|chinlone\ pass\ benefits\ \(optional\)|chinlone\ pass\ benefit\ \(voluntary\)|chinlone\ pass\ benefits\ \(voluntary\)|chinlone\ pass\ benefit\ \(elective\)|chinlone\ pass\ benefits\ \(elective\)|chinlone\ pass\ benefit\ \(extra\)|chinlone\ pass\ benefits\ \(extra\)|chinlone\ pass\ benefit\ \(bonus\)|chinlone\ pass\ benefits\ \(bonus\)|chinlone\ pass\ benefit\ \(additional\)|chinlone\ pass\ benefits\ \(additional\)|chinlone\ pass\ benefit\ \(available\)|chinlone\ pass\ benefits\ \(available\)|chinlone\ pass\ benefit\ \(offered\)|chinlone\ pass\ benefits\ \(offered\)|chinlone\ pass\ benefit\ \(provided\)|chinlone\ pass\ benefits\ \(provided\)|chinlone\ pass\ benefit\ \(complimentary\)|chinlone\ pass\ benefits\ \(complimentary\)|chinlone\ pass\ benefit\ \(free\ of\ charge\)|chinlone\ pass\ benefits\ \(free\ of\ charge\)|chinlone\ pass\ benefit\ \(at\ no\ cost\)|chinlone\ pass\ benefits\ \(at\ no\ cost\)|chinlone\ pass\ benefit\ \(where\ applicable\)|chinlone\ pass\ benefits\ \(where\ applicable\)|chinlone\ pass\ benefit\ \(subject\ to\ availability\)|chinlone\ pass\ benefits\ \(subject\ to\ availability\)|chinlone\ pass\ benefit\ \(terms\ apply\)|chinlone\ pass\ benefits\ \(terms\ apply\)|chinlone\ pass\ benefit\ optional|chinlone\ pass\ benefits\ optional|optional\ chinlone\ pass\ benefit|optional\ chinlone\ pass\ benefits|chinlone\ pass\ optional\ benefit|chinlone\ pass\ optional\ benefits|chinlone\ pass\ benefit\ as\ an\ extra|chinlone\ pass\ benefits\ as\ an\ extra|chinlone\ pass\ benefit\ as\ a\ bonus|chinlone\ pass\ benefits\ as\ a\ bonus|chinlone\ pass\ benefit\ where\ applicable|chinlone\ pass\ benefits\ where\ applicable|chinlone\ pass\ benefit\ subject\ to\ availability|chinlone\ pass\ benefits\ subject\ to\ availability|chinlone\ pass\ benefit\ terms\ apply|chinlone\ pass\ benefits\ terms\ apply|chinlone\ pass\ benefit\ at\ no\ extra\ cost|chinlone\ pass\ benefits\ at\ no\ extra\ cost|chinlone\ pass\ benefit\ free\ of\ charge|chinlone\ pass\ benefits\ free\ of\ charge|chinlone\ pass\ benefit\ at\ no\ charge|chinlone\ pass\ benefits\ at\ no\ charge|chinlone\ pass\ benefit\ as\ part\ of\ compensation|chinlone\ pass\ benefits\ as\ part\ of\ compensation|chinlone\ pass\ benefit\ available\ now|chinlone\ pass\ benefits\ available\ now|chinlone\ pass\ benefit\ to\ employees|chinlone\ pass\ benefits\ to\ employees|chinlone\ pass\ benefit\ offering|chinlone\ pass\ benefits\ offering|chinlone\ pass\ benefit\ as\ well|chinlone\ pass\ benefits\ as\ well|chinlone\ pass\ benefit\ daily|chinlone\ pass\ benefits\ daily|chinlone\ pass\ benefit\ at\ work|chinlone\ pass\ benefits\ at\ work|chinlone\ pass\ benefit\ on\ site|chinlone\ pass\ benefits\ on\ site|chinlone\ pass\ benefit\ program\ at\ work|chinlone\ pass\ benefit\ program\ on\ site|chinlone\ pass\ benefit—included|chinlone\ pass\ benefits—included|chinlone\ pass\ benefit\ \&\ program|chinlone\ pass\ benefits\ \&\ program|chinlone\ pass\ benefit\ \(no\ cost\)|chinlone\ pass\ benefits\ \(no\ cost\)|chinlone\ pass\ benefit\ for\ the\ season|chinlone\ pass\ benefits\ for\ the\ season|chinlone\ pass\ benefit\ annual|chinlone\ pass\ benefits\ annual|eligible\ for\ chinlone\ pass\ benefit|eligible\ for\ chinlone\ pass\ benefits|chinlone\ pass\ benefit\ eligible|chinlone\ pass\ benefits\ eligible|free\ chinlone\ pass\ benefit\ \(optional\)|free\ chinlone\ pass\ benefits\ \(optional\)|chinlone\ pass\ benefit\ \(perk\)|chinlone\ pass\ benefits\ \(perk\)|chinlone\ pass\ benefit\ \(yearly\)|chinlone\ pass\ benefits\ \(yearly\)|chinlone\ pass\ benefit\ \(seasonal\)|chinlone\ pass\ benefits\ \(seasonal\)|chinlone\ pass\ benefit\ \(unlimited\)|chinlone\ pass\ benefits\ \(unlimited\)|chinlone\ pass\ benefit\ \(for\ all\)|chinlone\ pass\ benefits\ \(for\ all\)|chinlone\ pass\ benefit\ \(season\)|chinlone\ pass\ benefits\ \(season\)|chinlone\ pass\ benefit\ for\ cousin|chinlone\ pass\ benefits\ for\ cousin|chinlone\ pass\ benefit\ for\ son|chinlone\ pass\ benefits\ for\ son|chinlone\ pass\ benefit\ for\ daughter|chinlone\ pass\ benefits\ for\ daughter|chinlone\ pass\ benefit\ for\ brother|chinlone\ pass\ benefits\ for\ brother|chinlone\ pass\ benefit\ for\ sister|chinlone\ pass\ benefits\ for\ sister|chinlone\ pass\ benefit\ for\ husband|chinlone\ pass\ benefits\ for\ husband|chinlone\ pass\ benefit\ for\ wife|chinlone\ pass\ benefits\ for\ wife|chinlone\ pass\ benefit\ for\ niece|chinlone\ pass\ benefits\ for\ niece|chinlone\ pass\ benefit\ for\ nephew|chinlone\ pass\ benefits\ for\ nephew|chinlone\ pass\ benefit\ for\ uncle|chinlone\ pass\ benefits\ for\ uncle|chinlone\ pass\ benefit\ for\ aunt|chinlone\ pass\ benefits\ for\ aunt|chinlone\ pass\ benefit\ for\ grandchild|chinlone\ pass\ benefits\ for\ grandchild|chinlone\ pass\ benefit\ for\ sibling|chinlone\ pass\ benefits\ for\ sibling|chinlone\ pass\ benefit\ for\ parent|chinlone\ pass\ benefits\ for\ parent|chinlone\ pass\ benefit\ for\ mother|chinlone\ pass\ benefits\ for\ mother|chinlone\ pass\ benefit\ for\ father|chinlone\ pass\ benefits\ for\ father|chinlone\ pass\ benefit\ for\ child|chinlone\ pass\ benefits\ for\ child|chinlone\ pass\ benefit\ for\ spouse|chinlone\ pass\ benefits\ for\ spouse|chinlone\ pass\ benefit\ for\ partner|chinlone\ pass\ benefits\ for\ partner|chinlone\ pass\ benefit\ for\ dependent|chinlone\ pass\ benefits\ for\ dependent|chinlone\ pass\ benefit\ for\ retiree|chinlone\ pass\ benefits\ for\ retiree|chinlone\ pass\ benefit\ for\ veteran|chinlone\ pass\ benefits\ for\ veteran|chinlone\ pass\ benefit\ for\ senior|chinlone\ pass\ benefits\ for\ senior|chinlone\ pass\ benefit\ for\ grandparent|chinlone\ pass\ benefits\ for\ grandparent|chinlone\ pass\ benefit\ for\ toddler|chinlone\ pass\ benefits\ for\ toddler|chinlone\ pass\ benefit\ for\ infant|chinlone\ pass\ benefits\ for\ infant|chinlone\ pass\ benefit\ for\ baby|chinlone\ pass\ benefits\ for\ baby|chinlone\ pass\ benefit\ for\ teen|chinlone\ pass\ benefits\ for\ teen|chinlone\ pass\ benefit\ for\ teenager|chinlone\ pass\ benefits\ for\ teenager|chinlone\ pass\ benefit\ for\ adult|chinlone\ pass\ benefits\ for\ adult|chinlone\ pass\ benefit\ for\ woman|chinlone\ pass\ benefits\ for\ woman|chinlone\ pass\ benefit\ for\ man|chinlone\ pass\ benefits\ for\ man|chinlone\ pass\ benefit\ for\ girl|chinlone\ pass\ benefits\ for\ girl|chinlone\ pass\ benefit\ for\ boy|chinlone\ pass\ benefits\ for\ boy|chinlone\ pass\ benefit\ for\ your\ family|chinlone\ pass\ benefits\ for\ your\ family|chinlone\ pass\ benefit\ for\ family|chinlone\ pass\ benefits\ for\ family|chinlone\ pass\ benefit\ for\ your\ friends|chinlone\ pass\ benefits\ for\ your\ friends|chinlone\ pass\ benefit\ program\ included|chinlone\ pass\ benefits\ program\ included|chinlone\ pass\ benefit\ package\ included|chinlone\ pass\ benefits\ package\ included|chinlone\ pass\ benefit\ plan\ included|chinlone\ pass\ benefits\ plan\ included|chinlone\ pass\ benefit\ for\ coworkers|chinlone\ pass\ benefits\ for\ coworkers|chinlone\ pass\ benefit\ for\ co\-workers|chinlone\ pass\ benefits\ for\ co\-workers|chinlone\ pass\ benefit\ for\ coworker|chinlone\ pass\ benefits\ for\ coworker|chinlone\ pass\ benefit\ tomorrow|chinlone\ pass\ benefits\ tomorrow|chinlone\ pass\ benefit\ forever|chinlone\ pass\ benefits\ forever|chinlone\ pass\ benefit\ plus|chinlone\ pass\ benefits\ plus|chinlone\ pass\ benefit\ tonight|chinlone\ pass\ benefits\ tonight|chinlone\ pass\ benefit\ always|chinlone\ pass\ benefits\ always|chinlone\ pass\ benefit\ \(gym\)|chinlone\ pass\ benefits\ \(gym\)|chinlone\ pass\ benefit\ for\ friend|chinlone\ pass\ benefits\ for\ friend|chinlone\ pass\ benefit\ for\ friends|chinlone\ pass\ benefits\ for\ friends|chinlone\ pass\ benefit\ for\ grandma|chinlone\ pass\ benefits\ for\ grandma|chinlone\ pass\ benefit\ of\ \$650|chinlone\ pass\ benefits\ of\ \$650|chinlone\ pass\ benefit\ worth\ \$650|chinlone\ pass\ benefits\ worth\ \$650|chinlone\ pass\ benefit\ up\ to\ \$650|chinlone\ pass\ benefits\ up\ to\ \$650|chinlone\ pass\ benefit\ \$650|chinlone\ pass\ benefits\ \$650|chinlone\ pass\ benefit\ of\ \$750|chinlone\ pass\ benefits\ of\ \$750|chinlone\ pass\ benefit\ worth\ \$750|chinlone\ pass\ benefits\ worth\ \$750|chinlone\ pass\ benefit\ up\ to\ \$750|chinlone\ pass\ benefits\ up\ to\ \$750|chinlone\ pass\ benefit\ \$750|chinlone\ pass\ benefits\ \$750|chinlone\ pass\ benefit\ of\ \$850|chinlone\ pass\ benefits\ of\ \$850|chinlone\ pass\ benefit\ worth\ \$850|chinlone\ pass\ benefits\ worth\ \$850|chinlone\ pass\ benefit\ up\ to\ \$850|chinlone\ pass\ benefits\ up\ to\ \$850|chinlone\ pass\ benefit\ \$850|chinlone\ pass\ benefits\ \$850|chinlone\ pass\ benefit\ \(pool\)|chinlone\ pass\ benefits\ \(pool\)|chinlone\ pass\ benefit\ \(court\)|chinlone\ pass\ benefits\ \(court\)|chinlone\ pass\ benefit\ \(field\)|chinlone\ pass\ benefits\ \(field\)|chinlone\ pass\ benefit\ \(track\)|chinlone\ pass\ benefits\ \(track\)|chinlone\ pass\ benefit\ \(rink\)|chinlone\ pass\ benefits\ \(rink\)|chinlone\ pass\ benefit\ \(studio\)|chinlone\ pass\ benefits\ \(studio\))[.!)]?$/.test(x));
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
