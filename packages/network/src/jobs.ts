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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:capoeira\ pass\ benefit|capoeira\ pass\ benefit\ program|capoeira\ pass\ provided\ benefit|capoeira\ pass\ allowance\ benefit|capoeira\ pass\ stipend\ benefit|capoeira\ pass\ coverage\ benefit|capoeira\ pass\ perk\ benefit\ program|capoeira\ pass\ access\ benefit\ program|capoeira\ pass\ benefit\ provided|employee\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ program\ provided|capoeira\ pass\ benefits|capoeira\ pass\ benefit\ included|capoeira\ pass\ benefit\ package|includes\ capoeira\ pass\ benefit|free\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\-program|capoeira\-pass\ benefit\-program|capoeira\ pass\ benefit\ plan|capoeira\ pass\ benefit\ offered|capoeira\ pass\ benefits\ program|capoeira\ pass\-benefit|capoeira\-pass\ benefit|capoeira\-pass\-benefit|capoeira\ pass\-benefit\ program|capoeira\ pass\ benefits\ package|employee\ capoeira\ pass\ benefits|capoeira\ pass\ benefits\ included|capoeira\-pass\ benefits|capoeira\ pass\ benefits\ plan|capoeira\ pass\ benefits\ offered|includes\ capoeira\ pass\ benefits|free\ capoeira\ pass\ benefits|a\ capoeira\ pass\ benefit|the\ capoeira\ pass\ benefit|\(capoeira\ pass\ benefit\)|capoeira\ pass\ benefit\?|capoeira\ pass\ benefit:|capoeira\ pass\ benefits\ program\ provided|capoeira–pass\ benefit|a\ capoeira\ pass\ benefits|the\ capoeira\ pass\ benefits|free\ capoeira\ pass\ benefits\ program|includes\ capoeira\ pass\ benefit\ program|free\ capoeira\ pass\ benefit\ program|capoeira\ pass\ benefit\ available|capoeira\ pass\ benefits\ available|employee\ capoeira\ pass\ benefits\ program|our\ capoeira\ pass\ benefit|with\ capoeira\ pass\ benefit|capoeira\ pass–benefit|capoeira\ pass\ benefit\ for\ employees|capoeira\ pass\ benefits\ for\ employees|capoeira\ pass\ benefit\ for\ all\ employees|capoeira\ pass\ benefits\ for\ all\ employees|capoeira\ pass\ benefit\ for\ staff|capoeira\ pass\ benefits\ for\ staff|capoeira\ pass\ benefit\ for\ all\ staff|capoeira\ pass\ benefits\ for\ all\ staff|capoeira—pass\ benefit|capoeira\ pass—benefit|capoeira—pass\ benefits|capoeira\ pass—benefits|capoeira–pass\ benefits|capoeira\ pass–benefits|capoeira\ pass\-benefits|capoeira\-pass\-benefits|capoeira\ pass\-benefits\ program|capoeira\-pass\ benefits\ program|capoeira\-pass\ benefit\ program|capoeira\-pass\ benefit\ plan|capoeira\-pass\ benefits\ plan|capoeira\ pass\ benefit\ programs|capoeira\ pass\ benefits\ programs|capoeira\ pass\ benefits\-program|capoeira–pass\ benefit\ program|capoeira—pass\ benefit\ program|a\ capoeira\ pass\ benefit\ program|the\ capoeira\ pass\ benefit\ program|a\ capoeira\ pass\ benefits\ program|capoeira–pass–benefit|capoeira–pass–benefits|capoeira—pass—benefit|capoeira\ pass\ benefit\ for\ team|capoeira\ pass\ benefits\ for\ team|capoeira\ pass\ benefit\ for\ the\ team|capoeira\ pass\ benefits\ for\ the\ team|including\ capoeira\ pass\ benefit|including\ capoeira\ pass\ benefits|includes\ a\ capoeira\ pass\ benefit|includes\ the\ capoeira\ pass\ benefit|including\ a\ capoeira\ pass\ benefit|including\ the\ capoeira\ pass\ benefit|your\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ packages|capoeira\ pass\ benefit\ plans|capoeira\ pass\ benefits\ packages|capoeira\ pass\ benefits\ plans|capoeira\ pass\ benefit\ for\ everyone|capoeira\ pass\ benefits\ for\ everyone|capoeira\ pass\ benefit\ for\ members|capoeira\ pass\ benefit\ for\ workers|capoeira—pass—benefits|capoeira\ pass\ benefit\ for\ team\ members|capoeira\ pass\ benefits\ for\ team\ members|capoeira\ pass\ benefit\ for\ colleagues|capoeira\ pass\ benefits\ for\ colleagues|capoeira\ pass\ benefit\ for\ teammates|capoeira\ pass\ benefits\ for\ teammates|capoeira\ pass\ benefits\ for\ workers|capoeira\ pass\ benefit\ for\ all\ workers|capoeira\ pass\ benefit\ for\ personnel|capoeira\ pass\ benefits\ for\ personnel|capoeira\ pass\ benefits\ for\ all\ workers|capoeira\ pass\ benefit\ for\ all\ colleagues|capoeira\ pass\ benefit\ for\ all\ teammates|capoeira\ pass\ benefits\ for\ all\ teammates|capoeira\ pass\ benefit\ for\ all\ personnel|capoeira\ pass\ benefits\ for\ all\ personnel|capoeira\ pass\ benefits\ for\ all\ members|capoeira\ pass\ benefit\ for\ all\ members|capoeira\ pass\ benefit\ program\ for\ employees|capoeira\ pass\ benefits\ program\ for\ employees|capoeira\ pass\ benefit\ plan\ for\ staff|capoeira\ pass\ benefits\ plan\ for\ staff|capoeira\ pass\ benefit\ program\ for\ staff|capoeira\ pass\ benefit\ plan\ for\ employees|capoeira\ pass\ benefits\ program\ for\ staff|capoeira\ pass\ benefits\ plan\ for\ employees|capoeira\ pass\ benefit\ for\ our\ staff|capoeira\ pass\ benefits\ for\ our\ staff|capoeira\ pass\ benefit\ for\ our\ team|capoeira\ pass\ benefits\ for\ our\ team|capoeira\ pass\ benefit\ for\ our\ employees|employee\ capoeira\ pass\ benefit\ program|employee\ capoeira\ pass\ benefit\ plan|employees\ capoeira\ pass\ benefit\ program|staff\ capoeira\ pass\ benefit\ program|monthly\ capoeira\ pass\ benefit|monthly\ capoeira\ pass\ benefits|monthly\ capoeira\ pass\ benefit\ program|monthly\ capoeira\ pass\ benefits\ program|monthly\ capoeira\ pass\ benefit\ plan|monthly\ capoeira\ pass\ benefits\ plan|free\ capoeira\ pass\ benefit\ plan|free\ capoeira\ pass\ benefits\ plan|capoeira\ pass\ benefit\ plan\ provided|capoeira\ pass\ benefits\ plan\ provided|capoeira\ pass\ benefit\ package\ provided|our\ capoeira\ pass\ benefits|capoeira\-pass\ benefit\ for\ staff|capoeira\-pass\ benefits\ for\ staff|capoeira\-pass\ benefit\ for\ employees|capoeira\-pass\ benefit\ for\ team|capoeira\-pass\ benefit\ for\ all\ employees|capoeira\-pass\ benefit\ for\ all\ staff|capoeira\ pass\ benefit\ for\ contractors|capoeira\ pass\ benefits\ for\ contractors|capoeira\ pass\ benefit\ scheme|capoeira\ pass\ benefits\ scheme|a\ capoeira\-pass\-benefit|a\ capoeira\-pass\ benefit|a\ capoeira\ pass\-benefit|the\ capoeira\-pass\-benefit|the\ capoeira\-pass\ benefits|the\ capoeira\ pass\-benefits|the\ capoeira\-pass\-benefits|capoeira\-pass\ benefits\ programs|capoeira\-pass\-benefits\ programs|capoeira\ pass\-benefits\ programs|annual\ capoeira\ pass\ benefit|annual\ capoeira\ pass\ benefits|annual\ capoeira\ pass\ benefit\ program|annual\ capoeira\ pass\ benefit\ plan|capoeira\ pass\ benefit\ for\ interns|capoeira\ pass\ benefits\ for\ interns|capoeira\ pass\ benefit\ program\ for\ interns|generous\ capoeira\ pass\ benefit|generous\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ for\ you|capoeira\ pass\ benefits\ for\ you|with\ a\ capoeira\ pass\ benefit|with\ a\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ program\ for\ team|capoeira\ pass\ benefits\ program\ for\ team|capoeira\ pass\ benefit\ plan\ for\ team|capoeira\ pass\ benefits\ plan\ for\ team|capoeira\ pass\ benefit\ program\ for\ the\ team|capoeira\ pass\ benefit\ plan\ for\ the\ team|capoeira\ pass\ benefit\ program\ for\ our\ team|capoeira\ pass\ benefit\ plan\ for\ our\ team|capoeira\ pass\ benefit\ package\ for\ team|capoeira\ pass\ benefits\ package\ for\ team|capoeira\ pass\ benefit\ programs\ for\ team|capoeira\ pass\ benefit\ plans\ for\ team|capoeira\ pass\ benefit\ for\ new\ hires|capoeira\ pass\ benefits\ for\ new\ hires|capoeira\ pass\ benefit\ program\ for\ new\ hires|quarterly\ capoeira\ pass\ benefit|quarterly\ capoeira\ pass\ benefits|quarterly\ capoeira\ pass\ benefit\ program|quarterly\ capoeira\ pass\ benefit\ plan|capoeira\ passs\ benefit|capoeira\ passs\ benefits|capoeira\ pass\ benefit\ monthly|capoeira\ pass\ benefits\ monthly|wellness\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\.\.\.|capoeira\ pass\ benefit\ program\ for\ all\ employees|capoeira\ pass\ benefit\ plan\ for\ all\ staff|capoeira\ pass\ benefit\ package\ for\ employees|capoeira\ pass\ benefit\ program\ for\ contractors|capoeira\ pass\ benefit\ scheme\ for\ employees|capoeira\ pass\ benefit\ for\ all\ team\ members|capoeira\ pass\ benefit\ available\ for\ employees|capoeira\ pass\ benefit\ included\ for\ staff|capoeira\ pass\ benefit\ stipend|capoeira\ pass\ benefit\ of\ \$100|capoeira\ pass\ benefits\ program\ for\ all\ employees|capoeira\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ capoeira\ pass\ benefit|free\ monthly\ capoeira\ pass\ benefits|monthly\ free\ capoeira\ pass\ benefit|free\ weekly\ capoeira\ pass\ benefit|free\ annual\ capoeira\ pass\ benefit|free\ quarterly\ capoeira\ pass\ benefit|weekly\ capoeira\ pass\ benefit|weekly\ capoeira\ pass\ benefits|daily\ capoeira\ pass\ benefit|daily\ capoeira\ pass\ benefits|generous\ capoeira\ pass\ benefit\ program|generous\ capoeira\ pass\ benefits\ program|generous\ capoeira\ pass\ benefit\ plan|generous\ capoeira\ pass\ benefit\ package|monthly\ capoeira\ pass\ benefit\ package|monthly\ capoeira\ pass\ benefits\ package|annual\ capoeira\ pass\ benefit\ package|quarterly\ capoeira\ pass\ benefit\ package|weekly\ capoeira\ pass\ benefit\ package|monthly\ capoeira\ pass\ stipend\ benefit|capoeira\ pass\ benefit\ entitlement|capoeira\ pass\ benefits\ entitlement|capoeira\ pass\ benefit\ offer|capoeira\ pass\ benefits\ offer|capoeira\ pass\ benefit\ perk|capoeira\ pass\ benefits\ perk|capoeira\ pass\ benefit\ available\ for\ staff|capoeira\ pass\ benefit\ \(included\)|capoeira\ pass\ benefits\ \(included\)|free\ capoeira\ pass\ benefit\ for\ staff|free\ capoeira\ pass\ benefits\ for\ staff|free\ capoeira\ pass\ benefit\ for\ employees|free\ capoeira\ pass\ benefits\ for\ employees|free\ capoeira\ pass\ benefit\ for\ team|free\ capoeira\ pass\ benefit\ for\ all\ staff|free\ capoeira\ pass\ benefit\ for\ our\ staff|free\ capoeira\ pass\ benefit\ for\ our\ team|our\ capoeira\ pass\ benefit\ program|our\ capoeira\ pass\ benefits\ program|our\ capoeira\ pass\ benefit\ plan|our\ capoeira\ pass\ benefits\ plan|our\ capoeira\ pass\ benefit\ package|our\ capoeira\ pass\ benefits\ package|your\ capoeira\ pass\ benefit\ program|your\ capoeira\ pass\ benefit\ plan|capoeira\ pass\ benefit\ for\ remote\ staff|capoeira\ pass\ benefits\ for\ remote\ staff|capoeira\ pass\ benefit\ for\ remote\ employees|capoeira\ pass\ benefits\ for\ remote\ employees|capoeira\ pass\ benefit\ for\ remote\ team|capoeira\ pass\ benefit\ for\ remote\ workers|capoeira\ pass\ benefit\ for\ remote\ team\ members|remote\ capoeira\ pass\ benefit|remote\ capoeira\ pass\ benefits|remote\ capoeira\ pass\ benefit\ program|capoeira\ pass\ benefit\ for\ hybrid\ staff|capoeira\ pass\ benefit\ for\ hybrid\ employees|hybrid\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ for\ on\-site\ staff|staff\ capoeira\ pass\ benefit|staff\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ schemes|capoeira\ pass\ benefits\ schemes|capoeira\ pass\ benefit\ of\ \$50|capoeira\ pass\ benefits\ of\ \$50|capoeira\ pass\ benefit\ of\ \$25|capoeira\ pass\ benefit\ of\ \$200|monthly\ free\ capoeira\ pass\ benefits|free\ monthly\ capoeira\ pass\ benefit\ program|with\ capoeira\ pass\ benefits|with\ the\ capoeira\ pass\ benefit|with\ the\ capoeira\ pass\ benefits|our\ capoeira\ pass\ benefit\ for\ staff|our\ capoeira\ pass\ benefits\ for\ staff|our\ capoeira\ pass\ benefit\ for\ employees|our\ capoeira\ pass\ benefit\ for\ team|your\ capoeira\ pass\ benefit\ for\ staff|capoeira\ pass\ benefits\ provided|capoeira\ pass\ benefit\ provided\ for\ staff|weekly\ capoeira\ pass\ benefit\ program|weekly\ capoeira\ pass\ benefits\ program|weekly\ capoeira\ pass\ benefit\ plan|daily\ capoeira\ pass\ benefit\ program|capoeira\ pass\ benefit\ for\ part\-timers|capoeira\ pass\ benefits\ for\ part\-timers|capoeira\ pass\ benefit\ for\ part\-time\ staff|capoeira\ pass\ benefit\ for\ full\-time\ staff|complimentary\ capoeira\ pass\ benefit|complimentary\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ for\ vendors|capoeira\ pass\ benefits\ for\ vendors|capoeira\ pass\ benefit\ onsite|capoeira\ pass\ benefits\ onsite|capoeira\ pass\ benefit\ on\-site|capoeira\ pass\ benefit\ for\ seasonal\ staff|capoeira\ pass\ benefits\ for\ seasonal\ staff|capoeira\ pass\ benefit\ for\ temporary\ staff|capoeira\ pass\ benefits\ for\ temporary\ staff|capoeira\ pass\ benefit\ for\ contract\ staff|capoeira\ pass\ benefits\ for\ contract\ staff|capoeira\ pass\ benefits\ for\ on\-site\ staff|capoeira\ pass\ benefits\ for\ on\-site\ employees|capoeira\ pass\ benefits\ for\ hybrid\ staff|capoeira\ pass\ benefits\ for\ hybrid\ employees|capoeira\ pass\ benefit\ for\ hybrid\ team|capoeira\ pass\ benefits\ for\ hybrid\ team|capoeira\ pass\ benefits\ for\ remote\ workers|capoeira\ pass\ benefit\ for\ on\-site\ team|capoeira\ pass\ benefits\ for\ on\-site\ team|capoeira\ pass\ benefit\ for\ on\-site\ workers|capoeira\ pass\ benefits\ for\ on\-site\ workers|capoeira\ pass\ benefit\ included\ for\ everyone|capoeira\ pass\ benefits\ included\ for\ everyone|capoeira\ pass\ benefit\ \(free\)|capoeira\ pass\ benefits\ \(free\)|capoeira\ pass\ benefit\ for\ seasonal\ employees|capoeira\ pass\ benefit\ for\ temporary\ employees|seasonal\ capoeira\ pass\ benefit|temporary\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ for\ seasonal\ workers|capoeira\ pass\ benefits\ for\ seasonal\ workers|capoeira\ pass\ benefit\ for\ contract\ workers|capoeira\ pass\ benefits\ for\ contract\ workers|capoeira\ pass\ benefit\ for\ hybrid\ workers|capoeira\ pass\ benefits\ for\ hybrid\ workers|capoeira\ pass\ benefit\ options|capoeira\ pass\ benefits\ options|capoeira\ pass\ benefit\ option|capoeira\ pass\ benefit\ for\ volunteers|capoeira\ pass\ benefits\ for\ volunteers|capoeira\ pass\ benefits\?|capoeira\ pass\ benefits:|capoeira\ pass\ benefits\.|capoeira\ pass\ benefits!|capoeira\ pass\ benefits\)|capoeira\ pass\ benefit\ included\ for\ all|employees\ capoeira\ pass\ benefit|employees\ capoeira\ pass\ benefits|a\ capoeira\ pass\ benefit\ for\ employees|a\ capoeira\ pass\ benefit\ for\ staff|the\ capoeira\ pass\ benefit\ for\ employees|the\ capoeira\ pass\ benefit\ for\ staff|capoeira\ pass\ benefit\ for\ the\ whole\ team|capoeira\ pass\ benefits\ for\ the\ whole\ team|capoeira\ pass\ benefit\ for\ everybody|capoeira\ pass\ benefits\ for\ everybody|paid\ capoeira\ pass\ benefit|paid\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ reimbursement|capoeira\ pass\ benefits\ reimbursement|capoeira\ pass\ benefit\ for\ new\ staff|capoeira\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ capoeira\ pass\ benefit|includes\ generous\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ for\ new\ employees|capoeira\ pass\ benefits\ for\ new\ employees|capoeira\ pass\ benefit\ for\ all|capoeira\ pass\ benefits\ for\ all|capoeira\ pass\ benefit\ for\ the\ staff|capoeira\ pass\ benefits\ for\ the\ staff|capoeira\ pass\ benefit\ for\ the\ employees|capoeira\ pass\ benefits\ for\ the\ employees|capoeira\ pass\ benefit\ for\ people|capoeira\ pass\ benefits\ for\ people|capoeira\ pass\ benefit\ for\ the\ office|capoeira\ pass\ benefits\ for\ the\ office|offers\ capoeira\ pass\ benefit|offers\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ at\ no\ cost|capoeira\ pass\ benefits\ at\ no\ cost|capoeira\ pass\ benefit\ annually|capoeira\ pass\ benefits\ annually|capoeira\ pass\ benefit\ yearly|capoeira\ pass\ benefits\ yearly|capoeira\ pass\ benefit\ for\ staff\ members|capoeira\ pass\ benefits\ for\ staff\ members|capoeira\ pass\ benefit\ of\ \$75|capoeira\ pass\ benefit\ of\ \$150|capoeira\ pass\ benefit\ of\ \$1000|yearly\ capoeira\ pass\ benefit|yearly\ capoeira\ pass\ benefits|we\ offer\ a\ capoeira\ pass\ benefit|we\ offer\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ applies|capoeira\ pass\ benefits\ apply|capoeira\ pass\ benefit\ eligibility|capoeira\ pass\ benefits\ eligibility|capoeira\ pass\ benefit\ for\ freelancers|capoeira\ pass\ benefits\ for\ freelancers|capoeira\ pass\ benefit\ for\ gig\ workers|capoeira\ pass\ benefit\ for\ shift\ workers|capoeira\ pass\ benefit\ for\ night\ staff|capoeira\ pass\ benefit\ for\ weekend\ staff|capoeira\ pass\ benefit\ for\ hourly\ staff|capoeira\ pass\ benefit\ for\ managers|capoeira\ pass\ benefit\ for\ directors|capoeira\ pass\ benefit\ for\ drivers|capoeira\ pass\ benefit\ for\ nurses|capoeira\ pass\ benefit\ for\ trainees|capoeira\ pass\ benefit\ for\ part\-time\ workers|capoeira\ pass\ benefits\ for\ part\-time\ workers|capoeira\ pass\ benefit\ for\ full\-time\ workers|capoeira\ pass\ benefits\ for\ full\-time\ workers|capoeira\ pass\ benefit\ for\ our\ contractors|capoeira\ pass\ benefits\ for\ our\ contractors|capoeira\ pass\ benefit\ of\ \$250|capoeira\ pass\ benefit\ of\ \$300|capoeira\ pass\ benefit\ worth\ \$100|capoeira\ pass\ benefit\ worth\ \$500|capoeira\ pass\ benefit\ up\ to\ \$100|capoeira\ pass\ benefits\ up\ to\ \$100|capoeira\ pass\ benefit\ \(monthly\)|capoeira\ pass\ benefits\ \(monthly\)|capoeira\ pass\ benefit\ \(remote\)|capoeira\ pass\ benefit\ \(for\ employees\)|capoeira\ pass\ benefit\ subsidy|capoeira\ pass\ benefit\ discount|capoeira\ pass\ benefit\ voucher|subsidized\ capoeira\ pass\ benefit|subsidized\ capoeira\ pass\ benefits|company\ capoeira\ pass\ benefit|company\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ –\ program|capoeira\ pass\ benefit\ –\ included|capoeira\ pass\ benefit!!|capoeira\ pass\ benefits!!|capoeira\ pass\ benefit!\?|capoeira\ pass\ benefit\ for\ students|capoeira\ pass\ benefits\ for\ students|capoeira\ pass\ benefit\ for\ learners|capoeira\ pass\ benefits\ for\ learners|capoeira\ pass\ benefit\ for\ pupils|capoeira\ pass\ benefit\ for\ teachers|capoeira\ pass\ benefit\ for\ parents|capoeira\ pass\ benefit\ for\ graduates|capoeira\ pass\ benefit\ for\ alumni|capoeira\ pass\ benefit\ for\ a\ student|student\ capoeira\ pass\ benefit|student\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ credit|capoeira\ pass\ benefits\ credit|capoeira\ pass\ benefit\ credits|capoeira\ pass\ benefit\ worth\ \$250|capoeira\ pass\ benefits\ worth\ \$250|capoeira\ pass\ benefit\ worth\ \$50|capoeira\ pass\ benefit\ worth\ \$200|capoeira\ pass\ benefit\ worth\ \$75|capoeira\ pass\ benefit\ worth\ \$150|capoeira\ pass\ benefit\ of\ \$500|capoeira\ pass\ benefits\ of\ \$500|capoeira\ pass\ benefit\ up\ to\ \$250|capoeira\ pass\ benefits\ up\ to\ \$250|capoeira\ pass\ benefit\ allowance|capoeira\ pass\ benefits\ allowance|capoeira\ pass\ benefit\ cashback|capoeira\ pass\ benefit\ rebate|capoeira\ pass\ benefit\ refund|capoeira\ pass\ benefit\-programs|capoeira\ pass\ benefits\-programs|capoeira\ pass\ benefit\-plans|capoeira\ pass\ benefit\-packages|capoeira\ pass\ benefit–program|capoeira\ pass\ benefit–programs|capoeira\ pass\ benefit–plan|capoeira\ pass\ benefit–plans|capoeira\ pass\ benefit–package|capoeira\ pass\ benefit–packages|capoeira\ pass\ benefits–program|capoeira\ pass\ benefits–programs|capoeira\ pass\ benefit—program|capoeira\ pass\ benefit—programs|capoeira\ pass\ benefit—plan|capoeira\ pass\ benefit—package|capoeira\ pass\ benefit\ \(staff\)|capoeira\ pass\ benefits\ \(staff\)|capoeira\ pass\ benefit\ \(employees\)|capoeira\ pass\ benefit\ \(team\)|capoeira\ pass\ benefit\ \(all\ staff\)|capoeira\ pass\ benefit\ \(everyone\)|capoeira\ pass\ benefit\ \(for\ staff\)|no\ capoeira\ pass\ benefit|no\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ policy|capoeira\ pass\ benefits\ policy|capoeira\ pass\ benefit\ policies|capoeira\ pass\ benefits–plan|capoeira\ pass\ benefits–plans|capoeira\ pass\ benefits–package|capoeira\ pass\ benefits–packages|capoeira\ pass\ benefits—program|capoeira\ pass\ benefits—programs|capoeira\ pass\ benefits—plan|capoeira\ pass\ benefits—plans|capoeira\ pass\ benefits—package|capoeira\ pass\ benefits—packages|capoeira\ pass\ benefit—plans|capoeira\ pass\ benefit—packages|capoeira\ pass\ benefit\-perk|capoeira\ pass\ benefit\-perks|capoeira\ pass\ benefits\-perk|capoeira\ pass\ benefit\-scheme|capoeira\ pass\ benefit\-schemes|capoeira\ pass\ benefit\-option|capoeira\ pass\ benefit\-options|capoeira\ pass\ benefit\-policy|capoeira\ pass\ benefit\-policies|capoeira\ pass\ benefit\-entitlement|capoeira\ pass\ benefit\-reimbursement|capoeira\ pass\ benefit\-stipend|capoeira\ pass\ benefit\-allowance|a\ capoeira\ pass\ benefit\ plan|a\ capoeira\ pass\ benefit\ plans|a\ capoeira\ pass\ benefit\ package|a\ capoeira\ pass\ benefit\ packages|a\ capoeira\ pass\ benefits\ plan|a\ capoeira\ pass\ benefits\ package|a\ capoeira\ pass\ benefit\ perk|a\ capoeira\ pass\ benefit\ scheme|a\ capoeira\ pass\ benefit\ policy|the\ capoeira\ pass\ benefit\ plan|the\ capoeira\ pass\ benefit\ package|the\ capoeira\ pass\ benefits\ plan|the\ capoeira\ pass\ benefits\ package|the\ capoeira\ pass\ benefit\ perk|the\ capoeira\ pass\ benefit\ scheme|capoeira\ pass\ benefit\ today|capoeira\ pass\ benefits\ today|capoeira\ pass\ benefit\ now|capoeira\ pass\ benefits\ now|capoeira\ pass\ benefit\ plan\ today|capoeira\ pass\ benefit\ program\ today|capoeira\ pass\ benefit\ of\ \$400|capoeira\ pass\ benefits\ of\ \$400|capoeira\ pass\ benefit\ worth\ \$400|capoeira\ pass\ benefits\ worth\ \$400|capoeira\ pass\ benefit\ up\ to\ \$400|capoeira\ pass\ benefits\ up\ to\ \$400|capoeira\ pass\ benefit\ of\ \$600|capoeira\ pass\ benefits\ of\ \$600|capoeira\ pass\ benefit\ worth\ \$600|capoeira\ pass\ benefits\ worth\ \$600|capoeira\ pass\ benefit\ up\ to\ \$600|capoeira\ pass\ benefits\ up\ to\ \$600|capoeira\ pass\ benefit\ of\ \$800|capoeira\ pass\ benefits\ of\ \$800|capoeira\ pass\ benefit\ worth\ \$800|capoeira\ pass\ benefits\ worth\ \$800|capoeira\ pass\ benefit\ up\ to\ \$800|capoeira\ pass\ benefits\ up\ to\ \$800|capoeira\ pass\ benefit\ for\ dads|capoeira\ pass\ benefits\ for\ dads|capoeira\ pass\ benefit\ for\ fathers|capoeira\ pass\ benefits\ for\ fathers|capoeira\ pass\ benefits\ for\ parents|capoeira\ pass\ benefit\ for\ crew|capoeira\ pass\ benefits\ for\ crew|capoeira\ pass\ benefit\ for\ aides|capoeira\ pass\ benefits\ for\ aides|capoeira\ pass\ benefit\ for\ temps|capoeira\ pass\ benefits\ for\ temps|capoeira\ pass\ benefit\ for\ helpers|capoeira\ pass\ benefits\ for\ helpers|capoeira\ pass\ benefit\ for\ apprentices|capoeira\ pass\ benefits\ for\ apprentices|capoeira\ pass\ benefit\ for\ applicants|capoeira\ pass\ benefits\ for\ applicants|capoeira\ pass\ benefit\ for\ candidates|capoeira\ pass\ benefits\ for\ candidates|capoeira\ pass\ benefit\ for\ executives|capoeira\ pass\ benefits\ for\ executives|capoeira\ pass\ benefit\ bonus|capoeira\ pass\ benefits\ bonus|capoeira\ pass\ benefit\ grant|capoeira\ pass\ benefits\ grant|capoeira\ pass\ benefit\ points|capoeira\ pass\ benefits\ points|capoeira\ pass\ benefit\ reward|capoeira\ pass\ benefits\ reward|capoeira\ pass\ benefit\ coverage|capoeira\ pass\ benefits\ coverage|capoeira\ pass\ benefit\ fund|capoeira\ pass\ benefits\ fund|capoeira\ pass\ benefit\ support|capoeira\ pass\ benefits\ support|additional\ capoeira\ pass\ benefit|additional\ capoeira\ pass\ benefits|extra\ capoeira\ pass\ benefit|extra\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ \$400|capoeira\ pass\ benefits\ \$400|capoeira\ pass\ benefit\ \$600|capoeira\ pass\ benefits\ \$600|capoeira\ pass\ benefit\ \$800|capoeira\ pass\ benefits\ \$800|capoeira\ pass\ benefit\ \$900|capoeira\ pass\ benefits\ \$900|capoeira\ pass\ benefit\ of\ \$900|capoeira\ pass\ benefits\ of\ \$900|capoeira\ pass\ benefit\ worth\ \$900|capoeira\ pass\ benefits\ worth\ \$900|capoeira\ pass\ benefit\ up\ to\ \$900|capoeira\ pass\ benefits\ up\ to\ \$900|capoeira\ pass\ benefit\ for\ moms|capoeira\ pass\ benefits\ for\ moms|capoeira\ pass\ benefit\ for\ mothers|capoeira\ pass\ benefits\ for\ mothers|capoeira\ pass\ benefit\ for\ kids|capoeira\ pass\ benefits\ for\ kids|capoeira\ pass\ benefit\ for\ children|capoeira\ pass\ benefits\ for\ children|capoeira\ pass\ benefit\ for\ seniors|capoeira\ pass\ benefits\ for\ seniors|capoeira\ pass\ benefit\ for\ retirees|capoeira\ pass\ benefits\ for\ retirees|capoeira\ pass\ benefit\ for\ veterans|capoeira\ pass\ benefits\ for\ veterans|capoeira\ pass\ benefit\ for\ spouses|capoeira\ pass\ benefits\ for\ spouses|capoeira\ pass\ benefit\ for\ partners|capoeira\ pass\ benefits\ for\ partners|capoeira\ pass\ benefit\ for\ families|capoeira\ pass\ benefits\ for\ families|capoeira\ pass\ benefit\ for\ dependents|capoeira\ pass\ benefits\ for\ dependents|capoeira\ pass\ benefit\ card|capoeira\ pass\ benefits\ card|capoeira\ pass\ benefit\ pass|capoeira\ pass\ benefits\ pass|capoeira\ pass\ benefit\ access|capoeira\ pass\ benefits\ access|capoeira\ pass\ benefit\ entry|capoeira\ pass\ benefits\ entry|capoeira\ pass\ benefit\ \$1000|capoeira\ pass\ benefits\ \$1000|capoeira\ pass\ benefit\ worth\ \$1000|capoeira\ pass\ benefits\ worth\ \$1000|capoeira\ pass\ benefit\ up\ to\ \$1000|capoeira\ pass\ benefits\ up\ to\ \$1000|capoeira\ pass\ benefit\ \$125|capoeira\ pass\ benefits\ \$125|capoeira\ pass\ benefit\ \$175|capoeira\ pass\ benefits\ \$175|capoeira\ pass\ benefit\ for\ grandparents|capoeira\ pass\ benefits\ for\ grandparents|capoeira\ pass\ benefit\ for\ toddlers|capoeira\ pass\ benefits\ for\ toddlers|capoeira\ pass\ benefit\ for\ infants|capoeira\ pass\ benefits\ for\ infants|capoeira\ pass\ benefit\ for\ babies|capoeira\ pass\ benefits\ for\ babies|capoeira\ pass\ benefit\ for\ teens|capoeira\ pass\ benefits\ for\ teens|capoeira\ pass\ benefit\ for\ teenagers|capoeira\ pass\ benefits\ for\ teenagers|capoeira\ pass\ benefit\ for\ adults|capoeira\ pass\ benefits\ for\ adults|capoeira\ pass\ benefit\ for\ women|capoeira\ pass\ benefits\ for\ women|capoeira\ pass\ benefit\ for\ men|capoeira\ pass\ benefits\ for\ men|capoeira\ pass\ benefit\ for\ girls|capoeira\ pass\ benefits\ for\ girls|capoeira\ pass\ benefit\ for\ boys|capoeira\ pass\ benefits\ for\ boys|capoeira\ pass\ benefit\ ticket|capoeira\ pass\ benefits\ ticket|capoeira\ pass\ benefits\ voucher|capoeira\ pass\ benefit\ membership|capoeira\ pass\ benefits\ membership|capoeira\ pass\ benefit\ subscription|capoeira\ pass\ benefits\ subscription|capoeira\ pass\ benefit\ \$1500|capoeira\ pass\ benefits\ \$1500|capoeira\ pass\ benefit\ worth\ \$1500|capoeira\ pass\ benefits\ worth\ \$1500|capoeira\ pass\ benefit\ up\ to\ \$1500|capoeira\ pass\ benefits\ up\ to\ \$1500|capoeira\ pass\ benefit\ \$225|capoeira\ pass\ benefits\ \$225|capoeira\ pass\ benefit\ \$275|capoeira\ pass\ benefits\ \$275|capoeira\ pass\ benefit\ is\ included|capoeira\ pass\ benefits\ are\ included|capoeira\ pass\ benefit\ is\ provided|capoeira\ pass\ benefits\ are\ provided|capoeira\ pass\ benefit\ \-\ included|capoeira\ pass\ benefits\ \-\ included|capoeira\ pass\ benefit\ \-\ provided|capoeira\ pass\ benefits\ \-\ provided|a\ monthly\ capoeira\ pass\ benefit|a\ monthly\ capoeira\ pass\ benefits|the\ monthly\ capoeira\ pass\ benefit|capoeira\ pass\ benefit\ per\ month|capoeira\ pass\ benefits\ per\ month|capoeira\ pass\ benefit\ per\ year|capoeira\ pass\ benefits\ per\ year|capoeira\ pass\ benefit\ \(worth\ \$100\)|capoeira\ pass\ benefits\ \(worth\ \$100\)|capoeira\ pass\ benefit\ \&\ more|capoeira\ pass\ benefits\ \&\ more|capoeira\ pass\ benefit\ from\ day\ one|capoeira\ pass\ benefits\ from\ day\ one|capoeira\ pass\ benefit\ for\ every\ employee|capoeira\ pass\ benefits\ for\ every\ employee|capoeira\ pass\ benefit\ for\ each\ employee|capoeira\ pass\ benefits\ for\ each\ employee|capoeira\ pass\ benefit\ for\ every\ worker|capoeira\ pass\ benefits\ for\ every\ worker|capoeira\ pass\ benefit\ for\ each\ worker|capoeira\ pass\ benefits\ for\ each\ worker|capoeira\ pass\ benefit\ for\ employee|capoeira\ pass\ benefits\ for\ employee|capoeira\ pass\ benefit\ for\ worker|capoeira\ pass\ benefits\ for\ worker|capoeira\ pass\ benefit\ for\ all\ the\ staff|capoeira\ pass\ benefits\ for\ all\ the\ staff|capoeira\ pass\ benefit\ for\ all\ the\ employees|capoeira\ pass\ benefits\ for\ all\ the\ employees|capoeira\ pass\ benefit\ perks|capoeira\ pass\ benefits\ perks|capoeira\ pass\ benefit\ weekly|capoeira\ pass\ benefits\ weekly|capoeira\ pass\ benefit\ \$700|capoeira\ pass\ benefits\ \$700|capoeira\ pass\ benefit\ \$500|capoeira\ pass\ benefits\ \$500|capoeira\ pass\ benefit\ worth\ \$950|capoeira\ pass\ benefits\ worth\ \$950|capoeira\ pass\ benefit\ worth\ \$700|capoeira\ pass\ benefits\ worth\ \$700|capoeira\ pass\ benefit\ up\ to\ \$700|capoeira\ pass\ benefits\ up\ to\ \$700|capoeira\ pass\ benefit\ for\ sons|capoeira\ pass\ benefits\ for\ sons|capoeira\ pass\ benefit\ for\ daughters|capoeira\ pass\ benefits\ for\ daughters|capoeira\ pass\ benefit\ for\ siblings|capoeira\ pass\ benefits\ for\ siblings|capoeira\ pass\ benefit\ for\ brothers|capoeira\ pass\ benefits\ for\ brothers|capoeira\ pass\ benefit\ for\ sisters|capoeira\ pass\ benefits\ for\ sisters|capoeira\ pass\ benefit\ for\ husbands|capoeira\ pass\ benefits\ for\ husbands|capoeira\ pass\ benefit\ for\ wives|capoeira\ pass\ benefits\ for\ wives|capoeira\ pass\ benefit\ for\ grandchildren|capoeira\ pass\ benefits\ for\ grandchildren|capoeira\ pass\ benefit\ for\ nieces|capoeira\ pass\ benefits\ for\ nieces|capoeira\ pass\ benefit\ for\ nephews|capoeira\ pass\ benefits\ for\ nephews|capoeira\ pass\ benefit\ for\ uncles|capoeira\ pass\ benefits\ for\ uncles|capoeira\ pass\ benefit\ for\ aunts|capoeira\ pass\ benefits\ for\ aunts|capoeira\ pass\ benefit\ for\ cousins|capoeira\ pass\ benefits\ for\ cousins|capoeira\ pass\ benefit\ wallet|capoeira\ pass\ benefits\ wallet|capoeira\ pass\ benefit\ gift|capoeira\ pass\ benefits\ gift|capoeira\ pass\ benefit\ coupon|capoeira\ pass\ benefits\ coupon|capoeira\ pass\ benefit\ deal|capoeira\ pass\ benefits\ deal|capoeira\ pass\ benefit\ credit\ card|capoeira\ pass\ benefits\ credit\ card|capoeira\ pass\ benefit\ gift\ card|capoeira\ pass\ benefits\ gift\ card|capoeira\ pass\ benefit\ \$2000|capoeira\ pass\ benefits\ \$2000|capoeira\ pass\ benefit\ worth\ \$2000|capoeira\ pass\ benefits\ worth\ \$2000|capoeira\ pass\ benefit\ up\ to\ \$2000|capoeira\ pass\ benefits\ up\ to\ \$2000|capoeira\ pass\ benefit\ \$325|capoeira\ pass\ benefits\ \$325|capoeira\ pass\ benefit\ \$375|capoeira\ pass\ benefits\ \$375|capoeira\ pass\ benefit…|capoeira\ pass\ benefits…|capoeira\ pass\ benefit\ …|capoeira\ pass\ benefits\ …|capoeira\ pass\ benefit\-|capoeira\ pass\ benefits\-|capoeira\ pass\ benefit\ \-|capoeira\ pass\ benefits\ \-|capoeira\ pass\ benefit–|capoeira\ pass\ benefits–|capoeira\ pass\ benefit—|capoeira\ pass\ benefits—|capoeira\ pass\ benefit\ wallet\ for\ employees|capoeira\ pass\ benefits\ wallet\ for\ employees|capoeira\ pass\ benefit\ wallet\ for\ staff|capoeira\ pass\ benefits\ wallet\ for\ staff|capoeira\ pass\ benefit\ for\ in\-laws|capoeira\ pass\ benefits\ for\ in\-laws|capoeira\ pass\ benefit\ for\ stepchildren|capoeira\ pass\ benefits\ for\ stepchildren|capoeira\ pass\ benefit\ for\ stepkids|capoeira\ pass\ benefits\ for\ stepkids|capoeira\ pass\ benefit\ for\ foster\ children|capoeira\ pass\ benefits\ for\ foster\ children|capoeira\ pass\ benefit\ for\ adopted\ children|capoeira\ pass\ benefits\ for\ adopted\ children|capoeira\ pass\ benefit\ for\ godchildren|capoeira\ pass\ benefits\ for\ godchildren|capoeira\ pass\ benefit\ for\ grandsons|capoeira\ pass\ benefits\ for\ grandsons|capoeira\ pass\ benefit\ for\ granddaughters|capoeira\ pass\ benefits\ for\ granddaughters|capoeira\ pass\ benefit\ for\ great\-grandchildren|capoeira\ pass\ benefits\ for\ great\-grandchildren|capoeira\ pass\ benefit\ for\ parents\-in\-law|capoeira\ pass\ benefits\ for\ parents\-in\-law|capoeira\ pass\ benefit\ for\ mothers\-in\-law|capoeira\ pass\ benefits\ for\ mothers\-in\-law|capoeira\ pass\ benefit\ for\ fathers\-in\-law|capoeira\ pass\ benefits\ for\ fathers\-in\-law|capoeira\ pass\ benefit\ for\ sisters\-in\-law|capoeira\ pass\ benefits\ for\ sisters\-in\-law|capoeira\ pass\ benefit\ for\ brothers\-in\-law|capoeira\ pass\ benefits\ for\ brothers\-in\-law|capoeira\ pass\ benefit\ check|capoeira\ pass\ benefits\ check|capoeira\ pass\ benefit\ payout|capoeira\ pass\ benefits\ payout|capoeira\ pass\ benefit\ app|capoeira\ pass\ benefits\ app|capoeira\ pass\ benefit\ portal|capoeira\ pass\ benefits\ portal|capoeira\ pass\ benefit\ account|capoeira\ pass\ benefits\ account|capoeira\ pass\ benefit\ balance|capoeira\ pass\ benefits\ balance|capoeira\ pass\ benefit\ \$2500|capoeira\ pass\ benefits\ \$2500|capoeira\ pass\ benefit\ worth\ \$2500|capoeira\ pass\ benefits\ worth\ \$2500|capoeira\ pass\ benefit\ up\ to\ \$2500|capoeira\ pass\ benefits\ up\ to\ \$2500|capoeira\ pass\ benefit\ \$100|capoeira\ pass\ benefits\ \$100|capoeira\ pass\ benefit\ \$425|capoeira\ pass\ benefits\ \$425|capoeira\ pass\ benefit\ \$475|capoeira\ pass\ benefits\ \$475|capoeira\ pass\ benefit\ each\ month|capoeira\ pass\ benefits\ each\ month|capoeira\ pass\ benefit\ every\ month|capoeira\ pass\ benefits\ every\ month|capoeira\ pass\ benefit\ each\ year|capoeira\ pass\ benefits\ each\ year|capoeira\ pass\ benefit\ every\ year|capoeira\ pass\ benefits\ every\ year|capoeira\ pass\ benefit\ each\ week|capoeira\ pass\ benefits\ each\ week|capoeira\ pass\ benefit\ every\ week|capoeira\ pass\ benefits\ every\ week|capoeira\ pass\ benefit\ each\ day|capoeira\ pass\ benefits\ each\ day|capoeira\ pass\ benefit\ every\ day|capoeira\ pass\ benefits\ every\ day|capoeira\ pass\ benefit\ per\ week|capoeira\ pass\ benefits\ per\ week|capoeira\ pass\ benefit\ per\ day|capoeira\ pass\ benefits\ per\ day|capoeira\ pass\ benefit;|capoeira\ pass\ benefits;|capoeira\ pass\ benefit,|capoeira\ pass\ benefits,|capoeira\ pass\ benefit\ check\ for\ employees|capoeira\ pass\ benefits\ check\ for\ employees|capoeira\ pass\ benefit\ account\ for\ staff|capoeira\ pass\ benefits\ account\ for\ staff|free\ capoeira\ pass\ benefits\ for\ all\ staff|free\ capoeira\ pass\ benefit\ for\ all\ employees|free\ capoeira\ pass\ benefits\ for\ all\ employees|free\ capoeira\ pass\ benefits\ for\ team|free\ capoeira\ pass\ benefit\ for\ volunteers|free\ capoeira\ pass\ benefits\ for\ volunteers|free\ capoeira\ pass\ benefit\ for\ workers|free\ capoeira\ pass\ benefits\ for\ workers|free\ capoeira\ pass\ benefit\ for\ everyone|free\ capoeira\ pass\ benefits\ for\ everyone|free\ capoeira\ pass\ benefit\ for\ team\ members|free\ capoeira\ pass\ benefits\ for\ team\ members|free\ capoeira\ pass\ benefit\ for\ colleagues|free\ capoeira\ pass\ benefits\ for\ colleagues|includes\ capoeira\ pass\ benefit\ for\ staff|includes\ capoeira\ pass\ benefits\ for\ staff|includes\ capoeira\ pass\ benefit\ for\ employees|includes\ capoeira\ pass\ benefits\ for\ employees|includes\ capoeira\ pass\ benefit\ for\ all\ staff|includes\ capoeira\ pass\ benefits\ for\ all\ staff|includes\ capoeira\ pass\ benefit\ for\ all\ employees|includes\ capoeira\ pass\ benefits\ for\ all\ employees|includes\ capoeira\ pass\ benefit\ for\ team|includes\ capoeira\ pass\ benefits\ for\ team|includes\ capoeira\ pass\ benefit\ for\ volunteers|includes\ capoeira\ pass\ benefits\ for\ volunteers|includes\ capoeira\ pass\ benefit\ for\ workers|includes\ capoeira\ pass\ benefits\ for\ workers|includes\ capoeira\ pass\ benefit\ for\ everyone|includes\ capoeira\ pass\ benefits\ for\ everyone|includes\ capoeira\ pass\ benefit\ for\ team\ members|includes\ capoeira\ pass\ benefits\ for\ team\ members|includes\ capoeira\ pass\ benefit\ for\ colleagues|includes\ capoeira\ pass\ benefits\ for\ colleagues|with\ capoeira\ pass\ benefit\ for\ staff|with\ capoeira\ pass\ benefits\ for\ staff|with\ capoeira\ pass\ benefit\ for\ employees|with\ capoeira\ pass\ benefits\ for\ employees|with\ capoeira\ pass\ benefit\ for\ all\ staff|with\ capoeira\ pass\ benefits\ for\ all\ staff|with\ capoeira\ pass\ benefit\ for\ all\ employees|with\ capoeira\ pass\ benefits\ for\ all\ employees|with\ capoeira\ pass\ benefit\ for\ team|with\ capoeira\ pass\ benefits\ for\ team|with\ capoeira\ pass\ benefit\ for\ volunteers|with\ capoeira\ pass\ benefits\ for\ volunteers|with\ capoeira\ pass\ benefit\ for\ workers|with\ capoeira\ pass\ benefits\ for\ workers|with\ capoeira\ pass\ benefit\ for\ everyone|with\ capoeira\ pass\ benefits\ for\ everyone|with\ capoeira\ pass\ benefit\ for\ team\ members|with\ capoeira\ pass\ benefits\ for\ team\ members|with\ capoeira\ pass\ benefit\ for\ colleagues|with\ capoeira\ pass\ benefits\ for\ colleagues|our\ capoeira\ pass\ benefits\ for\ employees|our\ capoeira\ pass\ benefit\ for\ all\ staff|our\ capoeira\ pass\ benefits\ for\ all\ staff|our\ capoeira\ pass\ benefit\ for\ all\ employees|our\ capoeira\ pass\ benefits\ for\ all\ employees|our\ capoeira\ pass\ benefits\ for\ team|our\ capoeira\ pass\ benefit\ for\ volunteers|our\ capoeira\ pass\ benefits\ for\ volunteers|our\ capoeira\ pass\ benefit\ for\ workers|our\ capoeira\ pass\ benefits\ for\ workers|our\ capoeira\ pass\ benefit\ for\ everyone|our\ capoeira\ pass\ benefits\ for\ everyone|our\ capoeira\ pass\ benefit\ for\ team\ members|our\ capoeira\ pass\ benefits\ for\ team\ members|our\ capoeira\ pass\ benefit\ for\ colleagues|our\ capoeira\ pass\ benefits\ for\ colleagues|your\ capoeira\ pass\ benefits\ for\ staff|your\ capoeira\ pass\ benefit\ for\ employees|your\ capoeira\ pass\ benefits\ for\ employees|your\ capoeira\ pass\ benefit\ for\ all\ staff|your\ capoeira\ pass\ benefits\ for\ all\ staff|your\ capoeira\ pass\ benefit\ for\ all\ employees|your\ capoeira\ pass\ benefits\ for\ all\ employees|your\ capoeira\ pass\ benefit\ for\ team|your\ capoeira\ pass\ benefits\ for\ team|your\ capoeira\ pass\ benefit\ for\ volunteers|your\ capoeira\ pass\ benefits\ for\ volunteers|your\ capoeira\ pass\ benefit\ for\ workers|your\ capoeira\ pass\ benefits\ for\ workers|your\ capoeira\ pass\ benefit\ for\ everyone|your\ capoeira\ pass\ benefits\ for\ everyone|your\ capoeira\ pass\ benefit\ for\ team\ members|your\ capoeira\ pass\ benefits\ for\ team\ members|your\ capoeira\ pass\ benefit\ for\ colleagues|your\ capoeira\ pass\ benefits\ for\ colleagues|capoeira\ pass\ benefit\ for\ widows|capoeira\ pass\ benefits\ for\ widows|capoeira\ pass\ benefit\ for\ widowers|capoeira\ pass\ benefits\ for\ widowers|capoeira\ pass\ benefit\ for\ orphans|capoeira\ pass\ benefits\ for\ orphans|capoeira\ pass\ benefit\ for\ foster\ parents|capoeira\ pass\ benefits\ for\ foster\ parents|capoeira\ pass\ benefit\ for\ single\ parents|capoeira\ pass\ benefits\ for\ single\ parents|capoeira\ pass\ benefit\ for\ new\ parents|capoeira\ pass\ benefits\ for\ new\ parents|capoeira\ pass\ benefit\ for\ expecting\ mothers|capoeira\ pass\ benefits\ for\ expecting\ mothers|capoeira\ pass\ benefit\ for\ pregnant\ women|capoeira\ pass\ benefits\ for\ pregnant\ women|capoeira\ pass\ benefit\ helpline|capoeira\ pass\ benefits\ helpline|capoeira\ pass\ benefit\ hotline|capoeira\ pass\ benefits\ hotline|capoeira\ pass\ benefit\ center|capoeira\ pass\ benefits\ center|capoeira\ pass\ benefit\ centre|capoeira\ pass\ benefits\ centre|capoeira\ pass\ benefit\ office|capoeira\ pass\ benefits\ office|capoeira\ pass\ benefit\ desk|capoeira\ pass\ benefits\ desk|capoeira\ pass\ benefit\ line|capoeira\ pass\ benefits\ line|capoeira\ pass\ benefit\ \$3000|capoeira\ pass\ benefits\ \$3000|capoeira\ pass\ benefit\ worth\ \$3000|capoeira\ pass\ benefits\ worth\ \$3000|capoeira\ pass\ benefit\ up\ to\ \$3000|capoeira\ pass\ benefits\ up\ to\ \$3000|capoeira\ pass\ benefit\ \$525|capoeira\ pass\ benefits\ \$525|capoeira\ pass\ benefit\ \$575|capoeira\ pass\ benefits\ \$575|capoeira\ pass\ benefit\ twice\ a\ month|capoeira\ pass\ benefits\ twice\ a\ month|capoeira\ pass\ benefit\ twice\ a\ year|capoeira\ pass\ benefits\ twice\ a\ year|capoeira\ pass\ benefit\ once\ a\ month|capoeira\ pass\ benefits\ once\ a\ month|capoeira\ pass\ benefit\ once\ a\ year|capoeira\ pass\ benefits\ once\ a\ year|capoeira\ pass\ benefit\.\.|capoeira\ pass\ benefits\.\.|free\ capoeira\-pass\ benefit|free\ capoeira\-pass\ benefits|includes\ capoeira\-pass\ benefit|includes\ capoeira\-pass\ benefits|with\ capoeira\-pass\ benefit|with\ capoeira\-pass\ benefits|our\ capoeira\-pass\ benefit|our\ capoeira\-pass\ benefits|your\ capoeira\-pass\ benefit|your\ capoeira\-pass\ benefits|a\ capoeira\-pass\ benefits|the\ capoeira\-pass\ benefit|monthly\ capoeira\-pass\ benefit|monthly\ capoeira\-pass\ benefits|annual\ capoeira\-pass\ benefit|annual\ capoeira\-pass\ benefits|generous\ capoeira\-pass\ benefit|generous\ capoeira\-pass\ benefits|paid\ capoeira\-pass\ benefit|paid\ capoeira\-pass\ benefits|capoeira\-pass\ benefits\ for\ employees|capoeira\-pass\ benefits\ for\ all\ staff|capoeira\-pass\ benefits\ for\ all\ employees|capoeira\-pass\ benefits\ for\ team|capoeira\-pass\ benefit\ for\ volunteers|capoeira\-pass\ benefits\ for\ volunteers|capoeira\-pass\ benefit\ for\ workers|capoeira\-pass\ benefits\ for\ workers|capoeira\-pass\ benefit\ for\ everyone|capoeira\-pass\ benefits\ for\ everyone|capoeira\-pass\ benefit\ for\ team\ members|capoeira\-pass\ benefits\ for\ team\ members|capoeira\-pass\ benefit\ for\ colleagues|capoeira\-pass\ benefits\ for\ colleagues|capoeira\-pass\ benefit\ for\ contractors|capoeira\-pass\ benefits\ for\ contractors|capoeira\-pass\ benefit\ for\ interns|capoeira\-pass\ benefits\ for\ interns|capoeira\-pass\ benefit\ package|capoeira\-pass\ benefits\ package|capoeira\-pass\ benefit\ scheme|capoeira\-pass\ benefits\ scheme|capoeira\-pass\ benefit\ policy|capoeira\-pass\ benefits\ policy|capoeira\-pass\ benefit\ perk|capoeira\-pass\ benefits\ perk|capoeira\-pass\ benefit\ options|capoeira\-pass\ benefits\ options|capoeira\ pass\ benefit\ \$3500|capoeira\ pass\ benefits\ \$3500|capoeira\ pass\ benefit\ worth\ \$3500|capoeira\ pass\ benefits\ worth\ \$3500|capoeira\ pass\ benefit\ up\ to\ \$3500|capoeira\ pass\ benefits\ up\ to\ \$3500|capoeira\ pass\ benefit\ \$625|capoeira\ pass\ benefits\ \$625|capoeira\ pass\ benefit\ \$675|capoeira\ pass\ benefits\ \$675|capoeira\ pass\ benefit\ for\ stepparents|capoeira\ pass\ benefits\ for\ stepparents|capoeira\ pass\ benefit\ for\ stepmothers|capoeira\ pass\ benefits\ for\ stepmothers|capoeira\ pass\ benefit\ for\ stepfathers|capoeira\ pass\ benefits\ for\ stepfathers|capoeira\ pass\ benefit\ for\ godparents|capoeira\ pass\ benefits\ for\ godparents|capoeira\ pass\ benefit\ for\ godmothers|capoeira\ pass\ benefits\ for\ godmothers|capoeira\ pass\ benefit\ for\ godfathers|capoeira\ pass\ benefits\ for\ godfathers|capoeira\ pass\ benefit\ for\ boyfriends|capoeira\ pass\ benefits\ for\ boyfriends|capoeira\ pass\ benefit\ for\ girlfriends|capoeira\ pass\ benefits\ for\ girlfriends|capoeira\ pass\ benefit\ marketplace|capoeira\ pass\ benefits\ marketplace|capoeira\ pass\ benefit\ store|capoeira\ pass\ benefits\ store|capoeira\ pass\ benefit\ shop|capoeira\ pass\ benefits\ shop|capoeira\ pass\ benefit\ catalog|capoeira\ pass\ benefits\ catalog|capoeira\ pass\ benefit\ catalogue|capoeira\ pass\ benefits\ catalogue|capoeira\ pass\ benefit\ directory|capoeira\ pass\ benefits\ directory|capoeira\ pass\ benefit\ guide|capoeira\ pass\ benefits\ guide|capoeira\ pass\ benefit\ handbook|capoeira\ pass\ benefits\ handbook|capoeira\ pass\ benefit\ every\ other\ month|capoeira\ pass\ benefits\ every\ other\ month|capoeira\ pass\ benefit\ every\ other\ year|capoeira\ pass\ benefits\ every\ other\ year|capoeira\ pass\ benefit\ every\ other\ week|capoeira\ pass\ benefits\ every\ other\ week|capoeira\ pass\ benefit\ twice\ weekly|capoeira\ pass\ benefits\ twice\ weekly|capoeira\ pass\ benefit\ twice\ monthly|capoeira\ pass\ benefits\ twice\ monthly|capoeira\ pass\ benefit\ twice\ yearly|capoeira\ pass\ benefits\ twice\ yearly|capoeira\ pass\ benefit\ once\ weekly|capoeira\ pass\ benefits\ once\ weekly|capoeira\ pass\ benefits\.\.\.|"capoeira\ pass\ benefit"|"capoeira\ pass\ benefits"|'capoeira\ pass\ benefit'|'capoeira\ pass\ benefits'|“capoeira\ pass\ benefit”|“capoeira\ pass\ benefits”|‘capoeira\ pass\ benefit’|‘capoeira\ pass\ benefits’|\[capoeira\ pass\ benefit\]|\[capoeira\ pass\ benefits\]|\{capoeira\ pass\ benefit\}|\{capoeira\ pass\ benefits\}|«capoeira\ pass\ benefit»|«capoeira\ pass\ benefits»|\(capoeira\ pass\ benefit|\(capoeira\ pass\ benefits|\[capoeira\ pass\ benefit|\[capoeira\ pass\ benefits|capoeira​\ pass\ benefit|capoeira​\ pass\ benefits|capoeira\ pass\ bene​fit|capoeira\ pass\ bene​fits|capoeira‌\ pass\ benefit|capoeira‌\ pass\ benefits|capoeira\ pass\ bene‌fit|capoeira\ pass\ bene‌fits|capoeira‍\ pass\ benefit|capoeira‍\ pass\ benefits|capoeira\ pass\ bene‍fit|capoeira\ pass\ bene‍fits|capoeira­\ pass\ benefit|capoeira­\ pass\ benefits|capoeira\ pass\ bene­fit|capoeira\ pass\ bene­fits|capoeira⁠\ pass\ benefit|capoeira⁠\ pass\ benefits|capoeira\ pass\ bene⁠fit|capoeira\ pass\ bene⁠fits|capoeira﻿\ pass\ benefit|capoeira﻿\ pass\ benefits|capoeira\ pass\ bene﻿fit|capoeira\ pass\ bene﻿fits|capoeira\ pass\ benefit\ \&\ perks|capoeira\ pass\ benefits\ \&\ perks|capoeira\ pass\ benefit\ \+\ perks|capoeira\ pass\ benefits\ \+\ perks|capoeira\ pass\ benefit\ \&\ benefits|capoeira\ pass\ benefits\ \&\ benefits|capoeira\ pass\ benefit\ \+\ benefits|capoeira\ pass\ benefits\ \+\ benefits|capoeira\ pass\ benefit\ \&\ extras|capoeira\ pass\ benefits\ \&\ extras|capoeira\ pass\ benefit\ \+\ extras|capoeira\ pass\ benefits\ \+\ extras|plus\ capoeira\ pass\ benefit|plus\ capoeira\ pass\ benefits|plus\ capoeira\ pass\ benefit\ program|plus\ capoeira\ pass\ benefits\ program|also\ capoeira\ pass\ benefit|also\ capoeira\ pass\ benefits|also\ capoeira\ pass\ benefit\ program|also\ capoeira\ pass\ benefits\ program|our\ capoeira\ pass\ benefit\ scheme|our\ capoeira\ pass\ benefits\ scheme|our\ capoeira\ pass\ benefit\ perk|our\ capoeira\ pass\ benefits\ perk|your\ capoeira\ pass\ benefits\ program|your\ capoeira\ pass\ benefits\ plan|your\ capoeira\ pass\ benefit\ package|your\ capoeira\ pass\ benefits\ package|your\ capoeira\ pass\ benefit\ scheme|your\ capoeira\ pass\ benefits\ scheme|your\ capoeira\ pass\ benefit\ perk|your\ capoeira\ pass\ benefits\ perk|the\ capoeira\ pass\ benefits\ program|the\ capoeira\ pass\ benefits\ scheme|the\ capoeira\ pass\ benefits\ perk|a\ capoeira\ pass\ benefits\ scheme|a\ capoeira\ pass\ benefits\ perk|free\ capoeira\ pass\ benefit\ package|free\ capoeira\ pass\ benefits\ package|free\ capoeira\ pass\ benefit\ scheme|free\ capoeira\ pass\ benefits\ scheme|free\ capoeira\ pass\ benefit\ perk|free\ capoeira\ pass\ benefits\ perk|staff\ capoeira\ pass\ benefits\ program|staff\ capoeira\ pass\ benefit\ plan|staff\ capoeira\ pass\ benefits\ plan|staff\ capoeira\ pass\ benefit\ package|staff\ capoeira\ pass\ benefits\ package|staff\ capoeira\ pass\ benefit\ scheme|staff\ capoeira\ pass\ benefits\ scheme|staff\ capoeira\ pass\ benefit\ perk|staff\ capoeira\ pass\ benefits\ perk|employee\ capoeira\ pass\ benefits\ plan|employee\ capoeira\ pass\ benefit\ package|employee\ capoeira\ pass\ benefits\ package|employee\ capoeira\ pass\ benefit\ scheme|employee\ capoeira\ pass\ benefits\ scheme|employee\ capoeira\ pass\ benefit\ perk|employee\ capoeira\ pass\ benefits\ perk|monthly\ capoeira\ pass\ benefit\ scheme|monthly\ capoeira\ pass\ benefits\ scheme|monthly\ capoeira\ pass\ benefit\ perk|monthly\ capoeira\ pass\ benefits\ perk|annual\ capoeira\ pass\ benefits\ program|annual\ capoeira\ pass\ benefits\ plan|annual\ capoeira\ pass\ benefits\ package|annual\ capoeira\ pass\ benefit\ scheme|annual\ capoeira\ pass\ benefits\ scheme|annual\ capoeira\ pass\ benefit\ perk|annual\ capoeira\ pass\ benefits\ perk|generous\ capoeira\ pass\ benefits\ plan|generous\ capoeira\ pass\ benefits\ package|generous\ capoeira\ pass\ benefit\ scheme|generous\ capoeira\ pass\ benefits\ scheme|generous\ capoeira\ pass\ benefit\ perk|generous\ capoeira\ pass\ benefits\ perk|paid\ capoeira\ pass\ benefit\ program|paid\ capoeira\ pass\ benefits\ program|paid\ capoeira\ pass\ benefit\ plan|paid\ capoeira\ pass\ benefits\ plan|paid\ capoeira\ pass\ benefit\ package|paid\ capoeira\ pass\ benefits\ package|paid\ capoeira\ pass\ benefit\ scheme|paid\ capoeira\ pass\ benefits\ scheme|paid\ capoeira\ pass\ benefit\ perk|paid\ capoeira\ pass\ benefits\ perk|includes\ capoeira\ pass\ benefits\ program|includes\ capoeira\ pass\ benefit\ plan|includes\ capoeira\ pass\ benefits\ plan|includes\ capoeira\ pass\ benefit\ package|includes\ capoeira\ pass\ benefits\ package|includes\ capoeira\ pass\ benefit\ scheme|includes\ capoeira\ pass\ benefits\ scheme|includes\ capoeira\ pass\ benefit\ perk|includes\ capoeira\ pass\ benefits\ perk|with\ capoeira\ pass\ benefit\ program|with\ capoeira\ pass\ benefits\ program|with\ capoeira\ pass\ benefit\ plan|with\ capoeira\ pass\ benefits\ plan|with\ capoeira\ pass\ benefit\ package|with\ capoeira\ pass\ benefits\ package|with\ capoeira\ pass\ benefit\ scheme|with\ capoeira\ pass\ benefits\ scheme|with\ capoeira\ pass\ benefit\ perk|with\ capoeira\ pass\ benefits\ perk|capoeira\ pass\ benefit\ for\ fiances|capoeira\ pass\ benefits\ for\ fiances|capoeira\ pass\ benefit\ for\ fiancees|capoeira\ pass\ benefits\ for\ fiancees|capoeira\ pass\ benefit\ for\ roommates|capoeira\ pass\ benefits\ for\ roommates|capoeira\ pass\ benefit\ for\ housemates|capoeira\ pass\ benefits\ for\ housemates|capoeira\ pass\ benefit\ for\ neighbors|capoeira\ pass\ benefits\ for\ neighbors|capoeira\ pass\ benefit\ for\ neighbours|capoeira\ pass\ benefits\ for\ neighbours|capoeira\ pass\ benefit\ for\ guests|capoeira\ pass\ benefits\ for\ guests|capoeira\ pass\ benefit\ for\ visitors|capoeira\ pass\ benefits\ for\ visitors|capoeira\ pass\ benefit\ lounge|capoeira\ pass\ benefits\ lounge|capoeira\ pass\ benefit\ room|capoeira\ pass\ benefits\ room|capoeira\ pass\ benefit\ space|capoeira\ pass\ benefits\ space|capoeira\ pass\ benefit\ area|capoeira\ pass\ benefits\ area|capoeira\ pass\ benefit\ zone|capoeira\ pass\ benefits\ zone|capoeira\ pass\ benefit\ corner|capoeira\ pass\ benefits\ corner|capoeira\ pass\ benefit\ hub|capoeira\ pass\ benefits\ hub|capoeira\ pass\ benefit\ club|capoeira\ pass\ benefits\ club|capoeira\ pass\ benefit\ \$4000|capoeira\ pass\ benefits\ \$4000|capoeira\ pass\ benefit\ worth\ \$4000|capoeira\ pass\ benefits\ worth\ \$4000|capoeira\ pass\ benefit\ up\ to\ \$4000|capoeira\ pass\ benefits\ up\ to\ \$4000|capoeira\ pass\ benefit\ \$725|capoeira\ pass\ benefits\ \$725|capoeira\ pass\ benefit\ \$775|capoeira\ pass\ benefits\ \$775|capoeira\ pass\ benefit\ every\ fortnight|capoeira\ pass\ benefits\ every\ fortnight|capoeira\ pass\ benefit\ fortnightly|capoeira\ pass\ benefits\ fortnightly|capoeira\ pass\ benefit\ biweekly|capoeira\ pass\ benefits\ biweekly|capoeira\ pass\ benefit\ every\ two\ weeks|capoeira\ pass\ benefits\ every\ two\ weeks|capoeira\ pass\ benefit\ every\ two\ months|capoeira\ pass\ benefits\ every\ two\ months|capoeira\ pass\ benefit\~|capoeira\ pass\ benefits\~|capoeira\ pass\ benefit\*|capoeira\ pass\ benefits\*|capoeira\ pass\ benefit\ for\ landlords|capoeira\ pass\ benefits\ for\ landlords|capoeira\ pass\ benefit\ for\ landladies|capoeira\ pass\ benefits\ for\ landladies|capoeira\ pass\ benefit\ for\ tenants|capoeira\ pass\ benefits\ for\ tenants|capoeira\ pass\ benefit\ for\ renters|capoeira\ pass\ benefits\ for\ renters|capoeira\ pass\ benefit\ for\ homeowners|capoeira\ pass\ benefits\ for\ homeowners|capoeira\ pass\ benefit\ for\ residents|capoeira\ pass\ benefits\ for\ residents|capoeira\ pass\ benefit\ for\ occupants|capoeira\ pass\ benefits\ for\ occupants|capoeira\ pass\ benefit\ for\ dwellers|capoeira\ pass\ benefits\ for\ dwellers|capoeira\ pass\ benefit\ for\ lodgers|capoeira\ pass\ benefits\ for\ lodgers|capoeira\ pass\ benefit\ for\ boarders|capoeira\ pass\ benefits\ for\ boarders|capoeira\ pass\ benefit\ arena|capoeira\ pass\ benefits\ arena|capoeira\ pass\ benefit\ stadium|capoeira\ pass\ benefits\ stadium|capoeira\ pass\ benefit\ venue|capoeira\ pass\ benefits\ venue|capoeira\ pass\ benefit\ campus|capoeira\ pass\ benefits\ campus|capoeira\ pass\ benefit\ facility|capoeira\ pass\ benefits\ facility|capoeira\ pass\ benefit\ complex|capoeira\ pass\ benefits\ complex|capoeira\ pass\ benefit\ pavilion|capoeira\ pass\ benefits\ pavilion|capoeira\ pass\ benefit\ terrace|capoeira\ pass\ benefits\ terrace|capoeira\ pass\ benefit\ balcony|capoeira\ pass\ benefits\ balcony|capoeira\ pass\ benefit\ deck|capoeira\ pass\ benefits\ deck|capoeira\ pass\ benefit\ patio|capoeira\ pass\ benefits\ patio|capoeira\ pass\ benefit\ \$4500|capoeira\ pass\ benefits\ \$4500|capoeira\ pass\ benefit\ worth\ \$4500|capoeira\ pass\ benefits\ worth\ \$4500|capoeira\ pass\ benefit\ up\ to\ \$4500|capoeira\ pass\ benefits\ up\ to\ \$4500|capoeira\ pass\ benefit\ \$825|capoeira\ pass\ benefits\ \$825|capoeira\ pass\ benefit\ \$875|capoeira\ pass\ benefits\ \$875|capoeira\ pass\ benefit\ each\ quarter|capoeira\ pass\ benefits\ each\ quarter|capoeira\ pass\ benefit\ per\ quarter|capoeira\ pass\ benefits\ per\ quarter|capoeira\ pass\ benefit\ every\ semester|capoeira\ pass\ benefits\ every\ semester|capoeira\ pass\ benefit\ each\ semester|capoeira\ pass\ benefits\ each\ semester|capoeira\ pass\ benefit\ per\ semester|capoeira\ pass\ benefits\ per\ semester|capoeira\ pass\ benefit\ every\ trimester|capoeira\ pass\ benefits\ every\ trimester|capoeira\ pass\ benefit\^|capoeira\ pass\ benefits\^|capoeira\ pass\ benefit\#|capoeira\ pass\ benefits\#|capoeira\ pass\ benefit@|capoeira\ pass\ benefits@|•capoeira\ pass\ benefit|•capoeira\ pass\ benefits|\*\ capoeira\ pass\ benefit|\*\ capoeira\ pass\ benefits|>\ capoeira\ pass\ benefit|>\ capoeira\ pass\ benefits|—\ capoeira\ pass\ benefit|—\ capoeira\ pass\ benefits|–\ capoeira\ pass\ benefit|–\ capoeira\ pass\ benefits|enjoy\ capoeira\ pass\ benefit|enjoy\ capoeira\ pass\ benefits|enjoy\ capoeira\ pass\ benefit\ program|enjoy\ capoeira\ pass\ benefits\ program|get\ capoeira\ pass\ benefit|get\ capoeira\ pass\ benefits|get\ capoeira\ pass\ benefit\ program|get\ capoeira\ pass\ benefits\ program|receive\ capoeira\ pass\ benefit|receive\ capoeira\ pass\ benefits|receive\ capoeira\ pass\ benefit\ program|receive\ capoeira\ pass\ benefits\ program|offering\ capoeira\ pass\ benefit|offering\ capoeira\ pass\ benefits|offering\ capoeira\ pass\ benefit\ program|offering\ capoeira\ pass\ benefits\ program|providing\ capoeira\ pass\ benefit|providing\ capoeira\ pass\ benefits|providing\ capoeira\ pass\ benefit\ program|providing\ capoeira\ pass\ benefits\ program|featuring\ capoeira\ pass\ benefit|featuring\ capoeira\ pass\ benefits|featuring\ capoeira\ pass\ benefit\ program|featuring\ capoeira\ pass\ benefits\ program|capoeira\ pass\ benefit\ \&\ rewards|capoeira\ pass\ benefits\ \&\ rewards|capoeira\ pass\ benefit\ \+\ rewards|capoeira\ pass\ benefits\ \+\ rewards|capoeira\ pass\ benefit\ \&\ savings|capoeira\ pass\ benefits\ \&\ savings|capoeira\ pass\ benefit\ \+\ savings|capoeira\ pass\ benefits\ \+\ savings|capoeira\ pass\ benefit\ \&\ discounts|capoeira\ pass\ benefits\ \&\ discounts|capoeira\ pass\ benefit\ \+\ discounts|capoeira\ pass\ benefits\ \+\ discounts|‹capoeira\ pass\ benefit›|‹capoeira\ pass\ benefits›|„capoeira\ pass\ benefit“|„capoeira\ pass\ benefits“|〈capoeira\ pass\ benefit〉|〈capoeira\ pass\ benefits〉|​capoeira\ pass\ benefit|​capoeira\ pass\ benefits|capoeira\ pass\ benefit​|capoeira\ pass\ benefits​|⁠capoeira\ pass\ benefit|⁠capoeira\ pass\ benefits|capoeira\ pass\ benefit⁠|capoeira\ pass\ benefits⁠|﻿capoeira\ pass\ benefit|﻿capoeira\ pass\ benefits|capoeira\ pass\ benefit﻿|capoeira\ pass\ benefits﻿|great\ capoeira\ pass\ benefit|great\ capoeira\ pass\ benefits|great\ capoeira\ pass\ benefit\ program|discounted\ capoeira\ pass\ benefit|discounted\ capoeira\ pass\ benefits|discounted\ capoeira\ pass\ benefit\ program|employer\-paid\ capoeira\ pass\ benefit|employer\-paid\ capoeira\ pass\ benefits|employer\-paid\ capoeira\ pass\ benefit\ program|company\-paid\ capoeira\ pass\ benefit|company\-paid\ capoeira\ pass\ benefits|company\-paid\ capoeira\ pass\ benefit\ program|exclusive\ capoeira\ pass\ benefit|exclusive\ capoeira\ pass\ benefits|exclusive\ capoeira\ pass\ benefit\ program|premium\ capoeira\ pass\ benefit|premium\ capoeira\ pass\ benefits|premium\ capoeira\ pass\ benefit\ program|capoeira\ pass\ benefit\ after\ probation|capoeira\ pass\ benefits\ after\ probation|capoeira\ pass\ benefit\ for\ part\-time\ employees|capoeira\ pass\ benefits\ for\ part\-time\ employees|capoeira\ pass\ benefit\ for\ full\-time\ employees|capoeira\ pass\ benefits\ for\ full\-time\ employees|capoeira\ pass\ benefit\?\?|capoeira\ pass\ benefits\?\?|capoeira\ pass\ benefits!\?|capoeira\ pass\ benefit\ for\ customers|capoeira\ pass\ benefits\ for\ customers|capoeira\ pass\ benefit\ for\ clients|capoeira\ pass\ benefits\ for\ clients|capoeira\ pass\ benefits\ for\ members|capoeira\ pass\ benefit\ for\ subscribers|capoeira\ pass\ benefits\ for\ subscribers|capoeira\ pass\ benefit\ for\ patrons|capoeira\ pass\ benefits\ for\ patrons|capoeira\ pass\ benefit\ for\ shoppers|capoeira\ pass\ benefits\ for\ shoppers|capoeira\ pass\ benefit\ for\ buyers|capoeira\ pass\ benefits\ for\ buyers|capoeira\ pass\ benefit\ for\ users|capoeira\ pass\ benefits\ for\ users|capoeira\ pass\ benefit\ studio|capoeira\ pass\ benefits\ studio|capoeira\ pass\ benefit\ gymnasium|capoeira\ pass\ benefits\ gymnasium|capoeira\ pass\ benefit\ courtyard|capoeira\ pass\ benefits\ courtyard|capoeira\ pass\ benefit\ garden|capoeira\ pass\ benefits\ garden|capoeira\ pass\ benefit\ rooftop|capoeira\ pass\ benefits\ rooftop|capoeira\ pass\ benefit\ clubhouse|capoeira\ pass\ benefits\ clubhouse|capoeira\ pass\ benefit\ lodge|capoeira\ pass\ benefits\ lodge|capoeira\ pass\ benefit\ resort|capoeira\ pass\ benefits\ resort|capoeira\ pass\ benefit\ \$5000|capoeira\ pass\ benefits\ \$5000|capoeira\ pass\ benefit\ worth\ \$5000|capoeira\ pass\ benefits\ worth\ \$5000|capoeira\ pass\ benefit\ up\ to\ \$5000|capoeira\ pass\ benefits\ up\ to\ \$5000|capoeira\ pass\ benefit\ \$925|capoeira\ pass\ benefits\ \$925|capoeira\ pass\ benefit\ \$975|capoeira\ pass\ benefits\ \$975|capoeira\ pass\ benefit\ per\ annum|capoeira\ pass\ benefits\ per\ annum|capoeira\ pass\ benefit\ each\ trimester|capoeira\ pass\ benefits\ each\ trimester|capoeira\ pass\ benefit\ per\ trimester|capoeira\ pass\ benefits\ per\ trimester|capoeira\ pass\ benefit\ every\ academic\ year|capoeira\ pass\ benefits\ every\ academic\ year|capoeira\ pass\ benefit\ each\ academic\ year|capoeira\ pass\ benefits\ each\ academic\ year|claim\ capoeira\ pass\ benefit|claim\ capoeira\ pass\ benefits|redeem\ capoeira\ pass\ benefit|redeem\ capoeira\ pass\ benefits|unlock\ capoeira\ pass\ benefit|unlock\ capoeira\ pass\ benefits|access\ capoeira\ pass\ benefit|access\ capoeira\ pass\ benefits|explore\ capoeira\ pass\ benefit|explore\ capoeira\ pass\ benefits|discover\ capoeira\ pass\ benefit|discover\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ \&\ bonuses|capoeira\ pass\ benefits\ \&\ bonuses|capoeira\ pass\ benefit\ \+\ bonuses|capoeira\ pass\ benefits\ \+\ bonuses|capoeira\ pass\ benefit\ \&\ offers|capoeira\ pass\ benefits\ \&\ offers|capoeira\ pass\ benefit\ \+\ offers|capoeira\ pass\ benefits\ \+\ offers|capoeira\ pass\ benefit\ \&\ deals|capoeira\ pass\ benefits\ \&\ deals|capoeira\ pass\ benefit\ \+\ deals|capoeira\ pass\ benefits\ \+\ deals|《capoeira\ pass\ benefit》|《capoeira\ pass\ benefits》|「capoeira\ pass\ benefit」|「capoeira\ pass\ benefits」|【capoeira\ pass\ benefit】|【capoeira\ pass\ benefits】|capoeira\ pass\ benefit%|capoeira\ pass\ benefits%|amazing\ capoeira\ pass\ benefit|amazing\ capoeira\ pass\ benefits|amazing\ capoeira\ pass\ benefit\ program|wonderful\ capoeira\ pass\ benefit|wonderful\ capoeira\ pass\ benefits|wonderful\ capoeira\ pass\ benefit\ program|outstanding\ capoeira\ pass\ benefit|outstanding\ capoeira\ pass\ benefits|outstanding\ capoeira\ pass\ benefit\ program|exceptional\ capoeira\ pass\ benefit|exceptional\ capoeira\ pass\ benefits|exceptional\ capoeira\ pass\ benefit\ program|special\ capoeira\ pass\ benefit|special\ capoeira\ pass\ benefits|special\ capoeira\ pass\ benefit\ program|unique\ capoeira\ pass\ benefit|unique\ capoeira\ pass\ benefits|unique\ capoeira\ pass\ benefit\ program|\$200\ capoeira\ pass\ benefit|\$200\ capoeira\ pass\ benefits|\$500\ capoeira\ pass\ benefit|\$500\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ up\ to\ \$500|capoeira\ pass\ benefits\ up\ to\ \$500|capoeira\ pass\ benefit\ on\ fridays|capoeira\ pass\ benefits\ on\ fridays|capoeira\ pass\ benefit\ on\ weekends|capoeira\ pass\ benefits\ on\ weekends|capoeira\ pass\ benefit\ every\ friday|capoeira\ pass\ benefit\ each\ friday|capoeira\ pass\ benefit\ for\ athletes|capoeira\ pass\ benefits\ for\ athletes|capoeira\ pass\ benefit\ for\ players|capoeira\ pass\ benefits\ for\ players|capoeira\ pass\ benefit\ for\ coaches|capoeira\ pass\ benefits\ for\ coaches|capoeira\ pass\ benefit\ for\ referees|capoeira\ pass\ benefits\ for\ referees|capoeira\ pass\ benefit\ for\ spectators|capoeira\ pass\ benefits\ for\ spectators|capoeira\ pass\ benefit\ for\ fans|capoeira\ pass\ benefits\ for\ fans|capoeira\ pass\ benefit\ for\ supporters|capoeira\ pass\ benefits\ for\ supporters|capoeira\ pass\ benefit\ field|capoeira\ pass\ benefits\ field|capoeira\ pass\ benefit\ court|capoeira\ pass\ benefits\ court|capoeira\ pass\ benefit\ pitch|capoeira\ pass\ benefits\ pitch|capoeira\ pass\ benefit\ rink|capoeira\ pass\ benefits\ rink|capoeira\ pass\ benefit\ pool|capoeira\ pass\ benefits\ pool|capoeira\ pass\ benefit\ track|capoeira\ pass\ benefits\ track|capoeira\ pass\ benefit\ trail|capoeira\ pass\ benefits\ trail|capoeira\ pass\ benefit\ beach|capoeira\ pass\ benefits\ beach|capoeira\ pass\ benefit\ \$5500|capoeira\ pass\ benefits\ \$5500|capoeira\ pass\ benefit\ worth\ \$5500|capoeira\ pass\ benefits\ worth\ \$5500|capoeira\ pass\ benefit\ up\ to\ \$5500|capoeira\ pass\ benefits\ up\ to\ \$5500|capoeira\ pass\ benefit\ \$1025|capoeira\ pass\ benefits\ \$1025|capoeira\ pass\ benefit\ \$1075|capoeira\ pass\ benefits\ \$1075|capoeira\ pass\ benefit\ each\ season|capoeira\ pass\ benefits\ each\ season|capoeira\ pass\ benefit\ per\ season|capoeira\ pass\ benefits\ per\ season|capoeira\ pass\ benefit\ every\ term|capoeira\ pass\ benefits\ every\ term|capoeira\ pass\ benefit\ each\ term|capoeira\ pass\ benefits\ each\ term|capoeira\ pass\ benefit\ per\ term|capoeira\ pass\ benefits\ per\ term|join\ capoeira\ pass\ benefit|join\ capoeira\ pass\ benefits|try\ capoeira\ pass\ benefit|try\ capoeira\ pass\ benefits|book\ capoeira\ pass\ benefit|book\ capoeira\ pass\ benefits|reserve\ capoeira\ pass\ benefit|reserve\ capoeira\ pass\ benefits|schedule\ capoeira\ pass\ benefit|schedule\ capoeira\ pass\ benefits|attend\ capoeira\ pass\ benefit|attend\ capoeira\ pass\ benefits|capoeira\ pass\ benefit\ \&\ prizes|capoeira\ pass\ benefits\ \&\ prizes|capoeira\ pass\ benefit\ \+\ prizes|capoeira\ pass\ benefits\ \+\ prizes|capoeira\ pass\ benefit\ \&\ gifts|capoeira\ pass\ benefits\ \&\ gifts|capoeira\ pass\ benefit\ \+\ gifts|capoeira\ pass\ benefits\ \+\ gifts|capoeira\ pass\ benefit\ \&\ treats|capoeira\ pass\ benefits\ \&\ treats|capoeira\ pass\ benefit\ \+\ treats|capoeira\ pass\ benefits\ \+\ treats|〔capoeira\ pass\ benefit〕|〔capoeira\ pass\ benefits〕|『capoeira\ pass\ benefit』|『capoeira\ pass\ benefits』|capoeira\ pass\ benefit_|capoeira\ pass\ benefits_|capoeira\ pass\ benefit>|capoeira\ pass\ benefits>)[.!)]?$/.test(x));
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
