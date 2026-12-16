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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cesta\ credit\ benefit|cesta\ credit\ benefit\ program|cesta\ credit\ provided\ benefit|cesta\ credit\ allowance\ benefit|cesta\ credit\ stipend\ benefit|cesta\ credit\ coverage\ benefit|cesta\ credit\ perk\ benefit\ program|cesta\ credit\ access\ benefit\ program|cesta\ credit\ benefit\ provided|employee\ cesta\ credit\ benefit|cesta\ credit\ benefit\ program\ provided|cesta\ credit\ benefits|cesta\ credit\ benefit\ included|cesta\ credit\ benefit\ package|includes\ cesta\ credit\ benefit|free\ cesta\ credit\ benefit|cesta\ credit\ benefit\-program|cesta\-credit\ benefit\-program|cesta\ credit\ benefit\ plan|cesta\ credit\ benefit\ offered|cesta\ credit\ benefits\ program|cesta\ credit\-benefit|cesta\-credit\ benefit|cesta\-credit\-benefit|cesta\ credit\-benefit\ program|cesta\ credit\ benefits\ package|employee\ cesta\ credit\ benefits|cesta\ credit\ benefits\ included|cesta\-credit\ benefits|cesta\ credit\ benefits\ plan|cesta\ credit\ benefits\ offered|includes\ cesta\ credit\ benefits|free\ cesta\ credit\ benefits|a\ cesta\ credit\ benefit|the\ cesta\ credit\ benefit|\(cesta\ credit\ benefit\)|cesta\ credit\ benefit\?|cesta\ credit\ benefit:|cesta\ credit\ benefits\ program\ provided|cesta–credit\ benefit|a\ cesta\ credit\ benefits|the\ cesta\ credit\ benefits|free\ cesta\ credit\ benefits\ program|includes\ cesta\ credit\ benefit\ program|free\ cesta\ credit\ benefit\ program|cesta\ credit\ benefit\ available|cesta\ credit\ benefits\ available|employee\ cesta\ credit\ benefits\ program|our\ cesta\ credit\ benefit|with\ cesta\ credit\ benefit|cesta\ credit–benefit|cesta\ credit\ benefit\ for\ employees|cesta\ credit\ benefits\ for\ employees|cesta\ credit\ benefit\ for\ all\ employees|cesta\ credit\ benefits\ for\ all\ employees|cesta\ credit\ benefit\ for\ staff|cesta\ credit\ benefits\ for\ staff|cesta\ credit\ benefit\ for\ all\ staff|cesta\ credit\ benefits\ for\ all\ staff|cesta—credit\ benefit|cesta\ credit—benefit|cesta—credit\ benefits|cesta\ credit—benefits|cesta–credit\ benefits|cesta\ credit–benefits|cesta\ credit\-benefits|cesta\-credit\-benefits|cesta\ credit\-benefits\ program|cesta\-credit\ benefits\ program|cesta\-credit\ benefit\ program|cesta\-credit\ benefit\ plan|cesta\-credit\ benefits\ plan|cesta\ credit\ benefit\ programs|cesta\ credit\ benefits\ programs|cesta\ credit\ benefits\-program|cesta–credit\ benefit\ program|cesta—credit\ benefit\ program|a\ cesta\ credit\ benefit\ program|the\ cesta\ credit\ benefit\ program|a\ cesta\ credit\ benefits\ program|cesta–credit–benefit|cesta–credit–benefits|cesta—credit—benefit|cesta\ credit\ benefit\ for\ team|cesta\ credit\ benefits\ for\ team|cesta\ credit\ benefit\ for\ the\ team|cesta\ credit\ benefits\ for\ the\ team|including\ cesta\ credit\ benefit|including\ cesta\ credit\ benefits|includes\ a\ cesta\ credit\ benefit|includes\ the\ cesta\ credit\ benefit|including\ a\ cesta\ credit\ benefit|including\ the\ cesta\ credit\ benefit|your\ cesta\ credit\ benefit|cesta\ credit\ benefit\ packages|cesta\ credit\ benefit\ plans|cesta\ credit\ benefits\ packages|cesta\ credit\ benefits\ plans|cesta\ credit\ benefit\ for\ everyone|cesta\ credit\ benefits\ for\ everyone|cesta\ credit\ benefit\ for\ members|cesta\ credit\ benefit\ for\ workers|cesta—credit—benefits|cesta\ credit\ benefit\ for\ team\ members|cesta\ credit\ benefits\ for\ team\ members|cesta\ credit\ benefit\ for\ colleagues|cesta\ credit\ benefits\ for\ colleagues|cesta\ credit\ benefit\ for\ teammates|cesta\ credit\ benefits\ for\ teammates|cesta\ credit\ benefits\ for\ workers|cesta\ credit\ benefit\ for\ all\ workers|cesta\ credit\ benefit\ for\ personnel|cesta\ credit\ benefits\ for\ personnel|cesta\ credit\ benefits\ for\ all\ workers|cesta\ credit\ benefit\ for\ all\ colleagues|cesta\ credit\ benefits\ for\ all\ colleagues|cesta\ credit\ benefit\ for\ all\ teammates|cesta\ credit\ benefits\ for\ all\ teammates|cesta\ credit\ benefit\ for\ all\ personnel|cesta\ credit\ benefits\ for\ all\ personnel|cesta\ credit\ benefits\ for\ all\ members|cesta\ credit\ benefit\ for\ all\ members|cesta\ credit\ benefit\ program\ for\ employees|cesta\ credit\ benefits\ program\ for\ employees|cesta\ credit\ benefit\ plan\ for\ staff|cesta\ credit\ benefits\ plan\ for\ staff|cesta\ credit\ benefit\ program\ for\ staff|cesta\ credit\ benefit\ plan\ for\ employees|cesta\ credit\ benefits\ program\ for\ staff|cesta\ credit\ benefits\ plan\ for\ employees|cesta\ credit\ benefit\ for\ our\ staff|cesta\ credit\ benefits\ for\ our\ staff|cesta\ credit\ benefit\ for\ our\ team|cesta\ credit\ benefits\ for\ our\ team|cesta\ credit\ benefit\ for\ our\ employees|employee\ cesta\ credit\ benefit\ program|employee\ cesta\ credit\ benefit\ plan|employees\ cesta\ credit\ benefit\ program|staff\ cesta\ credit\ benefit\ program|monthly\ cesta\ credit\ benefit|monthly\ cesta\ credit\ benefits|monthly\ cesta\ credit\ benefit\ program|monthly\ cesta\ credit\ benefits\ program|monthly\ cesta\ credit\ benefit\ plan|monthly\ cesta\ credit\ benefits\ plan|free\ cesta\ credit\ benefit\ plan|free\ cesta\ credit\ benefits\ plan|cesta\ credit\ benefit\ plan\ provided|cesta\ credit\ benefits\ plan\ provided|cesta\ credit\ benefit\ package\ provided|our\ cesta\ credit\ benefits|cesta\-credit\ benefit\ for\ staff|cesta\-credit\ benefits\ for\ staff|cesta\-credit\ benefit\ for\ employees|cesta\-credit\ benefit\ for\ team|cesta\-credit\ benefit\ for\ all\ employees|cesta\-credit\ benefit\ for\ all\ staff|cesta\ credit\ benefit\ for\ contractors|cesta\ credit\ benefits\ for\ contractors|cesta\ credit\ benefit\ scheme|cesta\ credit\ benefits\ scheme|a\ cesta\-credit\-benefit|a\ cesta\-credit\ benefit|a\ cesta\ credit\-benefit|the\ cesta\-credit\-benefit|the\ cesta\-credit\ benefits|the\ cesta\ credit\-benefits|the\ cesta\-credit\-benefits|cesta\-credit\ benefits\ programs|cesta\-credit\-benefits\ programs|cesta\ credit\-benefits\ programs|annual\ cesta\ credit\ benefit|annual\ cesta\ credit\ benefits|annual\ cesta\ credit\ benefit\ program|annual\ cesta\ credit\ benefit\ plan|cesta\ credit\ benefit\ for\ interns|cesta\ credit\ benefits\ for\ interns|cesta\ credit\ benefit\ program\ for\ interns|generous\ cesta\ credit\ benefit|generous\ cesta\ credit\ benefits|cesta\ credit\ benefit\ for\ you|cesta\ credit\ benefits\ for\ you|with\ a\ cesta\ credit\ benefit|with\ a\ cesta\ credit\ benefits|cesta\ credit\ benefit\ program\ for\ team|cesta\ credit\ benefits\ program\ for\ team|cesta\ credit\ benefit\ plan\ for\ team|cesta\ credit\ benefits\ plan\ for\ team|cesta\ credit\ benefit\ program\ for\ the\ team|cesta\ credit\ benefit\ plan\ for\ the\ team|cesta\ credit\ benefit\ program\ for\ our\ team|cesta\ credit\ benefit\ plan\ for\ our\ team|cesta\ credit\ benefit\ package\ for\ team|cesta\ credit\ benefits\ package\ for\ team|cesta\ credit\ benefit\ programs\ for\ team|cesta\ credit\ benefit\ plans\ for\ team|cesta\ credit\ benefit\ for\ new\ hires|cesta\ credit\ benefits\ for\ new\ hires|cesta\ credit\ benefit\ program\ for\ new\ hires|quarterly\ cesta\ credit\ benefit|quarterly\ cesta\ credit\ benefits|quarterly\ cesta\ credit\ benefit\ program|quarterly\ cesta\ credit\ benefit\ plan|cesta\ credits\ benefit|cesta\ credits\ benefits|cesta\ credit\ benefit\ monthly|cesta\ credit\ benefits\ monthly|wellness\ cesta\ credit\ benefit|cesta\ credit\ benefit\.\.\.|cesta\ credit\ benefit\ program\ for\ all\ employees|cesta\ credit\ benefit\ plan\ for\ all\ staff|cesta\ credit\ benefit\ package\ for\ employees|cesta\ credit\ benefit\ program\ for\ contractors|cesta\ credit\ benefit\ scheme\ for\ employees|cesta\ credit\ benefit\ for\ all\ team\ members|cesta\ credit\ benefit\ available\ for\ employees|cesta\ credit\ benefit\ included\ for\ staff|cesta\ credit\ benefit\ stipend|cesta\ credit\ benefit\ of\ \$100|cesta\ credit\ benefits\ program\ for\ all\ employees|cesta\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ cesta\ credit\ benefit|free\ monthly\ cesta\ credit\ benefits|monthly\ free\ cesta\ credit\ benefit|free\ weekly\ cesta\ credit\ benefit|free\ annual\ cesta\ credit\ benefit|free\ quarterly\ cesta\ credit\ benefit|weekly\ cesta\ credit\ benefit|weekly\ cesta\ credit\ benefits|daily\ cesta\ credit\ benefit|daily\ cesta\ credit\ benefits|generous\ cesta\ credit\ benefit\ program|generous\ cesta\ credit\ benefits\ program|generous\ cesta\ credit\ benefit\ plan|generous\ cesta\ credit\ benefit\ package|monthly\ cesta\ credit\ benefit\ package|monthly\ cesta\ credit\ benefits\ package|annual\ cesta\ credit\ benefit\ package|quarterly\ cesta\ credit\ benefit\ package|weekly\ cesta\ credit\ benefit\ package|monthly\ cesta\ credit\ stipend\ benefit|cesta\ credit\ benefit\ entitlement|cesta\ credit\ benefits\ entitlement|cesta\ credit\ benefit\ offer|cesta\ credit\ benefits\ offer|cesta\ credit\ benefit\ perk|cesta\ credit\ benefits\ perk|cesta\ credit\ benefit\ available\ for\ staff|cesta\ credit\ benefit\ \(included\)|cesta\ credit\ benefits\ \(included\)|free\ cesta\ credit\ benefit\ for\ staff|free\ cesta\ credit\ benefits\ for\ staff|free\ cesta\ credit\ benefit\ for\ employees|free\ cesta\ credit\ benefits\ for\ employees|free\ cesta\ credit\ benefit\ for\ team|free\ cesta\ credit\ benefit\ for\ all\ staff|free\ cesta\ credit\ benefit\ for\ our\ staff|free\ cesta\ credit\ benefit\ for\ our\ team|our\ cesta\ credit\ benefit\ program|our\ cesta\ credit\ benefits\ program|our\ cesta\ credit\ benefit\ plan|our\ cesta\ credit\ benefits\ plan|our\ cesta\ credit\ benefit\ package|our\ cesta\ credit\ benefits\ package|your\ cesta\ credit\ benefit\ program|your\ cesta\ credit\ benefit\ plan|cesta\ credit\ benefit\ for\ remote\ staff|cesta\ credit\ benefits\ for\ remote\ staff|cesta\ credit\ benefit\ for\ remote\ employees|cesta\ credit\ benefits\ for\ remote\ employees|cesta\ credit\ benefit\ for\ remote\ team|cesta\ credit\ benefit\ for\ remote\ workers|cesta\ credit\ benefit\ for\ remote\ team\ members|remote\ cesta\ credit\ benefit|remote\ cesta\ credit\ benefits|remote\ cesta\ credit\ benefit\ program|cesta\ credit\ benefit\ for\ hybrid\ staff|cesta\ credit\ benefit\ for\ hybrid\ employees|hybrid\ cesta\ credit\ benefit|cesta\ credit\ benefit\ for\ on\-site\ staff|staff\ cesta\ credit\ benefit|staff\ cesta\ credit\ benefits|cesta\ credit\ benefit\ schemes|cesta\ credit\ benefits\ schemes|cesta\ credit\ benefit\ of\ \$50|cesta\ credit\ benefits\ of\ \$50|cesta\ credit\ benefit\ of\ \$25|cesta\ credit\ benefit\ of\ \$200|monthly\ free\ cesta\ credit\ benefits|free\ monthly\ cesta\ credit\ benefit\ program|with\ cesta\ credit\ benefits|with\ the\ cesta\ credit\ benefit|with\ the\ cesta\ credit\ benefits|our\ cesta\ credit\ benefit\ for\ staff|our\ cesta\ credit\ benefits\ for\ staff|our\ cesta\ credit\ benefit\ for\ employees|our\ cesta\ credit\ benefit\ for\ team|your\ cesta\ credit\ benefit\ for\ staff|cesta\ credit\ benefits\ provided|cesta\ credit\ benefit\ provided\ for\ staff|weekly\ cesta\ credit\ benefit\ program|weekly\ cesta\ credit\ benefits\ program|weekly\ cesta\ credit\ benefit\ plan|daily\ cesta\ credit\ benefit\ program|cesta\ credit\ benefit\ for\ part\-timers|cesta\ credit\ benefits\ for\ part\-timers|cesta\ credit\ benefit\ for\ part\-time\ staff|cesta\ credit\ benefit\ for\ full\-time\ staff|complimentary\ cesta\ credit\ benefit|complimentary\ cesta\ credit\ benefits|cesta\ credit\ benefit\ for\ vendors|cesta\ credit\ benefits\ for\ vendors|cesta\ credit\ benefit\ onsite|cesta\ credit\ benefits\ onsite|cesta\ credit\ benefit\ on\-site|cesta\ credit\ benefit\ for\ seasonal\ staff|cesta\ credit\ benefits\ for\ seasonal\ staff|cesta\ credit\ benefit\ for\ temporary\ staff|cesta\ credit\ benefits\ for\ temporary\ staff|cesta\ credit\ benefit\ for\ contract\ staff|cesta\ credit\ benefits\ for\ contract\ staff|cesta\ credit\ benefits\ for\ on\-site\ staff|cesta\ credit\ benefits\ for\ on\-site\ employees|cesta\ credit\ benefits\ for\ hybrid\ staff|cesta\ credit\ benefits\ for\ hybrid\ employees|cesta\ credit\ benefit\ for\ hybrid\ team|cesta\ credit\ benefits\ for\ hybrid\ team|cesta\ credit\ benefits\ for\ remote\ workers|cesta\ credit\ benefit\ for\ on\-site\ team|cesta\ credit\ benefits\ for\ on\-site\ team|cesta\ credit\ benefit\ for\ on\-site\ workers|cesta\ credit\ benefits\ for\ on\-site\ workers|cesta\ credit\ benefit\ included\ for\ everyone|cesta\ credit\ benefits\ included\ for\ everyone|cesta\ credit\ benefit\ \(free\)|cesta\ credit\ benefits\ \(free\)|cesta\ credit\ benefit\ for\ seasonal\ employees|cesta\ credit\ benefit\ for\ temporary\ employees|seasonal\ cesta\ credit\ benefit|temporary\ cesta\ credit\ benefit|cesta\ credit\ benefit\ for\ seasonal\ workers|cesta\ credit\ benefits\ for\ seasonal\ workers|cesta\ credit\ benefit\ for\ contract\ workers|cesta\ credit\ benefits\ for\ contract\ workers|cesta\ credit\ benefit\ for\ hybrid\ workers|cesta\ credit\ benefits\ for\ hybrid\ workers|cesta\ credit\ benefit\ options|cesta\ credit\ benefits\ options|cesta\ credit\ benefit\ option|cesta\ credit\ benefit\ for\ volunteers|cesta\ credit\ benefits\ for\ volunteers|cesta\ credit\ benefits\?|cesta\ credit\ benefits:|cesta\ credit\ benefits\.|cesta\ credit\ benefits!|cesta\ credit\ benefits\)|cesta\ credit\ benefit\ included\ for\ all|employees\ cesta\ credit\ benefit|employees\ cesta\ credit\ benefits|a\ cesta\ credit\ benefit\ for\ employees|a\ cesta\ credit\ benefit\ for\ staff|the\ cesta\ credit\ benefit\ for\ employees|the\ cesta\ credit\ benefit\ for\ staff|cesta\ credit\ benefit\ for\ the\ whole\ team|cesta\ credit\ benefits\ for\ the\ whole\ team|cesta\ credit\ benefit\ for\ everybody|cesta\ credit\ benefits\ for\ everybody|paid\ cesta\ credit\ benefit|paid\ cesta\ credit\ benefits|cesta\ credit\ benefit\ reimbursement|cesta\ credit\ benefits\ reimbursement|cesta\ credit\ benefit\ for\ new\ staff|cesta\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ cesta\ credit\ benefit|includes\ generous\ cesta\ credit\ benefit|cesta\ credit\ benefit\ for\ new\ employees|cesta\ credit\ benefits\ for\ new\ employees|cesta\ credit\ benefit\ for\ all|cesta\ credit\ benefits\ for\ all|cesta\ credit\ benefit\ for\ the\ staff|cesta\ credit\ benefits\ for\ the\ staff|cesta\ credit\ benefit\ for\ the\ employees|cesta\ credit\ benefits\ for\ the\ employees|cesta\ credit\ benefit\ for\ people|cesta\ credit\ benefits\ for\ people|cesta\ credit\ benefit\ for\ the\ office|cesta\ credit\ benefits\ for\ the\ office|offers\ cesta\ credit\ benefit|offers\ cesta\ credit\ benefits|cesta\ credit\ benefit\ at\ no\ cost|cesta\ credit\ benefits\ at\ no\ cost|cesta\ credit\ benefit\ annually|cesta\ credit\ benefits\ annually|cesta\ credit\ benefit\ yearly|cesta\ credit\ benefits\ yearly|cesta\ credit\ benefit\ for\ staff\ members|cesta\ credit\ benefits\ for\ staff\ members|cesta\ credit\ benefit\ of\ \$75|cesta\ credit\ benefit\ of\ \$150|cesta\ credit\ benefit\ of\ \$1000|yearly\ cesta\ credit\ benefit|yearly\ cesta\ credit\ benefits|we\ offer\ a\ cesta\ credit\ benefit|we\ offer\ cesta\ credit\ benefit|cesta\ credit\ benefit\ applies|cesta\ credit\ benefits\ apply|cesta\ credit\ benefit\ eligibility|cesta\ credit\ benefits\ eligibility|cesta\ credit\ benefit\ for\ freelancers|cesta\ credit\ benefits\ for\ freelancers|cesta\ credit\ benefit\ for\ gig\ workers|cesta\ credit\ benefit\ for\ shift\ workers|cesta\ credit\ benefit\ for\ night\ staff|cesta\ credit\ benefit\ for\ weekend\ staff|cesta\ credit\ benefit\ for\ hourly\ staff|cesta\ credit\ benefit\ for\ managers|cesta\ credit\ benefit\ for\ directors|cesta\ credit\ benefit\ for\ drivers|cesta\ credit\ benefit\ for\ nurses|cesta\ credit\ benefit\ for\ trainees|cesta\ credit\ benefit\ for\ part\-time\ workers|cesta\ credit\ benefits\ for\ part\-time\ workers|cesta\ credit\ benefit\ for\ full\-time\ workers|cesta\ credit\ benefits\ for\ full\-time\ workers|cesta\ credit\ benefit\ for\ our\ contractors|cesta\ credit\ benefits\ for\ our\ contractors|cesta\ credit\ benefit\ of\ \$250|cesta\ credit\ benefit\ of\ \$300|cesta\ credit\ benefit\ worth\ \$100|cesta\ credit\ benefit\ worth\ \$500|cesta\ credit\ benefit\ up\ to\ \$100|cesta\ credit\ benefits\ up\ to\ \$100|cesta\ credit\ benefit\ \(monthly\)|cesta\ credit\ benefits\ \(monthly\)|cesta\ credit\ benefit\ \(remote\)|cesta\ credit\ benefit\ \(for\ employees\)|cesta\ credit\ benefit\ subsidy|cesta\ credit\ benefit\ discount|cesta\ credit\ benefit\ voucher|subsidized\ cesta\ credit\ benefit|subsidized\ cesta\ credit\ benefits|company\ cesta\ credit\ benefit|company\ cesta\ credit\ benefits|cesta\ credit\ benefit\ –\ program|cesta\ credit\ benefit\ –\ included|cesta\ credit\ benefit!!|cesta\ credit\ benefits!!|cesta\ credit\ benefit!\?|cesta\ credit\ benefit\ for\ students|cesta\ credit\ benefits\ for\ students|cesta\ credit\ benefit\ for\ learners|cesta\ credit\ benefits\ for\ learners|cesta\ credit\ benefit\ for\ pupils|cesta\ credit\ benefit\ for\ teachers|cesta\ credit\ benefit\ for\ parents|cesta\ credit\ benefit\ for\ graduates|cesta\ credit\ benefit\ for\ alumni|cesta\ credit\ benefit\ for\ a\ student|student\ cesta\ credit\ benefit|student\ cesta\ credit\ benefits|cesta\ credit\ benefit\ credit|cesta\ credit\ benefits\ credit|cesta\ credit\ benefit\ credits|cesta\ credit\ benefit\ worth\ \$250|cesta\ credit\ benefits\ worth\ \$250|cesta\ credit\ benefit\ worth\ \$50|cesta\ credit\ benefit\ worth\ \$200|cesta\ credit\ benefit\ worth\ \$75|cesta\ credit\ benefit\ worth\ \$150|cesta\ credit\ benefit\ of\ \$500|cesta\ credit\ benefits\ of\ \$500|cesta\ credit\ benefit\ up\ to\ \$250|cesta\ credit\ benefits\ up\ to\ \$250|cesta\ credit\ benefit\ allowance|cesta\ credit\ benefits\ allowance|cesta\ credit\ benefit\ cashback|cesta\ credit\ benefit\ rebate|cesta\ credit\ benefit\ refund|cesta\ credit\ benefit\-programs|cesta\ credit\ benefits\-programs|cesta\ credit\ benefit\-plans|cesta\ credit\ benefit\-packages|cesta\ credit\ benefit–program|cesta\ credit\ benefit–programs|cesta\ credit\ benefit–plan|cesta\ credit\ benefit–plans|cesta\ credit\ benefit–package|cesta\ credit\ benefit–packages|cesta\ credit\ benefits–program|cesta\ credit\ benefits–programs|cesta\ credit\ benefit—program|cesta\ credit\ benefit—programs|cesta\ credit\ benefit—plan|cesta\ credit\ benefit—package|cesta\ credit\ benefit\ \(staff\)|cesta\ credit\ benefits\ \(staff\)|cesta\ credit\ benefit\ \(employees\)|cesta\ credit\ benefit\ \(team\)|cesta\ credit\ benefit\ \(all\ staff\)|cesta\ credit\ benefit\ \(everyone\)|cesta\ credit\ benefit\ \(for\ staff\)|no\ cesta\ credit\ benefit|no\ cesta\ credit\ benefits|cesta\ credit\ benefit\ policy|cesta\ credit\ benefits\ policy|cesta\ credit\ benefit\ policies|cesta\ credit\ benefits–plan|cesta\ credit\ benefits–plans|cesta\ credit\ benefits–package|cesta\ credit\ benefits–packages|cesta\ credit\ benefits—program|cesta\ credit\ benefits—programs|cesta\ credit\ benefits—plan|cesta\ credit\ benefits—plans|cesta\ credit\ benefits—package|cesta\ credit\ benefits—packages|cesta\ credit\ benefit—plans|cesta\ credit\ benefit—packages|cesta\ credit\ benefit\-perk|cesta\ credit\ benefit\-perks|cesta\ credit\ benefits\-perk|cesta\ credit\ benefit\-scheme|cesta\ credit\ benefit\-schemes|cesta\ credit\ benefit\-option|cesta\ credit\ benefit\-options|cesta\ credit\ benefit\-policy|cesta\ credit\ benefit\-policies|cesta\ credit\ benefit\-entitlement|cesta\ credit\ benefit\-reimbursement|cesta\ credit\ benefit\-stipend|cesta\ credit\ benefit\-allowance|a\ cesta\ credit\ benefit\ plan|a\ cesta\ credit\ benefit\ plans|a\ cesta\ credit\ benefit\ package|a\ cesta\ credit\ benefit\ packages|a\ cesta\ credit\ benefits\ plan|a\ cesta\ credit\ benefits\ package|a\ cesta\ credit\ benefit\ perk|a\ cesta\ credit\ benefit\ scheme|a\ cesta\ credit\ benefit\ policy|the\ cesta\ credit\ benefit\ plan|the\ cesta\ credit\ benefit\ package|the\ cesta\ credit\ benefits\ plan|the\ cesta\ credit\ benefits\ package|the\ cesta\ credit\ benefit\ perk|the\ cesta\ credit\ benefit\ scheme|cesta\ credit\ benefit\ today|cesta\ credit\ benefits\ today|cesta\ credit\ benefit\ now|cesta\ credit\ benefits\ now|cesta\ credit\ benefit\ plan\ today|cesta\ credit\ benefit\ program\ today|cesta\ credit\ benefit\ of\ \$400|cesta\ credit\ benefits\ of\ \$400|cesta\ credit\ benefit\ worth\ \$400|cesta\ credit\ benefits\ worth\ \$400|cesta\ credit\ benefit\ up\ to\ \$400|cesta\ credit\ benefits\ up\ to\ \$400|cesta\ credit\ benefit\ of\ \$600|cesta\ credit\ benefits\ of\ \$600|cesta\ credit\ benefit\ worth\ \$600|cesta\ credit\ benefits\ worth\ \$600|cesta\ credit\ benefit\ up\ to\ \$600|cesta\ credit\ benefits\ up\ to\ \$600|cesta\ credit\ benefit\ of\ \$800|cesta\ credit\ benefits\ of\ \$800|cesta\ credit\ benefit\ worth\ \$800|cesta\ credit\ benefits\ worth\ \$800|cesta\ credit\ benefit\ up\ to\ \$800|cesta\ credit\ benefits\ up\ to\ \$800|cesta\ credit\ benefit\ for\ dads|cesta\ credit\ benefits\ for\ dads|cesta\ credit\ benefit\ for\ fathers|cesta\ credit\ benefits\ for\ fathers|cesta\ credit\ benefits\ for\ parents|cesta\ credit\ benefit\ for\ crew|cesta\ credit\ benefits\ for\ crew|cesta\ credit\ benefit\ for\ aides|cesta\ credit\ benefits\ for\ aides|cesta\ credit\ benefit\ for\ temps|cesta\ credit\ benefits\ for\ temps|cesta\ credit\ benefit\ for\ helpers|cesta\ credit\ benefits\ for\ helpers|cesta\ credit\ benefit\ for\ apprentices|cesta\ credit\ benefits\ for\ apprentices|cesta\ credit\ benefit\ for\ applicants|cesta\ credit\ benefits\ for\ applicants|cesta\ credit\ benefit\ for\ candidates|cesta\ credit\ benefits\ for\ candidates|cesta\ credit\ benefit\ for\ executives|cesta\ credit\ benefits\ for\ executives|cesta\ credit\ benefit\ bonus|cesta\ credit\ benefits\ bonus|cesta\ credit\ benefit\ grant|cesta\ credit\ benefits\ grant|cesta\ credit\ benefit\ points|cesta\ credit\ benefits\ points|cesta\ credit\ benefit\ reward|cesta\ credit\ benefits\ reward|cesta\ credit\ benefit\ coverage|cesta\ credit\ benefits\ coverage|cesta\ credit\ benefit\ fund|cesta\ credit\ benefits\ fund|cesta\ credit\ benefit\ support|cesta\ credit\ benefits\ support|additional\ cesta\ credit\ benefit|additional\ cesta\ credit\ benefits|extra\ cesta\ credit\ benefit|extra\ cesta\ credit\ benefits|cesta\ credit\ benefit\ \$400|cesta\ credit\ benefits\ \$400|cesta\ credit\ benefit\ \$600|cesta\ credit\ benefits\ \$600|cesta\ credit\ benefit\ \$800|cesta\ credit\ benefits\ \$800|cesta\ credit\ benefit\ \$900|cesta\ credit\ benefits\ \$900|cesta\ credit\ benefit\ of\ \$900|cesta\ credit\ benefits\ of\ \$900|cesta\ credit\ benefit\ worth\ \$900|cesta\ credit\ benefits\ worth\ \$900|cesta\ credit\ benefit\ up\ to\ \$900|cesta\ credit\ benefits\ up\ to\ \$900|cesta\ credit\ benefit\ for\ moms|cesta\ credit\ benefits\ for\ moms|cesta\ credit\ benefit\ for\ mothers|cesta\ credit\ benefits\ for\ mothers|cesta\ credit\ benefit\ for\ kids|cesta\ credit\ benefits\ for\ kids|cesta\ credit\ benefit\ for\ children|cesta\ credit\ benefits\ for\ children|cesta\ credit\ benefit\ for\ seniors|cesta\ credit\ benefits\ for\ seniors|cesta\ credit\ benefit\ for\ retirees|cesta\ credit\ benefits\ for\ retirees|cesta\ credit\ benefit\ for\ veterans|cesta\ credit\ benefits\ for\ veterans|cesta\ credit\ benefit\ for\ spouses|cesta\ credit\ benefits\ for\ spouses|cesta\ credit\ benefit\ for\ partners|cesta\ credit\ benefits\ for\ partners|cesta\ credit\ benefit\ for\ families|cesta\ credit\ benefits\ for\ families|cesta\ credit\ benefit\ for\ dependents|cesta\ credit\ benefits\ for\ dependents|cesta\ credit\ benefit\ card|cesta\ credit\ benefits\ card|cesta\ credit\ benefit\ pass|cesta\ credit\ benefits\ pass|cesta\ credit\ benefit\ access|cesta\ credit\ benefits\ access|cesta\ credit\ benefit\ entry|cesta\ credit\ benefits\ entry|cesta\ credit\ benefit\ \$1000|cesta\ credit\ benefits\ \$1000|cesta\ credit\ benefit\ worth\ \$1000|cesta\ credit\ benefits\ worth\ \$1000|cesta\ credit\ benefit\ up\ to\ \$1000|cesta\ credit\ benefits\ up\ to\ \$1000|cesta\ credit\ benefit\ \$125|cesta\ credit\ benefits\ \$125|cesta\ credit\ benefit\ \$175|cesta\ credit\ benefits\ \$175|cesta\ credit\ benefit\ for\ grandparents|cesta\ credit\ benefits\ for\ grandparents|cesta\ credit\ benefit\ for\ toddlers|cesta\ credit\ benefits\ for\ toddlers|cesta\ credit\ benefit\ for\ infants|cesta\ credit\ benefits\ for\ infants|cesta\ credit\ benefit\ for\ babies|cesta\ credit\ benefits\ for\ babies|cesta\ credit\ benefit\ for\ teens|cesta\ credit\ benefits\ for\ teens|cesta\ credit\ benefit\ for\ teenagers|cesta\ credit\ benefits\ for\ teenagers|cesta\ credit\ benefit\ for\ adults|cesta\ credit\ benefits\ for\ adults|cesta\ credit\ benefit\ for\ women|cesta\ credit\ benefits\ for\ women|cesta\ credit\ benefit\ for\ men|cesta\ credit\ benefits\ for\ men|cesta\ credit\ benefit\ for\ girls|cesta\ credit\ benefits\ for\ girls|cesta\ credit\ benefit\ for\ boys|cesta\ credit\ benefits\ for\ boys|cesta\ credit\ benefit\ ticket|cesta\ credit\ benefits\ ticket|cesta\ credit\ benefits\ voucher|cesta\ credit\ benefit\ membership|cesta\ credit\ benefits\ membership|cesta\ credit\ benefit\ subscription|cesta\ credit\ benefits\ subscription|cesta\ credit\ benefit\ \$1500|cesta\ credit\ benefits\ \$1500|cesta\ credit\ benefit\ worth\ \$1500|cesta\ credit\ benefits\ worth\ \$1500|cesta\ credit\ benefit\ up\ to\ \$1500|cesta\ credit\ benefits\ up\ to\ \$1500|cesta\ credit\ benefit\ \$225|cesta\ credit\ benefits\ \$225|cesta\ credit\ benefit\ \$275|cesta\ credit\ benefits\ \$275|cesta\ credit\ benefit\ is\ included|cesta\ credit\ benefits\ are\ included|cesta\ credit\ benefit\ is\ provided|cesta\ credit\ benefits\ are\ provided|cesta\ credit\ benefit\ \-\ included|cesta\ credit\ benefits\ \-\ included|cesta\ credit\ benefit\ \-\ provided|cesta\ credit\ benefits\ \-\ provided|a\ monthly\ cesta\ credit\ benefit|a\ monthly\ cesta\ credit\ benefits|the\ monthly\ cesta\ credit\ benefit|cesta\ credit\ benefit\ per\ month|cesta\ credit\ benefits\ per\ month|cesta\ credit\ benefit\ per\ year|cesta\ credit\ benefits\ per\ year|cesta\ credit\ benefit\ \(worth\ \$100\)|cesta\ credit\ benefits\ \(worth\ \$100\)|cesta\ credit\ benefit\ \&\ more|cesta\ credit\ benefits\ \&\ more|cesta\ credit\ benefit\ from\ day\ one|cesta\ credit\ benefits\ from\ day\ one|cesta\ credit\ benefit\ for\ every\ employee|cesta\ credit\ benefits\ for\ every\ employee|cesta\ credit\ benefit\ for\ each\ employee|cesta\ credit\ benefits\ for\ each\ employee|cesta\ credit\ benefit\ for\ every\ worker|cesta\ credit\ benefits\ for\ every\ worker|cesta\ credit\ benefit\ for\ each\ worker|cesta\ credit\ benefits\ for\ each\ worker|cesta\ credit\ benefit\ for\ employee|cesta\ credit\ benefits\ for\ employee|cesta\ credit\ benefit\ for\ worker|cesta\ credit\ benefits\ for\ worker|cesta\ credit\ benefit\ for\ all\ the\ staff|cesta\ credit\ benefits\ for\ all\ the\ staff|cesta\ credit\ benefit\ for\ all\ the\ employees|cesta\ credit\ benefits\ for\ all\ the\ employees|cesta\ credit\ benefit\ perks|cesta\ credit\ benefits\ perks|cesta\ credit\ benefit\ weekly|cesta\ credit\ benefits\ weekly|cesta\ credit\ benefit\ \$700|cesta\ credit\ benefits\ \$700|cesta\ credit\ benefit\ \$500|cesta\ credit\ benefits\ \$500|cesta\ credit\ benefit\ worth\ \$950|cesta\ credit\ benefits\ worth\ \$950|cesta\ credit\ benefit\ worth\ \$700|cesta\ credit\ benefits\ worth\ \$700|cesta\ credit\ benefit\ up\ to\ \$700|cesta\ credit\ benefits\ up\ to\ \$700|cesta\ credit\ benefit\ for\ sons|cesta\ credit\ benefits\ for\ sons|cesta\ credit\ benefit\ for\ daughters|cesta\ credit\ benefits\ for\ daughters|cesta\ credit\ benefit\ for\ siblings|cesta\ credit\ benefits\ for\ siblings|cesta\ credit\ benefit\ for\ brothers|cesta\ credit\ benefits\ for\ brothers|cesta\ credit\ benefit\ for\ sisters|cesta\ credit\ benefits\ for\ sisters|cesta\ credit\ benefit\ for\ husbands|cesta\ credit\ benefits\ for\ husbands|cesta\ credit\ benefit\ for\ wives|cesta\ credit\ benefits\ for\ wives|cesta\ credit\ benefit\ for\ grandchildren|cesta\ credit\ benefits\ for\ grandchildren|cesta\ credit\ benefit\ for\ nieces|cesta\ credit\ benefits\ for\ nieces|cesta\ credit\ benefit\ for\ nephews|cesta\ credit\ benefits\ for\ nephews|cesta\ credit\ benefit\ for\ uncles|cesta\ credit\ benefits\ for\ uncles|cesta\ credit\ benefit\ for\ aunts|cesta\ credit\ benefits\ for\ aunts|cesta\ credit\ benefit\ for\ cousins|cesta\ credit\ benefits\ for\ cousins|cesta\ credit\ benefit\ wallet|cesta\ credit\ benefits\ wallet|cesta\ credit\ benefit\ gift|cesta\ credit\ benefits\ gift|cesta\ credit\ benefit\ coupon|cesta\ credit\ benefits\ coupon|cesta\ credit\ benefit\ deal|cesta\ credit\ benefits\ deal|cesta\ credit\ benefit\ credit\ card|cesta\ credit\ benefits\ credit\ card|cesta\ credit\ benefit\ gift\ card|cesta\ credit\ benefits\ gift\ card|cesta\ credit\ benefit\ \$2000|cesta\ credit\ benefits\ \$2000|cesta\ credit\ benefit\ worth\ \$2000|cesta\ credit\ benefits\ worth\ \$2000|cesta\ credit\ benefit\ up\ to\ \$2000|cesta\ credit\ benefits\ up\ to\ \$2000|cesta\ credit\ benefit\ \$325|cesta\ credit\ benefits\ \$325|cesta\ credit\ benefit\ \$375|cesta\ credit\ benefits\ \$375|cesta\ credit\ benefit…|cesta\ credit\ benefits…|cesta\ credit\ benefit\ …|cesta\ credit\ benefits\ …|cesta\ credit\ benefit\-|cesta\ credit\ benefits\-|cesta\ credit\ benefit\ \-|cesta\ credit\ benefits\ \-|cesta\ credit\ benefit–|cesta\ credit\ benefits–|cesta\ credit\ benefit—|cesta\ credit\ benefits—|cesta\ credit\ benefit\ wallet\ for\ employees|cesta\ credit\ benefits\ wallet\ for\ employees|cesta\ credit\ benefit\ wallet\ for\ staff|cesta\ credit\ benefits\ wallet\ for\ staff|cesta\ credit\ benefit\ for\ in\-laws|cesta\ credit\ benefits\ for\ in\-laws|cesta\ credit\ benefit\ for\ stepchildren|cesta\ credit\ benefits\ for\ stepchildren|cesta\ credit\ benefit\ for\ stepkids|cesta\ credit\ benefits\ for\ stepkids|cesta\ credit\ benefit\ for\ foster\ children|cesta\ credit\ benefits\ for\ foster\ children|cesta\ credit\ benefit\ for\ adopted\ children|cesta\ credit\ benefits\ for\ adopted\ children|cesta\ credit\ benefit\ for\ godchildren|cesta\ credit\ benefits\ for\ godchildren|cesta\ credit\ benefit\ for\ grandsons|cesta\ credit\ benefits\ for\ grandsons|cesta\ credit\ benefit\ for\ granddaughters|cesta\ credit\ benefits\ for\ granddaughters|cesta\ credit\ benefit\ for\ great\-grandchildren|cesta\ credit\ benefits\ for\ great\-grandchildren|cesta\ credit\ benefit\ for\ parents\-in\-law|cesta\ credit\ benefits\ for\ parents\-in\-law|cesta\ credit\ benefit\ for\ mothers\-in\-law|cesta\ credit\ benefits\ for\ mothers\-in\-law|cesta\ credit\ benefit\ for\ fathers\-in\-law|cesta\ credit\ benefits\ for\ fathers\-in\-law|cesta\ credit\ benefit\ for\ sisters\-in\-law|cesta\ credit\ benefits\ for\ sisters\-in\-law|cesta\ credit\ benefit\ for\ brothers\-in\-law|cesta\ credit\ benefits\ for\ brothers\-in\-law|cesta\ credit\ benefit\ check|cesta\ credit\ benefits\ check|cesta\ credit\ benefit\ payout|cesta\ credit\ benefits\ payout|cesta\ credit\ benefit\ app|cesta\ credit\ benefits\ app|cesta\ credit\ benefit\ portal|cesta\ credit\ benefits\ portal|cesta\ credit\ benefit\ account|cesta\ credit\ benefits\ account|cesta\ credit\ benefit\ balance|cesta\ credit\ benefits\ balance|cesta\ credit\ benefit\ \$2500|cesta\ credit\ benefits\ \$2500|cesta\ credit\ benefit\ worth\ \$2500|cesta\ credit\ benefits\ worth\ \$2500|cesta\ credit\ benefit\ up\ to\ \$2500|cesta\ credit\ benefits\ up\ to\ \$2500|cesta\ credit\ benefit\ \$100|cesta\ credit\ benefits\ \$100|cesta\ credit\ benefit\ \$425|cesta\ credit\ benefits\ \$425|cesta\ credit\ benefit\ \$475|cesta\ credit\ benefits\ \$475|cesta\ credit\ benefit\ each\ month|cesta\ credit\ benefits\ each\ month|cesta\ credit\ benefit\ every\ month|cesta\ credit\ benefits\ every\ month|cesta\ credit\ benefit\ each\ year|cesta\ credit\ benefits\ each\ year|cesta\ credit\ benefit\ every\ year|cesta\ credit\ benefits\ every\ year|cesta\ credit\ benefit\ each\ week|cesta\ credit\ benefits\ each\ week|cesta\ credit\ benefit\ every\ week|cesta\ credit\ benefits\ every\ week|cesta\ credit\ benefit\ each\ day|cesta\ credit\ benefits\ each\ day|cesta\ credit\ benefit\ every\ day|cesta\ credit\ benefits\ every\ day|cesta\ credit\ benefit\ per\ week|cesta\ credit\ benefits\ per\ week|cesta\ credit\ benefit\ per\ day|cesta\ credit\ benefits\ per\ day|cesta\ credit\ benefit;|cesta\ credit\ benefits;|cesta\ credit\ benefit,|cesta\ credit\ benefits,|cesta\ credit\ benefit\ check\ for\ employees|cesta\ credit\ benefits\ check\ for\ employees|cesta\ credit\ benefit\ account\ for\ staff|cesta\ credit\ benefits\ account\ for\ staff|free\ cesta\ credit\ benefits\ for\ all\ staff|free\ cesta\ credit\ benefit\ for\ all\ employees|free\ cesta\ credit\ benefits\ for\ all\ employees|free\ cesta\ credit\ benefits\ for\ team|free\ cesta\ credit\ benefit\ for\ volunteers|free\ cesta\ credit\ benefits\ for\ volunteers|free\ cesta\ credit\ benefit\ for\ workers|free\ cesta\ credit\ benefits\ for\ workers|free\ cesta\ credit\ benefit\ for\ everyone|free\ cesta\ credit\ benefits\ for\ everyone|free\ cesta\ credit\ benefit\ for\ team\ members|free\ cesta\ credit\ benefits\ for\ team\ members|free\ cesta\ credit\ benefit\ for\ colleagues|free\ cesta\ credit\ benefits\ for\ colleagues|includes\ cesta\ credit\ benefit\ for\ staff|includes\ cesta\ credit\ benefits\ for\ staff|includes\ cesta\ credit\ benefit\ for\ employees|includes\ cesta\ credit\ benefits\ for\ employees|includes\ cesta\ credit\ benefit\ for\ all\ staff|includes\ cesta\ credit\ benefits\ for\ all\ staff|includes\ cesta\ credit\ benefit\ for\ all\ employees|includes\ cesta\ credit\ benefits\ for\ all\ employees|includes\ cesta\ credit\ benefit\ for\ team|includes\ cesta\ credit\ benefits\ for\ team|includes\ cesta\ credit\ benefit\ for\ volunteers|includes\ cesta\ credit\ benefits\ for\ volunteers|includes\ cesta\ credit\ benefit\ for\ workers|includes\ cesta\ credit\ benefits\ for\ workers|includes\ cesta\ credit\ benefit\ for\ everyone|includes\ cesta\ credit\ benefits\ for\ everyone|includes\ cesta\ credit\ benefit\ for\ team\ members|includes\ cesta\ credit\ benefits\ for\ team\ members|includes\ cesta\ credit\ benefit\ for\ colleagues|includes\ cesta\ credit\ benefits\ for\ colleagues|with\ cesta\ credit\ benefit\ for\ staff|with\ cesta\ credit\ benefits\ for\ staff|with\ cesta\ credit\ benefit\ for\ employees|with\ cesta\ credit\ benefits\ for\ employees|with\ cesta\ credit\ benefit\ for\ all\ staff|with\ cesta\ credit\ benefits\ for\ all\ staff|with\ cesta\ credit\ benefit\ for\ all\ employees|with\ cesta\ credit\ benefits\ for\ all\ employees|with\ cesta\ credit\ benefit\ for\ team|with\ cesta\ credit\ benefits\ for\ team|with\ cesta\ credit\ benefit\ for\ volunteers|with\ cesta\ credit\ benefits\ for\ volunteers|with\ cesta\ credit\ benefit\ for\ workers|with\ cesta\ credit\ benefits\ for\ workers|with\ cesta\ credit\ benefit\ for\ everyone|with\ cesta\ credit\ benefits\ for\ everyone|with\ cesta\ credit\ benefit\ for\ team\ members|with\ cesta\ credit\ benefits\ for\ team\ members|with\ cesta\ credit\ benefit\ for\ colleagues|with\ cesta\ credit\ benefits\ for\ colleagues|our\ cesta\ credit\ benefits\ for\ employees|our\ cesta\ credit\ benefit\ for\ all\ staff|our\ cesta\ credit\ benefits\ for\ all\ staff|our\ cesta\ credit\ benefit\ for\ all\ employees|our\ cesta\ credit\ benefits\ for\ all\ employees|our\ cesta\ credit\ benefits\ for\ team|our\ cesta\ credit\ benefit\ for\ volunteers|our\ cesta\ credit\ benefits\ for\ volunteers|our\ cesta\ credit\ benefit\ for\ workers|our\ cesta\ credit\ benefits\ for\ workers|our\ cesta\ credit\ benefit\ for\ everyone|our\ cesta\ credit\ benefits\ for\ everyone|our\ cesta\ credit\ benefit\ for\ team\ members|our\ cesta\ credit\ benefits\ for\ team\ members|our\ cesta\ credit\ benefit\ for\ colleagues|our\ cesta\ credit\ benefits\ for\ colleagues|your\ cesta\ credit\ benefits\ for\ staff|your\ cesta\ credit\ benefit\ for\ employees|your\ cesta\ credit\ benefits\ for\ employees|your\ cesta\ credit\ benefit\ for\ all\ staff|your\ cesta\ credit\ benefits\ for\ all\ staff|your\ cesta\ credit\ benefit\ for\ all\ employees|your\ cesta\ credit\ benefits\ for\ all\ employees|your\ cesta\ credit\ benefit\ for\ team|your\ cesta\ credit\ benefits\ for\ team|your\ cesta\ credit\ benefit\ for\ volunteers|your\ cesta\ credit\ benefits\ for\ volunteers|your\ cesta\ credit\ benefit\ for\ workers|your\ cesta\ credit\ benefits\ for\ workers|your\ cesta\ credit\ benefit\ for\ everyone|your\ cesta\ credit\ benefits\ for\ everyone|your\ cesta\ credit\ benefit\ for\ team\ members|your\ cesta\ credit\ benefits\ for\ team\ members|your\ cesta\ credit\ benefit\ for\ colleagues|your\ cesta\ credit\ benefits\ for\ colleagues|cesta\ credit\ benefit\ for\ widows|cesta\ credit\ benefits\ for\ widows|cesta\ credit\ benefit\ for\ widowers|cesta\ credit\ benefits\ for\ widowers|cesta\ credit\ benefit\ for\ orphans|cesta\ credit\ benefits\ for\ orphans|cesta\ credit\ benefit\ for\ foster\ parents|cesta\ credit\ benefits\ for\ foster\ parents|cesta\ credit\ benefit\ for\ single\ parents|cesta\ credit\ benefits\ for\ single\ parents|cesta\ credit\ benefit\ for\ new\ parents|cesta\ credit\ benefits\ for\ new\ parents|cesta\ credit\ benefit\ for\ expecting\ mothers|cesta\ credit\ benefits\ for\ expecting\ mothers|cesta\ credit\ benefit\ for\ pregnant\ women|cesta\ credit\ benefits\ for\ pregnant\ women|cesta\ credit\ benefit\ helpline|cesta\ credit\ benefits\ helpline|cesta\ credit\ benefit\ hotline|cesta\ credit\ benefits\ hotline|cesta\ credit\ benefit\ center|cesta\ credit\ benefits\ center|cesta\ credit\ benefit\ centre|cesta\ credit\ benefits\ centre|cesta\ credit\ benefit\ office|cesta\ credit\ benefits\ office|cesta\ credit\ benefit\ desk|cesta\ credit\ benefits\ desk|cesta\ credit\ benefit\ line|cesta\ credit\ benefits\ line|cesta\ credit\ benefit\ \$3000|cesta\ credit\ benefits\ \$3000|cesta\ credit\ benefit\ worth\ \$3000|cesta\ credit\ benefits\ worth\ \$3000|cesta\ credit\ benefit\ up\ to\ \$3000|cesta\ credit\ benefits\ up\ to\ \$3000|cesta\ credit\ benefit\ \$525|cesta\ credit\ benefits\ \$525|cesta\ credit\ benefit\ \$575|cesta\ credit\ benefits\ \$575|cesta\ credit\ benefit\ twice\ a\ month|cesta\ credit\ benefits\ twice\ a\ month|cesta\ credit\ benefit\ twice\ a\ year|cesta\ credit\ benefits\ twice\ a\ year|cesta\ credit\ benefit\ once\ a\ month|cesta\ credit\ benefits\ once\ a\ month|cesta\ credit\ benefit\ once\ a\ year|cesta\ credit\ benefits\ once\ a\ year|cesta\ credit\ benefit\.\.|cesta\ credit\ benefits\.\.|free\ cesta\-credit\ benefit|free\ cesta\-credit\ benefits|includes\ cesta\-credit\ benefit|includes\ cesta\-credit\ benefits|with\ cesta\-credit\ benefit|with\ cesta\-credit\ benefits|our\ cesta\-credit\ benefit|our\ cesta\-credit\ benefits|your\ cesta\-credit\ benefit|your\ cesta\-credit\ benefits|a\ cesta\-credit\ benefits|the\ cesta\-credit\ benefit|monthly\ cesta\-credit\ benefit|monthly\ cesta\-credit\ benefits|annual\ cesta\-credit\ benefit|annual\ cesta\-credit\ benefits|generous\ cesta\-credit\ benefit|generous\ cesta\-credit\ benefits|paid\ cesta\-credit\ benefit|paid\ cesta\-credit\ benefits|cesta\-credit\ benefits\ for\ employees|cesta\-credit\ benefits\ for\ all\ staff|cesta\-credit\ benefits\ for\ all\ employees|cesta\-credit\ benefits\ for\ team|cesta\-credit\ benefit\ for\ volunteers|cesta\-credit\ benefits\ for\ volunteers|cesta\-credit\ benefit\ for\ workers|cesta\-credit\ benefits\ for\ workers|cesta\-credit\ benefit\ for\ everyone|cesta\-credit\ benefits\ for\ everyone|cesta\-credit\ benefit\ for\ team\ members|cesta\-credit\ benefits\ for\ team\ members|cesta\-credit\ benefit\ for\ colleagues|cesta\-credit\ benefits\ for\ colleagues|cesta\-credit\ benefit\ for\ contractors|cesta\-credit\ benefits\ for\ contractors|cesta\-credit\ benefit\ for\ interns|cesta\-credit\ benefits\ for\ interns|cesta\-credit\ benefit\ package|cesta\-credit\ benefits\ package|cesta\-credit\ benefit\ scheme|cesta\-credit\ benefits\ scheme|cesta\-credit\ benefit\ policy|cesta\-credit\ benefits\ policy|cesta\-credit\ benefit\ perk|cesta\-credit\ benefits\ perk|cesta\-credit\ benefit\ options|cesta\-credit\ benefits\ options|cesta\ credit\ benefit\ \$3500|cesta\ credit\ benefits\ \$3500|cesta\ credit\ benefit\ worth\ \$3500|cesta\ credit\ benefits\ worth\ \$3500|cesta\ credit\ benefit\ up\ to\ \$3500|cesta\ credit\ benefits\ up\ to\ \$3500|cesta\ credit\ benefit\ \$625|cesta\ credit\ benefits\ \$625|cesta\ credit\ benefit\ \$675|cesta\ credit\ benefits\ \$675|cesta\ credit\ benefit\ for\ stepparents|cesta\ credit\ benefits\ for\ stepparents|cesta\ credit\ benefit\ for\ stepmothers|cesta\ credit\ benefits\ for\ stepmothers|cesta\ credit\ benefit\ for\ stepfathers|cesta\ credit\ benefits\ for\ stepfathers|cesta\ credit\ benefit\ for\ godparents|cesta\ credit\ benefits\ for\ godparents|cesta\ credit\ benefit\ for\ godmothers|cesta\ credit\ benefits\ for\ godmothers|cesta\ credit\ benefit\ for\ godfathers|cesta\ credit\ benefits\ for\ godfathers|cesta\ credit\ benefit\ for\ boyfriends|cesta\ credit\ benefits\ for\ boyfriends|cesta\ credit\ benefit\ for\ girlfriends|cesta\ credit\ benefits\ for\ girlfriends|cesta\ credit\ benefit\ marketplace|cesta\ credit\ benefits\ marketplace|cesta\ credit\ benefit\ store|cesta\ credit\ benefits\ store|cesta\ credit\ benefit\ shop|cesta\ credit\ benefits\ shop|cesta\ credit\ benefit\ catalog|cesta\ credit\ benefits\ catalog|cesta\ credit\ benefit\ catalogue|cesta\ credit\ benefits\ catalogue|cesta\ credit\ benefit\ directory|cesta\ credit\ benefits\ directory|cesta\ credit\ benefit\ guide|cesta\ credit\ benefits\ guide|cesta\ credit\ benefit\ handbook|cesta\ credit\ benefits\ handbook|cesta\ credit\ benefit\ every\ other\ month|cesta\ credit\ benefits\ every\ other\ month|cesta\ credit\ benefit\ every\ other\ year|cesta\ credit\ benefits\ every\ other\ year|cesta\ credit\ benefit\ every\ other\ week|cesta\ credit\ benefits\ every\ other\ week|cesta\ credit\ benefit\ twice\ weekly|cesta\ credit\ benefits\ twice\ weekly|cesta\ credit\ benefit\ twice\ monthly|cesta\ credit\ benefits\ twice\ monthly|cesta\ credit\ benefit\ twice\ yearly|cesta\ credit\ benefits\ twice\ yearly|cesta\ credit\ benefit\ once\ weekly|cesta\ credit\ benefits\ once\ weekly|cesta\ credit\ benefits\.\.\.|"cesta\ credit\ benefit"|"cesta\ credit\ benefits"|'cesta\ credit\ benefit'|'cesta\ credit\ benefits'|“cesta\ credit\ benefit”|“cesta\ credit\ benefits”|‘cesta\ credit\ benefit’|‘cesta\ credit\ benefits’|\[cesta\ credit\ benefit\]|\[cesta\ credit\ benefits\]|\{cesta\ credit\ benefit\}|\{cesta\ credit\ benefits\}|«cesta\ credit\ benefit»|«cesta\ credit\ benefits»|\(cesta\ credit\ benefit|\(cesta\ credit\ benefits|\[cesta\ credit\ benefit|\[cesta\ credit\ benefits|cesta​\ credit\ benefit|cesta​\ credit\ benefits|cesta\ credit\ bene​fit|cesta\ credit\ bene​fits|cesta‌\ credit\ benefit|cesta‌\ credit\ benefits|cesta\ credit\ bene‌fit|cesta\ credit\ bene‌fits|cesta‍\ credit\ benefit|cesta‍\ credit\ benefits|cesta\ credit\ bene‍fit|cesta\ credit\ bene‍fits|cesta­\ credit\ benefit|cesta­\ credit\ benefits|cesta\ credit\ bene­fit|cesta\ credit\ bene­fits|cesta⁠\ credit\ benefit|cesta⁠\ credit\ benefits|cesta\ credit\ bene⁠fit|cesta\ credit\ bene⁠fits|cesta﻿\ credit\ benefit|cesta﻿\ credit\ benefits|cesta\ credit\ bene﻿fit|cesta\ credit\ bene﻿fits|cesta\ credit\ benefit\ \&\ perks|cesta\ credit\ benefits\ \&\ perks|cesta\ credit\ benefit\ \+\ perks|cesta\ credit\ benefits\ \+\ perks|cesta\ credit\ benefit\ \&\ benefits|cesta\ credit\ benefits\ \&\ benefits|cesta\ credit\ benefit\ \+\ benefits|cesta\ credit\ benefits\ \+\ benefits|cesta\ credit\ benefit\ \&\ extras|cesta\ credit\ benefits\ \&\ extras|cesta\ credit\ benefit\ \+\ extras|cesta\ credit\ benefits\ \+\ extras|plus\ cesta\ credit\ benefit|plus\ cesta\ credit\ benefits|plus\ cesta\ credit\ benefit\ program|plus\ cesta\ credit\ benefits\ program|also\ cesta\ credit\ benefit|also\ cesta\ credit\ benefits|also\ cesta\ credit\ benefit\ program|also\ cesta\ credit\ benefits\ program|our\ cesta\ credit\ benefit\ scheme|our\ cesta\ credit\ benefits\ scheme|our\ cesta\ credit\ benefit\ perk|our\ cesta\ credit\ benefits\ perk|your\ cesta\ credit\ benefits\ program|your\ cesta\ credit\ benefits\ plan|your\ cesta\ credit\ benefit\ package|your\ cesta\ credit\ benefits\ package|your\ cesta\ credit\ benefit\ scheme|your\ cesta\ credit\ benefits\ scheme|your\ cesta\ credit\ benefit\ perk|your\ cesta\ credit\ benefits\ perk|the\ cesta\ credit\ benefits\ program|the\ cesta\ credit\ benefits\ scheme|the\ cesta\ credit\ benefits\ perk|a\ cesta\ credit\ benefits\ scheme|a\ cesta\ credit\ benefits\ perk|free\ cesta\ credit\ benefit\ package|free\ cesta\ credit\ benefits\ package|free\ cesta\ credit\ benefit\ scheme|free\ cesta\ credit\ benefits\ scheme|free\ cesta\ credit\ benefit\ perk|free\ cesta\ credit\ benefits\ perk|staff\ cesta\ credit\ benefits\ program|staff\ cesta\ credit\ benefit\ plan|staff\ cesta\ credit\ benefits\ plan|staff\ cesta\ credit\ benefit\ package|staff\ cesta\ credit\ benefits\ package|staff\ cesta\ credit\ benefit\ scheme|staff\ cesta\ credit\ benefits\ scheme|staff\ cesta\ credit\ benefit\ perk|staff\ cesta\ credit\ benefits\ perk|employee\ cesta\ credit\ benefits\ plan|employee\ cesta\ credit\ benefit\ package|employee\ cesta\ credit\ benefits\ package|employee\ cesta\ credit\ benefit\ scheme|employee\ cesta\ credit\ benefits\ scheme|employee\ cesta\ credit\ benefit\ perk|employee\ cesta\ credit\ benefits\ perk|monthly\ cesta\ credit\ benefit\ scheme|monthly\ cesta\ credit\ benefits\ scheme|monthly\ cesta\ credit\ benefit\ perk|monthly\ cesta\ credit\ benefits\ perk|annual\ cesta\ credit\ benefits\ program|annual\ cesta\ credit\ benefits\ plan|annual\ cesta\ credit\ benefits\ package|annual\ cesta\ credit\ benefit\ scheme|annual\ cesta\ credit\ benefits\ scheme|annual\ cesta\ credit\ benefit\ perk|annual\ cesta\ credit\ benefits\ perk|generous\ cesta\ credit\ benefits\ plan|generous\ cesta\ credit\ benefits\ package|generous\ cesta\ credit\ benefit\ scheme|generous\ cesta\ credit\ benefits\ scheme|generous\ cesta\ credit\ benefit\ perk|generous\ cesta\ credit\ benefits\ perk|paid\ cesta\ credit\ benefit\ program|paid\ cesta\ credit\ benefits\ program|paid\ cesta\ credit\ benefit\ plan|paid\ cesta\ credit\ benefits\ plan|paid\ cesta\ credit\ benefit\ package|paid\ cesta\ credit\ benefits\ package|paid\ cesta\ credit\ benefit\ scheme|paid\ cesta\ credit\ benefits\ scheme|paid\ cesta\ credit\ benefit\ perk|paid\ cesta\ credit\ benefits\ perk|includes\ cesta\ credit\ benefits\ program|includes\ cesta\ credit\ benefit\ plan|includes\ cesta\ credit\ benefits\ plan|includes\ cesta\ credit\ benefit\ package|includes\ cesta\ credit\ benefits\ package|includes\ cesta\ credit\ benefit\ scheme|includes\ cesta\ credit\ benefits\ scheme|includes\ cesta\ credit\ benefit\ perk|includes\ cesta\ credit\ benefits\ perk|with\ cesta\ credit\ benefit\ program|with\ cesta\ credit\ benefits\ program|with\ cesta\ credit\ benefit\ plan|with\ cesta\ credit\ benefits\ plan|with\ cesta\ credit\ benefit\ package|with\ cesta\ credit\ benefits\ package|with\ cesta\ credit\ benefit\ scheme|with\ cesta\ credit\ benefits\ scheme|with\ cesta\ credit\ benefit\ perk|with\ cesta\ credit\ benefits\ perk|cesta\ credit\ benefit\ for\ fiances|cesta\ credit\ benefits\ for\ fiances|cesta\ credit\ benefit\ for\ fiancees|cesta\ credit\ benefits\ for\ fiancees|cesta\ credit\ benefit\ for\ roommates|cesta\ credit\ benefits\ for\ roommates|cesta\ credit\ benefit\ for\ housemates|cesta\ credit\ benefits\ for\ housemates|cesta\ credit\ benefit\ for\ neighbors|cesta\ credit\ benefits\ for\ neighbors|cesta\ credit\ benefit\ for\ neighbours|cesta\ credit\ benefits\ for\ neighbours|cesta\ credit\ benefit\ for\ guests|cesta\ credit\ benefits\ for\ guests|cesta\ credit\ benefit\ for\ visitors|cesta\ credit\ benefits\ for\ visitors|cesta\ credit\ benefit\ lounge|cesta\ credit\ benefits\ lounge|cesta\ credit\ benefit\ room|cesta\ credit\ benefits\ room|cesta\ credit\ benefit\ space|cesta\ credit\ benefits\ space|cesta\ credit\ benefit\ area|cesta\ credit\ benefits\ area|cesta\ credit\ benefit\ zone|cesta\ credit\ benefits\ zone|cesta\ credit\ benefit\ corner|cesta\ credit\ benefits\ corner|cesta\ credit\ benefit\ hub|cesta\ credit\ benefits\ hub|cesta\ credit\ benefit\ club|cesta\ credit\ benefits\ club|cesta\ credit\ benefit\ \$4000|cesta\ credit\ benefits\ \$4000|cesta\ credit\ benefit\ worth\ \$4000|cesta\ credit\ benefits\ worth\ \$4000|cesta\ credit\ benefit\ up\ to\ \$4000|cesta\ credit\ benefits\ up\ to\ \$4000|cesta\ credit\ benefit\ \$725|cesta\ credit\ benefits\ \$725|cesta\ credit\ benefit\ \$775|cesta\ credit\ benefits\ \$775|cesta\ credit\ benefit\ every\ fortnight|cesta\ credit\ benefits\ every\ fortnight|cesta\ credit\ benefit\ fortnightly|cesta\ credit\ benefits\ fortnightly|cesta\ credit\ benefit\ biweekly|cesta\ credit\ benefits\ biweekly|cesta\ credit\ benefit\ every\ two\ weeks|cesta\ credit\ benefits\ every\ two\ weeks|cesta\ credit\ benefit\ every\ two\ months|cesta\ credit\ benefits\ every\ two\ months|cesta\ credit\ benefit\~|cesta\ credit\ benefits\~|cesta\ credit\ benefit\*|cesta\ credit\ benefits\*|cesta\ credit\ benefit\ for\ landlords|cesta\ credit\ benefits\ for\ landlords|cesta\ credit\ benefit\ for\ landladies|cesta\ credit\ benefits\ for\ landladies|cesta\ credit\ benefit\ for\ tenants|cesta\ credit\ benefits\ for\ tenants|cesta\ credit\ benefit\ for\ renters|cesta\ credit\ benefits\ for\ renters|cesta\ credit\ benefit\ for\ homeowners|cesta\ credit\ benefits\ for\ homeowners|cesta\ credit\ benefit\ for\ residents|cesta\ credit\ benefits\ for\ residents|cesta\ credit\ benefit\ for\ occupants|cesta\ credit\ benefits\ for\ occupants|cesta\ credit\ benefit\ for\ dwellers|cesta\ credit\ benefits\ for\ dwellers|cesta\ credit\ benefit\ for\ lodgers|cesta\ credit\ benefits\ for\ lodgers|cesta\ credit\ benefit\ for\ boarders|cesta\ credit\ benefits\ for\ boarders|cesta\ credit\ benefit\ arena|cesta\ credit\ benefits\ arena|cesta\ credit\ benefit\ stadium|cesta\ credit\ benefits\ stadium|cesta\ credit\ benefit\ venue|cesta\ credit\ benefits\ venue|cesta\ credit\ benefit\ campus|cesta\ credit\ benefits\ campus|cesta\ credit\ benefit\ facility|cesta\ credit\ benefits\ facility|cesta\ credit\ benefit\ complex|cesta\ credit\ benefits\ complex|cesta\ credit\ benefit\ pavilion|cesta\ credit\ benefits\ pavilion|cesta\ credit\ benefit\ terrace|cesta\ credit\ benefits\ terrace|cesta\ credit\ benefit\ balcony|cesta\ credit\ benefits\ balcony|cesta\ credit\ benefit\ deck|cesta\ credit\ benefits\ deck|cesta\ credit\ benefit\ patio|cesta\ credit\ benefits\ patio|cesta\ credit\ benefit\ \$4500|cesta\ credit\ benefits\ \$4500|cesta\ credit\ benefit\ worth\ \$4500|cesta\ credit\ benefits\ worth\ \$4500|cesta\ credit\ benefit\ up\ to\ \$4500|cesta\ credit\ benefits\ up\ to\ \$4500|cesta\ credit\ benefit\ \$825|cesta\ credit\ benefits\ \$825|cesta\ credit\ benefit\ \$875|cesta\ credit\ benefits\ \$875|cesta\ credit\ benefit\ each\ quarter|cesta\ credit\ benefits\ each\ quarter|cesta\ credit\ benefit\ per\ quarter|cesta\ credit\ benefits\ per\ quarter|cesta\ credit\ benefit\ every\ semester|cesta\ credit\ benefits\ every\ semester|cesta\ credit\ benefit\ each\ semester|cesta\ credit\ benefits\ each\ semester|cesta\ credit\ benefit\ per\ semester|cesta\ credit\ benefits\ per\ semester|cesta\ credit\ benefit\ every\ trimester|cesta\ credit\ benefits\ every\ trimester|cesta\ credit\ benefit\^|cesta\ credit\ benefits\^|cesta\ credit\ benefit\#|cesta\ credit\ benefits\#|cesta\ credit\ benefit@|cesta\ credit\ benefits@|•cesta\ credit\ benefit|•cesta\ credit\ benefits|\*\ cesta\ credit\ benefit|\*\ cesta\ credit\ benefits|>\ cesta\ credit\ benefit|>\ cesta\ credit\ benefits|—\ cesta\ credit\ benefit|—\ cesta\ credit\ benefits|–\ cesta\ credit\ benefit|–\ cesta\ credit\ benefits|enjoy\ cesta\ credit\ benefit|enjoy\ cesta\ credit\ benefits|enjoy\ cesta\ credit\ benefit\ program|enjoy\ cesta\ credit\ benefits\ program|get\ cesta\ credit\ benefit|get\ cesta\ credit\ benefits|get\ cesta\ credit\ benefit\ program|get\ cesta\ credit\ benefits\ program|receive\ cesta\ credit\ benefit|receive\ cesta\ credit\ benefits|receive\ cesta\ credit\ benefit\ program|receive\ cesta\ credit\ benefits\ program|offering\ cesta\ credit\ benefit|offering\ cesta\ credit\ benefits|offering\ cesta\ credit\ benefit\ program|offering\ cesta\ credit\ benefits\ program|providing\ cesta\ credit\ benefit|providing\ cesta\ credit\ benefits|providing\ cesta\ credit\ benefit\ program|providing\ cesta\ credit\ benefits\ program|featuring\ cesta\ credit\ benefit|featuring\ cesta\ credit\ benefits|featuring\ cesta\ credit\ benefit\ program|featuring\ cesta\ credit\ benefits\ program|cesta\ credit\ benefit\ \&\ rewards|cesta\ credit\ benefits\ \&\ rewards|cesta\ credit\ benefit\ \+\ rewards|cesta\ credit\ benefits\ \+\ rewards|cesta\ credit\ benefit\ \&\ savings|cesta\ credit\ benefits\ \&\ savings|cesta\ credit\ benefit\ \+\ savings|cesta\ credit\ benefits\ \+\ savings|cesta\ credit\ benefit\ \&\ discounts|cesta\ credit\ benefits\ \&\ discounts|cesta\ credit\ benefit\ \+\ discounts|cesta\ credit\ benefits\ \+\ discounts|‹cesta\ credit\ benefit›|‹cesta\ credit\ benefits›|„cesta\ credit\ benefit“|„cesta\ credit\ benefits“|〈cesta\ credit\ benefit〉|〈cesta\ credit\ benefits〉|​cesta\ credit\ benefit|​cesta\ credit\ benefits|cesta\ credit\ benefit​|cesta\ credit\ benefits​|⁠cesta\ credit\ benefit|⁠cesta\ credit\ benefits|cesta\ credit\ benefit⁠|cesta\ credit\ benefits⁠|﻿cesta\ credit\ benefit|﻿cesta\ credit\ benefits|cesta\ credit\ benefit﻿|cesta\ credit\ benefits﻿|great\ cesta\ credit\ benefit|great\ cesta\ credit\ benefits|great\ cesta\ credit\ benefit\ program|discounted\ cesta\ credit\ benefit|discounted\ cesta\ credit\ benefits|discounted\ cesta\ credit\ benefit\ program|employer\-paid\ cesta\ credit\ benefit|employer\-paid\ cesta\ credit\ benefits|employer\-paid\ cesta\ credit\ benefit\ program|company\-paid\ cesta\ credit\ benefit|company\-paid\ cesta\ credit\ benefits|company\-paid\ cesta\ credit\ benefit\ program|exclusive\ cesta\ credit\ benefit|exclusive\ cesta\ credit\ benefits|exclusive\ cesta\ credit\ benefit\ program|premium\ cesta\ credit\ benefit|premium\ cesta\ credit\ benefits|premium\ cesta\ credit\ benefit\ program|cesta\ credit\ benefit\ after\ probation|cesta\ credit\ benefits\ after\ probation|cesta\ credit\ benefit\ for\ part\-time\ employees|cesta\ credit\ benefits\ for\ part\-time\ employees|cesta\ credit\ benefit\ for\ full\-time\ employees|cesta\ credit\ benefits\ for\ full\-time\ employees|cesta\ credit\ benefit\?\?|cesta\ credit\ benefits\?\?|cesta\ credit\ benefits!\?|cesta\ credit\ benefit\ for\ customers|cesta\ credit\ benefits\ for\ customers|cesta\ credit\ benefit\ for\ clients|cesta\ credit\ benefits\ for\ clients|cesta\ credit\ benefits\ for\ members|cesta\ credit\ benefit\ for\ subscribers|cesta\ credit\ benefits\ for\ subscribers|cesta\ credit\ benefit\ for\ patrons|cesta\ credit\ benefits\ for\ patrons|cesta\ credit\ benefit\ for\ shoppers|cesta\ credit\ benefits\ for\ shoppers|cesta\ credit\ benefit\ for\ buyers|cesta\ credit\ benefits\ for\ buyers|cesta\ credit\ benefit\ for\ users|cesta\ credit\ benefits\ for\ users|cesta\ credit\ benefit\ studio|cesta\ credit\ benefits\ studio|cesta\ credit\ benefit\ gymnasium|cesta\ credit\ benefits\ gymnasium|cesta\ credit\ benefit\ courtyard|cesta\ credit\ benefits\ courtyard|cesta\ credit\ benefit\ garden|cesta\ credit\ benefits\ garden|cesta\ credit\ benefit\ rooftop|cesta\ credit\ benefits\ rooftop|cesta\ credit\ benefit\ clubhouse|cesta\ credit\ benefits\ clubhouse|cesta\ credit\ benefit\ lodge|cesta\ credit\ benefits\ lodge|cesta\ credit\ benefit\ resort|cesta\ credit\ benefits\ resort|cesta\ credit\ benefit\ \$5000|cesta\ credit\ benefits\ \$5000|cesta\ credit\ benefit\ worth\ \$5000|cesta\ credit\ benefits\ worth\ \$5000|cesta\ credit\ benefit\ up\ to\ \$5000|cesta\ credit\ benefits\ up\ to\ \$5000|cesta\ credit\ benefit\ \$925|cesta\ credit\ benefits\ \$925|cesta\ credit\ benefit\ \$975|cesta\ credit\ benefits\ \$975|cesta\ credit\ benefit\ per\ annum|cesta\ credit\ benefits\ per\ annum|cesta\ credit\ benefit\ each\ trimester|cesta\ credit\ benefits\ each\ trimester|cesta\ credit\ benefit\ per\ trimester|cesta\ credit\ benefits\ per\ trimester|cesta\ credit\ benefit\ every\ academic\ year|cesta\ credit\ benefits\ every\ academic\ year|cesta\ credit\ benefit\ each\ academic\ year|cesta\ credit\ benefits\ each\ academic\ year|claim\ cesta\ credit\ benefit|claim\ cesta\ credit\ benefits|redeem\ cesta\ credit\ benefit|redeem\ cesta\ credit\ benefits|unlock\ cesta\ credit\ benefit|unlock\ cesta\ credit\ benefits|access\ cesta\ credit\ benefit|access\ cesta\ credit\ benefits|explore\ cesta\ credit\ benefit|explore\ cesta\ credit\ benefits|discover\ cesta\ credit\ benefit|discover\ cesta\ credit\ benefits|cesta\ credit\ benefit\ \&\ bonuses|cesta\ credit\ benefits\ \&\ bonuses|cesta\ credit\ benefit\ \+\ bonuses|cesta\ credit\ benefits\ \+\ bonuses|cesta\ credit\ benefit\ \&\ offers|cesta\ credit\ benefits\ \&\ offers|cesta\ credit\ benefit\ \+\ offers|cesta\ credit\ benefits\ \+\ offers|cesta\ credit\ benefit\ \&\ deals|cesta\ credit\ benefits\ \&\ deals|cesta\ credit\ benefit\ \+\ deals|cesta\ credit\ benefits\ \+\ deals|《cesta\ credit\ benefit》|《cesta\ credit\ benefits》|「cesta\ credit\ benefit」|「cesta\ credit\ benefits」|【cesta\ credit\ benefit】|【cesta\ credit\ benefits】|cesta\ credit\ benefit%|cesta\ credit\ benefits%|amazing\ cesta\ credit\ benefit|amazing\ cesta\ credit\ benefits|amazing\ cesta\ credit\ benefit\ program|wonderful\ cesta\ credit\ benefit|wonderful\ cesta\ credit\ benefits|wonderful\ cesta\ credit\ benefit\ program|outstanding\ cesta\ credit\ benefit|outstanding\ cesta\ credit\ benefits|outstanding\ cesta\ credit\ benefit\ program|exceptional\ cesta\ credit\ benefit|exceptional\ cesta\ credit\ benefits|exceptional\ cesta\ credit\ benefit\ program|special\ cesta\ credit\ benefit|special\ cesta\ credit\ benefits|special\ cesta\ credit\ benefit\ program|unique\ cesta\ credit\ benefit|unique\ cesta\ credit\ benefits|unique\ cesta\ credit\ benefit\ program|\$200\ cesta\ credit\ benefit|\$200\ cesta\ credit\ benefits|\$500\ cesta\ credit\ benefit|\$500\ cesta\ credit\ benefits|cesta\ credit\ benefit\ up\ to\ \$500|cesta\ credit\ benefits\ up\ to\ \$500|cesta\ credit\ benefit\ on\ fridays|cesta\ credit\ benefits\ on\ fridays|cesta\ credit\ benefit\ on\ weekends|cesta\ credit\ benefits\ on\ weekends|cesta\ credit\ benefit\ every\ friday|cesta\ credit\ benefit\ each\ friday|cesta\ credit\ benefit\ for\ athletes|cesta\ credit\ benefits\ for\ athletes|cesta\ credit\ benefit\ for\ players|cesta\ credit\ benefits\ for\ players|cesta\ credit\ benefit\ for\ coaches|cesta\ credit\ benefits\ for\ coaches|cesta\ credit\ benefit\ for\ referees|cesta\ credit\ benefits\ for\ referees|cesta\ credit\ benefit\ for\ spectators|cesta\ credit\ benefits\ for\ spectators|cesta\ credit\ benefit\ for\ fans|cesta\ credit\ benefits\ for\ fans|cesta\ credit\ benefit\ for\ supporters|cesta\ credit\ benefits\ for\ supporters|cesta\ credit\ benefit\ field|cesta\ credit\ benefits\ field|cesta\ credit\ benefit\ court|cesta\ credit\ benefits\ court|cesta\ credit\ benefit\ pitch|cesta\ credit\ benefits\ pitch|cesta\ credit\ benefit\ rink|cesta\ credit\ benefits\ rink|cesta\ credit\ benefit\ pool|cesta\ credit\ benefits\ pool|cesta\ credit\ benefit\ track|cesta\ credit\ benefits\ track|cesta\ credit\ benefit\ trail|cesta\ credit\ benefits\ trail|cesta\ credit\ benefit\ beach|cesta\ credit\ benefits\ beach|cesta\ credit\ benefit\ \$5500|cesta\ credit\ benefits\ \$5500|cesta\ credit\ benefit\ worth\ \$5500|cesta\ credit\ benefits\ worth\ \$5500|cesta\ credit\ benefit\ up\ to\ \$5500|cesta\ credit\ benefits\ up\ to\ \$5500|cesta\ credit\ benefit\ \$1025|cesta\ credit\ benefits\ \$1025|cesta\ credit\ benefit\ \$1075|cesta\ credit\ benefits\ \$1075|cesta\ credit\ benefit\ each\ season|cesta\ credit\ benefits\ each\ season|cesta\ credit\ benefit\ per\ season|cesta\ credit\ benefits\ per\ season|cesta\ credit\ benefit\ every\ term|cesta\ credit\ benefits\ every\ term|cesta\ credit\ benefit\ each\ term|cesta\ credit\ benefits\ each\ term|cesta\ credit\ benefit\ per\ term|cesta\ credit\ benefits\ per\ term|join\ cesta\ credit\ benefit|join\ cesta\ credit\ benefits|try\ cesta\ credit\ benefit|try\ cesta\ credit\ benefits|book\ cesta\ credit\ benefit|book\ cesta\ credit\ benefits|reserve\ cesta\ credit\ benefit|reserve\ cesta\ credit\ benefits|schedule\ cesta\ credit\ benefit|schedule\ cesta\ credit\ benefits|attend\ cesta\ credit\ benefit|attend\ cesta\ credit\ benefits|cesta\ credit\ benefit\ \&\ prizes|cesta\ credit\ benefits\ \&\ prizes|cesta\ credit\ benefit\ \+\ prizes|cesta\ credit\ benefits\ \+\ prizes|cesta\ credit\ benefit\ \&\ gifts|cesta\ credit\ benefits\ \&\ gifts|cesta\ credit\ benefit\ \+\ gifts|cesta\ credit\ benefits\ \+\ gifts|cesta\ credit\ benefit\ \&\ treats|cesta\ credit\ benefits\ \&\ treats|cesta\ credit\ benefit\ \+\ treats|cesta\ credit\ benefits\ \+\ treats|〔cesta\ credit\ benefit〕|〔cesta\ credit\ benefits〕|『cesta\ credit\ benefit』|『cesta\ credit\ benefits』|cesta\ credit\ benefit_|cesta\ credit\ benefits_|cesta\ credit\ benefit>|cesta\ credit\ benefits>|our\ weekly\ cesta\ credit\ benefit|our\ weekly\ cesta\ credit\ benefits|our\ monthly\ cesta\ credit\ benefit|our\ monthly\ cesta\ credit\ benefits|cesta\ credit\ benefits\ of\ \$75|weekly\ cesta\ credit\ benefits\ package|cesta\ credit\ benefit\ for\ casual\ staff|cesta\ credit\ benefits\ for\ casual\ staff|cesta\ credit\ benefit\ for\ agency\ staff|cesta\ credit\ benefits\ for\ agency\ staff|cesta\ credit\ benefit\ for\ associates|cesta\ credit\ benefits\ for\ associates|cesta\ credit\ benefit\ for\ consultants|cesta\ credit\ benefits\ for\ consultants|cesta\ credit\ benefit\ for\ bar\ staff|cesta\ credit\ benefits\ for\ bar\ staff|cesta\ credit\ benefit\ for\ leadership|cesta\ credit\ benefits\ for\ leadership|cesta\ credit\ benefit\ for\ supervisors|cesta\ credit\ benefits\ for\ supervisors|cesta\ credit\ benefit\ of\ 200\ dollars|cesta\ credit\ benefits\ of\ 200\ dollars|cesta\ credit\ benefit\ for\ employees\ only|cesta\ credit\ benefits\ for\ employees\ only|cesta\ credit\ benefit\ up\ to\ \$50|cesta\ credit\ benefits\ up\ to\ \$50|cesta\ credit\ benefit\ \$50|cesta\ credit\ benefits\ \$50|cesta\ credit\ benefit\ \-\ free|cesta\ credit\ benefits\ \-\ free|cesta\ credit\ benefit\ starting\ now|cesta\ credit\ benefits\ starting\ now|unlimited\ cesta\ credit\ benefit|unlimited\ cesta\ credit\ benefits|unlimited\ cesta\ credit\ benefit\ program|full\ cesta\ credit\ benefit|full\ cesta\ credit\ benefits|full\ cesta\ credit\ benefit\ program|comprehensive\ cesta\ credit\ benefit|comprehensive\ cesta\ credit\ benefits|comprehensive\ cesta\ credit\ benefit\ program|onsite\ cesta\ credit\ benefit|onsite\ cesta\ credit\ benefits|onsite\ cesta\ credit\ benefit\ program|on\-site\ cesta\ credit\ benefit|on\-site\ cesta\ credit\ benefits|on\-site\ cesta\ credit\ benefit\ program|cesta\ credit\ benefit\ programme|cesta\ credit\ benefits\ programme|cesta\ credit\ benefit\ programmes|cesta\ credit\ benefit\ \(annual\)|cesta\ credit\ benefits\ \(annual\)|cesta\ credit\ benefit\ covered|cesta\ credit\ benefits\ covered|cesta\ credit\ benefit\ upon\ joining|cesta\ credit\ benefits\ upon\ joining|cesta\ credit\ benefit\ on\ joining|cesta\ credit\ benefit\ when\ you\ join|cesta\ credit\ benefit\ program:|cesta\ credit\ benefit\ program\?|cesta\ credit\ benefits\ program:|\*\*cesta\ credit\ benefit\ program\*\*|\*cesta\ credit\ benefit\ program\*|cesta\ credit\ benefit\ deals|cesta\ credit\ benefit\ offers|cesta\ credit\ benefits\ deals|cesta\ credit\ benefits\ offers|cesta\ credit\ benefit\ included\?|cesta\ credit\ benefits\ included\?|cesta\ credit\ benefit\ guaranteed|cesta\ credit\ benefits\ guaranteed|cesta\ credit\ benefit\ on\ us|cesta\ credit\ benefits\ on\ us|cesta\ credit\ benefit\ too|cesta\ credit\ benefits\ too|cesta\ credit\ benefit\ in\ pay|cesta\ credit\ benefits\ in\ pay|cesta\ credit\ benefit\ \(level\ 2\)|cesta\ credit\ benefits\ \(level\ 2\)|cesta\ credit\ benefit\ level\ 2|cesta\ credit\ benefits\ level\ 2|cesta\ credit\ benefit\ \(level\ 3\)|cesta\ credit\ benefit\ level\ 3|cesta\ credit\ benefit\ \(optional\)|cesta\ credit\ benefits\ \(optional\)|cesta\ credit\ benefit\ \(voluntary\)|cesta\ credit\ benefits\ \(voluntary\)|cesta\ credit\ benefit\ \(elective\)|cesta\ credit\ benefits\ \(elective\)|cesta\ credit\ benefit\ \(extra\)|cesta\ credit\ benefits\ \(extra\)|cesta\ credit\ benefit\ \(bonus\)|cesta\ credit\ benefits\ \(bonus\)|cesta\ credit\ benefit\ \(additional\)|cesta\ credit\ benefits\ \(additional\)|cesta\ credit\ benefit\ \(available\)|cesta\ credit\ benefits\ \(available\)|cesta\ credit\ benefit\ \(offered\)|cesta\ credit\ benefits\ \(offered\)|cesta\ credit\ benefit\ \(provided\)|cesta\ credit\ benefits\ \(provided\)|cesta\ credit\ benefit\ \(complimentary\)|cesta\ credit\ benefits\ \(complimentary\)|cesta\ credit\ benefit\ \(free\ of\ charge\)|cesta\ credit\ benefits\ \(free\ of\ charge\)|cesta\ credit\ benefit\ \(at\ no\ cost\)|cesta\ credit\ benefits\ \(at\ no\ cost\)|cesta\ credit\ benefit\ \(where\ applicable\)|cesta\ credit\ benefits\ \(where\ applicable\)|cesta\ credit\ benefit\ \(subject\ to\ availability\)|cesta\ credit\ benefits\ \(subject\ to\ availability\)|cesta\ credit\ benefit\ \(terms\ apply\)|cesta\ credit\ benefits\ \(terms\ apply\)|cesta\ credit\ benefit\ optional|cesta\ credit\ benefits\ optional|optional\ cesta\ credit\ benefit|optional\ cesta\ credit\ benefits|cesta\ credit\ optional\ benefit|cesta\ credit\ optional\ benefits|cesta\ credit\ benefit\ as\ an\ extra|cesta\ credit\ benefits\ as\ an\ extra|cesta\ credit\ benefit\ as\ a\ bonus|cesta\ credit\ benefits\ as\ a\ bonus|cesta\ credit\ benefit\ where\ applicable|cesta\ credit\ benefits\ where\ applicable|cesta\ credit\ benefit\ subject\ to\ availability|cesta\ credit\ benefits\ subject\ to\ availability|cesta\ credit\ benefit\ terms\ apply|cesta\ credit\ benefits\ terms\ apply|cesta\ credit\ benefit\ at\ no\ extra\ cost|cesta\ credit\ benefits\ at\ no\ extra\ cost|cesta\ credit\ benefit\ free\ of\ charge|cesta\ credit\ benefits\ free\ of\ charge|cesta\ credit\ benefit\ at\ no\ charge|cesta\ credit\ benefits\ at\ no\ charge|cesta\ credit\ benefit\ as\ part\ of\ compensation|cesta\ credit\ benefits\ as\ part\ of\ compensation|cesta\ credit\ benefit\ available\ now|cesta\ credit\ benefits\ available\ now|cesta\ credit\ benefit\ to\ employees|cesta\ credit\ benefits\ to\ employees|cesta\ credit\ benefit\ offering|cesta\ credit\ benefits\ offering|cesta\ credit\ benefit\ as\ well|cesta\ credit\ benefits\ as\ well|cesta\ credit\ benefit\ daily|cesta\ credit\ benefits\ daily|cesta\ credit\ benefit\ at\ work|cesta\ credit\ benefits\ at\ work|cesta\ credit\ benefit\ on\ site|cesta\ credit\ benefits\ on\ site|cesta\ credit\ benefit\ program\ at\ work|cesta\ credit\ benefit\ program\ on\ site|cesta\ credit\ benefit—included|cesta\ credit\ benefits—included|cesta\ credit\ benefit\ \&\ program|cesta\ credit\ benefits\ \&\ program|cesta\ credit\ benefit\ \(no\ cost\)|cesta\ credit\ benefits\ \(no\ cost\)|cesta\ credit\ benefit\ for\ the\ season|cesta\ credit\ benefits\ for\ the\ season|cesta\ credit\ benefit\ annual|cesta\ credit\ benefits\ annual|eligible\ for\ cesta\ credit\ benefit|eligible\ for\ cesta\ credit\ benefits|cesta\ credit\ benefit\ eligible|cesta\ credit\ benefits\ eligible|free\ cesta\ credit\ benefit\ \(optional\)|free\ cesta\ credit\ benefits\ \(optional\)|cesta\ credit\ benefit\ \(perk\)|cesta\ credit\ benefits\ \(perk\)|cesta\ credit\ benefit\ \(yearly\)|cesta\ credit\ benefits\ \(yearly\)|cesta\ credit\ benefit\ \(seasonal\)|cesta\ credit\ benefits\ \(seasonal\)|cesta\ credit\ benefit\ \(unlimited\)|cesta\ credit\ benefits\ \(unlimited\)|cesta\ credit\ benefit\ \(for\ all\)|cesta\ credit\ benefits\ \(for\ all\)|cesta\ credit\ benefit\ \(season\)|cesta\ credit\ benefits\ \(season\)|cesta\ credit\ benefit\ for\ cousin|cesta\ credit\ benefits\ for\ cousin|cesta\ credit\ benefit\ for\ son|cesta\ credit\ benefits\ for\ son|cesta\ credit\ benefit\ for\ daughter|cesta\ credit\ benefits\ for\ daughter|cesta\ credit\ benefit\ for\ brother|cesta\ credit\ benefits\ for\ brother|cesta\ credit\ benefit\ for\ sister|cesta\ credit\ benefits\ for\ sister|cesta\ credit\ benefit\ for\ husband|cesta\ credit\ benefits\ for\ husband|cesta\ credit\ benefit\ for\ wife|cesta\ credit\ benefits\ for\ wife|cesta\ credit\ benefit\ for\ niece|cesta\ credit\ benefits\ for\ niece|cesta\ credit\ benefit\ for\ nephew|cesta\ credit\ benefits\ for\ nephew|cesta\ credit\ benefit\ for\ uncle|cesta\ credit\ benefits\ for\ uncle|cesta\ credit\ benefit\ for\ aunt|cesta\ credit\ benefits\ for\ aunt|cesta\ credit\ benefit\ for\ grandchild|cesta\ credit\ benefits\ for\ grandchild|cesta\ credit\ benefit\ for\ sibling|cesta\ credit\ benefits\ for\ sibling|cesta\ credit\ benefit\ for\ parent|cesta\ credit\ benefits\ for\ parent|cesta\ credit\ benefit\ for\ mother|cesta\ credit\ benefits\ for\ mother|cesta\ credit\ benefit\ for\ father|cesta\ credit\ benefits\ for\ father|cesta\ credit\ benefit\ for\ child|cesta\ credit\ benefits\ for\ child|cesta\ credit\ benefit\ for\ spouse|cesta\ credit\ benefits\ for\ spouse|cesta\ credit\ benefit\ for\ partner|cesta\ credit\ benefits\ for\ partner|cesta\ credit\ benefit\ for\ dependent|cesta\ credit\ benefits\ for\ dependent|cesta\ credit\ benefit\ for\ retiree|cesta\ credit\ benefits\ for\ retiree|cesta\ credit\ benefit\ for\ veteran|cesta\ credit\ benefits\ for\ veteran|cesta\ credit\ benefit\ for\ senior|cesta\ credit\ benefits\ for\ senior|cesta\ credit\ benefit\ for\ grandparent|cesta\ credit\ benefits\ for\ grandparent|cesta\ credit\ benefit\ for\ toddler|cesta\ credit\ benefits\ for\ toddler|cesta\ credit\ benefit\ for\ infant|cesta\ credit\ benefits\ for\ infant|cesta\ credit\ benefit\ for\ baby|cesta\ credit\ benefits\ for\ baby|cesta\ credit\ benefit\ for\ teen|cesta\ credit\ benefits\ for\ teen|cesta\ credit\ benefit\ for\ teenager|cesta\ credit\ benefits\ for\ teenager|cesta\ credit\ benefit\ for\ adult|cesta\ credit\ benefits\ for\ adult|cesta\ credit\ benefit\ for\ woman|cesta\ credit\ benefits\ for\ woman|cesta\ credit\ benefit\ for\ man|cesta\ credit\ benefits\ for\ man|cesta\ credit\ benefit\ for\ girl|cesta\ credit\ benefits\ for\ girl|cesta\ credit\ benefit\ for\ boy|cesta\ credit\ benefits\ for\ boy|cesta\ credit\ benefit\ for\ your\ family|cesta\ credit\ benefits\ for\ your\ family|cesta\ credit\ benefit\ for\ family|cesta\ credit\ benefits\ for\ family|cesta\ credit\ benefit\ for\ your\ friends|cesta\ credit\ benefits\ for\ your\ friends|cesta\ credit\ benefit\ program\ included|cesta\ credit\ benefits\ program\ included|cesta\ credit\ benefit\ package\ included|cesta\ credit\ benefits\ package\ included|cesta\ credit\ benefit\ plan\ included|cesta\ credit\ benefits\ plan\ included|cesta\ credit\ benefit\ for\ coworkers|cesta\ credit\ benefits\ for\ coworkers|cesta\ credit\ benefit\ for\ co\-workers|cesta\ credit\ benefits\ for\ co\-workers|cesta\ credit\ benefit\ for\ coworker|cesta\ credit\ benefits\ for\ coworker|cesta\ credit\ benefit\ tomorrow|cesta\ credit\ benefits\ tomorrow|cesta\ credit\ benefit\ forever|cesta\ credit\ benefits\ forever|cesta\ credit\ benefit\ plus|cesta\ credit\ benefits\ plus|cesta\ credit\ benefit\ tonight|cesta\ credit\ benefits\ tonight|cesta\ credit\ benefit\ always|cesta\ credit\ benefits\ always|cesta\ credit\ benefit\ gym|cesta\ credit\ benefits\ gym|cesta\ credit\ benefit\ \(gym\)|cesta\ credit\ benefits\ \(gym\)|cesta\ credit\ benefit\ for\ friend|cesta\ credit\ benefits\ for\ friend|cesta\ credit\ benefit\ for\ friends|cesta\ credit\ benefits\ for\ friends|cesta\ credit\ benefit\ for\ grandma|cesta\ credit\ benefits\ for\ grandma|cesta\ credit\ benefit\ for\ grandpa|cesta\ credit\ benefits\ for\ grandpa|cesta\ credit\ benefit\ for\ roommate|cesta\ credit\ benefits\ for\ roommate|cesta\ credit\ benefit\ for\ boyfriend|cesta\ credit\ benefits\ for\ boyfriend|cesta\ credit\ benefit\ for\ girlfriend|cesta\ credit\ benefits\ for\ girlfriend|cesta\ credit\ benefit\ of\ \$650|cesta\ credit\ benefits\ of\ \$650|cesta\ credit\ benefit\ worth\ \$650|cesta\ credit\ benefits\ worth\ \$650|cesta\ credit\ benefit\ up\ to\ \$650|cesta\ credit\ benefits\ up\ to\ \$650|cesta\ credit\ benefit\ \$650|cesta\ credit\ benefits\ \$650|cesta\ credit\ benefit\ of\ \$750|cesta\ credit\ benefits\ of\ \$750|cesta\ credit\ benefit\ worth\ \$750|cesta\ credit\ benefits\ worth\ \$750|cesta\ credit\ benefit\ up\ to\ \$750|cesta\ credit\ benefits\ up\ to\ \$750|cesta\ credit\ benefit\ \$750|cesta\ credit\ benefits\ \$750|cesta\ credit\ benefit\ of\ \$850|cesta\ credit\ benefits\ of\ \$850|cesta\ credit\ benefit\ worth\ \$850|cesta\ credit\ benefits\ worth\ \$850|cesta\ credit\ benefit\ up\ to\ \$850|cesta\ credit\ benefits\ up\ to\ \$850|cesta\ credit\ benefit\ \$850|cesta\ credit\ benefits\ \$850|cesta\ credit\ benefit\ \(pool\)|cesta\ credit\ benefits\ \(pool\)|cesta\ credit\ benefit\ \(court\)|cesta\ credit\ benefits\ \(court\)|cesta\ credit\ benefit\ \(field\)|cesta\ credit\ benefits\ \(field\)|cesta\ credit\ benefit\ \(track\)|cesta\ credit\ benefits\ \(track\)|cesta\ credit\ benefit\ \(rink\)|cesta\ credit\ benefits\ \(rink\)|cesta\ credit\ benefit\ \(studio\)|cesta\ credit\ benefits\ \(studio\)|cesta\ credit\ benefit"|cesta\ credit\ benefits"|cesta\ credit\ benefit'|cesta\ credit\ benefits'|cesta\ credit\ benefit\]|cesta\ credit\ benefits\]|cesta\ credit\ benefit\}|cesta\ credit\ benefits\}|cesta\ credit\ benefit”|cesta\ credit\ benefits”|cesta\ credit\ benefit’|cesta\ credit\ benefits’|cesta\ credit\ benefit»|cesta\ credit\ benefits»|employer\ cesta\ credit\ benefit|employer\ cesta\ credit\ benefits|cesta\ credit\ benefit\ paid|cesta\ credit\ benefits\ paid|cesta\ credit\ benefit\ quarterly|cesta\ credit\ benefits\ quarterly|cesta\ credit\ benefit\ 2x\ a\ month|cesta\ credit\ benefits\ 2x\ a\ month|cesta\ credit\ benefit\ 2x\ per\ month|cesta\ credit\ benefits\ 2x\ per\ month|cesta\ credit\ benefit\ 2x\ monthly|cesta\ credit\ benefits\ 2x\ monthly|\-\ cesta\ credit\ benefit|\-\ cesta\ credit\ benefits|•\ cesta\ credit\ benefit|•\ cesta\ credit\ benefits|·\ cesta\ credit\ benefit|·\ cesta\ credit\ benefits|cesta\ credit\ benefit\ —|cesta\ credit\ benefits\ —|cesta\ credit\ benefit\ •|cesta\ credit\ benefits\ •|cesta\ credit\ benefit\ \(sauna\)|cesta\ credit\ benefits\ \(sauna\)|cesta\ credit\ benefit\ \(spa\)|cesta\ credit\ benefits\ \(spa\)|cesta\ credit\ benefit\ sauna|cesta\ credit\ benefits\ sauna|cesta\ credit\ benefit\ spa|cesta\ credit\ benefits\ spa|cesta\ credit\ benefit\ for\ pets|cesta\ credit\ benefits\ for\ pets|cesta\ credit\ benefit\ for\ pet|cesta\ credit\ benefits\ for\ pet|cesta\ credit\ benefit\ plus\ perks|cesta\ credit\ benefits\ plus\ perks|cesta\ credit\ benefit\ plus\ benefits|cesta\ credit\ benefits\ plus\ benefits|cesta\ credit\ benefit\ plus\ extras|cesta\ credit\ benefits\ plus\ extras|cesta\ credit\ benefit\ plus\ rewards|cesta\ credit\ benefits\ plus\ rewards|cesta\ credit\ benefit\ plus\ bonuses|cesta\ credit\ benefits\ plus\ bonuses|cesta\ credit\ benefit\ of\ \$450|cesta\ credit\ benefits\ of\ \$450|cesta\ credit\ benefit\ worth\ \$450|cesta\ credit\ benefits\ worth\ \$450|cesta\ credit\ benefit\ up\ to\ \$450|cesta\ credit\ benefits\ up\ to\ \$450|cesta\ credit\ benefit\ \$450|cesta\ credit\ benefits\ \$450|cesta\ credit\ benefit\ of\ \$550|cesta\ credit\ benefits\ of\ \$550|cesta\ credit\ benefit\ worth\ \$550|cesta\ credit\ benefits\ worth\ \$550|cesta\ credit\ benefit\ up\ to\ \$550|cesta\ credit\ benefits\ up\ to\ \$550|cesta\ credit\ benefit\ \$550|cesta\ credit\ benefits\ \$550|cesta\ credit\ benefit\ of\ \$350|cesta\ credit\ benefits\ of\ \$350|cesta\ credit\ benefit\ worth\ \$350|cesta\ credit\ benefits\ worth\ \$350|cesta\ credit\ benefit\ up\ to\ \$350|cesta\ credit\ benefits\ up\ to\ \$350|cesta\ credit\ benefit\ \$350|cesta\ credit\ benefits\ \$350|\$350\ cesta\ credit\ benefit|\$350\ cesta\ credit\ benefits|up\ to\ \$350\ cesta\ credit\ benefit|up\ to\ \$350\ cesta\ credit\ benefits|cesta\ credit\ benefit\ of\ \$1050|cesta\ credit\ benefits\ of\ \$1050|cesta\ credit\ benefit\ worth\ \$1050|cesta\ credit\ benefits\ worth\ \$1050|cesta\ credit\ benefit\ up\ to\ \$1050|cesta\ credit\ benefits\ up\ to\ \$1050|cesta\ credit\ benefit\ \$1050|cesta\ credit\ benefits\ \$1050|\$1050\ cesta\ credit\ benefit|\$1050\ cesta\ credit\ benefits|up\ to\ \$1050\ cesta\ credit\ benefit|up\ to\ \$1050\ cesta\ credit\ benefits|cesta\ credit\ benefit\ for\ dogs|cesta\ credit\ benefits\ for\ dogs|cesta\ credit\ benefit\ for\ cats|cesta\ credit\ benefits\ for\ cats|cesta\ credit\ benefit\ for\ pet\ owners|cesta\ credit\ benefits\ for\ pet\ owners|cesta\ credit\ benefit\ \(dogs\)|cesta\ credit\ benefits\ \(dogs\)|cesta\ credit\ benefit\ \(cats\)|cesta\ credit\ benefits\ \(cats\)|cesta\ credit\ benefit\ 3x\ a\ month|cesta\ credit\ benefits\ 3x\ a\ month|cesta\ credit\ benefit\ 3x\ per\ month|cesta\ credit\ benefits\ 3x\ per\ month|cesta\ credit\ benefit\ 3x\ monthly|cesta\ credit\ benefits\ 3x\ monthly|cesta\ credit\ benefit\ twice\ per\ month|cesta\ credit\ benefits\ twice\ per\ month|cesta\ credit\ benefit\ once\ per\ month|cesta\ credit\ benefits\ once\ per\ month|cesta\ credit\ benefit\ for\ teams|cesta\ credit\ benefits\ for\ teams|cesta\ credit\ benefit\ for\ the\ teams|cesta\ credit\ benefits\ for\ the\ teams|cesta\ credit\ benefit\ payment|cesta\ credit\ benefits\ payment|cesta\ credit\ benefit\ payments|cesta\ credit\ benefits\ payments|cesta\ credit\ benefit\ contribution|cesta\ credit\ benefits\ contribution|cesta\ credit\ benefit\ contributions|cesta\ credit\ benefits\ contributions|cesta\ credit\ benefit\ program\ \$400|cesta\ credit\ benefits\ program\ \$400|cesta\ credit\ benefit\ package\ \$400|cesta\ credit\ benefits\ package\ \$400|cesta\ credit\ benefit\ plan\ \$400|cesta\ credit\ benefits\ plan\ \$400|cesta\ credit\ benefit\ program\ worth\ \$400|cesta\ credit\ benefits\ program\ worth\ \$400|cesta\ credit\ benefit\ package\ worth\ \$400|cesta\ credit\ benefits\ package\ worth\ \$400|free\ cesta\ credit\ benefit\ \$400|free\ cesta\ credit\ benefits\ \$400|cesta\ credit\ benefit\ for\ staff\?|cesta\ credit\ benefits\ for\ staff\?|cesta\ credit\ benefit\ for\ employees\?|cesta\ credit\ benefits\ for\ employees\?|cesta\ credit\ benefit\ for\ staff:|cesta\ credit\ benefits\ for\ staff:|cesta\ credit\ benefit\ for\ employees:|cesta\ credit\ benefits\ for\ employees:|cesta\ credit\ benefit\ for\ team\?|cesta\ credit\ benefits\ for\ team\?|cesta\ credit\ benefit\ for\ teams\?|cesta\ credit\ benefits\ for\ teams\?|cesta\ credit\ benefits\ for\ directors|cesta\ credit\ benefits\ on\ joining|the\ cesta\ credit\ benefits\ for\ employees|cesta\ credit\ benefits\ package\ provided|cesta\ credit\ benefits\ for\ gig\ workers|cesta\ credit\ benefits\ program\ on\ site|cesta\ credit\ benefit\ for\ ferrets|cesta\ credit\ benefits\ for\ ferrets|cesta\ credit\ benefit\ administration|cesta\ credit\ benefits\ administration|cesta\ credit\ benefit\ provided\ monthly|cesta\ credit\ benefits\ provided\ monthly|cesta\ credit\ benefits\ for\ nurses|cesta\ credit\ benefits\ for\ drivers|cesta\ credit\ benefit\ for\ all\ nurses|cesta\ credit\ benefits\ for\ all\ nurses|cesta\ credit\ benefit\ of\ \$12345|cesta\ credit\ benefits\ of\ \$12345|cesta\ credit\ benefit\ worth\ \$12345|cesta\ credit\ benefits\ worth\ \$12345|cesta\ credit\ benefit\ up\ to\ \$12345|cesta\ credit\ benefits\ up\ to\ \$12345|cesta\ credit\ benefit\ \$12345|cesta\ credit\ benefits\ \$12345|\$12345\ cesta\ credit\ benefit|\$12345\ cesta\ credit\ benefits|up\ to\ \$12345\ cesta\ credit\ benefit|up\ to\ \$12345\ cesta\ credit\ benefits)[.!)]?$/.test(x));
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
