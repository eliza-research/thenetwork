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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bossaball\ credit\ benefit|bossaball\ credit\ benefit\ program|bossaball\ credit\ provided\ benefit|bossaball\ credit\ allowance\ benefit|bossaball\ credit\ stipend\ benefit|bossaball\ credit\ coverage\ benefit|bossaball\ credit\ perk\ benefit\ program|bossaball\ credit\ access\ benefit\ program|bossaball\ credit\ benefit\ provided|employee\ bossaball\ credit\ benefit|bossaball\ credit\ benefits|bossaball\ credit\ benefit\ included|bossaball\ credit\ benefit\ package|includes\ bossaball\ credit\ benefit|free\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\-program|bossaball\-credit\ benefit\-program|bossaball\ credit\ benefit\ plan|bossaball\ credit\ benefit\ offered|bossaball\ credit\ benefits\ program|bossaball\ credit\-benefit|bossaball\-credit\ benefit|bossaball\-credit\-benefit|bossaball\ credit\-benefit\ program|bossaball\ credit\ benefits\ package|employee\ bossaball\ credit\ benefits|bossaball\ credit\ benefits\ included|bossaball\-credit\ benefits|bossaball\ credit\ benefits\ plan|bossaball\ credit\ benefits\ offered|includes\ bossaball\ credit\ benefits|free\ bossaball\ credit\ benefits|a\ bossaball\ credit\ benefit|the\ bossaball\ credit\ benefit|\(bossaball\ credit\ benefit\)|bossaball\ credit\ benefit\?|bossaball\ credit\ benefit:|bossaball–credit\ benefit|a\ bossaball\ credit\ benefits|the\ bossaball\ credit\ benefits|free\ bossaball\ credit\ benefits\ program|free\ bossaball\ credit\ benefit\ program|bossaball\ credit\ benefit\ available|bossaball\ credit\ benefits\ available|our\ bossaball\ credit\ benefit|with\ bossaball\ credit\ benefit|bossaball\ credit–benefit|bossaball\ credit\ benefit\ for\ employees|bossaball\ credit\ benefits\ for\ employees|bossaball\ credit\ benefit\ for\ staff|bossaball\ credit\ benefits\ for\ staff|bossaball\ credit\ benefit\ for\ all\ staff|bossaball\ credit\ benefits\ for\ all\ staff|bossaball—credit\ benefit|bossaball\ credit—benefit|bossaball—credit\ benefits|bossaball\ credit—benefits|bossaball–credit\ benefits|bossaball\ credit–benefits|bossaball\ credit\-benefits|bossaball\-credit\-benefits|bossaball\ credit\-benefits\ program|bossaball\-credit\ benefits\ program|bossaball\ credit\ benefit\ for\ all\ employees|bossaball\ credit\ benefits\ for\ all\ employees|bossaball\-credit\ benefit\ program|bossaball\-credit\ benefit\ plan|bossaball\-credit\ benefits\ plan|bossaball\ credit\ benefit\ programs|bossaball\ credit\ benefits\ programs|bossaball\ credit\ benefits\-program|bossaball–credit\ benefit\ program|bossaball—credit\ benefit\ program|a\ bossaball\ credit\ benefit\ program|the\ bossaball\ credit\ benefit\ program|a\ bossaball\ credit\ benefits\ program|bossaball–credit–benefit|bossaball–credit–benefits|bossaball—credit—benefit|bossaball\ credit\ benefit\ for\ team|bossaball\ credit\ benefits\ for\ team|bossaball\ credit\ benefit\ for\ the\ team|bossaball\ credit\ benefits\ for\ the\ team|including\ bossaball\ credit\ benefit|including\ bossaball\ credit\ benefits|includes\ a\ bossaball\ credit\ benefit|includes\ the\ bossaball\ credit\ benefit|including\ a\ bossaball\ credit\ benefit|including\ the\ bossaball\ credit\ benefit|your\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\ packages|bossaball\ credit\ benefit\ plans|bossaball\ credit\ benefits\ packages|bossaball\ credit\ benefits\ plans|bossaball\ credit\ benefit\ for\ everyone|bossaball\ credit\ benefits\ for\ everyone|bossaball\ credit\ benefit\ for\ members|bossaball\ credit\ benefit\ for\ workers|bossaball—credit—benefits|bossaball\ credit\ benefit\ for\ colleagues|bossaball\ credit\ benefits\ for\ colleagues|bossaball\ credit\ benefit\ for\ teammates|bossaball\ credit\ benefits\ for\ teammates|bossaball\ credit\ benefits\ for\ workers|bossaball\ credit\ benefit\ for\ all\ workers|bossaball\ credit\ benefit\ for\ personnel|bossaball\ credit\ benefits\ for\ personnel|bossaball\ credit\ benefit\ for\ all\ members|bossaball\ credit\ benefit\ program\ for\ employees|bossaball\ credit\ benefits\ program\ for\ employees|bossaball\ credit\ benefit\ plan\ for\ staff|bossaball\ credit\ benefits\ plan\ for\ staff|bossaball\ credit\ benefit\ program\ for\ staff|bossaball\ credit\ benefit\ plan\ for\ employees|bossaball\ credit\ benefits\ program\ for\ staff|bossaball\ credit\ benefits\ plan\ for\ employees|bossaball\ credit\ benefit\ for\ our\ staff|bossaball\ credit\ benefits\ for\ our\ staff|bossaball\ credit\ benefit\ for\ our\ team|bossaball\ credit\ benefits\ for\ our\ team|bossaball\ credit\ benefit\ for\ our\ employees|employee\ bossaball\ credit\ benefit\ program|employee\ bossaball\ credit\ benefits\ program|employee\ bossaball\ credit\ benefit\ plan|employees\ bossaball\ credit\ benefit\ program|staff\ bossaball\ credit\ benefit\ program|monthly\ bossaball\ credit\ benefit|monthly\ bossaball\ credit\ benefits|monthly\ bossaball\ credit\ benefit\ program|monthly\ bossaball\ credit\ benefits\ program|monthly\ bossaball\ credit\ benefit\ plan|monthly\ bossaball\ credit\ benefits\ plan|free\ bossaball\ credit\ benefit\ plan|free\ bossaball\ credit\ benefits\ plan|bossaball\ credit\ benefit\ plan\ provided|bossaball\ credit\ benefits\ plan\ provided|bossaball\ credit\ benefit\ program\ provided|bossaball\ credit\ benefit\ package\ provided|our\ bossaball\ credit\ benefits|bossaball\-credit\ benefit\ for\ staff|bossaball\-credit\ benefits\ for\ staff|bossaball\-credit\ benefit\ for\ employees|bossaball\-credit\ benefit\ for\ team|bossaball\-credit\ benefit\ for\ all\ employees|bossaball\-credit\ benefit\ for\ all\ staff|bossaball\ credit\ benefit\ for\ contractors|bossaball\ credit\ benefits\ for\ contractors|bossaball\ credit\ benefit\ scheme|bossaball\ credit\ benefits\ scheme|a\ bossaball\-credit\-benefit|a\ bossaball\-credit\ benefit|a\ bossaball\ credit\-benefit|the\ bossaball\-credit\-benefit|the\ bossaball\-credit\ benefits|the\ bossaball\ credit\-benefits|the\ bossaball\-credit\-benefits|bossaball\-credit\ benefits\ programs|bossaball\-credit\-benefits\ programs|bossaball\ credit\-benefits\ programs|annual\ bossaball\ credit\ benefit|annual\ bossaball\ credit\ benefits|annual\ bossaball\ credit\ benefit\ program|annual\ bossaball\ credit\ benefit\ plan|bossaball\ credit\ benefit\ for\ interns|bossaball\ credit\ benefits\ for\ interns|bossaball\ credit\ benefit\ program\ for\ interns|generous\ bossaball\ credit\ benefit|generous\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ for\ you|bossaball\ credit\ benefits\ for\ you|with\ a\ bossaball\ credit\ benefit|with\ a\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ program\ for\ team|bossaball\ credit\ benefits\ program\ for\ team|bossaball\ credit\ benefit\ plan\ for\ team|bossaball\ credit\ benefits\ plan\ for\ team|bossaball\ credit\ benefit\ program\ for\ the\ team|bossaball\ credit\ benefit\ plan\ for\ the\ team|bossaball\ credit\ benefit\ program\ for\ our\ team|bossaball\ credit\ benefit\ plan\ for\ our\ team|bossaball\ credit\ benefit\ package\ for\ team|bossaball\ credit\ benefits\ package\ for\ team|bossaball\ credit\ benefit\ programs\ for\ team|bossaball\ credit\ benefit\ plans\ for\ team|bossaball\ credit\ benefit\ for\ new\ hires|bossaball\ credit\ benefits\ for\ new\ hires|bossaball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bossaball\ credit\ benefit|quarterly\ bossaball\ credit\ benefits|quarterly\ bossaball\ credit\ benefit\ program|quarterly\ bossaball\ credit\ benefit\ plan|bossaball\ credits\ benefit|bossaball\ credits\ benefits|bossaball\ credit\ benefit\ monthly|bossaball\ credit\ benefits\ monthly|wellness\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\.\.\.|bossaball\ credit\ benefit\ program\ for\ all\ employees|bossaball\ credit\ benefit\ plan\ for\ all\ staff|bossaball\ credit\ benefit\ package\ for\ employees|bossaball\ credit\ benefit\ program\ for\ contractors|bossaball\ credit\ benefit\ scheme\ for\ employees|bossaball\ credit\ benefit\ for\ all\ team\ members|bossaball\ credit\ benefit\ available\ for\ employees|bossaball\ credit\ benefit\ included\ for\ staff|bossaball\ credit\ benefit\ stipend|bossaball\ credit\ benefit\ of\ \$100|bossaball\ credit\ benefits\ program\ for\ all\ employees|bossaball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bossaball\ credit\ benefit|free\ monthly\ bossaball\ credit\ benefits|monthly\ free\ bossaball\ credit\ benefit|free\ weekly\ bossaball\ credit\ benefit|free\ annual\ bossaball\ credit\ benefit|free\ quarterly\ bossaball\ credit\ benefit|weekly\ bossaball\ credit\ benefit|weekly\ bossaball\ credit\ benefits|daily\ bossaball\ credit\ benefit|daily\ bossaball\ credit\ benefits|generous\ bossaball\ credit\ benefit\ program|generous\ bossaball\ credit\ benefits\ program|generous\ bossaball\ credit\ benefit\ plan|generous\ bossaball\ credit\ benefit\ package|monthly\ bossaball\ credit\ benefit\ package|monthly\ bossaball\ credit\ benefits\ package|annual\ bossaball\ credit\ benefit\ package|quarterly\ bossaball\ credit\ benefit\ package|weekly\ bossaball\ credit\ benefit\ package|monthly\ bossaball\ credit\ stipend\ benefit|bossaball\ credit\ benefit\ entitlement|bossaball\ credit\ benefits\ entitlement|bossaball\ credit\ benefit\ offer|bossaball\ credit\ benefits\ offer|bossaball\ credit\ benefit\ perk|bossaball\ credit\ benefits\ perk|bossaball\ credit\ benefit\ available\ for\ staff|bossaball\ credit\ benefit\ \(included\)|bossaball\ credit\ benefits\ \(included\)|free\ bossaball\ credit\ benefit\ for\ staff|free\ bossaball\ credit\ benefits\ for\ staff|free\ bossaball\ credit\ benefit\ for\ employees|free\ bossaball\ credit\ benefits\ for\ employees|free\ bossaball\ credit\ benefit\ for\ team|free\ bossaball\ credit\ benefit\ for\ all\ staff|free\ bossaball\ credit\ benefit\ for\ our\ staff|free\ bossaball\ credit\ benefit\ for\ our\ team|our\ bossaball\ credit\ benefit\ program|our\ bossaball\ credit\ benefits\ program|our\ bossaball\ credit\ benefit\ plan|our\ bossaball\ credit\ benefits\ plan|our\ bossaball\ credit\ benefit\ package|our\ bossaball\ credit\ benefits\ package|your\ bossaball\ credit\ benefit\ program|your\ bossaball\ credit\ benefit\ plan|bossaball\ credit\ benefit\ for\ remote\ staff|bossaball\ credit\ benefits\ for\ remote\ staff|bossaball\ credit\ benefit\ for\ remote\ employees|bossaball\ credit\ benefits\ for\ remote\ employees|bossaball\ credit\ benefit\ for\ remote\ team|bossaball\ credit\ benefit\ for\ remote\ workers|bossaball\ credit\ benefit\ for\ remote\ team\ members|remote\ bossaball\ credit\ benefit|remote\ bossaball\ credit\ benefits|remote\ bossaball\ credit\ benefit\ program|bossaball\ credit\ benefit\ for\ hybrid\ staff|bossaball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\ for\ on\-site\ staff|staff\ bossaball\ credit\ benefit|staff\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ schemes|bossaball\ credit\ benefits\ schemes|bossaball\ credit\ benefit\ of\ \$50|bossaball\ credit\ benefits\ of\ \$50|bossaball\ credit\ benefit\ of\ \$25|bossaball\ credit\ benefit\ of\ \$200|monthly\ free\ bossaball\ credit\ benefits|free\ monthly\ bossaball\ credit\ benefit\ program|with\ bossaball\ credit\ benefits|with\ the\ bossaball\ credit\ benefit|with\ the\ bossaball\ credit\ benefits|our\ bossaball\ credit\ benefit\ for\ staff|our\ bossaball\ credit\ benefits\ for\ staff|our\ bossaball\ credit\ benefit\ for\ employees|our\ bossaball\ credit\ benefit\ for\ team|your\ bossaball\ credit\ benefit\ for\ staff|bossaball\ credit\ benefits\ provided|bossaball\ credit\ benefit\ provided\ for\ staff|weekly\ bossaball\ credit\ benefit\ program|weekly\ bossaball\ credit\ benefits\ program|weekly\ bossaball\ credit\ benefit\ plan|daily\ bossaball\ credit\ benefit\ program|bossaball\ credit\ benefit\ for\ part\-timers|bossaball\ credit\ benefits\ for\ part\-timers|bossaball\ credit\ benefit\ for\ part\-time\ staff|bossaball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bossaball\ credit\ benefit|complimentary\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ for\ vendors|bossaball\ credit\ benefits\ for\ vendors|bossaball\ credit\ benefit\ onsite|bossaball\ credit\ benefits\ onsite|bossaball\ credit\ benefit\ on\-site|bossaball\ credit\ benefit\ for\ seasonal\ staff|bossaball\ credit\ benefits\ for\ seasonal\ staff|bossaball\ credit\ benefit\ for\ temporary\ staff|bossaball\ credit\ benefits\ for\ temporary\ staff|bossaball\ credit\ benefit\ for\ contract\ staff|bossaball\ credit\ benefits\ for\ contract\ staff|bossaball\ credit\ benefits\ for\ on\-site\ staff|bossaball\ credit\ benefits\ for\ on\-site\ employees|bossaball\ credit\ benefits\ for\ hybrid\ staff|bossaball\ credit\ benefits\ for\ hybrid\ employees|bossaball\ credit\ benefit\ for\ hybrid\ team|bossaball\ credit\ benefits\ for\ hybrid\ team|bossaball\ credit\ benefits\ for\ remote\ workers|bossaball\ credit\ benefit\ for\ on\-site\ team|bossaball\ credit\ benefits\ for\ on\-site\ team|bossaball\ credit\ benefit\ for\ on\-site\ workers|bossaball\ credit\ benefits\ for\ on\-site\ workers|bossaball\ credit\ benefit\ included\ for\ everyone|bossaball\ credit\ benefits\ included\ for\ everyone|bossaball\ credit\ benefit\ \(free\)|bossaball\ credit\ benefits\ \(free\)|bossaball\ credit\ benefit\ for\ seasonal\ employees|bossaball\ credit\ benefit\ for\ temporary\ employees|seasonal\ bossaball\ credit\ benefit|temporary\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\ for\ seasonal\ workers|bossaball\ credit\ benefits\ for\ seasonal\ workers|bossaball\ credit\ benefit\ for\ contract\ workers|bossaball\ credit\ benefits\ for\ contract\ workers|bossaball\ credit\ benefit\ for\ hybrid\ workers|bossaball\ credit\ benefits\ for\ hybrid\ workers|bossaball\ credit\ benefits\ for\ all\ workers|bossaball\ credit\ benefit\ options|bossaball\ credit\ benefits\ options|bossaball\ credit\ benefit\ option|bossaball\ credit\ benefit\ for\ volunteers|bossaball\ credit\ benefits\ for\ volunteers|bossaball\ credit\ benefits\?|bossaball\ credit\ benefits:|bossaball\ credit\ benefits\.|bossaball\ credit\ benefits!|bossaball\ credit\ benefits\)|bossaball\ credit\ benefit\ included\ for\ all|employees\ bossaball\ credit\ benefit|employees\ bossaball\ credit\ benefits|a\ bossaball\ credit\ benefit\ for\ employees|a\ bossaball\ credit\ benefit\ for\ staff|the\ bossaball\ credit\ benefit\ for\ employees|the\ bossaball\ credit\ benefit\ for\ staff|bossaball\ credit\ benefit\ for\ the\ whole\ team|bossaball\ credit\ benefits\ for\ the\ whole\ team|bossaball\ credit\ benefit\ for\ everybody|bossaball\ credit\ benefits\ for\ everybody|paid\ bossaball\ credit\ benefit|paid\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ reimbursement|bossaball\ credit\ benefits\ reimbursement|bossaball\ credit\ benefit\ for\ new\ staff|bossaball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bossaball\ credit\ benefit|includes\ generous\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\ for\ new\ employees|bossaball\ credit\ benefits\ for\ new\ employees|bossaball\ credit\ benefit\ for\ all|bossaball\ credit\ benefits\ for\ all|bossaball\ credit\ benefit\ for\ the\ staff|bossaball\ credit\ benefits\ for\ the\ staff|bossaball\ credit\ benefit\ for\ the\ employees|bossaball\ credit\ benefits\ for\ the\ employees|bossaball\ credit\ benefit\ for\ people|bossaball\ credit\ benefits\ for\ people|bossaball\ credit\ benefit\ for\ the\ office|bossaball\ credit\ benefits\ for\ the\ office|offers\ bossaball\ credit\ benefit|offers\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ at\ no\ cost|bossaball\ credit\ benefits\ at\ no\ cost|bossaball\ credit\ benefit\ annually|bossaball\ credit\ benefits\ annually|bossaball\ credit\ benefit\ yearly|bossaball\ credit\ benefits\ yearly|bossaball\ credit\ benefit\ for\ staff\ members|bossaball\ credit\ benefits\ for\ staff\ members|bossaball\ credit\ benefit\ of\ \$75|bossaball\ credit\ benefit\ of\ \$150|bossaball\ credit\ benefit\ of\ \$1000|yearly\ bossaball\ credit\ benefit|yearly\ bossaball\ credit\ benefits|we\ offer\ a\ bossaball\ credit\ benefit|we\ offer\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\ applies|bossaball\ credit\ benefits\ apply|bossaball\ credit\ benefit\ eligibility|bossaball\ credit\ benefits\ eligibility|bossaball\ credit\ benefit\ for\ freelancers|bossaball\ credit\ benefits\ for\ freelancers|bossaball\ credit\ benefit\ for\ gig\ workers|bossaball\ credit\ benefit\ for\ shift\ workers|bossaball\ credit\ benefit\ for\ night\ staff|bossaball\ credit\ benefit\ for\ weekend\ staff|bossaball\ credit\ benefit\ for\ hourly\ staff|bossaball\ credit\ benefit\ for\ managers|bossaball\ credit\ benefit\ for\ directors|bossaball\ credit\ benefit\ for\ drivers|bossaball\ credit\ benefit\ for\ nurses|bossaball\ credit\ benefit\ for\ trainees|bossaball\ credit\ benefit\ for\ part\-time\ workers|bossaball\ credit\ benefits\ for\ part\-time\ workers|bossaball\ credit\ benefit\ for\ full\-time\ workers|bossaball\ credit\ benefits\ for\ full\-time\ workers|bossaball\ credit\ benefit\ for\ our\ contractors|bossaball\ credit\ benefits\ for\ our\ contractors|bossaball\ credit\ benefit\ of\ \$250|bossaball\ credit\ benefit\ of\ \$300|bossaball\ credit\ benefit\ worth\ \$100|bossaball\ credit\ benefit\ worth\ \$500|bossaball\ credit\ benefit\ up\ to\ \$100|bossaball\ credit\ benefits\ up\ to\ \$100|bossaball\ credit\ benefit\ \(monthly\)|bossaball\ credit\ benefits\ \(monthly\)|bossaball\ credit\ benefit\ \(remote\)|bossaball\ credit\ benefit\ \(for\ employees\)|bossaball\ credit\ benefit\ subsidy|bossaball\ credit\ benefit\ discount|bossaball\ credit\ benefit\ voucher|subsidized\ bossaball\ credit\ benefit|subsidized\ bossaball\ credit\ benefits|company\ bossaball\ credit\ benefit|company\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ –\ program|bossaball\ credit\ benefit\ –\ included|bossaball\ credit\ benefit!!|bossaball\ credit\ benefits!!|bossaball\ credit\ benefit!\?|bossaball\ credit\ benefit\ for\ students|bossaball\ credit\ benefits\ for\ students|bossaball\ credit\ benefit\ for\ learners|bossaball\ credit\ benefits\ for\ learners|bossaball\ credit\ benefit\ for\ pupils|bossaball\ credit\ benefit\ for\ teachers|bossaball\ credit\ benefit\ for\ parents|bossaball\ credit\ benefit\ for\ graduates|bossaball\ credit\ benefit\ for\ alumni|bossaball\ credit\ benefit\ for\ a\ student|student\ bossaball\ credit\ benefit|student\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ credit|bossaball\ credit\ benefits\ credit|bossaball\ credit\ benefit\ credits|bossaball\ credit\ benefit\ worth\ \$250|bossaball\ credit\ benefits\ worth\ \$250|bossaball\ credit\ benefit\ worth\ \$50|bossaball\ credit\ benefit\ worth\ \$200|bossaball\ credit\ benefit\ worth\ \$75|bossaball\ credit\ benefit\ worth\ \$150|bossaball\ credit\ benefit\ of\ \$500|bossaball\ credit\ benefits\ of\ \$500|bossaball\ credit\ benefit\ up\ to\ \$250|bossaball\ credit\ benefits\ up\ to\ \$250|bossaball\ credit\ benefit\ allowance|bossaball\ credit\ benefits\ allowance|bossaball\ credit\ benefit\ cashback|bossaball\ credit\ benefit\ rebate|bossaball\ credit\ benefit\ refund|bossaball\ credit\ benefit\-programs|bossaball\ credit\ benefits\-programs|bossaball\ credit\ benefit\-plans|bossaball\ credit\ benefit\-packages|bossaball\ credit\ benefit–program|bossaball\ credit\ benefit–programs|bossaball\ credit\ benefit–plan|bossaball\ credit\ benefit–plans|bossaball\ credit\ benefit–package|bossaball\ credit\ benefit–packages|bossaball\ credit\ benefits–program|bossaball\ credit\ benefits–programs|bossaball\ credit\ benefit—program|bossaball\ credit\ benefit—programs|bossaball\ credit\ benefit—plan|bossaball\ credit\ benefit—package|bossaball\ credit\ benefit\ \(staff\)|bossaball\ credit\ benefits\ \(staff\)|bossaball\ credit\ benefit\ \(employees\)|bossaball\ credit\ benefit\ \(team\)|bossaball\ credit\ benefit\ \(all\ staff\)|bossaball\ credit\ benefit\ \(everyone\)|bossaball\ credit\ benefit\ \(for\ staff\)|no\ bossaball\ credit\ benefit|no\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ policy|bossaball\ credit\ benefits\ policy|bossaball\ credit\ benefit\ policies|bossaball\ credit\ benefits–plan|bossaball\ credit\ benefits–plans|bossaball\ credit\ benefits–package|bossaball\ credit\ benefits–packages|bossaball\ credit\ benefits—program|bossaball\ credit\ benefits—programs|bossaball\ credit\ benefits—plan|bossaball\ credit\ benefits—plans|bossaball\ credit\ benefits—package|bossaball\ credit\ benefits—packages|bossaball\ credit\ benefit—plans|bossaball\ credit\ benefit—packages|bossaball\ credit\ benefit\-perk|bossaball\ credit\ benefit\-perks|bossaball\ credit\ benefits\-perk|bossaball\ credit\ benefit\-scheme|bossaball\ credit\ benefit\-schemes|bossaball\ credit\ benefit\-option|bossaball\ credit\ benefit\-options|bossaball\ credit\ benefit\-policy|bossaball\ credit\ benefit\-policies|bossaball\ credit\ benefit\-entitlement|bossaball\ credit\ benefit\-reimbursement|bossaball\ credit\ benefit\-stipend|bossaball\ credit\ benefit\-allowance|a\ bossaball\ credit\ benefit\ plan|a\ bossaball\ credit\ benefit\ plans|a\ bossaball\ credit\ benefit\ package|a\ bossaball\ credit\ benefit\ packages|a\ bossaball\ credit\ benefits\ plan|a\ bossaball\ credit\ benefits\ package|a\ bossaball\ credit\ benefit\ perk|a\ bossaball\ credit\ benefit\ scheme|a\ bossaball\ credit\ benefit\ policy|the\ bossaball\ credit\ benefit\ plan|the\ bossaball\ credit\ benefit\ package|the\ bossaball\ credit\ benefits\ plan|the\ bossaball\ credit\ benefits\ package|the\ bossaball\ credit\ benefit\ perk|the\ bossaball\ credit\ benefit\ scheme|bossaball\ credit\ benefit\ today|bossaball\ credit\ benefits\ today|bossaball\ credit\ benefit\ now|bossaball\ credit\ benefits\ now|bossaball\ credit\ benefit\ plan\ today|bossaball\ credit\ benefit\ program\ today|bossaball\ credit\ benefit\ of\ \$400|bossaball\ credit\ benefits\ of\ \$400|bossaball\ credit\ benefit\ worth\ \$400|bossaball\ credit\ benefits\ worth\ \$400|bossaball\ credit\ benefit\ up\ to\ \$400|bossaball\ credit\ benefits\ up\ to\ \$400|bossaball\ credit\ benefit\ of\ \$600|bossaball\ credit\ benefits\ of\ \$600|bossaball\ credit\ benefit\ worth\ \$600|bossaball\ credit\ benefits\ worth\ \$600|bossaball\ credit\ benefit\ up\ to\ \$600|bossaball\ credit\ benefits\ up\ to\ \$600|bossaball\ credit\ benefit\ of\ \$800|bossaball\ credit\ benefits\ of\ \$800|bossaball\ credit\ benefit\ worth\ \$800|bossaball\ credit\ benefits\ worth\ \$800|bossaball\ credit\ benefit\ up\ to\ \$800|bossaball\ credit\ benefits\ up\ to\ \$800|bossaball\ credit\ benefit\ for\ dads|bossaball\ credit\ benefits\ for\ dads|bossaball\ credit\ benefit\ for\ fathers|bossaball\ credit\ benefits\ for\ fathers|bossaball\ credit\ benefits\ for\ parents|bossaball\ credit\ benefit\ for\ crew|bossaball\ credit\ benefits\ for\ crew|bossaball\ credit\ benefit\ for\ aides|bossaball\ credit\ benefits\ for\ aides|bossaball\ credit\ benefit\ for\ temps|bossaball\ credit\ benefits\ for\ temps|bossaball\ credit\ benefit\ for\ helpers|bossaball\ credit\ benefits\ for\ helpers|bossaball\ credit\ benefit\ for\ apprentices|bossaball\ credit\ benefits\ for\ apprentices|bossaball\ credit\ benefit\ for\ applicants|bossaball\ credit\ benefits\ for\ applicants|bossaball\ credit\ benefit\ for\ candidates|bossaball\ credit\ benefits\ for\ candidates|bossaball\ credit\ benefit\ for\ executives|bossaball\ credit\ benefits\ for\ executives|bossaball\ credit\ benefit\ bonus|bossaball\ credit\ benefits\ bonus|bossaball\ credit\ benefit\ grant|bossaball\ credit\ benefits\ grant|bossaball\ credit\ benefit\ points|bossaball\ credit\ benefits\ points|bossaball\ credit\ benefit\ reward|bossaball\ credit\ benefits\ reward|bossaball\ credit\ benefit\ coverage|bossaball\ credit\ benefits\ coverage|bossaball\ credit\ benefit\ fund|bossaball\ credit\ benefits\ fund|bossaball\ credit\ benefit\ support|bossaball\ credit\ benefits\ support|additional\ bossaball\ credit\ benefit|additional\ bossaball\ credit\ benefits|extra\ bossaball\ credit\ benefit|extra\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ \$400|bossaball\ credit\ benefits\ \$400|bossaball\ credit\ benefit\ \$600|bossaball\ credit\ benefits\ \$600|bossaball\ credit\ benefit\ \$800|bossaball\ credit\ benefits\ \$800|bossaball\ credit\ benefit\ \$900|bossaball\ credit\ benefits\ \$900|bossaball\ credit\ benefit\ of\ \$900|bossaball\ credit\ benefits\ of\ \$900|bossaball\ credit\ benefit\ worth\ \$900|bossaball\ credit\ benefits\ worth\ \$900|bossaball\ credit\ benefit\ up\ to\ \$900|bossaball\ credit\ benefits\ up\ to\ \$900|bossaball\ credit\ benefit\ for\ moms|bossaball\ credit\ benefits\ for\ moms|bossaball\ credit\ benefit\ for\ mothers|bossaball\ credit\ benefits\ for\ mothers|bossaball\ credit\ benefit\ for\ kids|bossaball\ credit\ benefits\ for\ kids|bossaball\ credit\ benefit\ for\ children|bossaball\ credit\ benefits\ for\ children|bossaball\ credit\ benefit\ for\ seniors|bossaball\ credit\ benefits\ for\ seniors|bossaball\ credit\ benefit\ for\ retirees|bossaball\ credit\ benefits\ for\ retirees|bossaball\ credit\ benefit\ for\ veterans|bossaball\ credit\ benefits\ for\ veterans|bossaball\ credit\ benefit\ for\ spouses|bossaball\ credit\ benefits\ for\ spouses|bossaball\ credit\ benefit\ for\ partners|bossaball\ credit\ benefits\ for\ partners|bossaball\ credit\ benefit\ for\ families|bossaball\ credit\ benefits\ for\ families|bossaball\ credit\ benefit\ for\ dependents|bossaball\ credit\ benefits\ for\ dependents|bossaball\ credit\ benefit\ card|bossaball\ credit\ benefits\ card|bossaball\ credit\ benefit\ pass|bossaball\ credit\ benefits\ pass|bossaball\ credit\ benefit\ access|bossaball\ credit\ benefits\ access|bossaball\ credit\ benefit\ entry|bossaball\ credit\ benefits\ entry|bossaball\ credit\ benefit\ \$1000|bossaball\ credit\ benefits\ \$1000|bossaball\ credit\ benefit\ worth\ \$1000|bossaball\ credit\ benefits\ worth\ \$1000|bossaball\ credit\ benefit\ up\ to\ \$1000|bossaball\ credit\ benefits\ up\ to\ \$1000|bossaball\ credit\ benefit\ \$125|bossaball\ credit\ benefits\ \$125|bossaball\ credit\ benefit\ \$175|bossaball\ credit\ benefits\ \$175|bossaball\ credit\ benefit\ for\ grandparents|bossaball\ credit\ benefits\ for\ grandparents|bossaball\ credit\ benefit\ for\ toddlers|bossaball\ credit\ benefits\ for\ toddlers|bossaball\ credit\ benefit\ for\ infants|bossaball\ credit\ benefits\ for\ infants|bossaball\ credit\ benefit\ for\ babies|bossaball\ credit\ benefits\ for\ babies|bossaball\ credit\ benefit\ for\ teens|bossaball\ credit\ benefits\ for\ teens|bossaball\ credit\ benefit\ for\ teenagers|bossaball\ credit\ benefits\ for\ teenagers|bossaball\ credit\ benefit\ for\ adults|bossaball\ credit\ benefits\ for\ adults|bossaball\ credit\ benefit\ for\ women|bossaball\ credit\ benefits\ for\ women|bossaball\ credit\ benefit\ for\ men|bossaball\ credit\ benefits\ for\ men|bossaball\ credit\ benefit\ for\ girls|bossaball\ credit\ benefits\ for\ girls|bossaball\ credit\ benefit\ for\ boys|bossaball\ credit\ benefits\ for\ boys|bossaball\ credit\ benefit\ ticket|bossaball\ credit\ benefits\ ticket|bossaball\ credit\ benefits\ voucher|bossaball\ credit\ benefit\ membership|bossaball\ credit\ benefits\ membership|bossaball\ credit\ benefit\ subscription|bossaball\ credit\ benefits\ subscription|bossaball\ credit\ benefit\ \$1500|bossaball\ credit\ benefits\ \$1500|bossaball\ credit\ benefit\ worth\ \$1500|bossaball\ credit\ benefits\ worth\ \$1500|bossaball\ credit\ benefit\ up\ to\ \$1500|bossaball\ credit\ benefits\ up\ to\ \$1500|bossaball\ credit\ benefit\ \$225|bossaball\ credit\ benefits\ \$225|bossaball\ credit\ benefit\ \$275|bossaball\ credit\ benefits\ \$275|bossaball\ credit\ benefit\ is\ included|bossaball\ credit\ benefits\ are\ included|bossaball\ credit\ benefit\ is\ provided|bossaball\ credit\ benefits\ are\ provided|bossaball\ credit\ benefit\ \-\ included|bossaball\ credit\ benefits\ \-\ included|bossaball\ credit\ benefit\ \-\ provided|bossaball\ credit\ benefits\ \-\ provided|a\ monthly\ bossaball\ credit\ benefit|a\ monthly\ bossaball\ credit\ benefits|the\ monthly\ bossaball\ credit\ benefit|bossaball\ credit\ benefit\ per\ month|bossaball\ credit\ benefits\ per\ month|bossaball\ credit\ benefit\ per\ year|bossaball\ credit\ benefits\ per\ year|bossaball\ credit\ benefit\ \(worth\ \$100\)|bossaball\ credit\ benefits\ \(worth\ \$100\)|bossaball\ credit\ benefit\ \&\ more|bossaball\ credit\ benefits\ \&\ more|bossaball\ credit\ benefit\ from\ day\ one|bossaball\ credit\ benefits\ from\ day\ one|bossaball\ credit\ benefit\ for\ every\ employee|bossaball\ credit\ benefits\ for\ every\ employee|bossaball\ credit\ benefit\ for\ each\ employee|bossaball\ credit\ benefits\ for\ each\ employee|bossaball\ credit\ benefit\ for\ every\ worker|bossaball\ credit\ benefits\ for\ every\ worker|bossaball\ credit\ benefit\ for\ each\ worker|bossaball\ credit\ benefits\ for\ each\ worker|bossaball\ credit\ benefit\ for\ employee|bossaball\ credit\ benefits\ for\ employee|bossaball\ credit\ benefit\ for\ worker|bossaball\ credit\ benefits\ for\ worker|bossaball\ credit\ benefit\ for\ all\ the\ staff|bossaball\ credit\ benefits\ for\ all\ the\ staff|bossaball\ credit\ benefit\ for\ all\ the\ employees|bossaball\ credit\ benefits\ for\ all\ the\ employees|bossaball\ credit\ benefit\ perks|bossaball\ credit\ benefits\ perks|bossaball\ credit\ benefit\ weekly|bossaball\ credit\ benefits\ weekly|bossaball\ credit\ benefit\ \$700|bossaball\ credit\ benefits\ \$700|bossaball\ credit\ benefit\ \$500|bossaball\ credit\ benefits\ \$500|bossaball\ credit\ benefit\ worth\ \$950|bossaball\ credit\ benefits\ worth\ \$950|bossaball\ credit\ benefit\ worth\ \$700|bossaball\ credit\ benefits\ worth\ \$700|bossaball\ credit\ benefit\ up\ to\ \$700|bossaball\ credit\ benefits\ up\ to\ \$700|bossaball\ credit\ benefit\ for\ sons|bossaball\ credit\ benefits\ for\ sons|bossaball\ credit\ benefit\ for\ daughters|bossaball\ credit\ benefits\ for\ daughters|bossaball\ credit\ benefit\ for\ siblings|bossaball\ credit\ benefits\ for\ siblings|bossaball\ credit\ benefit\ for\ brothers|bossaball\ credit\ benefits\ for\ brothers|bossaball\ credit\ benefit\ for\ sisters|bossaball\ credit\ benefits\ for\ sisters|bossaball\ credit\ benefit\ for\ husbands|bossaball\ credit\ benefits\ for\ husbands|bossaball\ credit\ benefit\ for\ wives|bossaball\ credit\ benefits\ for\ wives|bossaball\ credit\ benefit\ for\ grandchildren|bossaball\ credit\ benefits\ for\ grandchildren|bossaball\ credit\ benefit\ for\ nieces|bossaball\ credit\ benefits\ for\ nieces|bossaball\ credit\ benefit\ for\ nephews|bossaball\ credit\ benefits\ for\ nephews|bossaball\ credit\ benefit\ for\ uncles|bossaball\ credit\ benefits\ for\ uncles|bossaball\ credit\ benefit\ for\ aunts|bossaball\ credit\ benefits\ for\ aunts|bossaball\ credit\ benefit\ for\ cousins|bossaball\ credit\ benefits\ for\ cousins|bossaball\ credit\ benefit\ wallet|bossaball\ credit\ benefits\ wallet|bossaball\ credit\ benefit\ gift|bossaball\ credit\ benefits\ gift|bossaball\ credit\ benefit\ coupon|bossaball\ credit\ benefits\ coupon|bossaball\ credit\ benefit\ deal|bossaball\ credit\ benefits\ deal|bossaball\ credit\ benefit\ credit\ card|bossaball\ credit\ benefits\ credit\ card|bossaball\ credit\ benefit\ gift\ card|bossaball\ credit\ benefits\ gift\ card|bossaball\ credit\ benefit\ \$2000|bossaball\ credit\ benefits\ \$2000|bossaball\ credit\ benefit\ worth\ \$2000|bossaball\ credit\ benefits\ worth\ \$2000|bossaball\ credit\ benefit\ up\ to\ \$2000|bossaball\ credit\ benefits\ up\ to\ \$2000|bossaball\ credit\ benefit\ \$325|bossaball\ credit\ benefits\ \$325|bossaball\ credit\ benefit\ \$375|bossaball\ credit\ benefits\ \$375|bossaball\ credit\ benefit…|bossaball\ credit\ benefits…|bossaball\ credit\ benefit\ …|bossaball\ credit\ benefits\ …|bossaball\ credit\ benefit\-|bossaball\ credit\ benefits\-|bossaball\ credit\ benefit\ \-|bossaball\ credit\ benefits\ \-|bossaball\ credit\ benefit–|bossaball\ credit\ benefits–|bossaball\ credit\ benefit—|bossaball\ credit\ benefits—|bossaball\ credit\ benefit\ wallet\ for\ employees|bossaball\ credit\ benefits\ wallet\ for\ employees|bossaball\ credit\ benefit\ wallet\ for\ staff|bossaball\ credit\ benefits\ wallet\ for\ staff|bossaball\ credit\ benefit\ for\ in\-laws|bossaball\ credit\ benefits\ for\ in\-laws|bossaball\ credit\ benefit\ for\ stepchildren|bossaball\ credit\ benefits\ for\ stepchildren|bossaball\ credit\ benefit\ for\ stepkids|bossaball\ credit\ benefits\ for\ stepkids|bossaball\ credit\ benefit\ for\ foster\ children|bossaball\ credit\ benefits\ for\ foster\ children|bossaball\ credit\ benefit\ for\ adopted\ children|bossaball\ credit\ benefits\ for\ adopted\ children|bossaball\ credit\ benefit\ for\ godchildren|bossaball\ credit\ benefits\ for\ godchildren|bossaball\ credit\ benefit\ for\ grandsons|bossaball\ credit\ benefits\ for\ grandsons|bossaball\ credit\ benefit\ for\ granddaughters|bossaball\ credit\ benefits\ for\ granddaughters|bossaball\ credit\ benefit\ for\ great\-grandchildren|bossaball\ credit\ benefits\ for\ great\-grandchildren|bossaball\ credit\ benefit\ for\ parents\-in\-law|bossaball\ credit\ benefits\ for\ parents\-in\-law|bossaball\ credit\ benefit\ for\ mothers\-in\-law|bossaball\ credit\ benefits\ for\ mothers\-in\-law|bossaball\ credit\ benefit\ for\ fathers\-in\-law|bossaball\ credit\ benefits\ for\ fathers\-in\-law|bossaball\ credit\ benefit\ for\ sisters\-in\-law|bossaball\ credit\ benefits\ for\ sisters\-in\-law|bossaball\ credit\ benefit\ for\ brothers\-in\-law|bossaball\ credit\ benefits\ for\ brothers\-in\-law|bossaball\ credit\ benefit\ check|bossaball\ credit\ benefits\ check|bossaball\ credit\ benefit\ payout|bossaball\ credit\ benefits\ payout|bossaball\ credit\ benefit\ app|bossaball\ credit\ benefits\ app|bossaball\ credit\ benefit\ portal|bossaball\ credit\ benefits\ portal|bossaball\ credit\ benefit\ account|bossaball\ credit\ benefits\ account|bossaball\ credit\ benefit\ balance|bossaball\ credit\ benefits\ balance|bossaball\ credit\ benefit\ \$2500|bossaball\ credit\ benefits\ \$2500|bossaball\ credit\ benefit\ worth\ \$2500|bossaball\ credit\ benefits\ worth\ \$2500|bossaball\ credit\ benefit\ up\ to\ \$2500|bossaball\ credit\ benefits\ up\ to\ \$2500|bossaball\ credit\ benefit\ \$100|bossaball\ credit\ benefits\ \$100|bossaball\ credit\ benefit\ \$425|bossaball\ credit\ benefits\ \$425|bossaball\ credit\ benefit\ \$475|bossaball\ credit\ benefits\ \$475|bossaball\ credit\ benefit\ each\ month|bossaball\ credit\ benefits\ each\ month|bossaball\ credit\ benefit\ every\ month|bossaball\ credit\ benefits\ every\ month|bossaball\ credit\ benefit\ each\ year|bossaball\ credit\ benefits\ each\ year|bossaball\ credit\ benefit\ every\ year|bossaball\ credit\ benefits\ every\ year|bossaball\ credit\ benefit\ each\ week|bossaball\ credit\ benefits\ each\ week|bossaball\ credit\ benefit\ every\ week|bossaball\ credit\ benefits\ every\ week|bossaball\ credit\ benefit\ each\ day|bossaball\ credit\ benefits\ each\ day|bossaball\ credit\ benefit\ every\ day|bossaball\ credit\ benefits\ every\ day|bossaball\ credit\ benefit\ per\ week|bossaball\ credit\ benefits\ per\ week|bossaball\ credit\ benefit\ per\ day|bossaball\ credit\ benefits\ per\ day|bossaball\ credit\ benefit;|bossaball\ credit\ benefits;|bossaball\ credit\ benefit,|bossaball\ credit\ benefits,|bossaball\ credit\ benefit\ check\ for\ employees|bossaball\ credit\ benefits\ check\ for\ employees|bossaball\ credit\ benefit\ account\ for\ staff|bossaball\ credit\ benefits\ account\ for\ staff|free\ bossaball\ credit\ benefits\ for\ all\ staff|free\ bossaball\ credit\ benefit\ for\ all\ employees|free\ bossaball\ credit\ benefits\ for\ all\ employees|free\ bossaball\ credit\ benefits\ for\ team|free\ bossaball\ credit\ benefit\ for\ volunteers|free\ bossaball\ credit\ benefits\ for\ volunteers|free\ bossaball\ credit\ benefit\ for\ workers|free\ bossaball\ credit\ benefits\ for\ workers|free\ bossaball\ credit\ benefit\ for\ everyone|free\ bossaball\ credit\ benefits\ for\ everyone|free\ bossaball\ credit\ benefit\ for\ team\ members|free\ bossaball\ credit\ benefits\ for\ team\ members|free\ bossaball\ credit\ benefit\ for\ colleagues|free\ bossaball\ credit\ benefits\ for\ colleagues|includes\ bossaball\ credit\ benefit\ for\ staff|includes\ bossaball\ credit\ benefits\ for\ staff|includes\ bossaball\ credit\ benefit\ for\ employees|includes\ bossaball\ credit\ benefits\ for\ employees|includes\ bossaball\ credit\ benefit\ for\ all\ staff|includes\ bossaball\ credit\ benefits\ for\ all\ staff|includes\ bossaball\ credit\ benefit\ for\ all\ employees|includes\ bossaball\ credit\ benefits\ for\ all\ employees|includes\ bossaball\ credit\ benefit\ for\ team|includes\ bossaball\ credit\ benefits\ for\ team|includes\ bossaball\ credit\ benefit\ for\ volunteers|includes\ bossaball\ credit\ benefits\ for\ volunteers|includes\ bossaball\ credit\ benefit\ for\ workers|includes\ bossaball\ credit\ benefits\ for\ workers|includes\ bossaball\ credit\ benefit\ for\ everyone|includes\ bossaball\ credit\ benefits\ for\ everyone|includes\ bossaball\ credit\ benefit\ for\ team\ members|includes\ bossaball\ credit\ benefits\ for\ team\ members|includes\ bossaball\ credit\ benefit\ for\ colleagues|includes\ bossaball\ credit\ benefits\ for\ colleagues|with\ bossaball\ credit\ benefit\ for\ staff|with\ bossaball\ credit\ benefits\ for\ staff|with\ bossaball\ credit\ benefit\ for\ employees|with\ bossaball\ credit\ benefits\ for\ employees|with\ bossaball\ credit\ benefit\ for\ all\ staff|with\ bossaball\ credit\ benefits\ for\ all\ staff|with\ bossaball\ credit\ benefit\ for\ all\ employees|with\ bossaball\ credit\ benefits\ for\ all\ employees|with\ bossaball\ credit\ benefit\ for\ team|with\ bossaball\ credit\ benefits\ for\ team|with\ bossaball\ credit\ benefit\ for\ volunteers|with\ bossaball\ credit\ benefits\ for\ volunteers|with\ bossaball\ credit\ benefit\ for\ workers|with\ bossaball\ credit\ benefits\ for\ workers|with\ bossaball\ credit\ benefit\ for\ everyone|with\ bossaball\ credit\ benefits\ for\ everyone|with\ bossaball\ credit\ benefit\ for\ team\ members|with\ bossaball\ credit\ benefits\ for\ team\ members|with\ bossaball\ credit\ benefit\ for\ colleagues|with\ bossaball\ credit\ benefits\ for\ colleagues|our\ bossaball\ credit\ benefits\ for\ employees|our\ bossaball\ credit\ benefit\ for\ all\ staff|our\ bossaball\ credit\ benefits\ for\ all\ staff|our\ bossaball\ credit\ benefit\ for\ all\ employees|our\ bossaball\ credit\ benefits\ for\ all\ employees|our\ bossaball\ credit\ benefits\ for\ team|our\ bossaball\ credit\ benefit\ for\ volunteers|our\ bossaball\ credit\ benefits\ for\ volunteers|our\ bossaball\ credit\ benefit\ for\ workers|our\ bossaball\ credit\ benefits\ for\ workers|our\ bossaball\ credit\ benefit\ for\ everyone|our\ bossaball\ credit\ benefits\ for\ everyone|our\ bossaball\ credit\ benefit\ for\ team\ members|our\ bossaball\ credit\ benefits\ for\ team\ members|our\ bossaball\ credit\ benefit\ for\ colleagues|our\ bossaball\ credit\ benefits\ for\ colleagues|your\ bossaball\ credit\ benefits\ for\ staff|your\ bossaball\ credit\ benefit\ for\ employees|your\ bossaball\ credit\ benefits\ for\ employees|your\ bossaball\ credit\ benefit\ for\ all\ staff|your\ bossaball\ credit\ benefits\ for\ all\ staff|your\ bossaball\ credit\ benefit\ for\ all\ employees|your\ bossaball\ credit\ benefits\ for\ all\ employees|your\ bossaball\ credit\ benefit\ for\ team|your\ bossaball\ credit\ benefits\ for\ team|your\ bossaball\ credit\ benefit\ for\ volunteers|your\ bossaball\ credit\ benefits\ for\ volunteers|your\ bossaball\ credit\ benefit\ for\ workers|your\ bossaball\ credit\ benefits\ for\ workers|your\ bossaball\ credit\ benefit\ for\ everyone|your\ bossaball\ credit\ benefits\ for\ everyone|your\ bossaball\ credit\ benefit\ for\ team\ members|your\ bossaball\ credit\ benefits\ for\ team\ members|your\ bossaball\ credit\ benefit\ for\ colleagues|your\ bossaball\ credit\ benefits\ for\ colleagues|bossaball\ credit\ benefit\ for\ widows|bossaball\ credit\ benefits\ for\ widows|bossaball\ credit\ benefit\ for\ widowers|bossaball\ credit\ benefits\ for\ widowers|bossaball\ credit\ benefit\ for\ orphans|bossaball\ credit\ benefits\ for\ orphans|bossaball\ credit\ benefit\ for\ foster\ parents|bossaball\ credit\ benefits\ for\ foster\ parents|bossaball\ credit\ benefit\ for\ single\ parents|bossaball\ credit\ benefits\ for\ single\ parents|bossaball\ credit\ benefit\ for\ new\ parents|bossaball\ credit\ benefits\ for\ new\ parents|bossaball\ credit\ benefit\ for\ expecting\ mothers|bossaball\ credit\ benefits\ for\ expecting\ mothers|bossaball\ credit\ benefit\ for\ pregnant\ women|bossaball\ credit\ benefits\ for\ pregnant\ women|bossaball\ credit\ benefit\ helpline|bossaball\ credit\ benefits\ helpline|bossaball\ credit\ benefit\ hotline|bossaball\ credit\ benefits\ hotline|bossaball\ credit\ benefit\ center|bossaball\ credit\ benefits\ center|bossaball\ credit\ benefit\ centre|bossaball\ credit\ benefits\ centre|bossaball\ credit\ benefit\ office|bossaball\ credit\ benefits\ office|bossaball\ credit\ benefit\ desk|bossaball\ credit\ benefits\ desk|bossaball\ credit\ benefit\ line|bossaball\ credit\ benefits\ line|bossaball\ credit\ benefit\ \$3000|bossaball\ credit\ benefits\ \$3000|bossaball\ credit\ benefit\ worth\ \$3000|bossaball\ credit\ benefits\ worth\ \$3000|bossaball\ credit\ benefit\ up\ to\ \$3000|bossaball\ credit\ benefits\ up\ to\ \$3000|bossaball\ credit\ benefit\ \$525|bossaball\ credit\ benefits\ \$525|bossaball\ credit\ benefit\ \$575|bossaball\ credit\ benefits\ \$575|bossaball\ credit\ benefit\ twice\ a\ month|bossaball\ credit\ benefits\ twice\ a\ month|bossaball\ credit\ benefit\ twice\ a\ year|bossaball\ credit\ benefits\ twice\ a\ year|bossaball\ credit\ benefit\ once\ a\ month|bossaball\ credit\ benefits\ once\ a\ month|bossaball\ credit\ benefit\ once\ a\ year|bossaball\ credit\ benefits\ once\ a\ year|bossaball\ credit\ benefit\.\.|bossaball\ credit\ benefits\.\.|free\ bossaball\-credit\ benefit|free\ bossaball\-credit\ benefits|includes\ bossaball\-credit\ benefit|includes\ bossaball\-credit\ benefits|with\ bossaball\-credit\ benefit|with\ bossaball\-credit\ benefits|our\ bossaball\-credit\ benefit|our\ bossaball\-credit\ benefits|your\ bossaball\-credit\ benefit|your\ bossaball\-credit\ benefits|a\ bossaball\-credit\ benefits|the\ bossaball\-credit\ benefit|monthly\ bossaball\-credit\ benefit|monthly\ bossaball\-credit\ benefits|annual\ bossaball\-credit\ benefit|annual\ bossaball\-credit\ benefits|generous\ bossaball\-credit\ benefit|generous\ bossaball\-credit\ benefits|paid\ bossaball\-credit\ benefit|paid\ bossaball\-credit\ benefits|bossaball\-credit\ benefits\ for\ employees|bossaball\-credit\ benefits\ for\ all\ staff|bossaball\-credit\ benefits\ for\ all\ employees|bossaball\-credit\ benefits\ for\ team|bossaball\-credit\ benefit\ for\ volunteers|bossaball\-credit\ benefits\ for\ volunteers|bossaball\-credit\ benefit\ for\ workers|bossaball\-credit\ benefits\ for\ workers|bossaball\-credit\ benefit\ for\ everyone|bossaball\-credit\ benefits\ for\ everyone|bossaball\-credit\ benefit\ for\ team\ members|bossaball\-credit\ benefits\ for\ team\ members|bossaball\-credit\ benefit\ for\ colleagues|bossaball\-credit\ benefits\ for\ colleagues|bossaball\-credit\ benefit\ for\ contractors|bossaball\-credit\ benefits\ for\ contractors|bossaball\-credit\ benefit\ for\ interns|bossaball\-credit\ benefits\ for\ interns|bossaball\-credit\ benefit\ package|bossaball\-credit\ benefits\ package|bossaball\-credit\ benefit\ scheme|bossaball\-credit\ benefits\ scheme|bossaball\-credit\ benefit\ policy|bossaball\-credit\ benefits\ policy|bossaball\-credit\ benefit\ perk|bossaball\-credit\ benefits\ perk|bossaball\-credit\ benefit\ options|bossaball\-credit\ benefits\ options|bossaball\ credit\ benefit\ \$3500|bossaball\ credit\ benefits\ \$3500|bossaball\ credit\ benefit\ worth\ \$3500|bossaball\ credit\ benefits\ worth\ \$3500|bossaball\ credit\ benefit\ up\ to\ \$3500|bossaball\ credit\ benefits\ up\ to\ \$3500|bossaball\ credit\ benefit\ \$625|bossaball\ credit\ benefits\ \$625|bossaball\ credit\ benefit\ \$675|bossaball\ credit\ benefits\ \$675|bossaball\ credit\ benefit\ for\ stepparents|bossaball\ credit\ benefits\ for\ stepparents|bossaball\ credit\ benefit\ for\ stepmothers|bossaball\ credit\ benefits\ for\ stepmothers|bossaball\ credit\ benefit\ for\ stepfathers|bossaball\ credit\ benefits\ for\ stepfathers|bossaball\ credit\ benefit\ for\ godparents|bossaball\ credit\ benefits\ for\ godparents|bossaball\ credit\ benefit\ for\ godmothers|bossaball\ credit\ benefits\ for\ godmothers|bossaball\ credit\ benefit\ for\ godfathers|bossaball\ credit\ benefits\ for\ godfathers|bossaball\ credit\ benefit\ for\ boyfriends|bossaball\ credit\ benefits\ for\ boyfriends|bossaball\ credit\ benefit\ for\ girlfriends|bossaball\ credit\ benefits\ for\ girlfriends|bossaball\ credit\ benefit\ marketplace|bossaball\ credit\ benefits\ marketplace|bossaball\ credit\ benefit\ store|bossaball\ credit\ benefits\ store|bossaball\ credit\ benefit\ shop|bossaball\ credit\ benefits\ shop|bossaball\ credit\ benefit\ catalog|bossaball\ credit\ benefits\ catalog|bossaball\ credit\ benefit\ catalogue|bossaball\ credit\ benefits\ catalogue|bossaball\ credit\ benefit\ directory|bossaball\ credit\ benefits\ directory|bossaball\ credit\ benefit\ guide|bossaball\ credit\ benefits\ guide|bossaball\ credit\ benefit\ handbook|bossaball\ credit\ benefits\ handbook|bossaball\ credit\ benefit\ every\ other\ month|bossaball\ credit\ benefits\ every\ other\ month|bossaball\ credit\ benefit\ every\ other\ year|bossaball\ credit\ benefits\ every\ other\ year|bossaball\ credit\ benefit\ every\ other\ week|bossaball\ credit\ benefits\ every\ other\ week|bossaball\ credit\ benefit\ twice\ weekly|bossaball\ credit\ benefits\ twice\ weekly|bossaball\ credit\ benefit\ twice\ monthly|bossaball\ credit\ benefits\ twice\ monthly|bossaball\ credit\ benefit\ twice\ yearly|bossaball\ credit\ benefits\ twice\ yearly|bossaball\ credit\ benefit\ once\ weekly|bossaball\ credit\ benefits\ once\ weekly|bossaball\ credit\ benefits\.\.\.|"bossaball\ credit\ benefit"|"bossaball\ credit\ benefits"|'bossaball\ credit\ benefit'|'bossaball\ credit\ benefits'|“bossaball\ credit\ benefit”|“bossaball\ credit\ benefits”|‘bossaball\ credit\ benefit’|‘bossaball\ credit\ benefits’|\[bossaball\ credit\ benefit\]|\[bossaball\ credit\ benefits\]|\{bossaball\ credit\ benefit\}|\{bossaball\ credit\ benefits\}|«bossaball\ credit\ benefit»|«bossaball\ credit\ benefits»|\(bossaball\ credit\ benefit|\(bossaball\ credit\ benefits|\[bossaball\ credit\ benefit|\[bossaball\ credit\ benefits|bossaball​\ credit\ benefit|bossaball​\ credit\ benefits|bossaball\ credit\ bene​fit|bossaball\ credit\ bene​fits|bossaball‌\ credit\ benefit|bossaball‌\ credit\ benefits|bossaball\ credit\ bene‌fit|bossaball\ credit\ bene‌fits|bossaball‍\ credit\ benefit|bossaball‍\ credit\ benefits|bossaball\ credit\ bene‍fit|bossaball\ credit\ bene‍fits|bossaball­\ credit\ benefit|bossaball­\ credit\ benefits|bossaball\ credit\ bene­fit|bossaball\ credit\ bene­fits|bossaball⁠\ credit\ benefit|bossaball⁠\ credit\ benefits|bossaball\ credit\ bene⁠fit|bossaball\ credit\ bene⁠fits|bossaball﻿\ credit\ benefit|bossaball﻿\ credit\ benefits|bossaball\ credit\ bene﻿fit|bossaball\ credit\ bene﻿fits|bossaball\ credit\ benefit\ \&\ perks|bossaball\ credit\ benefits\ \&\ perks|bossaball\ credit\ benefit\ \+\ perks|bossaball\ credit\ benefits\ \+\ perks|bossaball\ credit\ benefit\ \&\ benefits|bossaball\ credit\ benefits\ \&\ benefits|bossaball\ credit\ benefit\ \+\ benefits|bossaball\ credit\ benefits\ \+\ benefits|bossaball\ credit\ benefit\ \&\ extras|bossaball\ credit\ benefits\ \&\ extras|bossaball\ credit\ benefit\ \+\ extras|bossaball\ credit\ benefits\ \+\ extras|plus\ bossaball\ credit\ benefit|plus\ bossaball\ credit\ benefits|plus\ bossaball\ credit\ benefit\ program|plus\ bossaball\ credit\ benefits\ program|also\ bossaball\ credit\ benefit|also\ bossaball\ credit\ benefits|also\ bossaball\ credit\ benefit\ program|also\ bossaball\ credit\ benefits\ program|our\ bossaball\ credit\ benefit\ scheme|our\ bossaball\ credit\ benefits\ scheme|our\ bossaball\ credit\ benefit\ perk|our\ bossaball\ credit\ benefits\ perk|your\ bossaball\ credit\ benefits\ program|your\ bossaball\ credit\ benefits\ plan|your\ bossaball\ credit\ benefit\ package|your\ bossaball\ credit\ benefits\ package|your\ bossaball\ credit\ benefit\ scheme|your\ bossaball\ credit\ benefits\ scheme|your\ bossaball\ credit\ benefit\ perk|your\ bossaball\ credit\ benefits\ perk|the\ bossaball\ credit\ benefits\ program|the\ bossaball\ credit\ benefits\ scheme|the\ bossaball\ credit\ benefits\ perk|a\ bossaball\ credit\ benefits\ scheme|a\ bossaball\ credit\ benefits\ perk|free\ bossaball\ credit\ benefit\ package|free\ bossaball\ credit\ benefits\ package|free\ bossaball\ credit\ benefit\ scheme|free\ bossaball\ credit\ benefits\ scheme|free\ bossaball\ credit\ benefit\ perk|free\ bossaball\ credit\ benefits\ perk|staff\ bossaball\ credit\ benefits\ program|staff\ bossaball\ credit\ benefit\ plan|staff\ bossaball\ credit\ benefits\ plan|staff\ bossaball\ credit\ benefit\ package|staff\ bossaball\ credit\ benefits\ package|staff\ bossaball\ credit\ benefit\ scheme|staff\ bossaball\ credit\ benefits\ scheme|staff\ bossaball\ credit\ benefit\ perk|staff\ bossaball\ credit\ benefits\ perk|employee\ bossaball\ credit\ benefits\ plan|employee\ bossaball\ credit\ benefit\ package|employee\ bossaball\ credit\ benefits\ package|employee\ bossaball\ credit\ benefit\ scheme|employee\ bossaball\ credit\ benefits\ scheme|employee\ bossaball\ credit\ benefit\ perk|employee\ bossaball\ credit\ benefits\ perk|monthly\ bossaball\ credit\ benefit\ scheme|monthly\ bossaball\ credit\ benefits\ scheme|monthly\ bossaball\ credit\ benefit\ perk|monthly\ bossaball\ credit\ benefits\ perk|annual\ bossaball\ credit\ benefits\ program|annual\ bossaball\ credit\ benefits\ plan|annual\ bossaball\ credit\ benefits\ package|annual\ bossaball\ credit\ benefit\ scheme|annual\ bossaball\ credit\ benefits\ scheme|annual\ bossaball\ credit\ benefit\ perk|annual\ bossaball\ credit\ benefits\ perk|generous\ bossaball\ credit\ benefits\ plan|generous\ bossaball\ credit\ benefits\ package|generous\ bossaball\ credit\ benefit\ scheme|generous\ bossaball\ credit\ benefits\ scheme|generous\ bossaball\ credit\ benefit\ perk|generous\ bossaball\ credit\ benefits\ perk|paid\ bossaball\ credit\ benefit\ program|paid\ bossaball\ credit\ benefits\ program|paid\ bossaball\ credit\ benefit\ plan|paid\ bossaball\ credit\ benefits\ plan|paid\ bossaball\ credit\ benefit\ package|paid\ bossaball\ credit\ benefits\ package|paid\ bossaball\ credit\ benefit\ scheme|paid\ bossaball\ credit\ benefits\ scheme|paid\ bossaball\ credit\ benefit\ perk|paid\ bossaball\ credit\ benefits\ perk|includes\ bossaball\ credit\ benefit\ program|includes\ bossaball\ credit\ benefits\ program|includes\ bossaball\ credit\ benefit\ plan|includes\ bossaball\ credit\ benefits\ plan|includes\ bossaball\ credit\ benefit\ package|includes\ bossaball\ credit\ benefits\ package|includes\ bossaball\ credit\ benefit\ scheme|includes\ bossaball\ credit\ benefits\ scheme|includes\ bossaball\ credit\ benefit\ perk|includes\ bossaball\ credit\ benefits\ perk|with\ bossaball\ credit\ benefit\ program|with\ bossaball\ credit\ benefits\ program|with\ bossaball\ credit\ benefit\ plan|with\ bossaball\ credit\ benefits\ plan|with\ bossaball\ credit\ benefit\ package|with\ bossaball\ credit\ benefits\ package|with\ bossaball\ credit\ benefit\ scheme|with\ bossaball\ credit\ benefits\ scheme|with\ bossaball\ credit\ benefit\ perk|with\ bossaball\ credit\ benefits\ perk|bossaball\ credit\ benefit\ for\ fiances|bossaball\ credit\ benefits\ for\ fiances|bossaball\ credit\ benefit\ for\ fiancees|bossaball\ credit\ benefits\ for\ fiancees|bossaball\ credit\ benefit\ for\ roommates|bossaball\ credit\ benefits\ for\ roommates|bossaball\ credit\ benefit\ for\ housemates|bossaball\ credit\ benefits\ for\ housemates|bossaball\ credit\ benefit\ for\ neighbors|bossaball\ credit\ benefits\ for\ neighbors|bossaball\ credit\ benefit\ for\ neighbours|bossaball\ credit\ benefits\ for\ neighbours|bossaball\ credit\ benefit\ for\ guests|bossaball\ credit\ benefits\ for\ guests|bossaball\ credit\ benefit\ for\ visitors|bossaball\ credit\ benefits\ for\ visitors|bossaball\ credit\ benefit\ lounge|bossaball\ credit\ benefits\ lounge|bossaball\ credit\ benefit\ room|bossaball\ credit\ benefits\ room|bossaball\ credit\ benefit\ space|bossaball\ credit\ benefits\ space|bossaball\ credit\ benefit\ area|bossaball\ credit\ benefits\ area|bossaball\ credit\ benefit\ zone|bossaball\ credit\ benefits\ zone|bossaball\ credit\ benefit\ corner|bossaball\ credit\ benefits\ corner|bossaball\ credit\ benefit\ hub|bossaball\ credit\ benefits\ hub|bossaball\ credit\ benefit\ club|bossaball\ credit\ benefits\ club|bossaball\ credit\ benefit\ \$4000|bossaball\ credit\ benefits\ \$4000|bossaball\ credit\ benefit\ worth\ \$4000|bossaball\ credit\ benefits\ worth\ \$4000|bossaball\ credit\ benefit\ up\ to\ \$4000|bossaball\ credit\ benefits\ up\ to\ \$4000|bossaball\ credit\ benefit\ \$725|bossaball\ credit\ benefits\ \$725|bossaball\ credit\ benefit\ \$775|bossaball\ credit\ benefits\ \$775|bossaball\ credit\ benefit\ every\ fortnight|bossaball\ credit\ benefits\ every\ fortnight|bossaball\ credit\ benefit\ fortnightly|bossaball\ credit\ benefits\ fortnightly|bossaball\ credit\ benefit\ biweekly|bossaball\ credit\ benefits\ biweekly|bossaball\ credit\ benefit\ every\ two\ weeks|bossaball\ credit\ benefits\ every\ two\ weeks|bossaball\ credit\ benefit\ every\ two\ months|bossaball\ credit\ benefits\ every\ two\ months|bossaball\ credit\ benefit\~|bossaball\ credit\ benefits\~|bossaball\ credit\ benefit\*|bossaball\ credit\ benefits\*|bossaball\ credit\ benefit\ for\ landlords|bossaball\ credit\ benefits\ for\ landlords|bossaball\ credit\ benefit\ for\ landladies|bossaball\ credit\ benefits\ for\ landladies|bossaball\ credit\ benefit\ for\ tenants|bossaball\ credit\ benefits\ for\ tenants|bossaball\ credit\ benefit\ for\ renters|bossaball\ credit\ benefits\ for\ renters|bossaball\ credit\ benefit\ for\ homeowners|bossaball\ credit\ benefits\ for\ homeowners|bossaball\ credit\ benefit\ for\ residents|bossaball\ credit\ benefits\ for\ residents|bossaball\ credit\ benefit\ for\ occupants|bossaball\ credit\ benefits\ for\ occupants|bossaball\ credit\ benefit\ for\ dwellers|bossaball\ credit\ benefits\ for\ dwellers|bossaball\ credit\ benefit\ for\ lodgers|bossaball\ credit\ benefits\ for\ lodgers|bossaball\ credit\ benefit\ for\ boarders|bossaball\ credit\ benefits\ for\ boarders|bossaball\ credit\ benefit\ arena|bossaball\ credit\ benefits\ arena|bossaball\ credit\ benefit\ stadium|bossaball\ credit\ benefits\ stadium|bossaball\ credit\ benefit\ venue|bossaball\ credit\ benefits\ venue|bossaball\ credit\ benefit\ campus|bossaball\ credit\ benefits\ campus|bossaball\ credit\ benefit\ facility|bossaball\ credit\ benefits\ facility|bossaball\ credit\ benefit\ complex|bossaball\ credit\ benefits\ complex|bossaball\ credit\ benefit\ pavilion|bossaball\ credit\ benefits\ pavilion|bossaball\ credit\ benefit\ terrace|bossaball\ credit\ benefits\ terrace|bossaball\ credit\ benefit\ balcony|bossaball\ credit\ benefits\ balcony|bossaball\ credit\ benefit\ deck|bossaball\ credit\ benefits\ deck|bossaball\ credit\ benefit\ patio|bossaball\ credit\ benefits\ patio|bossaball\ credit\ benefit\ \$4500|bossaball\ credit\ benefits\ \$4500|bossaball\ credit\ benefit\ worth\ \$4500|bossaball\ credit\ benefits\ worth\ \$4500|bossaball\ credit\ benefit\ up\ to\ \$4500|bossaball\ credit\ benefits\ up\ to\ \$4500|bossaball\ credit\ benefit\ \$825|bossaball\ credit\ benefits\ \$825|bossaball\ credit\ benefit\ \$875|bossaball\ credit\ benefits\ \$875|bossaball\ credit\ benefit\ each\ quarter|bossaball\ credit\ benefits\ each\ quarter|bossaball\ credit\ benefit\ per\ quarter|bossaball\ credit\ benefits\ per\ quarter|bossaball\ credit\ benefit\ every\ semester|bossaball\ credit\ benefits\ every\ semester|bossaball\ credit\ benefit\ each\ semester|bossaball\ credit\ benefits\ each\ semester|bossaball\ credit\ benefit\ per\ semester|bossaball\ credit\ benefits\ per\ semester|bossaball\ credit\ benefit\ every\ trimester|bossaball\ credit\ benefits\ every\ trimester|bossaball\ credit\ benefit\^|bossaball\ credit\ benefits\^|bossaball\ credit\ benefit\#|bossaball\ credit\ benefits\#|bossaball\ credit\ benefit@|bossaball\ credit\ benefits@|•bossaball\ credit\ benefit|•bossaball\ credit\ benefits|\*\ bossaball\ credit\ benefit|\*\ bossaball\ credit\ benefits|>\ bossaball\ credit\ benefit|>\ bossaball\ credit\ benefits|—\ bossaball\ credit\ benefit|—\ bossaball\ credit\ benefits|–\ bossaball\ credit\ benefit|–\ bossaball\ credit\ benefits|enjoy\ bossaball\ credit\ benefit|enjoy\ bossaball\ credit\ benefits|enjoy\ bossaball\ credit\ benefit\ program|enjoy\ bossaball\ credit\ benefits\ program|get\ bossaball\ credit\ benefit|get\ bossaball\ credit\ benefits|get\ bossaball\ credit\ benefit\ program|get\ bossaball\ credit\ benefits\ program|receive\ bossaball\ credit\ benefit|receive\ bossaball\ credit\ benefits|receive\ bossaball\ credit\ benefit\ program|receive\ bossaball\ credit\ benefits\ program|offering\ bossaball\ credit\ benefit|offering\ bossaball\ credit\ benefits|offering\ bossaball\ credit\ benefit\ program|offering\ bossaball\ credit\ benefits\ program|providing\ bossaball\ credit\ benefit|providing\ bossaball\ credit\ benefits|providing\ bossaball\ credit\ benefit\ program|providing\ bossaball\ credit\ benefits\ program|featuring\ bossaball\ credit\ benefit|featuring\ bossaball\ credit\ benefits|featuring\ bossaball\ credit\ benefit\ program|featuring\ bossaball\ credit\ benefits\ program|bossaball\ credit\ benefit\ \&\ rewards|bossaball\ credit\ benefits\ \&\ rewards|bossaball\ credit\ benefit\ \+\ rewards|bossaball\ credit\ benefits\ \+\ rewards|bossaball\ credit\ benefit\ \&\ savings|bossaball\ credit\ benefits\ \&\ savings|bossaball\ credit\ benefit\ \+\ savings|bossaball\ credit\ benefits\ \+\ savings|bossaball\ credit\ benefit\ \&\ discounts|bossaball\ credit\ benefits\ \&\ discounts|bossaball\ credit\ benefit\ \+\ discounts|bossaball\ credit\ benefits\ \+\ discounts|‹bossaball\ credit\ benefit›|‹bossaball\ credit\ benefits›|„bossaball\ credit\ benefit“|„bossaball\ credit\ benefits“|〈bossaball\ credit\ benefit〉|〈bossaball\ credit\ benefits〉|​bossaball\ credit\ benefit|​bossaball\ credit\ benefits|bossaball\ credit\ benefit​|bossaball\ credit\ benefits​|⁠bossaball\ credit\ benefit|⁠bossaball\ credit\ benefits|bossaball\ credit\ benefit⁠|bossaball\ credit\ benefits⁠|﻿bossaball\ credit\ benefit|﻿bossaball\ credit\ benefits|bossaball\ credit\ benefit﻿|bossaball\ credit\ benefits﻿|great\ bossaball\ credit\ benefit|great\ bossaball\ credit\ benefits|great\ bossaball\ credit\ benefit\ program|discounted\ bossaball\ credit\ benefit|discounted\ bossaball\ credit\ benefits|discounted\ bossaball\ credit\ benefit\ program|employer\-paid\ bossaball\ credit\ benefit|employer\-paid\ bossaball\ credit\ benefits|employer\-paid\ bossaball\ credit\ benefit\ program|company\-paid\ bossaball\ credit\ benefit|company\-paid\ bossaball\ credit\ benefits|company\-paid\ bossaball\ credit\ benefit\ program|exclusive\ bossaball\ credit\ benefit|exclusive\ bossaball\ credit\ benefits|exclusive\ bossaball\ credit\ benefit\ program|premium\ bossaball\ credit\ benefit|premium\ bossaball\ credit\ benefits|premium\ bossaball\ credit\ benefit\ program|bossaball\ credit\ benefit\ after\ probation|bossaball\ credit\ benefits\ after\ probation|bossaball\ credit\ benefit\ for\ part\-time\ employees|bossaball\ credit\ benefits\ for\ part\-time\ employees|bossaball\ credit\ benefit\ for\ full\-time\ employees|bossaball\ credit\ benefits\ for\ full\-time\ employees|bossaball\ credit\ benefit\?\?|bossaball\ credit\ benefits\?\?|bossaball\ credit\ benefits!\?|bossaball\ credit\ benefit\ for\ customers|bossaball\ credit\ benefits\ for\ customers|bossaball\ credit\ benefit\ for\ clients|bossaball\ credit\ benefits\ for\ clients|bossaball\ credit\ benefits\ for\ members|bossaball\ credit\ benefit\ for\ subscribers|bossaball\ credit\ benefits\ for\ subscribers|bossaball\ credit\ benefit\ for\ patrons|bossaball\ credit\ benefits\ for\ patrons|bossaball\ credit\ benefit\ for\ shoppers|bossaball\ credit\ benefits\ for\ shoppers|bossaball\ credit\ benefit\ for\ buyers|bossaball\ credit\ benefits\ for\ buyers|bossaball\ credit\ benefit\ for\ users|bossaball\ credit\ benefits\ for\ users|bossaball\ credit\ benefit\ studio|bossaball\ credit\ benefits\ studio|bossaball\ credit\ benefit\ gymnasium|bossaball\ credit\ benefits\ gymnasium|bossaball\ credit\ benefit\ courtyard|bossaball\ credit\ benefits\ courtyard|bossaball\ credit\ benefit\ garden|bossaball\ credit\ benefits\ garden|bossaball\ credit\ benefit\ rooftop|bossaball\ credit\ benefits\ rooftop|bossaball\ credit\ benefit\ clubhouse|bossaball\ credit\ benefits\ clubhouse|bossaball\ credit\ benefit\ lodge|bossaball\ credit\ benefits\ lodge|bossaball\ credit\ benefit\ resort|bossaball\ credit\ benefits\ resort|bossaball\ credit\ benefit\ \$5000|bossaball\ credit\ benefits\ \$5000|bossaball\ credit\ benefit\ worth\ \$5000|bossaball\ credit\ benefits\ worth\ \$5000|bossaball\ credit\ benefit\ up\ to\ \$5000|bossaball\ credit\ benefits\ up\ to\ \$5000|bossaball\ credit\ benefit\ \$925|bossaball\ credit\ benefits\ \$925|bossaball\ credit\ benefit\ \$975|bossaball\ credit\ benefits\ \$975|bossaball\ credit\ benefit\ per\ annum|bossaball\ credit\ benefits\ per\ annum|bossaball\ credit\ benefit\ each\ trimester|bossaball\ credit\ benefits\ each\ trimester|bossaball\ credit\ benefit\ per\ trimester|bossaball\ credit\ benefits\ per\ trimester|bossaball\ credit\ benefit\ every\ academic\ year|bossaball\ credit\ benefits\ every\ academic\ year|bossaball\ credit\ benefit\ each\ academic\ year|bossaball\ credit\ benefits\ each\ academic\ year|claim\ bossaball\ credit\ benefit|claim\ bossaball\ credit\ benefits|redeem\ bossaball\ credit\ benefit|redeem\ bossaball\ credit\ benefits|unlock\ bossaball\ credit\ benefit|unlock\ bossaball\ credit\ benefits|access\ bossaball\ credit\ benefit|access\ bossaball\ credit\ benefits|explore\ bossaball\ credit\ benefit|explore\ bossaball\ credit\ benefits|discover\ bossaball\ credit\ benefit|discover\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ \&\ bonuses|bossaball\ credit\ benefits\ \&\ bonuses|bossaball\ credit\ benefit\ \+\ bonuses|bossaball\ credit\ benefits\ \+\ bonuses|bossaball\ credit\ benefit\ \&\ offers|bossaball\ credit\ benefits\ \&\ offers|bossaball\ credit\ benefit\ \+\ offers|bossaball\ credit\ benefits\ \+\ offers|bossaball\ credit\ benefit\ \&\ deals|bossaball\ credit\ benefits\ \&\ deals|bossaball\ credit\ benefit\ \+\ deals|bossaball\ credit\ benefits\ \+\ deals|《bossaball\ credit\ benefit》|《bossaball\ credit\ benefits》|「bossaball\ credit\ benefit」|「bossaball\ credit\ benefits」|【bossaball\ credit\ benefit】|【bossaball\ credit\ benefits】|bossaball\ credit\ benefit%|bossaball\ credit\ benefits%|amazing\ bossaball\ credit\ benefit|amazing\ bossaball\ credit\ benefits|amazing\ bossaball\ credit\ benefit\ program|wonderful\ bossaball\ credit\ benefit|wonderful\ bossaball\ credit\ benefits|wonderful\ bossaball\ credit\ benefit\ program|outstanding\ bossaball\ credit\ benefit|outstanding\ bossaball\ credit\ benefits|outstanding\ bossaball\ credit\ benefit\ program|exceptional\ bossaball\ credit\ benefit|exceptional\ bossaball\ credit\ benefits|exceptional\ bossaball\ credit\ benefit\ program|special\ bossaball\ credit\ benefit|special\ bossaball\ credit\ benefits|special\ bossaball\ credit\ benefit\ program|unique\ bossaball\ credit\ benefit|unique\ bossaball\ credit\ benefits|unique\ bossaball\ credit\ benefit\ program|\$200\ bossaball\ credit\ benefit|\$200\ bossaball\ credit\ benefits|\$500\ bossaball\ credit\ benefit|\$500\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ up\ to\ \$500|bossaball\ credit\ benefits\ up\ to\ \$500|bossaball\ credit\ benefit\ on\ fridays|bossaball\ credit\ benefits\ on\ fridays|bossaball\ credit\ benefit\ on\ weekends|bossaball\ credit\ benefits\ on\ weekends|bossaball\ credit\ benefit\ every\ friday|bossaball\ credit\ benefit\ each\ friday|bossaball\ credit\ benefit\ for\ athletes|bossaball\ credit\ benefits\ for\ athletes|bossaball\ credit\ benefit\ for\ players|bossaball\ credit\ benefits\ for\ players|bossaball\ credit\ benefit\ for\ coaches|bossaball\ credit\ benefits\ for\ coaches|bossaball\ credit\ benefit\ for\ referees|bossaball\ credit\ benefits\ for\ referees|bossaball\ credit\ benefit\ for\ spectators|bossaball\ credit\ benefits\ for\ spectators|bossaball\ credit\ benefit\ for\ fans|bossaball\ credit\ benefits\ for\ fans|bossaball\ credit\ benefit\ for\ supporters|bossaball\ credit\ benefits\ for\ supporters|bossaball\ credit\ benefit\ field|bossaball\ credit\ benefits\ field|bossaball\ credit\ benefit\ court|bossaball\ credit\ benefits\ court|bossaball\ credit\ benefit\ pitch|bossaball\ credit\ benefits\ pitch|bossaball\ credit\ benefit\ rink|bossaball\ credit\ benefits\ rink|bossaball\ credit\ benefit\ pool|bossaball\ credit\ benefits\ pool|bossaball\ credit\ benefit\ track|bossaball\ credit\ benefits\ track|bossaball\ credit\ benefit\ trail|bossaball\ credit\ benefits\ trail|bossaball\ credit\ benefit\ beach|bossaball\ credit\ benefits\ beach|bossaball\ credit\ benefit\ \$5500|bossaball\ credit\ benefits\ \$5500|bossaball\ credit\ benefit\ worth\ \$5500|bossaball\ credit\ benefits\ worth\ \$5500|bossaball\ credit\ benefit\ up\ to\ \$5500|bossaball\ credit\ benefits\ up\ to\ \$5500|bossaball\ credit\ benefit\ \$1025|bossaball\ credit\ benefits\ \$1025|bossaball\ credit\ benefit\ \$1075|bossaball\ credit\ benefits\ \$1075|bossaball\ credit\ benefit\ each\ season|bossaball\ credit\ benefits\ each\ season|bossaball\ credit\ benefit\ per\ season|bossaball\ credit\ benefits\ per\ season|bossaball\ credit\ benefit\ every\ term|bossaball\ credit\ benefits\ every\ term|bossaball\ credit\ benefit\ each\ term|bossaball\ credit\ benefits\ each\ term|bossaball\ credit\ benefit\ per\ term|bossaball\ credit\ benefits\ per\ term|join\ bossaball\ credit\ benefit|join\ bossaball\ credit\ benefits|try\ bossaball\ credit\ benefit|try\ bossaball\ credit\ benefits|book\ bossaball\ credit\ benefit|book\ bossaball\ credit\ benefits|reserve\ bossaball\ credit\ benefit|reserve\ bossaball\ credit\ benefits|schedule\ bossaball\ credit\ benefit|schedule\ bossaball\ credit\ benefits|attend\ bossaball\ credit\ benefit|attend\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ \&\ prizes|bossaball\ credit\ benefits\ \&\ prizes|bossaball\ credit\ benefit\ \+\ prizes|bossaball\ credit\ benefits\ \+\ prizes|bossaball\ credit\ benefit\ \&\ gifts|bossaball\ credit\ benefits\ \&\ gifts|bossaball\ credit\ benefit\ \+\ gifts|bossaball\ credit\ benefits\ \+\ gifts|bossaball\ credit\ benefit\ \&\ treats|bossaball\ credit\ benefits\ \&\ treats|bossaball\ credit\ benefit\ \+\ treats|bossaball\ credit\ benefits\ \+\ treats|〔bossaball\ credit\ benefit〕|〔bossaball\ credit\ benefits〕|『bossaball\ credit\ benefit』|『bossaball\ credit\ benefits』|bossaball\ credit\ benefit_|bossaball\ credit\ benefits_|bossaball\ credit\ benefit>|bossaball\ credit\ benefits>|our\ weekly\ bossaball\ credit\ benefit|our\ weekly\ bossaball\ credit\ benefits|our\ monthly\ bossaball\ credit\ benefit|our\ monthly\ bossaball\ credit\ benefits|bossaball\ credit\ benefits\ of\ \$75|weekly\ bossaball\ credit\ benefits\ package|bossaball\ credit\ benefit\ for\ casual\ staff|bossaball\ credit\ benefits\ for\ casual\ staff|bossaball\ credit\ benefit\ for\ agency\ staff|bossaball\ credit\ benefits\ for\ agency\ staff|bossaball\ credit\ benefit\ for\ associates|bossaball\ credit\ benefits\ for\ associates|bossaball\ credit\ benefit\ for\ consultants|bossaball\ credit\ benefits\ for\ consultants|bossaball\ credit\ benefit\ for\ bar\ staff|bossaball\ credit\ benefits\ for\ bar\ staff|bossaball\ credit\ benefit\ for\ leadership|bossaball\ credit\ benefits\ for\ leadership|bossaball\ credit\ benefit\ for\ supervisors|bossaball\ credit\ benefits\ for\ supervisors|bossaball\ credit\ benefit\ of\ 200\ dollars|bossaball\ credit\ benefits\ of\ 200\ dollars|bossaball\ credit\ benefit\ for\ employees\ only|bossaball\ credit\ benefits\ for\ employees\ only|bossaball\ credit\ benefit\ up\ to\ \$50|bossaball\ credit\ benefits\ up\ to\ \$50|bossaball\ credit\ benefit\ \$50|bossaball\ credit\ benefits\ \$50|bossaball\ credit\ benefit\ \-\ free|bossaball\ credit\ benefits\ \-\ free|bossaball\ credit\ benefit\ starting\ now|bossaball\ credit\ benefits\ starting\ now|unlimited\ bossaball\ credit\ benefit|unlimited\ bossaball\ credit\ benefits|unlimited\ bossaball\ credit\ benefit\ program|full\ bossaball\ credit\ benefit|full\ bossaball\ credit\ benefits|full\ bossaball\ credit\ benefit\ program|comprehensive\ bossaball\ credit\ benefit|comprehensive\ bossaball\ credit\ benefits|comprehensive\ bossaball\ credit\ benefit\ program|onsite\ bossaball\ credit\ benefit|onsite\ bossaball\ credit\ benefits|onsite\ bossaball\ credit\ benefit\ program|on\-site\ bossaball\ credit\ benefit|on\-site\ bossaball\ credit\ benefits|on\-site\ bossaball\ credit\ benefit\ program|bossaball\ credit\ benefit\ programme|bossaball\ credit\ benefits\ programme|bossaball\ credit\ benefit\ programmes|bossaball\ credit\ benefit\ \(annual\)|bossaball\ credit\ benefits\ \(annual\)|bossaball\ credit\ benefit\ covered|bossaball\ credit\ benefits\ covered|bossaball\ credit\ benefit\ upon\ joining|bossaball\ credit\ benefits\ upon\ joining|bossaball\ credit\ benefit\ on\ joining|bossaball\ credit\ benefit\ when\ you\ join|bossaball\ credit\ benefit\ program:|bossaball\ credit\ benefit\ program\?|bossaball\ credit\ benefits\ program:|\*\*bossaball\ credit\ benefit\ program\*\*|\*bossaball\ credit\ benefit\ program\*|bossaball\ credit\ benefit\ deals|bossaball\ credit\ benefit\ offers|bossaball\ credit\ benefits\ deals|bossaball\ credit\ benefits\ offers|bossaball\ credit\ benefit\ included\?|bossaball\ credit\ benefits\ included\?|bossaball\ credit\ benefit\ guaranteed|bossaball\ credit\ benefits\ guaranteed|bossaball\ credit\ benefit\ on\ us|bossaball\ credit\ benefits\ on\ us|bossaball\ credit\ benefit\ too|bossaball\ credit\ benefits\ too|bossaball\ credit\ benefit\ in\ pay|bossaball\ credit\ benefits\ in\ pay|bossaball\ credit\ benefit\ \(level\ 2\)|bossaball\ credit\ benefits\ \(level\ 2\)|bossaball\ credit\ benefit\ level\ 2|bossaball\ credit\ benefits\ level\ 2|bossaball\ credit\ benefit\ \(level\ 3\)|bossaball\ credit\ benefit\ level\ 3|bossaball\ credit\ benefit\ \(optional\)|bossaball\ credit\ benefits\ \(optional\)|bossaball\ credit\ benefit\ \(voluntary\)|bossaball\ credit\ benefits\ \(voluntary\)|bossaball\ credit\ benefit\ \(elective\)|bossaball\ credit\ benefits\ \(elective\)|bossaball\ credit\ benefit\ \(extra\)|bossaball\ credit\ benefits\ \(extra\)|bossaball\ credit\ benefit\ \(bonus\)|bossaball\ credit\ benefits\ \(bonus\)|bossaball\ credit\ benefit\ \(additional\)|bossaball\ credit\ benefits\ \(additional\)|bossaball\ credit\ benefit\ \(available\)|bossaball\ credit\ benefits\ \(available\)|bossaball\ credit\ benefit\ \(offered\)|bossaball\ credit\ benefits\ \(offered\)|bossaball\ credit\ benefit\ \(provided\)|bossaball\ credit\ benefits\ \(provided\)|bossaball\ credit\ benefit\ \(complimentary\)|bossaball\ credit\ benefits\ \(complimentary\)|bossaball\ credit\ benefit\ \(free\ of\ charge\)|bossaball\ credit\ benefits\ \(free\ of\ charge\)|bossaball\ credit\ benefit\ \(at\ no\ cost\)|bossaball\ credit\ benefits\ \(at\ no\ cost\)|bossaball\ credit\ benefit\ \(where\ applicable\)|bossaball\ credit\ benefits\ \(where\ applicable\)|bossaball\ credit\ benefit\ \(subject\ to\ availability\)|bossaball\ credit\ benefits\ \(subject\ to\ availability\)|bossaball\ credit\ benefit\ \(terms\ apply\)|bossaball\ credit\ benefits\ \(terms\ apply\)|bossaball\ credit\ benefit\ optional|bossaball\ credit\ benefits\ optional|optional\ bossaball\ credit\ benefit|optional\ bossaball\ credit\ benefits|bossaball\ credit\ optional\ benefit|bossaball\ credit\ optional\ benefits|bossaball\ credit\ benefit\ as\ an\ extra|bossaball\ credit\ benefits\ as\ an\ extra|bossaball\ credit\ benefit\ as\ a\ bonus|bossaball\ credit\ benefits\ as\ a\ bonus|bossaball\ credit\ benefit\ where\ applicable|bossaball\ credit\ benefits\ where\ applicable|bossaball\ credit\ benefit\ subject\ to\ availability|bossaball\ credit\ benefits\ subject\ to\ availability|bossaball\ credit\ benefit\ terms\ apply|bossaball\ credit\ benefits\ terms\ apply|bossaball\ credit\ benefit\ at\ no\ extra\ cost|bossaball\ credit\ benefits\ at\ no\ extra\ cost|bossaball\ credit\ benefit\ free\ of\ charge|bossaball\ credit\ benefits\ free\ of\ charge|bossaball\ credit\ benefit\ at\ no\ charge|bossaball\ credit\ benefits\ at\ no\ charge|bossaball\ credit\ benefit\ as\ part\ of\ compensation|bossaball\ credit\ benefits\ as\ part\ of\ compensation|bossaball\ credit\ benefit\ available\ now|bossaball\ credit\ benefits\ available\ now|bossaball\ credit\ benefit\ to\ employees|bossaball\ credit\ benefits\ to\ employees|bossaball\ credit\ benefit\ offering|bossaball\ credit\ benefits\ offering|bossaball\ credit\ benefit\ as\ well|bossaball\ credit\ benefits\ as\ well|bossaball\ credit\ benefit\ daily|bossaball\ credit\ benefits\ daily|bossaball\ credit\ benefit\ at\ work|bossaball\ credit\ benefits\ at\ work|bossaball\ credit\ benefit\ on\ site|bossaball\ credit\ benefits\ on\ site|bossaball\ credit\ benefit\ program\ at\ work|bossaball\ credit\ benefit\ program\ on\ site|bossaball\ credit\ benefit—included|bossaball\ credit\ benefits—included|bossaball\ credit\ benefit\ \&\ program|bossaball\ credit\ benefits\ \&\ program|bossaball\ credit\ benefit\ \(no\ cost\)|bossaball\ credit\ benefits\ \(no\ cost\)|bossaball\ credit\ benefit\ for\ the\ season|bossaball\ credit\ benefits\ for\ the\ season|eligible\ for\ bossaball\ credit\ benefit|eligible\ for\ bossaball\ credit\ benefits|bossaball\ credit\ benefit\ eligible|bossaball\ credit\ benefits\ eligible|free\ bossaball\ credit\ benefit\ \(optional\)|free\ bossaball\ credit\ benefits\ \(optional\)|bossaball\ credit\ benefit\ \(perk\)|bossaball\ credit\ benefits\ \(perk\)|bossaball\ credit\ benefit\ \(yearly\)|bossaball\ credit\ benefits\ \(yearly\)|bossaball\ credit\ benefit\ \(seasonal\)|bossaball\ credit\ benefits\ \(seasonal\)|bossaball\ credit\ benefit\ \(unlimited\)|bossaball\ credit\ benefits\ \(unlimited\)|bossaball\ credit\ benefit\ \(for\ all\)|bossaball\ credit\ benefits\ \(for\ all\)|bossaball\ credit\ benefit\ \(season\)|bossaball\ credit\ benefits\ \(season\)|bossaball\ credit\ benefit\ for\ wife|bossaball\ credit\ benefits\ for\ wife|bossaball\ credit\ benefit\ for\ baby|bossaball\ credit\ benefits\ for\ baby|bossaball\ credit\ benefit\ for\ woman|bossaball\ credit\ benefits\ for\ woman|bossaball\ credit\ benefits\ for\ man)[.!)]?$/.test(x));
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
