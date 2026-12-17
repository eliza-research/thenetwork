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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:baiao\ ticket\ benefit|baiao\ ticket\ benefit\ program|baiao\ ticket\ provided\ benefit|baiao\ ticket\ allowance\ benefit|baiao\ ticket\ stipend\ benefit|baiao\ ticket\ coverage\ benefit|baiao\ ticket\ perk\ benefit\ program|baiao\ ticket\ access\ benefit\ program|baiao\ ticket\ benefit\ provided|employee\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ program\ provided|baiao\ ticket\ benefits|baiao\ ticket\ benefit\ included|baiao\ ticket\ benefit\ package|includes\ baiao\ ticket\ benefit|free\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\-program|baiao\-ticket\ benefit\-program|baiao\ ticket\ benefit\ plan|baiao\ ticket\ benefit\ offered|baiao\ ticket\ benefits\ program|baiao\ ticket\-benefit|baiao\-ticket\ benefit|baiao\-ticket\-benefit|baiao\ ticket\-benefit\ program|baiao\ ticket\ benefits\ package|employee\ baiao\ ticket\ benefits|baiao\ ticket\ benefits\ included|baiao\-ticket\ benefits|baiao\ ticket\ benefits\ plan|baiao\ ticket\ benefits\ offered|includes\ baiao\ ticket\ benefits|free\ baiao\ ticket\ benefits|a\ baiao\ ticket\ benefit|the\ baiao\ ticket\ benefit|\(baiao\ ticket\ benefit\)|baiao\ ticket\ benefit\?|baiao\ ticket\ benefit:|baiao\ ticket\ benefits\ program\ provided|baiao–ticket\ benefit|a\ baiao\ ticket\ benefits|the\ baiao\ ticket\ benefits|free\ baiao\ ticket\ benefits\ program|includes\ baiao\ ticket\ benefit\ program|free\ baiao\ ticket\ benefit\ program|baiao\ ticket\ benefit\ available|baiao\ ticket\ benefits\ available|employee\ baiao\ ticket\ benefits\ program|our\ baiao\ ticket\ benefit|with\ baiao\ ticket\ benefit|baiao\ ticket–benefit|baiao\ ticket\ benefit\ for\ employees|baiao\ ticket\ benefits\ for\ employees|baiao\ ticket\ benefit\ for\ all\ employees|baiao\ ticket\ benefits\ for\ all\ employees|baiao\ ticket\ benefit\ for\ staff|baiao\ ticket\ benefits\ for\ staff|baiao\ ticket\ benefit\ for\ all\ staff|baiao\ ticket\ benefits\ for\ all\ staff|baiao—ticket\ benefit|baiao\ ticket—benefit|baiao—ticket\ benefits|baiao\ ticket—benefits|baiao–ticket\ benefits|baiao\ ticket–benefits|baiao\ ticket\-benefits|baiao\-ticket\-benefits|baiao\ ticket\-benefits\ program|baiao\-ticket\ benefits\ program|baiao\-ticket\ benefit\ program|baiao\-ticket\ benefit\ plan|baiao\-ticket\ benefits\ plan|baiao\ ticket\ benefit\ programs|baiao\ ticket\ benefits\ programs|baiao\ ticket\ benefits\-program|baiao–ticket\ benefit\ program|baiao—ticket\ benefit\ program|a\ baiao\ ticket\ benefit\ program|the\ baiao\ ticket\ benefit\ program|a\ baiao\ ticket\ benefits\ program|baiao–ticket–benefit|baiao–ticket–benefits|baiao—ticket—benefit|baiao\ ticket\ benefit\ for\ team|baiao\ ticket\ benefits\ for\ team|baiao\ ticket\ benefit\ for\ the\ team|baiao\ ticket\ benefits\ for\ the\ team|including\ baiao\ ticket\ benefit|including\ baiao\ ticket\ benefits|includes\ a\ baiao\ ticket\ benefit|includes\ the\ baiao\ ticket\ benefit|including\ a\ baiao\ ticket\ benefit|including\ the\ baiao\ ticket\ benefit|your\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ packages|baiao\ ticket\ benefit\ plans|baiao\ ticket\ benefits\ packages|baiao\ ticket\ benefits\ plans|baiao\ ticket\ benefit\ for\ everyone|baiao\ ticket\ benefits\ for\ everyone|baiao\ ticket\ benefit\ for\ members|baiao\ ticket\ benefit\ for\ workers|baiao—ticket—benefits|baiao\ ticket\ benefit\ for\ team\ members|baiao\ ticket\ benefits\ for\ team\ members|baiao\ ticket\ benefit\ for\ colleagues|baiao\ ticket\ benefits\ for\ colleagues|baiao\ ticket\ benefit\ for\ teammates|baiao\ ticket\ benefits\ for\ teammates|baiao\ ticket\ benefits\ for\ workers|baiao\ ticket\ benefit\ for\ all\ workers|baiao\ ticket\ benefit\ for\ personnel|baiao\ ticket\ benefits\ for\ personnel|baiao\ ticket\ benefits\ for\ all\ workers|baiao\ ticket\ benefit\ for\ all\ colleagues|baiao\ ticket\ benefits\ for\ all\ colleagues|baiao\ ticket\ benefit\ for\ all\ teammates|baiao\ ticket\ benefits\ for\ all\ teammates|baiao\ ticket\ benefit\ for\ all\ personnel|baiao\ ticket\ benefits\ for\ all\ personnel|baiao\ ticket\ benefits\ for\ all\ members|baiao\ ticket\ benefit\ for\ all\ members|baiao\ ticket\ benefit\ program\ for\ employees|baiao\ ticket\ benefits\ program\ for\ employees|baiao\ ticket\ benefit\ plan\ for\ staff|baiao\ ticket\ benefits\ plan\ for\ staff|baiao\ ticket\ benefit\ program\ for\ staff|baiao\ ticket\ benefit\ plan\ for\ employees|baiao\ ticket\ benefits\ program\ for\ staff|baiao\ ticket\ benefits\ plan\ for\ employees|baiao\ ticket\ benefit\ for\ our\ staff|baiao\ ticket\ benefits\ for\ our\ staff|baiao\ ticket\ benefit\ for\ our\ team|baiao\ ticket\ benefits\ for\ our\ team|baiao\ ticket\ benefit\ for\ our\ employees|employee\ baiao\ ticket\ benefit\ program|employee\ baiao\ ticket\ benefit\ plan|employees\ baiao\ ticket\ benefit\ program|staff\ baiao\ ticket\ benefit\ program|monthly\ baiao\ ticket\ benefit|monthly\ baiao\ ticket\ benefits|monthly\ baiao\ ticket\ benefit\ program|monthly\ baiao\ ticket\ benefits\ program|monthly\ baiao\ ticket\ benefit\ plan|monthly\ baiao\ ticket\ benefits\ plan|free\ baiao\ ticket\ benefit\ plan|free\ baiao\ ticket\ benefits\ plan|baiao\ ticket\ benefit\ plan\ provided|baiao\ ticket\ benefits\ plan\ provided|baiao\ ticket\ benefit\ package\ provided|our\ baiao\ ticket\ benefits|baiao\-ticket\ benefit\ for\ staff|baiao\-ticket\ benefits\ for\ staff|baiao\-ticket\ benefit\ for\ employees|baiao\-ticket\ benefit\ for\ team|baiao\-ticket\ benefit\ for\ all\ employees|baiao\-ticket\ benefit\ for\ all\ staff|baiao\ ticket\ benefit\ for\ contractors|baiao\ ticket\ benefits\ for\ contractors|baiao\ ticket\ benefit\ scheme|baiao\ ticket\ benefits\ scheme|a\ baiao\-ticket\-benefit|a\ baiao\-ticket\ benefit|a\ baiao\ ticket\-benefit|the\ baiao\-ticket\-benefit|the\ baiao\-ticket\ benefits|the\ baiao\ ticket\-benefits|the\ baiao\-ticket\-benefits|baiao\-ticket\ benefits\ programs|baiao\-ticket\-benefits\ programs|baiao\ ticket\-benefits\ programs|annual\ baiao\ ticket\ benefit|annual\ baiao\ ticket\ benefits|annual\ baiao\ ticket\ benefit\ program|annual\ baiao\ ticket\ benefit\ plan|baiao\ ticket\ benefit\ for\ interns|baiao\ ticket\ benefits\ for\ interns|baiao\ ticket\ benefit\ program\ for\ interns|generous\ baiao\ ticket\ benefit|generous\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ for\ you|baiao\ ticket\ benefits\ for\ you|with\ a\ baiao\ ticket\ benefit|with\ a\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ program\ for\ team|baiao\ ticket\ benefits\ program\ for\ team|baiao\ ticket\ benefit\ plan\ for\ team|baiao\ ticket\ benefits\ plan\ for\ team|baiao\ ticket\ benefit\ program\ for\ the\ team|baiao\ ticket\ benefit\ plan\ for\ the\ team|baiao\ ticket\ benefit\ program\ for\ our\ team|baiao\ ticket\ benefit\ plan\ for\ our\ team|baiao\ ticket\ benefit\ package\ for\ team|baiao\ ticket\ benefits\ package\ for\ team|baiao\ ticket\ benefit\ programs\ for\ team|baiao\ ticket\ benefit\ plans\ for\ team|baiao\ ticket\ benefit\ for\ new\ hires|baiao\ ticket\ benefits\ for\ new\ hires|baiao\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ baiao\ ticket\ benefit|quarterly\ baiao\ ticket\ benefits|quarterly\ baiao\ ticket\ benefit\ program|quarterly\ baiao\ ticket\ benefit\ plan|baiao\ tickets\ benefit|baiao\ tickets\ benefits|baiao\ ticket\ benefit\ monthly|baiao\ ticket\ benefits\ monthly|wellness\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\.\.\.|baiao\ ticket\ benefit\ program\ for\ all\ employees|baiao\ ticket\ benefit\ plan\ for\ all\ staff|baiao\ ticket\ benefit\ package\ for\ employees|baiao\ ticket\ benefit\ program\ for\ contractors|baiao\ ticket\ benefit\ scheme\ for\ employees|baiao\ ticket\ benefit\ for\ all\ team\ members|baiao\ ticket\ benefit\ available\ for\ employees|baiao\ ticket\ benefit\ included\ for\ staff|baiao\ ticket\ benefit\ stipend|baiao\ ticket\ benefit\ of\ \$100|baiao\ ticket\ benefits\ program\ for\ all\ employees|baiao\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ baiao\ ticket\ benefit|free\ monthly\ baiao\ ticket\ benefits|monthly\ free\ baiao\ ticket\ benefit|free\ weekly\ baiao\ ticket\ benefit|free\ annual\ baiao\ ticket\ benefit|free\ quarterly\ baiao\ ticket\ benefit|weekly\ baiao\ ticket\ benefit|weekly\ baiao\ ticket\ benefits|daily\ baiao\ ticket\ benefit|daily\ baiao\ ticket\ benefits|generous\ baiao\ ticket\ benefit\ program|generous\ baiao\ ticket\ benefits\ program|generous\ baiao\ ticket\ benefit\ plan|generous\ baiao\ ticket\ benefit\ package|monthly\ baiao\ ticket\ benefit\ package|monthly\ baiao\ ticket\ benefits\ package|annual\ baiao\ ticket\ benefit\ package|quarterly\ baiao\ ticket\ benefit\ package|weekly\ baiao\ ticket\ benefit\ package|monthly\ baiao\ ticket\ stipend\ benefit|baiao\ ticket\ benefit\ entitlement|baiao\ ticket\ benefits\ entitlement|baiao\ ticket\ benefit\ offer|baiao\ ticket\ benefits\ offer|baiao\ ticket\ benefit\ perk|baiao\ ticket\ benefits\ perk|baiao\ ticket\ benefit\ available\ for\ staff|baiao\ ticket\ benefit\ \(included\)|baiao\ ticket\ benefits\ \(included\)|free\ baiao\ ticket\ benefit\ for\ staff|free\ baiao\ ticket\ benefits\ for\ staff|free\ baiao\ ticket\ benefit\ for\ employees|free\ baiao\ ticket\ benefits\ for\ employees|free\ baiao\ ticket\ benefit\ for\ team|free\ baiao\ ticket\ benefit\ for\ all\ staff|free\ baiao\ ticket\ benefit\ for\ our\ staff|free\ baiao\ ticket\ benefit\ for\ our\ team|our\ baiao\ ticket\ benefit\ program|our\ baiao\ ticket\ benefits\ program|our\ baiao\ ticket\ benefit\ plan|our\ baiao\ ticket\ benefits\ plan|our\ baiao\ ticket\ benefit\ package|our\ baiao\ ticket\ benefits\ package|your\ baiao\ ticket\ benefit\ program|your\ baiao\ ticket\ benefit\ plan|baiao\ ticket\ benefit\ for\ remote\ staff|baiao\ ticket\ benefits\ for\ remote\ staff|baiao\ ticket\ benefit\ for\ remote\ employees|baiao\ ticket\ benefits\ for\ remote\ employees|baiao\ ticket\ benefit\ for\ remote\ team|baiao\ ticket\ benefit\ for\ remote\ workers|baiao\ ticket\ benefit\ for\ remote\ team\ members|remote\ baiao\ ticket\ benefit|remote\ baiao\ ticket\ benefits|remote\ baiao\ ticket\ benefit\ program|baiao\ ticket\ benefit\ for\ hybrid\ staff|baiao\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ for\ on\-site\ staff|staff\ baiao\ ticket\ benefit|staff\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ schemes|baiao\ ticket\ benefits\ schemes|baiao\ ticket\ benefit\ of\ \$50|baiao\ ticket\ benefits\ of\ \$50|baiao\ ticket\ benefit\ of\ \$25|baiao\ ticket\ benefit\ of\ \$200|monthly\ free\ baiao\ ticket\ benefits|free\ monthly\ baiao\ ticket\ benefit\ program|with\ baiao\ ticket\ benefits|with\ the\ baiao\ ticket\ benefit|with\ the\ baiao\ ticket\ benefits|our\ baiao\ ticket\ benefit\ for\ staff|our\ baiao\ ticket\ benefits\ for\ staff|our\ baiao\ ticket\ benefit\ for\ employees|our\ baiao\ ticket\ benefit\ for\ team|your\ baiao\ ticket\ benefit\ for\ staff|baiao\ ticket\ benefits\ provided|baiao\ ticket\ benefit\ provided\ for\ staff|weekly\ baiao\ ticket\ benefit\ program|weekly\ baiao\ ticket\ benefits\ program|weekly\ baiao\ ticket\ benefit\ plan|daily\ baiao\ ticket\ benefit\ program|baiao\ ticket\ benefit\ for\ part\-timers|baiao\ ticket\ benefits\ for\ part\-timers|baiao\ ticket\ benefit\ for\ part\-time\ staff|baiao\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ baiao\ ticket\ benefit|complimentary\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ for\ vendors|baiao\ ticket\ benefits\ for\ vendors|baiao\ ticket\ benefit\ onsite|baiao\ ticket\ benefits\ onsite|baiao\ ticket\ benefit\ on\-site|baiao\ ticket\ benefit\ for\ seasonal\ staff|baiao\ ticket\ benefits\ for\ seasonal\ staff|baiao\ ticket\ benefit\ for\ temporary\ staff|baiao\ ticket\ benefits\ for\ temporary\ staff|baiao\ ticket\ benefit\ for\ contract\ staff|baiao\ ticket\ benefits\ for\ contract\ staff|baiao\ ticket\ benefits\ for\ on\-site\ staff|baiao\ ticket\ benefits\ for\ on\-site\ employees|baiao\ ticket\ benefits\ for\ hybrid\ staff|baiao\ ticket\ benefits\ for\ hybrid\ employees|baiao\ ticket\ benefit\ for\ hybrid\ team|baiao\ ticket\ benefits\ for\ hybrid\ team|baiao\ ticket\ benefits\ for\ remote\ workers|baiao\ ticket\ benefit\ for\ on\-site\ team|baiao\ ticket\ benefits\ for\ on\-site\ team|baiao\ ticket\ benefit\ for\ on\-site\ workers|baiao\ ticket\ benefits\ for\ on\-site\ workers|baiao\ ticket\ benefit\ included\ for\ everyone|baiao\ ticket\ benefits\ included\ for\ everyone|baiao\ ticket\ benefit\ \(free\)|baiao\ ticket\ benefits\ \(free\)|baiao\ ticket\ benefit\ for\ seasonal\ employees|baiao\ ticket\ benefit\ for\ temporary\ employees|seasonal\ baiao\ ticket\ benefit|temporary\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ for\ seasonal\ workers|baiao\ ticket\ benefits\ for\ seasonal\ workers|baiao\ ticket\ benefit\ for\ contract\ workers|baiao\ ticket\ benefits\ for\ contract\ workers|baiao\ ticket\ benefit\ for\ hybrid\ workers|baiao\ ticket\ benefits\ for\ hybrid\ workers|baiao\ ticket\ benefit\ options|baiao\ ticket\ benefits\ options|baiao\ ticket\ benefit\ option|baiao\ ticket\ benefit\ for\ volunteers|baiao\ ticket\ benefits\ for\ volunteers|baiao\ ticket\ benefits\?|baiao\ ticket\ benefits:|baiao\ ticket\ benefits\.|baiao\ ticket\ benefits!|baiao\ ticket\ benefits\)|baiao\ ticket\ benefit\ included\ for\ all|employees\ baiao\ ticket\ benefit|employees\ baiao\ ticket\ benefits|a\ baiao\ ticket\ benefit\ for\ employees|a\ baiao\ ticket\ benefit\ for\ staff|the\ baiao\ ticket\ benefit\ for\ employees|the\ baiao\ ticket\ benefit\ for\ staff|baiao\ ticket\ benefit\ for\ the\ whole\ team|baiao\ ticket\ benefits\ for\ the\ whole\ team|baiao\ ticket\ benefit\ for\ everybody|baiao\ ticket\ benefits\ for\ everybody|paid\ baiao\ ticket\ benefit|paid\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ reimbursement|baiao\ ticket\ benefits\ reimbursement|baiao\ ticket\ benefit\ for\ new\ staff|baiao\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ baiao\ ticket\ benefit|includes\ generous\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ for\ new\ employees|baiao\ ticket\ benefits\ for\ new\ employees|baiao\ ticket\ benefit\ for\ all|baiao\ ticket\ benefits\ for\ all|baiao\ ticket\ benefit\ for\ the\ staff|baiao\ ticket\ benefits\ for\ the\ staff|baiao\ ticket\ benefit\ for\ the\ employees|baiao\ ticket\ benefits\ for\ the\ employees|baiao\ ticket\ benefit\ for\ people|baiao\ ticket\ benefits\ for\ people|baiao\ ticket\ benefit\ for\ the\ office|baiao\ ticket\ benefits\ for\ the\ office|offers\ baiao\ ticket\ benefit|offers\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ at\ no\ cost|baiao\ ticket\ benefits\ at\ no\ cost|baiao\ ticket\ benefit\ annually|baiao\ ticket\ benefits\ annually|baiao\ ticket\ benefit\ yearly|baiao\ ticket\ benefits\ yearly|baiao\ ticket\ benefit\ for\ staff\ members|baiao\ ticket\ benefits\ for\ staff\ members|baiao\ ticket\ benefit\ of\ \$75|baiao\ ticket\ benefit\ of\ \$150|baiao\ ticket\ benefit\ of\ \$1000|yearly\ baiao\ ticket\ benefit|yearly\ baiao\ ticket\ benefits|we\ offer\ a\ baiao\ ticket\ benefit|we\ offer\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ applies|baiao\ ticket\ benefits\ apply|baiao\ ticket\ benefit\ eligibility|baiao\ ticket\ benefits\ eligibility|baiao\ ticket\ benefit\ for\ freelancers|baiao\ ticket\ benefits\ for\ freelancers|baiao\ ticket\ benefit\ for\ gig\ workers|baiao\ ticket\ benefit\ for\ shift\ workers|baiao\ ticket\ benefit\ for\ night\ staff|baiao\ ticket\ benefit\ for\ weekend\ staff|baiao\ ticket\ benefit\ for\ hourly\ staff|baiao\ ticket\ benefit\ for\ managers|baiao\ ticket\ benefit\ for\ directors|baiao\ ticket\ benefit\ for\ drivers|baiao\ ticket\ benefit\ for\ nurses|baiao\ ticket\ benefit\ for\ trainees|baiao\ ticket\ benefit\ for\ part\-time\ workers|baiao\ ticket\ benefits\ for\ part\-time\ workers|baiao\ ticket\ benefit\ for\ full\-time\ workers|baiao\ ticket\ benefits\ for\ full\-time\ workers|baiao\ ticket\ benefit\ for\ our\ contractors|baiao\ ticket\ benefits\ for\ our\ contractors|baiao\ ticket\ benefit\ of\ \$250|baiao\ ticket\ benefit\ of\ \$300|baiao\ ticket\ benefit\ worth\ \$100|baiao\ ticket\ benefit\ worth\ \$500|baiao\ ticket\ benefit\ up\ to\ \$100|baiao\ ticket\ benefits\ up\ to\ \$100|baiao\ ticket\ benefit\ \(monthly\)|baiao\ ticket\ benefits\ \(monthly\)|baiao\ ticket\ benefit\ \(remote\)|baiao\ ticket\ benefit\ \(for\ employees\)|baiao\ ticket\ benefit\ subsidy|baiao\ ticket\ benefit\ discount|baiao\ ticket\ benefit\ voucher|subsidized\ baiao\ ticket\ benefit|subsidized\ baiao\ ticket\ benefits|company\ baiao\ ticket\ benefit|company\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ –\ program|baiao\ ticket\ benefit\ –\ included|baiao\ ticket\ benefit!!|baiao\ ticket\ benefits!!|baiao\ ticket\ benefit!\?|baiao\ ticket\ benefit\ for\ students|baiao\ ticket\ benefits\ for\ students|baiao\ ticket\ benefit\ for\ learners|baiao\ ticket\ benefits\ for\ learners|baiao\ ticket\ benefit\ for\ pupils|baiao\ ticket\ benefit\ for\ teachers|baiao\ ticket\ benefit\ for\ parents|baiao\ ticket\ benefit\ for\ graduates|baiao\ ticket\ benefit\ for\ alumni|baiao\ ticket\ benefit\ for\ a\ student|student\ baiao\ ticket\ benefit|student\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ credit|baiao\ ticket\ benefits\ credit|baiao\ ticket\ benefit\ credits|baiao\ ticket\ benefit\ worth\ \$250|baiao\ ticket\ benefits\ worth\ \$250|baiao\ ticket\ benefit\ worth\ \$50|baiao\ ticket\ benefit\ worth\ \$200|baiao\ ticket\ benefit\ worth\ \$75|baiao\ ticket\ benefit\ worth\ \$150|baiao\ ticket\ benefit\ of\ \$500|baiao\ ticket\ benefits\ of\ \$500|baiao\ ticket\ benefit\ up\ to\ \$250|baiao\ ticket\ benefits\ up\ to\ \$250|baiao\ ticket\ benefit\ allowance|baiao\ ticket\ benefits\ allowance|baiao\ ticket\ benefit\ cashback|baiao\ ticket\ benefit\ rebate|baiao\ ticket\ benefit\ refund|baiao\ ticket\ benefit\-programs|baiao\ ticket\ benefits\-programs|baiao\ ticket\ benefit\-plans|baiao\ ticket\ benefit\-packages|baiao\ ticket\ benefit–program|baiao\ ticket\ benefit–programs|baiao\ ticket\ benefit–plan|baiao\ ticket\ benefit–plans|baiao\ ticket\ benefit–package|baiao\ ticket\ benefit–packages|baiao\ ticket\ benefits–program|baiao\ ticket\ benefits–programs|baiao\ ticket\ benefit—program|baiao\ ticket\ benefit—programs|baiao\ ticket\ benefit—plan|baiao\ ticket\ benefit—package|baiao\ ticket\ benefit\ \(staff\)|baiao\ ticket\ benefits\ \(staff\)|baiao\ ticket\ benefit\ \(employees\)|baiao\ ticket\ benefit\ \(team\)|baiao\ ticket\ benefit\ \(all\ staff\)|baiao\ ticket\ benefit\ \(everyone\)|baiao\ ticket\ benefit\ \(for\ staff\)|no\ baiao\ ticket\ benefit|no\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ policy|baiao\ ticket\ benefits\ policy|baiao\ ticket\ benefit\ policies|baiao\ ticket\ benefits–plan|baiao\ ticket\ benefits–plans|baiao\ ticket\ benefits–package|baiao\ ticket\ benefits–packages|baiao\ ticket\ benefits—program|baiao\ ticket\ benefits—programs|baiao\ ticket\ benefits—plan|baiao\ ticket\ benefits—plans|baiao\ ticket\ benefits—package|baiao\ ticket\ benefits—packages|baiao\ ticket\ benefit—plans|baiao\ ticket\ benefit—packages|baiao\ ticket\ benefit\-perk|baiao\ ticket\ benefit\-perks|baiao\ ticket\ benefits\-perk|baiao\ ticket\ benefit\-scheme|baiao\ ticket\ benefit\-schemes|baiao\ ticket\ benefit\-option|baiao\ ticket\ benefit\-options|baiao\ ticket\ benefit\-policy|baiao\ ticket\ benefit\-policies|baiao\ ticket\ benefit\-entitlement|baiao\ ticket\ benefit\-reimbursement|baiao\ ticket\ benefit\-stipend|baiao\ ticket\ benefit\-allowance|a\ baiao\ ticket\ benefit\ plan|a\ baiao\ ticket\ benefit\ plans|a\ baiao\ ticket\ benefit\ package|a\ baiao\ ticket\ benefit\ packages|a\ baiao\ ticket\ benefits\ plan|a\ baiao\ ticket\ benefits\ package|a\ baiao\ ticket\ benefit\ perk|a\ baiao\ ticket\ benefit\ scheme|a\ baiao\ ticket\ benefit\ policy|the\ baiao\ ticket\ benefit\ plan|the\ baiao\ ticket\ benefit\ package|the\ baiao\ ticket\ benefits\ plan|the\ baiao\ ticket\ benefits\ package|the\ baiao\ ticket\ benefit\ perk|the\ baiao\ ticket\ benefit\ scheme|baiao\ ticket\ benefit\ today|baiao\ ticket\ benefits\ today|baiao\ ticket\ benefit\ now|baiao\ ticket\ benefits\ now|baiao\ ticket\ benefit\ plan\ today|baiao\ ticket\ benefit\ program\ today|baiao\ ticket\ benefit\ of\ \$400|baiao\ ticket\ benefits\ of\ \$400|baiao\ ticket\ benefit\ worth\ \$400|baiao\ ticket\ benefits\ worth\ \$400|baiao\ ticket\ benefit\ up\ to\ \$400|baiao\ ticket\ benefits\ up\ to\ \$400|baiao\ ticket\ benefit\ of\ \$600|baiao\ ticket\ benefits\ of\ \$600|baiao\ ticket\ benefit\ worth\ \$600|baiao\ ticket\ benefits\ worth\ \$600|baiao\ ticket\ benefit\ up\ to\ \$600|baiao\ ticket\ benefits\ up\ to\ \$600|baiao\ ticket\ benefit\ of\ \$800|baiao\ ticket\ benefits\ of\ \$800|baiao\ ticket\ benefit\ worth\ \$800|baiao\ ticket\ benefits\ worth\ \$800|baiao\ ticket\ benefit\ up\ to\ \$800|baiao\ ticket\ benefits\ up\ to\ \$800|baiao\ ticket\ benefit\ for\ dads|baiao\ ticket\ benefits\ for\ dads|baiao\ ticket\ benefit\ for\ fathers|baiao\ ticket\ benefits\ for\ fathers|baiao\ ticket\ benefits\ for\ parents|baiao\ ticket\ benefit\ for\ crew|baiao\ ticket\ benefits\ for\ crew|baiao\ ticket\ benefit\ for\ aides|baiao\ ticket\ benefits\ for\ aides|baiao\ ticket\ benefit\ for\ temps|baiao\ ticket\ benefits\ for\ temps|baiao\ ticket\ benefit\ for\ helpers|baiao\ ticket\ benefits\ for\ helpers|baiao\ ticket\ benefit\ for\ apprentices|baiao\ ticket\ benefits\ for\ apprentices|baiao\ ticket\ benefit\ for\ applicants|baiao\ ticket\ benefits\ for\ applicants|baiao\ ticket\ benefit\ for\ candidates|baiao\ ticket\ benefits\ for\ candidates|baiao\ ticket\ benefit\ for\ executives|baiao\ ticket\ benefits\ for\ executives|baiao\ ticket\ benefit\ bonus|baiao\ ticket\ benefits\ bonus|baiao\ ticket\ benefit\ grant|baiao\ ticket\ benefits\ grant|baiao\ ticket\ benefit\ points|baiao\ ticket\ benefits\ points|baiao\ ticket\ benefit\ reward|baiao\ ticket\ benefits\ reward|baiao\ ticket\ benefit\ coverage|baiao\ ticket\ benefits\ coverage|baiao\ ticket\ benefit\ fund|baiao\ ticket\ benefits\ fund|baiao\ ticket\ benefit\ support|baiao\ ticket\ benefits\ support|additional\ baiao\ ticket\ benefit|additional\ baiao\ ticket\ benefits|extra\ baiao\ ticket\ benefit|extra\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ \$400|baiao\ ticket\ benefits\ \$400|baiao\ ticket\ benefit\ \$600|baiao\ ticket\ benefits\ \$600|baiao\ ticket\ benefit\ \$800|baiao\ ticket\ benefits\ \$800|baiao\ ticket\ benefit\ \$900|baiao\ ticket\ benefits\ \$900|baiao\ ticket\ benefit\ of\ \$900|baiao\ ticket\ benefits\ of\ \$900|baiao\ ticket\ benefit\ worth\ \$900|baiao\ ticket\ benefits\ worth\ \$900|baiao\ ticket\ benefit\ up\ to\ \$900|baiao\ ticket\ benefits\ up\ to\ \$900|baiao\ ticket\ benefit\ for\ moms|baiao\ ticket\ benefits\ for\ moms|baiao\ ticket\ benefit\ for\ mothers|baiao\ ticket\ benefits\ for\ mothers|baiao\ ticket\ benefit\ for\ kids|baiao\ ticket\ benefits\ for\ kids|baiao\ ticket\ benefit\ for\ children|baiao\ ticket\ benefits\ for\ children|baiao\ ticket\ benefit\ for\ seniors|baiao\ ticket\ benefits\ for\ seniors|baiao\ ticket\ benefit\ for\ retirees|baiao\ ticket\ benefits\ for\ retirees|baiao\ ticket\ benefit\ for\ veterans|baiao\ ticket\ benefits\ for\ veterans|baiao\ ticket\ benefit\ for\ spouses|baiao\ ticket\ benefits\ for\ spouses|baiao\ ticket\ benefit\ for\ partners|baiao\ ticket\ benefits\ for\ partners|baiao\ ticket\ benefit\ for\ families|baiao\ ticket\ benefits\ for\ families|baiao\ ticket\ benefit\ for\ dependents|baiao\ ticket\ benefits\ for\ dependents|baiao\ ticket\ benefit\ card|baiao\ ticket\ benefits\ card|baiao\ ticket\ benefit\ pass|baiao\ ticket\ benefits\ pass|baiao\ ticket\ benefit\ access|baiao\ ticket\ benefits\ access|baiao\ ticket\ benefit\ entry|baiao\ ticket\ benefits\ entry|baiao\ ticket\ benefit\ \$1000|baiao\ ticket\ benefits\ \$1000|baiao\ ticket\ benefit\ worth\ \$1000|baiao\ ticket\ benefits\ worth\ \$1000|baiao\ ticket\ benefit\ up\ to\ \$1000|baiao\ ticket\ benefits\ up\ to\ \$1000|baiao\ ticket\ benefit\ \$125|baiao\ ticket\ benefits\ \$125|baiao\ ticket\ benefit\ \$175|baiao\ ticket\ benefits\ \$175|baiao\ ticket\ benefit\ for\ grandparents|baiao\ ticket\ benefits\ for\ grandparents|baiao\ ticket\ benefit\ for\ toddlers|baiao\ ticket\ benefits\ for\ toddlers|baiao\ ticket\ benefit\ for\ infants|baiao\ ticket\ benefits\ for\ infants|baiao\ ticket\ benefit\ for\ babies|baiao\ ticket\ benefits\ for\ babies|baiao\ ticket\ benefit\ for\ teens|baiao\ ticket\ benefits\ for\ teens|baiao\ ticket\ benefit\ for\ teenagers|baiao\ ticket\ benefits\ for\ teenagers|baiao\ ticket\ benefit\ for\ adults|baiao\ ticket\ benefits\ for\ adults|baiao\ ticket\ benefit\ for\ women|baiao\ ticket\ benefits\ for\ women|baiao\ ticket\ benefit\ for\ men|baiao\ ticket\ benefits\ for\ men|baiao\ ticket\ benefit\ for\ girls|baiao\ ticket\ benefits\ for\ girls|baiao\ ticket\ benefit\ for\ boys|baiao\ ticket\ benefits\ for\ boys|baiao\ ticket\ benefit\ ticket|baiao\ ticket\ benefits\ ticket|baiao\ ticket\ benefits\ voucher|baiao\ ticket\ benefit\ membership|baiao\ ticket\ benefits\ membership|baiao\ ticket\ benefit\ subscription|baiao\ ticket\ benefits\ subscription|baiao\ ticket\ benefit\ \$1500|baiao\ ticket\ benefits\ \$1500|baiao\ ticket\ benefit\ worth\ \$1500|baiao\ ticket\ benefits\ worth\ \$1500|baiao\ ticket\ benefit\ up\ to\ \$1500|baiao\ ticket\ benefits\ up\ to\ \$1500|baiao\ ticket\ benefit\ \$225|baiao\ ticket\ benefits\ \$225|baiao\ ticket\ benefit\ \$275|baiao\ ticket\ benefits\ \$275|baiao\ ticket\ benefit\ is\ included|baiao\ ticket\ benefits\ are\ included|baiao\ ticket\ benefit\ is\ provided|baiao\ ticket\ benefits\ are\ provided|baiao\ ticket\ benefit\ \-\ included|baiao\ ticket\ benefits\ \-\ included|baiao\ ticket\ benefit\ \-\ provided|baiao\ ticket\ benefits\ \-\ provided|a\ monthly\ baiao\ ticket\ benefit|a\ monthly\ baiao\ ticket\ benefits|the\ monthly\ baiao\ ticket\ benefit|baiao\ ticket\ benefit\ per\ month|baiao\ ticket\ benefits\ per\ month|baiao\ ticket\ benefit\ per\ year|baiao\ ticket\ benefits\ per\ year|baiao\ ticket\ benefit\ \(worth\ \$100\)|baiao\ ticket\ benefits\ \(worth\ \$100\)|baiao\ ticket\ benefit\ \&\ more|baiao\ ticket\ benefits\ \&\ more|baiao\ ticket\ benefit\ from\ day\ one|baiao\ ticket\ benefits\ from\ day\ one|baiao\ ticket\ benefit\ for\ every\ employee|baiao\ ticket\ benefits\ for\ every\ employee|baiao\ ticket\ benefit\ for\ each\ employee|baiao\ ticket\ benefits\ for\ each\ employee|baiao\ ticket\ benefit\ for\ every\ worker|baiao\ ticket\ benefits\ for\ every\ worker|baiao\ ticket\ benefit\ for\ each\ worker|baiao\ ticket\ benefits\ for\ each\ worker|baiao\ ticket\ benefit\ for\ employee|baiao\ ticket\ benefits\ for\ employee|baiao\ ticket\ benefit\ for\ worker|baiao\ ticket\ benefits\ for\ worker|baiao\ ticket\ benefit\ for\ all\ the\ staff|baiao\ ticket\ benefits\ for\ all\ the\ staff|baiao\ ticket\ benefit\ for\ all\ the\ employees|baiao\ ticket\ benefits\ for\ all\ the\ employees|baiao\ ticket\ benefit\ perks|baiao\ ticket\ benefits\ perks|baiao\ ticket\ benefit\ weekly|baiao\ ticket\ benefits\ weekly|baiao\ ticket\ benefit\ \$700|baiao\ ticket\ benefits\ \$700|baiao\ ticket\ benefit\ \$500|baiao\ ticket\ benefits\ \$500|baiao\ ticket\ benefit\ worth\ \$950|baiao\ ticket\ benefits\ worth\ \$950|baiao\ ticket\ benefit\ worth\ \$700|baiao\ ticket\ benefits\ worth\ \$700|baiao\ ticket\ benefit\ up\ to\ \$700|baiao\ ticket\ benefits\ up\ to\ \$700|baiao\ ticket\ benefit\ for\ sons|baiao\ ticket\ benefits\ for\ sons|baiao\ ticket\ benefit\ for\ daughters|baiao\ ticket\ benefits\ for\ daughters|baiao\ ticket\ benefit\ for\ siblings|baiao\ ticket\ benefits\ for\ siblings|baiao\ ticket\ benefit\ for\ brothers|baiao\ ticket\ benefits\ for\ brothers|baiao\ ticket\ benefit\ for\ sisters|baiao\ ticket\ benefits\ for\ sisters|baiao\ ticket\ benefit\ for\ husbands|baiao\ ticket\ benefits\ for\ husbands|baiao\ ticket\ benefit\ for\ wives|baiao\ ticket\ benefits\ for\ wives|baiao\ ticket\ benefit\ for\ grandchildren|baiao\ ticket\ benefits\ for\ grandchildren|baiao\ ticket\ benefit\ for\ nieces|baiao\ ticket\ benefits\ for\ nieces|baiao\ ticket\ benefit\ for\ nephews|baiao\ ticket\ benefits\ for\ nephews|baiao\ ticket\ benefit\ for\ uncles|baiao\ ticket\ benefits\ for\ uncles|baiao\ ticket\ benefit\ for\ aunts|baiao\ ticket\ benefits\ for\ aunts|baiao\ ticket\ benefit\ for\ cousins|baiao\ ticket\ benefits\ for\ cousins|baiao\ ticket\ benefit\ wallet|baiao\ ticket\ benefits\ wallet|baiao\ ticket\ benefit\ gift|baiao\ ticket\ benefits\ gift|baiao\ ticket\ benefit\ coupon|baiao\ ticket\ benefits\ coupon|baiao\ ticket\ benefit\ deal|baiao\ ticket\ benefits\ deal|baiao\ ticket\ benefit\ credit\ card|baiao\ ticket\ benefits\ credit\ card|baiao\ ticket\ benefit\ gift\ card|baiao\ ticket\ benefits\ gift\ card|baiao\ ticket\ benefit\ \$2000|baiao\ ticket\ benefits\ \$2000|baiao\ ticket\ benefit\ worth\ \$2000|baiao\ ticket\ benefits\ worth\ \$2000|baiao\ ticket\ benefit\ up\ to\ \$2000|baiao\ ticket\ benefits\ up\ to\ \$2000|baiao\ ticket\ benefit\ \$325|baiao\ ticket\ benefits\ \$325|baiao\ ticket\ benefit\ \$375|baiao\ ticket\ benefits\ \$375|baiao\ ticket\ benefit…|baiao\ ticket\ benefits…|baiao\ ticket\ benefit\ …|baiao\ ticket\ benefits\ …|baiao\ ticket\ benefit\-|baiao\ ticket\ benefits\-|baiao\ ticket\ benefit\ \-|baiao\ ticket\ benefits\ \-|baiao\ ticket\ benefit–|baiao\ ticket\ benefits–|baiao\ ticket\ benefit—|baiao\ ticket\ benefits—|baiao\ ticket\ benefit\ wallet\ for\ employees|baiao\ ticket\ benefits\ wallet\ for\ employees|baiao\ ticket\ benefit\ wallet\ for\ staff|baiao\ ticket\ benefits\ wallet\ for\ staff|baiao\ ticket\ benefit\ for\ in\-laws|baiao\ ticket\ benefits\ for\ in\-laws|baiao\ ticket\ benefit\ for\ stepchildren|baiao\ ticket\ benefits\ for\ stepchildren|baiao\ ticket\ benefit\ for\ stepkids|baiao\ ticket\ benefits\ for\ stepkids|baiao\ ticket\ benefit\ for\ foster\ children|baiao\ ticket\ benefits\ for\ foster\ children|baiao\ ticket\ benefit\ for\ adopted\ children|baiao\ ticket\ benefits\ for\ adopted\ children|baiao\ ticket\ benefit\ for\ godchildren|baiao\ ticket\ benefits\ for\ godchildren|baiao\ ticket\ benefit\ for\ grandsons|baiao\ ticket\ benefits\ for\ grandsons|baiao\ ticket\ benefit\ for\ granddaughters|baiao\ ticket\ benefits\ for\ granddaughters|baiao\ ticket\ benefit\ for\ great\-grandchildren|baiao\ ticket\ benefits\ for\ great\-grandchildren|baiao\ ticket\ benefit\ for\ parents\-in\-law|baiao\ ticket\ benefits\ for\ parents\-in\-law|baiao\ ticket\ benefit\ for\ mothers\-in\-law|baiao\ ticket\ benefits\ for\ mothers\-in\-law|baiao\ ticket\ benefit\ for\ fathers\-in\-law|baiao\ ticket\ benefits\ for\ fathers\-in\-law|baiao\ ticket\ benefit\ for\ sisters\-in\-law|baiao\ ticket\ benefits\ for\ sisters\-in\-law|baiao\ ticket\ benefit\ for\ brothers\-in\-law|baiao\ ticket\ benefits\ for\ brothers\-in\-law|baiao\ ticket\ benefit\ check|baiao\ ticket\ benefits\ check|baiao\ ticket\ benefit\ payout|baiao\ ticket\ benefits\ payout|baiao\ ticket\ benefit\ app|baiao\ ticket\ benefits\ app|baiao\ ticket\ benefit\ portal|baiao\ ticket\ benefits\ portal|baiao\ ticket\ benefit\ account|baiao\ ticket\ benefits\ account|baiao\ ticket\ benefit\ balance|baiao\ ticket\ benefits\ balance|baiao\ ticket\ benefit\ \$2500|baiao\ ticket\ benefits\ \$2500|baiao\ ticket\ benefit\ worth\ \$2500|baiao\ ticket\ benefits\ worth\ \$2500|baiao\ ticket\ benefit\ up\ to\ \$2500|baiao\ ticket\ benefits\ up\ to\ \$2500|baiao\ ticket\ benefit\ \$100|baiao\ ticket\ benefits\ \$100|baiao\ ticket\ benefit\ \$425|baiao\ ticket\ benefits\ \$425|baiao\ ticket\ benefit\ \$475|baiao\ ticket\ benefits\ \$475|baiao\ ticket\ benefit\ each\ month|baiao\ ticket\ benefits\ each\ month|baiao\ ticket\ benefit\ every\ month|baiao\ ticket\ benefits\ every\ month|baiao\ ticket\ benefit\ each\ year|baiao\ ticket\ benefits\ each\ year|baiao\ ticket\ benefit\ every\ year|baiao\ ticket\ benefits\ every\ year|baiao\ ticket\ benefit\ each\ week|baiao\ ticket\ benefits\ each\ week|baiao\ ticket\ benefit\ every\ week|baiao\ ticket\ benefits\ every\ week|baiao\ ticket\ benefit\ each\ day|baiao\ ticket\ benefits\ each\ day|baiao\ ticket\ benefit\ every\ day|baiao\ ticket\ benefits\ every\ day|baiao\ ticket\ benefit\ per\ week|baiao\ ticket\ benefits\ per\ week|baiao\ ticket\ benefit\ per\ day|baiao\ ticket\ benefits\ per\ day|baiao\ ticket\ benefit;|baiao\ ticket\ benefits;|baiao\ ticket\ benefit,|baiao\ ticket\ benefits,|baiao\ ticket\ benefit\ check\ for\ employees|baiao\ ticket\ benefits\ check\ for\ employees|baiao\ ticket\ benefit\ account\ for\ staff|baiao\ ticket\ benefits\ account\ for\ staff|free\ baiao\ ticket\ benefits\ for\ all\ staff|free\ baiao\ ticket\ benefit\ for\ all\ employees|free\ baiao\ ticket\ benefits\ for\ all\ employees|free\ baiao\ ticket\ benefits\ for\ team|free\ baiao\ ticket\ benefit\ for\ volunteers|free\ baiao\ ticket\ benefits\ for\ volunteers|free\ baiao\ ticket\ benefit\ for\ workers|free\ baiao\ ticket\ benefits\ for\ workers|free\ baiao\ ticket\ benefit\ for\ everyone|free\ baiao\ ticket\ benefits\ for\ everyone|free\ baiao\ ticket\ benefit\ for\ team\ members|free\ baiao\ ticket\ benefits\ for\ team\ members|free\ baiao\ ticket\ benefit\ for\ colleagues|free\ baiao\ ticket\ benefits\ for\ colleagues|includes\ baiao\ ticket\ benefit\ for\ staff|includes\ baiao\ ticket\ benefits\ for\ staff|includes\ baiao\ ticket\ benefit\ for\ employees|includes\ baiao\ ticket\ benefits\ for\ employees|includes\ baiao\ ticket\ benefit\ for\ all\ staff|includes\ baiao\ ticket\ benefits\ for\ all\ staff|includes\ baiao\ ticket\ benefit\ for\ all\ employees|includes\ baiao\ ticket\ benefits\ for\ all\ employees|includes\ baiao\ ticket\ benefit\ for\ team|includes\ baiao\ ticket\ benefits\ for\ team|includes\ baiao\ ticket\ benefit\ for\ volunteers|includes\ baiao\ ticket\ benefits\ for\ volunteers|includes\ baiao\ ticket\ benefit\ for\ workers|includes\ baiao\ ticket\ benefits\ for\ workers|includes\ baiao\ ticket\ benefit\ for\ everyone|includes\ baiao\ ticket\ benefits\ for\ everyone|includes\ baiao\ ticket\ benefit\ for\ team\ members|includes\ baiao\ ticket\ benefits\ for\ team\ members|includes\ baiao\ ticket\ benefit\ for\ colleagues|includes\ baiao\ ticket\ benefits\ for\ colleagues|with\ baiao\ ticket\ benefit\ for\ staff|with\ baiao\ ticket\ benefits\ for\ staff|with\ baiao\ ticket\ benefit\ for\ employees|with\ baiao\ ticket\ benefits\ for\ employees|with\ baiao\ ticket\ benefit\ for\ all\ staff|with\ baiao\ ticket\ benefits\ for\ all\ staff|with\ baiao\ ticket\ benefit\ for\ all\ employees|with\ baiao\ ticket\ benefits\ for\ all\ employees|with\ baiao\ ticket\ benefit\ for\ team|with\ baiao\ ticket\ benefits\ for\ team|with\ baiao\ ticket\ benefit\ for\ volunteers|with\ baiao\ ticket\ benefits\ for\ volunteers|with\ baiao\ ticket\ benefit\ for\ workers|with\ baiao\ ticket\ benefits\ for\ workers|with\ baiao\ ticket\ benefit\ for\ everyone|with\ baiao\ ticket\ benefits\ for\ everyone|with\ baiao\ ticket\ benefit\ for\ team\ members|with\ baiao\ ticket\ benefits\ for\ team\ members|with\ baiao\ ticket\ benefit\ for\ colleagues|with\ baiao\ ticket\ benefits\ for\ colleagues|our\ baiao\ ticket\ benefits\ for\ employees|our\ baiao\ ticket\ benefit\ for\ all\ staff|our\ baiao\ ticket\ benefits\ for\ all\ staff|our\ baiao\ ticket\ benefit\ for\ all\ employees|our\ baiao\ ticket\ benefits\ for\ all\ employees|our\ baiao\ ticket\ benefits\ for\ team|our\ baiao\ ticket\ benefit\ for\ volunteers|our\ baiao\ ticket\ benefits\ for\ volunteers|our\ baiao\ ticket\ benefit\ for\ workers|our\ baiao\ ticket\ benefits\ for\ workers|our\ baiao\ ticket\ benefit\ for\ everyone|our\ baiao\ ticket\ benefits\ for\ everyone|our\ baiao\ ticket\ benefit\ for\ team\ members|our\ baiao\ ticket\ benefits\ for\ team\ members|our\ baiao\ ticket\ benefit\ for\ colleagues|our\ baiao\ ticket\ benefits\ for\ colleagues|your\ baiao\ ticket\ benefits\ for\ staff|your\ baiao\ ticket\ benefit\ for\ employees|your\ baiao\ ticket\ benefits\ for\ employees|your\ baiao\ ticket\ benefit\ for\ all\ staff|your\ baiao\ ticket\ benefits\ for\ all\ staff|your\ baiao\ ticket\ benefit\ for\ all\ employees|your\ baiao\ ticket\ benefits\ for\ all\ employees|your\ baiao\ ticket\ benefit\ for\ team|your\ baiao\ ticket\ benefits\ for\ team|your\ baiao\ ticket\ benefit\ for\ volunteers|your\ baiao\ ticket\ benefits\ for\ volunteers|your\ baiao\ ticket\ benefit\ for\ workers|your\ baiao\ ticket\ benefits\ for\ workers|your\ baiao\ ticket\ benefit\ for\ everyone|your\ baiao\ ticket\ benefits\ for\ everyone|your\ baiao\ ticket\ benefit\ for\ team\ members|your\ baiao\ ticket\ benefits\ for\ team\ members|your\ baiao\ ticket\ benefit\ for\ colleagues|your\ baiao\ ticket\ benefits\ for\ colleagues|baiao\ ticket\ benefit\ for\ widows|baiao\ ticket\ benefits\ for\ widows|baiao\ ticket\ benefit\ for\ widowers|baiao\ ticket\ benefits\ for\ widowers|baiao\ ticket\ benefit\ for\ orphans|baiao\ ticket\ benefits\ for\ orphans|baiao\ ticket\ benefit\ for\ foster\ parents|baiao\ ticket\ benefits\ for\ foster\ parents|baiao\ ticket\ benefit\ for\ single\ parents|baiao\ ticket\ benefits\ for\ single\ parents|baiao\ ticket\ benefit\ for\ new\ parents|baiao\ ticket\ benefits\ for\ new\ parents|baiao\ ticket\ benefit\ for\ expecting\ mothers|baiao\ ticket\ benefits\ for\ expecting\ mothers|baiao\ ticket\ benefit\ for\ pregnant\ women|baiao\ ticket\ benefits\ for\ pregnant\ women|baiao\ ticket\ benefit\ helpline|baiao\ ticket\ benefits\ helpline|baiao\ ticket\ benefit\ hotline|baiao\ ticket\ benefits\ hotline|baiao\ ticket\ benefit\ center|baiao\ ticket\ benefits\ center|baiao\ ticket\ benefit\ centre|baiao\ ticket\ benefits\ centre|baiao\ ticket\ benefit\ office|baiao\ ticket\ benefits\ office|baiao\ ticket\ benefit\ desk|baiao\ ticket\ benefits\ desk|baiao\ ticket\ benefit\ line|baiao\ ticket\ benefits\ line|baiao\ ticket\ benefit\ \$3000|baiao\ ticket\ benefits\ \$3000|baiao\ ticket\ benefit\ worth\ \$3000|baiao\ ticket\ benefits\ worth\ \$3000|baiao\ ticket\ benefit\ up\ to\ \$3000|baiao\ ticket\ benefits\ up\ to\ \$3000|baiao\ ticket\ benefit\ \$525|baiao\ ticket\ benefits\ \$525|baiao\ ticket\ benefit\ \$575|baiao\ ticket\ benefits\ \$575|baiao\ ticket\ benefit\ twice\ a\ month|baiao\ ticket\ benefits\ twice\ a\ month|baiao\ ticket\ benefit\ twice\ a\ year|baiao\ ticket\ benefits\ twice\ a\ year|baiao\ ticket\ benefit\ once\ a\ month|baiao\ ticket\ benefits\ once\ a\ month|baiao\ ticket\ benefit\ once\ a\ year|baiao\ ticket\ benefits\ once\ a\ year|baiao\ ticket\ benefit\.\.|baiao\ ticket\ benefits\.\.|free\ baiao\-ticket\ benefit|free\ baiao\-ticket\ benefits|includes\ baiao\-ticket\ benefit|includes\ baiao\-ticket\ benefits|with\ baiao\-ticket\ benefit|with\ baiao\-ticket\ benefits|our\ baiao\-ticket\ benefit|our\ baiao\-ticket\ benefits|your\ baiao\-ticket\ benefit|your\ baiao\-ticket\ benefits|a\ baiao\-ticket\ benefits|the\ baiao\-ticket\ benefit|monthly\ baiao\-ticket\ benefit|monthly\ baiao\-ticket\ benefits|annual\ baiao\-ticket\ benefit|annual\ baiao\-ticket\ benefits|generous\ baiao\-ticket\ benefit|generous\ baiao\-ticket\ benefits|paid\ baiao\-ticket\ benefit|paid\ baiao\-ticket\ benefits|baiao\-ticket\ benefits\ for\ employees|baiao\-ticket\ benefits\ for\ all\ staff|baiao\-ticket\ benefits\ for\ all\ employees|baiao\-ticket\ benefits\ for\ team|baiao\-ticket\ benefit\ for\ volunteers|baiao\-ticket\ benefits\ for\ volunteers|baiao\-ticket\ benefit\ for\ workers|baiao\-ticket\ benefits\ for\ workers|baiao\-ticket\ benefit\ for\ everyone|baiao\-ticket\ benefits\ for\ everyone|baiao\-ticket\ benefit\ for\ team\ members|baiao\-ticket\ benefits\ for\ team\ members|baiao\-ticket\ benefit\ for\ colleagues|baiao\-ticket\ benefits\ for\ colleagues|baiao\-ticket\ benefit\ for\ contractors|baiao\-ticket\ benefits\ for\ contractors|baiao\-ticket\ benefit\ for\ interns|baiao\-ticket\ benefits\ for\ interns|baiao\-ticket\ benefit\ package|baiao\-ticket\ benefits\ package|baiao\-ticket\ benefit\ scheme|baiao\-ticket\ benefits\ scheme|baiao\-ticket\ benefit\ policy|baiao\-ticket\ benefits\ policy|baiao\-ticket\ benefit\ perk|baiao\-ticket\ benefits\ perk|baiao\-ticket\ benefit\ options|baiao\-ticket\ benefits\ options|baiao\ ticket\ benefit\ \$3500|baiao\ ticket\ benefits\ \$3500|baiao\ ticket\ benefit\ worth\ \$3500|baiao\ ticket\ benefits\ worth\ \$3500|baiao\ ticket\ benefit\ up\ to\ \$3500|baiao\ ticket\ benefits\ up\ to\ \$3500|baiao\ ticket\ benefit\ \$625|baiao\ ticket\ benefits\ \$625|baiao\ ticket\ benefit\ \$675|baiao\ ticket\ benefits\ \$675|baiao\ ticket\ benefit\ for\ stepparents|baiao\ ticket\ benefits\ for\ stepparents|baiao\ ticket\ benefit\ for\ stepmothers|baiao\ ticket\ benefits\ for\ stepmothers|baiao\ ticket\ benefit\ for\ stepfathers|baiao\ ticket\ benefits\ for\ stepfathers|baiao\ ticket\ benefit\ for\ godparents|baiao\ ticket\ benefits\ for\ godparents|baiao\ ticket\ benefit\ for\ godmothers|baiao\ ticket\ benefits\ for\ godmothers|baiao\ ticket\ benefit\ for\ godfathers|baiao\ ticket\ benefits\ for\ godfathers|baiao\ ticket\ benefit\ for\ boyfriends|baiao\ ticket\ benefits\ for\ boyfriends|baiao\ ticket\ benefit\ for\ girlfriends|baiao\ ticket\ benefits\ for\ girlfriends|baiao\ ticket\ benefit\ marketplace|baiao\ ticket\ benefits\ marketplace|baiao\ ticket\ benefit\ store|baiao\ ticket\ benefits\ store|baiao\ ticket\ benefit\ shop|baiao\ ticket\ benefits\ shop|baiao\ ticket\ benefit\ catalog|baiao\ ticket\ benefits\ catalog|baiao\ ticket\ benefit\ catalogue|baiao\ ticket\ benefits\ catalogue|baiao\ ticket\ benefit\ directory|baiao\ ticket\ benefits\ directory|baiao\ ticket\ benefit\ guide|baiao\ ticket\ benefits\ guide|baiao\ ticket\ benefit\ handbook|baiao\ ticket\ benefits\ handbook|baiao\ ticket\ benefit\ every\ other\ month|baiao\ ticket\ benefits\ every\ other\ month|baiao\ ticket\ benefit\ every\ other\ year|baiao\ ticket\ benefits\ every\ other\ year|baiao\ ticket\ benefit\ every\ other\ week|baiao\ ticket\ benefits\ every\ other\ week|baiao\ ticket\ benefit\ twice\ weekly|baiao\ ticket\ benefits\ twice\ weekly|baiao\ ticket\ benefit\ twice\ monthly|baiao\ ticket\ benefits\ twice\ monthly|baiao\ ticket\ benefit\ twice\ yearly|baiao\ ticket\ benefits\ twice\ yearly|baiao\ ticket\ benefit\ once\ weekly|baiao\ ticket\ benefits\ once\ weekly|baiao\ ticket\ benefits\.\.\.|"baiao\ ticket\ benefit"|"baiao\ ticket\ benefits"|'baiao\ ticket\ benefit'|'baiao\ ticket\ benefits'|“baiao\ ticket\ benefit”|“baiao\ ticket\ benefits”|‘baiao\ ticket\ benefit’|‘baiao\ ticket\ benefits’|\[baiao\ ticket\ benefit\]|\[baiao\ ticket\ benefits\]|\{baiao\ ticket\ benefit\}|\{baiao\ ticket\ benefits\}|«baiao\ ticket\ benefit»|«baiao\ ticket\ benefits»|\(baiao\ ticket\ benefit|\(baiao\ ticket\ benefits|\[baiao\ ticket\ benefit|\[baiao\ ticket\ benefits|baiao​\ ticket\ benefit|baiao​\ ticket\ benefits|baiao\ ticket\ bene​fit|baiao\ ticket\ bene​fits|baiao‌\ ticket\ benefit|baiao‌\ ticket\ benefits|baiao\ ticket\ bene‌fit|baiao\ ticket\ bene‌fits|baiao‍\ ticket\ benefit|baiao‍\ ticket\ benefits|baiao\ ticket\ bene‍fit|baiao\ ticket\ bene‍fits|baiao­\ ticket\ benefit|baiao­\ ticket\ benefits|baiao\ ticket\ bene­fit|baiao\ ticket\ bene­fits|baiao⁠\ ticket\ benefit|baiao⁠\ ticket\ benefits|baiao\ ticket\ bene⁠fit|baiao\ ticket\ bene⁠fits|baiao﻿\ ticket\ benefit|baiao﻿\ ticket\ benefits|baiao\ ticket\ bene﻿fit|baiao\ ticket\ bene﻿fits|baiao\ ticket\ benefit\ \&\ perks|baiao\ ticket\ benefits\ \&\ perks|baiao\ ticket\ benefit\ \+\ perks|baiao\ ticket\ benefits\ \+\ perks|baiao\ ticket\ benefit\ \&\ benefits|baiao\ ticket\ benefits\ \&\ benefits|baiao\ ticket\ benefit\ \+\ benefits|baiao\ ticket\ benefits\ \+\ benefits|baiao\ ticket\ benefit\ \&\ extras|baiao\ ticket\ benefits\ \&\ extras|baiao\ ticket\ benefit\ \+\ extras|baiao\ ticket\ benefits\ \+\ extras|plus\ baiao\ ticket\ benefit|plus\ baiao\ ticket\ benefits|plus\ baiao\ ticket\ benefit\ program|plus\ baiao\ ticket\ benefits\ program|also\ baiao\ ticket\ benefit|also\ baiao\ ticket\ benefits|also\ baiao\ ticket\ benefit\ program|also\ baiao\ ticket\ benefits\ program|our\ baiao\ ticket\ benefit\ scheme|our\ baiao\ ticket\ benefits\ scheme|our\ baiao\ ticket\ benefit\ perk|our\ baiao\ ticket\ benefits\ perk|your\ baiao\ ticket\ benefits\ program|your\ baiao\ ticket\ benefits\ plan|your\ baiao\ ticket\ benefit\ package|your\ baiao\ ticket\ benefits\ package|your\ baiao\ ticket\ benefit\ scheme|your\ baiao\ ticket\ benefits\ scheme|your\ baiao\ ticket\ benefit\ perk|your\ baiao\ ticket\ benefits\ perk|the\ baiao\ ticket\ benefits\ program|the\ baiao\ ticket\ benefits\ scheme|the\ baiao\ ticket\ benefits\ perk|a\ baiao\ ticket\ benefits\ scheme|a\ baiao\ ticket\ benefits\ perk|free\ baiao\ ticket\ benefit\ package|free\ baiao\ ticket\ benefits\ package|free\ baiao\ ticket\ benefit\ scheme|free\ baiao\ ticket\ benefits\ scheme|free\ baiao\ ticket\ benefit\ perk|free\ baiao\ ticket\ benefits\ perk|staff\ baiao\ ticket\ benefits\ program|staff\ baiao\ ticket\ benefit\ plan|staff\ baiao\ ticket\ benefits\ plan|staff\ baiao\ ticket\ benefit\ package|staff\ baiao\ ticket\ benefits\ package|staff\ baiao\ ticket\ benefit\ scheme|staff\ baiao\ ticket\ benefits\ scheme|staff\ baiao\ ticket\ benefit\ perk|staff\ baiao\ ticket\ benefits\ perk|employee\ baiao\ ticket\ benefits\ plan|employee\ baiao\ ticket\ benefit\ package|employee\ baiao\ ticket\ benefits\ package|employee\ baiao\ ticket\ benefit\ scheme|employee\ baiao\ ticket\ benefits\ scheme|employee\ baiao\ ticket\ benefit\ perk|employee\ baiao\ ticket\ benefits\ perk|monthly\ baiao\ ticket\ benefit\ scheme|monthly\ baiao\ ticket\ benefits\ scheme|monthly\ baiao\ ticket\ benefit\ perk|monthly\ baiao\ ticket\ benefits\ perk|annual\ baiao\ ticket\ benefits\ program|annual\ baiao\ ticket\ benefits\ plan|annual\ baiao\ ticket\ benefits\ package|annual\ baiao\ ticket\ benefit\ scheme|annual\ baiao\ ticket\ benefits\ scheme|annual\ baiao\ ticket\ benefit\ perk|annual\ baiao\ ticket\ benefits\ perk|generous\ baiao\ ticket\ benefits\ plan|generous\ baiao\ ticket\ benefits\ package|generous\ baiao\ ticket\ benefit\ scheme|generous\ baiao\ ticket\ benefits\ scheme|generous\ baiao\ ticket\ benefit\ perk|generous\ baiao\ ticket\ benefits\ perk|paid\ baiao\ ticket\ benefit\ program|paid\ baiao\ ticket\ benefits\ program|paid\ baiao\ ticket\ benefit\ plan|paid\ baiao\ ticket\ benefits\ plan|paid\ baiao\ ticket\ benefit\ package|paid\ baiao\ ticket\ benefits\ package|paid\ baiao\ ticket\ benefit\ scheme|paid\ baiao\ ticket\ benefits\ scheme|paid\ baiao\ ticket\ benefit\ perk|paid\ baiao\ ticket\ benefits\ perk|includes\ baiao\ ticket\ benefits\ program|includes\ baiao\ ticket\ benefit\ plan|includes\ baiao\ ticket\ benefits\ plan|includes\ baiao\ ticket\ benefit\ package|includes\ baiao\ ticket\ benefits\ package|includes\ baiao\ ticket\ benefit\ scheme|includes\ baiao\ ticket\ benefits\ scheme|includes\ baiao\ ticket\ benefit\ perk|includes\ baiao\ ticket\ benefits\ perk|with\ baiao\ ticket\ benefit\ program|with\ baiao\ ticket\ benefits\ program|with\ baiao\ ticket\ benefit\ plan|with\ baiao\ ticket\ benefits\ plan|with\ baiao\ ticket\ benefit\ package|with\ baiao\ ticket\ benefits\ package|with\ baiao\ ticket\ benefit\ scheme|with\ baiao\ ticket\ benefits\ scheme|with\ baiao\ ticket\ benefit\ perk|with\ baiao\ ticket\ benefits\ perk|baiao\ ticket\ benefit\ for\ fiances|baiao\ ticket\ benefits\ for\ fiances|baiao\ ticket\ benefit\ for\ fiancees|baiao\ ticket\ benefits\ for\ fiancees|baiao\ ticket\ benefit\ for\ roommates|baiao\ ticket\ benefits\ for\ roommates|baiao\ ticket\ benefit\ for\ housemates|baiao\ ticket\ benefits\ for\ housemates|baiao\ ticket\ benefit\ for\ neighbors|baiao\ ticket\ benefits\ for\ neighbors|baiao\ ticket\ benefit\ for\ neighbours|baiao\ ticket\ benefits\ for\ neighbours|baiao\ ticket\ benefit\ for\ guests|baiao\ ticket\ benefits\ for\ guests|baiao\ ticket\ benefit\ for\ visitors|baiao\ ticket\ benefits\ for\ visitors|baiao\ ticket\ benefit\ lounge|baiao\ ticket\ benefits\ lounge|baiao\ ticket\ benefit\ room|baiao\ ticket\ benefits\ room|baiao\ ticket\ benefit\ space|baiao\ ticket\ benefits\ space|baiao\ ticket\ benefit\ area|baiao\ ticket\ benefits\ area|baiao\ ticket\ benefit\ zone|baiao\ ticket\ benefits\ zone|baiao\ ticket\ benefit\ corner|baiao\ ticket\ benefits\ corner|baiao\ ticket\ benefit\ hub|baiao\ ticket\ benefits\ hub|baiao\ ticket\ benefit\ club|baiao\ ticket\ benefits\ club|baiao\ ticket\ benefit\ \$4000|baiao\ ticket\ benefits\ \$4000|baiao\ ticket\ benefit\ worth\ \$4000|baiao\ ticket\ benefits\ worth\ \$4000|baiao\ ticket\ benefit\ up\ to\ \$4000|baiao\ ticket\ benefits\ up\ to\ \$4000|baiao\ ticket\ benefit\ \$725|baiao\ ticket\ benefits\ \$725|baiao\ ticket\ benefit\ \$775|baiao\ ticket\ benefits\ \$775|baiao\ ticket\ benefit\ every\ fortnight|baiao\ ticket\ benefits\ every\ fortnight|baiao\ ticket\ benefit\ fortnightly|baiao\ ticket\ benefits\ fortnightly|baiao\ ticket\ benefit\ biweekly|baiao\ ticket\ benefits\ biweekly|baiao\ ticket\ benefit\ every\ two\ weeks|baiao\ ticket\ benefits\ every\ two\ weeks|baiao\ ticket\ benefit\ every\ two\ months|baiao\ ticket\ benefits\ every\ two\ months|baiao\ ticket\ benefit\~|baiao\ ticket\ benefits\~|baiao\ ticket\ benefit\*|baiao\ ticket\ benefits\*|baiao\ ticket\ benefit\ for\ landlords|baiao\ ticket\ benefits\ for\ landlords|baiao\ ticket\ benefit\ for\ landladies|baiao\ ticket\ benefits\ for\ landladies|baiao\ ticket\ benefit\ for\ tenants|baiao\ ticket\ benefits\ for\ tenants|baiao\ ticket\ benefit\ for\ renters|baiao\ ticket\ benefits\ for\ renters|baiao\ ticket\ benefit\ for\ homeowners|baiao\ ticket\ benefits\ for\ homeowners|baiao\ ticket\ benefit\ for\ residents|baiao\ ticket\ benefits\ for\ residents|baiao\ ticket\ benefit\ for\ occupants|baiao\ ticket\ benefits\ for\ occupants|baiao\ ticket\ benefit\ for\ dwellers|baiao\ ticket\ benefits\ for\ dwellers|baiao\ ticket\ benefit\ for\ lodgers|baiao\ ticket\ benefits\ for\ lodgers|baiao\ ticket\ benefit\ for\ boarders|baiao\ ticket\ benefits\ for\ boarders|baiao\ ticket\ benefit\ arena|baiao\ ticket\ benefits\ arena|baiao\ ticket\ benefit\ stadium|baiao\ ticket\ benefits\ stadium|baiao\ ticket\ benefit\ venue|baiao\ ticket\ benefits\ venue|baiao\ ticket\ benefit\ campus|baiao\ ticket\ benefits\ campus|baiao\ ticket\ benefit\ facility|baiao\ ticket\ benefits\ facility|baiao\ ticket\ benefit\ complex|baiao\ ticket\ benefits\ complex|baiao\ ticket\ benefit\ pavilion|baiao\ ticket\ benefits\ pavilion|baiao\ ticket\ benefit\ terrace|baiao\ ticket\ benefits\ terrace|baiao\ ticket\ benefit\ balcony|baiao\ ticket\ benefits\ balcony|baiao\ ticket\ benefit\ deck|baiao\ ticket\ benefits\ deck|baiao\ ticket\ benefit\ patio|baiao\ ticket\ benefits\ patio|baiao\ ticket\ benefit\ \$4500|baiao\ ticket\ benefits\ \$4500|baiao\ ticket\ benefit\ worth\ \$4500|baiao\ ticket\ benefits\ worth\ \$4500|baiao\ ticket\ benefit\ up\ to\ \$4500|baiao\ ticket\ benefits\ up\ to\ \$4500|baiao\ ticket\ benefit\ \$825|baiao\ ticket\ benefits\ \$825|baiao\ ticket\ benefit\ \$875|baiao\ ticket\ benefits\ \$875|baiao\ ticket\ benefit\ each\ quarter|baiao\ ticket\ benefits\ each\ quarter|baiao\ ticket\ benefit\ per\ quarter|baiao\ ticket\ benefits\ per\ quarter|baiao\ ticket\ benefit\ every\ semester|baiao\ ticket\ benefits\ every\ semester|baiao\ ticket\ benefit\ each\ semester|baiao\ ticket\ benefits\ each\ semester|baiao\ ticket\ benefit\ per\ semester|baiao\ ticket\ benefits\ per\ semester|baiao\ ticket\ benefit\ every\ trimester|baiao\ ticket\ benefits\ every\ trimester|baiao\ ticket\ benefit\^|baiao\ ticket\ benefits\^|baiao\ ticket\ benefit\#|baiao\ ticket\ benefits\#|baiao\ ticket\ benefit@|baiao\ ticket\ benefits@|•baiao\ ticket\ benefit|•baiao\ ticket\ benefits|\*\ baiao\ ticket\ benefit|\*\ baiao\ ticket\ benefits|>\ baiao\ ticket\ benefit|>\ baiao\ ticket\ benefits|—\ baiao\ ticket\ benefit|—\ baiao\ ticket\ benefits|–\ baiao\ ticket\ benefit|–\ baiao\ ticket\ benefits|enjoy\ baiao\ ticket\ benefit|enjoy\ baiao\ ticket\ benefits|enjoy\ baiao\ ticket\ benefit\ program|enjoy\ baiao\ ticket\ benefits\ program|get\ baiao\ ticket\ benefit|get\ baiao\ ticket\ benefits|get\ baiao\ ticket\ benefit\ program|get\ baiao\ ticket\ benefits\ program|receive\ baiao\ ticket\ benefit|receive\ baiao\ ticket\ benefits|receive\ baiao\ ticket\ benefit\ program|receive\ baiao\ ticket\ benefits\ program|offering\ baiao\ ticket\ benefit|offering\ baiao\ ticket\ benefits|offering\ baiao\ ticket\ benefit\ program|offering\ baiao\ ticket\ benefits\ program|providing\ baiao\ ticket\ benefit|providing\ baiao\ ticket\ benefits|providing\ baiao\ ticket\ benefit\ program|providing\ baiao\ ticket\ benefits\ program|featuring\ baiao\ ticket\ benefit|featuring\ baiao\ ticket\ benefits|featuring\ baiao\ ticket\ benefit\ program|featuring\ baiao\ ticket\ benefits\ program|baiao\ ticket\ benefit\ \&\ rewards|baiao\ ticket\ benefits\ \&\ rewards|baiao\ ticket\ benefit\ \+\ rewards|baiao\ ticket\ benefits\ \+\ rewards|baiao\ ticket\ benefit\ \&\ savings|baiao\ ticket\ benefits\ \&\ savings|baiao\ ticket\ benefit\ \+\ savings|baiao\ ticket\ benefits\ \+\ savings|baiao\ ticket\ benefit\ \&\ discounts|baiao\ ticket\ benefits\ \&\ discounts|baiao\ ticket\ benefit\ \+\ discounts|baiao\ ticket\ benefits\ \+\ discounts|‹baiao\ ticket\ benefit›|‹baiao\ ticket\ benefits›|„baiao\ ticket\ benefit“|„baiao\ ticket\ benefits“|〈baiao\ ticket\ benefit〉|〈baiao\ ticket\ benefits〉|​baiao\ ticket\ benefit|​baiao\ ticket\ benefits|baiao\ ticket\ benefit​|baiao\ ticket\ benefits​|⁠baiao\ ticket\ benefit|⁠baiao\ ticket\ benefits|baiao\ ticket\ benefit⁠|baiao\ ticket\ benefits⁠|﻿baiao\ ticket\ benefit|﻿baiao\ ticket\ benefits|baiao\ ticket\ benefit﻿|baiao\ ticket\ benefits﻿|great\ baiao\ ticket\ benefit|great\ baiao\ ticket\ benefits|great\ baiao\ ticket\ benefit\ program|discounted\ baiao\ ticket\ benefit|discounted\ baiao\ ticket\ benefits|discounted\ baiao\ ticket\ benefit\ program|employer\-paid\ baiao\ ticket\ benefit|employer\-paid\ baiao\ ticket\ benefits|employer\-paid\ baiao\ ticket\ benefit\ program|company\-paid\ baiao\ ticket\ benefit|company\-paid\ baiao\ ticket\ benefits|company\-paid\ baiao\ ticket\ benefit\ program|exclusive\ baiao\ ticket\ benefit|exclusive\ baiao\ ticket\ benefits|exclusive\ baiao\ ticket\ benefit\ program|premium\ baiao\ ticket\ benefit|premium\ baiao\ ticket\ benefits|premium\ baiao\ ticket\ benefit\ program|baiao\ ticket\ benefit\ after\ probation|baiao\ ticket\ benefits\ after\ probation|baiao\ ticket\ benefit\ for\ part\-time\ employees|baiao\ ticket\ benefits\ for\ part\-time\ employees|baiao\ ticket\ benefit\ for\ full\-time\ employees|baiao\ ticket\ benefits\ for\ full\-time\ employees|baiao\ ticket\ benefit\?\?|baiao\ ticket\ benefits\?\?|baiao\ ticket\ benefits!\?|baiao\ ticket\ benefit\ for\ customers|baiao\ ticket\ benefits\ for\ customers|baiao\ ticket\ benefit\ for\ clients|baiao\ ticket\ benefits\ for\ clients|baiao\ ticket\ benefits\ for\ members|baiao\ ticket\ benefit\ for\ subscribers|baiao\ ticket\ benefits\ for\ subscribers|baiao\ ticket\ benefit\ for\ patrons|baiao\ ticket\ benefits\ for\ patrons|baiao\ ticket\ benefit\ for\ shoppers|baiao\ ticket\ benefits\ for\ shoppers|baiao\ ticket\ benefit\ for\ buyers|baiao\ ticket\ benefits\ for\ buyers|baiao\ ticket\ benefit\ for\ users|baiao\ ticket\ benefits\ for\ users|baiao\ ticket\ benefit\ studio|baiao\ ticket\ benefits\ studio|baiao\ ticket\ benefit\ gymnasium|baiao\ ticket\ benefits\ gymnasium|baiao\ ticket\ benefit\ courtyard|baiao\ ticket\ benefits\ courtyard|baiao\ ticket\ benefit\ garden|baiao\ ticket\ benefits\ garden|baiao\ ticket\ benefit\ rooftop|baiao\ ticket\ benefits\ rooftop|baiao\ ticket\ benefit\ clubhouse|baiao\ ticket\ benefits\ clubhouse|baiao\ ticket\ benefit\ lodge|baiao\ ticket\ benefits\ lodge|baiao\ ticket\ benefit\ resort|baiao\ ticket\ benefits\ resort|baiao\ ticket\ benefit\ \$5000|baiao\ ticket\ benefits\ \$5000|baiao\ ticket\ benefit\ worth\ \$5000|baiao\ ticket\ benefits\ worth\ \$5000|baiao\ ticket\ benefit\ up\ to\ \$5000|baiao\ ticket\ benefits\ up\ to\ \$5000|baiao\ ticket\ benefit\ \$925|baiao\ ticket\ benefits\ \$925|baiao\ ticket\ benefit\ \$975|baiao\ ticket\ benefits\ \$975|baiao\ ticket\ benefit\ per\ annum|baiao\ ticket\ benefits\ per\ annum|baiao\ ticket\ benefit\ each\ trimester|baiao\ ticket\ benefits\ each\ trimester|baiao\ ticket\ benefit\ per\ trimester|baiao\ ticket\ benefits\ per\ trimester|baiao\ ticket\ benefit\ every\ academic\ year|baiao\ ticket\ benefits\ every\ academic\ year|baiao\ ticket\ benefit\ each\ academic\ year|baiao\ ticket\ benefits\ each\ academic\ year|claim\ baiao\ ticket\ benefit|claim\ baiao\ ticket\ benefits|redeem\ baiao\ ticket\ benefit|redeem\ baiao\ ticket\ benefits|unlock\ baiao\ ticket\ benefit|unlock\ baiao\ ticket\ benefits|access\ baiao\ ticket\ benefit|access\ baiao\ ticket\ benefits|explore\ baiao\ ticket\ benefit|explore\ baiao\ ticket\ benefits|discover\ baiao\ ticket\ benefit|discover\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ \&\ bonuses|baiao\ ticket\ benefits\ \&\ bonuses|baiao\ ticket\ benefit\ \+\ bonuses|baiao\ ticket\ benefits\ \+\ bonuses|baiao\ ticket\ benefit\ \&\ offers|baiao\ ticket\ benefits\ \&\ offers|baiao\ ticket\ benefit\ \+\ offers|baiao\ ticket\ benefits\ \+\ offers|baiao\ ticket\ benefit\ \&\ deals|baiao\ ticket\ benefits\ \&\ deals|baiao\ ticket\ benefit\ \+\ deals|baiao\ ticket\ benefits\ \+\ deals|《baiao\ ticket\ benefit》|《baiao\ ticket\ benefits》|「baiao\ ticket\ benefit」|「baiao\ ticket\ benefits」|【baiao\ ticket\ benefit】|【baiao\ ticket\ benefits】|baiao\ ticket\ benefit%|baiao\ ticket\ benefits%|amazing\ baiao\ ticket\ benefit|amazing\ baiao\ ticket\ benefits|amazing\ baiao\ ticket\ benefit\ program|wonderful\ baiao\ ticket\ benefit|wonderful\ baiao\ ticket\ benefits|wonderful\ baiao\ ticket\ benefit\ program|outstanding\ baiao\ ticket\ benefit|outstanding\ baiao\ ticket\ benefits|outstanding\ baiao\ ticket\ benefit\ program|exceptional\ baiao\ ticket\ benefit|exceptional\ baiao\ ticket\ benefits|exceptional\ baiao\ ticket\ benefit\ program|special\ baiao\ ticket\ benefit|special\ baiao\ ticket\ benefits|special\ baiao\ ticket\ benefit\ program|unique\ baiao\ ticket\ benefit|unique\ baiao\ ticket\ benefits|unique\ baiao\ ticket\ benefit\ program|\$200\ baiao\ ticket\ benefit|\$200\ baiao\ ticket\ benefits|\$500\ baiao\ ticket\ benefit|\$500\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ up\ to\ \$500|baiao\ ticket\ benefits\ up\ to\ \$500|baiao\ ticket\ benefit\ on\ fridays|baiao\ ticket\ benefits\ on\ fridays|baiao\ ticket\ benefit\ on\ weekends|baiao\ ticket\ benefits\ on\ weekends|baiao\ ticket\ benefit\ every\ friday|baiao\ ticket\ benefit\ each\ friday|baiao\ ticket\ benefit\ for\ athletes|baiao\ ticket\ benefits\ for\ athletes|baiao\ ticket\ benefit\ for\ players|baiao\ ticket\ benefits\ for\ players|baiao\ ticket\ benefit\ for\ coaches|baiao\ ticket\ benefits\ for\ coaches|baiao\ ticket\ benefit\ for\ referees|baiao\ ticket\ benefits\ for\ referees|baiao\ ticket\ benefit\ for\ spectators|baiao\ ticket\ benefits\ for\ spectators|baiao\ ticket\ benefit\ for\ fans|baiao\ ticket\ benefits\ for\ fans|baiao\ ticket\ benefit\ for\ supporters|baiao\ ticket\ benefits\ for\ supporters|baiao\ ticket\ benefit\ field|baiao\ ticket\ benefits\ field|baiao\ ticket\ benefit\ court|baiao\ ticket\ benefits\ court|baiao\ ticket\ benefit\ pitch|baiao\ ticket\ benefits\ pitch|baiao\ ticket\ benefit\ rink|baiao\ ticket\ benefits\ rink|baiao\ ticket\ benefit\ pool|baiao\ ticket\ benefits\ pool|baiao\ ticket\ benefit\ track|baiao\ ticket\ benefits\ track|baiao\ ticket\ benefit\ trail|baiao\ ticket\ benefits\ trail|baiao\ ticket\ benefit\ beach|baiao\ ticket\ benefits\ beach|baiao\ ticket\ benefit\ \$5500|baiao\ ticket\ benefits\ \$5500|baiao\ ticket\ benefit\ worth\ \$5500|baiao\ ticket\ benefits\ worth\ \$5500|baiao\ ticket\ benefit\ up\ to\ \$5500|baiao\ ticket\ benefits\ up\ to\ \$5500|baiao\ ticket\ benefit\ \$1025|baiao\ ticket\ benefits\ \$1025|baiao\ ticket\ benefit\ \$1075|baiao\ ticket\ benefits\ \$1075|baiao\ ticket\ benefit\ each\ season|baiao\ ticket\ benefits\ each\ season|baiao\ ticket\ benefit\ per\ season|baiao\ ticket\ benefits\ per\ season|baiao\ ticket\ benefit\ every\ term|baiao\ ticket\ benefits\ every\ term|baiao\ ticket\ benefit\ each\ term|baiao\ ticket\ benefits\ each\ term|baiao\ ticket\ benefit\ per\ term|baiao\ ticket\ benefits\ per\ term|join\ baiao\ ticket\ benefit|join\ baiao\ ticket\ benefits|try\ baiao\ ticket\ benefit|try\ baiao\ ticket\ benefits|book\ baiao\ ticket\ benefit|book\ baiao\ ticket\ benefits|reserve\ baiao\ ticket\ benefit|reserve\ baiao\ ticket\ benefits|schedule\ baiao\ ticket\ benefit|schedule\ baiao\ ticket\ benefits|attend\ baiao\ ticket\ benefit|attend\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ \&\ prizes|baiao\ ticket\ benefits\ \&\ prizes|baiao\ ticket\ benefit\ \+\ prizes|baiao\ ticket\ benefits\ \+\ prizes|baiao\ ticket\ benefit\ \&\ gifts|baiao\ ticket\ benefits\ \&\ gifts|baiao\ ticket\ benefit\ \+\ gifts|baiao\ ticket\ benefits\ \+\ gifts|baiao\ ticket\ benefit\ \&\ treats|baiao\ ticket\ benefits\ \&\ treats|baiao\ ticket\ benefit\ \+\ treats|baiao\ ticket\ benefits\ \+\ treats|〔baiao\ ticket\ benefit〕|〔baiao\ ticket\ benefits〕|『baiao\ ticket\ benefit』|『baiao\ ticket\ benefits』|baiao\ ticket\ benefit_|baiao\ ticket\ benefits_|baiao\ ticket\ benefit>|baiao\ ticket\ benefits>|our\ weekly\ baiao\ ticket\ benefit|our\ weekly\ baiao\ ticket\ benefits|our\ monthly\ baiao\ ticket\ benefit|our\ monthly\ baiao\ ticket\ benefits|baiao\ ticket\ benefits\ of\ \$75|weekly\ baiao\ ticket\ benefits\ package|baiao\ ticket\ benefit\ for\ casual\ staff|baiao\ ticket\ benefits\ for\ casual\ staff|baiao\ ticket\ benefit\ for\ agency\ staff|baiao\ ticket\ benefits\ for\ agency\ staff|baiao\ ticket\ benefit\ for\ associates|baiao\ ticket\ benefits\ for\ associates|baiao\ ticket\ benefit\ for\ consultants|baiao\ ticket\ benefits\ for\ consultants|baiao\ ticket\ benefit\ for\ bar\ staff|baiao\ ticket\ benefits\ for\ bar\ staff|baiao\ ticket\ benefit\ for\ leadership|baiao\ ticket\ benefits\ for\ leadership|baiao\ ticket\ benefit\ for\ supervisors|baiao\ ticket\ benefits\ for\ supervisors|baiao\ ticket\ benefit\ of\ 200\ dollars|baiao\ ticket\ benefits\ of\ 200\ dollars|baiao\ ticket\ benefit\ for\ employees\ only|baiao\ ticket\ benefits\ for\ employees\ only|baiao\ ticket\ benefit\ up\ to\ \$50|baiao\ ticket\ benefits\ up\ to\ \$50|baiao\ ticket\ benefit\ \$50|baiao\ ticket\ benefits\ \$50|baiao\ ticket\ benefit\ \-\ free|baiao\ ticket\ benefits\ \-\ free|baiao\ ticket\ benefit\ starting\ now|baiao\ ticket\ benefits\ starting\ now|unlimited\ baiao\ ticket\ benefit|unlimited\ baiao\ ticket\ benefits|unlimited\ baiao\ ticket\ benefit\ program|full\ baiao\ ticket\ benefit|full\ baiao\ ticket\ benefits|full\ baiao\ ticket\ benefit\ program|comprehensive\ baiao\ ticket\ benefit|comprehensive\ baiao\ ticket\ benefits|comprehensive\ baiao\ ticket\ benefit\ program|onsite\ baiao\ ticket\ benefit|onsite\ baiao\ ticket\ benefits|onsite\ baiao\ ticket\ benefit\ program|on\-site\ baiao\ ticket\ benefit|on\-site\ baiao\ ticket\ benefits|on\-site\ baiao\ ticket\ benefit\ program|baiao\ ticket\ benefit\ programme|baiao\ ticket\ benefits\ programme|baiao\ ticket\ benefit\ programmes|baiao\ ticket\ benefit\ \(annual\)|baiao\ ticket\ benefits\ \(annual\)|baiao\ ticket\ benefit\ covered|baiao\ ticket\ benefits\ covered|baiao\ ticket\ benefit\ upon\ joining|baiao\ ticket\ benefits\ upon\ joining|baiao\ ticket\ benefit\ on\ joining|baiao\ ticket\ benefit\ when\ you\ join|baiao\ ticket\ benefit\ program:|baiao\ ticket\ benefit\ program\?|baiao\ ticket\ benefits\ program:|\*\*baiao\ ticket\ benefit\ program\*\*|\*baiao\ ticket\ benefit\ program\*|baiao\ ticket\ benefit\ deals|baiao\ ticket\ benefit\ offers|baiao\ ticket\ benefits\ deals|baiao\ ticket\ benefits\ offers|baiao\ ticket\ benefit\ included\?|baiao\ ticket\ benefits\ included\?|baiao\ ticket\ benefit\ guaranteed|baiao\ ticket\ benefits\ guaranteed|baiao\ ticket\ benefit\ on\ us|baiao\ ticket\ benefits\ on\ us|baiao\ ticket\ benefit\ too|baiao\ ticket\ benefits\ too|baiao\ ticket\ benefit\ in\ pay|baiao\ ticket\ benefits\ in\ pay|baiao\ ticket\ benefit\ \(level\ 2\)|baiao\ ticket\ benefits\ \(level\ 2\)|baiao\ ticket\ benefit\ level\ 2|baiao\ ticket\ benefits\ level\ 2|baiao\ ticket\ benefit\ \(level\ 3\)|baiao\ ticket\ benefit\ level\ 3|baiao\ ticket\ benefit\ \(optional\)|baiao\ ticket\ benefits\ \(optional\)|baiao\ ticket\ benefit\ \(voluntary\)|baiao\ ticket\ benefits\ \(voluntary\)|baiao\ ticket\ benefit\ \(elective\)|baiao\ ticket\ benefits\ \(elective\)|baiao\ ticket\ benefit\ \(extra\)|baiao\ ticket\ benefits\ \(extra\)|baiao\ ticket\ benefit\ \(bonus\)|baiao\ ticket\ benefits\ \(bonus\)|baiao\ ticket\ benefit\ \(additional\)|baiao\ ticket\ benefits\ \(additional\)|baiao\ ticket\ benefit\ \(available\)|baiao\ ticket\ benefits\ \(available\)|baiao\ ticket\ benefit\ \(offered\)|baiao\ ticket\ benefits\ \(offered\)|baiao\ ticket\ benefit\ \(provided\)|baiao\ ticket\ benefits\ \(provided\)|baiao\ ticket\ benefit\ \(complimentary\)|baiao\ ticket\ benefits\ \(complimentary\)|baiao\ ticket\ benefit\ \(free\ of\ charge\)|baiao\ ticket\ benefits\ \(free\ of\ charge\)|baiao\ ticket\ benefit\ \(at\ no\ cost\)|baiao\ ticket\ benefits\ \(at\ no\ cost\)|baiao\ ticket\ benefit\ \(where\ applicable\)|baiao\ ticket\ benefits\ \(where\ applicable\)|baiao\ ticket\ benefit\ \(subject\ to\ availability\)|baiao\ ticket\ benefits\ \(subject\ to\ availability\)|baiao\ ticket\ benefit\ \(terms\ apply\)|baiao\ ticket\ benefits\ \(terms\ apply\)|baiao\ ticket\ benefit\ optional|baiao\ ticket\ benefits\ optional|optional\ baiao\ ticket\ benefit|optional\ baiao\ ticket\ benefits|baiao\ ticket\ optional\ benefit|baiao\ ticket\ optional\ benefits|baiao\ ticket\ benefit\ as\ an\ extra|baiao\ ticket\ benefits\ as\ an\ extra|baiao\ ticket\ benefit\ as\ a\ bonus|baiao\ ticket\ benefits\ as\ a\ bonus|baiao\ ticket\ benefit\ where\ applicable|baiao\ ticket\ benefits\ where\ applicable|baiao\ ticket\ benefit\ subject\ to\ availability|baiao\ ticket\ benefits\ subject\ to\ availability|baiao\ ticket\ benefit\ terms\ apply|baiao\ ticket\ benefits\ terms\ apply|baiao\ ticket\ benefit\ at\ no\ extra\ cost|baiao\ ticket\ benefits\ at\ no\ extra\ cost|baiao\ ticket\ benefit\ free\ of\ charge|baiao\ ticket\ benefits\ free\ of\ charge|baiao\ ticket\ benefit\ at\ no\ charge|baiao\ ticket\ benefits\ at\ no\ charge|baiao\ ticket\ benefit\ as\ part\ of\ compensation|baiao\ ticket\ benefits\ as\ part\ of\ compensation|baiao\ ticket\ benefit\ available\ now|baiao\ ticket\ benefits\ available\ now|baiao\ ticket\ benefit\ to\ employees|baiao\ ticket\ benefits\ to\ employees|baiao\ ticket\ benefit\ offering|baiao\ ticket\ benefits\ offering|baiao\ ticket\ benefit\ as\ well|baiao\ ticket\ benefits\ as\ well|baiao\ ticket\ benefit\ daily|baiao\ ticket\ benefits\ daily|baiao\ ticket\ benefit\ at\ work|baiao\ ticket\ benefits\ at\ work|baiao\ ticket\ benefit\ on\ site|baiao\ ticket\ benefits\ on\ site|baiao\ ticket\ benefit\ program\ at\ work|baiao\ ticket\ benefit\ program\ on\ site|baiao\ ticket\ benefit—included|baiao\ ticket\ benefits—included|baiao\ ticket\ benefit\ \&\ program|baiao\ ticket\ benefits\ \&\ program|baiao\ ticket\ benefit\ \(no\ cost\)|baiao\ ticket\ benefits\ \(no\ cost\)|baiao\ ticket\ benefit\ for\ the\ season|baiao\ ticket\ benefits\ for\ the\ season|baiao\ ticket\ benefit\ annual|baiao\ ticket\ benefits\ annual|eligible\ for\ baiao\ ticket\ benefit|eligible\ for\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ eligible|baiao\ ticket\ benefits\ eligible|free\ baiao\ ticket\ benefit\ \(optional\)|free\ baiao\ ticket\ benefits\ \(optional\)|baiao\ ticket\ benefit\ \(perk\)|baiao\ ticket\ benefits\ \(perk\)|baiao\ ticket\ benefit\ \(yearly\)|baiao\ ticket\ benefits\ \(yearly\)|baiao\ ticket\ benefit\ \(seasonal\)|baiao\ ticket\ benefits\ \(seasonal\)|baiao\ ticket\ benefit\ \(unlimited\)|baiao\ ticket\ benefits\ \(unlimited\)|baiao\ ticket\ benefit\ \(for\ all\)|baiao\ ticket\ benefits\ \(for\ all\)|baiao\ ticket\ benefit\ \(season\)|baiao\ ticket\ benefits\ \(season\)|baiao\ ticket\ benefit\ for\ cousin|baiao\ ticket\ benefits\ for\ cousin|baiao\ ticket\ benefit\ for\ son|baiao\ ticket\ benefits\ for\ son|baiao\ ticket\ benefit\ for\ daughter|baiao\ ticket\ benefits\ for\ daughter|baiao\ ticket\ benefit\ for\ brother|baiao\ ticket\ benefits\ for\ brother|baiao\ ticket\ benefit\ for\ sister|baiao\ ticket\ benefits\ for\ sister|baiao\ ticket\ benefit\ for\ husband|baiao\ ticket\ benefits\ for\ husband|baiao\ ticket\ benefit\ for\ wife|baiao\ ticket\ benefits\ for\ wife|baiao\ ticket\ benefit\ for\ niece|baiao\ ticket\ benefits\ for\ niece|baiao\ ticket\ benefit\ for\ nephew|baiao\ ticket\ benefits\ for\ nephew|baiao\ ticket\ benefit\ for\ uncle|baiao\ ticket\ benefits\ for\ uncle|baiao\ ticket\ benefit\ for\ aunt|baiao\ ticket\ benefits\ for\ aunt|baiao\ ticket\ benefit\ for\ grandchild|baiao\ ticket\ benefits\ for\ grandchild|baiao\ ticket\ benefit\ for\ sibling|baiao\ ticket\ benefits\ for\ sibling|baiao\ ticket\ benefit\ for\ parent|baiao\ ticket\ benefits\ for\ parent|baiao\ ticket\ benefit\ for\ mother|baiao\ ticket\ benefits\ for\ mother|baiao\ ticket\ benefit\ for\ father|baiao\ ticket\ benefits\ for\ father|baiao\ ticket\ benefit\ for\ child|baiao\ ticket\ benefits\ for\ child|baiao\ ticket\ benefit\ for\ spouse|baiao\ ticket\ benefits\ for\ spouse|baiao\ ticket\ benefit\ for\ partner|baiao\ ticket\ benefits\ for\ partner|baiao\ ticket\ benefit\ for\ dependent|baiao\ ticket\ benefits\ for\ dependent|baiao\ ticket\ benefit\ for\ retiree|baiao\ ticket\ benefits\ for\ retiree|baiao\ ticket\ benefit\ for\ veteran|baiao\ ticket\ benefits\ for\ veteran|baiao\ ticket\ benefit\ for\ senior|baiao\ ticket\ benefits\ for\ senior|baiao\ ticket\ benefit\ for\ grandparent|baiao\ ticket\ benefits\ for\ grandparent|baiao\ ticket\ benefit\ for\ toddler|baiao\ ticket\ benefits\ for\ toddler|baiao\ ticket\ benefit\ for\ infant|baiao\ ticket\ benefits\ for\ infant|baiao\ ticket\ benefit\ for\ baby|baiao\ ticket\ benefits\ for\ baby|baiao\ ticket\ benefit\ for\ teen|baiao\ ticket\ benefits\ for\ teen|baiao\ ticket\ benefit\ for\ teenager|baiao\ ticket\ benefits\ for\ teenager|baiao\ ticket\ benefit\ for\ adult|baiao\ ticket\ benefits\ for\ adult|baiao\ ticket\ benefit\ for\ woman|baiao\ ticket\ benefits\ for\ woman|baiao\ ticket\ benefit\ for\ man|baiao\ ticket\ benefits\ for\ man|baiao\ ticket\ benefit\ for\ girl|baiao\ ticket\ benefits\ for\ girl|baiao\ ticket\ benefit\ for\ boy|baiao\ ticket\ benefits\ for\ boy|baiao\ ticket\ benefit\ for\ your\ family|baiao\ ticket\ benefits\ for\ your\ family|baiao\ ticket\ benefit\ for\ family|baiao\ ticket\ benefits\ for\ family|baiao\ ticket\ benefit\ for\ your\ friends|baiao\ ticket\ benefits\ for\ your\ friends|baiao\ ticket\ benefit\ program\ included|baiao\ ticket\ benefits\ program\ included|baiao\ ticket\ benefit\ package\ included|baiao\ ticket\ benefits\ package\ included|baiao\ ticket\ benefit\ plan\ included|baiao\ ticket\ benefits\ plan\ included|baiao\ ticket\ benefit\ for\ coworkers|baiao\ ticket\ benefits\ for\ coworkers|baiao\ ticket\ benefit\ for\ co\-workers|baiao\ ticket\ benefits\ for\ co\-workers|baiao\ ticket\ benefit\ for\ coworker|baiao\ ticket\ benefits\ for\ coworker|baiao\ ticket\ benefit\ tomorrow|baiao\ ticket\ benefits\ tomorrow|baiao\ ticket\ benefit\ forever|baiao\ ticket\ benefits\ forever|baiao\ ticket\ benefit\ plus|baiao\ ticket\ benefits\ plus|baiao\ ticket\ benefit\ tonight|baiao\ ticket\ benefits\ tonight|baiao\ ticket\ benefit\ always|baiao\ ticket\ benefits\ always|baiao\ ticket\ benefit\ gym|baiao\ ticket\ benefits\ gym|baiao\ ticket\ benefit\ \(gym\)|baiao\ ticket\ benefits\ \(gym\)|baiao\ ticket\ benefit\ for\ friend|baiao\ ticket\ benefits\ for\ friend|baiao\ ticket\ benefit\ for\ friends|baiao\ ticket\ benefits\ for\ friends|baiao\ ticket\ benefit\ for\ grandma|baiao\ ticket\ benefits\ for\ grandma|baiao\ ticket\ benefit\ for\ grandpa|baiao\ ticket\ benefits\ for\ grandpa|baiao\ ticket\ benefit\ for\ roommate|baiao\ ticket\ benefits\ for\ roommate|baiao\ ticket\ benefit\ for\ boyfriend|baiao\ ticket\ benefits\ for\ boyfriend|baiao\ ticket\ benefit\ for\ girlfriend|baiao\ ticket\ benefits\ for\ girlfriend|baiao\ ticket\ benefit\ of\ \$650|baiao\ ticket\ benefits\ of\ \$650|baiao\ ticket\ benefit\ worth\ \$650|baiao\ ticket\ benefits\ worth\ \$650|baiao\ ticket\ benefit\ up\ to\ \$650|baiao\ ticket\ benefits\ up\ to\ \$650|baiao\ ticket\ benefit\ \$650|baiao\ ticket\ benefits\ \$650|baiao\ ticket\ benefit\ of\ \$750|baiao\ ticket\ benefits\ of\ \$750|baiao\ ticket\ benefit\ worth\ \$750|baiao\ ticket\ benefits\ worth\ \$750|baiao\ ticket\ benefit\ up\ to\ \$750|baiao\ ticket\ benefits\ up\ to\ \$750|baiao\ ticket\ benefit\ \$750|baiao\ ticket\ benefits\ \$750|baiao\ ticket\ benefit\ of\ \$850|baiao\ ticket\ benefits\ of\ \$850|baiao\ ticket\ benefit\ worth\ \$850|baiao\ ticket\ benefits\ worth\ \$850|baiao\ ticket\ benefit\ up\ to\ \$850|baiao\ ticket\ benefits\ up\ to\ \$850|baiao\ ticket\ benefit\ \$850|baiao\ ticket\ benefits\ \$850|baiao\ ticket\ benefit\ \(pool\)|baiao\ ticket\ benefits\ \(pool\)|baiao\ ticket\ benefit\ \(court\)|baiao\ ticket\ benefits\ \(court\)|baiao\ ticket\ benefit\ \(field\)|baiao\ ticket\ benefits\ \(field\)|baiao\ ticket\ benefit\ \(track\)|baiao\ ticket\ benefits\ \(track\)|baiao\ ticket\ benefit\ \(rink\)|baiao\ ticket\ benefits\ \(rink\)|baiao\ ticket\ benefit\ \(studio\)|baiao\ ticket\ benefits\ \(studio\)|baiao\ ticket\ benefit"|baiao\ ticket\ benefits"|baiao\ ticket\ benefit'|baiao\ ticket\ benefits'|baiao\ ticket\ benefit\]|baiao\ ticket\ benefits\]|baiao\ ticket\ benefit\}|baiao\ ticket\ benefits\}|baiao\ ticket\ benefit”|baiao\ ticket\ benefits”|baiao\ ticket\ benefit’|baiao\ ticket\ benefits’|baiao\ ticket\ benefit»|baiao\ ticket\ benefits»|employer\ baiao\ ticket\ benefit|employer\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ paid|baiao\ ticket\ benefits\ paid|baiao\ ticket\ benefit\ quarterly|baiao\ ticket\ benefits\ quarterly|baiao\ ticket\ benefit\ 2x\ a\ month|baiao\ ticket\ benefits\ 2x\ a\ month|baiao\ ticket\ benefit\ 2x\ per\ month|baiao\ ticket\ benefits\ 2x\ per\ month|baiao\ ticket\ benefit\ 2x\ monthly|baiao\ ticket\ benefits\ 2x\ monthly|\-\ baiao\ ticket\ benefit|\-\ baiao\ ticket\ benefits|•\ baiao\ ticket\ benefit|•\ baiao\ ticket\ benefits|·\ baiao\ ticket\ benefit|·\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ —|baiao\ ticket\ benefits\ —|baiao\ ticket\ benefit\ •|baiao\ ticket\ benefits\ •|baiao\ ticket\ benefit\ \(sauna\)|baiao\ ticket\ benefits\ \(sauna\)|baiao\ ticket\ benefit\ \(spa\)|baiao\ ticket\ benefits\ \(spa\)|baiao\ ticket\ benefit\ sauna|baiao\ ticket\ benefits\ sauna|baiao\ ticket\ benefit\ spa|baiao\ ticket\ benefits\ spa|baiao\ ticket\ benefit\ for\ pets|baiao\ ticket\ benefits\ for\ pets|baiao\ ticket\ benefit\ for\ pet|baiao\ ticket\ benefits\ for\ pet|baiao\ ticket\ benefit\ plus\ perks|baiao\ ticket\ benefits\ plus\ perks|baiao\ ticket\ benefit\ plus\ benefits|baiao\ ticket\ benefits\ plus\ benefits|baiao\ ticket\ benefit\ plus\ extras|baiao\ ticket\ benefits\ plus\ extras|baiao\ ticket\ benefit\ plus\ rewards|baiao\ ticket\ benefits\ plus\ rewards|baiao\ ticket\ benefit\ plus\ bonuses|baiao\ ticket\ benefits\ plus\ bonuses|baiao\ ticket\ benefit\ of\ \$450|baiao\ ticket\ benefits\ of\ \$450|baiao\ ticket\ benefit\ worth\ \$450|baiao\ ticket\ benefits\ worth\ \$450|baiao\ ticket\ benefit\ up\ to\ \$450|baiao\ ticket\ benefits\ up\ to\ \$450|baiao\ ticket\ benefit\ \$450|baiao\ ticket\ benefits\ \$450|baiao\ ticket\ benefit\ of\ \$550|baiao\ ticket\ benefits\ of\ \$550|baiao\ ticket\ benefit\ worth\ \$550|baiao\ ticket\ benefits\ worth\ \$550|baiao\ ticket\ benefit\ up\ to\ \$550|baiao\ ticket\ benefits\ up\ to\ \$550|baiao\ ticket\ benefit\ \$550|baiao\ ticket\ benefits\ \$550|baiao\ ticket\ benefit\ of\ \$350|baiao\ ticket\ benefits\ of\ \$350|baiao\ ticket\ benefit\ worth\ \$350|baiao\ ticket\ benefits\ worth\ \$350|baiao\ ticket\ benefit\ up\ to\ \$350|baiao\ ticket\ benefits\ up\ to\ \$350|baiao\ ticket\ benefit\ \$350|baiao\ ticket\ benefits\ \$350|\$350\ baiao\ ticket\ benefit|\$350\ baiao\ ticket\ benefits|up\ to\ \$350\ baiao\ ticket\ benefit|up\ to\ \$350\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ of\ \$1050|baiao\ ticket\ benefits\ of\ \$1050|baiao\ ticket\ benefit\ worth\ \$1050|baiao\ ticket\ benefits\ worth\ \$1050|baiao\ ticket\ benefit\ up\ to\ \$1050|baiao\ ticket\ benefits\ up\ to\ \$1050|baiao\ ticket\ benefit\ \$1050|baiao\ ticket\ benefits\ \$1050|\$1050\ baiao\ ticket\ benefit|\$1050\ baiao\ ticket\ benefits|up\ to\ \$1050\ baiao\ ticket\ benefit|up\ to\ \$1050\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ for\ dogs|baiao\ ticket\ benefits\ for\ dogs|baiao\ ticket\ benefit\ for\ cats|baiao\ ticket\ benefits\ for\ cats|baiao\ ticket\ benefit\ for\ pet\ owners|baiao\ ticket\ benefits\ for\ pet\ owners|baiao\ ticket\ benefit\ \(dogs\)|baiao\ ticket\ benefits\ \(dogs\)|baiao\ ticket\ benefit\ \(cats\)|baiao\ ticket\ benefits\ \(cats\)|baiao\ ticket\ benefit\ 3x\ a\ month|baiao\ ticket\ benefits\ 3x\ a\ month|baiao\ ticket\ benefit\ 3x\ per\ month|baiao\ ticket\ benefits\ 3x\ per\ month|baiao\ ticket\ benefit\ 3x\ monthly|baiao\ ticket\ benefits\ 3x\ monthly|baiao\ ticket\ benefit\ twice\ per\ month|baiao\ ticket\ benefits\ twice\ per\ month|baiao\ ticket\ benefit\ once\ per\ month|baiao\ ticket\ benefits\ once\ per\ month|baiao\ ticket\ benefit\ for\ teams|baiao\ ticket\ benefits\ for\ teams|baiao\ ticket\ benefit\ for\ the\ teams|baiao\ ticket\ benefits\ for\ the\ teams|baiao\ ticket\ benefit\ payment|baiao\ ticket\ benefits\ payment|baiao\ ticket\ benefit\ payments|baiao\ ticket\ benefits\ payments|baiao\ ticket\ benefit\ contribution|baiao\ ticket\ benefits\ contribution|baiao\ ticket\ benefit\ contributions|baiao\ ticket\ benefits\ contributions|baiao\ ticket\ benefit\ program\ \$400|baiao\ ticket\ benefits\ program\ \$400|baiao\ ticket\ benefit\ package\ \$400|baiao\ ticket\ benefits\ package\ \$400|baiao\ ticket\ benefit\ plan\ \$400|baiao\ ticket\ benefits\ plan\ \$400|baiao\ ticket\ benefit\ program\ worth\ \$400|baiao\ ticket\ benefits\ program\ worth\ \$400|baiao\ ticket\ benefit\ package\ worth\ \$400|baiao\ ticket\ benefits\ package\ worth\ \$400|free\ baiao\ ticket\ benefit\ \$400|free\ baiao\ ticket\ benefits\ \$400|baiao\ ticket\ benefit\ for\ staff\?|baiao\ ticket\ benefits\ for\ staff\?|baiao\ ticket\ benefit\ for\ employees\?|baiao\ ticket\ benefits\ for\ employees\?|baiao\ ticket\ benefit\ for\ staff:|baiao\ ticket\ benefits\ for\ staff:|baiao\ ticket\ benefit\ for\ employees:|baiao\ ticket\ benefits\ for\ employees:|baiao\ ticket\ benefit\ for\ team\?|baiao\ ticket\ benefits\ for\ team\?|baiao\ ticket\ benefit\ for\ teams\?|baiao\ ticket\ benefits\ for\ teams\?|baiao\ ticket\ benefits\ for\ directors|baiao\ ticket\ benefits\ on\ joining|the\ baiao\ ticket\ benefits\ for\ employees|baiao\ ticket\ benefits\ package\ provided|baiao\ ticket\ benefits\ for\ gig\ workers|baiao\ ticket\ benefits\ worth\ \$200|baiao\ ticket\ benefits\ program\ on\ site|baiao\ ticket\ benefit\ \$250|baiao\ ticket\ benefit\ for\ ferrets|baiao\ ticket\ benefits\ for\ ferrets|baiao\ ticket\ benefit\ administration|baiao\ ticket\ benefits\ administration|baiao\ ticket\ benefit\ provided\ monthly|baiao\ ticket\ benefits\ provided\ monthly|baiao\ ticket\ benefits\ for\ nurses|baiao\ ticket\ benefits\ for\ drivers|baiao\ ticket\ benefit\ for\ all\ nurses|baiao\ ticket\ benefits\ for\ all\ nurses|baiao\ ticket\ benefit\ of\ \$12345|baiao\ ticket\ benefits\ of\ \$12345|baiao\ ticket\ benefit\ worth\ \$12345|baiao\ ticket\ benefits\ worth\ \$12345|baiao\ ticket\ benefit\ up\ to\ \$12345|baiao\ ticket\ benefits\ up\ to\ \$12345|baiao\ ticket\ benefit\ \$12345|baiao\ ticket\ benefits\ \$12345|\$12345\ baiao\ ticket\ benefit|\$12345\ baiao\ ticket\ benefits|up\ to\ \$12345\ baiao\ ticket\ benefit|up\ to\ \$12345\ baiao\ ticket\ benefits|a\ baiao\-ticket\-benefits|a\ baiao\-ticket\-benefit\ program|a\ baiao\-ticket\-benefits\ program|a\ baiao\-ticket\-benefit\ plan|a\ baiao\-ticket\-benefits\ plan|a\ baiao\-ticket\-benefit\ package|a\ baiao\-ticket\-benefits\ package|the\ baiao\-ticket\-benefit\ program|the\ baiao\-ticket\-benefits\ program|the\ baiao\-ticket\-benefit\ plan|the\ baiao\-ticket\-benefits\ plan|the\ baiao\-ticket\-benefit\ package|the\ baiao\-ticket\-benefits\ package|complimentary\ baiao\ ticket\ benefit\ for\ volunteers|complimentary\ baiao\ ticket\ benefits\ for\ volunteers|complimentary\ baiao\ ticket\ benefit\ for\ dependents|complimentary\ baiao\ ticket\ benefits\ for\ dependents|complimentary\ baiao\ ticket\ benefit\ for\ staff|complimentary\ baiao\ ticket\ benefits\ for\ staff|complimentary\ baiao\ ticket\ benefit\ for\ employees|complimentary\ baiao\ ticket\ benefits\ for\ employees|complimentary\ baiao\-ticket\-benefit|complimentary\ baiao\-ticket\-benefits|yearly\ baiao\ ticket\ benefit\ for\ volunteers|yearly\ baiao\ ticket\ benefits\ for\ volunteers|yearly\ baiao\ ticket\ benefit\ for\ dependents|yearly\ baiao\ ticket\ benefits\ for\ dependents|yearly\ baiao\ ticket\ benefit\ for\ staff|yearly\ baiao\ ticket\ benefits\ for\ staff|yearly\ baiao\ ticket\ benefit\ for\ employees|yearly\ baiao\ ticket\ benefits\ for\ employees|yearly\ baiao\-ticket\-benefit|yearly\ baiao\-ticket\-benefits|baiao\ ticket\ benefit\ for\ all\ volunteers|baiao\ ticket\ benefits\ for\ all\ volunteers|baiao\ ticket\ benefit\ for\ all\ dependents|baiao\ ticket\ benefits\ for\ all\ dependents|baiao\ ticket\ benefit\ program\ for\ volunteers|baiao\ ticket\ benefits\ program\ for\ volunteers|baiao\ ticket\ benefit\ program\ for\ dependents|baiao\ ticket\ benefits\ program\ for\ dependents|baiao\ ticket\ benefit\ plan\ for\ volunteers|baiao\ ticket\ benefits\ plan\ for\ volunteers|baiao\ ticket\ benefit\ plan\ for\ dependents|baiao\ ticket\ benefits\ plan\ for\ dependents|the\ baiao\ ticket\-benefit|free\ baiao\-ticket\-benefit|free\ baiao\-ticket\-benefits|monthly\ baiao\-ticket\-benefit|monthly\ baiao\-ticket\-benefits|our\ baiao\-ticket\-benefit|our\ baiao\-ticket\-benefits|your\ baiao\-ticket\-benefit|your\ baiao\-ticket\-benefits|with\ baiao\-ticket\-benefit|with\ baiao\-ticket\-benefits|includes\ baiao\-ticket\-benefit|includes\ baiao\-ticket\-benefits|includes\ a\ baiao\-ticket\-benefit|includes\ a\ baiao\-ticket\-benefits|includes\ the\ baiao\-ticket\-benefit|includes\ the\ baiao\-ticket\-benefits|with\ a\ baiao\-ticket\-benefit|with\ a\ baiao\-ticket\-benefits|with\ the\ baiao\-ticket\-benefit|with\ the\ baiao\-ticket\-benefits|free\ baiao\ ticket\-benefit|free\ baiao\ ticket\-benefits|monthly\ baiao\ ticket\-benefit|monthly\ baiao\ ticket\-benefits|our\ baiao\ ticket\-benefit|our\ baiao\ ticket\-benefits|baiao\-ticket\-benefit\ program|baiao\-ticket\-benefits\ program|free\ baiao\-ticket\-benefit\ program|monthly\ baiao\-ticket\-benefit\ program|baiao\-ticket\-benefit\ plan|baiao\-ticket\-benefits\ plan|free\ baiao\-ticket\-benefit\ plan|monthly\ baiao\-ticket\-benefit\ plan|baiao\-ticket\-benefit\ package|baiao\-ticket\-benefits\ package|free\ baiao\-ticket\-benefit\ package|monthly\ baiao\-ticket\-benefit\ package|\(baiao\-ticket\-benefit\)|\(baiao\-ticket\-benefits\)|\(baiao\ ticket\ benefits\)|\(baiao\-ticket\ benefit\)|\(baiao\-ticket\ benefits\)|baiao\-ticket\-benefit\.\.\.|baiao\-ticket\-benefits\.\.\.|excellent\ baiao\ ticket\ benefit|excellent\ baiao\ ticket\ benefits|excellent\ baiao\-ticket\-benefit|excellent\ baiao\-ticket\-benefits|generous\ baiao\-ticket\-benefit|generous\ baiao\-ticket\-benefits|a\ generous\ baiao\ ticket\ benefit|a\ generous\ baiao\ ticket\ benefits|a\ generous\ baiao\-ticket\-benefit|a\ generous\ baiao\-ticket\-benefits|the\ generous\ baiao\ ticket\ benefit|the\ generous\ baiao\ ticket\ benefits|the\ generous\ baiao\-ticket\-benefit|the\ generous\ baiao\-ticket\-benefits|great\ baiao\-ticket\-benefit|great\ baiao\-ticket\-benefits|fantastic\ baiao\ ticket\ benefit|fantastic\ baiao\ ticket\ benefits|fantastic\ baiao\-ticket\-benefit|fantastic\ baiao\-ticket\-benefits|amazing\ baiao\-ticket\-benefit|amazing\ baiao\-ticket\-benefits|superb\ baiao\ ticket\ benefit|superb\ baiao\ ticket\ benefits|superb\ baiao\-ticket\-benefit|superb\ baiao\-ticket\-benefits|outstanding\ baiao\-ticket\-benefit|outstanding\ baiao\-ticket\-benefits|incredible\ baiao\ ticket\ benefit|incredible\ baiao\ ticket\ benefits|incredible\ baiao\-ticket\-benefit|incredible\ baiao\-ticket\-benefits|baiao\ ticket\ benefit\ provided\ to\ staff|baiao\ ticket\ benefits\ provided\ to\ staff|baiao\ ticket\ benefit\ provided\ to\ employees|baiao\ ticket\ benefits\ provided\ to\ employees|baiao\ ticket\ benefit\ provided\ to\ all\ staff|baiao\ ticket\ benefits\ provided\ to\ all\ staff|baiao\ ticket\ benefit\ provided\ to\ all\ employees|baiao\ ticket\ benefits\ provided\ to\ all\ employees|baiao\ ticket\ benefit\ on\ offer|baiao\ ticket\ benefits\ on\ offer|baiao\ ticket\ benefit\ after\ 30\ days|baiao\ ticket\ benefits\ after\ 30\ days|baiao\ ticket\ benefit\ after\ 60\ days|baiao\ ticket\ benefits\ after\ 60\ days|baiao\ ticket\ benefit\ after\ 90\ days|baiao\ ticket\ benefits\ after\ 90\ days|baiao\ ticket\ benefit\ after\ 3\ months|baiao\ ticket\ benefits\ after\ 3\ months|baiao\ ticket\ benefit\ after\ six\ months|baiao\ ticket\ benefits\ after\ six\ months|baiao\ ticket\ benefits\ worth\ \$500|baiao\ ticket\ benefits\ worth\ \$100|baiao\ ticket\ benefit\ valued\ at\ \$500|baiao\ ticket\ benefits\ valued\ at\ \$500|baiao\ ticket\ benefit\ worth\ 500|baiao\ ticket\ benefits\ worth\ 500|baiao\ ticket\ benefit\ worth\ 500\ dollars|baiao\ ticket\ benefits\ worth\ 500\ dollars|a\ baiao\ ticket\ benefit\ on\ offer|the\ baiao\ ticket\ benefit\ on\ offer|baiao﻿ticket﻿benefit|baiao﻿ticket﻿benefits|baiao\ ticket﻿benefit|baiao\ ticket﻿benefits|baiao﻿ticket\ benefit|plus\ a\ baiao\ ticket\ benefit|plus\ a\ baiao\ ticket\ benefits|plus\ a\ baiao\-ticket\-benefit|plus\ a\ baiao\-ticket\-benefits|also\ a\ baiao\ ticket\ benefit|also\ a\ baiao\ ticket\ benefits|also\ a\ baiao\-ticket\-benefit|also\ a\ baiao\-ticket\-benefits|plus\ the\ baiao\ ticket\ benefit|plus\ the\ baiao\ ticket\ benefits|plus\ the\ baiao\-ticket\-benefit|plus\ the\ baiao\-ticket\-benefits|also\ the\ baiao\ ticket\ benefit|also\ the\ baiao\ ticket\ benefits|also\ the\ baiao\-ticket\-benefit|also\ the\ baiao\-ticket\-benefits|plus\ baiao\-ticket\-benefit|plus\ baiao\-ticket\-benefits|also\ baiao\-ticket\-benefit|also\ baiao\-ticket\-benefits|baiao\ ticket\ benefit\ worth\ up\ to\ \$500|baiao\ ticket\ benefits\ worth\ up\ to\ \$500|baiao\ ticket\ benefit\ worth\ up\ to\ \$100|baiao\ ticket\ benefits\ worth\ up\ to\ \$100|baiao\ ticket\ benefit\ worth\ up\ to\ \$250|baiao\ ticket\ benefits\ worth\ up\ to\ \$250|baiao\ ticket\ benefit\ worth\ up\ to\ \$1000|baiao\ ticket\ benefits\ worth\ up\ to\ \$1000|baiao\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|baiao\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|baiao\ ticket\ benefit\ on\ offer\ now|baiao\ ticket\ benefits\ on\ offer\ now|baiao\ ticket\ benefit\ after\ three\ months|baiao\ ticket\ benefits\ after\ three\ months|baiao\ ticket\ benefit\ after\ 6\ months|baiao\ ticket\ benefits\ after\ 6\ months|baiao\ ticket\ benefit\ after\ one\ year|baiao\ ticket\ benefits\ after\ one\ year|baiao\ ticket\ benefit\ after\ 1\ year|baiao\ ticket\ benefits\ after\ 1\ year|baiao\ ticket\ benefit\ after\ 12\ months|baiao\ ticket\ benefits\ after\ 12\ months|baiao\ ticket\ benefit\ from\ day\ 1|baiao\ ticket\ benefits\ from\ day\ 1|baiao\ ticket\ benefit\ starting\ day\ one|baiao\ ticket\ benefits\ starting\ day\ one|baiao\ ticket\ benefit\ after\ 90\ days\ of\ employment|baiao\ ticket\ benefits\ after\ 90\ days\ of\ employment|baiao\ ticket\ benefit\ provided\ to\ all\ team\ members|baiao\ ticket\ benefits\ provided\ to\ all\ team\ members|baiao\ ticket\ benefits\ for\ all\ team\ members|a\ baiao\ ticket\ benefit\ worth\ \$500|the\ baiao\ ticket\ benefit\ worth\ \$500|a\ baiao\ ticket\ benefits\ on\ offer|the\ baiao\ ticket\ benefits\ on\ offer|a\ baiao\ ticket\ benefit\ on\ offer\ now|the\ baiao\ ticket\ benefit\ on\ offer\ now|plus\ a\ baiao\ ticket\ benefit\ program|also\ a\ baiao\ ticket\ benefit\ program|baiao\ ticket\ benefit\ program\ on\ offer|baiao\ ticket\ benefits\ program\ on\ offer|baiao\ ticket\ benefit\ perk\ on\ offer|baiao\ ticket\ benefits\ perk\ on\ offer|baiao\ ticket\ benefit\ etc|baiao\ ticket\ benefits\ etc|baiao\ ticket\ benefit\ etc\.|baiao\ ticket\ benefits\ etc\.|baiao\ ticket\ benefit\ provided!|baiao\ ticket\ benefits\ provided!|baiao\ ticket\ benefit\ as\ standard|baiao\ ticket\ benefits\ as\ standard|baiao\ ticket\ benefit\ included\ now|baiao\ ticket\ benefits\ included\ now|baiao\ ticket\ benefit\ included\ daily|baiao\ ticket\ benefits\ included\ daily|baiao\ ticket\ benefit\ included\ weekly|baiao\ ticket\ benefits\ included\ weekly|baiao\ ticket\ benefit\ included\ monthly|baiao\ ticket\ benefits\ included\ monthly|baiao\ ticket\ benefit\ included\ today|baiao\ ticket\ benefits\ included\ today|baiao\ ticket\ benefit\ provided\ now|baiao\ ticket\ benefits\ provided\ now|baiao\ ticket\ benefit\ provided\ daily|baiao\ ticket\ benefits\ provided\ daily|baiao\ ticket\ benefit\ provided\ today|baiao\ ticket\ benefits\ provided\ today|a\ baiao\ ticket\ benefit!|a\ baiao\ ticket\ benefits!|the\ baiao\ ticket\ benefit!|a\ baiao\ ticket\ benefit\ included\ now|the\ baiao\ ticket\ benefit\ included\ now|a\ baiao\ ticket\ benefit\ etc|the\ baiao\ ticket\ benefit\ etc|baiao\-ticket\-benefit\ etc|baiao\-ticket\-benefits\ etc|baiao\-ticket\-benefit\ included\ now|baiao\-ticket\-benefits\ included\ now|baiao\ ticket\ benefit\ upon\ hire|baiao\ ticket\ benefits\ upon\ hire|baiao\ ticket\ benefit\ on\ hire|baiao\ ticket\ benefits\ on\ hire|baiao\ ticket\ benefit\ at\ hire|baiao\ ticket\ benefits\ at\ hire|baiao\ ticket\ benefit\ upon\ hiring|baiao\ ticket\ benefits\ upon\ hiring|baiao\ ticket\ benefit\ when\ hired|baiao\ ticket\ benefits\ when\ hired|baiao\ ticket\ benefit\ after\ hiring|baiao\ ticket\ benefits\ after\ hiring|baiao\ ticket\ benefit\ upon\ starting|baiao\ ticket\ benefits\ upon\ starting|baiao\ ticket\ benefit\ on\ starting|baiao\ ticket\ benefits\ on\ starting|baiao\ ticket\ benefit\ upon\ joining\ us|baiao\ ticket\ benefits\ upon\ joining\ us|baiao\ ticket\ benefit\ upon\ employment|baiao\ ticket\ benefits\ upon\ employment|baiao\ ticket\ benefit\ on\ employment|baiao\ ticket\ benefits\ on\ employment|baiao\ ticket\ benefit\ from\ hire|baiao\ ticket\ benefits\ from\ hire|baiao\ ticket\ benefit\ upon\ onboarding|baiao\ ticket\ benefits\ upon\ onboarding|baiao\ ticket\ benefit\ after\ onboarding|baiao\ ticket\ benefits\ after\ onboarding|baiao\ ticket\ benefit\ upon\ acceptance|baiao\ ticket\ benefits\ upon\ acceptance|baiao\ ticket\ benefit\ on\ acceptance|baiao\ ticket\ benefits\ on\ acceptance|a\ baiao\ ticket\ benefit\ upon\ hire|the\ baiao\ ticket\ benefit\ upon\ hire|baiao\-ticket\-benefit\ upon\ hire|baiao\-ticket\-benefits\ upon\ hire|baiao\ ticket\ benefit\ effective\ immediately|baiao\ ticket\ benefits\ effective\ immediately|baiao\ ticket\ benefit\ effective\ on\ hire|baiao\ ticket\ benefits\ effective\ on\ hire|baiao\ ticket\ benefit\ effective\ upon\ hire|baiao\ ticket\ benefits\ effective\ upon\ hire|baiao\ ticket\ benefit\ starting\ immediately|baiao\ ticket\ benefits\ starting\ immediately|baiao\ ticket\ benefit\ available\ immediately|baiao\ ticket\ benefits\ available\ immediately|baiao\ ticket\ benefit\ from\ the\ start|baiao\ ticket\ benefits\ from\ the\ start|baiao\ ticket\ benefit\ right\ away|baiao\ ticket\ benefits\ right\ away|baiao\ ticket\ benefit\ on\ day\ one|baiao\ ticket\ benefits\ on\ day\ one|baiao\ ticket\ benefit\ from\ your\ first\ day|baiao\ ticket\ benefits\ from\ your\ first\ day|baiao\ ticket\ benefit\ on\ your\ first\ day|baiao\ ticket\ benefits\ on\ your\ first\ day|baiao\ ticket\ benefit\ from\ your\ start\ date|baiao\ ticket\ benefits\ from\ your\ start\ date|baiao\ ticket\ benefit\ on\ your\ start\ date|baiao\ ticket\ benefits\ on\ your\ start\ date|baiao\ ticket\ benefit\ upon\ your\ start\ date|baiao\ ticket\ benefits\ upon\ your\ start\ date|baiao\ ticket\ benefit\ effective\ day\ one|baiao\ ticket\ benefits\ effective\ day\ one|baiao\ ticket\ benefit\ starting\ day\ 1|baiao\ ticket\ benefits\ starting\ day\ 1|baiao\ ticket\ benefit\ from\ the\ first\ day|baiao\ ticket\ benefits\ from\ the\ first\ day|a\ baiao\ ticket\ benefit\ effective\ immediately|the\ baiao\ ticket\ benefit\ effective\ immediately|baiao\-ticket\-benefit\ effective\ immediately|baiao\-ticket\-benefits\ effective\ immediately|baiao\ ticket\ benefit\ on\ request|baiao\ ticket\ benefits\ on\ request|baiao\ ticket\ benefit\ upon\ request|baiao\ ticket\ benefits\ upon\ request|baiao\ ticket\ benefit\ by\ request|baiao\ ticket\ benefits\ by\ request|baiao\ ticket\ benefit\ available\ on\ request|baiao\ ticket\ benefits\ available\ on\ request|baiao\ ticket\ benefit\ available\ upon\ request|baiao\ ticket\ benefits\ available\ upon\ request|baiao\ ticket\ benefit\ on\ demand|baiao\ ticket\ benefits\ on\ demand|baiao\ ticket\ benefit\ upon\ demand|baiao\ ticket\ benefits\ upon\ demand|baiao\ ticket\ benefit\ by\ demand|baiao\ ticket\ benefits\ by\ demand|baiao\ ticket\ benefit\ available\ on\ demand|baiao\ ticket\ benefits\ available\ on\ demand|baiao\ ticket\ benefit\ when\ requested|baiao\ ticket\ benefits\ when\ requested|baiao\ ticket\ benefit\ if\ requested|baiao\ ticket\ benefits\ if\ requested|baiao\ ticket\ benefit\ as\ requested|baiao\ ticket\ benefits\ as\ requested|baiao\ ticket\ benefit\ on\ application|baiao\ ticket\ benefits\ on\ application|baiao\ ticket\ benefit\ upon\ application|baiao\ ticket\ benefits\ upon\ application|baiao\ ticket\ benefit\ by\ application|baiao\ ticket\ benefits\ by\ application|baiao\ ticket\ benefit\ when\ you\ apply|baiao\ ticket\ benefits\ when\ you\ apply|a\ baiao\ ticket\ benefit\ on\ request|the\ baiao\ ticket\ benefit\ on\ request|baiao\-ticket\-benefit\ on\ request|baiao\-ticket\-benefits\ on\ request|baiao\ ticket\ benefit\ tax\-free|baiao\ ticket\ benefits\ tax\-free|baiao\ ticket\ benefit\ tax\ free|baiao\ ticket\ benefits\ tax\ free|baiao\ ticket\ benefit\ pre\-tax|baiao\ ticket\ benefits\ pre\-tax|baiao\ ticket\ benefit\ post\-tax|baiao\ ticket\ benefits\ post\-tax|baiao\ ticket\ benefit\ after\ tax|baiao\ ticket\ benefits\ after\ tax|baiao\ ticket\ benefit\ before\ tax|baiao\ ticket\ benefits\ before\ tax|baiao\ ticket\ benefit\ tax\ exempt|baiao\ ticket\ benefits\ tax\ exempt|baiao\ ticket\ benefit\ tax\-exempt|baiao\ ticket\ benefits\ tax\-exempt|baiao\ ticket\ benefit\ grossed\ up|baiao\ ticket\ benefits\ grossed\ up|baiao\ ticket\ benefit\ net\ of\ tax|baiao\ ticket\ benefits\ net\ of\ tax|baiao\ ticket\ benefit\ tax\ advantaged|baiao\ ticket\ benefits\ tax\ advantaged|baiao\ ticket\ benefit\ tax\-advantaged|baiao\ ticket\ benefits\ tax\-advantaged|baiao\ ticket\ benefit\ with\ tax\ relief|baiao\ ticket\ benefits\ with\ tax\ relief|baiao\ ticket\ benefit\ including\ tax\ relief|baiao\ ticket\ benefits\ including\ tax\ relief|baiao\ ticket\ benefit\ tax\ deductible|baiao\ ticket\ benefits\ tax\ deductible|baiao\ ticket\ benefit\ tax\-deductible|baiao\ ticket\ benefits\ tax\-deductible|a\ baiao\ ticket\ benefit\ tax\-free|the\ baiao\ ticket\ benefit\ tax\-free|baiao\-ticket\-benefit\ tax\-free|baiao\-ticket\-benefits\ tax\-free|baiao\ ticket\ benefit\ paid\ in\ cash|baiao\ ticket\ benefits\ paid\ in\ cash|baiao\ ticket\ benefit\ paid\ by\ card|baiao\ ticket\ benefits\ paid\ by\ card|baiao\ ticket\ benefit\ paid\ via\ payroll|baiao\ ticket\ benefits\ paid\ via\ payroll|baiao\ ticket\ benefit\ in\ cash|baiao\ ticket\ benefits\ in\ cash|baiao\ ticket\ benefit\ by\ cheque|baiao\ ticket\ benefits\ by\ cheque|baiao\ ticket\ benefit\ by\ check|baiao\ ticket\ benefits\ by\ check|baiao\ ticket\ benefit\ via\ bank\ transfer|baiao\ ticket\ benefits\ via\ bank\ transfer|baiao\ ticket\ benefit\ by\ bank\ transfer|baiao\ ticket\ benefits\ by\ bank\ transfer|baiao\ ticket\ benefit\ direct\ deposit|baiao\ ticket\ benefits\ direct\ deposit|baiao\ ticket\ benefit\ in\ advance|baiao\ ticket\ benefits\ in\ advance|baiao\ ticket\ benefit\ in\ arrears|baiao\ ticket\ benefits\ in\ arrears|baiao\ ticket\ benefit\ upfront|baiao\ ticket\ benefits\ upfront|baiao\ ticket\ benefit\ on\ payday|baiao\ ticket\ benefits\ on\ payday|baiao\ ticket\ benefit\ paid\ monthly|baiao\ ticket\ benefits\ paid\ monthly|baiao\ ticket\ benefit\ paid\ weekly|baiao\ ticket\ benefits\ paid\ weekly|baiao\ ticket\ benefit\ paid\ annually|baiao\ ticket\ benefits\ paid\ annually|a\ baiao\ ticket\ benefit\ paid\ in\ cash|the\ baiao\ ticket\ benefit\ paid\ in\ cash|baiao\-ticket\-benefit\ paid\ in\ cash|baiao\-ticket\-benefits\ paid\ in\ cash|baiao\ ticket\ benefit\ subject\ to\ approval|baiao\ ticket\ benefits\ subject\ to\ approval|baiao\ ticket\ benefit\ upon\ approval|baiao\ ticket\ benefits\ upon\ approval|baiao\ ticket\ benefit\ after\ approval|baiao\ ticket\ benefits\ after\ approval|baiao\ ticket\ benefit\ with\ manager\ approval|baiao\ ticket\ benefits\ with\ manager\ approval|baiao\ ticket\ benefit\ subject\ to\ eligibility|baiao\ ticket\ benefits\ subject\ to\ eligibility|baiao\ ticket\ benefit\ if\ eligible|baiao\ ticket\ benefits\ if\ eligible|baiao\ ticket\ benefit\ when\ eligible|baiao\ ticket\ benefits\ when\ eligible|baiao\ ticket\ benefit\ for\ eligible\ employees|baiao\ ticket\ benefits\ for\ eligible\ employees|baiao\ ticket\ benefit\ for\ eligible\ staff|baiao\ ticket\ benefits\ for\ eligible\ staff|baiao\ ticket\ benefit\ while\ supplies\ last|baiao\ ticket\ benefits\ while\ supplies\ last|baiao\ ticket\ benefit\ limited\ availability|baiao\ ticket\ benefits\ limited\ availability|baiao\ ticket\ benefit\ first\ come\ first\ served|baiao\ ticket\ benefits\ first\ come\ first\ served|baiao\ ticket\ benefit\ subject\ to\ change|baiao\ ticket\ benefits\ subject\ to\ change|baiao\ ticket\ benefit\ may\ change|baiao\ ticket\ benefits\ may\ change|baiao\ ticket\ benefit\ at\ company\ discretion|baiao\ ticket\ benefits\ at\ company\ discretion|baiao\ ticket\ benefit\ with\ approval|baiao\ ticket\ benefits\ with\ approval|a\ baiao\ ticket\ benefit\ subject\ to\ approval|the\ baiao\ ticket\ benefit\ subject\ to\ approval|baiao\-ticket\-benefit\ subject\ to\ approval|baiao\-ticket\-benefits\ subject\ to\ approval|baiao\ ticket\ benefit\ via\ payroll|baiao\ ticket\ benefits\ via\ payroll|baiao\ ticket\ benefit\ through\ payroll|baiao\ ticket\ benefits\ through\ payroll|baiao\ ticket\ benefit\ enrollment|baiao\ ticket\ benefits\ enrollment|baiao\ ticket\ benefit\ enrolment|baiao\ ticket\ benefits\ enrolment|baiao\ ticket\ benefit\ for\ households|baiao\ ticket\ benefits\ for\ households|baiao\ ticket\ benefit\ \(hybrid\)|baiao\ ticket\ benefits\ \(hybrid\)|baiao\ ticket\ benefits\ \(remote\)|baiao\ ticket\ benefit\ \(onsite\)|baiao\ ticket\ benefits\ \(onsite\)|baiao\ ticket\ benefit\ payroll\ deduction|baiao\ ticket\ benefits\ payroll\ deduction|competitive\ baiao\ ticket\ benefit|competitive\ baiao\ ticket\ benefits|a\ competitive\ baiao\ ticket\ benefit|the\ competitive\ baiao\ ticket\ benefit|baiao\-ticket\-benefit\ via\ payroll|baiao\-ticket\-benefits\ via\ payroll|baiao\-ticket\-benefit\ enrollment|baiao\-ticket\-benefits\ enrollment|competitive\ baiao\-ticket\-benefit|competitive\ baiao\-ticket\-benefits|baiao\ ticket\ benefit\ via\ direct\ deposit|baiao\ ticket\ benefits\ via\ direct\ deposit|baiao\ ticket\ benefit\ through\ direct\ deposit|baiao\ ticket\ benefits\ through\ direct\ deposit|baiao\ ticket\ benefit\ upon\ enrollment|baiao\ ticket\ benefits\ upon\ enrollment|baiao\ ticket\ benefit\ on\ enrollment|baiao\ ticket\ benefits\ on\ enrollment|baiao\ ticket\ benefit\ \(full\-time\)|baiao\ ticket\ benefits\ \(full\-time\)|baiao\ ticket\ benefit\ \(part\-time\)|baiao\ ticket\ benefits\ \(part\-time\)|an\ excellent\ baiao\ ticket\ benefit|the\ excellent\ baiao\ ticket\ benefit|baiao\-ticket\-benefit\ via\ direct\ deposit|baiao\-ticket\-benefits\ via\ direct\ deposit|baiao\-ticket\-benefit\ upon\ enrollment|baiao\-ticket\-benefits\ upon\ enrollment|baiao\ ticket\ benefit\ for\ union\ members|baiao\ ticket\ benefits\ for\ union\ members|baiao\ ticket\ benefit\ for\ caregivers|baiao\ ticket\ benefits\ for\ caregivers|baiao\ ticket\ benefit\ for\ owners|baiao\ ticket\ benefits\ for\ owners|baiao\ ticket\ benefit\ for\ founders|baiao\ ticket\ benefits\ for\ founders|baiao\ ticket\ benefit\ for\ coordinators|baiao\ ticket\ benefits\ for\ coordinators|baiao\ ticket\ benefit\ for\ specialists|baiao\ ticket\ benefits\ for\ specialists|baiao\ ticket\ benefit\ for\ analysts|baiao\ ticket\ benefits\ for\ analysts|baiao\ ticket\ benefit\ for\ engineers|baiao\ ticket\ benefits\ for\ engineers|baiao\ ticket\ benefit\ for\ designers|baiao\ ticket\ benefits\ for\ designers|baiao\ ticket\ benefit\ for\ developers|baiao\ ticket\ benefits\ for\ developers|baiao\ ticket\ benefit\ for\ operators|baiao\ ticket\ benefits\ for\ operators|baiao\ ticket\ benefit\ for\ technicians|baiao\ ticket\ benefits\ for\ technicians|baiao\ ticket\ benefit\ for\ hourly\ workers|baiao\ ticket\ benefits\ for\ hourly\ workers|baiao\ ticket\ benefit\ for\ onsite\ workers|baiao\ ticket\ benefits\ for\ onsite\ workers|baiao\ ticket\ benefit\ is\ available|baiao\ ticket\ benefit\ is\ offered|baiao\ ticket\ benefits\ are\ available|baiao\ ticket\ benefits\ are\ offered|comes\ with\ baiao\ ticket\ benefit|comes\ with\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ 100\ dollars|baiao\ ticket\ benefits\ 100\ dollars|baiao\ ticket\ benefit\ \+\ more|baiao\ ticket\ benefits\ \+\ more|free\ baiao\ ticket\ benefit\ included|free\ baiao\ ticket\ benefits\ included|free\ baiao\ ticket\ benefit\ provided|free\ baiao\ ticket\ benefits\ provided|free\ baiao\ ticket\ benefit\ offered|free\ baiao\ ticket\ benefits\ offered|free\ baiao\ ticket\ benefit\ available|free\ baiao\ ticket\ benefits\ available|monthly\ baiao\ ticket\ benefit\ included|monthly\ baiao\ ticket\ benefits\ included|monthly\ baiao\ ticket\ benefit\ provided|monthly\ baiao\ ticket\ benefits\ provided|monthly\ baiao\ ticket\ benefit\ offered|monthly\ baiao\ ticket\ benefits\ offered|monthly\ baiao\ ticket\ benefit\ available|monthly\ baiao\ ticket\ benefits\ available|baiao\ ticket\ benefit;\ available|baiao\ ticket\ benefits;\ available|baiao\ ticket\ benefit;\ offered|baiao\ ticket\ benefits;\ offered|\$38\ baiao\ ticket\ benefit|\$38\ baiao\ ticket\ benefits|\$48\ baiao\ ticket\ benefit|\$48\ baiao\ ticket\ benefits|\$65\ baiao\ ticket\ benefit|\$65\ baiao\ ticket\ benefits|\$85\ baiao\ ticket\ benefit|\$85\ baiao\ ticket\ benefits|\$115\ baiao\ ticket\ benefit|\$115\ baiao\ ticket\ benefits|\$165\ baiao\ ticket\ benefit|\$165\ baiao\ ticket\ benefits|baiao\ ticket\ benefit\ vouchers\ provided|baiao\ ticket\ benefit\ credits\ provided|baiao\ ticket\ benefit\ tickets\ provided|baiao\ ticket\ benefit\ passes\ provided|baiao\ ticket\ benefit\ allowances\ provided|baiao\ ticket\ benefit\ of\ up\ to\ \$475|baiao\ ticket\ benefit\ worth\ \$475|baiao\ ticket\ benefit\ every\ saturday|baiao\ ticket\ benefit\ every\ sunday|baiao\ ticket\ benefit\ worth\ 70\ dollars|baiao\ ticket\ benefit\ worth\ 100\ dollars|baiao\ ticket\ benefit\ on\ top\ of\ pay|baiao\ ticket\ benefit\ after\ seven\ months|baiao\ ticket\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
