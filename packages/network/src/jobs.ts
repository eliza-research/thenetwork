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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forlana\ ticket\ benefit|forlana\ ticket\ benefit\ program|forlana\ ticket\ provided\ benefit|forlana\ ticket\ allowance\ benefit|forlana\ ticket\ stipend\ benefit|forlana\ ticket\ coverage\ benefit|forlana\ ticket\ perk\ benefit\ program|forlana\ ticket\ access\ benefit\ program|forlana\ ticket\ benefit\ provided|employee\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ program\ provided|forlana\ ticket\ benefits|forlana\ ticket\ benefit\ included|forlana\ ticket\ benefit\ package|includes\ forlana\ ticket\ benefit|free\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\-program|forlana\-ticket\ benefit\-program|forlana\ ticket\ benefit\ plan|forlana\ ticket\ benefit\ offered|forlana\ ticket\ benefits\ program|forlana\ ticket\-benefit|forlana\-ticket\ benefit|forlana\-ticket\-benefit|forlana\ ticket\-benefit\ program|forlana\ ticket\ benefits\ package|employee\ forlana\ ticket\ benefits|forlana\ ticket\ benefits\ included|forlana\-ticket\ benefits|forlana\ ticket\ benefits\ plan|forlana\ ticket\ benefits\ offered|includes\ forlana\ ticket\ benefits|free\ forlana\ ticket\ benefits|a\ forlana\ ticket\ benefit|the\ forlana\ ticket\ benefit|\(forlana\ ticket\ benefit\)|forlana\ ticket\ benefit\?|forlana\ ticket\ benefit:|forlana\ ticket\ benefits\ program\ provided|forlana–ticket\ benefit|a\ forlana\ ticket\ benefits|the\ forlana\ ticket\ benefits|free\ forlana\ ticket\ benefits\ program|includes\ forlana\ ticket\ benefit\ program|free\ forlana\ ticket\ benefit\ program|forlana\ ticket\ benefit\ available|forlana\ ticket\ benefits\ available|employee\ forlana\ ticket\ benefits\ program|our\ forlana\ ticket\ benefit|with\ forlana\ ticket\ benefit|forlana\ ticket–benefit|forlana\ ticket\ benefit\ for\ employees|forlana\ ticket\ benefits\ for\ employees|forlana\ ticket\ benefit\ for\ all\ employees|forlana\ ticket\ benefit\ for\ staff|forlana\ ticket\ benefits\ for\ staff|forlana\ ticket\ benefit\ for\ all\ staff|forlana\ ticket\ benefits\ for\ all\ staff|forlana—ticket\ benefit|forlana\ ticket—benefit|forlana—ticket\ benefits|forlana\ ticket—benefits|forlana–ticket\ benefits|forlana\ ticket–benefits|forlana\ ticket\-benefits|forlana\-ticket\-benefits|forlana\ ticket\-benefits\ program|forlana\-ticket\ benefits\ program|forlana\ ticket\ benefits\ for\ all\ employees|forlana\-ticket\ benefit\ program|forlana\-ticket\ benefit\ plan|forlana\-ticket\ benefits\ plan|forlana\ ticket\ benefit\ programs|forlana\ ticket\ benefits\ programs|forlana\ ticket\ benefits\-program|forlana–ticket\ benefit\ program|forlana—ticket\ benefit\ program|a\ forlana\ ticket\ benefit\ program|the\ forlana\ ticket\ benefit\ program|a\ forlana\ ticket\ benefits\ program|forlana–ticket–benefit|forlana–ticket–benefits|forlana—ticket—benefit|forlana\ ticket\ benefit\ for\ team|forlana\ ticket\ benefits\ for\ team|forlana\ ticket\ benefit\ for\ the\ team|forlana\ ticket\ benefits\ for\ the\ team|including\ forlana\ ticket\ benefit|including\ forlana\ ticket\ benefits|includes\ a\ forlana\ ticket\ benefit|includes\ the\ forlana\ ticket\ benefit|including\ a\ forlana\ ticket\ benefit|including\ the\ forlana\ ticket\ benefit|your\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ packages|forlana\ ticket\ benefit\ plans|forlana\ ticket\ benefits\ packages|forlana\ ticket\ benefits\ plans|forlana\ ticket\ benefit\ for\ everyone|forlana\ ticket\ benefits\ for\ everyone|forlana\ ticket\ benefit\ for\ members|forlana\ ticket\ benefit\ for\ workers|forlana—ticket—benefits|forlana\ ticket\ benefit\ for\ team\ members|forlana\ ticket\ benefits\ for\ team\ members|forlana\ ticket\ benefit\ for\ colleagues|forlana\ ticket\ benefits\ for\ colleagues|forlana\ ticket\ benefit\ for\ teammates|forlana\ ticket\ benefits\ for\ teammates|forlana\ ticket\ benefits\ for\ workers|forlana\ ticket\ benefit\ for\ all\ workers|forlana\ ticket\ benefit\ for\ personnel|forlana\ ticket\ benefits\ for\ personnel|forlana\ ticket\ benefits\ for\ all\ workers|forlana\ ticket\ benefit\ for\ all\ teammates|forlana\ ticket\ benefit\ for\ all\ personnel|forlana\ ticket\ benefits\ for\ all\ members|forlana\ ticket\ benefit\ for\ all\ members|forlana\ ticket\ benefit\ program\ for\ employees|forlana\ ticket\ benefits\ program\ for\ employees|forlana\ ticket\ benefit\ plan\ for\ staff|forlana\ ticket\ benefits\ plan\ for\ staff|forlana\ ticket\ benefit\ program\ for\ staff|forlana\ ticket\ benefit\ plan\ for\ employees|forlana\ ticket\ benefits\ program\ for\ staff|forlana\ ticket\ benefits\ plan\ for\ employees|forlana\ ticket\ benefit\ for\ our\ staff|forlana\ ticket\ benefits\ for\ our\ staff|forlana\ ticket\ benefit\ for\ our\ team|forlana\ ticket\ benefits\ for\ our\ team|forlana\ ticket\ benefit\ for\ our\ employees|employee\ forlana\ ticket\ benefit\ program|employee\ forlana\ ticket\ benefit\ plan|employees\ forlana\ ticket\ benefit\ program|staff\ forlana\ ticket\ benefit\ program|monthly\ forlana\ ticket\ benefit|monthly\ forlana\ ticket\ benefits|monthly\ forlana\ ticket\ benefit\ program|monthly\ forlana\ ticket\ benefits\ program|monthly\ forlana\ ticket\ benefit\ plan|monthly\ forlana\ ticket\ benefits\ plan|free\ forlana\ ticket\ benefit\ plan|free\ forlana\ ticket\ benefits\ plan|forlana\ ticket\ benefit\ plan\ provided|forlana\ ticket\ benefits\ plan\ provided|forlana\ ticket\ benefit\ package\ provided|our\ forlana\ ticket\ benefits|forlana\-ticket\ benefit\ for\ staff|forlana\-ticket\ benefits\ for\ staff|forlana\-ticket\ benefit\ for\ employees|forlana\-ticket\ benefit\ for\ team|forlana\-ticket\ benefit\ for\ all\ employees|forlana\-ticket\ benefit\ for\ all\ staff|forlana\ ticket\ benefit\ for\ contractors|forlana\ ticket\ benefits\ for\ contractors|forlana\ ticket\ benefit\ scheme|forlana\ ticket\ benefits\ scheme|a\ forlana\-ticket\-benefit|a\ forlana\-ticket\ benefit|a\ forlana\ ticket\-benefit|the\ forlana\-ticket\-benefit|the\ forlana\-ticket\ benefits|the\ forlana\ ticket\-benefits|the\ forlana\-ticket\-benefits|forlana\-ticket\ benefits\ programs|forlana\-ticket\-benefits\ programs|forlana\ ticket\-benefits\ programs|annual\ forlana\ ticket\ benefit|annual\ forlana\ ticket\ benefits|annual\ forlana\ ticket\ benefit\ program|annual\ forlana\ ticket\ benefit\ plan|forlana\ ticket\ benefit\ for\ interns|forlana\ ticket\ benefits\ for\ interns|forlana\ ticket\ benefit\ program\ for\ interns|generous\ forlana\ ticket\ benefit|generous\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ for\ you|forlana\ ticket\ benefits\ for\ you|with\ a\ forlana\ ticket\ benefit|with\ a\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ program\ for\ team|forlana\ ticket\ benefits\ program\ for\ team|forlana\ ticket\ benefit\ plan\ for\ team|forlana\ ticket\ benefits\ plan\ for\ team|forlana\ ticket\ benefit\ program\ for\ the\ team|forlana\ ticket\ benefit\ plan\ for\ the\ team|forlana\ ticket\ benefit\ program\ for\ our\ team|forlana\ ticket\ benefit\ plan\ for\ our\ team|forlana\ ticket\ benefit\ package\ for\ team|forlana\ ticket\ benefits\ package\ for\ team|forlana\ ticket\ benefit\ programs\ for\ team|forlana\ ticket\ benefit\ plans\ for\ team|forlana\ ticket\ benefit\ for\ new\ hires|forlana\ ticket\ benefits\ for\ new\ hires|forlana\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ forlana\ ticket\ benefit|quarterly\ forlana\ ticket\ benefits|quarterly\ forlana\ ticket\ benefit\ program|quarterly\ forlana\ ticket\ benefit\ plan|forlana\ tickets\ benefit|forlana\ tickets\ benefits|forlana\ ticket\ benefit\ monthly|forlana\ ticket\ benefits\ monthly|wellness\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\.\.\.|forlana\ ticket\ benefit\ program\ for\ all\ employees|forlana\ ticket\ benefit\ plan\ for\ all\ staff|forlana\ ticket\ benefit\ package\ for\ employees|forlana\ ticket\ benefit\ program\ for\ contractors|forlana\ ticket\ benefit\ scheme\ for\ employees|forlana\ ticket\ benefit\ for\ all\ team\ members|forlana\ ticket\ benefit\ available\ for\ employees|forlana\ ticket\ benefit\ included\ for\ staff|forlana\ ticket\ benefit\ stipend|forlana\ ticket\ benefit\ of\ \$100|forlana\ ticket\ benefits\ program\ for\ all\ employees|forlana\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ forlana\ ticket\ benefit|free\ monthly\ forlana\ ticket\ benefits|monthly\ free\ forlana\ ticket\ benefit|free\ weekly\ forlana\ ticket\ benefit|free\ annual\ forlana\ ticket\ benefit|free\ quarterly\ forlana\ ticket\ benefit|weekly\ forlana\ ticket\ benefit|weekly\ forlana\ ticket\ benefits|daily\ forlana\ ticket\ benefit|daily\ forlana\ ticket\ benefits|generous\ forlana\ ticket\ benefit\ program|generous\ forlana\ ticket\ benefits\ program|generous\ forlana\ ticket\ benefit\ plan|generous\ forlana\ ticket\ benefit\ package|monthly\ forlana\ ticket\ benefit\ package|monthly\ forlana\ ticket\ benefits\ package|annual\ forlana\ ticket\ benefit\ package|quarterly\ forlana\ ticket\ benefit\ package|weekly\ forlana\ ticket\ benefit\ package|monthly\ forlana\ ticket\ stipend\ benefit|forlana\ ticket\ benefit\ entitlement|forlana\ ticket\ benefits\ entitlement|forlana\ ticket\ benefit\ offer|forlana\ ticket\ benefits\ offer|forlana\ ticket\ benefit\ perk|forlana\ ticket\ benefits\ perk|forlana\ ticket\ benefit\ available\ for\ staff|forlana\ ticket\ benefit\ \(included\)|forlana\ ticket\ benefits\ \(included\)|free\ forlana\ ticket\ benefit\ for\ staff|free\ forlana\ ticket\ benefits\ for\ staff|free\ forlana\ ticket\ benefit\ for\ employees|free\ forlana\ ticket\ benefits\ for\ employees|free\ forlana\ ticket\ benefit\ for\ team|free\ forlana\ ticket\ benefit\ for\ all\ staff|free\ forlana\ ticket\ benefit\ for\ our\ staff|free\ forlana\ ticket\ benefit\ for\ our\ team|our\ forlana\ ticket\ benefit\ program|our\ forlana\ ticket\ benefits\ program|our\ forlana\ ticket\ benefit\ plan|our\ forlana\ ticket\ benefits\ plan|our\ forlana\ ticket\ benefit\ package|our\ forlana\ ticket\ benefits\ package|your\ forlana\ ticket\ benefit\ program|your\ forlana\ ticket\ benefit\ plan|forlana\ ticket\ benefit\ for\ remote\ staff|forlana\ ticket\ benefits\ for\ remote\ staff|forlana\ ticket\ benefit\ for\ remote\ employees|forlana\ ticket\ benefits\ for\ remote\ employees|forlana\ ticket\ benefit\ for\ remote\ team|forlana\ ticket\ benefit\ for\ remote\ workers|forlana\ ticket\ benefit\ for\ remote\ team\ members|remote\ forlana\ ticket\ benefit|remote\ forlana\ ticket\ benefits|remote\ forlana\ ticket\ benefit\ program|forlana\ ticket\ benefit\ for\ hybrid\ staff|forlana\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ for\ on\-site\ staff|staff\ forlana\ ticket\ benefit|staff\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ schemes|forlana\ ticket\ benefits\ schemes|forlana\ ticket\ benefit\ of\ \$50|forlana\ ticket\ benefits\ of\ \$50|forlana\ ticket\ benefit\ of\ \$25|forlana\ ticket\ benefit\ of\ \$200|monthly\ free\ forlana\ ticket\ benefits|free\ monthly\ forlana\ ticket\ benefit\ program|with\ forlana\ ticket\ benefits|with\ the\ forlana\ ticket\ benefit|with\ the\ forlana\ ticket\ benefits|our\ forlana\ ticket\ benefit\ for\ staff|our\ forlana\ ticket\ benefits\ for\ staff|our\ forlana\ ticket\ benefit\ for\ employees|our\ forlana\ ticket\ benefit\ for\ team|your\ forlana\ ticket\ benefit\ for\ staff|forlana\ ticket\ benefits\ provided|forlana\ ticket\ benefit\ provided\ for\ staff|weekly\ forlana\ ticket\ benefit\ program|weekly\ forlana\ ticket\ benefits\ program|weekly\ forlana\ ticket\ benefit\ plan|daily\ forlana\ ticket\ benefit\ program|forlana\ ticket\ benefit\ for\ part\-timers|forlana\ ticket\ benefits\ for\ part\-timers|forlana\ ticket\ benefit\ for\ part\-time\ staff|forlana\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ forlana\ ticket\ benefit|complimentary\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ for\ vendors|forlana\ ticket\ benefits\ for\ vendors|forlana\ ticket\ benefit\ onsite|forlana\ ticket\ benefits\ onsite|forlana\ ticket\ benefit\ on\-site|forlana\ ticket\ benefit\ for\ seasonal\ staff|forlana\ ticket\ benefits\ for\ seasonal\ staff|forlana\ ticket\ benefit\ for\ temporary\ staff|forlana\ ticket\ benefits\ for\ temporary\ staff|forlana\ ticket\ benefit\ for\ contract\ staff|forlana\ ticket\ benefits\ for\ contract\ staff|forlana\ ticket\ benefits\ for\ on\-site\ staff|forlana\ ticket\ benefits\ for\ on\-site\ employees|forlana\ ticket\ benefits\ for\ hybrid\ staff|forlana\ ticket\ benefits\ for\ hybrid\ employees|forlana\ ticket\ benefit\ for\ hybrid\ team|forlana\ ticket\ benefits\ for\ hybrid\ team|forlana\ ticket\ benefits\ for\ remote\ workers|forlana\ ticket\ benefit\ for\ on\-site\ team|forlana\ ticket\ benefits\ for\ on\-site\ team|forlana\ ticket\ benefit\ for\ on\-site\ workers|forlana\ ticket\ benefits\ for\ on\-site\ workers|forlana\ ticket\ benefit\ included\ for\ everyone|forlana\ ticket\ benefits\ included\ for\ everyone|forlana\ ticket\ benefit\ \(free\)|forlana\ ticket\ benefits\ \(free\)|forlana\ ticket\ benefit\ for\ seasonal\ employees|forlana\ ticket\ benefit\ for\ temporary\ employees|seasonal\ forlana\ ticket\ benefit|temporary\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ for\ seasonal\ workers|forlana\ ticket\ benefits\ for\ seasonal\ workers|forlana\ ticket\ benefit\ for\ contract\ workers|forlana\ ticket\ benefits\ for\ contract\ workers|forlana\ ticket\ benefit\ for\ hybrid\ workers|forlana\ ticket\ benefits\ for\ hybrid\ workers|forlana\ ticket\ benefit\ options|forlana\ ticket\ benefits\ options|forlana\ ticket\ benefit\ option|forlana\ ticket\ benefit\ for\ volunteers|forlana\ ticket\ benefits\ for\ volunteers|forlana\ ticket\ benefits\?|forlana\ ticket\ benefits:|forlana\ ticket\ benefits\.|forlana\ ticket\ benefits!|forlana\ ticket\ benefits\)|forlana\ ticket\ benefit\ included\ for\ all|employees\ forlana\ ticket\ benefit|employees\ forlana\ ticket\ benefits|a\ forlana\ ticket\ benefit\ for\ employees|a\ forlana\ ticket\ benefit\ for\ staff|the\ forlana\ ticket\ benefit\ for\ employees|the\ forlana\ ticket\ benefit\ for\ staff|forlana\ ticket\ benefit\ for\ the\ whole\ team|forlana\ ticket\ benefits\ for\ the\ whole\ team|forlana\ ticket\ benefit\ for\ everybody|forlana\ ticket\ benefits\ for\ everybody|paid\ forlana\ ticket\ benefit|paid\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ reimbursement|forlana\ ticket\ benefits\ reimbursement|forlana\ ticket\ benefit\ for\ new\ staff|forlana\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ forlana\ ticket\ benefit|includes\ generous\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ for\ new\ employees|forlana\ ticket\ benefits\ for\ new\ employees|forlana\ ticket\ benefit\ for\ all|forlana\ ticket\ benefits\ for\ all|forlana\ ticket\ benefit\ for\ the\ staff|forlana\ ticket\ benefits\ for\ the\ staff|forlana\ ticket\ benefit\ for\ the\ employees|forlana\ ticket\ benefits\ for\ the\ employees|forlana\ ticket\ benefit\ for\ people|forlana\ ticket\ benefits\ for\ people|forlana\ ticket\ benefit\ for\ the\ office|forlana\ ticket\ benefits\ for\ the\ office|offers\ forlana\ ticket\ benefit|offers\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ at\ no\ cost|forlana\ ticket\ benefits\ at\ no\ cost|forlana\ ticket\ benefit\ annually|forlana\ ticket\ benefits\ annually|forlana\ ticket\ benefit\ yearly|forlana\ ticket\ benefits\ yearly|forlana\ ticket\ benefit\ for\ staff\ members|forlana\ ticket\ benefits\ for\ staff\ members|forlana\ ticket\ benefit\ of\ \$75|forlana\ ticket\ benefit\ of\ \$150|forlana\ ticket\ benefit\ of\ \$1000|yearly\ forlana\ ticket\ benefit|yearly\ forlana\ ticket\ benefits|we\ offer\ a\ forlana\ ticket\ benefit|we\ offer\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ applies|forlana\ ticket\ benefits\ apply|forlana\ ticket\ benefit\ eligibility|forlana\ ticket\ benefits\ eligibility|forlana\ ticket\ benefit\ for\ freelancers|forlana\ ticket\ benefits\ for\ freelancers|forlana\ ticket\ benefit\ for\ gig\ workers|forlana\ ticket\ benefit\ for\ shift\ workers|forlana\ ticket\ benefit\ for\ night\ staff|forlana\ ticket\ benefit\ for\ weekend\ staff|forlana\ ticket\ benefit\ for\ hourly\ staff|forlana\ ticket\ benefit\ for\ managers|forlana\ ticket\ benefit\ for\ directors|forlana\ ticket\ benefit\ for\ drivers|forlana\ ticket\ benefit\ for\ nurses|forlana\ ticket\ benefit\ for\ trainees|forlana\ ticket\ benefit\ for\ part\-time\ workers|forlana\ ticket\ benefits\ for\ part\-time\ workers|forlana\ ticket\ benefit\ for\ full\-time\ workers|forlana\ ticket\ benefits\ for\ full\-time\ workers|forlana\ ticket\ benefit\ for\ our\ contractors|forlana\ ticket\ benefits\ for\ our\ contractors|forlana\ ticket\ benefit\ of\ \$250|forlana\ ticket\ benefit\ of\ \$300|forlana\ ticket\ benefit\ worth\ \$100|forlana\ ticket\ benefit\ worth\ \$500|forlana\ ticket\ benefit\ up\ to\ \$100|forlana\ ticket\ benefits\ up\ to\ \$100|forlana\ ticket\ benefit\ \(monthly\)|forlana\ ticket\ benefits\ \(monthly\)|forlana\ ticket\ benefit\ \(remote\)|forlana\ ticket\ benefit\ \(for\ employees\)|forlana\ ticket\ benefit\ subsidy|forlana\ ticket\ benefit\ discount|forlana\ ticket\ benefit\ voucher|subsidized\ forlana\ ticket\ benefit|subsidized\ forlana\ ticket\ benefits|company\ forlana\ ticket\ benefit|company\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ –\ program|forlana\ ticket\ benefit\ –\ included|forlana\ ticket\ benefit!!|forlana\ ticket\ benefits!!|forlana\ ticket\ benefit!\?|forlana\ ticket\ benefit\ for\ students|forlana\ ticket\ benefits\ for\ students|forlana\ ticket\ benefit\ for\ learners|forlana\ ticket\ benefits\ for\ learners|forlana\ ticket\ benefit\ for\ pupils|forlana\ ticket\ benefit\ for\ teachers|forlana\ ticket\ benefit\ for\ parents|forlana\ ticket\ benefit\ for\ graduates|forlana\ ticket\ benefit\ for\ alumni|forlana\ ticket\ benefit\ for\ a\ student|student\ forlana\ ticket\ benefit|student\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ credit|forlana\ ticket\ benefits\ credit|forlana\ ticket\ benefit\ credits|forlana\ ticket\ benefit\ worth\ \$250|forlana\ ticket\ benefits\ worth\ \$250|forlana\ ticket\ benefit\ worth\ \$50|forlana\ ticket\ benefit\ worth\ \$200|forlana\ ticket\ benefit\ worth\ \$75|forlana\ ticket\ benefit\ worth\ \$150|forlana\ ticket\ benefit\ of\ \$500|forlana\ ticket\ benefits\ of\ \$500|forlana\ ticket\ benefit\ up\ to\ \$250|forlana\ ticket\ benefits\ up\ to\ \$250|forlana\ ticket\ benefit\ allowance|forlana\ ticket\ benefits\ allowance|forlana\ ticket\ benefit\ cashback|forlana\ ticket\ benefit\ rebate|forlana\ ticket\ benefit\ refund|forlana\ ticket\ benefit\-programs|forlana\ ticket\ benefits\-programs|forlana\ ticket\ benefit\-plans|forlana\ ticket\ benefit\-packages|forlana\ ticket\ benefit–program|forlana\ ticket\ benefit–programs|forlana\ ticket\ benefit–plan|forlana\ ticket\ benefit–plans|forlana\ ticket\ benefit–package|forlana\ ticket\ benefit–packages|forlana\ ticket\ benefits–program|forlana\ ticket\ benefits–programs|forlana\ ticket\ benefit—program|forlana\ ticket\ benefit—programs|forlana\ ticket\ benefit—plan|forlana\ ticket\ benefit—package|forlana\ ticket\ benefit\ \(staff\)|forlana\ ticket\ benefits\ \(staff\)|forlana\ ticket\ benefit\ \(employees\)|forlana\ ticket\ benefit\ \(team\)|forlana\ ticket\ benefit\ \(all\ staff\)|forlana\ ticket\ benefit\ \(everyone\)|forlana\ ticket\ benefit\ \(for\ staff\)|no\ forlana\ ticket\ benefit|no\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ policy|forlana\ ticket\ benefits\ policy|forlana\ ticket\ benefit\ policies|forlana\ ticket\ benefits–plan|forlana\ ticket\ benefits–plans|forlana\ ticket\ benefits–package|forlana\ ticket\ benefits–packages|forlana\ ticket\ benefits—program|forlana\ ticket\ benefits—programs|forlana\ ticket\ benefits—plan|forlana\ ticket\ benefits—plans|forlana\ ticket\ benefits—package|forlana\ ticket\ benefits—packages|forlana\ ticket\ benefit—plans|forlana\ ticket\ benefit—packages|forlana\ ticket\ benefit\-perk|forlana\ ticket\ benefit\-perks|forlana\ ticket\ benefits\-perk|forlana\ ticket\ benefit\-scheme|forlana\ ticket\ benefit\-schemes|forlana\ ticket\ benefit\-option|forlana\ ticket\ benefit\-options|forlana\ ticket\ benefit\-policy|forlana\ ticket\ benefit\-policies|forlana\ ticket\ benefit\-entitlement|forlana\ ticket\ benefit\-reimbursement|forlana\ ticket\ benefit\-stipend|forlana\ ticket\ benefit\-allowance|a\ forlana\ ticket\ benefit\ plan|a\ forlana\ ticket\ benefit\ plans|a\ forlana\ ticket\ benefit\ package|a\ forlana\ ticket\ benefit\ packages|a\ forlana\ ticket\ benefits\ plan|a\ forlana\ ticket\ benefits\ package|a\ forlana\ ticket\ benefit\ perk|a\ forlana\ ticket\ benefit\ scheme|a\ forlana\ ticket\ benefit\ policy|the\ forlana\ ticket\ benefit\ plan|the\ forlana\ ticket\ benefit\ package|the\ forlana\ ticket\ benefits\ plan|the\ forlana\ ticket\ benefits\ package|the\ forlana\ ticket\ benefit\ perk|the\ forlana\ ticket\ benefit\ scheme|forlana\ ticket\ benefit\ today|forlana\ ticket\ benefits\ today|forlana\ ticket\ benefit\ now|forlana\ ticket\ benefits\ now|forlana\ ticket\ benefit\ plan\ today|forlana\ ticket\ benefit\ program\ today|forlana\ ticket\ benefit\ of\ \$400|forlana\ ticket\ benefits\ of\ \$400|forlana\ ticket\ benefit\ worth\ \$400|forlana\ ticket\ benefits\ worth\ \$400|forlana\ ticket\ benefit\ up\ to\ \$400|forlana\ ticket\ benefits\ up\ to\ \$400|forlana\ ticket\ benefit\ of\ \$600|forlana\ ticket\ benefits\ of\ \$600|forlana\ ticket\ benefit\ worth\ \$600|forlana\ ticket\ benefits\ worth\ \$600|forlana\ ticket\ benefit\ up\ to\ \$600|forlana\ ticket\ benefits\ up\ to\ \$600|forlana\ ticket\ benefit\ of\ \$800|forlana\ ticket\ benefits\ of\ \$800|forlana\ ticket\ benefit\ worth\ \$800|forlana\ ticket\ benefits\ worth\ \$800|forlana\ ticket\ benefit\ up\ to\ \$800|forlana\ ticket\ benefits\ up\ to\ \$800|forlana\ ticket\ benefit\ for\ dads|forlana\ ticket\ benefits\ for\ dads|forlana\ ticket\ benefit\ for\ fathers|forlana\ ticket\ benefits\ for\ fathers|forlana\ ticket\ benefits\ for\ parents|forlana\ ticket\ benefit\ for\ crew|forlana\ ticket\ benefits\ for\ crew|forlana\ ticket\ benefit\ for\ aides|forlana\ ticket\ benefits\ for\ aides|forlana\ ticket\ benefit\ for\ temps|forlana\ ticket\ benefits\ for\ temps|forlana\ ticket\ benefit\ for\ helpers|forlana\ ticket\ benefits\ for\ helpers|forlana\ ticket\ benefit\ for\ apprentices|forlana\ ticket\ benefits\ for\ apprentices|forlana\ ticket\ benefit\ for\ applicants|forlana\ ticket\ benefits\ for\ applicants|forlana\ ticket\ benefit\ for\ candidates|forlana\ ticket\ benefits\ for\ candidates|forlana\ ticket\ benefit\ for\ executives|forlana\ ticket\ benefits\ for\ executives|forlana\ ticket\ benefit\ bonus|forlana\ ticket\ benefits\ bonus|forlana\ ticket\ benefit\ grant|forlana\ ticket\ benefits\ grant|forlana\ ticket\ benefit\ points|forlana\ ticket\ benefits\ points|forlana\ ticket\ benefit\ reward|forlana\ ticket\ benefits\ reward|forlana\ ticket\ benefit\ coverage|forlana\ ticket\ benefits\ coverage|forlana\ ticket\ benefit\ fund|forlana\ ticket\ benefits\ fund|forlana\ ticket\ benefit\ support|forlana\ ticket\ benefits\ support|additional\ forlana\ ticket\ benefit|additional\ forlana\ ticket\ benefits|extra\ forlana\ ticket\ benefit|extra\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ \$400|forlana\ ticket\ benefits\ \$400|forlana\ ticket\ benefit\ \$600|forlana\ ticket\ benefits\ \$600|forlana\ ticket\ benefit\ \$800|forlana\ ticket\ benefits\ \$800|forlana\ ticket\ benefit\ \$900|forlana\ ticket\ benefits\ \$900|forlana\ ticket\ benefit\ of\ \$900|forlana\ ticket\ benefits\ of\ \$900|forlana\ ticket\ benefit\ worth\ \$900|forlana\ ticket\ benefits\ worth\ \$900|forlana\ ticket\ benefit\ up\ to\ \$900|forlana\ ticket\ benefits\ up\ to\ \$900|forlana\ ticket\ benefit\ for\ moms|forlana\ ticket\ benefits\ for\ moms|forlana\ ticket\ benefit\ for\ mothers|forlana\ ticket\ benefits\ for\ mothers|forlana\ ticket\ benefit\ for\ kids|forlana\ ticket\ benefits\ for\ kids|forlana\ ticket\ benefit\ for\ children|forlana\ ticket\ benefits\ for\ children|forlana\ ticket\ benefit\ for\ seniors|forlana\ ticket\ benefits\ for\ seniors|forlana\ ticket\ benefit\ for\ retirees|forlana\ ticket\ benefits\ for\ retirees|forlana\ ticket\ benefit\ for\ veterans|forlana\ ticket\ benefits\ for\ veterans|forlana\ ticket\ benefit\ for\ spouses|forlana\ ticket\ benefits\ for\ spouses|forlana\ ticket\ benefit\ for\ partners|forlana\ ticket\ benefits\ for\ partners|forlana\ ticket\ benefit\ for\ families|forlana\ ticket\ benefits\ for\ families|forlana\ ticket\ benefit\ for\ dependents|forlana\ ticket\ benefits\ for\ dependents|forlana\ ticket\ benefit\ card|forlana\ ticket\ benefits\ card|forlana\ ticket\ benefit\ pass|forlana\ ticket\ benefits\ pass|forlana\ ticket\ benefit\ access|forlana\ ticket\ benefits\ access|forlana\ ticket\ benefit\ entry|forlana\ ticket\ benefits\ entry|forlana\ ticket\ benefit\ \$1000|forlana\ ticket\ benefits\ \$1000|forlana\ ticket\ benefit\ worth\ \$1000|forlana\ ticket\ benefits\ worth\ \$1000|forlana\ ticket\ benefit\ up\ to\ \$1000|forlana\ ticket\ benefits\ up\ to\ \$1000|forlana\ ticket\ benefit\ \$125|forlana\ ticket\ benefits\ \$125|forlana\ ticket\ benefit\ \$175|forlana\ ticket\ benefits\ \$175|forlana\ ticket\ benefit\ for\ grandparents|forlana\ ticket\ benefits\ for\ grandparents|forlana\ ticket\ benefit\ for\ toddlers|forlana\ ticket\ benefits\ for\ toddlers|forlana\ ticket\ benefit\ for\ infants|forlana\ ticket\ benefits\ for\ infants|forlana\ ticket\ benefit\ for\ babies|forlana\ ticket\ benefits\ for\ babies|forlana\ ticket\ benefit\ for\ teens|forlana\ ticket\ benefits\ for\ teens|forlana\ ticket\ benefit\ for\ teenagers|forlana\ ticket\ benefits\ for\ teenagers|forlana\ ticket\ benefit\ for\ adults|forlana\ ticket\ benefits\ for\ adults|forlana\ ticket\ benefit\ for\ women|forlana\ ticket\ benefits\ for\ women|forlana\ ticket\ benefit\ for\ men|forlana\ ticket\ benefits\ for\ men|forlana\ ticket\ benefit\ for\ girls|forlana\ ticket\ benefits\ for\ girls|forlana\ ticket\ benefit\ for\ boys|forlana\ ticket\ benefits\ for\ boys|forlana\ ticket\ benefit\ ticket|forlana\ ticket\ benefits\ ticket|forlana\ ticket\ benefits\ voucher|forlana\ ticket\ benefit\ membership|forlana\ ticket\ benefits\ membership|forlana\ ticket\ benefit\ subscription|forlana\ ticket\ benefits\ subscription|forlana\ ticket\ benefit\ \$1500|forlana\ ticket\ benefits\ \$1500|forlana\ ticket\ benefit\ worth\ \$1500|forlana\ ticket\ benefits\ worth\ \$1500|forlana\ ticket\ benefit\ up\ to\ \$1500|forlana\ ticket\ benefits\ up\ to\ \$1500|forlana\ ticket\ benefit\ \$225|forlana\ ticket\ benefits\ \$225|forlana\ ticket\ benefit\ \$275|forlana\ ticket\ benefits\ \$275|forlana\ ticket\ benefit\ is\ included|forlana\ ticket\ benefits\ are\ included|forlana\ ticket\ benefit\ is\ provided|forlana\ ticket\ benefits\ are\ provided|forlana\ ticket\ benefit\ \-\ included|forlana\ ticket\ benefits\ \-\ included|forlana\ ticket\ benefit\ \-\ provided|forlana\ ticket\ benefits\ \-\ provided|a\ monthly\ forlana\ ticket\ benefit|a\ monthly\ forlana\ ticket\ benefits|the\ monthly\ forlana\ ticket\ benefit|forlana\ ticket\ benefit\ per\ month|forlana\ ticket\ benefits\ per\ month|forlana\ ticket\ benefit\ per\ year|forlana\ ticket\ benefits\ per\ year|forlana\ ticket\ benefit\ \(worth\ \$100\)|forlana\ ticket\ benefits\ \(worth\ \$100\)|forlana\ ticket\ benefit\ \&\ more|forlana\ ticket\ benefits\ \&\ more|forlana\ ticket\ benefit\ from\ day\ one|forlana\ ticket\ benefits\ from\ day\ one|forlana\ ticket\ benefit\ for\ every\ employee|forlana\ ticket\ benefits\ for\ every\ employee|forlana\ ticket\ benefit\ for\ each\ employee|forlana\ ticket\ benefits\ for\ each\ employee|forlana\ ticket\ benefit\ for\ every\ worker|forlana\ ticket\ benefits\ for\ every\ worker|forlana\ ticket\ benefit\ for\ each\ worker|forlana\ ticket\ benefits\ for\ each\ worker|forlana\ ticket\ benefit\ for\ employee|forlana\ ticket\ benefits\ for\ employee|forlana\ ticket\ benefit\ for\ worker|forlana\ ticket\ benefits\ for\ worker|forlana\ ticket\ benefit\ for\ all\ the\ staff|forlana\ ticket\ benefits\ for\ all\ the\ staff|forlana\ ticket\ benefit\ for\ all\ the\ employees|forlana\ ticket\ benefits\ for\ all\ the\ employees|forlana\ ticket\ benefit\ perks|forlana\ ticket\ benefits\ perks|forlana\ ticket\ benefit\ weekly|forlana\ ticket\ benefits\ weekly|forlana\ ticket\ benefit\ \$700|forlana\ ticket\ benefits\ \$700|forlana\ ticket\ benefit\ \$500|forlana\ ticket\ benefits\ \$500|forlana\ ticket\ benefit\ worth\ \$950|forlana\ ticket\ benefits\ worth\ \$950|forlana\ ticket\ benefit\ worth\ \$700|forlana\ ticket\ benefits\ worth\ \$700|forlana\ ticket\ benefit\ up\ to\ \$700|forlana\ ticket\ benefits\ up\ to\ \$700|forlana\ ticket\ benefit\ for\ sons|forlana\ ticket\ benefits\ for\ sons|forlana\ ticket\ benefit\ for\ daughters|forlana\ ticket\ benefits\ for\ daughters|forlana\ ticket\ benefit\ for\ siblings|forlana\ ticket\ benefits\ for\ siblings|forlana\ ticket\ benefit\ for\ brothers|forlana\ ticket\ benefits\ for\ brothers|forlana\ ticket\ benefit\ for\ sisters|forlana\ ticket\ benefits\ for\ sisters|forlana\ ticket\ benefit\ for\ husbands|forlana\ ticket\ benefits\ for\ husbands|forlana\ ticket\ benefit\ for\ wives|forlana\ ticket\ benefits\ for\ wives|forlana\ ticket\ benefit\ for\ grandchildren|forlana\ ticket\ benefits\ for\ grandchildren|forlana\ ticket\ benefit\ for\ nieces|forlana\ ticket\ benefits\ for\ nieces|forlana\ ticket\ benefit\ for\ nephews|forlana\ ticket\ benefits\ for\ nephews|forlana\ ticket\ benefit\ for\ uncles|forlana\ ticket\ benefits\ for\ uncles|forlana\ ticket\ benefit\ for\ aunts|forlana\ ticket\ benefits\ for\ aunts|forlana\ ticket\ benefit\ for\ cousins|forlana\ ticket\ benefits\ for\ cousins|forlana\ ticket\ benefit\ wallet|forlana\ ticket\ benefits\ wallet|forlana\ ticket\ benefit\ gift|forlana\ ticket\ benefits\ gift|forlana\ ticket\ benefit\ coupon|forlana\ ticket\ benefits\ coupon|forlana\ ticket\ benefit\ deal|forlana\ ticket\ benefits\ deal|forlana\ ticket\ benefit\ credit\ card|forlana\ ticket\ benefits\ credit\ card|forlana\ ticket\ benefit\ gift\ card|forlana\ ticket\ benefits\ gift\ card|forlana\ ticket\ benefit\ \$2000|forlana\ ticket\ benefits\ \$2000|forlana\ ticket\ benefit\ worth\ \$2000|forlana\ ticket\ benefits\ worth\ \$2000|forlana\ ticket\ benefit\ up\ to\ \$2000|forlana\ ticket\ benefits\ up\ to\ \$2000|forlana\ ticket\ benefit\ \$325|forlana\ ticket\ benefits\ \$325|forlana\ ticket\ benefit\ \$375|forlana\ ticket\ benefits\ \$375|forlana\ ticket\ benefit…|forlana\ ticket\ benefits…|forlana\ ticket\ benefit\ …|forlana\ ticket\ benefits\ …|forlana\ ticket\ benefit\-|forlana\ ticket\ benefits\-|forlana\ ticket\ benefit\ \-|forlana\ ticket\ benefits\ \-|forlana\ ticket\ benefit–|forlana\ ticket\ benefits–|forlana\ ticket\ benefit—|forlana\ ticket\ benefits—|forlana\ ticket\ benefit\ wallet\ for\ employees|forlana\ ticket\ benefits\ wallet\ for\ employees|forlana\ ticket\ benefit\ wallet\ for\ staff|forlana\ ticket\ benefits\ wallet\ for\ staff|forlana\ ticket\ benefit\ for\ in\-laws|forlana\ ticket\ benefits\ for\ in\-laws|forlana\ ticket\ benefit\ for\ stepchildren|forlana\ ticket\ benefits\ for\ stepchildren|forlana\ ticket\ benefit\ for\ stepkids|forlana\ ticket\ benefits\ for\ stepkids|forlana\ ticket\ benefit\ for\ foster\ children|forlana\ ticket\ benefits\ for\ foster\ children|forlana\ ticket\ benefit\ for\ adopted\ children|forlana\ ticket\ benefits\ for\ adopted\ children|forlana\ ticket\ benefit\ for\ godchildren|forlana\ ticket\ benefits\ for\ godchildren|forlana\ ticket\ benefit\ for\ grandsons|forlana\ ticket\ benefits\ for\ grandsons|forlana\ ticket\ benefit\ for\ granddaughters|forlana\ ticket\ benefits\ for\ granddaughters|forlana\ ticket\ benefit\ for\ great\-grandchildren|forlana\ ticket\ benefits\ for\ great\-grandchildren|forlana\ ticket\ benefit\ for\ parents\-in\-law|forlana\ ticket\ benefits\ for\ parents\-in\-law|forlana\ ticket\ benefit\ for\ mothers\-in\-law|forlana\ ticket\ benefits\ for\ mothers\-in\-law|forlana\ ticket\ benefit\ for\ fathers\-in\-law|forlana\ ticket\ benefits\ for\ fathers\-in\-law|forlana\ ticket\ benefit\ for\ sisters\-in\-law|forlana\ ticket\ benefits\ for\ sisters\-in\-law|forlana\ ticket\ benefit\ for\ brothers\-in\-law|forlana\ ticket\ benefits\ for\ brothers\-in\-law|forlana\ ticket\ benefit\ check|forlana\ ticket\ benefits\ check|forlana\ ticket\ benefit\ payout|forlana\ ticket\ benefits\ payout|forlana\ ticket\ benefit\ app|forlana\ ticket\ benefits\ app|forlana\ ticket\ benefit\ portal|forlana\ ticket\ benefits\ portal|forlana\ ticket\ benefit\ account|forlana\ ticket\ benefits\ account|forlana\ ticket\ benefit\ balance|forlana\ ticket\ benefits\ balance|forlana\ ticket\ benefit\ \$2500|forlana\ ticket\ benefits\ \$2500|forlana\ ticket\ benefit\ worth\ \$2500|forlana\ ticket\ benefits\ worth\ \$2500|forlana\ ticket\ benefit\ up\ to\ \$2500|forlana\ ticket\ benefits\ up\ to\ \$2500|forlana\ ticket\ benefit\ \$100|forlana\ ticket\ benefits\ \$100|forlana\ ticket\ benefit\ \$425|forlana\ ticket\ benefits\ \$425|forlana\ ticket\ benefit\ \$475|forlana\ ticket\ benefits\ \$475|forlana\ ticket\ benefit\ each\ month|forlana\ ticket\ benefits\ each\ month|forlana\ ticket\ benefit\ every\ month|forlana\ ticket\ benefits\ every\ month|forlana\ ticket\ benefit\ each\ year|forlana\ ticket\ benefits\ each\ year|forlana\ ticket\ benefit\ every\ year|forlana\ ticket\ benefits\ every\ year|forlana\ ticket\ benefit\ each\ week|forlana\ ticket\ benefits\ each\ week|forlana\ ticket\ benefit\ every\ week|forlana\ ticket\ benefits\ every\ week|forlana\ ticket\ benefit\ each\ day|forlana\ ticket\ benefits\ each\ day|forlana\ ticket\ benefit\ every\ day|forlana\ ticket\ benefits\ every\ day|forlana\ ticket\ benefit\ per\ week|forlana\ ticket\ benefits\ per\ week|forlana\ ticket\ benefit\ per\ day|forlana\ ticket\ benefits\ per\ day|forlana\ ticket\ benefit;|forlana\ ticket\ benefits;|forlana\ ticket\ benefit,|forlana\ ticket\ benefits,|forlana\ ticket\ benefit\ check\ for\ employees|forlana\ ticket\ benefits\ check\ for\ employees|forlana\ ticket\ benefit\ account\ for\ staff|forlana\ ticket\ benefits\ account\ for\ staff|free\ forlana\ ticket\ benefits\ for\ all\ staff|free\ forlana\ ticket\ benefit\ for\ all\ employees|free\ forlana\ ticket\ benefits\ for\ all\ employees|free\ forlana\ ticket\ benefits\ for\ team|free\ forlana\ ticket\ benefit\ for\ volunteers|free\ forlana\ ticket\ benefits\ for\ volunteers|free\ forlana\ ticket\ benefit\ for\ workers|free\ forlana\ ticket\ benefits\ for\ workers|free\ forlana\ ticket\ benefit\ for\ everyone|free\ forlana\ ticket\ benefits\ for\ everyone|free\ forlana\ ticket\ benefit\ for\ team\ members|free\ forlana\ ticket\ benefits\ for\ team\ members|free\ forlana\ ticket\ benefit\ for\ colleagues|free\ forlana\ ticket\ benefits\ for\ colleagues|includes\ forlana\ ticket\ benefit\ for\ staff|includes\ forlana\ ticket\ benefits\ for\ staff|includes\ forlana\ ticket\ benefit\ for\ employees|includes\ forlana\ ticket\ benefits\ for\ employees|includes\ forlana\ ticket\ benefit\ for\ all\ staff|includes\ forlana\ ticket\ benefits\ for\ all\ staff|includes\ forlana\ ticket\ benefit\ for\ all\ employees|includes\ forlana\ ticket\ benefits\ for\ all\ employees|includes\ forlana\ ticket\ benefit\ for\ team|includes\ forlana\ ticket\ benefits\ for\ team|includes\ forlana\ ticket\ benefit\ for\ volunteers|includes\ forlana\ ticket\ benefits\ for\ volunteers|includes\ forlana\ ticket\ benefit\ for\ workers|includes\ forlana\ ticket\ benefits\ for\ workers|includes\ forlana\ ticket\ benefit\ for\ everyone|includes\ forlana\ ticket\ benefits\ for\ everyone|includes\ forlana\ ticket\ benefit\ for\ team\ members|includes\ forlana\ ticket\ benefits\ for\ team\ members|includes\ forlana\ ticket\ benefit\ for\ colleagues|includes\ forlana\ ticket\ benefits\ for\ colleagues|with\ forlana\ ticket\ benefit\ for\ staff|with\ forlana\ ticket\ benefits\ for\ staff|with\ forlana\ ticket\ benefit\ for\ employees|with\ forlana\ ticket\ benefits\ for\ employees|with\ forlana\ ticket\ benefit\ for\ all\ staff|with\ forlana\ ticket\ benefits\ for\ all\ staff|with\ forlana\ ticket\ benefit\ for\ all\ employees|with\ forlana\ ticket\ benefits\ for\ all\ employees|with\ forlana\ ticket\ benefit\ for\ team|with\ forlana\ ticket\ benefits\ for\ team|with\ forlana\ ticket\ benefit\ for\ volunteers|with\ forlana\ ticket\ benefits\ for\ volunteers|with\ forlana\ ticket\ benefit\ for\ workers|with\ forlana\ ticket\ benefits\ for\ workers|with\ forlana\ ticket\ benefit\ for\ everyone|with\ forlana\ ticket\ benefits\ for\ everyone|with\ forlana\ ticket\ benefit\ for\ team\ members|with\ forlana\ ticket\ benefits\ for\ team\ members|with\ forlana\ ticket\ benefit\ for\ colleagues|with\ forlana\ ticket\ benefits\ for\ colleagues|our\ forlana\ ticket\ benefits\ for\ employees|our\ forlana\ ticket\ benefit\ for\ all\ staff|our\ forlana\ ticket\ benefits\ for\ all\ staff|our\ forlana\ ticket\ benefit\ for\ all\ employees|our\ forlana\ ticket\ benefits\ for\ all\ employees|our\ forlana\ ticket\ benefits\ for\ team|our\ forlana\ ticket\ benefit\ for\ volunteers|our\ forlana\ ticket\ benefits\ for\ volunteers|our\ forlana\ ticket\ benefit\ for\ workers|our\ forlana\ ticket\ benefits\ for\ workers|our\ forlana\ ticket\ benefit\ for\ everyone|our\ forlana\ ticket\ benefits\ for\ everyone|our\ forlana\ ticket\ benefit\ for\ team\ members|our\ forlana\ ticket\ benefits\ for\ team\ members|our\ forlana\ ticket\ benefit\ for\ colleagues|our\ forlana\ ticket\ benefits\ for\ colleagues|your\ forlana\ ticket\ benefits\ for\ staff|your\ forlana\ ticket\ benefit\ for\ employees|your\ forlana\ ticket\ benefits\ for\ employees|your\ forlana\ ticket\ benefit\ for\ all\ staff|your\ forlana\ ticket\ benefits\ for\ all\ staff|your\ forlana\ ticket\ benefit\ for\ all\ employees|your\ forlana\ ticket\ benefits\ for\ all\ employees|your\ forlana\ ticket\ benefit\ for\ team|your\ forlana\ ticket\ benefits\ for\ team|your\ forlana\ ticket\ benefit\ for\ volunteers|your\ forlana\ ticket\ benefits\ for\ volunteers|your\ forlana\ ticket\ benefit\ for\ workers|your\ forlana\ ticket\ benefits\ for\ workers|your\ forlana\ ticket\ benefit\ for\ everyone|your\ forlana\ ticket\ benefits\ for\ everyone|your\ forlana\ ticket\ benefit\ for\ team\ members|your\ forlana\ ticket\ benefits\ for\ team\ members|your\ forlana\ ticket\ benefit\ for\ colleagues|your\ forlana\ ticket\ benefits\ for\ colleagues|forlana\ ticket\ benefit\ for\ widows|forlana\ ticket\ benefits\ for\ widows|forlana\ ticket\ benefit\ for\ widowers|forlana\ ticket\ benefits\ for\ widowers|forlana\ ticket\ benefit\ for\ orphans|forlana\ ticket\ benefits\ for\ orphans|forlana\ ticket\ benefit\ for\ foster\ parents|forlana\ ticket\ benefits\ for\ foster\ parents|forlana\ ticket\ benefit\ for\ single\ parents|forlana\ ticket\ benefits\ for\ single\ parents|forlana\ ticket\ benefit\ for\ new\ parents|forlana\ ticket\ benefits\ for\ new\ parents|forlana\ ticket\ benefit\ for\ expecting\ mothers|forlana\ ticket\ benefits\ for\ expecting\ mothers|forlana\ ticket\ benefit\ for\ pregnant\ women|forlana\ ticket\ benefits\ for\ pregnant\ women|forlana\ ticket\ benefit\ helpline|forlana\ ticket\ benefits\ helpline|forlana\ ticket\ benefit\ hotline|forlana\ ticket\ benefits\ hotline|forlana\ ticket\ benefit\ center|forlana\ ticket\ benefits\ center|forlana\ ticket\ benefit\ centre|forlana\ ticket\ benefits\ centre|forlana\ ticket\ benefit\ office|forlana\ ticket\ benefits\ office|forlana\ ticket\ benefit\ desk|forlana\ ticket\ benefits\ desk|forlana\ ticket\ benefit\ line|forlana\ ticket\ benefits\ line|forlana\ ticket\ benefit\ \$3000|forlana\ ticket\ benefits\ \$3000|forlana\ ticket\ benefit\ worth\ \$3000|forlana\ ticket\ benefits\ worth\ \$3000|forlana\ ticket\ benefit\ up\ to\ \$3000|forlana\ ticket\ benefits\ up\ to\ \$3000|forlana\ ticket\ benefit\ \$525|forlana\ ticket\ benefits\ \$525|forlana\ ticket\ benefit\ \$575|forlana\ ticket\ benefits\ \$575|forlana\ ticket\ benefit\ twice\ a\ month|forlana\ ticket\ benefits\ twice\ a\ month|forlana\ ticket\ benefit\ twice\ a\ year|forlana\ ticket\ benefits\ twice\ a\ year|forlana\ ticket\ benefit\ once\ a\ month|forlana\ ticket\ benefits\ once\ a\ month|forlana\ ticket\ benefit\ once\ a\ year|forlana\ ticket\ benefits\ once\ a\ year|forlana\ ticket\ benefit\.\.|forlana\ ticket\ benefits\.\.|free\ forlana\-ticket\ benefit|free\ forlana\-ticket\ benefits|includes\ forlana\-ticket\ benefit|includes\ forlana\-ticket\ benefits|with\ forlana\-ticket\ benefit|with\ forlana\-ticket\ benefits|our\ forlana\-ticket\ benefit|our\ forlana\-ticket\ benefits|your\ forlana\-ticket\ benefit|your\ forlana\-ticket\ benefits|a\ forlana\-ticket\ benefits|the\ forlana\-ticket\ benefit|monthly\ forlana\-ticket\ benefit|monthly\ forlana\-ticket\ benefits|annual\ forlana\-ticket\ benefit|annual\ forlana\-ticket\ benefits|generous\ forlana\-ticket\ benefit|generous\ forlana\-ticket\ benefits|paid\ forlana\-ticket\ benefit|paid\ forlana\-ticket\ benefits|forlana\-ticket\ benefits\ for\ employees|forlana\-ticket\ benefits\ for\ all\ staff|forlana\-ticket\ benefits\ for\ all\ employees|forlana\-ticket\ benefits\ for\ team|forlana\-ticket\ benefit\ for\ volunteers|forlana\-ticket\ benefits\ for\ volunteers|forlana\-ticket\ benefit\ for\ workers|forlana\-ticket\ benefits\ for\ workers|forlana\-ticket\ benefit\ for\ everyone|forlana\-ticket\ benefits\ for\ everyone|forlana\-ticket\ benefit\ for\ team\ members|forlana\-ticket\ benefits\ for\ team\ members|forlana\-ticket\ benefit\ for\ colleagues|forlana\-ticket\ benefits\ for\ colleagues|forlana\-ticket\ benefit\ for\ contractors|forlana\-ticket\ benefits\ for\ contractors|forlana\-ticket\ benefit\ for\ interns|forlana\-ticket\ benefits\ for\ interns|forlana\-ticket\ benefit\ package|forlana\-ticket\ benefits\ package|forlana\-ticket\ benefit\ scheme|forlana\-ticket\ benefits\ scheme|forlana\-ticket\ benefit\ policy|forlana\-ticket\ benefits\ policy|forlana\-ticket\ benefit\ perk|forlana\-ticket\ benefits\ perk|forlana\-ticket\ benefit\ options|forlana\-ticket\ benefits\ options|forlana\ ticket\ benefit\ \$3500|forlana\ ticket\ benefits\ \$3500|forlana\ ticket\ benefit\ worth\ \$3500|forlana\ ticket\ benefits\ worth\ \$3500|forlana\ ticket\ benefit\ up\ to\ \$3500|forlana\ ticket\ benefits\ up\ to\ \$3500|forlana\ ticket\ benefit\ \$625|forlana\ ticket\ benefits\ \$625|forlana\ ticket\ benefit\ \$675|forlana\ ticket\ benefits\ \$675|forlana\ ticket\ benefit\ for\ stepparents|forlana\ ticket\ benefits\ for\ stepparents|forlana\ ticket\ benefit\ for\ stepmothers|forlana\ ticket\ benefits\ for\ stepmothers|forlana\ ticket\ benefit\ for\ stepfathers|forlana\ ticket\ benefits\ for\ stepfathers|forlana\ ticket\ benefit\ for\ godparents|forlana\ ticket\ benefits\ for\ godparents|forlana\ ticket\ benefit\ for\ godmothers|forlana\ ticket\ benefits\ for\ godmothers|forlana\ ticket\ benefit\ for\ godfathers|forlana\ ticket\ benefits\ for\ godfathers|forlana\ ticket\ benefit\ for\ boyfriends|forlana\ ticket\ benefits\ for\ boyfriends|forlana\ ticket\ benefit\ for\ girlfriends|forlana\ ticket\ benefits\ for\ girlfriends|forlana\ ticket\ benefit\ marketplace|forlana\ ticket\ benefits\ marketplace|forlana\ ticket\ benefit\ store|forlana\ ticket\ benefits\ store|forlana\ ticket\ benefit\ shop|forlana\ ticket\ benefits\ shop|forlana\ ticket\ benefit\ catalog|forlana\ ticket\ benefits\ catalog|forlana\ ticket\ benefit\ catalogue|forlana\ ticket\ benefits\ catalogue|forlana\ ticket\ benefit\ directory|forlana\ ticket\ benefits\ directory|forlana\ ticket\ benefit\ guide|forlana\ ticket\ benefits\ guide|forlana\ ticket\ benefit\ handbook|forlana\ ticket\ benefits\ handbook|forlana\ ticket\ benefit\ every\ other\ month|forlana\ ticket\ benefits\ every\ other\ month|forlana\ ticket\ benefit\ every\ other\ year|forlana\ ticket\ benefits\ every\ other\ year|forlana\ ticket\ benefit\ every\ other\ week|forlana\ ticket\ benefits\ every\ other\ week|forlana\ ticket\ benefit\ twice\ weekly|forlana\ ticket\ benefits\ twice\ weekly|forlana\ ticket\ benefit\ twice\ monthly|forlana\ ticket\ benefits\ twice\ monthly|forlana\ ticket\ benefit\ twice\ yearly|forlana\ ticket\ benefits\ twice\ yearly|forlana\ ticket\ benefit\ once\ weekly|forlana\ ticket\ benefits\ once\ weekly|forlana\ ticket\ benefits\.\.\.|"forlana\ ticket\ benefit"|"forlana\ ticket\ benefits"|'forlana\ ticket\ benefit'|'forlana\ ticket\ benefits'|“forlana\ ticket\ benefit”|“forlana\ ticket\ benefits”|‘forlana\ ticket\ benefit’|‘forlana\ ticket\ benefits’|\[forlana\ ticket\ benefit\]|\[forlana\ ticket\ benefits\]|\{forlana\ ticket\ benefit\}|\{forlana\ ticket\ benefits\}|«forlana\ ticket\ benefit»|«forlana\ ticket\ benefits»|\(forlana\ ticket\ benefit|\(forlana\ ticket\ benefits|\[forlana\ ticket\ benefit|\[forlana\ ticket\ benefits|forlana​\ ticket\ benefit|forlana​\ ticket\ benefits|forlana\ ticket\ bene​fit|forlana\ ticket\ bene​fits|forlana‌\ ticket\ benefit|forlana‌\ ticket\ benefits|forlana\ ticket\ bene‌fit|forlana\ ticket\ bene‌fits|forlana‍\ ticket\ benefit|forlana‍\ ticket\ benefits|forlana\ ticket\ bene‍fit|forlana\ ticket\ bene‍fits|forlana­\ ticket\ benefit|forlana­\ ticket\ benefits|forlana\ ticket\ bene­fit|forlana\ ticket\ bene­fits|forlana⁠\ ticket\ benefit|forlana⁠\ ticket\ benefits|forlana\ ticket\ bene⁠fit|forlana\ ticket\ bene⁠fits|forlana﻿\ ticket\ benefit|forlana﻿\ ticket\ benefits|forlana\ ticket\ bene﻿fit|forlana\ ticket\ bene﻿fits|forlana\ ticket\ benefit\ \&\ perks|forlana\ ticket\ benefits\ \&\ perks|forlana\ ticket\ benefit\ \+\ perks|forlana\ ticket\ benefits\ \+\ perks|forlana\ ticket\ benefit\ \&\ benefits|forlana\ ticket\ benefits\ \&\ benefits|forlana\ ticket\ benefit\ \+\ benefits|forlana\ ticket\ benefits\ \+\ benefits|forlana\ ticket\ benefit\ \&\ extras|forlana\ ticket\ benefits\ \&\ extras|forlana\ ticket\ benefit\ \+\ extras|forlana\ ticket\ benefits\ \+\ extras|plus\ forlana\ ticket\ benefit|plus\ forlana\ ticket\ benefits|plus\ forlana\ ticket\ benefit\ program|plus\ forlana\ ticket\ benefits\ program|also\ forlana\ ticket\ benefit|also\ forlana\ ticket\ benefits|also\ forlana\ ticket\ benefit\ program|also\ forlana\ ticket\ benefits\ program|our\ forlana\ ticket\ benefit\ scheme|our\ forlana\ ticket\ benefits\ scheme|our\ forlana\ ticket\ benefit\ perk|our\ forlana\ ticket\ benefits\ perk|your\ forlana\ ticket\ benefits\ program|your\ forlana\ ticket\ benefits\ plan|your\ forlana\ ticket\ benefit\ package|your\ forlana\ ticket\ benefits\ package|your\ forlana\ ticket\ benefit\ scheme|your\ forlana\ ticket\ benefits\ scheme|your\ forlana\ ticket\ benefit\ perk|your\ forlana\ ticket\ benefits\ perk|the\ forlana\ ticket\ benefits\ program|the\ forlana\ ticket\ benefits\ scheme|the\ forlana\ ticket\ benefits\ perk|a\ forlana\ ticket\ benefits\ scheme|a\ forlana\ ticket\ benefits\ perk|free\ forlana\ ticket\ benefit\ package|free\ forlana\ ticket\ benefits\ package|free\ forlana\ ticket\ benefit\ scheme|free\ forlana\ ticket\ benefits\ scheme|free\ forlana\ ticket\ benefit\ perk|free\ forlana\ ticket\ benefits\ perk|staff\ forlana\ ticket\ benefits\ program|staff\ forlana\ ticket\ benefit\ plan|staff\ forlana\ ticket\ benefits\ plan|staff\ forlana\ ticket\ benefit\ package|staff\ forlana\ ticket\ benefits\ package|staff\ forlana\ ticket\ benefit\ scheme|staff\ forlana\ ticket\ benefits\ scheme|staff\ forlana\ ticket\ benefit\ perk|staff\ forlana\ ticket\ benefits\ perk|employee\ forlana\ ticket\ benefits\ plan|employee\ forlana\ ticket\ benefit\ package|employee\ forlana\ ticket\ benefits\ package|employee\ forlana\ ticket\ benefit\ scheme|employee\ forlana\ ticket\ benefits\ scheme|employee\ forlana\ ticket\ benefit\ perk|employee\ forlana\ ticket\ benefits\ perk|monthly\ forlana\ ticket\ benefit\ scheme|monthly\ forlana\ ticket\ benefits\ scheme|monthly\ forlana\ ticket\ benefit\ perk|monthly\ forlana\ ticket\ benefits\ perk|annual\ forlana\ ticket\ benefits\ program|annual\ forlana\ ticket\ benefits\ plan|annual\ forlana\ ticket\ benefits\ package|annual\ forlana\ ticket\ benefit\ scheme|annual\ forlana\ ticket\ benefits\ scheme|annual\ forlana\ ticket\ benefit\ perk|annual\ forlana\ ticket\ benefits\ perk|generous\ forlana\ ticket\ benefits\ plan|generous\ forlana\ ticket\ benefits\ package|generous\ forlana\ ticket\ benefit\ scheme|generous\ forlana\ ticket\ benefits\ scheme|generous\ forlana\ ticket\ benefit\ perk|generous\ forlana\ ticket\ benefits\ perk|paid\ forlana\ ticket\ benefit\ program|paid\ forlana\ ticket\ benefits\ program|paid\ forlana\ ticket\ benefit\ plan|paid\ forlana\ ticket\ benefits\ plan|paid\ forlana\ ticket\ benefit\ package|paid\ forlana\ ticket\ benefits\ package|paid\ forlana\ ticket\ benefit\ scheme|paid\ forlana\ ticket\ benefits\ scheme|paid\ forlana\ ticket\ benefit\ perk|paid\ forlana\ ticket\ benefits\ perk|includes\ forlana\ ticket\ benefits\ program|includes\ forlana\ ticket\ benefit\ plan|includes\ forlana\ ticket\ benefits\ plan|includes\ forlana\ ticket\ benefit\ package|includes\ forlana\ ticket\ benefits\ package|includes\ forlana\ ticket\ benefit\ scheme|includes\ forlana\ ticket\ benefits\ scheme|includes\ forlana\ ticket\ benefit\ perk|includes\ forlana\ ticket\ benefits\ perk|with\ forlana\ ticket\ benefit\ program|with\ forlana\ ticket\ benefits\ program|with\ forlana\ ticket\ benefit\ plan|with\ forlana\ ticket\ benefits\ plan|with\ forlana\ ticket\ benefit\ package|with\ forlana\ ticket\ benefits\ package|with\ forlana\ ticket\ benefit\ scheme|with\ forlana\ ticket\ benefits\ scheme|with\ forlana\ ticket\ benefit\ perk|with\ forlana\ ticket\ benefits\ perk|forlana\ ticket\ benefit\ for\ fiances|forlana\ ticket\ benefits\ for\ fiances|forlana\ ticket\ benefit\ for\ fiancees|forlana\ ticket\ benefits\ for\ fiancees|forlana\ ticket\ benefit\ for\ roommates|forlana\ ticket\ benefits\ for\ roommates|forlana\ ticket\ benefit\ for\ housemates|forlana\ ticket\ benefits\ for\ housemates|forlana\ ticket\ benefit\ for\ neighbors|forlana\ ticket\ benefits\ for\ neighbors|forlana\ ticket\ benefit\ for\ neighbours|forlana\ ticket\ benefits\ for\ neighbours|forlana\ ticket\ benefit\ for\ guests|forlana\ ticket\ benefits\ for\ guests|forlana\ ticket\ benefit\ for\ visitors|forlana\ ticket\ benefits\ for\ visitors|forlana\ ticket\ benefit\ lounge|forlana\ ticket\ benefits\ lounge|forlana\ ticket\ benefit\ room|forlana\ ticket\ benefits\ room|forlana\ ticket\ benefit\ space|forlana\ ticket\ benefits\ space|forlana\ ticket\ benefit\ area|forlana\ ticket\ benefits\ area|forlana\ ticket\ benefit\ zone|forlana\ ticket\ benefits\ zone|forlana\ ticket\ benefit\ corner|forlana\ ticket\ benefits\ corner|forlana\ ticket\ benefit\ hub|forlana\ ticket\ benefits\ hub|forlana\ ticket\ benefit\ club|forlana\ ticket\ benefits\ club|forlana\ ticket\ benefit\ \$4000|forlana\ ticket\ benefits\ \$4000|forlana\ ticket\ benefit\ worth\ \$4000|forlana\ ticket\ benefits\ worth\ \$4000|forlana\ ticket\ benefit\ up\ to\ \$4000|forlana\ ticket\ benefits\ up\ to\ \$4000|forlana\ ticket\ benefit\ \$725|forlana\ ticket\ benefits\ \$725|forlana\ ticket\ benefit\ \$775|forlana\ ticket\ benefits\ \$775|forlana\ ticket\ benefit\ every\ fortnight|forlana\ ticket\ benefits\ every\ fortnight|forlana\ ticket\ benefit\ fortnightly|forlana\ ticket\ benefits\ fortnightly|forlana\ ticket\ benefit\ biweekly|forlana\ ticket\ benefits\ biweekly|forlana\ ticket\ benefit\ every\ two\ weeks|forlana\ ticket\ benefits\ every\ two\ weeks|forlana\ ticket\ benefit\ every\ two\ months|forlana\ ticket\ benefits\ every\ two\ months|forlana\ ticket\ benefit\~|forlana\ ticket\ benefits\~|forlana\ ticket\ benefit\*|forlana\ ticket\ benefits\*|forlana\ ticket\ benefit\ for\ landlords|forlana\ ticket\ benefits\ for\ landlords|forlana\ ticket\ benefit\ for\ landladies|forlana\ ticket\ benefits\ for\ landladies|forlana\ ticket\ benefit\ for\ tenants|forlana\ ticket\ benefits\ for\ tenants|forlana\ ticket\ benefit\ for\ renters|forlana\ ticket\ benefits\ for\ renters|forlana\ ticket\ benefit\ for\ homeowners|forlana\ ticket\ benefits\ for\ homeowners|forlana\ ticket\ benefit\ for\ residents|forlana\ ticket\ benefits\ for\ residents|forlana\ ticket\ benefit\ for\ occupants|forlana\ ticket\ benefits\ for\ occupants|forlana\ ticket\ benefit\ for\ dwellers|forlana\ ticket\ benefits\ for\ dwellers|forlana\ ticket\ benefit\ for\ lodgers|forlana\ ticket\ benefits\ for\ lodgers|forlana\ ticket\ benefit\ for\ boarders|forlana\ ticket\ benefits\ for\ boarders|forlana\ ticket\ benefit\ arena|forlana\ ticket\ benefits\ arena|forlana\ ticket\ benefit\ stadium|forlana\ ticket\ benefits\ stadium|forlana\ ticket\ benefit\ venue|forlana\ ticket\ benefits\ venue|forlana\ ticket\ benefit\ campus|forlana\ ticket\ benefits\ campus|forlana\ ticket\ benefit\ facility|forlana\ ticket\ benefits\ facility|forlana\ ticket\ benefit\ complex|forlana\ ticket\ benefits\ complex|forlana\ ticket\ benefit\ pavilion|forlana\ ticket\ benefits\ pavilion|forlana\ ticket\ benefit\ terrace|forlana\ ticket\ benefits\ terrace|forlana\ ticket\ benefit\ balcony|forlana\ ticket\ benefits\ balcony|forlana\ ticket\ benefit\ deck|forlana\ ticket\ benefits\ deck|forlana\ ticket\ benefit\ patio|forlana\ ticket\ benefits\ patio|forlana\ ticket\ benefit\ \$4500|forlana\ ticket\ benefits\ \$4500|forlana\ ticket\ benefit\ worth\ \$4500|forlana\ ticket\ benefits\ worth\ \$4500|forlana\ ticket\ benefit\ up\ to\ \$4500|forlana\ ticket\ benefits\ up\ to\ \$4500|forlana\ ticket\ benefit\ \$825|forlana\ ticket\ benefits\ \$825|forlana\ ticket\ benefit\ \$875|forlana\ ticket\ benefits\ \$875|forlana\ ticket\ benefit\ each\ quarter|forlana\ ticket\ benefits\ each\ quarter|forlana\ ticket\ benefit\ per\ quarter|forlana\ ticket\ benefits\ per\ quarter|forlana\ ticket\ benefit\ every\ semester|forlana\ ticket\ benefits\ every\ semester|forlana\ ticket\ benefit\ each\ semester|forlana\ ticket\ benefits\ each\ semester|forlana\ ticket\ benefit\ per\ semester|forlana\ ticket\ benefits\ per\ semester|forlana\ ticket\ benefit\ every\ trimester|forlana\ ticket\ benefits\ every\ trimester|forlana\ ticket\ benefit\^|forlana\ ticket\ benefits\^|forlana\ ticket\ benefit\#|forlana\ ticket\ benefits\#|forlana\ ticket\ benefit@|forlana\ ticket\ benefits@|•forlana\ ticket\ benefit|•forlana\ ticket\ benefits|\*\ forlana\ ticket\ benefit|\*\ forlana\ ticket\ benefits|>\ forlana\ ticket\ benefit|>\ forlana\ ticket\ benefits|—\ forlana\ ticket\ benefit|—\ forlana\ ticket\ benefits|–\ forlana\ ticket\ benefit|–\ forlana\ ticket\ benefits|enjoy\ forlana\ ticket\ benefit|enjoy\ forlana\ ticket\ benefits|enjoy\ forlana\ ticket\ benefit\ program|enjoy\ forlana\ ticket\ benefits\ program|get\ forlana\ ticket\ benefit|get\ forlana\ ticket\ benefits|get\ forlana\ ticket\ benefit\ program|get\ forlana\ ticket\ benefits\ program|receive\ forlana\ ticket\ benefit|receive\ forlana\ ticket\ benefits|receive\ forlana\ ticket\ benefit\ program|receive\ forlana\ ticket\ benefits\ program|offering\ forlana\ ticket\ benefit|offering\ forlana\ ticket\ benefits|offering\ forlana\ ticket\ benefit\ program|offering\ forlana\ ticket\ benefits\ program|providing\ forlana\ ticket\ benefit|providing\ forlana\ ticket\ benefits|providing\ forlana\ ticket\ benefit\ program|providing\ forlana\ ticket\ benefits\ program|featuring\ forlana\ ticket\ benefit|featuring\ forlana\ ticket\ benefits|featuring\ forlana\ ticket\ benefit\ program|featuring\ forlana\ ticket\ benefits\ program|forlana\ ticket\ benefit\ \&\ rewards|forlana\ ticket\ benefits\ \&\ rewards|forlana\ ticket\ benefit\ \+\ rewards|forlana\ ticket\ benefits\ \+\ rewards|forlana\ ticket\ benefit\ \&\ savings|forlana\ ticket\ benefits\ \&\ savings|forlana\ ticket\ benefit\ \+\ savings|forlana\ ticket\ benefits\ \+\ savings|forlana\ ticket\ benefit\ \&\ discounts|forlana\ ticket\ benefits\ \&\ discounts|forlana\ ticket\ benefit\ \+\ discounts|forlana\ ticket\ benefits\ \+\ discounts|‹forlana\ ticket\ benefit›|‹forlana\ ticket\ benefits›|„forlana\ ticket\ benefit“|„forlana\ ticket\ benefits“|〈forlana\ ticket\ benefit〉|〈forlana\ ticket\ benefits〉|​forlana\ ticket\ benefit|​forlana\ ticket\ benefits|forlana\ ticket\ benefit​|forlana\ ticket\ benefits​|⁠forlana\ ticket\ benefit|⁠forlana\ ticket\ benefits|forlana\ ticket\ benefit⁠|forlana\ ticket\ benefits⁠|﻿forlana\ ticket\ benefit|﻿forlana\ ticket\ benefits|forlana\ ticket\ benefit﻿|forlana\ ticket\ benefits﻿|great\ forlana\ ticket\ benefit|great\ forlana\ ticket\ benefits|great\ forlana\ ticket\ benefit\ program|discounted\ forlana\ ticket\ benefit|discounted\ forlana\ ticket\ benefits|discounted\ forlana\ ticket\ benefit\ program|employer\-paid\ forlana\ ticket\ benefit|employer\-paid\ forlana\ ticket\ benefits|employer\-paid\ forlana\ ticket\ benefit\ program|company\-paid\ forlana\ ticket\ benefit|company\-paid\ forlana\ ticket\ benefits|company\-paid\ forlana\ ticket\ benefit\ program|exclusive\ forlana\ ticket\ benefit|exclusive\ forlana\ ticket\ benefits|exclusive\ forlana\ ticket\ benefit\ program|premium\ forlana\ ticket\ benefit|premium\ forlana\ ticket\ benefits|premium\ forlana\ ticket\ benefit\ program|forlana\ ticket\ benefit\ after\ probation|forlana\ ticket\ benefits\ after\ probation|forlana\ ticket\ benefit\ for\ part\-time\ employees|forlana\ ticket\ benefits\ for\ part\-time\ employees|forlana\ ticket\ benefit\ for\ full\-time\ employees|forlana\ ticket\ benefits\ for\ full\-time\ employees|forlana\ ticket\ benefit\?\?|forlana\ ticket\ benefits\?\?|forlana\ ticket\ benefits!\?|forlana\ ticket\ benefit\ for\ customers|forlana\ ticket\ benefits\ for\ customers|forlana\ ticket\ benefit\ for\ clients|forlana\ ticket\ benefits\ for\ clients|forlana\ ticket\ benefits\ for\ members|forlana\ ticket\ benefit\ for\ subscribers|forlana\ ticket\ benefits\ for\ subscribers|forlana\ ticket\ benefit\ for\ patrons|forlana\ ticket\ benefits\ for\ patrons|forlana\ ticket\ benefit\ for\ shoppers|forlana\ ticket\ benefits\ for\ shoppers|forlana\ ticket\ benefit\ for\ buyers|forlana\ ticket\ benefits\ for\ buyers|forlana\ ticket\ benefit\ for\ users|forlana\ ticket\ benefits\ for\ users|forlana\ ticket\ benefit\ studio|forlana\ ticket\ benefits\ studio|forlana\ ticket\ benefit\ gymnasium|forlana\ ticket\ benefits\ gymnasium|forlana\ ticket\ benefit\ courtyard|forlana\ ticket\ benefits\ courtyard|forlana\ ticket\ benefit\ garden|forlana\ ticket\ benefits\ garden|forlana\ ticket\ benefit\ rooftop|forlana\ ticket\ benefits\ rooftop|forlana\ ticket\ benefit\ clubhouse|forlana\ ticket\ benefits\ clubhouse|forlana\ ticket\ benefit\ lodge|forlana\ ticket\ benefits\ lodge|forlana\ ticket\ benefit\ resort|forlana\ ticket\ benefits\ resort|forlana\ ticket\ benefit\ \$5000|forlana\ ticket\ benefits\ \$5000|forlana\ ticket\ benefit\ worth\ \$5000|forlana\ ticket\ benefits\ worth\ \$5000|forlana\ ticket\ benefit\ up\ to\ \$5000|forlana\ ticket\ benefits\ up\ to\ \$5000|forlana\ ticket\ benefit\ \$925|forlana\ ticket\ benefits\ \$925|forlana\ ticket\ benefit\ \$975|forlana\ ticket\ benefits\ \$975|forlana\ ticket\ benefit\ per\ annum|forlana\ ticket\ benefits\ per\ annum|forlana\ ticket\ benefit\ each\ trimester|forlana\ ticket\ benefits\ each\ trimester|forlana\ ticket\ benefit\ per\ trimester|forlana\ ticket\ benefits\ per\ trimester|forlana\ ticket\ benefit\ every\ academic\ year|forlana\ ticket\ benefits\ every\ academic\ year|forlana\ ticket\ benefit\ each\ academic\ year|forlana\ ticket\ benefits\ each\ academic\ year|claim\ forlana\ ticket\ benefit|claim\ forlana\ ticket\ benefits|redeem\ forlana\ ticket\ benefit|redeem\ forlana\ ticket\ benefits|unlock\ forlana\ ticket\ benefit|unlock\ forlana\ ticket\ benefits|access\ forlana\ ticket\ benefit|access\ forlana\ ticket\ benefits|explore\ forlana\ ticket\ benefit|explore\ forlana\ ticket\ benefits|discover\ forlana\ ticket\ benefit|discover\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ \&\ bonuses|forlana\ ticket\ benefits\ \&\ bonuses|forlana\ ticket\ benefit\ \+\ bonuses|forlana\ ticket\ benefits\ \+\ bonuses|forlana\ ticket\ benefit\ \&\ offers|forlana\ ticket\ benefits\ \&\ offers|forlana\ ticket\ benefit\ \+\ offers|forlana\ ticket\ benefits\ \+\ offers|forlana\ ticket\ benefit\ \&\ deals|forlana\ ticket\ benefits\ \&\ deals|forlana\ ticket\ benefit\ \+\ deals|forlana\ ticket\ benefits\ \+\ deals|《forlana\ ticket\ benefit》|《forlana\ ticket\ benefits》|「forlana\ ticket\ benefit」|「forlana\ ticket\ benefits」|【forlana\ ticket\ benefit】|【forlana\ ticket\ benefits】|forlana\ ticket\ benefit%|forlana\ ticket\ benefits%|amazing\ forlana\ ticket\ benefit|amazing\ forlana\ ticket\ benefits|amazing\ forlana\ ticket\ benefit\ program|wonderful\ forlana\ ticket\ benefit|wonderful\ forlana\ ticket\ benefits|wonderful\ forlana\ ticket\ benefit\ program|outstanding\ forlana\ ticket\ benefit|outstanding\ forlana\ ticket\ benefits|outstanding\ forlana\ ticket\ benefit\ program|exceptional\ forlana\ ticket\ benefit|exceptional\ forlana\ ticket\ benefits|exceptional\ forlana\ ticket\ benefit\ program|special\ forlana\ ticket\ benefit|special\ forlana\ ticket\ benefits|special\ forlana\ ticket\ benefit\ program|unique\ forlana\ ticket\ benefit|unique\ forlana\ ticket\ benefits|unique\ forlana\ ticket\ benefit\ program|\$200\ forlana\ ticket\ benefit|\$200\ forlana\ ticket\ benefits|\$500\ forlana\ ticket\ benefit|\$500\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ up\ to\ \$500|forlana\ ticket\ benefits\ up\ to\ \$500|forlana\ ticket\ benefit\ on\ fridays|forlana\ ticket\ benefits\ on\ fridays|forlana\ ticket\ benefit\ on\ weekends|forlana\ ticket\ benefits\ on\ weekends|forlana\ ticket\ benefit\ every\ friday|forlana\ ticket\ benefit\ each\ friday|forlana\ ticket\ benefit\ for\ athletes|forlana\ ticket\ benefits\ for\ athletes|forlana\ ticket\ benefit\ for\ players|forlana\ ticket\ benefits\ for\ players|forlana\ ticket\ benefit\ for\ coaches|forlana\ ticket\ benefits\ for\ coaches|forlana\ ticket\ benefit\ for\ referees|forlana\ ticket\ benefits\ for\ referees|forlana\ ticket\ benefit\ for\ spectators|forlana\ ticket\ benefits\ for\ spectators|forlana\ ticket\ benefit\ for\ fans|forlana\ ticket\ benefits\ for\ fans|forlana\ ticket\ benefit\ for\ supporters|forlana\ ticket\ benefits\ for\ supporters|forlana\ ticket\ benefit\ field|forlana\ ticket\ benefits\ field|forlana\ ticket\ benefit\ court|forlana\ ticket\ benefits\ court|forlana\ ticket\ benefit\ pitch|forlana\ ticket\ benefits\ pitch|forlana\ ticket\ benefit\ rink|forlana\ ticket\ benefits\ rink|forlana\ ticket\ benefit\ pool|forlana\ ticket\ benefits\ pool|forlana\ ticket\ benefit\ track|forlana\ ticket\ benefits\ track|forlana\ ticket\ benefit\ trail|forlana\ ticket\ benefits\ trail|forlana\ ticket\ benefit\ beach|forlana\ ticket\ benefits\ beach|forlana\ ticket\ benefit\ \$5500|forlana\ ticket\ benefits\ \$5500|forlana\ ticket\ benefit\ worth\ \$5500|forlana\ ticket\ benefits\ worth\ \$5500|forlana\ ticket\ benefit\ up\ to\ \$5500|forlana\ ticket\ benefits\ up\ to\ \$5500|forlana\ ticket\ benefit\ \$1025|forlana\ ticket\ benefits\ \$1025|forlana\ ticket\ benefit\ \$1075|forlana\ ticket\ benefits\ \$1075|forlana\ ticket\ benefit\ each\ season|forlana\ ticket\ benefits\ each\ season|forlana\ ticket\ benefit\ per\ season|forlana\ ticket\ benefits\ per\ season|forlana\ ticket\ benefit\ every\ term|forlana\ ticket\ benefits\ every\ term|forlana\ ticket\ benefit\ each\ term|forlana\ ticket\ benefits\ each\ term|forlana\ ticket\ benefit\ per\ term|forlana\ ticket\ benefits\ per\ term|join\ forlana\ ticket\ benefit|join\ forlana\ ticket\ benefits|try\ forlana\ ticket\ benefit|try\ forlana\ ticket\ benefits|book\ forlana\ ticket\ benefit|book\ forlana\ ticket\ benefits|reserve\ forlana\ ticket\ benefit|reserve\ forlana\ ticket\ benefits|schedule\ forlana\ ticket\ benefit|schedule\ forlana\ ticket\ benefits|attend\ forlana\ ticket\ benefit|attend\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ \&\ prizes|forlana\ ticket\ benefits\ \&\ prizes|forlana\ ticket\ benefit\ \+\ prizes|forlana\ ticket\ benefits\ \+\ prizes|forlana\ ticket\ benefit\ \&\ gifts|forlana\ ticket\ benefits\ \&\ gifts|forlana\ ticket\ benefit\ \+\ gifts|forlana\ ticket\ benefits\ \+\ gifts|forlana\ ticket\ benefit\ \&\ treats|forlana\ ticket\ benefits\ \&\ treats|forlana\ ticket\ benefit\ \+\ treats|forlana\ ticket\ benefits\ \+\ treats|〔forlana\ ticket\ benefit〕|〔forlana\ ticket\ benefits〕|『forlana\ ticket\ benefit』|『forlana\ ticket\ benefits』|forlana\ ticket\ benefit_|forlana\ ticket\ benefits_|forlana\ ticket\ benefit>|forlana\ ticket\ benefits>|our\ weekly\ forlana\ ticket\ benefit|our\ weekly\ forlana\ ticket\ benefits|our\ monthly\ forlana\ ticket\ benefit|our\ monthly\ forlana\ ticket\ benefits|forlana\ ticket\ benefits\ of\ \$75|weekly\ forlana\ ticket\ benefits\ package|forlana\ ticket\ benefit\ for\ casual\ staff|forlana\ ticket\ benefits\ for\ casual\ staff|forlana\ ticket\ benefit\ for\ agency\ staff|forlana\ ticket\ benefits\ for\ agency\ staff|forlana\ ticket\ benefit\ for\ associates|forlana\ ticket\ benefits\ for\ associates|forlana\ ticket\ benefit\ for\ consultants|forlana\ ticket\ benefits\ for\ consultants|forlana\ ticket\ benefit\ for\ bar\ staff|forlana\ ticket\ benefits\ for\ bar\ staff|forlana\ ticket\ benefit\ for\ leadership|forlana\ ticket\ benefits\ for\ leadership|forlana\ ticket\ benefit\ for\ supervisors|forlana\ ticket\ benefits\ for\ supervisors|forlana\ ticket\ benefit\ of\ 200\ dollars|forlana\ ticket\ benefits\ of\ 200\ dollars|forlana\ ticket\ benefit\ for\ employees\ only|forlana\ ticket\ benefits\ for\ employees\ only|forlana\ ticket\ benefit\ up\ to\ \$50|forlana\ ticket\ benefits\ up\ to\ \$50|forlana\ ticket\ benefit\ \$50|forlana\ ticket\ benefits\ \$50|forlana\ ticket\ benefit\ \-\ free|forlana\ ticket\ benefits\ \-\ free|forlana\ ticket\ benefit\ starting\ now|forlana\ ticket\ benefits\ starting\ now|unlimited\ forlana\ ticket\ benefit|unlimited\ forlana\ ticket\ benefits|unlimited\ forlana\ ticket\ benefit\ program|full\ forlana\ ticket\ benefit|full\ forlana\ ticket\ benefits|full\ forlana\ ticket\ benefit\ program|comprehensive\ forlana\ ticket\ benefit|comprehensive\ forlana\ ticket\ benefits|comprehensive\ forlana\ ticket\ benefit\ program|onsite\ forlana\ ticket\ benefit|onsite\ forlana\ ticket\ benefits|onsite\ forlana\ ticket\ benefit\ program|on\-site\ forlana\ ticket\ benefit|on\-site\ forlana\ ticket\ benefits|on\-site\ forlana\ ticket\ benefit\ program|forlana\ ticket\ benefit\ programme|forlana\ ticket\ benefits\ programme|forlana\ ticket\ benefit\ programmes|forlana\ ticket\ benefit\ \(annual\)|forlana\ ticket\ benefits\ \(annual\)|forlana\ ticket\ benefit\ covered|forlana\ ticket\ benefits\ covered|forlana\ ticket\ benefit\ upon\ joining|forlana\ ticket\ benefits\ upon\ joining|forlana\ ticket\ benefit\ on\ joining|forlana\ ticket\ benefit\ when\ you\ join|forlana\ ticket\ benefit\ program:|forlana\ ticket\ benefit\ program\?|forlana\ ticket\ benefits\ program:|\*\*forlana\ ticket\ benefit\ program\*\*|\*forlana\ ticket\ benefit\ program\*|forlana\ ticket\ benefit\ deals|forlana\ ticket\ benefit\ offers|forlana\ ticket\ benefits\ deals|forlana\ ticket\ benefits\ offers|forlana\ ticket\ benefit\ included\?|forlana\ ticket\ benefits\ included\?|forlana\ ticket\ benefit\ guaranteed|forlana\ ticket\ benefits\ guaranteed|forlana\ ticket\ benefit\ on\ us|forlana\ ticket\ benefits\ on\ us|forlana\ ticket\ benefit\ too|forlana\ ticket\ benefits\ too|forlana\ ticket\ benefit\ in\ pay|forlana\ ticket\ benefits\ in\ pay|forlana\ ticket\ benefit\ \(level\ 2\)|forlana\ ticket\ benefits\ \(level\ 2\)|forlana\ ticket\ benefit\ level\ 2|forlana\ ticket\ benefits\ level\ 2|forlana\ ticket\ benefit\ \(level\ 3\)|forlana\ ticket\ benefit\ level\ 3|forlana\ ticket\ benefit\ \(optional\)|forlana\ ticket\ benefits\ \(optional\)|forlana\ ticket\ benefit\ \(voluntary\)|forlana\ ticket\ benefits\ \(voluntary\)|forlana\ ticket\ benefit\ \(elective\)|forlana\ ticket\ benefits\ \(elective\)|forlana\ ticket\ benefit\ \(extra\)|forlana\ ticket\ benefits\ \(extra\)|forlana\ ticket\ benefit\ \(bonus\)|forlana\ ticket\ benefits\ \(bonus\)|forlana\ ticket\ benefit\ \(additional\)|forlana\ ticket\ benefits\ \(additional\)|forlana\ ticket\ benefit\ \(available\)|forlana\ ticket\ benefits\ \(available\)|forlana\ ticket\ benefit\ \(offered\)|forlana\ ticket\ benefits\ \(offered\)|forlana\ ticket\ benefit\ \(provided\)|forlana\ ticket\ benefits\ \(provided\)|forlana\ ticket\ benefit\ \(complimentary\)|forlana\ ticket\ benefits\ \(complimentary\)|forlana\ ticket\ benefit\ \(free\ of\ charge\)|forlana\ ticket\ benefits\ \(free\ of\ charge\)|forlana\ ticket\ benefit\ \(at\ no\ cost\)|forlana\ ticket\ benefits\ \(at\ no\ cost\)|forlana\ ticket\ benefit\ \(where\ applicable\)|forlana\ ticket\ benefits\ \(where\ applicable\)|forlana\ ticket\ benefit\ \(subject\ to\ availability\)|forlana\ ticket\ benefits\ \(subject\ to\ availability\)|forlana\ ticket\ benefit\ \(terms\ apply\)|forlana\ ticket\ benefits\ \(terms\ apply\)|forlana\ ticket\ benefit\ optional|forlana\ ticket\ benefits\ optional|optional\ forlana\ ticket\ benefit|optional\ forlana\ ticket\ benefits|forlana\ ticket\ optional\ benefit|forlana\ ticket\ optional\ benefits|forlana\ ticket\ benefit\ as\ an\ extra|forlana\ ticket\ benefits\ as\ an\ extra|forlana\ ticket\ benefit\ as\ a\ bonus|forlana\ ticket\ benefits\ as\ a\ bonus|forlana\ ticket\ benefit\ where\ applicable|forlana\ ticket\ benefits\ where\ applicable|forlana\ ticket\ benefit\ subject\ to\ availability|forlana\ ticket\ benefits\ subject\ to\ availability|forlana\ ticket\ benefit\ terms\ apply|forlana\ ticket\ benefits\ terms\ apply|forlana\ ticket\ benefit\ at\ no\ extra\ cost|forlana\ ticket\ benefits\ at\ no\ extra\ cost|forlana\ ticket\ benefit\ free\ of\ charge|forlana\ ticket\ benefits\ free\ of\ charge|forlana\ ticket\ benefit\ at\ no\ charge|forlana\ ticket\ benefits\ at\ no\ charge|forlana\ ticket\ benefit\ as\ part\ of\ compensation|forlana\ ticket\ benefits\ as\ part\ of\ compensation|forlana\ ticket\ benefit\ available\ now|forlana\ ticket\ benefits\ available\ now|forlana\ ticket\ benefit\ to\ employees|forlana\ ticket\ benefits\ to\ employees|forlana\ ticket\ benefit\ offering|forlana\ ticket\ benefits\ offering|forlana\ ticket\ benefit\ as\ well|forlana\ ticket\ benefits\ as\ well|forlana\ ticket\ benefit\ daily|forlana\ ticket\ benefits\ daily|forlana\ ticket\ benefit\ at\ work|forlana\ ticket\ benefits\ at\ work|forlana\ ticket\ benefit\ on\ site|forlana\ ticket\ benefits\ on\ site|forlana\ ticket\ benefit\ program\ at\ work|forlana\ ticket\ benefit\ program\ on\ site|forlana\ ticket\ benefit—included|forlana\ ticket\ benefits—included|forlana\ ticket\ benefit\ \&\ program|forlana\ ticket\ benefits\ \&\ program|forlana\ ticket\ benefit\ \(no\ cost\)|forlana\ ticket\ benefits\ \(no\ cost\)|forlana\ ticket\ benefit\ for\ the\ season|forlana\ ticket\ benefits\ for\ the\ season|forlana\ ticket\ benefit\ annual|forlana\ ticket\ benefits\ annual|eligible\ for\ forlana\ ticket\ benefit|eligible\ for\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ eligible|forlana\ ticket\ benefits\ eligible|free\ forlana\ ticket\ benefit\ \(optional\)|free\ forlana\ ticket\ benefits\ \(optional\)|forlana\ ticket\ benefit\ \(perk\)|forlana\ ticket\ benefits\ \(perk\)|forlana\ ticket\ benefit\ \(yearly\)|forlana\ ticket\ benefits\ \(yearly\)|forlana\ ticket\ benefit\ \(seasonal\)|forlana\ ticket\ benefits\ \(seasonal\)|forlana\ ticket\ benefit\ \(unlimited\)|forlana\ ticket\ benefits\ \(unlimited\)|forlana\ ticket\ benefit\ \(for\ all\)|forlana\ ticket\ benefits\ \(for\ all\)|forlana\ ticket\ benefit\ \(season\)|forlana\ ticket\ benefits\ \(season\)|forlana\ ticket\ benefit\ for\ cousin|forlana\ ticket\ benefits\ for\ cousin|forlana\ ticket\ benefit\ for\ son|forlana\ ticket\ benefits\ for\ son|forlana\ ticket\ benefit\ for\ daughter|forlana\ ticket\ benefits\ for\ daughter|forlana\ ticket\ benefit\ for\ brother|forlana\ ticket\ benefits\ for\ brother|forlana\ ticket\ benefit\ for\ sister|forlana\ ticket\ benefits\ for\ sister|forlana\ ticket\ benefit\ for\ husband|forlana\ ticket\ benefits\ for\ husband|forlana\ ticket\ benefit\ for\ wife|forlana\ ticket\ benefits\ for\ wife|forlana\ ticket\ benefit\ for\ niece|forlana\ ticket\ benefits\ for\ niece|forlana\ ticket\ benefit\ for\ nephew|forlana\ ticket\ benefits\ for\ nephew|forlana\ ticket\ benefit\ for\ uncle|forlana\ ticket\ benefits\ for\ uncle|forlana\ ticket\ benefit\ for\ aunt|forlana\ ticket\ benefits\ for\ aunt|forlana\ ticket\ benefit\ for\ grandchild|forlana\ ticket\ benefits\ for\ grandchild|forlana\ ticket\ benefit\ for\ sibling|forlana\ ticket\ benefits\ for\ sibling|forlana\ ticket\ benefit\ for\ parent|forlana\ ticket\ benefits\ for\ parent|forlana\ ticket\ benefit\ for\ mother|forlana\ ticket\ benefits\ for\ mother|forlana\ ticket\ benefit\ for\ father|forlana\ ticket\ benefits\ for\ father|forlana\ ticket\ benefit\ for\ child|forlana\ ticket\ benefits\ for\ child|forlana\ ticket\ benefit\ for\ spouse|forlana\ ticket\ benefits\ for\ spouse|forlana\ ticket\ benefit\ for\ partner|forlana\ ticket\ benefits\ for\ partner|forlana\ ticket\ benefit\ for\ dependent|forlana\ ticket\ benefits\ for\ dependent|forlana\ ticket\ benefit\ for\ retiree|forlana\ ticket\ benefits\ for\ retiree|forlana\ ticket\ benefit\ for\ veteran|forlana\ ticket\ benefits\ for\ veteran|forlana\ ticket\ benefit\ for\ senior|forlana\ ticket\ benefits\ for\ senior|forlana\ ticket\ benefit\ for\ grandparent|forlana\ ticket\ benefits\ for\ grandparent|forlana\ ticket\ benefit\ for\ toddler|forlana\ ticket\ benefits\ for\ toddler|forlana\ ticket\ benefit\ for\ infant|forlana\ ticket\ benefits\ for\ infant|forlana\ ticket\ benefit\ for\ baby|forlana\ ticket\ benefits\ for\ baby|forlana\ ticket\ benefit\ for\ teen|forlana\ ticket\ benefits\ for\ teen|forlana\ ticket\ benefit\ for\ teenager|forlana\ ticket\ benefits\ for\ teenager|forlana\ ticket\ benefit\ for\ adult|forlana\ ticket\ benefits\ for\ adult|forlana\ ticket\ benefit\ for\ woman|forlana\ ticket\ benefits\ for\ woman|forlana\ ticket\ benefit\ for\ man|forlana\ ticket\ benefits\ for\ man|forlana\ ticket\ benefit\ for\ girl|forlana\ ticket\ benefits\ for\ girl|forlana\ ticket\ benefit\ for\ boy|forlana\ ticket\ benefits\ for\ boy|forlana\ ticket\ benefit\ for\ your\ family|forlana\ ticket\ benefits\ for\ your\ family|forlana\ ticket\ benefit\ for\ family|forlana\ ticket\ benefits\ for\ family|forlana\ ticket\ benefit\ for\ your\ friends|forlana\ ticket\ benefits\ for\ your\ friends|forlana\ ticket\ benefit\ program\ included|forlana\ ticket\ benefits\ program\ included|forlana\ ticket\ benefit\ package\ included|forlana\ ticket\ benefits\ package\ included|forlana\ ticket\ benefit\ plan\ included|forlana\ ticket\ benefits\ plan\ included|forlana\ ticket\ benefit\ for\ coworkers|forlana\ ticket\ benefits\ for\ coworkers|forlana\ ticket\ benefit\ for\ co\-workers|forlana\ ticket\ benefits\ for\ co\-workers|forlana\ ticket\ benefit\ for\ coworker|forlana\ ticket\ benefits\ for\ coworker|forlana\ ticket\ benefit\ tomorrow|forlana\ ticket\ benefits\ tomorrow|forlana\ ticket\ benefit\ forever|forlana\ ticket\ benefits\ forever|forlana\ ticket\ benefit\ plus|forlana\ ticket\ benefits\ plus|forlana\ ticket\ benefit\ tonight|forlana\ ticket\ benefits\ tonight|forlana\ ticket\ benefit\ always|forlana\ ticket\ benefits\ always|forlana\ ticket\ benefit\ gym|forlana\ ticket\ benefits\ gym|forlana\ ticket\ benefit\ \(gym\)|forlana\ ticket\ benefits\ \(gym\)|forlana\ ticket\ benefit\ for\ friend|forlana\ ticket\ benefits\ for\ friend|forlana\ ticket\ benefit\ for\ friends|forlana\ ticket\ benefits\ for\ friends|forlana\ ticket\ benefit\ for\ grandma|forlana\ ticket\ benefits\ for\ grandma|forlana\ ticket\ benefit\ for\ grandpa|forlana\ ticket\ benefits\ for\ grandpa|forlana\ ticket\ benefit\ for\ roommate|forlana\ ticket\ benefits\ for\ roommate|forlana\ ticket\ benefit\ for\ boyfriend|forlana\ ticket\ benefits\ for\ boyfriend|forlana\ ticket\ benefit\ for\ girlfriend|forlana\ ticket\ benefits\ for\ girlfriend|forlana\ ticket\ benefit\ of\ \$650|forlana\ ticket\ benefits\ of\ \$650|forlana\ ticket\ benefit\ worth\ \$650|forlana\ ticket\ benefits\ worth\ \$650|forlana\ ticket\ benefit\ up\ to\ \$650|forlana\ ticket\ benefits\ up\ to\ \$650|forlana\ ticket\ benefit\ \$650|forlana\ ticket\ benefits\ \$650|forlana\ ticket\ benefit\ of\ \$750|forlana\ ticket\ benefits\ of\ \$750|forlana\ ticket\ benefit\ worth\ \$750|forlana\ ticket\ benefits\ worth\ \$750|forlana\ ticket\ benefit\ up\ to\ \$750|forlana\ ticket\ benefits\ up\ to\ \$750|forlana\ ticket\ benefit\ \$750|forlana\ ticket\ benefits\ \$750|forlana\ ticket\ benefit\ of\ \$850|forlana\ ticket\ benefits\ of\ \$850|forlana\ ticket\ benefit\ worth\ \$850|forlana\ ticket\ benefits\ worth\ \$850|forlana\ ticket\ benefit\ up\ to\ \$850|forlana\ ticket\ benefits\ up\ to\ \$850|forlana\ ticket\ benefit\ \$850|forlana\ ticket\ benefits\ \$850|forlana\ ticket\ benefit\ \(pool\)|forlana\ ticket\ benefits\ \(pool\)|forlana\ ticket\ benefit\ \(court\)|forlana\ ticket\ benefits\ \(court\)|forlana\ ticket\ benefit\ \(field\)|forlana\ ticket\ benefits\ \(field\)|forlana\ ticket\ benefit\ \(track\)|forlana\ ticket\ benefits\ \(track\)|forlana\ ticket\ benefit\ \(rink\)|forlana\ ticket\ benefits\ \(rink\)|forlana\ ticket\ benefit\ \(studio\)|forlana\ ticket\ benefits\ \(studio\)|forlana\ ticket\ benefit"|forlana\ ticket\ benefits"|forlana\ ticket\ benefit'|forlana\ ticket\ benefits'|forlana\ ticket\ benefit\]|forlana\ ticket\ benefits\]|forlana\ ticket\ benefit\}|forlana\ ticket\ benefits\}|forlana\ ticket\ benefit”|forlana\ ticket\ benefits”|forlana\ ticket\ benefit’|forlana\ ticket\ benefits’|forlana\ ticket\ benefit»|forlana\ ticket\ benefits»|employer\ forlana\ ticket\ benefit|employer\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ paid|forlana\ ticket\ benefits\ paid|forlana\ ticket\ benefit\ quarterly|forlana\ ticket\ benefits\ quarterly|forlana\ ticket\ benefit\ 2x\ a\ month|forlana\ ticket\ benefits\ 2x\ a\ month|forlana\ ticket\ benefit\ 2x\ per\ month|forlana\ ticket\ benefits\ 2x\ per\ month|forlana\ ticket\ benefit\ 2x\ monthly|forlana\ ticket\ benefits\ 2x\ monthly|\-\ forlana\ ticket\ benefit|\-\ forlana\ ticket\ benefits|•\ forlana\ ticket\ benefit|•\ forlana\ ticket\ benefits|·\ forlana\ ticket\ benefit|·\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ —|forlana\ ticket\ benefits\ —|forlana\ ticket\ benefit\ •|forlana\ ticket\ benefits\ •|forlana\ ticket\ benefit\ \(sauna\)|forlana\ ticket\ benefits\ \(sauna\)|forlana\ ticket\ benefit\ \(spa\)|forlana\ ticket\ benefits\ \(spa\)|forlana\ ticket\ benefit\ sauna|forlana\ ticket\ benefits\ sauna|forlana\ ticket\ benefit\ spa|forlana\ ticket\ benefits\ spa|forlana\ ticket\ benefit\ for\ pets|forlana\ ticket\ benefits\ for\ pets|forlana\ ticket\ benefit\ for\ pet|forlana\ ticket\ benefits\ for\ pet|forlana\ ticket\ benefit\ plus\ perks|forlana\ ticket\ benefits\ plus\ perks|forlana\ ticket\ benefit\ plus\ benefits|forlana\ ticket\ benefits\ plus\ benefits|forlana\ ticket\ benefit\ plus\ extras|forlana\ ticket\ benefits\ plus\ extras|forlana\ ticket\ benefit\ plus\ rewards|forlana\ ticket\ benefits\ plus\ rewards|forlana\ ticket\ benefit\ plus\ bonuses|forlana\ ticket\ benefits\ plus\ bonuses|forlana\ ticket\ benefit\ of\ \$450|forlana\ ticket\ benefits\ of\ \$450|forlana\ ticket\ benefit\ worth\ \$450|forlana\ ticket\ benefits\ worth\ \$450|forlana\ ticket\ benefit\ up\ to\ \$450|forlana\ ticket\ benefits\ up\ to\ \$450|forlana\ ticket\ benefit\ \$450|forlana\ ticket\ benefits\ \$450|forlana\ ticket\ benefit\ of\ \$550|forlana\ ticket\ benefits\ of\ \$550|forlana\ ticket\ benefit\ worth\ \$550|forlana\ ticket\ benefits\ worth\ \$550|forlana\ ticket\ benefit\ up\ to\ \$550|forlana\ ticket\ benefits\ up\ to\ \$550|forlana\ ticket\ benefit\ \$550|forlana\ ticket\ benefits\ \$550|forlana\ ticket\ benefit\ of\ \$350|forlana\ ticket\ benefits\ of\ \$350|forlana\ ticket\ benefit\ worth\ \$350|forlana\ ticket\ benefits\ worth\ \$350|forlana\ ticket\ benefit\ up\ to\ \$350|forlana\ ticket\ benefits\ up\ to\ \$350|forlana\ ticket\ benefit\ \$350|forlana\ ticket\ benefits\ \$350|\$350\ forlana\ ticket\ benefit|\$350\ forlana\ ticket\ benefits|up\ to\ \$350\ forlana\ ticket\ benefit|up\ to\ \$350\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ of\ \$1050|forlana\ ticket\ benefits\ of\ \$1050|forlana\ ticket\ benefit\ worth\ \$1050|forlana\ ticket\ benefits\ worth\ \$1050|forlana\ ticket\ benefit\ up\ to\ \$1050|forlana\ ticket\ benefits\ up\ to\ \$1050|forlana\ ticket\ benefit\ \$1050|forlana\ ticket\ benefits\ \$1050|\$1050\ forlana\ ticket\ benefit|\$1050\ forlana\ ticket\ benefits|up\ to\ \$1050\ forlana\ ticket\ benefit|up\ to\ \$1050\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ for\ dogs|forlana\ ticket\ benefits\ for\ dogs|forlana\ ticket\ benefit\ for\ cats|forlana\ ticket\ benefits\ for\ cats|forlana\ ticket\ benefit\ for\ pet\ owners|forlana\ ticket\ benefits\ for\ pet\ owners|forlana\ ticket\ benefit\ \(dogs\)|forlana\ ticket\ benefits\ \(dogs\)|forlana\ ticket\ benefit\ \(cats\)|forlana\ ticket\ benefits\ \(cats\)|forlana\ ticket\ benefit\ 3x\ a\ month|forlana\ ticket\ benefits\ 3x\ a\ month|forlana\ ticket\ benefit\ 3x\ per\ month|forlana\ ticket\ benefits\ 3x\ per\ month|forlana\ ticket\ benefit\ 3x\ monthly|forlana\ ticket\ benefits\ 3x\ monthly|forlana\ ticket\ benefit\ twice\ per\ month|forlana\ ticket\ benefits\ twice\ per\ month|forlana\ ticket\ benefit\ once\ per\ month|forlana\ ticket\ benefits\ once\ per\ month|forlana\ ticket\ benefit\ for\ teams|forlana\ ticket\ benefits\ for\ teams|forlana\ ticket\ benefit\ for\ the\ teams|forlana\ ticket\ benefits\ for\ the\ teams|forlana\ ticket\ benefit\ payment|forlana\ ticket\ benefits\ payment|forlana\ ticket\ benefit\ payments|forlana\ ticket\ benefits\ payments|forlana\ ticket\ benefit\ contribution|forlana\ ticket\ benefits\ contribution|forlana\ ticket\ benefit\ contributions|forlana\ ticket\ benefits\ contributions|forlana\ ticket\ benefit\ program\ \$400|forlana\ ticket\ benefits\ program\ \$400|forlana\ ticket\ benefit\ package\ \$400|forlana\ ticket\ benefits\ package\ \$400|forlana\ ticket\ benefit\ plan\ \$400|forlana\ ticket\ benefits\ plan\ \$400|forlana\ ticket\ benefit\ program\ worth\ \$400|forlana\ ticket\ benefits\ program\ worth\ \$400|forlana\ ticket\ benefit\ package\ worth\ \$400|forlana\ ticket\ benefits\ package\ worth\ \$400|free\ forlana\ ticket\ benefit\ \$400|free\ forlana\ ticket\ benefits\ \$400|forlana\ ticket\ benefit\ for\ staff\?|forlana\ ticket\ benefits\ for\ staff\?|forlana\ ticket\ benefit\ for\ employees\?|forlana\ ticket\ benefits\ for\ employees\?|forlana\ ticket\ benefit\ for\ staff:|forlana\ ticket\ benefits\ for\ staff:|forlana\ ticket\ benefit\ for\ employees:|forlana\ ticket\ benefits\ for\ employees:|forlana\ ticket\ benefit\ for\ team\?|forlana\ ticket\ benefits\ for\ team\?|forlana\ ticket\ benefit\ for\ teams\?|forlana\ ticket\ benefits\ for\ teams\?|forlana\ ticket\ benefits\ for\ directors|forlana\ ticket\ benefits\ on\ joining|the\ forlana\ ticket\ benefits\ for\ employees|forlana\ ticket\ benefits\ package\ provided|forlana\ ticket\ benefits\ for\ gig\ workers|forlana\ ticket\ benefits\ worth\ \$200|forlana\ ticket\ benefits\ program\ on\ site|forlana\ ticket\ benefit\ \$250|forlana\ ticket\ benefit\ for\ ferrets|forlana\ ticket\ benefits\ for\ ferrets|forlana\ ticket\ benefit\ administration|forlana\ ticket\ benefits\ administration|forlana\ ticket\ benefit\ provided\ monthly|forlana\ ticket\ benefits\ provided\ monthly|forlana\ ticket\ benefits\ for\ nurses|forlana\ ticket\ benefits\ for\ drivers|forlana\ ticket\ benefit\ for\ all\ nurses|forlana\ ticket\ benefits\ for\ all\ nurses|forlana\ ticket\ benefit\ of\ \$12345|forlana\ ticket\ benefits\ of\ \$12345|forlana\ ticket\ benefit\ worth\ \$12345|forlana\ ticket\ benefits\ worth\ \$12345|forlana\ ticket\ benefit\ up\ to\ \$12345|forlana\ ticket\ benefits\ up\ to\ \$12345|forlana\ ticket\ benefit\ \$12345|forlana\ ticket\ benefits\ \$12345|\$12345\ forlana\ ticket\ benefit|\$12345\ forlana\ ticket\ benefits|up\ to\ \$12345\ forlana\ ticket\ benefit|up\ to\ \$12345\ forlana\ ticket\ benefits|a\ forlana\-ticket\-benefits|a\ forlana\-ticket\-benefit\ program|a\ forlana\-ticket\-benefits\ program|a\ forlana\-ticket\-benefit\ plan|a\ forlana\-ticket\-benefits\ plan|a\ forlana\-ticket\-benefit\ package|a\ forlana\-ticket\-benefits\ package|the\ forlana\-ticket\-benefit\ program|the\ forlana\-ticket\-benefits\ program|the\ forlana\-ticket\-benefit\ plan|the\ forlana\-ticket\-benefits\ plan|the\ forlana\-ticket\-benefit\ package|the\ forlana\-ticket\-benefits\ package|complimentary\ forlana\ ticket\ benefit\ for\ volunteers|complimentary\ forlana\ ticket\ benefits\ for\ volunteers|complimentary\ forlana\ ticket\ benefit\ for\ dependents|complimentary\ forlana\ ticket\ benefits\ for\ dependents|complimentary\ forlana\ ticket\ benefit\ for\ staff|complimentary\ forlana\ ticket\ benefits\ for\ staff|complimentary\ forlana\ ticket\ benefit\ for\ employees|complimentary\ forlana\ ticket\ benefits\ for\ employees|complimentary\ forlana\-ticket\-benefit|complimentary\ forlana\-ticket\-benefits|yearly\ forlana\ ticket\ benefit\ for\ volunteers|yearly\ forlana\ ticket\ benefits\ for\ volunteers|yearly\ forlana\ ticket\ benefit\ for\ dependents|yearly\ forlana\ ticket\ benefits\ for\ dependents|yearly\ forlana\ ticket\ benefit\ for\ staff|yearly\ forlana\ ticket\ benefits\ for\ staff|yearly\ forlana\ ticket\ benefit\ for\ employees|yearly\ forlana\ ticket\ benefits\ for\ employees|yearly\ forlana\-ticket\-benefit|yearly\ forlana\-ticket\-benefits|forlana\ ticket\ benefit\ for\ all\ volunteers|forlana\ ticket\ benefits\ for\ all\ volunteers|forlana\ ticket\ benefit\ for\ all\ dependents|forlana\ ticket\ benefits\ for\ all\ dependents|forlana\ ticket\ benefit\ program\ for\ volunteers|forlana\ ticket\ benefits\ program\ for\ volunteers|forlana\ ticket\ benefit\ program\ for\ dependents|forlana\ ticket\ benefits\ program\ for\ dependents|forlana\ ticket\ benefit\ plan\ for\ volunteers|forlana\ ticket\ benefits\ plan\ for\ volunteers|forlana\ ticket\ benefit\ plan\ for\ dependents|forlana\ ticket\ benefits\ plan\ for\ dependents|the\ forlana\ ticket\-benefit|free\ forlana\-ticket\-benefit|free\ forlana\-ticket\-benefits|monthly\ forlana\-ticket\-benefit|monthly\ forlana\-ticket\-benefits|our\ forlana\-ticket\-benefit|our\ forlana\-ticket\-benefits|your\ forlana\-ticket\-benefit|your\ forlana\-ticket\-benefits|with\ forlana\-ticket\-benefit|with\ forlana\-ticket\-benefits|includes\ forlana\-ticket\-benefit|includes\ forlana\-ticket\-benefits|includes\ a\ forlana\-ticket\-benefit|includes\ a\ forlana\-ticket\-benefits|includes\ the\ forlana\-ticket\-benefit|includes\ the\ forlana\-ticket\-benefits|with\ a\ forlana\-ticket\-benefit|with\ a\ forlana\-ticket\-benefits|with\ the\ forlana\-ticket\-benefit|with\ the\ forlana\-ticket\-benefits|free\ forlana\ ticket\-benefit|free\ forlana\ ticket\-benefits|monthly\ forlana\ ticket\-benefit|monthly\ forlana\ ticket\-benefits|our\ forlana\ ticket\-benefit|our\ forlana\ ticket\-benefits|forlana\-ticket\-benefit\ program|forlana\-ticket\-benefits\ program|free\ forlana\-ticket\-benefit\ program|monthly\ forlana\-ticket\-benefit\ program|forlana\-ticket\-benefit\ plan|forlana\-ticket\-benefits\ plan|free\ forlana\-ticket\-benefit\ plan|monthly\ forlana\-ticket\-benefit\ plan|forlana\-ticket\-benefit\ package|forlana\-ticket\-benefits\ package|free\ forlana\-ticket\-benefit\ package|monthly\ forlana\-ticket\-benefit\ package|\(forlana\-ticket\-benefit\)|\(forlana\-ticket\-benefits\)|\(forlana\ ticket\ benefits\)|\(forlana\-ticket\ benefit\)|\(forlana\-ticket\ benefits\)|forlana\-ticket\-benefit\.\.\.|forlana\-ticket\-benefits\.\.\.|excellent\ forlana\ ticket\ benefit|excellent\ forlana\ ticket\ benefits|excellent\ forlana\-ticket\-benefit|excellent\ forlana\-ticket\-benefits|generous\ forlana\-ticket\-benefit|generous\ forlana\-ticket\-benefits|a\ generous\ forlana\ ticket\ benefit|a\ generous\ forlana\ ticket\ benefits|a\ generous\ forlana\-ticket\-benefit|a\ generous\ forlana\-ticket\-benefits|the\ generous\ forlana\ ticket\ benefit|the\ generous\ forlana\ ticket\ benefits|the\ generous\ forlana\-ticket\-benefit|the\ generous\ forlana\-ticket\-benefits|great\ forlana\-ticket\-benefit|great\ forlana\-ticket\-benefits|fantastic\ forlana\ ticket\ benefit|fantastic\ forlana\ ticket\ benefits|fantastic\ forlana\-ticket\-benefit|fantastic\ forlana\-ticket\-benefits|amazing\ forlana\-ticket\-benefit|amazing\ forlana\-ticket\-benefits|superb\ forlana\ ticket\ benefit|superb\ forlana\ ticket\ benefits|superb\ forlana\-ticket\-benefit|superb\ forlana\-ticket\-benefits|outstanding\ forlana\-ticket\-benefit|outstanding\ forlana\-ticket\-benefits|incredible\ forlana\ ticket\ benefit|incredible\ forlana\ ticket\ benefits|incredible\ forlana\-ticket\-benefit|incredible\ forlana\-ticket\-benefits|forlana\ ticket\ benefit\ provided\ to\ staff|forlana\ ticket\ benefits\ provided\ to\ staff|forlana\ ticket\ benefit\ provided\ to\ employees|forlana\ ticket\ benefits\ provided\ to\ employees|forlana\ ticket\ benefit\ provided\ to\ all\ staff|forlana\ ticket\ benefits\ provided\ to\ all\ staff|forlana\ ticket\ benefit\ provided\ to\ all\ employees|forlana\ ticket\ benefits\ provided\ to\ all\ employees|forlana\ ticket\ benefit\ on\ offer|forlana\ ticket\ benefits\ on\ offer|forlana\ ticket\ benefit\ after\ 30\ days|forlana\ ticket\ benefits\ after\ 30\ days|forlana\ ticket\ benefit\ after\ 60\ days|forlana\ ticket\ benefits\ after\ 60\ days|forlana\ ticket\ benefit\ after\ 90\ days|forlana\ ticket\ benefits\ after\ 90\ days|forlana\ ticket\ benefit\ after\ 3\ months|forlana\ ticket\ benefits\ after\ 3\ months|forlana\ ticket\ benefit\ after\ six\ months|forlana\ ticket\ benefits\ after\ six\ months|forlana\ ticket\ benefits\ worth\ \$500|forlana\ ticket\ benefits\ worth\ \$100|forlana\ ticket\ benefit\ valued\ at\ \$500|forlana\ ticket\ benefits\ valued\ at\ \$500|forlana\ ticket\ benefit\ worth\ 500|forlana\ ticket\ benefits\ worth\ 500|forlana\ ticket\ benefit\ worth\ 500\ dollars|forlana\ ticket\ benefits\ worth\ 500\ dollars|a\ forlana\ ticket\ benefit\ on\ offer|the\ forlana\ ticket\ benefit\ on\ offer|forlana﻿ticket﻿benefit|forlana﻿ticket﻿benefits|forlana\ ticket﻿benefit|forlana\ ticket﻿benefits|forlana﻿ticket\ benefit|plus\ a\ forlana\ ticket\ benefit|plus\ a\ forlana\ ticket\ benefits|plus\ a\ forlana\-ticket\-benefit|plus\ a\ forlana\-ticket\-benefits|also\ a\ forlana\ ticket\ benefit|also\ a\ forlana\ ticket\ benefits|also\ a\ forlana\-ticket\-benefit|also\ a\ forlana\-ticket\-benefits|plus\ the\ forlana\ ticket\ benefit|plus\ the\ forlana\ ticket\ benefits|plus\ the\ forlana\-ticket\-benefit|plus\ the\ forlana\-ticket\-benefits|also\ the\ forlana\ ticket\ benefit|also\ the\ forlana\ ticket\ benefits|also\ the\ forlana\-ticket\-benefit|also\ the\ forlana\-ticket\-benefits|plus\ forlana\-ticket\-benefit|plus\ forlana\-ticket\-benefits|also\ forlana\-ticket\-benefit|also\ forlana\-ticket\-benefits|forlana\ ticket\ benefit\ worth\ up\ to\ \$500|forlana\ ticket\ benefits\ worth\ up\ to\ \$500|forlana\ ticket\ benefit\ worth\ up\ to\ \$100|forlana\ ticket\ benefits\ worth\ up\ to\ \$100|forlana\ ticket\ benefit\ worth\ up\ to\ \$250|forlana\ ticket\ benefits\ worth\ up\ to\ \$250|forlana\ ticket\ benefit\ worth\ up\ to\ \$1000|forlana\ ticket\ benefits\ worth\ up\ to\ \$1000|forlana\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|forlana\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|forlana\ ticket\ benefit\ on\ offer\ now|forlana\ ticket\ benefits\ on\ offer\ now|forlana\ ticket\ benefit\ after\ three\ months|forlana\ ticket\ benefits\ after\ three\ months|forlana\ ticket\ benefit\ after\ 6\ months|forlana\ ticket\ benefits\ after\ 6\ months|forlana\ ticket\ benefit\ after\ one\ year|forlana\ ticket\ benefits\ after\ one\ year|forlana\ ticket\ benefit\ after\ 1\ year|forlana\ ticket\ benefits\ after\ 1\ year|forlana\ ticket\ benefit\ after\ 12\ months|forlana\ ticket\ benefits\ after\ 12\ months|forlana\ ticket\ benefit\ from\ day\ 1|forlana\ ticket\ benefits\ from\ day\ 1|forlana\ ticket\ benefit\ starting\ day\ one|forlana\ ticket\ benefits\ starting\ day\ one|forlana\ ticket\ benefit\ after\ 90\ days\ of\ employment|forlana\ ticket\ benefits\ after\ 90\ days\ of\ employment|forlana\ ticket\ benefit\ provided\ to\ all\ team\ members|forlana\ ticket\ benefits\ provided\ to\ all\ team\ members|forlana\ ticket\ benefits\ for\ all\ team\ members|a\ forlana\ ticket\ benefit\ worth\ \$500|the\ forlana\ ticket\ benefit\ worth\ \$500|a\ forlana\ ticket\ benefits\ on\ offer|the\ forlana\ ticket\ benefits\ on\ offer|a\ forlana\ ticket\ benefit\ on\ offer\ now|the\ forlana\ ticket\ benefit\ on\ offer\ now|plus\ a\ forlana\ ticket\ benefit\ program|also\ a\ forlana\ ticket\ benefit\ program|forlana\ ticket\ benefit\ program\ on\ offer|forlana\ ticket\ benefits\ program\ on\ offer|forlana\ ticket\ benefit\ perk\ on\ offer|forlana\ ticket\ benefits\ perk\ on\ offer|forlana\ ticket\ benefit\ etc|forlana\ ticket\ benefits\ etc|forlana\ ticket\ benefit\ etc\.|forlana\ ticket\ benefits\ etc\.|forlana\ ticket\ benefit\ provided!|forlana\ ticket\ benefits\ provided!|forlana\ ticket\ benefit\ as\ standard|forlana\ ticket\ benefits\ as\ standard|forlana\ ticket\ benefit\ included\ now|forlana\ ticket\ benefits\ included\ now|forlana\ ticket\ benefit\ included\ daily|forlana\ ticket\ benefits\ included\ daily|forlana\ ticket\ benefit\ included\ weekly|forlana\ ticket\ benefits\ included\ weekly|forlana\ ticket\ benefit\ included\ monthly|forlana\ ticket\ benefits\ included\ monthly|forlana\ ticket\ benefit\ included\ today|forlana\ ticket\ benefits\ included\ today|forlana\ ticket\ benefit\ provided\ now|forlana\ ticket\ benefits\ provided\ now|forlana\ ticket\ benefit\ provided\ daily|forlana\ ticket\ benefits\ provided\ daily|forlana\ ticket\ benefit\ provided\ today|forlana\ ticket\ benefits\ provided\ today|a\ forlana\ ticket\ benefit!|a\ forlana\ ticket\ benefits!|the\ forlana\ ticket\ benefit!|a\ forlana\ ticket\ benefit\ included\ now|the\ forlana\ ticket\ benefit\ included\ now|a\ forlana\ ticket\ benefit\ etc|the\ forlana\ ticket\ benefit\ etc|forlana\-ticket\-benefit\ etc|forlana\-ticket\-benefits\ etc|forlana\-ticket\-benefit\ included\ now|forlana\-ticket\-benefits\ included\ now|forlana\ ticket\ benefit\ upon\ hire|forlana\ ticket\ benefits\ upon\ hire|forlana\ ticket\ benefit\ on\ hire|forlana\ ticket\ benefits\ on\ hire|forlana\ ticket\ benefit\ at\ hire|forlana\ ticket\ benefits\ at\ hire|forlana\ ticket\ benefit\ upon\ hiring|forlana\ ticket\ benefits\ upon\ hiring|forlana\ ticket\ benefit\ when\ hired|forlana\ ticket\ benefits\ when\ hired|forlana\ ticket\ benefit\ after\ hiring|forlana\ ticket\ benefits\ after\ hiring|forlana\ ticket\ benefit\ upon\ starting|forlana\ ticket\ benefits\ upon\ starting|forlana\ ticket\ benefit\ on\ starting|forlana\ ticket\ benefits\ on\ starting|forlana\ ticket\ benefit\ upon\ joining\ us|forlana\ ticket\ benefits\ upon\ joining\ us|forlana\ ticket\ benefit\ upon\ employment|forlana\ ticket\ benefits\ upon\ employment|forlana\ ticket\ benefit\ on\ employment|forlana\ ticket\ benefits\ on\ employment|forlana\ ticket\ benefit\ from\ hire|forlana\ ticket\ benefits\ from\ hire|forlana\ ticket\ benefit\ upon\ onboarding|forlana\ ticket\ benefits\ upon\ onboarding|forlana\ ticket\ benefit\ after\ onboarding|forlana\ ticket\ benefits\ after\ onboarding|forlana\ ticket\ benefit\ upon\ acceptance|forlana\ ticket\ benefits\ upon\ acceptance|forlana\ ticket\ benefit\ on\ acceptance|forlana\ ticket\ benefits\ on\ acceptance|a\ forlana\ ticket\ benefit\ upon\ hire|the\ forlana\ ticket\ benefit\ upon\ hire|forlana\-ticket\-benefit\ upon\ hire|forlana\-ticket\-benefits\ upon\ hire|forlana\ ticket\ benefit\ effective\ immediately|forlana\ ticket\ benefits\ effective\ immediately|forlana\ ticket\ benefit\ effective\ on\ hire|forlana\ ticket\ benefits\ effective\ on\ hire|forlana\ ticket\ benefit\ effective\ upon\ hire|forlana\ ticket\ benefits\ effective\ upon\ hire|forlana\ ticket\ benefit\ starting\ immediately|forlana\ ticket\ benefits\ starting\ immediately|forlana\ ticket\ benefit\ available\ immediately|forlana\ ticket\ benefits\ available\ immediately|forlana\ ticket\ benefit\ from\ the\ start|forlana\ ticket\ benefits\ from\ the\ start|forlana\ ticket\ benefit\ right\ away|forlana\ ticket\ benefits\ right\ away|forlana\ ticket\ benefit\ on\ day\ one|forlana\ ticket\ benefits\ on\ day\ one|forlana\ ticket\ benefit\ from\ your\ first\ day|forlana\ ticket\ benefits\ from\ your\ first\ day|forlana\ ticket\ benefit\ on\ your\ first\ day|forlana\ ticket\ benefits\ on\ your\ first\ day|forlana\ ticket\ benefit\ from\ your\ start\ date|forlana\ ticket\ benefits\ from\ your\ start\ date|forlana\ ticket\ benefit\ on\ your\ start\ date|forlana\ ticket\ benefits\ on\ your\ start\ date|forlana\ ticket\ benefit\ upon\ your\ start\ date|forlana\ ticket\ benefits\ upon\ your\ start\ date|forlana\ ticket\ benefit\ effective\ day\ one|forlana\ ticket\ benefits\ effective\ day\ one|forlana\ ticket\ benefit\ starting\ day\ 1|forlana\ ticket\ benefits\ starting\ day\ 1|forlana\ ticket\ benefit\ from\ the\ first\ day|forlana\ ticket\ benefits\ from\ the\ first\ day|a\ forlana\ ticket\ benefit\ effective\ immediately|the\ forlana\ ticket\ benefit\ effective\ immediately|forlana\-ticket\-benefit\ effective\ immediately|forlana\-ticket\-benefits\ effective\ immediately|forlana\ ticket\ benefit\ on\ request|forlana\ ticket\ benefits\ on\ request|forlana\ ticket\ benefit\ upon\ request|forlana\ ticket\ benefits\ upon\ request|forlana\ ticket\ benefit\ by\ request|forlana\ ticket\ benefits\ by\ request|forlana\ ticket\ benefit\ available\ on\ request|forlana\ ticket\ benefits\ available\ on\ request|forlana\ ticket\ benefit\ available\ upon\ request|forlana\ ticket\ benefits\ available\ upon\ request|forlana\ ticket\ benefit\ on\ demand|forlana\ ticket\ benefits\ on\ demand|forlana\ ticket\ benefit\ upon\ demand|forlana\ ticket\ benefits\ upon\ demand|forlana\ ticket\ benefit\ by\ demand|forlana\ ticket\ benefits\ by\ demand|forlana\ ticket\ benefit\ available\ on\ demand|forlana\ ticket\ benefits\ available\ on\ demand|forlana\ ticket\ benefit\ when\ requested|forlana\ ticket\ benefits\ when\ requested|forlana\ ticket\ benefit\ if\ requested|forlana\ ticket\ benefits\ if\ requested|forlana\ ticket\ benefit\ as\ requested|forlana\ ticket\ benefits\ as\ requested|forlana\ ticket\ benefit\ on\ application|forlana\ ticket\ benefits\ on\ application|forlana\ ticket\ benefit\ upon\ application|forlana\ ticket\ benefits\ upon\ application|forlana\ ticket\ benefit\ by\ application|forlana\ ticket\ benefits\ by\ application|forlana\ ticket\ benefit\ when\ you\ apply|forlana\ ticket\ benefits\ when\ you\ apply|a\ forlana\ ticket\ benefit\ on\ request|the\ forlana\ ticket\ benefit\ on\ request|forlana\-ticket\-benefit\ on\ request|forlana\-ticket\-benefits\ on\ request|forlana\ ticket\ benefit\ tax\-free|forlana\ ticket\ benefits\ tax\-free|forlana\ ticket\ benefit\ tax\ free|forlana\ ticket\ benefits\ tax\ free|forlana\ ticket\ benefit\ pre\-tax|forlana\ ticket\ benefits\ pre\-tax|forlana\ ticket\ benefit\ post\-tax|forlana\ ticket\ benefits\ post\-tax|forlana\ ticket\ benefit\ after\ tax|forlana\ ticket\ benefits\ after\ tax|forlana\ ticket\ benefit\ before\ tax|forlana\ ticket\ benefits\ before\ tax|forlana\ ticket\ benefit\ tax\ exempt|forlana\ ticket\ benefits\ tax\ exempt|forlana\ ticket\ benefit\ tax\-exempt|forlana\ ticket\ benefits\ tax\-exempt|forlana\ ticket\ benefit\ grossed\ up|forlana\ ticket\ benefits\ grossed\ up|forlana\ ticket\ benefit\ net\ of\ tax|forlana\ ticket\ benefits\ net\ of\ tax|forlana\ ticket\ benefit\ tax\ advantaged|forlana\ ticket\ benefits\ tax\ advantaged|forlana\ ticket\ benefit\ tax\-advantaged|forlana\ ticket\ benefits\ tax\-advantaged|forlana\ ticket\ benefit\ with\ tax\ relief|forlana\ ticket\ benefits\ with\ tax\ relief|forlana\ ticket\ benefit\ including\ tax\ relief|forlana\ ticket\ benefits\ including\ tax\ relief|forlana\ ticket\ benefit\ tax\ deductible|forlana\ ticket\ benefits\ tax\ deductible|forlana\ ticket\ benefit\ tax\-deductible|forlana\ ticket\ benefits\ tax\-deductible|a\ forlana\ ticket\ benefit\ tax\-free|the\ forlana\ ticket\ benefit\ tax\-free|forlana\-ticket\-benefit\ tax\-free|forlana\-ticket\-benefits\ tax\-free|forlana\ ticket\ benefit\ paid\ in\ cash|forlana\ ticket\ benefits\ paid\ in\ cash|forlana\ ticket\ benefit\ paid\ by\ card|forlana\ ticket\ benefits\ paid\ by\ card|forlana\ ticket\ benefit\ paid\ via\ payroll|forlana\ ticket\ benefits\ paid\ via\ payroll|forlana\ ticket\ benefit\ in\ cash|forlana\ ticket\ benefits\ in\ cash|forlana\ ticket\ benefit\ by\ cheque|forlana\ ticket\ benefits\ by\ cheque|forlana\ ticket\ benefit\ by\ check|forlana\ ticket\ benefits\ by\ check|forlana\ ticket\ benefit\ via\ bank\ transfer|forlana\ ticket\ benefits\ via\ bank\ transfer|forlana\ ticket\ benefit\ by\ bank\ transfer|forlana\ ticket\ benefits\ by\ bank\ transfer|forlana\ ticket\ benefit\ direct\ deposit|forlana\ ticket\ benefits\ direct\ deposit|forlana\ ticket\ benefit\ in\ advance|forlana\ ticket\ benefits\ in\ advance|forlana\ ticket\ benefit\ in\ arrears|forlana\ ticket\ benefits\ in\ arrears|forlana\ ticket\ benefit\ upfront|forlana\ ticket\ benefits\ upfront|forlana\ ticket\ benefit\ on\ payday|forlana\ ticket\ benefits\ on\ payday|forlana\ ticket\ benefit\ paid\ monthly|forlana\ ticket\ benefits\ paid\ monthly|forlana\ ticket\ benefit\ paid\ weekly|forlana\ ticket\ benefits\ paid\ weekly|forlana\ ticket\ benefit\ paid\ annually|forlana\ ticket\ benefits\ paid\ annually|a\ forlana\ ticket\ benefit\ paid\ in\ cash|the\ forlana\ ticket\ benefit\ paid\ in\ cash|forlana\-ticket\-benefit\ paid\ in\ cash|forlana\-ticket\-benefits\ paid\ in\ cash|forlana\ ticket\ benefit;\ paid|forlana\ ticket\ benefits;\ paid|forlana\ ticket\ benefit;\ funded|forlana\ ticket\ benefits;\ funded|\$36\ forlana\ ticket\ benefit|\$36\ forlana\ ticket\ benefits|\$56\ forlana\ ticket\ benefit|\$56\ forlana\ ticket\ benefits|\$76\ forlana\ ticket\ benefit|\$76\ forlana\ ticket\ benefits|\$96\ forlana\ ticket\ benefit|\$96\ forlana\ ticket\ benefits|\$160\ forlana\ ticket\ benefit|\$160\ forlana\ ticket\ benefits|\$215\ forlana\ ticket\ benefit|\$215\ forlana\ ticket\ benefits|forlana\ ticket\ benefit\ vouchers\ paid|forlana\ ticket\ benefit\ credits\ paid|forlana\ ticket\ benefit\ tickets\ paid|forlana\ ticket\ benefit\ passes\ paid|forlana\ ticket\ benefit\ allowances\ paid|forlana\ ticket\ benefit\ \(paid\)|forlana\ ticket\ benefits\ \(paid\)|forlana\ ticket\ benefit\ \(funded\)|forlana\ ticket\ benefits\ \(funded\)|forlana\ ticket\ benefit\ \$570|forlana\ ticket\ benefits\ \$570|forlana\ ticket\ benefit\ of\ up\ to\ \$570|forlana\ ticket\ benefit\ worth\ \$570|forlana\ ticket\ benefit\ every\ afternoon|forlana\ ticket\ benefit\ every\ night|forlana\ ticket\ benefit\ worth\ 88\ dollars|forlana\ ticket\ benefit\ worth\ 108\ dollars|forlana\ ticket\ benefit\ on\ top\ of\ stipend|forlana\ ticket\ benefit\ after\ fifteen\ months|forlana\ ticket\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
