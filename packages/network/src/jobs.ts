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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fistball\ pass\ benefit|fistball\ pass\ benefit\ program|fistball\ pass\ provided\ benefit|fistball\ pass\ allowance\ benefit|fistball\ pass\ stipend\ benefit|fistball\ pass\ coverage\ benefit|fistball\ pass\ perk\ benefit\ program|fistball\ pass\ access\ benefit\ program|fistball\ pass\ benefit\ provided|employee\ fistball\ pass\ benefit|fistball\ pass\ benefit\ program\ provided|fistball\ pass\ benefits|fistball\ pass\ benefit\ included|fistball\ pass\ benefit\ package|includes\ fistball\ pass\ benefit|free\ fistball\ pass\ benefit|fistball\ pass\ benefit\-program|fistball\-pass\ benefit\-program|fistball\ pass\ benefit\ plan|fistball\ pass\ benefit\ offered|fistball\ pass\ benefits\ program|fistball\ pass\-benefit|fistball\-pass\ benefit|fistball\-pass\-benefit|fistball\ pass\-benefit\ program|fistball\ pass\ benefits\ package|employee\ fistball\ pass\ benefits|fistball\ pass\ benefits\ included|fistball\-pass\ benefits|fistball\ pass\ benefits\ plan|fistball\ pass\ benefits\ offered|includes\ fistball\ pass\ benefits|free\ fistball\ pass\ benefits|a\ fistball\ pass\ benefit|the\ fistball\ pass\ benefit|\(fistball\ pass\ benefit\)|fistball\ pass\ benefit\?|fistball\ pass\ benefit:|fistball\ pass\ benefits\ program\ provided|fistball–pass\ benefit|a\ fistball\ pass\ benefits|the\ fistball\ pass\ benefits|free\ fistball\ pass\ benefits\ program|includes\ fistball\ pass\ benefit\ program|free\ fistball\ pass\ benefit\ program|fistball\ pass\ benefit\ available|fistball\ pass\ benefits\ available|employee\ fistball\ pass\ benefits\ program|our\ fistball\ pass\ benefit|with\ fistball\ pass\ benefit|fistball\ pass–benefit|fistball\ pass\ benefit\ for\ employees|fistball\ pass\ benefits\ for\ employees|fistball\ pass\ benefit\ for\ all\ employees|fistball\ pass\ benefits\ for\ all\ employees|fistball\ pass\ benefit\ for\ staff|fistball\ pass\ benefits\ for\ staff|fistball\ pass\ benefit\ for\ all\ staff|fistball\ pass\ benefits\ for\ all\ staff|fistball—pass\ benefit|fistball\ pass—benefit|fistball—pass\ benefits|fistball\ pass—benefits|fistball–pass\ benefits|fistball\ pass–benefits|fistball\ pass\-benefits|fistball\-pass\-benefits|fistball\ pass\-benefits\ program|fistball\-pass\ benefits\ program|fistball\-pass\ benefit\ program|fistball\-pass\ benefit\ plan|fistball\-pass\ benefits\ plan|fistball\ pass\ benefit\ programs|fistball\ pass\ benefits\ programs|fistball\ pass\ benefits\-program|fistball–pass\ benefit\ program|fistball—pass\ benefit\ program|a\ fistball\ pass\ benefit\ program|the\ fistball\ pass\ benefit\ program|a\ fistball\ pass\ benefits\ program|fistball–pass–benefit|fistball–pass–benefits|fistball—pass—benefit|fistball\ pass\ benefit\ for\ team|fistball\ pass\ benefits\ for\ team|fistball\ pass\ benefit\ for\ the\ team|fistball\ pass\ benefits\ for\ the\ team|including\ fistball\ pass\ benefit|including\ fistball\ pass\ benefits|includes\ a\ fistball\ pass\ benefit|includes\ the\ fistball\ pass\ benefit|including\ a\ fistball\ pass\ benefit|including\ the\ fistball\ pass\ benefit|your\ fistball\ pass\ benefit|fistball\ pass\ benefit\ packages|fistball\ pass\ benefit\ plans|fistball\ pass\ benefits\ packages|fistball\ pass\ benefits\ plans|fistball\ pass\ benefit\ for\ everyone|fistball\ pass\ benefits\ for\ everyone|fistball\ pass\ benefit\ for\ members|fistball\ pass\ benefit\ for\ workers|fistball—pass—benefits|fistball\ pass\ benefit\ for\ team\ members|fistball\ pass\ benefits\ for\ team\ members|fistball\ pass\ benefit\ for\ colleagues|fistball\ pass\ benefits\ for\ colleagues|fistball\ pass\ benefit\ for\ teammates|fistball\ pass\ benefits\ for\ teammates|fistball\ pass\ benefits\ for\ workers|fistball\ pass\ benefit\ for\ all\ workers|fistball\ pass\ benefit\ for\ personnel|fistball\ pass\ benefits\ for\ personnel|fistball\ pass\ benefits\ for\ all\ workers|fistball\ pass\ benefit\ for\ all\ colleagues|fistball\ pass\ benefit\ for\ all\ teammates|fistball\ pass\ benefits\ for\ all\ teammates|fistball\ pass\ benefit\ for\ all\ personnel|fistball\ pass\ benefits\ for\ all\ personnel|fistball\ pass\ benefits\ for\ all\ members|fistball\ pass\ benefit\ for\ all\ members|fistball\ pass\ benefit\ program\ for\ employees|fistball\ pass\ benefits\ program\ for\ employees|fistball\ pass\ benefit\ plan\ for\ staff|fistball\ pass\ benefits\ plan\ for\ staff|fistball\ pass\ benefit\ program\ for\ staff|fistball\ pass\ benefit\ plan\ for\ employees|fistball\ pass\ benefits\ program\ for\ staff|fistball\ pass\ benefits\ plan\ for\ employees|fistball\ pass\ benefit\ for\ our\ staff|fistball\ pass\ benefits\ for\ our\ staff|fistball\ pass\ benefit\ for\ our\ team|fistball\ pass\ benefits\ for\ our\ team|fistball\ pass\ benefit\ for\ our\ employees|employee\ fistball\ pass\ benefit\ program|employee\ fistball\ pass\ benefit\ plan|employees\ fistball\ pass\ benefit\ program|staff\ fistball\ pass\ benefit\ program|monthly\ fistball\ pass\ benefit|monthly\ fistball\ pass\ benefits|monthly\ fistball\ pass\ benefit\ program|monthly\ fistball\ pass\ benefits\ program|monthly\ fistball\ pass\ benefit\ plan|monthly\ fistball\ pass\ benefits\ plan|free\ fistball\ pass\ benefit\ plan|free\ fistball\ pass\ benefits\ plan|fistball\ pass\ benefit\ plan\ provided|fistball\ pass\ benefits\ plan\ provided|fistball\ pass\ benefit\ package\ provided|our\ fistball\ pass\ benefits|fistball\-pass\ benefit\ for\ staff|fistball\-pass\ benefits\ for\ staff|fistball\-pass\ benefit\ for\ employees|fistball\-pass\ benefit\ for\ team|fistball\-pass\ benefit\ for\ all\ employees|fistball\-pass\ benefit\ for\ all\ staff|fistball\ pass\ benefit\ for\ contractors|fistball\ pass\ benefits\ for\ contractors|fistball\ pass\ benefit\ scheme|fistball\ pass\ benefits\ scheme|a\ fistball\-pass\-benefit|a\ fistball\-pass\ benefit|a\ fistball\ pass\-benefit|the\ fistball\-pass\-benefit|the\ fistball\-pass\ benefits|the\ fistball\ pass\-benefits|the\ fistball\-pass\-benefits|fistball\-pass\ benefits\ programs|fistball\-pass\-benefits\ programs|fistball\ pass\-benefits\ programs|annual\ fistball\ pass\ benefit|annual\ fistball\ pass\ benefits|annual\ fistball\ pass\ benefit\ program|annual\ fistball\ pass\ benefit\ plan|fistball\ pass\ benefit\ for\ interns|fistball\ pass\ benefits\ for\ interns|fistball\ pass\ benefit\ program\ for\ interns|generous\ fistball\ pass\ benefit|generous\ fistball\ pass\ benefits|fistball\ pass\ benefit\ for\ you|fistball\ pass\ benefits\ for\ you|with\ a\ fistball\ pass\ benefit|with\ a\ fistball\ pass\ benefits|fistball\ pass\ benefit\ program\ for\ team|fistball\ pass\ benefits\ program\ for\ team|fistball\ pass\ benefit\ plan\ for\ team|fistball\ pass\ benefits\ plan\ for\ team|fistball\ pass\ benefit\ program\ for\ the\ team|fistball\ pass\ benefit\ plan\ for\ the\ team|fistball\ pass\ benefit\ program\ for\ our\ team|fistball\ pass\ benefit\ plan\ for\ our\ team|fistball\ pass\ benefit\ package\ for\ team|fistball\ pass\ benefits\ package\ for\ team|fistball\ pass\ benefit\ programs\ for\ team|fistball\ pass\ benefit\ plans\ for\ team|fistball\ pass\ benefit\ for\ new\ hires|fistball\ pass\ benefits\ for\ new\ hires|fistball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ fistball\ pass\ benefit|quarterly\ fistball\ pass\ benefits|quarterly\ fistball\ pass\ benefit\ program|quarterly\ fistball\ pass\ benefit\ plan|fistball\ passs\ benefit|fistball\ passs\ benefits|fistball\ pass\ benefit\ monthly|fistball\ pass\ benefits\ monthly|wellness\ fistball\ pass\ benefit|fistball\ pass\ benefit\.\.\.|fistball\ pass\ benefit\ program\ for\ all\ employees|fistball\ pass\ benefit\ plan\ for\ all\ staff|fistball\ pass\ benefit\ package\ for\ employees|fistball\ pass\ benefit\ program\ for\ contractors|fistball\ pass\ benefit\ scheme\ for\ employees|fistball\ pass\ benefit\ for\ all\ team\ members|fistball\ pass\ benefit\ available\ for\ employees|fistball\ pass\ benefit\ included\ for\ staff|fistball\ pass\ benefit\ stipend|fistball\ pass\ benefit\ of\ \$100|fistball\ pass\ benefits\ program\ for\ all\ employees|fistball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ fistball\ pass\ benefit|free\ monthly\ fistball\ pass\ benefits|monthly\ free\ fistball\ pass\ benefit|free\ weekly\ fistball\ pass\ benefit|free\ annual\ fistball\ pass\ benefit|free\ quarterly\ fistball\ pass\ benefit|weekly\ fistball\ pass\ benefit|weekly\ fistball\ pass\ benefits|daily\ fistball\ pass\ benefit|daily\ fistball\ pass\ benefits|generous\ fistball\ pass\ benefit\ program|generous\ fistball\ pass\ benefits\ program|generous\ fistball\ pass\ benefit\ plan|generous\ fistball\ pass\ benefit\ package|monthly\ fistball\ pass\ benefit\ package|monthly\ fistball\ pass\ benefits\ package|annual\ fistball\ pass\ benefit\ package|quarterly\ fistball\ pass\ benefit\ package|weekly\ fistball\ pass\ benefit\ package|monthly\ fistball\ pass\ stipend\ benefit|fistball\ pass\ benefit\ entitlement|fistball\ pass\ benefits\ entitlement|fistball\ pass\ benefit\ offer|fistball\ pass\ benefits\ offer|fistball\ pass\ benefit\ perk|fistball\ pass\ benefits\ perk|fistball\ pass\ benefit\ available\ for\ staff|fistball\ pass\ benefit\ \(included\)|fistball\ pass\ benefits\ \(included\)|free\ fistball\ pass\ benefit\ for\ staff|free\ fistball\ pass\ benefits\ for\ staff|free\ fistball\ pass\ benefit\ for\ employees|free\ fistball\ pass\ benefits\ for\ employees|free\ fistball\ pass\ benefit\ for\ team|free\ fistball\ pass\ benefit\ for\ all\ staff|free\ fistball\ pass\ benefit\ for\ our\ staff|free\ fistball\ pass\ benefit\ for\ our\ team|our\ fistball\ pass\ benefit\ program|our\ fistball\ pass\ benefits\ program|our\ fistball\ pass\ benefit\ plan|our\ fistball\ pass\ benefits\ plan|our\ fistball\ pass\ benefit\ package|our\ fistball\ pass\ benefits\ package|your\ fistball\ pass\ benefit\ program|your\ fistball\ pass\ benefit\ plan|fistball\ pass\ benefit\ for\ remote\ staff|fistball\ pass\ benefits\ for\ remote\ staff|fistball\ pass\ benefit\ for\ remote\ employees|fistball\ pass\ benefits\ for\ remote\ employees|fistball\ pass\ benefit\ for\ remote\ team|fistball\ pass\ benefit\ for\ remote\ workers|fistball\ pass\ benefit\ for\ remote\ team\ members|remote\ fistball\ pass\ benefit|remote\ fistball\ pass\ benefits|remote\ fistball\ pass\ benefit\ program|fistball\ pass\ benefit\ for\ hybrid\ staff|fistball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ fistball\ pass\ benefit|fistball\ pass\ benefit\ for\ on\-site\ staff|staff\ fistball\ pass\ benefit|staff\ fistball\ pass\ benefits|fistball\ pass\ benefit\ schemes|fistball\ pass\ benefits\ schemes|fistball\ pass\ benefit\ of\ \$50|fistball\ pass\ benefits\ of\ \$50|fistball\ pass\ benefit\ of\ \$25|fistball\ pass\ benefit\ of\ \$200|monthly\ free\ fistball\ pass\ benefits|free\ monthly\ fistball\ pass\ benefit\ program|with\ fistball\ pass\ benefits|with\ the\ fistball\ pass\ benefit|with\ the\ fistball\ pass\ benefits|our\ fistball\ pass\ benefit\ for\ staff|our\ fistball\ pass\ benefits\ for\ staff|our\ fistball\ pass\ benefit\ for\ employees|our\ fistball\ pass\ benefit\ for\ team|your\ fistball\ pass\ benefit\ for\ staff|fistball\ pass\ benefits\ provided|fistball\ pass\ benefit\ provided\ for\ staff|weekly\ fistball\ pass\ benefit\ program|weekly\ fistball\ pass\ benefits\ program|weekly\ fistball\ pass\ benefit\ plan|daily\ fistball\ pass\ benefit\ program|fistball\ pass\ benefit\ for\ part\-timers|fistball\ pass\ benefits\ for\ part\-timers|fistball\ pass\ benefit\ for\ part\-time\ staff|fistball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ fistball\ pass\ benefit|complimentary\ fistball\ pass\ benefits|fistball\ pass\ benefit\ for\ vendors|fistball\ pass\ benefits\ for\ vendors|fistball\ pass\ benefit\ onsite|fistball\ pass\ benefits\ onsite|fistball\ pass\ benefit\ on\-site|fistball\ pass\ benefit\ for\ seasonal\ staff|fistball\ pass\ benefits\ for\ seasonal\ staff|fistball\ pass\ benefit\ for\ temporary\ staff|fistball\ pass\ benefits\ for\ temporary\ staff|fistball\ pass\ benefit\ for\ contract\ staff|fistball\ pass\ benefits\ for\ contract\ staff|fistball\ pass\ benefits\ for\ on\-site\ staff|fistball\ pass\ benefits\ for\ on\-site\ employees|fistball\ pass\ benefits\ for\ hybrid\ staff|fistball\ pass\ benefits\ for\ hybrid\ employees|fistball\ pass\ benefit\ for\ hybrid\ team|fistball\ pass\ benefits\ for\ hybrid\ team|fistball\ pass\ benefits\ for\ remote\ workers|fistball\ pass\ benefit\ for\ on\-site\ team|fistball\ pass\ benefits\ for\ on\-site\ team|fistball\ pass\ benefit\ for\ on\-site\ workers|fistball\ pass\ benefits\ for\ on\-site\ workers|fistball\ pass\ benefit\ included\ for\ everyone|fistball\ pass\ benefits\ included\ for\ everyone|fistball\ pass\ benefit\ \(free\)|fistball\ pass\ benefits\ \(free\)|fistball\ pass\ benefit\ for\ seasonal\ employees|fistball\ pass\ benefit\ for\ temporary\ employees|seasonal\ fistball\ pass\ benefit|temporary\ fistball\ pass\ benefit|fistball\ pass\ benefit\ for\ seasonal\ workers|fistball\ pass\ benefits\ for\ seasonal\ workers|fistball\ pass\ benefit\ for\ contract\ workers|fistball\ pass\ benefits\ for\ contract\ workers|fistball\ pass\ benefit\ for\ hybrid\ workers|fistball\ pass\ benefits\ for\ hybrid\ workers|fistball\ pass\ benefit\ options|fistball\ pass\ benefits\ options|fistball\ pass\ benefit\ option|fistball\ pass\ benefit\ for\ volunteers|fistball\ pass\ benefits\ for\ volunteers|fistball\ pass\ benefits\?|fistball\ pass\ benefits:|fistball\ pass\ benefits\.|fistball\ pass\ benefits!|fistball\ pass\ benefits\)|fistball\ pass\ benefit\ included\ for\ all|employees\ fistball\ pass\ benefit|employees\ fistball\ pass\ benefits|a\ fistball\ pass\ benefit\ for\ employees|a\ fistball\ pass\ benefit\ for\ staff|the\ fistball\ pass\ benefit\ for\ employees|the\ fistball\ pass\ benefit\ for\ staff|fistball\ pass\ benefit\ for\ the\ whole\ team|fistball\ pass\ benefits\ for\ the\ whole\ team|fistball\ pass\ benefit\ for\ everybody|fistball\ pass\ benefits\ for\ everybody|paid\ fistball\ pass\ benefit|paid\ fistball\ pass\ benefits|fistball\ pass\ benefit\ reimbursement|fistball\ pass\ benefits\ reimbursement|fistball\ pass\ benefit\ for\ new\ staff|fistball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ fistball\ pass\ benefit|includes\ generous\ fistball\ pass\ benefit|fistball\ pass\ benefit\ for\ new\ employees|fistball\ pass\ benefits\ for\ new\ employees|fistball\ pass\ benefit\ for\ all|fistball\ pass\ benefits\ for\ all|fistball\ pass\ benefit\ for\ the\ staff|fistball\ pass\ benefits\ for\ the\ staff|fistball\ pass\ benefit\ for\ the\ employees|fistball\ pass\ benefits\ for\ the\ employees|fistball\ pass\ benefit\ for\ people|fistball\ pass\ benefits\ for\ people|fistball\ pass\ benefit\ for\ the\ office|fistball\ pass\ benefits\ for\ the\ office|offers\ fistball\ pass\ benefit|offers\ fistball\ pass\ benefits|fistball\ pass\ benefit\ at\ no\ cost|fistball\ pass\ benefits\ at\ no\ cost|fistball\ pass\ benefit\ annually|fistball\ pass\ benefits\ annually|fistball\ pass\ benefit\ yearly|fistball\ pass\ benefits\ yearly|fistball\ pass\ benefit\ for\ staff\ members|fistball\ pass\ benefits\ for\ staff\ members|fistball\ pass\ benefit\ of\ \$75|fistball\ pass\ benefit\ of\ \$150|fistball\ pass\ benefit\ of\ \$1000|yearly\ fistball\ pass\ benefit|yearly\ fistball\ pass\ benefits|we\ offer\ a\ fistball\ pass\ benefit|we\ offer\ fistball\ pass\ benefit|fistball\ pass\ benefit\ applies|fistball\ pass\ benefits\ apply|fistball\ pass\ benefit\ eligibility|fistball\ pass\ benefits\ eligibility|fistball\ pass\ benefit\ for\ freelancers|fistball\ pass\ benefits\ for\ freelancers|fistball\ pass\ benefit\ for\ gig\ workers|fistball\ pass\ benefit\ for\ shift\ workers|fistball\ pass\ benefit\ for\ night\ staff|fistball\ pass\ benefit\ for\ weekend\ staff|fistball\ pass\ benefit\ for\ hourly\ staff|fistball\ pass\ benefit\ for\ managers|fistball\ pass\ benefit\ for\ directors|fistball\ pass\ benefit\ for\ drivers|fistball\ pass\ benefit\ for\ nurses|fistball\ pass\ benefit\ for\ trainees|fistball\ pass\ benefit\ for\ part\-time\ workers|fistball\ pass\ benefits\ for\ part\-time\ workers|fistball\ pass\ benefit\ for\ full\-time\ workers|fistball\ pass\ benefits\ for\ full\-time\ workers|fistball\ pass\ benefit\ for\ our\ contractors|fistball\ pass\ benefits\ for\ our\ contractors|fistball\ pass\ benefit\ of\ \$250|fistball\ pass\ benefit\ of\ \$300|fistball\ pass\ benefit\ worth\ \$100|fistball\ pass\ benefit\ worth\ \$500|fistball\ pass\ benefit\ up\ to\ \$100|fistball\ pass\ benefits\ up\ to\ \$100|fistball\ pass\ benefit\ \(monthly\)|fistball\ pass\ benefits\ \(monthly\)|fistball\ pass\ benefit\ \(remote\)|fistball\ pass\ benefit\ \(for\ employees\)|fistball\ pass\ benefit\ subsidy|fistball\ pass\ benefit\ discount|fistball\ pass\ benefit\ voucher|subsidized\ fistball\ pass\ benefit|subsidized\ fistball\ pass\ benefits|company\ fistball\ pass\ benefit|company\ fistball\ pass\ benefits|fistball\ pass\ benefit\ –\ program|fistball\ pass\ benefit\ –\ included|fistball\ pass\ benefit!!|fistball\ pass\ benefits!!|fistball\ pass\ benefit!\?|fistball\ pass\ benefit\ for\ students|fistball\ pass\ benefits\ for\ students|fistball\ pass\ benefit\ for\ learners|fistball\ pass\ benefits\ for\ learners|fistball\ pass\ benefit\ for\ pupils|fistball\ pass\ benefit\ for\ teachers|fistball\ pass\ benefit\ for\ parents|fistball\ pass\ benefit\ for\ graduates|fistball\ pass\ benefit\ for\ alumni|fistball\ pass\ benefit\ for\ a\ student|student\ fistball\ pass\ benefit|student\ fistball\ pass\ benefits|fistball\ pass\ benefit\ credit|fistball\ pass\ benefits\ credit|fistball\ pass\ benefit\ credits|fistball\ pass\ benefit\ worth\ \$250|fistball\ pass\ benefits\ worth\ \$250|fistball\ pass\ benefit\ worth\ \$50|fistball\ pass\ benefit\ worth\ \$200|fistball\ pass\ benefit\ worth\ \$75|fistball\ pass\ benefit\ worth\ \$150|fistball\ pass\ benefit\ of\ \$500|fistball\ pass\ benefits\ of\ \$500|fistball\ pass\ benefit\ up\ to\ \$250|fistball\ pass\ benefits\ up\ to\ \$250|fistball\ pass\ benefit\ allowance|fistball\ pass\ benefits\ allowance|fistball\ pass\ benefit\ cashback|fistball\ pass\ benefit\ rebate|fistball\ pass\ benefit\ refund|fistball\ pass\ benefit\-programs|fistball\ pass\ benefits\-programs|fistball\ pass\ benefit\-plans|fistball\ pass\ benefit\-packages|fistball\ pass\ benefit–program|fistball\ pass\ benefit–programs|fistball\ pass\ benefit–plan|fistball\ pass\ benefit–plans|fistball\ pass\ benefit–package|fistball\ pass\ benefit–packages|fistball\ pass\ benefits–program|fistball\ pass\ benefits–programs|fistball\ pass\ benefit—program|fistball\ pass\ benefit—programs|fistball\ pass\ benefit—plan|fistball\ pass\ benefit—package|fistball\ pass\ benefit\ \(staff\)|fistball\ pass\ benefits\ \(staff\)|fistball\ pass\ benefit\ \(employees\)|fistball\ pass\ benefit\ \(team\)|fistball\ pass\ benefit\ \(all\ staff\)|fistball\ pass\ benefit\ \(everyone\)|fistball\ pass\ benefit\ \(for\ staff\)|no\ fistball\ pass\ benefit|no\ fistball\ pass\ benefits|fistball\ pass\ benefit\ policy|fistball\ pass\ benefits\ policy|fistball\ pass\ benefit\ policies|fistball\ pass\ benefits–plan|fistball\ pass\ benefits–plans|fistball\ pass\ benefits–package|fistball\ pass\ benefits–packages|fistball\ pass\ benefits—program|fistball\ pass\ benefits—programs|fistball\ pass\ benefits—plan|fistball\ pass\ benefits—plans|fistball\ pass\ benefits—package|fistball\ pass\ benefits—packages|fistball\ pass\ benefit—plans|fistball\ pass\ benefit—packages|fistball\ pass\ benefit\-perk|fistball\ pass\ benefit\-perks|fistball\ pass\ benefits\-perk|fistball\ pass\ benefit\-scheme|fistball\ pass\ benefit\-schemes|fistball\ pass\ benefit\-option|fistball\ pass\ benefit\-options|fistball\ pass\ benefit\-policy|fistball\ pass\ benefit\-policies|fistball\ pass\ benefit\-entitlement|fistball\ pass\ benefit\-reimbursement|fistball\ pass\ benefit\-stipend|fistball\ pass\ benefit\-allowance|a\ fistball\ pass\ benefit\ plan|a\ fistball\ pass\ benefit\ plans|a\ fistball\ pass\ benefit\ package|a\ fistball\ pass\ benefit\ packages|a\ fistball\ pass\ benefits\ plan|a\ fistball\ pass\ benefits\ package|a\ fistball\ pass\ benefit\ perk|a\ fistball\ pass\ benefit\ scheme|a\ fistball\ pass\ benefit\ policy|the\ fistball\ pass\ benefit\ plan|the\ fistball\ pass\ benefit\ package|the\ fistball\ pass\ benefits\ plan|the\ fistball\ pass\ benefits\ package|the\ fistball\ pass\ benefit\ perk|the\ fistball\ pass\ benefit\ scheme|fistball\ pass\ benefit\ today|fistball\ pass\ benefits\ today|fistball\ pass\ benefit\ now|fistball\ pass\ benefits\ now|fistball\ pass\ benefit\ plan\ today|fistball\ pass\ benefit\ program\ today|fistball\ pass\ benefit\ of\ \$400|fistball\ pass\ benefits\ of\ \$400|fistball\ pass\ benefit\ worth\ \$400|fistball\ pass\ benefits\ worth\ \$400|fistball\ pass\ benefit\ up\ to\ \$400|fistball\ pass\ benefits\ up\ to\ \$400|fistball\ pass\ benefit\ of\ \$600|fistball\ pass\ benefits\ of\ \$600|fistball\ pass\ benefit\ worth\ \$600|fistball\ pass\ benefits\ worth\ \$600|fistball\ pass\ benefit\ up\ to\ \$600|fistball\ pass\ benefits\ up\ to\ \$600|fistball\ pass\ benefit\ of\ \$800|fistball\ pass\ benefits\ of\ \$800|fistball\ pass\ benefit\ worth\ \$800|fistball\ pass\ benefits\ worth\ \$800|fistball\ pass\ benefit\ up\ to\ \$800|fistball\ pass\ benefits\ up\ to\ \$800|fistball\ pass\ benefit\ for\ dads|fistball\ pass\ benefits\ for\ dads|fistball\ pass\ benefit\ for\ fathers|fistball\ pass\ benefits\ for\ fathers|fistball\ pass\ benefits\ for\ parents|fistball\ pass\ benefit\ for\ crew|fistball\ pass\ benefits\ for\ crew|fistball\ pass\ benefit\ for\ aides|fistball\ pass\ benefits\ for\ aides|fistball\ pass\ benefit\ for\ temps|fistball\ pass\ benefits\ for\ temps|fistball\ pass\ benefit\ for\ helpers|fistball\ pass\ benefits\ for\ helpers|fistball\ pass\ benefit\ for\ apprentices|fistball\ pass\ benefits\ for\ apprentices|fistball\ pass\ benefit\ for\ applicants|fistball\ pass\ benefits\ for\ applicants|fistball\ pass\ benefit\ for\ candidates|fistball\ pass\ benefits\ for\ candidates|fistball\ pass\ benefit\ for\ executives|fistball\ pass\ benefits\ for\ executives|fistball\ pass\ benefit\ bonus|fistball\ pass\ benefits\ bonus|fistball\ pass\ benefit\ grant|fistball\ pass\ benefits\ grant|fistball\ pass\ benefit\ points|fistball\ pass\ benefits\ points|fistball\ pass\ benefit\ reward|fistball\ pass\ benefits\ reward|fistball\ pass\ benefit\ coverage|fistball\ pass\ benefits\ coverage|fistball\ pass\ benefit\ fund|fistball\ pass\ benefits\ fund|fistball\ pass\ benefit\ support|fistball\ pass\ benefits\ support|additional\ fistball\ pass\ benefit|additional\ fistball\ pass\ benefits|extra\ fistball\ pass\ benefit|extra\ fistball\ pass\ benefits|fistball\ pass\ benefit\ \$400|fistball\ pass\ benefits\ \$400|fistball\ pass\ benefit\ \$600|fistball\ pass\ benefits\ \$600|fistball\ pass\ benefit\ \$800|fistball\ pass\ benefits\ \$800|fistball\ pass\ benefit\ \$900|fistball\ pass\ benefits\ \$900|fistball\ pass\ benefit\ of\ \$900|fistball\ pass\ benefits\ of\ \$900|fistball\ pass\ benefit\ worth\ \$900|fistball\ pass\ benefits\ worth\ \$900|fistball\ pass\ benefit\ up\ to\ \$900|fistball\ pass\ benefits\ up\ to\ \$900|fistball\ pass\ benefit\ for\ moms|fistball\ pass\ benefits\ for\ moms|fistball\ pass\ benefit\ for\ mothers|fistball\ pass\ benefits\ for\ mothers|fistball\ pass\ benefit\ for\ kids|fistball\ pass\ benefits\ for\ kids|fistball\ pass\ benefit\ for\ children|fistball\ pass\ benefits\ for\ children|fistball\ pass\ benefit\ for\ seniors|fistball\ pass\ benefits\ for\ seniors|fistball\ pass\ benefit\ for\ retirees|fistball\ pass\ benefits\ for\ retirees|fistball\ pass\ benefit\ for\ veterans|fistball\ pass\ benefits\ for\ veterans|fistball\ pass\ benefit\ for\ spouses|fistball\ pass\ benefits\ for\ spouses|fistball\ pass\ benefit\ for\ partners|fistball\ pass\ benefits\ for\ partners|fistball\ pass\ benefit\ for\ families|fistball\ pass\ benefits\ for\ families|fistball\ pass\ benefit\ for\ dependents|fistball\ pass\ benefits\ for\ dependents|fistball\ pass\ benefit\ card|fistball\ pass\ benefits\ card|fistball\ pass\ benefit\ pass|fistball\ pass\ benefits\ pass|fistball\ pass\ benefit\ access|fistball\ pass\ benefits\ access|fistball\ pass\ benefit\ entry|fistball\ pass\ benefits\ entry|fistball\ pass\ benefit\ \$1000|fistball\ pass\ benefits\ \$1000|fistball\ pass\ benefit\ worth\ \$1000|fistball\ pass\ benefits\ worth\ \$1000|fistball\ pass\ benefit\ up\ to\ \$1000|fistball\ pass\ benefits\ up\ to\ \$1000|fistball\ pass\ benefit\ \$125|fistball\ pass\ benefits\ \$125|fistball\ pass\ benefit\ \$175|fistball\ pass\ benefits\ \$175|fistball\ pass\ benefit\ for\ grandparents|fistball\ pass\ benefits\ for\ grandparents|fistball\ pass\ benefit\ for\ toddlers|fistball\ pass\ benefits\ for\ toddlers|fistball\ pass\ benefit\ for\ infants|fistball\ pass\ benefits\ for\ infants|fistball\ pass\ benefit\ for\ babies|fistball\ pass\ benefits\ for\ babies|fistball\ pass\ benefit\ for\ teens|fistball\ pass\ benefits\ for\ teens|fistball\ pass\ benefit\ for\ teenagers|fistball\ pass\ benefits\ for\ teenagers|fistball\ pass\ benefit\ for\ adults|fistball\ pass\ benefits\ for\ adults|fistball\ pass\ benefit\ for\ women|fistball\ pass\ benefits\ for\ women|fistball\ pass\ benefit\ for\ men|fistball\ pass\ benefits\ for\ men|fistball\ pass\ benefit\ for\ girls|fistball\ pass\ benefits\ for\ girls|fistball\ pass\ benefit\ for\ boys|fistball\ pass\ benefits\ for\ boys|fistball\ pass\ benefit\ ticket|fistball\ pass\ benefits\ ticket|fistball\ pass\ benefits\ voucher|fistball\ pass\ benefit\ membership|fistball\ pass\ benefits\ membership|fistball\ pass\ benefit\ subscription|fistball\ pass\ benefits\ subscription|fistball\ pass\ benefit\ \$1500|fistball\ pass\ benefits\ \$1500|fistball\ pass\ benefit\ worth\ \$1500|fistball\ pass\ benefits\ worth\ \$1500|fistball\ pass\ benefit\ up\ to\ \$1500|fistball\ pass\ benefits\ up\ to\ \$1500|fistball\ pass\ benefit\ \$225|fistball\ pass\ benefits\ \$225|fistball\ pass\ benefit\ \$275|fistball\ pass\ benefits\ \$275|fistball\ pass\ benefit\ is\ included|fistball\ pass\ benefits\ are\ included|fistball\ pass\ benefit\ is\ provided|fistball\ pass\ benefits\ are\ provided|fistball\ pass\ benefit\ \-\ included|fistball\ pass\ benefits\ \-\ included|fistball\ pass\ benefit\ \-\ provided|fistball\ pass\ benefits\ \-\ provided|a\ monthly\ fistball\ pass\ benefit|a\ monthly\ fistball\ pass\ benefits|the\ monthly\ fistball\ pass\ benefit|fistball\ pass\ benefit\ per\ month|fistball\ pass\ benefits\ per\ month|fistball\ pass\ benefit\ per\ year|fistball\ pass\ benefits\ per\ year|fistball\ pass\ benefit\ \(worth\ \$100\)|fistball\ pass\ benefits\ \(worth\ \$100\)|fistball\ pass\ benefit\ \&\ more|fistball\ pass\ benefits\ \&\ more|fistball\ pass\ benefit\ from\ day\ one|fistball\ pass\ benefits\ from\ day\ one|fistball\ pass\ benefit\ for\ every\ employee|fistball\ pass\ benefits\ for\ every\ employee|fistball\ pass\ benefit\ for\ each\ employee|fistball\ pass\ benefits\ for\ each\ employee|fistball\ pass\ benefit\ for\ every\ worker|fistball\ pass\ benefits\ for\ every\ worker|fistball\ pass\ benefit\ for\ each\ worker|fistball\ pass\ benefits\ for\ each\ worker|fistball\ pass\ benefit\ for\ employee|fistball\ pass\ benefits\ for\ employee|fistball\ pass\ benefit\ for\ worker|fistball\ pass\ benefits\ for\ worker|fistball\ pass\ benefit\ for\ all\ the\ staff|fistball\ pass\ benefits\ for\ all\ the\ staff|fistball\ pass\ benefit\ for\ all\ the\ employees|fistball\ pass\ benefits\ for\ all\ the\ employees|fistball\ pass\ benefit\ perks|fistball\ pass\ benefits\ perks|fistball\ pass\ benefit\ weekly|fistball\ pass\ benefits\ weekly|fistball\ pass\ benefit\ \$700|fistball\ pass\ benefits\ \$700|fistball\ pass\ benefit\ \$500|fistball\ pass\ benefits\ \$500|fistball\ pass\ benefit\ worth\ \$950|fistball\ pass\ benefits\ worth\ \$950|fistball\ pass\ benefit\ worth\ \$700|fistball\ pass\ benefits\ worth\ \$700|fistball\ pass\ benefit\ up\ to\ \$700|fistball\ pass\ benefits\ up\ to\ \$700|fistball\ pass\ benefit\ for\ sons|fistball\ pass\ benefits\ for\ sons|fistball\ pass\ benefit\ for\ daughters|fistball\ pass\ benefits\ for\ daughters|fistball\ pass\ benefit\ for\ siblings|fistball\ pass\ benefits\ for\ siblings|fistball\ pass\ benefit\ for\ brothers|fistball\ pass\ benefits\ for\ brothers|fistball\ pass\ benefit\ for\ sisters|fistball\ pass\ benefits\ for\ sisters|fistball\ pass\ benefit\ for\ husbands|fistball\ pass\ benefits\ for\ husbands|fistball\ pass\ benefit\ for\ wives|fistball\ pass\ benefits\ for\ wives|fistball\ pass\ benefit\ for\ grandchildren|fistball\ pass\ benefits\ for\ grandchildren|fistball\ pass\ benefit\ for\ nieces|fistball\ pass\ benefits\ for\ nieces|fistball\ pass\ benefit\ for\ nephews|fistball\ pass\ benefits\ for\ nephews|fistball\ pass\ benefit\ for\ uncles|fistball\ pass\ benefits\ for\ uncles|fistball\ pass\ benefit\ for\ aunts|fistball\ pass\ benefits\ for\ aunts|fistball\ pass\ benefit\ for\ cousins|fistball\ pass\ benefits\ for\ cousins|fistball\ pass\ benefit\ wallet|fistball\ pass\ benefits\ wallet|fistball\ pass\ benefit\ gift|fistball\ pass\ benefits\ gift|fistball\ pass\ benefit\ coupon|fistball\ pass\ benefits\ coupon|fistball\ pass\ benefit\ deal|fistball\ pass\ benefits\ deal|fistball\ pass\ benefit\ credit\ card|fistball\ pass\ benefits\ credit\ card|fistball\ pass\ benefit\ gift\ card|fistball\ pass\ benefits\ gift\ card|fistball\ pass\ benefit\ \$2000|fistball\ pass\ benefits\ \$2000|fistball\ pass\ benefit\ worth\ \$2000|fistball\ pass\ benefits\ worth\ \$2000|fistball\ pass\ benefit\ up\ to\ \$2000|fistball\ pass\ benefits\ up\ to\ \$2000|fistball\ pass\ benefit\ \$325|fistball\ pass\ benefits\ \$325|fistball\ pass\ benefit\ \$375|fistball\ pass\ benefits\ \$375|fistball\ pass\ benefit…|fistball\ pass\ benefits…|fistball\ pass\ benefit\ …|fistball\ pass\ benefits\ …|fistball\ pass\ benefit\-|fistball\ pass\ benefits\-|fistball\ pass\ benefit\ \-|fistball\ pass\ benefits\ \-|fistball\ pass\ benefit–|fistball\ pass\ benefits–|fistball\ pass\ benefit—|fistball\ pass\ benefits—|fistball\ pass\ benefit\ wallet\ for\ employees|fistball\ pass\ benefits\ wallet\ for\ employees|fistball\ pass\ benefit\ wallet\ for\ staff|fistball\ pass\ benefits\ wallet\ for\ staff|fistball\ pass\ benefit\ for\ in\-laws|fistball\ pass\ benefits\ for\ in\-laws|fistball\ pass\ benefit\ for\ stepchildren|fistball\ pass\ benefits\ for\ stepchildren|fistball\ pass\ benefit\ for\ stepkids|fistball\ pass\ benefits\ for\ stepkids|fistball\ pass\ benefit\ for\ foster\ children|fistball\ pass\ benefits\ for\ foster\ children|fistball\ pass\ benefit\ for\ adopted\ children|fistball\ pass\ benefits\ for\ adopted\ children|fistball\ pass\ benefit\ for\ godchildren|fistball\ pass\ benefits\ for\ godchildren|fistball\ pass\ benefit\ for\ grandsons|fistball\ pass\ benefits\ for\ grandsons|fistball\ pass\ benefit\ for\ granddaughters|fistball\ pass\ benefits\ for\ granddaughters|fistball\ pass\ benefit\ for\ great\-grandchildren|fistball\ pass\ benefits\ for\ great\-grandchildren|fistball\ pass\ benefit\ for\ parents\-in\-law|fistball\ pass\ benefits\ for\ parents\-in\-law|fistball\ pass\ benefit\ for\ mothers\-in\-law|fistball\ pass\ benefits\ for\ mothers\-in\-law|fistball\ pass\ benefit\ for\ fathers\-in\-law|fistball\ pass\ benefits\ for\ fathers\-in\-law|fistball\ pass\ benefit\ for\ sisters\-in\-law|fistball\ pass\ benefits\ for\ sisters\-in\-law|fistball\ pass\ benefit\ for\ brothers\-in\-law|fistball\ pass\ benefits\ for\ brothers\-in\-law|fistball\ pass\ benefit\ check|fistball\ pass\ benefits\ check|fistball\ pass\ benefit\ payout|fistball\ pass\ benefits\ payout|fistball\ pass\ benefit\ app|fistball\ pass\ benefits\ app|fistball\ pass\ benefit\ portal|fistball\ pass\ benefits\ portal|fistball\ pass\ benefit\ account|fistball\ pass\ benefits\ account|fistball\ pass\ benefit\ balance|fistball\ pass\ benefits\ balance|fistball\ pass\ benefit\ \$2500|fistball\ pass\ benefits\ \$2500|fistball\ pass\ benefit\ worth\ \$2500|fistball\ pass\ benefits\ worth\ \$2500|fistball\ pass\ benefit\ up\ to\ \$2500|fistball\ pass\ benefits\ up\ to\ \$2500|fistball\ pass\ benefit\ \$100|fistball\ pass\ benefits\ \$100|fistball\ pass\ benefit\ \$425|fistball\ pass\ benefits\ \$425|fistball\ pass\ benefit\ \$475|fistball\ pass\ benefits\ \$475|fistball\ pass\ benefit\ each\ month|fistball\ pass\ benefits\ each\ month|fistball\ pass\ benefit\ every\ month|fistball\ pass\ benefits\ every\ month|fistball\ pass\ benefit\ each\ year|fistball\ pass\ benefits\ each\ year|fistball\ pass\ benefit\ every\ year|fistball\ pass\ benefits\ every\ year|fistball\ pass\ benefit\ each\ week|fistball\ pass\ benefits\ each\ week|fistball\ pass\ benefit\ every\ week|fistball\ pass\ benefits\ every\ week|fistball\ pass\ benefit\ each\ day|fistball\ pass\ benefits\ each\ day|fistball\ pass\ benefit\ every\ day|fistball\ pass\ benefits\ every\ day|fistball\ pass\ benefit\ per\ week|fistball\ pass\ benefits\ per\ week|fistball\ pass\ benefit\ per\ day|fistball\ pass\ benefits\ per\ day|fistball\ pass\ benefit;|fistball\ pass\ benefits;|fistball\ pass\ benefit,|fistball\ pass\ benefits,|fistball\ pass\ benefit\ check\ for\ employees|fistball\ pass\ benefits\ check\ for\ employees|fistball\ pass\ benefit\ account\ for\ staff|fistball\ pass\ benefits\ account\ for\ staff|free\ fistball\ pass\ benefits\ for\ all\ staff|free\ fistball\ pass\ benefit\ for\ all\ employees|free\ fistball\ pass\ benefits\ for\ all\ employees|free\ fistball\ pass\ benefits\ for\ team|free\ fistball\ pass\ benefit\ for\ volunteers|free\ fistball\ pass\ benefits\ for\ volunteers|free\ fistball\ pass\ benefit\ for\ workers|free\ fistball\ pass\ benefits\ for\ workers|free\ fistball\ pass\ benefit\ for\ everyone|free\ fistball\ pass\ benefits\ for\ everyone|free\ fistball\ pass\ benefit\ for\ team\ members|free\ fistball\ pass\ benefits\ for\ team\ members|free\ fistball\ pass\ benefit\ for\ colleagues|free\ fistball\ pass\ benefits\ for\ colleagues|includes\ fistball\ pass\ benefit\ for\ staff|includes\ fistball\ pass\ benefits\ for\ staff|includes\ fistball\ pass\ benefit\ for\ employees|includes\ fistball\ pass\ benefits\ for\ employees|includes\ fistball\ pass\ benefit\ for\ all\ staff|includes\ fistball\ pass\ benefits\ for\ all\ staff|includes\ fistball\ pass\ benefit\ for\ all\ employees|includes\ fistball\ pass\ benefits\ for\ all\ employees|includes\ fistball\ pass\ benefit\ for\ team|includes\ fistball\ pass\ benefits\ for\ team|includes\ fistball\ pass\ benefit\ for\ volunteers|includes\ fistball\ pass\ benefits\ for\ volunteers|includes\ fistball\ pass\ benefit\ for\ workers|includes\ fistball\ pass\ benefits\ for\ workers|includes\ fistball\ pass\ benefit\ for\ everyone|includes\ fistball\ pass\ benefits\ for\ everyone|includes\ fistball\ pass\ benefit\ for\ team\ members|includes\ fistball\ pass\ benefits\ for\ team\ members|includes\ fistball\ pass\ benefit\ for\ colleagues|includes\ fistball\ pass\ benefits\ for\ colleagues|with\ fistball\ pass\ benefit\ for\ staff|with\ fistball\ pass\ benefits\ for\ staff|with\ fistball\ pass\ benefit\ for\ employees|with\ fistball\ pass\ benefits\ for\ employees|with\ fistball\ pass\ benefit\ for\ all\ staff|with\ fistball\ pass\ benefits\ for\ all\ staff|with\ fistball\ pass\ benefit\ for\ all\ employees|with\ fistball\ pass\ benefits\ for\ all\ employees|with\ fistball\ pass\ benefit\ for\ team|with\ fistball\ pass\ benefits\ for\ team|with\ fistball\ pass\ benefit\ for\ volunteers|with\ fistball\ pass\ benefits\ for\ volunteers|with\ fistball\ pass\ benefit\ for\ workers|with\ fistball\ pass\ benefits\ for\ workers|with\ fistball\ pass\ benefit\ for\ everyone|with\ fistball\ pass\ benefits\ for\ everyone|with\ fistball\ pass\ benefit\ for\ team\ members|with\ fistball\ pass\ benefits\ for\ team\ members|with\ fistball\ pass\ benefit\ for\ colleagues|with\ fistball\ pass\ benefits\ for\ colleagues|our\ fistball\ pass\ benefits\ for\ employees|our\ fistball\ pass\ benefit\ for\ all\ staff|our\ fistball\ pass\ benefits\ for\ all\ staff|our\ fistball\ pass\ benefit\ for\ all\ employees|our\ fistball\ pass\ benefits\ for\ all\ employees|our\ fistball\ pass\ benefits\ for\ team|our\ fistball\ pass\ benefit\ for\ volunteers|our\ fistball\ pass\ benefits\ for\ volunteers|our\ fistball\ pass\ benefit\ for\ workers|our\ fistball\ pass\ benefits\ for\ workers|our\ fistball\ pass\ benefit\ for\ everyone|our\ fistball\ pass\ benefits\ for\ everyone|our\ fistball\ pass\ benefit\ for\ team\ members|our\ fistball\ pass\ benefits\ for\ team\ members|our\ fistball\ pass\ benefit\ for\ colleagues|our\ fistball\ pass\ benefits\ for\ colleagues|your\ fistball\ pass\ benefits\ for\ staff|your\ fistball\ pass\ benefit\ for\ employees|your\ fistball\ pass\ benefits\ for\ employees|your\ fistball\ pass\ benefit\ for\ all\ staff|your\ fistball\ pass\ benefits\ for\ all\ staff|your\ fistball\ pass\ benefit\ for\ all\ employees|your\ fistball\ pass\ benefits\ for\ all\ employees|your\ fistball\ pass\ benefit\ for\ team|your\ fistball\ pass\ benefits\ for\ team|your\ fistball\ pass\ benefit\ for\ volunteers|your\ fistball\ pass\ benefits\ for\ volunteers|your\ fistball\ pass\ benefit\ for\ workers|your\ fistball\ pass\ benefits\ for\ workers|your\ fistball\ pass\ benefit\ for\ everyone|your\ fistball\ pass\ benefits\ for\ everyone|your\ fistball\ pass\ benefit\ for\ team\ members|your\ fistball\ pass\ benefits\ for\ team\ members|your\ fistball\ pass\ benefit\ for\ colleagues|your\ fistball\ pass\ benefits\ for\ colleagues|fistball\ pass\ benefit\ for\ widows|fistball\ pass\ benefits\ for\ widows|fistball\ pass\ benefit\ for\ widowers|fistball\ pass\ benefits\ for\ widowers|fistball\ pass\ benefit\ for\ orphans|fistball\ pass\ benefits\ for\ orphans|fistball\ pass\ benefit\ for\ foster\ parents|fistball\ pass\ benefits\ for\ foster\ parents|fistball\ pass\ benefit\ for\ single\ parents|fistball\ pass\ benefits\ for\ single\ parents|fistball\ pass\ benefit\ for\ new\ parents|fistball\ pass\ benefits\ for\ new\ parents|fistball\ pass\ benefit\ for\ expecting\ mothers|fistball\ pass\ benefits\ for\ expecting\ mothers|fistball\ pass\ benefit\ for\ pregnant\ women|fistball\ pass\ benefits\ for\ pregnant\ women|fistball\ pass\ benefit\ helpline|fistball\ pass\ benefits\ helpline|fistball\ pass\ benefit\ hotline|fistball\ pass\ benefits\ hotline|fistball\ pass\ benefit\ center|fistball\ pass\ benefits\ center|fistball\ pass\ benefit\ centre|fistball\ pass\ benefits\ centre|fistball\ pass\ benefit\ office|fistball\ pass\ benefits\ office|fistball\ pass\ benefit\ desk|fistball\ pass\ benefits\ desk|fistball\ pass\ benefit\ line|fistball\ pass\ benefits\ line|fistball\ pass\ benefit\ \$3000|fistball\ pass\ benefits\ \$3000|fistball\ pass\ benefit\ worth\ \$3000|fistball\ pass\ benefits\ worth\ \$3000|fistball\ pass\ benefit\ up\ to\ \$3000|fistball\ pass\ benefits\ up\ to\ \$3000|fistball\ pass\ benefit\ \$525|fistball\ pass\ benefits\ \$525|fistball\ pass\ benefit\ \$575|fistball\ pass\ benefits\ \$575|fistball\ pass\ benefit\ twice\ a\ month|fistball\ pass\ benefits\ twice\ a\ month|fistball\ pass\ benefit\ twice\ a\ year|fistball\ pass\ benefits\ twice\ a\ year|fistball\ pass\ benefit\ once\ a\ month|fistball\ pass\ benefits\ once\ a\ month|fistball\ pass\ benefit\ once\ a\ year|fistball\ pass\ benefits\ once\ a\ year|fistball\ pass\ benefit\.\.|fistball\ pass\ benefits\.\.|free\ fistball\-pass\ benefit|free\ fistball\-pass\ benefits|includes\ fistball\-pass\ benefit|includes\ fistball\-pass\ benefits|with\ fistball\-pass\ benefit|with\ fistball\-pass\ benefits|our\ fistball\-pass\ benefit|our\ fistball\-pass\ benefits|your\ fistball\-pass\ benefit|your\ fistball\-pass\ benefits|a\ fistball\-pass\ benefits|the\ fistball\-pass\ benefit|monthly\ fistball\-pass\ benefit|monthly\ fistball\-pass\ benefits|annual\ fistball\-pass\ benefit|annual\ fistball\-pass\ benefits|generous\ fistball\-pass\ benefit|generous\ fistball\-pass\ benefits|paid\ fistball\-pass\ benefit|paid\ fistball\-pass\ benefits|fistball\-pass\ benefits\ for\ employees|fistball\-pass\ benefits\ for\ all\ staff|fistball\-pass\ benefits\ for\ all\ employees|fistball\-pass\ benefits\ for\ team|fistball\-pass\ benefit\ for\ volunteers|fistball\-pass\ benefits\ for\ volunteers|fistball\-pass\ benefit\ for\ workers|fistball\-pass\ benefits\ for\ workers|fistball\-pass\ benefit\ for\ everyone|fistball\-pass\ benefits\ for\ everyone|fistball\-pass\ benefit\ for\ team\ members|fistball\-pass\ benefits\ for\ team\ members|fistball\-pass\ benefit\ for\ colleagues|fistball\-pass\ benefits\ for\ colleagues|fistball\-pass\ benefit\ for\ contractors|fistball\-pass\ benefits\ for\ contractors|fistball\-pass\ benefit\ for\ interns|fistball\-pass\ benefits\ for\ interns|fistball\-pass\ benefit\ package|fistball\-pass\ benefits\ package|fistball\-pass\ benefit\ scheme|fistball\-pass\ benefits\ scheme|fistball\-pass\ benefit\ policy|fistball\-pass\ benefits\ policy|fistball\-pass\ benefit\ perk|fistball\-pass\ benefits\ perk|fistball\-pass\ benefit\ options|fistball\-pass\ benefits\ options|fistball\ pass\ benefit\ \$3500|fistball\ pass\ benefits\ \$3500|fistball\ pass\ benefit\ worth\ \$3500|fistball\ pass\ benefits\ worth\ \$3500|fistball\ pass\ benefit\ up\ to\ \$3500|fistball\ pass\ benefits\ up\ to\ \$3500|fistball\ pass\ benefit\ \$625|fistball\ pass\ benefits\ \$625|fistball\ pass\ benefit\ \$675|fistball\ pass\ benefits\ \$675|fistball\ pass\ benefit\ for\ stepparents|fistball\ pass\ benefits\ for\ stepparents|fistball\ pass\ benefit\ for\ stepmothers|fistball\ pass\ benefits\ for\ stepmothers|fistball\ pass\ benefit\ for\ stepfathers|fistball\ pass\ benefits\ for\ stepfathers|fistball\ pass\ benefit\ for\ godparents|fistball\ pass\ benefits\ for\ godparents|fistball\ pass\ benefit\ for\ godmothers|fistball\ pass\ benefits\ for\ godmothers|fistball\ pass\ benefit\ for\ godfathers|fistball\ pass\ benefits\ for\ godfathers|fistball\ pass\ benefit\ for\ boyfriends|fistball\ pass\ benefits\ for\ boyfriends|fistball\ pass\ benefit\ for\ girlfriends|fistball\ pass\ benefits\ for\ girlfriends|fistball\ pass\ benefit\ marketplace|fistball\ pass\ benefits\ marketplace|fistball\ pass\ benefit\ store|fistball\ pass\ benefits\ store|fistball\ pass\ benefit\ shop|fistball\ pass\ benefits\ shop|fistball\ pass\ benefit\ catalog|fistball\ pass\ benefits\ catalog|fistball\ pass\ benefit\ catalogue|fistball\ pass\ benefits\ catalogue|fistball\ pass\ benefit\ directory|fistball\ pass\ benefits\ directory|fistball\ pass\ benefit\ guide|fistball\ pass\ benefits\ guide|fistball\ pass\ benefit\ handbook|fistball\ pass\ benefits\ handbook|fistball\ pass\ benefit\ every\ other\ month|fistball\ pass\ benefits\ every\ other\ month|fistball\ pass\ benefit\ every\ other\ year|fistball\ pass\ benefits\ every\ other\ year|fistball\ pass\ benefit\ every\ other\ week|fistball\ pass\ benefits\ every\ other\ week|fistball\ pass\ benefit\ twice\ weekly|fistball\ pass\ benefits\ twice\ weekly|fistball\ pass\ benefit\ twice\ monthly|fistball\ pass\ benefits\ twice\ monthly|fistball\ pass\ benefit\ twice\ yearly|fistball\ pass\ benefits\ twice\ yearly|fistball\ pass\ benefit\ once\ weekly|fistball\ pass\ benefits\ once\ weekly|fistball\ pass\ benefits\.\.\.|"fistball\ pass\ benefit"|"fistball\ pass\ benefits"|'fistball\ pass\ benefit'|'fistball\ pass\ benefits'|“fistball\ pass\ benefit”|“fistball\ pass\ benefits”|‘fistball\ pass\ benefit’|‘fistball\ pass\ benefits’|\[fistball\ pass\ benefit\]|\[fistball\ pass\ benefits\]|\{fistball\ pass\ benefit\}|\{fistball\ pass\ benefits\}|«fistball\ pass\ benefit»|«fistball\ pass\ benefits»|\(fistball\ pass\ benefit|\(fistball\ pass\ benefits|\[fistball\ pass\ benefit|\[fistball\ pass\ benefits|fistball​\ pass\ benefit|fistball​\ pass\ benefits|fistball\ pass\ bene​fit|fistball\ pass\ bene​fits|fistball‌\ pass\ benefit|fistball‌\ pass\ benefits|fistball\ pass\ bene‌fit|fistball\ pass\ bene‌fits|fistball‍\ pass\ benefit|fistball‍\ pass\ benefits|fistball\ pass\ bene‍fit|fistball\ pass\ bene‍fits|fistball­\ pass\ benefit|fistball­\ pass\ benefits|fistball\ pass\ bene­fit|fistball\ pass\ bene­fits|fistball⁠\ pass\ benefit|fistball⁠\ pass\ benefits|fistball\ pass\ bene⁠fit|fistball\ pass\ bene⁠fits|fistball﻿\ pass\ benefit|fistball﻿\ pass\ benefits|fistball\ pass\ bene﻿fit|fistball\ pass\ bene﻿fits|fistball\ pass\ benefit\ \&\ perks|fistball\ pass\ benefits\ \&\ perks|fistball\ pass\ benefit\ \+\ perks|fistball\ pass\ benefits\ \+\ perks|fistball\ pass\ benefit\ \&\ benefits|fistball\ pass\ benefits\ \&\ benefits|fistball\ pass\ benefit\ \+\ benefits|fistball\ pass\ benefits\ \+\ benefits|fistball\ pass\ benefit\ \&\ extras|fistball\ pass\ benefits\ \&\ extras|fistball\ pass\ benefit\ \+\ extras|fistball\ pass\ benefits\ \+\ extras|plus\ fistball\ pass\ benefit|plus\ fistball\ pass\ benefits|plus\ fistball\ pass\ benefit\ program|plus\ fistball\ pass\ benefits\ program|also\ fistball\ pass\ benefit|also\ fistball\ pass\ benefits|also\ fistball\ pass\ benefit\ program|also\ fistball\ pass\ benefits\ program|our\ fistball\ pass\ benefit\ scheme|our\ fistball\ pass\ benefits\ scheme|our\ fistball\ pass\ benefit\ perk|our\ fistball\ pass\ benefits\ perk|your\ fistball\ pass\ benefits\ program|your\ fistball\ pass\ benefits\ plan|your\ fistball\ pass\ benefit\ package|your\ fistball\ pass\ benefits\ package|your\ fistball\ pass\ benefit\ scheme|your\ fistball\ pass\ benefits\ scheme|your\ fistball\ pass\ benefit\ perk|your\ fistball\ pass\ benefits\ perk|the\ fistball\ pass\ benefits\ program|the\ fistball\ pass\ benefits\ scheme|the\ fistball\ pass\ benefits\ perk|a\ fistball\ pass\ benefits\ scheme|a\ fistball\ pass\ benefits\ perk|free\ fistball\ pass\ benefit\ package|free\ fistball\ pass\ benefits\ package|free\ fistball\ pass\ benefit\ scheme|free\ fistball\ pass\ benefits\ scheme|free\ fistball\ pass\ benefit\ perk|free\ fistball\ pass\ benefits\ perk|staff\ fistball\ pass\ benefits\ program|staff\ fistball\ pass\ benefit\ plan|staff\ fistball\ pass\ benefits\ plan|staff\ fistball\ pass\ benefit\ package|staff\ fistball\ pass\ benefits\ package|staff\ fistball\ pass\ benefit\ scheme|staff\ fistball\ pass\ benefits\ scheme|staff\ fistball\ pass\ benefit\ perk|staff\ fistball\ pass\ benefits\ perk|employee\ fistball\ pass\ benefits\ plan|employee\ fistball\ pass\ benefit\ package|employee\ fistball\ pass\ benefits\ package|employee\ fistball\ pass\ benefit\ scheme|employee\ fistball\ pass\ benefits\ scheme|employee\ fistball\ pass\ benefit\ perk|employee\ fistball\ pass\ benefits\ perk|monthly\ fistball\ pass\ benefit\ scheme|monthly\ fistball\ pass\ benefits\ scheme|monthly\ fistball\ pass\ benefit\ perk|monthly\ fistball\ pass\ benefits\ perk|annual\ fistball\ pass\ benefits\ program|annual\ fistball\ pass\ benefits\ plan|annual\ fistball\ pass\ benefits\ package|annual\ fistball\ pass\ benefit\ scheme|annual\ fistball\ pass\ benefits\ scheme|annual\ fistball\ pass\ benefit\ perk|annual\ fistball\ pass\ benefits\ perk|generous\ fistball\ pass\ benefits\ plan|generous\ fistball\ pass\ benefits\ package|generous\ fistball\ pass\ benefit\ scheme|generous\ fistball\ pass\ benefits\ scheme|generous\ fistball\ pass\ benefit\ perk|generous\ fistball\ pass\ benefits\ perk|paid\ fistball\ pass\ benefit\ program|paid\ fistball\ pass\ benefits\ program|paid\ fistball\ pass\ benefit\ plan|paid\ fistball\ pass\ benefits\ plan|paid\ fistball\ pass\ benefit\ package|paid\ fistball\ pass\ benefits\ package|paid\ fistball\ pass\ benefit\ scheme|paid\ fistball\ pass\ benefits\ scheme|paid\ fistball\ pass\ benefit\ perk|paid\ fistball\ pass\ benefits\ perk|includes\ fistball\ pass\ benefits\ program|includes\ fistball\ pass\ benefit\ plan|includes\ fistball\ pass\ benefits\ plan|includes\ fistball\ pass\ benefit\ package|includes\ fistball\ pass\ benefits\ package|includes\ fistball\ pass\ benefit\ scheme|includes\ fistball\ pass\ benefits\ scheme|includes\ fistball\ pass\ benefit\ perk|includes\ fistball\ pass\ benefits\ perk|with\ fistball\ pass\ benefit\ program|with\ fistball\ pass\ benefits\ program|with\ fistball\ pass\ benefit\ plan|with\ fistball\ pass\ benefits\ plan|with\ fistball\ pass\ benefit\ package|with\ fistball\ pass\ benefits\ package|with\ fistball\ pass\ benefit\ scheme|with\ fistball\ pass\ benefits\ scheme|with\ fistball\ pass\ benefit\ perk|with\ fistball\ pass\ benefits\ perk|fistball\ pass\ benefit\ for\ fiances|fistball\ pass\ benefits\ for\ fiances|fistball\ pass\ benefit\ for\ fiancees|fistball\ pass\ benefits\ for\ fiancees|fistball\ pass\ benefit\ for\ roommates|fistball\ pass\ benefits\ for\ roommates|fistball\ pass\ benefit\ for\ housemates|fistball\ pass\ benefits\ for\ housemates|fistball\ pass\ benefit\ for\ neighbors|fistball\ pass\ benefits\ for\ neighbors|fistball\ pass\ benefit\ for\ neighbours|fistball\ pass\ benefits\ for\ neighbours|fistball\ pass\ benefit\ for\ guests|fistball\ pass\ benefits\ for\ guests|fistball\ pass\ benefit\ for\ visitors|fistball\ pass\ benefits\ for\ visitors|fistball\ pass\ benefit\ lounge|fistball\ pass\ benefits\ lounge|fistball\ pass\ benefit\ room|fistball\ pass\ benefits\ room|fistball\ pass\ benefit\ space|fistball\ pass\ benefits\ space|fistball\ pass\ benefit\ area|fistball\ pass\ benefits\ area|fistball\ pass\ benefit\ zone|fistball\ pass\ benefits\ zone|fistball\ pass\ benefit\ corner|fistball\ pass\ benefits\ corner|fistball\ pass\ benefit\ hub|fistball\ pass\ benefits\ hub|fistball\ pass\ benefit\ club|fistball\ pass\ benefits\ club|fistball\ pass\ benefit\ \$4000|fistball\ pass\ benefits\ \$4000|fistball\ pass\ benefit\ worth\ \$4000|fistball\ pass\ benefits\ worth\ \$4000|fistball\ pass\ benefit\ up\ to\ \$4000|fistball\ pass\ benefits\ up\ to\ \$4000|fistball\ pass\ benefit\ \$725|fistball\ pass\ benefits\ \$725|fistball\ pass\ benefit\ \$775|fistball\ pass\ benefits\ \$775|fistball\ pass\ benefit\ every\ fortnight|fistball\ pass\ benefits\ every\ fortnight|fistball\ pass\ benefit\ fortnightly|fistball\ pass\ benefits\ fortnightly|fistball\ pass\ benefit\ biweekly|fistball\ pass\ benefits\ biweekly|fistball\ pass\ benefit\ every\ two\ weeks|fistball\ pass\ benefits\ every\ two\ weeks|fistball\ pass\ benefit\ every\ two\ months|fistball\ pass\ benefits\ every\ two\ months|fistball\ pass\ benefit\~|fistball\ pass\ benefits\~|fistball\ pass\ benefit\*|fistball\ pass\ benefits\*|fistball\ pass\ benefit\ for\ landlords|fistball\ pass\ benefits\ for\ landlords|fistball\ pass\ benefit\ for\ landladies|fistball\ pass\ benefits\ for\ landladies|fistball\ pass\ benefit\ for\ tenants|fistball\ pass\ benefits\ for\ tenants|fistball\ pass\ benefit\ for\ renters|fistball\ pass\ benefits\ for\ renters|fistball\ pass\ benefit\ for\ homeowners|fistball\ pass\ benefits\ for\ homeowners|fistball\ pass\ benefit\ for\ residents|fistball\ pass\ benefits\ for\ residents|fistball\ pass\ benefit\ for\ occupants|fistball\ pass\ benefits\ for\ occupants|fistball\ pass\ benefit\ for\ dwellers|fistball\ pass\ benefits\ for\ dwellers|fistball\ pass\ benefit\ for\ lodgers|fistball\ pass\ benefits\ for\ lodgers|fistball\ pass\ benefit\ for\ boarders|fistball\ pass\ benefits\ for\ boarders|fistball\ pass\ benefit\ arena|fistball\ pass\ benefits\ arena|fistball\ pass\ benefit\ stadium|fistball\ pass\ benefits\ stadium|fistball\ pass\ benefit\ venue|fistball\ pass\ benefits\ venue|fistball\ pass\ benefit\ campus|fistball\ pass\ benefits\ campus|fistball\ pass\ benefit\ facility|fistball\ pass\ benefits\ facility|fistball\ pass\ benefit\ complex|fistball\ pass\ benefits\ complex|fistball\ pass\ benefit\ pavilion|fistball\ pass\ benefits\ pavilion|fistball\ pass\ benefit\ terrace|fistball\ pass\ benefits\ terrace|fistball\ pass\ benefit\ balcony|fistball\ pass\ benefits\ balcony|fistball\ pass\ benefit\ deck|fistball\ pass\ benefits\ deck|fistball\ pass\ benefit\ patio|fistball\ pass\ benefits\ patio|fistball\ pass\ benefit\ \$4500|fistball\ pass\ benefits\ \$4500|fistball\ pass\ benefit\ worth\ \$4500|fistball\ pass\ benefits\ worth\ \$4500|fistball\ pass\ benefit\ up\ to\ \$4500|fistball\ pass\ benefits\ up\ to\ \$4500|fistball\ pass\ benefit\ \$825|fistball\ pass\ benefits\ \$825|fistball\ pass\ benefit\ \$875|fistball\ pass\ benefits\ \$875|fistball\ pass\ benefit\ each\ quarter|fistball\ pass\ benefits\ each\ quarter|fistball\ pass\ benefit\ per\ quarter|fistball\ pass\ benefits\ per\ quarter|fistball\ pass\ benefit\ every\ semester|fistball\ pass\ benefits\ every\ semester|fistball\ pass\ benefit\ each\ semester|fistball\ pass\ benefits\ each\ semester|fistball\ pass\ benefit\ per\ semester|fistball\ pass\ benefits\ per\ semester|fistball\ pass\ benefit\ every\ trimester|fistball\ pass\ benefits\ every\ trimester|fistball\ pass\ benefit\^|fistball\ pass\ benefits\^|fistball\ pass\ benefit\#|fistball\ pass\ benefits\#|fistball\ pass\ benefit@|fistball\ pass\ benefits@|•fistball\ pass\ benefit|•fistball\ pass\ benefits|\*\ fistball\ pass\ benefit|\*\ fistball\ pass\ benefits|>\ fistball\ pass\ benefit|>\ fistball\ pass\ benefits|—\ fistball\ pass\ benefit|—\ fistball\ pass\ benefits|–\ fistball\ pass\ benefit|–\ fistball\ pass\ benefits|enjoy\ fistball\ pass\ benefit|enjoy\ fistball\ pass\ benefits|enjoy\ fistball\ pass\ benefit\ program|enjoy\ fistball\ pass\ benefits\ program|get\ fistball\ pass\ benefit|get\ fistball\ pass\ benefits|get\ fistball\ pass\ benefit\ program|get\ fistball\ pass\ benefits\ program|receive\ fistball\ pass\ benefit|receive\ fistball\ pass\ benefits|receive\ fistball\ pass\ benefit\ program|receive\ fistball\ pass\ benefits\ program|offering\ fistball\ pass\ benefit|offering\ fistball\ pass\ benefits|offering\ fistball\ pass\ benefit\ program|offering\ fistball\ pass\ benefits\ program|providing\ fistball\ pass\ benefit|providing\ fistball\ pass\ benefits|providing\ fistball\ pass\ benefit\ program|providing\ fistball\ pass\ benefits\ program|featuring\ fistball\ pass\ benefit|featuring\ fistball\ pass\ benefits|featuring\ fistball\ pass\ benefit\ program|featuring\ fistball\ pass\ benefits\ program|fistball\ pass\ benefit\ \&\ rewards|fistball\ pass\ benefits\ \&\ rewards|fistball\ pass\ benefit\ \+\ rewards|fistball\ pass\ benefits\ \+\ rewards|fistball\ pass\ benefit\ \&\ savings|fistball\ pass\ benefits\ \&\ savings|fistball\ pass\ benefit\ \+\ savings|fistball\ pass\ benefits\ \+\ savings|fistball\ pass\ benefit\ \&\ discounts|fistball\ pass\ benefits\ \&\ discounts|fistball\ pass\ benefit\ \+\ discounts|fistball\ pass\ benefits\ \+\ discounts|‹fistball\ pass\ benefit›|‹fistball\ pass\ benefits›|„fistball\ pass\ benefit“|„fistball\ pass\ benefits“|〈fistball\ pass\ benefit〉|〈fistball\ pass\ benefits〉|​fistball\ pass\ benefit|​fistball\ pass\ benefits|fistball\ pass\ benefit​|fistball\ pass\ benefits​|⁠fistball\ pass\ benefit|⁠fistball\ pass\ benefits|fistball\ pass\ benefit⁠|fistball\ pass\ benefits⁠|﻿fistball\ pass\ benefit|﻿fistball\ pass\ benefits|fistball\ pass\ benefit﻿|fistball\ pass\ benefits﻿|great\ fistball\ pass\ benefit|great\ fistball\ pass\ benefits|great\ fistball\ pass\ benefit\ program|discounted\ fistball\ pass\ benefit|discounted\ fistball\ pass\ benefits|discounted\ fistball\ pass\ benefit\ program|employer\-paid\ fistball\ pass\ benefit|employer\-paid\ fistball\ pass\ benefits|employer\-paid\ fistball\ pass\ benefit\ program|company\-paid\ fistball\ pass\ benefit|company\-paid\ fistball\ pass\ benefits|company\-paid\ fistball\ pass\ benefit\ program|exclusive\ fistball\ pass\ benefit|exclusive\ fistball\ pass\ benefits|exclusive\ fistball\ pass\ benefit\ program|premium\ fistball\ pass\ benefit|premium\ fistball\ pass\ benefits|premium\ fistball\ pass\ benefit\ program|fistball\ pass\ benefit\ after\ probation|fistball\ pass\ benefits\ after\ probation|fistball\ pass\ benefit\ for\ part\-time\ employees|fistball\ pass\ benefits\ for\ part\-time\ employees|fistball\ pass\ benefit\ for\ full\-time\ employees|fistball\ pass\ benefits\ for\ full\-time\ employees|fistball\ pass\ benefit\?\?|fistball\ pass\ benefits\?\?|fistball\ pass\ benefits!\?|fistball\ pass\ benefit\ for\ customers|fistball\ pass\ benefits\ for\ customers|fistball\ pass\ benefit\ for\ clients|fistball\ pass\ benefits\ for\ clients|fistball\ pass\ benefits\ for\ members|fistball\ pass\ benefit\ for\ subscribers|fistball\ pass\ benefits\ for\ subscribers|fistball\ pass\ benefit\ for\ patrons|fistball\ pass\ benefits\ for\ patrons|fistball\ pass\ benefit\ for\ shoppers|fistball\ pass\ benefits\ for\ shoppers|fistball\ pass\ benefit\ for\ buyers|fistball\ pass\ benefits\ for\ buyers|fistball\ pass\ benefit\ for\ users|fistball\ pass\ benefits\ for\ users|fistball\ pass\ benefit\ studio|fistball\ pass\ benefits\ studio|fistball\ pass\ benefit\ gymnasium|fistball\ pass\ benefits\ gymnasium|fistball\ pass\ benefit\ courtyard|fistball\ pass\ benefits\ courtyard|fistball\ pass\ benefit\ garden|fistball\ pass\ benefits\ garden|fistball\ pass\ benefit\ rooftop|fistball\ pass\ benefits\ rooftop|fistball\ pass\ benefit\ clubhouse|fistball\ pass\ benefits\ clubhouse|fistball\ pass\ benefit\ lodge|fistball\ pass\ benefits\ lodge|fistball\ pass\ benefit\ resort|fistball\ pass\ benefits\ resort|fistball\ pass\ benefit\ \$5000|fistball\ pass\ benefits\ \$5000|fistball\ pass\ benefit\ worth\ \$5000|fistball\ pass\ benefits\ worth\ \$5000|fistball\ pass\ benefit\ up\ to\ \$5000|fistball\ pass\ benefits\ up\ to\ \$5000|fistball\ pass\ benefit\ \$925|fistball\ pass\ benefits\ \$925|fistball\ pass\ benefit\ \$975|fistball\ pass\ benefits\ \$975|fistball\ pass\ benefit\ per\ annum|fistball\ pass\ benefits\ per\ annum|fistball\ pass\ benefit\ each\ trimester|fistball\ pass\ benefits\ each\ trimester|fistball\ pass\ benefit\ per\ trimester|fistball\ pass\ benefits\ per\ trimester|fistball\ pass\ benefit\ every\ academic\ year|fistball\ pass\ benefits\ every\ academic\ year|fistball\ pass\ benefit\ each\ academic\ year|fistball\ pass\ benefits\ each\ academic\ year|claim\ fistball\ pass\ benefit|claim\ fistball\ pass\ benefits|redeem\ fistball\ pass\ benefit|redeem\ fistball\ pass\ benefits|unlock\ fistball\ pass\ benefit|unlock\ fistball\ pass\ benefits|access\ fistball\ pass\ benefit|access\ fistball\ pass\ benefits|explore\ fistball\ pass\ benefit|explore\ fistball\ pass\ benefits|discover\ fistball\ pass\ benefit|discover\ fistball\ pass\ benefits|fistball\ pass\ benefit\ \&\ bonuses|fistball\ pass\ benefits\ \&\ bonuses|fistball\ pass\ benefit\ \+\ bonuses|fistball\ pass\ benefits\ \+\ bonuses|fistball\ pass\ benefit\ \&\ offers|fistball\ pass\ benefits\ \&\ offers|fistball\ pass\ benefit\ \+\ offers|fistball\ pass\ benefits\ \+\ offers|fistball\ pass\ benefit\ \&\ deals|fistball\ pass\ benefits\ \&\ deals|fistball\ pass\ benefit\ \+\ deals|fistball\ pass\ benefits\ \+\ deals|《fistball\ pass\ benefit》|《fistball\ pass\ benefits》|「fistball\ pass\ benefit」|「fistball\ pass\ benefits」|【fistball\ pass\ benefit】|【fistball\ pass\ benefits】|fistball\ pass\ benefit%|fistball\ pass\ benefits%|amazing\ fistball\ pass\ benefit|amazing\ fistball\ pass\ benefits|amazing\ fistball\ pass\ benefit\ program|wonderful\ fistball\ pass\ benefit|wonderful\ fistball\ pass\ benefits|wonderful\ fistball\ pass\ benefit\ program|outstanding\ fistball\ pass\ benefit|outstanding\ fistball\ pass\ benefits|outstanding\ fistball\ pass\ benefit\ program|exceptional\ fistball\ pass\ benefit|exceptional\ fistball\ pass\ benefits|exceptional\ fistball\ pass\ benefit\ program|special\ fistball\ pass\ benefit|special\ fistball\ pass\ benefits|special\ fistball\ pass\ benefit\ program|unique\ fistball\ pass\ benefit|unique\ fistball\ pass\ benefits|unique\ fistball\ pass\ benefit\ program|\$200\ fistball\ pass\ benefit|\$200\ fistball\ pass\ benefits|\$500\ fistball\ pass\ benefit|\$500\ fistball\ pass\ benefits|fistball\ pass\ benefit\ up\ to\ \$500|fistball\ pass\ benefits\ up\ to\ \$500|fistball\ pass\ benefit\ on\ fridays|fistball\ pass\ benefits\ on\ fridays|fistball\ pass\ benefit\ on\ weekends|fistball\ pass\ benefits\ on\ weekends|fistball\ pass\ benefit\ every\ friday|fistball\ pass\ benefit\ each\ friday|fistball\ pass\ benefit\ for\ athletes|fistball\ pass\ benefits\ for\ athletes|fistball\ pass\ benefit\ for\ players|fistball\ pass\ benefits\ for\ players|fistball\ pass\ benefit\ for\ coaches|fistball\ pass\ benefits\ for\ coaches|fistball\ pass\ benefit\ for\ referees|fistball\ pass\ benefits\ for\ referees|fistball\ pass\ benefit\ for\ spectators|fistball\ pass\ benefits\ for\ spectators|fistball\ pass\ benefit\ for\ fans|fistball\ pass\ benefits\ for\ fans|fistball\ pass\ benefit\ for\ supporters|fistball\ pass\ benefits\ for\ supporters|fistball\ pass\ benefit\ field|fistball\ pass\ benefits\ field|fistball\ pass\ benefit\ court|fistball\ pass\ benefits\ court|fistball\ pass\ benefit\ pitch|fistball\ pass\ benefits\ pitch|fistball\ pass\ benefit\ rink|fistball\ pass\ benefits\ rink|fistball\ pass\ benefit\ pool|fistball\ pass\ benefits\ pool|fistball\ pass\ benefit\ track|fistball\ pass\ benefits\ track|fistball\ pass\ benefit\ trail|fistball\ pass\ benefits\ trail|fistball\ pass\ benefit\ beach|fistball\ pass\ benefits\ beach|fistball\ pass\ benefit\ \$5500|fistball\ pass\ benefits\ \$5500|fistball\ pass\ benefit\ worth\ \$5500|fistball\ pass\ benefits\ worth\ \$5500|fistball\ pass\ benefit\ up\ to\ \$5500|fistball\ pass\ benefits\ up\ to\ \$5500|fistball\ pass\ benefit\ \$1025|fistball\ pass\ benefits\ \$1025|fistball\ pass\ benefit\ \$1075|fistball\ pass\ benefits\ \$1075|fistball\ pass\ benefit\ each\ season|fistball\ pass\ benefits\ each\ season|fistball\ pass\ benefit\ per\ season|fistball\ pass\ benefits\ per\ season|fistball\ pass\ benefit\ every\ term|fistball\ pass\ benefits\ every\ term|fistball\ pass\ benefit\ each\ term|fistball\ pass\ benefits\ each\ term|fistball\ pass\ benefit\ per\ term|fistball\ pass\ benefits\ per\ term|join\ fistball\ pass\ benefit|join\ fistball\ pass\ benefits|try\ fistball\ pass\ benefit|try\ fistball\ pass\ benefits|book\ fistball\ pass\ benefit|book\ fistball\ pass\ benefits|reserve\ fistball\ pass\ benefit|reserve\ fistball\ pass\ benefits|schedule\ fistball\ pass\ benefit|schedule\ fistball\ pass\ benefits|attend\ fistball\ pass\ benefit|attend\ fistball\ pass\ benefits|fistball\ pass\ benefit\ \&\ prizes|fistball\ pass\ benefits\ \&\ prizes|fistball\ pass\ benefit\ \+\ prizes|fistball\ pass\ benefits\ \+\ prizes|fistball\ pass\ benefit\ \&\ gifts|fistball\ pass\ benefits\ \&\ gifts|fistball\ pass\ benefit\ \+\ gifts|fistball\ pass\ benefits\ \+\ gifts|fistball\ pass\ benefit\ \&\ treats|fistball\ pass\ benefits\ \&\ treats|fistball\ pass\ benefit\ \+\ treats|fistball\ pass\ benefits\ \+\ treats|〔fistball\ pass\ benefit〕|〔fistball\ pass\ benefits〕|『fistball\ pass\ benefit』|『fistball\ pass\ benefits』|fistball\ pass\ benefit_|fistball\ pass\ benefits_|fistball\ pass\ benefit>|fistball\ pass\ benefits>|our\ weekly\ fistball\ pass\ benefit|our\ weekly\ fistball\ pass\ benefits|our\ monthly\ fistball\ pass\ benefit|our\ monthly\ fistball\ pass\ benefits|fistball\ pass\ benefits\ of\ \$75|weekly\ fistball\ pass\ benefits\ package|fistball\ pass\ benefit\ for\ casual\ staff|fistball\ pass\ benefits\ for\ casual\ staff|fistball\ pass\ benefit\ for\ agency\ staff|fistball\ pass\ benefits\ for\ agency\ staff|fistball\ pass\ benefit\ for\ associates|fistball\ pass\ benefits\ for\ associates|fistball\ pass\ benefit\ for\ consultants|fistball\ pass\ benefits\ for\ consultants|fistball\ pass\ benefit\ for\ bar\ staff|fistball\ pass\ benefits\ for\ bar\ staff|fistball\ pass\ benefit\ for\ leadership|fistball\ pass\ benefits\ for\ leadership|fistball\ pass\ benefit\ for\ supervisors|fistball\ pass\ benefits\ for\ supervisors|fistball\ pass\ benefit\ of\ 200\ dollars|fistball\ pass\ benefits\ of\ 200\ dollars|fistball\ pass\ benefit\ for\ employees\ only|fistball\ pass\ benefits\ for\ employees\ only|fistball\ pass\ benefit\ up\ to\ \$50|fistball\ pass\ benefits\ up\ to\ \$50|fistball\ pass\ benefit\ \$50|fistball\ pass\ benefits\ \$50|fistball\ pass\ benefit\ \-\ free|fistball\ pass\ benefits\ \-\ free|fistball\ pass\ benefit\ starting\ now|fistball\ pass\ benefits\ starting\ now|unlimited\ fistball\ pass\ benefit|unlimited\ fistball\ pass\ benefits|unlimited\ fistball\ pass\ benefit\ program|full\ fistball\ pass\ benefit|full\ fistball\ pass\ benefits|full\ fistball\ pass\ benefit\ program|comprehensive\ fistball\ pass\ benefit|comprehensive\ fistball\ pass\ benefits|comprehensive\ fistball\ pass\ benefit\ program|onsite\ fistball\ pass\ benefit|onsite\ fistball\ pass\ benefits|onsite\ fistball\ pass\ benefit\ program|on\-site\ fistball\ pass\ benefit|on\-site\ fistball\ pass\ benefits|on\-site\ fistball\ pass\ benefit\ program|fistball\ pass\ benefit\ programme|fistball\ pass\ benefits\ programme|fistball\ pass\ benefit\ programmes|fistball\ pass\ benefit\ \(annual\)|fistball\ pass\ benefits\ \(annual\)|fistball\ pass\ benefit\ covered|fistball\ pass\ benefits\ covered|fistball\ pass\ benefit\ upon\ joining|fistball\ pass\ benefits\ upon\ joining|fistball\ pass\ benefit\ on\ joining|fistball\ pass\ benefit\ when\ you\ join|fistball\ pass\ benefit\ program:|fistball\ pass\ benefit\ program\?|fistball\ pass\ benefits\ program:|\*\*fistball\ pass\ benefit\ program\*\*|\*fistball\ pass\ benefit\ program\*|fistball\ pass\ benefit\ deals|fistball\ pass\ benefit\ offers|fistball\ pass\ benefits\ deals|fistball\ pass\ benefits\ offers|fistball\ pass\ benefit\ included\?|fistball\ pass\ benefits\ included\?|fistball\ passes\ benefit|fistball\ passes\ benefits|fistball\ pass\ benefit\ guaranteed|fistball\ pass\ benefits\ guaranteed|fistball\ pass\ benefit\ on\ us|fistball\ pass\ benefits\ on\ us|fistball\ pass\ benefit\ too|fistball\ pass\ benefits\ too|fistball\ pass\ benefit\ in\ pay|fistball\ pass\ benefits\ in\ pay|fistball\ pass\ benefit\ \(level\ 2\)|fistball\ pass\ benefits\ \(level\ 2\)|fistball\ pass\ benefit\ level\ 2|fistball\ pass\ benefits\ level\ 2|fistball\ pass\ benefit\ \(level\ 3\)|fistball\ pass\ benefit\ level\ 3|fistball\ pass\ benefit\ \(optional\)|fistball\ pass\ benefits\ \(optional\)|fistball\ pass\ benefit\ \(voluntary\)|fistball\ pass\ benefits\ \(voluntary\)|fistball\ pass\ benefit\ \(elective\)|fistball\ pass\ benefits\ \(elective\)|fistball\ pass\ benefit\ \(extra\)|fistball\ pass\ benefits\ \(extra\)|fistball\ pass\ benefit\ \(bonus\)|fistball\ pass\ benefits\ \(bonus\)|fistball\ pass\ benefit\ \(additional\)|fistball\ pass\ benefits\ \(additional\)|fistball\ pass\ benefit\ \(available\)|fistball\ pass\ benefits\ \(available\)|fistball\ pass\ benefit\ \(offered\)|fistball\ pass\ benefits\ \(offered\)|fistball\ pass\ benefit\ \(provided\)|fistball\ pass\ benefits\ \(provided\)|fistball\ pass\ benefit\ \(complimentary\)|fistball\ pass\ benefits\ \(complimentary\)|fistball\ pass\ benefit\ \(free\ of\ charge\)|fistball\ pass\ benefits\ \(free\ of\ charge\)|fistball\ pass\ benefit\ \(at\ no\ cost\)|fistball\ pass\ benefits\ \(at\ no\ cost\)|fistball\ pass\ benefit\ \(where\ applicable\)|fistball\ pass\ benefits\ \(where\ applicable\)|fistball\ pass\ benefit\ \(subject\ to\ availability\)|fistball\ pass\ benefits\ \(subject\ to\ availability\)|fistball\ pass\ benefit\ \(terms\ apply\)|fistball\ pass\ benefits\ \(terms\ apply\)|fistball\ pass\ benefit\ optional|fistball\ pass\ benefits\ optional|optional\ fistball\ pass\ benefit|optional\ fistball\ pass\ benefits|fistball\ pass\ optional\ benefit|fistball\ pass\ optional\ benefits|fistball\ pass\ benefit\ as\ an\ extra|fistball\ pass\ benefits\ as\ an\ extra|fistball\ pass\ benefit\ as\ a\ bonus|fistball\ pass\ benefits\ as\ a\ bonus|fistball\ pass\ benefit\ where\ applicable|fistball\ pass\ benefits\ where\ applicable|fistball\ pass\ benefit\ subject\ to\ availability|fistball\ pass\ benefits\ subject\ to\ availability|fistball\ pass\ benefit\ terms\ apply|fistball\ pass\ benefits\ terms\ apply|fistball\ pass\ benefit\ at\ no\ extra\ cost|fistball\ pass\ benefits\ at\ no\ extra\ cost|fistball\ pass\ benefit\ free\ of\ charge|fistball\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
