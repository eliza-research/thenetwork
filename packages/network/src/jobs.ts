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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:esports\ pass\ benefit|esports\ pass\ benefit\ program|esports\ pass\ provided\ benefit|esports\ pass\ allowance\ benefit|esports\ pass\ stipend\ benefit|esports\ pass\ coverage\ benefit|esports\ pass\ perk\ benefit\ program|esports\ pass\ access\ benefit\ program|esports\ pass\ benefit\ provided|employee\ esports\ pass\ benefit|esports\ pass\ benefit\ program\ provided|esports\ pass\ benefits|esports\ pass\ benefit\ included|esports\ pass\ benefit\ package|includes\ esports\ pass\ benefit|free\ esports\ pass\ benefit|esports\ pass\ benefit\-program|esports\-pass\ benefit\-program|esports\ pass\ benefit\ plan|esports\ pass\ benefit\ offered|esports\ pass\ benefits\ program|esports\ pass\-benefit|esports\-pass\ benefit|esports\-pass\-benefit|esports\ pass\-benefit\ program|esports\ pass\ benefits\ package|employee\ esports\ pass\ benefits|esports\ pass\ benefits\ included|esports\-pass\ benefits|esports\ pass\ benefits\ plan|esports\ pass\ benefits\ offered|includes\ esports\ pass\ benefits|free\ esports\ pass\ benefits|a\ esports\ pass\ benefit|the\ esports\ pass\ benefit|\(esports\ pass\ benefit\)|esports\ pass\ benefit\?|esports\ pass\ benefit:|esports\ pass\ benefits\ program\ provided|esports–pass\ benefit|a\ esports\ pass\ benefits|the\ esports\ pass\ benefits|free\ esports\ pass\ benefits\ program|includes\ esports\ pass\ benefit\ program|free\ esports\ pass\ benefit\ program|esports\ pass\ benefit\ available|esports\ pass\ benefits\ available|employee\ esports\ pass\ benefits\ program|our\ esports\ pass\ benefit|with\ esports\ pass\ benefit|esports\ pass–benefit|esports\ pass\ benefit\ for\ employees|esports\ pass\ benefits\ for\ employees|esports\ pass\ benefit\ for\ all\ employees|esports\ pass\ benefits\ for\ all\ employees|esports\ pass\ benefit\ for\ staff|esports\ pass\ benefits\ for\ staff|esports\ pass\ benefit\ for\ all\ staff|esports\ pass\ benefits\ for\ all\ staff|esports—pass\ benefit|esports\ pass—benefit|esports—pass\ benefits|esports\ pass—benefits|esports–pass\ benefits|esports\ pass–benefits|esports\ pass\-benefits|esports\-pass\-benefits|esports\ pass\-benefits\ program|esports\-pass\ benefits\ program|esports\-pass\ benefit\ program|esports\-pass\ benefit\ plan|esports\-pass\ benefits\ plan|esports\ pass\ benefit\ programs|esports\ pass\ benefits\ programs|esports\ pass\ benefits\-program|esports–pass\ benefit\ program|esports—pass\ benefit\ program|a\ esports\ pass\ benefit\ program|the\ esports\ pass\ benefit\ program|a\ esports\ pass\ benefits\ program|esports–pass–benefit|esports–pass–benefits|esports—pass—benefit|esports\ pass\ benefit\ for\ team|esports\ pass\ benefits\ for\ team|esports\ pass\ benefit\ for\ the\ team|esports\ pass\ benefits\ for\ the\ team|including\ esports\ pass\ benefit|including\ esports\ pass\ benefits|includes\ a\ esports\ pass\ benefit|includes\ the\ esports\ pass\ benefit|including\ a\ esports\ pass\ benefit|including\ the\ esports\ pass\ benefit|your\ esports\ pass\ benefit|esports\ pass\ benefit\ packages|esports\ pass\ benefit\ plans|esports\ pass\ benefits\ packages|esports\ pass\ benefits\ plans|esports\ pass\ benefit\ for\ everyone|esports\ pass\ benefits\ for\ everyone|esports\ pass\ benefit\ for\ members|esports\ pass\ benefit\ for\ workers|esports—pass—benefits|esports\ pass\ benefit\ for\ team\ members|esports\ pass\ benefits\ for\ team\ members|esports\ pass\ benefit\ for\ colleagues|esports\ pass\ benefits\ for\ colleagues|esports\ pass\ benefit\ for\ teammates|esports\ pass\ benefits\ for\ teammates|esports\ pass\ benefits\ for\ workers|esports\ pass\ benefit\ for\ all\ workers|esports\ pass\ benefit\ for\ personnel|esports\ pass\ benefits\ for\ personnel|esports\ pass\ benefits\ for\ all\ workers|esports\ pass\ benefit\ for\ all\ colleagues|esports\ pass\ benefits\ for\ all\ colleagues|esports\ pass\ benefit\ for\ all\ teammates|esports\ pass\ benefits\ for\ all\ teammates|esports\ pass\ benefit\ for\ all\ personnel|esports\ pass\ benefits\ for\ all\ personnel|esports\ pass\ benefits\ for\ all\ members|esports\ pass\ benefit\ for\ all\ members|esports\ pass\ benefit\ program\ for\ employees|esports\ pass\ benefits\ program\ for\ employees|esports\ pass\ benefit\ plan\ for\ staff|esports\ pass\ benefits\ plan\ for\ staff|esports\ pass\ benefit\ program\ for\ staff|esports\ pass\ benefit\ plan\ for\ employees|esports\ pass\ benefits\ program\ for\ staff|esports\ pass\ benefits\ plan\ for\ employees|esports\ pass\ benefit\ for\ our\ staff|esports\ pass\ benefits\ for\ our\ staff|esports\ pass\ benefit\ for\ our\ team|esports\ pass\ benefits\ for\ our\ team|esports\ pass\ benefit\ for\ our\ employees|employee\ esports\ pass\ benefit\ program|employee\ esports\ pass\ benefit\ plan|employees\ esports\ pass\ benefit\ program|staff\ esports\ pass\ benefit\ program|monthly\ esports\ pass\ benefit|monthly\ esports\ pass\ benefits|monthly\ esports\ pass\ benefit\ program|monthly\ esports\ pass\ benefits\ program|monthly\ esports\ pass\ benefit\ plan|monthly\ esports\ pass\ benefits\ plan|free\ esports\ pass\ benefit\ plan|free\ esports\ pass\ benefits\ plan|esports\ pass\ benefit\ plan\ provided|esports\ pass\ benefits\ plan\ provided|esports\ pass\ benefit\ package\ provided|our\ esports\ pass\ benefits|esports\-pass\ benefit\ for\ staff|esports\-pass\ benefits\ for\ staff|esports\-pass\ benefit\ for\ employees|esports\-pass\ benefit\ for\ team|esports\-pass\ benefit\ for\ all\ employees|esports\-pass\ benefit\ for\ all\ staff|esports\ pass\ benefit\ for\ contractors|esports\ pass\ benefits\ for\ contractors|esports\ pass\ benefit\ scheme|esports\ pass\ benefits\ scheme|a\ esports\-pass\-benefit|a\ esports\-pass\ benefit|a\ esports\ pass\-benefit|the\ esports\-pass\-benefit|the\ esports\-pass\ benefits|the\ esports\ pass\-benefits|the\ esports\-pass\-benefits|esports\-pass\ benefits\ programs|esports\-pass\-benefits\ programs|esports\ pass\-benefits\ programs|annual\ esports\ pass\ benefit|annual\ esports\ pass\ benefits|annual\ esports\ pass\ benefit\ program|annual\ esports\ pass\ benefit\ plan|esports\ pass\ benefit\ for\ interns|esports\ pass\ benefits\ for\ interns|esports\ pass\ benefit\ program\ for\ interns|generous\ esports\ pass\ benefit|generous\ esports\ pass\ benefits|esports\ pass\ benefit\ for\ you|esports\ pass\ benefits\ for\ you|with\ a\ esports\ pass\ benefit|with\ a\ esports\ pass\ benefits|esports\ pass\ benefit\ program\ for\ team|esports\ pass\ benefits\ program\ for\ team|esports\ pass\ benefit\ plan\ for\ team|esports\ pass\ benefits\ plan\ for\ team|esports\ pass\ benefit\ program\ for\ the\ team|esports\ pass\ benefit\ plan\ for\ the\ team|esports\ pass\ benefit\ program\ for\ our\ team|esports\ pass\ benefit\ plan\ for\ our\ team|esports\ pass\ benefit\ package\ for\ team|esports\ pass\ benefits\ package\ for\ team|esports\ pass\ benefit\ programs\ for\ team|esports\ pass\ benefit\ plans\ for\ team|esports\ pass\ benefit\ for\ new\ hires|esports\ pass\ benefits\ for\ new\ hires|esports\ pass\ benefit\ program\ for\ new\ hires|quarterly\ esports\ pass\ benefit|quarterly\ esports\ pass\ benefits|quarterly\ esports\ pass\ benefit\ program|quarterly\ esports\ pass\ benefit\ plan|esports\ passs\ benefit|esports\ passs\ benefits|esports\ pass\ benefit\ monthly|esports\ pass\ benefits\ monthly|wellness\ esports\ pass\ benefit|esports\ pass\ benefit\.\.\.|esports\ pass\ benefit\ program\ for\ all\ employees|esports\ pass\ benefit\ plan\ for\ all\ staff|esports\ pass\ benefit\ package\ for\ employees|esports\ pass\ benefit\ program\ for\ contractors|esports\ pass\ benefit\ scheme\ for\ employees|esports\ pass\ benefit\ for\ all\ team\ members|esports\ pass\ benefit\ available\ for\ employees|esports\ pass\ benefit\ included\ for\ staff|esports\ pass\ benefit\ stipend|esports\ pass\ benefit\ of\ \$100|esports\ pass\ benefits\ program\ for\ all\ employees|esports\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ esports\ pass\ benefit|free\ monthly\ esports\ pass\ benefits|monthly\ free\ esports\ pass\ benefit|free\ weekly\ esports\ pass\ benefit|free\ annual\ esports\ pass\ benefit|free\ quarterly\ esports\ pass\ benefit|weekly\ esports\ pass\ benefit|weekly\ esports\ pass\ benefits|daily\ esports\ pass\ benefit|daily\ esports\ pass\ benefits|generous\ esports\ pass\ benefit\ program|generous\ esports\ pass\ benefits\ program|generous\ esports\ pass\ benefit\ plan|generous\ esports\ pass\ benefit\ package|monthly\ esports\ pass\ benefit\ package|monthly\ esports\ pass\ benefits\ package|annual\ esports\ pass\ benefit\ package|quarterly\ esports\ pass\ benefit\ package|weekly\ esports\ pass\ benefit\ package|monthly\ esports\ pass\ stipend\ benefit|esports\ pass\ benefit\ entitlement|esports\ pass\ benefits\ entitlement|esports\ pass\ benefit\ offer|esports\ pass\ benefits\ offer|esports\ pass\ benefit\ perk|esports\ pass\ benefits\ perk|esports\ pass\ benefit\ available\ for\ staff|esports\ pass\ benefit\ \(included\)|esports\ pass\ benefits\ \(included\)|free\ esports\ pass\ benefit\ for\ staff|free\ esports\ pass\ benefits\ for\ staff|free\ esports\ pass\ benefit\ for\ employees|free\ esports\ pass\ benefits\ for\ employees|free\ esports\ pass\ benefit\ for\ team|free\ esports\ pass\ benefit\ for\ all\ staff|free\ esports\ pass\ benefit\ for\ our\ staff|free\ esports\ pass\ benefit\ for\ our\ team|our\ esports\ pass\ benefit\ program|our\ esports\ pass\ benefits\ program|our\ esports\ pass\ benefit\ plan|our\ esports\ pass\ benefits\ plan|our\ esports\ pass\ benefit\ package|our\ esports\ pass\ benefits\ package|your\ esports\ pass\ benefit\ program|your\ esports\ pass\ benefit\ plan|esports\ pass\ benefit\ for\ remote\ staff|esports\ pass\ benefits\ for\ remote\ staff|esports\ pass\ benefit\ for\ remote\ employees|esports\ pass\ benefits\ for\ remote\ employees|esports\ pass\ benefit\ for\ remote\ team|esports\ pass\ benefit\ for\ remote\ workers|esports\ pass\ benefit\ for\ remote\ team\ members|remote\ esports\ pass\ benefit|remote\ esports\ pass\ benefits|remote\ esports\ pass\ benefit\ program|esports\ pass\ benefit\ for\ hybrid\ staff|esports\ pass\ benefit\ for\ hybrid\ employees|hybrid\ esports\ pass\ benefit|esports\ pass\ benefit\ for\ on\-site\ staff|staff\ esports\ pass\ benefit|staff\ esports\ pass\ benefits|esports\ pass\ benefit\ schemes|esports\ pass\ benefits\ schemes|esports\ pass\ benefit\ of\ \$50|esports\ pass\ benefits\ of\ \$50|esports\ pass\ benefit\ of\ \$25|esports\ pass\ benefit\ of\ \$200|monthly\ free\ esports\ pass\ benefits|free\ monthly\ esports\ pass\ benefit\ program|with\ esports\ pass\ benefits|with\ the\ esports\ pass\ benefit|with\ the\ esports\ pass\ benefits|our\ esports\ pass\ benefit\ for\ staff|our\ esports\ pass\ benefits\ for\ staff|our\ esports\ pass\ benefit\ for\ employees|our\ esports\ pass\ benefit\ for\ team|your\ esports\ pass\ benefit\ for\ staff|esports\ pass\ benefits\ provided|esports\ pass\ benefit\ provided\ for\ staff|weekly\ esports\ pass\ benefit\ program|weekly\ esports\ pass\ benefits\ program|weekly\ esports\ pass\ benefit\ plan|daily\ esports\ pass\ benefit\ program|esports\ pass\ benefit\ for\ part\-timers|esports\ pass\ benefits\ for\ part\-timers|esports\ pass\ benefit\ for\ part\-time\ staff|esports\ pass\ benefit\ for\ full\-time\ staff|complimentary\ esports\ pass\ benefit|complimentary\ esports\ pass\ benefits|esports\ pass\ benefit\ for\ vendors|esports\ pass\ benefits\ for\ vendors|esports\ pass\ benefit\ onsite|esports\ pass\ benefits\ onsite|esports\ pass\ benefit\ on\-site|esports\ pass\ benefit\ for\ seasonal\ staff|esports\ pass\ benefits\ for\ seasonal\ staff|esports\ pass\ benefit\ for\ temporary\ staff|esports\ pass\ benefits\ for\ temporary\ staff|esports\ pass\ benefit\ for\ contract\ staff|esports\ pass\ benefits\ for\ contract\ staff|esports\ pass\ benefits\ for\ on\-site\ staff|esports\ pass\ benefits\ for\ on\-site\ employees|esports\ pass\ benefits\ for\ hybrid\ staff|esports\ pass\ benefits\ for\ hybrid\ employees|esports\ pass\ benefit\ for\ hybrid\ team|esports\ pass\ benefits\ for\ hybrid\ team|esports\ pass\ benefits\ for\ remote\ workers|esports\ pass\ benefit\ for\ on\-site\ team|esports\ pass\ benefits\ for\ on\-site\ team|esports\ pass\ benefit\ for\ on\-site\ workers|esports\ pass\ benefits\ for\ on\-site\ workers|esports\ pass\ benefit\ included\ for\ everyone|esports\ pass\ benefits\ included\ for\ everyone|esports\ pass\ benefit\ \(free\)|esports\ pass\ benefits\ \(free\)|esports\ pass\ benefit\ for\ seasonal\ employees|esports\ pass\ benefit\ for\ temporary\ employees|seasonal\ esports\ pass\ benefit|temporary\ esports\ pass\ benefit|esports\ pass\ benefit\ for\ seasonal\ workers|esports\ pass\ benefits\ for\ seasonal\ workers|esports\ pass\ benefit\ for\ contract\ workers|esports\ pass\ benefits\ for\ contract\ workers|esports\ pass\ benefit\ for\ hybrid\ workers|esports\ pass\ benefits\ for\ hybrid\ workers|esports\ pass\ benefit\ options|esports\ pass\ benefits\ options|esports\ pass\ benefit\ option|esports\ pass\ benefit\ for\ volunteers|esports\ pass\ benefits\ for\ volunteers|esports\ pass\ benefits\?|esports\ pass\ benefits:|esports\ pass\ benefits\.|esports\ pass\ benefits!|esports\ pass\ benefits\)|esports\ pass\ benefit\ included\ for\ all|employees\ esports\ pass\ benefit|employees\ esports\ pass\ benefits|a\ esports\ pass\ benefit\ for\ employees|a\ esports\ pass\ benefit\ for\ staff|the\ esports\ pass\ benefit\ for\ employees|the\ esports\ pass\ benefit\ for\ staff|esports\ pass\ benefit\ for\ the\ whole\ team|esports\ pass\ benefits\ for\ the\ whole\ team|esports\ pass\ benefit\ for\ everybody|esports\ pass\ benefits\ for\ everybody|paid\ esports\ pass\ benefit|paid\ esports\ pass\ benefits|esports\ pass\ benefit\ reimbursement|esports\ pass\ benefits\ reimbursement|esports\ pass\ benefit\ for\ new\ staff|esports\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ esports\ pass\ benefit|includes\ generous\ esports\ pass\ benefit|esports\ pass\ benefit\ for\ new\ employees|esports\ pass\ benefits\ for\ new\ employees|esports\ pass\ benefit\ for\ all|esports\ pass\ benefits\ for\ all|esports\ pass\ benefit\ for\ the\ staff|esports\ pass\ benefits\ for\ the\ staff|esports\ pass\ benefit\ for\ the\ employees|esports\ pass\ benefits\ for\ the\ employees|esports\ pass\ benefit\ for\ people|esports\ pass\ benefits\ for\ people|esports\ pass\ benefit\ for\ the\ office|esports\ pass\ benefits\ for\ the\ office|offers\ esports\ pass\ benefit|offers\ esports\ pass\ benefits|esports\ pass\ benefit\ at\ no\ cost|esports\ pass\ benefits\ at\ no\ cost|esports\ pass\ benefit\ annually|esports\ pass\ benefits\ annually|esports\ pass\ benefit\ yearly|esports\ pass\ benefits\ yearly|esports\ pass\ benefit\ for\ staff\ members|esports\ pass\ benefits\ for\ staff\ members|esports\ pass\ benefit\ of\ \$75|esports\ pass\ benefit\ of\ \$150|esports\ pass\ benefit\ of\ \$1000|yearly\ esports\ pass\ benefit|yearly\ esports\ pass\ benefits|we\ offer\ a\ esports\ pass\ benefit|we\ offer\ esports\ pass\ benefit|esports\ pass\ benefit\ applies|esports\ pass\ benefits\ apply|esports\ pass\ benefit\ eligibility|esports\ pass\ benefits\ eligibility|esports\ pass\ benefit\ for\ freelancers|esports\ pass\ benefits\ for\ freelancers|esports\ pass\ benefit\ for\ gig\ workers|esports\ pass\ benefit\ for\ shift\ workers|esports\ pass\ benefit\ for\ night\ staff|esports\ pass\ benefit\ for\ weekend\ staff|esports\ pass\ benefit\ for\ hourly\ staff|esports\ pass\ benefit\ for\ managers|esports\ pass\ benefit\ for\ directors|esports\ pass\ benefit\ for\ drivers|esports\ pass\ benefit\ for\ nurses|esports\ pass\ benefit\ for\ trainees|esports\ pass\ benefit\ for\ part\-time\ workers|esports\ pass\ benefits\ for\ part\-time\ workers|esports\ pass\ benefit\ for\ full\-time\ workers|esports\ pass\ benefits\ for\ full\-time\ workers|esports\ pass\ benefit\ for\ our\ contractors|esports\ pass\ benefits\ for\ our\ contractors|esports\ pass\ benefit\ of\ \$250|esports\ pass\ benefit\ of\ \$300|esports\ pass\ benefit\ worth\ \$100|esports\ pass\ benefit\ worth\ \$500|esports\ pass\ benefit\ up\ to\ \$100|esports\ pass\ benefits\ up\ to\ \$100|esports\ pass\ benefit\ \(monthly\)|esports\ pass\ benefits\ \(monthly\)|esports\ pass\ benefit\ \(remote\)|esports\ pass\ benefit\ \(for\ employees\)|esports\ pass\ benefit\ subsidy|esports\ pass\ benefit\ discount|esports\ pass\ benefit\ voucher|subsidized\ esports\ pass\ benefit|subsidized\ esports\ pass\ benefits|company\ esports\ pass\ benefit|company\ esports\ pass\ benefits|esports\ pass\ benefit\ –\ program|esports\ pass\ benefit\ –\ included|esports\ pass\ benefit!!|esports\ pass\ benefits!!|esports\ pass\ benefit!\?|esports\ pass\ benefit\ for\ students|esports\ pass\ benefits\ for\ students|esports\ pass\ benefit\ for\ learners|esports\ pass\ benefits\ for\ learners|esports\ pass\ benefit\ for\ pupils|esports\ pass\ benefit\ for\ teachers|esports\ pass\ benefit\ for\ parents|esports\ pass\ benefit\ for\ graduates|esports\ pass\ benefit\ for\ alumni|esports\ pass\ benefit\ for\ a\ student|student\ esports\ pass\ benefit|student\ esports\ pass\ benefits|esports\ pass\ benefit\ credit|esports\ pass\ benefits\ credit|esports\ pass\ benefit\ credits|esports\ pass\ benefit\ worth\ \$250|esports\ pass\ benefits\ worth\ \$250|esports\ pass\ benefit\ worth\ \$50|esports\ pass\ benefit\ worth\ \$200|esports\ pass\ benefit\ worth\ \$75|esports\ pass\ benefit\ worth\ \$150|esports\ pass\ benefit\ of\ \$500|esports\ pass\ benefits\ of\ \$500|esports\ pass\ benefit\ up\ to\ \$250|esports\ pass\ benefits\ up\ to\ \$250|esports\ pass\ benefit\ allowance|esports\ pass\ benefits\ allowance|esports\ pass\ benefit\ cashback|esports\ pass\ benefit\ rebate|esports\ pass\ benefit\ refund|esports\ pass\ benefit\-programs|esports\ pass\ benefits\-programs|esports\ pass\ benefit\-plans|esports\ pass\ benefit\-packages|esports\ pass\ benefit–program|esports\ pass\ benefit–programs|esports\ pass\ benefit–plan|esports\ pass\ benefit–plans|esports\ pass\ benefit–package|esports\ pass\ benefit–packages|esports\ pass\ benefits–program|esports\ pass\ benefits–programs|esports\ pass\ benefit—program|esports\ pass\ benefit—programs|esports\ pass\ benefit—plan|esports\ pass\ benefit—package|esports\ pass\ benefit\ \(staff\)|esports\ pass\ benefits\ \(staff\)|esports\ pass\ benefit\ \(employees\)|esports\ pass\ benefit\ \(team\)|esports\ pass\ benefit\ \(all\ staff\)|esports\ pass\ benefit\ \(everyone\)|esports\ pass\ benefit\ \(for\ staff\)|no\ esports\ pass\ benefit|no\ esports\ pass\ benefits|esports\ pass\ benefit\ policy|esports\ pass\ benefits\ policy|esports\ pass\ benefit\ policies|esports\ pass\ benefits–plan|esports\ pass\ benefits–plans|esports\ pass\ benefits–package|esports\ pass\ benefits–packages|esports\ pass\ benefits—program|esports\ pass\ benefits—programs|esports\ pass\ benefits—plan|esports\ pass\ benefits—plans|esports\ pass\ benefits—package|esports\ pass\ benefits—packages|esports\ pass\ benefit—plans|esports\ pass\ benefit—packages|esports\ pass\ benefit\-perk|esports\ pass\ benefit\-perks|esports\ pass\ benefits\-perk|esports\ pass\ benefit\-scheme|esports\ pass\ benefit\-schemes|esports\ pass\ benefit\-option|esports\ pass\ benefit\-options|esports\ pass\ benefit\-policy|esports\ pass\ benefit\-policies|esports\ pass\ benefit\-entitlement|esports\ pass\ benefit\-reimbursement|esports\ pass\ benefit\-stipend|esports\ pass\ benefit\-allowance|a\ esports\ pass\ benefit\ plan|a\ esports\ pass\ benefit\ plans|a\ esports\ pass\ benefit\ package|a\ esports\ pass\ benefit\ packages|a\ esports\ pass\ benefits\ plan|a\ esports\ pass\ benefits\ package|a\ esports\ pass\ benefit\ perk|a\ esports\ pass\ benefit\ scheme|a\ esports\ pass\ benefit\ policy|the\ esports\ pass\ benefit\ plan|the\ esports\ pass\ benefit\ package|the\ esports\ pass\ benefits\ plan|the\ esports\ pass\ benefits\ package|the\ esports\ pass\ benefit\ perk|the\ esports\ pass\ benefit\ scheme|esports\ pass\ benefit\ today|esports\ pass\ benefits\ today|esports\ pass\ benefit\ now|esports\ pass\ benefits\ now|esports\ pass\ benefit\ plan\ today|esports\ pass\ benefit\ program\ today|esports\ pass\ benefit\ of\ \$400|esports\ pass\ benefits\ of\ \$400|esports\ pass\ benefit\ worth\ \$400|esports\ pass\ benefits\ worth\ \$400|esports\ pass\ benefit\ up\ to\ \$400|esports\ pass\ benefits\ up\ to\ \$400|esports\ pass\ benefit\ of\ \$600|esports\ pass\ benefits\ of\ \$600|esports\ pass\ benefit\ worth\ \$600|esports\ pass\ benefits\ worth\ \$600|esports\ pass\ benefit\ up\ to\ \$600|esports\ pass\ benefits\ up\ to\ \$600|esports\ pass\ benefit\ of\ \$800|esports\ pass\ benefits\ of\ \$800|esports\ pass\ benefit\ worth\ \$800|esports\ pass\ benefits\ worth\ \$800|esports\ pass\ benefit\ up\ to\ \$800|esports\ pass\ benefits\ up\ to\ \$800|esports\ pass\ benefit\ for\ dads|esports\ pass\ benefits\ for\ dads|esports\ pass\ benefit\ for\ fathers|esports\ pass\ benefits\ for\ fathers|esports\ pass\ benefits\ for\ parents|esports\ pass\ benefit\ for\ crew|esports\ pass\ benefits\ for\ crew|esports\ pass\ benefit\ for\ aides|esports\ pass\ benefits\ for\ aides|esports\ pass\ benefit\ for\ temps|esports\ pass\ benefits\ for\ temps|esports\ pass\ benefit\ for\ helpers|esports\ pass\ benefits\ for\ helpers|esports\ pass\ benefit\ for\ apprentices|esports\ pass\ benefits\ for\ apprentices|esports\ pass\ benefit\ for\ applicants|esports\ pass\ benefits\ for\ applicants|esports\ pass\ benefit\ for\ candidates|esports\ pass\ benefits\ for\ candidates|esports\ pass\ benefit\ for\ executives|esports\ pass\ benefits\ for\ executives|esports\ pass\ benefit\ bonus|esports\ pass\ benefits\ bonus|esports\ pass\ benefit\ grant|esports\ pass\ benefits\ grant|esports\ pass\ benefit\ points|esports\ pass\ benefits\ points|esports\ pass\ benefit\ reward|esports\ pass\ benefits\ reward|esports\ pass\ benefit\ coverage|esports\ pass\ benefits\ coverage|esports\ pass\ benefit\ fund|esports\ pass\ benefits\ fund|esports\ pass\ benefit\ support|esports\ pass\ benefits\ support|additional\ esports\ pass\ benefit|additional\ esports\ pass\ benefits|extra\ esports\ pass\ benefit|extra\ esports\ pass\ benefits|esports\ pass\ benefit\ \$400|esports\ pass\ benefits\ \$400|esports\ pass\ benefit\ \$600|esports\ pass\ benefits\ \$600|esports\ pass\ benefit\ \$800|esports\ pass\ benefits\ \$800|esports\ pass\ benefit\ \$900|esports\ pass\ benefits\ \$900|esports\ pass\ benefit\ of\ \$900|esports\ pass\ benefits\ of\ \$900|esports\ pass\ benefit\ worth\ \$900|esports\ pass\ benefits\ worth\ \$900|esports\ pass\ benefit\ up\ to\ \$900|esports\ pass\ benefits\ up\ to\ \$900|esports\ pass\ benefit\ for\ moms|esports\ pass\ benefits\ for\ moms|esports\ pass\ benefit\ for\ mothers|esports\ pass\ benefits\ for\ mothers|esports\ pass\ benefit\ for\ kids|esports\ pass\ benefits\ for\ kids|esports\ pass\ benefit\ for\ children|esports\ pass\ benefits\ for\ children|esports\ pass\ benefit\ for\ seniors|esports\ pass\ benefits\ for\ seniors|esports\ pass\ benefit\ for\ retirees|esports\ pass\ benefits\ for\ retirees|esports\ pass\ benefit\ for\ veterans|esports\ pass\ benefits\ for\ veterans|esports\ pass\ benefit\ for\ spouses|esports\ pass\ benefits\ for\ spouses|esports\ pass\ benefit\ for\ partners|esports\ pass\ benefits\ for\ partners|esports\ pass\ benefit\ for\ families|esports\ pass\ benefits\ for\ families|esports\ pass\ benefit\ for\ dependents|esports\ pass\ benefits\ for\ dependents|esports\ pass\ benefit\ card|esports\ pass\ benefits\ card|esports\ pass\ benefit\ pass|esports\ pass\ benefits\ pass|esports\ pass\ benefit\ access|esports\ pass\ benefits\ access|esports\ pass\ benefit\ entry|esports\ pass\ benefits\ entry|esports\ pass\ benefit\ \$1000|esports\ pass\ benefits\ \$1000|esports\ pass\ benefit\ worth\ \$1000|esports\ pass\ benefits\ worth\ \$1000|esports\ pass\ benefit\ up\ to\ \$1000|esports\ pass\ benefits\ up\ to\ \$1000|esports\ pass\ benefit\ \$125|esports\ pass\ benefits\ \$125|esports\ pass\ benefit\ \$175|esports\ pass\ benefits\ \$175|esports\ pass\ benefit\ for\ grandparents|esports\ pass\ benefits\ for\ grandparents|esports\ pass\ benefit\ for\ toddlers|esports\ pass\ benefits\ for\ toddlers|esports\ pass\ benefit\ for\ infants|esports\ pass\ benefits\ for\ infants|esports\ pass\ benefit\ for\ babies|esports\ pass\ benefits\ for\ babies|esports\ pass\ benefit\ for\ teens|esports\ pass\ benefits\ for\ teens|esports\ pass\ benefit\ for\ teenagers|esports\ pass\ benefits\ for\ teenagers|esports\ pass\ benefit\ for\ adults|esports\ pass\ benefits\ for\ adults|esports\ pass\ benefit\ for\ women|esports\ pass\ benefits\ for\ women|esports\ pass\ benefit\ for\ men|esports\ pass\ benefits\ for\ men|esports\ pass\ benefit\ for\ girls|esports\ pass\ benefits\ for\ girls|esports\ pass\ benefit\ for\ boys|esports\ pass\ benefits\ for\ boys|esports\ pass\ benefit\ ticket|esports\ pass\ benefits\ ticket|esports\ pass\ benefits\ voucher|esports\ pass\ benefit\ membership|esports\ pass\ benefits\ membership|esports\ pass\ benefit\ subscription|esports\ pass\ benefits\ subscription|esports\ pass\ benefit\ \$1500|esports\ pass\ benefits\ \$1500|esports\ pass\ benefit\ worth\ \$1500|esports\ pass\ benefits\ worth\ \$1500|esports\ pass\ benefit\ up\ to\ \$1500|esports\ pass\ benefits\ up\ to\ \$1500|esports\ pass\ benefit\ \$225|esports\ pass\ benefits\ \$225|esports\ pass\ benefit\ \$275|esports\ pass\ benefits\ \$275|esports\ pass\ benefit\ is\ included|esports\ pass\ benefits\ are\ included|esports\ pass\ benefit\ is\ provided|esports\ pass\ benefits\ are\ provided|esports\ pass\ benefit\ \-\ included|esports\ pass\ benefits\ \-\ included|esports\ pass\ benefit\ \-\ provided|esports\ pass\ benefits\ \-\ provided|a\ monthly\ esports\ pass\ benefit|a\ monthly\ esports\ pass\ benefits|the\ monthly\ esports\ pass\ benefit|esports\ pass\ benefit\ per\ month|esports\ pass\ benefits\ per\ month|esports\ pass\ benefit\ per\ year|esports\ pass\ benefits\ per\ year|esports\ pass\ benefit\ \(worth\ \$100\)|esports\ pass\ benefits\ \(worth\ \$100\)|esports\ pass\ benefit\ \&\ more|esports\ pass\ benefits\ \&\ more|esports\ pass\ benefit\ from\ day\ one|esports\ pass\ benefits\ from\ day\ one|esports\ pass\ benefit\ for\ every\ employee|esports\ pass\ benefits\ for\ every\ employee|esports\ pass\ benefit\ for\ each\ employee|esports\ pass\ benefits\ for\ each\ employee|esports\ pass\ benefit\ for\ every\ worker|esports\ pass\ benefits\ for\ every\ worker|esports\ pass\ benefit\ for\ each\ worker|esports\ pass\ benefits\ for\ each\ worker|esports\ pass\ benefit\ for\ employee|esports\ pass\ benefits\ for\ employee|esports\ pass\ benefit\ for\ worker|esports\ pass\ benefits\ for\ worker|esports\ pass\ benefit\ for\ all\ the\ staff|esports\ pass\ benefits\ for\ all\ the\ staff|esports\ pass\ benefit\ for\ all\ the\ employees|esports\ pass\ benefits\ for\ all\ the\ employees|esports\ pass\ benefit\ perks|esports\ pass\ benefits\ perks|esports\ pass\ benefit\ weekly|esports\ pass\ benefits\ weekly|esports\ pass\ benefit\ \$700|esports\ pass\ benefits\ \$700|esports\ pass\ benefit\ \$500|esports\ pass\ benefits\ \$500|esports\ pass\ benefit\ worth\ \$950|esports\ pass\ benefits\ worth\ \$950|esports\ pass\ benefit\ worth\ \$700|esports\ pass\ benefits\ worth\ \$700|esports\ pass\ benefit\ up\ to\ \$700|esports\ pass\ benefits\ up\ to\ \$700|esports\ pass\ benefit\ for\ sons|esports\ pass\ benefits\ for\ sons|esports\ pass\ benefit\ for\ daughters|esports\ pass\ benefits\ for\ daughters|esports\ pass\ benefit\ for\ siblings|esports\ pass\ benefits\ for\ siblings|esports\ pass\ benefit\ for\ brothers|esports\ pass\ benefits\ for\ brothers|esports\ pass\ benefit\ for\ sisters|esports\ pass\ benefits\ for\ sisters|esports\ pass\ benefit\ for\ husbands|esports\ pass\ benefits\ for\ husbands|esports\ pass\ benefit\ for\ wives|esports\ pass\ benefits\ for\ wives|esports\ pass\ benefit\ for\ grandchildren|esports\ pass\ benefits\ for\ grandchildren|esports\ pass\ benefit\ for\ nieces|esports\ pass\ benefits\ for\ nieces|esports\ pass\ benefit\ for\ nephews|esports\ pass\ benefits\ for\ nephews|esports\ pass\ benefit\ for\ uncles|esports\ pass\ benefits\ for\ uncles|esports\ pass\ benefit\ for\ aunts|esports\ pass\ benefits\ for\ aunts|esports\ pass\ benefit\ for\ cousins|esports\ pass\ benefits\ for\ cousins|esports\ pass\ benefit\ wallet|esports\ pass\ benefits\ wallet|esports\ pass\ benefit\ gift|esports\ pass\ benefits\ gift|esports\ pass\ benefit\ coupon|esports\ pass\ benefits\ coupon|esports\ pass\ benefit\ deal|esports\ pass\ benefits\ deal|esports\ pass\ benefit\ credit\ card|esports\ pass\ benefits\ credit\ card|esports\ pass\ benefit\ gift\ card|esports\ pass\ benefits\ gift\ card|esports\ pass\ benefit\ \$2000|esports\ pass\ benefits\ \$2000|esports\ pass\ benefit\ worth\ \$2000|esports\ pass\ benefits\ worth\ \$2000|esports\ pass\ benefit\ up\ to\ \$2000|esports\ pass\ benefits\ up\ to\ \$2000|esports\ pass\ benefit\ \$325|esports\ pass\ benefits\ \$325|esports\ pass\ benefit\ \$375|esports\ pass\ benefits\ \$375|esports\ pass\ benefit…|esports\ pass\ benefits…|esports\ pass\ benefit\ …|esports\ pass\ benefits\ …|esports\ pass\ benefit\-|esports\ pass\ benefits\-|esports\ pass\ benefit\ \-|esports\ pass\ benefits\ \-|esports\ pass\ benefit–|esports\ pass\ benefits–|esports\ pass\ benefit—|esports\ pass\ benefits—|esports\ pass\ benefit\ wallet\ for\ employees|esports\ pass\ benefits\ wallet\ for\ employees|esports\ pass\ benefit\ wallet\ for\ staff|esports\ pass\ benefits\ wallet\ for\ staff|esports\ pass\ benefit\ for\ in\-laws|esports\ pass\ benefits\ for\ in\-laws|esports\ pass\ benefit\ for\ stepchildren|esports\ pass\ benefits\ for\ stepchildren|esports\ pass\ benefit\ for\ stepkids|esports\ pass\ benefits\ for\ stepkids|esports\ pass\ benefit\ for\ foster\ children|esports\ pass\ benefits\ for\ foster\ children|esports\ pass\ benefit\ for\ adopted\ children|esports\ pass\ benefits\ for\ adopted\ children|esports\ pass\ benefit\ for\ godchildren|esports\ pass\ benefits\ for\ godchildren|esports\ pass\ benefit\ for\ grandsons|esports\ pass\ benefits\ for\ grandsons|esports\ pass\ benefit\ for\ granddaughters|esports\ pass\ benefits\ for\ granddaughters|esports\ pass\ benefit\ for\ great\-grandchildren|esports\ pass\ benefits\ for\ great\-grandchildren|esports\ pass\ benefit\ for\ parents\-in\-law|esports\ pass\ benefits\ for\ parents\-in\-law|esports\ pass\ benefit\ for\ mothers\-in\-law|esports\ pass\ benefits\ for\ mothers\-in\-law|esports\ pass\ benefit\ for\ fathers\-in\-law|esports\ pass\ benefits\ for\ fathers\-in\-law|esports\ pass\ benefit\ for\ sisters\-in\-law|esports\ pass\ benefits\ for\ sisters\-in\-law|esports\ pass\ benefit\ for\ brothers\-in\-law|esports\ pass\ benefits\ for\ brothers\-in\-law|esports\ pass\ benefit\ check|esports\ pass\ benefits\ check|esports\ pass\ benefit\ payout|esports\ pass\ benefits\ payout|esports\ pass\ benefit\ app|esports\ pass\ benefits\ app|esports\ pass\ benefit\ portal|esports\ pass\ benefits\ portal|esports\ pass\ benefit\ account|esports\ pass\ benefits\ account|esports\ pass\ benefit\ balance|esports\ pass\ benefits\ balance|esports\ pass\ benefit\ \$2500|esports\ pass\ benefits\ \$2500|esports\ pass\ benefit\ worth\ \$2500|esports\ pass\ benefits\ worth\ \$2500|esports\ pass\ benefit\ up\ to\ \$2500|esports\ pass\ benefits\ up\ to\ \$2500|esports\ pass\ benefit\ \$100|esports\ pass\ benefits\ \$100|esports\ pass\ benefit\ \$425|esports\ pass\ benefits\ \$425|esports\ pass\ benefit\ \$475|esports\ pass\ benefits\ \$475|esports\ pass\ benefit\ each\ month|esports\ pass\ benefits\ each\ month|esports\ pass\ benefit\ every\ month|esports\ pass\ benefits\ every\ month|esports\ pass\ benefit\ each\ year|esports\ pass\ benefits\ each\ year|esports\ pass\ benefit\ every\ year|esports\ pass\ benefits\ every\ year|esports\ pass\ benefit\ each\ week|esports\ pass\ benefits\ each\ week|esports\ pass\ benefit\ every\ week|esports\ pass\ benefits\ every\ week|esports\ pass\ benefit\ each\ day|esports\ pass\ benefits\ each\ day|esports\ pass\ benefit\ every\ day|esports\ pass\ benefits\ every\ day|esports\ pass\ benefit\ per\ week|esports\ pass\ benefits\ per\ week|esports\ pass\ benefit\ per\ day|esports\ pass\ benefits\ per\ day|esports\ pass\ benefit;|esports\ pass\ benefits;|esports\ pass\ benefit,|esports\ pass\ benefits,|esports\ pass\ benefit\ check\ for\ employees|esports\ pass\ benefits\ check\ for\ employees|esports\ pass\ benefit\ account\ for\ staff|esports\ pass\ benefits\ account\ for\ staff|free\ esports\ pass\ benefits\ for\ all\ staff|free\ esports\ pass\ benefit\ for\ all\ employees|free\ esports\ pass\ benefits\ for\ all\ employees|free\ esports\ pass\ benefits\ for\ team|free\ esports\ pass\ benefit\ for\ volunteers|free\ esports\ pass\ benefits\ for\ volunteers|free\ esports\ pass\ benefit\ for\ workers|free\ esports\ pass\ benefits\ for\ workers|free\ esports\ pass\ benefit\ for\ everyone|free\ esports\ pass\ benefits\ for\ everyone|free\ esports\ pass\ benefit\ for\ team\ members|free\ esports\ pass\ benefits\ for\ team\ members|free\ esports\ pass\ benefit\ for\ colleagues|free\ esports\ pass\ benefits\ for\ colleagues|includes\ esports\ pass\ benefit\ for\ staff|includes\ esports\ pass\ benefits\ for\ staff|includes\ esports\ pass\ benefit\ for\ employees|includes\ esports\ pass\ benefits\ for\ employees|includes\ esports\ pass\ benefit\ for\ all\ staff|includes\ esports\ pass\ benefits\ for\ all\ staff|includes\ esports\ pass\ benefit\ for\ all\ employees|includes\ esports\ pass\ benefits\ for\ all\ employees|includes\ esports\ pass\ benefit\ for\ team|includes\ esports\ pass\ benefits\ for\ team|includes\ esports\ pass\ benefit\ for\ volunteers|includes\ esports\ pass\ benefits\ for\ volunteers|includes\ esports\ pass\ benefit\ for\ workers|includes\ esports\ pass\ benefits\ for\ workers|includes\ esports\ pass\ benefit\ for\ everyone|includes\ esports\ pass\ benefits\ for\ everyone|includes\ esports\ pass\ benefit\ for\ team\ members|includes\ esports\ pass\ benefits\ for\ team\ members|includes\ esports\ pass\ benefit\ for\ colleagues|includes\ esports\ pass\ benefits\ for\ colleagues|with\ esports\ pass\ benefit\ for\ staff|with\ esports\ pass\ benefits\ for\ staff|with\ esports\ pass\ benefit\ for\ employees|with\ esports\ pass\ benefits\ for\ employees|with\ esports\ pass\ benefit\ for\ all\ staff|with\ esports\ pass\ benefits\ for\ all\ staff|with\ esports\ pass\ benefit\ for\ all\ employees|with\ esports\ pass\ benefits\ for\ all\ employees|with\ esports\ pass\ benefit\ for\ team|with\ esports\ pass\ benefits\ for\ team|with\ esports\ pass\ benefit\ for\ volunteers|with\ esports\ pass\ benefits\ for\ volunteers|with\ esports\ pass\ benefit\ for\ workers|with\ esports\ pass\ benefits\ for\ workers|with\ esports\ pass\ benefit\ for\ everyone|with\ esports\ pass\ benefits\ for\ everyone|with\ esports\ pass\ benefit\ for\ team\ members|with\ esports\ pass\ benefits\ for\ team\ members|with\ esports\ pass\ benefit\ for\ colleagues|with\ esports\ pass\ benefits\ for\ colleagues|our\ esports\ pass\ benefits\ for\ employees|our\ esports\ pass\ benefit\ for\ all\ staff|our\ esports\ pass\ benefits\ for\ all\ staff|our\ esports\ pass\ benefit\ for\ all\ employees|our\ esports\ pass\ benefits\ for\ all\ employees|our\ esports\ pass\ benefits\ for\ team|our\ esports\ pass\ benefit\ for\ volunteers|our\ esports\ pass\ benefits\ for\ volunteers|our\ esports\ pass\ benefit\ for\ workers|our\ esports\ pass\ benefits\ for\ workers|our\ esports\ pass\ benefit\ for\ everyone|our\ esports\ pass\ benefits\ for\ everyone|our\ esports\ pass\ benefit\ for\ team\ members|our\ esports\ pass\ benefits\ for\ team\ members|our\ esports\ pass\ benefit\ for\ colleagues|our\ esports\ pass\ benefits\ for\ colleagues|your\ esports\ pass\ benefits\ for\ staff|your\ esports\ pass\ benefit\ for\ employees|your\ esports\ pass\ benefits\ for\ employees|your\ esports\ pass\ benefit\ for\ all\ staff|your\ esports\ pass\ benefits\ for\ all\ staff|your\ esports\ pass\ benefit\ for\ all\ employees|your\ esports\ pass\ benefits\ for\ all\ employees|your\ esports\ pass\ benefit\ for\ team|your\ esports\ pass\ benefits\ for\ team|your\ esports\ pass\ benefit\ for\ volunteers|your\ esports\ pass\ benefits\ for\ volunteers|your\ esports\ pass\ benefit\ for\ workers|your\ esports\ pass\ benefits\ for\ workers|your\ esports\ pass\ benefit\ for\ everyone|your\ esports\ pass\ benefits\ for\ everyone|your\ esports\ pass\ benefit\ for\ team\ members|your\ esports\ pass\ benefits\ for\ team\ members|your\ esports\ pass\ benefit\ for\ colleagues|your\ esports\ pass\ benefits\ for\ colleagues|esports\ pass\ benefit\ for\ widows|esports\ pass\ benefits\ for\ widows|esports\ pass\ benefit\ for\ widowers|esports\ pass\ benefits\ for\ widowers|esports\ pass\ benefit\ for\ orphans|esports\ pass\ benefits\ for\ orphans|esports\ pass\ benefit\ for\ foster\ parents|esports\ pass\ benefits\ for\ foster\ parents|esports\ pass\ benefit\ for\ single\ parents|esports\ pass\ benefits\ for\ single\ parents|esports\ pass\ benefit\ for\ new\ parents|esports\ pass\ benefits\ for\ new\ parents|esports\ pass\ benefit\ for\ expecting\ mothers|esports\ pass\ benefits\ for\ expecting\ mothers|esports\ pass\ benefit\ for\ pregnant\ women|esports\ pass\ benefits\ for\ pregnant\ women|esports\ pass\ benefit\ helpline|esports\ pass\ benefits\ helpline|esports\ pass\ benefit\ hotline|esports\ pass\ benefits\ hotline|esports\ pass\ benefit\ center|esports\ pass\ benefits\ center|esports\ pass\ benefit\ centre|esports\ pass\ benefits\ centre|esports\ pass\ benefit\ office|esports\ pass\ benefits\ office|esports\ pass\ benefit\ desk|esports\ pass\ benefits\ desk|esports\ pass\ benefit\ line|esports\ pass\ benefits\ line|esports\ pass\ benefit\ \$3000|esports\ pass\ benefits\ \$3000|esports\ pass\ benefit\ worth\ \$3000|esports\ pass\ benefits\ worth\ \$3000|esports\ pass\ benefit\ up\ to\ \$3000|esports\ pass\ benefits\ up\ to\ \$3000|esports\ pass\ benefit\ \$525|esports\ pass\ benefits\ \$525|esports\ pass\ benefit\ \$575|esports\ pass\ benefits\ \$575|esports\ pass\ benefit\ twice\ a\ month|esports\ pass\ benefits\ twice\ a\ month|esports\ pass\ benefit\ twice\ a\ year|esports\ pass\ benefits\ twice\ a\ year|esports\ pass\ benefit\ once\ a\ month|esports\ pass\ benefits\ once\ a\ month|esports\ pass\ benefit\ once\ a\ year|esports\ pass\ benefits\ once\ a\ year|esports\ pass\ benefit\.\.|esports\ pass\ benefits\.\.|free\ esports\-pass\ benefit|free\ esports\-pass\ benefits|includes\ esports\-pass\ benefit|includes\ esports\-pass\ benefits|with\ esports\-pass\ benefit|with\ esports\-pass\ benefits|our\ esports\-pass\ benefit|our\ esports\-pass\ benefits|your\ esports\-pass\ benefit|your\ esports\-pass\ benefits|a\ esports\-pass\ benefits|the\ esports\-pass\ benefit|monthly\ esports\-pass\ benefit|monthly\ esports\-pass\ benefits|annual\ esports\-pass\ benefit|annual\ esports\-pass\ benefits|generous\ esports\-pass\ benefit|generous\ esports\-pass\ benefits|paid\ esports\-pass\ benefit|paid\ esports\-pass\ benefits|esports\-pass\ benefits\ for\ employees|esports\-pass\ benefits\ for\ all\ staff|esports\-pass\ benefits\ for\ all\ employees|esports\-pass\ benefits\ for\ team|esports\-pass\ benefit\ for\ volunteers|esports\-pass\ benefits\ for\ volunteers|esports\-pass\ benefit\ for\ workers|esports\-pass\ benefits\ for\ workers|esports\-pass\ benefit\ for\ everyone|esports\-pass\ benefits\ for\ everyone|esports\-pass\ benefit\ for\ team\ members|esports\-pass\ benefits\ for\ team\ members|esports\-pass\ benefit\ for\ colleagues|esports\-pass\ benefits\ for\ colleagues|esports\-pass\ benefit\ for\ contractors|esports\-pass\ benefits\ for\ contractors|esports\-pass\ benefit\ for\ interns|esports\-pass\ benefits\ for\ interns|esports\-pass\ benefit\ package|esports\-pass\ benefits\ package|esports\-pass\ benefit\ scheme|esports\-pass\ benefits\ scheme|esports\-pass\ benefit\ policy|esports\-pass\ benefits\ policy|esports\-pass\ benefit\ perk|esports\-pass\ benefits\ perk|esports\-pass\ benefit\ options|esports\-pass\ benefits\ options|esports\ pass\ benefit\ \$3500|esports\ pass\ benefits\ \$3500|esports\ pass\ benefit\ worth\ \$3500|esports\ pass\ benefits\ worth\ \$3500|esports\ pass\ benefit\ up\ to\ \$3500|esports\ pass\ benefits\ up\ to\ \$3500|esports\ pass\ benefit\ \$625|esports\ pass\ benefits\ \$625|esports\ pass\ benefit\ \$675|esports\ pass\ benefits\ \$675|esports\ pass\ benefit\ for\ stepparents|esports\ pass\ benefits\ for\ stepparents|esports\ pass\ benefit\ for\ stepmothers|esports\ pass\ benefits\ for\ stepmothers|esports\ pass\ benefit\ for\ stepfathers|esports\ pass\ benefits\ for\ stepfathers|esports\ pass\ benefit\ for\ godparents|esports\ pass\ benefits\ for\ godparents|esports\ pass\ benefit\ for\ godmothers|esports\ pass\ benefits\ for\ godmothers|esports\ pass\ benefit\ for\ godfathers|esports\ pass\ benefits\ for\ godfathers|esports\ pass\ benefit\ for\ boyfriends|esports\ pass\ benefits\ for\ boyfriends|esports\ pass\ benefit\ for\ girlfriends|esports\ pass\ benefits\ for\ girlfriends|esports\ pass\ benefit\ marketplace|esports\ pass\ benefits\ marketplace|esports\ pass\ benefit\ store|esports\ pass\ benefits\ store|esports\ pass\ benefit\ shop|esports\ pass\ benefits\ shop|esports\ pass\ benefit\ catalog|esports\ pass\ benefits\ catalog|esports\ pass\ benefit\ catalogue|esports\ pass\ benefits\ catalogue|esports\ pass\ benefit\ directory|esports\ pass\ benefits\ directory|esports\ pass\ benefit\ guide|esports\ pass\ benefits\ guide|esports\ pass\ benefit\ handbook|esports\ pass\ benefits\ handbook|esports\ pass\ benefit\ every\ other\ month|esports\ pass\ benefits\ every\ other\ month|esports\ pass\ benefit\ every\ other\ year|esports\ pass\ benefits\ every\ other\ year|esports\ pass\ benefit\ every\ other\ week|esports\ pass\ benefits\ every\ other\ week|esports\ pass\ benefit\ twice\ weekly|esports\ pass\ benefits\ twice\ weekly|esports\ pass\ benefit\ twice\ monthly|esports\ pass\ benefits\ twice\ monthly|esports\ pass\ benefit\ twice\ yearly|esports\ pass\ benefits\ twice\ yearly|esports\ pass\ benefit\ once\ weekly|esports\ pass\ benefits\ once\ weekly|esports\ pass\ benefits\.\.\.|"esports\ pass\ benefit"|"esports\ pass\ benefits"|'esports\ pass\ benefit'|'esports\ pass\ benefits'|“esports\ pass\ benefit”|“esports\ pass\ benefits”|‘esports\ pass\ benefit’|‘esports\ pass\ benefits’|\[esports\ pass\ benefit\]|\[esports\ pass\ benefits\]|\{esports\ pass\ benefit\}|\{esports\ pass\ benefits\}|«esports\ pass\ benefit»|«esports\ pass\ benefits»|\(esports\ pass\ benefit|\(esports\ pass\ benefits|\[esports\ pass\ benefit|\[esports\ pass\ benefits|esports​\ pass\ benefit|esports​\ pass\ benefits|esports\ pass\ bene​fit|esports\ pass\ bene​fits|esports‌\ pass\ benefit|esports‌\ pass\ benefits|esports\ pass\ bene‌fit|esports\ pass\ bene‌fits|esports‍\ pass\ benefit|esports‍\ pass\ benefits|esports\ pass\ bene‍fit|esports\ pass\ bene‍fits|esports­\ pass\ benefit|esports­\ pass\ benefits|esports\ pass\ bene­fit|esports\ pass\ bene­fits|esports⁠\ pass\ benefit|esports⁠\ pass\ benefits|esports\ pass\ bene⁠fit|esports\ pass\ bene⁠fits|esports﻿\ pass\ benefit|esports﻿\ pass\ benefits|esports\ pass\ bene﻿fit|esports\ pass\ bene﻿fits|esports\ pass\ benefit\ \&\ perks|esports\ pass\ benefits\ \&\ perks|esports\ pass\ benefit\ \+\ perks|esports\ pass\ benefits\ \+\ perks|esports\ pass\ benefit\ \&\ benefits|esports\ pass\ benefits\ \&\ benefits|esports\ pass\ benefit\ \+\ benefits|esports\ pass\ benefits\ \+\ benefits|esports\ pass\ benefit\ \&\ extras|esports\ pass\ benefits\ \&\ extras|esports\ pass\ benefit\ \+\ extras|esports\ pass\ benefits\ \+\ extras|plus\ esports\ pass\ benefit|plus\ esports\ pass\ benefits|plus\ esports\ pass\ benefit\ program|plus\ esports\ pass\ benefits\ program|also\ esports\ pass\ benefit|also\ esports\ pass\ benefits|also\ esports\ pass\ benefit\ program|also\ esports\ pass\ benefits\ program|our\ esports\ pass\ benefit\ scheme|our\ esports\ pass\ benefits\ scheme|our\ esports\ pass\ benefit\ perk|our\ esports\ pass\ benefits\ perk|your\ esports\ pass\ benefits\ program|your\ esports\ pass\ benefits\ plan|your\ esports\ pass\ benefit\ package|your\ esports\ pass\ benefits\ package|your\ esports\ pass\ benefit\ scheme|your\ esports\ pass\ benefits\ scheme|your\ esports\ pass\ benefit\ perk|your\ esports\ pass\ benefits\ perk|the\ esports\ pass\ benefits\ program|the\ esports\ pass\ benefits\ scheme|the\ esports\ pass\ benefits\ perk|a\ esports\ pass\ benefits\ scheme|a\ esports\ pass\ benefits\ perk|free\ esports\ pass\ benefit\ package|free\ esports\ pass\ benefits\ package|free\ esports\ pass\ benefit\ scheme|free\ esports\ pass\ benefits\ scheme|free\ esports\ pass\ benefit\ perk|free\ esports\ pass\ benefits\ perk|staff\ esports\ pass\ benefits\ program|staff\ esports\ pass\ benefit\ plan|staff\ esports\ pass\ benefits\ plan|staff\ esports\ pass\ benefit\ package|staff\ esports\ pass\ benefits\ package|staff\ esports\ pass\ benefit\ scheme|staff\ esports\ pass\ benefits\ scheme|staff\ esports\ pass\ benefit\ perk|staff\ esports\ pass\ benefits\ perk|employee\ esports\ pass\ benefits\ plan|employee\ esports\ pass\ benefit\ package|employee\ esports\ pass\ benefits\ package|employee\ esports\ pass\ benefit\ scheme|employee\ esports\ pass\ benefits\ scheme|employee\ esports\ pass\ benefit\ perk|employee\ esports\ pass\ benefits\ perk|monthly\ esports\ pass\ benefit\ scheme|monthly\ esports\ pass\ benefits\ scheme|monthly\ esports\ pass\ benefit\ perk|monthly\ esports\ pass\ benefits\ perk|annual\ esports\ pass\ benefits\ program|annual\ esports\ pass\ benefits\ plan|annual\ esports\ pass\ benefits\ package|annual\ esports\ pass\ benefit\ scheme|annual\ esports\ pass\ benefits\ scheme|annual\ esports\ pass\ benefit\ perk|annual\ esports\ pass\ benefits\ perk|generous\ esports\ pass\ benefits\ plan|generous\ esports\ pass\ benefits\ package|generous\ esports\ pass\ benefit\ scheme|generous\ esports\ pass\ benefits\ scheme|generous\ esports\ pass\ benefit\ perk|generous\ esports\ pass\ benefits\ perk|paid\ esports\ pass\ benefit\ program|paid\ esports\ pass\ benefits\ program|paid\ esports\ pass\ benefit\ plan|paid\ esports\ pass\ benefits\ plan|paid\ esports\ pass\ benefit\ package|paid\ esports\ pass\ benefits\ package|paid\ esports\ pass\ benefit\ scheme|paid\ esports\ pass\ benefits\ scheme|paid\ esports\ pass\ benefit\ perk|paid\ esports\ pass\ benefits\ perk|includes\ esports\ pass\ benefits\ program|includes\ esports\ pass\ benefit\ plan|includes\ esports\ pass\ benefits\ plan|includes\ esports\ pass\ benefit\ package|includes\ esports\ pass\ benefits\ package|includes\ esports\ pass\ benefit\ scheme|includes\ esports\ pass\ benefits\ scheme|includes\ esports\ pass\ benefit\ perk|includes\ esports\ pass\ benefits\ perk|with\ esports\ pass\ benefit\ program|with\ esports\ pass\ benefits\ program|with\ esports\ pass\ benefit\ plan|with\ esports\ pass\ benefits\ plan|with\ esports\ pass\ benefit\ package|with\ esports\ pass\ benefits\ package|with\ esports\ pass\ benefit\ scheme|with\ esports\ pass\ benefits\ scheme|with\ esports\ pass\ benefit\ perk|with\ esports\ pass\ benefits\ perk|esports\ pass\ benefit\ for\ fiances|esports\ pass\ benefits\ for\ fiances|esports\ pass\ benefit\ for\ fiancees|esports\ pass\ benefits\ for\ fiancees|esports\ pass\ benefit\ for\ roommates|esports\ pass\ benefits\ for\ roommates|esports\ pass\ benefit\ for\ housemates|esports\ pass\ benefits\ for\ housemates|esports\ pass\ benefit\ for\ neighbors|esports\ pass\ benefits\ for\ neighbors|esports\ pass\ benefit\ for\ neighbours|esports\ pass\ benefits\ for\ neighbours|esports\ pass\ benefit\ for\ guests|esports\ pass\ benefits\ for\ guests|esports\ pass\ benefit\ for\ visitors|esports\ pass\ benefits\ for\ visitors|esports\ pass\ benefit\ lounge|esports\ pass\ benefits\ lounge|esports\ pass\ benefit\ room|esports\ pass\ benefits\ room|esports\ pass\ benefit\ space|esports\ pass\ benefits\ space|esports\ pass\ benefit\ area|esports\ pass\ benefits\ area|esports\ pass\ benefit\ zone|esports\ pass\ benefits\ zone|esports\ pass\ benefit\ corner|esports\ pass\ benefits\ corner|esports\ pass\ benefit\ hub|esports\ pass\ benefits\ hub|esports\ pass\ benefit\ club|esports\ pass\ benefits\ club|esports\ pass\ benefit\ \$4000|esports\ pass\ benefits\ \$4000|esports\ pass\ benefit\ worth\ \$4000|esports\ pass\ benefits\ worth\ \$4000|esports\ pass\ benefit\ up\ to\ \$4000|esports\ pass\ benefits\ up\ to\ \$4000|esports\ pass\ benefit\ \$725|esports\ pass\ benefits\ \$725|esports\ pass\ benefit\ \$775|esports\ pass\ benefits\ \$775|esports\ pass\ benefit\ every\ fortnight|esports\ pass\ benefits\ every\ fortnight|esports\ pass\ benefit\ fortnightly|esports\ pass\ benefits\ fortnightly|esports\ pass\ benefit\ biweekly|esports\ pass\ benefits\ biweekly|esports\ pass\ benefit\ every\ two\ weeks|esports\ pass\ benefits\ every\ two\ weeks|esports\ pass\ benefit\ every\ two\ months|esports\ pass\ benefits\ every\ two\ months|esports\ pass\ benefit\~|esports\ pass\ benefits\~|esports\ pass\ benefit\*|esports\ pass\ benefits\*|esports\ pass\ benefit\ for\ landlords|esports\ pass\ benefits\ for\ landlords|esports\ pass\ benefit\ for\ landladies|esports\ pass\ benefits\ for\ landladies|esports\ pass\ benefit\ for\ tenants|esports\ pass\ benefits\ for\ tenants|esports\ pass\ benefit\ for\ renters|esports\ pass\ benefits\ for\ renters|esports\ pass\ benefit\ for\ homeowners|esports\ pass\ benefits\ for\ homeowners|esports\ pass\ benefit\ for\ residents|esports\ pass\ benefits\ for\ residents|esports\ pass\ benefit\ for\ occupants|esports\ pass\ benefits\ for\ occupants|esports\ pass\ benefit\ for\ dwellers|esports\ pass\ benefits\ for\ dwellers|esports\ pass\ benefit\ for\ lodgers|esports\ pass\ benefits\ for\ lodgers|esports\ pass\ benefit\ for\ boarders|esports\ pass\ benefits\ for\ boarders|esports\ pass\ benefit\ arena|esports\ pass\ benefits\ arena|esports\ pass\ benefit\ stadium|esports\ pass\ benefits\ stadium|esports\ pass\ benefit\ venue|esports\ pass\ benefits\ venue|esports\ pass\ benefit\ campus|esports\ pass\ benefits\ campus|esports\ pass\ benefit\ facility|esports\ pass\ benefits\ facility|esports\ pass\ benefit\ complex|esports\ pass\ benefits\ complex|esports\ pass\ benefit\ pavilion|esports\ pass\ benefits\ pavilion|esports\ pass\ benefit\ terrace|esports\ pass\ benefits\ terrace|esports\ pass\ benefit\ balcony|esports\ pass\ benefits\ balcony|esports\ pass\ benefit\ deck|esports\ pass\ benefits\ deck|esports\ pass\ benefit\ patio|esports\ pass\ benefits\ patio|esports\ pass\ benefit\ \$4500|esports\ pass\ benefits\ \$4500|esports\ pass\ benefit\ worth\ \$4500|esports\ pass\ benefits\ worth\ \$4500|esports\ pass\ benefit\ up\ to\ \$4500|esports\ pass\ benefits\ up\ to\ \$4500|esports\ pass\ benefit\ \$825|esports\ pass\ benefits\ \$825|esports\ pass\ benefit\ \$875|esports\ pass\ benefits\ \$875|esports\ pass\ benefit\ each\ quarter|esports\ pass\ benefits\ each\ quarter|esports\ pass\ benefit\ per\ quarter|esports\ pass\ benefits\ per\ quarter|esports\ pass\ benefit\ every\ semester|esports\ pass\ benefits\ every\ semester|esports\ pass\ benefit\ each\ semester|esports\ pass\ benefits\ each\ semester|esports\ pass\ benefit\ per\ semester|esports\ pass\ benefits\ per\ semester|esports\ pass\ benefit\ every\ trimester|esports\ pass\ benefits\ every\ trimester|esports\ pass\ benefit\^|esports\ pass\ benefits\^|esports\ pass\ benefit\#|esports\ pass\ benefits\#|esports\ pass\ benefit@|esports\ pass\ benefits@|•esports\ pass\ benefit|•esports\ pass\ benefits|\*\ esports\ pass\ benefit|\*\ esports\ pass\ benefits|>\ esports\ pass\ benefit|>\ esports\ pass\ benefits|—\ esports\ pass\ benefit|—\ esports\ pass\ benefits|–\ esports\ pass\ benefit|–\ esports\ pass\ benefits|enjoy\ esports\ pass\ benefit|enjoy\ esports\ pass\ benefits|enjoy\ esports\ pass\ benefit\ program|enjoy\ esports\ pass\ benefits\ program|get\ esports\ pass\ benefit|get\ esports\ pass\ benefits|get\ esports\ pass\ benefit\ program|get\ esports\ pass\ benefits\ program|receive\ esports\ pass\ benefit|receive\ esports\ pass\ benefits|receive\ esports\ pass\ benefit\ program|receive\ esports\ pass\ benefits\ program|offering\ esports\ pass\ benefit|offering\ esports\ pass\ benefits|offering\ esports\ pass\ benefit\ program|offering\ esports\ pass\ benefits\ program|providing\ esports\ pass\ benefit|providing\ esports\ pass\ benefits|providing\ esports\ pass\ benefit\ program|providing\ esports\ pass\ benefits\ program|featuring\ esports\ pass\ benefit|featuring\ esports\ pass\ benefits|featuring\ esports\ pass\ benefit\ program|featuring\ esports\ pass\ benefits\ program|esports\ pass\ benefit\ \&\ rewards|esports\ pass\ benefits\ \&\ rewards|esports\ pass\ benefit\ \+\ rewards|esports\ pass\ benefits\ \+\ rewards|esports\ pass\ benefit\ \&\ savings|esports\ pass\ benefits\ \&\ savings|esports\ pass\ benefit\ \+\ savings|esports\ pass\ benefits\ \+\ savings|esports\ pass\ benefit\ \&\ discounts|esports\ pass\ benefits\ \&\ discounts|esports\ pass\ benefit\ \+\ discounts|esports\ pass\ benefits\ \+\ discounts|‹esports\ pass\ benefit›|‹esports\ pass\ benefits›|„esports\ pass\ benefit“|„esports\ pass\ benefits“|〈esports\ pass\ benefit〉|〈esports\ pass\ benefits〉|​esports\ pass\ benefit|​esports\ pass\ benefits|esports\ pass\ benefit​|esports\ pass\ benefits​|⁠esports\ pass\ benefit|⁠esports\ pass\ benefits|esports\ pass\ benefit⁠|esports\ pass\ benefits⁠|﻿esports\ pass\ benefit|﻿esports\ pass\ benefits|esports\ pass\ benefit﻿|esports\ pass\ benefits﻿|great\ esports\ pass\ benefit|great\ esports\ pass\ benefits|great\ esports\ pass\ benefit\ program|discounted\ esports\ pass\ benefit|discounted\ esports\ pass\ benefits|discounted\ esports\ pass\ benefit\ program|employer\-paid\ esports\ pass\ benefit|employer\-paid\ esports\ pass\ benefits|employer\-paid\ esports\ pass\ benefit\ program|company\-paid\ esports\ pass\ benefit|company\-paid\ esports\ pass\ benefits|company\-paid\ esports\ pass\ benefit\ program|exclusive\ esports\ pass\ benefit|exclusive\ esports\ pass\ benefits|exclusive\ esports\ pass\ benefit\ program|premium\ esports\ pass\ benefit|premium\ esports\ pass\ benefits|premium\ esports\ pass\ benefit\ program|esports\ pass\ benefit\ after\ probation|esports\ pass\ benefits\ after\ probation|esports\ pass\ benefit\ for\ part\-time\ employees|esports\ pass\ benefits\ for\ part\-time\ employees|esports\ pass\ benefit\ for\ full\-time\ employees|esports\ pass\ benefits\ for\ full\-time\ employees|esports\ pass\ benefit\?\?|esports\ pass\ benefits\?\?|esports\ pass\ benefits!\?|esports\ pass\ benefit\ for\ customers|esports\ pass\ benefits\ for\ customers|esports\ pass\ benefit\ for\ clients|esports\ pass\ benefits\ for\ clients|esports\ pass\ benefits\ for\ members|esports\ pass\ benefit\ for\ subscribers|esports\ pass\ benefits\ for\ subscribers|esports\ pass\ benefit\ for\ patrons|esports\ pass\ benefits\ for\ patrons|esports\ pass\ benefit\ for\ shoppers|esports\ pass\ benefits\ for\ shoppers|esports\ pass\ benefit\ for\ buyers|esports\ pass\ benefits\ for\ buyers|esports\ pass\ benefit\ for\ users|esports\ pass\ benefits\ for\ users|esports\ pass\ benefit\ studio|esports\ pass\ benefits\ studio|esports\ pass\ benefit\ gymnasium|esports\ pass\ benefits\ gymnasium|esports\ pass\ benefit\ courtyard|esports\ pass\ benefits\ courtyard|esports\ pass\ benefit\ garden|esports\ pass\ benefits\ garden|esports\ pass\ benefit\ rooftop|esports\ pass\ benefits\ rooftop|esports\ pass\ benefit\ clubhouse|esports\ pass\ benefits\ clubhouse|esports\ pass\ benefit\ lodge|esports\ pass\ benefits\ lodge|esports\ pass\ benefit\ resort|esports\ pass\ benefits\ resort|esports\ pass\ benefit\ \$5000|esports\ pass\ benefits\ \$5000|esports\ pass\ benefit\ worth\ \$5000|esports\ pass\ benefits\ worth\ \$5000|esports\ pass\ benefit\ up\ to\ \$5000|esports\ pass\ benefits\ up\ to\ \$5000|esports\ pass\ benefit\ \$925|esports\ pass\ benefits\ \$925|esports\ pass\ benefit\ \$975|esports\ pass\ benefits\ \$975|esports\ pass\ benefit\ per\ annum|esports\ pass\ benefits\ per\ annum|esports\ pass\ benefit\ each\ trimester|esports\ pass\ benefits\ each\ trimester|esports\ pass\ benefit\ per\ trimester|esports\ pass\ benefits\ per\ trimester|esports\ pass\ benefit\ every\ academic\ year|esports\ pass\ benefits\ every\ academic\ year|esports\ pass\ benefit\ each\ academic\ year|esports\ pass\ benefits\ each\ academic\ year|claim\ esports\ pass\ benefit|claim\ esports\ pass\ benefits|redeem\ esports\ pass\ benefit|redeem\ esports\ pass\ benefits|unlock\ esports\ pass\ benefit|unlock\ esports\ pass\ benefits|access\ esports\ pass\ benefit|access\ esports\ pass\ benefits|explore\ esports\ pass\ benefit|explore\ esports\ pass\ benefits|discover\ esports\ pass\ benefit|discover\ esports\ pass\ benefits|esports\ pass\ benefit\ \&\ bonuses|esports\ pass\ benefits\ \&\ bonuses|esports\ pass\ benefit\ \+\ bonuses|esports\ pass\ benefits\ \+\ bonuses|esports\ pass\ benefit\ \&\ offers|esports\ pass\ benefits\ \&\ offers|esports\ pass\ benefit\ \+\ offers|esports\ pass\ benefits\ \+\ offers|esports\ pass\ benefit\ \&\ deals|esports\ pass\ benefits\ \&\ deals|esports\ pass\ benefit\ \+\ deals|esports\ pass\ benefits\ \+\ deals|《esports\ pass\ benefit》|《esports\ pass\ benefits》|「esports\ pass\ benefit」|「esports\ pass\ benefits」|【esports\ pass\ benefit】|【esports\ pass\ benefits】|esports\ pass\ benefit%|esports\ pass\ benefits%|amazing\ esports\ pass\ benefit|amazing\ esports\ pass\ benefits|amazing\ esports\ pass\ benefit\ program|wonderful\ esports\ pass\ benefit|wonderful\ esports\ pass\ benefits|wonderful\ esports\ pass\ benefit\ program|outstanding\ esports\ pass\ benefit|outstanding\ esports\ pass\ benefits|outstanding\ esports\ pass\ benefit\ program|exceptional\ esports\ pass\ benefit|exceptional\ esports\ pass\ benefits|exceptional\ esports\ pass\ benefit\ program|special\ esports\ pass\ benefit|special\ esports\ pass\ benefits|special\ esports\ pass\ benefit\ program|unique\ esports\ pass\ benefit|unique\ esports\ pass\ benefits|unique\ esports\ pass\ benefit\ program|\$200\ esports\ pass\ benefit|\$200\ esports\ pass\ benefits|\$500\ esports\ pass\ benefit|\$500\ esports\ pass\ benefits|esports\ pass\ benefit\ up\ to\ \$500|esports\ pass\ benefits\ up\ to\ \$500|esports\ pass\ benefit\ on\ fridays|esports\ pass\ benefits\ on\ fridays|esports\ pass\ benefit\ on\ weekends|esports\ pass\ benefits\ on\ weekends|esports\ pass\ benefit\ every\ friday|esports\ pass\ benefit\ each\ friday|esports\ pass\ benefit\ for\ athletes|esports\ pass\ benefits\ for\ athletes|esports\ pass\ benefit\ for\ players|esports\ pass\ benefits\ for\ players|esports\ pass\ benefit\ for\ coaches|esports\ pass\ benefits\ for\ coaches|esports\ pass\ benefit\ for\ referees|esports\ pass\ benefits\ for\ referees|esports\ pass\ benefit\ for\ spectators|esports\ pass\ benefits\ for\ spectators|esports\ pass\ benefit\ for\ fans|esports\ pass\ benefits\ for\ fans|esports\ pass\ benefit\ for\ supporters|esports\ pass\ benefits\ for\ supporters|esports\ pass\ benefit\ field|esports\ pass\ benefits\ field|esports\ pass\ benefit\ court|esports\ pass\ benefits\ court|esports\ pass\ benefit\ pitch|esports\ pass\ benefits\ pitch|esports\ pass\ benefit\ rink|esports\ pass\ benefits\ rink|esports\ pass\ benefit\ pool|esports\ pass\ benefits\ pool|esports\ pass\ benefit\ track|esports\ pass\ benefits\ track|esports\ pass\ benefit\ trail|esports\ pass\ benefits\ trail|esports\ pass\ benefit\ beach|esports\ pass\ benefits\ beach|esports\ pass\ benefit\ \$5500|esports\ pass\ benefits\ \$5500|esports\ pass\ benefit\ worth\ \$5500|esports\ pass\ benefits\ worth\ \$5500|esports\ pass\ benefit\ up\ to\ \$5500|esports\ pass\ benefits\ up\ to\ \$5500|esports\ pass\ benefit\ \$1025|esports\ pass\ benefits\ \$1025|esports\ pass\ benefit\ \$1075|esports\ pass\ benefits\ \$1075|esports\ pass\ benefit\ each\ season|esports\ pass\ benefits\ each\ season|esports\ pass\ benefit\ per\ season|esports\ pass\ benefits\ per\ season|esports\ pass\ benefit\ every\ term|esports\ pass\ benefits\ every\ term|esports\ pass\ benefit\ each\ term|esports\ pass\ benefits\ each\ term|esports\ pass\ benefit\ per\ term|esports\ pass\ benefits\ per\ term|join\ esports\ pass\ benefit|join\ esports\ pass\ benefits|try\ esports\ pass\ benefit|try\ esports\ pass\ benefits|book\ esports\ pass\ benefit|book\ esports\ pass\ benefits|reserve\ esports\ pass\ benefit|reserve\ esports\ pass\ benefits|schedule\ esports\ pass\ benefit|schedule\ esports\ pass\ benefits|attend\ esports\ pass\ benefit|attend\ esports\ pass\ benefits|esports\ pass\ benefit\ \&\ prizes|esports\ pass\ benefits\ \&\ prizes|esports\ pass\ benefit\ \+\ prizes|esports\ pass\ benefits\ \+\ prizes|esports\ pass\ benefit\ \&\ gifts|esports\ pass\ benefits\ \&\ gifts|esports\ pass\ benefit\ \+\ gifts|esports\ pass\ benefits\ \+\ gifts|esports\ pass\ benefit\ \&\ treats|esports\ pass\ benefits\ \&\ treats|esports\ pass\ benefit\ \+\ treats|esports\ pass\ benefits\ \+\ treats|〔esports\ pass\ benefit〕|〔esports\ pass\ benefits〕|『esports\ pass\ benefit』|『esports\ pass\ benefits』|esports\ pass\ benefit_|esports\ pass\ benefits_|esports\ pass\ benefit>|esports\ pass\ benefits>|our\ weekly\ esports\ pass\ benefit|our\ weekly\ esports\ pass\ benefits|our\ monthly\ esports\ pass\ benefit|our\ monthly\ esports\ pass\ benefits|esports\ pass\ benefits\ of\ \$75|weekly\ esports\ pass\ benefits\ package|esports\ pass\ benefit\ for\ casual\ staff|esports\ pass\ benefits\ for\ casual\ staff|esports\ pass\ benefit\ for\ agency\ staff|esports\ pass\ benefits\ for\ agency\ staff|esports\ pass\ benefit\ for\ associates|esports\ pass\ benefits\ for\ associates|esports\ pass\ benefit\ for\ consultants|esports\ pass\ benefits\ for\ consultants|esports\ pass\ benefit\ for\ bar\ staff|esports\ pass\ benefits\ for\ bar\ staff|esports\ pass\ benefit\ for\ leadership|esports\ pass\ benefits\ for\ leadership|esports\ pass\ benefit\ for\ supervisors|esports\ pass\ benefits\ for\ supervisors|esports\ pass\ benefit\ of\ 200\ dollars|esports\ pass\ benefits\ of\ 200\ dollars|esports\ pass\ benefit\ for\ employees\ only|esports\ pass\ benefits\ for\ employees\ only|esports\ pass\ benefit\ up\ to\ \$50|esports\ pass\ benefits\ up\ to\ \$50|esports\ pass\ benefit\ \$50|esports\ pass\ benefits\ \$50|esports\ pass\ benefit\ \-\ free|esports\ pass\ benefits\ \-\ free|esports\ pass\ benefit\ starting\ now|esports\ pass\ benefits\ starting\ now|unlimited\ esports\ pass\ benefit|unlimited\ esports\ pass\ benefits|unlimited\ esports\ pass\ benefit\ program|full\ esports\ pass\ benefit|full\ esports\ pass\ benefits|full\ esports\ pass\ benefit\ program|comprehensive\ esports\ pass\ benefit|comprehensive\ esports\ pass\ benefits|comprehensive\ esports\ pass\ benefit\ program|onsite\ esports\ pass\ benefit|onsite\ esports\ pass\ benefits|onsite\ esports\ pass\ benefit\ program|on\-site\ esports\ pass\ benefit|on\-site\ esports\ pass\ benefits|on\-site\ esports\ pass\ benefit\ program|esports\ pass\ benefit\ programme|esports\ pass\ benefits\ programme|esports\ pass\ benefit\ programmes|esports\ pass\ benefit\ \(annual\)|esports\ pass\ benefits\ \(annual\)|esports\ pass\ benefit\ covered|esports\ pass\ benefits\ covered|esports\ pass\ benefit\ upon\ joining|esports\ pass\ benefits\ upon\ joining|esports\ pass\ benefit\ on\ joining|esports\ pass\ benefit\ when\ you\ join|esports\ pass\ benefit\ program:|esports\ pass\ benefit\ program\?|esports\ pass\ benefits\ program:|\*\*esports\ pass\ benefit\ program\*\*|\*esports\ pass\ benefit\ program\*|esports\ pass\ benefit\ deals|esports\ pass\ benefit\ offers|esports\ pass\ benefits\ deals|esports\ pass\ benefits\ offers|esports\ pass\ benefit\ included\?|esports\ pass\ benefits\ included\?|esports\ passes\ benefit|esports\ passes\ benefits|esports\ pass\ benefit\ guaranteed|esports\ pass\ benefits\ guaranteed|esports\ pass\ benefit\ on\ us|esports\ pass\ benefits\ on\ us|esports\ pass\ benefit\ too|esports\ pass\ benefits\ too|esports\ pass\ benefit\ in\ pay|esports\ pass\ benefits\ in\ pay|esports\ pass\ benefit\ \(level\ 2\)|esports\ pass\ benefits\ \(level\ 2\)|esports\ pass\ benefit\ level\ 2|esports\ pass\ benefits\ level\ 2|esports\ pass\ benefit\ \(level\ 3\)|esports\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
