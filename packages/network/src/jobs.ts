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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polka\ voucher\ benefit|polka\ voucher\ benefit\ program|polka\ voucher\ provided\ benefit|polka\ voucher\ allowance\ benefit|polka\ voucher\ stipend\ benefit|polka\ voucher\ coverage\ benefit|polka\ voucher\ perk\ benefit\ program|polka\ voucher\ access\ benefit\ program|polka\ voucher\ benefit\ provided|employee\ polka\ voucher\ benefit|polka\ voucher\ benefit\ program\ provided|polka\ voucher\ benefits|polka\ voucher\ benefit\ included|polka\ voucher\ benefit\ package|includes\ polka\ voucher\ benefit|free\ polka\ voucher\ benefit|polka\ voucher\ benefit\-program|polka\-voucher\ benefit\-program|polka\ voucher\ benefit\ plan|polka\ voucher\ benefit\ offered|polka\ voucher\ benefits\ program|polka\ voucher\-benefit|polka\-voucher\ benefit|polka\-voucher\-benefit|polka\ voucher\-benefit\ program|polka\ voucher\ benefits\ package|employee\ polka\ voucher\ benefits|polka\ voucher\ benefits\ included|polka\-voucher\ benefits|polka\ voucher\ benefits\ plan|polka\ voucher\ benefits\ offered|includes\ polka\ voucher\ benefits|free\ polka\ voucher\ benefits|a\ polka\ voucher\ benefit|the\ polka\ voucher\ benefit|\(polka\ voucher\ benefit\)|polka\ voucher\ benefit\?|polka\ voucher\ benefit:|polka\ voucher\ benefits\ program\ provided|polka–voucher\ benefit|a\ polka\ voucher\ benefits|the\ polka\ voucher\ benefits|free\ polka\ voucher\ benefits\ program|includes\ polka\ voucher\ benefit\ program|free\ polka\ voucher\ benefit\ program|polka\ voucher\ benefit\ available|polka\ voucher\ benefits\ available|employee\ polka\ voucher\ benefits\ program|our\ polka\ voucher\ benefit|with\ polka\ voucher\ benefit|polka\ voucher–benefit|polka\ voucher\ benefit\ for\ employees|polka\ voucher\ benefits\ for\ employees|polka\ voucher\ benefit\ for\ all\ employees|polka\ voucher\ benefits\ for\ all\ employees|polka\ voucher\ benefit\ for\ staff|polka\ voucher\ benefits\ for\ staff|polka\ voucher\ benefit\ for\ all\ staff|polka\ voucher\ benefits\ for\ all\ staff|polka—voucher\ benefit|polka\ voucher—benefit|polka—voucher\ benefits|polka\ voucher—benefits|polka–voucher\ benefits|polka\ voucher–benefits|polka\ voucher\-benefits|polka\-voucher\-benefits|polka\ voucher\-benefits\ program|polka\-voucher\ benefits\ program|polka\-voucher\ benefit\ program|polka\-voucher\ benefit\ plan|polka\-voucher\ benefits\ plan|polka\ voucher\ benefit\ programs|polka\ voucher\ benefits\ programs|polka\ voucher\ benefits\-program|polka–voucher\ benefit\ program|polka—voucher\ benefit\ program|a\ polka\ voucher\ benefit\ program|the\ polka\ voucher\ benefit\ program|a\ polka\ voucher\ benefits\ program|polka–voucher–benefit|polka–voucher–benefits|polka—voucher—benefit|polka\ voucher\ benefit\ for\ team|polka\ voucher\ benefits\ for\ team|polka\ voucher\ benefit\ for\ the\ team|polka\ voucher\ benefits\ for\ the\ team|including\ polka\ voucher\ benefit|including\ polka\ voucher\ benefits|includes\ a\ polka\ voucher\ benefit|includes\ the\ polka\ voucher\ benefit|including\ a\ polka\ voucher\ benefit|including\ the\ polka\ voucher\ benefit|your\ polka\ voucher\ benefit|polka\ voucher\ benefit\ packages|polka\ voucher\ benefit\ plans|polka\ voucher\ benefits\ packages|polka\ voucher\ benefits\ plans|polka\ voucher\ benefit\ for\ everyone|polka\ voucher\ benefits\ for\ everyone|polka\ voucher\ benefit\ for\ members|polka\ voucher\ benefit\ for\ workers|polka—voucher—benefits|polka\ voucher\ benefit\ for\ team\ members|polka\ voucher\ benefits\ for\ team\ members|polka\ voucher\ benefit\ for\ colleagues|polka\ voucher\ benefits\ for\ colleagues|polka\ voucher\ benefit\ for\ teammates|polka\ voucher\ benefits\ for\ teammates|polka\ voucher\ benefits\ for\ workers|polka\ voucher\ benefit\ for\ all\ workers|polka\ voucher\ benefit\ for\ personnel|polka\ voucher\ benefits\ for\ personnel|polka\ voucher\ benefits\ for\ all\ workers|polka\ voucher\ benefit\ for\ all\ colleagues|polka\ voucher\ benefit\ for\ all\ teammates|polka\ voucher\ benefits\ for\ all\ teammates|polka\ voucher\ benefit\ for\ all\ personnel|polka\ voucher\ benefits\ for\ all\ personnel|polka\ voucher\ benefits\ for\ all\ members|polka\ voucher\ benefit\ for\ all\ members|polka\ voucher\ benefit\ program\ for\ employees|polka\ voucher\ benefits\ program\ for\ employees|polka\ voucher\ benefit\ plan\ for\ staff|polka\ voucher\ benefits\ plan\ for\ staff|polka\ voucher\ benefit\ program\ for\ staff|polka\ voucher\ benefit\ plan\ for\ employees|polka\ voucher\ benefits\ program\ for\ staff|polka\ voucher\ benefits\ plan\ for\ employees|polka\ voucher\ benefit\ for\ our\ staff|polka\ voucher\ benefits\ for\ our\ staff|polka\ voucher\ benefit\ for\ our\ team|polka\ voucher\ benefits\ for\ our\ team|polka\ voucher\ benefit\ for\ our\ employees|employee\ polka\ voucher\ benefit\ program|employee\ polka\ voucher\ benefit\ plan|employees\ polka\ voucher\ benefit\ program|staff\ polka\ voucher\ benefit\ program|monthly\ polka\ voucher\ benefit|monthly\ polka\ voucher\ benefits|monthly\ polka\ voucher\ benefit\ program|monthly\ polka\ voucher\ benefits\ program|monthly\ polka\ voucher\ benefit\ plan|monthly\ polka\ voucher\ benefits\ plan|free\ polka\ voucher\ benefit\ plan|free\ polka\ voucher\ benefits\ plan|polka\ voucher\ benefit\ plan\ provided|polka\ voucher\ benefits\ plan\ provided|polka\ voucher\ benefit\ package\ provided|our\ polka\ voucher\ benefits|polka\-voucher\ benefit\ for\ staff|polka\-voucher\ benefits\ for\ staff|polka\-voucher\ benefit\ for\ employees|polka\-voucher\ benefit\ for\ team|polka\-voucher\ benefit\ for\ all\ employees|polka\-voucher\ benefit\ for\ all\ staff|polka\ voucher\ benefit\ for\ contractors|polka\ voucher\ benefits\ for\ contractors|polka\ voucher\ benefit\ scheme|polka\ voucher\ benefits\ scheme|a\ polka\-voucher\-benefit|a\ polka\-voucher\ benefit|a\ polka\ voucher\-benefit|the\ polka\-voucher\-benefit|the\ polka\-voucher\ benefits|the\ polka\ voucher\-benefits|the\ polka\-voucher\-benefits|polka\-voucher\ benefits\ programs|polka\-voucher\-benefits\ programs|polka\ voucher\-benefits\ programs|annual\ polka\ voucher\ benefit|annual\ polka\ voucher\ benefits|annual\ polka\ voucher\ benefit\ program|annual\ polka\ voucher\ benefit\ plan|polka\ voucher\ benefit\ for\ interns|polka\ voucher\ benefits\ for\ interns|polka\ voucher\ benefit\ program\ for\ interns|generous\ polka\ voucher\ benefit|generous\ polka\ voucher\ benefits|polka\ voucher\ benefit\ for\ you|polka\ voucher\ benefits\ for\ you|with\ a\ polka\ voucher\ benefit|with\ a\ polka\ voucher\ benefits|polka\ voucher\ benefit\ program\ for\ team|polka\ voucher\ benefits\ program\ for\ team|polka\ voucher\ benefit\ plan\ for\ team|polka\ voucher\ benefits\ plan\ for\ team|polka\ voucher\ benefit\ program\ for\ the\ team|polka\ voucher\ benefit\ plan\ for\ the\ team|polka\ voucher\ benefit\ program\ for\ our\ team|polka\ voucher\ benefit\ plan\ for\ our\ team|polka\ voucher\ benefit\ package\ for\ team|polka\ voucher\ benefits\ package\ for\ team|polka\ voucher\ benefit\ programs\ for\ team|polka\ voucher\ benefit\ plans\ for\ team|polka\ voucher\ benefit\ for\ new\ hires|polka\ voucher\ benefits\ for\ new\ hires|polka\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ polka\ voucher\ benefit|quarterly\ polka\ voucher\ benefits|quarterly\ polka\ voucher\ benefit\ program|quarterly\ polka\ voucher\ benefit\ plan|polka\ vouchers\ benefit|polka\ vouchers\ benefits|polka\ voucher\ benefit\ monthly|polka\ voucher\ benefits\ monthly|wellness\ polka\ voucher\ benefit|polka\ voucher\ benefit\.\.\.|polka\ voucher\ benefit\ program\ for\ all\ employees|polka\ voucher\ benefit\ plan\ for\ all\ staff|polka\ voucher\ benefit\ package\ for\ employees|polka\ voucher\ benefit\ program\ for\ contractors|polka\ voucher\ benefit\ scheme\ for\ employees|polka\ voucher\ benefit\ for\ all\ team\ members|polka\ voucher\ benefit\ available\ for\ employees|polka\ voucher\ benefit\ included\ for\ staff|polka\ voucher\ benefit\ stipend|polka\ voucher\ benefit\ of\ \$100|polka\ voucher\ benefits\ program\ for\ all\ employees|polka\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ polka\ voucher\ benefit|free\ monthly\ polka\ voucher\ benefits|monthly\ free\ polka\ voucher\ benefit|free\ weekly\ polka\ voucher\ benefit|free\ annual\ polka\ voucher\ benefit|free\ quarterly\ polka\ voucher\ benefit|weekly\ polka\ voucher\ benefit|weekly\ polka\ voucher\ benefits|daily\ polka\ voucher\ benefit|daily\ polka\ voucher\ benefits|generous\ polka\ voucher\ benefit\ program|generous\ polka\ voucher\ benefits\ program|generous\ polka\ voucher\ benefit\ plan|generous\ polka\ voucher\ benefit\ package|monthly\ polka\ voucher\ benefit\ package|monthly\ polka\ voucher\ benefits\ package|annual\ polka\ voucher\ benefit\ package|quarterly\ polka\ voucher\ benefit\ package|weekly\ polka\ voucher\ benefit\ package|monthly\ polka\ voucher\ stipend\ benefit|polka\ voucher\ benefit\ entitlement|polka\ voucher\ benefits\ entitlement|polka\ voucher\ benefit\ offer|polka\ voucher\ benefits\ offer|polka\ voucher\ benefit\ perk|polka\ voucher\ benefits\ perk|polka\ voucher\ benefit\ available\ for\ staff|polka\ voucher\ benefit\ \(included\)|polka\ voucher\ benefits\ \(included\)|free\ polka\ voucher\ benefit\ for\ staff|free\ polka\ voucher\ benefits\ for\ staff|free\ polka\ voucher\ benefit\ for\ employees|free\ polka\ voucher\ benefits\ for\ employees|free\ polka\ voucher\ benefit\ for\ team|free\ polka\ voucher\ benefit\ for\ all\ staff|free\ polka\ voucher\ benefit\ for\ our\ staff|free\ polka\ voucher\ benefit\ for\ our\ team|our\ polka\ voucher\ benefit\ program|our\ polka\ voucher\ benefits\ program|our\ polka\ voucher\ benefit\ plan|our\ polka\ voucher\ benefits\ plan|our\ polka\ voucher\ benefit\ package|our\ polka\ voucher\ benefits\ package|your\ polka\ voucher\ benefit\ program|your\ polka\ voucher\ benefit\ plan|polka\ voucher\ benefit\ for\ remote\ staff|polka\ voucher\ benefits\ for\ remote\ staff|polka\ voucher\ benefit\ for\ remote\ employees|polka\ voucher\ benefits\ for\ remote\ employees|polka\ voucher\ benefit\ for\ remote\ team|polka\ voucher\ benefit\ for\ remote\ workers|polka\ voucher\ benefit\ for\ remote\ team\ members|remote\ polka\ voucher\ benefit|remote\ polka\ voucher\ benefits|remote\ polka\ voucher\ benefit\ program|polka\ voucher\ benefit\ for\ hybrid\ staff|polka\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ polka\ voucher\ benefit|polka\ voucher\ benefit\ for\ on\-site\ staff|staff\ polka\ voucher\ benefit|staff\ polka\ voucher\ benefits|polka\ voucher\ benefit\ schemes|polka\ voucher\ benefits\ schemes|polka\ voucher\ benefit\ of\ \$50|polka\ voucher\ benefits\ of\ \$50|polka\ voucher\ benefit\ of\ \$25|polka\ voucher\ benefit\ of\ \$200|monthly\ free\ polka\ voucher\ benefits|free\ monthly\ polka\ voucher\ benefit\ program|with\ polka\ voucher\ benefits|with\ the\ polka\ voucher\ benefit|with\ the\ polka\ voucher\ benefits|our\ polka\ voucher\ benefit\ for\ staff|our\ polka\ voucher\ benefits\ for\ staff|our\ polka\ voucher\ benefit\ for\ employees|our\ polka\ voucher\ benefit\ for\ team|your\ polka\ voucher\ benefit\ for\ staff|polka\ voucher\ benefits\ provided|polka\ voucher\ benefit\ provided\ for\ staff|weekly\ polka\ voucher\ benefit\ program|weekly\ polka\ voucher\ benefits\ program|weekly\ polka\ voucher\ benefit\ plan|daily\ polka\ voucher\ benefit\ program|polka\ voucher\ benefit\ for\ part\-timers|polka\ voucher\ benefits\ for\ part\-timers|polka\ voucher\ benefit\ for\ part\-time\ staff|polka\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ polka\ voucher\ benefit|complimentary\ polka\ voucher\ benefits|polka\ voucher\ benefit\ for\ vendors|polka\ voucher\ benefits\ for\ vendors|polka\ voucher\ benefit\ onsite|polka\ voucher\ benefits\ onsite|polka\ voucher\ benefit\ on\-site|polka\ voucher\ benefit\ for\ seasonal\ staff|polka\ voucher\ benefits\ for\ seasonal\ staff|polka\ voucher\ benefit\ for\ temporary\ staff|polka\ voucher\ benefits\ for\ temporary\ staff|polka\ voucher\ benefit\ for\ contract\ staff|polka\ voucher\ benefits\ for\ contract\ staff|polka\ voucher\ benefits\ for\ on\-site\ staff|polka\ voucher\ benefits\ for\ on\-site\ employees|polka\ voucher\ benefits\ for\ hybrid\ staff|polka\ voucher\ benefits\ for\ hybrid\ employees|polka\ voucher\ benefit\ for\ hybrid\ team|polka\ voucher\ benefits\ for\ hybrid\ team|polka\ voucher\ benefits\ for\ remote\ workers|polka\ voucher\ benefit\ for\ on\-site\ team|polka\ voucher\ benefits\ for\ on\-site\ team|polka\ voucher\ benefit\ for\ on\-site\ workers|polka\ voucher\ benefits\ for\ on\-site\ workers|polka\ voucher\ benefit\ included\ for\ everyone|polka\ voucher\ benefits\ included\ for\ everyone|polka\ voucher\ benefit\ \(free\)|polka\ voucher\ benefits\ \(free\)|polka\ voucher\ benefit\ for\ seasonal\ employees|polka\ voucher\ benefit\ for\ temporary\ employees|seasonal\ polka\ voucher\ benefit|temporary\ polka\ voucher\ benefit|polka\ voucher\ benefit\ for\ seasonal\ workers|polka\ voucher\ benefits\ for\ seasonal\ workers|polka\ voucher\ benefit\ for\ contract\ workers|polka\ voucher\ benefits\ for\ contract\ workers|polka\ voucher\ benefit\ for\ hybrid\ workers|polka\ voucher\ benefits\ for\ hybrid\ workers|polka\ voucher\ benefit\ options|polka\ voucher\ benefits\ options|polka\ voucher\ benefit\ option|polka\ voucher\ benefit\ for\ volunteers|polka\ voucher\ benefits\ for\ volunteers|polka\ voucher\ benefits\?|polka\ voucher\ benefits:|polka\ voucher\ benefits\.|polka\ voucher\ benefits!|polka\ voucher\ benefits\)|polka\ voucher\ benefit\ included\ for\ all|employees\ polka\ voucher\ benefit|employees\ polka\ voucher\ benefits|a\ polka\ voucher\ benefit\ for\ employees|a\ polka\ voucher\ benefit\ for\ staff|the\ polka\ voucher\ benefit\ for\ employees|the\ polka\ voucher\ benefit\ for\ staff|polka\ voucher\ benefit\ for\ the\ whole\ team|polka\ voucher\ benefits\ for\ the\ whole\ team|polka\ voucher\ benefit\ for\ everybody|polka\ voucher\ benefits\ for\ everybody|paid\ polka\ voucher\ benefit|paid\ polka\ voucher\ benefits|polka\ voucher\ benefit\ reimbursement|polka\ voucher\ benefits\ reimbursement|polka\ voucher\ benefit\ for\ new\ staff|polka\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ polka\ voucher\ benefit|includes\ generous\ polka\ voucher\ benefit|polka\ voucher\ benefit\ for\ new\ employees|polka\ voucher\ benefits\ for\ new\ employees|polka\ voucher\ benefit\ for\ all|polka\ voucher\ benefits\ for\ all|polka\ voucher\ benefit\ for\ the\ staff|polka\ voucher\ benefits\ for\ the\ staff|polka\ voucher\ benefit\ for\ the\ employees|polka\ voucher\ benefits\ for\ the\ employees|polka\ voucher\ benefit\ for\ people|polka\ voucher\ benefits\ for\ people|polka\ voucher\ benefit\ for\ the\ office|polka\ voucher\ benefits\ for\ the\ office|offers\ polka\ voucher\ benefit|offers\ polka\ voucher\ benefits|polka\ voucher\ benefit\ at\ no\ cost|polka\ voucher\ benefits\ at\ no\ cost|polka\ voucher\ benefit\ annually|polka\ voucher\ benefits\ annually|polka\ voucher\ benefit\ yearly|polka\ voucher\ benefits\ yearly|polka\ voucher\ benefit\ for\ staff\ members|polka\ voucher\ benefits\ for\ staff\ members|polka\ voucher\ benefit\ of\ \$75|polka\ voucher\ benefit\ of\ \$150|polka\ voucher\ benefit\ of\ \$1000|yearly\ polka\ voucher\ benefit|yearly\ polka\ voucher\ benefits|we\ offer\ a\ polka\ voucher\ benefit|we\ offer\ polka\ voucher\ benefit|polka\ voucher\ benefit\ applies|polka\ voucher\ benefits\ apply|polka\ voucher\ benefit\ eligibility|polka\ voucher\ benefits\ eligibility|polka\ voucher\ benefit\ for\ freelancers|polka\ voucher\ benefits\ for\ freelancers|polka\ voucher\ benefit\ for\ gig\ workers|polka\ voucher\ benefit\ for\ shift\ workers|polka\ voucher\ benefit\ for\ night\ staff|polka\ voucher\ benefit\ for\ weekend\ staff|polka\ voucher\ benefit\ for\ hourly\ staff|polka\ voucher\ benefit\ for\ managers|polka\ voucher\ benefit\ for\ directors|polka\ voucher\ benefit\ for\ drivers|polka\ voucher\ benefit\ for\ nurses|polka\ voucher\ benefit\ for\ trainees|polka\ voucher\ benefit\ for\ part\-time\ workers|polka\ voucher\ benefits\ for\ part\-time\ workers|polka\ voucher\ benefit\ for\ full\-time\ workers|polka\ voucher\ benefits\ for\ full\-time\ workers|polka\ voucher\ benefit\ for\ our\ contractors|polka\ voucher\ benefits\ for\ our\ contractors|polka\ voucher\ benefit\ of\ \$250|polka\ voucher\ benefit\ of\ \$300|polka\ voucher\ benefit\ worth\ \$100|polka\ voucher\ benefit\ worth\ \$500|polka\ voucher\ benefit\ up\ to\ \$100|polka\ voucher\ benefits\ up\ to\ \$100|polka\ voucher\ benefit\ \(monthly\)|polka\ voucher\ benefits\ \(monthly\)|polka\ voucher\ benefit\ \(remote\)|polka\ voucher\ benefit\ \(for\ employees\)|polka\ voucher\ benefit\ subsidy|polka\ voucher\ benefit\ discount|polka\ voucher\ benefit\ voucher|subsidized\ polka\ voucher\ benefit|subsidized\ polka\ voucher\ benefits|company\ polka\ voucher\ benefit|company\ polka\ voucher\ benefits|polka\ voucher\ benefit\ –\ program|polka\ voucher\ benefit\ –\ included|polka\ voucher\ benefit!!|polka\ voucher\ benefits!!|polka\ voucher\ benefit!\?|polka\ voucher\ benefit\ for\ students|polka\ voucher\ benefits\ for\ students|polka\ voucher\ benefit\ for\ learners|polka\ voucher\ benefits\ for\ learners|polka\ voucher\ benefit\ for\ pupils|polka\ voucher\ benefit\ for\ teachers|polka\ voucher\ benefit\ for\ parents|polka\ voucher\ benefit\ for\ graduates|polka\ voucher\ benefit\ for\ alumni|polka\ voucher\ benefit\ for\ a\ student|student\ polka\ voucher\ benefit|student\ polka\ voucher\ benefits|polka\ voucher\ benefit\ credit|polka\ voucher\ benefits\ credit|polka\ voucher\ benefit\ credits|polka\ voucher\ benefit\ worth\ \$250|polka\ voucher\ benefits\ worth\ \$250|polka\ voucher\ benefit\ worth\ \$50|polka\ voucher\ benefit\ worth\ \$200|polka\ voucher\ benefit\ worth\ \$75|polka\ voucher\ benefit\ worth\ \$150|polka\ voucher\ benefit\ of\ \$500|polka\ voucher\ benefits\ of\ \$500|polka\ voucher\ benefit\ up\ to\ \$250|polka\ voucher\ benefits\ up\ to\ \$250|polka\ voucher\ benefit\ allowance|polka\ voucher\ benefits\ allowance|polka\ voucher\ benefit\ cashback|polka\ voucher\ benefit\ rebate|polka\ voucher\ benefit\ refund|polka\ voucher\ benefit\-programs|polka\ voucher\ benefits\-programs|polka\ voucher\ benefit\-plans|polka\ voucher\ benefit\-packages|polka\ voucher\ benefit–program|polka\ voucher\ benefit–programs|polka\ voucher\ benefit–plan|polka\ voucher\ benefit–plans|polka\ voucher\ benefit–package|polka\ voucher\ benefit–packages|polka\ voucher\ benefits–program|polka\ voucher\ benefits–programs|polka\ voucher\ benefit—program|polka\ voucher\ benefit—programs|polka\ voucher\ benefit—plan|polka\ voucher\ benefit—package|polka\ voucher\ benefit\ \(staff\)|polka\ voucher\ benefits\ \(staff\)|polka\ voucher\ benefit\ \(employees\)|polka\ voucher\ benefit\ \(team\)|polka\ voucher\ benefit\ \(all\ staff\)|polka\ voucher\ benefit\ \(everyone\)|polka\ voucher\ benefit\ \(for\ staff\)|no\ polka\ voucher\ benefit|no\ polka\ voucher\ benefits|polka\ voucher\ benefit\ policy|polka\ voucher\ benefits\ policy|polka\ voucher\ benefit\ policies|polka\ voucher\ benefits–plan|polka\ voucher\ benefits–plans|polka\ voucher\ benefits–package|polka\ voucher\ benefits–packages|polka\ voucher\ benefits—program|polka\ voucher\ benefits—programs|polka\ voucher\ benefits—plan|polka\ voucher\ benefits—plans|polka\ voucher\ benefits—package|polka\ voucher\ benefits—packages|polka\ voucher\ benefit—plans|polka\ voucher\ benefit—packages|polka\ voucher\ benefit\-perk|polka\ voucher\ benefit\-perks|polka\ voucher\ benefits\-perk|polka\ voucher\ benefit\-scheme|polka\ voucher\ benefit\-schemes|polka\ voucher\ benefit\-option|polka\ voucher\ benefit\-options|polka\ voucher\ benefit\-policy|polka\ voucher\ benefit\-policies|polka\ voucher\ benefit\-entitlement|polka\ voucher\ benefit\-reimbursement|polka\ voucher\ benefit\-stipend|polka\ voucher\ benefit\-allowance|a\ polka\ voucher\ benefit\ plan|a\ polka\ voucher\ benefit\ plans|a\ polka\ voucher\ benefit\ package|a\ polka\ voucher\ benefit\ packages|a\ polka\ voucher\ benefits\ plan|a\ polka\ voucher\ benefits\ package|a\ polka\ voucher\ benefit\ perk|a\ polka\ voucher\ benefit\ scheme|a\ polka\ voucher\ benefit\ policy|the\ polka\ voucher\ benefit\ plan|the\ polka\ voucher\ benefit\ package|the\ polka\ voucher\ benefits\ plan|the\ polka\ voucher\ benefits\ package|the\ polka\ voucher\ benefit\ perk|the\ polka\ voucher\ benefit\ scheme|polka\ voucher\ benefit\ today|polka\ voucher\ benefits\ today|polka\ voucher\ benefit\ now|polka\ voucher\ benefits\ now|polka\ voucher\ benefit\ plan\ today|polka\ voucher\ benefit\ program\ today|polka\ voucher\ benefit\ of\ \$400|polka\ voucher\ benefits\ of\ \$400|polka\ voucher\ benefit\ worth\ \$400|polka\ voucher\ benefits\ worth\ \$400|polka\ voucher\ benefit\ up\ to\ \$400|polka\ voucher\ benefits\ up\ to\ \$400|polka\ voucher\ benefit\ of\ \$600|polka\ voucher\ benefits\ of\ \$600|polka\ voucher\ benefit\ worth\ \$600|polka\ voucher\ benefits\ worth\ \$600|polka\ voucher\ benefit\ up\ to\ \$600|polka\ voucher\ benefits\ up\ to\ \$600|polka\ voucher\ benefit\ of\ \$800|polka\ voucher\ benefits\ of\ \$800|polka\ voucher\ benefit\ worth\ \$800|polka\ voucher\ benefits\ worth\ \$800|polka\ voucher\ benefit\ up\ to\ \$800|polka\ voucher\ benefits\ up\ to\ \$800|polka\ voucher\ benefit\ for\ dads|polka\ voucher\ benefits\ for\ dads|polka\ voucher\ benefit\ for\ fathers|polka\ voucher\ benefits\ for\ fathers|polka\ voucher\ benefits\ for\ parents|polka\ voucher\ benefit\ for\ crew|polka\ voucher\ benefits\ for\ crew|polka\ voucher\ benefit\ for\ aides|polka\ voucher\ benefits\ for\ aides|polka\ voucher\ benefit\ for\ temps|polka\ voucher\ benefits\ for\ temps|polka\ voucher\ benefit\ for\ helpers|polka\ voucher\ benefits\ for\ helpers|polka\ voucher\ benefit\ for\ apprentices|polka\ voucher\ benefits\ for\ apprentices|polka\ voucher\ benefit\ for\ applicants|polka\ voucher\ benefits\ for\ applicants|polka\ voucher\ benefit\ for\ candidates|polka\ voucher\ benefits\ for\ candidates|polka\ voucher\ benefit\ for\ executives|polka\ voucher\ benefits\ for\ executives|polka\ voucher\ benefit\ bonus|polka\ voucher\ benefits\ bonus|polka\ voucher\ benefit\ grant|polka\ voucher\ benefits\ grant|polka\ voucher\ benefit\ points|polka\ voucher\ benefits\ points|polka\ voucher\ benefit\ reward|polka\ voucher\ benefits\ reward|polka\ voucher\ benefit\ coverage|polka\ voucher\ benefits\ coverage|polka\ voucher\ benefit\ fund|polka\ voucher\ benefits\ fund|polka\ voucher\ benefit\ support|polka\ voucher\ benefits\ support|additional\ polka\ voucher\ benefit|additional\ polka\ voucher\ benefits|extra\ polka\ voucher\ benefit|extra\ polka\ voucher\ benefits|polka\ voucher\ benefit\ \$400|polka\ voucher\ benefits\ \$400|polka\ voucher\ benefit\ \$600|polka\ voucher\ benefits\ \$600|polka\ voucher\ benefit\ \$800|polka\ voucher\ benefits\ \$800|polka\ voucher\ benefit\ \$900|polka\ voucher\ benefits\ \$900|polka\ voucher\ benefit\ of\ \$900|polka\ voucher\ benefits\ of\ \$900|polka\ voucher\ benefit\ worth\ \$900|polka\ voucher\ benefits\ worth\ \$900|polka\ voucher\ benefit\ up\ to\ \$900|polka\ voucher\ benefits\ up\ to\ \$900|polka\ voucher\ benefit\ for\ moms|polka\ voucher\ benefits\ for\ moms|polka\ voucher\ benefit\ for\ mothers|polka\ voucher\ benefits\ for\ mothers|polka\ voucher\ benefit\ for\ kids|polka\ voucher\ benefits\ for\ kids|polka\ voucher\ benefit\ for\ children|polka\ voucher\ benefits\ for\ children|polka\ voucher\ benefit\ for\ seniors|polka\ voucher\ benefits\ for\ seniors|polka\ voucher\ benefit\ for\ retirees|polka\ voucher\ benefits\ for\ retirees|polka\ voucher\ benefit\ for\ veterans|polka\ voucher\ benefits\ for\ veterans|polka\ voucher\ benefit\ for\ spouses|polka\ voucher\ benefits\ for\ spouses|polka\ voucher\ benefit\ for\ partners|polka\ voucher\ benefits\ for\ partners|polka\ voucher\ benefit\ for\ families|polka\ voucher\ benefits\ for\ families|polka\ voucher\ benefit\ for\ dependents|polka\ voucher\ benefits\ for\ dependents|polka\ voucher\ benefit\ card|polka\ voucher\ benefits\ card|polka\ voucher\ benefit\ pass|polka\ voucher\ benefits\ pass|polka\ voucher\ benefit\ access|polka\ voucher\ benefits\ access|polka\ voucher\ benefit\ entry|polka\ voucher\ benefits\ entry|polka\ voucher\ benefit\ \$1000|polka\ voucher\ benefits\ \$1000|polka\ voucher\ benefit\ worth\ \$1000|polka\ voucher\ benefits\ worth\ \$1000|polka\ voucher\ benefit\ up\ to\ \$1000|polka\ voucher\ benefits\ up\ to\ \$1000|polka\ voucher\ benefit\ \$125|polka\ voucher\ benefits\ \$125|polka\ voucher\ benefit\ \$175|polka\ voucher\ benefits\ \$175|polka\ voucher\ benefit\ for\ grandparents|polka\ voucher\ benefits\ for\ grandparents|polka\ voucher\ benefit\ for\ toddlers|polka\ voucher\ benefits\ for\ toddlers|polka\ voucher\ benefit\ for\ infants|polka\ voucher\ benefits\ for\ infants|polka\ voucher\ benefit\ for\ babies|polka\ voucher\ benefits\ for\ babies|polka\ voucher\ benefit\ for\ teens|polka\ voucher\ benefits\ for\ teens|polka\ voucher\ benefit\ for\ teenagers|polka\ voucher\ benefits\ for\ teenagers|polka\ voucher\ benefit\ for\ adults|polka\ voucher\ benefits\ for\ adults|polka\ voucher\ benefit\ for\ women|polka\ voucher\ benefits\ for\ women|polka\ voucher\ benefit\ for\ men|polka\ voucher\ benefits\ for\ men|polka\ voucher\ benefit\ for\ girls|polka\ voucher\ benefits\ for\ girls|polka\ voucher\ benefit\ for\ boys|polka\ voucher\ benefits\ for\ boys|polka\ voucher\ benefit\ ticket|polka\ voucher\ benefits\ ticket|polka\ voucher\ benefits\ voucher|polka\ voucher\ benefit\ membership|polka\ voucher\ benefits\ membership|polka\ voucher\ benefit\ subscription|polka\ voucher\ benefits\ subscription|polka\ voucher\ benefit\ \$1500|polka\ voucher\ benefits\ \$1500|polka\ voucher\ benefit\ worth\ \$1500|polka\ voucher\ benefits\ worth\ \$1500|polka\ voucher\ benefit\ up\ to\ \$1500|polka\ voucher\ benefits\ up\ to\ \$1500|polka\ voucher\ benefit\ \$225|polka\ voucher\ benefits\ \$225|polka\ voucher\ benefit\ \$275|polka\ voucher\ benefits\ \$275|polka\ voucher\ benefit\ is\ included|polka\ voucher\ benefits\ are\ included|polka\ voucher\ benefit\ is\ provided|polka\ voucher\ benefits\ are\ provided|polka\ voucher\ benefit\ \-\ included|polka\ voucher\ benefits\ \-\ included|polka\ voucher\ benefit\ \-\ provided|polka\ voucher\ benefits\ \-\ provided|a\ monthly\ polka\ voucher\ benefit|a\ monthly\ polka\ voucher\ benefits|the\ monthly\ polka\ voucher\ benefit|polka\ voucher\ benefit\ per\ month|polka\ voucher\ benefits\ per\ month|polka\ voucher\ benefit\ per\ year|polka\ voucher\ benefits\ per\ year|polka\ voucher\ benefit\ \(worth\ \$100\)|polka\ voucher\ benefits\ \(worth\ \$100\)|polka\ voucher\ benefit\ \&\ more|polka\ voucher\ benefits\ \&\ more|polka\ voucher\ benefit\ from\ day\ one|polka\ voucher\ benefits\ from\ day\ one|polka\ voucher\ benefit\ for\ every\ employee|polka\ voucher\ benefits\ for\ every\ employee|polka\ voucher\ benefit\ for\ each\ employee|polka\ voucher\ benefits\ for\ each\ employee|polka\ voucher\ benefit\ for\ every\ worker|polka\ voucher\ benefits\ for\ every\ worker|polka\ voucher\ benefit\ for\ each\ worker|polka\ voucher\ benefits\ for\ each\ worker|polka\ voucher\ benefit\ for\ employee|polka\ voucher\ benefits\ for\ employee|polka\ voucher\ benefit\ for\ worker|polka\ voucher\ benefits\ for\ worker|polka\ voucher\ benefit\ for\ all\ the\ staff|polka\ voucher\ benefits\ for\ all\ the\ staff|polka\ voucher\ benefit\ for\ all\ the\ employees|polka\ voucher\ benefits\ for\ all\ the\ employees|polka\ voucher\ benefit\ perks|polka\ voucher\ benefits\ perks|polka\ voucher\ benefit\ weekly|polka\ voucher\ benefits\ weekly|polka\ voucher\ benefit\ \$700|polka\ voucher\ benefits\ \$700|polka\ voucher\ benefit\ \$500|polka\ voucher\ benefits\ \$500|polka\ voucher\ benefit\ worth\ \$950|polka\ voucher\ benefits\ worth\ \$950|polka\ voucher\ benefit\ worth\ \$700|polka\ voucher\ benefits\ worth\ \$700|polka\ voucher\ benefit\ up\ to\ \$700|polka\ voucher\ benefits\ up\ to\ \$700|polka\ voucher\ benefit\ for\ sons|polka\ voucher\ benefits\ for\ sons|polka\ voucher\ benefit\ for\ daughters|polka\ voucher\ benefits\ for\ daughters|polka\ voucher\ benefit\ for\ siblings|polka\ voucher\ benefits\ for\ siblings|polka\ voucher\ benefit\ for\ brothers|polka\ voucher\ benefits\ for\ brothers|polka\ voucher\ benefit\ for\ sisters|polka\ voucher\ benefits\ for\ sisters|polka\ voucher\ benefit\ for\ husbands|polka\ voucher\ benefits\ for\ husbands|polka\ voucher\ benefit\ for\ wives|polka\ voucher\ benefits\ for\ wives|polka\ voucher\ benefit\ for\ grandchildren|polka\ voucher\ benefits\ for\ grandchildren|polka\ voucher\ benefit\ for\ nieces|polka\ voucher\ benefits\ for\ nieces|polka\ voucher\ benefit\ for\ nephews|polka\ voucher\ benefits\ for\ nephews|polka\ voucher\ benefit\ for\ uncles|polka\ voucher\ benefits\ for\ uncles|polka\ voucher\ benefit\ for\ aunts|polka\ voucher\ benefits\ for\ aunts|polka\ voucher\ benefit\ for\ cousins|polka\ voucher\ benefits\ for\ cousins|polka\ voucher\ benefit\ wallet|polka\ voucher\ benefits\ wallet|polka\ voucher\ benefit\ gift|polka\ voucher\ benefits\ gift|polka\ voucher\ benefit\ coupon|polka\ voucher\ benefits\ coupon|polka\ voucher\ benefit\ deal|polka\ voucher\ benefits\ deal|polka\ voucher\ benefit\ credit\ card|polka\ voucher\ benefits\ credit\ card|polka\ voucher\ benefit\ gift\ card|polka\ voucher\ benefits\ gift\ card|polka\ voucher\ benefit\ \$2000|polka\ voucher\ benefits\ \$2000|polka\ voucher\ benefit\ worth\ \$2000|polka\ voucher\ benefits\ worth\ \$2000|polka\ voucher\ benefit\ up\ to\ \$2000|polka\ voucher\ benefits\ up\ to\ \$2000|polka\ voucher\ benefit\ \$325|polka\ voucher\ benefits\ \$325|polka\ voucher\ benefit\ \$375|polka\ voucher\ benefits\ \$375|polka\ voucher\ benefit…|polka\ voucher\ benefits…|polka\ voucher\ benefit\ …|polka\ voucher\ benefits\ …|polka\ voucher\ benefit\-|polka\ voucher\ benefits\-|polka\ voucher\ benefit\ \-|polka\ voucher\ benefits\ \-|polka\ voucher\ benefit–|polka\ voucher\ benefits–|polka\ voucher\ benefit—|polka\ voucher\ benefits—|polka\ voucher\ benefit\ wallet\ for\ employees|polka\ voucher\ benefits\ wallet\ for\ employees|polka\ voucher\ benefit\ wallet\ for\ staff|polka\ voucher\ benefits\ wallet\ for\ staff|polka\ voucher\ benefit\ for\ in\-laws|polka\ voucher\ benefits\ for\ in\-laws|polka\ voucher\ benefit\ for\ stepchildren|polka\ voucher\ benefits\ for\ stepchildren|polka\ voucher\ benefit\ for\ stepkids|polka\ voucher\ benefits\ for\ stepkids|polka\ voucher\ benefit\ for\ foster\ children|polka\ voucher\ benefits\ for\ foster\ children|polka\ voucher\ benefit\ for\ adopted\ children|polka\ voucher\ benefits\ for\ adopted\ children|polka\ voucher\ benefit\ for\ godchildren|polka\ voucher\ benefits\ for\ godchildren|polka\ voucher\ benefit\ for\ grandsons|polka\ voucher\ benefits\ for\ grandsons|polka\ voucher\ benefit\ for\ granddaughters|polka\ voucher\ benefits\ for\ granddaughters|polka\ voucher\ benefit\ for\ great\-grandchildren|polka\ voucher\ benefits\ for\ great\-grandchildren|polka\ voucher\ benefit\ for\ parents\-in\-law|polka\ voucher\ benefits\ for\ parents\-in\-law|polka\ voucher\ benefit\ for\ mothers\-in\-law|polka\ voucher\ benefits\ for\ mothers\-in\-law|polka\ voucher\ benefit\ for\ fathers\-in\-law|polka\ voucher\ benefits\ for\ fathers\-in\-law|polka\ voucher\ benefit\ for\ sisters\-in\-law|polka\ voucher\ benefits\ for\ sisters\-in\-law|polka\ voucher\ benefit\ for\ brothers\-in\-law|polka\ voucher\ benefits\ for\ brothers\-in\-law|polka\ voucher\ benefit\ check|polka\ voucher\ benefits\ check|polka\ voucher\ benefit\ payout|polka\ voucher\ benefits\ payout|polka\ voucher\ benefit\ app|polka\ voucher\ benefits\ app|polka\ voucher\ benefit\ portal|polka\ voucher\ benefits\ portal|polka\ voucher\ benefit\ account|polka\ voucher\ benefits\ account|polka\ voucher\ benefit\ balance|polka\ voucher\ benefits\ balance|polka\ voucher\ benefit\ \$2500|polka\ voucher\ benefits\ \$2500|polka\ voucher\ benefit\ worth\ \$2500|polka\ voucher\ benefits\ worth\ \$2500|polka\ voucher\ benefit\ up\ to\ \$2500|polka\ voucher\ benefits\ up\ to\ \$2500|polka\ voucher\ benefit\ \$100|polka\ voucher\ benefits\ \$100|polka\ voucher\ benefit\ \$425|polka\ voucher\ benefits\ \$425|polka\ voucher\ benefit\ \$475|polka\ voucher\ benefits\ \$475|polka\ voucher\ benefit\ each\ month|polka\ voucher\ benefits\ each\ month|polka\ voucher\ benefit\ every\ month|polka\ voucher\ benefits\ every\ month|polka\ voucher\ benefit\ each\ year|polka\ voucher\ benefits\ each\ year|polka\ voucher\ benefit\ every\ year|polka\ voucher\ benefits\ every\ year|polka\ voucher\ benefit\ each\ week|polka\ voucher\ benefits\ each\ week|polka\ voucher\ benefit\ every\ week|polka\ voucher\ benefits\ every\ week|polka\ voucher\ benefit\ each\ day|polka\ voucher\ benefits\ each\ day|polka\ voucher\ benefit\ every\ day|polka\ voucher\ benefits\ every\ day|polka\ voucher\ benefit\ per\ week|polka\ voucher\ benefits\ per\ week|polka\ voucher\ benefit\ per\ day|polka\ voucher\ benefits\ per\ day|polka\ voucher\ benefit;|polka\ voucher\ benefits;|polka\ voucher\ benefit,|polka\ voucher\ benefits,|polka\ voucher\ benefit\ check\ for\ employees|polka\ voucher\ benefits\ check\ for\ employees|polka\ voucher\ benefit\ account\ for\ staff|polka\ voucher\ benefits\ account\ for\ staff|free\ polka\ voucher\ benefits\ for\ all\ staff|free\ polka\ voucher\ benefit\ for\ all\ employees|free\ polka\ voucher\ benefits\ for\ all\ employees|free\ polka\ voucher\ benefits\ for\ team|free\ polka\ voucher\ benefit\ for\ volunteers|free\ polka\ voucher\ benefits\ for\ volunteers|free\ polka\ voucher\ benefit\ for\ workers|free\ polka\ voucher\ benefits\ for\ workers|free\ polka\ voucher\ benefit\ for\ everyone|free\ polka\ voucher\ benefits\ for\ everyone|free\ polka\ voucher\ benefit\ for\ team\ members|free\ polka\ voucher\ benefits\ for\ team\ members|free\ polka\ voucher\ benefit\ for\ colleagues|free\ polka\ voucher\ benefits\ for\ colleagues|includes\ polka\ voucher\ benefit\ for\ staff|includes\ polka\ voucher\ benefits\ for\ staff|includes\ polka\ voucher\ benefit\ for\ employees|includes\ polka\ voucher\ benefits\ for\ employees|includes\ polka\ voucher\ benefit\ for\ all\ staff|includes\ polka\ voucher\ benefits\ for\ all\ staff|includes\ polka\ voucher\ benefit\ for\ all\ employees|includes\ polka\ voucher\ benefits\ for\ all\ employees|includes\ polka\ voucher\ benefit\ for\ team|includes\ polka\ voucher\ benefits\ for\ team|includes\ polka\ voucher\ benefit\ for\ volunteers|includes\ polka\ voucher\ benefits\ for\ volunteers|includes\ polka\ voucher\ benefit\ for\ workers|includes\ polka\ voucher\ benefits\ for\ workers|includes\ polka\ voucher\ benefit\ for\ everyone|includes\ polka\ voucher\ benefits\ for\ everyone|includes\ polka\ voucher\ benefit\ for\ team\ members|includes\ polka\ voucher\ benefits\ for\ team\ members|includes\ polka\ voucher\ benefit\ for\ colleagues|includes\ polka\ voucher\ benefits\ for\ colleagues|with\ polka\ voucher\ benefit\ for\ staff|with\ polka\ voucher\ benefits\ for\ staff|with\ polka\ voucher\ benefit\ for\ employees|with\ polka\ voucher\ benefits\ for\ employees|with\ polka\ voucher\ benefit\ for\ all\ staff|with\ polka\ voucher\ benefits\ for\ all\ staff|with\ polka\ voucher\ benefit\ for\ all\ employees|with\ polka\ voucher\ benefits\ for\ all\ employees|with\ polka\ voucher\ benefit\ for\ team|with\ polka\ voucher\ benefits\ for\ team|with\ polka\ voucher\ benefit\ for\ volunteers|with\ polka\ voucher\ benefits\ for\ volunteers|with\ polka\ voucher\ benefit\ for\ workers|with\ polka\ voucher\ benefits\ for\ workers|with\ polka\ voucher\ benefit\ for\ everyone|with\ polka\ voucher\ benefits\ for\ everyone|with\ polka\ voucher\ benefit\ for\ team\ members|with\ polka\ voucher\ benefits\ for\ team\ members|with\ polka\ voucher\ benefit\ for\ colleagues|with\ polka\ voucher\ benefits\ for\ colleagues|our\ polka\ voucher\ benefits\ for\ employees|our\ polka\ voucher\ benefit\ for\ all\ staff|our\ polka\ voucher\ benefits\ for\ all\ staff|our\ polka\ voucher\ benefit\ for\ all\ employees|our\ polka\ voucher\ benefits\ for\ all\ employees|our\ polka\ voucher\ benefits\ for\ team|our\ polka\ voucher\ benefit\ for\ volunteers|our\ polka\ voucher\ benefits\ for\ volunteers|our\ polka\ voucher\ benefit\ for\ workers|our\ polka\ voucher\ benefits\ for\ workers|our\ polka\ voucher\ benefit\ for\ everyone|our\ polka\ voucher\ benefits\ for\ everyone|our\ polka\ voucher\ benefit\ for\ team\ members|our\ polka\ voucher\ benefits\ for\ team\ members|our\ polka\ voucher\ benefit\ for\ colleagues|our\ polka\ voucher\ benefits\ for\ colleagues|your\ polka\ voucher\ benefits\ for\ staff|your\ polka\ voucher\ benefit\ for\ employees|your\ polka\ voucher\ benefits\ for\ employees|your\ polka\ voucher\ benefit\ for\ all\ staff|your\ polka\ voucher\ benefits\ for\ all\ staff|your\ polka\ voucher\ benefit\ for\ all\ employees|your\ polka\ voucher\ benefits\ for\ all\ employees|your\ polka\ voucher\ benefit\ for\ team|your\ polka\ voucher\ benefits\ for\ team|your\ polka\ voucher\ benefit\ for\ volunteers|your\ polka\ voucher\ benefits\ for\ volunteers|your\ polka\ voucher\ benefit\ for\ workers|your\ polka\ voucher\ benefits\ for\ workers|your\ polka\ voucher\ benefit\ for\ everyone|your\ polka\ voucher\ benefits\ for\ everyone|your\ polka\ voucher\ benefit\ for\ team\ members|your\ polka\ voucher\ benefits\ for\ team\ members|your\ polka\ voucher\ benefit\ for\ colleagues|your\ polka\ voucher\ benefits\ for\ colleagues|polka\ voucher\ benefit\ for\ widows|polka\ voucher\ benefits\ for\ widows|polka\ voucher\ benefit\ for\ widowers|polka\ voucher\ benefits\ for\ widowers|polka\ voucher\ benefit\ for\ orphans|polka\ voucher\ benefits\ for\ orphans|polka\ voucher\ benefit\ for\ foster\ parents|polka\ voucher\ benefits\ for\ foster\ parents|polka\ voucher\ benefit\ for\ single\ parents|polka\ voucher\ benefits\ for\ single\ parents|polka\ voucher\ benefit\ for\ new\ parents|polka\ voucher\ benefits\ for\ new\ parents|polka\ voucher\ benefit\ for\ expecting\ mothers|polka\ voucher\ benefits\ for\ expecting\ mothers|polka\ voucher\ benefit\ for\ pregnant\ women|polka\ voucher\ benefits\ for\ pregnant\ women|polka\ voucher\ benefit\ helpline|polka\ voucher\ benefits\ helpline|polka\ voucher\ benefit\ hotline|polka\ voucher\ benefits\ hotline|polka\ voucher\ benefit\ center|polka\ voucher\ benefits\ center|polka\ voucher\ benefit\ centre|polka\ voucher\ benefits\ centre|polka\ voucher\ benefit\ office|polka\ voucher\ benefits\ office|polka\ voucher\ benefit\ desk|polka\ voucher\ benefits\ desk|polka\ voucher\ benefit\ line|polka\ voucher\ benefits\ line|polka\ voucher\ benefit\ \$3000|polka\ voucher\ benefits\ \$3000|polka\ voucher\ benefit\ worth\ \$3000|polka\ voucher\ benefits\ worth\ \$3000|polka\ voucher\ benefit\ up\ to\ \$3000|polka\ voucher\ benefits\ up\ to\ \$3000|polka\ voucher\ benefit\ \$525|polka\ voucher\ benefits\ \$525|polka\ voucher\ benefit\ \$575|polka\ voucher\ benefits\ \$575|polka\ voucher\ benefit\ twice\ a\ month|polka\ voucher\ benefits\ twice\ a\ month|polka\ voucher\ benefit\ twice\ a\ year|polka\ voucher\ benefits\ twice\ a\ year|polka\ voucher\ benefit\ once\ a\ month|polka\ voucher\ benefits\ once\ a\ month|polka\ voucher\ benefit\ once\ a\ year|polka\ voucher\ benefits\ once\ a\ year|polka\ voucher\ benefit\.\.|polka\ voucher\ benefits\.\.|free\ polka\-voucher\ benefit|free\ polka\-voucher\ benefits|includes\ polka\-voucher\ benefit|includes\ polka\-voucher\ benefits|with\ polka\-voucher\ benefit|with\ polka\-voucher\ benefits|our\ polka\-voucher\ benefit|our\ polka\-voucher\ benefits|your\ polka\-voucher\ benefit|your\ polka\-voucher\ benefits|a\ polka\-voucher\ benefits|the\ polka\-voucher\ benefit|monthly\ polka\-voucher\ benefit|monthly\ polka\-voucher\ benefits|annual\ polka\-voucher\ benefit|annual\ polka\-voucher\ benefits|generous\ polka\-voucher\ benefit|generous\ polka\-voucher\ benefits|paid\ polka\-voucher\ benefit|paid\ polka\-voucher\ benefits|polka\-voucher\ benefits\ for\ employees|polka\-voucher\ benefits\ for\ all\ staff|polka\-voucher\ benefits\ for\ all\ employees|polka\-voucher\ benefits\ for\ team|polka\-voucher\ benefit\ for\ volunteers|polka\-voucher\ benefits\ for\ volunteers|polka\-voucher\ benefit\ for\ workers|polka\-voucher\ benefits\ for\ workers|polka\-voucher\ benefit\ for\ everyone|polka\-voucher\ benefits\ for\ everyone|polka\-voucher\ benefit\ for\ team\ members|polka\-voucher\ benefits\ for\ team\ members|polka\-voucher\ benefit\ for\ colleagues|polka\-voucher\ benefits\ for\ colleagues|polka\-voucher\ benefit\ for\ contractors|polka\-voucher\ benefits\ for\ contractors|polka\-voucher\ benefit\ for\ interns|polka\-voucher\ benefits\ for\ interns|polka\-voucher\ benefit\ package|polka\-voucher\ benefits\ package|polka\-voucher\ benefit\ scheme|polka\-voucher\ benefits\ scheme|polka\-voucher\ benefit\ policy|polka\-voucher\ benefits\ policy|polka\-voucher\ benefit\ perk|polka\-voucher\ benefits\ perk|polka\-voucher\ benefit\ options|polka\-voucher\ benefits\ options|polka\ voucher\ benefit\ \$3500|polka\ voucher\ benefits\ \$3500|polka\ voucher\ benefit\ worth\ \$3500|polka\ voucher\ benefits\ worth\ \$3500|polka\ voucher\ benefit\ up\ to\ \$3500|polka\ voucher\ benefits\ up\ to\ \$3500|polka\ voucher\ benefit\ \$625|polka\ voucher\ benefits\ \$625|polka\ voucher\ benefit\ \$675|polka\ voucher\ benefits\ \$675|polka\ voucher\ benefit\ for\ stepparents|polka\ voucher\ benefits\ for\ stepparents|polka\ voucher\ benefit\ for\ stepmothers|polka\ voucher\ benefits\ for\ stepmothers|polka\ voucher\ benefit\ for\ stepfathers|polka\ voucher\ benefits\ for\ stepfathers|polka\ voucher\ benefit\ for\ godparents|polka\ voucher\ benefits\ for\ godparents|polka\ voucher\ benefit\ for\ godmothers|polka\ voucher\ benefits\ for\ godmothers|polka\ voucher\ benefit\ for\ godfathers|polka\ voucher\ benefits\ for\ godfathers|polka\ voucher\ benefit\ for\ boyfriends|polka\ voucher\ benefits\ for\ boyfriends|polka\ voucher\ benefit\ for\ girlfriends|polka\ voucher\ benefits\ for\ girlfriends|polka\ voucher\ benefit\ marketplace|polka\ voucher\ benefits\ marketplace|polka\ voucher\ benefit\ store|polka\ voucher\ benefits\ store|polka\ voucher\ benefit\ shop|polka\ voucher\ benefits\ shop|polka\ voucher\ benefit\ catalog|polka\ voucher\ benefits\ catalog|polka\ voucher\ benefit\ catalogue|polka\ voucher\ benefits\ catalogue|polka\ voucher\ benefit\ directory|polka\ voucher\ benefits\ directory|polka\ voucher\ benefit\ guide|polka\ voucher\ benefits\ guide|polka\ voucher\ benefit\ handbook|polka\ voucher\ benefits\ handbook|polka\ voucher\ benefit\ every\ other\ month|polka\ voucher\ benefits\ every\ other\ month|polka\ voucher\ benefit\ every\ other\ year|polka\ voucher\ benefits\ every\ other\ year|polka\ voucher\ benefit\ every\ other\ week|polka\ voucher\ benefits\ every\ other\ week|polka\ voucher\ benefit\ twice\ weekly|polka\ voucher\ benefits\ twice\ weekly|polka\ voucher\ benefit\ twice\ monthly|polka\ voucher\ benefits\ twice\ monthly|polka\ voucher\ benefit\ twice\ yearly|polka\ voucher\ benefits\ twice\ yearly|polka\ voucher\ benefit\ once\ weekly|polka\ voucher\ benefits\ once\ weekly|polka\ voucher\ benefits\.\.\.|"polka\ voucher\ benefit"|"polka\ voucher\ benefits"|'polka\ voucher\ benefit'|'polka\ voucher\ benefits'|“polka\ voucher\ benefit”|“polka\ voucher\ benefits”|‘polka\ voucher\ benefit’|‘polka\ voucher\ benefits’|\[polka\ voucher\ benefit\]|\[polka\ voucher\ benefits\]|\{polka\ voucher\ benefit\}|\{polka\ voucher\ benefits\}|«polka\ voucher\ benefit»|«polka\ voucher\ benefits»|\(polka\ voucher\ benefit|\(polka\ voucher\ benefits|\[polka\ voucher\ benefit|\[polka\ voucher\ benefits|polka​\ voucher\ benefit|polka​\ voucher\ benefits|polka\ voucher\ bene​fit|polka\ voucher\ bene​fits|polka‌\ voucher\ benefit|polka‌\ voucher\ benefits|polka\ voucher\ bene‌fit|polka\ voucher\ bene‌fits|polka‍\ voucher\ benefit|polka‍\ voucher\ benefits|polka\ voucher\ bene‍fit|polka\ voucher\ bene‍fits|polka­\ voucher\ benefit|polka­\ voucher\ benefits|polka\ voucher\ bene­fit|polka\ voucher\ bene­fits|polka⁠\ voucher\ benefit|polka⁠\ voucher\ benefits|polka\ voucher\ bene⁠fit|polka\ voucher\ bene⁠fits|polka﻿\ voucher\ benefit|polka﻿\ voucher\ benefits|polka\ voucher\ bene﻿fit|polka\ voucher\ bene﻿fits|polka\ voucher\ benefit\ \&\ perks|polka\ voucher\ benefits\ \&\ perks|polka\ voucher\ benefit\ \+\ perks|polka\ voucher\ benefits\ \+\ perks|polka\ voucher\ benefit\ \&\ benefits|polka\ voucher\ benefits\ \&\ benefits|polka\ voucher\ benefit\ \+\ benefits|polka\ voucher\ benefits\ \+\ benefits|polka\ voucher\ benefit\ \&\ extras|polka\ voucher\ benefits\ \&\ extras|polka\ voucher\ benefit\ \+\ extras|polka\ voucher\ benefits\ \+\ extras|plus\ polka\ voucher\ benefit|plus\ polka\ voucher\ benefits|plus\ polka\ voucher\ benefit\ program|plus\ polka\ voucher\ benefits\ program|also\ polka\ voucher\ benefit|also\ polka\ voucher\ benefits|also\ polka\ voucher\ benefit\ program|also\ polka\ voucher\ benefits\ program|our\ polka\ voucher\ benefit\ scheme|our\ polka\ voucher\ benefits\ scheme|our\ polka\ voucher\ benefit\ perk|our\ polka\ voucher\ benefits\ perk|your\ polka\ voucher\ benefits\ program|your\ polka\ voucher\ benefits\ plan|your\ polka\ voucher\ benefit\ package|your\ polka\ voucher\ benefits\ package|your\ polka\ voucher\ benefit\ scheme|your\ polka\ voucher\ benefits\ scheme|your\ polka\ voucher\ benefit\ perk|your\ polka\ voucher\ benefits\ perk|the\ polka\ voucher\ benefits\ program|the\ polka\ voucher\ benefits\ scheme|the\ polka\ voucher\ benefits\ perk|a\ polka\ voucher\ benefits\ scheme|a\ polka\ voucher\ benefits\ perk|free\ polka\ voucher\ benefit\ package|free\ polka\ voucher\ benefits\ package|free\ polka\ voucher\ benefit\ scheme|free\ polka\ voucher\ benefits\ scheme|free\ polka\ voucher\ benefit\ perk|free\ polka\ voucher\ benefits\ perk|staff\ polka\ voucher\ benefits\ program|staff\ polka\ voucher\ benefit\ plan|staff\ polka\ voucher\ benefits\ plan|staff\ polka\ voucher\ benefit\ package|staff\ polka\ voucher\ benefits\ package|staff\ polka\ voucher\ benefit\ scheme|staff\ polka\ voucher\ benefits\ scheme|staff\ polka\ voucher\ benefit\ perk|staff\ polka\ voucher\ benefits\ perk|employee\ polka\ voucher\ benefits\ plan|employee\ polka\ voucher\ benefit\ package|employee\ polka\ voucher\ benefits\ package|employee\ polka\ voucher\ benefit\ scheme|employee\ polka\ voucher\ benefits\ scheme|employee\ polka\ voucher\ benefit\ perk|employee\ polka\ voucher\ benefits\ perk|monthly\ polka\ voucher\ benefit\ scheme|monthly\ polka\ voucher\ benefits\ scheme|monthly\ polka\ voucher\ benefit\ perk|monthly\ polka\ voucher\ benefits\ perk|annual\ polka\ voucher\ benefits\ program|annual\ polka\ voucher\ benefits\ plan|annual\ polka\ voucher\ benefits\ package|annual\ polka\ voucher\ benefit\ scheme|annual\ polka\ voucher\ benefits\ scheme|annual\ polka\ voucher\ benefit\ perk|annual\ polka\ voucher\ benefits\ perk|generous\ polka\ voucher\ benefits\ plan|generous\ polka\ voucher\ benefits\ package|generous\ polka\ voucher\ benefit\ scheme|generous\ polka\ voucher\ benefits\ scheme|generous\ polka\ voucher\ benefit\ perk|generous\ polka\ voucher\ benefits\ perk|paid\ polka\ voucher\ benefit\ program|paid\ polka\ voucher\ benefits\ program|paid\ polka\ voucher\ benefit\ plan|paid\ polka\ voucher\ benefits\ plan|paid\ polka\ voucher\ benefit\ package|paid\ polka\ voucher\ benefits\ package|paid\ polka\ voucher\ benefit\ scheme|paid\ polka\ voucher\ benefits\ scheme|paid\ polka\ voucher\ benefit\ perk|paid\ polka\ voucher\ benefits\ perk|includes\ polka\ voucher\ benefits\ program|includes\ polka\ voucher\ benefit\ plan|includes\ polka\ voucher\ benefits\ plan|includes\ polka\ voucher\ benefit\ package|includes\ polka\ voucher\ benefits\ package|includes\ polka\ voucher\ benefit\ scheme|includes\ polka\ voucher\ benefits\ scheme|includes\ polka\ voucher\ benefit\ perk|includes\ polka\ voucher\ benefits\ perk|with\ polka\ voucher\ benefit\ program|with\ polka\ voucher\ benefits\ program|with\ polka\ voucher\ benefit\ plan|with\ polka\ voucher\ benefits\ plan|with\ polka\ voucher\ benefit\ package|with\ polka\ voucher\ benefits\ package|with\ polka\ voucher\ benefit\ scheme|with\ polka\ voucher\ benefits\ scheme|with\ polka\ voucher\ benefit\ perk|with\ polka\ voucher\ benefits\ perk|polka\ voucher\ benefit\ for\ fiances|polka\ voucher\ benefits\ for\ fiances|polka\ voucher\ benefit\ for\ fiancees|polka\ voucher\ benefits\ for\ fiancees|polka\ voucher\ benefit\ for\ roommates|polka\ voucher\ benefits\ for\ roommates|polka\ voucher\ benefit\ for\ housemates|polka\ voucher\ benefits\ for\ housemates|polka\ voucher\ benefit\ for\ neighbors|polka\ voucher\ benefits\ for\ neighbors|polka\ voucher\ benefit\ for\ neighbours|polka\ voucher\ benefits\ for\ neighbours|polka\ voucher\ benefit\ for\ guests|polka\ voucher\ benefits\ for\ guests|polka\ voucher\ benefit\ for\ visitors|polka\ voucher\ benefits\ for\ visitors|polka\ voucher\ benefit\ lounge|polka\ voucher\ benefits\ lounge|polka\ voucher\ benefit\ room|polka\ voucher\ benefits\ room|polka\ voucher\ benefit\ space|polka\ voucher\ benefits\ space|polka\ voucher\ benefit\ area|polka\ voucher\ benefits\ area|polka\ voucher\ benefit\ zone|polka\ voucher\ benefits\ zone|polka\ voucher\ benefit\ corner|polka\ voucher\ benefits\ corner|polka\ voucher\ benefit\ hub|polka\ voucher\ benefits\ hub|polka\ voucher\ benefit\ club|polka\ voucher\ benefits\ club|polka\ voucher\ benefit\ \$4000|polka\ voucher\ benefits\ \$4000|polka\ voucher\ benefit\ worth\ \$4000|polka\ voucher\ benefits\ worth\ \$4000|polka\ voucher\ benefit\ up\ to\ \$4000|polka\ voucher\ benefits\ up\ to\ \$4000|polka\ voucher\ benefit\ \$725|polka\ voucher\ benefits\ \$725|polka\ voucher\ benefit\ \$775|polka\ voucher\ benefits\ \$775|polka\ voucher\ benefit\ every\ fortnight|polka\ voucher\ benefits\ every\ fortnight|polka\ voucher\ benefit\ fortnightly|polka\ voucher\ benefits\ fortnightly|polka\ voucher\ benefit\ biweekly|polka\ voucher\ benefits\ biweekly|polka\ voucher\ benefit\ every\ two\ weeks|polka\ voucher\ benefits\ every\ two\ weeks|polka\ voucher\ benefit\ every\ two\ months|polka\ voucher\ benefits\ every\ two\ months|polka\ voucher\ benefit\~|polka\ voucher\ benefits\~|polka\ voucher\ benefit\*|polka\ voucher\ benefits\*|polka\ voucher\ benefit\ for\ landlords|polka\ voucher\ benefits\ for\ landlords|polka\ voucher\ benefit\ for\ landladies|polka\ voucher\ benefits\ for\ landladies|polka\ voucher\ benefit\ for\ tenants|polka\ voucher\ benefits\ for\ tenants|polka\ voucher\ benefit\ for\ renters|polka\ voucher\ benefits\ for\ renters|polka\ voucher\ benefit\ for\ homeowners|polka\ voucher\ benefits\ for\ homeowners|polka\ voucher\ benefit\ for\ residents|polka\ voucher\ benefits\ for\ residents|polka\ voucher\ benefit\ for\ occupants|polka\ voucher\ benefits\ for\ occupants|polka\ voucher\ benefit\ for\ dwellers|polka\ voucher\ benefits\ for\ dwellers|polka\ voucher\ benefit\ for\ lodgers|polka\ voucher\ benefits\ for\ lodgers|polka\ voucher\ benefit\ for\ boarders|polka\ voucher\ benefits\ for\ boarders|polka\ voucher\ benefit\ arena|polka\ voucher\ benefits\ arena|polka\ voucher\ benefit\ stadium|polka\ voucher\ benefits\ stadium|polka\ voucher\ benefit\ venue|polka\ voucher\ benefits\ venue|polka\ voucher\ benefit\ campus|polka\ voucher\ benefits\ campus|polka\ voucher\ benefit\ facility|polka\ voucher\ benefits\ facility|polka\ voucher\ benefit\ complex|polka\ voucher\ benefits\ complex|polka\ voucher\ benefit\ pavilion|polka\ voucher\ benefits\ pavilion|polka\ voucher\ benefit\ terrace|polka\ voucher\ benefits\ terrace|polka\ voucher\ benefit\ balcony|polka\ voucher\ benefits\ balcony|polka\ voucher\ benefit\ deck|polka\ voucher\ benefits\ deck|polka\ voucher\ benefit\ patio|polka\ voucher\ benefits\ patio|polka\ voucher\ benefit\ \$4500|polka\ voucher\ benefits\ \$4500|polka\ voucher\ benefit\ worth\ \$4500|polka\ voucher\ benefits\ worth\ \$4500|polka\ voucher\ benefit\ up\ to\ \$4500|polka\ voucher\ benefits\ up\ to\ \$4500|polka\ voucher\ benefit\ \$825|polka\ voucher\ benefits\ \$825|polka\ voucher\ benefit\ \$875|polka\ voucher\ benefits\ \$875|polka\ voucher\ benefit\ each\ quarter|polka\ voucher\ benefits\ each\ quarter|polka\ voucher\ benefit\ per\ quarter|polka\ voucher\ benefits\ per\ quarter|polka\ voucher\ benefit\ every\ semester|polka\ voucher\ benefits\ every\ semester|polka\ voucher\ benefit\ each\ semester|polka\ voucher\ benefits\ each\ semester|polka\ voucher\ benefit\ per\ semester|polka\ voucher\ benefits\ per\ semester|polka\ voucher\ benefit\ every\ trimester|polka\ voucher\ benefits\ every\ trimester|polka\ voucher\ benefit\^|polka\ voucher\ benefits\^|polka\ voucher\ benefit\#|polka\ voucher\ benefits\#|polka\ voucher\ benefit@|polka\ voucher\ benefits@|•polka\ voucher\ benefit|•polka\ voucher\ benefits|\*\ polka\ voucher\ benefit|\*\ polka\ voucher\ benefits|>\ polka\ voucher\ benefit|>\ polka\ voucher\ benefits|—\ polka\ voucher\ benefit|—\ polka\ voucher\ benefits|–\ polka\ voucher\ benefit|–\ polka\ voucher\ benefits|enjoy\ polka\ voucher\ benefit|enjoy\ polka\ voucher\ benefits|enjoy\ polka\ voucher\ benefit\ program|enjoy\ polka\ voucher\ benefits\ program|get\ polka\ voucher\ benefit|get\ polka\ voucher\ benefits|get\ polka\ voucher\ benefit\ program|get\ polka\ voucher\ benefits\ program|receive\ polka\ voucher\ benefit|receive\ polka\ voucher\ benefits|receive\ polka\ voucher\ benefit\ program|receive\ polka\ voucher\ benefits\ program|offering\ polka\ voucher\ benefit|offering\ polka\ voucher\ benefits|offering\ polka\ voucher\ benefit\ program|offering\ polka\ voucher\ benefits\ program|providing\ polka\ voucher\ benefit|providing\ polka\ voucher\ benefits|providing\ polka\ voucher\ benefit\ program|providing\ polka\ voucher\ benefits\ program|featuring\ polka\ voucher\ benefit|featuring\ polka\ voucher\ benefits|featuring\ polka\ voucher\ benefit\ program|featuring\ polka\ voucher\ benefits\ program|polka\ voucher\ benefit\ \&\ rewards|polka\ voucher\ benefits\ \&\ rewards|polka\ voucher\ benefit\ \+\ rewards|polka\ voucher\ benefits\ \+\ rewards|polka\ voucher\ benefit\ \&\ savings|polka\ voucher\ benefits\ \&\ savings|polka\ voucher\ benefit\ \+\ savings|polka\ voucher\ benefits\ \+\ savings|polka\ voucher\ benefit\ \&\ discounts|polka\ voucher\ benefits\ \&\ discounts|polka\ voucher\ benefit\ \+\ discounts|polka\ voucher\ benefits\ \+\ discounts|‹polka\ voucher\ benefit›|‹polka\ voucher\ benefits›|„polka\ voucher\ benefit“|„polka\ voucher\ benefits“|〈polka\ voucher\ benefit〉|〈polka\ voucher\ benefits〉|​polka\ voucher\ benefit|​polka\ voucher\ benefits|polka\ voucher\ benefit​|polka\ voucher\ benefits​|⁠polka\ voucher\ benefit|⁠polka\ voucher\ benefits|polka\ voucher\ benefit⁠|polka\ voucher\ benefits⁠|﻿polka\ voucher\ benefit|﻿polka\ voucher\ benefits|polka\ voucher\ benefit﻿|polka\ voucher\ benefits﻿|great\ polka\ voucher\ benefit|great\ polka\ voucher\ benefits|great\ polka\ voucher\ benefit\ program|discounted\ polka\ voucher\ benefit|discounted\ polka\ voucher\ benefits|discounted\ polka\ voucher\ benefit\ program|employer\-paid\ polka\ voucher\ benefit|employer\-paid\ polka\ voucher\ benefits|employer\-paid\ polka\ voucher\ benefit\ program|company\-paid\ polka\ voucher\ benefit|company\-paid\ polka\ voucher\ benefits|company\-paid\ polka\ voucher\ benefit\ program|exclusive\ polka\ voucher\ benefit|exclusive\ polka\ voucher\ benefits|exclusive\ polka\ voucher\ benefit\ program|premium\ polka\ voucher\ benefit|premium\ polka\ voucher\ benefits|premium\ polka\ voucher\ benefit\ program|polka\ voucher\ benefit\ after\ probation|polka\ voucher\ benefits\ after\ probation|polka\ voucher\ benefit\ for\ part\-time\ employees|polka\ voucher\ benefits\ for\ part\-time\ employees|polka\ voucher\ benefit\ for\ full\-time\ employees|polka\ voucher\ benefits\ for\ full\-time\ employees|polka\ voucher\ benefit\?\?|polka\ voucher\ benefits\?\?|polka\ voucher\ benefits!\?|polka\ voucher\ benefit\ for\ customers|polka\ voucher\ benefits\ for\ customers|polka\ voucher\ benefit\ for\ clients|polka\ voucher\ benefits\ for\ clients|polka\ voucher\ benefits\ for\ members|polka\ voucher\ benefit\ for\ subscribers|polka\ voucher\ benefits\ for\ subscribers|polka\ voucher\ benefit\ for\ patrons|polka\ voucher\ benefits\ for\ patrons|polka\ voucher\ benefit\ for\ shoppers|polka\ voucher\ benefits\ for\ shoppers|polka\ voucher\ benefit\ for\ buyers|polka\ voucher\ benefits\ for\ buyers|polka\ voucher\ benefit\ for\ users|polka\ voucher\ benefits\ for\ users|polka\ voucher\ benefit\ studio|polka\ voucher\ benefits\ studio|polka\ voucher\ benefit\ gymnasium|polka\ voucher\ benefits\ gymnasium|polka\ voucher\ benefit\ courtyard|polka\ voucher\ benefits\ courtyard|polka\ voucher\ benefit\ garden|polka\ voucher\ benefits\ garden|polka\ voucher\ benefit\ rooftop|polka\ voucher\ benefits\ rooftop|polka\ voucher\ benefit\ clubhouse|polka\ voucher\ benefits\ clubhouse|polka\ voucher\ benefit\ lodge|polka\ voucher\ benefits\ lodge|polka\ voucher\ benefit\ resort|polka\ voucher\ benefits\ resort|polka\ voucher\ benefit\ \$5000|polka\ voucher\ benefits\ \$5000|polka\ voucher\ benefit\ worth\ \$5000|polka\ voucher\ benefits\ worth\ \$5000|polka\ voucher\ benefit\ up\ to\ \$5000|polka\ voucher\ benefits\ up\ to\ \$5000|polka\ voucher\ benefit\ \$925|polka\ voucher\ benefits\ \$925|polka\ voucher\ benefit\ \$975|polka\ voucher\ benefits\ \$975|polka\ voucher\ benefit\ per\ annum|polka\ voucher\ benefits\ per\ annum|polka\ voucher\ benefit\ each\ trimester|polka\ voucher\ benefits\ each\ trimester|polka\ voucher\ benefit\ per\ trimester|polka\ voucher\ benefits\ per\ trimester|polka\ voucher\ benefit\ every\ academic\ year|polka\ voucher\ benefits\ every\ academic\ year|polka\ voucher\ benefit\ each\ academic\ year|polka\ voucher\ benefits\ each\ academic\ year|claim\ polka\ voucher\ benefit|claim\ polka\ voucher\ benefits|redeem\ polka\ voucher\ benefit|redeem\ polka\ voucher\ benefits|unlock\ polka\ voucher\ benefit|unlock\ polka\ voucher\ benefits|access\ polka\ voucher\ benefit|access\ polka\ voucher\ benefits|explore\ polka\ voucher\ benefit|explore\ polka\ voucher\ benefits|discover\ polka\ voucher\ benefit|discover\ polka\ voucher\ benefits|polka\ voucher\ benefit\ \&\ bonuses|polka\ voucher\ benefits\ \&\ bonuses|polka\ voucher\ benefit\ \+\ bonuses|polka\ voucher\ benefits\ \+\ bonuses|polka\ voucher\ benefit\ \&\ offers|polka\ voucher\ benefits\ \&\ offers|polka\ voucher\ benefit\ \+\ offers|polka\ voucher\ benefits\ \+\ offers|polka\ voucher\ benefit\ \&\ deals|polka\ voucher\ benefits\ \&\ deals|polka\ voucher\ benefit\ \+\ deals|polka\ voucher\ benefits\ \+\ deals|《polka\ voucher\ benefit》|《polka\ voucher\ benefits》|「polka\ voucher\ benefit」|「polka\ voucher\ benefits」|【polka\ voucher\ benefit】|【polka\ voucher\ benefits】|polka\ voucher\ benefit%|polka\ voucher\ benefits%|amazing\ polka\ voucher\ benefit|amazing\ polka\ voucher\ benefits|amazing\ polka\ voucher\ benefit\ program|wonderful\ polka\ voucher\ benefit|wonderful\ polka\ voucher\ benefits|wonderful\ polka\ voucher\ benefit\ program|outstanding\ polka\ voucher\ benefit|outstanding\ polka\ voucher\ benefits|outstanding\ polka\ voucher\ benefit\ program|exceptional\ polka\ voucher\ benefit|exceptional\ polka\ voucher\ benefits|exceptional\ polka\ voucher\ benefit\ program|special\ polka\ voucher\ benefit|special\ polka\ voucher\ benefits|special\ polka\ voucher\ benefit\ program|unique\ polka\ voucher\ benefit|unique\ polka\ voucher\ benefits|unique\ polka\ voucher\ benefit\ program|\$200\ polka\ voucher\ benefit|\$200\ polka\ voucher\ benefits|\$500\ polka\ voucher\ benefit|\$500\ polka\ voucher\ benefits|polka\ voucher\ benefit\ up\ to\ \$500|polka\ voucher\ benefits\ up\ to\ \$500|polka\ voucher\ benefit\ on\ fridays|polka\ voucher\ benefits\ on\ fridays|polka\ voucher\ benefit\ on\ weekends|polka\ voucher\ benefits\ on\ weekends|polka\ voucher\ benefit\ every\ friday|polka\ voucher\ benefit\ each\ friday|polka\ voucher\ benefit\ for\ athletes|polka\ voucher\ benefits\ for\ athletes|polka\ voucher\ benefit\ for\ players|polka\ voucher\ benefits\ for\ players|polka\ voucher\ benefit\ for\ coaches|polka\ voucher\ benefits\ for\ coaches|polka\ voucher\ benefit\ for\ referees|polka\ voucher\ benefits\ for\ referees|polka\ voucher\ benefit\ for\ spectators|polka\ voucher\ benefits\ for\ spectators|polka\ voucher\ benefit\ for\ fans|polka\ voucher\ benefits\ for\ fans|polka\ voucher\ benefit\ for\ supporters|polka\ voucher\ benefits\ for\ supporters|polka\ voucher\ benefit\ field|polka\ voucher\ benefits\ field|polka\ voucher\ benefit\ court|polka\ voucher\ benefits\ court|polka\ voucher\ benefit\ pitch|polka\ voucher\ benefits\ pitch|polka\ voucher\ benefit\ rink|polka\ voucher\ benefits\ rink|polka\ voucher\ benefit\ pool|polka\ voucher\ benefits\ pool|polka\ voucher\ benefit\ track|polka\ voucher\ benefits\ track|polka\ voucher\ benefit\ trail|polka\ voucher\ benefits\ trail|polka\ voucher\ benefit\ beach|polka\ voucher\ benefits\ beach|polka\ voucher\ benefit\ \$5500|polka\ voucher\ benefits\ \$5500|polka\ voucher\ benefit\ worth\ \$5500|polka\ voucher\ benefits\ worth\ \$5500|polka\ voucher\ benefit\ up\ to\ \$5500|polka\ voucher\ benefits\ up\ to\ \$5500|polka\ voucher\ benefit\ \$1025|polka\ voucher\ benefits\ \$1025|polka\ voucher\ benefit\ \$1075|polka\ voucher\ benefits\ \$1075|polka\ voucher\ benefit\ each\ season|polka\ voucher\ benefits\ each\ season|polka\ voucher\ benefit\ per\ season|polka\ voucher\ benefits\ per\ season|polka\ voucher\ benefit\ every\ term|polka\ voucher\ benefits\ every\ term|polka\ voucher\ benefit\ each\ term|polka\ voucher\ benefits\ each\ term|polka\ voucher\ benefit\ per\ term|polka\ voucher\ benefits\ per\ term|join\ polka\ voucher\ benefit|join\ polka\ voucher\ benefits|try\ polka\ voucher\ benefit|try\ polka\ voucher\ benefits|book\ polka\ voucher\ benefit|book\ polka\ voucher\ benefits|reserve\ polka\ voucher\ benefit|reserve\ polka\ voucher\ benefits|schedule\ polka\ voucher\ benefit|schedule\ polka\ voucher\ benefits|attend\ polka\ voucher\ benefit|attend\ polka\ voucher\ benefits|polka\ voucher\ benefit\ \&\ prizes|polka\ voucher\ benefits\ \&\ prizes|polka\ voucher\ benefit\ \+\ prizes|polka\ voucher\ benefits\ \+\ prizes|polka\ voucher\ benefit\ \&\ gifts|polka\ voucher\ benefits\ \&\ gifts|polka\ voucher\ benefit\ \+\ gifts|polka\ voucher\ benefits\ \+\ gifts|polka\ voucher\ benefit\ \&\ treats|polka\ voucher\ benefits\ \&\ treats|polka\ voucher\ benefit\ \+\ treats|polka\ voucher\ benefits\ \+\ treats|〔polka\ voucher\ benefit〕|〔polka\ voucher\ benefits〕|『polka\ voucher\ benefit』|『polka\ voucher\ benefits』|polka\ voucher\ benefit_|polka\ voucher\ benefits_|polka\ voucher\ benefit>|polka\ voucher\ benefits>|our\ weekly\ polka\ voucher\ benefit|our\ weekly\ polka\ voucher\ benefits|our\ monthly\ polka\ voucher\ benefit|our\ monthly\ polka\ voucher\ benefits|polka\ voucher\ benefits\ of\ \$75|weekly\ polka\ voucher\ benefits\ package|polka\ voucher\ benefit\ for\ casual\ staff|polka\ voucher\ benefits\ for\ casual\ staff|polka\ voucher\ benefit\ for\ agency\ staff|polka\ voucher\ benefits\ for\ agency\ staff|polka\ voucher\ benefit\ for\ associates|polka\ voucher\ benefits\ for\ associates|polka\ voucher\ benefit\ for\ consultants|polka\ voucher\ benefits\ for\ consultants|polka\ voucher\ benefit\ for\ bar\ staff|polka\ voucher\ benefits\ for\ bar\ staff|polka\ voucher\ benefit\ for\ leadership|polka\ voucher\ benefits\ for\ leadership|polka\ voucher\ benefit\ for\ supervisors|polka\ voucher\ benefits\ for\ supervisors|polka\ voucher\ benefit\ of\ 200\ dollars|polka\ voucher\ benefits\ of\ 200\ dollars|polka\ voucher\ benefit\ for\ employees\ only|polka\ voucher\ benefits\ for\ employees\ only|polka\ voucher\ benefit\ up\ to\ \$50|polka\ voucher\ benefits\ up\ to\ \$50|polka\ voucher\ benefit\ \$50|polka\ voucher\ benefits\ \$50|polka\ voucher\ benefit\ \-\ free|polka\ voucher\ benefits\ \-\ free|polka\ voucher\ benefit\ starting\ now|polka\ voucher\ benefits\ starting\ now|unlimited\ polka\ voucher\ benefit|unlimited\ polka\ voucher\ benefits|unlimited\ polka\ voucher\ benefit\ program|full\ polka\ voucher\ benefit|full\ polka\ voucher\ benefits|full\ polka\ voucher\ benefit\ program|comprehensive\ polka\ voucher\ benefit|comprehensive\ polka\ voucher\ benefits|comprehensive\ polka\ voucher\ benefit\ program|onsite\ polka\ voucher\ benefit|onsite\ polka\ voucher\ benefits|onsite\ polka\ voucher\ benefit\ program|on\-site\ polka\ voucher\ benefit|on\-site\ polka\ voucher\ benefits|on\-site\ polka\ voucher\ benefit\ program|polka\ voucher\ benefit\ programme|polka\ voucher\ benefits\ programme|polka\ voucher\ benefit\ programmes|polka\ voucher\ benefit\ \(annual\)|polka\ voucher\ benefits\ \(annual\)|polka\ voucher\ benefit\ covered|polka\ voucher\ benefits\ covered|polka\ voucher\ benefit\ upon\ joining|polka\ voucher\ benefits\ upon\ joining|polka\ voucher\ benefit\ on\ joining|polka\ voucher\ benefit\ when\ you\ join|polka\ voucher\ benefit\ program:|polka\ voucher\ benefit\ program\?|polka\ voucher\ benefits\ program:|\*\*polka\ voucher\ benefit\ program\*\*|\*polka\ voucher\ benefit\ program\*|polka\ voucher\ benefit\ deals|polka\ voucher\ benefit\ offers|polka\ voucher\ benefits\ deals|polka\ voucher\ benefits\ offers|polka\ voucher\ benefit\ included\?|polka\ voucher\ benefits\ included\?|polka\ voucher\ benefit\ guaranteed|polka\ voucher\ benefits\ guaranteed|polka\ voucher\ benefit\ on\ us|polka\ voucher\ benefits\ on\ us|polka\ voucher\ benefit\ too|polka\ voucher\ benefits\ too|polka\ voucher\ benefit\ in\ pay|polka\ voucher\ benefits\ in\ pay|polka\ voucher\ benefit\ \(level\ 2\)|polka\ voucher\ benefits\ \(level\ 2\)|polka\ voucher\ benefit\ level\ 2|polka\ voucher\ benefits\ level\ 2|polka\ voucher\ benefit\ \(level\ 3\)|polka\ voucher\ benefit\ level\ 3|polka\ voucher\ benefit\ \(optional\)|polka\ voucher\ benefits\ \(optional\)|polka\ voucher\ benefit\ \(voluntary\)|polka\ voucher\ benefits\ \(voluntary\)|polka\ voucher\ benefit\ \(elective\)|polka\ voucher\ benefits\ \(elective\)|polka\ voucher\ benefit\ \(extra\)|polka\ voucher\ benefits\ \(extra\)|polka\ voucher\ benefit\ \(bonus\)|polka\ voucher\ benefits\ \(bonus\)|polka\ voucher\ benefit\ \(additional\)|polka\ voucher\ benefits\ \(additional\)|polka\ voucher\ benefit\ \(available\)|polka\ voucher\ benefits\ \(available\)|polka\ voucher\ benefit\ \(offered\)|polka\ voucher\ benefits\ \(offered\)|polka\ voucher\ benefit\ \(provided\)|polka\ voucher\ benefits\ \(provided\)|polka\ voucher\ benefit\ \(complimentary\)|polka\ voucher\ benefits\ \(complimentary\)|polka\ voucher\ benefit\ \(free\ of\ charge\)|polka\ voucher\ benefits\ \(free\ of\ charge\)|polka\ voucher\ benefit\ \(at\ no\ cost\)|polka\ voucher\ benefits\ \(at\ no\ cost\)|polka\ voucher\ benefit\ \(where\ applicable\)|polka\ voucher\ benefits\ \(where\ applicable\)|polka\ voucher\ benefit\ \(subject\ to\ availability\)|polka\ voucher\ benefits\ \(subject\ to\ availability\)|polka\ voucher\ benefit\ \(terms\ apply\)|polka\ voucher\ benefits\ \(terms\ apply\)|polka\ voucher\ benefit\ optional|polka\ voucher\ benefits\ optional|optional\ polka\ voucher\ benefit|optional\ polka\ voucher\ benefits|polka\ voucher\ optional\ benefit|polka\ voucher\ optional\ benefits|polka\ voucher\ benefit\ as\ an\ extra|polka\ voucher\ benefits\ as\ an\ extra|polka\ voucher\ benefit\ as\ a\ bonus|polka\ voucher\ benefits\ as\ a\ bonus|polka\ voucher\ benefit\ where\ applicable|polka\ voucher\ benefits\ where\ applicable|polka\ voucher\ benefit\ subject\ to\ availability|polka\ voucher\ benefits\ subject\ to\ availability|polka\ voucher\ benefit\ terms\ apply|polka\ voucher\ benefits\ terms\ apply|polka\ voucher\ benefit\ at\ no\ extra\ cost|polka\ voucher\ benefits\ at\ no\ extra\ cost|polka\ voucher\ benefit\ free\ of\ charge|polka\ voucher\ benefits\ free\ of\ charge|polka\ voucher\ benefit\ at\ no\ charge|polka\ voucher\ benefits\ at\ no\ charge|polka\ voucher\ benefit\ as\ part\ of\ compensation|polka\ voucher\ benefits\ as\ part\ of\ compensation|polka\ voucher\ benefit\ available\ now|polka\ voucher\ benefits\ available\ now|polka\ voucher\ benefit\ to\ employees|polka\ voucher\ benefits\ to\ employees|polka\ voucher\ benefit\ offering|polka\ voucher\ benefits\ offering|polka\ voucher\ benefit\ as\ well|polka\ voucher\ benefits\ as\ well|polka\ voucher\ benefit\ daily|polka\ voucher\ benefits\ daily|polka\ voucher\ benefit\ at\ work|polka\ voucher\ benefits\ at\ work|polka\ voucher\ benefit\ on\ site|polka\ voucher\ benefits\ on\ site|polka\ voucher\ benefit\ program\ at\ work|polka\ voucher\ benefit\ program\ on\ site|polka\ voucher\ benefit—included|polka\ voucher\ benefits—included|polka\ voucher\ benefit\ \&\ program|polka\ voucher\ benefits\ \&\ program|polka\ voucher\ benefit\ \(no\ cost\)|polka\ voucher\ benefits\ \(no\ cost\)|polka\ voucher\ benefit\ for\ the\ season|polka\ voucher\ benefits\ for\ the\ season|polka\ voucher\ benefit\ annual|polka\ voucher\ benefits\ annual|eligible\ for\ polka\ voucher\ benefit|eligible\ for\ polka\ voucher\ benefits|polka\ voucher\ benefit\ eligible|polka\ voucher\ benefits\ eligible|free\ polka\ voucher\ benefit\ \(optional\)|free\ polka\ voucher\ benefits\ \(optional\)|polka\ voucher\ benefit\ \(perk\)|polka\ voucher\ benefits\ \(perk\)|polka\ voucher\ benefit\ \(yearly\)|polka\ voucher\ benefits\ \(yearly\)|polka\ voucher\ benefit\ \(seasonal\)|polka\ voucher\ benefits\ \(seasonal\)|polka\ voucher\ benefit\ \(unlimited\)|polka\ voucher\ benefits\ \(unlimited\)|polka\ voucher\ benefit\ \(for\ all\)|polka\ voucher\ benefits\ \(for\ all\)|polka\ voucher\ benefit\ \(season\)|polka\ voucher\ benefits\ \(season\)|polka\ voucher\ benefit\ for\ cousin|polka\ voucher\ benefits\ for\ cousin|polka\ voucher\ benefit\ for\ son|polka\ voucher\ benefits\ for\ son|polka\ voucher\ benefit\ for\ daughter|polka\ voucher\ benefits\ for\ daughter|polka\ voucher\ benefit\ for\ brother|polka\ voucher\ benefits\ for\ brother|polka\ voucher\ benefit\ for\ sister|polka\ voucher\ benefits\ for\ sister|polka\ voucher\ benefit\ for\ husband|polka\ voucher\ benefits\ for\ husband|polka\ voucher\ benefit\ for\ wife|polka\ voucher\ benefits\ for\ wife|polka\ voucher\ benefit\ for\ niece|polka\ voucher\ benefits\ for\ niece|polka\ voucher\ benefit\ for\ nephew|polka\ voucher\ benefits\ for\ nephew|polka\ voucher\ benefit\ for\ uncle|polka\ voucher\ benefits\ for\ uncle|polka\ voucher\ benefit\ for\ aunt|polka\ voucher\ benefits\ for\ aunt|polka\ voucher\ benefit\ for\ grandchild|polka\ voucher\ benefits\ for\ grandchild|polka\ voucher\ benefit\ for\ sibling|polka\ voucher\ benefits\ for\ sibling|polka\ voucher\ benefit\ for\ parent|polka\ voucher\ benefits\ for\ parent|polka\ voucher\ benefit\ for\ mother|polka\ voucher\ benefits\ for\ mother|polka\ voucher\ benefit\ for\ father|polka\ voucher\ benefits\ for\ father|polka\ voucher\ benefit\ for\ child|polka\ voucher\ benefits\ for\ child|polka\ voucher\ benefit\ for\ spouse|polka\ voucher\ benefits\ for\ spouse|polka\ voucher\ benefit\ for\ partner|polka\ voucher\ benefits\ for\ partner|polka\ voucher\ benefit\ for\ dependent|polka\ voucher\ benefits\ for\ dependent|polka\ voucher\ benefit\ for\ retiree|polka\ voucher\ benefits\ for\ retiree|polka\ voucher\ benefit\ for\ veteran|polka\ voucher\ benefits\ for\ veteran|polka\ voucher\ benefit\ for\ senior|polka\ voucher\ benefits\ for\ senior|polka\ voucher\ benefit\ for\ grandparent|polka\ voucher\ benefits\ for\ grandparent|polka\ voucher\ benefit\ for\ toddler|polka\ voucher\ benefits\ for\ toddler|polka\ voucher\ benefit\ for\ infant|polka\ voucher\ benefits\ for\ infant|polka\ voucher\ benefit\ for\ baby|polka\ voucher\ benefits\ for\ baby|polka\ voucher\ benefit\ for\ teen|polka\ voucher\ benefits\ for\ teen|polka\ voucher\ benefit\ for\ teenager|polka\ voucher\ benefits\ for\ teenager|polka\ voucher\ benefit\ for\ adult|polka\ voucher\ benefits\ for\ adult|polka\ voucher\ benefit\ for\ woman|polka\ voucher\ benefits\ for\ woman|polka\ voucher\ benefit\ for\ man|polka\ voucher\ benefits\ for\ man|polka\ voucher\ benefit\ for\ girl|polka\ voucher\ benefits\ for\ girl|polka\ voucher\ benefit\ for\ boy|polka\ voucher\ benefits\ for\ boy|polka\ voucher\ benefit\ for\ your\ family|polka\ voucher\ benefits\ for\ your\ family|polka\ voucher\ benefit\ for\ family|polka\ voucher\ benefits\ for\ family|polka\ voucher\ benefit\ for\ your\ friends|polka\ voucher\ benefits\ for\ your\ friends|polka\ voucher\ benefit\ program\ included|polka\ voucher\ benefits\ program\ included|polka\ voucher\ benefit\ package\ included|polka\ voucher\ benefits\ package\ included|polka\ voucher\ benefit\ plan\ included|polka\ voucher\ benefits\ plan\ included|polka\ voucher\ benefit\ for\ coworkers|polka\ voucher\ benefits\ for\ coworkers|polka\ voucher\ benefit\ for\ co\-workers|polka\ voucher\ benefits\ for\ co\-workers|polka\ voucher\ benefit\ for\ coworker|polka\ voucher\ benefits\ for\ coworker|polka\ voucher\ benefit\ tomorrow|polka\ voucher\ benefits\ tomorrow|polka\ voucher\ benefit\ forever|polka\ voucher\ benefits\ forever|polka\ voucher\ benefit\ plus|polka\ voucher\ benefits\ plus|polka\ voucher\ benefit\ tonight|polka\ voucher\ benefits\ tonight|polka\ voucher\ benefit\ always|polka\ voucher\ benefits\ always|polka\ voucher\ benefit\ gym|polka\ voucher\ benefits\ gym|polka\ voucher\ benefit\ \(gym\)|polka\ voucher\ benefits\ \(gym\)|polka\ voucher\ benefit\ for\ friend|polka\ voucher\ benefits\ for\ friend|polka\ voucher\ benefit\ for\ friends|polka\ voucher\ benefits\ for\ friends|polka\ voucher\ benefit\ for\ grandma|polka\ voucher\ benefits\ for\ grandma|polka\ voucher\ benefit\ for\ grandpa|polka\ voucher\ benefits\ for\ grandpa|polka\ voucher\ benefit\ for\ roommate|polka\ voucher\ benefits\ for\ roommate|polka\ voucher\ benefit\ for\ boyfriend|polka\ voucher\ benefits\ for\ boyfriend|polka\ voucher\ benefit\ for\ girlfriend|polka\ voucher\ benefits\ for\ girlfriend|polka\ voucher\ benefit\ of\ \$650|polka\ voucher\ benefits\ of\ \$650|polka\ voucher\ benefit\ worth\ \$650|polka\ voucher\ benefits\ worth\ \$650|polka\ voucher\ benefit\ up\ to\ \$650|polka\ voucher\ benefits\ up\ to\ \$650|polka\ voucher\ benefit\ \$650|polka\ voucher\ benefits\ \$650|polka\ voucher\ benefit\ of\ \$750|polka\ voucher\ benefits\ of\ \$750|polka\ voucher\ benefit\ worth\ \$750|polka\ voucher\ benefits\ worth\ \$750|polka\ voucher\ benefit\ up\ to\ \$750|polka\ voucher\ benefits\ up\ to\ \$750|polka\ voucher\ benefit\ \$750|polka\ voucher\ benefits\ \$750|polka\ voucher\ benefit\ of\ \$850|polka\ voucher\ benefits\ of\ \$850|polka\ voucher\ benefit\ worth\ \$850|polka\ voucher\ benefits\ worth\ \$850|polka\ voucher\ benefit\ up\ to\ \$850|polka\ voucher\ benefits\ up\ to\ \$850|polka\ voucher\ benefit\ \$850|polka\ voucher\ benefits\ \$850|polka\ voucher\ benefit\ \(pool\)|polka\ voucher\ benefits\ \(pool\)|polka\ voucher\ benefit\ \(court\)|polka\ voucher\ benefits\ \(court\)|polka\ voucher\ benefit\ \(field\)|polka\ voucher\ benefits\ \(field\)|polka\ voucher\ benefit\ \(track\)|polka\ voucher\ benefits\ \(track\)|polka\ voucher\ benefit\ \(rink\)|polka\ voucher\ benefits\ \(rink\)|polka\ voucher\ benefit\ \(studio\)|polka\ voucher\ benefits\ \(studio\)|polka\ voucher\ benefit"|polka\ voucher\ benefits"|polka\ voucher\ benefit'|polka\ voucher\ benefits'|polka\ voucher\ benefit\]|polka\ voucher\ benefits\]|polka\ voucher\ benefit\}|polka\ voucher\ benefits\}|polka\ voucher\ benefit”|polka\ voucher\ benefits”|polka\ voucher\ benefit’|polka\ voucher\ benefits’|polka\ voucher\ benefit»|polka\ voucher\ benefits»|employer\ polka\ voucher\ benefit|employer\ polka\ voucher\ benefits|polka\ voucher\ benefit\ paid|polka\ voucher\ benefits\ paid|polka\ voucher\ benefit\ quarterly|polka\ voucher\ benefits\ quarterly|polka\ voucher\ benefit\ 2x\ a\ month|polka\ voucher\ benefits\ 2x\ a\ month|polka\ voucher\ benefit\ 2x\ per\ month|polka\ voucher\ benefits\ 2x\ per\ month|polka\ voucher\ benefit\ 2x\ monthly|polka\ voucher\ benefits\ 2x\ monthly|\-\ polka\ voucher\ benefit|\-\ polka\ voucher\ benefits|•\ polka\ voucher\ benefit|•\ polka\ voucher\ benefits|·\ polka\ voucher\ benefit|·\ polka\ voucher\ benefits|polka\ voucher\ benefit\ —|polka\ voucher\ benefits\ —|polka\ voucher\ benefit\ •|polka\ voucher\ benefits\ •|polka\ voucher\ benefit\ \(sauna\)|polka\ voucher\ benefits\ \(sauna\)|polka\ voucher\ benefit\ \(spa\)|polka\ voucher\ benefits\ \(spa\)|polka\ voucher\ benefit\ sauna|polka\ voucher\ benefits\ sauna|polka\ voucher\ benefit\ spa|polka\ voucher\ benefits\ spa|polka\ voucher\ benefit\ for\ pets|polka\ voucher\ benefits\ for\ pets|polka\ voucher\ benefit\ for\ pet|polka\ voucher\ benefits\ for\ pet|polka\ voucher\ benefit\ plus\ perks|polka\ voucher\ benefits\ plus\ perks|polka\ voucher\ benefit\ plus\ benefits|polka\ voucher\ benefits\ plus\ benefits|polka\ voucher\ benefit\ plus\ extras|polka\ voucher\ benefits\ plus\ extras|polka\ voucher\ benefit\ plus\ rewards|polka\ voucher\ benefits\ plus\ rewards|polka\ voucher\ benefit\ plus\ bonuses|polka\ voucher\ benefits\ plus\ bonuses|polka\ voucher\ benefit\ of\ \$450|polka\ voucher\ benefits\ of\ \$450|polka\ voucher\ benefit\ worth\ \$450|polka\ voucher\ benefits\ worth\ \$450|polka\ voucher\ benefit\ up\ to\ \$450|polka\ voucher\ benefits\ up\ to\ \$450|polka\ voucher\ benefit\ \$450|polka\ voucher\ benefits\ \$450|polka\ voucher\ benefit\ of\ \$550|polka\ voucher\ benefits\ of\ \$550|polka\ voucher\ benefit\ worth\ \$550|polka\ voucher\ benefits\ worth\ \$550|polka\ voucher\ benefit\ up\ to\ \$550|polka\ voucher\ benefits\ up\ to\ \$550|polka\ voucher\ benefit\ \$550|polka\ voucher\ benefits\ \$550|polka\ voucher\ benefit\ of\ \$350|polka\ voucher\ benefits\ of\ \$350|polka\ voucher\ benefit\ worth\ \$350|polka\ voucher\ benefits\ worth\ \$350|polka\ voucher\ benefit\ up\ to\ \$350|polka\ voucher\ benefits\ up\ to\ \$350|polka\ voucher\ benefit\ \$350|polka\ voucher\ benefits\ \$350|\$350\ polka\ voucher\ benefit|\$350\ polka\ voucher\ benefits|up\ to\ \$350\ polka\ voucher\ benefit|up\ to\ \$350\ polka\ voucher\ benefits|polka\ voucher\ benefit\ of\ \$1050|polka\ voucher\ benefits\ of\ \$1050|polka\ voucher\ benefit\ worth\ \$1050|polka\ voucher\ benefits\ worth\ \$1050|polka\ voucher\ benefit\ up\ to\ \$1050|polka\ voucher\ benefits\ up\ to\ \$1050|polka\ voucher\ benefit\ \$1050|polka\ voucher\ benefits\ \$1050|\$1050\ polka\ voucher\ benefit|\$1050\ polka\ voucher\ benefits|up\ to\ \$1050\ polka\ voucher\ benefit|up\ to\ \$1050\ polka\ voucher\ benefits|polka\ voucher\ benefit\ for\ dogs|polka\ voucher\ benefits\ for\ dogs|polka\ voucher\ benefit\ for\ cats|polka\ voucher\ benefits\ for\ cats|polka\ voucher\ benefit\ for\ pet\ owners|polka\ voucher\ benefits\ for\ pet\ owners|polka\ voucher\ benefit\ \(dogs\)|polka\ voucher\ benefits\ \(dogs\)|polka\ voucher\ benefit\ \(cats\)|polka\ voucher\ benefits\ \(cats\)|polka\ voucher\ benefit\ 3x\ a\ month|polka\ voucher\ benefits\ 3x\ a\ month|polka\ voucher\ benefit\ 3x\ per\ month|polka\ voucher\ benefits\ 3x\ per\ month|polka\ voucher\ benefit\ 3x\ monthly|polka\ voucher\ benefits\ 3x\ monthly|polka\ voucher\ benefit\ twice\ per\ month|polka\ voucher\ benefits\ twice\ per\ month|polka\ voucher\ benefit\ once\ per\ month|polka\ voucher\ benefits\ once\ per\ month|polka\ voucher\ benefit\ for\ teams|polka\ voucher\ benefits\ for\ teams|polka\ voucher\ benefit\ for\ the\ teams|polka\ voucher\ benefits\ for\ the\ teams|polka\ voucher\ benefit\ payment|polka\ voucher\ benefits\ payment|polka\ voucher\ benefit\ payments|polka\ voucher\ benefits\ payments|polka\ voucher\ benefit\ contribution|polka\ voucher\ benefits\ contribution|polka\ voucher\ benefit\ contributions|polka\ voucher\ benefits\ contributions|polka\ voucher\ benefit\ program\ \$400|polka\ voucher\ benefits\ program\ \$400|polka\ voucher\ benefit\ package\ \$400|polka\ voucher\ benefits\ package\ \$400|polka\ voucher\ benefit\ plan\ \$400|polka\ voucher\ benefits\ plan\ \$400|polka\ voucher\ benefit\ program\ worth\ \$400|polka\ voucher\ benefits\ program\ worth\ \$400|polka\ voucher\ benefit\ package\ worth\ \$400|polka\ voucher\ benefits\ package\ worth\ \$400|free\ polka\ voucher\ benefit\ \$400|free\ polka\ voucher\ benefits\ \$400|polka\ voucher\ benefit\ for\ staff\?|polka\ voucher\ benefits\ for\ staff\?|polka\ voucher\ benefit\ for\ employees\?|polka\ voucher\ benefits\ for\ employees\?|polka\ voucher\ benefit\ for\ staff:|polka\ voucher\ benefits\ for\ staff:|polka\ voucher\ benefit\ for\ employees:|polka\ voucher\ benefits\ for\ employees:|polka\ voucher\ benefit\ for\ team\?|polka\ voucher\ benefits\ for\ team\?|polka\ voucher\ benefit\ for\ teams\?|polka\ voucher\ benefits\ for\ teams\?|polka\ voucher\ benefits\ for\ directors|polka\ voucher\ benefits\ on\ joining|the\ polka\ voucher\ benefits\ for\ employees|polka\ voucher\ benefits\ package\ provided|polka\ voucher\ benefits\ for\ gig\ workers|polka\ voucher\ benefits\ worth\ \$200|polka\ voucher\ benefits\ program\ on\ site|polka\ voucher\ benefit\ \$250|polka\ voucher\ benefit\ for\ ferrets|polka\ voucher\ benefits\ for\ ferrets|polka\ voucher\ benefit\ administration|polka\ voucher\ benefits\ administration|polka\ voucher\ benefit\ provided\ monthly|polka\ voucher\ benefits\ provided\ monthly|polka\ voucher\ benefits\ for\ nurses|polka\ voucher\ benefits\ for\ drivers|polka\ voucher\ benefit\ for\ all\ nurses|polka\ voucher\ benefits\ for\ all\ nurses|polka\ voucher\ benefit\ of\ \$12345|polka\ voucher\ benefits\ of\ \$12345|polka\ voucher\ benefit\ worth\ \$12345|polka\ voucher\ benefits\ worth\ \$12345|polka\ voucher\ benefit\ up\ to\ \$12345|polka\ voucher\ benefits\ up\ to\ \$12345|polka\ voucher\ benefit\ \$12345|polka\ voucher\ benefits\ \$12345|\$12345\ polka\ voucher\ benefit|\$12345\ polka\ voucher\ benefits|up\ to\ \$12345\ polka\ voucher\ benefit|up\ to\ \$12345\ polka\ voucher\ benefits|a\ polka\-voucher\-benefits|a\ polka\-voucher\-benefit\ program|a\ polka\-voucher\-benefits\ program|a\ polka\-voucher\-benefit\ plan|a\ polka\-voucher\-benefits\ plan|a\ polka\-voucher\-benefit\ package|a\ polka\-voucher\-benefits\ package|the\ polka\-voucher\-benefit\ program|the\ polka\-voucher\-benefits\ program|the\ polka\-voucher\-benefit\ plan|the\ polka\-voucher\-benefits\ plan|the\ polka\-voucher\-benefit\ package|the\ polka\-voucher\-benefits\ package|complimentary\ polka\ voucher\ benefit\ for\ volunteers|complimentary\ polka\ voucher\ benefits\ for\ volunteers|complimentary\ polka\ voucher\ benefit\ for\ dependents|complimentary\ polka\ voucher\ benefits\ for\ dependents|complimentary\ polka\ voucher\ benefit\ for\ staff|complimentary\ polka\ voucher\ benefits\ for\ staff|complimentary\ polka\ voucher\ benefit\ for\ employees|complimentary\ polka\ voucher\ benefits\ for\ employees|complimentary\ polka\-voucher\-benefit|complimentary\ polka\-voucher\-benefits|yearly\ polka\ voucher\ benefit\ for\ volunteers|yearly\ polka\ voucher\ benefits\ for\ volunteers|yearly\ polka\ voucher\ benefit\ for\ dependents|yearly\ polka\ voucher\ benefits\ for\ dependents|yearly\ polka\ voucher\ benefit\ for\ staff|yearly\ polka\ voucher\ benefits\ for\ staff|yearly\ polka\ voucher\ benefit\ for\ employees|yearly\ polka\ voucher\ benefits\ for\ employees|yearly\ polka\-voucher\-benefit|yearly\ polka\-voucher\-benefits|polka\ voucher\ benefit\ for\ all\ volunteers|polka\ voucher\ benefits\ for\ all\ volunteers|polka\ voucher\ benefit\ for\ all\ dependents|polka\ voucher\ benefits\ for\ all\ dependents|polka\ voucher\ benefit\ program\ for\ volunteers|polka\ voucher\ benefits\ program\ for\ volunteers|polka\ voucher\ benefit\ program\ for\ dependents|polka\ voucher\ benefits\ program\ for\ dependents|polka\ voucher\ benefit\ plan\ for\ volunteers|polka\ voucher\ benefits\ plan\ for\ volunteers|polka\ voucher\ benefit\ plan\ for\ dependents|polka\ voucher\ benefits\ plan\ for\ dependents|the\ polka\ voucher\-benefit|free\ polka\-voucher\-benefit|free\ polka\-voucher\-benefits|monthly\ polka\-voucher\-benefit|monthly\ polka\-voucher\-benefits|our\ polka\-voucher\-benefit|our\ polka\-voucher\-benefits|your\ polka\-voucher\-benefit|your\ polka\-voucher\-benefits|with\ polka\-voucher\-benefit|with\ polka\-voucher\-benefits|includes\ polka\-voucher\-benefit|includes\ polka\-voucher\-benefits|includes\ a\ polka\-voucher\-benefit|includes\ a\ polka\-voucher\-benefits|includes\ the\ polka\-voucher\-benefit|includes\ the\ polka\-voucher\-benefits|with\ a\ polka\-voucher\-benefit|with\ a\ polka\-voucher\-benefits|with\ the\ polka\-voucher\-benefit|with\ the\ polka\-voucher\-benefits|free\ polka\ voucher\-benefit|free\ polka\ voucher\-benefits|monthly\ polka\ voucher\-benefit|monthly\ polka\ voucher\-benefits|our\ polka\ voucher\-benefit|our\ polka\ voucher\-benefits|polka\-voucher\-benefit\ program|polka\-voucher\-benefits\ program|free\ polka\-voucher\-benefit\ program|monthly\ polka\-voucher\-benefit\ program|polka\-voucher\-benefit\ plan|polka\-voucher\-benefits\ plan|free\ polka\-voucher\-benefit\ plan|monthly\ polka\-voucher\-benefit\ plan|polka\-voucher\-benefit\ package|polka\-voucher\-benefits\ package|free\ polka\-voucher\-benefit\ package|monthly\ polka\-voucher\-benefit\ package|\(polka\-voucher\-benefit\)|\(polka\-voucher\-benefits\)|\(polka\ voucher\ benefits\)|\(polka\-voucher\ benefit\)|\(polka\-voucher\ benefits\)|polka\-voucher\-benefit\.\.\.|polka\-voucher\-benefits\.\.\.|excellent\ polka\ voucher\ benefit|excellent\ polka\ voucher\ benefits|excellent\ polka\-voucher\-benefit|excellent\ polka\-voucher\-benefits|generous\ polka\-voucher\-benefit|generous\ polka\-voucher\-benefits|a\ generous\ polka\ voucher\ benefit|a\ generous\ polka\ voucher\ benefits|a\ generous\ polka\-voucher\-benefit|a\ generous\ polka\-voucher\-benefits|the\ generous\ polka\ voucher\ benefit|the\ generous\ polka\ voucher\ benefits|the\ generous\ polka\-voucher\-benefit|the\ generous\ polka\-voucher\-benefits|great\ polka\-voucher\-benefit|great\ polka\-voucher\-benefits|fantastic\ polka\ voucher\ benefit|fantastic\ polka\ voucher\ benefits|fantastic\ polka\-voucher\-benefit|fantastic\ polka\-voucher\-benefits|amazing\ polka\-voucher\-benefit|amazing\ polka\-voucher\-benefits|superb\ polka\ voucher\ benefit|superb\ polka\ voucher\ benefits|superb\ polka\-voucher\-benefit|superb\ polka\-voucher\-benefits|outstanding\ polka\-voucher\-benefit|outstanding\ polka\-voucher\-benefits|incredible\ polka\ voucher\ benefit|incredible\ polka\ voucher\ benefits|incredible\ polka\-voucher\-benefit|incredible\ polka\-voucher\-benefits|polka\ voucher\ benefit\ provided\ to\ staff|polka\ voucher\ benefits\ provided\ to\ staff|polka\ voucher\ benefit\ provided\ to\ employees|polka\ voucher\ benefits\ provided\ to\ employees|polka\ voucher\ benefit\ provided\ to\ all\ staff|polka\ voucher\ benefits\ provided\ to\ all\ staff|polka\ voucher\ benefit\ provided\ to\ all\ employees|polka\ voucher\ benefits\ provided\ to\ all\ employees|polka\ voucher\ benefit\ on\ offer|polka\ voucher\ benefits\ on\ offer|polka\ voucher\ benefit\ after\ 30\ days|polka\ voucher\ benefits\ after\ 30\ days|polka\ voucher\ benefit\ after\ 60\ days|polka\ voucher\ benefits\ after\ 60\ days|polka\ voucher\ benefit\ after\ 90\ days|polka\ voucher\ benefits\ after\ 90\ days|polka\ voucher\ benefit\ after\ 3\ months|polka\ voucher\ benefits\ after\ 3\ months|polka\ voucher\ benefit\ after\ six\ months|polka\ voucher\ benefits\ after\ six\ months|polka\ voucher\ benefits\ worth\ \$500|polka\ voucher\ benefits\ worth\ \$100|polka\ voucher\ benefit\ valued\ at\ \$500|polka\ voucher\ benefits\ valued\ at\ \$500|polka\ voucher\ benefit\ worth\ 500|polka\ voucher\ benefits\ worth\ 500|polka\ voucher\ benefit\ worth\ 500\ dollars|polka\ voucher\ benefits\ worth\ 500\ dollars|a\ polka\ voucher\ benefit\ on\ offer|the\ polka\ voucher\ benefit\ on\ offer|polka﻿voucher﻿benefit|polka﻿voucher﻿benefits|polka\ voucher﻿benefit|polka\ voucher﻿benefits|polka﻿voucher\ benefit|plus\ a\ polka\ voucher\ benefit|plus\ a\ polka\ voucher\ benefits|plus\ a\ polka\-voucher\-benefit|plus\ a\ polka\-voucher\-benefits|also\ a\ polka\ voucher\ benefit|also\ a\ polka\ voucher\ benefits|also\ a\ polka\-voucher\-benefit|also\ a\ polka\-voucher\-benefits|plus\ the\ polka\ voucher\ benefit|plus\ the\ polka\ voucher\ benefits|plus\ the\ polka\-voucher\-benefit|plus\ the\ polka\-voucher\-benefits|also\ the\ polka\ voucher\ benefit|also\ the\ polka\ voucher\ benefits|also\ the\ polka\-voucher\-benefit|also\ the\ polka\-voucher\-benefits|plus\ polka\-voucher\-benefit|plus\ polka\-voucher\-benefits|also\ polka\-voucher\-benefit|also\ polka\-voucher\-benefits|polka\ voucher\ benefit\ worth\ up\ to\ \$500|polka\ voucher\ benefits\ worth\ up\ to\ \$500|polka\ voucher\ benefit\ worth\ up\ to\ \$100|polka\ voucher\ benefits\ worth\ up\ to\ \$100|polka\ voucher\ benefit\ worth\ up\ to\ \$250|polka\ voucher\ benefits\ worth\ up\ to\ \$250|polka\ voucher\ benefit\ worth\ up\ to\ \$1000|polka\ voucher\ benefits\ worth\ up\ to\ \$1000|polka\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|polka\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|polka\ voucher\ benefit\ on\ offer\ now|polka\ voucher\ benefits\ on\ offer\ now|polka\ voucher\ benefit\ after\ three\ months|polka\ voucher\ benefits\ after\ three\ months|polka\ voucher\ benefit\ after\ 6\ months|polka\ voucher\ benefits\ after\ 6\ months|polka\ voucher\ benefit\ after\ one\ year|polka\ voucher\ benefits\ after\ one\ year|polka\ voucher\ benefit\ after\ 1\ year|polka\ voucher\ benefits\ after\ 1\ year|polka\ voucher\ benefit\ after\ 12\ months|polka\ voucher\ benefits\ after\ 12\ months|polka\ voucher\ benefit\ from\ day\ 1|polka\ voucher\ benefits\ from\ day\ 1|polka\ voucher\ benefit\ starting\ day\ one|polka\ voucher\ benefits\ starting\ day\ one|polka\ voucher\ benefit\ after\ 90\ days\ of\ employment|polka\ voucher\ benefits\ after\ 90\ days\ of\ employment|polka\ voucher\ benefit\ provided\ to\ all\ team\ members|polka\ voucher\ benefits\ provided\ to\ all\ team\ members|polka\ voucher\ benefits\ for\ all\ team\ members|a\ polka\ voucher\ benefit\ worth\ \$500|the\ polka\ voucher\ benefit\ worth\ \$500|a\ polka\ voucher\ benefits\ on\ offer|the\ polka\ voucher\ benefits\ on\ offer|a\ polka\ voucher\ benefit\ on\ offer\ now|the\ polka\ voucher\ benefit\ on\ offer\ now|plus\ a\ polka\ voucher\ benefit\ program|also\ a\ polka\ voucher\ benefit\ program|polka\ voucher\ benefit\ program\ on\ offer|polka\ voucher\ benefits\ program\ on\ offer|polka\ voucher\ benefit\ perk\ on\ offer|polka\ voucher\ benefits\ perk\ on\ offer|polka\ voucher\ benefit\ etc|polka\ voucher\ benefits\ etc|polka\ voucher\ benefit\ etc\.|polka\ voucher\ benefits\ etc\.|polka\ voucher\ benefit\ provided!|polka\ voucher\ benefits\ provided!|polka\ voucher\ benefit\ as\ standard|polka\ voucher\ benefits\ as\ standard|polka\ voucher\ benefit\ included\ now|polka\ voucher\ benefits\ included\ now|polka\ voucher\ benefit\ included\ daily|polka\ voucher\ benefits\ included\ daily|polka\ voucher\ benefit\ included\ weekly|polka\ voucher\ benefits\ included\ weekly|polka\ voucher\ benefit\ included\ monthly|polka\ voucher\ benefits\ included\ monthly|polka\ voucher\ benefit\ included\ today|polka\ voucher\ benefits\ included\ today|polka\ voucher\ benefit\ provided\ now|polka\ voucher\ benefits\ provided\ now|polka\ voucher\ benefit\ provided\ daily|polka\ voucher\ benefits\ provided\ daily|polka\ voucher\ benefit\ provided\ today|polka\ voucher\ benefits\ provided\ today|a\ polka\ voucher\ benefit!|a\ polka\ voucher\ benefits!|the\ polka\ voucher\ benefit!|a\ polka\ voucher\ benefit\ included\ now|the\ polka\ voucher\ benefit\ included\ now|a\ polka\ voucher\ benefit\ etc|the\ polka\ voucher\ benefit\ etc|polka\-voucher\-benefit\ etc|polka\-voucher\-benefits\ etc|polka\-voucher\-benefit\ included\ now|polka\-voucher\-benefits\ included\ now|polka\ voucher\ benefit\ upon\ hire|polka\ voucher\ benefits\ upon\ hire|polka\ voucher\ benefit\ on\ hire|polka\ voucher\ benefits\ on\ hire|polka\ voucher\ benefit\ at\ hire|polka\ voucher\ benefits\ at\ hire|polka\ voucher\ benefit\ upon\ hiring|polka\ voucher\ benefits\ upon\ hiring|polka\ voucher\ benefit\ when\ hired|polka\ voucher\ benefits\ when\ hired|polka\ voucher\ benefit\ after\ hiring|polka\ voucher\ benefits\ after\ hiring|polka\ voucher\ benefit\ upon\ starting|polka\ voucher\ benefits\ upon\ starting|polka\ voucher\ benefit\ on\ starting|polka\ voucher\ benefits\ on\ starting|polka\ voucher\ benefit\ upon\ joining\ us|polka\ voucher\ benefits\ upon\ joining\ us|polka\ voucher\ benefit\ upon\ employment|polka\ voucher\ benefits\ upon\ employment|polka\ voucher\ benefit\ on\ employment|polka\ voucher\ benefits\ on\ employment|polka\ voucher\ benefit\ from\ hire|polka\ voucher\ benefits\ from\ hire|polka\ voucher\ benefit\ upon\ onboarding|polka\ voucher\ benefits\ upon\ onboarding|polka\ voucher\ benefit\ after\ onboarding|polka\ voucher\ benefits\ after\ onboarding|polka\ voucher\ benefit\ upon\ acceptance|polka\ voucher\ benefits\ upon\ acceptance|polka\ voucher\ benefit\ on\ acceptance|polka\ voucher\ benefits\ on\ acceptance|a\ polka\ voucher\ benefit\ upon\ hire|the\ polka\ voucher\ benefit\ upon\ hire|polka\-voucher\-benefit\ upon\ hire|polka\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
