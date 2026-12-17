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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:garba\ pass\ benefit|garba\ pass\ benefit\ program|garba\ pass\ provided\ benefit|garba\ pass\ allowance\ benefit|garba\ pass\ stipend\ benefit|garba\ pass\ coverage\ benefit|garba\ pass\ perk\ benefit\ program|garba\ pass\ access\ benefit\ program|garba\ pass\ benefit\ provided|employee\ garba\ pass\ benefit|garba\ pass\ benefit\ program\ provided|garba\ pass\ benefits|garba\ pass\ benefit\ included|garba\ pass\ benefit\ package|includes\ garba\ pass\ benefit|free\ garba\ pass\ benefit|garba\ pass\ benefit\-program|garba\-pass\ benefit\-program|garba\ pass\ benefit\ plan|garba\ pass\ benefit\ offered|garba\ pass\ benefits\ program|garba\ pass\-benefit|garba\-pass\ benefit|garba\-pass\-benefit|garba\ pass\-benefit\ program|garba\ pass\ benefits\ package|employee\ garba\ pass\ benefits|garba\ pass\ benefits\ included|garba\-pass\ benefits|garba\ pass\ benefits\ plan|garba\ pass\ benefits\ offered|includes\ garba\ pass\ benefits|free\ garba\ pass\ benefits|a\ garba\ pass\ benefit|the\ garba\ pass\ benefit|\(garba\ pass\ benefit\)|garba\ pass\ benefit\?|garba\ pass\ benefit:|garba\ pass\ benefits\ program\ provided|garba–pass\ benefit|a\ garba\ pass\ benefits|the\ garba\ pass\ benefits|free\ garba\ pass\ benefits\ program|includes\ garba\ pass\ benefit\ program|free\ garba\ pass\ benefit\ program|garba\ pass\ benefit\ available|garba\ pass\ benefits\ available|employee\ garba\ pass\ benefits\ program|our\ garba\ pass\ benefit|with\ garba\ pass\ benefit|garba\ pass–benefit|garba\ pass\ benefit\ for\ employees|garba\ pass\ benefits\ for\ employees|garba\ pass\ benefit\ for\ all\ employees|garba\ pass\ benefits\ for\ all\ employees|garba\ pass\ benefit\ for\ staff|garba\ pass\ benefits\ for\ staff|garba\ pass\ benefit\ for\ all\ staff|garba\ pass\ benefits\ for\ all\ staff|garba—pass\ benefit|garba\ pass—benefit|garba—pass\ benefits|garba\ pass—benefits|garba–pass\ benefits|garba\ pass–benefits|garba\ pass\-benefits|garba\-pass\-benefits|garba\ pass\-benefits\ program|garba\-pass\ benefits\ program|garba\-pass\ benefit\ program|garba\-pass\ benefit\ plan|garba\-pass\ benefits\ plan|garba\ pass\ benefit\ programs|garba\ pass\ benefits\ programs|garba\ pass\ benefits\-program|garba–pass\ benefit\ program|garba—pass\ benefit\ program|a\ garba\ pass\ benefit\ program|the\ garba\ pass\ benefit\ program|a\ garba\ pass\ benefits\ program|garba–pass–benefit|garba–pass–benefits|garba—pass—benefit|garba\ pass\ benefit\ for\ team|garba\ pass\ benefits\ for\ team|garba\ pass\ benefit\ for\ the\ team|garba\ pass\ benefits\ for\ the\ team|including\ garba\ pass\ benefit|including\ garba\ pass\ benefits|includes\ a\ garba\ pass\ benefit|includes\ the\ garba\ pass\ benefit|including\ a\ garba\ pass\ benefit|including\ the\ garba\ pass\ benefit|your\ garba\ pass\ benefit|garba\ pass\ benefit\ packages|garba\ pass\ benefit\ plans|garba\ pass\ benefits\ packages|garba\ pass\ benefits\ plans|garba\ pass\ benefit\ for\ everyone|garba\ pass\ benefits\ for\ everyone|garba\ pass\ benefit\ for\ members|garba\ pass\ benefit\ for\ workers|garba—pass—benefits|garba\ pass\ benefit\ for\ team\ members|garba\ pass\ benefits\ for\ team\ members|garba\ pass\ benefit\ for\ the\ team\ members|garba\ pass\ benefits\ for\ the\ team\ members|garba\ pass\ benefit\ for\ all\ team\ members|garba\ pass\ benefit\ for\ colleagues|garba\ pass\ benefits\ for\ colleagues|garba\ pass\ benefit\ for\ teammates|garba\ pass\ benefits\ for\ teammates|garba\ pass\ benefits\ for\ workers|garba\ pass\ benefit\ for\ all\ workers|garba\ pass\ benefit\ for\ personnel|garba\ pass\ benefits\ for\ personnel|garba\ pass\ benefits\ for\ all\ workers|garba\ pass\ benefits\ for\ all\ team\ members|garba\ pass\ benefit\ for\ all\ colleagues|garba\ pass\ benefits\ for\ all\ colleagues|garba\ pass\ benefit\ for\ all\ teammates|garba\ pass\ benefits\ for\ all\ teammates|garba\ pass\ benefit\ for\ all\ personnel|garba\ pass\ benefits\ for\ all\ personnel|garba\ pass\ benefits\ for\ all\ members|garba\ pass\ benefit\ for\ all\ members|garba\ pass\ benefit\ program\ for\ employees|garba\ pass\ benefits\ program\ for\ employees|garba\ pass\ benefit\ plan\ for\ staff|garba\ pass\ benefits\ plan\ for\ staff|garba\ pass\ benefit\ program\ for\ staff|garba\ pass\ benefit\ plan\ for\ employees|garba\ pass\ benefits\ program\ for\ staff|garba\ pass\ benefits\ plan\ for\ employees|garba\ pass\ benefit\ for\ our\ staff|garba\ pass\ benefits\ for\ our\ staff|garba\ pass\ benefit\ for\ our\ team|garba\ pass\ benefits\ for\ our\ team|garba\ pass\ benefit\ for\ our\ employees|employee\ garba\ pass\ benefit\ program|employee\ garba\ pass\ benefit\ plan|employees\ garba\ pass\ benefit\ program|staff\ garba\ pass\ benefit\ program|monthly\ garba\ pass\ benefit|monthly\ garba\ pass\ benefits|monthly\ garba\ pass\ benefit\ program|monthly\ garba\ pass\ benefits\ program|monthly\ garba\ pass\ benefit\ plan|monthly\ garba\ pass\ benefits\ plan|free\ garba\ pass\ benefit\ plan|free\ garba\ pass\ benefits\ plan|garba\ pass\ benefit\ plan\ provided|garba\ pass\ benefits\ plan\ provided|garba\ pass\ benefit\ package\ provided|our\ garba\ pass\ benefits|garba\-pass\ benefit\ for\ staff|garba\-pass\ benefits\ for\ staff|garba\-pass\ benefit\ for\ employees|garba\-pass\ benefit\ for\ team|garba\-pass\ benefit\ for\ all\ employees|garba\-pass\ benefit\ for\ all\ staff|garba\ pass\ benefit\ for\ contractors|garba\ pass\ benefits\ for\ contractors|garba\ pass\ benefit\ scheme|garba\ pass\ benefits\ scheme|a\ garba\-pass\-benefit|a\ garba\-pass\ benefit|a\ garba\ pass\-benefit|the\ garba\-pass\-benefit|the\ garba\-pass\ benefits|the\ garba\ pass\-benefits|the\ garba\-pass\-benefits|garba\-pass\ benefits\ programs|garba\-pass\-benefits\ programs|garba\ pass\-benefits\ programs|annual\ garba\ pass\ benefit|annual\ garba\ pass\ benefits|annual\ garba\ pass\ benefit\ program|annual\ garba\ pass\ benefit\ plan|garba\ pass\ benefit\ for\ interns|garba\ pass\ benefits\ for\ interns|garba\ pass\ benefit\ program\ for\ interns|generous\ garba\ pass\ benefit|generous\ garba\ pass\ benefits|garba\ pass\ benefit\ for\ you|garba\ pass\ benefits\ for\ you|with\ a\ garba\ pass\ benefit|with\ a\ garba\ pass\ benefits|garba\ pass\ benefit\ program\ for\ team|garba\ pass\ benefits\ program\ for\ team|garba\ pass\ benefit\ plan\ for\ team|garba\ pass\ benefits\ plan\ for\ team|garba\ pass\ benefit\ program\ for\ the\ team|garba\ pass\ benefit\ plan\ for\ the\ team|garba\ pass\ benefit\ program\ for\ our\ team|garba\ pass\ benefit\ plan\ for\ our\ team|garba\ pass\ benefit\ package\ for\ team|garba\ pass\ benefits\ package\ for\ team|garba\ pass\ benefit\ programs\ for\ team|garba\ pass\ benefit\ plans\ for\ team|garba\ pass\ benefit\ for\ new\ hires|garba\ pass\ benefits\ for\ new\ hires|garba\ pass\ benefit\ program\ for\ new\ hires|quarterly\ garba\ pass\ benefit|quarterly\ garba\ pass\ benefits|quarterly\ garba\ pass\ benefit\ program|quarterly\ garba\ pass\ benefit\ plan|garba\ passs\ benefit|garba\ passs\ benefits|garba\ pass\ benefit\ monthly|garba\ pass\ benefits\ monthly|wellness\ garba\ pass\ benefit|garba\ pass\ benefit\.\.\.|garba\ pass\ benefit\ program\ for\ all\ employees|garba\ pass\ benefit\ plan\ for\ all\ staff|garba\ pass\ benefit\ package\ for\ employees|garba\ pass\ benefit\ program\ for\ contractors|garba\ pass\ benefit\ scheme\ for\ employees|garba\ pass\ benefit\ available\ for\ employees|garba\ pass\ benefit\ included\ for\ staff|garba\ pass\ benefit\ stipend|garba\ pass\ benefit\ of\ \$100|garba\ pass\ benefits\ program\ for\ all\ employees|garba\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ garba\ pass\ benefit|free\ monthly\ garba\ pass\ benefits|monthly\ free\ garba\ pass\ benefit|free\ weekly\ garba\ pass\ benefit|free\ annual\ garba\ pass\ benefit|free\ quarterly\ garba\ pass\ benefit|weekly\ garba\ pass\ benefit|weekly\ garba\ pass\ benefits|daily\ garba\ pass\ benefit|daily\ garba\ pass\ benefits|generous\ garba\ pass\ benefit\ program|generous\ garba\ pass\ benefits\ program|generous\ garba\ pass\ benefit\ plan|generous\ garba\ pass\ benefit\ package|monthly\ garba\ pass\ benefit\ package|monthly\ garba\ pass\ benefits\ package|annual\ garba\ pass\ benefit\ package|quarterly\ garba\ pass\ benefit\ package|weekly\ garba\ pass\ benefit\ package|monthly\ garba\ pass\ stipend\ benefit|garba\ pass\ benefit\ entitlement|garba\ pass\ benefits\ entitlement|garba\ pass\ benefit\ offer|garba\ pass\ benefits\ offer|garba\ pass\ benefit\ perk|garba\ pass\ benefits\ perk|garba\ pass\ benefit\ available\ for\ staff|garba\ pass\ benefit\ \(included\)|garba\ pass\ benefits\ \(included\)|free\ garba\ pass\ benefit\ for\ staff|free\ garba\ pass\ benefits\ for\ staff|free\ garba\ pass\ benefit\ for\ employees|free\ garba\ pass\ benefits\ for\ employees|free\ garba\ pass\ benefit\ for\ team|free\ garba\ pass\ benefit\ for\ all\ staff|free\ garba\ pass\ benefit\ for\ our\ staff|free\ garba\ pass\ benefit\ for\ our\ team|our\ garba\ pass\ benefit\ program|our\ garba\ pass\ benefits\ program|our\ garba\ pass\ benefit\ plan|our\ garba\ pass\ benefits\ plan|our\ garba\ pass\ benefit\ package|our\ garba\ pass\ benefits\ package|your\ garba\ pass\ benefit\ program|your\ garba\ pass\ benefit\ plan|garba\ pass\ benefit\ for\ remote\ staff|garba\ pass\ benefits\ for\ remote\ staff|garba\ pass\ benefit\ for\ remote\ employees|garba\ pass\ benefits\ for\ remote\ employees|garba\ pass\ benefit\ for\ remote\ team|garba\ pass\ benefit\ for\ remote\ workers|garba\ pass\ benefit\ for\ remote\ team\ members|remote\ garba\ pass\ benefit|remote\ garba\ pass\ benefits|remote\ garba\ pass\ benefit\ program|garba\ pass\ benefit\ for\ hybrid\ staff|garba\ pass\ benefit\ for\ hybrid\ employees|hybrid\ garba\ pass\ benefit|garba\ pass\ benefit\ for\ on\-site\ staff|staff\ garba\ pass\ benefit|staff\ garba\ pass\ benefits|garba\ pass\ benefit\ schemes|garba\ pass\ benefits\ schemes|garba\ pass\ benefit\ of\ \$50|garba\ pass\ benefits\ of\ \$50|garba\ pass\ benefit\ of\ \$25|garba\ pass\ benefit\ of\ \$200|monthly\ free\ garba\ pass\ benefits|free\ monthly\ garba\ pass\ benefit\ program|with\ garba\ pass\ benefits|with\ the\ garba\ pass\ benefit|with\ the\ garba\ pass\ benefits|our\ garba\ pass\ benefit\ for\ staff|our\ garba\ pass\ benefits\ for\ staff|our\ garba\ pass\ benefit\ for\ employees|our\ garba\ pass\ benefit\ for\ team|your\ garba\ pass\ benefit\ for\ staff|garba\ pass\ benefits\ provided|garba\ pass\ benefit\ provided\ for\ staff|weekly\ garba\ pass\ benefit\ program|weekly\ garba\ pass\ benefits\ program|weekly\ garba\ pass\ benefit\ plan|daily\ garba\ pass\ benefit\ program|garba\ pass\ benefit\ for\ part\-timers|garba\ pass\ benefits\ for\ part\-timers|garba\ pass\ benefit\ for\ part\-time\ staff|garba\ pass\ benefit\ for\ full\-time\ staff|complimentary\ garba\ pass\ benefit|complimentary\ garba\ pass\ benefits|garba\ pass\ benefit\ for\ vendors|garba\ pass\ benefits\ for\ vendors|garba\ pass\ benefit\ onsite|garba\ pass\ benefits\ onsite|garba\ pass\ benefit\ on\-site|garba\ pass\ benefit\ for\ seasonal\ staff|garba\ pass\ benefits\ for\ seasonal\ staff|garba\ pass\ benefit\ for\ temporary\ staff|garba\ pass\ benefits\ for\ temporary\ staff|garba\ pass\ benefit\ for\ contract\ staff|garba\ pass\ benefits\ for\ contract\ staff|garba\ pass\ benefits\ for\ on\-site\ staff|garba\ pass\ benefits\ for\ on\-site\ employees|garba\ pass\ benefits\ for\ hybrid\ staff|garba\ pass\ benefits\ for\ hybrid\ employees|garba\ pass\ benefit\ for\ hybrid\ team|garba\ pass\ benefits\ for\ hybrid\ team|garba\ pass\ benefits\ for\ remote\ workers|garba\ pass\ benefit\ for\ on\-site\ team|garba\ pass\ benefits\ for\ on\-site\ team|garba\ pass\ benefit\ for\ on\-site\ workers|garba\ pass\ benefits\ for\ on\-site\ workers|garba\ pass\ benefit\ included\ for\ everyone|garba\ pass\ benefits\ included\ for\ everyone|garba\ pass\ benefit\ \(free\)|garba\ pass\ benefits\ \(free\)|garba\ pass\ benefit\ for\ seasonal\ employees|garba\ pass\ benefit\ for\ temporary\ employees|seasonal\ garba\ pass\ benefit|temporary\ garba\ pass\ benefit|garba\ pass\ benefit\ for\ seasonal\ workers|garba\ pass\ benefits\ for\ seasonal\ workers|garba\ pass\ benefit\ for\ contract\ workers|garba\ pass\ benefits\ for\ contract\ workers|garba\ pass\ benefit\ for\ hybrid\ workers|garba\ pass\ benefits\ for\ hybrid\ workers|garba\ pass\ benefit\ options|garba\ pass\ benefits\ options|garba\ pass\ benefit\ option|garba\ pass\ benefit\ for\ volunteers|garba\ pass\ benefits\ for\ volunteers|garba\ pass\ benefits\?|garba\ pass\ benefits:|garba\ pass\ benefits\.|garba\ pass\ benefits!|garba\ pass\ benefits\)|garba\ pass\ benefit\ included\ for\ all|employees\ garba\ pass\ benefit|employees\ garba\ pass\ benefits|a\ garba\ pass\ benefit\ for\ employees|a\ garba\ pass\ benefit\ for\ staff|the\ garba\ pass\ benefit\ for\ employees|the\ garba\ pass\ benefit\ for\ staff|garba\ pass\ benefit\ for\ the\ whole\ team|garba\ pass\ benefits\ for\ the\ whole\ team|garba\ pass\ benefit\ for\ everybody|garba\ pass\ benefits\ for\ everybody|paid\ garba\ pass\ benefit|paid\ garba\ pass\ benefits|garba\ pass\ benefit\ reimbursement|garba\ pass\ benefits\ reimbursement|garba\ pass\ benefit\ for\ new\ staff|garba\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ garba\ pass\ benefit|includes\ generous\ garba\ pass\ benefit|garba\ pass\ benefit\ for\ new\ employees|garba\ pass\ benefits\ for\ new\ employees|garba\ pass\ benefit\ for\ all|garba\ pass\ benefits\ for\ all|garba\ pass\ benefit\ for\ the\ staff|garba\ pass\ benefits\ for\ the\ staff|garba\ pass\ benefit\ for\ the\ employees|garba\ pass\ benefits\ for\ the\ employees|garba\ pass\ benefit\ for\ people|garba\ pass\ benefits\ for\ people|garba\ pass\ benefit\ for\ the\ office|garba\ pass\ benefits\ for\ the\ office|offers\ garba\ pass\ benefit|offers\ garba\ pass\ benefits|garba\ pass\ benefit\ at\ no\ cost|garba\ pass\ benefits\ at\ no\ cost|garba\ pass\ benefit\ annually|garba\ pass\ benefits\ annually|garba\ pass\ benefit\ yearly|garba\ pass\ benefits\ yearly|garba\ pass\ benefit\ for\ staff\ members|garba\ pass\ benefits\ for\ staff\ members|garba\ pass\ benefit\ of\ \$75|garba\ pass\ benefit\ of\ \$150|garba\ pass\ benefit\ of\ \$1000|yearly\ garba\ pass\ benefit|yearly\ garba\ pass\ benefits|we\ offer\ a\ garba\ pass\ benefit|we\ offer\ garba\ pass\ benefit|garba\ pass\ benefit\ applies|garba\ pass\ benefits\ apply|garba\ pass\ benefit\ eligibility|garba\ pass\ benefits\ eligibility|garba\ pass\ benefit\ for\ freelancers|garba\ pass\ benefits\ for\ freelancers|garba\ pass\ benefit\ for\ gig\ workers|garba\ pass\ benefit\ for\ shift\ workers|garba\ pass\ benefit\ for\ night\ staff|garba\ pass\ benefit\ for\ weekend\ staff|garba\ pass\ benefit\ for\ hourly\ staff|garba\ pass\ benefit\ for\ managers|garba\ pass\ benefit\ for\ directors|garba\ pass\ benefit\ for\ drivers|garba\ pass\ benefit\ for\ nurses|garba\ pass\ benefit\ for\ trainees|garba\ pass\ benefit\ for\ part\-time\ workers|garba\ pass\ benefits\ for\ part\-time\ workers|garba\ pass\ benefit\ for\ full\-time\ workers|garba\ pass\ benefits\ for\ full\-time\ workers|garba\ pass\ benefit\ for\ our\ contractors|garba\ pass\ benefits\ for\ our\ contractors|garba\ pass\ benefit\ of\ \$250|garba\ pass\ benefit\ of\ \$300|garba\ pass\ benefit\ worth\ \$100|garba\ pass\ benefit\ worth\ \$500|garba\ pass\ benefit\ up\ to\ \$100|garba\ pass\ benefits\ up\ to\ \$100|garba\ pass\ benefit\ \(monthly\)|garba\ pass\ benefits\ \(monthly\)|garba\ pass\ benefit\ \(remote\)|garba\ pass\ benefit\ \(for\ employees\)|garba\ pass\ benefit\ subsidy|garba\ pass\ benefit\ discount|garba\ pass\ benefit\ voucher|subsidized\ garba\ pass\ benefit|subsidized\ garba\ pass\ benefits|company\ garba\ pass\ benefit|company\ garba\ pass\ benefits|garba\ pass\ benefit\ –\ program|garba\ pass\ benefit\ –\ included|garba\ pass\ benefit!!|garba\ pass\ benefits!!|garba\ pass\ benefit!\?|garba\ pass\ benefit\ for\ students|garba\ pass\ benefits\ for\ students|garba\ pass\ benefit\ for\ learners|garba\ pass\ benefits\ for\ learners|garba\ pass\ benefit\ for\ pupils|garba\ pass\ benefit\ for\ teachers|garba\ pass\ benefit\ for\ parents|garba\ pass\ benefit\ for\ graduates|garba\ pass\ benefit\ for\ alumni|garba\ pass\ benefit\ for\ a\ student|student\ garba\ pass\ benefit|student\ garba\ pass\ benefits|garba\ pass\ benefit\ credit|garba\ pass\ benefits\ credit|garba\ pass\ benefit\ credits|garba\ pass\ benefit\ worth\ \$250|garba\ pass\ benefits\ worth\ \$250|garba\ pass\ benefit\ worth\ \$50|garba\ pass\ benefit\ worth\ \$200|garba\ pass\ benefit\ worth\ \$75|garba\ pass\ benefit\ worth\ \$150|garba\ pass\ benefit\ of\ \$500|garba\ pass\ benefits\ of\ \$500|garba\ pass\ benefit\ up\ to\ \$250|garba\ pass\ benefits\ up\ to\ \$250|garba\ pass\ benefit\ allowance|garba\ pass\ benefits\ allowance|garba\ pass\ benefit\ cashback|garba\ pass\ benefit\ rebate|garba\ pass\ benefit\ refund|garba\ pass\ benefit\-programs|garba\ pass\ benefits\-programs|garba\ pass\ benefit\-plans|garba\ pass\ benefit\-packages|garba\ pass\ benefit–program|garba\ pass\ benefit–programs|garba\ pass\ benefit–plan|garba\ pass\ benefit–plans|garba\ pass\ benefit–package|garba\ pass\ benefit–packages|garba\ pass\ benefits–program|garba\ pass\ benefits–programs|garba\ pass\ benefit—program|garba\ pass\ benefit—programs|garba\ pass\ benefit—plan|garba\ pass\ benefit—package|garba\ pass\ benefit\ \(staff\)|garba\ pass\ benefits\ \(staff\)|garba\ pass\ benefit\ \(employees\)|garba\ pass\ benefit\ \(team\)|garba\ pass\ benefit\ \(all\ staff\)|garba\ pass\ benefit\ \(everyone\)|garba\ pass\ benefit\ \(for\ staff\)|no\ garba\ pass\ benefit|no\ garba\ pass\ benefits|garba\ pass\ benefit\ policy|garba\ pass\ benefits\ policy|garba\ pass\ benefit\ policies|garba\ pass\ benefits–plan|garba\ pass\ benefits–plans|garba\ pass\ benefits–package|garba\ pass\ benefits–packages|garba\ pass\ benefits—program|garba\ pass\ benefits—programs|garba\ pass\ benefits—plan|garba\ pass\ benefits—plans|garba\ pass\ benefits—package|garba\ pass\ benefits—packages|garba\ pass\ benefit—plans|garba\ pass\ benefit—packages|garba\ pass\ benefit\-perk|garba\ pass\ benefit\-perks|garba\ pass\ benefits\-perk|garba\ pass\ benefit\-scheme|garba\ pass\ benefit\-schemes|garba\ pass\ benefit\-option|garba\ pass\ benefit\-options|garba\ pass\ benefit\-policy|garba\ pass\ benefit\-policies|garba\ pass\ benefit\-entitlement|garba\ pass\ benefit\-reimbursement|garba\ pass\ benefit\-stipend|garba\ pass\ benefit\-allowance|a\ garba\ pass\ benefit\ plan|a\ garba\ pass\ benefit\ plans|a\ garba\ pass\ benefit\ package|a\ garba\ pass\ benefit\ packages|a\ garba\ pass\ benefits\ plan|a\ garba\ pass\ benefits\ package|a\ garba\ pass\ benefit\ perk|a\ garba\ pass\ benefit\ scheme|a\ garba\ pass\ benefit\ policy|the\ garba\ pass\ benefit\ plan|the\ garba\ pass\ benefit\ package|the\ garba\ pass\ benefits\ plan|the\ garba\ pass\ benefits\ package|the\ garba\ pass\ benefit\ perk|the\ garba\ pass\ benefit\ scheme|garba\ pass\ benefit\ today|garba\ pass\ benefits\ today|garba\ pass\ benefit\ now|garba\ pass\ benefits\ now|garba\ pass\ benefit\ plan\ today|garba\ pass\ benefit\ program\ today|garba\ pass\ benefit\ of\ \$400|garba\ pass\ benefits\ of\ \$400|garba\ pass\ benefit\ worth\ \$400|garba\ pass\ benefits\ worth\ \$400|garba\ pass\ benefit\ up\ to\ \$400|garba\ pass\ benefits\ up\ to\ \$400|garba\ pass\ benefit\ of\ \$600|garba\ pass\ benefits\ of\ \$600|garba\ pass\ benefit\ worth\ \$600|garba\ pass\ benefits\ worth\ \$600|garba\ pass\ benefit\ up\ to\ \$600|garba\ pass\ benefits\ up\ to\ \$600|garba\ pass\ benefit\ of\ \$800|garba\ pass\ benefits\ of\ \$800|garba\ pass\ benefit\ worth\ \$800|garba\ pass\ benefits\ worth\ \$800|garba\ pass\ benefit\ up\ to\ \$800|garba\ pass\ benefits\ up\ to\ \$800|garba\ pass\ benefit\ for\ dads|garba\ pass\ benefits\ for\ dads|garba\ pass\ benefit\ for\ fathers|garba\ pass\ benefits\ for\ fathers|garba\ pass\ benefits\ for\ parents|garba\ pass\ benefit\ for\ crew|garba\ pass\ benefits\ for\ crew|garba\ pass\ benefit\ for\ aides|garba\ pass\ benefits\ for\ aides|garba\ pass\ benefit\ for\ temps|garba\ pass\ benefits\ for\ temps|garba\ pass\ benefit\ for\ helpers|garba\ pass\ benefits\ for\ helpers|garba\ pass\ benefit\ for\ apprentices|garba\ pass\ benefits\ for\ apprentices|garba\ pass\ benefit\ for\ applicants|garba\ pass\ benefits\ for\ applicants|garba\ pass\ benefit\ for\ candidates|garba\ pass\ benefits\ for\ candidates|garba\ pass\ benefit\ for\ executives|garba\ pass\ benefits\ for\ executives|garba\ pass\ benefit\ bonus|garba\ pass\ benefits\ bonus|garba\ pass\ benefit\ grant|garba\ pass\ benefits\ grant|garba\ pass\ benefit\ points|garba\ pass\ benefits\ points|garba\ pass\ benefit\ reward|garba\ pass\ benefits\ reward|garba\ pass\ benefit\ coverage|garba\ pass\ benefits\ coverage|garba\ pass\ benefit\ fund|garba\ pass\ benefits\ fund|garba\ pass\ benefit\ support|garba\ pass\ benefits\ support|additional\ garba\ pass\ benefit|additional\ garba\ pass\ benefits|extra\ garba\ pass\ benefit|extra\ garba\ pass\ benefits|garba\ pass\ benefit\ \$400|garba\ pass\ benefits\ \$400|garba\ pass\ benefit\ \$600|garba\ pass\ benefits\ \$600|garba\ pass\ benefit\ \$800|garba\ pass\ benefits\ \$800|garba\ pass\ benefit\ \$900|garba\ pass\ benefits\ \$900|garba\ pass\ benefit\ of\ \$900|garba\ pass\ benefits\ of\ \$900|garba\ pass\ benefit\ worth\ \$900|garba\ pass\ benefits\ worth\ \$900|garba\ pass\ benefit\ up\ to\ \$900|garba\ pass\ benefits\ up\ to\ \$900|garba\ pass\ benefit\ for\ moms|garba\ pass\ benefits\ for\ moms|garba\ pass\ benefit\ for\ mothers|garba\ pass\ benefits\ for\ mothers|garba\ pass\ benefit\ for\ kids|garba\ pass\ benefits\ for\ kids|garba\ pass\ benefit\ for\ children|garba\ pass\ benefits\ for\ children|garba\ pass\ benefit\ for\ seniors|garba\ pass\ benefits\ for\ seniors|garba\ pass\ benefit\ for\ retirees|garba\ pass\ benefits\ for\ retirees|garba\ pass\ benefit\ for\ veterans|garba\ pass\ benefits\ for\ veterans|garba\ pass\ benefit\ for\ spouses|garba\ pass\ benefits\ for\ spouses|garba\ pass\ benefit\ for\ partners|garba\ pass\ benefits\ for\ partners|garba\ pass\ benefit\ for\ families|garba\ pass\ benefits\ for\ families|garba\ pass\ benefit\ for\ dependents|garba\ pass\ benefits\ for\ dependents|garba\ pass\ benefit\ card|garba\ pass\ benefits\ card|garba\ pass\ benefit\ pass|garba\ pass\ benefits\ pass|garba\ pass\ benefit\ access|garba\ pass\ benefits\ access|garba\ pass\ benefit\ entry|garba\ pass\ benefits\ entry|garba\ pass\ benefit\ \$1000|garba\ pass\ benefits\ \$1000|garba\ pass\ benefit\ worth\ \$1000|garba\ pass\ benefits\ worth\ \$1000|garba\ pass\ benefit\ up\ to\ \$1000|garba\ pass\ benefits\ up\ to\ \$1000|garba\ pass\ benefit\ \$125|garba\ pass\ benefits\ \$125|garba\ pass\ benefit\ \$175|garba\ pass\ benefits\ \$175|garba\ pass\ benefit\ for\ grandparents|garba\ pass\ benefits\ for\ grandparents|garba\ pass\ benefit\ for\ toddlers|garba\ pass\ benefits\ for\ toddlers|garba\ pass\ benefit\ for\ infants|garba\ pass\ benefits\ for\ infants|garba\ pass\ benefit\ for\ babies|garba\ pass\ benefits\ for\ babies|garba\ pass\ benefit\ for\ teens|garba\ pass\ benefits\ for\ teens|garba\ pass\ benefit\ for\ teenagers|garba\ pass\ benefits\ for\ teenagers|garba\ pass\ benefit\ for\ adults|garba\ pass\ benefits\ for\ adults|garba\ pass\ benefit\ for\ women|garba\ pass\ benefits\ for\ women|garba\ pass\ benefit\ for\ men|garba\ pass\ benefits\ for\ men|garba\ pass\ benefit\ for\ girls|garba\ pass\ benefits\ for\ girls|garba\ pass\ benefit\ for\ boys|garba\ pass\ benefits\ for\ boys|garba\ pass\ benefit\ ticket|garba\ pass\ benefits\ ticket|garba\ pass\ benefits\ voucher|garba\ pass\ benefit\ membership|garba\ pass\ benefits\ membership|garba\ pass\ benefit\ subscription|garba\ pass\ benefits\ subscription|garba\ pass\ benefit\ \$1500|garba\ pass\ benefits\ \$1500|garba\ pass\ benefit\ worth\ \$1500|garba\ pass\ benefits\ worth\ \$1500|garba\ pass\ benefit\ up\ to\ \$1500|garba\ pass\ benefits\ up\ to\ \$1500|garba\ pass\ benefit\ \$225|garba\ pass\ benefits\ \$225|garba\ pass\ benefit\ \$275|garba\ pass\ benefits\ \$275|garba\ pass\ benefit\ is\ included|garba\ pass\ benefits\ are\ included|garba\ pass\ benefit\ is\ provided|garba\ pass\ benefits\ are\ provided|garba\ pass\ benefit\ \-\ included|garba\ pass\ benefits\ \-\ included|garba\ pass\ benefit\ \-\ provided|garba\ pass\ benefits\ \-\ provided|a\ monthly\ garba\ pass\ benefit|a\ monthly\ garba\ pass\ benefits|the\ monthly\ garba\ pass\ benefit|garba\ pass\ benefit\ per\ month|garba\ pass\ benefits\ per\ month|garba\ pass\ benefit\ per\ year|garba\ pass\ benefits\ per\ year|garba\ pass\ benefit\ \(worth\ \$100\)|garba\ pass\ benefits\ \(worth\ \$100\)|garba\ pass\ benefit\ \&\ more|garba\ pass\ benefits\ \&\ more|garba\ pass\ benefit\ from\ day\ one|garba\ pass\ benefits\ from\ day\ one|garba\ pass\ benefit\ for\ every\ employee|garba\ pass\ benefits\ for\ every\ employee|garba\ pass\ benefit\ for\ each\ employee|garba\ pass\ benefits\ for\ each\ employee|garba\ pass\ benefit\ for\ every\ worker|garba\ pass\ benefits\ for\ every\ worker|garba\ pass\ benefit\ for\ each\ worker|garba\ pass\ benefits\ for\ each\ worker|garba\ pass\ benefit\ for\ employee|garba\ pass\ benefits\ for\ employee|garba\ pass\ benefit\ for\ worker|garba\ pass\ benefits\ for\ worker|garba\ pass\ benefit\ for\ all\ the\ staff|garba\ pass\ benefits\ for\ all\ the\ staff|garba\ pass\ benefit\ for\ all\ the\ employees|garba\ pass\ benefits\ for\ all\ the\ employees|garba\ pass\ benefit\ perks|garba\ pass\ benefits\ perks|garba\ pass\ benefit\ weekly|garba\ pass\ benefits\ weekly|garba\ pass\ benefit\ \$700|garba\ pass\ benefits\ \$700|garba\ pass\ benefit\ \$500|garba\ pass\ benefits\ \$500|garba\ pass\ benefit\ worth\ \$950|garba\ pass\ benefits\ worth\ \$950|garba\ pass\ benefit\ worth\ \$700|garba\ pass\ benefits\ worth\ \$700|garba\ pass\ benefit\ up\ to\ \$700|garba\ pass\ benefits\ up\ to\ \$700|garba\ pass\ benefit\ for\ sons|garba\ pass\ benefits\ for\ sons|garba\ pass\ benefit\ for\ daughters|garba\ pass\ benefits\ for\ daughters|garba\ pass\ benefit\ for\ siblings|garba\ pass\ benefits\ for\ siblings|garba\ pass\ benefit\ for\ brothers|garba\ pass\ benefits\ for\ brothers|garba\ pass\ benefit\ for\ sisters|garba\ pass\ benefits\ for\ sisters|garba\ pass\ benefit\ for\ husbands|garba\ pass\ benefits\ for\ husbands|garba\ pass\ benefit\ for\ wives|garba\ pass\ benefits\ for\ wives|garba\ pass\ benefit\ for\ grandchildren|garba\ pass\ benefits\ for\ grandchildren|garba\ pass\ benefit\ for\ nieces|garba\ pass\ benefits\ for\ nieces|garba\ pass\ benefit\ for\ nephews|garba\ pass\ benefits\ for\ nephews|garba\ pass\ benefit\ for\ uncles|garba\ pass\ benefits\ for\ uncles|garba\ pass\ benefit\ for\ aunts|garba\ pass\ benefits\ for\ aunts|garba\ pass\ benefit\ for\ cousins|garba\ pass\ benefits\ for\ cousins|garba\ pass\ benefit\ wallet|garba\ pass\ benefits\ wallet|garba\ pass\ benefit\ gift|garba\ pass\ benefits\ gift|garba\ pass\ benefit\ coupon|garba\ pass\ benefits\ coupon|garba\ pass\ benefit\ deal|garba\ pass\ benefits\ deal|garba\ pass\ benefit\ credit\ card|garba\ pass\ benefits\ credit\ card|garba\ pass\ benefit\ gift\ card|garba\ pass\ benefits\ gift\ card|garba\ pass\ benefit\ \$2000|garba\ pass\ benefits\ \$2000|garba\ pass\ benefit\ worth\ \$2000|garba\ pass\ benefits\ worth\ \$2000|garba\ pass\ benefit\ up\ to\ \$2000|garba\ pass\ benefits\ up\ to\ \$2000|garba\ pass\ benefit\ \$325|garba\ pass\ benefits\ \$325|garba\ pass\ benefit\ \$375|garba\ pass\ benefits\ \$375|garba\ pass\ benefit…|garba\ pass\ benefits…|garba\ pass\ benefit\ …|garba\ pass\ benefits\ …|garba\ pass\ benefit\-|garba\ pass\ benefits\-|garba\ pass\ benefit\ \-|garba\ pass\ benefits\ \-|garba\ pass\ benefit–|garba\ pass\ benefits–|garba\ pass\ benefit—|garba\ pass\ benefits—|garba\ pass\ benefit\ wallet\ for\ employees|garba\ pass\ benefits\ wallet\ for\ employees|garba\ pass\ benefit\ wallet\ for\ staff|garba\ pass\ benefits\ wallet\ for\ staff|garba\ pass\ benefit\ for\ in\-laws|garba\ pass\ benefits\ for\ in\-laws|garba\ pass\ benefit\ for\ stepchildren|garba\ pass\ benefits\ for\ stepchildren|garba\ pass\ benefit\ for\ stepkids|garba\ pass\ benefits\ for\ stepkids|garba\ pass\ benefit\ for\ foster\ children|garba\ pass\ benefits\ for\ foster\ children|garba\ pass\ benefit\ for\ adopted\ children|garba\ pass\ benefits\ for\ adopted\ children|garba\ pass\ benefit\ for\ godchildren|garba\ pass\ benefits\ for\ godchildren|garba\ pass\ benefit\ for\ grandsons|garba\ pass\ benefits\ for\ grandsons|garba\ pass\ benefit\ for\ granddaughters|garba\ pass\ benefits\ for\ granddaughters|garba\ pass\ benefit\ for\ great\-grandchildren|garba\ pass\ benefits\ for\ great\-grandchildren|garba\ pass\ benefit\ for\ parents\-in\-law|garba\ pass\ benefits\ for\ parents\-in\-law|garba\ pass\ benefit\ for\ mothers\-in\-law|garba\ pass\ benefits\ for\ mothers\-in\-law|garba\ pass\ benefit\ for\ fathers\-in\-law|garba\ pass\ benefits\ for\ fathers\-in\-law|garba\ pass\ benefit\ for\ sisters\-in\-law|garba\ pass\ benefits\ for\ sisters\-in\-law|garba\ pass\ benefit\ for\ brothers\-in\-law|garba\ pass\ benefits\ for\ brothers\-in\-law|garba\ pass\ benefit\ check|garba\ pass\ benefits\ check|garba\ pass\ benefit\ payout|garba\ pass\ benefits\ payout|garba\ pass\ benefit\ app|garba\ pass\ benefits\ app|garba\ pass\ benefit\ portal|garba\ pass\ benefits\ portal|garba\ pass\ benefit\ account|garba\ pass\ benefits\ account|garba\ pass\ benefit\ balance|garba\ pass\ benefits\ balance|garba\ pass\ benefit\ \$2500|garba\ pass\ benefits\ \$2500|garba\ pass\ benefit\ worth\ \$2500|garba\ pass\ benefits\ worth\ \$2500|garba\ pass\ benefit\ up\ to\ \$2500|garba\ pass\ benefits\ up\ to\ \$2500|garba\ pass\ benefit\ \$100|garba\ pass\ benefits\ \$100|garba\ pass\ benefit\ \$425|garba\ pass\ benefits\ \$425|garba\ pass\ benefit\ \$475|garba\ pass\ benefits\ \$475|garba\ pass\ benefit\ each\ month|garba\ pass\ benefits\ each\ month|garba\ pass\ benefit\ every\ month|garba\ pass\ benefits\ every\ month|garba\ pass\ benefit\ each\ year|garba\ pass\ benefits\ each\ year|garba\ pass\ benefit\ every\ year|garba\ pass\ benefits\ every\ year|garba\ pass\ benefit\ each\ week|garba\ pass\ benefits\ each\ week|garba\ pass\ benefit\ every\ week|garba\ pass\ benefits\ every\ week|garba\ pass\ benefit\ each\ day|garba\ pass\ benefits\ each\ day|garba\ pass\ benefit\ every\ day|garba\ pass\ benefits\ every\ day|garba\ pass\ benefit\ per\ week|garba\ pass\ benefits\ per\ week|garba\ pass\ benefit\ per\ day|garba\ pass\ benefits\ per\ day|garba\ pass\ benefit;|garba\ pass\ benefits;|garba\ pass\ benefit,|garba\ pass\ benefits,|garba\ pass\ benefit\ check\ for\ employees|garba\ pass\ benefits\ check\ for\ employees|garba\ pass\ benefit\ account\ for\ staff|garba\ pass\ benefits\ account\ for\ staff|free\ garba\ pass\ benefits\ for\ all\ staff|free\ garba\ pass\ benefit\ for\ all\ employees|free\ garba\ pass\ benefits\ for\ all\ employees|free\ garba\ pass\ benefits\ for\ team|free\ garba\ pass\ benefit\ for\ volunteers|free\ garba\ pass\ benefits\ for\ volunteers|free\ garba\ pass\ benefit\ for\ workers|free\ garba\ pass\ benefits\ for\ workers|free\ garba\ pass\ benefit\ for\ everyone|free\ garba\ pass\ benefits\ for\ everyone|free\ garba\ pass\ benefit\ for\ team\ members|free\ garba\ pass\ benefits\ for\ team\ members|free\ garba\ pass\ benefit\ for\ colleagues|free\ garba\ pass\ benefits\ for\ colleagues|includes\ garba\ pass\ benefit\ for\ staff|includes\ garba\ pass\ benefits\ for\ staff|includes\ garba\ pass\ benefit\ for\ employees|includes\ garba\ pass\ benefits\ for\ employees|includes\ garba\ pass\ benefit\ for\ all\ staff|includes\ garba\ pass\ benefits\ for\ all\ staff|includes\ garba\ pass\ benefit\ for\ all\ employees|includes\ garba\ pass\ benefits\ for\ all\ employees|includes\ garba\ pass\ benefit\ for\ team|includes\ garba\ pass\ benefits\ for\ team|includes\ garba\ pass\ benefit\ for\ volunteers|includes\ garba\ pass\ benefits\ for\ volunteers|includes\ garba\ pass\ benefit\ for\ workers|includes\ garba\ pass\ benefits\ for\ workers|includes\ garba\ pass\ benefit\ for\ everyone|includes\ garba\ pass\ benefits\ for\ everyone|includes\ garba\ pass\ benefit\ for\ team\ members|includes\ garba\ pass\ benefits\ for\ team\ members|includes\ garba\ pass\ benefit\ for\ colleagues|includes\ garba\ pass\ benefits\ for\ colleagues|with\ garba\ pass\ benefit\ for\ staff|with\ garba\ pass\ benefits\ for\ staff|with\ garba\ pass\ benefit\ for\ employees|with\ garba\ pass\ benefits\ for\ employees|with\ garba\ pass\ benefit\ for\ all\ staff|with\ garba\ pass\ benefits\ for\ all\ staff|with\ garba\ pass\ benefit\ for\ all\ employees|with\ garba\ pass\ benefits\ for\ all\ employees|with\ garba\ pass\ benefit\ for\ team|with\ garba\ pass\ benefits\ for\ team|with\ garba\ pass\ benefit\ for\ volunteers|with\ garba\ pass\ benefits\ for\ volunteers|with\ garba\ pass\ benefit\ for\ workers|with\ garba\ pass\ benefits\ for\ workers|with\ garba\ pass\ benefit\ for\ everyone|with\ garba\ pass\ benefits\ for\ everyone|with\ garba\ pass\ benefit\ for\ team\ members|with\ garba\ pass\ benefits\ for\ team\ members|with\ garba\ pass\ benefit\ for\ colleagues|with\ garba\ pass\ benefits\ for\ colleagues|our\ garba\ pass\ benefits\ for\ employees|our\ garba\ pass\ benefit\ for\ all\ staff|our\ garba\ pass\ benefits\ for\ all\ staff|our\ garba\ pass\ benefit\ for\ all\ employees|our\ garba\ pass\ benefits\ for\ all\ employees|our\ garba\ pass\ benefits\ for\ team|our\ garba\ pass\ benefit\ for\ volunteers|our\ garba\ pass\ benefits\ for\ volunteers|our\ garba\ pass\ benefit\ for\ workers|our\ garba\ pass\ benefits\ for\ workers|our\ garba\ pass\ benefit\ for\ everyone|our\ garba\ pass\ benefits\ for\ everyone|our\ garba\ pass\ benefit\ for\ team\ members|our\ garba\ pass\ benefits\ for\ team\ members|our\ garba\ pass\ benefit\ for\ colleagues|our\ garba\ pass\ benefits\ for\ colleagues|your\ garba\ pass\ benefits\ for\ staff|your\ garba\ pass\ benefit\ for\ employees|your\ garba\ pass\ benefits\ for\ employees|your\ garba\ pass\ benefit\ for\ all\ staff|your\ garba\ pass\ benefits\ for\ all\ staff|your\ garba\ pass\ benefit\ for\ all\ employees|your\ garba\ pass\ benefits\ for\ all\ employees|your\ garba\ pass\ benefit\ for\ team|your\ garba\ pass\ benefits\ for\ team|your\ garba\ pass\ benefit\ for\ volunteers|your\ garba\ pass\ benefits\ for\ volunteers|your\ garba\ pass\ benefit\ for\ workers|your\ garba\ pass\ benefits\ for\ workers|your\ garba\ pass\ benefit\ for\ everyone|your\ garba\ pass\ benefits\ for\ everyone|your\ garba\ pass\ benefit\ for\ team\ members|your\ garba\ pass\ benefits\ for\ team\ members|your\ garba\ pass\ benefit\ for\ colleagues|your\ garba\ pass\ benefits\ for\ colleagues|garba\ pass\ benefit\ for\ widows|garba\ pass\ benefits\ for\ widows|garba\ pass\ benefit\ for\ widowers|garba\ pass\ benefits\ for\ widowers|garba\ pass\ benefit\ for\ orphans|garba\ pass\ benefits\ for\ orphans|garba\ pass\ benefit\ for\ foster\ parents|garba\ pass\ benefits\ for\ foster\ parents|garba\ pass\ benefit\ for\ single\ parents|garba\ pass\ benefits\ for\ single\ parents|garba\ pass\ benefit\ for\ new\ parents|garba\ pass\ benefits\ for\ new\ parents|garba\ pass\ benefit\ for\ expecting\ mothers|garba\ pass\ benefits\ for\ expecting\ mothers|garba\ pass\ benefit\ for\ pregnant\ women|garba\ pass\ benefits\ for\ pregnant\ women|garba\ pass\ benefit\ helpline|garba\ pass\ benefits\ helpline|garba\ pass\ benefit\ hotline|garba\ pass\ benefits\ hotline|garba\ pass\ benefit\ center|garba\ pass\ benefits\ center|garba\ pass\ benefit\ centre|garba\ pass\ benefits\ centre|garba\ pass\ benefit\ office|garba\ pass\ benefits\ office|garba\ pass\ benefit\ desk|garba\ pass\ benefits\ desk|garba\ pass\ benefit\ line|garba\ pass\ benefits\ line|garba\ pass\ benefit\ \$3000|garba\ pass\ benefits\ \$3000|garba\ pass\ benefit\ worth\ \$3000|garba\ pass\ benefits\ worth\ \$3000|garba\ pass\ benefit\ up\ to\ \$3000|garba\ pass\ benefits\ up\ to\ \$3000|garba\ pass\ benefit\ \$525|garba\ pass\ benefits\ \$525|garba\ pass\ benefit\ \$575|garba\ pass\ benefits\ \$575|garba\ pass\ benefit\ twice\ a\ month|garba\ pass\ benefits\ twice\ a\ month|garba\ pass\ benefit\ twice\ a\ year|garba\ pass\ benefits\ twice\ a\ year|garba\ pass\ benefit\ once\ a\ month|garba\ pass\ benefits\ once\ a\ month|garba\ pass\ benefit\ once\ a\ year|garba\ pass\ benefits\ once\ a\ year|garba\ pass\ benefit\.\.|garba\ pass\ benefits\.\.|free\ garba\-pass\ benefit|free\ garba\-pass\ benefits|includes\ garba\-pass\ benefit|includes\ garba\-pass\ benefits|with\ garba\-pass\ benefit|with\ garba\-pass\ benefits|our\ garba\-pass\ benefit|our\ garba\-pass\ benefits|your\ garba\-pass\ benefit|your\ garba\-pass\ benefits|a\ garba\-pass\ benefits|the\ garba\-pass\ benefit|monthly\ garba\-pass\ benefit|monthly\ garba\-pass\ benefits|annual\ garba\-pass\ benefit|annual\ garba\-pass\ benefits|generous\ garba\-pass\ benefit|generous\ garba\-pass\ benefits|paid\ garba\-pass\ benefit|paid\ garba\-pass\ benefits|garba\-pass\ benefits\ for\ employees|garba\-pass\ benefits\ for\ all\ staff|garba\-pass\ benefits\ for\ all\ employees|garba\-pass\ benefits\ for\ team|garba\-pass\ benefit\ for\ volunteers|garba\-pass\ benefits\ for\ volunteers|garba\-pass\ benefit\ for\ workers|garba\-pass\ benefits\ for\ workers|garba\-pass\ benefit\ for\ everyone|garba\-pass\ benefits\ for\ everyone|garba\-pass\ benefit\ for\ team\ members|garba\-pass\ benefits\ for\ team\ members|garba\-pass\ benefit\ for\ colleagues|garba\-pass\ benefits\ for\ colleagues|garba\-pass\ benefit\ for\ contractors|garba\-pass\ benefits\ for\ contractors|garba\-pass\ benefit\ for\ interns|garba\-pass\ benefits\ for\ interns|garba\-pass\ benefit\ package|garba\-pass\ benefits\ package|garba\-pass\ benefit\ scheme|garba\-pass\ benefits\ scheme|garba\-pass\ benefit\ policy|garba\-pass\ benefits\ policy|garba\-pass\ benefit\ perk|garba\-pass\ benefits\ perk|garba\-pass\ benefit\ options|garba\-pass\ benefits\ options|garba\ pass\ benefit\ \$3500|garba\ pass\ benefits\ \$3500|garba\ pass\ benefit\ worth\ \$3500|garba\ pass\ benefits\ worth\ \$3500|garba\ pass\ benefit\ up\ to\ \$3500|garba\ pass\ benefits\ up\ to\ \$3500|garba\ pass\ benefit\ \$625|garba\ pass\ benefits\ \$625|garba\ pass\ benefit\ \$675|garba\ pass\ benefits\ \$675|garba\ pass\ benefit\ for\ stepparents|garba\ pass\ benefits\ for\ stepparents|garba\ pass\ benefit\ for\ stepmothers|garba\ pass\ benefits\ for\ stepmothers|garba\ pass\ benefit\ for\ stepfathers|garba\ pass\ benefits\ for\ stepfathers|garba\ pass\ benefit\ for\ godparents|garba\ pass\ benefits\ for\ godparents|garba\ pass\ benefit\ for\ godmothers|garba\ pass\ benefits\ for\ godmothers|garba\ pass\ benefit\ for\ godfathers|garba\ pass\ benefits\ for\ godfathers|garba\ pass\ benefit\ for\ boyfriends|garba\ pass\ benefits\ for\ boyfriends|garba\ pass\ benefit\ for\ girlfriends|garba\ pass\ benefits\ for\ girlfriends|garba\ pass\ benefit\ marketplace|garba\ pass\ benefits\ marketplace|garba\ pass\ benefit\ store|garba\ pass\ benefits\ store|garba\ pass\ benefit\ shop|garba\ pass\ benefits\ shop|garba\ pass\ benefit\ catalog|garba\ pass\ benefits\ catalog|garba\ pass\ benefit\ catalogue|garba\ pass\ benefits\ catalogue|garba\ pass\ benefit\ directory|garba\ pass\ benefits\ directory|garba\ pass\ benefit\ guide|garba\ pass\ benefits\ guide|garba\ pass\ benefit\ handbook|garba\ pass\ benefits\ handbook|garba\ pass\ benefit\ every\ other\ month|garba\ pass\ benefits\ every\ other\ month|garba\ pass\ benefit\ every\ other\ year|garba\ pass\ benefits\ every\ other\ year|garba\ pass\ benefit\ every\ other\ week|garba\ pass\ benefits\ every\ other\ week|garba\ pass\ benefit\ twice\ weekly|garba\ pass\ benefits\ twice\ weekly|garba\ pass\ benefit\ twice\ monthly|garba\ pass\ benefits\ twice\ monthly|garba\ pass\ benefit\ twice\ yearly|garba\ pass\ benefits\ twice\ yearly|garba\ pass\ benefit\ once\ weekly|garba\ pass\ benefits\ once\ weekly|garba\ pass\ benefits\.\.\.|"garba\ pass\ benefit"|"garba\ pass\ benefits"|'garba\ pass\ benefit'|'garba\ pass\ benefits'|“garba\ pass\ benefit”|“garba\ pass\ benefits”|‘garba\ pass\ benefit’|‘garba\ pass\ benefits’|\[garba\ pass\ benefit\]|\[garba\ pass\ benefits\]|\{garba\ pass\ benefit\}|\{garba\ pass\ benefits\}|«garba\ pass\ benefit»|«garba\ pass\ benefits»|\(garba\ pass\ benefit|\(garba\ pass\ benefits|\[garba\ pass\ benefit|\[garba\ pass\ benefits|garba​\ pass\ benefit|garba​\ pass\ benefits|garba\ pass\ bene​fit|garba\ pass\ bene​fits|garba‌\ pass\ benefit|garba‌\ pass\ benefits|garba\ pass\ bene‌fit|garba\ pass\ bene‌fits|garba‍\ pass\ benefit|garba‍\ pass\ benefits|garba\ pass\ bene‍fit|garba\ pass\ bene‍fits|garba­\ pass\ benefit|garba­\ pass\ benefits|garba\ pass\ bene­fit|garba\ pass\ bene­fits|garba⁠\ pass\ benefit|garba⁠\ pass\ benefits|garba\ pass\ bene⁠fit|garba\ pass\ bene⁠fits|garba﻿\ pass\ benefit|garba﻿\ pass\ benefits|garba\ pass\ bene﻿fit|garba\ pass\ bene﻿fits|garba\ pass\ benefit\ \&\ perks|garba\ pass\ benefits\ \&\ perks|garba\ pass\ benefit\ \+\ perks|garba\ pass\ benefits\ \+\ perks|garba\ pass\ benefit\ \&\ benefits|garba\ pass\ benefits\ \&\ benefits|garba\ pass\ benefit\ \+\ benefits|garba\ pass\ benefits\ \+\ benefits|garba\ pass\ benefit\ \&\ extras|garba\ pass\ benefits\ \&\ extras|garba\ pass\ benefit\ \+\ extras|garba\ pass\ benefits\ \+\ extras|plus\ garba\ pass\ benefit|plus\ garba\ pass\ benefits|plus\ garba\ pass\ benefit\ program|plus\ garba\ pass\ benefits\ program|also\ garba\ pass\ benefit|also\ garba\ pass\ benefits|also\ garba\ pass\ benefit\ program|also\ garba\ pass\ benefits\ program|our\ garba\ pass\ benefit\ scheme|our\ garba\ pass\ benefits\ scheme|our\ garba\ pass\ benefit\ perk|our\ garba\ pass\ benefits\ perk|your\ garba\ pass\ benefits\ program|your\ garba\ pass\ benefits\ plan|your\ garba\ pass\ benefit\ package|your\ garba\ pass\ benefits\ package|your\ garba\ pass\ benefit\ scheme|your\ garba\ pass\ benefits\ scheme|your\ garba\ pass\ benefit\ perk|your\ garba\ pass\ benefits\ perk|the\ garba\ pass\ benefits\ program|the\ garba\ pass\ benefits\ scheme|the\ garba\ pass\ benefits\ perk|a\ garba\ pass\ benefits\ scheme|a\ garba\ pass\ benefits\ perk|free\ garba\ pass\ benefit\ package|free\ garba\ pass\ benefits\ package|free\ garba\ pass\ benefit\ scheme|free\ garba\ pass\ benefits\ scheme|free\ garba\ pass\ benefit\ perk|free\ garba\ pass\ benefits\ perk|staff\ garba\ pass\ benefits\ program|staff\ garba\ pass\ benefit\ plan|staff\ garba\ pass\ benefits\ plan|staff\ garba\ pass\ benefit\ package|staff\ garba\ pass\ benefits\ package|staff\ garba\ pass\ benefit\ scheme|staff\ garba\ pass\ benefits\ scheme|staff\ garba\ pass\ benefit\ perk|staff\ garba\ pass\ benefits\ perk|employee\ garba\ pass\ benefits\ plan|employee\ garba\ pass\ benefit\ package|employee\ garba\ pass\ benefits\ package|employee\ garba\ pass\ benefit\ scheme|employee\ garba\ pass\ benefits\ scheme|employee\ garba\ pass\ benefit\ perk|employee\ garba\ pass\ benefits\ perk|monthly\ garba\ pass\ benefit\ scheme|monthly\ garba\ pass\ benefits\ scheme|monthly\ garba\ pass\ benefit\ perk|monthly\ garba\ pass\ benefits\ perk|annual\ garba\ pass\ benefits\ program|annual\ garba\ pass\ benefits\ plan|annual\ garba\ pass\ benefits\ package|annual\ garba\ pass\ benefit\ scheme|annual\ garba\ pass\ benefits\ scheme|annual\ garba\ pass\ benefit\ perk|annual\ garba\ pass\ benefits\ perk|generous\ garba\ pass\ benefits\ plan|generous\ garba\ pass\ benefits\ package|generous\ garba\ pass\ benefit\ scheme|generous\ garba\ pass\ benefits\ scheme|generous\ garba\ pass\ benefit\ perk|generous\ garba\ pass\ benefits\ perk|paid\ garba\ pass\ benefit\ program|paid\ garba\ pass\ benefits\ program|paid\ garba\ pass\ benefit\ plan|paid\ garba\ pass\ benefits\ plan|paid\ garba\ pass\ benefit\ package|paid\ garba\ pass\ benefits\ package|paid\ garba\ pass\ benefit\ scheme|paid\ garba\ pass\ benefits\ scheme|paid\ garba\ pass\ benefit\ perk|paid\ garba\ pass\ benefits\ perk|includes\ garba\ pass\ benefits\ program|includes\ garba\ pass\ benefit\ plan|includes\ garba\ pass\ benefits\ plan|includes\ garba\ pass\ benefit\ package|includes\ garba\ pass\ benefits\ package|includes\ garba\ pass\ benefit\ scheme|includes\ garba\ pass\ benefits\ scheme|includes\ garba\ pass\ benefit\ perk|includes\ garba\ pass\ benefits\ perk|with\ garba\ pass\ benefit\ program|with\ garba\ pass\ benefits\ program|with\ garba\ pass\ benefit\ plan|with\ garba\ pass\ benefits\ plan|with\ garba\ pass\ benefit\ package|with\ garba\ pass\ benefits\ package|with\ garba\ pass\ benefit\ scheme|with\ garba\ pass\ benefits\ scheme|with\ garba\ pass\ benefit\ perk|with\ garba\ pass\ benefits\ perk|garba\ pass\ benefit\ for\ fiances|garba\ pass\ benefits\ for\ fiances|garba\ pass\ benefit\ for\ fiancees|garba\ pass\ benefits\ for\ fiancees|garba\ pass\ benefit\ for\ roommates|garba\ pass\ benefits\ for\ roommates|garba\ pass\ benefit\ for\ housemates|garba\ pass\ benefits\ for\ housemates|garba\ pass\ benefit\ for\ neighbors|garba\ pass\ benefits\ for\ neighbors|garba\ pass\ benefit\ for\ neighbours|garba\ pass\ benefits\ for\ neighbours|garba\ pass\ benefit\ for\ guests|garba\ pass\ benefits\ for\ guests|garba\ pass\ benefit\ for\ visitors|garba\ pass\ benefits\ for\ visitors|garba\ pass\ benefit\ lounge|garba\ pass\ benefits\ lounge|garba\ pass\ benefit\ room|garba\ pass\ benefits\ room|garba\ pass\ benefit\ space|garba\ pass\ benefits\ space|garba\ pass\ benefit\ area|garba\ pass\ benefits\ area|garba\ pass\ benefit\ zone|garba\ pass\ benefits\ zone|garba\ pass\ benefit\ corner|garba\ pass\ benefits\ corner|garba\ pass\ benefit\ hub|garba\ pass\ benefits\ hub|garba\ pass\ benefit\ club|garba\ pass\ benefits\ club|garba\ pass\ benefit\ \$4000|garba\ pass\ benefits\ \$4000|garba\ pass\ benefit\ worth\ \$4000|garba\ pass\ benefits\ worth\ \$4000|garba\ pass\ benefit\ up\ to\ \$4000|garba\ pass\ benefits\ up\ to\ \$4000|garba\ pass\ benefit\ \$725|garba\ pass\ benefits\ \$725|garba\ pass\ benefit\ \$775|garba\ pass\ benefits\ \$775|garba\ pass\ benefit\ every\ fortnight|garba\ pass\ benefits\ every\ fortnight|garba\ pass\ benefit\ fortnightly|garba\ pass\ benefits\ fortnightly|garba\ pass\ benefit\ biweekly|garba\ pass\ benefits\ biweekly|garba\ pass\ benefit\ every\ two\ weeks|garba\ pass\ benefits\ every\ two\ weeks|garba\ pass\ benefit\ every\ two\ months|garba\ pass\ benefits\ every\ two\ months|garba\ pass\ benefit\~|garba\ pass\ benefits\~|garba\ pass\ benefit\*|garba\ pass\ benefits\*|garba\ pass\ benefit\ for\ landlords|garba\ pass\ benefits\ for\ landlords|garba\ pass\ benefit\ for\ landladies|garba\ pass\ benefits\ for\ landladies|garba\ pass\ benefit\ for\ tenants|garba\ pass\ benefits\ for\ tenants|garba\ pass\ benefit\ for\ renters|garba\ pass\ benefits\ for\ renters|garba\ pass\ benefit\ for\ homeowners|garba\ pass\ benefits\ for\ homeowners|garba\ pass\ benefit\ for\ residents|garba\ pass\ benefits\ for\ residents|garba\ pass\ benefit\ for\ occupants|garba\ pass\ benefits\ for\ occupants|garba\ pass\ benefit\ for\ dwellers|garba\ pass\ benefits\ for\ dwellers|garba\ pass\ benefit\ for\ lodgers|garba\ pass\ benefits\ for\ lodgers|garba\ pass\ benefit\ for\ boarders|garba\ pass\ benefits\ for\ boarders|garba\ pass\ benefit\ arena|garba\ pass\ benefits\ arena|garba\ pass\ benefit\ stadium|garba\ pass\ benefits\ stadium|garba\ pass\ benefit\ venue|garba\ pass\ benefits\ venue|garba\ pass\ benefit\ campus|garba\ pass\ benefits\ campus|garba\ pass\ benefit\ facility|garba\ pass\ benefits\ facility|garba\ pass\ benefit\ complex|garba\ pass\ benefits\ complex|garba\ pass\ benefit\ pavilion|garba\ pass\ benefits\ pavilion|garba\ pass\ benefit\ terrace|garba\ pass\ benefits\ terrace|garba\ pass\ benefit\ balcony|garba\ pass\ benefits\ balcony|garba\ pass\ benefit\ deck|garba\ pass\ benefits\ deck|garba\ pass\ benefit\ patio|garba\ pass\ benefits\ patio|garba\ pass\ benefit\ \$4500|garba\ pass\ benefits\ \$4500|garba\ pass\ benefit\ worth\ \$4500|garba\ pass\ benefits\ worth\ \$4500|garba\ pass\ benefit\ up\ to\ \$4500|garba\ pass\ benefits\ up\ to\ \$4500|garba\ pass\ benefit\ \$825|garba\ pass\ benefits\ \$825|garba\ pass\ benefit\ \$875|garba\ pass\ benefits\ \$875|garba\ pass\ benefit\ each\ quarter|garba\ pass\ benefits\ each\ quarter|garba\ pass\ benefit\ per\ quarter|garba\ pass\ benefits\ per\ quarter|garba\ pass\ benefit\ every\ semester|garba\ pass\ benefits\ every\ semester|garba\ pass\ benefit\ each\ semester|garba\ pass\ benefits\ each\ semester|garba\ pass\ benefit\ per\ semester|garba\ pass\ benefits\ per\ semester|garba\ pass\ benefit\ every\ trimester|garba\ pass\ benefits\ every\ trimester|garba\ pass\ benefit\^|garba\ pass\ benefits\^|garba\ pass\ benefit\#|garba\ pass\ benefits\#|garba\ pass\ benefit@|garba\ pass\ benefits@|•garba\ pass\ benefit|•garba\ pass\ benefits|\*\ garba\ pass\ benefit|\*\ garba\ pass\ benefits|>\ garba\ pass\ benefit|>\ garba\ pass\ benefits|—\ garba\ pass\ benefit|—\ garba\ pass\ benefits|–\ garba\ pass\ benefit|–\ garba\ pass\ benefits|enjoy\ garba\ pass\ benefit|enjoy\ garba\ pass\ benefits|enjoy\ garba\ pass\ benefit\ program|enjoy\ garba\ pass\ benefits\ program|get\ garba\ pass\ benefit|get\ garba\ pass\ benefits|get\ garba\ pass\ benefit\ program|get\ garba\ pass\ benefits\ program|receive\ garba\ pass\ benefit|receive\ garba\ pass\ benefits|receive\ garba\ pass\ benefit\ program|receive\ garba\ pass\ benefits\ program|offering\ garba\ pass\ benefit|offering\ garba\ pass\ benefits|offering\ garba\ pass\ benefit\ program|offering\ garba\ pass\ benefits\ program|providing\ garba\ pass\ benefit|providing\ garba\ pass\ benefits|providing\ garba\ pass\ benefit\ program|providing\ garba\ pass\ benefits\ program|featuring\ garba\ pass\ benefit|featuring\ garba\ pass\ benefits|featuring\ garba\ pass\ benefit\ program|featuring\ garba\ pass\ benefits\ program|garba\ pass\ benefit\ \&\ rewards|garba\ pass\ benefits\ \&\ rewards|garba\ pass\ benefit\ \+\ rewards|garba\ pass\ benefits\ \+\ rewards|garba\ pass\ benefit\ \&\ savings|garba\ pass\ benefits\ \&\ savings|garba\ pass\ benefit\ \+\ savings|garba\ pass\ benefits\ \+\ savings|garba\ pass\ benefit\ \&\ discounts|garba\ pass\ benefits\ \&\ discounts|garba\ pass\ benefit\ \+\ discounts|garba\ pass\ benefits\ \+\ discounts|‹garba\ pass\ benefit›|‹garba\ pass\ benefits›|„garba\ pass\ benefit“|„garba\ pass\ benefits“|〈garba\ pass\ benefit〉|〈garba\ pass\ benefits〉|​garba\ pass\ benefit|​garba\ pass\ benefits|garba\ pass\ benefit​|garba\ pass\ benefits​|⁠garba\ pass\ benefit|⁠garba\ pass\ benefits|garba\ pass\ benefit⁠|garba\ pass\ benefits⁠|﻿garba\ pass\ benefit|﻿garba\ pass\ benefits|garba\ pass\ benefit﻿|garba\ pass\ benefits﻿|great\ garba\ pass\ benefit|great\ garba\ pass\ benefits|great\ garba\ pass\ benefit\ program|discounted\ garba\ pass\ benefit|discounted\ garba\ pass\ benefits|discounted\ garba\ pass\ benefit\ program|employer\-paid\ garba\ pass\ benefit|employer\-paid\ garba\ pass\ benefits|employer\-paid\ garba\ pass\ benefit\ program|company\-paid\ garba\ pass\ benefit|company\-paid\ garba\ pass\ benefits|company\-paid\ garba\ pass\ benefit\ program|exclusive\ garba\ pass\ benefit|exclusive\ garba\ pass\ benefits|exclusive\ garba\ pass\ benefit\ program|premium\ garba\ pass\ benefit|premium\ garba\ pass\ benefits|premium\ garba\ pass\ benefit\ program|garba\ pass\ benefit\ after\ probation|garba\ pass\ benefits\ after\ probation|garba\ pass\ benefit\ for\ part\-time\ employees|garba\ pass\ benefits\ for\ part\-time\ employees|garba\ pass\ benefit\ for\ full\-time\ employees|garba\ pass\ benefits\ for\ full\-time\ employees|garba\ pass\ benefit\?\?|garba\ pass\ benefits\?\?|garba\ pass\ benefits!\?|garba\ pass\ benefit\ for\ customers|garba\ pass\ benefits\ for\ customers|garba\ pass\ benefit\ for\ clients|garba\ pass\ benefits\ for\ clients|garba\ pass\ benefits\ for\ members|garba\ pass\ benefit\ for\ subscribers|garba\ pass\ benefits\ for\ subscribers|garba\ pass\ benefit\ for\ patrons|garba\ pass\ benefits\ for\ patrons|garba\ pass\ benefit\ for\ shoppers|garba\ pass\ benefits\ for\ shoppers|garba\ pass\ benefit\ for\ buyers|garba\ pass\ benefits\ for\ buyers|garba\ pass\ benefit\ for\ users|garba\ pass\ benefits\ for\ users|garba\ pass\ benefit\ studio|garba\ pass\ benefits\ studio|garba\ pass\ benefit\ gymnasium|garba\ pass\ benefits\ gymnasium|garba\ pass\ benefit\ courtyard|garba\ pass\ benefits\ courtyard|garba\ pass\ benefit\ garden|garba\ pass\ benefits\ garden|garba\ pass\ benefit\ rooftop|garba\ pass\ benefits\ rooftop|garba\ pass\ benefit\ clubhouse|garba\ pass\ benefits\ clubhouse|garba\ pass\ benefit\ lodge|garba\ pass\ benefits\ lodge|garba\ pass\ benefit\ resort|garba\ pass\ benefits\ resort|garba\ pass\ benefit\ \$5000|garba\ pass\ benefits\ \$5000|garba\ pass\ benefit\ worth\ \$5000|garba\ pass\ benefits\ worth\ \$5000|garba\ pass\ benefit\ up\ to\ \$5000|garba\ pass\ benefits\ up\ to\ \$5000|garba\ pass\ benefit\ \$925|garba\ pass\ benefits\ \$925|garba\ pass\ benefit\ \$975|garba\ pass\ benefits\ \$975|garba\ pass\ benefit\ per\ annum|garba\ pass\ benefits\ per\ annum|garba\ pass\ benefit\ each\ trimester|garba\ pass\ benefits\ each\ trimester|garba\ pass\ benefit\ per\ trimester|garba\ pass\ benefits\ per\ trimester|garba\ pass\ benefit\ every\ academic\ year|garba\ pass\ benefits\ every\ academic\ year|garba\ pass\ benefit\ each\ academic\ year|garba\ pass\ benefits\ each\ academic\ year|claim\ garba\ pass\ benefit|claim\ garba\ pass\ benefits|redeem\ garba\ pass\ benefit|redeem\ garba\ pass\ benefits|unlock\ garba\ pass\ benefit|unlock\ garba\ pass\ benefits|access\ garba\ pass\ benefit|access\ garba\ pass\ benefits|explore\ garba\ pass\ benefit|explore\ garba\ pass\ benefits|discover\ garba\ pass\ benefit|discover\ garba\ pass\ benefits|garba\ pass\ benefit\ \&\ bonuses|garba\ pass\ benefits\ \&\ bonuses|garba\ pass\ benefit\ \+\ bonuses|garba\ pass\ benefits\ \+\ bonuses|garba\ pass\ benefit\ \&\ offers|garba\ pass\ benefits\ \&\ offers|garba\ pass\ benefit\ \+\ offers|garba\ pass\ benefits\ \+\ offers|garba\ pass\ benefit\ \&\ deals|garba\ pass\ benefits\ \&\ deals|garba\ pass\ benefit\ \+\ deals|garba\ pass\ benefits\ \+\ deals|《garba\ pass\ benefit》|《garba\ pass\ benefits》|「garba\ pass\ benefit」|「garba\ pass\ benefits」|【garba\ pass\ benefit】|【garba\ pass\ benefits】|garba\ pass\ benefit%|garba\ pass\ benefits%|amazing\ garba\ pass\ benefit|amazing\ garba\ pass\ benefits|amazing\ garba\ pass\ benefit\ program|wonderful\ garba\ pass\ benefit|wonderful\ garba\ pass\ benefits|wonderful\ garba\ pass\ benefit\ program|outstanding\ garba\ pass\ benefit|outstanding\ garba\ pass\ benefits|outstanding\ garba\ pass\ benefit\ program|exceptional\ garba\ pass\ benefit|exceptional\ garba\ pass\ benefits|exceptional\ garba\ pass\ benefit\ program|special\ garba\ pass\ benefit|special\ garba\ pass\ benefits|special\ garba\ pass\ benefit\ program|unique\ garba\ pass\ benefit|unique\ garba\ pass\ benefits|unique\ garba\ pass\ benefit\ program|\$200\ garba\ pass\ benefit|\$200\ garba\ pass\ benefits|\$500\ garba\ pass\ benefit|\$500\ garba\ pass\ benefits|garba\ pass\ benefit\ up\ to\ \$500|garba\ pass\ benefits\ up\ to\ \$500|garba\ pass\ benefit\ on\ fridays|garba\ pass\ benefits\ on\ fridays|garba\ pass\ benefit\ on\ weekends|garba\ pass\ benefits\ on\ weekends|garba\ pass\ benefit\ every\ friday|garba\ pass\ benefit\ each\ friday|garba\ pass\ benefit\ for\ athletes|garba\ pass\ benefits\ for\ athletes|garba\ pass\ benefit\ for\ players|garba\ pass\ benefits\ for\ players|garba\ pass\ benefit\ for\ coaches|garba\ pass\ benefits\ for\ coaches|garba\ pass\ benefit\ for\ referees|garba\ pass\ benefits\ for\ referees|garba\ pass\ benefit\ for\ spectators|garba\ pass\ benefits\ for\ spectators|garba\ pass\ benefit\ for\ fans|garba\ pass\ benefits\ for\ fans|garba\ pass\ benefit\ for\ supporters|garba\ pass\ benefits\ for\ supporters|garba\ pass\ benefit\ field|garba\ pass\ benefits\ field|garba\ pass\ benefit\ court|garba\ pass\ benefits\ court|garba\ pass\ benefit\ pitch|garba\ pass\ benefits\ pitch|garba\ pass\ benefit\ rink|garba\ pass\ benefits\ rink|garba\ pass\ benefit\ pool|garba\ pass\ benefits\ pool|garba\ pass\ benefit\ track|garba\ pass\ benefits\ track|garba\ pass\ benefit\ trail|garba\ pass\ benefits\ trail|garba\ pass\ benefit\ beach|garba\ pass\ benefits\ beach|garba\ pass\ benefit\ \$5500|garba\ pass\ benefits\ \$5500|garba\ pass\ benefit\ worth\ \$5500|garba\ pass\ benefits\ worth\ \$5500|garba\ pass\ benefit\ up\ to\ \$5500|garba\ pass\ benefits\ up\ to\ \$5500|garba\ pass\ benefit\ \$1025|garba\ pass\ benefits\ \$1025|garba\ pass\ benefit\ \$1075|garba\ pass\ benefits\ \$1075|garba\ pass\ benefit\ each\ season|garba\ pass\ benefits\ each\ season|garba\ pass\ benefit\ per\ season|garba\ pass\ benefits\ per\ season|garba\ pass\ benefit\ every\ term|garba\ pass\ benefits\ every\ term|garba\ pass\ benefit\ each\ term|garba\ pass\ benefits\ each\ term|garba\ pass\ benefit\ per\ term|garba\ pass\ benefits\ per\ term|join\ garba\ pass\ benefit|join\ garba\ pass\ benefits|try\ garba\ pass\ benefit|try\ garba\ pass\ benefits|book\ garba\ pass\ benefit|book\ garba\ pass\ benefits|reserve\ garba\ pass\ benefit|reserve\ garba\ pass\ benefits|schedule\ garba\ pass\ benefit|schedule\ garba\ pass\ benefits|attend\ garba\ pass\ benefit|attend\ garba\ pass\ benefits|garba\ pass\ benefit\ \&\ prizes|garba\ pass\ benefits\ \&\ prizes|garba\ pass\ benefit\ \+\ prizes|garba\ pass\ benefits\ \+\ prizes|garba\ pass\ benefit\ \&\ gifts|garba\ pass\ benefits\ \&\ gifts|garba\ pass\ benefit\ \+\ gifts|garba\ pass\ benefits\ \+\ gifts|garba\ pass\ benefit\ \&\ treats|garba\ pass\ benefits\ \&\ treats|garba\ pass\ benefit\ \+\ treats|garba\ pass\ benefits\ \+\ treats|〔garba\ pass\ benefit〕|〔garba\ pass\ benefits〕|『garba\ pass\ benefit』|『garba\ pass\ benefits』|garba\ pass\ benefit_|garba\ pass\ benefits_|garba\ pass\ benefit>|garba\ pass\ benefits>|our\ weekly\ garba\ pass\ benefit|our\ weekly\ garba\ pass\ benefits|our\ monthly\ garba\ pass\ benefit|our\ monthly\ garba\ pass\ benefits|garba\ pass\ benefits\ of\ \$75|weekly\ garba\ pass\ benefits\ package|garba\ pass\ benefit\ for\ casual\ staff|garba\ pass\ benefits\ for\ casual\ staff|garba\ pass\ benefit\ for\ agency\ staff|garba\ pass\ benefits\ for\ agency\ staff|garba\ pass\ benefit\ for\ associates|garba\ pass\ benefits\ for\ associates|garba\ pass\ benefit\ for\ consultants|garba\ pass\ benefits\ for\ consultants|garba\ pass\ benefit\ for\ bar\ staff|garba\ pass\ benefits\ for\ bar\ staff|garba\ pass\ benefit\ for\ leadership|garba\ pass\ benefits\ for\ leadership|garba\ pass\ benefit\ for\ supervisors|garba\ pass\ benefits\ for\ supervisors|garba\ pass\ benefit\ of\ 200\ dollars|garba\ pass\ benefits\ of\ 200\ dollars|garba\ pass\ benefit\ for\ employees\ only|garba\ pass\ benefits\ for\ employees\ only|garba\ pass\ benefit\ up\ to\ \$50|garba\ pass\ benefits\ up\ to\ \$50|garba\ pass\ benefit\ \$50|garba\ pass\ benefits\ \$50|garba\ pass\ benefit\ \-\ free|garba\ pass\ benefits\ \-\ free|garba\ pass\ benefit\ starting\ now|garba\ pass\ benefits\ starting\ now|unlimited\ garba\ pass\ benefit|unlimited\ garba\ pass\ benefits|unlimited\ garba\ pass\ benefit\ program|full\ garba\ pass\ benefit|full\ garba\ pass\ benefits|full\ garba\ pass\ benefit\ program|comprehensive\ garba\ pass\ benefit|comprehensive\ garba\ pass\ benefits|comprehensive\ garba\ pass\ benefit\ program|onsite\ garba\ pass\ benefit|onsite\ garba\ pass\ benefits|onsite\ garba\ pass\ benefit\ program|on\-site\ garba\ pass\ benefit|on\-site\ garba\ pass\ benefits|on\-site\ garba\ pass\ benefit\ program|garba\ pass\ benefit\ programme|garba\ pass\ benefits\ programme|garba\ pass\ benefit\ programmes|garba\ pass\ benefit\ \(annual\)|garba\ pass\ benefits\ \(annual\)|garba\ pass\ benefit\ covered|garba\ pass\ benefits\ covered|garba\ pass\ benefit\ upon\ joining|garba\ pass\ benefits\ upon\ joining|garba\ pass\ benefit\ on\ joining|garba\ pass\ benefit\ when\ you\ join|garba\ pass\ benefit\ program:|garba\ pass\ benefit\ program\?|garba\ pass\ benefits\ program:|\*\*garba\ pass\ benefit\ program\*\*|\*garba\ pass\ benefit\ program\*|garba\ pass\ benefit\ deals|garba\ pass\ benefit\ offers|garba\ pass\ benefits\ deals|garba\ pass\ benefits\ offers|garba\ pass\ benefit\ included\?|garba\ pass\ benefits\ included\?|garba\ passes\ benefit|garba\ passes\ benefits|garba\ pass\ benefit\ guaranteed|garba\ pass\ benefits\ guaranteed|garba\ pass\ benefit\ on\ us|garba\ pass\ benefits\ on\ us|garba\ pass\ benefit\ too|garba\ pass\ benefits\ too|garba\ pass\ benefit\ in\ pay|garba\ pass\ benefits\ in\ pay|garba\ pass\ benefit\ \(level\ 2\)|garba\ pass\ benefits\ \(level\ 2\)|garba\ pass\ benefit\ level\ 2|garba\ pass\ benefits\ level\ 2|garba\ pass\ benefit\ \(level\ 3\)|garba\ pass\ benefit\ level\ 3|garba\ pass\ benefit\ \(optional\)|garba\ pass\ benefits\ \(optional\)|garba\ pass\ benefit\ \(voluntary\)|garba\ pass\ benefits\ \(voluntary\)|garba\ pass\ benefit\ \(elective\)|garba\ pass\ benefits\ \(elective\)|garba\ pass\ benefit\ \(extra\)|garba\ pass\ benefits\ \(extra\)|garba\ pass\ benefit\ \(bonus\)|garba\ pass\ benefits\ \(bonus\)|garba\ pass\ benefit\ \(additional\)|garba\ pass\ benefits\ \(additional\)|garba\ pass\ benefit\ \(available\)|garba\ pass\ benefits\ \(available\)|garba\ pass\ benefit\ \(offered\)|garba\ pass\ benefits\ \(offered\)|garba\ pass\ benefit\ \(provided\)|garba\ pass\ benefits\ \(provided\)|garba\ pass\ benefit\ \(complimentary\)|garba\ pass\ benefits\ \(complimentary\)|garba\ pass\ benefit\ \(free\ of\ charge\)|garba\ pass\ benefits\ \(free\ of\ charge\)|garba\ pass\ benefit\ \(at\ no\ cost\)|garba\ pass\ benefits\ \(at\ no\ cost\)|garba\ pass\ benefit\ \(where\ applicable\)|garba\ pass\ benefits\ \(where\ applicable\)|garba\ pass\ benefit\ \(subject\ to\ availability\)|garba\ pass\ benefits\ \(subject\ to\ availability\)|garba\ pass\ benefit\ \(terms\ apply\)|garba\ pass\ benefits\ \(terms\ apply\)|garba\ pass\ benefit\ optional|garba\ pass\ benefits\ optional|optional\ garba\ pass\ benefit|optional\ garba\ pass\ benefits|garba\ pass\ optional\ benefit|garba\ pass\ optional\ benefits|garba\ pass\ benefit\ as\ an\ extra|garba\ pass\ benefits\ as\ an\ extra|garba\ pass\ benefit\ as\ a\ bonus|garba\ pass\ benefits\ as\ a\ bonus|garba\ pass\ benefit\ where\ applicable|garba\ pass\ benefits\ where\ applicable|garba\ pass\ benefit\ subject\ to\ availability|garba\ pass\ benefits\ subject\ to\ availability|garba\ pass\ benefit\ terms\ apply|garba\ pass\ benefits\ terms\ apply|garba\ pass\ benefit\ at\ no\ extra\ cost|garba\ pass\ benefits\ at\ no\ extra\ cost|garba\ pass\ benefit\ free\ of\ charge|garba\ pass\ benefits\ free\ of\ charge|garba\ pass\ benefit\ at\ no\ charge|garba\ pass\ benefits\ at\ no\ charge|garba\ pass\ benefit\ as\ part\ of\ compensation|garba\ pass\ benefits\ as\ part\ of\ compensation|garba\ pass\ benefit\ available\ now|garba\ pass\ benefits\ available\ now|garba\ pass\ benefit\ to\ employees|garba\ pass\ benefits\ to\ employees|garba\ pass\ benefit\ offering|garba\ pass\ benefits\ offering|garba\ pass\ benefit\ as\ well|garba\ pass\ benefits\ as\ well|garba\ pass\ benefit\ daily|garba\ pass\ benefits\ daily|garba\ pass\ benefit\ at\ work|garba\ pass\ benefits\ at\ work|garba\ pass\ benefit\ on\ site|garba\ pass\ benefits\ on\ site|garba\ pass\ benefit\ program\ at\ work|garba\ pass\ benefit\ program\ on\ site|garba\ pass\ benefit—included|garba\ pass\ benefits—included|garba\ pass\ benefit\ \&\ program|garba\ pass\ benefits\ \&\ program|garba\ pass\ benefit\ \(no\ cost\)|garba\ pass\ benefits\ \(no\ cost\)|garba\ pass\ benefit\ for\ the\ season|garba\ pass\ benefits\ for\ the\ season|garba\ pass\ benefit\ annual|garba\ pass\ benefits\ annual|eligible\ for\ garba\ pass\ benefit|eligible\ for\ garba\ pass\ benefits|garba\ pass\ benefit\ eligible|garba\ pass\ benefits\ eligible|free\ garba\ pass\ benefit\ \(optional\)|free\ garba\ pass\ benefits\ \(optional\)|garba\ pass\ benefit\ \(perk\)|garba\ pass\ benefits\ \(perk\)|garba\ pass\ benefit\ \(yearly\)|garba\ pass\ benefits\ \(yearly\)|garba\ pass\ benefit\ \(seasonal\)|garba\ pass\ benefits\ \(seasonal\)|garba\ pass\ benefit\ \(unlimited\)|garba\ pass\ benefits\ \(unlimited\)|garba\ pass\ benefit\ \(for\ all\)|garba\ pass\ benefits\ \(for\ all\)|garba\ pass\ benefit\ \(season\)|garba\ pass\ benefits\ \(season\)|garba\ pass\ benefit\ for\ cousin|garba\ pass\ benefits\ for\ cousin|garba\ pass\ benefit\ for\ son|garba\ pass\ benefits\ for\ son|garba\ pass\ benefit\ for\ daughter|garba\ pass\ benefits\ for\ daughter|garba\ pass\ benefit\ for\ brother|garba\ pass\ benefits\ for\ brother|garba\ pass\ benefit\ for\ sister|garba\ pass\ benefits\ for\ sister|garba\ pass\ benefit\ for\ husband|garba\ pass\ benefits\ for\ husband|garba\ pass\ benefit\ for\ wife|garba\ pass\ benefits\ for\ wife|garba\ pass\ benefit\ for\ niece|garba\ pass\ benefits\ for\ niece|garba\ pass\ benefit\ for\ nephew|garba\ pass\ benefits\ for\ nephew|garba\ pass\ benefit\ for\ uncle|garba\ pass\ benefits\ for\ uncle|garba\ pass\ benefit\ for\ aunt|garba\ pass\ benefits\ for\ aunt|garba\ pass\ benefit\ for\ grandchild|garba\ pass\ benefits\ for\ grandchild|garba\ pass\ benefit\ for\ sibling|garba\ pass\ benefits\ for\ sibling|garba\ pass\ benefit\ for\ parent|garba\ pass\ benefits\ for\ parent|garba\ pass\ benefit\ for\ mother|garba\ pass\ benefits\ for\ mother|garba\ pass\ benefit\ for\ father|garba\ pass\ benefits\ for\ father|garba\ pass\ benefit\ for\ child|garba\ pass\ benefits\ for\ child|garba\ pass\ benefit\ for\ spouse|garba\ pass\ benefits\ for\ spouse|garba\ pass\ benefit\ for\ partner|garba\ pass\ benefits\ for\ partner|garba\ pass\ benefit\ for\ dependent|garba\ pass\ benefits\ for\ dependent|garba\ pass\ benefit\ for\ retiree|garba\ pass\ benefits\ for\ retiree|garba\ pass\ benefit\ for\ veteran|garba\ pass\ benefits\ for\ veteran|garba\ pass\ benefit\ for\ senior|garba\ pass\ benefits\ for\ senior|garba\ pass\ benefit\ for\ grandparent|garba\ pass\ benefits\ for\ grandparent|garba\ pass\ benefit\ for\ toddler|garba\ pass\ benefits\ for\ toddler|garba\ pass\ benefit\ for\ infant|garba\ pass\ benefits\ for\ infant|garba\ pass\ benefit\ for\ baby|garba\ pass\ benefits\ for\ baby|garba\ pass\ benefit\ for\ teen|garba\ pass\ benefits\ for\ teen|garba\ pass\ benefit\ for\ teenager|garba\ pass\ benefits\ for\ teenager|garba\ pass\ benefit\ for\ adult|garba\ pass\ benefits\ for\ adult|garba\ pass\ benefit\ for\ woman|garba\ pass\ benefits\ for\ woman|garba\ pass\ benefit\ for\ man|garba\ pass\ benefits\ for\ man|garba\ pass\ benefit\ for\ girl|garba\ pass\ benefits\ for\ girl|garba\ pass\ benefit\ for\ boy|garba\ pass\ benefits\ for\ boy|garba\ pass\ benefit\ for\ your\ family|garba\ pass\ benefits\ for\ your\ family|garba\ pass\ benefit\ for\ family|garba\ pass\ benefits\ for\ family|garba\ pass\ benefit\ for\ your\ friends|garba\ pass\ benefits\ for\ your\ friends|garba\ pass\ benefit\ program\ included|garba\ pass\ benefits\ program\ included|garba\ pass\ benefit\ package\ included|garba\ pass\ benefits\ package\ included|garba\ pass\ benefit\ plan\ included|garba\ pass\ benefits\ plan\ included|garba\ pass\ benefit\ for\ coworkers|garba\ pass\ benefits\ for\ coworkers|garba\ pass\ benefit\ for\ co\-workers|garba\ pass\ benefits\ for\ co\-workers|garba\ pass\ benefit\ for\ coworker|garba\ pass\ benefits\ for\ coworker|garba\ pass\ benefit\ tomorrow|garba\ pass\ benefits\ tomorrow|garba\ pass\ benefit\ forever|garba\ pass\ benefits\ forever|garba\ pass\ benefit\ plus|garba\ pass\ benefits\ plus|garba\ pass\ benefit\ tonight|garba\ pass\ benefits\ tonight|garba\ pass\ benefit\ always|garba\ pass\ benefits\ always|garba\ pass\ benefit\ gym|garba\ pass\ benefits\ gym|garba\ pass\ benefit\ \(gym\)|garba\ pass\ benefits\ \(gym\)|garba\ pass\ benefit\ for\ friend|garba\ pass\ benefits\ for\ friend|garba\ pass\ benefit\ for\ friends|garba\ pass\ benefits\ for\ friends|garba\ pass\ benefit\ for\ grandma|garba\ pass\ benefits\ for\ grandma|garba\ pass\ benefit\ for\ grandpa|garba\ pass\ benefits\ for\ grandpa|garba\ pass\ benefit\ for\ roommate|garba\ pass\ benefits\ for\ roommate|garba\ pass\ benefit\ for\ boyfriend|garba\ pass\ benefits\ for\ boyfriend|garba\ pass\ benefit\ for\ girlfriend|garba\ pass\ benefits\ for\ girlfriend|garba\ pass\ benefit\ of\ \$650|garba\ pass\ benefits\ of\ \$650|garba\ pass\ benefit\ worth\ \$650|garba\ pass\ benefits\ worth\ \$650|garba\ pass\ benefit\ up\ to\ \$650|garba\ pass\ benefits\ up\ to\ \$650|garba\ pass\ benefit\ \$650|garba\ pass\ benefits\ \$650|garba\ pass\ benefit\ of\ \$750|garba\ pass\ benefits\ of\ \$750|garba\ pass\ benefit\ worth\ \$750|garba\ pass\ benefits\ worth\ \$750|garba\ pass\ benefit\ up\ to\ \$750|garba\ pass\ benefits\ up\ to\ \$750|garba\ pass\ benefit\ \$750|garba\ pass\ benefits\ \$750|garba\ pass\ benefit\ of\ \$850|garba\ pass\ benefits\ of\ \$850|garba\ pass\ benefit\ worth\ \$850|garba\ pass\ benefits\ worth\ \$850|garba\ pass\ benefit\ up\ to\ \$850|garba\ pass\ benefits\ up\ to\ \$850|garba\ pass\ benefit\ \$850|garba\ pass\ benefits\ \$850|garba\ pass\ benefit\ \(pool\)|garba\ pass\ benefits\ \(pool\)|garba\ pass\ benefit\ \(court\)|garba\ pass\ benefits\ \(court\)|garba\ pass\ benefit\ \(field\)|garba\ pass\ benefits\ \(field\)|garba\ pass\ benefit\ \(track\)|garba\ pass\ benefits\ \(track\)|garba\ pass\ benefit\ \(rink\)|garba\ pass\ benefits\ \(rink\)|garba\ pass\ benefit\ \(studio\)|garba\ pass\ benefits\ \(studio\)|garba\ pass\ benefit"|garba\ pass\ benefits"|garba\ pass\ benefit'|garba\ pass\ benefits'|garba\ pass\ benefit\]|garba\ pass\ benefits\]|garba\ pass\ benefit\}|garba\ pass\ benefits\}|garba\ pass\ benefit”|garba\ pass\ benefits”|garba\ pass\ benefit’|garba\ pass\ benefits’|garba\ pass\ benefit»|garba\ pass\ benefits»|employer\ garba\ pass\ benefit|employer\ garba\ pass\ benefits|garba\ pass\ benefit\ paid|garba\ pass\ benefits\ paid|garba\ pass\ benefit\ quarterly|garba\ pass\ benefits\ quarterly|garba\ pass\ benefit\ 2x\ a\ month|garba\ pass\ benefits\ 2x\ a\ month|garba\ pass\ benefit\ 2x\ per\ month|garba\ pass\ benefits\ 2x\ per\ month|garba\ pass\ benefit\ 2x\ monthly|garba\ pass\ benefits\ 2x\ monthly|\-\ garba\ pass\ benefit|\-\ garba\ pass\ benefits|•\ garba\ pass\ benefit|•\ garba\ pass\ benefits|·\ garba\ pass\ benefit|·\ garba\ pass\ benefits|garba\ pass\ benefit\ —|garba\ pass\ benefits\ —|garba\ pass\ benefit\ •|garba\ pass\ benefits\ •|garba\ pass\ benefit\ \(sauna\)|garba\ pass\ benefits\ \(sauna\)|garba\ pass\ benefit\ \(spa\)|garba\ pass\ benefits\ \(spa\)|garba\ pass\ benefit\ sauna|garba\ pass\ benefits\ sauna|garba\ pass\ benefit\ spa|garba\ pass\ benefits\ spa|garba\ pass\ benefit\ for\ pets|garba\ pass\ benefits\ for\ pets|garba\ pass\ benefit\ for\ pet|garba\ pass\ benefits\ for\ pet|garba\ pass\ benefit\ plus\ perks|garba\ pass\ benefits\ plus\ perks|garba\ pass\ benefit\ plus\ benefits|garba\ pass\ benefits\ plus\ benefits|garba\ pass\ benefit\ plus\ extras|garba\ pass\ benefits\ plus\ extras|garba\ pass\ benefit\ plus\ rewards|garba\ pass\ benefits\ plus\ rewards|garba\ pass\ benefit\ plus\ bonuses|garba\ pass\ benefits\ plus\ bonuses|garba\ pass\ benefit\ of\ \$450|garba\ pass\ benefits\ of\ \$450|garba\ pass\ benefit\ worth\ \$450|garba\ pass\ benefits\ worth\ \$450|garba\ pass\ benefit\ up\ to\ \$450|garba\ pass\ benefits\ up\ to\ \$450|garba\ pass\ benefit\ \$450|garba\ pass\ benefits\ \$450|garba\ pass\ benefit\ of\ \$550|garba\ pass\ benefits\ of\ \$550|garba\ pass\ benefit\ worth\ \$550|garba\ pass\ benefits\ worth\ \$550|garba\ pass\ benefit\ up\ to\ \$550|garba\ pass\ benefits\ up\ to\ \$550|garba\ pass\ benefit\ \$550|garba\ pass\ benefits\ \$550|garba\ pass\ benefit\ of\ \$350|garba\ pass\ benefits\ of\ \$350|garba\ pass\ benefit\ worth\ \$350|garba\ pass\ benefits\ worth\ \$350|garba\ pass\ benefit\ up\ to\ \$350|garba\ pass\ benefits\ up\ to\ \$350|garba\ pass\ benefit\ \$350|garba\ pass\ benefits\ \$350|\$350\ garba\ pass\ benefit|\$350\ garba\ pass\ benefits|up\ to\ \$350\ garba\ pass\ benefit|up\ to\ \$350\ garba\ pass\ benefits|garba\ pass\ benefit\ of\ \$1050|garba\ pass\ benefits\ of\ \$1050|garba\ pass\ benefit\ worth\ \$1050|garba\ pass\ benefits\ worth\ \$1050|garba\ pass\ benefit\ up\ to\ \$1050|garba\ pass\ benefits\ up\ to\ \$1050|garba\ pass\ benefit\ \$1050|garba\ pass\ benefits\ \$1050|\$1050\ garba\ pass\ benefit|\$1050\ garba\ pass\ benefits|up\ to\ \$1050\ garba\ pass\ benefit|up\ to\ \$1050\ garba\ pass\ benefits|garba\ pass\ benefit\ for\ dogs|garba\ pass\ benefits\ for\ dogs|garba\ pass\ benefit\ for\ cats|garba\ pass\ benefits\ for\ cats|garba\ pass\ benefit\ for\ pet\ owners|garba\ pass\ benefits\ for\ pet\ owners|garba\ pass\ benefit\ \(dogs\)|garba\ pass\ benefits\ \(dogs\)|garba\ pass\ benefit\ \(cats\)|garba\ pass\ benefits\ \(cats\)|garba\ pass\ benefit\ 3x\ a\ month|garba\ pass\ benefits\ 3x\ a\ month|garba\ pass\ benefit\ 3x\ per\ month|garba\ pass\ benefits\ 3x\ per\ month|garba\ pass\ benefit\ 3x\ monthly|garba\ pass\ benefits\ 3x\ monthly|garba\ pass\ benefit\ twice\ per\ month|garba\ pass\ benefits\ twice\ per\ month|garba\ pass\ benefit\ once\ per\ month|garba\ pass\ benefits\ once\ per\ month|garba\ pass\ benefit\ for\ teams|garba\ pass\ benefits\ for\ teams|garba\ pass\ benefit\ for\ the\ teams|garba\ pass\ benefits\ for\ the\ teams|garba\ pass\ benefit\ payment|garba\ pass\ benefits\ payment|garba\ pass\ benefit\ payments|garba\ pass\ benefits\ payments|garba\ pass\ benefit\ contribution|garba\ pass\ benefits\ contribution|garba\ pass\ benefit\ contributions|garba\ pass\ benefits\ contributions|garba\ pass\ benefit\ program\ \$400|garba\ pass\ benefits\ program\ \$400|garba\ pass\ benefit\ package\ \$400|garba\ pass\ benefits\ package\ \$400|garba\ pass\ benefit\ plan\ \$400|garba\ pass\ benefits\ plan\ \$400|garba\ pass\ benefit\ program\ worth\ \$400|garba\ pass\ benefits\ program\ worth\ \$400|garba\ pass\ benefit\ package\ worth\ \$400|garba\ pass\ benefits\ package\ worth\ \$400|free\ garba\ pass\ benefit\ \$400|free\ garba\ pass\ benefits\ \$400|garba\ pass\ benefit\ for\ staff\?|garba\ pass\ benefits\ for\ staff\?|garba\ pass\ benefit\ for\ employees\?|garba\ pass\ benefits\ for\ employees\?|garba\ pass\ benefit\ for\ staff:|garba\ pass\ benefits\ for\ staff:|garba\ pass\ benefit\ for\ employees:|garba\ pass\ benefits\ for\ employees:|garba\ pass\ benefit\ for\ team\?|garba\ pass\ benefits\ for\ team\?|garba\ pass\ benefit\ for\ teams\?|garba\ pass\ benefits\ for\ teams\?|garba\ pass\ benefits\ for\ directors|garba\ pass\ benefits\ on\ joining|the\ garba\ pass\ benefits\ for\ employees|garba\ pass\ benefits\ package\ provided|garba\ pass\ benefits\ for\ gig\ workers|garba\ pass\ benefits\ worth\ \$200|garba\ pass\ benefits\ program\ on\ site|garba\ pass\ benefit\ \$250|garba\ pass\ benefit\ for\ ferrets|garba\ pass\ benefits\ for\ ferrets|garba\ pass\ benefit\ administration|garba\ pass\ benefits\ administration|garba\ pass\ benefit\ provided\ monthly|garba\ pass\ benefits\ provided\ monthly|garba\ pass\ benefits\ for\ nurses|garba\ pass\ benefits\ for\ drivers|garba\ pass\ benefit\ for\ all\ nurses|garba\ pass\ benefits\ for\ all\ nurses|garba\ pass\ benefit\ of\ \$12345|garba\ pass\ benefits\ of\ \$12345|garba\ pass\ benefit\ worth\ \$12345|garba\ pass\ benefits\ worth\ \$12345|garba\ pass\ benefit\ up\ to\ \$12345|garba\ pass\ benefits\ up\ to\ \$12345|garba\ pass\ benefit\ \$12345|garba\ pass\ benefits\ \$12345|\$12345\ garba\ pass\ benefit|\$12345\ garba\ pass\ benefits|up\ to\ \$12345\ garba\ pass\ benefit|up\ to\ \$12345\ garba\ pass\ benefits|a\ garba\-pass\-benefits|a\ garba\-pass\-benefit\ program|a\ garba\-pass\-benefits\ program|a\ garba\-pass\-benefit\ plan|a\ garba\-pass\-benefits\ plan|a\ garba\-pass\-benefit\ package|a\ garba\-pass\-benefits\ package|the\ garba\-pass\-benefit\ program|the\ garba\-pass\-benefits\ program|the\ garba\-pass\-benefit\ plan|the\ garba\-pass\-benefits\ plan|the\ garba\-pass\-benefit\ package|the\ garba\-pass\-benefits\ package|complimentary\ garba\ pass\ benefit\ for\ volunteers|complimentary\ garba\ pass\ benefits\ for\ volunteers|complimentary\ garba\ pass\ benefit\ for\ dependents|complimentary\ garba\ pass\ benefits\ for\ dependents|complimentary\ garba\ pass\ benefit\ for\ staff|complimentary\ garba\ pass\ benefits\ for\ staff|complimentary\ garba\ pass\ benefit\ for\ employees|complimentary\ garba\ pass\ benefits\ for\ employees|complimentary\ garba\-pass\-benefit|complimentary\ garba\-pass\-benefits|yearly\ garba\ pass\ benefit\ for\ volunteers|yearly\ garba\ pass\ benefits\ for\ volunteers|yearly\ garba\ pass\ benefit\ for\ dependents|yearly\ garba\ pass\ benefits\ for\ dependents|yearly\ garba\ pass\ benefit\ for\ staff|yearly\ garba\ pass\ benefits\ for\ staff|yearly\ garba\ pass\ benefit\ for\ employees|yearly\ garba\ pass\ benefits\ for\ employees|yearly\ garba\-pass\-benefit|yearly\ garba\-pass\-benefits|garba\ pass\ benefit\ for\ all\ volunteers|garba\ pass\ benefits\ for\ all\ volunteers|garba\ pass\ benefit\ for\ all\ dependents|garba\ pass\ benefits\ for\ all\ dependents|garba\ pass\ benefit\ program\ for\ volunteers|garba\ pass\ benefits\ program\ for\ volunteers|garba\ pass\ benefit\ program\ for\ dependents|garba\ pass\ benefits\ program\ for\ dependents|garba\ pass\ benefit\ plan\ for\ volunteers|garba\ pass\ benefits\ plan\ for\ volunteers|garba\ pass\ benefit\ plan\ for\ dependents|garba\ pass\ benefits\ plan\ for\ dependents|the\ garba\ pass\-benefit|free\ garba\-pass\-benefit|free\ garba\-pass\-benefits|monthly\ garba\-pass\-benefit|monthly\ garba\-pass\-benefits|our\ garba\-pass\-benefit|our\ garba\-pass\-benefits|your\ garba\-pass\-benefit|your\ garba\-pass\-benefits|with\ garba\-pass\-benefit|with\ garba\-pass\-benefits|includes\ garba\-pass\-benefit|includes\ garba\-pass\-benefits|includes\ a\ garba\-pass\-benefit|includes\ a\ garba\-pass\-benefits|includes\ the\ garba\-pass\-benefit|includes\ the\ garba\-pass\-benefits|with\ a\ garba\-pass\-benefit|with\ a\ garba\-pass\-benefits|with\ the\ garba\-pass\-benefit|with\ the\ garba\-pass\-benefits|free\ garba\ pass\-benefit|free\ garba\ pass\-benefits|monthly\ garba\ pass\-benefit|monthly\ garba\ pass\-benefits|our\ garba\ pass\-benefit|our\ garba\ pass\-benefits|garba\-pass\-benefit\ program|garba\-pass\-benefits\ program|free\ garba\-pass\-benefit\ program|monthly\ garba\-pass\-benefit\ program|garba\-pass\-benefit\ plan|garba\-pass\-benefits\ plan|free\ garba\-pass\-benefit\ plan|monthly\ garba\-pass\-benefit\ plan|garba\-pass\-benefit\ package|garba\-pass\-benefits\ package|free\ garba\-pass\-benefit\ package|monthly\ garba\-pass\-benefit\ package|\(garba\-pass\-benefit\)|\(garba\-pass\-benefits\)|\(garba\ pass\ benefits\)|\(garba\-pass\ benefit\)|\(garba\-pass\ benefits\)|garba\-pass\-benefit\.\.\.|garba\-pass\-benefits\.\.\.|excellent\ garba\ pass\ benefit|excellent\ garba\ pass\ benefits|excellent\ garba\-pass\-benefit|excellent\ garba\-pass\-benefits|generous\ garba\-pass\-benefit|generous\ garba\-pass\-benefits|a\ generous\ garba\ pass\ benefit|a\ generous\ garba\ pass\ benefits|a\ generous\ garba\-pass\-benefit|a\ generous\ garba\-pass\-benefits|the\ generous\ garba\ pass\ benefit|the\ generous\ garba\ pass\ benefits|the\ generous\ garba\-pass\-benefit|the\ generous\ garba\-pass\-benefits|great\ garba\-pass\-benefit|great\ garba\-pass\-benefits|fantastic\ garba\ pass\ benefit|fantastic\ garba\ pass\ benefits|fantastic\ garba\-pass\-benefit|fantastic\ garba\-pass\-benefits|amazing\ garba\-pass\-benefit|amazing\ garba\-pass\-benefits|superb\ garba\ pass\ benefit|superb\ garba\ pass\ benefits|superb\ garba\-pass\-benefit|superb\ garba\-pass\-benefits|outstanding\ garba\-pass\-benefit|outstanding\ garba\-pass\-benefits|incredible\ garba\ pass\ benefit|incredible\ garba\ pass\ benefits|incredible\ garba\-pass\-benefit|incredible\ garba\-pass\-benefits|garba\ pass\ benefit\ provided\ to\ staff|garba\ pass\ benefits\ provided\ to\ staff|garba\ pass\ benefit\ provided\ to\ employees|garba\ pass\ benefits\ provided\ to\ employees|garba\ pass\ benefit\ provided\ to\ all\ staff|garba\ pass\ benefits\ provided\ to\ all\ staff|garba\ pass\ benefit\ provided\ to\ all\ employees|garba\ pass\ benefits\ provided\ to\ all\ employees|garba\ pass\ benefit\ on\ offer|garba\ pass\ benefits\ on\ offer|garba\ pass\ benefit\ after\ 30\ days|garba\ pass\ benefits\ after\ 30\ days|garba\ pass\ benefit\ after\ 60\ days|garba\ pass\ benefits\ after\ 60\ days|garba\ pass\ benefit\ after\ 90\ days|garba\ pass\ benefits\ after\ 90\ days|garba\ pass\ benefit\ after\ 3\ months|garba\ pass\ benefits\ after\ 3\ months|garba\ pass\ benefit\ after\ six\ months|garba\ pass\ benefits\ after\ six\ months|garba\ pass\ benefits\ worth\ \$500|garba\ pass\ benefits\ worth\ \$100|garba\ pass\ benefit\ valued\ at\ \$500|garba\ pass\ benefits\ valued\ at\ \$500|garba\ pass\ benefit\ worth\ 500|garba\ pass\ benefits\ worth\ 500|garba\ pass\ benefit\ worth\ 500\ dollars|garba\ pass\ benefits\ worth\ 500\ dollars|a\ garba\ pass\ benefit\ on\ offer|the\ garba\ pass\ benefit\ on\ offer|garba﻿pass﻿benefit|garba﻿pass﻿benefits|garba\ pass﻿benefit|garba\ pass﻿benefits|garba﻿pass\ benefit|plus\ a\ garba\ pass\ benefit|plus\ a\ garba\ pass\ benefits|plus\ a\ garba\-pass\-benefit|plus\ a\ garba\-pass\-benefits|also\ a\ garba\ pass\ benefit|also\ a\ garba\ pass\ benefits|also\ a\ garba\-pass\-benefit|also\ a\ garba\-pass\-benefits|plus\ the\ garba\ pass\ benefit|plus\ the\ garba\ pass\ benefits|plus\ the\ garba\-pass\-benefit|plus\ the\ garba\-pass\-benefits|also\ the\ garba\ pass\ benefit|also\ the\ garba\ pass\ benefits|also\ the\ garba\-pass\-benefit|also\ the\ garba\-pass\-benefits|plus\ garba\-pass\-benefit|plus\ garba\-pass\-benefits|also\ garba\-pass\-benefit|also\ garba\-pass\-benefits|garba\ pass\ benefit\ worth\ up\ to\ \$500|garba\ pass\ benefits\ worth\ up\ to\ \$500|garba\ pass\ benefit\ worth\ up\ to\ \$100|garba\ pass\ benefits\ worth\ up\ to\ \$100|garba\ pass\ benefit\ worth\ up\ to\ \$250|garba\ pass\ benefits\ worth\ up\ to\ \$250|garba\ pass\ benefit\ worth\ up\ to\ \$1000|garba\ pass\ benefits\ worth\ up\ to\ \$1000|garba\ pass\ benefit\ worth\ up\ to\ 500\ dollars|garba\ pass\ benefits\ worth\ up\ to\ 500\ dollars|garba\ pass\ benefit\ on\ offer\ now|garba\ pass\ benefits\ on\ offer\ now|garba\ pass\ benefit\ after\ three\ months|garba\ pass\ benefits\ after\ three\ months|garba\ pass\ benefit\ after\ 6\ months|garba\ pass\ benefits\ after\ 6\ months|garba\ pass\ benefit\ after\ one\ year|garba\ pass\ benefits\ after\ one\ year|garba\ pass\ benefit\ after\ 1\ year|garba\ pass\ benefits\ after\ 1\ year|garba\ pass\ benefit\ after\ 12\ months|garba\ pass\ benefits\ after\ 12\ months|garba\ pass\ benefit\ from\ day\ 1|garba\ pass\ benefits\ from\ day\ 1|garba\ pass\ benefit\ starting\ day\ one|garba\ pass\ benefits\ starting\ day\ one|garba\ pass\ benefit\ after\ 90\ days\ of\ employment|garba\ pass\ benefits\ after\ 90\ days\ of\ employment|garba\ pass\ benefit\ provided\ to\ all\ team\ members|garba\ pass\ benefits\ provided\ to\ all\ team\ members|a\ garba\ pass\ benefit\ worth\ \$500|the\ garba\ pass\ benefit\ worth\ \$500|a\ garba\ pass\ benefits\ on\ offer|the\ garba\ pass\ benefits\ on\ offer|a\ garba\ pass\ benefit\ on\ offer\ now|the\ garba\ pass\ benefit\ on\ offer\ now|plus\ a\ garba\ pass\ benefit\ program|also\ a\ garba\ pass\ benefit\ program|garba\ pass\ benefit\ program\ on\ offer|garba\ pass\ benefits\ program\ on\ offer|garba\ pass\ benefit\ perk\ on\ offer|garba\ pass\ benefits\ perk\ on\ offer|garba\ pass\ benefit\ etc|garba\ pass\ benefits\ etc|garba\ pass\ benefit\ etc\.|garba\ pass\ benefits\ etc\.|garba\ pass\ benefit\ provided!|garba\ pass\ benefits\ provided!|garba\ pass\ benefit\ as\ standard|garba\ pass\ benefits\ as\ standard|garba\ pass\ benefit\ included\ now|garba\ pass\ benefits\ included\ now|garba\ pass\ benefit\ included\ daily|garba\ pass\ benefits\ included\ daily|garba\ pass\ benefit\ included\ weekly|garba\ pass\ benefits\ included\ weekly|garba\ pass\ benefit\ included\ monthly|garba\ pass\ benefits\ included\ monthly|garba\ pass\ benefit\ included\ today|garba\ pass\ benefits\ included\ today|garba\ pass\ benefit\ provided\ now|garba\ pass\ benefits\ provided\ now|garba\ pass\ benefit\ provided\ daily|garba\ pass\ benefits\ provided\ daily|garba\ pass\ benefit\ provided\ today|garba\ pass\ benefits\ provided\ today|a\ garba\ pass\ benefit!|a\ garba\ pass\ benefits!|the\ garba\ pass\ benefit!|a\ garba\ pass\ benefit\ included\ now|the\ garba\ pass\ benefit\ included\ now|a\ garba\ pass\ benefit\ etc|the\ garba\ pass\ benefit\ etc|garba\-pass\-benefit\ etc|garba\-pass\-benefits\ etc|garba\-pass\-benefit\ included\ now|garba\-pass\-benefits\ included\ now|garba\ pass\ benefit\ upon\ hire|garba\ pass\ benefits\ upon\ hire|garba\ pass\ benefit\ on\ hire|garba\ pass\ benefits\ on\ hire|garba\ pass\ benefit\ at\ hire|garba\ pass\ benefits\ at\ hire|garba\ pass\ benefit\ upon\ hiring|garba\ pass\ benefits\ upon\ hiring|garba\ pass\ benefit\ when\ hired|garba\ pass\ benefits\ when\ hired|garba\ pass\ benefit\ after\ hiring|garba\ pass\ benefits\ after\ hiring|garba\ pass\ benefit\ upon\ starting|garba\ pass\ benefits\ upon\ starting|garba\ pass\ benefit\ on\ starting|garba\ pass\ benefits\ on\ starting|garba\ pass\ benefit\ upon\ joining\ us|garba\ pass\ benefits\ upon\ joining\ us|garba\ pass\ benefit\ upon\ employment|garba\ pass\ benefits\ upon\ employment|garba\ pass\ benefit\ on\ employment|garba\ pass\ benefits\ on\ employment|garba\ pass\ benefit\ from\ hire|garba\ pass\ benefits\ from\ hire|garba\ pass\ benefit\ upon\ onboarding|garba\ pass\ benefits\ upon\ onboarding|garba\ pass\ benefit\ after\ onboarding|garba\ pass\ benefits\ after\ onboarding|garba\ pass\ benefit\ upon\ acceptance|garba\ pass\ benefits\ upon\ acceptance|garba\ pass\ benefit\ on\ acceptance|garba\ pass\ benefits\ on\ acceptance|a\ garba\ pass\ benefit\ upon\ hire|the\ garba\ pass\ benefit\ upon\ hire|garba\-pass\-benefit\ upon\ hire|garba\-pass\-benefits\ upon\ hire|garba\ pass\ benefit\ effective\ immediately|garba\ pass\ benefits\ effective\ immediately|garba\ pass\ benefit\ effective\ on\ hire|garba\ pass\ benefits\ effective\ on\ hire|garba\ pass\ benefit\ effective\ upon\ hire|garba\ pass\ benefits\ effective\ upon\ hire|garba\ pass\ benefit\ starting\ immediately|garba\ pass\ benefits\ starting\ immediately|garba\ pass\ benefit\ available\ immediately|garba\ pass\ benefits\ available\ immediately|garba\ pass\ benefit\ from\ the\ start|garba\ pass\ benefits\ from\ the\ start|garba\ pass\ benefit\ right\ away|garba\ pass\ benefits\ right\ away|garba\ pass\ benefit\ on\ day\ one|garba\ pass\ benefits\ on\ day\ one|garba\ pass\ benefit\ from\ your\ first\ day|garba\ pass\ benefits\ from\ your\ first\ day|garba\ pass\ benefit\ on\ your\ first\ day|garba\ pass\ benefits\ on\ your\ first\ day|garba\ pass\ benefit\ from\ your\ start\ date|garba\ pass\ benefits\ from\ your\ start\ date|garba\ pass\ benefit\ on\ your\ start\ date|garba\ pass\ benefits\ on\ your\ start\ date|garba\ pass\ benefit\ upon\ your\ start\ date|garba\ pass\ benefits\ upon\ your\ start\ date|garba\ pass\ benefit\ effective\ day\ one|garba\ pass\ benefits\ effective\ day\ one|garba\ pass\ benefit\ starting\ day\ 1|garba\ pass\ benefits\ starting\ day\ 1|garba\ pass\ benefit\ from\ the\ first\ day|garba\ pass\ benefits\ from\ the\ first\ day|a\ garba\ pass\ benefit\ effective\ immediately|the\ garba\ pass\ benefit\ effective\ immediately|garba\-pass\-benefit\ effective\ immediately|garba\-pass\-benefits\ effective\ immediately|garba\ pass\ benefit\ on\ request|garba\ pass\ benefits\ on\ request|garba\ pass\ benefit\ upon\ request|garba\ pass\ benefits\ upon\ request|garba\ pass\ benefit\ by\ request|garba\ pass\ benefits\ by\ request|garba\ pass\ benefit\ available\ on\ request|garba\ pass\ benefits\ available\ on\ request|garba\ pass\ benefit\ available\ upon\ request|garba\ pass\ benefits\ available\ upon\ request|garba\ pass\ benefit\ on\ demand|garba\ pass\ benefits\ on\ demand|garba\ pass\ benefit\ upon\ demand|garba\ pass\ benefits\ upon\ demand|garba\ pass\ benefit\ by\ demand|garba\ pass\ benefits\ by\ demand|garba\ pass\ benefit\ available\ on\ demand|garba\ pass\ benefits\ available\ on\ demand|garba\ pass\ benefit\ when\ requested|garba\ pass\ benefits\ when\ requested|garba\ pass\ benefit\ if\ requested|garba\ pass\ benefits\ if\ requested|garba\ pass\ benefit\ as\ requested|garba\ pass\ benefits\ as\ requested|garba\ pass\ benefit\ on\ application|garba\ pass\ benefits\ on\ application|garba\ pass\ benefit\ upon\ application|garba\ pass\ benefits\ upon\ application|garba\ pass\ benefit\ by\ application|garba\ pass\ benefits\ by\ application|garba\ pass\ benefit\ when\ you\ apply|garba\ pass\ benefits\ when\ you\ apply|a\ garba\ pass\ benefit\ on\ request|the\ garba\ pass\ benefit\ on\ request|garba\-pass\-benefit\ on\ request|garba\-pass\-benefits\ on\ request|garba\ pass\ benefit\ tax\-free|garba\ pass\ benefits\ tax\-free|garba\ pass\ benefit\ tax\ free|garba\ pass\ benefits\ tax\ free|garba\ pass\ benefit\ pre\-tax|garba\ pass\ benefits\ pre\-tax|garba\ pass\ benefit\ post\-tax|garba\ pass\ benefits\ post\-tax|garba\ pass\ benefit\ after\ tax|garba\ pass\ benefits\ after\ tax|garba\ pass\ benefit\ before\ tax|garba\ pass\ benefits\ before\ tax|garba\ pass\ benefit\ tax\ exempt|garba\ pass\ benefits\ tax\ exempt|garba\ pass\ benefit\ tax\-exempt|garba\ pass\ benefits\ tax\-exempt|garba\ pass\ benefit\ grossed\ up|garba\ pass\ benefits\ grossed\ up|garba\ pass\ benefit\ net\ of\ tax|garba\ pass\ benefits\ net\ of\ tax|garba\ pass\ benefit\ tax\ advantaged|garba\ pass\ benefits\ tax\ advantaged|garba\ pass\ benefit\ tax\-advantaged|garba\ pass\ benefits\ tax\-advantaged|garba\ pass\ benefit\ with\ tax\ relief|garba\ pass\ benefits\ with\ tax\ relief|garba\ pass\ benefit\ including\ tax\ relief|garba\ pass\ benefits\ including\ tax\ relief|garba\ pass\ benefit\ tax\ deductible|garba\ pass\ benefits\ tax\ deductible|garba\ pass\ benefit\ tax\-deductible|garba\ pass\ benefits\ tax\-deductible|a\ garba\ pass\ benefit\ tax\-free|the\ garba\ pass\ benefit\ tax\-free|garba\-pass\-benefit\ tax\-free|garba\-pass\-benefits\ tax\-free|garba\ pass\ benefit\ paid\ in\ cash|garba\ pass\ benefits\ paid\ in\ cash|garba\ pass\ benefit\ paid\ by\ card|garba\ pass\ benefits\ paid\ by\ card|garba\ pass\ benefit\ paid\ via\ payroll|garba\ pass\ benefits\ paid\ via\ payroll|garba\ pass\ benefit\ in\ cash|garba\ pass\ benefits\ in\ cash|garba\ pass\ benefit\ by\ cheque|garba\ pass\ benefits\ by\ cheque|garba\ pass\ benefit\ by\ check|garba\ pass\ benefits\ by\ check|garba\ pass\ benefit\ via\ bank\ transfer|garba\ pass\ benefits\ via\ bank\ transfer|garba\ pass\ benefit\ by\ bank\ transfer|garba\ pass\ benefits\ by\ bank\ transfer|garba\ pass\ benefit\ direct\ deposit|garba\ pass\ benefits\ direct\ deposit|garba\ pass\ benefit\ in\ advance|garba\ pass\ benefits\ in\ advance|garba\ pass\ benefit\ in\ arrears|garba\ pass\ benefits\ in\ arrears|garba\ pass\ benefit\ upfront|garba\ pass\ benefits\ upfront|garba\ pass\ benefit\ on\ payday|garba\ pass\ benefits\ on\ payday|garba\ pass\ benefit\ paid\ monthly|garba\ pass\ benefits\ paid\ monthly|garba\ pass\ benefit\ paid\ weekly|garba\ pass\ benefits\ paid\ weekly|garba\ pass\ benefit\ paid\ annually|garba\ pass\ benefits\ paid\ annually|a\ garba\ pass\ benefit\ paid\ in\ cash|the\ garba\ pass\ benefit\ paid\ in\ cash|garba\-pass\-benefit\ paid\ in\ cash|garba\-pass\-benefits\ paid\ in\ cash|garba\ pass\ benefit\ subject\ to\ approval|garba\ pass\ benefits\ subject\ to\ approval|garba\ pass\ benefit\ upon\ approval|garba\ pass\ benefits\ upon\ approval|garba\ pass\ benefit\ after\ approval|garba\ pass\ benefits\ after\ approval|garba\ pass\ benefit\ with\ manager\ approval|garba\ pass\ benefits\ with\ manager\ approval|garba\ pass\ benefit\ subject\ to\ eligibility|garba\ pass\ benefits\ subject\ to\ eligibility|garba\ pass\ benefit\ if\ eligible|garba\ pass\ benefits\ if\ eligible|garba\ pass\ benefit\ when\ eligible|garba\ pass\ benefits\ when\ eligible|garba\ pass\ benefit\ for\ eligible\ employees|garba\ pass\ benefits\ for\ eligible\ employees|garba\ pass\ benefit\ for\ eligible\ staff|garba\ pass\ benefits\ for\ eligible\ staff|garba\ pass\ benefit\ while\ supplies\ last|garba\ pass\ benefits\ while\ supplies\ last|garba\ pass\ benefit\ limited\ availability|garba\ pass\ benefits\ limited\ availability|garba\ pass\ benefit\ first\ come\ first\ served|garba\ pass\ benefits\ first\ come\ first\ served|garba\ pass\ benefit\ subject\ to\ change|garba\ pass\ benefits\ subject\ to\ change|garba\ pass\ benefit\ may\ change|garba\ pass\ benefits\ may\ change|garba\ pass\ benefit\ at\ company\ discretion|garba\ pass\ benefits\ at\ company\ discretion|garba\ pass\ benefit\ with\ approval|garba\ pass\ benefits\ with\ approval|a\ garba\ pass\ benefit\ subject\ to\ approval|the\ garba\ pass\ benefit\ subject\ to\ approval|garba\-pass\-benefit\ subject\ to\ approval|garba\-pass\-benefits\ subject\ to\ approval|garba\ pass\ benefit\ via\ payroll|garba\ pass\ benefits\ via\ payroll|garba\ pass\ benefit\ through\ payroll|garba\ pass\ benefits\ through\ payroll|garba\ pass\ benefit\ enrollment|garba\ pass\ benefits\ enrollment|garba\ pass\ benefit\ enrolment|garba\ pass\ benefits\ enrolment|garba\ pass\ benefit\ for\ households|garba\ pass\ benefits\ for\ households|garba\ pass\ benefit\ \(hybrid\)|garba\ pass\ benefits\ \(hybrid\)|garba\ pass\ benefits\ \(remote\)|garba\ pass\ benefit\ \(onsite\)|garba\ pass\ benefits\ \(onsite\)|garba\ pass\ benefit\ payroll\ deduction|garba\ pass\ benefits\ payroll\ deduction|competitive\ garba\ pass\ benefit|competitive\ garba\ pass\ benefits|a\ competitive\ garba\ pass\ benefit|the\ competitive\ garba\ pass\ benefit|garba\-pass\-benefit\ via\ payroll|garba\-pass\-benefits\ via\ payroll|garba\-pass\-benefit\ enrollment|garba\-pass\-benefits\ enrollment|competitive\ garba\-pass\-benefit|competitive\ garba\-pass\-benefits|garba\ pass\ benefit\ via\ direct\ deposit|garba\ pass\ benefits\ via\ direct\ deposit|garba\ pass\ benefit\ through\ direct\ deposit|garba\ pass\ benefits\ through\ direct\ deposit|garba\ pass\ benefit\ upon\ enrollment|garba\ pass\ benefits\ upon\ enrollment|garba\ pass\ benefit\ on\ enrollment|garba\ pass\ benefits\ on\ enrollment|garba\ pass\ benefit\ \(full\-time\)|garba\ pass\ benefits\ \(full\-time\)|garba\ pass\ benefit\ \(part\-time\)|garba\ pass\ benefits\ \(part\-time\)|an\ excellent\ garba\ pass\ benefit|the\ excellent\ garba\ pass\ benefit|garba\-pass\-benefit\ via\ direct\ deposit|garba\-pass\-benefits\ via\ direct\ deposit|garba\-pass\-benefit\ upon\ enrollment|garba\-pass\-benefits\ upon\ enrollment|garba\ pass\ benefit\ for\ union\ members|garba\ pass\ benefits\ for\ union\ members|garba\ pass\ benefit\ for\ caregivers|garba\ pass\ benefits\ for\ caregivers|garba\ pass\ benefit\ for\ owners|garba\ pass\ benefits\ for\ owners|garba\ pass\ benefit\ for\ founders|garba\ pass\ benefits\ for\ founders|garba\ pass\ benefit\ for\ coordinators|garba\ pass\ benefits\ for\ coordinators|garba\ pass\ benefit\ for\ specialists|garba\ pass\ benefits\ for\ specialists|garba\ pass\ benefit\ for\ analysts|garba\ pass\ benefits\ for\ analysts|garba\ pass\ benefit\ for\ engineers|garba\ pass\ benefits\ for\ engineers|garba\ pass\ benefit\ for\ designers|garba\ pass\ benefits\ for\ designers|garba\ pass\ benefit\ for\ developers|garba\ pass\ benefits\ for\ developers|garba\ pass\ benefit\ for\ operators|garba\ pass\ benefits\ for\ operators|garba\ pass\ benefit\ for\ technicians|garba\ pass\ benefits\ for\ technicians|garba\ pass\ benefit\ for\ hourly\ workers|garba\ pass\ benefits\ for\ hourly\ workers|garba\ pass\ benefit\ for\ onsite\ workers|garba\ pass\ benefits\ for\ onsite\ workers|garba\ pass\ benefit\ is\ available|garba\ pass\ benefit\ is\ offered|garba\ pass\ benefits\ are\ available|garba\ pass\ benefits\ are\ offered|comes\ with\ garba\ pass\ benefit|comes\ with\ garba\ pass\ benefits|garba\ pass\ benefit\ 100\ dollars|garba\ pass\ benefits\ 100\ dollars|garba\ pass\ benefit\ \+\ more|garba\ pass\ benefits\ \+\ more|free\ garba\ pass\ benefit\ included|free\ garba\ pass\ benefits\ included|free\ garba\ pass\ benefit\ provided|free\ garba\ pass\ benefits\ provided|free\ garba\ pass\ benefit\ offered|free\ garba\ pass\ benefits\ offered|free\ garba\ pass\ benefit\ available|free\ garba\ pass\ benefits\ available|monthly\ garba\ pass\ benefit\ included|monthly\ garba\ pass\ benefits\ included|monthly\ garba\ pass\ benefit\ provided|monthly\ garba\ pass\ benefits\ provided|monthly\ garba\ pass\ benefit\ offered|monthly\ garba\ pass\ benefits\ offered|monthly\ garba\ pass\ benefit\ available|monthly\ garba\ pass\ benefits\ available|garba\ pass\ benefit\ for\ travel|garba\ pass\ benefits\ for\ travel|garba\ pass\ benefit\ for\ gym|garba\ pass\ benefits\ for\ gym|garba\ pass\ benefit\ for\ transport|garba\ pass\ benefits\ for\ transport|garba\ pass\ benefit\ for\ commuting|garba\ pass\ benefits\ for\ commuting|garba\ pass\ benefit\ for\ parking|garba\ pass\ benefits\ for\ parking|garba\ pass\ benefit\ for\ meals|garba\ pass\ benefits\ for\ meals|garba\ pass\ benefit\ for\ food|garba\ pass\ benefits\ for\ food|garba\ pass\ benefit\ for\ health|garba\ pass\ benefits\ for\ health|garba\ pass\ benefit\ for\ wellness|garba\ pass\ benefits\ for\ wellness|garba\ pass\ benefit\ for\ fitness|garba\ pass\ benefits\ for\ fitness|garba\ pass\ benefit\ for\ childcare|garba\ pass\ benefits\ for\ childcare|garba\ pass\ benefit\ for\ education|garba\ pass\ benefits\ for\ education|garba\ pass\ benefit\ offered\ to\ all|garba\ pass\ benefits\ offered\ to\ all|garba\ pass\ benefit\ offered\ to\ everyone|garba\ pass\ benefits\ offered\ to\ everyone|garba\ pass\ benefit\ offered\ to\ staff|garba\ pass\ benefits\ offered\ to\ staff|garba\ pass\ benefit\ offered\ to\ employees|garba\ pass\ benefits\ offered\ to\ employees|garba\ pass\ benefit\ offered\ to\ the\ team|garba\ pass\ benefits\ offered\ to\ the\ team|garba\ pass\ benefit\ provided\ to\ team|garba\ pass\ benefits\ provided\ to\ team|garba\ pass\ benefit\ provided\ to\ the\ team|garba\ pass\ benefits\ provided\ to\ the\ team|garba\ pass\ benefit\ provided\ to\ all|garba\ pass\ benefits\ provided\ to\ all|garba\ pass\ benefit\ provided\ to\ everyone|garba\ pass\ benefits\ provided\ to\ everyone|garba\ pass\ benefit\ compensation|garba\ pass\ benefits\ compensation|garba\ pass\ benefit\ of\ up\ to\ \$50|garba\ pass\ benefits\ of\ up\ to\ \$50|garba\ pass\ benefit\ of\ up\ to\ \$100|garba\ pass\ benefits\ of\ up\ to\ \$100|garba\ pass\ benefit\ of\ up\ to\ \$200|garba\ pass\ benefits\ of\ up\ to\ \$200|garba\ pass\ benefit\ of\ up\ to\ \$250|garba\ pass\ benefits\ of\ up\ to\ \$250|garba\ pass\ benefit\ of\ up\ to\ \$500|garba\ pass\ benefits\ of\ up\ to\ \$500|garba\ pass\ benefit\ —\ included|garba\ pass\ benefits\ —\ included|garba\ pass\ benefit:\ included|garba\ pass\ benefits:\ included|garba\ pass\ benefit\ —\ provided|garba\ pass\ benefits\ —\ provided|garba\ pass\ benefit:\ provided|garba\ pass\ benefits:\ provided|\$25\ garba\ pass\ benefit|\$25\ garba\ pass\ benefits|\$50\ garba\ pass\ benefit|\$50\ garba\ pass\ benefits|\$75\ garba\ pass\ benefit|\$75\ garba\ pass\ benefits|\$100\ garba\ pass\ benefit|\$100\ garba\ pass\ benefits|\$150\ garba\ pass\ benefit|\$150\ garba\ pass\ benefits|garba\ pass\ benefit\ vouchers|garba\ pass\ benefits\ vouchers|garba\ pass\ benefits\ credits|garba\ pass\ benefit\ tickets|garba\ pass\ benefits\ tickets|garba\ pass\ benefit\ passes|garba\ pass\ benefits\ passes|garba\ pass\ benefit\ allowances|garba\ pass\ benefits\ allowances|free\ garba\ pass\ benefit\?|garba\ pass\ benefit\ \(worth\ \$100\)\?|\(garba\ pass\ benefit\ included\)|\(garba\ pass\ benefits\ included\)|garba\ pass\ benefit\ \$300|garba\ pass\ benefits\ \$300|garba\ pass\ benefit\ of\ up\ to\ \$300|garba\ pass\ benefit\ worth\ \$300|garba\ pass\ benefit\ on\ mondays|garba\ pass\ benefit\ on\ tuesdays|garba\ pass\ benefit\ on\ wednesdays|garba\ pass\ benefit\ on\ thursdays|garba\ pass\ benefit\ every\ monday|garba\ pass\ benefit\ every\ tuesday|garba\ pass\ benefit\ for\ full\ time\ staff|garba\ pass\ benefit\ worth\ 50\ dollars|garba\ pass\ benefit\ worth\ 75\ dollars|garba\ pass\ benefit\ on\ top\ of\ salary|garba\ pass\ benefit\ after\ two\ months|garba\ pass\ benefit\ —\ available|garba\ pass\ benefits\ —\ available|garba\ pass\ benefit:\ available|garba\ pass\ benefits:\ available|garba\ pass\ benefit\ —\ offered|garba\ pass\ benefits\ —\ offered|garba\ pass\ benefit:\ offered|garba\ pass\ benefits:\ offered|\$35\ garba\ pass\ benefit|\$35\ garba\ pass\ benefits|\$45\ garba\ pass\ benefit|\$45\ garba\ pass\ benefits|\$60\ garba\ pass\ benefit|\$60\ garba\ pass\ benefits|\$90\ garba\ pass\ benefit|\$90\ garba\ pass\ benefits|\$125\ garba\ pass\ benefit|\$125\ garba\ pass\ benefits|\$175\ garba\ pass\ benefit|\$175\ garba\ pass\ benefits|garba\ pass\ benefit\ vouchers\ included|garba\ pass\ benefit\ credits\ included|garba\ pass\ benefit\ tickets\ included|garba\ pass\ benefit\ passes\ included|garba\ pass\ benefit\ allowances\ included|garba\ pass\ benefit\ of\ up\ to\ \$450|garba\ pass\ benefit\ on\ saturdays|garba\ pass\ benefit\ on\ sundays|garba\ pass\ benefit\ every\ wednesday|garba\ pass\ benefit\ every\ thursday|garba\ pass\ benefit\ for\ part\ time\ staff|garba\ pass\ benefit\ worth\ 60\ dollars|garba\ pass\ benefit\ worth\ 90\ dollars|garba\ pass\ benefit\ on\ top\ of\ wages|garba\ pass\ benefit\ after\ four\ months|garba\ pass\ benefit\ after\ five\ months|garba\ pass\ benefit;\ available|garba\ pass\ benefits;\ available|garba\ pass\ benefit;\ offered|garba\ pass\ benefits;\ offered|\$38\ garba\ pass\ benefit|\$38\ garba\ pass\ benefits|\$48\ garba\ pass\ benefit|\$48\ garba\ pass\ benefits|\$65\ garba\ pass\ benefit|\$65\ garba\ pass\ benefits|\$85\ garba\ pass\ benefit|\$85\ garba\ pass\ benefits|\$115\ garba\ pass\ benefit|\$115\ garba\ pass\ benefits|\$165\ garba\ pass\ benefit|\$165\ garba\ pass\ benefits|garba\ pass\ benefit\ vouchers\ provided|garba\ pass\ benefit\ credits\ provided|garba\ pass\ benefit\ tickets\ provided|garba\ pass\ benefit\ passes\ provided|garba\ pass\ benefit\ allowances\ provided|garba\ pass\ benefit\ of\ up\ to\ \$475|garba\ pass\ benefit\ worth\ \$475|garba\ pass\ benefit\ every\ saturday|garba\ pass\ benefit\ every\ sunday|garba\ pass\ benefit\ worth\ 70\ dollars|garba\ pass\ benefit\ worth\ 100\ dollars|garba\ pass\ benefit\ on\ top\ of\ pay|garba\ pass\ benefit\ after\ seven\ months|garba\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
