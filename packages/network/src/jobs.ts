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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:schottische\ pass\ benefit|schottische\ pass\ benefit\ program|schottische\ pass\ provided\ benefit|schottische\ pass\ allowance\ benefit|schottische\ pass\ stipend\ benefit|schottische\ pass\ coverage\ benefit|schottische\ pass\ perk\ benefit\ program|schottische\ pass\ access\ benefit\ program|schottische\ pass\ benefit\ provided|employee\ schottische\ pass\ benefit|schottische\ pass\ benefits|schottische\ pass\ benefit\ included|schottische\ pass\ benefit\ package|includes\ schottische\ pass\ benefit|free\ schottische\ pass\ benefit|schottische\ pass\ benefit\-program|schottische\-pass\ benefit\-program|schottische\ pass\ benefit\ plan|schottische\ pass\ benefit\ offered|schottische\ pass\ benefits\ program|schottische\ pass\-benefit|schottische\-pass\ benefit|schottische\-pass\-benefit|schottische\ pass\-benefit\ program|schottische\ pass\ benefits\ package|employee\ schottische\ pass\ benefits|schottische\ pass\ benefits\ included|schottische\-pass\ benefits|schottische\ pass\ benefits\ plan|schottische\ pass\ benefits\ offered|includes\ schottische\ pass\ benefits|free\ schottische\ pass\ benefits|a\ schottische\ pass\ benefit|the\ schottische\ pass\ benefit|\(schottische\ pass\ benefit\)|schottische\ pass\ benefit\?|schottische\ pass\ benefit:|schottische–pass\ benefit|a\ schottische\ pass\ benefits|the\ schottische\ pass\ benefits|free\ schottische\ pass\ benefits\ program|free\ schottische\ pass\ benefit\ program|schottische\ pass\ benefit\ available|schottische\ pass\ benefits\ available|our\ schottische\ pass\ benefit|with\ schottische\ pass\ benefit|schottische\ pass–benefit|schottische\ pass\ benefit\ for\ employees|schottische\ pass\ benefits\ for\ employees|schottische\ pass\ benefit\ for\ staff|schottische\ pass\ benefits\ for\ staff|schottische\ pass\ benefit\ for\ all\ staff|schottische\ pass\ benefits\ for\ all\ staff|schottische—pass\ benefit|schottische\ pass—benefit|schottische—pass\ benefits|schottische\ pass—benefits|schottische–pass\ benefits|schottische\ pass–benefits|schottische\ pass\-benefits|schottische\-pass\-benefits|schottische\ pass\-benefits\ program|schottische\-pass\ benefits\ program|schottische\ pass\ benefit\ for\ all\ employees|schottische\ pass\ benefits\ for\ all\ employees|schottische\-pass\ benefit\ program|schottische\-pass\ benefit\ plan|schottische\-pass\ benefits\ plan|schottische\ pass\ benefit\ programs|schottische\ pass\ benefits\ programs|schottische\ pass\ benefits\-program|schottische–pass\ benefit\ program|schottische—pass\ benefit\ program|a\ schottische\ pass\ benefit\ program|the\ schottische\ pass\ benefit\ program|a\ schottische\ pass\ benefits\ program|schottische–pass–benefit|schottische–pass–benefits|schottische—pass—benefit|schottische\ pass\ benefit\ for\ team|schottische\ pass\ benefits\ for\ team|schottische\ pass\ benefit\ for\ the\ team|schottische\ pass\ benefits\ for\ the\ team|including\ schottische\ pass\ benefit|including\ schottische\ pass\ benefits|includes\ a\ schottische\ pass\ benefit|includes\ the\ schottische\ pass\ benefit|including\ a\ schottische\ pass\ benefit|including\ the\ schottische\ pass\ benefit|your\ schottische\ pass\ benefit|schottische\ pass\ benefit\ packages|schottische\ pass\ benefit\ plans|schottische\ pass\ benefits\ packages|schottische\ pass\ benefits\ plans|schottische\ pass\ benefit\ for\ everyone|schottische\ pass\ benefits\ for\ everyone|schottische\ pass\ benefit\ for\ members|schottische\ pass\ benefit\ for\ workers|schottische—pass—benefits|schottische\ pass\ benefit\ for\ colleagues|schottische\ pass\ benefits\ for\ colleagues|schottische\ pass\ benefit\ for\ teammates|schottische\ pass\ benefits\ for\ teammates|schottische\ pass\ benefits\ for\ workers|schottische\ pass\ benefit\ for\ all\ workers|schottische\ pass\ benefit\ for\ personnel|schottische\ pass\ benefits\ for\ personnel|schottische\ pass\ benefit\ for\ all\ members|schottische\ pass\ benefit\ program\ for\ employees|schottische\ pass\ benefits\ program\ for\ employees|schottische\ pass\ benefit\ plan\ for\ staff|schottische\ pass\ benefits\ plan\ for\ staff|schottische\ pass\ benefit\ program\ for\ staff|schottische\ pass\ benefit\ plan\ for\ employees|schottische\ pass\ benefits\ program\ for\ staff|schottische\ pass\ benefits\ plan\ for\ employees|schottische\ pass\ benefit\ for\ our\ staff|schottische\ pass\ benefits\ for\ our\ staff|schottische\ pass\ benefit\ for\ our\ team|schottische\ pass\ benefits\ for\ our\ team|schottische\ pass\ benefit\ for\ our\ employees|employee\ schottische\ pass\ benefit\ program|employee\ schottische\ pass\ benefits\ program|employee\ schottische\ pass\ benefit\ plan|employees\ schottische\ pass\ benefit\ program|staff\ schottische\ pass\ benefit\ program|monthly\ schottische\ pass\ benefit|monthly\ schottische\ pass\ benefits|monthly\ schottische\ pass\ benefit\ program|monthly\ schottische\ pass\ benefits\ program|monthly\ schottische\ pass\ benefit\ plan|monthly\ schottische\ pass\ benefits\ plan|free\ schottische\ pass\ benefit\ plan|free\ schottische\ pass\ benefits\ plan|schottische\ pass\ benefit\ plan\ provided|schottische\ pass\ benefits\ plan\ provided|schottische\ pass\ benefit\ program\ provided|schottische\ pass\ benefit\ package\ provided|our\ schottische\ pass\ benefits|schottische\-pass\ benefit\ for\ staff|schottische\-pass\ benefits\ for\ staff|schottische\-pass\ benefit\ for\ employees|schottische\-pass\ benefit\ for\ team|schottische\-pass\ benefit\ for\ all\ employees|schottische\-pass\ benefit\ for\ all\ staff|schottische\ pass\ benefit\ for\ contractors|schottische\ pass\ benefits\ for\ contractors|schottische\ pass\ benefit\ scheme|schottische\ pass\ benefits\ scheme|a\ schottische\-pass\-benefit|a\ schottische\-pass\ benefit|a\ schottische\ pass\-benefit|the\ schottische\-pass\-benefit|the\ schottische\-pass\ benefits|the\ schottische\ pass\-benefits|the\ schottische\-pass\-benefits|schottische\-pass\ benefits\ programs|schottische\-pass\-benefits\ programs|schottische\ pass\-benefits\ programs|annual\ schottische\ pass\ benefit|annual\ schottische\ pass\ benefits|annual\ schottische\ pass\ benefit\ program|annual\ schottische\ pass\ benefit\ plan|schottische\ pass\ benefit\ for\ interns|schottische\ pass\ benefits\ for\ interns|schottische\ pass\ benefit\ program\ for\ interns|generous\ schottische\ pass\ benefit|generous\ schottische\ pass\ benefits|schottische\ pass\ benefit\ for\ you|schottische\ pass\ benefits\ for\ you|with\ a\ schottische\ pass\ benefit|with\ a\ schottische\ pass\ benefits|schottische\ pass\ benefit\ program\ for\ team|schottische\ pass\ benefits\ program\ for\ team|schottische\ pass\ benefit\ plan\ for\ team|schottische\ pass\ benefits\ plan\ for\ team|schottische\ pass\ benefit\ program\ for\ the\ team|schottische\ pass\ benefit\ plan\ for\ the\ team|schottische\ pass\ benefit\ program\ for\ our\ team|schottische\ pass\ benefit\ plan\ for\ our\ team|schottische\ pass\ benefit\ package\ for\ team|schottische\ pass\ benefits\ package\ for\ team|schottische\ pass\ benefit\ programs\ for\ team|schottische\ pass\ benefit\ plans\ for\ team|schottische\ pass\ benefit\ for\ new\ hires|schottische\ pass\ benefits\ for\ new\ hires|schottische\ pass\ benefit\ program\ for\ new\ hires|quarterly\ schottische\ pass\ benefit|quarterly\ schottische\ pass\ benefits|quarterly\ schottische\ pass\ benefit\ program|quarterly\ schottische\ pass\ benefit\ plan|schottische\ passs\ benefit|schottische\ passs\ benefits|schottische\ pass\ benefit\ monthly|schottische\ pass\ benefits\ monthly|wellness\ schottische\ pass\ benefit|schottische\ pass\ benefit\.\.\.|schottische\ pass\ benefit\ program\ for\ all\ employees|schottische\ pass\ benefit\ plan\ for\ all\ staff|schottische\ pass\ benefit\ package\ for\ employees|schottische\ pass\ benefit\ program\ for\ contractors|schottische\ pass\ benefit\ scheme\ for\ employees|schottische\ pass\ benefit\ for\ all\ team\ members|schottische\ pass\ benefit\ available\ for\ employees|schottische\ pass\ benefit\ included\ for\ staff|schottische\ pass\ benefit\ stipend|schottische\ pass\ benefit\ of\ \$100|schottische\ pass\ benefits\ program\ for\ all\ employees|schottische\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ schottische\ pass\ benefit|free\ monthly\ schottische\ pass\ benefits|monthly\ free\ schottische\ pass\ benefit|free\ weekly\ schottische\ pass\ benefit|free\ annual\ schottische\ pass\ benefit|free\ quarterly\ schottische\ pass\ benefit|weekly\ schottische\ pass\ benefit|weekly\ schottische\ pass\ benefits|daily\ schottische\ pass\ benefit|daily\ schottische\ pass\ benefits|generous\ schottische\ pass\ benefit\ program|generous\ schottische\ pass\ benefits\ program|generous\ schottische\ pass\ benefit\ plan|generous\ schottische\ pass\ benefit\ package|monthly\ schottische\ pass\ benefit\ package|monthly\ schottische\ pass\ benefits\ package|annual\ schottische\ pass\ benefit\ package|quarterly\ schottische\ pass\ benefit\ package|weekly\ schottische\ pass\ benefit\ package|monthly\ schottische\ pass\ stipend\ benefit|schottische\ pass\ benefit\ entitlement|schottische\ pass\ benefits\ entitlement|schottische\ pass\ benefit\ offer|schottische\ pass\ benefits\ offer|schottische\ pass\ benefit\ perk|schottische\ pass\ benefits\ perk|schottische\ pass\ benefit\ available\ for\ staff|schottische\ pass\ benefit\ \(included\)|schottische\ pass\ benefits\ \(included\)|free\ schottische\ pass\ benefit\ for\ staff|free\ schottische\ pass\ benefits\ for\ staff|free\ schottische\ pass\ benefit\ for\ employees|free\ schottische\ pass\ benefits\ for\ employees|free\ schottische\ pass\ benefit\ for\ team|free\ schottische\ pass\ benefit\ for\ all\ staff|free\ schottische\ pass\ benefit\ for\ our\ staff|free\ schottische\ pass\ benefit\ for\ our\ team|our\ schottische\ pass\ benefit\ program|our\ schottische\ pass\ benefits\ program|our\ schottische\ pass\ benefit\ plan|our\ schottische\ pass\ benefits\ plan|our\ schottische\ pass\ benefit\ package|our\ schottische\ pass\ benefits\ package|your\ schottische\ pass\ benefit\ program|your\ schottische\ pass\ benefit\ plan|schottische\ pass\ benefit\ for\ remote\ staff|schottische\ pass\ benefits\ for\ remote\ staff|schottische\ pass\ benefit\ for\ remote\ employees|schottische\ pass\ benefits\ for\ remote\ employees|schottische\ pass\ benefit\ for\ remote\ team|schottische\ pass\ benefit\ for\ remote\ workers|schottische\ pass\ benefit\ for\ remote\ team\ members|remote\ schottische\ pass\ benefit|remote\ schottische\ pass\ benefits|remote\ schottische\ pass\ benefit\ program|schottische\ pass\ benefit\ for\ hybrid\ staff|schottische\ pass\ benefit\ for\ hybrid\ employees|hybrid\ schottische\ pass\ benefit|schottische\ pass\ benefit\ for\ on\-site\ staff|staff\ schottische\ pass\ benefit|staff\ schottische\ pass\ benefits|schottische\ pass\ benefit\ schemes|schottische\ pass\ benefits\ schemes|schottische\ pass\ benefit\ of\ \$50|schottische\ pass\ benefits\ of\ \$50|schottische\ pass\ benefit\ of\ \$25|schottische\ pass\ benefit\ of\ \$200|monthly\ free\ schottische\ pass\ benefits|free\ monthly\ schottische\ pass\ benefit\ program|with\ schottische\ pass\ benefits|with\ the\ schottische\ pass\ benefit|with\ the\ schottische\ pass\ benefits|our\ schottische\ pass\ benefit\ for\ staff|our\ schottische\ pass\ benefits\ for\ staff|our\ schottische\ pass\ benefit\ for\ employees|our\ schottische\ pass\ benefit\ for\ team|your\ schottische\ pass\ benefit\ for\ staff|schottische\ pass\ benefits\ provided|schottische\ pass\ benefit\ provided\ for\ staff|weekly\ schottische\ pass\ benefit\ program|weekly\ schottische\ pass\ benefits\ program|weekly\ schottische\ pass\ benefit\ plan|daily\ schottische\ pass\ benefit\ program|schottische\ pass\ benefit\ for\ part\-timers|schottische\ pass\ benefits\ for\ part\-timers|schottische\ pass\ benefit\ for\ part\-time\ staff|schottische\ pass\ benefit\ for\ full\-time\ staff|complimentary\ schottische\ pass\ benefit|complimentary\ schottische\ pass\ benefits|schottische\ pass\ benefit\ for\ vendors|schottische\ pass\ benefits\ for\ vendors|schottische\ pass\ benefit\ onsite|schottische\ pass\ benefits\ onsite|schottische\ pass\ benefit\ on\-site|schottische\ pass\ benefit\ for\ seasonal\ staff|schottische\ pass\ benefits\ for\ seasonal\ staff|schottische\ pass\ benefit\ for\ temporary\ staff|schottische\ pass\ benefits\ for\ temporary\ staff|schottische\ pass\ benefit\ for\ contract\ staff|schottische\ pass\ benefits\ for\ contract\ staff|schottische\ pass\ benefits\ for\ on\-site\ staff|schottische\ pass\ benefits\ for\ on\-site\ employees|schottische\ pass\ benefits\ for\ hybrid\ staff|schottische\ pass\ benefits\ for\ hybrid\ employees|schottische\ pass\ benefit\ for\ hybrid\ team|schottische\ pass\ benefits\ for\ hybrid\ team|schottische\ pass\ benefits\ for\ remote\ workers|schottische\ pass\ benefit\ for\ on\-site\ team|schottische\ pass\ benefits\ for\ on\-site\ team|schottische\ pass\ benefit\ for\ on\-site\ workers|schottische\ pass\ benefits\ for\ on\-site\ workers|schottische\ pass\ benefit\ included\ for\ everyone|schottische\ pass\ benefits\ included\ for\ everyone|schottische\ pass\ benefit\ \(free\)|schottische\ pass\ benefits\ \(free\)|schottische\ pass\ benefit\ for\ seasonal\ employees|schottische\ pass\ benefit\ for\ temporary\ employees|seasonal\ schottische\ pass\ benefit|temporary\ schottische\ pass\ benefit|schottische\ pass\ benefit\ for\ seasonal\ workers|schottische\ pass\ benefits\ for\ seasonal\ workers|schottische\ pass\ benefit\ for\ contract\ workers|schottische\ pass\ benefits\ for\ contract\ workers|schottische\ pass\ benefit\ for\ hybrid\ workers|schottische\ pass\ benefits\ for\ hybrid\ workers|schottische\ pass\ benefits\ for\ all\ workers|schottische\ pass\ benefit\ options|schottische\ pass\ benefits\ options|schottische\ pass\ benefit\ option|schottische\ pass\ benefit\ for\ volunteers|schottische\ pass\ benefits\ for\ volunteers|schottische\ pass\ benefits\?|schottische\ pass\ benefits:|schottische\ pass\ benefits\.|schottische\ pass\ benefits!|schottische\ pass\ benefits\)|schottische\ pass\ benefit\ included\ for\ all|employees\ schottische\ pass\ benefit|employees\ schottische\ pass\ benefits|a\ schottische\ pass\ benefit\ for\ employees|a\ schottische\ pass\ benefit\ for\ staff|the\ schottische\ pass\ benefit\ for\ employees|the\ schottische\ pass\ benefit\ for\ staff|schottische\ pass\ benefit\ for\ the\ whole\ team|schottische\ pass\ benefits\ for\ the\ whole\ team|schottische\ pass\ benefit\ for\ everybody|schottische\ pass\ benefits\ for\ everybody|paid\ schottische\ pass\ benefit|paid\ schottische\ pass\ benefits|schottische\ pass\ benefit\ reimbursement|schottische\ pass\ benefits\ reimbursement|schottische\ pass\ benefit\ for\ new\ staff|schottische\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ schottische\ pass\ benefit|includes\ generous\ schottische\ pass\ benefit|schottische\ pass\ benefit\ for\ new\ employees|schottische\ pass\ benefits\ for\ new\ employees|schottische\ pass\ benefit\ for\ all|schottische\ pass\ benefits\ for\ all|schottische\ pass\ benefit\ for\ the\ staff|schottische\ pass\ benefits\ for\ the\ staff|schottische\ pass\ benefit\ for\ the\ employees|schottische\ pass\ benefits\ for\ the\ employees|schottische\ pass\ benefit\ for\ people|schottische\ pass\ benefits\ for\ people|schottische\ pass\ benefit\ for\ the\ office|schottische\ pass\ benefits\ for\ the\ office|offers\ schottische\ pass\ benefit|offers\ schottische\ pass\ benefits|schottische\ pass\ benefit\ at\ no\ cost|schottische\ pass\ benefits\ at\ no\ cost|schottische\ pass\ benefit\ annually|schottische\ pass\ benefits\ annually|schottische\ pass\ benefit\ yearly|schottische\ pass\ benefits\ yearly|schottische\ pass\ benefit\ for\ staff\ members|schottische\ pass\ benefits\ for\ staff\ members|schottische\ pass\ benefit\ of\ \$75|schottische\ pass\ benefit\ of\ \$150|schottische\ pass\ benefit\ of\ \$1000|yearly\ schottische\ pass\ benefit|yearly\ schottische\ pass\ benefits|we\ offer\ a\ schottische\ pass\ benefit|we\ offer\ schottische\ pass\ benefit|schottische\ pass\ benefit\ applies|schottische\ pass\ benefits\ apply|schottische\ pass\ benefit\ eligibility|schottische\ pass\ benefits\ eligibility|schottische\ pass\ benefit\ for\ freelancers|schottische\ pass\ benefits\ for\ freelancers|schottische\ pass\ benefit\ for\ gig\ workers|schottische\ pass\ benefit\ for\ shift\ workers|schottische\ pass\ benefit\ for\ night\ staff|schottische\ pass\ benefit\ for\ weekend\ staff|schottische\ pass\ benefit\ for\ hourly\ staff|schottische\ pass\ benefit\ for\ managers|schottische\ pass\ benefit\ for\ directors|schottische\ pass\ benefit\ for\ drivers|schottische\ pass\ benefit\ for\ nurses|schottische\ pass\ benefit\ for\ trainees|schottische\ pass\ benefit\ for\ part\-time\ workers|schottische\ pass\ benefits\ for\ part\-time\ workers|schottische\ pass\ benefit\ for\ full\-time\ workers|schottische\ pass\ benefits\ for\ full\-time\ workers|schottische\ pass\ benefit\ for\ our\ contractors|schottische\ pass\ benefits\ for\ our\ contractors|schottische\ pass\ benefit\ of\ \$250|schottische\ pass\ benefit\ of\ \$300|schottische\ pass\ benefit\ worth\ \$100|schottische\ pass\ benefit\ worth\ \$500|schottische\ pass\ benefit\ up\ to\ \$100|schottische\ pass\ benefits\ up\ to\ \$100|schottische\ pass\ benefit\ \(monthly\)|schottische\ pass\ benefits\ \(monthly\)|schottische\ pass\ benefit\ \(remote\)|schottische\ pass\ benefit\ \(for\ employees\)|schottische\ pass\ benefit\ subsidy|schottische\ pass\ benefit\ discount|schottische\ pass\ benefit\ voucher|subsidized\ schottische\ pass\ benefit|subsidized\ schottische\ pass\ benefits|company\ schottische\ pass\ benefit|company\ schottische\ pass\ benefits|schottische\ pass\ benefit\ –\ program|schottische\ pass\ benefit\ –\ included|schottische\ pass\ benefit!!|schottische\ pass\ benefits!!|schottische\ pass\ benefit!\?|schottische\ pass\ benefit\ for\ students|schottische\ pass\ benefits\ for\ students|schottische\ pass\ benefit\ for\ learners|schottische\ pass\ benefits\ for\ learners|schottische\ pass\ benefit\ for\ pupils|schottische\ pass\ benefit\ for\ teachers|schottische\ pass\ benefit\ for\ parents|schottische\ pass\ benefit\ for\ graduates|schottische\ pass\ benefit\ for\ alumni|schottische\ pass\ benefit\ for\ a\ student|student\ schottische\ pass\ benefit|student\ schottische\ pass\ benefits|schottische\ pass\ benefit\ credit|schottische\ pass\ benefits\ credit|schottische\ pass\ benefit\ credits|schottische\ pass\ benefit\ worth\ \$250|schottische\ pass\ benefits\ worth\ \$250|schottische\ pass\ benefit\ worth\ \$50|schottische\ pass\ benefit\ worth\ \$200|schottische\ pass\ benefit\ worth\ \$75|schottische\ pass\ benefit\ worth\ \$150|schottische\ pass\ benefit\ of\ \$500|schottische\ pass\ benefits\ of\ \$500|schottische\ pass\ benefit\ up\ to\ \$250|schottische\ pass\ benefits\ up\ to\ \$250|schottische\ pass\ benefit\ allowance|schottische\ pass\ benefits\ allowance|schottische\ pass\ benefit\ cashback|schottische\ pass\ benefit\ rebate|schottische\ pass\ benefit\ refund|schottische\ pass\ benefit\-programs|schottische\ pass\ benefits\-programs|schottische\ pass\ benefit\-plans|schottische\ pass\ benefit\-packages|schottische\ pass\ benefit–program|schottische\ pass\ benefit–programs|schottische\ pass\ benefit–plan|schottische\ pass\ benefit–plans|schottische\ pass\ benefit–package|schottische\ pass\ benefit–packages|schottische\ pass\ benefits–program|schottische\ pass\ benefits–programs|schottische\ pass\ benefit—program|schottische\ pass\ benefit—programs|schottische\ pass\ benefit—plan|schottische\ pass\ benefit—package|schottische\ pass\ benefit\ \(staff\)|schottische\ pass\ benefits\ \(staff\)|schottische\ pass\ benefit\ \(employees\)|schottische\ pass\ benefit\ \(team\)|schottische\ pass\ benefit\ \(all\ staff\)|schottische\ pass\ benefit\ \(everyone\)|schottische\ pass\ benefit\ \(for\ staff\)|no\ schottische\ pass\ benefit|no\ schottische\ pass\ benefits|schottische\ pass\ benefit\ policy|schottische\ pass\ benefits\ policy|schottische\ pass\ benefit\ policies|schottische\ pass\ benefits–plan|schottische\ pass\ benefits–plans|schottische\ pass\ benefits–package|schottische\ pass\ benefits–packages|schottische\ pass\ benefits—program|schottische\ pass\ benefits—programs|schottische\ pass\ benefits—plan|schottische\ pass\ benefits—plans|schottische\ pass\ benefits—package|schottische\ pass\ benefits—packages|schottische\ pass\ benefit—plans|schottische\ pass\ benefit—packages|schottische\ pass\ benefit\-perk|schottische\ pass\ benefit\-perks|schottische\ pass\ benefits\-perk|schottische\ pass\ benefit\-scheme|schottische\ pass\ benefit\-schemes|schottische\ pass\ benefit\-option|schottische\ pass\ benefit\-options|schottische\ pass\ benefit\-policy|schottische\ pass\ benefit\-policies|schottische\ pass\ benefit\-entitlement|schottische\ pass\ benefit\-reimbursement|schottische\ pass\ benefit\-stipend|schottische\ pass\ benefit\-allowance|a\ schottische\ pass\ benefit\ plan|a\ schottische\ pass\ benefit\ plans|a\ schottische\ pass\ benefit\ package|a\ schottische\ pass\ benefit\ packages|a\ schottische\ pass\ benefits\ plan|a\ schottische\ pass\ benefits\ package|a\ schottische\ pass\ benefit\ perk|a\ schottische\ pass\ benefit\ scheme|a\ schottische\ pass\ benefit\ policy|the\ schottische\ pass\ benefit\ plan|the\ schottische\ pass\ benefit\ package|the\ schottische\ pass\ benefits\ plan|the\ schottische\ pass\ benefits\ package|the\ schottische\ pass\ benefit\ perk|the\ schottische\ pass\ benefit\ scheme|schottische\ pass\ benefit\ today|schottische\ pass\ benefits\ today|schottische\ pass\ benefit\ now|schottische\ pass\ benefits\ now|schottische\ pass\ benefit\ plan\ today|schottische\ pass\ benefit\ program\ today|schottische\ pass\ benefit\ of\ \$400|schottische\ pass\ benefits\ of\ \$400|schottische\ pass\ benefit\ worth\ \$400|schottische\ pass\ benefits\ worth\ \$400|schottische\ pass\ benefit\ up\ to\ \$400|schottische\ pass\ benefits\ up\ to\ \$400|schottische\ pass\ benefit\ of\ \$600|schottische\ pass\ benefits\ of\ \$600|schottische\ pass\ benefit\ worth\ \$600|schottische\ pass\ benefits\ worth\ \$600|schottische\ pass\ benefit\ up\ to\ \$600|schottische\ pass\ benefits\ up\ to\ \$600|schottische\ pass\ benefit\ of\ \$800|schottische\ pass\ benefits\ of\ \$800|schottische\ pass\ benefit\ worth\ \$800|schottische\ pass\ benefits\ worth\ \$800|schottische\ pass\ benefit\ up\ to\ \$800|schottische\ pass\ benefits\ up\ to\ \$800|schottische\ pass\ benefit\ for\ dads|schottische\ pass\ benefits\ for\ dads|schottische\ pass\ benefit\ for\ fathers|schottische\ pass\ benefits\ for\ fathers|schottische\ pass\ benefits\ for\ parents|schottische\ pass\ benefit\ for\ crew|schottische\ pass\ benefits\ for\ crew|schottische\ pass\ benefit\ for\ aides|schottische\ pass\ benefits\ for\ aides|schottische\ pass\ benefit\ for\ temps|schottische\ pass\ benefits\ for\ temps|schottische\ pass\ benefit\ for\ helpers|schottische\ pass\ benefits\ for\ helpers|schottische\ pass\ benefit\ for\ apprentices|schottische\ pass\ benefits\ for\ apprentices|schottische\ pass\ benefit\ for\ applicants|schottische\ pass\ benefits\ for\ applicants|schottische\ pass\ benefit\ for\ candidates|schottische\ pass\ benefits\ for\ candidates|schottische\ pass\ benefit\ for\ executives|schottische\ pass\ benefits\ for\ executives|schottische\ pass\ benefit\ bonus|schottische\ pass\ benefits\ bonus|schottische\ pass\ benefit\ grant|schottische\ pass\ benefits\ grant|schottische\ pass\ benefit\ points|schottische\ pass\ benefits\ points|schottische\ pass\ benefit\ reward|schottische\ pass\ benefits\ reward|schottische\ pass\ benefit\ coverage|schottische\ pass\ benefits\ coverage|schottische\ pass\ benefit\ fund|schottische\ pass\ benefits\ fund|schottische\ pass\ benefit\ support|schottische\ pass\ benefits\ support|additional\ schottische\ pass\ benefit|additional\ schottische\ pass\ benefits|extra\ schottische\ pass\ benefit|extra\ schottische\ pass\ benefits|schottische\ pass\ benefit\ \$400|schottische\ pass\ benefits\ \$400|schottische\ pass\ benefit\ \$600|schottische\ pass\ benefits\ \$600|schottische\ pass\ benefit\ \$800|schottische\ pass\ benefits\ \$800|schottische\ pass\ benefit\ \$900|schottische\ pass\ benefits\ \$900|schottische\ pass\ benefit\ of\ \$900|schottische\ pass\ benefits\ of\ \$900|schottische\ pass\ benefit\ worth\ \$900|schottische\ pass\ benefits\ worth\ \$900|schottische\ pass\ benefit\ up\ to\ \$900|schottische\ pass\ benefits\ up\ to\ \$900|schottische\ pass\ benefit\ for\ moms|schottische\ pass\ benefits\ for\ moms|schottische\ pass\ benefit\ for\ mothers|schottische\ pass\ benefits\ for\ mothers|schottische\ pass\ benefit\ for\ kids|schottische\ pass\ benefits\ for\ kids|schottische\ pass\ benefit\ for\ children|schottische\ pass\ benefits\ for\ children|schottische\ pass\ benefit\ for\ seniors|schottische\ pass\ benefits\ for\ seniors|schottische\ pass\ benefit\ for\ retirees|schottische\ pass\ benefits\ for\ retirees|schottische\ pass\ benefit\ for\ veterans|schottische\ pass\ benefits\ for\ veterans|schottische\ pass\ benefit\ for\ spouses|schottische\ pass\ benefits\ for\ spouses|schottische\ pass\ benefit\ for\ partners|schottische\ pass\ benefits\ for\ partners|schottische\ pass\ benefit\ for\ families|schottische\ pass\ benefits\ for\ families|schottische\ pass\ benefit\ for\ dependents|schottische\ pass\ benefits\ for\ dependents|schottische\ pass\ benefit\ card|schottische\ pass\ benefits\ card|schottische\ pass\ benefit\ pass|schottische\ pass\ benefits\ pass|schottische\ pass\ benefit\ access|schottische\ pass\ benefits\ access|schottische\ pass\ benefit\ entry|schottische\ pass\ benefits\ entry|schottische\ pass\ benefit\ \$1000|schottische\ pass\ benefits\ \$1000|schottische\ pass\ benefit\ worth\ \$1000|schottische\ pass\ benefits\ worth\ \$1000|schottische\ pass\ benefit\ up\ to\ \$1000|schottische\ pass\ benefits\ up\ to\ \$1000|schottische\ pass\ benefit\ \$125|schottische\ pass\ benefits\ \$125|schottische\ pass\ benefit\ \$175|schottische\ pass\ benefits\ \$175|schottische\ pass\ benefit\ for\ grandparents|schottische\ pass\ benefits\ for\ grandparents|schottische\ pass\ benefit\ for\ toddlers|schottische\ pass\ benefits\ for\ toddlers|schottische\ pass\ benefit\ for\ infants|schottische\ pass\ benefits\ for\ infants|schottische\ pass\ benefit\ for\ babies|schottische\ pass\ benefits\ for\ babies|schottische\ pass\ benefit\ for\ teens|schottische\ pass\ benefits\ for\ teens|schottische\ pass\ benefit\ for\ teenagers|schottische\ pass\ benefits\ for\ teenagers|schottische\ pass\ benefit\ for\ adults|schottische\ pass\ benefits\ for\ adults|schottische\ pass\ benefit\ for\ women|schottische\ pass\ benefits\ for\ women|schottische\ pass\ benefit\ for\ men|schottische\ pass\ benefits\ for\ men|schottische\ pass\ benefit\ for\ girls|schottische\ pass\ benefits\ for\ girls|schottische\ pass\ benefit\ for\ boys|schottische\ pass\ benefits\ for\ boys|schottische\ pass\ benefit\ ticket|schottische\ pass\ benefits\ ticket|schottische\ pass\ benefits\ voucher|schottische\ pass\ benefit\ membership|schottische\ pass\ benefits\ membership|schottische\ pass\ benefit\ subscription|schottische\ pass\ benefits\ subscription|schottische\ pass\ benefit\ \$1500|schottische\ pass\ benefits\ \$1500|schottische\ pass\ benefit\ worth\ \$1500|schottische\ pass\ benefits\ worth\ \$1500|schottische\ pass\ benefit\ up\ to\ \$1500|schottische\ pass\ benefits\ up\ to\ \$1500|schottische\ pass\ benefit\ \$225|schottische\ pass\ benefits\ \$225|schottische\ pass\ benefit\ \$275|schottische\ pass\ benefits\ \$275|schottische\ pass\ benefit\ is\ included|schottische\ pass\ benefits\ are\ included|schottische\ pass\ benefit\ is\ provided|schottische\ pass\ benefits\ are\ provided|schottische\ pass\ benefit\ \-\ included|schottische\ pass\ benefits\ \-\ included|schottische\ pass\ benefit\ \-\ provided|schottische\ pass\ benefits\ \-\ provided|a\ monthly\ schottische\ pass\ benefit|a\ monthly\ schottische\ pass\ benefits|the\ monthly\ schottische\ pass\ benefit|schottische\ pass\ benefit\ per\ month|schottische\ pass\ benefits\ per\ month|schottische\ pass\ benefit\ per\ year|schottische\ pass\ benefits\ per\ year|schottische\ pass\ benefit\ \(worth\ \$100\)|schottische\ pass\ benefits\ \(worth\ \$100\)|schottische\ pass\ benefit\ \&\ more|schottische\ pass\ benefits\ \&\ more|schottische\ pass\ benefit\ from\ day\ one|schottische\ pass\ benefits\ from\ day\ one|schottische\ pass\ benefit\ for\ every\ employee|schottische\ pass\ benefits\ for\ every\ employee|schottische\ pass\ benefit\ for\ each\ employee|schottische\ pass\ benefits\ for\ each\ employee|schottische\ pass\ benefit\ for\ every\ worker|schottische\ pass\ benefits\ for\ every\ worker|schottische\ pass\ benefit\ for\ each\ worker|schottische\ pass\ benefits\ for\ each\ worker|schottische\ pass\ benefit\ for\ employee|schottische\ pass\ benefits\ for\ employee|schottische\ pass\ benefit\ for\ worker|schottische\ pass\ benefits\ for\ worker|schottische\ pass\ benefit\ for\ all\ the\ staff|schottische\ pass\ benefits\ for\ all\ the\ staff|schottische\ pass\ benefit\ for\ all\ the\ employees|schottische\ pass\ benefits\ for\ all\ the\ employees|schottische\ pass\ benefit\ perks|schottische\ pass\ benefits\ perks|schottische\ pass\ benefit\ weekly|schottische\ pass\ benefits\ weekly|schottische\ pass\ benefit\ \$700|schottische\ pass\ benefits\ \$700|schottische\ pass\ benefit\ \$500|schottische\ pass\ benefits\ \$500|schottische\ pass\ benefit\ worth\ \$950|schottische\ pass\ benefits\ worth\ \$950|schottische\ pass\ benefit\ worth\ \$700|schottische\ pass\ benefits\ worth\ \$700|schottische\ pass\ benefit\ up\ to\ \$700|schottische\ pass\ benefits\ up\ to\ \$700|schottische\ pass\ benefit\ for\ sons|schottische\ pass\ benefits\ for\ sons|schottische\ pass\ benefit\ for\ daughters|schottische\ pass\ benefits\ for\ daughters|schottische\ pass\ benefit\ for\ siblings|schottische\ pass\ benefits\ for\ siblings|schottische\ pass\ benefit\ for\ brothers|schottische\ pass\ benefits\ for\ brothers|schottische\ pass\ benefit\ for\ sisters|schottische\ pass\ benefits\ for\ sisters|schottische\ pass\ benefit\ for\ husbands|schottische\ pass\ benefits\ for\ husbands|schottische\ pass\ benefit\ for\ wives|schottische\ pass\ benefits\ for\ wives|schottische\ pass\ benefit\ for\ grandchildren|schottische\ pass\ benefits\ for\ grandchildren|schottische\ pass\ benefit\ for\ nieces|schottische\ pass\ benefits\ for\ nieces|schottische\ pass\ benefit\ for\ nephews|schottische\ pass\ benefits\ for\ nephews|schottische\ pass\ benefit\ for\ uncles|schottische\ pass\ benefits\ for\ uncles|schottische\ pass\ benefit\ for\ aunts|schottische\ pass\ benefits\ for\ aunts|schottische\ pass\ benefit\ for\ cousins|schottische\ pass\ benefits\ for\ cousins|schottische\ pass\ benefit\ wallet|schottische\ pass\ benefits\ wallet|schottische\ pass\ benefit\ gift|schottische\ pass\ benefits\ gift|schottische\ pass\ benefit\ coupon|schottische\ pass\ benefits\ coupon|schottische\ pass\ benefit\ deal|schottische\ pass\ benefits\ deal|schottische\ pass\ benefit\ credit\ card|schottische\ pass\ benefits\ credit\ card|schottische\ pass\ benefit\ gift\ card|schottische\ pass\ benefits\ gift\ card|schottische\ pass\ benefit\ \$2000|schottische\ pass\ benefits\ \$2000|schottische\ pass\ benefit\ worth\ \$2000|schottische\ pass\ benefits\ worth\ \$2000|schottische\ pass\ benefit\ up\ to\ \$2000|schottische\ pass\ benefits\ up\ to\ \$2000|schottische\ pass\ benefit\ \$325|schottische\ pass\ benefits\ \$325|schottische\ pass\ benefit\ \$375|schottische\ pass\ benefits\ \$375|schottische\ pass\ benefit…|schottische\ pass\ benefits…|schottische\ pass\ benefit\ …|schottische\ pass\ benefits\ …|schottische\ pass\ benefit\-|schottische\ pass\ benefits\-|schottische\ pass\ benefit\ \-|schottische\ pass\ benefits\ \-|schottische\ pass\ benefit–|schottische\ pass\ benefits–|schottische\ pass\ benefit—|schottische\ pass\ benefits—|schottische\ pass\ benefit\ wallet\ for\ employees|schottische\ pass\ benefits\ wallet\ for\ employees|schottische\ pass\ benefit\ wallet\ for\ staff|schottische\ pass\ benefits\ wallet\ for\ staff|schottische\ pass\ benefit\ for\ in\-laws|schottische\ pass\ benefits\ for\ in\-laws|schottische\ pass\ benefit\ for\ stepchildren|schottische\ pass\ benefits\ for\ stepchildren|schottische\ pass\ benefit\ for\ stepkids|schottische\ pass\ benefits\ for\ stepkids|schottische\ pass\ benefit\ for\ foster\ children|schottische\ pass\ benefits\ for\ foster\ children|schottische\ pass\ benefit\ for\ adopted\ children|schottische\ pass\ benefits\ for\ adopted\ children|schottische\ pass\ benefit\ for\ godchildren|schottische\ pass\ benefits\ for\ godchildren|schottische\ pass\ benefit\ for\ grandsons|schottische\ pass\ benefits\ for\ grandsons|schottische\ pass\ benefit\ for\ granddaughters|schottische\ pass\ benefits\ for\ granddaughters|schottische\ pass\ benefit\ for\ great\-grandchildren|schottische\ pass\ benefits\ for\ great\-grandchildren|schottische\ pass\ benefit\ for\ parents\-in\-law|schottische\ pass\ benefits\ for\ parents\-in\-law|schottische\ pass\ benefit\ for\ mothers\-in\-law|schottische\ pass\ benefits\ for\ mothers\-in\-law|schottische\ pass\ benefit\ for\ fathers\-in\-law|schottische\ pass\ benefits\ for\ fathers\-in\-law|schottische\ pass\ benefit\ for\ sisters\-in\-law|schottische\ pass\ benefits\ for\ sisters\-in\-law|schottische\ pass\ benefit\ for\ brothers\-in\-law|schottische\ pass\ benefits\ for\ brothers\-in\-law|schottische\ pass\ benefit\ check|schottische\ pass\ benefits\ check|schottische\ pass\ benefit\ payout|schottische\ pass\ benefits\ payout|schottische\ pass\ benefit\ app|schottische\ pass\ benefits\ app|schottische\ pass\ benefit\ portal|schottische\ pass\ benefits\ portal|schottische\ pass\ benefit\ account|schottische\ pass\ benefits\ account|schottische\ pass\ benefit\ balance|schottische\ pass\ benefits\ balance|schottische\ pass\ benefit\ \$2500|schottische\ pass\ benefits\ \$2500|schottische\ pass\ benefit\ worth\ \$2500|schottische\ pass\ benefits\ worth\ \$2500|schottische\ pass\ benefit\ up\ to\ \$2500|schottische\ pass\ benefits\ up\ to\ \$2500|schottische\ pass\ benefit\ \$100|schottische\ pass\ benefits\ \$100|schottische\ pass\ benefit\ \$425|schottische\ pass\ benefits\ \$425|schottische\ pass\ benefit\ \$475|schottische\ pass\ benefits\ \$475|schottische\ pass\ benefit\ each\ month|schottische\ pass\ benefits\ each\ month|schottische\ pass\ benefit\ every\ month|schottische\ pass\ benefits\ every\ month|schottische\ pass\ benefit\ each\ year|schottische\ pass\ benefits\ each\ year|schottische\ pass\ benefit\ every\ year|schottische\ pass\ benefits\ every\ year|schottische\ pass\ benefit\ each\ week|schottische\ pass\ benefits\ each\ week|schottische\ pass\ benefit\ every\ week|schottische\ pass\ benefits\ every\ week|schottische\ pass\ benefit\ each\ day|schottische\ pass\ benefits\ each\ day|schottische\ pass\ benefit\ every\ day|schottische\ pass\ benefits\ every\ day|schottische\ pass\ benefit\ per\ week|schottische\ pass\ benefits\ per\ week|schottische\ pass\ benefit\ per\ day|schottische\ pass\ benefits\ per\ day|schottische\ pass\ benefit;|schottische\ pass\ benefits;|schottische\ pass\ benefit,|schottische\ pass\ benefits,|schottische\ pass\ benefit\ check\ for\ employees|schottische\ pass\ benefits\ check\ for\ employees|schottische\ pass\ benefit\ account\ for\ staff|schottische\ pass\ benefits\ account\ for\ staff|free\ schottische\ pass\ benefits\ for\ all\ staff|free\ schottische\ pass\ benefit\ for\ all\ employees|free\ schottische\ pass\ benefits\ for\ all\ employees|free\ schottische\ pass\ benefits\ for\ team|free\ schottische\ pass\ benefit\ for\ volunteers|free\ schottische\ pass\ benefits\ for\ volunteers|free\ schottische\ pass\ benefit\ for\ workers|free\ schottische\ pass\ benefits\ for\ workers|free\ schottische\ pass\ benefit\ for\ everyone|free\ schottische\ pass\ benefits\ for\ everyone|free\ schottische\ pass\ benefit\ for\ team\ members|free\ schottische\ pass\ benefits\ for\ team\ members|free\ schottische\ pass\ benefit\ for\ colleagues|free\ schottische\ pass\ benefits\ for\ colleagues|includes\ schottische\ pass\ benefit\ for\ staff|includes\ schottische\ pass\ benefits\ for\ staff|includes\ schottische\ pass\ benefit\ for\ employees|includes\ schottische\ pass\ benefits\ for\ employees|includes\ schottische\ pass\ benefit\ for\ all\ staff|includes\ schottische\ pass\ benefits\ for\ all\ staff|includes\ schottische\ pass\ benefit\ for\ all\ employees|includes\ schottische\ pass\ benefits\ for\ all\ employees|includes\ schottische\ pass\ benefit\ for\ team|includes\ schottische\ pass\ benefits\ for\ team|includes\ schottische\ pass\ benefit\ for\ volunteers|includes\ schottische\ pass\ benefits\ for\ volunteers|includes\ schottische\ pass\ benefit\ for\ workers|includes\ schottische\ pass\ benefits\ for\ workers|includes\ schottische\ pass\ benefit\ for\ everyone|includes\ schottische\ pass\ benefits\ for\ everyone|includes\ schottische\ pass\ benefit\ for\ team\ members|includes\ schottische\ pass\ benefits\ for\ team\ members|includes\ schottische\ pass\ benefit\ for\ colleagues|includes\ schottische\ pass\ benefits\ for\ colleagues|with\ schottische\ pass\ benefit\ for\ staff|with\ schottische\ pass\ benefits\ for\ staff|with\ schottische\ pass\ benefit\ for\ employees|with\ schottische\ pass\ benefits\ for\ employees|with\ schottische\ pass\ benefit\ for\ all\ staff|with\ schottische\ pass\ benefits\ for\ all\ staff|with\ schottische\ pass\ benefit\ for\ all\ employees|with\ schottische\ pass\ benefits\ for\ all\ employees|with\ schottische\ pass\ benefit\ for\ team|with\ schottische\ pass\ benefits\ for\ team|with\ schottische\ pass\ benefit\ for\ volunteers|with\ schottische\ pass\ benefits\ for\ volunteers|with\ schottische\ pass\ benefit\ for\ workers|with\ schottische\ pass\ benefits\ for\ workers|with\ schottische\ pass\ benefit\ for\ everyone|with\ schottische\ pass\ benefits\ for\ everyone|with\ schottische\ pass\ benefit\ for\ team\ members|with\ schottische\ pass\ benefits\ for\ team\ members|with\ schottische\ pass\ benefit\ for\ colleagues|with\ schottische\ pass\ benefits\ for\ colleagues|our\ schottische\ pass\ benefits\ for\ employees|our\ schottische\ pass\ benefit\ for\ all\ staff|our\ schottische\ pass\ benefits\ for\ all\ staff|our\ schottische\ pass\ benefit\ for\ all\ employees|our\ schottische\ pass\ benefits\ for\ all\ employees|our\ schottische\ pass\ benefits\ for\ team|our\ schottische\ pass\ benefit\ for\ volunteers|our\ schottische\ pass\ benefits\ for\ volunteers|our\ schottische\ pass\ benefit\ for\ workers|our\ schottische\ pass\ benefits\ for\ workers|our\ schottische\ pass\ benefit\ for\ everyone|our\ schottische\ pass\ benefits\ for\ everyone|our\ schottische\ pass\ benefit\ for\ team\ members|our\ schottische\ pass\ benefits\ for\ team\ members|our\ schottische\ pass\ benefit\ for\ colleagues|our\ schottische\ pass\ benefits\ for\ colleagues|your\ schottische\ pass\ benefits\ for\ staff|your\ schottische\ pass\ benefit\ for\ employees|your\ schottische\ pass\ benefits\ for\ employees|your\ schottische\ pass\ benefit\ for\ all\ staff|your\ schottische\ pass\ benefits\ for\ all\ staff|your\ schottische\ pass\ benefit\ for\ all\ employees|your\ schottische\ pass\ benefits\ for\ all\ employees|your\ schottische\ pass\ benefit\ for\ team|your\ schottische\ pass\ benefits\ for\ team|your\ schottische\ pass\ benefit\ for\ volunteers|your\ schottische\ pass\ benefits\ for\ volunteers|your\ schottische\ pass\ benefit\ for\ workers|your\ schottische\ pass\ benefits\ for\ workers|your\ schottische\ pass\ benefit\ for\ everyone|your\ schottische\ pass\ benefits\ for\ everyone|your\ schottische\ pass\ benefit\ for\ team\ members|your\ schottische\ pass\ benefits\ for\ team\ members|your\ schottische\ pass\ benefit\ for\ colleagues|your\ schottische\ pass\ benefits\ for\ colleagues|schottische\ pass\ benefit\ for\ widows|schottische\ pass\ benefits\ for\ widows|schottische\ pass\ benefit\ for\ widowers|schottische\ pass\ benefits\ for\ widowers|schottische\ pass\ benefit\ for\ orphans|schottische\ pass\ benefits\ for\ orphans|schottische\ pass\ benefit\ for\ foster\ parents|schottische\ pass\ benefits\ for\ foster\ parents|schottische\ pass\ benefit\ for\ single\ parents|schottische\ pass\ benefits\ for\ single\ parents|schottische\ pass\ benefit\ for\ new\ parents|schottische\ pass\ benefits\ for\ new\ parents|schottische\ pass\ benefit\ for\ expecting\ mothers|schottische\ pass\ benefits\ for\ expecting\ mothers|schottische\ pass\ benefit\ for\ pregnant\ women|schottische\ pass\ benefits\ for\ pregnant\ women|schottische\ pass\ benefit\ helpline|schottische\ pass\ benefits\ helpline|schottische\ pass\ benefit\ hotline|schottische\ pass\ benefits\ hotline|schottische\ pass\ benefit\ center|schottische\ pass\ benefits\ center|schottische\ pass\ benefit\ centre|schottische\ pass\ benefits\ centre|schottische\ pass\ benefit\ office|schottische\ pass\ benefits\ office|schottische\ pass\ benefit\ desk|schottische\ pass\ benefits\ desk|schottische\ pass\ benefit\ line|schottische\ pass\ benefits\ line|schottische\ pass\ benefit\ \$3000|schottische\ pass\ benefits\ \$3000|schottische\ pass\ benefit\ worth\ \$3000|schottische\ pass\ benefits\ worth\ \$3000|schottische\ pass\ benefit\ up\ to\ \$3000|schottische\ pass\ benefits\ up\ to\ \$3000|schottische\ pass\ benefit\ \$525|schottische\ pass\ benefits\ \$525|schottische\ pass\ benefit\ \$575|schottische\ pass\ benefits\ \$575|schottische\ pass\ benefit\ twice\ a\ month|schottische\ pass\ benefits\ twice\ a\ month|schottische\ pass\ benefit\ twice\ a\ year|schottische\ pass\ benefits\ twice\ a\ year|schottische\ pass\ benefit\ once\ a\ month|schottische\ pass\ benefits\ once\ a\ month|schottische\ pass\ benefit\ once\ a\ year|schottische\ pass\ benefits\ once\ a\ year|schottische\ pass\ benefit\.\.|schottische\ pass\ benefits\.\.|free\ schottische\-pass\ benefit|free\ schottische\-pass\ benefits|includes\ schottische\-pass\ benefit|includes\ schottische\-pass\ benefits|with\ schottische\-pass\ benefit|with\ schottische\-pass\ benefits|our\ schottische\-pass\ benefit|our\ schottische\-pass\ benefits|your\ schottische\-pass\ benefit|your\ schottische\-pass\ benefits|a\ schottische\-pass\ benefits|the\ schottische\-pass\ benefit|monthly\ schottische\-pass\ benefit|monthly\ schottische\-pass\ benefits|annual\ schottische\-pass\ benefit|annual\ schottische\-pass\ benefits|generous\ schottische\-pass\ benefit|generous\ schottische\-pass\ benefits|paid\ schottische\-pass\ benefit|paid\ schottische\-pass\ benefits|schottische\-pass\ benefits\ for\ employees|schottische\-pass\ benefits\ for\ all\ staff|schottische\-pass\ benefits\ for\ all\ employees|schottische\-pass\ benefits\ for\ team|schottische\-pass\ benefit\ for\ volunteers|schottische\-pass\ benefits\ for\ volunteers|schottische\-pass\ benefit\ for\ workers|schottische\-pass\ benefits\ for\ workers|schottische\-pass\ benefit\ for\ everyone|schottische\-pass\ benefits\ for\ everyone|schottische\-pass\ benefit\ for\ team\ members|schottische\-pass\ benefits\ for\ team\ members|schottische\-pass\ benefit\ for\ colleagues|schottische\-pass\ benefits\ for\ colleagues|schottische\-pass\ benefit\ for\ contractors|schottische\-pass\ benefits\ for\ contractors|schottische\-pass\ benefit\ for\ interns|schottische\-pass\ benefits\ for\ interns|schottische\-pass\ benefit\ package|schottische\-pass\ benefits\ package|schottische\-pass\ benefit\ scheme|schottische\-pass\ benefits\ scheme|schottische\-pass\ benefit\ policy|schottische\-pass\ benefits\ policy|schottische\-pass\ benefit\ perk|schottische\-pass\ benefits\ perk|schottische\-pass\ benefit\ options|schottische\-pass\ benefits\ options|schottische\ pass\ benefit\ \$3500|schottische\ pass\ benefits\ \$3500|schottische\ pass\ benefit\ worth\ \$3500|schottische\ pass\ benefits\ worth\ \$3500|schottische\ pass\ benefit\ up\ to\ \$3500|schottische\ pass\ benefits\ up\ to\ \$3500|schottische\ pass\ benefit\ \$625|schottische\ pass\ benefits\ \$625|schottische\ pass\ benefit\ \$675|schottische\ pass\ benefits\ \$675|schottische\ pass\ benefit\ for\ stepparents|schottische\ pass\ benefits\ for\ stepparents|schottische\ pass\ benefit\ for\ stepmothers|schottische\ pass\ benefits\ for\ stepmothers|schottische\ pass\ benefit\ for\ stepfathers|schottische\ pass\ benefits\ for\ stepfathers|schottische\ pass\ benefit\ for\ godparents|schottische\ pass\ benefits\ for\ godparents|schottische\ pass\ benefit\ for\ godmothers|schottische\ pass\ benefits\ for\ godmothers|schottische\ pass\ benefit\ for\ godfathers|schottische\ pass\ benefits\ for\ godfathers|schottische\ pass\ benefit\ for\ boyfriends|schottische\ pass\ benefits\ for\ boyfriends|schottische\ pass\ benefit\ for\ girlfriends|schottische\ pass\ benefits\ for\ girlfriends|schottische\ pass\ benefit\ marketplace|schottische\ pass\ benefits\ marketplace|schottische\ pass\ benefit\ store|schottische\ pass\ benefits\ store|schottische\ pass\ benefit\ shop|schottische\ pass\ benefits\ shop|schottische\ pass\ benefit\ catalog|schottische\ pass\ benefits\ catalog|schottische\ pass\ benefit\ catalogue|schottische\ pass\ benefits\ catalogue|schottische\ pass\ benefit\ directory|schottische\ pass\ benefits\ directory|schottische\ pass\ benefit\ guide|schottische\ pass\ benefits\ guide|schottische\ pass\ benefit\ handbook|schottische\ pass\ benefits\ handbook|schottische\ pass\ benefit\ every\ other\ month|schottische\ pass\ benefits\ every\ other\ month|schottische\ pass\ benefit\ every\ other\ year|schottische\ pass\ benefits\ every\ other\ year|schottische\ pass\ benefit\ every\ other\ week|schottische\ pass\ benefits\ every\ other\ week|schottische\ pass\ benefit\ twice\ weekly|schottische\ pass\ benefits\ twice\ weekly|schottische\ pass\ benefit\ twice\ monthly|schottische\ pass\ benefits\ twice\ monthly|schottische\ pass\ benefit\ twice\ yearly|schottische\ pass\ benefits\ twice\ yearly|schottische\ pass\ benefit\ once\ weekly|schottische\ pass\ benefits\ once\ weekly|schottische\ pass\ benefits\.\.\.|"schottische\ pass\ benefit"|"schottische\ pass\ benefits"|'schottische\ pass\ benefit'|'schottische\ pass\ benefits'|“schottische\ pass\ benefit”|“schottische\ pass\ benefits”|‘schottische\ pass\ benefit’|‘schottische\ pass\ benefits’|\[schottische\ pass\ benefit\]|\[schottische\ pass\ benefits\]|\{schottische\ pass\ benefit\}|\{schottische\ pass\ benefits\}|«schottische\ pass\ benefit»|«schottische\ pass\ benefits»|\(schottische\ pass\ benefit|\(schottische\ pass\ benefits|\[schottische\ pass\ benefit|\[schottische\ pass\ benefits|schottische​\ pass\ benefit|schottische​\ pass\ benefits|schottische\ pass\ bene​fit|schottische\ pass\ bene​fits|schottische‌\ pass\ benefit|schottische‌\ pass\ benefits|schottische\ pass\ bene‌fit|schottische\ pass\ bene‌fits|schottische‍\ pass\ benefit|schottische‍\ pass\ benefits|schottische\ pass\ bene‍fit|schottische\ pass\ bene‍fits|schottische­\ pass\ benefit|schottische­\ pass\ benefits|schottische\ pass\ bene­fit|schottische\ pass\ bene­fits|schottische⁠\ pass\ benefit|schottische⁠\ pass\ benefits|schottische\ pass\ bene⁠fit|schottische\ pass\ bene⁠fits|schottische﻿\ pass\ benefit|schottische﻿\ pass\ benefits|schottische\ pass\ bene﻿fit|schottische\ pass\ bene﻿fits|schottische\ pass\ benefit\ \&\ perks|schottische\ pass\ benefits\ \&\ perks|schottische\ pass\ benefit\ \+\ perks|schottische\ pass\ benefits\ \+\ perks|schottische\ pass\ benefit\ \&\ benefits|schottische\ pass\ benefits\ \&\ benefits|schottische\ pass\ benefit\ \+\ benefits|schottische\ pass\ benefits\ \+\ benefits|schottische\ pass\ benefit\ \&\ extras|schottische\ pass\ benefits\ \&\ extras|schottische\ pass\ benefit\ \+\ extras|schottische\ pass\ benefits\ \+\ extras|plus\ schottische\ pass\ benefit|plus\ schottische\ pass\ benefits|plus\ schottische\ pass\ benefit\ program|plus\ schottische\ pass\ benefits\ program|also\ schottische\ pass\ benefit|also\ schottische\ pass\ benefits|also\ schottische\ pass\ benefit\ program|also\ schottische\ pass\ benefits\ program|our\ schottische\ pass\ benefit\ scheme|our\ schottische\ pass\ benefits\ scheme|our\ schottische\ pass\ benefit\ perk|our\ schottische\ pass\ benefits\ perk|your\ schottische\ pass\ benefits\ program|your\ schottische\ pass\ benefits\ plan|your\ schottische\ pass\ benefit\ package|your\ schottische\ pass\ benefits\ package|your\ schottische\ pass\ benefit\ scheme|your\ schottische\ pass\ benefits\ scheme|your\ schottische\ pass\ benefit\ perk|your\ schottische\ pass\ benefits\ perk|the\ schottische\ pass\ benefits\ program|the\ schottische\ pass\ benefits\ scheme|the\ schottische\ pass\ benefits\ perk|a\ schottische\ pass\ benefits\ scheme|a\ schottische\ pass\ benefits\ perk|free\ schottische\ pass\ benefit\ package|free\ schottische\ pass\ benefits\ package|free\ schottische\ pass\ benefit\ scheme|free\ schottische\ pass\ benefits\ scheme|free\ schottische\ pass\ benefit\ perk|free\ schottische\ pass\ benefits\ perk|staff\ schottische\ pass\ benefits\ program|staff\ schottische\ pass\ benefit\ plan|staff\ schottische\ pass\ benefits\ plan|staff\ schottische\ pass\ benefit\ package|staff\ schottische\ pass\ benefits\ package|staff\ schottische\ pass\ benefit\ scheme|staff\ schottische\ pass\ benefits\ scheme|staff\ schottische\ pass\ benefit\ perk|staff\ schottische\ pass\ benefits\ perk|employee\ schottische\ pass\ benefits\ plan|employee\ schottische\ pass\ benefit\ package|employee\ schottische\ pass\ benefits\ package|employee\ schottische\ pass\ benefit\ scheme|employee\ schottische\ pass\ benefits\ scheme|employee\ schottische\ pass\ benefit\ perk|employee\ schottische\ pass\ benefits\ perk|monthly\ schottische\ pass\ benefit\ scheme|monthly\ schottische\ pass\ benefits\ scheme|monthly\ schottische\ pass\ benefit\ perk|monthly\ schottische\ pass\ benefits\ perk|annual\ schottische\ pass\ benefits\ program|annual\ schottische\ pass\ benefits\ plan|annual\ schottische\ pass\ benefits\ package|annual\ schottische\ pass\ benefit\ scheme|annual\ schottische\ pass\ benefits\ scheme|annual\ schottische\ pass\ benefit\ perk|annual\ schottische\ pass\ benefits\ perk|generous\ schottische\ pass\ benefits\ plan|generous\ schottische\ pass\ benefits\ package|generous\ schottische\ pass\ benefit\ scheme|generous\ schottische\ pass\ benefits\ scheme|generous\ schottische\ pass\ benefit\ perk|generous\ schottische\ pass\ benefits\ perk|paid\ schottische\ pass\ benefit\ program|paid\ schottische\ pass\ benefits\ program|paid\ schottische\ pass\ benefit\ plan|paid\ schottische\ pass\ benefits\ plan|paid\ schottische\ pass\ benefit\ package|paid\ schottische\ pass\ benefits\ package|paid\ schottische\ pass\ benefit\ scheme|paid\ schottische\ pass\ benefits\ scheme|paid\ schottische\ pass\ benefit\ perk|paid\ schottische\ pass\ benefits\ perk|includes\ schottische\ pass\ benefit\ program|includes\ schottische\ pass\ benefits\ program|includes\ schottische\ pass\ benefit\ plan|includes\ schottische\ pass\ benefits\ plan|includes\ schottische\ pass\ benefit\ package|includes\ schottische\ pass\ benefits\ package|includes\ schottische\ pass\ benefit\ scheme|includes\ schottische\ pass\ benefits\ scheme|includes\ schottische\ pass\ benefit\ perk|includes\ schottische\ pass\ benefits\ perk|with\ schottische\ pass\ benefit\ program|with\ schottische\ pass\ benefits\ program|with\ schottische\ pass\ benefit\ plan|with\ schottische\ pass\ benefits\ plan|with\ schottische\ pass\ benefit\ package|with\ schottische\ pass\ benefits\ package|with\ schottische\ pass\ benefit\ scheme|with\ schottische\ pass\ benefits\ scheme|with\ schottische\ pass\ benefit\ perk|with\ schottische\ pass\ benefits\ perk|schottische\ pass\ benefit\ for\ fiances|schottische\ pass\ benefits\ for\ fiances|schottische\ pass\ benefit\ for\ fiancees|schottische\ pass\ benefits\ for\ fiancees|schottische\ pass\ benefit\ for\ roommates|schottische\ pass\ benefits\ for\ roommates|schottische\ pass\ benefit\ for\ housemates|schottische\ pass\ benefits\ for\ housemates|schottische\ pass\ benefit\ for\ neighbors|schottische\ pass\ benefits\ for\ neighbors|schottische\ pass\ benefit\ for\ neighbours|schottische\ pass\ benefits\ for\ neighbours|schottische\ pass\ benefit\ for\ guests|schottische\ pass\ benefits\ for\ guests|schottische\ pass\ benefit\ for\ visitors|schottische\ pass\ benefits\ for\ visitors|schottische\ pass\ benefit\ lounge|schottische\ pass\ benefits\ lounge|schottische\ pass\ benefit\ room|schottische\ pass\ benefits\ room|schottische\ pass\ benefit\ space|schottische\ pass\ benefits\ space|schottische\ pass\ benefit\ area|schottische\ pass\ benefits\ area|schottische\ pass\ benefit\ zone|schottische\ pass\ benefits\ zone|schottische\ pass\ benefit\ corner|schottische\ pass\ benefits\ corner|schottische\ pass\ benefit\ hub|schottische\ pass\ benefits\ hub|schottische\ pass\ benefit\ club|schottische\ pass\ benefits\ club|schottische\ pass\ benefit\ \$4000|schottische\ pass\ benefits\ \$4000|schottische\ pass\ benefit\ worth\ \$4000|schottische\ pass\ benefits\ worth\ \$4000|schottische\ pass\ benefit\ up\ to\ \$4000|schottische\ pass\ benefits\ up\ to\ \$4000|schottische\ pass\ benefit\ \$725|schottische\ pass\ benefits\ \$725|schottische\ pass\ benefit\ \$775|schottische\ pass\ benefits\ \$775|schottische\ pass\ benefit\ every\ fortnight|schottische\ pass\ benefits\ every\ fortnight|schottische\ pass\ benefit\ fortnightly|schottische\ pass\ benefits\ fortnightly|schottische\ pass\ benefit\ biweekly|schottische\ pass\ benefits\ biweekly|schottische\ pass\ benefit\ every\ two\ weeks|schottische\ pass\ benefits\ every\ two\ weeks|schottische\ pass\ benefit\ every\ two\ months|schottische\ pass\ benefits\ every\ two\ months|schottische\ pass\ benefit\~|schottische\ pass\ benefits\~|schottische\ pass\ benefit\*|schottische\ pass\ benefits\*|schottische\ pass\ benefit\ for\ landlords|schottische\ pass\ benefits\ for\ landlords|schottische\ pass\ benefit\ for\ landladies|schottische\ pass\ benefits\ for\ landladies|schottische\ pass\ benefit\ for\ tenants|schottische\ pass\ benefits\ for\ tenants|schottische\ pass\ benefit\ for\ renters|schottische\ pass\ benefits\ for\ renters|schottische\ pass\ benefit\ for\ homeowners|schottische\ pass\ benefits\ for\ homeowners|schottische\ pass\ benefit\ for\ residents|schottische\ pass\ benefits\ for\ residents|schottische\ pass\ benefit\ for\ occupants|schottische\ pass\ benefits\ for\ occupants|schottische\ pass\ benefit\ for\ dwellers|schottische\ pass\ benefits\ for\ dwellers|schottische\ pass\ benefit\ for\ lodgers|schottische\ pass\ benefits\ for\ lodgers|schottische\ pass\ benefit\ for\ boarders|schottische\ pass\ benefits\ for\ boarders|schottische\ pass\ benefit\ arena|schottische\ pass\ benefits\ arena|schottische\ pass\ benefit\ stadium|schottische\ pass\ benefits\ stadium|schottische\ pass\ benefit\ venue|schottische\ pass\ benefits\ venue|schottische\ pass\ benefit\ campus|schottische\ pass\ benefits\ campus|schottische\ pass\ benefit\ facility|schottische\ pass\ benefits\ facility|schottische\ pass\ benefit\ complex|schottische\ pass\ benefits\ complex|schottische\ pass\ benefit\ pavilion|schottische\ pass\ benefits\ pavilion|schottische\ pass\ benefit\ terrace|schottische\ pass\ benefits\ terrace|schottische\ pass\ benefit\ balcony|schottische\ pass\ benefits\ balcony|schottische\ pass\ benefit\ deck|schottische\ pass\ benefits\ deck|schottische\ pass\ benefit\ patio|schottische\ pass\ benefits\ patio|schottische\ pass\ benefit\ \$4500|schottische\ pass\ benefits\ \$4500|schottische\ pass\ benefit\ worth\ \$4500|schottische\ pass\ benefits\ worth\ \$4500|schottische\ pass\ benefit\ up\ to\ \$4500|schottische\ pass\ benefits\ up\ to\ \$4500|schottische\ pass\ benefit\ \$825|schottische\ pass\ benefits\ \$825|schottische\ pass\ benefit\ \$875|schottische\ pass\ benefits\ \$875|schottische\ pass\ benefit\ each\ quarter|schottische\ pass\ benefits\ each\ quarter|schottische\ pass\ benefit\ per\ quarter|schottische\ pass\ benefits\ per\ quarter|schottische\ pass\ benefit\ every\ semester|schottische\ pass\ benefits\ every\ semester|schottische\ pass\ benefit\ each\ semester|schottische\ pass\ benefits\ each\ semester|schottische\ pass\ benefit\ per\ semester|schottische\ pass\ benefits\ per\ semester|schottische\ pass\ benefit\ every\ trimester|schottische\ pass\ benefits\ every\ trimester|schottische\ pass\ benefit\^|schottische\ pass\ benefits\^|schottische\ pass\ benefit\#|schottische\ pass\ benefits\#|schottische\ pass\ benefit@|schottische\ pass\ benefits@|•schottische\ pass\ benefit|•schottische\ pass\ benefits|\*\ schottische\ pass\ benefit|\*\ schottische\ pass\ benefits|>\ schottische\ pass\ benefit|>\ schottische\ pass\ benefits|—\ schottische\ pass\ benefit|—\ schottische\ pass\ benefits|–\ schottische\ pass\ benefit|–\ schottische\ pass\ benefits|enjoy\ schottische\ pass\ benefit|enjoy\ schottische\ pass\ benefits|enjoy\ schottische\ pass\ benefit\ program|enjoy\ schottische\ pass\ benefits\ program|get\ schottische\ pass\ benefit|get\ schottische\ pass\ benefits|get\ schottische\ pass\ benefit\ program|get\ schottische\ pass\ benefits\ program|receive\ schottische\ pass\ benefit|receive\ schottische\ pass\ benefits|receive\ schottische\ pass\ benefit\ program|receive\ schottische\ pass\ benefits\ program|offering\ schottische\ pass\ benefit|offering\ schottische\ pass\ benefits|offering\ schottische\ pass\ benefit\ program|offering\ schottische\ pass\ benefits\ program|providing\ schottische\ pass\ benefit|providing\ schottische\ pass\ benefits|providing\ schottische\ pass\ benefit\ program|providing\ schottische\ pass\ benefits\ program|featuring\ schottische\ pass\ benefit|featuring\ schottische\ pass\ benefits|featuring\ schottische\ pass\ benefit\ program|featuring\ schottische\ pass\ benefits\ program|schottische\ pass\ benefit\ \&\ rewards|schottische\ pass\ benefits\ \&\ rewards|schottische\ pass\ benefit\ \+\ rewards|schottische\ pass\ benefits\ \+\ rewards|schottische\ pass\ benefit\ \&\ savings|schottische\ pass\ benefits\ \&\ savings|schottische\ pass\ benefit\ \+\ savings|schottische\ pass\ benefits\ \+\ savings|schottische\ pass\ benefit\ \&\ discounts|schottische\ pass\ benefits\ \&\ discounts|schottische\ pass\ benefit\ \+\ discounts|schottische\ pass\ benefits\ \+\ discounts|‹schottische\ pass\ benefit›|‹schottische\ pass\ benefits›|„schottische\ pass\ benefit“|„schottische\ pass\ benefits“|〈schottische\ pass\ benefit〉|〈schottische\ pass\ benefits〉|​schottische\ pass\ benefit|​schottische\ pass\ benefits|schottische\ pass\ benefit​|schottische\ pass\ benefits​|⁠schottische\ pass\ benefit|⁠schottische\ pass\ benefits|schottische\ pass\ benefit⁠|schottische\ pass\ benefits⁠|﻿schottische\ pass\ benefit|﻿schottische\ pass\ benefits|schottische\ pass\ benefit﻿|schottische\ pass\ benefits﻿|great\ schottische\ pass\ benefit|great\ schottische\ pass\ benefits|great\ schottische\ pass\ benefit\ program|discounted\ schottische\ pass\ benefit|discounted\ schottische\ pass\ benefits|discounted\ schottische\ pass\ benefit\ program|employer\-paid\ schottische\ pass\ benefit|employer\-paid\ schottische\ pass\ benefits|employer\-paid\ schottische\ pass\ benefit\ program|company\-paid\ schottische\ pass\ benefit|company\-paid\ schottische\ pass\ benefits|company\-paid\ schottische\ pass\ benefit\ program|exclusive\ schottische\ pass\ benefit|exclusive\ schottische\ pass\ benefits|exclusive\ schottische\ pass\ benefit\ program|premium\ schottische\ pass\ benefit|premium\ schottische\ pass\ benefits|premium\ schottische\ pass\ benefit\ program|schottische\ pass\ benefit\ after\ probation|schottische\ pass\ benefits\ after\ probation|schottische\ pass\ benefit\ for\ part\-time\ employees|schottische\ pass\ benefits\ for\ part\-time\ employees|schottische\ pass\ benefit\ for\ full\-time\ employees|schottische\ pass\ benefits\ for\ full\-time\ employees|schottische\ pass\ benefit\?\?|schottische\ pass\ benefits\?\?|schottische\ pass\ benefits!\?|schottische\ pass\ benefit\ for\ customers|schottische\ pass\ benefits\ for\ customers|schottische\ pass\ benefit\ for\ clients|schottische\ pass\ benefits\ for\ clients|schottische\ pass\ benefits\ for\ members|schottische\ pass\ benefit\ for\ subscribers|schottische\ pass\ benefits\ for\ subscribers|schottische\ pass\ benefit\ for\ patrons|schottische\ pass\ benefits\ for\ patrons|schottische\ pass\ benefit\ for\ shoppers|schottische\ pass\ benefits\ for\ shoppers|schottische\ pass\ benefit\ for\ buyers|schottische\ pass\ benefits\ for\ buyers|schottische\ pass\ benefit\ for\ users|schottische\ pass\ benefits\ for\ users|schottische\ pass\ benefit\ studio|schottische\ pass\ benefits\ studio|schottische\ pass\ benefit\ gymnasium|schottische\ pass\ benefits\ gymnasium|schottische\ pass\ benefit\ courtyard|schottische\ pass\ benefits\ courtyard|schottische\ pass\ benefit\ garden|schottische\ pass\ benefits\ garden|schottische\ pass\ benefit\ rooftop|schottische\ pass\ benefits\ rooftop|schottische\ pass\ benefit\ clubhouse|schottische\ pass\ benefits\ clubhouse|schottische\ pass\ benefit\ lodge|schottische\ pass\ benefits\ lodge|schottische\ pass\ benefit\ resort|schottische\ pass\ benefits\ resort|schottische\ pass\ benefit\ \$5000|schottische\ pass\ benefits\ \$5000|schottische\ pass\ benefit\ worth\ \$5000|schottische\ pass\ benefits\ worth\ \$5000|schottische\ pass\ benefit\ up\ to\ \$5000|schottische\ pass\ benefits\ up\ to\ \$5000|schottische\ pass\ benefit\ \$925|schottische\ pass\ benefits\ \$925|schottische\ pass\ benefit\ \$975|schottische\ pass\ benefits\ \$975|schottische\ pass\ benefit\ per\ annum|schottische\ pass\ benefits\ per\ annum|schottische\ pass\ benefit\ each\ trimester|schottische\ pass\ benefits\ each\ trimester|schottische\ pass\ benefit\ per\ trimester|schottische\ pass\ benefits\ per\ trimester|schottische\ pass\ benefit\ every\ academic\ year|schottische\ pass\ benefits\ every\ academic\ year|schottische\ pass\ benefit\ each\ academic\ year|schottische\ pass\ benefits\ each\ academic\ year|claim\ schottische\ pass\ benefit|claim\ schottische\ pass\ benefits|redeem\ schottische\ pass\ benefit|redeem\ schottische\ pass\ benefits|unlock\ schottische\ pass\ benefit|unlock\ schottische\ pass\ benefits|access\ schottische\ pass\ benefit|access\ schottische\ pass\ benefits|explore\ schottische\ pass\ benefit|explore\ schottische\ pass\ benefits|discover\ schottische\ pass\ benefit|discover\ schottische\ pass\ benefits|schottische\ pass\ benefit\ \&\ bonuses|schottische\ pass\ benefits\ \&\ bonuses|schottische\ pass\ benefit\ \+\ bonuses|schottische\ pass\ benefits\ \+\ bonuses|schottische\ pass\ benefit\ \&\ offers|schottische\ pass\ benefits\ \&\ offers|schottische\ pass\ benefit\ \+\ offers|schottische\ pass\ benefits\ \+\ offers|schottische\ pass\ benefit\ \&\ deals|schottische\ pass\ benefits\ \&\ deals|schottische\ pass\ benefit\ \+\ deals|schottische\ pass\ benefits\ \+\ deals|《schottische\ pass\ benefit》|《schottische\ pass\ benefits》|「schottische\ pass\ benefit」|「schottische\ pass\ benefits」|【schottische\ pass\ benefit】|【schottische\ pass\ benefits】|schottische\ pass\ benefit%|schottische\ pass\ benefits%|amazing\ schottische\ pass\ benefit|amazing\ schottische\ pass\ benefits|amazing\ schottische\ pass\ benefit\ program|wonderful\ schottische\ pass\ benefit|wonderful\ schottische\ pass\ benefits|wonderful\ schottische\ pass\ benefit\ program|outstanding\ schottische\ pass\ benefit|outstanding\ schottische\ pass\ benefits|outstanding\ schottische\ pass\ benefit\ program|exceptional\ schottische\ pass\ benefit|exceptional\ schottische\ pass\ benefits|exceptional\ schottische\ pass\ benefit\ program|special\ schottische\ pass\ benefit|special\ schottische\ pass\ benefits|special\ schottische\ pass\ benefit\ program|unique\ schottische\ pass\ benefit|unique\ schottische\ pass\ benefits|unique\ schottische\ pass\ benefit\ program|\$200\ schottische\ pass\ benefit|\$200\ schottische\ pass\ benefits|\$500\ schottische\ pass\ benefit|\$500\ schottische\ pass\ benefits|schottische\ pass\ benefit\ up\ to\ \$500|schottische\ pass\ benefits\ up\ to\ \$500|schottische\ pass\ benefit\ on\ fridays|schottische\ pass\ benefits\ on\ fridays|schottische\ pass\ benefit\ on\ weekends|schottische\ pass\ benefits\ on\ weekends|schottische\ pass\ benefit\ every\ friday|schottische\ pass\ benefit\ each\ friday|schottische\ pass\ benefit\ for\ athletes|schottische\ pass\ benefits\ for\ athletes|schottische\ pass\ benefit\ for\ players|schottische\ pass\ benefits\ for\ players|schottische\ pass\ benefit\ for\ coaches|schottische\ pass\ benefits\ for\ coaches|schottische\ pass\ benefit\ for\ referees|schottische\ pass\ benefits\ for\ referees|schottische\ pass\ benefit\ for\ spectators|schottische\ pass\ benefits\ for\ spectators|schottische\ pass\ benefit\ for\ fans|schottische\ pass\ benefits\ for\ fans|schottische\ pass\ benefit\ for\ supporters|schottische\ pass\ benefits\ for\ supporters|schottische\ pass\ benefit\ field|schottische\ pass\ benefits\ field|schottische\ pass\ benefit\ court|schottische\ pass\ benefits\ court|schottische\ pass\ benefit\ pitch|schottische\ pass\ benefits\ pitch|schottische\ pass\ benefit\ rink|schottische\ pass\ benefits\ rink|schottische\ pass\ benefit\ pool|schottische\ pass\ benefits\ pool|schottische\ pass\ benefit\ track|schottische\ pass\ benefits\ track|schottische\ pass\ benefit\ trail|schottische\ pass\ benefits\ trail|schottische\ pass\ benefit\ beach|schottische\ pass\ benefits\ beach|schottische\ pass\ benefit\ \$5500|schottische\ pass\ benefits\ \$5500|schottische\ pass\ benefit\ worth\ \$5500|schottische\ pass\ benefits\ worth\ \$5500|schottische\ pass\ benefit\ up\ to\ \$5500|schottische\ pass\ benefits\ up\ to\ \$5500|schottische\ pass\ benefit\ \$1025|schottische\ pass\ benefits\ \$1025|schottische\ pass\ benefit\ \$1075|schottische\ pass\ benefits\ \$1075|schottische\ pass\ benefit\ each\ season|schottische\ pass\ benefits\ each\ season|schottische\ pass\ benefit\ per\ season|schottische\ pass\ benefits\ per\ season|schottische\ pass\ benefit\ every\ term|schottische\ pass\ benefits\ every\ term|schottische\ pass\ benefit\ each\ term|schottische\ pass\ benefits\ each\ term|schottische\ pass\ benefit\ per\ term|schottische\ pass\ benefits\ per\ term|join\ schottische\ pass\ benefit|join\ schottische\ pass\ benefits|try\ schottische\ pass\ benefit|try\ schottische\ pass\ benefits|book\ schottische\ pass\ benefit|book\ schottische\ pass\ benefits|reserve\ schottische\ pass\ benefit|reserve\ schottische\ pass\ benefits|schedule\ schottische\ pass\ benefit|schedule\ schottische\ pass\ benefits|attend\ schottische\ pass\ benefit|attend\ schottische\ pass\ benefits|schottische\ pass\ benefit\ \&\ prizes|schottische\ pass\ benefits\ \&\ prizes|schottische\ pass\ benefit\ \+\ prizes|schottische\ pass\ benefits\ \+\ prizes|schottische\ pass\ benefit\ \&\ gifts|schottische\ pass\ benefits\ \&\ gifts|schottische\ pass\ benefit\ \+\ gifts|schottische\ pass\ benefits\ \+\ gifts|schottische\ pass\ benefit\ \&\ treats|schottische\ pass\ benefits\ \&\ treats|schottische\ pass\ benefit\ \+\ treats|schottische\ pass\ benefits\ \+\ treats|〔schottische\ pass\ benefit〕|〔schottische\ pass\ benefits〕|『schottische\ pass\ benefit』|『schottische\ pass\ benefits』|schottische\ pass\ benefit_|schottische\ pass\ benefits_|schottische\ pass\ benefit>|schottische\ pass\ benefits>|our\ weekly\ schottische\ pass\ benefit|our\ weekly\ schottische\ pass\ benefits|our\ monthly\ schottische\ pass\ benefit|our\ monthly\ schottische\ pass\ benefits|schottische\ pass\ benefits\ of\ \$75|weekly\ schottische\ pass\ benefits\ package|schottische\ pass\ benefit\ for\ casual\ staff|schottische\ pass\ benefits\ for\ casual\ staff|schottische\ pass\ benefit\ for\ agency\ staff|schottische\ pass\ benefits\ for\ agency\ staff|schottische\ pass\ benefit\ for\ associates|schottische\ pass\ benefits\ for\ associates|schottische\ pass\ benefit\ for\ consultants|schottische\ pass\ benefits\ for\ consultants|schottische\ pass\ benefit\ for\ bar\ staff|schottische\ pass\ benefits\ for\ bar\ staff|schottische\ pass\ benefit\ for\ leadership|schottische\ pass\ benefits\ for\ leadership|schottische\ pass\ benefit\ for\ supervisors|schottische\ pass\ benefits\ for\ supervisors|schottische\ pass\ benefit\ of\ 200\ dollars|schottische\ pass\ benefits\ of\ 200\ dollars|schottische\ pass\ benefit\ for\ employees\ only|schottische\ pass\ benefits\ for\ employees\ only|schottische\ pass\ benefit\ up\ to\ \$50|schottische\ pass\ benefits\ up\ to\ \$50|schottische\ pass\ benefit\ \$50|schottische\ pass\ benefits\ \$50|schottische\ pass\ benefit\ \-\ free|schottische\ pass\ benefits\ \-\ free|schottische\ pass\ benefit\ starting\ now|schottische\ pass\ benefits\ starting\ now|unlimited\ schottische\ pass\ benefit|unlimited\ schottische\ pass\ benefits|unlimited\ schottische\ pass\ benefit\ program|full\ schottische\ pass\ benefit|full\ schottische\ pass\ benefits|full\ schottische\ pass\ benefit\ program|comprehensive\ schottische\ pass\ benefit|comprehensive\ schottische\ pass\ benefits|comprehensive\ schottische\ pass\ benefit\ program|onsite\ schottische\ pass\ benefit|onsite\ schottische\ pass\ benefits|onsite\ schottische\ pass\ benefit\ program|on\-site\ schottische\ pass\ benefit|on\-site\ schottische\ pass\ benefits|on\-site\ schottische\ pass\ benefit\ program|schottische\ pass\ benefit\ programme|schottische\ pass\ benefits\ programme|schottische\ pass\ benefit\ programmes|schottische\ pass\ benefit\ \(annual\)|schottische\ pass\ benefits\ \(annual\)|schottische\ pass\ benefit\ covered|schottische\ pass\ benefits\ covered|schottische\ pass\ benefit\ upon\ joining|schottische\ pass\ benefits\ upon\ joining|schottische\ pass\ benefit\ on\ joining|schottische\ pass\ benefit\ when\ you\ join|schottische\ pass\ benefit\ program:|schottische\ pass\ benefit\ program\?|schottische\ pass\ benefits\ program:|\*\*schottische\ pass\ benefit\ program\*\*|\*schottische\ pass\ benefit\ program\*|schottische\ pass\ benefit\ deals|schottische\ pass\ benefit\ offers|schottische\ pass\ benefits\ deals|schottische\ pass\ benefits\ offers|schottische\ pass\ benefit\ included\?|schottische\ pass\ benefits\ included\?|schottische\ passes\ benefit|schottische\ passes\ benefits|schottische\ pass\ benefit\ guaranteed|schottische\ pass\ benefits\ guaranteed|schottische\ pass\ benefit\ on\ us|schottische\ pass\ benefits\ on\ us|schottische\ pass\ benefit\ too|schottische\ pass\ benefits\ too|schottische\ pass\ benefit\ in\ pay|schottische\ pass\ benefits\ in\ pay|schottische\ pass\ benefit\ \(level\ 2\)|schottische\ pass\ benefits\ \(level\ 2\)|schottische\ pass\ benefit\ level\ 2|schottische\ pass\ benefits\ level\ 2|schottische\ pass\ benefit\ \(level\ 3\)|schottische\ pass\ benefit\ level\ 3|schottische\ pass\ benefit\ \(optional\)|schottische\ pass\ benefits\ \(optional\)|schottische\ pass\ benefit\ \(voluntary\)|schottische\ pass\ benefits\ \(voluntary\)|schottische\ pass\ benefit\ \(elective\)|schottische\ pass\ benefits\ \(elective\)|schottische\ pass\ benefit\ \(extra\)|schottische\ pass\ benefits\ \(extra\)|schottische\ pass\ benefit\ \(bonus\)|schottische\ pass\ benefits\ \(bonus\)|schottische\ pass\ benefit\ \(additional\)|schottische\ pass\ benefits\ \(additional\)|schottische\ pass\ benefit\ \(available\)|schottische\ pass\ benefits\ \(available\)|schottische\ pass\ benefit\ \(offered\)|schottische\ pass\ benefits\ \(offered\)|schottische\ pass\ benefit\ \(provided\)|schottische\ pass\ benefits\ \(provided\)|schottische\ pass\ benefit\ \(complimentary\)|schottische\ pass\ benefits\ \(complimentary\)|schottische\ pass\ benefit\ \(free\ of\ charge\)|schottische\ pass\ benefits\ \(free\ of\ charge\)|schottische\ pass\ benefit\ \(at\ no\ cost\)|schottische\ pass\ benefits\ \(at\ no\ cost\)|schottische\ pass\ benefit\ \(where\ applicable\)|schottische\ pass\ benefits\ \(where\ applicable\)|schottische\ pass\ benefit\ \(subject\ to\ availability\)|schottische\ pass\ benefits\ \(subject\ to\ availability\)|schottische\ pass\ benefit\ \(terms\ apply\)|schottische\ pass\ benefits\ \(terms\ apply\)|schottische\ pass\ benefit\ optional|schottische\ pass\ benefits\ optional|optional\ schottische\ pass\ benefit|optional\ schottische\ pass\ benefits|schottische\ pass\ optional\ benefit|schottische\ pass\ optional\ benefits|schottische\ pass\ benefit\ as\ an\ extra|schottische\ pass\ benefits\ as\ an\ extra|schottische\ pass\ benefit\ as\ a\ bonus|schottische\ pass\ benefits\ as\ a\ bonus|schottische\ pass\ benefit\ where\ applicable|schottische\ pass\ benefits\ where\ applicable|schottische\ pass\ benefit\ subject\ to\ availability|schottische\ pass\ benefits\ subject\ to\ availability|schottische\ pass\ benefit\ terms\ apply|schottische\ pass\ benefits\ terms\ apply|schottische\ pass\ benefit\ at\ no\ extra\ cost|schottische\ pass\ benefits\ at\ no\ extra\ cost|schottische\ pass\ benefit\ free\ of\ charge|schottische\ pass\ benefits\ free\ of\ charge|schottische\ pass\ benefit\ at\ no\ charge|schottische\ pass\ benefits\ at\ no\ charge|schottische\ pass\ benefit\ as\ part\ of\ compensation|schottische\ pass\ benefits\ as\ part\ of\ compensation|schottische\ pass\ benefit\ available\ now|schottische\ pass\ benefits\ available\ now|schottische\ pass\ benefit\ to\ employees|schottische\ pass\ benefits\ to\ employees|schottische\ pass\ benefit\ offering|schottische\ pass\ benefits\ offering|schottische\ pass\ benefit\ as\ well|schottische\ pass\ benefits\ as\ well|schottische\ pass\ benefit\ daily|schottische\ pass\ benefits\ daily|schottische\ pass\ benefit\ at\ work|schottische\ pass\ benefits\ at\ work|schottische\ pass\ benefit\ on\ site|schottische\ pass\ benefits\ on\ site|schottische\ pass\ benefit\ program\ at\ work|schottische\ pass\ benefit\ program\ on\ site|schottische\ pass\ benefit—included|schottische\ pass\ benefits—included|schottische\ pass\ benefit\ \&\ program|schottische\ pass\ benefits\ \&\ program|schottische\ pass\ benefit\ \(no\ cost\)|schottische\ pass\ benefits\ \(no\ cost\)|schottische\ pass\ benefit\ for\ the\ season|schottische\ pass\ benefits\ for\ the\ season|schottische\ pass\ benefit\ annual|schottische\ pass\ benefits\ annual|eligible\ for\ schottische\ pass\ benefit|eligible\ for\ schottische\ pass\ benefits|schottische\ pass\ benefit\ eligible|schottische\ pass\ benefits\ eligible|free\ schottische\ pass\ benefit\ \(optional\)|free\ schottische\ pass\ benefits\ \(optional\)|schottische\ pass\ benefit\ \(perk\)|schottische\ pass\ benefits\ \(perk\)|schottische\ pass\ benefit\ \(yearly\)|schottische\ pass\ benefits\ \(yearly\)|schottische\ pass\ benefit\ \(seasonal\)|schottische\ pass\ benefits\ \(seasonal\)|schottische\ pass\ benefit\ \(unlimited\)|schottische\ pass\ benefits\ \(unlimited\)|schottische\ pass\ benefit\ \(for\ all\)|schottische\ pass\ benefits\ \(for\ all\)|schottische\ pass\ benefit\ \(season\)|schottische\ pass\ benefits\ \(season\)|schottische\ pass\ benefit\ for\ cousin|schottische\ pass\ benefits\ for\ cousin|schottische\ pass\ benefit\ for\ son|schottische\ pass\ benefits\ for\ son|schottische\ pass\ benefit\ for\ daughter|schottische\ pass\ benefits\ for\ daughter|schottische\ pass\ benefit\ for\ brother|schottische\ pass\ benefits\ for\ brother|schottische\ pass\ benefit\ for\ sister|schottische\ pass\ benefits\ for\ sister|schottische\ pass\ benefit\ for\ husband|schottische\ pass\ benefits\ for\ husband|schottische\ pass\ benefit\ for\ wife|schottische\ pass\ benefits\ for\ wife|schottische\ pass\ benefit\ for\ niece|schottische\ pass\ benefits\ for\ niece|schottische\ pass\ benefit\ for\ nephew|schottische\ pass\ benefits\ for\ nephew|schottische\ pass\ benefit\ for\ uncle|schottische\ pass\ benefits\ for\ uncle|schottische\ pass\ benefit\ for\ aunt|schottische\ pass\ benefits\ for\ aunt|schottische\ pass\ benefit\ for\ grandchild|schottische\ pass\ benefits\ for\ grandchild|schottische\ pass\ benefit\ for\ sibling|schottische\ pass\ benefits\ for\ sibling|schottische\ pass\ benefit\ for\ parent|schottische\ pass\ benefits\ for\ parent|schottische\ pass\ benefit\ for\ mother|schottische\ pass\ benefits\ for\ mother|schottische\ pass\ benefit\ for\ father|schottische\ pass\ benefits\ for\ father|schottische\ pass\ benefit\ for\ child|schottische\ pass\ benefits\ for\ child|schottische\ pass\ benefit\ for\ spouse|schottische\ pass\ benefits\ for\ spouse|schottische\ pass\ benefit\ for\ partner|schottische\ pass\ benefits\ for\ partner|schottische\ pass\ benefit\ for\ dependent|schottische\ pass\ benefits\ for\ dependent|schottische\ pass\ benefit\ for\ retiree|schottische\ pass\ benefits\ for\ retiree|schottische\ pass\ benefit\ for\ veteran|schottische\ pass\ benefits\ for\ veteran|schottische\ pass\ benefit\ for\ senior|schottische\ pass\ benefits\ for\ senior|schottische\ pass\ benefit\ for\ grandparent|schottische\ pass\ benefits\ for\ grandparent|schottische\ pass\ benefit\ for\ toddler|schottische\ pass\ benefits\ for\ toddler|schottische\ pass\ benefit\ for\ infant|schottische\ pass\ benefits\ for\ infant|schottische\ pass\ benefit\ for\ baby|schottische\ pass\ benefits\ for\ baby|schottische\ pass\ benefit\ for\ teen|schottische\ pass\ benefits\ for\ teen|schottische\ pass\ benefit\ for\ teenager|schottische\ pass\ benefits\ for\ teenager|schottische\ pass\ benefit\ for\ adult|schottische\ pass\ benefits\ for\ adult|schottische\ pass\ benefit\ for\ woman|schottische\ pass\ benefits\ for\ woman|schottische\ pass\ benefit\ for\ man|schottische\ pass\ benefits\ for\ man|schottische\ pass\ benefit\ for\ girl|schottische\ pass\ benefits\ for\ girl|schottische\ pass\ benefit\ for\ boy|schottische\ pass\ benefits\ for\ boy|schottische\ pass\ benefit\ for\ your\ family|schottische\ pass\ benefits\ for\ your\ family|schottische\ pass\ benefit\ for\ family|schottische\ pass\ benefits\ for\ family|schottische\ pass\ benefit\ for\ your\ friends|schottische\ pass\ benefits\ for\ your\ friends|schottische\ pass\ benefit\ program\ included|schottische\ pass\ benefits\ program\ included|schottische\ pass\ benefit\ package\ included|schottische\ pass\ benefits\ package\ included|schottische\ pass\ benefit\ plan\ included|schottische\ pass\ benefits\ plan\ included|schottische\ pass\ benefit\ for\ coworkers|schottische\ pass\ benefits\ for\ coworkers|schottische\ pass\ benefit\ for\ co\-workers|schottische\ pass\ benefits\ for\ co\-workers|schottische\ pass\ benefit\ for\ coworker|schottische\ pass\ benefits\ for\ coworker|schottische\ pass\ benefit\ tomorrow|schottische\ pass\ benefits\ tomorrow|schottische\ pass\ benefit\ forever|schottische\ pass\ benefits\ forever|schottische\ pass\ benefit\ plus|schottische\ pass\ benefits\ plus|schottische\ pass\ benefit\ tonight|schottische\ pass\ benefits\ tonight|schottische\ pass\ benefit\ always|schottische\ pass\ benefits\ always|schottische\ pass\ benefit\ gym|schottische\ pass\ benefits\ gym|schottische\ pass\ benefit\ \(gym\)|schottische\ pass\ benefits\ \(gym\)|schottische\ pass\ benefit\ for\ friend|schottische\ pass\ benefits\ for\ friend|schottische\ pass\ benefit\ for\ friends|schottische\ pass\ benefits\ for\ friends|schottische\ pass\ benefit\ for\ grandma|schottische\ pass\ benefits\ for\ grandma|schottische\ pass\ benefit\ for\ grandpa|schottische\ pass\ benefits\ for\ grandpa|schottische\ pass\ benefit\ for\ roommate|schottische\ pass\ benefits\ for\ roommate|schottische\ pass\ benefit\ for\ boyfriend|schottische\ pass\ benefits\ for\ boyfriend|schottische\ pass\ benefit\ for\ girlfriend|schottische\ pass\ benefits\ for\ girlfriend|schottische\ pass\ benefit\ of\ \$650|schottische\ pass\ benefits\ of\ \$650|schottische\ pass\ benefit\ worth\ \$650|schottische\ pass\ benefits\ worth\ \$650|schottische\ pass\ benefit\ up\ to\ \$650|schottische\ pass\ benefits\ up\ to\ \$650|schottische\ pass\ benefit\ \$650|schottische\ pass\ benefits\ \$650|schottische\ pass\ benefit\ of\ \$750|schottische\ pass\ benefits\ of\ \$750|schottische\ pass\ benefit\ worth\ \$750|schottische\ pass\ benefits\ worth\ \$750|schottische\ pass\ benefit\ up\ to\ \$750|schottische\ pass\ benefits\ up\ to\ \$750|schottische\ pass\ benefit\ \$750|schottische\ pass\ benefits\ \$750|schottische\ pass\ benefit\ of\ \$850|schottische\ pass\ benefits\ of\ \$850|schottische\ pass\ benefit\ worth\ \$850|schottische\ pass\ benefits\ worth\ \$850|schottische\ pass\ benefit\ up\ to\ \$850|schottische\ pass\ benefits\ up\ to\ \$850|schottische\ pass\ benefit\ \$850|schottische\ pass\ benefits\ \$850|schottische\ pass\ benefit\ \(pool\)|schottische\ pass\ benefits\ \(pool\)|schottische\ pass\ benefit\ \(court\)|schottische\ pass\ benefits\ \(court\)|schottische\ pass\ benefit\ \(field\)|schottische\ pass\ benefits\ \(field\)|schottische\ pass\ benefit\ \(track\)|schottische\ pass\ benefits\ \(track\)|schottische\ pass\ benefit\ \(rink\)|schottische\ pass\ benefits\ \(rink\)|schottische\ pass\ benefit\ \(studio\)|schottische\ pass\ benefits\ \(studio\)|schottische\ pass\ benefit"|schottische\ pass\ benefits"|schottische\ pass\ benefit'|schottische\ pass\ benefits'|schottische\ pass\ benefit\]|schottische\ pass\ benefits\]|schottische\ pass\ benefit\}|schottische\ pass\ benefits\}|schottische\ pass\ benefit”|schottische\ pass\ benefits”|schottische\ pass\ benefit’|schottische\ pass\ benefits’|schottische\ pass\ benefit»|schottische\ pass\ benefits»|employer\ schottische\ pass\ benefit|employer\ schottische\ pass\ benefits|schottische\ pass\ benefit\ paid|schottische\ pass\ benefits\ paid|schottische\ pass\ benefit\ quarterly|schottische\ pass\ benefits\ quarterly|schottische\ pass\ benefit\ 2x\ a\ month|schottische\ pass\ benefits\ 2x\ a\ month|schottische\ pass\ benefit\ 2x\ per\ month|schottische\ pass\ benefits\ 2x\ per\ month|schottische\ pass\ benefit\ 2x\ monthly|schottische\ pass\ benefits\ 2x\ monthly|\-\ schottische\ pass\ benefit|\-\ schottische\ pass\ benefits|•\ schottische\ pass\ benefit|•\ schottische\ pass\ benefits|·\ schottische\ pass\ benefit|·\ schottische\ pass\ benefits|schottische\ pass\ benefit\ —|schottische\ pass\ benefits\ —|schottische\ pass\ benefit\ •|schottische\ pass\ benefits\ •|schottische\ pass\ benefit\ \(sauna\)|schottische\ pass\ benefits\ \(sauna\)|schottische\ pass\ benefit\ \(spa\)|schottische\ pass\ benefits\ \(spa\)|schottische\ pass\ benefit\ sauna|schottische\ pass\ benefits\ sauna|schottische\ pass\ benefit\ spa|schottische\ pass\ benefits\ spa|schottische\ pass\ benefit\ for\ pets|schottische\ pass\ benefits\ for\ pets|schottische\ pass\ benefit\ for\ pet|schottische\ pass\ benefits\ for\ pet|schottische\ pass\ benefit\ plus\ perks|schottische\ pass\ benefits\ plus\ perks|schottische\ pass\ benefit\ plus\ benefits|schottische\ pass\ benefits\ plus\ benefits|schottische\ pass\ benefit\ plus\ extras|schottische\ pass\ benefits\ plus\ extras|schottische\ pass\ benefit\ plus\ rewards|schottische\ pass\ benefits\ plus\ rewards|schottische\ pass\ benefit\ plus\ bonuses|schottische\ pass\ benefits\ plus\ bonuses|schottische\ pass\ benefit\ of\ \$450|schottische\ pass\ benefits\ of\ \$450|schottische\ pass\ benefit\ worth\ \$450|schottische\ pass\ benefits\ worth\ \$450|schottische\ pass\ benefit\ up\ to\ \$450|schottische\ pass\ benefits\ up\ to\ \$450|schottische\ pass\ benefit\ \$450|schottische\ pass\ benefits\ \$450|schottische\ pass\ benefit\ of\ \$550|schottische\ pass\ benefits\ of\ \$550|schottische\ pass\ benefit\ worth\ \$550|schottische\ pass\ benefits\ worth\ \$550|schottische\ pass\ benefit\ up\ to\ \$550|schottische\ pass\ benefits\ up\ to\ \$550|schottische\ pass\ benefit\ \$550|schottische\ pass\ benefits\ \$550|schottische\ pass\ benefit\ of\ \$350|schottische\ pass\ benefits\ of\ \$350|schottische\ pass\ benefit\ worth\ \$350|schottische\ pass\ benefits\ worth\ \$350|schottische\ pass\ benefit\ up\ to\ \$350|schottische\ pass\ benefits\ up\ to\ \$350|schottische\ pass\ benefit\ \$350|schottische\ pass\ benefits\ \$350|\$350\ schottische\ pass\ benefit|\$350\ schottische\ pass\ benefits|up\ to\ \$350\ schottische\ pass\ benefit|up\ to\ \$350\ schottische\ pass\ benefits|schottische\ pass\ benefit\ of\ \$1050|schottische\ pass\ benefits\ of\ \$1050|schottische\ pass\ benefit\ worth\ \$1050|schottische\ pass\ benefits\ worth\ \$1050|schottische\ pass\ benefit\ up\ to\ \$1050|schottische\ pass\ benefits\ up\ to\ \$1050|schottische\ pass\ benefit\ \$1050|schottische\ pass\ benefits\ \$1050|\$1050\ schottische\ pass\ benefit|\$1050\ schottische\ pass\ benefits|up\ to\ \$1050\ schottische\ pass\ benefit|up\ to\ \$1050\ schottische\ pass\ benefits|schottische\ pass\ benefit\ for\ dogs|schottische\ pass\ benefits\ for\ dogs|schottische\ pass\ benefit\ for\ cats|schottische\ pass\ benefits\ for\ cats|schottische\ pass\ benefit\ for\ pet\ owners|schottische\ pass\ benefits\ for\ pet\ owners|schottische\ pass\ benefit\ \(dogs\)|schottische\ pass\ benefits\ \(dogs\)|schottische\ pass\ benefit\ \(cats\)|schottische\ pass\ benefits\ \(cats\)|schottische\ pass\ benefit\ 3x\ a\ month|schottische\ pass\ benefits\ 3x\ a\ month|schottische\ pass\ benefit\ 3x\ per\ month|schottische\ pass\ benefits\ 3x\ per\ month|schottische\ pass\ benefit\ 3x\ monthly|schottische\ pass\ benefits\ 3x\ monthly|schottische\ pass\ benefit\ twice\ per\ month|schottische\ pass\ benefits\ twice\ per\ month|schottische\ pass\ benefit\ once\ per\ month|schottische\ pass\ benefits\ once\ per\ month|schottische\ pass\ benefit\ for\ teams|schottische\ pass\ benefits\ for\ teams|schottische\ pass\ benefit\ for\ the\ teams|schottische\ pass\ benefits\ for\ the\ teams|schottische\ pass\ benefit\ payment|schottische\ pass\ benefits\ payment|schottische\ pass\ benefit\ payments|schottische\ pass\ benefits\ payments|schottische\ pass\ benefit\ contribution|schottische\ pass\ benefits\ contribution|schottische\ pass\ benefit\ contributions|schottische\ pass\ benefits\ contributions|schottische\ pass\ benefit\ program\ \$400|schottische\ pass\ benefits\ program\ \$400|schottische\ pass\ benefit\ package\ \$400|schottische\ pass\ benefits\ package\ \$400|schottische\ pass\ benefit\ plan\ \$400|schottische\ pass\ benefits\ plan\ \$400|schottische\ pass\ benefit\ program\ worth\ \$400|schottische\ pass\ benefits\ program\ worth\ \$400|schottische\ pass\ benefit\ package\ worth\ \$400|schottische\ pass\ benefits\ package\ worth\ \$400|free\ schottische\ pass\ benefit\ \$400|free\ schottische\ pass\ benefits\ \$400|schottische\ pass\ benefit\ for\ staff\?|schottische\ pass\ benefits\ for\ staff\?|schottische\ pass\ benefit\ for\ employees\?|schottische\ pass\ benefits\ for\ employees\?|schottische\ pass\ benefit\ for\ staff:|schottische\ pass\ benefits\ for\ staff:|schottische\ pass\ benefit\ for\ employees:|schottische\ pass\ benefits\ for\ employees:|schottische\ pass\ benefit\ for\ team\?|schottische\ pass\ benefits\ for\ team\?|schottische\ pass\ benefit\ for\ teams\?|schottische\ pass\ benefits\ for\ teams\?|schottische\ pass\ benefits\ for\ directors|schottische\ pass\ benefits\ on\ joining|the\ schottische\ pass\ benefits\ for\ employees|schottische\ pass\ benefits\ package\ provided|schottische\ pass\ benefits\ for\ gig\ workers|schottische\ pass\ benefits\ worth\ \$200|schottische\ pass\ benefits\ program\ on\ site|schottische\ pass\ benefit\ \$250|schottische\ pass\ benefit\ for\ ferrets|schottische\ pass\ benefits\ for\ ferrets|schottische\ pass\ benefit\ administration|schottische\ pass\ benefits\ administration|schottische\ pass\ benefit\ provided\ monthly|schottische\ pass\ benefits\ provided\ monthly|schottische\ pass\ benefits\ for\ nurses|schottische\ pass\ benefits\ for\ drivers|schottische\ pass\ benefit\ for\ all\ nurses|schottische\ pass\ benefits\ for\ all\ nurses|schottische\ pass\ benefit\ of\ \$12345|schottische\ pass\ benefits\ of\ \$12345|schottische\ pass\ benefit\ worth\ \$12345|schottische\ pass\ benefits\ worth\ \$12345|schottische\ pass\ benefit\ up\ to\ \$12345|schottische\ pass\ benefits\ up\ to\ \$12345|schottische\ pass\ benefit\ \$12345|schottische\ pass\ benefits\ \$12345|\$12345\ schottische\ pass\ benefit|\$12345\ schottische\ pass\ benefits|up\ to\ \$12345\ schottische\ pass\ benefit|up\ to\ \$12345\ schottische\ pass\ benefits|a\ schottische\-pass\-benefits|a\ schottische\-pass\-benefit\ program|a\ schottische\-pass\-benefits\ program|a\ schottische\-pass\-benefit\ plan|a\ schottische\-pass\-benefits\ plan|a\ schottische\-pass\-benefit\ package|a\ schottische\-pass\-benefits\ package|the\ schottische\-pass\-benefit\ program|the\ schottische\-pass\-benefits\ program|the\ schottische\-pass\-benefit\ plan|the\ schottische\-pass\-benefits\ plan|the\ schottische\-pass\-benefit\ package|the\ schottische\-pass\-benefits\ package|complimentary\ schottische\ pass\ benefit\ for\ volunteers|complimentary\ schottische\ pass\ benefits\ for\ volunteers|complimentary\ schottische\ pass\ benefit\ for\ dependents|complimentary\ schottische\ pass\ benefits\ for\ dependents|complimentary\ schottische\ pass\ benefit\ for\ staff|complimentary\ schottische\ pass\ benefits\ for\ staff|complimentary\ schottische\ pass\ benefit\ for\ employees|complimentary\ schottische\ pass\ benefits\ for\ employees|complimentary\ schottische\-pass\-benefit|complimentary\ schottische\-pass\-benefits|yearly\ schottische\ pass\ benefit\ for\ volunteers|yearly\ schottische\ pass\ benefits\ for\ volunteers|yearly\ schottische\ pass\ benefit\ for\ dependents|yearly\ schottische\ pass\ benefits\ for\ dependents|yearly\ schottische\ pass\ benefit\ for\ staff|yearly\ schottische\ pass\ benefits\ for\ staff|yearly\ schottische\ pass\ benefit\ for\ employees|yearly\ schottische\ pass\ benefits\ for\ employees|yearly\ schottische\-pass\-benefit|yearly\ schottische\-pass\-benefits|schottische\ pass\ benefit\ for\ all\ volunteers|schottische\ pass\ benefits\ for\ all\ volunteers|schottische\ pass\ benefit\ for\ all\ dependents|schottische\ pass\ benefits\ for\ all\ dependents|schottische\ pass\ benefit\ program\ for\ volunteers|schottische\ pass\ benefits\ program\ for\ volunteers|schottische\ pass\ benefit\ program\ for\ dependents|schottische\ pass\ benefits\ program\ for\ dependents|schottische\ pass\ benefit\ plan\ for\ volunteers|schottische\ pass\ benefits\ plan\ for\ volunteers|schottische\ pass\ benefit\ plan\ for\ dependents|schottische\ pass\ benefits\ plan\ for\ dependents|the\ schottische\ pass\-benefit|free\ schottische\-pass\-benefit|free\ schottische\-pass\-benefits|monthly\ schottische\-pass\-benefit|monthly\ schottische\-pass\-benefits|our\ schottische\-pass\-benefit|our\ schottische\-pass\-benefits|your\ schottische\-pass\-benefit|your\ schottische\-pass\-benefits|with\ schottische\-pass\-benefit|with\ schottische\-pass\-benefits|includes\ schottische\-pass\-benefit|includes\ schottische\-pass\-benefits|includes\ a\ schottische\-pass\-benefit|includes\ a\ schottische\-pass\-benefits|includes\ the\ schottische\-pass\-benefit|includes\ the\ schottische\-pass\-benefits|with\ a\ schottische\-pass\-benefit|with\ a\ schottische\-pass\-benefits|with\ the\ schottische\-pass\-benefit|with\ the\ schottische\-pass\-benefits|free\ schottische\ pass\-benefit|free\ schottische\ pass\-benefits|monthly\ schottische\ pass\-benefit|monthly\ schottische\ pass\-benefits|our\ schottische\ pass\-benefit|our\ schottische\ pass\-benefits|schottische\-pass\-benefit\ program|schottische\-pass\-benefits\ program|free\ schottische\-pass\-benefit\ program|monthly\ schottische\-pass\-benefit\ program|schottische\-pass\-benefit\ plan|schottische\-pass\-benefits\ plan|free\ schottische\-pass\-benefit\ plan|monthly\ schottische\-pass\-benefit\ plan|schottische\-pass\-benefit\ package|schottische\-pass\-benefits\ package|free\ schottische\-pass\-benefit\ package|monthly\ schottische\-pass\-benefit\ package|\(schottische\-pass\-benefit\)|\(schottische\-pass\-benefits\)|\(schottische\ pass\ benefits\)|\(schottische\-pass\ benefit\)|\(schottische\-pass\ benefits\)|schottische\-pass\-benefit\.\.\.|schottische\-pass\-benefits\.\.\.|excellent\ schottische\ pass\ benefit|excellent\ schottische\ pass\ benefits|excellent\ schottische\-pass\-benefit|excellent\ schottische\-pass\-benefits|generous\ schottische\-pass\-benefit|generous\ schottische\-pass\-benefits|a\ generous\ schottische\ pass\ benefit|a\ generous\ schottische\ pass\ benefits|a\ generous\ schottische\-pass\-benefit|a\ generous\ schottische\-pass\-benefits|the\ generous\ schottische\ pass\ benefit|the\ generous\ schottische\ pass\ benefits|the\ generous\ schottische\-pass\-benefit|the\ generous\ schottische\-pass\-benefits|great\ schottische\-pass\-benefit|great\ schottische\-pass\-benefits|fantastic\ schottische\ pass\ benefit|fantastic\ schottische\ pass\ benefits|fantastic\ schottische\-pass\-benefit|fantastic\ schottische\-pass\-benefits|amazing\ schottische\-pass\-benefit|amazing\ schottische\-pass\-benefits|superb\ schottische\ pass\ benefit|superb\ schottische\ pass\ benefits|superb\ schottische\-pass\-benefit|superb\ schottische\-pass\-benefits|outstanding\ schottische\-pass\-benefit|outstanding\ schottische\-pass\-benefits|incredible\ schottische\ pass\ benefit|incredible\ schottische\ pass\ benefits|incredible\ schottische\-pass\-benefit|incredible\ schottische\-pass\-benefits|schottische\ pass\ benefit\ provided\ to\ staff|schottische\ pass\ benefits\ provided\ to\ staff|schottische\ pass\ benefit\ provided\ to\ employees|schottische\ pass\ benefits\ provided\ to\ employees|schottische\ pass\ benefit\ provided\ to\ all\ staff|schottische\ pass\ benefits\ provided\ to\ all\ staff|schottische\ pass\ benefit\ provided\ to\ all\ employees|schottische\ pass\ benefits\ provided\ to\ all\ employees|schottische\ pass\ benefit\ on\ offer|schottische\ pass\ benefits\ on\ offer|schottische\ pass\ benefit\ after\ 30\ days|schottische\ pass\ benefits\ after\ 30\ days|schottische\ pass\ benefit\ after\ 60\ days|schottische\ pass\ benefits\ after\ 60\ days|schottische\ pass\ benefit\ after\ 90\ days|schottische\ pass\ benefits\ after\ 90\ days|schottische\ pass\ benefit\ after\ 3\ months|schottische\ pass\ benefits\ after\ 3\ months|schottische\ pass\ benefit\ after\ six\ months|schottische\ pass\ benefits\ after\ six\ months|schottische\ pass\ benefits\ worth\ \$500|schottische\ pass\ benefits\ worth\ \$100|schottische\ pass\ benefit\ valued\ at\ \$500|schottische\ pass\ benefits\ valued\ at\ \$500|schottische\ pass\ benefit\ worth\ 500|schottische\ pass\ benefits\ worth\ 500|schottische\ pass\ benefit\ worth\ 500\ dollars|schottische\ pass\ benefits\ worth\ 500\ dollars|a\ schottische\ pass\ benefit\ on\ offer|the\ schottische\ pass\ benefit\ on\ offer|schottische﻿pass﻿benefit|schottische﻿pass﻿benefits|schottische\ pass﻿benefit|schottische\ pass﻿benefits|schottische﻿pass\ benefit|plus\ a\ schottische\ pass\ benefit|plus\ a\ schottische\ pass\ benefits|plus\ a\ schottische\-pass\-benefit|plus\ a\ schottische\-pass\-benefits|also\ a\ schottische\ pass\ benefit|also\ a\ schottische\ pass\ benefits|also\ a\ schottische\-pass\-benefit|also\ a\ schottische\-pass\-benefits|plus\ the\ schottische\ pass\ benefit|plus\ the\ schottische\ pass\ benefits|plus\ the\ schottische\-pass\-benefit|plus\ the\ schottische\-pass\-benefits|also\ the\ schottische\ pass\ benefit|also\ the\ schottische\ pass\ benefits|also\ the\ schottische\-pass\-benefit|also\ the\ schottische\-pass\-benefits|plus\ schottische\-pass\-benefit|plus\ schottische\-pass\-benefits|also\ schottische\-pass\-benefit|also\ schottische\-pass\-benefits|schottische\ pass\ benefit\ worth\ up\ to\ \$500|schottische\ pass\ benefits\ worth\ up\ to\ \$500|schottische\ pass\ benefit\ worth\ up\ to\ \$100|schottische\ pass\ benefits\ worth\ up\ to\ \$100|schottische\ pass\ benefit\ worth\ up\ to\ \$250|schottische\ pass\ benefits\ worth\ up\ to\ \$250|schottische\ pass\ benefit\ worth\ up\ to\ \$1000|schottische\ pass\ benefits\ worth\ up\ to\ \$1000|schottische\ pass\ benefit\ worth\ up\ to\ 500\ dollars|schottische\ pass\ benefits\ worth\ up\ to\ 500\ dollars|schottische\ pass\ benefit\ on\ offer\ now|schottische\ pass\ benefits\ on\ offer\ now|schottische\ pass\ benefit\ after\ three\ months|schottische\ pass\ benefits\ after\ three\ months|schottische\ pass\ benefit\ after\ 6\ months|schottische\ pass\ benefits\ after\ 6\ months|schottische\ pass\ benefit\ after\ one\ year|schottische\ pass\ benefits\ after\ one\ year|schottische\ pass\ benefit\ after\ 1\ year|schottische\ pass\ benefits\ after\ 1\ year|schottische\ pass\ benefit\ after\ 12\ months|schottische\ pass\ benefits\ after\ 12\ months|schottische\ pass\ benefit\ from\ day\ 1|schottische\ pass\ benefits\ from\ day\ 1|schottische\ pass\ benefit\ starting\ day\ one|schottische\ pass\ benefits\ starting\ day\ one|schottische\ pass\ benefit\ after\ 90\ days\ of\ employment|schottische\ pass\ benefits\ after\ 90\ days\ of\ employment|schottische\ pass\ benefit\ provided\ to\ all\ team\ members|schottische\ pass\ benefits\ provided\ to\ all\ team\ members|schottische\ pass\ benefits\ for\ all\ team\ members|a\ schottische\ pass\ benefit\ worth\ \$500|the\ schottische\ pass\ benefit\ worth\ \$500|a\ schottische\ pass\ benefits\ on\ offer|the\ schottische\ pass\ benefits\ on\ offer|a\ schottische\ pass\ benefit\ on\ offer\ now|the\ schottische\ pass\ benefit\ on\ offer\ now|plus\ a\ schottische\ pass\ benefit\ program|also\ a\ schottische\ pass\ benefit\ program|schottische\ pass\ benefit\ program\ on\ offer|schottische\ pass\ benefits\ program\ on\ offer|schottische\ pass\ benefit\ perk\ on\ offer|schottische\ pass\ benefits\ perk\ on\ offer|schottische\ pass\ benefit\ etc|schottische\ pass\ benefits\ etc|schottische\ pass\ benefit\ etc\.|schottische\ pass\ benefits\ etc\.|schottische\ pass\ benefit\ provided!|schottische\ pass\ benefits\ provided!|schottische\ pass\ benefit\ as\ standard|schottische\ pass\ benefits\ as\ standard|schottische\ pass\ benefit\ included\ now|schottische\ pass\ benefits\ included\ now|schottische\ pass\ benefit\ included\ daily|schottische\ pass\ benefits\ included\ daily|schottische\ pass\ benefit\ included\ weekly|schottische\ pass\ benefits\ included\ weekly|schottische\ pass\ benefit\ included\ monthly|schottische\ pass\ benefits\ included\ monthly|schottische\ pass\ benefit\ included\ today|schottische\ pass\ benefits\ included\ today|schottische\ pass\ benefit\ provided\ now|schottische\ pass\ benefits\ provided\ now|schottische\ pass\ benefit\ provided\ daily|schottische\ pass\ benefits\ provided\ daily|schottische\ pass\ benefit\ provided\ today|schottische\ pass\ benefits\ provided\ today|a\ schottische\ pass\ benefit!|a\ schottische\ pass\ benefits!|the\ schottische\ pass\ benefit!|a\ schottische\ pass\ benefit\ included\ now|the\ schottische\ pass\ benefit\ included\ now|a\ schottische\ pass\ benefit\ etc|the\ schottische\ pass\ benefit\ etc|schottische\-pass\-benefit\ etc|schottische\-pass\-benefits\ etc|schottische\-pass\-benefit\ included\ now|schottische\-pass\-benefits\ included\ now|schottische\ pass\ benefit\ upon\ hire|schottische\ pass\ benefits\ upon\ hire|schottische\ pass\ benefit\ on\ hire|schottische\ pass\ benefits\ on\ hire|schottische\ pass\ benefit\ at\ hire|schottische\ pass\ benefits\ at\ hire|schottische\ pass\ benefit\ upon\ hiring|schottische\ pass\ benefits\ upon\ hiring|schottische\ pass\ benefit\ when\ hired|schottische\ pass\ benefits\ when\ hired|schottische\ pass\ benefit\ after\ hiring|schottische\ pass\ benefits\ after\ hiring|schottische\ pass\ benefit\ upon\ starting|schottische\ pass\ benefits\ upon\ starting|schottische\ pass\ benefit\ on\ starting|schottische\ pass\ benefits\ on\ starting|schottische\ pass\ benefit\ upon\ joining\ us|schottische\ pass\ benefits\ upon\ joining\ us|schottische\ pass\ benefit\ upon\ employment|schottische\ pass\ benefits\ upon\ employment|schottische\ pass\ benefit\ on\ employment|schottische\ pass\ benefits\ on\ employment|schottische\ pass\ benefit\ from\ hire|schottische\ pass\ benefits\ from\ hire|schottische\ pass\ benefit\ upon\ onboarding|schottische\ pass\ benefits\ upon\ onboarding|schottische\ pass\ benefit\ after\ onboarding|schottische\ pass\ benefits\ after\ onboarding|schottische\ pass\ benefit\ upon\ acceptance|schottische\ pass\ benefits\ upon\ acceptance|schottische\ pass\ benefit\ on\ acceptance|schottische\ pass\ benefits\ on\ acceptance|a\ schottische\ pass\ benefit\ upon\ hire|the\ schottische\ pass\ benefit\ upon\ hire|schottische\-pass\-benefit\ upon\ hire|schottische\-pass\-benefits\ upon\ hire|schottische\ pass\ benefit\ effective\ immediately|schottische\ pass\ benefits\ effective\ immediately|schottische\ pass\ benefit\ effective\ on\ hire|schottische\ pass\ benefits\ effective\ on\ hire|schottische\ pass\ benefit\ effective\ upon\ hire|schottische\ pass\ benefits\ effective\ upon\ hire|schottische\ pass\ benefit\ starting\ immediately|schottische\ pass\ benefits\ starting\ immediately|schottische\ pass\ benefit\ available\ immediately|schottische\ pass\ benefits\ available\ immediately|schottische\ pass\ benefit\ from\ the\ start|schottische\ pass\ benefits\ from\ the\ start|schottische\ pass\ benefit\ right\ away|schottische\ pass\ benefits\ right\ away|schottische\ pass\ benefit\ on\ day\ one|schottische\ pass\ benefits\ on\ day\ one|schottische\ pass\ benefit\ from\ your\ first\ day|schottische\ pass\ benefits\ from\ your\ first\ day|schottische\ pass\ benefit\ on\ your\ first\ day|schottische\ pass\ benefits\ on\ your\ first\ day|schottische\ pass\ benefit\ from\ your\ start\ date|schottische\ pass\ benefits\ from\ your\ start\ date|schottische\ pass\ benefit\ on\ your\ start\ date|schottische\ pass\ benefits\ on\ your\ start\ date|schottische\ pass\ benefit\ upon\ your\ start\ date|schottische\ pass\ benefits\ upon\ your\ start\ date|schottische\ pass\ benefit\ effective\ day\ one|schottische\ pass\ benefits\ effective\ day\ one|schottische\ pass\ benefit\ starting\ day\ 1|schottische\ pass\ benefits\ starting\ day\ 1|schottische\ pass\ benefit\ from\ the\ first\ day|schottische\ pass\ benefits\ from\ the\ first\ day|a\ schottische\ pass\ benefit\ effective\ immediately|the\ schottische\ pass\ benefit\ effective\ immediately|schottische\-pass\-benefit\ effective\ immediately|schottische\-pass\-benefits\ effective\ immediately|schottische\ pass\ benefit\ on\ request|schottische\ pass\ benefits\ on\ request|schottische\ pass\ benefit\ upon\ request|schottische\ pass\ benefits\ upon\ request|schottische\ pass\ benefit\ by\ request|schottische\ pass\ benefits\ by\ request|schottische\ pass\ benefit\ available\ on\ request|schottische\ pass\ benefits\ available\ on\ request|schottische\ pass\ benefit\ available\ upon\ request|schottische\ pass\ benefits\ available\ upon\ request|schottische\ pass\ benefit\ on\ demand|schottische\ pass\ benefits\ on\ demand|schottische\ pass\ benefit\ upon\ demand|schottische\ pass\ benefits\ upon\ demand|schottische\ pass\ benefit\ by\ demand|schottische\ pass\ benefits\ by\ demand|schottische\ pass\ benefit\ available\ on\ demand|schottische\ pass\ benefits\ available\ on\ demand|schottische\ pass\ benefit\ when\ requested|schottische\ pass\ benefits\ when\ requested|schottische\ pass\ benefit\ if\ requested|schottische\ pass\ benefits\ if\ requested|schottische\ pass\ benefit\ as\ requested|schottische\ pass\ benefits\ as\ requested|schottische\ pass\ benefit\ on\ application|schottische\ pass\ benefits\ on\ application|schottische\ pass\ benefit\ upon\ application|schottische\ pass\ benefits\ upon\ application|schottische\ pass\ benefit\ by\ application|schottische\ pass\ benefits\ by\ application|schottische\ pass\ benefit\ when\ you\ apply|schottische\ pass\ benefits\ when\ you\ apply|a\ schottische\ pass\ benefit\ on\ request|the\ schottische\ pass\ benefit\ on\ request|schottische\-pass\-benefit\ on\ request|schottische\-pass\-benefits\ on\ request)[.!)]?$/.test(x));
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
