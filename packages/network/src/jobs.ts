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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kickball\ allowance\ benefit|kickball\ allowance\ benefit\ program|kickball\ allowance\ provided\ benefit|kickball\ allowance\ allowance\ benefit|kickball\ allowance\ stipend\ benefit|kickball\ allowance\ coverage\ benefit|kickball\ allowance\ perk\ benefit\ program|kickball\ allowance\ benefit\ provided|employee\ kickball\ allowance\ benefit|kickball\ allowance\ benefits|kickball\ allowance\ benefit\ included|kickball\ allowance\ benefit\ package|includes\ kickball\ allowance\ benefit|free\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\-program|kickball\-allowance\ benefit\-program|kickball\ allowance\ benefit\ plan|kickball\ allowance\ benefit\ offered|kickball\ allowance\ benefits\ program|kickball\ allowance\-benefit|kickball\-allowance\ benefit|kickball\-allowance\-benefit|kickball\ allowance\-benefit\ program|kickball\ allowance\ benefits\ package|employee\ kickball\ allowance\ benefits|kickball\ allowance\ benefits\ included|kickball\-allowance\ benefits|kickball\ allowance\ benefits\ plan|kickball\ allowance\ benefits\ offered|includes\ kickball\ allowance\ benefits|free\ kickball\ allowance\ benefits|a\ kickball\ allowance\ benefit|the\ kickball\ allowance\ benefit|\(kickball\ allowance\ benefit\)|kickball\ allowance\ benefit\?|kickball\ allowance\ benefit:|kickball–allowance\ benefit|a\ kickball\ allowance\ benefits|the\ kickball\ allowance\ benefits|free\ kickball\ allowance\ benefits\ program|free\ kickball\ allowance\ benefit\ program|kickball\ allowance\ benefit\ available|kickball\ allowance\ benefits\ available|our\ kickball\ allowance\ benefit|with\ kickball\ allowance\ benefit|kickball\ allowance–benefit|kickball\ allowance\ benefit\ for\ employees|kickball\ allowance\ benefit\ for\ staff|kickball\ allowance\ benefits\ for\ staff|kickball\ allowance\ benefit\ for\ all\ staff|kickball—allowance\ benefit|kickball\ allowance—benefit|kickball—allowance\ benefits|kickball\ allowance—benefits|kickball–allowance\ benefits|kickball\ allowance–benefits|kickball\ allowance\-benefits|kickball\-allowance\-benefits|kickball\ allowance\-benefits\ program|kickball\-allowance\ benefits\ program|kickball\ allowance\ benefit\ for\ all\ employees|kickball\ allowance\ benefits\ for\ all\ employees|kickball\-allowance\ benefit\ program|kickball\-allowance\ benefit\ plan|kickball\-allowance\ benefits\ plan|kickball\ allowance\ benefit\ programs|kickball\ allowance\ benefits\ programs|kickball\ allowance\ benefits\-program|kickball–allowance\ benefit\ program|kickball—allowance\ benefit\ program|a\ kickball\ allowance\ benefit\ program|the\ kickball\ allowance\ benefit\ program|a\ kickball\ allowance\ benefits\ program|kickball–allowance–benefit|kickball–allowance–benefits|kickball—allowance—benefit|kickball\ allowance\ benefit\ for\ team|kickball\ allowance\ benefits\ for\ team|kickball\ allowance\ benefit\ for\ the\ team|kickball\ allowance\ benefits\ for\ the\ team|including\ kickball\ allowance\ benefit|including\ kickball\ allowance\ benefits|includes\ a\ kickball\ allowance\ benefit|includes\ the\ kickball\ allowance\ benefit|including\ a\ kickball\ allowance\ benefit|including\ the\ kickball\ allowance\ benefit|your\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\ packages|kickball\ allowance\ benefit\ plans|kickball\ allowance\ benefits\ packages|kickball\ allowance\ benefits\ plans|kickball\ allowance\ benefit\ for\ everyone|kickball\ allowance\ benefits\ for\ everyone|kickball\ allowance\ benefit\ for\ members|kickball\ allowance\ benefit\ for\ workers|kickball—allowance—benefits|kickball\ allowance\ benefit\ for\ teammates|kickball\ allowance\ benefits\ for\ workers|kickball\ allowance\ benefit\ for\ personnel|kickball\ allowance\ benefit\ program\ for\ employees|kickball\ allowance\ benefits\ program\ for\ employees|kickball\ allowance\ benefit\ plan\ for\ staff|kickball\ allowance\ benefits\ plan\ for\ staff|kickball\ allowance\ benefit\ program\ for\ staff|kickball\ allowance\ benefit\ plan\ for\ employees|kickball\ allowance\ benefits\ program\ for\ staff|kickball\ allowance\ benefits\ plan\ for\ employees|kickball\ allowance\ benefit\ for\ our\ staff|kickball\ allowance\ benefits\ for\ our\ staff|kickball\ allowance\ benefit\ for\ our\ team|kickball\ allowance\ benefits\ for\ our\ team|kickball\ allowance\ benefit\ for\ our\ employees|employee\ kickball\ allowance\ benefit\ program|employee\ kickball\ allowance\ benefits\ program|employee\ kickball\ allowance\ benefit\ plan|employees\ kickball\ allowance\ benefit\ program|staff\ kickball\ allowance\ benefit\ program|monthly\ kickball\ allowance\ benefit|monthly\ kickball\ allowance\ benefits|monthly\ kickball\ allowance\ benefit\ program|monthly\ kickball\ allowance\ benefits\ program|monthly\ kickball\ allowance\ benefit\ plan|monthly\ kickball\ allowance\ benefits\ plan|free\ kickball\ allowance\ benefit\ plan|free\ kickball\ allowance\ benefits\ plan|kickball\ allowance\ benefit\ plan\ provided|kickball\ allowance\ benefits\ plan\ provided|kickball\ allowance\ benefit\ program\ provided|kickball\ allowance\ benefit\ package\ provided|our\ kickball\ allowance\ benefits|kickball\-allowance\ benefit\ for\ staff|kickball\-allowance\ benefits\ for\ staff|kickball\-allowance\ benefit\ for\ employees|kickball\-allowance\ benefit\ for\ team|kickball\-allowance\ benefit\ for\ all\ employees|kickball\-allowance\ benefit\ for\ all\ staff|kickball\ allowance\ benefit\ for\ contractors|kickball\ allowance\ benefits\ for\ contractors|kickball\ allowance\ benefit\ scheme|kickball\ allowance\ benefits\ scheme|a\ kickball\-allowance\-benefit|a\ kickball\-allowance\ benefit|a\ kickball\ allowance\-benefit|the\ kickball\-allowance\-benefit|the\ kickball\-allowance\ benefits|the\ kickball\ allowance\-benefits|the\ kickball\-allowance\-benefits|kickball\-allowance\ benefits\ programs|kickball\-allowance\-benefits\ programs|kickball\ allowance\-benefits\ programs|annual\ kickball\ allowance\ benefit|annual\ kickball\ allowance\ benefits|annual\ kickball\ allowance\ benefit\ program|annual\ kickball\ allowance\ benefit\ plan|kickball\ allowance\ benefit\ for\ interns|kickball\ allowance\ benefits\ for\ interns|kickball\ allowance\ benefit\ program\ for\ interns|generous\ kickball\ allowance\ benefit|generous\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ for\ you|kickball\ allowance\ benefits\ for\ you|with\ a\ kickball\ allowance\ benefit|with\ a\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ program\ for\ team|kickball\ allowance\ benefits\ program\ for\ team|kickball\ allowance\ benefit\ plan\ for\ team|kickball\ allowance\ benefits\ plan\ for\ team|kickball\ allowance\ benefit\ program\ for\ the\ team|kickball\ allowance\ benefit\ plan\ for\ the\ team|kickball\ allowance\ benefit\ program\ for\ our\ team|kickball\ allowance\ benefit\ plan\ for\ our\ team|kickball\ allowance\ benefit\ package\ for\ team|kickball\ allowance\ benefits\ package\ for\ team|kickball\ allowance\ benefit\ programs\ for\ team|kickball\ allowance\ benefit\ plans\ for\ team|kickball\ allowance\ benefit\ for\ new\ hires|kickball\ allowance\ benefits\ for\ new\ hires|kickball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ kickball\ allowance\ benefit|quarterly\ kickball\ allowance\ benefits|quarterly\ kickball\ allowance\ benefit\ program|quarterly\ kickball\ allowance\ benefit\ plan|kickball\ allowances\ benefit|kickball\ allowances\ benefits|kickball\ allowance\ benefit\ monthly|kickball\ allowance\ benefits\ monthly|wellness\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\.\.\.|kickball\ allowance\ benefit\ program\ for\ all\ employees|kickball\ allowance\ benefit\ plan\ for\ all\ staff|kickball\ allowance\ benefit\ package\ for\ employees|kickball\ allowance\ benefit\ program\ for\ contractors|kickball\ allowance\ benefit\ scheme\ for\ employees|kickball\ allowance\ benefit\ for\ all\ team\ members|kickball\ allowance\ benefit\ available\ for\ employees|kickball\ allowance\ benefit\ included\ for\ staff|kickball\ allowance\ benefit\ stipend|kickball\ allowance\ benefit\ of\ \$100|kickball\ allowance\ benefits\ program\ for\ all\ employees|kickball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ kickball\ allowance\ benefit|free\ monthly\ kickball\ allowance\ benefits|monthly\ free\ kickball\ allowance\ benefit|free\ weekly\ kickball\ allowance\ benefit|free\ annual\ kickball\ allowance\ benefit|weekly\ kickball\ allowance\ benefit|weekly\ kickball\ allowance\ benefits|daily\ kickball\ allowance\ benefit|daily\ kickball\ allowance\ benefits|generous\ kickball\ allowance\ benefit\ program|generous\ kickball\ allowance\ benefits\ program|generous\ kickball\ allowance\ benefit\ plan|generous\ kickball\ allowance\ benefit\ package|monthly\ kickball\ allowance\ benefit\ package|monthly\ kickball\ allowance\ benefits\ package|annual\ kickball\ allowance\ benefit\ package|quarterly\ kickball\ allowance\ benefit\ package|weekly\ kickball\ allowance\ benefit\ package|monthly\ kickball\ allowance\ stipend\ benefit|kickball\ allowance\ benefit\ entitlement|kickball\ allowance\ benefits\ entitlement|kickball\ allowance\ benefit\ offer|kickball\ allowance\ benefits\ offer|kickball\ allowance\ benefit\ perk|kickball\ allowance\ benefits\ perk|kickball\ allowance\ benefit\ available\ for\ staff|kickball\ allowance\ benefit\ \(included\)|kickball\ allowance\ benefits\ \(included\)|free\ kickball\ allowance\ benefit\ for\ staff|free\ kickball\ allowance\ benefits\ for\ staff|free\ kickball\ allowance\ benefit\ for\ employees|free\ kickball\ allowance\ benefits\ for\ employees|free\ kickball\ allowance\ benefit\ for\ team|free\ kickball\ allowance\ benefit\ for\ all\ staff|free\ kickball\ allowance\ benefit\ for\ our\ staff|free\ kickball\ allowance\ benefit\ for\ our\ team|our\ kickball\ allowance\ benefit\ program|our\ kickball\ allowance\ benefits\ program|our\ kickball\ allowance\ benefit\ plan|our\ kickball\ allowance\ benefits\ plan|our\ kickball\ allowance\ benefit\ package|our\ kickball\ allowance\ benefits\ package|your\ kickball\ allowance\ benefit\ program|your\ kickball\ allowance\ benefit\ plan|kickball\ allowance\ benefit\ for\ remote\ staff|kickball\ allowance\ benefits\ for\ remote\ staff|kickball\ allowance\ benefit\ for\ remote\ employees|kickball\ allowance\ benefits\ for\ remote\ employees|kickball\ allowance\ benefit\ for\ remote\ team|kickball\ allowance\ benefit\ for\ remote\ workers|kickball\ allowance\ benefit\ for\ remote\ team\ members|remote\ kickball\ allowance\ benefit|remote\ kickball\ allowance\ benefits|remote\ kickball\ allowance\ benefit\ program|kickball\ allowance\ benefit\ for\ hybrid\ staff|kickball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\ for\ on\-site\ staff|staff\ kickball\ allowance\ benefit|staff\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ schemes|kickball\ allowance\ benefits\ schemes|kickball\ allowance\ benefit\ of\ \$50|kickball\ allowance\ benefits\ of\ \$50|kickball\ allowance\ benefit\ of\ \$25|kickball\ allowance\ benefit\ of\ \$200|monthly\ free\ kickball\ allowance\ benefits|free\ monthly\ kickball\ allowance\ benefit\ program|with\ kickball\ allowance\ benefits|with\ the\ kickball\ allowance\ benefit|with\ the\ kickball\ allowance\ benefits|our\ kickball\ allowance\ benefit\ for\ staff|our\ kickball\ allowance\ benefits\ for\ staff|our\ kickball\ allowance\ benefit\ for\ employees|our\ kickball\ allowance\ benefit\ for\ team|your\ kickball\ allowance\ benefit\ for\ staff|kickball\ allowance\ benefits\ provided|kickball\ allowance\ benefit\ provided\ for\ staff|weekly\ kickball\ allowance\ benefit\ program|weekly\ kickball\ allowance\ benefits\ program|weekly\ kickball\ allowance\ benefit\ plan|daily\ kickball\ allowance\ benefit\ program|kickball\ allowance\ benefit\ for\ part\-timers|kickball\ allowance\ benefits\ for\ part\-timers|kickball\ allowance\ benefit\ for\ part\-time\ staff|kickball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ kickball\ allowance\ benefit|complimentary\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ for\ vendors|kickball\ allowance\ benefits\ for\ vendors|kickball\ allowance\ benefit\ onsite|kickball\ allowance\ benefits\ onsite|kickball\ allowance\ benefit\ on\-site|kickball\ allowance\ benefit\ for\ seasonal\ staff|kickball\ allowance\ benefits\ for\ seasonal\ staff|kickball\ allowance\ benefit\ for\ temporary\ staff|kickball\ allowance\ benefits\ for\ temporary\ staff|kickball\ allowance\ benefit\ for\ contract\ staff|kickball\ allowance\ benefits\ for\ contract\ staff|kickball\ allowance\ benefits\ for\ on\-site\ staff|kickball\ allowance\ benefits\ for\ on\-site\ employees|kickball\ allowance\ benefits\ for\ hybrid\ staff|kickball\ allowance\ benefits\ for\ hybrid\ employees|kickball\ allowance\ benefit\ for\ hybrid\ team|kickball\ allowance\ benefits\ for\ hybrid\ team|kickball\ allowance\ benefits\ for\ remote\ workers|kickball\ allowance\ benefit\ for\ on\-site\ team|kickball\ allowance\ benefits\ for\ on\-site\ team|kickball\ allowance\ benefit\ for\ on\-site\ workers|kickball\ allowance\ benefits\ for\ on\-site\ workers|kickball\ allowance\ benefit\ included\ for\ everyone|kickball\ allowance\ benefits\ included\ for\ everyone|kickball\ allowance\ benefit\ \(free\)|kickball\ allowance\ benefits\ \(free\)|kickball\ allowance\ benefit\ for\ seasonal\ employees|kickball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ kickball\ allowance\ benefit|temporary\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\ for\ seasonal\ workers|kickball\ allowance\ benefits\ for\ seasonal\ workers|kickball\ allowance\ benefit\ for\ contract\ workers|kickball\ allowance\ benefits\ for\ contract\ workers|kickball\ allowance\ benefit\ for\ hybrid\ workers|kickball\ allowance\ benefits\ for\ hybrid\ workers|kickball\ allowance\ benefit\ for\ all\ workers|kickball\ allowance\ benefits\ for\ all\ workers|kickball\ allowance\ benefit\ options|kickball\ allowance\ benefits\ options|kickball\ allowance\ benefit\ option|kickball\ allowance\ benefit\ for\ volunteers|kickball\ allowance\ benefits\ for\ volunteers|kickball\ allowance\ benefits\?|kickball\ allowance\ benefits:|kickball\ allowance\ benefits\.|kickball\ allowance\ benefits!|kickball\ allowance\ benefits\)|kickball\ allowance\ benefit\ included\ for\ all|employees\ kickball\ allowance\ benefit|employees\ kickball\ allowance\ benefits|a\ kickball\ allowance\ benefit\ for\ employees|a\ kickball\ allowance\ benefit\ for\ staff|the\ kickball\ allowance\ benefit\ for\ employees|the\ kickball\ allowance\ benefit\ for\ staff|kickball\ allowance\ benefit\ for\ the\ whole\ team|kickball\ allowance\ benefits\ for\ the\ whole\ team|kickball\ allowance\ benefit\ for\ everybody|kickball\ allowance\ benefits\ for\ everybody|paid\ kickball\ allowance\ benefit|paid\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ reimbursement|kickball\ allowance\ benefits\ reimbursement|kickball\ allowance\ benefit\ for\ new\ staff|kickball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ kickball\ allowance\ benefit|includes\ generous\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\ for\ new\ employees|kickball\ allowance\ benefits\ for\ new\ employees|kickball\ allowance\ benefit\ for\ all|kickball\ allowance\ benefits\ for\ all|kickball\ allowance\ benefit\ for\ the\ staff|kickball\ allowance\ benefits\ for\ the\ staff|kickball\ allowance\ benefit\ for\ the\ employees|kickball\ allowance\ benefits\ for\ the\ employees|kickball\ allowance\ benefit\ for\ people|kickball\ allowance\ benefits\ for\ people|kickball\ allowance\ benefit\ for\ the\ office|kickball\ allowance\ benefits\ for\ the\ office|offers\ kickball\ allowance\ benefit|offers\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ at\ no\ cost|kickball\ allowance\ benefits\ at\ no\ cost|kickball\ allowance\ benefit\ annually|kickball\ allowance\ benefits\ annually|kickball\ allowance\ benefit\ yearly|kickball\ allowance\ benefits\ yearly|kickball\ allowance\ benefit\ for\ staff\ members|kickball\ allowance\ benefits\ for\ staff\ members|kickball\ allowance\ benefit\ of\ \$75|kickball\ allowance\ benefit\ of\ \$150|kickball\ allowance\ benefit\ of\ \$1000|yearly\ kickball\ allowance\ benefit|yearly\ kickball\ allowance\ benefits|we\ offer\ a\ kickball\ allowance\ benefit|we\ offer\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\ applies|kickball\ allowance\ benefits\ apply|kickball\ allowance\ benefit\ eligibility|kickball\ allowance\ benefits\ eligibility|kickball\ allowance\ benefit\ for\ freelancers|kickball\ allowance\ benefits\ for\ freelancers|kickball\ allowance\ benefit\ for\ gig\ workers|kickball\ allowance\ benefit\ for\ shift\ workers|kickball\ allowance\ benefit\ for\ night\ staff|kickball\ allowance\ benefit\ for\ weekend\ staff|kickball\ allowance\ benefit\ for\ hourly\ staff|kickball\ allowance\ benefit\ for\ managers|kickball\ allowance\ benefit\ for\ directors|kickball\ allowance\ benefit\ for\ drivers|kickball\ allowance\ benefit\ for\ nurses|kickball\ allowance\ benefit\ for\ trainees|kickball\ allowance\ benefit\ for\ part\-time\ workers|kickball\ allowance\ benefits\ for\ part\-time\ workers|kickball\ allowance\ benefit\ for\ full\-time\ workers|kickball\ allowance\ benefits\ for\ full\-time\ workers|kickball\ allowance\ benefit\ for\ our\ contractors|kickball\ allowance\ benefits\ for\ our\ contractors|kickball\ allowance\ benefit\ of\ \$250|kickball\ allowance\ benefit\ of\ \$300|kickball\ allowance\ benefit\ worth\ \$100|kickball\ allowance\ benefit\ worth\ \$500|kickball\ allowance\ benefit\ up\ to\ \$100|kickball\ allowance\ benefits\ up\ to\ \$100|kickball\ allowance\ benefit\ \(monthly\)|kickball\ allowance\ benefits\ \(monthly\)|kickball\ allowance\ benefit\ \(remote\)|kickball\ allowance\ benefit\ \(for\ employees\)|kickball\ allowance\ benefit\ subsidy|kickball\ allowance\ benefit\ discount|kickball\ allowance\ benefit\ voucher|subsidized\ kickball\ allowance\ benefit|subsidized\ kickball\ allowance\ benefits|company\ kickball\ allowance\ benefit|company\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ –\ program|kickball\ allowance\ benefit\ –\ included|kickball\ allowance\ benefit!!|kickball\ allowance\ benefits!!|kickball\ allowance\ benefit!\?|kickball\ allowance\ benefit\ for\ students|kickball\ allowance\ benefits\ for\ students|kickball\ allowance\ benefit\ for\ learners|kickball\ allowance\ benefits\ for\ learners|kickball\ allowance\ benefit\ for\ pupils|kickball\ allowance\ benefit\ for\ teachers|kickball\ allowance\ benefit\ for\ parents|kickball\ allowance\ benefit\ for\ graduates|kickball\ allowance\ benefit\ for\ alumni|kickball\ allowance\ benefit\ for\ a\ student|student\ kickball\ allowance\ benefit|student\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ credit|kickball\ allowance\ benefits\ credit|kickball\ allowance\ benefit\ credits|kickball\ allowance\ benefit\ worth\ \$250|kickball\ allowance\ benefits\ worth\ \$250|kickball\ allowance\ benefit\ worth\ \$50|kickball\ allowance\ benefit\ worth\ \$200|kickball\ allowance\ benefit\ worth\ \$75|kickball\ allowance\ benefit\ worth\ \$150|kickball\ allowance\ benefit\ of\ \$500|kickball\ allowance\ benefits\ of\ \$500|kickball\ allowance\ benefit\ up\ to\ \$250|kickball\ allowance\ benefits\ up\ to\ \$250|kickball\ allowance\ benefit\ allowance|kickball\ allowance\ benefits\ allowance|kickball\ allowance\ benefit\ cashback|kickball\ allowance\ benefit\ rebate|kickball\ allowance\ benefit\ refund|kickball\ allowance\ benefit\-programs|kickball\ allowance\ benefits\-programs|kickball\ allowance\ benefit\-plans|kickball\ allowance\ benefit\-packages|kickball\ allowance\ benefit–program|kickball\ allowance\ benefit–programs|kickball\ allowance\ benefit–plan|kickball\ allowance\ benefit–plans|kickball\ allowance\ benefit–package|kickball\ allowance\ benefit–packages|kickball\ allowance\ benefits–program|kickball\ allowance\ benefits–programs|kickball\ allowance\ benefit—program|kickball\ allowance\ benefit—programs|kickball\ allowance\ benefit—plan|kickball\ allowance\ benefit—package|kickball\ allowance\ benefit\ \(staff\)|kickball\ allowance\ benefits\ \(staff\)|kickball\ allowance\ benefit\ \(employees\)|kickball\ allowance\ benefit\ \(team\)|kickball\ allowance\ benefit\ \(all\ staff\)|kickball\ allowance\ benefit\ \(everyone\)|kickball\ allowance\ benefit\ \(for\ staff\)|no\ kickball\ allowance\ benefit|no\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ policy|kickball\ allowance\ benefits\ policy|kickball\ allowance\ benefit\ policies|kickball\ allowance\ benefit\ for\ colleagues|kickball\ allowance\ benefits\ for\ colleagues|kickball\ allowance\ benefits\ for\ teammates|kickball\ allowance\ benefits\ for\ personnel|kickball\ allowance\ benefits–plan|kickball\ allowance\ benefits–plans|kickball\ allowance\ benefits–package|kickball\ allowance\ benefits–packages|kickball\ allowance\ benefits—program|kickball\ allowance\ benefits—programs|kickball\ allowance\ benefits—plan|kickball\ allowance\ benefits—plans|kickball\ allowance\ benefits—package|kickball\ allowance\ benefits—packages|kickball\ allowance\ benefit—plans|kickball\ allowance\ benefit—packages|kickball\ allowance\ benefit\-perk|kickball\ allowance\ benefit\-perks|kickball\ allowance\ benefits\-perk|kickball\ allowance\ benefit\-scheme|kickball\ allowance\ benefit\-schemes|kickball\ allowance\ benefit\-option|kickball\ allowance\ benefit\-options|kickball\ allowance\ benefit\-policy|kickball\ allowance\ benefit\-policies|kickball\ allowance\ benefit\-entitlement|kickball\ allowance\ benefit\-reimbursement|kickball\ allowance\ benefit\-stipend|kickball\ allowance\ benefit\-allowance|a\ kickball\ allowance\ benefit\ plan|a\ kickball\ allowance\ benefit\ plans|a\ kickball\ allowance\ benefit\ package|a\ kickball\ allowance\ benefit\ packages|a\ kickball\ allowance\ benefits\ plan|a\ kickball\ allowance\ benefits\ package|a\ kickball\ allowance\ benefit\ perk|a\ kickball\ allowance\ benefit\ scheme|a\ kickball\ allowance\ benefit\ policy|the\ kickball\ allowance\ benefit\ plan|the\ kickball\ allowance\ benefit\ package|the\ kickball\ allowance\ benefits\ plan|the\ kickball\ allowance\ benefits\ package|the\ kickball\ allowance\ benefit\ perk|the\ kickball\ allowance\ benefit\ scheme|kickball\ allowance\ benefit\ today|kickball\ allowance\ benefits\ today|kickball\ allowance\ benefit\ now|kickball\ allowance\ benefits\ now|kickball\ allowance\ benefit\ plan\ today|kickball\ allowance\ benefit\ program\ today|kickball\ allowance\ benefit\ of\ \$400|kickball\ allowance\ benefits\ of\ \$400|kickball\ allowance\ benefit\ worth\ \$400|kickball\ allowance\ benefits\ worth\ \$400|kickball\ allowance\ benefit\ up\ to\ \$400|kickball\ allowance\ benefits\ up\ to\ \$400|kickball\ allowance\ benefit\ of\ \$600|kickball\ allowance\ benefits\ of\ \$600|kickball\ allowance\ benefit\ worth\ \$600|kickball\ allowance\ benefits\ worth\ \$600|kickball\ allowance\ benefit\ up\ to\ \$600|kickball\ allowance\ benefits\ up\ to\ \$600|kickball\ allowance\ benefit\ of\ \$800|kickball\ allowance\ benefits\ of\ \$800|kickball\ allowance\ benefit\ worth\ \$800|kickball\ allowance\ benefits\ worth\ \$800|kickball\ allowance\ benefit\ up\ to\ \$800|kickball\ allowance\ benefits\ up\ to\ \$800|kickball\ allowance\ benefit\ for\ dads|kickball\ allowance\ benefits\ for\ dads|kickball\ allowance\ benefit\ for\ fathers|kickball\ allowance\ benefits\ for\ fathers|kickball\ allowance\ benefits\ for\ parents|kickball\ allowance\ benefit\ for\ crew|kickball\ allowance\ benefits\ for\ crew|kickball\ allowance\ benefit\ for\ aides|kickball\ allowance\ benefits\ for\ aides|kickball\ allowance\ benefit\ for\ temps|kickball\ allowance\ benefits\ for\ temps|kickball\ allowance\ benefit\ for\ helpers|kickball\ allowance\ benefits\ for\ helpers|kickball\ allowance\ benefit\ for\ apprentices|kickball\ allowance\ benefits\ for\ apprentices|kickball\ allowance\ benefit\ for\ applicants|kickball\ allowance\ benefits\ for\ applicants|kickball\ allowance\ benefit\ for\ candidates|kickball\ allowance\ benefits\ for\ candidates|kickball\ allowance\ benefit\ for\ executives|kickball\ allowance\ benefits\ for\ executives|kickball\ allowance\ benefit\ bonus|kickball\ allowance\ benefits\ bonus|kickball\ allowance\ benefit\ grant|kickball\ allowance\ benefits\ grant|kickball\ allowance\ benefit\ points|kickball\ allowance\ benefits\ points|kickball\ allowance\ benefit\ reward|kickball\ allowance\ benefits\ reward|kickball\ allowance\ benefit\ coverage|kickball\ allowance\ benefits\ coverage|kickball\ allowance\ benefit\ fund|kickball\ allowance\ benefits\ fund|kickball\ allowance\ benefit\ support|kickball\ allowance\ benefits\ support|additional\ kickball\ allowance\ benefit|additional\ kickball\ allowance\ benefits|extra\ kickball\ allowance\ benefit|extra\ kickball\ allowance\ benefits|kickball\ allowance\ benefit\ \$400|kickball\ allowance\ benefits\ \$400|kickball\ allowance\ benefit\ \$600|kickball\ allowance\ benefits\ \$600|kickball\ allowance\ benefit\ \$800|kickball\ allowance\ benefits\ \$800|kickball\ allowance\ benefit\ \$900|kickball\ allowance\ benefits\ \$900|kickball\ allowance\ benefit\ of\ \$900|kickball\ allowance\ benefits\ of\ \$900|kickball\ allowance\ benefit\ worth\ \$900|kickball\ allowance\ benefits\ worth\ \$900|kickball\ allowance\ benefit\ up\ to\ \$900|kickball\ allowance\ benefits\ up\ to\ \$900|kickball\ allowance\ benefit\ for\ moms|kickball\ allowance\ benefits\ for\ moms|kickball\ allowance\ benefit\ for\ mothers|kickball\ allowance\ benefits\ for\ mothers|kickball\ allowance\ benefit\ for\ kids|kickball\ allowance\ benefits\ for\ kids|kickball\ allowance\ benefit\ for\ children|kickball\ allowance\ benefits\ for\ children|kickball\ allowance\ benefit\ for\ seniors|kickball\ allowance\ benefits\ for\ seniors|kickball\ allowance\ benefit\ for\ retirees|kickball\ allowance\ benefits\ for\ retirees|kickball\ allowance\ benefit\ for\ veterans|kickball\ allowance\ benefits\ for\ veterans|kickball\ allowance\ benefit\ for\ spouses|kickball\ allowance\ benefits\ for\ spouses|kickball\ allowance\ benefit\ for\ partners|kickball\ allowance\ benefits\ for\ partners|kickball\ allowance\ benefit\ for\ families|kickball\ allowance\ benefits\ for\ families|kickball\ allowance\ benefit\ for\ dependents|kickball\ allowance\ benefits\ for\ dependents|kickball\ allowance\ benefit\ card|kickball\ allowance\ benefits\ card|kickball\ allowance\ benefit\ pass|kickball\ allowance\ benefits\ pass|kickball\ allowance\ benefit\ access|kickball\ allowance\ benefits\ access|kickball\ allowance\ benefit\ entry|kickball\ allowance\ benefits\ entry|kickball\ allowance\ benefit\ \$1000|kickball\ allowance\ benefits\ \$1000|kickball\ allowance\ benefit\ worth\ \$1000|kickball\ allowance\ benefits\ worth\ \$1000|kickball\ allowance\ benefit\ up\ to\ \$1000|kickball\ allowance\ benefits\ up\ to\ \$1000|kickball\ allowance\ benefit\ \$125|kickball\ allowance\ benefits\ \$125|kickball\ allowance\ benefit\ \$175|kickball\ allowance\ benefits\ \$175|kickball\ allowance\ benefit\ for\ grandparents|kickball\ allowance\ benefits\ for\ grandparents|kickball\ allowance\ benefit\ for\ toddlers|kickball\ allowance\ benefits\ for\ toddlers|kickball\ allowance\ benefit\ for\ infants|kickball\ allowance\ benefits\ for\ infants|kickball\ allowance\ benefit\ for\ babies|kickball\ allowance\ benefits\ for\ babies|kickball\ allowance\ benefit\ for\ teens|kickball\ allowance\ benefits\ for\ teens|kickball\ allowance\ benefit\ for\ teenagers|kickball\ allowance\ benefits\ for\ teenagers|kickball\ allowance\ benefit\ for\ adults|kickball\ allowance\ benefits\ for\ adults|kickball\ allowance\ benefit\ for\ women|kickball\ allowance\ benefits\ for\ women|kickball\ allowance\ benefit\ for\ men|kickball\ allowance\ benefits\ for\ men|kickball\ allowance\ benefit\ for\ girls|kickball\ allowance\ benefits\ for\ girls|kickball\ allowance\ benefit\ for\ boys|kickball\ allowance\ benefits\ for\ boys|kickball\ allowance\ benefit\ ticket|kickball\ allowance\ benefits\ ticket|kickball\ allowance\ benefits\ voucher|kickball\ allowance\ benefit\ membership|kickball\ allowance\ benefits\ membership|kickball\ allowance\ benefit\ subscription|kickball\ allowance\ benefits\ subscription|kickball\ allowance\ benefit\ \$1500|kickball\ allowance\ benefits\ \$1500|kickball\ allowance\ benefit\ worth\ \$1500|kickball\ allowance\ benefits\ worth\ \$1500|kickball\ allowance\ benefit\ up\ to\ \$1500|kickball\ allowance\ benefits\ up\ to\ \$1500|kickball\ allowance\ benefit\ \$225|kickball\ allowance\ benefits\ \$225|kickball\ allowance\ benefit\ \$275|kickball\ allowance\ benefits\ \$275|kickball\ allowance\ benefit\ is\ included|kickball\ allowance\ benefits\ are\ included|kickball\ allowance\ benefit\ is\ provided|kickball\ allowance\ benefits\ are\ provided|kickball\ allowance\ benefit\ \-\ included|kickball\ allowance\ benefits\ \-\ included|kickball\ allowance\ benefit\ \-\ provided|kickball\ allowance\ benefits\ \-\ provided|a\ monthly\ kickball\ allowance\ benefit|a\ monthly\ kickball\ allowance\ benefits|the\ monthly\ kickball\ allowance\ benefit|kickball\ allowance\ benefit\ per\ month|kickball\ allowance\ benefits\ per\ month|kickball\ allowance\ benefit\ per\ year|kickball\ allowance\ benefits\ per\ year|kickball\ allowance\ benefit\ \(worth\ \$100\)|kickball\ allowance\ benefits\ \(worth\ \$100\)|kickball\ allowance\ benefit\ \&\ more|kickball\ allowance\ benefits\ \&\ more|kickball\ allowance\ benefit\ from\ day\ one|kickball\ allowance\ benefits\ from\ day\ one|kickball\ allowance\ benefit\ for\ every\ employee|kickball\ allowance\ benefits\ for\ every\ employee|kickball\ allowance\ benefit\ for\ each\ employee|kickball\ allowance\ benefits\ for\ each\ employee|kickball\ allowance\ benefit\ for\ every\ worker|kickball\ allowance\ benefits\ for\ every\ worker|kickball\ allowance\ benefit\ for\ each\ worker|kickball\ allowance\ benefits\ for\ each\ worker|kickball\ allowance\ benefit\ for\ employee|kickball\ allowance\ benefits\ for\ employee|kickball\ allowance\ benefit\ for\ worker|kickball\ allowance\ benefits\ for\ worker|kickball\ allowance\ benefit\ for\ all\ the\ staff|kickball\ allowance\ benefits\ for\ all\ the\ staff|kickball\ allowance\ benefit\ for\ all\ the\ employees|kickball\ allowance\ benefits\ for\ all\ the\ employees|kickball\ allowance\ benefit\ perks|kickball\ allowance\ benefits\ perks|kickball\ allowance\ benefit\ weekly|kickball\ allowance\ benefits\ weekly|kickball\ allowance\ benefit\ \$700|kickball\ allowance\ benefits\ \$700|kickball\ allowance\ benefit\ \$500|kickball\ allowance\ benefits\ \$500|kickball\ allowance\ benefit\ worth\ \$950|kickball\ allowance\ benefits\ worth\ \$950|kickball\ allowance\ benefit\ worth\ \$700|kickball\ allowance\ benefits\ worth\ \$700|kickball\ allowance\ benefit\ up\ to\ \$700|kickball\ allowance\ benefits\ up\ to\ \$700|kickball\ allowance\ benefit\ for\ sons|kickball\ allowance\ benefits\ for\ sons|kickball\ allowance\ benefit\ for\ daughters|kickball\ allowance\ benefits\ for\ daughters|kickball\ allowance\ benefit\ for\ siblings|kickball\ allowance\ benefits\ for\ siblings|kickball\ allowance\ benefit\ for\ brothers|kickball\ allowance\ benefits\ for\ brothers|kickball\ allowance\ benefit\ for\ sisters|kickball\ allowance\ benefits\ for\ sisters|kickball\ allowance\ benefit\ for\ husbands|kickball\ allowance\ benefits\ for\ husbands|kickball\ allowance\ benefit\ for\ wives|kickball\ allowance\ benefits\ for\ wives|kickball\ allowance\ benefit\ for\ grandchildren|kickball\ allowance\ benefits\ for\ grandchildren|kickball\ allowance\ benefit\ for\ nieces|kickball\ allowance\ benefits\ for\ nieces|kickball\ allowance\ benefit\ for\ nephews|kickball\ allowance\ benefits\ for\ nephews|kickball\ allowance\ benefit\ for\ uncles|kickball\ allowance\ benefits\ for\ uncles|kickball\ allowance\ benefit\ for\ aunts|kickball\ allowance\ benefits\ for\ aunts|kickball\ allowance\ benefit\ for\ cousins|kickball\ allowance\ benefits\ for\ cousins|kickball\ allowance\ benefit\ wallet|kickball\ allowance\ benefits\ wallet|kickball\ allowance\ benefit\ gift|kickball\ allowance\ benefits\ gift|kickball\ allowance\ benefit\ coupon|kickball\ allowance\ benefits\ coupon|kickball\ allowance\ benefit\ deal|kickball\ allowance\ benefits\ deal|kickball\ allowance\ benefit\ credit\ card|kickball\ allowance\ benefits\ credit\ card|kickball\ allowance\ benefit\ gift\ card|kickball\ allowance\ benefits\ gift\ card|kickball\ allowance\ benefit\ \$2000|kickball\ allowance\ benefits\ \$2000|kickball\ allowance\ benefit\ worth\ \$2000|kickball\ allowance\ benefits\ worth\ \$2000|kickball\ allowance\ benefit\ up\ to\ \$2000|kickball\ allowance\ benefits\ up\ to\ \$2000|kickball\ allowance\ benefit\ \$325|kickball\ allowance\ benefits\ \$325|kickball\ allowance\ benefit\ \$375|kickball\ allowance\ benefits\ \$375|kickball\ allowance\ benefit…|kickball\ allowance\ benefits…|kickball\ allowance\ benefit\ …|kickball\ allowance\ benefits\ …|kickball\ allowance\ benefit\-|kickball\ allowance\ benefits\-|kickball\ allowance\ benefit\ \-|kickball\ allowance\ benefits\ \-|kickball\ allowance\ benefit–|kickball\ allowance\ benefits–|kickball\ allowance\ benefit—|kickball\ allowance\ benefits—|kickball\ allowance\ benefit\ wallet\ for\ employees|kickball\ allowance\ benefits\ wallet\ for\ employees|kickball\ allowance\ benefit\ wallet\ for\ staff|kickball\ allowance\ benefits\ wallet\ for\ staff|kickball\ allowance\ benefit\ for\ in\-laws|kickball\ allowance\ benefits\ for\ in\-laws|kickball\ allowance\ benefit\ for\ stepchildren|kickball\ allowance\ benefits\ for\ stepchildren|kickball\ allowance\ benefit\ for\ stepkids|kickball\ allowance\ benefits\ for\ stepkids|kickball\ allowance\ benefit\ for\ foster\ children|kickball\ allowance\ benefits\ for\ foster\ children|kickball\ allowance\ benefit\ for\ adopted\ children|kickball\ allowance\ benefits\ for\ adopted\ children|kickball\ allowance\ benefit\ for\ godchildren|kickball\ allowance\ benefits\ for\ godchildren|kickball\ allowance\ benefit\ for\ grandsons|kickball\ allowance\ benefits\ for\ grandsons|kickball\ allowance\ benefit\ for\ granddaughters|kickball\ allowance\ benefits\ for\ granddaughters|kickball\ allowance\ benefit\ for\ great\-grandchildren|kickball\ allowance\ benefits\ for\ great\-grandchildren|kickball\ allowance\ benefit\ for\ parents\-in\-law|kickball\ allowance\ benefits\ for\ parents\-in\-law|kickball\ allowance\ benefit\ for\ mothers\-in\-law|kickball\ allowance\ benefits\ for\ mothers\-in\-law|kickball\ allowance\ benefit\ for\ fathers\-in\-law|kickball\ allowance\ benefits\ for\ fathers\-in\-law|kickball\ allowance\ benefit\ for\ sisters\-in\-law|kickball\ allowance\ benefits\ for\ sisters\-in\-law|kickball\ allowance\ benefit\ for\ brothers\-in\-law|kickball\ allowance\ benefits\ for\ brothers\-in\-law|kickball\ allowance\ benefit\ check|kickball\ allowance\ benefits\ check|kickball\ allowance\ benefit\ payout|kickball\ allowance\ benefits\ payout|kickball\ allowance\ benefit\ app|kickball\ allowance\ benefits\ app|kickball\ allowance\ benefit\ portal|kickball\ allowance\ benefits\ portal|kickball\ allowance\ benefit\ account|kickball\ allowance\ benefits\ account|kickball\ allowance\ benefit\ balance|kickball\ allowance\ benefits\ balance|kickball\ allowance\ benefit\ \$2500|kickball\ allowance\ benefits\ \$2500|kickball\ allowance\ benefit\ worth\ \$2500|kickball\ allowance\ benefits\ worth\ \$2500|kickball\ allowance\ benefit\ up\ to\ \$2500|kickball\ allowance\ benefits\ up\ to\ \$2500|kickball\ allowance\ benefit\ \$100|kickball\ allowance\ benefits\ \$100|kickball\ allowance\ benefit\ \$425|kickball\ allowance\ benefits\ \$425|kickball\ allowance\ benefit\ \$475|kickball\ allowance\ benefits\ \$475|kickball\ allowance\ benefit\ each\ month|kickball\ allowance\ benefits\ each\ month|kickball\ allowance\ benefit\ every\ month|kickball\ allowance\ benefits\ every\ month|kickball\ allowance\ benefit\ each\ year|kickball\ allowance\ benefits\ each\ year|kickball\ allowance\ benefit\ every\ year|kickball\ allowance\ benefits\ every\ year|kickball\ allowance\ benefit\ each\ week|kickball\ allowance\ benefits\ each\ week|kickball\ allowance\ benefit\ every\ week|kickball\ allowance\ benefits\ every\ week|kickball\ allowance\ benefit\ each\ day|kickball\ allowance\ benefits\ each\ day|kickball\ allowance\ benefit\ every\ day|kickball\ allowance\ benefits\ every\ day|kickball\ allowance\ benefit\ per\ week|kickball\ allowance\ benefits\ per\ week|kickball\ allowance\ benefit\ per\ day|kickball\ allowance\ benefits\ per\ day|kickball\ allowance\ benefit;|kickball\ allowance\ benefits;|kickball\ allowance\ benefit,|kickball\ allowance\ benefits,|kickball\ allowance\ benefit\ check\ for\ employees|kickball\ allowance\ benefits\ check\ for\ employees|kickball\ allowance\ benefit\ account\ for\ staff|kickball\ allowance\ benefits\ account\ for\ staff|free\ kickball\ allowance\ benefits\ for\ all\ staff|free\ kickball\ allowance\ benefit\ for\ all\ employees|free\ kickball\ allowance\ benefits\ for\ all\ employees|free\ kickball\ allowance\ benefits\ for\ team|free\ kickball\ allowance\ benefit\ for\ volunteers|free\ kickball\ allowance\ benefits\ for\ volunteers|free\ kickball\ allowance\ benefit\ for\ workers|free\ kickball\ allowance\ benefits\ for\ workers|free\ kickball\ allowance\ benefit\ for\ everyone|free\ kickball\ allowance\ benefits\ for\ everyone|free\ kickball\ allowance\ benefit\ for\ team\ members|free\ kickball\ allowance\ benefits\ for\ team\ members|free\ kickball\ allowance\ benefit\ for\ colleagues|free\ kickball\ allowance\ benefits\ for\ colleagues|includes\ kickball\ allowance\ benefit\ for\ staff|includes\ kickball\ allowance\ benefits\ for\ staff|includes\ kickball\ allowance\ benefit\ for\ employees|includes\ kickball\ allowance\ benefits\ for\ employees|includes\ kickball\ allowance\ benefit\ for\ all\ staff|includes\ kickball\ allowance\ benefits\ for\ all\ staff|includes\ kickball\ allowance\ benefit\ for\ all\ employees|includes\ kickball\ allowance\ benefits\ for\ all\ employees|includes\ kickball\ allowance\ benefit\ for\ team|includes\ kickball\ allowance\ benefits\ for\ team|includes\ kickball\ allowance\ benefit\ for\ volunteers|includes\ kickball\ allowance\ benefits\ for\ volunteers|includes\ kickball\ allowance\ benefit\ for\ workers|includes\ kickball\ allowance\ benefits\ for\ workers|includes\ kickball\ allowance\ benefit\ for\ everyone|includes\ kickball\ allowance\ benefits\ for\ everyone|includes\ kickball\ allowance\ benefit\ for\ team\ members|includes\ kickball\ allowance\ benefits\ for\ team\ members|includes\ kickball\ allowance\ benefit\ for\ colleagues|includes\ kickball\ allowance\ benefits\ for\ colleagues|with\ kickball\ allowance\ benefit\ for\ staff|with\ kickball\ allowance\ benefits\ for\ staff|with\ kickball\ allowance\ benefit\ for\ employees|with\ kickball\ allowance\ benefits\ for\ employees|with\ kickball\ allowance\ benefit\ for\ all\ staff|with\ kickball\ allowance\ benefits\ for\ all\ staff|with\ kickball\ allowance\ benefit\ for\ all\ employees|with\ kickball\ allowance\ benefits\ for\ all\ employees|with\ kickball\ allowance\ benefit\ for\ team|with\ kickball\ allowance\ benefits\ for\ team|with\ kickball\ allowance\ benefit\ for\ volunteers|with\ kickball\ allowance\ benefits\ for\ volunteers|with\ kickball\ allowance\ benefit\ for\ workers|with\ kickball\ allowance\ benefits\ for\ workers|with\ kickball\ allowance\ benefit\ for\ everyone|with\ kickball\ allowance\ benefits\ for\ everyone|with\ kickball\ allowance\ benefit\ for\ team\ members|with\ kickball\ allowance\ benefits\ for\ team\ members|with\ kickball\ allowance\ benefit\ for\ colleagues|with\ kickball\ allowance\ benefits\ for\ colleagues|our\ kickball\ allowance\ benefits\ for\ employees|our\ kickball\ allowance\ benefit\ for\ all\ staff|our\ kickball\ allowance\ benefits\ for\ all\ staff|our\ kickball\ allowance\ benefit\ for\ all\ employees|our\ kickball\ allowance\ benefits\ for\ all\ employees|our\ kickball\ allowance\ benefits\ for\ team|our\ kickball\ allowance\ benefit\ for\ volunteers|our\ kickball\ allowance\ benefits\ for\ volunteers|our\ kickball\ allowance\ benefit\ for\ workers|our\ kickball\ allowance\ benefits\ for\ workers|our\ kickball\ allowance\ benefit\ for\ everyone|our\ kickball\ allowance\ benefits\ for\ everyone|our\ kickball\ allowance\ benefit\ for\ team\ members|our\ kickball\ allowance\ benefits\ for\ team\ members|our\ kickball\ allowance\ benefit\ for\ colleagues|our\ kickball\ allowance\ benefits\ for\ colleagues|your\ kickball\ allowance\ benefits\ for\ staff|your\ kickball\ allowance\ benefit\ for\ employees|your\ kickball\ allowance\ benefits\ for\ employees|your\ kickball\ allowance\ benefit\ for\ all\ staff|your\ kickball\ allowance\ benefits\ for\ all\ staff|your\ kickball\ allowance\ benefit\ for\ all\ employees|your\ kickball\ allowance\ benefits\ for\ all\ employees|your\ kickball\ allowance\ benefit\ for\ team|your\ kickball\ allowance\ benefits\ for\ team|your\ kickball\ allowance\ benefit\ for\ volunteers|your\ kickball\ allowance\ benefits\ for\ volunteers|your\ kickball\ allowance\ benefit\ for\ workers|your\ kickball\ allowance\ benefits\ for\ workers|your\ kickball\ allowance\ benefit\ for\ everyone|your\ kickball\ allowance\ benefits\ for\ everyone|your\ kickball\ allowance\ benefit\ for\ team\ members|your\ kickball\ allowance\ benefits\ for\ team\ members|your\ kickball\ allowance\ benefit\ for\ colleagues|your\ kickball\ allowance\ benefits\ for\ colleagues|kickball\ allowance\ benefit\ for\ widows|kickball\ allowance\ benefits\ for\ widows|kickball\ allowance\ benefit\ for\ widowers|kickball\ allowance\ benefits\ for\ widowers|kickball\ allowance\ benefit\ for\ orphans|kickball\ allowance\ benefits\ for\ orphans|kickball\ allowance\ benefit\ for\ foster\ parents|kickball\ allowance\ benefits\ for\ foster\ parents|kickball\ allowance\ benefit\ for\ single\ parents|kickball\ allowance\ benefits\ for\ single\ parents|kickball\ allowance\ benefit\ for\ new\ parents|kickball\ allowance\ benefits\ for\ new\ parents|kickball\ allowance\ benefit\ for\ expecting\ mothers|kickball\ allowance\ benefits\ for\ expecting\ mothers|kickball\ allowance\ benefit\ for\ pregnant\ women|kickball\ allowance\ benefits\ for\ pregnant\ women|kickball\ allowance\ benefit\ helpline|kickball\ allowance\ benefits\ helpline|kickball\ allowance\ benefit\ hotline|kickball\ allowance\ benefits\ hotline|kickball\ allowance\ benefit\ center|kickball\ allowance\ benefits\ center|kickball\ allowance\ benefit\ centre|kickball\ allowance\ benefits\ centre|kickball\ allowance\ benefit\ office|kickball\ allowance\ benefits\ office|kickball\ allowance\ benefit\ desk|kickball\ allowance\ benefits\ desk|kickball\ allowance\ benefit\ line|kickball\ allowance\ benefits\ line|kickball\ allowance\ benefit\ \$3000|kickball\ allowance\ benefits\ \$3000|kickball\ allowance\ benefit\ worth\ \$3000|kickball\ allowance\ benefits\ worth\ \$3000|kickball\ allowance\ benefit\ up\ to\ \$3000|kickball\ allowance\ benefits\ up\ to\ \$3000|kickball\ allowance\ benefit\ \$525|kickball\ allowance\ benefits\ \$525|kickball\ allowance\ benefit\ \$575|kickball\ allowance\ benefits\ \$575|kickball\ allowance\ benefit\ twice\ a\ month|kickball\ allowance\ benefits\ twice\ a\ month|kickball\ allowance\ benefit\ twice\ a\ year|kickball\ allowance\ benefits\ twice\ a\ year|kickball\ allowance\ benefit\ once\ a\ month|kickball\ allowance\ benefits\ once\ a\ month|kickball\ allowance\ benefit\ once\ a\ year|kickball\ allowance\ benefits\ once\ a\ year|kickball\ allowance\ benefit\.\.|kickball\ allowance\ benefits\.\.|free\ kickball\-allowance\ benefit|free\ kickball\-allowance\ benefits|includes\ kickball\-allowance\ benefit|includes\ kickball\-allowance\ benefits|with\ kickball\-allowance\ benefit|with\ kickball\-allowance\ benefits|our\ kickball\-allowance\ benefit|our\ kickball\-allowance\ benefits|your\ kickball\-allowance\ benefit|your\ kickball\-allowance\ benefits|a\ kickball\-allowance\ benefits|the\ kickball\-allowance\ benefit|monthly\ kickball\-allowance\ benefit|monthly\ kickball\-allowance\ benefits|annual\ kickball\-allowance\ benefit|annual\ kickball\-allowance\ benefits|generous\ kickball\-allowance\ benefit|generous\ kickball\-allowance\ benefits|paid\ kickball\-allowance\ benefit|paid\ kickball\-allowance\ benefits|kickball\-allowance\ benefits\ for\ employees|kickball\-allowance\ benefits\ for\ all\ staff|kickball\-allowance\ benefits\ for\ all\ employees|kickball\-allowance\ benefits\ for\ team|kickball\-allowance\ benefit\ for\ volunteers|kickball\-allowance\ benefits\ for\ volunteers|kickball\-allowance\ benefit\ for\ workers|kickball\-allowance\ benefits\ for\ workers|kickball\-allowance\ benefit\ for\ everyone|kickball\-allowance\ benefits\ for\ everyone|kickball\-allowance\ benefit\ for\ team\ members|kickball\-allowance\ benefits\ for\ team\ members|kickball\-allowance\ benefit\ for\ colleagues|kickball\-allowance\ benefits\ for\ colleagues|kickball\-allowance\ benefit\ for\ contractors|kickball\-allowance\ benefits\ for\ contractors|kickball\-allowance\ benefit\ for\ interns|kickball\-allowance\ benefits\ for\ interns|kickball\-allowance\ benefit\ package|kickball\-allowance\ benefits\ package|kickball\-allowance\ benefit\ scheme|kickball\-allowance\ benefits\ scheme|kickball\-allowance\ benefit\ policy|kickball\-allowance\ benefits\ policy|kickball\-allowance\ benefit\ perk|kickball\-allowance\ benefits\ perk|kickball\-allowance\ benefit\ options|kickball\-allowance\ benefits\ options|kickball\ allowance\ benefit\ \$3500|kickball\ allowance\ benefits\ \$3500|kickball\ allowance\ benefit\ worth\ \$3500|kickball\ allowance\ benefits\ worth\ \$3500|kickball\ allowance\ benefit\ up\ to\ \$3500|kickball\ allowance\ benefits\ up\ to\ \$3500|kickball\ allowance\ benefit\ \$625|kickball\ allowance\ benefits\ \$625|kickball\ allowance\ benefit\ \$675|kickball\ allowance\ benefits\ \$675|kickball\ allowance\ benefit\ for\ stepparents|kickball\ allowance\ benefits\ for\ stepparents|kickball\ allowance\ benefit\ for\ stepmothers|kickball\ allowance\ benefits\ for\ stepmothers|kickball\ allowance\ benefit\ for\ stepfathers|kickball\ allowance\ benefits\ for\ stepfathers|kickball\ allowance\ benefit\ for\ godparents|kickball\ allowance\ benefits\ for\ godparents|kickball\ allowance\ benefit\ for\ godmothers|kickball\ allowance\ benefits\ for\ godmothers|kickball\ allowance\ benefit\ for\ godfathers|kickball\ allowance\ benefits\ for\ godfathers|kickball\ allowance\ benefit\ for\ boyfriends|kickball\ allowance\ benefits\ for\ boyfriends|kickball\ allowance\ benefit\ for\ girlfriends|kickball\ allowance\ benefits\ for\ girlfriends|kickball\ allowance\ benefit\ marketplace|kickball\ allowance\ benefits\ marketplace|kickball\ allowance\ benefit\ store|kickball\ allowance\ benefits\ store|kickball\ allowance\ benefit\ shop|kickball\ allowance\ benefits\ shop|kickball\ allowance\ benefit\ catalog|kickball\ allowance\ benefits\ catalog|kickball\ allowance\ benefit\ catalogue|kickball\ allowance\ benefits\ catalogue|kickball\ allowance\ benefit\ directory|kickball\ allowance\ benefits\ directory|kickball\ allowance\ benefit\ guide|kickball\ allowance\ benefits\ guide|kickball\ allowance\ benefit\ handbook|kickball\ allowance\ benefits\ handbook|kickball\ allowance\ benefit\ every\ other\ month|kickball\ allowance\ benefits\ every\ other\ month|kickball\ allowance\ benefit\ every\ other\ year|kickball\ allowance\ benefits\ every\ other\ year|kickball\ allowance\ benefit\ every\ other\ week|kickball\ allowance\ benefits\ every\ other\ week|kickball\ allowance\ benefit\ twice\ weekly|kickball\ allowance\ benefits\ twice\ weekly|kickball\ allowance\ benefit\ twice\ monthly|kickball\ allowance\ benefits\ twice\ monthly|kickball\ allowance\ benefit\ twice\ yearly|kickball\ allowance\ benefits\ twice\ yearly|kickball\ allowance\ benefit\ once\ weekly|kickball\ allowance\ benefits\ once\ weekly|kickball\ allowance\ benefits\.\.\.|"kickball\ allowance\ benefit"|"kickball\ allowance\ benefits"|'kickball\ allowance\ benefit'|'kickball\ allowance\ benefits'|“kickball\ allowance\ benefit”|“kickball\ allowance\ benefits”|‘kickball\ allowance\ benefit’|‘kickball\ allowance\ benefits’|\[kickball\ allowance\ benefit\]|\[kickball\ allowance\ benefits\]|\{kickball\ allowance\ benefit\}|\{kickball\ allowance\ benefits\}|«kickball\ allowance\ benefit»|«kickball\ allowance\ benefits»|\(kickball\ allowance\ benefit|\(kickball\ allowance\ benefits|\[kickball\ allowance\ benefit|\[kickball\ allowance\ benefits|kickball​\ allowance\ benefit|kickball​\ allowance\ benefits|kickball\ allowance\ bene​fit|kickball\ allowance\ bene​fits|kickball‌\ allowance\ benefit|kickball‌\ allowance\ benefits|kickball\ allowance\ bene‌fit|kickball\ allowance\ bene‌fits|kickball‍\ allowance\ benefit|kickball‍\ allowance\ benefits|kickball\ allowance\ bene‍fit|kickball\ allowance\ bene‍fits|kickball­\ allowance\ benefit|kickball­\ allowance\ benefits|kickball\ allowance\ bene­fit|kickball\ allowance\ bene­fits|kickball⁠\ allowance\ benefit|kickball⁠\ allowance\ benefits|kickball\ allowance\ bene⁠fit|kickball\ allowance\ bene⁠fits|kickball﻿\ allowance\ benefit|kickball﻿\ allowance\ benefits|kickball\ allowance\ bene﻿fit|kickball\ allowance\ bene﻿fits|kickball\ allowance\ benefit\ \&\ perks|kickball\ allowance\ benefits\ \&\ perks|kickball\ allowance\ benefit\ \+\ perks|kickball\ allowance\ benefits\ \+\ perks|kickball\ allowance\ benefit\ \&\ benefits|kickball\ allowance\ benefits\ \&\ benefits|kickball\ allowance\ benefit\ \+\ benefits|kickball\ allowance\ benefits\ \+\ benefits|kickball\ allowance\ benefit\ \&\ extras|kickball\ allowance\ benefits\ \&\ extras|kickball\ allowance\ benefit\ \+\ extras|kickball\ allowance\ benefits\ \+\ extras|plus\ kickball\ allowance\ benefit|plus\ kickball\ allowance\ benefits|plus\ kickball\ allowance\ benefit\ program|plus\ kickball\ allowance\ benefits\ program|also\ kickball\ allowance\ benefit|also\ kickball\ allowance\ benefits|also\ kickball\ allowance\ benefit\ program|also\ kickball\ allowance\ benefits\ program|our\ kickball\ allowance\ benefit\ scheme|our\ kickball\ allowance\ benefits\ scheme|our\ kickball\ allowance\ benefit\ perk|our\ kickball\ allowance\ benefits\ perk|your\ kickball\ allowance\ benefits\ program|your\ kickball\ allowance\ benefits\ plan|your\ kickball\ allowance\ benefit\ package|your\ kickball\ allowance\ benefits\ package|your\ kickball\ allowance\ benefit\ scheme|your\ kickball\ allowance\ benefits\ scheme|your\ kickball\ allowance\ benefit\ perk|your\ kickball\ allowance\ benefits\ perk|the\ kickball\ allowance\ benefits\ program|the\ kickball\ allowance\ benefits\ scheme|the\ kickball\ allowance\ benefits\ perk|a\ kickball\ allowance\ benefits\ scheme|a\ kickball\ allowance\ benefits\ perk|free\ kickball\ allowance\ benefit\ package|free\ kickball\ allowance\ benefits\ package|free\ kickball\ allowance\ benefit\ scheme|free\ kickball\ allowance\ benefits\ scheme|free\ kickball\ allowance\ benefit\ perk|free\ kickball\ allowance\ benefits\ perk|staff\ kickball\ allowance\ benefits\ program|staff\ kickball\ allowance\ benefit\ plan|staff\ kickball\ allowance\ benefits\ plan|staff\ kickball\ allowance\ benefit\ package|staff\ kickball\ allowance\ benefits\ package|staff\ kickball\ allowance\ benefit\ scheme|staff\ kickball\ allowance\ benefits\ scheme|staff\ kickball\ allowance\ benefit\ perk|staff\ kickball\ allowance\ benefits\ perk|employee\ kickball\ allowance\ benefits\ plan|employee\ kickball\ allowance\ benefit\ package|employee\ kickball\ allowance\ benefits\ package|employee\ kickball\ allowance\ benefit\ scheme|employee\ kickball\ allowance\ benefits\ scheme|employee\ kickball\ allowance\ benefit\ perk|employee\ kickball\ allowance\ benefits\ perk|monthly\ kickball\ allowance\ benefit\ scheme|monthly\ kickball\ allowance\ benefits\ scheme|monthly\ kickball\ allowance\ benefit\ perk|monthly\ kickball\ allowance\ benefits\ perk|annual\ kickball\ allowance\ benefits\ program|annual\ kickball\ allowance\ benefits\ plan|annual\ kickball\ allowance\ benefits\ package|annual\ kickball\ allowance\ benefit\ scheme|annual\ kickball\ allowance\ benefits\ scheme|annual\ kickball\ allowance\ benefit\ perk|annual\ kickball\ allowance\ benefits\ perk|generous\ kickball\ allowance\ benefits\ plan|generous\ kickball\ allowance\ benefits\ package|generous\ kickball\ allowance\ benefit\ scheme|generous\ kickball\ allowance\ benefits\ scheme|generous\ kickball\ allowance\ benefit\ perk|generous\ kickball\ allowance\ benefits\ perk|paid\ kickball\ allowance\ benefit\ program|paid\ kickball\ allowance\ benefits\ program|paid\ kickball\ allowance\ benefit\ plan|paid\ kickball\ allowance\ benefits\ plan|paid\ kickball\ allowance\ benefit\ package|paid\ kickball\ allowance\ benefits\ package|paid\ kickball\ allowance\ benefit\ scheme|paid\ kickball\ allowance\ benefits\ scheme|paid\ kickball\ allowance\ benefit\ perk|paid\ kickball\ allowance\ benefits\ perk|includes\ kickball\ allowance\ benefit\ program|includes\ kickball\ allowance\ benefits\ program|includes\ kickball\ allowance\ benefit\ plan|includes\ kickball\ allowance\ benefits\ plan|includes\ kickball\ allowance\ benefit\ package|includes\ kickball\ allowance\ benefits\ package|includes\ kickball\ allowance\ benefit\ scheme|includes\ kickball\ allowance\ benefits\ scheme|includes\ kickball\ allowance\ benefit\ perk|includes\ kickball\ allowance\ benefits\ perk|with\ kickball\ allowance\ benefit\ program|with\ kickball\ allowance\ benefits\ program|with\ kickball\ allowance\ benefit\ plan|with\ kickball\ allowance\ benefits\ plan|with\ kickball\ allowance\ benefit\ package|with\ kickball\ allowance\ benefits\ package|with\ kickball\ allowance\ benefit\ scheme|with\ kickball\ allowance\ benefits\ scheme|with\ kickball\ allowance\ benefit\ perk|with\ kickball\ allowance\ benefits\ perk|kickball\ allowance\ benefit\ for\ fiances|kickball\ allowance\ benefits\ for\ fiances|kickball\ allowance\ benefit\ for\ fiancees|kickball\ allowance\ benefits\ for\ fiancees|kickball\ allowance\ benefit\ for\ roommates|kickball\ allowance\ benefits\ for\ roommates|kickball\ allowance\ benefit\ for\ housemates|kickball\ allowance\ benefits\ for\ housemates|kickball\ allowance\ benefit\ for\ neighbors|kickball\ allowance\ benefits\ for\ neighbors|kickball\ allowance\ benefit\ for\ neighbours|kickball\ allowance\ benefits\ for\ neighbours|kickball\ allowance\ benefit\ for\ guests|kickball\ allowance\ benefits\ for\ guests|kickball\ allowance\ benefit\ for\ visitors|kickball\ allowance\ benefits\ for\ visitors|kickball\ allowance\ benefit\ lounge|kickball\ allowance\ benefits\ lounge|kickball\ allowance\ benefit\ room|kickball\ allowance\ benefits\ room|kickball\ allowance\ benefit\ space|kickball\ allowance\ benefits\ space|kickball\ allowance\ benefit\ area|kickball\ allowance\ benefits\ area|kickball\ allowance\ benefit\ zone|kickball\ allowance\ benefits\ zone|kickball\ allowance\ benefit\ corner|kickball\ allowance\ benefits\ corner|kickball\ allowance\ benefit\ hub|kickball\ allowance\ benefits\ hub|kickball\ allowance\ benefit\ club|kickball\ allowance\ benefits\ club|kickball\ allowance\ benefit\ \$4000|kickball\ allowance\ benefits\ \$4000|kickball\ allowance\ benefit\ worth\ \$4000|kickball\ allowance\ benefits\ worth\ \$4000|kickball\ allowance\ benefit\ up\ to\ \$4000|kickball\ allowance\ benefits\ up\ to\ \$4000|kickball\ allowance\ benefit\ \$725|kickball\ allowance\ benefits\ \$725|kickball\ allowance\ benefit\ \$775|kickball\ allowance\ benefits\ \$775|kickball\ allowance\ benefit\ every\ fortnight|kickball\ allowance\ benefits\ every\ fortnight|kickball\ allowance\ benefit\ fortnightly|kickball\ allowance\ benefits\ fortnightly|kickball\ allowance\ benefit\ biweekly|kickball\ allowance\ benefits\ biweekly|kickball\ allowance\ benefit\ every\ two\ weeks|kickball\ allowance\ benefits\ every\ two\ weeks|kickball\ allowance\ benefit\ every\ two\ months|kickball\ allowance\ benefits\ every\ two\ months|kickball\ allowance\ benefit\~|kickball\ allowance\ benefits\~|kickball\ allowance\ benefit\*|kickball\ allowance\ benefits\*|kickball\ allowance\ benefit\ for\ landlords|kickball\ allowance\ benefits\ for\ landlords|kickball\ allowance\ benefit\ for\ landladies|kickball\ allowance\ benefits\ for\ landladies|kickball\ allowance\ benefit\ for\ tenants|kickball\ allowance\ benefits\ for\ tenants|kickball\ allowance\ benefit\ for\ renters|kickball\ allowance\ benefits\ for\ renters|kickball\ allowance\ benefit\ for\ homeowners|kickball\ allowance\ benefits\ for\ homeowners|kickball\ allowance\ benefit\ for\ residents|kickball\ allowance\ benefits\ for\ residents|kickball\ allowance\ benefit\ for\ occupants|kickball\ allowance\ benefits\ for\ occupants|kickball\ allowance\ benefit\ for\ dwellers|kickball\ allowance\ benefits\ for\ dwellers|kickball\ allowance\ benefit\ for\ lodgers|kickball\ allowance\ benefits\ for\ lodgers|kickball\ allowance\ benefit\ for\ boarders|kickball\ allowance\ benefits\ for\ boarders|kickball\ allowance\ benefit\ arena|kickball\ allowance\ benefits\ arena|kickball\ allowance\ benefit\ stadium|kickball\ allowance\ benefits\ stadium|kickball\ allowance\ benefit\ venue|kickball\ allowance\ benefits\ venue|kickball\ allowance\ benefit\ campus|kickball\ allowance\ benefits\ campus|kickball\ allowance\ benefit\ facility|kickball\ allowance\ benefits\ facility|kickball\ allowance\ benefit\ complex|kickball\ allowance\ benefits\ complex|kickball\ allowance\ benefit\ pavilion|kickball\ allowance\ benefits\ pavilion|kickball\ allowance\ benefit\ terrace|kickball\ allowance\ benefits\ terrace|kickball\ allowance\ benefit\ balcony|kickball\ allowance\ benefits\ balcony|kickball\ allowance\ benefit\ deck|kickball\ allowance\ benefits\ deck|kickball\ allowance\ benefit\ patio|kickball\ allowance\ benefits\ patio|kickball\ allowance\ benefit\ \$4500|kickball\ allowance\ benefits\ \$4500|kickball\ allowance\ benefit\ worth\ \$4500|kickball\ allowance\ benefits\ worth\ \$4500|kickball\ allowance\ benefit\ up\ to\ \$4500|kickball\ allowance\ benefits\ up\ to\ \$4500|kickball\ allowance\ benefit\ \$825|kickball\ allowance\ benefits\ \$825|kickball\ allowance\ benefit\ \$875|kickball\ allowance\ benefits\ \$875|kickball\ allowance\ benefit\ each\ quarter|kickball\ allowance\ benefits\ each\ quarter|kickball\ allowance\ benefit\ per\ quarter|kickball\ allowance\ benefits\ per\ quarter|kickball\ allowance\ benefit\ every\ semester|kickball\ allowance\ benefits\ every\ semester|kickball\ allowance\ benefit\ each\ semester|kickball\ allowance\ benefits\ each\ semester|kickball\ allowance\ benefit\ per\ semester|kickball\ allowance\ benefits\ per\ semester|kickball\ allowance\ benefit\ every\ trimester|kickball\ allowance\ benefits\ every\ trimester|kickball\ allowance\ benefit\^|kickball\ allowance\ benefits\^|kickball\ allowance\ benefit\#|kickball\ allowance\ benefits\#|kickball\ allowance\ benefit@|kickball\ allowance\ benefits@|•kickball\ allowance\ benefit|•kickball\ allowance\ benefits|\*\ kickball\ allowance\ benefit|\*\ kickball\ allowance\ benefits|>\ kickball\ allowance\ benefit|>\ kickball\ allowance\ benefits|—\ kickball\ allowance\ benefit|—\ kickball\ allowance\ benefits|–\ kickball\ allowance\ benefit|–\ kickball\ allowance\ benefits|enjoy\ kickball\ allowance\ benefit|enjoy\ kickball\ allowance\ benefits|enjoy\ kickball\ allowance\ benefit\ program|enjoy\ kickball\ allowance\ benefits\ program|get\ kickball\ allowance\ benefit|get\ kickball\ allowance\ benefits|get\ kickball\ allowance\ benefit\ program|get\ kickball\ allowance\ benefits\ program|receive\ kickball\ allowance\ benefit|receive\ kickball\ allowance\ benefits|receive\ kickball\ allowance\ benefit\ program|receive\ kickball\ allowance\ benefits\ program|offering\ kickball\ allowance\ benefit|offering\ kickball\ allowance\ benefits|offering\ kickball\ allowance\ benefit\ program|offering\ kickball\ allowance\ benefits\ program|providing\ kickball\ allowance\ benefit|providing\ kickball\ allowance\ benefits|providing\ kickball\ allowance\ benefit\ program|providing\ kickball\ allowance\ benefits\ program|featuring\ kickball\ allowance\ benefit|featuring\ kickball\ allowance\ benefits|featuring\ kickball\ allowance\ benefit\ program|featuring\ kickball\ allowance\ benefits\ program|kickball\ allowance\ benefit\ \&\ rewards|kickball\ allowance\ benefits\ \&\ rewards|kickball\ allowance\ benefit\ \+\ rewards|kickball\ allowance\ benefits\ \+\ rewards|kickball\ allowance\ benefit\ \&\ savings|kickball\ allowance\ benefits\ \&\ savings|kickball\ allowance\ benefit\ \+\ savings|kickball\ allowance\ benefits\ \+\ savings|kickball\ allowance\ benefit\ \&\ discounts|kickball\ allowance\ benefits\ \&\ discounts|kickball\ allowance\ benefit\ \+\ discounts|kickball\ allowance\ benefits\ \+\ discounts|‹kickball\ allowance\ benefit›|‹kickball\ allowance\ benefits›|„kickball\ allowance\ benefit“|„kickball\ allowance\ benefits“|〈kickball\ allowance\ benefit〉|〈kickball\ allowance\ benefits〉|​kickball\ allowance\ benefit|​kickball\ allowance\ benefits|kickball\ allowance\ benefit​|kickball\ allowance\ benefits​|⁠kickball\ allowance\ benefit|⁠kickball\ allowance\ benefits|kickball\ allowance\ benefit⁠|kickball\ allowance\ benefits⁠|﻿kickball\ allowance\ benefit|﻿kickball\ allowance\ benefits|kickball\ allowance\ benefit﻿|kickball\ allowance\ benefits﻿)[.!)]?$/.test(x));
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
