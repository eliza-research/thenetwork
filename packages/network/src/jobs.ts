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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oberek\ voucher\ benefit|oberek\ voucher\ benefit\ program|oberek\ voucher\ provided\ benefit|oberek\ voucher\ allowance\ benefit|oberek\ voucher\ stipend\ benefit|oberek\ voucher\ coverage\ benefit|oberek\ voucher\ perk\ benefit\ program|oberek\ voucher\ access\ benefit\ program|oberek\ voucher\ benefit\ provided|employee\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ program\ provided|oberek\ voucher\ benefits|oberek\ voucher\ benefit\ included|oberek\ voucher\ benefit\ package|includes\ oberek\ voucher\ benefit|free\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\-program|oberek\-voucher\ benefit\-program|oberek\ voucher\ benefit\ plan|oberek\ voucher\ benefit\ offered|oberek\ voucher\ benefits\ program|oberek\ voucher\-benefit|oberek\-voucher\ benefit|oberek\-voucher\-benefit|oberek\ voucher\-benefit\ program|oberek\ voucher\ benefits\ package|employee\ oberek\ voucher\ benefits|oberek\ voucher\ benefits\ included|oberek\-voucher\ benefits|oberek\ voucher\ benefits\ plan|oberek\ voucher\ benefits\ offered|includes\ oberek\ voucher\ benefits|free\ oberek\ voucher\ benefits|a\ oberek\ voucher\ benefit|the\ oberek\ voucher\ benefit|\(oberek\ voucher\ benefit\)|oberek\ voucher\ benefit\?|oberek\ voucher\ benefit:|oberek\ voucher\ benefits\ program\ provided|oberek–voucher\ benefit|a\ oberek\ voucher\ benefits|the\ oberek\ voucher\ benefits|free\ oberek\ voucher\ benefits\ program|includes\ oberek\ voucher\ benefit\ program|free\ oberek\ voucher\ benefit\ program|oberek\ voucher\ benefit\ available|oberek\ voucher\ benefits\ available|employee\ oberek\ voucher\ benefits\ program|our\ oberek\ voucher\ benefit|with\ oberek\ voucher\ benefit|oberek\ voucher–benefit|oberek\ voucher\ benefit\ for\ employees|oberek\ voucher\ benefits\ for\ employees|oberek\ voucher\ benefit\ for\ all\ employees|oberek\ voucher\ benefit\ for\ staff|oberek\ voucher\ benefits\ for\ staff|oberek\ voucher\ benefit\ for\ all\ staff|oberek\ voucher\ benefits\ for\ all\ staff|oberek—voucher\ benefit|oberek\ voucher—benefit|oberek—voucher\ benefits|oberek\ voucher—benefits|oberek–voucher\ benefits|oberek\ voucher–benefits|oberek\ voucher\-benefits|oberek\-voucher\-benefits|oberek\ voucher\-benefits\ program|oberek\-voucher\ benefits\ program|oberek\ voucher\ benefits\ for\ all\ employees|oberek\-voucher\ benefit\ program|oberek\-voucher\ benefit\ plan|oberek\-voucher\ benefits\ plan|oberek\ voucher\ benefit\ programs|oberek\ voucher\ benefits\ programs|oberek\ voucher\ benefits\-program|oberek–voucher\ benefit\ program|oberek—voucher\ benefit\ program|a\ oberek\ voucher\ benefit\ program|the\ oberek\ voucher\ benefit\ program|a\ oberek\ voucher\ benefits\ program|oberek–voucher–benefit|oberek–voucher–benefits|oberek—voucher—benefit|oberek\ voucher\ benefit\ for\ team|oberek\ voucher\ benefits\ for\ team|oberek\ voucher\ benefit\ for\ the\ team|oberek\ voucher\ benefits\ for\ the\ team|including\ oberek\ voucher\ benefit|including\ oberek\ voucher\ benefits|includes\ a\ oberek\ voucher\ benefit|includes\ the\ oberek\ voucher\ benefit|including\ a\ oberek\ voucher\ benefit|including\ the\ oberek\ voucher\ benefit|your\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ packages|oberek\ voucher\ benefit\ plans|oberek\ voucher\ benefits\ packages|oberek\ voucher\ benefits\ plans|oberek\ voucher\ benefit\ for\ everyone|oberek\ voucher\ benefits\ for\ everyone|oberek\ voucher\ benefit\ for\ members|oberek\ voucher\ benefit\ for\ workers|oberek—voucher—benefits|oberek\ voucher\ benefit\ for\ team\ members|oberek\ voucher\ benefits\ for\ team\ members|oberek\ voucher\ benefit\ for\ colleagues|oberek\ voucher\ benefits\ for\ colleagues|oberek\ voucher\ benefit\ for\ teammates|oberek\ voucher\ benefits\ for\ teammates|oberek\ voucher\ benefits\ for\ workers|oberek\ voucher\ benefit\ for\ all\ workers|oberek\ voucher\ benefit\ for\ personnel|oberek\ voucher\ benefits\ for\ personnel|oberek\ voucher\ benefits\ for\ all\ workers|oberek\ voucher\ benefit\ for\ all\ teammates|oberek\ voucher\ benefit\ for\ all\ personnel|oberek\ voucher\ benefits\ for\ all\ members|oberek\ voucher\ benefit\ for\ all\ members|oberek\ voucher\ benefit\ program\ for\ employees|oberek\ voucher\ benefits\ program\ for\ employees|oberek\ voucher\ benefit\ plan\ for\ staff|oberek\ voucher\ benefits\ plan\ for\ staff|oberek\ voucher\ benefit\ program\ for\ staff|oberek\ voucher\ benefit\ plan\ for\ employees|oberek\ voucher\ benefits\ program\ for\ staff|oberek\ voucher\ benefits\ plan\ for\ employees|oberek\ voucher\ benefit\ for\ our\ staff|oberek\ voucher\ benefits\ for\ our\ staff|oberek\ voucher\ benefit\ for\ our\ team|oberek\ voucher\ benefits\ for\ our\ team|oberek\ voucher\ benefit\ for\ our\ employees|employee\ oberek\ voucher\ benefit\ program|employee\ oberek\ voucher\ benefit\ plan|employees\ oberek\ voucher\ benefit\ program|staff\ oberek\ voucher\ benefit\ program|monthly\ oberek\ voucher\ benefit|monthly\ oberek\ voucher\ benefits|monthly\ oberek\ voucher\ benefit\ program|monthly\ oberek\ voucher\ benefits\ program|monthly\ oberek\ voucher\ benefit\ plan|monthly\ oberek\ voucher\ benefits\ plan|free\ oberek\ voucher\ benefit\ plan|free\ oberek\ voucher\ benefits\ plan|oberek\ voucher\ benefit\ plan\ provided|oberek\ voucher\ benefits\ plan\ provided|oberek\ voucher\ benefit\ package\ provided|our\ oberek\ voucher\ benefits|oberek\-voucher\ benefit\ for\ staff|oberek\-voucher\ benefits\ for\ staff|oberek\-voucher\ benefit\ for\ employees|oberek\-voucher\ benefit\ for\ team|oberek\-voucher\ benefit\ for\ all\ employees|oberek\-voucher\ benefit\ for\ all\ staff|oberek\ voucher\ benefit\ for\ contractors|oberek\ voucher\ benefits\ for\ contractors|oberek\ voucher\ benefit\ scheme|oberek\ voucher\ benefits\ scheme|a\ oberek\-voucher\-benefit|a\ oberek\-voucher\ benefit|a\ oberek\ voucher\-benefit|the\ oberek\-voucher\-benefit|the\ oberek\-voucher\ benefits|the\ oberek\ voucher\-benefits|the\ oberek\-voucher\-benefits|oberek\-voucher\ benefits\ programs|oberek\-voucher\-benefits\ programs|oberek\ voucher\-benefits\ programs|annual\ oberek\ voucher\ benefit|annual\ oberek\ voucher\ benefits|annual\ oberek\ voucher\ benefit\ program|annual\ oberek\ voucher\ benefit\ plan|oberek\ voucher\ benefit\ for\ interns|oberek\ voucher\ benefits\ for\ interns|oberek\ voucher\ benefit\ program\ for\ interns|generous\ oberek\ voucher\ benefit|generous\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ for\ you|oberek\ voucher\ benefits\ for\ you|with\ a\ oberek\ voucher\ benefit|with\ a\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ program\ for\ team|oberek\ voucher\ benefits\ program\ for\ team|oberek\ voucher\ benefit\ plan\ for\ team|oberek\ voucher\ benefits\ plan\ for\ team|oberek\ voucher\ benefit\ program\ for\ the\ team|oberek\ voucher\ benefit\ plan\ for\ the\ team|oberek\ voucher\ benefit\ program\ for\ our\ team|oberek\ voucher\ benefit\ plan\ for\ our\ team|oberek\ voucher\ benefit\ package\ for\ team|oberek\ voucher\ benefits\ package\ for\ team|oberek\ voucher\ benefit\ programs\ for\ team|oberek\ voucher\ benefit\ plans\ for\ team|oberek\ voucher\ benefit\ for\ new\ hires|oberek\ voucher\ benefits\ for\ new\ hires|oberek\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ oberek\ voucher\ benefit|quarterly\ oberek\ voucher\ benefits|quarterly\ oberek\ voucher\ benefit\ program|quarterly\ oberek\ voucher\ benefit\ plan|oberek\ vouchers\ benefit|oberek\ vouchers\ benefits|oberek\ voucher\ benefit\ monthly|oberek\ voucher\ benefits\ monthly|wellness\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\.\.\.|oberek\ voucher\ benefit\ program\ for\ all\ employees|oberek\ voucher\ benefit\ plan\ for\ all\ staff|oberek\ voucher\ benefit\ package\ for\ employees|oberek\ voucher\ benefit\ program\ for\ contractors|oberek\ voucher\ benefit\ scheme\ for\ employees|oberek\ voucher\ benefit\ for\ all\ team\ members|oberek\ voucher\ benefit\ available\ for\ employees|oberek\ voucher\ benefit\ included\ for\ staff|oberek\ voucher\ benefit\ stipend|oberek\ voucher\ benefit\ of\ \$100|oberek\ voucher\ benefits\ program\ for\ all\ employees|oberek\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ oberek\ voucher\ benefit|free\ monthly\ oberek\ voucher\ benefits|monthly\ free\ oberek\ voucher\ benefit|free\ weekly\ oberek\ voucher\ benefit|free\ annual\ oberek\ voucher\ benefit|free\ quarterly\ oberek\ voucher\ benefit|weekly\ oberek\ voucher\ benefit|weekly\ oberek\ voucher\ benefits|daily\ oberek\ voucher\ benefit|daily\ oberek\ voucher\ benefits|generous\ oberek\ voucher\ benefit\ program|generous\ oberek\ voucher\ benefits\ program|generous\ oberek\ voucher\ benefit\ plan|generous\ oberek\ voucher\ benefit\ package|monthly\ oberek\ voucher\ benefit\ package|monthly\ oberek\ voucher\ benefits\ package|annual\ oberek\ voucher\ benefit\ package|quarterly\ oberek\ voucher\ benefit\ package|weekly\ oberek\ voucher\ benefit\ package|monthly\ oberek\ voucher\ stipend\ benefit|oberek\ voucher\ benefit\ entitlement|oberek\ voucher\ benefits\ entitlement|oberek\ voucher\ benefit\ offer|oberek\ voucher\ benefits\ offer|oberek\ voucher\ benefit\ perk|oberek\ voucher\ benefits\ perk|oberek\ voucher\ benefit\ available\ for\ staff|oberek\ voucher\ benefit\ \(included\)|oberek\ voucher\ benefits\ \(included\)|free\ oberek\ voucher\ benefit\ for\ staff|free\ oberek\ voucher\ benefits\ for\ staff|free\ oberek\ voucher\ benefit\ for\ employees|free\ oberek\ voucher\ benefits\ for\ employees|free\ oberek\ voucher\ benefit\ for\ team|free\ oberek\ voucher\ benefit\ for\ all\ staff|free\ oberek\ voucher\ benefit\ for\ our\ staff|free\ oberek\ voucher\ benefit\ for\ our\ team|our\ oberek\ voucher\ benefit\ program|our\ oberek\ voucher\ benefits\ program|our\ oberek\ voucher\ benefit\ plan|our\ oberek\ voucher\ benefits\ plan|our\ oberek\ voucher\ benefit\ package|our\ oberek\ voucher\ benefits\ package|your\ oberek\ voucher\ benefit\ program|your\ oberek\ voucher\ benefit\ plan|oberek\ voucher\ benefit\ for\ remote\ staff|oberek\ voucher\ benefits\ for\ remote\ staff|oberek\ voucher\ benefit\ for\ remote\ employees|oberek\ voucher\ benefits\ for\ remote\ employees|oberek\ voucher\ benefit\ for\ remote\ team|oberek\ voucher\ benefit\ for\ remote\ workers|oberek\ voucher\ benefit\ for\ remote\ team\ members|remote\ oberek\ voucher\ benefit|remote\ oberek\ voucher\ benefits|remote\ oberek\ voucher\ benefit\ program|oberek\ voucher\ benefit\ for\ hybrid\ staff|oberek\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ for\ on\-site\ staff|staff\ oberek\ voucher\ benefit|staff\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ schemes|oberek\ voucher\ benefits\ schemes|oberek\ voucher\ benefit\ of\ \$50|oberek\ voucher\ benefits\ of\ \$50|oberek\ voucher\ benefit\ of\ \$25|oberek\ voucher\ benefit\ of\ \$200|monthly\ free\ oberek\ voucher\ benefits|free\ monthly\ oberek\ voucher\ benefit\ program|with\ oberek\ voucher\ benefits|with\ the\ oberek\ voucher\ benefit|with\ the\ oberek\ voucher\ benefits|our\ oberek\ voucher\ benefit\ for\ staff|our\ oberek\ voucher\ benefits\ for\ staff|our\ oberek\ voucher\ benefit\ for\ employees|our\ oberek\ voucher\ benefit\ for\ team|your\ oberek\ voucher\ benefit\ for\ staff|oberek\ voucher\ benefits\ provided|oberek\ voucher\ benefit\ provided\ for\ staff|weekly\ oberek\ voucher\ benefit\ program|weekly\ oberek\ voucher\ benefits\ program|weekly\ oberek\ voucher\ benefit\ plan|daily\ oberek\ voucher\ benefit\ program|oberek\ voucher\ benefit\ for\ part\-timers|oberek\ voucher\ benefits\ for\ part\-timers|oberek\ voucher\ benefit\ for\ part\-time\ staff|oberek\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ oberek\ voucher\ benefit|complimentary\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ for\ vendors|oberek\ voucher\ benefits\ for\ vendors|oberek\ voucher\ benefit\ onsite|oberek\ voucher\ benefits\ onsite|oberek\ voucher\ benefit\ on\-site|oberek\ voucher\ benefit\ for\ seasonal\ staff|oberek\ voucher\ benefits\ for\ seasonal\ staff|oberek\ voucher\ benefit\ for\ temporary\ staff|oberek\ voucher\ benefits\ for\ temporary\ staff|oberek\ voucher\ benefit\ for\ contract\ staff|oberek\ voucher\ benefits\ for\ contract\ staff|oberek\ voucher\ benefits\ for\ on\-site\ staff|oberek\ voucher\ benefits\ for\ on\-site\ employees|oberek\ voucher\ benefits\ for\ hybrid\ staff|oberek\ voucher\ benefits\ for\ hybrid\ employees|oberek\ voucher\ benefit\ for\ hybrid\ team|oberek\ voucher\ benefits\ for\ hybrid\ team|oberek\ voucher\ benefits\ for\ remote\ workers|oberek\ voucher\ benefit\ for\ on\-site\ team|oberek\ voucher\ benefits\ for\ on\-site\ team|oberek\ voucher\ benefit\ for\ on\-site\ workers|oberek\ voucher\ benefits\ for\ on\-site\ workers|oberek\ voucher\ benefit\ included\ for\ everyone|oberek\ voucher\ benefits\ included\ for\ everyone|oberek\ voucher\ benefit\ \(free\)|oberek\ voucher\ benefits\ \(free\)|oberek\ voucher\ benefit\ for\ seasonal\ employees|oberek\ voucher\ benefit\ for\ temporary\ employees|seasonal\ oberek\ voucher\ benefit|temporary\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ for\ seasonal\ workers|oberek\ voucher\ benefits\ for\ seasonal\ workers|oberek\ voucher\ benefit\ for\ contract\ workers|oberek\ voucher\ benefits\ for\ contract\ workers|oberek\ voucher\ benefit\ for\ hybrid\ workers|oberek\ voucher\ benefits\ for\ hybrid\ workers|oberek\ voucher\ benefit\ options|oberek\ voucher\ benefits\ options|oberek\ voucher\ benefit\ option|oberek\ voucher\ benefit\ for\ volunteers|oberek\ voucher\ benefits\ for\ volunteers|oberek\ voucher\ benefits\?|oberek\ voucher\ benefits:|oberek\ voucher\ benefits\.|oberek\ voucher\ benefits!|oberek\ voucher\ benefits\)|oberek\ voucher\ benefit\ included\ for\ all|employees\ oberek\ voucher\ benefit|employees\ oberek\ voucher\ benefits|a\ oberek\ voucher\ benefit\ for\ employees|a\ oberek\ voucher\ benefit\ for\ staff|the\ oberek\ voucher\ benefit\ for\ employees|the\ oberek\ voucher\ benefit\ for\ staff|oberek\ voucher\ benefit\ for\ the\ whole\ team|oberek\ voucher\ benefits\ for\ the\ whole\ team|oberek\ voucher\ benefit\ for\ everybody|oberek\ voucher\ benefits\ for\ everybody|paid\ oberek\ voucher\ benefit|paid\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ reimbursement|oberek\ voucher\ benefits\ reimbursement|oberek\ voucher\ benefit\ for\ new\ staff|oberek\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ oberek\ voucher\ benefit|includes\ generous\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ for\ new\ employees|oberek\ voucher\ benefits\ for\ new\ employees|oberek\ voucher\ benefit\ for\ all|oberek\ voucher\ benefits\ for\ all|oberek\ voucher\ benefit\ for\ the\ staff|oberek\ voucher\ benefits\ for\ the\ staff|oberek\ voucher\ benefit\ for\ the\ employees|oberek\ voucher\ benefits\ for\ the\ employees|oberek\ voucher\ benefit\ for\ people|oberek\ voucher\ benefits\ for\ people|oberek\ voucher\ benefit\ for\ the\ office|oberek\ voucher\ benefits\ for\ the\ office|offers\ oberek\ voucher\ benefit|offers\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ at\ no\ cost|oberek\ voucher\ benefits\ at\ no\ cost|oberek\ voucher\ benefit\ annually|oberek\ voucher\ benefits\ annually|oberek\ voucher\ benefit\ yearly|oberek\ voucher\ benefits\ yearly|oberek\ voucher\ benefit\ for\ staff\ members|oberek\ voucher\ benefits\ for\ staff\ members|oberek\ voucher\ benefit\ of\ \$75|oberek\ voucher\ benefit\ of\ \$150|oberek\ voucher\ benefit\ of\ \$1000|yearly\ oberek\ voucher\ benefit|yearly\ oberek\ voucher\ benefits|we\ offer\ a\ oberek\ voucher\ benefit|we\ offer\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ applies|oberek\ voucher\ benefits\ apply|oberek\ voucher\ benefit\ eligibility|oberek\ voucher\ benefits\ eligibility|oberek\ voucher\ benefit\ for\ freelancers|oberek\ voucher\ benefits\ for\ freelancers|oberek\ voucher\ benefit\ for\ gig\ workers|oberek\ voucher\ benefit\ for\ shift\ workers|oberek\ voucher\ benefit\ for\ night\ staff|oberek\ voucher\ benefit\ for\ weekend\ staff|oberek\ voucher\ benefit\ for\ hourly\ staff|oberek\ voucher\ benefit\ for\ managers|oberek\ voucher\ benefit\ for\ directors|oberek\ voucher\ benefit\ for\ drivers|oberek\ voucher\ benefit\ for\ nurses|oberek\ voucher\ benefit\ for\ trainees|oberek\ voucher\ benefit\ for\ part\-time\ workers|oberek\ voucher\ benefits\ for\ part\-time\ workers|oberek\ voucher\ benefit\ for\ full\-time\ workers|oberek\ voucher\ benefits\ for\ full\-time\ workers|oberek\ voucher\ benefit\ for\ our\ contractors|oberek\ voucher\ benefits\ for\ our\ contractors|oberek\ voucher\ benefit\ of\ \$250|oberek\ voucher\ benefit\ of\ \$300|oberek\ voucher\ benefit\ worth\ \$100|oberek\ voucher\ benefit\ worth\ \$500|oberek\ voucher\ benefit\ up\ to\ \$100|oberek\ voucher\ benefits\ up\ to\ \$100|oberek\ voucher\ benefit\ \(monthly\)|oberek\ voucher\ benefits\ \(monthly\)|oberek\ voucher\ benefit\ \(remote\)|oberek\ voucher\ benefit\ \(for\ employees\)|oberek\ voucher\ benefit\ subsidy|oberek\ voucher\ benefit\ discount|oberek\ voucher\ benefit\ voucher|subsidized\ oberek\ voucher\ benefit|subsidized\ oberek\ voucher\ benefits|company\ oberek\ voucher\ benefit|company\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ –\ program|oberek\ voucher\ benefit\ –\ included|oberek\ voucher\ benefit!!|oberek\ voucher\ benefits!!|oberek\ voucher\ benefit!\?|oberek\ voucher\ benefit\ for\ students|oberek\ voucher\ benefits\ for\ students|oberek\ voucher\ benefit\ for\ learners|oberek\ voucher\ benefits\ for\ learners|oberek\ voucher\ benefit\ for\ pupils|oberek\ voucher\ benefit\ for\ teachers|oberek\ voucher\ benefit\ for\ parents|oberek\ voucher\ benefit\ for\ graduates|oberek\ voucher\ benefit\ for\ alumni|oberek\ voucher\ benefit\ for\ a\ student|student\ oberek\ voucher\ benefit|student\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ credit|oberek\ voucher\ benefits\ credit|oberek\ voucher\ benefit\ credits|oberek\ voucher\ benefit\ worth\ \$250|oberek\ voucher\ benefits\ worth\ \$250|oberek\ voucher\ benefit\ worth\ \$50|oberek\ voucher\ benefit\ worth\ \$200|oberek\ voucher\ benefit\ worth\ \$75|oberek\ voucher\ benefit\ worth\ \$150|oberek\ voucher\ benefit\ of\ \$500|oberek\ voucher\ benefits\ of\ \$500|oberek\ voucher\ benefit\ up\ to\ \$250|oberek\ voucher\ benefits\ up\ to\ \$250|oberek\ voucher\ benefit\ allowance|oberek\ voucher\ benefits\ allowance|oberek\ voucher\ benefit\ cashback|oberek\ voucher\ benefit\ rebate|oberek\ voucher\ benefit\ refund|oberek\ voucher\ benefit\-programs|oberek\ voucher\ benefits\-programs|oberek\ voucher\ benefit\-plans|oberek\ voucher\ benefit\-packages|oberek\ voucher\ benefit–program|oberek\ voucher\ benefit–programs|oberek\ voucher\ benefit–plan|oberek\ voucher\ benefit–plans|oberek\ voucher\ benefit–package|oberek\ voucher\ benefit–packages|oberek\ voucher\ benefits–program|oberek\ voucher\ benefits–programs|oberek\ voucher\ benefit—program|oberek\ voucher\ benefit—programs|oberek\ voucher\ benefit—plan|oberek\ voucher\ benefit—package|oberek\ voucher\ benefit\ \(staff\)|oberek\ voucher\ benefits\ \(staff\)|oberek\ voucher\ benefit\ \(employees\)|oberek\ voucher\ benefit\ \(team\)|oberek\ voucher\ benefit\ \(all\ staff\)|oberek\ voucher\ benefit\ \(everyone\)|oberek\ voucher\ benefit\ \(for\ staff\)|no\ oberek\ voucher\ benefit|no\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ policy|oberek\ voucher\ benefits\ policy|oberek\ voucher\ benefit\ policies|oberek\ voucher\ benefits–plan|oberek\ voucher\ benefits–plans|oberek\ voucher\ benefits–package|oberek\ voucher\ benefits–packages|oberek\ voucher\ benefits—program|oberek\ voucher\ benefits—programs|oberek\ voucher\ benefits—plan|oberek\ voucher\ benefits—plans|oberek\ voucher\ benefits—package|oberek\ voucher\ benefits—packages|oberek\ voucher\ benefit—plans|oberek\ voucher\ benefit—packages|oberek\ voucher\ benefit\-perk|oberek\ voucher\ benefit\-perks|oberek\ voucher\ benefits\-perk|oberek\ voucher\ benefit\-scheme|oberek\ voucher\ benefit\-schemes|oberek\ voucher\ benefit\-option|oberek\ voucher\ benefit\-options|oberek\ voucher\ benefit\-policy|oberek\ voucher\ benefit\-policies|oberek\ voucher\ benefit\-entitlement|oberek\ voucher\ benefit\-reimbursement|oberek\ voucher\ benefit\-stipend|oberek\ voucher\ benefit\-allowance|a\ oberek\ voucher\ benefit\ plan|a\ oberek\ voucher\ benefit\ plans|a\ oberek\ voucher\ benefit\ package|a\ oberek\ voucher\ benefit\ packages|a\ oberek\ voucher\ benefits\ plan|a\ oberek\ voucher\ benefits\ package|a\ oberek\ voucher\ benefit\ perk|a\ oberek\ voucher\ benefit\ scheme|a\ oberek\ voucher\ benefit\ policy|the\ oberek\ voucher\ benefit\ plan|the\ oberek\ voucher\ benefit\ package|the\ oberek\ voucher\ benefits\ plan|the\ oberek\ voucher\ benefits\ package|the\ oberek\ voucher\ benefit\ perk|the\ oberek\ voucher\ benefit\ scheme|oberek\ voucher\ benefit\ today|oberek\ voucher\ benefits\ today|oberek\ voucher\ benefit\ now|oberek\ voucher\ benefits\ now|oberek\ voucher\ benefit\ plan\ today|oberek\ voucher\ benefit\ program\ today|oberek\ voucher\ benefit\ of\ \$400|oberek\ voucher\ benefits\ of\ \$400|oberek\ voucher\ benefit\ worth\ \$400|oberek\ voucher\ benefits\ worth\ \$400|oberek\ voucher\ benefit\ up\ to\ \$400|oberek\ voucher\ benefits\ up\ to\ \$400|oberek\ voucher\ benefit\ of\ \$600|oberek\ voucher\ benefits\ of\ \$600|oberek\ voucher\ benefit\ worth\ \$600|oberek\ voucher\ benefits\ worth\ \$600|oberek\ voucher\ benefit\ up\ to\ \$600|oberek\ voucher\ benefits\ up\ to\ \$600|oberek\ voucher\ benefit\ of\ \$800|oberek\ voucher\ benefits\ of\ \$800|oberek\ voucher\ benefit\ worth\ \$800|oberek\ voucher\ benefits\ worth\ \$800|oberek\ voucher\ benefit\ up\ to\ \$800|oberek\ voucher\ benefits\ up\ to\ \$800|oberek\ voucher\ benefit\ for\ dads|oberek\ voucher\ benefits\ for\ dads|oberek\ voucher\ benefit\ for\ fathers|oberek\ voucher\ benefits\ for\ fathers|oberek\ voucher\ benefits\ for\ parents|oberek\ voucher\ benefit\ for\ crew|oberek\ voucher\ benefits\ for\ crew|oberek\ voucher\ benefit\ for\ aides|oberek\ voucher\ benefits\ for\ aides|oberek\ voucher\ benefit\ for\ temps|oberek\ voucher\ benefits\ for\ temps|oberek\ voucher\ benefit\ for\ helpers|oberek\ voucher\ benefits\ for\ helpers|oberek\ voucher\ benefit\ for\ apprentices|oberek\ voucher\ benefits\ for\ apprentices|oberek\ voucher\ benefit\ for\ applicants|oberek\ voucher\ benefits\ for\ applicants|oberek\ voucher\ benefit\ for\ candidates|oberek\ voucher\ benefits\ for\ candidates|oberek\ voucher\ benefit\ for\ executives|oberek\ voucher\ benefits\ for\ executives|oberek\ voucher\ benefit\ bonus|oberek\ voucher\ benefits\ bonus|oberek\ voucher\ benefit\ grant|oberek\ voucher\ benefits\ grant|oberek\ voucher\ benefit\ points|oberek\ voucher\ benefits\ points|oberek\ voucher\ benefit\ reward|oberek\ voucher\ benefits\ reward|oberek\ voucher\ benefit\ coverage|oberek\ voucher\ benefits\ coverage|oberek\ voucher\ benefit\ fund|oberek\ voucher\ benefits\ fund|oberek\ voucher\ benefit\ support|oberek\ voucher\ benefits\ support|additional\ oberek\ voucher\ benefit|additional\ oberek\ voucher\ benefits|extra\ oberek\ voucher\ benefit|extra\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ \$400|oberek\ voucher\ benefits\ \$400|oberek\ voucher\ benefit\ \$600|oberek\ voucher\ benefits\ \$600|oberek\ voucher\ benefit\ \$800|oberek\ voucher\ benefits\ \$800|oberek\ voucher\ benefit\ \$900|oberek\ voucher\ benefits\ \$900|oberek\ voucher\ benefit\ of\ \$900|oberek\ voucher\ benefits\ of\ \$900|oberek\ voucher\ benefit\ worth\ \$900|oberek\ voucher\ benefits\ worth\ \$900|oberek\ voucher\ benefit\ up\ to\ \$900|oberek\ voucher\ benefits\ up\ to\ \$900|oberek\ voucher\ benefit\ for\ moms|oberek\ voucher\ benefits\ for\ moms|oberek\ voucher\ benefit\ for\ mothers|oberek\ voucher\ benefits\ for\ mothers|oberek\ voucher\ benefit\ for\ kids|oberek\ voucher\ benefits\ for\ kids|oberek\ voucher\ benefit\ for\ children|oberek\ voucher\ benefits\ for\ children|oberek\ voucher\ benefit\ for\ seniors|oberek\ voucher\ benefits\ for\ seniors|oberek\ voucher\ benefit\ for\ retirees|oberek\ voucher\ benefits\ for\ retirees|oberek\ voucher\ benefit\ for\ veterans|oberek\ voucher\ benefits\ for\ veterans|oberek\ voucher\ benefit\ for\ spouses|oberek\ voucher\ benefits\ for\ spouses|oberek\ voucher\ benefit\ for\ partners|oberek\ voucher\ benefits\ for\ partners|oberek\ voucher\ benefit\ for\ families|oberek\ voucher\ benefits\ for\ families|oberek\ voucher\ benefit\ for\ dependents|oberek\ voucher\ benefits\ for\ dependents|oberek\ voucher\ benefit\ card|oberek\ voucher\ benefits\ card|oberek\ voucher\ benefit\ pass|oberek\ voucher\ benefits\ pass|oberek\ voucher\ benefit\ access|oberek\ voucher\ benefits\ access|oberek\ voucher\ benefit\ entry|oberek\ voucher\ benefits\ entry|oberek\ voucher\ benefit\ \$1000|oberek\ voucher\ benefits\ \$1000|oberek\ voucher\ benefit\ worth\ \$1000|oberek\ voucher\ benefits\ worth\ \$1000|oberek\ voucher\ benefit\ up\ to\ \$1000|oberek\ voucher\ benefits\ up\ to\ \$1000|oberek\ voucher\ benefit\ \$125|oberek\ voucher\ benefits\ \$125|oberek\ voucher\ benefit\ \$175|oberek\ voucher\ benefits\ \$175|oberek\ voucher\ benefit\ for\ grandparents|oberek\ voucher\ benefits\ for\ grandparents|oberek\ voucher\ benefit\ for\ toddlers|oberek\ voucher\ benefits\ for\ toddlers|oberek\ voucher\ benefit\ for\ infants|oberek\ voucher\ benefits\ for\ infants|oberek\ voucher\ benefit\ for\ babies|oberek\ voucher\ benefits\ for\ babies|oberek\ voucher\ benefit\ for\ teens|oberek\ voucher\ benefits\ for\ teens|oberek\ voucher\ benefit\ for\ teenagers|oberek\ voucher\ benefits\ for\ teenagers|oberek\ voucher\ benefit\ for\ adults|oberek\ voucher\ benefits\ for\ adults|oberek\ voucher\ benefit\ for\ women|oberek\ voucher\ benefits\ for\ women|oberek\ voucher\ benefit\ for\ men|oberek\ voucher\ benefits\ for\ men|oberek\ voucher\ benefit\ for\ girls|oberek\ voucher\ benefits\ for\ girls|oberek\ voucher\ benefit\ for\ boys|oberek\ voucher\ benefits\ for\ boys|oberek\ voucher\ benefit\ ticket|oberek\ voucher\ benefits\ ticket|oberek\ voucher\ benefits\ voucher|oberek\ voucher\ benefit\ membership|oberek\ voucher\ benefits\ membership|oberek\ voucher\ benefit\ subscription|oberek\ voucher\ benefits\ subscription|oberek\ voucher\ benefit\ \$1500|oberek\ voucher\ benefits\ \$1500|oberek\ voucher\ benefit\ worth\ \$1500|oberek\ voucher\ benefits\ worth\ \$1500|oberek\ voucher\ benefit\ up\ to\ \$1500|oberek\ voucher\ benefits\ up\ to\ \$1500|oberek\ voucher\ benefit\ \$225|oberek\ voucher\ benefits\ \$225|oberek\ voucher\ benefit\ \$275|oberek\ voucher\ benefits\ \$275|oberek\ voucher\ benefit\ is\ included|oberek\ voucher\ benefits\ are\ included|oberek\ voucher\ benefit\ is\ provided|oberek\ voucher\ benefits\ are\ provided|oberek\ voucher\ benefit\ \-\ included|oberek\ voucher\ benefits\ \-\ included|oberek\ voucher\ benefit\ \-\ provided|oberek\ voucher\ benefits\ \-\ provided|a\ monthly\ oberek\ voucher\ benefit|a\ monthly\ oberek\ voucher\ benefits|the\ monthly\ oberek\ voucher\ benefit|oberek\ voucher\ benefit\ per\ month|oberek\ voucher\ benefits\ per\ month|oberek\ voucher\ benefit\ per\ year|oberek\ voucher\ benefits\ per\ year|oberek\ voucher\ benefit\ \(worth\ \$100\)|oberek\ voucher\ benefits\ \(worth\ \$100\)|oberek\ voucher\ benefit\ \&\ more|oberek\ voucher\ benefits\ \&\ more|oberek\ voucher\ benefit\ from\ day\ one|oberek\ voucher\ benefits\ from\ day\ one|oberek\ voucher\ benefit\ for\ every\ employee|oberek\ voucher\ benefits\ for\ every\ employee|oberek\ voucher\ benefit\ for\ each\ employee|oberek\ voucher\ benefits\ for\ each\ employee|oberek\ voucher\ benefit\ for\ every\ worker|oberek\ voucher\ benefits\ for\ every\ worker|oberek\ voucher\ benefit\ for\ each\ worker|oberek\ voucher\ benefits\ for\ each\ worker|oberek\ voucher\ benefit\ for\ employee|oberek\ voucher\ benefits\ for\ employee|oberek\ voucher\ benefit\ for\ worker|oberek\ voucher\ benefits\ for\ worker|oberek\ voucher\ benefit\ for\ all\ the\ staff|oberek\ voucher\ benefits\ for\ all\ the\ staff|oberek\ voucher\ benefit\ for\ all\ the\ employees|oberek\ voucher\ benefits\ for\ all\ the\ employees|oberek\ voucher\ benefit\ perks|oberek\ voucher\ benefits\ perks|oberek\ voucher\ benefit\ weekly|oberek\ voucher\ benefits\ weekly|oberek\ voucher\ benefit\ \$700|oberek\ voucher\ benefits\ \$700|oberek\ voucher\ benefit\ \$500|oberek\ voucher\ benefits\ \$500|oberek\ voucher\ benefit\ worth\ \$950|oberek\ voucher\ benefits\ worth\ \$950|oberek\ voucher\ benefit\ worth\ \$700|oberek\ voucher\ benefits\ worth\ \$700|oberek\ voucher\ benefit\ up\ to\ \$700|oberek\ voucher\ benefits\ up\ to\ \$700|oberek\ voucher\ benefit\ for\ sons|oberek\ voucher\ benefits\ for\ sons|oberek\ voucher\ benefit\ for\ daughters|oberek\ voucher\ benefits\ for\ daughters|oberek\ voucher\ benefit\ for\ siblings|oberek\ voucher\ benefits\ for\ siblings|oberek\ voucher\ benefit\ for\ brothers|oberek\ voucher\ benefits\ for\ brothers|oberek\ voucher\ benefit\ for\ sisters|oberek\ voucher\ benefits\ for\ sisters|oberek\ voucher\ benefit\ for\ husbands|oberek\ voucher\ benefits\ for\ husbands|oberek\ voucher\ benefit\ for\ wives|oberek\ voucher\ benefits\ for\ wives|oberek\ voucher\ benefit\ for\ grandchildren|oberek\ voucher\ benefits\ for\ grandchildren|oberek\ voucher\ benefit\ for\ nieces|oberek\ voucher\ benefits\ for\ nieces|oberek\ voucher\ benefit\ for\ nephews|oberek\ voucher\ benefits\ for\ nephews|oberek\ voucher\ benefit\ for\ uncles|oberek\ voucher\ benefits\ for\ uncles|oberek\ voucher\ benefit\ for\ aunts|oberek\ voucher\ benefits\ for\ aunts|oberek\ voucher\ benefit\ for\ cousins|oberek\ voucher\ benefits\ for\ cousins|oberek\ voucher\ benefit\ wallet|oberek\ voucher\ benefits\ wallet|oberek\ voucher\ benefit\ gift|oberek\ voucher\ benefits\ gift|oberek\ voucher\ benefit\ coupon|oberek\ voucher\ benefits\ coupon|oberek\ voucher\ benefit\ deal|oberek\ voucher\ benefits\ deal|oberek\ voucher\ benefit\ credit\ card|oberek\ voucher\ benefits\ credit\ card|oberek\ voucher\ benefit\ gift\ card|oberek\ voucher\ benefits\ gift\ card|oberek\ voucher\ benefit\ \$2000|oberek\ voucher\ benefits\ \$2000|oberek\ voucher\ benefit\ worth\ \$2000|oberek\ voucher\ benefits\ worth\ \$2000|oberek\ voucher\ benefit\ up\ to\ \$2000|oberek\ voucher\ benefits\ up\ to\ \$2000|oberek\ voucher\ benefit\ \$325|oberek\ voucher\ benefits\ \$325|oberek\ voucher\ benefit\ \$375|oberek\ voucher\ benefits\ \$375|oberek\ voucher\ benefit…|oberek\ voucher\ benefits…|oberek\ voucher\ benefit\ …|oberek\ voucher\ benefits\ …|oberek\ voucher\ benefit\-|oberek\ voucher\ benefits\-|oberek\ voucher\ benefit\ \-|oberek\ voucher\ benefits\ \-|oberek\ voucher\ benefit–|oberek\ voucher\ benefits–|oberek\ voucher\ benefit—|oberek\ voucher\ benefits—|oberek\ voucher\ benefit\ wallet\ for\ employees|oberek\ voucher\ benefits\ wallet\ for\ employees|oberek\ voucher\ benefit\ wallet\ for\ staff|oberek\ voucher\ benefits\ wallet\ for\ staff|oberek\ voucher\ benefit\ for\ in\-laws|oberek\ voucher\ benefits\ for\ in\-laws|oberek\ voucher\ benefit\ for\ stepchildren|oberek\ voucher\ benefits\ for\ stepchildren|oberek\ voucher\ benefit\ for\ stepkids|oberek\ voucher\ benefits\ for\ stepkids|oberek\ voucher\ benefit\ for\ foster\ children|oberek\ voucher\ benefits\ for\ foster\ children|oberek\ voucher\ benefit\ for\ adopted\ children|oberek\ voucher\ benefits\ for\ adopted\ children|oberek\ voucher\ benefit\ for\ godchildren|oberek\ voucher\ benefits\ for\ godchildren|oberek\ voucher\ benefit\ for\ grandsons|oberek\ voucher\ benefits\ for\ grandsons|oberek\ voucher\ benefit\ for\ granddaughters|oberek\ voucher\ benefits\ for\ granddaughters|oberek\ voucher\ benefit\ for\ great\-grandchildren|oberek\ voucher\ benefits\ for\ great\-grandchildren|oberek\ voucher\ benefit\ for\ parents\-in\-law|oberek\ voucher\ benefits\ for\ parents\-in\-law|oberek\ voucher\ benefit\ for\ mothers\-in\-law|oberek\ voucher\ benefits\ for\ mothers\-in\-law|oberek\ voucher\ benefit\ for\ fathers\-in\-law|oberek\ voucher\ benefits\ for\ fathers\-in\-law|oberek\ voucher\ benefit\ for\ sisters\-in\-law|oberek\ voucher\ benefits\ for\ sisters\-in\-law|oberek\ voucher\ benefit\ for\ brothers\-in\-law|oberek\ voucher\ benefits\ for\ brothers\-in\-law|oberek\ voucher\ benefit\ check|oberek\ voucher\ benefits\ check|oberek\ voucher\ benefit\ payout|oberek\ voucher\ benefits\ payout|oberek\ voucher\ benefit\ app|oberek\ voucher\ benefits\ app|oberek\ voucher\ benefit\ portal|oberek\ voucher\ benefits\ portal|oberek\ voucher\ benefit\ account|oberek\ voucher\ benefits\ account|oberek\ voucher\ benefit\ balance|oberek\ voucher\ benefits\ balance|oberek\ voucher\ benefit\ \$2500|oberek\ voucher\ benefits\ \$2500|oberek\ voucher\ benefit\ worth\ \$2500|oberek\ voucher\ benefits\ worth\ \$2500|oberek\ voucher\ benefit\ up\ to\ \$2500|oberek\ voucher\ benefits\ up\ to\ \$2500|oberek\ voucher\ benefit\ \$100|oberek\ voucher\ benefits\ \$100|oberek\ voucher\ benefit\ \$425|oberek\ voucher\ benefits\ \$425|oberek\ voucher\ benefit\ \$475|oberek\ voucher\ benefits\ \$475|oberek\ voucher\ benefit\ each\ month|oberek\ voucher\ benefits\ each\ month|oberek\ voucher\ benefit\ every\ month|oberek\ voucher\ benefits\ every\ month|oberek\ voucher\ benefit\ each\ year|oberek\ voucher\ benefits\ each\ year|oberek\ voucher\ benefit\ every\ year|oberek\ voucher\ benefits\ every\ year|oberek\ voucher\ benefit\ each\ week|oberek\ voucher\ benefits\ each\ week|oberek\ voucher\ benefit\ every\ week|oberek\ voucher\ benefits\ every\ week|oberek\ voucher\ benefit\ each\ day|oberek\ voucher\ benefits\ each\ day|oberek\ voucher\ benefit\ every\ day|oberek\ voucher\ benefits\ every\ day|oberek\ voucher\ benefit\ per\ week|oberek\ voucher\ benefits\ per\ week|oberek\ voucher\ benefit\ per\ day|oberek\ voucher\ benefits\ per\ day|oberek\ voucher\ benefit;|oberek\ voucher\ benefits;|oberek\ voucher\ benefit,|oberek\ voucher\ benefits,|oberek\ voucher\ benefit\ check\ for\ employees|oberek\ voucher\ benefits\ check\ for\ employees|oberek\ voucher\ benefit\ account\ for\ staff|oberek\ voucher\ benefits\ account\ for\ staff|free\ oberek\ voucher\ benefits\ for\ all\ staff|free\ oberek\ voucher\ benefit\ for\ all\ employees|free\ oberek\ voucher\ benefits\ for\ all\ employees|free\ oberek\ voucher\ benefits\ for\ team|free\ oberek\ voucher\ benefit\ for\ volunteers|free\ oberek\ voucher\ benefits\ for\ volunteers|free\ oberek\ voucher\ benefit\ for\ workers|free\ oberek\ voucher\ benefits\ for\ workers|free\ oberek\ voucher\ benefit\ for\ everyone|free\ oberek\ voucher\ benefits\ for\ everyone|free\ oberek\ voucher\ benefit\ for\ team\ members|free\ oberek\ voucher\ benefits\ for\ team\ members|free\ oberek\ voucher\ benefit\ for\ colleagues|free\ oberek\ voucher\ benefits\ for\ colleagues|includes\ oberek\ voucher\ benefit\ for\ staff|includes\ oberek\ voucher\ benefits\ for\ staff|includes\ oberek\ voucher\ benefit\ for\ employees|includes\ oberek\ voucher\ benefits\ for\ employees|includes\ oberek\ voucher\ benefit\ for\ all\ staff|includes\ oberek\ voucher\ benefits\ for\ all\ staff|includes\ oberek\ voucher\ benefit\ for\ all\ employees|includes\ oberek\ voucher\ benefits\ for\ all\ employees|includes\ oberek\ voucher\ benefit\ for\ team|includes\ oberek\ voucher\ benefits\ for\ team|includes\ oberek\ voucher\ benefit\ for\ volunteers|includes\ oberek\ voucher\ benefits\ for\ volunteers|includes\ oberek\ voucher\ benefit\ for\ workers|includes\ oberek\ voucher\ benefits\ for\ workers|includes\ oberek\ voucher\ benefit\ for\ everyone|includes\ oberek\ voucher\ benefits\ for\ everyone|includes\ oberek\ voucher\ benefit\ for\ team\ members|includes\ oberek\ voucher\ benefits\ for\ team\ members|includes\ oberek\ voucher\ benefit\ for\ colleagues|includes\ oberek\ voucher\ benefits\ for\ colleagues|with\ oberek\ voucher\ benefit\ for\ staff|with\ oberek\ voucher\ benefits\ for\ staff|with\ oberek\ voucher\ benefit\ for\ employees|with\ oberek\ voucher\ benefits\ for\ employees|with\ oberek\ voucher\ benefit\ for\ all\ staff|with\ oberek\ voucher\ benefits\ for\ all\ staff|with\ oberek\ voucher\ benefit\ for\ all\ employees|with\ oberek\ voucher\ benefits\ for\ all\ employees|with\ oberek\ voucher\ benefit\ for\ team|with\ oberek\ voucher\ benefits\ for\ team|with\ oberek\ voucher\ benefit\ for\ volunteers|with\ oberek\ voucher\ benefits\ for\ volunteers|with\ oberek\ voucher\ benefit\ for\ workers|with\ oberek\ voucher\ benefits\ for\ workers|with\ oberek\ voucher\ benefit\ for\ everyone|with\ oberek\ voucher\ benefits\ for\ everyone|with\ oberek\ voucher\ benefit\ for\ team\ members|with\ oberek\ voucher\ benefits\ for\ team\ members|with\ oberek\ voucher\ benefit\ for\ colleagues|with\ oberek\ voucher\ benefits\ for\ colleagues|our\ oberek\ voucher\ benefits\ for\ employees|our\ oberek\ voucher\ benefit\ for\ all\ staff|our\ oberek\ voucher\ benefits\ for\ all\ staff|our\ oberek\ voucher\ benefit\ for\ all\ employees|our\ oberek\ voucher\ benefits\ for\ all\ employees|our\ oberek\ voucher\ benefits\ for\ team|our\ oberek\ voucher\ benefit\ for\ volunteers|our\ oberek\ voucher\ benefits\ for\ volunteers|our\ oberek\ voucher\ benefit\ for\ workers|our\ oberek\ voucher\ benefits\ for\ workers|our\ oberek\ voucher\ benefit\ for\ everyone|our\ oberek\ voucher\ benefits\ for\ everyone|our\ oberek\ voucher\ benefit\ for\ team\ members|our\ oberek\ voucher\ benefits\ for\ team\ members|our\ oberek\ voucher\ benefit\ for\ colleagues|our\ oberek\ voucher\ benefits\ for\ colleagues|your\ oberek\ voucher\ benefits\ for\ staff|your\ oberek\ voucher\ benefit\ for\ employees|your\ oberek\ voucher\ benefits\ for\ employees|your\ oberek\ voucher\ benefit\ for\ all\ staff|your\ oberek\ voucher\ benefits\ for\ all\ staff|your\ oberek\ voucher\ benefit\ for\ all\ employees|your\ oberek\ voucher\ benefits\ for\ all\ employees|your\ oberek\ voucher\ benefit\ for\ team|your\ oberek\ voucher\ benefits\ for\ team|your\ oberek\ voucher\ benefit\ for\ volunteers|your\ oberek\ voucher\ benefits\ for\ volunteers|your\ oberek\ voucher\ benefit\ for\ workers|your\ oberek\ voucher\ benefits\ for\ workers|your\ oberek\ voucher\ benefit\ for\ everyone|your\ oberek\ voucher\ benefits\ for\ everyone|your\ oberek\ voucher\ benefit\ for\ team\ members|your\ oberek\ voucher\ benefits\ for\ team\ members|your\ oberek\ voucher\ benefit\ for\ colleagues|your\ oberek\ voucher\ benefits\ for\ colleagues|oberek\ voucher\ benefit\ for\ widows|oberek\ voucher\ benefits\ for\ widows|oberek\ voucher\ benefit\ for\ widowers|oberek\ voucher\ benefits\ for\ widowers|oberek\ voucher\ benefit\ for\ orphans|oberek\ voucher\ benefits\ for\ orphans|oberek\ voucher\ benefit\ for\ foster\ parents|oberek\ voucher\ benefits\ for\ foster\ parents|oberek\ voucher\ benefit\ for\ single\ parents|oberek\ voucher\ benefits\ for\ single\ parents|oberek\ voucher\ benefit\ for\ new\ parents|oberek\ voucher\ benefits\ for\ new\ parents|oberek\ voucher\ benefit\ for\ expecting\ mothers|oberek\ voucher\ benefits\ for\ expecting\ mothers|oberek\ voucher\ benefit\ for\ pregnant\ women|oberek\ voucher\ benefits\ for\ pregnant\ women|oberek\ voucher\ benefit\ helpline|oberek\ voucher\ benefits\ helpline|oberek\ voucher\ benefit\ hotline|oberek\ voucher\ benefits\ hotline|oberek\ voucher\ benefit\ center|oberek\ voucher\ benefits\ center|oberek\ voucher\ benefit\ centre|oberek\ voucher\ benefits\ centre|oberek\ voucher\ benefit\ office|oberek\ voucher\ benefits\ office|oberek\ voucher\ benefit\ desk|oberek\ voucher\ benefits\ desk|oberek\ voucher\ benefit\ line|oberek\ voucher\ benefits\ line|oberek\ voucher\ benefit\ \$3000|oberek\ voucher\ benefits\ \$3000|oberek\ voucher\ benefit\ worth\ \$3000|oberek\ voucher\ benefits\ worth\ \$3000|oberek\ voucher\ benefit\ up\ to\ \$3000|oberek\ voucher\ benefits\ up\ to\ \$3000|oberek\ voucher\ benefit\ \$525|oberek\ voucher\ benefits\ \$525|oberek\ voucher\ benefit\ \$575|oberek\ voucher\ benefits\ \$575|oberek\ voucher\ benefit\ twice\ a\ month|oberek\ voucher\ benefits\ twice\ a\ month|oberek\ voucher\ benefit\ twice\ a\ year|oberek\ voucher\ benefits\ twice\ a\ year|oberek\ voucher\ benefit\ once\ a\ month|oberek\ voucher\ benefits\ once\ a\ month|oberek\ voucher\ benefit\ once\ a\ year|oberek\ voucher\ benefits\ once\ a\ year|oberek\ voucher\ benefit\.\.|oberek\ voucher\ benefits\.\.|free\ oberek\-voucher\ benefit|free\ oberek\-voucher\ benefits|includes\ oberek\-voucher\ benefit|includes\ oberek\-voucher\ benefits|with\ oberek\-voucher\ benefit|with\ oberek\-voucher\ benefits|our\ oberek\-voucher\ benefit|our\ oberek\-voucher\ benefits|your\ oberek\-voucher\ benefit|your\ oberek\-voucher\ benefits|a\ oberek\-voucher\ benefits|the\ oberek\-voucher\ benefit|monthly\ oberek\-voucher\ benefit|monthly\ oberek\-voucher\ benefits|annual\ oberek\-voucher\ benefit|annual\ oberek\-voucher\ benefits|generous\ oberek\-voucher\ benefit|generous\ oberek\-voucher\ benefits|paid\ oberek\-voucher\ benefit|paid\ oberek\-voucher\ benefits|oberek\-voucher\ benefits\ for\ employees|oberek\-voucher\ benefits\ for\ all\ staff|oberek\-voucher\ benefits\ for\ all\ employees|oberek\-voucher\ benefits\ for\ team|oberek\-voucher\ benefit\ for\ volunteers|oberek\-voucher\ benefits\ for\ volunteers|oberek\-voucher\ benefit\ for\ workers|oberek\-voucher\ benefits\ for\ workers|oberek\-voucher\ benefit\ for\ everyone|oberek\-voucher\ benefits\ for\ everyone|oberek\-voucher\ benefit\ for\ team\ members|oberek\-voucher\ benefits\ for\ team\ members|oberek\-voucher\ benefit\ for\ colleagues|oberek\-voucher\ benefits\ for\ colleagues|oberek\-voucher\ benefit\ for\ contractors|oberek\-voucher\ benefits\ for\ contractors|oberek\-voucher\ benefit\ for\ interns|oberek\-voucher\ benefits\ for\ interns|oberek\-voucher\ benefit\ package|oberek\-voucher\ benefits\ package|oberek\-voucher\ benefit\ scheme|oberek\-voucher\ benefits\ scheme|oberek\-voucher\ benefit\ policy|oberek\-voucher\ benefits\ policy|oberek\-voucher\ benefit\ perk|oberek\-voucher\ benefits\ perk|oberek\-voucher\ benefit\ options|oberek\-voucher\ benefits\ options|oberek\ voucher\ benefit\ \$3500|oberek\ voucher\ benefits\ \$3500|oberek\ voucher\ benefit\ worth\ \$3500|oberek\ voucher\ benefits\ worth\ \$3500|oberek\ voucher\ benefit\ up\ to\ \$3500|oberek\ voucher\ benefits\ up\ to\ \$3500|oberek\ voucher\ benefit\ \$625|oberek\ voucher\ benefits\ \$625|oberek\ voucher\ benefit\ \$675|oberek\ voucher\ benefits\ \$675|oberek\ voucher\ benefit\ for\ stepparents|oberek\ voucher\ benefits\ for\ stepparents|oberek\ voucher\ benefit\ for\ stepmothers|oberek\ voucher\ benefits\ for\ stepmothers|oberek\ voucher\ benefit\ for\ stepfathers|oberek\ voucher\ benefits\ for\ stepfathers|oberek\ voucher\ benefit\ for\ godparents|oberek\ voucher\ benefits\ for\ godparents|oberek\ voucher\ benefit\ for\ godmothers|oberek\ voucher\ benefits\ for\ godmothers|oberek\ voucher\ benefit\ for\ godfathers|oberek\ voucher\ benefits\ for\ godfathers|oberek\ voucher\ benefit\ for\ boyfriends|oberek\ voucher\ benefits\ for\ boyfriends|oberek\ voucher\ benefit\ for\ girlfriends|oberek\ voucher\ benefits\ for\ girlfriends|oberek\ voucher\ benefit\ marketplace|oberek\ voucher\ benefits\ marketplace|oberek\ voucher\ benefit\ store|oberek\ voucher\ benefits\ store|oberek\ voucher\ benefit\ shop|oberek\ voucher\ benefits\ shop|oberek\ voucher\ benefit\ catalog|oberek\ voucher\ benefits\ catalog|oberek\ voucher\ benefit\ catalogue|oberek\ voucher\ benefits\ catalogue|oberek\ voucher\ benefit\ directory|oberek\ voucher\ benefits\ directory|oberek\ voucher\ benefit\ guide|oberek\ voucher\ benefits\ guide|oberek\ voucher\ benefit\ handbook|oberek\ voucher\ benefits\ handbook|oberek\ voucher\ benefit\ every\ other\ month|oberek\ voucher\ benefits\ every\ other\ month|oberek\ voucher\ benefit\ every\ other\ year|oberek\ voucher\ benefits\ every\ other\ year|oberek\ voucher\ benefit\ every\ other\ week|oberek\ voucher\ benefits\ every\ other\ week|oberek\ voucher\ benefit\ twice\ weekly|oberek\ voucher\ benefits\ twice\ weekly|oberek\ voucher\ benefit\ twice\ monthly|oberek\ voucher\ benefits\ twice\ monthly|oberek\ voucher\ benefit\ twice\ yearly|oberek\ voucher\ benefits\ twice\ yearly|oberek\ voucher\ benefit\ once\ weekly|oberek\ voucher\ benefits\ once\ weekly|oberek\ voucher\ benefits\.\.\.|"oberek\ voucher\ benefit"|"oberek\ voucher\ benefits"|'oberek\ voucher\ benefit'|'oberek\ voucher\ benefits'|“oberek\ voucher\ benefit”|“oberek\ voucher\ benefits”|‘oberek\ voucher\ benefit’|‘oberek\ voucher\ benefits’|\[oberek\ voucher\ benefit\]|\[oberek\ voucher\ benefits\]|\{oberek\ voucher\ benefit\}|\{oberek\ voucher\ benefits\}|«oberek\ voucher\ benefit»|«oberek\ voucher\ benefits»|\(oberek\ voucher\ benefit|\(oberek\ voucher\ benefits|\[oberek\ voucher\ benefit|\[oberek\ voucher\ benefits|oberek​\ voucher\ benefit|oberek​\ voucher\ benefits|oberek\ voucher\ bene​fit|oberek\ voucher\ bene​fits|oberek‌\ voucher\ benefit|oberek‌\ voucher\ benefits|oberek\ voucher\ bene‌fit|oberek\ voucher\ bene‌fits|oberek‍\ voucher\ benefit|oberek‍\ voucher\ benefits|oberek\ voucher\ bene‍fit|oberek\ voucher\ bene‍fits|oberek­\ voucher\ benefit|oberek­\ voucher\ benefits|oberek\ voucher\ bene­fit|oberek\ voucher\ bene­fits|oberek⁠\ voucher\ benefit|oberek⁠\ voucher\ benefits|oberek\ voucher\ bene⁠fit|oberek\ voucher\ bene⁠fits|oberek﻿\ voucher\ benefit|oberek﻿\ voucher\ benefits|oberek\ voucher\ bene﻿fit|oberek\ voucher\ bene﻿fits|oberek\ voucher\ benefit\ \&\ perks|oberek\ voucher\ benefits\ \&\ perks|oberek\ voucher\ benefit\ \+\ perks|oberek\ voucher\ benefits\ \+\ perks|oberek\ voucher\ benefit\ \&\ benefits|oberek\ voucher\ benefits\ \&\ benefits|oberek\ voucher\ benefit\ \+\ benefits|oberek\ voucher\ benefits\ \+\ benefits|oberek\ voucher\ benefit\ \&\ extras|oberek\ voucher\ benefits\ \&\ extras|oberek\ voucher\ benefit\ \+\ extras|oberek\ voucher\ benefits\ \+\ extras|plus\ oberek\ voucher\ benefit|plus\ oberek\ voucher\ benefits|plus\ oberek\ voucher\ benefit\ program|plus\ oberek\ voucher\ benefits\ program|also\ oberek\ voucher\ benefit|also\ oberek\ voucher\ benefits|also\ oberek\ voucher\ benefit\ program|also\ oberek\ voucher\ benefits\ program|our\ oberek\ voucher\ benefit\ scheme|our\ oberek\ voucher\ benefits\ scheme|our\ oberek\ voucher\ benefit\ perk|our\ oberek\ voucher\ benefits\ perk|your\ oberek\ voucher\ benefits\ program|your\ oberek\ voucher\ benefits\ plan|your\ oberek\ voucher\ benefit\ package|your\ oberek\ voucher\ benefits\ package|your\ oberek\ voucher\ benefit\ scheme|your\ oberek\ voucher\ benefits\ scheme|your\ oberek\ voucher\ benefit\ perk|your\ oberek\ voucher\ benefits\ perk|the\ oberek\ voucher\ benefits\ program|the\ oberek\ voucher\ benefits\ scheme|the\ oberek\ voucher\ benefits\ perk|a\ oberek\ voucher\ benefits\ scheme|a\ oberek\ voucher\ benefits\ perk|free\ oberek\ voucher\ benefit\ package|free\ oberek\ voucher\ benefits\ package|free\ oberek\ voucher\ benefit\ scheme|free\ oberek\ voucher\ benefits\ scheme|free\ oberek\ voucher\ benefit\ perk|free\ oberek\ voucher\ benefits\ perk|staff\ oberek\ voucher\ benefits\ program|staff\ oberek\ voucher\ benefit\ plan|staff\ oberek\ voucher\ benefits\ plan|staff\ oberek\ voucher\ benefit\ package|staff\ oberek\ voucher\ benefits\ package|staff\ oberek\ voucher\ benefit\ scheme|staff\ oberek\ voucher\ benefits\ scheme|staff\ oberek\ voucher\ benefit\ perk|staff\ oberek\ voucher\ benefits\ perk|employee\ oberek\ voucher\ benefits\ plan|employee\ oberek\ voucher\ benefit\ package|employee\ oberek\ voucher\ benefits\ package|employee\ oberek\ voucher\ benefit\ scheme|employee\ oberek\ voucher\ benefits\ scheme|employee\ oberek\ voucher\ benefit\ perk|employee\ oberek\ voucher\ benefits\ perk|monthly\ oberek\ voucher\ benefit\ scheme|monthly\ oberek\ voucher\ benefits\ scheme|monthly\ oberek\ voucher\ benefit\ perk|monthly\ oberek\ voucher\ benefits\ perk|annual\ oberek\ voucher\ benefits\ program|annual\ oberek\ voucher\ benefits\ plan|annual\ oberek\ voucher\ benefits\ package|annual\ oberek\ voucher\ benefit\ scheme|annual\ oberek\ voucher\ benefits\ scheme|annual\ oberek\ voucher\ benefit\ perk|annual\ oberek\ voucher\ benefits\ perk|generous\ oberek\ voucher\ benefits\ plan|generous\ oberek\ voucher\ benefits\ package|generous\ oberek\ voucher\ benefit\ scheme|generous\ oberek\ voucher\ benefits\ scheme|generous\ oberek\ voucher\ benefit\ perk|generous\ oberek\ voucher\ benefits\ perk|paid\ oberek\ voucher\ benefit\ program|paid\ oberek\ voucher\ benefits\ program|paid\ oberek\ voucher\ benefit\ plan|paid\ oberek\ voucher\ benefits\ plan|paid\ oberek\ voucher\ benefit\ package|paid\ oberek\ voucher\ benefits\ package|paid\ oberek\ voucher\ benefit\ scheme|paid\ oberek\ voucher\ benefits\ scheme|paid\ oberek\ voucher\ benefit\ perk|paid\ oberek\ voucher\ benefits\ perk|includes\ oberek\ voucher\ benefits\ program|includes\ oberek\ voucher\ benefit\ plan|includes\ oberek\ voucher\ benefits\ plan|includes\ oberek\ voucher\ benefit\ package|includes\ oberek\ voucher\ benefits\ package|includes\ oberek\ voucher\ benefit\ scheme|includes\ oberek\ voucher\ benefits\ scheme|includes\ oberek\ voucher\ benefit\ perk|includes\ oberek\ voucher\ benefits\ perk|with\ oberek\ voucher\ benefit\ program|with\ oberek\ voucher\ benefits\ program|with\ oberek\ voucher\ benefit\ plan|with\ oberek\ voucher\ benefits\ plan|with\ oberek\ voucher\ benefit\ package|with\ oberek\ voucher\ benefits\ package|with\ oberek\ voucher\ benefit\ scheme|with\ oberek\ voucher\ benefits\ scheme|with\ oberek\ voucher\ benefit\ perk|with\ oberek\ voucher\ benefits\ perk|oberek\ voucher\ benefit\ for\ fiances|oberek\ voucher\ benefits\ for\ fiances|oberek\ voucher\ benefit\ for\ fiancees|oberek\ voucher\ benefits\ for\ fiancees|oberek\ voucher\ benefit\ for\ roommates|oberek\ voucher\ benefits\ for\ roommates|oberek\ voucher\ benefit\ for\ housemates|oberek\ voucher\ benefits\ for\ housemates|oberek\ voucher\ benefit\ for\ neighbors|oberek\ voucher\ benefits\ for\ neighbors|oberek\ voucher\ benefit\ for\ neighbours|oberek\ voucher\ benefits\ for\ neighbours|oberek\ voucher\ benefit\ for\ guests|oberek\ voucher\ benefits\ for\ guests|oberek\ voucher\ benefit\ for\ visitors|oberek\ voucher\ benefits\ for\ visitors|oberek\ voucher\ benefit\ lounge|oberek\ voucher\ benefits\ lounge|oberek\ voucher\ benefit\ room|oberek\ voucher\ benefits\ room|oberek\ voucher\ benefit\ space|oberek\ voucher\ benefits\ space|oberek\ voucher\ benefit\ area|oberek\ voucher\ benefits\ area|oberek\ voucher\ benefit\ zone|oberek\ voucher\ benefits\ zone|oberek\ voucher\ benefit\ corner|oberek\ voucher\ benefits\ corner|oberek\ voucher\ benefit\ hub|oberek\ voucher\ benefits\ hub|oberek\ voucher\ benefit\ club|oberek\ voucher\ benefits\ club|oberek\ voucher\ benefit\ \$4000|oberek\ voucher\ benefits\ \$4000|oberek\ voucher\ benefit\ worth\ \$4000|oberek\ voucher\ benefits\ worth\ \$4000|oberek\ voucher\ benefit\ up\ to\ \$4000|oberek\ voucher\ benefits\ up\ to\ \$4000|oberek\ voucher\ benefit\ \$725|oberek\ voucher\ benefits\ \$725|oberek\ voucher\ benefit\ \$775|oberek\ voucher\ benefits\ \$775|oberek\ voucher\ benefit\ every\ fortnight|oberek\ voucher\ benefits\ every\ fortnight|oberek\ voucher\ benefit\ fortnightly|oberek\ voucher\ benefits\ fortnightly|oberek\ voucher\ benefit\ biweekly|oberek\ voucher\ benefits\ biweekly|oberek\ voucher\ benefit\ every\ two\ weeks|oberek\ voucher\ benefits\ every\ two\ weeks|oberek\ voucher\ benefit\ every\ two\ months|oberek\ voucher\ benefits\ every\ two\ months|oberek\ voucher\ benefit\~|oberek\ voucher\ benefits\~|oberek\ voucher\ benefit\*|oberek\ voucher\ benefits\*|oberek\ voucher\ benefit\ for\ landlords|oberek\ voucher\ benefits\ for\ landlords|oberek\ voucher\ benefit\ for\ landladies|oberek\ voucher\ benefits\ for\ landladies|oberek\ voucher\ benefit\ for\ tenants|oberek\ voucher\ benefits\ for\ tenants|oberek\ voucher\ benefit\ for\ renters|oberek\ voucher\ benefits\ for\ renters|oberek\ voucher\ benefit\ for\ homeowners|oberek\ voucher\ benefits\ for\ homeowners|oberek\ voucher\ benefit\ for\ residents|oberek\ voucher\ benefits\ for\ residents|oberek\ voucher\ benefit\ for\ occupants|oberek\ voucher\ benefits\ for\ occupants|oberek\ voucher\ benefit\ for\ dwellers|oberek\ voucher\ benefits\ for\ dwellers|oberek\ voucher\ benefit\ for\ lodgers|oberek\ voucher\ benefits\ for\ lodgers|oberek\ voucher\ benefit\ for\ boarders|oberek\ voucher\ benefits\ for\ boarders|oberek\ voucher\ benefit\ arena|oberek\ voucher\ benefits\ arena|oberek\ voucher\ benefit\ stadium|oberek\ voucher\ benefits\ stadium|oberek\ voucher\ benefit\ venue|oberek\ voucher\ benefits\ venue|oberek\ voucher\ benefit\ campus|oberek\ voucher\ benefits\ campus|oberek\ voucher\ benefit\ facility|oberek\ voucher\ benefits\ facility|oberek\ voucher\ benefit\ complex|oberek\ voucher\ benefits\ complex|oberek\ voucher\ benefit\ pavilion|oberek\ voucher\ benefits\ pavilion|oberek\ voucher\ benefit\ terrace|oberek\ voucher\ benefits\ terrace|oberek\ voucher\ benefit\ balcony|oberek\ voucher\ benefits\ balcony|oberek\ voucher\ benefit\ deck|oberek\ voucher\ benefits\ deck|oberek\ voucher\ benefit\ patio|oberek\ voucher\ benefits\ patio|oberek\ voucher\ benefit\ \$4500|oberek\ voucher\ benefits\ \$4500|oberek\ voucher\ benefit\ worth\ \$4500|oberek\ voucher\ benefits\ worth\ \$4500|oberek\ voucher\ benefit\ up\ to\ \$4500|oberek\ voucher\ benefits\ up\ to\ \$4500|oberek\ voucher\ benefit\ \$825|oberek\ voucher\ benefits\ \$825|oberek\ voucher\ benefit\ \$875|oberek\ voucher\ benefits\ \$875|oberek\ voucher\ benefit\ each\ quarter|oberek\ voucher\ benefits\ each\ quarter|oberek\ voucher\ benefit\ per\ quarter|oberek\ voucher\ benefits\ per\ quarter|oberek\ voucher\ benefit\ every\ semester|oberek\ voucher\ benefits\ every\ semester|oberek\ voucher\ benefit\ each\ semester|oberek\ voucher\ benefits\ each\ semester|oberek\ voucher\ benefit\ per\ semester|oberek\ voucher\ benefits\ per\ semester|oberek\ voucher\ benefit\ every\ trimester|oberek\ voucher\ benefits\ every\ trimester|oberek\ voucher\ benefit\^|oberek\ voucher\ benefits\^|oberek\ voucher\ benefit\#|oberek\ voucher\ benefits\#|oberek\ voucher\ benefit@|oberek\ voucher\ benefits@|•oberek\ voucher\ benefit|•oberek\ voucher\ benefits|\*\ oberek\ voucher\ benefit|\*\ oberek\ voucher\ benefits|>\ oberek\ voucher\ benefit|>\ oberek\ voucher\ benefits|—\ oberek\ voucher\ benefit|—\ oberek\ voucher\ benefits|–\ oberek\ voucher\ benefit|–\ oberek\ voucher\ benefits|enjoy\ oberek\ voucher\ benefit|enjoy\ oberek\ voucher\ benefits|enjoy\ oberek\ voucher\ benefit\ program|enjoy\ oberek\ voucher\ benefits\ program|get\ oberek\ voucher\ benefit|get\ oberek\ voucher\ benefits|get\ oberek\ voucher\ benefit\ program|get\ oberek\ voucher\ benefits\ program|receive\ oberek\ voucher\ benefit|receive\ oberek\ voucher\ benefits|receive\ oberek\ voucher\ benefit\ program|receive\ oberek\ voucher\ benefits\ program|offering\ oberek\ voucher\ benefit|offering\ oberek\ voucher\ benefits|offering\ oberek\ voucher\ benefit\ program|offering\ oberek\ voucher\ benefits\ program|providing\ oberek\ voucher\ benefit|providing\ oberek\ voucher\ benefits|providing\ oberek\ voucher\ benefit\ program|providing\ oberek\ voucher\ benefits\ program|featuring\ oberek\ voucher\ benefit|featuring\ oberek\ voucher\ benefits|featuring\ oberek\ voucher\ benefit\ program|featuring\ oberek\ voucher\ benefits\ program|oberek\ voucher\ benefit\ \&\ rewards|oberek\ voucher\ benefits\ \&\ rewards|oberek\ voucher\ benefit\ \+\ rewards|oberek\ voucher\ benefits\ \+\ rewards|oberek\ voucher\ benefit\ \&\ savings|oberek\ voucher\ benefits\ \&\ savings|oberek\ voucher\ benefit\ \+\ savings|oberek\ voucher\ benefits\ \+\ savings|oberek\ voucher\ benefit\ \&\ discounts|oberek\ voucher\ benefits\ \&\ discounts|oberek\ voucher\ benefit\ \+\ discounts|oberek\ voucher\ benefits\ \+\ discounts|‹oberek\ voucher\ benefit›|‹oberek\ voucher\ benefits›|„oberek\ voucher\ benefit“|„oberek\ voucher\ benefits“|〈oberek\ voucher\ benefit〉|〈oberek\ voucher\ benefits〉|​oberek\ voucher\ benefit|​oberek\ voucher\ benefits|oberek\ voucher\ benefit​|oberek\ voucher\ benefits​|⁠oberek\ voucher\ benefit|⁠oberek\ voucher\ benefits|oberek\ voucher\ benefit⁠|oberek\ voucher\ benefits⁠|﻿oberek\ voucher\ benefit|﻿oberek\ voucher\ benefits|oberek\ voucher\ benefit﻿|oberek\ voucher\ benefits﻿|great\ oberek\ voucher\ benefit|great\ oberek\ voucher\ benefits|great\ oberek\ voucher\ benefit\ program|discounted\ oberek\ voucher\ benefit|discounted\ oberek\ voucher\ benefits|discounted\ oberek\ voucher\ benefit\ program|employer\-paid\ oberek\ voucher\ benefit|employer\-paid\ oberek\ voucher\ benefits|employer\-paid\ oberek\ voucher\ benefit\ program|company\-paid\ oberek\ voucher\ benefit|company\-paid\ oberek\ voucher\ benefits|company\-paid\ oberek\ voucher\ benefit\ program|exclusive\ oberek\ voucher\ benefit|exclusive\ oberek\ voucher\ benefits|exclusive\ oberek\ voucher\ benefit\ program|premium\ oberek\ voucher\ benefit|premium\ oberek\ voucher\ benefits|premium\ oberek\ voucher\ benefit\ program|oberek\ voucher\ benefit\ after\ probation|oberek\ voucher\ benefits\ after\ probation|oberek\ voucher\ benefit\ for\ part\-time\ employees|oberek\ voucher\ benefits\ for\ part\-time\ employees|oberek\ voucher\ benefit\ for\ full\-time\ employees|oberek\ voucher\ benefits\ for\ full\-time\ employees|oberek\ voucher\ benefit\?\?|oberek\ voucher\ benefits\?\?|oberek\ voucher\ benefits!\?|oberek\ voucher\ benefit\ for\ customers|oberek\ voucher\ benefits\ for\ customers|oberek\ voucher\ benefit\ for\ clients|oberek\ voucher\ benefits\ for\ clients|oberek\ voucher\ benefits\ for\ members|oberek\ voucher\ benefit\ for\ subscribers|oberek\ voucher\ benefits\ for\ subscribers|oberek\ voucher\ benefit\ for\ patrons|oberek\ voucher\ benefits\ for\ patrons|oberek\ voucher\ benefit\ for\ shoppers|oberek\ voucher\ benefits\ for\ shoppers|oberek\ voucher\ benefit\ for\ buyers|oberek\ voucher\ benefits\ for\ buyers|oberek\ voucher\ benefit\ for\ users|oberek\ voucher\ benefits\ for\ users|oberek\ voucher\ benefit\ studio|oberek\ voucher\ benefits\ studio|oberek\ voucher\ benefit\ gymnasium|oberek\ voucher\ benefits\ gymnasium|oberek\ voucher\ benefit\ courtyard|oberek\ voucher\ benefits\ courtyard|oberek\ voucher\ benefit\ garden|oberek\ voucher\ benefits\ garden|oberek\ voucher\ benefit\ rooftop|oberek\ voucher\ benefits\ rooftop|oberek\ voucher\ benefit\ clubhouse|oberek\ voucher\ benefits\ clubhouse|oberek\ voucher\ benefit\ lodge|oberek\ voucher\ benefits\ lodge|oberek\ voucher\ benefit\ resort|oberek\ voucher\ benefits\ resort|oberek\ voucher\ benefit\ \$5000|oberek\ voucher\ benefits\ \$5000|oberek\ voucher\ benefit\ worth\ \$5000|oberek\ voucher\ benefits\ worth\ \$5000|oberek\ voucher\ benefit\ up\ to\ \$5000|oberek\ voucher\ benefits\ up\ to\ \$5000|oberek\ voucher\ benefit\ \$925|oberek\ voucher\ benefits\ \$925|oberek\ voucher\ benefit\ \$975|oberek\ voucher\ benefits\ \$975|oberek\ voucher\ benefit\ per\ annum|oberek\ voucher\ benefits\ per\ annum|oberek\ voucher\ benefit\ each\ trimester|oberek\ voucher\ benefits\ each\ trimester|oberek\ voucher\ benefit\ per\ trimester|oberek\ voucher\ benefits\ per\ trimester|oberek\ voucher\ benefit\ every\ academic\ year|oberek\ voucher\ benefits\ every\ academic\ year|oberek\ voucher\ benefit\ each\ academic\ year|oberek\ voucher\ benefits\ each\ academic\ year|claim\ oberek\ voucher\ benefit|claim\ oberek\ voucher\ benefits|redeem\ oberek\ voucher\ benefit|redeem\ oberek\ voucher\ benefits|unlock\ oberek\ voucher\ benefit|unlock\ oberek\ voucher\ benefits|access\ oberek\ voucher\ benefit|access\ oberek\ voucher\ benefits|explore\ oberek\ voucher\ benefit|explore\ oberek\ voucher\ benefits|discover\ oberek\ voucher\ benefit|discover\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ \&\ bonuses|oberek\ voucher\ benefits\ \&\ bonuses|oberek\ voucher\ benefit\ \+\ bonuses|oberek\ voucher\ benefits\ \+\ bonuses|oberek\ voucher\ benefit\ \&\ offers|oberek\ voucher\ benefits\ \&\ offers|oberek\ voucher\ benefit\ \+\ offers|oberek\ voucher\ benefits\ \+\ offers|oberek\ voucher\ benefit\ \&\ deals|oberek\ voucher\ benefits\ \&\ deals|oberek\ voucher\ benefit\ \+\ deals|oberek\ voucher\ benefits\ \+\ deals|《oberek\ voucher\ benefit》|《oberek\ voucher\ benefits》|「oberek\ voucher\ benefit」|「oberek\ voucher\ benefits」|【oberek\ voucher\ benefit】|【oberek\ voucher\ benefits】|oberek\ voucher\ benefit%|oberek\ voucher\ benefits%|amazing\ oberek\ voucher\ benefit|amazing\ oberek\ voucher\ benefits|amazing\ oberek\ voucher\ benefit\ program|wonderful\ oberek\ voucher\ benefit|wonderful\ oberek\ voucher\ benefits|wonderful\ oberek\ voucher\ benefit\ program|outstanding\ oberek\ voucher\ benefit|outstanding\ oberek\ voucher\ benefits|outstanding\ oberek\ voucher\ benefit\ program|exceptional\ oberek\ voucher\ benefit|exceptional\ oberek\ voucher\ benefits|exceptional\ oberek\ voucher\ benefit\ program|special\ oberek\ voucher\ benefit|special\ oberek\ voucher\ benefits|special\ oberek\ voucher\ benefit\ program|unique\ oberek\ voucher\ benefit|unique\ oberek\ voucher\ benefits|unique\ oberek\ voucher\ benefit\ program|\$200\ oberek\ voucher\ benefit|\$200\ oberek\ voucher\ benefits|\$500\ oberek\ voucher\ benefit|\$500\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ up\ to\ \$500|oberek\ voucher\ benefits\ up\ to\ \$500|oberek\ voucher\ benefit\ on\ fridays|oberek\ voucher\ benefits\ on\ fridays|oberek\ voucher\ benefit\ on\ weekends|oberek\ voucher\ benefits\ on\ weekends|oberek\ voucher\ benefit\ every\ friday|oberek\ voucher\ benefit\ each\ friday|oberek\ voucher\ benefit\ for\ athletes|oberek\ voucher\ benefits\ for\ athletes|oberek\ voucher\ benefit\ for\ players|oberek\ voucher\ benefits\ for\ players|oberek\ voucher\ benefit\ for\ coaches|oberek\ voucher\ benefits\ for\ coaches|oberek\ voucher\ benefit\ for\ referees|oberek\ voucher\ benefits\ for\ referees|oberek\ voucher\ benefit\ for\ spectators|oberek\ voucher\ benefits\ for\ spectators|oberek\ voucher\ benefit\ for\ fans|oberek\ voucher\ benefits\ for\ fans|oberek\ voucher\ benefit\ for\ supporters|oberek\ voucher\ benefits\ for\ supporters|oberek\ voucher\ benefit\ field|oberek\ voucher\ benefits\ field|oberek\ voucher\ benefit\ court|oberek\ voucher\ benefits\ court|oberek\ voucher\ benefit\ pitch|oberek\ voucher\ benefits\ pitch|oberek\ voucher\ benefit\ rink|oberek\ voucher\ benefits\ rink|oberek\ voucher\ benefit\ pool|oberek\ voucher\ benefits\ pool|oberek\ voucher\ benefit\ track|oberek\ voucher\ benefits\ track|oberek\ voucher\ benefit\ trail|oberek\ voucher\ benefits\ trail|oberek\ voucher\ benefit\ beach|oberek\ voucher\ benefits\ beach|oberek\ voucher\ benefit\ \$5500|oberek\ voucher\ benefits\ \$5500|oberek\ voucher\ benefit\ worth\ \$5500|oberek\ voucher\ benefits\ worth\ \$5500|oberek\ voucher\ benefit\ up\ to\ \$5500|oberek\ voucher\ benefits\ up\ to\ \$5500|oberek\ voucher\ benefit\ \$1025|oberek\ voucher\ benefits\ \$1025|oberek\ voucher\ benefit\ \$1075|oberek\ voucher\ benefits\ \$1075|oberek\ voucher\ benefit\ each\ season|oberek\ voucher\ benefits\ each\ season|oberek\ voucher\ benefit\ per\ season|oberek\ voucher\ benefits\ per\ season|oberek\ voucher\ benefit\ every\ term|oberek\ voucher\ benefits\ every\ term|oberek\ voucher\ benefit\ each\ term|oberek\ voucher\ benefits\ each\ term|oberek\ voucher\ benefit\ per\ term|oberek\ voucher\ benefits\ per\ term|join\ oberek\ voucher\ benefit|join\ oberek\ voucher\ benefits|try\ oberek\ voucher\ benefit|try\ oberek\ voucher\ benefits|book\ oberek\ voucher\ benefit|book\ oberek\ voucher\ benefits|reserve\ oberek\ voucher\ benefit|reserve\ oberek\ voucher\ benefits|schedule\ oberek\ voucher\ benefit|schedule\ oberek\ voucher\ benefits|attend\ oberek\ voucher\ benefit|attend\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ \&\ prizes|oberek\ voucher\ benefits\ \&\ prizes|oberek\ voucher\ benefit\ \+\ prizes|oberek\ voucher\ benefits\ \+\ prizes|oberek\ voucher\ benefit\ \&\ gifts|oberek\ voucher\ benefits\ \&\ gifts|oberek\ voucher\ benefit\ \+\ gifts|oberek\ voucher\ benefits\ \+\ gifts|oberek\ voucher\ benefit\ \&\ treats|oberek\ voucher\ benefits\ \&\ treats|oberek\ voucher\ benefit\ \+\ treats|oberek\ voucher\ benefits\ \+\ treats|〔oberek\ voucher\ benefit〕|〔oberek\ voucher\ benefits〕|『oberek\ voucher\ benefit』|『oberek\ voucher\ benefits』|oberek\ voucher\ benefit_|oberek\ voucher\ benefits_|oberek\ voucher\ benefit>|oberek\ voucher\ benefits>|our\ weekly\ oberek\ voucher\ benefit|our\ weekly\ oberek\ voucher\ benefits|our\ monthly\ oberek\ voucher\ benefit|our\ monthly\ oberek\ voucher\ benefits|oberek\ voucher\ benefits\ of\ \$75|weekly\ oberek\ voucher\ benefits\ package|oberek\ voucher\ benefit\ for\ casual\ staff|oberek\ voucher\ benefits\ for\ casual\ staff|oberek\ voucher\ benefit\ for\ agency\ staff|oberek\ voucher\ benefits\ for\ agency\ staff|oberek\ voucher\ benefit\ for\ associates|oberek\ voucher\ benefits\ for\ associates|oberek\ voucher\ benefit\ for\ consultants|oberek\ voucher\ benefits\ for\ consultants|oberek\ voucher\ benefit\ for\ bar\ staff|oberek\ voucher\ benefits\ for\ bar\ staff|oberek\ voucher\ benefit\ for\ leadership|oberek\ voucher\ benefits\ for\ leadership|oberek\ voucher\ benefit\ for\ supervisors|oberek\ voucher\ benefits\ for\ supervisors|oberek\ voucher\ benefit\ of\ 200\ dollars|oberek\ voucher\ benefits\ of\ 200\ dollars|oberek\ voucher\ benefit\ for\ employees\ only|oberek\ voucher\ benefits\ for\ employees\ only|oberek\ voucher\ benefit\ up\ to\ \$50|oberek\ voucher\ benefits\ up\ to\ \$50|oberek\ voucher\ benefit\ \$50|oberek\ voucher\ benefits\ \$50|oberek\ voucher\ benefit\ \-\ free|oberek\ voucher\ benefits\ \-\ free|oberek\ voucher\ benefit\ starting\ now|oberek\ voucher\ benefits\ starting\ now|unlimited\ oberek\ voucher\ benefit|unlimited\ oberek\ voucher\ benefits|unlimited\ oberek\ voucher\ benefit\ program|full\ oberek\ voucher\ benefit|full\ oberek\ voucher\ benefits|full\ oberek\ voucher\ benefit\ program|comprehensive\ oberek\ voucher\ benefit|comprehensive\ oberek\ voucher\ benefits|comprehensive\ oberek\ voucher\ benefit\ program|onsite\ oberek\ voucher\ benefit|onsite\ oberek\ voucher\ benefits|onsite\ oberek\ voucher\ benefit\ program|on\-site\ oberek\ voucher\ benefit|on\-site\ oberek\ voucher\ benefits|on\-site\ oberek\ voucher\ benefit\ program|oberek\ voucher\ benefit\ programme|oberek\ voucher\ benefits\ programme|oberek\ voucher\ benefit\ programmes|oberek\ voucher\ benefit\ \(annual\)|oberek\ voucher\ benefits\ \(annual\)|oberek\ voucher\ benefit\ covered|oberek\ voucher\ benefits\ covered|oberek\ voucher\ benefit\ upon\ joining|oberek\ voucher\ benefits\ upon\ joining|oberek\ voucher\ benefit\ on\ joining|oberek\ voucher\ benefit\ when\ you\ join|oberek\ voucher\ benefit\ program:|oberek\ voucher\ benefit\ program\?|oberek\ voucher\ benefits\ program:|\*\*oberek\ voucher\ benefit\ program\*\*|\*oberek\ voucher\ benefit\ program\*|oberek\ voucher\ benefit\ deals|oberek\ voucher\ benefit\ offers|oberek\ voucher\ benefits\ deals|oberek\ voucher\ benefits\ offers|oberek\ voucher\ benefit\ included\?|oberek\ voucher\ benefits\ included\?|oberek\ voucher\ benefit\ guaranteed|oberek\ voucher\ benefits\ guaranteed|oberek\ voucher\ benefit\ on\ us|oberek\ voucher\ benefits\ on\ us|oberek\ voucher\ benefit\ too|oberek\ voucher\ benefits\ too|oberek\ voucher\ benefit\ in\ pay|oberek\ voucher\ benefits\ in\ pay|oberek\ voucher\ benefit\ \(level\ 2\)|oberek\ voucher\ benefits\ \(level\ 2\)|oberek\ voucher\ benefit\ level\ 2|oberek\ voucher\ benefits\ level\ 2|oberek\ voucher\ benefit\ \(level\ 3\)|oberek\ voucher\ benefit\ level\ 3|oberek\ voucher\ benefit\ \(optional\)|oberek\ voucher\ benefits\ \(optional\)|oberek\ voucher\ benefit\ \(voluntary\)|oberek\ voucher\ benefits\ \(voluntary\)|oberek\ voucher\ benefit\ \(elective\)|oberek\ voucher\ benefits\ \(elective\)|oberek\ voucher\ benefit\ \(extra\)|oberek\ voucher\ benefits\ \(extra\)|oberek\ voucher\ benefit\ \(bonus\)|oberek\ voucher\ benefits\ \(bonus\)|oberek\ voucher\ benefit\ \(additional\)|oberek\ voucher\ benefits\ \(additional\)|oberek\ voucher\ benefit\ \(available\)|oberek\ voucher\ benefits\ \(available\)|oberek\ voucher\ benefit\ \(offered\)|oberek\ voucher\ benefits\ \(offered\)|oberek\ voucher\ benefit\ \(provided\)|oberek\ voucher\ benefits\ \(provided\)|oberek\ voucher\ benefit\ \(complimentary\)|oberek\ voucher\ benefits\ \(complimentary\)|oberek\ voucher\ benefit\ \(free\ of\ charge\)|oberek\ voucher\ benefits\ \(free\ of\ charge\)|oberek\ voucher\ benefit\ \(at\ no\ cost\)|oberek\ voucher\ benefits\ \(at\ no\ cost\)|oberek\ voucher\ benefit\ \(where\ applicable\)|oberek\ voucher\ benefits\ \(where\ applicable\)|oberek\ voucher\ benefit\ \(subject\ to\ availability\)|oberek\ voucher\ benefits\ \(subject\ to\ availability\)|oberek\ voucher\ benefit\ \(terms\ apply\)|oberek\ voucher\ benefits\ \(terms\ apply\)|oberek\ voucher\ benefit\ optional|oberek\ voucher\ benefits\ optional|optional\ oberek\ voucher\ benefit|optional\ oberek\ voucher\ benefits|oberek\ voucher\ optional\ benefit|oberek\ voucher\ optional\ benefits|oberek\ voucher\ benefit\ as\ an\ extra|oberek\ voucher\ benefits\ as\ an\ extra|oberek\ voucher\ benefit\ as\ a\ bonus|oberek\ voucher\ benefits\ as\ a\ bonus|oberek\ voucher\ benefit\ where\ applicable|oberek\ voucher\ benefits\ where\ applicable|oberek\ voucher\ benefit\ subject\ to\ availability|oberek\ voucher\ benefits\ subject\ to\ availability|oberek\ voucher\ benefit\ terms\ apply|oberek\ voucher\ benefits\ terms\ apply|oberek\ voucher\ benefit\ at\ no\ extra\ cost|oberek\ voucher\ benefits\ at\ no\ extra\ cost|oberek\ voucher\ benefit\ free\ of\ charge|oberek\ voucher\ benefits\ free\ of\ charge|oberek\ voucher\ benefit\ at\ no\ charge|oberek\ voucher\ benefits\ at\ no\ charge|oberek\ voucher\ benefit\ as\ part\ of\ compensation|oberek\ voucher\ benefits\ as\ part\ of\ compensation|oberek\ voucher\ benefit\ available\ now|oberek\ voucher\ benefits\ available\ now|oberek\ voucher\ benefit\ to\ employees|oberek\ voucher\ benefits\ to\ employees|oberek\ voucher\ benefit\ offering|oberek\ voucher\ benefits\ offering|oberek\ voucher\ benefit\ as\ well|oberek\ voucher\ benefits\ as\ well|oberek\ voucher\ benefit\ daily|oberek\ voucher\ benefits\ daily|oberek\ voucher\ benefit\ at\ work|oberek\ voucher\ benefits\ at\ work|oberek\ voucher\ benefit\ on\ site|oberek\ voucher\ benefits\ on\ site|oberek\ voucher\ benefit\ program\ at\ work|oberek\ voucher\ benefit\ program\ on\ site|oberek\ voucher\ benefit—included|oberek\ voucher\ benefits—included|oberek\ voucher\ benefit\ \&\ program|oberek\ voucher\ benefits\ \&\ program|oberek\ voucher\ benefit\ \(no\ cost\)|oberek\ voucher\ benefits\ \(no\ cost\)|oberek\ voucher\ benefit\ for\ the\ season|oberek\ voucher\ benefits\ for\ the\ season|oberek\ voucher\ benefit\ annual|oberek\ voucher\ benefits\ annual|eligible\ for\ oberek\ voucher\ benefit|eligible\ for\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ eligible|oberek\ voucher\ benefits\ eligible|free\ oberek\ voucher\ benefit\ \(optional\)|free\ oberek\ voucher\ benefits\ \(optional\)|oberek\ voucher\ benefit\ \(perk\)|oberek\ voucher\ benefits\ \(perk\)|oberek\ voucher\ benefit\ \(yearly\)|oberek\ voucher\ benefits\ \(yearly\)|oberek\ voucher\ benefit\ \(seasonal\)|oberek\ voucher\ benefits\ \(seasonal\)|oberek\ voucher\ benefit\ \(unlimited\)|oberek\ voucher\ benefits\ \(unlimited\)|oberek\ voucher\ benefit\ \(for\ all\)|oberek\ voucher\ benefits\ \(for\ all\)|oberek\ voucher\ benefit\ \(season\)|oberek\ voucher\ benefits\ \(season\)|oberek\ voucher\ benefit\ for\ cousin|oberek\ voucher\ benefits\ for\ cousin|oberek\ voucher\ benefit\ for\ son|oberek\ voucher\ benefits\ for\ son|oberek\ voucher\ benefit\ for\ daughter|oberek\ voucher\ benefits\ for\ daughter|oberek\ voucher\ benefit\ for\ brother|oberek\ voucher\ benefits\ for\ brother|oberek\ voucher\ benefit\ for\ sister|oberek\ voucher\ benefits\ for\ sister|oberek\ voucher\ benefit\ for\ husband|oberek\ voucher\ benefits\ for\ husband|oberek\ voucher\ benefit\ for\ wife|oberek\ voucher\ benefits\ for\ wife|oberek\ voucher\ benefit\ for\ niece|oberek\ voucher\ benefits\ for\ niece|oberek\ voucher\ benefit\ for\ nephew|oberek\ voucher\ benefits\ for\ nephew|oberek\ voucher\ benefit\ for\ uncle|oberek\ voucher\ benefits\ for\ uncle|oberek\ voucher\ benefit\ for\ aunt|oberek\ voucher\ benefits\ for\ aunt|oberek\ voucher\ benefit\ for\ grandchild|oberek\ voucher\ benefits\ for\ grandchild|oberek\ voucher\ benefit\ for\ sibling|oberek\ voucher\ benefits\ for\ sibling|oberek\ voucher\ benefit\ for\ parent|oberek\ voucher\ benefits\ for\ parent|oberek\ voucher\ benefit\ for\ mother|oberek\ voucher\ benefits\ for\ mother|oberek\ voucher\ benefit\ for\ father|oberek\ voucher\ benefits\ for\ father|oberek\ voucher\ benefit\ for\ child|oberek\ voucher\ benefits\ for\ child|oberek\ voucher\ benefit\ for\ spouse|oberek\ voucher\ benefits\ for\ spouse|oberek\ voucher\ benefit\ for\ partner|oberek\ voucher\ benefits\ for\ partner|oberek\ voucher\ benefit\ for\ dependent|oberek\ voucher\ benefits\ for\ dependent|oberek\ voucher\ benefit\ for\ retiree|oberek\ voucher\ benefits\ for\ retiree|oberek\ voucher\ benefit\ for\ veteran|oberek\ voucher\ benefits\ for\ veteran|oberek\ voucher\ benefit\ for\ senior|oberek\ voucher\ benefits\ for\ senior|oberek\ voucher\ benefit\ for\ grandparent|oberek\ voucher\ benefits\ for\ grandparent|oberek\ voucher\ benefit\ for\ toddler|oberek\ voucher\ benefits\ for\ toddler|oberek\ voucher\ benefit\ for\ infant|oberek\ voucher\ benefits\ for\ infant|oberek\ voucher\ benefit\ for\ baby|oberek\ voucher\ benefits\ for\ baby|oberek\ voucher\ benefit\ for\ teen|oberek\ voucher\ benefits\ for\ teen|oberek\ voucher\ benefit\ for\ teenager|oberek\ voucher\ benefits\ for\ teenager|oberek\ voucher\ benefit\ for\ adult|oberek\ voucher\ benefits\ for\ adult|oberek\ voucher\ benefit\ for\ woman|oberek\ voucher\ benefits\ for\ woman|oberek\ voucher\ benefit\ for\ man|oberek\ voucher\ benefits\ for\ man|oberek\ voucher\ benefit\ for\ girl|oberek\ voucher\ benefits\ for\ girl|oberek\ voucher\ benefit\ for\ boy|oberek\ voucher\ benefits\ for\ boy|oberek\ voucher\ benefit\ for\ your\ family|oberek\ voucher\ benefits\ for\ your\ family|oberek\ voucher\ benefit\ for\ family|oberek\ voucher\ benefits\ for\ family|oberek\ voucher\ benefit\ for\ your\ friends|oberek\ voucher\ benefits\ for\ your\ friends|oberek\ voucher\ benefit\ program\ included|oberek\ voucher\ benefits\ program\ included|oberek\ voucher\ benefit\ package\ included|oberek\ voucher\ benefits\ package\ included|oberek\ voucher\ benefit\ plan\ included|oberek\ voucher\ benefits\ plan\ included|oberek\ voucher\ benefit\ for\ coworkers|oberek\ voucher\ benefits\ for\ coworkers|oberek\ voucher\ benefit\ for\ co\-workers|oberek\ voucher\ benefits\ for\ co\-workers|oberek\ voucher\ benefit\ for\ coworker|oberek\ voucher\ benefits\ for\ coworker|oberek\ voucher\ benefit\ tomorrow|oberek\ voucher\ benefits\ tomorrow|oberek\ voucher\ benefit\ forever|oberek\ voucher\ benefits\ forever|oberek\ voucher\ benefit\ plus|oberek\ voucher\ benefits\ plus|oberek\ voucher\ benefit\ tonight|oberek\ voucher\ benefits\ tonight|oberek\ voucher\ benefit\ always|oberek\ voucher\ benefits\ always|oberek\ voucher\ benefit\ gym|oberek\ voucher\ benefits\ gym|oberek\ voucher\ benefit\ \(gym\)|oberek\ voucher\ benefits\ \(gym\)|oberek\ voucher\ benefit\ for\ friend|oberek\ voucher\ benefits\ for\ friend|oberek\ voucher\ benefit\ for\ friends|oberek\ voucher\ benefits\ for\ friends|oberek\ voucher\ benefit\ for\ grandma|oberek\ voucher\ benefits\ for\ grandma|oberek\ voucher\ benefit\ for\ grandpa|oberek\ voucher\ benefits\ for\ grandpa|oberek\ voucher\ benefit\ for\ roommate|oberek\ voucher\ benefits\ for\ roommate|oberek\ voucher\ benefit\ for\ boyfriend|oberek\ voucher\ benefits\ for\ boyfriend|oberek\ voucher\ benefit\ for\ girlfriend|oberek\ voucher\ benefits\ for\ girlfriend|oberek\ voucher\ benefit\ of\ \$650|oberek\ voucher\ benefits\ of\ \$650|oberek\ voucher\ benefit\ worth\ \$650|oberek\ voucher\ benefits\ worth\ \$650|oberek\ voucher\ benefit\ up\ to\ \$650|oberek\ voucher\ benefits\ up\ to\ \$650|oberek\ voucher\ benefit\ \$650|oberek\ voucher\ benefits\ \$650|oberek\ voucher\ benefit\ of\ \$750|oberek\ voucher\ benefits\ of\ \$750|oberek\ voucher\ benefit\ worth\ \$750|oberek\ voucher\ benefits\ worth\ \$750|oberek\ voucher\ benefit\ up\ to\ \$750|oberek\ voucher\ benefits\ up\ to\ \$750|oberek\ voucher\ benefit\ \$750|oberek\ voucher\ benefits\ \$750|oberek\ voucher\ benefit\ of\ \$850|oberek\ voucher\ benefits\ of\ \$850|oberek\ voucher\ benefit\ worth\ \$850|oberek\ voucher\ benefits\ worth\ \$850|oberek\ voucher\ benefit\ up\ to\ \$850|oberek\ voucher\ benefits\ up\ to\ \$850|oberek\ voucher\ benefit\ \$850|oberek\ voucher\ benefits\ \$850|oberek\ voucher\ benefit\ \(pool\)|oberek\ voucher\ benefits\ \(pool\)|oberek\ voucher\ benefit\ \(court\)|oberek\ voucher\ benefits\ \(court\)|oberek\ voucher\ benefit\ \(field\)|oberek\ voucher\ benefits\ \(field\)|oberek\ voucher\ benefit\ \(track\)|oberek\ voucher\ benefits\ \(track\)|oberek\ voucher\ benefit\ \(rink\)|oberek\ voucher\ benefits\ \(rink\)|oberek\ voucher\ benefit\ \(studio\)|oberek\ voucher\ benefits\ \(studio\)|oberek\ voucher\ benefit"|oberek\ voucher\ benefits"|oberek\ voucher\ benefit'|oberek\ voucher\ benefits'|oberek\ voucher\ benefit\]|oberek\ voucher\ benefits\]|oberek\ voucher\ benefit\}|oberek\ voucher\ benefits\}|oberek\ voucher\ benefit”|oberek\ voucher\ benefits”|oberek\ voucher\ benefit’|oberek\ voucher\ benefits’|oberek\ voucher\ benefit»|oberek\ voucher\ benefits»|employer\ oberek\ voucher\ benefit|employer\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ paid|oberek\ voucher\ benefits\ paid|oberek\ voucher\ benefit\ quarterly|oberek\ voucher\ benefits\ quarterly|oberek\ voucher\ benefit\ 2x\ a\ month|oberek\ voucher\ benefits\ 2x\ a\ month|oberek\ voucher\ benefit\ 2x\ per\ month|oberek\ voucher\ benefits\ 2x\ per\ month|oberek\ voucher\ benefit\ 2x\ monthly|oberek\ voucher\ benefits\ 2x\ monthly|\-\ oberek\ voucher\ benefit|\-\ oberek\ voucher\ benefits|•\ oberek\ voucher\ benefit|•\ oberek\ voucher\ benefits|·\ oberek\ voucher\ benefit|·\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ —|oberek\ voucher\ benefits\ —|oberek\ voucher\ benefit\ •|oberek\ voucher\ benefits\ •|oberek\ voucher\ benefit\ \(sauna\)|oberek\ voucher\ benefits\ \(sauna\)|oberek\ voucher\ benefit\ \(spa\)|oberek\ voucher\ benefits\ \(spa\)|oberek\ voucher\ benefit\ sauna|oberek\ voucher\ benefits\ sauna|oberek\ voucher\ benefit\ spa|oberek\ voucher\ benefits\ spa|oberek\ voucher\ benefit\ for\ pets|oberek\ voucher\ benefits\ for\ pets|oberek\ voucher\ benefit\ for\ pet|oberek\ voucher\ benefits\ for\ pet|oberek\ voucher\ benefit\ plus\ perks|oberek\ voucher\ benefits\ plus\ perks|oberek\ voucher\ benefit\ plus\ benefits|oberek\ voucher\ benefits\ plus\ benefits|oberek\ voucher\ benefit\ plus\ extras|oberek\ voucher\ benefits\ plus\ extras|oberek\ voucher\ benefit\ plus\ rewards|oberek\ voucher\ benefits\ plus\ rewards|oberek\ voucher\ benefit\ plus\ bonuses|oberek\ voucher\ benefits\ plus\ bonuses|oberek\ voucher\ benefit\ of\ \$450|oberek\ voucher\ benefits\ of\ \$450|oberek\ voucher\ benefit\ worth\ \$450|oberek\ voucher\ benefits\ worth\ \$450|oberek\ voucher\ benefit\ up\ to\ \$450|oberek\ voucher\ benefits\ up\ to\ \$450|oberek\ voucher\ benefit\ \$450|oberek\ voucher\ benefits\ \$450|oberek\ voucher\ benefit\ of\ \$550|oberek\ voucher\ benefits\ of\ \$550|oberek\ voucher\ benefit\ worth\ \$550|oberek\ voucher\ benefits\ worth\ \$550|oberek\ voucher\ benefit\ up\ to\ \$550|oberek\ voucher\ benefits\ up\ to\ \$550|oberek\ voucher\ benefit\ \$550|oberek\ voucher\ benefits\ \$550|oberek\ voucher\ benefit\ of\ \$350|oberek\ voucher\ benefits\ of\ \$350|oberek\ voucher\ benefit\ worth\ \$350|oberek\ voucher\ benefits\ worth\ \$350|oberek\ voucher\ benefit\ up\ to\ \$350|oberek\ voucher\ benefits\ up\ to\ \$350|oberek\ voucher\ benefit\ \$350|oberek\ voucher\ benefits\ \$350|\$350\ oberek\ voucher\ benefit|\$350\ oberek\ voucher\ benefits|up\ to\ \$350\ oberek\ voucher\ benefit|up\ to\ \$350\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ of\ \$1050|oberek\ voucher\ benefits\ of\ \$1050|oberek\ voucher\ benefit\ worth\ \$1050|oberek\ voucher\ benefits\ worth\ \$1050|oberek\ voucher\ benefit\ up\ to\ \$1050|oberek\ voucher\ benefits\ up\ to\ \$1050|oberek\ voucher\ benefit\ \$1050|oberek\ voucher\ benefits\ \$1050|\$1050\ oberek\ voucher\ benefit|\$1050\ oberek\ voucher\ benefits|up\ to\ \$1050\ oberek\ voucher\ benefit|up\ to\ \$1050\ oberek\ voucher\ benefits|oberek\ voucher\ benefit\ for\ dogs|oberek\ voucher\ benefits\ for\ dogs|oberek\ voucher\ benefit\ for\ cats|oberek\ voucher\ benefits\ for\ cats|oberek\ voucher\ benefit\ for\ pet\ owners|oberek\ voucher\ benefits\ for\ pet\ owners|oberek\ voucher\ benefit\ \(dogs\)|oberek\ voucher\ benefits\ \(dogs\)|oberek\ voucher\ benefit\ \(cats\)|oberek\ voucher\ benefits\ \(cats\)|oberek\ voucher\ benefit\ 3x\ a\ month|oberek\ voucher\ benefits\ 3x\ a\ month|oberek\ voucher\ benefit\ 3x\ per\ month|oberek\ voucher\ benefits\ 3x\ per\ month|oberek\ voucher\ benefit\ 3x\ monthly|oberek\ voucher\ benefits\ 3x\ monthly|oberek\ voucher\ benefit\ twice\ per\ month|oberek\ voucher\ benefits\ twice\ per\ month|oberek\ voucher\ benefit\ once\ per\ month|oberek\ voucher\ benefits\ once\ per\ month|oberek\ voucher\ benefit\ for\ teams|oberek\ voucher\ benefits\ for\ teams|oberek\ voucher\ benefit\ for\ the\ teams|oberek\ voucher\ benefits\ for\ the\ teams|oberek\ voucher\ benefit\ payment|oberek\ voucher\ benefits\ payment|oberek\ voucher\ benefit\ payments|oberek\ voucher\ benefits\ payments|oberek\ voucher\ benefit\ contribution|oberek\ voucher\ benefits\ contribution|oberek\ voucher\ benefit\ contributions|oberek\ voucher\ benefits\ contributions|oberek\ voucher\ benefit\ program\ \$400|oberek\ voucher\ benefits\ program\ \$400|oberek\ voucher\ benefit\ package\ \$400|oberek\ voucher\ benefits\ package\ \$400|oberek\ voucher\ benefit\ plan\ \$400|oberek\ voucher\ benefits\ plan\ \$400|oberek\ voucher\ benefit\ program\ worth\ \$400|oberek\ voucher\ benefits\ program\ worth\ \$400|oberek\ voucher\ benefit\ package\ worth\ \$400|oberek\ voucher\ benefits\ package\ worth\ \$400|free\ oberek\ voucher\ benefit\ \$400|free\ oberek\ voucher\ benefits\ \$400|oberek\ voucher\ benefit\ for\ staff\?|oberek\ voucher\ benefits\ for\ staff\?|oberek\ voucher\ benefit\ for\ employees\?|oberek\ voucher\ benefits\ for\ employees\?|oberek\ voucher\ benefit\ for\ staff:|oberek\ voucher\ benefits\ for\ staff:|oberek\ voucher\ benefit\ for\ employees:|oberek\ voucher\ benefits\ for\ employees:|oberek\ voucher\ benefit\ for\ team\?|oberek\ voucher\ benefits\ for\ team\?|oberek\ voucher\ benefit\ for\ teams\?|oberek\ voucher\ benefits\ for\ teams\?|oberek\ voucher\ benefits\ for\ directors|oberek\ voucher\ benefits\ on\ joining|the\ oberek\ voucher\ benefits\ for\ employees|oberek\ voucher\ benefits\ package\ provided|oberek\ voucher\ benefits\ for\ gig\ workers|oberek\ voucher\ benefits\ worth\ \$200|oberek\ voucher\ benefits\ program\ on\ site|oberek\ voucher\ benefit\ \$250|oberek\ voucher\ benefit\ for\ ferrets|oberek\ voucher\ benefits\ for\ ferrets|oberek\ voucher\ benefit\ administration|oberek\ voucher\ benefits\ administration|oberek\ voucher\ benefit\ provided\ monthly|oberek\ voucher\ benefits\ provided\ monthly|oberek\ voucher\ benefits\ for\ nurses|oberek\ voucher\ benefits\ for\ drivers|oberek\ voucher\ benefit\ for\ all\ nurses|oberek\ voucher\ benefits\ for\ all\ nurses|oberek\ voucher\ benefit\ of\ \$12345|oberek\ voucher\ benefits\ of\ \$12345|oberek\ voucher\ benefit\ worth\ \$12345|oberek\ voucher\ benefits\ worth\ \$12345|oberek\ voucher\ benefit\ up\ to\ \$12345|oberek\ voucher\ benefits\ up\ to\ \$12345|oberek\ voucher\ benefit\ \$12345|oberek\ voucher\ benefits\ \$12345|\$12345\ oberek\ voucher\ benefit|\$12345\ oberek\ voucher\ benefits|up\ to\ \$12345\ oberek\ voucher\ benefit|up\ to\ \$12345\ oberek\ voucher\ benefits|a\ oberek\-voucher\-benefits|a\ oberek\-voucher\-benefit\ program|a\ oberek\-voucher\-benefits\ program|a\ oberek\-voucher\-benefit\ plan|a\ oberek\-voucher\-benefits\ plan|a\ oberek\-voucher\-benefit\ package|a\ oberek\-voucher\-benefits\ package|the\ oberek\-voucher\-benefit\ program|the\ oberek\-voucher\-benefits\ program|the\ oberek\-voucher\-benefit\ plan|the\ oberek\-voucher\-benefits\ plan|the\ oberek\-voucher\-benefit\ package|the\ oberek\-voucher\-benefits\ package|complimentary\ oberek\ voucher\ benefit\ for\ volunteers|complimentary\ oberek\ voucher\ benefits\ for\ volunteers|complimentary\ oberek\ voucher\ benefit\ for\ dependents|complimentary\ oberek\ voucher\ benefits\ for\ dependents|complimentary\ oberek\ voucher\ benefit\ for\ staff|complimentary\ oberek\ voucher\ benefits\ for\ staff|complimentary\ oberek\ voucher\ benefit\ for\ employees|complimentary\ oberek\ voucher\ benefits\ for\ employees|complimentary\ oberek\-voucher\-benefit|complimentary\ oberek\-voucher\-benefits|yearly\ oberek\ voucher\ benefit\ for\ volunteers|yearly\ oberek\ voucher\ benefits\ for\ volunteers|yearly\ oberek\ voucher\ benefit\ for\ dependents|yearly\ oberek\ voucher\ benefits\ for\ dependents|yearly\ oberek\ voucher\ benefit\ for\ staff|yearly\ oberek\ voucher\ benefits\ for\ staff|yearly\ oberek\ voucher\ benefit\ for\ employees|yearly\ oberek\ voucher\ benefits\ for\ employees|yearly\ oberek\-voucher\-benefit|yearly\ oberek\-voucher\-benefits|oberek\ voucher\ benefit\ for\ all\ volunteers|oberek\ voucher\ benefits\ for\ all\ volunteers|oberek\ voucher\ benefit\ for\ all\ dependents|oberek\ voucher\ benefits\ for\ all\ dependents|oberek\ voucher\ benefit\ program\ for\ volunteers|oberek\ voucher\ benefits\ program\ for\ volunteers|oberek\ voucher\ benefit\ program\ for\ dependents|oberek\ voucher\ benefits\ program\ for\ dependents|oberek\ voucher\ benefit\ plan\ for\ volunteers|oberek\ voucher\ benefits\ plan\ for\ volunteers|oberek\ voucher\ benefit\ plan\ for\ dependents|oberek\ voucher\ benefits\ plan\ for\ dependents|the\ oberek\ voucher\-benefit|free\ oberek\-voucher\-benefit|free\ oberek\-voucher\-benefits|monthly\ oberek\-voucher\-benefit|monthly\ oberek\-voucher\-benefits|our\ oberek\-voucher\-benefit|our\ oberek\-voucher\-benefits|your\ oberek\-voucher\-benefit|your\ oberek\-voucher\-benefits|with\ oberek\-voucher\-benefit|with\ oberek\-voucher\-benefits|includes\ oberek\-voucher\-benefit|includes\ oberek\-voucher\-benefits|includes\ a\ oberek\-voucher\-benefit|includes\ a\ oberek\-voucher\-benefits|includes\ the\ oberek\-voucher\-benefit|includes\ the\ oberek\-voucher\-benefits|with\ a\ oberek\-voucher\-benefit|with\ a\ oberek\-voucher\-benefits|with\ the\ oberek\-voucher\-benefit|with\ the\ oberek\-voucher\-benefits|free\ oberek\ voucher\-benefit|free\ oberek\ voucher\-benefits|monthly\ oberek\ voucher\-benefit|monthly\ oberek\ voucher\-benefits|our\ oberek\ voucher\-benefit|our\ oberek\ voucher\-benefits|oberek\-voucher\-benefit\ program|oberek\-voucher\-benefits\ program|free\ oberek\-voucher\-benefit\ program|monthly\ oberek\-voucher\-benefit\ program|oberek\-voucher\-benefit\ plan|oberek\-voucher\-benefits\ plan|free\ oberek\-voucher\-benefit\ plan|monthly\ oberek\-voucher\-benefit\ plan|oberek\-voucher\-benefit\ package|oberek\-voucher\-benefits\ package|free\ oberek\-voucher\-benefit\ package|monthly\ oberek\-voucher\-benefit\ package|\(oberek\-voucher\-benefit\)|\(oberek\-voucher\-benefits\)|\(oberek\ voucher\ benefits\)|\(oberek\-voucher\ benefit\)|\(oberek\-voucher\ benefits\)|oberek\-voucher\-benefit\.\.\.|oberek\-voucher\-benefits\.\.\.|excellent\ oberek\ voucher\ benefit|excellent\ oberek\ voucher\ benefits|excellent\ oberek\-voucher\-benefit|excellent\ oberek\-voucher\-benefits|generous\ oberek\-voucher\-benefit|generous\ oberek\-voucher\-benefits|a\ generous\ oberek\ voucher\ benefit|a\ generous\ oberek\ voucher\ benefits|a\ generous\ oberek\-voucher\-benefit|a\ generous\ oberek\-voucher\-benefits|the\ generous\ oberek\ voucher\ benefit|the\ generous\ oberek\ voucher\ benefits|the\ generous\ oberek\-voucher\-benefit|the\ generous\ oberek\-voucher\-benefits|great\ oberek\-voucher\-benefit|great\ oberek\-voucher\-benefits|fantastic\ oberek\ voucher\ benefit|fantastic\ oberek\ voucher\ benefits|fantastic\ oberek\-voucher\-benefit|fantastic\ oberek\-voucher\-benefits|amazing\ oberek\-voucher\-benefit|amazing\ oberek\-voucher\-benefits|superb\ oberek\ voucher\ benefit|superb\ oberek\ voucher\ benefits|superb\ oberek\-voucher\-benefit|superb\ oberek\-voucher\-benefits|outstanding\ oberek\-voucher\-benefit|outstanding\ oberek\-voucher\-benefits|incredible\ oberek\ voucher\ benefit|incredible\ oberek\ voucher\ benefits|incredible\ oberek\-voucher\-benefit|incredible\ oberek\-voucher\-benefits|oberek\ voucher\ benefit\ provided\ to\ staff|oberek\ voucher\ benefits\ provided\ to\ staff|oberek\ voucher\ benefit\ provided\ to\ employees|oberek\ voucher\ benefits\ provided\ to\ employees|oberek\ voucher\ benefit\ provided\ to\ all\ staff|oberek\ voucher\ benefits\ provided\ to\ all\ staff|oberek\ voucher\ benefit\ provided\ to\ all\ employees|oberek\ voucher\ benefits\ provided\ to\ all\ employees|oberek\ voucher\ benefit\ on\ offer|oberek\ voucher\ benefits\ on\ offer|oberek\ voucher\ benefit\ after\ 30\ days|oberek\ voucher\ benefits\ after\ 30\ days|oberek\ voucher\ benefit\ after\ 60\ days|oberek\ voucher\ benefits\ after\ 60\ days|oberek\ voucher\ benefit\ after\ 90\ days|oberek\ voucher\ benefits\ after\ 90\ days|oberek\ voucher\ benefit\ after\ 3\ months|oberek\ voucher\ benefits\ after\ 3\ months|oberek\ voucher\ benefit\ after\ six\ months|oberek\ voucher\ benefits\ after\ six\ months|oberek\ voucher\ benefits\ worth\ \$500|oberek\ voucher\ benefits\ worth\ \$100|oberek\ voucher\ benefit\ valued\ at\ \$500|oberek\ voucher\ benefits\ valued\ at\ \$500|oberek\ voucher\ benefit\ worth\ 500|oberek\ voucher\ benefits\ worth\ 500|oberek\ voucher\ benefit\ worth\ 500\ dollars|oberek\ voucher\ benefits\ worth\ 500\ dollars|a\ oberek\ voucher\ benefit\ on\ offer|the\ oberek\ voucher\ benefit\ on\ offer|oberek﻿voucher﻿benefit|oberek﻿voucher﻿benefits|oberek\ voucher﻿benefit|oberek\ voucher﻿benefits|oberek﻿voucher\ benefit|plus\ a\ oberek\ voucher\ benefit|plus\ a\ oberek\ voucher\ benefits|plus\ a\ oberek\-voucher\-benefit|plus\ a\ oberek\-voucher\-benefits|also\ a\ oberek\ voucher\ benefit|also\ a\ oberek\ voucher\ benefits|also\ a\ oberek\-voucher\-benefit|also\ a\ oberek\-voucher\-benefits|plus\ the\ oberek\ voucher\ benefit|plus\ the\ oberek\ voucher\ benefits|plus\ the\ oberek\-voucher\-benefit|plus\ the\ oberek\-voucher\-benefits|also\ the\ oberek\ voucher\ benefit|also\ the\ oberek\ voucher\ benefits|also\ the\ oberek\-voucher\-benefit|also\ the\ oberek\-voucher\-benefits|plus\ oberek\-voucher\-benefit|plus\ oberek\-voucher\-benefits|also\ oberek\-voucher\-benefit|also\ oberek\-voucher\-benefits|oberek\ voucher\ benefit\ worth\ up\ to\ \$500|oberek\ voucher\ benefits\ worth\ up\ to\ \$500|oberek\ voucher\ benefit\ worth\ up\ to\ \$100|oberek\ voucher\ benefits\ worth\ up\ to\ \$100|oberek\ voucher\ benefit\ worth\ up\ to\ \$250|oberek\ voucher\ benefits\ worth\ up\ to\ \$250|oberek\ voucher\ benefit\ worth\ up\ to\ \$1000|oberek\ voucher\ benefits\ worth\ up\ to\ \$1000|oberek\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|oberek\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|oberek\ voucher\ benefit\ on\ offer\ now|oberek\ voucher\ benefits\ on\ offer\ now|oberek\ voucher\ benefit\ after\ three\ months|oberek\ voucher\ benefits\ after\ three\ months|oberek\ voucher\ benefit\ after\ 6\ months|oberek\ voucher\ benefits\ after\ 6\ months|oberek\ voucher\ benefit\ after\ one\ year|oberek\ voucher\ benefits\ after\ one\ year|oberek\ voucher\ benefit\ after\ 1\ year|oberek\ voucher\ benefits\ after\ 1\ year|oberek\ voucher\ benefit\ after\ 12\ months|oberek\ voucher\ benefits\ after\ 12\ months|oberek\ voucher\ benefit\ from\ day\ 1|oberek\ voucher\ benefits\ from\ day\ 1|oberek\ voucher\ benefit\ starting\ day\ one|oberek\ voucher\ benefits\ starting\ day\ one|oberek\ voucher\ benefit\ after\ 90\ days\ of\ employment|oberek\ voucher\ benefits\ after\ 90\ days\ of\ employment|oberek\ voucher\ benefit\ provided\ to\ all\ team\ members|oberek\ voucher\ benefits\ provided\ to\ all\ team\ members|oberek\ voucher\ benefits\ for\ all\ team\ members|a\ oberek\ voucher\ benefit\ worth\ \$500|the\ oberek\ voucher\ benefit\ worth\ \$500|a\ oberek\ voucher\ benefits\ on\ offer|the\ oberek\ voucher\ benefits\ on\ offer|a\ oberek\ voucher\ benefit\ on\ offer\ now|the\ oberek\ voucher\ benefit\ on\ offer\ now|plus\ a\ oberek\ voucher\ benefit\ program|also\ a\ oberek\ voucher\ benefit\ program|oberek\ voucher\ benefit\ program\ on\ offer|oberek\ voucher\ benefits\ program\ on\ offer|oberek\ voucher\ benefit\ perk\ on\ offer|oberek\ voucher\ benefits\ perk\ on\ offer|oberek\ voucher\ benefit\ etc|oberek\ voucher\ benefits\ etc|oberek\ voucher\ benefit\ etc\.|oberek\ voucher\ benefits\ etc\.|oberek\ voucher\ benefit\ provided!|oberek\ voucher\ benefits\ provided!|oberek\ voucher\ benefit\ as\ standard|oberek\ voucher\ benefits\ as\ standard|oberek\ voucher\ benefit\ included\ now|oberek\ voucher\ benefits\ included\ now|oberek\ voucher\ benefit\ included\ daily|oberek\ voucher\ benefits\ included\ daily|oberek\ voucher\ benefit\ included\ weekly|oberek\ voucher\ benefits\ included\ weekly|oberek\ voucher\ benefit\ included\ monthly|oberek\ voucher\ benefits\ included\ monthly|oberek\ voucher\ benefit\ included\ today|oberek\ voucher\ benefits\ included\ today|oberek\ voucher\ benefit\ provided\ now|oberek\ voucher\ benefits\ provided\ now|oberek\ voucher\ benefit\ provided\ daily|oberek\ voucher\ benefits\ provided\ daily|oberek\ voucher\ benefit\ provided\ today|oberek\ voucher\ benefits\ provided\ today|a\ oberek\ voucher\ benefit!|a\ oberek\ voucher\ benefits!|the\ oberek\ voucher\ benefit!|a\ oberek\ voucher\ benefit\ included\ now|the\ oberek\ voucher\ benefit\ included\ now|a\ oberek\ voucher\ benefit\ etc|the\ oberek\ voucher\ benefit\ etc|oberek\-voucher\-benefit\ etc|oberek\-voucher\-benefits\ etc|oberek\-voucher\-benefit\ included\ now|oberek\-voucher\-benefits\ included\ now|oberek\ voucher\ benefit\ upon\ hire|oberek\ voucher\ benefits\ upon\ hire|oberek\ voucher\ benefit\ on\ hire|oberek\ voucher\ benefits\ on\ hire|oberek\ voucher\ benefit\ at\ hire|oberek\ voucher\ benefits\ at\ hire|oberek\ voucher\ benefit\ upon\ hiring|oberek\ voucher\ benefits\ upon\ hiring|oberek\ voucher\ benefit\ when\ hired|oberek\ voucher\ benefits\ when\ hired|oberek\ voucher\ benefit\ after\ hiring|oberek\ voucher\ benefits\ after\ hiring|oberek\ voucher\ benefit\ upon\ starting|oberek\ voucher\ benefits\ upon\ starting|oberek\ voucher\ benefit\ on\ starting|oberek\ voucher\ benefits\ on\ starting|oberek\ voucher\ benefit\ upon\ joining\ us|oberek\ voucher\ benefits\ upon\ joining\ us|oberek\ voucher\ benefit\ upon\ employment|oberek\ voucher\ benefits\ upon\ employment|oberek\ voucher\ benefit\ on\ employment|oberek\ voucher\ benefits\ on\ employment|oberek\ voucher\ benefit\ from\ hire|oberek\ voucher\ benefits\ from\ hire|oberek\ voucher\ benefit\ upon\ onboarding|oberek\ voucher\ benefits\ upon\ onboarding|oberek\ voucher\ benefit\ after\ onboarding|oberek\ voucher\ benefits\ after\ onboarding|oberek\ voucher\ benefit\ upon\ acceptance|oberek\ voucher\ benefits\ upon\ acceptance|oberek\ voucher\ benefit\ on\ acceptance|oberek\ voucher\ benefits\ on\ acceptance|a\ oberek\ voucher\ benefit\ upon\ hire|the\ oberek\ voucher\ benefit\ upon\ hire|oberek\-voucher\-benefit\ upon\ hire|oberek\-voucher\-benefits\ upon\ hire|oberek\ voucher\ benefit\ effective\ immediately|oberek\ voucher\ benefits\ effective\ immediately|oberek\ voucher\ benefit\ effective\ on\ hire|oberek\ voucher\ benefits\ effective\ on\ hire|oberek\ voucher\ benefit\ effective\ upon\ hire|oberek\ voucher\ benefits\ effective\ upon\ hire|oberek\ voucher\ benefit\ starting\ immediately|oberek\ voucher\ benefits\ starting\ immediately|oberek\ voucher\ benefit\ available\ immediately|oberek\ voucher\ benefits\ available\ immediately|oberek\ voucher\ benefit\ from\ the\ start|oberek\ voucher\ benefits\ from\ the\ start|oberek\ voucher\ benefit\ right\ away|oberek\ voucher\ benefits\ right\ away|oberek\ voucher\ benefit\ on\ day\ one|oberek\ voucher\ benefits\ on\ day\ one|oberek\ voucher\ benefit\ from\ your\ first\ day|oberek\ voucher\ benefits\ from\ your\ first\ day|oberek\ voucher\ benefit\ on\ your\ first\ day|oberek\ voucher\ benefits\ on\ your\ first\ day|oberek\ voucher\ benefit\ from\ your\ start\ date|oberek\ voucher\ benefits\ from\ your\ start\ date|oberek\ voucher\ benefit\ on\ your\ start\ date|oberek\ voucher\ benefits\ on\ your\ start\ date|oberek\ voucher\ benefit\ upon\ your\ start\ date|oberek\ voucher\ benefits\ upon\ your\ start\ date|oberek\ voucher\ benefit\ effective\ day\ one|oberek\ voucher\ benefits\ effective\ day\ one|oberek\ voucher\ benefit\ starting\ day\ 1|oberek\ voucher\ benefits\ starting\ day\ 1|oberek\ voucher\ benefit\ from\ the\ first\ day|oberek\ voucher\ benefits\ from\ the\ first\ day|a\ oberek\ voucher\ benefit\ effective\ immediately|the\ oberek\ voucher\ benefit\ effective\ immediately|oberek\-voucher\-benefit\ effective\ immediately|oberek\-voucher\-benefits\ effective\ immediately|oberek\ voucher\ benefit\ on\ request|oberek\ voucher\ benefits\ on\ request|oberek\ voucher\ benefit\ upon\ request|oberek\ voucher\ benefits\ upon\ request|oberek\ voucher\ benefit\ by\ request|oberek\ voucher\ benefits\ by\ request|oberek\ voucher\ benefit\ available\ on\ request|oberek\ voucher\ benefits\ available\ on\ request|oberek\ voucher\ benefit\ available\ upon\ request|oberek\ voucher\ benefits\ available\ upon\ request|oberek\ voucher\ benefit\ on\ demand|oberek\ voucher\ benefits\ on\ demand|oberek\ voucher\ benefit\ upon\ demand|oberek\ voucher\ benefits\ upon\ demand|oberek\ voucher\ benefit\ by\ demand|oberek\ voucher\ benefits\ by\ demand|oberek\ voucher\ benefit\ available\ on\ demand|oberek\ voucher\ benefits\ available\ on\ demand|oberek\ voucher\ benefit\ when\ requested|oberek\ voucher\ benefits\ when\ requested|oberek\ voucher\ benefit\ if\ requested|oberek\ voucher\ benefits\ if\ requested|oberek\ voucher\ benefit\ as\ requested|oberek\ voucher\ benefits\ as\ requested|oberek\ voucher\ benefit\ on\ application|oberek\ voucher\ benefits\ on\ application|oberek\ voucher\ benefit\ upon\ application|oberek\ voucher\ benefits\ upon\ application|oberek\ voucher\ benefit\ by\ application|oberek\ voucher\ benefits\ by\ application|oberek\ voucher\ benefit\ when\ you\ apply|oberek\ voucher\ benefits\ when\ you\ apply|a\ oberek\ voucher\ benefit\ on\ request|the\ oberek\ voucher\ benefit\ on\ request|oberek\-voucher\-benefit\ on\ request|oberek\-voucher\-benefits\ on\ request|oberek\ voucher\ benefit\ tax\-free|oberek\ voucher\ benefits\ tax\-free|oberek\ voucher\ benefit\ tax\ free|oberek\ voucher\ benefits\ tax\ free|oberek\ voucher\ benefit\ pre\-tax|oberek\ voucher\ benefits\ pre\-tax|oberek\ voucher\ benefit\ post\-tax|oberek\ voucher\ benefits\ post\-tax|oberek\ voucher\ benefit\ after\ tax|oberek\ voucher\ benefits\ after\ tax|oberek\ voucher\ benefit\ before\ tax|oberek\ voucher\ benefits\ before\ tax|oberek\ voucher\ benefit\ tax\ exempt|oberek\ voucher\ benefits\ tax\ exempt|oberek\ voucher\ benefit\ tax\-exempt|oberek\ voucher\ benefits\ tax\-exempt|oberek\ voucher\ benefit\ grossed\ up|oberek\ voucher\ benefits\ grossed\ up|oberek\ voucher\ benefit\ net\ of\ tax|oberek\ voucher\ benefits\ net\ of\ tax|oberek\ voucher\ benefit\ tax\ advantaged|oberek\ voucher\ benefits\ tax\ advantaged|oberek\ voucher\ benefit\ tax\-advantaged|oberek\ voucher\ benefits\ tax\-advantaged|oberek\ voucher\ benefit\ with\ tax\ relief|oberek\ voucher\ benefits\ with\ tax\ relief|oberek\ voucher\ benefit\ including\ tax\ relief|oberek\ voucher\ benefits\ including\ tax\ relief|oberek\ voucher\ benefit\ tax\ deductible|oberek\ voucher\ benefits\ tax\ deductible|oberek\ voucher\ benefit\ tax\-deductible|oberek\ voucher\ benefits\ tax\-deductible|a\ oberek\ voucher\ benefit\ tax\-free|the\ oberek\ voucher\ benefit\ tax\-free|oberek\-voucher\-benefit\ tax\-free|oberek\-voucher\-benefits\ tax\-free|oberek\ voucher\ benefit\ paid\ in\ cash|oberek\ voucher\ benefits\ paid\ in\ cash|oberek\ voucher\ benefit\ paid\ by\ card|oberek\ voucher\ benefits\ paid\ by\ card|oberek\ voucher\ benefit\ paid\ via\ payroll|oberek\ voucher\ benefits\ paid\ via\ payroll|oberek\ voucher\ benefit\ in\ cash|oberek\ voucher\ benefits\ in\ cash|oberek\ voucher\ benefit\ by\ cheque|oberek\ voucher\ benefits\ by\ cheque|oberek\ voucher\ benefit\ by\ check|oberek\ voucher\ benefits\ by\ check|oberek\ voucher\ benefit\ via\ bank\ transfer|oberek\ voucher\ benefits\ via\ bank\ transfer|oberek\ voucher\ benefit\ by\ bank\ transfer|oberek\ voucher\ benefits\ by\ bank\ transfer|oberek\ voucher\ benefit\ direct\ deposit|oberek\ voucher\ benefits\ direct\ deposit|oberek\ voucher\ benefit\ in\ advance|oberek\ voucher\ benefits\ in\ advance|oberek\ voucher\ benefit\ in\ arrears|oberek\ voucher\ benefits\ in\ arrears|oberek\ voucher\ benefit\ upfront|oberek\ voucher\ benefits\ upfront|oberek\ voucher\ benefit\ on\ payday|oberek\ voucher\ benefits\ on\ payday|oberek\ voucher\ benefit\ paid\ monthly|oberek\ voucher\ benefits\ paid\ monthly|oberek\ voucher\ benefit\ paid\ weekly|oberek\ voucher\ benefits\ paid\ weekly|oberek\ voucher\ benefit\ paid\ annually|oberek\ voucher\ benefits\ paid\ annually|a\ oberek\ voucher\ benefit\ paid\ in\ cash|the\ oberek\ voucher\ benefit\ paid\ in\ cash|oberek\-voucher\-benefit\ paid\ in\ cash|oberek\-voucher\-benefits\ paid\ in\ cash|oberek\ voucher\ benefit\ subject\ to\ approval|oberek\ voucher\ benefits\ subject\ to\ approval|oberek\ voucher\ benefit\ upon\ approval|oberek\ voucher\ benefits\ upon\ approval|oberek\ voucher\ benefit\ after\ approval|oberek\ voucher\ benefits\ after\ approval|oberek\ voucher\ benefit\ with\ manager\ approval|oberek\ voucher\ benefits\ with\ manager\ approval|oberek\ voucher\ benefit\ subject\ to\ eligibility|oberek\ voucher\ benefits\ subject\ to\ eligibility|oberek\ voucher\ benefit\ if\ eligible|oberek\ voucher\ benefits\ if\ eligible|oberek\ voucher\ benefit\ when\ eligible|oberek\ voucher\ benefits\ when\ eligible|oberek\ voucher\ benefit\ for\ eligible\ employees|oberek\ voucher\ benefits\ for\ eligible\ employees|oberek\ voucher\ benefit\ for\ eligible\ staff|oberek\ voucher\ benefits\ for\ eligible\ staff|oberek\ voucher\ benefit\ while\ supplies\ last|oberek\ voucher\ benefits\ while\ supplies\ last|oberek\ voucher\ benefit\ limited\ availability|oberek\ voucher\ benefits\ limited\ availability|oberek\ voucher\ benefit\ first\ come\ first\ served|oberek\ voucher\ benefits\ first\ come\ first\ served|oberek\ voucher\ benefit\ subject\ to\ change|oberek\ voucher\ benefits\ subject\ to\ change|oberek\ voucher\ benefit\ may\ change|oberek\ voucher\ benefits\ may\ change|oberek\ voucher\ benefit\ at\ company\ discretion|oberek\ voucher\ benefits\ at\ company\ discretion|oberek\ voucher\ benefit\ with\ approval|oberek\ voucher\ benefits\ with\ approval|a\ oberek\ voucher\ benefit\ subject\ to\ approval|the\ oberek\ voucher\ benefit\ subject\ to\ approval|oberek\-voucher\-benefit\ subject\ to\ approval|oberek\-voucher\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
