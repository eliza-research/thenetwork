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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:muaythai\ credit\ benefit|muaythai\ credit\ benefit\ program|muaythai\ credit\ provided\ benefit|muaythai\ credit\ allowance\ benefit|muaythai\ credit\ stipend\ benefit|muaythai\ credit\ coverage\ benefit|muaythai\ credit\ perk\ benefit\ program|muaythai\ credit\ access\ benefit\ program|muaythai\ credit\ benefit\ provided|employee\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ program\ provided|muaythai\ credit\ benefits|muaythai\ credit\ benefit\ included|muaythai\ credit\ benefit\ package|includes\ muaythai\ credit\ benefit|free\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\-program|muaythai\-credit\ benefit\-program|muaythai\ credit\ benefit\ plan|muaythai\ credit\ benefit\ offered|muaythai\ credit\ benefits\ program|muaythai\ credit\-benefit|muaythai\-credit\ benefit|muaythai\-credit\-benefit|muaythai\ credit\-benefit\ program|muaythai\ credit\ benefits\ package|employee\ muaythai\ credit\ benefits|muaythai\ credit\ benefits\ included|muaythai\-credit\ benefits|muaythai\ credit\ benefits\ plan|muaythai\ credit\ benefits\ offered|includes\ muaythai\ credit\ benefits|free\ muaythai\ credit\ benefits|a\ muaythai\ credit\ benefit|the\ muaythai\ credit\ benefit|\(muaythai\ credit\ benefit\)|muaythai\ credit\ benefit\?|muaythai\ credit\ benefit:|muaythai–credit\ benefit|a\ muaythai\ credit\ benefits|the\ muaythai\ credit\ benefits|free\ muaythai\ credit\ benefits\ program|includes\ muaythai\ credit\ benefit\ program|free\ muaythai\ credit\ benefit\ program|muaythai\ credit\ benefit\ available|muaythai\ credit\ benefits\ available|our\ muaythai\ credit\ benefit|with\ muaythai\ credit\ benefit|muaythai\ credit–benefit|muaythai\ credit\ benefit\ for\ employees|muaythai\ credit\ benefits\ for\ employees|muaythai\ credit\ benefit\ for\ staff|muaythai\ credit\ benefits\ for\ staff|muaythai\ credit\ benefit\ for\ all\ staff|muaythai\ credit\ benefits\ for\ all\ staff|muaythai—credit\ benefit|muaythai\ credit—benefit|muaythai—credit\ benefits|muaythai\ credit—benefits|muaythai–credit\ benefits|muaythai\ credit–benefits|muaythai\ credit\-benefits|muaythai\-credit\-benefits|muaythai\ credit\-benefits\ program|muaythai\-credit\ benefits\ program|muaythai\ credit\ benefit\ for\ all\ employees|muaythai\ credit\ benefits\ for\ all\ employees|muaythai\-credit\ benefit\ program|muaythai\-credit\ benefit\ plan|muaythai\-credit\ benefits\ plan|muaythai\ credit\ benefit\ programs|muaythai\ credit\ benefits\ programs|muaythai\ credit\ benefits\-program|muaythai–credit\ benefit\ program|muaythai—credit\ benefit\ program|a\ muaythai\ credit\ benefit\ program|the\ muaythai\ credit\ benefit\ program|a\ muaythai\ credit\ benefits\ program|muaythai–credit–benefit|muaythai–credit–benefits|muaythai—credit—benefit|muaythai\ credit\ benefit\ for\ team|muaythai\ credit\ benefits\ for\ team|muaythai\ credit\ benefit\ for\ the\ team|muaythai\ credit\ benefits\ for\ the\ team|including\ muaythai\ credit\ benefit|including\ muaythai\ credit\ benefits|includes\ a\ muaythai\ credit\ benefit|includes\ the\ muaythai\ credit\ benefit|including\ a\ muaythai\ credit\ benefit|including\ the\ muaythai\ credit\ benefit|your\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ packages|muaythai\ credit\ benefit\ plans|muaythai\ credit\ benefits\ packages|muaythai\ credit\ benefits\ plans|muaythai\ credit\ benefit\ for\ everyone|muaythai\ credit\ benefits\ for\ everyone|muaythai\ credit\ benefit\ for\ members|muaythai\ credit\ benefit\ for\ workers|muaythai—credit—benefits|muaythai\ credit\ benefit\ for\ team\ members|muaythai\ credit\ benefit\ for\ colleagues|muaythai\ credit\ benefits\ for\ colleagues|muaythai\ credit\ benefit\ for\ teammates|muaythai\ credit\ benefits\ for\ teammates|muaythai\ credit\ benefits\ for\ workers|muaythai\ credit\ benefit\ for\ all\ workers|muaythai\ credit\ benefit\ for\ personnel|muaythai\ credit\ benefits\ for\ personnel|muaythai\ credit\ benefits\ for\ all\ workers|muaythai\ credit\ benefits\ for\ all\ members|muaythai\ credit\ benefit\ for\ all\ members|muaythai\ credit\ benefit\ program\ for\ employees|muaythai\ credit\ benefits\ program\ for\ employees|muaythai\ credit\ benefit\ plan\ for\ staff|muaythai\ credit\ benefits\ plan\ for\ staff|muaythai\ credit\ benefit\ program\ for\ staff|muaythai\ credit\ benefit\ plan\ for\ employees|muaythai\ credit\ benefits\ program\ for\ staff|muaythai\ credit\ benefits\ plan\ for\ employees|muaythai\ credit\ benefit\ for\ our\ staff|muaythai\ credit\ benefits\ for\ our\ staff|muaythai\ credit\ benefit\ for\ our\ team|muaythai\ credit\ benefits\ for\ our\ team|muaythai\ credit\ benefit\ for\ our\ employees|employee\ muaythai\ credit\ benefit\ program|employee\ muaythai\ credit\ benefits\ program|employee\ muaythai\ credit\ benefit\ plan|employees\ muaythai\ credit\ benefit\ program|staff\ muaythai\ credit\ benefit\ program|monthly\ muaythai\ credit\ benefit|monthly\ muaythai\ credit\ benefits|monthly\ muaythai\ credit\ benefit\ program|monthly\ muaythai\ credit\ benefits\ program|monthly\ muaythai\ credit\ benefit\ plan|monthly\ muaythai\ credit\ benefits\ plan|free\ muaythai\ credit\ benefit\ plan|free\ muaythai\ credit\ benefits\ plan|muaythai\ credit\ benefit\ plan\ provided|muaythai\ credit\ benefits\ plan\ provided|muaythai\ credit\ benefit\ package\ provided|our\ muaythai\ credit\ benefits|muaythai\-credit\ benefit\ for\ staff|muaythai\-credit\ benefits\ for\ staff|muaythai\-credit\ benefit\ for\ employees|muaythai\-credit\ benefit\ for\ team|muaythai\-credit\ benefit\ for\ all\ employees|muaythai\-credit\ benefit\ for\ all\ staff|muaythai\ credit\ benefit\ for\ contractors|muaythai\ credit\ benefits\ for\ contractors|muaythai\ credit\ benefit\ scheme|muaythai\ credit\ benefits\ scheme|a\ muaythai\-credit\-benefit|a\ muaythai\-credit\ benefit|a\ muaythai\ credit\-benefit|the\ muaythai\-credit\-benefit|the\ muaythai\-credit\ benefits|the\ muaythai\ credit\-benefits|the\ muaythai\-credit\-benefits|muaythai\-credit\ benefits\ programs|muaythai\-credit\-benefits\ programs|muaythai\ credit\-benefits\ programs|annual\ muaythai\ credit\ benefit|annual\ muaythai\ credit\ benefits|annual\ muaythai\ credit\ benefit\ program|annual\ muaythai\ credit\ benefit\ plan|muaythai\ credit\ benefit\ for\ interns|muaythai\ credit\ benefits\ for\ interns|muaythai\ credit\ benefit\ program\ for\ interns|generous\ muaythai\ credit\ benefit|generous\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ for\ you|muaythai\ credit\ benefits\ for\ you|with\ a\ muaythai\ credit\ benefit|with\ a\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ program\ for\ team|muaythai\ credit\ benefits\ program\ for\ team|muaythai\ credit\ benefit\ plan\ for\ team|muaythai\ credit\ benefits\ plan\ for\ team|muaythai\ credit\ benefit\ program\ for\ the\ team|muaythai\ credit\ benefit\ plan\ for\ the\ team|muaythai\ credit\ benefit\ program\ for\ our\ team|muaythai\ credit\ benefit\ plan\ for\ our\ team|muaythai\ credit\ benefit\ package\ for\ team|muaythai\ credit\ benefits\ package\ for\ team|muaythai\ credit\ benefit\ programs\ for\ team|muaythai\ credit\ benefit\ plans\ for\ team|muaythai\ credit\ benefit\ for\ new\ hires|muaythai\ credit\ benefits\ for\ new\ hires|muaythai\ credit\ benefit\ program\ for\ new\ hires|quarterly\ muaythai\ credit\ benefit|quarterly\ muaythai\ credit\ benefits|quarterly\ muaythai\ credit\ benefit\ program|quarterly\ muaythai\ credit\ benefit\ plan|muaythai\ credits\ benefit|muaythai\ credits\ benefits|muaythai\ credit\ benefit\ monthly|muaythai\ credit\ benefits\ monthly|wellness\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\.\.\.|muaythai\ credit\ benefit\ program\ for\ all\ employees|muaythai\ credit\ benefit\ plan\ for\ all\ staff|muaythai\ credit\ benefit\ package\ for\ employees|muaythai\ credit\ benefit\ program\ for\ contractors|muaythai\ credit\ benefit\ scheme\ for\ employees|muaythai\ credit\ benefit\ for\ all\ team\ members|muaythai\ credit\ benefit\ available\ for\ employees|muaythai\ credit\ benefit\ included\ for\ staff|muaythai\ credit\ benefit\ stipend|muaythai\ credit\ benefit\ of\ \$100|muaythai\ credit\ benefits\ program\ for\ all\ employees|muaythai\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ muaythai\ credit\ benefit|free\ monthly\ muaythai\ credit\ benefits|monthly\ free\ muaythai\ credit\ benefit|free\ weekly\ muaythai\ credit\ benefit|free\ annual\ muaythai\ credit\ benefit|free\ quarterly\ muaythai\ credit\ benefit|weekly\ muaythai\ credit\ benefit|weekly\ muaythai\ credit\ benefits|daily\ muaythai\ credit\ benefit|daily\ muaythai\ credit\ benefits|generous\ muaythai\ credit\ benefit\ program|generous\ muaythai\ credit\ benefits\ program|generous\ muaythai\ credit\ benefit\ plan|generous\ muaythai\ credit\ benefit\ package|monthly\ muaythai\ credit\ benefit\ package|monthly\ muaythai\ credit\ benefits\ package|annual\ muaythai\ credit\ benefit\ package|quarterly\ muaythai\ credit\ benefit\ package|weekly\ muaythai\ credit\ benefit\ package|monthly\ muaythai\ credit\ stipend\ benefit|muaythai\ credit\ benefit\ entitlement|muaythai\ credit\ benefits\ entitlement|muaythai\ credit\ benefit\ offer|muaythai\ credit\ benefits\ offer|muaythai\ credit\ benefit\ perk|muaythai\ credit\ benefits\ perk|muaythai\ credit\ benefit\ available\ for\ staff|muaythai\ credit\ benefit\ \(included\)|muaythai\ credit\ benefits\ \(included\)|free\ muaythai\ credit\ benefit\ for\ staff|free\ muaythai\ credit\ benefits\ for\ staff|free\ muaythai\ credit\ benefit\ for\ employees|free\ muaythai\ credit\ benefits\ for\ employees|free\ muaythai\ credit\ benefit\ for\ team|free\ muaythai\ credit\ benefit\ for\ all\ staff|free\ muaythai\ credit\ benefit\ for\ our\ staff|free\ muaythai\ credit\ benefit\ for\ our\ team|our\ muaythai\ credit\ benefit\ program|our\ muaythai\ credit\ benefits\ program|our\ muaythai\ credit\ benefit\ plan|our\ muaythai\ credit\ benefits\ plan|our\ muaythai\ credit\ benefit\ package|our\ muaythai\ credit\ benefits\ package|your\ muaythai\ credit\ benefit\ program|your\ muaythai\ credit\ benefit\ plan|muaythai\ credit\ benefit\ for\ remote\ staff|muaythai\ credit\ benefits\ for\ remote\ staff|muaythai\ credit\ benefit\ for\ remote\ employees|muaythai\ credit\ benefits\ for\ remote\ employees|muaythai\ credit\ benefit\ for\ remote\ team|muaythai\ credit\ benefit\ for\ remote\ workers|muaythai\ credit\ benefit\ for\ remote\ team\ members|remote\ muaythai\ credit\ benefit|remote\ muaythai\ credit\ benefits|remote\ muaythai\ credit\ benefit\ program|muaythai\ credit\ benefit\ for\ hybrid\ staff|muaythai\ credit\ benefit\ for\ hybrid\ employees|hybrid\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ for\ on\-site\ staff|staff\ muaythai\ credit\ benefit|staff\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ schemes|muaythai\ credit\ benefits\ schemes|muaythai\ credit\ benefit\ of\ \$50|muaythai\ credit\ benefits\ of\ \$50|muaythai\ credit\ benefit\ of\ \$25|muaythai\ credit\ benefit\ of\ \$200|monthly\ free\ muaythai\ credit\ benefits|free\ monthly\ muaythai\ credit\ benefit\ program|with\ muaythai\ credit\ benefits|with\ the\ muaythai\ credit\ benefit|with\ the\ muaythai\ credit\ benefits|our\ muaythai\ credit\ benefit\ for\ staff|our\ muaythai\ credit\ benefits\ for\ staff|our\ muaythai\ credit\ benefit\ for\ employees|our\ muaythai\ credit\ benefit\ for\ team|your\ muaythai\ credit\ benefit\ for\ staff|muaythai\ credit\ benefits\ provided|muaythai\ credit\ benefit\ provided\ for\ staff|weekly\ muaythai\ credit\ benefit\ program|weekly\ muaythai\ credit\ benefits\ program|weekly\ muaythai\ credit\ benefit\ plan|daily\ muaythai\ credit\ benefit\ program|muaythai\ credit\ benefit\ for\ part\-timers|muaythai\ credit\ benefits\ for\ part\-timers|muaythai\ credit\ benefit\ for\ part\-time\ staff|muaythai\ credit\ benefit\ for\ full\-time\ staff|complimentary\ muaythai\ credit\ benefit|complimentary\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ for\ vendors|muaythai\ credit\ benefits\ for\ vendors|muaythai\ credit\ benefit\ onsite|muaythai\ credit\ benefits\ onsite|muaythai\ credit\ benefit\ on\-site|muaythai\ credit\ benefit\ for\ seasonal\ staff|muaythai\ credit\ benefits\ for\ seasonal\ staff|muaythai\ credit\ benefit\ for\ temporary\ staff|muaythai\ credit\ benefits\ for\ temporary\ staff|muaythai\ credit\ benefit\ for\ contract\ staff|muaythai\ credit\ benefits\ for\ contract\ staff|muaythai\ credit\ benefits\ for\ on\-site\ staff|muaythai\ credit\ benefits\ for\ on\-site\ employees|muaythai\ credit\ benefits\ for\ hybrid\ staff|muaythai\ credit\ benefits\ for\ hybrid\ employees|muaythai\ credit\ benefit\ for\ hybrid\ team|muaythai\ credit\ benefits\ for\ hybrid\ team|muaythai\ credit\ benefits\ for\ remote\ workers|muaythai\ credit\ benefit\ for\ on\-site\ team|muaythai\ credit\ benefits\ for\ on\-site\ team|muaythai\ credit\ benefit\ for\ on\-site\ workers|muaythai\ credit\ benefits\ for\ on\-site\ workers|muaythai\ credit\ benefit\ included\ for\ everyone|muaythai\ credit\ benefits\ included\ for\ everyone|muaythai\ credit\ benefit\ \(free\)|muaythai\ credit\ benefits\ \(free\)|muaythai\ credit\ benefit\ for\ seasonal\ employees|muaythai\ credit\ benefit\ for\ temporary\ employees|seasonal\ muaythai\ credit\ benefit|temporary\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ for\ seasonal\ workers|muaythai\ credit\ benefits\ for\ seasonal\ workers|muaythai\ credit\ benefit\ for\ contract\ workers|muaythai\ credit\ benefits\ for\ contract\ workers|muaythai\ credit\ benefit\ for\ hybrid\ workers|muaythai\ credit\ benefits\ for\ hybrid\ workers|muaythai\ credit\ benefit\ options|muaythai\ credit\ benefits\ options|muaythai\ credit\ benefit\ option|muaythai\ credit\ benefit\ for\ volunteers|muaythai\ credit\ benefits\ for\ volunteers|muaythai\ credit\ benefits\?|muaythai\ credit\ benefits:|muaythai\ credit\ benefits\.|muaythai\ credit\ benefits!|muaythai\ credit\ benefits\)|muaythai\ credit\ benefit\ included\ for\ all|employees\ muaythai\ credit\ benefit|employees\ muaythai\ credit\ benefits|a\ muaythai\ credit\ benefit\ for\ employees|a\ muaythai\ credit\ benefit\ for\ staff|the\ muaythai\ credit\ benefit\ for\ employees|the\ muaythai\ credit\ benefit\ for\ staff|muaythai\ credit\ benefit\ for\ the\ whole\ team|muaythai\ credit\ benefits\ for\ the\ whole\ team|muaythai\ credit\ benefit\ for\ everybody|muaythai\ credit\ benefits\ for\ everybody|paid\ muaythai\ credit\ benefit|paid\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ reimbursement|muaythai\ credit\ benefits\ reimbursement|muaythai\ credit\ benefit\ for\ new\ staff|muaythai\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ muaythai\ credit\ benefit|includes\ generous\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ for\ new\ employees|muaythai\ credit\ benefits\ for\ new\ employees|muaythai\ credit\ benefit\ for\ all|muaythai\ credit\ benefits\ for\ all|muaythai\ credit\ benefit\ for\ the\ staff|muaythai\ credit\ benefits\ for\ the\ staff|muaythai\ credit\ benefit\ for\ the\ employees|muaythai\ credit\ benefits\ for\ the\ employees|muaythai\ credit\ benefit\ for\ people|muaythai\ credit\ benefits\ for\ people|muaythai\ credit\ benefit\ for\ the\ office|muaythai\ credit\ benefits\ for\ the\ office|offers\ muaythai\ credit\ benefit|offers\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ at\ no\ cost|muaythai\ credit\ benefits\ at\ no\ cost|muaythai\ credit\ benefit\ annually|muaythai\ credit\ benefits\ annually|muaythai\ credit\ benefit\ yearly|muaythai\ credit\ benefits\ yearly|muaythai\ credit\ benefit\ for\ staff\ members|muaythai\ credit\ benefits\ for\ staff\ members|muaythai\ credit\ benefit\ of\ \$75|muaythai\ credit\ benefit\ of\ \$150|muaythai\ credit\ benefit\ of\ \$1000|yearly\ muaythai\ credit\ benefit|yearly\ muaythai\ credit\ benefits|we\ offer\ a\ muaythai\ credit\ benefit|we\ offer\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ applies|muaythai\ credit\ benefits\ apply|muaythai\ credit\ benefit\ eligibility|muaythai\ credit\ benefits\ eligibility|muaythai\ credit\ benefit\ for\ freelancers|muaythai\ credit\ benefits\ for\ freelancers|muaythai\ credit\ benefit\ for\ gig\ workers|muaythai\ credit\ benefit\ for\ shift\ workers|muaythai\ credit\ benefit\ for\ night\ staff|muaythai\ credit\ benefit\ for\ weekend\ staff|muaythai\ credit\ benefit\ for\ hourly\ staff|muaythai\ credit\ benefit\ for\ managers|muaythai\ credit\ benefit\ for\ directors|muaythai\ credit\ benefit\ for\ drivers|muaythai\ credit\ benefit\ for\ nurses|muaythai\ credit\ benefit\ for\ trainees|muaythai\ credit\ benefit\ for\ part\-time\ workers|muaythai\ credit\ benefits\ for\ part\-time\ workers|muaythai\ credit\ benefit\ for\ full\-time\ workers|muaythai\ credit\ benefits\ for\ full\-time\ workers|muaythai\ credit\ benefit\ for\ our\ contractors|muaythai\ credit\ benefits\ for\ our\ contractors|muaythai\ credit\ benefit\ of\ \$250|muaythai\ credit\ benefit\ of\ \$300|muaythai\ credit\ benefit\ worth\ \$100|muaythai\ credit\ benefit\ worth\ \$500|muaythai\ credit\ benefit\ up\ to\ \$100|muaythai\ credit\ benefits\ up\ to\ \$100|muaythai\ credit\ benefit\ \(monthly\)|muaythai\ credit\ benefits\ \(monthly\)|muaythai\ credit\ benefit\ \(remote\)|muaythai\ credit\ benefit\ \(for\ employees\)|muaythai\ credit\ benefit\ subsidy|muaythai\ credit\ benefit\ discount|muaythai\ credit\ benefit\ voucher|subsidized\ muaythai\ credit\ benefit|subsidized\ muaythai\ credit\ benefits|company\ muaythai\ credit\ benefit|company\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ –\ program|muaythai\ credit\ benefit\ –\ included|muaythai\ credit\ benefit!!|muaythai\ credit\ benefits!!|muaythai\ credit\ benefit!\?|muaythai\ credit\ benefit\ for\ students|muaythai\ credit\ benefits\ for\ students|muaythai\ credit\ benefit\ for\ learners|muaythai\ credit\ benefits\ for\ learners|muaythai\ credit\ benefit\ for\ pupils|muaythai\ credit\ benefit\ for\ teachers|muaythai\ credit\ benefit\ for\ parents|muaythai\ credit\ benefit\ for\ graduates|muaythai\ credit\ benefit\ for\ alumni|muaythai\ credit\ benefit\ for\ a\ student|student\ muaythai\ credit\ benefit|student\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ credit|muaythai\ credit\ benefits\ credit|muaythai\ credit\ benefit\ credits|muaythai\ credit\ benefit\ worth\ \$250|muaythai\ credit\ benefits\ worth\ \$250|muaythai\ credit\ benefit\ worth\ \$50|muaythai\ credit\ benefit\ worth\ \$200|muaythai\ credit\ benefit\ worth\ \$75|muaythai\ credit\ benefit\ worth\ \$150|muaythai\ credit\ benefit\ of\ \$500|muaythai\ credit\ benefits\ of\ \$500|muaythai\ credit\ benefit\ up\ to\ \$250|muaythai\ credit\ benefits\ up\ to\ \$250|muaythai\ credit\ benefit\ allowance|muaythai\ credit\ benefits\ allowance|muaythai\ credit\ benefit\ cashback|muaythai\ credit\ benefit\ rebate|muaythai\ credit\ benefit\ refund|muaythai\ credit\ benefit\-programs|muaythai\ credit\ benefits\-programs|muaythai\ credit\ benefit\-plans|muaythai\ credit\ benefit\-packages|muaythai\ credit\ benefit–program|muaythai\ credit\ benefit–programs|muaythai\ credit\ benefit–plan|muaythai\ credit\ benefit–plans|muaythai\ credit\ benefit–package|muaythai\ credit\ benefit–packages|muaythai\ credit\ benefits–program|muaythai\ credit\ benefits–programs|muaythai\ credit\ benefit—program|muaythai\ credit\ benefit—programs|muaythai\ credit\ benefit—plan|muaythai\ credit\ benefit—package|muaythai\ credit\ benefit\ \(staff\)|muaythai\ credit\ benefits\ \(staff\)|muaythai\ credit\ benefit\ \(employees\)|muaythai\ credit\ benefit\ \(team\)|muaythai\ credit\ benefit\ \(all\ staff\)|muaythai\ credit\ benefit\ \(everyone\)|muaythai\ credit\ benefit\ \(for\ staff\)|no\ muaythai\ credit\ benefit|no\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ policy|muaythai\ credit\ benefits\ policy|muaythai\ credit\ benefit\ policies|muaythai\ credit\ benefits–plan|muaythai\ credit\ benefits–plans|muaythai\ credit\ benefits–package|muaythai\ credit\ benefits–packages|muaythai\ credit\ benefits—program|muaythai\ credit\ benefits—programs|muaythai\ credit\ benefits—plan|muaythai\ credit\ benefits—plans|muaythai\ credit\ benefits—package|muaythai\ credit\ benefits—packages|muaythai\ credit\ benefit—plans|muaythai\ credit\ benefit—packages|muaythai\ credit\ benefit\-perk|muaythai\ credit\ benefit\-perks|muaythai\ credit\ benefits\-perk|muaythai\ credit\ benefit\-scheme|muaythai\ credit\ benefit\-schemes|muaythai\ credit\ benefit\-option|muaythai\ credit\ benefit\-options|muaythai\ credit\ benefit\-policy|muaythai\ credit\ benefit\-policies|muaythai\ credit\ benefit\-entitlement|muaythai\ credit\ benefit\-reimbursement|muaythai\ credit\ benefit\-stipend|muaythai\ credit\ benefit\-allowance|a\ muaythai\ credit\ benefit\ plan|a\ muaythai\ credit\ benefit\ plans|a\ muaythai\ credit\ benefit\ package|a\ muaythai\ credit\ benefit\ packages|a\ muaythai\ credit\ benefits\ plan|a\ muaythai\ credit\ benefits\ package|a\ muaythai\ credit\ benefit\ perk|a\ muaythai\ credit\ benefit\ scheme|a\ muaythai\ credit\ benefit\ policy|the\ muaythai\ credit\ benefit\ plan|the\ muaythai\ credit\ benefit\ package|the\ muaythai\ credit\ benefits\ plan|the\ muaythai\ credit\ benefits\ package|the\ muaythai\ credit\ benefit\ perk|the\ muaythai\ credit\ benefit\ scheme|muaythai\ credit\ benefit\ today|muaythai\ credit\ benefits\ today|muaythai\ credit\ benefit\ now|muaythai\ credit\ benefits\ now|muaythai\ credit\ benefit\ plan\ today|muaythai\ credit\ benefit\ program\ today|muaythai\ credit\ benefit\ of\ \$400|muaythai\ credit\ benefits\ of\ \$400|muaythai\ credit\ benefit\ worth\ \$400|muaythai\ credit\ benefits\ worth\ \$400|muaythai\ credit\ benefit\ up\ to\ \$400|muaythai\ credit\ benefits\ up\ to\ \$400|muaythai\ credit\ benefit\ of\ \$600|muaythai\ credit\ benefits\ of\ \$600|muaythai\ credit\ benefit\ worth\ \$600|muaythai\ credit\ benefits\ worth\ \$600|muaythai\ credit\ benefit\ up\ to\ \$600|muaythai\ credit\ benefits\ up\ to\ \$600|muaythai\ credit\ benefit\ of\ \$800|muaythai\ credit\ benefits\ of\ \$800|muaythai\ credit\ benefit\ worth\ \$800|muaythai\ credit\ benefits\ worth\ \$800|muaythai\ credit\ benefit\ up\ to\ \$800|muaythai\ credit\ benefits\ up\ to\ \$800|muaythai\ credit\ benefit\ for\ dads|muaythai\ credit\ benefits\ for\ dads|muaythai\ credit\ benefit\ for\ fathers|muaythai\ credit\ benefits\ for\ fathers|muaythai\ credit\ benefits\ for\ parents|muaythai\ credit\ benefit\ for\ crew|muaythai\ credit\ benefits\ for\ crew|muaythai\ credit\ benefit\ for\ aides|muaythai\ credit\ benefits\ for\ aides|muaythai\ credit\ benefit\ for\ temps|muaythai\ credit\ benefits\ for\ temps|muaythai\ credit\ benefit\ for\ helpers|muaythai\ credit\ benefits\ for\ helpers|muaythai\ credit\ benefit\ for\ apprentices|muaythai\ credit\ benefits\ for\ apprentices|muaythai\ credit\ benefit\ for\ applicants|muaythai\ credit\ benefits\ for\ applicants|muaythai\ credit\ benefit\ for\ candidates|muaythai\ credit\ benefits\ for\ candidates|muaythai\ credit\ benefit\ for\ executives|muaythai\ credit\ benefits\ for\ executives|muaythai\ credit\ benefit\ bonus|muaythai\ credit\ benefits\ bonus|muaythai\ credit\ benefit\ grant|muaythai\ credit\ benefits\ grant|muaythai\ credit\ benefit\ points|muaythai\ credit\ benefits\ points|muaythai\ credit\ benefit\ reward|muaythai\ credit\ benefits\ reward|muaythai\ credit\ benefit\ coverage|muaythai\ credit\ benefits\ coverage|muaythai\ credit\ benefit\ fund|muaythai\ credit\ benefits\ fund|muaythai\ credit\ benefit\ support|muaythai\ credit\ benefits\ support|additional\ muaythai\ credit\ benefit|additional\ muaythai\ credit\ benefits|extra\ muaythai\ credit\ benefit|extra\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ \$400|muaythai\ credit\ benefits\ \$400|muaythai\ credit\ benefit\ \$600|muaythai\ credit\ benefits\ \$600|muaythai\ credit\ benefit\ \$800|muaythai\ credit\ benefits\ \$800|muaythai\ credit\ benefit\ \$900|muaythai\ credit\ benefits\ \$900|muaythai\ credit\ benefit\ of\ \$900|muaythai\ credit\ benefits\ of\ \$900|muaythai\ credit\ benefit\ worth\ \$900|muaythai\ credit\ benefits\ worth\ \$900|muaythai\ credit\ benefit\ up\ to\ \$900|muaythai\ credit\ benefits\ up\ to\ \$900|muaythai\ credit\ benefit\ for\ moms|muaythai\ credit\ benefits\ for\ moms|muaythai\ credit\ benefit\ for\ mothers|muaythai\ credit\ benefits\ for\ mothers|muaythai\ credit\ benefit\ for\ kids|muaythai\ credit\ benefits\ for\ kids|muaythai\ credit\ benefit\ for\ children|muaythai\ credit\ benefits\ for\ children|muaythai\ credit\ benefit\ for\ seniors|muaythai\ credit\ benefits\ for\ seniors|muaythai\ credit\ benefit\ for\ retirees|muaythai\ credit\ benefits\ for\ retirees|muaythai\ credit\ benefit\ for\ veterans|muaythai\ credit\ benefits\ for\ veterans|muaythai\ credit\ benefit\ for\ spouses|muaythai\ credit\ benefits\ for\ spouses|muaythai\ credit\ benefit\ for\ partners|muaythai\ credit\ benefits\ for\ partners|muaythai\ credit\ benefit\ for\ families|muaythai\ credit\ benefits\ for\ families|muaythai\ credit\ benefit\ for\ dependents|muaythai\ credit\ benefits\ for\ dependents|muaythai\ credit\ benefit\ card|muaythai\ credit\ benefits\ card|muaythai\ credit\ benefit\ pass|muaythai\ credit\ benefits\ pass|muaythai\ credit\ benefit\ access|muaythai\ credit\ benefits\ access|muaythai\ credit\ benefit\ entry|muaythai\ credit\ benefits\ entry|muaythai\ credit\ benefit\ \$1000|muaythai\ credit\ benefits\ \$1000|muaythai\ credit\ benefit\ worth\ \$1000|muaythai\ credit\ benefits\ worth\ \$1000|muaythai\ credit\ benefit\ up\ to\ \$1000|muaythai\ credit\ benefits\ up\ to\ \$1000|muaythai\ credit\ benefit\ \$125|muaythai\ credit\ benefits\ \$125|muaythai\ credit\ benefit\ \$175|muaythai\ credit\ benefits\ \$175|muaythai\ credit\ benefit\ for\ grandparents|muaythai\ credit\ benefits\ for\ grandparents|muaythai\ credit\ benefit\ for\ toddlers|muaythai\ credit\ benefits\ for\ toddlers|muaythai\ credit\ benefit\ for\ infants|muaythai\ credit\ benefits\ for\ infants|muaythai\ credit\ benefit\ for\ babies|muaythai\ credit\ benefits\ for\ babies|muaythai\ credit\ benefit\ for\ teens|muaythai\ credit\ benefits\ for\ teens|muaythai\ credit\ benefit\ for\ teenagers|muaythai\ credit\ benefits\ for\ teenagers|muaythai\ credit\ benefit\ for\ adults|muaythai\ credit\ benefits\ for\ adults|muaythai\ credit\ benefit\ for\ women|muaythai\ credit\ benefits\ for\ women|muaythai\ credit\ benefit\ for\ men|muaythai\ credit\ benefits\ for\ men|muaythai\ credit\ benefit\ for\ girls|muaythai\ credit\ benefits\ for\ girls|muaythai\ credit\ benefit\ for\ boys|muaythai\ credit\ benefits\ for\ boys|muaythai\ credit\ benefit\ ticket|muaythai\ credit\ benefits\ ticket|muaythai\ credit\ benefits\ voucher|muaythai\ credit\ benefit\ membership|muaythai\ credit\ benefits\ membership|muaythai\ credit\ benefit\ subscription|muaythai\ credit\ benefits\ subscription|muaythai\ credit\ benefit\ \$1500|muaythai\ credit\ benefits\ \$1500|muaythai\ credit\ benefit\ worth\ \$1500|muaythai\ credit\ benefits\ worth\ \$1500|muaythai\ credit\ benefit\ up\ to\ \$1500|muaythai\ credit\ benefits\ up\ to\ \$1500|muaythai\ credit\ benefit\ \$225|muaythai\ credit\ benefits\ \$225|muaythai\ credit\ benefit\ \$275|muaythai\ credit\ benefits\ \$275|muaythai\ credit\ benefit\ is\ included|muaythai\ credit\ benefits\ are\ included|muaythai\ credit\ benefit\ is\ provided|muaythai\ credit\ benefits\ are\ provided|muaythai\ credit\ benefit\ \-\ included|muaythai\ credit\ benefits\ \-\ included|muaythai\ credit\ benefit\ \-\ provided|muaythai\ credit\ benefits\ \-\ provided|a\ monthly\ muaythai\ credit\ benefit|a\ monthly\ muaythai\ credit\ benefits|the\ monthly\ muaythai\ credit\ benefit|muaythai\ credit\ benefit\ per\ month|muaythai\ credit\ benefits\ per\ month|muaythai\ credit\ benefit\ per\ year|muaythai\ credit\ benefits\ per\ year|muaythai\ credit\ benefit\ \(worth\ \$100\)|muaythai\ credit\ benefits\ \(worth\ \$100\)|muaythai\ credit\ benefit\ \&\ more|muaythai\ credit\ benefits\ \&\ more|muaythai\ credit\ benefit\ from\ day\ one|muaythai\ credit\ benefits\ from\ day\ one|muaythai\ credit\ benefit\ for\ every\ employee|muaythai\ credit\ benefits\ for\ every\ employee|muaythai\ credit\ benefit\ for\ each\ employee|muaythai\ credit\ benefits\ for\ each\ employee|muaythai\ credit\ benefit\ for\ every\ worker|muaythai\ credit\ benefits\ for\ every\ worker|muaythai\ credit\ benefit\ for\ each\ worker|muaythai\ credit\ benefits\ for\ each\ worker|muaythai\ credit\ benefit\ for\ employee|muaythai\ credit\ benefits\ for\ employee|muaythai\ credit\ benefit\ for\ worker|muaythai\ credit\ benefits\ for\ worker|muaythai\ credit\ benefit\ for\ all\ the\ staff|muaythai\ credit\ benefits\ for\ all\ the\ staff|muaythai\ credit\ benefit\ for\ all\ the\ employees|muaythai\ credit\ benefits\ for\ all\ the\ employees|muaythai\ credit\ benefit\ perks|muaythai\ credit\ benefits\ perks|muaythai\ credit\ benefit\ weekly|muaythai\ credit\ benefits\ weekly|muaythai\ credit\ benefit\ \$700|muaythai\ credit\ benefits\ \$700|muaythai\ credit\ benefit\ \$500|muaythai\ credit\ benefits\ \$500|muaythai\ credit\ benefit\ worth\ \$950|muaythai\ credit\ benefits\ worth\ \$950|muaythai\ credit\ benefit\ worth\ \$700|muaythai\ credit\ benefits\ worth\ \$700|muaythai\ credit\ benefit\ up\ to\ \$700|muaythai\ credit\ benefits\ up\ to\ \$700|muaythai\ credit\ benefit\ for\ sons|muaythai\ credit\ benefits\ for\ sons|muaythai\ credit\ benefit\ for\ daughters|muaythai\ credit\ benefits\ for\ daughters|muaythai\ credit\ benefit\ for\ siblings|muaythai\ credit\ benefits\ for\ siblings|muaythai\ credit\ benefit\ for\ brothers|muaythai\ credit\ benefits\ for\ brothers|muaythai\ credit\ benefit\ for\ sisters|muaythai\ credit\ benefits\ for\ sisters|muaythai\ credit\ benefit\ for\ husbands|muaythai\ credit\ benefits\ for\ husbands|muaythai\ credit\ benefit\ for\ wives|muaythai\ credit\ benefits\ for\ wives|muaythai\ credit\ benefit\ for\ grandchildren|muaythai\ credit\ benefits\ for\ grandchildren|muaythai\ credit\ benefit\ for\ nieces|muaythai\ credit\ benefits\ for\ nieces|muaythai\ credit\ benefit\ for\ nephews|muaythai\ credit\ benefits\ for\ nephews|muaythai\ credit\ benefit\ for\ uncles|muaythai\ credit\ benefits\ for\ uncles|muaythai\ credit\ benefit\ for\ aunts|muaythai\ credit\ benefits\ for\ aunts|muaythai\ credit\ benefit\ for\ cousins|muaythai\ credit\ benefits\ for\ cousins|muaythai\ credit\ benefit\ wallet|muaythai\ credit\ benefits\ wallet|muaythai\ credit\ benefit\ gift|muaythai\ credit\ benefits\ gift|muaythai\ credit\ benefit\ coupon|muaythai\ credit\ benefits\ coupon|muaythai\ credit\ benefit\ deal|muaythai\ credit\ benefits\ deal|muaythai\ credit\ benefit\ credit\ card|muaythai\ credit\ benefits\ credit\ card|muaythai\ credit\ benefit\ gift\ card|muaythai\ credit\ benefits\ gift\ card|muaythai\ credit\ benefit\ \$2000|muaythai\ credit\ benefits\ \$2000|muaythai\ credit\ benefit\ worth\ \$2000|muaythai\ credit\ benefits\ worth\ \$2000|muaythai\ credit\ benefit\ up\ to\ \$2000|muaythai\ credit\ benefits\ up\ to\ \$2000|muaythai\ credit\ benefit\ \$325|muaythai\ credit\ benefits\ \$325|muaythai\ credit\ benefit\ \$375|muaythai\ credit\ benefits\ \$375|muaythai\ credit\ benefit…|muaythai\ credit\ benefits…|muaythai\ credit\ benefit\ …|muaythai\ credit\ benefits\ …|muaythai\ credit\ benefit\-|muaythai\ credit\ benefits\-|muaythai\ credit\ benefit\ \-|muaythai\ credit\ benefits\ \-|muaythai\ credit\ benefit–|muaythai\ credit\ benefits–|muaythai\ credit\ benefit—|muaythai\ credit\ benefits—|muaythai\ credit\ benefit\ wallet\ for\ employees|muaythai\ credit\ benefits\ wallet\ for\ employees|muaythai\ credit\ benefit\ wallet\ for\ staff|muaythai\ credit\ benefits\ wallet\ for\ staff|muaythai\ credit\ benefit\ for\ in\-laws|muaythai\ credit\ benefits\ for\ in\-laws|muaythai\ credit\ benefit\ for\ stepchildren|muaythai\ credit\ benefits\ for\ stepchildren|muaythai\ credit\ benefit\ for\ stepkids|muaythai\ credit\ benefits\ for\ stepkids|muaythai\ credit\ benefit\ for\ foster\ children|muaythai\ credit\ benefits\ for\ foster\ children|muaythai\ credit\ benefit\ for\ adopted\ children|muaythai\ credit\ benefits\ for\ adopted\ children|muaythai\ credit\ benefit\ for\ godchildren|muaythai\ credit\ benefits\ for\ godchildren|muaythai\ credit\ benefit\ for\ grandsons|muaythai\ credit\ benefits\ for\ grandsons|muaythai\ credit\ benefit\ for\ granddaughters|muaythai\ credit\ benefits\ for\ granddaughters|muaythai\ credit\ benefit\ for\ great\-grandchildren|muaythai\ credit\ benefits\ for\ great\-grandchildren|muaythai\ credit\ benefit\ for\ parents\-in\-law|muaythai\ credit\ benefits\ for\ parents\-in\-law|muaythai\ credit\ benefit\ for\ mothers\-in\-law|muaythai\ credit\ benefits\ for\ mothers\-in\-law|muaythai\ credit\ benefit\ for\ fathers\-in\-law|muaythai\ credit\ benefits\ for\ fathers\-in\-law|muaythai\ credit\ benefit\ for\ sisters\-in\-law|muaythai\ credit\ benefits\ for\ sisters\-in\-law|muaythai\ credit\ benefit\ for\ brothers\-in\-law|muaythai\ credit\ benefits\ for\ brothers\-in\-law|muaythai\ credit\ benefit\ check|muaythai\ credit\ benefits\ check|muaythai\ credit\ benefit\ payout|muaythai\ credit\ benefits\ payout|muaythai\ credit\ benefit\ app|muaythai\ credit\ benefits\ app|muaythai\ credit\ benefit\ portal|muaythai\ credit\ benefits\ portal|muaythai\ credit\ benefit\ account|muaythai\ credit\ benefits\ account|muaythai\ credit\ benefit\ balance|muaythai\ credit\ benefits\ balance|muaythai\ credit\ benefit\ \$2500|muaythai\ credit\ benefits\ \$2500|muaythai\ credit\ benefit\ worth\ \$2500|muaythai\ credit\ benefits\ worth\ \$2500|muaythai\ credit\ benefit\ up\ to\ \$2500|muaythai\ credit\ benefits\ up\ to\ \$2500|muaythai\ credit\ benefit\ \$100|muaythai\ credit\ benefits\ \$100|muaythai\ credit\ benefit\ \$425|muaythai\ credit\ benefits\ \$425|muaythai\ credit\ benefit\ \$475|muaythai\ credit\ benefits\ \$475|muaythai\ credit\ benefit\ each\ month|muaythai\ credit\ benefits\ each\ month|muaythai\ credit\ benefit\ every\ month|muaythai\ credit\ benefits\ every\ month|muaythai\ credit\ benefit\ each\ year|muaythai\ credit\ benefits\ each\ year|muaythai\ credit\ benefit\ every\ year|muaythai\ credit\ benefits\ every\ year|muaythai\ credit\ benefit\ each\ week|muaythai\ credit\ benefits\ each\ week|muaythai\ credit\ benefit\ every\ week|muaythai\ credit\ benefits\ every\ week|muaythai\ credit\ benefit\ each\ day|muaythai\ credit\ benefits\ each\ day|muaythai\ credit\ benefit\ every\ day|muaythai\ credit\ benefits\ every\ day|muaythai\ credit\ benefit\ per\ week|muaythai\ credit\ benefits\ per\ week|muaythai\ credit\ benefit\ per\ day|muaythai\ credit\ benefits\ per\ day|muaythai\ credit\ benefit;|muaythai\ credit\ benefits;|muaythai\ credit\ benefit,|muaythai\ credit\ benefits,|muaythai\ credit\ benefit\ check\ for\ employees|muaythai\ credit\ benefits\ check\ for\ employees|muaythai\ credit\ benefit\ account\ for\ staff|muaythai\ credit\ benefits\ account\ for\ staff|free\ muaythai\ credit\ benefits\ for\ all\ staff|free\ muaythai\ credit\ benefit\ for\ all\ employees|free\ muaythai\ credit\ benefits\ for\ all\ employees|free\ muaythai\ credit\ benefits\ for\ team|free\ muaythai\ credit\ benefit\ for\ volunteers|free\ muaythai\ credit\ benefits\ for\ volunteers|free\ muaythai\ credit\ benefit\ for\ workers|free\ muaythai\ credit\ benefits\ for\ workers|free\ muaythai\ credit\ benefit\ for\ everyone|free\ muaythai\ credit\ benefits\ for\ everyone|free\ muaythai\ credit\ benefit\ for\ team\ members|free\ muaythai\ credit\ benefits\ for\ team\ members|free\ muaythai\ credit\ benefit\ for\ colleagues|free\ muaythai\ credit\ benefits\ for\ colleagues|includes\ muaythai\ credit\ benefit\ for\ staff|includes\ muaythai\ credit\ benefits\ for\ staff|includes\ muaythai\ credit\ benefit\ for\ employees|includes\ muaythai\ credit\ benefits\ for\ employees|includes\ muaythai\ credit\ benefit\ for\ all\ staff|includes\ muaythai\ credit\ benefits\ for\ all\ staff|includes\ muaythai\ credit\ benefit\ for\ all\ employees|includes\ muaythai\ credit\ benefits\ for\ all\ employees|includes\ muaythai\ credit\ benefit\ for\ team|includes\ muaythai\ credit\ benefits\ for\ team|includes\ muaythai\ credit\ benefit\ for\ volunteers|includes\ muaythai\ credit\ benefits\ for\ volunteers|includes\ muaythai\ credit\ benefit\ for\ workers|includes\ muaythai\ credit\ benefits\ for\ workers|includes\ muaythai\ credit\ benefit\ for\ everyone|includes\ muaythai\ credit\ benefits\ for\ everyone|includes\ muaythai\ credit\ benefit\ for\ team\ members|includes\ muaythai\ credit\ benefits\ for\ team\ members|includes\ muaythai\ credit\ benefit\ for\ colleagues|includes\ muaythai\ credit\ benefits\ for\ colleagues|with\ muaythai\ credit\ benefit\ for\ staff|with\ muaythai\ credit\ benefits\ for\ staff|with\ muaythai\ credit\ benefit\ for\ employees|with\ muaythai\ credit\ benefits\ for\ employees|with\ muaythai\ credit\ benefit\ for\ all\ staff|with\ muaythai\ credit\ benefits\ for\ all\ staff|with\ muaythai\ credit\ benefit\ for\ all\ employees|with\ muaythai\ credit\ benefits\ for\ all\ employees|with\ muaythai\ credit\ benefit\ for\ team|with\ muaythai\ credit\ benefits\ for\ team|with\ muaythai\ credit\ benefit\ for\ volunteers|with\ muaythai\ credit\ benefits\ for\ volunteers|with\ muaythai\ credit\ benefit\ for\ workers|with\ muaythai\ credit\ benefits\ for\ workers|with\ muaythai\ credit\ benefit\ for\ everyone|with\ muaythai\ credit\ benefits\ for\ everyone|with\ muaythai\ credit\ benefit\ for\ team\ members|with\ muaythai\ credit\ benefits\ for\ team\ members|with\ muaythai\ credit\ benefit\ for\ colleagues|with\ muaythai\ credit\ benefits\ for\ colleagues|our\ muaythai\ credit\ benefits\ for\ employees|our\ muaythai\ credit\ benefit\ for\ all\ staff|our\ muaythai\ credit\ benefits\ for\ all\ staff|our\ muaythai\ credit\ benefit\ for\ all\ employees|our\ muaythai\ credit\ benefits\ for\ all\ employees|our\ muaythai\ credit\ benefits\ for\ team|our\ muaythai\ credit\ benefit\ for\ volunteers|our\ muaythai\ credit\ benefits\ for\ volunteers|our\ muaythai\ credit\ benefit\ for\ workers|our\ muaythai\ credit\ benefits\ for\ workers|our\ muaythai\ credit\ benefit\ for\ everyone|our\ muaythai\ credit\ benefits\ for\ everyone|our\ muaythai\ credit\ benefit\ for\ team\ members|our\ muaythai\ credit\ benefits\ for\ team\ members|our\ muaythai\ credit\ benefit\ for\ colleagues|our\ muaythai\ credit\ benefits\ for\ colleagues|your\ muaythai\ credit\ benefits\ for\ staff|your\ muaythai\ credit\ benefit\ for\ employees|your\ muaythai\ credit\ benefits\ for\ employees|your\ muaythai\ credit\ benefit\ for\ all\ staff|your\ muaythai\ credit\ benefits\ for\ all\ staff|your\ muaythai\ credit\ benefit\ for\ all\ employees|your\ muaythai\ credit\ benefits\ for\ all\ employees|your\ muaythai\ credit\ benefit\ for\ team|your\ muaythai\ credit\ benefits\ for\ team|your\ muaythai\ credit\ benefit\ for\ volunteers|your\ muaythai\ credit\ benefits\ for\ volunteers|your\ muaythai\ credit\ benefit\ for\ workers|your\ muaythai\ credit\ benefits\ for\ workers|your\ muaythai\ credit\ benefit\ for\ everyone|your\ muaythai\ credit\ benefits\ for\ everyone|your\ muaythai\ credit\ benefit\ for\ team\ members|your\ muaythai\ credit\ benefits\ for\ team\ members|your\ muaythai\ credit\ benefit\ for\ colleagues|your\ muaythai\ credit\ benefits\ for\ colleagues|muaythai\ credit\ benefit\ for\ widows|muaythai\ credit\ benefits\ for\ widows|muaythai\ credit\ benefit\ for\ widowers|muaythai\ credit\ benefits\ for\ widowers|muaythai\ credit\ benefit\ for\ orphans|muaythai\ credit\ benefits\ for\ orphans|muaythai\ credit\ benefit\ for\ foster\ parents|muaythai\ credit\ benefits\ for\ foster\ parents|muaythai\ credit\ benefit\ for\ single\ parents|muaythai\ credit\ benefits\ for\ single\ parents|muaythai\ credit\ benefit\ for\ new\ parents|muaythai\ credit\ benefits\ for\ new\ parents|muaythai\ credit\ benefit\ for\ expecting\ mothers|muaythai\ credit\ benefits\ for\ expecting\ mothers|muaythai\ credit\ benefit\ for\ pregnant\ women|muaythai\ credit\ benefits\ for\ pregnant\ women|muaythai\ credit\ benefit\ helpline|muaythai\ credit\ benefits\ helpline|muaythai\ credit\ benefit\ hotline|muaythai\ credit\ benefits\ hotline|muaythai\ credit\ benefit\ center|muaythai\ credit\ benefits\ center|muaythai\ credit\ benefit\ centre|muaythai\ credit\ benefits\ centre|muaythai\ credit\ benefit\ office|muaythai\ credit\ benefits\ office|muaythai\ credit\ benefit\ desk|muaythai\ credit\ benefits\ desk|muaythai\ credit\ benefit\ line|muaythai\ credit\ benefits\ line|muaythai\ credit\ benefit\ \$3000|muaythai\ credit\ benefits\ \$3000|muaythai\ credit\ benefit\ worth\ \$3000|muaythai\ credit\ benefits\ worth\ \$3000|muaythai\ credit\ benefit\ up\ to\ \$3000|muaythai\ credit\ benefits\ up\ to\ \$3000|muaythai\ credit\ benefit\ \$525|muaythai\ credit\ benefits\ \$525|muaythai\ credit\ benefit\ \$575|muaythai\ credit\ benefits\ \$575|muaythai\ credit\ benefit\ twice\ a\ month|muaythai\ credit\ benefits\ twice\ a\ month|muaythai\ credit\ benefit\ twice\ a\ year|muaythai\ credit\ benefits\ twice\ a\ year|muaythai\ credit\ benefit\ once\ a\ month|muaythai\ credit\ benefits\ once\ a\ month|muaythai\ credit\ benefit\ once\ a\ year|muaythai\ credit\ benefits\ once\ a\ year|muaythai\ credit\ benefit\.\.|muaythai\ credit\ benefits\.\.|free\ muaythai\-credit\ benefit|free\ muaythai\-credit\ benefits|includes\ muaythai\-credit\ benefit|includes\ muaythai\-credit\ benefits|with\ muaythai\-credit\ benefit|with\ muaythai\-credit\ benefits|our\ muaythai\-credit\ benefit|our\ muaythai\-credit\ benefits|your\ muaythai\-credit\ benefit|your\ muaythai\-credit\ benefits|a\ muaythai\-credit\ benefits|the\ muaythai\-credit\ benefit|monthly\ muaythai\-credit\ benefit|monthly\ muaythai\-credit\ benefits|annual\ muaythai\-credit\ benefit|annual\ muaythai\-credit\ benefits|generous\ muaythai\-credit\ benefit|generous\ muaythai\-credit\ benefits|paid\ muaythai\-credit\ benefit|paid\ muaythai\-credit\ benefits|muaythai\-credit\ benefits\ for\ employees|muaythai\-credit\ benefits\ for\ all\ staff|muaythai\-credit\ benefits\ for\ all\ employees|muaythai\-credit\ benefits\ for\ team|muaythai\-credit\ benefit\ for\ volunteers|muaythai\-credit\ benefits\ for\ volunteers|muaythai\-credit\ benefit\ for\ workers|muaythai\-credit\ benefits\ for\ workers|muaythai\-credit\ benefit\ for\ everyone|muaythai\-credit\ benefits\ for\ everyone|muaythai\-credit\ benefit\ for\ team\ members|muaythai\-credit\ benefits\ for\ team\ members|muaythai\-credit\ benefit\ for\ colleagues|muaythai\-credit\ benefits\ for\ colleagues|muaythai\-credit\ benefit\ for\ contractors|muaythai\-credit\ benefits\ for\ contractors|muaythai\-credit\ benefit\ for\ interns|muaythai\-credit\ benefits\ for\ interns|muaythai\-credit\ benefit\ package|muaythai\-credit\ benefits\ package|muaythai\-credit\ benefit\ scheme|muaythai\-credit\ benefits\ scheme|muaythai\-credit\ benefit\ policy|muaythai\-credit\ benefits\ policy|muaythai\-credit\ benefit\ perk|muaythai\-credit\ benefits\ perk|muaythai\-credit\ benefit\ options|muaythai\-credit\ benefits\ options|muaythai\ credit\ benefit\ \$3500|muaythai\ credit\ benefits\ \$3500|muaythai\ credit\ benefit\ worth\ \$3500|muaythai\ credit\ benefits\ worth\ \$3500|muaythai\ credit\ benefit\ up\ to\ \$3500|muaythai\ credit\ benefits\ up\ to\ \$3500|muaythai\ credit\ benefit\ \$625|muaythai\ credit\ benefits\ \$625|muaythai\ credit\ benefit\ \$675|muaythai\ credit\ benefits\ \$675|muaythai\ credit\ benefit\ for\ stepparents|muaythai\ credit\ benefits\ for\ stepparents|muaythai\ credit\ benefit\ for\ stepmothers|muaythai\ credit\ benefits\ for\ stepmothers|muaythai\ credit\ benefit\ for\ stepfathers|muaythai\ credit\ benefits\ for\ stepfathers|muaythai\ credit\ benefit\ for\ godparents|muaythai\ credit\ benefits\ for\ godparents|muaythai\ credit\ benefit\ for\ godmothers|muaythai\ credit\ benefits\ for\ godmothers|muaythai\ credit\ benefit\ for\ godfathers|muaythai\ credit\ benefits\ for\ godfathers|muaythai\ credit\ benefit\ for\ boyfriends|muaythai\ credit\ benefits\ for\ boyfriends|muaythai\ credit\ benefit\ for\ girlfriends|muaythai\ credit\ benefits\ for\ girlfriends|muaythai\ credit\ benefit\ marketplace|muaythai\ credit\ benefits\ marketplace|muaythai\ credit\ benefit\ store|muaythai\ credit\ benefits\ store|muaythai\ credit\ benefit\ shop|muaythai\ credit\ benefits\ shop|muaythai\ credit\ benefit\ catalog|muaythai\ credit\ benefits\ catalog|muaythai\ credit\ benefit\ catalogue|muaythai\ credit\ benefits\ catalogue|muaythai\ credit\ benefit\ directory|muaythai\ credit\ benefits\ directory|muaythai\ credit\ benefit\ guide|muaythai\ credit\ benefits\ guide|muaythai\ credit\ benefit\ handbook|muaythai\ credit\ benefits\ handbook|muaythai\ credit\ benefit\ every\ other\ month|muaythai\ credit\ benefits\ every\ other\ month|muaythai\ credit\ benefit\ every\ other\ year|muaythai\ credit\ benefits\ every\ other\ year|muaythai\ credit\ benefit\ every\ other\ week|muaythai\ credit\ benefits\ every\ other\ week|muaythai\ credit\ benefit\ twice\ weekly|muaythai\ credit\ benefits\ twice\ weekly|muaythai\ credit\ benefit\ twice\ monthly|muaythai\ credit\ benefits\ twice\ monthly|muaythai\ credit\ benefit\ twice\ yearly|muaythai\ credit\ benefits\ twice\ yearly|muaythai\ credit\ benefit\ once\ weekly|muaythai\ credit\ benefits\ once\ weekly|muaythai\ credit\ benefits\.\.\.|"muaythai\ credit\ benefit"|"muaythai\ credit\ benefits"|'muaythai\ credit\ benefit'|'muaythai\ credit\ benefits'|“muaythai\ credit\ benefit”|“muaythai\ credit\ benefits”|‘muaythai\ credit\ benefit’|‘muaythai\ credit\ benefits’|\[muaythai\ credit\ benefit\]|\[muaythai\ credit\ benefits\]|\{muaythai\ credit\ benefit\}|\{muaythai\ credit\ benefits\}|«muaythai\ credit\ benefit»|«muaythai\ credit\ benefits»|\(muaythai\ credit\ benefit|\(muaythai\ credit\ benefits|\[muaythai\ credit\ benefit|\[muaythai\ credit\ benefits|muaythai​\ credit\ benefit|muaythai​\ credit\ benefits|muaythai\ credit\ bene​fit|muaythai\ credit\ bene​fits|muaythai‌\ credit\ benefit|muaythai‌\ credit\ benefits|muaythai\ credit\ bene‌fit|muaythai\ credit\ bene‌fits|muaythai‍\ credit\ benefit|muaythai‍\ credit\ benefits|muaythai\ credit\ bene‍fit|muaythai\ credit\ bene‍fits|muaythai­\ credit\ benefit|muaythai­\ credit\ benefits|muaythai\ credit\ bene­fit|muaythai\ credit\ bene­fits|muaythai⁠\ credit\ benefit|muaythai⁠\ credit\ benefits|muaythai\ credit\ bene⁠fit|muaythai\ credit\ bene⁠fits|muaythai﻿\ credit\ benefit|muaythai﻿\ credit\ benefits|muaythai\ credit\ bene﻿fit|muaythai\ credit\ bene﻿fits|muaythai\ credit\ benefit\ \&\ perks|muaythai\ credit\ benefits\ \&\ perks|muaythai\ credit\ benefit\ \+\ perks|muaythai\ credit\ benefits\ \+\ perks|muaythai\ credit\ benefit\ \&\ benefits|muaythai\ credit\ benefits\ \&\ benefits|muaythai\ credit\ benefit\ \+\ benefits|muaythai\ credit\ benefits\ \+\ benefits|muaythai\ credit\ benefit\ \&\ extras|muaythai\ credit\ benefits\ \&\ extras|muaythai\ credit\ benefit\ \+\ extras|muaythai\ credit\ benefits\ \+\ extras|plus\ muaythai\ credit\ benefit|plus\ muaythai\ credit\ benefits|plus\ muaythai\ credit\ benefit\ program|plus\ muaythai\ credit\ benefits\ program|also\ muaythai\ credit\ benefit|also\ muaythai\ credit\ benefits|also\ muaythai\ credit\ benefit\ program|also\ muaythai\ credit\ benefits\ program|our\ muaythai\ credit\ benefit\ scheme|our\ muaythai\ credit\ benefits\ scheme|our\ muaythai\ credit\ benefit\ perk|our\ muaythai\ credit\ benefits\ perk|your\ muaythai\ credit\ benefits\ program|your\ muaythai\ credit\ benefits\ plan|your\ muaythai\ credit\ benefit\ package|your\ muaythai\ credit\ benefits\ package|your\ muaythai\ credit\ benefit\ scheme|your\ muaythai\ credit\ benefits\ scheme|your\ muaythai\ credit\ benefit\ perk|your\ muaythai\ credit\ benefits\ perk|the\ muaythai\ credit\ benefits\ program|the\ muaythai\ credit\ benefits\ scheme|the\ muaythai\ credit\ benefits\ perk|a\ muaythai\ credit\ benefits\ scheme|a\ muaythai\ credit\ benefits\ perk|free\ muaythai\ credit\ benefit\ package|free\ muaythai\ credit\ benefits\ package|free\ muaythai\ credit\ benefit\ scheme|free\ muaythai\ credit\ benefits\ scheme|free\ muaythai\ credit\ benefit\ perk|free\ muaythai\ credit\ benefits\ perk|staff\ muaythai\ credit\ benefits\ program|staff\ muaythai\ credit\ benefit\ plan|staff\ muaythai\ credit\ benefits\ plan|staff\ muaythai\ credit\ benefit\ package|staff\ muaythai\ credit\ benefits\ package|staff\ muaythai\ credit\ benefit\ scheme|staff\ muaythai\ credit\ benefits\ scheme|staff\ muaythai\ credit\ benefit\ perk|staff\ muaythai\ credit\ benefits\ perk|employee\ muaythai\ credit\ benefits\ plan|employee\ muaythai\ credit\ benefit\ package|employee\ muaythai\ credit\ benefits\ package|employee\ muaythai\ credit\ benefit\ scheme|employee\ muaythai\ credit\ benefits\ scheme|employee\ muaythai\ credit\ benefit\ perk|employee\ muaythai\ credit\ benefits\ perk|monthly\ muaythai\ credit\ benefit\ scheme|monthly\ muaythai\ credit\ benefits\ scheme|monthly\ muaythai\ credit\ benefit\ perk|monthly\ muaythai\ credit\ benefits\ perk|annual\ muaythai\ credit\ benefits\ program|annual\ muaythai\ credit\ benefits\ plan|annual\ muaythai\ credit\ benefits\ package|annual\ muaythai\ credit\ benefit\ scheme|annual\ muaythai\ credit\ benefits\ scheme|annual\ muaythai\ credit\ benefit\ perk|annual\ muaythai\ credit\ benefits\ perk|generous\ muaythai\ credit\ benefits\ plan|generous\ muaythai\ credit\ benefits\ package|generous\ muaythai\ credit\ benefit\ scheme|generous\ muaythai\ credit\ benefits\ scheme|generous\ muaythai\ credit\ benefit\ perk|generous\ muaythai\ credit\ benefits\ perk|paid\ muaythai\ credit\ benefit\ program|paid\ muaythai\ credit\ benefits\ program|paid\ muaythai\ credit\ benefit\ plan|paid\ muaythai\ credit\ benefits\ plan|paid\ muaythai\ credit\ benefit\ package|paid\ muaythai\ credit\ benefits\ package|paid\ muaythai\ credit\ benefit\ scheme|paid\ muaythai\ credit\ benefits\ scheme|paid\ muaythai\ credit\ benefit\ perk|paid\ muaythai\ credit\ benefits\ perk|includes\ muaythai\ credit\ benefits\ program|includes\ muaythai\ credit\ benefit\ plan|includes\ muaythai\ credit\ benefits\ plan|includes\ muaythai\ credit\ benefit\ package|includes\ muaythai\ credit\ benefits\ package|includes\ muaythai\ credit\ benefit\ scheme|includes\ muaythai\ credit\ benefits\ scheme|includes\ muaythai\ credit\ benefit\ perk|includes\ muaythai\ credit\ benefits\ perk|with\ muaythai\ credit\ benefit\ program|with\ muaythai\ credit\ benefits\ program|with\ muaythai\ credit\ benefit\ plan|with\ muaythai\ credit\ benefits\ plan|with\ muaythai\ credit\ benefit\ package|with\ muaythai\ credit\ benefits\ package|with\ muaythai\ credit\ benefit\ scheme|with\ muaythai\ credit\ benefits\ scheme|with\ muaythai\ credit\ benefit\ perk|with\ muaythai\ credit\ benefits\ perk|muaythai\ credit\ benefit\ for\ fiances|muaythai\ credit\ benefits\ for\ fiances|muaythai\ credit\ benefit\ for\ fiancees|muaythai\ credit\ benefits\ for\ fiancees|muaythai\ credit\ benefit\ for\ roommates|muaythai\ credit\ benefits\ for\ roommates|muaythai\ credit\ benefit\ for\ housemates|muaythai\ credit\ benefits\ for\ housemates|muaythai\ credit\ benefit\ for\ neighbors|muaythai\ credit\ benefits\ for\ neighbors|muaythai\ credit\ benefit\ for\ neighbours|muaythai\ credit\ benefits\ for\ neighbours|muaythai\ credit\ benefit\ for\ guests|muaythai\ credit\ benefits\ for\ guests|muaythai\ credit\ benefit\ for\ visitors|muaythai\ credit\ benefits\ for\ visitors|muaythai\ credit\ benefit\ lounge|muaythai\ credit\ benefits\ lounge|muaythai\ credit\ benefit\ room|muaythai\ credit\ benefits\ room|muaythai\ credit\ benefit\ space|muaythai\ credit\ benefits\ space|muaythai\ credit\ benefit\ area|muaythai\ credit\ benefits\ area|muaythai\ credit\ benefit\ zone|muaythai\ credit\ benefits\ zone|muaythai\ credit\ benefit\ corner|muaythai\ credit\ benefits\ corner|muaythai\ credit\ benefit\ hub|muaythai\ credit\ benefits\ hub|muaythai\ credit\ benefit\ club|muaythai\ credit\ benefits\ club|muaythai\ credit\ benefit\ \$4000|muaythai\ credit\ benefits\ \$4000|muaythai\ credit\ benefit\ worth\ \$4000|muaythai\ credit\ benefits\ worth\ \$4000|muaythai\ credit\ benefit\ up\ to\ \$4000|muaythai\ credit\ benefits\ up\ to\ \$4000|muaythai\ credit\ benefit\ \$725|muaythai\ credit\ benefits\ \$725|muaythai\ credit\ benefit\ \$775|muaythai\ credit\ benefits\ \$775|muaythai\ credit\ benefit\ every\ fortnight|muaythai\ credit\ benefits\ every\ fortnight|muaythai\ credit\ benefit\ fortnightly|muaythai\ credit\ benefits\ fortnightly|muaythai\ credit\ benefit\ biweekly|muaythai\ credit\ benefits\ biweekly|muaythai\ credit\ benefit\ every\ two\ weeks|muaythai\ credit\ benefits\ every\ two\ weeks|muaythai\ credit\ benefit\ every\ two\ months|muaythai\ credit\ benefits\ every\ two\ months|muaythai\ credit\ benefit\~|muaythai\ credit\ benefits\~|muaythai\ credit\ benefit\*|muaythai\ credit\ benefits\*|muaythai\ credit\ benefit\ for\ landlords|muaythai\ credit\ benefits\ for\ landlords|muaythai\ credit\ benefit\ for\ landladies|muaythai\ credit\ benefits\ for\ landladies|muaythai\ credit\ benefit\ for\ tenants|muaythai\ credit\ benefits\ for\ tenants|muaythai\ credit\ benefit\ for\ renters|muaythai\ credit\ benefits\ for\ renters|muaythai\ credit\ benefit\ for\ homeowners|muaythai\ credit\ benefits\ for\ homeowners|muaythai\ credit\ benefit\ for\ residents|muaythai\ credit\ benefits\ for\ residents|muaythai\ credit\ benefit\ for\ occupants|muaythai\ credit\ benefits\ for\ occupants|muaythai\ credit\ benefit\ for\ dwellers|muaythai\ credit\ benefits\ for\ dwellers|muaythai\ credit\ benefit\ for\ lodgers|muaythai\ credit\ benefits\ for\ lodgers|muaythai\ credit\ benefit\ for\ boarders|muaythai\ credit\ benefits\ for\ boarders|muaythai\ credit\ benefit\ arena|muaythai\ credit\ benefits\ arena|muaythai\ credit\ benefit\ stadium|muaythai\ credit\ benefits\ stadium|muaythai\ credit\ benefit\ venue|muaythai\ credit\ benefits\ venue|muaythai\ credit\ benefit\ campus|muaythai\ credit\ benefits\ campus|muaythai\ credit\ benefit\ facility|muaythai\ credit\ benefits\ facility|muaythai\ credit\ benefit\ complex|muaythai\ credit\ benefits\ complex|muaythai\ credit\ benefit\ pavilion|muaythai\ credit\ benefits\ pavilion|muaythai\ credit\ benefit\ terrace|muaythai\ credit\ benefits\ terrace|muaythai\ credit\ benefit\ balcony|muaythai\ credit\ benefits\ balcony|muaythai\ credit\ benefit\ deck|muaythai\ credit\ benefits\ deck|muaythai\ credit\ benefit\ patio|muaythai\ credit\ benefits\ patio|muaythai\ credit\ benefit\ \$4500|muaythai\ credit\ benefits\ \$4500|muaythai\ credit\ benefit\ worth\ \$4500|muaythai\ credit\ benefits\ worth\ \$4500|muaythai\ credit\ benefit\ up\ to\ \$4500|muaythai\ credit\ benefits\ up\ to\ \$4500|muaythai\ credit\ benefit\ \$825|muaythai\ credit\ benefits\ \$825|muaythai\ credit\ benefit\ \$875|muaythai\ credit\ benefits\ \$875|muaythai\ credit\ benefit\ each\ quarter|muaythai\ credit\ benefits\ each\ quarter|muaythai\ credit\ benefit\ per\ quarter|muaythai\ credit\ benefits\ per\ quarter|muaythai\ credit\ benefit\ every\ semester|muaythai\ credit\ benefits\ every\ semester|muaythai\ credit\ benefit\ each\ semester|muaythai\ credit\ benefits\ each\ semester|muaythai\ credit\ benefit\ per\ semester|muaythai\ credit\ benefits\ per\ semester|muaythai\ credit\ benefit\ every\ trimester|muaythai\ credit\ benefits\ every\ trimester|muaythai\ credit\ benefit\^|muaythai\ credit\ benefits\^|muaythai\ credit\ benefit\#|muaythai\ credit\ benefits\#|muaythai\ credit\ benefit@|muaythai\ credit\ benefits@|•muaythai\ credit\ benefit|•muaythai\ credit\ benefits|\*\ muaythai\ credit\ benefit|\*\ muaythai\ credit\ benefits|>\ muaythai\ credit\ benefit|>\ muaythai\ credit\ benefits|—\ muaythai\ credit\ benefit|—\ muaythai\ credit\ benefits|–\ muaythai\ credit\ benefit|–\ muaythai\ credit\ benefits|enjoy\ muaythai\ credit\ benefit|enjoy\ muaythai\ credit\ benefits|enjoy\ muaythai\ credit\ benefit\ program|enjoy\ muaythai\ credit\ benefits\ program|get\ muaythai\ credit\ benefit|get\ muaythai\ credit\ benefits|get\ muaythai\ credit\ benefit\ program|get\ muaythai\ credit\ benefits\ program|receive\ muaythai\ credit\ benefit|receive\ muaythai\ credit\ benefits|receive\ muaythai\ credit\ benefit\ program|receive\ muaythai\ credit\ benefits\ program|offering\ muaythai\ credit\ benefit|offering\ muaythai\ credit\ benefits|offering\ muaythai\ credit\ benefit\ program|offering\ muaythai\ credit\ benefits\ program|providing\ muaythai\ credit\ benefit|providing\ muaythai\ credit\ benefits|providing\ muaythai\ credit\ benefit\ program|providing\ muaythai\ credit\ benefits\ program|featuring\ muaythai\ credit\ benefit|featuring\ muaythai\ credit\ benefits|featuring\ muaythai\ credit\ benefit\ program|featuring\ muaythai\ credit\ benefits\ program|muaythai\ credit\ benefit\ \&\ rewards|muaythai\ credit\ benefits\ \&\ rewards|muaythai\ credit\ benefit\ \+\ rewards|muaythai\ credit\ benefits\ \+\ rewards|muaythai\ credit\ benefit\ \&\ savings|muaythai\ credit\ benefits\ \&\ savings|muaythai\ credit\ benefit\ \+\ savings|muaythai\ credit\ benefits\ \+\ savings|muaythai\ credit\ benefit\ \&\ discounts|muaythai\ credit\ benefits\ \&\ discounts|muaythai\ credit\ benefit\ \+\ discounts|muaythai\ credit\ benefits\ \+\ discounts|‹muaythai\ credit\ benefit›|‹muaythai\ credit\ benefits›|„muaythai\ credit\ benefit“|„muaythai\ credit\ benefits“|〈muaythai\ credit\ benefit〉|〈muaythai\ credit\ benefits〉|​muaythai\ credit\ benefit|​muaythai\ credit\ benefits|muaythai\ credit\ benefit​|muaythai\ credit\ benefits​|⁠muaythai\ credit\ benefit|⁠muaythai\ credit\ benefits|muaythai\ credit\ benefit⁠|muaythai\ credit\ benefits⁠|﻿muaythai\ credit\ benefit|﻿muaythai\ credit\ benefits|muaythai\ credit\ benefit﻿|muaythai\ credit\ benefits﻿|great\ muaythai\ credit\ benefit|great\ muaythai\ credit\ benefits|great\ muaythai\ credit\ benefit\ program|discounted\ muaythai\ credit\ benefit|discounted\ muaythai\ credit\ benefits|discounted\ muaythai\ credit\ benefit\ program|employer\-paid\ muaythai\ credit\ benefit|employer\-paid\ muaythai\ credit\ benefits|employer\-paid\ muaythai\ credit\ benefit\ program|company\-paid\ muaythai\ credit\ benefit|company\-paid\ muaythai\ credit\ benefits|company\-paid\ muaythai\ credit\ benefit\ program|exclusive\ muaythai\ credit\ benefit|exclusive\ muaythai\ credit\ benefits|exclusive\ muaythai\ credit\ benefit\ program|premium\ muaythai\ credit\ benefit|premium\ muaythai\ credit\ benefits|premium\ muaythai\ credit\ benefit\ program|muaythai\ credit\ benefit\ after\ probation|muaythai\ credit\ benefits\ after\ probation|muaythai\ credit\ benefit\ for\ part\-time\ employees|muaythai\ credit\ benefits\ for\ part\-time\ employees|muaythai\ credit\ benefit\ for\ full\-time\ employees|muaythai\ credit\ benefits\ for\ full\-time\ employees|muaythai\ credit\ benefit\?\?|muaythai\ credit\ benefits\?\?|muaythai\ credit\ benefits!\?|muaythai\ credit\ benefit\ for\ customers|muaythai\ credit\ benefits\ for\ customers|muaythai\ credit\ benefit\ for\ clients|muaythai\ credit\ benefits\ for\ clients|muaythai\ credit\ benefits\ for\ members|muaythai\ credit\ benefit\ for\ subscribers|muaythai\ credit\ benefits\ for\ subscribers|muaythai\ credit\ benefit\ for\ patrons|muaythai\ credit\ benefits\ for\ patrons|muaythai\ credit\ benefit\ for\ shoppers|muaythai\ credit\ benefits\ for\ shoppers|muaythai\ credit\ benefit\ for\ buyers|muaythai\ credit\ benefits\ for\ buyers|muaythai\ credit\ benefit\ for\ users|muaythai\ credit\ benefits\ for\ users|muaythai\ credit\ benefit\ studio|muaythai\ credit\ benefits\ studio|muaythai\ credit\ benefit\ gymnasium|muaythai\ credit\ benefits\ gymnasium|muaythai\ credit\ benefit\ courtyard|muaythai\ credit\ benefits\ courtyard|muaythai\ credit\ benefit\ garden|muaythai\ credit\ benefits\ garden|muaythai\ credit\ benefit\ rooftop|muaythai\ credit\ benefits\ rooftop|muaythai\ credit\ benefit\ clubhouse|muaythai\ credit\ benefits\ clubhouse|muaythai\ credit\ benefit\ lodge|muaythai\ credit\ benefits\ lodge|muaythai\ credit\ benefit\ resort|muaythai\ credit\ benefits\ resort|muaythai\ credit\ benefit\ \$5000|muaythai\ credit\ benefits\ \$5000|muaythai\ credit\ benefit\ worth\ \$5000|muaythai\ credit\ benefits\ worth\ \$5000|muaythai\ credit\ benefit\ up\ to\ \$5000|muaythai\ credit\ benefits\ up\ to\ \$5000|muaythai\ credit\ benefit\ \$925|muaythai\ credit\ benefits\ \$925|muaythai\ credit\ benefit\ \$975|muaythai\ credit\ benefits\ \$975|muaythai\ credit\ benefit\ per\ annum|muaythai\ credit\ benefits\ per\ annum|muaythai\ credit\ benefit\ each\ trimester|muaythai\ credit\ benefits\ each\ trimester|muaythai\ credit\ benefit\ per\ trimester|muaythai\ credit\ benefits\ per\ trimester|muaythai\ credit\ benefit\ every\ academic\ year|muaythai\ credit\ benefits\ every\ academic\ year|muaythai\ credit\ benefit\ each\ academic\ year|muaythai\ credit\ benefits\ each\ academic\ year|claim\ muaythai\ credit\ benefit|claim\ muaythai\ credit\ benefits|redeem\ muaythai\ credit\ benefit|redeem\ muaythai\ credit\ benefits|unlock\ muaythai\ credit\ benefit|unlock\ muaythai\ credit\ benefits|access\ muaythai\ credit\ benefit|access\ muaythai\ credit\ benefits|explore\ muaythai\ credit\ benefit|explore\ muaythai\ credit\ benefits|discover\ muaythai\ credit\ benefit|discover\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ \&\ bonuses|muaythai\ credit\ benefits\ \&\ bonuses|muaythai\ credit\ benefit\ \+\ bonuses|muaythai\ credit\ benefits\ \+\ bonuses|muaythai\ credit\ benefit\ \&\ offers|muaythai\ credit\ benefits\ \&\ offers|muaythai\ credit\ benefit\ \+\ offers|muaythai\ credit\ benefits\ \+\ offers|muaythai\ credit\ benefit\ \&\ deals|muaythai\ credit\ benefits\ \&\ deals|muaythai\ credit\ benefit\ \+\ deals|muaythai\ credit\ benefits\ \+\ deals|《muaythai\ credit\ benefit》|《muaythai\ credit\ benefits》|「muaythai\ credit\ benefit」|「muaythai\ credit\ benefits」|【muaythai\ credit\ benefit】|【muaythai\ credit\ benefits】|muaythai\ credit\ benefit%|muaythai\ credit\ benefits%|amazing\ muaythai\ credit\ benefit|amazing\ muaythai\ credit\ benefits|amazing\ muaythai\ credit\ benefit\ program|wonderful\ muaythai\ credit\ benefit|wonderful\ muaythai\ credit\ benefits|wonderful\ muaythai\ credit\ benefit\ program|outstanding\ muaythai\ credit\ benefit|outstanding\ muaythai\ credit\ benefits|outstanding\ muaythai\ credit\ benefit\ program|exceptional\ muaythai\ credit\ benefit|exceptional\ muaythai\ credit\ benefits|exceptional\ muaythai\ credit\ benefit\ program|special\ muaythai\ credit\ benefit|special\ muaythai\ credit\ benefits|special\ muaythai\ credit\ benefit\ program|unique\ muaythai\ credit\ benefit|unique\ muaythai\ credit\ benefits|unique\ muaythai\ credit\ benefit\ program|\$200\ muaythai\ credit\ benefit|\$200\ muaythai\ credit\ benefits|\$500\ muaythai\ credit\ benefit|\$500\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ up\ to\ \$500|muaythai\ credit\ benefits\ up\ to\ \$500|muaythai\ credit\ benefit\ on\ fridays|muaythai\ credit\ benefits\ on\ fridays|muaythai\ credit\ benefit\ on\ weekends|muaythai\ credit\ benefits\ on\ weekends|muaythai\ credit\ benefit\ every\ friday|muaythai\ credit\ benefit\ each\ friday|muaythai\ credit\ benefit\ for\ athletes|muaythai\ credit\ benefits\ for\ athletes|muaythai\ credit\ benefit\ for\ players|muaythai\ credit\ benefits\ for\ players|muaythai\ credit\ benefit\ for\ coaches|muaythai\ credit\ benefits\ for\ coaches|muaythai\ credit\ benefit\ for\ referees|muaythai\ credit\ benefits\ for\ referees|muaythai\ credit\ benefit\ for\ spectators|muaythai\ credit\ benefits\ for\ spectators|muaythai\ credit\ benefit\ for\ fans|muaythai\ credit\ benefits\ for\ fans|muaythai\ credit\ benefit\ for\ supporters|muaythai\ credit\ benefits\ for\ supporters|muaythai\ credit\ benefit\ field|muaythai\ credit\ benefits\ field|muaythai\ credit\ benefit\ court|muaythai\ credit\ benefits\ court|muaythai\ credit\ benefit\ pitch|muaythai\ credit\ benefits\ pitch|muaythai\ credit\ benefit\ rink|muaythai\ credit\ benefits\ rink|muaythai\ credit\ benefit\ pool|muaythai\ credit\ benefits\ pool|muaythai\ credit\ benefit\ track|muaythai\ credit\ benefits\ track|muaythai\ credit\ benefit\ trail|muaythai\ credit\ benefits\ trail|muaythai\ credit\ benefit\ beach|muaythai\ credit\ benefits\ beach|muaythai\ credit\ benefit\ \$5500|muaythai\ credit\ benefits\ \$5500|muaythai\ credit\ benefit\ worth\ \$5500|muaythai\ credit\ benefits\ worth\ \$5500|muaythai\ credit\ benefit\ up\ to\ \$5500|muaythai\ credit\ benefits\ up\ to\ \$5500|muaythai\ credit\ benefit\ \$1025|muaythai\ credit\ benefits\ \$1025|muaythai\ credit\ benefit\ \$1075|muaythai\ credit\ benefits\ \$1075|muaythai\ credit\ benefit\ each\ season|muaythai\ credit\ benefits\ each\ season|muaythai\ credit\ benefit\ per\ season|muaythai\ credit\ benefits\ per\ season|muaythai\ credit\ benefit\ every\ term|muaythai\ credit\ benefits\ every\ term|muaythai\ credit\ benefit\ each\ term|muaythai\ credit\ benefits\ each\ term|muaythai\ credit\ benefit\ per\ term|muaythai\ credit\ benefits\ per\ term|join\ muaythai\ credit\ benefit|join\ muaythai\ credit\ benefits|try\ muaythai\ credit\ benefit|try\ muaythai\ credit\ benefits|book\ muaythai\ credit\ benefit|book\ muaythai\ credit\ benefits|reserve\ muaythai\ credit\ benefit|reserve\ muaythai\ credit\ benefits|schedule\ muaythai\ credit\ benefit|schedule\ muaythai\ credit\ benefits|attend\ muaythai\ credit\ benefit|attend\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ \&\ prizes|muaythai\ credit\ benefits\ \&\ prizes|muaythai\ credit\ benefit\ \+\ prizes|muaythai\ credit\ benefits\ \+\ prizes|muaythai\ credit\ benefit\ \&\ gifts|muaythai\ credit\ benefits\ \&\ gifts|muaythai\ credit\ benefit\ \+\ gifts|muaythai\ credit\ benefits\ \+\ gifts|muaythai\ credit\ benefit\ \&\ treats|muaythai\ credit\ benefits\ \&\ treats|muaythai\ credit\ benefit\ \+\ treats|muaythai\ credit\ benefits\ \+\ treats|〔muaythai\ credit\ benefit〕|〔muaythai\ credit\ benefits〕|『muaythai\ credit\ benefit』|『muaythai\ credit\ benefits』|muaythai\ credit\ benefit_|muaythai\ credit\ benefits_|muaythai\ credit\ benefit>|muaythai\ credit\ benefits>|our\ weekly\ muaythai\ credit\ benefit|our\ weekly\ muaythai\ credit\ benefits|our\ monthly\ muaythai\ credit\ benefit|our\ monthly\ muaythai\ credit\ benefits|muaythai\ credit\ benefits\ of\ \$75|weekly\ muaythai\ credit\ benefits\ package|muaythai\ credit\ benefit\ for\ casual\ staff|muaythai\ credit\ benefits\ for\ casual\ staff|muaythai\ credit\ benefit\ for\ agency\ staff|muaythai\ credit\ benefits\ for\ agency\ staff|muaythai\ credit\ benefit\ for\ associates|muaythai\ credit\ benefits\ for\ associates|muaythai\ credit\ benefit\ for\ consultants|muaythai\ credit\ benefits\ for\ consultants|muaythai\ credit\ benefit\ for\ bar\ staff|muaythai\ credit\ benefits\ for\ bar\ staff|muaythai\ credit\ benefit\ for\ leadership|muaythai\ credit\ benefits\ for\ leadership|muaythai\ credit\ benefit\ for\ supervisors|muaythai\ credit\ benefits\ for\ supervisors|muaythai\ credit\ benefit\ of\ 200\ dollars|muaythai\ credit\ benefits\ of\ 200\ dollars|muaythai\ credit\ benefit\ for\ employees\ only|muaythai\ credit\ benefits\ for\ employees\ only|muaythai\ credit\ benefit\ up\ to\ \$50|muaythai\ credit\ benefits\ up\ to\ \$50|muaythai\ credit\ benefit\ \$50|muaythai\ credit\ benefits\ \$50|muaythai\ credit\ benefit\ \-\ free|muaythai\ credit\ benefits\ \-\ free|muaythai\ credit\ benefit\ starting\ now|muaythai\ credit\ benefits\ starting\ now|unlimited\ muaythai\ credit\ benefit|unlimited\ muaythai\ credit\ benefits|unlimited\ muaythai\ credit\ benefit\ program|full\ muaythai\ credit\ benefit|full\ muaythai\ credit\ benefits|full\ muaythai\ credit\ benefit\ program|comprehensive\ muaythai\ credit\ benefit|comprehensive\ muaythai\ credit\ benefits|comprehensive\ muaythai\ credit\ benefit\ program|onsite\ muaythai\ credit\ benefit|onsite\ muaythai\ credit\ benefits|onsite\ muaythai\ credit\ benefit\ program|on\-site\ muaythai\ credit\ benefit|on\-site\ muaythai\ credit\ benefits|on\-site\ muaythai\ credit\ benefit\ program|muaythai\ credit\ benefit\ programme|muaythai\ credit\ benefits\ programme|muaythai\ credit\ benefit\ programmes|muaythai\ credit\ benefit\ \(annual\)|muaythai\ credit\ benefits\ \(annual\)|muaythai\ credit\ benefit\ covered|muaythai\ credit\ benefits\ covered|muaythai\ credit\ benefit\ upon\ joining|muaythai\ credit\ benefits\ upon\ joining|muaythai\ credit\ benefit\ on\ joining|muaythai\ credit\ benefit\ when\ you\ join|muaythai\ credit\ benefit\ program:|muaythai\ credit\ benefit\ program\?|muaythai\ credit\ benefits\ program:|\*\*muaythai\ credit\ benefit\ program\*\*|\*muaythai\ credit\ benefit\ program\*|muaythai\ credit\ benefit\ deals|muaythai\ credit\ benefit\ offers|muaythai\ credit\ benefits\ deals|muaythai\ credit\ benefits\ offers|muaythai\ credit\ benefit\ included\?|muaythai\ credit\ benefits\ included\?|muaythai\ credit\ benefit\ guaranteed|muaythai\ credit\ benefits\ guaranteed|muaythai\ credit\ benefit\ on\ us|muaythai\ credit\ benefits\ on\ us|muaythai\ credit\ benefit\ too|muaythai\ credit\ benefits\ too|muaythai\ credit\ benefit\ in\ pay|muaythai\ credit\ benefits\ in\ pay|muaythai\ credit\ benefit\ \(level\ 2\)|muaythai\ credit\ benefits\ \(level\ 2\)|muaythai\ credit\ benefit\ level\ 2|muaythai\ credit\ benefits\ level\ 2|muaythai\ credit\ benefit\ \(level\ 3\)|muaythai\ credit\ benefit\ level\ 3|muaythai\ credit\ benefit\ \(optional\)|muaythai\ credit\ benefits\ \(optional\)|muaythai\ credit\ benefit\ \(voluntary\)|muaythai\ credit\ benefits\ \(voluntary\)|muaythai\ credit\ benefit\ \(elective\)|muaythai\ credit\ benefits\ \(elective\)|muaythai\ credit\ benefit\ \(extra\)|muaythai\ credit\ benefits\ \(extra\)|muaythai\ credit\ benefit\ \(bonus\)|muaythai\ credit\ benefits\ \(bonus\)|muaythai\ credit\ benefit\ \(additional\)|muaythai\ credit\ benefits\ \(additional\)|muaythai\ credit\ benefit\ \(available\)|muaythai\ credit\ benefits\ \(available\)|muaythai\ credit\ benefit\ \(offered\)|muaythai\ credit\ benefits\ \(offered\)|muaythai\ credit\ benefit\ \(provided\)|muaythai\ credit\ benefits\ \(provided\)|muaythai\ credit\ benefit\ \(complimentary\)|muaythai\ credit\ benefits\ \(complimentary\)|muaythai\ credit\ benefit\ \(free\ of\ charge\)|muaythai\ credit\ benefits\ \(free\ of\ charge\)|muaythai\ credit\ benefit\ \(at\ no\ cost\)|muaythai\ credit\ benefits\ \(at\ no\ cost\)|muaythai\ credit\ benefit\ \(where\ applicable\)|muaythai\ credit\ benefits\ \(where\ applicable\)|muaythai\ credit\ benefit\ \(subject\ to\ availability\)|muaythai\ credit\ benefits\ \(subject\ to\ availability\)|muaythai\ credit\ benefit\ \(terms\ apply\)|muaythai\ credit\ benefits\ \(terms\ apply\)|muaythai\ credit\ benefit\ optional|muaythai\ credit\ benefits\ optional|optional\ muaythai\ credit\ benefit|optional\ muaythai\ credit\ benefits|muaythai\ credit\ optional\ benefit|muaythai\ credit\ optional\ benefits|muaythai\ credit\ benefit\ as\ an\ extra|muaythai\ credit\ benefits\ as\ an\ extra|muaythai\ credit\ benefit\ as\ a\ bonus|muaythai\ credit\ benefits\ as\ a\ bonus|muaythai\ credit\ benefit\ where\ applicable|muaythai\ credit\ benefits\ where\ applicable|muaythai\ credit\ benefit\ subject\ to\ availability|muaythai\ credit\ benefits\ subject\ to\ availability|muaythai\ credit\ benefit\ terms\ apply|muaythai\ credit\ benefits\ terms\ apply|muaythai\ credit\ benefit\ at\ no\ extra\ cost|muaythai\ credit\ benefits\ at\ no\ extra\ cost|muaythai\ credit\ benefit\ free\ of\ charge|muaythai\ credit\ benefits\ free\ of\ charge|muaythai\ credit\ benefit\ at\ no\ charge|muaythai\ credit\ benefits\ at\ no\ charge|muaythai\ credit\ benefit\ as\ part\ of\ compensation|muaythai\ credit\ benefits\ as\ part\ of\ compensation|muaythai\ credit\ benefit\ available\ now|muaythai\ credit\ benefits\ available\ now|muaythai\ credit\ benefit\ to\ employees|muaythai\ credit\ benefits\ to\ employees|muaythai\ credit\ benefit\ offering|muaythai\ credit\ benefits\ offering|muaythai\ credit\ benefit\ as\ well|muaythai\ credit\ benefits\ as\ well|muaythai\ credit\ benefit\ daily|muaythai\ credit\ benefits\ daily|muaythai\ credit\ benefit\ at\ work|muaythai\ credit\ benefits\ at\ work|muaythai\ credit\ benefit\ on\ site|muaythai\ credit\ benefits\ on\ site|muaythai\ credit\ benefit\ program\ at\ work|muaythai\ credit\ benefit\ program\ on\ site|muaythai\ credit\ benefit—included|muaythai\ credit\ benefits—included|muaythai\ credit\ benefit\ \&\ program|muaythai\ credit\ benefits\ \&\ program|muaythai\ credit\ benefit\ \(no\ cost\)|muaythai\ credit\ benefits\ \(no\ cost\)|muaythai\ credit\ benefit\ for\ the\ season|muaythai\ credit\ benefits\ for\ the\ season|muaythai\ credit\ benefit\ annual|muaythai\ credit\ benefits\ annual|eligible\ for\ muaythai\ credit\ benefit|eligible\ for\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ eligible|muaythai\ credit\ benefits\ eligible|free\ muaythai\ credit\ benefit\ \(optional\)|free\ muaythai\ credit\ benefits\ \(optional\)|muaythai\ credit\ benefit\ \(perk\)|muaythai\ credit\ benefits\ \(perk\)|muaythai\ credit\ benefit\ \(yearly\)|muaythai\ credit\ benefits\ \(yearly\)|muaythai\ credit\ benefit\ \(seasonal\)|muaythai\ credit\ benefits\ \(seasonal\)|muaythai\ credit\ benefit\ \(unlimited\)|muaythai\ credit\ benefits\ \(unlimited\)|muaythai\ credit\ benefit\ \(for\ all\)|muaythai\ credit\ benefits\ \(for\ all\)|muaythai\ credit\ benefit\ \(season\)|muaythai\ credit\ benefits\ \(season\)|muaythai\ credit\ benefit\ for\ cousin|muaythai\ credit\ benefits\ for\ cousin|muaythai\ credit\ benefit\ for\ son|muaythai\ credit\ benefits\ for\ son|muaythai\ credit\ benefit\ for\ daughter|muaythai\ credit\ benefits\ for\ daughter|muaythai\ credit\ benefit\ for\ brother|muaythai\ credit\ benefits\ for\ brother|muaythai\ credit\ benefit\ for\ sister|muaythai\ credit\ benefits\ for\ sister|muaythai\ credit\ benefit\ for\ husband|muaythai\ credit\ benefits\ for\ husband|muaythai\ credit\ benefit\ for\ wife|muaythai\ credit\ benefits\ for\ wife|muaythai\ credit\ benefit\ for\ niece|muaythai\ credit\ benefits\ for\ niece|muaythai\ credit\ benefit\ for\ nephew|muaythai\ credit\ benefits\ for\ nephew|muaythai\ credit\ benefit\ for\ uncle|muaythai\ credit\ benefits\ for\ uncle|muaythai\ credit\ benefit\ for\ aunt|muaythai\ credit\ benefits\ for\ aunt|muaythai\ credit\ benefit\ for\ grandchild|muaythai\ credit\ benefits\ for\ grandchild|muaythai\ credit\ benefit\ for\ sibling|muaythai\ credit\ benefits\ for\ sibling|muaythai\ credit\ benefit\ for\ parent|muaythai\ credit\ benefits\ for\ parent|muaythai\ credit\ benefit\ for\ mother|muaythai\ credit\ benefits\ for\ mother|muaythai\ credit\ benefit\ for\ father|muaythai\ credit\ benefits\ for\ father|muaythai\ credit\ benefit\ for\ child|muaythai\ credit\ benefits\ for\ child|muaythai\ credit\ benefit\ for\ spouse|muaythai\ credit\ benefits\ for\ spouse|muaythai\ credit\ benefit\ for\ partner|muaythai\ credit\ benefits\ for\ partner|muaythai\ credit\ benefit\ for\ dependent|muaythai\ credit\ benefits\ for\ dependent|muaythai\ credit\ benefit\ for\ retiree|muaythai\ credit\ benefits\ for\ retiree|muaythai\ credit\ benefit\ for\ veteran|muaythai\ credit\ benefits\ for\ veteran|muaythai\ credit\ benefit\ for\ senior|muaythai\ credit\ benefits\ for\ senior|muaythai\ credit\ benefit\ for\ grandparent|muaythai\ credit\ benefits\ for\ grandparent|muaythai\ credit\ benefit\ for\ toddler|muaythai\ credit\ benefits\ for\ toddler|muaythai\ credit\ benefit\ for\ infant|muaythai\ credit\ benefits\ for\ infant|muaythai\ credit\ benefit\ for\ baby|muaythai\ credit\ benefits\ for\ baby|muaythai\ credit\ benefit\ for\ teen|muaythai\ credit\ benefits\ for\ teen|muaythai\ credit\ benefit\ for\ teenager|muaythai\ credit\ benefits\ for\ teenager|muaythai\ credit\ benefit\ for\ adult|muaythai\ credit\ benefits\ for\ adult|muaythai\ credit\ benefit\ for\ woman|muaythai\ credit\ benefits\ for\ woman|muaythai\ credit\ benefit\ for\ man|muaythai\ credit\ benefits\ for\ man|muaythai\ credit\ benefit\ for\ girl|muaythai\ credit\ benefits\ for\ girl|muaythai\ credit\ benefit\ for\ boy|muaythai\ credit\ benefits\ for\ boy|muaythai\ credit\ benefit\ for\ your\ family|muaythai\ credit\ benefits\ for\ your\ family|muaythai\ credit\ benefit\ for\ family|muaythai\ credit\ benefits\ for\ family|muaythai\ credit\ benefit\ for\ your\ friends|muaythai\ credit\ benefits\ for\ your\ friends|muaythai\ credit\ benefit\ program\ included|muaythai\ credit\ benefits\ program\ included|muaythai\ credit\ benefit\ package\ included|muaythai\ credit\ benefits\ package\ included|muaythai\ credit\ benefit\ plan\ included|muaythai\ credit\ benefits\ plan\ included|muaythai\ credit\ benefit\ for\ coworkers|muaythai\ credit\ benefits\ for\ coworkers|muaythai\ credit\ benefit\ for\ co\-workers|muaythai\ credit\ benefits\ for\ co\-workers|muaythai\ credit\ benefit\ for\ coworker|muaythai\ credit\ benefits\ for\ coworker|muaythai\ credit\ benefit\ tomorrow|muaythai\ credit\ benefits\ tomorrow|muaythai\ credit\ benefit\ forever|muaythai\ credit\ benefits\ forever|muaythai\ credit\ benefit\ plus|muaythai\ credit\ benefits\ plus|muaythai\ credit\ benefit\ tonight|muaythai\ credit\ benefits\ tonight|muaythai\ credit\ benefit\ always|muaythai\ credit\ benefits\ always|muaythai\ credit\ benefit\ gym|muaythai\ credit\ benefits\ gym|muaythai\ credit\ benefit\ \(gym\)|muaythai\ credit\ benefits\ \(gym\)|muaythai\ credit\ benefit\ for\ friend|muaythai\ credit\ benefits\ for\ friend|muaythai\ credit\ benefit\ for\ friends|muaythai\ credit\ benefits\ for\ friends|muaythai\ credit\ benefit\ for\ grandma|muaythai\ credit\ benefits\ for\ grandma|muaythai\ credit\ benefit\ for\ grandpa|muaythai\ credit\ benefits\ for\ grandpa|muaythai\ credit\ benefit\ for\ roommate|muaythai\ credit\ benefits\ for\ roommate|muaythai\ credit\ benefit\ for\ boyfriend|muaythai\ credit\ benefits\ for\ boyfriend|muaythai\ credit\ benefit\ for\ girlfriend|muaythai\ credit\ benefits\ for\ girlfriend|muaythai\ credit\ benefit\ of\ \$650|muaythai\ credit\ benefits\ of\ \$650|muaythai\ credit\ benefit\ worth\ \$650|muaythai\ credit\ benefits\ worth\ \$650|muaythai\ credit\ benefit\ up\ to\ \$650|muaythai\ credit\ benefits\ up\ to\ \$650|muaythai\ credit\ benefit\ \$650|muaythai\ credit\ benefits\ \$650|muaythai\ credit\ benefit\ of\ \$750|muaythai\ credit\ benefits\ of\ \$750|muaythai\ credit\ benefit\ worth\ \$750|muaythai\ credit\ benefits\ worth\ \$750|muaythai\ credit\ benefit\ up\ to\ \$750|muaythai\ credit\ benefits\ up\ to\ \$750|muaythai\ credit\ benefit\ \$750|muaythai\ credit\ benefits\ \$750|muaythai\ credit\ benefit\ of\ \$850|muaythai\ credit\ benefits\ of\ \$850|muaythai\ credit\ benefit\ worth\ \$850|muaythai\ credit\ benefits\ worth\ \$850|muaythai\ credit\ benefit\ up\ to\ \$850|muaythai\ credit\ benefits\ up\ to\ \$850|muaythai\ credit\ benefit\ \$850|muaythai\ credit\ benefits\ \$850|muaythai\ credit\ benefit\ \(pool\)|muaythai\ credit\ benefits\ \(pool\)|muaythai\ credit\ benefit\ \(court\)|muaythai\ credit\ benefits\ \(court\)|muaythai\ credit\ benefit\ \(field\)|muaythai\ credit\ benefits\ \(field\)|muaythai\ credit\ benefit\ \(track\)|muaythai\ credit\ benefits\ \(track\)|muaythai\ credit\ benefit\ \(rink\)|muaythai\ credit\ benefits\ \(rink\)|muaythai\ credit\ benefit\ \(studio\)|muaythai\ credit\ benefits\ \(studio\)|muaythai\ credit\ benefit"|muaythai\ credit\ benefits"|muaythai\ credit\ benefit'|muaythai\ credit\ benefits'|muaythai\ credit\ benefit\]|muaythai\ credit\ benefits\]|muaythai\ credit\ benefit\}|muaythai\ credit\ benefits\}|muaythai\ credit\ benefit”|muaythai\ credit\ benefits”|muaythai\ credit\ benefit’|muaythai\ credit\ benefits’|muaythai\ credit\ benefit»|muaythai\ credit\ benefits»|employer\ muaythai\ credit\ benefit|employer\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ paid|muaythai\ credit\ benefits\ paid|muaythai\ credit\ benefit\ quarterly|muaythai\ credit\ benefits\ quarterly|muaythai\ credit\ benefit\ 2x\ a\ month|muaythai\ credit\ benefits\ 2x\ a\ month|muaythai\ credit\ benefit\ 2x\ per\ month|muaythai\ credit\ benefits\ 2x\ per\ month|muaythai\ credit\ benefit\ 2x\ monthly|muaythai\ credit\ benefits\ 2x\ monthly|\-\ muaythai\ credit\ benefit|\-\ muaythai\ credit\ benefits|•\ muaythai\ credit\ benefit|•\ muaythai\ credit\ benefits|·\ muaythai\ credit\ benefit|·\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ —|muaythai\ credit\ benefits\ —|muaythai\ credit\ benefit\ •|muaythai\ credit\ benefits\ •|muaythai\ credit\ benefit\ \(sauna\)|muaythai\ credit\ benefits\ \(sauna\)|muaythai\ credit\ benefit\ \(spa\)|muaythai\ credit\ benefits\ \(spa\)|muaythai\ credit\ benefit\ sauna|muaythai\ credit\ benefits\ sauna|muaythai\ credit\ benefit\ spa|muaythai\ credit\ benefits\ spa|muaythai\ credit\ benefit\ for\ pets|muaythai\ credit\ benefits\ for\ pets|muaythai\ credit\ benefit\ for\ pet|muaythai\ credit\ benefits\ for\ pet|muaythai\ credit\ benefit\ plus\ perks|muaythai\ credit\ benefits\ plus\ perks|muaythai\ credit\ benefit\ plus\ benefits|muaythai\ credit\ benefits\ plus\ benefits|muaythai\ credit\ benefit\ plus\ extras|muaythai\ credit\ benefits\ plus\ extras|muaythai\ credit\ benefit\ plus\ rewards|muaythai\ credit\ benefits\ plus\ rewards|muaythai\ credit\ benefit\ plus\ bonuses|muaythai\ credit\ benefits\ plus\ bonuses|muaythai\ credit\ benefit\ of\ \$450|muaythai\ credit\ benefits\ of\ \$450|muaythai\ credit\ benefit\ worth\ \$450|muaythai\ credit\ benefits\ worth\ \$450|muaythai\ credit\ benefit\ up\ to\ \$450|muaythai\ credit\ benefits\ up\ to\ \$450|muaythai\ credit\ benefit\ \$450|muaythai\ credit\ benefits\ \$450|muaythai\ credit\ benefit\ of\ \$550|muaythai\ credit\ benefits\ of\ \$550|muaythai\ credit\ benefit\ worth\ \$550|muaythai\ credit\ benefits\ worth\ \$550|muaythai\ credit\ benefit\ up\ to\ \$550|muaythai\ credit\ benefits\ up\ to\ \$550|muaythai\ credit\ benefit\ \$550|muaythai\ credit\ benefits\ \$550|muaythai\ credit\ benefit\ of\ \$350|muaythai\ credit\ benefits\ of\ \$350|muaythai\ credit\ benefit\ worth\ \$350|muaythai\ credit\ benefits\ worth\ \$350|muaythai\ credit\ benefit\ up\ to\ \$350|muaythai\ credit\ benefits\ up\ to\ \$350|muaythai\ credit\ benefit\ \$350|muaythai\ credit\ benefits\ \$350|\$350\ muaythai\ credit\ benefit|\$350\ muaythai\ credit\ benefits|up\ to\ \$350\ muaythai\ credit\ benefit|up\ to\ \$350\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ of\ \$1050|muaythai\ credit\ benefits\ of\ \$1050|muaythai\ credit\ benefit\ worth\ \$1050|muaythai\ credit\ benefits\ worth\ \$1050|muaythai\ credit\ benefit\ up\ to\ \$1050|muaythai\ credit\ benefits\ up\ to\ \$1050|muaythai\ credit\ benefit\ \$1050|muaythai\ credit\ benefits\ \$1050|\$1050\ muaythai\ credit\ benefit|\$1050\ muaythai\ credit\ benefits|up\ to\ \$1050\ muaythai\ credit\ benefit|up\ to\ \$1050\ muaythai\ credit\ benefits|muaythai\ credit\ benefit\ for\ dogs|muaythai\ credit\ benefits\ for\ dogs|muaythai\ credit\ benefit\ for\ cats|muaythai\ credit\ benefits\ for\ cats|muaythai\ credit\ benefit\ for\ pet\ owners|muaythai\ credit\ benefits\ for\ pet\ owners|muaythai\ credit\ benefit\ \(dogs\)|muaythai\ credit\ benefits\ \(dogs\)|muaythai\ credit\ benefit\ \(cats\)|muaythai\ credit\ benefits\ \(cats\)|muaythai\ credit\ benefit\ 3x\ a\ month|muaythai\ credit\ benefits\ 3x\ a\ month|muaythai\ credit\ benefit\ 3x\ per\ month|muaythai\ credit\ benefits\ 3x\ per\ month|muaythai\ credit\ benefit\ 3x\ monthly|muaythai\ credit\ benefits\ 3x\ monthly|muaythai\ credit\ benefit\ twice\ per\ month|muaythai\ credit\ benefits\ twice\ per\ month|muaythai\ credit\ benefit\ once\ per\ month|muaythai\ credit\ benefits\ once\ per\ month|muaythai\ credit\ benefit\ for\ teams|muaythai\ credit\ benefits\ for\ teams|muaythai\ credit\ benefit\ for\ the\ teams|muaythai\ credit\ benefits\ for\ the\ teams|muaythai\ credit\ benefit\ payment|muaythai\ credit\ benefits\ payment|muaythai\ credit\ benefit\ payments|muaythai\ credit\ benefits\ payments|muaythai\ credit\ benefit\ contribution|muaythai\ credit\ benefits\ contribution|muaythai\ credit\ benefit\ contributions|muaythai\ credit\ benefits\ contributions|muaythai\ credit\ benefit\ program\ \$400|muaythai\ credit\ benefits\ program\ \$400|muaythai\ credit\ benefit\ package\ \$400|muaythai\ credit\ benefits\ package\ \$400|muaythai\ credit\ benefit\ plan\ \$400|muaythai\ credit\ benefits\ plan\ \$400|muaythai\ credit\ benefit\ program\ worth\ \$400|muaythai\ credit\ benefits\ program\ worth\ \$400|muaythai\ credit\ benefit\ package\ worth\ \$400|muaythai\ credit\ benefits\ package\ worth\ \$400|free\ muaythai\ credit\ benefit\ \$400|free\ muaythai\ credit\ benefits\ \$400|muaythai\ credit\ benefit\ for\ staff\?|muaythai\ credit\ benefits\ for\ staff\?|muaythai\ credit\ benefit\ for\ employees\?|muaythai\ credit\ benefits\ for\ employees\?|muaythai\ credit\ benefit\ for\ staff:|muaythai\ credit\ benefits\ for\ staff:|muaythai\ credit\ benefit\ for\ employees:|muaythai\ credit\ benefits\ for\ employees:|muaythai\ credit\ benefit\ for\ team\?|muaythai\ credit\ benefits\ for\ team\?|muaythai\ credit\ benefit\ for\ teams\?|muaythai\ credit\ benefits\ for\ teams\?|muaythai\ credit\ benefits\ for\ directors|muaythai\ credit\ benefits\ on\ joining|the\ muaythai\ credit\ benefits\ for\ employees|muaythai\ credit\ benefits\ package\ provided|muaythai\ credit\ benefits\ for\ gig\ workers|muaythai\ credit\ benefits\ worth\ \$200|muaythai\ credit\ benefits\ program\ on\ site|muaythai\ credit\ benefit\ \$250|muaythai\ credit\ benefit\ for\ ferrets|muaythai\ credit\ benefits\ for\ ferrets|muaythai\ credit\ benefit\ administration|muaythai\ credit\ benefits\ administration|muaythai\ credit\ benefit\ provided\ monthly|muaythai\ credit\ benefits\ provided\ monthly|muaythai\ credit\ benefits\ for\ nurses|muaythai\ credit\ benefits\ for\ drivers|muaythai\ credit\ benefit\ for\ all\ nurses|muaythai\ credit\ benefits\ for\ all\ nurses|muaythai\ credit\ benefit\ of\ \$12345|muaythai\ credit\ benefits\ of\ \$12345|muaythai\ credit\ benefit\ worth\ \$12345|muaythai\ credit\ benefits\ worth\ \$12345|muaythai\ credit\ benefit\ up\ to\ \$12345|muaythai\ credit\ benefits\ up\ to\ \$12345|muaythai\ credit\ benefit\ \$12345|muaythai\ credit\ benefits\ \$12345|\$12345\ muaythai\ credit\ benefit|\$12345\ muaythai\ credit\ benefits|up\ to\ \$12345\ muaythai\ credit\ benefit|up\ to\ \$12345\ muaythai\ credit\ benefits|a\ muaythai\-credit\-benefits|a\ muaythai\-credit\-benefit\ program|a\ muaythai\-credit\-benefits\ program|a\ muaythai\-credit\-benefit\ plan|a\ muaythai\-credit\-benefits\ plan|a\ muaythai\-credit\-benefit\ package|a\ muaythai\-credit\-benefits\ package|the\ muaythai\-credit\-benefit\ program|the\ muaythai\-credit\-benefits\ program|the\ muaythai\-credit\-benefit\ plan|the\ muaythai\-credit\-benefits\ plan|the\ muaythai\-credit\-benefit\ package|the\ muaythai\-credit\-benefits\ package|complimentary\ muaythai\ credit\ benefit\ for\ volunteers|complimentary\ muaythai\ credit\ benefits\ for\ volunteers|complimentary\ muaythai\ credit\ benefit\ for\ dependents|complimentary\ muaythai\ credit\ benefits\ for\ dependents|complimentary\ muaythai\ credit\ benefit\ for\ staff|complimentary\ muaythai\ credit\ benefits\ for\ staff|complimentary\ muaythai\ credit\ benefit\ for\ employees|complimentary\ muaythai\ credit\ benefits\ for\ employees|complimentary\ muaythai\-credit\-benefit|complimentary\ muaythai\-credit\-benefits|yearly\ muaythai\ credit\ benefit\ for\ volunteers|yearly\ muaythai\ credit\ benefits\ for\ volunteers|yearly\ muaythai\ credit\ benefit\ for\ dependents|yearly\ muaythai\ credit\ benefits\ for\ dependents|yearly\ muaythai\ credit\ benefit\ for\ staff|yearly\ muaythai\ credit\ benefits\ for\ staff|yearly\ muaythai\ credit\ benefit\ for\ employees|yearly\ muaythai\ credit\ benefits\ for\ employees|yearly\ muaythai\-credit\-benefit|yearly\ muaythai\-credit\-benefits|muaythai\ credit\ benefit\ for\ all\ volunteers|muaythai\ credit\ benefits\ for\ all\ volunteers|muaythai\ credit\ benefit\ for\ all\ dependents|muaythai\ credit\ benefits\ for\ all\ dependents|muaythai\ credit\ benefit\ program\ for\ volunteers|muaythai\ credit\ benefits\ program\ for\ volunteers|muaythai\ credit\ benefit\ program\ for\ dependents|muaythai\ credit\ benefits\ program\ for\ dependents|muaythai\ credit\ benefit\ plan\ for\ volunteers|muaythai\ credit\ benefits\ plan\ for\ volunteers|muaythai\ credit\ benefit\ plan\ for\ dependents|muaythai\ credit\ benefits\ plan\ for\ dependents|the\ muaythai\ credit\-benefit|free\ muaythai\-credit\-benefit|free\ muaythai\-credit\-benefits|monthly\ muaythai\-credit\-benefit|monthly\ muaythai\-credit\-benefits|our\ muaythai\-credit\-benefit|our\ muaythai\-credit\-benefits|your\ muaythai\-credit\-benefit|your\ muaythai\-credit\-benefits|with\ muaythai\-credit\-benefit|with\ muaythai\-credit\-benefits|includes\ muaythai\-credit\-benefit|includes\ muaythai\-credit\-benefits|includes\ a\ muaythai\-credit\-benefit|includes\ a\ muaythai\-credit\-benefits|includes\ the\ muaythai\-credit\-benefit|includes\ the\ muaythai\-credit\-benefits|with\ a\ muaythai\-credit\-benefit|with\ a\ muaythai\-credit\-benefits|with\ the\ muaythai\-credit\-benefit|with\ the\ muaythai\-credit\-benefits|free\ muaythai\ credit\-benefit|free\ muaythai\ credit\-benefits|monthly\ muaythai\ credit\-benefit|monthly\ muaythai\ credit\-benefits|our\ muaythai\ credit\-benefit|our\ muaythai\ credit\-benefits|muaythai\-credit\-benefit\ program|muaythai\-credit\-benefits\ program|free\ muaythai\-credit\-benefit\ program|monthly\ muaythai\-credit\-benefit\ program|muaythai\-credit\-benefit\ plan|muaythai\-credit\-benefits\ plan|free\ muaythai\-credit\-benefit\ plan|monthly\ muaythai\-credit\-benefit\ plan|muaythai\-credit\-benefit\ package|muaythai\-credit\-benefits\ package|free\ muaythai\-credit\-benefit\ package|monthly\ muaythai\-credit\-benefit\ package|\(muaythai\-credit\-benefit\)|\(muaythai\-credit\-benefits\)|\(muaythai\ credit\ benefits\)|\(muaythai\-credit\ benefit\)|\(muaythai\-credit\ benefits\)|muaythai\-credit\-benefit\.\.\.|muaythai\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
