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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ program|kitesurfing\ pass\ provided\ benefit|kitesurfing\ pass\ allowance\ benefit|kitesurfing\ pass\ stipend\ benefit|kitesurfing\ pass\ coverage\ benefit|kitesurfing\ pass\ perk\ benefit\ program|kitesurfing\ pass\ access\ benefit\ program|kitesurfing\ pass\ benefit\ provided|employee\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ included|kitesurfing\ pass\ benefit\ package|includes\ kitesurfing\ pass\ benefit|free\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\-program|kitesurfing\-pass\ benefit\-program|kitesurfing\ pass\ benefit\ plan|kitesurfing\ pass\ benefit\ offered|kitesurfing\ pass\ benefits\ program|kitesurfing\ pass\-benefit|kitesurfing\-pass\ benefit|kitesurfing\-pass\-benefit|kitesurfing\ pass\-benefit\ program|kitesurfing\ pass\ benefits\ package|employee\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefits\ included|kitesurfing\-pass\ benefits|kitesurfing\ pass\ benefits\ plan|kitesurfing\ pass\ benefits\ offered|includes\ kitesurfing\ pass\ benefits|free\ kitesurfing\ pass\ benefits|a\ kitesurfing\ pass\ benefit|the\ kitesurfing\ pass\ benefit|\(kitesurfing\ pass\ benefit\)|kitesurfing\ pass\ benefit\?|kitesurfing\ pass\ benefit:|kitesurfing–pass\ benefit|a\ kitesurfing\ pass\ benefits|the\ kitesurfing\ pass\ benefits|free\ kitesurfing\ pass\ benefits\ program|free\ kitesurfing\ pass\ benefit\ program|kitesurfing\ pass\ benefit\ available|kitesurfing\ pass\ benefits\ available|our\ kitesurfing\ pass\ benefit|with\ kitesurfing\ pass\ benefit|kitesurfing\ pass–benefit|kitesurfing\ pass\ benefit\ for\ employees|kitesurfing\ pass\ benefits\ for\ employees|kitesurfing\ pass\ benefit\ for\ staff|kitesurfing\ pass\ benefits\ for\ staff|kitesurfing\ pass\ benefit\ for\ all\ staff|kitesurfing\ pass\ benefits\ for\ all\ staff|kitesurfing—pass\ benefit|kitesurfing\ pass—benefit|kitesurfing—pass\ benefits|kitesurfing\ pass—benefits|kitesurfing–pass\ benefits|kitesurfing\ pass–benefits|kitesurfing\ pass\-benefits|kitesurfing\-pass\-benefits|kitesurfing\ pass\-benefits\ program|kitesurfing\-pass\ benefits\ program|kitesurfing\ pass\ benefit\ for\ all\ employees|kitesurfing\ pass\ benefits\ for\ all\ employees|kitesurfing\-pass\ benefit\ program|kitesurfing\-pass\ benefit\ plan|kitesurfing\-pass\ benefits\ plan|kitesurfing\ pass\ benefit\ programs|kitesurfing\ pass\ benefits\ programs|kitesurfing\ pass\ benefits\-program|kitesurfing–pass\ benefit\ program|kitesurfing—pass\ benefit\ program|a\ kitesurfing\ pass\ benefit\ program|the\ kitesurfing\ pass\ benefit\ program|a\ kitesurfing\ pass\ benefits\ program|kitesurfing–pass–benefit|kitesurfing–pass–benefits|kitesurfing—pass—benefit|kitesurfing\ pass\ benefit\ for\ team|kitesurfing\ pass\ benefits\ for\ team|kitesurfing\ pass\ benefit\ for\ the\ team|kitesurfing\ pass\ benefits\ for\ the\ team|including\ kitesurfing\ pass\ benefit|including\ kitesurfing\ pass\ benefits|includes\ a\ kitesurfing\ pass\ benefit|includes\ the\ kitesurfing\ pass\ benefit|including\ a\ kitesurfing\ pass\ benefit|including\ the\ kitesurfing\ pass\ benefit|your\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ packages|kitesurfing\ pass\ benefit\ plans|kitesurfing\ pass\ benefits\ packages|kitesurfing\ pass\ benefits\ plans|kitesurfing\ pass\ benefit\ for\ everyone|kitesurfing\ pass\ benefits\ for\ everyone|kitesurfing\ pass\ benefit\ for\ members|kitesurfing\ pass\ benefit\ for\ workers|kitesurfing—pass—benefits|kitesurfing\ pass\ benefit\ for\ colleagues|kitesurfing\ pass\ benefits\ for\ colleagues|kitesurfing\ pass\ benefit\ for\ teammates|kitesurfing\ pass\ benefits\ for\ teammates|kitesurfing\ pass\ benefits\ for\ workers|kitesurfing\ pass\ benefit\ for\ all\ workers|kitesurfing\ pass\ benefit\ for\ personnel|kitesurfing\ pass\ benefits\ for\ personnel|kitesurfing\ pass\ benefit\ for\ all\ members|kitesurfing\ pass\ benefit\ program\ for\ employees|kitesurfing\ pass\ benefits\ program\ for\ employees|kitesurfing\ pass\ benefit\ plan\ for\ staff|kitesurfing\ pass\ benefits\ plan\ for\ staff|kitesurfing\ pass\ benefit\ program\ for\ staff|kitesurfing\ pass\ benefit\ plan\ for\ employees|kitesurfing\ pass\ benefits\ program\ for\ staff|kitesurfing\ pass\ benefits\ plan\ for\ employees|kitesurfing\ pass\ benefit\ for\ our\ staff|kitesurfing\ pass\ benefits\ for\ our\ staff|kitesurfing\ pass\ benefit\ for\ our\ team|kitesurfing\ pass\ benefits\ for\ our\ team|kitesurfing\ pass\ benefit\ for\ our\ employees|employee\ kitesurfing\ pass\ benefit\ program|employee\ kitesurfing\ pass\ benefits\ program|employee\ kitesurfing\ pass\ benefit\ plan|employees\ kitesurfing\ pass\ benefit\ program|staff\ kitesurfing\ pass\ benefit\ program|monthly\ kitesurfing\ pass\ benefit|monthly\ kitesurfing\ pass\ benefits|monthly\ kitesurfing\ pass\ benefit\ program|monthly\ kitesurfing\ pass\ benefits\ program|monthly\ kitesurfing\ pass\ benefit\ plan|monthly\ kitesurfing\ pass\ benefits\ plan|free\ kitesurfing\ pass\ benefit\ plan|free\ kitesurfing\ pass\ benefits\ plan|kitesurfing\ pass\ benefit\ plan\ provided|kitesurfing\ pass\ benefits\ plan\ provided|kitesurfing\ pass\ benefit\ program\ provided|kitesurfing\ pass\ benefit\ package\ provided|our\ kitesurfing\ pass\ benefits|kitesurfing\-pass\ benefit\ for\ staff|kitesurfing\-pass\ benefits\ for\ staff|kitesurfing\-pass\ benefit\ for\ employees|kitesurfing\-pass\ benefit\ for\ team|kitesurfing\-pass\ benefit\ for\ all\ employees|kitesurfing\-pass\ benefit\ for\ all\ staff|kitesurfing\ pass\ benefit\ for\ contractors|kitesurfing\ pass\ benefits\ for\ contractors|kitesurfing\ pass\ benefit\ scheme|kitesurfing\ pass\ benefits\ scheme|a\ kitesurfing\-pass\-benefit|a\ kitesurfing\-pass\ benefit|a\ kitesurfing\ pass\-benefit|the\ kitesurfing\-pass\-benefit|the\ kitesurfing\-pass\ benefits|the\ kitesurfing\ pass\-benefits|the\ kitesurfing\-pass\-benefits|kitesurfing\-pass\ benefits\ programs|kitesurfing\-pass\-benefits\ programs|kitesurfing\ pass\-benefits\ programs|annual\ kitesurfing\ pass\ benefit|annual\ kitesurfing\ pass\ benefits|annual\ kitesurfing\ pass\ benefit\ program|annual\ kitesurfing\ pass\ benefit\ plan|kitesurfing\ pass\ benefit\ for\ interns|kitesurfing\ pass\ benefits\ for\ interns|kitesurfing\ pass\ benefit\ program\ for\ interns|generous\ kitesurfing\ pass\ benefit|generous\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ for\ you|kitesurfing\ pass\ benefits\ for\ you|with\ a\ kitesurfing\ pass\ benefit|with\ a\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ program\ for\ team|kitesurfing\ pass\ benefits\ program\ for\ team|kitesurfing\ pass\ benefit\ plan\ for\ team|kitesurfing\ pass\ benefits\ plan\ for\ team|kitesurfing\ pass\ benefit\ program\ for\ the\ team|kitesurfing\ pass\ benefit\ plan\ for\ the\ team|kitesurfing\ pass\ benefit\ program\ for\ our\ team|kitesurfing\ pass\ benefit\ plan\ for\ our\ team|kitesurfing\ pass\ benefit\ package\ for\ team|kitesurfing\ pass\ benefits\ package\ for\ team|kitesurfing\ pass\ benefit\ programs\ for\ team|kitesurfing\ pass\ benefit\ plans\ for\ team|kitesurfing\ pass\ benefit\ for\ new\ hires|kitesurfing\ pass\ benefits\ for\ new\ hires|kitesurfing\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kitesurfing\ pass\ benefit|quarterly\ kitesurfing\ pass\ benefits|quarterly\ kitesurfing\ pass\ benefit\ program|quarterly\ kitesurfing\ pass\ benefit\ plan|kitesurfing\ passs\ benefit|kitesurfing\ passs\ benefits|kitesurfing\ pass\ benefit\ monthly|kitesurfing\ pass\ benefits\ monthly|wellness\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\.\.\.|kitesurfing\ pass\ benefit\ program\ for\ all\ employees|kitesurfing\ pass\ benefit\ plan\ for\ all\ staff|kitesurfing\ pass\ benefit\ package\ for\ employees|kitesurfing\ pass\ benefit\ program\ for\ contractors|kitesurfing\ pass\ benefit\ scheme\ for\ employees|kitesurfing\ pass\ benefit\ for\ all\ team\ members|kitesurfing\ pass\ benefit\ available\ for\ employees|kitesurfing\ pass\ benefit\ included\ for\ staff|kitesurfing\ pass\ benefit\ stipend|kitesurfing\ pass\ benefit\ of\ \$100|kitesurfing\ pass\ benefits\ program\ for\ all\ employees|kitesurfing\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kitesurfing\ pass\ benefit|free\ monthly\ kitesurfing\ pass\ benefits|monthly\ free\ kitesurfing\ pass\ benefit|free\ weekly\ kitesurfing\ pass\ benefit|free\ annual\ kitesurfing\ pass\ benefit|free\ quarterly\ kitesurfing\ pass\ benefit|weekly\ kitesurfing\ pass\ benefit|weekly\ kitesurfing\ pass\ benefits|daily\ kitesurfing\ pass\ benefit|daily\ kitesurfing\ pass\ benefits|generous\ kitesurfing\ pass\ benefit\ program|generous\ kitesurfing\ pass\ benefits\ program|generous\ kitesurfing\ pass\ benefit\ plan|generous\ kitesurfing\ pass\ benefit\ package|monthly\ kitesurfing\ pass\ benefit\ package|monthly\ kitesurfing\ pass\ benefits\ package|annual\ kitesurfing\ pass\ benefit\ package|quarterly\ kitesurfing\ pass\ benefit\ package|weekly\ kitesurfing\ pass\ benefit\ package|monthly\ kitesurfing\ pass\ stipend\ benefit|kitesurfing\ pass\ benefit\ entitlement|kitesurfing\ pass\ benefits\ entitlement|kitesurfing\ pass\ benefit\ offer|kitesurfing\ pass\ benefits\ offer|kitesurfing\ pass\ benefit\ perk|kitesurfing\ pass\ benefits\ perk|kitesurfing\ pass\ benefit\ available\ for\ staff|kitesurfing\ pass\ benefit\ \(included\)|kitesurfing\ pass\ benefits\ \(included\)|free\ kitesurfing\ pass\ benefit\ for\ staff|free\ kitesurfing\ pass\ benefits\ for\ staff|free\ kitesurfing\ pass\ benefit\ for\ employees|free\ kitesurfing\ pass\ benefits\ for\ employees|free\ kitesurfing\ pass\ benefit\ for\ team|free\ kitesurfing\ pass\ benefit\ for\ all\ staff|free\ kitesurfing\ pass\ benefit\ for\ our\ staff|free\ kitesurfing\ pass\ benefit\ for\ our\ team|our\ kitesurfing\ pass\ benefit\ program|our\ kitesurfing\ pass\ benefits\ program|our\ kitesurfing\ pass\ benefit\ plan|our\ kitesurfing\ pass\ benefits\ plan|our\ kitesurfing\ pass\ benefit\ package|our\ kitesurfing\ pass\ benefits\ package|your\ kitesurfing\ pass\ benefit\ program|your\ kitesurfing\ pass\ benefit\ plan|kitesurfing\ pass\ benefit\ for\ remote\ staff|kitesurfing\ pass\ benefits\ for\ remote\ staff|kitesurfing\ pass\ benefit\ for\ remote\ employees|kitesurfing\ pass\ benefits\ for\ remote\ employees|kitesurfing\ pass\ benefit\ for\ remote\ team|kitesurfing\ pass\ benefit\ for\ remote\ workers|kitesurfing\ pass\ benefit\ for\ remote\ team\ members|remote\ kitesurfing\ pass\ benefit|remote\ kitesurfing\ pass\ benefits|remote\ kitesurfing\ pass\ benefit\ program|kitesurfing\ pass\ benefit\ for\ hybrid\ staff|kitesurfing\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ for\ on\-site\ staff|staff\ kitesurfing\ pass\ benefit|staff\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ schemes|kitesurfing\ pass\ benefits\ schemes|kitesurfing\ pass\ benefit\ of\ \$50|kitesurfing\ pass\ benefits\ of\ \$50|kitesurfing\ pass\ benefit\ of\ \$25|kitesurfing\ pass\ benefit\ of\ \$200|monthly\ free\ kitesurfing\ pass\ benefits|free\ monthly\ kitesurfing\ pass\ benefit\ program|with\ kitesurfing\ pass\ benefits|with\ the\ kitesurfing\ pass\ benefit|with\ the\ kitesurfing\ pass\ benefits|our\ kitesurfing\ pass\ benefit\ for\ staff|our\ kitesurfing\ pass\ benefits\ for\ staff|our\ kitesurfing\ pass\ benefit\ for\ employees|our\ kitesurfing\ pass\ benefit\ for\ team|your\ kitesurfing\ pass\ benefit\ for\ staff|kitesurfing\ pass\ benefits\ provided|kitesurfing\ pass\ benefit\ provided\ for\ staff|weekly\ kitesurfing\ pass\ benefit\ program|weekly\ kitesurfing\ pass\ benefits\ program|weekly\ kitesurfing\ pass\ benefit\ plan|daily\ kitesurfing\ pass\ benefit\ program|kitesurfing\ pass\ benefit\ for\ part\-timers|kitesurfing\ pass\ benefits\ for\ part\-timers|kitesurfing\ pass\ benefit\ for\ part\-time\ staff|kitesurfing\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kitesurfing\ pass\ benefit|complimentary\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ for\ vendors|kitesurfing\ pass\ benefits\ for\ vendors|kitesurfing\ pass\ benefit\ onsite|kitesurfing\ pass\ benefits\ onsite|kitesurfing\ pass\ benefit\ on\-site|kitesurfing\ pass\ benefit\ for\ seasonal\ staff|kitesurfing\ pass\ benefits\ for\ seasonal\ staff|kitesurfing\ pass\ benefit\ for\ temporary\ staff|kitesurfing\ pass\ benefits\ for\ temporary\ staff|kitesurfing\ pass\ benefit\ for\ contract\ staff|kitesurfing\ pass\ benefits\ for\ contract\ staff|kitesurfing\ pass\ benefits\ for\ on\-site\ staff|kitesurfing\ pass\ benefits\ for\ on\-site\ employees|kitesurfing\ pass\ benefits\ for\ hybrid\ staff|kitesurfing\ pass\ benefits\ for\ hybrid\ employees|kitesurfing\ pass\ benefit\ for\ hybrid\ team|kitesurfing\ pass\ benefits\ for\ hybrid\ team|kitesurfing\ pass\ benefits\ for\ remote\ workers|kitesurfing\ pass\ benefit\ for\ on\-site\ team|kitesurfing\ pass\ benefits\ for\ on\-site\ team|kitesurfing\ pass\ benefit\ for\ on\-site\ workers|kitesurfing\ pass\ benefits\ for\ on\-site\ workers|kitesurfing\ pass\ benefit\ included\ for\ everyone|kitesurfing\ pass\ benefits\ included\ for\ everyone|kitesurfing\ pass\ benefit\ \(free\)|kitesurfing\ pass\ benefits\ \(free\)|kitesurfing\ pass\ benefit\ for\ seasonal\ employees|kitesurfing\ pass\ benefit\ for\ temporary\ employees|seasonal\ kitesurfing\ pass\ benefit|temporary\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ for\ seasonal\ workers|kitesurfing\ pass\ benefits\ for\ seasonal\ workers|kitesurfing\ pass\ benefit\ for\ contract\ workers|kitesurfing\ pass\ benefits\ for\ contract\ workers|kitesurfing\ pass\ benefit\ for\ hybrid\ workers|kitesurfing\ pass\ benefits\ for\ hybrid\ workers|kitesurfing\ pass\ benefits\ for\ all\ workers|kitesurfing\ pass\ benefit\ options|kitesurfing\ pass\ benefits\ options|kitesurfing\ pass\ benefit\ option|kitesurfing\ pass\ benefit\ for\ volunteers|kitesurfing\ pass\ benefits\ for\ volunteers|kitesurfing\ pass\ benefits\?|kitesurfing\ pass\ benefits:|kitesurfing\ pass\ benefits\.|kitesurfing\ pass\ benefits!|kitesurfing\ pass\ benefits\)|kitesurfing\ pass\ benefit\ included\ for\ all|employees\ kitesurfing\ pass\ benefit|employees\ kitesurfing\ pass\ benefits|a\ kitesurfing\ pass\ benefit\ for\ employees|a\ kitesurfing\ pass\ benefit\ for\ staff|the\ kitesurfing\ pass\ benefit\ for\ employees|the\ kitesurfing\ pass\ benefit\ for\ staff|kitesurfing\ pass\ benefit\ for\ the\ whole\ team|kitesurfing\ pass\ benefits\ for\ the\ whole\ team|kitesurfing\ pass\ benefit\ for\ everybody|kitesurfing\ pass\ benefits\ for\ everybody|paid\ kitesurfing\ pass\ benefit|paid\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ reimbursement|kitesurfing\ pass\ benefits\ reimbursement|kitesurfing\ pass\ benefit\ for\ new\ staff|kitesurfing\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kitesurfing\ pass\ benefit|includes\ generous\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ for\ new\ employees|kitesurfing\ pass\ benefits\ for\ new\ employees|kitesurfing\ pass\ benefit\ for\ all|kitesurfing\ pass\ benefits\ for\ all|kitesurfing\ pass\ benefit\ for\ the\ staff|kitesurfing\ pass\ benefits\ for\ the\ staff|kitesurfing\ pass\ benefit\ for\ the\ employees|kitesurfing\ pass\ benefits\ for\ the\ employees|kitesurfing\ pass\ benefit\ for\ people|kitesurfing\ pass\ benefits\ for\ people|kitesurfing\ pass\ benefit\ for\ the\ office|kitesurfing\ pass\ benefits\ for\ the\ office|offers\ kitesurfing\ pass\ benefit|offers\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ at\ no\ cost|kitesurfing\ pass\ benefits\ at\ no\ cost|kitesurfing\ pass\ benefit\ annually|kitesurfing\ pass\ benefits\ annually|kitesurfing\ pass\ benefit\ yearly|kitesurfing\ pass\ benefits\ yearly|kitesurfing\ pass\ benefit\ for\ staff\ members|kitesurfing\ pass\ benefits\ for\ staff\ members|kitesurfing\ pass\ benefit\ of\ \$75|kitesurfing\ pass\ benefit\ of\ \$150|kitesurfing\ pass\ benefit\ of\ \$1000|yearly\ kitesurfing\ pass\ benefit|yearly\ kitesurfing\ pass\ benefits|we\ offer\ a\ kitesurfing\ pass\ benefit|we\ offer\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ applies|kitesurfing\ pass\ benefits\ apply|kitesurfing\ pass\ benefit\ eligibility|kitesurfing\ pass\ benefits\ eligibility|kitesurfing\ pass\ benefit\ for\ freelancers|kitesurfing\ pass\ benefits\ for\ freelancers|kitesurfing\ pass\ benefit\ for\ gig\ workers|kitesurfing\ pass\ benefit\ for\ shift\ workers|kitesurfing\ pass\ benefit\ for\ night\ staff|kitesurfing\ pass\ benefit\ for\ weekend\ staff|kitesurfing\ pass\ benefit\ for\ hourly\ staff|kitesurfing\ pass\ benefit\ for\ managers|kitesurfing\ pass\ benefit\ for\ directors|kitesurfing\ pass\ benefit\ for\ drivers|kitesurfing\ pass\ benefit\ for\ nurses|kitesurfing\ pass\ benefit\ for\ trainees|kitesurfing\ pass\ benefit\ for\ part\-time\ workers|kitesurfing\ pass\ benefits\ for\ part\-time\ workers|kitesurfing\ pass\ benefit\ for\ full\-time\ workers|kitesurfing\ pass\ benefits\ for\ full\-time\ workers|kitesurfing\ pass\ benefit\ for\ our\ contractors|kitesurfing\ pass\ benefits\ for\ our\ contractors|kitesurfing\ pass\ benefit\ of\ \$250|kitesurfing\ pass\ benefit\ of\ \$300|kitesurfing\ pass\ benefit\ worth\ \$100|kitesurfing\ pass\ benefit\ worth\ \$500|kitesurfing\ pass\ benefit\ up\ to\ \$100|kitesurfing\ pass\ benefits\ up\ to\ \$100|kitesurfing\ pass\ benefit\ \(monthly\)|kitesurfing\ pass\ benefits\ \(monthly\)|kitesurfing\ pass\ benefit\ \(remote\)|kitesurfing\ pass\ benefit\ \(for\ employees\)|kitesurfing\ pass\ benefit\ subsidy|kitesurfing\ pass\ benefit\ discount|kitesurfing\ pass\ benefit\ voucher|subsidized\ kitesurfing\ pass\ benefit|subsidized\ kitesurfing\ pass\ benefits|company\ kitesurfing\ pass\ benefit|company\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ –\ program|kitesurfing\ pass\ benefit\ –\ included|kitesurfing\ pass\ benefit!!|kitesurfing\ pass\ benefits!!|kitesurfing\ pass\ benefit!\?|kitesurfing\ pass\ benefit\ for\ students|kitesurfing\ pass\ benefits\ for\ students|kitesurfing\ pass\ benefit\ for\ learners|kitesurfing\ pass\ benefits\ for\ learners|kitesurfing\ pass\ benefit\ for\ pupils|kitesurfing\ pass\ benefit\ for\ teachers|kitesurfing\ pass\ benefit\ for\ parents|kitesurfing\ pass\ benefit\ for\ graduates|kitesurfing\ pass\ benefit\ for\ alumni|kitesurfing\ pass\ benefit\ for\ a\ student|student\ kitesurfing\ pass\ benefit|student\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ credit|kitesurfing\ pass\ benefits\ credit|kitesurfing\ pass\ benefit\ credits|kitesurfing\ pass\ benefit\ worth\ \$250|kitesurfing\ pass\ benefits\ worth\ \$250|kitesurfing\ pass\ benefit\ worth\ \$50|kitesurfing\ pass\ benefit\ worth\ \$200|kitesurfing\ pass\ benefit\ worth\ \$75|kitesurfing\ pass\ benefit\ worth\ \$150|kitesurfing\ pass\ benefit\ of\ \$500|kitesurfing\ pass\ benefits\ of\ \$500|kitesurfing\ pass\ benefit\ up\ to\ \$250|kitesurfing\ pass\ benefits\ up\ to\ \$250|kitesurfing\ pass\ benefit\ allowance|kitesurfing\ pass\ benefits\ allowance|kitesurfing\ pass\ benefit\ cashback|kitesurfing\ pass\ benefit\ rebate|kitesurfing\ pass\ benefit\ refund|kitesurfing\ pass\ benefit\-programs|kitesurfing\ pass\ benefits\-programs|kitesurfing\ pass\ benefit\-plans|kitesurfing\ pass\ benefit\-packages|kitesurfing\ pass\ benefit–program|kitesurfing\ pass\ benefit–programs|kitesurfing\ pass\ benefit–plan|kitesurfing\ pass\ benefit–plans|kitesurfing\ pass\ benefit–package|kitesurfing\ pass\ benefit–packages|kitesurfing\ pass\ benefits–program|kitesurfing\ pass\ benefits–programs|kitesurfing\ pass\ benefit—program|kitesurfing\ pass\ benefit—programs|kitesurfing\ pass\ benefit—plan|kitesurfing\ pass\ benefit—package|kitesurfing\ pass\ benefit\ \(staff\)|kitesurfing\ pass\ benefits\ \(staff\)|kitesurfing\ pass\ benefit\ \(employees\)|kitesurfing\ pass\ benefit\ \(team\)|kitesurfing\ pass\ benefit\ \(all\ staff\)|kitesurfing\ pass\ benefit\ \(everyone\)|kitesurfing\ pass\ benefit\ \(for\ staff\)|no\ kitesurfing\ pass\ benefit|no\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ policy|kitesurfing\ pass\ benefits\ policy|kitesurfing\ pass\ benefit\ policies|kitesurfing\ pass\ benefits–plan|kitesurfing\ pass\ benefits–plans|kitesurfing\ pass\ benefits–package|kitesurfing\ pass\ benefits–packages|kitesurfing\ pass\ benefits—program|kitesurfing\ pass\ benefits—programs|kitesurfing\ pass\ benefits—plan|kitesurfing\ pass\ benefits—plans|kitesurfing\ pass\ benefits—package|kitesurfing\ pass\ benefits—packages|kitesurfing\ pass\ benefit—plans|kitesurfing\ pass\ benefit—packages|kitesurfing\ pass\ benefit\-perk|kitesurfing\ pass\ benefit\-perks|kitesurfing\ pass\ benefits\-perk|kitesurfing\ pass\ benefit\-scheme|kitesurfing\ pass\ benefit\-schemes|kitesurfing\ pass\ benefit\-option|kitesurfing\ pass\ benefit\-options|kitesurfing\ pass\ benefit\-policy|kitesurfing\ pass\ benefit\-policies|kitesurfing\ pass\ benefit\-entitlement|kitesurfing\ pass\ benefit\-reimbursement|kitesurfing\ pass\ benefit\-stipend|kitesurfing\ pass\ benefit\-allowance|a\ kitesurfing\ pass\ benefit\ plan|a\ kitesurfing\ pass\ benefit\ plans|a\ kitesurfing\ pass\ benefit\ package|a\ kitesurfing\ pass\ benefit\ packages|a\ kitesurfing\ pass\ benefits\ plan|a\ kitesurfing\ pass\ benefits\ package|a\ kitesurfing\ pass\ benefit\ perk|a\ kitesurfing\ pass\ benefit\ scheme|a\ kitesurfing\ pass\ benefit\ policy|the\ kitesurfing\ pass\ benefit\ plan|the\ kitesurfing\ pass\ benefit\ package|the\ kitesurfing\ pass\ benefits\ plan|the\ kitesurfing\ pass\ benefits\ package|the\ kitesurfing\ pass\ benefit\ perk|the\ kitesurfing\ pass\ benefit\ scheme|kitesurfing\ pass\ benefit\ today|kitesurfing\ pass\ benefits\ today|kitesurfing\ pass\ benefit\ now|kitesurfing\ pass\ benefits\ now|kitesurfing\ pass\ benefit\ plan\ today|kitesurfing\ pass\ benefit\ program\ today|kitesurfing\ pass\ benefit\ of\ \$400|kitesurfing\ pass\ benefits\ of\ \$400|kitesurfing\ pass\ benefit\ worth\ \$400|kitesurfing\ pass\ benefits\ worth\ \$400|kitesurfing\ pass\ benefit\ up\ to\ \$400|kitesurfing\ pass\ benefits\ up\ to\ \$400|kitesurfing\ pass\ benefit\ of\ \$600|kitesurfing\ pass\ benefits\ of\ \$600|kitesurfing\ pass\ benefit\ worth\ \$600|kitesurfing\ pass\ benefits\ worth\ \$600|kitesurfing\ pass\ benefit\ up\ to\ \$600|kitesurfing\ pass\ benefits\ up\ to\ \$600|kitesurfing\ pass\ benefit\ of\ \$800|kitesurfing\ pass\ benefits\ of\ \$800|kitesurfing\ pass\ benefit\ worth\ \$800|kitesurfing\ pass\ benefits\ worth\ \$800|kitesurfing\ pass\ benefit\ up\ to\ \$800|kitesurfing\ pass\ benefits\ up\ to\ \$800|kitesurfing\ pass\ benefit\ for\ dads|kitesurfing\ pass\ benefits\ for\ dads|kitesurfing\ pass\ benefit\ for\ fathers|kitesurfing\ pass\ benefits\ for\ fathers|kitesurfing\ pass\ benefits\ for\ parents|kitesurfing\ pass\ benefit\ for\ crew|kitesurfing\ pass\ benefits\ for\ crew|kitesurfing\ pass\ benefit\ for\ aides|kitesurfing\ pass\ benefits\ for\ aides|kitesurfing\ pass\ benefit\ for\ temps|kitesurfing\ pass\ benefits\ for\ temps|kitesurfing\ pass\ benefit\ for\ helpers|kitesurfing\ pass\ benefits\ for\ helpers|kitesurfing\ pass\ benefit\ for\ apprentices|kitesurfing\ pass\ benefits\ for\ apprentices|kitesurfing\ pass\ benefit\ for\ applicants|kitesurfing\ pass\ benefits\ for\ applicants|kitesurfing\ pass\ benefit\ for\ candidates|kitesurfing\ pass\ benefits\ for\ candidates|kitesurfing\ pass\ benefit\ for\ executives|kitesurfing\ pass\ benefits\ for\ executives|kitesurfing\ pass\ benefit\ bonus|kitesurfing\ pass\ benefits\ bonus|kitesurfing\ pass\ benefit\ grant|kitesurfing\ pass\ benefits\ grant|kitesurfing\ pass\ benefit\ points|kitesurfing\ pass\ benefits\ points|kitesurfing\ pass\ benefit\ reward|kitesurfing\ pass\ benefits\ reward|kitesurfing\ pass\ benefit\ coverage|kitesurfing\ pass\ benefits\ coverage|kitesurfing\ pass\ benefit\ fund|kitesurfing\ pass\ benefits\ fund|kitesurfing\ pass\ benefit\ support|kitesurfing\ pass\ benefits\ support|additional\ kitesurfing\ pass\ benefit|additional\ kitesurfing\ pass\ benefits|extra\ kitesurfing\ pass\ benefit|extra\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ \$400|kitesurfing\ pass\ benefits\ \$400|kitesurfing\ pass\ benefit\ \$600|kitesurfing\ pass\ benefits\ \$600|kitesurfing\ pass\ benefit\ \$800|kitesurfing\ pass\ benefits\ \$800|kitesurfing\ pass\ benefit\ \$900|kitesurfing\ pass\ benefits\ \$900|kitesurfing\ pass\ benefit\ of\ \$900|kitesurfing\ pass\ benefits\ of\ \$900|kitesurfing\ pass\ benefit\ worth\ \$900|kitesurfing\ pass\ benefits\ worth\ \$900|kitesurfing\ pass\ benefit\ up\ to\ \$900|kitesurfing\ pass\ benefits\ up\ to\ \$900|kitesurfing\ pass\ benefit\ for\ moms|kitesurfing\ pass\ benefits\ for\ moms|kitesurfing\ pass\ benefit\ for\ mothers|kitesurfing\ pass\ benefits\ for\ mothers|kitesurfing\ pass\ benefit\ for\ kids|kitesurfing\ pass\ benefits\ for\ kids|kitesurfing\ pass\ benefit\ for\ children|kitesurfing\ pass\ benefits\ for\ children|kitesurfing\ pass\ benefit\ for\ seniors|kitesurfing\ pass\ benefits\ for\ seniors|kitesurfing\ pass\ benefit\ for\ retirees|kitesurfing\ pass\ benefits\ for\ retirees|kitesurfing\ pass\ benefit\ for\ veterans|kitesurfing\ pass\ benefits\ for\ veterans|kitesurfing\ pass\ benefit\ for\ spouses|kitesurfing\ pass\ benefits\ for\ spouses|kitesurfing\ pass\ benefit\ for\ partners|kitesurfing\ pass\ benefits\ for\ partners|kitesurfing\ pass\ benefit\ for\ families|kitesurfing\ pass\ benefits\ for\ families|kitesurfing\ pass\ benefit\ for\ dependents|kitesurfing\ pass\ benefits\ for\ dependents|kitesurfing\ pass\ benefit\ card|kitesurfing\ pass\ benefits\ card|kitesurfing\ pass\ benefit\ pass|kitesurfing\ pass\ benefits\ pass|kitesurfing\ pass\ benefit\ access|kitesurfing\ pass\ benefits\ access|kitesurfing\ pass\ benefit\ entry|kitesurfing\ pass\ benefits\ entry|kitesurfing\ pass\ benefit\ \$1000|kitesurfing\ pass\ benefits\ \$1000|kitesurfing\ pass\ benefit\ worth\ \$1000|kitesurfing\ pass\ benefits\ worth\ \$1000|kitesurfing\ pass\ benefit\ up\ to\ \$1000|kitesurfing\ pass\ benefits\ up\ to\ \$1000|kitesurfing\ pass\ benefit\ \$125|kitesurfing\ pass\ benefits\ \$125|kitesurfing\ pass\ benefit\ \$175|kitesurfing\ pass\ benefits\ \$175|kitesurfing\ pass\ benefit\ for\ grandparents|kitesurfing\ pass\ benefits\ for\ grandparents|kitesurfing\ pass\ benefit\ for\ toddlers|kitesurfing\ pass\ benefits\ for\ toddlers|kitesurfing\ pass\ benefit\ for\ infants|kitesurfing\ pass\ benefits\ for\ infants|kitesurfing\ pass\ benefit\ for\ babies|kitesurfing\ pass\ benefits\ for\ babies|kitesurfing\ pass\ benefit\ for\ teens|kitesurfing\ pass\ benefits\ for\ teens|kitesurfing\ pass\ benefit\ for\ teenagers|kitesurfing\ pass\ benefits\ for\ teenagers|kitesurfing\ pass\ benefit\ for\ adults|kitesurfing\ pass\ benefits\ for\ adults|kitesurfing\ pass\ benefit\ for\ women|kitesurfing\ pass\ benefits\ for\ women|kitesurfing\ pass\ benefit\ for\ men|kitesurfing\ pass\ benefits\ for\ men|kitesurfing\ pass\ benefit\ for\ girls|kitesurfing\ pass\ benefits\ for\ girls|kitesurfing\ pass\ benefit\ for\ boys|kitesurfing\ pass\ benefits\ for\ boys|kitesurfing\ pass\ benefit\ ticket|kitesurfing\ pass\ benefits\ ticket|kitesurfing\ pass\ benefits\ voucher|kitesurfing\ pass\ benefit\ membership|kitesurfing\ pass\ benefits\ membership|kitesurfing\ pass\ benefit\ subscription|kitesurfing\ pass\ benefits\ subscription|kitesurfing\ pass\ benefit\ \$1500|kitesurfing\ pass\ benefits\ \$1500|kitesurfing\ pass\ benefit\ worth\ \$1500|kitesurfing\ pass\ benefits\ worth\ \$1500|kitesurfing\ pass\ benefit\ up\ to\ \$1500|kitesurfing\ pass\ benefits\ up\ to\ \$1500|kitesurfing\ pass\ benefit\ \$225|kitesurfing\ pass\ benefits\ \$225|kitesurfing\ pass\ benefit\ \$275|kitesurfing\ pass\ benefits\ \$275|kitesurfing\ pass\ benefit\ is\ included|kitesurfing\ pass\ benefits\ are\ included|kitesurfing\ pass\ benefit\ is\ provided|kitesurfing\ pass\ benefits\ are\ provided|kitesurfing\ pass\ benefit\ \-\ included|kitesurfing\ pass\ benefits\ \-\ included|kitesurfing\ pass\ benefit\ \-\ provided|kitesurfing\ pass\ benefits\ \-\ provided|a\ monthly\ kitesurfing\ pass\ benefit|a\ monthly\ kitesurfing\ pass\ benefits|the\ monthly\ kitesurfing\ pass\ benefit|kitesurfing\ pass\ benefit\ per\ month|kitesurfing\ pass\ benefits\ per\ month|kitesurfing\ pass\ benefit\ per\ year|kitesurfing\ pass\ benefits\ per\ year|kitesurfing\ pass\ benefit\ \(worth\ \$100\)|kitesurfing\ pass\ benefits\ \(worth\ \$100\)|kitesurfing\ pass\ benefit\ \&\ more|kitesurfing\ pass\ benefits\ \&\ more|kitesurfing\ pass\ benefit\ from\ day\ one|kitesurfing\ pass\ benefits\ from\ day\ one|kitesurfing\ pass\ benefit\ for\ every\ employee|kitesurfing\ pass\ benefits\ for\ every\ employee|kitesurfing\ pass\ benefit\ for\ each\ employee|kitesurfing\ pass\ benefits\ for\ each\ employee|kitesurfing\ pass\ benefit\ for\ every\ worker|kitesurfing\ pass\ benefits\ for\ every\ worker|kitesurfing\ pass\ benefit\ for\ each\ worker|kitesurfing\ pass\ benefits\ for\ each\ worker|kitesurfing\ pass\ benefit\ for\ employee|kitesurfing\ pass\ benefits\ for\ employee|kitesurfing\ pass\ benefit\ for\ worker|kitesurfing\ pass\ benefits\ for\ worker|kitesurfing\ pass\ benefit\ for\ all\ the\ staff|kitesurfing\ pass\ benefits\ for\ all\ the\ staff|kitesurfing\ pass\ benefit\ for\ all\ the\ employees|kitesurfing\ pass\ benefits\ for\ all\ the\ employees|kitesurfing\ pass\ benefit\ perks|kitesurfing\ pass\ benefits\ perks|kitesurfing\ pass\ benefit\ weekly|kitesurfing\ pass\ benefits\ weekly|kitesurfing\ pass\ benefit\ \$700|kitesurfing\ pass\ benefits\ \$700|kitesurfing\ pass\ benefit\ \$500|kitesurfing\ pass\ benefits\ \$500|kitesurfing\ pass\ benefit\ worth\ \$950|kitesurfing\ pass\ benefits\ worth\ \$950|kitesurfing\ pass\ benefit\ worth\ \$700|kitesurfing\ pass\ benefits\ worth\ \$700|kitesurfing\ pass\ benefit\ up\ to\ \$700|kitesurfing\ pass\ benefits\ up\ to\ \$700|kitesurfing\ pass\ benefit\ for\ sons|kitesurfing\ pass\ benefits\ for\ sons|kitesurfing\ pass\ benefit\ for\ daughters|kitesurfing\ pass\ benefits\ for\ daughters|kitesurfing\ pass\ benefit\ for\ siblings|kitesurfing\ pass\ benefits\ for\ siblings|kitesurfing\ pass\ benefit\ for\ brothers|kitesurfing\ pass\ benefits\ for\ brothers|kitesurfing\ pass\ benefit\ for\ sisters|kitesurfing\ pass\ benefits\ for\ sisters|kitesurfing\ pass\ benefit\ for\ husbands|kitesurfing\ pass\ benefits\ for\ husbands|kitesurfing\ pass\ benefit\ for\ wives|kitesurfing\ pass\ benefits\ for\ wives|kitesurfing\ pass\ benefit\ for\ grandchildren|kitesurfing\ pass\ benefits\ for\ grandchildren|kitesurfing\ pass\ benefit\ for\ nieces|kitesurfing\ pass\ benefits\ for\ nieces|kitesurfing\ pass\ benefit\ for\ nephews|kitesurfing\ pass\ benefits\ for\ nephews|kitesurfing\ pass\ benefit\ for\ uncles|kitesurfing\ pass\ benefits\ for\ uncles|kitesurfing\ pass\ benefit\ for\ aunts|kitesurfing\ pass\ benefits\ for\ aunts|kitesurfing\ pass\ benefit\ for\ cousins|kitesurfing\ pass\ benefits\ for\ cousins|kitesurfing\ pass\ benefit\ wallet|kitesurfing\ pass\ benefits\ wallet|kitesurfing\ pass\ benefit\ gift|kitesurfing\ pass\ benefits\ gift|kitesurfing\ pass\ benefit\ coupon|kitesurfing\ pass\ benefits\ coupon|kitesurfing\ pass\ benefit\ deal|kitesurfing\ pass\ benefits\ deal|kitesurfing\ pass\ benefit\ credit\ card|kitesurfing\ pass\ benefits\ credit\ card|kitesurfing\ pass\ benefit\ gift\ card|kitesurfing\ pass\ benefits\ gift\ card|kitesurfing\ pass\ benefit\ \$2000|kitesurfing\ pass\ benefits\ \$2000|kitesurfing\ pass\ benefit\ worth\ \$2000|kitesurfing\ pass\ benefits\ worth\ \$2000|kitesurfing\ pass\ benefit\ up\ to\ \$2000|kitesurfing\ pass\ benefits\ up\ to\ \$2000|kitesurfing\ pass\ benefit\ \$325|kitesurfing\ pass\ benefits\ \$325|kitesurfing\ pass\ benefit\ \$375|kitesurfing\ pass\ benefits\ \$375|kitesurfing\ pass\ benefit…|kitesurfing\ pass\ benefits…|kitesurfing\ pass\ benefit\ …|kitesurfing\ pass\ benefits\ …|kitesurfing\ pass\ benefit\-|kitesurfing\ pass\ benefits\-|kitesurfing\ pass\ benefit\ \-|kitesurfing\ pass\ benefits\ \-|kitesurfing\ pass\ benefit–|kitesurfing\ pass\ benefits–|kitesurfing\ pass\ benefit—|kitesurfing\ pass\ benefits—|kitesurfing\ pass\ benefit\ wallet\ for\ employees|kitesurfing\ pass\ benefits\ wallet\ for\ employees|kitesurfing\ pass\ benefit\ wallet\ for\ staff|kitesurfing\ pass\ benefits\ wallet\ for\ staff|kitesurfing\ pass\ benefit\ for\ in\-laws|kitesurfing\ pass\ benefits\ for\ in\-laws|kitesurfing\ pass\ benefit\ for\ stepchildren|kitesurfing\ pass\ benefits\ for\ stepchildren|kitesurfing\ pass\ benefit\ for\ stepkids|kitesurfing\ pass\ benefits\ for\ stepkids|kitesurfing\ pass\ benefit\ for\ foster\ children|kitesurfing\ pass\ benefits\ for\ foster\ children|kitesurfing\ pass\ benefit\ for\ adopted\ children|kitesurfing\ pass\ benefits\ for\ adopted\ children|kitesurfing\ pass\ benefit\ for\ godchildren|kitesurfing\ pass\ benefits\ for\ godchildren|kitesurfing\ pass\ benefit\ for\ grandsons|kitesurfing\ pass\ benefits\ for\ grandsons|kitesurfing\ pass\ benefit\ for\ granddaughters|kitesurfing\ pass\ benefits\ for\ granddaughters|kitesurfing\ pass\ benefit\ for\ great\-grandchildren|kitesurfing\ pass\ benefits\ for\ great\-grandchildren|kitesurfing\ pass\ benefit\ for\ parents\-in\-law|kitesurfing\ pass\ benefits\ for\ parents\-in\-law|kitesurfing\ pass\ benefit\ for\ mothers\-in\-law|kitesurfing\ pass\ benefits\ for\ mothers\-in\-law|kitesurfing\ pass\ benefit\ for\ fathers\-in\-law|kitesurfing\ pass\ benefits\ for\ fathers\-in\-law|kitesurfing\ pass\ benefit\ for\ sisters\-in\-law|kitesurfing\ pass\ benefits\ for\ sisters\-in\-law|kitesurfing\ pass\ benefit\ for\ brothers\-in\-law|kitesurfing\ pass\ benefits\ for\ brothers\-in\-law|kitesurfing\ pass\ benefit\ check|kitesurfing\ pass\ benefits\ check|kitesurfing\ pass\ benefit\ payout|kitesurfing\ pass\ benefits\ payout|kitesurfing\ pass\ benefit\ app|kitesurfing\ pass\ benefits\ app|kitesurfing\ pass\ benefit\ portal|kitesurfing\ pass\ benefits\ portal|kitesurfing\ pass\ benefit\ account|kitesurfing\ pass\ benefits\ account|kitesurfing\ pass\ benefit\ balance|kitesurfing\ pass\ benefits\ balance|kitesurfing\ pass\ benefit\ \$2500|kitesurfing\ pass\ benefits\ \$2500|kitesurfing\ pass\ benefit\ worth\ \$2500|kitesurfing\ pass\ benefits\ worth\ \$2500|kitesurfing\ pass\ benefit\ up\ to\ \$2500|kitesurfing\ pass\ benefits\ up\ to\ \$2500|kitesurfing\ pass\ benefit\ \$100|kitesurfing\ pass\ benefits\ \$100|kitesurfing\ pass\ benefit\ \$425|kitesurfing\ pass\ benefits\ \$425|kitesurfing\ pass\ benefit\ \$475|kitesurfing\ pass\ benefits\ \$475|kitesurfing\ pass\ benefit\ each\ month|kitesurfing\ pass\ benefits\ each\ month|kitesurfing\ pass\ benefit\ every\ month|kitesurfing\ pass\ benefits\ every\ month|kitesurfing\ pass\ benefit\ each\ year|kitesurfing\ pass\ benefits\ each\ year|kitesurfing\ pass\ benefit\ every\ year|kitesurfing\ pass\ benefits\ every\ year|kitesurfing\ pass\ benefit\ each\ week|kitesurfing\ pass\ benefits\ each\ week|kitesurfing\ pass\ benefit\ every\ week|kitesurfing\ pass\ benefits\ every\ week|kitesurfing\ pass\ benefit\ each\ day|kitesurfing\ pass\ benefits\ each\ day|kitesurfing\ pass\ benefit\ every\ day|kitesurfing\ pass\ benefits\ every\ day|kitesurfing\ pass\ benefit\ per\ week|kitesurfing\ pass\ benefits\ per\ week|kitesurfing\ pass\ benefit\ per\ day|kitesurfing\ pass\ benefits\ per\ day|kitesurfing\ pass\ benefit;|kitesurfing\ pass\ benefits;|kitesurfing\ pass\ benefit,|kitesurfing\ pass\ benefits,|kitesurfing\ pass\ benefit\ check\ for\ employees|kitesurfing\ pass\ benefits\ check\ for\ employees|kitesurfing\ pass\ benefit\ account\ for\ staff|kitesurfing\ pass\ benefits\ account\ for\ staff|free\ kitesurfing\ pass\ benefits\ for\ all\ staff|free\ kitesurfing\ pass\ benefit\ for\ all\ employees|free\ kitesurfing\ pass\ benefits\ for\ all\ employees|free\ kitesurfing\ pass\ benefits\ for\ team|free\ kitesurfing\ pass\ benefit\ for\ volunteers|free\ kitesurfing\ pass\ benefits\ for\ volunteers|free\ kitesurfing\ pass\ benefit\ for\ workers|free\ kitesurfing\ pass\ benefits\ for\ workers|free\ kitesurfing\ pass\ benefit\ for\ everyone|free\ kitesurfing\ pass\ benefits\ for\ everyone|free\ kitesurfing\ pass\ benefit\ for\ team\ members|free\ kitesurfing\ pass\ benefits\ for\ team\ members|free\ kitesurfing\ pass\ benefit\ for\ colleagues|free\ kitesurfing\ pass\ benefits\ for\ colleagues|includes\ kitesurfing\ pass\ benefit\ for\ staff|includes\ kitesurfing\ pass\ benefits\ for\ staff|includes\ kitesurfing\ pass\ benefit\ for\ employees|includes\ kitesurfing\ pass\ benefits\ for\ employees|includes\ kitesurfing\ pass\ benefit\ for\ all\ staff|includes\ kitesurfing\ pass\ benefits\ for\ all\ staff|includes\ kitesurfing\ pass\ benefit\ for\ all\ employees|includes\ kitesurfing\ pass\ benefits\ for\ all\ employees|includes\ kitesurfing\ pass\ benefit\ for\ team|includes\ kitesurfing\ pass\ benefits\ for\ team|includes\ kitesurfing\ pass\ benefit\ for\ volunteers|includes\ kitesurfing\ pass\ benefits\ for\ volunteers|includes\ kitesurfing\ pass\ benefit\ for\ workers|includes\ kitesurfing\ pass\ benefits\ for\ workers|includes\ kitesurfing\ pass\ benefit\ for\ everyone|includes\ kitesurfing\ pass\ benefits\ for\ everyone|includes\ kitesurfing\ pass\ benefit\ for\ team\ members|includes\ kitesurfing\ pass\ benefits\ for\ team\ members|includes\ kitesurfing\ pass\ benefit\ for\ colleagues|includes\ kitesurfing\ pass\ benefits\ for\ colleagues|with\ kitesurfing\ pass\ benefit\ for\ staff|with\ kitesurfing\ pass\ benefits\ for\ staff|with\ kitesurfing\ pass\ benefit\ for\ employees|with\ kitesurfing\ pass\ benefits\ for\ employees|with\ kitesurfing\ pass\ benefit\ for\ all\ staff|with\ kitesurfing\ pass\ benefits\ for\ all\ staff|with\ kitesurfing\ pass\ benefit\ for\ all\ employees|with\ kitesurfing\ pass\ benefits\ for\ all\ employees|with\ kitesurfing\ pass\ benefit\ for\ team|with\ kitesurfing\ pass\ benefits\ for\ team|with\ kitesurfing\ pass\ benefit\ for\ volunteers|with\ kitesurfing\ pass\ benefits\ for\ volunteers|with\ kitesurfing\ pass\ benefit\ for\ workers|with\ kitesurfing\ pass\ benefits\ for\ workers|with\ kitesurfing\ pass\ benefit\ for\ everyone|with\ kitesurfing\ pass\ benefits\ for\ everyone|with\ kitesurfing\ pass\ benefit\ for\ team\ members|with\ kitesurfing\ pass\ benefits\ for\ team\ members|with\ kitesurfing\ pass\ benefit\ for\ colleagues|with\ kitesurfing\ pass\ benefits\ for\ colleagues|our\ kitesurfing\ pass\ benefits\ for\ employees|our\ kitesurfing\ pass\ benefit\ for\ all\ staff|our\ kitesurfing\ pass\ benefits\ for\ all\ staff|our\ kitesurfing\ pass\ benefit\ for\ all\ employees|our\ kitesurfing\ pass\ benefits\ for\ all\ employees|our\ kitesurfing\ pass\ benefits\ for\ team|our\ kitesurfing\ pass\ benefit\ for\ volunteers|our\ kitesurfing\ pass\ benefits\ for\ volunteers|our\ kitesurfing\ pass\ benefit\ for\ workers|our\ kitesurfing\ pass\ benefits\ for\ workers|our\ kitesurfing\ pass\ benefit\ for\ everyone|our\ kitesurfing\ pass\ benefits\ for\ everyone|our\ kitesurfing\ pass\ benefit\ for\ team\ members|our\ kitesurfing\ pass\ benefits\ for\ team\ members|our\ kitesurfing\ pass\ benefit\ for\ colleagues|our\ kitesurfing\ pass\ benefits\ for\ colleagues|your\ kitesurfing\ pass\ benefits\ for\ staff|your\ kitesurfing\ pass\ benefit\ for\ employees|your\ kitesurfing\ pass\ benefits\ for\ employees|your\ kitesurfing\ pass\ benefit\ for\ all\ staff|your\ kitesurfing\ pass\ benefits\ for\ all\ staff|your\ kitesurfing\ pass\ benefit\ for\ all\ employees|your\ kitesurfing\ pass\ benefits\ for\ all\ employees|your\ kitesurfing\ pass\ benefit\ for\ team|your\ kitesurfing\ pass\ benefits\ for\ team|your\ kitesurfing\ pass\ benefit\ for\ volunteers|your\ kitesurfing\ pass\ benefits\ for\ volunteers|your\ kitesurfing\ pass\ benefit\ for\ workers|your\ kitesurfing\ pass\ benefits\ for\ workers|your\ kitesurfing\ pass\ benefit\ for\ everyone|your\ kitesurfing\ pass\ benefits\ for\ everyone|your\ kitesurfing\ pass\ benefit\ for\ team\ members|your\ kitesurfing\ pass\ benefits\ for\ team\ members|your\ kitesurfing\ pass\ benefit\ for\ colleagues|your\ kitesurfing\ pass\ benefits\ for\ colleagues|kitesurfing\ pass\ benefit\ for\ widows|kitesurfing\ pass\ benefits\ for\ widows|kitesurfing\ pass\ benefit\ for\ widowers|kitesurfing\ pass\ benefits\ for\ widowers|kitesurfing\ pass\ benefit\ for\ orphans|kitesurfing\ pass\ benefits\ for\ orphans|kitesurfing\ pass\ benefit\ for\ foster\ parents|kitesurfing\ pass\ benefits\ for\ foster\ parents|kitesurfing\ pass\ benefit\ for\ single\ parents|kitesurfing\ pass\ benefits\ for\ single\ parents|kitesurfing\ pass\ benefit\ for\ new\ parents|kitesurfing\ pass\ benefits\ for\ new\ parents|kitesurfing\ pass\ benefit\ for\ expecting\ mothers|kitesurfing\ pass\ benefits\ for\ expecting\ mothers|kitesurfing\ pass\ benefit\ for\ pregnant\ women|kitesurfing\ pass\ benefits\ for\ pregnant\ women|kitesurfing\ pass\ benefit\ helpline|kitesurfing\ pass\ benefits\ helpline|kitesurfing\ pass\ benefit\ hotline|kitesurfing\ pass\ benefits\ hotline|kitesurfing\ pass\ benefit\ center|kitesurfing\ pass\ benefits\ center|kitesurfing\ pass\ benefit\ centre|kitesurfing\ pass\ benefits\ centre|kitesurfing\ pass\ benefit\ office|kitesurfing\ pass\ benefits\ office|kitesurfing\ pass\ benefit\ desk|kitesurfing\ pass\ benefits\ desk|kitesurfing\ pass\ benefit\ line|kitesurfing\ pass\ benefits\ line|kitesurfing\ pass\ benefit\ \$3000|kitesurfing\ pass\ benefits\ \$3000|kitesurfing\ pass\ benefit\ worth\ \$3000|kitesurfing\ pass\ benefits\ worth\ \$3000|kitesurfing\ pass\ benefit\ up\ to\ \$3000|kitesurfing\ pass\ benefits\ up\ to\ \$3000|kitesurfing\ pass\ benefit\ \$525|kitesurfing\ pass\ benefits\ \$525|kitesurfing\ pass\ benefit\ \$575|kitesurfing\ pass\ benefits\ \$575|kitesurfing\ pass\ benefit\ twice\ a\ month|kitesurfing\ pass\ benefits\ twice\ a\ month|kitesurfing\ pass\ benefit\ twice\ a\ year|kitesurfing\ pass\ benefits\ twice\ a\ year|kitesurfing\ pass\ benefit\ once\ a\ month|kitesurfing\ pass\ benefits\ once\ a\ month|kitesurfing\ pass\ benefit\ once\ a\ year|kitesurfing\ pass\ benefits\ once\ a\ year|kitesurfing\ pass\ benefit\.\.|kitesurfing\ pass\ benefits\.\.|free\ kitesurfing\-pass\ benefit|free\ kitesurfing\-pass\ benefits|includes\ kitesurfing\-pass\ benefit|includes\ kitesurfing\-pass\ benefits|with\ kitesurfing\-pass\ benefit|with\ kitesurfing\-pass\ benefits|our\ kitesurfing\-pass\ benefit|our\ kitesurfing\-pass\ benefits|your\ kitesurfing\-pass\ benefit|your\ kitesurfing\-pass\ benefits|a\ kitesurfing\-pass\ benefits|the\ kitesurfing\-pass\ benefit|monthly\ kitesurfing\-pass\ benefit|monthly\ kitesurfing\-pass\ benefits|annual\ kitesurfing\-pass\ benefit|annual\ kitesurfing\-pass\ benefits|generous\ kitesurfing\-pass\ benefit|generous\ kitesurfing\-pass\ benefits|paid\ kitesurfing\-pass\ benefit|paid\ kitesurfing\-pass\ benefits|kitesurfing\-pass\ benefits\ for\ employees|kitesurfing\-pass\ benefits\ for\ all\ staff|kitesurfing\-pass\ benefits\ for\ all\ employees|kitesurfing\-pass\ benefits\ for\ team|kitesurfing\-pass\ benefit\ for\ volunteers|kitesurfing\-pass\ benefits\ for\ volunteers|kitesurfing\-pass\ benefit\ for\ workers|kitesurfing\-pass\ benefits\ for\ workers|kitesurfing\-pass\ benefit\ for\ everyone|kitesurfing\-pass\ benefits\ for\ everyone|kitesurfing\-pass\ benefit\ for\ team\ members|kitesurfing\-pass\ benefits\ for\ team\ members|kitesurfing\-pass\ benefit\ for\ colleagues|kitesurfing\-pass\ benefits\ for\ colleagues|kitesurfing\-pass\ benefit\ for\ contractors|kitesurfing\-pass\ benefits\ for\ contractors|kitesurfing\-pass\ benefit\ for\ interns|kitesurfing\-pass\ benefits\ for\ interns|kitesurfing\-pass\ benefit\ package|kitesurfing\-pass\ benefits\ package|kitesurfing\-pass\ benefit\ scheme|kitesurfing\-pass\ benefits\ scheme|kitesurfing\-pass\ benefit\ policy|kitesurfing\-pass\ benefits\ policy|kitesurfing\-pass\ benefit\ perk|kitesurfing\-pass\ benefits\ perk|kitesurfing\-pass\ benefit\ options|kitesurfing\-pass\ benefits\ options|kitesurfing\ pass\ benefit\ \$3500|kitesurfing\ pass\ benefits\ \$3500|kitesurfing\ pass\ benefit\ worth\ \$3500|kitesurfing\ pass\ benefits\ worth\ \$3500|kitesurfing\ pass\ benefit\ up\ to\ \$3500|kitesurfing\ pass\ benefits\ up\ to\ \$3500|kitesurfing\ pass\ benefit\ \$625|kitesurfing\ pass\ benefits\ \$625|kitesurfing\ pass\ benefit\ \$675|kitesurfing\ pass\ benefits\ \$675|kitesurfing\ pass\ benefit\ for\ stepparents|kitesurfing\ pass\ benefits\ for\ stepparents|kitesurfing\ pass\ benefit\ for\ stepmothers|kitesurfing\ pass\ benefits\ for\ stepmothers|kitesurfing\ pass\ benefit\ for\ stepfathers|kitesurfing\ pass\ benefits\ for\ stepfathers|kitesurfing\ pass\ benefit\ for\ godparents|kitesurfing\ pass\ benefits\ for\ godparents|kitesurfing\ pass\ benefit\ for\ godmothers|kitesurfing\ pass\ benefits\ for\ godmothers|kitesurfing\ pass\ benefit\ for\ godfathers|kitesurfing\ pass\ benefits\ for\ godfathers|kitesurfing\ pass\ benefit\ for\ boyfriends|kitesurfing\ pass\ benefits\ for\ boyfriends|kitesurfing\ pass\ benefit\ for\ girlfriends|kitesurfing\ pass\ benefits\ for\ girlfriends|kitesurfing\ pass\ benefit\ marketplace|kitesurfing\ pass\ benefits\ marketplace|kitesurfing\ pass\ benefit\ store|kitesurfing\ pass\ benefits\ store|kitesurfing\ pass\ benefit\ shop|kitesurfing\ pass\ benefits\ shop|kitesurfing\ pass\ benefit\ catalog|kitesurfing\ pass\ benefits\ catalog|kitesurfing\ pass\ benefit\ catalogue|kitesurfing\ pass\ benefits\ catalogue|kitesurfing\ pass\ benefit\ directory|kitesurfing\ pass\ benefits\ directory|kitesurfing\ pass\ benefit\ guide|kitesurfing\ pass\ benefits\ guide|kitesurfing\ pass\ benefit\ handbook|kitesurfing\ pass\ benefits\ handbook|kitesurfing\ pass\ benefit\ every\ other\ month|kitesurfing\ pass\ benefits\ every\ other\ month|kitesurfing\ pass\ benefit\ every\ other\ year|kitesurfing\ pass\ benefits\ every\ other\ year|kitesurfing\ pass\ benefit\ every\ other\ week|kitesurfing\ pass\ benefits\ every\ other\ week|kitesurfing\ pass\ benefit\ twice\ weekly|kitesurfing\ pass\ benefits\ twice\ weekly|kitesurfing\ pass\ benefit\ twice\ monthly|kitesurfing\ pass\ benefits\ twice\ monthly|kitesurfing\ pass\ benefit\ twice\ yearly|kitesurfing\ pass\ benefits\ twice\ yearly|kitesurfing\ pass\ benefit\ once\ weekly|kitesurfing\ pass\ benefits\ once\ weekly|kitesurfing\ pass\ benefits\.\.\.|"kitesurfing\ pass\ benefit"|"kitesurfing\ pass\ benefits"|'kitesurfing\ pass\ benefit'|'kitesurfing\ pass\ benefits'|“kitesurfing\ pass\ benefit”|“kitesurfing\ pass\ benefits”|‘kitesurfing\ pass\ benefit’|‘kitesurfing\ pass\ benefits’|\[kitesurfing\ pass\ benefit\]|\[kitesurfing\ pass\ benefits\]|\{kitesurfing\ pass\ benefit\}|\{kitesurfing\ pass\ benefits\}|«kitesurfing\ pass\ benefit»|«kitesurfing\ pass\ benefits»|\(kitesurfing\ pass\ benefit|\(kitesurfing\ pass\ benefits|\[kitesurfing\ pass\ benefit|\[kitesurfing\ pass\ benefits|kitesurfing​\ pass\ benefit|kitesurfing​\ pass\ benefits|kitesurfing\ pass\ bene​fit|kitesurfing\ pass\ bene​fits|kitesurfing‌\ pass\ benefit|kitesurfing‌\ pass\ benefits|kitesurfing\ pass\ bene‌fit|kitesurfing\ pass\ bene‌fits|kitesurfing‍\ pass\ benefit|kitesurfing‍\ pass\ benefits|kitesurfing\ pass\ bene‍fit|kitesurfing\ pass\ bene‍fits|kitesurfing­\ pass\ benefit|kitesurfing­\ pass\ benefits|kitesurfing\ pass\ bene­fit|kitesurfing\ pass\ bene­fits|kitesurfing⁠\ pass\ benefit|kitesurfing⁠\ pass\ benefits|kitesurfing\ pass\ bene⁠fit|kitesurfing\ pass\ bene⁠fits|kitesurfing﻿\ pass\ benefit|kitesurfing﻿\ pass\ benefits|kitesurfing\ pass\ bene﻿fit|kitesurfing\ pass\ bene﻿fits|kitesurfing\ pass\ benefit\ \&\ perks|kitesurfing\ pass\ benefits\ \&\ perks|kitesurfing\ pass\ benefit\ \+\ perks|kitesurfing\ pass\ benefits\ \+\ perks|kitesurfing\ pass\ benefit\ \&\ benefits|kitesurfing\ pass\ benefits\ \&\ benefits|kitesurfing\ pass\ benefit\ \+\ benefits|kitesurfing\ pass\ benefits\ \+\ benefits|kitesurfing\ pass\ benefit\ \&\ extras|kitesurfing\ pass\ benefits\ \&\ extras|kitesurfing\ pass\ benefit\ \+\ extras|kitesurfing\ pass\ benefits\ \+\ extras|plus\ kitesurfing\ pass\ benefit|plus\ kitesurfing\ pass\ benefits|plus\ kitesurfing\ pass\ benefit\ program|plus\ kitesurfing\ pass\ benefits\ program|also\ kitesurfing\ pass\ benefit|also\ kitesurfing\ pass\ benefits|also\ kitesurfing\ pass\ benefit\ program|also\ kitesurfing\ pass\ benefits\ program|our\ kitesurfing\ pass\ benefit\ scheme|our\ kitesurfing\ pass\ benefits\ scheme|our\ kitesurfing\ pass\ benefit\ perk|our\ kitesurfing\ pass\ benefits\ perk|your\ kitesurfing\ pass\ benefits\ program|your\ kitesurfing\ pass\ benefits\ plan|your\ kitesurfing\ pass\ benefit\ package|your\ kitesurfing\ pass\ benefits\ package|your\ kitesurfing\ pass\ benefit\ scheme|your\ kitesurfing\ pass\ benefits\ scheme|your\ kitesurfing\ pass\ benefit\ perk|your\ kitesurfing\ pass\ benefits\ perk|the\ kitesurfing\ pass\ benefits\ program|the\ kitesurfing\ pass\ benefits\ scheme|the\ kitesurfing\ pass\ benefits\ perk|a\ kitesurfing\ pass\ benefits\ scheme|a\ kitesurfing\ pass\ benefits\ perk|free\ kitesurfing\ pass\ benefit\ package|free\ kitesurfing\ pass\ benefits\ package|free\ kitesurfing\ pass\ benefit\ scheme|free\ kitesurfing\ pass\ benefits\ scheme|free\ kitesurfing\ pass\ benefit\ perk|free\ kitesurfing\ pass\ benefits\ perk|staff\ kitesurfing\ pass\ benefits\ program|staff\ kitesurfing\ pass\ benefit\ plan|staff\ kitesurfing\ pass\ benefits\ plan|staff\ kitesurfing\ pass\ benefit\ package|staff\ kitesurfing\ pass\ benefits\ package|staff\ kitesurfing\ pass\ benefit\ scheme|staff\ kitesurfing\ pass\ benefits\ scheme|staff\ kitesurfing\ pass\ benefit\ perk|staff\ kitesurfing\ pass\ benefits\ perk|employee\ kitesurfing\ pass\ benefits\ plan|employee\ kitesurfing\ pass\ benefit\ package|employee\ kitesurfing\ pass\ benefits\ package|employee\ kitesurfing\ pass\ benefit\ scheme|employee\ kitesurfing\ pass\ benefits\ scheme|employee\ kitesurfing\ pass\ benefit\ perk|employee\ kitesurfing\ pass\ benefits\ perk|monthly\ kitesurfing\ pass\ benefit\ scheme|monthly\ kitesurfing\ pass\ benefits\ scheme|monthly\ kitesurfing\ pass\ benefit\ perk|monthly\ kitesurfing\ pass\ benefits\ perk|annual\ kitesurfing\ pass\ benefits\ program|annual\ kitesurfing\ pass\ benefits\ plan|annual\ kitesurfing\ pass\ benefits\ package|annual\ kitesurfing\ pass\ benefit\ scheme|annual\ kitesurfing\ pass\ benefits\ scheme|annual\ kitesurfing\ pass\ benefit\ perk|annual\ kitesurfing\ pass\ benefits\ perk|generous\ kitesurfing\ pass\ benefits\ plan|generous\ kitesurfing\ pass\ benefits\ package|generous\ kitesurfing\ pass\ benefit\ scheme|generous\ kitesurfing\ pass\ benefits\ scheme|generous\ kitesurfing\ pass\ benefit\ perk|generous\ kitesurfing\ pass\ benefits\ perk|paid\ kitesurfing\ pass\ benefit\ program|paid\ kitesurfing\ pass\ benefits\ program|paid\ kitesurfing\ pass\ benefit\ plan|paid\ kitesurfing\ pass\ benefits\ plan|paid\ kitesurfing\ pass\ benefit\ package|paid\ kitesurfing\ pass\ benefits\ package|paid\ kitesurfing\ pass\ benefit\ scheme|paid\ kitesurfing\ pass\ benefits\ scheme|paid\ kitesurfing\ pass\ benefit\ perk|paid\ kitesurfing\ pass\ benefits\ perk|includes\ kitesurfing\ pass\ benefit\ program|includes\ kitesurfing\ pass\ benefits\ program|includes\ kitesurfing\ pass\ benefit\ plan|includes\ kitesurfing\ pass\ benefits\ plan|includes\ kitesurfing\ pass\ benefit\ package|includes\ kitesurfing\ pass\ benefits\ package|includes\ kitesurfing\ pass\ benefit\ scheme|includes\ kitesurfing\ pass\ benefits\ scheme|includes\ kitesurfing\ pass\ benefit\ perk|includes\ kitesurfing\ pass\ benefits\ perk|with\ kitesurfing\ pass\ benefit\ program|with\ kitesurfing\ pass\ benefits\ program|with\ kitesurfing\ pass\ benefit\ plan|with\ kitesurfing\ pass\ benefits\ plan|with\ kitesurfing\ pass\ benefit\ package|with\ kitesurfing\ pass\ benefits\ package|with\ kitesurfing\ pass\ benefit\ scheme|with\ kitesurfing\ pass\ benefits\ scheme|with\ kitesurfing\ pass\ benefit\ perk|with\ kitesurfing\ pass\ benefits\ perk|kitesurfing\ pass\ benefit\ for\ fiances|kitesurfing\ pass\ benefits\ for\ fiances|kitesurfing\ pass\ benefit\ for\ fiancees|kitesurfing\ pass\ benefits\ for\ fiancees|kitesurfing\ pass\ benefit\ for\ roommates|kitesurfing\ pass\ benefits\ for\ roommates|kitesurfing\ pass\ benefit\ for\ housemates|kitesurfing\ pass\ benefits\ for\ housemates|kitesurfing\ pass\ benefit\ for\ neighbors|kitesurfing\ pass\ benefits\ for\ neighbors|kitesurfing\ pass\ benefit\ for\ neighbours|kitesurfing\ pass\ benefits\ for\ neighbours|kitesurfing\ pass\ benefit\ for\ guests|kitesurfing\ pass\ benefits\ for\ guests|kitesurfing\ pass\ benefit\ for\ visitors|kitesurfing\ pass\ benefits\ for\ visitors|kitesurfing\ pass\ benefit\ lounge|kitesurfing\ pass\ benefits\ lounge|kitesurfing\ pass\ benefit\ room|kitesurfing\ pass\ benefits\ room|kitesurfing\ pass\ benefit\ space|kitesurfing\ pass\ benefits\ space|kitesurfing\ pass\ benefit\ area|kitesurfing\ pass\ benefits\ area|kitesurfing\ pass\ benefit\ zone|kitesurfing\ pass\ benefits\ zone|kitesurfing\ pass\ benefit\ corner|kitesurfing\ pass\ benefits\ corner|kitesurfing\ pass\ benefit\ hub|kitesurfing\ pass\ benefits\ hub|kitesurfing\ pass\ benefit\ club|kitesurfing\ pass\ benefits\ club|kitesurfing\ pass\ benefit\ \$4000|kitesurfing\ pass\ benefits\ \$4000|kitesurfing\ pass\ benefit\ worth\ \$4000|kitesurfing\ pass\ benefits\ worth\ \$4000|kitesurfing\ pass\ benefit\ up\ to\ \$4000|kitesurfing\ pass\ benefits\ up\ to\ \$4000|kitesurfing\ pass\ benefit\ \$725|kitesurfing\ pass\ benefits\ \$725|kitesurfing\ pass\ benefit\ \$775|kitesurfing\ pass\ benefits\ \$775|kitesurfing\ pass\ benefit\ every\ fortnight|kitesurfing\ pass\ benefits\ every\ fortnight|kitesurfing\ pass\ benefit\ fortnightly|kitesurfing\ pass\ benefits\ fortnightly|kitesurfing\ pass\ benefit\ biweekly|kitesurfing\ pass\ benefits\ biweekly|kitesurfing\ pass\ benefit\ every\ two\ weeks|kitesurfing\ pass\ benefits\ every\ two\ weeks|kitesurfing\ pass\ benefit\ every\ two\ months|kitesurfing\ pass\ benefits\ every\ two\ months|kitesurfing\ pass\ benefit\~|kitesurfing\ pass\ benefits\~|kitesurfing\ pass\ benefit\*|kitesurfing\ pass\ benefits\*|kitesurfing\ pass\ benefit\ for\ landlords|kitesurfing\ pass\ benefits\ for\ landlords|kitesurfing\ pass\ benefit\ for\ landladies|kitesurfing\ pass\ benefits\ for\ landladies|kitesurfing\ pass\ benefit\ for\ tenants|kitesurfing\ pass\ benefits\ for\ tenants|kitesurfing\ pass\ benefit\ for\ renters|kitesurfing\ pass\ benefits\ for\ renters|kitesurfing\ pass\ benefit\ for\ homeowners|kitesurfing\ pass\ benefits\ for\ homeowners|kitesurfing\ pass\ benefit\ for\ residents|kitesurfing\ pass\ benefits\ for\ residents|kitesurfing\ pass\ benefit\ for\ occupants|kitesurfing\ pass\ benefits\ for\ occupants|kitesurfing\ pass\ benefit\ for\ dwellers|kitesurfing\ pass\ benefits\ for\ dwellers|kitesurfing\ pass\ benefit\ for\ lodgers|kitesurfing\ pass\ benefits\ for\ lodgers|kitesurfing\ pass\ benefit\ for\ boarders|kitesurfing\ pass\ benefits\ for\ boarders|kitesurfing\ pass\ benefit\ arena|kitesurfing\ pass\ benefits\ arena|kitesurfing\ pass\ benefit\ stadium|kitesurfing\ pass\ benefits\ stadium|kitesurfing\ pass\ benefit\ venue|kitesurfing\ pass\ benefits\ venue|kitesurfing\ pass\ benefit\ campus|kitesurfing\ pass\ benefits\ campus|kitesurfing\ pass\ benefit\ facility|kitesurfing\ pass\ benefits\ facility|kitesurfing\ pass\ benefit\ complex|kitesurfing\ pass\ benefits\ complex|kitesurfing\ pass\ benefit\ pavilion|kitesurfing\ pass\ benefits\ pavilion|kitesurfing\ pass\ benefit\ terrace|kitesurfing\ pass\ benefits\ terrace|kitesurfing\ pass\ benefit\ balcony|kitesurfing\ pass\ benefits\ balcony|kitesurfing\ pass\ benefit\ deck|kitesurfing\ pass\ benefits\ deck|kitesurfing\ pass\ benefit\ patio|kitesurfing\ pass\ benefits\ patio|kitesurfing\ pass\ benefit\ \$4500|kitesurfing\ pass\ benefits\ \$4500|kitesurfing\ pass\ benefit\ worth\ \$4500|kitesurfing\ pass\ benefits\ worth\ \$4500|kitesurfing\ pass\ benefit\ up\ to\ \$4500|kitesurfing\ pass\ benefits\ up\ to\ \$4500|kitesurfing\ pass\ benefit\ \$825|kitesurfing\ pass\ benefits\ \$825|kitesurfing\ pass\ benefit\ \$875|kitesurfing\ pass\ benefits\ \$875|kitesurfing\ pass\ benefit\ each\ quarter|kitesurfing\ pass\ benefits\ each\ quarter|kitesurfing\ pass\ benefit\ per\ quarter|kitesurfing\ pass\ benefits\ per\ quarter|kitesurfing\ pass\ benefit\ every\ semester|kitesurfing\ pass\ benefits\ every\ semester|kitesurfing\ pass\ benefit\ each\ semester|kitesurfing\ pass\ benefits\ each\ semester|kitesurfing\ pass\ benefit\ per\ semester|kitesurfing\ pass\ benefits\ per\ semester|kitesurfing\ pass\ benefit\ every\ trimester|kitesurfing\ pass\ benefits\ every\ trimester|kitesurfing\ pass\ benefit\^|kitesurfing\ pass\ benefits\^|kitesurfing\ pass\ benefit\#|kitesurfing\ pass\ benefits\#|kitesurfing\ pass\ benefit@|kitesurfing\ pass\ benefits@|•kitesurfing\ pass\ benefit|•kitesurfing\ pass\ benefits|\*\ kitesurfing\ pass\ benefit|\*\ kitesurfing\ pass\ benefits|>\ kitesurfing\ pass\ benefit|>\ kitesurfing\ pass\ benefits|—\ kitesurfing\ pass\ benefit|—\ kitesurfing\ pass\ benefits|–\ kitesurfing\ pass\ benefit|–\ kitesurfing\ pass\ benefits|enjoy\ kitesurfing\ pass\ benefit|enjoy\ kitesurfing\ pass\ benefits|enjoy\ kitesurfing\ pass\ benefit\ program|enjoy\ kitesurfing\ pass\ benefits\ program|get\ kitesurfing\ pass\ benefit|get\ kitesurfing\ pass\ benefits|get\ kitesurfing\ pass\ benefit\ program|get\ kitesurfing\ pass\ benefits\ program|receive\ kitesurfing\ pass\ benefit|receive\ kitesurfing\ pass\ benefits|receive\ kitesurfing\ pass\ benefit\ program|receive\ kitesurfing\ pass\ benefits\ program|offering\ kitesurfing\ pass\ benefit|offering\ kitesurfing\ pass\ benefits|offering\ kitesurfing\ pass\ benefit\ program|offering\ kitesurfing\ pass\ benefits\ program|providing\ kitesurfing\ pass\ benefit|providing\ kitesurfing\ pass\ benefits|providing\ kitesurfing\ pass\ benefit\ program|providing\ kitesurfing\ pass\ benefits\ program|featuring\ kitesurfing\ pass\ benefit|featuring\ kitesurfing\ pass\ benefits|featuring\ kitesurfing\ pass\ benefit\ program|featuring\ kitesurfing\ pass\ benefits\ program|kitesurfing\ pass\ benefit\ \&\ rewards|kitesurfing\ pass\ benefits\ \&\ rewards|kitesurfing\ pass\ benefit\ \+\ rewards|kitesurfing\ pass\ benefits\ \+\ rewards|kitesurfing\ pass\ benefit\ \&\ savings|kitesurfing\ pass\ benefits\ \&\ savings|kitesurfing\ pass\ benefit\ \+\ savings|kitesurfing\ pass\ benefits\ \+\ savings|kitesurfing\ pass\ benefit\ \&\ discounts|kitesurfing\ pass\ benefits\ \&\ discounts|kitesurfing\ pass\ benefit\ \+\ discounts|kitesurfing\ pass\ benefits\ \+\ discounts|‹kitesurfing\ pass\ benefit›|‹kitesurfing\ pass\ benefits›|„kitesurfing\ pass\ benefit“|„kitesurfing\ pass\ benefits“|〈kitesurfing\ pass\ benefit〉|〈kitesurfing\ pass\ benefits〉|​kitesurfing\ pass\ benefit|​kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit​|kitesurfing\ pass\ benefits​|⁠kitesurfing\ pass\ benefit|⁠kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit⁠|kitesurfing\ pass\ benefits⁠|﻿kitesurfing\ pass\ benefit|﻿kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit﻿|kitesurfing\ pass\ benefits﻿|great\ kitesurfing\ pass\ benefit|great\ kitesurfing\ pass\ benefits|great\ kitesurfing\ pass\ benefit\ program|discounted\ kitesurfing\ pass\ benefit|discounted\ kitesurfing\ pass\ benefits|discounted\ kitesurfing\ pass\ benefit\ program|employer\-paid\ kitesurfing\ pass\ benefit|employer\-paid\ kitesurfing\ pass\ benefits|employer\-paid\ kitesurfing\ pass\ benefit\ program|company\-paid\ kitesurfing\ pass\ benefit|company\-paid\ kitesurfing\ pass\ benefits|company\-paid\ kitesurfing\ pass\ benefit\ program|exclusive\ kitesurfing\ pass\ benefit|exclusive\ kitesurfing\ pass\ benefits|exclusive\ kitesurfing\ pass\ benefit\ program|premium\ kitesurfing\ pass\ benefit|premium\ kitesurfing\ pass\ benefits|premium\ kitesurfing\ pass\ benefit\ program|kitesurfing\ pass\ benefit\ after\ probation|kitesurfing\ pass\ benefits\ after\ probation|kitesurfing\ pass\ benefit\ for\ part\-time\ employees|kitesurfing\ pass\ benefits\ for\ part\-time\ employees|kitesurfing\ pass\ benefit\ for\ full\-time\ employees|kitesurfing\ pass\ benefits\ for\ full\-time\ employees|kitesurfing\ pass\ benefit\?\?|kitesurfing\ pass\ benefits\?\?|kitesurfing\ pass\ benefits!\?|kitesurfing\ pass\ benefit\ for\ customers|kitesurfing\ pass\ benefits\ for\ customers|kitesurfing\ pass\ benefit\ for\ clients|kitesurfing\ pass\ benefits\ for\ clients|kitesurfing\ pass\ benefits\ for\ members|kitesurfing\ pass\ benefit\ for\ subscribers|kitesurfing\ pass\ benefits\ for\ subscribers|kitesurfing\ pass\ benefit\ for\ patrons|kitesurfing\ pass\ benefits\ for\ patrons|kitesurfing\ pass\ benefit\ for\ shoppers|kitesurfing\ pass\ benefits\ for\ shoppers|kitesurfing\ pass\ benefit\ for\ buyers|kitesurfing\ pass\ benefits\ for\ buyers|kitesurfing\ pass\ benefit\ for\ users|kitesurfing\ pass\ benefits\ for\ users|kitesurfing\ pass\ benefit\ studio|kitesurfing\ pass\ benefits\ studio|kitesurfing\ pass\ benefit\ gymnasium|kitesurfing\ pass\ benefits\ gymnasium|kitesurfing\ pass\ benefit\ courtyard|kitesurfing\ pass\ benefits\ courtyard|kitesurfing\ pass\ benefit\ garden|kitesurfing\ pass\ benefits\ garden|kitesurfing\ pass\ benefit\ rooftop|kitesurfing\ pass\ benefits\ rooftop|kitesurfing\ pass\ benefit\ clubhouse|kitesurfing\ pass\ benefits\ clubhouse|kitesurfing\ pass\ benefit\ lodge|kitesurfing\ pass\ benefits\ lodge|kitesurfing\ pass\ benefit\ resort|kitesurfing\ pass\ benefits\ resort|kitesurfing\ pass\ benefit\ \$5000|kitesurfing\ pass\ benefits\ \$5000|kitesurfing\ pass\ benefit\ worth\ \$5000|kitesurfing\ pass\ benefits\ worth\ \$5000|kitesurfing\ pass\ benefit\ up\ to\ \$5000|kitesurfing\ pass\ benefits\ up\ to\ \$5000|kitesurfing\ pass\ benefit\ \$925|kitesurfing\ pass\ benefits\ \$925|kitesurfing\ pass\ benefit\ \$975|kitesurfing\ pass\ benefits\ \$975|kitesurfing\ pass\ benefit\ per\ annum|kitesurfing\ pass\ benefits\ per\ annum|kitesurfing\ pass\ benefit\ each\ trimester|kitesurfing\ pass\ benefits\ each\ trimester|kitesurfing\ pass\ benefit\ per\ trimester|kitesurfing\ pass\ benefits\ per\ trimester|kitesurfing\ pass\ benefit\ every\ academic\ year|kitesurfing\ pass\ benefits\ every\ academic\ year|kitesurfing\ pass\ benefit\ each\ academic\ year|kitesurfing\ pass\ benefits\ each\ academic\ year|claim\ kitesurfing\ pass\ benefit|claim\ kitesurfing\ pass\ benefits|redeem\ kitesurfing\ pass\ benefit|redeem\ kitesurfing\ pass\ benefits|unlock\ kitesurfing\ pass\ benefit|unlock\ kitesurfing\ pass\ benefits|access\ kitesurfing\ pass\ benefit|access\ kitesurfing\ pass\ benefits|explore\ kitesurfing\ pass\ benefit|explore\ kitesurfing\ pass\ benefits|discover\ kitesurfing\ pass\ benefit|discover\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ \&\ bonuses|kitesurfing\ pass\ benefits\ \&\ bonuses|kitesurfing\ pass\ benefit\ \+\ bonuses|kitesurfing\ pass\ benefits\ \+\ bonuses|kitesurfing\ pass\ benefit\ \&\ offers|kitesurfing\ pass\ benefits\ \&\ offers|kitesurfing\ pass\ benefit\ \+\ offers|kitesurfing\ pass\ benefits\ \+\ offers|kitesurfing\ pass\ benefit\ \&\ deals|kitesurfing\ pass\ benefits\ \&\ deals|kitesurfing\ pass\ benefit\ \+\ deals|kitesurfing\ pass\ benefits\ \+\ deals|《kitesurfing\ pass\ benefit》|《kitesurfing\ pass\ benefits》|「kitesurfing\ pass\ benefit」|「kitesurfing\ pass\ benefits」|【kitesurfing\ pass\ benefit】|【kitesurfing\ pass\ benefits】|kitesurfing\ pass\ benefit%|kitesurfing\ pass\ benefits%|amazing\ kitesurfing\ pass\ benefit|amazing\ kitesurfing\ pass\ benefits|amazing\ kitesurfing\ pass\ benefit\ program|wonderful\ kitesurfing\ pass\ benefit|wonderful\ kitesurfing\ pass\ benefits|wonderful\ kitesurfing\ pass\ benefit\ program|outstanding\ kitesurfing\ pass\ benefit|outstanding\ kitesurfing\ pass\ benefits|outstanding\ kitesurfing\ pass\ benefit\ program|exceptional\ kitesurfing\ pass\ benefit|exceptional\ kitesurfing\ pass\ benefits|exceptional\ kitesurfing\ pass\ benefit\ program|special\ kitesurfing\ pass\ benefit|special\ kitesurfing\ pass\ benefits|special\ kitesurfing\ pass\ benefit\ program|unique\ kitesurfing\ pass\ benefit|unique\ kitesurfing\ pass\ benefits|unique\ kitesurfing\ pass\ benefit\ program|\$200\ kitesurfing\ pass\ benefit|\$200\ kitesurfing\ pass\ benefits|\$500\ kitesurfing\ pass\ benefit|\$500\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ up\ to\ \$500|kitesurfing\ pass\ benefits\ up\ to\ \$500|kitesurfing\ pass\ benefit\ on\ fridays|kitesurfing\ pass\ benefits\ on\ fridays|kitesurfing\ pass\ benefit\ on\ weekends|kitesurfing\ pass\ benefits\ on\ weekends|kitesurfing\ pass\ benefit\ every\ friday|kitesurfing\ pass\ benefit\ each\ friday|kitesurfing\ pass\ benefit\ for\ athletes|kitesurfing\ pass\ benefits\ for\ athletes|kitesurfing\ pass\ benefit\ for\ players|kitesurfing\ pass\ benefits\ for\ players|kitesurfing\ pass\ benefit\ for\ coaches|kitesurfing\ pass\ benefits\ for\ coaches|kitesurfing\ pass\ benefit\ for\ referees|kitesurfing\ pass\ benefits\ for\ referees|kitesurfing\ pass\ benefit\ for\ spectators|kitesurfing\ pass\ benefits\ for\ spectators|kitesurfing\ pass\ benefit\ for\ fans|kitesurfing\ pass\ benefits\ for\ fans|kitesurfing\ pass\ benefit\ for\ supporters|kitesurfing\ pass\ benefits\ for\ supporters|kitesurfing\ pass\ benefit\ field|kitesurfing\ pass\ benefits\ field|kitesurfing\ pass\ benefit\ court|kitesurfing\ pass\ benefits\ court|kitesurfing\ pass\ benefit\ pitch|kitesurfing\ pass\ benefits\ pitch|kitesurfing\ pass\ benefit\ rink|kitesurfing\ pass\ benefits\ rink|kitesurfing\ pass\ benefit\ pool|kitesurfing\ pass\ benefits\ pool|kitesurfing\ pass\ benefit\ track|kitesurfing\ pass\ benefits\ track|kitesurfing\ pass\ benefit\ trail|kitesurfing\ pass\ benefits\ trail|kitesurfing\ pass\ benefit\ beach|kitesurfing\ pass\ benefits\ beach|kitesurfing\ pass\ benefit\ \$5500|kitesurfing\ pass\ benefits\ \$5500|kitesurfing\ pass\ benefit\ worth\ \$5500|kitesurfing\ pass\ benefits\ worth\ \$5500|kitesurfing\ pass\ benefit\ up\ to\ \$5500|kitesurfing\ pass\ benefits\ up\ to\ \$5500|kitesurfing\ pass\ benefit\ \$1025|kitesurfing\ pass\ benefits\ \$1025|kitesurfing\ pass\ benefit\ \$1075|kitesurfing\ pass\ benefits\ \$1075|kitesurfing\ pass\ benefit\ each\ season|kitesurfing\ pass\ benefits\ each\ season|kitesurfing\ pass\ benefit\ per\ season|kitesurfing\ pass\ benefits\ per\ season|kitesurfing\ pass\ benefit\ every\ term|kitesurfing\ pass\ benefits\ every\ term|kitesurfing\ pass\ benefit\ each\ term|kitesurfing\ pass\ benefits\ each\ term|kitesurfing\ pass\ benefit\ per\ term|kitesurfing\ pass\ benefits\ per\ term|join\ kitesurfing\ pass\ benefit|join\ kitesurfing\ pass\ benefits|try\ kitesurfing\ pass\ benefit|try\ kitesurfing\ pass\ benefits|book\ kitesurfing\ pass\ benefit|book\ kitesurfing\ pass\ benefits|reserve\ kitesurfing\ pass\ benefit|reserve\ kitesurfing\ pass\ benefits|schedule\ kitesurfing\ pass\ benefit|schedule\ kitesurfing\ pass\ benefits|attend\ kitesurfing\ pass\ benefit|attend\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefit\ \&\ prizes|kitesurfing\ pass\ benefits\ \&\ prizes|kitesurfing\ pass\ benefit\ \+\ prizes|kitesurfing\ pass\ benefits\ \+\ prizes|kitesurfing\ pass\ benefit\ \&\ gifts|kitesurfing\ pass\ benefits\ \&\ gifts|kitesurfing\ pass\ benefit\ \+\ gifts|kitesurfing\ pass\ benefits\ \+\ gifts|kitesurfing\ pass\ benefit\ \&\ treats|kitesurfing\ pass\ benefits\ \&\ treats|kitesurfing\ pass\ benefit\ \+\ treats|kitesurfing\ pass\ benefits\ \+\ treats|〔kitesurfing\ pass\ benefit〕|〔kitesurfing\ pass\ benefits〕|『kitesurfing\ pass\ benefit』|『kitesurfing\ pass\ benefits』|kitesurfing\ pass\ benefit_|kitesurfing\ pass\ benefits_|kitesurfing\ pass\ benefit>|kitesurfing\ pass\ benefits>|our\ weekly\ kitesurfing\ pass\ benefit|our\ weekly\ kitesurfing\ pass\ benefits|our\ monthly\ kitesurfing\ pass\ benefit|our\ monthly\ kitesurfing\ pass\ benefits|kitesurfing\ pass\ benefits\ of\ \$75|weekly\ kitesurfing\ pass\ benefits\ package|kitesurfing\ pass\ benefit\ for\ casual\ staff|kitesurfing\ pass\ benefits\ for\ casual\ staff|kitesurfing\ pass\ benefit\ for\ agency\ staff|kitesurfing\ pass\ benefits\ for\ agency\ staff|kitesurfing\ pass\ benefit\ for\ associates|kitesurfing\ pass\ benefits\ for\ associates|kitesurfing\ pass\ benefit\ for\ consultants|kitesurfing\ pass\ benefits\ for\ consultants|kitesurfing\ pass\ benefit\ for\ bar\ staff|kitesurfing\ pass\ benefits\ for\ bar\ staff|kitesurfing\ pass\ benefit\ for\ leadership|kitesurfing\ pass\ benefits\ for\ leadership|kitesurfing\ pass\ benefit\ for\ supervisors|kitesurfing\ pass\ benefits\ for\ supervisors|kitesurfing\ pass\ benefit\ of\ 200\ dollars|kitesurfing\ pass\ benefits\ of\ 200\ dollars|kitesurfing\ pass\ benefit\ for\ employees\ only|kitesurfing\ pass\ benefits\ for\ employees\ only|kitesurfing\ pass\ benefit\ up\ to\ \$50|kitesurfing\ pass\ benefits\ up\ to\ \$50|kitesurfing\ pass\ benefit\ \$50|kitesurfing\ pass\ benefits\ \$50|kitesurfing\ pass\ benefit\ \-\ free|kitesurfing\ pass\ benefits\ \-\ free|kitesurfing\ pass\ benefit\ starting\ now|kitesurfing\ pass\ benefits\ starting\ now|unlimited\ kitesurfing\ pass\ benefit|unlimited\ kitesurfing\ pass\ benefits|unlimited\ kitesurfing\ pass\ benefit\ program|full\ kitesurfing\ pass\ benefit|full\ kitesurfing\ pass\ benefits|full\ kitesurfing\ pass\ benefit\ program|comprehensive\ kitesurfing\ pass\ benefit|comprehensive\ kitesurfing\ pass\ benefits|comprehensive\ kitesurfing\ pass\ benefit\ program|onsite\ kitesurfing\ pass\ benefit|onsite\ kitesurfing\ pass\ benefits|onsite\ kitesurfing\ pass\ benefit\ program|on\-site\ kitesurfing\ pass\ benefit|on\-site\ kitesurfing\ pass\ benefits|on\-site\ kitesurfing\ pass\ benefit\ program|kitesurfing\ pass\ benefit\ programme|kitesurfing\ pass\ benefits\ programme|kitesurfing\ pass\ benefit\ programmes|kitesurfing\ pass\ benefit\ \(annual\)|kitesurfing\ pass\ benefits\ \(annual\)|kitesurfing\ pass\ benefit\ covered|kitesurfing\ pass\ benefits\ covered|kitesurfing\ pass\ benefit\ upon\ joining|kitesurfing\ pass\ benefits\ upon\ joining|kitesurfing\ pass\ benefit\ on\ joining|kitesurfing\ pass\ benefit\ when\ you\ join|kitesurfing\ pass\ benefit\ program:|kitesurfing\ pass\ benefit\ program\?|kitesurfing\ pass\ benefits\ program:|\*\*kitesurfing\ pass\ benefit\ program\*\*|\*kitesurfing\ pass\ benefit\ program\*|kitesurfing\ pass\ benefit\ deals|kitesurfing\ pass\ benefit\ offers|kitesurfing\ pass\ benefits\ deals|kitesurfing\ pass\ benefits\ offers|kitesurfing\ pass\ benefit\ included\?|kitesurfing\ pass\ benefits\ included\?|kitesurfing\ passes\ benefit|kitesurfing\ passes\ benefits|kitesurfing\ pass\ benefit\ guaranteed|kitesurfing\ pass\ benefits\ guaranteed|kitesurfing\ pass\ benefit\ on\ us|kitesurfing\ pass\ benefits\ on\ us|kitesurfing\ pass\ benefit\ too|kitesurfing\ pass\ benefits\ too|kitesurfing\ pass\ benefit\ in\ pay|kitesurfing\ pass\ benefits\ in\ pay|kitesurfing\ pass\ benefit\ \(level\ 2\)|kitesurfing\ pass\ benefits\ \(level\ 2\)|kitesurfing\ pass\ benefit\ level\ 2|kitesurfing\ pass\ benefits\ level\ 2|kitesurfing\ pass\ benefit\ \(level\ 3\)|kitesurfing\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
