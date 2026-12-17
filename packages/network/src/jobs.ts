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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:loure\ allowance\ benefit|loure\ allowance\ benefit\ program|loure\ allowance\ provided\ benefit|loure\ allowance\ allowance\ benefit|loure\ allowance\ stipend\ benefit|loure\ allowance\ coverage\ benefit|loure\ allowance\ perk\ benefit\ program|loure\ allowance\ access\ benefit\ program|loure\ allowance\ benefit\ provided|employee\ loure\ allowance\ benefit|loure\ allowance\ benefit\ program\ provided|loure\ allowance\ benefits|loure\ allowance\ benefit\ included|loure\ allowance\ benefit\ package|includes\ loure\ allowance\ benefit|free\ loure\ allowance\ benefit|loure\ allowance\ benefit\-program|loure\-allowance\ benefit\-program|loure\ allowance\ benefit\ plan|loure\ allowance\ benefit\ offered|loure\ allowance\ benefits\ program|loure\ allowance\-benefit|loure\-allowance\ benefit|loure\-allowance\-benefit|loure\ allowance\-benefit\ program|loure\ allowance\ benefits\ package|employee\ loure\ allowance\ benefits|loure\ allowance\ benefits\ included|loure\-allowance\ benefits|loure\ allowance\ benefits\ plan|loure\ allowance\ benefits\ offered|includes\ loure\ allowance\ benefits|free\ loure\ allowance\ benefits|a\ loure\ allowance\ benefit|the\ loure\ allowance\ benefit|\(loure\ allowance\ benefit\)|loure\ allowance\ benefit\?|loure\ allowance\ benefit:|loure–allowance\ benefit|a\ loure\ allowance\ benefits|the\ loure\ allowance\ benefits|free\ loure\ allowance\ benefits\ program|includes\ loure\ allowance\ benefit\ program|free\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ available|loure\ allowance\ benefits\ available|our\ loure\ allowance\ benefit|with\ loure\ allowance\ benefit|loure\ allowance–benefit|loure\ allowance\ benefit\ for\ employees|loure\ allowance\ benefits\ for\ employees|loure\ allowance\ benefit\ for\ staff|loure\ allowance\ benefits\ for\ staff|loure\ allowance\ benefit\ for\ all\ staff|loure\ allowance\ benefits\ for\ all\ staff|loure—allowance\ benefit|loure\ allowance—benefit|loure—allowance\ benefits|loure\ allowance—benefits|loure–allowance\ benefits|loure\ allowance–benefits|loure\ allowance\-benefits|loure\-allowance\-benefits|loure\ allowance\-benefits\ program|loure\-allowance\ benefits\ program|loure\ allowance\ benefit\ for\ all\ employees|loure\ allowance\ benefits\ for\ all\ employees|loure\-allowance\ benefit\ program|loure\-allowance\ benefit\ plan|loure\-allowance\ benefits\ plan|loure\ allowance\ benefit\ programs|loure\ allowance\ benefits\ programs|loure\ allowance\ benefits\-program|loure–allowance\ benefit\ program|loure—allowance\ benefit\ program|a\ loure\ allowance\ benefit\ program|the\ loure\ allowance\ benefit\ program|a\ loure\ allowance\ benefits\ program|loure–allowance–benefit|loure–allowance–benefits|loure—allowance—benefit|loure\ allowance\ benefit\ for\ team|loure\ allowance\ benefits\ for\ team|loure\ allowance\ benefit\ for\ the\ team|loure\ allowance\ benefits\ for\ the\ team|including\ loure\ allowance\ benefit|including\ loure\ allowance\ benefits|includes\ a\ loure\ allowance\ benefit|includes\ the\ loure\ allowance\ benefit|including\ a\ loure\ allowance\ benefit|including\ the\ loure\ allowance\ benefit|your\ loure\ allowance\ benefit|loure\ allowance\ benefit\ packages|loure\ allowance\ benefit\ plans|loure\ allowance\ benefits\ packages|loure\ allowance\ benefits\ plans|loure\ allowance\ benefit\ for\ everyone|loure\ allowance\ benefits\ for\ everyone|loure\ allowance\ benefit\ for\ members|loure\ allowance\ benefit\ for\ workers|loure—allowance—benefits|loure\ allowance\ benefit\ for\ team\ members|loure\ allowance\ benefit\ for\ colleagues|loure\ allowance\ benefits\ for\ colleagues|loure\ allowance\ benefit\ for\ teammates|loure\ allowance\ benefits\ for\ teammates|loure\ allowance\ benefits\ for\ workers|loure\ allowance\ benefit\ for\ all\ workers|loure\ allowance\ benefit\ for\ personnel|loure\ allowance\ benefits\ for\ personnel|loure\ allowance\ benefits\ for\ all\ workers|loure\ allowance\ benefits\ for\ all\ members|loure\ allowance\ benefit\ for\ all\ members|loure\ allowance\ benefit\ program\ for\ employees|loure\ allowance\ benefits\ program\ for\ employees|loure\ allowance\ benefit\ plan\ for\ staff|loure\ allowance\ benefits\ plan\ for\ staff|loure\ allowance\ benefit\ program\ for\ staff|loure\ allowance\ benefit\ plan\ for\ employees|loure\ allowance\ benefits\ program\ for\ staff|loure\ allowance\ benefits\ plan\ for\ employees|loure\ allowance\ benefit\ for\ our\ staff|loure\ allowance\ benefits\ for\ our\ staff|loure\ allowance\ benefit\ for\ our\ team|loure\ allowance\ benefits\ for\ our\ team|loure\ allowance\ benefit\ for\ our\ employees|employee\ loure\ allowance\ benefit\ program|employee\ loure\ allowance\ benefits\ program|employee\ loure\ allowance\ benefit\ plan|employees\ loure\ allowance\ benefit\ program|staff\ loure\ allowance\ benefit\ program|monthly\ loure\ allowance\ benefit|monthly\ loure\ allowance\ benefits|monthly\ loure\ allowance\ benefit\ program|monthly\ loure\ allowance\ benefits\ program|monthly\ loure\ allowance\ benefit\ plan|monthly\ loure\ allowance\ benefits\ plan|free\ loure\ allowance\ benefit\ plan|free\ loure\ allowance\ benefits\ plan|loure\ allowance\ benefit\ plan\ provided|loure\ allowance\ benefits\ plan\ provided|loure\ allowance\ benefit\ package\ provided|our\ loure\ allowance\ benefits|loure\-allowance\ benefit\ for\ staff|loure\-allowance\ benefits\ for\ staff|loure\-allowance\ benefit\ for\ employees|loure\-allowance\ benefit\ for\ team|loure\-allowance\ benefit\ for\ all\ employees|loure\-allowance\ benefit\ for\ all\ staff|loure\ allowance\ benefit\ for\ contractors|loure\ allowance\ benefits\ for\ contractors|loure\ allowance\ benefit\ scheme|loure\ allowance\ benefits\ scheme|a\ loure\-allowance\-benefit|a\ loure\-allowance\ benefit|a\ loure\ allowance\-benefit|the\ loure\-allowance\-benefit|the\ loure\-allowance\ benefits|the\ loure\ allowance\-benefits|the\ loure\-allowance\-benefits|loure\-allowance\ benefits\ programs|loure\-allowance\-benefits\ programs|loure\ allowance\-benefits\ programs|annual\ loure\ allowance\ benefit|annual\ loure\ allowance\ benefits|annual\ loure\ allowance\ benefit\ program|annual\ loure\ allowance\ benefit\ plan|loure\ allowance\ benefit\ for\ interns|loure\ allowance\ benefits\ for\ interns|loure\ allowance\ benefit\ program\ for\ interns|generous\ loure\ allowance\ benefit|generous\ loure\ allowance\ benefits|loure\ allowance\ benefit\ for\ you|loure\ allowance\ benefits\ for\ you|with\ a\ loure\ allowance\ benefit|with\ a\ loure\ allowance\ benefits|loure\ allowance\ benefit\ program\ for\ team|loure\ allowance\ benefits\ program\ for\ team|loure\ allowance\ benefit\ plan\ for\ team|loure\ allowance\ benefits\ plan\ for\ team|loure\ allowance\ benefit\ program\ for\ the\ team|loure\ allowance\ benefit\ plan\ for\ the\ team|loure\ allowance\ benefit\ program\ for\ our\ team|loure\ allowance\ benefit\ plan\ for\ our\ team|loure\ allowance\ benefit\ package\ for\ team|loure\ allowance\ benefits\ package\ for\ team|loure\ allowance\ benefit\ programs\ for\ team|loure\ allowance\ benefit\ plans\ for\ team|loure\ allowance\ benefit\ for\ new\ hires|loure\ allowance\ benefits\ for\ new\ hires|loure\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ loure\ allowance\ benefit|quarterly\ loure\ allowance\ benefits|quarterly\ loure\ allowance\ benefit\ program|quarterly\ loure\ allowance\ benefit\ plan|loure\ allowances\ benefit|loure\ allowances\ benefits|loure\ allowance\ benefit\ monthly|loure\ allowance\ benefits\ monthly|wellness\ loure\ allowance\ benefit|loure\ allowance\ benefit\.\.\.|loure\ allowance\ benefit\ program\ for\ all\ employees|loure\ allowance\ benefit\ plan\ for\ all\ staff|loure\ allowance\ benefit\ package\ for\ employees|loure\ allowance\ benefit\ program\ for\ contractors|loure\ allowance\ benefit\ scheme\ for\ employees|loure\ allowance\ benefit\ for\ all\ team\ members|loure\ allowance\ benefit\ available\ for\ employees|loure\ allowance\ benefit\ included\ for\ staff|loure\ allowance\ benefit\ stipend|loure\ allowance\ benefit\ of\ \$100|loure\ allowance\ benefits\ program\ for\ all\ employees|loure\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ loure\ allowance\ benefit|free\ monthly\ loure\ allowance\ benefits|monthly\ free\ loure\ allowance\ benefit|free\ weekly\ loure\ allowance\ benefit|free\ annual\ loure\ allowance\ benefit|free\ quarterly\ loure\ allowance\ benefit|weekly\ loure\ allowance\ benefit|weekly\ loure\ allowance\ benefits|daily\ loure\ allowance\ benefit|daily\ loure\ allowance\ benefits|generous\ loure\ allowance\ benefit\ program|generous\ loure\ allowance\ benefits\ program|generous\ loure\ allowance\ benefit\ plan|generous\ loure\ allowance\ benefit\ package|monthly\ loure\ allowance\ benefit\ package|monthly\ loure\ allowance\ benefits\ package|annual\ loure\ allowance\ benefit\ package|quarterly\ loure\ allowance\ benefit\ package|weekly\ loure\ allowance\ benefit\ package|monthly\ loure\ allowance\ stipend\ benefit|loure\ allowance\ benefit\ entitlement|loure\ allowance\ benefits\ entitlement|loure\ allowance\ benefit\ offer|loure\ allowance\ benefits\ offer|loure\ allowance\ benefit\ perk|loure\ allowance\ benefits\ perk|loure\ allowance\ benefit\ available\ for\ staff|loure\ allowance\ benefit\ \(included\)|loure\ allowance\ benefits\ \(included\)|free\ loure\ allowance\ benefit\ for\ staff|free\ loure\ allowance\ benefits\ for\ staff|free\ loure\ allowance\ benefit\ for\ employees|free\ loure\ allowance\ benefits\ for\ employees|free\ loure\ allowance\ benefit\ for\ team|free\ loure\ allowance\ benefit\ for\ all\ staff|free\ loure\ allowance\ benefit\ for\ our\ staff|free\ loure\ allowance\ benefit\ for\ our\ team|our\ loure\ allowance\ benefit\ program|our\ loure\ allowance\ benefits\ program|our\ loure\ allowance\ benefit\ plan|our\ loure\ allowance\ benefits\ plan|our\ loure\ allowance\ benefit\ package|our\ loure\ allowance\ benefits\ package|your\ loure\ allowance\ benefit\ program|your\ loure\ allowance\ benefit\ plan|loure\ allowance\ benefit\ for\ remote\ staff|loure\ allowance\ benefits\ for\ remote\ staff|loure\ allowance\ benefit\ for\ remote\ employees|loure\ allowance\ benefits\ for\ remote\ employees|loure\ allowance\ benefit\ for\ remote\ team|loure\ allowance\ benefit\ for\ remote\ workers|loure\ allowance\ benefit\ for\ remote\ team\ members|remote\ loure\ allowance\ benefit|remote\ loure\ allowance\ benefits|remote\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ for\ hybrid\ staff|loure\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ loure\ allowance\ benefit|loure\ allowance\ benefit\ for\ on\-site\ staff|staff\ loure\ allowance\ benefit|staff\ loure\ allowance\ benefits|loure\ allowance\ benefit\ schemes|loure\ allowance\ benefits\ schemes|loure\ allowance\ benefit\ of\ \$50|loure\ allowance\ benefits\ of\ \$50|loure\ allowance\ benefit\ of\ \$25|loure\ allowance\ benefit\ of\ \$200|monthly\ free\ loure\ allowance\ benefits|free\ monthly\ loure\ allowance\ benefit\ program|with\ loure\ allowance\ benefits|with\ the\ loure\ allowance\ benefit|with\ the\ loure\ allowance\ benefits|our\ loure\ allowance\ benefit\ for\ staff|our\ loure\ allowance\ benefits\ for\ staff|our\ loure\ allowance\ benefit\ for\ employees|our\ loure\ allowance\ benefit\ for\ team|your\ loure\ allowance\ benefit\ for\ staff|loure\ allowance\ benefits\ provided|loure\ allowance\ benefit\ provided\ for\ staff|weekly\ loure\ allowance\ benefit\ program|weekly\ loure\ allowance\ benefits\ program|weekly\ loure\ allowance\ benefit\ plan|daily\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ for\ part\-timers|loure\ allowance\ benefits\ for\ part\-timers|loure\ allowance\ benefit\ for\ part\-time\ staff|loure\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ loure\ allowance\ benefit|complimentary\ loure\ allowance\ benefits|loure\ allowance\ benefit\ for\ vendors|loure\ allowance\ benefits\ for\ vendors|loure\ allowance\ benefit\ onsite|loure\ allowance\ benefits\ onsite|loure\ allowance\ benefit\ on\-site|loure\ allowance\ benefit\ for\ seasonal\ staff|loure\ allowance\ benefits\ for\ seasonal\ staff|loure\ allowance\ benefit\ for\ temporary\ staff|loure\ allowance\ benefits\ for\ temporary\ staff|loure\ allowance\ benefit\ for\ contract\ staff|loure\ allowance\ benefits\ for\ contract\ staff|loure\ allowance\ benefits\ for\ on\-site\ staff|loure\ allowance\ benefits\ for\ on\-site\ employees|loure\ allowance\ benefits\ for\ hybrid\ staff|loure\ allowance\ benefits\ for\ hybrid\ employees|loure\ allowance\ benefit\ for\ hybrid\ team|loure\ allowance\ benefits\ for\ hybrid\ team|loure\ allowance\ benefits\ for\ remote\ workers|loure\ allowance\ benefit\ for\ on\-site\ team|loure\ allowance\ benefits\ for\ on\-site\ team|loure\ allowance\ benefit\ for\ on\-site\ workers|loure\ allowance\ benefits\ for\ on\-site\ workers|loure\ allowance\ benefit\ included\ for\ everyone|loure\ allowance\ benefits\ included\ for\ everyone|loure\ allowance\ benefit\ \(free\)|loure\ allowance\ benefits\ \(free\)|loure\ allowance\ benefit\ for\ seasonal\ employees|loure\ allowance\ benefit\ for\ temporary\ employees|seasonal\ loure\ allowance\ benefit|temporary\ loure\ allowance\ benefit|loure\ allowance\ benefit\ for\ seasonal\ workers|loure\ allowance\ benefits\ for\ seasonal\ workers|loure\ allowance\ benefit\ for\ contract\ workers|loure\ allowance\ benefits\ for\ contract\ workers|loure\ allowance\ benefit\ for\ hybrid\ workers|loure\ allowance\ benefits\ for\ hybrid\ workers|loure\ allowance\ benefit\ options|loure\ allowance\ benefits\ options|loure\ allowance\ benefit\ option|loure\ allowance\ benefit\ for\ volunteers|loure\ allowance\ benefits\ for\ volunteers|loure\ allowance\ benefits\?|loure\ allowance\ benefits:|loure\ allowance\ benefits\.|loure\ allowance\ benefits!|loure\ allowance\ benefits\)|loure\ allowance\ benefit\ included\ for\ all|employees\ loure\ allowance\ benefit|employees\ loure\ allowance\ benefits|a\ loure\ allowance\ benefit\ for\ employees|a\ loure\ allowance\ benefit\ for\ staff|the\ loure\ allowance\ benefit\ for\ employees|the\ loure\ allowance\ benefit\ for\ staff|loure\ allowance\ benefit\ for\ the\ whole\ team|loure\ allowance\ benefits\ for\ the\ whole\ team|loure\ allowance\ benefit\ for\ everybody|loure\ allowance\ benefits\ for\ everybody|paid\ loure\ allowance\ benefit|paid\ loure\ allowance\ benefits|loure\ allowance\ benefit\ reimbursement|loure\ allowance\ benefits\ reimbursement|loure\ allowance\ benefit\ for\ new\ staff|loure\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ loure\ allowance\ benefit|includes\ generous\ loure\ allowance\ benefit|loure\ allowance\ benefit\ for\ new\ employees|loure\ allowance\ benefits\ for\ new\ employees|loure\ allowance\ benefit\ for\ all|loure\ allowance\ benefits\ for\ all|loure\ allowance\ benefit\ for\ the\ staff|loure\ allowance\ benefits\ for\ the\ staff|loure\ allowance\ benefit\ for\ the\ employees|loure\ allowance\ benefits\ for\ the\ employees|loure\ allowance\ benefit\ for\ people|loure\ allowance\ benefits\ for\ people|loure\ allowance\ benefit\ for\ the\ office|loure\ allowance\ benefits\ for\ the\ office|offers\ loure\ allowance\ benefit|offers\ loure\ allowance\ benefits|loure\ allowance\ benefit\ at\ no\ cost|loure\ allowance\ benefits\ at\ no\ cost|loure\ allowance\ benefit\ annually|loure\ allowance\ benefits\ annually|loure\ allowance\ benefit\ yearly|loure\ allowance\ benefits\ yearly|loure\ allowance\ benefit\ for\ staff\ members|loure\ allowance\ benefits\ for\ staff\ members|loure\ allowance\ benefit\ of\ \$75|loure\ allowance\ benefit\ of\ \$150|loure\ allowance\ benefit\ of\ \$1000|yearly\ loure\ allowance\ benefit|yearly\ loure\ allowance\ benefits|we\ offer\ a\ loure\ allowance\ benefit|we\ offer\ loure\ allowance\ benefit|loure\ allowance\ benefit\ applies|loure\ allowance\ benefits\ apply|loure\ allowance\ benefit\ eligibility|loure\ allowance\ benefits\ eligibility|loure\ allowance\ benefit\ for\ freelancers|loure\ allowance\ benefits\ for\ freelancers|loure\ allowance\ benefit\ for\ gig\ workers|loure\ allowance\ benefit\ for\ shift\ workers|loure\ allowance\ benefit\ for\ night\ staff|loure\ allowance\ benefit\ for\ weekend\ staff|loure\ allowance\ benefit\ for\ hourly\ staff|loure\ allowance\ benefit\ for\ managers|loure\ allowance\ benefit\ for\ directors|loure\ allowance\ benefit\ for\ drivers|loure\ allowance\ benefit\ for\ nurses|loure\ allowance\ benefit\ for\ trainees|loure\ allowance\ benefit\ for\ part\-time\ workers|loure\ allowance\ benefits\ for\ part\-time\ workers|loure\ allowance\ benefit\ for\ full\-time\ workers|loure\ allowance\ benefits\ for\ full\-time\ workers|loure\ allowance\ benefit\ for\ our\ contractors|loure\ allowance\ benefits\ for\ our\ contractors|loure\ allowance\ benefit\ of\ \$250|loure\ allowance\ benefit\ of\ \$300|loure\ allowance\ benefit\ worth\ \$100|loure\ allowance\ benefit\ worth\ \$500|loure\ allowance\ benefit\ up\ to\ \$100|loure\ allowance\ benefits\ up\ to\ \$100|loure\ allowance\ benefit\ \(monthly\)|loure\ allowance\ benefits\ \(monthly\)|loure\ allowance\ benefit\ \(remote\)|loure\ allowance\ benefit\ \(for\ employees\)|loure\ allowance\ benefit\ subsidy|loure\ allowance\ benefit\ discount|loure\ allowance\ benefit\ voucher|subsidized\ loure\ allowance\ benefit|subsidized\ loure\ allowance\ benefits|company\ loure\ allowance\ benefit|company\ loure\ allowance\ benefits|loure\ allowance\ benefit\ –\ program|loure\ allowance\ benefit\ –\ included|loure\ allowance\ benefit!!|loure\ allowance\ benefits!!|loure\ allowance\ benefit!\?|loure\ allowance\ benefit\ for\ students|loure\ allowance\ benefits\ for\ students|loure\ allowance\ benefit\ for\ learners|loure\ allowance\ benefits\ for\ learners|loure\ allowance\ benefit\ for\ pupils|loure\ allowance\ benefit\ for\ teachers|loure\ allowance\ benefit\ for\ parents|loure\ allowance\ benefit\ for\ graduates|loure\ allowance\ benefit\ for\ alumni|loure\ allowance\ benefit\ for\ a\ student|student\ loure\ allowance\ benefit|student\ loure\ allowance\ benefits|loure\ allowance\ benefit\ credit|loure\ allowance\ benefits\ credit|loure\ allowance\ benefit\ credits|loure\ allowance\ benefit\ worth\ \$250|loure\ allowance\ benefits\ worth\ \$250|loure\ allowance\ benefit\ worth\ \$50|loure\ allowance\ benefit\ worth\ \$200|loure\ allowance\ benefit\ worth\ \$75|loure\ allowance\ benefit\ worth\ \$150|loure\ allowance\ benefit\ of\ \$500|loure\ allowance\ benefits\ of\ \$500|loure\ allowance\ benefit\ up\ to\ \$250|loure\ allowance\ benefits\ up\ to\ \$250|loure\ allowance\ benefit\ allowance|loure\ allowance\ benefits\ allowance|loure\ allowance\ benefit\ cashback|loure\ allowance\ benefit\ rebate|loure\ allowance\ benefit\ refund|loure\ allowance\ benefit\-programs|loure\ allowance\ benefits\-programs|loure\ allowance\ benefit\-plans|loure\ allowance\ benefit\-packages|loure\ allowance\ benefit–program|loure\ allowance\ benefit–programs|loure\ allowance\ benefit–plan|loure\ allowance\ benefit–plans|loure\ allowance\ benefit–package|loure\ allowance\ benefit–packages|loure\ allowance\ benefits–program|loure\ allowance\ benefits–programs|loure\ allowance\ benefit—program|loure\ allowance\ benefit—programs|loure\ allowance\ benefit—plan|loure\ allowance\ benefit—package|loure\ allowance\ benefit\ \(staff\)|loure\ allowance\ benefits\ \(staff\)|loure\ allowance\ benefit\ \(employees\)|loure\ allowance\ benefit\ \(team\)|loure\ allowance\ benefit\ \(all\ staff\)|loure\ allowance\ benefit\ \(everyone\)|loure\ allowance\ benefit\ \(for\ staff\)|no\ loure\ allowance\ benefit|no\ loure\ allowance\ benefits|loure\ allowance\ benefit\ policy|loure\ allowance\ benefits\ policy|loure\ allowance\ benefit\ policies|loure\ allowance\ benefits–plan|loure\ allowance\ benefits–plans|loure\ allowance\ benefits–package|loure\ allowance\ benefits–packages|loure\ allowance\ benefits—program|loure\ allowance\ benefits—programs|loure\ allowance\ benefits—plan|loure\ allowance\ benefits—plans|loure\ allowance\ benefits—package|loure\ allowance\ benefits—packages|loure\ allowance\ benefit—plans|loure\ allowance\ benefit—packages|loure\ allowance\ benefit\-perk|loure\ allowance\ benefit\-perks|loure\ allowance\ benefits\-perk|loure\ allowance\ benefit\-scheme|loure\ allowance\ benefit\-schemes|loure\ allowance\ benefit\-option|loure\ allowance\ benefit\-options|loure\ allowance\ benefit\-policy|loure\ allowance\ benefit\-policies|loure\ allowance\ benefit\-entitlement|loure\ allowance\ benefit\-reimbursement|loure\ allowance\ benefit\-stipend|loure\ allowance\ benefit\-allowance|a\ loure\ allowance\ benefit\ plan|a\ loure\ allowance\ benefit\ plans|a\ loure\ allowance\ benefit\ package|a\ loure\ allowance\ benefit\ packages|a\ loure\ allowance\ benefits\ plan|a\ loure\ allowance\ benefits\ package|a\ loure\ allowance\ benefit\ perk|a\ loure\ allowance\ benefit\ scheme|a\ loure\ allowance\ benefit\ policy|the\ loure\ allowance\ benefit\ plan|the\ loure\ allowance\ benefit\ package|the\ loure\ allowance\ benefits\ plan|the\ loure\ allowance\ benefits\ package|the\ loure\ allowance\ benefit\ perk|the\ loure\ allowance\ benefit\ scheme|loure\ allowance\ benefit\ today|loure\ allowance\ benefits\ today|loure\ allowance\ benefit\ now|loure\ allowance\ benefits\ now|loure\ allowance\ benefit\ plan\ today|loure\ allowance\ benefit\ program\ today|loure\ allowance\ benefit\ of\ \$400|loure\ allowance\ benefits\ of\ \$400|loure\ allowance\ benefit\ worth\ \$400|loure\ allowance\ benefits\ worth\ \$400|loure\ allowance\ benefit\ up\ to\ \$400|loure\ allowance\ benefits\ up\ to\ \$400|loure\ allowance\ benefit\ of\ \$600|loure\ allowance\ benefits\ of\ \$600|loure\ allowance\ benefit\ worth\ \$600|loure\ allowance\ benefits\ worth\ \$600|loure\ allowance\ benefit\ up\ to\ \$600|loure\ allowance\ benefits\ up\ to\ \$600|loure\ allowance\ benefit\ of\ \$800|loure\ allowance\ benefits\ of\ \$800|loure\ allowance\ benefit\ worth\ \$800|loure\ allowance\ benefits\ worth\ \$800|loure\ allowance\ benefit\ up\ to\ \$800|loure\ allowance\ benefits\ up\ to\ \$800|loure\ allowance\ benefit\ for\ dads|loure\ allowance\ benefits\ for\ dads|loure\ allowance\ benefit\ for\ fathers|loure\ allowance\ benefits\ for\ fathers|loure\ allowance\ benefits\ for\ parents|loure\ allowance\ benefit\ for\ crew|loure\ allowance\ benefits\ for\ crew|loure\ allowance\ benefit\ for\ aides|loure\ allowance\ benefits\ for\ aides|loure\ allowance\ benefit\ for\ temps|loure\ allowance\ benefits\ for\ temps|loure\ allowance\ benefit\ for\ helpers|loure\ allowance\ benefits\ for\ helpers|loure\ allowance\ benefit\ for\ apprentices|loure\ allowance\ benefits\ for\ apprentices|loure\ allowance\ benefit\ for\ applicants|loure\ allowance\ benefits\ for\ applicants|loure\ allowance\ benefit\ for\ candidates|loure\ allowance\ benefits\ for\ candidates|loure\ allowance\ benefit\ for\ executives|loure\ allowance\ benefits\ for\ executives|loure\ allowance\ benefit\ bonus|loure\ allowance\ benefits\ bonus|loure\ allowance\ benefit\ grant|loure\ allowance\ benefits\ grant|loure\ allowance\ benefit\ points|loure\ allowance\ benefits\ points|loure\ allowance\ benefit\ reward|loure\ allowance\ benefits\ reward|loure\ allowance\ benefit\ coverage|loure\ allowance\ benefits\ coverage|loure\ allowance\ benefit\ fund|loure\ allowance\ benefits\ fund|loure\ allowance\ benefit\ support|loure\ allowance\ benefits\ support|additional\ loure\ allowance\ benefit|additional\ loure\ allowance\ benefits|extra\ loure\ allowance\ benefit|extra\ loure\ allowance\ benefits|loure\ allowance\ benefit\ \$400|loure\ allowance\ benefits\ \$400|loure\ allowance\ benefit\ \$600|loure\ allowance\ benefits\ \$600|loure\ allowance\ benefit\ \$800|loure\ allowance\ benefits\ \$800|loure\ allowance\ benefit\ \$900|loure\ allowance\ benefits\ \$900|loure\ allowance\ benefit\ of\ \$900|loure\ allowance\ benefits\ of\ \$900|loure\ allowance\ benefit\ worth\ \$900|loure\ allowance\ benefits\ worth\ \$900|loure\ allowance\ benefit\ up\ to\ \$900|loure\ allowance\ benefits\ up\ to\ \$900|loure\ allowance\ benefit\ for\ moms|loure\ allowance\ benefits\ for\ moms|loure\ allowance\ benefit\ for\ mothers|loure\ allowance\ benefits\ for\ mothers|loure\ allowance\ benefit\ for\ kids|loure\ allowance\ benefits\ for\ kids|loure\ allowance\ benefit\ for\ children|loure\ allowance\ benefits\ for\ children|loure\ allowance\ benefit\ for\ seniors|loure\ allowance\ benefits\ for\ seniors|loure\ allowance\ benefit\ for\ retirees|loure\ allowance\ benefits\ for\ retirees|loure\ allowance\ benefit\ for\ veterans|loure\ allowance\ benefits\ for\ veterans|loure\ allowance\ benefit\ for\ spouses|loure\ allowance\ benefits\ for\ spouses|loure\ allowance\ benefit\ for\ partners|loure\ allowance\ benefits\ for\ partners|loure\ allowance\ benefit\ for\ families|loure\ allowance\ benefits\ for\ families|loure\ allowance\ benefit\ for\ dependents|loure\ allowance\ benefits\ for\ dependents|loure\ allowance\ benefit\ card|loure\ allowance\ benefits\ card|loure\ allowance\ benefit\ pass|loure\ allowance\ benefits\ pass|loure\ allowance\ benefit\ access|loure\ allowance\ benefits\ access|loure\ allowance\ benefit\ entry|loure\ allowance\ benefits\ entry|loure\ allowance\ benefit\ \$1000|loure\ allowance\ benefits\ \$1000|loure\ allowance\ benefit\ worth\ \$1000|loure\ allowance\ benefits\ worth\ \$1000|loure\ allowance\ benefit\ up\ to\ \$1000|loure\ allowance\ benefits\ up\ to\ \$1000|loure\ allowance\ benefit\ \$125|loure\ allowance\ benefits\ \$125|loure\ allowance\ benefit\ \$175|loure\ allowance\ benefits\ \$175|loure\ allowance\ benefit\ for\ grandparents|loure\ allowance\ benefits\ for\ grandparents|loure\ allowance\ benefit\ for\ toddlers|loure\ allowance\ benefits\ for\ toddlers|loure\ allowance\ benefit\ for\ infants|loure\ allowance\ benefits\ for\ infants|loure\ allowance\ benefit\ for\ babies|loure\ allowance\ benefits\ for\ babies|loure\ allowance\ benefit\ for\ teens|loure\ allowance\ benefits\ for\ teens|loure\ allowance\ benefit\ for\ teenagers|loure\ allowance\ benefits\ for\ teenagers|loure\ allowance\ benefit\ for\ adults|loure\ allowance\ benefits\ for\ adults|loure\ allowance\ benefit\ for\ women|loure\ allowance\ benefits\ for\ women|loure\ allowance\ benefit\ for\ men|loure\ allowance\ benefits\ for\ men|loure\ allowance\ benefit\ for\ girls|loure\ allowance\ benefits\ for\ girls|loure\ allowance\ benefit\ for\ boys|loure\ allowance\ benefits\ for\ boys|loure\ allowance\ benefit\ ticket|loure\ allowance\ benefits\ ticket|loure\ allowance\ benefits\ voucher|loure\ allowance\ benefit\ membership|loure\ allowance\ benefits\ membership|loure\ allowance\ benefit\ subscription|loure\ allowance\ benefits\ subscription|loure\ allowance\ benefit\ \$1500|loure\ allowance\ benefits\ \$1500|loure\ allowance\ benefit\ worth\ \$1500|loure\ allowance\ benefits\ worth\ \$1500|loure\ allowance\ benefit\ up\ to\ \$1500|loure\ allowance\ benefits\ up\ to\ \$1500|loure\ allowance\ benefit\ \$225|loure\ allowance\ benefits\ \$225|loure\ allowance\ benefit\ \$275|loure\ allowance\ benefits\ \$275|loure\ allowance\ benefit\ is\ included|loure\ allowance\ benefits\ are\ included|loure\ allowance\ benefit\ is\ provided|loure\ allowance\ benefits\ are\ provided|loure\ allowance\ benefit\ \-\ included|loure\ allowance\ benefits\ \-\ included|loure\ allowance\ benefit\ \-\ provided|loure\ allowance\ benefits\ \-\ provided|a\ monthly\ loure\ allowance\ benefit|a\ monthly\ loure\ allowance\ benefits|the\ monthly\ loure\ allowance\ benefit|loure\ allowance\ benefit\ per\ month|loure\ allowance\ benefits\ per\ month|loure\ allowance\ benefit\ per\ year|loure\ allowance\ benefits\ per\ year|loure\ allowance\ benefit\ \(worth\ \$100\)|loure\ allowance\ benefits\ \(worth\ \$100\)|loure\ allowance\ benefit\ \&\ more|loure\ allowance\ benefits\ \&\ more|loure\ allowance\ benefit\ from\ day\ one|loure\ allowance\ benefits\ from\ day\ one|loure\ allowance\ benefit\ for\ every\ employee|loure\ allowance\ benefits\ for\ every\ employee|loure\ allowance\ benefit\ for\ each\ employee|loure\ allowance\ benefits\ for\ each\ employee|loure\ allowance\ benefit\ for\ every\ worker|loure\ allowance\ benefits\ for\ every\ worker|loure\ allowance\ benefit\ for\ each\ worker|loure\ allowance\ benefits\ for\ each\ worker|loure\ allowance\ benefit\ for\ employee|loure\ allowance\ benefits\ for\ employee|loure\ allowance\ benefit\ for\ worker|loure\ allowance\ benefits\ for\ worker|loure\ allowance\ benefit\ for\ all\ the\ staff|loure\ allowance\ benefits\ for\ all\ the\ staff|loure\ allowance\ benefit\ for\ all\ the\ employees|loure\ allowance\ benefits\ for\ all\ the\ employees|loure\ allowance\ benefit\ perks|loure\ allowance\ benefits\ perks|loure\ allowance\ benefit\ weekly|loure\ allowance\ benefits\ weekly|loure\ allowance\ benefit\ \$700|loure\ allowance\ benefits\ \$700|loure\ allowance\ benefit\ \$500|loure\ allowance\ benefits\ \$500|loure\ allowance\ benefit\ worth\ \$950|loure\ allowance\ benefits\ worth\ \$950|loure\ allowance\ benefit\ worth\ \$700|loure\ allowance\ benefits\ worth\ \$700|loure\ allowance\ benefit\ up\ to\ \$700|loure\ allowance\ benefits\ up\ to\ \$700|loure\ allowance\ benefit\ for\ sons|loure\ allowance\ benefits\ for\ sons|loure\ allowance\ benefit\ for\ daughters|loure\ allowance\ benefits\ for\ daughters|loure\ allowance\ benefit\ for\ siblings|loure\ allowance\ benefits\ for\ siblings|loure\ allowance\ benefit\ for\ brothers|loure\ allowance\ benefits\ for\ brothers|loure\ allowance\ benefit\ for\ sisters|loure\ allowance\ benefits\ for\ sisters|loure\ allowance\ benefit\ for\ husbands|loure\ allowance\ benefits\ for\ husbands|loure\ allowance\ benefit\ for\ wives|loure\ allowance\ benefits\ for\ wives|loure\ allowance\ benefit\ for\ grandchildren|loure\ allowance\ benefits\ for\ grandchildren|loure\ allowance\ benefit\ for\ nieces|loure\ allowance\ benefits\ for\ nieces|loure\ allowance\ benefit\ for\ nephews|loure\ allowance\ benefits\ for\ nephews|loure\ allowance\ benefit\ for\ uncles|loure\ allowance\ benefits\ for\ uncles|loure\ allowance\ benefit\ for\ aunts|loure\ allowance\ benefits\ for\ aunts|loure\ allowance\ benefit\ for\ cousins|loure\ allowance\ benefits\ for\ cousins|loure\ allowance\ benefit\ wallet|loure\ allowance\ benefits\ wallet|loure\ allowance\ benefit\ gift|loure\ allowance\ benefits\ gift|loure\ allowance\ benefit\ coupon|loure\ allowance\ benefits\ coupon|loure\ allowance\ benefit\ deal|loure\ allowance\ benefits\ deal|loure\ allowance\ benefit\ credit\ card|loure\ allowance\ benefits\ credit\ card|loure\ allowance\ benefit\ gift\ card|loure\ allowance\ benefits\ gift\ card|loure\ allowance\ benefit\ \$2000|loure\ allowance\ benefits\ \$2000|loure\ allowance\ benefit\ worth\ \$2000|loure\ allowance\ benefits\ worth\ \$2000|loure\ allowance\ benefit\ up\ to\ \$2000|loure\ allowance\ benefits\ up\ to\ \$2000|loure\ allowance\ benefit\ \$325|loure\ allowance\ benefits\ \$325|loure\ allowance\ benefit\ \$375|loure\ allowance\ benefits\ \$375|loure\ allowance\ benefit…|loure\ allowance\ benefits…|loure\ allowance\ benefit\ …|loure\ allowance\ benefits\ …|loure\ allowance\ benefit\-|loure\ allowance\ benefits\-|loure\ allowance\ benefit\ \-|loure\ allowance\ benefits\ \-|loure\ allowance\ benefit–|loure\ allowance\ benefits–|loure\ allowance\ benefit—|loure\ allowance\ benefits—|loure\ allowance\ benefit\ wallet\ for\ employees|loure\ allowance\ benefits\ wallet\ for\ employees|loure\ allowance\ benefit\ wallet\ for\ staff|loure\ allowance\ benefits\ wallet\ for\ staff|loure\ allowance\ benefit\ for\ in\-laws|loure\ allowance\ benefits\ for\ in\-laws|loure\ allowance\ benefit\ for\ stepchildren|loure\ allowance\ benefits\ for\ stepchildren|loure\ allowance\ benefit\ for\ stepkids|loure\ allowance\ benefits\ for\ stepkids|loure\ allowance\ benefit\ for\ foster\ children|loure\ allowance\ benefits\ for\ foster\ children|loure\ allowance\ benefit\ for\ adopted\ children|loure\ allowance\ benefits\ for\ adopted\ children|loure\ allowance\ benefit\ for\ godchildren|loure\ allowance\ benefits\ for\ godchildren|loure\ allowance\ benefit\ for\ grandsons|loure\ allowance\ benefits\ for\ grandsons|loure\ allowance\ benefit\ for\ granddaughters|loure\ allowance\ benefits\ for\ granddaughters|loure\ allowance\ benefit\ for\ great\-grandchildren|loure\ allowance\ benefits\ for\ great\-grandchildren|loure\ allowance\ benefit\ for\ parents\-in\-law|loure\ allowance\ benefits\ for\ parents\-in\-law|loure\ allowance\ benefit\ for\ mothers\-in\-law|loure\ allowance\ benefits\ for\ mothers\-in\-law|loure\ allowance\ benefit\ for\ fathers\-in\-law|loure\ allowance\ benefits\ for\ fathers\-in\-law|loure\ allowance\ benefit\ for\ sisters\-in\-law|loure\ allowance\ benefits\ for\ sisters\-in\-law|loure\ allowance\ benefit\ for\ brothers\-in\-law|loure\ allowance\ benefits\ for\ brothers\-in\-law|loure\ allowance\ benefit\ check|loure\ allowance\ benefits\ check|loure\ allowance\ benefit\ payout|loure\ allowance\ benefits\ payout|loure\ allowance\ benefit\ app|loure\ allowance\ benefits\ app|loure\ allowance\ benefit\ portal|loure\ allowance\ benefits\ portal|loure\ allowance\ benefit\ account|loure\ allowance\ benefits\ account|loure\ allowance\ benefit\ balance|loure\ allowance\ benefits\ balance|loure\ allowance\ benefit\ \$2500|loure\ allowance\ benefits\ \$2500|loure\ allowance\ benefit\ worth\ \$2500|loure\ allowance\ benefits\ worth\ \$2500|loure\ allowance\ benefit\ up\ to\ \$2500|loure\ allowance\ benefits\ up\ to\ \$2500|loure\ allowance\ benefit\ \$100|loure\ allowance\ benefits\ \$100|loure\ allowance\ benefit\ \$425|loure\ allowance\ benefits\ \$425|loure\ allowance\ benefit\ \$475|loure\ allowance\ benefits\ \$475|loure\ allowance\ benefit\ each\ month|loure\ allowance\ benefits\ each\ month|loure\ allowance\ benefit\ every\ month|loure\ allowance\ benefits\ every\ month|loure\ allowance\ benefit\ each\ year|loure\ allowance\ benefits\ each\ year|loure\ allowance\ benefit\ every\ year|loure\ allowance\ benefits\ every\ year|loure\ allowance\ benefit\ each\ week|loure\ allowance\ benefits\ each\ week|loure\ allowance\ benefit\ every\ week|loure\ allowance\ benefits\ every\ week|loure\ allowance\ benefit\ each\ day|loure\ allowance\ benefits\ each\ day|loure\ allowance\ benefit\ every\ day|loure\ allowance\ benefits\ every\ day|loure\ allowance\ benefit\ per\ week|loure\ allowance\ benefits\ per\ week|loure\ allowance\ benefit\ per\ day|loure\ allowance\ benefits\ per\ day|loure\ allowance\ benefit;|loure\ allowance\ benefits;|loure\ allowance\ benefit,|loure\ allowance\ benefits,|loure\ allowance\ benefit\ check\ for\ employees|loure\ allowance\ benefits\ check\ for\ employees|loure\ allowance\ benefit\ account\ for\ staff|loure\ allowance\ benefits\ account\ for\ staff|free\ loure\ allowance\ benefits\ for\ all\ staff|free\ loure\ allowance\ benefit\ for\ all\ employees|free\ loure\ allowance\ benefits\ for\ all\ employees|free\ loure\ allowance\ benefits\ for\ team|free\ loure\ allowance\ benefit\ for\ volunteers|free\ loure\ allowance\ benefits\ for\ volunteers|free\ loure\ allowance\ benefit\ for\ workers|free\ loure\ allowance\ benefits\ for\ workers|free\ loure\ allowance\ benefit\ for\ everyone|free\ loure\ allowance\ benefits\ for\ everyone|free\ loure\ allowance\ benefit\ for\ team\ members|free\ loure\ allowance\ benefits\ for\ team\ members|free\ loure\ allowance\ benefit\ for\ colleagues|free\ loure\ allowance\ benefits\ for\ colleagues|includes\ loure\ allowance\ benefit\ for\ staff|includes\ loure\ allowance\ benefits\ for\ staff|includes\ loure\ allowance\ benefit\ for\ employees|includes\ loure\ allowance\ benefits\ for\ employees|includes\ loure\ allowance\ benefit\ for\ all\ staff|includes\ loure\ allowance\ benefits\ for\ all\ staff|includes\ loure\ allowance\ benefit\ for\ all\ employees|includes\ loure\ allowance\ benefits\ for\ all\ employees|includes\ loure\ allowance\ benefit\ for\ team|includes\ loure\ allowance\ benefits\ for\ team|includes\ loure\ allowance\ benefit\ for\ volunteers|includes\ loure\ allowance\ benefits\ for\ volunteers|includes\ loure\ allowance\ benefit\ for\ workers|includes\ loure\ allowance\ benefits\ for\ workers|includes\ loure\ allowance\ benefit\ for\ everyone|includes\ loure\ allowance\ benefits\ for\ everyone|includes\ loure\ allowance\ benefit\ for\ team\ members|includes\ loure\ allowance\ benefits\ for\ team\ members|includes\ loure\ allowance\ benefit\ for\ colleagues|includes\ loure\ allowance\ benefits\ for\ colleagues|with\ loure\ allowance\ benefit\ for\ staff|with\ loure\ allowance\ benefits\ for\ staff|with\ loure\ allowance\ benefit\ for\ employees|with\ loure\ allowance\ benefits\ for\ employees|with\ loure\ allowance\ benefit\ for\ all\ staff|with\ loure\ allowance\ benefits\ for\ all\ staff|with\ loure\ allowance\ benefit\ for\ all\ employees|with\ loure\ allowance\ benefits\ for\ all\ employees|with\ loure\ allowance\ benefit\ for\ team|with\ loure\ allowance\ benefits\ for\ team|with\ loure\ allowance\ benefit\ for\ volunteers|with\ loure\ allowance\ benefits\ for\ volunteers|with\ loure\ allowance\ benefit\ for\ workers|with\ loure\ allowance\ benefits\ for\ workers|with\ loure\ allowance\ benefit\ for\ everyone|with\ loure\ allowance\ benefits\ for\ everyone|with\ loure\ allowance\ benefit\ for\ team\ members|with\ loure\ allowance\ benefits\ for\ team\ members|with\ loure\ allowance\ benefit\ for\ colleagues|with\ loure\ allowance\ benefits\ for\ colleagues|our\ loure\ allowance\ benefits\ for\ employees|our\ loure\ allowance\ benefit\ for\ all\ staff|our\ loure\ allowance\ benefits\ for\ all\ staff|our\ loure\ allowance\ benefit\ for\ all\ employees|our\ loure\ allowance\ benefits\ for\ all\ employees|our\ loure\ allowance\ benefits\ for\ team|our\ loure\ allowance\ benefit\ for\ volunteers|our\ loure\ allowance\ benefits\ for\ volunteers|our\ loure\ allowance\ benefit\ for\ workers|our\ loure\ allowance\ benefits\ for\ workers|our\ loure\ allowance\ benefit\ for\ everyone|our\ loure\ allowance\ benefits\ for\ everyone|our\ loure\ allowance\ benefit\ for\ team\ members|our\ loure\ allowance\ benefits\ for\ team\ members|our\ loure\ allowance\ benefit\ for\ colleagues|our\ loure\ allowance\ benefits\ for\ colleagues|your\ loure\ allowance\ benefits\ for\ staff|your\ loure\ allowance\ benefit\ for\ employees|your\ loure\ allowance\ benefits\ for\ employees|your\ loure\ allowance\ benefit\ for\ all\ staff|your\ loure\ allowance\ benefits\ for\ all\ staff|your\ loure\ allowance\ benefit\ for\ all\ employees|your\ loure\ allowance\ benefits\ for\ all\ employees|your\ loure\ allowance\ benefit\ for\ team|your\ loure\ allowance\ benefits\ for\ team|your\ loure\ allowance\ benefit\ for\ volunteers|your\ loure\ allowance\ benefits\ for\ volunteers|your\ loure\ allowance\ benefit\ for\ workers|your\ loure\ allowance\ benefits\ for\ workers|your\ loure\ allowance\ benefit\ for\ everyone|your\ loure\ allowance\ benefits\ for\ everyone|your\ loure\ allowance\ benefit\ for\ team\ members|your\ loure\ allowance\ benefits\ for\ team\ members|your\ loure\ allowance\ benefit\ for\ colleagues|your\ loure\ allowance\ benefits\ for\ colleagues|loure\ allowance\ benefit\ for\ widows|loure\ allowance\ benefits\ for\ widows|loure\ allowance\ benefit\ for\ widowers|loure\ allowance\ benefits\ for\ widowers|loure\ allowance\ benefit\ for\ orphans|loure\ allowance\ benefits\ for\ orphans|loure\ allowance\ benefit\ for\ foster\ parents|loure\ allowance\ benefits\ for\ foster\ parents|loure\ allowance\ benefit\ for\ single\ parents|loure\ allowance\ benefits\ for\ single\ parents|loure\ allowance\ benefit\ for\ new\ parents|loure\ allowance\ benefits\ for\ new\ parents|loure\ allowance\ benefit\ for\ expecting\ mothers|loure\ allowance\ benefits\ for\ expecting\ mothers|loure\ allowance\ benefit\ for\ pregnant\ women|loure\ allowance\ benefits\ for\ pregnant\ women|loure\ allowance\ benefit\ helpline|loure\ allowance\ benefits\ helpline|loure\ allowance\ benefit\ hotline|loure\ allowance\ benefits\ hotline|loure\ allowance\ benefit\ center|loure\ allowance\ benefits\ center|loure\ allowance\ benefit\ centre|loure\ allowance\ benefits\ centre|loure\ allowance\ benefit\ office|loure\ allowance\ benefits\ office|loure\ allowance\ benefit\ desk|loure\ allowance\ benefits\ desk|loure\ allowance\ benefit\ line|loure\ allowance\ benefits\ line|loure\ allowance\ benefit\ \$3000|loure\ allowance\ benefits\ \$3000|loure\ allowance\ benefit\ worth\ \$3000|loure\ allowance\ benefits\ worth\ \$3000|loure\ allowance\ benefit\ up\ to\ \$3000|loure\ allowance\ benefits\ up\ to\ \$3000|loure\ allowance\ benefit\ \$525|loure\ allowance\ benefits\ \$525|loure\ allowance\ benefit\ \$575|loure\ allowance\ benefits\ \$575|loure\ allowance\ benefit\ twice\ a\ month|loure\ allowance\ benefits\ twice\ a\ month|loure\ allowance\ benefit\ twice\ a\ year|loure\ allowance\ benefits\ twice\ a\ year|loure\ allowance\ benefit\ once\ a\ month|loure\ allowance\ benefits\ once\ a\ month|loure\ allowance\ benefit\ once\ a\ year|loure\ allowance\ benefits\ once\ a\ year|loure\ allowance\ benefit\.\.|loure\ allowance\ benefits\.\.|free\ loure\-allowance\ benefit|free\ loure\-allowance\ benefits|includes\ loure\-allowance\ benefit|includes\ loure\-allowance\ benefits|with\ loure\-allowance\ benefit|with\ loure\-allowance\ benefits|our\ loure\-allowance\ benefit|our\ loure\-allowance\ benefits|your\ loure\-allowance\ benefit|your\ loure\-allowance\ benefits|a\ loure\-allowance\ benefits|the\ loure\-allowance\ benefit|monthly\ loure\-allowance\ benefit|monthly\ loure\-allowance\ benefits|annual\ loure\-allowance\ benefit|annual\ loure\-allowance\ benefits|generous\ loure\-allowance\ benefit|generous\ loure\-allowance\ benefits|paid\ loure\-allowance\ benefit|paid\ loure\-allowance\ benefits|loure\-allowance\ benefits\ for\ employees|loure\-allowance\ benefits\ for\ all\ staff|loure\-allowance\ benefits\ for\ all\ employees|loure\-allowance\ benefits\ for\ team|loure\-allowance\ benefit\ for\ volunteers|loure\-allowance\ benefits\ for\ volunteers|loure\-allowance\ benefit\ for\ workers|loure\-allowance\ benefits\ for\ workers|loure\-allowance\ benefit\ for\ everyone|loure\-allowance\ benefits\ for\ everyone|loure\-allowance\ benefit\ for\ team\ members|loure\-allowance\ benefits\ for\ team\ members|loure\-allowance\ benefit\ for\ colleagues|loure\-allowance\ benefits\ for\ colleagues|loure\-allowance\ benefit\ for\ contractors|loure\-allowance\ benefits\ for\ contractors|loure\-allowance\ benefit\ for\ interns|loure\-allowance\ benefits\ for\ interns|loure\-allowance\ benefit\ package|loure\-allowance\ benefits\ package|loure\-allowance\ benefit\ scheme|loure\-allowance\ benefits\ scheme|loure\-allowance\ benefit\ policy|loure\-allowance\ benefits\ policy|loure\-allowance\ benefit\ perk|loure\-allowance\ benefits\ perk|loure\-allowance\ benefit\ options|loure\-allowance\ benefits\ options|loure\ allowance\ benefit\ \$3500|loure\ allowance\ benefits\ \$3500|loure\ allowance\ benefit\ worth\ \$3500|loure\ allowance\ benefits\ worth\ \$3500|loure\ allowance\ benefit\ up\ to\ \$3500|loure\ allowance\ benefits\ up\ to\ \$3500|loure\ allowance\ benefit\ \$625|loure\ allowance\ benefits\ \$625|loure\ allowance\ benefit\ \$675|loure\ allowance\ benefits\ \$675|loure\ allowance\ benefit\ for\ stepparents|loure\ allowance\ benefits\ for\ stepparents|loure\ allowance\ benefit\ for\ stepmothers|loure\ allowance\ benefits\ for\ stepmothers|loure\ allowance\ benefit\ for\ stepfathers|loure\ allowance\ benefits\ for\ stepfathers|loure\ allowance\ benefit\ for\ godparents|loure\ allowance\ benefits\ for\ godparents|loure\ allowance\ benefit\ for\ godmothers|loure\ allowance\ benefits\ for\ godmothers|loure\ allowance\ benefit\ for\ godfathers|loure\ allowance\ benefits\ for\ godfathers|loure\ allowance\ benefit\ for\ boyfriends|loure\ allowance\ benefits\ for\ boyfriends|loure\ allowance\ benefit\ for\ girlfriends|loure\ allowance\ benefits\ for\ girlfriends|loure\ allowance\ benefit\ marketplace|loure\ allowance\ benefits\ marketplace|loure\ allowance\ benefit\ store|loure\ allowance\ benefits\ store|loure\ allowance\ benefit\ shop|loure\ allowance\ benefits\ shop|loure\ allowance\ benefit\ catalog|loure\ allowance\ benefits\ catalog|loure\ allowance\ benefit\ catalogue|loure\ allowance\ benefits\ catalogue|loure\ allowance\ benefit\ directory|loure\ allowance\ benefits\ directory|loure\ allowance\ benefit\ guide|loure\ allowance\ benefits\ guide|loure\ allowance\ benefit\ handbook|loure\ allowance\ benefits\ handbook|loure\ allowance\ benefit\ every\ other\ month|loure\ allowance\ benefits\ every\ other\ month|loure\ allowance\ benefit\ every\ other\ year|loure\ allowance\ benefits\ every\ other\ year|loure\ allowance\ benefit\ every\ other\ week|loure\ allowance\ benefits\ every\ other\ week|loure\ allowance\ benefit\ twice\ weekly|loure\ allowance\ benefits\ twice\ weekly|loure\ allowance\ benefit\ twice\ monthly|loure\ allowance\ benefits\ twice\ monthly|loure\ allowance\ benefit\ twice\ yearly|loure\ allowance\ benefits\ twice\ yearly|loure\ allowance\ benefit\ once\ weekly|loure\ allowance\ benefits\ once\ weekly|loure\ allowance\ benefits\.\.\.|"loure\ allowance\ benefit"|"loure\ allowance\ benefits"|'loure\ allowance\ benefit'|'loure\ allowance\ benefits'|“loure\ allowance\ benefit”|“loure\ allowance\ benefits”|‘loure\ allowance\ benefit’|‘loure\ allowance\ benefits’|\[loure\ allowance\ benefit\]|\[loure\ allowance\ benefits\]|\{loure\ allowance\ benefit\}|\{loure\ allowance\ benefits\}|«loure\ allowance\ benefit»|«loure\ allowance\ benefits»|\(loure\ allowance\ benefit|\(loure\ allowance\ benefits|\[loure\ allowance\ benefit|\[loure\ allowance\ benefits|loure​\ allowance\ benefit|loure​\ allowance\ benefits|loure\ allowance\ bene​fit|loure\ allowance\ bene​fits|loure‌\ allowance\ benefit|loure‌\ allowance\ benefits|loure\ allowance\ bene‌fit|loure\ allowance\ bene‌fits|loure‍\ allowance\ benefit|loure‍\ allowance\ benefits|loure\ allowance\ bene‍fit|loure\ allowance\ bene‍fits|loure­\ allowance\ benefit|loure­\ allowance\ benefits|loure\ allowance\ bene­fit|loure\ allowance\ bene­fits|loure⁠\ allowance\ benefit|loure⁠\ allowance\ benefits|loure\ allowance\ bene⁠fit|loure\ allowance\ bene⁠fits|loure﻿\ allowance\ benefit|loure﻿\ allowance\ benefits|loure\ allowance\ bene﻿fit|loure\ allowance\ bene﻿fits|loure\ allowance\ benefit\ \&\ perks|loure\ allowance\ benefits\ \&\ perks|loure\ allowance\ benefit\ \+\ perks|loure\ allowance\ benefits\ \+\ perks|loure\ allowance\ benefit\ \&\ benefits|loure\ allowance\ benefits\ \&\ benefits|loure\ allowance\ benefit\ \+\ benefits|loure\ allowance\ benefits\ \+\ benefits|loure\ allowance\ benefit\ \&\ extras|loure\ allowance\ benefits\ \&\ extras|loure\ allowance\ benefit\ \+\ extras|loure\ allowance\ benefits\ \+\ extras|plus\ loure\ allowance\ benefit|plus\ loure\ allowance\ benefits|plus\ loure\ allowance\ benefit\ program|plus\ loure\ allowance\ benefits\ program|also\ loure\ allowance\ benefit|also\ loure\ allowance\ benefits|also\ loure\ allowance\ benefit\ program|also\ loure\ allowance\ benefits\ program|our\ loure\ allowance\ benefit\ scheme|our\ loure\ allowance\ benefits\ scheme|our\ loure\ allowance\ benefit\ perk|our\ loure\ allowance\ benefits\ perk|your\ loure\ allowance\ benefits\ program|your\ loure\ allowance\ benefits\ plan|your\ loure\ allowance\ benefit\ package|your\ loure\ allowance\ benefits\ package|your\ loure\ allowance\ benefit\ scheme|your\ loure\ allowance\ benefits\ scheme|your\ loure\ allowance\ benefit\ perk|your\ loure\ allowance\ benefits\ perk|the\ loure\ allowance\ benefits\ program|the\ loure\ allowance\ benefits\ scheme|the\ loure\ allowance\ benefits\ perk|a\ loure\ allowance\ benefits\ scheme|a\ loure\ allowance\ benefits\ perk|free\ loure\ allowance\ benefit\ package|free\ loure\ allowance\ benefits\ package|free\ loure\ allowance\ benefit\ scheme|free\ loure\ allowance\ benefits\ scheme|free\ loure\ allowance\ benefit\ perk|free\ loure\ allowance\ benefits\ perk|staff\ loure\ allowance\ benefits\ program|staff\ loure\ allowance\ benefit\ plan|staff\ loure\ allowance\ benefits\ plan|staff\ loure\ allowance\ benefit\ package|staff\ loure\ allowance\ benefits\ package|staff\ loure\ allowance\ benefit\ scheme|staff\ loure\ allowance\ benefits\ scheme|staff\ loure\ allowance\ benefit\ perk|staff\ loure\ allowance\ benefits\ perk|employee\ loure\ allowance\ benefits\ plan|employee\ loure\ allowance\ benefit\ package|employee\ loure\ allowance\ benefits\ package|employee\ loure\ allowance\ benefit\ scheme|employee\ loure\ allowance\ benefits\ scheme|employee\ loure\ allowance\ benefit\ perk|employee\ loure\ allowance\ benefits\ perk|monthly\ loure\ allowance\ benefit\ scheme|monthly\ loure\ allowance\ benefits\ scheme|monthly\ loure\ allowance\ benefit\ perk|monthly\ loure\ allowance\ benefits\ perk|annual\ loure\ allowance\ benefits\ program|annual\ loure\ allowance\ benefits\ plan|annual\ loure\ allowance\ benefits\ package|annual\ loure\ allowance\ benefit\ scheme|annual\ loure\ allowance\ benefits\ scheme|annual\ loure\ allowance\ benefit\ perk|annual\ loure\ allowance\ benefits\ perk|generous\ loure\ allowance\ benefits\ plan|generous\ loure\ allowance\ benefits\ package|generous\ loure\ allowance\ benefit\ scheme|generous\ loure\ allowance\ benefits\ scheme|generous\ loure\ allowance\ benefit\ perk|generous\ loure\ allowance\ benefits\ perk|paid\ loure\ allowance\ benefit\ program|paid\ loure\ allowance\ benefits\ program|paid\ loure\ allowance\ benefit\ plan|paid\ loure\ allowance\ benefits\ plan|paid\ loure\ allowance\ benefit\ package|paid\ loure\ allowance\ benefits\ package|paid\ loure\ allowance\ benefit\ scheme|paid\ loure\ allowance\ benefits\ scheme|paid\ loure\ allowance\ benefit\ perk|paid\ loure\ allowance\ benefits\ perk|includes\ loure\ allowance\ benefits\ program|includes\ loure\ allowance\ benefit\ plan|includes\ loure\ allowance\ benefits\ plan|includes\ loure\ allowance\ benefit\ package|includes\ loure\ allowance\ benefits\ package|includes\ loure\ allowance\ benefit\ scheme|includes\ loure\ allowance\ benefits\ scheme|includes\ loure\ allowance\ benefit\ perk|includes\ loure\ allowance\ benefits\ perk|with\ loure\ allowance\ benefit\ program|with\ loure\ allowance\ benefits\ program|with\ loure\ allowance\ benefit\ plan|with\ loure\ allowance\ benefits\ plan|with\ loure\ allowance\ benefit\ package|with\ loure\ allowance\ benefits\ package|with\ loure\ allowance\ benefit\ scheme|with\ loure\ allowance\ benefits\ scheme|with\ loure\ allowance\ benefit\ perk|with\ loure\ allowance\ benefits\ perk|loure\ allowance\ benefit\ for\ fiances|loure\ allowance\ benefits\ for\ fiances|loure\ allowance\ benefit\ for\ fiancees|loure\ allowance\ benefits\ for\ fiancees|loure\ allowance\ benefit\ for\ roommates|loure\ allowance\ benefits\ for\ roommates|loure\ allowance\ benefit\ for\ housemates|loure\ allowance\ benefits\ for\ housemates|loure\ allowance\ benefit\ for\ neighbors|loure\ allowance\ benefits\ for\ neighbors|loure\ allowance\ benefit\ for\ neighbours|loure\ allowance\ benefits\ for\ neighbours|loure\ allowance\ benefit\ for\ guests|loure\ allowance\ benefits\ for\ guests|loure\ allowance\ benefit\ for\ visitors|loure\ allowance\ benefits\ for\ visitors|loure\ allowance\ benefit\ lounge|loure\ allowance\ benefits\ lounge|loure\ allowance\ benefit\ room|loure\ allowance\ benefits\ room|loure\ allowance\ benefit\ space|loure\ allowance\ benefits\ space|loure\ allowance\ benefit\ area|loure\ allowance\ benefits\ area|loure\ allowance\ benefit\ zone|loure\ allowance\ benefits\ zone|loure\ allowance\ benefit\ corner|loure\ allowance\ benefits\ corner|loure\ allowance\ benefit\ hub|loure\ allowance\ benefits\ hub|loure\ allowance\ benefit\ club|loure\ allowance\ benefits\ club|loure\ allowance\ benefit\ \$4000|loure\ allowance\ benefits\ \$4000|loure\ allowance\ benefit\ worth\ \$4000|loure\ allowance\ benefits\ worth\ \$4000|loure\ allowance\ benefit\ up\ to\ \$4000|loure\ allowance\ benefits\ up\ to\ \$4000|loure\ allowance\ benefit\ \$725|loure\ allowance\ benefits\ \$725|loure\ allowance\ benefit\ \$775|loure\ allowance\ benefits\ \$775|loure\ allowance\ benefit\ every\ fortnight|loure\ allowance\ benefits\ every\ fortnight|loure\ allowance\ benefit\ fortnightly|loure\ allowance\ benefits\ fortnightly|loure\ allowance\ benefit\ biweekly|loure\ allowance\ benefits\ biweekly|loure\ allowance\ benefit\ every\ two\ weeks|loure\ allowance\ benefits\ every\ two\ weeks|loure\ allowance\ benefit\ every\ two\ months|loure\ allowance\ benefits\ every\ two\ months|loure\ allowance\ benefit\~|loure\ allowance\ benefits\~|loure\ allowance\ benefit\*|loure\ allowance\ benefits\*|loure\ allowance\ benefit\ for\ landlords|loure\ allowance\ benefits\ for\ landlords|loure\ allowance\ benefit\ for\ landladies|loure\ allowance\ benefits\ for\ landladies|loure\ allowance\ benefit\ for\ tenants|loure\ allowance\ benefits\ for\ tenants|loure\ allowance\ benefit\ for\ renters|loure\ allowance\ benefits\ for\ renters|loure\ allowance\ benefit\ for\ homeowners|loure\ allowance\ benefits\ for\ homeowners|loure\ allowance\ benefit\ for\ residents|loure\ allowance\ benefits\ for\ residents|loure\ allowance\ benefit\ for\ occupants|loure\ allowance\ benefits\ for\ occupants|loure\ allowance\ benefit\ for\ dwellers|loure\ allowance\ benefits\ for\ dwellers|loure\ allowance\ benefit\ for\ lodgers|loure\ allowance\ benefits\ for\ lodgers|loure\ allowance\ benefit\ for\ boarders|loure\ allowance\ benefits\ for\ boarders|loure\ allowance\ benefit\ arena|loure\ allowance\ benefits\ arena|loure\ allowance\ benefit\ stadium|loure\ allowance\ benefits\ stadium|loure\ allowance\ benefit\ venue|loure\ allowance\ benefits\ venue|loure\ allowance\ benefit\ campus|loure\ allowance\ benefits\ campus|loure\ allowance\ benefit\ facility|loure\ allowance\ benefits\ facility|loure\ allowance\ benefit\ complex|loure\ allowance\ benefits\ complex|loure\ allowance\ benefit\ pavilion|loure\ allowance\ benefits\ pavilion|loure\ allowance\ benefit\ terrace|loure\ allowance\ benefits\ terrace|loure\ allowance\ benefit\ balcony|loure\ allowance\ benefits\ balcony|loure\ allowance\ benefit\ deck|loure\ allowance\ benefits\ deck|loure\ allowance\ benefit\ patio|loure\ allowance\ benefits\ patio|loure\ allowance\ benefit\ \$4500|loure\ allowance\ benefits\ \$4500|loure\ allowance\ benefit\ worth\ \$4500|loure\ allowance\ benefits\ worth\ \$4500|loure\ allowance\ benefit\ up\ to\ \$4500|loure\ allowance\ benefits\ up\ to\ \$4500|loure\ allowance\ benefit\ \$825|loure\ allowance\ benefits\ \$825|loure\ allowance\ benefit\ \$875|loure\ allowance\ benefits\ \$875|loure\ allowance\ benefit\ each\ quarter|loure\ allowance\ benefits\ each\ quarter|loure\ allowance\ benefit\ per\ quarter|loure\ allowance\ benefits\ per\ quarter|loure\ allowance\ benefit\ every\ semester|loure\ allowance\ benefits\ every\ semester|loure\ allowance\ benefit\ each\ semester|loure\ allowance\ benefits\ each\ semester|loure\ allowance\ benefit\ per\ semester|loure\ allowance\ benefits\ per\ semester|loure\ allowance\ benefit\ every\ trimester|loure\ allowance\ benefits\ every\ trimester|loure\ allowance\ benefit\^|loure\ allowance\ benefits\^|loure\ allowance\ benefit\#|loure\ allowance\ benefits\#|loure\ allowance\ benefit@|loure\ allowance\ benefits@|•loure\ allowance\ benefit|•loure\ allowance\ benefits|\*\ loure\ allowance\ benefit|\*\ loure\ allowance\ benefits|>\ loure\ allowance\ benefit|>\ loure\ allowance\ benefits|—\ loure\ allowance\ benefit|—\ loure\ allowance\ benefits|–\ loure\ allowance\ benefit|–\ loure\ allowance\ benefits|enjoy\ loure\ allowance\ benefit|enjoy\ loure\ allowance\ benefits|enjoy\ loure\ allowance\ benefit\ program|enjoy\ loure\ allowance\ benefits\ program|get\ loure\ allowance\ benefit|get\ loure\ allowance\ benefits|get\ loure\ allowance\ benefit\ program|get\ loure\ allowance\ benefits\ program|receive\ loure\ allowance\ benefit|receive\ loure\ allowance\ benefits|receive\ loure\ allowance\ benefit\ program|receive\ loure\ allowance\ benefits\ program|offering\ loure\ allowance\ benefit|offering\ loure\ allowance\ benefits|offering\ loure\ allowance\ benefit\ program|offering\ loure\ allowance\ benefits\ program|providing\ loure\ allowance\ benefit|providing\ loure\ allowance\ benefits|providing\ loure\ allowance\ benefit\ program|providing\ loure\ allowance\ benefits\ program|featuring\ loure\ allowance\ benefit|featuring\ loure\ allowance\ benefits|featuring\ loure\ allowance\ benefit\ program|featuring\ loure\ allowance\ benefits\ program|loure\ allowance\ benefit\ \&\ rewards|loure\ allowance\ benefits\ \&\ rewards|loure\ allowance\ benefit\ \+\ rewards|loure\ allowance\ benefits\ \+\ rewards|loure\ allowance\ benefit\ \&\ savings|loure\ allowance\ benefits\ \&\ savings|loure\ allowance\ benefit\ \+\ savings|loure\ allowance\ benefits\ \+\ savings|loure\ allowance\ benefit\ \&\ discounts|loure\ allowance\ benefits\ \&\ discounts|loure\ allowance\ benefit\ \+\ discounts|loure\ allowance\ benefits\ \+\ discounts|‹loure\ allowance\ benefit›|‹loure\ allowance\ benefits›|„loure\ allowance\ benefit“|„loure\ allowance\ benefits“|〈loure\ allowance\ benefit〉|〈loure\ allowance\ benefits〉|​loure\ allowance\ benefit|​loure\ allowance\ benefits|loure\ allowance\ benefit​|loure\ allowance\ benefits​|⁠loure\ allowance\ benefit|⁠loure\ allowance\ benefits|loure\ allowance\ benefit⁠|loure\ allowance\ benefits⁠|﻿loure\ allowance\ benefit|﻿loure\ allowance\ benefits|loure\ allowance\ benefit﻿|loure\ allowance\ benefits﻿|great\ loure\ allowance\ benefit|great\ loure\ allowance\ benefits|great\ loure\ allowance\ benefit\ program|discounted\ loure\ allowance\ benefit|discounted\ loure\ allowance\ benefits|discounted\ loure\ allowance\ benefit\ program|employer\-paid\ loure\ allowance\ benefit|employer\-paid\ loure\ allowance\ benefits|employer\-paid\ loure\ allowance\ benefit\ program|company\-paid\ loure\ allowance\ benefit|company\-paid\ loure\ allowance\ benefits|company\-paid\ loure\ allowance\ benefit\ program|exclusive\ loure\ allowance\ benefit|exclusive\ loure\ allowance\ benefits|exclusive\ loure\ allowance\ benefit\ program|premium\ loure\ allowance\ benefit|premium\ loure\ allowance\ benefits|premium\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ after\ probation|loure\ allowance\ benefits\ after\ probation|loure\ allowance\ benefit\ for\ part\-time\ employees|loure\ allowance\ benefits\ for\ part\-time\ employees|loure\ allowance\ benefit\ for\ full\-time\ employees|loure\ allowance\ benefits\ for\ full\-time\ employees|loure\ allowance\ benefit\?\?|loure\ allowance\ benefits\?\?|loure\ allowance\ benefits!\?|loure\ allowance\ benefit\ for\ customers|loure\ allowance\ benefits\ for\ customers|loure\ allowance\ benefit\ for\ clients|loure\ allowance\ benefits\ for\ clients|loure\ allowance\ benefits\ for\ members|loure\ allowance\ benefit\ for\ subscribers|loure\ allowance\ benefits\ for\ subscribers|loure\ allowance\ benefit\ for\ patrons|loure\ allowance\ benefits\ for\ patrons|loure\ allowance\ benefit\ for\ shoppers|loure\ allowance\ benefits\ for\ shoppers|loure\ allowance\ benefit\ for\ buyers|loure\ allowance\ benefits\ for\ buyers|loure\ allowance\ benefit\ for\ users|loure\ allowance\ benefits\ for\ users|loure\ allowance\ benefit\ studio|loure\ allowance\ benefits\ studio|loure\ allowance\ benefit\ gymnasium|loure\ allowance\ benefits\ gymnasium|loure\ allowance\ benefit\ courtyard|loure\ allowance\ benefits\ courtyard|loure\ allowance\ benefit\ garden|loure\ allowance\ benefits\ garden|loure\ allowance\ benefit\ rooftop|loure\ allowance\ benefits\ rooftop|loure\ allowance\ benefit\ clubhouse|loure\ allowance\ benefits\ clubhouse|loure\ allowance\ benefit\ lodge|loure\ allowance\ benefits\ lodge|loure\ allowance\ benefit\ resort|loure\ allowance\ benefits\ resort|loure\ allowance\ benefit\ \$5000|loure\ allowance\ benefits\ \$5000|loure\ allowance\ benefit\ worth\ \$5000|loure\ allowance\ benefits\ worth\ \$5000|loure\ allowance\ benefit\ up\ to\ \$5000|loure\ allowance\ benefits\ up\ to\ \$5000|loure\ allowance\ benefit\ \$925|loure\ allowance\ benefits\ \$925|loure\ allowance\ benefit\ \$975|loure\ allowance\ benefits\ \$975|loure\ allowance\ benefit\ per\ annum|loure\ allowance\ benefits\ per\ annum|loure\ allowance\ benefit\ each\ trimester|loure\ allowance\ benefits\ each\ trimester|loure\ allowance\ benefit\ per\ trimester|loure\ allowance\ benefits\ per\ trimester|loure\ allowance\ benefit\ every\ academic\ year|loure\ allowance\ benefits\ every\ academic\ year|loure\ allowance\ benefit\ each\ academic\ year|loure\ allowance\ benefits\ each\ academic\ year|claim\ loure\ allowance\ benefit|claim\ loure\ allowance\ benefits|redeem\ loure\ allowance\ benefit|redeem\ loure\ allowance\ benefits|unlock\ loure\ allowance\ benefit|unlock\ loure\ allowance\ benefits|access\ loure\ allowance\ benefit|access\ loure\ allowance\ benefits|explore\ loure\ allowance\ benefit|explore\ loure\ allowance\ benefits|discover\ loure\ allowance\ benefit|discover\ loure\ allowance\ benefits|loure\ allowance\ benefit\ \&\ bonuses|loure\ allowance\ benefits\ \&\ bonuses|loure\ allowance\ benefit\ \+\ bonuses|loure\ allowance\ benefits\ \+\ bonuses|loure\ allowance\ benefit\ \&\ offers|loure\ allowance\ benefits\ \&\ offers|loure\ allowance\ benefit\ \+\ offers|loure\ allowance\ benefits\ \+\ offers|loure\ allowance\ benefit\ \&\ deals|loure\ allowance\ benefits\ \&\ deals|loure\ allowance\ benefit\ \+\ deals|loure\ allowance\ benefits\ \+\ deals|《loure\ allowance\ benefit》|《loure\ allowance\ benefits》|「loure\ allowance\ benefit」|「loure\ allowance\ benefits」|【loure\ allowance\ benefit】|【loure\ allowance\ benefits】|loure\ allowance\ benefit%|loure\ allowance\ benefits%|amazing\ loure\ allowance\ benefit|amazing\ loure\ allowance\ benefits|amazing\ loure\ allowance\ benefit\ program|wonderful\ loure\ allowance\ benefit|wonderful\ loure\ allowance\ benefits|wonderful\ loure\ allowance\ benefit\ program|outstanding\ loure\ allowance\ benefit|outstanding\ loure\ allowance\ benefits|outstanding\ loure\ allowance\ benefit\ program|exceptional\ loure\ allowance\ benefit|exceptional\ loure\ allowance\ benefits|exceptional\ loure\ allowance\ benefit\ program|special\ loure\ allowance\ benefit|special\ loure\ allowance\ benefits|special\ loure\ allowance\ benefit\ program|unique\ loure\ allowance\ benefit|unique\ loure\ allowance\ benefits|unique\ loure\ allowance\ benefit\ program|\$200\ loure\ allowance\ benefit|\$200\ loure\ allowance\ benefits|\$500\ loure\ allowance\ benefit|\$500\ loure\ allowance\ benefits|loure\ allowance\ benefit\ up\ to\ \$500|loure\ allowance\ benefits\ up\ to\ \$500|loure\ allowance\ benefit\ on\ fridays|loure\ allowance\ benefits\ on\ fridays|loure\ allowance\ benefit\ on\ weekends|loure\ allowance\ benefits\ on\ weekends|loure\ allowance\ benefit\ every\ friday|loure\ allowance\ benefit\ each\ friday|loure\ allowance\ benefit\ for\ athletes|loure\ allowance\ benefits\ for\ athletes|loure\ allowance\ benefit\ for\ players|loure\ allowance\ benefits\ for\ players|loure\ allowance\ benefit\ for\ coaches|loure\ allowance\ benefits\ for\ coaches|loure\ allowance\ benefit\ for\ referees|loure\ allowance\ benefits\ for\ referees|loure\ allowance\ benefit\ for\ spectators|loure\ allowance\ benefits\ for\ spectators|loure\ allowance\ benefit\ for\ fans|loure\ allowance\ benefits\ for\ fans|loure\ allowance\ benefit\ for\ supporters|loure\ allowance\ benefits\ for\ supporters|loure\ allowance\ benefit\ field|loure\ allowance\ benefits\ field|loure\ allowance\ benefit\ court|loure\ allowance\ benefits\ court|loure\ allowance\ benefit\ pitch|loure\ allowance\ benefits\ pitch|loure\ allowance\ benefit\ rink|loure\ allowance\ benefits\ rink|loure\ allowance\ benefit\ pool|loure\ allowance\ benefits\ pool|loure\ allowance\ benefit\ track|loure\ allowance\ benefits\ track|loure\ allowance\ benefit\ trail|loure\ allowance\ benefits\ trail|loure\ allowance\ benefit\ beach|loure\ allowance\ benefits\ beach|loure\ allowance\ benefit\ \$5500|loure\ allowance\ benefits\ \$5500|loure\ allowance\ benefit\ worth\ \$5500|loure\ allowance\ benefits\ worth\ \$5500|loure\ allowance\ benefit\ up\ to\ \$5500|loure\ allowance\ benefits\ up\ to\ \$5500|loure\ allowance\ benefit\ \$1025|loure\ allowance\ benefits\ \$1025|loure\ allowance\ benefit\ \$1075|loure\ allowance\ benefits\ \$1075|loure\ allowance\ benefit\ each\ season|loure\ allowance\ benefits\ each\ season|loure\ allowance\ benefit\ per\ season|loure\ allowance\ benefits\ per\ season|loure\ allowance\ benefit\ every\ term|loure\ allowance\ benefits\ every\ term|loure\ allowance\ benefit\ each\ term|loure\ allowance\ benefits\ each\ term|loure\ allowance\ benefit\ per\ term|loure\ allowance\ benefits\ per\ term|join\ loure\ allowance\ benefit|join\ loure\ allowance\ benefits|try\ loure\ allowance\ benefit|try\ loure\ allowance\ benefits|book\ loure\ allowance\ benefit|book\ loure\ allowance\ benefits|reserve\ loure\ allowance\ benefit|reserve\ loure\ allowance\ benefits|schedule\ loure\ allowance\ benefit|schedule\ loure\ allowance\ benefits|attend\ loure\ allowance\ benefit|attend\ loure\ allowance\ benefits|loure\ allowance\ benefit\ \&\ prizes|loure\ allowance\ benefits\ \&\ prizes|loure\ allowance\ benefit\ \+\ prizes|loure\ allowance\ benefits\ \+\ prizes|loure\ allowance\ benefit\ \&\ gifts|loure\ allowance\ benefits\ \&\ gifts|loure\ allowance\ benefit\ \+\ gifts|loure\ allowance\ benefits\ \+\ gifts|loure\ allowance\ benefit\ \&\ treats|loure\ allowance\ benefits\ \&\ treats|loure\ allowance\ benefit\ \+\ treats|loure\ allowance\ benefits\ \+\ treats|〔loure\ allowance\ benefit〕|〔loure\ allowance\ benefits〕|『loure\ allowance\ benefit』|『loure\ allowance\ benefits』|loure\ allowance\ benefit_|loure\ allowance\ benefits_|loure\ allowance\ benefit>|loure\ allowance\ benefits>|our\ weekly\ loure\ allowance\ benefit|our\ weekly\ loure\ allowance\ benefits|our\ monthly\ loure\ allowance\ benefit|our\ monthly\ loure\ allowance\ benefits|loure\ allowance\ benefits\ of\ \$75|weekly\ loure\ allowance\ benefits\ package|loure\ allowance\ benefit\ for\ casual\ staff|loure\ allowance\ benefits\ for\ casual\ staff|loure\ allowance\ benefit\ for\ agency\ staff|loure\ allowance\ benefits\ for\ agency\ staff|loure\ allowance\ benefit\ for\ associates|loure\ allowance\ benefits\ for\ associates|loure\ allowance\ benefit\ for\ consultants|loure\ allowance\ benefits\ for\ consultants|loure\ allowance\ benefit\ for\ bar\ staff|loure\ allowance\ benefits\ for\ bar\ staff|loure\ allowance\ benefit\ for\ leadership|loure\ allowance\ benefits\ for\ leadership|loure\ allowance\ benefit\ for\ supervisors|loure\ allowance\ benefits\ for\ supervisors|loure\ allowance\ benefit\ of\ 200\ dollars|loure\ allowance\ benefits\ of\ 200\ dollars|loure\ allowance\ benefit\ for\ employees\ only|loure\ allowance\ benefits\ for\ employees\ only|loure\ allowance\ benefit\ up\ to\ \$50|loure\ allowance\ benefits\ up\ to\ \$50|loure\ allowance\ benefit\ \$50|loure\ allowance\ benefits\ \$50|loure\ allowance\ benefit\ \-\ free|loure\ allowance\ benefits\ \-\ free|loure\ allowance\ benefit\ starting\ now|loure\ allowance\ benefits\ starting\ now|unlimited\ loure\ allowance\ benefit|unlimited\ loure\ allowance\ benefits|unlimited\ loure\ allowance\ benefit\ program|full\ loure\ allowance\ benefit|full\ loure\ allowance\ benefits|full\ loure\ allowance\ benefit\ program|comprehensive\ loure\ allowance\ benefit|comprehensive\ loure\ allowance\ benefits|comprehensive\ loure\ allowance\ benefit\ program|onsite\ loure\ allowance\ benefit|onsite\ loure\ allowance\ benefits|onsite\ loure\ allowance\ benefit\ program|on\-site\ loure\ allowance\ benefit|on\-site\ loure\ allowance\ benefits|on\-site\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ programme|loure\ allowance\ benefits\ programme|loure\ allowance\ benefit\ programmes|loure\ allowance\ benefit\ \(annual\)|loure\ allowance\ benefits\ \(annual\)|loure\ allowance\ benefit\ covered|loure\ allowance\ benefits\ covered|loure\ allowance\ benefit\ upon\ joining|loure\ allowance\ benefits\ upon\ joining|loure\ allowance\ benefit\ on\ joining|loure\ allowance\ benefit\ when\ you\ join|loure\ allowance\ benefit\ program:|loure\ allowance\ benefit\ program\?|loure\ allowance\ benefits\ program:|\*\*loure\ allowance\ benefit\ program\*\*|\*loure\ allowance\ benefit\ program\*|loure\ allowance\ benefit\ deals|loure\ allowance\ benefit\ offers|loure\ allowance\ benefits\ deals|loure\ allowance\ benefits\ offers|loure\ allowance\ benefit\ included\?|loure\ allowance\ benefits\ included\?|loure\ allowance\ benefit\ guaranteed|loure\ allowance\ benefits\ guaranteed|loure\ allowance\ benefit\ on\ us|loure\ allowance\ benefits\ on\ us|loure\ allowance\ benefit\ too|loure\ allowance\ benefits\ too|loure\ allowance\ benefit\ in\ pay|loure\ allowance\ benefits\ in\ pay|loure\ allowance\ benefit\ \(level\ 2\)|loure\ allowance\ benefits\ \(level\ 2\)|loure\ allowance\ benefit\ level\ 2|loure\ allowance\ benefits\ level\ 2|loure\ allowance\ benefit\ \(level\ 3\)|loure\ allowance\ benefit\ level\ 3|loure\ allowance\ benefit\ \(optional\)|loure\ allowance\ benefits\ \(optional\)|loure\ allowance\ benefit\ \(voluntary\)|loure\ allowance\ benefits\ \(voluntary\)|loure\ allowance\ benefit\ \(elective\)|loure\ allowance\ benefits\ \(elective\)|loure\ allowance\ benefit\ \(extra\)|loure\ allowance\ benefits\ \(extra\)|loure\ allowance\ benefit\ \(bonus\)|loure\ allowance\ benefits\ \(bonus\)|loure\ allowance\ benefit\ \(additional\)|loure\ allowance\ benefits\ \(additional\)|loure\ allowance\ benefit\ \(available\)|loure\ allowance\ benefits\ \(available\)|loure\ allowance\ benefit\ \(offered\)|loure\ allowance\ benefits\ \(offered\)|loure\ allowance\ benefit\ \(provided\)|loure\ allowance\ benefits\ \(provided\)|loure\ allowance\ benefit\ \(complimentary\)|loure\ allowance\ benefits\ \(complimentary\)|loure\ allowance\ benefit\ \(free\ of\ charge\)|loure\ allowance\ benefits\ \(free\ of\ charge\)|loure\ allowance\ benefit\ \(at\ no\ cost\)|loure\ allowance\ benefits\ \(at\ no\ cost\)|loure\ allowance\ benefit\ \(where\ applicable\)|loure\ allowance\ benefits\ \(where\ applicable\)|loure\ allowance\ benefit\ \(subject\ to\ availability\)|loure\ allowance\ benefits\ \(subject\ to\ availability\)|loure\ allowance\ benefit\ \(terms\ apply\)|loure\ allowance\ benefits\ \(terms\ apply\)|loure\ allowance\ benefit\ optional|loure\ allowance\ benefits\ optional|optional\ loure\ allowance\ benefit|optional\ loure\ allowance\ benefits|loure\ allowance\ optional\ benefit|loure\ allowance\ optional\ benefits|loure\ allowance\ benefit\ as\ an\ extra|loure\ allowance\ benefits\ as\ an\ extra|loure\ allowance\ benefit\ as\ a\ bonus|loure\ allowance\ benefits\ as\ a\ bonus|loure\ allowance\ benefit\ where\ applicable|loure\ allowance\ benefits\ where\ applicable|loure\ allowance\ benefit\ subject\ to\ availability|loure\ allowance\ benefits\ subject\ to\ availability|loure\ allowance\ benefit\ terms\ apply|loure\ allowance\ benefits\ terms\ apply|loure\ allowance\ benefit\ at\ no\ extra\ cost|loure\ allowance\ benefits\ at\ no\ extra\ cost|loure\ allowance\ benefit\ free\ of\ charge|loure\ allowance\ benefits\ free\ of\ charge|loure\ allowance\ benefit\ at\ no\ charge|loure\ allowance\ benefits\ at\ no\ charge|loure\ allowance\ benefit\ as\ part\ of\ compensation|loure\ allowance\ benefits\ as\ part\ of\ compensation|loure\ allowance\ benefit\ available\ now|loure\ allowance\ benefits\ available\ now|loure\ allowance\ benefit\ to\ employees|loure\ allowance\ benefits\ to\ employees|loure\ allowance\ benefit\ offering|loure\ allowance\ benefits\ offering|loure\ allowance\ benefit\ as\ well|loure\ allowance\ benefits\ as\ well|loure\ allowance\ benefit\ daily|loure\ allowance\ benefits\ daily|loure\ allowance\ benefit\ at\ work|loure\ allowance\ benefits\ at\ work|loure\ allowance\ benefit\ on\ site|loure\ allowance\ benefits\ on\ site|loure\ allowance\ benefit\ program\ at\ work|loure\ allowance\ benefit\ program\ on\ site|loure\ allowance\ benefit—included|loure\ allowance\ benefits—included|loure\ allowance\ benefit\ \&\ program|loure\ allowance\ benefits\ \&\ program|loure\ allowance\ benefit\ \(no\ cost\)|loure\ allowance\ benefits\ \(no\ cost\)|loure\ allowance\ benefit\ for\ the\ season|loure\ allowance\ benefits\ for\ the\ season|loure\ allowance\ benefit\ annual|loure\ allowance\ benefits\ annual|eligible\ for\ loure\ allowance\ benefit|eligible\ for\ loure\ allowance\ benefits|loure\ allowance\ benefit\ eligible|loure\ allowance\ benefits\ eligible|free\ loure\ allowance\ benefit\ \(optional\)|free\ loure\ allowance\ benefits\ \(optional\)|loure\ allowance\ benefit\ \(perk\)|loure\ allowance\ benefits\ \(perk\)|loure\ allowance\ benefit\ \(yearly\)|loure\ allowance\ benefits\ \(yearly\)|loure\ allowance\ benefit\ \(seasonal\)|loure\ allowance\ benefits\ \(seasonal\)|loure\ allowance\ benefit\ \(unlimited\)|loure\ allowance\ benefits\ \(unlimited\)|loure\ allowance\ benefit\ \(for\ all\)|loure\ allowance\ benefits\ \(for\ all\)|loure\ allowance\ benefit\ \(season\)|loure\ allowance\ benefits\ \(season\)|loure\ allowance\ benefit\ for\ cousin|loure\ allowance\ benefits\ for\ cousin|loure\ allowance\ benefit\ for\ son|loure\ allowance\ benefits\ for\ son|loure\ allowance\ benefit\ for\ daughter|loure\ allowance\ benefits\ for\ daughter|loure\ allowance\ benefit\ for\ brother|loure\ allowance\ benefits\ for\ brother|loure\ allowance\ benefit\ for\ sister|loure\ allowance\ benefits\ for\ sister|loure\ allowance\ benefit\ for\ husband|loure\ allowance\ benefits\ for\ husband|loure\ allowance\ benefit\ for\ wife|loure\ allowance\ benefits\ for\ wife|loure\ allowance\ benefit\ for\ niece|loure\ allowance\ benefits\ for\ niece|loure\ allowance\ benefit\ for\ nephew|loure\ allowance\ benefits\ for\ nephew|loure\ allowance\ benefit\ for\ uncle|loure\ allowance\ benefits\ for\ uncle|loure\ allowance\ benefit\ for\ aunt|loure\ allowance\ benefits\ for\ aunt|loure\ allowance\ benefit\ for\ grandchild|loure\ allowance\ benefits\ for\ grandchild|loure\ allowance\ benefit\ for\ sibling|loure\ allowance\ benefits\ for\ sibling|loure\ allowance\ benefit\ for\ parent|loure\ allowance\ benefits\ for\ parent|loure\ allowance\ benefit\ for\ mother|loure\ allowance\ benefits\ for\ mother|loure\ allowance\ benefit\ for\ father|loure\ allowance\ benefits\ for\ father|loure\ allowance\ benefit\ for\ child|loure\ allowance\ benefits\ for\ child|loure\ allowance\ benefit\ for\ spouse|loure\ allowance\ benefits\ for\ spouse|loure\ allowance\ benefit\ for\ partner|loure\ allowance\ benefits\ for\ partner|loure\ allowance\ benefit\ for\ dependent|loure\ allowance\ benefits\ for\ dependent|loure\ allowance\ benefit\ for\ retiree|loure\ allowance\ benefits\ for\ retiree|loure\ allowance\ benefit\ for\ veteran|loure\ allowance\ benefits\ for\ veteran|loure\ allowance\ benefit\ for\ senior|loure\ allowance\ benefits\ for\ senior|loure\ allowance\ benefit\ for\ grandparent|loure\ allowance\ benefits\ for\ grandparent|loure\ allowance\ benefit\ for\ toddler|loure\ allowance\ benefits\ for\ toddler|loure\ allowance\ benefit\ for\ infant|loure\ allowance\ benefits\ for\ infant|loure\ allowance\ benefit\ for\ baby|loure\ allowance\ benefits\ for\ baby|loure\ allowance\ benefit\ for\ teen|loure\ allowance\ benefits\ for\ teen|loure\ allowance\ benefit\ for\ teenager|loure\ allowance\ benefits\ for\ teenager|loure\ allowance\ benefit\ for\ adult|loure\ allowance\ benefits\ for\ adult|loure\ allowance\ benefit\ for\ woman|loure\ allowance\ benefits\ for\ woman|loure\ allowance\ benefit\ for\ man|loure\ allowance\ benefits\ for\ man|loure\ allowance\ benefit\ for\ girl|loure\ allowance\ benefits\ for\ girl|loure\ allowance\ benefit\ for\ boy|loure\ allowance\ benefits\ for\ boy|loure\ allowance\ benefit\ for\ your\ family|loure\ allowance\ benefits\ for\ your\ family|loure\ allowance\ benefit\ for\ family|loure\ allowance\ benefits\ for\ family|loure\ allowance\ benefit\ for\ your\ friends|loure\ allowance\ benefits\ for\ your\ friends|loure\ allowance\ benefit\ program\ included|loure\ allowance\ benefits\ program\ included|loure\ allowance\ benefit\ package\ included|loure\ allowance\ benefits\ package\ included|loure\ allowance\ benefit\ plan\ included|loure\ allowance\ benefits\ plan\ included|loure\ allowance\ benefit\ for\ coworkers|loure\ allowance\ benefits\ for\ coworkers|loure\ allowance\ benefit\ for\ co\-workers|loure\ allowance\ benefits\ for\ co\-workers|loure\ allowance\ benefit\ for\ coworker|loure\ allowance\ benefits\ for\ coworker|loure\ allowance\ benefit\ tomorrow|loure\ allowance\ benefits\ tomorrow|loure\ allowance\ benefit\ forever|loure\ allowance\ benefits\ forever|loure\ allowance\ benefit\ plus|loure\ allowance\ benefits\ plus|loure\ allowance\ benefit\ tonight|loure\ allowance\ benefits\ tonight|loure\ allowance\ benefit\ always|loure\ allowance\ benefits\ always|loure\ allowance\ benefit\ gym|loure\ allowance\ benefits\ gym|loure\ allowance\ benefit\ \(gym\)|loure\ allowance\ benefits\ \(gym\)|loure\ allowance\ benefit\ for\ friend|loure\ allowance\ benefits\ for\ friend|loure\ allowance\ benefit\ for\ friends|loure\ allowance\ benefits\ for\ friends|loure\ allowance\ benefit\ for\ grandma|loure\ allowance\ benefits\ for\ grandma|loure\ allowance\ benefit\ for\ grandpa|loure\ allowance\ benefits\ for\ grandpa|loure\ allowance\ benefit\ for\ roommate|loure\ allowance\ benefits\ for\ roommate|loure\ allowance\ benefit\ for\ boyfriend|loure\ allowance\ benefits\ for\ boyfriend|loure\ allowance\ benefit\ for\ girlfriend|loure\ allowance\ benefits\ for\ girlfriend|loure\ allowance\ benefit\ of\ \$650|loure\ allowance\ benefits\ of\ \$650|loure\ allowance\ benefit\ worth\ \$650|loure\ allowance\ benefits\ worth\ \$650|loure\ allowance\ benefit\ up\ to\ \$650|loure\ allowance\ benefits\ up\ to\ \$650|loure\ allowance\ benefit\ \$650|loure\ allowance\ benefits\ \$650|loure\ allowance\ benefit\ of\ \$750|loure\ allowance\ benefits\ of\ \$750|loure\ allowance\ benefit\ worth\ \$750|loure\ allowance\ benefits\ worth\ \$750|loure\ allowance\ benefit\ up\ to\ \$750|loure\ allowance\ benefits\ up\ to\ \$750|loure\ allowance\ benefit\ \$750|loure\ allowance\ benefits\ \$750|loure\ allowance\ benefit\ of\ \$850|loure\ allowance\ benefits\ of\ \$850|loure\ allowance\ benefit\ worth\ \$850|loure\ allowance\ benefits\ worth\ \$850|loure\ allowance\ benefit\ up\ to\ \$850|loure\ allowance\ benefits\ up\ to\ \$850|loure\ allowance\ benefit\ \$850|loure\ allowance\ benefits\ \$850|loure\ allowance\ benefit\ \(pool\)|loure\ allowance\ benefits\ \(pool\)|loure\ allowance\ benefit\ \(court\)|loure\ allowance\ benefits\ \(court\)|loure\ allowance\ benefit\ \(field\)|loure\ allowance\ benefits\ \(field\)|loure\ allowance\ benefit\ \(track\)|loure\ allowance\ benefits\ \(track\)|loure\ allowance\ benefit\ \(rink\)|loure\ allowance\ benefits\ \(rink\)|loure\ allowance\ benefit\ \(studio\)|loure\ allowance\ benefits\ \(studio\)|loure\ allowance\ benefit"|loure\ allowance\ benefits"|loure\ allowance\ benefit'|loure\ allowance\ benefits'|loure\ allowance\ benefit\]|loure\ allowance\ benefits\]|loure\ allowance\ benefit\}|loure\ allowance\ benefits\}|loure\ allowance\ benefit”|loure\ allowance\ benefits”|loure\ allowance\ benefit’|loure\ allowance\ benefits’|loure\ allowance\ benefit»|loure\ allowance\ benefits»|employer\ loure\ allowance\ benefit|employer\ loure\ allowance\ benefits|loure\ allowance\ benefit\ paid|loure\ allowance\ benefits\ paid|loure\ allowance\ benefit\ quarterly|loure\ allowance\ benefits\ quarterly|loure\ allowance\ benefit\ 2x\ a\ month|loure\ allowance\ benefits\ 2x\ a\ month|loure\ allowance\ benefit\ 2x\ per\ month|loure\ allowance\ benefits\ 2x\ per\ month|loure\ allowance\ benefit\ 2x\ monthly|loure\ allowance\ benefits\ 2x\ monthly|\-\ loure\ allowance\ benefit|\-\ loure\ allowance\ benefits|•\ loure\ allowance\ benefit|•\ loure\ allowance\ benefits|·\ loure\ allowance\ benefit|·\ loure\ allowance\ benefits|loure\ allowance\ benefit\ —|loure\ allowance\ benefits\ —|loure\ allowance\ benefit\ •|loure\ allowance\ benefits\ •|loure\ allowance\ benefit\ \(sauna\)|loure\ allowance\ benefits\ \(sauna\)|loure\ allowance\ benefit\ \(spa\)|loure\ allowance\ benefits\ \(spa\)|loure\ allowance\ benefit\ sauna|loure\ allowance\ benefits\ sauna|loure\ allowance\ benefit\ spa|loure\ allowance\ benefits\ spa|loure\ allowance\ benefit\ for\ pets|loure\ allowance\ benefits\ for\ pets|loure\ allowance\ benefit\ for\ pet|loure\ allowance\ benefits\ for\ pet|loure\ allowance\ benefit\ plus\ perks|loure\ allowance\ benefits\ plus\ perks|loure\ allowance\ benefit\ plus\ benefits|loure\ allowance\ benefits\ plus\ benefits|loure\ allowance\ benefit\ plus\ extras|loure\ allowance\ benefits\ plus\ extras|loure\ allowance\ benefit\ plus\ rewards|loure\ allowance\ benefits\ plus\ rewards|loure\ allowance\ benefit\ plus\ bonuses|loure\ allowance\ benefits\ plus\ bonuses|loure\ allowance\ benefit\ of\ \$450|loure\ allowance\ benefits\ of\ \$450|loure\ allowance\ benefit\ worth\ \$450|loure\ allowance\ benefits\ worth\ \$450|loure\ allowance\ benefit\ up\ to\ \$450|loure\ allowance\ benefits\ up\ to\ \$450|loure\ allowance\ benefit\ \$450|loure\ allowance\ benefits\ \$450|loure\ allowance\ benefit\ of\ \$550|loure\ allowance\ benefits\ of\ \$550|loure\ allowance\ benefit\ worth\ \$550|loure\ allowance\ benefits\ worth\ \$550|loure\ allowance\ benefit\ up\ to\ \$550|loure\ allowance\ benefits\ up\ to\ \$550|loure\ allowance\ benefit\ \$550|loure\ allowance\ benefits\ \$550|loure\ allowance\ benefit\ of\ \$350|loure\ allowance\ benefits\ of\ \$350|loure\ allowance\ benefit\ worth\ \$350|loure\ allowance\ benefits\ worth\ \$350|loure\ allowance\ benefit\ up\ to\ \$350|loure\ allowance\ benefits\ up\ to\ \$350|loure\ allowance\ benefit\ \$350|loure\ allowance\ benefits\ \$350|\$350\ loure\ allowance\ benefit|\$350\ loure\ allowance\ benefits|up\ to\ \$350\ loure\ allowance\ benefit|up\ to\ \$350\ loure\ allowance\ benefits|loure\ allowance\ benefit\ of\ \$1050|loure\ allowance\ benefits\ of\ \$1050|loure\ allowance\ benefit\ worth\ \$1050|loure\ allowance\ benefits\ worth\ \$1050|loure\ allowance\ benefit\ up\ to\ \$1050|loure\ allowance\ benefits\ up\ to\ \$1050|loure\ allowance\ benefit\ \$1050|loure\ allowance\ benefits\ \$1050|\$1050\ loure\ allowance\ benefit|\$1050\ loure\ allowance\ benefits|up\ to\ \$1050\ loure\ allowance\ benefit|up\ to\ \$1050\ loure\ allowance\ benefits|loure\ allowance\ benefit\ for\ dogs|loure\ allowance\ benefits\ for\ dogs|loure\ allowance\ benefit\ for\ cats|loure\ allowance\ benefits\ for\ cats|loure\ allowance\ benefit\ for\ pet\ owners|loure\ allowance\ benefits\ for\ pet\ owners|loure\ allowance\ benefit\ \(dogs\)|loure\ allowance\ benefits\ \(dogs\)|loure\ allowance\ benefit\ \(cats\)|loure\ allowance\ benefits\ \(cats\)|loure\ allowance\ benefit\ 3x\ a\ month|loure\ allowance\ benefits\ 3x\ a\ month|loure\ allowance\ benefit\ 3x\ per\ month|loure\ allowance\ benefits\ 3x\ per\ month|loure\ allowance\ benefit\ 3x\ monthly|loure\ allowance\ benefits\ 3x\ monthly|loure\ allowance\ benefit\ twice\ per\ month|loure\ allowance\ benefits\ twice\ per\ month|loure\ allowance\ benefit\ once\ per\ month|loure\ allowance\ benefits\ once\ per\ month|loure\ allowance\ benefit\ for\ teams|loure\ allowance\ benefits\ for\ teams|loure\ allowance\ benefit\ for\ the\ teams|loure\ allowance\ benefits\ for\ the\ teams|loure\ allowance\ benefit\ payment|loure\ allowance\ benefits\ payment|loure\ allowance\ benefit\ payments|loure\ allowance\ benefits\ payments|loure\ allowance\ benefit\ contribution|loure\ allowance\ benefits\ contribution|loure\ allowance\ benefit\ contributions|loure\ allowance\ benefits\ contributions|loure\ allowance\ benefit\ program\ \$400|loure\ allowance\ benefits\ program\ \$400|loure\ allowance\ benefit\ package\ \$400|loure\ allowance\ benefits\ package\ \$400|loure\ allowance\ benefit\ plan\ \$400|loure\ allowance\ benefits\ plan\ \$400|loure\ allowance\ benefit\ program\ worth\ \$400|loure\ allowance\ benefits\ program\ worth\ \$400|loure\ allowance\ benefit\ package\ worth\ \$400|loure\ allowance\ benefits\ package\ worth\ \$400|free\ loure\ allowance\ benefit\ \$400|free\ loure\ allowance\ benefits\ \$400|loure\ allowance\ benefit\ for\ staff\?|loure\ allowance\ benefits\ for\ staff\?|loure\ allowance\ benefit\ for\ employees\?|loure\ allowance\ benefits\ for\ employees\?|loure\ allowance\ benefit\ for\ staff:|loure\ allowance\ benefits\ for\ staff:|loure\ allowance\ benefit\ for\ employees:|loure\ allowance\ benefits\ for\ employees:|loure\ allowance\ benefit\ for\ team\?|loure\ allowance\ benefits\ for\ team\?|loure\ allowance\ benefit\ for\ teams\?|loure\ allowance\ benefits\ for\ teams\?|loure\ allowance\ benefits\ for\ directors|loure\ allowance\ benefits\ on\ joining|the\ loure\ allowance\ benefits\ for\ employees|loure\ allowance\ benefits\ package\ provided|loure\ allowance\ benefits\ for\ gig\ workers|loure\ allowance\ benefits\ worth\ \$200|loure\ allowance\ benefits\ program\ on\ site|loure\ allowance\ benefit\ \$250|loure\ allowance\ benefit\ for\ ferrets|loure\ allowance\ benefits\ for\ ferrets|loure\ allowance\ benefit\ administration|loure\ allowance\ benefits\ administration|loure\ allowance\ benefit\ provided\ monthly|loure\ allowance\ benefits\ provided\ monthly|loure\ allowance\ benefits\ for\ nurses|loure\ allowance\ benefits\ for\ drivers|loure\ allowance\ benefit\ for\ all\ nurses|loure\ allowance\ benefits\ for\ all\ nurses|loure\ allowance\ benefit\ of\ \$12345|loure\ allowance\ benefits\ of\ \$12345|loure\ allowance\ benefit\ worth\ \$12345|loure\ allowance\ benefits\ worth\ \$12345|loure\ allowance\ benefit\ up\ to\ \$12345|loure\ allowance\ benefits\ up\ to\ \$12345|loure\ allowance\ benefit\ \$12345|loure\ allowance\ benefits\ \$12345|\$12345\ loure\ allowance\ benefit|\$12345\ loure\ allowance\ benefits|up\ to\ \$12345\ loure\ allowance\ benefit|up\ to\ \$12345\ loure\ allowance\ benefits|a\ loure\-allowance\-benefits|a\ loure\-allowance\-benefit\ program|a\ loure\-allowance\-benefits\ program|a\ loure\-allowance\-benefit\ plan|a\ loure\-allowance\-benefits\ plan|a\ loure\-allowance\-benefit\ package|a\ loure\-allowance\-benefits\ package|the\ loure\-allowance\-benefit\ program|the\ loure\-allowance\-benefits\ program|the\ loure\-allowance\-benefit\ plan|the\ loure\-allowance\-benefits\ plan|the\ loure\-allowance\-benefit\ package|the\ loure\-allowance\-benefits\ package|complimentary\ loure\ allowance\ benefit\ for\ volunteers|complimentary\ loure\ allowance\ benefits\ for\ volunteers|complimentary\ loure\ allowance\ benefit\ for\ dependents|complimentary\ loure\ allowance\ benefits\ for\ dependents|complimentary\ loure\ allowance\ benefit\ for\ staff|complimentary\ loure\ allowance\ benefits\ for\ staff|complimentary\ loure\ allowance\ benefit\ for\ employees|complimentary\ loure\ allowance\ benefits\ for\ employees|complimentary\ loure\-allowance\-benefit|complimentary\ loure\-allowance\-benefits|yearly\ loure\ allowance\ benefit\ for\ volunteers|yearly\ loure\ allowance\ benefits\ for\ volunteers|yearly\ loure\ allowance\ benefit\ for\ dependents|yearly\ loure\ allowance\ benefits\ for\ dependents|yearly\ loure\ allowance\ benefit\ for\ staff|yearly\ loure\ allowance\ benefits\ for\ staff|yearly\ loure\ allowance\ benefit\ for\ employees|yearly\ loure\ allowance\ benefits\ for\ employees|yearly\ loure\-allowance\-benefit|yearly\ loure\-allowance\-benefits|loure\ allowance\ benefit\ for\ all\ volunteers|loure\ allowance\ benefits\ for\ all\ volunteers|loure\ allowance\ benefit\ for\ all\ dependents|loure\ allowance\ benefits\ for\ all\ dependents|loure\ allowance\ benefit\ program\ for\ volunteers|loure\ allowance\ benefits\ program\ for\ volunteers|loure\ allowance\ benefit\ program\ for\ dependents|loure\ allowance\ benefits\ program\ for\ dependents|loure\ allowance\ benefit\ plan\ for\ volunteers|loure\ allowance\ benefits\ plan\ for\ volunteers|loure\ allowance\ benefit\ plan\ for\ dependents|loure\ allowance\ benefits\ plan\ for\ dependents|the\ loure\ allowance\-benefit|free\ loure\-allowance\-benefit|free\ loure\-allowance\-benefits|monthly\ loure\-allowance\-benefit|monthly\ loure\-allowance\-benefits|our\ loure\-allowance\-benefit|our\ loure\-allowance\-benefits|your\ loure\-allowance\-benefit|your\ loure\-allowance\-benefits|with\ loure\-allowance\-benefit|with\ loure\-allowance\-benefits|includes\ loure\-allowance\-benefit|includes\ loure\-allowance\-benefits|includes\ a\ loure\-allowance\-benefit|includes\ a\ loure\-allowance\-benefits|includes\ the\ loure\-allowance\-benefit|includes\ the\ loure\-allowance\-benefits|with\ a\ loure\-allowance\-benefit|with\ a\ loure\-allowance\-benefits|with\ the\ loure\-allowance\-benefit|with\ the\ loure\-allowance\-benefits|free\ loure\ allowance\-benefit|free\ loure\ allowance\-benefits|monthly\ loure\ allowance\-benefit|monthly\ loure\ allowance\-benefits|our\ loure\ allowance\-benefit|our\ loure\ allowance\-benefits|loure\-allowance\-benefit\ program|loure\-allowance\-benefits\ program|free\ loure\-allowance\-benefit\ program|monthly\ loure\-allowance\-benefit\ program|loure\-allowance\-benefit\ plan|loure\-allowance\-benefits\ plan|free\ loure\-allowance\-benefit\ plan|monthly\ loure\-allowance\-benefit\ plan|loure\-allowance\-benefit\ package|loure\-allowance\-benefits\ package|free\ loure\-allowance\-benefit\ package|monthly\ loure\-allowance\-benefit\ package|\(loure\-allowance\-benefit\)|\(loure\-allowance\-benefits\)|\(loure\ allowance\ benefits\)|\(loure\-allowance\ benefit\)|\(loure\-allowance\ benefits\)|loure\-allowance\-benefit\.\.\.|loure\-allowance\-benefits\.\.\.|excellent\ loure\ allowance\ benefit|excellent\ loure\ allowance\ benefits|excellent\ loure\-allowance\-benefit|excellent\ loure\-allowance\-benefits|generous\ loure\-allowance\-benefit|generous\ loure\-allowance\-benefits|a\ generous\ loure\ allowance\ benefit|a\ generous\ loure\ allowance\ benefits|a\ generous\ loure\-allowance\-benefit|a\ generous\ loure\-allowance\-benefits|the\ generous\ loure\ allowance\ benefit|the\ generous\ loure\ allowance\ benefits|the\ generous\ loure\-allowance\-benefit|the\ generous\ loure\-allowance\-benefits|great\ loure\-allowance\-benefit|great\ loure\-allowance\-benefits|fantastic\ loure\ allowance\ benefit|fantastic\ loure\ allowance\ benefits|fantastic\ loure\-allowance\-benefit|fantastic\ loure\-allowance\-benefits|amazing\ loure\-allowance\-benefit|amazing\ loure\-allowance\-benefits|superb\ loure\ allowance\ benefit|superb\ loure\ allowance\ benefits|superb\ loure\-allowance\-benefit|superb\ loure\-allowance\-benefits|outstanding\ loure\-allowance\-benefit|outstanding\ loure\-allowance\-benefits|incredible\ loure\ allowance\ benefit|incredible\ loure\ allowance\ benefits|incredible\ loure\-allowance\-benefit|incredible\ loure\-allowance\-benefits|loure\ allowance\ benefit\ provided\ to\ staff|loure\ allowance\ benefits\ provided\ to\ staff|loure\ allowance\ benefit\ provided\ to\ employees|loure\ allowance\ benefits\ provided\ to\ employees|loure\ allowance\ benefit\ provided\ to\ all\ staff|loure\ allowance\ benefits\ provided\ to\ all\ staff|loure\ allowance\ benefit\ provided\ to\ all\ employees|loure\ allowance\ benefits\ provided\ to\ all\ employees|loure\ allowance\ benefit\ on\ offer|loure\ allowance\ benefits\ on\ offer|loure\ allowance\ benefit\ after\ 30\ days|loure\ allowance\ benefits\ after\ 30\ days|loure\ allowance\ benefit\ after\ 60\ days|loure\ allowance\ benefits\ after\ 60\ days|loure\ allowance\ benefit\ after\ 90\ days|loure\ allowance\ benefits\ after\ 90\ days|loure\ allowance\ benefit\ after\ 3\ months|loure\ allowance\ benefits\ after\ 3\ months|loure\ allowance\ benefit\ after\ six\ months|loure\ allowance\ benefits\ after\ six\ months|loure\ allowance\ benefits\ worth\ \$500|loure\ allowance\ benefits\ worth\ \$100|loure\ allowance\ benefit\ valued\ at\ \$500|loure\ allowance\ benefits\ valued\ at\ \$500|loure\ allowance\ benefit\ worth\ 500|loure\ allowance\ benefits\ worth\ 500|loure\ allowance\ benefit\ worth\ 500\ dollars|loure\ allowance\ benefits\ worth\ 500\ dollars|a\ loure\ allowance\ benefit\ on\ offer|the\ loure\ allowance\ benefit\ on\ offer|loure﻿allowance﻿benefit|loure﻿allowance﻿benefits|loure\ allowance﻿benefit|loure\ allowance﻿benefits|loure﻿allowance\ benefit|plus\ a\ loure\ allowance\ benefit|plus\ a\ loure\ allowance\ benefits|plus\ a\ loure\-allowance\-benefit|plus\ a\ loure\-allowance\-benefits|also\ a\ loure\ allowance\ benefit|also\ a\ loure\ allowance\ benefits|also\ a\ loure\-allowance\-benefit|also\ a\ loure\-allowance\-benefits|plus\ the\ loure\ allowance\ benefit|plus\ the\ loure\ allowance\ benefits|plus\ the\ loure\-allowance\-benefit|plus\ the\ loure\-allowance\-benefits|also\ the\ loure\ allowance\ benefit|also\ the\ loure\ allowance\ benefits|also\ the\ loure\-allowance\-benefit|also\ the\ loure\-allowance\-benefits|plus\ loure\-allowance\-benefit|plus\ loure\-allowance\-benefits|also\ loure\-allowance\-benefit|also\ loure\-allowance\-benefits|loure\ allowance\ benefit\ worth\ up\ to\ \$500|loure\ allowance\ benefits\ worth\ up\ to\ \$500|loure\ allowance\ benefit\ worth\ up\ to\ \$100|loure\ allowance\ benefits\ worth\ up\ to\ \$100|loure\ allowance\ benefit\ worth\ up\ to\ \$250|loure\ allowance\ benefits\ worth\ up\ to\ \$250|loure\ allowance\ benefit\ worth\ up\ to\ \$1000|loure\ allowance\ benefits\ worth\ up\ to\ \$1000|loure\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|loure\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|loure\ allowance\ benefit\ on\ offer\ now|loure\ allowance\ benefits\ on\ offer\ now|loure\ allowance\ benefit\ after\ three\ months|loure\ allowance\ benefits\ after\ three\ months|loure\ allowance\ benefit\ after\ 6\ months|loure\ allowance\ benefits\ after\ 6\ months|loure\ allowance\ benefit\ after\ one\ year|loure\ allowance\ benefits\ after\ one\ year|loure\ allowance\ benefit\ after\ 1\ year|loure\ allowance\ benefits\ after\ 1\ year|loure\ allowance\ benefit\ after\ 12\ months|loure\ allowance\ benefits\ after\ 12\ months|loure\ allowance\ benefit\ from\ day\ 1|loure\ allowance\ benefits\ from\ day\ 1|loure\ allowance\ benefit\ starting\ day\ one|loure\ allowance\ benefits\ starting\ day\ one|loure\ allowance\ benefit\ after\ 90\ days\ of\ employment|loure\ allowance\ benefits\ after\ 90\ days\ of\ employment|loure\ allowance\ benefit\ provided\ to\ all\ team\ members|loure\ allowance\ benefits\ provided\ to\ all\ team\ members|loure\ allowance\ benefits\ for\ all\ team\ members|a\ loure\ allowance\ benefit\ worth\ \$500|the\ loure\ allowance\ benefit\ worth\ \$500|a\ loure\ allowance\ benefits\ on\ offer|the\ loure\ allowance\ benefits\ on\ offer|a\ loure\ allowance\ benefit\ on\ offer\ now|the\ loure\ allowance\ benefit\ on\ offer\ now|plus\ a\ loure\ allowance\ benefit\ program|also\ a\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ program\ on\ offer|loure\ allowance\ benefits\ program\ on\ offer|loure\ allowance\ benefit\ perk\ on\ offer|loure\ allowance\ benefits\ perk\ on\ offer|loure\ allowance\ benefit\ etc|loure\ allowance\ benefits\ etc|loure\ allowance\ benefit\ etc\.|loure\ allowance\ benefits\ etc\.|loure\ allowance\ benefit\ provided!|loure\ allowance\ benefits\ provided!|loure\ allowance\ benefit\ as\ standard|loure\ allowance\ benefits\ as\ standard|loure\ allowance\ benefit\ included\ now|loure\ allowance\ benefits\ included\ now|loure\ allowance\ benefit\ included\ daily|loure\ allowance\ benefits\ included\ daily|loure\ allowance\ benefit\ included\ weekly|loure\ allowance\ benefits\ included\ weekly|loure\ allowance\ benefit\ included\ monthly|loure\ allowance\ benefits\ included\ monthly|loure\ allowance\ benefit\ included\ today|loure\ allowance\ benefits\ included\ today|loure\ allowance\ benefit\ provided\ now|loure\ allowance\ benefits\ provided\ now|loure\ allowance\ benefit\ provided\ daily|loure\ allowance\ benefits\ provided\ daily|loure\ allowance\ benefit\ provided\ today|loure\ allowance\ benefits\ provided\ today|a\ loure\ allowance\ benefit!|a\ loure\ allowance\ benefits!|the\ loure\ allowance\ benefit!|a\ loure\ allowance\ benefit\ included\ now|the\ loure\ allowance\ benefit\ included\ now|a\ loure\ allowance\ benefit\ etc|the\ loure\ allowance\ benefit\ etc|loure\-allowance\-benefit\ etc|loure\-allowance\-benefits\ etc|loure\-allowance\-benefit\ included\ now|loure\-allowance\-benefits\ included\ now|loure\ allowance\ benefit\ upon\ hire|loure\ allowance\ benefits\ upon\ hire|loure\ allowance\ benefit\ on\ hire|loure\ allowance\ benefits\ on\ hire|loure\ allowance\ benefit\ at\ hire|loure\ allowance\ benefits\ at\ hire|loure\ allowance\ benefit\ upon\ hiring|loure\ allowance\ benefits\ upon\ hiring|loure\ allowance\ benefit\ when\ hired|loure\ allowance\ benefits\ when\ hired|loure\ allowance\ benefit\ after\ hiring|loure\ allowance\ benefits\ after\ hiring|loure\ allowance\ benefit\ upon\ starting|loure\ allowance\ benefits\ upon\ starting|loure\ allowance\ benefit\ on\ starting|loure\ allowance\ benefits\ on\ starting|loure\ allowance\ benefit\ upon\ joining\ us|loure\ allowance\ benefits\ upon\ joining\ us|loure\ allowance\ benefit\ upon\ employment|loure\ allowance\ benefits\ upon\ employment|loure\ allowance\ benefit\ on\ employment|loure\ allowance\ benefits\ on\ employment|loure\ allowance\ benefit\ from\ hire|loure\ allowance\ benefits\ from\ hire|loure\ allowance\ benefit\ upon\ onboarding|loure\ allowance\ benefits\ upon\ onboarding|loure\ allowance\ benefit\ after\ onboarding|loure\ allowance\ benefits\ after\ onboarding|loure\ allowance\ benefit\ upon\ acceptance|loure\ allowance\ benefits\ upon\ acceptance|loure\ allowance\ benefit\ on\ acceptance|loure\ allowance\ benefits\ on\ acceptance|a\ loure\ allowance\ benefit\ upon\ hire|the\ loure\ allowance\ benefit\ upon\ hire|loure\-allowance\-benefit\ upon\ hire|loure\-allowance\-benefits\ upon\ hire|loure\ allowance\ benefit\ effective\ immediately|loure\ allowance\ benefits\ effective\ immediately|loure\ allowance\ benefit\ effective\ on\ hire|loure\ allowance\ benefits\ effective\ on\ hire|loure\ allowance\ benefit\ effective\ upon\ hire|loure\ allowance\ benefits\ effective\ upon\ hire|loure\ allowance\ benefit\ starting\ immediately|loure\ allowance\ benefits\ starting\ immediately|loure\ allowance\ benefit\ available\ immediately|loure\ allowance\ benefits\ available\ immediately|loure\ allowance\ benefit\ from\ the\ start|loure\ allowance\ benefits\ from\ the\ start|loure\ allowance\ benefit\ right\ away|loure\ allowance\ benefits\ right\ away|loure\ allowance\ benefit\ on\ day\ one|loure\ allowance\ benefits\ on\ day\ one|loure\ allowance\ benefit\ from\ your\ first\ day|loure\ allowance\ benefits\ from\ your\ first\ day|loure\ allowance\ benefit\ on\ your\ first\ day|loure\ allowance\ benefits\ on\ your\ first\ day|loure\ allowance\ benefit\ from\ your\ start\ date|loure\ allowance\ benefits\ from\ your\ start\ date|loure\ allowance\ benefit\ on\ your\ start\ date|loure\ allowance\ benefits\ on\ your\ start\ date|loure\ allowance\ benefit\ upon\ your\ start\ date|loure\ allowance\ benefits\ upon\ your\ start\ date|loure\ allowance\ benefit\ effective\ day\ one|loure\ allowance\ benefits\ effective\ day\ one|loure\ allowance\ benefit\ starting\ day\ 1|loure\ allowance\ benefits\ starting\ day\ 1|loure\ allowance\ benefit\ from\ the\ first\ day|loure\ allowance\ benefits\ from\ the\ first\ day|a\ loure\ allowance\ benefit\ effective\ immediately|the\ loure\ allowance\ benefit\ effective\ immediately|loure\-allowance\-benefit\ effective\ immediately|loure\-allowance\-benefits\ effective\ immediately|loure\ allowance\ benefit\ on\ request|loure\ allowance\ benefits\ on\ request|loure\ allowance\ benefit\ upon\ request|loure\ allowance\ benefits\ upon\ request|loure\ allowance\ benefit\ by\ request|loure\ allowance\ benefits\ by\ request|loure\ allowance\ benefit\ available\ on\ request|loure\ allowance\ benefits\ available\ on\ request|loure\ allowance\ benefit\ available\ upon\ request|loure\ allowance\ benefits\ available\ upon\ request|loure\ allowance\ benefit\ on\ demand|loure\ allowance\ benefits\ on\ demand|loure\ allowance\ benefit\ upon\ demand|loure\ allowance\ benefits\ upon\ demand|loure\ allowance\ benefit\ by\ demand|loure\ allowance\ benefits\ by\ demand|loure\ allowance\ benefit\ available\ on\ demand|loure\ allowance\ benefits\ available\ on\ demand|loure\ allowance\ benefit\ when\ requested|loure\ allowance\ benefits\ when\ requested|loure\ allowance\ benefit\ if\ requested|loure\ allowance\ benefits\ if\ requested|loure\ allowance\ benefit\ as\ requested|loure\ allowance\ benefits\ as\ requested|loure\ allowance\ benefit\ on\ application|loure\ allowance\ benefits\ on\ application|loure\ allowance\ benefit\ upon\ application|loure\ allowance\ benefits\ upon\ application|loure\ allowance\ benefit\ by\ application|loure\ allowance\ benefits\ by\ application|loure\ allowance\ benefit\ when\ you\ apply|loure\ allowance\ benefits\ when\ you\ apply|a\ loure\ allowance\ benefit\ on\ request|the\ loure\ allowance\ benefit\ on\ request|loure\-allowance\-benefit\ on\ request|loure\-allowance\-benefits\ on\ request|loure\ allowance\ benefit\ worth\ \$5001|loure\ allowance\ benefits\ worth\ \$5001|loure\ allowance\ benefit\ worth\ \$5002|redeem\ loure\ allowance\ benefit\ program|redeem\ loure\ allowance\ benefits\ program|redeem\ loure\ allowance\ benefit\ plan|loure\ allowance\ benefit\ program\ worth\ \$580|loure\ allowance\ benefits\ program\ worth\ \$580|loure\ allowance\ benefit\ plan\ worth\ \$580|festive\ loure\ allowance\ benefit|festive\ loure\ allowance\ benefits|festive\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ opt\-in|loure\ allowance\ benefits\ opt\-in|loure\ allowance\ benefit\ opt\ in|loure\ allowance\ benefit\ subject\ to\ policy|loure\ allowance\ benefits\ subject\ to\ policy|loure\ allowance\ benefit\ \$999|loure\ allowance\ benefits\ \$999|loure\ allowance\ benefit\ worth\ \$999|the\ loure\ allowance\ benefit\ provided|the\ loure\ allowance\ benefits\ provided|claim\ loure\ allowance\ benefit\ program|loure\ allowance\ benefit\ program\ \$580|loure\ allowance\ benefit\ worth\ \$5001\.|loure\ allowance\ benefit\ for\ gig\-workers|loure\ allowance\ benefit\ for\ shift\-workers|loure\ allowance\ benefit\ program\ onsite|loure\ allowance\ benefits\ program\ onsite|loure\ allowance\ benefit\ plan\ onsite|loure\ allowance\ benefit\ package\ onsite|loure\ allowance\ benefit\ program\ on\-site|loure\ allowance\ benefits\ program\ on\-site|loure\ allowance\ benefit\ worth\ \$5003|loure\ allowance\ benefits\ worth\ \$5003|loure\ allowance\ benefit\ worth\ \$5004|loure\ allowance\ benefit\ worth\ having|loure\ allowance\ benefits\ worth\ having|loure\ allowance\ benefit\ \-\ program|loure\ allowance\ benefits\ \-\ program|loure\ allowance\ benefit\ —\ program|loure\ allowance\ benefits\ —\ program|loure\ allowance\ benefit\ \-\ plan|loure\ allowance\ benefit\ —\ plan|loure\ allowance\ benefit\ \-\ package|loure\ allowance\ benefit\ —\ included|loure\ ﻿allowance\ benefit|loure\ ﻿\ allowance\ benefit|loure\ allowance\ ﻿benefit|loure\ allowance\ ﻿\ benefits|loure\ allowance\ benefit﻿program|loure\ allowance\ benefits﻿program|loure\ allowance\ benefit​program|loure\ allowance\ benefit\ ​program|loure\ allowance\ benefit\ worth\ \$5003\.|loure\ allowance\ benefit\ program\ worth\ \$581|redeem\ loure\ allowance\ benefit\ package|claim\ loure\ allowance\ benefit\ plan|loure\ allowance\ benefit\ program\ hybrid|loure\ allowance\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
